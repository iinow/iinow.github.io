---
layout: post
title: "pgvector 1.0 & Hybrid Search in Production: HNSW, Iterative Scans, BM25, RRF, and Spring AI"
summary: "pgvector 1.0's HNSW iterative-scan default and distance-filter trap, BM25 extensions, RRF hybrid SQL, and Spring AI 2.1 PgVectorStore SQL and operations."
image: /img/og/pgvector-hybrid-search-bm25-rrf-design-en.png
image_alt: "pgvector 1.0 & Hybrid Search in Production: HNSW, Iterative Scans, BM25, RRF, and Spring AI"
category: Dev
lang: en
ref: pgvector-hybrid-search-bm25-rrf-design
permalink: /en/posts/pgvector-hybrid-search-bm25-rrf-design/
---

<dl class="facts">
  <div><dt>pgvector</dt><dd class="long">1.0.0 <small>12-08</small></dd></div>
  <div><dt>pg_textsearch</dt><dd class="long">1.7.0 <small>12-24</small></dd></div>
  <div><dt>RRF default k</dt><dd>60</dd></div>
  <div><dt>Spring AI</dt><dd class="long">2.1.1 <small>12-18</small></dd></div>
</dl>

Embedding-only search finds meaning well but is weak against **exact tokens**. Product codes, error codes, gene names, people's names, and fresh proper nouns the embedding model has barely seen become a blurry point in vector space. Keyword search nails those tokens but is weak against paraphrases and typos. Hybrid search builds both result lists and combines them by **rank, not by score**.

December 2026 is the best time yet to run that hybrid search inside PostgreSQL. pgvector **1.0.0** shipped on 2026-12-08 with HNSW iterative index scans enabled by default, and PostgreSQL **19** (2026-11-19) exposes asynchronous I/O through `EXPLAIN (ANALYZE, IO)`. BM25 lined up too — ParadeDB `pg_search` 0.28.4 (2026-12-23), Tiger Data `pg_textsearch` 1.7.0 (2026-12-24), and TensorChord `VectorChord-bm25` 1.3.0 (2026-11-24). Spring AI **2.1.1** (2026-12-17/18, built on Spring Boot 4.2.1) opened the path to writing precomputed vectors (`upsert`) and searching with one (`similaritySearch(float[], …)`).

The full RAG pipeline (chunking, evaluation, advisors) is covered in [Production RAG Pipeline Design](/en/posts/rag-production-pipeline-design/), so this post drills into **the retrieval layer only**.

1. What vector search alone misses, and choosing inside PostgreSQL
2. pgvector 1.0 changes and HNSW, IVFFlat, halfvec, binary quantization design
3. Iterative scans and the filtering trap — the queries to fix first in 1.0
4. Limits of `ts_rank`, the 2026 BM25 extension map, and RRF hybrid SQL
5. Spring AI 2.1 `PgVectorStore` in practice — the real SQL, thresholds, hybrid
6. Operations, monitoring, incident responses, and a 12-item checklist

## 1. What vector search misses and choosing inside PostgreSQL

### 1.1 What vector search misses

An embedding model compresses a sentence into one point in meaning space. It is great at placing "how do I reset my password" next to "I forgot my password", but an identifier that appears once in the corpus softens into just another token.

A public benchmark example makes this clear. One BEIR SciFact test claim reads "CCL19 is absent within dLNs" and contains the chemokine name `CCL19`. When it was embedded with `nomic-embed-text` and asked for the 100 nearest abstracts in pgvector, the right abstract was not among them. A BM25 index, by contrast, computed that `CCL19` is a rare term (IDF) and ranked that abstract second.

- **Vector search** — strong on meaning, paraphrase, and typos; weak on rare identifiers, exact numbers, and proper nouns
- **Keyword search** — strong on exact tokens and rare words; weak on paraphrases and synonyms
- **Hybrid** — fuses the two lists by rank, for example with RRF (Reciprocal Rank Fusion), so each fills the other's gaps

That does not mean hybrid always wins. In an Opsware BEIR measurement published in December 2026, `all-MiniLM-L6-v2` (a weak embedding) improved SciFact nDCG@10 from 0.645 to 0.710 (+10%) and NFCorpus from 0.316 to 0.352 (+11%), while `bge-base-en-v1.5` (a strong embedding) dropped on FiQA from 0.399 to 0.362 (−9%). When the vector half is much stronger on your data, blending a weak keyword list with equal weight wrecks the top ten. That is why the rest of this post looks at **the quality of each half** and **branch weights** first.

### 1.2 Inside PostgreSQL vs Elasticsearch vs a dedicated vector DB

Where to put hybrid search hinges on whether search is a core product feature and where your data, permissions, and transactions already live.

| Aspect | PostgreSQL: pgvector + BM25 extension | Elasticsearch / OpenSearch | Dedicated vector DB |
|---|---|---|---|
| Consistency | Same DB, same transaction, same backup/PITR | Source DB → search engine sync (Outbox/CDC) | Separate replication pipeline |
| Moving parts | pgvector + one BM25 extension (+ analyzer) | Search cluster + sync | Vector DB + source DB |
| Hybrid quality | BM25 + RRF + (optional) cross-encoder. Synonym and morphological analyzer ecosystem is thin | Broadest analyzer/Nori/`rrf` retriever/reranker ecosystem | Strong ANN; lexical search varies by product |
| Scale and operations | Vertical scaling to tens of millions of vectors, partitions, replicas, read scaling | Strong at large distributed scale, higher ops cost | Strong at large-scale ANN |
| When to pick it | Permissions, filters, and joins matter and the data already lives in Postgres | Search experience is the product and Korean analysis quality matters | Search load must be split completely from the database |

If you already design PostgreSQL indexes, the B-tree, partial index, GIN, and `EXPLAIN (ANALYZE, BUFFERS)` reading skills in [PostgreSQL Index Design in Practice](/en/posts/postgresql-index-design/) apply directly to search indexes. For the Elasticsearch side — Nori analysis, the `rrf` retriever, zero-downtime reindex — see [Elasticsearch in Production](/en/posts/elasticsearch-production-design/).

### 1.3 The component map as of December 2026

Latest versions at the time of writing (2026-12-25):

