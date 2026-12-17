---
layout: post
title: "PostgreSQL Partitioning & Retention in Production: From Pruning to DETACH CONCURRENTLY and pg_partman"
summary: "RANGE partitions over DELETE for retention: unique-key limits, silent pruning failures, ATTACH and DETACH CONCURRENTLY locks, DEFAULT traps, pg_partman 5.x."
image: /img/og/postgresql-partitioning-retention-design-en.png
image_alt: "PostgreSQL Partitioning & Retention in Production: From Pruning to DETACH CONCURRENTLY and pg_partman"
category: Dev
lang: en
ref: postgresql-partitioning-retention-design
permalink: /en/posts/postgresql-partitioning-retention-design/
---

<dl class="facts">
  <div><dt>Partitioning</dt><dd>RANGE</dd></div>
  <div><dt>Pruning</dt><dd>on</dd></div>
  <div><dt>ATTACH lock</dt><dd>SUE</dd></div>
  <div><dt>pg_partman</dt><dd>5.x</dd></div>
</dl>

## "The DELETE that started at 3 a.m. was still running at breakfast"

Our event log table held 800 million rows and 1.4 TB. The retention policy was one line of code.

```sql
DELETE FROM event_log WHERE created_at < now() - interval '90 days';
```

It ran as a batch job at 03:00 every night, and one day it took two hours and forty minutes. The delete finished, but the disk never shrank. `DELETE` only marks rows as dead and makes their pages reusable; it does not hand space back to the operating system. Autovacuum could not keep up, the table and its indexes bloated, and disk usage reached 92%.

We reached for `VACUUM FULL` and made it worse. Rewriting the whole table holds an `ACCESS EXCLUSIVE` lock, so reads and writes stopped together. Before discussing online rewrite options such as [REPACK in PostgreSQL 19](/en/posts/postgresql-19/), we concluded that **the deletion mechanism itself had to change.**

This article is the design that followed. For tables that only ever grow and shed their oldest rows — logs, events, Outbox — it covers why partitions replace `DELETE`, and the four traps you will meet once you actually switch: **primary key and unique constraints**, **conditions where pruning silently stops working**, **lock levels for adding and removing partitions**, and **the double-edged DEFAULT partition**. Sources are the PostgreSQL 18 documentation and the pg_partman 5.x docs. For the table this retention usually targets, see [the Transactional Outbox pattern](/en/posts/transactional-outbox-pattern/); for index choices inside each partition, [PostgreSQL index design in practice](/en/posts/postgresql-index-design/); for DDL safety in general, [zero-downtime schema migration](/en/posts/zero-downtime-schema-migration/).

## 1. DELETE removes rows; partitioning removes tables

### 1.1 Why DELETE keeps costing you

Under MVCC, `DELETE` writes a new row version and leaves the old one as a dead tuple. Deleting thirty million of eight hundred million rows creates thirty million dead tuples, and `VACUUM` must walk those pages before the space can be reused. Three problems compound.

1. **VACUUM marks space reusable, but file size does not shrink.** Table and index files stay the same size while disk usage keeps climbing.
2. **Returning space requires a rewrite.** `VACUUM FULL` (or `REPACK` in PostgreSQL 19) rewrites the entire table while holding a strong lock for a long time. You cannot pay that cost every night for a retention policy.
3. **Indexes bloat with the table.** Entries pointing at deleted rows stay in the index, scans get more expensive, and eventually you are rebuilding [indexes](/en/posts/postgresql-index-design/) too.

Partitioning changes the unit of deletion. Drop one expired partition with `DROP TABLE` and hundreds of millions of rows disappear without touching a single row. The documentation puts it plainly:

> This can very quickly delete millions of records because it doesn't have to individually delete every record. Note however that the above command requires taking an ACCESS EXCLUSIVE lock on the parent table.

