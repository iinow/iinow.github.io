---
layout: post
title: "pgvector 1.0とハイブリッドサーチの実務設計 — HNSW、Iterative Scan、BM25、RRF、Spring AIまで"
summary: "pgvector 1.0のHNSW反復スキャン既定値と距離フィルタの罠、BM25拡張の比較、RRFハイブリッドSQL、Spring AI 2.1 PgVectorStoreの実SQLと運用まで整理します。"
image: /img/og/pgvector-hybrid-search-bm25-rrf-design-ja.png
image_alt: "pgvector 1.0とハイブリッドサーチの実務設計 — HNSW、Iterative Scan、BM25、RRF、Spring AIまで"
category: 開発
lang: ja
ref: pgvector-hybrid-search-bm25-rrf-design
permalink: /ja/posts/pgvector-hybrid-search-bm25-rrf-design/
---

<dl class="facts">
  <div><dt>pgvector</dt><dd class="long">1.0.0 <small>12-08</small></dd></div>
  <div><dt>pg_textsearch</dt><dd class="long">1.7.0 <small>12-24</small></dd></div>
  <div><dt>RRF 既定 k</dt><dd>60</dd></div>
  <div><dt>Spring AI</dt><dd class="long">2.1.1 <small>12-18</small></dd></div>
</dl>

埋め込みだけで作った検索は意味はよく見つけますが、**正確なトークン**の前では弱くなります。製品コード、エラーコード、遺伝子名、人名、最近生まれた固有名詞のように、埋め込みモデルがほとんど見たことのない単語は、ベクトル空間ではぼんやりした一点になります。逆にキーワード検索はその単語を正確に捕まえますが、言い換えた質問やタイプミスに弱いです。ハイブリッド検索は二つの結果リストをそれぞれ作り、**スコアではなく順位を合成して**両方を一緒に使います。

2026年12月は、このハイブリッド検索をPostgreSQLの中で行うには最もよい時期になりました。pgvector **1.0.0**が2026-12-08にリリースされ、HNSW反復インデックススキャンを既定で有効にしました。PostgreSQL **19**（2026-11-19）は`EXPLAIN (ANALYZE, IO)`で非同期I/Oを明らかにします。BM25側も揃いました — ParadeDB `pg_search` 0.28.4（2026-12-23）、Tiger Data `pg_textsearch` 1.7.0（2026-12-24）、TensorChord `VectorChord-bm25` 1.3.0（2026-11-24）。Spring AIは**2.1.1**（2026-12-17/18、Spring Boot 4.2.1ベース）で、事前計算したベクトルで書き込み（`upsert`）、そのベクトルで検索する（`similaritySearch(float[], …)`）道を開きました。

RAGパイプライン全体（チャンク分割・評価・Advisor）は[RAG パイプライン実践設計](/ja/posts/rag-production-pipeline-design/)で扱ったので、この記事はそのうち**検索レイヤーだけ**を深く掘ります。

1. ベクトル単独のすき間とPostgreSQLの中での選択
2. pgvector 1.0の変化とHNSW・IVFFlat・halfvec・二値量子化の設計
3. Iterative Scanとフィルタの罠 — 1.0で最初に見直すクエリ
4. `ts_rank`の限界、2026年のBM25拡張地図、RRFハイブリッドSQL
5. Spring AI 2.1 `PgVectorStore`の実務連携 — 実際のSQL・しきい値・ハイブリッド
6. 運用・モニタリング・障害対応・チェックリスト12項目

## 1. ベクトル単独のすき間とPostgreSQLの中での選択

### 1.1 ベクトル検索が見落とすもの

埋め込みモデルは文を意味空間の一点に圧縮します。「パスワードのリセット方法」と「パスワードを忘れた」を近くに置くのは得意ですが、コーパスに一度しか出ない識別子は、ただのトークンの一つとしてぼやけます。

公開ベンチマークの例が分かりやすいです。BEIR SciFactのテスト主張の一つ「CCL19 is absent within dLNs」にはケモカイン名`CCL19`が入っています。`nomic-embed-text`で埋め込み、pgvectorで最も近い要旨100件を尋ねたとき、正解の要旨はその中にありませんでした。一方BM25インデックスは`CCL19`が希少語であること（IDF）を計算し、その要旨を2位に上げました。

- **ベクトル検索** — 意味・言い換え・タイプミスに強いが、希少な識別子・正確な数字・固有名詞に弱い
- **キーワード検索** — 正確なトークンと希少語に強いが、言い換えた質問・同義語に弱い
- **ハイブリッド** — 二つのリストをRRF（Reciprocal Rank Fusion）のように順位で合成し、互いのすき間を埋める

ただしハイブリッドが常に勝つわけではありません。2026年12月に公開されたOpswareのBEIR測定では、`all-MiniLM-L6-v2`（弱い埋め込み）ではSciFact nDCG@10が0.645 → 0.710（+10%）、NFCorpusが0.316 → 0.352（+11%）と上がりましたが、`bge-base-en-v1.5`（強い埋め込み）のFiQAでは0.399 → 0.362（−9%）と下がりました。ベクトル側がずっと強いデータで弱いキーワードリストを同じ重みで混ぜると、上位10件をかえって壊します。だからこの記事の後半では**それぞれの半分の品質**と**重み**を先に見る方法を扱います。

### 1.2 PostgreSQLの中で vs Elasticsearch vs 専用ベクトルDB

ハイブリッド検索をどこに置くかは、「検索が製品の中核機能か」と「データ・権限・トランザクションがすでにどこにあるか」で分かれます。

| 項目 | PostgreSQL: pgvector + BM25拡張 | Elasticsearch / OpenSearch | 専用ベクトルDB |
|---|---|---|---|
| 整合性 | 同じDB・同じトランザクション・同じバックアップ/PITR | 元DB → 検索エンジンの同期（Outbox・CDC）が必要 | 別の複製パイプライン |
| 部品数 | pgvector + BM25拡張1つ（+アナライザ） | 検索クラスタ + 同期 | ベクトルDB + 元DB |
| ハイブリッド品質 | BM25 + RRF + （任意で）クロスエンコーダ。同義語・形態素解析の生態系は薄い | アナライザ・Nori・`rrf` retriever・リランカーの生態系が最も広い | ANN性能中心、語彙検索は製品次第 |
| 規模・運用 | 数千万ベクトルまで垂直拡張、パーティション・レプリカ・読み取り分散 | 大規模分散に強い、運用コスト高 | 大規模ANNに強い |
| 選ぶ基準 | 権限・フィルタ・結合が重要で、データがすでにPostgresにある | 検索体験が製品の中核、韓国語の解析品質が重要 | 検索負荷をDBと完全に分離したい |

すでにPostgreSQLのインデックス設計をしているなら、[PostgreSQLインデックス設計](/ja/posts/postgresql-index-design/)のB-Tree・部分インデックス・GIN・`EXPLAIN (ANALYZE, BUFFERS)`の読み方はそのまま検索インデックスに使えます。Elasticsearch側のNori解析・`rrf` retriever・無停止reindexと比べるなら[Elasticsearch実務設計](/ja/posts/elasticsearch-production-design/)を一緒に見るとよいです。

### 1.3 2026年12月の部品地図

記事執筆時点（2026-12-25）の最新バージョンは次のとおりです。

| 部品 | 最新版（日付） | ライセンス | この記事で使う要点 |
|---|---|---|---|
| pgvector | `1.0.0` (2026-12-08) | PostgreSQL | HNSW反復スキャン既定、インデックス非同期I/O、vacuum進捗 |
| PostgreSQL | `19` (2026-11-19) | PostgreSQL | `EXPLAIN (ANALYZE, IO)`、AIOワーカーの自動スケール |
| `pg_search`（ParadeDB） | `0.28.4` (2026-12-23) | AGPL-3.0 | `USING paradedb`（旧`bm25`別名）、`pdb.score`、テキスト・ベクトル・フィルタを1インデックスに |
| `pg_textsearch`（Tiger Data） | `1.7.0` (2026-12-24) | PostgreSQL | `USING bm25`、`<@>`の負スコア、1.7のマルチフィールド・フィルタプッシュダウン |
| `VectorChord-bm25`（TensorChord） | `1.3.0` (2026-11-24) | AGPL-3.0 または ELv2 | `tsvector` + `pg_tokenizer`、`<&>`演算子 |
| Spring AI | `2.1.1` (2026-12-17/18) | Apache-2.0 | `PgVectorStore`、`upsert`、クエリ埋め込みでの直接検索 |

