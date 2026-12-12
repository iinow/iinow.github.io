---
layout: post
title: "零停机数据库迁移实战：从ALTER TABLE锁陷阱到Expand-Contract与PG18、MySQL8.4"
summary: "一条三秒的ALTER TABLE就能让服务全线停摆。锁等待队列如何堵住后面的所有查询、PG18的NOT NULL NOT VALID、MySQL8.4 INSTANT的64次上限、Flyway里CREATE INDEX CONCURRENTLY卡住的原因，以及Expand-Contract四阶段，都用SQL讲清楚。"
image: /img/og/zero-downtime-schema-migration-zh.png
image_alt: "零停机数据库迁移实战：从ALTER TABLE锁陷阱到Expand-Contract与PG18、MySQL8.4"
category: 开发
lang: zh
ref: zero-downtime-schema-migration
permalink: /zh/posts/zero-downtime-schema-migration/
---

<dl class="facts">
  <div><dt>PG 锁等待</dt><dd>2<small>秒</small></dd></div>
  <div><dt>MySQL 8.4 INSTANT</dt><dd>64<small>次</small></dd></div>
  <div><dt>PG 18 NOT NULL</dt><dd>NOT VALID</dd></div>
  <div><dt>Expand-Contract</dt><dd>4<small>阶段</small></dd></div>
</dl>

## “只加了一个字段，三分钟内全是500”

这次发版只是给订单表加一个渠道字段，迁移文件里只有一行。

```sql
ALTER TABLE orders ADD COLUMN channel varchar(32);
```

在空表上这是毫秒级。在生产环境里，这条语句等了48秒才拿到锁，而这48秒里进来的请求全都排在同一个队列上。APM 的 p99 冲到48秒，连接池耗尽，健康检查超时，Pod 重启。DDL 本身两秒就成功了。造成故障的不是 DDL，而是 **DDL 站着的那个队列**。

本文整理这个队列是怎么形成的，PostgreSQL 和 MySQL 8.4 上哪些 DDL 安全、哪些会悄悄重写整张表，以及如何把代码发布和表结构变更拆开。超时预算本身在[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)里讲过，这里只谈锁和 DDL。

## 1. 为什么短小的 ALTER TABLE 会让整个服务停摆

### 1.1 PostgreSQL —— ACCESS EXCLUSIVE 会让后面所有人排队

PostgreSQL 的表锁按模式有不同的冲突关系。`ALTER TABLE` 的大多数形式申请 **`ACCESS EXCLUSIVE`**，它与包括 `ACCESS SHARE` 在内的所有模式冲突。普通的 `SELECT` 拿的是 `ACCESS SHARE`。

看到这里好像只是“SELECT 跑5秒，ALTER 就等5秒”。真正的伤害发生在下一步。PostgreSQL 不会跳过排队中的锁请求去先处理后面的请求（避免饥饿）。所以 `ALTER TABLE` 一开始等锁，**此后到达的 `SELECT`、`INSERT`、`UPDATE` 全部排在 `ALTER TABLE` 后面。**

```mermaid
sequenceDiagram
    participant L as 长查询
    participant A as ALTER TABLE
    participant Q as 后续所有请求
    L->>L: 分析查询跑48秒，持有ACCESS SHARE
    A->>A: 申请ACCESS EXCLUSIVE，进入等待队列
    Q->>Q: SELECT和INSERT都在A后面等待
    Note over L: 提交，释放锁
    A->>A: 获得锁，DDL执行2秒
    Note over Q: 这时才恢复处理
```

所以真正的停摆时间不是“DDL 2秒”，而是“等锁48秒 + DDL 2秒”，期间到达的请求全都要等这么久。连接池30条的话，第31个请求就开始等连接并超时。一次锁等待就这样扩散成连接耗尽。

有三类原因会让锁被握得太久。

- **长查询。** 报表聚合、批量读取、没有索引条件的全表扫描。语句结束前一直持有 `ACCESS SHARE`。
- **`idle in transaction`。** `BEGIN` 之后只跑了一个 `SELECT`，应用转头去做别的事。锁要等到事务结束，但会话显示为 `Sleep`，很难被发现。
- **没有归还连接池的事务。** 在 `@Transactional` 里调用外部 API，或者异常路径漏了回滚。