The important part is not speed but **the nature of the lock**. `DELETE` holds a light lock for a long time; dropping a partition holds a strong lock for a very short time — and as section 4 shows, `DETACH PARTITION CONCURRENTLY` can lower that lock level further.

```mermaid
flowchart TD
  A["Retire data older than 90 days"] --> B{"What do we delete?"}
  B -->|"Row-level DELETE"| C["Dead tuples pile up"]
  C --> D["VACUUM reuses space<br/>file size unchanged"]
  D --> E["Bloat and oversized indexes"]
  E --> F["VACUUM FULL or REPACK<br/>strong lock, full rewrite"]
  B -->|"Partition-level"| G["DROP TABLE<br/>or DETACH"]
  G --> H["Metadata operation<br/>no rows touched"]
  H --> I["Space freed at once<br/>no VACUUM load"]
```

### 1.2 More partitions is not better

The first temptation is to slice finely. But the planner builds plan nodes per partition, and **every session that touches a partition loads its metadata into local memory**. The documentation says the planner copes with "a few thousand partitions" fairly well, while warning that planning time and memory grow with the number of partitions that survive pruning, and that per-session memory can grow significantly over time.

Locks deserve equal attention. Partitions pruned during plan initialization are still locked at the start of execution, and locks are consumed per partition.

> The default, 64, has historically proven sufficient, but you might need to raise this value if you have queries that touch many different tables in a single transaction, e.g. query of a parent table with many children.

In practice, something like **90–180 daily partitions or 24–36 monthly partitions** is comfortable. Daily partitions over three years exceed a thousand, so lengthen the interval when the retention window is long. "More partitions make queries faster" only holds while pruning works.

## 2. Partition key, primary keys, and unique constraints

### 2.1 Every unique constraint must include the partition key

This is the first wall. PostgreSQL does not support a **global unique index** across partitions. Each partition's index can only enforce uniqueness inside that partition, so the structure itself cannot prevent duplicates across partitions. The documentation states the rule:

> To create a unique or primary key constraint on a partitioned table, the partition keys must not include any expressions or function calls and the constraint's columns must include all of the partition key columns.

Your existing `PRIMARY KEY (id)` and `UNIQUE (event_id)` cannot survive unchanged. There are three ways out.

| Before | After | Cost |
|---|---|---|
| `PRIMARY KEY (id)` | `PRIMARY KEY (created_at, id)` | Lookups by `id` alone cannot prune |
| `UNIQUE (event_id)` | `UNIQUE (created_at, event_id)` | Same `event_id` may repeat across partitions |
| `id` carries time | UUIDv7 or TSID as `id` | New generator, different storage size |

The third is usually the cleanest. PostgreSQL 18 ships `uuidv7()`, with an optional interval argument to shift the timestamp (`uuidv7(interval '1 day')`), plus `uuid_extract_timestamp()` to read the time back out — so `id` alone tells you which partition a row belongs to. You can try generation and decoding in the [UUID v7 tool](/en/online/uuid-v7/).

```sql
CREATE TABLE event_log (
    id          uuid        NOT NULL DEFAULT uuidv7(),
    created_at  timestamptz NOT NULL DEFAULT now(),
    tenant_id   bigint      NOT NULL,
    kind        text        NOT NULL,
    payload     jsonb       NOT NULL,
    PRIMARY KEY (created_at, id)          -- partition key inside the PK
) PARTITION BY RANGE (created_at);

CREATE TABLE event_log_2026_12_17
    PARTITION OF event_log
    FOR VALUES FROM ('2026-12-17 00:00+09') TO ('2026-12-18 00:00+09');
```

### 2.2 Build indexes on the parent — but not with CONCURRENTLY

An index created on the parent applies automatically to every existing partition and is created automatically on future ones. Partitions may still carry their own extra indexes or a different `TABLESPACE`.

The catch is that **`CREATE INDEX CONCURRENTLY` is not supported on a partitioned table**. Use it on a large live table and you take a long lock. The documented workaround has three steps.

