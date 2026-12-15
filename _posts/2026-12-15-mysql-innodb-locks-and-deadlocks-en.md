---
layout: post
title: "MySQL InnoDB Locks and Deadlocks in Practice — Gap Locks, Next-Key Locks, Isolation Levels, and performance_schema"
summary: "Lock waits and deadlocks come from indexes and isolation level, not SQL meaning. MySQL 8.4: gap and next-key ranges, READ COMMITTED, performance_schema."
image: /img/og/mysql-innodb-locks-and-deadlocks-en.png
image_alt: "MySQL InnoDB Locks and Deadlocks in Practice — Gap Locks, Next-Key Locks, Isolation Levels, and performance_schema"
category: Dev
lang: en
ref: mysql-innodb-locks-and-deadlocks
permalink: /en/posts/mysql-innodb-locks-and-deadlocks/
---

<dl class="facts">
  <div><dt>Default level</dt><dd class="long">REPEATABLE READ</dd></div>
  <div><dt>Lock wait</dt><dd>50<small>s</small></dd></div>
  <div><dt>Deadlock detect</dt><dd>ON</dd></div>
  <div><dt>Queue claim</dt><dd class="long">SKIP LOCKED</dd></div>
</dl>

## “Stock was left, but orders stopped”

At 2 a.m., eight cancellation workers touched the same orders table, and the log filled with `Deadlock found when trying to get lock; try restarting transaction` (1213) a few times a second. Retries were already in place, three of them, and the transactions died again in the same second. Two workers were taking **the same two rows in opposite order**, so more retries just meant meeting at the same dead end again.

Another day it was not a deadlock but a wait. An admin bulk-cancel API waited 50 seconds and returned 504 with `Lock wait timeout exceeded` (1205), while the connection pool drained behind it. The cause was a missing index on `WHERE order_no = ?`: the `UPDATE` that wanted to cancel one row scanned the whole table and locked every row and every gap on the way.

In neither case was the SQL wrong. **The scope of an InnoDB lock is decided not by what the statement means, but by which index it scanned, in what shape, and at which isolation level.** This post breaks the decision down into six parts, against MySQL 8.4.

1. **Intention, record, gap, next-key, and insert-intention locks each lock something different.** Without that distinction, deadlock logs are unreadable.
2. **The same `UPDATE` locks one row on some days and the whole table on others.** The index and the shape of the predicate decide the range.
3. **`REPEATABLE READ` and `READ COMMITTED` diverge on gap locks and snapshots.** Changing the level changes how waits and deadlocks look.
4. **Production deadlocks repeat in three shapes.** Opposite order, S-lock upgrade, and gap lock plus insert intention.
5. **Waits can be made non-blocking** (`NOWAIT`, `SKIP LOCKED`), **and a timeout rolls back only the statement.**
6. **`performance_schema.data_locks` and `data_lock_waits` show who is blocking whom.**

## 1. The lock hierarchy — what locks what

InnoDB has more than one kind of lock. Around a single row, there are separate objects for the table-level marker (intention lock), the record itself, the gap before the record, and the intention to insert. Reading the `LOCK WAIT` section of `SHOW ENGINE INNODB STATUS`, or `LOCK_MODE` in `data_locks`, starts with telling these four apart.

### 1.1 An intention lock is a marker that says “a row will be locked”

InnoDB uses multiple granularity locking so that row locks and table locks can coexist. Before locking a row, it takes an intention lock on the table.

- `SELECT ... FOR SHARE` takes `IS` on the table and `S` on the row.
- `SELECT ... FOR UPDATE` takes `IX` on the table and `X` on the row.

| Held \ Requested | `X` | `IX` | `S` | `IS` |
|---|---|---|---|---|
| `X` | Conflict | Conflict | Conflict | Conflict |
| `IX` | Conflict | Compatible | Conflict | Compatible |
| `S` | Conflict | Conflict | Compatible | Compatible |
| `IS` | Conflict | Compatible | Compatible | Compatible |

The point is that `IX` is compatible with `IX`, `IS` with `IS`, and `IX` with `IS`. That is why different transactions can lock different rows of the same table freely. The manual puts it this way.

