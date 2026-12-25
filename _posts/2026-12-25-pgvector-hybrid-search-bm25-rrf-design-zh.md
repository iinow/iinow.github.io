---
layout: post
title: "pgvector 1.0 与混合查询实战设计：HNSW、Iterative Scan、BM25、RRF 与 Spring AI"
summary: "pgvector 1.0 的 HNSW 迭代扫描默认值、距离过滤陷阱，BM25 扩展对比与 RRF 混合查询 SQL，以及 Spring AI 2.1 PgVectorStore 的真实 SQL 与运维要点。"
image: /img/og/pgvector-hybrid-search-bm25-rrf-design-zh.png
image_alt: "pgvector 1.0 与混合查询实战设计：HNSW、Iterative Scan、BM25、RRF 与 Spring AI"
category: 开发
lang: zh
ref: pgvector-hybrid-search-bm25-rrf-design
permalink: /zh/posts/pgvector-hybrid-search-bm25-rrf-design/
---

<dl class="facts">
  <div><dt>pgvector</dt><dd class="long">1.0.0 <small>12-08</small></dd></div>
  <div><dt>pg_textsearch</dt><dd class="long">1.7.0 <small>12-24</small></dd></div>
  <div><dt>RRF 默认 k</dt><dd>60</dd></div>
  <div><dt>Spring AI</dt><dd class="long">2.1.1 <small>12-18</small></dd></div>
</dl>

只靠嵌入做检索，对语义很擅长，但面对**精确的 token** 时很脆弱。产品编号、错误码、基因名、人名，以及最近才出现的专有名词——嵌入模型几乎没见过这些词，它们在向量空间里只是模糊的一点。反过来，关键词检索能精准抓住这些词，却对改写后的提问和拼写错误无能为力。混合检索分别构建两份结果列表，再按**名次而不是分数**合并两者。

2026 年 12 月是在 PostgreSQL 内部做混合检索的最好时机。pgvector **1.0.0** 于 2026-12-08 发布，默认开启 HNSW 迭代索引扫描；PostgreSQL **19**（2026-11-19）通过 `EXPLAIN (ANALYZE, IO)` 展示异步 I/O。BM25 方面也齐备了——ParadeDB `pg_search` 0.28.4（2026-12-23）、Tiger Data `pg_textsearch` 1.7.0（2026-12-24）、TensorChord `VectorChord-bm25` 1.3.0（2026-11-24）。Spring AI **2.1.1**（2026-12-17/18，基于 Spring Boot 4.2.1）提供了用预计算向量写入（`upsert`）以及直接用向量检索（`similaritySearch(float[], …)`）的路径。

完整的 RAG 流水线（分块、评估、Advisor）已在 [RAG 生产流水线实战设计](/zh/posts/rag-production-pipeline-design/) 中讨论，本文只深入其中的**检索层**。

1. 纯向量检索的缺口，以及在 PostgreSQL 中的取舍
2. pgvector 1.0 的核心变化，HNSW、IVFFlat、halfvec 与二值量化设计
3. Iterative Scan 与过滤陷阱——升级到 1.0 后首先要检查的查询
4. `ts_rank` 的局限、2026 年 BM25 扩展地图与 RRF 混合查询 SQL
5. Spring AI 2.1 `PgVectorStore` 实战——真实 SQL、阈值陷阱、混合检索
6. 运维、监控、故障应对与 12 项检查清单

## 1. 纯向量检索的缺口与在 PostgreSQL 中的取舍

### 1.1 向量检索会漏掉什么

嵌入模型把一句话压缩成语义空间中的一个点。它很擅长把“如何重置密码”和“我忘了密码”放在附近，但在语料里只出现一次的标识符，会淡化成普通 token 之一。

公开基准里的例子很直观。BEIR SciFact 的一条测试陈述是 “CCL19 is absent within dLNs”，其中包含趋化因子名 `CCL19`。用 `nomic-embed-text` 嵌入后向 pgvector 询问最近的 100 篇摘要，正确答案不在其中。而 BM25 索引计算了 `CCL19` 是稀有词（IDF），把这篇摘要排在第 2 位。

- **向量检索**——语义、改写、拼写错误很强；稀有标识符、精确数字、专有名词很弱
- **关键词检索**——精确 token 与稀有词很强；改写提问与同义词很弱
- **混合检索**——用 RRF（Reciprocal Rank Fusion）这类按名次融合的方法合并两份列表，互相补缺

但这并不意味着混合检索总赢。2026 年 12 月公开的 Opsware BEIR 测量中，`all-MiniLM-L6-v2`（较弱的嵌入模型）把 SciFact nDCG@10 从 0.645 提到 0.710（+10%），NFCorpus 从 0.316 提到 0.352（+11%）；而 `bge-base-en-v1.5`（较强的嵌入模型）在 FiQA 上从 0.399 降到 0.362（−9%）。当你的数据上向量侧强得多时，把弱的关键词列表用相同权重混进来，反而会毁掉前 10。所以本文后半部分先看**每一侧的品质**和**分支权重**。

### 1.2 PostgreSQL 内部 vs Elasticsearch vs 专用向量库

混合检索放在哪里，取决于检索是不是产品的核心功能，以及数据、权限、事务已经在哪里。

| 方面 | PostgreSQL：pgvector + BM25 扩展 | Elasticsearch / OpenSearch | 专用向量库 |
|---|---|---|---|
| 一致性 | 同一数据库、同一事务、同一备份/PITR | 源库 → 搜索引擎同步（Outbox/CDC） | 独立复制管道 |
| 组件数 | pgvector + 一个 BM25 扩展（+分析器） | 搜索集群 + 同步 | 向量库 + 源库 |
| 混合检索品质 | BM25 + RRF +（可选）cross-encoder；同义词与形态分析生态较弱 | 分析器、Nori、`rrf` retriever、重排生态最全 | ANN 强，词法检索因产品而异 |
| 规模与运维 | 数千万向量可垂直扩展，支持分区、副本、读扩展 | 大规模分布式强，运维成本高 | 大规模 ANN 强 |
| 选它的理由 | 权限、过滤、关联是关键，数据已在 Postgres | 检索体验是产品核心，韩语分析品质重要 | 检索负载需要与数据库彻底分离 |

如果你已经在做 PostgreSQL 索引设计，[PostgreSQL索引实战设计](/zh/posts/postgresql-index-design/) 里 B-Tree、部分索引、GIN 与阅读 `EXPLAIN (ANALYZE, BUFFERS)` 的方法可以直接用于检索索引。要对照 Elasticsearch 的 Nori 分析、`rrf` retriever、零停机 reindex，请看 [Elasticsearch实战设计](/zh/posts/elasticsearch-production-design/)。

### 1.3 2026 年 12 月的组件地图

写作时（2026-12-25）的最新版本如下。

