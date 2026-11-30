---
layout: post
title: "PostgreSQL 19 — REPACK から pg_plan_advice まで、運用ですぐ使える機能"
summary: "PostgreSQL 19 が 2026年11月19日にリリースされました。VACUUM FULL と CLUSTER を一つにまとめ、読み書きを止めずに整理する REPACK (CONCURRENTLY)、ヒント拡張なしでプランを安定させる pg_plan_advice・pg_stash_advice、非同期 I/O を見せる EXPLAIN (ANALYZE, IO)、スタンバイで read-your-writes を実現する WAIT FOR LSN、1回で終わる get-or-create まで。運用ですぐ使える機能と、アップグレード前に必ず確認したい点(io_workers 削除、JIT の既定値、max_locks_per_transaction 2倍)をコードと表でまとめました。"
image: /img/og/postgresql-19-ja.png
image_alt: "PostgreSQL 19 — REPACK から pg_plan_advice まで、運用ですぐ使える機能"
category: 開発
lang: ja
ref: postgresql-19
permalink: /ja/posts/postgresql-19/
---

<dl class="facts">
  <div><dt>リリース</dt><dd>2026.11.19</dd></div>
  <div><dt>無停止の整理</dt><dd>REPACK<small> CONCURRENTLY</small></dd></div>
  <div><dt>プラン固定</dt><dd>pg_plan<small>_advice</small></dd></div>
  <div><dt>移行の注意</dt><dd>3<small>点</small></dd></div>
</dl>

## 今回のリリースで見るべきところ

PostgreSQL 19 は 2026年11月19日に正式リリースされました。リリースノートを最初から最後まで読む必要はありません。**稼働中のサービスの判断を実際に変えるもの**だけを拾うと、次の6つです。

| 変わったこと | 何が起きるか | 本記事 |
|---|---|---|
| `REPACK` · `REPACK (CONCURRENTLY)` | `VACUUM FULL`・`CLUSTER` を統合。後者は読み書きを止めずに整理 | 1章 |
| `pg_plan_advice` · `pg_stash_advice` | プランを強制せず**選択肢を制限**して揺れを抑える | 2章 |
| `EXPLAIN (ANALYZE, IO)` | 非同期 I/O の待ち行列と要求サイズが見える | 3章 |
| `WAIT FOR LSN` | スタンバイでの read-your-writes | 4章 |
| `INSERT ... ON CONFLICT DO SELECT` | get-or-create が1回で終わる | 5章 |
| プランナ・実行器の改善 | `NOT IN` → anti join、結合前の集計、FK 検査が約2倍 | 6章 |

```mermaid
flowchart LR
  A["19 に上げる"] --> B{"今つらいところは"}
  B -->|"テーブルが膨らんだ"| C["REPACK<br/>(CONCURRENTLY)"]
  B -->|"プランが揺れる"| D["pg_plan_advice<br/>pg_stash_advice"]
  B -->|"I/O 待ちが疑わしい"| E["EXPLAIN<br/>(ANALYZE, IO)"]
  B -->|"複製遅延のあとに読む"| F["WAIT<br/>FOR LSN"]
  B -->|"ない"| G["アップグレードのみ<br/>(7章のチェックリスト)"]
```

## 1. REPACK — 無停止でテーブルを整理する

これまで、死んだタプルを回収してディスクを返すには `VACUUM FULL`、インデックス順に行を並べ直すには `CLUSTER` を使いました。名前が紛らわしいうえ、**どちらも `ACCESS EXCLUSIVE` ロックを取って最後までテーブルを塞ぎます。** 100GB のテーブルなら、その間そのテーブルを触るすべてのクエリが待たされます。

19 はこの2つを `REPACK` に統合しました。旧コマンドは互換のため残っています。