> Intention locks do not block anything except full table requests (for example, `LOCK TABLES ... WRITE`). The main purpose of intention locks is to show that someone is locking a row, or going to lock a row in the table.

Where this bites in practice is a batch job that uses `LOCK TABLES ... WRITE`, or tools such as `mysqldump` and `pt-online-schema-change` that take table locks: if an open transaction holds `IX`, that request waits.

One common confusion is worth clearing up here: **a DDL wait is not an InnoDB lock but a metadata lock (MDL).** What `ALTER TABLE` waits on is governed by `lock_wait_timeout` (default 31536000 seconds, effectively forever), a different variable from `innodb_lock_wait_timeout`. [Zero-downtime schema migration](/en/posts/zero-downtime-schema-migration/) covers that boundary in more detail.

### 1.2 A record lock is on an index record, not on a row

Despite the name, a record lock sits on an **index record**, not on a “row”. The manual is explicit: “Record locks always lock index records, even if a table is defined with no indexes.” If a table has no index at all, InnoDB creates a hidden clustered index (`GEN_CLUST_INDEX`, a 6-byte row id) and locks through that.

Two practical conclusions follow.

- **Without a primary key, “the same row” cannot be identified.** Two rows with identical values have different hidden row ids and are different records, and locks sit on them. Replication or cleanup jobs that assume “same value, same lock” get it wrong.
- **An `UPDATE` that changes a secondary index column touches two places.** It inserts a new entry and delete-marks the old one, and the locks cover both the index the `WHERE` used and the clustered index (section 2.4).

### 1.3 A gap lock blocks only inserts

A gap lock sits between index records, before the first record, and after the last. For example, `SELECT c1 FROM t WHERE c1 BETWEEN 10 AND 20 FOR UPDATE;` stops other transactions from inserting 15 into that range.

> Gap locks in `InnoDB` are “purely inhibitive”, which means that their only purpose is to prevent other transactions from inserting to the gap. Gap locks can co-exist. A gap lock taken by one transaction does not prevent another transaction from taking a gap lock on the same gap. There is no difference between shared and exclusive gap locks. They do not conflict with each other, and they perform the same function.

That paragraph explains half of all deadlocks. **Two transactions can hold gap locks on the same gap at the same time.** Both of them are just “no inserts here” markers, so the `S`/`X` distinction means nothing. And the moment both try to insert into that gap, each runs into the other's marker (section 4.3).

### 1.4 A next-key lock is a record lock plus the gap before it

A next-key lock combines a record lock on an index record with a gap lock on the gap **before** that record. With 10, 11, 13, and 20 in an index, the intervals are:

```none
(-∞, 10]
(10, 11]
(11, 13]
(13, 20]
(20, +∞)
```

The last interval locks the supremum pseudo-record, an imaginary record larger than any real value. Since supremum is not a real record, the effect is to lock only the gap after the largest value. Under the default `REPEATABLE READ`, InnoDB uses next-key locks for searches and index scans, which is what prevents phantom rows.

### 1.5 Insert intention locks — the intent to insert

An insert intention lock is a kind of gap lock that an `INSERT` takes before the row goes in. Its purpose is to keep transactions inserting into the same gap from waiting on each other **when they are not inserting at the same position**. With 4 and 7 in an index, one transaction inserting 5 and another inserting 6 each take an insert intention lock, and neither blocks the other.

Conversely, if the gap already holds a gap lock (or a next-key lock), the insert intention lock waits. It is queueing up to insert against a “no inserts” marker. That asymmetry is the other half of the deadlock in section 4.3.

```mermaid
flowchart TB
  IDX["index records 10 · 11 · 13 · 20"] --> NK["Next-Key Lock<br/>record + preceding gap"]
  NK --> I1["(-∞, 10]"]
  NK --> I2["(10, 11]"]
  NK --> I3["(11, 13]"]
  NK --> I4["(13, 20]"]
  NK --> I5["(20, +∞)<br/>supremum"]
  IDX --> II["Insert Intention Lock<br/>gap only, just before insert"]
  II --> J1["insert 5 between 4 and 7"]
  II --> J2["insert 6 in the same gap<br/>does not block it"]
  GAP["gap lock on the same gap"] --> J3["then insert intention waits"]
  J1 --> J3
```

