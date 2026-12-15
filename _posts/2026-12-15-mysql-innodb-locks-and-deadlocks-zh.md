---
layout: post
title: "MySQL InnoDB Lock与Deadlock实战：Gap Lock、Next-Key Lock、事务边界与performance_schema排查"
summary: "死锁和锁等待不是由SQL的含义决定，而是由索引和隔离级别决定。以MySQL 8.4为基准，梳理Gap Lock、Next-Key Lock、Insert Intention Lock的加锁范围，READ COMMITTED的差异，三类实战死锁，以及performance_schema排查查询。"
image: /img/og/mysql-innodb-locks-and-deadlocks-zh.png
image_alt: "MySQL InnoDB Lock与Deadlock实战：Gap Lock、Next-Key Lock、事务边界与performance_schema排查"
category: 开发
lang: zh
ref: mysql-innodb-locks-and-deadlocks
permalink: /zh/posts/mysql-innodb-locks-and-deadlocks/
---

<dl class="facts">
  <div><dt>默认隔离</dt><dd class="long">REPEATABLE READ</dd></div>
  <div><dt>锁等待</dt><dd>50<small>秒</small></dd></div>
  <div><dt>死锁检测</dt><dd>ON</dd></div>
  <div><dt>队列抢占</dt><dd class="long">SKIP LOCKED</dd></div>
</dl>

## “库存还在，订单却停了”

凌晨两点，八台取消订单的 worker 同时操作同一张订单表，日志里每秒刷出几条 `Deadlock found when trying to get lock; try restarting transaction`（1213）。重试已经写了三次，却仍在同一秒再次失败。原因是两个 worker **按相反顺序拿住了同样的两行**，所以重试次数再多，也只会在同一个位置再撞一次。

另一天的问题不是死锁，而是等待。后台的批量取消 API 等了 50 秒，最后以 `Lock wait timeout exceeded`（1205）返回 504，期间连接池被抽干。原因在于 `WHERE order_no = ?` 上没有索引：本来只想取消一行的 `UPDATE` 扫了整张表，把每一行和每一段间隙都锁住了。

两次都不是 SQL 写错了。**InnoDB 的加锁范围不取决于语句的含义，而取决于它扫描了哪个索引、以什么形状扫描，以及隔离级别是什么。** 本文以 MySQL 8.4 为基准，把这条决定链拆成六部分。

1. **Intention Lock、Record Lock、Gap Lock、Next-Key Lock、Insert Intention Lock 各自锁住什么。** 分不清它们，就读不懂死锁日志。
2. **同一条 `UPDATE`，有时只锁一行，有时锁整张表。** 索引和条件的形状决定范围。
3. **`REPEATABLE READ` 与 `READ COMMITTED` 在 Gap Lock 和快照上分道扬镳。** 改了隔离级别，等待和死锁的样子也会变。
4. **生产环境的死锁反复出现在三种形状里。** 相反顺序、S 锁升级、Gap Lock 加 Insert Intention。
5. **等待可以改成不等待**（`NOWAIT`、`SKIP LOCKED`），**而超时只回滚当前语句。**
6. **`performance_schema.data_locks`、`data_lock_waits` 能直接看到谁在挡谁。**

## 1. 锁的层次：什么锁住了什么

InnoDB 的锁不止一种。围绕同一行，表级标记（Intention Lock）、记录本身、记录前面的间隙、以及插入的意图，都是不同的对象。要读懂 `SHOW ENGINE INNODB STATUS` 的 `LOCK WAIT` 段或 `data_locks` 里的 `LOCK_MODE`，先要区分这四者。

### 1.1 Intention Lock 是“我要锁这一行”的标记

InnoDB 使用多粒度（multiple granularity）锁，让行锁和表锁可以共存。锁行之前，先在表上取 Intention Lock。

- `SELECT ... FOR SHARE` 在表上取 `IS`，在行上取 `S`。
- `SELECT ... FOR UPDATE` 在表上取 `IX`，在行上取 `X`。

| 已持有 \ 请求 | `X` | `IX` | `S` | `IS` |
|---|---|---|---|---|
| `X` | 冲突 | 冲突 | 冲突 | 冲突 |
| `IX` | 冲突 | 兼容 | 冲突 | 兼容 |
| `S` | 冲突 | 冲突 | 兼容 | 兼容 |
| `IS` | 冲突 | 兼容 | 兼容 | 兼容 |

关键在于 `IX` 与 `IX`、`IS` 与 `IS`、`IX` 与 `IS` 都兼容。所以不同事务可以自由锁同一张表的不同行。手册的表述是：

