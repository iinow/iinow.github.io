---
layout: post
title: "Production RAG Pipeline Design: Chunking, Hybrid Search (RRF), pgvector 1.0, and Spring AI 2.1"
summary: "Production RAG pipeline design: structure-aware chunking, pgvector 1.0 hybrid search, RRF, cross-encoder reranking, Spring AI 2.1 advisor order, and evals."
image: /img/og/rag-production-pipeline-design-en.png
image_alt: "Production RAG Pipeline Design: Chunking, Hybrid Search (RRF), pgvector 1.0, and Spring AI 2.1"
category: Dev
lang: en
ref: rag-production-pipeline-design
permalink: /en/posts/rag-production-pipeline-design/
---

<dl class="facts">
  <div><dt>pgvector</dt><dd>1.0.0</dd></div>
  <div><dt>Spring AI</dt><dd>2.1.1</dd></div>
  <div><dt>RRF</dt><dd>k=60</dd></div>
  <div><dt>Chunk</dt><dd>200~500t</dd></div>
</dl>

## In RAG, retrieval decides quality — not the answer prompt

A RAG (Retrieval-Augmented Generation) demo is easy to build. Split the documents, embed them, put them in a vector store, stick the nearest chunks into a prompt, and you are done. In production, different problems show up. A single row of a table gets cut loose so the numbers are wrong, an exact code name like `TS-999` needs to be found but semantic search returns an unrelated document, and another customer's document sneaks into the context. Swapping the LLM does not fix any of this. When retrieval brings back the wrong document, generation can only cover it with a plausible lie.

As of December 2026, both parts that carry this pipeline have new releases: the vector search extension **pgvector 1.0.0** (2026-12-08) and **Spring AI 2.1.1** (2026-12-17; 2.1.0 on 2026-11-20). pgvector 1.0 changes search defaults, enabling iterative index scans for HNSW by default and setting IVFFlat's default `probes` to `sqrt(lists)`. Spring AI 2.1 ships both `QuestionAnswerAdvisor` and the modular `RetrievalAugmentationAdvisor`, and now documents how advisor order interacts with the tool-calling loop.

This is not a version tour. It covers the five things you touch directly in a RAG pipeline that runs in production.

1. Chunking and context headers — half of retrieval quality is decided here
2. pgvector 1.0 — hybrid search in one PostgreSQL, including the upgrade trap
3. RRF and cross-encoder reranking — fusing rankings and re-ordering them
4. Spring AI 2.1 — `QuestionAnswerAdvisor` vs `RetrievalAugmentationAdvisor`, and the advisor order trap
5. Evals and operations — a golden dataset that separates retrieval and generation metrics, plus a checklist

Before this, read [Spring AI 2.1 in practice](/en/posts/spring-ai-guide/) for the `ChatClient`, tool calling, and session memory basics. If you are weighing a separate search engine, compare with the hybrid RRF in [Elasticsearch in Production](/en/posts/elasticsearch-production-design/).

## 1. The shape of a RAG pipeline

### 1.1 When the knowledge is small, put it all in the prompt

In its Contextual Retrieval post, Anthropic notes first that if your knowledge base is smaller than 200,000 tokens (about 500 pages), you are better off including the entire knowledge base in the prompt rather than using RAG. Prompt caching makes repeated calls much cheaper. Once the corpus grows past that, you have to retrieve, and retrieving means three stages: splitting and embedding documents, ranking them, and assembling the prompt.

The most common mistake is starting with the visible last stage — prompt assembly and the model call. Most wrong answers in production begin in the first two stages: **how the documents were cut** (indexing) and **what was retrieved** (search).

### 1.2 Index, retrieve, generate

```mermaid
flowchart TD
  D["Source documents (Markdown, PDF, HTML)"] --> C["Structure-aware chunking (200-500 tokens, 10-15% overlap)"]
  C --> H["Prepend context header (title, section path)"]
  H --> E["Embedding model call"]
  H --> T["Full-text index (GIN tsvector)"]
  E --> V["pgvector HNSW (halfvec)"]
  Q["User question"] --> R["Query rewriting (optional)"]
  R --> VS["Vector search top 50"]
  R --> KS["Keyword search top 50"]
  V --> VS
  T --> KS
  VS --> F["RRF fusion (k = 60)"]
  KS --> F
  F --> RR["Cross-encoder reranker"]
  RR --> CTX["Top 5-10 chunks"]
  CTX --> LLM["LLM answer + citations"]
```

