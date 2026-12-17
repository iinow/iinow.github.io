---
layout: post
title: "PostgreSQL分区与数据保留实战设计：RANGE、Pruning、DETACH CONCURRENTLY与pg_partman"
summary: "用RANGE分区替代DELETE来做数亿行日志的保留：唯一约束的限制、Pruning悄悄失效的条件、ATTACH与DETACH CONCURRENTLY的锁级别、DEFAULT分区的陷阱，以及pg_partman 5.x的保留策略。"
image: /img/og/postgresql-partitioning-retention-design-zh.png
image_alt: "PostgreSQL分区与数据保留实战设计：RANGE、Pruning、DETACH CONCURRENTLY与pg_partman"
category: 开发
lang: zh
ref: postgresql-partitioning-retention-design
permalink: /zh/posts/postgresql-partitioning-retention-design/
---

<dl class="facts">
  <div><dt>分区方式</dt><dd>RANGE</dd></div>
  <div><dt>裁剪</dt><dd>on</dd></div>
  <div><dt>ATTACH锁</dt><dd>SUE</dd></div>
  <div><dt>pg_partman</dt><dd>5.x</dd></div>
</dl>

## “凌晨三点的DELETE一直跑到了早饭时间”

事件日志表有 8 亿行、1.4TB。保留策略只有一行代码。

```sql
DELETE FROM event_log WHERE created_at < now() - interval '90 days';
```

每天 03:00 作为批任务运行，后来某天开始要跑 2 小时 40 分钟。删除完成了，磁盘却没有变小。`DELETE` 只是把行标记为已删除、让页面可以被复用，并不会把空间还给操作系统。期间 autovacuum 跟不上，表和索引膨胀，磁盘使用率升到 92%。

慌忙执行 `VACUUM FULL` 反而更糟。重写整张表期间会持有 `ACCESS EXCLUSIVE` 锁，读和写一起停住。在讨论 [PostgreSQL 19 的 REPACK](/zh/posts/postgresql-19/) 这类在线重写手段之前，我们得出的结论是：**删除机制本身必须换掉。**

本文是那之后的落地设计。对于「只增不减、从最旧开始丢」的表——日志、事件、Outbox——说明分区为什么能替代 `DELETE`，以及真正上线后必然遇到的四个坑：**主键与唯一约束**、**裁剪悄悄失效的条件**、**新增与分离分区的锁级别**、**DEFAULT 分区的双刃剑**。依据是 PostgreSQL 18 文档与 pg_partman 5.x 文档。同类表上常见的 Outbox 实现见[Transactional Outbox 模式](/zh/posts/transactional-outbox-pattern/)，分区内索引设计见[PostgreSQL 索引实战设计](/zh/posts/postgresql-index-design/)，DDL 安全性整体见[零停机模式迁移](/zh/posts/zero-downtime-schema-migration/)。

## 1. DELETE 删的是行，分区删的是表

### 1.1 DELETE 为什么一直在付代价

在 MVCC 下，`DELETE` 会写入新的行版本，把旧版本留成 dead tuple。8 亿行里删 3 千万行就产生 3 千万个 dead tuple，要让这些空间可复用，`VACUUM` 必须扫过这些页面。三个问题叠加在一起。

1. **VACUUM 只是把空间标记为可复用，文件大小不会缩。** 表和索引文件保持原样，磁盘占用持续上升。
2. **真正归还空间需要重写。** `VACUUM FULL`（或 PostgreSQL 19 的 `REPACK`）重写整张表期间长时间持有强锁。为了保留策略每晚付这个代价并不现实。
3. **索引跟着一起膨胀。** 指向已删除行的索引条目留在原地，扫描变贵，最终还要[重建索引](/zh/posts/postgresql-index-design/)。

分区的删除单位不同。用 `DROP TABLE` 摘掉一个过期分区，几亿行数据在毫不知情的情况下消失，一行都不会被单独处理。官方文档的原话是：

> This can very quickly delete millions of records because it doesn't have to individually delete every record. Note however that the above command requires taking an ACCESS EXCLUSIVE lock on the parent table.

