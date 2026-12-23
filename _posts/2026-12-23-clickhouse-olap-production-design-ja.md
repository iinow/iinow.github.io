---
layout: post
title: "ClickHouse 実践設計 — MergeTree の ORDER BY、ReplacingMergeTree・FINAL、Materialized View、PostgreSQL CDC まで"
summary: "ClickHouse 26.8 LTS を基準に、MergeTree の ORDER BY と PARTITION BY、ReplacingMergeTree と FINAL、増分・リフレッシュ可能マテリアライズドビュー、async_insert と PostgreSQL CDC まで整理します。"
image: /img/og/clickhouse-olap-production-design-ja.png
image_alt: "ClickHouse 実践設計 — MergeTree の ORDER BY、ReplacingMergeTree・FINAL、Materialized View、PostgreSQL CDC まで"
category: 開発
lang: ja
ref: clickhouse-olap-production-design
permalink: /ja/posts/clickhouse-olap-production-design/
---

<dl class="facts">
  <div><dt>安定版</dt><dd class="long">26.12.4</dd></div>
  <div><dt>LTS</dt><dd class="long">26.8.73</dd></div>
  <div><dt>グラニュール</dt><dd class="long">8,192 行</dd></div>
  <div><dt>正確な読み取り</dt><dd class="long">FINAL</dd></div>
</dl>

ClickHouse は行をその場で書き換える OLTP データベースではなく、列ごとに整列して積み上げた**不変のパート（part）**をバックグラウンドでマージしながら読む OLAP データベースです。PostgreSQL ではインデックスを張って `UPDATE` を実行すれば済みますが、ClickHouse では同じ要求をテーブルエンジン、ソートキー、パーティションキー、取り込み経路という四つの設計判断に解きほぐす必要があります。この設計を誤ると、データが少し増えただけで `Too many parts` が出て、`FINAL` を付けたダッシュボードがテーブル全体を読み、CDC で複製した行が `FINAL` の後ろでも二重に見えます。

2026 年 12 月 22 日時点の最新安定版は `v26.12.4.14-stable`、長期サポート版は `v26.8.73.10-lts` です。26.8 LTS は 2026 年 8 月 27 日に出たバージョンで、この記事の基準です。あわせて、26.11 で既定になったコストベースの JOIN オプティマイザ、`INSERT ... RETURNING`、Vortex ファイル形式、そして 26.8 の `max_insert_threads = auto` や Atomic `POPULATE` のようにアップグレードで挙動が変わる項目を整理します。

この記事は、本番に載せる前に決めておくべき設計を六つの観点で扱います。

1. OLTP と異なる ClickHouse の構造 — 不変パートとバックグラウンドマージ、26.8 LTS・26.11・26.12 の変化
2. MergeTree の `ORDER BY`・`PRIMARY KEY`・`PARTITION BY` 設計原則
3. `ReplacingMergeTree` と `FINAL`、ソフト削除の実践設計
4. Materialized View — 増分 MV と Refreshable MV、`Summing`・`AggregatingMergeTree`
5. 取り込み戦略 — バッチ、`async_insert`、Kafka、PostgreSQL CDC
6. 運用トラブルシューティング — `Too many parts`、`EXPLAIN ESTIMATE`、`system.parts` の点検とチェックリスト

## 1. OLTP と異なる ClickHouse の構造と 26.8 LTS / 26.11〜26.12 の変化

### 1.1 不変パート、グラニュール、バックグラウンドマージ

`MergeTree` 系テーブルは、`INSERT` ごとに新しいパートをディスクに作ります。パート内の行は `ORDER BY` で整列され、パートは `index_granularity`（既定 8,192 行）単位の**グラニュール**に分かれます。基本インデックスは行ごとではなくグラニュールの先頭行ごとに印（マーク）を置く**疎インデックス**なので、数十億行のテーブルのインデックスもメモリに収まります。代わりに、読む範囲の両端で最大二グラニュール分の余分な行を余分に読むことがあります。

`INSERT` が作ったパートは、バックグラウンドのマージがより大きなパートにまとめます。このマージは非同期で、いつ終わるかの保証はありません。そのため `ReplacingMergeTree` の重複排除のように「マージがやってくれること」は最終的な一貫性しか提供しません。一方でパーティションはパートとともにデータ管理の単位になります。異なるパーティションのパートはマージされないので、パーティションを細切れにするとマージがパーティション内だけで起き、パートが溜まりやすくなります。

```mermaid
flowchart TD
  A["INSERT ブロック<br/>ソートキーで整列"] --> B["新しいパート<br/>ディスクへ書き込み"]
  B --> C["バックグラウンドマージ<br/>同一パーティション内のみ"]
  C --> D["大きなパート<br/>8,192 行のグラニュール"]
  D --> E["SELECT<br/>疎インデックスでグラニュールをスキップ"]
  B -.-> F["増分 MV のトリガー<br/>新しいブロックだけ変換"]
  F --> G["対象テーブル<br/>Summing · AggregatingMergeTree"]
```

### 1.2 26.8 LTS — アップグレード前に挙動が変わるもの

26.8 は LTS なので、本番クラスタは長くこのバージョンに留まります。新機能より先に、既定値の変更と後方互換性のない項目を見るべきです。

