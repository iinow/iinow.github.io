---
layout: post
title: "Transaction Isolation Levels & MVCC — Lost Update, Write Skew, PostgreSQL SSI, and MySQL InnoDB"
summary: "PostgreSQL and MySQL InnoDB isolation in practice: Lost Update and Write Skew examples, PostgreSQL SSI, the 64-subxid trap, MySQL reads, and Spring 40001 retry."
image: /img/og/transaction-isolation-mvcc-design-en.png
image_alt: "Transaction Isolation Levels & MVCC — Lost Update, Write Skew, PostgreSQL SSI, and MySQL InnoDB"
category: Dev
lang: en
ref: transaction-isolation-mvcc-design
permalink: /en/posts/transaction-isolation-mvcc-design/
---

<dl class="facts">
  <div><dt>PG default</dt><dd class="long">RC</dd></div>
  <div><dt>MySQL default</dt><dd class="long">RR</dd></div>
  <div><dt>subxid cache</dt><dd class="long">64</dd></div>
  <div><dt>retry SQLSTATE</dt><dd class="long">40001</dd></div>
</dl>

"Raise the transaction isolation level and you're safe" is only half true. PostgreSQL's default `READ COMMITTED` and MySQL InnoDB's default `REPEATABLE READ` behave differently inside even when they share a name, and even `REPEATABLE READ` does not stop **write skew**, a serialization anomaly. Conversely, turning on `SERIALIZABLE` makes things safer only if your application catches `40001` (`serialization_failure`) and **retries the whole transaction**.

As of December 2026, three references set the facts. Isolation-level definitions and SSI behavior come from the **PostgreSQL 19 documentation, 13.2 Transaction Isolation** and **13.5 Serialization Failure Handling**. MVCC internals and subtransactions come from **67.3 Subtransactions**. InnoDB isolation levels and read behavior come from the **MySQL 8.4 Reference Manual 17.7.2**. Copying sentences from those docs without understanding them leads to migrations that surprise you. In MySQL `REPEATABLE READ`, a `SELECT COUNT(*)` can return zero and the very next `DELETE` removes several rows another transaction just committed. PostgreSQL `SERIALIZABLE` leaves hidden predicate locks (`SIReadLock`) without blocking, and repeating `SAVEPOINT` pushes more than 64 open `subxid`s per backend into `pg_subtrans` disk lookups.

This article covers six areas you should settle before going to production.

1. The four SQL standard levels versus what PostgreSQL and InnoDB actually implement
2. Dirty read, non-repeatable read, phantom read, lost update, write skew — and how to pick a defense
3. PostgreSQL MVCC internals (snapshots, hint bits, the 64-subxid trap) and SSI (`SIReadLock`)
4. MySQL InnoDB consistent reads vs current reads, gap locks, and SERIALIZABLE
5. Choosing an isolation level, plus Spring `@Transactional` and the `40001` retry pattern
6. Operational diagnosis, monitoring, incident responses, and a 12-item checklist

## 1. The SQL Standard vs What the Engines Do

### 1.1 Four levels in the standard, different implementations in each engine

The SQL standard defines four isolation levels by which anomalies they allow. PostgreSQL docs 13.2 lists four anomalies. A **dirty read** reads data written by another uncommitted transaction. A **nonrepeatable read** re-reads data and finds it changed by another transaction's commit. A **phantom read** re-runs a query with the same condition and finds the set of rows has changed. A **serialization anomaly** is when the result of a committed group of transactions is inconsistent with every possible order of running them one at a time.

PostgreSQL accepts all four standard levels on request but implements only **three** internally. `READ UNCOMMITTED` behaves like `READ COMMITTED`, because that is the only sensible mapping onto PostgreSQL's MVCC architecture. PostgreSQL's `REPEATABLE READ` also forbids **phantom reads**, not just dirty and nonrepeatable reads. The standard specifies only minimum guarantees, so stronger guarantees are allowed. Serialization anomalies remain possible at `REPEATABLE READ`.

MySQL InnoDB offers all four levels and defaults to **`REPEATABLE READ`**. At `READ COMMITTED`, each statement reads a fresh snapshot and gap locks are disabled; only row-based binary logging is supported for this level (with `binlog_format=MIXED`, the server switches to ROW automatically). `SERIALIZABLE` is like `REPEATABLE READ`, but when `autocommit` is disabled it implicitly converts every plain `SELECT` to `SELECT ... FOR SHARE`, locking reads as well.

| Isolation level | PostgreSQL behavior | MySQL InnoDB behavior |
|---|---|---|
| READ UNCOMMITTED | Behaves as RC (no dirty reads) | Dirty reads possible; otherwise like RC |
| READ COMMITTED | Default · new snapshot per statement | New snapshot per statement · gap locks off |
| REPEATABLE READ | Snapshot fixed · no phantoms · anomalies possible | Default · first-read snapshot · locking reads see latest |
| SERIALIZABLE | SSI · non-blocking · aborts with `40001` | Plain SELECT becomes `FOR SHARE` · blocking/deadlocks |

