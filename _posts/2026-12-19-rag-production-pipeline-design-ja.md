---
layout: post
title: "RAG パイプライン実践設計 — チャンク分割、RRF、リランキング、pgvector 1.0、Spring AI 2.1 まで"
summary: "RAG パイプラインの実践設計。構造ベースのチャンク分割と文脈ヘッダー、pgvector 1.0 のハイブリッド検索・RRF・クロスエンコーダー再ランキング、Spring AI 2.1 の Advisor 順序と評価まで。"
image: /img/og/rag-production-pipeline-design-ja.png
image_alt: "RAG パイプライン実践設計 — チャンク分割、RRF、リランキング、pgvector 1.0、Spring AI 2.1 まで"
category: 開発
lang: ja
ref: rag-production-pipeline-design
permalink: /ja/posts/rag-production-pipeline-design/
---

<dl class="facts">
  <div><dt>pgvector</dt><dd>1.0.0</dd></div>
  <div><dt>Spring AI</dt><dd>2.1.1</dd></div>
  <div><dt>RRF</dt><dd>k=60</dd></div>
  <div><dt>チャンク</dt><dd>200~500t</dd></div>
</dl>

## RAG の品質を決めるのは、回答プロンプトではなく検索です

RAG(Retrieval-Augmented Generation)のデモはすぐに作れます。文書を分割して埋め込み、ベクトル DB に入れ、似た断片をプロンプトに貼れば終わりです。ところが本番に載せると別の問題が出てきます。表の 1 行だけが切り離されて数字が狂い、社内のコード名 `TS-999` を正確に検索したいのに意味検索は関係のない文書を持ってきて、別の顧客の文書が文脈に混ざり込みます。回答を作る LLM を替えても、こうした問題は残ります。検索の段階で間違った文書を持ってきたら、生成の段階はもっともらしい嘘で覆うだけです。

2026 年 12 月時点で、このパイプラインを支える二つの部品が新しいバージョンを出しました。ベクトル検索拡張の **pgvector 1.0.0**(2026-12-08)と **Spring AI 2.1.1**(2026-12-17、2.1.0 は 2026-11-20)です。pgvector 1.0 は HNSW の反復インデックススキャンを既定で有効にし、IVFFlat の既定 `probes` を `sqrt(lists)` に変えるなど、検索の既定値を変えました。Spring AI 2.1 は `QuestionAnswerAdvisor` とモジュール構成の `RetrievalAugmentationAdvisor` を並べて提供し、Advisor の順序がツール呼び出しループとどう噛み合うかが文書化されました。

この記事はバージョン紹介ではなく、本番の RAG パイプラインですぐ手を入れる五つのテーマを扱います。

1. チャンク分割と文脈ヘッダー — 検索品質の半分はここで決まる
2. pgvector 1.0 — PostgreSQL 一つでハイブリッド検索、1.0 アップグレードの罠付き
3. RRF とクロスエンコーダー再ランキング — 順位を統合し、並べ直す
4. Spring AI 2.1 — `QuestionAnswerAdvisor` と `RetrievalAugmentationAdvisor`、Advisor 順序の罠
5. 評価と運用 — 検索評価と生成評価を分けたゴールデンデータセットとチェックリスト

先に Spring AI の `ChatClient`・ツール呼び出し・セッションメモリの基本を押さえたいなら、[Spring AI 2.1 実践ガイド](/ja/posts/spring-ai-guide/) から読むとよいです。別の検索エンジンも検討するなら、[Elasticsearch実務設計](/ja/posts/elasticsearch-production-design/) のハイブリッド RRF と比べてみてください。

## 1. RAG パイプラインの全体像

### 1.1 知識が小さければ RAG より全部プロンプトに入れる

Anthropic は Contextual Retrieval の記事で、まず知識ベースが 200,000 トークン(約 500 ページ)より小さいなら、RAG を使わず全体をプロンプトに入れたほうがよいと指摘しています。プロンプトキャッシュを有効にすれば繰り返し呼び出しのコストは大きく下がります。しかしそれより大きくなると検索が必要になり、検索するには文書を分割して埋め込み、順位を付ける三段階が要ります。

RAG を作るとき一番よくある間違いは、三つの段階のうち最も目に見える最後の段階(プロンプト組み立てとモデル呼び出し)から手を付けることです。本番で出る誤答の多くは、前の二段階、つまり**どう切ったか**(インデックス構築)と**何を持ってきたか**(検索)から始まります。

### 1.2 インデックス・検索・生成の三段階

```mermaid
flowchart TD
  D["元の文書 (Markdown・PDF・HTML)"] --> C["構造ベースのチャンク分割 (200~500 トークン・10~15% オーバーラップ)"]
  C --> H["文脈ヘッダーを先頭に付与 (文書タイトル・セクション経路)"]
  H --> E["埋め込みモデル呼び出し"]
  H --> T["全文検索インデックス (GIN tsvector)"]
  E --> V["pgvector HNSW (halfvec)"]
  Q["ユーザーの質問"] --> R["クエリ書き換え (任意)"]
  R --> VS["ベクトル検索 top 50"]
  R --> KS["キーワード検索 top 50"]
  V --> VS
  T --> KS
  VS --> F["RRF 融合 (k = 60)"]
  KS --> F
  F --> RR["クロスエンコーダー・リランカー"]
  RR --> CTX["上位 5~10 個の文脈"]
  CTX --> LLM["LLM 回答 + 出典引用"]
```