- **Index (offline)** — cut documents along their structure, attach a context header and metadata (tenant, access, version), and build both the embedding and the full-text index. This stage must be re-runnable, and when a document changes it must be swappable by version.
- **Retrieve (online)** — clean up the question into a query, run vector and keyword search in parallel to get two ranked lists, fuse them with RRF, rerank, and keep only the top few.
- **Generate** — put the remaining context and the question into the prompt, with citations. Keep a "not found" path so the model does not pretend to know when the context is empty.

### 1.3 Each stage fails differently

| Stage | What it does | Typical failure | Main metric |
|---|---|---|---|
| Chunking | Splits documents into retrieval units | Lost context, broken tables or code | Retrieval miss rate, golden-set recall |
| Embedding & index | Builds vector and text indexes | Dimension over limit, missed re-index | Index size, `idx_scan` |
| Retrieval | Pulls 30-100 candidates | Missing ACL filter, zero results after filter | `Recall@k`, `Context precision` |
| Fusion & rerank | Combines and re-orders rankings | One score swamps the other, latency budget blown | `MRR`, `nDCG@k`, p95 latency |
| Generation | Writes the answer from context | Claims beyond context, missing citations | `Faithfulness`, `Answer relevance` |

The table matters because **each failure mode has a different fix**. Changing the prompt does nothing for a question that retrieval never found, and if retrieval worked but the order is wrong, you touch the reranker or the chunking.

## 2. Chunking — half of retrieval quality is decided where you cut

### 2.1 Why fixed-size chunking breaks

The most common implementation is "cut every 1,000 characters with a 200-character overlap". It is fast and easy, and it loses three things.

- **Context** — a chunk that only says "this company's revenue grew 3% over the previous quarter" does not say which company or which quarter. Neither the embedding nor the question can find that chunk.
- **Structure** — when a heading and a table's header row, or the opening line of a code block, land in another chunk, the numbers in the table have no column names and the code fragment does not run.
- **Boundaries** — a chunk cut mid-sentence is not usable as a citation.

Character counts are worse still. Korean, Japanese, and Chinese carry the same meaning in fewer characters than Latin script, and code and tables have a different token density. Measure in **tokens** and cut at **structural boundaries** whenever possible.

### 2.2 Rules for structure-aware chunking

Whatever the source format — Markdown, HTML, PDF — take the cutting unit from the document structure.

1. **Section boundaries first** — use H1/H2/H3 headings and HTML `<section>`/`<article>` as the first boundaries. If a section is smaller than the target size, keep it whole; if larger, split it further.
2. **Keep tables and code blocks whole** — a table stays in one chunk with its header row, and a fenced code block stays in one chunk. Let them exceed the target size; that is the exception. Long code is split at function or class boundaries.
3. **Size** — start with 200-500 tokens in practice. Too small and context breaks; too large and several topics blur one embedding.
4. **10-15% overlap** — overlap neighbors at sentence boundaries only. Overlap in the middle of a sentence is noise.
5. **Prepend a context header** — before embedding and indexing for full-text search, put the document title and section path in front. Example: `[Billing Guide > Invoices > Refunds] ...`. Keep the embedding text separate from the text you show the user: retrieval gets sharper thanks to the header, and citations stay clean.

| Strategy | Cut point | Size | Strength | Weakness |
|---|---|---|---|---|
| Fixed size | Character count | Fixed | Trivial to build | Loses context, structure, and boundaries |
| Recursive split | Paragraph, sentence, word | Upper bound | Simple, keeps boundaries | Unaware of tables, code, headings |
| Structure-aware | Heading, section, table, code | 200-500t | Keeps context, citable | Needs a parser and per-format rules |
| Context header (LLM) | Structure-aware + LLM summary | +50-100t | Best retrieval accuracy | Indexing cost and latency, reproducibility |

### 2.3 Contextual Retrieval — the numbers and their limits