| 変更 | 内容 | 運用への影響 |
|---|---|---|
| `max_insert_threads` の既定値 | `1` → `auto`（サーバの CPU コア数、メモリ逼迫時は縮小） | `INSERT SELECT` と条件を満たす通常の `INSERT` が並列化されます。パート数と行順が変わりうるため、旧挙動が必要なら `max_insert_threads = 1` か `compatibility` を 26.8 未満に |
| Atomic `POPULATE` | `CREATE MATERIALIZED VIEW ... POPULATE` が既定（`materialized_views_populate_atomically = 1`）で、ソースに短い排他ロックをかけ購読とスナップショットを同時に取ります | 同一サーバの同時 `INSERT` が欠落も重複もなく一度だけ届きます。ローカルの INSERT 経路に限られ、別レプリカや `Distributed` 経路は対象外。`POPULATE` と `TO` の併用も可能に |
| `run_query_in_background` | `SETTINGS run_query_in_background = 1` で空の結果をすぐ返し、接続が切れても最後まで実行 | `INSERT ... SELECT`、`CREATE TABLE ... AS SELECT`、`POPULATE` などの長時間処理向け。結果は破棄され、`query_id` を `system.processes`・`system.query_log` で追跡 |
| 適応型の並列 `GROUP BY` | `enable_adaptive_aggregator` が既定で有効。スレッドごとのハッシュテーブルを凍結し、まれなキーはバケットに送って後で一度だけ集計 | データ分布に応じてマージ型と分割型を混ぜます。GROUP BY + ORDER BY + LIMIT の融合最適化も同梱 |
| 文字列キーの集計 | `enable_packed_string_keys_in_aggregation` が既定で有効。単一 `String` キーに 16 バイトの圧縮参照（11 バイトまでインライン）を使用 | 多くは速くなりますが、11 バイトを超えるキーがごく少ない種類のときは旧方式が勝つことがあります |
| 列統計の自動作成 | 小さなテーブルは `INSERT` 時に統計を作成（`materialize_statistics_on_insert_max_table_size` の既定 25 GiB） | コストベース JOIN オプティマイザが、載せたばかりのディメンションテーブルの推定値をすぐ使えます |
| IEJoin | `join_algorithm` に `ie_join` を追加。不等号二つによる区間・範囲の JOIN がフィルタ付き CROSS JOIN ではなく整列ベースで実行 | 20 万 × 20 万の区間 JOIN が 112 秒から 1.06 秒に縮んだ例がリリース資料にあります |
| `X-ClickHouse-Format` | このヘッダがクエリ文字列の `FORMAT` 句を上書き | 出力形式を強制する HTTP プロキシやツールに影響しうる |
| `JSONEachRow` の数値 `DateTime` | 引用符のない `DateTime`・`DateTime64` の数値を Unix タイムスタンプとして解釈 | 以前は `DateTime64` に整数を入れるとスケール済みの生値として読まれ 1970 年代台に見えました。引用符付き文字列と ClickHouse の出力は影響なし |
| `AggregatingMergeTree` のスキーマ検証 | ソートキーにも集約状態（`AggregateFunction`・`SimpleAggregateFunction`）にも当たらない列を作成時に拒否 | そうした列はマージ時に任意の値へ畳まれ、誤った結果を出していました。旧挙動は `allow_dimensions_outside_sorting_key = 1` |
| 統合 INSERT 重複排除ハッシュ | 同期・非同期 INSERT が同じハッシュを使います。`insert_deduplication_version` に旧値が残るとサーバが起動しない | ローリングアップグレードでは `compatible_double_hashes` を先に通す手順が文書化されています |

### 1.3 26.11 と 26.12 — 既定になったコストベース JOIN と `INSERT ... RETURNING`

26.11 は JOIN 順序をコストで選ぶオプティマイザを既定で有効にしました。DPsub という動的計画法で最大 10 テーブルの結合木を比べ、10 を超えると従来の貪欲法に戻ります。`LEFT`・`RIGHT`・`FULL` と `SEMI`・`ANTI` の JOIN も結果が変わらない範囲で並べ替え、そのための競合検出器が入りました。同じリリースで `INSERT ... RETURNING` が追加され、入ってくるバッチについて `DEFAULT`・`MATERIALIZED` で埋められた値まで含めた要約を同じクエリで受け取れます。`RETURNING` 内の `FROM テーブル` は既存テーブルではなく、今回入れるバッチを指します。Vortex 列指向ファイル形式の読み書きもこのバージョンに入りました。

12 月 22 日時点の各ラインの最新パッチは次のとおりです。

| ライン | 最新リリース | 備考 |
|---|---|---|
| 26.12 | `v26.12.4.14-stable`（2026-12-22） | 最新安定版 |
| 26.11 | `v26.11.28.15-stable`（2026-12-22） | コストベース JOIN オプティマイザ、`INSERT ... RETURNING`、Vortex |
| 26.10 | `v26.10.38.16-stable`（2026-12-22） | 安定版ライン |
| 26.8 | `v26.8.73.10-lts`（2026-12-22） | 26.8 LTS の初回リリースは 2026-08-27。この記事の基準 |
| 26.3 | `v26.3.83.10-lts`（2026-12-22） | 前の LTS ライン |

## 2. MergeTree の `ORDER BY`・`PRIMARY KEY`・`PARTITION BY` 設計原則

### 2.1 疎インデックスは「先頭の列」を二分探索する

基本インデックスはグラニュールの先頭行の値だけを保存します。`ORDER BY (tenant_id, event_time, event_id)` なら、インデックス項目は各グラニュールの先頭行の `(tenant_id, event_time, event_id)` タプルです。複数列のキーでは、ClickHouse は先頭の列を二分探索で探し、後続の列は先頭列の同じ値の区間の中を一般的な除外検索（generic exclusion search）で絞り込みます。したがって、

