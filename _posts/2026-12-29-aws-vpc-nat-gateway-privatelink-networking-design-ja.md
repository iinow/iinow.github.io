---
layout: post
title: "AWS VPCネットワークとコスト最適化の実務設計：Regional NAT Gateway・PrivateLink・Transit Gateway・EKS IP不足対策"
summary: "10 TBのS3読み取り1回で約550ドルが請求された実例から、Regional NAT Gateway、Gateway／Interfaceエンドポイント、Transit Gateway・VPC Latticeの選択、EKSのIP枯渇対策まで整理します。"
image: /img/og/aws-vpc-nat-gateway-privatelink-networking-design-ja.png
image_alt: "AWS VPCネットワークとコスト最適化の実務設計：Regional NAT Gateway・PrivateLink・Transit Gateway・EKS IP不足対策"
category: 開発
lang: ja
ref: aws-vpc-nat-gateway-privatelink-networking-design
permalink: /ja/posts/aws-vpc-nat-gateway-privatelink-networking-design/
---

<dl class="facts">
  <div><dt>実測請求</dt><dd>$550</dd></div>
  <div><dt>Gateway EP</dt><dd>$0</dd></div>
  <div><dt>RNAT 拡張</dt><dd class="long">60<small>分</small></dd></div>
  <div><dt>AZ当たり IP</dt><dd class="long">32<small>個</small></dd></div>
</dl>

VPCネットワークのコストは障害のように見えません。リクエストはすべて成功し、レイテンシも正常で、アラームも鳴りません。それなのに数日後、Cost Explorerに見慣れない使用タイプが現れます。2026-12-22にAWS Public Sector Blogへ掲載された事例はこの典型を示しています。オンプレミスからAWSへ移行した大規模ワークロードが、**S3から10 TBを読んだ1回のジョブで約550ドルのネットワーク料金**を支払いました。アプリケーションコードもジョブ定義も変えず、直したのは**ルートテーブルの関連付け1つとNAT Gatewayの配置AZ**だけでした。

本記事はその請求書を出発点に、AWS VPCのコスト経路と接続設計を実務の順番で整理します。基準は2026年12月時点の公式ドキュメントと料金ページ、そして最新のRegional NAT Gatewayのドキュメントです。価格は特に断りがない限り米国東部（バージニア北部、us-east-1）基準で、他リージョンはリージョン別の料金ページの値を見てください。

1. 10 TBのS3読み取り1回で550ドル — 何が請求され、なぜ誰も気づかなかったか
2. Regional NAT GatewayとZonal NAT Gateway — 自動拡張の条件と限界
3. GatewayエンドポイントとInterfaceエンドポイント — PrivateLinkの料金・クォータ・Private DNSの分岐パターン
4. VPC間接続の選択肢 — Peering、Transit Gateway、VPC Lattice、Cloud WAN
5. EKSのサブネット設計とIP枯渇対策 — Custom Networking、Prefix Delegation、IPv6
6. コスト・ルーティング確認コマンド、症状別トラブルシューティング、チェックリスト12項目

## 1. 10 TBのS3読み取り1回で550ドル — 何が請求され、なぜ誰も気づかなかったか

### 1.1 請求書を分解すると2行になる

この事例の請求内訳は単純です。Amazon S3 Files（S3のデータをNFSでマウントして使う共有ファイルシステム）を導入したチームが、1回のジョブでS3から10 TBを読み取り、そのトラフィックが2種類の料金を生みました。

| 使用タイプ | 金額 | データ量 | 原因 |
|---|---|---|---|
| `NatGateway-Bytes` | $450 | 10 TB | S3トラフィックがGatewayエンドポイントではなくNAT Gatewayを経由（$0.045/GB） |
| `DataTransfer-Regional-Bytes` | $100 | 10 TB | コンピュートと異なるAZのNAT Gatewayを経由（$0.01/GB） |
| 合計 | 約$550 | 10 TB | 2つの設定ミスが同じ10 TBに重なった |

計算は単純です。10 TBは10,240 GBなので、NAT処理だけでも `10,240 × $0.045 ≈ $460`、AZ間転送が `10,240 × $0.01 ≈ $102` です。2つの設定を直すと、同じ10 TBのジョブのネットワーク料金はほぼゼロになり、標準のS3 GETリクエスト料金だけが残ったといいます。

重要なのは、**2行目が1行目の上に乗る構造**だという点です。S3トラフィックがNAT Gatewayへ漏れ（1つ目のミス）、そのトラフィックが別AZのNATまでまたぐと（2つ目のミス）、GB当たり $0.045 の上に $0.01 が加算されます。1つの関連付け漏れが2倍で請求されるわけです。

### 1.2 新しいサブネットはGatewayエンドポイントの関連付けを継承しない

原因はもっと具体的です。元のプライベートサブネットのIPが不足したチームは、**セカンダリCIDR（RFC 6598、`100.64.0.0/10`）**をVPCに追加し、新しいサブネットを作ってワークロードを移しました。ワークロードは正常に動き、S3も読めていました。問題は、新しいサブネットのルートテーブルに**S3 Gatewayエンドポイントへのプレフィックスリスト経路（`pl-xxxxxxxx`）がなかった**ことです。

GatewayエンドポイントはVPC全体に自動で効く機能ではありません。**エンドポイントに関連付けられたルートテーブル**を使うサブネットでのみ動作します。新しいサブネットは新しいルートテーブルを受け取るか既存のテーブルに関連付けられますが、そのテーブルにプレフィックスリスト経路がなければ、S3向けトラフィックは警告なしにデフォルト経路（`0.0.0.0/0`）をたどってNAT Gatewayへ流れます。