- **インデックス(オフライン)** — 文書を構造に沿って切り、文脈ヘッダーとメタデータ(テナント・権限・バージョン)を付け、埋め込みと全文検索インデックスを同時に作ります。この段階は再実行できる必要があり、文書が変わったらバージョン単位で差し替えられる必要があります。
- **検索(オンライン)** — 質問をクエリに整え、ベクトル検索とキーワード検索を並行で回して二つの順位リストを得ます。RRF で統合し、リランカーで並べ直して上位いくつかだけ残します。
- **生成** — 残った文脈と質問をプロンプトに入れ、出典を付けて答えさせます。文脈が空のときにモデルが知ったかぶりをしないよう、「見つからなかった」経路を別に用意します。

### 1.3 段階ごとに失敗の仕方が違う

| 段階 | やること | 代表的な失敗 | 主に見る指標 |
|---|---|---|---|
| チャンク分割 | 文書を検索単位に切る | 文脈の断絶、表・コードの切断 | 検索失敗率、ゴールデンセットの recall |
| 埋め込み・インデックス | ベクトルと全文インデックスを作る | 次元上限超過、再インデックス漏れ | インデックスサイズ、`idx_scan` |
| 検索 | 候補 30~100 個を取得 | 権限フィルタ漏れ、フィルタ後に 0 件 | `Recall@k`、`Context precision` |
| 融合・再ランク | 順位を統合し並べ直す | 片方のスコアが他方を飲み込む、遅延超過 | `MRR`、`nDCG@k`、p95 遅延 |
| 生成 | 文脈から回答を書く | 文脈外の内容を作る、引用漏れ | `Faithfulness`、`Answer relevance` |

この表が重要なのは**失敗モードごとに対処が違う**からです。検索で見つからなかった質問にプロンプトを直しても無駄で、検索はできたが順位が間違っているならリランカーを触るかチャンク分割を変える必要があります。

## 2. チャンク分割 — 検索品質の半分は切り方で決まる

### 2.1 固定長チャンク分割が壊れる理由

一番よくある実装は「1,000 文字で切り、200 文字を重ねる」です。速くて簡単ですが、三つを失います。

- **文脈** — 「この会社の売上は前四半期比で 3% 増えた」という断片だけが残ると、どの会社のどの四半期の話か分かりません。埋め込みも質問もこの断片を見つけられません。
- **構造** — 見出しと表のヘッダー行、コードブロックの開始行が別の断片に移ると、表の数字には列名がなく、コード断片は実行できません。
- **境界** — 文中で切られた断片は引用しても根拠になりません。

文字数基準はさらに悪いです。韓国語・日本語・中国語は同じ意味でもラテン文字より文字数が少なく、コードや表はトークン密度が違います。**トークン基準**で測り、なるべく**構造の境界**で切ります。

### 2.2 構造ベースのチャンク分割のルール

文書形式が Markdown・HTML・PDF のどれであっても、切る単位を文書構造から取ります。

1. **セクション境界を優先** — H1/H2/H3 見出し、HTML の `<section>`・`<article>` を最初の境界にします。セクション一つが目標サイズより小さければそのまま残し、大きければ次の段階で分けます。
2. **表・コードブロックは丸ごと** — 表はヘッダー行も同じ断片に、コードブロックはフェンス全体を一つの断片にします。目標サイズを超えても例外とします。長いコードは関数・クラスの境界で分けます。
3. **サイズ** — 200~500 トークンを実務の出発点にします。小さすぎると文脈が途切れ、大きすぎると一つの断片に複数の話題が混ざって埋め込みがぼやけます。
4. **オーバーラップ 10~15%** — 隣の断片とは文単位でだけ重ねます。文中の重なりはノイズです。
5. **文脈ヘッダーを先頭に付与** — 埋め込みと全文検索インデックスに入れる**前に**、文書タイトルとセクション経路を前に付けます。例: `[請求ガイド > インボイス > 返金] ...`。埋め込み用テキストと画面に見せる本文を分けておけば、検索はヘッダーのおかげで正確になり、引用はすっきり保てます。

| 戦略 | 切る位置 | サイズ | 長所 | 短所 |
|---|---|---|---|---|
| 固定長 | 文字数 | 固定 | 実装が簡単 | 文脈・構造・境界を失う |
| 再帰分割 | 段落 → 文 → 語 | 上限 | 実装は普通、境界を保つ | 表・コード・見出しの構造を知らない |
| 構造ベース | 見出し・セクション・表・コード | 200~500t | 文脈を保ち引用できる | パーサーと形式別の規則が要る |
| 文脈ヘッダー(LLM) | 構造ベース + LLM 要約 | +50~100t | 検索精度が最大 | インデックス費用・遅延、再現性 |

### 2.3 Contextual Retrieval — 数字と限界

Anthropic は 2024-09-19 の記事で、断片ごとに文書全体を参照して短い文脈(通常 50~100 トークン)を生成し先頭に付ける **Contextual Retrieval** を提案しました。同じ記事によれば、複数ドメインで top-20 断片の検索失敗率(1 − recall@20)を比べた結果は次のとおりでした。

- 文脈ヘッダー付き埋め込み(Contextual Embeddings): 5.7% → 3.7%(失敗率 35% 減)
- 埋め込み + BM25 の両方に文脈を付与(Contextual Retrieval): 5.7% → 2.9%(49% 減)
- さらに Cohere リランカーを追加: 5.7% → 1.9%(67% 減)