> Intention locks do not block anything except full table requests (for example, `LOCK TABLES ... WRITE`). The main purpose of intention locks is to show that someone is locking a row, or going to lock a row in the table.

实践中出问题的地方，是用 `LOCK TABLES ... WRITE` 的批处理，或者 `mysqldump`、`pt-online-schema-change` 这类工具去拿表锁的瞬间：只要有未提交事务持有 `IX`，这个请求就得等。

这里还有一个常被混淆的点：**DDL 的等待不是 InnoDB 锁，而是元数据锁（MDL）。** `ALTER TABLE` 等的是由 `lock_wait_timeout`（默认 31536000 秒，实际上等于无限）控制的锁，与 `innodb_lock_wait_timeout` 是两个变量。这条边界在[不停机 Schema 迁移实战](/zh/posts/zero-downtime-schema-migration/)里讲得更细。

### 1.2 Record Lock 锁的是索引记录，不是行

Record Lock 名字虽如此，落点却是**索引记录**，不是“行”。手册写得很直接：“Record locks always lock index records, even if a table is defined with no indexes.” 如果一张表没有任何索引，InnoDB 会创建隐藏的聚簇索引（`GEN_CLUST_INDEX`，6 字节 row id），并通过它加锁。

由此得出两个实践结论。

- **没有主键，就无法界定“同一行”。** 两行值完全相同，隐藏 row id 不同，就是两条不同记录。复制、清理任务里假设“值相同锁也相同”，一定会错。
- **修改二级索引列的 `UPDATE` 会碰两处。** 插入新条目、把旧条目 delete-mark，锁同时覆盖 `WHERE` 用到的索引和聚簇索引（见 2.4 节）。

### 1.3 Gap Lock 只阻止插入

Gap Lock 落在索引记录之间、第一条记录之前、最后一条记录之后。例如 `SELECT c1 FROM t WHERE c1 BETWEEN 10 AND 20 FOR UPDATE;` 会阻止其他事务在这个区间的空隙里插入 15。

> Gap locks in `InnoDB` are “purely inhibitive”, which means that their only purpose is to prevent other transactions from inserting to the gap. Gap locks can co-exist. A gap lock taken by one transaction does not prevent another transaction from taking a gap lock on the same gap. There is no difference between shared and exclusive gap locks. They do not conflict with each other, and they perform the same function.

这段话解释了一半的死锁。**两个事务可以同时在同一段间隙上持有 Gap Lock。** 它们都只是“禁止插入”的标记，`S`、`X` 的区分没有意义。而两者都试图往这段间隙插入时，就都撞上了对方的标记（见 4.3 节）。

### 1.4 Next-Key Lock = 记录锁 + 前面的间隙锁

Next-Key Lock 是索引记录上的 Record Lock 与该记录**前面**间隙上的 Gap Lock 的组合。索引里有 10、11、13、20 时，区间是这样划分的：

```none
(-∞, 10]
(10, 11]
(11, 13]
(13, 20]
(20, +∞)
```

最后一个区间锁住的是比索引中任何值都大的虚拟记录 supremum。supremum 不是真实记录，所以实际效果只锁住最大值之后的那段间隙。在默认的 `REPEATABLE READ` 下，InnoDB 用 Next-Key Lock 做搜索和索引扫描，用来阻止幻读。

### 1.5 Insert Intention Lock：插入前的意图

Insert Intention Lock 是 `INSERT` 在写入之前取的一种 Gap Lock。它的目的是让插入同一段间隙的事务**在位置不同时**不必互相等待。索引里有 4 和 7 时，一个事务插 5、另一个插 6，各自取 Insert Intention Lock，但互不阻塞。

反过来，如果这段间隙上已经有 Gap Lock（或 Next-Key Lock），Insert Intention Lock 就要等。相当于在“禁止插入”的标记前排队申请插入。这种不对称，就是 4.3 节死锁的另一半。

```mermaid
flowchart TB
  IDX["索引记录 10 · 11 · 13 · 20"] --> NK["Next-Key Lock<br/>记录 + 前面的间隙"]
  NK --> I1["(-∞, 10]"]
  NK --> I2["(10, 11]"]
  NK --> I3["(11, 13]"]
  NK --> I4["(13, 20]"]
  NK --> I5["(20, +∞)<br/>supremum"]
  IDX --> II["Insert Intention Lock<br/>仅插入前的间隙"]
  II --> J1["在 4 与 7 之间插入 5"]
  II --> J2["与同间隙插入 6<br/>互不阻塞"]
  GAP["同一间隙上的 Gap Lock"] --> J3["存在时 Insert Intention 要等"]
  J1 --> J3
```

