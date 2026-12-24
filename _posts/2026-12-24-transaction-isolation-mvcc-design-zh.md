---
layout: post
title: "事务并发控制与 MVCC 实战设计：Lost Update、Write Skew、PostgreSQL SSI 与 MySQL InnoDB"
summary: "对比 PostgreSQL、MySQL InnoDB 隔离级别的实现差异，复现 Lost Update 与 Write Skew，讲解 PostgreSQL SSI、subxid 64 个陷阱、MySQL 两种读取，以及 Spring 40001 重试边界设计。"
image: /img/og/transaction-isolation-mvcc-design-zh.png
image_alt: "事务并发控制与 MVCC 实战设计：Lost Update、Write Skew、PostgreSQL SSI 与 MySQL InnoDB"
category: 开发
lang: zh
ref: transaction-isolation-mvcc-design
permalink: /zh/posts/transaction-isolation-mvcc-design/
---

<dl class="facts">
  <div><dt>PG 默认</dt><dd class="long">RC</dd></div>
  <div><dt>MySQL 默认</dt><dd class="long">RR</dd></div>
  <div><dt>subxid 缓存</dt><dd class="long">64</dd></div>
  <div><dt>重试码</dt><dd class="long">40001</dd></div>
</dl>

“把事务隔离级别调高就安全了”只说对了一半。PostgreSQL 默认的 `READ COMMITTED` 与 MySQL InnoDB 默认的 `REPEATABLE READ` 即使名字相同，内部行为也不同；而且即使使用 `REPEATABLE READ`，也挡不住 **Write Skew** 这类序列化异常。反过来，开启 `SERIALIZABLE` 会更安全，但代价是应用必须接住 `40001`（`serialization_failure`），并具备 **重试整个事务** 的结构。

截至 2026 年 12 月，有三份基准文档。隔离级别的定义与 SSI 行为见 **PostgreSQL 19 官方文档 13.2 Transaction Isolation** 和 **13.5 Serialization Failure Handling**，MVCC 内部与子事务见 **67.3 Subtransactions**，InnoDB 的隔离级别与读取方式见 **MySQL 8.4 Reference Manual 17.7.2**。照抄这些文档的句子，迁移时会撞上意想不到的陷阱。例如在 MySQL `REPEATABLE READ` 中 `SELECT COUNT(*)` 返回 0 行，紧接的 `DELETE` 却删掉了另一个事务刚提交的多行。PostgreSQL `SERIALIZABLE` 会在不阻塞的情况下留下隐藏的谓词锁（`SIReadLock`），反复 `SAVEPOINT` 则会让超过每个后端 64 个的 `subxid` 落到 `pg_subtrans` 的磁盘查询上。

本文分六个方向，讨论上线前需要定下来的设计。

1. SQL 标准四个级别与 PostgreSQL、InnoDB 实际实现的差异
2. Dirty Read、Non-Repeatable Read、Phantom、Lost Update、Write Skew 与防御手段的选择
3. PostgreSQL MVCC 内部（快照、Hint Bit、subxid 64 个）与 SSI（`SIReadLock`）
4. MySQL InnoDB 的 Consistent Read 与 Current Read、Gap Lock 与 SERIALIZABLE
5. 隔离级别选择策略与 Spring `@Transactional` + `40001` 重试模式
6. 运维诊断、监控、故障应对与 12 项检查清单

## 1. SQL 标准与实际引擎的差异

### 1.1 标准有四级，引擎的实现各不相同

SQL 标准用异常现象是否允许出现来定义四个隔离级别。PostgreSQL 文档 13.2 把异常现象归纳为四种。**Dirty Read** 是读到另一个尚未提交的事务写入的数据；**Non-Repeatable Read** 是重新读取时发现数据已被另一个事务的提交改掉；**Phantom Read** 是相同条件的查询结果集发生变化；**Serialization Anomaly** 是一组已提交事务的结果无法用任何串行执行顺序解释。

PostgreSQL 在请求层面接受标准的四个级别，内部却只实现 **三级**。请求 `READ UNCOMMITTED` 也会像 `READ COMMITTED` 一样工作，因为这是映射到 PostgreSQL MVCC 架构的唯一合理方式。而且 PostgreSQL 的 `REPEATABLE READ` 不仅不允许 Dirty Read、Non-Repeatable Read，也 **不允许 Phantom Read**。标准只规定最低保证，更强的保证是允许的。代价是 `REPEATABLE READ` 下仍可能出现 Serialization Anomaly。

MySQL InnoDB 提供标准的四个级别，默认是 **`REPEATABLE READ`**。在 `READ COMMITTED` 下每条语句读取新快照，禁用间隙锁（Gap Lock），并且只支持基于行的二进制日志（`binlog_format=MIXED` 时服务器会自动切到 ROW）。`SERIALIZABLE` 类似 `REPEATABLE READ`，但当 `autocommit` 关闭时，会把所有普通 `SELECT` 隐式转换为 `SELECT ... FOR SHARE`，连读也加锁。

| 隔离级别 | PostgreSQL 行为 | MySQL InnoDB 行为 |
|---|---|---|
| READ UNCOMMITTED | 等同 RC（无 Dirty Read） | 可能 Dirty Read，其余同 RC |
| READ COMMITTED | 默认 · 每条语句新快照 | 每条语句新快照 · 禁用间隙锁 |
| REPEATABLE READ | 快照固定 · 无 Phantom · 仍可能有异常 | 默认 · 首次读取快照 · 锁定读看最新 |
| SERIALIZABLE | SSI · 非阻塞 · `40001` 中止 | 普通 SELECT 转为 `FOR SHARE` · 阻塞/死锁 |

还有一个共同注意点。PostgreSQL 文档明确指出，序列（sequence）的变更对其他事务立即可见且不会回滚。序列只用来生成 ID，不是“可回滚计数器”。像 [分布式 ID 生成实战设计](/zh/posts/distributed-id-uuidv7-tsid-snowflake-design/) 中的 UUIDv7、TSID 那样用它生成无冲突 ID，业务计数则用普通行和锁处理。

### 1.2 MVCC 的核心：读不阻塞，写产生新版本