自动提交模式下的 `SELECT` 在语句结束时就释放锁，所以短查询不是问题。问题是**事务边界**。

### 1.2 MySQL —— MDL 同理，而超时默认是一年

InnoDB 的元数据锁（MDL）原理相同。事务里的 `SELECT`、`UPDATE` 会对表持共享 MDL，并**一直持有到提交**。`ALTER TABLE` 需要排他 MDL，在等它的期间，后续请求排在排他请求后面。MySQL 会给等待中的排他请求更高优先级，所以连普通 `SELECT` 也会停在那后面。

这里还有一个 MySQL 特有的坑。`lock_wait_timeout` 的默认值是 **31,536,000 秒，也就是一年**，事实上等于无限。挡住它的事务开了30分钟，`ALTER TABLE` 就等30分钟，这30分钟里所有用到这张表的请求都停住。`SHOW PROCESSLIST` 看起来是这样：

```
| Id  | Command | Time | State                          | Info                     |
| 488 | Sleep   |   31 |                                | NULL                     |  <- 元凶
| 489 | Query   |   29 | Waiting for table metadata lock | ALTER TABLE demo.orders … |
| 490 | Query   |   27 | Waiting for table metadata lock | SELECT … FROM demo.orders |
```

处于 `Sleep` 的 488 就是元凶：开了事务却什么都不做。

### 1.3 对策是超时加重试

比缩短 DDL 时间更重要的是：**拿不到锁就尽快放弃，稍后重试**。等待期间它什么也不做，却堵住了后面所有流量。

PostgreSQL 要同时用两个超时。

```sql
SET LOCAL lock_timeout = '2s';        -- 等锁上限
SET LOCAL statement_timeout = '30s';  -- 语句执行上限（扫描、重写）
ALTER TABLE orders ADD COLUMN channel varchar(32);
```

两者作用不同。没有 `lock_timeout` 会一直等；没有 `statement_timeout`，拿到锁之后的长重写会一直跑。对需要重写的 DDL，`statement_timeout` 反而危险，这时候要短拿锁、单独判断执行时间。

失败就重试。`lock_timeout` 超时会以 SQLSTATE `55P03`（`lock_not_available`）返回。

```sql
CREATE OR REPLACE PROCEDURE ddl_with_retry(stmt text, attempts int DEFAULT 5)
LANGUAGE plpgsql AS $$
BEGIN
  FOR i IN 1..attempts LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '2s', true);
      PERFORM set_config('statement_timeout', '30s', true);
      EXECUTE stmt;
      RETURN;
    EXCEPTION WHEN lock_not_available OR query_canceled THEN
      PERFORM pg_sleep(2 * i + random());   -- 加入抖动，避免重试撞在一起
      RAISE NOTICE 'attempt % failed, retrying', i;
    END;
  END LOOP;
  RAISE EXCEPTION 'could not acquire lock after % attempts: %', attempts, stmt;
END $$;
```

`set_config(..., true)` 等同于 `SET LOCAL`，在异常块里这种写法更可靠。重试间隔加抖动，是因为多个实例在同一瞬间重试同一条 DDL 会一起再失败。

MySQL 只需要一个会话变量。

```sql
SET SESSION lock_wait_timeout = 2;
ALTER TABLE orders ADD COLUMN channel VARCHAR(32), ALGORITHM=INSTANT;
```

MySQL 没有和 `statement_timeout` 对应的 DDL 执行上限（`max_execution_time` 只对 `SELECT` 生效）。担心执行时间的变更，要靠 `pt-kill` 之类的工具或客户端超时来管理。

最后把根因去掉。在 PostgreSQL 上可以让服务器清理空闲事务。

```sql
ALTER ROLE app SET idle_in_transaction_session_timeout = '30s';
```

找出已经握着锁的会话：