```sql
-- 膨らんだテーブルを整理
REPACK orders;

-- インデックス順に並べ直す(旧 CLUSTER)
REPACK orders USING INDEX orders_created_at_idx;

-- 整理後に統計も更新し、進捗を表示
REPACK (ANALYZE, VERBOSE) orders (created_at);

-- 無停止: 読み書きを止めない
REPACK (CONCURRENTLY) orders USING INDEX;
```

主役は `REPACK (CONCURRENTLY)` です。作業の大部分を `SHARE UPDATE EXCLUSIVE` ロックで進め、**ファイルを差し替える最後の瞬間だけ** `ACCESS EXCLUSIVE` を取ります。

```mermaid
sequenceDiagram
  participant S as REPACK (CONCURRENTLY)
  participant T as 対象テーブル
  participant O as 他のセッション
  S->>T: SHARE UPDATE EXCLUSIVE<br/>新しいファイルへコピー開始
  O->>T: INSERT · UPDATE · DELETE はそのまま可能
  S->>S: 論理デコードで変更を収集
  S->>S: 収集した変更を新しいファイルへ反映
  S->>T: ACCESS EXCLUSIVE (短時間)
  Note over S,T: ファイルを差し替えてロック解放
  O->>T: 普段どおり読み書き
```

なぜロックなしで一貫性が保てるのか。作業中に入った変更は**論理デコードで収集**しておき、新しいファイルに反映してから `ACCESS EXCLUSIVE` を要求します。ロックを取れたら残りの変更をもう一度適用してファイルを差し替えます。つまりロック時間は**ロック待ちの間に溜まった変更量**に比例し、ふつうは短く済みます。

### どれをいつ使うか

| コマンド | やること | ロック | ディスク |
|---|---|---|---|
| `VACUUM` | 死んだタプルの領域を再利用可能にする | `SHARE UPDATE EXCLUSIVE` | ファイルサイズはそのまま |
| `VACUUM FULL` | 新しいファイルに書き直す | `ACCESS EXCLUSIVE`(全体) | テーブル+インデックス分の空き |
| `CLUSTER` | インデックス順に書き直す | `ACCESS EXCLUSIVE`(全体) | 同上 |
| `REPACK` | 上の2つを統合 | `ACCESS EXCLUSIVE`(全体) | 同上 |
| `REPACK (CONCURRENTLY)` | ほぼ `SHARE UPDATE EXCLUSIVE`、差し替えのみ | ほとんど塞がない | 同上+変更分+ソートファイル |

### 整理すべきテーブルを探す

`n_dead_tup` は最後の `VACUUM`・`ANALYZE` 時点の推定値なので、絶対値ではなく**順位を見る**のに使います。

```sql
SELECT relname,
       n_live_tup,
       n_dead_tup,
       pg_size_pretty(pg_total_relation_size(relid)) AS total,
       pg_size_pretty(pg_indexes_size(relid))        AS indexes,
       round(100.0 * n_dead_tup / greatest(n_live_tup + n_dead_tup, 1), 1) AS dead_pct
FROM pg_stat_user_tables
WHERE n_dead_tup > 10000
ORDER BY pg_total_relation_size(relid) DESC
LIMIT 10;
```

`dead_pct` が高くサイズも大きいテーブルが候補です。ただし**更新の多いテーブルは健全でも死んだタプルが溜まります。** `fillfactor` を下げているならなおさらです。毎日 `REPACK` を回すのではなく、整理しても効果が続くかを1〜2回確認してから判断します。

### `CONCURRENTLY` の条件と落とし穴

実務で実際に足をすくわれるのはここです。