この数字は**単一ベンダーが自社のドメイン(コードベース・小説・論文など)で、Gemini Text 004 埋め込みと top-20 基準で測った実験値**です。ベンチマークの約束として読まず、「文脈を付けると良くなり、ハイブリッドとリランクが重なって効く」という方向の根拠として読んでください。費用も計算に入れます。Anthropic はプロンプトキャッシュを使い、800 トークンの断片・8k トークンの文書で文書 100 万トークンあたり約 1.02 ドルだったと書いています。インデックス費用が重いなら、**静的な文脈ヘッダー**(タイトル・セクション経路・更新日)だけから始め、文書数が許す範囲で LLM による文脈生成に広げる順序が現実的です。

### 2.4 メタデータと権限 — フィルタはランキングの前に

文脈に入れてはいけない文書が入る事故は、検索品質の低下より深刻です。権限フィルタ(ACL)は**ランキングを付ける前に** `WHERE` 句で掛ける必要があります。上位 k 個を取ってから権限を見ると k が減り、最悪の場合通る文書が 0 件になります。テナント・権限ごとの分離戦略は [マルチテナンシー実務設計](/ja/posts/multitenancy-architecture-design/) で RLS・パーティショニングまで扱っています。

```json
{
  "chunk_id": "billing-guide#3.2#4",
  "doc_id": "billing-guide",
  "doc_version": "2026-12-01",
  "section_path": "Billing > Invoices > Refunds",
  "lang": "ja",
  "tenant_id": "acme",
  "acl_groups": ["support", "billing"],
  "content_sha256": "9f2c...",
  "text": "返金は支払日から 14 日以内に..."
}
```

- `tenant_id` と `acl_groups` はベクトル検索・全文検索の両方のフィルタに使います。
- `doc_version` と `content_sha256` は再インデックスのとき変わった断片だけ差し替えるのに使います。
- `section_path` は引用の表示と文脈ヘッダーの材料です。

## 3. pgvector 1.0 — PostgreSQL 一つでハイブリッド検索

### 3.1 1.0.0 が変えた既定値

pgvector **1.0.0** は 2026-12-08 に公開されました。文書・ベクトル・権限メタデータ・全文インデックスをひとつの PostgreSQL に置きたいなら、いまがアップグレードを検討する時期です。アップグレードノートとチェンジログで本番に影響する項目は次のとおりです。

- **HNSW の反復インデックススキャン(iterative index scans)が既定で有効** — 0.8.x では既定 `off` でしたが、1.0 の既定値は `strict_order` です。`WHERE` フィルタで結果が足りないとき、インデックスを続けて走査して `LIMIT` を満たします。
- **IVFFlat の既定 `probes` が `sqrt(lists)` に変更** — `ivfflat.probes` の既定値が `-1` になり、`-1` は「`sqrt(lists)` を使え」の意味です。0.8.x の既定 1 より再現率が上がる代わりに遅くなります。
- **インデックスの非同期 I/O に対応** — `effective_io_concurrency` をハードウェアに合わせて設定するよう文書が勧めています。
- **インデックス vacuum の進捗、`EXPLAIN (SETTINGS)` での GUC 出力、`sparsevec` 用の `vector_dims`** を追加。
- **PostgreSQL 13・14 のサポート終了** — 1.0 から PostgreSQL 15+ のみ対応です。

### 3.2 アップグレード前に必ず見ること — 距離フィルタの罠

1.0 の HNSW 反復スキャンが既定になったため、**距離フィルタを `WHERE` に直接書いたクエリ**が遅くなることがあります。Postgres 実行器の現在の挙動が原因で、pgvector のアップグレードノートは次の形を危険だと名指ししています。

```sql
-- 1.0 で遅くなりうる形
SELECT id FROM items
WHERE embedding <-> '[1,2,3]' < 5
ORDER BY embedding <-> '[1,2,3]'
LIMIT 5;
```

対処は二つに一つです。クエリを変えられるなら、**具現化 CTE(materialized CTE)** で内側から近い k 個を取り、外側で距離フィルタを掛けます。クエリを変えられないならデータベースの既定値を切ります。

```sql
-- 1. 内側で k 個を取り外側でフィルタ — 推奨
WITH nearest_items AS MATERIALIZED (
  SELECT id, embedding <-> '[1,2,3]' AS distance
  FROM items
  ORDER BY distance
  LIMIT 5
)
SELECT id FROM nearest_items
WHERE distance < 5
ORDER BY distance;

-- 2. クエリを変えられないとき — このデータベースだけ旧既定値に戻す
ALTER DATABASE appdb SET hnsw.iterative_scan = off;
```

`ALTER DATABASE ... SET` は**新しいセッションから**適用されます。コネクションプールが生きていればプールを入れ替える必要があり、拡張ライブラリが読み込まれるまで `pg_settings` に `hnsw.*` の項目は見えないので、確認前に `SELECT '[1,2,3]'::vector;` のような文で一度読み込みます。

```sql
SELECT '[1,2,3]'::vector;  -- 拡張ライブラリを読み込んでから確認
SELECT name, setting, boot_val
FROM pg_settings
WHERE name IN ('hnsw.iterative_scan', 'ivfflat.probes');
```

### 3.3 型と次元の上限

| 型 | インデックス可能な次元 | 保存サイズ | 主な用途 |
|---|---|---|---|
| `vector` | 2,000 | 4×次元 + 8 バイト | 基本。埋め込みをそのまま |
| `halfvec` | 4,000 | 2×次元 + 8 バイト | 2,000 次元超のモデル、HNSW のメモリ削減 |
| `bit` | 64,000 | 次元/8 + 8 バイト | 二値量子化(`binary_quantize`)後の再ランク |
| `sparsevec` | 1,000 non-zero | 8×non-zero + 16 バイト | 疎なキーワードベクトル(Splade など) |