マネージドサービスには選択肢がもっとあります。Neonは自社の`lakebase_text`（`lakebase_bm25`インデックス、`tsvector`と`<@>`を維持）で`pg_search`を置き換え、PlanetScale Postgresは`tin`拡張（TINQL、`==>`演算子、`tin.score(ctid)`）を出しました。マネージドでは**提供元が読み込んでいる`shared_preload_libraries`の一覧**が実質的に選択を決めます。`pg_search`も`pg_textsearch`もサーバ再起動が必要なpreloadライブラリだからです。

### 1.4 検索全体の流れ

```mermaid
flowchart TB
  Q["ユーザーの質問"] --> E["埋め込み生成<br/>モデル1回呼び出し"]
  Q --> T["BM25 クエリテキスト"]
  E --> V["ベクトル枝: HNSW 上位100"]
  T --> L["語彙枝: BM25 上位100<br/>一致行のみ"]
  V --> R["RRF 合算<br/>weight / (60 + rank)"]
  L --> R
  R --> K["上位10件<br/>同じフィルタを適用"]
  K --> C["任意: 再ランク<br/>クロスエンコーダ"]
```

大事な点が二つあります。① **クエリ埋め込みは一度だけ**作り、両方の枝で使います。② それぞれの枝は最終件数（10）よりずっと多い候補（100〜200）を渡します。RRFはどちらの枝にも返らなかった行を後から復活させられません。

## 2. pgvector 1.0の変化とインデックス・量子化の設計

### 2.1 1.0.0が変えたもの

pgvector 1.0.0は2026-12-08に出ました。チェンジログとアップグレードノートで運用に影響する項目は次のとおりです。

- **HNSW反復インデックススキャンが既定で有効** — 0.8.xの既定は`off`でしたが、1.0では`strict_order`が既定です。フィルタで`LIMIT`が埋まらないとインデックスをさらにたどります。距離フィルタのクエリで性能低下がありうるため、アップグレードノートが別の警告を付けています（3節）。
- **IVFFlatの既定`probes`が`sqrt(lists)`に変更** — 既定値`-1`は「`sqrt(lists)`を使え」という意味です。以前どおりにするには`ALTER DATABASE dbname SET ivfflat.probes = 1;`。
- **インデックスの非同期I/O対応** — ハードウェアに合わせて`effective_io_concurrency`を設定するよう勧めています。PostgreSQL 18からこの既定値は16（以前は1）、`maintenance_io_concurrency`も16（以前は10）です。`SHOW effective_io_concurrency;`で確認します。
- **インデックスvacuumの進捗** — `SET client_min_messages = DEBUG; VACUUM table_name;`で進行が見えます。HNSW vacuumのメモリ使用も減りました。
- **`EXPLAIN (SETTINGS)`にGUC出力** — 実行プランで実際に使われた`hnsw.*`・`ivfflat.*`の値を一緒に見られます。
- **`sparsevec`用の`vector_dims`**、halfvecのF16C/SVE2・bitのSVE・AVX-512Fポータブルビルドの最適化、IVFFlatスキャンの高速化。
- **PostgreSQL 13・14のサポート終了** — 1.0はPostgreSQL 15+のみです。
- 修正: `LIMIT`のないクエリでインデックススキャンが使われる問題、NaN距離の並び、並列ビルドのHOTチェーン処理、HNSW vacuum中の反復スキャンのエラーなど。

チェンジログの次の行`1.0.1 (unreleased)`には、**HNSW vacuum中のレプリカでのインデックススキャンのエラー**とmusl aarch64ビルドの修正が書かれています。2026-12-25時点では未リリースなので、1.0.0をレプリカやHNSW vacuumと一緒に使うならパッチの知らせを確認しましょう。

### 2.2 HNSW vs IVFFlat vs NONE

| 項目 | `HNSW`（既定） | `IVFFlat` | `NONE`（厳密検索） |
|---|---|---|---|
| 構造 | 多層グラフ | ベクトルを`lists`個にクラスタリング | インデックスなし、全距離を計算 |
| ビルド・メモリ | 遅く、メモリを多く使う | 速くメモリは少ない、学習にデータが必要 | なし |
| クエリ性能 | 速度・再現率のバランスが最良 | HNSWより遅く再現率も低い | 正確だが大きい表では遅い |
| 主な設定 | `m=16`、`ef_construction=64`、`hnsw.ef_search=40` | `lists`、`ivfflat.probes=-1`（=`sqrt(lists)`） | なし |
| 使う場面 | ほとんどの本番 | メモリ・ビルド時間が厳しいとき | 数万行以下、評価用の基準 |

```sql
-- HNSW: データがなくても作れる
CREATE INDEX CONCURRENTLY documents_embedding_hnsw
  ON documents USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

BEGIN;
SET LOCAL hnsw.ef_search = 100;   -- 既定40。高いほど再現率↑ 速度↓
SELECT id FROM documents
ORDER BY embedding <=> $1::vector(1536)
LIMIT 10;
COMMIT;
```

IVFFlatの`lists`は、行が100万件以下なら`rows / 1000`、それ以上なら`sqrt(rows)`が文書の出発点です。インデックスはデータを入れた後に作ります。どちらも**`ORDER BY`が距離演算子の昇順で、`LIMIT`がある**必要があります。`ORDER BY 1 - (embedding <=> $1) DESC`のように式を包むとインデックスは使われません。

もう一つ、行が5,000件程度と少ないとプランナは全体スキャンを選びます。2026年10月の測定では、5,000行の表で厳密検索が16.6 ms、HNSWを強制したスキャンが1.5 msでした。**小さい表ではまず`EXPLAIN`でインデックス使用を確認**し、本番で無理に変えるときは`SET LOCAL enable_seqscan = off`を測定用にだけ使います。

### 2.3 型・次元・インデックスの限界

pgvector 1.0の保存サイズとインデックスの限界は次のとおりです。

| 型 | 保存サイズ | インデックス上限 | 距離演算子 |
|---|---|---|---|
| `vector(n)` | `4n + 8` B | 2,000次元 | `<->` L2、`<#>` 負の内積、`<=>` コサイン、`<+>` L1 |
| `halfvec(n)` | `2n + 8` B | 4,000次元 | 同じ |
| `bit(n)` | `n / 8 + 8` B | 64,000次元 | `<~>` Hamming、`<%>` Jaccard |
| `sparsevec(n)` | 非ゼロ要素あたり`8` B + 16 B | 非ゼロ要素1,000個 | `<->`、`<#>`、`<=>`、`<+>` |

保存自体は`vector`・`halfvec`が16,000次元、`sparsevec`が非ゼロ16,000個まで可能ですが、**インデックス**は上の表の限界があります。`NULL`ベクトルとコサイン距離のゼロベクトルはインデックスに入らないので、`embedding`列は`NOT NULL`にし、空のチャンクは投入前に除きます。

2,000次元を超えるモデル（例: 3,072次元）は`halfvec`式インデックスで4,000次元まで覆えます。保存は元のまま、インデックスとクエリだけ半精度にします。

```sql
-- 1,536次元 vector を halfvec の式インデックスに（保存は元のまま）
CREATE INDEX CONCURRENTLY documents_embedding_half
  ON documents USING hnsw ((embedding::halfvec(1536)) halfvec_cosine_ops);

SELECT id, content
FROM documents
ORDER BY embedding::halfvec(1536) <=> $1::halfvec(1536)
LIMIT 20;
```

### 2.4 量子化・圧縮の判断

1,536次元・100万文書では保存量の差が大きくなります。

| 保存形態 | 文書あたり | 100万文書 | 備考 |
|---|---|---|---|
| `vector(1536)` | 6,152 B | 約5.7 GiB | 既定 |
| `halfvec(1536)` | 3,080 B | 約2.9 GiB | `vector`の半分のサイズで保存 |
| `bit(1536)` | 200 B | 約191 MiB | 二値量子化、再ランク必須 |
| `halfvec` + `bit`インデックス | 3,080 B + 200 B | 約3.1 GiB | インデックスが`shared_buffers`を超える大規模向け |

