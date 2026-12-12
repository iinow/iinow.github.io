---
layout: post
title: "PostgreSQL Index Design in Practice: B-Tree, Covering, Partial, GIN, BRIN, and HOT Trade-offs"
summary: "A bad index costs more than it saves: column order (ESR), expression traps, INCLUDE breaking HOT, GIN pending-list spikes, BRIN correlation, EXPLAIN BUFFERS."
image: /img/og/postgresql-index-design-en.png
image_alt: "PostgreSQL Index Design in Practice: B-Tree, Covering, Partial, GIN, BRIN, and HOT Trade-offs"
category: Dev
lang: en
ref: postgresql-index-design
permalink: /en/posts/postgresql-index-design/
---

<dl class="facts">
  <div><dt>Composite order</dt><dd>ESR</dd></div>
  <div><dt>GIN pending list</dt><dd>4<small>MB</small></dd></div>
  <div><dt>BRIN page range</dt><dd>128</dd></div>
  <div><dt>Correlation</dt><dd>0.9</dd></div>
</dl>

## "I added three indexes and the batch job got three times slower"

An order-lookup API was slow, so I added three indexes. `CREATE INDEX CONCURRENTLY` finished in three minutes and the lookup went from 120ms to 8ms. The next morning, the settlement batch job on the same service was three times slower.

The problem was not a missing index. Each of the three new ones was getting in the way of writes, in a different way.

1. I put a column that changes on every request into `INCLUDE`. From that moment, no `UPDATE` on `orders` could be a HOT update, and every update added new index entries.
2. The partial index was never chosen because its predicate did not match the query's conditions. All that remained was the size and the write cost.
3. The BRIN index on a timestamp column was fine until a backfill broke physical ordering, after which `Rows Removed by Index Recheck` exploded.

None of these was "I picked the wrong index type". All three were **I never checked what the index actually did after I created it.**

This post follows the order you meet these decisions in practice, rather than listing index types. Which column order (B-Tree), what it takes to avoid reading the heap (covering indexes, the visibility map, HOT), whether to index only some rows (partial), whether an inverted index is right (GIN), whether to bet on physical order (BRIN), and finally how to check that the index you built is actually used (EXPLAIN and the statistics views).

Composite indexes for keyset pagination are covered in [Cursor-Based Pagination in Practice](/en/posts/cursor-pagination-design/), and building or dropping indexes without downtime in [Zero-Downtime Schema Migrations](/en/posts/zero-downtime-schema-migration/). Here I stay on two questions: which index to build, and what has to be true for it to do its job.

## 1. B-Tree — column order decides performance

### 1.1 Equality → Sort → Range (ESR)

A B-Tree is a structure sorted by the columns you declared, in the order you declared them. So the ways it can help a query are tied to that order. Start with a common query.

```sql
-- My orders, last 30 days, newest first, 20 rows
SELECT id, total_amount, created_at
FROM orders
WHERE user_id = $1
  AND created_at >= now() - interval '30 days'
ORDER BY created_at DESC
LIMIT 20;
```

There are two candidates.

```sql
-- A: equality first, sort and range after
CREATE INDEX CONCURRENTLY orders_user_created_idx
  ON orders (user_id, created_at DESC);

-- B: sort column first, equality after
CREATE INDEX CONCURRENTLY orders_created_user_idx
  ON orders (created_at DESC, user_id);
```

With A, the scan jumps to the `user_id = 42` range inside the index and reads the first 20 entries, which are already sorted by `created_at` descending. There is no sort step.

```
Index Scan using orders_user_created_idx on orders
  Index Cond: ((user_id = 42) AND (created_at >= (now() - '30 days'::interval)))
  Buffers: shared hit=6
```

With B, the index's ordering is by `created_at`. The scan walks the last 30 days and checks `user_id` on every row, so if that user's orders are rare, it walks far more than 20 entries.

