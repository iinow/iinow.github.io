---
layout: post
title: "PostgreSQL 19 — 从 REPACK 到 pg_plan_advice，生产环境真正用得上的变化"
summary: "PostgreSQL 19 于 2026 年 11 月 19 日正式发布。REPACK 合并了 VACUUM FULL 和 CLUSTER，而 REPACK (CONCURRENTLY) 在不阻塞读写的情况下整理表；pg_plan_advice 与 pg_stash_advice 不用 hint 扩展就能稳住执行计划；EXPLAIN (ANALYZE, IO) 让异步 I/O 可见；WAIT FOR LSN 在备库上实现 read-your-writes；INSERT ... ON CONFLICT DO SELECT 一次往返完成 get-or-create。本文用代码和表格整理生产中可以直接用的部分，以及升级前必须确认的问题：io_workers 被移除、JIT 默认关闭、max_locks_per_transaction 翻倍。"
image: /img/og/postgresql-19-zh.png
image_alt: "PostgreSQL 19 — 从 REPACK 到 pg_plan_advice，生产环境真正用得上的变化"
category: 开发
lang: zh
ref: postgresql-19
permalink: /zh/posts/postgresql-19/
---

<dl class="facts">
  <div><dt>发布日期</dt><dd>2026.11.19</dd></div>
  <div><dt>在线整理</dt><dd>REPACK<small> CONCURRENTLY</small></dd></div>
  <div><dt>计划控制</dt><dd>pg_plan<small>_advice</small></dd></div>
  <div><dt>升级注意</dt><dd>3<small>项</small></dd></div>
</dl>

## 这次发布该看哪里

PostgreSQL 19 于 2026 年 11 月 19 日正式发布。发布说明不必从头读到尾，**真正会改变线上服务决策的**只有下面六件事。

| 变化 | 会带来什么 | 本文 |
|---|---|---|
| `REPACK` · `REPACK (CONCURRENTLY)` | 合并 `VACUUM FULL` 与 `CLUSTER`，后者不阻塞读写 | 1 章 |
| `pg_plan_advice` · `pg_stash_advice` | 不强制计划，而是**限制选择范围**来稳住计划 | 2 章 |
| `EXPLAIN (ANALYZE, IO)` | 看到异步 I/O 队列与请求大小 | 3 章 |
| `WAIT FOR LSN` | 备库上的 read-your-writes | 4 章 |
| `INSERT ... ON CONFLICT DO SELECT` | get-or-create 一次往返完成 | 5 章 |
| 优化器与执行器改进 | `NOT IN` → anti join、连接前聚合、外键检查约 2 倍 | 6 章 |

```mermaid
flowchart LR
  A["升级到 19"] --> B{"现在哪里疼"}
  B -->|"表膨胀了"| C["REPACK<br/>(CONCURRENTLY)"]
  B -->|"计划乱跳"| D["pg_plan_advice<br/>pg_stash_advice"]
  B -->|"怀疑 I/O 等待"| E["EXPLAIN<br/>(ANALYZE, IO)"]
  B -->|"复制延迟后读"| F["WAIT<br/>FOR LSN"]
  B -->|"都没有"| G["只做升级<br/>(7 章清单)"]
```

## 1. REPACK — 不中断地整理表

过去要回收死元组并把磁盘还给操作系统，用 `VACUUM FULL`；要按索引顺序重排行，用 `CLUSTER`。名字容易混淆，而且**两者都会持有 `ACCESS EXCLUSIVE` 锁直到结束。** 一张 100GB 的表，这段时间里所有访问它的查询都在排队。

19 把两者合并为 `REPACK`，旧命令为兼容而保留。

```sql
-- 整理膨胀的表
REPACK orders;

-- 按索引顺序重排（即过去的 CLUSTER）
REPACK orders USING INDEX orders_created_at_idx;

-- 整理后顺便更新统计信息并输出进度
REPACK (ANALYZE, VERBOSE) orders (created_at);

-- 在线执行：不阻塞读写
REPACK (CONCURRENTLY) orders USING INDEX;
```

重点是 `REPACK (CONCURRENTLY)`：大部分工作在 `SHARE UPDATE EXCLUSIVE` 锁下进行，**只在交换文件的最后一刻**获取 `ACCESS EXCLUSIVE`。

