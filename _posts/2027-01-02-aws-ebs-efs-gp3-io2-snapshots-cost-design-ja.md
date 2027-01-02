---
layout: post
title: "AWS EBS・EFS実務設計：gp3・io2、Adaptive Volumes（gp3a・io2a）、TRIM、EFS Archiveまで"
summary: "gp3・io2の拡張、Adaptive Volumes（gp3a・io2a）、TRIM、Multi-AZ、ソウルとバージニアのEBS・EFS料金、EFS Archive・Elastic Throughputを公式ドキュメントで整理します。"
image: /img/og/aws-ebs-efs-gp3-io2-snapshots-cost-design-ja.png
image_alt: "AWS EBS・EFS実務設計：gp3・io2、Adaptive Volumes（gp3a・io2a）、TRIM、EFS Archiveまで"
category: 開発
lang: ja
ref: aws-ebs-efs-gp3-io2-snapshots-cost-design
permalink: /ja/posts/aws-ebs-efs-gp3-io2-snapshots-cost-design/
---

<dl class="facts">
  <div><dt>gp3最大容量</dt><dd>64<small>TiB</small></dd></div>
  <div><dt>gp3最大IOPS</dt><dd class="long">80,000</dd></div>
  <div><dt>TRIMブロック</dt><dd>512<small>KiB</small></dd></div>
  <div><dt>ソウル gp3 単価</dt><dd class="long">$0.0912</dd></div>
</dl>

EBSのコストが漏れる場所は、たいてい性能ではなく **プロビジョニングしたサイズとスナップショット** です。1 TiBで確保して300 GiBしか使っていないボリューム、削除したデータまでそのまま含むスナップショット、30日後にIAへ降りないEFSのファイル——どれも毎月そのまま請求されます。逆に性能を誤ると障害になり、最適化のためにボリュームを移しているうちに未明の復旧時間を失うこともあります。

2025年から2026年にかけて、Amazon EBSとEFSはかなり変わりました。EBSには **gp3の上限拡大**（2025-09-26、64 TiB・80,000 IOPS・2,000 MiB/s）、**io2 Block Expressの全面適用**、**Elastic Volumesの24時間4回**、**Volume Clones**、**Recycle Binのボリューム対応** が入り、2026-11-30には **Adaptive Volumes（gp3a・io2a）**、**全ボリュームタイプのTRIM対応**、**Multi-AZ volumes** が同じ日に登場しました。EFSは **アクセスポイント10,000個**（2025-02-10）、**ソウルを含む11リージョンでのElastic Throughput 60 GiB/s読み取り**（2025-05-02）、そして **2026年12月からの新規ファイルシステム自動暗号化** が加わりました。

本記事は2026年12月末〜2027年1月初旬の公式ドキュメント（`docs.aws.amazon.com/ebs/`、`efs/`、Amazon EC2 API Reference、What's New）とAWS Price Listファイル（`AmazonEC2` us-east-1・ap-northeast-2 は2026-12-01有効、`AmazonEFS` は2026-12-10発行）を確認し、実務設計の順に整理します。ドル金額はソウル（`ap-northeast-2`）とバージニア（`us-east-1`）のオンデマンド、30日=720時間基準で、GiB・MiB・GiB/s は表記どおり1024進法です。

1. EBS vs EFS vs S3 — 何をどこに置くか
2. EBSボリュームタイプと2025〜2026年の更新 — gp3・io2・Adaptive Volumes・TRIM
3. 無停止運用 — Elastic Volumes、Multi-AZ、Volume Clones、Recycle Bin
4. 料金 — ソウル・バージニアの実際の単価と計算例
5. スナップショット・初期化・Multi-Attach — FSR、Provisioned Rate、DLM
6. EFS実務設計 — ストレージクラス、Lifecycle、スループットモード、マウント
7. 実務コード・モニタリング・トラブルシューティング・チェックリスト12項目

## 1. EBS vs EFS vs S3 — 何をどこに置くか

### 1.1 3つのストレージを一目で

| 項目 | EBS・EFS・S3 |
|---|---|
| アクセス方式 | EBSはEC2に付ける **ブロックデバイス**（NVMe、ファイルシステムは自分で）、EFSは **NFSv4.1共有ファイル**（POSIX権限・ロック）、S3は **オブジェクト**（HTTP API、ディレクトリなし） |
| 範囲 | EBSは1つのAZ（2026-11-30からMulti-AZで2 AZを選択可）、EFS Regionalは複数AZ、S3はリージョン内の3 AZ以上に自動複製 |
| 同時接続 | EBSはインスタンス1台（io1・io2・io2aはMulti-Attachで同一AZ最大16台）、EFSは数千クライアント、S3は事実上無制限 |
| 容量 | EBSはElastic Volumesで拡張、EFSはペタバイトまで自動増減、S3は事実上無制限 |
| 耐久性 | EBS gp3・gp3a 99.8〜99.9%、io2・io2a 99.999%、Multi-AZ gp3 99.9999%・io2 99.99999999%、EFS・S3 11ナイン |
| 遅延 | EBS gp3 一桁ms、io2・io2a 16 KiB I/Oで平均500μs未満、EFS Standard 約1ms（読み）・2.7ms（書き）、IA・Archive 数十ms、S3 数十ms |
| 料金の軸 | EBSはプロビジョニングGiB（Adaptiveは実使用量）＋IOPS・スループット＋スナップショット、EFSは保存GB＋転送GB＋IA・Archiveアクセス、S3は保存GB＋リクエスト＋転送 |
| 典型的な用途 | EBSはデータベース・ブートボリューム・コンテナPVC、EFSは複数インスタンスが共有するアップロードファイル・MLデータセット・ホームディレクトリ、S3は静的ファイル・バックアップ・レイクハウス・画像 |

本質的な差は **同時に書ける主体の数** と **データが住むAZの数** です。1台のインスタンスが所有するファイルシステムと低遅延が必要ならブロック（EBS）、複数インスタンスが同じディレクトリツリーを見るならPOSIX共有ファイル（EFS）、パスではなくキーで読み書きするならオブジェクト（S3）です。

### 1.2 選択フロー

```mermaid
flowchart TB
  Q1{"共有ファイルが必要?"}
  Q1 -- "はい" --> Q2{"オブジェクトで十分?"}
  Q2 -- "はい" --> S3["S3 + ライフサイクル"]
  Q2 -- "いいえ" --> EFS["EFS Regional + Elastic"]
  Q1 -- "いいえ" --> Q3{"ブロックデバイス?"}
  Q3 -- "はい" --> Q4{"低遅延・高IOPS?"}
  Q4 -- "はい" --> IO2["io2a・io2"]
  Q4 -- "いいえ" --> Q5{"未使用250GiB超?"}
  Q5 -- "はい" --> GP3A["gp3a"]
  Q5 -- "いいえ" --> GP3["gp3"]
  Q3 -- "いいえ" --> S3B["S3 または EFS"]
```

### 1.3 AZの境界がコストと可用性を分ける

