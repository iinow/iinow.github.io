---
layout: post
title: "Zero-Downtime Schema Migrations — From ALTER TABLE Lock Traps to Expand-Contract, PG 18 & MySQL 8.4"
summary: "Short ALTER TABLE, big outage: lock queues, PG 18 NOT NULL NOT VALID, MySQL 8.4's 64-change INSTANT limit, Flyway's CONCURRENTLY trap, Expand-Contract in SQL."
image: /img/og/zero-downtime-schema-migration-en.png
image_alt: "Zero-Downtime Schema Migrations — From ALTER TABLE Lock Traps to Expand-Contract, PG 18 & MySQL 8.4"
category: Dev
lang: en
ref: zero-downtime-schema-migration
permalink: /en/posts/zero-downtime-schema-migration/
---

<dl class="facts">
  <div><dt>PG lock timeout</dt><dd>2<small>seconds</small></dd></div>
  <div><dt>MySQL 8.4 INSTANT</dt><dd>64<small>changes</small></dd></div>
  <div><dt>PG 18 NOT NULL</dt><dd>NOT VALID</dd></div>
  <div><dt>Expand-Contract</dt><dd>4<small>steps</small></dd></div>
</dl>

## "One column, three minutes of 500s"

The deploy added a single column to the orders table. The migration file held one line.

```sql
ALTER TABLE orders ADD COLUMN channel varchar(32);
```

On an empty table that is milliseconds. In production, the statement spent 48 seconds waiting for a lock, and for those 48 seconds every new request queued behind it. p99 in the APM spiked to 48 seconds, the connection pool drained, health checks timed out, and pods restarted. The DDL itself succeeded in two seconds. What caused the outage was not the DDL but **the queue the DDL was standing in**.

This post covers how that queue forms, which DDL is safe on PostgreSQL and MySQL 8.4 and which quietly rewrites your table, and how to separate code deploys from schema changes. The timeout budget itself is covered in [Timeouts and connection pools in practice](/en/posts/timeout-and-connection-pool-design/); here we stay on locks and DDL.

## 1. Why a short ALTER TABLE stops the whole service

### 1.1 PostgreSQL — ACCESS EXCLUSIVE makes everyone queue behind it

PostgreSQL table locks conflict differently per mode. Most forms of `ALTER TABLE` request **`ACCESS EXCLUSIVE`**, which conflicts with every mode, including `ACCESS SHARE`. A plain `SELECT` takes `ACCESS SHARE`.

So far that only means "if a SELECT runs for five seconds, the ALTER waits five seconds". The damage comes next. PostgreSQL does not skip a waiting lock request and serve later ones first (to avoid starvation). The moment `ALTER TABLE` starts waiting for its lock, **every `SELECT`, `INSERT`, and `UPDATE` that arrives afterwards queues behind the `ALTER TABLE`.**

```mermaid
sequenceDiagram
    participant L as Long SELECT
    participant A as ALTER TABLE
    participant Q as Everything after
    L->>L: 48-second analytics query holds ACCESS SHARE
    A->>A: requests ACCESS EXCLUSIVE, joins the queue
    Q->>Q: SELECT and INSERT both wait behind A
    Note over L: COMMIT, lock released
    A->>A: acquires lock, DDL runs for 2 seconds
    Note over Q: only now does traffic resume
```

So the real downtime is not "DDL 2 seconds" but "48 seconds waiting plus 2 seconds of DDL", and every request that arrives meanwhile waits the same. With a pool of 30 connections, request 31 waits for a connection and times out. One lock wait becomes connection exhaustion.

Three things hold a lock for too long.

- **Long queries.** Reporting aggregates, batch reads, full scans on unindexed predicates. They hold `ACCESS SHARE` until the statement ends.
- **`idle in transaction`.** A `BEGIN`, one `SELECT`, and then the application goes off to do something else. The lock is held until the transaction ends, but the session shows as `Sleep` and nobody notices.
- **Transactions the pool never got back.** An external API call inside `@Transactional`, or a missing rollback on an exception path.

A `SELECT` in autocommit mode releases its lock when the statement ends, so short queries are not the problem. **Transaction boundaries** are.

### 1.2 MySQL — MDL works the same way, with a one-year timeout