これが「障害」ではなく「料金の高い経路への劣化」なので発見が遅れます。セキュリティグループの設定ミスのように接続を止めるのではなく、接続は成功するけれど高い道を通るからです。サブネットとルートテーブルを作るIaCのモジュールで、エンドポイントの関連付けを必ず入れるようにして防ぎます（[Terraform・OpenTofuのIaC実務設計](/ja/posts/terraform-opentofu-iac-production-design/)と同じ考え方です）。

2026年現在、無料のGatewayエンドポイントは3種類です。いずれも同じ仕組みで動き、サービスごとに別々に作成し、それぞれルートテーブルへ関連付ける必要があります。

| サービス | エンドポイントのサービス名 | 用途 |
|---|---|---|
| Amazon S3 | `com.amazonaws.<region>.s3` | S3 API（GET・PUT・LIST）をプライベート経路でルーティング |
| Amazon DynamoDB | `com.amazonaws.<region>.dynamodb` | DynamoDB APIトラフィック |
| Amazon S3 Express One Zone | `com.amazonaws.<region>.s3express` | S3 Express One Zoneディレクトリバケットへのトラフィック |

```mermaid
flowchart TB
  A["プライベートサブネットのコンピュート"] --> B{"宛先はS3・DynamoDB<br/>系か？"}
  B -->|"いいえ"| C["NAT Gateway経由<br/>処理 $0.045/GB"]
  B -->|"はい"| D{"サブネットのルートテーブルに<br/>Gatewayエンドポイント関連付け？"}
  D -->|"なし"| C
  D -->|"あり"| E["Gatewayエンドポイント経由<br/>追加コスト $0"]
  C --> F{"NAT Gatewayは<br/>同じAZか？"}
  F -->|"別AZ"| G["DataTransfer-Regional<br/>+$0.01/GB"]
  F -->|"同じAZ"| H["インターネット送信<br/>$0.09/GB"]
  G --> H
  E --> I["S3 GETリクエスト料金のみ"]
```

### 1.3 AZ名ではなくAZ IDで同じ場所かを確かめる

2つ目のミスはNAT GatewayのAZのずれでした。AWSは**AZ境界をまたぐデータ転送に方向ごと $0.01/GB**を課金します。同じAZ内の2つのサブネットは、CIDRやルートテーブルが違ってもAZ間料金は付きません。高くつくのはサブネットをまたぐことではなく、AZ境界を越える瞬間です。例外が1つあります。**InterfaceエンドポイントへのAZ間転送にはAWSが料金を課しません。** ただし1つのAZ障害に依存しないよう、エンドポイントはワークロードが動くAZごとに置くのが一般的です。

ここに有名な落とし穴があります。`us-east-1a` のような**AZ名はアカウントごとに別の物理ロケーションを指すことがあります。** 同じ物理AZが、あるアカウントでは `us-east-1a`、別のアカウントでは `us-east-1c` に見えます。IaCで「同じAZ同士」を強制するには、AZ名ではなく**AZ ID（`use1-az1` など）**で比較します。

| リソース | AZごとに置くもの | そのAZにないと |
|---|---|---|
| NAT Gateway | AZごとに1つ、各サブネットは自AZのNATへルーティング | インターネット向けがAZ間転送（$0.01/GB）＋NAT処理（$0.045/GB） |
| ファイルシステムのマウントターゲット（S3 Files・EFS・FSx） | コンピュートがマウントするAZごとに1つ | NFSトラフィックがAZ間転送（方向ごと $0.01/GB） |

### 1.4 実際にどの経路を通っているか確認するコマンド

```bash
# サブネットのルートテーブルにS3のプレフィックスリスト経路があるか
aws ec2 describe-route-tables \
  --filters Name=association.subnet-id,Values=subnet-0abc1234 \
  --query 'RouteTables[].Routes[].{prefix:DestinationPrefixListId, gw:GatewayId, nat:NatGatewayId}'

# VPCのGatewayエンドポイントに関連付けられたルートテーブル一覧
aws ec2 describe-vpc-endpoints \
  --filters Name=vpc-id,Values=vpc-0abc1234 Name=vpc-endpoint-type,Values=Gateway \
  --query 'VpcEndpoints[].{svc:ServiceName, rts:RouteTableIds}'

# コスト確認 — Cost Explorerで使用タイプ別に分ける
#   NatGateway-Bytes / DataTransfer-Regional-Bytes / DataTransfer-Out-Bytes
```

Cost Explorerで使用タイプ別に分けて見るのが最速です。`NatGateway-Bytes` がS3使用量と同じ傾きで増えていれば、S3トラフィックがNATを通っている合図です。

## 2. Regional NAT GatewayとZonal NAT Gateway

### 2.1 自動拡張で変わったこと

2025-11-19に発表された**Regional NAT Gateway**は、「AZごとにNATを作り、ルートを編集し、パブリックサブネットを管理する」反復作業をなくすサービスです。VPC単位のリソースとして1つ作るだけで、ワークロード（ENI）があるAZを検知して自動で拡張し、ワークロードがいなくなったAZからは縮小します。1.1節の「別AZのNATへ漏れたトラフィック」のようなミスが構造的に起きにくくなります。