```sql
SELECT pid, state, wait_event_type, wait_event,
       now() - xact_start AS xact_age, left(query, 60) AS query
FROM pg_stat_activity
WHERE backend_type = 'client backend'
ORDER BY xact_start NULLS LAST
LIMIT 10;
```

MySQL 则看 `sys.schema_table_lock_waits`（谁挡住了谁）和 `information_schema.innodb_trx`（开得太久的事务）。

## 2. PostgreSQL 的零停机 DDL 实战

### 2.1 加字段 —— 默认值决定一切

从 PostgreSQL 11 开始，`ADD COLUMN` 带**非易变（non-volatile）**默认值时不会重写表。默认值在语句执行时求值一次并存入系统目录（`pg_attribute.attmissingval`），读取已有行时补上这个值。

```sql
-- 不重写：常量、now() 这类 stable 函数
ALTER TABLE orders ADD COLUMN channel varchar(32) NOT NULL DEFAULT 'web';
ALTER TABLE orders ADD COLUMN imported_at timestamptz NOT NULL DEFAULT now();
```

注意 `NOT NULL` 可以写在同一条语句里。默认值不是 NULL，已有行都会读到它，所以既不用扫描也不用重写。

反过来，**易变（volatile）**默认值会重写整张表。

```sql
-- 全表和索引重写，期间一直持有 ACCESS EXCLUSIVE
ALTER TABLE orders ADD COLUMN public_id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE orders ADD COLUMN touched_at timestamptz NOT NULL DEFAULT clock_timestamp();
```

这是每行值都不同的情况。重写要付三个代价。

- 整个重写期间持有 `ACCESS EXCLUSIVE`，读取也被挡住。
- 最多占用两倍磁盘。
- **重写类 `ALTER TABLE` 不是 MVCC 安全的。** 在重写之前取过快照的事务，会看到这张表是空的。有长事务在跑的时候做重写，那个事务会突然读到0行。

如果每行的值确实不同，就不要用一条语句，拆成三步：① 以可空方式加字段 → ② 分批回填 → ③ 走 2.2 节的 `NOT NULL` 流程。

即使是快路径也会**短暂**持 `ACCESS EXCLUSIVE`。因为短就忽视它，就会排进 1.1 节的队列，那时毫秒级 DDL 会表现成分钟的停摆。`lock_timeout` 一定要加。

### 2.2 NOT NULL —— PG 12~17 与 PG 18 之后不同

给已有字段加 `NOT NULL` 本来很危险。`ALTER COLUMN ... SET NOT NULL` 必须证明所有行都不含 NULL，这个证明就是全表扫描，而扫描期间一直持有 `ACCESS EXCLUSIVE`。

**PG 12 到 17 的绕法**是先用一个 `CHECK` 约束当证人。

```sql
SET lock_timeout = '2s';
ALTER TABLE orders ADD CONSTRAINT orders_channel_nn CHECK (channel IS NOT NULL) NOT VALID;
-- 这条不扫描。新写入的 NULL 从此刻起已经被拒绝。

-- 回填（用 2.1 节的分批方式）
UPDATE orders SET channel = 'web' WHERE channel IS NULL;

ALTER TABLE orders VALIDATE CONSTRAINT orders_channel_nn;   -- 扫描，SHARE UPDATE EXCLUSIVE

SET lock_timeout = '2s';
ALTER TABLE orders ALTER COLUMN channel SET NOT NULL;        -- 有有效 CHECK，跳过扫描
ALTER TABLE orders DROP CONSTRAINT orders_channel_nn;
```

各步骤的锁并不相同。

| 语句 | 锁 | 扫描 |
|---|---|---|
| `ADD CONSTRAINT ... CHECK ... NOT VALID` | `ACCESS EXCLUSIVE`，极短 | 无 |
| `VALIDATE CONSTRAINT` | `SHARE UPDATE EXCLUSIVE` | 有，允许 DML |
| `SET NOT NULL`（存在有效 CHECK） | `ACCESS EXCLUSIVE`，极短 | 无 |
| `DROP CONSTRAINT` | `ACCESS EXCLUSIVE`，极短 | 无 |

有三点要注意。

