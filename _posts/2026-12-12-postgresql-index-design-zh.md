---
layout: post
title: "PostgreSQL索引实战设计：从B-Tree、覆盖、部分、GIN、BRIN到EXPLAIN与HOT权衡"
summary: "索引不是越多越快。复合索引的列顺序（ESR）、表达式索引失效的写法、INCLUDE破坏HOT的原因、GIN的pending list为何让延迟突然抖动、BRIN的相关系数，以及如何读EXPLAIN BUFFERS，一次讲清。"
image: /img/og/postgresql-index-design-zh.png
image_alt: "PostgreSQL索引实战设计：从B-Tree、覆盖、部分、GIN、BRIN到EXPLAIN与HOT权衡"
category: 开发
lang: zh
ref: postgresql-index-design
permalink: /zh/posts/postgresql-index-design/
---

<dl class="facts">
  <div><dt>复合索引顺序</dt><dd>ESR</dd></div>
  <div><dt>GIN 待处理列表</dt><dd>4<small>MB</small></dd></div>
  <div><dt>BRIN 页范围</dt><dd>128</dd></div>
  <div><dt>相关系数</dt><dd>0.9</dd></div>
</dl>

## “加了三个索引，批处理慢了三倍”

订单查询接口变慢了，于是加了三个索引。`CREATE INDEX CONCURRENTLY`三分钟跑完，查询从 120ms 降到 8ms。第二天早上，同一个服务的结算批处理慢了三倍。

问题不是缺索引。新加的三个索引，各自用不同方式挡住了写入路径。

1. 我把一个每次请求都会变的列放进了 `INCLUDE`。从那一刻起，`orders` 上的所有 `UPDATE` 都不再是 HOT 更新，每次更新都会新增索引项。
2. 部分索引的谓词和实际查询条件不一致，一次都没被选中。留下的只有体积和写入成本。
3. 时间列上的 BRIN 在回填打乱物理顺序之后，`Rows Removed by Index Recheck` 就爆了。

三个都不是“选错了索引类型”，而是同一个错误：**建完索引之后没有验证它到底在做什么。**

这篇不按索引类型罗列，而按实务中做决定的顺序来写。用哪种列顺序（B-Tree），要免掉读堆还需要什么（覆盖索引、Visibility Map、HOT），只索引一部分行（部分索引），要不要用倒排索引（GIN），要不要赌物理顺序（BRIN），最后是怎么验证建好的索引真的被用上了（EXPLAIN 和统计视图）。

键集分页用的复合索引在[游标分页实战设计](/zh/posts/cursor-pagination-design/)里，不停机地创建和删除索引的流程在[零停机数据库迁移实战](/zh/posts/zero-downtime-schema-migration/)里。这里只聚焦两个问题：该建哪个索引，以及要让它真正干活还需要什么条件。

## 1. B-Tree —— 列顺序决定性能

### 1.1 等值 → 排序 → 范围（ESR）

B-Tree 是按声明列顺序排好序的结构，所以它能帮上忙的方式也被这个顺序绑死。先看一个常见查询。

```sql
-- 我的订单，最近30天，倒序20条
SELECT id, total_amount, created_at
FROM orders
WHERE user_id = $1
  AND created_at >= now() - interval '30 days'
ORDER BY created_at DESC
LIMIT 20;
```

候选有两个。

```sql
-- A：等值在前，排序和范围在后
CREATE INDEX CONCURRENTLY orders_user_created_idx
  ON orders (user_id, created_at DESC);

-- B：排序列在前，等值在后
CREATE INDEX CONCURRENTLY orders_created_user_idx
  ON orders (created_at DESC, user_id);
```

用 A，扫描直接跳到索引里 `user_id = 42` 的区间，读取其中已经按 `created_at` 降序排好的前 20 条，没有排序步骤。

```
Index Scan using orders_user_created_idx on orders
  Index Cond: ((user_id = 42) AND (created_at >= (now() - '30 days'::interval)))
  Buffers: shared hit=6
```

用 B，索引保证的顺序是按 `created_at` 的。扫描要沿最近 30 天遍历并逐行检查 `user_id`，如果这个用户的订单一向很少，遍历量会大得多。

