---
layout: post
title: "AWS EKS実務設計：Auto Mode・Pod Identity・Access Entries・Capabilitiesまで"
summary: "EKS Auto Modeとノード選択、Pod IdentityとIRSA、Access Entries、Capabilities、Kubernetesバージョンと延長サポート課金まで、2026年末の公式ドキュメントで整理した実務設計ガイドです。"
image: /img/og/aws-eks-auto-mode-pod-identity-access-entries-design-ja.png
image_alt: "AWS EKS実務設計：Auto Mode・Pod Identity・Access Entries・Capabilitiesまで"
category: 開発
lang: ja
ref: aws-eks-auto-mode-pod-identity-access-entries-design
permalink: /ja/posts/aws-eks-auto-mode-pod-identity-access-entries-design/
---

<dl class="facts">
  <div><dt>標準サポート期間</dt><dd>14<small>か月</small></dd></div>
  <div><dt>延長サポート時間単価</dt><dd>$0.60</dd></div>
  <div><dt>Auto Modeノード寿命</dt><dd>21<small>日</small></dd></div>
  <div><dt>IRSA OIDC上限</dt><dd>100<small>個</small></dd></div>
</dl>

EKSクラスタを一つ設計するとき、決めることは思った以上に多いものです。ノードのパッチを誰が当てるのか、PodはどのIAMロールでAWSを呼ぶのか、人はどこで`kubectl`権限を得るのか、GitOpsコントローラをどのノードで動かすのか、そしてKubernetesバージョンはいつまでに上げればよいのか。ところが2025年末から2026年末にかけて、この五つの領域はどれも大きく変わりました。Auto Modeはノードの契約そのものを変え、CapabilitiesでArgo CD・ACK・kroがクラスタの外へ出て、`aws-auth` ConfigMapはdeprecatedになり、Extended Supportは静かに時間あたり$0.60を請求します。

この記事は2026年12月末時点の公式ドキュメント（`docs.aws.amazon.com/eks/latest/userguide/`、料金ページ、What's New、Auto Modeリリースノート）を確認し、実務で順番に出会う五つの判断を整理します。ドル金額は特に断りがなければ米国東部（バージニア北部、`us-east-1`）のオンデマンド基準で、Auto Modeの料金例だけは料金ページの例に従います。

1. コンピュート選択 — EKS Auto Mode vs マネージドノードグループ/Karpenter vs Fargate、Auto Modeの料金と2026年のタイムライン
2. Pod Identity vs IRSA — 信頼ポリシー、セッションタグABAC、クロスアカウントのTarget IAM Role
3. クラスタのアクセス制御 — Access Entriesと`aws-auth` ConfigMapの移行、IAM Identity Center
4. EKS Capabilities — マネージドArgo CD・ACK・kroと時間課金
5. Kubernetesバージョンのライフサイクル — 標準14か月・延長12か月、$0.60/hの罠とロールバック
6. ネットワーキング・セキュリティ・トラブルシューティング・チェックリスト12項目

## 1. コンピュート選択 — Auto Mode、マネージドノードグループ + Karpenter、Fargate

### 1.1 三つの選択肢を一覧で比べる

EKSのコンピュートは一つだけ選ぶのではなく、クラスタ内で混在させられます。ただ基本は一つに決める必要があるので、管理範囲とコスト、犠牲にする自由をまず表にまとめます。

| 項目 | EKS Auto Mode | マネージドノードグループ + Karpenter | Fargate |
|---|---|---|---|
| ノード管理 | AWSがAMI・パッチ・交換・スケーリングまで運用 | AMI・パッチ・ノードグループは自分、自動スケールはMNGのASGかKarpenterを自前運用 | ノードなし。Pod単位の課金と隔離 |
| 追加料金 | EC2料金 + インスタンスタイプ別の管理料金 | なし（EC2料金のみ） | vCPU・メモリを秒単位課金、最低1分 |
| OS・AMI | AWS固定AMI（Bottlerocket系）、カスタムAMI不可 | AL2023・Bottlerocket・カスタムAMI可 | AWS管理のマイクロVM |
| ノード接続 | SSH・SSM不可、読み取り専用ルート、SELinux | 可能 | ノードなし |
| Windows | 非対応 | 対応 | 非対応 |
| GPU・EFA | 対応（NVIDIA・Trainium、DRAは1.36+） | 対応 | 非対応 |
| Spot・予約容量 | 既定プールはオンデマンド、カスタムプールでSpot・ODCR・Capacity Blocks | 対応 | Spot・Savings Plansで割引 |
| DaemonSet | 可能（ホスト前提の検証は必要） | 可能 | 不可 |
| 強い制約 | ノード接続・カスタムAMI・特権ホストツール不可、ノード寿命最大21日 | 運用負荷は自分持ち | DaemonSet・GPU・特権コンテナ・`hostPath`不可 |

まとめると、Auto Modeは「ノードを信頼できるアプライアンスとして扱う代わりに運用を任せる」選択です。ノードOSを直接触りたい、WindowsやカスタムAMIが必要、ホストレベルのセキュリティエージェントが`hostPath`やカーネルモジュールを要求するなら、マネージドノードグループかKarpenterが答えです。常時稼働でノードの概念が要らない小さなサービスならFargateが最も単純ですが、DaemonSet・GPU・特権コンテナがない場合に限られます。自動スケーリング自体（Karpenter・HPA・KEDAの動作）は[Kubernetesオートスケーリング設計](/ja/posts/k8s-autoscaling-hpa-keda-karpenter-design/)でより深く扱っています。

### 1.2 Auto Modeが実際に管理するもの — クラスタ外とノード内

Auto Modeを理解するうえで最重要の区別は「コントローラがどこで動くか」です。Karpenter（コンピュートのオートスケーリング）、AWS Load Balancer Controller、EBS CSIドライバ、EKS Pod Identity Agent、Node Monitoring Agentは、EKSコントロールプレーンとAWS所有のインフラで動きます。クラスタで`kubectl get pods`に見えるのはMetrics ServerのPod程度で、これらのログは直接見られず、問題が起きたらAWS Supportケースになります。一方、VPC CNI、CoreDNS、kube-proxy、GPUドライバとプラグインは各ノードでシステムプロセスとして動きます。

そのためAuto Modeクラスタでは、VPC CNI、`kube-proxy`、CoreDNS、EBS CSI、Pod Identity Agentのアドオンは重複であり導入不要です。逆にAuto Modeノードとマネージドノードグループを混在させるクラスタなら、他のコンピュートのためにこれらのアドオンが依然必要です。AWSが追加したアンチアフィニティによりアドオンPodは対応コンピュートにだけ乗り、`DescribeAddonVersions`でアドオン・バージョンごとにどのコンピュートタイプに対応するかを確認できます。

ノードの契約も通常のEC2とは違います。AMIは不変として扱われ、SELinux強制モードと読み取り専用ルートファイルシステムを使います。SSH・SSM接続は塞がれ、インスタンスIAMロールの変更、ルートボリュームの交換、追加ENIの接続もできません。その代わり、Spotの中断通知、EC2ステータスチェックの失敗、予定メンテナンスイベントをAuto Modeが検知してノードを自動で交換し（2026年6月9日から`DescribeInstanceStatus`のポーリングを追加）、ノードの最大寿命は**21日**です。この21日はセキュリティパッチの周期であり、「ノードに何かを手で残しておけない」という意味でもあります。