- **不要把第4、5步合进同一条 `ALTER TABLE`。** 如果把 `SET NOT NULL` 和 `DROP CONSTRAINT` 放进同一个命令，按手册明确说的“在同一命令中 CHECK 被删除”，扫描又回来了。
- **CHECK 表达式必须正好是 `col IS NOT NULL`。** `CHECK (channel <> '')` 这样的表达式证明不了 NULL 不存在。
- **`VALIDATE CONSTRAINT` 只拿 `SHARE UPDATE EXCLUSIVE`。** 它与 DML 不冲突，所以长时间扫描时读写照常进行。

**从 PG 18（2025年9月）起不需要这个绕法了。** `NOT NULL` 成了有名字的真正约束，可以加 `NOT VALID`。

```sql
SET lock_timeout = '2s';
ALTER TABLE orders ADD CONSTRAINT orders_channel_nn NOT NULL channel NOT VALID;

-- 回填之后
ALTER TABLE orders VALIDATE CONSTRAINT orders_channel_nn;   -- 成为真正的 NOT NULL
```

先建 `CHECK` 再删掉的脚手架没有了。约束会以 `contype = 'n'` 记录在 `pg_constraint` 里，`\d+` 也会单独显示。

常见写错的语法：

```sql
-- 语法错误。NOT VALID 是命名约束的属性，只能接在 ADD CONSTRAINT 上
ALTER TABLE orders ALTER COLUMN channel SET NOT NULL NOT VALID;
```

另外，如果字段上已有 `NOT VALID` 的 not-null 约束，执行 `SET NOT NULL` 会去验证它。两种写法互相认识。

PG 18 之前的做法会在系统目录里留下痕迹：`CHECK` 验证过之后，字段仍然被记录为“可空”，区别只是多了一个有效 CHECK。后续的重写、以及涉及虚拟列的计算会读取目录里的可空标记，所以“有约束但目录说可空”的状态可能带来与预期不同的行为。在 PG 18 及以后，直接建真正的 `NOT NULL` 约束更好。

```mermaid
flowchart TB
  S["把已有字段改成NOT NULL"] --> V{"PostgreSQL版本"}
  V -->|"18及以上"| A["ADD CONSTRAINT 名称 NOT NULL 列 NOT VALID<br/>极短的ACCESS EXCLUSIVE"]
  A --> B["VALIDATE CONSTRAINT<br/>SHARE UPDATE EXCLUSIVE"]
  B --> G["真正的NOT NULL约束"]
  V -->|"12到17"| C["CHECK 列 IS NOT NULL NOT VALID<br/>极短的ACCESS EXCLUSIVE"]
  C --> D["分批回填"]
  D --> E["VALIDATE CONSTRAINT"]
  E --> F["SET NOT NULL，再DROP CONSTRAINT<br/>分成两条命令"]
  F --> H["字段属性为NOT NULL<br/>目录里仍是可空"]
```

### 2.3 索引 —— CONCURRENTLY 的代价

普通的 `CREATE INDEX` 拿 `SHARE` 锁，与 `INSERT`、`UPDATE`、`DELETE` 冲突，所以建索引期间写入停住。`CREATE INDEX CONCURRENTLY` 只拿 `SHARE UPDATE EXCLUSIVE`，允许 DML。

代价是这些。

- 扫描两次表。一次建索引，一次验证期间提交的行。
- 开始时等待它之前开启的事务结束。那个事务活得很久，`CONCURRENTLY` 就一起等。`lock_timeout` 在这里不起作用。
- 不能在事务块里执行。
- 失败会留下 **`INVALID` 索引**。优化器不用它，但每次 `INSERT`、`UPDATE` 都要为它付维护成本。

找出并清理的方法：

```sql
SELECT c.relname, pg_size_pretty(pg_relation_size(c.oid)) AS size
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
WHERE NOT i.indisvalid;

DROP INDEX CONCURRENTLY IF EXISTS orders_channel_idx;
```

`UNIQUE` 索引用 `CONCURRENTLY` 建失败，原因多半是重复值。不清理重复就重试，会继续失败，每次都多留一个 `INVALID` 索引。