关键不是速度，而是**锁的性质**。`DELETE` 长时间持有轻锁，摘分区则极短时间持有强锁；而第 4 章的 `DETACH PARTITION CONCURRENTLY` 能把这一锁级别再降一档。

```mermaid
flowchart TD
  A["清理超过90天的数据"] --> B{"删什么"}
  B -->|"按行DELETE"| C["dead tuple堆积"]
  C --> D["VACUUM只复用空间<br/>文件大小不变"]
  D --> E["膨胀与索引过大"]
  E --> F["VACUUM FULL或REPACK<br/>强锁与整体重写"]
  B -->|"按分区"| G["DROP TABLE<br/>或DETACH"]
  G --> H["元数据操作<br/>不触碰任何行"]
  H --> I["空间立即回收<br/>无VACUUM负担"]
```

### 1.2 分区不是越多越好

第一个诱惑是切得很细。但每个分区都要让规划器生成计划节点，而**任何访问该分区的会话都会把它的元数据读进本地内存**。文档说规划器处理「a few thousand partitions」还算可以，同时警告：裁剪后剩下的分区越多，计划时间与内存越高，且会话内存会随时间明显增长。

锁也一样。在执行初始化阶段被裁剪掉的分区，在执行开始时仍然会被加锁，而且锁是按分区逐个消耗的。

> The default, 64, has historically proven sufficient, but you might need to raise this value if you have queries that touch many different tables in a single transaction, e.g. query of a parent table with many children.

实践中**按天 90~180 个、按月 24~36 个**比较稳妥。按天保留三年就超过 1000 个，保留周期长时把间隔放大到月更安全。「分区越多查询越快」只在裁剪生效时成立。

## 2. 分区键与主键、唯一约束——没有全局唯一索引

### 2.1 所有唯一约束都必须包含分区键

这是迁移时撞上的第一堵墙。PostgreSQL 不支持跨分区的**全局唯一索引**。每个分区的索引只能保证该分区内的唯一性，因此结构本身无法阻止不同分区之间的重复。文档的规定是：

> To create a unique or primary key constraint on a partitioned table, the partition keys must not include any expressions or function calls and the constraint's columns must include all of the partition key columns.

原来的 `PRIMARY KEY (id)`、`UNIQUE (event_id)` 无法照搬。三条出路。

| 变更前 | 变更后 | 代价 |
|---|---|---|
| `PRIMARY KEY (id)` | `PRIMARY KEY (created_at, id)` | 只按 `id` 查询无法裁剪 |
| `UNIQUE (event_id)` | `UNIQUE (created_at, event_id)` | 同一 `event_id` 可能落在不同分区 |
| `id` 内含时间 | 用 UUIDv7 或 TSID 作 `id` | 需更换生成器、注意存储体积 |

第三条在实战中最干净。PostgreSQL 18 内置 `uuidv7()`，还可以用参数平移时间戳（`uuidv7(interval '1 day')`）；配套的 `uuid_extract_timestamp()` 能从值里取回时间，于是「这一行属于哪个分区」只靠 `id` 就能说明。生成与解析可以在 [UUID v7 工具](/zh/online/uuid-v7/)里直接试用。

```sql
CREATE TABLE event_log (
    id          uuid        NOT NULL DEFAULT uuidv7(),
    created_at  timestamptz NOT NULL DEFAULT now(),
    tenant_id   bigint      NOT NULL,
    kind        text        NOT NULL,
    payload     jsonb       NOT NULL,
    PRIMARY KEY (created_at, id)          -- 分区键必须包含在主键中
) PARTITION BY RANGE (created_at);

CREATE TABLE event_log_2026_12_17
    PARTITION OF event_log
    FOR VALUES FROM ('2026-12-17 00:00+09') TO ('2026-12-18 00:00+09');
```

### 2.2 索引建在父表上继承下去——但不能用 CONCURRENTLY

建在父表上的索引会自动应用到所有已存在的分区，也会自动建到以后新增的分区上。也可以让个别分区拥有额外索引或不同的 `TABLESPACE`。

问题在于**分区表不支持 `CREATE INDEX CONCURRENTLY`**。在线上的大表直接执行会长时间持锁。文档给出的替代流程分三步。