```mermaid
sequenceDiagram
  participant S as REPACK (CONCURRENTLY)
  participant T as 目标表
  participant O as 其他会话
  S->>T: SHARE UPDATE EXCLUSIVE<br/>开始复制到新文件
  O->>T: INSERT · UPDATE · DELETE 照常进行
  S->>S: 通过逻辑解码收集变更
  S->>S: 把收集到的变更应用到新文件
  S->>T: ACCESS EXCLUSIVE（短暂）
  Note over S,T: 交换文件后释放锁
  O->>T: 照常读写
```

为什么不上锁也能保持一致？执行期间的变更通过**逻辑解码收集**，先应用到新文件，然后才申请 `ACCESS EXCLUSIVE`。拿到锁后再扫一遍剩余变更并交换文件。因此加锁时间与**等锁期间堆积的变更量**成正比，通常很短。

### 什么时候用哪个

| 命令 | 做什么 | 锁 | 磁盘 |
|---|---|---|---|
| `VACUUM` | 把死元组空间标记为可复用 | `SHARE UPDATE EXCLUSIVE` | 文件大小不变 |
| `VACUUM FULL` | 写入新文件 | `ACCESS EXCLUSIVE`（全程） | 表 + 索引大小的余量 |
| `CLUSTER` | 按索引顺序重写 | `ACCESS EXCLUSIVE`（全程） | 同上 |
| `REPACK` | 上述两者合并 | `ACCESS EXCLUSIVE`（全程） | 同上 |
| `REPACK (CONCURRENTLY)` | 大部分 `SHARE UPDATE EXCLUSIVE`，只锁交换 | 几乎不阻塞 | 同上 + 变更 + 排序文件 |

### 找出值得整理的表

`n_dead_tup` 是上次 `VACUUM`·`ANALYZE` 时的估算值，因此用来**排顺序**，不要当绝对值看。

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

`dead_pct` 高、体积又大的表是候选。不过**更新频繁的表即使健康也会积累死元组**，把 `fillfactor` 调低的表更是如此。不要每天跑 `REPACK`，而是先确认一两次整理后效果是否持续，再决定。

### `CONCURRENTLY` 的条件与坑

这是生产里真正会绊倒人的地方。

| 条件 | 内容 |
|---|---|
| 必须是表 | 物化视图、分区父表、`UNLOGGED` 表、系统目录、TOAST 表都不行 |
| 需要主键和基于索引的 replica identity | 逻辑解码收集变更所需，没有就用不了 `CONCURRENTLY` |
| 不能在事务块内 | 在 `BEGIN` 中执行会报错 |
| 需要复制槽 | 最多占用 `max_repack_replication_slots`（默认 **5**），只能在启动时修改 |
| 存在无效索引会被拒绝 | 先清掉失败的 `CREATE INDEX CONCURRENTLY` 残留 |
| 并发变更上限 | 执行期间其他会话更新或删除超过约 **1.04 亿行**就会失败 |
| 与 DDL 竞争 | 执行期间其他事务对该表做 DDL 可能导致失败 |
| 磁盘余量 | 表 + 索引大小；若 `USING INDEX` 变成排序，还需要与表等大的临时文件 |

文档里还有最重要的一句警告：

> `REPACK` with the `CONCURRENTLY` option is not MVCC-safe. After the repacking transaction commits, the table will appear empty to concurrent transactions, if they are using a snapshot taken before repacking started.

**在整理开始前就取过快照的事务，整理结束后会把该表看成空表。** 如果有两小时的批处理或报表事务正在运行，它的结果会静悄悄地变成空。不上锁的代价是：**锁曾经帮你挡住的那些事故也一起消失了。** 所以执行前先查 `pg_stat_activity`。

```sql
SELECT pid, state, now() - xact_start AS xact_age, left(query, 60) AS query
FROM pg_stat_activity
WHERE xact_start IS NOT NULL
  AND now() - xact_start > interval '10 minutes'
ORDER BY xact_start;
```

进度可以在 `pg_stat_progress_repack` 里看。