```
Index Scan using orders_created_user_idx on orders
  Index Cond: (created_at >= (now() - '30 days'::interval))
  Filter: (user_id = 42)
  Rows Removed by Filter: 18342
```

So the rule is **Equality → Sort → Range**. The reason is simple: an index only guarantees the order of a trailing column within a prefix where the leading columns are equal. Narrowing with an equality condition first keeps that ordering intact, and putting a range condition after the sort column means "cut a range out of an already sorted stream", which ends at `LIMIT` in one pass. Put the range before the sort column and the ordering guarantee behind it is gone.

Two common misreadings:

- **"Put the most selective column first"** holds only among equality conditions. Among equality columns the order barely matters (either way narrows to a single range). Put a sort or range column ahead of an equality column and you get B above.
- **"An index can't be used without a condition on the leading column"** changed a little in PostgreSQL 18. The new **skip scan** lets the planner skip through distinct values of a leading column that has no condition, as long as that column has few distinct values, and use the conditions on later columns. An index on `(status, created_at)` can serve a query that filters only on `created_at` if `status` has three or four values. That is a **safety net, not a design rule.** As the leading column's distinct count grows the planner gives up again, and each skip costs. Keep designing with ESR.

One more thing. If a single equality value covers a large share of the table (`status = 'DONE'` at 95%, say), the planner abandons the index for a sequential scan. That is close to the right answer, not a bug. Those queries need a partial index (section 3), not a general one.

### 1.2 A column wrapped in a function does not use the index

The classic case where an index exists but is useless.

```sql
SELECT count(*) FROM events
WHERE DATE(created_at) = DATE '2026-12-01';
```

Even with an index on `created_at`, this query cannot use it. The value the planner needs is not `created_at` but `date(created_at)`, and the index only holds the original values sorted, so the only option is to apply the function to every row. The plan shows `Seq Scan` with `Filter: (date(created_at) = '2026-12-01'::date)`.

There are two fixes, and the order matters.

```sql
-- 1) Rewrite the query as a range. Usually the right answer
SELECT count(*) FROM events
WHERE created_at >= DATE '2026-12-01'
  AND created_at <  DATE '2026-12-02';
```

```sql
-- 2) Only when the query cannot change: an expression index
CREATE INDEX CONCURRENTLY events_day_idx ON events ((created_at::date));
```

An expression index puts an expression where a column would go, and it has to be **exactly** the expression in the query. `created_at::date` and `DATE(created_at)` are the same expression, but `date_trunc('day', created_at)` is a different one and will not substitute. This is the tool for SQL that an ORM or legacy query generates and you cannot touch.

Case-insensitive lookups are the same family.

```sql
CREATE UNIQUE INDEX CONCURRENTLY users_email_lower_idx ON users (lower(email));

SELECT id FROM users WHERE lower(email) = lower($1);
```

There is a leak here that shows up often. If even one code path queries `WHERE email = $1`, that path cannot use this index. And if the application already normalizes email to lowercase when writing, you do not need `lower(email)` at all; a plain unique index on the column is enough. **Build an expression index only when the expression is needed for reading, not because of how you store data.**

The cost of an expression index is on writes. As the manual states, the expression is computed on every insert and every non-HOT update. Keep it only where reads far outnumber writes.

Prefix search has its own trap. Unless the database uses the C locale, a B-Tree index with the default collation cannot serve `LIKE 'kim%'`.

```sql
-- Prefix search when the locale is not C
CREATE INDEX CONCURRENTLY users_email_pattern_idx ON users (email text_pattern_ops);
```

That index serves `LIKE` but not range comparisons such as `<` and `>=`. If you need both, you need both indexes (equality works with either). Using the C locale is also an option, but it changes sort results, so it is not something you flip per table casually.

### 1.3 When an index replaces the sort

If `ORDER BY` matches the index order, the sort disappears, and with a `LIMIT` the scan reads only the first rows and stops. "Matches" has two conditions.