| 组件 | 最新版本（日期） | 许可证 | 本文用到的重点 |
|---|---|---|---|
| pgvector | `1.0.0` (2026-12-08) | PostgreSQL | HNSW 迭代扫描默认开启、索引异步 I/O、vacuum 进度 |
| PostgreSQL | `19` (2026-11-19) | PostgreSQL | `EXPLAIN (ANALYZE, IO)`、AIO worker 自动伸缩 |
| `pg_search`（ParadeDB） | `0.28.4` (2026-12-23) | AGPL-3.0 | `USING paradedb`（旧 `bm25` 别名）、`pdb.score`，文本、向量、过滤合一索引 |
| `pg_textsearch`（Tiger Data） | `1.7.0` (2026-12-24) | PostgreSQL | `USING bm25`、`<@>` 负分数、1.7 多字段与过滤下推 |
| `VectorChord-bm25`（TensorChord） | `1.3.0` (2026-11-24) | AGPL-3.0 或 ELv2 | `tsvector` + `pg_tokenizer`、`<&>` 运算符 |
| Spring AI | `2.1.1` (2026-12-17/18) | Apache-2.0 | `PgVectorStore`、`upsert`、用查询嵌入直接检索 |

托管服务还有更多选择。Neon 用自研 `lakebase_text`（`lakebase_bm25` 索引，保留 `tsvector` 与 `<@>`）替换了 `pg_search`，PlanetScale Postgres 推出了 `tin` 扩展（TINQL、`==>` 运算符、`tin.score(ctid)`）。在托管服务上，**服务商预加载的 `shared_preload_libraries` 列表**实际上替你做了选择，因为 `pg_search` 与 `pg_textsearch` 都需要重启服务器才能 preload。

### 1.4 整体检索流程

```mermaid
flowchart TB
  Q["用户查询"] --> E["生成嵌入: 模型调用一次"]
  Q --> T["BM25 查询文本"]
  E --> V["向量分支: HNSW 前 100"]
  T --> L["词法分支: BM25 前 100<br/>仅命中行"]
  V --> R["RRF 求和<br/>weight / (60 + rank)"]
  L --> R
  R --> K["前 10 + 应用相同过滤"]
  K --> C["可选: cross-encoder 重排"]
```

有两点很关键。① **查询嵌入只生成一次**，两个分支共用。② 每个分支要交出远多于最终条数（10）的候选（100～200）。RRF 无法复活任何一个分支都没返回的行。

## 2. pgvector 1.0 的核心变化与索引、量化设计

### 2.1 1.0.0 改了什么

pgvector 1.0.0 于 2026-12-08 发布，变更日志与升级说明中影响生产的内容如下。

- **HNSW 迭代索引扫描默认开启**——0.8.x 的默认是 `off`，1.0 的默认是 `strict_order`。过滤导致 `LIMIT` 填不满时，扫描会继续走索引。带距离过滤的查询可能性能退化，升级说明专门加了警告（第 3 节）。
- **IVFFlat 默认 `probes` 改为 `sqrt(lists)`**——默认值 `-1` 表示“使用 `sqrt(lists)`”。要恢复旧行为：`ALTER DATABASE dbname SET ivfflat.probes = 1;`。
- **索引支持异步 I/O**——文档建议按硬件设置 `effective_io_concurrency`。PostgreSQL 18 起该值默认为 16（此前为 1），`maintenance_io_concurrency` 也变为 16（此前为 10）。用 `SHOW effective_io_concurrency;` 查看。
- **索引 vacuum 进度**——`SET client_min_messages = DEBUG; VACUUM table_name;` 可查看进度。HNSW vacuum 的内存占用也降低了。
- **`EXPLAIN (SETTINGS)` 输出 GUC**——执行计划里能看到实际使用的 `hnsw.*`、`ivfflat.*` 值。
- **`sparsevec` 的 `vector_dims`**、halfvec 的 F16C/SVE2、bit 的 SVE、AVX-512F 可移植构建优化，IVFFlat 扫描提速。
- **停止支持 PostgreSQL 13、14**——1.0 只支持 PostgreSQL 15+。
- 修复：没有 `LIMIT` 的查询误用索引扫描、NaN 距离排序、并行构建的 HOT 链处理、HNSW vacuum 期间迭代扫描的报错等。

变更日志下一行 `1.0.1 (unreleased)` 写明了修复 **HNSW vacuum 期间副本上索引扫描可能报错** 以及 musl aarch64 构建错误。截至 2026-12-25 尚未发布，如果你同时使用 1.0.0、副本和 HNSW vacuum，要留意补丁消息。

### 2.2 HNSW vs IVFFlat vs NONE

| 方面 | `HNSW`（默认） | `IVFFlat` | `NONE`（精确检索） |
|---|---|---|---|
| 结构 | 多层图 | 把向量聚成 `lists` 个簇 | 无索引，全量计算距离 |
| 构建与内存 | 较慢、内存多 | 较快、内存少，需要数据训练 | 无 |
| 查询性能 | 速度与召回平衡最好 | 比 HNSW 慢、召回低 | 精确，但大表慢 |
| 主要设置 | `m=16`、`ef_construction=64`、`hnsw.ef_search=40` | `lists`、`ivfflat.probes=-1`（=`sqrt(lists)`） | 无 |
| 适用场景 | 大多数生产场景 | 内存或构建时间紧张 | 数万行以下、评估基准 |

```sql
-- HNSW: 空表也能建索引
CREATE INDEX CONCURRENTLY documents_embedding_hnsw
  ON documents USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

BEGIN;
SET LOCAL hnsw.ef_search = 100;   -- 默认 40; 越高召回越高、越慢
SELECT id FROM documents
ORDER BY embedding <=> $1::vector(1536)
LIMIT 10;
COMMIT;
```

IVFFlat 的 `lists`，百万行以内从 `rows / 1000` 起步，超过百万行用 `sqrt(rows)`。索引要在数据导入之后创建。两种索引都要求 **`ORDER BY` 是距离运算符的升序结果并带 `LIMIT`**。像 `ORDER BY 1 - (embedding <=> $1) DESC` 这样包一层表达式，索引就用不上。

另外，表只有 5,000 行左右时，规划器会选择全表扫描。2026 年 10 月的一项测量中，5,000 行表上精确检索为 16.6 ms，强制 HNSW 扫描为 1.5 ms。**小表先用 `EXPLAIN` 确认是否用了索引**，`SET LOCAL enable_seqscan = off` 只用于测量。

### 2.3 类型、维度与索引上限

pgvector 1.0 的存储尺寸与索引上限如下。

| 类型 | 存储 | 索引上限 | 距离运算符 |
|---|---|---|---|
| `vector(n)` | `4n + 8` B | 2,000 维 | `<->` L2、`<#>` 负内积、`<=>` 余弦、`<+>` L1 |
| `halfvec(n)` | `2n + 8` B | 4,000 维 | 相同 |
| `bit(n)` | `n / 8 + 8` B | 64,000 维 | `<~>` Hamming、`<%>` Jaccard |
| `sparsevec(n)` | 每个非零元素 `8` B + 16 B | 非零元素 1,000 个 | `<->`、`<#>`、`<=>`、`<+>` |

存储本身 `vector`、`halfvec` 可达 16,000 维，`sparsevec` 非零元素可达 16,000 个，但**索引**受上表限制。`NULL` 向量以及余弦距离下的零向量不会进入索引，所以把 `embedding` 列设为 `NOT NULL`，并在导入前去掉空分块。