```sql
-- 二値量子化インデックス + 元ベクトルで再ランク: Hammingで50〜100件を引き、コサインで並べ直す
CREATE INDEX CONCURRENTLY documents_embedding_bq
  ON documents USING hnsw ((binary_quantize(embedding)::bit(1536)) bit_hamming_ops);

SELECT id, content
FROM (
  SELECT id, content
  FROM documents
  WHERE tenant_id = 42
  ORDER BY binary_quantize(embedding)::bit(1536) <~> binary_quantize($1::vector(1536))
  LIMIT 50
) candidates
ORDER BY embedding <=> $1::vector(1536)
LIMIT 10;
```

選び方は単純です。

- **1,536次元以下でインデックスがメモリに収まる** → `vector`（または`halfvec`）+ HNSW。既定値から始めます。
- **2,000次元超** → `halfvec`式インデックス（最大4,000次元）またはsubvectorインデックス。
- **数千万ベクトルでインデックスがメモリを超える** → 二値量子化インデックス + 元ベクトルでの再ランク。再現率は自分のクエリで必ず測ります。再ランクの候補数（50〜100）を増やすと再現率が上がり遅延も増えます。

### 2.5 インデックスのビルド・保守

- **`CREATE INDEX CONCURRENTLY`**で書き込みのブロックを避けます。HNSWビルドは`maintenance_work_mem`にグラフが収まるとずっと速く、収まらないと`NOTICE: hnsw graph no longer fits into maintenance_work_mem after N tuples`が出ます。`max_parallel_maintenance_workers`で並列ビルドも使います（文書の例は7 + リーダー）。
- **進捗**は`pg_stat_progress_create_index`で見ます。HNSWは`initializing` → `loading tuples`、IVFFlatは`performing k-means` → `assigning tuples` → `loading tuples`の順です。
- **vacuum** — HNSWはvacuumが長引くことがあり、遅い場合の文書の勧めは`REINDEX INDEX CONCURRENTLY index_name;`の後に`VACUUM table_name;`です。1.0から`SET client_min_messages = DEBUG; VACUUM table_name;`で進捗が見えます。Autovacuumのチューニングとwraparoundの兆候は[PostgreSQLのVACUUMとAutovacuum設計](/ja/posts/postgresql-vacuum-autovacuum-tuning/)にまとめてあります。
- **サイズ**は`SELECT pg_size_pretty(pg_relation_size('documents_embedding_hnsw'));`で見ます。

## 3. Iterative Scanとフィルタの罠 — 1.0で最初に見直すクエリ

### 3.1 post-filter問題と反復スキャンの設定

pgvectorのHNSWインデックススキャンはまず`hnsw.ef_search`（既定40）個の候補を集め、その後にPostgreSQLが`WHERE`を適用します。フィルタの選択性が10%なら40件のうち平均4件しか残りません。反復インデックススキャン（iterative index scan）は結果が`LIMIT`を埋めるまでインデックスをさらにたどる機能で、0.8.0で入り、0.8.xまでは既定`off`でしたが、**1.0からHNSWの既定が`strict_order`**です。

| 設定 | 1.0の既定 | 説明 |
|---|---|---|
| `hnsw.iterative_scan` | `strict_order` | `off` / `relaxed_order` / `strict_order` |
| `hnsw.max_scan_tuples` | 20,000 | 反復スキャンが訪問する最大タプル数（近似。初期スキャンには適用されない） |
| `hnsw.scan_mem_multiplier` | 1 | スキャンメモリ上限 = `work_mem` × この値 |
| `ivfflat.iterative_scan` | `off` | `relaxed_order`のみ対応 |
| `ivfflat.max_probes` | 32,768 | 探索する最大リスト数（`probes`より小さければ`probes`を使用） |

```mermaid
flowchart TB
  A["距離順で上位10件を要求"] --> B["HNSW 初期探索: 候補40件"]
  B --> C["WHERE フィルタを適用"]
  C --> D{"LIMIT 以上の件数か?"}
  D -- "はい" --> E["返却"]
  D -- "いいえ" --> F{"max_scan_tuples 20,000<br/>に到達?"}
  F -- "いいえ" --> G["インデックスをさらに探索"]
  G --> C
  F -- "はい" --> H["残った行だけ返却"]
```

### 3.2 strict_order vs relaxed_order

- **`strict_order`**（1.0の既定） — 返却結果は距離の順序を正確に守ります。同じ条件で`relaxed_order`より再現率が低いことがあります。
- **`relaxed_order`** — 結果が距離順から少しずれることがありますが、より深く探索して再現率が高くなります。ずれが問題なら具体化CTEで並べ直します。PostgreSQL 17以降では`distance + 0`のように式をもう一度包まないと、外側の`ORDER BY`が再評価されません。

```sql
SET LOCAL hnsw.iterative_scan = relaxed_order;

WITH relaxed_results AS MATERIALIZED (
  SELECT id, embedding <=> $1::vector(1536) AS distance
  FROM documents
  WHERE tenant_id = 42
  ORDER BY distance
  LIMIT 10
)
SELECT id, distance
FROM relaxed_results
ORDER BY distance + 0;   -- PostgreSQL 17+ で必要
```

### 3.3 距離フィルタの劣化 — 1.0へのアップグレードで最初に見ること

pgvector 1.0のアップグレードノートは、**`WHERE`に距離フィルタを直接書いたクエリ**を危険だと明記しています。

```sql
-- 1.0で遅くなりうる形
SELECT id FROM documents
WHERE embedding <=> $1::vector(1536) < 0.05
ORDER BY embedding <=> $1::vector(1536)
LIMIT 10;
```

理由はPostgreSQL実行器の現在の挙動です。距離条件は距離順の手前の区間でしか真になりませんが、実行器はインデックスに「ここから先はもう通らない」と伝えられません。そのため`LIMIT 10`が埋まらないと、反復スキャンは`hnsw.max_scan_tuples`（20,000）に届くまで続きます。

2026-12-17に公開された100万Wikipediaベクトルでの測定（pgvector 1.0.0、コサイン距離`< 0.05`、`LIMIT 10`）は規模を示します。条件を満たす行が平均0.06件しかなく、`LIMIT`はほとんど埋まりませんでした。

| バージョン・形態 | 平均 ms | p95 ms | フィルタで除外した行 | 共有バッファ hit |
|---|---|---|---|---|
| 0.8.7 HNSW、元のクエリ | 1.16 | 1.68 | 40 | 1,387 |
| 1.0.0 HNSW、元のクエリ | 68.65 | 134.44 | 19,991 | 101,493 |
| 1.0.0 HNSW、MATERIALIZED CTE | 0.78 | 1.14 | — | — |

平均で約59倍遅くなった計算です。pgvector 1.0.0 + PostgreSQL 18.7で、しきい値の中に5行があり`LIMIT 10`を付けた別の測定でも、中央値が3.0 ms（0.8.7）→ 219 ms（1.0.0）に上がり、CTEで直した形は2.1 msでした。

```mermaid
flowchart TB
  subgraph S1["元のクエリ: WHERE に距離フィルタ"]
    direction TB
    A1["HNSW スキャン開始"] --> B1["WHERE 距離 0.05 未満"]
    B1 --> C1{"LIMIT 10 を満たした?"}
    C1 -- "いいえ" --> D1["20,000件まで反復スキャン"]
    C1 -- "はい" --> E1["返却"]
  end
  subgraph S2["MATERIALIZED CTE: 距離フィルタを外へ"]
    direction TB
    A2["CTE: 近い順に10件<br/>HNSWスキャン"] --> B2["外側で 0.30 未満フィルタ"]
    B2 --> C2["最大10件返却（速い）"]
  end
```

直し方は、**具体化したCTEの中で近いk件を引き、距離フィルタを外側に置く**ことです。メタデータのフィルタは内側に置きます。

```sql
-- 推奨形: 距離フィルタをCTEの外へ
WITH nearest_items AS MATERIALIZED (
  SELECT id, embedding <=> $1::vector(1536) AS distance
  FROM documents
  WHERE tenant_id = 42
  ORDER BY distance
  LIMIT 10
)
SELECT id, distance
FROM nearest_items
WHERE distance < 0.30
ORDER BY distance;
```

