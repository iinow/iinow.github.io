---
layout: post
title: "AWS EC2とAuto Scalingの実務設計：Graviton4・5、Spot・Warm Pool、IMDSv2、キャパシティ予約まで"
summary: "Graviton4・5のソウル単価と損益分岐、Mixed Instances・Warm Pool・ReplaceRootVolume、Spot中断対応、Interruptible容量予約、IMDSv2強制まで公式ドキュメントで整理します。"
image: /img/og/aws-ec2-graviton-auto-scaling-spot-capacity-design-ja.png
image_alt: "AWS EC2とAuto Scalingの実務設計：Graviton4・5、Spot・Warm Pool、IMDSv2、キャパシティ予約まで"
category: 開発
lang: ja
ref: aws-ec2-graviton-auto-scaling-spot-capacity-design
permalink: /ja/posts/aws-ec2-graviton-auto-scaling-spot-capacity-design/
---

<dl class="facts">
  <div><dt>Graviton5性能</dt><dd>+25<small>%</small></dd></div>
  <div><dt>ソウル m9g.large</dt><dd class="long">$0.1203</dd></div>
  <div><dt>48xlarge EBS</dt><dd>72<small>Gbps</small></dd></div>
  <div><dt>Spot通知</dt><dd>2<small>分</small></dd></div>
</dl>

Gravitonの世代交代とAuto Scalingの新機能は、**コスト計算とデプロイ手順の両方**を変えます。Graviton5のM9gは時間単価がM8gより9%高いのに最大25%の性能をうたい、Warm PoolはMixed Instancesポリシーでも使えるようになりましたがSpotとインスタンスの重み付けはまだ使えません。ReplaceRootVolumeはインスタンスを終了せずにOSを入れ替えられますがELB・Warm Poolとは併用できず、Interruptible Capacity Reservationは余った予約を融通できる代わりに回収通知の2分後に必ず終了します。

2025年から2026年にかけて、Amazon EC2とEC2 Auto Scalingは大きく変わりました。Graviton5（`M9g`・`C9g`・`R9g`・`T9g`）が2026年に一般提供され、Graviton4はローカルNVMe（`8gd`）、600 Gbpsネットワーク（`8gn`）、EBS最適化（`8gb`）、ストレージ最適化（`I8ge`）へ広がりました。Auto Scalingには**Mixed InstancesポリシーのWarm Pool**（2025-11-04）、**Instance Refreshの`ReplaceRootVolume`戦略**と**Instance Lifecycle Policy**（2025-11-20）、**Instance Refreshの強制キャンセル**（2025-09-24）、**reservations-then-balancedのAZ分散**（2026-06-30）、**Distribution Segments**（2026-08）が入り、EC2は**Interruptible Capacity Reservation**（2025-11-24）と**アカウント・組織単位のIMDSv2デフォルトと強制**（2024-03-25以降）を進めています。

本稿は2026年12月末から2027年1月初旬の公式ドキュメント（`docs.aws.amazon.com/ec2/`、`autoscaling/`、`savingsplans/`、AWS News Blog、What's New、EC2 Instance Types Guide）とAWS Price List（`AmazonEC2` ap-northeast-2・us-east-1、2026-12-29発行）を確認し、実務の設計順に整理します。ドル金額はソウル（`ap-northeast-2`）とバージニア（`us-east-1`）のオンデマンドLinux/Sharedの時間単価で、リージョン提供状況は同じ価格表のインスタンス提供一覧とリージョン別インスタンスタイプ文書を突き合わせました。

1. Graviton4・5の世代選択 — スペック、ソウルリージョンの提供状況、単価と損益分岐
2. Auto Scalingの設計 — Mixed Instances Policy、デプロイ・更新戦略、Warm Pool、予約優先の分散
3. Spot Instancesの運用 — プール、中断シグナル、課金、Capacity Rebalancing
4. キャパシティ予約 — ODCR、Capacity Blocks、Interruptible Capacity Reservation
5. セキュリティ — IMDSv2のデフォルト・強制、OrganizationsのDeclarative Policy、安全な移行
6. 実務コード — CLI・JSONの例と運用作業コマンド
7. モニタリング・トラブルシューティング・チェックリスト12項目

## 1. Graviton4・5の世代選択 — スペック、ソウルリージョンの提供状況、単価と損益分岐

### 1.1 Graviton4とGraviton5の全体像

| 世代 | 内容 |
|---|---|
| Graviton4（2024〜） | Armベースの自社設計CPUでGraviton3比最大30%のコンピュート向上（Web 30%、DB 40%、大規模Java 45%）。`R8g` 2024-07-09、`C8g`・`M8g` 2024-09-25にGA。最大192 vCPU・1.5 TiB（`R8g`）、最大50 Gbpsネットワーク・40 Gbps EBS。`8gd`はローカルNVMe最大11.4 TB、`C8gn`・`R8gn`・`M8gn`は最大600 Gbps、`R8gb`・`C8gb`・`M8gb`はEBS最適化150〜300 Gbps、`I8g`・`I8ge`は第3世代Nitro SSD（最大45 TB・120 TB） |
| Graviton5（2025〜2026） | 192コア、L3キャッシュ5倍、コア間レイテンシ最大33%減、DDR5-8800メモリ、PCIe Gen6、第6世代Nitro Systemと**Nitro Isolation Engine**（形式検証で分離を保証）。Graviton4比で最大25%のコンピュート、Web 35%、ML推論35%、DB 30%向上。ネットワーク平均15%・EBS平均20%向上（48xlargeで100 Gbps・72 Gbps EBS）。`M9g`・`M9gd` 2026-06-09 GA、`C9g`・`C9gd` 2026-06-30、`R9g`・`R9gd` 2026-08-31、バースト型`T9g` 2026-11-20 GA |

AWSの説明をそのまま借れば「AIが質問に答える段階から、ツールを使い、複数ステップの作業を調整する段階へ移るにつれてCPU需要が急増している」ということです。実務では**キャッシュ5倍・DDR5-8800・太くなったネットワーク/EBS帯域**が、Java・Go・コンテナサーバー、キャッシュ、中規模データベースに直接効きます。

### 1.2 Graviton5 — M9g・C9g・R9g・T9gと新機能

- **M9g・M9gd（2026-06-09 GA、ブログ06-10）**。2025-12-04のre:Inventでプレビューが先に公開されました。medium（1 vCPU・4 GiB）から48xlarge（192 vCPU・768 GiB）・metal-48xlまでです。48xlargeでネットワーク100 Gbps、EBS 72 Gbpsとなり8gの2倍です。M9gdはローカルNVMeを最大3×3,800 GB（約11.4 TB）備え、M8gd比で最大30%高いストレージ性能とIOPSを出します。
- **C9g・C9gd（2026-06-30 GA）**。C8g比でvCPUあたり最大25%向上、パケット処理最大3倍、DDR5-8800・L3キャッシュ5倍です。48xlarge・metal-48xlは192 vCPU・384 GiB、ネットワーク100 Gbps、EBS 72 Gbpsです。
- **R9g・R9gd（2026-08-31 GA）**。192 vCPU・1,536 GiBでR8g比vCPUあたり最大25%向上、DDR5-5600→8800 MT/sです。ソウルリージョンはまだありません。
- **T9g（2026-11-20 GA）**。Graviton5を使う低価格バースト型で、nano・micro・small・medium（いずれも2 vCPU、最大4 GiB）の4サイズです。T4g比で最大45%の価格性能、最大2.3倍のコンピュート・1.5倍のネットワーク・2.8倍のEBS帯域で、CPUクレジット（Standard・Unlimited）方式はT4gと同じです。micro・smallは無料利用枠の対象ですが、ソウルリージョンはまだ提供されていません。
- **Instance Bandwidth Configuration（IBC）**。EBSとVPCの帯域配分を25%まで調整します。`ebs-1`はEBSのベースライン帯域を25%上げてVPC分を同じ絶対量だけ減らし、`vpc-1`は逆です。**合計は変わらず**、PPS・EBS IOPSの数値もそのままです。M8g・M9g・M8gd・M9gd・C8g・C9g・R8g・R9g・R8gd・R9gd・M8i・C8iなどで対応し、起動時に指定するか`Stopped`状態で`modify-instance-network-performance-options`で変更します。追加料金はありません。
- **ローカルNVMeの詳細性能統計**。NitroインスタンスのNVMeインスタンスストアで、1秒単位の統計（累積カウンター、キュー長、I/Oサイズ別レイテンシヒストグラムの計11種）を無料で提供します。2025-09-16から全商用・中国リージョンのNitroインスタンスで標準提供され、Graviton5のローカルNVMeも同じ統計を出します。`nvme-cli`（`sudo nvme amzn stats --details /dev/nvme1n1`）やCloudWatchエージェントで読み、統計はインスタンスの停止・再起動をまたいで保持されません。
- **Nitro Isolation Engine**。M9g・C9g・R9g・T9gに入った第6世代Nitroの新しい保証で、形式検証によりインスタンス間・運用者との分離を数学的に保証するとAWSは説明します。