## 2. 同一条 SQL，不同的锁：索引决定范围

人们容易把 `SELECT ... FOR UPDATE` 和 `UPDATE` 理解成“锁住符合条件的行”。但 InnoDB 实际锁住的是**它扫描过的每一条索引记录**。所以同一条语句，可能只锁一行，也可能锁整张表，全看索引。

### 2.1 唯一索引等值条件：只有一个 Record Lock

通过唯一索引找到唯一一行时，只锁那条记录，不锁它前面的间隙。

```sql
-- id 是主键（唯一），所以只有 Record Lock。前面间隙插入什么都无关。
SELECT * FROM child WHERE id = 100 FOR UPDATE;
```

有两个例外需要留意。第一，**复合唯一索引只用其中部分列作条件时，Gap Lock 会回来。** 手册写的是“This does not include the case that the search condition includes only some columns of a multiple-column unique index; in that case, gap locking does occur.” 多租户表 `UNIQUE (tenant_id, order_no)` 上只写 `WHERE order_no = ?`，就是典型场景。

第二，**要找的值不存在时，会加 Gap Lock。** 没有记录可锁，InnoDB 就锁住“这个值本该在的位置”。

```sql
-- user_id = 42 不存在时，锁住 42 应该出现的那段间隙，之后 INSERT 42 会等
DELETE FROM coupons WHERE user_id = 42;
```

### 2.2 非唯一索引、范围条件：Next-Key Lock

非唯一索引或范围条件，会把扫描到的整段区间用 Next-Key Lock 锁住。

```sql
SELECT * FROM orders
 WHERE created_at BETWEEN '2026-12-01' AND '2026-12-07'
 FOR UPDATE;
```

在这个事务结束前，`created_at = '2026-12-03 10:00'` 的新订单 `INSERT` 都要等。值是否存在无关紧要，这段区间里的所有空隙都被锁住了。

### 2.3 没有索引，表就被锁住

`WHERE` 用到的列没有索引时，InnoDB 从头到尾扫描聚簇索引，把遇到的每条记录和空隙都锁住，最后连 supremum 一起锁。

```sql
-- order_no 没有索引时，取消一条订单会锁住整张表
UPDATE orders SET status = 'CANCELED' WHERE order_no = 'A-100';
```

这时 `performance_schema.data_locks` 会出现这样的行。

```none
INDEX_NAME: PRIMARY
LOCK_TYPE:  RECORD
LOCK_MODE:  X
LOCK_STATUS: GRANTED
LOCK_DATA:  supremum pseudo-record
```

`LOCK_MODE` 只有一个 `X`（没有逗号）表示 Next-Key Lock。`LOCK_DATA: supremum pseudo-record` 的意思是“从最后一个值之后一直锁到无穷”，开放范围条件和全表扫描经常产生它。

小表还要多一层小心。**即使有索引，只要优化器选了全表扫描，也会锁全表**，因为只有几行的表上扫表比走索引更便宜。检查加锁范围时，先看 `EXPLAIN` 的 `type` 是不是 `ALL`。

嵌套子查询也是坑：外层语句的加锁读不会锁子查询里的表。

```sql
-- t2 不会被锁
SELECT * FROM t1 WHERE c1 = (SELECT c1 FROM t2) FOR UPDATE;
-- 要锁它，子查询里也要写
SELECT * FROM t1 WHERE c1 = (SELECT c1 FROM t2 FOR UPDATE) FOR UPDATE;
```

### 2.4 通过二级索引加锁，也会锁住主键记录

`UPDATE` 走二级索引时，锁同时落在二级索引条目和聚簇索引记录**两边**。同一二级值对应的行越多，范围就越宽。真实的 `data_locks` 输出是这样。

```none
INDEX_NAME: CountryCode   LOCK_MODE: X            LOCK_DATA: 'LUX', 2452
INDEX_NAME: PRIMARY       LOCK_MODE: X,REC_NOT_GAP LOCK_DATA: 2452
INDEX_NAME: CountryCode   LOCK_MODE: X,GAP         LOCK_DATA: 'LVA', 2434
```

三行这样读：

- 第一行：二级索引 `CountryCode` 的 `'LUX'` 条目上有 Next-Key Lock（含前面的间隙）。
- 第二行：该条目指向的聚簇索引记录（主键 2452）上只有 Record Lock（`REC_NOT_GAP`）。
- 第三行：下一个值 `'LVA'` 前面的间隙上有 Gap Lock。同一二级值有多行时，这段范围相应变宽。