超过 2,000 维的模型（例如 3,072 维）可以用 `halfvec` 表达式索引覆盖到 4,000 维。存储保持原样，只把索引和查询换成半精度。

```sql
-- 用 halfvec 表达式索引 1,536 维 vector（存储不变）
CREATE INDEX CONCURRENTLY documents_embedding_half
  ON documents USING hnsw ((embedding::halfvec(1536)) halfvec_cosine_ops);

SELECT id, content
FROM documents
ORDER BY embedding::halfvec(1536) <=> $1::halfvec(1536)
LIMIT 20;
```

### 2.4 量化与压缩的取舍

以 1,536 维、100 万文档计算，存储差距很大。

| 存储形态 | 每条文档 | 100 万文档 | 备注 |
|---|---|---|---|
| `vector(1536)` | 6,152 B | 约 5.7 GiB | 默认 |
| `halfvec(1536)` | 3,080 B | 约 2.9 GiB | 大小为 `vector` 的一半 |
| `bit(1536)` | 200 B | 约 191 MiB | 二值量化，必须重排 |
| `halfvec` + `bit` 索引 | 3,080 B + 200 B | 约 3.1 GiB | 索引超出 `shared_buffers` 的大规模场景 |

```sql
-- 二值量化索引 + 原始向量重排：用 Hamming 取 50~100 条，再按余弦重排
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

选择标准很简单。

- **1,536 维以内且索引装得进内存** → `vector`（或 `halfvec`）+ HNSW，先用默认值。
- **超过 2,000 维** → `halfvec` 表达式索引（最高 4,000 维）或 subvector 索引。
- **数千万向量、索引超出内存** → 二值量化索引 + 原始向量重排。务必用自己的查询测召回率。重排候选数（50～100）越多，召回越高、延迟也越高。

### 2.5 索引构建与维护

- **用 `CREATE INDEX CONCURRENTLY`** 避免阻塞写入。HNSW 图装得进 `maintenance_work_mem` 时构建快得多，装不下会报 `NOTICE: hnsw graph no longer fits into maintenance_work_mem after N tuples`。可用 `max_parallel_maintenance_workers` 并行构建（文档示例为 7 加 leader）。
- **进度**在 `pg_stat_progress_create_index` 查看。HNSW 经历 `initializing` → `loading tuples`；IVFFlat 经历 `performing k-means` → `assigning tuples` → `loading tuples`。
- **vacuum**——HNSW 的 vacuum 可能较慢。若很慢，文档建议 `REINDEX INDEX CONCURRENTLY index_name;` 后再 `VACUUM table_name;`。从 1.0 起 `SET client_min_messages = DEBUG; VACUUM table_name;` 可见进度。Autovacuum 调优与 wraparound 征兆见 [PostgreSQL VACUUM与Autovacuum实战](/zh/posts/postgresql-vacuum-autovacuum-tuning/)。
- **大小**——`SELECT pg_size_pretty(pg_relation_size('documents_embedding_hnsw'));`。

## 3. Iterative Scan 与过滤陷阱——升级到 1.0 后首先检查的查询

### 3.1 后置过滤问题与迭代扫描设置

pgvector 的 HNSW 索引扫描先收集 `hnsw.ef_search`（默认 40）个候选，再由 PostgreSQL 应用 `WHERE`。过滤选择度为 10% 时，40 条里平均只剩 4 条。迭代索引扫描（iterative index scan）是指在结果填不满 `LIMIT` 时继续向后遍历索引的机制，0.8.0 引入，直到 0.8.x 默认都是 `off`，但 **1.0 起 HNSW 默认是 `strict_order`**。

| 设置 | 1.0 默认 | 说明 |
|---|---|---|
| `hnsw.iterative_scan` | `strict_order` | `off` / `relaxed_order` / `strict_order` |
| `hnsw.max_scan_tuples` | 20,000 | 迭代扫描最多访问的元组数（近似值，不含初始扫描） |
| `hnsw.scan_mem_multiplier` | 1 | 扫描内存上限 = `work_mem` × 该值 |
| `ivfflat.iterative_scan` | `off` | 仅支持 `relaxed_order` |
| `ivfflat.max_probes` | 32,768 | 最多探测的列表数（小于 `probes` 时用 `probes`） |

```mermaid
flowchart TB
  A["按距离取前 10 条"] --> B["HNSW 初始搜索: 候选 40 条"]
  B --> C["应用 WHERE 过滤"]
  C --> D{"结果不少于 LIMIT?"}
  D -- "是" --> E["返回"]
  D -- "否" --> F{"达到 max_scan_tuples 20,000<br/>了吗?"}
  F -- "否" --> G["继续遍历索引（迭代扫描）"]
  G --> C
  F -- "是" --> H["只返回剩余行"]
```

### 3.2 strict_order vs relaxed_order

- **`strict_order`**（1.0 默认）——返回结果严格按距离排序，但同样条件下召回可能低于 `relaxed_order`。
- **`relaxed_order`**——结果可能略微偏离距离顺序，但探索更深、召回更高。如果轻微乱序有影响，用物化 CTE 重新排序。PostgreSQL 17 及以上需要写成 `distance + 0` 这类表达式，外层 `ORDER BY` 才会重新计算。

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
ORDER BY distance + 0;   -- PostgreSQL 17+ 需要
```

### 3.3 距离过滤退化——升级到 1.0 最先要看的地方

pgvector 1.0 升级说明明确指出，**在 `WHERE` 里直接写距离过滤的查询**有风险。

```sql
-- 在 1.0 下可能变慢的写法
SELECT id FROM documents
WHERE embedding <=> $1::vector(1536) < 0.05
ORDER BY embedding <=> $1::vector(1536)
LIMIT 10;
```

原因是 PostgreSQL 执行器目前的实现方式。距离条件只在距离顺序靠前的一段区间成立，但执行器没法告诉索引“从这里往后都不可能满足”。于是 `LIMIT 10` 填不满时，迭代扫描会一直走到 `hnsw.max_scan_tuples`（20,000）。

2026-12-17 公开的一项 100 万条 Wikipedia 向量测量（pgvector 1.0.0、余弦距离 `< 0.05`、`LIMIT 10`）显示了差距。满足条件的行平均只有 0.06 条，`LIMIT` 几乎从未填满。

| 版本／形态 | 平均 ms | p95 ms | 被过滤剔除的行 | 共享缓冲 hit |
|---|---|---|---|---|
| 0.8.7 HNSW，原查询 | 1.16 | 1.68 | 40 | 1,387 |
| 1.0.0 HNSW，原查询 | 68.65 | 134.44 | 19,991 | 101,493 |
| 1.0.0 HNSW，MATERIALIZED CTE | 0.78 | 1.14 | — | — |

平均慢了约 59 倍。另一项在 pgvector 1.0.0 + PostgreSQL 18.7 上的测量中，阈值内只有 5 行且带 `LIMIT 10`，中位数从 3.0 ms（0.8.7）飙升到 219 ms（1.0.0），改成 CTE 写法后为 2.1 ms。