```sql
-- 1) 只在父表上建一个INVALID状态的索引（不会应用到分区）
CREATE INDEX CONCURRENTLY ON ONLY event_log (tenant_id, created_at DESC);

-- 2) 在每个分区上用CONCURRENTLY单独创建
CREATE INDEX CONCURRENTLY event_log_2026_12_17_tenant_idx
    ON event_log_2026_12_17 (tenant_id, created_at DESC);

-- 3) 挂到父索引上（全部挂完后父索引自动变为VALID）
ALTER INDEX event_log_tenant_id_created_at_idx
    ATTACH PARTITION event_log_2026_12_17_tenant_idx;
```

`UNIQUE`、`PRIMARY KEY` 约束也能用同样的办法：先在各分区建约束（会隐式建索引），再用 `ALTER INDEX ... ATTACH PARTITION` 挂接。

### 2.3 不要把分区键包在函数里

因为约束的限制，人们会想改用 `date_trunc('day', created_at)` 这类表达式作分区键。但**分区键包含表达式或函数调用时，根本无法创建唯一约束和主键**，而且对裁剪也不利。pg_partman 5.5.1 的变更记录里就有这样一条：某个 UUIDv7 分区集的时间编码函数是 `VOLATILE`，导致裁剪被阻断、每个子表都被扫描，改成 `IMMUTABLE`、`PARALLEL SAFE` 后才修好。原则是：分区键**保持原始列、类型统一**。

## 3. 裁剪看的是边界，不是索引

### 3.1 只靠约束排除分区

`enable_partition_pruning` 默认是 `on`。要点在于它只依据分区边界（约束）工作，与索引无关。

> Note that partition pruning is driven only by the constraints defined implicitly by the partition keys, not by the presence of indexes. Therefore it isn't necessary to define indexes on the key columns.

所以即使 `created_at` 上没有索引，只要条件写成 `WHERE created_at >= ...`，也只会保留需要的分区。反过来，索引再好，**只要条件与分区边界对不上，所有分区都会被扫描**。

裁剪发生在三个时点，验证方式各不相同。

| 时点 | 何时 | `EXPLAIN` 里看到什么 |
|---|---|---|
| 计划时 | 常量字面量条件 | 被排除的分区不在计划中 |
| 执行初始化 | `PREPARE` 或执行时才确定的参数 | `Subplans Removed: N` |
| 执行中 | 连接内层参数等执行中变化的值 | `(never executed)`、`loops` |

执行初始化阶段有一个真实的坑。

> It's important to note that any partitions removed by the partition pruning done at this stage are still locked at the beginning of execution.

一条 `PREPARE` 查询即使只读 200 个分区中的 2 个，执行开始时仍会对 200 个分区加锁。这就是分区数量增加后，除计划时间以外的开销也变大的原因。

### 3.2 裁剪悄悄失效的三种条件

裁剪失效不会报错，只是变慢。常见的有三类。

**① 把分区键包进函数的条件**

```sql
-- 无法裁剪：与分区边界无法比较
WHERE date_trunc('day', created_at) = DATE '2026-12-17'
WHERE created_at::date = DATE '2026-12-17'

-- 可以裁剪：半开区间范围条件
WHERE created_at >= TIMESTAMPTZ '2026-12-17 00:00+09'
  AND created_at <  TIMESTAMPTZ '2026-12-18 00:00+09'
```

一旦把 `created_at` 包起来，规划器就无法证明它与边界的关系。即使建了表达式索引，也只是走索引扫描，分区一个都不会少。数一数应用代码里有多少日期比较是这样写的，就知道影响面有多大。

**② 混用 `timestamptz` 与 `timestamp`**

分区键是 `timestamptz`，条件却给 `timestamp` 字面量时，取值依赖会话的 `TimeZone`。规划器无法把条件位置证明为不变式时，裁剪会被削弱甚至消失。边界定义（`FOR VALUES FROM ... TO ...`）与查询条件的类型要**统一到一侧**，边界最好显式带 UTC 偏移。

**③ 不带分区键的查询路径**