### 1.3 2025〜2026年のインスタンス年表

| 日付 | 変更と意味 |
|---|---|
| `2025-04-21` | `C8gd`・`M8gd`・`R8gd` GA。Graviton4とローカルNVMe最大11.4 TB（6×1,900 GB）、12サイズ、50 Gbpsネットワーク・40 Gbps EBS、IBC ±25% |
| `2025-06-30` | `C8gn` GA。第6世代Nitroカード、最大600 Gbpsネットワーク・60 Gbps EBS、192 vCPU・384 GiB |
| `2025-08-29` | `I8ge` GA。第3世代Nitro SSD、最大120 TB（16×7,500 GB）、300 Gbps、1,536 GiB、Im4gn比最大60%コンピュート |
| `2025-09-15` | `R8gn` GA。ネットワーク最適化メモリファミリー、最大600 Gbps・1,536 GiB |
| `2025-09-16` | 全NitroインスタンスのローカルNVMeで1秒単位の詳細性能統計を無料提供 |
| `2025-09-23` | `R8gb` GA。EBS最適化で最大150 Gbps EBS・200 Gbpsネットワーク（提供開始時は24xlarge） |
| `2025-12-04` | `M9g`プレビュー（re:Invent）。Graviton5初公開 |
| `2025-12-10` | `C8gb` GA。EBS最適化で最大150 Gbps、24xlarge |
| `2025-12-17` | `M8gn`・`M8gb` GA。第6世代Nitroカード、`M8gn`は最大600 Gbps・`M8gb`はEBS最適化 |
| `2026-02-25` | `M8gn`・`M8gb`のベアメタル（`metal-24xl`・`metal-48xl`） |
| `2026-02-26` | `I8g.metal-48xl` GA。45 TB NVMe、100 Gbps・60 Gbps EBS |
| `2026-04-14` | `C8gn`・`M8gn`・`R8gn`の48xlarge・metal-48xlでEBS性能を引き上げ |
| `2026-06-09` | `M9g`・`M9gd` GA（ブログ06-10）。Graviton5、192 vCPU・768 GiB、100 Gbps・72 Gbps EBS |
| `2026-06-30` | `C9g`・`C9gd` GA。C8g比でvCPUあたり最大25%向上 |
| `2026-08-31` | `R9g`・`R9gd` GA。192 vCPU・1,536 GiB |
| `2026-10-09` | `C9g`・`C9gd`がソウル・シンガポール・マレーシアなどに追加 |
| `2026-11-20` | `T9g` GA。Graviton5のバースト型、T4g比で最大45%の価格性能 |
| `2026-11-25` | `M9g`・`M9gd`がソウル・カリフォルニア・カナダ・サンパウロなどに追加 |

### 1.4 ソウルリージョンでいま買えるもの

2026-12-29発行の価格表（`ap-northeast-2`）とリージョン別インスタンスタイプ文書を突き合わせた結果です。価格表にインスタンスタイプがなければ、そのリージョンでは販売していません。

| ファミリー | ソウル（`ap-northeast-2`） | メモ |
|---|---|---|
| `M9g`・`M9gd` | あり（2026-11-25） | Graviton5汎用。`m9g.large` $0.12028/h |
| `C9g`・`C9gd` | あり（2026-10-09） | Graviton5コンピュート。`c9g.xlarge` $0.19568/h |
| `R9g`・`R9gd` | なし | 価格表・リージョン一覧の基準。バージニア・オハイオ・オレゴン・フランクフルトのみ |
| `T9g` | なし | 東京・シンガポール・シドニー・マレーシアなど12リージョン |
| `M8g`・`C8g`・`C8gd`・`R8g`・`R8gd` | あり | Graviton4。`M8gd`はソウルになし |
| `C8gn` | あり | Graviton4ネットワーク型600 Gbps |
| `M8gn`・`M8gb`・`C8gb`・`R8gb`・`R8gn` | なし | バージニア・オレゴン中心 |
| `I8g`・`I8ge` | あり | `I8g.metal-48xl`を含む。ストレージ最適化 |

ソウルでGraviton5を使うなら**M9g・M9gd・C9g・C9gdから選びます**。R9gがどうしても必要ならリージョンを移すか、ソウルにあるR8gで我慢するかです。

```mermaid
flowchart TB
  Q0{"x86専用バイナリか?"}
  Q0 -- "はい" --> X86["M7i · C7i · M8i"]
  Q0 -- "いいえ" --> Q1{"ソウルにあるか?"}
  Q1 -- "はい" --> Q2{"Graviton5の利得は9%以上?"}
  Q2 -- "はい" --> G5["M9g · C9g"]
  Q2 -- "いいえ" --> G4["M8g · C8g · R8g"]
  Q1 -- "なし (R9g · T9g)" --> Q3{"他リージョン可?"}
  Q3 -- "はい" --> OTHER["そのリージョンのGraviton5"]
  Q3 -- "いいえ" --> G4B["R8g · M8g"]
```

### 1.5 単価と損益分岐 — Graviton5は9%高い

ソウル・バージニアのオンデマンドLinux/Sharedの時間単価（2026-12-29価格表）です。

| インスタンス | vCPU | ソウル | バージニア |
| --- | --- | --- | --- |
| `m8g.large` | 2 | $0.11034 | $0.08976 |
| `m9g.large` | 2 | $0.12028 | $0.09784 |
| `c8g.xlarge` | 4 | $0.17952 | $0.15952 |
| `c9g.xlarge` | 4 | $0.19568 | $0.17388 |
| `r8g.xlarge` | 4 | $0.28424 | $0.23564 |
| `r9g.xlarge` | 4 | — | $0.25684 |
| `m8g.48xlarge` | 192 | $10.59264 | $8.61696 |
| `m9g.48xlarge` | 192 | $11.54688 | $9.39264 |
| `m7g.xlarge` | 4 | $0.20060 | $0.16320 |
| `m7i.xlarge` | 4 | $0.24780 | $0.20160 |
| `m8i.xlarge` | 4 | $0.26018 | $0.21168 |
| `i8g.2xlarge` | 8 | $0.80520 | $0.68640 |
| `c8gn.4xlarge` | 16 | $1.07090 | $0.94800 |

ソウルのvCPUあたり時間単価は`m8g.large` $0.05517、`m9g.large` $0.06014、`c8g.xlarge` $0.04488、`c9g.xlarge` $0.04892、`r8g.xlarge` $0.07106です。