```sql
SELECT pid, phase, heap_blks_total, heap_blks_scanned,
       round(100.0 * heap_blks_scanned / nullif(heap_blks_total, 0), 1) AS pct
FROM pg_stat_progress_repack;
```

### 操作流程

```sql
-- 1) 确认空闲空间与无效索引
SELECT pg_size_pretty(pg_total_relation_size('orders')) AS needs_at_least;
SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid AND indrelid = 'orders'::regclass;

-- 2) 在没有长事务的时间窗内
SET maintenance_work_mem = '1GB';
REPACK (CONCURRENTLY, VERBOSE) orders USING INDEX;

-- 3) 更新统计信息（REPACK (ANALYZE) 仅支持单个非分区表）
ANALYZE orders;
```

`REPACK` 也会推进 `relfrozenxid`，但它**不是防止事务 ID 回卷的手段**：它要重写全部内容，比 `VACUUM` 慢得多，在繁忙的表上 `CONCURRENTLY` 还可能在完成大部分工作后失败。回卷防护依旧是 `VACUUM`。

## 2. pg_plan_advice — 不用 hint 扩展稳住计划

数据分布一变，计划就可能突然变差。过去的选择是用 `pg_hint_plan` 扩展，或者在会话里钉死 `enable_seqscan = off` 之类的 GUC。前者运维负担大，后者**修好一条查询的同时毁掉十条。**

19 给出了第三条路：`pg_plan_advice`。它不是**命令**优化器，而是**限制它的选择**。

```sql
LOAD 'pg_plan_advice';   -- 或 shared_preload_libraries / session_preload_libraries

EXPLAIN (COSTS OFF, PLAN_ADVICE)
SELECT o.id, o.total, c.name
FROM orders o JOIN customers c ON c.id = o.customer_id
WHERE o.created_at >= now() - interval '1 day';
```

输出末尾会用**一句话**描述所选计划。

```
 Generated Plan Advice:
   JOIN_ORDER(o c)
   HASH_JOIN(c)
   SEQ_SCAN(o)
   INDEX_SCAN(c customers_pkey)
   NO_GATHER(o c)
```

只留下你需要的部分，放进 `pg_plan_advice.advice`。

```sql
SET pg_plan_advice.advice = 'JOIN_ORDER(o c)';

EXPLAIN (COSTS OFF) SELECT ...;
```

结果里会带上 `Supplied Plan Advice: JOIN_ORDER(o c) /* matched */`。每条建议都会报告是否完全生效、部分生效（`/* partially matched */`）还是没生效，省下“我加了 hint 怎么没变”的时间。

| 标签 | 控制什么 |
|---|---|
| `JOIN_ORDER(a b c)` | 连接顺序 |
| `HASH_JOIN` · `MERGE_JOIN` · `NESTED_LOOP` | 连接方式 |
| `SEQ_SCAN` · `INDEX_SCAN(t idx)` · `INDEX_ONLY_SCAN(t idx)` · `BITMAP_HEAP_SCAN` | 扫描方式 |
| `NO_GATHER`（以及并行相关标签） | 并行化 |
| `DO_NOT_SCAN` | 让某个对象不出现在最终计划中 |

### 关键在于“限制”而非“强制”

`pg_plan_advice` 内部是告诉核心优化器**不要做什么**，从而收窄选择空间。所以无论怎么写，**核心优化器原本不会考虑的计划也不会出现。**

- 建议永远不会让计划生成失败。
- 写入不可能实现的建议，会产生带 `Disabled: true` 的节点，**比不加建议还差**。
- 例如对 `SELECT * FROM some_table` 无法强制使用索引，因为优化器在计算代价之前就判定索引无意义。

所以顺序是：**先测清为什么慢，只对风险大的查询加建议，标签尽量少。**

### pg_stash_advice — 按查询 ID 自动应用

`pg_plan_advice.advice` 是会话级的。要覆盖整个应用，用 `pg_stash_advice`：把**查询 ID → 建议字符串**的映射放在共享内存里，规划该查询时自动应用。