两个引擎都用 MVCC（多版本并发控制）。它们不在原地修改行，而是创建新版本，并记录 **谁在什么时候创建、谁在什么时候删除**（PostgreSQL 用 `xmin`/`xmax` 事务 ID，InnoDB 用 `DB_TRX_ID` 和 undo 日志）。`SELECT` 选择自己快照可见的版本，其他事务更新同一行也不会阻塞读。这个优点的代价有两点。

- **清理旧版本**：PostgreSQL 需要 `VACUUM`。如果 [PostgreSQL VACUUM 与 Autovacuum 调优](/zh/posts/postgresql-vacuum-autovacuum-tuning/) 中讲的 `xmin` horizon 和 dead tuple 清理跟不上，就会出现 bloat 和 wraparound 风险。InnoDB 的 undo 日志和 purge 线程承担同样的工作。
- **快照的错觉**：“事务期间看到同一份数据”只是对 **读** 的承诺，这个快照并不保证可串行化。填补空隙的是锁、原子 UPDATE、约束，以及 PostgreSQL 的 SSI。

## 2. 核心异常现象与复现

### 2.1 五种异常现象

选择隔离级别时，真正会出问题的是五种。前三个是标准术语，后两个在快照隔离（PostgreSQL `REPEATABLE READ`、MySQL InnoDB 默认级别）下也会发生。

| 异常现象 | 内容 | 主要发生处 | 代表防御 |
|---|---|---|---|
| Dirty Read | 读到未提交的值 | `READ UNCOMMITTED`（InnoDB） | 禁止降低隔离级别 |
| Non-Repeatable Read | 同一行重读值不同 | `READ COMMITTED` | 快照隔离、单语句化 |
| Phantom Read | 相同条件的结果集变化 | `READ COMMITTED`（InnoDB） | 快照、Next-Key Lock、Materialize |
| Lost Update | 两个更新之一被覆盖 | 读-改-写的应用代码 | 原子 UPDATE、行锁、乐观版本 |
| Write Skew | 改了不同行，条件却一起被破坏 | 快照隔离总体 | SERIALIZABLE、交叉行锁、约束 |

### 2.2 Non-Repeatable Read 与 Phantom —— 快照的范围

在 PostgreSQL `READ COMMITTED` 中，`SELECT` 看到的是 **查询开始那一刻** 的快照。两个 `SELECT` 之间有其他事务提交，结果就会不同。`REPEATABLE READ` 使用的是 **事务中第一个非事务控制语句开始时刻** 的快照，因此同一事务内连续的 `SELECT` 看到相同的数据。

MySQL InnoDB `REPEATABLE READ` 的基准点略有不同。一致性非锁定读（Consistent Nonlocking Read）使用 **事务中第一个这样的 `SELECT`** 建立的快照，不是 `BEGIN`，而是首次 `SELECT`。使用 `START TRANSACTION WITH CONSISTENT SNAPSHOT` 则在开始时固定快照。`READ COMMITTED` 每次一致性读都会设置自己的新快照。

Phantom Read 在 InnoDB `REPEATABLE READ` 下的锁定读和 DML 中也不会出现，因为非唯一索引等值条件的范围搜索会使用 **Next-Key Lock**（记录锁加间隙锁）锁住范围，阻止其他会话插入。相反，`READ COMMITTED` 只在外部键和重复键检查时使用间隙锁，范围扫描期间其他会话可以插入，从而产生 phantom。锁结构本身见 [MySQL InnoDB 锁与死锁实战](/zh/posts/mysql-innodb-locks-and-deadlocks/)。

### 2.3 Lost Update —— 读出来算好再覆盖

最常见的事故是应用读出值、计算后以绝对值写回。

```sql
-- Transaction A                           -- Transaction B
SELECT balance FROM accounts WHERE id = 1;  -- 100,000
                                           SELECT balance FROM accounts WHERE id = 1; -- 100,000
UPDATE accounts SET balance = 90000
  WHERE id = 1;
                                           UPDATE accounts SET balance = 80000
                                             WHERE id = 1;  -- A's withdrawal disappears
COMMIT;
                                           COMMIT;
```

两个引擎的反应不同。在 **PostgreSQL `REPEATABLE READ`** 中，若 A 先提交，B 的 `UPDATE` 会遇到自己开始时不存在的新版本，于是以 `could not serialize access due to concurrent update`（`40001`）**回滚 B**。同样是 `REPEATABLE READ`，**MySQL InnoDB** 的 `UPDATE` 会以当前读（Current Read）读取并锁住最新已提交版本，再覆盖成 80,000，B 也成功。也就是说 MySQL 的快照隔离会悄悄允许 Lost Update。

防御不能依赖隔离级别，而要让 **写入本身原子化**。

```sql
-- 1. Atomic UPDATE: condition and change in one statement (simplest, strongest)
UPDATE accounts
SET balance = balance - :amount
WHERE id = :id AND balance >= :amount;
-- Zero affected rows means insufficient balance

-- 2. Lock the row, then compute: serializes even across transactions
SELECT balance FROM accounts WHERE id = :id FOR UPDATE;
-- validate, then UPDATE

-- 3. Optimistic version: zero rows on conflict → retry or respond 409
UPDATE accounts
SET balance = :new_balance, version = version + 1
WHERE id = :id AND version = :expected_version;
```

如果复式记账或转账要守住两行以上的合计（借方等于贷方），单条原子 UPDATE 不够。这时要把事务设计、幂等性与一致性校验一起考虑，[复式记账与支付实战设计](/zh/posts/double-entry-ledger-payment-design/) 和 [API 幂等键实战设计](/zh/posts/idempotency-key-design/) 是后续文章。在 MySQL 中 `UPDATE ... WHERE balance >= :amount` 以当前读锁住行，所以原子 UPDATE 本身是安全的。

### 2.4 Write Skew —— 改的是不同行，条件却一起坏了

Write Skew 是指两个事务 **读取重叠的行集合，各自写入不同的行，并且只检查自己写的那一行**，于是都认为没问题。它与 PostgreSQL 文档 13.2.3 的经典例子（读取合计后向另一个分类插入）结构相同，在值班排班系统里很常见。规则是“值班至少 2 名医生”，医生 A 和 B 同时取消自己的值班。