既定では二つのNodePool（`general-purpose`、`system`）が作られ、どちらもインスタンス系をC・M・Rに限定し、第5世代以上、オンデマンドのみを使います。ただしリソースの`limits`は設定されていないので、バーストが大きいワークロードはカスタムNodePoolに`limits`を設定してコストの上限を設けるのが安全です。またAuto ModeはAccess Entriesが必須で、Access Entriesを無効にできません。EKSが自動作成する`AWSServiceRoleForAmazonEKS`のaccess entryには`eks:managed`グループが付いており（2026年8月17日に文書化）、管理コントローラに追加のRBACが必要ならこのグループに`RoleBinding`を絞って付与できます。

カスタム`NodeClass`を作ると、ノードのIAMロールも自分で決めます。その際、そのロールで`EC2`タイプのaccess entryを作り`AmazonEKSAutoNodePolicy`を関連付けておかないとノードがクラスタに参加しません。既定のノードクラスとプールを使う場合は、このaccess entryをEKSが管理します。

```yaml
apiVersion: eks.amazonaws.com/v1
kind: NodeClass
metadata:
  name: gpu-inference
spec:
  role: eks-node-gpu            # このロールに EC2 タイプの access entry + AmazonEKSAutoNodePolicy が必要
  subnetSelectorTerms:
    - tags:
        kubernetes.io/role/internal-elb: "1"
  securityGroupSelectorTerms:
    - tags:
        aws:eks:cluster-name: prod-cluster
  kmsKeyID: arn:aws:kms:ap-northeast-2:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab
  advancedNetworking:
    associatePublicIPAddress: false
---
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: gpu-inference
spec:
  template:
    spec:
      nodeClassRef:
        group: eks.amazonaws.com
        kind: NodeClass
        name: gpu-inference
      requirements:
        - key: eks.amazonaws.com/instance-category
          operator: In
          values: ["g"]
        - key: karpenter.sh/capacity-type
          operator: In
          values: ["on-demand", "spot"]
  disruption:
    consolidationPolicy: Balanced
  limits:
    cpu: "200"
    memory: 800Gi
```

### 1.3 料金 — EC2料金の上に乗る管理料金

Auto Modeの料金は三層です。一つ目は他のEKSクラスタと同じクラスタ料金（標準サポートのバージョンで時間あたり`$0.10`）、二つ目がEC2インスタンス料金、三つ目がAuto Modeの管理料金です。管理料金は**秒単位課金・最低1分**で、インスタンスタイプによって異なります。オンデマンド、1年・3年のRI、Compute Savings Plans、SpotといったEC2の購入オプションはEC2部分にだけ適用され、管理料金は購入オプションに関係なく課金されます。組織全体で150ノードを超えて使う計画なら、アカウントチームに問い合わせるよう案内されています。

米国西部（オレゴン）の料金ページの例を見ると、管理料金はそのインスタンスのオンデマンド料金の約12%です。

| インスタンス | EC2 時間単価 | Auto Mode 時間単価 |
|---|---|---|
| c6a.2xlarge | $0.306 | $0.03672 |
| c6a.4xlarge | $0.612 | $0.07344 |
| m5a.2xlarge | $0.344 | $0.04128 |
| m5a.xlarge | $0.172 | $0.02064 |
| 合計 | $1.434 | $0.17208 |

2026年7月1日から、GPU・アクセラレータインスタンスの管理料金が下がりました。G系は35%、P系とAWS Trainiumは60%の引き下げで、すべてのAuto Modeクラスタに自動適用されます（What's New 2026-07-07）。GPUの学習・推論をAuto Modeで回しているなら再計算する価値があります。引き下げ後は上の例の12%より低い割合になります。正確なタイプ別単価は料金ページとPrice List APIで確認するのがよいでしょう。

マネージドノードグループとオープンソースのKarpenterには管理料金がありません。コントローラやAMIのパッチ、ノード交換を自分で運用する人件費と比べる必要があります。FargateはvCPU `$0.04048`・メモリGB `$0.004445`の時間単価（ソウルなどリージョンごとに別単価）、イメージのpull開始から課金され最低1分です。どの選択でも、ノード→コントロールプレーンのAZ間通信、NATゲートウェイ、EBS、パブリックIPv4、コントローラが作るALB/NLBの料金は別に発生します。

### 1.4 Auto Mode 2025〜2026年の変更タイムライン

| 日付 | 変更 |
|---|---|
| 2025-11-19 | G・P・TrnのローカルNVMeインスタンスでSOCI並列pull・展開、静的容量Node Pool |
| 2025-12-19 | Secondary IPモード（`ipv4PrefixSize: "32"`）— ノードあたり16 IP予約の代わりにPodあたり1 IP |
| 2026-02-10 | 管理コンポーネントのログをCloudWatch Logs・S3・Firehoseへ配信 |
| 2026-06-03 | Interruptible Capacity Reservations対応（2分前通知の後ドレイン） |
| 2026-07-01 | GPU管理料金の引き下げ — G 35%、P・Trainium 60% |
| 2026-07-21 | NodeClassの静的ネットワークインターフェース（EFA）設定 |
| 2026-10-01 | 新規1.37 NodePoolの既定`consolidationPolicy: Balanced` |
| 2026-10-12 | `advancedCompute` — kubelet設定・カーネルsysctl・hugepages |
| 2026-10-26 | Gateway API対応（`HTTPRoute`・`GRPCRoute`・`TCPRoute`・`UDPRoute`） |
| 2026-11-09 | NVIDIA GPU・EFA向けDRA、Nitro Sandboxes（`isolated-sandbox`・`confidential-sandbox`） |
| 2026-11-11 | Pod単位のSecurity Groups（`SecurityGroupPolicy`、`eks.amazonaws.com/v1`） |
| 2026-11-17 | Resource Optimizationプレビュー（`ClusterResourceOptimizationPolicy`） |
| 2026-11-23 | EC2 G7（RTX PRO 4500 Blackwell）対応 |
| 2026-12-14 | Auto ModeノードのCoreDNS Corefileカスタマイズ |

このうち実務にすぐ効く三つを挙げます。一つ目、1.37から新規NodePoolの既定の統合ポリシーは`Balanced`です。`WhenEmptyOrUnderutilized`は時間あたり1セントでも節約になればPodを追い出しますが、`Balanced`はPod中断のコストと時間あたりの節約額を比べ、得になる場合にだけ交換します。GitOpsマニフェストで`consolidationPolicy`を空欄にすると、クラスタには`Balanced`が見えるのにGitには値がない状態になり、リソースを削除して作り直すと黙って`Balanced`に変わります。明示的に書くのが安全です。既定の二つのNodePoolはEKSが毎時調整するため、そのフィールドを上書きできません。

二つ目、Resource Optimization（プレビュー）はK8s 1.36+のAuto Modeクラスタで`ClusterResourceOptimizationPolicy`を作ると動きます。既定の`Recommend`は推奨を作るだけで、`Apply`はPodを**その場で（in-place）**リサイズし、DeploymentやStatefulSetのテンプレートは触らないのでArgo CD・Fluxはdriftを検知しません。CPUは観測した95パーセンタイルがリクエストの約87%、メモリは約70%になるように設定し、コンテナあたり約12時間の履歴が必要です。ソウル（`ap-northeast-2`）を含む7リージョン、追加料金なし、自動ロールバックなしがプレビューの条件なので、本番ではまず`Recommend`で推奨を見てから`Apply`に上げます。

