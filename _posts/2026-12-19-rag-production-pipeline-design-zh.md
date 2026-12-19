---
layout: post
title: "RAG 生产流水线实战设计：分块、RRF 合并、pgvector 1.0 与 Spring AI 2.1"
summary: "RAG 生产流水线实战设计：结构化分块与上下文字段、pgvector 1.0 混合检索与 RRF、交叉编码器重排序、Spring AI 2.1 顾问顺序与评估体系。"
image: /img/og/rag-production-pipeline-design-zh.png
image_alt: "RAG 生产流水线实战设计：分块、RRF 合并、pgvector 1.0 与 Spring AI 2.1"
category: 开发
lang: zh
ref: rag-production-pipeline-design
permalink: /zh/posts/rag-production-pipeline-design/
---

<dl class="facts">
  <div><dt>pgvector</dt><dd>1.0.0</dd></div>
  <div><dt>Spring AI</dt><dd>2.1.1</dd></div>
  <div><dt>RRF</dt><dd>k=60</dd></div>
  <div><dt>分块</dt><dd>200~500t</dd></div>
</dl>

## 决定 RAG 质量的是检索，而不是回答提示词

RAG（Retrieval-Augmented Generation）演示做起来很快。把文档切开、做嵌入、放进向量库、把相似的片段贴进提示词，就完成了。可一旦上了生产，问题就变了样：表格的一行被单独切走导致数字出错，要精确搜索内部代号 `TS-999`，语义检索却捞回一篇无关文档，别的客户的文档也混进了上下文。换掉生成回答的 LLM 也解决不了这些问题。检索阶段拿错了文档，生成阶段只能用听起来合理的谎话去掩盖。

截至 2026 年 12 月，支撑这条流水线的两个部件都发了新版本：向量检索扩展 **pgvector 1.0.0**（2026-12-08）和 **Spring AI 2.1.1**（2026-12-17，2.1.0 发布于 2026-11-20）。pgvector 1.0 默认开启 HNSW 的迭代索引扫描，把 IVFFlat 的默认 `probes` 改为 `sqrt(lists)`，改动了检索的默认行为。Spring AI 2.1 同时提供 `QuestionAnswerAdvisor` 与模块化的 `RetrievalAugmentationAdvisor`，并把顾问顺序与工具调用循环如何相互影响写进了文档。

本文不是版本介绍，而是讲生产环境 RAG 流水线上马上要动手处理的五件事。

1. 分块与上下文字段 —— 检索质量的一半在这里决定
2. pgvector 1.0 —— 在一个 PostgreSQL 里做混合检索，以及 1.0 升级的坑
3. RRF 与交叉编码器重排序 —— 合并排名并重新排序
4. Spring AI 2.1 —— `QuestionAnswerAdvisor` 与 `RetrievalAugmentationAdvisor`、顾问顺序的坑
5. 评估与运维 —— 把检索评估和生成评估分开的金标数据集与检查清单

想先打底 Spring AI 的 `ChatClient`、工具调用与会话记忆，可以读 [Spring AI 2.1 实战指南](/zh/posts/spring-ai-guide/)。如果也在考虑独立搜索引擎，可以和 [Elasticsearch实战设计](/zh/posts/elasticsearch-production-design/) 里的混合 RRF 对比。

## 1. RAG 流水线的整体图景

### 1.1 知识量小时，整份塞进提示词更好

Anthropic 在 Contextual Retrieval 一文中首先指出：如果知识库小于 200,000 个 token（约 500 页），不用 RAG、把整个知识库放进提示词反而更好。开启提示词缓存后，重复调用的成本会大幅下降。但超过这个量就得检索，而检索需要三个阶段：切分并嵌入文档、排序、组装提示词。

做 RAG 时最常见的错误，是从三个阶段里最显眼的最后一步（拼提示词、调模型）开始动手。生产环境里的错答，大多始于前两步：**怎么切的**（索引构建）和**捞回了什么**（检索）。

### 1.2 索引、检索、生成三个阶段

```mermaid
flowchart TD
  D["源文档 (Markdown、PDF、HTML)"] --> C["结构化分块 (200~500 token、10~15% 重叠)"]
  C --> H["前置上下文字段 (文档标题、章节路径)"]
  H --> E["调用嵌入模型"]
  H --> T["全文检索索引 (GIN tsvector)"]
  E --> V["pgvector HNSW (halfvec)"]
  Q["用户提问"] --> R["查询改写 (可选)"]
  R --> VS["向量检索 top 50"]
  R --> KS["关键词检索 top 50"]
  V --> VS
  T --> KS
  VS --> F["RRF 融合 (k = 60)"]
  KS --> F
  F --> RR["交叉编码器重排序"]
  RR --> CTX["前 5~10 个上下文"]
  CTX --> LLM["LLM 回答 + 来源引用"]
```