保存自体は四つの型とも最大 16,000 次元まで可能ですが、**インデックス**には上の上限があるので、2,000 次元を超えるモデル(例: 3,072 次元)は `halfvec` でインデックスを作るか、次元を減らすか、subvector インデックスを使います。`NULL` ベクトルとコサイン距離のゼロベクトルはインデックスに入らない点も覚えておきます。

HNSW オプションの既定値は次のとおりです。

| オプション | 既定値 | 意味 |
|---|---|---|
| `m` | 16 | レイヤーあたりの最大接続数 |
| `ef_construction` | 64 | グラフ構築の候補リストの大きさ |
| `hnsw.ef_search` | 40 | クエリの候補リストの大きさ(`SET LOCAL` でクエリ別調整) |
| `hnsw.max_scan_tuples` | 20,000 | 反復スキャンの訪問上限(近似) |
| `hnsw.scan_mem_multiplier` | 1 | `work_mem` の何倍まで使うか |
| `ivfflat.lists` | 100 | IVFFlat のリスト数(インデックス作成時) |
| `ivfflat.probes` | -1 | `-1` = `sqrt(lists)` |

### 3.4 halfvec・二値量子化とインデックス DDL

1,536 次元以上のモデルでは `vector` の HNSW インデックスがメモリを多く食います。`halfvec` でインデックスだけ半精度に作るか、二値量子化で 32 倍に圧縮して元ベクトルで並べ直す方法が文書に書かれています。

```sql
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE chunks (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    text        NOT NULL,
  doc_id       text        NOT NULL,
  doc_version  text        NOT NULL,
  chunk_no     int         NOT NULL,
  section_path text        NOT NULL,
  acl_groups   text[]      NOT NULL DEFAULT '{}',
  content      text        NOT NULL,
  embedding    halfvec(1536) NOT NULL,
  tsv          tsvector GENERATED ALWAYS AS (to_tsvector('simple', content)) STORED
);

-- ベクトル: halfvec HNSW。halfvec_l2_ops / halfvec_ip_ops / halfvec_cosine_ops
CREATE INDEX CONCURRENTLY chunks_embedding_hnsw
  ON chunks USING hnsw (embedding halfvec_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- 全文検索: GIN
CREATE INDEX CONCURRENTLY chunks_tsv_gin ON chunks USING gin (tsv);

-- フィルタ列: テナントは B-Tree、権限配列は GIN で先に絞る
CREATE INDEX CONCURRENTLY chunks_tenant_btree ON chunks (tenant_id);
CREATE INDEX CONCURRENTLY chunks_acl_gin ON chunks USING gin (acl_groups);

-- 二値量子化インデックス (式インデックス) — Hamming 距離の後、元ベクトルで再ランク
CREATE INDEX CONCURRENTLY chunks_embedding_bq
  ON chunks USING hnsw ((binary_quantize(embedding)::bit(1536)) bit_hamming_ops);
```

二値量子化を使うときは候補を多めに取り、元ベクトルで並べ直します。

```sql
SELECT c.id, c.section_path
FROM (
  SELECT id
  FROM chunks
  WHERE tenant_id = 'acme'
  ORDER BY binary_quantize(embedding)::bit(1536) <~> binary_quantize($1::halfvec(1536))
  LIMIT 100
) candidates
JOIN chunks c ON c.id = candidates.id
ORDER BY c.embedding <=> $1::halfvec(1536)
LIMIT 10;
```

注意点を一つ。`tsv` に `'simple'` 設定を使うと形態素解析がないので、韓国語の助詞や複合語が付いたクエリに弱くなります。PostgreSQL の中で済ませるなら `pg_bigm`・トライグラム(`pg_trgm`)などの拡張を検討し、形態素品質が大事なら [Elasticsearch実務設計](/ja/posts/elasticsearch-production-design/) の Nori のように専用アナライザーを持つエンジンと分ける選択もあります。インデックスの種類と `EXPLAIN (ANALYZE, BUFFERS)` の読み方は [PostgreSQLインデックス設計](/ja/posts/postgresql-index-design/) にまとめてあります。

### 3.5 PostgreSQL の中で RRF ハイブリッド検索

ベクトル検索の上位 50 個と全文検索の上位 50 個を一つの SQL で取り、RRF(`1 / (60 + rank)`)で統合します。テナント・権限フィルタは**両方の検索の内側の `WHERE`** に入ります。

```sql
WITH params AS (
  SELECT $1::halfvec(1536)                          AS query_vec,
         websearch_to_tsquery('simple', $2)         AS query_ts,
         $3::text                                   AS tenant,
         $4::text[]                                 AS acl
),
vec AS (
  SELECT c.id,
         row_number() OVER (ORDER BY c.embedding <=> p.query_vec) AS rank
  FROM chunks c CROSS JOIN params p
  WHERE c.tenant_id = p.tenant
    AND c.acl_groups && p.acl
  ORDER BY c.embedding <=> p.query_vec
  LIMIT 50
),
lex AS (
  SELECT c.id,
         row_number() OVER (ORDER BY ts_rank_cd(c.tsv, p.query_ts) DESC) AS rank
  FROM chunks c CROSS JOIN params p
  WHERE c.tenant_id = p.tenant
    AND c.acl_groups && p.acl
    AND c.tsv @@ p.query_ts
  ORDER BY ts_rank_cd(c.tsv, p.query_ts) DESC
  LIMIT 50
),
fused AS (
  SELECT id, SUM(1.0 / (60 + rank)) AS rrf_score
  FROM (
    SELECT id, rank FROM vec
    UNION ALL
    SELECT id, rank FROM lex
  ) lists
  GROUP BY id
)
SELECT f.id, c.section_path, c.content, f.rrf_score
FROM fused f
JOIN chunks c ON c.id = f.id
ORDER BY f.rrf_score DESC, f.id
LIMIT 30;
```