| Component | Latest (date) | License | What this post uses |
|---|---|---|---|
| pgvector | `1.0.0` (2026-12-08) | PostgreSQL | Iterative scans on by default, async index I/O, vacuum progress |
| PostgreSQL | `19` (2026-11-19) | PostgreSQL | `EXPLAIN (ANALYZE, IO)`, automatic AIO worker scaling |
| `pg_search` (ParadeDB) | `0.28.4` (2026-12-23) | AGPL-3.0 | `USING paradedb` (old `bm25` alias), `pdb.score`, text + vector + filter in one index |
| `pg_textsearch` (Tiger Data) | `1.7.0` (2026-12-24) | PostgreSQL | `USING bm25`, `<@>` negative score, 1.7 multi-field and filter pushdown |
| `VectorChord-bm25` (TensorChord) | `1.3.0` (2026-11-24) | AGPL-3.0 or ELv2 | `tsvector` + `pg_tokenizer`, `<&>` operator |
| Spring AI | `2.1.1` (2026-12-17/18) | Apache-2.0 | `PgVectorStore`, `upsert`, searching with a query embedding |

Managed services add more options. Neon replaced `pg_search` with its own `lakebase_text` (`lakebase_bm25` index, keeping `tsvector` and `<@>`), and PlanetScale Postgres launched the `tin` extension (TINQL, the `==>` operator, `tin.score(ctid)`). On managed services, **the provider's preloaded `shared_preload_libraries` list** effectively decides for you, because both `pg_search` and `pg_textsearch` need a server restart to preload.

### 1.4 The overall retrieval flow

```mermaid
flowchart TB
  Q["User query"] --> E["Embed query: one model call"]
  Q --> T["BM25 query text"]
  E --> V["Vector branch<br/>HNSW top 100"]
  T --> L["Lexical branch: BM25 top 100<br/>(matches only)"]
  V --> R["RRF sum<br/>weight / (60 + rank)"]
  L --> R
  R --> K["Top 10 + same filters applied"]
  K --> C["Optional: rerank<br/>cross-encoder"]
```

Two things matter here. ① **Embed the query only once** and use the vector in both branches. ② Each branch must hand over far more candidates (100–200) than the final count (10). RRF cannot revive a row that neither branch returned.

## 2. pgvector 1.0 changes and index and quantization design

### 2.1 What 1.0.0 changed

pgvector 1.0.0 came out on 2026-12-08. The items in the changelog and upgrade notes that affect production:

- **HNSW iterative index scans are on by default** — the 0.8.x default was `off`; in 1.0 it is `strict_order`. When filters leave the `LIMIT` unfilled, the scan keeps walking the index. Queries with a distance filter can regress, so the upgrade notes carry a separate warning (section 3).
- **IVFFlat default `probes` is now `sqrt(lists)`** — the default value `-1` means "use `sqrt(lists)`". To restore the old behavior: `ALTER DATABASE dbname SET ivfflat.probes = 1;`.
- **Asynchronous I/O for indexes** — the docs advise setting `effective_io_concurrency` for your hardware. In PostgreSQL 18 its default became 16 (was 1), and `maintenance_io_concurrency` became 16 (was 10). Check with `SHOW effective_io_concurrency;`.
- **Index vacuum progress** — `SET client_min_messages = DEBUG; VACUUM table_name;` shows progress. HNSW vacuum memory usage also went down.
- **GUCs in `EXPLAIN (SETTINGS)`** — the plan shows the actual `hnsw.*` and `ivfflat.*` values used.
- **`vector_dims` for `sparsevec`**, halfvec F16C/SVE2 and bit SVE optimizations, portable AVX-512F builds, faster IVFFlat scans.
- **PostgreSQL 13 and 14 support dropped** — 1.0 requires PostgreSQL 15+.
- Fixes: index scans being used without `LIMIT`, NaN distance ordering, HOT chain handling in parallel builds, errors with iterative scans during HNSW vacuuming.

The next line in the changelog, `1.0.1 (unreleased)`, lists a fix for **possible errors with index scans on replicas during HNSW vacuuming** and a musl aarch64 build fix. As of 2026-12-25 it is not released yet, so if you run 1.0.0 with replicas and HNSW vacuum, watch for the patch.

### 2.2 HNSW vs IVFFlat vs NONE

| Aspect | `HNSW` (default) | `IVFFlat` | `NONE` (exact) |
|---|---|---|---|
| Structure | Multi-layer graph | Vectors clustered into `lists` | No index, full distance scan |
| Build and memory | Slower, more memory | Faster, less memory, needs data to train | None |
| Query performance | Best speed/recall balance | Slower and lower recall than HNSW | Exact, slow on large tables |
| Main settings | `m=16`, `ef_construction=64`, `hnsw.ef_search=40` | `lists`, `ivfflat.probes=-1` (= `sqrt(lists)`) | None |
| When to use | Most production workloads | Memory or build time is tight | Up to tens of thousands of rows, evaluation baseline |

```sql
-- HNSW: can be built on an empty table
CREATE INDEX CONCURRENTLY documents_embedding_hnsw
  ON documents USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

BEGIN;
SET LOCAL hnsw.ef_search = 100;   -- default 40; higher recall, lower speed
SELECT id FROM documents
ORDER BY embedding <=> $1::vector(1536)
LIMIT 10;
COMMIT;
```

For IVFFlat's `lists`, a good starting point is `rows / 1000` up to 1M rows and `sqrt(rows)` above that. Build the index after data is loaded. With either index, **`ORDER BY` must be the distance operator in ascending order and must have a `LIMIT`**. Wrapping the expression, as in `ORDER BY 1 - (embedding <=> $1) DESC`, does not use the index.

Also, on small tables of around 5,000 rows the planner picks a sequential scan. In an October 2026 measurement on a 5,000-row table, exact search took 16.6 ms and a forced HNSW scan took 1.5 ms. **Check `EXPLAIN` on small tables first**, and use `SET LOCAL enable_seqscan = off` only to measure.

### 2.3 Types, dimensions, and index limits

Storage sizes and index limits in pgvector 1.0:

| Type | Storage | Index limit | Distance operators |
|---|---|---|---|
| `vector(n)` | `4n + 8` B | 2,000 dims | `<->` L2, `<#>` negative inner product, `<=>` cosine, `<+>` L1 |
| `halfvec(n)` | `2n + 8` B | 4,000 dims | Same |
| `bit(n)` | `n / 8 + 8` B | 64,000 dims | `<~>` Hamming, `<%>` Jaccard |
| `sparsevec(n)` | `8` B per non-zero + 16 B | 1,000 non-zero | `<->`, `<#>`, `<=>`, `<+>` |

Storage itself allows `vector` and `halfvec` up to 16,000 dims and `sparsevec` up to 16,000 non-zero elements, but **indexes** stop at the limits above. `NULL` vectors and zero vectors for cosine distance are not indexed, so declare `embedding` as `NOT NULL` and drop empty chunks before loading.