```mermaid
flowchart TB
  subgraph S1["原查询: 距离过滤在 WHERE 内"]
    direction TB
    A1["开始 HNSW 扫描"] --> B1["WHERE 距离小于 0.05"]
    B1 --> C1{"填满 LIMIT 10 了吗?"}
    C1 -- "否" --> D1["迭代扫描到 20,000 条"]
    C1 -- "是" --> E1["返回"]
  end
  subgraph S2["MATERIALIZED CTE: 距离过滤移到外层"]
    direction TB
    A2["CTE: HNSW 扫描<br/>只取最近 10 条"] --> B2["外层过滤小于 0.30"]
    B2 --> C2["最多返回 10 条（快）"]
  end
```

修法是**在物化 CTE 中取出最近的 k 条，把距离过滤放在外层**。元数据过滤留在内层。

```sql
-- 推荐写法: 距离过滤放在 CTE 外层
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

有一个语义变化要记住。CTE 内的 `LIMIT 10` 先于过滤生效，如果 10 条里只有 7 条通过阈值，就**只返回 7 条**。要保证阈值内有 10 条，就把 CTE 的 `LIMIT` 调到 50～100，在外层再 `LIMIT 10`。精确检索时这与原查询返回同一集合；近似 HNSW 检索时扫描到的候选可能不同，要拿自己的数据验证召回率。

如果暂时改不了查询，就把数据库默认值改回去。

```sql
-- 对新会话生效。连接池需要轮换
ALTER DATABASE appdb SET hnsw.iterative_scan = off;

-- 按会话、按事务关闭
SET hnsw.iterative_scan = off;
BEGIN;
SET LOCAL hnsw.iterative_scan = off;
SELECT ...;
COMMIT;
```

改回 `off` 会带回 1.0 之前的问题：过滤很强的普通查询返回的行可能少于 `LIMIT`。所以推荐顺序是 ① 把距离过滤查询改写成 CTE → ② 只把 `off` 当临时措施 → ③ 元数据过滤查询保持迭代扫描开启。

### 3.4 按过滤类型设计

| 过滤 | 推荐索引或策略 | 示例 |
|---|---|---|
| 等值或范围（租户、分类、日期） | B-Tree 或复合 B-Tree | `CREATE INDEX ON documents (tenant_id, created_at);` |
| 选择度高的少数取值 | 部分 HNSW 索引 | `USING hnsw (embedding vector_cosine_ops) WHERE (tenant_id = 42)` |
| 租户隔离 | `PARTITION BY LIST (tenant_id)` 或分表 | 每个租户独立的 HNSW 图 |
| JSONB 元数据（Spring AI 默认表） | GIN `jsonb_path_ops` 表达式索引 | 见下 |
| 距离阈值 | 放在 MATERIALIZED CTE 外层 | 3.3 |
| 向量 + 元数据 + 阈值 | 元数据过滤放 CTE 内，距离过滤放外层 | 3.3 |

多个租户共享一个 HNSW 索引时，某个租户的向量会影响其他租户的召回率和速度。pgvector 文档建议多租户用列表分区或分表。

像 Spring AI 创建的 `vector_store` 表那样 `metadata` 是 `json` 类型时，要按过滤谓词 `metadata::jsonb @@ '…'::jsonpath` 建**表达式 GIN 索引**。

```sql
CREATE INDEX CONCURRENTLY vector_store_metadata_gin
  ON vector_store USING gin ((metadata::jsonb) jsonb_path_ops);
```

### 3.5 在 EXPLAIN 里看什么

```sql
SET hnsw.ef_search = 100;