In a 2024-09-19 post, Anthropic proposed **Contextual Retrieval**: for each chunk, use the whole document to generate a short context (usually 50-100 tokens) and prepend it. Across several domains, measuring the top-20 chunk retrieval failure rate (1 − recall@20), the post reported:

- Contextual embeddings only: 5.7% → 3.7% (35% fewer failures)
- Contextual embeddings + Contextual BM25: 5.7% → 2.9% (49% fewer)
- Adding a Cohere reranker: 5.7% → 1.9% (67% fewer)

These numbers come from **a single vendor's experiment on its own domains (codebases, fiction, papers, etc.), with Gemini Text 004 embeddings and top-20 retrieval**. Do not read them as a benchmark promise; read them as evidence for the direction ("context helps, and hybrid search plus reranking stack"). Put cost in the calculation too. Anthropic wrote that with prompt caching, generating contextualized chunks cost about $1.02 per million document tokens at 800-token chunks and 8k-token documents. If indexing cost is a concern, start with a **static context header** (title, section path, updated date) and expand to LLM-generated context only for the documents whose volume you can afford.

### 2.4 Metadata and access — filter before ranking

A document that should never enter the context slipping in is worse than a retrieval quality dip. Access filters (ACL) must run **before ranking**, in the `WHERE` clause. If you pull the top k first and check access after, k shrinks — and in the worst case zero documents remain. For isolation strategies per tenant and access level, from RLS to partitioning, see [Multi-Tenancy in Practice](/en/posts/multitenancy-architecture-design/).

```json
{
  "chunk_id": "billing-guide#3.2#4",
  "doc_id": "billing-guide",
  "doc_version": "2026-12-01",
  "section_path": "Billing > Invoices > Refunds",
  "lang": "en",
  "tenant_id": "acme",
  "acl_groups": ["support", "billing"],
  "content_sha256": "9f2c...",
  "text": "Refunds are available within 14 days of the payment date..."
}
```

- `tenant_id` and `acl_groups` are used in the filters of both vector and full-text search.
- `doc_version` and `content_sha256` let a re-index swap only the chunks that changed.
- `section_path` feeds both the citation label and the context header.

## 3. pgvector 1.0 — hybrid search in one PostgreSQL

### 3.1 The defaults 1.0.0 changed

pgvector **1.0.0** shipped on 2026-12-08. If you want documents, vectors, access metadata, and the text index in one PostgreSQL, this is the moment to consider the upgrade. The items in the upgrade notes and changelog that affect production are:

- **Iterative index scans for HNSW enabled by default** — in 0.8.x the default was `off`; in 1.0 it is `strict_order`. When a `WHERE` filter leaves too few results, the index keeps scanning to fill `LIMIT`.
- **IVFFlat default `probes` becomes `sqrt(lists)`** — `ivfflat.probes` now defaults to `-1`, meaning "use `sqrt(lists)`". Recall improves over the 0.8.x default of 1, at the cost of speed.
- **Asynchronous I/O for indexes** — the docs recommend setting `effective_io_concurrency` for your hardware.
- **Index vacuum progress, GUC parameters in `EXPLAIN (SETTINGS)`, and `vector_dims` for `sparsevec`** are added.
- **PostgreSQL 13 and 14 support is dropped** — 1.0 supports PostgreSQL 15+ only.

### 3.2 Before you upgrade — the distance filter trap

Because iterative scans are on by default in 1.0, a query that **puts a distance filter directly in `WHERE`** can get slower. The current behavior of the Postgres executor is the cause, and the pgvector upgrade notes call out this shape.

```sql
-- May get slower on 1.0
SELECT id FROM items
WHERE embedding <-> '[1,2,3]' < 5
ORDER BY embedding <-> '[1,2,3]'
LIMIT 5;
```

The fix is one of two. If you can change the query, use a **materialized CTE** that picks the nearest k inside and applies the distance filter outside. If you cannot change the query, turn the database default off.

```sql
-- 1. Pick k inside, filter outside — recommended
WITH nearest_items AS MATERIALIZED (
  SELECT id, embedding <-> '[1,2,3]' AS distance
  FROM items
  ORDER BY distance
  LIMIT 5
)
SELECT id FROM nearest_items
WHERE distance < 5
ORDER BY distance;

-- 2. When you cannot change the query — restore the old default for this database
ALTER DATABASE appdb SET hnsw.iterative_scan = off;
```