`DROP INDEX CONCURRENTLY` 也有局限：一次只能一个，不支持 `CASCADE`，而且**不能删除支撑 `UNIQUE`、`PRIMARY KEY` 约束的索引**，那种要用 `ALTER TABLE ... DROP CONSTRAINT`。分区表上的索引也不能用这种方式删除。

重建索引用 `REINDEX INDEX CONCURRENTLY`（PG 12+）或 `REINDEX TABLE CONCURRENTLY`。

### 2.4 Flyway —— 工具握着锁时，CONCURRENTLY 会卡住

这里卡住的人很多。从 9.1.0 起，Flyway 在 PostgreSQL 上把 advisory lock 作为**事务锁**来拿（`flyway.postgresql.transactional.lock=true` 是默认值）。这个锁在整个 `migrate` 期间由**另一个连接的事务**持有。

问题在于：给迁移脚本加 `executeInTransaction=false`（或同名的 `.sql.conf`）并不会去掉这个锁。两个设置作用在不同的连接上。于是 `CREATE INDEX CONCURRENTLY` 在一个已有事务打开的状态下启动，就等住或者卡死。Flyway 的 issue #3961 在 2024 年 10 月提交，到 2026 年 12 月仍然开着，10.x、11.x、12.0.3 都有复现报告。

出路有两条。

- **设置 `flyway.postgresql.transactional.lock=false`**，同时在迁移脚本的 `.sql.conf` 里保留 `executeInTransaction=false`。锁变成会话锁，`CONCURRENTLY` 就能跑。
- **把需要 `CONCURRENTLY` 的 DDL 移出迁移流水线。** 用运维手册或独立任务执行，迁移里只留一句“检查索引是否存在”。

选第一种时要看环境。会话锁绑定在连接上，如果经过 PgBouncer 的 transaction pooling 这种不固定会话的路径，锁本身可能维持不住。事务锁成为默认值的背景里也有这个问题。

同样的原因，开启静态检查工具（比如 squawk 的 `require-concurrent-index-creation` 规则）在 Flyway 环境里会立刻报错。不是规则错了，而是工具那边的配置要跟上。

### 2.5 PG 19 的 REPACK (CONCURRENTLY)

PostgreSQL 19 于 2026 年 11 月 19 日发布。有一个变化直接落在本文主题上：替代 `VACUUM FULL` 和 `CLUSTER` 的 `REPACK`，而 `REPACK (CONCURRENTLY)` 可以**不阻塞读写**地重写表。需要重写的大表操作（回填后的膨胀整理、按索引顺序重排）终于有了不停机的做法。

这是新命令，大表上不要直接相信它，先演练并监控，也要注意 `max_repack_replication_slots` 这类新变量。细节整理在[PostgreSQL 19 —— 从 REPACK 到 pg_plan_advice](/zh/posts/postgresql-19/)。

## 3. MySQL 8.4 —— INSTANT 是默认值意味着什么

### 3.1 64 次的上限

从 MySQL 8.0.12 起，`ADD COLUMN` 的默认算法变成 `INSTANT`，8.0.29 又扩展到任意位置加字段和 `DROP COLUMN`。8.4 里 `ADD COLUMN`、`DROP COLUMN` 都默认 `INSTANT`。它不重写数据，只改数据字典的元数据，所以大表也是瞬间完成。

附着在上面的是一个**安静的计数器**。每次用 `INSTANT` 加或删字段，`INFORMATION_SCHEMA.INNODB_TABLES.TOTAL_ROW_VERSIONS` 就加 1，8.0 到 8.4 的上限是 **64 次**（9.1.0 起为 255）。达到上限后，`ALGORITHM=INSTANT` 会被 `ERROR 4092` 拒绝。

麻烦在于省略 `ALGORITHM` 的时候。不指定时 MySQL 会**悄悄**挑一个“能用的最便宜的算法”。在一张计数器已满的表上执行 `ALTER TABLE orders ADD COLUMN memo varchar(200);`，它不会失败，而是降到 `INPLACE`（重建表）执行。没有错误也没有警告。迁移通过了，底下做了一次表重建，复制延迟堆起来。