InnoDB metadata locks follow the same principle. A `SELECT` or `UPDATE` inside a transaction takes a shared MDL on the table and **holds it until commit**. `ALTER TABLE` needs an exclusive MDL. While it waits, later requests pile up behind the exclusive request — and MySQL gives a waiting exclusive request priority, so even a plain `SELECT` stops there.

MySQL adds a trap of its own. `lock_wait_timeout` defaults to **31,536,000 seconds — one year.** Effectively infinite. If the blocking transaction has been open for 30 minutes, `ALTER TABLE` waits 30 minutes, and for those 30 minutes every request touching that table stops. `SHOW PROCESSLIST` looks like this.

```
| Id  | Command | Time | State                          | Info                     |
| 488 | Sleep   |   31 |                                | NULL                     |  <- the culprit
| 489 | Query   |   29 | Waiting for table metadata lock | ALTER TABLE demo.orders … |
| 490 | Query   |   27 | Waiting for table metadata lock | SELECT … FROM demo.orders |
```

Session 488, sitting in `Sleep`, is the one. It opened a transaction and did nothing else.

### 1.3 The fix is a timeout plus a retry

More important than making the DDL faster is **giving up quickly when the lock is not available and retrying later**. Waiting for a lock does no work while blocking everything behind it.

PostgreSQL uses two timeouts together.

```sql
SET LOCAL lock_timeout = '2s';        -- how long to wait for the lock
SET LOCAL statement_timeout = '30s';  -- how long the statement may run (scan, rewrite)
ALTER TABLE orders ADD COLUMN channel varchar(32);
```

They do different jobs. Without `lock_timeout` you wait forever; without `statement_timeout`, a long rewrite proceeds once you hold the lock. For a DDL that must rewrite, `statement_timeout` is the dangerous one — take the lock briefly and judge the runtime separately.

On failure, retry. A `lock_timeout` expiry arrives as SQLSTATE `55P03` (`lock_not_available`).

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
      PERFORM pg_sleep(2 * i + random());   -- jitter so retries do not sync up
      RAISE NOTICE 'attempt % failed, retrying', i;
    END;
  END LOOP;
  RAISE EXCEPTION 'could not acquire lock after % attempts: %', attempts, stmt;
END $$;
```

`set_config(..., true)` is the equivalent of `SET LOCAL` and is the reliable form inside an exception block. The jitter matters because several instances retrying the same DDL at the same instant will fail together.

MySQL needs a single session variable.

```sql
SET SESSION lock_wait_timeout = 2;
ALTER TABLE orders ADD COLUMN channel VARCHAR(32), ALGORITHM=INSTANT;
```

MySQL has no DDL execution timeout equivalent to `statement_timeout` (`max_execution_time` applies to `SELECT` only). For changes whose runtime worries you, use something like `pt-kill` or a client-side timeout.

Finally, remove the cause. On PostgreSQL the server can clean up idle transactions.

```sql
ALTER ROLE app SET idle_in_transaction_session_timeout = '30s';
```

To find the session already holding a lock:

```sql
SELECT pid, state, wait_event_type, wait_event,
       now() - xact_start AS xact_age, left(query, 60) AS query
