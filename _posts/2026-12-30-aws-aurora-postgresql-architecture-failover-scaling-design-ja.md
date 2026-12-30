---
layout: post
title: "AWS Aurora PostgreSQLの実務設計：6複製ストレージ・Serverless 0 ACU・フェイルオーバー・Blue/Green・DSQL"
summary: "Aurora PostgreSQLの6複製ストレージとクォーラム、Serverless 0 ACU自動一時停止、フェイルオーバーとRDS Proxy・JDBC Wrapper、Blue/Green、Limitless・DSQLを2026年12月のAWS公式ドキュメントで整理します。"
image: /img/og/aws-aurora-postgresql-architecture-failover-scaling-design-ja.png
image_alt: "AWS Aurora PostgreSQLの実務設計：6複製ストレージ・Serverless 0 ACU・フェイルオーバー・Blue/Green・DSQL"
category: 開発
lang: ja
ref: aws-aurora-postgresql-architecture-failover-scaling-design
permalink: /ja/posts/aws-aurora-postgresql-architecture-failover-scaling-design/
---

<dl class="facts">
  <div><dt>ストレージ複製</dt><dd>6<small>複製</small></dd></div>
  <div><dt>auto-pause 下限</dt><dd>0<small>ACU</small></dd></div>
  <div><dt>フェイルオーバー</dt><dd>30<small>秒</small></dd></div>
  <div><dt>リーダー上限</dt><dd>15<small>台</small></dd></div>
</dl>

Aurora PostgreSQLは「マネージドPostgreSQL」というより、**ストレージとコンピュートを分離して作り直したデータベース**です。ライターはデータページを共有ディスクへ書かず、リドゥログのレコードだけをストレージ層へ送ります。ストレージノードは10 GiBのセグメントを3つのAZに6複製で保持し、クォーラム（書き込み4/6、読み取り3/6）で一貫性を守ります。リーダーは最大15台まで同じボリュームを共有するため、レプリカを追加してもテーブルはコピーされず、ライターが落ちればそのうちの1台が30秒前後で昇格します。この構造を押さえないと、コスト（Standard対I/O-Optimized）、Serverlessの0 ACU一時停止、フェイルオーバー時のDNSやコネクションプールの問題が、すべて別々に暗記する設定に見えてしまいます。

2026年に変わった点も少なくありません。**2026年4月**にAurora Serverless v2は**Aurora serverless**へ改名され、新しいプラットフォーム版とエンジン版では容量範囲が**0〜384 ACU**に広がりました（旧版は0〜256 ACU）。Aurora PostgreSQLのメジャー18は2026年6月（18.3）に入り、12月23日に18.7がリリースされました。**Aurora DSQL**は2025年5月のGA以降、2026年にPL/pgSQL（11月）、トリガー（12月17日）、データベースあたり1,000スキーマ、PITR（最大35日）、3リージョンピアクラスター（12月17日）まで急速に機能を増やしました。「トリガー・拡張は非対応」という昔の説明は、トリガーについてはもう当てはまりません。

本稿は2026年12月30日時点のAWS公式ドキュメント（`docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/`、`docs.aws.amazon.com/aurora-dsql/`、Aurora料金ページ、AWS価格ファイル）をもとに、ストレージ構造からコスト、Serverless、フェイルオーバー、Blue/Green、書き込み拡張（Limitless・DSQL）まで実務の順に整理します。ドル価格は特に断りがなければ米国東部（バージニア北部、us-east-1）のものです。

1. 分離型ストレージ — 10 GiBセグメント、6複製、4/6・3/6クォーラム、自動修復
2. コスト — Aurora Standard 対 I/O-Optimized、損益分岐と切替ルール
3. Aurora serverless — 0 ACU auto-pause、0〜384 ACU、一時停止を妨げる条件
4. 高可用性とフェイルオーバー — 優先度tier、CNAME・DNS、RDS Proxy、Advanced JDBC Wrapper
5. Blue/Green Deployments — 論理レプリケーションのステージング、switchover、PostgreSQLの制約
6. 書き込み拡張 — Global Database・Limitless・DSQL、トラブルシューティング、チェックリスト12項目

## 1. 分離型ストレージ — 10 GiBセグメント、6複製、4/6・3/6クォーラム、自動修復

### 1.1 ログベースのストレージとクォーラム

Auroraの**クラスターボリューム**はSSD上の1つの仮想ボリュームですが、実データはリージョン内の**3つのAZにまたがる6つのストレージノード**に複製されます。ドキュメントには「プライマリDBインスタンスへ書き込まれたデータを、Auroraは6つのストレージノードへAZをまたいで同期複製する」とあります。大事なのは、この複製が**DBインスタンスの台数と無関係**だという点です。ライター・リーダーが何台であってもデータは常に6複製で、リーダーを追加してもデータはコピーされません。

Auroraのストレージは**ログ構造**です。通常のPostgreSQLはページをディスクへ書き、WALを別に残しますが、AuroraのDBインスタンスは**リドゥログのレコードだけ**をストレージ層へ送り、ストレージノードがログからデータページを組み立てます。そのためライター側にはページI/OもチェックポイントI/Oもありません。ドキュメントの表現では「I/Oフリーズをなくし、バックアップ中のレイテンシ急増を最小化する」です。

ボリュームは**10 GiBのセグメント**に分かれ、セグメントごとに6複製を1つの保護グループ（protection group）として扱います。2017年のAWS Database Blogの説明では、6つの複製のうち3つはデータページとログを持つfullセグメント、3つはログだけを持つtailセグメントです（AZごとにfull 1つ・tail 1つ）。セグメント1つは**10 Gbpsリンクで約10秒**で修復できる計算になり、平均修復時間が短いので二重障害の確率が大きく下がります。

一貫性はクォーラムで守ります。6つの複製すべてに書き込みを送り、**4つが応答すればコミット**（書き込みクォーラム4/6）、読み取りは**3つのうち1つ**（3/6）で成立します。結果は次のとおりです。

| 要素 | 値 | 保証・意味 |
|---|---|---|
| セグメント | 10 GiB | 独立した保護グループの単位。障害と修復もセグメント単位 |
| 複製 | 6個・3 AZ（AZあたり2個） | AZ全体が落ちても書き込み継続（AZ+1の耐久性） |
| 書き込みクォーラム | 4/6 | 2複製の喪失まで書き込み可用性を維持 |
| 読み取りクォーラム | 3/6 | 3複製の喪失まで読み取りを維持。クォーラム再構成に使用 |
| 自動修復 | 自動スキャン・修復 | ブロックとディスクの障害を常時検査し、他の複製から再構成 |
| ボリューム上限 | 256 TiB（版による） | PG 17.5+・16.9+・15.13+は256 TiB、それ以前は128 TiB |

リーダーもこのボリュームを共有するので、リーダーのレプリケーション遅延は別ディスクの再生遅延ではなく、**リーダーのページキャッシュがライターよりどれだけ遅れているか**を意味します。CloudWatchの`ReplicaLag`（Aurora PostgreSQL）と`AuroraReplicaLag`がそれを示し、SQLでは`aurora_replica_status()`関数で確認できます。

