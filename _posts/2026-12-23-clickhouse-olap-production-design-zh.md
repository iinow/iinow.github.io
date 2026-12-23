---
layout: post
title: "ClickHouse 实战设计：MergeTree 排序键、ReplacingMergeTree 与 FINAL、物化视图与 PostgreSQL CDC"
summary: "以 ClickHouse 26.8 LTS 为基准，梳理 MergeTree 排序键与分区设计、ReplacingMergeTree 与 FINAL、增量和可刷新物化视图、async_insert 以及 PostgreSQL CDC 入仓实践。"
image: /img/og/clickhouse-olap-production-design-zh.png
image_alt: "ClickHouse 实战设计：MergeTree 排序键、ReplacingMergeTree 与 FINAL、物化视图与 PostgreSQL CDC"
category: 开发
lang: zh
ref: clickhouse-olap-production-design
permalink: /zh/posts/clickhouse-olap-production-design/
---

<dl class="facts">
  <div><dt>稳定版</dt><dd class="long">26.12.4</dd></div>
  <div><dt>LTS</dt><dd class="long">26.8.73</dd></div>
  <div><dt>粒度</dt><dd class="long">8,192 行</dd></div>
  <div><dt>精确读取</dt><dd class="long">FINAL</dd></div>
</dl>

ClickHouse 不是就地更新行的 OLTP 数据库，而是把按列排序堆积的**不可变分片（part）**在后台不断合并、边合并边读的 OLAP 数据库。在 PostgreSQL 里加个索引、执行 `UPDATE` 就结束了；在 ClickHouse 里，同样的需求要拆成四个设计决定：表引擎、排序键、分区键和写入路径。这些设计一旦出错，数据稍一增长就会出现 `Too many parts`，带 `FINAL` 的看板会扫全表，通过 CDC 复制过来的行在 `FINAL` 之后仍然出现两份。

截至 2026 年 12 月 22 日，最新稳定版是 `v26.12.4.14-stable`，长期支持版是 `v26.8.73.10-lts`。26.8 LTS 于 2026 年 8 月 27 日发布，是本文的基准。我们还会一起梳理 26.11 默认开启的基于成本的 JOIN 优化器、`INSERT ... RETURNING`、Vortex 文件格式，以及 26.8 中升级后会改变行为的项目，例如 `max_insert_threads = auto` 和原子化 `POPULATE`。

本文从六个方面说明上线前必须定下来的设计。

1. 与 OLTP 不同的 ClickHouse 结构——不可变分片与后台合并，以及 26.8 LTS、26.11、26.12 的变化
2. MergeTree 的 `ORDER BY`、`PRIMARY KEY`、`PARTITION BY` 设计原则
3. `ReplacingMergeTree`、`FINAL` 与软删除的实战设计
4. 物化视图——增量 MV 与 Refreshable MV，以及 `Summing`、`AggregatingMergeTree`
5. 写入策略——批量、`async_insert`、Kafka 与 PostgreSQL CDC
6. 运维排障——`Too many parts`、`EXPLAIN ESTIMATE`、`system.parts` 检查与清单

## 1. 与 OLTP 不同的 ClickHouse 结构，以及 26.8 LTS / 26.11–26.12 的变化

### 1.1 不可变分片、粒度与后台合并

`MergeTree` 系列表每执行一次 `INSERT`，就在磁盘上生成一个新的分片。分片内的行按 `ORDER BY` 排序，分片再按 `index_granularity`（默认 8,192 行）划分为**粒度（granule）**。基本索引是**稀疏索引**：不是每行一个条目，而是每个粒度的首行一个标记，所以几十亿行的表的索引也能放进内存。代价是读取时在所需范围两端最多会多读两个粒度的行。

`INSERT` 生成的分片由后台合并合并成更大的分片。合并是异步的，不保证何时完成，所以像 `ReplacingMergeTree` 去重这种“靠合并完成”的工作只提供最终一致。分区则同时是分片的管理单位：不同分区的分片永不合并，因此把分区切得过细，分片就会只在分区内堆积。

```mermaid
flowchart TD
  A["INSERT 数据块<br/>按排序键排序"] --> B["新数据分片<br/>写入磁盘"]
  B --> C["后台合并<br/>仅限同一分区"]
  C --> D["更大的分片<br/>每 8,192 行一个粒度"]
  D --> E["SELECT<br/>稀疏索引跳过分片内粒度"]
  B -.-> F["增量物化视图触发器<br/>只转换新数据块"]
  F --> G["目标表<br/>Summing · AggregatingMergeTree"]
```

### 1.2 26.8 LTS——升级前行为会变的地方

26.8 是 LTS，生产集群会在这个版本停留较久。比起新功能，更该先看默认值变更和不向后兼容的项目。