FROM pg_stat_activity
WHERE backend_type = 'client backend'
ORDER BY xact_start NULLS LAST
LIMIT 10;
```

On MySQL, read `sys.schema_table_lock_waits` (who blocks whom) and `information_schema.innodb_trx` (long-open transactions).

## 2. PostgreSQL patterns that hold up in production

### 2.1 Adding a column — the default decides

Since PostgreSQL 11, `ADD COLUMN` with a **non-volatile** default does not rewrite the table. The default is evaluated once at statement time and stored in the catalog (`pg_attribute.attmissingval`), then supplied when existing rows are read.

```sql
-- No rewrite: constants, and stable functions such as now()
ALTER TABLE orders ADD COLUMN channel varchar(32) NOT NULL DEFAULT 'web';
ALTER TABLE orders ADD COLUMN imported_at timestamptz NOT NULL DEFAULT now();
```

Note that `NOT NULL` can go in the same statement. The default is not NULL and every existing row reads it, so there is nothing to scan or rewrite.

A **volatile** default, on the other hand, rewrites the whole table.

```sql
-- Full table and index rewrite, holding ACCESS EXCLUSIVE throughout
ALTER TABLE orders ADD COLUMN public_id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE orders ADD COLUMN touched_at timestamptz NOT NULL DEFAULT clock_timestamp();
```

That is the case where every row needs a different value. A rewrite costs three things.

- `ACCESS EXCLUSIVE` for its entire duration. Reads are blocked too.
- Up to twice the disk space.
- **Rewriting forms of `ALTER TABLE` are not MVCC-safe.** A transaction whose snapshot predates the rewrite sees the table as empty. Run a rewrite while a long transaction is open and that transaction suddenly reads zero rows.

If values must differ per row, split it into three steps: ① add the column nullable, ② backfill in batches, ③ run the `NOT NULL` procedure in 2.2.

Even the fast path takes `ACCESS EXCLUSIVE` **briefly**. Ignore that and you join the queue from 1.1, where a millisecond DDL shows up as minutes of downtime. Always set `lock_timeout`.

### 2.2 NOT NULL — different before and after PG 18

Adding `NOT NULL` to an existing column used to be dangerous. `ALTER COLUMN ... SET NOT NULL` must prove that no row contains NULL, the proof is a full scan, and the scan holds `ACCESS EXCLUSIVE` throughout.

**On PG 12 through 17**, the workaround is to put a `CHECK` constraint in as a witness.

```sql
SET lock_timeout = '2s';
ALTER TABLE orders ADD CONSTRAINT orders_channel_nn CHECK (channel IS NOT NULL) NOT VALID;
-- No scan. New NULLs are already rejected from this moment.

-- Backfill (see the batching approach in 2.1)
UPDATE orders SET channel = 'web' WHERE channel IS NULL;

ALTER TABLE orders VALIDATE CONSTRAINT orders_channel_nn;   -- scans under SHARE UPDATE EXCLUSIVE

SET lock_timeout = '2s';
ALTER TABLE orders ALTER COLUMN channel SET NOT NULL;        -- scan skipped thanks to the valid CHECK
ALTER TABLE orders DROP CONSTRAINT orders_channel_nn;
```

The locks differ per step.

| Statement | Lock | Scan |
|---|---|---|
| `ADD CONSTRAINT ... CHECK ... NOT VALID` | `ACCESS EXCLUSIVE`, very brief | none |
| `VALIDATE CONSTRAINT` | `SHARE UPDATE EXCLUSIVE` | yes, DML allowed |
| `SET NOT NULL` (with a valid CHECK) | `ACCESS EXCLUSIVE`, very brief | none |
| `DROP CONSTRAINT` | `ACCESS EXCLUSIVE`, very brief | none |

Three things to watch.

- **Do not merge steps 4 and 5 into one `ALTER TABLE`.** If `SET NOT NULL` and `DROP CONSTRAINT` share a command, the manual is explicit that the CHECK is dropped in the same command and the scan comes back.
- **The CHECK expression must be exactly `col IS NOT NULL`.** Something like `CHECK (channel <> '')` proves nothing about nulls.
- **`VALIDATE CONSTRAINT` takes only `SHARE UPDATE EXCLUSIVE`.** It does not conflict with DML, so a long scan runs while reads and writes continue.

**From PG 18 (September 2025) the workaround is unnecessary.** `NOT NULL` became a real, named constraint that can be added as `NOT VALID`.

```sql
SET lock_timeout = '2s';
ALTER TABLE orders ADD CONSTRAINT orders_channel_nn NOT NULL channel NOT VALID;