- **世代プレミアムはちょうど9%です。** `m9g.large ÷ m8g.large` = 0.12028 ÷ 0.11034 ≈ 1.090、バージニアも0.09784 ÷ 0.08976 ≈ 1.090です。`c9g.xlarge ÷ c8g.xlarge` = 0.19568 ÷ 0.17952 ≈ 1.090、`r9g.xlarge ÷ r8g.xlarge`（バージニア）= 0.12842 ÷ 0.11782 ≈ 1.090と同じです。Graviton5の「最大25%」は**9%の値上げを超えて初めて**得になります。
- **損益分岐の計算。** スループットが25%上がれば1.25 ÷ 1.09 ≈ 1.147、作業あたりのコストは約15%下がります。15%でも1.15 ÷ 1.09 ≈ 1.055（5.5%得）、10%なら1.10 ÷ 1.09 ≈ 1.009でほぼ損益分岐です。「最大25%」はベンチマーク条件付きの数値なので、移行前に代表ワークロードで9%以上の利得が出るか測るべきです。
- **世代間の比較。** Graviton4はGraviton3よりvCPUあたりの単価が約10%高く（`m8g.large` 0.05517対`m7g.xlarge` 0.05015）、最大30%速いので最大約18%（1.30 ÷ 1.10）の価格性能向上です。同じ4 vCPUのxlargeで、ソウルでは`m8g.xlarge` $0.22068、`m8i.xlarge` $0.26018、`m7i.xlarge` $0.24780で、**M8gはIntel M8iより1時間あたり15%以上安い**（0.26018 ÷ 0.22068 ≈ 1.179）です。
- **リージョンのプレミアムのほうが大きい。** Gravitonではソウルはバージニアより約23%高い（0.11034 ÷ 0.08976 ≈ 1.229）です。同じワークロードなら世代選択（+9%）よりリージョン選択（+23%）のほうがコストに大きく効くため、データ所在地やレイテンシ要件のない処理はリージョンから見直します。
- **割引手段。** AWS Decision Guide（2026-06-22更新）とSavings Plans文書によると、Compute Savings Plansは最大66%、EC2 Instance Savings Plansは最大72%（特定リージョン・ファミリーの約定）、Database Savings Plansは最大35%、SageMaker AI Savings Plansは最大64%です。Spotは最大90%割引で、**Savings PlansはSpot利用には適用されません**。Savings Plans・Regional RIの割引はCapacity Reservationにも適用され（利用中のインスタンスに先に適用、残りは未使用の予約に適用）、複数の約定が重なる場合はRI → EC2 Instance SP → Compute SPの順に適用されます。約定は途中解約できません。

## 2. Auto Scalingの設計 — Mixed Instances Policy、デプロイ・更新戦略、Warm Pool、予約分散

### 2.1 Mixed Instances Policyの主要フィールド

| フィールド | デフォルトと意味 |
|---|---|
| `LaunchTemplate.Overrides` | インスタンスタイプの一覧と`WeightedCapacity`（重み）、または`InstanceRequirements`（属性ベース：vCPU・メモリの範囲など）。属性ベースは新しく出たタイプを自動で含みます |
| `OnDemandBaseCapacity` | デフォルト0。グループを広げる際に**最初にオンデマンドで満たす最小量**です。重み付けの単位を使う場合は同じ単位で指定します |
| `OnDemandPercentageAboveBaseCapacity` | デフォルト100（0〜100）。ベースを超える分のうちオンデマンドの割合です。20なら超過分の20%がオンデマンド・80%がSpot |
| `OnDemandAllocationStrategy` | `prioritized`（属性ベースでない場合のデフォルト、Overrides順）または`lowest-price`（属性ベースの場合のデフォルト） |
| `SpotAllocationStrategy` | **デフォルトは`lowest-price`（非推奨）**。`price-capacity-optimized`推奨、ほかに`capacity-optimized`、`capacity-optimized-prioritized`、`lowest-price` |
| `SpotInstancePools` | `lowest-price`のときだけ有効。1〜20、デフォルト2 |
| `SpotMaxPrice` | デフォルトはなし（オンデマンド価格が上限）。指定すると中断が増えるため推奨しません。解除は空文字`""` |
| `CapacityRebalance` | グループ最上位のプロパティ。`true`ならRebalance Recommendationを受けた危険なインスタンスを先回りして置き換えます |
| `DistributionSegments` | 予約タイプの優先順位（ODCR→Capacity Block→Interruptible CR→オンデマンド）。Spotはまだ対象外です |

割り当て戦略を変えても**実行中のインスタンスには遡及せず**、次の起動から適用されます。

### 2.2 Spot割り当て戦略の4種

| 戦略 | 使いどころ |
|---|---|
| `price-capacity-optimized` | **推奨。** 価格とリアルタイムの容量の両方を見て、中断の可能性が最も低く価格も低いプールを選びます。新規導入のデフォルト |
| `capacity-optimized` | リアルタイムの容量データから最も余裕のあるプールを選びます。中断コストが高い（チェックポイントが高価な）処理に |
| `capacity-optimized-prioritized` | 容量優先にOverrides順の優先度をベストエフォートで反映。`InstanceRequirements`とは併用できません |
| `lowest-price` | AZごとに最安の`SpotInstancePools`個のプールから選びます。中断リスクが最も高く非推奨。CLIでのみ指定します |

なおAMD SEV-SNPを有効にしたSpotインスタンスはオンデマンド時間単価の10%が追加課金されますが、**価格を入力に使う割り当て戦略はこの料金を計算に含めません**。

### 2.3 オンデマンドとSpotの比率設計

比率は「ベース＋残りのパーセント」で決まります。`OnDemandBaseCapacity=2`、`OnDemandPercentageAboveBaseCapacity=30`、希望容量20なら、まず2台がオンデマンドで埋まり、残り18台の30%がオンデマンド・70%がSpotです。定常トラフィックを支える最小規模をオンデマンドのベースに置き、急なスパイクをSpotに任せる形です。

```json
"InstancesDistribution": {
  "OnDemandBaseCapacity": 2,
  "OnDemandPercentageAboveBaseCapacity": 30,
  "OnDemandAllocationStrategy": "prioritized",
  "SpotAllocationStrategy": "price-capacity-optimized"
}
```

Spotを混ぜた瞬間から**中断対応も一緒に設計する**必要があります（3章）。インスタンスタイプは最低10種以上、できれば`InstanceRequirements`（例：4 vCPU・16 GiB、arm64）で自動的に広げるほうがSpotプールを見つけやすくなります。

### 2.4 2025〜2026年のAuto Scaling変更年表

| 日付 | 変更と意味 |
|---|---|
| `2025-09-24` | **Instance Refreshの強制キャンセル。** `CancelInstanceRefresh`に`WaitForTransitioningInstances=false`（CLI `--no-wait-for-transitioning-instances`）を渡すと、進行中の起動・終了を待たずに即座に`Cancelled`にします。全リージョン・GovCloud |
| `2025-11-04` | **Mixed InstancesポリシーのWarm Pool。** 複数のオンデマンドインスタンスタイプ（手動一覧・属性ベースの両方）を使うグループにWarm Poolを付けられます。全パブリック・GovCloud |
| `2025-11-20` | **Instance Refreshの`ReplaceRootVolume`戦略。** インスタンスを停止・終了せず、ルートEBSボリュームだけを新しいAMIに入れ替えます。開始時の提供リージョンはバージニア・オレゴン・アイルランド・シンガポール |
| `2025-11-20` | **Instance Lifecycle Policy。** 終了ライフサイクルフックが`ABANDON`またはタイムアウトしたとき、インスタンスを`Retained`状態に残して手動対応を待ちます。開始時は同じ4リージョン |
| `2025-11-20` | **Overridesの`ImageId`対応。** Mixed InstancesポリシーのOverridesにAMIを指定できるようになり、`AutoScalingServiceRolePolicy`に`ec2:CreateReplaceRootVolumeTask`が追加・`events:DescribeRule`が削除されました |
| `2026-06-30` | **reservations-then-balancedのAZ分散。** Capacity Reservationを先に埋め、残りをAZに均等配分します。全商用リージョン、追加料金なし |
| `2026-08-13` | `TerminateInstanceInAutoScalingGroup`に`InstanceIds`が追加。複数インスタンスを一度に終了し、Activityの一覧を返します |
| `2026-08-25` | **Distribution Segments。** ODCR・Capacity Block・Interruptible CR・オンデマンドを優先順位どおりに消費します |