## 2. Same SQL, different locks — the index sets the range

It is natural to read `SELECT ... FOR UPDATE` and `UPDATE` as “lock the rows that match the condition”. What InnoDB actually locks is **every index record it scanned**. So the same statement may lock one row on one table and the whole table on another, depending on the index.

### 2.1 Unique index, equality condition — a single record lock

A statement that finds one unique row through a unique index locks that record and not the gap before it.

```sql
-- id is the primary key (unique), so only a record lock.
-- Inserts into the preceding gap do not matter.
SELECT * FROM child WHERE id = 100 FOR UPDATE;
```

There are two exceptions to watch. First, **using only some columns of a multiple-column unique index brings gap locks back.** The manual says “This does not include the case that the search condition includes only some columns of a multiple-column unique index; in that case, gap locking does occur.” A multi-tenant table with `UNIQUE (tenant_id, order_no)` and a query on `WHERE order_no = ?` alone is the classic case.

Second, **if the value does not exist, a gap lock is taken.** There is no record to lock, so InnoDB locks where the value would go.

```sql
-- If user_id = 42 does not exist, this locks the gap where 42 would go.
-- A later INSERT of 42 waits.
DELETE FROM coupons WHERE user_id = 42;
```

### 2.2 Non-unique index or range condition — next-key locks

A non-unique index or a range condition locks the whole scanned range with next-key locks.

```sql
SELECT * FROM orders
 WHERE created_at BETWEEN '2026-12-01' AND '2026-12-07'
 FOR UPDATE;
```

Until that transaction ends, an `INSERT` of a new order with `created_at = '2026-12-03 10:00'` waits. It does not matter whether any such value exists; the whole span of gaps is locked.

### 2.3 With no index, the table is locked

If the column in `WHERE` has no index, InnoDB scans the clustered index from end to end and locks every record and gap it meets, finishing with supremum.

```sql
-- Without an index on order_no, cancelling one order locks the table
UPDATE orders SET status = 'CANCELED' WHERE order_no = 'A-100';
```

`performance_schema.data_locks` then shows a row like this.

```none
INDEX_NAME: PRIMARY
LOCK_TYPE:  RECORD
LOCK_MODE:  X
LOCK_STATUS: GRANTED
LOCK_DATA:  supremum pseudo-record
```

A bare `X` in `LOCK_MODE` (no comma) is a next-key lock. And `LOCK_DATA: supremum pseudo-record` means “everything from the last value to infinity is locked” — a frequent result of open-ended ranges and full scans.

Small tables need extra care. **Even with an index, the optimizer may choose a full scan, and then everything is locked**, because on a table with a handful of rows a scan is cheaper than an index lookup. When you check lock scope, look at `type` in `EXPLAIN` first.

Nested subqueries are another trap: a locking read in an outer statement does not lock rows of a table in a nested subquery.

```sql
-- t2 is not locked
SELECT * FROM t1 WHERE c1 = (SELECT c1 FROM t2) FOR UPDATE;
-- to lock it, add the clause inside too
SELECT * FROM t1 WHERE c1 = (SELECT c1 FROM t2 FOR UPDATE) FOR UPDATE;
```

### 2.4 Locking through a secondary index locks the PK record too

When an `UPDATE` uses a secondary index, the lock lands on **both** the secondary index entry and the clustered index record. The more rows share a value, the wider the lock. A real `data_locks` output looks like this.

```none
INDEX_NAME: CountryCode   LOCK_MODE: X            LOCK_DATA: 'LUX', 2452
INDEX_NAME: PRIMARY       LOCK_MODE: X,REC_NOT_GAP LOCK_DATA: 2452
INDEX_NAME: CountryCode   LOCK_MODE: X,GAP         LOCK_DATA: 'LVA', 2434
```

Reading the three rows:

- First: a next-key lock on the `'LUX'` entry of the `CountryCode` secondary index, including the gap before it.
- Second: a record-only lock (`REC_NOT_GAP`) on the clustered index record that entry points to (PK 2452).
- Third: a gap lock on the gap before the next value, `'LVA'`. If many rows share the same secondary value, this span grows accordingly.

This is where “I locked narrowly through the secondary index” turns out to be false: because of the PK record lock, another transaction cannot touch that one row.

## 3. `REPEATABLE READ` vs `READ COMMITTED`

MySQL's default isolation level is `REPEATABLE READ`, and in practice the difference between the two levels matters less for read consistency than for **whether gap locks are used**.

### 3.1 The default, `REPEATABLE READ` — snapshots and locking reads see different worlds

Under `REPEATABLE READ`, a non-locking `SELECT` keeps reading the snapshot created at the transaction's first read. Meanwhile `FOR UPDATE`, `FOR SHARE`, `UPDATE`, and `DELETE` see and lock the **latest** state. Mixing the two in one transaction leads to wrong decisions.

```sql
START TRANSACTION;
SELECT balance FROM account WHERE id = 1;                 -- snapshot: 100
UPDATE account SET balance = balance - 100 WHERE id = 1;  -- computed on latest
COMMIT;
```

You read 100 from the snapshot and decide a withdrawal is fine, but if another transaction already withdrew, the `UPDATE` works from the latest value (0) and either matches nothing or goes negative. This is why the manual does not recommend the combination.

> It is not recommended to mix locking statements (`UPDATE`, `INSERT`, `DELETE`, or `SELECT ... FOR ...`) with non-locking `SELECT` statements in a single `REPEATABLE READ` transaction, because typically in such cases you want `SERIALIZABLE`.

As a working rule: **in a transaction that makes decisions under locks, read with `FOR UPDATE` from the start, and do not re-decide the same data with a plain `SELECT` later in the same transaction.**

### 3.2 `READ COMMITTED` — gap locks off, non-matching locks released at once

Under `READ COMMITTED`, every consistent read takes a fresh snapshot. The locking side changes more sharply.

- Locking reads, `UPDATE`, and `DELETE` **do not use gap locks.** Gap locking remains only for foreign-key constraint checking and duplicate-key checking.
- `UPDATE` and `DELETE` **release** record locks on rows that do not match the `WHERE` clause as soon as the condition is evaluated.
- When an `UPDATE` hits a row that is already locked, InnoDB does a semi-consistent read: it returns the latest committed version so MySQL can decide whether the row matches.
- Binary logging is row-based only (ROW is the 8.4 default).

One example shows the difference. Take an unindexed table `t` holding `(1,2),(2,3),(3,2),(4,3),(5,2)`, and session A runs `UPDATE t SET b = 5 WHERE b = 3`.

```none
# REPEATABLE READ: rows that do not match are held until commit
x-lock(1,2); retain
x-lock(2,3); update(2,3) to (2,5); retain
x-lock(3,2); retain
x-lock(4,3); update(4,3) to (4,5); retain
x-lock(5,2); retain

# READ COMMITTED: rows that do not match are released immediately
x-lock(1,2); unlock(1,2)
x-lock(2,3); update(2,3) to (2,5); retain
x-lock(3,2); unlock(3,2)
x-lock(4,3); update(4,3) to (4,5); retain
x-lock(5,2); unlock(5,2)
```

Under `REPEATABLE READ`, a second session's `UPDATE` blocks on the very first row; under `READ COMMITTED` it proceeds using semi-consistent reads of the latest values.

### 3.3 Side by side

| | `REPEATABLE READ` | `READ COMMITTED` |
|---|---|---|
| Plain `SELECT` | Snapshot from the first read | New snapshot per statement |
| Locking read, `UPDATE` | Next-key locks (including gaps) | Record locks (gaps only for FK and duplicate keys) |
| Phantom rows | Prevented | Possible |
| Locks on non-matching rows | Held until commit | Released after `WHERE` evaluation |
| Deadlock probability | Relatively high | Lower, but not zero |
| Binary log formats | ROW, MIXED | ROW only |
| `supremum` in `LOCK_DATA` | Common | Rare |