```sql
-- PostgreSQL REPEATABLE READ (MySQL InnoDB REPEATABLE READ also lets this through)
-- Transaction A                           -- Transaction B
BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT count(*) FROM on_call
  WHERE on_call = true;  -- 2
                                           BEGIN ISOLATION LEVEL REPEATABLE READ;
                                           SELECT count(*) FROM on_call
                                             WHERE on_call = true;  -- 2
UPDATE on_call SET on_call = false
  WHERE id = 'A';
                                           UPDATE on_call SET on_call = false
                                             WHERE id = 'B';
COMMIT;  -- succeeds
                                           COMMIT;  -- succeeds → zero doctors on call
```

```mermaid
sequenceDiagram
  participant A as 医生 A 事务
  participant B as 医生 B 事务
  participant DB as on_call 表
  A->>DB: SELECT count(*) WHERE on_call = true
  DB-->>A: 2 名
  B->>DB: SELECT count(*) WHERE on_call = true
  DB-->>B: 2 名
  A->>DB: UPDATE on_call SET on_call = false WHERE id = A
  B->>DB: UPDATE on_call SET on_call = false WHERE id = B
  A->>DB: COMMIT 成功
  B->>DB: COMMIT 成功
  Note over A,B: 值班 0 名 · 不变量被违反
```

两个事务写的行不同，行锁不冲突；读取用的是快照，看不到对方的提交。PostgreSQL 文档 13.2.2 对此发出警告：`REPEATABLE READ` 的一致视图“不一定与某些串行执行一致”，在这个级别试图强制业务规则的事务“若没有谨慎使用显式锁，很可能会出错”。

防御手段有四种。

1. **先锁住交叉的行**：`SELECT ... FROM on_call WHERE on_call = true FOR UPDATE`。两个事务都锁同一些行，一方等待；提交后另一方看到变化后的值。PostgreSQL RR 下等待后得到 `40001`，MySQL RR 下锁释放后重新读取最新行并按条件重新评估。如果条件针对的是 **不存在的行**（例如“该时段没有预约”），就需要间隙锁或者构造一个上层行（排期行、时段行）来锁。
2. **PostgreSQL `SERIALIZABLE`（SSI）**：不加锁地追踪读写依赖，把危险的组合以 `40001` 中止。
3. **把不变量写进数据**：合计用 `CHECK`，唯一性用唯一约束，或者为每一项设锁行、计数行。
4. **序列化点（advisory lock、分布式锁）**：触碰同一不变量的操作使用同一个键加锁。[分布式锁实战设计](/zh/posts/distributed-lock-design/) 中的 `pg_advisory_xact_lock` 和 Redis 锁在跨越数据库边界时很有用，但数据库内部的不变量用事务内锁更便宜。

### 2.5 如何选择防御手段

```mermaid
flowchart TB
  Q0["发现并发问题?"] --> Q1{"读并更新<br/>同一行?"}
  Q1 -->|"是"| A1["原子 UPDATE<br/>行锁 · 乐观版本"]
  Q1 -->|"否"| Q2{"要守住多行的<br/>合计或数量?"}
  Q2 -->|"是 · Write Skew"| Q3{"能先锁住<br/>交叉的行?"}
  Q3 -->|"是"| A2["SELECT FOR UPDATE<br/>统一加锁顺序"]
  Q3 -->|"否"| A3["PostgreSQL SERIALIZABLE<br/>约束 · 序列化点"]
  Q2 -->|"否 · 快照一致"| A4["REPEATABLE READ<br/>只读事务"]
```

判断标准很简单。**同一行** 的更新用锁或原子语句最便宜；**跨多行的不变量** 需要 SSI、约束或序列化点。“把隔离级别提高一级就全解决”在 MySQL 上会带来阻塞和死锁，在 PostgreSQL 上则会让人忘记 `40001` 重试。

## 3. PostgreSQL MVCC 内部与 SSI

### 3.1 快照与元组头 —— `xmin`、`xmax`、Hint Bit

PostgreSQL 每个行版本在堆元组头里都有 `xmin`（创建该版本的事务 ID）和 `xmax`（删除或更新该版本的事务 ID，没有则为 0）。`UPDATE` 不是原地修改，而是 **创建新的元组版本**，并把自身 xid 写入旧版本的 `xmax`。`DELETE` 只写 `xmax`。

快照由 `xmin`（此时仍在运行的最老 xid）、`xmax`（尚未分配的第一个 xid）和 `xip`（正在运行的 xid 列表）组成。后端从共享内存的 `ProcArray` 读取活跃事务来构建快照，并把 `xmax` 上界取为 `latestCompletedXid + 1`。某个版本是否可见，由快照与元组的 `xmin`/`xmax` 比较决定。

与性能直接相关的是 **Hint Bit**。判断创建或删除该元组的事务是否已提交需要查 `pg_xact`（CLOG），每次读取都查太贵。PostgreSQL 把查到的结果写进元组头的 4 个比特：`HEAP_XMIN_COMMITTED`、`HEAP_XMIN_INVALID`、`HEAP_XMAX_COMMITTED`、`HEAP_XMAX_INVALID`。之后的读只需看这些比特。设置 Hint Bit 会修改页面，产生 WAL 并弄脏缓冲区。这就是为什么即使在只读副本上，首次读取也可能需要设置 Hint Bit 而触发 `hot_standby` 冲突。

MVCC 的另一半是清理。只有当任何快照都看不到某个版本后，`VACUUM` 才能清理 dead tuple 和索引。长事务会抓住 `xmin` horizon 让清理停摆，所以 `idle_in_transaction_session_timeout` 与短事务和隔离级别同样重要（详细调优见 [PostgreSQL VACUUM 与 Autovacuum 调优](/zh/posts/postgresql-vacuum-autovacuum-tuning/)）。

### 3.2 子事务与 subxid 64 个的陷阱

PostgreSQL 文档 67.3 这样描述子事务：可以用 `SAVEPOINT` 显式开启，**PL/pgSQL 的 `EXCEPTION` 子句**、PL/Python、PL/Tcl 也会创建子事务。被分配了真实事务 ID 的子事务称为 `subxid`，在它尝试写入时获得，同时其父事务直到顶层事务都会获得 xid。父子关系记录在 `pg_subtrans` 目录中。