- **索引（离线）** —— 按文档结构切分，附上上下文字段和元数据（租户、权限、版本），同时建立嵌入索引和全文检索索引。这一步要能重复执行，文档变更时要能按版本整体替换。
- **检索（在线）** —— 把问题整理成查询，并行跑向量检索和关键词检索拿到两份排名列表，用 RRF 合并，再用重排序模型重排，只留下前几条。
- **生成** —— 把剩下的上下文和问题放进提示词，要求带来源作答。上下文为空时要留一条“未找到”的路径，避免模型不懂装懂。

### 1.3 每个阶段的失败方式都不同

| 阶段 | 做什么 | 典型失败 | 主要看的指标 |
|---|---|---|---|
| 分块 | 把文档切成检索单元 | 上下文断裂、表格和代码被切碎 | 检索失败率、金标集 recall |
| 嵌入与索引 | 建立向量与全文索引 | 超过维度上限、漏了重建索引 | 索引大小、`idx_scan` |
| 检索 | 召回 30~100 个候选 | 漏了权限过滤、过滤后 0 条 | `Recall@k`、`Context precision` |
| 融合与重排 | 合并排名并重新排序 | 一侧分数压过另一侧、超出延迟预算 | `MRR`、`nDCG@k`、p95 延迟 |
| 生成 | 依据上下文写回答 | 编造上下文之外的内容、漏掉引用 | `Faithfulness`、`Answer relevance` |

这张表之所以重要，是因为**每种失败模式的药方不同**。检索都没找到的问题，改提示词没有用；检索找到了但顺序不对，就该动重排序模型或分块方式。

## 2. 分块 —— 检索质量的一半取决于怎么切

### 2.1 固定长度分块为什么会坏

最常见的实现是“每 1,000 个字符切一刀，重叠 200 个字符”。又快又简单，但会丢掉三样东西。

- **上下文** —— 只剩一句“这家公司营收环比增长 3%”，不知道是哪家公司、哪个季度的。嵌入和问题都找不到这个片段。
- **结构** —— 标题和表头行、代码块的第一行被切到别的片段里，表里的数字就没有列名，代码片段也跑不起来。
- **边界** —— 在句子中间切开的片段，拿来引用也当不了依据。

按字符数切更糟。韩文、日文、中文同样的意思用的字符比拉丁字母少，代码和表格的 token 密度又不一样。要按 **token** 来量，尽量在**结构边界**上切。

### 2.2 结构化分块的规则

不管源格式是 Markdown、HTML 还是 PDF，切分单位都从文档结构里取。

1. **章节边界优先** —— 先用 H1/H2/H3 标题、HTML 的 `<section>`、`<article>` 当边界。一节比目标大小小就整节保留，大了再往下拆。
2. **表格和代码块保持完整** —— 表格和表头行放在同一个片段里，围栏代码块整体作为一个片段。即使超过目标大小也例外处理。长代码在函数、类边界上拆。
3. **大小** —— 以 200~500 个 token 作为实战起点。太小上下文断裂，太大一个片段混了多个主题、嵌入变模糊。
4. **重叠 10~15%** —— 只在句子边界与相邻片段重叠。句子中间的重叠是噪声。
5. **前置上下文字段** —— 在嵌入和建全文索引**之前**，把文档标题和章节路径加到前面，例如 `[计费指南 > 发票 > 退款] ...`。把嵌入用文本和展示给用户的正文分开，检索靠字段更准，引用又保持干净。

| 策略 | 切分位置 | 大小 | 优点 | 缺点 |
|---|---|---|---|---|
| 固定长度 | 字符数 | 固定 | 实现最简单 | 丢失上下文、结构、边界 |
| 递归切分 | 段落 → 句子 → 词 | 上限 | 实现省事、保留边界 | 不懂表格、代码、标题结构 |
| 结构化 | 标题、章节、表格、代码 | 200~500t | 保留上下文、可引用 | 需要解析器和分格式规则 |
| 上下文（LLM） | 结构化 + LLM 摘要 | +50~100t | 检索准确率最高 | 索引成本与延迟、可复现性 |

### 2.3 Contextual Retrieval —— 数字与边界