| 項目 | Zonal NAT Gateway | Regional NAT Gateway |
|---|---|---|
| 配置と前提 | 単一AZ、パブリックサブネットでホスト | VPC単位、パブリックサブネット不要 |
| AZ拡張 | AZごとに作成し、サブネットとパブリックのルートを編集 | ENI検知で自動拡張・縮小（自動モード） |
| ルートテーブル | ユーザーが管理 | 専用ルートテーブルを自動作成（IGW経路を含む） |
| AZ当たりIP | 8 | 32 |
| AZ追加の反映時間 | 作成時は即時 | 平均15〜20分、最大60分 |
| Private NAT | 対応 | 非対応（Zonalを使用） |
| 料金 | 時間単価＋$0.045/GB | 有効AZ数分の時間単価＋$0.045/GB |

AZ拡張は無料ではありません。**有効なAZの数だけ時間単価がかかり、データ処理 $0.045/GB とインターネット送信 $0.09/GB はそのままです。** つまりRegional NAT Gatewayは定常状態の単価を下げる機能ではなく、AZの取りこぼしやルート漏れといった運用作業のミスを減らす機能です。3つのAZで1時間動かせば `$0.045 × 3 = $0.135` が1時間ごとにかかります。端数時間も1時間として課金され、ワークロードが離れてゲートウェイがAZのサポートを外すと、そのAZの課金は自動で止まります。

### 2.2 自動モードと手動モード、そして60分の空白

Regional NAT Gatewayは2つのモードで動作します。

- **Automaticモード（推奨）** — AWSがIPアドレスとAZ拡張の両方を管理します。ENIを検知するとそのAZへ自動で拡張し、EIPも自動で割り当て・関連付けます。自前のIPを使う場合は、Amazon VPC IPAMのポリシーでパブリックIPv4の割り当て戦略を定義します。
- **Manualモード** — AZごとのEIPの割り当て・関連付けと、AZの拡張・縮小をユーザーが管理します。EIPの関連付けは手動モードでのみ可能です。このモードでNATが有効でないAZにワークロードがあると、インターネット向けトラフィックは**有効なAZのいずれかへランダムにルーティング**され、AZ間料金が付きます。

自動モードにも空白があります。新しいAZにENIができると、検知を含めて**平均15〜20分、最大60分**かかります。拡張が終わるまで、そのリソースのインターネット向けトラフィックは既存AZのRegional NAT GatewayがAZをまたいで処理します。オートスケーリングで新しいAZにノードを一気に起動するワークロードでは、この時間帯だけAZ間料金が少し発生することがあります。急ぐデプロイが控えているなら、手動モードでAZを先に開けておく選択もあります。

```mermaid
flowchart TB
  A["Regional NATを<br/>自動モードで作成"] --> B["専用ルートテーブルを作成<br/>IGW経路を含む"]
  B --> C["プライベートサブネットのルート<br/>0.0.0.0/0 → RNAT ID"]
  C --> D["新しいAZにENIを作成"]
  D --> E["ENI検知で自動拡張<br/>平均15〜20分・最大60分"]
  E --> F["完了前は既存AZが<br/>またいで処理"]
  E --> G["AZ当たり最大32 IP<br/>IP当たり同時接続 55,000"]
  G --> H{"同一宛先の接続が<br/>4万を超過？"}
  H -->|"はい"| I["IPを追加（約5分）"]
  H -->|"いいえ"| J["2万未満が1時間続くと<br/>IPを削減"]
  J --> K["ENIのないAZは縮小<br/>課金も停止"]
```

ポート枯渇の防御も変わりました。IP1つ当たり**同一宛先（宛先IP・ポート・プロトコルの組み合わせ）へ同時接続55,000**をサポートし、AZ当たり最大32 IPまでスケールアップします。同じ宛先への同時接続が約**40,000を超えると約5分でIPを追加**し、**20,000未満が約1時間**続くとIPを減らします。Zonal NAT GatewayのAZ当たり8 IPと比べると、既定の上限は4倍です。

### 2.3 作成 — CLIとTerraform

```bash
# 自動モードのRegional NAT Gateway（パブリック）
aws ec2 create-nat-gateway \
  --vpc-id vpc-0abc1234 \
  --availability-mode regional \
  --connectivity-type public \
  --tag-specifications 'ResourceType=natgateway,Tags=[{Key=Name,Value=rnat-prod}]'

# 状態と自動作成されたルートテーブルを確認
aws ec2 describe-nat-gateways --nat-gateway-ids nat-0abc1234 \
  --query 'NatGateways[0].{state:State, mode:AvailabilityMode, routeTable:RouteTableId}'
```

Terraform AWSプロバイダー（2026-12-03時点で6.75.0）は `availability_mode` と `availability_zone_address` ブロックに対応しています。**`availability_zone_address` を省略すると自動モード**、指定するとAZごとにEIPを渡す手動モードになります。

```hcl
# 自動モード: availability_zone_addressを省略するとAWSがAZとEIPを管理する
resource "aws_nat_gateway" "regional" {
  vpc_id            = aws_vpc.main.id
  availability_mode = "regional"
  connectivity_type = "public"
}

# プライベートサブネットのルートはAZに関係なく同じRNAT IDを指す
resource "aws_route" "private_default" {
  route_table_id         = aws_route_table.private.id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.regional.id
}
```

Regional NAT Gatewayのルートテーブルには**AWS Transit Gatewayも有効な経路**として指定できます。一方で**Private NATは非対応**なので、CIDRが重なるネットワークをプライベートNATでつなぐ用途ではZonal NAT Gatewayを使います。制約のあるAZでもサポートされません。

### 2.4 Zonalを残すべき場合