所以要两件事一起做：始终写明算法让失败立刻暴露，同时监控计数器。

```sql
ALTER TABLE orders ADD COLUMN memo varchar(200), ALGORITHM=INSTANT;   -- 不可行就立刻4092失败
```

```sql
SELECT NAME, TOTAL_ROW_VERSIONS, 64 - TOTAL_ROW_VERSIONS AS remaining
FROM information_schema.INNODB_TABLES
WHERE TOTAL_ROW_VERSIONS > 0
ORDER BY TOTAL_ROW_VERSIONS DESC;
```

重建表会把计数器重置为 0。在维护窗口里提前清掉，需要时就能用上 `INSTANT` 这条路。

```sql
-- 重建。TOTAL_ROW_VERSIONS 归零
ALTER TABLE orders ENGINE=InnoDB, ALGORITHM=INPLACE, LOCK=NONE;
OPTIMIZE TABLE orders;
```

`ERROR 4092` 有两种含义：上面的行版本上限，以及**行大小超限**（加字段后超过最大行大小）。不要只看错误号，要读消息。`ERROR 4158` 是内部表示的字段数上限（1022 个）被突破。

### 3.2 INSTANT 不可用的条件

文档列出的例外：

- `ROW_FORMAT=COMPRESSED` 的表、带 `FULLTEXT` 索引的表
- 位于数据字典表空间的表、临时表
- 修改字段类型 —— `INPLACE` 也不行，只能 `COPY`（重建，阻塞 DML）
- 扩展 `VARCHAR` 长度 —— `INPLACE`，不重建，但也不是纯元数据
- 把字段改成 `NOT NULL` —— `INPLACE` 加重建
- 把不支持 `INSTANT` 的操作和它混在同一条 `ALTER TABLE`

扩展 `VARCHAR` 长度很常见，值得留意。`INPLACE` 不用重建，但要确认 `LOCK=NONE`；如果改动影响索引，情况又不一样。

### 3.3 改成 NOT NULL 与 sql_mode 陷阱

在 MySQL 里把可空字段改成 `NOT NULL` 是 `ALGORITHM=INPLACE` 加**表重建**。允许并发 DML，但要付出重建时间、磁盘和复制延迟。

另外还有一个条件：`sql_mode` 里必须有 `STRICT_ALL_TABLES` 或 `STRICT_TRANS_TABLES`。没有的话这次变更用不了在线路径。托管服务的 `sql_mode` 有时是空的，于是同一条迁移在一个环境悄悄通过，在另一个环境 `LOCK=NONE` 被挡住、写入停住。

```sql
SELECT @@sql_mode;
-- 如果没有 STRICT_TRANS_TABLES，先补上
SET SESSION sql_mode = CONCAT(@@sql_mode, ',STRICT_TRANS_TABLES');
```

文档还写明其他条件：字段里有 NULL 就会失败，外键字段可能因为参照完整性被拒绝。先用回填把 NULL 清掉再进来。

### 3.4 必须重建的时候

如果重建不可避免且表很大，用 `gh-ost` 或 `pt-online-schema-change`。两者都在影子表上建新结构、搬迁数据、追赶变更，最后在极短瞬间换名。

- `gh-ost` 读 binlog 应用变更。它不创建触发器，原表负担更小，运行中的限速和暂停很自由。但需要 `binlog_format=ROW`、`binlog_row_image=FULL` 等条件。
- `pt-online-schema-change` 创建触发器。有外键的表要考虑 `--alter-foreign-keys-method`，已经有触发器的表不好用。

两者在没有主键或主键频繁变化的表上都有风险，而且最后的切换瞬间仍需要短暂的锁。要按“短暂闪断”而不是“完全零停机”来规划。

## 4. Expand-Contract 四个阶段

到这里讲的是“一条语句怎么安全执行”。真实发版不会只有一条语句。滚动发布期间，旧版本和新版本的应用同时活着，它们期待不同的表结构。一次性改名或删字段，正在运行的旧实例立刻就会坏掉。