文档的关键一句是：**“每个后端最多在共享内存中缓存 64 个打开的 subxid；超过之后，由于需要在 `pg_subtrans` 中额外查找 subxid 条目，存储 I/O 开销会显著增加。”** 事务保持打开的（未回滚或释放的）子事务越多，事务管理开销越大。

实践中这个陷阱出现在三个地方。

- **在循环里反复使用 PL/pgSQL `BEGIN ... EXCEPTION ... END` 块**：每次迭代都产生子事务。在批量导入或回填中做“逐行异常处理”，一个事务可能打开数千个子事务。尽量按集合处理，或者拆成批次。
- **只设 `SAVEPOINT` 不 `RELEASE SAVEPOINT`**：在嵌套的 `REQUIRED` 中使用 `NESTED` 传播（Spring `PROPAGATION_NESTED`），或者驱动、ORM 自动设置的 savepoint 没有释放，打开数量就会累积。Spring 默认的 `@Transactional` `REQUIRED` 不使用 savepoint，而是加入现有事务。传播行为见 [Spring @Transactional 实战陷阱](/zh/posts/spring-transactional-pitfalls/)。
- **subxid 消耗与快照开销**：subxid 同样消耗 xid 空间，并增加快照中运行中列表的管理成本。事务不要拖得太长；错误处理放到事务外面，通过短事务回滚和重试来处理。

### 3.3 Serializable Snapshot Isolation（SSI）

PostgreSQL 的 `SERIALIZABLE` 从 9.1 起就是 **SSI（Serializable Snapshot Isolation）**。文档 13.2.3 说它“与 `REPEATABLE READ` 完全一样，此外还监控可能使并发执行的一组可串行化事务的行为与任何可能的串行执行不一致的条件”。这种监控“不会引入 `REPEATABLE READ` 之外的阻塞”，但有监控开销；一旦检测到会导致序列化异常的条件，就抛出 `40001`。

SSI 的工具是 **谓词锁（predicate lock）**。PostgreSQL 根据实际访问的数据保留锁，在 `pg_locks` 视图中以 `mode = 'SIReadLock'` 出现。这种锁不阻塞其他事务，也不会造成死锁，而是记录读/写依赖。若 T1 读了某些数据，T2 后来写了它，就产生边 `T1 --rw--> T2`。当两条 rw 边相连形成 **危险结构（dangerous structure）** `T1 --rw--> T2 --rw--> T3` 且 T3 先提交时，SSI 判断不存在串行顺序，以 `40001` 中止相关事务。

```mermaid
flowchart TD
  T1["T1 · SELECT count = 2<br/>快照读"] --> R1["rw 边 ①<br/>T2 更新 T1 读过的行"]
  T2["T2 · SELECT count = 2<br/>快照读"] --> R2["rw 边 ②<br/>T1 更新 T2 读过的行"]
  R1 --> D["两条 rw 边相连<br/>危险结构 · 枢纽为 T1 或 T2"]
  R2 --> D
  D --> E["枢纽先提交时<br/>另一方的 COMMIT 得到 40001"]
```

#### 3.3.1 `SIReadLock` 的升级与参数

谓词锁最初尽可能细粒度，但内存有限，会向粗粒度 **升级（promotion）**：多个元组锁 → 页锁 → 整个关系锁。默认值可在 PostgreSQL 19 文档 19.12 Lock Management 中确认。

| 参数 | 默认值 | 含义 |
|---|---|---|
| `max_pred_locks_per_transaction` | 64 | 共享谓词锁表中每个进程的对象数 |
| `max_pred_locks_per_page` | 2 | 单页可加谓词锁的行数，超过则升级为页锁 |
| `max_pred_locks_per_relation` | -2 | 负数表示 `max_pred_locks_per_transaction / 2` = 32，超过则升级为关系锁 |

值太小、升级太频繁会增加 **误报的 `40001`**。尤其文档明确说明 **“顺序扫描（Sequential Scan）总是需要关系级谓词锁”**。小条件 `SELECT` 若走全表扫描，会给整张表加谓词锁，任何稍有重叠的并发写入看起来都像序列化冲突。因此 SSI 表要用 [PostgreSQL 索引实战设计](/zh/posts/postgresql-index-design/) 的方法诱导索引扫描，必要时调高 `max_pred_locks_per_transaction`、`max_pred_locks_per_relation`、`max_pred_locks_per_page`。文档也建议降低 `random_page_cost` 来偏好索引扫描。

在 `pg_locks` 中查看很简单。

```sql
-- Current predicate locks (SIReadLock) and their targets
SELECT pid, locktype, mode, relation::regclass AS rel, page, tuple, granted
FROM pg_locks
WHERE mode = 'SIReadLock';

-- Snapshots and xmin held by older serializable transactions
SELECT pid, state, now() - xact_start AS xact_age,
       backend_xid, backend_xmin, left(query, 60) AS query
FROM pg_stat_activity
WHERE xact_start IS NOT NULL
ORDER BY xact_start
LIMIT 20;
```

#### 3.3.2 SSI 的细节规则与 23505 例外

- **只读事务**：文档建议尽可能声明 `READ ONLY`。只读事务通常能在启动时判断自己不会冲突，从而不拿谓词锁，或者在提交前释放。`SERIALIZABLE READ ONLY DEFERRABLE` 是 Serializable 事务 **阻塞等待** 的唯一情况：它会等获得一个保证安全的快照。
- **SIReadLock 在提交后仍会保留**：文档指出“SIRead 锁往往需要保留到重叠的读写事务结束为止，甚至超过提交”。因此长事务会占住谓词锁表。
- **唯一约束冲突（`23505`）例外**：文档明确指出，“即使先显式检查键不存在再插入，也可能因与重叠的 Serializable 事务冲突而报告唯一约束冲突”。这实际上是序列化失败的一种，但服务器看不到读写之间的关联，于是报告 `23505` 而不是 `40001`。另外，SSI 并不意味着 `SELECT ... FOR UPDATE` 和显式锁都不需要了；文档建议移除不再需要的显式锁，但保留应用逻辑需要的 `FOR UPDATE`。