Anthropic 在 2024-09-19 的文章中提出 **Contextual Retrieval**：对每个片段参考整篇文档生成一段简短上下文（通常 50~100 个 token）前置到片段前。同一篇文章在多个领域比较前 20 个片段的检索失败率（1 − recall@20），结果如下。

- 带上下文的嵌入（Contextual Embeddings）：5.7% → 3.7%（失败率降低 35%）
- 嵌入与 BM25 都带上下文（Contextual Retrieval）：5.7% → 2.9%（降低 49%）
- 再叠加 Cohere 重排序模型：5.7% → 1.9%（降低 67%）

这组数字来自**单一厂商在自家领域（代码库、小说、论文等）上，用 Gemini Text 004 嵌入、按前 20 条检索测得的实验值**。不要当成基准承诺，而要看成方向上的证据：“加了上下文会变好，混合检索加重排序会叠加生效”。成本也要算进去。Anthropic 写到，使用提示词缓存、按 800 token 片段和 8k token 文档计，生成带上下文的片段约每百万文档 token 1.02 美元。索引成本吃紧时，先用**静态上下文字段**（标题、章节路径、更新日期）起步，再在文档量承受得起的范围内扩展到 LLM 生成上下文，是比较现实的路子。

### 2.4 元数据与权限 —— 过滤在排序之前

不该进入上下文的文档混进来，比检索质量下降更严重。权限过滤（ACL）必须在**排序之前**、`WHERE` 条件里完成。先取 top k 再检查权限，k 会变少，最坏情况下一条都剩不下。按租户和权限隔离的策略，从 RLS 到分区，详见 [多租户实战设计](/zh/posts/multitenancy-architecture-design/)。

```json
{
  "chunk_id": "billing-guide#3.2#4",
  "doc_id": "billing-guide",
  "doc_version": "2026-12-01",
  "section_path": "Billing > Invoices > Refunds",
  "lang": "zh",
  "tenant_id": "acme",
  "acl_groups": ["support", "billing"],
  "content_sha256": "9f2c...",
  "text": "付款日起 14 天内可以申请退款……"
}
```

- `tenant_id` 和 `acl_groups` 同时用于向量检索和全文检索的过滤。
- `doc_version` 与 `content_sha256` 用于重建索引时只替换发生变化的片段。
- `section_path` 既是引用标注的材料，也是上下文字段的材料。

## 3. pgvector 1.0 —— 在一个 PostgreSQL 里做混合检索

### 3.1 1.0.0 改了哪些默认值

pgvector **1.0.0** 于 2026-12-08 发布。如果你想把文档、向量、权限元数据和全文索引放在同一个 PostgreSQL 里，现在正是评估升级的时候。升级说明和变更日志里会影响生产的有以下几项。

- **HNSW 迭代索引扫描（iterative index scans）默认开启** —— 0.8.x 默认 `off`，1.0 默认是 `strict_order`。`WHERE` 过滤后结果不够时，索引会继续扫描来填满 `LIMIT`。
- **IVFFlat 默认 `probes` 改为 `sqrt(lists)`** —— `ivfflat.probes` 默认值变成 `-1`，表示“使用 `sqrt(lists)`”。召回率比 0.8.x 默认的 1 更高，但更慢。
- **索引支持异步 I/O** —— 文档建议按硬件正确设置 `effective_io_concurrency`。
- **新增索引 vacuum 进度、`EXPLAIN (SETTINGS)` 输出 GUC 参数、`sparsevec` 的 `vector_dims`**。
- **停止支持 PostgreSQL 13、14** —— 1.0 起只支持 PostgreSQL 15 及以上。

### 3.2 升级前必看 —— 距离过滤的坑

1.0 的 HNSW 迭代扫描默认开启后，**把距离过滤直接写在 `WHERE` 里**的查询可能变慢。原因是 Postgres 执行器目前的行为，pgvector 升级说明明确点名了下面这种写法。

```sql
-- 1.0 上可能变慢的写法
SELECT id FROM items
WHERE embedding <-> '[1,2,3]' < 5
ORDER BY embedding <-> '[1,2,3]'
LIMIT 5;
```

解决办法二选一。能改查询的话，用**物化 CTE（materialized CTE）**在里层取最近的 k 个，外层再套距离过滤。改不了查询的话，关掉数据库的默认值。