このクエリが返す 30 件がリランカーに渡る候補です。ベクトル検索だけでも上位 30 件に同じ文書の複数の断片が上がることがあるので、統合後に `doc_id` で重複を減らすか、断片ごとの最良順位だけ残す規則を置くとリランカーの予算を節約できます。`EXPLAIN (ANALYZE, BUFFERS)` で二つの CTE がそれぞれ HNSW・GIN インデックスを使っているか必ず確認します。片方が `Seq Scan` に落ちていたら、ハイブリッド検索ではなく全体スキャンです。

## 4. RRF とリランキング — 順位を統合し、並べ直す

### 4.1 RRF はスコアではなく順位を統合する

**Reciprocal Rank Fusion(RRF)** は Cormack、Clarke、Büttcher が SIGIR 2009 で提案した順位統合の手法です。文書 d のスコアは、各結果リストでの順位を `1 / (k + rank)` に置き換えて足した値です。

```text
RRF(d) = Σ_i  1 / (k + rank_i(d))        (rank は 1 から、k = 60)
```

- **スコアのスケール正規化が要りません** — BM25 スコアはクエリ・文書によってばらつき、コサイン類似度は 0~1 付近に固まります。二つをそのまま足すと片方が他方を飲み込みます。
- **k が大きいほど下位順位の影響が増えます** — 60 は論文が使った値で、Elasticsearch の `rrf` retriever も `rank_constant` の既定値が 60 です。
- **RRF スコアは絶対値ではありません** — `min_score` のようなしきい値で切ってはいけません。意味があるのは順位だけです。

Elasticsearch の `rrf` retriever とこの記事の SQL CTE を比べると次のとおりです。

| 項目 | Elasticsearch `rrf` retriever | PostgreSQL + pgvector SQL CTE |
|---|---|---|
| スコア式 | `1 / (rank_constant + rank)`、既定 60 | `SUM(1.0 / (60 + rank))` |
| 候補範囲 | `rank_window_size`(既定 = `size`) | 各 CTE の `LIMIT` |
| 子検索 | `standard`・`knn` など最低 2 個 | 任意の SQL(ベクトル・FTS・`ILIKE`) |
| フィルタ・権限 | 検索リクエスト内のフィルタ | すべての CTE の `WHERE` |
| ページネーション | `from` + 固定 `rank_window_size` | 外側の `ORDER BY ... LIMIT/OFFSET` またはカーソル |
| 長所 | アナライザー・スケールアウト | 一つのストアの ACID・結合・RLS |

Elasticsearch 側の挙動と制約(`sort`・`scroll` 非対応、外から PIT を渡さない理由)は [Elasticsearch実務設計](/ja/posts/elasticsearch-production-design/) の 5 節に詳しく書いてあります。

### 4.2 クロスエンコーダー・リランカー — 30~100 個を 5~10 個へ

RRF まで来た 30 件は、語彙検索と意味検索がそれぞれ見る関連度が混ざった候補です。**クロスエンコーダー(cross-encoder)** リランカーはクエリと断片を**同時に**エンコードし、両者の関連度を直接スコアにします。クエリと文書を別々にエンコードしてコサインを取る bi-encoder 埋め込みと違い、トークン単位の相互作用を見るので正確ですが、候補ごとにモデルを回すため遅く高くつきます。だから二段階で使います。

1. bi-encoder(ベクトル)と BM25(キーワード)で候補 30~100 個を取ります。
2. クロスエンコーダーで候補すべてに `(クエリ, 断片)` のスコアを付け並べ直し、**上位 5~10 個だけ**を LLM に渡します。
3. 最高スコアが**最低しきい値未満なら文脈を空にし**、LLM が知ったかぶりをしないよう「見つからなかった」を返します。

```mermaid
sequenceDiagram
  participant U as ユーザー
  participant A as RAG Advisor
  participant R as クエリ書き換え器
  participant S as ハイブリッド検索 (pgvector + GIN)
  participant X as クロスエンコーダー・リランカー
  participant L as LLM
  U->>A: 質問
  A->>R: 後続質問を独立したクエリに書き換え
  R-->>A: 正規化されたクエリ
  A->>S: ベクトル top 50 + キーワード top 50
  S-->>A: 二つの順位リスト
  A->>A: RRF 融合 k=60
  A->>X: 上位 30 候補とクエリ
  X-->>A: 再スコア上位 5~10 個
  A->>L: 文脈と質問、出典引用の指示
  L-->>U: 回答と引用
```

リランクは p95 遅延と精度のトレードオフです。候補数を 30・50・100 と変えながら p95 遅延と `nDCG@k` を一緒に測り、リランカーのタイムアウト時はリランクを飛ばして RRF の順序に下がるフォールバックを置きます。タイムアウト予算の設計は [タイムアウトとコネクションプーリング](/ja/posts/timeout-and-connection-pool-design/) の階層別予算をそのまま当てはめます。Anthropic の実験でもリランカーは top-150 の候補を top-20 に絞るのに使い、リランクする候補が多いほど精度と遅延が一緒に上がると書いています。