```sql
-- 1) 服务器设置（需要重启）
--    shared_preload_libraries = 'pg_stash_advice'
--    pg_stash_advice.stash_name = 'prod'

CREATE EXTENSION pg_stash_advice;

-- 2) 查看查询 ID：EXPLAIN VERBOSE 会输出 Query Identifier
EXPLAIN (VERBOSE, COSTS OFF) SELECT ...;

-- 3) 保存建议
SELECT pg_create_advice_stash('prod');
SELECT pg_set_stashed_advice('prod', 1234567890123456789, 'JOIN_ORDER(o c)');

-- 4) 指定应用范围（全局、数据库或角色）
ALTER DATABASE shop SET pg_stash_advice.stash_name = 'prod';
```

| 需要知道的 | 内容 |
|---|---|
| 生效时机 | **只在生成计划时。** 已缓存的计划不会被追溯修改 |
| 持久化 | 默认写入磁盘（`pg_stash_advice.persist`，数据目录下的 `pg_stash_advice.tsv`） |
| 查询 ID | 需要开启 `compute_query_id`；设为 `auto` 时加载模块即自动开启 |
| 安全 | 只有超级用户（或被授权者）能修改建议库，但**任何用户都能设置 `stash_name` 看到内容** —— 不要放敏感信息 |
| 开销 | 应用建议本身有规划开销，即使计划没变；只用在必要之处 |

## 3. EXPLAIN (ANALYZE, IO) — 看异步 I/O 是否真的在工作

18 引入的异步 I/O（AIO）在 19 里更加自动。`EXPLAIN` 新增了查看它是否真的在起作用的选项。

```sql
EXPLAIN (ANALYZE, BUFFERS, IO)
SELECT id, status FROM orders WHERE created_at >= now() - interval '1 day';
```

`IO` 会为每个扫描节点报告**预读队列**（平均与最大距离、容量）和**已发出的 I/O 请求**（总数、平均请求大小、I/O 等待次数、平均并发数）。它必须与 `ANALYZE` 一起使用，文本格式下只打印非零值。

```sql
-- 用 auto_explain 自动附加到慢查询
-- auto_explain.log_min_duration = '500ms'
-- auto_explain.log_analyze = on
-- auto_explain.log_io = on
```

服务端设置也变了。

| 设置 | 18 | 19 |
|---|---|---|
| `io_method` | `worker` / `io_uring` / `sync` | 相同（默认 `worker`） |
| I/O 工作进程数 | `io_workers` | `io_min_workers`（默认 2）到 `io_max_workers`（默认 8）**自动调整** |
| 工作进程回收 | — | `io_worker_idle_timeout`（默认 1 分钟）、`io_worker_launch_interval`（默认 100ms） |
| 合并 I/O 大小 | `io_combine_limit` | 相同（默认 128kB，上限由 `io_max_combine_limit` 决定） |

**`io_workers` 已被移除。** 如果 18 时调过它并留在 `postgresql.conf` 里，19 会因为这个不存在的参数启动失败。删掉它，改用 `io_min_workers` / `io_max_workers`。

## 4. WAIT FOR LSN — 备库上的 read-your-writes

写主库、读副本的架构里总会出现：**刚写的行在副本上读不到。** 过去的做法是把 `pg_current_wal_lsn()` 带回应用，轮询比较 `pg_last_wal_replay_lsn()`。

19 把这段等待搬进了服务器。

```sql
-- 在主库写完时记下 LSN，
-- 然后在副本会话里等到那个位点
WAIT FOR LSN '0/3A2B1C8'
  WITH (MODE 'standby_replay', TIMEOUT '2s', NO_THROW);
-- success | timeout | not in recovery
```

| 选项 | 含义 |
|---|---|
| `MODE 'standby_replay'`（默认） | 等到重放完成；之后 `pg_last_wal_replay_lsn()` 不小于目标 |
| `MODE 'standby_flush'` | 等到刷入磁盘（尚未应用） |
| `MODE 'standby_write'` | 等到写入 OS 缓冲（持久性较弱） |
| `MODE 'primary_flush'` | 等到主库刷盘 |
| `TIMEOUT '2s'` | 毫秒数或带单位的字符串；为 0 时无限等待 |
| `NO_THROW` | 超时或被提升时以**状态字符串**返回，而不是抛错 |

`NO_THROW` 在生产里很重要。不加它，超时就是错误，事务必须回滚；加了它，就**必须检查返回值**。`not in recovery` 表示你在主库上执行，或者等待期间发生了提升（时间线变了，要重新判断目标 LSN 是否还有意义）。