- Column order and direction must line up **from the front**. An index on `(created_at DESC, id DESC)` satisfies `ORDER BY created_at DESC, id DESC` and also `ORDER BY created_at DESC` alone (trailing columns can be dropped), but never `ORDER BY id DESC` alone.
- **NULL ordering** has to match too. PostgreSQL defaults are `NULLS LAST` for `ASC` and `NULLS FIRST` for `DESC`. So `ORDER BY created_at DESC` matches an index on `(created_at DESC)`, while `ORDER BY created_at DESC NULLS LAST` needs `(created_at DESC NULLS LAST)`.

When directions are mixed per column (`created_at DESC, id ASC`), the index has to be built with exactly that combination, which then serves fewer other queries. That combination comes up constantly in cursor pagination; the details are in [Cursor-Based Pagination in Practice](/en/posts/cursor-pagination-design/).

## 2. Covering indexes and HOT — the price of INCLUDE

### 2.1 Cutting heap access with INCLUDE

Even after an index finds the rows, any column the query returns that is not in the index forces a heap read per row. `INCLUDE` stores those columns in the leaf entries.

```sql
CREATE INDEX CONCURRENTLY orders_user_recent_idx
  ON orders (user_id, created_at DESC)
  INCLUDE (status, total_amount);
```

```sql
SELECT status, total_amount, created_at
FROM orders
WHERE user_id = 42
ORDER BY created_at DESC
LIMIT 20;
```

This query now finishes as an `Index Only Scan`. A few properties matter.

- `INCLUDE` columns are **not search keys.** You cannot filter on them (`WHERE status = 'PAID'`) and they take no part in ordering. Searching is still done by `(user_id, created_at)`.
- They are stored only in leaf entries and are trimmed from the upper levels used for navigation. So you add payload without widening the key path.
- They work with `UNIQUE` constraints, where uniqueness still applies only to the key columns.

```sql
-- When lookups by email mostly return just the id
ALTER TABLE users
  ADD CONSTRAINT users_email_key UNIQUE (email) INCLUDE (id);
```

The price is space. Leaf entries get wider, so fewer of them fit in cache. Choose columns by "does this query run often, are there few columns, are the values small". Including a large `text` column, or a whole `jsonb`, is usually a loss.

### 2.2 Why an Index Only Scan still reports Heap Fetches

The name does not mean "never reads the heap". Index entries carry no MVCC visibility information. The scan must confirm that a row found in the index is visible to the current transaction, and doing that check in the heap means reading the heap.

**The visibility map** exists to avoid that. PostgreSQL keeps two bits per heap page: one `ALL_VISIBLE` (every tuple on the page is visible to all transactions) and one `ALL_FROZEN`. If the bit is set, the scan skips the heap.

The catch is that **only VACUUM sets these bits, and any operation that modifies a page clears them.** A page touched by even one `INSERT`, `UPDATE` or `DELETE` is not `ALL_VISIBLE` until vacuum runs again. So on a table you just bulk-updated, an `Index Only Scan` is effectively no better than an `Index Scan`.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT status, total_amount FROM orders
WHERE user_id = 42
ORDER BY created_at DESC
LIMIT 20;
```

```
Index Only Scan using orders_user_recent_idx on orders
  (cost=0.43..412.10 rows=18 width=24) (actual time=0.031..0.208 rows=20 loops=1)
  Index Cond: (user_id = 42)
  Heap Fetches: 412
  Buffers: shared hit=19
```

Twenty rows returned, 412 heap visits. Everything was in the index, too. When that number is large, `Index Only Scan` is a label, not a benefit.

Checking and responding:

```sql
-- all-visible ratio by page
SELECT * FROM pg_visibility_map_summary('orders');

-- vacuum this table more often
ALTER TABLE orders SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_insert_scale_factor = 0.02
);