One shared caveat. PostgreSQL docs state that sequence values are immediately visible to other transactions and are not rolled back. Sequences mint identifiers; they are not rollback-safe counters. Use them only for collision-free IDs like the UUIDv7/TSID designs in [Distributed ID design](/en/posts/distributed-id-uuidv7-tsid-snowflake-design/), and handle business counters with regular rows and locks.

### 1.2 The core of MVCC: reads don't block, writes create new versions

Both engines use MVCC (multiversion concurrency control). Instead of updating a row in place, they create a new version and record **who made it and who deleted it, and when** — PostgreSQL stores transaction IDs in `xmin`/`xmax`, InnoDB stores `DB_TRX_ID` and undo logs. A `SELECT` picks the version visible to its snapshot, and another transaction updating the same row does not block the read. That advantage has two costs.

- **Cleaning up old versions**: PostgreSQL needs `VACUUM`. If the `xmin` horizon and dead-tuple cleanup discussed in [PostgreSQL VACUUM and autovacuum tuning](/en/posts/postgresql-vacuum-autovacuum-tuning/) fall behind, you get bloat and wraparound risk. InnoDB's undo log and purge threads do the same job.
- **The snapshot illusion**: "the transaction sees the same data throughout" is a promise about **reads**, and that snapshot does not guarantee serializability. Locks, atomic UPDATEs, constraints, and PostgreSQL's SSI fill the gap.

## 2. Core Anomalies and How to Reproduce Them

### 2.1 Five anomalies