```
Index Scan using orders_created_user_idx on orders
  Index Cond: (created_at >= (now() - '30 days'::interval))
  Filter: (user_id = 42)
  Rows Removed by Filter: 18342
```

所以顺序是 **等值（Equality）→ 排序（Sort）→ 范围（Range）**。理由很简单：索引只在前缀列相等的区间内保证后续列的顺序。先用等值条件把区间收窄，区间内就有序；排序之后再放范围条件，等于“从有序流里切一段”，配合 `LIMIT` 一次就结束。反过来把范围放在排序前面，后面的有序保证就没了。

两个常见误解。

- **“选择性高的列放前面”** 只在等值条件之间成立。等值列之间的顺序几乎不影响性能（哪种都能收窄到一个区间）；而把排序或范围列放在等值列前面，就变成上面的 B。
- **“前面的列没有条件就用不上索引”** 从 PostgreSQL 18 起有了变化。PG 18 引入的 **skip scan** 允许在前导列没有条件、但该列 distinct 值很少时，逐个跳过这些值再用后续列的条件定位。比如 `(status, created_at)` 索引，即使查询只过滤 `created_at`，只要 `status` 只有三四个值也能用。但这只是**安全网，不是设计原则。** 前导列 distinct 值一多，规划器还是会放弃，而且每次跳过都要花成本。设计仍按 ESR 来。

还有一点：如果某个等值条件的值占了表很大比例（例如 `status = 'DONE'` 占 95%），规划器会放弃索引改走顺序扫描。这不是 bug，基本是正确答案。这类查询该用第 3 节的部分索引来解决。

### 1.2 被函数包住的列用不上索引

索引明明存在却用不上的典型写法。

```sql
SELECT count(*) FROM events
WHERE DATE(created_at) = DATE '2026-12-01';
```

即使 `created_at` 上有索引，这个查询也用不了。规划器要找的不是 `created_at` 的值，而是 `date(created_at)` 的值，而索引里只存了原值排序，除了对每一行应用函数再比较别无他法。执行计划里会出现 `Seq Scan` 和 `Filter: (date(created_at) = '2026-12-01'::date)`。

解法有两个，顺序很重要。

```sql
-- 1）把查询改写成范围条件。多数情况下这才是正解
SELECT count(*) FROM events
WHERE created_at >= DATE '2026-12-01'
  AND created_at <  DATE '2026-12-02';
```

```sql
-- 2）确实改不动查询时，才用表达式索引
CREATE INDEX CONCURRENTLY events_day_idx ON events ((created_at::date));
```

表达式索引是把表达式放在列的位置上，它必须和查询里的表达式**完全一致**。`created_at::date` 和 `DATE(created_at)` 是同一个表达式，但 `date_trunc('day', created_at)` 是另一个，除非再建一个索引，否则不能互相替代。这是对付 ORM 或历史 SQL 生成的、你改不动的查询的工具。

大小写无关的查询属于同一类。

```sql
CREATE UNIQUE INDEX CONCURRENTLY users_email_lower_idx ON users (lower(email));

SELECT id FROM users WHERE lower(email) = lower($1);
```

这里常有个漏点。只要还有一处代码用 `WHERE email = $1` 查询，那条路径就用不上这个索引。而如果应用在写入时已经把邮箱规范成小写，那 `lower(email)` 索引根本没必要，在列上建普通唯一索引就够。**只有当“需要表达式”的理由在查询侧而不是存储侧时，才建表达式索引。**

表达式索引的代价在写入侧。手册写明：表达式在每次插入行和非 HOT 更新时都会重新计算。只有在读远多于写时才值得保留。

前缀匹配也有个坑。数据库不是 C locale 时，用默认排序规则建的 B-Tree 索引无法用于 `LIKE 'kim%'`。

```sql
-- 非 C locale 时用于前缀匹配
CREATE INDEX CONCURRENTLY users_email_pattern_idx ON users (email text_pattern_ops);
```

这个索引能用于 `LIKE`，但不能用于 `<`、`>=` 这类范围比较。两者都需要，就得建两个索引（等值两种都能用）。把 locale 改成 C 也是一种选择，但那会改变排序结果，不是能按表随手改的决定。

### 1.3 索引替代排序的条件

如果 `ORDER BY` 和索引顺序一致，排序步骤就消失了，配合 `LIMIT` 只读前几行就结束。“一致”有两个条件。