```sql
-- 1) Create an INVALID index on the parent only (not applied to partitions)
CREATE INDEX CONCURRENTLY ON ONLY event_log (tenant_id, created_at DESC);

-- 2) Build it on each partition with CONCURRENTLY
CREATE INDEX CONCURRENTLY event_log_2026_12_17_tenant_idx
    ON event_log_2026_12_17 (tenant_id, created_at DESC);

-- 3) Attach it to the parent index (parent becomes valid when all are attached)
ALTER INDEX event_log_tenant_id_created_at_idx
    ATTACH PARTITION event_log_2026_12_17_tenant_idx;
```

`UNIQUE` and `PRIMARY KEY` constraints can be built the same way: create the constraint per partition, then `ALTER INDEX ... ATTACH PARTITION` the implicit indexes.

### 2.3 Never wrap the partition key in a function

Constraints make people want to partition by `date_trunc('day', created_at)` instead. Unique and primary key constraints **cannot be created at all when the partition key contains an expression or function call**, and pruning suffers too. The pg_partman 5.5.1 changelog includes exactly this bug: on a UUIDv7 partition set, a `VOLATILE` time-encoder function blocked partition pruning, so every child table was scanned; marking it `IMMUTABLE` and `PARALLEL SAFE` fixed it. Keep the partition key **as the raw column, one fixed type.**

## 3. Pruning looks at bounds, not indexes

### 3.1 Only the constraints matter

`enable_partition_pruning` defaults to `on`. What matters is that it works from partition bounds, not indexes.

> Note that partition pruning is driven only by the constraints defined implicitly by the partition keys, not by the presence of indexes. Therefore it isn't necessary to define indexes on the key columns.

So a `WHERE created_at >= ...` condition prunes even with no index on `created_at`. Conversely, no index quality will save you if **the condition does not line up with the partition bounds** — every partition gets scanned.

Pruning happens at three moments, each verified differently.

| Stage | When | What `EXPLAIN` shows |
|---|---|---|
| Plan time | Constant literal conditions | Pruned partitions absent from the plan |
| InitPlan | `PREPARE` or parameters known at execution start | `Subplans Removed: N` |
| Run time | Values that change during execution, e.g. join parameters | `(never executed)`, `loops` |

The initialization stage hides a real trap.

> It's important to note that any partitions removed by the partition pruning done at this stage are still locked at the beginning of execution.

A `PREPARE`d query that reads 2 of 200 partitions still takes locks on all 200 at the start of execution. That is why adding partitions costs more than planning time alone.

### 3.2 Where pruning silently stops working

When pruning fails, nothing errors. It just gets slow. Three common causes.

**① Wrapping the partition key in a function**

```sql
-- No pruning: cannot be compared with partition bounds
WHERE date_trunc('day', created_at) = DATE '2026-12-17'
WHERE created_at::date = DATE '2026-12-17'

-- Prunes: half-open range
WHERE created_at >= TIMESTAMPTZ '2026-12-17 00:00+09'
  AND created_at <  TIMESTAMPTZ '2026-12-18 00:00+09'
```

The moment you wrap `created_at`, the planner cannot prove its relation to the bounds. An expression index may turn it into an index scan, but every partition remains. Count how often your application builds date comparisons this way and you will know the size of the problem.

**② Mixing `timestamptz` and `timestamp`**

If the partition key is `timestamptz` and the condition uses a `timestamp` literal, the value depends on the session `TimeZone`. When the planner cannot prove the condition's position as an invariant, pruning weakens or disappears. Keep the bound definitions (`FOR VALUES FROM ... TO ...`) and the query conditions **in one type**, and write bounds with an explicit UTC offset.

**③ Query paths without the partition key**

A query with only `WHERE tenant_id = ?`, or a lookup by `id` alone, is not pruned. It walks the index on each partition and merges results. That is functionally correct, but with 100 partitions it is 100 index descents. If that path is central, reconsider the partition axis, or add a view or summary table that only covers recent partitions.