- Private NATが必要なとき — CIDRが重なるVPCやオンプレミスをプライベートNAT経由でTransit Gatewayへ流すパターン。
- パートナーのファイアウォール許可リストを固定したいとき — 自動モードは接続が増えるとEIPを最大32個まで追加するため、許可リストが動きます。手動モードでEIPを固定するか、Zonal NATを使います。
- 制約のあるAZや、AZごとにEIPを直接管理したいとき。

## 3. GatewayエンドポイントとInterfaceエンドポイント — PrivateLink

### 3.1 2方式の違い

| 項目 | Gatewayエンドポイント | Interfaceエンドポイント（AWS PrivateLink） |
|---|---|---|
| 対象 | S3、DynamoDB、S3 Express One Zone | ほとんどのAWSサービスと自社・パートナーサービス |
| コスト | 追加料金 $0 | AZごとの時間単価＋データ処理料金 |
| 仕組み | ルートテーブルのプレフィックスリスト経路 | 指定サブネットにエンドポイントENIを作りDNSで接続 |
| VPC外への拡張 | 不可 — VPN・Direct Connect・Peering・Transit Gatewayから使えない | 可 — オンプレミス、他VPC・リージョン、サービス公開 |
| DNS | 不要（ルーティングが処理） | Private DNSで公開エンドポイント名を私有IPに解決 |
| 帯域・MTU | VPCルーティングに従う | エンドポイント当たりAZごと10 Gbpsから最大100 Gbpsに自動拡張、MTU 8,500バイト |

Interfaceエンドポイントは**指定したサブネットごとにENIを作り、サブネットIPを1つずつ消費**します。IPに余裕のないEKS環境では、エンドポイント数×AZ数だけ先にIPが減ることをサイジングに入れます。

### 3.2 PrivateLinkのデータ処理料金

InterfaceエンドポイントにはAZごとの時間単価が別にかかり、データ処理料金は**リージョン内の全Interfaceエンドポイントの月間合計処理量**で段階が分かれます。

| リージョン内の月間合計処理量 | GB当たりデータ処理料金 |
|---|---|
| 最初の1 PB | $0.01 |
| 次の4 PB | $0.006 |
| 5 PB超 | $0.004 |

この段階料金は2021年7月から適用され、S3やKinesisのような大容量サービスをInterfaceエンドポイントで読むワークロードを前提としています。とはいえS3をInterfaceエンドポイントで読む方がGatewayエンドポイントより安くなるわけではありません。Gatewayエンドポイントは処理量にかかわらず $0 なので、**VPC内からS3を読むトラフィックは常にGatewayエンドポイントが最安の経路**です。

### 3.3 S3はGatewayとInterfaceを併用し、Private DNSを分岐させる

オンプレミスからもS3をプライベートに使いたい場合はInterfaceエンドポイントが必要です。しかしInterfaceエンドポイントでPrivate DNSを有効にすると、**VPC内のS3トラフィックまで全て有料のInterfaceエンドポイントへ流れ**、無料のGateway経路を失います。AWSがドキュメントで案内している答えが併用です。

- VPC内のアプリケーションは**Gatewayエンドポイント**（無料）でS3へアクセスします。
- オンプレミスのアプリケーションは**Interfaceエンドポイント**（Resolverのインバウンドエンドポイント経由）でアクセスします。

これを有効にする設定が**「Private DNS only for inbound Resolver endpoint」**（`PrivateDnsOnlyForInboundResolverEndpoint`）です。InterfaceエンドポイントのPrivate DNSオプションでこれを有効にすると、VPC内のトラフィックはGatewayエンドポイントへ、オンプレミスのトラフィックだけがInterfaceエンドポイントへ向かいます。

注意点が2つあります。

1. このオプションは**GatewayとInterfaceの両方を提供するサービス、つまりS3のInterfaceエンドポイントでのみ**設定できます。
2. **同じサービスのGatewayエンドポイントがVPCに先に存在**している必要があります。ない場合は `InvalidParameter: To set PrivateDnsOnlyForInboundResolverEndpoint to true, the VPC ... must have a Gateway endpoint for the service.` エラーで作成に失敗します。

Terraform AWSプロバイダーには関連するIssueがあります。`dns_options` ブロックを省略するとプロバイダーがこの値を**既定でtrueに埋める**ため、GatewayエンドポイントなしでInterfaceエンドポイントを作ると失敗する問題です（#46404、2026-02登録・2026-03更新時点でopen）。Terraformでは値を明示する方が安全です。

```hcl
# 1) 無料のGatewayエンドポイント — VPC内のS3トラフィック用
resource "aws_vpc_endpoint" "s3_gateway" {
  vpc_id            = aws_vpc.main.id
  service_name      = "com.amazonaws.ap-northeast-2.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.private.id]
}

# 2) オンプレミス用のS3 Interfaceエンドポイント — VPC内はGatewayのまま
resource "aws_vpc_endpoint" "s3_interface" {
  vpc_id              = aws_vpc.main.id
  service_name        = "com.amazonaws.ap-northeast-2.s3"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = aws_subnet.private[*].id
  security_group_ids  = [aws_security_group.endpoint.id]
  private_dns_enabled = true

  dns_options {
    private_dns_only_for_inbound_resolver_endpoint = true
  }
}
```

Gatewayエンドポイントのルート関連付けは、**サブネットを追加するたびに**確認し直します。プライベートルートテーブルを作るモジュールで `route_table_ids` に自動で入れるようにし、`describe-vpc-endpoints` で関連付け一覧を定期的に突き合わせるのが安全です。