| 变更 | 内容 | 运维影响 |
|---|---|---|
| `max_insert_threads` 默认值 | `1` → `auto`（服务器 CPU 核数，内存紧张时缩小） | `INSERT SELECT` 和符合条件的普通 `INSERT` 会并行化。分片数量和行顺序可能变化；要保留旧行为可设 `max_insert_threads = 1`，或把 `compatibility` 设为 26.8 以下 |
| 原子化 `POPULATE` | `CREATE MATERIALIZED VIEW ... POPULATE` 默认（`materialized_views_populate_atomically = 1`）对源表加短暂排他锁，同时完成订阅与快照 | 同一服务器上的并发 `INSERT` 不缺不重、恰好送达一次。只覆盖本地 INSERT 路径，其他副本和 `Distributed` 路径除外。`POPULATE` 现在也能与 `TO` 同用 |
| `run_query_in_background` | `SETTINGS run_query_in_background = 1` 时服务器立即返回空结果，连接断开也会跑完 | 用于 `INSERT ... SELECT`、`CREATE TABLE ... AS SELECT`、`POPULATE` 等长任务。结果被丢弃，用 `query_id` 在 `system.processes`、`system.query_log` 里跟踪 |
| 自适应并行 `GROUP BY` | `enable_adaptive_aggregator` 默认开启。每个线程的哈希表到阈值就冻结，少见的键送入桶里稍后只聚合一次 | 根据数据分布混合合并式和拆分式。还附带 GROUP BY + ORDER BY + LIMIT 融合优化 |
| 字符串键聚合 | `enable_packed_string_keys_in_aggregation` 默认开启。单个 `String` 键使用 16 字节压缩引用（11 字节以内内联） | 大多数场景更快，但键超过 11 字节且种类极少时旧方式可能更好 |
| 写入时生成列统计 | 小表在 `INSERT` 时生成统计（`materialize_statistics_on_insert_max_table_size` 默认 25 GiB） | 基于成本的 JOIN 优化器能立刻用上新写入维表的估算值 |
| IEJoin | `join_algorithm` 新增 `ie_join`。两个不等号条件的区间、范围 JOIN 改用基于排序的算法，不再走带过滤的 CROSS JOIN | 发布资料中 20 万 × 20 万的区间 JOIN 从 112 秒降到 1.06 秒 |
| `X-ClickHouse-Format` | 该请求头会覆盖查询中的 `FORMAT` 子句 | 可能影响强制输出格式的 HTTP 代理和工具 |
| `JSONEachRow` 中的数值 `DateTime` | 不带引号的 `DateTime`、`DateTime64` 数值按 Unix 时间戳解释 | 以前把整数写进 `DateTime64` 会被当作缩放后的原始值，显示成 1970 年代。带引号的字符串和 ClickHouse 自身输出不受影响 |
| `AggregatingMergeTree` 结构校验 | 既不在排序键中、又不是聚合状态（`AggregateFunction`、`SimpleAggregateFunction`）的列在建表时被拒绝 | 这类列过去会在合并时被折叠成任意值，导致 `GROUP BY` 或过滤结果出错。可用 `allow_dimensions_outside_sorting_key = 1` 恢复旧行为 |
| 统一 INSERT 去重哈希 | 同步与异步 INSERT 使用同一个哈希；`insert_deduplication_version` 若留着旧值，服务器无法启动 | 滚动升级需先经过 `compatible_double_hashes` 的步骤，文档有说明 |

### 1.3 26.11 与 26.12——默认启用的成本优化 JOIN 与 `INSERT ... RETURNING`

26.11 默认开启了按成本选择 JOIN 顺序的优化器。它用名为 DPsub 的动态规划算法比较最多 10 张表的连接树，超过 10 张时回退到贪心方式。`LEFT`、`RIGHT`、`FULL` 以及 `SEMI`、`ANTI` JOIN 也会在不改变结果的前提下重排，并配有冲突检测器。同一版本增加了 `INSERT ... RETURNING`，可以对这一批写入的数据（包括 `DEFAULT`、`MATERIALIZED` 生成的值）在同一查询中拿到摘要。`RETURNING` 里的 `FROM 表` 指的是本批数据，而不是表中已有内容。Vortex 列式格式的读写也在这个版本加入。

截至 12 月 22 日各线路的最新补丁如下。

| 线路 | 最新版本 | 备注 |
|---|---|---|
| 26.12 | `v26.12.4.14-stable`（2026-12-22） | 最新稳定版 |
| 26.11 | `v26.11.28.15-stable`（2026-12-22） | 成本优化 JOIN、`INSERT ... RETURNING`、Vortex |
| 26.10 | `v26.10.38.16-stable`（2026-12-22） | 稳定线路 |
| 26.8 | `v26.8.73.10-lts`（2026-12-22） | 26.8 LTS 首发 2026-08-27。本文基准 |
| 26.3 | `v26.3.83.10-lts`（2026-12-22） | 上一条 LTS 线路 |