```sql
SELECT server_id,
       CASE WHEN session_id = 'MASTER_SESSION_ID' THEN 'writer' ELSE 'reader' END AS role,
       replica_lag_in_msec AS lag_ms,
       cur_replay_latency_in_usec
FROM aurora_replica_status()
ORDER BY replica_lag_in_msec NULLS FIRST;
```

### 1.2 ボリュームサイズと読み取りレプリカ

ボリューム上限はエンジン版で変わります。**Aurora PostgreSQL 17.5・16.9・15.13以降**は最大**256 TiB**、それ以前の版は128 TiBです（2025年6月30日に128 TiBから倍増）。PostgreSQLのテーブル1つの上限は32 TiBなので、大きなテーブルはパーティショニングと併せて考えます。ボリュームはデータが増えれば自動で大きくなり、`DROP TABLE`や`TRUNCATE`でデータを消せば割り当て領域も減ります（旧版は一度増えた領域が戻りませんでした）。残容量は`AuroraVolumeBytesLeftTotal`、使用量は`VolumeBytesUsed`で見ます。

読み取りは**最大15台のAurora Replica（リーダー）**へ広げます。リーダーは同じボリュームを読むので、追加時にテーブルコピーがなく数分で付き、フェイルオーバーの昇格先にもなります。アプリケーションは**クラスターエンドポイント**（常に現在のライター）と**リーダーエンドポイント**（リーダーの負荷分散）だけを使い、インスタンスエンドポイントは診断用に限ります。サイズの違うリーダーを混ぜるなら**カスタムエンドポイント**でサブセットをまとめられます。

### 1.3 構造の全体像

```mermaid
flowchart TB
  C["アプリ"] --> E["クラスターEP<br/>現ライターへのCNAME"]
  E --> W["ライター"]
  W -->|"リドゥログのみ"| Q["6ストレージノード<br/>3AZ × 2複製"]
  Q -->|"書込4/6・読取3/6"| P["10 GiBセグメント<br/>自動修復"]
  E -.->|"CNAMEを切替"| R["リーダー最大15台<br/>優先度tierで昇格"]
  R --> Q
```

### 1.4 RDS Multi-AZ・自前構築（Patroni）との比較

| 項目 | Aurora PostgreSQL | RDS for PostgreSQL・自前構築 |
|---|---|---|
| ストレージ複製 | 3 AZへ6複製、クォーラム。インスタンス数と無関係 | Multi-AZ：同期スタンバイ1台（または読み取り可能スタンバイ2台）。自前：ストリーミング複製＋Patroni |
| フェイルオーバー | リーダーを昇格。通常30秒前後、60秒未満 | Multi-AZは通常60〜120秒（読み取り可能スタンバイ2台は35秒以内）。自前はDCSとリーダー選出の設計 |
| 読み取り拡張 | 最大15台、同じボリュームを共有 | リードレプリカ最大15台（別ストレージ・複製遅延）。自前はスタンバイ活用に制約 |
| 容量 | 最大256 TiB（版による） | RDSはEBSベース、自前はディスクを直接管理 |
| 運用負荷 | AWSが管理（パッチ・バックアップ・復旧） | 自前はバックアップ・フェイルオーバー・switchoverの運用負荷 |

自前構築の高可用性（Patroni 5.0・etcd・PgBouncer・HAProxy）の設計は[PostgreSQLの高可用性と自動フェイルオーバー設計](/ja/posts/postgresql-ha-patroni-replication-failover-design/)で扱いました。Auroraへ移るとストリーミング複製・クォーラムメンバーシップ・昇格スクリプトはAWSが代わってくれますが、逆に**DNS切替・コネクションプール・リトライ**は依然としてアプリケーション側の仕事です（4章）。

## 2. コスト — Aurora Standard 対 I/O-Optimized、損益分岐と切替ルール

### 2.1 2つのクラスターストレージ構成

Auroraはクラスター単位で**Aurora Standard**か**Aurora I/O-Optimized**を選びます。違いは、I/Oリクエストを別料金で払うか、インスタンスとストレージの単価が少し高い代わりにI/Oが無料になるかです。

| 項目 | Aurora Standard | Aurora I/O-Optimized |
|---|---|---|
| ストレージ（us-east-1） | $0.10 / GB-月 | $0.225 / GB-月 |
| I/Oリクエスト | $0.20 / 100万件 | 無料 |
| プロビジョニングインスタンス | 基本単価 | 約30%高い（db.r7g.xlarge $0.553 → $0.719/時） |
| Aurora serverless | $0.12 / ACU-時 | $0.16 / ACU-時 |
| 向くワークロード | I/O比率が小さい処理 | I/O費用がAurora全体の**25%以上**。最大40%削減 |
| 切替ルール | I/O-Optimizedへ**30日に1回**切替可 | Standardへは**いつでも**切替可 |
| 切替時の停止 | NVMeベース（Optimized Readsなど）は再起動。Serverless・non-NVMeは無停止 | 同じ |

ドキュメントの判断基準は単純です。**I/O支出がAurora全体の25%を超えればI/O-Optimizedが有利**、それ未満ならStandardが有利です。設定はクラスター全体に適用され、30日制限があるので、まず概算を出してから切り替えます。直近1か月以内の切替は`StorageTypeNotAvailableFault`になり、次に切り替えられる時刻は`IOOptimizedNextAllowedModificationTime`で確認できます。

### 2.2 us-east-1の単価（2026年12月）

| クラス・容量 | Aurora Standard | Aurora I/O-Optimized |
|---|---|---|
| db.t4g.medium | $0.073 / 時 | $0.095 / 時 |
| db.r7g.large | $0.276 / 時 | $0.359 / 時 |
| db.r7g.xlarge | $0.553 / 時 | $0.719 / 時 |
| db.r7g.2xlarge | $1.106 / 時 | $1.437 / 時 |
| Aurora serverless 1 ACU | $0.12 / 時 | $0.16 / 時 |

ストレージは論理的な1コピー分だけ課金されます（ドキュメント：「3 AZに6複製でも支払いは1コピー分」）。自動バックアップは最新のクラスターボリュームサイズ（`VolumeBytesUsed`）まで無料で、保持期間（1〜35日）内のスナップショットも無料です。それ以外の手動スナップショットや保持期間を超えたバックアップはGB-月で課金されます。

### 2.3 損益分岐の計算とCLIでの切替

例としてライター・リーダー各1台（`db.r7g.xlarge` 2台）と1,000 GBのボリュームを考えます。I/O-Optimizedに変えると、まず毎月これだけ増えます。

- インスタンス差：2台 ×（$0.719 − $0.553）＝ $0.332/時 × 730時間 ≈ **$242**
- ストレージ差：1,000 GB ×（$0.225 − $0.10）＝ **$125**
- 合計増加：約**$367/月** → StandardのI/O単価$0.20/100万件で割ると約**18.4億I/O/月**が損益分岐です。