### 2.5 Instance Refreshの2戦略 — RollingとReplaceRootVolume

| 戦略 | やり方と制約 |
|---|---|
| `Rolling`（デフォルト） | バッチごとに既存インスタンスを終了し、新しいインスタンスを起動します。`MinHealthyPercentage=100`なら新インスタンスを先に起動してから終了します。ELBが付いたグループにも使え、容量が足りないと起動失敗（`ICE`）に出会います |
| `ReplaceRootVolume` | 実行中インスタンスの**ルートEBSボリュームだけ**を新しいAMIで入れ替えます。ネットワークインターフェース・IP、非ルートEBS、インスタンスストアのデータ、セキュリティグループ、IAMロールをそのまま保持します。元のルートボリュームは成功後に自動削除され、失敗したインスタンスは終了対象となり新しいインスタンスに置き換えられます |

`ReplaceRootVolume`の要件と制限です。

- グループが**Mixed Instances Policy**を使い、**すべてのOverrideに`ImageId`**があり、AMIが**単一ルートボリューム**でなければなりません。
- すべてのインスタンスがグループの起動テンプレート設定と一致し、リフレッシュのdesired configurationに`ImageId` Overrides付きのMixed Instancesポリシーが必要です。
- 起動テンプレートのバージョンは`$Latest`・`$Default`ではなく**明示的なバージョン**である必要があります。
- グループにMixed Instancesポリシーにないインスタンスタイプがあると開始できず、進行中はdesired configurationにあるタイプしか付けられません。
- **Warm Poolがあるグループでは開始できず**、進行中のグループにWarm Poolを追加することもできません。
- ドキュメントの文言どおり**Root volume replacement doesn't support Elastic Load Balancing**で、**ELBが付いたグループには使えません**。マルチボリュームAMIも非対応です。
- アプリは元のインスタンスで動き続け、ルートボリュームを入れ替える時点で**再起動**されます（ドキュメントのフック例：「ルートボリュームが交換されインスタンスが再起動される前にアプリを正常終了する」）。無停止ではないので、保守ウィンドウやライフサイクルフックと一緒に設計します。

インスタンスの状態は`ReplacingRootVolume` → `ReplacingRootVolume:Wait`（終了フックがあれば） → `ReplacingRootVolume:Proceed` → `RootVolumeReplaced`です。入れ替え後に起動フックがあれば`Pending:Wait`で止まり、フック通知の`Action`フィールドは`ReplaceRootVolume`です。入れ替え後、Auto Scalingがヘルスチェックを行い、失敗したインスタンスは終了・置き換えします。

```mermaid
flowchart TB
  Q1{"ELB配下か?"}
  Q1 -- "はい" --> R["Rolling"]
  Q1 -- "いいえ" --> Q2{"OS・AMIだけか?"}
  Q2 -- "はい" --> Q3{"Warm Poolあり?"}
  Q3 -- "はい" --> R
  Q3 -- "いいえ" --> RRV["ReplaceRootVolume"]
  Q2 -- "いいえ · インスタンス交換" --> R
```

```json
{
  "AutoScalingGroupName": "web-asg",
  "Strategy": "ReplaceRootVolume",
  "DesiredConfiguration": {
    "MixedInstancesPolicy": {
      "LaunchTemplate": {
        "LaunchTemplateSpecification": { "LaunchTemplateId": "lt-0123456789abcdef0", "Version": "3" },
        "Overrides": [
          { "InstanceType": "m8g.xlarge", "ImageId": "ami-0123456789abcdef0" },
          { "InstanceType": "m7g.xlarge", "ImageId": "ami-0123456789abcdef1" }
        ]
      }
    }
  },
  "Preferences": { "InstanceWarmup": 60, "MinHealthyPercentage": 90, "AutoRollback": true }
}
```

```bash
aws autoscaling start-instance-refresh --cli-input-json file://rrv-refresh.json
```

### 2.6 リフレッシュのデフォルトとInstance Maintenance Policy

CLI・SDK基準のデフォルトです。コンソールと異なる値は併記しました。

| 設定 | デフォルト |
|---|---|
| `AutoRollback` | `false`（無効） |
| `BakeTime` | 0秒 |
| `Checkpoints`・`CheckpointDelay` | 無効、デフォルト遅延3600秒（1時間） |
| `InstanceWarmup` | グループのデフォルトインスタンスウォームアップ、なければヘルスチェック猶予期間 |
| `MaxHealthyPercentage` | Instance Maintenance Policyの値、なければ100（null） |
| `MinHealthyPercentage` | ポリシーの値、なければ90 |
| `SkipMatching` | CLI `false`（コンソールは有効） |
| `ScaleInProtectedInstances` | CLI `Wait`（コンソール `Ignore`） |
| `StandbyInstances` | CLI `Wait`（コンソール `Ignore`） |

`Wait`は1時間待ち、それでも解除されなければリフレッシュを失敗で終えます。Instance Maintenance Policyは`MinHealthyPercentage`（0〜100）と`MaxHealthyPercentage`（100〜200）を**両方**指定する必要があり、差は100を超えられません（両方-1で解除）。ポリシーがない場合のデフォルトは、ヘルスチェック失敗・Instance Refresh・最大インスタンス寿命が「終了してから起動」、リバランシングが「起動してから終了」です。**Spotの強制中断はポリシーの最小しきい値を無視**してそのまま終了するので、最小正常率100%でもSpotの回収は防げません。

### 2.7 Warm Pool — 長い起動時間を短縮する代わりにコストと制約

Warm Poolはグループの隣に事前初期化したインスタンスを置き、スケールアウト時に取り出す（ウォームスタート）機能です。取り出したインスタンスは希望容量に含まれます。

- **状態。** `Stopped`（デフォルト、ボリュームとElastic IPのみ課金）、`Running`、`Hibernated`（`HibernationOptions`が必要）。ルートはEBSである必要があり、インスタンスストアをルートにした場合は停止・休止できません。
- **サイズ。** デフォルトは`最大容量 − 希望容量`で、`MaxGroupPreparedCapacity`を指定するとその値 − 希望容量になります。`MinSize`のデフォルトは0。両方を同じ値にするとプールサイズが固定されます。希望容量が`MaxGroupPreparedCapacity`を超えるとプールは0です。
- **再利用。** `ReuseOnScaleIn=true`のときだけ、スケールインされたインスタンスがプールに戻ります（デフォルトは終了）。
- **フック。** プールに入れる時点でAuto Scalingはユーザーデータの完了を待たずに停止・休止するため、**起動ライフサイクルフック**で初期化が終わるまで待つ必要があります。フックがないと初期化前のインスタンスがサービスに入ることがあります。
- **Mixed Instancesでは。** プールにあるインスタンスタイプを先にウォームスタートし、失敗すればMixed Instancesポリシーの全タイプでコールドスタートします。
- **制限。** 重み付けのあるMixed InstancesグループはWarm Poolを使えません。**Spotインスタンスも非対応**（オンデマンドのみ）です。AZ容量不足やプール枯渇でコールドスタートが起き、プールで初期化に失敗したインスタンスは起動失敗とみなされ終了されます。ECSクラスターではエージェントが先に登録されることがあるためエージェント設定変数を別途入れます。Distribution Segmentsとも併用できず、Instance Maintenance Policyの正常率はグループとWarm Poolに**別々に**適用されます。

### 2.8 予約容量のターゲティング — reservations-then-balancedとDistribution Segments

Auto Scalingは`CapacityReservationSpecification`で予約を消費します。設定は`default`（起動テンプレート・開いた予約を使う）、`capacity-reservations-only`（予約がなければ起動失敗）、`capacity-reservations-first`（予約優先、なければオンデマンド）、`none`（予約を使わない）です。対象は個別のCR ID、**Capacity Reservation Resource Group ARN**、開いた予約（対象未指定）、起動テンプレートのいずれかで、**CR ID一つまたはグループARN一つしか**指定できません。