### 3.4 エンドポイントのクォータと帯域

| クォータ | 既定値 |
|---|---|
| VPC当たりInterface＋Gateway Load Balancerエンドポイント | 50（調整可） |
| リージョン当たりGatewayエンドポイント | 20（調整可）、VPC当たり最大255 |
| VPC当たりResourceエンドポイント | 200（調整可） |
| VPC当たりService Networkエンドポイント | 50（調整可） |
| エンドポイントポリシーの長さ | 20,480文字（調整不可） |
| エンドポイント帯域 | AZごと既定10 Gbps、自動で最大100 Gbps |
| MTU | 8,500バイト |

エンドポイントは**8,500バイトを超えるパケットを破棄し、Path MTU Discoveryに対応しません**（ICMP Fragmentation Neededを生成しません）。代わりにMSSクランピングを行うためTCPは通常問題ありませんが、大きなパケットを使うUDPプロトコルではMTUを合わせる必要があります。なお、VPC LatticeのResource・Service NetworkエンドポイントにはほとんどのリージョンでAZ当たり**500 Gbps**が提供されます。

## 4. VPC間接続の選択肢 — Peering、Transit Gateway、VPC Lattice、Cloud WAN

### 4.1 一覧比較

| 項目 | VPC Peering | Transit Gateway | VPC Lattice | AWS Cloud WAN |
|---|---|---|---|---|
| 形 | VPCの1:1 | リージョンハブ | L7サービスネットワーク | マルチリージョンのグローバルバックボーン |
| 拡張単位 | ペアごとに1つ | TGW当たりアタッチメント5,000 | サービス・リソース単位 | ポリシー・セグメント |
| CIDR重複 | 不可 | ルーティングで分離 | 無関係 | 無関係 |
| 特徴 | 非推移的、同一AZは無料 | ルートテーブル分離・PBR | IAM認証・重み付きルーティング | 宣言的ポリシー、自動承認 |
| 帯域 | ペア単位 | VPCアタッチメント・AZ当たり最大100 Gbps | LatticeエンドポイントAZ当たり500 Gbps | グローバル |

### 4.2 VPC Peering — 最も安く、最も早く複雑になる

Peeringは1:1で**非推移的**です。AとB、BとCがピアでもAはCと通信できません。CIDRが重なると作れません。VPCが増えると接続数は二乗で増え、`n × (n − 1) / 2` なので**10 VPCのフルメッシュには45本**のピアリングが必要です。その代わり、同じAZ内のピアリングトラフィックは $0 でレイテンシも最も低くなります。**大容量をやり取りする単一のペア**（データレイクVPCと分析VPCなど）には今でも良い選択です。

### 4.3 Transit Gateway — リージョンハブの標準

Transit Gateway（TGW）は各VPCをハブに1回だけアタッチし、ルートテーブルで分離と転送を制御します。2026年12月のドキュメント時点の主な数値は次のとおりです。

- TGW当たり**アタッチメント5,000**（調整可）、アカウント・リージョン当たりTGW 5つ、VPC当たりTGW 5つ
- TGW当たりルートテーブル20（調整可）、**ポリシーテーブル20（調整不可）**、顧客管理ポリシー項目の合計200
- 1つのTGWの全ルートテーブル合計でルート10,000
- VPCアタッチメント当たり**AZごと最大100 Gbps（方向ごと、受信100＋送信100）**、AZごと毎秒750万パケット

ルーティングは既定では宛先ベースですが、**Policy-Based Routing（PBR）**により**送信元・宛先CIDR、ポート、プロトコル**でフローを分類し、別のルートテーブルへ送れます。ポリシーテーブルは最初に一致したルールでルートテーブルを選び、追加料金はありません。TGWはAWS RAMで他のアカウント・組織に共有します。Regional NAT GatewayのルートテーブルにもTGWを経路として指定できます。

### 4.4 VPC Lattice — L7サービスネットワークとTCPリソース

VPC Latticeはネットワークではなく**サービス接続**のレイヤーです。

- **Latticeサービス**: HTTP・HTTPS・gRPCのサービスネットワーク。サービス間呼び出しに**IAM認証**、重み付きルーティング、リスナールールを付けられ、CIDRの重複は関係ありません。サービス当たりの既定帯域はAZごと10 Gbpsです。
- **VPC Resources**: データベース、オンプレミスのエンドポイント、IP・DNS名・ARN・CIDR範囲を公開します。**TCPのみ、かつ利用者→リソースの一方向**です。リソースゲートウェイがプロバイダーVPCの入口となり、CIDRタイプはトンネルエンドポイント（GENEVEカプセル化）でアクセスします。Resource ConfigurationとサービスネットワークはRAMで共有し、CIDRの重複が許されます。

### 4.5 AWS Cloud WAN

Cloud WANは複数リージョンのVPC・VPN・Direct Connectを1つの**宣言的ネットワークポリシー**（コアネットワーク、セグメント、アタッチメントポリシー）で束ねるグローバルバックボーンです。アタッチメント当たりのコストはTGWより高いものの、リージョンごとに同じ設定を繰り返す必要がありません。