つまり月に10億件を超えるならI/O-Optimizedを本気で計算する価値があり、1億件程度ならStandardの方がずっと安いです。実際の判断はCost ExplorerのRDS費用明細で「I/Oリクエスト」の行の比率を見て、切替前後の見込みを計算し、30日制限を踏まえて一度に決めます。

```bash
# Aurora Standard -> I/O-Optimized（30日に1回）
aws rds modify-db-cluster \
  --db-cluster-identifier prod-orders \
  --storage-type aurora-iopt1 \
  --apply-immediately

# I/O-Optimized -> Aurora Standard（いつでも）
aws rds modify-db-cluster \
  --db-cluster-identifier prod-orders \
  --storage-type aurora \
  --apply-immediately
```

## 3. Aurora serverless — 0 ACU auto-pause、0〜384 ACU、一時停止を妨げる条件

### 3.1 名前と容量範囲

**Aurora Serverless v2は2026年4月に「Aurora serverless」へ改名されました。** APIの`ServerlessV2ScalingConfiguration`などの名前は残っており、旧Serverless v1は廃止された別製品です。容量単位は**ACU（Aurora Capacity Unit）**で、**1 ACU ≈ 2 GiBのメモリ＋それに見合うCPU・ネットワーク**です。スケーリングは**0.5 ACU単位**で起こり、新しいプラットフォーム版とエンジン版では**0〜384 ACU**、それ以前の版では0〜256 ACU（オートスケール初期版は0.5〜128 ACU）です。

| 容量範囲（ACU） | Aurora PostgreSQLの最低版 | Aurora MySQLの最低版 |
|---|---|---|
| 0.5–128 | 13.6+ · 14.3+ · 15.2+ · 16.1+ | 3.02.0+ |
| 0.5–256 | 13.13+ · 14.10+ · 15.5+ · 16.1+ | 3.06.0+ |
| 0–256（0 ACU含む） | 13.15+ · 14.12+ · 15.7+ · 16.3+ · 17.4+ · 18.3+ | 3.08.0+ |
| 0–384（0 ACU含む） | 14.23+ · 15.18+ · 16.14+ · 17.10+ · 18.4+ | 3.14.0+ · 8.4.10+ |

範囲はエンジン版と**プラットフォーム版**の低い方で決まります。プラットフォーム版は1（0–128）、2（0–256）、3（0–256、2より最大30%高速）、4（0–384、3より最大30%高速）で、プラットフォーム版4はソウルを含む26リージョンで使えます。クラスターの版は`ServerlessV2PlatformVersion`で確認します。2026年のAWSドキュメントは、serverlessのスケールダウンが以前より「最大15倍速い」と紹介しており、容量が大きいほど増減幅も大きくなります。

注意したいのは、**クラスター内のライターと各リーダーがそれぞれ自分のACUを持つ**ことです。合計容量は`インスタンス数 × ACU`で、課金はその時点で使っているACU-時の合計です。`ServerlessDatabaseCapacity`と`ACUUtilization`でインスタンスごとの容量を見ます。

### 3.2 0 ACU auto-pause — いつ止まり、どれくらいかかるか

最小容量を**0 ACU**にすると、そのクラスターで**auto-pause**が有効になります。ユーザー接続が一定時間なければインスタンスは自動で一時停止し、次の接続で自動的に再開します。停止中の**インスタンス料金は0**（ストレージ・バックアップは継続）で、`ServerlessV2Usage`は0になります。インスタンスの状態は「available」のままで、`CPUUtilization`・`ACUUtilization`は0と報告されます。

- **アイドルタイマー**：`ServerlessV2ScalingConfiguration`の`SecondsUntilAutoPause`。**最小300秒（5分）、最大86,400秒（24時間）**、未指定なら**300秒**。
- **再開時間**：通常**約15秒**。そのため公式ドキュメントは`connectTimeout`や`sslResponseTimeout`を15秒より長く設定するよう勧めています。
- **24時間を超えて停止していると**、Auroraはさらに深いスリープに入り、再開に**30秒以上**（インスタンス再起動相当）かかることがあります。丸1日以上アイドルが珍しくない環境では接続タイムアウトを30秒以上にします。
- **資格情報が誤った接続でもインスタンスは起きます。** また再開完了前に多数の接続が集中すると一部が失敗するので、接続リトライ（例：3回）を入れます。
- **停止中の動作**：Data APIリクエスト、パラメータグループ変更、クラスター変更、バックトラック、エンジンアップグレードは起動のきっかけになります。スナップショットの作成・削除は起こしません（クローンは元のライターを起こします）。`pg_cron`のようなエンジンの定期ジョブは、**停止中に予定時刻が来るとスキップ**されます。

```bash
# 新規クラスター：0〜32 ACU、10分アイドルで一時停止
aws rds create-db-cluster \
  --db-cluster-identifier dev-orders \
  --engine aurora-postgresql \
  --engine-version 18.7 \
  --serverless-v2-scaling-configuration MinCapacity=0,MaxCapacity=32,SecondsUntilAutoPause=600

# 既存クラスター：0〜64 ACU、1時間アイドルで一時停止
aws rds modify-db-cluster \
  --db-cluster-identifier dev-orders \
  --serverless-v2-scaling-configuration MinCapacity=0,MaxCapacity=64,SecondsUntilAutoPause=3600
```

最小容量を0.5以上にするとauto-pauseは無効になり、`SecondsUntilAutoPause`属性も消えます。再び0に戻すときはアイドル時間を新しく指定します。

### 3.3 auto-pauseできない条件

ドキュメントは「互換性のない機能と併用すると**エラーなしで**一時停止だけが起きなくなる」と警告しています。クラスターが0 ACUまで下がらないときは、まず次を確認します。

| 条件 | 理由・結果 |
|---|---|
| 最小容量が0.5 ACU以上 | auto-pause自体が無効 |
| ユーザー接続が開いている | パッチ・アップグレード中も止まらない。Aurora内部の疎通確認接続は活動に数えない |
| **RDS Proxy**が接続 | プロキシが各インスタンスへの接続を保つため、永久に起きている |
| **Global Database** | プライマリのライター（tier 0・1のリーダー含む）は活動を続ける。セカンダリのインスタンスはそもそも自動一時停止しない |
| PostgreSQLの**論理レプリケーション**が有効 | レプリケーション接続の確認でライターとtier 0・1のリーダーが起きている。tier 2〜15のリーダーは個別に停止できる |
| Redshiftの**zero-ETL**統合 | ライターとtier 0・1のリーダーが起きている |
| **Babelfish**を使用 | T-SQLポートの接続・活動もインスタンスを起こす |
| メンテナンス・アップグレード | 作業中は起こし、作業後は最低20分は再停止しない |

### 3.4 auto-pauseと高可用性設計