- **EBSは1つのAZに閉じます。** ボリュームは1 AZにあり、別のAZへ移すにはスナップショット（リージョン保存）かVolume Clone（同一AZのみ）を使います。2026-11-30のMulti-AZ volumesは同一リージョンの2 AZに同期複製し `FailoverVolumes` APIで切り替えますが、gp3・io2のみ対応で価格は2倍です。
- **EFS Regionalは複数AZに複製** し、AZごとにマウントターゲットを1つ置きます。One Zoneは単一AZのみでAZ喪失時にデータを失う可能性があり、ソウルでは `apne2-az1`・`apne2-az2`・`apne2-az3` でしか作れません。
- **S3はリージョン単位** でAZ障害を自動的に吸収します。リージョン間レプリケーション（CRR）を設定すればリージョン障害にも備えられます。

## 2. EBSボリュームタイプと2025〜2026年の更新

### 2.1 ボリュームタイプを一目で

| ボリューム | スペックと用途 |
|---|---|
| `gp3` | 1 GiB〜64 TiB、3,000 IOPS・125 MiB/s込み、最大80,000 IOPS（500 IOPS/GiB、160 GiB以上）・2,000 MiB/s（8,000 IOPS以上・16 GiB以上）、一桁ms、99.8〜99.9%、ブート可 |
| `gp3a` | gp3と同じ性能・耐久性、**実使用量課金**、無料の基本性能なし（最小1,000 IOPS・125 MiB/sをプロビジョニング）、TRIM既定オン、Multi-AZ不可 |
| `io2` | Block Express、4 GiB〜64 TiB、最大256,000 IOPS（1,000:1、256 GiB以上）・4,000 MiB/s（0.256 MiB/s per IOPS、16,000 IOPS以上）、16 KiB I/O平均500μs未満、99.999%、Multi-Attach |
| `io2a` | io2と同じアーキテクチャ・性能・耐久性、実使用量課金、最小100 IOPS、TRIM既定オン、Multi-Attach、Multi-AZ不可 |
| `io1` | 前世代のプロビジョンドIOPS（最大64,000 IOPS・1,000 MiB/s、16 TiB）。io2へ無停止移行を推奨 |
| `gp2` | 3 IOPS/GiB、最大16,000 IOPS、バーストクレジット、gp3よりGiBあたり20%高い |
| `st1`・`sc1` | HDD、125 GiB〜16 TiB、最大500・250 IOPSと500・250 MiB/s、ブート不可、順次大容量 |
| `standard` | マグネティック前世代、1 GiB〜1 TiB |

### 2.2 2025〜2026年の変更タイムライン

| 日付 | 変更と実務上の意味 |
|---|---|
| 2025-02-10 EFS | ファイルシステムあたりのアクセスポイント 1,000 → **10,000**（増加申請も可能） |
| 2025-04-30 EBS | 新規・既存すべての `io2` ボリュームがBlock Expressへ。256,000 IOPS・4,000 MiB/s・64 TiB |
| 2025-05-02 EFS | Elastic Throughputの最大読み取り 20 → **60 GiB/s**（ソウル、ムンバイ、シドニー、ロンドン）。書きは5 GiB/s |
| 2025-05-06 EBS | **Provisioned Rate for Volume Initialization** GA。100〜300 MiB/sでスナップショット復元速度を指定 |
| 2025-07-16 EBS | ボリューム初期化状態の可視化。`describe-volume-status` で進捗・完了予定時間 |
| 2025-07-22 EBS | io2 Block Expressが中国を除く全商用・GovCloudリージョンへ拡大 |
| 2025-09-26 EBS | **gp3の上限拡大**：16 → 64 TiB、16,000 → 80,000 IOPS、1,000 → 2,000 MiB/s |
| 2025-10-14 EBS | **Volume Clones** GA。同一AZで即時の時点コピー、EBS CSIドライバー対応 |
| 2025-11-20 EBS | **Recycle BinがEBSボリューム対応**。削除したボリュームを1〜7日保持して即復元 |
| 2026-01-15 EBS | **Elastic Volumesが24時間内に最大4回**。前の変更完了後すぐに次を実行可能 |
| 2026-11-30 EBS | **Adaptive Volumes（gp3a・io2a）**、**全ボリュームタイプのTRIM**、**Multi-AZ volumes** が同時発表 |
| 2026-12-14 EFS | 新規ファイルシステムの **自動暗号化**。`Encrypted=false` でも暗号化して作成 |

### 2.3 gp3の大幅拡大とio2 Block Express

**gp3（2025-09-26）。** 最大サイズは16 TiBから64 TiBへ4倍、IOPSは16,000から80,000へ5倍、スループットは1,000から2,000 MiB/sへ2倍になりました。上限は互いに連動しています。

- IOPSの上限は **GiBあたり500 IOPS** です。80,000 IOPSを出すには160 GiB以上が必要です（500 × 160 = 80,000）。
- スループットの上限は **プロビジョニングIOPSあたり0.25 MiB/s** です。2,000 MiB/sには8,000 IOPS以上と16 GiB以上が必要です。
- 基本の3,000 IOPS・125 MiB/sはストレージ価格に含まれ、超過分だけIOPS・スループット課金です。
- Outpostsのgp3だけは例外で、16 TiB・16,000 IOPS・1,000 MiB/sの上限のままです。
- 実務上の効果は、複数ボリュームをRAIDで束ねにくいコンテナ環境で、64 TiBのio2 1台と同じ容量のテストボリュームをgp3 1台で作れるようになったことです。

**io2 Block Express。** 2025-04-30から既存のio2ボリュームもすべてBlock Expressアーキテクチャへ移り、2025-07-22に全商用・GovCloudリージョンに拡大しました。SRD（Scalable Reliable Datagram）でNitroインスタンスと通信し、4 GiB〜64 TiB、最大256,000 IOPS（1,000 IOPS/GiB、256 GiB以上）、最大4,000 MiB/s（0.256 MiB/s per IOPS、16,000 IOPS以上）です。設計値は **16 KiB I/Oの平均遅延500μs未満**、耐久性99.999%（AFR 0.001%以下）で、800μsを超える外れ値I/Oはgp3より10倍以上少なくなります。io1は `ModifyVolume` で無停止移行でき、同じストレージ価格でIOPS・スループットは最大4倍です。

### 2.4 Adaptive Volumes — gp3a・io2a、プロビジョニングではなく使った分だけ

2026-11-30に登場した **Amazon EBS Adaptive Volumes** は課金の基準を変えます。ボリュームサイズは今までどおり指定しますが（OS・ファイルシステムが見る最大容量）、請求は **実際に保存されているデータ量** が基準です。実使用量はCloudWatch指標 **`VolumeConsumedBytes`** で見られ、削除してOSがTRIMして回収すればその分だけ請求が減ります。