VACUUM (ANALYZE) orders;
```

```mermaid
flowchart TB
  Q["Columns the query uses"] --> A{"All in the index,<br/>keys or INCLUDE"}
  A -->|"No"| N1["Index Scan<br/>read columns from heap per row"]
  A -->|"Yes"| B{"Heap page is<br/>ALL_VISIBLE"}
  B -->|"No"| N2["Heap Fetches rise<br/>heap visited anyway"]
  B -->|"Yes"| N3["Index Only Scan<br/>no heap access"]
```

An easily missed cause is a long-lived transaction. A session sitting in `idle in transaction` holds a snapshot, and vacuum cannot mark its pages `ALL_VISIBLE`. If `Heap Fetches` will not come down however good your index is, look at transaction boundaries rather than the index. It is the same root as the lock-queue discussion in [Zero-Downtime Schema Migrations](/en/posts/zero-downtime-schema-migration/).

### 2.3 The moment INCLUDE breaks HOT

Under MVCC an `UPDATE` creates a new row version. If new index entries are also required the cost is significant, and **HOT (heap-only tuples)** is the optimization that avoids it. HOT needs two conditions.

- No index references a column that was modified.
- There is free space on the same page for the new version.

What matters here is the scope of "references". The manual says the update must not modify "any columns referenced by the table's indexes, not including summarizing indexes", and the decision code works the same way. **Columns in `INCLUDE` and columns used in a partial index's `WHERE` predicate both count as referenced.** The value is inside the index tuple, so when it changes the entry has to change.

```sql
-- updated_at changes on almost every UPDATE
CREATE INDEX CONCURRENTLY orders_user_notes_idx
  ON orders (user_id) INCLUDE (updated_at, memo);
```

From the moment this index exists, every `UPDATE` on `orders` that touches `updated_at` cannot be HOT. Each row fix appends an entry to the index leaf, and each entry lives until vacuum removes it. This is usually where a slowed batch job comes from.

How much HOT you are getting is visible in a statistics view.

```sql
SELECT relname, n_tup_upd, n_tup_hot_upd,
       round(100.0 * n_tup_hot_upd / greatest(n_tup_upd, 1), 1) AS hot_pct
FROM pg_stat_user_tables
WHERE relname = 'orders';
```

If `hot_pct` suddenly dropped, you probably added an index around then. To find the culprit index, look for the frequently updated columns in `pg_index.indkey`, `pg_index.indnatts` (keys plus INCLUDE), `pg_index.indexprs` and `pg_index.indpred`.

The knob for more HOT headroom is `fillfactor`. Leaving pages not entirely full raises the chance the new version lands on the same page.

```sql
ALTER TABLE orders SET (fillfactor = 90);
```

Two caveats. `fillfactor` applies to newly written pages, so existing pages need a rewrite (`VACUUM FULL` or `REPACK`) before it takes effect. And emptier pages mean more pages for the same rows, which hurts sequential scans and cache efficiency. Use it narrowly, on heavily updated tables (job status, work queues).

So the rule is one line: **do not put frequently updated columns in `INCLUDE`.** If a read really needs that column, the alternatives are: (1) leave it out and accept the heap fetches, (2) lower `fillfactor` for more HOT room, (3) move the volatile column into a separate table.

## 3. Partial indexes — only when the condition fits

A partial index indexes a subset of rows. The gains come in three directions: the index is smaller, writes and vacuum skip rows it does not cover, and the same size buys a more precise search.

```sql
CREATE INDEX CONCURRENTLY jobs_pending_idx
  ON jobs (run_at)
  WHERE status IN ('PENDING', 'FAILED')
    AND deleted_at IS NULL;
```

A typical job queue. The `jobs` table has tens of millions of rows but polling only ever looks at the few thousand not yet finished. A full index must carry all tens of millions of rows to find those few thousand; this index carries only the rows that matter.

There is one condition. **The query's `WHERE` must imply the index predicate** for the planner to consider it. As the manual puts it, the system must be able to recognize that the query's WHERE condition mathematically implies the index predicate, and PostgreSQL has no sophisticated theorem prover. Write the predicate slightly differently and the index is silently ignored.

```sql
-- Uses the index: status = 'PENDING' implies status IN (...)
SELECT id FROM jobs
WHERE status = 'PENDING' AND deleted_at IS NULL
ORDER BY run_at
LIMIT 50;