Models above 2,000 dims (say 3,072) can be covered up to 4,000 dims with a `halfvec` expression index. Keep the stored vector as is and switch only the index and the query to half precision.

```sql
-- Expression index the 1,536-dim vector as halfvec (storage unchanged)
CREATE INDEX CONCURRENTLY documents_embedding_half
  ON documents USING hnsw ((embedding::halfvec(1536)) halfvec_cosine_ops);

SELECT id, content
FROM documents
ORDER BY embedding::halfvec(1536) <=> $1::halfvec(1536)
LIMIT 20;
```

### 2.4 Quantization and compression decisions

For 1,536 dimensions and a million documents, the storage difference is large.

| Storage form | Per document | 1M documents | Notes |
|---|---|---|---|
| `vector(1536)` | 6,152 B | about 5.7 GiB | Default |
| `halfvec(1536)` | 3,080 B | about 2.9 GiB | Half the size of `vector` |
| `bit(1536)` | 200 B | about 191 MiB | Binary quantization, requires re-ranking |
| `halfvec` + `bit` index | 3,080 B + 200 B | about 3.1 GiB | When the index outgrows `shared_buffers` |

```sql
-- Binary quantization index + re-rank with original vectors: pull 50-100 by Hamming, reorder by cosine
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

The choice is simple.

- **At most 1,536 dims and the index fits in memory** → `vector` (or `halfvec`) + HNSW. Start with defaults.
- **Above 2,000 dims** → `halfvec` expression index (up to 4,000 dims) or a subvector index.
- **Tens of millions of vectors and the index exceeds memory** → binary quantization index + re-rank with original vectors. Measure recall on your own queries. A larger re-rank candidate count (50–100) raises recall and latency.

### 2.5 Index build and maintenance

- **Use `CREATE INDEX CONCURRENTLY`** to avoid blocking writes. An HNSW build is much faster when the graph fits in `maintenance_work_mem`; when it does not, you see `NOTICE: hnsw graph no longer fits into maintenance_work_mem after N tuples`. Use `max_parallel_maintenance_workers` for a parallel build (the docs use 7 plus the leader).
- **Progress** is in `pg_stat_progress_create_index`. HNSW goes `initializing` → `loading tuples`; IVFFlat goes through `performing k-means` → `assigning tuples` → `loading tuples`.
- **Vacuum** — HNSW vacuum can take a while. If it is slow, the docs recommend `REINDEX INDEX CONCURRENTLY index_name;` followed by `VACUUM table_name;`. Since 1.0, `SET client_min_messages = DEBUG; VACUUM table_name;` shows progress. Autovacuum tuning and wraparound signs are in [PostgreSQL VACUUM and Autovacuum Tuning in Practice](/en/posts/postgresql-vacuum-autovacuum-tuning/).
- **Size** — `SELECT pg_size_pretty(pg_relation_size('documents_embedding_hnsw'));`.

## 3. Iterative scans and the filtering trap — queries to fix first in 1.0

### 3.1 The post-filter problem and iterative scan settings

An HNSW index scan in pgvector first gathers `hnsw.ef_search` candidates (40 by default) and PostgreSQL then applies the `WHERE` clause. At 10% filter selectivity, only about 4 of 40 survive. Iterative index scans keep walking the index until the `LIMIT` is filled; the feature arrived in 0.8.0 and stayed `off` by default through 0.8.x, but **in 1.0 the HNSW default is `strict_order`**.

| Setting | 1.0 default | Description |
|---|---|---|
| `hnsw.iterative_scan` | `strict_order` | `off` / `relaxed_order` / `strict_order` |
| `hnsw.max_scan_tuples` | 20,000 | Max tuples visited by iterative scans (approximate; initial scan excluded) |
| `hnsw.scan_mem_multiplier` | 1 | Scan memory = `work_mem` × this value |
| `ivfflat.iterative_scan` | `off` | Only `relaxed_order` is supported |
| `ivfflat.max_probes` | 32,768 | Max lists probed (if lower than `probes`, `probes` is used) |

```mermaid
flowchart TB
  A["Request top 10 by distance"] --> B["HNSW initial search: 40 candidates"]
  B --> C["Apply WHERE filter"]
  C --> D{"At least LIMIT rows?"}
  D -- "Yes" --> E["Return"]
  D -- "No" --> F{"Reached max_scan_tuples 20,000?"}
  F -- "No" --> G["Walk the index further (iterative scan)"]
  G --> C
  F -- "Yes" --> H["Return whatever remains"]
```

### 3.2 strict_order vs relaxed_order

- **`strict_order`** (1.0 default) — returned rows are in exact distance order. Under the same filter it can have lower recall than `relaxed_order`.
- **`relaxed_order`** — rows may be slightly out of distance order but the scan explores deeper with higher recall. If the disorder matters, re-sort in a materialized CTE. On PostgreSQL 17 and newer you need `distance + 0` so the outer `ORDER BY` is re-evaluated.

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
ORDER BY distance + 0;   -- needed on PostgreSQL 17+
```

### 3.3 The distance-filter regression — check this first when upgrading to 1.0

The pgvector 1.0 upgrade notes call out **queries with a distance filter directly in `WHERE`** as risky.

```sql
-- A shape that can get slow in 1.0
SELECT id FROM documents
WHERE embedding <=> $1::vector(1536) < 0.05
ORDER BY embedding <=> $1::vector(1536)
LIMIT 10;
```

The reason is current PostgreSQL executor behavior. A distance condition can only be true in the front part of the distance order, but the executor cannot tell the index "nothing past here can pass". So when `LIMIT 10` stays unfilled, the iterative scan continues until it hits `hnsw.max_scan_tuples` (20,000).

A measurement published on 2026-12-17 on 1M Wikipedia vectors (pgvector 1.0.0, cosine distance `< 0.05`, `LIMIT 10`) shows the scale. Only 0.06 rows matched on average, so the `LIMIT` almost never filled.

| Version / form | Mean ms | p95 ms | Rows removed by filter | Shared buffer hits |
|---|---|---|---|---|
| 0.8.7 HNSW, original query | 1.16 | 1.68 | 40 | 1,387 |
| 1.0.0 HNSW, original query | 68.65 | 134.44 | 19,991 | 101,493 |
| 1.0.0 HNSW, MATERIALIZED CTE | 0.78 | 1.14 | — | — |

That is about 59× slower on average. In another measurement on pgvector 1.0.0 + PostgreSQL 18.7 where five rows fell inside the threshold with `LIMIT 10`, the median went from 3.0 ms (0.8.7) to 219 ms (1.0.0), and the CTE form took 2.1 ms.