-- after backfilling
ALTER TABLE orders VALIDATE CONSTRAINT orders_channel_nn;   -- becomes a real NOT NULL
```

The create-and-drop scaffolding disappears. The constraint shows up in `pg_constraint` with `contype = 'n'` and in `\d+`.

The syntax people get wrong:

```sql
-- Syntax error. NOT VALID belongs to a named constraint, so it attaches to ADD CONSTRAINT
ALTER TABLE orders ALTER COLUMN channel SET NOT NULL NOT VALID;
```

And if a column already has a `NOT VALID` not-null constraint, `SET NOT NULL` validates it. The two forms understand each other.

The pre-18 approach leaves a trace in the catalog: after validating the CHECK, the column is still recorded as nullable. All that changed is that a validated CHECK exists. Some later paths — rewrites, and calculations involving virtual columns — read the catalog's nullability flag, so "a constraint exists but the catalog says nullable" can behave differently from what you expect. On PG 18 and later, build the real `NOT NULL` constraint instead.

```mermaid
flowchart TB
  S["Existing column to NOT NULL"] --> V{"PostgreSQL version"}
  V -->|"18 or later"| A["ADD CONSTRAINT name NOT NULL col NOT VALID<br/>brief ACCESS EXCLUSIVE"]
  A --> B["VALIDATE CONSTRAINT<br/>SHARE UPDATE EXCLUSIVE"]
  B --> G["real NOT NULL constraint"]
  V -->|"12 to 17"| C["CHECK col IS NOT NULL NOT VALID<br/>brief ACCESS EXCLUSIVE"]
  C --> D["batched backfill"]
  D --> E["VALIDATE CONSTRAINT"]
  E --> F["SET NOT NULL, then DROP CONSTRAINT<br/>as two commands"]
  F --> H["column attribute NOT NULL<br/>catalog still nullable"]
```

### 2.3 Indexes — what CONCURRENTLY costs

A plain `CREATE INDEX` takes a `SHARE` lock, which conflicts with `INSERT`, `UPDATE`, and `DELETE`, so writes stop for the duration. `CREATE INDEX CONCURRENTLY` takes only `SHARE UPDATE EXCLUSIVE` and lets DML continue.

It charges for that.

- It scans the table twice: once to build, once to verify rows committed meanwhile.
- At start it waits for transactions that were open, and an old transaction makes `CONCURRENTLY` wait too. `lock_timeout` does not apply here.
- It cannot run inside a transaction block.
- If it fails, it leaves an **`INVALID` index**. The planner will not use it, but every `INSERT` and `UPDATE` pays its maintenance cost.

Find and clean them up like this.

```sql
SELECT c.relname, pg_size_pretty(pg_relation_size(c.oid)) AS size
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
WHERE NOT i.indisvalid;