```sql
BEGIN ISOLATION LEVEL SERIALIZABLE;

SELECT count(*) FROM on_call WHERE on_call = true;  -- 2

UPDATE on_call SET on_call = false WHERE id = 'A';

COMMIT;
-- If the competing transaction committed first
-- ERROR: could not serialize access due to read/write dependencies among transactions
-- SQLSTATE 40001 · Detail: Reason code: Canceled on identification as a pivot, during commit attempt.
-- Hint: The transaction might succeed if retried.
```

## 4. MySQL InnoDB 隔离级别与读取陷阱

### 4.1 Consistent Read 与 Current Read

MySQL 8.4 文档 17.7.2.3 的要点是：在 InnoDB `READ COMMITTED` 和 `REPEATABLE READ` 下，普通 `SELECT` 是 **非锁定一致性读（Consistent Nonlocking Read）**，而 `UPDATE`、`DELETE` 以及锁定读（`SELECT ... FOR UPDATE`、`SELECT ... FOR SHARE`）是 **读取最新已提交状态的当前读（Current Read）**。同一事务内，普通 `SELECT` 和 `UPDATE` 看到的是不同时间点的数据。

文档写道：“不建议在同一 `REPEATABLE READ` 事务中混用锁定语句（`UPDATE`、`INSERT`、`DELETE` 或 `SELECT ... FOR ...`）和非锁定 `SELECT`。” 典型的复现如下。

```sql
-- REPEATABLE READ (InnoDB default)
SELECT COUNT(c1) FROM t1 WHERE c1 = 'xyz';  -- 0 rows: not in the snapshot
DELETE FROM t1 WHERE c1 = 'xyz';            -- deletes rows another transaction just committed!
```

普通 `SELECT` 看首次读取的快照返回 0 行，但 `DELETE` 读取最新已提交版本，找到符合条件的行并删除。删除或更新的结果立刻对该事务可见。这个陷阱在“先用 `SELECT` 确认存在，再 `DELETE`/`UPDATE`”的代码中表现为“改掉的行和确认过的行不一样”。

### 4.2 锁定读与间隙锁 —— `REPEATABLE READ` vs `READ COMMITTED`

在 InnoDB `REPEATABLE READ` 下，锁定读、`UPDATE`、`DELETE` 根据搜索条件加不同的锁。

- **唯一索引加唯一等值条件**：只锁找到的那一条索引记录，不锁前面的间隙。
- **其他条件（范围、非唯一索引、无索引）**：对扫描到的索引范围加间隙锁或 Next-Key Lock，阻止其他会话插入。这就是 `REPEATABLE READ` 下锁定读能防止 Phantom 的原因。
- **完全没有索引**：全表扫描到的每条记录都会被锁。

`READ COMMITTED` 每条语句使用新快照，并 **禁用间隙锁**，间隙锁只用于外部键约束检查和重复键检查。结果 phantom 可能出现，但锁争用和死锁减少。文档总结的差异如下。

| 项目 | REPEATABLE READ（默认） | READ COMMITTED |
|---|---|---|
| 一致性读快照 | 首次一致性读时固定 | 每条语句新快照 |
| 间隙锁 | 范围检索、非唯一索引使用 | 外部键和重复键检查外禁用 |
| Phantom | 锁定读下防止 | 可能出现 |
| 不匹配 `WHERE` 的行 | 保留扫描过的行锁 | 评估后立即释放 |
| 对已锁行的 `UPDATE` | 等待 | semi-consistent read 后按需加锁 |
| 二进制日志 | 允许 STATEMENT | 必须 ROW（`MIXED` 自动转 ROW） |

`semi-consistent read` 是 `READ COMMITTED` 的 `UPDATE` 遇到已经锁住的行时的行为：不等待，先读取最新已提交版本以评估 `WHERE` 条件；若符合，则再读一次并加锁或等待锁。它能减少锁等待，但只适用于“已经被锁住的行”。

### 4.3 InnoDB `SERIALIZABLE` 不是 SSI

MySQL 文档 17.7.2.1 把 `SERIALIZABLE` 描述为“类似 `REPEATABLE READ`，但若 `autocommit` 关闭，InnoDB 会把所有普通 `SELECT` 隐式转换为 `SELECT ... FOR SHARE`”。当 `autocommit` 开启时，`SELECT` 自身就是事务，已知是只读的，可以作为一致性读串行化而不阻塞。

这与 PostgreSQL SSI 有 **决定性差异**。InnoDB 连读取都加共享锁，用阻塞实现串行化；PostgreSQL 不阻塞读，而是追踪依赖并用 `40001` 中止。

- **实现**：PostgreSQL 用 SSI（快照加谓词锁追踪）；InnoDB 把普通 `SELECT` 转为 `FOR SHARE`。
- **读取阻塞**：PostgreSQL 没有（仅 `READ ONLY DEFERRABLE` 例外）；InnoDB 在读的行上加 S 锁。
- **失败形态**：PostgreSQL 是 `40001` serialization_failure；InnoDB 是锁等待超时 `1205` 或死锁 `1213`。
- **重试设计**：PostgreSQL 必须重试 `40001`、`40P01`；InnoDB 以超时/死锁重试和加锁顺序设计为主。读多的负载在 InnoDB 上会因锁争用处于劣势。

MySQL 把 `SERIALIZABLE` 定位为 XA 事务或诊断并发和死锁问题的特殊级别。一般服务若需要在 MySQL 上防 Write Skew，比 `SERIALIZABLE` 更现实的是 **统一交叉行的 `SELECT ... FOR UPDATE` 加锁顺序**，或者 **约束与计数行**。

### 4.4 用锁定读防住 Write Skew

在 MySQL InnoDB `REPEATABLE READ` 下要防住值班例子，就把 `SELECT` 改成锁定读。

```sql
START TRANSACTION;
SELECT count(*) FROM on_call WHERE on_call = true FOR UPDATE;  -- S locks on both rows
UPDATE on_call SET on_call = false WHERE id = 'A';
COMMIT;
```