```mermaid
flowchart TB
  subgraph S1["Original query: distance filter inside WHERE"]
    direction TB
    A1["Start HNSW scan"] --> B1["WHERE distance under 0.05"]
    B1 --> C1{"Filled LIMIT 10?"}
    C1 -- "No" --> D1["Scan up to 20,000 rows"]
    C1 -- "Yes" --> E1["Return"]
  end
  subgraph S2["MATERIALIZED CTE: distance filter outside"]
    direction TB
    A2["CTE: HNSW scan for top 10"] --> B2["Outer filter under 0.30"]
    B2 --> C2["Return up to 10 (fast)"]
  end
```

The fix is to **pull the nearest k inside a materialized CTE and put the distance filter outside**. Keep metadata filters inside.

```sql
-- Recommended shape: distance filter outside the CTE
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

Note one semantic change. The CTE's `LIMIT 10` runs before the filter, so if only seven of the ten pass the threshold you get **seven rows**. To guarantee ten under the threshold, raise the CTE `LIMIT` to 50–100 and apply `LIMIT 10` outside. With exact search this returns the same set as the original query; with approximate HNSW search the scanned candidates can differ, so validate recall on your data.

If you cannot rewrite the queries right away, revert the database default.

```sql
-- Applies to new sessions. Recycle the connection pool
ALTER DATABASE appdb SET hnsw.iterative_scan = off;

-- Disable per session or per transaction
SET hnsw.iterative_scan = off;
BEGIN;
SET LOCAL hnsw.iterative_scan = off;
SELECT ...;
COMMIT;
```

Turning it `off` brings back the pre-1.0 problem: highly selective filters return fewer rows than the `LIMIT`. So the order is ① rewrite distance-filter queries with the CTE → ② use `off` only as a temporary measure → ③ keep iterative scans on for metadata-filtered queries.

### 3.4 Filter design by kind

| Filter | Index or strategy | Example |
|---|---|---|
| Equality or range (tenant, category, date) | B-tree or composite B-tree | `CREATE INDEX ON documents (tenant_id, created_at);` |
| A few distinct values with high selectivity | Partial HNSW index | `USING hnsw (embedding vector_cosine_ops) WHERE (tenant_id = 42)` |
| Tenant isolation | `PARTITION BY LIST (tenant_id)` or separate tables | One HNSW graph per tenant |
| JSONB metadata (Spring AI default table) | GIN `jsonb_path_ops` expression index | Below |
| Distance threshold | Filter outside the MATERIALIZED CTE | 3.3 |
| Vector + metadata + threshold | Metadata filter inside the CTE, distance filter outside | 3.3 |

When several tenants share one HNSW index, one tenant's vectors affect another tenant's recall and speed. The pgvector docs recommend list partitioning or separate tables for multitenancy.

When `metadata` is `json` as in Spring AI's `vector_store` table, match the filter predicate `metadata::jsonb @@ '…'::jsonpath` with an **expression GIN index**.

```sql
CREATE INDEX CONCURRENTLY vector_store_metadata_gin
  ON vector_store USING gin ((metadata::jsonb) jsonb_path_ops);
```

### 3.5 What to check in EXPLAIN

```sql
SET hnsw.ef_search = 100;

EXPLAIN (ANALYZE, BUFFERS, SETTINGS)
SELECT id
FROM documents
WHERE tenant_id = 42
ORDER BY embedding <=> $1::vector(1536)
LIMIT 10;
```

- **The `Settings:` line** — the `EXPLAIN (SETTINGS)` output added in 1.0 shows the actual `hnsw.iterative_scan`, `hnsw.ef_search`, and other values used.
- **`Rows Removed by Filter`** — near tens of thousands means the 3.3 distance-filter regression or a missing filter index.
- **`Buffers: shared hit/read`** — how much the iterative scan read; in the measurement hits rose from 1,387 to 101,493.
- **On PostgreSQL 19**, `EXPLAIN (ANALYZE, BUFFERS, IO)` adds AIO prefetch lines (`Prefetch`, `I/O`), and `auto_explain.log_io` logs them. pgvector index page reads may not show here yet, so this is useful for table reads and bitmap scans. Other PostgreSQL 19 changes are in [PostgreSQL 19 — what to actually use in production, from REPACK to pg_plan_advice](/en/posts/postgresql-19/).
- **Compare against exact search** — run the same query with `BEGIN; SET LOCAL enable_indexscan = off; SELECT …; COMMIT;` and compare top-10 overlap (recall@10) over a sample of queries.

## 4. Limits of ts_rank, the 2026 BM25 extension map, and RRF hybrid SQL

### 4.1 ts_rank and ts_rank_cd match well but rank poorly

PostgreSQL built-in full-text search matches well with `tsvector` and `tsquery`. But `ts_rank` looks only at term frequency inside one document, and `ts_rank_cd` adds cover density (how close the terms are). **Neither looks at corpus-wide rarity (IDF).** Once stop words are removed, `"the"` and `"CCL19"` weigh the same, and document length normalization enters only through an optional flag (1, 2, 4, 8, 16, 32).

Query parsing is another trap. `plainto_tsquery` and `websearch_to_tsquery` put **AND (`&`)** between surviving words. For a natural-language question averaging 12.5 words, a document has to contain every word to match. Among SciFact's 300 test claims, the keyword half returned nothing for **274** of them, and even with OR, `ts_rank_cd` reached only nDCG@10 0.330.

| Aspect | `ts_rank` | `ts_rank_cd` | BM25 |
|---|---|---|---|
| Score inputs | In-document term frequency | Frequency + proximity (cover density) | Frequency saturation (`k1`) + document length (`b`) + corpus IDF |
| Rare-term weighting (IDF) | No | No | Yes |
| Length normalization | Flag only | Flag only | Built in (`b=0.75`) |
| Top-k pushdown | No (GIN finds matches, then every match is scored and sorted) | No | Yes (index returns top-k) |
| Measured nDCG@10 (SciFact) | — | 0.330 (OR) | 0.688 (`pg_textsearch`) |

To switch AND to OR, replace `&` with `|` in `plainto_tsquery`'s output. Even with OR, `ts_rank_cd` still has to score every match. In SciFact, the RRF query with `ts_rank_cd` (OR) had p50 19.88 ms (p95 57.29 ms), BM25 alone (`pg_textsearch`) 0.21 ms, and the `pg_textsearch` RRF 1.63 ms.

```sql
-- Replace AND from plainto_tsquery with OR to match "any word"
SELECT replace(plainto_tsquery('english', $1)::text, ' & ', ' | ')::tsquery;
```

### 4.2 BM25 extensions compared, December 2026

| Extension | Distribution and license | Index and operator | Traits and limits |
|---|---|---|---|
| `pg_search` (ParadeDB) 0.28.4 | AGPL-3.0, `shared_preload_libraries='pg_search'` | `USING paradedb (…)` (0.25+), `USING bm25` compatibility alias, `pdb.score(id)`, `\|\|\|` OR and `&&&` AND | Text, vector, and filters in one index. Since 0.28 pgvector is optional. Vector indexes suit mostly static data |
| `pg_textsearch` (Tiger Data) 1.7.0 | PostgreSQL license, `shared_preload_libraries='pg_textsearch'` | `USING bm25 (content)` + `text_config`, `<@>` negative score, `to_bm25query(text, 'idx')` | PG 17–19. 1.7 multi-field `bm25_field(…)`, filter pushdown. `k1=1.2`, `b=0.75` |
| `VectorChord-bm25` (TensorChord) 1.3.0 | AGPL-3.0 or ELv2, preload `vchord_bm25` + `pg_tokenizer` | `USING bm25 (terms bm25_ops)`, `tsvector <&> to_bm25query(tsvector, 'idx')` | `pg_tokenizer` segments Korean/Japanese (Lindera) and Chinese (Jieba) |
| `lakebase_text` (Neon) | Neon Lakebase only | `USING lakebase_bm25 (vector)`, `<@>` | Keeps `tsvector`, Block-Max WAND top-k. Managed only |
| `Tin` (PlanetScale) | PlanetScale Postgres only | `USING tin`, `==>`, `tin.score(ctid)` | TINQL query language (phrases, proximity, wildcards) |

Three constraints to know before choosing.

- **The `bm25` access-method name clash** — `pg_search` renamed its primary access method to `paradedb` in 0.25 but kept `bm25` as a compatibility alias, and `pg_textsearch`'s access method is `bm25`. Installing both in one database fails on the second with `access method "bm25" already exists` (PIGSTY's packaging notes also flag the conflict). On one server, **split them into separate databases**. Both must be listed in `shared_preload_libraries` and the server restarted before `CREATE EXTENSION`.
- **Korean and CJK** — PostgreSQL ships no Korean text search configuration, and `to_tsvector` splits only on spaces and punctuation. `pg_textsearch` uses PostgreSQL text search configurations as is, so if Korean matters consider separate segmentation (pre-tokenization, or `VectorChord-bm25` with `pg_tokenizer`'s Lindera) or `pg_search`'s tokenizers (for example `pdb.icu`). If Korean morphological quality is the priority, [Elasticsearch in Production](/en/posts/elasticsearch-production-design/) with Nori is still stronger.
- **Upgrades** — `pg_textsearch` 1.7.0 writes a new index format (v10 headers), so the release notes say to **upgrade every replica first** before allowing writes or maintenance. `pg_search` 0.28 builds on PostgreSQL 19, but prebuilt packages and images for 19 are not published yet per its release notes.

```sql
-- pg_textsearch: index and query
CREATE EXTENSION pg_textsearch;