- **単価構造。** 実使用量の単価はgp3・io2と同じGiB単価から始まり、実使用量が **500 GiBを超えると自動的に低い単価** が適用されます。ソウルではgp3a $0.0912 → 500 GiB超過分 $0.0684、io2a $0.1278 → 超過分 $0.1026です。AWSの発表はgp3比最大50%、io2比最大25%の削減、500 GiB超過単価は最大28%低いとしています（リージョンにより異なり、ソウルの超過単価はそれぞれ約25%、約20%の下げ）。
- **gp3aには基本性能がありません。** gp3の無料3,000 IOPS・125 MiB/sがなくなり、最小 **1,000 IOPS・125 MiB/s** から別料金です。io2aは最小100 IOPSで、io2と同じBlock Expressの性能・耐久性（99.999%、500μs未満）です。
- **TRIMが既定でオン** になり、実使用量課金ではTRIMがそのまま請求額を下げます。
- **提供範囲・制約。** AWSの発表は「大部分のリージョン」ですが、ユーザーガイドは **すべての商用リージョンとGovCloud**（UAE・バーレーン・欧州ソブリッククラウド（ドイツ）・中国を除く）と記載しています。Outposts・Local Zones・Wavelengthでは未対応で、**Multi-AZ構成も不可** です。プロビジョニング容量はリージョンクォータを消費します（ソウル：gp3a 50 TiB、io2a 20 TiB、増加申請可）。
- **移行。** Elastic Volumesで `gp3 → gp3a`、`io2 → io2a` を無停止で移行します。移行したボリュームは `TrimOnAttach` が自動でオンになりますが、TRIMは一度detach/reattachしてから有効になります。
- **予測可能性。** Adaptive Volumesではボリューム初期化、Elastic Volumes変更、スナップショット作成といったデータサービス操作の時間が、移動するデータ量に比例して予測しやすくなったとされます。io2aのほうがgp3aより高速です。

公式の選択ガイドは単純です。

| 条件 | 選択 |
|---|---|
| プロビジョニング250 GiB未満（ブートボリュームなど） | `gp3` |
| プロビジョニング1.5 TiB超 | `gp3a` |
| 未使用容量が通常250 GiB超 | `gp3a` |
| それ以外 | `gp3` |
| Provisioned IOPSワークロード | `io2` ではなく `io2a` |

```mermaid
flowchart TB
  A["ボリューム種別の確認"] --> B{"低遅延・高IOPS?"}
  B -- "はい" --> C["io2a・io2"]
  B -- "いいえ" --> D{"1.5TiB超?"}
  D -- "はい" --> E["gp3a"]
  D -- "いいえ" --> F{"未使用250GiB超?"}
  F -- "はい" --> E
  F -- "いいえ" --> G["gp3"]
  C --> H["Elastic Volumesで無停止移行"]
  E --> H
  G --> H
```

「未使用250 GiB」の基準は計算から出ます。gp3aは基本性能がないため、3,000 IOPS・125 MiB/sを別に買うとソウルで月額 $17.10 + $5.70 = $22.80です。これはgp3ストレージ約250 GiB（$0.0912 × 250 = $22.80）と同じなので、使っていない容量が250 GiBを超えて初めてgp3aが得になります。プロビジョニングが1.5 TiBを超えると、500 GiB超過単価のおかげで満杯にしてもgp3aが安くなります（1,500 GiB満杯：gp3aは $45.60 + 1,000 × $0.0684 = $68.40 + $22.80 = $136.80 でgp3の $136.80 と同じ、それ以上でgp3aが有利）。

### 2.5 TRIM — 削除したブロックをスナップショットと請求から外す

2026-11-30から、EBSは **すべてのボリュームタイプ** でTRIMに対応します。OSがファイルを削除してNVMeのdeallocate（TRIM）を送ると、EBSはその後に取るスナップショットからそのブロックを外し、Adaptive Volumesでは実使用量も減らします。既存のスナップショットは変わりません。

- 既定は **gp3a・io2aのみオン**、`gp2`・`gp3`・`io1`・`io2`・`st1`・`sc1`・`standard` はオフです。ボリューム属性 `TrimOnAttach` で作成・変更時に切り替え、実際の接続に反映された値は読み取り専用の `TrimState` で確認します。接続済みのボリュームは `ModifyVolume` で属性を変えたうえで **detach/reattach** が必要です。
- 処理単位は **512 KiB** です。境界に合わないTRIMは部分ブロックを変更ありとみなし、次のスナップショットに含めます。
- **Nitroインスタンスに付いたボリュームのみ** 対応します。Local Zones・Wavelength・Outposts、中東（UAE・バーレーン）、欧州ソブリッククラウド（ドイツ）、中国リージョン、**Multi-AZボリューム**、`trn2`・`trn2u`・`p6e-gb300` は未対応です。
- TRIMは書き込みと同じように **プロビジョニングIOPS・スループットを消費** します。公式ドキュメントは、`discard` マウントオプションで削除のたびに送る連続TRIMより、`fstrim.timer` のような **定期TRIM** を低負荷時間帯・定期スナップショットの直前に実行することを勧めています。
- 効果が大きいのはページをコンパクトしたり一時テーブルをdropするデータベースです。逆にファイル領域を先に確保する（preallocate）データベースは、行を消しても領域を返さないので効果がありません。
- 確認は3通りです：新しいスナップショットのサイズ、`VolumeConsumedBytes` の下落、EBS詳細性能統計の `trim_ops`。

## 3. 無停止運用 — Elastic Volumes・Multi-AZ・Volume Clones・Recycle Bin

### 3.1 Elastic Volumes — ローリング24時間で4回

2026-01-15から、ボリュームは **ローリング24時間以内に最大4回** 変更でき、前の変更が `completed` になればすぐ次を開始できます（従来の6時間クールダウンはなくなりました）。条件はボリュームが `in-use` または `available` で、以前の変更がすべて完了していることです。上限を超えると `VolumeModificationRateExceeded` と次の可能時刻がエラーに示されます。

- サイズ拡大は `optimizing` になった時点（通常数秒）で反映され、性能は変更が `completed` になって初めてフルに出ます。1 TiBボリュームは最大6時間かかることがあり、初期化が終わっていないボリュームはさらに長くなります。
- 料金は変更を開始した時点から新しい構成で課金され、開始した変更は取り消せません。
- 実務の原則は「一度に目標スペックへ」です。少しずつ何回も上げると4回の上限を早く使い切ります。夜間バッチと昼のピークのように繰り返すパターンなら、バッチ前に上げて終わったら下げるスケジュールが可能になりました（AWSブログの例では月約30%削減）。

### 3.2 Multi-AZ volumes — 同一リージョンの2 AZに同期複製

2026-11-30のMulti-AZ volumesは1つのボリュームIDで、アクティブAZとスタンバイAZの2か所に **同期複製** します。書き込みは両方のレプリカに保存されてからアプリに確認されるので **RPO 0** です。スタンバイAZにインスタンスを事前にアタッチできますが、フェイルオーバー前は読み書きもマウントもできません。