auto-pauseは「SLOが厳しくない開発・テスト、社内ツール、エージェントのようにアイドルが長いワークロード」向けの機能です。本番で使うなら、リーダーの**フェイルオーバー優先度（failover priority）**を活かします。

- ライターと**優先度0・1**のリーダーは**一緒に止まり、一緒に起きます**。Multi-AZで速いフェイルオーバーが要りつつ、アイドル時は両方0 ACUへ下げたい構成です。
- **優先度2〜15**のリーダーは個別に止められます。ライターとtier 0・1は起こしたまま、使わないリーダーだけ0 ACUにする混在設計です。
- リーダーエンドポイントへ接続すると、Auroraは止まっているリーダーを起こし、**先にライターを起こします**（リーダーが生きるにはライターが必要なため）。
- 停止中のフェイルオーバーでは、インスタンスを起こしてそのままライターへ昇格することがあります。
- IAM認証やSecrets Managerで資格情報を回すなら、起動の15〜30秒をトークンと接続タイムアウトの設計に入れます。

### 3.5 コスト感覚

us-east-1のStandard料金$0.12/ACU-時で1か月（730時間）を計算すると、平均**4 ACU**は$350.40、**2 ACU**は$175.20、**0.5 ACU**は$43.80です。参考までに同じリージョンのプロビジョニング`db.r7g.large`（2 vCPU・16 GiB）は$0.276 × 730 ≈ $201/月、`db.r7g.xlarge`（4 vCPU・32 GiB）は約$404/月です。トラフィックが波打つ、夜間に完全に止まるワークロードなら0 ACU停止が大きく効き、常に一定の負荷ならプロビジョニングやI/O-Optimizedの方が安くなることもあります。

## 4. 高可用性とフェイルオーバー — 優先度tier、CNAME・DNS、RDS Proxy、Advanced JDBC Wrapper

### 4.1 フェイルオーバーの動作と所要時間

ライターに問題が起きると、Auroraは**リーダーを新しいライターへ昇格**し（リーダーがいるとき）、リーダーがいなければ**同じAZに新しいインスタンスを復旧**します。

- リーダー昇格：「サービスは通常**60秒未満**、しばしば**30秒未満**で復旧」。中断中は読み書きが例外で失敗し、アプリケーションはリトライが必要です。
- 単一インスタンス復旧：同じAZでホストを復旧し、**通常10分未満**かかります。昇格よりずっと遅いです。
- クラスターエンドポイントは現在のライターを指す**CNAME**で、フェイルオーバー時に切り替わります。リーダーエンドポイントは昇格直後に一時的に新しいライターへ向くことがあります。
- 可用性のため、ドキュメントは**別AZにリーダーを最低1台**置くことを勧めています。

**昇格順はフェイルオーバー優先度（promotion tier）0〜15**で決まります。数字が小さいほど優先度が高いです。同じ優先度に複数いれば**最も大きいインスタンス**、サイズも同じなら任意の1台が昇格します。優先度はいつでも変更でき、変更してもフェイルオーバーは起きません。見落としやすい記述が1つあります。**フェイルオーバーの試行が5回失敗すると、以降は優先度tierを考慮しません。** tier 0に大きなリーダー、tier 1に別AZのリーダーを置くのが一般的です。

### 4.2 フェイルオーバーのタイムライン

```mermaid
sequenceDiagram
  participant App as アプリ
  participant EP as クラスターEP
  participant W as ライター
  participant R as 昇格対象リーダー
  App->>EP: 接続（CNAME解決）
  EP->>W: 接続
  W-->>App: 障害で切断
  Note over W,R: 優先度tierでリーダーを選択
  R->>R: 新ライターへ昇格
  Note over EP: CNAMEを新ライターへ
  App->>EP: 再接続（リトライ）
  EP->>R: 新ライターへ接続
  R-->>App: 正常応答（通常30秒前後）
```

### 4.3 アプリケーション側の準備 — DNS・TCP・リトライ

フェイルオーバー時間の半分はDBではなく、**クライアントが古いアドレスにしがみついている時間**です。AWSの「Fast failover with Aurora PostgreSQL」の推奨項目です。

- **JVMのDNSキャッシュ**：JavaはDNS結果をキャッシュします。`networkaddress.cache.ttl`を**1秒**、失敗問い合わせ用の`networkaddress.cache.negative.ttl`を**3秒**へ下げます。そうしないとCNAMEが変わってもJVMは古いIPへ接続し続けます。
- **TCP keepalive**：`tcp_keepalives_idle=1`、`tcp_keepalives_interval=1`、`tcp_keepalives_count=5`のような積極的な設定で、死んだ接続を数秒で検知します。JDBC URLでは`tcpKeepAlive=true`を付けます。
- **短い接続タイムアウト**：`loginTimeout=2`、`connectTimeout=2`、`cancelSignalTimeout=2`、`socketTimeout=60`のように短くして、1台のホストで長く待たないようにします。ただしServerless auto-pauseの再開（約15秒）を考慮し、Serverlessクラスターではもっと長くします。
- **マルチホストURL**：pgJDBCはホスト一覧と`targetServerType=primary`に対応します。`jdbc:postgresql://cluster:5432,cluster-ro:5432/db?targetServerType=primary&loginTimeout=2&connectTimeout=2&socketTimeout=60&tcpKeepAlive=true`のようにすると、クラスターとリーダーの両エンドポイントを試して新しいライターを見つけます。
- **リトライと冪等性**：フェイルオーバー中に実行中だったトランザクションは失敗します。コミット結果が不明な場合に備え、リクエストIDベースの冪等処理を置きます。
- **Cluster Cache Management（CCM）**：Aurora PostgreSQLは`apg_ccm_enabled=1`で**tier 0リーダーのバッファキャッシュをライターと同期**し、昇格直後のコールドキャッシュによる性能低下を抑えます。ライターと**同じインスタンスクラス**のリーダーを1台tier 0に置き、そのリーダーには**業務負荷を送らない**ようにします。Global Databaseのセカンダリクラスターでは非対応です。

```java
public final class AuroraDnsDefaults {
  static {
    // フェイルオーバー後に新しいライターを早く見つけるため、JVMのDNSキャッシュを短くする
    java.security.Security.setProperty("networkaddress.cache.ttl", "1");
    java.security.Security.setProperty("networkaddress.cache.negative.ttl", "3");
  }
  private AuroraDnsDefaults() {}
}
```

### 4.4 RDS ProxyとAWS Advanced JDBC Wrapper

フェイルオーバーをアプリケーション側で吸収する方法は3つです。

| 方式 | 短縮できるもの | 注意点 |
|---|---|---|
| クラスターエンドポイントのみ | CNAMEの切替は自動 | DNS TTL・JVMキャッシュ・短いタイムアウト・リトライを自分で実装。通常30〜60秒 |
| **RDS Proxy** | DNSキャッシュを迂回し、**アプリケーション接続を保持**してフェイルオーバー時間を**最大66%短縮** | 接続を保つのでServerlessの**auto-pauseが無効**になる。ピニング・アイドルタイムアウトの罠、DB vCPU基準の課金 |
| **Advanced JDBC Wrapper** | バックグラウンドでトポロジーを管理し、`failover2`プラグインで新ライターへ再接続 | ラッパーのJAR追加・JDBC URL変更。トポロジー照会のIAM権限が必要 |

