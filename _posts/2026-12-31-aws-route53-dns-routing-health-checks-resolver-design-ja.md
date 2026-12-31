---
layout: post
title: "AWS Route 53実務設計：AliasとCNAME、ルーティング、ヘルスチェック、ARC、Resolverまで"
summary: "Route 53のAlias・CNAMEと課金、2026年のAZ affinityとルーティングポリシー、ヘルスチェック・ARC、Resolver・プライベートホストゾーン、DNS FirewallとAdvanced Hosted Zoneまで公式ドキュメントで整理した実務設計ガイドです。"
image: /img/og/aws-route53-dns-routing-health-checks-resolver-design-ja.png
image_alt: "AWS Route 53実務設計：AliasとCNAME、ルーティング、ヘルスチェック、ARC、Resolverまで"
category: 開発
lang: ja
ref: aws-route53-dns-routing-health-checks-resolver-design
permalink: /ja/posts/aws-route53-dns-routing-health-checks-resolver-design/
---

<dl class="facts">
  <div><dt>標準クエリ100万件</dt><dd>$0.40</dd></div>
  <div><dt>Aliasクエリ</dt><dd>無料</dd></div>
  <div><dt>AWSヘルスチェック</dt><dd class="long">50<small>個無料</small></dd></div>
  <div><dt>AZ affinity 100万件</dt><dd>$2.40</dd></div>
</dl>

Route 53は名前だけ聞くと「ドメインを買ってAレコードを1つ付ける場所」です。ところが本番で使うと、すぐにこういう疑問が出てきます。apexにCNAMEは置けないのに、どうやってALBを付けるのか。Aレコードだけ作ったのに、なぜ100万件あたりの料金がほぼ倍になるのか。重み付きルーティングでweightを0にすると本当にトラフィックは外れるのか。ヘルスチェックが全部落ちたらRoute 53は何も返さないのか。オンプレミスDNSがプライベートホストゾーンを見つけられないのはなぜか。そして2025年末から2026年末にかけて、このサービスにはかなりの数の機能が追加されました。

2025年11月26日には、`us-east-1`が障害中でも公開DNSレコードを変更し続けられる**Accelerated Recovery**が登場しました。2026年3月9日には、30リージョンでanycast DNSを提供する**Route 53 Global Resolver**が一般提供(GA)となりました。4月14日にはResolverのInboundエンドポイントの**DNS64**と、Outboundエンドポイントの**IPv6インターネットフォワーディング**が開きました。2026年11月には**Record set protection**(11月12日)、**DNS Firewall Automated Allowlists**と**Infobloxパートナールールのプレビュー**(11月17日)、そして11月20日には**Advanced Hosted Zones・Change Guardrails・Public DNS fallback・AZ-affinityルーティング**がまとめて入ってきました。