三つ目、Security Groups for Pods（2026-11-11）は`SecurityGroupPolicy`でPodのラベルやサービスアカウント単位にセキュリティグループを付けます。K8s 1.36+、追加料金なし、Auto Modeの全リージョン。ただしAPIグループが`eks.amazonaws.com/v1`なので、非Auto Modeクラスタの`vpcresources.k8s.aws/v1beta1`の`SecurityGroupPolicy`とはスペックが互換ではありません。

### 1.5 コンピュート選択のflowchart

```mermaid
flowchart TB
  S["コンピュートを選択"] --> Q1{"Windowsノードが必要か"}
  Q1 -->|"はい"| M["マネージドノードグループ"]
  Q1 -->|"いいえ"| Q2{"GPU・EFAの学習・推論か"}
  Q2 -->|"はい"| A1["Auto ModeのGPUプール"]
  Q2 -->|"いいえ"| Q3{"ホスト制御が必要か"}
  Q3 -->|"はい"| K["MNG／Karpenter自前運用"]
  Q3 -->|"いいえ"| Q4{"運用余力とバースト予測"}
  Q4 -->|"余力あり"| A2["Auto Mode既定プール"]
  Q4 -->|"単純な常時稼働"| F["Fargateを検討"]
```

## 2. Pod Identity vs IRSA

### 2.1 何が違うか — まず表で比較

PodにAWS権限を与える二つの方法は「誰がロールを信頼するか」で分かれます。IRSAはクラスタごとにOIDCプロバイダを作り、そのプリンシパルをロールの信頼ポリシーに書きます。Pod IdentityはAWSのサービスプリンシパル`pods.eks.amazonaws.com`一つをロールが信頼し、どのクラスタ・名前空間・サービスアカウントに結び付けるかをEKSの関連付け（association）が決めます。

| 項目 | EKS Pod Identity | IRSA |
|---|---|---|
| 信頼ポリシーのプリンシパル | `pods.eks.amazonaws.com`、`sts:AssumeRole`・`sts:TagSession` | クラスタごとのOIDCプロバイダARN |
| クラスタの拡張 | OIDCプロバイダなし。アカウントあたりOIDC 100個の上限と無関係 | IAMのOIDCプロバイダはアカウントあたり既定100個 |
| ロールの再利用 | 信頼ポリシーを一度設定すれば全クラスタで再利用 | クラスタごとに信頼ポリシーへOIDCプリンシパルを追加 |
| 信頼ポリシーの大きさ | サービスアカウント別の条件を書かない | 既定2048文字で通常4件、増やしても最大8件の関係 |
| 認証情報の経路 | Pod Identity Agent → EKS Auth `AssumeRoleForPodIdentity` | PodのSDKがSTS `AssumeRoleWithWebIdentity`を直接呼ぶ |
| STSスロットリング | PodはSTSを呼ばない | SDKのロジック次第で呼び出しが増えスロットリングしうる |
| セッションタグ・ABAC | 6種類のセッションタグを自動付与 | セッションタグ非対応 |
| 利用環境 | Amazon EKS専用 | EKS、EKS Anywhere、ROSA、EC2上のセルフマネージドK8s |

公式ドキュメントは可能ならPod Identityを使うよう勧めています。ただ、EKSの外のクラスタ（オンプレミス・他クラウド・ROSA）で認証情報を共有する場合や、まだPod Identityに対応していないSDK・エージェントがある場合はIRSAが残ります。

### 2.2 Pod Identityはどうやって認証情報を配るか

サービスアカウントに関連付けを作ると、EKSがPodマニフェストに環境変数二つ（`AWS_CONTAINER_CREDENTIALS_FULL_URI=http://169.254.170.23/v1/credentials`、`AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`）とプロジェクショントークンのボリュームを自動で入れます。プロジェクショントークンはaudienceが`pods.eks.amazonaws.com`、有効期限が24時間（86400秒）です。ノードで動くPod Identity AgentのDaemonSetがそのトークンを受け取りEKS Auth APIの`AssumeRoleForPodIdentity`を呼び、EKS AuthがIAM STSでロールを代わりに引き受けて、ノード単位で認証情報をキャッシュし、各PodのSDKに渡します。PodごとにSTSを呼ぶIRSAと違い、呼び出し量はノード単位に減ります。

```mermaid
sequenceDiagram
  participant SDK as PodのAWS SDK
  participant Agent as Pod Identity Agent
  participant Auth as EKS Auth API
  participant STS as IAM STS
  SDK->>Agent: GET /v1/credentials 169.254.170.23
  Agent->>Auth: AssumeRoleForPodIdentity
  Auth->>STS: AssumeRole + TagSession
  STS-->>Auth: 一時認証情報
  Auth-->>Agent: 認証情報と有効期限
  Agent-->>SDK: AccessKey・Secret・Token
```

運用で押さえる制約がいくつかあります。クラスタあたりの関連付けは最大5,000個で、サービスアカウント一つにはクラスタと**同じアカウント**のロールを一つだけ関連付けられます。関連付けは結果整合（数秒の遅延）なので起動のクリティカルパスで作らず、プロキシを使うPodは`no_proxy`に`169.254.170.23`（IPv6は`fd00:ec2::23`）を入れる必要があります。Agentはホストネットワークでポート80・2703を使い、Auto ModeクラスタではAgentを別途導入する必要はありません。Nitro Sandboxesの中でも認証情報エンドポイントはそのまま動きます。

### 2.3 ABACセッションタグ6種と`PackedPolicyTooLarge`