EXPLAIN (ANALYZE, BUFFERS, SETTINGS)
SELECT id
FROM documents
WHERE tenant_id = 42
ORDER BY embedding <=> $1::vector(1536)
LIMIT 10;
```

- **`Settings:` 行**——1.0 新增的 `EXPLAIN (SETTINGS)` 输出里能看到 `hnsw.iterative_scan`、`hnsw.ef_search` 等实际生效值。
- **`Rows Removed by Filter`**——接近数万时，怀疑 3.3 的距离过滤退化或缺少过滤列索引。
- **`Buffers: shared hit/read`**——迭代扫描读了多少缓冲；测量中 hit 从 1,387 涨到 101,493。
- **PostgreSQL 19** 可用 `EXPLAIN (ANALYZE, BUFFERS, IO)` 看到 AIO 预取（`Prefetch`、`I/O` 行），`auto_explain.log_io` 也能写进日志。pgvector 的索引页读取目前可能还不出现在这行里，主要用于表读取和 bitmap 扫描。PostgreSQL 19 的其他变化见 [PostgreSQL 19 — 从 REPACK 到 pg_plan_advice](/zh/posts/postgresql-19/)。
- **与精确检索对比**——用 `BEGIN; SET LOCAL enable_indexscan = off; SELECT …; COMMIT;` 跑同一查询，抽取样本查询比较前 10 重叠度（recall@10）。

## 4. ts_rank 的局限、2026 年 BM25 扩展地图与 RRF 混合查询 SQL

### 4.1 ts_rank、ts_rank_cd 匹配很好，排序很差

PostgreSQL 内建全文检索用 `tsvector` 与 `tsquery` 做**匹配**很在行。但 `ts_rank` 只看单个文档内的词频，`ts_rank_cd` 加上覆盖密度（词之间有多近）。**两者都不看全语料的稀有性（IDF）。** 去掉停用词后，`"the"` 和 `"CCL19"` 权重相同，文档长度归一化也要选了归一化标志（1、2、4、8、16、32）才生效。

查询解析也是陷阱。`plainto_tsquery` 和 `websearch_to_tsquery` 会在剩余词之间插入 **AND（`&`）**。面对平均 12.5 个词的自然语言问题，文档必须包含所有词才匹配。SciFact 的 300 条测试陈述里有 **274 条**关键词侧返回了空结果，即使改成 OR，`ts_rank_cd` 的 nDCG@10 也只有 0.330。

| 方面 | `ts_rank` | `ts_rank_cd` | BM25 |
|---|---|---|---|
| 打分依据 | 文档内词频 | 词频 + 邻近度（覆盖密度） | 词频饱和（`k1`）+ 文档长度（`b`）+ 语料 IDF |
| 稀有词权重（IDF） | 无 | 无 | 有 |
| 文档长度归一化 | 仅靠标志 | 仅靠标志 | 内置（`b=0.75`） |
| top-k 下推 | 不能（GIN 只找匹配，所有匹配行都要打分再排序） | 不能 | 可以（索引直接返回 top-k） |
| 实测 nDCG@10（SciFact） | — | 0.330（OR） | 0.688（`pg_textsearch`） |

把 AND 换成 OR，只需把 `plainto_tsquery` 结果里的 `&` 换成 `|`。但即使 OR，`ts_rank_cd` 仍要给所有匹配行打分。SciFact 上用 `ts_rank_cd`（OR）的 RRF 查询 p50 为 19.88 ms（p95 57.29 ms），`pg_textsearch` BM25 单独为 0.21 ms，`pg_textsearch` RRF 为 1.63 ms。

```sql
-- 把 plainto_tsquery 的 AND 换成 OR，改成“包含任一词”的匹配
SELECT replace(plainto_tsquery('english', $1)::text, ' & ', ' | ')::tsquery;
```

### 4.2 2026 年 12 月 BM25 扩展对比

| 扩展 | 分发与许可证 | 索引与运算符 | 特性与限制 |
|---|---|---|---|
| `pg_search`（ParadeDB）0.28.4 | AGPL-3.0，`shared_preload_libraries='pg_search'` | `USING paradedb (…)`（0.25+）、`USING bm25` 兼容别名、`pdb.score(id)`、`\|\|\|` OR 与 `&&&` AND | 文本、向量、过滤合一索引。0.28 起 pgvector 可选。向量索引偏向静态数据 |
| `pg_textsearch`（Tiger Data）1.7.0 | PostgreSQL 许可证，`shared_preload_libraries='pg_textsearch'` | `USING bm25 (content)` + `text_config`、`<@>` 负分数、`to_bm25query(text, 'idx')` | PG 17～19。1.7 多字段 `bm25_field(…)`、过滤下推。`k1=1.2`、`b=0.75` |
| `VectorChord-bm25`（TensorChord）1.3.0 | AGPL-3.0 或 ELv2，preload `vchord_bm25` + `pg_tokenizer` | `USING bm25 (terms bm25_ops)`、`tsvector <&> to_bm25query(tsvector, 'idx')` | `pg_tokenizer` 支持韩语、日语（Lindera）、中文（Jieba）分词 |
| `lakebase_text`（Neon） | 仅 Neon Lakebase | `USING lakebase_bm25 (vector)`、`<@>` | 保留 `tsvector`，Block-Max WAND top-k。仅托管 |
| `Tin`（PlanetScale） | 仅 PlanetScale Postgres | `USING tin`、`==>`、`tin.score(ctid)` | TINQL 查询语言（短语、邻近、通配符） |

选之前要知道三条限制。

- **`bm25` 访问方法名冲突**——`pg_search` 从 0.25 起把主名称改成 `paradedb`，但保留了 `bm25` 兼容别名；`pg_textsearch` 的访问方法名就是 `bm25`。两者装进同一个数据库，第二个会以 `access method "bm25" already exists` 失败（PIGSTY 的打包文档也写明了冲突）。同一台服务器上也要**分到不同数据库**。两者都必须写进 `shared_preload_libraries` 并重启，才能 `CREATE EXTENSION`。
- **韩语与 CJK**——PostgreSQL 内建 text search 配置没有韩语，`to_tsvector` 只按空白和标点切分。`pg_textsearch` 原样使用 PostgreSQL text search 配置，所以韩语重要的话要考虑额外分词（预处理 token 化，或使用 `pg_tokenizer` 的 Lindera 的 `VectorChord-bm25`）以及 `pg_search` 的分词器（例如 `pdb.icu`）。如果韩语形态分析质量最关键，[Elasticsearch实战设计](/zh/posts/elasticsearch-production-design/) 的 Nori 仍然更强。
- **升级**——`pg_textsearch` 1.7.0 写入新的索引格式（v10 头），发布说明要求**先把所有副本升级**，再允许写入或维护。`pg_search` 0.28 可以在 PostgreSQL 19 上构建，但发布说明指出 19 的预编译包和镜像尚未发布。

```sql
-- pg_textsearch: 索引与查询
CREATE EXTENSION pg_textsearch;

CREATE INDEX documents_content_bm25
  ON documents USING bm25 (content)
  WITH (text_config = 'english', k1 = 1.2, b = 0.75);

SELECT id, content <@> to_bm25query($1, 'documents_content_bm25') AS score
FROM documents
ORDER BY content <@> to_bm25query($1, 'documents_content_bm25')
LIMIT 10;
```

`<@>` 为配合索引升序扫描而**返回负的 BM25 分数**。命中行为负，未命中的行为 `0`。因此当 `LIMIT` 大于命中数时，0 分行会跟在后面混进来。混合 RRF 分支要在外层用 `WHERE score < 0` 只留命中行。

### 4.3 用实测数据做选择

2026-10-03 公开的 BEIR SciFact（5,183 篇摘要、300 条查询）与 NFCorpus（3,633 篇文档、323 条查询）测量用一张表呈现了差距。条件为 `pg_search` 0.25.11、`pg_textsearch` 1.5.1、pgvector 0.8.4、`nomic-embed-text`、RRF `k=60`、每分支前 100 条。

| 方式 | SciFact nDCG@10 | NFCorpus nDCG@10 | SciFact p50 |
|---|---|---|---|
| `ts_rank_cd`，AND（`websearch_to_tsquery`） | 0.072 | 0.206 | — |
| `ts_rank_cd`，OR | 0.330 | 0.235 | — |
| BM25 `pg_textsearch` | 0.688 | 0.325 | 0.21 ms |
| BM25 `pg_search` | 0.685 | 0.323 | 0.68 ms |
| 向量 HNSW（pgvector） | 0.703 | 0.347 | 1.51 ms |
| RRF `ts_rank_cd`（OR）+ 向量 | 0.594 | 0.324 | 19.88 ms |
| RRF `pg_textsearch` + 向量 | 0.727 | 0.356 | 1.63 ms |
| RRF `pg_search` + 向量 | 0.735 | 0.358 | 2.30 ms |

三点解读。

1. **用 `ts_rank_cd` 作为关键词半边的 RRF 比纯向量还差**（0.703 → 0.594）。关键词列表排序质量低时，等权 RRF 会把好的向量结果往下拽。
2. **用 BM25 作为关键词半边，融合超过了纯向量**（SciFact +3～5%，NFCorpus +3%）。两种 BM25 实现的差距在千分位。
3. **成本**——RRF + BM25 的 p50 与纯向量接近（1.63～2.30 ms 对 1.51 ms），而 `ts_rank_cd` 的 RRF 要 19.88 ms。GIN 能找到匹配但不会排序，必须给所有匹配行打分再排序。

这些数字来自公开数据集，不能替代你自己数据的标准答案。上线前给自己的 50～100 条查询打标签，比较 nDCG@10 与 recall@10。

### 4.4 RRF 公式与混合查询 SQL

RRF（Reciprocal Rank Fusion）由 Cormack、Clarke、Büttcher 在 SIGIR 2009 提出。文档 d 的分数是各结果列表中名次 `rank`（从 1 开始）换算成 `weight / (k + rank)` 后的和。

```text
RRF(d) = Σ_b   weight_b / (k + rank_b(d))      (rank 从 1 开始，k = 60)
```

- **为什么用名次**——余弦距离（0～2）和 BM25 分数（每次查询量纲都变）无法直接相加，名次在同一量纲上。
- **`k`**——默认 `k = 60` 是论文固定下来的值，ParadeDB 文档也把它当作惯例。调 `k` 影响很小（SciFact nDCG@10：`k=10` 0.738、`k=60` 0.727、`k=300` 0.726）。先用 60，优先把关键词半边做好。
- **分支 `LIMIT`**——最终要 10 条时，每个分支取 100～200 条。列表里没有的行事后无法复活。ParadeDB 文档也建议 top-10 时每分支取 100～200 条。
- **相同的资格条件**——两个分支的 `WHERE` 放同样的租户、权限、版本过滤，让两者在同一行集合上排名。
- **确定的并列处理**——每个分支的排序和最终排序都加上 `id` 作为辅助键，同一查询才能返回同一列表。

```mermaid
flowchart TB
  Q["查询: 嵌入 + 文本"] --> V["向量分支: HNSW 前 100"]
  Q --> L["词法分支: BM25 前 100<br/>仅负分数行"]
  V --> VR["每个名次<br/>weight / (60 + rank)"]
  L --> LR["每个名次<br/>weight / (60 + rank)"]
  VR --> SUM["按 id 求和"]
  LR --> SUM
  SUM --> OUT["rrf_score DESC, id ASC<br/>LIMIT 10"]