**AWS Advanced JDBC Wrapper**は最新の**4.8.0**（2026年12月8日）があり、基盤ドライバーにpgJDBC 42.7.15を使います。`wrapperPlugins`を指定しないと**Failover Plugin v2（`failover2`）**が既定で有効になります。v2は接続ごとに監視せず、**別スレッドのトポロジーモニター**が新しいライターを確認して待機中の接続を起こします。新ライターを見つけた後30秒間は、より短い周期でトポロジーを更新します。

| パラメータ | 既定値・動作 |
|---|---|
| `wrapperPlugins` | `failover2`（未指定時の既定） |
| `failoverMode` | `strict-writer` — ライターを追い、新ライターへ接続。読み取り専用EPなら`reader-or-writer` |
| `failoverTimeoutMs` | `300000`（5分） — フェイルオーバー後の再接続を試す最大時間 |
| `clusterTopologyRefreshRateMs` | `30000` — 通常時のトポロジー更新間隔 |
| `clusterTopologyHighRefreshRateMs` | `100` — 新ライター検知後30秒間の高速更新間隔 |
| `failoverReaderHostSelectorStrategy` | `random` — リーダーへフェイルオーバーするときの選択戦略（2.4.0+） |
| `clusterInstanceHostPattern` | CNAME・カスタムドメイン接続では必須。無いとインスタンスホストを組み立てられない |

RDS Proxyのピニング・アイドルタイムアウト・`SELECT 1`の罠は[AWS Lambdaの実務設計 — RDS Proxy接続プール](/ja/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)で詳述し、階層ごとのタイムアウト設計は[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)にあります。

### 4.5 Spring・HikariCPの構成例

```java
@Configuration
class AuroraDataSourceConfig {

  @Bean
  DataSource dataSource() {
    HikariConfig config = new HikariConfig();
    config.setJdbcUrl(
        "jdbc:aws-wrapper:postgresql://prod-orders.cluster-xxxx.ap-northeast-2.rds.amazonaws.com:5432/orders"
            + "?wrapperPlugins=failover2"
            + "&failoverMode=strict-writer"
            + "&failoverTimeoutMs=300000"
            + "&clusterTopologyRefreshRateMs=30000"
            + "&connectTimeout=5&socketTimeout=60&tcpKeepAlive=true");
    config.setUsername("orders_app");
    config.setPassword(System.getenv("DB_PASSWORD"));  // 本番はSecrets Manager・IAM認証を使う
    config.setMaximumPoolSize(20);
    config.setConnectionTimeout(5_000);   // 既定30秒の代わりに5秒：死んだ接続を早く捨てる
    config.setValidationTimeout(2_000);
    config.setMaxLifetime(1_800_000);     // 30分：プールの接続を定期的に張り直す
    config.setKeepaliveTime(300_000);     // 5分：切れた接続を先に検知する
    return new HikariDataSource(config);
  }
}
```

HikariCPの`connectionTimeout`は「プールから接続を借りるときの待ち時間」なので、短くするとフェイルオーバー中のリクエストがすぐ失敗してリトライループへ移ります。`maxLifetime`はフェイルオーバーやエンドポイント変更後に古い接続が残らないよう短く（20〜30分）保ち、`keepaliveTime`はそれより短くします。ただし**Serverless auto-pause**のクラスターでは、`connectionTimeout`を再開時間（15秒、丸1日以上のアイドル後は30秒）より長くしないと、起動中に接続を諦めてしまいます。

## 5. Blue/Green Deployments — 論理レプリケーションのステージング、switchover、PostgreSQLの制約

### 5.1 Blue/Greenの役割

**Aurora Blue/Green Deployments**は本番環境（Blue）を別の同期されたステージング環境（Green）へ複製し、Greenでメジャー・マイナーのエンジンアップグレードやパラメータグループ変更を先に試す機能です。Auroraは**本番ボリュームをクローン**してGreenを作り、GreenボリュームにはGreen側の増分変更だけを保存します。Aurora PostgreSQLはこの同期に**論理レプリケーション**を使います。準備が整ったら**switchover**でGreenを新しい本番へ昇格し、このときのダウンタイムは**通常1分未満**です。Blue/GreenはAurora MySQL・Aurora PostgreSQL・Aurora Global Databaseでサポートされます。

### 5.2 switchoverの手順とタイムアウト

switchoverはGreenを手動で「Promote」するのとは違います。Promoteすると複製が切れ、デプロイは`Invalid configuration`になります。正規のswitchoverは次の順で進みます。

1. **ガードレール検査** — Greenの複製状態・遅延（タイムアウトに対する許容範囲）・書き込み中・Kerberos、Blueの外部複製・長時間の書き込み・長時間のDDL・未対応のPostgreSQL変更（DDL・ラージオブジェクト）
2. 両環境で**新しい書き込みを停止**
3. 両環境の**接続を切って新規接続を遮断**
4. Greenの複製が追いつくまで待機
5. **名前を入れ替え** — Greenのクラスター・インスタンス・エンドポイントがBlueの名前を引き継ぎ、Blueには`-old1`などの接尾辞が付く
6. 両環境で接続を許可
7. 新しい本番環境で書き込みを許可

- **タイムアウト**：`--switchover-timeout`は**30〜3,600秒**、既定値**300秒（5分）**。超過や途中停止では**どちらの環境にも変更を残さずロールバック**されます。
- switchover後、Blueは**読み取り専用**になり、Blue/Greenデプロイを削除するまで書き込みはできません。ロールバックが必要なら新しいデプロイを作ります（Blueを昇格して戻すことはできません）。
- **PITR履歴がリセットされます。** Greenは独自のリソースIDを保つため、新しい本番クラスターの復旧可能時点は**Greenを作成した時点**からです。切替前へ戻すには`-old1`になったBlueクラスターを復旧期間の分だけ残します（残す間は課金されます）。
- RDS Proxyを使うとプロキシが切替を検知してGreenへ自動ルーティングし、switchover中にBlueが読み取り専用になる間、PostgreSQLは`AdminShutdown: terminating connection due to administrator command`を返すので、アプリケーションのリトライが必要です。

```bash
# Blue/Greenデプロイ作成（Greenを18.7＋新パラメータグループへ）
aws rds create-blue-green-deployment \
  --blue-green-deployment-name orders-pg18-upgrade \
  --source arn:aws:rds:ap-northeast-2:123456789012:cluster:prod-orders \
  --target-engine-version 18.7 \
  --target-db-cluster-parameter-group-name prod-orders-pg18

# switchover（タイムアウト600秒、既定300秒）
aws rds switchover-blue-green-deployment \
  --blue-green-deployment-identifier bgd-xxxx \
  --switchover-timeout 600
```