只有 `WHERE tenant_id = ?` 的查询，或只按 `id` 查询，不在裁剪范围内。它会在每个分区上走一次索引再合并结果。功能没问题，但 100 个分区就是 100 次索引查找。若这类路径是主力，就应重新考虑分区轴，或增加只看最近分区的视图、汇总表。

```mermaid
flowchart TD
  Q["查询条件到达"] --> P{"是否与分区键<br/>做边界比较"}
  P -->|"函数·类型转换·类型不一致"| S["扫描全部分区<br/>不报错只是变慢"]
  P -->|"半开区间范围"| T{"计划时能否<br/>确定取值"}
  T -->|"常量字面量"| U["计划时裁剪<br/>被排除的不在计划中"]
  T -->|"参数或子查询"| V["初始化时裁剪<br/>查看Subplans Removed"]
  V --> W["被排除的分区<br/>执行开始时仍会加锁"]
  T -->|"连接内层的值"| X["执行时裁剪<br/>查看never executed"]
```

## 4. 无停机地新增与分离分区

### 4.1 不同命令的锁级别不同

保留运营是「每天新增一个分区、摘掉一个旧分区」的循环。目的相同，父表上的锁却不一样。

| 操作 | 父表上的锁 | 备注 |
|---|---|---|
| `CREATE TABLE ... PARTITION OF` | `ACCESS EXCLUSIVE` | 读写都会等待 |
| `ATTACH PARTITION` | `SHARE UPDATE EXCLUSIVE` | 先用 `CREATE TABLE ... LIKE` 建好 |
| `DROP TABLE`（分区） | `ACCESS EXCLUSIVE` | 最快但会瞬间阻塞 |
| `DETACH PARTITION` | `ACCESS EXCLUSIVE` | 保留数据、转为独立表 |
| `DETACH ... CONCURRENTLY` | `SHARE UPDATE EXCLUSIVE` | 内部两个事务，有前提条件 |

`SHARE UPDATE EXCLUSIVE` 与 `SELECT`、`INSERT`、`UPDATE`、`DELETE` 兼容，走这条路径不会阻塞业务流量。

### 4.2 新分区先在旁边建好再挂上

`CREATE TABLE ... PARTITION OF` 会对父表加 `ACCESS EXCLUSIVE`。即使时间很短，保留批任务运行时让服务停顿也不可接受，因此按文档推荐的顺序来。

```sql
BEGIN;

-- 1) 复制父表定义建一张独立表（不影响父表）
CREATE TABLE event_log_2026_12_18
    (LIKE event_log INCLUDING DEFAULTS INCLUDING CONSTRAINTS);

-- 2) 先加上与边界一致的CHECK约束 → ATTACH时免去全表扫描
ALTER TABLE event_log_2026_12_18
    ADD CONSTRAINT event_log_2026_12_18_bound
    CHECK (created_at >= TIMESTAMPTZ '2026-12-18 00:00+09'
       AND created_at <  TIMESTAMPTZ '2026-12-19 00:00+09');

-- 3) 挂到父表：只持有SHARE UPDATE EXCLUSIVE
ALTER TABLE event_log
    ATTACH PARTITION event_log_2026_12_18
    FOR VALUES FROM ('2026-12-18 00:00+09') TO ('2026-12-19 00:00+09');

-- 4) 清掉重复的CHECK约束
ALTER TABLE event_log_2026_12_18 DROP CONSTRAINT event_log_2026_12_18_bound;

COMMIT;
```

要点是**用 `CHECK` 约束事先证明「这张表的所有行都落在边界内」**，这样 `ATTACH` 会跳过验证扫描。没有该约束时，`ATTACH` 会在对目标表加 `ACCESS EXCLUSIVE` 的同时全表扫描。若需要先灌数据，放在第 2 步与第 3 步之间。

### 4.3 过期分区用 `DETACH PARTITION CONCURRENTLY` 摘掉

`DROP TABLE` 与普通 `DETACH PARTITION` 会对父表加 `ACCESS EXCLUSIVE`。PostgreSQL 14 起提供的 `DETACH PARTITION ... CONCURRENTLY` 内部使用**两个事务**。