- 列顺序和方向必须**从前端开始**吻合。`(created_at DESC, id DESC)` 索引能满足 `ORDER BY created_at DESC, id DESC`，也能满足只写 `ORDER BY created_at DESC`（后面的列可以省），但绝不能满足单独的 `ORDER BY id DESC`。
- **NULL 的顺序**也要吻合。PostgreSQL 的默认是 `ASC` 配 `NULLS LAST`，`DESC` 配 `NULLS FIRST`。所以 `ORDER BY created_at DESC` 和 `(created_at DESC)` 匹配，而 `ORDER BY created_at DESC NULLS LAST` 需要另一个 `(created_at DESC NULLS LAST)` 索引。

各列方向混用的情形（`created_at DESC, id ASC`）也要按同样的组合建索引，这样它对别的查询就不太好用。游标分页里这个组合经常出问题，处理方式写在[游标分页实战设计](/zh/posts/cursor-pagination-design/)里。

## 2. 覆盖索引与 HOT —— INCLUDE 的代价

### 2.1 用 INCLUDE 减少读堆

即使索引找到了行，要返回的列不在索引里，就得逐行回表读堆。`INCLUDE` 把这些列一起存进叶子项。

```sql
CREATE INDEX CONCURRENTLY orders_user_recent_idx
  ON orders (user_id, created_at DESC)
  INCLUDE (status, total_amount);
```

```sql
SELECT status, total_amount, created_at
FROM orders
WHERE user_id = 42
ORDER BY created_at DESC
LIMIT 20;
```

这个查询现在以 `Index Only Scan` 结束。几个重要性质：

- `INCLUDE` 列**不是搜索键。** 不能拿它当条件（`WHERE status = 'PAID'`），也不参与排序。定位仍由 `(user_id, created_at)` 负责。
- 它只存在叶子项里，在用于树导航的上层会被裁掉。所以是不加宽键而只多带“行李”的结构。
- 也能和 `UNIQUE` 约束一起用，此时唯一性只作用于键列。

```sql
-- 用 email 查到 id 的查询很多时
ALTER TABLE users
  ADD CONSTRAINT users_email_key UNIQUE (email) INCLUDE (id);
```

代价是空间。叶子项变宽，缓存能放的条目变少。选列的标准是“这条查询跑得多不多、列数少不少、值小不小”。把大 `text` 或整个 `jsonb` 塞进去通常是亏的。

### 2.2 Index Only Scan 为什么还会回表

这个名字不是说“绝不读堆”。索引项里没有 MVCC 可见性信息，扫描必须确认索引里找到的行对当前事务可见，而这个确认在堆里做，就等于读了堆。

**Visibility Map** 就是为了省掉这一步。PostgreSQL 为每个堆页面记两个位：一个是 `ALL_VISIBLE`（该页所有元组对所有事务可见），另一个是 `ALL_FROZEN`。位是 1 时就能跳过堆。

问题在于，**只有 VACUUM 会把这些位立起来，而任何修改页面的操作都会把它们清掉。** 只要有 `INSERT`、`UPDATE` 或 `DELETE` 碰过某个页面，在下次 vacuum 之前它就不是 `ALL_VISIBLE`。所以刚做过大批量更新的表上，`Index Only Scan` 实际上不比 `Index Scan` 强。

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT status, total_amount FROM orders
WHERE user_id = 42
ORDER BY created_at DESC
LIMIT 20;
```

```
Index Only Scan using orders_user_recent_idx on orders
  (cost=0.43..412.10 rows=18 width=24) (actual time=0.031..0.208 rows=20 loops=1)
  Index Cond: (user_id = 42)
  Heap Fetches: 412
  Buffers: shared hit=19
```

返回 20 行，却访问堆 412 次——明明全在索引里。这个数字一大，`Index Only Scan` 就只是个名字。

检查与应对：

```sql
-- 按页统计 all-visible 比例
SELECT * FROM pg_visibility_map_summary('orders');

-- 让这张表更频繁地 vacuum
ALTER TABLE orders SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_insert_scale_factor = 0.02
);