有几个必须记住的限制。

- **必须是顶层命令。** 不能在函数、存储过程或 `DO` 块中执行。
- **不能在取过快照之后执行。** 在 `REPEATABLE READ`、`SERIALIZABLE` 中也只有在第一条取快照的语句**之前**才行。
- **会话持有锁时会被拒绝**（备库模式），因为该锁可能挡住重放，而这种循环死锁检测看不见。
- **LSN 是字符串字面量。** 在应用里拼接时请校验格式（`^[0-9A-F]+/[0-9A-F]+$`）。

模式如下：

```sql
-- 主库
INSERT INTO orders (...) VALUES (...) RETURNING id, pg_current_wal_lsn() AS lsn;

-- 副本（事务之外，且在任何其他查询之前）
WAIT FOR LSN '0/3A2B1C8' WITH (MODE 'standby_replay', TIMEOUT '1s');
SELECT * FROM orders WHERE id = 42;
```

## 5. INSERT ... ON CONFLICT DO SELECT — 一次往返完成 get-or-create

`ON CONFLICT DO NOTHING RETURNING` 不会返回冲突的那一行，所以 get-or-create 总是两次往返。

```sql
INSERT INTO users (email, name) VALUES ('a@example.com', 'A')
ON CONFLICT (email) DO NOTHING
RETURNING id;          -- 冲突时返回 0 行

SELECT id FROM users WHERE email = 'a@example.com';   -- 第二次往返
```

而如果中间有其他会话删掉了那一行，第二次还会查不到。19 会当场返回冲突行。

```sql
INSERT INTO users (email, name) VALUES ('a@example.com', 'A')
ON CONFLICT (email) DO SELECT
RETURNING id, email, name;
```

`RETURNING` 可以省略，用来只取需要的列。还能加锁。

```sql
-- 有就加锁读出，没有就插入
INSERT INTO counters (name, value) VALUES ('visits', 1)
ON CONFLICT (name) DO SELECT FOR UPDATE
RETURNING value;
```

```mermaid
flowchart LR
  A["get-or-create"] --> B{"18 及更早"}
  A --> C{"19"}
  B --> B1["INSERT ... DO NOTHING<br/>RETURNING"]
  B1 --> B2["0 行则<br/>再 SELECT"]
  B2 --> B3["两次往返<br/>中间被删就失败"]
  C --> C1["INSERT ... DO SELECT<br/>RETURNING"]
  C1 --> C2["一次往返<br/>可锁定现有行"]
```

权限多了一项：`DO SELECT` 需要对表有 **`SELECT`** 权限，使用 `FOR UPDATE` / `FOR SHARE` 时还需要至少一列的 `UPDATE` 权限。只用过 `DO NOTHING` 的服务可能在发布时遇到权限错误，上线前确认一下。

## 6. 悄悄变好的部分

不改代码也会变快的地方。

| 什么 | 19 的变化 |
|---|---|
| `NOT IN` | 无 NULL 时转换为 `ANTI JOIN` |
| `LEFT JOIN` | 更多情况转换为 `ANTI JOIN`，内侧唯一时还能用 `Memoize` |
| 聚合 | 能在连接**前**聚合的就提前（eager aggregation） |
| 外键检查 | 改进后批量 INSERT 在测试中约快 2 倍 |
| `COPY FROM` | 文本、CSV 输入使用 SIMD |
| `COPY TO` | 支持 **JSON 输出**（`FORCE_ARRAY` 输出单个数组），可直接导出分区表 |
| `NOTIFY` | 只唤醒监听该通知的后端（以前大多会被唤醒） |
| TOAST 压缩 | 默认 `pglz` → **`lz4`**（`wal_compression = on` 也会选择最优方式） |
| 表扫描 | 读取时把页面标记为 all-visible，后续 `VACUUM` 工作变少 |
| `EXPLAIN` | 显示 `Memoize` 缓存估算，`ANALYZE` 附带 WAL full-page 字节数 |