```mermaid
flowchart TD
  Q["Query condition arrives"] --> P{"Bound comparison on<br/>the partition key?"}
  P -->|"Function, cast, type mismatch"| S["Scan every partition<br/>no error, just slow"]
  P -->|"Half-open range"| T{"Value known<br/>at plan time?"}
  T -->|"Constant literal"| U["Plan-time pruning<br/>pruned parts absent"]
  T -->|"Parameter or subquery"| V["InitPlan pruning<br/>check Subplans Removed"]
  V --> W["Pruned partitions are<br/>still locked at start"]
  T -->|"Join inner value"| X["Run-time pruning<br/>check never executed"]
```

## 4. Adding and removing partitions without downtime

### 4.1 The lock level depends on the command

Retention is a nightly loop: add a new partition, remove an old one. Commands with the same purpose take very different locks on the parent.

| Operation | Lock on parent | Note |
|---|---|---|
| `CREATE TABLE ... PARTITION OF` | `ACCESS EXCLUSIVE` | Blocks reads and writes |
| `ATTACH PARTITION` | `SHARE UPDATE EXCLUSIVE` | Pre-create with `CREATE TABLE ... LIKE` |
| `DROP TABLE` (partition) | `ACCESS EXCLUSIVE` | Fastest, brief blocking |
| `DETACH PARTITION` | `ACCESS EXCLUSIVE` | Keeps the data as a table |
| `DETACH ... CONCURRENTLY` | `SHARE UPDATE EXCLUSIVE` | Two internal transactions, with rules |

`SHARE UPDATE EXCLUSIVE` is compatible with `SELECT`, `INSERT`, `UPDATE`, and `DELETE`. Paths using it do not block application traffic.

### 4.2 Create new partitions aside, then attach

`CREATE TABLE ... PARTITION OF` takes `ACCESS EXCLUSIVE` on the parent. Even if brief, a service pause during the retention batch is unacceptable, so follow the documented sequence.

```sql
BEGIN;

-- 1) Copy the parent definition into a standalone table (parent untouched)
CREATE TABLE event_log_2026_12_18
    (LIKE event_log INCLUDING DEFAULTS INCLUDING CONSTRAINTS);

-- 2) Add a CHECK matching the future bounds -> ATTACH can skip the scan
ALTER TABLE event_log_2026_12_18
    ADD CONSTRAINT event_log_2026_12_18_bound
    CHECK (created_at >= TIMESTAMPTZ '2026-12-18 00:00+09'
       AND created_at <  TIMESTAMPTZ '2026-12-19 00:00+09');

-- 3) Attach: only SHARE UPDATE EXCLUSIVE on the parent
ALTER TABLE event_log
    ATTACH PARTITION event_log_2026_12_18
    FOR VALUES FROM ('2026-12-18 00:00+09') TO ('2026-12-19 00:00+09');

-- 4) Drop the now-redundant CHECK
ALTER TABLE event_log_2026_12_18 DROP CONSTRAINT event_log_2026_12_18_bound;

COMMIT;
```

The point is **proving in advance, with a `CHECK` constraint, that every row lies inside the bounds**. Then `ATTACH` skips the validation scan. Without that constraint, `ATTACH` holds `ACCESS EXCLUSIVE` on the target table while scanning all of it. If you need to load data first, load it between steps 2 and 3.

### 4.3 Detach expired partitions with CONCURRENTLY

`DROP TABLE` and plain `DETACH PARTITION` take `ACCESS EXCLUSIVE` on the parent. Available since PostgreSQL 14, `DETACH PARTITION ... CONCURRENTLY` uses **two internal transactions**.