```sql
-- 1. 里层取 k 个、外层过滤 —— 推荐
WITH nearest_items AS MATERIALIZED (
  SELECT id, embedding <-> '[1,2,3]' AS distance
  FROM items
  ORDER BY distance
  LIMIT 5
)
SELECT id FROM nearest_items
WHERE distance < 5
ORDER BY distance;

-- 2. 改不了查询时 —— 只把这个数据库恢复成旧默认值
ALTER DATABASE appdb SET hnsw.iterative_scan = off;
```

`ALTER DATABASE ... SET` 从**新会话**开始生效。连接池还活着就要回收连接池；而且扩展库加载之前，`pg_settings` 里看不到 `hnsw.*` 条目，所以确认前先用 `SELECT '[1,2,3]'::vector;` 这类语句加载一次。

```sql
SELECT '[1,2,3]'::vector;  -- 加载扩展库后再查询
SELECT name, setting, boot_val
FROM pg_settings
WHERE name IN ('hnsw.iterative_scan', 'ivfflat.probes');
```

### 3.3 类型与维度上限

| 类型 | 可建索引维度 | 存储大小 | 主要用途 |
|---|---|---|---|
| `vector` | 2,000 | 4×维度 + 8 字节 | 默认。直接存嵌入 |
| `halfvec` | 4,000 | 2×维度 + 8 字节 | 超过 2,000 维的模型、节省 HNSW 内存 |
| `bit` | 64,000 | 维度/8 + 8 字节 | 二值量化（`binary_quantize`）后重排 |
| `sparsevec` | 1,000 non-zero | 8×non-zero + 16 字节 | 稀疏关键词向量（Splade 等） |

四种类型存储本身都能到 16,000 维，但**索引**有上面的上限。超过 2,000 维的模型（比如 3,072 维）可以用 `halfvec` 建索引、降维或者用 subvector 索引。还要记住 `NULL` 向量以及余弦距离的零向量不会进入索引。

HNSW 选项默认值如下。

| 选项 | 默认值 | 含义 |
|---|---|---|
| `m` | 16 | 每层最大连接数 |
| `ef_construction` | 64 | 建图时候选列表大小 |
| `hnsw.ef_search` | 40 | 查询时候选列表大小（用 `SET LOCAL` 按查询调整） |
| `hnsw.max_scan_tuples` | 20,000 | 迭代扫描的访问上限（近似值） |
| `hnsw.scan_mem_multiplier` | 1 | 可以用到 `work_mem` 的几倍 |
| `ivfflat.lists` | 100 | IVFFlat 列表数（建索引时） |
| `ivfflat.probes` | -1 | `-1` = `sqrt(lists)` |

### 3.4 halfvec、二值量化与索引 DDL

用 1,536 维以上的模型时，`vector` 的 HNSW 索引很吃内存。文档给出了用 `halfvec` 只把索引建成半精度，或者用二值量化压缩 32 倍后再按原始向量重排的做法。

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