```mermaid
flowchart TB
  S["VPC間・オンプレミス接続の要件"] --> Q1{"AWSサービスだけで<br/>足りるか？"}
  Q1 -->|"はい"| Q2{"S3・DynamoDB<br/>系か？"}
  Q2 -->|"はい"| G["Gatewayエンドポイント<br/>追加料金 $0"]
  Q2 -->|"いいえ"| I["Interfaceエンドポイント<br/>AZ時間単価＋GB単価"]
  Q1 -->|"いいえ"| Q3{"L7 HTTP・gRPCの<br/>サービス呼び出し？"}
  Q3 -->|"はい"| L["VPC Lattice<br/>IAM認証・重み付きルーティング"]
  Q3 -->|"いいえ"| Q4{"VPCは2〜3個か？"}
  Q4 -->|"はい"| P["VPC Peering<br/>1:1・非推移的"]
  Q4 -->|"いいえ"| Q5{"マルチリージョンの<br/>グローバルバックボーン？"}
  Q5 -->|"はい"| CW["AWS Cloud WAN"]
  Q5 -->|"いいえ"| T["Transit Gateway<br/>リージョンハブ・ルート分離"]
```

### 4.6 選ぶ順番

1. **AWSサービスへのトラフィックだけ**ならエンドポイントを先に見ます。S3・DynamoDBなら無料のGatewayエンドポイント、それ以外はInterfaceエンドポイント。
2. **L7のサービス間呼び出し**（HTTP・gRPC）ならVPC Latticeを検討します。IAM認証や重み付きルーティングが不要ならPrivateLinkのInterfaceエンドポイントで十分です。
3. **VPCが2〜3個**ならPeeringがコスト・レイテンシの両方で有利です。CIDRが重ならないことが前提です。
4. **VPCが増え、ネットワーク分離が必要**ならTransit Gateway。CIDRが重なる環境はプライベートNAT（Zonal）＋TGWで迂回します。
5. **複数リージョンを同じポリシーで**束ねるならCloud WAN。

## 5. EKSのサブネット設計とIP枯渇対策

### 5.1 サブネットサイズ — /19とコントロールプレーンのX-ENI

EKSでIP枯渇はノードより先に**サブネットのアドレス空間**で起きます。eksctlが作る既定のサブネットは `/19` で8,192個のアドレスを持ちます。AWSはどのサブネットでも5個（ネットワークアドレス、VPCルーター、DNS、予約、ブロードキャスト）を予約するため、実際に使える数は**8,187個**です。

コントロールプレーンもアドレスを使います。EKSはクラスター作成時に指定したサブネットへ**クロスアカウントENI（X-ENI）を2〜4個**作り、クラスターのアップグレード時には新しいX-ENIを作ってから古いものを削除します。ドキュメントでは、クラスターサブネットはそれぞれ最低6個のIPが必要で、**最低 `/28`（16個）を推奨**しています。そのためクラスターサブネットはワーカーノードと分け、`/28` 以上で専用にするのが無難です。EKS 1.38のPodリソースとProbeの設計は[KubernetesのProbeとリソース制限の実務設計](/ja/posts/k8s-probes-and-resources-design/)、DNSは[Kubernetes DNSとCoreDNSの実務設計](/ja/posts/kubernetes-dns-coredns-nodelocal-design/)へ続きます。

### 5.2 VPC CNIがIPを取る4つの方法

既定のVPC CNIは、ノードのプライマリENIが属するサブネットから**セカンダリIPを1個ずつ**取ってPodに割り当てます。ノードに付けられるENI数とENI当たりIP数はインスタンスタイプで決まるため、大きなインスタンスでもPod密度が思ったより低くなります。枯渇を防ぐ手段は4つです。

- **Prefix Delegation** — `ENABLE_PREFIX_DELEGATION=true`。IPv4クラスターはVPC CNI **1.9.0以上**、IPv6クラスターは1.10.1以上が必要で、**AWS Nitroベースのインスタンス**である必要があります。セカンダリIPの代わりに**`/28`（16 IP）プレフィックス**をENIに付け、Podにはその中の `/32` を割り当てます。IPv6クラスターは `/80` プレフィックスを使い、既定で有効です。Podが動いている状態でも切り替えられますが、kubeletの `maxPods` はノードの再起動・再作成が必要です。
- **Enhanced Subnet Discovery** — `ENABLE_SUBNET_DISCOVERY`（VPC CNI 1.18.0以上、**既定でtrue**）。ノードがあるサブネットと `kubernetes.io/role/cni` タグが付いたサブネットのうち、空きIPが最も多いサブネットを選んでセカンダリENIを作ります。`false` のとき、または `DescribeSubnets` 権限がないときはノードのサブネットだけを使います。
- **Custom Networking** — Podをノードと別のサブネットに置きます。セカンダリVPC CIDRとして**RFC 6598 `100.64.0.0/10` 帯**を推奨し、`ENIConfig` カスタムリソースでPod用サブネットとセキュリティグループを指定します。プライマリENIはホストネットワークのPodとSNATを担当するので、プレフィックス委任なしで使うとノード当たりのPod数が減ります。既存ノードはドレイン・入れ替えをして新しいENIConfigを反映する必要があります。
- **IPv6 / Dual-stack** — 根本的な解決策です。IPv6クラスターは `/80` プレフィックス委任が既定なので、IPv4アドレスの枯渇自体がなくなります。

プレフィックス委任の典型的な失敗は**サブネットの断片化**です。散らばったセカンダリIPのせいで連続した `/28` ブロックがなければ、ENIにプレフィックスを付けられず、VPC CNIのログに次のエラーが残ります。

```text
InsufficientCidrBlocks: The specified subnet does not have enough free cidr blocks to satisfy the request
```

解決は、**Subnet CIDR Reservation**でプレフィックス用の領域を予約するか、プレフィックス専用の新しいサブネットを作ってノードを移すことです。予約タイプは `prefix` で、予約した領域はIPが解放されても他の用途に再割り当てされず、連続ブロックが保たれます。