CREATE INDEX documents_content_bm25
  ON documents USING bm25 (content)
  WITH (text_config = 'english', k1 = 1.2, b = 0.75);

SELECT id, content <@> to_bm25query($1, 'documents_content_bm25') AS score
FROM documents
ORDER BY content <@> to_bm25query($1, 'documents_content_bm25')
LIMIT 10;
```

`<@>` returns **the BM25 score negated** to match ascending index scans. Matching rows are negative; non-matching rows are `0`. So when `LIMIT` exceeds the number of matches, zero-score rows trail into the list. In a hybrid RRF branch, keep only matches with an outer `WHERE score < 0`.

### 4.3 Choosing by the numbers

A measurement published on 2026-10-03 on BEIR SciFact (5,183 abstracts, 300 test claims) and NFCorpus (3,633 documents, 323 test questions) shows the gap in one table. It used `pg_search` 0.25.11, `pg_textsearch` 1.5.1, pgvector 0.8.4, `nomic-embed-text`, RRF `k=60`, and top 100 per branch.

| Method | SciFact nDCG@10 | NFCorpus nDCG@10 | SciFact p50 |
|---|---|---|---|
| `ts_rank_cd`, AND (`websearch_to_tsquery`) | 0.072 | 0.206 | — |
| `ts_rank_cd`, OR | 0.330 | 0.235 | — |
| BM25 `pg_textsearch` | 0.688 | 0.325 | 0.21 ms |
| BM25 `pg_search` | 0.685 | 0.323 | 0.68 ms |
| Vector HNSW (pgvector) | 0.703 | 0.347 | 1.51 ms |
| RRF `ts_rank_cd` (OR) + vector | 0.594 | 0.324 | 19.88 ms |
| RRF `pg_textsearch` + vector | 0.727 | 0.356 | 1.63 ms |
| RRF `pg_search` + vector | 0.735 | 0.358 | 2.30 ms |

Three readings.

1. **RRF with `ts_rank_cd` as the keyword half scored worse than vector alone** (0.703 → 0.594). When the keyword list ranks poorly, equal-weight RRF drags good vector hits down.
2. **With BM25 as the keyword half, fusion beat vector alone** (SciFact +3–5%, NFCorpus +3%). The two BM25 implementations differ only in the third decimal.
3. **Cost** — RRF + BM25 had p50 similar to vector alone (1.63–2.30 ms vs 1.51 ms), while `ts_rank_cd` RRF took 19.88 ms. GIN finds matches but cannot rank them, so it scores every match before sorting.

These numbers come from public datasets and do not replace ground truth on your data. Before deciding, label 50–100 of your own queries and compare nDCG@10 and recall@10.

### 4.4 The RRF formula and hybrid SQL

RRF (Reciprocal Rank Fusion) was proposed by Cormack, Clarke, and Büttcher at SIGIR 2009. A document's score is the sum of `weight / (k + rank)` over each result list, where `rank` starts at 1.

```text
RRF(d) = Σ_b   weight_b / (k + rank_b(d))      (rank starts at 1, k = 60)
```

- **Why rank** — cosine distance (0–2) and BM25 scores (scale changes per query) cannot be added directly. Ranks share a scale.
- **`k`** — the default `k = 60` was fixed in the paper and ParadeDB's docs also use it as convention. Tuning `k` changed little (SciFact nDCG@10: 0.738 at `k=10`, 0.727 at `k=60`, 0.726 at `k=300`). Start at 60 and fix the keyword half's quality first.
- **Branch `LIMIT`** — for a final 10, pull 100–200 per branch. Rows missing from a branch cannot be recovered. ParadeDB's docs also recommend 100–200 per branch for a top-10.
- **Same eligibility** — put the same tenant, permission, and version filters in both branches' `WHERE` so both rank the same row set.
- **Deterministic ties** — add an `id` tiebreaker to each branch's ordering and to the final ordering so the same query returns the same list.

```mermaid
flowchart TB
  Q["Query: embedding + text"] --> V["Vector branch<br/>HNSW top 100"]
  Q --> L["Lexical branch: BM25 top 100<br/>negative score only"]
  V --> VR["Per rank: weight / (60 + rank)"]
  L --> LR["Per rank: weight / (60 + rank)"]
  VR --> SUM["Sum per id"]
  LR --> SUM
  SUM --> OUT["rrf_score DESC, id ASC<br/>LIMIT 10"]