> During the first transaction, a SHARE UPDATE EXCLUSIVE lock is taken on both parent table and partition, and the partition is marked as undergoing detach; at that point, the transaction is committed and all other transactions using the partitioned table are waited for. Once all those transactions have completed, the second transaction acquires SHARE UPDATE EXCLUSIVE on the partitioned table and ACCESS EXCLUSIVE on the partition, and the detach process completes.

限制必须记牢：**不能在事务块内执行**；中断后需要用 `FINALIZE` 收尾；同一张分区表**同一时间只能有一个分区**处于 detach 等待状态。

```mermaid
sequenceDiagram
    participant OP as 运维批任务
    participant P as 父表
    participant C as 过期分区
    participant APP as 应用
    OP->>P: ALTER TABLE DETACH PARTITION CONCURRENTLY
    Note over P,C: 第一个事务 - SHARE UPDATE EXCLUSIVE<br/>标记为正在detach
    APP->>P: SELECT与INSERT照常进行
    Note over P: 等待已有事务结束
    Note over P,C: 第二个事务 - 父表SUE，分区AEL
    OP->>C: 自动补上与边界一致的CHECK约束
    Note over OP,C: 备份与COPY之后再DROP TABLE
```

### 4.4 DEFAULT 分区是双刃剑

`DEFAULT` 分区接收边界外的行，避免「INSERT 失败」这类故障。pg_partman 默认也会创建它。运营中却要付三个代价。

1. **挂新分区时会扫描 DEFAULT。** 必须确认没有应属于新区间的行，因此会对 DEFAULT 分区加 `ACCESS EXCLUSIVE` 并全表扫描。若确实存在行，`ATTACH` 会报错失败。事先加上证明「不重叠」的 `CHECK` 约束可以跳过扫描。
2. **`DETACH PARTITION ... CONCURRENTLY` 完全不被允许。** 这是文档明文限制。存在 `DEFAULT` 分区时无法使用 4.3 的无停机分离，只能回退到加 `ACCESS EXCLUSIVE` 的普通 `DETACH`。
3. **DEFAULT 里堆积数据会拖垮性能。** 边界外数据越多，裁剪越形同虚设，新增分区的成本也越高。

因此实战原则是：**需要无停机分离就不要 `DEFAULT`，并把 `premake` 留足，从结构上避免边界外写入。** 如果不得不保留 `DEFAULT`，就要用 `check_default()` 之类的监控每天确认「DEFAULT 里是 0 行」。

## 5. pg_partman 5.x——自动化与归档

### 5.1 5.x 只做声明式分区

`pg_partman` 是自动化分区创建与保留的扩展。截至 2026-12，最新版本是 **5.5.1**，最低 PostgreSQL 版本为 **14**。5.x 有两个关键变化。

- **移除触发器式分区。** 全部分区都使用内置的声明式分区，`type` 现在指声明式的类型：目前支持 **range**，以及整数间隔为 1 时的 **list**。
- **函数改名。** `create_parent()` 在 5.4.0 被 `create_partition()` 取代（旧名保留以兼容）。

```sql
SELECT partman.create_partition(
    p_parent_table          := 'public.event_log',
    p_control               := 'created_at',
    p_interval              := '1 day',
    p_premake               := 14,          -- 默认4（含当前至少保留5个）
    p_default_table         := false,       -- 想用无停机DETACH CONCURRENTLY时要关掉
    p_automatic_maintenance := 'on'
);
```

`p_premake` 是「比当前分区再往前预建几个」。默认值 4 在按天分区时只留四天余量，要跨周末和长假建议放到 14 以上。定期执行 `run_maintenance()` 就能同时完成新分区创建与保留策略应用；执行者可以是 `pg_cron`，也可以是扩展自带的 background worker（`pg_partman_bgw`）。

> 5.5.0 把 background worker 的默认角色改成了 `partman_maintainer`。该角色不存在或权限不足时，worker 会静默失败，因此升级后要先检查 `pg_partman_bgw.role` 与角色权限。

### 5.2 保留（retention）设置的三个注意点

`retention` 以 interval 写在 `part_config` 表（或函数参数）里。

```sql
UPDATE partman.part_config
   SET retention             = '90 days',
       retention_keep_table  = true,   -- 默认：分离而不是DROP
       automatic_maintenance = 'on'
 WHERE parent_table = 'public.event_log';
```