DROP INDEX CONCURRENTLY IF EXISTS orders_channel_idx;
```

When `CONCURRENTLY` creation of a `UNIQUE` index fails, the cause is usually duplicate values. Retry without cleaning them up and it fails again, leaving another `INVALID` index each time.

`DROP INDEX CONCURRENTLY` has limits too: one index at a time, no `CASCADE`, and it **cannot drop an index that backs a `UNIQUE` or `PRIMARY KEY` constraint** — use `ALTER TABLE ... DROP CONSTRAINT` for those. Indexes on partitioned tables cannot be dropped concurrently either.

To rebuild an index use `REINDEX INDEX CONCURRENTLY` (PG 12+) or `REINDEX TABLE CONCURRENTLY`.

### 2.4 Flyway — CONCURRENTLY hangs inside a tool that holds a lock

This one trips up a lot of teams. Since 9.1.0, Flyway takes its PostgreSQL advisory lock as a **transactional lock** (`flyway.postgresql.transactional.lock=true` is the default). That lock is held for the whole `migrate`, **on a separate connection's transaction**.

The catch: putting `executeInTransaction=false` (or a matching `.sql.conf`) on the migration script does not remove that lock. The two settings apply to different connections. So a `CREATE INDEX CONCURRENTLY` starts while a transaction on another connection is already open, and it waits or hangs. Flyway issue #3961 was filed in October 2024 and is still open as of December 2026, with reports through 10.x, 11.x, and 12.0.3.

There are two ways out.

- **Set `flyway.postgresql.transactional.lock=false`** and keep `executeInTransaction=false` in the migration's `.sql.conf`. The lock becomes a session lock and `CONCURRENTLY` runs.
- **Move the DDL that needs `CONCURRENTLY` out of the migration pipeline.** Run it from a runbook or a separate job, and leave the migration with a statement that only checks the index exists.

With the first option, consider the environment. Session locks are tied to a connection, so a path that does not pin sessions — PgBouncer in transaction pooling, for example — may not preserve the lock at all. That problem is part of why transactional locks became the default.

For the same reason, enabling a linter rule such as squawk's `require-concurrent-index-creation` fails immediately in a Flyway setup. The rule is not wrong; the tool configuration has to catch up.

### 2.5 PostgreSQL 19 and REPACK (CONCURRENTLY)

PostgreSQL 19 shipped on 2026-11-19. One change lands directly on this topic: `REPACK`, which replaces `VACUUM FULL` and `CLUSTER`, and `REPACK (CONCURRENTLY)`, which rewrites a table **without blocking reads and writes**. It gives large-table rewrites a non-blocking home — cleaning up bloat after a backfill, reorganizing rows to match an index.

It is a new command, so do not take it on faith for a large table: rehearse and monitor, and watch new variables such as `max_repack_replication_slots`. Details are in [PostgreSQL 19 — from REPACK to pg_plan_advice](/en/posts/postgresql-19/).

## 3. MySQL 8.4 — what "INSTANT by default" means

### 3.1 The limit of 64

Since MySQL 8.0.12, `ADD COLUMN` defaults to the `INSTANT` algorithm, and 8.0.29 extended it to adding a column at any position and to `DROP COLUMN`. In 8.4, both `ADD COLUMN` and `DROP COLUMN` default to `INSTANT`. It rewrites no data and changes only data-dictionary metadata, so it is instant even on a huge table.

Attached to that is a **quiet counter**. Every instant add or drop increments `INFORMATION_SCHEMA.INNODB_TABLES.TOTAL_ROW_VERSIONS`, and in 8.0 through 8.4 the ceiling is **64** (255 from 9.1.0). At the limit, `ALGORITHM=INSTANT` is rejected with `ERROR 4092`.

The trouble is when `ALGORITHM` is omitted. Without it, MySQL **silently** picks the cheapest algorithm it can. Run `ALTER TABLE orders ADD COLUMN memo varchar(200);` on a table whose counter is full and it does not fail — it drops to `INPLACE` (a rebuild) and succeeds. No error, no warning. The migration passed, a table rebuild happened underneath, and replication lag piled up.

So do both: always name the algorithm so failure is immediate, and watch the counter.

```sql
ALTER TABLE orders ADD COLUMN memo varchar(200), ALGORITHM=INSTANT;   -- fails at once with 4092 if impossible
```

```sql
SELECT NAME, TOTAL_ROW_VERSIONS, 64 - TOTAL_ROW_VERSIONS AS remaining
FROM information_schema.INNODB_TABLES
WHERE TOTAL_ROW_VERSIONS > 0
ORDER BY TOTAL_ROW_VERSIONS DESC;
```

A rebuild resets the counter to zero. Clear it during a maintenance window and the instant path is available when you need it.

```sql
-- Rebuild. TOTAL_ROW_VERSIONS goes back to 0
ALTER TABLE orders ENGINE=InnoDB, ALGORITHM=INPLACE, LOCK=NONE;
OPTIMIZE TABLE orders;
```

`ERROR 4092` carries two meanings: the row-version limit above, and **row size exceeded** (the new column pushed the maximum row size over). Do not judge by the error number alone — read the message. `ERROR 4158` is the internal column limit of 1,022.

### 3.2 When INSTANT is not available

The documented exceptions:

- tables with `ROW_FORMAT=COMPRESSED`, or with a `FULLTEXT` index
- tables in the data dictionary tablespace, and temporary tables
- changing a column's data type — not even `INPLACE`; `COPY` (rebuild, DML blocked)
- extending a `VARCHAR` — `INPLACE` without a rebuild, but not metadata-only
- making a column `NOT NULL` — `INPLACE` with a rebuild
- combining an instant-unsupported action with an instant one in one `ALTER TABLE`

Extending a `VARCHAR` is common enough to deserve a look. `INPLACE` avoids a rebuild, but confirm `LOCK=NONE`, and if the change affects an index the story changes.

### 3.3 Making a column NOT NULL, and the sql_mode trap

Turning a nullable column into `NOT NULL` is `ALGORITHM=INPLACE` plus **a table rebuild**. Concurrent DML is allowed, but you pay in rebuild time, disk, and replication lag.

There is a condition. `sql_mode` must include `STRICT_ALL_TABLES` or `STRICT_TRANS_TABLES`. Without it the change cannot take the online path. On managed services `sql_mode` is sometimes empty, so the same migration sails through in one environment and blocks `LOCK=NONE` — and writes — in another.

```sql
SELECT @@sql_mode;
-- if STRICT_TRANS_TABLES is missing, add it first
SET SESSION sql_mode = CONCAT(@@sql_mode, ',STRICT_TRANS_TABLES');
```

The documentation states the other conditions too: the operation fails if the column contains NULLs, and foreign-key columns may be refused to protect referential integrity. Backfill the NULLs away first.

### 3.4 When a rebuild is unavoidable

If a rebuild is unavoidable and the table is large, use `gh-ost` or `pt-online-schema-change`. Both build the new schema on a shadow table, copy the data, keep up with changes, then swap names in a brief moment.

- `gh-ost` reads the binlog to apply changes. It creates no triggers, so the original carries less load, and throttling and pausing are first-class. It requires `binlog_format=ROW` and `binlog_row_image=FULL`.
- `pt-online-schema-change` creates triggers. On tables with foreign keys you must reason about `--alter-foreign-keys-method`, and tables that already have triggers are awkward.

Both are risky on tables without a primary key or with volatile primary keys. And the cutover still needs a short lock. Plan for "a brief blip", not "zero downtime".

## 4. Expand-Contract in four steps

Everything so far was "how to run one statement safely". Real deploys do not end with one statement. During a rolling deploy, old and new application versions run side by side and expect different schemas. Rename or drop a column in one shot and the old instances break immediately.

`RENAME COLUMN` is the classic case. In MySQL 8.4 it is an `INSTANT` operation that finishes instantly, and the old code's `SELECT old_name` starts failing at that same instant. A cheap DDL causing an expensive outage.

The answer is to split the change into four stages with a code deploy between each.

```mermaid
flowchart TB
  E1["1. Expand<br/>add the new column, nullable"] --> E2["2. Dual write + backfill<br/>app writes both, old rows filled in batches"]
  E2 --> E3["3. Switch read<br/>read the new column, old instances gone"]
  E3 --> E4["4. Contract<br/>stop writing the old column, then drop it"]