### 5.3 Aurora PostgreSQLの制約

Blue/Greenの複製はPostgreSQLの論理レプリケーションなので、**Blueでスキーマを変えるとGreenの同期が壊れます**。ドキュメントはこの状態を`Replication degraded`と呼び、デプロイとGreenのデータベースを**削除して作り直す**必要があると明記しています。

| 制約 | 動作・対応 |
|---|---|
| DDL（`CREATE TABLE`・`CREATE SCHEMA`など） | Greenへ複製されない → `Replication degraded`、switchover遮断。デプロイ中のDDLは禁止 |
| DCL（`GRANT`・`REVOKE`など） | 同じ理由で遮断 |
| ラージオブジェクト | 開始時点のものだけコピー。以後の作成・変更は`Replication degraded` |
| シーケンスの`NEXTVAL` | 同期されない。switchover時にGreenのシーケンスをBlueに合わせて進めるため、数十万個あるとタイムアウトの可能性 → タイムアウトを延長 |
| マテリアライズドビュー | Greenでは自動更新されない。switchover後に手動で`REFRESH`。旧版（13.20・14.17・15.12・16.8・17.4未満）はBlueの更新をDDLとみなして遮断 |
| PKのないテーブル | `UPDATE`・`DELETE`を複製できない。PKを置くか`REPLICA IDENTITY FULL`（性能低下） |
| 適用スレッド | Greenの論理適用は**単一スレッド**。書き込みの多い処理では遅延・失敗の可能性 |
| Unloggedテーブル | `rds.logically_replicate_unlogged_tables=1`のときだけ複製。作成後の値変更は禁止 |
| 拡張 | `pg_partman`・`pglogical`・`pgactive`はBlueで無効、`pg_cron`はGreenで無効、`apg_plan_mgmt`のベースライン取得はGreenで`off` |
| パーティション | 既存パーティションは複製されるが、**新しいパーティションの作成は非対応** |
| 自己管理の論理レプリケーション | Blueが外部の論理発行元・購読元なら遮断 |
| 共通 | 停止・起動不可、マスターパスワードのSecrets Manager管理は非対応、Auto Scalingポリシーはコピーされない |

### 5.4 変更内容に応じた使い分け

```mermaid
flowchart TB
  A["本番の変更"] --> B{"何を変える？"}
  B -->|"メジャー版・パラメータ"| C["Blue/Greenデプロイ"]
  B -->|"スキーマDDL"| D["Expand-Contract<br/>無停止マイグレーション"]
  C --> E{"DDL・ラージオブジェクト<br/>変更はない？"}
  E -->|"ない"| F["Greenを同期・検証<br/>低負荷時にswitchover"]
  E -->|"ある"| G["制約を除去して再作成<br/>別の手段へ"]
  F --> H["切替は通常1分未満<br/>失敗時は自動ロールバック"]
```

メジャーバージョンのアップグレードのように**ロールバックしにくい変更**にはBlue/Green、カラム追加やインデックス入れ替えのように**オンラインで段階的に進められる変更**にはExpand-Contractが向きます。後者は[無停止スキーママイグレーションの実務](/ja/posts/zero-downtime-schema-migration/)で扱いました。アップグレード前のバックアップ・PITR設計は[PostgreSQLのバックアップ・PITRと災害対策](/ja/posts/postgresql-backup-pitr-dr-design/)にあります。Aurora PostgreSQLにはin-placeのメジャーアップグレードもありますが、アップグレード中の書き込み停止があり、Blue/Greenのように事前検証しにくいです。

## 6. 書き込み拡張 — Global Database・Limitless・DSQL、トラブルシューティング、チェックリスト12項目

### 6.1 3つの選択肢

Auroraの基本クラスターは**ライター1台**が書き込みを担います。書き込みをもっと必要とする、あるいはリージョンをまたぐ必要があるとき、選択肢は3つです。

| 選択肢 | 解決すること・制約 |
|---|---|
| **Aurora Global Database** | リージョン間複製・災害対策・ローカル読み取り。セカンダリリージョン最大**10個**、セカンダリあたりリーダー最大16台。書き込みはプライマリのみ（またはwrite forwarding） |
| **Aurora PostgreSQL Limitless Database** | 単一リージョン内で**シャーディングにより書き込み・保存の限界を拡張**。DBシャードグループ（ルーター・シャード）、16〜6144 ACU。PostgreSQL 16.4・16.6専用 |
| **Aurora DSQL** | サーバーレス・分散・Active-Active SQL。別製品（PostgreSQL 16互換のワイヤープロトコル）。OCC・1トランザクション3,000行・拡張（extension）非対応 |

### 6.2 Global Database — リージョン間複製とwrite forwarding

- **構成**：プライマリリージョンのDBクラスター1つ＋**最大10個のセカンダリリージョン**クラスター。複製はDBエンジンではなく**ストレージ層**で行われ、遅延は通常**1秒未満**です。プライマリへの影響は小さいです。
- **読み取り拡張**：セカンダリクラスターは最大**16台**のリーダーを置けます（単一クラスターの15台より1台多い）。セカンダリでAurora serverlessリーダーを使うと容量が柔軟になります。
- **グローバルライターエンドポイント**：常にプライマリのライターを指し、switchover・failover後に新しいプライマリリージョンへ自動で切り替わります。
- **switchover（計画切替）**：以前の名称は「managed planned failover」。両側の同期を待ってから切り替えるので**RPOは0**。Aurora PostgreSQL 16.8・15.12・14.17・13.20以降では読み書きの復旧が通常**30秒未満**です。同じメジャー・マイナー版が必要です（パッチレベルは互換表による）。
- **failover（計画外障害）**：RPOは**秒単位**で、実際のデータ損失は複製遅延の分です。Aurora PostgreSQLは`rds.global_db_rpo`パラメータでRPOの上限を設定・追跡できますが、値を厳しくするとプライマリのトランザクション処理に影響することがあります。プライマリとセカンダリのマイナー版が違ってもマネージドフェイルオーバーが可能で、フェイルオーバー後に他のクラスターを新しいプライマリの版へ揃えます。
- **write forwarding**：セカンダリが受け取った書き込みをプライマリへ転送します。**既定では無効**で、セカンダリごとに有効にします（無停止）。Aurora PostgreSQLは16以上の全マイナー、15.4+、14.9+で対応します。書き込みはセカンダリの**リーダーエンドポイント**へ送り、read-after-write一貫性が必要な場合向けのlocal write forwardingもあります。`GlobalWriteForwardingStatus`が`enabled`かで確認します。
- **監視**：`aurora_global_db_instance_status()`の`visibility_lag_in_msec`とCloudWatchの`AuroraGlobalDBReplicationLag`でリージョン間遅延を見ます。

```bash
# セカンダリクラスター（例：東京）でwrite forwardingを有効にする
aws rds modify-db-cluster \
  --db-cluster-identifier orders-tokyo \
  --enable-global-write-forwarding
```