-- Does not: the deleted_at condition is missing
SELECT id FROM jobs
WHERE status = 'PENDING'
ORDER BY run_at
LIMIT 50;
```

There is one more trap that bites in practice. **A value passed as a parameter cannot imply the predicate.**

```sql
-- prepared statement, status = $1
-- whatever $1 is, it cannot be said to imply status IN ('PENDING','FAILED')
```

Drivers like JDBC switch a server-side prepared statement to a generic plan after a few executions. The first executions may use a plan with the constant substituted, which uses the partial index; after the switch to a generic plan the index is missed. If latency steps up at some point and stays there, suspect this path. The fix is to use a literal, or, if really needed, `plan_cache_mode = force_custom_plan` for that session.

Another use of partial indexes is **soft delete plus uniqueness**: keeping deleted rows out of a uniqueness check.

```sql
CREATE UNIQUE INDEX CONCURRENTLY users_active_email_key
  ON users (lower(email))
  WHERE deleted_at IS NULL;
```

Emails of users who left can be reused, while live users still cannot collide.

The price is updates to the predicate column. When a column in the predicate changes, a row enters or leaves the index, and that update cannot be HOT (section 2.3). A job queue moving `PENDING → RUNNING → DONE` is fine, a few changes per row. Put a column updated thousands of times a second in the predicate and the index becomes the bottleneck.

## 4. GIN — the write cost of an inverted index, and fastupdate

GIN extracts many keys from one value and builds inverted lists. It is the index for types holding several items per value: `jsonb`, arrays, full-text search. A B-Tree deals in the order of values; GIN deals in the presence of items.

### 4.1 jsonb_ops and jsonb_path_ops

There are two GIN operator classes for `jsonb`, and the default is `jsonb_ops`.

| | `jsonb_ops` (default) | `jsonb_path_ops` |
|---|---|---|
| Supported operators | `?`, `?|`, `?&`, `@>`, `@?`, `@@` | `@>`, `@?`, `@@` |
| Index items | one per key and per value | one hash per key path plus value |
| Index size | larger | smaller |
| Key existence check | possible | not possible |
| Empty structure `{"a": {}}` | creates items | creates no items |

The reason `jsonb_path_ops` is smaller and faster is simple. Indexing `{"foo": {"bar": "baz"}}`, `jsonb_ops` makes three items (`foo`, `bar`, `baz`), while `jsonb_path_ops` makes one hash item covering all three. Containment searches (`@>`) become far more precise.

```sql
CREATE INDEX CONCURRENTLY events_payload_idx
  ON events USING GIN (payload jsonb_path_ops);

SELECT id, created_at FROM events
WHERE payload @> '{"type": "order.created", "channel": "web"}';
```

What you lose: the `?` operator that only checks key existence, and searches for empty structures with no values. The latter has no index items at all, so it becomes a full index scan. If your application makes those queries, use `jsonb_ops`, or lift key presence into its own column with a B-Tree index.

### 4.2 The latency swings a pending list creates

GIN's real cost is on writes. One row yields several keys, and each key produces index items. So PostgreSQL defaults to **`fastupdate = on`**, collecting new items in an unsorted temporary list (the **pending list**) instead of inserting into the main structure directly.

```mermaid
flowchart TB
  I["INSERT / UPDATE"] --> P["Append to the pending list<br/>an unsorted temporary list"]
  P --> T{"Over 4 MB, or<br/>vacuum·autoanalyze·gin_clean_pending_list"}
  T -->|"No"| R["Reads scan the pending list too<br/>slightly slower but predictable"]
  T -->|"Yes"| M["Bulk merge into the main structure<br/>one query pays for the merge"]