“我以为通过二级索引锁得很窄”，结果因为主键记录锁，别的事务连那一行都碰不了——这种情况就出在这里。

## 3. `REPEATABLE READ` 与 `READ COMMITTED`

MySQL 的默认隔离级别是 `REPEATABLE READ`。在实际工作里，两个级别最关键的差别不是读一致性，而是**是否使用 Gap Lock**。

### 3.1 默认的 `REPEATABLE READ`：快照和加锁读看到的是两个世界

在 `REPEATABLE READ` 下，非锁定 `SELECT` 一直读事务第一次读时建立的快照；而 `FOR UPDATE`、`FOR SHARE`、`UPDATE`、`DELETE` 看到并锁住的是**最新状态**。把两者混在一个事务里，判断就会错位。

```sql
START TRANSACTION;
SELECT balance FROM account WHERE id = 1;                 -- 快照：100
UPDATE account SET balance = balance - 100 WHERE id = 1;  -- 按最新值计算
COMMIT;
```

从快照读到 100、判断“可以扣款”，但如果这期间别的事务已经扣过，`UPDATE` 会基于最新值（0）再减 100，于是不满足条件或者变成负数。手册之所以不建议这种组合，原因就在这里。

> It is not recommended to mix locking statements (`UPDATE`, `INSERT`, `DELETE`, or `SELECT ... FOR ...`) with non-locking `SELECT` statements in a single `REPEATABLE READ` transaction, because typically in such cases you want `SERIALIZABLE`.

换成实践规则很简单：**要靠锁做判断的事务，从第一句就用 `FOR UPDATE` 读；同一个事务里不要再用非锁定 `SELECT` 对同一份数据重新判断。**

### 3.2 `READ COMMITTED`：关掉 Gap Lock，立刻释放不匹配行的锁

在 `READ COMMITTED` 下，每次一致性读都会生成新快照。加锁侧的变化更明显。

- 加锁读、`UPDATE`、`DELETE` **不使用 Gap Lock**。Gap Lock 只保留给外键约束检查和重复键检查。
- `UPDATE`、`DELETE` 对不匹配 `WHERE` 的行，在条件求值后**立即释放**记录锁。
- 对已经加锁的行做 `UPDATE` 时，用 semi-consistent read 读取最新已提交版本，判断是否匹配。
- 二进制日志只支持 ROW 格式（8.4 默认为 ROW）。

一个例子就能看出差别。无索引表 `t` 里有 `(1,2),(2,3),(3,2),(4,3),(5,2)`，会话 A 执行 `UPDATE t SET b = 5 WHERE b = 3`。

```none
# REPEATABLE READ：不匹配的行也要持有到提交
x-lock(1,2); retain
x-lock(2,3); update(2,3) to (2,5); retain
x-lock(3,2); retain
x-lock(4,3); update(4,3) to (4,5); retain
x-lock(5,2); retain

# READ COMMITTED：不匹配的行立刻释放
x-lock(1,2); unlock(1,2)
x-lock(2,3); update(2,3) to (2,5); retain
x-lock(3,2); unlock(3,2)
x-lock(4,3); update(4,3) to (4,5); retain
x-lock(5,2); unlock(5,2)
```

在 `REPEATABLE READ` 下，第二个会话的 `UPDATE` 在第一行就被挡住；在 `READ COMMITTED` 下，它会借助 semi-consistent read 查看最新值继续推进。

### 3.3 并列对比

| | `REPEATABLE READ` | `READ COMMITTED` |
|---|---|---|
| 非锁定 `SELECT` | 第一次读时的快照 | 每条语句新快照 |
| 加锁读、`UPDATE` | Next-Key Lock（含间隙） | Record Lock（间隙仅外键、重复键） |
| 幻读 | 阻止 | 可能发生 |
| 不匹配行的锁 | 持有到提交 | `WHERE` 求值后立即释放 |
| 死锁概率 | 相对更高 | 降低，但不是 0 |
| 二进制日志格式 | ROW、MIXED | 仅 ROW |
| `LOCK_DATA` 中的 supremum | 常见 | 少见 |

`READ COMMITTED` 不是万能药。幻读可能发生，所以“根据查询返回的行数决定插入另一行”的逻辑在这个级别并不安全。而且死锁只是变少，不会消失。手册的措辞很准确：