## 2. MergeTree 的 `ORDER BY`、`PRIMARY KEY`、`PARTITION BY` 设计原则

### 2.1 稀疏索引对首列做二分查找

基本索引只保存每个粒度的首行值。`ORDER BY (tenant_id, event_time, event_id)` 的索引条目就是各粒度首行的 `(tenant_id, event_time, event_id)` 元组。对于多列键，ClickHouse 先用二分查找定位第一列，后序列则在前列相同值的区间内做通用排除搜索（generic exclusion search）进一步收窄。因此：

- **基数低的列放前面。** `tenant_id`、`status` 这类取值种类少的列在前，相同值连续较长，可以跳过整段区间，压缩率也更好。反之，唯一的 `event_id` 放在最前，每个值只出现一次，几乎跳不掉任何东西。
- **查询里最常过滤的列必须排在前面。** `WHERE tenant_id = ...` 能靠首列快速裁剪，而只用 `WHERE event_time = ...` 几乎用不上索引。
- **唯一确定一行的列追加在末尾。** PostgreSQL 主键 `id` 通常作为排序键的后缀。第二列之后的跳过效果弱于首列。
- 排序键太长会拖累 INSERT 性能和内存，但往键里加列本身不会让 SELECT 变慢。只保留真正有用的列。
- 文档强烈不建议在键里使用 `Nullable`（需要开启 `allow_nullable_key`，且 NULL 按 `NULLS_LAST` 排序）。`ORDER BY tuple()` 可以建无键表，但那是把排序和索引的好处全部放弃。

`PRIMARY KEY` 也可以与 `ORDER BY` 分开写：`ORDER BY` 决定分片内排序和索引基准，`PRIMARY KEY` 决定索引条目保留到哪一列。通常两者保持一致即可；如果不同，还要一并检查 `ReplacingMergeTree` 的 `FINAL` 行为（3.4 节）。

### 2.2 `PARTITION BY` 是数据管理工具，不是查询加速器

文档说得很明确：分区主要是数据管理手段，不是查询优化工具；加速查询首先依靠 `ORDER BY` 表达式，大多数情况下不需要分区键，需要时一般也不要细于按月。分区真正有用的地方是：

- 保留与 TTL：用 `ALTER TABLE ... DROP PARTITION` 整段丢弃旧数据，或让 TTL 按分片删除。
- `ReplacingMergeTree` 的 `FINAL` 合并范围：分区键包含在排序键中时，按分区去重，已经合并成一个分片的分区无需 `FINAL` 的去重开销即可读取（3.4 节）。
- 备份与迁移：按分区 `FREEZE` 分片，或在磁盘、卷之间移动。

不该做的分区很明确：按 `tenant_id`、`user_id`、`request_id` 这类高基数列分区，会让分区数爆炸；而分片只在同一分区内合并，分片数很快越过阈值，变成 `Too many parts`。租户多时把租户作为 `ORDER BY` 首列，确实需要隔离就拆表或拆库。修改分区键没有对应的 `ALTER`，所以一开始就要定好；以后要改只能新建表再搬迁。

### 2.3 实战 DDL 示例

一个保留 90 天的事件日志表：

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

- `tenant_id` 在最前。大多数查询按租户过滤，且每个租户的数据足够多，相同值的区间很长。
- `toDate(event_time)` 服务于日期过滤和压缩，`event_type` 是低基数的第二过滤列，末尾的 `event_id` 保证行唯一。
- 分区键 `toYYYYMM(event_time)` 来自排序键中的 `event_time`，同一行的不同版本不会落到不同分区。这一点对 `ReplacingMergeTree` 尤其重要。
- TTL 的 `DELETE` 规则会在后台删除 90 天前的行。如果目的是整段丢弃，可考虑 `TTL ... TO DISK` 或删除分区。

```mermaid
flowchart TD
  A["最常用于过滤的列放最前<br/>低基数到高基数"] --> B["唯一确定一行的列<br/>追加到末尾"]
  B --> C{"是否 ReplacingMergeTree"}
  C -->|"是"| D["排序键列必须不可变<br/>分区键包含在排序键中"]
  C -->|"否"| E["按过滤与压缩确定<br/>排序键"]
  D --> F["PARTITION BY 按月<br/>用于 TTL 与分片管理"]
  E --> F
```

## 3. `ReplacingMergeTree`、`FINAL` 与软删除的实战设计

### 3.1 同一性由 `ORDER BY` 决定，胜者由 `ver` 决定