| 条件 | 内容 |
|---|---|
| テーブルであること | マテリアライズドビュー・パーティション親テーブル・`UNLOGGED`・システムカタログ・TOAST は不可 |
| 主キーとインデックスベースの replica identity が必要 | 論理デコードでの変更収集に必要。なければ `CONCURRENTLY` は使えない |
| トランザクションブロック内では不可 | `BEGIN` の中で実行するとエラー |
| レプリケーションスロットが必要 | `max_repack_replication_slots`(既定 **5**)まで消費。サーバー起動時のみ変更可 |
| 無効なインデックスがあると拒否 | 失敗した `CREATE INDEX CONCURRENTLY` の残骸を先に片付ける |
| 同時変更に上限 | 実行中に他セッションが**約1億400万行**を超えて更新・削除すると失敗 |
| DDL と競合 | 実行中に他トランザクションがそのテーブルへ DDL をすると失敗しうる |
| ディスクの余裕 | テーブル+インデックス分。`USING INDEX` がソートになった場合はテーブルサイズ分の一時ファイルも |

そしてドキュメントが警告している最重要の一行があります。

> `REPACK` with the `CONCURRENTLY` option is not MVCC-safe. After the repacking transaction commits, the table will appear empty to concurrent transactions, if they are using a snapshot taken before repacking started.

**作業が始まる前にスナップショットを取ったトランザクションは、終わったあとそのテーブルを空のテーブルとして見ます。** 2時間のバッチやレポートのトランザクションが開いている時間帯に実行すると、その結果が静かに空になります。ロックを取らない代わりに、**ロックが防いでいた事故も一緒に消えた**と理解してください。だから実行前に `pg_stat_activity` を確認します。

```sql
SELECT pid, state, now() - xact_start AS xact_age, left(query, 60) AS query
FROM pg_stat_activity
WHERE xact_start IS NOT NULL
  AND now() - xact_start > interval '10 minutes'
ORDER BY xact_start;
```

進捗は `pg_stat_progress_repack` で見ます。

```sql
SELECT pid, phase, heap_blks_total, heap_blks_scanned,
       round(100.0 * heap_blks_scanned / nullif(heap_blks_total, 0), 1) AS pct
FROM pg_stat_progress_repack;
```

### 運用手順

```sql
-- 1) 空き容量と無効インデックスを確認
SELECT pg_size_pretty(pg_total_relation_size('orders')) AS needs_at_least;
SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid AND indrelid = 'orders'::regclass;

-- 2) 長時間トランザクションのない時間帯に
SET maintenance_work_mem = '1GB';
REPACK (CONCURRENTLY, VERBOSE) orders USING INDEX;

-- 3) 統計を更新(REPACK (ANALYZE) は単一の非パーティションテーブルのみ)
ANALYZE orders;
```

`REPACK` は `relfrozenxid` も進めますが、**トランザクション ID の周回を防ぐ手段ではありません。** 全体を書き直すので `VACUUM` よりはるかに時間がかかり、忙しいテーブルでは `CONCURRENTLY` が大部分を終えたあとに失敗することもあります。周回対策はこれまでどおり `VACUUM` です。

## 2. pg_plan_advice — ヒント拡張なしでプランを安定させる

データ分布が変わってプランが急に悪くなることはよくあります。これまでの選択肢は `pg_hint_plan` 拡張を入れるか、セッションに `enable_seqscan = off` のような GUC を固定するかでした。前者は運用負担が大きく、後者は**1つのクエリを直そうとして10個を壊します。**

19 は `pg_plan_advice` で第三の道を用意しました。プランを**指示**するのではなく、**選択肢を制限**します。

```sql
LOAD 'pg_plan_advice';   -- または shared_preload_libraries / session_preload_libraries

EXPLAIN (COSTS OFF, PLAN_ADVICE)
SELECT o.id, o.total, c.name
FROM orders o JOIN customers c ON c.id = o.customer_id
WHERE o.created_at >= now() - interval '1 day';
```

出力の末尾に、プランナが選んだプランが**文**として付きます。

```
 Generated Plan Advice:
   JOIN_ORDER(o c)
   HASH_JOIN(c)
   SEQ_SCAN(o)
   INDEX_SCAN(c customers_pkey)
   NO_GATHER(o c)
```

この文から必要な部分だけ残して `pg_plan_advice.advice` に入れると、計画はその制約を守ります。

