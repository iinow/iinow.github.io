---
layout: post
title: "PostgreSQL VACUUM and Autovacuum Tuning in Practice: Bloat, Wraparound, and PG 17–19"
summary: "Autovacuum runs and tables still bloat: dead tuples, VACUUM phases, the 50 + 0.2 × N trigger, PG 18 thresholds, worker budget trap, xmin horizons, wraparound."
image: /img/og/postgresql-vacuum-autovacuum-tuning-en.png
image_alt: "PostgreSQL VACUUM and Autovacuum Tuning in Practice: Bloat, Wraparound, and PG 17–19"
category: Dev
lang: en
ref: postgresql-vacuum-autovacuum-tuning
permalink: /en/posts/postgresql-vacuum-autovacuum-tuning/
---

<dl class="facts">
  <div><dt>Default Scale</dt><dd>20<small>%</small></dd></div>
  <div><dt>Freeze Max Age</dt><dd>200M</dd></div>
  <div><dt>PG 18 Max Threshold</dt><dd>100M</dd></div>
  <div><dt>Failsafe</dt><dd>1.6B</dd></div>
</dl>

## "Autovacuum runs every day, and the table got four times bigger"

An order history table quadrupled its disk usage in three weeks. `pg_stat_all_tables` showed `last_autovacuum` for every single day, and the logs were clean. So the investigation stalled at "autovacuum clearly runs".

Three things were happening at once.

1. The table had 200 million rows, so autovacuum only started once **40 million dead tuples** had accumulated. The formula is `50 + 0.2 × reltuples`.
2. While it was reclaiming those 40 million, the next 40 million arrived. For a while, the rate of creation beat the rate of reclamation.
3. During the batch window, an `idle in transaction` session held the **xmin horizon**, so the pages VACUUM did scan could not be reclaimed.

None of that is answered by "is autovacuum on". This post walks through the next set of questions in order: **when does it start (the trigger), how fast does it go (cost), what is holding it back (xmin horizon), and what is the genuinely dangerous failure (wraparound)**.

Heap page layout, index structure, and how `Index Only Scan` leans on the visibility map are covered in [PostgreSQL index design in practice](/en/posts/postgresql-index-design/). Here the focus is **how those pages get reclaimed**.

## 1. MVCC and dead tuples: what VACUUM actually does

### 1.1 UPDATE marks, it does not delete

PostgreSQL handles concurrency with MVCC. An `UPDATE` writes a **new version elsewhere** and stamps the old version's `xmax` with the current transaction ID. A `DELETE` writes no new version and only stamps `xmax`.

```sql
-- Three updates to one row leave three versions in the heap
UPDATE orders SET status = 'PAID'    WHERE id = 42;
UPDATE orders SET status = 'SHIPPED' WHERE id = 42;
UPDATE orders SET status = 'DONE'    WHERE id = 42;
```

Each of those versions has a different `xmin`/`xmax`. One transaction may need to see the first version while another sees the third, so nobody can remove any of them at will. That is why reads never block writes, and why versions **nobody can see any more** (dead tuples) pile up.

Dead tuples cost you twice.

- **Heap space**: until reclaimed, no other row can use that slot. The table file never shrinks; it only grows.
- **Index entries**: indexes still point at those locations. A lookup follows the pointer, checks, and discards. The bigger the index, the more it hurts.

### 1.2 The phases of VACUUM

`VACUUM` does not rewrite the table. Its progress is exposed directly in `pg_stat_progress_vacuum.phase`.

```mermaid
flowchart TB
  A["VACUUM starts"] --> B["scanning heap<br/>collect dead TIDs · TidStore"]
  B --> C["vacuuming indexes<br/>remove dead index entries"]
  C --> D["vacuuming heap<br/>reclaim line pointers · update VM"]
  D --> E{"heap scan<br/>complete?"}
  E -->|"no (out of memory)"| B
  E -->|"yes"| F["cleaning up indexes"]
  F --> G{"empty pages<br/>at the end?"}
  G -->|"yes"| H["truncating heap<br/>ACCESS EXCLUSIVE"]
  G -->|"no"| I["performing final cleanup<br/>stats · relfrozenxid"]
  H --> I
```