- **カーディナリティの低い列を先頭に置きます。** `tenant_id` や `status` のように値の種類が少ない列が先頭にあると、同じ値が長く続いて区間を大きく飛ばせ、圧縮率も上がります。逆に一意な `event_id` を先頭にしても、各値が一度しか現れないので範囲を絞る利点はほとんどありません。
- **クエリでよく絞り込む列が先頭に来る必要があります。** `WHERE tenant_id = ...` は先頭列で素早く絞れますが、`WHERE event_time = ...` だけではインデックスをほとんど使えません。
- **行を一意に決める列は末尾に付けます。** PostgreSQL の主キー `id` はソートキーの末尾の接尾辞にするのが定石です。二番目以降の列は先頭列よりスキップ効果が小さいからです。
- ソートキーが長いと INSERT の性能とメモリ使用量が悪化しますが、キーに列を足すこと自体が SELECT を遅くするわけではありません。効く列だけを残します。
- `Nullable` 列をキーに使うのは文書が強く勧めていません（`allow_nullable_key` を有効にする必要があり、NULL は `NULLS_LAST` で並びます）。`ORDER BY tuple()` でキーなしのテーブルも作れますが、整列とインデックスの利点をすべて捨てる選択です。

`PRIMARY KEY` を `ORDER BY` と別に書くこともできます。`ORDER BY` はパート内の整列とインデックスの基準、`PRIMARY KEY` はインデックス項目をどこまで保存するかを決めます。通常は同じにしておけばよく、変える場合は `ReplacingMergeTree` の `FINAL` の挙動（3.4 節）まで確認します。

### 2.2 `PARTITION BY` はクエリ高速化ではなくデータ管理の道具

文書はこう明言しています。「パーティショニングは主にデータ管理の技法であり、クエリ最適化の道具ではない。クエリを速くするにはまず `ORDER BY` に頼り、多くの場合パーティションキーは不要で、必要でもたいていは月単位より細かくしない」。パーティションが実際に効くのは次の場面です。

- 保持と TTL：`ALTER TABLE ... DROP PARTITION` で古い期間をまるごと捨てたり、TTL にパート単位で削除させたりできます。
- `ReplacingMergeTree` の `FINAL` マージ範囲：パーティションキーがソートキーに含まれていれば、パーティション単位で重複を整理し、すでに一つのパートにマージされたパーティションは `FINAL` の手間なしで読めます（3.4 節）。
- バックアップと移動：パーティション単位でパートを `FREEZE` したり、ディスクやボリューム間で移したりできます。

やってはいけないパーティショニングは明確です。`tenant_id`・`user_id`・`request_id` のようにカーディナリティの高い列で分けるとパーティション数が急増し、パートは同じパーティション内でしかマージされないので、パート数がしきい値を超えて `Too many parts` につながります。テナントが多いならパーティションではなく `ORDER BY` の先頭列に置き、本当の隔離が必要ならテーブルやデータベースを分けます。パーティションキーを変える `ALTER` はないので、最初に慎重に決め、後から変えるなら新しいテーブルを作って移します。

### 2.3 実践的な DDL 例

イベントログを 90 日保持するテーブルです。

```sql
CREATE TABLE events
(
    tenant_id      UInt32,
    event_time     DateTime64(3, 'UTC'),
    event_type     LowCardinality(String),
    event_id       UInt64 CODEC(Delta, ZSTD),
    user_id        UInt64,
    payload        JSON
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (tenant_id, toDate(event_time), event_type, event_id)
TTL toDateTime(event_time) + INTERVAL 90 DAY DELETE
SETTINGS index_granularity = 8192;
```

- `tenant_id` が先頭です。ほとんどのクエリがテナントで絞り込み、テナントごとにデータが十分あるので同じ値の区間が長くなります。
- `toDate(event_time)` は日付フィルタと圧縮のための列で、`event_type` はカーディナリティの低い二番目のフィルタです。末尾の `event_id` が行を一意にします。
- パーティションキー `toYYYYMM(event_time)` はソートキーに使った `event_time` から導かれるので、同じ行のバージョンが別のパーティションに置かれることはありません。この性質は `ReplacingMergeTree` で特に重要です。
- TTL の `DELETE` 規則が 90 日を過ぎた行をバックグラウンドで消します。期間ごと捨てるのが目的なら `TTL ... TO DISK` やパーティションの DROP も検討します。

```mermaid
flowchart TD
  A["よく絞り込む列を先頭に<br/>低カーディナリティから高へ"] --> B["行を一意に決める列を<br/>末尾に追加"]
  B --> C{"ReplacingMergeTree か"}
  C -->|"はい"| D["ソートキー列は不変<br/>パーティションキーをソートキーに含める"]
  C -->|"いいえ"| E["フィルタと圧縮を基準に<br/>ソートキーを確定"]
  D --> F["PARTITION BY は月単位<br/>TTL · パート管理用"]
  E --> F
```

## 3. `ReplacingMergeTree`、`FINAL`、ソフト削除の実践設計

### 3.1 同一性は `ORDER BY` が決め、勝者は `ver` が決める

`ReplacingMergeTree` は同じ `ORDER BY` 値の行を一つにまとめます。一意性を決めるのは `PRIMARY KEY` ではなく `ORDER BY` です。バージョン列 `ver` を指定すると、マージ時は同じキーの中で最も大きい `ver` の行が残り、`ver` が同じなら最後に入った行が残ります。`ver` を省くと最後に入った行が残ります。

`is_deleted` 列を指定するとソフト削除になります。`ReplacingMergeTree(ver, is_deleted)` では、`is_deleted = 1` の最新バージョン行が削除済みを意味し、`FINAL` の読み取りで消えます。ただし、**マージは削除行を消しません。** 後からより低いバージョンの行が入っても削除状態が保たれるよう、削除の印を残しておくためです。削除行まで実際に除去するには、`allow_experimental_replacing_merge_with_cleanup = 1` と `OPTIMIZE TABLE ... FINAL CLEANUP` を使うか、パーティションの全パートが `min_age_to_force_merge_seconds` を超えたときに自動マージ設定を使う方法で、文書は「より低いバージョンが再び入らないこと」と「全レプリカが同期していること」を条件に挙げています。削除が全体の 10% を超えるような大量削除には、文書は `ReplacingMergeTree` ではなくパーティションの DROP や再投入を勧めています。