`ALTER DATABASE ... SET` applies to **new sessions**. If your connection pool is alive, recycle it; and because extension settings do not show in `pg_settings` until the extension library is loaded, load it first with a statement such as `SELECT '[1,2,3]'::vector;`.

```sql
SELECT '[1,2,3]'::vector;  -- load the extension library, then check
SELECT name, setting, boot_val
FROM pg_settings
WHERE name IN ('hnsw.iterative_scan', 'ivfflat.probes');
```

### 3.3 Types and dimension limits

| Type | Indexable dimensions | Storage size | Main use |
|---|---|---|---|
| `vector` | 2,000 | 4 × dims + 8 bytes | Default; embeddings as they are |
| `halfvec` | 4,000 | 2 × dims + 8 bytes | Models over 2,000 dims, smaller HNSW index |
| `bit` | 64,000 | dims / 8 + 8 bytes | Binary quantization (`binary_quantize`) then re-rank |
| `sparsevec` | 1,000 non-zero | 8 × non-zero + 16 bytes | Sparse keyword vectors (Splade and similar) |

All four types store up to 16,000 dimensions, but **indexes** have the limits above. For a model over 2,000 dimensions (say 3,072), index with `halfvec`, reduce dimensions, or index subvectors. Keep in mind that `NULL` vectors and zero vectors for cosine distance are not indexed.

HNSW option defaults:

| Option | Default | Meaning |
|---|---|---|
| `m` | 16 | Max connections per layer |
| `ef_construction` | 64 | Candidate list size for graph construction |
| `hnsw.ef_search` | 40 | Query candidate list size (`SET LOCAL` per query) |
| `hnsw.max_scan_tuples` | 20,000 | Visit cap during iterative scans (approximate) |
| `hnsw.scan_mem_multiplier` | 1 | Multiple of `work_mem` to use |
| `ivfflat.lists` | 100 | Number of lists (at index build) |
| `ivfflat.probes` | -1 | `-1` = `sqrt(lists)` |

### 3.4 halfvec, binary quantization, and the index DDL

With a 1,536-dimension or larger model, a `vector` HNSW index uses a lot of memory. The docs describe indexing at half precision with `halfvec`, or compressing 32× with binary quantization and re-ranking with the original vectors.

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