Phase by phase:

1. **Scanning heap** — consult the visibility map and skip pages that are already all-frozen. On the rest, find dead tuples and remember their TIDs, pruning in place where possible. Since PG 17 those TIDs live in a **TidStore** (a radix tree).
2. **Vacuuming indexes** — remove dead entries from every index using the collected TIDs. One pass per index, optionally parallel.
3. **Vacuuming heap** — mark the dead line pointers reusable and update the visibility map bits for those pages. The free space map is updated along the way.
4. **Truncating heap** — if whole pages at the end of the table are empty and an `ACCESS EXCLUSIVE` lock can be taken, cut the file. This is the only step that returns space to the OS.
5. **Performing final cleanup** — update `pg_class` statistics, `relfrozenxid`, and the cumulative statistics system.

The key detail is that steps 2–3 **can repeat**. If the memory for dead TIDs (`maintenance_work_mem`, or `autovacuum_work_mem` for autovacuum) runs out, VACUUM leaves the heap scan, does an index pass, and comes back. That count is `index_vacuum_count`.

```sql
SELECT pid, relid::regclass AS table,
       phase, heap_blks_scanned, heap_blks_total,
       index_vacuum_count, dead_tuple_bytes
FROM pg_stat_progress_vacuum;
```

An `index_vacuum_count` above 1 means memory was short, and the table gets scanned once per index per round. A table with five indexes and a count of 4 has walked its indexes twenty times. Section 6 covers what changed in PG 17.

### 1.3 HOT and fillfactor

If an `UPDATE` touches no indexed column and there is room on the same page, PostgreSQL performs a **HOT (Heap-Only Tuple)** update. Two things follow.

- No new index entry. The index still points at the original location, which now redirects to the new version.
- On a row updated repeatedly, **versions between the oldest and newest are removed during normal operation**, even inside a `SELECT`. It does not wait for vacuum.

So a table with a high HOT ratio bloats far more slowly. The ratio is in the stats view.

```sql
SELECT relname,
       n_tup_upd, n_tup_hot_upd, n_tup_newpage_upd,
       round(100.0 * n_tup_hot_upd / greatest(n_tup_upd, 1), 1) AS hot_pct
FROM pg_stat_all_tables
WHERE relname = 'orders';
```

`n_tup_upd` includes both HOT and non-HOT updates, and `n_tup_newpage_upd` counts updates that met the HOT conditions but moved to a new page for lack of room. So **low `hot_pct` with high `n_tup_newpage_upd`** means the problem is free space on the page, not indexes.

The fix is `fillfactor`.

```sql
ALTER TABLE orders SET (fillfactor = 85);
-- takes effect only after a rewrite
VACUUM FULL orders;   -- or REPACK on PG 19+
```

The default of 100 means "pack the page full", and in that state every update has to go to a new page. Lowering it to 85–90 leaves 10–15% headroom per page so HOT can succeed. The trade is a slightly larger table for the same row count. On a **write-heavy, read-heavy table** it is usually worth it.

`fillfactor` only applies to pages written from now on; existing pages keep their layout until rewritten. Rewrite once after changing it, or the effect will not show.

## 2. The autovacuum trigger: formula and the large-table trap

### 2.1 The formula

Autovacuum picks up a table when one of three conditions fires.

- **Update/delete trigger**: `dead tuples ≥ autovacuum_vacuum_threshold + autovacuum_vacuum_scale_factor × reltuples`
- **Insert trigger**: `inserts ≥ autovacuum_vacuum_insert_threshold + autovacuum_vacuum_insert_scale_factor × reltuples × (unfrozen fraction)`
- **Freeze trigger**: `age(relfrozenxid) ≥ autovacuum_freeze_max_age`

PG 18 put a ceiling on the first one.

```
vacuum threshold = Minimum(autovacuum_vacuum_max_threshold,
                           autovacuum_vacuum_threshold
                         + autovacuum_vacuum_scale_factor × reltuples)
```