- **reservations-then-balanced（2026-06-30）。** `AvailabilityZoneDistribution.CapacityDistributionStrategy`で指定します。グループに紐づくCapacity Reservationを先に埋め、残る容量をAZに均等配分します。**ODCR・Capacity Blocks・Interruptible CR**に対応し、全商用リージョンで追加料金はありません。この戦略を使うにはCRグループARNかCR IDで対象を必ず指定します。スケールインでは予約外のインスタンスを先に減らし、それでも残れば予約インスタンスを**予約の最も多いAZから**減らします。AZ均等より予約活用を優先するため、GPU・HPC・MLのコストに敏感なワークロードに向くとドキュメントは述べています。
- **Distribution Segments（2026-08）。** `InstancesDistribution.DistributionSegments`に`TargetCapacityTypes`を優先順に並べます：`on-demand-capacity-reservation`、`capacity-block`、`interruptible-capacity-reservation`、`on-demand`。1グループにつき**セグメントは1つ**のみで、`on-demand`を入れるなら**最後**にし、外すと予約が尽きたとき起動が失敗します。Spotは対象外です。Capacity Reservation preferenceは`default`のみ、オンデマンドの割り当て戦略は`prioritized`のみ対応し、Warm Poolとは併用できません。スケールインは優先順位の**逆順**（オンデマンド → Interruptible → Capacity Block → ODCR）で終了します。

```json
"InstancesDistribution": {
  "DistributionSegments": [
    {
      "TargetCapacityTypes": [
        "on-demand-capacity-reservation",
        "capacity-block",
        "interruptible-capacity-reservation",
        "on-demand"
      ]
    }
  ]
}
```

## 3. Spot Instancesの運用 — プール、中断シグナル、課金、Capacity Rebalancing

### 3.1 Spotプールと価格

**Spot capacity poolはインスタンスタイプとAvailability Zoneが同じ未使用容量のまとまり**です。プールごとに価格が異なり、Spot価格は入札ではなく長期的な需給に応じてEC2が段階的に調整します。EC2は必要に応じて容量を回収し、オンデマンド比で**最大90%**の割引です。現在の価格は確認できますが、将来の中断率は保証されません。

Spotのベストプラクティス文書は柔軟性を強調します。

- **インスタンスタイプとAZの柔軟性。** 1ワークロードにインスタンスタイプを**最低10種以上**含め、すべてのAZを使うのがよい経験則です。垂直スケールが可能なら大きいサイズも、水平スケールしかできないなら旧世代も候補にします。
- **属性ベースのインスタンスタイプ選択。** vCPUやメモリなどの属性だけを決め、EC2 Auto Scalingに合うタイプを選ばせれば、新しいタイプも自動で候補になります。
- **Spot placement score。** リージョン・AZごとの成功率スコア（1〜10）を事前に照会できますが、その時点の推薦にすぎません。
- **不向きなワークロード。** 柔軟性がない、状態を持つ、耐障害性がない、ノード間の結合が強い処理には使いません。中断時にオンデマンドへフェイルオーバーする設計も推奨されません。オンデマンドの需要急増を招き、同じタイプ・AZのオンデマンドまで入手しにくくなる場合があるからです。

### 3.2 中断シグナルと動作

- **2分間の中断通知。** Spotインスタンスが停止・終了される2分前に、EventBridgeイベント（`detail-type`: `EC2 Spot Instance Interruption Warning`、`detail.instance-action`: `hibernate`・`stop`・`terminate`）とインスタンスメタデータ（`/latest/meta-data/spot/instance-action`）で知らせます。5秒ごとに確認することが推奨され、通知はベストエフォートで事前を保証しません。休止（hibernate）の動作では、通知は来ますが2分前の警告はなく休止処理が即座に始まります。
- **Rebalance Recommendation。** 中断リスクが高まったというシグナルで、2分通知より先に来ることも同時に来ることもあります。EventBridgeの`EC2 Instance Rebalance Recommendation`イベントとメタデータ`/latest/meta-data/events/recommendations/rebalance`（`noticeTime`）で見えます。2020-11-05以降に起動したSpotインスタンスが対象です。
- **中断動作の3種。** `terminate`（デフォルト）、`stop`（persistentリクエスト・起動グループなし、同じAZ・同じタイプの容量が戻ればEC2が自動再開、停止中は保存されたEBSの料金のみ）、`hibernate`（休止の前提条件が必要、`HibernationOptions.Configured=true`なら自動で`hibernate`）。
- **Auto Scaling。** Spotが終了するとAuto Scalingは希望容量を保とうと新しいSpotを要求し続けます。最大価格を指定しなければオンデマンド価格が上限として働きます。

```mermaid
sequenceDiagram
  participant Spot as EC2 Spot
  participant EB as EventBridge
  participant App as Instance
  participant ASG as Auto Scaling
  Spot->>ASG: Rebalance recommendation
  ASG->>ASG: Launch replacement first
  Spot->>EB: Interruption Warning
  EB->>App: Two-minute notice
  App->>App: Checkpoint and drain
  Spot->>App: Stop or terminate after 2 min
  ASG->>ASG: Replace if capacity drops
```

### 3.3 中断時の課金

| 状況 | 課金 |
|---|---|
| EC2が最初の1時間以内に中断（Windows・Linux、SUSEを除く） | **無料** |
| EC2が1時間経過後に中断（Windows・Linux） | 使用した秒単位 |
| 利用者が停止・終了 | 使用した秒単位（SUSEは最初の1時間全額など別規則） |
| 停止中のSpotインスタンス | 保存されたEBSボリュームのみ |
| Savings Plans | Spot利用には適用されない |

SUSEは規則が異なり、EC2が中断した場合、最初の1時間は無料、以降は使用した全体時間に課金され、中断された部分時間は課金されません。

### 3.4 中断シグナルをEventBridgeとメタデータで受ける

```bash
aws events put-rule --name spot-interruption-warning \
  --event-pattern '{"source":["aws.ec2"],"detail-type":["EC2 Spot Instance Interruption Warning"]}'
```

インスタンス内では同じ内容をメタデータで確認します。404ならまだ通知はありません。

```bash
TOKEN=$(curl -s -X PUT "http://169.254.169.254/latest/api/token" \
  -H "X-aws-ec2-metadata-token-ttl-seconds: 60")
curl -s -H "X-aws-ec2-metadata-token: $TOKEN" \
  http://169.254.169.254/latest/meta-data/spot/instance-action
```

Spot終了処理（Lambda・Systems Manager・コンテナのライフサイクルフック）は**2分以内に終える**必要があります。Capacity Rebalancingを使えば代替インスタンスがすでに起動中なので、通知時点では旧インスタンスのチェックポイントとドレインだけで済みます。

### 3.5 Capacity Rebalancing

Mixed Instances Policyで`CapacityRebalance=true`にすると、Auto ScalingはRebalance Recommendationを受けたSpotインスタンスを**先回りして置き換え**ます。

- 新しいSpotインスタンスがヘルスチェックを通過してから旧インスタンスを終了します。最大容量付近でも置き換えられるよう、**希望容量の最大10%まで最大サイズを超えられます**。
- 新インスタンスは旧インスタンスと**同じかより良い可用性**のときだけ起動します。リスクが高ければ待って可用性が良くなったときに起動します。
- 有効にしてもSpot中断率そのものは上がりませんが、先回りで置き換えるため置き換わるインスタンス数は増えることがあります。
- スケールイン保護されたインスタンスはリバランシングの置き換え対象外です（保護はSpot中断による終了を防げません）。
- 中東（UAE）リージョンを除く全商用リージョンで利用できます。`lowest-price`より`price-capacity-optimized`と併用したほうが代替インスタンスのリスクも低くなります。

## 4. キャパシティ予約 — ODCR、Capacity Blocks、Interruptible CR

### 4.1 On-Demand Capacity Reservation（ODCR）の基本