> This greatly reduces the probability of deadlocks, but they can still happen.

### 3.4 怎么选

- **队列、任务抢占、大批量 `UPDATE`、短事务居多的服务**，`READ COMMITTED` 有助于减少等待和死锁。
- **同一事务内多次读取、且其间的一致性是业务规则**时，保留 `REPEATABLE READ`，改用加锁读保持一致。
- **Group Replication 多主模式**下，手册推荐 `READ COMMITTED`。

> For a group in multi-primary mode, unless you rely on `REPEATABLE READ` semantics in your applications, we recommend using the `READ COMMITTED` isolation level with Group Replication. `InnoDB` does not use gap locks in `READ COMMITTED`, which aligns the local conflict detection within `InnoDB` with the distributed conflict detection performed by Group Replication.

原因也在同一份文档里：Group Replication 的认证（certification）过程看不到 Gap Lock 信息，因此 `REPEATABLE READ` 下靠 Gap Lock 在本地挡住的冲突，在集群层面检测不到。

```mermaid
flowchart TB
  S["选择隔离级别"] --> RR["REPEATABLE READ<br/>默认值"]
  S --> RC["READ COMMITTED"]
  RR --> RR1["首次读取时建立快照<br/>非锁定 SELECT 不加锁"]
  RR --> RR2["加锁读、UPDATE、DELETE<br/>Next-Key Lock"]
  RR2 --> RR3["连间隙一起锁<br/>阻止幻读"]
  RC --> RC1["每条语句新快照"]
  RC --> RC2["Gap Lock 失效<br/>仅外键与重复键检查"]
  RC2 --> RC3["可能幻读<br/>等待与死锁减少"]
  RR3 --> Q{"同一事务内是否需要<br/>可重复读的一致性"}
  RC3 --> Q
  Q -->|"需要"| KEEP["保留 REPEATABLE READ"]
  Q -->|"不需要"| SWITCH["考虑 READ COMMITTED"]
```

## 4. 三类实战死锁

死锁是“多个事务互相等待对方持有的锁”的状态。InnoDB 检测到之后，会选择**插入、更新、删除行数最少的事务**作为牺牲者回滚。也就是说，应用随时可能收到 1213，重试不是选项而是前提。真正的问题在于，重试后还会在同一个地方再次失败的结构。

### 4.1 模式一：按相反顺序锁行

最常见的一种。转账时 A→B 与 B→A 同时进来，两个事务互相等锁。

```sql
-- 会话 A：账户 1 → 账户 2
START TRANSACTION;
UPDATE account SET balance = balance - 100 WHERE id = 1;
UPDATE account SET balance = balance + 100 WHERE id = 2;

-- 会话 B：账户 2 → 账户 1
START TRANSACTION;
UPDATE account SET balance = balance + 100 WHERE id = 2;
UPDATE account SET balance = balance - 100 WHERE id = 1;
```

解法是固定顺序。把两个账户 ID 排序，先锁小的那个，两个事务就在同一方向排队，不会死锁。

```java
// 始终先锁较小的 ID
long first = Math.min(fromId, toId);
long second = Math.max(fromId, toId);
accountRepository.lockById(first);   // SELECT ... FOR UPDATE
accountRepository.lockById(second);
```

只用一条 `WHERE id IN (1, 2)` 并不能保证顺序，因为加锁顺序跟着索引扫描顺序走。更可靠的做法是在应用里排序后锁两次，或者改成一条多行更新（`UPDATE ... SET balance = balance + CASE ... END WHERE id IN (...)`）。无论哪种，**“这张表永远按这个顺序加锁”的约定**必须落在文档和评审规则里，而不是只在某个人脑子里，否则一定会复发。

### 4.2 模式二：用 `FOR SHARE` 读完再 `UPDATE`

`FOR SHARE` 取的是 S 锁，多个事务可以同时持有同一行的 S 锁。麻烦在后面：当两者都想更新这一行时，都要把 S 锁升级为 X 锁，于是互相等待对方的 S 锁。

```sql
-- 会话 A 与 B 按同样顺序执行
START TRANSACTION;
SELECT balance FROM account WHERE id = 1 FOR SHARE;   -- 两者都拿到 S 锁
UPDATE account SET balance = balance - 100 WHERE id = 1;  -- 两者都尝试升级为 X
```

手册在计数器示例里也说了同样的话。

> Here, `FOR SHARE` is not a good solution because if two users read the counter at the same time, at least one of them ends up in deadlock when it attempts to update the counter.