`RENAME COLUMN` 最典型。在 MySQL 8.4 里它是 `INSTANT`，瞬间完成，而旧代码的 `SELECT old_name` 从那一刻起就失败。便宜的 DDL 造成昂贵的故障。

答案是把它拆成四个阶段，每个阶段之间插一次代码发布。

```mermaid
flowchart TB
  E1["1. Expand<br/>以可空方式加新字段"] --> E2["2. Dual Write + Backfill<br/>应用双写，旧行分批回填"]
  E2 --> E3["3. Switch Read<br/>改读新字段，确认旧实例已下线"]
  E3 --> E4["4. Contract<br/>停止写旧字段后删除"]
```

### 4.1 Expand —— 以可空方式加新字段

```sql
-- PostgreSQL
SET lock_timeout = '2s';
ALTER TABLE orders ADD COLUMN channel varchar(32);

-- MySQL 8.4
ALTER TABLE orders ADD COLUMN channel VARCHAR(32), ALGORITHM=INSTANT;
```

此时旧版应用根本不知道这个字段。它的 `INSERT` 如果显式列出字段就照常工作，新字段填入 NULL。所以这个阶段**必须可空**。如果一定要带 `NOT NULL` 和默认值，先确认这个默认值在语义上是对的：用 `DEFAULT ''` 填出来的行，以后无法和“没有值”的行区分。

### 4.2 Dual Write + Backfill —— 双写并把旧行补上

新版本从旧字段读、往两边写。这个阶段的目标是让新字段“始终是最新的”。

已有行分批补。一个事务里更新几百万行，本身就是锁和 WAL 的爆炸。

```sql
WITH batch AS (
    SELECT id FROM orders
    WHERE channel IS NULL
    ORDER BY id
    LIMIT 1000
    FOR UPDATE SKIP LOCKED
)
UPDATE orders o
SET channel = o.legacy_channel
FROM batch
WHERE o.id = batch.id;
```

`FOR UPDATE SKIP LOCKED` 会跳过别的 worker 抓着的行。多开 worker 也不会重复处理同一行，应用短暂锁住某行也不用等。

批与批之间要留间隔。看着复制延迟（`Seconds_Behind_Master`）或 WAL 生成量调速度。回填是否完成，用 NULL 数量确认。

```sql
SELECT count(*) FROM orders WHERE channel IS NULL;   -- 直到变成0
```

然后还要做一件事：**核对两边的值真的一致**。回填后随机抽样比较 `channel` 和 `legacy_channel`，确认没有绕开双写的路径（批处理任务、管理工具、别的服务直接写）。跳过这一步，第三阶段就会静静地开始提供错数据。

### 4.3 Switch Read —— 读取切到新字段

新版本读新字段。这时**仍然保持双写**，因为旧实例可能还活着、还在只写旧字段。

等发布完成、确认旧实例全部消失之后，再去掉双写。顺序颠倒的话，仍在运行的旧版本写入的值不会进新字段，从那一刻起数据就分叉了。

### 4.4 Contract —— 删除旧字段

把代码里所有对旧字段的引用去掉，再发布一次，然后删除。确认没有残留引用的方式按语言而定，至少先看应用日志和慢查询日志里有没有出现这个字段。

```sql
-- PostgreSQL：元数据。但 ACCESS EXCLUSIVE 仍要短拿
SET lock_timeout = '2s';
ALTER TABLE orders DROP COLUMN legacy_channel;

-- MySQL 8.4：INSTANT。TOTAL_ROW_VERSIONS 加1
ALTER TABLE orders DROP COLUMN legacy_channel, ALGORITHM=INSTANT;
```

删除之前再看一遍是否真的不需要。备份、分析流水线、外部报表直接读这个字段的情况比想象中多。只搜应用代码是找不到的。

### 4.5 每个阶段新旧版本各自看到什么