The defaults:

| Parameter | Default | Meaning |
|---|---|---|
| `autovacuum_vacuum_threshold` | `50` | fixed floor |
| `autovacuum_vacuum_scale_factor` | `0.2` | 20% of the table |
| `autovacuum_vacuum_max_threshold` | `100,000,000` (PG 18+) | ceiling; `-1` disables it |
| `autovacuum_vacuum_insert_threshold` | `1000` | insert floor; `-1` disables insert-triggered vacuums |
| `autovacuum_vacuum_insert_scale_factor` | `0.2` | 20% of unfrozen pages |
| `autovacuum_analyze_threshold` / `_scale_factor` | `50` / `0.1` | the ANALYZE side |

What people miss is what `reltuples` actually is: an **estimate** left by the last `VACUUM` or `ANALYZE`. If statistics are stale, the trigger is computed from stale numbers. A table whose statistics are behind has a trigger that is behind too.

### 2.2 20% is too much on a large table

Here is what `0.2` means in practice.

| Rows | Trigger threshold (dead tuples) | Dead bytes at 100 bytes/row |
|---|---|---|
| 1M | 200K | ~20 MB |
| 10M | 2M | ~200 MB |
| 100M | 20M | ~2 GB |
| 300M | 60M | ~6 GB |
| 500M+ | 100M (PG 18 ceiling) | ~10 GB |

On a 100-million-row table, autovacuum **does not even start** until 20 million tuples are dead. Meanwhile the table is 20% larger than it needs to be, and every query reads those extra pages.

This is where `autovacuum_vacuum_max_threshold` is easy to misread. It only binds when `0.2 × reltuples` exceeds 100 million, that is, on tables **above 500 million rows**. A 300-million-row table still has a 60-million threshold. The ceiling is a guard against indefinite postponement, not a fix for the 20% problem.

### 2.3 Set it per table

For large tables, stop waiting on the global default and decide per table.

```sql
-- 100M rows: start at 1%, or at 100K, whichever is larger
ALTER TABLE orders SET (
  autovacuum_vacuum_scale_factor = 0.01,
  autovacuum_vacuum_threshold = 100000
);

-- or drop the ratio entirely and run on a fixed number
ALTER TABLE orders SET (
  autovacuum_vacuum_scale_factor = 0,
  autovacuum_vacuum_threshold = 200000
);
```

With `scale_factor = 0` the trigger no longer depends on table size, which is far more predictable for a table that keeps growing. You get a plain rule: once every 200,000 dead tuples.

Three caveats.

- **Setting `autovacuum_vacuum_cost_delay` or `autovacuum_vacuum_cost_limit` per table removes that worker from the balancing algorithm.** The docs state this explicitly: it uses its own value instead of sharing the global budget. If you pin cost parameters per table, size the whole budget yourself.
- **Autovacuum does not process partitioned parent tables.** Each partition is processed, but the parent's statistics are not refreshed automatically. If plans against the parent degrade, run `ANALYZE` on the parent yourself.
- **Temporary tables are not eligible.** Vacuum them from the session.

## 3. Cost-based delay and the worker budget

VACUUM throttles itself so it will not monopolise I/O. Each page read or dirtied has a cost, and when the running total hits the limit the process sleeps briefly.

| Setting | Default |
|---|---|
| `vacuum_cost_page_hit` | `1` (page already in shared buffers) |
| `vacuum_cost_page_miss` | `2` (page read from disk) |
| `vacuum_cost_page_dirty` | `20` (page dirtied by VACUUM) |
| `autovacuum_vacuum_cost_delay` | `2ms` |
| `autovacuum_vacuum_cost_limit` | `-1` → use `vacuum_cost_limit` (`200`) |

`autovacuum_vacuum_cost_limit = -1` does not mean "no limit for autovacuum". It means **use the regular `vacuum_cost_limit`, which is 200**. And that 200 is **split among the running workers**.