VACUUM (ANALYZE) orders;
```

```mermaid
flowchart TB
  Q["查询用到的列"] --> A{"是否都在索引里<br/>键或 INCLUDE"}
  A -->|"否"| N1["Index Scan<br/>逐行从堆读列"]
  A -->|"是"| B{"堆页面是否<br/>ALL_VISIBLE"}
  B -->|"否"| N2["Heap Fetches 上升<br/>终究要访问堆"]
  B -->|"是"| N3["Index Only Scan<br/>不访问堆"]
```

还有一个容易忽略的原因：长事务。停在 `idle in transaction` 的会话握着快照，vacuum 就没法把那些页面标成 `ALL_VISIBLE`。如果索引设计得再好 `Heap Fetches` 也不降，该看的是事务边界而不是索引。这和[零停机数据库迁移实战](/zh/posts/zero-downtime-schema-migration/)里锁等待的问题是同一个根。

### 2.3 INCLUDE 让 HOT 失效的那一刻

在 MVCC 下 `UPDATE` 会生成新的行版本。如果这时还需要新的索引项，成本很大，而**HOT（Heap-Only Tuples）**就是省掉它的优化。HOT 成立需要两个条件：

- 被修改的列没有被任何索引引用；
- 同一页上有空间放新版本。

这里的关键是“被引用”的范围。手册写的是“更新没有修改表上索引所引用的任何列（不包括摘要索引 summarizing index）”，实际判断代码也是这样。**`INCLUDE` 列和部分索引 `WHERE` 谓词里的列都算作被引用。** 值就在索引元组里，值变了索引项自然要变。

```sql
-- updated_at 几乎每次 UPDATE 都会变
CREATE INDEX CONCURRENTLY orders_user_notes_idx
  ON orders (user_id) INCLUDE (updated_at, memo);
```

这个索引建好的那一刻，`orders` 中任何涉及 `updated_at` 的 `UPDATE` 都不可能再是 HOT。每改一行，叶子项就多一条，直到 vacuum 清掉。批处理变慢通常就是这里。

HOT 的占比在统计视图里直接能看到。

```sql
SELECT relname, n_tup_upd, n_tup_hot_upd,
       round(100.0 * n_tup_hot_upd / greatest(n_tup_upd, 1), 1) AS hot_pct
FROM pg_stat_user_tables
WHERE relname = 'orders';
```

如果 `hot_pct` 突然掉下来，多半就是那时加了个索引。找元凶的实用办法是从 `pg_index.indkey`、`pg_index.indnatts`（键加 INCLUDE）、`pg_index.indexprs`、`pg_index.indpred` 里找那些频繁更新的列。

增加 HOT 余量的旋钮是 `fillfactor`。页面不要塞满、留出空隙，新版本落到同一页的概率就更高。

```sql
ALTER TABLE orders SET (fillfactor = 90);
```

两点注意。`fillfactor` 只对新写入的页面生效，已有页面要靠 `VACUUM FULL` 或 `REPACK` 重写之后才有效果。而且页面空出来意味着同样的行数占更多页，顺序扫描和缓存效率会变差。只对更新频繁的表（任务状态、作业队列）小范围使用。

所以规则只有一条：**更新频繁的列不要放进 `INCLUDE`。** 如果查询确实需要那一列，替代方案有三个：(1) 拿掉它，接受回表；(2) 降低 `fillfactor` 换取 HOT 空间；(3) 把易变列拆到另一张表。

## 3. 部分索引 —— 条件对得上才建

部分索引只索引表的一部分行。收益来自三个方向：索引更小、被排除行的写入与 vacuum 成本消失、同样体积能换来更精确的查找。

```sql
CREATE INDEX CONCURRENTLY jobs_pending_idx
  ON jobs (run_at)
  WHERE status IN ('PENDING', 'FAILED')
    AND deleted_at IS NULL;
```

典型的作业队列。`jobs` 一共几千万行，但轮询真正盯着的只是还没结束的几千行。全量索引为了找这几千行必须背着几千万行；这个索引只背需要的行。

条件只有一个：**查询的 `WHERE` 必须蕴含索引谓词**，规划器才会把它当候选。手册的说法是“系统要能识别出查询的 WHERE 条件在数学上蕴含索引的谓词”，而 PostgreSQL 并没有精巧的定理证明器。谓词写法稍有不同就会被静默忽略。

```sql
-- 会用索引：status = 'PENDING' 蕴含 status IN (...)
SELECT id FROM jobs
WHERE status = 'PENDING' AND deleted_at IS NULL
ORDER BY run_at
LIMIT 50;