`READ COMMITTED` is not a cure-all. Phantom rows are possible, so logic that inserts a different row depending on how many rows a query returned is unsafe at this level. And deadlocks shrink rather than disappear. The manual is precise about that.

> This greatly reduces the probability of deadlocks, but they can still happen.

### 3.4 How to choose

- **Queues, work claiming, bulk batch `UPDATE`s, and services with many short transactions** usually benefit from `READ COMMITTED`, which cuts waits and deadlocks.
- **When consistency between several reads inside one transaction is a business rule**, keep `REPEATABLE READ` and read consistently with locking reads instead.
- **For Group Replication in multi-primary mode**, the manual recommends `READ COMMITTED`.

> For a group in multi-primary mode, unless you rely on `REPEATABLE READ` semantics in your applications, we recommend using the `READ COMMITTED` isolation level with Group Replication. `InnoDB` does not use gap locks in `READ COMMITTED`, which aligns the local conflict detection within `InnoDB` with the distributed conflict detection performed by Group Replication.

The same document gives the reason: Group Replication's certification process cannot see gap lock information, so a conflict prevented locally by a gap lock under `REPEATABLE READ` is not detected at the group level.

```mermaid
flowchart TB
  S["choose isolation level"] --> RR["REPEATABLE READ<br/>default"]
  S --> RC["READ COMMITTED"]
  RR --> RR1["snapshot at first read<br/>plain SELECT takes no locks"]
  RR --> RR2["locking read, UPDATE, DELETE<br/>Next-Key Lock"]
  RR2 --> RR3["gaps locked<br/>phantoms prevented"]
  RC --> RC1["new snapshot per statement"]
  RC --> RC2["gap locks off<br/>FK and duplicate key only"]
  RC2 --> RC3["phantoms possible<br/>fewer waits and deadlocks"]
  RR3 --> Q{"repeatable reads needed<br/>inside one transaction"}
  RC3 --> Q
  Q -->|"yes"| KEEP["keep REPEATABLE READ"]
  Q -->|"no"| SWITCH["consider READ COMMITTED"]
```

## 4. Three production deadlock patterns

A deadlock is a state where transactions each wait for a lock another holds. When InnoDB detects one, it picks the transaction that **inserted, updated, or deleted the fewest rows** as the victim and rolls it back. So an application can receive 1213 at any time, and retrying is a premise, not an option. The real problem is a structure where the retry dies at the same place again.

### 4.1 Pattern 1 — locking rows in opposite order

The most common shape. When A→B and B→A transfers arrive at the same time, each transaction waits for the other's lock.

```sql
-- Session A: account 1 → account 2
START TRANSACTION;
UPDATE account SET balance = balance - 100 WHERE id = 1;
UPDATE account SET balance = balance + 100 WHERE id = 2;

-- Session B: account 2 → account 1
START TRANSACTION;
UPDATE account SET balance = balance + 100 WHERE id = 2;
UPDATE account SET balance = balance - 100 WHERE id = 1;
```

The fix is to fix the order. Sort the two account ids and lock the smaller one first, and both transactions queue in the same direction, so no deadlock forms.

```java
// always lock the smaller id first
long first = Math.min(fromId, toId);
long second = Math.max(fromId, toId);
accountRepository.lockById(first);   // SELECT ... FOR UPDATE
accountRepository.lockById(second);
```

Combining them into one statement such as `WHERE id IN (1, 2)` does not guarantee order on its own — lock order follows index scan order. Sort and lock twice in the application, or rewrite it as a single multi-row update (`UPDATE ... SET balance = balance + CASE ... END WHERE id IN (...)`). Either way, the **“this table is always locked in this order” rule** has to live in documentation and review, not just in one developer's head, or it comes back.

### 4.2 Pattern 2 — read with `FOR SHARE`, then `UPDATE`

`FOR SHARE` takes an S lock, so several transactions can hold it on the same row at once. The trouble comes next: when both try to update that row, each must upgrade its S lock to X, and each waits on the other's S lock.