| 方式 | 正規化 | チューニング | 遅延 | 合う場面 |
|---|---|---|---|---|
| 重み付きスコア和 | 必要(スケール合わせ) | 重みと正規化方式 | 低い | スコアが 1 種類で分布が安定しているとき |
| RRF | 不要 | `k`(通常 60 固定) | 低い | 異種検索器が 2 個以上、調整の余裕がないとき |
| クロスエンコーダー再ランク | スコア自体が関連度 | 候補数・しきい値 | 中~高い | 精度が大事で候補が 100 以下 |

## 5. Spring AI 2.1 — QuestionAnswerAdvisor と RetrievalAugmentationAdvisor

### 5.1 二つの道: シンプルな Advisor とモジュール型 Advisor

Spring AI **2.1.1** は 2026-12-17 に公開されました(2.1.0 は 2026-11-20、2.0.x 系は同じ日に 2.0.4)。RAG を付ける方法は二つあります。

| 項目 | `QuestionAnswerAdvisor` | `RetrievalAugmentationAdvisor` |
|---|---|---|
| 依存関係 | `spring-ai-vector-store-advisor` | `spring-ai-rag` |
| 検索 | `VectorStore` の類似度検索 1 回 | `DocumentRetriever`(複数検索器を組み合わせ可能) |
| クエリ変換 | なし | `QueryTransformer`・`QueryExpander` |
| 後処理 | なし(再ランク・重複除去不可) | `DocumentPostProcessor`・`DocumentJoiner` |
| 空文脈の扱い | 既定プロンプト | `ContextualQueryAugmenter`(`allowEmptyContext` 既定 `false`) |
| レスポンスメタデータ | `qa_retrieved_documents` | `rag_document_context` |
| 合う場面 | プロトタイプ、単純な文書 QA | ハイブリッド・再ランク・マルチテナントのフィルタ |

どちらも `SearchRequest` の `FILTER_EXPRESSION` を実行時に受けます。キー名が違うので注意します — `QuestionAnswerAdvisor.FILTER_EXPRESSION` は `"qa_filter_expression"`、`VectorStoreDocumentRetriever.FILTER_EXPRESSION` は `"vector_store_filter_expression"` です。`QuestionAnswerAdvisor` の既定プロンプトテンプレートは `query` と `question_answer_context` の二つのプレースホルダーを使い、変えるには `.promptTemplate()` で渡します(2.1 で `userTextAdvise()` は削除されました)。

### 5.2 Advisor 順序の罠 — ツール呼び出しループの中で検索が繰り返される

二つの RAG Advisor の既定 order はどちらも **0** です。ところが `ToolCallingAdvisor` の `DEFAULT_ORDER` は `Ordered.HIGHEST_PRECEDENCE + 300` なので、既定値では RAG Advisor がツール呼び出しループの**内側**に置かれます。モデルがツールを呼ぶたびにループが Advisor チェーンをもう一度通るので、**ラウンドごとにベクトル検索が再び走り、ユーザーメッセージに文脈が再び付きます**。ツール呼び出しがなければ 1 回で済みますが、ツールを使う RAG なら検索回数・費用・遅延がラウンド数だけ掛け算になります。

```mermaid
flowchart TD
  P["ChatClient.prompt()"] --> O["セッションターン Advisor (HIGHEST_PRECEDENCE + 200)"]
  O --> R["RAG Advisor (order = ToolCallingAdvisor.DEFAULT_ORDER - 50)"]
  R --> T["ToolCallingAdvisor (HIGHEST_PRECEDENCE + 300)"]
  T --> M["SessionMemoryAdvisor (HIGHEST_PRECEDENCE + 1000)"]
  M --> C["ChatModel 呼び出し"]
  C -.->|"ツール呼び出しがあればループ"| T
```

リクエストにつき 1 回だけ検索するには、`ToolCallingAdvisor.DEFAULT_ORDER` より低い order を渡します。

```java
var retrievalAugmentationAdvisor = RetrievalAugmentationAdvisor.builder()
        .documentRetriever(vectorStoreDocumentRetriever)
        .order(ToolCallingAdvisor.DEFAULT_ORDER - 50)
        .build();
```

こうすると RAG Advisor はツールループの外側で 1 回だけ検索してユーザーメッセージを拡張し、内側のツール呼び出しとメモリ Advisor(`HIGHEST_PRECEDENCE + 1000`)が拡張されたメッセージを見ます。Advisor 順序の一般論(`SessionTurnAdvisor`・`SessionMemoryAdvisor` を含む)は [Spring AI 2.1 実践ガイド](/ja/posts/spring-ai-guide/) の「Advisor: 順序がそのまま挙動」の節につながります。

### 5.3 モジュール型 RAG の構成 — クエリ書き換えから文脈組み立てまで

`RetrievalAugmentationAdvisor` は次の順に実行します。