もう一つの制約は、ソートキーの列が**不変**でなければならないことです。PostgreSQL の主キーをソートキーに入れるとき、その値が変わる列なら、同じ行ではなく別の行と認識されて二つのバージョンが残ります。またバックグラウンドマージは最終的な一貫性しか保証しないので、正確な結果が必要なら読み取り時に重複を整理します。

### 3.2 `FINAL` と `argMax` の集計

正確な読み取りには二つの方法があります。

- `SELECT ... FROM table FINAL WHERE ...`：クエリ時に重複と削除を整理します。構文が単純で、インデックスとパーティションの最適化をそのまま受けます。
- `argMax(col, ver)` による集計：キーで `GROUP BY` しつつ、バージョンが最も大きい行の値を選びます。キーの絞り込みが弱い場合や、すでにキーごとにまとまった集計に向きます。

```sql
-- 方法 1: FINAL
SELECT order_id, status, amount
FROM orders FINAL
WHERE customer_id = 42 AND is_deleted = 0;

-- 方法 2: argMax
SELECT
    order_id,
    argMax(status, version) AS status,
    argMax(amount, version) AS amount
FROM orders
WHERE customer_id = 42
GROUP BY order_id
HAVING argMax(is_deleted, version) = 0;
```

`OPTIMIZE TABLE ... FINAL` で重複を消しておく方法は勧められません。テーブル全体を読んで書き直すうえ、後から入る新しいバージョンに対する保証にもならないからです。一度きりの作業や、もう変わらないパーティションにだけ使います。

### 3.3 ソフト削除の DDL

```sql
CREATE TABLE orders
(
    order_id     UInt64,
    customer_id  UInt32,
    created_at   DateTime64(3, 'UTC'),
    status       LowCardinality(String),
    amount       Decimal(12, 2),
    version      UInt64,
    is_deleted   UInt8 DEFAULT 0
)
ENGINE = ReplacingMergeTree(version, is_deleted)
PARTITION BY toYYYYMM(created_at)
ORDER BY (customer_id, toYYYYMM(created_at), order_id);
```

- `customer_id` が先頭で、注文を一意に決める `order_id` が末尾に来ます。PostgreSQL 主キーの `order_id` がソートキーの接尾辞です。
- パーティションキー `toYYYYMM(created_at)` がソートキーに含まれています。`created_at` は注文が変わっても不変なので、同じ注文の全バージョンが同じパーティションに入ります。
- バージョンは元システムの `updated_at`、単調増加カウンタ、CDC のバージョンを使います。同じバージョンなら最後に入った行が勝つので、再送で同じ行が来ても安全です。
- 削除は `is_deleted = 1` の新しいバージョン行を挿入する形です。一行ずつ `DELETE FROM` を発行する軽量削除は行ごとにパッチパートを作ってマージ負荷を増やすので、CDC やアプリケーションの削除イベントをこの行に流します。

### 3.4 `FINAL` を速く保つ方法

`FINAL` は、インデックスとパーティションのプルーニングが先にデータを減らしてくれたときに速くなります。公式文書の例はその差を数字で示しています。

| クエリ | 読むパート | 読む行 | マーク |
|---|---|---|---|
| `FINAL WHERE status = 'shipped'`（ソートキー外） | 12 | 1,100,000 | 134 |
| `FINAL WHERE customer_id = 42`（ソートキー先頭列） | 12 | 104,142 | 12 |
| `FINAL WHERE created_at >= '2026-06-01'`（パーティションキーがソートキー内） | 2 | 172,205 | 21 |

要点は四つです。

1. **ソートキーの先頭列で絞り込みます。** 実際に読むパート・行・マークは `EXPLAIN ESTIMATE` で確認します。
2. **パーティションキーをソートキーに含めます。** 同じキーのバージョンが別パーティションに存在し得ないなら、ClickHouse は `FINAL` の前にパーティションを切り、パーティションごとに重複を整理します。すでに一つのパートにマージされたパーティションは重複整理の手間なしで読めます。この自動判断は `enable_automatic_decision_for_merging_across_partitions_for_final`（26.2、既定で有効）が行いますが、**ソートキー全体ではなく `PRIMARY KEY` を見ます。** `PRIMARY KEY` を `ORDER BY` より短く宣言したなら、パーティションキーの列も `PRIMARY KEY` に入っている必要があります。
3. **26.3 以降の既定値を覚えておきます。** パーティションキーの列がソートキーにない場合、26.3 から `defer_partition_pruning_after_final = 1` が既定になり、`FINAL` クエリでパーティションのプルーニングが保留されます（同じキーが別パーティションにあるかもしれないからです）。同じキーのバージョンが一つのパーティションにしかないと確信できるなら、`do_not_merge_across_partitions_select_final = 1`（パーティションごとに整理）か `defer_partition_pruning_after_final = 0`（プルーニングだけ復元）で戻せますが、その前提が崩れると重複や古いバージョンが見えます。
4. **`query_plan_optimize_lazy_final` は既定で無効です。** 26.4 で追加されたこの設定は、条件に合う行がごく少ないとき（キー範囲や一意 ID）に先に主キーの集合を作って読み直す方式です。一致する行が多いとむしろ遅くなり（10〜50% の選択度で 30〜45% 遅く、`LIMIT 1` で最大 5 倍）、既定を有効にする前に `EXPLAIN` で確認します。

## 4. Materialized View — 増分 MV と Refreshable MV

### 4.1 増分 MV は INSERT 時に動くトリガー