```

### 4.1 Expand — add the new column as nullable

```sql
-- PostgreSQL
SET lock_timeout = '2s';
ALTER TABLE orders ADD COLUMN channel varchar(32);

-- MySQL 8.4
ALTER TABLE orders ADD COLUMN channel VARCHAR(32), ALGORITHM=INSTANT;
```

At this point the old application does not know the column exists. If its `INSERT` lists columns explicitly it keeps working, and the new column gets NULL. That is why **nullable is required** here. If you must add `NOT NULL` with a default, check that the default is semantically right first: rows filled with `DEFAULT ''` are later indistinguishable from rows with no value.

### 4.2 Dual write + backfill

The new version reads from the old column and writes to both. The point of this stage is to make the new column always current.

Existing rows get filled in batches. Updating millions of rows in one transaction is a lock and WAL explosion in itself.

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

`FOR UPDATE SKIP LOCKED` skips rows another worker holds. Several workers can run without touching the same row twice, and an application holding a row briefly does not make them wait.

Leave gaps between batches. Watch replication lag (`Seconds_Behind_Master`) or WAL generation and adjust. Backfill is done when the NULL count reaches zero.

```sql
SELECT count(*) FROM orders WHERE channel IS NULL;   -- until it is 0
```

Then do one more thing: **check that both values actually agree**. After the backfill, compare `channel` and `legacy_channel` on a random sample to confirm no write path skipped dual write — batch jobs, admin tools, another service writing directly. Skip this and stage 3 quietly serves wrong data.

### 4.3 Switch read

The new version reads the new column. **Keep dual write** at this point, because old instances may still be alive and writing only the old column.

Remove dual write only after the deploy has finished and the old instances are confirmed gone. Reverse that order and values written by still-running old instances never reach the new column, and the data splits from that moment on.

### 4.4 Contract

Remove every reference to the old column from the code, deploy again, and then drop it. How you confirm nothing is left depends on the language, but start by checking application logs and slow query logs for the column.

```sql
-- PostgreSQL: metadata. Still takes ACCESS EXCLUSIVE briefly
SET lock_timeout = '2s';
ALTER TABLE orders DROP COLUMN legacy_channel;