-- 不会用：少了 deleted_at 条件
SELECT id FROM jobs
WHERE status = 'PENDING'
ORDER BY run_at
LIMIT 50;
```

实务中还有一个常踩的坑：**参数传进来的值无法蕴含谓词。**

```sql
-- prepared statement，status = $1
-- 无论 $1 是什么，都不能认定它蕴含 status IN ('PENDING','FAILED')
```

JDBC 之类的驱动在服务端 prepared statement 执行几次之后会切换到通用计划（generic plan）。最初用常量代入的计划走了部分索引，切换到通用计划之后就用不上了。如果延迟从某个时刻起像台阶一样往上跳，就要怀疑这条路径。应对办法是在查询里写常量，万不得已就对那个会话设置 `plan_cache_mode = force_custom_plan`。

部分索引的另一个用途是**软删除加唯一性**：把已删除的行排除在唯一性检查之外。

```sql
CREATE UNIQUE INDEX CONCURRENTLY users_active_email_key
  ON users (lower(email))
  WHERE deleted_at IS NULL;
```

注销用户的邮箱可以复用，而存活用户之间仍然不能重复。

代价是谓词列的更新。谓词里的列一变，行就要进入或退出索引，而这种更新不可能是 HOT（2.3 节）。`status` 按 `PENDING → RUNNING → DONE` 流动的作业队列，每行只有几次，没关系；但把每秒更新几千次的列放进谓词，索引反而会成为瓶颈。

## 4. GIN —— 倒排索引的写入成本与 fastupdate

GIN 从一个值里抽出多个键，建立倒排列表。它用于“一个值里包含多个条目”的类型：`jsonb`、数组、全文检索。B-Tree 处理“值的顺序”，GIN 处理“条目是否存在”。

### 4.1 jsonb_ops 与 jsonb_path_ops

`jsonb` 有两个 GIN 操作符类，默认是 `jsonb_ops`。

| | `jsonb_ops`（默认） | `jsonb_path_ops` |
|---|---|---|
| 支持的操作符 | `?`, `?|`, `?&`, `@>`, `@?`, `@@` | `@>`, `@?`, `@@` |
| 索引项 | 键和值各一条 | 键路径加值的哈希 |
| 索引体积 | 大 | 小 |
| 键是否存在 | 可以判断 | 无法判断 |
| 空结构 `{"a": {}}` | 会建项 | 不建项 |

`jsonb_path_ops` 更小更快的原因很明确。索引 `{"foo": {"bar": "baz"}}` 时，`jsonb_ops` 建 `foo`、`bar`、`baz` 三个项，而 `jsonb_path_ops` 把三者合成一个哈希项。包含查询（`@>`）因此精确得多。

```sql
CREATE INDEX CONCURRENTLY events_payload_idx
  ON events USING GIN (payload jsonb_path_ops);

SELECT id, created_at FROM events
WHERE payload @> '{"type": "order.created", "channel": "web"}';
```

失去的是：只判断键是否存在的 `?` 操作符，以及查找没有值的空结构。后者因为根本没有索引项，会变成整个索引扫描。如果应用会做这类查询，就用 `jsonb_ops`，或者把键是否存在抽成单独列建 B-Tree 索引。

### 4.2 待处理列表造成的延迟抖动

GIN 真正的成本在写入。插入一行会抽出多个键，每个键都生成索引项。所以 PostgreSQL 默认 **`fastupdate = on`**，不把新项直接写进主结构，而是先堆在一个未排序的临时列表（**pending list**）里。

```mermaid
flowchart TB
  I["INSERT / UPDATE"] --> P["追加到 pending list<br/>未排序的临时列表"]
  P --> T{"超过 4 MB，或<br/>vacuum·autoanalyze·gin_clean_pending_list"}
  T -->|"否"| R["读取还要扫 pending list<br/>稍慢但可预测"]
  T -->|"是"| M["批量合并进主结构<br/>由某条查询承担这次合并"]