```sql
-- sessions A and B run the same sequence
START TRANSACTION;
SELECT balance FROM account WHERE id = 1 FOR SHARE;   -- both take the S lock
UPDATE account SET balance = balance - 100 WHERE id = 1;  -- both try to upgrade
```

The manual says the same thing about a counter example.

> Here, `FOR SHARE` is not a good solution because if two users read the counter at the same time, at least one of them ends up in deadlock when it attempts to update the counter.

The fix: if the value you read will definitely be updated, use `FOR UPDATE` from the start. If the path only reads and never updates, `FOR SHARE` is fine. The test is a single question — **will this transaction write that row?**

### 4.3 Pattern 3 — gap lock on a missing row plus `INSERT`

This shows up in “create if absent, otherwise update” code such as coupon issuance. The code checks existence with `DELETE` or `SELECT ... FOR UPDATE`, then inserts if absent.

1. Session A: `DELETE FROM coupons WHERE user_id = 42;` — 42 is absent, so a gap lock on that gap.
2. Session B: the same `DELETE` — gap locks coexist, so **both acquire it**.
3. Session A: `INSERT INTO coupons (user_id, ...) VALUES (42, ...);` — waits on B's gap lock with an insert intention lock.
4. Session B: the same `INSERT` — waits on A's gap lock. Each waits on the other: deadlock.

```mermaid
sequenceDiagram
  participant A as Session A
  participant T as coupons gap
  participant B as Session B
  A->>T: DELETE user_id 42 (no row, gap lock)
  B->>T: DELETE user_id 42 (same gap, coexists)
  A->>T: INSERT user_id 42 (insert intention waits)
  B->>T: INSERT user_id 42 (insert intention waits)
  Note over A,B: each waits on the other gap lock, then 1213
```

The fix is to remove the pre-lock. “Create if absent” logic should skip the read-and-delete step and use `INSERT ... ON DUPLICATE KEY UPDATE` or a unique constraint with retry, which finishes with a record lock and no gap lock. That statement has its own trap, though (section 4.4).

### 4.4 The duplicate-key S lock inside `INSERT ... ON DUPLICATE KEY UPDATE`

`INSERT ... ON DUPLICATE KEY UPDATE` takes an S lock on the index entry when it hits a duplicate key. S locks coexist, so when several sessions arrive with the same key at once, each holds an S lock and each tries to upgrade to X — and they deadlock.

- T1 inserts a new row and holds an X lock while waiting to commit.
- T2 and T3 run `INSERT ... ON DUPLICATE KEY UPDATE` with the same key. Both take an S lock during duplicate-key checking (compatible).
- T2 tries to upgrade to X, then T3 does. Each waits on the other's S lock → 1213.

Three responses: sort the keys in batch processing so inserts go one way, retry with exponential backoff, and reduce duplicate-key checking where it is not actually needed.

### 4.5 What a retry re-runs matters

1213 (deadlock) and 1205 (lock wait timeout) roll back different scopes. 1213 rolls back the whole transaction; 1205, by default, rolls back **only that statement**. The same retry loop therefore produces different results.

```java
@Retryable(
    retryFor = {DeadlockLoserDataAccessException.class},
    maxAttempts = 3,
    backoff = @Backoff(delay = 50, multiplier = 2.0, random = true))
@Transactional
public void cancelOrder(long orderId) {
    // the whole transaction runs again; no external calls inside
}
```

Two things make a retry safe. First, the transaction boundary must sit inside the retry unit (`@Transactional` inside `@Retryable`). Second, **the retry must not duplicate side effects.** External calls such as payments or email inside the transaction can fire again on each attempt, so apply the boundary rules from [idempotency key design](/en/posts/idempotency-key-design/) and [Spring @Transactional pitfalls](/en/posts/spring-transactional-pitfalls/).

## 5. Controlling waits — `NOWAIT`, `SKIP LOCKED`, timeouts

If locks cannot be avoided, at least the wait can be bounded.

### 5.1 `NOWAIT` — fail instead of waiting