Capacity Reservationは特定のAZに望む期間だけ容量を確保する機能です。属性は**Availability Zone、インスタンスタイプ、プラットフォーム（OS）、テナンシー**の4つで、一致するインスタンスだけが予約内で動きます。

- **OpenとTargeted。** Openは属性が一致する新規・既存インスタンスが自動で予約内に入ります。Targetedは明示的にその予約を指定したインスタンスだけを受け付けます。将来日付の予約はTargetedしか作れず、有効化後にOpenへ変更できます。
- **課金。** 使っても使わなくても**同等のオンデマンド料金**が課金され、属性の一致するインスタンスが動いている場合はそのインスタンス料金だけを払います。秒単位課金で最低60秒です。例：20台の予約のうち15台を動かせば、15台分＋未使用5台分です。
- **割引。** Savings PlansとRegional RIの割引が予約にも適用されます（利用中のインスタンスに先に適用）。Zonal RIは対象外です。
- **Capacity Reservation Resource Group。** グループARNでまとめると、単一インスタンス起動では複数の予約タイプをまたげないので、EC2 FleetかAuto Scalingグループで起動します。

### 4.2 Interruptible Capacity Reservation（2025-11-24）

余っているODCRを別チーム・別アカウントに一時的に貸し、必要になったら回収する機能です。追加料金はありません。

- **作成（オーナー）。** 終了日時のない`active`状態のODCRに未使用容量が必要で、元の予約1つにつき**インタラプト割り当ては1つ**、一度に最大**1,000台**までです。作成すると割り当て分が元から新しいインタラプト予約に移り、両者の関連が保たれます。
- **回収。** オーナーが割り当てを減らすと、EC2はまず空きインスタンス、次に実行中のインスタンスを回収します。実行中の利用者インスタンスは**EventBridgeで2分間の通知**を受け、通知が終わると終了し、容量は元の予約に戻ってすぐ使えます。回収はインスタンスタイプや終了時間により数分かかることがあり、元の予約の`interruptibleCapacityAllocation`で`instance-count`・`target-instance-count`・`status`（`updating` → `active`）を確認します。
- **利用者。** インタラプト予約はデフォルトでTargetedなので、**起動時に明示的に指定**する必要があります。**Capacity Reservation Groupには追加できず**、オーナーが回収すると**オンデマンドやSpotへのフォールバックなしで終了**されます。そのため中断可能（チェックポイント可能）なワークロードにだけ使います。AWS RAMでアカウント・OU・組織に共有できます。
- **直接編集不可。** インタラプト予約は直接変更・キャンセルできず、元の予約の割り当てを通してだけ変更します。オーナーは表示・起動・タグ・共有・請求の割り当て程度しかできません。割り当てを0にするとデフォルトでは予約がキャンセルされ、`zero-size-preference retain`なら0台のまま残り、後で再び割り当てられます。

**請求の分かれ方。** 元の予約は`全体 − 割り当て`、インタラプト予約は`割り当て分`について別々の予約として請求されます。オーナーは割り当てのうち使われていない分を払い続け、利用者は実際に動かしたインスタンスについてオンデマンド料金を払います。60台のうち30台を4時間使う例なら、利用者は30 × 4 = 120インスタンス時間、オーナーは残りの未使用分を負担します。

**観測。** EventBridgeイベントが2種類あります。利用者インスタンスには2分前の`EC2 Capacity Reservation Instance Interruption Warning`（`instance-id`、`instance-action: terminate`、`instance-termination-time`、`azId`）、オーナーには回収完了時の`EC2 Interruptible Capacity Reservation Allocation Reclamation Completed`が届きます。CloudTrailには`InterruptibleCapacityReservationCreated`・`...AllocationUpdated`・`...Cancelled`・`CapacityReservationModified`・`InterruptibleCapacityReservationInstancesTerminated`が記録されます。

```bash
# オーナー：未使用の10台をインタラプト予約として貸し出す
aws ec2 create-interruptible-capacity-reservation-allocation \
  --capacity-reservation-id cr-1234567890abcdef0 --instance-count 10

# オーナー：80台に増やす（回収・追加割り当て）
aws ec2 update-interruptible-capacity-reservation-allocation \
  --capacity-reservation-id cr-1234567890abcdef0 --target-instance-count 80

# 利用者：通常のCapacity Reservationと同じように対象を指定
aws ec2 run-instances --image-id ami-0123456789abcdef0 --instance-type r7i.4xlarge \
  --capacity-reservation-specification '{"CapacityReservationPreference":"capacity-reservations-only","CapacityReservationTarget":{"CapacityReservationIds":["cr-0interruptible123"]}}'
```

### 4.3 Capacity Blocks for ML

GPU・アクセラレータ学習向けに開始時刻を最大**8週間先**まで予約するブロックです。期間は**1〜14日**、または**7日の倍数で最大182日**、1ブロック最大64台・複数ブロックで合計256台までです。検索ではインスタンスタイプ10種まで指定でき、APIは最大6件・コンソールは最大10件の提案を開始日の早い順に返します。**すべてのブロックは11:30 UTCに終わり**、料金は予約時に前払いで、予約後は変わりません。Auto ScalingではDistribution Segmentsの`capacity-block`で消費します。

### 4.4 どの予約を選ぶか

```mermaid
flowchart TB
  Q1{"中断されてよいか?"}
  Q1 -- "はい" --> Q2{"GPU学習の予約か?"}
  Q2 -- "はい" --> CB["Capacity Block"]
  Q2 -- "いいえ" --> Q3{"貸せるODCRがある?"}
  Q3 -- "はい" --> ICR["Interruptible CR"]
  Q3 -- "いいえ" --> SPOT["Spot<br/>price-capacity-optimized"]
  Q1 -- "いいえ" --> Q4{"容量保証が必要?"}
  Q4 -- "はい" --> ODCR["ODCR Targeted"]
  Q4 -- "いいえ" --> OD["On-Demand + Savings Plans"]
```

## 5. セキュリティ — IMDSv2のデフォルト・強制と安全な移行

### 5.1 IMDSv2の動作

IMDSv2はセッショントークン方式です。`PUT http://169.254.169.254/latest/api/token`に`X-aws-ec2-metadata-token-ttl-seconds`（1〜21,600秒、最大6時間）を付けてトークンを受け取り、すべての`GET`に`X-aws-ec2-metadata-token`を入れます。トークンがなければ、または期限切れなら`401 Unauthorized`です。トークンはインスタンスごとに異なり、ほかのインスタンスには使えません。`GET`・`HEAD`のみ許可され、`X-Forwarded-For`ヘッダーのある`PUT`は拒否されます。デフォルトのhop limitは1なので、コンテナでは2に上げます。IPv6デュアルスタックサブネットのNitroインスタンスは`fd00:ec2::254`でもアクセスできます。

### 5.2 デフォルト・強制・組織ポリシーの3層

| 手段 | やること |
|---|---|
| アカウント・リージョンのデフォルト（2024-03-25） | 新規インスタンスは`HttpTokens=required`・hop limit 2で始まります。**既存インスタンスは変わらず**、起動時に上書きできます。リージョンごとに設定 |
| アカウント・リージョンの強制（`HttpTokensEnforced=enabled`） | 優先順位評価の結果が`required`でなければ**起動が失敗**します。既存インスタンスのIMDSバージョンは変えませんが、IMDSv1が無効なインスタンスで再有効化するのは防ぎます |
| OrganizationsのDeclarative Policy | `ec2_attributes.instance_metadata_defaults`の`http_tokens`・`http_put_response_hop_limit`・`http_endpoint`・`instance_metadata_tags`・`http_tokens_enforced`をアカウント・リージョン全体に適用します。適用中はアカウントから直接変更できず、`ManagedBy`は`declarative-policy`になります |
| AMI属性（`imds-support=v2.0`） | そのAMIから起動するインスタンスをIMDSv2専用・hop limit 2で始めます |
| 起動テンプレート・起動オプション | 最優先です。ここで`optional`を指定すると強制設定と衝突して起動が失敗します |