1. **`QueryTransformer`** — 会話履歴のある後続質問(「では返金は?」)を独立したクエリに書き換えます。`RewriteQueryTransformer` が `ChatClient.Builder` でモデルを呼びます。
2. **`QueryExpander`** — 任意。`MultiQueryExpander` はクエリを複数に増やして並行検索します。既定は `numberOfQueries` 3、`includeOriginal` `true` です。既定の `TaskExecutor` は core 4・max 16 スレッドの `ThreadPoolTaskExecutor` で、呼び出しスレッドの観測コンテキストを伝搬します。
3. **`DocumentRetriever`** — `VectorStoreDocumentRetriever` が `VectorStore` を検索します。ハイブリッド検索を使うなら pgvector の SQL を包むカスタム `DocumentRetriever` を作って `RetrievalAugmentationAdvisor` に渡します。
4. **`DocumentJoiner`** — 既定は `ConcatenationDocumentJoiner` で、重複を除きスコア順に並べます。
5. **`DocumentPostProcessor`** — `BiFunction<Query, List<Document>, List<Document>>` です。**ここが再ランク・重複除去・圧縮の拡張点**です。
6. **`QueryAugmenter`** — `ContextualQueryAugmenter` が文脈と質問を合わせます。`allowEmptyContext` の既定は `false` なので、文脈が空ならモデルに答えるなと指示するテンプレートに切り替わります。

```java
@Bean
Advisor ragAdvisor(VectorStore vectorStore,
                   ChatClient.Builder chatClientBuilder,
                   Reranker reranker) {
    return RetrievalAugmentationAdvisor.builder()
            .queryTransformers(RewriteQueryTransformer.builder()
                    .chatClientBuilder(chatClientBuilder.build().mutate())
                    .build())
            .documentRetriever(VectorStoreDocumentRetriever.builder()
                    .vectorStore(vectorStore)
                    .topK(30)
                    .similarityThreshold(0.3)
                    .build())
            .documentPostProcessors(new RerankPostProcessor(reranker, 0.35, 8))
            .queryAugmenter(ContextualQueryAugmenter.builder()
                    .allowEmptyContext(false)
                    .build())
            .order(ToolCallingAdvisor.DEFAULT_ORDER - 50)
            .build();
}

record RerankPostProcessor(Reranker reranker, double minScore, int topN)
        implements DocumentPostProcessor {

    @Override
    public List<Document> process(Query query, List<Document> documents) {
        return reranker.rerank(query.text(), documents).stream()
                .filter(s -> s.score() >= minScore)
                .sorted(Comparator.comparingDouble(ScoredDocument::score).reversed())
                .limit(topN)
                .map(ScoredDocument::document)
                .toList();   // 空なら allowEmptyContext=false の経路に渡る
    }
}
```

リクエストごとにテナント・権限フィルタを入れ、レスポンスメタデータから実際に使った文脈を取り出して引用と観測に使います。

```java
ChatResponse response = chatClient.prompt()
        .advisors(a -> a.param(VectorStoreDocumentRetriever.FILTER_EXPRESSION,
                "tenant_id == 'acme' && acl_groups.contains('billing')"))
        .user(question)
        .call()
        .chatResponse();

@SuppressWarnings("unchecked")
List<Document> used = (List<Document>) response.metadata()
        .get(RetrievalAugmentationAdvisor.DOCUMENT_CONTEXT);
```

`rag_document_context` は結合と後処理まで終わったリスト、`QuestionAnswerAdvisor` の `qa_retrieved_documents` はベクトルストアの検索結果そのままです。4 章のリランカーのようにスコアのしきい値を通った結果を引用表示に使うなら `RetrievalAugmentationAdvisor` 側のメタデータを見ます。このメタデータを構造化ログやトレース属性に残す方法は [OpenTelemetry分散トレーシング](/ja/posts/opentelemetry-distributed-tracing-design/) と [構造化ロギングとメトリクス実務設計](/ja/posts/structured-logging-and-metrics-design/) を参照してください。

## 6. 評価と運用 — 回帰を防ぐゴールデンデータセット

### 6.1 検索評価と生成評価を分ける

RAG 評価で一番多い間違いは「回答が合っていたか」だけを見ることです。それだと間違えたとき、原因が検索か生成か分かりません。二層に分けて測ります。

| 層 | 指標 | 意味 | 低いときの処方 |
|---|---|---|---|
| 検索 | `Recall@k` | 正解文書が上位 k に入っているか | チャンク分割・埋め込み・検索器の変更 |
| 検索 | `Context precision` | 取ってきた文脈のうち関連する割合 | フィルタ・しきい値・再ランク |
| 検索 | `MRR` | 最初の正解の逆順位の平均 | 順位統合・リランカー |
| ランキング | `nDCG@k` | 関連度順にうまく並んでいるか | RRF `k`・リランカー・候補数 |
| 生成 | `Faithfulness` | 回答の主張が文脈に根拠を持つか | プロンプト・文脈サイズ・モデル |
| 生成 | `Answer relevance` | 質問に合った回答か | クエリ書き換え・プロンプト |

### 6.2 ゴールデンデータセット 100~300 問

実務の質問 **100~300 個**に正解文書 ID と期待回答の要点を付けてゴールデンデータセットを作ります。質問は実際のログ・顧客の問い合わせから拾い、正解文書のない「答えられない質問」も 10~20% 混ぜます。そうして初めて `allowEmptyContext=false` の経路とリランカーのしきい値が「見つからなかった」を正しく返すかを検証できます。

```mermaid
flowchart TD
  A["ゴールデンセット 100~300 問 (質問 + 正解文書 ID + 要点)"] --> B["パイプライン実行 (検索・融合・再ランク・生成)"]
  B --> C{"Recall@k が基準未満?"}
  C -->|"はい"| D["検索失敗: チャンク分割・埋め込み・インデックス・フィルタを点検"]
  C -->|"いいえ"| E{"nDCG@k・Context precision が低い?"}
  E -->|"はい"| F["ランキング失敗: RRF k・リランカー・候補数を調整"]
  E -->|"いいえ"| G{"Faithfulness が低い?"}
  G -->|"はい"| H["生成失敗: プロンプト・文脈サイズ・モデル"]
  G -->|"いいえ"| I["合格 — 変更をマージ"]
```