ここで意味が一つ変わる点を覚えておきます。CTE内の`LIMIT 10`がフィルタより先にかかるので、10件のうち7件だけがしきい値を通ると**7件しか返らない**です。しきい値の中で10件を保証するには、CTEの`LIMIT`を50〜100のように大きくし、外側で`LIMIT 10`をかけます。厳密検索なら元のクエリと同じ集合ですが、HNSW近似検索ではスキャンする候補が変わり結果が少し違うことがあるので、自分のデータで再現率を確認します。

クエリをすぐ直せないなら、データベースの既定値を戻します。

```sql
-- 新しいセッションから適用される。コネクションプールは入れ替えが必要
ALTER DATABASE appdb SET hnsw.iterative_scan = off;

-- セッション・トランザクション単位で切る
SET hnsw.iterative_scan = off;
BEGIN;
SET LOCAL hnsw.iterative_scan = off;
SELECT ...;
COMMIT;
```

`off`に戻すと1.0以前と同じく、フィルタの強い一般のクエリで結果が`LIMIT`より少なくなる問題が戻ります。だから推奨順序は ① 距離フィルタのクエリをCTEに直す → ② 直すまでの応急処置としてだけ`off` → ③ メタデータフィルタのクエリは反復スキャンを有効のまま残す、です。

### 3.4 フィルタの種類別設計

| フィルタ | 推奨インデックス・戦略 | 例 |
|---|---|---|
| 等値・範囲（テナント、カテゴリ、日付） | B-Treeまたは複合B-Tree | `CREATE INDEX ON documents (tenant_id, created_at);` |
| 選択性の高い少数の値 | 部分HNSWインデックス | `USING hnsw (embedding vector_cosine_ops) WHERE (tenant_id = 42)` |
| テナント分離 | `PARTITION BY LIST (tenant_id)`またはテーブル分離 | テナントごとにHNSWグラフを分ける |
| JSONBメタデータ（Spring AIの既定テーブル） | GIN `jsonb_path_ops`式インデックス | 下記 |
| 距離しきい値 | MATERIALIZED CTEの外側でフィルタ | 3.3 |
| ベクトル + メタデータ + しきい値 | CTE内にメタデータフィルタ、外側に距離フィルタ | 3.3 |

複数テナントが一つのHNSWインデックスを共有すると、あるテナントのベクトルが別テナントの再現率と速度に影響します。pgvectorの文書はマルチテナンシーにリストパーティションかテーブル分離を勧めています。

Spring AIが作る`vector_store`テーブルのように`metadata`が`json`型なら、フィルタ述語`metadata::jsonb @@ '…'::jsonpath`に合わせて**式GINインデックス**を作ります。

```sql
CREATE INDEX CONCURRENTLY vector_store_metadata_gin
  ON vector_store USING gin ((metadata::jsonb) jsonb_path_ops);
```

### 3.5 EXPLAINで見ること

```sql
SET hnsw.ef_search = 100;

EXPLAIN (ANALYZE, BUFFERS, SETTINGS)
SELECT id
FROM documents
WHERE tenant_id = 42
ORDER BY embedding <=> $1::vector(1536)
LIMIT 10;
```

- **`Settings:`行** — 1.0で追加された`EXPLAIN (SETTINGS)`の出力で、`hnsw.iterative_scan`・`hnsw.ef_search`などの実際の値を確認します。
- **`Rows Removed by Filter`** — 数万に近ければ、3.3の距離フィルタ劣化やフィルタ用インデックスの欠如を疑います。
- **`Buffers: shared hit/read`** — 反復スキャンがどれだけバッファを読んだか。測定ではhitが1,387 → 101,493に増えました。
- **PostgreSQL 19**なら`EXPLAIN (ANALYZE, BUFFERS, IO)`でAIOのプリフェッチ（`Prefetch`・`I/O`行）まで見え、`auto_explain.log_io`でログにも残せます。pgvectorのインデックスページ読み取りはまだこの行に出ないことがあるので、表読み取り・bitmapスキャン側に使います。PostgreSQL 19の他の変化は[PostgreSQL 19 — REPACK から pg_plan_advice まで](/ja/posts/postgresql-19/)にまとめました。
- **厳密検索と比較** — `BEGIN; SET LOCAL enable_indexscan = off; SELECT …; COMMIT;`で同じクエリを実行し、サンプルのクエリで上位10件の重なり（recall@10）を測ります。

## 4. ts_rankの限界、2026年のBM25拡張地図、RRFハイブリッドSQL

### 4.1 ts_rank・ts_rank_cdは一致には強く、順位付けには弱い

PostgreSQL内蔵の全文検索は`tsvector`と`tsquery`で**一致**をうまく取ります。しかし`ts_rank`は一文書内の語の頻度だけを見て、`ts_rank_cd`はカバー密度（語がどれだけ近いか）まで見ます。**コーパス全体の希少性（IDF）はどちらも見ません。** ストップワードを除いた後なら`"the"`と`"CCL19"`の重みは同じで、文書長の正規化も任意のフラグ（1, 2, 4, 8, 16, 32）を付けたときだけ入ります。

クエリの解析も罠です。`plainto_tsquery`と`websearch_to_tsquery`は残った語の間に**AND（`&`）を入れます**。平均12.5語の自然言語の質問なら、文書がすべての語を含まなければ一致しません。SciFactの300件のテスト主張のうち**274件**でキーワード側は空の結果を返し、ORに変えても`ts_rank_cd`のnDCG@10は0.330にとどまりました。

| 項目 | `ts_rank` | `ts_rank_cd` | BM25 |
|---|---|---|---|
| スコアの材料 | 文書内の語の頻度 | 頻度 + 近接度（カバー密度） | 頻度の飽和（`k1`）+ 文書長（`b`）+ コーパスIDF |
| 希少語の重み（IDF） | なし | なし | あり |
| 文書長の正規化 | フラグのみ | フラグのみ | 標準搭載（`b=0.75`） |
| 上位kプッシュダウン | 不可（GINは一致だけ、全一致行を採点して整列） | 不可 | 可能（インデックスがtop-kを返す） |
| 実測nDCG@10（SciFact） | — | 0.330（OR） | 0.688（`pg_textsearch`） |

ANDをORに変えるには、`plainto_tsquery`の`&`を`|`に置き換えます。ただしORでも`ts_rank_cd`は一致行すべてを採点します。SciFactでRRFに`ts_rank_cd`（OR）を使ったクエリのp50が19.88 ms（p95 57.29 ms）、`pg_textsearch`のBM25単独が0.21 ms、`pg_textsearch`のRRFが1.63 msという測定があります。

```sql
-- plainto_tsquery の AND を OR に変え「どれかの語を含む」一致にする
SELECT replace(plainto_tsquery('english', $1)::text, ' & ', ' | ')::tsquery;
```

### 4.2 2026年12月のBM25拡張比較

| 拡張 | 配布・ライセンス | インデックス・演算子 | 特徴・制約 |
|---|---|---|---|
| `pg_search`（ParadeDB）0.28.4 | AGPL-3.0、`shared_preload_libraries='pg_search'` | `USING paradedb (…)`（0.25+）、`USING bm25`互換別名、`pdb.score(id)`、`\|\|\|` OR・`&&&` AND | テキスト・ベクトル・フィルタを1インデックスに。0.28からpgvectorは任意。ベクトルインデックスは静的データ向き |
| `pg_textsearch`（Tiger Data）1.7.0 | PostgreSQLライセンス、`shared_preload_libraries='pg_textsearch'` | `USING bm25 (content)` + `text_config`、`<@>`負スコア、`to_bm25query(text, 'idx')` | PG 17〜19。1.7のマルチフィールド`bm25_field(…)`・フィルタプッシュダウン。`k1=1.2`、`b=0.75` |
| `VectorChord-bm25`（TensorChord）1.3.0 | AGPL-3.0またはELv2、`vchord_bm25`+`pg_tokenizer` preload | `USING bm25 (terms bm25_ops)`、`tsvector <&> to_bm25query(tsvector, 'idx')` | `pg_tokenizer`で韓国語・日本語（Lindera）、中国語（Jieba）を分割 |
| `lakebase_text`（Neon） | Neon Lakebase専用 | `USING lakebase_bm25 (vector)`、`<@>` | `tsvector`維持、Block-Max WAND top-k。マネージドのみ |
| `Tin`（PlanetScale） | PlanetScale Postgres専用 | `USING tin`、`==>`、`tin.score(ctid)` | TINQL質問言語（フレーズ・近接・ワイルドカード） |