```mermaid
flowchart TB
  A["Pod作成リクエスト"] --> B{"IPv6・Dual-stack<br/>クラスターか？"}
  B -->|"はい"| C["/80 IPv6プレフィックス<br/>実質的に枯渇なし"]
  B -->|"いいえ"| D{"プレフィックス委任<br/>有効か？"}
  D -->|"いいえ"| E["セカンダリIPを1個ずつ<br/>ENIスロット上限に制限"]
  D -->|"はい"| F["Nitro ENIに/28を割り当て<br/>16 IP単位"]
  F --> G{"サブネットに連続した<br/>/28の空きがあるか？"}
  G -->|"いいえ"| H["InsufficientCidrBlocks<br/>Subnet CIDR Reservation"]
  G -->|"はい"| I["プレフィックスから/32を取得<br/>Podへ割り当て"]
  E --> J["サブネット枯渇時は<br/>Custom Networking<br/>100.64.0.0/10セカンダリCIDR"]
  H --> J
  J --> K["ノードとPodのサブネットを分離<br/>ENIConfigで指定"]
```

### 5.3 設定例

```bash
# 1) サブネットCIDR予約 — プレフィックス委任用の連続空間を確保
aws ec2 create-subnet-cidr-reservation \
  --subnet-id subnet-0abc1234 \
  --reservation-type prefix \
  --cidr 10.0.16.0/24

# 2) プレフィックス委任＋ウォームプール — MINIMUMで事前確保、WARMは小さく
kubectl set env daemonset aws-node -n kube-system \
  ENABLE_PREFIX_DELEGATION=true \
  MINIMUM_IP_TARGET=30 \
  WARM_IP_TARGET=2

# 3) Enhanced Subnet Discoveryの状態確認（1.18.0以上で既定true）
kubectl describe ds aws-node -n kube-system | grep ENABLE_SUBNET_DISCOVERY
```

ウォームプールの変数はコストとAPI呼び出しのトレードオフです。既定は `WARM_ENI_TARGET=1` で、**ENI1つとそのIPをすべて**暖めておきます。`WARM_IP_TARGET` を設定すると `WARM_ENI_TARGET` は無視されます。ドキュメントが勧める組み合わせは、**`MINIMUM_IP_TARGET` で想定Pod数分を先に確保し、`WARM_IP_TARGET` は小さく**する方法です。例えばノード当たり30 Podなら、`WARM_IP_TARGET=30` は30＋30＝60個のIPを使いますが、`MINIMUM_IP_TARGET=30` と `WARM_IP_TARGET=2` なら32個でほぼ半分です。`WARM_IP_TARGET` を低くしすぎるとEC2 API呼び出しが増えてスロットリングが起きるため、大きなクラスターでは `MINIMUM_IP_TARGET` と併用します。

Custom Networkingは `ENIConfig` でサブネットとセキュリティグループを指定します。

```yaml
apiVersion: crd.k8s.amazonaws.com/v1alpha1
kind: ENIConfig
metadata:
  name: pods-a
spec:
  subnet: subnet-0podsubnet
  securityGroups:
    - sg-0podsg
```

```bash
kubectl set env daemonset aws-node -n kube-system \
  AWS_VPC_K8S_CNI_CUSTOM_NETWORK_CFG=true
# その後、新しいノードを作成し、既存ノードはドレインして入れ替える
```

CIDRが重なるオンプレミスとEKSをつなぐ必要があるなら、Transit Gatewayの区間にプライベートNAT（Zonal）を置くパターンを検討します。こうしたインフラは[Terraform・OpenTofuのIaC実務設計](/ja/posts/terraform-opentofu-iac-production-design/)で管理します。Pod間通信の制御は[Kubernetes NetworkPolicyとCilium](/ja/posts/kubernetes-networkpolicy-cilium-ebpf-design/)で扱っています。

## 6. 確認コマンド、トラブルシューティング、チェックリスト

### 6.1 運用確認コマンド

```bash
# 1) NAT Gatewayのモード・状態・VPC
aws ec2 describe-nat-gateways \
  --query 'NatGateways[].{id:NatGatewayId, mode:AvailabilityMode, state:State, vpc:VpcId}' \
  --output table

# 2) サブネットごとの空きIP — EKSサブネットの枯渇を監視
aws ec2 describe-subnets --filters Name=vpc-id,Values=vpc-0abc1234 \
  --query 'Subnets[].{id:SubnetId, az:AvailabilityZone, cidr:CidrBlock, free:AvailableIpAddressCount}' \
  --output table

# 3) VPC CNIのプレフィックス・IP割り当てエラー
kubectl logs -n kube-system -l k8s-app=aws-node --tail=200 \
  | grep -iE 'InsufficientCidrBlocks|failed to allocate|ENI'

# 4) InterfaceエンドポイントのPrivate DNSオプション確認
aws ec2 describe-vpc-endpoints \
  --filters Name=vpc-endpoint-type,Values=Interface \
  --query 'VpcEndpoints[].{svc:ServiceName, dns:DnsOptions.PrivateDnsOnlyForInboundResolverEndpoint, pdns:PrivateDnsEnabled}'
```

経路そのものが意図どおりか確認するには、VPC Reachability Analyzerで送信元ENIから宛先（エンドポイントENIやS3プレフィックスリスト）までの経路を分析するか、VPC Flow LogsでNAT GatewayのENIへ向かうトラフィックを見ます。性能問題に見えるときは[Linux TCPとカーネルネットワークチューニング](/ja/posts/linux-tcp-kernel-tuning-production-design/)と[タイムアウトとコネクションプール](/ja/posts/timeout-and-connection-pool-design/)を合わせて確認します。