ClickHouse の増分 Materialized View は、PostgreSQL の MV のような保存済みスナップショットではなく、ソーステーブルにブロックが入るたびにそのブロックだけでクエリを実行し、結果を**対象テーブル**に入れるトリガーです。したがって、

- MV を作った後に来るデータだけを処理します。過去のデータは `POPULATE` や別のバックフィルで埋めます。
- 対象テーブルは `SummingMergeTree`・`AggregatingMergeTree` のように部分状態を合成できるエンジンである必要があります。
- 集計クエリの `GROUP BY` 列は、対象テーブルの `ORDER BY` と揃える必要があります。ずれるとマージが効かなかったり値が食い違ったりします。
- MV の `SELECT` でソーステーブルを絞り込んだり JOIN したりする形はブロック単位でしか動かないので、JOIN する参照テーブルが変わっても過去のブロックには遡って適用されません。

`POPULATE` は 26.8 から、ソースに短い排他ロックをかけて購読の登録と既存データのスナップショットを同時に取るので、同じサーバに同時に入る `INSERT` が欠落も重複も起こしません。ただしこの保証はローカルの INSERT 経路だけで、`MergeTree` 系と `Memory` のソースに限られます。別レプリカや `Distributed` 経路で入る行はやはり抜けることがあり、`CREATE OR REPLACE`・`REPLACE`・`Replicated` データベースは従来の非原子的な方式を使います。`POPULATE` が失敗すると MV はロールバックされますが、`TO` の対象テーブルに入った行は残るので、作り直すと同じ行がまた入ります。正確なバックフィルが必要なら空の対象に入れるか、`ReplacingMergeTree` のように重複をまとめるエンジンを使います。ClickHouse Cloud では `POPULATE` はサポートされないので、MV を作って別の `INSERT ... SELECT` でバックフィルします。

### 4.2 `SummingMergeTree` と `AggregatingMergeTree`

`SummingMergeTree` は同じ `ORDER BY` 値の行を一つにまとめながら数値列を足します。合計や件数の集計に向きます。マージは非同期なので、読み取り時は `GROUP BY` でもう一度まとめるか `FINAL` を使います。

```sql
CREATE TABLE up_down_votes_per_day
(
    day       Date,
    up_votes  UInt32,
    down_votes UInt32
)
ENGINE = SummingMergeTree
ORDER BY day;

CREATE MATERIALIZED VIEW up_down_votes_per_day_mv TO up_down_votes_per_day AS
SELECT
    toDate(CreationDate) AS day,
    countIf(VoteTypeId = 2) AS up_votes,
    countIf(VoteTypeId = 3) AS down_votes
FROM votes
GROUP BY day;
```

`AggregatingMergeTree` は `-State` と `-Merge` の結合子で、平均・一意件数・分位数など、任意の集計関数の合成可能な中間状態を保存します。`sum`・`min`・`max`・`any` のように状態が単純な関数は、`SimpleAggregateFunction` で通常の値と同様に保存できます。

```sql
CREATE TABLE post_stats_daily
(
    day            Date,
    post_id        UInt32,
    views          SimpleAggregateFunction(sum, UInt64),
    avg_score      AggregateFunction(avg, Float64),
    p99_score      AggregateFunction(quantile(0.99), Float64)
)
ENGINE = AggregatingMergeTree
ORDER BY (day, post_id);

CREATE MATERIALIZED VIEW post_stats_daily_mv TO post_stats_daily AS
SELECT
    toDate(CreationDate) AS day,
    PostId AS post_id,
    count() AS views,
    avgState(Score) AS avg_score,
    quantileState(0.99)(Score) AS p99_score
FROM posts
GROUP BY day, post_id;

SELECT day, sumMerge(views) AS views, avgMerge(avg_score) AS avg_score
FROM post_stats_daily
GROUP BY day;
```

26.8 の `AggregatingMergeTree` は、ソートキーにもなく集約状態でもない列をテーブル作成時に拒否します。そうした列はマージ時に任意の一つの値へ畳まれ、`GROUP BY` やフィルタの結果を狂わせていたからです。ディメンション列が本当に必要ならソートキーに入れるか、`allow_dimensions_outside_sorting_key = 1` で旧挙動を保ちます。

### 4.3 Refreshable MV は定期的な全体再計算

Refreshable MV は、複雑な JOIN、Top-N、参照テーブルのように増分で積み上げにくい結果を、定期的に全体再計算してテーブルに書きます。

```sql
CREATE MATERIALIZED VIEW posts_with_links_mv
REFRESH EVERY 1 HOUR TO posts_with_links AS
SELECT ...
FROM posts
LEFT JOIN postlinks ON ...;

SELECT database, view, status,
       last_success_time, next_refresh_time, read_rows, written_rows
FROM system.view_refreshes;
```

- `REFRESH EVERY 1 MINUTE` のように間隔を決め、`APPEND` を付けると結果を置き換えずに後ろへ追記するので、時点スナップショットとして使えます。
- 更新間隔がクエリの実行時間より短いと、次の更新が遅れたり重なったりします。`system.view_refreshes` の `last_success_time`・`next_refresh_time`・`status` を見て間隔を決めます。
- ClickHouse Keeper で調停しない Refreshable MV は、サーバ再起動時に最後の更新時刻を忘れて複数のビューが一斉に更新されることがあります。
- ビュー同士に依存関係を付けて、前のビューが終わってから次を走らせる DAG も作れます。
- ソースが PostgreSQL のビューのように CDC が捕まえられないものなら、`postgresql()` テーブル関数を読む Refreshable MV で定期的に読み直す方法があります。