### 6.3 変更のたびに回帰検証

チャンクサイズ、文脈ヘッダー、埋め込みモデル、`hnsw.ef_search`、RRF `k`、リランカーのモデルとしきい値、Advisor 順序、プロンプト — どれか一つを変えるたびに同じゴールデンセットで指標を取り直し、前の値と比べます。指標と一緒に **p95 遅延と文脈トークン数**も残します。精度が上がったのに遅延が倍になったなら、本番では別の判断になります。Testcontainers に pgvector イメージを立て、インデックス DDL と RRF クエリを結合テストで固定する方法は [Spring Bootテスト実務戦略](/ja/posts/spring-boot-testing-strategy/) を参照してください。

### 6.4 pgvector の運用点検

- **近似検索と正確検索を比べる** — `BEGIN; SET LOCAL enable_indexscan = off;` で正確検索の結果を取り、近似検索の recall を定期的に測ります。
- **実行計画を見る** — `EXPLAIN (ANALYZE, BUFFERS)` で二つの CTE がそれぞれ HNSW・GIN を使っているか、`Rows Removed by Filter` が異常に大きくないか確認します。1.0 は `EXPLAIN (SETTINGS)` で `hnsw.iterative_scan`・`hnsw.ef_search` などの設定が計画に出るかを見せます。
- **HNSW の vacuum は時間がかかる** — 文書は `REINDEX INDEX CONCURRENTLY index_name; VACUUM table_name;` の順を勧めています。1.0 からは `SET client_min_messages = DEBUG; VACUUM table_name;` で vacuum の進捗を見られます。
- **インデックスサイズと作業集合** — `pg_relation_size` でインデックスサイズを見て、`halfvec`・二値量子化でメモリに収めます。`maintenance_work_mem` は HNSW 構築時にグラフが入るだけ与えつつ、サーバーメモリを超えないようにします。
- **古い断片の掃除** — 文書バージョンが変わったら `doc_id` 単位で削除し新しいバージョンを入れます。大量削除・再インデックスの後は vacuum と `REINDEX INDEX CONCURRENTLY` を計画に入れます。パーティショニングと保持期間は [PostgreSQL パーティショニングとデータ保持の実務設計](/ja/posts/postgresql-partitioning-retention-design/) につながります。
- **非同期処理は仮想スレッドと一緒に** — リランカー・埋め込み呼び出しを並行で送るときは [Spring Boot 4 の仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/) のコネクションプール・セマフォの背圧を一緒に見ます。

### 6.5 導入前チェックリスト

- [ ] 文書知識が 200K トークン以下なら、全部プロンプトに入れる案から検討した。
- [ ] チャンク分割が**構造の境界**(見出し・表・コード)で切り、200~500 トークン・10~15% オーバーラップに合わせたか。
- [ ] 埋め込み・全文検索インデックスに**文脈ヘッダー**を先頭に付けたか。
- [ ] チャンクメタデータに `tenant_id`・`acl_groups`・`doc_version` があり、**権限フィルタがランキング前の `WHERE`** に掛かっているか。
- [ ] pgvector 1.0 アップグレード前に距離フィルタのクエリを `MATERIALIZED` CTE に直すか、`hnsw.iterative_scan = off` を設定したか。
- [ ] `ivfflat.probes` の既定が `sqrt(lists)` に変わったことを把握しているか。
- [ ] ベクトル・全文検索を RRF(`k=60`)で統合し、リランカーで上位 5~10 個だけ残しているか。
- [ ] リランカーの最低スコア未満なら文脈を空にし、「見つからなかった」を返すか。
- [ ] `ToolCallingAdvisor` と一緒に使うとき、RAG Advisor の order を `ToolCallingAdvisor.DEFAULT_ORDER - 50` のように下げて 1 回だけ検索しているか。
- [ ] レスポンスメタデータ(`rag_document_context` または `qa_retrieved_documents`)を引用とログに残しているか。
- [ ] ゴールデンセット 100~300 問で `Recall@k`・`nDCG@k`・`Faithfulness` を変更のたびに測っているか。
- [ ] p95 遅延と文脈トークン数を精度と一緒に記録しているか。

RAG 運用の事故はほとんど LLM ではなく検索レイヤーから始まります。文書を構造どおりに切り文脈を付け、権限をランキング前に掛け、ベクトルとキーワードを RRF で統合し、リランカーで絞り、Advisor 順序を正し、ゴールデンセットで確かめる — この七つが揃えば、モデルを替える作業は最後のチューニングになります。

あわせて読みたい記事: [Spring AI 2.1 実践ガイド](/ja/posts/spring-ai-guide/)、[Elasticsearch実務設計](/ja/posts/elasticsearch-production-design/)、[PostgreSQLインデックス設計](/ja/posts/postgresql-index-design/)、[PostgreSQL パーティショニングとデータ保持の実務設計](/ja/posts/postgresql-partitioning-retention-design/)、[マルチテナンシー実務設計](/ja/posts/multitenancy-architecture-design/)、[OpenTelemetry分散トレーシング](/ja/posts/opentelemetry-distributed-tracing-design/)、[構造化ロギングとメトリクス実務設計](/ja/posts/structured-logging-and-metrics-design/)、[Spring Boot 4 の仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/)、[タイムアウトとコネクションプーリング](/ja/posts/timeout-and-connection-pool-design/)、[Spring Bootテスト実務戦略](/ja/posts/spring-boot-testing-strategy/)。