两个事务都尝试锁同样的两行，于是一方等待。先提交的一方改了行之后，第二个事务在锁释放后读取最新已提交版本，看到 `count = 1`，可以自行中止。注意 `SELECT ... FOR UPDATE` **包含间隙锁**，因此范围条件和索引设计可能带来死锁。要统一加锁顺序，并考虑 `ON DUPLICATE KEY UPDATE` 或 `FOR UPDATE SKIP LOCKED`（用于工作队列）。`performance_schema.data_locks` 和 `data_lock_waits` 的分析见 [MySQL InnoDB 锁与死锁实战](/zh/posts/mysql-innodb-locks-and-deadlocks/)。

## 5. 隔离级别选择策略与 Spring @Transactional + 40001 重试

### 5.1 按业务模式选择

隔离级别用全局默认值，再按 **不变量单元设置例外** 最务实。绝大多数 OLTP 用 `READ COMMITTED` 或 `REPEATABLE READ` 就够了，只对存在写争用的特定事务用锁、SSI、约束加强保护。

| 业务模式 | 推荐方式 | 代价·注意 |
|---|---|---|
| 单行余额、库存扣减 | 原子 UPDATE 或 `FOR UPDATE` | 锁等待 · 条件不满足时检查影响行数 0 |
| 同一行读-校验-写 | 乐观版本（`WHERE version = :v`） | 冲突时重试或返回 409 |
| 多行合计、数量的不变量（Write Skew） | PG：`SERIALIZABLE` + 重试 / MySQL：交叉行锁、约束 | `40001` 重试、死锁 |
| 长列表在某一时刻一致读取 | PG：`REPEATABLE READ` / MySQL：`REPEATABLE READ` 首次读 | 长快照 → VACUUM、purge 延迟 |
| 大查询与报表 | 只读副本 + `READ ONLY` 事务 | 复制延迟 |
| 跨服务事务 | 本地事务 + Outbox/Saga | 最终一致 |

有一条原则与隔离级别无关：**保持事务短小**。PostgreSQL 设置 `idle_in_transaction_session_timeout`、`statement_timeout`、`lock_timeout`；MySQL 按事务长度设置 `innodb_lock_wait_timeout`、`wait_timeout`。在事务里调用外部 HTTP，无论隔离级别多高，都只会拉长锁等待。结合 [超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/) 的分层超时预算一起使用。

### 5.2 Spring `@Transactional` 的隔离级别规则

Spring `@Transactional(isolation = ...)` 默认是 `Isolation.DEFAULT`。它不在 JDBC 驱动上设置任何值，而是跟随 **数据库默认值**，因此同一份代码在 PostgreSQL（`READ COMMITTED`）和 MySQL（`REPEATABLE READ`）上行为可能不同。

- **只有开启新事务时才生效**：在 `REQUIRED`（默认）下加入已有事务时，沿用该事务的隔离级别。要改变隔离级别必须用 `REQUIRES_NEW` 开启新事务。
- **`REQUIRES_NEW` 的副作用**：同时占用外层事务的连接，共两个连接；外层回滚时内层仍会提交。要同时考虑连接池耗尽和一致性问题。
- **代理边界**：同类内部调用（self-invocation）或 `private` 方法不经过代理，隔离级别和传播都会被忽略。更多陷阱见 [Spring @Transactional 实战陷阱](/zh/posts/spring-transactional-pitfalls/)。
- **MySQL 与 PostgreSQL 混用**：用 H2 或其他数据库跑测试会漏掉隔离级别行为差异。PostgreSQL 的 `40001` 行为在 MySQL 测试里不会复现。

```java
// Declare the SERIALIZABLE transaction with a template; wrap it with retry outside.
private final TransactionTemplate serializableTx;

public SerializableTxTemplate(PlatformTransactionManager txManager) {
    this.serializableTx = new TransactionTemplate(txManager);
    this.serializableTx.setIsolationLevel(TransactionDefinition.ISOLATION_SERIALIZABLE);
    this.serializableTx.setTimeout(5); // seconds · bound the lock wait
}

public Boolean takeOffCall(UUID doctorId) {
    return retry.execute(ctx ->
        serializableTx.execute(status -> {
            long onCall = jdbc.queryForObject(
                "SELECT count(*) FROM on_call WHERE on_call = true", Long.class);
            if (onCall <= 1) {
                return false; // invariant violation → stop in logic before commit
            }
            jdbc.update("UPDATE on_call SET on_call = false WHERE id = ?", doctorId);
            return true;
        })
    );
}
```

### 5.3 `40001` 重试模式 —— 边界、异常翻译与退避

PostgreSQL 文档 13.5 明确规定了序列化失败的处理原则。

- `REPEATABLE READ` 和 `SERIALIZABLE` 都可能产生序列化错误，SQLSTATE 始终是 **`40001`**。死锁错误 **`40P01`** 也建议重试。
- **从开头重试整个事务**，包括决定发什么 SQL 的逻辑和取值。这正是 PostgreSQL 不提供自动重试的原因。
- 唯一键冲突 `23505`、排他约束冲突 `23P01` 也可能是序列化失败，但也可能是持久错误，不要无条件重试，要结合业务判断。
- 争用激烈时，一次可能不成，需要多次尝试。

#### 5.3.1 异常以什么类型抛出

从 Spring Framework 6.2（Spring Boot 4 的基础）起，`JpaTransactionManager` + `HibernateJpaDialect` 会尽可能把提交、回滚时的 Hibernate 异常翻译为 `DataAccessException` 子类。以前 JPA 提交被拒时可能抛出 `JpaSystemException: Unable to commit against JDBC Connection` 或 `TransactionSystemException`，无法被 `CannotAcquireLockException` 捕获（spring-framework #31274）。从 6.0.3 起，SQL 状态 `40001` 归为 `CannotAcquireLockException`（共同父类 `PessimisticLockingFailureException`），而 `CannotSerializeTransactionException` 由于 JDBC 语义不一致已被废弃。

即便如此，出于防御仍应 **同时检查异常类型和根因的 SQLSTATE**。直接用 JDBC 时看 `SQLException` 的 SQLSTATE；JPA 看根因 `SQLException` 的 SQLSTATE；MySQL 还要看 `errorCode` 1213（死锁）、1205（锁等待超时）。