- **一定要带单位。** 不带单位的数字会被当作秒，写 `90` 就等于 90 秒，几乎全部分区都会被处理。
- **默认是分离而不是 DROP。** `retention_keep_table` 默认 `true`，表只是被 detach 后留下来。真要丢弃就设为 `false`，或分离后自行 `DROP TABLE`。
- **可以搬到别的 schema。** 指定 `retention_schema` 时会移动而不是删除；此时 `retention_keep_table` 被忽略。

还有一点：**pg_partman 的保留处理不使用 `DETACH PARTITION CONCURRENTLY`。** 扩展文档里没有该选项，所以保留批任务运行的那一刻父表上会加 `ACCESS EXCLUSIVE`。如果必须无停机，就把 `automatic_maintenance` 设为 `'off'`，只自己用 `DETACH ... CONCURRENTLY` 分离过期分区。

### 5.3 分离出来的分区要「先归档再丢弃」

`retention_keep_table = true` 的真正目的是归档。分离后的分区就是普通表，`COPY`、`pg_dump` 或对象存储导出工具都能直接用。

```mermaid
flowchart TD
  A["run_maintenance()"] --> B{"需要新分区吗"}
  B -->|"需要"| C["提前创建<br/>维持premake"]
  B -->|"不需要"| D{"有超过保留期<br/>的分区吗"}
  D -->|"没有"| E["结束"]
  D -->|"有"| F["DETACH<br/>retention_keep_table"]
  F --> G["COPY或pg_dump<br/>Parquet与S3"]
  G --> H["确认后DROP TABLE"]
  F --> I["监控DEFAULT<br/>check_default()"]
```

导出完成后再 `DROP TABLE`，此时该表已不在任何业务查询路径上，锁就不再是问题。反之若想「分离即删除」，就要设 `retention_keep_table = false`，并接受那一刻的 `ACCESS EXCLUSIVE`。**超过保留期的数据是否真的可以丢弃**属于策略问题而非技术问题，因此删除前留一道确认步骤更稳妥。

## 6. 上线前检查清单

- **删除单位** — 把按行的 `DELETE` 换成按分区的 `DROP` 或 `DETACH`，空间回收与 VACUUM 负担一起消失。
- **约束** — 每个 `PRIMARY KEY`、`UNIQUE` 都要包含分区键。把时间放进 `id`（UUIDv7、TSID）最干净。
- **分区数量** — 规划器能撑几千个，但会话内存与锁随数量线性增长。按天或按月控制在 100~300 个。
- **裁剪** — 条件写成半开区间，绝不把分区键包进函数，也不要混用 `timestamptz` 与 `timestamp`。
- **新增** — 用 `LIKE` + `CHECK` + `ATTACH PARTITION` 替代 `CREATE TABLE ... PARTITION OF`，把父表锁保持在 `SHARE UPDATE EXCLUSIVE`。
- **分离** — `DETACH PARTITION ... CONCURRENTLY` 必须在事务块外、且没有 `DEFAULT` 分区时才可用。
- **DEFAULT** — 防故障与无停机分离难以兼得。默认按没有 `DEFAULT`、`premake` 留足的方向设计。
- **自动化** — 用 pg_partman 5.x 的 `create_partition()`、`run_maintenance()`、`retention`，但要记住无单位数字等于秒，且它的保留处理不是并发方式。

分区不是「把大表切开」，而是**用模式结构表达数据的生命周期**。当保留策略还是一行 `DELETE` 时，你每晚都在付同一笔成本；把分区边界一次性设计好，这笔成本就变成一行 `DROP TABLE`。相关阅读：[PostgreSQL VACUUM 与 autovacuum 调优](/zh/posts/postgresql-vacuum-autovacuum-tuning/)、[PostgreSQL 索引实战设计](/zh/posts/postgresql-index-design/)、[零停机模式迁移](/zh/posts/zero-downtime-schema-migration/)、[Transactional Outbox 模式](/zh/posts/transactional-outbox-pattern/)、[PostgreSQL 19](/zh/posts/postgresql-19/)。