- **フェイルオーバー。** `FailoverVolumes` API 1回でスタンバイをアクティブに昇格します。99%のケースで10秒未満に完了するよう設計され、自動フェイルオーバーはありません。
- **耐久性。** gp3 Multi-AZ 99.9999%（6ナイン）、io2 Multi-AZ 99.99999999%（10ナイン）です。
- **対応範囲。** gp3・io2のみ、ブート・データボリュームとも可、インスタンスあたり最大64個。Multi-AZは **作成時のみ** 指定でき、`ModifyVolume` で単一AZボリュームを変換できません（スナップショットから新規作成）。スナップショットとAMIはMulti-AZ構成を引き継ぎません。
- **非対応。** Multi-Attach、Fast Snapshot Restore、Volume Clone、Spot Instances、Auto Scalingグループ、ルートボリューム交換、ボリュームコピー（Copy volume）、EC2マネージドインスタンス、NVMe予約、TRIM。米国西部（カリフォルニア）、バーレーン、UAE、GovCloud、中国リージョンにはありません。
- **遅延・価格。** 読み取り遅延は単一AZと同程度ですが、書き込みはAZ間の往復が加わります。価格はgp3・io2ともストレージ・IOPS・スループットが2倍です（ソウル gp3 $0.1824/GiB、IOPS $0.0114、スループット $0.0912）。
- **権限。** `ec2:MultiAzConfigurationType` 条件キー（`multi-az-1`）で作成・アタッチ・変更・スナップショット・フェイルオーバーを制御し、`ec2:AvailabilityZone`・`ec2:AvailabilityZoneId` にはアクティブとスタンバイの両AZが入ります。AZ単位で権限を絞っているポリシーは見直しが必要です。

### 3.3 Volume Clones — 同一AZで即時の時点コピー

2025-10-14のVolume Clonesは、同一AZのボリュームを **API 1回** で即座に複製します。コピーは数秒でアタッチして使え、データはバックグラウンドで複製されます。

- **条件。** 同一アカウント・同一AZ、**暗号化されたソースのみ**、コピーはソース以上のサイズ。タイプ・サイズ・IOPS・スループットは変更可能。すべてのボリュームタイプに対応し、EBS CSIドライバーでEKSのPVC複製にも使えます。
- **一貫性。** スナップショットと同じ **crash-consistent** なコピーです。アプリケーション一貫性が必要ならI/Oを止めます（PostgreSQL `pg_start_backup()`、XFS `xfs_freeze`）。
- **性能。** 初期化が終わるまでは、3,000 IOPS・125 MiB/s、ソースのプロビジョニング性能、コピー自身のプロビジョニング性能のうち **最も低い値** になります。初期化中もソースの性能には影響しません。
- **料金。** ソースデータ1 GiBあたりの一回限りの料金（ソウル $0.000912/GiB、バージニア $0.0008/GiB）と、コピーの標準ボリューム料金です。
- **バックアップの代わりではない。** AZ・リージョン障害への備えはスナップショットの役割です。Volume Clonesはテスト・開発環境向けで、ボリュームコピーではFSRとProvisioned Rate for Volume Initializationは使えません。

### 3.4 Recycle Bin — 削除したボリュームを1〜7日戻せる

2025-11-20からRecycle BinがEBSボリュームに対応しました。誤って削除したボリュームをスナップショット復元なしで直接戻せるので、最後のスナップショットと削除時点の間のデータ損失がありません。

- ボリュームの保持期間は **1〜7日**、スナップショット・AMIは1〜365日です。リージョンあたりルール250個、ルールあたりタグペア50個、リージョンレベルルールの除外タグは最大5ペアです。
- 復元したボリュームはタグ・権限・暗号化設定をそのまま保ち、**待ち時間なしでフル性能** で使えます。
- 追加料金はありませんが、保持中のボリューム・スナップショットは通常料金で課金されます。
- ルールはロックでき、ロックすると解除待機期間（7〜30日）を過ぎないと変更・削除できません。
- アーカイブスナップショットもルールに該当すればRecycle Binに保持され、アーカイブ料金で課金されます。

## 4. 料金 — ソウルとバージニアの実際の単価

以下の表はAWS Price Listファイルで確認したオンデマンド単価です（EC2は2026-12-01有効、EFSは2026-12-10発行）。ドルはUSD、月は30日基準です。

### 4.1 EBS単価

| 項目 | ソウル（ap-northeast-2）/ バージニア（us-east-1） |
|---|---|
| gp3ストレージ | $0.0912 / $0.08 per GiB-mo |
| gp3 IOPS（3,000超過分） | $0.0057 / $0.005 per IOPS-mo |
| gp3スループット（125 MiB/s超過分） | $0.0456 / $0.04 per MiBps-mo |
| gp3a実使用量 | 500 GiB以下 $0.0912 / $0.08、超過分 $0.0684 / $0.06 per GiB-mo |
| gp3a IOPS・スループット | gp3と同じ（$0.0057、$0.0456 / $0.005、$0.04） |
| io2ストレージ | $0.1278 / $0.125 per GiB-mo |
| io2 IOPS | $0.0666 / $0.065、32,001〜64,000 $0.0466 / $0.0455、64,000超 $0.0326 / $0.0319 per IOPS-mo |
| io2a実使用量 | 500 GiB以下 $0.1278 / $0.125、超過分 $0.1026 / $0.09 per GiB-mo |
| io2a IOPS | io2と同じ |
| gp2 / st1 / sc1 | $0.114 / $0.10、$0.051 / $0.045、$0.0174 / $0.015 per GiB-mo |
| スナップショット Standard / Archive | $0.05 / $0.05、$0.0125 / $0.0125 per GiB-mo |
| アーカイブ復元 / 90日前の早期削除 | $0.03 / $0.03 per GB、$0.0125 / $0.0125 per GiB-mo |
| Fast Snapshot Restore | $0.855 / $0.75 per スナップショット・AZ・時間 |
| Volume Clone（1回） | $0.000912 / $0.0008 per GiB |
| 初期化プロビジョニングレート | 100〜200 MiB/s $0.0027 / $0.0024、201〜300 MiB/s $0.0041 / $0.0036 per GiB |
| Multi-AZ gp3 | $0.1824 / $0.16 per GiB-mo、IOPS $0.0114 / $0.010、スループット $0.0912 / $0.08 |
| Multi-AZ io2 | $0.2556 / $0.25 per GiB-mo、IOPS $0.1332 / $0.13（32,001〜64,000 $0.0932 / $0.091、超過 $0.0653 / $0.0637） |

### 4.2 EFS単価

| 項目 | ソウル / バージニア |
|---|---|
| Standardストレージ | $0.33 / $0.30 per GiB-mo |
| Infrequent Access（IA） | $0.0272 / $0.025 per GiB-mo（Elastic Throughputのファイルシステムは $0.02 / $0.016） |
| Archive | $0.01 / $0.008 per GiB-mo |
| IA読み取り・書き込み（移行を含む） | $0.011 / $0.01 per GB |
| Archive読み取り・書き込み（ティアリングを含む） | $0.033 / $0.03 per GB |
| Elastic Throughput 読み取り / 書き込み | 読み $0.03 / $0.03、書き $0.07 / $0.06 per GB |
| Provisioned Throughput | $6.60 / $6.00 per MiBps-mo |
| One Zone / One Zone IA | $0.176 / $0.16、$0.0145 / $0.0133 per GiB-mo |

### 4.3 計算例（ソウル）

**EBS gp3 vs gp3a — 1,000 GiBボリューム、3,000 IOPS・125 MiB/s。**