```mermaid
flowchart TD
  A{"単一テーブルの<br/>新しいブロックだけで更新できるか"} -->|"はい"| B["増分 MV<br/>INSERT 時に変換"]
  A -->|"いいえ"| C{"定期的な全体再計算が<br/>許容できるか"}
  C -->|"はい"| D["Refreshable MV<br/>REFRESH EVERY ... TO"]
  C -->|"いいえ"| E["元テーブルを再設計<br/>非正規化 · ORDER BY 見直し"]
  B --> F["対象テーブル<br/>Summing · AggregatingMergeTree"]
  D --> G["system.view_refreshes で<br/>成功と次回時刻を確認"]
```

| 項目 | 増分 MV | Refreshable MV |
|---|---|---|
| 更新時点 | INSERT 時、新しいブロックごと | 定めた間隔で全体再計算 |
| 向く処理 | 単一テーブルの集計・変換 | 複雑な JOIN、Top-N、参照 |
| 状態の保存 | `Summing`・`AggregatingMergeTree` の中間状態 | 対象テーブルに結果全体 |
| 過去のデータ | `POPULATE` か別のバックフィル | 初回更新が自動で全体を埋める |
| コスト | INSERT 経路に追加 | 更新ごとに元テーブルを全体走査 |
| 注意点 | 参照テーブルの変更が遡らない | 間隔が実行時間より短いと遅れる |

## 5. 取り込み戦略 — バッチ、`async_insert`、Kafka、PostgreSQL CDC

### 5.1 バッチサイズと冪等な再試行

同期 INSERT はクエリごとに少なくとも一つのパートを作ります。文書の推奨は**最低 1,000 行、できれば 10,000〜100,000 行のバッチ**と、**1 秒に約 1 回の INSERT** です。送るときにソートキー順へ並べておけば、サーバの整列処理を省けます。形式は Native が最も効率的で、Java クライアントは RowBinary、`JSONEachRow` は解析コストが高く少量や素早い連携向けです。

再試行は冪等です。ClickHouse はブロック全体のハッシュで重複 INSERT を除くので、**同じ内容を同じ順序で**送り直せば一度だけ入ります。複製テーブルは `replicated_deduplication_window`（既定は直近 10,000 ブロック）と `replicated_deduplication_window_seconds`（既定 3,600 秒）の窓の中でハッシュを Keeper に保管します。複製でない `MergeTree` は `non_replicated_deduplication_window` を正の値にしないとこの重複排除は有効になりません。26.2 から非同期 INSERT も重複排除の対象になり、26.8 からは同期・非同期とも同じ統合ハッシュを使います。再試行のときは行を足したり消したり並べ替えたりせず、送ったバッチをそのまま送り直します。

### 5.2 `async_insert` — サーバが代わりにまとめる

ログ・メトリクス・トレースのようにクライアントでバッチしにくく小さな INSERT が多いときは、サーバがバッファにためて条件が満ちたらディスクへ下ろします。

```sql
INSERT INTO events
SETTINGS async_insert = 1, wait_for_async_insert = 1
FORMAT JSONEachRow
{...}
```

| 設定 | 既定値 | 説明 |
|---|---|---|
| `async_insert_max_data_size` | 10 MiB（Cloud は 100 MiB） | バッファがこの大きさに達すると flush |
| `async_insert_busy_timeout_ms` | 適応型 50〜200 ms（Cloud は最大 1,000 ms） | `async_insert_use_adaptive_busy_timeout`（24.2 以降、既定）が流入速度に応じ最小と最大の間で調整 |
| `async_insert_max_query_number` | 450 | バッファにたまった INSERT クエリ数がこの値に達すると flush |
| `async_insert_threads` | 16 | flush スレッド数であり、バッファキューのシャード数 |
| `wait_for_async_insert` | 1 | flush が終わってから応答。0 はバッファに入れた時点で応答し、失敗してもクライアントは知らない |

`async_insert = 1` なら `wait_for_async_insert = 1` を併用するのが文書の強い推奨です。解析とスキーマ検証は flush 時に行われ、一行でも誤りがあればそのクエリのデータ全体が拒否されます。バッファは INSERT の形と設定の組み合わせごと、クラスタではノードごとに別々です。パーティションキーのカーディナリティが高ければ非同期でも `Too many parts` は起きます。終了前にバッファを流すには `SYSTEM FLUSH ASYNC INSERT QUEUE` を実行します。

### 5.3 Kafka — 三つの経路の配信保証

Kafka から ClickHouse へ入る経路は三つあり、配信保証が異なります。

| 経路 | 配信保証 | 特徴 |
|---|---|---|
| Kafka テーブルエンジン | at-least-once | ClickHouse サーバ内で消費。設定は簡単だがコンシューマがサーバと一緒にしか増やせず、エラー処理とデバッグは限定的。exactly-once はない |
| Kafka Connect Sink | exactly-once を選択可（`exactlyOnce`） | KeeperMap を状態ストアに使ってブロックを一貫して構成。削除（トゥームストーン）は非対応 |
| ClickPipes for Kafka | exactly-once を選択可 | マネージド。exactly-once の重複排除はテーブルの重複排除窓（既定 10,000 ブロックまたは 1 時間）の中でだけ働く |

コンシューマはブロックを INSERT した後にオフセットをコミットするので、その間に落ちると同じブロックを読み直します。この再送を吸収する方法は二つです。

- **イベントトピック**：`ORDER BY` の末尾に `_partition`・`_offset` 仮想列を付けて `ReplacingMergeTree` にすると、同じメッセージの再送が同じキーに畳まれます。`FINAL` で読みます。
- **キー付きトピック**：メッセージキーをソートキーにし、値にバージョンと削除フラグを持たせて `ReplacingMergeTree(version, is_deleted)` で読みます。トゥームストーン（null 値）は「このキーを削除」の意味なので、`is_deleted = 1` の行に変えて入れます。Kafka テーブルエンジンの文書は null 値メッセージの扱いを述べていないので、その経路を確かめるか、トゥームストーンには ClickPipes や Connect 経路を使います。