```mermaid
flowchart TB
  T1["dead ≥ 50 + 0.2 × reltuples"] --> L["autovacuum launcher<br/>naptime 1 min"]
  T2["inserts ≥ 1000 + 0.2 × unfrozen"] --> L
  T3["age(relfrozenxid) ≥ 200M"] --> L
  L --> W["worker<br/>max_workers 3 · worker_slots 16"]
  W --> K["cost accrues<br/>hit 1 · miss 2 · dirty 20"]
  K --> P["cost_limit 200 ÷ active workers<br/>sleep cost_delay 2ms on exhaustion"]
  P --> R["heap pages reclaimed"]
  X["pinned xmin horizon<br/>long txn · slot · 2PC · feedback"] -.->|"blocks reclaim"| R
```

### 3.1 Compute the throughput ceiling

Spending 200 cost and sleeping 2ms gives a budget of roughly `200 / 0.002 = 100,000` cost units per second. Divide by the per-page price.

- Page hit: 100,000 ÷ 1 = **100,000 pages/s** (~780 MB/s at 8KB)
- Page miss: ÷ 2 = **50,000 pages/s**
- Page dirty: ÷ 20 = **5,000 pages/s** (~40 MB/s)

So the more pages VACUUM dirties, the more the speed is pinned to the dirty price. Real runs rarely reach these numbers because read latency dominates, but they give you a **basis for asking why it is slow**.

### 3.2 The trap: more workers, slower vacuum

This is the part I quote most often.

Say you raise `autovacuum_max_workers` from 3 to 6 and leave the cost limit at 200. Each worker now gets 200/6 ≈ 33 instead of 200/3 ≈ 67, so each **sleeps twice as often**. Total throughput is unchanged while the time to finish one table doubles. More workers sit on large tables for longer, other tables wait, and you conclude that "raising workers made bloat worse".

Raise the limit with the worker count.

```sql
-- 6 workers, about 100 each
ALTER SYSTEM SET autovacuum_max_workers = 6;
ALTER SYSTEM SET autovacuum_vacuum_cost_limit = 600;
SELECT pg_reload_conf();
```

Since PG 18, `autovacuum_worker_slots` (default 16) reserves backend slots up front so `autovacuum_max_workers` can be adjusted up to that limit **without a restart**. The flip side: a `max_workers` value above `worker_slots` does nothing. `worker_slots` itself only changes at server start.

### 3.3 Locks can also get in the way

Autovacuum takes a `SHARE UPDATE EXCLUSIVE` lock. Anything that keeps conflicting with it pushes autovacuum aside.

- scripts that run `ANALYZE` on a short cycle
- parts of `CREATE INDEX CONCURRENTLY`
- `ALTER TABLE` variants

The docs warn that regularly running commands conflicting with `SHARE UPDATE EXCLUSIVE` can effectively prevent autovacuums from ever completing. The exception matters: **an autovacuum running to prevent wraparound (the `pg_stat_activity` query ends with `(to prevent wraparound)`) is not interrupted automatically.** That is deliberate, because it is the dangerous case.

## 4. Four reasons dead tuples are not reclaimed

VACUUM can run diligently and still reclaim nothing. The cause is almost always the **xmin horizon**. VACUUM cannot remove a version any transaction might still see, so until the oldest snapshot advances, reclamation stops.

### 4.1 Long transactions and idle in transaction

```sql
SELECT pid, state, xact_start,
       now() - xact_start AS duration,
       age(backend_xmin) AS xmin_age,
       left(query, 60) AS query
FROM pg_stat_activity
WHERE backend_xmin IS NOT NULL
ORDER BY age(backend_xmin) DESC
LIMIT 10;
```

A row with `state = 'idle in transaction'` and an `xact_start` from hours ago is your horizon. The usual causes: a connection pool that issues `BEGIN` and idles, or an ORM that opens a transaction and then calls an external API inside it.

Two responses: tighten the transaction boundary in code, and set a server-side guard.

```sql
-- kill idle transactions older than five minutes
ALTER SYSTEM SET idle_in_transaction_session_timeout = '5min';
```