| シナリオ | 月額 |
|---|---|
| gp3 1,000 GiB（基本性能込み） | 1,000 × $0.0912 = **$91.20** |
| gp3a 1,000 GiBプロビジョニング、実使用300 GiB | 300 × $0.0912 = $27.36 + 3,000 × $0.0057 = $17.10 + 125 × $0.0456 = $5.70 → **$50.16** |
| gp3a、実使用800 GiB | 500 × $0.0912 = $45.60 + 300 × $0.0684 = $20.52 + $22.80 → **$88.92** |
| gp3a、実使用1,000 GiB（満杯） | $45.60 + 500 × $0.0684 = $34.20 + $22.80 → $102.60（このサイズではgp3が安い） |

1,000 GiBボリュームなら、実使用量が約 **830 GiB** 未満のときにgp3aがgp3より安くなります。1,500 GiB満杯ではgp3aは $45.60 + 1,000 × $0.0684 = $68.40 + $22.80 = $136.80 でgp3（$136.80）と同じになり、それより大きいボリュームは満杯でもgp3aが勝ちます。これが公式ガイドの「1.5 TiB超 → gp3a」の根拠です。

**EBS io2 vs io2a — 1,000 GiB、10,000 IOPS。**

| シナリオ | 月額 |
|---|---|
| io2 | 1,000 × $0.1278 = $127.80 + 10,000 × $0.0666 = $666.00 → **$793.80** |
| io2a、実使用400 GiB | 400 × $0.1278 = $51.12 + $666.00 → **$717.12** |
| io2a、実使用800 GiB | 500 × $0.1278 = $63.90 + 300 × $0.1026 = $30.78 + $666.00 → **$760.68** |

io2aはio2と同じ単価で実使用量のみ課金されるので、プロビジョニング以上に使わない限りio2より高くなることはありません。

**EFS — 1,000 GiB、ソウル。**

| シナリオ | 月額（アクセス・ティアリング別） |
|---|---|
| 全部Standard | 1,000 × $0.33 = **$330.00** |
| Standard 100 + IA 800 + Archive 100 | $33.00 + 800 × $0.0272 = $21.76 + 100 × $0.01 = $1.00 → **$55.76** |

ここに一度限りのティアリング料金（IAへ800 GiB：$0.011 × 800 = $8.80、Archiveへ100 GiB：$0.033 × 100 = $3.30）と実際の読み取り料金が加わります。全部Standardより約83%安いですが、よく読むデータをIAに降ろすと読み取り $0.011/GB が付くので、30日のルールを実際のアクセスパターンに合わせる必要があります。

### 4.4 単価から出る判断

- **gp3aの損益分岐は「未使用250 GiB」。** プロビジョニングが大きく使用率が低いほど得で、1.5 TiB未満でほぼ満杯ならgp3が有利です。
- **io2は常にio2aへの移行候補。** 同じ性能・耐久性・基本単価で実使用量課金、AWSもio2よりio2aを勧めています。
- **FSRはオンにしている時間の課金。** バージニア $0.75/時間、ソウル $0.855/時間なので、スナップショット1個・AZ 1個を1か月オンにすると $540 / $615.60です。大量起動が終わったらオフにします。
- **スナップショットのアーカイブは90日以上の保管向け。** $0.05 → $0.0125 で75%安いですが、取り出すと $0.03/GB と最大72時間がかかり、90日前の削除には残り期間の料金が付きます。月次・四半期・年次のスナップショットにだけ使い、毎日の増分スナップショットはStandardに置きます（アーカイブは常に全体スナップショットで大きい）。
- **Multi-AZは2倍の価格。** AZ障害でRPO 0と10秒のフェイルオーバーが本当に必要なワークロードにだけ使い、そうでなければAZ間複製やスナップショット復元で足ります。

## 5. スナップショット・初期化・Multi-Attach

### 5.1 スナップショットの動作とコスト

EBSスナップショットはS3に保存される **増分** バックアップです。最初のスナップショットは全ブロックで、以降は変更されたブロックだけを新たに保存します。スナップショットを削除するとそのスナップショットだけが持つブロックだけが消えるので、コストは「ボリュームサイズ × スナップショット数」ではなく実際の変更量に近くなります。TRIMをオンにしたボリュームでは、削除したブロックが新しいスナップショットから外れます。

- **保持ポリシーはDLM（Data Lifecycle Manager）** で作ります。スナップショットライフサイクルポリシー（保持期間、アーカイブティアへの移行、リージョン間コピー、FSRの有効化）、AMIライフサイクルポリシー、イベントベースポリシーがあり、2026年にはMulti-AZボリューム用のスナップショットポリシーも加わりました。
- **アーカイブスナップショットの制約** に注意します。アーカイブスナップショットは常に **全体スナップショット** なので増分より大きくなります。Standardへ復元するまでボリューム作成・共有・コピーには使えず、復元には最大72時間かかります。最小保管は90日で、**一時復元（temporary restore）** 中はStandardのコピーとArchiveの原本に **二重課金** されます。
- アーカイブは `RestoreSnapshotTier` でStandardへ戻し、戻った後はStandard料金（$0.05/GiB-mo）が付きます。

### 5.2 新しいボリュームが遅い理由 — 初期化の4つの戦略

スナップショットから作ったボリュームは、全ブロックがS3からダウンロードされるまで性能が揺れます。空のボリュームは作成直後から最大性能ですが、スナップショット復元はそうではありません。

| 方法 | 特徴と使いどころ |
|---|---|
| 既定（lazy） | 初回アクセスのブロックをその都度ダウンロード。遅延が跳ね、完了時間も予測しにくい。敏感でない少量の復元 |
| Fast Snapshot Restore（FSR） | スナップショット・AZの組を事前に有効化。16 TiB以下、最大64,000 IOPS・1,000 MiB/sまで即時性能。リージョンあたり5個（増加申請可）、有効な時間だけ課金。大量起動を繰り返すAMI・DRに |
| Provisioned Rate for Volume Initialization（PRVI） | 作成時に100〜300 MiB/sを指定し、**スナップショットデータ量** 基準の一回限り課金（ソウル 100〜200 MiB/s $0.0027/GiB、201〜300 $0.0041/GiB）。リージョン合計5,000 MiB/sの上限。予測可能な大量起動、16 TiB超、単発の復元に |
| Volume Clone | 同一AZで即利用、バックグラウンドコピー。テスト・開発環境に |

PRVIで100 GiBのスナップショットデータを300 MiB/sに指定すると約341秒（100 GiB / 300 MiB/s）で終わり、料金は $0.41です。同じ復元をFSRで行うにはスナップショットを各AZで事前に有効化しておく必要があるので、**一度きりの復元はPRVI、何度も大量に作るならFSR** が正解です。FSRが有効なスナップショットにPRVIのレートを指定するとPRVIが優先されます。PRVIはスナップショットデータ量基準で、失敗したリクエストは課金されませんが、作成開始後にボリュームを削除しても料金はかかります。平均速度は指定値の10%以内に99%の時間収まるよう提供されます。

### 5.3 初期化状態の確認

2025-07-16から `describe-volume-status` で初期化の進捗を見られます。`InitializationStatusDetails` に初期化タイプ（`default`・`provisioned-rate`・`volume-copy`）、進捗0〜100、状態（`initializing`・`completed`）が出て、PRVIでは `EstimatedTimeToCompleteInSeconds` も表示されます。情報の更新は最大5分遅れることがあり、FSRのボリュームは作成直後から100%です。初期化が終わるとEventBridgeイベントが5分以内に発行されるので、アプリの起動をそのイベントや `initialization-state=completed` に紐づけます。