`ReplacingMergeTree` 把 `ORDER BY` 值相同的行合并成一行。决定唯一性的是 `ORDER BY`，不是 `PRIMARY KEY`。指定版本列 `ver` 时，合并保留同键中 `ver` 最大的行；`ver` 相同时保留最后插入的行。省略 `ver` 也保留最后插入的行。

指定 `is_deleted` 列就变成软删除表。在 `ReplacingMergeTree(ver, is_deleted)` 中，`is_deleted = 1` 的最新版本行表示已删除，`FINAL` 读取时会隐藏它。但**合并不会删除被标记的行**：删除标记要留着，好让之后到来的更低版本行仍然看到这次删除。要真正清除删除行，需开启 `allow_experimental_replacing_merge_with_cleanup = 1` 并执行 `OPTIMIZE TABLE ... FINAL CLEANUP`，或在分区内所有分片超过 `min_age_to_force_merge_seconds` 时使用自动合并设置；文档要求确认“不会再有更低版本插入”且“所有副本已同步”。对于删除比例较高（约 10% 以上）的场景，文档建议改用删除分区或重新导入。

另一个约束是排序键的列必须**不可变**。把 PostgreSQL 主键放进排序键时，如果该列会变化，新版本会被当作另一行，两个版本都会留下。另外，后台合并只保证最终一致，需要精确结果时必须在查询时去重。

### 3.2 `FINAL` 与 `argMax` 聚合

精确读取有两种办法。

- `SELECT ... FROM table FINAL WHERE ...`：在查询时去重并剔除删除行。语法简单，能直接沿用索引与分区优化。
- `argMax(col, ver)` 聚合：按关键 `GROUP BY`，取版本最大那一行的值。适合键过滤较弱或本身已经按键聚合的场景。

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

用 `OPTIMIZE TABLE ... FINAL` 提前消除重复并不推荐：它要读写整张表，也不对之后到达的新版本提供任何保证。只在一次性任务或不再变化的分区上使用。

### 3.3 软删除 DDL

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

- `customer_id` 在前，唯一确定订单的 `order_id` 在末尾，是 PostgreSQL 主键作为排序键后缀的写法。
- 分区键 `toYYYYMM(created_at)` 包含在排序键中。`created_at` 对同一订单永不变化，所以同一订单的所有版本都在同一分区。
- `version` 取源系统的 `updated_at`、单调递增计数器或 CDC 版本。版本相同保留最后插入的行，所以重放写入是安全的。
- 删除以插入 `is_deleted = 1` 的新版本行完成。逐行执行 `DELETE FROM` 的轻量删除会为每行生成补丁分片、增加合并开销，因此把 CDC 或业务删除事件写入这一行。

### 3.4 让 `FINAL` 保持快速

当索引和分区裁剪在去重开始前就把数据缩小，`FINAL` 才会快。官方文档的例子用数字说明了差别：

| 查询 | 读取分片 | 读取行数 | 标记数 |
|---|---|---|---|
| `FINAL WHERE status = 'shipped'`（不在排序键中） | 12 | 1,100,000 | 134 |
| `FINAL WHERE customer_id = 42`（排序键首列） | 12 | 104,142 | 12 |
| `FINAL WHERE created_at >= '2026-06-01'`（分区键在排序键中） | 2 | 172,205 | 21 |

归纳为四条。

1. **用排序键的首列过滤。** 用 `EXPLAIN ESTIMATE` 看实际读取的分片、行数和标记数。
2. **把分区键包含在排序键中。** 当同一键的版本不可能在不同分区时，ClickHouse 会在 `FINAL` 之前裁剪分区，并对每个分区单独去重；已经合并成一个分片的分区无需去重即可读取。这个自动判断（`enable_automatic_decision_for_merging_across_partitions_for_final`，26.2，默认开启）看的是 **`PRIMARY KEY` 而不是整个排序键**。如果你声明的 `PRIMARY KEY` 比 `ORDER BY` 短，分区键的列也必须包含在 `PRIMARY KEY` 里。
3. **记住 26.3 之后的默认值。** 如果分区键不在排序键中，26.3 起 `defer_partition_pruning_after_final = 1` 是默认，`FINAL` 查询不再提前裁剪分区（因为同一键的版本可能分布在多个分区）。如果确信版本只在一个分区，可以用 `do_not_merge_across_partitions_select_final = 1` 按分区去重，或用 `defer_partition_pruning_after_final = 0` 只恢复分区裁剪；前提一旦不成立，就会出现重复或旧版本。
4. **`query_plan_optimize_lazy_final` 默认关闭。** 它在 26.4 加入，先用命中的行构造主键集合再回读表，只在过滤非常精确（键范围或唯一 ID）时有帮助。命中行很多时反而更慢（选择度 10–50% 时慢 30–45%，`LIMIT 1` 时最多 5 倍），开启前先看 `EXPLAIN`。