### 6.2 症状別トラブルシューティング

| 症状 | 原因 | 確認 | 解決 |
|---|---|---|---|
| S3の料金だけ急増、エラーなし | 新しいサブネットのルートにS3プレフィックスリスト経路がない | `describe-route-tables` | すべてのプライベートルートテーブルにGatewayエンドポイントを関連付け |
| インターネット遅延＋`DataTransfer-Regional-Bytes` | NAT Gatewayが別AZ | AZ IDを比較 | AZごとのZonal NAT、またはRegional NATの自動モード |
| 新AZデプロイ直後にAZ間料金 | Regional NATの拡張中（最大60分） | `describe-nat-gateways` のAZ一覧 | 拡張を待つ、急ぐなら手動モードで先行指定 |
| Regional NATが新しいAZに広がらない | 手動モード、または制約のあるAZ | `AvailabilityMode` | 自動モードに切替、またはZonalを使用 |
| Private NATが必要 | Regional NATは非対応 | — | Zonal NAT Gatewayのプライベート接続 |
| S3トラフィックがInterfaceエンドポイントで課金 | Private DNSを全体で有効にした | `DnsOptions` | Gatewayエンドポイント＋inbound Resolverのみ |
| Interfaceエンドポイント作成が `InvalidParameter` | 同じサービスのGatewayエンドポイントがない | エラーメッセージ | Gatewayエンドポイントを先に作成 |
| オンプレミスからGatewayエンドポイントに届かない | GatewayはVPC専用 | — | Interfaceエンドポイント＋Resolverインバウンド・DX |
| Podが `InsufficientCidrBlocks` で失敗 | サブネットの断片化 | aws-nodeログ | Subnet CIDR Reservation、または専用サブネット |
| ノードに新しいPodが乗らない | サブネットの空きIP不足 | `AvailableIpAddressCount` | Enhanced Subnet Discovery・Custom Networking |
| インスタンスの割にPodが少ない | ENIスロット上限、プレフィックス未設定 | `maxPods` | Prefix Delegation＋kubelet `maxPods` の更新 |
| スケールアウト時にEC2 APIスロットリング | `WARM_IP_TARGET` が低すぎる | CNIログ | `MINIMUM_IP_TARGET` を併用 |
| `kubectl exec`・ログ配信が失敗 | クラスターサブネットのIP不足（X-ENI） | クラスターサブネットの空きIP | クラスターサブネットを `/28` 以上の専用に分離 |

### 6.3 チェックリスト12項目

1. すべてのプライベートルートテーブル（セカンダリCIDRの新サブネットを含む）にS3・DynamoDB Gatewayエンドポイントの関連付けがあるか。IaCで強制しているか。
2. ワークロード・マウントターゲット・NAT Gatewayは**AZ ID基準**で同じAZにあるか。
3. NAT GatewayをAZごとに1つ置いたか、Regional NAT Gatewayの自動モードを使っているか。
4. Regional NATのAZ拡張遅延（平均15〜20分、最大60分）をデプロイ計画に入れたか。
5. 手動モードでNATがないAZのトラフィックがランダムなAZへルーティングされることを理解しているか。
6. Private NATや固定EIPの許可リストのためZonal NATを残す場所はどこか。
7. S3 Interfaceエンドポイントで「Private DNS only for inbound Resolver endpoint」を有効にし、同じサービスのGatewayエンドポイントを先に作ったか。
8. Interfaceエンドポイントを2つ以上のAZに置き、サブネットIP・セキュリティグループ・エンドポイントポリシーを確認したか。
9. エンドポイントのクォータ（Interface 50/VPC、Gateway 20/リージョン）とポリシー20,480文字の上限を管理しているか。
10. VPC間接続はVPC数・CIDR重複・L7要件を基準にPeering/TGW/Lattice/Cloud WANのどれを選んだか文書化したか。
11. EKSサブネットは `/19` 以上で、クラスターサブネットはX-ENI用の `/28` 以上を専用にしているか。
12. Prefix Delegation・Enhanced Subnet Discovery・Custom Networking・ウォームプール調整を適用し、IPv6移行計画があるか。

### 6.4 まとめ

この記事の結論は3つです。

1つ目、**S3・DynamoDBのトラフィックはルートテーブルで決まります。** Gatewayエンドポイントを作ったかどうかではなく、トラフィックが出ていくサブネットのルートテーブルにプレフィックスリスト経路があるかが重要です。サブネットを追加するたびに確認します。

2つ目、**コストは同じAZの中から始まります。** AZ間料金はAZ境界を越えた瞬間から付くので、NAT・マウントターゲット・エンドポイントをワークロードと同じAZに置き、AZ名ではなくAZ IDで検証します。Regional NAT Gatewayはこのミスを構造的に減らしますが、AZ拡張に最大60分かかり、Private NATは非対応です。

3つ目、**VPC間接続とEKSのIPは、選択肢を先に絞れば答えが出ます。** AWSサービスならエンドポイント、L7サービス呼び出しならVPC Lattice、VPCが2〜3個ならPeering、多ければTransit Gateway、マルチリージョンのポリシーならCloud WANです。EKSは `/19` サブネットとクラスターサブネット `/28` の分離、Prefix DelegationとSubnet CIDR Reservation、Custom Networking、最後にIPv6まで順に重ねるのが現実的です。