Pod IdentityがIRSAと最も大きく違うのはセッションタグです。ロールを引き受けるとき、六つのセッションタグが自動で付きます — `eks-cluster-arn`、`eks-cluster-name`、`kubernetes-namespace`、`kubernetes-service-account`、`kubernetes-pod-name`、`kubernetes-pod-uid`。ポリシーでは`${aws:PrincipalTag/kubernetes-namespace}`のように参照します。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": "arn:aws:s3:::team-data/*",
      "Condition": {
        "StringEquals": {
          "s3:ExistingObjectTag/kubernetes-namespace": "${aws:PrincipalTag/kubernetes-namespace}"
        }
      }
    }
  ]
}
```

このタグは推移性があり、Podが別アカウントのロールへ`AssumeRole`するときもそのまま渡ります。だからロール一つを複数のサービスアカウントで共有しつつ、タグ条件で権限を分けられます。逆にPod Identityが任意のカスタムセッションタグを足すことはできず、関連付けリソースのタグは最大50個、STSのセッションタグもセッションあたり最大50個です。セッションタグがロールのタグとキーで重なると、セッションタグが優先されます。

罠はサイズ制限です。AWS STSはインラインセッションポリシー、管理ポリシーARN、セッションタグをすべて圧縮したバイナリ形式で受け取り、そこに別の上限があります。セッションタグ六つが加わると、ポリシーが大きいロールでは`PackedPolicyTooLarge`エラーになります。解決策は関連付けでセッションタグを切ることです（`disableSessionTags`、CLIは`--disable-session-tags`）。2026年3月に追加された関連付け単位のセッションポリシー（`policy`）はセッションタグと併用できません（同じくSTSのサイズ制限のため）。つまり`policy`を指定した瞬間に`--disable-session-tags`が必須で、この組み合わせを忘れるとAPI呼び出しの段階で`PackedPolicyTooLarge`として拒否されます。セッションポリシーはロールの権限との積集合で働くので、共用ロールを使いながらサービスごとに権限をさらに狭めたいときに便利です。

### 2.4 クロスアカウント — Target IAM Roleとロールチェーン

別アカウントのS3・RDSにアクセスする必要があるとき、Pod Identityは**Target IAM Role**に対応します。関連付けにロールを二つ入れます。`roleArn`はクラスタと同じアカウントのロールでなければならず（IAM `PassRole`は渡す主体とロールが同じアカウントにある必要があります）、`targetRoleArn`は同じでも別アカウントでも構いません。EKSはまず`roleArn`を引き受け、その認証情報で`targetRoleArn`を再び引き受けるロールチェーンを一度に処理します。

対象アカウントのTarget Roleの信頼ポリシーは元のアカウントのルートを信頼しつつ、`sts:AssumeRole`・`sts:TagSession`に条件を付けます。セッションタグが有効なら`aws:RequestTag/eks-cluster-arn`、`aws:RequestTag/kubernetes-namespace`、`aws:RequestTag/kubernetes-service-account`と`aws:PrincipalARN`で絞ります。セッションタグを切った場合は代わりに`sts:ExternalId`が`リージョン/アカウント/クラスタ/名前空間/サービスアカウント`の形式で設定されます。元のロールには対象ロールのARNをリソースに`sts:AssumeRole`・`sts:TagSession`の権限を追加します。関連付けにセッションポリシーも付けると、そのポリシーは元のロールではなく**対象ロール**の権限にだけ適用されます。

```bash
# 元のアカウント（クラスタのアカウント）で実行 — ロールチェーンの関連付け一つでクロスアカウントアクセス
aws eks create-pod-identity-association \
  --cluster-name prod-cluster \
  --namespace payments \
  --service-account payments-api \
  --role-arn arn:aws:iam::111122223333:role/eks-pod-identity-primary \
  --target-role-arn arn:aws:iam::222233334444:role/eks-pod-identity-data \
  --region ap-northeast-2

# セッションポリシーで対象ロールの権限を狭める場合（セッションタグは切る）
aws eks update-pod-identity-association \
  --cluster-name prod-cluster \
  --association-id a1b2c3d4-0000-0000-0000-000000000000 \
  --policy '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"s3:GetObject","Resource":"arn:aws:s3:::partner-data/*"}]}' \
  --disable-session-tags \
  --region ap-northeast-2
```

### 2.5 IRSAからPod Identityへ移す順序

既定の認証情報チェーンで既存の認証情報（例：ノードロール）が前にあると、Pod Identityの関連付けを作っても当分は既存の認証情報が使われます。だから安全な移行順序は「関連付けを先に作り、既存の認証情報は後で外す」です。

1. ロールの信頼ポリシーに`pods.eks.amazonaws.com`プリンシパルと`sts:AssumeRole`・`sts:TagSession`を追加します（既存のOIDCプリンシパルはしばらく残します）。
2. サービスアカウントと同じ名前空間・名前でPod Identityの関連付けを作ります。
3. Podを再起動し、`AWS_CONTAINER_CREDENTIALS_FULL_URI`環境変数が入ったか、CloudTrailに`AssumeRoleForPodIdentity`が記録されたかを確認します。
4. サービスアカウントの`eks.amazonaws.com/role-arn`アノテーションを外し、信頼ポリシーからOIDCプリンシパルを消します。
5. 全クラスタからIRSAが消えたら、そのクラスタのIAM OIDCプロバイダを整理します（アカウント上限100個を回収）。

## 3. クラスタのアクセス制御 — Access Entries vs `aws-auth` ConfigMap

### 3.1 認証モードは前にしか進まない

クラスタには三つの認証モードがあります。`CONFIG_MAP`は`aws-auth` ConfigMapのみ、`API_AND_CONFIG_MAP`は両方、`API`はAccess Entriesのみを使います。`aws-auth` ConfigMapベースのアクセス管理はdeprecatedで、EKSのベストプラクティス文書もCAM（Cluster Access Management）APIへの移行を書いています。

- Access Entriesを一度有効にすると**無効にできません。**`API`にすると`API_AND_CONFIG_MAP`や`CONFIG_MAP`には戻れません。
- 逆にConfigMap方式はクラスタ作成時にしか有効にできず、作成時に無効なら後から有効にできません。
- Auto ModeクラスタはAccess Entriesが必須で無効にできず、ConfigMapは任意で有効にできます。
- Auto Modeが使うaccess entryはEKSが自動構成し、ユーザーは変更できません。

### 3.2 同じプリンシパルが両方にあればAccess Entryが勝つ

`API_AND_CONFIG_MAP`モードで、同じIAMプリンシパル（ロール）のマッピングが`aws-auth` ConfigMapとAccess Entryの両方にある場合、**認証にはAccess Entryのマッピングが使われます。**二つの保存先は別なので、CLIでAccess Entryを作ってもConfigMapは更新されません。そのため移行中は、同じIAMロールに二つの異なるグループが付いていないか、そしてEKSがマネージドノードグループやFargateプロファイル用にConfigMapへ自動で入れたエントリを消すときに同等のAccess Entryがあるかを必ず確認します。後者を確認せず消すとクラスタが壊れます。

### 3.3 Access Entryの構造と予約接頭辞

Access EntryはIAMプリンシパルと一対一です。一つのIAMプリンシパルは二つのAccess Entryに入れられず、作成後にIAMプリンシパル（ARN）とタイプは変えられません。タイプは権限ではなく「何のためのプリンシパルか」を表します。

| タイプ | 用途 | 自動ユーザー名 |
|---|---|---|
| `STANDARD` | 一般ユーザー・ロール（既定）。別アカウントのARNも可 | ロールなら`arn:aws:sts::…:assumed-role/ロール/セッション名` |
| `EC2_LINUX` | Linux・Bottlerocketのセルフマネージドノードロール | `system:node:` + プライベートDNS名 |
| `EC2_WINDOWS` | Windowsのセルフマネージドノードロール | `system:node:` + プライベートDNS名 |
| `EC2` | Auto ModeのカスタムNodeClass、インスタンスIDをノード名にするセルフマネージドノード | `system:node:` + セッション名 |
| `FARGATE_LINUX` | Fargateプロファイル | `system:node:` + セッション名 |
| `HYBRID_LINUX` | ハイブリッドノード | `system:node:` + セッション名 |

マネージドノードグループとFargateプロファイル用のAccess Entryは作る必要がありません。EKSが作成・更新します。Access Entryのユーザー名とグループ名は`system:`、`eks:`、`aws:`、`amazon:`、`iam:`で始められません。以前の`aws-auth`の`system:masters`グループをそのまま移せない理由がこれで、管理者は`STANDARD`タイプにグループなしで`AmazonEKSClusterAdminPolicy`を関連付け、ノードロールは`EC2_LINUX`・`EC2_WINDOWS`（Auto Modeのカスタムノードは`EC2`）タイプで作ります。ユーザー名に`SessionName`のプレースホルダを入れるには前にコロンが必要です。Access Entryはサービスリンクロール（ARNに`aws-service-role`を含むロール）をプリンシパルにできず、IAMプリンシパルを消して同じARNで作り直すと`roleID`が変わりそのエントリは動かないので、一緒に消すのが原則です。

### 3.4 Access Policy — 六つの名前と三つの罠

Access PolicyはIAMポリシーではなく、Kubernetes権限の束です。APIで内容は見られず、内容の変更や新規作成もできません。代表的なものは次のとおりです。

| ポリシー | 権限の範囲 | 典型的な範囲 |
|---|---|---|
| `AmazonEKSClusterAdminPolicy` | クラスタ管理者（`*`リソース・`*`動詞） | クラスタ |
| `AmazonEKSAdminPolicy` | 特定名前空間の管理者 | 名前空間 |
| `AmazonEKSEditPolicy` | リソースの編集（読み書き） | 名前空間 |
| `AmazonEKSViewPolicy` | ほとんどのリソースの閲覧 | 名前空間 |
| `AmazonEKSAdminViewPolicy` | 全リソースの閲覧 — **Secretを含む** | 名前空間・クラスタ |
| `AmazonEKSAutoNodePolicy` | Auto Modeノードのコンポーネント（kube-proxy・ipamd・CoreDNS・EBS CSIなど） | クラスタ |

罠が三つあります。一つ目、`kubectl auth can-i --list`はAccess Policyで得た権限を表示しません。権限がないと誤解せず、`aws eks list-associated-access-policies`で確認します。二つ目、KubernetesのRBAC権限昇格の防止チェックはRBACで得た権限しか数えないので、Access Policyだけを持つプリンシパルは、自分が持つ権限を付与する`Role`・`ClusterRole`・バインディングを作れません（`AmazonEKSClusterAdminPolicy`は`escalate`・`bind`を含むので例外）。RBACオブジェクトを管理させたいなら、Access Entryにグループ名を指定してRBACで権限を与えます。三つ目、`kubectl --as`で別ユーザーをなりすますとRBACだけが評価され、Access Policyの権限は消えます。

ポリシーの範囲はクラスタ全体か名前空間のリストで、名前空間には`dev-*`のようなワイルドカードが使えます。IAMポリシーの`eks:namespaces`条件キーで範囲を狭めるときは、拒否リストではなく許可リストを使います（値を文字列としてそのまま比べるので、`kube-system`の拒否は`kube-*`やクラスタ範囲を止められません）。

### 3.5 `aws-auth` ConfigMapから移す手順

```mermaid
flowchart TB
  S["aws-auth ConfigMapを使用中"] --> E["IDマッピングを確認"]
  E --> F["eksctlで移行を実行"]
  F --> T{"移行先の認証モード"}
  T -->|"API_AND_CONFIG_MAP"| P["ConfigMap維持・両方併用"]
  T -->|"API"| D["ConfigMapを削除"]
  P --> N["ノード役割: EC2_LINUX"]
  D --> N
  N --> A["管理者: STANDARD"]
  A --> V["kubectlで検証"]
```

```bash
# 1) 現在のマッピングを確認 — system:node・管理者・ユーザーのマッピングがすべて見える
eksctl get iamidentitymapping --cluster prod-cluster

# 2) 一度に移行（eksctl 0.215.0+）
#    API ならConfigMapまで削除、API_AND_CONFIG_MAP なら保持
eksctl utils migrate-to-access-entry \
  --cluster prod-cluster \
  --target-authentication-mode API_AND_CONFIG_MAP

# 3) 管理者ロール: STANDARD + クラスタ管理者ポリシー
aws eks create-access-entry --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/EKS-prod-cluster-Admins \
  --type STANDARD

aws eks associate-access-policy --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/EKS-prod-cluster-Admins \
  --policy-arn arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy \
  --access-scope type=cluster

# 4) Auto Modeのカスタムノードロール: EC2タイプ + AmazonEKSAutoNodePolicy
aws eks create-access-entry --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/eks-node-custom --type EC2
aws eks associate-access-policy --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/eks-node-custom \
  --policy-arn arn:aws:eks::aws:cluster-access-policy/AmazonEKSAutoNodePolicy \
  --access-scope type=cluster
```

`eksctl utils migrate-to-access-entry --target-authentication-mode API`は、ConfigMapに次の制約が一つでもあると認証モードを`API`に変えません。アカウントレベルのIDマッピング（ノードロール全体をまとめてマッピングする方式）、`system:masters`・`system:bootstrappers`・`system:nodes`を除く`system:`接頭辞のグループにマッピングされたプリンシパル、サービスリンクロールのマッピングです。こうしたマッピングがあるなら先に整理するか、`API_AND_CONFIG_MAP`のまま一つずつ移します。

### 3.6 IAM Identity Centerとの連携

人のアクセスはIAM Identity Center（旧AWS SSO）の許可セットロールに統一するのが最近の標準です。Identity Centerはユーザー・グループを許可セットにマッピングし、ユーザーはその許可セットロールをAssumeしてAWS CLIプロファイルでログインします。EKSではそのロールのARNをAccess Entryのプリンシパルに入れます。このとき**ロールARNからパスを外して**入れるのが要点です。`arn:aws:iam::111122223333:role/aws-reserved/sso.amazonaws.com/ap-northeast-2/AWSReservedSSO_PlatformAdmin_0a1b...`なら`arn:aws:iam::111122223333:role/AWSReservedSSO_PlatformAdmin_0a1b...`と書きます。Access Entryはパス付きのARN自体は受けますが、Identity Centerのユーザーがツールで持ってくるARNはパスなしの形で、両者がずれるとマッピングが効きません。

```bash
# Identity Centerプロファイルでkubeconfigを作成 → 認証モードを確認
aws eks update-kubeconfig --name prod-cluster --profile platform-admin
aws eks describe-cluster --name prod-cluster \
  --query 'cluster.accessConfig.authenticationMode' --output text
```

## 4. EKS Capabilities — マネージドArgo CD、ACK、kro

### 4.1 クラスタの外で動くプラットフォーム機能

EKS Capabilitiesは2025年11月30日にGAした機能で、Argo CD（CD）、ACK（AWSリソース管理）、kro（Kube Resource Orchestrator）を、クラスタのノードの外にあるAWS所有インフラで動かします。「コントローラをクラスタの外へ出したもの」と説明されることが多いです。AWSがスケーリング・パッチ・アップグレードを担い、必要なCRDをクラスタに自動でインストールします。ワーカーノードのCPU・メモリ・IPを使わないので容量計画から外れます。

- クラスタあたり**タイプごとに一つ**だけ作れます（Argo CD一つ、ACK一つ、kro一つ）。三つは独立で、選んで有効にします。
- EKSが提供されるすべての商用リージョン（ソウルを含む）で使え、GovCloudと中国リージョンは対象外です。
- 各capabilityはIAM Capability Role（信頼プリンシパル`capabilities.eks.amazonaws.com`、`sts:AssumeRole`・`sts:TagSession`）を持ち、クラスタ内の権限はKubernetes RBACとEKS access policyが担います。IAMとRBACが半分ずつ持つ構造です。
- 作成時に`--delete-propagation-policy RETAIN`が必須です。capabilityを削除してもクラスタのApplicationと配備済みワークロードは残ります。

### 4.2 三つの機能の比較

| 項目 | Argo CD | ACK | kro |
|---|---|---|---|
| 役割 | Gitリポジトリを起点にApplicationを同期・driftを修正、マルチクラスタ | 50以上のAWSサービス（200+ CRD）をKubernetesのCRとして管理 | `ResourceGraphDefinition`で複数リソースをまとめたカスタムAPIを作成 |
| 認証・権限 | IAM Identity Center必須、グローバル役割ADMIN・EDITOR・VIEWERとプロジェクト役割 | Capability IAM RoleとKubernetes RBAC | Capability IAM Roleは信頼専用、リソース権限はaccess entryポリシー |
| 主な上限 | capabilityあたりApplication 3,000個、リモートクラスタ100個、Applicationあたりリソース150個、Identity CenterのID 1,000個 | 管理リソース数に応じた課金、サービス別CRD | RGDあたりリソース64個 |
| 特徴 | ローカルクラスタも登録が必要、UI・CLI・APIを提供 | クロスアカウント・クロスリージョン、読み取り専用リソースとread-only adoption | CEL式・条件付きリソース・DAG依存を自動推論 |

Argo CDはIdentity Centerでしかログインできず、ローカルユーザーはないです。グローバル役割（ADMIN・EDITOR・VIEWER）はArgo CD自体への権限なので、EDITORとVIEWERはプロジェクト役割を別にマッピングしないとApplicationを見られません。一つのArgo CDインスタンスから複数クラスタへ配備するには、対象クラスタごとにクラスタシークレットを登録し、そのクラスタにArgo CDロールのaccess entryを作って権限を与えます。リモートクラスタのaccess entryは自動ではなく手動で作ります。

kroは2026年11月時点で`kro.run/v1alpha1`の`ResourceGraphDefinition`（RGD）一つを主要リソースとして使います。RGDを作るときにCEL構文、スキーマの型、フィールドの存在、循環依存を作成時点で検証し、リソース間の参照から依存DAGを自動推論してトポロジカル順に作り逆順に消します。`includeWhen`で条件付きリソースを切り替えられますが、参照できるのは`schema.spec`のフィールドだけです。kroは宣言的でないランタイムロジックが必要な場合や、リソースが単独で依存がない場合には勧められません。またRGDに組み込みのバージョン管理がなく、互換性のない変更は名前を変えた新しいRGDを作ってインスタンスを移す必要があり、RGDあたり64リソースという天井があります。capabilityを作るとEKSが`AmazonEKSKROPolicy`付きのaccess entryを自動で作りますが、RGDがDeployment・Service・ACKリソースを実際に作る権限は最小権限の原則に従って別に与えます（開発の便宜で`AmazonEKSClusterAdminPolicy`を付けるのは本番には使えません）。

### 4.3 Capabilitiesの料金 — 基本の時間単価＋リソース時間

Capabilitiesの料金は二軸です。capabilityが動いている時間の基本料金と、そのcapabilityが管理するリソース数に比例する使用料金です。どちらも時間単位で課金され、最低契約や前払いはありません。料金ページの例（`us-east-1`、月730時間）での単価は次のとおりです。

| Capability | 基本 時間単価 | 使用 時間単価 | 月額例（730h） |
|---|---|---|---|
| Argo CD | $0.03 | Applicationあたり $0.0015 | 100個なら $21.90 + $109.50 = $131.40 |
| ACK | $0.005 | AWSリソースあたり $0.00005 | 1,000個なら $3.65 + $36.50 = $40.15 |
| kro | $0.005 | RGDインスタンスあたり $0.00005 | 1,000個なら $3.65 + $36.50 = $40.15 |

三つを有効にしてこの規模で使うと月`$211.70`です。Argo CDのApplicationは**配備先クラスタごとに**一つとして数えます。一つのApplicationを5クラスタへ配備すれば5個分の課金で、ApplicationSetが作るApplicationもそれぞれ数えます。リソース数がそのままコストなので、自前運用のときのノード・人件費と比べつつ、「管理対象が増えるほどマネージドが高くなる」ことを頭に入れます。Capabilitiesの費用はCost ExplorerやCURでタグによりクラスタ料金と分けて追跡できます。

### 4.4 例 — Argo CD capabilityとkroのRGD

```bash
# 1) capabilityロールの信頼ポリシー → ロール作成
cat > argocd-trust-policy.json <<'EOF'
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Service": "capabilities.eks.amazonaws.com" },
    "Action": ["sts:AssumeRole", "sts:TagSession"]
  }]
}
EOF
aws iam create-role --role-name ArgoCDCapabilityRole \
  --assume-role-policy-document file://argocd-trust-policy.json

# 2) Argo CD capabilityを作成 — Identity CenterインスタンスとRBACマッピングが必須
aws eks create-capability \
  --cluster-name prod-cluster \
  --capability-name prod-argocd \
  --type ARGOCD \
  --role-arn arn:aws:iam::111122223333:role/ArgoCDCapabilityRole \
  --delete-propagation-policy RETAIN \
  --configuration '{
    "argoCd": {
      "namespace": "argocd",
      "awsIdc": {
        "idcInstanceArn": "arn:aws:sso:::instance/ssoins-0123456789abcdef0",
        "idcRegion": "ap-northeast-2"
      },
      "rbacRoleMappings": [{
        "role": "ADMIN",
        "identities": [{ "id": "a1b2c3d4-5678-90ab-cdef-0123456789ab", "type": "SSO_GROUP" }]
      }]
    }
  }'

# 3) ステータスがACTIVEか確認
aws eks describe-capability --cluster-name prod-cluster \
  --capability-name prod-argocd --query 'capability.status' --output text
```

```yaml
apiVersion: kro.run/v1alpha1
kind: ResourceGraphDefinition
metadata:
  name: webapplication
spec:
  schema:
    apiVersion: v1alpha1
    kind: WebApplication
    group: kro.run
    spec:
      name: string | required=true
      image: string | default="nginx:latest"
      replicas: integer | default=3
  resources:
    - id: deployment
      template:
        apiVersion: apps/v1
        kind: Deployment
        metadata:
          name: ${schema.spec.name}
        spec:
          replicas: ${schema.spec.replicas}
          selector:
            matchLabels:
              app: ${schema.spec.name}
          template:
            metadata:
              labels:
                app: ${schema.spec.name}
            spec:
              containers:
                - name: app
                  image: ${schema.spec.image}
                  ports:
                    - containerPort: 80
    - id: service
      template:
        apiVersion: v1
        kind: Service
        metadata:
          name: ${schema.spec.name}
        spec:
          selector:
            app: ${schema.spec.name}
          ports:
            - port: 80
              targetPort: 80
```

## 5. KubernetesバージョンのライフサイクルとExtended Supportの費用の罠

### 5.1 標準14か月、延長12か月 — そして$0.60/h

EKSはマイナーバージョンごとに、初回リリースから**14か月の標準サポート**、続いて**12か月の延長サポート**を提供します。標準サポートはクラスタ時間あたり`$0.10`、延長サポートは時間あたり`$0.60`（標準`$0.10` + 延長`$0.50`）です。料金ページの例のように一つのバージョンに26か月とどまると、最初の14か月が$0.10、残りの12か月が$0.60で、平均は時間あたり`$0.33`になります。延長サポートが終わる前にアップグレードしなければ、クラスタは**現在サポート中の最も古い延長バージョンへ自動アップグレード**されます。

延長サポートは安くありません。クラスタ一つでも月730時間で`$438`（0.60 × 730）となり、標準の`$73`の6倍です。クラスタが複数あれば差はそのまま掛け算になります。

### 5.2 2027年1月1日時点の公式リリースカレンダー

公式ドキュメントの表（UTC+0）を、2027年1月1日時点の状態とともにまとめました。

| バージョン | EKSリリース | 標準サポート終了 | 延長サポート終了 | 2027-01-01の状態 |
|---|---|---|---|---|
| `1.37` | 2026-10-01 | 2027-12-01 | 2028-12-01 | 標準 |
| `1.36` | 2026-06-02 | 2027-08-02 | 2028-08-02 | 標準 |
| `1.35` | 2026-01-27 | 2027-03-27 | 2028-03-27 | 標準（残り3か月） |
| `1.34` | 2025-10-02 | 2026-12-02 | 2027-12-02 | **延長 — 課金中** |
| `1.33` | 2025-05-29 | 2026-07-29 | 2027-07-29 | 延長 |
| `1.32` | 2025-01-23 | 2026-03-23 | 2027-03-23 | 延長 — **3月23日終了間近** |

2027年1月1日の今、`1.34`クラスタをまだ上げていないなら、すでに12月2日から延長サポートの課金対象です。`1.32`は延長サポート終了が2027年3月23日なので、それまでに上げなければサポート中の最も古い延長バージョンへ自動アップグレードされます。`1.35`も3月27日に標準が終わります。

### 5.3 最も多い罠 — 作成方法で変わる既定の`supportType`

新規クラスタのアップグレードポリシーの既定値は作成方法によって異なります。コンソールで作ると既定は`STANDARD`（延長サポート無効）ですが、**API・CLI・CloudFormationでポリシーを指定せずに作ると既定は`EXTENDED`**です。つまりIaCで作ったクラスタは、標準サポートが終わる瞬間から誰も気づかないうちに時間あたり$0.60へ移行します。

```bash
# 現在のアップグレードポリシーを確認
aws eks describe-cluster --name prod-cluster \
  --query 'cluster.upgradePolicy.supportType' --output text

# 標準サポートへ下げる（延長サポートに入る前だけ可能）
aws eks update-cluster-config --name prod-cluster \
  --upgrade-policy supportType=STANDARD

# バージョン別の標準・延長終了日を確認
aws eks describe-cluster-versions --query \
  'clusterVersions[].[clusterVersion,status,endOfStandardSupportDate,endOfExtendedSupportDate]' \
  --output table
```

大事な制約があります。**延長サポートに一度入ったクラスタは延長サポートを無効にできません。**無効化は標準サポート中のクラスタにだけ可能です。またアップグレード直後7日以内なら前のマイナーバージョンへロールバックできますが、戻り先が延長サポートのバージョンなら先にアップグレードポリシーを`EXTENDED`に変える必要があり、その瞬間から延長課金が再開します。延長サポート終了で自動アップグレードされたクラスタはロールバックできません。

### 5.4 アップグレードの順序とAuto Modeのロールバック

バージョンアップグレードはコントロールプレーンを先に上げ、ノードとアドオンを後から合わせます。コントロールプレーンのAPIがノードより先んじるskewは許されますが、その逆は許されないからです。Auto Modeはノードのパッチと交換をAWSが担うので、コントロールプレーンのバージョンを上げるとノードも追随します。Auto Modeクラスタをロールバックするときは、AWSが**コントロールプレーンを戻す前にワーカーノードを先にロールバック**し、ユーザーが設定したPDBとNodePoolのdisruption budgetを守ります。PDBが0中断を強制しているとノード交換が進まないことがあるので、アップグレード前にどのPDBが妨げているか確認します。スケジューリングとPDBの設計は[KubernetesスケジューリングとPDB](/ja/posts/kubernetes-scheduling-affinity-pdb-descheduler-design/)で続けています。

```mermaid
flowchart TB
  V["現在のKubernetesバージョン"] --> S{"標準サポート期間か"}
  S -->|"はい"| A["14か月以内にアップグレード"]
  S -->|"いいえ"| E["延長サポート $0.60/h"]
  E --> C{"クラスタの作成方法"}
  C -->|"コンソール"| C1["コンソールはSTANDARD"]
  C -->|"API・CLI・CFN"| C2["API・CLIはEXTENDED"]
  E --> N{"26か月以内か"}
  N -->|"はい"| R["ロールバック7日・課金再開"]
  N -->|"いいえ"| U["自動アップグレード"]
```

## 6. ネットワーキング・セキュリティ・トラブルシューティング・チェックリスト

### 6.1 Auto ModeのPod IP枯渇 — プレフィックスか単一IPか

Auto ModeのVPC CNIは既定で**プレフィックス委任（`/28`）**を使います。ノード一つに`/28`一つ（16 IP）を先に確保し、Podが16個を超えると`/28`を一つ追加します。Podがまばらに乗るワークロード（GPU・ML、強いアンチアフィニティ）では、ノードごとに最低16 IPが予約されるため、AZあたり数百ノード規模になると`/20`サブネットがすぐ埋まります。その場合は`advancedNetworking.ipv4PrefixSize: "32"`で**Secondary IPモード**を有効にし、Podあたり1 IPだけを使います（ノードあたりENI IP上限が天井）。既定の`general-purpose`・`system`プールは自動作成の`default` NodeClassを使うので、この設定を変えるにはカスタムNodeClassとNodePoolを作ります。

ノードとPodのサブネット・セキュリティグループを分けたいときは、`podSubnetSelectorTerms`と`podSecurityGroupSelectorTerms`を**一緒に**指定します。ノードのプライマリENIにはノードIPだけを置き、Podは別サブネットのセカンダリENIから`/28`（連続ブロックがなければ`/32`へフォールバック）でIPを受け取ります。PodサブネットのセキュリティグループはVPC内の通信にのみ効き、VPCの外へ出るときは既定の`snatPolicy: Random`でノードENIのIPへSNATされ、ノードのセキュリティグループが適用されます。IPv6クラスタはノードあたり`/80`プレフィックス一つを受け取り、Podの最大数を全インスタンスタイプで110個に設定します（2026年12月7日から、NodeClassの`maxPods`が小さければその値）。`associatePublicIPAddress`でノードのパブリックIP割り当てを止め、`kmsKeyID`でルート・データボリュームの暗号化キーを決められます。VPC設計（NAT・エンドポイント・CIDR）は[AWS VPCネットワーキング設計](/ja/posts/aws-vpc-nat-gateway-privatelink-networking-design/)と併せて見ます。

### 6.2 Auto Modeのセキュリティグループ三系統とDRA

同じ「SecurityGroupPolicy」が三つあるので混同しやすいです。

| 方式 | APIグループ | 動作 |
|---|---|---|
| NodeClassの`podSecurityGroupSelectorTerms` | `eks.amazonaws.com/v1` | 同じNodeClassの全Podに同じセキュリティグループ |
| `SecurityGroupPolicy`（Auto Mode、1.36+） | `eks.amazonaws.com/v1` | Podラベル・サービスアカウントごとに異なるセキュリティグループ |
| `SecurityGroupPolicy`（VPC CNI、非Auto Mode） | `vpcresources.k8s.aws/v1beta1` | 非Auto ModeクラスタのPod単位セキュリティグループ。スペック非互換 |

Auto Modeの`SecurityGroupPolicy`はポリシーごとにノードへトランクENIのブランチENIを一つ作り、その上でPod通信を通します。同じノードの同じポリシーのPod同士の通信もセキュリティグループで検査されるので、自己参照のインバウンドルールがないと同じポリシー同士でも通信が止まります。IMDS、Pod Identity Agent、kubeletのプローブ、CoreDNSへのノードローカル通信は例外で検査されません。Podが二つのポリシーに同時に一致するとAdmissionで拒否され、ノードあたり5ポリシー以下がスケジューラ性能に良いです。追加料金はなくK8s 1.36+です。

2026年11月9日から、GPU・EFAにDRA（Dynamic Resource Allocation）が使えます。NVIDIA DRAドライバとEFA DRAドライバ（DRANET）がノードランタイムに内蔵され、別にインストール・アップグレードしません。モデル・アーキテクチャ・同じPCIeルートといった属性で割り当て、オートスケーリングがその要求に合わせてインスタンスを選びます。DRAを使うPodとデバイスプラグインを使うPodは、同じ種類のデバイスについて同じノードで混ざりません。ただし**DRAによるGPU共有（time-slicing・MIG）はAuto Modeでは対応していません。**

### 6.3 診断コマンド

```bash
# クラスタ・認証モード・アップグレードポリシーを一度に
aws eks describe-cluster --name prod-cluster --query \
  'cluster.{version:version,auth:accessConfig.authenticationMode,support:upgradePolicy.supportType}' \
  --output json

# Access Entriesと関連付けられたポリシー（人のプリンシパル）
aws eks list-access-entries --cluster-name prod-cluster --output table
aws eks list-associated-access-policies --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/EKS-prod-cluster-Admins --output table

# Pod Identityの関連付けとセッションタグ設定
aws eks list-pod-identity-associations --cluster-name prod-cluster --output table
aws eks describe-pod-identity-association --cluster-name prod-cluster \
  --association-id a1b2c3d4-0000-0000-0000-000000000000

# Access Policy一覧とCapabilityの状態
aws eks list-access-policies --output table
aws eks describe-capability --cluster-name prod-cluster --capability-name prod-argocd \
  --query 'capability.status' --output text

# PodからPod Identityエンドポイントが見えるか（プロキシのno_proxy確認用）
kubectl exec deploy/payments-api -- env | grep -E 'AWS_CONTAINER|NO_PROXY'
```

### 6.4 症状別トラブルシューティング

| 症状 | よくある原因 | 対処 |
|---|---|---|
| Pod Identity呼び出しが`PackedPolicyTooLarge` | セッションタグ6個 + 大きなポリシーやセッションポリシー | 関連付けでセッションタグを切る（`--disable-session-tags`）。セッションポリシー使用時は特に必須 |
| セッションポリシーを入れたらAPIが拒否 | セッションタグが有効なまま | セッションタグとセッションポリシーは併用不可。タグを切って再update |
| `aws-auth`から移したプリンシパルが`AccessDenied` | Access Entryが同じプリンシパルのConfigMapマッピングを上書き、またはノードロールを`STANDARD`で作成 | Access Entry優先を確認。ノードロールは`EC2_LINUX`・`EC2_WINDOWS`（Auto Modeは`EC2`）で作り直す |
| `API`モードにした後ConfigMapへ戻れない | Access Entriesの有効化は不可逆 | 戻さずAccess EntryとAccess Policyで管理。切替前に`API_AND_CONFIG_MAP`で検証 |
| 請求に時間あたり`$0.60`が出る | API・CLI・CFN作成クラスタの既定`EXTENDED`、または延長バージョンへのロールバック | `describe-cluster`で`supportType`を確認。標準サポート中なら`supportType=STANDARD`に変えてからアップグレード |
| 延長サポートを切ろうとして拒否 | すでに延長サポートに進入 | 無効化不可。新しいバージョンへ上げるしかない |
| Auto Modeノードがクラスタに参加しない | カスタム`NodeClass`のノードロールにaccess entryがない | `EC2`タイプのaccess entry + `AmazonEKSAutoNodePolicy`を関連付け |
| Podが`Pending`でノードが増えない | NodePoolの`limits`到達、またはPDB・`do-not-disrupt`が統合を妨げる | `kubectl describe pod`のイベント確認、NodePoolの`limits`引き上げ、不要な`do-not-disrupt`の削除 |
| Podが`Pending`でIP不足 | `/28`プレフィックスの16 IP予約でサブネットが枯渇 | `ipv4PrefixSize: "32"`のカスタムNodeClass、または`podSubnetSelectorTerms`でPodサブネット追加 |
| `SecurityGroupPolicy`のPodが拒否 | 二つのポリシーに同時一致、または同じポリシー同士が通信不可 | ラベル・サービスアカウントの重複を除去、同じポリシー用の自己参照インバウンドルールを追加 |
| Podを再起動したら前のrequestsに戻った | Resource Optimization `Apply`の値はポリシーを消しても残る | ポリシーを`Recommend`に下げるかオプトアウトしてから`kubectl rollout restart` |
| Argo CD capabilityがApplicationを集められない | グローバル役割だけのマッピング（EDITOR・VIEWERはプロジェクト役割が必要）、リモートクラスタのaccess entry欠如 | プロジェクト役割のマッピング、リモートクラスタ登録とaccess entry作成 |
| Access Entryを作り直したのに認証が失敗 | IAMプリンシパルを消して作り直し`roleID`が変わった | Access Entryも消して作り直す |

### 6.5 実務チェックリスト12項目

1. コンピュート選択をワークロードの制約（Windows・カスタムAMI・特権ホストツール・GPU）で先に決め、Auto Mode・MNG/Karpenter・Fargateを混ぜる場所を文書化したか。
2. Auto Modeを使うなら、カスタムNodePoolごとに`limits`のコスト上限と明示的な`consolidationPolicy`（`Balanced`または`WhenEmptyOrUnderutilized`）があるか。
3. ノード寿命21日とSSH・SSM不可を前提に、障害対応手順（ephemeral debugコンテナ、Supportケース）を変えたか。
4. Pod Identityを既定にし、セッションタグ6種・`PackedPolicyTooLarge`・セッションポリシーの制約を理解しているか。
5. クロスアカウントは`targetRoleArn`のロールチェーンで設計し、Target Roleの信頼ポリシーに`aws:RequestTag`または`ExternalId`の条件を付けたか。
6. 時間あたり`$0.10`・管理料金・コントロールプレーンのAZ間通信・LB・NATまで含めてコストを計算したか。
7. Access Entriesを有効にする前に`API_AND_CONFIG_MAP`で検証し、不可逆であることをチームに周知したか。
8. `aws-auth`移行で、ノードロールは`EC2_LINUX`・`EC2_WINDOWS`・`EC2`、管理者は`STANDARD` + `AmazonEKSClusterAdminPolicy`へ移したか。
9. Access PolicyだけのプリンシパルはRBACオブジェクトを作れないことを理解し、必要な場所にだけグループRBACを与えたか。
10. 人のアカウントはIAM Identity Centerの許可セット + Access Entry（パスなしのロールARN）に統一したか。
11. コンソール以外で作ったクラスタは`supportType`が`EXTENDED`になりうることを理解し、`describe-cluster-versions`で次のアップグレード時期をカレンダーに入れたか。
12. Capabilitiesを有効にしたなら、Application・ACKリソース・RGDの数をコスト指標として見て、認証は最小権限（RBAC・セッションポリシー）に絞ったか。

### 6.6 まとめ

EKS設計で難しいのは機能一覧ではなく既定値です — Auto Modeの21日のノード寿命とクラスタ外のコントローラ、Pod Identityのセッションタグと`PackedPolicyTooLarge`、Access EntryがConfigMapを上書きする優先順位と戻せない認証モード、Capabilitiesがリソース数だけ課金される時間単価、そして作成方法で分かれる`EXTENDED`の既定値と時間あたり`$0.60`です。この五つを理解すれば、2026年に追加されたResource Optimization・Security Groups for Pods・DRA・`Balanced`統合といった機能がどこにはまるかが自然に見えてきます。

権限を最小に絞るIAMポリシー評価とSTSは[AWS IAM最小権限設計](/ja/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)、クラスタDNSとCoreDNSの動作は[Kubernetes DNS・CoreDNS](/ja/posts/kubernetes-dns-coredns-nodelocal-design/)、Podネットワークポリシーは[Kubernetes NetworkPolicy](/ja/posts/kubernetes-networkpolicy-cilium-ebpf-design/)、シークレットのローテーションは[Kubernetesシークレットと外部シークレット](/ja/posts/kubernetes-secrets-eso-vault-rotation-design/)で続きます。ECS側の対応する設計は[AWS ECS Fargate実務設計](/ja/posts/aws-ecs-fargate-architecture-deployment-scaling-design/)と比べてみるとよいでしょう。