## 4. 物化视图——增量 MV 与 Refreshable MV

### 4.1 增量 MV 是写入时运行的触发器

ClickHouse 的增量物化视图不是 PostgreSQL 那样保存结果的快照，而是源表每当有新数据块写入时，只对这个块执行查询、把结果写入**目标表**的触发器。因此：

- 它只处理建视图之后写入的数据。历史数据靠 `POPULATE` 或单独回填。
- 目标表应当是能合并部分状态的引擎，如 `SummingMergeTree`、`AggregatingMergeTree`。
- 聚合查询的 `GROUP BY` 列要与目标表的 `ORDER BY` 对齐，错位会导致合并不了或值不对。
- 在 MV 的 `SELECT` 里过滤或 JOIN 源表，只在块级别生效，关联维表发生变化不会回溯到旧数据块。

从 26.8 起，`POPULATE` 对源表加短暂排他锁，同时注册订阅并抓取已有数据的快照，同一服务器上的并发 `INSERT` 既不遗漏也不重复。但这一保证只覆盖本地 INSERT 路径，且源表须是 `MergeTree` 系列或 `Memory`；其他副本、`Distributed` 路径写入的行仍可能漏掉，`CREATE OR REPLACE`、`REPLACE` 和 `Replicated` 数据库沿用旧的非原子方式。如果 `POPULATE` 失败，视图会回滚，但已经写入 `TO` 目标表的行会留下，重试时会再次写入。需要精确回填时，写入空目标表，或使用 `ReplacingMergeTree` 这类能合并重复的引擎。ClickHouse Cloud 不支持 `POPULATE`，应建好视图后用单独的 `INSERT ... SELECT` 回填。

### 4.2 `SummingMergeTree` 与 `AggregatingMergeTree`

`SummingMergeTree` 把 `ORDER BY` 值相同的行合并成一行并对数值列求和，适合求和、计数。由于合并是异步的，查询时要么再按 `GROUP BY` 汇总，要么用 `FINAL`。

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

`AggregatingMergeTree` 用 `-State`、`-Merge` 组合子保存任意聚合函数可合并的中间状态——平均值、去重计数、分位数等。`sum`、`min`、`max`、`any` 这类状态简单的函数可以用 `SimpleAggregateFunction` 像普通值一样存储。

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

26.8 的 `AggregatingMergeTree` 会在建表时拒绝既不在排序键中、也不是聚合状态的列。这类列过去会在合并时被折叠成任意值，使 `GROUP BY` 或过滤结果出错。确实需要维度列时，把它加入排序键，或用 `allow_dimensions_outside_sorting_key = 1` 保持旧行为。

### 4.3 Refreshable MV 是定期的全量重算

Refreshable MV 定期全量重算那些难以增量累积的结果——复杂 JOIN、Top-N、维表查询——并写入表中。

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

- 用 `REFRESH EVERY 1 MINUTE` 设定间隔；加上 `APPEND` 则不替换结果而是追加，可用作时间点快照。
- 如果刷新间隔短于查询执行时间，下次刷新会被推迟或重叠。先看 `system.view_refreshes` 的 `last_success_time`、`next_refresh_time`、`status` 再定间隔。
- 不经 ClickHouse Keeper 协调的 Refreshable MV，服务器重启后会忘记上次刷新时间，多个视图可能同时刷新。
- 视图之间可以设依赖关系，形成前一个完成后才运行下一个的 DAG。
- 如果源是 CDC 捕获不了的 PostgreSQL 视图之类，可以用读取 `postgresql()` 表函数的 Refreshable MV 定时重读。

```mermaid
flowchart TD
  A{"只靠单表新增的<br/>数据块就能更新吗"} -->|"是"| B["增量物化视图<br/>写入时转换"]
  A -->|"否"| C{"能否接受定期<br/>全量重算"}
  C -->|"是"| D["Refreshable 物化视图<br/>REFRESH EVERY ... TO"]
  C -->|"否"| E["重新设计源表<br/>反范式化 · 调整 ORDER BY"]
  B --> F["目标表<br/>Summing · AggregatingMergeTree"]
  D --> G["查看 system.view_refreshes<br/>确认成功与下次时间"]
```

| 项目 | 增量 MV | Refreshable MV |
|---|---|---|
| 更新时机 | 写入时，每个新块 | 固定间隔，全量重算 |
| 适用场景 | 单表聚合与转换 | 复杂 JOIN、Top-N、维表查询 |
| 状态保存 | `Summing`、`AggregatingMergeTree` 的中间状态 | 目标表中的完整结果 |
| 历史数据 | `POPULATE` 或单独回填 | 第一次刷新自动全量填充 |
| 成本 | 加在写入路径上 | 每次刷新扫全量源表 |
| 注意事项 | 维表变化不回溯 | 间隔短于执行时间会推迟 |