-- MySQL 8.4: INSTANT. TOTAL_ROW_VERSIONS increments by one
ALTER TABLE orders DROP COLUMN legacy_channel, ALGORITHM=INSTANT;
```

Before dropping, check once more that nobody needs it. Backups, analytics pipelines, and external reports read columns directly more often than you would guess. Searching the application code will not find them.

### 4.5 What old and new versions see at each stage

| Stage | Schema | Old app | New app |
|---|---|---|---|
| 1. Expand | new column, nullable | unaware; `INSERT` lists columns | not using it yet |
| 2. Dual write | unchanged | writes the old column | writes both, reads the old one |
| 3. Switch read | unchanged | writes the old column (soon gone) | writes both, reads the new one |
| 4. Contract | old column dropped | already gone | new column only |

The place where this table breaks is the place where the outage happens. If the new version writes only the new column at stage 2, the old version reads stale values. If you drop dual write first at stage 3, values written by the old version disappear.

## 5. Comparison and a pre-deploy checklist

| Operation | PostgreSQL | MySQL 8.4 |
|---|---|---|
| Add a nullable column | metadata; brief `ACCESS EXCLUSIVE` | `INSTANT` (name it anyway) |
| Add a column with a constant default | PG 11+ metadata, no rewrite | `INSTANT`; the default is metadata too |
| Add a column with a volatile default | **full rewrite** | not `INSTANT`; `INPLACE` rebuild |
| Add `NOT NULL` | PG 18+ `NOT VALID` then `VALIDATE` | `INPLACE` rebuild, needs `STRICT` mode |
| Create an index | `CONCURRENTLY` (two scans) | `INPLACE`, `LOCK=NONE` |
| Drop an index | `CONCURRENTLY` (not constraint indexes) | `INPLACE` |
| Drop a column | metadata | `INSTANT` (counter +1) |
| Change a type | usually a rewrite | `COPY` (DML blocked) or a tool |
| Rename a column | metadata; old code breaks | `INSTANT`; old code breaks |

What to check before deploying.

1. **Is a timeout set on the DDL session** — `lock_timeout` on PG, `lock_wait_timeout` on MySQL? Without it, everything else here is moot.
2. **Are there long-open transactions?** Check `pg_stat_activity` or `innodb_trx` and clear the cause first.
3. **Is `ALGORITHM` explicit?** On MySQL, omitting it means "quietly something else".
4. **Is `TOTAL_ROW_VERSIONS` near the limit?** If so, rebuild in a maintenance window to reset it.
5. **Does `CONCURRENTLY` conflict with your migration tool's lock?** On Flyway, check the `transactional.lock` setting.
6. **Does this need a rewrite?** If so, estimate runtime, disk, and replication lag, and book a window. Remember it is not MVCC-safe.
7. **Are schema changes and code deploys separate?** Bundle them and you cannot roll back.
8. **Is the backfill rate-limited?** Batch size, pause between batches, a replication lag threshold.
9. **Do you alert on lock waits and replication lag?** You need to know while it runs, not after.
10. **Is there a way back?** `DROP COLUMN` cannot be undone. Design so that every earlier stage recovers with a code rollback.

## 6. In short — the question is what the DDL waits for

1. **The lock queue is the real danger.** Even a short DDL stops the service once it joins the queue. `lock_timeout` and a retry loop are defaults, not options.
2. **PostgreSQL's syntax depends on the version.** From PG 18, `NOT NULL ... NOT VALID` removes a step; before that you need a validated `CHECK` as a witness. And merging the last two steps into one `ALTER TABLE` brings the scan back.
3. **MySQL's `INSTANT` is both the default and a trap.** Without knowing the 64-change counter, one day you silently get a rebuild. Name `ALGORITHM` and watch the counter.
4. **When the tool holds a lock, fix the tool's settings.** Flyway's transactional lock is not cleared by `executeInTransaction=false`; moving `CONCURRENTLY` out of the pipeline is also a good answer.
5. **Ship schema and code separately.** Expand-Contract is slow, but the service stays up wherever you stop. That is what zero downtime actually is.

In the end, zero-downtime migration is not about special syntax. It is about **how briefly you hold the lock, and how you order schema and code deploys**. Get those two right and the rest is a table of version differences.