```

That structure costs twice.

- While items sit in the pending list, **reads must scan that list too.** The larger the index, the worse it gets.
- When the list exceeds `gin_pending_list_limit` (default **4 MB**) a merge happens, and it can run **in the foreground query that was inserting**, not in the background. That one query jumps by tens to hundreds of milliseconds.

The result is bimodal latency: fast most of the time, slow every time a threshold is crossed. If only p99 spikes during write-heavy windows, suspect this.

```sql
-- Latency-sensitive table: do not use the pending list
ALTER INDEX events_payload_idx SET (fastupdate = off);
SELECT gin_clean_pending_list('events_payload_idx');   -- flush what is left

-- Or raise the threshold so foreground merges happen less often
ALTER INDEX events_payload_idx SET (gin_pending_list_limit = '16MB');
```

Caveats. Turning `fastupdate` off only stops **future** inserts from using the pending list; items already there stay. Run `VACUUM` or `gin_clean_pending_list()` once after turning it off. And turning it off raises the per-insert cost. On a table with very high write volume, running autovacuum more aggressively so merges happen in the background is often better than turning it off.

PostgreSQL 18 can build GIN indexes in parallel. If the initial build on a large JSONB column was the painful part, that version changes the experience.

### 4.3 When not to choose GIN

- **Write-dominated workloads.** On an events table taking thousands of inserts a second, GIN maintenance outweighs the search benefit. Index only recent data (partial index) and detach older data into partitions.
- **When you need sorted output.** GIN provides no ordering; you get a separate B-Tree or a sort step.
- **When selectivity is low.** If nearly every row has the same key, GIN removes nothing.
- **`LIKE '%word%'` search.** That is `pg_trgm` with `gin_trgm_ops`, not GIN on the column itself.

## 5. BRIN — a bet on physical order

BRIN (Block Range Index) does not point at rows. It stores, for each **block range** of a few pages, only the minimum and maximum of the values in that range. The index becomes tiny relative to the table, and in exchange its accuracy depends entirely on physical layout.

```sql
CREATE INDEX CONCURRENTLY events_created_brin
  ON events USING BRIN (created_at)
  WITH (pages_per_range = 32, autosummarize = on);
```

`pages_per_range` defaults to **128**. Smaller values make summaries denser so more ranges can be skipped, at the cost of a larger index; larger values shrink the index but widen each range and reduce skipping. At 8KB pages, 128 pages is about 1MB per summary.

`autosummarize` defaults to **off**. A new page range has no summary until vacuum runs, and ranges without a summary do not filter anything. Either enable automatic summarization or summarize on a schedule.

```sql
SELECT brin_summarize_new_values('events_created_brin');
```

### 5.1 The price of a summary index: lossy recheck

BRIN is **lossy**. The summary only tells you "this range may contain matching values", and the actual rows must be checked. So plans show `Recheck Cond`, `Rows Removed by Index Recheck` and `Heap Blocks: lossy=...`.

```
Bitmap Heap Scan on events
  Recheck Cond: ((created_at >= '2026-12-01'::date) AND (created_at < '2026-12-02'::date))
  Rows Removed by Index Recheck: 2431
  Heap Blocks: lossy=38
  Buffers: shared hit=41 read=312
```

`Rows Removed by Index Recheck` is not a fault; it is how BRIN works. The problem is when the number reaches **hundreds of thousands**. Then the index is not doing its job and is effectively slower than a sequential scan.

### 5.2 When correlation collapses

BRIN rests on one assumption: the order of values should resemble their physical order. That correlation is a number in the statistics view.

```sql
SELECT attname, correlation
FROM pg_stats
WHERE schemaname = 'public' AND tablename = 'events' AND attname = 'created_at';
```

`correlation` runs from -1 to 1, and near 1 means values were stored in physical order. As a working rule, **an absolute value of 0.9 or more** suits BRIN well, and below 0.5 BRIN is nearly useless.

```mermaid
flowchart TB
  B["BRIN index"] --> C{"pg_stats.correlation<br/>absolute value 0.9 or more"}
  C -->|"Yes"| D["Accurate range summaries<br/>few blocks read"]
  C -->|"No"| E["Ranges overlap<br/>lossy recheck explodes"]
  E --> F["Response<br/>CLUSTER·REPACK or a different index"]