## 5. 写入策略——批量、`async_insert`、Kafka 与 PostgreSQL CDC

### 5.1 批量大小与幂等重试

每次同步 INSERT 至少生成一个分片。文档建议**每批至少 1,000 行，最好 10,000–100,000 行**，且**每秒约一次 INSERT**。发送前按排序键预排序，可以省去服务器的排序步骤。格式上 Native 最高效，Java 客户端用 RowBinary，`JSONEachRow` 解析成本高，适合小流量或快速对接。

重试是幂等的。ClickHouse 用整个块的哈希去重，所以**相同内容、相同顺序**重发只写入一次。Replicated 表在 `replicated_deduplication_window`（默认最近 10,000 个块）和 `replicated_deduplication_window_seconds`（默认 3,600 秒）窗口内把哈希存在 Keeper。非复制的 `MergeTree` 需要把 `non_replicated_deduplication_window` 设为正数才会去重。26.2 起异步 INSERT 也会去重，26.8 起同步与异步统一使用同一个哈希。重试时不要增删或重排数据行，原样重发那一批。

### 5.2 `async_insert`——服务器替你攒批

日志、指标、链路这类客户端难以攒批、小 INSERT 很多的场景，可以让服务器缓冲数据，在满足条件时落盘。

```sql
INSERT INTO events
SETTINGS async_insert = 1, wait_for_async_insert = 1
FORMAT JSONEachRow
{...}
```

| 设置 | 默认值 | 说明 |
|---|---|---|
| `async_insert_max_data_size` | 10 MiB（Cloud 100 MiB） | 缓冲区达到该大小时 flush |
| `async_insert_busy_timeout_ms` | 自适应 50–200 ms（Cloud 最高 1,000 ms） | `async_insert_use_adaptive_busy_timeout`（24.2 起默认）随流入速率在最小与最大之间调整 |
| `async_insert_max_query_number` | 450 | 缓冲的 INSERT 查询数达到该值时 flush |
| `async_insert_threads` | 16 | flush 线程数，也是缓冲队列的分片数 |
| `wait_for_async_insert` | 1 | flush 完成后才响应。0 表示写入缓冲区即响应，失败也不告知客户端 |

使用 `async_insert = 1` 时，文档强烈建议同时设 `wait_for_async_insert = 1`。解析和结构校验发生在 flush 时，只要有一行出错，该查询的全部数据都会被拒绝。缓冲区按 INSERT 的形态和设置组合区分，集群中按节点各自独立。分区键基数高时，异步写入同样会触发 `Too many parts`。关闭前可以执行 `SYSTEM FLUSH ASYNC INSERT QUEUE` 清空缓冲。

### 5.3 Kafka——三条路径的投递语义

从 Kafka 到 ClickHouse 有三条路径，投递保证各不相同。

| 路径 | 投递语义 | 特点 |
|---|---|---|
| Kafka 表引擎 | at-least-once | 在 ClickHouse 服务器内消费。配置简单，但消费者只能随服务器扩展，错误处理和调试能力有限。没有 exactly-once |
| Kafka Connect Sink | 可选 exactly-once（`exactlyOnce`） | 用 KeeperMap 作状态存储，构造一致的块。不支持删除（墓碑消息） |
| ClickPipes for Kafka | 可选 exactly-once | 托管服务。exactly-once 的去重只在表的去重窗口（默认 10,000 个块或 1 小时）内生效 |

消费者在插入数据块之后才提交偏移，中途宕机就会重读同一个块。吸收这种重放有两种方式。

- **事件主题**：把 `_partition`、`_offset` 虚拟列放在 `ORDER BY` 末尾并使用 `ReplacingMergeTree`，重放的消息会折叠到同一个键，读取时用 `FINAL`。
- **带键主题**：把消息键作为排序键，值里带版本和删除标记，用 `ReplacingMergeTree(version, is_deleted)` 读取。墓碑（null 值）表示“删除这个键”，应转成 `is_deleted = 1` 的行写入。Kafka 表引擎文档没有说明 null 值消息的处理，因此要自行验证，或对墓碑使用 ClickPipes、Connect 路径。

主题被压缩后，墓碑在 `delete.retention.ms`（默认 24 小时）之后会被清除，消费者停得比这更久就会错过删除。Kafka 表引擎在 MV 写入完成后提交偏移，但新分片默认不 fsync，断电可能悄悄丢行；在目标表上开启 `fsync_after_insert`、`fsync_part_directory` 可缩小这个窗口。