選ぶ前に知っておきたい制約が三つあります。

- **`bm25`アクセスメソッド名の衝突** — `pg_search`は0.25から主な名前を`paradedb`に変えましたが`bm25`別名を互換用に残し、`pg_textsearch`はアクセスメソッド名が`bm25`です。同じDBに入れると二つ目が`access method "bm25" already exists`で失敗します（PIGSTYのパッケージ文書も衝突を明記）。同じサーバーに入れるにしても**データベースを分けます**。どちらも`shared_preload_libraries`に名前を足して再起動しないと`CREATE EXTENSION`できません。
- **韓国語・CJK** — PostgreSQL内蔵のtext search設定に韓国語設定はなく、`to_tsvector`は空白と句読点でしか分けません。`pg_textsearch`はPostgreSQLのtext search設定をそのまま使うので、韓国語が重要なら別の分割（前処理でのトークン化、または`pg_tokenizer`のLinderaを使う`VectorChord-bm25`）や、`pg_search`のトークナイザ（例: `pdb.icu`）を検討します。韓国語の形態素品質が最重要なら[Elasticsearch実務設計](/ja/posts/elasticsearch-production-design/)のNori側が今も強いです。
- **アップグレード** — `pg_textsearch` 1.7.0は新しいインデックス形式（v10ヘッダー）を書くので、**すべてのレプリカを先に上げてから**書き込み・保守を許可するよう案内しています。`pg_search` 0.28はPostgreSQL 19でビルドできますが、19用の事前ビルドパッケージ・イメージはまだ出ていないとリリースノートにあります。

```sql
-- pg_textsearch: インデックスとクエリ
CREATE EXTENSION pg_textsearch;

CREATE INDEX documents_content_bm25
  ON documents USING bm25 (content)
  WITH (text_config = 'english', k1 = 1.2, b = 0.75);

SELECT id, content <@> to_bm25query($1, 'documents_content_bm25') AS score
FROM documents
ORDER BY content <@> to_bm25query($1, 'documents_content_bm25')
LIMIT 10;
```

`<@>`は整列方向を合わせるために**BM25スコアを負で**返します。一致する行は負、一致しない行は`0`です。そのため`LIMIT`が一致数より大きいと0点の行が後ろに混ざります。ハイブリッドのRRF枝では、外側で`WHERE score < 0`を掛けて一致行だけ残します。

### 4.3 測定値で選ぶ

2026-10-03に公開されたBEIR SciFact（5,183要旨・300クエリ）とNFCorpus（3,633文書・323クエリ）の測定は、この差を一つの表で示します。`pg_search` 0.25.11、`pg_textsearch` 1.5.1、pgvector 0.8.4、`nomic-embed-text`、RRF `k=60`、枝の上位100件が条件です。

| 方式 | SciFact nDCG@10 | NFCorpus nDCG@10 | SciFact p50 |
|---|---|---|---|
| `ts_rank_cd`、AND（`websearch_to_tsquery`） | 0.072 | 0.206 | — |
| `ts_rank_cd`、OR | 0.330 | 0.235 | — |
| BM25 `pg_textsearch` | 0.688 | 0.325 | 0.21 ms |
| BM25 `pg_search` | 0.685 | 0.323 | 0.68 ms |
| ベクトルHNSW（pgvector） | 0.703 | 0.347 | 1.51 ms |
| RRF `ts_rank_cd`（OR）+ ベクトル | 0.594 | 0.324 | 19.88 ms |
| RRF `pg_textsearch` + ベクトル | 0.727 | 0.356 | 1.63 ms |
| RRF `pg_search` + ベクトル | 0.735 | 0.358 | 2.30 ms |

読み方は三つです。

1. **`ts_rank_cd`をキーワード半分に使ったRRFはベクトル単独より悪化しました**（0.703 → 0.594）。キーワードリストの順位品質が低いと、同じ重みのRRFがよいベクトル結果を引き下げます。
2. **BM25をキーワード半分に使うと融合がベクトル単独を上回りました**（SciFact +3〜5%、NFCorpus +3%）。二つのBM25実装の差は小数第3位の水準です。
3. **コスト** — RRF + BM25はp50がベクトル単独と同程度（1.63〜2.30 ms vs 1.51 ms）で、`ts_rank_cd`のRRFは19.88 msと遅いです。GINは一致は探せても順位は付けられず、一致行すべてを採点してから整列するからです。

この数値は公開データセットでの測定なので、自分のデータの正解には代わりません。導入前に自分のクエリ50〜100件へラベルを付け、nDCG@10・recall@10を比べます。

### 4.4 RRFの式とハイブリッドSQL

RRF（Reciprocal Rank Fusion）はCormack、Clarke、BüttcherがSIGIR 2009で提案した方法です。文書dのスコアは、各結果リストでの順位`rank`（1から）を`weight / (k + rank)`に変えて足し合わせます。

```text
RRF(d) = Σ_b   weight_b / (k + rank_b(d))      (rank は1から、k = 60)
```

- **なぜ順位か** — コサイン距離（0〜2）とBM25スコア（クエリごとにスケールが変わる）はそのまま足せません。順位はスケールが同じです。
- **`k`** — 既定`k = 60`は論文が固定した値で、ParadeDBの文書も慣例として使います。kを変える影響は小さく（SciFact nDCG@10: `k=10` 0.738、`k=60` 0.727、`k=300` 0.726）、まず60のままキーワード半分の品質を整えます。
- **枝の`LIMIT`** — 最終10件なら各枝から100〜200件を引きます。リストにない行は後から復活できません。ParadeDBの文書もtop-10には枝あたり100〜200件を勧めています。
- **同じ対象条件** — 両方の枝の`WHERE`に同じテナント・権限・バージョンのフィルタを入れ、同じ行集合で順位を付けます。
- **決定的な同点処理** — 各枝の並びと最終の並びに`id`の補助キーを入れ、同じ質問が同じリストを返すようにします。

```mermaid
flowchart TB
  Q["質問: 埋め込み + テキスト"] --> V["ベクトル枝: HNSW 上位100"]
  Q --> L["語彙枝: BM25 上位100<br/>負のスコアのみ"]
  V --> VR["順位ごとに<br/>weight / (60 + rank)"]
  L --> LR["順位ごとに<br/>weight / (60 + rank)"]
  VR --> SUM["同じ id を合算"]
  LR --> SUM
  SUM --> OUT["rrf_score DESC, id ASC<br/>LIMIT 10"]
```

```sql
-- pgvector 1.0 + pg_textsearch 1.7 でのハイブリッドRRF 1本のSQL
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION pg_textsearch;   -- shared_preload_libraries = 'pg_textsearch'

CREATE TABLE documents (
  id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id bigint NOT NULL,
  content   text   NOT NULL,
  embedding vector(1536) NOT NULL
);

CREATE INDEX documents_embedding_hnsw
  ON documents USING hnsw (embedding vector_cosine_ops);
CREATE INDEX documents_content_bm25
  ON documents USING bm25 (content) WITH (text_config = 'english');
CREATE INDEX documents_tenant ON documents (tenant_id);

-- $1 = クエリ埋め込み vector(1536)、$2 = tenant_id、$3 = クエリテキスト
WITH branches AS (
  -- ベクトル枝: 近い100件
  SELECT id,
         ROW_NUMBER() OVER (ORDER BY distance, id) AS rank,
         1.0 AS weight
  FROM (
    SELECT id, embedding <=> $1::vector(1536) AS distance
    FROM documents
    WHERE tenant_id = $2
    ORDER BY embedding <=> $1::vector(1536)
    LIMIT 100
  ) v
  UNION ALL
  -- 語彙枝: BM25上位100件のうち一致行（負のスコア）だけ
  SELECT id,
         ROW_NUMBER() OVER (ORDER BY score, id) AS rank,
         1.0 AS weight
  FROM (
    SELECT id, content <@> to_bm25query($3, 'documents_content_bm25') AS score
    FROM documents
    WHERE tenant_id = $2
    ORDER BY content <@> to_bm25query($3, 'documents_content_bm25')
    LIMIT 100
  ) l
  WHERE score < 0
),
fused AS (
  SELECT id, SUM(weight / (60 + rank)) AS rrf_score
  FROM branches
  GROUP BY id
)
SELECT d.id, d.content, f.rrf_score
FROM fused f
JOIN documents d USING (id)
ORDER BY f.rrf_score DESC, d.id
LIMIT 10;
```