```

The classic way to break correlation is a backfill. `UPDATE` an old row and MVCC writes the new version at the end of the heap while the index value stays at the old position. After a few bulk backfills the timestamp values are scattered across the table and every range's min and max overlap.

Three options at that point.

- **Restore physical order.** `CLUSTER` rewrites the table in order, and from PostgreSQL 19 `REPACK (CONCURRENTLY)` does the same without blocking reads or writes. The procedure is in [PostgreSQL 19 — From REPACK to pg_plan_advice](/en/posts/postgresql-19/).
- **Throw away and rebuild summaries.** `brin_desummarize_range()` drops the summary of a range whose values changed a lot so it gets summarized again.
- **Give up on BRIN.** For a heavily updated table, B-Tree is right.

One good property of BRIN is that it **does not block HOT**. Summary indexes are exempt from the HOT decision, so updates stay HOT even when the value changes (section 2.3). That is part of why BRIN suits write-heavy append-only tables.

The fit is clear. Logs, events and metrics tables where rows are barely deleted and pile up in time order, at hundreds of millions of rows, queried by time range. Do not use it on tables with random UUID primary keys (correlation ≈ 0) or on heavily updated tables. Time-ordered keys like UUIDv7 correlate well and suit BRIN nicely.

### 5.3 Choosing at a glance

| Goal | Index | What to check |
|---|---|---|
| Equality, range, sort, uniqueness | B-Tree | Column order (ESR), is the expression used as written |
| Return a few extra columns | B-Tree + `INCLUDE` | Is that column updated often (HOT) |
| Only some rows, fast | Partial index | Does the query imply the predicate, is it parameterized |
| JSONB, arrays, full-text | GIN | Write volume, pending list, no ordering |
| Large append-only time series | BRIN | `pg_stats.correlation` |

## 6. Reading EXPLAIN (ANALYZE, BUFFERS)

### 6.1 What to look at first

Every decision above is verified in the plan. Knowing the version differences helps.

- From PostgreSQL **18, `EXPLAIN ANALYZE` includes `BUFFERS` automatically.** On 13–17 you must ask for it: `EXPLAIN (ANALYZE, BUFFERS)`.
- PostgreSQL **19** added the `IO` option. `EXPLAIN (ANALYZE, IO)` shows the prefetch queue (average and maximum distance, capacity) and issued I/O requests (total, average size, number of waits, average concurrency). It works only with `ANALYZE` and is off by default.

Read a plan in this order.

1. **Find the node with the most time.** Not the top of the tree, the node whose `actual time` adds up highest.
2. **Compare estimated and actual rows.** `rows=18` against `actual rows=20000` means the planner is wrong about the data, and the join or scan method may be wrong because of it.
3. **Look at `Rows Removed by Filter`.** Many rows discarded after the index found them means a condition is missing from the index.
4. **Look at `Heap Fetches`, `Rows Removed by Index Recheck`, `Heap Blocks: lossy`.** These are the section 2.2 and 5.1 problems.
5. **Compare `shared hit + shared read`.** This total is more stable than milliseconds; times vary several-fold between cold and warm cache while block counts do not.
6. **Check `temp read` / `temp written`.** Non-zero means a sort or hash spilled to disk. Look at `work_mem`.

Plans for `UPDATE`, `DELETE` and `INSERT` are read the same way. To measure without changing data, wrap it in a transaction.

```sql
BEGIN;
EXPLAIN (ANALYZE, BUFFERS)
UPDATE orders SET status = 'PAID' WHERE id = 42;
ROLLBACK;
```

In production, `auto_explain` logging plans for slow queries is better; for problems hard to reproduce, the plan at that moment is the only clue.

### 6.2 Unused indexes and bloat

Indexes are not free. Every `INSERT` and every non-HOT `UPDATE` pays maintenance. So check periodically whether the indexes you built are used.

```sql
SELECT schemaname, relname, indexrelname, idx_scan,
       pg_size_pretty(pg_relation_size(indexrelid)) AS size