```sql
SET pg_plan_advice.advice = 'JOIN_ORDER(o c)';

EXPLAIN (COSTS OFF) SELECT ...;
```

`EXPLAIN` の結果には `Supplied Plan Advice: JOIN_ORDER(o c) /* matched */` が一緒に出ます。助言が実際に適用されたか、一部だけ合ったか(`/* partially matched */`)を常に示すので、「ヒントを入れたのになぜ変わらないのか」で時間を溶かしません。

| タグ | 制御するもの |
|---|---|
| `JOIN_ORDER(a b c)` | 結合順 |
| `HASH_JOIN` · `MERGE_JOIN` · `NESTED_LOOP` | 結合方式 |
| `SEQ_SCAN` · `INDEX_SCAN(t idx)` · `INDEX_ONLY_SCAN(t idx)` · `BITMAP_HEAP_SCAN` | スキャン方式 |
| `NO_GATHER`(および並列系タグ) | 並列化 |
| `DO_NOT_SCAN` | その対象を最終計画に出さない |

### 強制ではなく制約であることが要点

`pg_plan_advice` は内部的に「何を**しない**か」をコアプランナに伝えて選択肢を狭めます。したがって助言をどう書いても、**プランナがもともと検討しない計画は出てきません。**

- 助言が原因でプランニングが失敗することはありません。
- 不可能な助言を入れると `Disabled: true` の付いた、**助言なしより悪い計画**が出ることがあります。
- たとえば `SELECT * FROM some_table` にインデックスを強制することはできません。プランナはコスト計算の前に「ここにインデックスは無意味」と判断するからです。

順序はこうです。**まずなぜ遅いかを測り、助言はリスクの大きいクエリだけに、タグは最小限に。**

### pg_stash_advice — クエリ ID で自動適用

`pg_plan_advice.advice` はセッション単位です。アプリケーション全体に効かせるには `pg_stash_advice` を使います。**クエリ ID → 助言文字列**の対応を共有メモリに置き、そのクエリを計画するときに自動で適用します。

```sql
-- 1) サーバー設定(再起動が必要)
--    shared_preload_libraries = 'pg_stash_advice'
--    pg_stash_advice.stash_name = 'prod'

CREATE EXTENSION pg_stash_advice;

-- 2) クエリ ID を確認: EXPLAIN VERBOSE が Query Identifier を出す
EXPLAIN (VERBOSE, COSTS OFF) SELECT ...;

-- 3) 助言を保存
SELECT pg_create_advice_stash('prod');
SELECT pg_set_stashed_advice('prod', 1234567890123456789, 'JOIN_ORDER(o c)');

-- 4) 適用先を指定(全体・DB・ロール単位)
ALTER DATABASE shop SET pg_stash_advice.stash_name = 'prod';
```

| 知っておきたいこと | 内容 |
|---|---|
| 適用のタイミング | **計画時のみ。** すでにキャッシュされたプランには遡って効かない |
| 永続化 | 既定でディスクに保存(`pg_stash_advice.persist`、データディレクトリの `pg_stash_advice.tsv`) |
| クエリ ID | `compute_query_id` が必要。`auto` ならモジュール読み込み時に有効化 |
| セキュリティ | スタッシュの変更はスーパーユーザーのみ。ただし**誰でも `stash_name` を設定して中身を見られる** — 機密情報を入れない |
| コスト | 助言の適用自体に計画コストがかかる。必要なクエリだけに |

## 3. EXPLAIN (ANALYZE, IO) — 非同期 I/O が本当に動いているか見る

18 で入った非同期 I/O(AIO)が 19 で一段と自動化されました。それが実際に働いているかを確認するオプションが `EXPLAIN` に加わりました。

```sql
EXPLAIN (ANALYZE, BUFFERS, IO)
SELECT id, status FROM orders WHERE created_at >= now() - interval '1 day';
```