トピックがコンパクションされると、トゥームストーンは `delete.retention.ms`（既定 24 時間）を過ぎると消えるので、コンシューマがそれより長く止まると削除を取りこぼします。Kafka テーブルエンジンは MV の INSERT が終わるとオフセットをコミットしますが、新しいパートは既定で fsync されないため、停電で黙って行が消えることがあります。対象テーブルで `fsync_after_insert`・`fsync_part_directory` を有効にしてこの窓を狭めます。

### 5.4 PostgreSQL CDC — ClickPipes と PeerDB

PostgreSQL の変更を ClickHouse へ複製する経路は、ClickHouse Cloud の ClickPipes for Postgres（内部は PeerDB）と、セルフホストで使う PeerDB・ClickPipes オープンソースの組み合わせです。原理は同じで、PostgreSQL の論理デコード（`wal_level = logical`）とレプリケーションスロット、パブリケーションでコミット済みの変更だけを受け取り、UPDATE を新しいバージョンの行へ、DELETE を削除印の行へ変えて `ReplacingMergeTree` に入れます。

```sql
-- PostgreSQL: 複製対象テーブルとソートキーに合わせた replica identity
CREATE UNIQUE INDEX orders_tenant_id_idx ON orders (tenant_id, id);
ALTER TABLE orders REPLICA IDENTITY USING INDEX orders_tenant_id_idx;

-- ClickHouse: ClickPipes/PeerDB が作る形の対象テーブル
CREATE TABLE orders
(
    id              Int64,
    tenant_id       Int32,
    created_at      DateTime64(6),
    status          String,
    amount          Decimal(12, 2),
    _peerdb_synced_at DateTime64(9) DEFAULT now64(),
    _peerdb_is_deleted Int8,
    _peerdb_version Int64
)
ENGINE = ReplacingMergeTree(_peerdb_version)
PARTITION BY toYYYYMM(created_at)
ORDER BY (tenant_id, toYYYYMM(created_at), id);

-- 読み取り: 重複排除と削除行の除外
SELECT count()
FROM orders FINAL
WHERE _peerdb_is_deleted = 0 AND tenant_id = 7;
```

運用で引っかかりやすいのは次の点です。

- **スロットとパブリケーション**：`wal_level = logical` が必要で、スロットとパブリケーションが要ります。スロットが消費されないと WAL が溜まり `max_slot_wal_keep_size` に掛かることがあるので、`pg_replication_slots` と WAL のディスク使用量を監視します。Debezium 側の設定は [CDC・Debezium 実践設計](/ja/posts/cdc-debezium-postgresql-production-design/) でより詳しく扱っています。
- **プロキシ経由は不可**：PgBouncer、RDS Proxy、Supabase Pooler といったプーラを通して CDC の複製は張れません。実際のデータベースのアドレスへ接続します。
- **主キーか replica identity が必須**：テーブルに主キーがなければ `REPLICA IDENTITY FULL` か `USING INDEX` が必要です。どちらもなければ複製できません。`FULL` は更新・削除が多いテーブルで WAL を多く書きます。
- **主キーの更新**：PostgreSQL で主キーを変えると ClickHouse では別のキーの新しい行に見え、古い行と新しい行が両方残ります。主キーは不変に設計します。
- **ソートキーを主キーと変える場合**：ClickHouse の `ORDER BY` の末尾に PostgreSQL の主キーが接尾辞として来る必要があり、それ以外のソートキー列が更新・削除で埋まるよう、PostgreSQL の `REPLICA IDENTITY` をそれらの列を含む一意インデックスか `FULL` にします。主キーのないテーブルに `FULL` を使うと、ClickPipes は全列をソートキーにするため、更新で古い行が残り、同じ行を消すと全部が畳まれます。
- **削除と TOAST**：PostgreSQL は DELETE イベントに主キー（または replica identity）の列の値しか送りません。他の列は NULL で来て、ソートキーにその列があると既存の行とまとまりません。`REPLICA IDENTITY FULL` は変わっていない TOAST 列も併せて送ります。
- **ロールバックとビュー**：ロールバックされたトランザクションは複製されません。ビューとマテリアライズドビューは論理複製が捕まえられないので、ビューが読むテーブルを複製して ClickHouse でビューを作り直すか、`postgresql()` テーブル関数を読む Refreshable MV を使います。
- **保持期間の違い**：PostgreSQL で古い行を消すとその DELETE がそのまま複製されます。ClickHouse により長く残したいなら、パブリケーションから DELETE を外すかクエリ層で扱います。

```mermaid
sequenceDiagram
  participant PG as PostgreSQL
  participant Slot as レプリケーションスロット · 論理デコード
  participant CP as ClickPipes · PeerDB
  participant CH as ReplacingMergeTree
  PG->>Slot: コミット済みの変更だけ WAL に記録
  Slot->>CP: INSERT · UPDATE · DELETE イベント
  CP->>CH: 新しいバージョン行と _peerdb_version を挿入
  CP->>CH: 削除は _peerdb_is_deleted = 1
  Note over CH: バックグラウンドマージは非同期<br/>最終的な一貫性のみ保証
  CH-->>CH: SELECT FINAL · is_deleted = 0
```

## 6. 運用トラブルシューティングとチェックリスト

### 6.1 `Too many parts` — 原因はパートを作る側にある

同期 INSERT 一つがパートを少なくとも一つ作り、行が複数のパーティション値にまたがればパーティションごとにパートを作ります。バックグラウンドマージが追いつかず、パーティション当たりのアクティブパート数がしきい値を超えると、`parts_to_delay_insert`（既定 1,000）が INSERT を遅らせ、`parts_to_throw_insert`（既定 3,000）が `Too many parts ... Merges are processing significantly slower than inserts` で切ります。この二つの既定値は 25.1 以降のもので、それ以前は 150 と 300 でした。テーブル全体のパート数の上限 `max_parts_in_total` もあります。