-- Vector: halfvec HNSW. halfvec_l2_ops / halfvec_ip_ops / halfvec_cosine_ops
CREATE INDEX CONCURRENTLY chunks_embedding_hnsw
  ON chunks USING hnsw (embedding halfvec_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- Full-text: GIN
CREATE INDEX CONCURRENTLY chunks_tsv_gin ON chunks USING gin (tsv);

-- Filter columns: narrow by tenant with B-Tree and by access array with GIN
CREATE INDEX CONCURRENTLY chunks_tenant_btree ON chunks (tenant_id);
CREATE INDEX CONCURRENTLY chunks_acl_gin ON chunks USING gin (acl_groups);

-- Binary quantization index (expression index) — Hamming distance, then re-rank
CREATE INDEX CONCURRENTLY chunks_embedding_bq
  ON chunks USING hnsw ((binary_quantize(embedding)::bit(1536)) bit_hamming_ops);
```

With binary quantization, pull a generous candidate set and re-rank by the original vector.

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

One caveat. `to_tsvector('simple', ...)` has no stemming, so it is weak for queries with Korean particles or compound words. To stay inside PostgreSQL, look at extensions such as `pg_bigm` or trigrams (`pg_trgm`); if Korean morphological quality matters, consider splitting the text index into an engine with a dedicated analyzer, like the Nori setup in [Elasticsearch in Production](/en/posts/elasticsearch-production-design/). Index types and reading `EXPLAIN (ANALYZE, BUFFERS)` are covered in [PostgreSQL Index Design in Practice](/en/posts/postgresql-index-design/).

### 3.5 RRF hybrid search inside PostgreSQL

Pull the top 50 vector results and the top 50 full-text results in one SQL statement and fuse them with RRF (`1 / (60 + rank)`). Tenant and access filters go into the **inner `WHERE` of both searches**.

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

The 30 rows this returns are the candidates handed to the reranker. Even vector search alone can return several chunks of the same document in the top 30, so collapsing duplicates by `doc_id` or keeping only the best rank per chunk after fusion saves reranker budget. Check with `EXPLAIN (ANALYZE, BUFFERS)` that both CTEs actually use the HNSW and GIN indexes. If one falls back to `Seq Scan`, you have a full scan, not hybrid search.

## 4. RRF and reranking — fusing rankings and re-ordering them

### 4.1 RRF fuses ranks, not scores

**Reciprocal Rank Fusion (RRF)** was proposed by Cormack, Clarke, and Büttcher at SIGIR 2009. A document's score is the sum of `1 / (k + rank)` across result lists.

```text
RRF(d) = Σ_i  1 / (k + rank_i(d))        (rank starts at 1, k = 60)
```

- **No score normalization needed** — BM25 scores vary with query and document, and cosine similarity clusters near 0-1. Adding them straight lets one swamp the other.
- **A larger k gives lower ranks more influence** — 60 is the value the paper used, and the Elasticsearch `rrf` retriever also defaults `rank_constant` to 60.
- **RRF scores are not absolute** — never cut them with a threshold like `min_score`. Only the rank means anything.

Comparing Elasticsearch's `rrf` retriever with the SQL CTE here:

| Aspect | Elasticsearch `rrf` retriever | PostgreSQL + pgvector SQL CTE |
|---|---|---|
| Score formula | `1 / (rank_constant + rank)`, default 60 | `SUM(1.0 / (60 + rank))` |
| Candidate range | `rank_window_size` (default = `size`) | `LIMIT` of each CTE |
| Child searches | `standard`, `knn`, etc. — at least 2 | Any SQL (vector, FTS, `ILIKE`) |
| Filter and ACL | Filters inside the search request | `WHERE` in every CTE |
| Pagination | `from` + fixed `rank_window_size` | Outer `ORDER BY ... LIMIT/OFFSET` or a cursor |
| Strength | Analyzers, scale-out | ACID, joins, and RLS in one store |

Elasticsearch behavior and constraints (no `sort` or `scroll`, why not to pass a PIT from outside) are detailed in section 5 of [Elasticsearch in Production](/en/posts/elasticsearch-production-design/).

### 4.2 Cross-encoder reranker — 30-100 down to 5-10

The 30 candidates after RRF mix lexical and semantic relevance. A **cross-encoder** reranker encodes the query and the chunk **together** and scores their relevance directly. Unlike a bi-encoder embedding, which encodes query and document separately and takes the cosine, it sees token-level interaction, so it is more accurate — but it has to run the model per candidate, which is slower and costlier. So use two stages.

1. Pull 30-100 candidates with bi-encoder (vector) and BM25 (keyword) search.
2. Score every candidate with the cross-encoder on `(query, chunk)`, re-order, and pass only the **top 5-10** to the LLM.
3. If the best score is **below a minimum threshold, leave the context empty** so the LLM does not pretend to know and returns "not found".

```mermaid
sequenceDiagram
  participant U as User
  participant A as RAG Advisor
  participant R as Query rewriter
  participant S as Hybrid search (pgvector + GIN)
  participant X as Cross-encoder reranker
  participant L as LLM
  U->>A: question
  A->>R: rewrite follow-up into a standalone query
  R-->>A: normalized query
  A->>S: vector top 50 + keyword top 50
  S-->>A: two ranked lists
  A->>A: RRF fusion k=60
  A->>X: top 30 candidates and query
  X-->>A: re-scored top 5-10
  A->>L: context, question, citation instruction
  L-->>U: answer with citations
```

Reranking is a trade-off between p95 latency and accuracy. Vary the candidate count (30, 50, 100) and measure p95 latency alongside `nDCG@k`, and keep a fallback that skips reranking and uses the RRF order when the reranker times out. For the timeout budget, apply the layered budget from [Timeouts and Connection Pool Design](/en/posts/timeout-and-connection-pool-design/). In Anthropic's experiment the reranker also cut top-150 candidates to top-20, and the post notes that reranking more candidates raises accuracy and latency together.

| Approach | Normalization | Tuning | Latency | Fits when |
|---|---|---|---|---|
| Weighted score sum | Required (scale matching) | Weights and normalization | Low | One score type with a stable distribution |
| RRF | None | `k` (usually fixed at 60) | Low | Two or more heterogeneous retrievers, no tuning budget |
| Cross-encoder rerank | Score is relevance itself | Candidate count and threshold | Medium to high | Accuracy matters and candidates are under 100 |

## 5. Spring AI 2.1 — QuestionAnswerAdvisor and RetrievalAugmentationAdvisor

### 5.1 Two paths: a simple advisor and a modular advisor

Spring AI **2.1.1** shipped on 2026-12-17 (2.1.0 on 2026-11-20; 2.0.4 on the same day for the 2.0.x line). There are two ways to attach RAG.

| | `QuestionAnswerAdvisor` | `RetrievalAugmentationAdvisor` |
|---|---|---|
| Dependency | `spring-ai-vector-store-advisor` | `spring-ai-rag` |
| Retrieval | One `VectorStore` similarity search | `DocumentRetriever` (can combine retrievers) |
| Query transforms | None | `QueryTransformer`, `QueryExpander` |
| Post-processing | None (no reranking or dedup) | `DocumentPostProcessor`, `DocumentJoiner` |
| Empty context | Default prompt | `ContextualQueryAugmenter` (`allowEmptyContext` default `false`) |
| Response metadata | `qa_retrieved_documents` | `rag_document_context` |
| Fits | Prototypes, simple document QA | Hybrid search, reranking, multi-tenant filters |

Both accept a `FILTER_EXPRESSION` at runtime, and the keys differ: `QuestionAnswerAdvisor.FILTER_EXPRESSION` is `"qa_filter_expression"`, while `VectorStoreDocumentRetriever.FILTER_EXPRESSION` is `"vector_store_filter_expression"`. `QuestionAnswerAdvisor`'s default prompt template uses the two placeholders `query` and `question_answer_context`; replace it with `.promptTemplate()` (`userTextAdvise()` was removed in 2.1).

### 5.2 The advisor order trap — retrieval repeats inside the tool loop

Both RAG advisors have a default order of **0**. But `ToolCallingAdvisor` has `DEFAULT_ORDER = Ordered.HIGHEST_PRECEDENCE + 300`, so by default the RAG advisor sits **inside** the tool-calling loop. Every time the model calls a tool, the loop runs down the advisor chain again, so **each round runs vector search again and re-attaches context to the user message**. Without tool calls the loop makes one round and the advisor runs once, but in a RAG system that uses tools, search count, cost, and latency multiply by the number of rounds.

```mermaid
flowchart TD
  P["ChatClient.prompt()"] --> O["Session turn advisor (HIGHEST_PRECEDENCE + 200)"]
  O --> R["RAG advisor (order = ToolCallingAdvisor.DEFAULT_ORDER - 50)"]
  R --> T["ToolCallingAdvisor (HIGHEST_PRECEDENCE + 300)"]
  T --> M["SessionMemoryAdvisor (HIGHEST_PRECEDENCE + 1000)"]
  M --> C["ChatModel call"]
  C -.->|"loop when a tool is called"| T
```

To retrieve once per request, give an order lower than `ToolCallingAdvisor.DEFAULT_ORDER`.

```java
var retrievalAugmentationAdvisor = RetrievalAugmentationAdvisor.builder()
        .documentRetriever(vectorStoreDocumentRetriever)
        .order(ToolCallingAdvisor.DEFAULT_ORDER - 50)
        .build();
```

Now the RAG advisor retrieves once outside the tool loop and augments the user message, and the inner tool calls and memory advisor (`HIGHEST_PRECEDENCE + 1000`) see the augmented message. The general rules of advisor ordering (including `SessionTurnAdvisor` and `SessionMemoryAdvisor`) continue in the "Advisor: order is behavior" section of [Spring AI 2.1 in practice](/en/posts/spring-ai-guide/).

### 5.3 The modular RAG flow — from query rewriting to context assembly

`RetrievalAugmentationAdvisor` runs these steps in order.

1. **`QueryTransformer`** — rewrites a follow-up question with conversation history ("what about refunds?") into a standalone query. `RewriteQueryTransformer` calls a model through a `ChatClient.Builder`.
2. **`QueryExpander`** — optional. `MultiQueryExpander` expands the query into several and retrieves them in parallel. Defaults: `numberOfQueries` 3, `includeOriginal` `true`. The default `TaskExecutor` is a `ThreadPoolTaskExecutor` with core 4 and max 16 threads that propagates the calling thread's observability context.
3. **`DocumentRetriever`** — `VectorStoreDocumentRetriever` searches a `VectorStore`. For hybrid search, wrap the pgvector SQL in a custom `DocumentRetriever` and pass it to `RetrievalAugmentationAdvisor`.
4. **`DocumentJoiner`** — default is `ConcatenationDocumentJoiner`, which removes duplicates and sorts by score.
5. **`DocumentPostProcessor`** — a `BiFunction<Query, List<Document>, List<Document>>`. **This is the extension point for reranking, dedup, and compression.**
6. **`QueryAugmenter`** — `ContextualQueryAugmenter` merges context and question. `allowEmptyContext` defaults to `false`, so when the context is empty it switches to a template that tells the model not to answer.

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
                .toList();   // if empty, the allowEmptyContext=false path takes over
    }
}
```

Add tenant and access filters per request, and read the context actually used from the response metadata for citations and observability.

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

`rag_document_context` is the list after joining and post-processing, while `qa_retrieved_documents` is the raw vector store result. To cite the results that passed a score threshold like the reranker in section 4, read the `RetrievalAugmentationAdvisor` metadata. For writing this metadata into structured logs and trace attributes, see [OpenTelemetry Distributed Tracing in Practice](/en/posts/opentelemetry-distributed-tracing-design/) and [Structured Logging and Metrics in Practice](/en/posts/structured-logging-and-metrics-design/).

## 6. Evals and operations — a golden dataset that prevents regressions

### 6.1 Separate retrieval evals from generation evals

The most common RAG evaluation mistake is looking only at "is the answer right". When it is wrong, you cannot tell whether retrieval or generation caused it. Measure in two layers.

| Layer | Metric | What it means | Fix when low |
|---|---|---|---|
| Retrieval | `Recall@k` | Is the right document in the top k? | Change chunking, embedding, retriever |
| Retrieval | `Context precision` | Share of retrieved context that is relevant | Filters, threshold, rerank |
| Retrieval | `MRR` | Mean reciprocal rank of the first correct hit | Rank fusion, reranker |
| Ranking | `nDCG@k` | Are results ordered by relevance? | RRF `k`, reranker, candidate count |
| Generation | `Faithfulness` | Are the answer's claims grounded in context? | Prompt, context size, model |
| Generation | `Answer relevance` | Does it answer the question? | Query rewriting, prompt |

### 6.2 A golden dataset of 100-300 questions

Build a golden dataset of **100-300 real questions**, each with the correct document ID and the key facts in the expected answer. Pull questions from real logs and customer tickets, and deliberately mix in 10-20% "unanswerable questions" with no correct document. Only then can you verify that the `allowEmptyContext=false` path and the reranker threshold produce "not found" correctly.

```mermaid
flowchart TD
  A["Golden set of 100-300 items (question + correct doc ID + key facts)"] --> B["Run the pipeline (retrieve, fuse, rerank, generate)"]
  B --> C{"Recall@k below target?"}
  C -->|"yes"| D["Retrieval failure: check chunking, embedding, index, filters"]
  C -->|"no"| E{"nDCG@k or Context precision low?"}
  E -->|"yes"| F["Ranking failure: tune RRF k, reranker, candidate count"]
  E -->|"no"| G{"Faithfulness low?"}
  G -->|"yes"| H["Generation failure: prompt, context size, model"]
  G -->|"no"| I["Pass - merge the change"]
```

### 6.3 Regression check on every change

Chunk size, context header, embedding model, `hnsw.ef_search`, RRF `k`, reranker model and threshold, advisor order, prompt — whenever you change one, re-run the same golden set and compare against the previous numbers. Record **p95 latency and context token count** alongside accuracy. If accuracy rose but latency doubled, that is a different decision in production. To pin the index DDL and the RRF query in integration tests on a pgvector Testcontainers image, see [Spring Boot Testing Strategy](/en/posts/spring-boot-testing-strategy/).

### 6.4 pgvector operations checks

- **Compare approximate against exact search** — periodically measure the recall of approximate search against exact results obtained with `BEGIN; SET LOCAL enable_indexscan = off;`.
- **Read the plan** — use `EXPLAIN (ANALYZE, BUFFERS)` to confirm both CTEs use HNSW and GIN and that `Rows Removed by Filter` is not abnormally large. 1.0 shows settings such as `hnsw.iterative_scan` and `hnsw.ef_search` in the plan via `EXPLAIN (SETTINGS)`.
- **HNSW vacuum takes a while** — the docs recommend `REINDEX INDEX CONCURRENTLY index_name; VACUUM table_name;` in that order. Since 1.0, `SET client_min_messages = DEBUG; VACUUM table_name;` shows vacuum progress.
- **Index size and working set** — check index size with `pg_relation_size` and keep it in memory with `halfvec` or binary quantization. Size `maintenance_work_mem` so the graph fits during an HNSW build, without exceeding server memory.
- **Clean up stale chunks** — when a document version changes, delete by `doc_id` and insert the new version. After large deletes or re-indexing, plan vacuum and `REINDEX INDEX CONCURRENTLY`. Partitioning and retention continue in [PostgreSQL Partitioning & Retention in Production](/en/posts/postgresql-partitioning-retention-design/).
- **Async work alongside virtual threads** — when calling the reranker and embedding APIs in parallel, mind the connection pool and semaphore backpressure from [Virtual threads in Spring Boot 4](/en/posts/spring-boot-4-virtual-threads/).

### 6.5 Pre-launch checklist

- [ ] If the knowledge is under 200K tokens, did you first consider putting it all in the prompt?
- [ ] Does chunking cut at **structural boundaries** (headings, tables, code) with 200-500 tokens and 10-15% overlap?
- [ ] Did you prepend a **context header** to both the embedding and full-text index text?
- [ ] Do chunk metadata include `tenant_id`, `acl_groups`, and `doc_version`, and does the **access filter run in `WHERE` before ranking**?
- [ ] Before upgrading to pgvector 1.0, did you rewrite distance filter queries with a `MATERIALIZED` CTE or set `hnsw.iterative_scan = off`?
- [ ] Are you aware that IVFFlat's default `probes` is now `sqrt(lists)`?
- [ ] Do you fuse vector and full-text results with RRF (`k=60`) and keep only the top 5-10 with a reranker?
- [ ] When the reranker score is below the minimum, is the context emptied and "not found" returned?
- [ ] With `ToolCallingAdvisor`, is the RAG advisor order lowered (e.g. `ToolCallingAdvisor.DEFAULT_ORDER - 50`) so it retrieves once?
- [ ] Do you record the response metadata (`rag_document_context` or `qa_retrieved_documents`) in citations and logs?
- [ ] Do you measure `Recall@k`, `nDCG@k`, and `Faithfulness` on a golden set of 100-300 items for every change?
- [ ] Do you record p95 latency and context token count alongside accuracy?

Most RAG incidents start in the retrieval layer, not the LLM. Cut documents along their structure and add context, filter access before ranking, fuse vector and keyword results with RRF, narrow them with a reranker, fix the advisor order, and verify on a golden set — once these seven are in place, changing the model becomes the last bit of tuning.

Related reading: [Spring AI 2.1 in practice](/en/posts/spring-ai-guide/), [Elasticsearch in Production](/en/posts/elasticsearch-production-design/), [PostgreSQL Index Design in Practice](/en/posts/postgresql-index-design/), [PostgreSQL Partitioning & Retention in Production](/en/posts/postgresql-partitioning-retention-design/), [Multi-Tenancy in Practice](/en/posts/multitenancy-architecture-design/), [OpenTelemetry Distributed Tracing in Practice](/en/posts/opentelemetry-distributed-tracing-design/), [Structured Logging and Metrics in Practice](/en/posts/structured-logging-and-metrics-design/), [Virtual threads in Spring Boot 4](/en/posts/spring-boot-4-virtual-threads/), [Timeouts and Connection Pool Design](/en/posts/timeout-and-connection-pool-design/), [Spring Boot Testing Strategy](/en/posts/spring-boot-testing-strategy/).