`pg_search` 0.28で同じものを作ると、1つのインデックスがテキスト・ベクトル・フィルタを覆います。

```sql
-- ParadeDB pg_search 0.28: テーブルに1つのParadeDBインデックス
CREATE INDEX documents_search_idx ON documents
USING paradedb (id, content, tenant_id, embedding vector_cosine_ops)
WITH (key_field = 'id');

-- 語彙枝（||| は OR、&&& は AND） — ベクトル枝は ORDER BY embedding <=> $1
SELECT id, ROW_NUMBER() OVER (ORDER BY pdb.score(id) DESC, id) AS rank
FROM documents
WHERE content ||| $3
  AND tenant_id = $2
ORDER BY pdb.score(id) DESC, id
LIMIT 100;
```

### 4.5 融合方式の選択と再ランク

| 方式 | 長所 | 短所・注意 |
|---|---|---|
| RRF（既定） | チューニングする値がほぼなく、スケールに安全 | 順位情報だけを使う（スコア差を無視）、弱い枝がよい側を引き下げうる |
| RRF + 枝の重み | 片方が弱いとき`weight`で下げる（例: 1.0 vs 0.7） | 重みはラベル付きクエリで決める必要 |
| 正規化スコアの重み付き和 | スコアの大きさも反映、ラベルがあればRRFを超えうる | min-max正規化・重み調整にクエリのラベルが必要。SciFact測定ではRRF `k=10`と同じ0.737に到達 |
| クロスエンコーダ再ランク | 上位10件の品質を最も上げる | 候補20〜50件に追加の遅延・コスト。pgvector READMEもハイブリッドの組み合わせとして例示 |

2026-10-03の測定では、正規化スコアの重み付き和がSciFact 0.737・NFCorpus 0.360でRRF `k=10`と事実上同じでした。`ts_rank_cd`にベクトル側の重み0.8を付けても0.709で、ベクトル単独（0.703）をわずかに超えるレベルでした。ラベル付きクエリがなければRRFが既定として妥当です。ラベルがあるなら、RRFの`k`・重みをいじるより**キーワード半分をBM25に替えること**のほうが結果を大きく動かしました。

## 5. Spring AI 2.1 PgVectorStoreの実務連携 — 実際のSQL・しきい値・ハイブリッド

### 5.1 バージョン・依存・設定

Spring AI 2.1.1は2026-12-17/18に出た2.1系の最初のメンテナンスリリースで、Spring Boot 4.2.1ベースです。Qdrant・MongoDBなど他のVectorStoreの基本は[Spring AI 2.1 実践ガイド](/ja/posts/spring-ai-guide/)で扱ったので、ここではPostgreSQL側だけを見ます。

```yaml
# Gradle: implementation 'org.springframework.ai:spring-ai-starter-vector-store-pgvector'
spring:
  datasource:
    url: jdbc:postgresql://db:5432/app
    username: app
    password: ${DB_PASSWORD}
  ai:
    vectorstore:
      pgvector:
        index-type: HNSW               # HNSW | IVFFLAT | NONE（既定 HNSW）
        distance-type: COSINE_DISTANCE # COSINE_DISTANCE | EUCLIDEAN_DISTANCE | NEGATIVE_INNER_PRODUCT
        dimensions: 1536
        table-name: vector_store
        schema-name: public
        initialize-schema: false       # 本番はマイグレーションで管理
        schema-validation: true        # 独自スキーマ・テーブル名を検証
        max-document-batch-size: 1000
        id-type: UUID
```

必要な拡張は`vector`、`hstore`、`uuid-ossp`です。文書とauto-configurationが提供する主なプロパティは次のとおりです。

| プロパティ（`spring.ai.vectorstore.pgvector.*`） | 既定値 | 説明 |
|---|---|---|
| `index-type` | `HNSW` | `HNSW`、`IVFFLAT`、`NONE`（厳密検索） |
| `distance-type` | `COSINE_DISTANCE` | `EUCLIDEAN_DISTANCE`、`NEGATIVE_INNER_PRODUCT`（正規化埋め込み向け） |
| `dimensions` | モデルから取得 | テーブル作成時に`vector(n)`で固定。変えるならテーブル再作成 |
| `initialize-schema` | `false` | 有効にすると拡張・テーブル・インデックスを作る |
| `remove-existing-vector-store-table` | `false` | 起動時に`vector_store`テーブルを削除 |
| `schema-name` / `table-name` | `public` / `vector_store` | スキーマ・テーブル名 |
| `schema-validation` | `false` | 名前・テーブル構造を検証。独自名なら有効を推奨 |
| `max-document-batch-size` | `10000` | 1回の書き込みバッチの文書数 |
| `id-type` | `UUID` | `TEXT`、`INTEGER`、`SERIAL`、`BIGSERIAL`も選択可 |
| `content-field-name` / `metadata-field-name` / `embedding-field-name` | `content` / `metadata` / `embedding` | 既存テーブルの列名に合わせる（`id`の名前は変更不可） |

列名は引用符なしでSQLに入るため、PostgreSQLは小文字として解釈します。大文字小文字を混ぜて引用符付きで作った列は対応しません。

### 5.2 テーブル・インデックス — Spring AIが作るもの

`initialize-schema=true`なら`PgVectorStore`は次を実行します（2.1.1ソース基準）。

```sql
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS hstore;
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

CREATE TABLE IF NOT EXISTS public.vector_store (
  id        uuid DEFAULT uuid_generate_v4() PRIMARY KEY,
  content   text,
  metadata  json,
  embedding vector(1536)
);

CREATE INDEX IF NOT EXISTS spring_ai_vector_index
  ON public.vector_store USING HNSW (embedding vector_cosine_ops);
```

既定のテーブル名ならインデックス名は`spring_ai_vector_index`、別の名前なら`<table>_index`です。`metadata`が`json`（jsonbではない）こと、`initialize-schema=true`の`CREATE INDEX IF NOT EXISTS`はHNSWインデックスだけを作り、**BM25インデックスやフィルタ用GINインデックスは作らない**ことが重要です。本番ではFlywayなどのマイグレーションでスキーマを所有し、次のインデックスを一緒に置きます。

```sql
-- 同じ vector_store テーブルに BM25 インデックスとメタデータ GIN インデックスを足す例（pg_textsearch）
CREATE INDEX IF NOT EXISTS vector_store_content_bm25
  ON public.vector_store USING bm25 (content)
  WITH (text_config = 'english');

CREATE INDEX IF NOT EXISTS vector_store_metadata_gin
  ON public.vector_store USING gin ((metadata::jsonb) jsonb_path_ops);
```

### 5.3 similaritySearchの実際のSQLとsimilarityThresholdの罠

Spring AI 2.1.1 `PgVectorStore`は距離型ごとのSQLテンプレートを持っています。`COSINE_DISTANCE`のテンプレートはこれです。

```sql
-- PgVectorStore.PgDistanceType.COSINE_DISTANCE のテンプレート（2.1.1ソース）
SELECT *, embedding <=> ? AS distance
FROM public.vector_store
WHERE embedding <=> ? < ?          -- ? = 1 - similarityThreshold（厳密な <）
  AND metadata::jsonb @@ '…'::jsonpath   -- フィルタ式があるときだけ
ORDER BY distance
LIMIT ?;
```

コードでは`double distance = 1 - request.getSimilarityThreshold();`としてバインドするので、`similarityThreshold(0.8)`は`WHERE embedding <=> ? < 0.2`になります。ここで三つ押さえます。