Layering `statement_timeout` and `lock_timeout` alongside it is covered in [Zero-downtime schema migrations](/en/posts/zero-downtime-schema-migration/).

### 4.2 Inactive replication slots

A logical replication slot remembers up to where the consumer has read. If the consumer is gone and the slot remains, its `xmin` becomes the horizon and **every dead tuple after it is unreclaimable**.

```sql
SELECT slot_name, slot_type, active,
       age(xmin) AS xmin_age,
       age(catalog_xmin) AS catalog_age,
       wal_status
FROM pg_replication_slots
ORDER BY age(xmin) DESC NULLS LAST;
```

A slot with `active = false` and a large `xmin_age` has to go. Dropping it may require rebuilding that replica, so confirm it is not a live consumer first.

### 4.3 Unresolved two-phase commit

A transaction left behind by `PREPARE TRANSACTION` holds a snapshot it will never commit or roll back.

```sql
SELECT gid, prepared, age(transaction) AS xid_age
FROM pg_prepared_xacts
ORDER BY age(transaction) DESC;
```

This usually happens when the distributed transaction coordinator disappears. Check the coordinator's records and resolve each `gid` with `COMMIT PREPARED` or `ROLLBACK PREPARED`.

### 4.4 hot_standby_feedback and long standby queries

With `hot_standby_feedback = on`, a standby keeps telling the primary which horizon its queries need. That prevents query cancellations during replication lag, at the cost of **holding back vacuum on the primary**. The docs say it plainly: it "can cause database bloat on the primary for some workloads".

You can see it from the primary.

```sql
SELECT pid, application_name, state,
       age(backend_xmin) AS standby_xmin_age, backend_xmin
FROM pg_stat_replication
ORDER BY age(backend_xmin) DESC;
```

`backend_xmin` here is the horizon that standby reported. If it is old, find the long query on the standby and either constrain it or move it to a path where lag is acceptable.

All four in one line: **when dead tuples will not go away, look for the oldest horizon in `pg_stat_activity`, `pg_replication_slots`, `pg_prepared_xacts`, and `pg_stat_replication`.** Those four are the whole list.

## 5. Transaction ID wraparound and freezing

### 5.1 Four billion and two billion

Transaction IDs are 32 bits. After about 4.29 billion of them the counter wraps to zero. Comparison is modulo 2³², so any given XID looks "in the past" for **about 2.15 billion transactions**. Older rows suddenly look like they are in the future, and at that moment they are invisible.

PostgreSQL therefore marks old rows **frozen**. Since 9.4 that is a flag bit rather than rewriting `xmin`. A frozen row always looks old to every transaction, so it is safe even after the XID space wraps.

Which leads to one conclusion: **every table in every database must be vacuumed at least once per two billion transactions.**

### 5.2 The four thresholds

```mermaid
flowchart TB
  A["age(relfrozenxid) grows"] --> B["normal VACUUM<br/>skips only all-frozen pages"]
  B --> C["eager freeze (PG 18)<br/>pre-freeze up to 3% failures"]
  C --> D["aggressive scan<br/>vacuum_freeze_table_age 150M"]
  D --> E["anti-wraparound<br/>autovacuum_freeze_max_age 200M"]
  E --> F["failsafe<br/>vacuum_failsafe_age 1.6B"]
  F --> G["3M left → writes refused"]
```

| Parameter | Default | What happens |
|---|---|---|
| `vacuum_freeze_min_age` | 50M | rows with older XIDs become freeze candidates |
| `vacuum_freeze_table_age` | 150M | aggressive scan: visit every unfrozen page |
| `autovacuum_freeze_max_age` | 200M | forced autovacuum **even when `autovacuum = off`** |
| `vacuum_failsafe_age` | 1.6B | last resort, described below |

`vacuum_freeze_table_age` is silently capped at 95% of `autovacuum_freeze_max_age`, leaving room for a normal VACUUM to act before a forced one appears.

**Failsafe** is the final guard. Past 1.6 billion, VACUUM does three things.