```java
static boolean isRetryable(Throwable ex) {
    for (Throwable t = ex; t != null; t = t.getCause()) {
        if (t instanceof CannotAcquireLockException
                || t instanceof PessimisticLockingFailureException
                || t instanceof CannotSerializeTransactionException) {
            return true;
        }
        if (t instanceof SQLException se) {
            String state = se.getSQLState();
            if ("40001".equals(state) || "40P01".equals(state)) {
                return true;
            }
            if (se.getErrorCode() == 1213 || se.getErrorCode() == 1205) {
                return true; // MySQL deadlock · lock wait timeout
            }
        }
        if (t instanceof OptimisticLockingFailureException) {
            return true; // optimistic version conflict
        }
    }
    return false;
}
```

#### 5.3.2 重试边界放在 `@Transactional` 之外

最常见的错误是在 `@Transactional` 方法 **内部** 写重试循环。同一事务已因 `40001` 回滚处于中止（aborted）状态，在里面重试不可能成功。重试边界必须位于事务 **之外**，因此不要把 `@Transactional` 和 `@Retryable`（或 Resilience4j `Retry`）叠在同一个方法上，而要拆到 **不同 Bean 的方法**。关于切面顺序（重试在事务外层）见 [熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)。

```java
@Service
class TransferRetryService {
    private static final int MAX_ATTEMPTS = 4;
    private final TransactionTemplate tx;
    private final SecureRandom random = new SecureRandom();

    TransferRetryService(PlatformTransactionManager txManager) {
        this.tx = new TransactionTemplate(txManager);
        this.tx.setIsolationLevel(TransactionDefinition.ISOLATION_SERIALIZABLE);
        this.tx.setTimeout(5); // seconds · bound the lock wait
    }

    <T> T executeWithRetry(Supplier<T> workInsideTx) {
        for (int attempt = 1; ; attempt++) {
            try {
                return tx.execute(status -> workInsideTx.get()); // new transaction each time
            } catch (RuntimeException ex) {
                if (!isRetryable(ex) || attempt >= MAX_ATTEMPTS) {
                    throw ex;
                }
                backoff(attempt);
            }
        }
    }

    private void backoff(int attempt) {
        // Full jitter: random wait in [0, min(1s, 50ms × 2^(attempt-1)))
        long ceiling = Math.min(1_000L, 50L << (attempt - 1));
        long sleepMs = (long) (random.nextDouble() * ceiling);
        try {
            Thread.sleep(sleepMs);
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted", ie);
        }
    }
}
```

Spring Retry 的 `RetryTemplate.builder().exponentialBackoff(initial, multiplier, max, randomized)` 或 Resilience4j `RetryConfig` 的 `enableRandomizedWait()`、`randomizedWaitFactor`（0–1）也能加入同样的抖动。**Full Jitter** 从 `[0, min(cap, base × 2^attempt))` 中随机取等待时间，减少多个实例在同一时刻重试、在同一行再次相撞的 **thundering herd**。

#### 5.3.3 可以重试的工作应满足的条件

重试会重新执行整个事务，所以工作必须 **可安全重跑**。

- **不在事务内做外部副作用**：邮件、支付 API、HTTP 调用每次重试都可能重复，而失败事务做过的外部调用无法撤销。副作用应在提交后通过 Outbox 发出（[Transactional Outbox 模式](/zh/posts/transactional-outbox-pattern/)），或者拆成独立步骤。
- **重跑结果必须相同**：用随机数或当前时间生成 ID，每次重试都会产生不同的行。用幂等键或业务唯一键防止重复（[API 幂等键实战设计](/zh/posts/idempotency-key-design/)）。跨服务的补偿见 [Saga 模式实战设计](/zh/posts/saga-pattern-distributed-transaction-design/)。
- **不要放进快照读或长 I/O**：在重试间隔期间一直握着锁，会招来其他事务的冲突。根据 `SELECT` 结果再用 HTTP 询问其他服务，重试成本很高。必要时用 [读写分离与 PgBouncer 路由](/zh/posts/database-read-write-split-pgbouncer-design/) 把重读分出去。
- **阻止无限重试**：重试次数用尽后返回 503（或业务错误 409）并记录指标。再配合 [熔断器](/zh/posts/circuit-breaker-and-retry-design/)，避免重试堆积更多请求。

```mermaid
sequenceDiagram
  participant C as 调用方
  participant R as 重试包装器
  participant T as 事务边界
  participant S as 服务逻辑
  participant DB as PostgreSQL
  C->>R: transfer(command)
  loop 最多 4 次 · Full Jitter 等待
    R->>T: 开启新事务
    T->>S: 执行业务逻辑
    S->>DB: SELECT · UPDATE
    DB-->>S: 结果
    S->>T: 返回
    T->>DB: COMMIT
    alt 成功
      DB-->>T: OK
      T-->>R: 返回
    else 40001 或 40P01
      DB-->>T: ERROR serialization_failure
      T-->>R: CannotAcquireLockException
      R->>R: 退避 · 抖动后开新事务
    end
  end
  R-->>C: 成功或最终失败
```

## 6. 运维诊断、监控与检查清单

### 6.1 观察什么

隔离级别问题大多从“数据偶尔不对”开始，没有观测很难复现。从一开始就留下观察点。

- **长事务**：PostgreSQL 看 `pg_stat_activity.xact_start`、`backend_xmin`；InnoDB 看 `information_schema.innodb_trx` 的 `trx_started`。长事务会同时抓住 PostgreSQL 的 `xmin` horizon 和 InnoDB 的 purge。
- **锁等待与死锁**：PostgreSQL 看 `pg_locks` 中 `granted=false` 的行和 `SIReadLock`，以及 `log_lock_waits`；InnoDB 看 `performance_schema.data_lock_waits` 和 `SHOW ENGINE INNODB STATUS` 的 `LATEST DETECTED DEADLOCK`。
- **序列化失败频率**：PostgreSQL 统计应用日志与指标里的 SQLSTATE `40001`、`40P01`；InnoDB 统计死锁 `1213`、超时 `1205`。
- **谓词锁与 undo 内存**：PostgreSQL 看 `pg_locks` 中 `SIReadLock` 的数量和 `max_pred_locks_*` × `max_connections` 的预算；InnoDB 看 undo 日志、purge 延迟和 `trx_rows_locked`。
- **子事务与 savepoint 累积**：PostgreSQL 检查 `SAVEPOINT` 是否释放以及 PL/pgSQL 异常块数量；InnoDB 检查 savepoint 使用（不推荐）。
- **事务长度限制**：PostgreSQL 设置 `idle_in_transaction_session_timeout`、`statement_timeout`、`lock_timeout`；InnoDB 以 `innodb_lock_wait_timeout`（默认 50 秒）为基准。