`IO` はスキャンノードごとに**先読みキュー**(平均・最大距離、容量)と**発行した I/O 要求**(総数、平均要求サイズ、I/O 待ち回数、同時要求数)を表示します。`ANALYZE` と一緒のときだけ動き、テキスト形式では 0 でない値だけが出ます。

```sql
-- auto_explain で遅いクエリに自動で付ける
-- auto_explain.log_min_duration = '500ms'
-- auto_explain.log_analyze = on
-- auto_explain.log_io = on
```

サーバー設定も変わりました。

| 設定 | 18 | 19 |
|---|---|---|
| `io_method` | `worker` / `io_uring` / `sync` | 同じ(`worker` が既定) |
| I/O ワーカー数 | `io_workers` | `io_min_workers`(既定2)〜`io_max_workers`(既定8)で**自動調整** |
| ワーカーの返却 | — | `io_worker_idle_timeout`(既定1分)、`io_worker_launch_interval`(既定100ms) |
| 結合 I/O サイズ | `io_combine_limit` | 同じ(既定128kB、`io_max_combine_limit` が上限) |

**`io_workers` は削除されました。** 18 でこの値を調整して `postgresql.conf` に残していると、19 では存在しないパラメータなので起動時にエラーになります。削除して `io_min_workers`・`io_max_workers` に移します。

## 4. WAIT FOR LSN — スタンバイでの read-your-writes

書き込みはプライマリ、読み取りはレプリカに送る構成では必ず出る問題があります。**今書いた行がレプリカにない。** これまでは `pg_current_wal_lsn()` をアプリケーションに持ち帰り、`pg_last_wal_replay_lsn()` をポーリングして待っていました。

19 はその待ちをサーバーの中に移しました。

```sql
-- プライマリで書いた直後の LSN を覚えておき、
-- レプリカのセッションでその地点まで待つ
WAIT FOR LSN '0/3A2B1C8'
  WITH (MODE 'standby_replay', TIMEOUT '2s', NO_THROW);
-- success | timeout | not in recovery
```

| オプション | 意味 |
|---|---|
| `MODE 'standby_replay'`(既定) | リプレイまで。終われば `pg_last_wal_replay_lsn()` が目標以上 |
| `MODE 'standby_flush'` | ディスクへの書き込みまで(適用はまだ) |
| `MODE 'standby_write'` | OS バッファへの書き込みまで(耐久性は弱い) |
| `MODE 'primary_flush'` | プライマリでの flush まで |
| `TIMEOUT '2s'` | ミリ秒、または単位付き文字列。0 なら無期限 |
| `NO_THROW` | タイムアウト・昇格を例外ではなく**状態文字列**で受け取る |

`NO_THROW` が実務では重要です。付けないとタイムアウトがそのままエラーになり、トランザクションをロールバックする必要があります。付けた場合は戻り値を**必ず確認**します。`not in recovery` はプライマリで実行したか、待つ間に昇格が起きたという意味です(タイムラインが変わったので、目標 LSN がまだ有効かを判断し直す)。

いくつか覚えておくべき制約があります。

- **最上位コマンドでなければなりません。** 関数・プロシージャ・`DO` ブロックの中では実行できません。
- **スナップショットを取ったあとでは使えません。** `REPEATABLE READ`・`SERIALIZABLE` でも最初のスナップショット文の**前**なら可能です。
- **ロックを取ったあとは拒否されます**(スタンバイ系モード)。ロックがリプレイを止め、待つセッションがロックを離さない循環が生まれ、デッドロック検出では捕まらないからです。
- **LSN は文字列リテラル**です。アプリケーションで組み立てるなら形式(`^[0-9A-F]+/[0-9A-F]+$`)を検証してください。

パターンはこうです。