> During the first transaction, a SHARE UPDATE EXCLUSIVE lock is taken on both parent table and partition, and the partition is marked as undergoing detach; at that point, the transaction is committed and all other transactions using the partitioned table are waited for. Once all those transactions have completed, the second transaction acquires SHARE UPDATE EXCLUSIVE on the partitioned table and ACCESS EXCLUSIVE on the partition, and the detach process completes.

Know the restrictions: it **cannot run inside a transaction block**, an interrupted run must be finished with `FINALIZE`, and **only one partition per partitioned table can be pending detach at a time**.

```mermaid
sequenceDiagram
    participant OP as Maintenance job
    participant P as Parent table
    participant C as Expired partition
    participant APP as Application
    OP->>P: ALTER TABLE DETACH PARTITION CONCURRENTLY
    Note over P,C: First transaction - SHARE UPDATE EXCLUSIVE<br/>partition marked as undergoing detach
    APP->>P: SELECT and INSERT keep working
    Note over P: Wait for existing transactions to finish
    Note over P,C: Second transaction - parent SUE, partition AEL
    OP->>C: CHECK matching the bounds added automatically
    Note over OP,C: Back up, COPY, then DROP TABLE
```

### 4.4 The DEFAULT partition cuts both ways

A `DEFAULT` partition absorbs rows outside the bounds, preventing "INSERT failed" outages. pg_partman creates one by default. Operationally it costs you three things.

1. **Attaching a new partition scans the DEFAULT.** It must verify that no rows belong in the new range, so it takes `ACCESS EXCLUSIVE` on the DEFAULT partition and scans it. If rows do exist, `ATTACH` fails with an error. A `CHECK` constraint proving no overlap lets the scan be skipped.
2. **`DETACH PARTITION ... CONCURRENTLY` is not allowed at all.** This is an explicit restriction in the documentation. With a `DEFAULT` partition you must fall back to plain `DETACH`, which takes `ACCESS EXCLUSIVE`.
3. **Rows piling up in DEFAULT destroy performance.** As out-of-bounds data grows, pruning becomes ineffective and adding partitions gets more expensive.

So the working rule is: **if you need non-blocking detach, run without `DEFAULT` and set `premake` high enough that out-of-bounds inserts cannot happen.** If you must keep a `DEFAULT`, monitor it daily — `check_default()` in pg_partman reports anything that lands there.

## 5. pg_partman 5.x — automation and archiving

### 5.1 Version 5.x is declarative-only

`pg_partman` automates partition creation and retention. As of December 2026 the latest release is **5.5.1**, with PostgreSQL **14** as the minimum. Two changes define 5.x.

- **Trigger-based partitioning was removed.** All partitioning uses built-in declarative partitioning, and `type` now means the declarative type: **range**, and **list** for integer intervals of 1.
- **Function names changed.** `create_parent()` was replaced by `create_partition()` in 5.4.0, with the old name kept for compatibility.

```sql
SELECT partman.create_partition(
    p_parent_table          := 'public.event_log',
    p_control               := 'created_at',
    p_interval              := '1 day',
    p_premake               := 14,          -- default 4 (keeps at least 5 including current)
    p_default_table         := false,       -- needed if you want DETACH CONCURRENTLY
    p_automatic_maintenance := 'on'
);
```

`p_premake` is how many partitions to keep ahead of the current one. The default of 4 leaves only four days of headroom on daily partitions, so use 14 or more to survive weekends and holidays. Run `run_maintenance()` on a schedule and it both creates new partitions and applies retention; the driver is `pg_cron` or the bundled background worker (`pg_partman_bgw`).

> In 5.5.0 the background worker's default role changed to `partman_maintainer`. If that role is missing or lacks privileges, the worker fails quietly, so check `pg_partman_bgw.role` and the role's grants after upgrading.

### 5.2 Three things to watch in retention settings

`retention` is an interval stored in `part_config` (or passed to a function).