- It stops applying cost-based delay. I/O is no longer a concern.
- It skips index vacuuming. Freezing matters more than reclaiming heap space now.
- It disables the buffer access strategy and uses all of shared buffers.

By the time this fires, the system is already in the danger zone, and the warning in the log is your signal. Up to PG 18 that warning appears at 40 million transactions from wraparound; from PG 19 it appears at **100 million**. Ignore it until 3 million remain and the server refuses to assign new XIDs and rejects writes.

```sql
-- rank clusters by danger
SELECT datname, age(datfrozenxid) AS xid_age,
       round(100.0 * age(datfrozenxid) / 2000000000, 2) AS pct_to_wraparound
FROM pg_database
ORDER BY age(datfrozenxid) DESC;
```

Raising `autovacuum_freeze_max_age` slows the forced cycle, but it is not free. `pg_xact` and `pg_commit_ts` grow accordingly. Per the docs, the 200 million default means about 50MB of `pg_xact` and 2GB of `pg_commit_ts`; the 2 billion maximum means roughly 0.5GB and 20GB.

### 5.3 PG 18 eager freezing

Before PG 18, vacuum never touched all-visible pages. Pages that were all-visible but not all-frozen accumulated, and the next aggressive vacuum had to scan all of them at once. On a large table, that single pass can take hours.

PG 18 lets a normal vacuum **pre-freeze some of those pages** as it goes. The knob is `vacuum_max_eager_freeze_failure_rate` (default `0.03`).

- It may scan and fail to freeze up to 3% of the relation's pages before disabling eager scanning.
- Successful freezes have a separate ceiling: no more than **20% of the all-visible but not all-frozen pages**.

That cap exists to prevent waste. Pre-freezing a page that will be modified again soon throws the work away. Capping at 20% keeps the waste bounded while steadily shrinking what the next aggressive vacuum must cover.

Setting it to `0` disables eager scanning. It can also be set per table as a storage parameter.

### 5.4 MultiXacts are counted separately

When a row lock involves several transactions, a multixact ID is created. It is also 32-bit and managed separately. Defaults are `autovacuum_multixact_freeze_max_age` 400M and `vacuum_multixact_freeze_table_age` 150M. Once multixact storage exceeds roughly 10GB, aggressive scans run more often across all tables. A workload full of `SELECT FOR UPDATE` should watch this too.

## 6. What changed in PG 17, 18, and 19

### 6.1 PG 17: TidStore

Through PG 16, vacuum kept dead tuple locations in **a single array**. That structure had three problems.

- One allocation, so limited to 1GB.
- Sized pessimistically from table size.
- Binary search, which is unkind to CPU caches.

PG 17 replaced the array with TidStore, built on an **adaptive radix tree (ART)**: block number as key, offset bitmap as value. The commit message summarises the effect.

- The 1GB limit is gone.
- Total memory is often **smaller by an order of magnitude or more**, depending on block and offset distribution; third-party benchmarks report up to 20×.
- TID lookup during index cleanup is several times faster.

What you feel in production is `index_vacuum_count`. Multiple heap scans caused by a small `maintenance_work_mem` became much rarer. Progress reporting changed accordingly.

- `max_dead_tuples` → `max_dead_tuple_bytes`
- `num_dead_tuples` → `num_dead_item_ids`
- `dead_tuple_bytes` added

Progress is now measured in bytes rather than tuples, because with TidStore there is no predictable relation between tuple count and memory.

### 6.2 PG 18: safety rails and observability

| Change | Detail |
|---|---|
| `autovacuum_vacuum_max_threshold` | ceiling on the trigger threshold (default 100M, `-1` disables) |
| `autovacuum_worker_slots` | reserved worker slots (default 16); `max_workers` adjustable without restart |
| `vacuum_max_eager_freeze_failure_rate` | eager freezing rate (default 0.03) |
| `vacuum_truncate` | promoted to a server variable (default `true`) |
| `io_method` · `pg_aios` | asynchronous I/O, including vacuum's sequential reads |
| `pg_stat_all_tables` time columns | `total_vacuum_time`, `total_autovacuum_time`, `total_analyze_time`, `total_autoanalyze_time` |
| `track_cost_delay_timing` | fills `pg_stat_progress_vacuum.delay_time` |