```

```sql
-- Hybrid RRF in one SQL with pgvector 1.0 + pg_textsearch 1.7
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

-- $1 = query embedding vector(1536), $2 = tenant_id, $3 = query text
WITH branches AS (
  -- Vector branch: 100 nearest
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
  -- Lexical branch: only matching rows (negative score) among BM25 top 100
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

With `pg_search` 0.28, one index covers text, vector, and filters.

```sql
-- ParadeDB pg_search 0.28: one ParadeDB index per table
CREATE INDEX documents_search_idx ON documents
USING paradedb (id, content, tenant_id, embedding vector_cosine_ops)
WITH (key_field = 'id');

-- Lexical branch (||| is OR matching, &&& is AND) — vector branch is ORDER BY embedding <=> $1
SELECT id, ROW_NUMBER() OVER (ORDER BY pdb.score(id) DESC, id) AS rank
FROM documents
WHERE content ||| $3
  AND tenant_id = $2
ORDER BY pdb.score(id) DESC, id
LIMIT 100;
```

### 4.5 Choosing a fusion method and reranking

| Method | Strengths | Limits and cautions |
|---|---|---|
| RRF (default) | Almost nothing to tune; safe across scales | Uses ranks only (ignores score gaps); a weak branch can drag the strong one down |
| RRF with branch weights | Down-weight a weak branch (for example 1.0 vs 0.7) | Weights need labeled queries |
| Weighted normalized scores | Uses score magnitude; can beat RRF with labels | Min-max normalization and weight tuning need labeled queries. Reached the same 0.737 as RRF `k=10` on SciFact |
| Cross-encoder rerank | Largest gain in top-10 quality | Extra latency and cost on 20–50 candidates. The pgvector README also cites it as a hybrid companion |

In the 2026-10-03 measurement, weighted normalized scores reached SciFact 0.737 and NFCorpus 0.360, effectively the same as RRF `k=10`; weighting `ts_rank_cd` with 0.8 on the vector side still only reached 0.709 against 0.703 for vector alone. Without labeled queries, RRF is a sensible default. With labels, **switching the keyword half to BM25** moved results far more than tuning `k` or weights.

## 5. Spring AI 2.1 PgVectorStore in practice — the real SQL, thresholds, hybrid

### 5.1 Version, dependencies, and settings

Spring AI 2.1.1, released 2026-12-17/18, is the first maintenance release of the 2.1 line and is built on Spring Boot 4.2.1. Other VectorStore basics (Qdrant, MongoDB, and the rest) are in [Spring AI 2.1 in practice](/en/posts/spring-ai-guide/); here we look only at PostgreSQL.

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
        index-type: HNSW               # HNSW | IVFFLAT | NONE (default HNSW)
        distance-type: COSINE_DISTANCE # COSINE_DISTANCE | EUCLIDEAN_DISTANCE | NEGATIVE_INNER_PRODUCT
        dimensions: 1536
        table-name: vector_store
        schema-name: public
        initialize-schema: false       # own the schema with migrations in production
        schema-validation: true        # validate custom schema/table names
        max-document-batch-size: 1000
        id-type: UUID
```

Required extensions are `vector`, `hstore`, and `uuid-ossp`. The main properties from the docs and auto-configuration:

| Property (`spring.ai.vectorstore.pgvector.*`) | Default | Description |
|---|---|---|
| `index-type` | `HNSW` | `HNSW`, `IVFFLAT`, `NONE` (exact search) |
| `distance-type` | `COSINE_DISTANCE` | `EUCLIDEAN_DISTANCE`, `NEGATIVE_INNER_PRODUCT` (for normalized embeddings) |
| `dimensions` | from the model | Fixed as `vector(n)` at table creation. Changing it needs a new table |
| `initialize-schema` | `false` | Must be enabled to create extensions, table, and index |
| `remove-existing-vector-store-table` | `false` | Drops the `vector_store` table at startup |
| `schema-name` / `table-name` | `public` / `vector_store` | Schema and table names |
| `schema-validation` | `false` | Validates names and table shape. Recommended with custom names |
| `max-document-batch-size` | `10000` | Documents per write batch |
| `id-type` | `UUID` | Also `TEXT`, `INTEGER`, `SERIAL`, `BIGSERIAL` |
| `content-field-name` / `metadata-field-name` / `embedding-field-name` | `content` / `metadata` / `embedding` | Map an existing table (`id` cannot be renamed) |

Column names go into SQL unquoted, so PostgreSQL lowercases them. Mixed-case quoted columns are not supported.

### 5.2 Table and index — what Spring AI creates

With `initialize-schema=true`, `PgVectorStore` runs the following (from the 2.1.1 source):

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

For the default table name the index is `spring_ai_vector_index`; otherwise `<table>_index`. Two things matter: `metadata` is `json` (not jsonb), and `initialize-schema=true` creates **only the HNSW index** — it does not create a BM25 index or a filter GIN index. In production, own the schema with migrations and add those indexes alongside.

```sql
-- Adding a BM25 index and a metadata GIN index to the same vector_store table (pg_textsearch)
CREATE INDEX IF NOT EXISTS vector_store_content_bm25
  ON public.vector_store USING bm25 (content)
  WITH (text_config = 'english');

CREATE INDEX IF NOT EXISTS vector_store_metadata_gin
  ON public.vector_store USING gin ((metadata::jsonb) jsonb_path_ops);
```

### 5.3 The real similaritySearch SQL and the similarityThreshold trap

Spring AI 2.1.1 `PgVectorStore` carries one SQL template per distance type. The `COSINE_DISTANCE` template is this.

```sql
-- PgVectorStore.PgDistanceType.COSINE_DISTANCE template (2.1.1 source)
SELECT *, embedding <=> ? AS distance
FROM public.vector_store
WHERE embedding <=> ? < ?          -- ? = 1 - similarityThreshold (strict <)
  AND metadata::jsonb @@ '…'::jsonpath   -- only when a filter expression exists
ORDER BY distance
LIMIT ?;
```

The code computes `double distance = 1 - request.getSimilarityThreshold();`, so `similarityThreshold(0.8)` becomes `WHERE embedding <=> ? < 0.2`. Three things follow.

1. **This is the same shape as the pgvector 1.0 distance-filter regression.** The default `similarityThreshold` is `0.0` (accept all), which becomes `distance < 1.0`; normal embeddings mostly pass (opposite-direction vectors with cosine similarity 0 or less are excluded), so iterative scans do not run long. But with a high threshold like 0.7–0.9 and few passing rows, pgvector 1.0's HNSW iterative scan walks up to `hnsw.max_scan_tuples` (20,000) and latency spikes. **If Spring AI search suddenly got slow after the upgrade, suspect this pairing first.**
2. **The `1 - threshold` conversion ignores the distance type.** For cosine distance and normalized `NEGATIVE_INNER_PRODUCT` (`(1 + (embedding <#> ?)) < ?`) it behaves like a similarity threshold, but for `EUCLIDEAN_DISTANCE` it compares `embedding <-> ? < 1 - threshold`, an L2 distance. Carry a cosine value like `0.8` over to Euclidean and the meaning changes.
3. **Strict `<`** — a document exactly at the boundary is excluded.

The fix is simple: **set `similarityThreshold(0.0)` on the store and filter by `Document.getScore()` in the application.**

```java
@Autowired VectorStore vectorStore;

List<Document> hits = vectorStore.similaritySearch(
    SearchRequest.builder()
        .query(question)
        .topK(20)
        .similarityThreshold(0.0)     // effectively removes the WHERE distance filter
        .filterExpression("tenant_id == 42 && doc_type == 'manual'")
        .build());

List<Document> filtered = hits.stream()
    .filter(d -> d.getScore() != null && d.getScore() >= 0.30)
    .limit(10)
    .toList();
```

In Spring AI 2.1, `Document.getScore()` is always populated and returns `1.0 - distance`. Since 2.1, `distance` is a reserved metadata key: if a document carries its own `distance` metadata, the store no longer overwrites it and logs a `WARN`. If your data already uses a `distance` field, rename it or read the score via `getScore()`.

If you must filter by threshold in SQL, you can set `hnsw.iterative_scan = off` per database (3.3), but then highly selective general HNSW queries may return too few rows. The safer default is "threshold 0.0 + app filter", verified with `EXPLAIN (ANALYZE, BUFFERS)`.

### 5.4 Filters, upsert, and searching with a query embedding

**Metadata filters** — text expressions (`"author in ['john', 'jill'] && article_type == 'blog'"`) and the `FilterExpressionBuilder` DSL become the `metadata::jsonb @@ '…'::jsonpath` predicate. Single quotes in values are escaped and JSONPath member names are double-quoted. If a key is filtered often, add the GIN index from 5.2.

**Writing precomputed embeddings with `upsert`** — since 2.1 there is `VectorStore.upsert(List<EmbeddedDocument>)`. It writes vectors computed elsewhere without embedding again, and writing the same id replaces the row. `PgVectorStore`'s id column defaults to `UUID`, so derive a stable UUID from your key (or set `id-type: TEXT`).

```java
UUID id = UUID.nameUUIDFromBytes(("manual:" + key).getBytes(StandardCharsets.UTF_8));
Document doc = new Document(id.toString(), text, Map.of("tenant_id", 42, "doc_type", "manual"));

vectorStore.upsert(List.of(new EmbeddedDocument(doc, precomputedEmbedding)));
```

**Searching with a query embedding** — 2.1's `similaritySearch(float[] queryEmbedding, SearchRequest request)` searches with a caller-supplied vector without embedding query text. In a hybrid, embed the query once and use it for both the vector branch and the SQL vector branch, saving one embedding call. The request's `query` text is ignored; `topK`, `similarityThreshold`, and filters still apply. Use the same model and settings as the stored vectors — a vector from another space with the same width returns plausible but wrong results without an error.

```java
float[] queryVector = embeddingModel.embed(question);   // compute once

List<Document> hits = vectorStore.similaritySearch(
    queryVector,
    SearchRequest.builder()
        .topK(100)
        .similarityThreshold(0.0)
        .filterExpression("tenant_id == 42")
        .build());
```

### 5.5 Hybrid search with Spring AI

`PgVectorStore` has no built-in BM25 or RRF, so hybrid comes in one of two shapes.

- **Fuse in one SQL (recommended)** — put a BM25 index on the `vector_store` table and run the RRF SQL from 4.4 with `JdbcClient`. The vector branch still uses the HNSW index, and the filter predicates and `id` join match Spring AI's table.
- **Fuse in Java** — get the vector branch from `vectorStore.similaritySearch(queryVector, request)` and the lexical branch from `JdbcClient`, then compute `SUM(weight / (60 + rank))` in the application. Easier to instrument, cache, and rerank each branch separately.

A one-SQL example:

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

Two cautions. ① In Spring AI's default table the tenant sits inside the `metadata` JSON, so `(metadata::jsonb ->> 'tenant_id')::bigint` is applied after the HNSW scan. If there are many tenants and the filter is selective, **own a `tenant_id bigint` column** with a B-tree index or list partitioning. ② `to_bm25query(:question, 'vector_store_content_bm25')` relies on pg_textsearch 1.6/1.7's prepared-statement support. If the score gets computed twice, latency can grow as in Zeybek's 1.5.1 measurement, so check `EXPLAIN (ANALYZE)`. In that measurement calling `bm25_get_current_score()` directly cut 15.5 ms to 0.3 ms, but it is not a documented name, so verify it exists after each upgrade.

## 6. Operations, monitoring, incident responses, and a checklist

### 6.1 Metrics and monitoring

- **Latency** — track p50/p95 for the vector branch, lexical branch, and full fusion separately. Use `pg_stat_statements` (calls, `mean_exec_time`, `rows`) for top queries and `EXPLAIN (ANALYZE, BUFFERS, SETTINGS)` for plans. PostgreSQL 19 adds `EXPLAIN (ANALYZE, IO)` and `auto_explain.log_io` for AIO prefetch.
- **Recall** — on a sample of real queries (50–100 from logs), periodically compare top-10 overlap between approximate and exact search (`SET LOCAL enable_indexscan = off`). Re-run it whenever you change `ef_search`, `iterative_scan`, `max_scan_tuples`, or the re-rank candidate count.
- **Quality** — measure nDCG@10 and recall@10 on labeled queries. The bar for hybrid is **beating vector alone**; if the keyword half is weak, down-weight it or switch to BM25.
- **Index health** — `pg_relation_size`, `pg_stat_user_indexes.idx_scan`, `pg_stat_progress_create_index`. HNSW vacuum progress via `SET client_min_messages = DEBUG; VACUUM table_name;`. For slow vacuum, `REINDEX INDEX CONCURRENTLY` then `VACUUM`.
- **I/O** — `SHOW effective_io_concurrency;` (PG 18+ default 16), `maintenance_io_concurrency` (16), `io_method` (default `worker`). PostgreSQL 19 scales workers automatically with `io_min_workers`, `io_max_workers`, `io_worker_idle_timeout`, and `io_worker_launch_interval`.
- **BM25** — `pg_textsearch` required `REINDEX` for indexes hit by its pre-1.6.0 parallel-build and interrupted-VACUUM bugs, and 1.7.0 writes a new index format so replicas go first. `pg_search` 0.28 changed vector indexing substantially; after upgrading, confirm `TopKScanExecState` (pushdown) still appears in `EXPLAIN`.

### 6.2 Symptoms, causes, and actions

| Symptom | Cause | Action |
|---|---|---|
| HNSW returns fewer rows than `LIMIT` | Filter leaves too few candidates, iterative scan `off` in 0.8.x, `max_scan_tuples` or memory cap | Check `hnsw.iterative_scan`, raise `hnsw.max_scan_tuples` and `hnsw.scan_mem_multiplier`, add a B-tree on filter columns |
| Only threshold queries got slow after 1.0 | Distance filter + HNSW iterative scan default `strict_order` | Move the distance filter outside a MATERIALIZED CTE; if you cannot, set `off` per database |
| The index is not used | `ORDER BY` is not a distance operator in ascending order, no `LIMIT`, or a sequential scan on a small table | Fix the SQL shape, check stats, accept exact search on tiny tables |
| NULL and zero vectors never show up | `NULL` vectors and zero vectors for cosine are not indexed | `embedding NOT NULL`, drop empty chunks |
| `access method "bm25" already exists` | `pg_search` and `pg_textsearch` in one database | One per database, or split databases |
| `CREATE EXTENSION` asks for `shared_preload_libraries` | Both extensions require preload | Add to `postgresql.conf` and restart |
| Zero-score rows mix into the BM25 branch | Non-matching rows are returned with score 0 | Outer `WHERE score < 0` |
| Errors during HNSW vacuum or on replicas | Index-scan errors on replicas during HNSW vacuum, fixed in the unreleased 1.0.1 | Before the patch, `REINDEX INDEX CONCURRENTLY` then `VACUUM` |
| Spring AI search suddenly slow | `similarityThreshold` becomes `WHERE distance < ?` + pgvector 1.0 | `similarityThreshold(0.0)` + `Document.getScore()` filter |
| Hybrid worse than vector alone | Weak keyword half (`ts_rank`) or wrong weights | Switch to BM25, tune weights and `k`, verify on your own eval set |

### 6.3 A 12-item production checklist

1. Did you confirm pgvector 1.0.x (including patches) with `SELECT extversion FROM pg_extension WHERE extname = 'vector';` and PostgreSQL 15+?
2. Before the upgrade, did you find every distance-filter query (`embedding <op> … < value ORDER BY … LIMIT`) and rewrite it with a MATERIALIZED CTE, or set `ALTER DATABASE … SET hnsw.iterative_scan = off` as a stopgap?
3. Do the index type (HNSW, IVFFlat, NONE) and opclass match the distance operator and Spring AI's `distance-type`?
4. Are you within the dimension limits (`vector` 2,000, `halfvec` 4,000, `bit` 64,000, `sparsevec` 1,000 non-zero), or using `halfvec`, binary quantization, or subvectors?
5. Do filter columns have a B-tree (or partial index or partition), and does `vector_store.metadata` have the `(metadata::jsonb)` GIN index?
6. Is multitenancy isolated by partitions or tables rather than a shared index?
7. Do you have a plan for `CREATE INDEX CONCURRENTLY`, enough `maintenance_work_mem` and `max_parallel_maintenance_workers`, and checking `pg_stat_progress_create_index`?
8. Is there one BM25 extension per database, with `shared_preload_libraries`, a restart, license (AGPL-3.0 vs PostgreSQL), and Korean tokenizer checked?
9. Was the BM25 index created after the initial load, with stats and vacuum after bulk loads, and are zero-score rows excluded by `score < 0`?
10. Does RRF have `k=60`, branch `LIMIT` 100–200, the same eligibility filters, an `id` tiebreaker, and weights measured on labeled queries?
11. Does Spring AI use `initialize-schema: false` + migrations, `schema-validation: true`, `similarityThreshold(0.0)` + `Document.getScore()` filtering, and a `distance` metadata collision check?
12. Do you regularly watch p50/p95 latency, `Rows Removed by Filter`, `EXPLAIN (SETTINGS)` and PG 19 `EXPLAIN (ANALYZE, IO)`, approximate vs exact recall, index size, and vacuum progress?

### 6.4 Related posts

- [Production RAG Pipeline Design: Chunking, Hybrid Search (RRF), pgvector 1.0, and Spring AI 2.1](/en/posts/rag-production-pipeline-design/)
- [PostgreSQL Index Design in Practice: B-Tree, Covering, Partial, GIN, BRIN, and HOT Trade-offs](/en/posts/postgresql-index-design/)
- [Elasticsearch in Production: Nori Analysis, search_after + PIT, Zero-Downtime Reindex, and Hybrid RRF](/en/posts/elasticsearch-production-design/)
- [PostgreSQL VACUUM and Autovacuum Tuning in Practice: Bloat, Wraparound, and PG 17–19](/en/posts/postgresql-vacuum-autovacuum-tuning/)
- [PostgreSQL 19 — what to actually use in production, from REPACK to pg_plan_advice](/en/posts/postgresql-19/)
- [Spring AI 2.1 in practice: ChatClient, structured output, tools and session memory](/en/posts/spring-ai-guide/)

---

pgvector 1.0 lowered the barrier to hybrid search but brought a **changed-default trap** with it. Move distance filters outside a MATERIALIZED CTE, fill the keyword half with a BM25 index instead of `ts_rank`, and remember that Spring AI's `similarityThreshold` becomes a SQL distance filter — that avoids half of the trouble. The other half is measuring with your own queries: leave nDCG@10 and recall as numbers and the next upgrade will tell you immediately what improved and what regressed.