```

这种结构有两重代价。

- 列表里有项时，**读查询也要扫这个列表**。索引越大越亏。
- 列表超过 `gin_pending_list_limit`（默认 **4 MB**）就会合并，而这次合并可能不在后台，而是跑在**正在插入的前台查询**里。那一瞬间，单条查询会慢几十到几百毫秒。

结果是延迟分成两个峰（bimodal）。平时很快，每次越阈就慢一下。如果只有写集中的时段 p99 往上跳，就要怀疑这里。

```sql
-- 对延迟敏感的表：不用 pending list
ALTER INDEX events_payload_idx SET (fastupdate = off);
SELECT gin_clean_pending_list('events_payload_idx');   -- 清掉残留

-- 或者抬高阈值，减少前台合并的频率
ALTER INDEX events_payload_idx SET (gin_pending_list_limit = '16MB');
```

注意：关掉 `fastupdate` 只是让**之后的插入**不再走 pending list，已经堆着的项还在。关掉之后要用 `VACUUM` 或 `gin_clean_pending_list()` 清一次才有效果。而且关掉之后单次插入成本会上升。写入量极大的表，与其关掉，不如让 autovacuum 更积极地把合并推到后台。

PostgreSQL 18 可以并行创建 GIN 索引。如果当初在大 JSONB 列上建索引的时间是痛点，从这个版本起体感会不一样。

### 4.3 不该选 GIN 的场景

- **写入占主导的负载。** 每秒插入几千条的事件表上建 GIN，维护成本会超过检索收益。这类表应该只索引最近的数据（部分索引），旧数据用分区切出去。
- **需要有序结果。** GIN 不提供顺序，要 `ORDER BY` 就得另配 B-Tree 或排序。
- **选择性很低。** 几乎所有行都有同一个键时，GIN 什么也省不下来。
- **`LIKE '%词%'` 检索。** 那是 `pg_trgm` 的 `gin_trgm_ops`，不是列上的 GIN。

## 5. BRIN —— 对物理顺序的一次下注

BRIN（Block Range Index）不指向具体的行。它把表按几页一组切成**块范围**，每个范围只记录“这些页里的最小值、最大值”。索引因此比表小得多，代价是精度完全取决于物理布局。

```sql
CREATE INDEX CONCURRENTLY events_created_brin
  ON events USING BRIN (created_at)
  WITH (pages_per_range = 32, autosummarize = on);
```

`pages_per_range` 默认是 **128**。设小，摘要更密、能跳过的范围更多，但索引更大；设大，索引更小，但每个范围更宽、跳过效率下降。按 8KB 页算，128 页大约就是每 1MB 一个摘要。

`autosummarize` 默认 **off**。新的页范围在 vacuum 跑之前没有摘要，而没有摘要的范围在查询里过滤不掉任何东西。可以打开自动摘要，或者定期手动摘要。

```sql
SELECT brin_summarize_new_values('events_created_brin');
```

### 5.1 摘要索引的代价：lossy recheck

BRIN 是 **lossy** 的。摘要只能告诉你“这个范围里可能有匹配值”，具体行还要再确认。所以执行计划里会出现 `Recheck Cond`、`Rows Removed by Index Recheck`、`Heap Blocks: lossy=...`。

```
Bitmap Heap Scan on events
  Recheck Cond: ((created_at >= '2026-12-01'::date) AND (created_at < '2026-12-02'::date))
  Rows Removed by Index Recheck: 2431
  Heap Blocks: lossy=38
  Buffers: shared hit=41 read=312
```

`Rows Removed by Index Recheck` 不是故障，BRIN 本来就这么用。问题在于这个数字涨到**几十万**的时候：那时索引已经没在干活，实际比顺序扫描还慢。

### 5.2 相关系数崩掉之后

BRIN 只依赖一件事：值的顺序要和物理位置的顺序接近。这个相关性在统计视图里能直接看到。

```sql
SELECT attname, correlation
FROM pg_stats
WHERE schemaname = 'public' AND tablename = 'events' AND attname = 'created_at';
```

`correlation` 取值 -1 到 1，接近 1 说明值基本按物理顺序堆叠。经验值：**绝对值 0.9 以上**适合 BRIN，掉到 0.5 以下 BRIN 几乎没用。

```mermaid
flowchart TB
  B["BRIN 索引"] --> C{"pg_stats.correlation<br/>绝对值 0.9 以上"}
  C -->|"是"| D["范围摘要准确<br/>只读少量块"]
  C -->|"否"| E["摘要互相重叠<br/>lossy recheck 暴增"]
  E --> F["应对<br/>CLUSTER·REPACK 或换索引"]