开发便利也多了一点：`lead()`、`lag()`、`first_value()`、`last_value()`、`nth_value()` 支持 **`IGNORE NULLS`**；`random()` 的日期与时间戳版本；无符号 64 位 `oid8`；`jsonpath` 字符串方法（`lower()`、`replace()`、`split_part()` 等）；`bytea` ↔ `uuid` 转换。

## 7. 升级前要确认的事

用 `pg_upgrade` 迁移的话，先看这张表。最麻烦的是**配置文件和监控查询**会在无声中坏掉。

| 项目 | 19 的变化 | 要做什么 |
|---|---|---|
| `io_workers` | **已移除** | 换成 `io_min_workers` / `io_max_workers`；留在配置里会导致启动失败 |
| JIT | **默认关闭** | 只有大量分析查询的系统才设 `jit = on` |
| `md5` 认证 | 即使成功也告警 | 迁移到 SCRAM |
| RADIUS | **已移除** | 改用其他认证方式 |
| `standard_conforming_strings` | 恒为 `on` | 带反斜杠转义的旧转储要用 19 的 `pg_dump` 重新导出 |
| `max_locks_per_transaction` | 默认 64 → **128** | 锁槽分配改变，想保持原来的容量要把值翻倍 |
| `btree_gist` 的 `inet`/`cidr` 索引 | 默认 opclass 变更 | 存在这类索引时 **`pg_upgrade` 会拒绝** —— 先清理 |
| 名称含 CR/LF | 禁止 | 调整数据库、角色、表空间名称（升级会被拒绝） |
| `sync_error_count` | 改名为 `sync_table_error_count` | 修改监控查询 |
| 等待事件 `BUFFERPIN` / `BufferPin` | 改名为 `BUFFER` / `BufferCleanup` | 修改看板和告警规则 |
| `log_lock_waits` | **默认开启** | 日志量可能增加，必要时连同 `deadlock_timeout` 一起调 |
| TOAST 压缩 | 新列开始用 `lz4` | 已有列保持原方式（要改就得重写） |
| `MULE_INTERNAL` 编码 | 已移除 | 换编码导出再导入 |
| 全文检索 · `pg_trgm` | 区域设置处理变化 | `pg_upgrade` 后对这些索引 `REINDEX`，并重算已存的 `tsvector` |

整理成清单：

1. 从 `postgresql.conf` 里删掉被移除的参数（`io_workers`）。
2. 在 18 和 19 上分别 `SHOW ALL` 做 diff，默认值变化的项目（JIT、`log_lock_waits`、`max_locks_per_transaction`、TOAST 压缩）会在这里显现。
3. 先用 `pg_upgrade --check` 查出拒绝条件（名称含 CR/LF、`btree_gist` inet/cidr）。
4. 修改使用等待事件和视图列名的看板与告警。
5. 升级后执行 `ANALYZE`，并对最重要的十条查询比较升级前后的 `EXPLAIN (ANALYZE, BUFFERS)`。

## 小结

```mermaid
flowchart LR
  A["升级到 19"] --> B["整理配置与监控<br/>（io_workers、事件名）"]
  B --> C["用 REPACK (CONCURRENTLY)<br/>整理膨胀的表"]
  C --> D["只对计划不稳的查询<br/>用 pg_stash_advice"]
  D --> E["用 EXPLAIN (ANALYZE, IO)<br/>确认 I/O"]
  E --> F["副本读取用<br/>WAIT FOR LSN"]
```

- **`REPACK (CONCURRENTLY)`** 不锁表就能整理，但如果存在长时间未结束的事务，那个事务会看到表**是空的**。执行前先看 `pg_stat_activity`。
- **`pg_plan_advice` / `pg_stash_advice`** 不强制计划，而是收窄选择。核心优化器没考虑过的计划不会出现，不可能实现的建议反而可能让计划更差。
- **`WAIT FOR LSN`** 在服务器内部解决备库 read-your-writes。作为事务的第一条语句执行，用 `NO_THROW` 时要检查返回值。
- **`INSERT ... ON CONFLICT DO SELECT`** 把 get-or-create 降到一次往返，需要 `SELECT` 权限。
- 升级中悄悄坏掉的通常是**配置文件和监控查询**。先确认 `io_workers` 移除、JIT 默认值、`max_locks_per_transaction` 翻倍、等待事件改名。