```sql
-- パーティションごとのアクティブパート数
SELECT database, table, partition_id,
       count() AS active_parts,
       sum(rows) AS rows,
       formatReadableSize(sum(bytes_on_disk)) AS size_on_disk
FROM system.parts
WHERE active AND database = currentDatabase() AND table = 'events'
GROUP BY database, table, partition_id
ORDER BY active_parts DESC
LIMIT 20;

-- 実行中のマージ
SELECT database, table, elapsed, progress, num_parts, result_part_name
FROM system.merges
ORDER BY elapsed DESC;

-- INSERT の頻度とパート作成の確認
SELECT event_type, count() AS inserts, sum(rows) AS rows,
       max(rows) AS max_rows, avg(rows) AS avg_rows
FROM system.part_log
WHERE event_date >= today() - 1 AND table = 'events' AND event_type = 'NewPart'
GROUP BY event_type;
```

原因はたいてい四つです。① 頻繁な小さな同期 INSERT — クライアントのバッチ（10,000〜100,000 行、1 秒に 1 回以下）や `async_insert` で直します。② カーディナリティの高いパーティションキー — 月単位のような低いカーディナリティに変えます。③ 一つの INSERT が多くのパーティション値にまたがる — バッチをパーティション境界で分けます。④ ディスクの空き不足やストレージのボトルネックでマージが失敗 — `system.merges`、サーバログ、ディスク使用量を見ます。`parts_to_throw_insert` を上げるのは原因を覆う応急処置で、ファイルとメタデータの負担やクエリ性能の低下を招きます。文書も原因を突き止める前に上げないよう述べています。

### 6.2 `EXPLAIN ESTIMATE` と軽量削除の落とし穴

設計したキーが実際にどれだけ飛ばせているかは `EXPLAIN ESTIMATE` で見ます。読むパート数・行数・マーク数が `WHERE` 条件で大きく変わらなければ、ソートキーやパーティションキーがクエリと合っていません。

```sql
EXPLAIN ESTIMATE
SELECT sum(amount) FROM orders FINAL WHERE customer_id = 42 AND is_deleted = 0;
```

削除の別の道にも注意が要ります。軽量な `DELETE FROM` は行ごとにパッチパートを作ってマージ時に適用し、軽量 UPDATE のパッチパートは 26.8 で v2 のオンディスク形式になりましたが、依然として頻繁な小さな変更向けではありません。大量削除は `ALTER TABLE ... DROP PARTITION` や TTL、行単位の変更・削除の流れは `ReplacingMergeTree` の `is_deleted` か軽量削除のどちらか一方に経路を決め、同じテーブルで混ぜないほうがよいです。インデックス・パーティション・保持期間の設計は [PostgreSQL パーティショニングと保持ポリシー](/ja/posts/postgresql-partitioning-retention-design/) と [PostgreSQL インデックス実践設計](/ja/posts/postgresql-index-design/) の原理と比べて読むと良いです。VACUUM とブロートの整理は [PostgreSQL VACUUM と Autovacuum](/ja/posts/postgresql-vacuum-autovacuum-tuning/) で、イベント ID やソートキーに使う識別子は [分散 ID 実践設計](/ja/posts/distributed-id-uuidv7-tsid-snowflake-design/) を参照してください。

### 6.3 運用チェックリスト

- [ ] ソートキーの先頭列が最もよく絞り込む列で、カーディナリティの低い順になっているか
- [ ] `ReplacingMergeTree` ならソートキーの列がすべて不変で、元システムの主キーがソートキーの接尾辞になっているか
- [ ] パーティションキーがソートキーに含まれ、月単位のような低いカーディナリティか
- [ ] `PRIMARY KEY` を `ORDER BY` より短くしたなら、パーティションキーの列も `PRIMARY KEY` に入っているか
- [ ] `FINAL` クエリがソートキーの先頭列で絞り込み、`EXPLAIN ESTIMATE` で確認したか
- [ ] `is_deleted` の削除比率が低く、マージと `FINAL CLEANUP` の手順・条件が文書化されているか
- [ ] 増分 MV の `GROUP BY` が対象テーブルの `ORDER BY` と同じで、26.8 `POPULATE` のローカルな制限を理解しているか
- [ ] Refreshable MV の間隔が実行時間より長く、`system.view_refreshes` を監視しているか
- [ ] INSERT バッチが 10,000〜100,000 行・1 秒に 1 回程度で、再試行は同じバッチのままか
- [ ] 小さな同時書き込みには `async_insert = 1, wait_for_async_insert = 1` を使っているか
- [ ] Kafka や CDC の再送・削除が `ReplacingMergeTree` のキー・バージョン・削除列で吸収されているか
- [ ] PostgreSQL の `wal_level = logical`、スロット・パブリケーション・`REPLICA IDENTITY`、スロットの WAL 滞留を監視しているか
- [ ] `system.parts`・`system.merges`・`system.part_log` のアラートが設定されているか
- [ ] 26.8 へのアップグレードで `max_insert_threads = auto` によりパート数と行順が変わることを把握しているか

取り込み経路の再試行・DLQ 設計は [Kafka コンシューマの再試行と DLQ](/ja/posts/kafka-consumer-retry-dlq-design/) と [メッセージキューの比較設計](/ja/posts/message-queue-kafka-rabbitmq-sqs-design/)、イベントを安全に外へ出す側は [Transactional Outbox パターン](/ja/posts/transactional-outbox-pattern/)、ClickHouse 自体の計測は [構造化ログとメトリクス設計](/ja/posts/structured-logging-and-metrics-design/) を参照してください。