解法是：读到的值一定会被更新，就从一开始用 `FOR UPDATE`。反过来，只读不写的路径用 `FOR SHARE` 没有问题。判断标准只有一个——**这个事务会不会写这一行**。

### 4.3 模式三：不存在行的 Gap Lock + `INSERT`

这类问题常出现在“没有就创建、有就更新”的代码里，比如发券。先用 `DELETE` 或 `SELECT ... FOR UPDATE` 确认存在性，不存在再 `INSERT`。

1. 会话 A：`DELETE FROM coupons WHERE user_id = 42;` —— 42 不存在，于是锁住那段间隙。
2. 会话 B：同样的 `DELETE` —— Gap Lock 可以共存，**两者都拿到**。
3. 会话 A：`INSERT INTO coupons (user_id, ...) VALUES (42, ...);` —— 因为 B 的 Gap Lock，Insert Intention 开始等待。
4. 会话 B：同样的 `INSERT` —— 因为 A 的 Gap Lock 等待。互相等待，形成死锁。

```mermaid
sequenceDiagram
  participant A as 会话 A
  participant T as coupons 间隙
  participant B as 会话 B
  A->>T: DELETE user_id 42（无此行，Gap Lock）
  B->>T: DELETE user_id 42（同一间隙，共存）
  A->>T: INSERT user_id 42（Insert Intention 等待）
  B->>T: INSERT user_id 42（Insert Intention 等待）
  Note over A,B: 互相等待对方的 Gap Lock，随即 1213
```

解法是去掉提前加锁。“没有就创建”的逻辑不要先查再删，直接用 `INSERT ... ON DUPLICATE KEY UPDATE`，或者用唯一约束加重试，这样只靠 Record Lock 就能完成，不会出现 Gap Lock。不过 `ON DUPLICATE KEY UPDATE` 本身也有坑（见 4.4 节）。

### 4.4 `INSERT ... ON DUPLICATE KEY UPDATE` 里的重复键 S 锁

`INSERT ... ON DUPLICATE KEY UPDATE` 遇到重复键时，会在该索引条目上加 S 锁。S 锁可以共存，所以多个会话带同一个键同时进来时，大家都持有 S 锁，又都想升级为 X 锁，于是死锁。

- T1 插入新行并持有 X 锁，等待提交。
- T2 和 T3 用同一个键执行 `INSERT ... ON DUPLICATE KEY UPDATE`，两者在重复键检查时都拿到 S 锁（兼容）。
- T2 尝试升级为 X，T3 也尝试。双方都在等对方的 S 锁 → 1213。

对策有三个：批处理里对键排序，保证单向插入；失败时用指数退避重试；以及在确实不需要的地方减少重复键检查。

### 4.5 重试的关键是“重跑什么”

1213（死锁）与 1205（锁等待超时）的回滚范围不同。1213 回滚整个事务，而 1205 在默认配置下**只回滚那条语句**。所以同样的重试循环，结果并不一样。

```java
@Retryable(
    retryFor = {DeadlockLoserDataAccessException.class},
    maxAttempts = 3,
    backoff = @Backoff(delay = 50, multiplier = 2.0, random = true))
@Transactional
public void cancelOrder(long orderId) {
    // 整个事务重新执行；内部不要调用外部 API
}
```

要让重试安全，需要两件事。其一，事务边界必须落在重试单元内部（`@Transactional` 在 `@Retryable` 内层）。其二，**重试不能制造重复的副作用**。支付、邮件这类外部调用如果放在事务里，每次重试都会再发一次，所以要配合[幂等键设计](/zh/posts/idempotency-key-design/)和 [Spring @Transactional 实战陷阱](/zh/posts/spring-transactional-pitfalls/)里讲过的边界规则。

## 5. 控制等待：`NOWAIT`、`SKIP LOCKED`、超时

如果无法避免加锁，至少可以让它不要等太久。

### 5.1 `NOWAIT`：不等待，直接失败

`SELECT ... FOR UPDATE NOWAIT` 在请求的行被锁住时立即返回 `ERROR 3572`，不排队。它适合仪表盘刷新、健康检查、缓存预热这类“宁可看到稍旧的数据，或者立刻失败”的路径。

```sql
SELECT * FROM orders WHERE id = 42 FOR UPDATE NOWAIT;
-- ERROR 3572 (HY000)：无法立即获取锁
```

失败的语句不获取任何锁，所以之前执行的语句仍然有效，事务也保持打开。应用把这个错误当作“别人先抢到了”的信号，转去做别的事即可。