```mermaid
sequenceDiagram
  participant App as アプリ
  participant API as EC2 API
  participant Vol as 新ボリューム
  App->>API: CreateVolume(rate 300)
  API->>Vol: 作成・active
  App->>API: describe-volume-status
  API-->>App: initializing 40%・残り90秒
  Vol->>Vol: S3からブロック取得
  API-->>App: completed + EventBridge
  App->>Vol: マウントして通信開始
```

### 5.4 Multi-Attach — 複数インスタンスで1つのボリュームを

Multi-Attachは1つのボリュームを **同一AZのNitroインスタンス最大16台** に同時に付ける機能です。`io1`・`io2`・`io2a` のみ対応（Windowsは `io2`・`io2a` のみ）で、追加料金はありません。

- すべてのインスタンスが読み書き権限を持つので、**XFS・EXT4のような通常のファイルシステムは使ってはいけません**。複数サーバーの同時書き込みを前提に設計されたクラスタファイルシステム（GFS2、OCFS2など）を使い、NVMe予約（`nvme resv-*`）でI/Oフェンシングを設定します。フェンシングと書き込み順序はアプリケーションの責任です。
- ブートボリュームにはできず、インスタンス起動時には有効化できません（ボリュームを作ってから有効化）。インスタンスのブロックデバイスマッピング1つにつき1回だけアタッチします。
- CloudWatch指標は接続した全インスタンスの合計でしか出ません。個別インスタンスの性能は見られません。
- TRIMコマンドも書き込みと同じ順序・フェンシング規則に従い、接続ごとに `TrimState` が別にあります。
- 最後のインスタンスの終了時のdelete-on-termination設定がボリューム削除を決めるので、全インスタンスで同じ設定にするのが安全です。
- Multi-Attachのボリューム同士では `io1`・`io2`・`io2a` の間でだけタイプを変更できます。他のタイプには変更できません。

## 6. EFS実務設計

### 6.1 ファイルシステムタイプとストレージクラス

EFSはNFSv4.1（およびv4.0）プロトコルの共有ファイルストレージで、Windowsインスタンスは未対応です。

- **Regional**（推奨）は複数AZに複製し、可用性SLA 99.99%、耐久性11ナインです。**One Zone** は単一AZのみでAZ喪失時にデータを失う可能性があり、SLAは99.9%で、One ZoneファイルシステムはAWS Backupで自動バックアップされます。ソウルでは `apne2-az1・2・3` でOne Zoneを作れます。
- **ストレージクラス** はStandard、Infrequent Access（IA）、Archiveの3つです。新しいデータは常にまずStandardへ書かれ、Lifecycle Managementが最終アクセス時刻を基準にIA・Archiveへ降ろします。

| クラス | 遅延・最低課金・特徴 |
|---|---|
| Standard | 初回バイト1ms未満（読み約1ms、書き約2.7ms）、最低課金なし。アクティブデータ、SSD遅延 |
| Infrequent Access | 初回バイト数十ms、ファイルあたり128 KiB最低課金。四半期に数回アクセス、読み書きGB課金 |
| Archive | 初回バイト数十ms、ファイルあたり128 KiB・90日最低保管。年に数回アクセス、**Elastic Throughput専用** |

- **Lifecycleの既定値** は「30日未アクセス → IA」「90日未アクセス → Archive」で、「Standardへ戻す」は既定で **オフ** です。再び読むファイルがあるならIntelligent-Tieringの「初回アクセスでStandardへ」ポリシーをオンにします。オフのままだとIA・Archiveに残って読み取り料金が付き続けます。
- Archiveポリシーを使うファイルシステムは **Bursting・Provisionedスループットモードに変更できません**（Elastic固定）。Archiveはファイル単位の階層で、ファイルシステムの設定ではありません。
- **アクセスでタイマーがリセット** され、メタデータ（名前・所有者・ディレクトリ構造）は常にStandardにあります。IA・Archiveのファイルへの書き込みはまずStandardに書かれ、24時間経ってから再び降りられるようになります。移行はStandardとIAの間でファイル単位に行われ、ファイルシステム全体に適用されます。
- **128 KiBの最低課金** が落とし穴です。小さいファイルが数万個あると、IA・Archiveに降ろしても表示のGBより請求が大きくなり、ティアリング（書き込み）と読み取り料金も加わります。小ファイル中心のデータセットはIA移行から外すのが賢明です。

### 6.2 スループットモード — Elastic・Provisioned・Bursting

| モード | 特徴と使いどころ |
|---|---|
| Elastic（既定・推奨） | 活動量に合わせて自動拡張、転送GBだけ課金（ソウル読み $0.03、書き $0.07）。バーストクレジットなし。予測しにくいワークロードや平均:ピーク比5%以下 |
| Provisioned | 指定したMiB/sを保証（$6.60/MiBps-mo）。Standard保存量からの基本スループットを超える分だけ課金。平均:ピーク比5%以上の安定した高負荷 |
| Bursting | Standard保存量1 GiBあたり50 KiB/sが基本、クレジットがあればTiBあたり100 MiB/s（最小100 MiB/s）までバースト、なければTiBあたり50 MiB/s（最小1 MiB/s）。スループット料金なし |

- **ファイルシステム上限（Elastic、Regional）。** ソウルを含む11リージョン（オハイオ、バージニア、オレゴン、ムンバイ、ソウル、シンガポール、シドニー、東京、フランクフルト、アイルランド、ロンドン）は読み **60 GiB/s**・書き **5 GiB/s**、その他は読み20 GiB/s・書き1 GiB/sです。Provisionedは読み3〜10 GiB/s・書き1〜3.33 GiB/s、Burstingは読み3〜5 GiB/s・書き1〜3 GiB/sです。
- **クライアントあたりの上限。** Elasticは `amazon-efs-utils` 2.0以上かEFS CSIドライバーでマウントすると読み書き合わせて1,500 MiB/s、それ以外は500 MiB/sです。Provisioned・Burstingは500 MiB/sです。大容量ノードでは `amazon-efs-utils` のバージョンを確認してください。
- **IOPS。** Elastic Regionalは既定で頻繁に読むデータの読み250,000、まれに読むデータの読み90,000、書き50,000で、最大10倍まで増加申請できます。Provisionedは読み55,000・書き25,000、BurstingとOne Zoneは読み35,000・書き7,000です。NFSリクエストは実サイズと4 KiBの大きいほうでスループットに計上されます。
- **性能モード。** General Purposeが既定で最も低遅延です。Max I/Oは前世代モードで遅延が高く、One Zone・Elasticと併用できないので、公式ドキュメントもGeneral Purposeを勧めています。

### 6.3 マウント・アクセスポイント・セキュリティ