### 6.3 Limitless Database — DBシャードグループとシャーディング

**Aurora PostgreSQL Limitless Database**は2024年10月31日にGAした水平スケーリング（シャーディング）機能です。通常クラスターのライター・リーダーではなく、**DBシャードグループ（DB shard group）**というコンテナの中に**ルーター**と**シャード**が入ります。

- **シャード**：データの一部を保存するAurora PostgreSQLインスタンス。**ルーター**：クライアント接続を受け、SQLを解析してシャードへ送り、結果を集約し、**分散トランザクション**を管理するノード。クライアントはクラスターエンドポイントにだけ接続します（既定DBは`postgres_limitless`）。
- **容量**：最小**16 ACU**、最大**16〜6144 ACU**（それ以上はAWSへ申請）。最大容量を決めると初期のルーター・シャード数が決まります — 16〜400 ACUはルーター2＋シャード2、2301〜6144 ACUはルーター8＋シャード16（計24ノード）。作成後に最大容量を変えてもノード数は変わらず、**シャード分割とルーター追加**はSQL関数で行います（シャードの統合は不可）。
- **制約**：クラスターあたりDBシャードグループ1つ、リージョンあたり最大5つ。**Aurora I/O-Optimizedのみ**対応。Enhanced Monitoring・Performance Insights（保持31日以上）・CloudWatch Logsへのエクスポートが必須です。RDS Proxy・Global Database・Blue/Green・Secrets Manager・AWS Backup・Data APIなどは非対応です。
- **テーブルの種類**：既定の**standard**（1シャードに保存、分散されない）、**sharded**（シャードキーのハッシュで分散、PK・ユニークキーにシャードキーが必須）、**reference**（全シャードに完全コピー、国やコードのような小さい基準データ）、同じシャードキーで明示的にまとめる**collocated**テーブルです。シャードキーは**UPDATEできません** — 変えるには削除して再作成します。分離レベルはserializable非対応で、repeatable read・read committed・read uncommittedのみです。

```sql
-- シャードグループの構成確認（ルーター・シャード）
SELECT * FROM rds_aurora.limitless_subclusters;

-- tenant_idでハッシュシャーディングする注文テーブル（PKにシャードキーを含む）
BEGIN;
SET LOCAL rds_aurora.limitless_create_table_mode = 'sharded';
SET LOCAL rds_aurora.limitless_create_table_shard_key = '{"tenant_id"}';
CREATE TABLE orders (
  tenant_id bigint      NOT NULL,
  order_id  bigint      NOT NULL,
  total     numeric(12,2) NOT NULL,
  PRIMARY KEY (tenant_id, order_id)
);
COMMIT;

-- ordersと同じシャードキーでcollocateし、シャード内で結合できるようにする
BEGIN;
SET LOCAL rds_aurora.limitless_create_table_mode = 'sharded';
SET LOCAL rds_aurora.limitless_create_table_shard_key = '{"tenant_id"}';
SET LOCAL rds_aurora.limitless_create_table_collocate_with = 'orders';
CREATE TABLE order_items (
  tenant_id bigint NOT NULL,
  order_id  bigint NOT NULL,
  sku       text   NOT NULL,
  qty       int    NOT NULL,
  PRIMARY KEY (tenant_id, order_id, sku)
);
COMMIT;

-- 全シャードへコピーされるreferenceテーブル
BEGIN;
SET LOCAL rds_aurora.limitless_create_table_mode = 'reference';
CREATE TABLE countries (code char(2) PRIMARY KEY, name text NOT NULL);
COMMIT;
```

```bash
# DBシャードグループ作成（最大1,000 ACU → ルーター4・シャード6）
aws rds create-db-shard-group \
  --db-shard-group-identifier prod-orders-shard \
  --db-cluster-identifier prod-orders-limitless \
  --max-acu 1000 \
  --min-acu 16
```

シャードキーの選び方はインデックス設計と同じ感覚が要ります — 結合やトランザクションがシャードキーを一緒に使わないと、ルーターがシャード間を行き来して遅くなります。B-Treeの列順やカバリングインデックスの原則は[PostgreSQLのインデックス実務設計](/ja/posts/postgresql-index-design/)にまとめています。

### 6.4 Aurora DSQL — サーバーレスActive-Active SQL

**Aurora DSQL**はAuroraクラスターとは別の**サーバーレス分散SQLサービス**です。PostgreSQL 16互換のワイヤープロトコル（v3.0+）を使うので、psql・pgJDBC・Hibernateなどの既存クライアントが接続できます。2025年5月27日にGA、**ソウルリージョンは2025年7月3日**から利用できます。2026年12月時点で急速に変わった点を表にまとめます。

| 項目 | 2026年12月時点 |
|---|---|
| 可用性SLA | 単一リージョン**99.99%**、マルチリージョン**99.999%** |
| ストレージ | クラスターあたり最大**256 TiB**（2025年11月19日に128 TiBから倍増） |
| 同時実行 | **楽観的同時実行制御（OCC）**、分離レベルは**Repeatable Read固定**。競合時はロック待ちではなく直列化エラー → **リトライが必要** |
| トランザクション上限 | 1トランザクションで**3,000行**の変更（`INSERT`・`UPDATE`・`DELETE`）、DDLは1文、DDLとDMLは別トランザクション |
| 接続・スキーマ | 接続は**1時間**でタイムアウト。既定DBは`postgres`1つ、UTF-8、**Cコレーション**、UTC。スキーマは最大1,000個（2026年12月16日、以前は10個） |
| SQL機能 | PL/pgSQL（2026年11月19日）、**トリガー**（12月17日）、SAVEPOINT（12月16日）、部分インデックス（9月）、外部キー対応。**拡張（extension）は非対応**、一時テーブル・`SERIAL`は非対応（`IDENTITY`・シーケンスを使う） |
| 運用機能 | PITR最大**35日**（2026年12月10日、既定は無効）、CDC→KinesisがGA（2026年7月）、監査ログ（11月18日）、3リージョンピアクラスター（12月17日、witnessなし） |
| 性能 | 2026年11月19日のストレージ層改善で**書き込みスループット最大+50%**。常に増加するPK（タイムスタンプ・UUIDv7・ULID）の表で効果が大きい |
| 料金 | us-east-1 **$8/100万DPU**、ストレージ$0.33/GB-月（ソウルは$10/100万DPU）。月10万DPU＋1 GBが無料。アイドル時は0へ縮小 |

DSQLの課金単位**DPU**は`ComputeDPU + ReadDPU + WriteDPU`（＋マルチリージョン書き込み`MultiRegionWriteDPU`、CDC`StreamDPU`、監査`AuditDPU`）の合計です。書き込みは`max(バイト, 1,024) × 0.00004883`、読み取りは`max(バイト, 2,048) × 0.00000183105`で計算され、失敗したトランザクションも課金されます。PKを無作為なUUIDにするとホットパーティションが減り、OCCの競合とコストが一緒に下がります。2026年11月の改善以降は、時刻順のPKでも書き込み性能が大きく上がりました。