| 阶段 | 表结构 | 旧版应用 | 新版应用 |
|---|---|---|---|
| 1. Expand | 新增可空字段 | 不知道，`INSERT` 按字段清单 | 还不用 |
| 2. Dual Write | 不变 | 只写旧字段 | 双写，读旧字段 |
| 3. Switch Read | 不变 | 只写旧字段（马上消失） | 双写，读新字段 |
| 4. Contract | 删除旧字段 | 已经下线 | 只用新字段 |

这张表破掉的地方就是故障的地方。第二阶段如果新版只写新字段，旧版读到的就是旧值；第三阶段如果先关掉双写，旧版写入的值就丢了。

## 5. 对照表与发布前检查清单

| 操作 | PostgreSQL | MySQL 8.4 |
|---|---|---|
| 加可空字段 | 元数据，极短 `ACCESS EXCLUSIVE` | `INSTANT`（建议写明） |
| 加字段 + 常量默认值 | PG 11+ 元数据，不重写 | `INSTANT`，默认值也是元数据 |
| 加字段 + 易变默认值 | **全表重写** | 不能用 `INSTANT`，`INPLACE` 重建 |
| 加 `NOT NULL` | PG 18+ `NOT VALID` 再 `VALIDATE` | `INPLACE` 重建 + `STRICT` 模式 |
| 建索引 | `CONCURRENTLY`（扫描两次） | `INPLACE`、`LOCK=NONE` |
| 删索引 | `CONCURRENTLY`（约束索引除外） | `INPLACE` |
| 删字段 | 元数据 | `INSTANT`（计数器 +1） |
| 改类型 | 多数要重写 | `COPY`（阻塞 DML）或用工具 |
| 字段改名 | 元数据，旧代码会坏 | `INSTANT`，旧代码会坏 |

发布前确认的清单。

1. **DDL 会话上设了 `lock_timeout`（PG）/`lock_wait_timeout`（MySQL）吗。** 没有的话，本文其他内容都没有意义。
2. **有没有开得太久的事务。** 查 `pg_stat_activity` 或 `innodb_trx`，有就先处理原因。
3. **有没有写明 `ALGORITHM`。** 在 MySQL 上省略等于“悄悄换成别的算法”。
4. **`TOTAL_ROW_VERSIONS` 是否接近上限。** 接近就在维护窗口重建表把它清零。
5. **`CONCURRENTLY` 会不会和迁移工具的锁冲突。** 用 Flyway 就检查 `transactional.lock` 设置。
6. **是否需要重写。** 需要就估算执行时间、磁盘和复制延迟并留出时间窗，同时记住它不满足 MVCC。
7. **表结构变更和代码发布是否分开。** 放进同一次发布就没法回滚。
8. **回填是否有限速。** 批大小、批间等待、复制延迟阈值。
9. **锁等待和复制延迟有告警吗。** 要在运行中知道，而不是结束后。
10. **有没有回退办法。** `DROP COLUMN` 无法回退。设计成之前的每个阶段都能靠代码回滚恢复。

## 6. 小结 —— 关键不是 DDL 要多久，而是它在等什么

1. **锁的等待队列才是真正的危险。** 再短的 DDL 一旦进队列也会让整个服务停摆。`lock_timeout` 加重试循环是默认配置，不是可选项。
2. **PostgreSQL 的语法随版本变化。** PG 18 起 `NOT NULL ... NOT VALID` 少一步，之前要靠验证过的 `CHECK` 当证人。最后两步合进一条 `ALTER TABLE` 扫描会回来，这点也要记住。
3. **MySQL 的 `INSTANT` 既是默认值也是陷阱。** 不知道 64 次计数器，某天就会悄悄降级成重建。写明 `ALGORITHM`，盯着计数器。
4. **工具握着锁时先改工具设置。** Flyway 的事务锁不会因为 `executeInTransaction=false` 而消失，把 `CONCURRENTLY` 挪出流水线也是好答案。
5. **表结构和代码分开发布。** Expand-Contract 慢，但停在任何一个阶段服务都活着。那才是零停机的实质。

说到底，零停机迁移不是特殊语法的问题，而是**锁拿得多短、表结构和代码的发布顺序怎么拆**的问题。这两点立住了，剩下的就是按版本整理语法差异的表格工作。