### 5.4 PostgreSQL CDC——ClickPipes 与 PeerDB

把 PostgreSQL 的变更复制到 ClickHouse，在 ClickHouse Cloud 上用 ClickPipes for Postgres（底层是 PeerDB），自建则是 PeerDB 与 ClickPipes 开源版的组合。原理相同：通过 PostgreSQL 的逻辑解码（`wal_level = logical`）、复制槽和 publication 只接收已提交的变更，把 UPDATE 变成新版本行、DELETE 变成删除标记行，写入 `ReplacingMergeTree`。

```sql
-- PostgreSQL: 与 ClickHouse 排序键匹配的 replica identity
CREATE UNIQUE INDEX orders_tenant_id_idx ON orders (tenant_id, id);
ALTER TABLE orders REPLICA IDENTITY USING INDEX orders_tenant_id_idx;

-- ClickHouse: ClickPipes/PeerDB 生成的目标表形态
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

-- 读取：去重并排除删除行
SELECT count()
FROM orders FINAL
WHERE _peerdb_is_deleted = 0 AND tenant_id = 7;
```

生产上常踩的坑有这些。

- **复制槽与 publication**：需要 `wal_level = logical`，并创建槽和 publication。槽不被消费会堆积 WAL，可能触发 `max_slot_wal_keep_size`，要监控 `pg_replication_slots` 和 WAL 磁盘占用。Debezium 侧的配置在 [CDC 与 Debezium 实战设计](/zh/posts/cdc-debezium-postgresql-production-design/) 中有更详细的说明。
- **不能经代理连接**：CDC 复制不能通过 PgBouncer、RDS Proxy、Supabase Pooler 等连接池，必须使用真实数据库地址。
- **必须有主键或 replica identity**：没有主键的表需要 `REPLICA IDENTITY FULL` 或 `USING INDEX`，两者都没有就无法复制。`FULL` 在更新、删除频繁的表上会写更多 WAL。
- **修改主键**：在 PostgreSQL 改主键，在 ClickHouse 看来是另一个键的新行，旧行和新行都会留下。主键要设计成不可变。
- **排序键与主键不同时**：ClickHouse `ORDER BY` 末尾必须是 PostgreSQL 主键作为后缀，并且要让其余排序键列在更新、删除时有值，PostgreSQL 的 `REPLICA IDENTITY` 要设为包含这些列的唯一索引或 `FULL`。对无主键表用 `FULL` 时，ClickPipes 会把所有列作为排序键，更新会留下旧行，删除相同的行会把它们全部折叠。
- **删除与 TOAST**：PostgreSQL 的 DELETE 事件只发送主键（或 replica identity）列的值，其他列到达时是 NULL；如果这些列在排序键中，就无法与已有行合并。`REPLICA IDENTITY FULL` 会连未变化的 TOAST 列一起发送。
- **回滚与视图**：回滚的事务不会被复制。视图和物化视图无法被逻辑复制捕获，应复制视图读取的表并在 ClickHouse 中重建视图，或用读取 `postgresql()` 表函数的 Refreshable MV。
- **保留期差异**：在 PostgreSQL 删除旧行，DELETE 也会复制过去。想在 ClickHouse 中保留更久，就在 publication 中排除 DELETE，或在查询层处理。

```mermaid
sequenceDiagram
  participant PG as PostgreSQL
  participant Slot as 复制槽 · 逻辑解码
  participant CP as ClickPipes · PeerDB
  participant CH as ReplacingMergeTree
  PG->>Slot: 仅已提交的变更写入 WAL
  Slot->>CP: INSERT · UPDATE · DELETE 事件
  CP->>CH: 插入新版本行与 _peerdb_version
  CP->>CH: 删除标记 _peerdb_is_deleted = 1
  Note over CH: 后台合并是异步的<br/>只保证最终一致
  CH-->>CH: SELECT FINAL · is_deleted = 0
```

## 6. 运维排障与检查清单

### 6.1 `Too many parts`——原因在产生分片的一侧

每次同步 INSERT 至少生成一个分片；一批数据跨多个分区值时，每个分区各生成一个分片。当后台合并跟不上、单个分区的活跃分片数越过阈值，`parts_to_delay_insert`（默认 1,000）会放慢 INSERT，`parts_to_throw_insert`（默认 3,000）会以 `Too many parts ... Merges are processing significantly slower than inserts` 中断。这两个默认值是 25.1 及以后版本的，之前分别是 150 和 300。还有一个全表上限 `max_parts_in_total`。