- **アクセスポイント** はファイルシステムあたり最大 **10,000個** です（2025-02-10に1,000から拡大、増加申請可）。アクセスポイントごとにPOSIXユーザー（UID/GID）とルートディレクトリを強制し、アプリケーションごとに権限とデータを分離できます。EKSではEFS CSIドライバーがPVCごとにアクセスポイントを作ります。
- **マウント。** `amazon-efs-utils` で `-o tls`（転送時暗号化）、`-o iam`（NFSクライアントのIAM認可）、`accesspoint=` オプションを使います。`/etc/fstab` には `_netdev,nofail,noresvport,tls,iam` を入れて起動順序とネットワーク断に備えます。セキュリティグループはNFS用のTCP 2049を開け、マウントターゲットはAZごとに1つ置きます。
- **IAM認可。** `elasticfilesystem:ClientMount` などでNFSクライアントのアクセスをIAMで制御できます。`-o iam` と併用するとインスタンスプロファイルがそのままファイルアクセス権限になります。
- **暗号化。** 2026年12月から **すべての新規ファイルシステムが自動で暗号化** されます（2026-12-14に文書化）。APIに `Encrypted=false` を送っても暗号化され、既定のKMSキーはAWSマネージドの `aws/elasticfilesystem`、カスタマーマネージドキーも指定できます。作成後は暗号化設定を変更できないので、既存の非暗号化ファイルシステムはレプリケーションで新しい暗号化ファイルシステムへ移します。新規作成に限り `elasticfilesystem:Encrypted` 条件キーは常に `true` と評価されます。

### 6.4 EFSの選択フロー

```mermaid
flowchart TB
  A{"平均:ピーク5%以上?"}
  A -- "はい" --> P["Provisioned Throughput"]
  A -- "いいえ" --> E["Elastic Throughput"]
  E --> T{"AZ1つで十分?"}
  T -- "はい" --> OZ["One Zone"]
  T -- "いいえ" --> R["Regional"]
  E --> L{"30日以上未アクセス多数?"}
  L -- "いいえ" --> S["Standard維持"]
  L -- "はい" --> C{"小ファイルが大半?"}
  C -- "はい" --> S2["IA対象外"]
  C -- "いいえ" --> IA["30日IA→90日Archive"]
```

## 7. 実務コード・モニタリング・トラブルシューティング・チェックリスト

### 7.1 AWS CLI — gp3a・TRIM・初期化・アーカイブ・Recycle Bin

```bash
# 1) gp3aボリュームを作成：サイズは大きく、3,000 IOPS・125 MiB/sだけプロビジョニング（TRIMは既定オン）
aws ec2 create-volume \
  --availability-zone ap-northeast-2a \
  --size 2048 --volume-type gp3a --iops 3000 --throughput 125 \
  --trim-on-attach enabled

# 2) 既存のgp3 → gp3aへ無停止移行。TRIMは完了後に一度detach/reattachで反映
aws ec2 modify-volume --volume-id vol-0123456789abcdef0 \
  --volume-type gp3a --iops 3000 --throughput 125
aws ec2 describe-volumes-modifications --volume-ids vol-0123456789abcdef0

# 3) TRIM属性・状態の確認
aws ec2 describe-volumes --volume-ids vol-0123456789abcdef0 \
  --query 'Volumes[0].{type:VolumeType,trimOnAttach:TrimOnAttach,trimState:TrimState}'

# 4) スナップショットから300 MiB/sで作成し、進捗を確認
aws ec2 create-volume --availability-zone ap-northeast-2a \
  --snapshot-id snap-0123456789abcdef0 --volume-type gp3 \
  --size 500 --iops 16000 --throughput 1000 \
  --volume-initialization-rate 300
aws ec2 describe-volume-status --volume-ids vol-0123456789abcdef0 \
  --query 'VolumeStatuses[0].InitializationStatusDetails'

# 5) 古いスナップショットをアーカイブティアへ（90日最低保管）
aws ec2 modify-snapshot-tier --snapshot-id snap-0123456789abcdef0 --storage-tier archive

# 6) 削除したボリュームを7日保持するリージョンレベルのRecycle Binルール
aws rbin create-rule --resource-type EBS_VOLUME \
  --retention-period RetentionPeriodValue=7,RetentionPeriodUnit=DAYS \
  --description "EBS volume 7-day recycle bin"
```

### 7.2 Linux — fstrimとEFSマウント

```bash
# NVMeがdiscardに対応しているか確認（DISC-GRAN・DISC-MAXが0以外ならTRIM可能）
lsblk --discard /dev/nvme1n1

# 定期TRIMを推奨。discardマウントオプションは削除が集中するときにプロビジョニングIOPSを食う
sudo systemctl enable --now fstrim.timer
systemctl list-timers fstrim.timer

# EFS：amazon-efs-utils + TLS + IAM + アクセスポイント
sudo mount -t efs -o tls,iam,accesspoint=fsap-0123456789abcdef0 \
  fs-0123456789abcdef0:/ /mnt/efs

# /etc/fstab
# fs-0123456789abcdef0:/ /mnt/efs efs _netdev,nofail,noresvport,tls,iam,accesspoint=fsap-0123456789abcdef0 0 0
```

### 7.3 Terraform — EFS Lifecycleとアクセスポイント

```hcl
resource "aws_efs_file_system" "data" {
  throughput_mode = "elastic"
  encrypted       = true

  lifecycle_policy {
    transition_to_ia                    = "AFTER_30_DAYS"
    transition_to_archive               = "AFTER_90_DAYS"
    transition_to_primary_storage_class = "AFTER_1_ACCESS"
  }
}

resource "aws_efs_access_point" "app" {
  file_system_id = aws_efs_file_system.data.id

  posix_user {
    uid = 1000
    gid = 1000
  }

  root_directory {
    path = "/app"
    creation_info {
      owner_uid   = 1000
      owner_gid   = 1000
      permissions = "755"
    }
  }
}
```

### 7.4 モニタリング指標

| 対象 | 指標と意味 |
|---|---|
| EBS性能 | `VolumeReadOps`・`VolumeWriteOps`、`VolumeQueueLength`（待機I/O）、`VolumeReadLatency`・`VolumeWriteLatency`（Nitro、1分）、`VolumeThroughputPercentage`・`VolumeConsumedReadWriteOps`（io1・io2・io2a） |
| EBSバースト・容量 | `BurstBalance`（gp2・st1・sc1）、`VolumeConsumedBytes`（Adaptive実使用量）、詳細性能統計の `trim_ops`（TRIMトラフィック） |
| EFSスループット・IOPS | `MeteredIOBytes`（Elastic課金GB）、`BurstCreditBalance`（Bursting）、`PercentIOLimit`（IOPS上限への近さ） |
| EFS容量・接続 | `StorageBytes`（StorageClass次元ごとのStandard・IA・Archive）、`ClientConnections`、レプリケーションの `TimeSinceLastSync` |

### 7.5 症状別トラブルシューティング