```

```sql
-- pgvector 1.0 + pg_textsearch 1.7 下一条 SQL 完成混合 RRF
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

-- $1 = 查询嵌入 vector(1536)、$2 = tenant_id、$3 = 查询文本
WITH branches AS (
  -- 向量分支: 最近的 100 条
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
  -- 词法分支: BM25 前 100 条里只留命中行（负分数）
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

用 `pg_search` 0.28 实现同样的东西，一个索引同时覆盖文本、向量和过滤。

```sql
-- ParadeDB pg_search 0.28: 每张表一个 ParadeDB 索引
CREATE INDEX documents_search_idx ON documents
USING paradedb (id, content, tenant_id, embedding vector_cosine_ops)
WITH (key_field = 'id');

-- 词法分支（||| 是 OR，&&& 是 AND）— 向量分支为 ORDER BY embedding <=> $1
SELECT id, ROW_NUMBER() OVER (ORDER BY pdb.score(id) DESC, id) AS rank
FROM documents
WHERE content ||| $3
  AND tenant_id = $2
ORDER BY pdb.score(id) DESC, id
LIMIT 100;
```

### 4.5 融合方式与重排

| 方式 | 优点 | 缺点与注意 |
|---|---|---|
| RRF（默认） | 几乎不用调参，跨量纲安全 | 只用名次（忽略分数差），弱分支可能拖累强分支 |
| RRF + 分支权重 | 一侧较弱时用 `weight` 压下去（如 1.0 对 0.7） | 权重需要用带标签查询来定 |
| 归一化分数加权和 | 利用分数大小，有标签时可能超过 RRF | min-max 归一化与权重调整都要带标签查询。SciFact 测量中与 RRF `k=10` 同为 0.737 |
| cross-encoder 重排 | 对前 10 品质提升最大 | 20～50 条候选的额外延迟与成本。pgvector README 也把它列为混合检索搭配 |

2026-10-03 的测量中，归一化分数加权和在 SciFact 0.737、NFCorpus 0.360，与 RRF `k=10` 基本一致；即使给 `ts_rank_cd` 配向量侧 0.8 的权重也只到 0.709，略高于纯向量（0.703）。没有带标签查询时，RRF 是合理的默认。有标签时，调 RRF 的 `k` 和权重，远不如**把关键词半边换成 BM25** 对结果影响大。

## 5. Spring AI 2.1 PgVectorStore 实战——真实 SQL、阈值陷阱、混合检索

### 5.1 版本、依赖与配置

Spring AI 2.1.1 于 2026-12-17/18 发布，是 2.1 系列的首个维护版本，基于 Spring Boot 4.2.1。Qdrant、MongoDB 等其他 VectorStore 基础见 [Spring AI 2.1 实战指南](/zh/posts/spring-ai-guide/)，这里只看 PostgreSQL。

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
        index-type: HNSW               # HNSW | IVFFLAT | NONE（默认 HNSW）
        distance-type: COSINE_DISTANCE # COSINE_DISTANCE | EUCLIDEAN_DISTANCE | NEGATIVE_INNER_PRODUCT
        dimensions: 1536
        table-name: vector_store
        schema-name: public
        initialize-schema: false       # 生产环境用迁移管理
        schema-validation: true        # 校验自定义 schema 与表名
        max-document-batch-size: 1000
        id-type: UUID
```

必需扩展为 `vector`、`hstore`、`uuid-ossp`。文档与自动配置提供的主要属性如下。

| 属性（`spring.ai.vectorstore.pgvector.*`） | 默认值 | 说明 |
|---|---|---|
| `index-type` | `HNSW` | `HNSW`、`IVFFLAT`、`NONE`（精确检索） |
| `distance-type` | `COSINE_DISTANCE` | `EUCLIDEAN_DISTANCE`、`NEGATIVE_INNER_PRODUCT`（适合归一化嵌入） |
| `dimensions` | 从模型读取 | 建表时固定为 `vector(n)`。要改需重建表 |
| `initialize-schema` | `false` | 开启才创建扩展、表和索引 |
| `remove-existing-vector-store-table` | `false` | 启动时删除 `vector_store` 表 |
| `schema-name` / `table-name` | `public` / `vector_store` | schema 与表名 |
| `schema-validation` | `false` | 校验名称与表结构。自定义名称时建议开启 |
| `max-document-batch-size` | `10000` | 单次批量写入的文档数 |
| `id-type` | `UUID` | 也可选 `TEXT`、`INTEGER`、`SERIAL`、`BIGSERIAL` |
| `content-field-name` / `metadata-field-name` / `embedding-field-name` | `content` / `metadata` / `embedding` | 适配已有表的列名（`id` 列名不可改） |

列名不加引号进入 SQL，PostgreSQL 会按小写解释。大小写混用的带引号列不被支持。

### 5.2 表与索引——Spring AI 创建了什么

`initialize-schema=true` 时，`PgVectorStore` 执行以下语句（依据 2.1.1 源码）。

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

默认表名下索引名为 `spring_ai_vector_index`，其他表名为 `<table>_index`。要注意 `metadata` 是 `json`（不是 jsonb），而且 `initialize-schema=true` 的 `CREATE INDEX IF NOT EXISTS` 只建 HNSW 索引，**不会建 BM25 索引或过滤用 GIN 索引**。生产环境用 Flyway 等迁移拥有 schema，并一并创建这些索引。

```sql
-- 在同一个 vector_store 表上加 BM25 索引与元数据 GIN 索引（pg_textsearch）
CREATE INDEX IF NOT EXISTS vector_store_content_bm25
  ON public.vector_store USING bm25 (content)
  WITH (text_config = 'english');

CREATE INDEX IF NOT EXISTS vector_store_metadata_gin
  ON public.vector_store USING gin ((metadata::jsonb) jsonb_path_ops);
```

### 5.3 similaritySearch 的真实 SQL 与 similarityThreshold 陷阱

Spring AI 2.1.1 `PgVectorStore` 为每种距离类型准备了 SQL 模板。`COSINE_DISTANCE` 的模板如下。

```sql
-- PgVectorStore.PgDistanceType.COSINE_DISTANCE 模板（2.1.1 源码）
SELECT *, embedding <=> ? AS distance
FROM public.vector_store
WHERE embedding <=> ? < ?          -- ? = 1 - similarityThreshold（严格 <）
  AND metadata::jsonb @@ '…'::jsonpath   -- 仅当有过滤表达式时
ORDER BY distance
LIMIT ?;
```

代码里用 `double distance = 1 - request.getSimilarityThreshold();` 绑定，所以 `similarityThreshold(0.8)` 变成 `WHERE embedding <=> ? < 0.2`。这里有三点要注意。

1. **这与 pgvector 1.0 的距离过滤退化是同一种形状。** 默认 `similarityThreshold` 是 `0.0`（accept all），此时 `distance < 1.0`，正常嵌入大多能通过（余弦相似度小于等于 0 的反方向向量会被排除），迭代扫描不会跑太久。但阈值设到 0.7～0.9 这样高、通过的行很少时，pgvector 1.0 的 HNSW 迭代扫描会走到 `hnsw.max_scan_tuples`（20,000），延迟飙升。**升级后 Spring AI 检索突然变慢，首先怀疑这个组合。**
2. **`1 - threshold` 的换算不区分距离类型。** 对余弦距离和归一化向量的 `NEGATIVE_INNER_PRODUCT`（`(1 + (embedding <#> ?)) < ?`）它像相似度阈值，但 `EUCLIDEAN_DISTANCE` 下是 `embedding <-> ? < 1 - threshold`，直接与 L2 距离比较。把 `0.8` 这类余弦基准值照搬到欧氏距离，含义就变了。
3. **严格的 `<`**——刚好落在边界的文档会被排除。

解决办法很简单：**仓库里设 `similarityThreshold(0.0)`，在应用里用 `Document.getScore()` 过滤。**

```java
@Autowired VectorStore vectorStore;

List<Document> hits = vectorStore.similaritySearch(
    SearchRequest.builder()
        .query(question)
        .topK(20)
        .similarityThreshold(0.0)     // 实质上消除 WHERE 距离过滤
        .filterExpression("tenant_id == 42 && doc_type == 'manual'")
        .build());

List<Document> filtered = hits.stream()
    .filter(d -> d.getScore() != null && d.getScore() >= 0.30)
    .limit(10)
    .toList();
```

Spring AI 2.1 中 `Document.getScore()` 始终有值，返回 `1.0 - distance`。2.1 起 `distance` 成为保留元数据键：文档本身已有 `distance` 元数据时，不再覆盖，而是打一条 `WARN`。如果你的数据已经在用 `distance` 字段，改名或改用 `getScore()` 读取。

非要在 SQL 里按阈值过滤，可以按库设置 `hnsw.iterative_scan = off`（3.3），但过滤很强的普通 HNSW 查询可能返回不足。默认用“阈值 0.0 + 应用层过滤”，再用 `EXPLAIN (ANALYZE, BUFFERS)` 验证更安全。

### 5.4 过滤、upsert 与用查询嵌入直接检索

**元数据过滤**——文本表达式（`"author in ['john', 'jill'] && article_type == 'blog'"`）或 `FilterExpressionBuilder` DSL 会变成 `metadata::jsonb @@ '…'::jsonpath` 谓词。值中的单引号会被转义，JSONPath 成员名会加双引号。如果某个键经常过滤，加上 5.2 的 GIN 索引。

**用 `upsert` 写入预计算嵌入**——2.1 起有 `VectorStore.upsert(List<EmbeddedDocument>)`。它写入其他管道算好的向量而不重新嵌入，相同 id 再写会替换行。`PgVectorStore` 的 id 列默认是 `UUID`，要稳定 id 就从键派生 UUID（或设 `id-type: TEXT`）。

```java
UUID id = UUID.nameUUIDFromBytes(("manual:" + key).getBytes(StandardCharsets.UTF_8));
Document doc = new Document(id.toString(), text, Map.of("tenant_id", 42, "doc_type", "manual"));

vectorStore.upsert(List.of(new EmbeddedDocument(doc, precomputedEmbedding)));
```

**用查询嵌入直接检索**——2.1 的 `similaritySearch(float[] queryEmbedding, SearchRequest request)` 不嵌入查询文本，直接用调用方传入的向量检索。混合检索中查询嵌入只算一次，向量分支和 SQL 向量分支共用，省掉一次嵌入调用。`request` 的 `query` 文本会被忽略，只使用 `topK`、`similarityThreshold` 和过滤。必须与存储时用同一模型、同一设置；宽度相同但来自其他空间的向量不会报错，却会给出看似合理而错误的结果。

```java
float[] queryVector = embeddingModel.embed(question);   // 只计算一次

List<Document> hits = vectorStore.similaritySearch(
    queryVector,
    SearchRequest.builder()
        .topK(100)
        .similarityThreshold(0.0)
        .filterExpression("tenant_id == 42")
        .build());
```

### 5.5 用 Spring AI 做混合检索

`PgVectorStore` 没有内建 BM25 或 RRF，所以混合检索有两种做法。

- **一条 SQL 完成融合（推荐）**——在 `vector_store` 表上加 BM25 索引，用 `JdbcClient` 执行 4.4 的 RRF SQL。向量分支照样走 HNSW 索引，过滤谓词和 `id` 关联与 Spring AI 的表一致。
- **在 Java 里融合**——向量分支用 `vectorStore.similaritySearch(queryVector, request)`，词法分支用 `JdbcClient` 分别取，再在应用里算 `SUM(weight / (60 + rank))`。每个分支的指标、缓存、重排更容易单独处理。

一条 SQL 的示例：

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

两点注意。① Spring AI 默认表的租户在 `metadata` JSON 里，`(metadata::jsonb ->> 'tenant_id')::bigint` 这样的过滤会附在 HNSW 扫描之后。如果租户多、过滤强，**在自有 schema 里放 `tenant_id bigint` 列**并配 B-Tree 索引或列表分区更好。② `to_bm25query(:question, 'vector_store_content_bm25')` 依赖 pg_textsearch 1.6/1.7 的 prepared statement 支持。某些版本下分数会被计算两次，像 Zeybek 的 1.5.1 测量那样延迟增大，所以用 `EXPLAIN (ANALYZE)` 确认。同一测量中直接调用 `bm25_get_current_score()` 从 15.5 ms 降到 0.3 ms，但这不是文档化名称，每次升级后要确认它仍存在。

## 6. 运维、监控、故障应对与检查清单

### 6.1 指标与监控

- **延迟**——分别看向量分支、词法分支与整体融合的 p50/p95。用 `pg_stat_statements`（调用数、`mean_exec_time`、`rows`）抓热点查询，用 `EXPLAIN (ANALYZE, BUFFERS, SETTINGS)` 看计划。PostgreSQL 19 用 `EXPLAIN (ANALYZE, IO)` 和 `auto_explain.log_io` 看 AIO 预取。
- **召回率**——从真实日志抽 50～100 条样本查询，定期比较近似检索与精确检索（`SET LOCAL enable_indexscan = off`）的前 10 重叠。每次调整 `ef_search`、`iterative_scan`、`max_scan_tuples` 或量化重排候选数都要重测。
- **品质**——用带标签查询测 nDCG@10、recall@10。混合检索的标准是**胜过纯向量**；关键词半边弱就降权或换成 BM25。
- **索引状态**——`pg_relation_size`、`pg_stat_user_indexes.idx_scan`、`pg_stat_progress_create_index`。HNSW vacuum 进度用 `SET client_min_messages = DEBUG; VACUUM table_name;`。vacuum 慢时先 `REINDEX INDEX CONCURRENTLY` 再 `VACUUM`。
- **I/O**——`SHOW effective_io_concurrency;`（PG 18+ 默认 16）、`maintenance_io_concurrency`（16）、`io_method`（默认 `worker`）。PostgreSQL 19 用 `io_min_workers`、`io_max_workers`、`io_worker_idle_timeout`、`io_worker_launch_interval` 自动调节 worker。
- **BM25**——`pg_textsearch` 对受 1.6.0 之前并行构建与中断 VACUUM 缺陷影响的索引需要 `REINDEX`；1.7.0 是新索引格式，副本先升。`pg_search` 0.28 的向量索引变化较大，升级后在 `EXPLAIN` 里确认 `TopKScanExecState`（下推）仍在。

### 6.2 按症状排查

| 症状 | 原因 | 处理 |
|---|---|---|
| HNSW 结果少于 `LIMIT` | 过滤后候选不足、0.8.x 迭代扫描 `off`、`max_scan_tuples` 或内存上限 | 检查 `hnsw.iterative_scan`，调高 `hnsw.max_scan_tuples`、`hnsw.scan_mem_multiplier`，给过滤列加 B-Tree |
| 升到 1.0 后只有阈值查询变慢 | 距离过滤 + HNSW 迭代扫描默认 `strict_order` | 把距离过滤移到 MATERIALIZED CTE 外层；改不动就按库设 `off` |
| 没用上索引 | `ORDER BY` 不是距离运算符升序、没有 `LIMIT`、小表选了 seqscan | 修 SQL 形状、检查统计信息，小表用精确检索也正常 |
| NULL、零向量行不出现 | `NULL` 向量和余弦零向量不进索引 | `embedding NOT NULL`，导入时排除空分块 |
| `access method "bm25" already exists` | `pg_search`、`pg_textsearch` 装进同一数据库 | 一个库只装一个，或分库 |
| `CREATE EXTENSION` 要求 `shared_preload_libraries` | 两个扩展都必须 preload | 写入 `postgresql.conf` 后重启 |
| BM25 分支混入 0 分行 | 未命中的行也以 0 分返回 | 外层查询 `WHERE score < 0` |
| HNSW vacuum 中或副本上报错 | 1.0.1（未发布）修复的 HNSW vacuum 期间副本索引扫描错误 | 打补丁前 `REINDEX INDEX CONCURRENTLY` 后 `VACUUM` |
| Spring AI 检索突然变慢 | `similarityThreshold` 变成 `WHERE distance < ?` + pgvector 1.0 | `similarityThreshold(0.0)` + `Document.getScore()` 过滤 |
| 混合检索不如纯向量 | 关键词半边弱（`ts_rank`）或权重不当 | 换成 BM25，调权重与 `k`，用自己的评估集验证 |

### 6.3 生产检查清单 12 项

1. 是否用 `SELECT extversion FROM pg_extension WHERE extname = 'vector';` 确认了 pgvector 1.0.x（含补丁）与 PostgreSQL 15+？
2. 升级前是否找出所有距离过滤查询（`embedding <运算符> … < 值 ORDER BY … LIMIT`）并改写成 MATERIALIZED CTE，改不了的库是否用 `ALTER DATABASE … SET hnsw.iterative_scan = off` 临时处理？
3. 索引类型（HNSW、IVFFlat、NONE）与 opclass 是否匹配距离运算符和 Spring AI `distance-type`？
4. 是否在维度上限内（`vector` 2,000、`halfvec` 4,000、`bit` 64,000、`sparsevec` 非零 1,000），超限时是否用了 `halfvec`、二值量化或 subvector？
5. 过滤列是否有 B-Tree（或部分索引、分区），`vector_store.metadata` 是否有 `(metadata::jsonb)` GIN 索引？
6. 多租户是否用分区或分表隔离而不是共享索引？
7. 是否计划了 `CREATE INDEX CONCURRENTLY`、足够的 `maintenance_work_mem` 和 `max_parallel_maintenance_workers`，并查看 `pg_stat_progress_create_index`？
8. 每个数据库是否只有一个 BM25 扩展，`shared_preload_libraries`、重启、许可证（AGPL-3.0 对 PostgreSQL）、韩语分词器是否确认？
9. BM25 索引是否在初始导入后创建，大批量导入后跑了统计与 vacuum，并用 `score < 0` 排除了 0 分行？
10. RRF 是否有 `k=60`、分支 `LIMIT` 100～200、相同资格过滤、`id` 辅助排序、权重，并在带标签查询上测过？
11. Spring AI 是否使用 `initialize-schema: false` + 迁移、`schema-validation: true`、`similarityThreshold(0.0)` + `Document.getScore()` 过滤，并检查了 `distance` 元数据键冲突？
12. 是否定期查看 p50/p95 延迟、`Rows Removed by Filter`、`EXPLAIN (SETTINGS)` 与 PG 19 `EXPLAIN (ANALYZE, IO)`、近似与精确召回、索引大小与 vacuum 进度？

### 6.4 相关文章

- [RAG 生产流水线实战设计：分块、RRF 合并、pgvector 1.0 与 Spring AI 2.1](/zh/posts/rag-production-pipeline-design/)
- [PostgreSQL索引实战设计：从B-Tree、覆盖、部分、GIN、BRIN到EXPLAIN与HOT权衡](/zh/posts/postgresql-index-design/)
- [Elasticsearch实战设计：Nori分词、search_after+PIT、零停机Reindex与混合查询RRF](/zh/posts/elasticsearch-production-design/)
- [PostgreSQL VACUUM与Autovacuum实战：Bloat、Wraparound与PG17-19解析](/zh/posts/postgresql-vacuum-autovacuum-tuning/)
- [PostgreSQL 19 — 从 REPACK 到 pg_plan_advice，生产环境真正用得上的变化](/zh/posts/postgresql-19/)
- [Spring AI 2.1 实战指南 — ChatClient·结构化输出·工具调用·会话记忆](/zh/posts/spring-ai-guide/)

---

pgvector 1.0 降低了混合检索的门槛，却也带来了**默认值改变**的陷阱。把距离过滤移到 MATERIALIZED CTE 外层，关键词半边别用 `ts_rank` 而用 BM25 索引，记住 Spring AI 的 `similarityThreshold` 会下推成 SQL 距离过滤——这样能避开一半的坑。另一半是用自己的查询去测：把 nDCG@10 和召回率留成数字，下一次升级时就能立刻回答什么变好了、什么退步了。