優先順位は**インスタンス（起動テンプレート）→ アカウント → AMI**で、オプションごとに別々に評価されます。強制設定はその結果を最後に検査します。アカウントのデフォルトが`required`でも起動パラメータが`optional`ならそちらが勝ち、強制が有効なら失敗します。値がなければアカウントのデフォルトに従って成功します。

### 5.3 安全な移行手順

1. **現状把握。** IMDSv2を使っていないインスタンスとIMDSv1の呼び出し量を確認します。アカウントのデフォルトがすでに`required`なら、CloudWatch指標**`MetadataNoTokenRejected`**が拒否されたIMDSv1呼び出しをインスタンスごとに示します。
2. **デフォルトを有効化。** アカウント・リージョンのデフォルトを`required`にします。新規インスタンスからIMDSv2専用（hop 2）になり、既存はそのままです。
3. **既存インスタンスを移行。** 個別には`modify-instance-metadata-options --http-tokens required`、Auto Scalingは新しい起動テンプレートとInstance Refreshで入れ替えます。
4. **強制を有効化。** 拒否指標が0になったら`http_tokens_enforced=enabled`にします。組織単位ならDeclarative Policyで一括適用します。`ModifyInstanceMetadataDefaults`・`ModifyInstanceMetadataOptions`をIAMで禁止して戻せないようにします。

```bash
# アカウント・リージョンのデフォルトと強制
aws ec2 modify-instance-metadata-defaults --region ap-northeast-2 \
  --http-tokens required --http-tokens-enforced enabled
aws ec2 get-instance-metadata-defaults --region ap-northeast-2
```

```json
{
  "ec2_attributes": {
    "instance_metadata_defaults": {
      "http_tokens": { "@@assign": "required" },
      "http_put_response_hop_limit": { "@@assign": "2" },
      "http_endpoint": { "@@assign": "enabled" },
      "http_tokens_enforced": { "@@assign": "enabled" }
    }
  }
}
```

```bash
TOKEN=$(curl -X PUT "http://169.254.169.254/latest/api/token" \
  -H "X-aws-ec2-metadata-token-ttl-seconds: 21600")
curl -H "X-aws-ec2-metadata-token: $TOKEN" \
  http://169.254.169.254/latest/meta-data/instance-id
```

IAMでは`ec2:MetadataHttpTokens`・`ec2:MetadataHttpPutResponseHopLimit`・`ec2:MetadataHttpEndpoint`の条件キーで、起動テンプレートが`optional`を使うのを防げます（[IAMの最小権限・ポリシー評価・STS](/ja/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)参照）。

## 6. 実務コード — CLI・JSONの例と運用作業コマンド

### 6.1 Mixed Instances PolicyでAuto Scalingグループを作る

```json
{
  "AutoScalingGroupName": "web-asg",
  "MinSize": 3,
  "MaxSize": 30,
  "DesiredCapacity": 6,
  "VPCZoneIdentifier": "subnet-0aaa1111,subnet-0bbb2222,subnet-0ccc3333",
  "CapacityRebalance": true,
  "AvailabilityZoneDistribution": { "CapacityDistributionStrategy": "balanced-best-effort" },
  "MixedInstancesPolicy": {
    "InstancesDistribution": {
      "OnDemandBaseCapacity": 2,
      "OnDemandPercentageAboveBaseCapacity": 30,
      "OnDemandAllocationStrategy": "prioritized",
      "SpotAllocationStrategy": "price-capacity-optimized"
    },
    "LaunchTemplate": {
      "LaunchTemplateSpecification": { "LaunchTemplateName": "web-arm64", "Version": "5" },
      "Overrides": [
        { "InstanceType": "m8g.xlarge" },
        { "InstanceType": "m7g.xlarge" },
        { "InstanceType": "c8g.xlarge" },
        { "InstanceType": "r8g.xlarge" },
        { "InstanceType": "m9g.xlarge" },
        { "InstanceType": "c9g.xlarge" }
      ]
    }
  }
}
```

```bash
aws autoscaling create-auto-scaling-group --cli-input-json file://web-asg.json
```

### 6.2 Warm Poolとライフサイクルフック

```bash
aws autoscaling put-lifecycle-hook \
  --lifecycle-hook-name warm-init \
  --auto-scaling-group-name web-asg \
  --lifecycle-transition autoscaling:EC2_INSTANCE_LAUNCHING \
  --heartbeat-timeout 600 --default-result ABANDON

aws autoscaling put-warm-pool \
  --auto-scaling-group-name web-asg \
  --pool-state Stopped \
  --min-size 1 \
  --max-group-prepared-capacity 20 \
  --instance-reuse-policy ReuseOnScaleIn=true
```

Warm PoolはSpotと重み付けのないオンデマンドのMixed Instancesグループでのみ使えます。初期化スクリプトが終わったら`complete-lifecycle-action`でインスタンスをプールに入れます。

### 6.3 Instance Lifecycle Policyで終了フック失敗時に保持する

```json
{ "RetentionTriggers": { "TerminateHookAbandon": "retain" } }
```

```bash
aws autoscaling put-lifecycle-hook \
  --lifecycle-hook-name graceful-drain \
  --auto-scaling-group-name web-asg \
  --lifecycle-transition autoscaling:EC2_INSTANCE_TERMINATING \
  --heartbeat-timeout 300 --default-result ABANDON

aws autoscaling update-auto-scaling-group --auto-scaling-group-name web-asg \
  --instance-lifecycle-policy file://lifecycle-policy.json
```

`Retained`状態のインスタンスは希望容量に含まれないためAuto Scalingが代替を先に起動し、インスタンス・ボリュームの料金はかかり続けます。Instance Refreshや最大インスタンス寿命の計算からも外れます。対応が終わったら`terminate-instance-in-auto-scaling-group`で終了しますが、このとき終了フックが**再び**呼ばれるので`CONTINUE`で完了させないと実際には終了しません。

### 6.4 Instance Refreshの運用作業

```bash
# 進行状況
aws autoscaling describe-instance-refreshes --auto-scaling-group-name web-asg \
  --query 'InstanceRefreshes[0].[Status,PercentageComplete]' --output text

# 通常のキャンセルは進行中の起動・終了を待つ
aws autoscaling cancel-instance-refresh --auto-scaling-group-name web-asg

# 緊急のロールフォワード：待たずに即キャンセル（進行中の処理はバックグラウンドで継続）
aws autoscaling cancel-instance-refresh --auto-scaling-group-name web-asg \
  --no-wait-for-transitioning-instances

# キャンセルはロールバックしない。戻すにはロールバックAPI
aws autoscaling rollback-instance-refresh --auto-scaling-group-name web-asg

# 予約優先分散の例
aws autoscaling update-auto-scaling-group --auto-scaling-group-name web-asg \
  --availability-zone-distribution '{"CapacityDistributionStrategy":"reservations-then-balanced"}' \
  --capacity-reservation-specification '{"CapacityReservationPreference":"capacity-reservations-first","CapacityReservationTarget":{"CapacityReservationResourceGroupArns":["arn:aws:resource-groups:ap-northeast-2:123456789012:group/cr-web"]}}'
```

## 7. モニタリング・トラブルシューティング・チェックリスト

### 7.1 指標と確認コマンド

| 対象 | 指標・コマンド |
|---|---|
| グループ状態 | `GroupDesiredCapacity`・`GroupInServiceInstances`・`GroupPendingInstances`・`GroupTerminatingInstances`、`describe-scaling-activities` |
| リフレッシュ | `describe-instance-refreshes`の`Status`・`PercentageComplete`、Instance RefreshのEventBridgeイベント |
| Spot | `EC2 Spot Instance Interruption Warning`・`EC2 Instance Rebalance Recommendation`イベント、メタデータ`spot/instance-action`、`get-spot-placement-scores` |
| 予約 | `describe-capacity-reservations`の`interruptibleCapacityAllocation`、回収完了イベント、CloudTrail |
| IMDS | `MetadataNoTokenRejected`（拒否されたIMDSv1呼び出し）、`describe-instances`の`MetadataOptions` |
| インスタンスストア | 1秒統計`nvme amzn stats`、CloudWatchのカスタム指標 |