```sql
CREATE TABLE orders (
  id          uuid PRIMARY KEY,
  customer_id uuid          NOT NULL,
  total       numeric(12,2) NOT NULL,
  created_at  timestamptz   NOT NULL DEFAULT now()
);

-- DSQLは通常のCREATE INDEXではなく、非ブロッキングの非同期インデックス作成を使う
CREATE INDEX ASYNC orders_customer_idx ON orders (customer_id);
```

### 6.5 書き込み拡張の意思決定

```mermaid
flowchart TB
  A["書き込み・リージョン要件"] --> B{"単一リージョンの<br/>ライターが限界？"}
  B -->|"いいえ"| C{"マルチリージョン読取・<br/>災害対策が必要？"}
  B -->|"はい"| D{"PostgreSQLの<br/>制約を許容できる？"}
  C -->|"はい"| G["Aurora Global Database<br/>最大10個のセカンダリ"]
  C -->|"いいえ"| H["Aurora PostgreSQL<br/>ライター1 + リーダー15"]
  D -->|"いいえ"| L["Limitless Database<br/>シャードグループ・ハッシュ"]
  D -->|"はい"| S["Aurora DSQL<br/>OCC・3,000行"]
```

まとめると、**リージョン間の読み取り・DR**が目的ならGlobal Database（write forwardingもあるが、書き込みはプライマリを経由するので遅延が付く）。**単一リージョンの書き込み限界**を超えつつPostgreSQL 16の同じエコシステムを保つならLimitless。**新しいサービスでスキーマが単純**（拡張・一時テーブル・`SERIAL`なしで設計できる）で、マルチリージョンActive-Active・無停止を求めるならDSQLが候補です。

### 6.6 症状別トラブルシューティング

| 症状 | よくある原因・対応 |
|---|---|
| 初回接続が15〜30秒止まって成功 | Serverless auto-pauseの再開中。`connectTimeout`・`sslResponseTimeout`を15秒以上（丸1日アイドル後は30秒以上）にし、接続リトライ3回 |
| Serverlessが0 ACUへ下がらない | RDS Proxy・Global Database・論理レプリケーション・zero-ETL・Babelfish・最小容量>0。0 ACU設定とタイマーを確認 |
| フェイルオーバー後も古いライターへ接続 | JVMのDNSキャッシュ（`networkaddress.cache.ttl`）や長いTTL。1秒にしてWrapper・Proxyを適用 |
| フェイルオーバーが1分超、または10分近い | リーダーがなく単一インスタンス復旧中（通常10分未満）、または5回失敗でtier無視。AZ分散のリーダーを確認 |
| フェイルオーバー直後に性能低下 | 昇格したリーダーのバッファキャッシュが空。Cluster Cache Management（`apg_ccm_enabled=1`）を検討 |
| Blue/Greenが`Replication degraded` | デプロイ中のDDL・DCL・ラージオブジェクト変更。デプロイとGreenを削除して再作成 |
| switchoverがタイムアウト | シーケンスが数十万個、または複製遅延。`--switchover-timeout`を延ばして再試行 |
| I/O費用が急増 | I/O比率が25%を超えていないか確認し、I/O-Optimizedを検討（30日に1回の切替制限） |
| ボリュームが埋まる | 256 TiB・テーブル32 TiBの上限。`AuroraVolumeBytesLeftTotal`・`VolumeBytesUsed`を確認し、大きなオブジェクトを整理 |
| Limitlessのクエリが遅い | シャードキーのない結合・集計。collocationやシャードキーを含む結合へ変更。シャードキーはUPDATE不可 |
| DSQLで直列化エラー | OCCの競合。トランザクションをリトライし、ホットキーを分散（無作為PK）、短いトランザクションに |
| DSQLのトランザクション上限エラー | 3,000行・DDL 1文の制限。バッチを分けてコミット。`CREATE INDEX ASYNC`・`DELETE`を使用 |

### 6.7 実務チェックリスト12項目

1. ライターとリーダーを**3つのAZに分散**し、別AZにリーダーを最低1台置いた。
2. フェイルオーバー優先度（tier 0〜15）を役割ごとに決め、同順位は**大きいインスタンス**が昇格し、5回失敗後はtierが無視されることを知っている。
3. アプリケーションはクラスター・リーダーエンドポイントだけを使い、インスタンスエンドポイントをハードコードしていない。
4. JVMの`networkaddress.cache.ttl=1`・`negative.ttl=3`、TCP keepalive、5秒以下のconnectTimeoutでフェイルオーバー再接続を準備した。
5. RDS ProxyまたはAdvanced JDBC Wrapper（`failover2`）でフェイルオーバーを吸収し、失敗したトランザクションの**リトライ・冪等性**を用意した。
6. I/O支出の比率からStandard/I/O-Optimizedを決め、**30日に1回**の切替制限とNVMeインスタンスの再起動有無を確認した。
7. Serverlessなら、最小エンジン版・プラットフォーム版で望むACU範囲（0〜256または0〜384）が出ることを確認した。
8. auto-pauseを有効にする前に、RDS Proxy・Global Database・論理レプリケーション・zero-ETL・Babelfishなど**一時停止を妨げる機能**がないか点検した。
9. auto-pause環境では接続タイムアウトを再開時間より長く（15秒以上、丸1日以上のアイドル後は30秒以上）し、接続リトライを入れ、`pg_cron`のジョブがスキップされうることを承知している。
10. Serverlessの最小ACUはワーキングセットがバッファプールに残る値に決め（0 ACUはSLOの緩い環境だけ）、`ServerlessDatabaseCapacity`・`ACUUtilization`を監視する。
11. Blue/Greenの前にDDL・DCL・ラージオブジェクト・シーケンス・`pg_partman`/`pg_cron`の制約を確認し、**PITR履歴がGreen作成時点からやり直し**になるためBlueを復旧期間の分だけ残した。
12. マルチリージョン・書き込み限界に応じて、Global Database（セカンダリ最大10、switchoverはRPO 0）・Limitless（16〜6144 ACU、シャードキーをPKに含む）・DSQL（OCC、3,000行、拡張非対応）のどれを制約込みで選ぶか決めた。

### 6.8 まとめ

Aurora PostgreSQLの運用課題は、おおむね3つの数字に還元されます — **クォーラム（4/6・3/6）**、**フェイルオーバー時間（通常30秒、60秒未満）**、そして**ACU（0〜384、0 ACUなら15秒で再開）**です。ストレージが分離していると知っていれば、「リーダーを増やしてもコピーなしで付く理由」と「単一インスタンスが落ちると10分かかる理由」が同じ絵から説明でき、I/O-Optimized・auto-pause・Blue/Green・Limitless・DSQLの条件も、それぞれ「何を外す代わりに何を払うか」として読めます。今日見るべき指標は、`aurora_replica_status()`の`replica_lag_in_msec`、`ACUUtilization`、そしてCost ExplorerのI/Oリクエスト比率です。