When choosing an isolation level, five anomalies matter in practice. The first three are standard terms; the last two happen even under snapshot isolation (PostgreSQL `REPEATABLE READ`, MySQL InnoDB's default).

| Anomaly | What happens | Where it happens | Typical defense |
|---|---|---|---|
| Dirty read | Reads uncommitted values | `READ UNCOMMITTED` (InnoDB) | Never lower the level |
| Non-repeatable read | Re-reading the same row gives a different value | `READ COMMITTED` | Snapshot isolation, single statement |
| Phantom read | The result set for a condition changes | `READ COMMITTED` (InnoDB) | Snapshot, next-key lock, materialize |
| Lost update | One of two transactions' updates is overwritten | Read-modify-write application code | Atomic UPDATE, row lock, optimistic version |
| Write skew | Different rows updated, invariant broken together | Snapshot isolation in general | SERIALIZABLE, lock intersecting rows, constraint |

### 2.2 Non-repeatable read and phantom — how far a snapshot reaches

In PostgreSQL `READ COMMITTED`, a `SELECT` sees a snapshot of the database **as of the instant the query begins**. If another transaction commits between two `SELECT`s, the two results can differ. `REPEATABLE READ` instead uses the snapshot **as of the start of the first non-transaction-control statement** in the transaction. Successive `SELECT`s in the same transaction therefore see the same data.

MySQL InnoDB `REPEATABLE READ` has a slightly different anchor. A consistent nonlocking read uses the snapshot established by **the first such `SELECT`** in the transaction — not `BEGIN`, the first `SELECT`. `START TRANSACTION WITH CONSISTENT SNAPSHOT` pins the snapshot at start. In `READ COMMITTED`, every consistent read establishes its own fresh snapshot.

Phantom reads do not appear in InnoDB `REPEATABLE READ` for locking reads and DML, because range searches that do not use a unique-index equality condition take **next-key locks** (record lock plus gap lock) and block other sessions from inserting into the range. `READ COMMITTED` uses gap locking only for foreign-key and duplicate-key checks, so another session can insert into a gap during a range scan and create a phantom. The lock structures themselves are covered in [MySQL InnoDB locks and deadlocks](/en/posts/mysql-innodb-locks-and-deadlocks/).

### 2.3 Lost update — read, compute, overwrite

The most common accident is application code that reads a value, computes a new one, and writes it back as an absolute value.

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

The two engines react differently. In **PostgreSQL `REPEATABLE READ`**, if A commits first, B's `UPDATE` meets a new version the transaction never saw at its start, so PostgreSQL **aborts B** with `could not serialize access due to concurrent update` (`40001`). At the same `REPEATABLE READ`, **MySQL InnoDB** performs the `UPDATE` as a current read on the latest committed version, locks it, and overwrites the balance with 80,000 — B also succeeds. MySQL's snapshot isolation silently permits the lost update.

The defense is not to trust the isolation level but to make **the write itself atomic**.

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

When a business rule spans two rows — debits must equal credits in a double-entry ledger or a transfer — one atomic UPDATE is not enough. Design the transaction together with idempotency and consistency checks; [Double-entry ledger design](/en/posts/double-entry-ledger-payment-design/) and [API idempotency key design](/en/posts/idempotency-key-design/) continue that thread. On MySQL, `UPDATE ... WHERE balance >= :amount` locks the row as a current read, so the atomic UPDATE itself is safe.

### 2.4 Write skew — different rows updated, the invariant broken

Write skew happens when two transactions **read an overlapping set of rows, write different rows, and each only checks the row it wrote**, so both think everything is fine. It has the same shape as the classic example in PostgreSQL docs 13.2.3 (read a sum, insert into another category) and shows up often in on-call scheduling. The rule says "at least two doctors on call"; doctor A and doctor B simultaneously take themselves off call.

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
  participant A as Doctor A transaction
  participant B as Doctor B transaction
  participant DB as on_call table
  A->>DB: SELECT count(*) WHERE on_call = true
  DB-->>A: 2 doctors
  B->>DB: SELECT count(*) WHERE on_call = true
  DB-->>B: 2 doctors
  A->>DB: UPDATE on_call SET on_call = false WHERE id = A
  B->>DB: UPDATE on_call SET on_call = false WHERE id = B
  A->>DB: COMMIT succeeds
  B->>DB: COMMIT succeeds
  Note over A,B: zero doctors on call · invariant violated
```

The two transactions write different rows, so row locks do not collide, and the reads see snapshots that do not include each other's commits. PostgreSQL docs 13.2.2 warn about exactly this: the consistent view of `REPEATABLE READ` "will not necessarily always be consistent with some serial execution", and transactions trying to enforce business rules at this level "are not likely to work correctly without careful use of explicit locks".

There are four defenses.

1. **Lock the intersecting rows first**: `SELECT ... FROM on_call WHERE on_call = true FOR UPDATE`. Both transactions lock the same rows, so one waits; after the commit, the other sees the changed value. Under PostgreSQL RR it waits and then gets `40001`; under MySQL RR the lock is released and the latest row is re-read against the condition. If the condition is about **rows that do not exist** (for example, "no booking in this time slot"), you need gap locks or a parent row (a schedule or slot row) to lock.
2. **PostgreSQL `SERIALIZABLE` (SSI)**: tracks read/write dependencies without locking and aborts dangerous combinations with `40001`.
3. **Bake the invariant into the data**: `CHECK` constraints for sums, unique constraints for duplicates, per-item lock or counter rows.
4. **Serialization point (advisory lock or distributed lock)**: serialize work that touches the same invariant under the same key. The `pg_advisory_xact_lock` and Redis locks in [Distributed lock design](/en/posts/distributed-lock-design/) are useful across boundaries beyond the database, but an in-database invariant is cheaper with in-transaction locks.

### 2.5 Which defense to choose

```mermaid
flowchart TB
  Q0["Seeing a concurrency issue?"] --> Q1{"Read and update<br/>the same row?"}
  Q1 -->|"Yes"| A1["Atomic UPDATE<br/>row lock · optimistic version"]
  Q1 -->|"No"| Q2{"Invariant over rows:<br/>sum or count?"}
  Q2 -->|"Yes · write skew"| Q3{"Can you lock the<br/>intersecting rows?"}
  Q3 -->|"Yes"| A2["SELECT FOR UPDATE<br/>same lock order"]
  Q3 -->|"No"| A3["PostgreSQL SERIALIZABLE<br/>constraint · serialization point"]
  Q2 -->|"No · snapshot consistency"| A4["REPEATABLE READ<br/>read-only transaction"]
```

The rule of thumb is simple. A **same-row** update is cheapest with a lock or an atomic statement. An **invariant across rows** needs SSI, a constraint, or a serialization point. "Just raise the isolation level" leads to blocking and deadlocks on MySQL, and on PostgreSQL to forgotten `40001` retries.

## 3. PostgreSQL MVCC Internals and SSI

### 3.1 Snapshots and tuple headers — `xmin`, `xmax`, hint bits

Every row version in PostgreSQL carries `xmin` (the transaction ID that created it) and `xmax` (the transaction ID that deleted or updated it; 0 if none) in the heap tuple header. An `UPDATE` does not edit in place: it **creates a new tuple version** and writes its own xid into the old version's `xmax`. `DELETE` only writes `xmax`.

A snapshot consists of `xmin` (the oldest xid still running at that instant), `xmax` (the first xid not yet assigned), and `xip` (the list of running xids). A backend reads active transactions from shared-memory `ProcArray` to build a snapshot and bounds `xmax` by `latestCompletedXid + 1`. Whether a version is visible follows from comparing that snapshot with the tuple's `xmin`/`xmax`.

**Hint bits** connect this directly to performance. To learn whether the creating or deleting transaction committed, PostgreSQL would have to consult `pg_xact` (CLOG) on every read. It records the answer once in four bits of the tuple header: `HEAP_XMIN_COMMITTED`, `HEAP_XMIN_INVALID`, `HEAP_XMAX_COMMITTED`, and `HEAP_XMAX_INVALID`. Subsequent reads check only these bits. Setting a hint bit modifies the page, which causes WAL and dirty buffers. That is why even on a read-only replica the first read may need to set hint bits and cause `hot_standby` conflicts.

The other half of MVCC is cleanup. Only after no snapshot can see a version may `VACUUM` remove the dead tuple and clean indexes. A long transaction holds the `xmin` horizon and stalls cleanup, so `idle_in_transaction_session_timeout` and short transactions matter as much as the isolation level (see [PostgreSQL VACUUM and autovacuum tuning](/en/posts/postgresql-vacuum-autovacuum-tuning/)).

### 3.2 Subtransactions and the 64-subxid trap

PostgreSQL docs 67.3 describe subtransactions. They can be started explicitly with `SAVEPOINT`, and **PL/pgSQL `EXCEPTION` clauses**, PL/Python, and PL/Tcl also create subtransactions. A subtransaction assigned a real transaction ID is called a `subxid`; it gets one when it attempts a write, and its parent transactions up to the top-level transaction also get assigned xids. Parent-child xids are recorded in the `pg_subtrans` directory.

The key sentence is this: **"Up to 64 open subxids are cached in shared memory for each backend; after that point, the storage I/O overhead increases significantly due to additional lookups of subxid entries in `pg_subtrans`."** The more open subtransactions a transaction keeps, the higher the transaction management overhead.

In practice this trap appears in three places.

- **PL/pgSQL `BEGIN ... EXCEPTION ... END` inside a loop**: each iteration creates a subtransaction. Per-row exception handling in bulk loads or backfills can open thousands of subtransactions in one transaction. Process in sets or split the work into batches.
- **`SAVEPOINT` without `RELEASE SAVEPOINT`**: Spring `NESTED` propagation uses savepoints, and driver or ORM savepoints that are never released accumulate. Spring's default `@Transactional` propagation `REQUIRED` does not use savepoints; it joins the existing transaction. Propagation behavior is covered in [Spring @Transactional pitfalls](/en/posts/spring-transactional-pitfalls/).
- **Subxid consumption and snapshot cost**: subxids also consume xid space and inflate the in-progress list in snapshots. Do not let a single transaction run too long; handle errors outside the transaction by rolling back and retrying.

### 3.3 Serializable Snapshot Isolation (SSI)

PostgreSQL `SERIALIZABLE` has been **SSI (Serializable Snapshot Isolation)** since 9.1. Docs 13.2.3 explain that it "works exactly the same as Repeatable Read except that it also monitors for conditions which could make execution of a concurrent set of serializable transactions behave in a manner inconsistent with all possible serial (one at a time) executions." This monitoring "does not introduce any blocking beyond that present in repeatable read", but has a cost, and a detected condition raises `40001`.

SSI's tool is the **predicate lock**. PostgreSQL records locks based on data actually accessed, visible in `pg_locks` with `mode = 'SIReadLock'`. These locks do not block other transactions and cannot cause deadlocks. Instead they record read/write dependencies. If T1 reads some data and T2 later writes it, an edge `T1 --rw--> T2` appears. For a **dangerous structure** `T1 --rw--> T2 --rw--> T3` where T3 commits first, SSI decides there is no serial order and aborts the relevant transaction with `40001`.

```mermaid
flowchart TD
  T1["T1 · SELECT count = 2<br/>snapshot read"] --> R1["rw edge 1<br/>T2 updates row T1 read"]
  T2["T2 · SELECT count = 2<br/>snapshot read"] --> R2["rw edge 2<br/>T1 updates row T2 read"]
  R1 --> D["Two rw edges form a<br/>dangerous structure · pivot T1 or T2"]
  R2 --> D
  D --> E["If pivot commits first<br/>the other COMMIT gets 40001"]
```

#### 3.3.1 `SIReadLock` promotion and parameters

Predicate locks start as fine-grained as possible, but memory is finite, so they are **promoted** to coarser granularity: multiple tuple locks → page lock → whole-relation lock. The defaults are confirmed in PostgreSQL 19 docs 19.12 Lock Management.

| Parameter | Default | Meaning |
|---|---|---|
| `max_pred_locks_per_transaction` | 64 | Objects per process in the shared predicate lock table |
| `max_pred_locks_per_page` | 2 | Rows a page can hold predicate locks on before promotion to the page |
| `max_pred_locks_per_relation` | -2 | Negative means `max_pred_locks_per_transaction / 2` = 32, then promote to the relation |

Frequent promotion because the table is short of memory produces **false-positive `40001`s**. In particular, the docs state that **"a sequential scan will always necessitate a relation-level predicate lock"**. A small `SELECT` that runs as a full scan puts a predicate lock on the whole table, and almost any concurrent write looks like a serialization conflict. On tables under SSI, induce index scans as in [PostgreSQL index design](/en/posts/postgresql-index-design/), and raise `max_pred_locks_per_transaction`, `max_pred_locks_per_relation`, or `max_pred_locks_per_page` when needed. Lowering `random_page_cost` to favor index scans is also recommended by the docs.

Viewing predicate locks in `pg_locks` is straightforward.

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

#### 3.3.2 SSI details and the 23505 exception

- **Read-only transactions**: the docs recommend declaring transactions `READ ONLY` whenever possible. Read-only transactions can often establish at startup that they cannot conflict, taking no predicate locks or releasing them before commit. `SERIALIZABLE READ ONLY DEFERRABLE` is the only case where a Serializable transaction **blocks**: it waits until it can get a guaranteed-safe snapshot.
- **SIRead locks outlive the commit**: the docs note that "SIRead locks often need to be kept past transaction commit, until overlapping read write transactions complete". Long transactions therefore hold down the predicate lock table.
- **Unique constraint violation (`23505`) exception**: the docs state that "it is possible to see unique constraint violations caused by conflicts with overlapping Serializable transactions even after explicitly checking that the key isn't present before attempting to insert it." This is effectively a serialization failure, but the server cannot see the read/write link and reports `23505` instead of `40001`. Also, SSI does not mean `SELECT ... FOR UPDATE` and explicit locks are never needed; the docs recommend removing locks that are no longer needed, not changing application logic that requires `FOR UPDATE`.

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

## 4. MySQL InnoDB Isolation Levels and Read Traps

### 4.1 Consistent read vs current read

MySQL 8.4 docs 17.7.2.3 make the point: in InnoDB `READ COMMITTED` and `REPEATABLE READ`, a plain `SELECT` is a **consistent nonlocking read**, while `UPDATE`, `DELETE`, and locking reads (`SELECT ... FOR UPDATE`, `SELECT ... FOR SHARE`) are **current reads** that see the latest committed state. Within one transaction, a plain `SELECT` and an `UPDATE` see different points in time.

The docs say "It is not recommended to mix locking statements (`UPDATE`, `INSERT`, `DELETE`, or `SELECT ... FOR ...`) with non-locking `SELECT` statements in a single `REPEATABLE READ` transaction." The canonical reproduction:

```sql
-- REPEATABLE READ (InnoDB default)
SELECT COUNT(c1) FROM t1 WHERE c1 = 'xyz';  -- 0 rows: not in the snapshot
DELETE FROM t1 WHERE c1 = 'xyz';            -- deletes rows another transaction just committed!
```

The plain `SELECT` sees the first-read snapshot and returns 0, but the `DELETE` reads the latest committed versions and deletes matching rows. The deleted or updated results become visible to that transaction immediately. This trap shows up in code that checks existence with a `SELECT` and then `DELETE`s or `UPDATE`s: "a different set of rows than the one I checked changed".

### 4.2 Locking reads and gap locks — `REPEATABLE READ` vs `READ COMMITTED`

In InnoDB `REPEATABLE READ`, locking reads, `UPDATE`, and `DELETE` lock differently depending on the search condition.

- **Unique index + unique equality condition**: locks only the index record found, not the gap before it.
- **Other conditions (range, non-unique index, no index)**: locks the scanned index range with gap locks or next-key locks, blocking insertions by other sessions. This is how `REPEATABLE READ` prevents phantoms for locking reads.
- **No index at all**: locks every record of the full scan.

`READ COMMITTED` uses a fresh snapshot per statement and **disables gap locks**, using them only for foreign-key and duplicate-key checks. Phantoms can therefore appear, but lock contention and deadlocks drop. The documented differences are summarized below.

| Aspect | REPEATABLE READ (default) | READ COMMITTED |
|---|---|---|
| Consistent read snapshot | Fixed at first consistent read | Fresh snapshot per statement |
| Gap locks | Used for range and non-unique scans | Off except FK and duplicate-key checks |
| Phantom | Prevented for locking reads | Possible |
| Rows not matching `WHERE` | Locks retained on scanned rows | Released right after `WHERE` evaluation |
| `UPDATE` on an already locked row | Waits | Semi-consistent read, then lock if needed |
| Binary log | STATEMENT allowed | ROW required (`MIXED` auto-switches to ROW) |

A `semi-consistent read` is how a `READ COMMITTED` `UPDATE` handles a row that is already locked: instead of waiting, it reads the latest committed version first to evaluate the `WHERE` clause, then locks the row and re-reads it if it matches. It reduces lock waits, but only applies to rows that are already locked.

### 4.3 InnoDB `SERIALIZABLE` is not SSI

MySQL docs 17.7.2.1 describe `SERIALIZABLE` as "like `REPEATABLE READ`, but InnoDB implicitly converts all plain `SELECT` statements to `SELECT ... FOR SHARE` if `autocommit` is disabled." With `autocommit` enabled, the `SELECT` is its own transaction, known to be read-only, and can be serialized as a consistent read without blocking.

This is the **decisive difference** from PostgreSQL SSI. InnoDB locks even reads with shared locks and serializes by blocking; PostgreSQL lets reads proceed and tracks dependencies to abort with `40001`.

- **Implementation**: PostgreSQL uses SSI (snapshots plus predicate lock tracking); InnoDB turns plain `SELECT` into `FOR SHARE`.
- **Read blocking**: none on PostgreSQL (except `READ ONLY DEFERRABLE`); InnoDB takes S locks on the rows read.
- **Failure shape**: PostgreSQL gives `40001` serialization_failure; InnoDB gives lock wait timeout `1205` or deadlock `1213`.
- **Retry design**: `40001` and `40P01` retries are mandatory on PostgreSQL; InnoDB centers on timeout/deadlock retries and lock ordering. Read-heavy workloads suffer from lock contention on InnoDB.

MySQL presents `SERIALIZABLE` as a special level for XA transactions or diagnosing concurrency and deadlock problems. For a typical service needing write-skew protection on MySQL, **locking intersecting rows with a consistent `SELECT ... FOR UPDATE` order** or **constraints and counter rows** is more practical than `SERIALIZABLE`.

### 4.4 Preventing write skew with locking reads

To stop the on-call example under MySQL InnoDB `REPEATABLE READ`, turn the `SELECT` into a locking read.

```sql
START TRANSACTION;
SELECT count(*) FROM on_call WHERE on_call = true FOR UPDATE;  -- S locks on both rows
UPDATE on_call SET on_call = false WHERE id = 'A';
COMMIT;
```

Both transactions try to take locks on the same two rows, so one waits. When the first commits and changes its row, the second reads the latest committed version after the lock is released, sees `count = 1`, and can abort on its own. Note that `SELECT ... FOR UPDATE` includes gap locks, so range conditions and index design can create deadlocks. Unify lock acquisition order, and consider `ON DUPLICATE KEY UPDATE` or `FOR UPDATE SKIP LOCKED` (for work queues). See `performance_schema.data_locks` and `data_lock_waits` analysis in [MySQL InnoDB locks and deadlocks](/en/posts/mysql-innodb-locks-and-deadlocks/).

## 5. Choosing Isolation Levels, Spring @Transactional, and 40001 Retry

### 5.1 Choosing by workload pattern

Set isolation at the global default, and make **per-invariant exceptions**. Most OLTP is fine with `READ COMMITTED` or `REPEATABLE READ`; protect only the specific transactions with write contention using locks, SSI, or constraints.

| Workload pattern | Recommended approach | Cost · caveat |
|---|---|---|
| Single-row balance or stock decrement | Atomic UPDATE or `FOR UPDATE` | Lock waits · check for 0 affected rows |
| Read-validate-write on the same row | Optimistic version (`WHERE version = :v`) | Retry or 409 on conflict |
| Multi-row sum/count invariant (write skew) | PG: `SERIALIZABLE` + retry / MySQL: lock intersecting rows, constraints | `40001` retries, deadlocks |
| Consistent long list read at one point | PG: `REPEATABLE READ` / MySQL: `REPEATABLE READ` first read | Long snapshot delays VACUUM and purge |
| Heavy analytics and reports | Read replica + `READ ONLY` transaction | Replication lag |
| Transaction across services | Local transaction + outbox/saga | Eventual consistency |

One rule is independent of the isolation level: **keep transactions short**. On PostgreSQL set `idle_in_transaction_session_timeout`, `statement_timeout`, and `lock_timeout`; on MySQL size `innodb_lock_wait_timeout` and `wait_timeout` to your transaction lengths. An external HTTP call inside a transaction stretches lock waits no matter how high the isolation level is. Apply the tiered timeout budgets from [Timeout and connection pool design](/en/posts/timeout-and-connection-pool-design/) as well.

### 5.2 How Spring `@Transactional` applies isolation

Spring's `@Transactional(isolation = ...)` defaults to `Isolation.DEFAULT`. Nothing is set on the JDBC connection, so it follows **the database default** — meaning the same code can behave differently on PostgreSQL (`READ COMMITTED`) and MySQL (`REPEATABLE READ`).

- **Applies only when a new transaction starts**: with `REQUIRED` (the default), a method joining an existing transaction inherits that transaction's isolation. To change isolation, start a new transaction with `REQUIRES_NEW`.
- **Side effects of `REQUIRES_NEW`**: it holds two connections from the pool, and the inner transaction commits even if the outer one rolls back. Watch connection pool exhaustion and consistency.
- **Proxy boundaries**: self-invocation within the same class or `private` methods bypass the proxy, so isolation and propagation are ignored. Details are in [Spring @Transactional pitfalls](/en/posts/spring-transactional-pitfalls/).
- **Mixing MySQL and PostgreSQL**: tests on H2 or another database hide the behavioral differences. The PostgreSQL `40001` behavior does not reproduce in a MySQL test.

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

### 5.3 The `40001` retry pattern — boundary, exception translation, backoff

PostgreSQL docs 13.5 sets the rules for handling serialization failures clearly.

- Both `REPEATABLE READ` and `SERIALIZABLE` can raise serialization errors, and the SQLSTATE is always **`40001`**. Retrying deadlocks, **`40P01`**, is also advisable.
- **Retry the complete transaction from the start**, including all logic that decides which SQL to issue and which values to use. That is why PostgreSQL provides no automatic retry facility.
- Unique-key failures `23505` and exclusion constraint failures `23P01` can be serialization failures in disguise, but may also be persistent errors, so do not retry blindly; judge in context.
- Under heavy contention a transaction may need several attempts before it completes.

#### 5.3.1 What exception type surfaces

Starting with Spring Framework 6.2 (the basis of Spring Boot 4), `JpaTransactionManager` + `HibernateJpaDialect` translate Hibernate commit/rollback exceptions to `DataAccessException` subclasses wherever possible. Previously, a JPA commit rejected for serialization surfaced as `JpaSystemException: Unable to commit against JDBC Connection` or `TransactionSystemException` and was not caught as `CannotAcquireLockException` (spring-framework #31274). Since 6.0.3, SQL state `40001` is classified as `CannotAcquireLockException` (shared base `PessimisticLockingFailureException`), and `CannotSerializeTransactionException` is deprecated because of inconsistent JDBC semantics.

Still, defensively check **both the exception type and the SQLSTATE of the root cause**. For plain JDBC inspect the `SQLException` SQLSTATE; for JPA the root `SQLException`; on MySQL also check error codes 1213 (deadlock) and 1205 (lock wait timeout).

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

#### 5.3.2 Put the retry boundary outside `@Transactional`

The most common mistake is a retry loop **inside** the `@Transactional` method. The same transaction is already aborted by `40001`, so retrying inside it cannot succeed. The retry boundary must sit **outside** the transaction, which means not stacking `@Transactional` and `@Retryable` (or Resilience4j `Retry`) on the same method but separating them into different beans. Why the aspect order matters (retry outside transaction) is in [Circuit breaker and retry design](/en/posts/circuit-breaker-and-retry-design/).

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

Spring Retry's `RetryTemplate.builder().exponentialBackoff(initial, multiplier, max, randomized)` or Resilience4j `RetryConfig`'s `enableRandomizedWait()` and `randomizedWaitFactor` (0–1) add the same jitter. **Full jitter** picks the wait randomly from `[0, min(cap, base × 2^attempt))`, reducing the **thundering herd** where many instances retry at the same instant and collide on the same row again.

#### 5.3.3 Conditions for a retry-safe workload

Retrying re-executes the entire transaction, so the work must be **safe to re-run**.

- **No external side effects inside the transaction**: email, payment APIs, and HTTP calls can duplicate on every retry, and a call made by a failing transaction cannot be rolled back. Publish side effects after commit through an outbox ([Transactional Outbox pattern](/en/posts/transactional-outbox-pattern/)) or as a separate step.
- **The re-run must produce the same result**: IDs made from randomness or the current time create different rows per retry. Block duplicates with idempotency keys or business unique keys ([API idempotency key design](/en/posts/idempotency-key-design/)). Compensations across services go through [Saga pattern design](/en/posts/saga-pattern-distributed-transaction-design/).
- **No long I/O while holding the snapshot**: holding locks through retry intervals invites collisions. Asking another service over HTTP based on a `SELECT` is costly to retry. Offload heavy reads with [read replicas and PgBouncer routing](/en/posts/database-read-write-split-pgbouncer-design/).
- **Cap retries**: after exhausting attempts return 503 (or a business 409) and record a metric. Pair with a [circuit breaker](/en/posts/circuit-breaker-and-retry-design/) so retries do not pile on more requests.

```mermaid
sequenceDiagram
  participant C as Caller
  participant R as Retry wrapper
  participant T as Transaction boundary
  participant S as Service logic
  participant DB as PostgreSQL
  C->>R: transfer(command)
  loop Up to 4 attempts · Full Jitter wait
    R->>T: Start a new transaction
    T->>S: Run business logic
    S->>DB: SELECT · UPDATE
    DB-->>S: result
    S->>T: return
    T->>DB: COMMIT
    alt Success
      DB-->>T: OK
      T-->>R: return
    else 40001 or 40P01
      DB-->>T: ERROR serialization_failure
      T-->>R: CannotAcquireLockException
      R->>R: back off · jitter · new transaction
    end
  end
  R-->>C: success or final failure
```

## 6. Operations, Diagnosis, Monitoring, and Checklist

### 6.1 What to watch

Isolation problems usually start as "the data is sometimes wrong" and are hard to reproduce without instrumentation. Keep observation points from the beginning.

- **Long-running transactions**: `pg_stat_activity.xact_start` and `backend_xmin` on PostgreSQL; `information_schema.innodb_trx.trx_started` on InnoDB. Long transactions pin both the PostgreSQL `xmin` horizon and InnoDB purge.
- **Lock waits and deadlocks**: `pg_locks` rows with `granted=false` and `SIReadLock`, plus `log_lock_waits`, on PostgreSQL; `performance_schema.data_lock_waits` and `SHOW ENGINE INNODB STATUS` (`LATEST DETECTED DEADLOCK`) on InnoDB.
- **Serialization failure rate**: count SQLSTATE `40001` and `40P01` in application logs and metrics; on InnoDB count deadlocks `1213` and timeouts `1205`.
- **Predicate lock and undo memory**: on PostgreSQL watch the `SIReadLock` count in `pg_locks` and the `max_pred_locks_*` × `max_connections` budget; on InnoDB watch undo log and purge lag and `trx_rows_locked`.
- **Subtransaction and savepoint buildup**: on PostgreSQL check for unreleased `SAVEPOINT`s and count PL/pgSQL exception blocks; on InnoDB check savepoint usage (not recommended).
- **Transaction length limits**: set `idle_in_transaction_session_timeout`, `statement_timeout`, and `lock_timeout` on PostgreSQL; `innodb_lock_wait_timeout` (default 50 seconds) on InnoDB.

The database does not raise a metric for `40001` automatically, so **instrument retries, success rate, and final failures in the application** (for example with Micrometer). When retries spike, check query plans first to see whether promotion or full-scan predicate locks are the cause.

### 6.2 Incident response table

| Symptom | Check first | Response |
|---|---|---|
| `40001` spikes | Full scans in plans, `max_pred_locks_*`, concurrent write range | Induce index scans, raise parameters, narrow the conflict range |
| Deadlocks `40P01`/`1213` | Lock acquisition order, gap lock range, missing index | Unify lock order, add indexes, shrink transactions |
| Intermittent `23505` | Unique constraints, key generation logic | Distinguish serialization failure from persistent conflict before retrying |
| Slow queries, growing bloat | `xmin` horizon, long transactions, `idle in transaction` | Set `idle_in_transaction_session_timeout`, check VACUUM |
| MySQL deletes rows the SELECT did not show | Plain `SELECT` followed by DML, isolation level | Merge into `FOR UPDATE` or one statement, consider RC |
| Retries keep failing | Whether the retry boundary is inside the transaction | Move the retry wrapper outside the transaction |
| Thread pool exhausted by lock waits | Connection pool, `lock_timeout`, external calls in transaction | Timeout budget, outbox and async separation |

### 6.3 Checklist: 12 items

- [ ] The team knows the default difference between PostgreSQL (`READ COMMITTED`) and MySQL (`REPEATABLE READ`) and can explain what leaving `@Transactional` at `DEFAULT` means.
- [ ] No lost-update read-compute-overwrite pattern remains; each is defended by an atomic UPDATE, a row lock, or an optimistic version.
- [ ] Multi-row invariants (sums, counts, on-call, booking) were reviewed for write skew and assigned a defense: locks, SSI, constraints, or a serialization point.
- [ ] PostgreSQL `SERIALIZABLE` paths retry `40001` and `40P01`, and retries start a new transaction outside the transaction boundary.
- [ ] A retry cap and exponential backoff with full jitter exist, and final failures map to a defined response code and metric.
- [ ] Retryable exceptions are recognized by both type (`CannotAcquireLockException`, `PessimisticLockingFailureException`) and the root `SQLException` SQLSTATE (`40001`, `40P01`, MySQL `1213`/`1205`).
- [ ] No external HTTP calls, email, or payments happen inside a transaction; if any do, they are moved to an outbox/saga or protected by an idempotency key.
- [ ] No MySQL `REPEATABLE READ` code trusts a plain `SELECT` and then `UPDATE`/`DELETE`s; such code uses `FOR UPDATE` or a single statement.
- [ ] The team understands MySQL `SERIALIZABLE` vs PostgreSQL SSI (blocking vs `40001`) and considers intersecting-row locks and constraints first on MySQL.
- [ ] PostgreSQL SSI tables are driven toward index scans, and `40001` growth from promotion under `max_pred_locks_per_transaction` (64), `per_relation` (-2), and `per_page` (2) is monitored.
- [ ] Open subxids stay under 64 — no unreleased `SAVEPOINT`s, no per-row PL/pgSQL exception loops, no `NESTED` buildup — with `RELEASE SAVEPOINT` and short transactions.
- [ ] `idle_in_transaction_session_timeout`, `statement_timeout`, `lock_timeout` (MySQL `innodb_lock_wait_timeout`), lock waits, `40001`, and deadlock metrics are monitored.

### 6.4 Related reading

- InnoDB locks, gap locks, deadlock analysis: [MySQL InnoDB locks and deadlocks](/en/posts/mysql-innodb-locks-and-deadlocks/)
- The `xmin` horizon that holds snapshots and cleanup: [PostgreSQL VACUUM and autovacuum tuning](/en/posts/postgresql-vacuum-autovacuum-tuning/)
- Index design that cuts full-scan predicate locks under SSI: [PostgreSQL index design](/en/posts/postgresql-index-design/)
- Debit/credit invariants in transfers: [Double-entry ledger design](/en/posts/double-entry-ledger-payment-design/)
- Propagation, proxies, and rollback traps: [Spring @Transactional pitfalls](/en/posts/spring-transactional-pitfalls/)
- Locks, advisory locks, distributed locks: [Distributed lock design](/en/posts/distributed-lock-design/)
- Re-run safety: [API idempotency key design](/en/posts/idempotency-key-design/) · [Transactional Outbox pattern](/en/posts/transactional-outbox-pattern/) · [Saga pattern design](/en/posts/saga-pattern-distributed-transaction-design/)
- Timeouts, pools, read splitting: [Timeout and connection pool design](/en/posts/timeout-and-connection-pool-design/) · [Read replicas and PgBouncer routing](/en/posts/database-read-write-split-pgbouncer-design/)
- Retry jitter and circuit breakers: [Circuit breaker and retry design](/en/posts/circuit-breaker-and-retry-design/)
- Event sourcing tied to isolation levels: [Event sourcing and CQRS design](/en/posts/event-sourcing-cqrs-production-design/)

An isolation level is a contract about which inconsistencies you allow; MVCC is the machinery that implements it. Keep same-row updates atomic, protect multi-row invariants with locks, SSI, or constraints, and when you choose `SERIALIZABLE`, design the outer boundary that retries `40001` — then concurrency bugs become predictable failures.