```sql
-- プライマリ
INSERT INTO orders (...) VALUES (...) RETURNING id, pg_current_wal_lsn() AS lsn;

-- レプリカ(トランザクション外、他のクエリより先に)
WAIT FOR LSN '0/3A2B1C8' WITH (MODE 'standby_replay', TIMEOUT '1s');
SELECT * FROM orders WHERE id = 42;
```

## 5. INSERT ... ON CONFLICT DO SELECT — 1回で終わる get-or-create

`ON CONFLICT DO NOTHING RETURNING` は衝突した行を返しません。だから get-or-create はいつも2往復でした。

```sql
INSERT INTO users (email, name) VALUES ('a@example.com', 'A')
ON CONFLICT (email) DO NOTHING
RETURNING id;          -- 衝突すると0行

SELECT id FROM users WHERE email = 'a@example.com';   -- 2回目の往復
```

その間に別セッションがその行を消せば、また見つかりません。19 は衝突した行をその場で返します。

```sql
INSERT INTO users (email, name) VALUES ('a@example.com', 'A')
ON CONFLICT (email) DO SELECT
RETURNING id, email, name;
```

`RETURNING` は省略できますが、特定の列だけ受け取りたいときに使います。ロックも付けられます。

```sql
-- あればロックして読む、なければ入れる
INSERT INTO counters (name, value) VALUES ('visits', 1)
ON CONFLICT (name) DO SELECT FOR UPDATE
RETURNING value;
```

```mermaid
flowchart LR
  A["get-or-create"] --> B{"18 以前"}
  A --> C{"19"}
  B --> B1["INSERT ... DO NOTHING<br/>RETURNING"]
  B1 --> B2["0行なら<br/>SELECT をもう一度"]
  B2 --> B3["往復2回<br/>間に削除されると失敗"]
  C --> C1["INSERT ... DO SELECT<br/>RETURNING"]
  C1 --> C2["往復1回<br/>既存行をロックできる"]
```

権限が1つ増えます。`DO SELECT` はテーブルに **`SELECT` 権限**が必要で、`FOR UPDATE`・`FOR SHARE` を使うと少なくとも1列に `UPDATE` 権限も必要です。`DO NOTHING` だけだったサービスはここで権限エラーに出会うかもしれないので、デプロイ前に確認します。

## 6. 静かに良くなったところ

コードを変えなくても速くなるものです。

| 何が | 19 では |
|---|---|
| `NOT IN` | NULL がなければ `ANTI JOIN` に変換 |
| `LEFT JOIN` | より多くの場合に `ANTI JOIN` へ、一意な内側には `Memoize` まで |
| 集計 | 結合**前**に集計できる場合は前倒し(eager aggregation) |
| 外部キー検査 | 改善され、バルク INSERT がテストで約2倍 |
| `COPY FROM` | テキスト・CSV 入力に SIMD |
| `COPY TO` | **JSON 出力**に対応(`FORCE_ARRAY` で単一配列)、パーティションテーブルを直接出力 |
| `NOTIFY` | 通知を待つバックエンドだけを起こす(以前は大半が起きた) |
| TOAST 圧縮 | 既定が `pglz` → **`lz4`**(`wal_compression = on` も最良の方式を選択) |
| テーブルスキャン | 読みながらページを all-visible に → 以後の `VACUUM` の仕事が減る |
| `EXPLAIN` | `Memoize` のキャッシュ推定値、`ANALYZE` に WAL full-page バイト |

開発者向けの改善も少しあります。`lead()`・`lag()`・`first_value()`・`last_value()`・`nth_value()` の **`IGNORE NULLS`**、`random()` の日付・タイムスタンプ版、64ビット符号なし `oid8`、`jsonpath` の文字列メソッド(`lower()`・`replace()`・`split_part()` など)、`bytea` ↔ `uuid` キャスト。

## 7. アップグレード前に確認すること

`pg_upgrade` で移行するなら、まずこの表を見ます。特に**設定ファイルと監視クエリ**が静かに壊れる項目があります。