-- 向量：halfvec HNSW。halfvec_l2_ops / halfvec_ip_ops / halfvec_cosine_ops
CREATE INDEX CONCURRENTLY chunks_embedding_hnsw
  ON chunks USING hnsw (embedding halfvec_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- 全文检索：GIN
CREATE INDEX CONCURRENTLY chunks_tsv_gin ON chunks USING gin (tsv);

-- 过滤列：租户用 B-Tree、权限数组用 GIN 先缩窄
CREATE INDEX CONCURRENTLY chunks_tenant_btree ON chunks (tenant_id);
CREATE INDEX CONCURRENTLY chunks_acl_gin ON chunks USING gin (acl_groups);

-- 二值量化索引（表达式索引）—— Hamming 距离后按原始向量重排
CREATE INDEX CONCURRENTLY chunks_embedding_bq
  ON chunks USING hnsw ((binary_quantize(embedding)::bit(1536)) bit_hamming_ops);
```

用二值量化时，多取一些候选再按原始向量重排。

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

还有一点要注意。`tsv` 用 `'simple'` 配置没有词干和分词，对带韩语助词、复合词的查询偏弱。想在 PostgreSQL 内部解决，可以看看 `pg_bigm`、三元组（`pg_trgm`）等扩展；如果形态品质很重要，也可以像 [Elasticsearch实战设计](/zh/posts/elasticsearch-production-design/) 里的 Nori 那样，把文本索引拆到有专用分析器的引擎里。索引类型与 `EXPLAIN (ANALYZE, BUFFERS)` 的读法整理在 [PostgreSQL索引实战设计](/zh/posts/postgresql-index-design/)。

### 3.5 在 PostgreSQL 里做 RRF 混合检索

在一条 SQL 里分别取向量检索前 50 条和全文检索前 50 条，再用 RRF（`1 / (60 + rank)`）合并。租户和权限过滤要写进**两路检索各自的 `WHERE`**。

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

这条查询返回的 30 条就是交给重排序模型的候选。光靠向量检索，top 30 里同一个文档也可能有多条片段，所以合并后按 `doc_id` 去重，或只保留每个片段的最佳排名，能省下重排序的预算。一定要用 `EXPLAIN (ANALYZE, BUFFERS)` 确认两个 CTE 分别走了 HNSW 和 GIN 索引。哪一路掉成了 `Seq Scan`，那就不是混合检索，而是全表扫描了。

## 4. RRF 与重排序 —— 合并排名，再重新排序

### 4.1 RRF 合并的是排名，不是分数

**Reciprocal Rank Fusion（RRF）** 是 Cormack、Clarke、Büttcher 在 SIGIR 2009 提出的排名融合方法。文档 d 的分数，是它在各结果列表中的排名换成 `1 / (k + rank)` 后加总。

```text
RRF(d) = Σ_i  1 / (k + rank_i(d))        (rank 从 1 开始，k = 60)
```

- **不需要做分数尺度归一化** —— BM25 分数随查询和文档起伏，余弦相似度挤在 0~1 附近。直接把两者相加，一边会吞掉另一边。
- **k 越大，靠后排名的影响越大** —— 60 是论文用的值，Elasticsearch 的 `rrf` retriever 的 `rank_constant` 默认也是 60。
- **RRF 分数不是绝对值** —— 不能像 `min_score` 那样拿阈值去切。有意义的只有排名。

Elasticsearch 的 `rrf` retriever 与本文 SQL CTE 的对比：

| 项目 | Elasticsearch `rrf` retriever | PostgreSQL + pgvector SQL CTE |
|---|---|---|
| 分数公式 | `1 / (rank_constant + rank)`，默认 60 | `SUM(1.0 / (60 + rank))` |
| 候选范围 | `rank_window_size`（默认 = `size`） | 各 CTE 的 `LIMIT` |
| 子检索 | `standard`、`knn` 等至少 2 个 | 任意 SQL（向量、FTS、`ILIKE`） |
| 过滤与权限 | 检索请求内的过滤 | 每个 CTE 的 `WHERE` |
| 分页 | `from` + 固定 `rank_window_size` | 外层 `ORDER BY ... LIMIT/OFFSET` 或游标 |
| 优势 | 分析器、横向扩展 | 同一存储的 ACID、关联、RLS |

Elasticsearch 侧的行为与限制（不支持 `sort`、`scroll`，为什么不要从外层传 PIT）见 [Elasticsearch实战设计](/zh/posts/elasticsearch-production-design/) 第 5 节。

### 4.2 交叉编码器重排序 —— 从 30~100 条压到 5~10 条

到 RRF 这一步的 30 条，是词汇检索和语义检索各自看到的相关性混在一起的候选。**交叉编码器（cross-encoder）** 重排序模型把查询和片段**一起**编码，直接给两者的相关度打分。它和把查询、文档分别编码再算余弦的 bi-encoder 嵌入不同，能看到 token 级的交互，所以更准；但每个候选都要跑一遍模型，慢且贵。因此分两步用。

1. 用 bi-encoder（向量）和 BM25（关键词）召回 30~100 个候选。
2. 交叉编码器给每个候选打 `(查询, 片段)` 分并重排，只把**前 5~10 条**交给 LLM。
3. 最高分**低于最低阈值就把上下文清空**，让 LLM 不懂装懂地给出“未找到”。

```mermaid
sequenceDiagram
  participant U as 用户
  participant A as RAG Advisor
  participant R as 查询改写器
  participant S as 混合检索 (pgvector + GIN)
  participant X as 交叉编码器重排序器
  participant L as LLM
  U->>A: 提问
  A->>R: 把追问改写成独立查询
  R-->>A: 规范化后的查询
  A->>S: 向量 top 50 + 关键词 top 50
  S-->>A: 两份排名列表
  A->>A: RRF 融合 k=60
  A->>X: 前 30 个候选与查询
  X-->>A: 重新打分的前 5~10 条
  A->>L: 上下文、问题、引用来源指令
  L-->>U: 回答与引用
```

重排序是在 p95 延迟和准确率之间做权衡。把候选数在 30、50、100 之间调，同时测 p95 延迟和 `nDCG@k`；重排序超时时要有一个跳过重排、退回 RRF 顺序的降级路径。超时预算的设计直接套用 [超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/) 里的分层预算。Anthropic 的实验里重排序模型也是用来把 top-150 候选压到 top-20，文中还说重排的候选越多，准确率和延迟一起上升。

| 方式 | 归一化 | 调参 | 延迟 | 适用场景 |
|---|---|---|---|---|
| 加权分数和 | 需要（对齐尺度） | 权重与归一化方式 | 低 | 只有一种分数且分布稳定 |
| RRF | 不需要 | `k`（通常固定 60） | 低 | 两种以上异构检索器、没余力调参 |
| 交叉编码器重排 | 分数本身就是相关度 | 候选数、阈值 | 中到高 | 准确率重要、候选在 100 条以内 |

## 5. Spring AI 2.1 —— QuestionAnswerAdvisor 与 RetrievalAugmentationAdvisor

### 5.1 两条路：简单顾问与模块化顾问

Spring AI **2.1.1** 于 2026-12-17 发布（2.1.0 是 2026-11-20，2.0.x 系列同一天发了 2.0.4）。接 RAG 有两条路。

| 项目 | `QuestionAnswerAdvisor` | `RetrievalAugmentationAdvisor` |
|---|---|---|
| 依赖 | `spring-ai-vector-store-advisor` | `spring-ai-rag` |
| 检索 | `VectorStore` 相似度检索一次 | `DocumentRetriever`（可组合多路检索器） |
| 查询变换 | 无 | `QueryTransformer`、`QueryExpander` |
| 后处理 | 无（不能重排、去重） | `DocumentPostProcessor`、`DocumentJoiner` |
| 空上下文处理 | 默认提示词 | `ContextualQueryAugmenter`（`allowEmptyContext` 默认 `false`） |
| 响应元数据 | `qa_retrieved_documents` | `rag_document_context` |
| 适用场景 | 原型、简单文档问答 | 混合检索、重排序、多租户过滤 |

两者都接受运行时的 `SearchRequest` `FILTER_EXPRESSION`，但键名不同 —— `QuestionAnswerAdvisor.FILTER_EXPRESSION` 是 `"qa_filter_expression"`，`VectorStoreDocumentRetriever.FILTER_EXPRESSION` 是 `"vector_store_filter_expression"`。`QuestionAnswerAdvisor` 的默认提示词模板用 `query` 和 `question_answer_context` 两个占位符，要换就用 `.promptTemplate()` 传入（2.1 已移除 `userTextAdvise()`）。

### 5.2 顾问顺序的坑 —— 工具调用循环里重复检索

两个 RAG 顾问的默认 order 都是 **0**。可 `ToolCallingAdvisor` 的 `DEFAULT_ORDER` 是 `Ordered.HIGHEST_PRECEDENCE + 300`，所以在默认值下，RAG 顾问位于工具调用循环的**里层**。模型每调用一次工具，循环就再走一遍顾问链，于是**每一轮都会重新跑向量检索，重新把上下文贴到用户消息上**。没有工具调用时只走一轮，顾问只跑一次；但用了工具的 RAG，检索次数、费用和延迟都会按轮数翻倍。

```mermaid
flowchart TD
  P["ChatClient.prompt()"] --> O["会话轮次顾问 (HIGHEST_PRECEDENCE + 200)"]
  O --> R["RAG 顾问 (order = ToolCallingAdvisor.DEFAULT_ORDER - 50)"]
  R --> T["ToolCallingAdvisor (HIGHEST_PRECEDENCE + 300)"]
  T --> M["SessionMemoryAdvisor (HIGHEST_PRECEDENCE + 1000)"]
  M --> C["调用 ChatModel"]
  C -.->|"有工具调用就循环"| T
```

每次请求只检索一次，就给一个低于 `ToolCallingAdvisor.DEFAULT_ORDER` 的 order。

```java
var retrievalAugmentationAdvisor = RetrievalAugmentationAdvisor.builder()
        .documentRetriever(vectorStoreDocumentRetriever)
        .order(ToolCallingAdvisor.DEFAULT_ORDER - 50)
        .build();
```

这样 RAG 顾问在工具循环外层只检索一次、增强用户消息，里层的工具调用和记忆顾问（`HIGHEST_PRECEDENCE + 1000`）看到的是增强后的消息。顾问顺序的一般规律（包括 `SessionTurnAdvisor`、`SessionMemoryAdvisor`）接着 [Spring AI 2.1 实战指南](/zh/posts/spring-ai-guide/) 的“Advisor：顺序即行为”一节。

### 5.3 模块化 RAG 的组成 —— 从查询改写再到上下文组装

`RetrievalAugmentationAdvisor` 按下面的顺序执行。

1. **`QueryTransformer`** —— 把带对话历史的追问（“那退款呢？”）改写成独立查询。`RewriteQueryTransformer` 通过 `ChatClient.Builder` 调模型。
2. **`QueryExpander`** —— 可选。`MultiQueryExpander` 把一个查询扩成多个并行检索。默认 `numberOfQueries` 为 3、`includeOriginal` 为 `true`。默认 `TaskExecutor` 是 core 4、max 16 线程的 `ThreadPoolTaskExecutor`，会传播调用线程的可观测上下文。
3. **`DocumentRetriever`** —— `VectorStoreDocumentRetriever` 检索 `VectorStore`。要用混合检索，就写一个封装 pgvector SQL 的自定义 `DocumentRetriever` 交给 `RetrievalAugmentationAdvisor`。
4. **`DocumentJoiner`** —— 默认是 `ConcatenationDocumentJoiner`，去重并按分数排序。
5. **`DocumentPostProcessor`** —— `BiFunction<Query, List<Document>, List<Document>>`。**这里是重排序、去重、压缩的扩展点。**
6. **`QueryAugmenter`** —— `ContextualQueryAugmenter` 把上下文和问题拼起来。`allowEmptyContext` 默认 `false`，上下文为空时会切换到让模型不要回答的模板。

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
                .toList();   // 为空时走 allowEmptyContext=false 的分支
    }
}
```

每次请求带上租户与权限过滤，从响应元数据里取出实际用到的上下文，用于引用和可观测性。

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

`rag_document_context` 是完成合并与后处理之后的列表，`QuestionAnswerAdvisor` 的 `qa_retrieved_documents` 则是向量库检索的原始结果。要像第 4 章的重排序器那样，用通过分数阈值的结果来做引用标注，就得看 `RetrievalAugmentationAdvisor` 这一侧的元数据。把这些元数据写进结构化日志和追踪属性的方法见 [OpenTelemetry分布式追踪实战](/zh/posts/opentelemetry-distributed-tracing-design/) 和 [结构化日志与指标实战设计](/zh/posts/structured-logging-and-metrics-design/)。

## 6. 评估与运维 —— 防止回归的金标数据集

### 6.1 把检索评估和生成评估分开

RAG 评估最常见的错误是只看“回答对不对”。这样答错时，分不清是检索的问题还是生成的问题。分两层来测。

| 层 | 指标 | 含义 | 偏低时的处理 |
|---|---|---|---|
| 检索 | `Recall@k` | 正确文档是否在前 k 里 | 改分块、嵌入、检索器 |
| 检索 | `Context precision` | 取回的上下文中相关的比例 | 过滤、阈值、重排 |
| 检索 | `MRR` | 首个正确答案的倒数排名均值 | 排名融合、重排序器 |
| 排序 | `nDCG@k` | 是否按相关度排好序 | RRF `k`、重排序器、候选数 |
| 生成 | `Faithfulness` | 回答里的论断是否有上下文依据 | 提示词、上下文大小、模型 |
| 生成 | `Answer relevance` | 回答是否切中问题 | 查询改写、提示词 |

### 6.2 100~300 题的金标数据集

准备 **100~300 个真实问题**，每个附上正确文档 ID 和期望回答的要点，做成金标数据集。问题从真实日志、客户咨询里取，并刻意混入 10~20% 没有正确文档的“无法回答的问题”。只有这样，才能验证 `allowEmptyContext=false` 的路径和重排序阈值是否正确地给出“未找到”。

```mermaid
flowchart TD
  A["金标集 100~300 题 (问题 + 正确文档 ID + 要点)"] --> B["运行流水线 (检索、融合、重排、生成)"]
  B --> C{"Recall@k 低于基准?"}
  C -->|"是"| D["检索失败：检查分块、嵌入、索引、过滤"]
  C -->|"否"| E{"nDCG@k 或 Context precision 偏低?"}
  E -->|"是"| F["排序失败：调 RRF k、重排序器、候选数"]
  E -->|"否"| G{"Faithfulness 偏低?"}
  G -->|"是"| H["生成失败：提示词、上下文大小、模型"]
  G -->|"否"| I["通过 —— 合并改动"]
```

### 6.3 每次改动都做回归验证

分块大小、上下文字段、嵌入模型、`hnsw.ef_search`、RRF `k`、重排序模型和阈值、顾问顺序、提示词 —— 改其中任何一项，都用同一套金标集重新取指标，与旧值比较。除了指标，还要记下 **p95 延迟和上下文 token 数**。准确率上去了但延迟翻倍，在生产里就是另一个决策了。在 Testcontainers 里起 pgvector 镜像、把索引 DDL 和 RRF 查询固化成集成测试的方法见 [Spring Boot测试实战策略](/zh/posts/spring-boot-testing-strategy/)。

### 6.4 pgvector 运维检查

- **对比近似检索和精确检索** —— 用 `BEGIN; SET LOCAL enable_indexscan = off;` 取精确检索结果，定期测量近似检索的 recall。
- **看执行计划** —— 用 `EXPLAIN (ANALYZE, BUFFERS)` 确认两个 CTE 分别走了 HNSW 和 GIN，`Rows Removed by Filter` 没有异常偏大。1.0 通过 `EXPLAIN (SETTINGS)` 显示 `hnsw.iterative_scan`、`hnsw.ef_search` 这类设置是否进了计划。
- **HNSW 的 vacuum 很慢** —— 文档推荐 `REINDEX INDEX CONCURRENTLY index_name; VACUUM table_name;` 的顺序。1.0 起可用 `SET client_min_messages = DEBUG; VACUUM table_name;` 查看 vacuum 进度。
- **索引大小与工作集** —— 用 `pg_relation_size` 看索引大小，用 `halfvec`、二值量化让它装进内存。建 HNSW 时给足 `maintenance_work_mem` 让图放得下，但别超过服务器内存。
- **清理过期片段** —— 文档版本变了就按 `doc_id` 删除再插入新版本。大批量删除或重建索引之后，把 vacuum 和 `REINDEX INDEX CONCURRENTLY` 排进计划。分区与保留周期接着 [PostgreSQL分区与数据保留实战设计](/zh/posts/postgresql-partitioning-retention-design/)。
- **异步任务与虚拟线程一起看** —— 并行调用重排序和嵌入接口时，结合 [Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/) 里的连接池与信号量背压一起考虑。

### 6.5 上线前检查清单

- [ ] 文档知识少于 200K token 时，先考虑过整份放进提示词的方案。
- [ ] 分块在**结构边界**（标题、表格、代码）上切，控制在 200~500 token、10~15% 重叠。
- [ ] 嵌入与全文索引都前置了**上下文字段**。
- [ ] 片段元数据有 `tenant_id`、`acl_groups`、`doc_version`，**权限过滤在排序之前的 `WHERE`** 里。
- [ ] 升级 pgvector 1.0 之前，把距离过滤查询改成了 `MATERIALIZED` CTE，或设置了 `hnsw.iterative_scan = off`。
- [ ] 知道 `ivfflat.probes` 默认值已变成 `sqrt(lists)`。
- [ ] 用 RRF（`k=60`）合并向量与全文检索，再用重排序器只留前 5~10 条。
- [ ] 重排序最低分以下就清空上下文，返回“未找到”。
- [ ] 和 `ToolCallingAdvisor` 一起用时，把 RAG 顾问 order 降到 `ToolCallingAdvisor.DEFAULT_ORDER - 50` 这样，只检索一次。
- [ ] 把响应元数据（`rag_document_context` 或 `qa_retrieved_documents`）写进引用和日志。
- [ ] 每次改动都用 100~300 题的金标集测 `Recall@k`、`nDCG@k`、`Faithfulness`。
- [ ] 把 p95 延迟和上下文 token 数与准确率一起记录。

RAG 运维里的事故大多不是从 LLM 开始的，而是从检索层开始的。按结构切文档并加上下文，在排序前过滤权限，用 RRF 合并向量与关键词，再用重排序器收窄，把顾问顺序改对，用金标集验证 —— 这七件事齐了，换模型就只是最后的微调。

相关阅读：[Spring AI 2.1 实战指南](/zh/posts/spring-ai-guide/)、[Elasticsearch实战设计](/zh/posts/elasticsearch-production-design/)、[PostgreSQL索引实战设计](/zh/posts/postgresql-index-design/)、[PostgreSQL分区与数据保留实战设计](/zh/posts/postgresql-partitioning-retention-design/)、[多租户实战设计](/zh/posts/multitenancy-architecture-design/)、[OpenTelemetry分布式追踪实战](/zh/posts/opentelemetry-distributed-tracing-design/)、[结构化日志与指标实战设计](/zh/posts/structured-logging-and-metrics-design/)、[Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/)、[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)、[Spring Boot测试实战策略](/zh/posts/spring-boot-testing-strategy/)。