```

破坏相关性最典型的就是回填。`UPDATE` 旧行时，MVCC 把新版本写到堆尾，索引里的值还留在旧位置。几次批量回填之后，时间列的值散落在整张表里，所有范围的最小值和最大值都互相重叠。

这时有三个选择。

- **重排物理顺序。** `CLUSTER` 会重写表并排序，从 PostgreSQL 19 起 `REPACK (CONCURRENTLY)` 可以在不阻塞读写的情况下做同样的事。流程写在[PostgreSQL 19 —— 从 REPACK 到 pg_plan_advice](/zh/posts/postgresql-19/)。
- **丢掉摘要重建。** 对值变化很大的范围，用 `brin_desummarize_range()` 清掉摘要让它重新摘要。
- **放弃 BRIN。** 更新频繁的表，B-Tree 才是对的。

BRIN 的一个好处是**不阻止 HOT**。摘要索引在 HOT 判定里被当作例外，值变了更新仍然是 HOT（2.3 节）。这也是它适合写入量大的 append-only 表的原因之一。

适用场景很明确：几乎不删行、按时间顺序堆叠的日志、事件、指标表，规模上亿，查询总是按时间范围切。反过来，用随机 UUID 做主键的表（相关性≈0）或更新频繁的表不要建。像 UUIDv7 这样按时间排序的键相关性很好，和 BRIN 很搭。

### 5.3 一眼看清选择标准

| 目的 | 索引 | 要确认什么 |
|---|---|---|
| 等值、范围、排序、唯一 | B-Tree | 列顺序（ESR），表达式是否按原样使用 |
| 多带回几个列 | B-Tree + `INCLUDE` | 该列是否频繁更新（HOT） |
| 只让一部分行更快 | 部分索引 | 查询是否蕴含谓词，是否被参数化 |
| JSONB、数组、全文 | GIN | 写入量、pending list、无法排序 |
| 大规模 append-only 时序 | BRIN | `pg_stats.correlation` |

## 6. 读懂 EXPLAIN (ANALYZE, BUFFERS)

### 6.1 先看什么

前面所有判断都要在执行计划上验证。先弄清版本差异会轻松不少。

- 从 PostgreSQL **18 起，`EXPLAIN ANALYZE` 自动包含 `BUFFERS`**。13～17 必须显式写 `EXPLAIN (ANALYZE, BUFFERS)`。
- PostgreSQL **19** 新增了 `IO` 选项。`EXPLAIN (ANALYZE, IO)` 能看到预取队列（平均、最大距离、队列容量）和发出的 I/O 请求（总请求数、平均大小、等待次数、平均并发数）。只能与 `ANALYZE` 同用，默认关闭。

看计划的顺序可以这样安排。

1. **找耗时最大的节点。** 不是树的最上层，而是 `actual time` 累加最大的节点。
2. **比估计行数和实际行数。** `rows=18` 而 `actual rows=20000`，说明规划器对数据判断错了，连接方式和扫描方式可能因此也错。
3. **看 `Rows Removed by Filter`。** 索引找到后又丢掉很多行，说明条件不在索引里。
4. **看 `Heap Fetches`、`Rows Removed by Index Recheck`、`Heap Blocks: lossy`。** 分别是 2.2 节和 5.1 节的问题。
5. **看 `Buffers` 的 `shared hit + shared read` 总和。** 这个数字比毫秒稳定：冷缓存和热缓存下时间能差几倍，块数不变。
6. **看 `temp read` / `temp written`。** 不为 0 说明排序或哈希超出内存落到了磁盘，去看 `work_mem`。

`UPDATE`、`DELETE`、`INSERT` 的计划也这样读。想在不真改数据的前提下测量，就用事务包住。

```sql
BEGIN;
EXPLAIN (ANALYZE, BUFFERS)
UPDATE orders SET status = 'PAID' WHERE id = 42;
ROLLBACK;
```

生产环境里用 `auto_explain` 把慢查询的计划写进日志更有用。越难复现的问题，当时的计划越是唯一的线索。

### 6.2 清理没用的索引和膨胀

索引不是免费的。每次 `INSERT` 和非 HOT 的 `UPDATE` 都付维护成本。所以要定期确认建过的索引真的在用。

```sql
SELECT schemaname, relname, indexrelname, idx_scan,
       pg_size_pretty(pg_relation_size(indexrelid)) AS size