| 症状 | 原因と対処 |
|---|---|
| gp3で80,000 IOPSの設定が拒否される | ボリュームが160 GiB未満（500 IOPS/GiB）。サイズを増やすかio2aへ |
| gp3で2,000 MiB/sの設定が拒否される | IOPSが8,000未満か16 GiB未満（0.25 MiB/s per IOPS）。IOPSも上げる |
| gp3aに変えたが請求が変わらない | `VolumeConsumedBytes` を確認。移行ボリュームはdetach/reattach前はTRIM未適用、OSの `fstrim.timer`、DBのpreallocateを確認 |
| TRIMをオンにしたがスナップショットが大きいまま | 既存スナップショットは不変。TRIM後に **新しく取った** スナップショットから外れる。512 KiB境界の整列も確認 |
| TRIMが有効にならない | Xenインスタンス、Local Zones・Wavelength・Outposts、Multi-AZボリューム、中東・中国・欧州ソブリッククラウド、`trn2`・`trn2u`・`p6e-gb300` は未対応 |
| fstrim後にサービスが遅くなった | TRIMがプロビジョニングIOPS・スループットを消費。深夜の低負荷に定期実行し、`discard` マウントオプションは外す |
| Elastic Volumesが `VolumeModificationRateExceeded` | ローリング24時間で4回の上限。エラーに出た時刻まで待ち、何回も分けず目標スペックへ一度に |
| Multi-AZに変更しようとして失敗 | `ModifyVolume` では不可。スナップショットからMulti-AZで新規作成。リージョンとIAMの `ec2:MultiAzConfigurationType` を確認 |
| Multi-AZの書き込み遅延が大きい | AZ間の往復が加わる。代表ワークロードでベンチマークし、キュー深さを増やすか単一AZ＋アプリ複製へ |
| Multi-Attachでファイルシステムが壊れる | XFS・EXT4は複数サーバーの同時書き込み不可。クラスタファイルシステムとNVMe予約フェンシングを適用 |
| スナップショット復元ボリュームが最初遅い | 初期化中。`describe-volume-status` を確認し、PRVI（100〜300 MiB/s）かFSRを使う |
| FSRの料金が想定より大きい | スナップショット×AZ×時間課金（ソウル $0.855/時間、月 $615.60）。大量起動の期間だけオンにして終わったらオフ |
| アーカイブスナップショットからボリューム作成に失敗 | 先にStandardへ復元（最大72時間、$0.03/GB）。90日前の削除・復元は残り期間の料金 |
| EFSが急に遅くなった | Burstingなら `BurstCreditBalance` 枯渇 → Elasticへ。`PercentIOLimit` を確認、クライアントあたり1,500 MiB/sは `amazon-efs-utils` 2.0以上が必要 |
| EFS IAがStandardより高くつく | ファイルあたり128 KiB最低課金と移行・読み取りGB料金。小さいファイルはIA移行から外す |
| Archiveポリシー後にスループットモードを変えられない | Archiveを含むファイルシステムはElastic固定（Bursting・Provisionedへ変更不可） |
| EFSマウントがタイムアウト | セキュリティグループのTCP 2049、AZごとのマウントターゲット、DNS、`-o iam` 使用時のIAM権限を確認 |
| 新しいEFSが意図せず暗号化されている | 2026年12月から新規ファイルシステムは常に暗号化。既存の非暗号化は変更不可 → レプリケーションで移行 |

### 7.6 実務チェックリスト12項目

1. データの形でストレージを選びましたか。1インスタンスのブロックI/OはEBS、複数インスタンスが共有するディレクトリツリーはEFS、キーで読み書きするデータはS3です。
2. gp3の上限（64 TiB・80,000 IOPS・2,000 MiB/s）と条件（160 GiB、8,000 IOPS・16 GiB、Outposts例外）を確認しましたか。RAIDなしで1ボリュームに集約できないか検討しましたか。
3. ボリュームのプロビジョニングサイズと実使用量を比べましたか（Compute Optimizer）。未使用250 GiB超・1.5 TiB超ならgp3a、ブートボリュームはgp3です。
4. gp3aには無料の基本性能がないこと（3,000 IOPS・125 MiB/sでソウル月 $22.80）を予算に入れましたか。io2はio2aへの移行候補と見ましたか。
5. TRIMを有効にしましたか。gp3a・io2aは既定、それ以外は `TrimOnAttach=enabled` のうえdetach/reattach。OSの `fstrim.timer` をオンにして定期スナップショットの前に回しますか。
6. Elastic Volumesはローリング24時間で4回、完了後すぐ次が可能ということを運用手順に入れましたか。変更は一度に目標スペックへ行いますか。
7. Multi-AZはRPO 0が必要な場所にだけ使っていますか。2倍の価格、書き込み遅延の増加、in-place変換不可、Multi-Attach・FSR・TRIM非対応、対象リージョンを確認しましたか。
8. スナップショットはDLMで保持期間を決め、90日以上の分だけArchiveへ降ろしていますか。アーカイブは全体スナップショット・復元72時間・$0.03/GBを考慮しましたか。
9. 誤削除に備えてRecycle Binのボリュームルール（1〜7日）を設定しましたか。保持中も通常料金がかかることを知っていますか。
10. 初期化の戦略を選びましたか。単発の復元はPRVI（100〜300 MiB/s）、繰り返す大量起動はFSR、同一AZのテストはVolume Cloneです。
11. Multi-AttachはクラスタファイルシステムとNVMe予約フェンシングがある場合だけ使っていますか。ブートボリューム・単一インスタンスの指標・delete-on-termination設定を確認しましたか。
12. EFSはRegional＋Elastic Throughput＋Lifecycle（30日IA、90日Archive、初回アクセスでStandard）を既定とし、128 KiB最低課金・小ファイル除外・Archiveの固定・既定暗号化（2026-12）・TLS＋IAMマウント・アクセスポイント分離を適用しましたか。

### 7.7 まとめ

EBSとEFSの設計は、結局 **「使った分だけ払うか、確保した分だけ払うか」** と **「データをいつ取り出す必要があるか」** に収束します。ブロックI/Oが必要ならgp3（低使用率・大容量はgp3a）とio2aを使い、TRIMとスナップショットポリシーで不要なデータを請求から外し、初期化はPRVI・FSR・Cloneから頻度に合わせて選びます。複数インスタンスが同じファイルを見るならEFS RegionalにElastic Throughputを既定とし、Lifecycleで30日IA・90日Archiveへ降ろしつつ、小さいファイルとよく読むデータの落とし穴を避けます。2026-11-30に揃って登場したAdaptive Volumes・TRIM・Multi-AZは、「大きく確保して少しだけ使う」ボリュームとAZ障害への備えの両方を変えたので、次のコスト点検は `VolumeConsumedBytes` とスナップショットサイズから見るのが早道です。

本記事のつながりとしては、オブジェクトストレージのライフサイクルとコスト設計は [S3のストレージクラス・ライフサイクル・セキュリティ](/ja/posts/aws-s3-storage-classes-lifecycle-security-optimization/)、データベースの可用性設計は [Aurora PostgreSQLのアーキテクチャとフェイルオーバー](/ja/posts/aws-aurora-postgresql-architecture-failover-scaling-design/)、ストレージに至るネットワーク経路は [VPC・NATゲートウェイ・PrivateLink](/ja/posts/aws-vpc-nat-gateway-privatelink-networking-design/)、EKSでのボリュームは [EKS Auto Mode・Pod Identity・Access Entries](/ja/posts/aws-eks-auto-mode-pod-identity-access-entries-design/)、可観測性は [CloudWatch Logs・Metrics・Alarms](/ja/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/)、サーバーレスのストレージアクセスは [Lambdaコールドスタート・同時実行・RDS Proxy](/ja/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/) を参照してください。