数据库不会自动为 `40001` 提供指标，所以 **必须在应用里用 Micrometer 等统计重试次数、成功率和最终失败**。重试突然增加时，先从查询计划确认是否由升级（promotion）或全表扫描谓词锁导致。

### 6.2 故障应对表

| 症状 | 先看什么 | 应对 |
|---|---|---|
| `40001` 激增 | 执行计划是否全表扫描、`max_pred_locks_*`、并发写入范围 | 诱导索引扫描、调高参数、缩小冲突范围 |
| 死锁 `40P01`/`1213` | 加锁顺序、间隙锁范围、是否缺索引 | 统一加锁顺序、加索引、缩短事务 |
| `23505` 间歇出现 | 唯一约束、键生成逻辑 | 区分序列化失败与持久冲突后再重试 |
| 查询变慢、bloat 增长 | `xmin` horizon、长事务、`idle in transaction` | 设置 `idle_in_transaction_session_timeout`，检查 VACUUM |
| MySQL 删掉了 SELECT 没查到的行 | 普通 `SELECT` 后接 DML、隔离级别 | 合并为 `FOR UPDATE` 或单条语句，考虑切到 RC |
| 重试一直失败 | 重试边界是否在事务内部 | 把重试包装器移到事务之外 |
| 锁等待耗尽线程 | 连接池、`lock_timeout`、事务内外部调用 | 超时预算、Outbox 与异步拆分 |

### 6.3 检查清单 12 项

- [ ] 团队了解 PostgreSQL（默认 `READ COMMITTED`）与 MySQL（默认 `REPEATABLE READ`）默认值差异，并能解释 `@Transactional` 保持 `DEFAULT` 的含义。
- [ ] 不存在读出后算好再以绝对值覆盖的 Lost Update 模式，或用原子 UPDATE、行锁、乐观版本中的一种做了防御。
- [ ] 跨多行的不变量（合计、数量、值班、预约）评估过 Write Skew 可能，并选了锁、SSI、约束、序列化点之一。
- [ ] 使用 PostgreSQL `SERIALIZABLE` 的路径有 `40001`、`40P01` 重试，且重试在事务之外以新事务执行。
- [ ] 有重试次数上限和指数退避 + Full Jitter，最终失败时的响应码和指标已确定。
- [ ] 判断可重试异常时同时看类型（`CannotAcquireLockException`、`PessimisticLockingFailureException`）和根因 `SQLException` 的 SQLSTATE（`40001`、`40P01`、MySQL `1213`/`1205`）。
- [ ] 事务内没有外部 HTTP 调用、邮件、支付等副作用；若有，已移到 Outbox/Saga 或用幂等键保护。
- [ ] 在 MySQL `REPEATABLE READ` 下没有相信普通 `SELECT` 结果再做 `UPDATE`/`DELETE` 的代码，必要时改为 `FOR UPDATE` 或单条语句。
- [ ] 理解 MySQL `SERIALIZABLE` 与 PostgreSQL SSI 的差异（阻塞 vs `40001`），在 MySQL 上优先考虑交叉行锁与约束。
- [ ] PostgreSQL SSI 的表能诱导索引扫描，并检查 `max_pred_locks_per_transaction`（64）、`per_relation`（-2）、`per_page`（2）升级导致的 40001 增加。
- [ ] 通过 `RELEASE SAVEPOINT` 和短事务，避免 `SAVEPOINT`、PL/pgSQL `EXCEPTION` 块、`NESTED` 传播让打开的 subxid 超过 64 个。
- [ ] 监控 `idle_in_transaction_session_timeout`、`statement_timeout`、`lock_timeout`（MySQL 为 `innodb_lock_wait_timeout`）以及锁等待、`40001`、死锁指标。

### 6.4 一起看看

- InnoDB 锁、Gap Lock 与死锁分析：[MySQL InnoDB 锁与死锁实战](/zh/posts/mysql-innodb-locks-and-deadlocks/)
- 抓住快照的 `xmin` horizon 与清理：[PostgreSQL VACUUM 与 Autovacuum 调优](/zh/posts/postgresql-vacuum-autovacuum-tuning/)
- 减少 SSI 全表扫描谓词锁的索引设计：[PostgreSQL 索引实战设计](/zh/posts/postgresql-index-design/)
- 转账的借贷不变量：[复式记账与支付实战设计](/zh/posts/double-entry-ledger-payment-design/)
- 传播、代理与回滚陷阱：[Spring @Transactional 实战陷阱](/zh/posts/spring-transactional-pitfalls/)
- 锁、advisory lock 与分布式锁：[分布式锁实战设计](/zh/posts/distributed-lock-design/)
- 重跑安全性：[API 幂等键实战设计](/zh/posts/idempotency-key-design/) · [Transactional Outbox 模式](/zh/posts/transactional-outbox-pattern/) · [Saga 模式实战设计](/zh/posts/saga-pattern-distributed-transaction-design/)
- 超时、连接池与读写分离：[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/) · [读写分离与 PgBouncer 路由](/zh/posts/database-read-write-split-pgbouncer-design/)
- 重试抖动与熔断器：[熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)
- 与隔离级别相连的事件存储：[Event Sourcing 与 CQRS 实战设计](/zh/posts/event-sourcing-cqrs-production-design/)

隔离级别是“允许哪些不一致”的契约，MVCC 是实现它的结构。同一行用原子语句守住，跨多行的不变量用锁、SSI 或约束守住，选择 `SERIALIZABLE` 时连代价 `40001` 在事务外重试的边界一起设计——这样才能把并发问题变成可预测的失败。