FROM pg_stat_user_indexes
WHERE idx_scan = 0
ORDER BY pg_relation_size(indexrelid) DESC;
```

不要只看 `idx_scan = 0` 就删。先确认三件事。

- **统计是什么时候重置的。** 看 `pg_stat_database.stats_reset`。刚重置过，观测窗口太短。
- **这个索引是不是在支撑约束。** `UNIQUE`、`PRIMARY KEY` 索引即使扫描次数为 0 也在保证唯一性，不能删。
- **有没有跑得很少的查询在用它。** 每月一次的批处理，观测窗口至少得有一个月。

重复索引也很常见：同样的列组合只是顺序不同，或者多个索引共享同一前导列。

```sql
SELECT indexrelid::regclass AS index,
       indkey::int2[] AS columns,
       indnkeyatts AS key_columns
FROM pg_index
WHERE indrelid = 'orders'::regclass
ORDER BY indkey::int2[];
```

前导列被另一个索引覆盖的，往往可以被吸收。`(user_id)` 和 `(user_id, created_at DESC)` 同时存在时，前者是多余的。

膨胀的索引只会体积变大、扫描变慢。重建要不影响业务。

```sql
REINDEX INDEX CONCURRENTLY orders_user_created_idx;
```

`REINDEX INDEX CONCURRENTLY` 从 PostgreSQL 12 起就有；PostgreSQL 19 可以用 `REPACK (CONCURRENTLY)` 一起整理表和索引。删除时用 `DROP INDEX CONCURRENTLY`，但支撑 `UNIQUE`、`PRIMARY KEY` 约束的索引必须走 `ALTER TABLE ... DROP CONSTRAINT`，分区表上的索引也不能用它。完整流程在[零停机数据库迁移实战](/zh/posts/zero-downtime-schema-migration/)里。

## 7. 小结 —— 索引是在制造选项

1. **列顺序按 ESR 定。** 等值 → 排序 → 范围。等值列之间的顺序几乎不影响性能，把排序或范围列放到前面，后面的条件就掉进 `Filter`。PG 18 的 skip scan 是安全网，不是设计原则。
2. **被函数包住的列，先改查询。** 能改成范围条件就没必要建索引。表达式索引只在表达式完全一致时生效，而且每次写入都要重新计算。
3. **`INCLUDE` 是为读服务的工具，把更新列放进去会毁掉 HOT。** `INCLUDE` 列和部分索引的谓词列都参与 HOT 判定。看 `n_tup_hot_upd`，必要时用 `fillfactor` 腾出空间。
4. **`Index Only Scan` 只有在 `Heap Fetches` 接近 0 时才有收益。** Visibility Map 只有 vacuum 会立位，任何改页操作都会清位。有长事务开着，索引做得再好也没用。
5. **部分索引要求谓词原样出现在查询里。** 参数传进来的值无法蕴含谓词，计划转成通用计划的时点就可能丢掉索引。
6. **选 GIN 之前先算写入成本。** `fastupdate` 的 pending list 同时影响读和延迟，越过 `gin_pending_list_limit`（4 MB）会把前台合并拉进查询。对延迟敏感的表关掉，写入多的表则把合并推到后台。
7. **BRIN 是对相关系数的一次下注。** 只有 `pg_stats.correlation` 的绝对值在 0.9 附近才有效，回填打乱顺序后 `Rows Removed by Index Recheck` 会爆掉。它不阻止 HOT，这是实实在在的好处。
8. **建好的索引要用 EXPLAIN 和统计视图验证。** 用块数比较，定期看 `idx_scan` 和重复索引，膨胀用 `REINDEX ... CONCURRENTLY` 整理。

索引不是让查询变快的东西，而是给规划器**选项**的东西。选项再好，规划器不选也不会发生什么；就算选了，写入侧也要付代价。所以建完索引之后要做的事归结成一句：**用 EXPLAIN 确认那个选项真的被用上，用统计确认写入成本还能承受。** 这两件做到了，索引带来的性能就只等于你需要的部分，而不是你加了多少就多快。