`vacuum_truncate` already existed as a storage parameter and is now a server variable. Because it defaults to `true`, VACUUM will **wait** for an `ACCESS EXCLUSIVE` lock to trim trailing pages. On a large table where lock waits hurt, turn it off per table.

```sql
ALTER TABLE orders SET (vacuum_truncate = false);
```

Asynchronous I/O applies to vacuum as well. `io_method` defaults to `worker`; `io_uring` requires a build with liburing. The `pg_aios` view shows which file handles currently sit in the async queue.

### 6.3 PG 19: REPACK, parallelism, and priority

The headline change in PG 19 (2026-11-19) is **`REPACK`**, a replacement for `VACUUM FULL` and `CLUSTER` that rewrites the table into a new file.

```sql
-- remove physical bloat without blocking reads and writes
REPACK (CONCURRENTLY) orders;

-- reorder by an index and refresh statistics
REPACK (CONCURRENTLY, ANALYZE) orders USING INDEX orders_created_idx;
```

How `CONCURRENTLY` works:

- The bulk runs under `SHARE UPDATE EXCLUSIVE`, and it takes `ACCESS EXCLUSIVE` **only for the final file swap**.
- Changes made during the rewrite are captured with **logical decoding** and applied just before the swap.
- `REPACK (CONCURRENTLY)` is not MVCC-safe: immediately after commit, a transaction using a snapshot taken before the operation started sees the table as empty.

The restrictions are specific.

- You need free space equal to the table plus its indexes.
- `CONCURRENTLY` requires a primary key and an index-based replica identity.
- It cannot be used on `UNLOGGED` tables, partitioned tables, materialized views, system catalogs, or non-heap access methods.
- It fails if more than about 104 million rows are concurrently updated or deleted during the run.
- It needs a logical decoding slot, so `max_repack_replication_slots` must allow one.
- It refuses tables with an invalid index; drop or `REINDEX` those first.

Progress shows up in `pg_stat_progress_repack`, which `CLUSTER` and `VACUUM FULL` also use.

The bloat-recovery toolbox:

| Tool | Lock | Returns space | Notes |
|---|---|---|---|
| `VACUUM` | `SHARE UPDATE EXCLUSIVE` | trailing pages only | reusable, but the file does not shrink |
| `VACUUM FULL` | `ACCESS EXCLUSIVE` | all | rewrite; service down |
| `CLUSTER` | `ACCESS EXCLUSIVE` | all | also reorders; service down |
| `REPACK` (PG 19) | `ACCESS EXCLUSIVE` | all | rewrite, optionally reordered |
| `REPACK (CONCURRENTLY)` (PG 19) | brief `ACCESS EXCLUSIVE` | all | near-zero downtime |

PG 19 also changed vacuum itself.

- **Parallel autovacuum**: `autovacuum_max_parallel_workers` and per-table `autovacuum_parallel_workers` parallelise index processing.
- **Priority scoring**: `autovacuum_*_score_weight` decides which tables go first; results are visible in `pg_stat_autovacuum_scores`.
- **Shared cost budget**: leader and workers of a parallel vacuum now share the cost limit. Previously each worker counted only its own cost and the whole operation could spend several times the budget.
- **Richer progress**: `pg_stat_progress_vacuum` gained `started_by` and `mode` (how aggressive the scan is).
- **Queries can set all-visible**: sequential scans may now mark pages all-visible, so `Heap Fetches` can drop without a vacuum.

## 7. Two monitoring queries

### 7.1 Which table is the problem