1. **pgvector 1.0の距離フィルタ劣化と同じ形です。** 既定の`similarityThreshold`は`0.0`（accept all）で、そのときは`distance < 1.0`なので通常の埋め込みはほとんど通り（コサイン類似度が0以下の反対方向のベクトルは除かれます）、反復スキャンは長く回りません。しかししきい値を0.7〜0.9のように高くして通る行が少ないと、pgvector 1.0のHNSW反復スキャンが`hnsw.max_scan_tuples`（20,000）までたどり遅延が跳ねます。**アップグレード後にSpring AI検索が急に遅くなったら、まずこの組み合わせを疑います。**
2. **`1 - threshold`の変換は距離型を問いません。** コサイン距離と正規化ベクトルの`NEGATIVE_INNER_PRODUCT`（`(1 + (embedding <#> ?)) < ?`）では類似度しきい値のように働きますが、`EUCLIDEAN_DISTANCE`では`embedding <-> ? < 1 - threshold`となり、L2距離と比べます。ユークリッドで`0.8`のようなコサイン基準値をそのまま移すと意味が変わります。
3. **厳密な`<`** です。しきい値とちょうど同じ境界の文書は外れます。

解決は簡単です。**ストアには`similarityThreshold(0.0)`を置き、アプリケーションで`Document.getScore()`で絞ります。**

```java
@Autowired VectorStore vectorStore;

List<Document> hits = vectorStore.similaritySearch(
    SearchRequest.builder()
        .query(question)
        .topK(20)
        .similarityThreshold(0.0)     // WHERE の距離フィルタを事実上なくす
        .filterExpression("tenant_id == 42 && doc_type == 'manual'")
        .build());

List<Document> filtered = hits.stream()
    .filter(d -> d.getScore() != null && d.getScore() >= 0.30)
    .limit(10)
    .toList();
```

Spring AI 2.1では`Document.getScore()`が常に埋まり、`1.0 - distance`を返します。2.1で`distance`は予約メタデータキーになり、文書がもともと`distance`というメタデータを持っていると上書きせず`WARN`を残します。すでに`distance`フィールドを使っているなら、名前を変えるか`getScore()`で読むように移行します。

どうしてもSQLでしきい値で絞るなら、データベース単位で`hnsw.iterative_scan = off`を置く方法（3.3）がありますが、フィルタの強い一般のHNSWクエリで結果が足りなくなることがあります。既定は「threshold 0.0 + アプリ側フィルタ」にし、`EXPLAIN (ANALYZE, BUFFERS)`で確認するほうが安全です。

### 5.4 フィルタ・upsert・クエリ埋め込みでの直接検索

**メタデータフィルタ** — テキスト式（`"author in ['john', 'jill'] && article_type == 'blog'"`）や`FilterExpressionBuilder` DSLは`metadata::jsonb @@ '…'::jsonpath`の述語に変わります。値の単一引用符はエスケープされ、JSONPathのメンバー名は二重引用符で囲まれます。よく絞るキーなら5.2のGINインデックスを一緒に置きます。

**`upsert`で事前計算した埋め込みを書く** — 2.1から`VectorStore.upsert(List<EmbeddedDocument>)`があります。別のパイプラインが計算したベクトルを再埋め込みせずに書き込み、同じidを書くと行を置き換えます。`PgVectorStore`のid列は既定が`UUID`なので、安定したidが欲しければキーからUUIDを導きます（または`id-type: TEXT`にします）。

```java
UUID id = UUID.nameUUIDFromBytes(("manual:" + key).getBytes(StandardCharsets.UTF_8));
Document doc = new Document(id.toString(), text, Map.of("tenant_id", 42, "doc_type", "manual"));

vectorStore.upsert(List.of(new EmbeddedDocument(doc, precomputedEmbedding)));
```

**クエリ埋め込みでの直接検索** — 2.1の`similaritySearch(float[] queryEmbedding, SearchRequest request)`は、クエリテキストを埋め込まず呼び出し側が渡したベクトルで検索します。ハイブリッドではクエリ埋め込みを一度だけ作ってベクトル枝とSQLのベクトル枝に一緒に使うので、埋め込み呼び出しが1回で済みます。`request`の`query`テキストは無視され、`topK`・`similarityThreshold`・フィルタだけが使われます。保存時と同じモデル・同じ設定の埋め込みである必要があり、幅だけ同じで別空間のベクトルを入れるとエラーなくもっともらしいが間違った結果が出ます。

```java
float[] queryVector = embeddingModel.embed(question);   // 一度だけ計算

List<Document> hits = vectorStore.similaritySearch(
    queryVector,
    SearchRequest.builder()
        .topK(100)
        .similarityThreshold(0.0)
        .filterExpression("tenant_id == 42")
        .build());
```

### 5.5 Spring AIでハイブリッド検索する

`PgVectorStore`にはBM25・RRFが内蔵されていません。だからハイブリッドは二つの方法のどちらかで作ります。

- **1本のSQLで融合（推奨）** — `vector_store`テーブルにBM25インデックスを足し、4.4のRRF SQLを`JdbcClient`で実行します。ベクトル枝もHNSWインデックスをそのまま使い、フィルタ述語と`id`結合がSpring AIのテーブルと一致します。
- **Javaで融合** — ベクトル枝は`vectorStore.similaritySearch(queryVector, request)`で、語彙枝は`JdbcClient`で別々に取ってアプリケーションで`SUM(weight / (60 + rank))`を計算します。枝ごとの指標・キャッシュ・リランカーを別々に扱いやすい利点があります。

1本のSQL版の例です。

```java
@Repository
public class HybridSearchRepository {

    private final JdbcClient jdbc;
    private final EmbeddingModel embeddingModel;

    public HybridSearchRepository(JdbcClient jdbc, EmbeddingModel embeddingModel) {
        this.jdbc = jdbc;
        this.embeddingModel = embeddingModel;
    }

    public List<HybridHit> search(String question, long tenantId, int topK, int branchLimit) {
        String queryVector = new PGvector(embeddingModel.embed(question)).toString();

        return jdbc.sql("""
                WITH branches AS (
                  SELECT id, ROW_NUMBER() OVER (ORDER BY distance, id) AS rank, 1.0 AS weight
                  FROM (
                    SELECT id, embedding <=> CAST(:qv AS vector(1536)) AS distance
                    FROM vector_store
                    WHERE (metadata::jsonb ->> 'tenant_id')::bigint = :tenantId
                    ORDER BY embedding <=> CAST(:qv AS vector(1536))
                    LIMIT :branchLimit
                  ) v
                  UNION ALL
                  SELECT id, ROW_NUMBER() OVER (ORDER BY score, id) AS rank, 1.0 AS weight
                  FROM (
                    SELECT id, content <@> to_bm25query(:question, 'vector_store_content_bm25') AS score
                    FROM vector_store
                    WHERE (metadata::jsonb ->> 'tenant_id')::bigint = :tenantId
                    ORDER BY content <@> to_bm25query(:question, 'vector_store_content_bm25')
                    LIMIT :branchLimit
                  ) l
                  WHERE score < 0
                ),
                fused AS (
                  SELECT id, SUM(weight / (60 + rank)) AS rrf_score
                  FROM branches
                  GROUP BY id
                )
                SELECT v.content, v.metadata, f.rrf_score
                FROM fused f
                JOIN vector_store v USING (id)
                ORDER BY f.rrf_score DESC, f.id
                LIMIT :topK
                """)
            .param("qv", queryVector)
            .param("question", question)
            .param("tenantId", tenantId)
            .param("branchLimit", branchLimit)
            .param("topK", topK)
            .query((rs, n) -> new HybridHit(
                rs.getString("content"),
                rs.getString("metadata"),
                rs.getDouble("rrf_score")))
            .list();
    }
}

record HybridHit(String content, String metadata, double score) { }
```

注意が二つ。① Spring AIの既定テーブルではテナントが`metadata` JSONの中にあるので、`(metadata::jsonb ->> 'tenant_id')::bigint`のようなフィルタはHNSWスキャンの後に付きます。テナントが多くフィルタが強いなら、**自前スキーマに`tenant_id bigint`列**を置き、B-Treeインデックスやリストパーティションを使うほうがよいです。② `to_bm25query(:question, 'vector_store_content_bm25')`はpg_textsearch 1.6/1.7のprepared statement対応が必要です。バージョンによってはスコアが二度計算され、Zeybekの1.5.1測定のように遅延が大きくなることがあるので`EXPLAIN (ANALYZE)`で確認します。同じ測定では`bm25_get_current_score()`を直接使うと15.5 ms → 0.3 msになりましたが、文書化された名前ではないのでアップグレードのたびに存在を確認します。