### 5.2 `SKIP LOCKED`：跳过被锁住的行

任务队列更适合这一种。多个 worker 从同一张表取任务时，被锁住的行直接不出现在结果里，各自拿到不同的行。

```sql
START TRANSACTION;
SELECT id FROM jobs
 WHERE status = 'PENDING'
 ORDER BY id
 LIMIT 100
 FOR UPDATE SKIP LOCKED;
-- 处理这 100 条并提交
```

有三点要注意。第一，正如手册所写，`SKIP LOCKED` 返回的**不是一致的视图**，它只是“当前可处理行”的列表，不适合一般的业务事务逻辑。第二，`NOWAIT` 与 `SKIP LOCKED` 对基于语句的复制不安全。第三，队列模式的本质不是锁，而是**把事务保持得很短**：在抢占事务里调用外部 API 会长时间持锁，等待和超时立刻回来。这个结构在 [Transactional Outbox 模式](/zh/posts/transactional-outbox-pattern/)和[分布式锁实战设计](/zh/posts/distributed-lock-design/)里讲得更深。

### 5.3 超时：只回滚语句

`innodb_lock_wait_timeout` 默认 50 秒，超过就抛出 `ERROR 1205`。关键是回滚范围。

> A lock wait timeout causes `InnoDB` to roll back the current statement (the statement that was waiting for the lock and encountered the timeout). To have the entire transaction roll back, start the server with `--innodb-rollback-on-timeout` enabled.

在默认配置（`innodb_rollback_on_timeout=OFF`）下，捕获 1205 之后再 `COMMIT`，**前面成功的语句会照样写入**。“超时就是失败，肯定回滚了”这种假设，正是产生部分写入的地方。收到 1205 时，要么显式 `ROLLBACK` 从头再来，要么开启服务器选项让整个事务回滚。

50 秒对 API 响应来说太长了。以短事务为原则的服务，应该按会话调小。

```sql
SET SESSION innodb_lock_wait_timeout = 3;
```

这个变量只作用于 InnoDB 行锁。连接被长时间占用是另一个问题，需要配合[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)里的分层超时预算一起看。

### 5.4 死锁检测：谁被牺牲，什么时候关掉

死锁检测默认开启（`innodb_deadlock_detect=ON`），牺牲者是插入、更新、删除行数最少的事务。检测本身也有上限。

> If the `LATEST DETECTED DEADLOCK` section ... includes a message stating TOO DEEP OR LONG SEARCH IN THE LOCK TABLE WAITS-FOR GRAPH, WE WILL ROLL BACK FOLLOWING TRANSACTION, this indicates that the number of transactions on the wait-for list has reached a limit of 200. ... The same error may also occur if the locking thread must look at more than 1,000,000 locks owned by transactions on the wait-for list.

也就是说，每秒有成千上万条语句挤在同一批行上时，检测本身就成了成本。手册也提到，在高并发系统上关闭检测、依赖 `innodb_lock_wait_timeout` 回滚可能更高效。关掉检测后，死锁会变成“一直等到超时”，所以要把超时调短（1~3 秒），并把重试设计得更细。

排查时，先把所有死锁写进错误日志。

```sql
SET GLOBAL innodb_print_all_deadlocks = ON;  -- 默认 OFF
```

## 6. 排查：用 `performance_schema` 看谁在挡谁

`SHOW ENGINE INNODB STATUS` 的 `TRANSACTIONS` 段人读着舒服，但不适合程序采集。MySQL 8.0 之后，`performance_schema.data_locks` 与 `data_lock_waits` 把同样的信息做成了表。锁信息本来就是服务器持有的，所以既没有需要开启的 instrument，也没有控制表大小的变量。

### 6.1 怎么读 `LOCK_MODE`

`data_locks.LOCK_MODE` 的值就是把访问权限写出来。

| `LOCK_MODE` | 含义 | 常见位置 |
|---|---|---|
| `X,REC_NOT_GAP` | 只锁记录本身 | 唯一索引等值条件、主键锁 |
| `X` | 记录 + 前面的间隙（Next-Key） | 非唯一、范围条件 |
| `X,GAP` | 只锁间隙 | 范围端点、二级索引边界 |
| `X,INSERT_INTENTION` | 想往间隙里插入 | `INSERT` 等待 |
| `S`、`S,REC_NOT_GAP`、`S,GAP` | 上面对应的共享版本 | `FOR SHARE` |
| `IS`、`IX` | 表级意向锁 | 每个事务 |