```sql
-- 各分区的活跃分片数
SELECT database, table, partition_id,
       count() AS active_parts,
       sum(rows) AS rows,
       formatReadableSize(sum(bytes_on_disk)) AS size_on_disk
FROM system.parts
WHERE active AND database = currentDatabase() AND table = 'events'
GROUP BY database, table, partition_id
ORDER BY active_parts DESC
LIMIT 20;

-- 进行中的合并
SELECT database, table, elapsed, progress, num_parts, result_part_name
FROM system.merges
ORDER BY elapsed DESC;

-- INSERT 频率与分片生成情况
SELECT event_type, count() AS inserts, sum(rows) AS rows,
       max(rows) AS max_rows, avg(rows) AS avg_rows
FROM system.part_log
WHERE event_date >= today() - 1 AND table = 'events' AND event_type = 'NewPart'
GROUP BY event_type;
```

原因通常有四类。① 频繁的小批量同步 INSERT——用客户端批量（10,000–100,000 行、每秒一次以内）或 `async_insert` 解决。② 高基数分区键——改成按月这类低基数。③ 一个 INSERT 跨很多分区值——按分区边界拆批。④ 磁盘空间不足或存储瓶颈导致合并失败——看 `system.merges`、服务器日志和磁盘占用。调大 `parts_to_throw_insert` 只是掩盖原因，会带来文件与元数据负担和查询性能下降；文档也建议在找到原因前不要上调。

### 6.2 `EXPLAIN ESTIMATE` 与轻量删除的陷阱

设计好的键到底能跳过多少数据，用 `EXPLAIN ESTIMATE` 看。读取的分片数、行数、标记数如果不随 `WHERE` 条件明显变化，说明排序键或分区键与查询不匹配。

```sql
EXPLAIN ESTIMATE
SELECT sum(amount) FROM orders FINAL WHERE customer_id = 42 AND is_deleted = 0;
```

其他删除路径也要小心。轻量 `DELETE FROM` 每行生成一个补丁分片并在合并时应用；轻量 UPDATE 的补丁分片在 26.8 换成了 v2 磁盘格式，但依然不是为频繁的小改动准备的。大量删除用 `ALTER TABLE ... DROP PARTITION` 或 TTL，行级变更删除流选 `ReplacingMergeTree` 的 `is_deleted` 或轻量删除其中一条路径，不要在同一张表上混用。索引、分区与保留期的原理可以和 [PostgreSQL 分区与保留策略](/zh/posts/postgresql-partitioning-retention-design/)、[PostgreSQL 索引实战设计](/zh/posts/postgresql-index-design/) 对照阅读。VACUUM 与膨胀整理见 [PostgreSQL VACUUM 与 Autovacuum](/zh/posts/postgresql-vacuum-autovacuum-tuning/)，事件键里的标识符见 [分布式 ID 实战设计](/zh/posts/distributed-id-uuidv7-tsid-snowflake-design/)。

### 6.3 运维检查清单

- [ ] 排序键首列是最常过滤的列，并按基数从低到高排列
- [ ] 使用 `ReplacingMergeTree` 时排序键列都不可变，源系统主键是排序键的后缀
- [ ] 分区键包含在排序键中，且基数低，如按月
- [ ] `PRIMARY KEY` 比 `ORDER BY` 短时，分区键列也在 `PRIMARY KEY` 中
- [ ] `FINAL` 查询用排序键首列过滤，并用 `EXPLAIN ESTIMATE` 验证过
- [ ] `is_deleted` 删除比例低，合并与 `FINAL CLEANUP` 的流程和条件已成文
- [ ] 增量 MV 的 `GROUP BY` 与目标表 `ORDER BY` 一致，并了解 26.8 `POPULATE` 的本地限制
- [ ] Refreshable MV 的间隔长于执行时间，并监控 `system.view_refreshes`
- [ ] INSERT 批量在 10,000–100,000 行、约每秒一次，重试时原样重发同一批
- [ ] 小量并发写入使用 `async_insert = 1, wait_for_async_insert = 1`
- [ ] Kafka 与 CDC 的重放、删除由 `ReplacingMergeTree` 的键、版本、删除列吸收
- [ ] PostgreSQL 的 `wal_level = logical`、复制槽、publication、`REPLICA IDENTITY` 和槽的 WAL 积压都在监控中
- [ ] 对 `system.parts`、`system.merges`、`system.part_log` 配了告警
- [ ] 了解升级到 26.8 后 `max_insert_threads = auto` 会改变分片数与行顺序

写入路径的重试与死信设计见 [Kafka 消费者重试与 DLQ](/zh/posts/kafka-consumer-retry-dlq-design/) 与 [消息队列对比设计](/zh/posts/message-queue-kafka-rabbitmq-sqs-design/)、安全导出事件见 [Transactional Outbox 模式](/zh/posts/transactional-outbox-pattern/)，ClickHouse 自身的指标采集见 [结构化日志与指标设计](/zh/posts/structured-logging-and-metrics-design/)。