この記事は2026年12月時点の公式ドキュメント(`docs.aws.amazon.com/Route53/`、料金ページ、What's New)を確認し、実務で順番に出会う判断を整理します。ドル金額は特別な表記がない限り米国東部(バージニア北部、`us-east-1`)の料金です。

1. レコードとホストゾーン — Alias vs CNAME、TTL・課金、SOAとネガティブキャッシュ、DNSSEC
2. ルーティングポリシー — 9ポリシーの比較、Weighted・Failoverの落とし穴、2026年のAZ-affinity
3. ヘルスチェック・フェイルオーバー・ARC — 18%ルール、fail-open、プライベートエンドポイントのヘルスチェック
4. VPC Resolver・プライベートホストゾーン — エンドポイント、Profiles、Global Resolver
5. セキュリティ・ガバナンス — DNS Firewall、Change Guardrails、ホストゾーンのティア、Record set protection、Accelerated Recovery
6. クライアント側DNSキャッシュ・トラブルシューティング・チェックリスト12項目

## 1. レコードとホストゾーン — Alias vs CNAME、TTL・課金、SOA・DNSSEC

### 1.1 AliasとCNAMEは同じ「別名」ではない

どちらも「別の名前を指すレコード」ですが、制約と料金は正反対です。公式の比較文書を実務向けに要約すると次のとおりです。

| 項目 | Aliasレコード | CNAMEレコード |
|---|---|---|
| 指せる対象 | AWSリソース(ELB・CloudFront・API Gateway・S3ウェブサイトエンドポイント・VPCエンドポイント・App Runner・AppSync・OpenSearch・Lightsail・Global Accelerator・VPC Lattice)、または同じホストゾーンのレコード(NS・SOAを除く) | 任意のDNS名 |
| ゾーンapex(`example.com`) | 作成可。ただしapexから同じゾーンの**CNAMEレコード**を指すAliasは不可 | 作成不可 |
| レコードタイプ | AWSリソース対象はA・AAAA、同一ゾーンのレコード対象はNS・SOA以外の全タイプ | CNAME |
| TTL | 設定不可。AWSリソース対象は対象の既定値(ALBは60秒)、同一ゾーンのレコード対象はそのレコードのTTL | 自分で指定 |
| クエリ課金 | 下記11サービスのA/AAAA Aliasは無料。同一ゾーンの非Aliasレコード対象は標準料金 | 照会ごとに課金。Route 53ゾーンの名前を指すと2クエリ課金 |
| 値の更新 | 対象AWSリソースのIP変更をRoute 53が自動追跡 | 対象名だけを返す |

AliasはDNS標準ではなくRoute 53独自の拡張です。クエリが来るとRoute 53は対象リソースの**現在の**アドレスをその場で返すので、ELBやCloudFrontのIPが変わってもレコードを編集する必要はありません。同じ理由でTTLは指定できず、対象が決めた値に従います。逆に同じゾーンの別レコードを指すAliasは、そのレコードのタイプとTTLをそのまま継承し、NS・SOA以外ならどのタイプでも使えます。

無料になるAlias対象は料金ページに並ぶ11個です — Elastic Load Balancing、CloudFront、Elastic Beanstalk、API Gateway、VPCエンドポイント、S3ウェブサイトエンドポイント、App Runner、AppSync、OpenSearch、Lightsail、Global Accelerator。ここに2025年6月25日**VPC Latticeサービスのドメイン**向けAliasが加わりました(カスタムドメインを持つLatticeサービスのみ、`Evaluate target health`はNo推奨)。

```mermaid
flowchart TB
  Q["クライアントの照会"] --> P{"レコード種別"}
  P -->|"Alias"| D["AWSリソースのIPで応答"]
  P -->|"同一ゾーンAlias"| S["対象レコードの値を使用"]
  P -->|"CNAME"| C1["対象名を再照会"]
  C1 --> C2["2回目のクエリを課金"]
  D --> F["ELBとCloudFront"]
  S --> F
```

### 1.2 課金とTTLの落とし穴 — Aだけ作るとAAAAが課金される

クエリ単価はルーティングポリシーで変わります。公開ホストゾーンの標準クエリは100万件あたり`$0.40`(月10億件超は`$0.20`)、Latency-based `$0.60`(`$0.30`)、Geolocation・Geoproximity `$0.70`(`$0.35`)、IP-based `$0.80`(`$0.40`)、AZ affinity `$2.40`(ボリュームティアなし)です。Aliasでも次の3つの場合は無料になりません。

- **Aliasチェーンが同一ゾーンの非Aliasレコードで終わる**場合は標準クエリ料金が付きます。Alias → Alias → ELBのように最後がAWSリソースならチェーン全体が無料です。
- **名前は一致するがタイプが違う**場合は標準料金です。AレコードだけがありAAAAがないところへブラウザがAAAAを送ると課金されます。最近のブラウザはAとAAAAを同時に送るので、IPv6を使わなくても**AAAA Aliasも一緒に作る**のが課金とレイテンシの両方で得です。
- **存在しない名前(NXDOMAIN)と、タイプのない名前(NODATA)** も標準クエリとして課金されます。ネガティブ応答にも料金がかかるということです。

CNAMEは照会ごとに課金され、Route 53ホストゾーンの名前を指すCNAMEは**2クエリ**として課金されます。Route 53がCNAME名を返し、リゾルバーがその名前をもう一度照会するためです。他のDNS事業者の名前を指すならRoute 53側では1クエリです。同じ理由で、apex→`www`をCNAMEではなくAliasにすればapexに届いたクエリ1件だけの課金になり、`www`もAliasにしておけばそのクエリも無料になります。

TTLでよく踏む落とし穴は3つです。

- ヘルスチェックと併用するレコードはTTLを**60秒以下**にすることを文書が勧めています。検知時間が`TTL + (interval × threshold)`だからです。
- 同じ名前・タイプのWeightedレコードは**全レコードのTTLが同じ**でなければなりません。ELB Alias(60秒)と混ぜるなら、非Aliasレコードも60秒に揃えると重みが意図どおりに働きます。
- Aliasはコンソール・APIがTTL指定を拒否するので、CloudFormationやTerraformで`ttl`を併記するとデプロイが失敗します。

### 1.3 SOAとネガティブキャッシュ — 作ったばかりのレコードがNXDOMAINになる理由

Route 53は公開ホストゾーンを作るとNSレコードと一緒にSOAレコードを自動作成します。既定値はおおよそ次の形です。

```text
ns-2048.awsdns-64.net. hostmaster.example.com. 1 7200 900 1209600 86400
```

末尾の値(MINIMUM、86400秒)とSOAレコード自身のTTL(既定**900秒**)の**小さい方**がネガティブキャッシュ時間になります。既定なら15分です。つまりレコードを誤って消し、1分後に作り直しても、その間に照会したリゾルバーは最大15分間NXDOMAINを返し続けます。逆方向も危険です。レコードを作る**前に**誰かが名前を照会していたら、レコードを作った後もそのリゾルバーはさらに15分待ちます。

- パイプラインでレコードを消して作り直すのではなく、`UPSERT`で値だけを変えます。
- サービス公開前に名前を照会しておかず、先にレコードを作っておきます。
- ネガティブTTLを短くすると打ち間違い・削除からの復旧は速くなりますが、存在しない名前を繰り返し照会するトラフィックのクエリ料金が増えます。

### 1.4 DNSSEC — 署名は公開ゾーンのみ、検証はVPC単位

DNSSEC署名は**公開ホストゾーン専用**です。プライベートホストゾーンにはKSKを作れず署名も有効にできません。VPC内の署名検証は別に**VPC単位のDNSSEC validation**を有効にします。

- **キー構成**: KSKは利用者が所有するAWS KMSの**非対称カスタマー管理キー**(キースペック`ECC_NIST_P256`、用途sign and verify、`us-east-1`にあること)を土台にし、キーポリシーで`dnssec-route53.amazonaws.com`に`DescribeKey`・`GetPublicKey`・`Sign`を許可します。ZSKはRoute 53が管理します。KSKはゾーンあたり最大2つです。
- **TTL上限**: 署名を有効にするとゾーンのTTLが最大**1週間**に制限されます。1週間より大きいTTLを書いてもエラーにはなりませんが、Route 53が1週間に強制します。
- **信頼チェーン**: 署名を有効にした後、親ゾーン(またはドメイン登録事業者)に**DSレコード**を入れないと、検証リゾルバーは署名を確認しません。Route 53が登録事業者なら、コンソールでキータイプ・アルゴリズム(ECDSAP256SHA256、タイプ13)・ダイジェスト(SHA-256、タイプ2)・公開鍵を入力します。文書は有効化前にゾーンの最大TTLを1時間へ下げ、DS TTLを5分(300秒)にすることを勧めています。
- **運用アラーム**: `DNSSECInternalFailure`と`DNSSECKeySigningKeysNeedingAction`をCloudWatchアラームにしてください。署名エラーが起きるとゾーン全体が解決不能になり得ます。
- **VPC検証**: VPCのDNSSEC validationを有効にすると、VPC Resolverが公開の署名済み名前を検証し、署名が不正なら`SERVFAIL`を返します。有効化・無効化に数分かかり、公開レコードの解決に影響し得るので、まずテストVPCで確認します。VPC ResolverはDO(EDNS)ビットとCDビットを無視するため、DNSSECレコードを返さずADビットも立てません。

```bash
# KSK作成 → 署名有効化 → DSレコードの材料を確認 (us-east-1)
aws route53 create-key-signing-key \
  --hosted-zone-id Z1D633PJN98FT9 \
  --key-management-service-arn arn:aws:kms:us-east-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab \
  --name prod-ksk-2026 --status ACTIVE --caller-reference prod-ksk-2026-12

aws route53 enable-hosted-zone-dnssec --hosted-zone-id Z1D633PJN98FT9
aws route53 get-dnssec --hosted-zone-id Z1D633PJN98FT9 --query 'KeySigningKeys[].Dnskey'

# VPC単位で検証を有効化
aws route53resolver update-resolver-dnssec-config --resource-id vpc-0abc1234 --validation ENABLE
```

## 2. ルーティングポリシー — 9ポリシー、Weighted・Failover、AZ-affinity

### 2.1 9つのポリシーを一覧で

2026年11月時点でRoute 53が提供するルーティングポリシーは9つです。プライベートホストゾーンで使えるか(文書基準)と単価を合わせて整理しました。

| ポリシー | 応答の選び方 | PHZ | 100万クエリ | 主な用途 |
|---|---|---|---|---|
| Simple | レコード1つ(値は複数可) | 可 | $0.40 | 単一エンドポイント、ラウンドロビンIP |
| Weighted | 重みの合計に比例してランダム | 可 | $0.40 | カナリア・ブルー/グリーン |
| Latency-based | リージョン間のレイテンシが最小 | 可 | $0.60 | マルチリージョン・アクティブ-アクティブ |
| Failover | PRIMARY / SECONDARY | 可 | $0.40 | アクティブ-パッシブDR |
| Geolocation | 利用者の国・大陸 | 可 | $0.70 | 規制・コンテンツの地域制限 |
| Geoproximity | リソース位置 + bias | 可 | $0.70 | リージョン間のトラフィック比調整 |
| Multivalue answer | 正常レコード最大8個をランダム | 可 | $0.40 | 簡易なクライアント分散 |
| IP-based | クライアントIPのCIDR | 不可 | $0.80 | ISP・社内網ごとの応答 |
| AZ-affinity (2026-11-20) | クエリの出発AZ・Zone Group・リージョン | 可 | $2.40 | 同一AZのリソースへ固定 |

IP-basedはアカウントあたりCIDRコレクション5個、コレクションあたり1,000ブロックまでで、保存するCIDRブロック1,000個までは無料です。それを超える分はブロックあたり月`$0.0015`です。AZ affinityはボリュームティアがなく、公開・プライベートホストゾーンのどちらもクエリごとに課金されます(商用リージョンのみ)。

同じ名前・タイプで作れるレコード数はポリシーごとに異なります。Weighted・Latency・Geolocation・Multivalue・IP-basedは100個、Geoproximityは30個が既定の上限で、1つのレコードセットに入る値は400個までです。

### 2.2 WeightedとFailoverでよく間違えること

**Weighted**は重みの合計を分母にして比率を決めます。よく使うパターンと落とし穴は次のとおりです。

- **weight 0**は応答候補から外れます。ヘルスチェックは回り続けるので正常に戻るのを観察でき、weightを上げればすぐ復帰します。デプロイ時のドレインに便利です。
- 同じ名前・タイプのWeightedレコードは**TTLがすべて同じ**でなければなりません。ELBを指すAliasはTTLが60秒に固定されるので、同じグループの非Aliasレコードも60秒に揃えます。TTLが違うと重みによる意図した比率が崩れると文書に明記されています。
- Weightedレコードにヘルスチェックを付けないとRoute 53はそのレコードを**常に正常**とみなします。重みの大きいレコードでヘルスチェックを忘れると、障害時に迂回されません。

**Failover**は`PRIMARY`と`SECONDARY`の2レコードの組み合わせです。ルールは4行で表せます。

- primaryが正常ならsecondaryの状態にかかわらずprimaryだけを返します。
- primaryが異常でsecondaryが正常ならsecondaryを返します。
- **両方とも異常ならprimaryを返します**(fail-open)。
- secondaryにヘルスチェックを付けなければ、primaryが異常なときはsecondaryを無条件に返します。

Failover Aliasレコードは`EvaluateTargetHealth`を必ず`true`にします。Aliasレコードにヘルスチェックを**直接**付けることは推奨されず、付けつつ`EvaluateTargetHealth`もYesにすると**両方が正常**でなければ応答しません。Aliasが同じゾーンの非Aliasレコード(例: Weightedレコード群)を指す場合は、そのレコード群にもヘルスチェックが必要です。

`EvaluateTargetHealth`が実際に運用上の利益を生む対象はELBと、ロードバランサーを持つElastic Beanstalkです。S3、VPCインターフェイスエンドポイント、API Gateway、Global Accelerator、OpenSearch、VPC Latticeのように高可用性で設計されたリソースでは効果がありません。フェイルオーバーが必要ならRoute 53のヘルスチェックを別に使います。

```hcl
# 公開ゾーン + apex Alias + Weightedレコード + ヘルスチェック
resource "aws_route53_zone" "main" {
  name    = "example.com"
  comment = "prod public zone"
}

# apex -> ALB。Aliasにttlは書かない(対象の既定値60秒)
resource "aws_route53_record" "apex" {
  zone_id = aws_route53_zone.main.zone_id
  name    = "example.com"
  type    = "A"

  alias {
    name                   = aws_lb.app.dns_name
    zone_id                = aws_lb.app.zone_id
    evaluate_target_health = true
  }
}

resource "aws_route53_health_check" "blue" {
  fqdn              = "blue.example.com"
  port              = 443
  type              = "HTTPS"
  resource_path     = "/healthz"
  failure_threshold = 3      # 既定3、範囲1〜10
  request_interval  = 30     # 10にするとfast intervalオプション料金
  search_string     = "ok"   # 文字列マッチングオプション料金
}

resource "aws_route53_record" "app_blue" {
  zone_id         = aws_route53_zone.main.zone_id
  name            = "app.example.com"
  type            = "A"
  ttl             = 60
  records         = [aws_eip.blue.public_ip]
  set_identifier  = "blue"
  health_check_id = aws_route53_health_check.blue.id

  weighted_routing_policy {
    weight = 100
  }
}

# プライベートホストゾーン — VPCに関連付け
resource "aws_route53_zone" "internal" {
  name = "internal.example.com"
  vpc {
    vpc_id = aws_vpc.app.id
  }
}
```

### 2.3 AZ-affinity — 2026年11月20日に追加されたルーティング

AZ-affinityは**VPC内から出たクエリ**を同じアベイラビリティーゾーン(AZ)のリソースへ送るポリシーです。狙いは2つ — 同じAZ内で通信してレイテンシを下げ、AZをまたぐデータ転送料金を避けることです。以前はLatency-basedやGeoproximityで近い効果を出していましたが、AZを正確に固定することはできませんでした。

動作は最も具体的な位置から最も広い位置へ下がる5段階です。

1. **Availability Zone** — クエリが出たAZ。AZ名(`us-east-1a`)ではなく**AZ ID**(`use1-az1`)を書きます。AZ名はアカウントごとに別のAZを指すことがあるためです。
2. **Zone Group** — そのAZが属するグループ(`us-east-1-zg-1`)。
3. **Region** — リージョンコード(`us-east-1`)。
4. **Partition** — パーティション名(`aws`)。インターネット以外のAWS内クエリの最終フォールバック。
5. **Global** — インターネットなど残りすべてのクエリ(`global`)。

レコードがない段階は飛ばします。クエリがどのAZから来たかはVPC ResolverがRoute 53へ伝え、これは公開・プライベートホストゾーンの両方に適用されます。逆にVPC Resolverを通らないクエリ(インターネット、ネームサーバーへ直接送ったクエリ)は**Globalレコードにだけ**一致します。GlobalレコードがないとRoute 53はNOERRORで答えなしの**NODATA**を返すので、Globalレコードは必ず1つ作ることを勧めます。

```mermaid
flowchart TB
  Q["VPC Resolverの照会"] --> L1{"AZレコードは正常?"}
  L1 -->|"はい"| A1["同一AZのリソース"]
  L1 -->|"いいえ"| L2{"Zone Groupは正常?"}
  L2 -->|"はい"| A2["Zone Groupのリソース"]
  L2 -->|"いいえ"| L3{"Regionは正常?"}
  L3 -->|"はい"| A3["Regionのリソース"]
  L3 -->|"いいえ"| L4{"Partitionは正常?"}
  L4 -->|"はい"| A4["Partitionのリソース"]
  L4 -->|"いいえ"| A5["Globalレコード"]
```

運用上の制約は次のとおりです。

- **ヘルスチェックを必ず付けます。** ヘルスチェックのないAZ-affinityレコードは常に正常とみなされるので、そのAZが落ちても上位の位置へフォールバックしません。一致する全レコードが異常なら、最も具体的なレコードをそのまま返します。
- 同じ名前・タイプにAZ-affinityではないレコードを混ぜられず、レコードごとに`SetIdentifier`が必要です(重みなど他のルーティング要素と同じレコードには書けません)。
- Local Zones、Wavelength Zones、Outpostsは位置タイプとして非対応です。位置IDは小文字で書きます。
- **アクセス制御ではありません。** どのレコードを返すかを選ぶだけで、特定のクライアントだけに配る機能ではありません。
- Traffic Flowポリシーでは使えません。コンソールのDNS確認ツールと`TestDNSAnswer` APIもAZ-affinityに非対応なので、AZごとのEC2から**VPC Resolverへ**`dig`で確認します。

```bash
# AZ IDとZone Groupを確認
aws ec2 describe-availability-zones --region us-east-1 \
  --filters Name=zone-type,Values=availability-zone \
  --query "AvailabilityZones[].[ZoneId,GroupName]" --output text

# AZ-affinityレコード (SetIdentifier必須、AZAffinityブロック)
aws route53 change-resource-record-sets \
  --hosted-zone-id Z1D633PJN98FT9 \
  --change-batch '{
    "Changes": [{
      "Action": "UPSERT",
      "ResourceRecordSet": {
        "Name": "api.example.com",
        "Type": "A",
        "SetIdentifier": "use1-az1",
        "TTL": 30,
        "ResourceRecords": [{"Value": "10.0.1.10"}],
        "HealthCheckId": "hc-use1-az1",
        "AZAffinity": {"LocationType": "AvailabilityZone", "LocationId": "use1-az1"}
      }
    }]
  }'
```

### 2.4 選択はこう絞ります

- 単一エンドポイント(または1レコードに複数IP) → **Simple**。
- マルチリージョンのアクティブ-アクティブ → **Latency-based** + 全レコードにヘルスチェック(リージョンAliasは`EvaluateTargetHealth = Yes`)。
- デプロイ比率の調整・カナリア → **Weighted**。weight 0のドレインと併用するとロールバックが速いです。
- アクティブ-パッシブDR → **Failover** + (**ARC routing control**で手動切替の道も確保)。
- 同じAZ内にトラフィックを寄せたい → **AZ-affinity**。ただしクエリ単価が`$2.40`と標準の6倍なので、AZ間転送料の節約が単価を上回る規模でのみ使います。
- データレジデンシー・コンテンツ制約 → **Geolocation**。ISP・社内網単位の振り分けは**IP-based**(PHZ不可)。

## 3. ヘルスチェック・フェイルオーバー・ARC

### 3.1 ヘルスチェックの5種類

| 種類 | どう監視するか | 主なルール |
|---|---|---|
| パブリックエンドポイント | インターネットからIPまたはドメインへHTTP・HTTPS・TCP | 間隔30秒(既定)または10秒(fast)、連続失敗`failure_threshold`(既定3、1〜10) |
| 計算型(calculated) | 他のヘルスチェック最大255個 | AND / OR / 「y個中x個」 |
| CloudWatchアラーム | アラームのデータストリーム | 標準解像度のみ、メトリクス数式・M-of-N不可、同一アカウント、`ALARM`状態を待たず判定 |
| プライベートエンドポイント | VPC内のヘルスチェックソースからプライベートIP・ドメインへ | ソースは3AZのサブネット3個(バージニア北部は2個)、ソースあたり200チェック、アカウントあたりソース5個 |
| ARC routing control | routing controlのon/off状態 | `RECOVERY_CONTROL`タイプ、failure threshold非対応 |

パブリックエンドポイントは「1台でも応答すれば正常」ではありません。世界中のヘルスチェッカーの**18%超**が正常と報告して初めてRoute 53は正常とみなします。あるリージョンのチェッカーだけネットワーク分断で失敗しても全体が異常にならないための設計です。個別チェッカーの基準は次のとおりです。

- HTTP/HTTPS: TCP接続4秒以内、接続後2秒以内に2xxまたは3xx。HTTPSは**証明書を検証しません**(期限切れ・自己署名でも通る)。
- TCP: 接続10秒以内。
- 文字列マッチング: 本文の**先頭5,120バイト**に文字列があること。ヘッダーはRFC 7230形式で合計16,384バイト以下。
- 新しく作ったヘルスチェックは判定データが揃うまで正常とみなします(反転オプションがONなら異常とみなす)。

プライベートエンドポイントのヘルスチェックは2026年11月に追加された種類です。VPC内に**ヘルスチェックソース**を作り、それがプライベートIP・ドメインへリクエストを送ります。インターネットに何も晒さず、内部ALB・EC2・オンプレミス(Direct Connect・VPN経由)の状態をDNSフェイルオーバーに結び付けられます。

### 3.2 料金 — AWSエンドポイントは50個まで無料

- 同じアカウントにある、またはアカウントにリンクされた**AWSエンドポイントのヘルスチェックは最大50個まで無料**です。計算型・CloudWatchアラーム型もAWSエンドポイントのヘルスチェックとして課金されます。ELBとS3ウェブサイトエンドポイントのヘルスチェックはAWSが自動作成し、無料です。
- 50個を超えると基本ヘルスチェックがAWSエンドポイント月`$0.50`、非AWSエンドポイント月`$0.75`です。
- オプション機能は**機能ごとに**月`$1.00`(非AWSは`$2.00`)です — HTTPS、文字列マッチング、fast interval(10秒)、レイテンシ計測。
- プライベートエンドポイントのヘルスチェックは**ヘルスチェックソースのAZあたり時間`$0.125`(最低3AZ)** に、基本ヘルスチェック月`$0.50`、オプション機能月`$1.00`が加わります。1ソースが3AZなら時間`$0.375`、月約`$274`がソース費用だけでかかります。
- 既定の上限は有効ヘルスチェック200個、ヘルスチェックソース5個、ソースあたりヘルスチェック200個です。

### 3.3 fail-open — 全部落ちたら全部生かして返す

文書で最も大事な一文は「**ヘルスチェックのないレコードは常に正常**」「**すべて異常ならすべて正常とみなす**」です。

- 同じ名前・タイプのグループでヘルスチェックのないレコードは、常に応答候補に入ります。Aliasで`EvaluateTargetHealth = No`かつヘルスチェックなしなら、対象が落ちても正常とみなします。
- グループの全レコードが異常ならRoute 53は選ぶ根拠がないため、**すべてのレコードを正常に戻して**ポリシー(重みなど)どおりに返します。Failoverならprimary、Multivalueなら最大8個の異常レコードを返します。
- このfail-openは、ヘルスチェックの設定ミスや過負荷で正常なエンドポイントまで外れる連鎖障害を防ぐ仕組みです。逆に、本当に全部落ちたときもRoute 53は答えを返すので、クライアントは接続拒否や503を見ます。適切なステータスコードを返すアプリと、短いTTL・コネクションタイムアウトの設計が重要になります。

フェイルオーバー時間はおおよそ次の式で計算します。

```text
failover ≈ TTL + (request_interval × failure_threshold)
例: TTL 60秒 + 10秒 × 3回 = 90秒 (30秒間隔なら 60 + 90 = 150秒)
```

これにリゾルバーのキャッシュ、クライアント(JVM 30秒など)のキャッシュ、開いているTCPコネクションの寿命が積み重なります。

```mermaid
sequenceDiagram
  participant HC as Route 53ヘルスチェッカー
  participant EP as アプリのエンドポイント
  participant DNS as Route 53 DNS
  participant C as クライアント
  HC->>EP: 30秒ごとにHTTPS /healthz
  EP-->>HC: 503応答
  HC->>HC: 3回連続失敗でunhealthy
  C->>DNS: app.example.com A照会
  DNS-->>C: SECONDARYレコードを返す
  Note over HC,DNS: 正常チェッカーが18%以下でunhealthy・TTL 60秒で伝播
```

### 3.4 ARC routing control — 手動フェイルオーバーのスイッチ

ヘルスチェックが自動で切り替えるのとは別に、「人が今切り替える」という判断をAPIで下ろしたい場面があります。**Amazon Application Recovery Controller(ARC)のrouting control**がそのスイッチです。

- routing controlは**on/offスイッチ**で、Route 53の特別なヘルスチェック(`RECOVERY_CONTROL`タイプ)と結び付きます。Failoverレコードのヘルスチェックにこのスイッチを仕込めば、Offにした瞬間にDNSが次のレコードへ移ります。
- **データプレーン**は顧客ごとに作るクラスターが**5リージョン**の独立したエンドポイントで構成されます。状態変更は5つのうちクォーラムへ伝播し、平均5秒・最大15秒で一貫します。常に5つのうち3つ以上のエンドポイントに到達でき、クラスターはシングルテナントです。
- **コントロールプレーン**(クラスター・コントロールパネル・routing controlの作成)は`us-west-2`のRecovery Control Configuration APIで、高可用ではありません。障害中はデータプレーンのRecovery Cluster API/CLIで状態だけを変えます。
- **safety rules**で事故を防ぎます。Assertion ruleは「この組のうち最低1つはOn」のような条件を破る変更を拒否し(全部Offになるfail-openを防止)、Gating ruleは上位スイッチがOnのときだけ下位のrouting controlを変更できるようにします。

同じサービスにあった**readiness check**は新規顧客の受付を終了しました(2026年4月30日)。既存顧客は使い続けられますが、新しい設計ならAWSが案内する**ARC Region switch**(プラン評価機能を含む)へ移ります。readiness checkはアプリの健全性やフェイルオーバーのトリガーではなく、待機系リージョンの容量・クォータ・ルーティング設定が本番と揃っているかを監視する機能だという点も覚えておく価値があります。

## 4. VPC Resolver・Private Hosted Zone・Global Resolver

### 4.1 VPC Resolver(.2)とプライベートホストゾーン

どのVPCにもVPC Resolverがあり、VPC CIDRの**+2アドレス**がその窓口です(AZごとに1つ)。VPC内のインスタンスはここへクエリを送り、VPC Resolverは(1) VPC内のEC2名、(2) VPCに関連付けたプライベートホストゾーンのレコード、(3) 公開ドメインへの再帰照会に答えます。

- **プライベートホストゾーン(PHZ)** は名前空間とレコードを関連付けたVPCにだけ見せます。1ゾーンにVPCを最大300個まで関連付けられ(それ以上はRoute 53 Profiles推奨)、別アカウントのVPCを関連付けるには所有アカウントがauthorizationを作る必要があります(上限1,000)。
- 名前が重なるPHZ(`example.com`と`accounting.example.com`)がある場合、その名前に権限を持つ**より具体的なゾーン**が応答します。
- **フォワーディングルールがPHZより優先されます。** 同じドメインにResolver forwarding ruleがあればクエリはそのルールで外へ出るので、PHZが応答しないように見えたらVPCに関連付いたルールを疑います。
- **PHZはドメイン全体に権限を持ちます。** PHZに`www.example.com`だけがあり、公開DNSに`partner.example.com`があっても、VPC内では後者はNXDOMAINです。これを解消するのが2026年11月20日に追加された**Public DNS fallback**です。

**Public DNS fallback**は`ADVANCED`ティアのプライベートホストゾーンで有効にする設定です。PHZに名前がなければNXDOMAINを返す代わりに公開DNSへ再照会します。ただし、次の名前はNXDOMAINにならないためフォールバックしません。

- ゾーンapex(`example.com`) — SOA・NSが常にあり存在する名前とみなされます。apexに必要なA・MXなどはPHZにも作ります。
- ワイルドカードレコードに一致する名前(`*.example.com`)。
- NSで委任したサブドメイン — リフェラルが返るのでVPC Resolver delegation ruleが必要です。

設定変更は60秒以内に伝播しますが、既にキャッシュされたNXDOMAINは既定SOAで最大15分残ります。フォワーディングルールが同じドメインを覆うとフォールバックは適用されず、DNS Firewallのルールはフォールバックのクエリにもそのまま適用されます。

### 4.2 Resolverエンドポイント — ハイブリッドDNSの標準ルート

オンプレミスや別VPCのDNSとプライベート名をやり取りするには**Resolverエンドポイント**を作ります。エンドポイントのIPごとにENIが1つ作られ、ENIは**最低2個(最大20個)**、異なるAZに置くことを勧めます。

| 種類 | 役割 | 備考 |
|---|---|---|
| Inboundエンドポイント | オンプレミスDNSがここへフォワードするとVPC ResolverがPHZ・公開名を答える | Do53・DoH・DoH-FIPS(Inboundのみ)、IPv4・IPv6・デュアルスタック |
| Outboundエンドポイント | VPC Resolverが条件付きフォワーディングルールでオンプレミスDNSへクエリを出す | Do53・DoH、DoHの対象サーバーは公的CA証明書が必要 |
| Inbound delegationエンドポイント | オンプレミスがRoute 53 PHZのサブドメインの権限を委任される(2025-06-24) | Do53のみ |

- **料金**: ENIあたり時間`$0.125`(エンドポイントあたり最低2個で月約`$180`)、エンドポイントを通過したクエリ100万件あたり`$0.40`(月10億件超は`$0.20`)。VPC内でローカル解決されるクエリは無料です。
- **VPC CIDRの+2アドレスへ直接フォワードしないでください。** オンプレミスや別VPCのDNSがVPCの+2アドレスへプライベート名を直接問い合わせるのは非対応で、不安定になり得ます。必ずInboundエンドポイントを使います。
- Inboundエンドポイントは**再帰クエリだけ**を受け付けます。オンプレミスサーバーが権威クエリを送ると解決に失敗します。
- セキュリティグループがTCP/UDP 53を許可する必要があり、セキュリティグループのコネクショントラッキングが有効だとInbound ENI IPあたりの処理量が最大**1,500 QPS**程度まで落ちることがあります。文書はuntracked connections構成を勧めています。
- **DNS64とIPv6**: 2026年4月14日から、InboundエンドポイントでDNS64を有効にできます。IPv4のみの名前に`64:ff9b::/96`プレフィックスを付けたAAAAを合成し、IPv6専用のオンプレミスクライアントがNAT64と組み合わせてIPv4サービスに届きます。同じ日、Outboundエンドポイントはインターネットゲートウェイ経由で**公開IPv6ネームサーバーへ**フォワードできるようになりました(既定はOFF、egress-only IGW・セキュリティグループ・NACLで保護)。
- OutpostsラックのLocal Network Interfaceが有効なサブネットはResolverエンドポイントと互換性がありません。

```bash
# Inboundエンドポイント (異なるAZのサブネット2個)
aws route53resolver create-resolver-endpoint \
  --name inbound-hybrid --direction INBOUND \
  --ip-addresses '[{"SubnetId":"subnet-aaa","Ip":"10.0.1.10"},{"SubnetId":"subnet-bbb","Ip":"10.0.2.10"}]' \
  --security-group-ids sg-0123456789abcdef0

# 条件付きフォワーディングルール — corp.example.comをオンプレミスDNSへ
aws route53resolver create-resolver-rule \
  --creator-request-id corp-rule-2026-12 \
  --rule-type FORWARD --domain-name corp.example.com \
  --resolver-endpoint-id rslvr-out-0123456789abcdef0 \
  --target-ips '[{"Ip":"10.10.0.53","Port":53}]'
```

```mermaid
flowchart TB
  OP["オンプレミスDNS"] --> IE["Inboundエンドポイント"]
  IE --> R["VPC Resolver .2"]
  VPC["VPCワークロード"] --> R
  R --> PHZ["Private Hosted Zone"]
  R --> FW["DNS Firewallルールグループ"]
  FW --> PUB["公開DNSへの再帰照会"]
  R --> OE["Outboundエンドポイント"]
  OE --> CORP["オンプレミス権威サーバー"]
```

### 4.3 Route 53 Profiles — 2026年11月9日からVPCあたり2プロファイル

VPCが増えると、プライベートホストゾーンの関連付け、Resolverルール、DNS Firewallルールグループ、インターフェイスVPCエンドポイント、クエリログ設定をVPCごとに繰り返し付ける作業がボトルネックになります。**Route 53 Profiles**はこの組み合わせを1つにまとめ、複数のVPCやアカウント(RAM共有)へ一括適用します。プロファイル自体に直接持つ設定もあります — Resolverルールの逆引きDNS、DNS Firewall failure mode、DNSSEC validationです。

2026年11月9日からは**1つのVPCにプロファイルを最大2つ**関連付けられます。チームが分かれている場合(セキュリティはFirewall、ネットワークはPHZ・フォワーディングルール)にプロファイルを分け、それぞれ最小権限のIAMで管理し、VPC側で優先度を付けます。

- 優先度は**100〜9900**で、数字が**小さいほど**優先されます。1つだけなら省略でき、既定は100です。以前に作った関連付けも100です。
- **Resolverルール・PHZ**: 優先度順に、クエリ名に一致するルールやPHZを持つ**最初のプロファイル**が勝ちます。後ろのプロファイルはより具体的な一致があっても**評価されません**。その後ローカルVPC設定と比べ、より具体的な名前が勝ち、同じならローカルVPCが勝ちます。
- **DNS Firewall**: VPCに直接関連付けたルールグループと、一致するルールを持つ最も優先度の高いプロファイルのルールグループだけを一緒に評価します。ルールグループの優先度が同じならVPC直接関連付けが勝ちます。
- **クエリログ**: 関連付いたすべてのプロファイルのログ設定へ記録します(優先度に関係なく)。
- プロファイルレベルの設定(逆引き・Firewall failure mode・DNSSEC検証)は、それを定めた最も優先度の高いプロファイルに従います。
- **料金**: アカウント・リージョン単位で時間`$0.75`(全プロファイル合わせてVPC関連付け100個まで)、100個超は関連付けあたり時間`$0.0014`です。プロファイル所有アカウントがRAM共有先の関連付けも支払います。

### 4.4 Global Resolver — 2026年3月9日GA、30リージョンanycast

**Route 53 Global Resolver**はVPCの外(支社・データセンター・リモート)のクライアントが公開anycast IPへ接続し、公開ドメインとRoute 53プライベートホストゾーンをまとめて解決するリゾルバーです。2025年12月のプレビュー(11リージョン)を経て、2026年3月9日に**30リージョン**(ソウルを含む)でGAとなり、IPv4・IPv6のクエリトラフィックを受け付けます。

- **プロトコル**: Do53・DoH・DoT。クライアントはIP許可リストまたはトークン(失効・期限切れ可)で認証します。デプロイごとに顧客専用の公開anycast IPv4アドレスが2つ与えられ、最も近い選択リージョンへルーティングされます。
- **DNSビュー**: クライアントグループごとに、どのPHZとどのフィルタリングルールを適用するか分けられます。
- **フィルタリング**: DNS Firewallと同じ機能(管理リスト、カスタムリスト、DGA・DNSトンネリング・Dictionary DGA)です。**Dictionary DGA**検知はGAとともに入りました。
- **プライベート接続**: 2026年11月17日にCloud WANベースのプライベート接続(Direct Connect・VPN)、12月1日にはCloud WANの**core network endpoint**が追加されました(グローバルリゾルバーあたり1つ、core networkポリシーバージョン`2026.10`が必要)。
- **観測**: 2026年10月1日からCloudWatchのメトリクスフィルター・Contributor Insights・Logs Insightsでクエリログを分析できます。
- **料金**: リージョン時間料金とクエリ料金の2部制です。最初の2リージョンはフィルタリング込みで時間`$5.00`(なし`$4.50`)、追加リージョンは1リージョンあたり時間`$1.50`(`$0.75`)、デプロイあたり月10億件超のクエリは100万件あたり`$1.50`です。新規顧客には30日間の無料トライアル(フィルタリング込み2リージョン、10億クエリまで)があります。

## 5. セキュリティ・ガバナンス — DNS Firewall、Change Guardrails、ティア、Accelerated Recovery

### 5.1 Resolver DNS Firewall

DNS FirewallはVPC Resolverから外へ出るクエリをドメイン名で検査する仕組みです。ルールグループをVPCへ直接関連付けるか、Profiles・Firewall Manager・RAMで配布します。ルールは優先度の小さい順に評価され、最初の一致で止まります。アクションは`ALLOW`・`BLOCK`・`ALERT`の3つで、`BLOCK`の応答はNXDOMAIN・NODATA・指定応答から選べます。ドメインリストのルールではクエリタイプ(例: MX)だけ例外的に許可することもできます。

| 区分 | 料金 | 内容 |
|---|---|---|
| Foundational | クエリ100万件あたり`$0.60`(月10億件超は`$0.40`)、カスタムドメインリストのドメインあたり月`$0.0005` | 管理ドメインリストは無料、リストに一致したクエリは課金 |
| Advanced | Advancedルールを1つ以上含むルールグループについてVPC関連付けあたり**時間`$0.16`** | DGA、DNSトンネリング、Dictionary DGA(2025-11-17)、信頼度High/Medium/Low |
| Automated Allowlists | Advanced料金に含む(追加費用なし) | 2026年11月16日。1時間〜7日の観察期間でVPCが実際に照会したドメインの許可リストを作り、新規ドメインを表示 |
| パートナールール(Infoblox) | プレビュー中Infobloxサブスクリプションは無料、DNS Firewall Advanced料金は適用 | 2026年11月17日プレビュー。Marketplaceで購読しルールグループへ追加 |

- Advancedルールには`ALLOW`がありません。例外ドメインは別のカスタムリストに`ALLOW`ルールをより高い優先度で置く方式です。
- **Network Firewall resolved IP validation**(2026年10月21日): 接続先IPがVPC Resolverが返したアドレスかどうかをNetwork Firewallが検証します。CNAMEや直接IP接続によるドメインフィルタリングの迂回を塞ぎ、SFTP・SSHのようなプロトコルまで保護を広げます。
- **DNS Firewallはドメインだけを見ます。** IPに解決して遮断することはなく、HTTPS・SSH・TLS・FTPなど他のプロトコルはフィルタリングしません。CNAMEをたどるクエリも課金されます。
- 失敗モード(VPC Resolver設定またはProfilesの**DNS Firewall failure mode**)は、ルールグループの評価自体が失敗したときに開くか閉じるか(Fail open/closed)を決めます。

### 5.2 Change GuardrailsとHosted Zone Tiers (2026-11-20)

2026年11月20日にまとめて入ったDNSガバナンス機能は、「うっかり削除してドメインが落ちる」事故をRoute 53自身が防ぐ方向です。1つのホストゾーンは同時に**STANDARD**か**ADVANCED**のどちらか1つのティアだけを持ちます。

| 機能 | 既定 | 内容(ティア) |
|---|---|---|
| NS形式チェック | ON* | STANDARD・ADVANCED。Route 53ネームサーバーに見えるがそうでないNS値を拒否 |
| 委任権限チェック | ON* | STANDARD・ADVANCED。権限のないRoute 53 NSへの委任を拒否(公開ゾーン) |
| ネームサーバー遮蔽チェック | OFF | STANDARD・ADVANCED。委任に隠れるレコード、レコードに隠れる委任を拒否 |
| Alias対象チェック | OFF | ADVANCED専用。Aliasが指すレコードの削除を拒否 |
| アクティブレコードチェック | OFF | ADVANCED専用。まだクエリを受けるレコードの削除を拒否 |
| アクティブ委任チェック | OFF | ADVANCED専用。リゾルバーがまだ使う委任の削除を拒否 |
| Public DNS fallback | OFF | ADVANCED専用。PHZにない名前を公開DNSで解決 |
| Change History | ON* | ADVANCED専用。誰が何をいつ変えたかを365日保管 |
| Accelerated Recovery | OFF | STANDARD・ADVANCED。`us-east-1`障害時に60分以内でDNS変更を再開 |

API・CLIでのガードレール識別子は`NS_FORMAT_CHECK`、`NS_DELEGATION_AUTHORITY_CHECK`、`NS_OCCLUSION_CHECK`(以上STANDARDに含む)、`ALIAS_TARGET_CHECK`、`ACTIVE_RECORD_CHECK`、`ACTIVE_DELEGATION_CHECK`(以上ADVANCED専用)です。`ON*`は常にONでオフにできません。

- **ティア料金**: Standardは月`$0.50`(最初の25個、以降1個`$0.10`)、Advancedはそれに**月`$5.00`**を加えます(時間単位の日割り)。1ゾーンにレコード10,000個まで含み、超過分は1レコードあたり月`$0.0015`です。12時間以内に削除するテストゾーンは月額が免除されます(クエリ料金は発生)。
- **ダウングレードの落とし穴**: ADVANCEDからSTANDARDへ戻す前に`ALIAS_TARGET_CHECK`・`ACTIVE_RECORD_CHECK`・`ACTIVE_DELEGATION_CHECK`・Public DNS fallbackをOFFにする必要があり、Public DNS fallbackをOFFにしないとリクエストが失敗します。Change HistoryはOFFになり、再びADVANCEDに上げても過去の履歴は戻りません。
- CloudFrontの定額料金プランに関連付いたホストゾーンはティアを変更できません。
- Change Historyは`ListHostedZoneChangeBatches`、`GetHostedZoneChangeBatch`、`ListResourceRecordSetChanges` APIとコンソールで確認します。
- Change Guardrailはコンソール・API・CLI・SDK・CloudFormationすべてに適用され、1つでも引っかかると`InvalidChangeBatch`で**バッチ全体を拒否**します。エラーメッセージに引っかかったレコード、ガードレール、対処方法が出ます。

### 5.3 Record set protection — レコード単位のロック (2026-11-12)

ガードレールとは別に、「この名前・タイプは誰も変えられない」静的なロックが**Record set protection**です。

- ホストゾーン内の**名前 + タイプ**単位で付けます。例えば`www.example.com` Aに付けると、set identifierが異なるWeightedレコード3つすべてを保護します。一部だけ保護することはできません。
- **`route53:*`権限を持つ利用者・ロールでも**、保護されたレコードへの`CREATE`・`UPDATE`・`DELETE`・`UPSERT`は拒否されます(`InvalidChangeBatch`、HTTP 400)。値を変えないUPSERTは通ります。
- レコードが**まだ存在しない名前・タイプにも**付けられます。その名前は保護を消すまで予約され、作成できません。
- 保護を外せるのは`route53:DeleteResourceRecordSetProtections`権限を持つ主体だけです。少数の管理者にだけ与え、他はSCPで拒否することを文書は勧めています。1リクエスト最大100件、ゾーンあたりクォータ10,000件です。
- 保護が残るホストゾーンは削除できず、CloudFormation・CLI・SDKから変えても同じエラーになります。保護には最大256文字のコメントを付けられ、拒否メッセージにそのまま表示されます。

```bash
# apexのA・MXレコードを保護 — コメントは拒否メッセージにそのまま出る
aws route53 create-resource-record-set-protections \
  --hosted-zone-id Z1D633PJN98FT9 \
  --protections '[{"RecordName":"example.com","RecordType":"A","Comment":"Production apex. DNS team approval required."},{"RecordName":"example.com","RecordType":"MX"}]'
```

### 5.4 Accelerated Recovery — `us-east-1`障害中でもレコードを変更する

Route 53のDNS照会データプレーンは世界中に分散し100%可用性SLAを持ちますが、**レコードを作成・変更するコントロールプレーンは`us-east-1`だけ**にあります。2025年10月の`us-east-1`障害では照会は動いたままレコード変更が詰まりました。2025年11月26日に追加された**Accelerated Recovery**は公開ホストゾーンを`us-west-2`へ複製し、`us-east-1`の障害が長引くと**60分以内に**コントロールプレーンをオレゴンへフェイルオーバーします。

- **公開ホストゾーン専用**で、費用はかかりません。STANDARDティアに含まれます。
- **事前に有効にします。** 障害が始まってからは有効にできず、有効化にはゾーンの大きさに応じて数時間かかることがあり、最後に数分間変更が拒否されます。
- フェイルオーバー前に`us-east-1`が受け付けたが複製できなかった変更は**stranded change**になります。`GetChange`は`PENDING`を返し、フェイルオーバー完了後は`NoSuchChange`になります。再提出が必要です。CloudFormationも`INSYNC`を待つので同じ操作を再試行します。
- フェイルオーバー中はホストゾーンの作成・削除、DNSSEC署名のON/OFF、PrivateLinkリンクが動かず、CloudFront定額プランは非対応です。Accelerated Recoveryが有効なゾーンはOFFにするまで削除できません。
- 復旧後は`us-east-1`へ自動フェイルバックし、その方向ではstranded changeは発生しません。

### 5.5 観測 — クエリログとCloudWatch

- **公開DNSクエリログ**: ホストゾーンごとにCloudWatch Logs(ロググループは必ず**`us-east-1`**)へ送ります。Route 53自体はログ料金を取らず、CloudWatch料金のみです。リゾルバーがキャッシュしたクエリはログに出ないので、数千件に1件しか見えないことがあります。ログストリームはエッジロケーションごとに1つ(`hosted-zone-id/edge`)です。
- **VPC Resolverクエリログ**: CloudWatch Logs、S3、Firehoseのいずれかへ送ります。Route 53料金はなく、送り先の料金だけです。どのクライアントがどの名前を引いたかを見るならこちらです。
- **CloudWatchメトリクス**: ヘルスチェック状態(`HealthCheckStatus`)、ホストゾーンのクエリ数、DNSSECアラーム(`DNSSECInternalFailure`、`DNSSECKeySigningKeysNeedingAction`)。2026年10月1日からGlobal ResolverとDNS FirewallもCloudWatchのメトリクスフィルター・Contributor InsightsとコンソールのAnalyticsタブを提供します。

### 5.6 2025〜2026年の変更タイムライン

| 日付 | 変更 | 実務上の意味 |
|---|---|---|
| 2025-06-25 | VPC LatticeサービスドメインAlias | LatticeのカスタムドメインをapexでもAliasで付ける |
| 2025-11-21 | Route 53 APIデュアルスタックエンドポイント`route53.global.api.aws` | IPv6・デュアルスタックのクライアントがAPIを呼ぶ |
| 2025-11-26 | Accelerated Recovery | `us-east-1`障害時に60分RTOでレコード変更 |
| 2026-03-09 | Global Resolver GA(30リージョン) | 支社・リモート向けanycast DNS + フィルタリング |
| 2026-04-14 | Inbound DNS64、Outbound IPv6インターネットフォワーディング | IPv6専用のハイブリッドクライアント |
| 2026-04-30 | ARC readiness check新規受付終了 | 新規設計はARC Region switchへ |
| 2026-10-01 | Global Resolver・DNS Firewall CloudWatch分析 | ブロッククエリのアラーム・Contributor Insights |
| 2026-10-21 | Network Firewall resolved IP validation | ドメインフィルタリングをIP・SFTP・SSHまで拡張 |
| 2026-11-09 | VPCあたりRoute 53 Profiles最大2つ | チーム別プロファイル分割、優先度100〜9900 |
| 2026-11-12 | Record set protection | 名前・タイプ単位の静的ロック |
| 2026-11-17 | Automated Allowlists、Infobloxプレビュー、Global Resolver over Cloud WAN | 許可リスト自動生成、パートナー脅威フィード、プライベート接続 |
| 2026-11-19 | プライベートエンドポイントのヘルスチェック(SDK公開) | 公開せず内部エンドポイント状態でDNSフェイルオーバー |
| 2026-11-20 | Advanced Hosted Zones・Change Guardrails・Public DNS fallback・AZ-affinity | ガバナンス3種とAZ固定ルーティング |
| 2026-12-01 | Global Resolver Cloud WAN core network endpoint | Cloud WANセグメントをアクセスソースに |

## 6. クライアントDNSキャッシュ・トラブルシューティング・チェックリスト

### 6.1 TTLの連鎖 — レコードTTLを短くするだけでは足りない

フェイルオーバーが「速く」ならない原因はたいていDNSの外にあります。1回の照会は次のキャッシュを順に通ります。

1. **Route 53レコードTTL** — ヘルスチェック付きレコードは60秒以下。
2. **リゾルバーキャッシュ** — ISP・VPC ResolverがTTLの間キャッシュ。ネガティブ応答はSOA基準で最大15分。
3. **OS・クライアントキャッシュ** — glibcは既定でキャッシュしませんが、systemd-resolved・nscd・コンテナDNSはキャッシュします。
4. **JVMキャッシュ** — `networkaddress.cache.ttl`の既定は**30秒**、`networkaddress.cache.negative.ttl`は**10秒**。コンテナでは`ndots:5`と検索ドメインの照会が重なるので、[Kubernetes DNS・CoreDNSの記事](/ja/posts/kubernetes-dns-coredns-nodelocal-design/)のNodeLocal DNSCache・ndots設定も合わせて確認します。
5. **コネクションプール** — DNS TTLが切れても、開いたHTTP/2・keep-aliveコネクションはそのまま生きています。ロードバランサーのドレインタイムアウトとクライアントのアイドルコネクション破棄も一緒に設計します。

JVMで一番多い間違いは、キャッシュTTLを**`-D`システムプロパティ**で渡すことです。`networkaddress.cache.ttl`はセキュリティプロパティなので、`-Dnetworkaddress.cache.ttl=5`や`System.setProperty`ではなく、`java.security`ファイルまたは`Security.setProperty`で設定します。

```java
@Configuration
public class DnsCacheConfig {

  static {
    // 最初のInetAddress照会より前に実行する必要がある。InetAddressCachePolicyは
    // クラス初期化時にこのセキュリティプロパティを読む。
    Security.setProperty("networkaddress.cache.ttl", "5");
    Security.setProperty("networkaddress.cache.negative.ttl", "1");
  }
}
```

コンテナイメージに`java.security`を焼くのが面倒なら、小さなファイルを作って起動オプションで渡す方が安全です。

```text
# /etc/app/dns.security
networkaddress.cache.ttl=5
networkaddress.cache.negative.ttl=1
```

```bash
# 既定のjava.securityをこのファイルで上書きする(同じキーだけ置換)
java -Djava.security.properties=/etc/app/dns.security -jar app.jar
```

Spring Boot 4では、`HttpClient`のコネクションプール寿命とコネクト・リードタイムアウトを短く(例: connect 1〜2秒、read 2〜3秒)して、落ちたエンドポイントへのコネクションが素早く失敗して別アドレスへ張り直す方が、DNS TTLを下げるより効きます。フェイルオーバーとJVMキャッシュの観点は[Aurora PostgreSQLフェイルオーバーの記事](/ja/posts/aws-aurora-postgresql-architecture-failover-scaling-design/)でも触れています。

### 6.2 診断コマンド

```bash
# 権威ネームサーバーへ直接照会してキャッシュを迂回
dig +norec @ns-2048.awsdns-64.net www.example.com A

# 既定リゾルバーの応答とTTLを比較
dig www.example.com A

# ヘルスチェックの現在状態と直近の観測
aws route53 get-health-check-status --health-check-id abc12345-6789-4abc-9def-0123456789ab

# VPC Resolverクエリログの関連付けを確認
aws route53resolver list-resolver-query-log-config-associations --vpc-id vpc-0abc1234
```

`TestDNSAnswer` APIとコンソールのDNS確認ツールはAZ-affinityレコードに非対応です。AZ-affinityを試すときはAZごとのEC2から**VPC Resolver(既定DNSサーバー)** へ`dig`を送ります。

### 6.3 症状別トラブルシューティング

| 症状 | よくある原因 | 対処 |
|---|---|---|
| 作ったばかりのレコードがNXDOMAIN | ネガティブキャッシュ(SOA既定900秒)、またはNSの誤り | `dig @ns-…`で権威NSを確認。削除せずUPSERT、先にレコード作成 |
| クエリ料金が想定の約2倍 | AしかなくAAAA Aliasがない(ブラウザが両方照会) | AとAAAA Aliasを一緒に作成 |
| 障害時にトラフィックが切り替わらない | ヘルスチェックのないレコードは常に正常 / Alias `EvaluateTargetHealth = No` | 全レコードにヘルスチェック、AliasはYes、同一ゾーン対象レコードにも付ける |
| 全エンドポイントが落ちたのに応答が来る | fail-open(全部異常なら全部正常) | 正常動作。アプリが503を返し、TTL・コネクションを短く設計 |
| レコードの削除・変更が`InvalidChangeBatch` | Record set protectionまたはChange Guardrail | メッセージの保護コメント・ガードレールを確認、必要なら`DeleteResourceRecordSetProtections` |
| 同じバッチの他の変更まで失敗 | ガードレール・保護がバッチ全体を拒否 | 失敗する変更を分けて別バッチに |
| PHZにない公開名がVPCでNXDOMAIN | PHZがドメイン全体に権限 | ADVANCEDティア+Public DNS fallback、またはレコード複製(apex・ワイルドカードはフォールバックしない) |
| オンプレミスからPHZを解決できない | Inboundエンドポイント未構成、+2アドレスへ直接フォワード、権威クエリ | Inboundエンドポイントを使う、再帰クエリのみ、SG・NACLで53許可 |
| フォワーディングルールが効かない | DHCPオプションでカスタムDNS(.2へ行かない)、またはPHZがルールに勝つと誤解 | VPC DNSをAmazonProvidedDNSに。ドメインごとに最も具体的なルールが勝ち、ルールはPHZを覆う |
| Resolverエンドポイントの処理量が低い | セキュリティグループのコネクショントラッキング、単一AZ・ENI不足 | untracked connections、AZ分散、ENI追加 |
| `us-east-1`障害中にレコード変更不可 | Route 53コントロールプレーンが`us-east-1` | 事前にAccelerated Recoveryを有効化、手動切替はARC routing control |
| DNSSEC有効化後にSERVFAIL | 親のDS不一致、KSK用KMSキーの無効・権限不足 | `get-dnssec`とKMSキー状態を確認、`DNSSECKeySigningKeysNeedingAction`アラームを確認 |
| ヘルスチェックが異常なのにアプリは正常 | SGがヘルスチェッカーを遮断、Host・パスの誤り、文字列が5,120バイト外 | パス・Host・文字列を修正、チェッカーIPを許可 |
| TTLを5秒にしたのに古いIPへ繋がる | JVMキャッシュ30秒・コネクションプール・クライアントキャッシュ | `networkaddress.cache.ttl`を`java.security`/`Security.setProperty`で設定、コネクション寿命を短縮 |

### 6.4 実務チェックリスト12項目

1. apex・`www`の両方に**AとAAAA**のAliasを作ったか(料金・IPv6)。
2. ヘルスチェックを付けるレコードのTTLは**60秒以下**で、WeightedグループのTTLは全部同じか。
3. 全レコードにヘルスチェックがあり、Aliasは`EvaluateTargetHealth = Yes`か(ELB系)。
4. フェイルオーバー時間を`TTL + (間隔 × しきい値)`で計算し文書化したか。リゾルバー・JVM・コネクションキャッシュも含めたか。
5. fail-openと18%ルールを理解し、全部落ちたときにアプリが503で応答するか。
6. アクティブ-パッシブDRなら**ARC routing control + safety rule**で手動切替の道を別に作ったか。
7. `us-east-1`コントロールプレーン依存を理解し、**Accelerated Recovery**(公開ゾーン)またはARCを有効にしたか。
8. PHZがドメイン全体に権限を持つことを理解し、必要なら**ADVANCED + Public DNS fallback**またはレコード複製をしたか。
9. ハイブリッドDNSは**Inbound/Outboundエンドポイント(2AZ以上)** を使い、VPC +2アドレスへの直接フォワード・権威クエリをしていないか。DoH・DNS64・IPv6フォワーディングの要否を確認したか。
10. **DNS Firewall**(Foundational + 必要ならAdvanced、Automated Allowlists)をALERTから始めてBLOCKへ上げたか。
11. **Change Guardrails・Record set protection・Change History**で誤削除を防ぎ、`DeleteResourceRecordSetProtections`権限を最小化したか。
12. クエリログ(公開ゾーンは`us-east-1` CloudWatch Logs、VPCはResolverクエリログ)とヘルスチェック・DNSSECアラームをCloudWatchにかけたか。

### 6.5 まとめ

Route 53を難しくするのは機能ではなく既定値です — ヘルスチェックのないレコードは常に正常、全部落ちたら全部生かして返すfail-open、PHZがドメイン全体に権限を持つ挙動、`us-east-1`だけにあるコントロールプレーン、そしてJVMの30秒キャッシュ。この5つの既定値を押さえれば、2026年に追加されたAZ-affinity・Change Guardrails・Public DNS fallback・Record set protection・Accelerated Recoveryがどこで使うものか自然に見えてきます。

DNSの手前にあるCDN・オリジン保護は[CloudFront実務設計](/ja/posts/aws-cloudfront-caching-oac-edge-functions-design/)、API Gatewayのカスタムドメインは[API Gateway実務設計](/ja/posts/aws-api-gateway-http-rest-authorizer-throttling-design/)、Resolverエンドポイントが置かれるVPC・NAT・PrivateLinkは[AWS VPCネットワーキング](/ja/posts/aws-vpc-nat-gateway-privatelink-networking-design/)、レコード保護の権限をIAMで絞る方法は[AWS IAM最小権限設計](/ja/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)に続きます。