`SELECT ... FOR UPDATE NOWAIT` returns `ERROR 3572` immediately if a requested row is locked. That fits dashboard refreshes, health checks, and cache warmers, where showing slightly stale data or failing fast is better than hanging.

```sql
SELECT * FROM orders WHERE id = 42 FOR UPDATE NOWAIT;
-- ERROR 3572 (HY000): could not be acquired immediately
```

The failed statement acquires no locks, so earlier statements stand and the transaction stays open. The application should treat the error as “someone else got there first” and move on.

### 5.2 `SKIP LOCKED` — step over locked rows

For work queues, this is the right tool. When several workers pull jobs from the same table, locked rows drop out of the result set, so each worker takes different rows.

```sql
START TRANSACTION;
SELECT id FROM jobs
 WHERE status = 'PENDING'
 ORDER BY id
 LIMIT 100
 FOR UPDATE SKIP LOCKED;
-- process these 100 rows and commit
```

Three cautions. First, as the manual states, `SKIP LOCKED` **returns an inconsistent view** — it is a list of currently claimable rows, not a general-purpose read, and it is not suitable for ordinary transactional work. Second, `NOWAIT` and `SKIP LOCKED` are unsafe for statement-based replication. Third, the essence of the queue pattern is not the lock but **keeping the transaction short**: an external API call inside the claiming transaction holds locks longer, and waits and timeouts come right back. [Transactional Outbox](/en/posts/transactional-outbox-pattern/) and [distributed lock design](/en/posts/distributed-lock-design/) go deeper into that structure.

### 5.3 Timeouts — only the statement rolls back

`innodb_lock_wait_timeout` defaults to 50 seconds, after which `ERROR 1205` is raised. What matters is the rollback scope.

> A lock wait timeout causes `InnoDB` to roll back the current statement (the statement that was waiting for the lock and encountered the timeout). To have the entire transaction roll back, start the server with `--innodb-rollback-on-timeout` enabled.

Under the default (`innodb_rollback_on_timeout=OFF`), catching 1205 and then issuing `COMMIT` **persists the earlier successful statements**. Code that assumes “a timeout means failure, so it rolled back” is exactly how partial writes happen. On 1205, either `ROLLBACK` explicitly and start over, or enable the server option so the whole transaction rolls back.

Fifty seconds is far too long for an API response. Services built on short transactions should lower it per session.

```sql
SET SESSION innodb_lock_wait_timeout = 3;
```

The variable applies to InnoDB row locks only. Holding connections too long is a separate problem, covered by the layered timeout budget in [timeout and connection pool design](/en/posts/timeout-and-connection-pool-design/).

### 5.4 Deadlock detection — who dies, and when to turn it off

Deadlock detection is on by default (`innodb_deadlock_detect=ON`), and the victim is the transaction with the fewest inserted, updated, or deleted rows. Detection has limits too.

> If the `LATEST DETECTED DEADLOCK` section ... includes a message stating TOO DEEP OR LONG SEARCH IN THE LOCK TABLE WAITS-FOR GRAPH, WE WILL ROLL BACK FOLLOWING TRANSACTION, this indicates that the number of transactions on the wait-for list has reached a limit of 200. ... The same error may also occur if the locking thread must look at more than 1,000,000 locks owned by transactions on the wait-for list.

So on a system where thousands of statements pile onto the same rows every second, detection itself is a cost. The manual notes that on high-concurrency systems it can be more efficient to disable detection and rely on `innodb_lock_wait_timeout`. With detection off, a deadlock becomes “waiting until the timeout”, so keep the timeout short (1–3 seconds) and design retries accordingly.

To find causes, log every deadlock to the error log.

```sql
SET GLOBAL innodb_print_all_deadlocks = ON;  -- default OFF
```

## 6. Diagnosis — `performance_schema` shows who blocks whom

The `TRANSACTIONS` section of `SHOW ENGINE INNODB STATUS` reads well for humans but is poor for programmatic collection. Since MySQL 8.0, `performance_schema.data_locks` and `data_lock_waits` expose the same information as tables. Lock information is already held by the server, so there is no instrument to enable and no variable sizing the collection.