| 項目 | 19 では | やること |
|---|---|---|
| `io_workers` | **削除** | `io_min_workers`・`io_max_workers` へ。設定に残っていると起動エラー |
| JIT | **既定 off** | 分析クエリが多いシステムだけ `jit = on` |
| `md5` 認証 | 成功しても警告 | SCRAM へ移行 |
| RADIUS | **削除** | 別の認証方式へ |
| `standard_conforming_strings` | 常に `on` | バックスラッシュ表記のある古いダンプは 19 の `pg_dump` で取り直す |
| `max_locks_per_transaction` | 既定 64 → **128** | ロックスロットの割り当てが変わり、以前と同じ容量なら値を2倍に |
| `btree_gist` の `inet`/`cidr` インデックス | 既定 opclass が変更 | あると **`pg_upgrade` が拒否** — 事前に整理 |
| 名前に CR/LF | 禁止 | DB・ロール・テーブルスペース名を整理(アップグレード拒否) |
| `sync_error_count` | `sync_table_error_count` に改名 | 監視クエリを修正 |
| 待機イベント `BUFFERPIN`・`BufferPin` | `BUFFER`・`BufferCleanup` に改名 | ダッシュボード・アラートを修正 |
| `log_lock_waits` | **既定 on** | ログ量が増えうる。必要なら `deadlock_timeout` と合わせて調整 |
| TOAST 圧縮 | 新しい列から `lz4` | 既存列はそのまま(変えるには書き直し) |
| `MULE_INTERNAL` エンコーディング | 削除 | 別のエンコーディングでダンプ・復元 |
| 全文検索・`pg_trgm` | ロケール処理が変更 | `pg_upgrade` 後に該当インデックスを `REINDEX`、保存済み `tsvector` を再計算 |

チェックリストにするとこうです。

1. `postgresql.conf` から削除されたパラメータ(`io_workers`)を消す。
2. 18 と 19 で `SHOW ALL` を取り diff を見る。既定値が変わった項目(JIT、`log_lock_waits`、`max_locks_per_transaction`、TOAST 圧縮)がここで見つかる。
3. `pg_upgrade --check` で拒否条件(名前の CR/LF、`btree_gist` inet/cidr)を先に確認する。
4. 待機イベントやビュー列名を使うダッシュボードとアラートを直す。
5. アップグレード後に `ANALYZE` を実行し、重要なクエリ10本の `EXPLAIN (ANALYZE, BUFFERS)` を前後で比べる。

## まとめ

```mermaid
flowchart LR
  A["19 に上げる"] --> B["設定・監視の整理<br/>(io_workers、イベント名)"]
  B --> C["REPACK (CONCURRENTLY) で<br/>膨らんだテーブルを整理"]
  C --> D["プランが揺れるクエリだけ<br/>pg_stash_advice"]
  D --> E["EXPLAIN (ANALYZE, IO) で<br/>I/O を確認"]
  E --> F["レプリカ読み取りに<br/>WAIT FOR LSN"]
```

- **`REPACK (CONCURRENTLY)`** はテーブルを塞がずに整理します。ただし長時間開いたトランザクションがあると、そのトランザクションにはテーブルが**空に見えます。** 実行前に `pg_stat_activity` を見ます。
- **`pg_plan_advice`・`pg_stash_advice`** はプランを強制せず選択肢を狭めます。コアプランナが検討しない計画は出ず、不可能な助言は計画をより悪くしえます。
- **`WAIT FOR LSN`** はスタンバイの read-your-writes をサーバー内で解決します。トランザクションの最初の文として、`NO_THROW` なら戻り値を確認します。
- **`INSERT ... ON CONFLICT DO SELECT`** は get-or-create を1往復に減らします。`SELECT` 権限が必要です。
- アップグレードで静かに壊れるのはたいてい**設定ファイルと監視クエリ**です。`io_workers` 削除、JIT の既定値、`max_locks_per_transaction` 2倍、待機イベントの改名を先に確認します。