```sql
UPDATE partman.part_config
   SET retention             = '90 days',
       retention_keep_table  = true,   -- default: detach, do not drop
       automatic_maintenance = 'on'
 WHERE parent_table = 'public.event_log';
```

- **Always include the unit.** A bare number is interpreted as seconds, so `90` means ninety seconds and targets almost every partition.
- **The default is detach, not drop.** `retention_keep_table` defaults to `true`, so tables are detached and kept. Set it to `false` to actually drop, or run `DROP TABLE` yourself afterwards.
- **You can move instead of delete.** `retention_schema` moves detached tables into another schema; when set, `retention_keep_table` is ignored.

One more: **pg_partman's retention does not use `DETACH PARTITION CONCURRENTLY`.** The extension documents no such option, so the parent takes `ACCESS EXCLUSIVE` while retention runs. If you truly need non-blocking behaviour, set `automatic_maintenance = 'off'` and detach expired partitions yourself with `DETACH ... CONCURRENTLY`.

### 5.3 Archive before you drop

The real purpose of `retention_keep_table = true` is archiving. A detached partition is an ordinary table, so `COPY`, `pg_dump`, or any export-to-object-storage tool works unchanged.

```mermaid
flowchart TD
  A["run_maintenance()"] --> B{"New partition<br/>needed?"}
  B -->|"Yes"| C["Create ahead<br/>keep premake"]
  B -->|"No"| D{"Any partition past<br/>retention?"}
  D -->|"None"| E["Done"]
  D -->|"Some"| F["DETACH<br/>retention_keep_table"]
  F --> G["COPY, pg_dump<br/>Parquet, S3 load"]
  G --> H["DROP TABLE after checks"]
  F --> I["Watch DEFAULT<br/>check_default()"]
```

Dropping after the export is safe because the table is no longer in any service query path. If you want "detach and delete in one step", set `retention_keep_table = false` and accept the `ACCESS EXCLUSIVE` at that moment. Whether you may actually discard data past its retention window is a policy question, not a technical one — keep a confirmation step before the drop.

## 6. Checklist before you switch

- **Unit of deletion** — Replace row-level `DELETE` with partition-level `DROP` or `DETACH`. Space reclamation and VACUUM load disappear together.
- **Constraints** — Include the partition key in every `PRIMARY KEY` and `UNIQUE`. Putting time into `id` via UUIDv7 or TSID is cleanest.
- **Partition count** — The planner tolerates thousands, but session memory and locks scale with the count. Aim for 100–300 at daily or monthly intervals.
- **Pruning** — Write half-open range conditions and never wrap the partition key in a function. Do not mix `timestamptz` with `timestamp`.
- **Adding** — Prefer `LIKE` + `CHECK` + `ATTACH PARTITION` over `CREATE TABLE ... PARTITION OF` to keep the parent at `SHARE UPDATE EXCLUSIVE`.
- **Removing** — `DETACH PARTITION ... CONCURRENTLY` must run outside a transaction block and only works when there is no `DEFAULT` partition.
- **DEFAULT** — Outage protection and non-blocking detach are hard to get together. Keep `premake` generous and default to running without `DEFAULT`.
- **Automation** — Use pg_partman 5.x `create_partition()`, `run_maintenance()`, and `retention`, remembering that a unitless number means seconds and that its retention is not concurrent.

Partitioning is not "splitting a big table"; it is **expressing data lifetime in the schema**. While retention is a one-line `DELETE`, you pay the same cost every night. Set the partition bounds once, properly, and that cost becomes one `DROP TABLE`. Related reading: [PostgreSQL VACUUM and autovacuum tuning](/en/posts/postgresql-vacuum-autovacuum-tuning/), [PostgreSQL index design in practice](/en/posts/postgresql-index-design/), [zero-downtime schema migration](/en/posts/zero-downtime-schema-migration/), [the Transactional Outbox pattern](/en/posts/transactional-outbox-pattern/), and [PostgreSQL 19](/en/posts/postgresql-19/).