`LOCK_DATA` 是被锁记录的键值：主键索引给出主键值，二级索引给出二级值与主键值，supremum 则显示字符串 `supremum pseudo-record`。页面被挤出缓冲池时也可能是 `NULL`。

### 6.2 一次看清谁在挡谁

`data_lock_waits` 把“请求的锁”和“挡住它的锁”配对，与 `data_locks` 连接后，等待链就完整可见了。

```sql
SELECT
  req.ENGINE_TRANSACTION_ID AS waiting_trx,
  req.INDEX_NAME,
  req.LOCK_MODE             AS waiting_mode,
  req.LOCK_DATA             AS waiting_data,
  blk.ENGINE_TRANSACTION_ID AS blocking_trx,
  blk.LOCK_MODE             AS blocking_mode,
  blk.LOCK_DATA             AS blocking_data,
  trx.TRX_STARTED,
  trx.TRX_ROWS_LOCKED,
  LEFT(trx.TRX_QUERY, 80)   AS blocking_query
FROM performance_schema.data_lock_waits w
JOIN performance_schema.data_locks req
  ON req.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
JOIN performance_schema.data_locks blk
  ON blk.ENGINE_LOCK_ID = w.BLOCKING_ENGINE_LOCK_ID
LEFT JOIN information_schema.INNODB_TRX trx
  ON trx.TRX_ID = blk.ENGINE_TRANSACTION_ID
ORDER BY trx.TRX_STARTED;
```

如果最老的 `TRX_STARTED` 浮到最上面，那就是元凶。`TRX_ROWS_LOCKED` 异常大时，怀疑 2.3 节的全表扫描。同样的内容也可以用 `sys.innodb_lock_waits` 视图更简短地查看，而 `sys.schema_table_lock_waits` 显示的是 DDL 正在等待的 MDL。

### 6.3 读 `LATEST DETECTED DEADLOCK`

`SHOW ENGINE INNODB STATUS` 的死锁段按顺序记录两个事务各自持有什么、等待什么。阅读顺序是固定的。

1. 在两个 `TRANSACTION` 块里找 `TRX HAS BEEN WAITING ... FOR THIS LOCK TO BE GRANTED`，它下面的 `lock_mode` 与 `index` 就是等待的锁。
2. 看各块的 SQL。如果两者以不同顺序操作同一张表、同一个索引，就是 4.1 节的情况。
3. 看 `WE ROLL BACK TRANSACTION (1)` 确认谁被牺牲。和重试日志对齐时间，就能看出同一秒里重试了几次。

## 结语

理解 InnoDB 的锁，不是背下锁的种类，而是**预测一条语句会扫描哪个索引，因此会锁住什么**。把全文压成三句话：

- 被锁的不是行，而是**索引记录以及它前面的间隙**。没有索引，整张表都会被锁。
- Gap Lock **只阻止插入，并且彼此共存**。所以“先锁住不存在的行、之后再插入”的代码会制造死锁。
- 死锁和超时是正常现象。先定好**重试单元和事务边界**，再去缩小加锁范围。

优先级可以这样安排：先打开 `innodb_print_all_deadlocks` 收集真实死锁，用 `data_lock_waits` 查看等待链，检查 `WHERE` 列的索引，仍然反复出现再动隔离级别和加锁顺序。如果等待时间很长，就考虑用 `NOWAIT`、`SKIP LOCKED` 和短超时做成不等待的设计。

### 检查清单

- [ ] `WHERE` 用到的列都有索引吗，`EXPLAIN` 的 `type` 不是 `ALL` 吗？
- [ ] 是唯一索引等值条件，还是范围、非唯一、复合索引的一部分？
- [ ] 事务锁多行时，顺序始终一致吗？
- [ ] “读完再更新”的路径上是否用了 `FOR SHARE`？
- [ ] 有没有先锁不存在的行、之后再插入的代码？
- [ ] 捕获 1205 之后还在 `COMMIT` 吗？
- [ ] 重试是否重跑整个事务，外部调用是否在事务之外？
- [ ] `innodb_print_all_deadlocks` 打开了吗？

相关阅读：[Spring @Transactional 实战陷阱](/zh/posts/spring-transactional-pitfalls/)、[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)、[幂等键设计](/zh/posts/idempotency-key-design/)、[Transactional Outbox 模式](/zh/posts/transactional-outbox-pattern/)、[分布式锁实战设计](/zh/posts/distributed-lock-design/)、[不停机 Schema 迁移](/zh/posts/zero-downtime-schema-migration/)，合起来可以补齐锁引发的故障的另一半。