```sql
SELECT c.relname,
       pg_size_pretty(pg_table_size(c.oid))                    AS table_size,
       s.n_live_tup,
       s.n_dead_tup,
       round(100.0 * s.n_dead_tup
             / greatest(s.n_live_tup + s.n_dead_tup, 1), 1)    AS dead_pct,
       s.last_autovacuum,
       s.autovacuum_count,
       round((s.total_autovacuum_time / 1000.0)::numeric, 1)   AS autovacuum_sec,
       age(c.relfrozenxid)                                     AS xid_age
FROM pg_class c
JOIN pg_stat_all_tables s ON s.relid = c.oid
WHERE c.relkind = 'r'
  AND s.n_dead_tup > 10000
ORDER BY s.n_dead_tup DESC
LIMIT 20;
```

How to read it:

- **High `dead_pct` with a recent `last_autovacuum`**: vacuum runs but reclaims nothing. Go to section 4.
- **Old `last_autovacuum` with `n_dead_tup` below the threshold**: the trigger is too high. Go to 2.3.
- **Long `autovacuum_sec` with frequent `autovacuum_count`**: cost-based delay is the brake. Go to section 3.
- **`xid_age` above a billion**: that table is the wraparound risk. Reorder the work queue.

`n_dead_tup` is an estimate. Use it for ranking, not as an absolute.

### 7.2 What is blocking right now

```sql
-- vacuums in progress
SELECT pid, relid::regclass AS table, phase,
       heap_blks_scanned, heap_blks_total,
       index_vacuum_count, dead_tuple_bytes, delay_time
FROM pg_stat_progress_vacuum
ORDER BY dead_tuple_bytes DESC;

-- sessions holding the oldest snapshot
SELECT pid, state, now() - xact_start AS duration,
       age(backend_xmin) AS xmin_age, left(query, 60) AS query
FROM pg_stat_activity
WHERE backend_xmin IS NOT NULL
ORDER BY age(backend_xmin) DESC
LIMIT 5;

-- slots and prepared transactions pinning the horizon
SELECT slot_name, active, age(xmin) AS xmin_age, age(catalog_xmin) AS catalog_age
FROM pg_replication_slots
WHERE xmin IS NOT NULL OR catalog_xmin IS NOT NULL
ORDER BY age(xmin) DESC NULLS LAST;

SELECT gid, prepared, age(transaction) AS xid_age
FROM pg_prepared_xacts
ORDER BY age(transaction) DESC;
```

`delay_time` is only populated when PG 18's `track_cost_delay_timing` is on. If it accounts for a large share of the total, the bottleneck is not I/O but **the cost-delay settings**.

## 8. Five things, in order

1. **Match the trigger to table size.** The default 20% is 20 million tuples on a 100-million-row table. For large tables, drop `scale_factor` to 0.01 or below, or to 0 with a fixed threshold. PG 18's `max_threshold` only binds above 500 million rows.
2. **Raise the budget when you raise workers.** Increasing `max_workers` without `autovacuum_vacuum_cost_limit` splits the per-worker budget: same total throughput, each table slower. `worker_slots` is the PG 18 ceiling.
3. **When nothing is reclaimed, check four places.** `pg_stat_activity` (long and idle transactions), `pg_replication_slots` (inactive slots), `pg_prepared_xacts` (2PC), `pg_stat_replication` (`hot_standby_feedback` horizon).
4. **Watch wraparound.** Put `age(relfrozenxid)` on a dashboard. 150M starts aggressive scans, 200M forces autovacuum, 1.6B trips failsafe, and PG 19 warns 100M out. PG 18's eager freezing spreads the aggressive-vacuum cost out in advance.
5. **Reclaim bloat without downtime.** On PG 19, `REPACK (CONCURRENTLY)` replaces `VACUUM FULL`. Confirm replica identity and free space first, and watch `pg_stat_progress_repack`.

The starting point for all of this is knowing **what is not being reclaimed**. With three numbers per table — dead tuple ratio, last vacuum time, XID age — most incidents narrow to either "the threshold is too high" or "something is holding the horizon". Separating those two is what half of this post was for.

Other PG 19 changes such as `pg_plan_advice` are in [PostgreSQL 19: REPACK to pg_plan_advice](/en/posts/postgresql-19/), and the details of HOT eligibility and the visibility map are in [PostgreSQL index design in practice](/en/posts/postgresql-index-design/).