## 6. 運用・モニタリング・障害対応・チェックリスト

### 6.1 指標とモニタリング

- **遅延** — ベクトル枝・語彙枝・融合全体のp50/p95を別々に見ます。`pg_stat_statements`（呼び出し数、`mean_exec_time`、`rows`）で上位クエリを捕まえ、`EXPLAIN (ANALYZE, BUFFERS, SETTINGS)`でプランを見ます。PostgreSQL 19は`EXPLAIN (ANALYZE, IO)`と`auto_explain.log_io`でAIOプリフェッチを見せます。
- **再現率** — サンプルクエリ（実ログから50〜100件）で近似検索と厳密検索（`SET LOCAL enable_indexscan = off`）の上位10件の重なりを定期的に測ります。HNSW `ef_search`・`iterative_scan`・`max_scan_tuples`・量子化候補数を変えるたびに比べます。
- **品質** — ラベル付きクエリでnDCG@10・recall@10を測ります。ハイブリッドは**ベクトル単独より**良くなったかが基準で、キーワード半分が弱ければ重みを下げるかBM25に替えます。
- **インデックス状態** — `pg_relation_size`、`pg_stat_user_indexes.idx_scan`、`pg_stat_progress_create_index`。HNSW vacuumの進捗は`SET client_min_messages = DEBUG; VACUUM table_name;`。遅いvacuumは`REINDEX INDEX CONCURRENTLY`の後`VACUUM`。
- **I/O** — `SHOW effective_io_concurrency;`（PG 18+ 既定16）、`maintenance_io_concurrency`（16）、`io_method`（既定`worker`）。PostgreSQL 19は`io_min_workers`・`io_max_workers`・`io_worker_idle_timeout`・`io_worker_launch_interval`でワーカーを自動調整します。
- **BM25** — `pg_textsearch`は1.6.0以前の並列ビルド・中断されたVACUUMのバグの影響を受けたインデックスに`REINDEX`が必要でした。1.7.0は新しいインデックス形式なのでレプリカから上げます。`pg_search`は0.28でベクトルインデックスの変更が大きいので、アップグレード後に`EXPLAIN`で`TopKScanExecState`（プッシュダウン）が保たれているか確認します。

### 6.2 症状別の原因と対処

| 症状 | 原因 | 対処 |
|---|---|---|
| HNSWなのに`LIMIT`より結果が少ない | フィルタ後の候補不足、0.8.xの反復スキャン`off`、`max_scan_tuples`・メモリ上限 | `hnsw.iterative_scan`確認、`hnsw.max_scan_tuples`・`hnsw.scan_mem_multiplier`を上げる、フィルタ列にB-Tree |
| 1.0アップグレード後にしきい値クエリだけ遅い | 距離フィルタ + HNSW反復スキャン既定`strict_order` | MATERIALIZED CTEで距離フィルタを外へ。すぐ直せないならDB単位で`off` |
| インデックスを使わない | `ORDER BY`が距離演算子の昇順でない、`LIMIT`なし、小さい表でseqscan選択 | SQLの形を直す、統計確認、小さい表なら厳密検索も正常 |
| NULL・ゼロベクトルの行が出ない | `NULL`ベクトル、コサイン距離のゼロベクトルはインデックスに入らない | `embedding NOT NULL`、空チャンクを投入除外 |
| `access method "bm25" already exists` | `pg_search`・`pg_textsearch`を1つのDBにインストール | 1つのDBに1つ、DBを分ける |
| `CREATE EXTENSION`が`shared_preload_libraries`を要求 | 両拡張ともpreload必須 | `postgresql.conf`に追加して再起動 |
| BM25枝に0点行が混ざる | 一致しない行も0点で返る | 外側のクエリで`WHERE score < 0` |
| HNSW vacuum中・レプリカでエラー | 1.0.1（未リリース）で修正された、HNSW vacuum中のレプリカでのインデックススキャンのエラー | パッチ適用前なら`REINDEX INDEX CONCURRENTLY`の後`VACUUM` |
| Spring AI検索が急に遅い | `similarityThreshold`が`WHERE distance < ?`として付く + pgvector 1.0 | `similarityThreshold(0.0)` + `Document.getScore()`フィルタ |
| ハイブリッドがベクトル単独より悪い | 弱いキーワード半分（`ts_rank`）や不適切な重み | BM25へ交換、重み・`k`調整、自前の評価セットで確認 |

### 6.3 実務チェックリスト12項目

1. `SELECT extversion FROM pg_extension WHERE extname = 'vector';`でpgvector 1.0.x（パッチ含む）とPostgreSQL 15+を確認したか
2. アップグレード前に距離フィルタのクエリ（`embedding <演算子> … < 値 ORDER BY … LIMIT`）をすべて見つけMATERIALIZED CTEに直したか、直せないDBは`ALTER DATABASE … SET hnsw.iterative_scan = off`で応急処置したか
3. インデックスの型（HNSW・IVFFlat・NONE）とopclassが距離演算子・Spring AI `distance-type`と一致しているか
4. 次元の限界（`vector` 2,000・`halfvec` 4,000・`bit` 64,000・`sparsevec` 非ゼロ1,000）の中か、超えるなら`halfvec`・二値量子化・subvectorを使ったか
5. メタデータのフィルタ列にB-Tree（または部分インデックス・パーティション）があるか、`vector_store.metadata`には`(metadata::jsonb)`のGINインデックスがあるか
6. マルチテナンシーをインデックス共有にせず、パーティション・テーブルで分けたか
7. `CREATE INDEX CONCURRENTLY`、十分な`maintenance_work_mem`・`max_parallel_maintenance_workers`、`pg_stat_progress_create_index`確認を計画したか
8. BM25拡張は1つのDBに1つで、`shared_preload_libraries`・再起動・ライセンス（AGPL-3.0 vs PostgreSQL）・韓国語トークナイザを確認したか
9. BM25インデックスは初期投入の後に作り、大量投入後に統計・vacuumを回し、0点行を`score < 0`で除いたか
10. RRFは`k=60`・枝の`LIMIT` 100〜200・同じ対象フィルタ・`id`の補助並び・重みを持ち、ラベル付きクエリで測ったか
11. Spring AIは`initialize-schema: false` + マイグレーション、`schema-validation: true`、`similarityThreshold(0.0)` + `Document.getScore()`フィルタ、`distance`メタデータキーの衝突確認をしたか
12. 遅延p50/p95、`Rows Removed by Filter`、`EXPLAIN (SETTINGS)`・PG 19 `EXPLAIN (ANALYZE, IO)`、近似 vs 厳密の再現率、インデックスサイズ・vacuum進捗を定期的に見ているか

### 6.4 関連記事

- [RAG パイプライン実践設計 — チャンク分割、RRF、リランキング、pgvector 1.0、Spring AI 2.1 まで](/ja/posts/rag-production-pipeline-design/)
- [PostgreSQLインデックス設計：B-Tree・Covering・部分・GIN・BRINとHOTのトレードオフ](/ja/posts/postgresql-index-design/)
- [Elasticsearch実務設計：Nori形態素解析とsearch_after+PIT、ゼロダウンタイムReindex、RRFまで](/ja/posts/elasticsearch-production-design/)
- [PostgreSQLのVACUUMとAutovacuum設計：Bloat対策、Wraparound、PG17〜19まで](/ja/posts/postgresql-vacuum-autovacuum-tuning/)
- [PostgreSQL 19 — REPACK から pg_plan_advice まで、運用ですぐ使える機能](/ja/posts/postgresql-19/)
- [Spring AI 2.1 実践ガイド — ChatClient・構造化出力・ツール呼び出し・セッションメモリ](/ja/posts/spring-ai-guide/)

---

pgvector 1.0はハイブリッド検索の壁を下げましたが、その代償として**既定値が変わった罠**を持ってきました。距離フィルタはMATERIALIZED CTEの外へ出し、キーワード半分は`ts_rank`ではなくBM25インデックスで埋め、Spring AIの`similarityThreshold`がSQLの距離フィルタとして下りてくることを覚えておけば、半分は避けられます。残りの半分は自分のデータのクエリで測ることです — nDCG@10と再現率を数字で残しておけば、次のアップグレードで何が良くなり何が悪くなったかをすぐ答えられます。