### 6.1 Reading `LOCK_MODE`

The value of `data_locks.LOCK_MODE` spells out the access right.

| `LOCK_MODE` | Meaning | Where it shows up |
|---|---|---|
| `X,REC_NOT_GAP` | X on the record only | Unique index equality, PK locks |
| `X` | Record plus preceding gap (next-key) | Non-unique and range conditions |
| `X,GAP` | X on the gap only | Range edges, secondary index boundaries |
| `X,INSERT_INTENTION` | Intent to insert into a gap | An `INSERT` waiting |
| `S`, `S,REC_NOT_GAP`, `S,GAP` | Shared versions of the above | `FOR SHARE` |
| `IS`, `IX` | Table-level intention locks | Every transaction |

`LOCK_DATA` is the key value of the locked record: the PK value for the primary index, secondary value plus PK for a secondary index, and the literal string `supremum pseudo-record` for supremum. It can be `NULL` when the page has been evicted from the buffer pool.

### 6.2 Seeing who blocks whom in one query

`data_lock_waits` pairs a requested lock with the lock blocking it. Joining it to `data_locks` exposes the wait chain.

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

If the oldest `TRX_STARTED` floats to the top, that is the culprit. An abnormally large `TRX_ROWS_LOCKED` points at the full scan in section 2.3. The same content is available more briefly through the `sys.innodb_lock_waits` view, and `sys.schema_table_lock_waits` shows the MDL that a DDL is waiting on.

### 6.3 Reading `LATEST DETECTED DEADLOCK`

The deadlock section of `SHOW ENGINE INNODB STATUS` records, in order, what each transaction held and what it waited for. There is a fixed reading order.

1. In the two `TRANSACTION` blocks, find `TRX HAS BEEN WAITING ... FOR THIS LOCK TO BE GRANTED`. The `lock_mode` and `index` below it are the lock being waited on.
2. Look at the SQL in each block. If both touch the same table and index in different orders, it is section 4.1.
3. Check `WE ROLL BACK TRANSACTION (1)` for the victim. Matching it against retry logs shows how many times the same second retried.

## Wrapping up

Understanding InnoDB locks is not memorizing lock types; it is **predicting which index a statement scans and therefore what it locks**. Three sentences summarize this post.

- What gets locked is not a row but **an index record and the gap before it**. With no index, the whole table is locked.
- Gap locks **block inserts only and coexist with each other**. That is why “lock a missing row first, insert later” code deadlocks.
- Deadlocks and timeouts are normal. Decide the **retry unit and transaction boundary** first, then narrow the lock range.

A sensible order of work: turn on `innodb_print_all_deadlocks` and collect real deadlocks, inspect the wait chain with `data_lock_waits`, check indexes on the `WHERE` columns, and only then adjust isolation level and lock order. If waits are long, consider designs that do not wait — `NOWAIT`, `SKIP LOCKED`, and short timeouts.

### Checklist

- [ ] Does every column in `WHERE` have an index, and is `type` in `EXPLAIN` not `ALL`?
- [ ] Is it a unique-index equality, or a range, non-unique, or partial multi-column condition?
- [ ] When a transaction locks several rows, is the order always the same?
- [ ] Are you using `FOR SHARE` on any read-then-update path?
- [ ] Is there code that locks a missing row and inserts later?
- [ ] Are you issuing `COMMIT` after catching 1205?
- [ ] Does the retry re-run the whole transaction, and are external calls outside it?
- [ ] Is `innodb_print_all_deadlocks` on?

Related reading: [Spring @Transactional pitfalls](/en/posts/spring-transactional-pitfalls/), [timeout and connection pool design](/en/posts/timeout-and-connection-pool-design/), [idempotency key design](/en/posts/idempotency-key-design/), [Transactional Outbox](/en/posts/transactional-outbox-pattern/), [distributed lock design](/en/posts/distributed-lock-design/), and [zero-downtime schema migration](/en/posts/zero-downtime-schema-migration/) cover the other half of lock-induced incidents.