### 7.2 症状別トラブルシューティング

| 症状 | 原因と対処 |
|---|---|
| ソウルで`r9g`・`t9g`の起動が失敗 | 2026-12-29価格表・リージョン一覧では未提供。M9g・C9gで代替するか別リージョンへ。`describe-instance-type-offerings`で確認 |
| Gravitonで`Exec format error` | x86バイナリ。arm64ビルド・マルチアーキのコンテナイメージ、Java・Go・Rustのクロスコンパイルを確認 |
| M9gにしたのに費用だけ増えた | 単価が+9%なのでスループットの利得が9%を超える必要がある。代表ワークロードで測定 |
| Warm Poolの作成が拒否される | Mixed InstancesでSpot・重み付け・Distribution Segmentsを使っている。オンデマンドのみ・重み付けなしに |
| Warm Poolのインスタンスが初期化前にサービスに入る | 起動ライフサイクルフックがない。ユーザーデータ完了前に停止・休止される |
| `ReplaceRootVolume`リフレッシュが開始できない | Warm Poolあり、`$Latest`・`$Default`バージョン、`ImageId`のないOverride、マルチボリュームAMI、ELB接続のいずれか |
| ルートボリューム交換後にサービスが切れる | 交換時にインスタンスが再起動する。保守ウィンドウと終了フックで正常終了・再起動時間を確保 |
| `cancel-instance-refresh`が`Cancelling`のまま | デフォルトは進行中の起動・終了待ち。`--no-wait-for-transitioning-instances`で即時`Cancelled` |
| キャンセルしたのに旧構成が残る | キャンセルはロールバックしない。`rollback-instance-refresh`かAutoRollback・CloudWatchアラームを使う |
| Spot中断率が急に上がった | `lowest-price`・プール不足・`SpotMaxPrice`指定。`price-capacity-optimized`、10種以上のタイプと全AZ、最大価格の解除 |
| Spot終了後に代替が起動しない | 希望容量に見合うプール不足。属性ベース選択で範囲を広げ、Capacity RebalancingとRebalance Recommendationの対応を確認 |
| 終了フックのタイムアウト後にインスタンスが消えた | Instance Lifecycle Policy未設定。`TerminateHookAbandon: retain`＋終了フックの`default-result ABANDON` |
| 保持されたインスタンスの料金が続く | `Retained`インスタンスは希望容量外で通常のEC2料金。対応後に手動で終了 |
| Interruptible CRの利用インスタンスが突然死んだ | オーナーの回収でフォールバックなく終了。2分通知に合わせてチェックポイント・ドレイン |
| ODCRの費用が使用量に関係なく大きい | 未使用の予約もオンデマンド料金。Open予約が別のインスタンスを吸収していないか確認し、Targeted化・解除 |
| IMDSv1呼び出しが401 | IMDSv2が`required`。コードをトークン方式に、コンテナはhop limit 2 |
| IMDSv2強制後にインスタンス起動が失敗 | 起動テンプレート・AMIが`optional`。`HttpTokens=required`に修正するか強制を一時解除 |
| 保持インスタンスを終了したのにまたフックに掛かる | `TerminateInstanceInAutoScalingGroup`が終了フックを再呼び出し。`CONTINUE`で完了させる |

### 7.3 実務チェックリスト12項目

1. Graviton5へ移る準備はできているか。ソウルの提供ファミリー（M9g・M9gd・C9g・C9gd）、R9g・T9gが未提供であること、単価+9%・損益分岐+9%のスループット、arm64ビルド・イメージを確認したか。
2. 損益分岐とリージョンのプレミアムを実単価で計算したか。ソウルのGravitonはバージニア比約23%高く、Intel M8iよりM8gが約15%安い。
3. Mixed Instancesポリシーにインスタンスタイプ10種以上・全AZを入れたか。できれば`InstanceRequirements`の属性ベースで新タイプを自動で含めたか。
4. `OnDemandBaseCapacity`・`OnDemandPercentageAboveBaseCapacity`が定常トラフィックとSavings Plansの約定カバーに合っているか。
5. `SpotAllocationStrategy`が`price-capacity-optimized`か。`SpotMaxPrice`を外したか。`CapacityRebalance`を有効にしたか。
6. Spot中断対応が2分以内に終わるか。EventBridge通知・メタデータ`spot/instance-action`・チェックポイント・ドレイン・終了フックのタイムアウトを確認したか。
7. 約定は定常ベースにだけ使っているか。Compute SP（最大66%）・EC2 Instance SP（最大72%）・RIの適用順、Spot非対象、ODCRへの割引適用を理解したか。
8. Warm Poolは本当に必要か（長い起動）。Spot・重み付け・Distribution Segmentsと併用できない制約、ライフサイクルフック、停止状態の課金を確認したか。
9. Instance RefreshにAutoRollback・CloudWatchアラーム・BakeTime・チェックポイントを付けたか。`MinHealthyPercentage` 100（無停止）とInstance Maintenance Policyを理解したか。
10. `ReplaceRootVolume`はELBなし・Mixed Instances・`ImageId` Override・明示的なテンプレートバージョン・Warm Poolなしの条件を満たすときだけ使うか。再起動時間を保守ウィンドウに入れたか。
11. キャパシティ予約はTargetedとOpenを区別して使い、`reservations-then-balanced`・Distribution Segmentsの優先順位を確認したか。Interruptible CRはフォールバックがない前提で中断可能な処理にだけ使うか。
12. IMDSv2はデフォルト → `MetadataNoTokenRejected`確認 → 強制の順で進めたか。OrganizationsのDeclarative Policy、コンテナのhop limit 2、`ModifyInstanceMetadataDefaults`のIAM禁止、既存インスタンスは別途移行が必要なことを確認したか。

### 7.4 まとめ

EC2の設計は結局**「同じ仕事をいくらで、どれだけ長く耐えさせられるか」**に収束します。Graviton5は時間単価が9%高いので、スループットの利得が9%を超えるワークロードにだけ使い、それ以外はGraviton4にします。ソウルでR9g・T9gが必要ならリージョンから見直します。Spotは`price-capacity-optimized`とCapacity Rebalancing、2分以内に終わる中断処理で使い、長い起動には条件が合うほうだけを選びます。Warm Poolはオンデマンド専用、`ReplaceRootVolume`はELBなしです。容量保証が必要ならODCRと`reservations-then-balanced`、余る予約はInterruptible CRで融通し、IMDSv2はアカウントのデフォルト・強制・組織ポリシーで固めます。

関連記事として、グループ前段のロードバランサーは[ALB・NLB・ELBのルーティング・TLS・mTLS](/ja/posts/aws-alb-nlb-elb-routing-tls-mtls-design/)、インスタンスに付くストレージとスナップショットのコストは[EBS・EFSのgp3・io2とスナップショット](/ja/posts/aws-ebs-efs-gp3-io2-snapshots-cost-design/)、コンテナへの移行は[ECS Fargateのアーキテクチャ・デプロイ・スケーリング](/ja/posts/aws-ecs-fargate-architecture-deployment-scaling-design/)、Kubernetesノードは[EKS Auto Mode・Pod Identity・Access Entries](/ja/posts/aws-eks-auto-mode-pod-identity-access-entries-design/)、指標とアラームは[CloudWatch Logs・Metrics・Alarms](/ja/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/)、最小権限は[IAMの最小権限・ポリシー評価・STS](/ja/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)、ネットワーク経路は[VPC・NATゲートウェイ・PrivateLink](/ja/posts/aws-vpc-nat-gateway-privatelink-networking-design/)、サーバーレスは[Lambdaのコールドスタート・同時実行・RDS Proxy](/ja/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)を参照してください。