FROM pg_stat_user_indexes
WHERE idx_scan = 0
ORDER BY pg_relation_size(indexrelid) DESC;
```

Do not drop on `idx_scan = 0` alone. Check three things first.

- **When were the statistics reset.** See `pg_stat_database.stats_reset`. Right after a reset the observation window is short.
- **Does the index back a constraint.** `UNIQUE` and `PRIMARY KEY` indexes enforce uniqueness even with zero scans. Never drop those.
- **Does a rarely run query use it.** A monthly batch means the window must be at least a month.

Duplicate indexes also accumulate: the same columns in a different order, or several indexes sharing a leading column.

```sql
SELECT indexrelid::regclass AS index,
       indkey::int2[] AS columns,
       indnkeyatts AS key_columns
FROM pg_index
WHERE indrelid = 'orders'::regclass
ORDER BY indkey::int2[];
```

An index whose leading columns are a prefix of another can often be absorbed. With both `(user_id)` and `(user_id, created_at DESC)`, the former is redundant.

A bloated index only grows bigger and scans slower. Rebuild it online.

```sql
REINDEX INDEX CONCURRENTLY orders_user_created_idx;
```

`REINDEX INDEX CONCURRENTLY` exists since PostgreSQL 12, and on PostgreSQL 19 `REPACK (CONCURRENTLY)` can compact table and indexes together. When dropping, use `DROP INDEX CONCURRENTLY`, but an index backing a `UNIQUE` or `PRIMARY KEY` constraint has to go through `ALTER TABLE ... DROP CONSTRAINT`, and indexes on partitioned tables cannot use it. The procedure is in [Zero-Downtime Schema Migrations](/en/posts/zero-downtime-schema-migration/).

## 7. Wrapping up — an index creates options

1. **Set column order by ESR.** Equality, then sort, then range. Order among equality columns barely matters, and putting sort or range columns first pushes later conditions into a `Filter`. PG 18's skip scan is a safety net, not a design principle.
2. **For a column wrapped in a function, fix the query first.** If a range condition works, there is no reason to build an index. An expression index only works when the expression matches exactly, and it recomputes the expression on every write.
3. **`INCLUDE` serves reads, and putting updated columns in it breaks HOT.** `INCLUDE` columns and partial predicate columns both count in the HOT decision. Watch `n_tup_hot_upd` and use `fillfactor` for room when needed.
4. **An `Index Only Scan` only pays off when `Heap Fetches` approaches zero.** Only VACUUM sets visibility-map bits and any page modification clears them. With a long-lived transaction open, no index design can help.
5. **A partial index needs its predicate present in the query.** Parameters cannot imply a predicate, so the index can disappear when the plan turns generic.
6. **Count the write cost before choosing GIN.** The `fastupdate` pending list affects both reads and latency, and crossing `gin_pending_list_limit` (4 MB) pulls a foreground merge into a query. Turn it off where latency matters; on write-heavy tables, push merges into the background.
7. **BRIN is a bet on correlation.** It works while `pg_stats.correlation` stays near ±0.9, and a backfill that breaks order sends `Rows Removed by Index Recheck` through the roof. It never blocks HOT, which is a real advantage.
8. **Verify what you built with EXPLAIN and the statistics views.** Compare block counts, review `idx_scan` and duplicates periodically, and clean bloat with `REINDEX ... CONCURRENTLY`.

An index is not a thing that makes queries fast; it is a thing that gives the planner **options**. Good options do nothing if the planner will not take them, and taking them costs something on the write side. That is why the work after creating an index collapses into one sentence: **check with EXPLAIN that the option is actually used, and check with statistics that the write cost is affordable.** Do both and an index buys exactly as much performance as you need, not as much as you added.
