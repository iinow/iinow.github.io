---
layout: post
title: "ClickHouse in Production: MergeTree ORDER BY, ReplacingMergeTree, Materialized Views, and Postgres CDC"
summary: "Designing ClickHouse on 26.8 LTS: MergeTree ORDER BY and partitions, ReplacingMergeTree and FINAL, materialized views, async inserts, and Postgres CDC."
image: /img/og/clickhouse-olap-production-design-en.png
image_alt: "ClickHouse in Production: MergeTree ORDER BY, ReplacingMergeTree, Materialized Views, and Postgres CDC"
category: Dev
lang: en
ref: clickhouse-olap-production-design
permalink: /en/posts/clickhouse-olap-production-design/
---

<dl class="facts">
  <div><dt>Stable</dt><dd class="long">26.12.4</dd></div>
  <div><dt>LTS</dt><dd class="long">26.8.73</dd></div>
  <div><dt>Granule</dt><dd class="long">8,192 rows</dd></div>
  <div><dt>Exact reads</dt><dd class="long">FINAL</dd></div>
</dl>

ClickHouse is not an OLTP database that updates rows in place. It is an OLAP database that stores immutable **parts** sorted column by column and merges them in the background. In PostgreSQL you add an index and run `UPDATE`; in ClickHouse the same request has to be solved with four design decisions: the table engine, the sorting key, the partition key, and the ingestion path. Get those wrong and a modest amount of data brings `Too many parts`, a `FINAL` dashboard scans the whole table, and rows replicated by CDC still show up twice behind `FINAL`.

As of December 22, 2026, the latest stable release is `v26.12.4.14-stable` and the long-term support release is `v26.8.73.10-lts`. The 26.8 LTS line shipped on August 27, 2026, and it is the baseline for this article. Alongside it, we cover what 26.11 turned on by default — the cost-based JOIN optimizer, `INSERT ... RETURNING`, and the Vortex format — and the 26.8 changes that alter behavior on upgrade, such as `max_insert_threads = auto` and atomic `POPULATE`.

This article walks through six areas of design you should settle before production.

1. How ClickHouse differs from OLTP — immutable parts and background merges, and what changed in 26.8 LTS, 26.11, and 26.12
2. MergeTree `ORDER BY`, `PRIMARY KEY`, and `PARTITION BY` design principles
3. `ReplacingMergeTree`, `FINAL`, and soft deletes in practice
4. Materialized views — incremental vs refreshable, and `Summing`/`AggregatingMergeTree`
5. Ingestion strategy — batch inserts, `async_insert`, Kafka, and Postgres CDC
6. Troubleshooting — `Too many parts`, `EXPLAIN ESTIMATE`, `system.parts`, and a checklist

## 1. How ClickHouse Differs from OLTP, and What Changed in 26.8 LTS / 26.11–26.12

### 1.1 Immutable parts, granules, and background merges

A `MergeTree`-family table writes a new part to disk for every `INSERT`. Rows inside a part are sorted by `ORDER BY`, and the part is divided into **granules** of `index_granularity` rows (8,192 by default). The primary index is **sparse**: it records one mark per granule, not per row, so the index of a table with billions of rows still fits in memory. The price is that a read can scan up to two extra granules beyond the range it needs.

Background merges combine parts into larger ones. Merges are asynchronous and have no guaranteed completion time, so anything a merge does for you — such as deduplicating a `ReplacingMergeTree` — is only eventually consistent. Partitions, meanwhile, are both a data-management unit and a merge boundary: parts in different partitions are never merged, so fine-grained partitions make parts pile up inside each partition.

```mermaid
flowchart TD
  A["INSERT block<br/>sorted by sorting key"] --> B["New part<br/>written to disk"]
  B --> C["Background merge<br/>within one partition only"]
  C --> D["Larger part<br/>granules of 8,192 rows"]
  D --> E["SELECT<br/>sparse index skips granules"]
  B -.-> F["Incremental MV trigger<br/>transforms new blocks only"]
  F --> G["Target table<br/>Summing · AggregatingMergeTree"]
```

### 1.2 26.8 LTS — behavior changes to check before upgrading

26.8 is an LTS, so production clusters will sit on it for a while. Default changes and backward-incompatible items matter more than new features.

| Change | Detail | Operational impact |
|---|---|---|
| `max_insert_threads` default | `1` → `auto` (server CPU cores, reduced under memory pressure) | `INSERT SELECT` and eligible plain `INSERT`s are parallelized. The number of parts and row order can change; for the old behavior set `max_insert_threads = 1` or `compatibility` below 26.8 |
| Atomic `POPULATE` | `CREATE MATERIALIZED VIEW ... POPULATE` now takes a brief exclusive lock on the source and captures the subscription and snapshot together (`materialized_views_populate_atomically = 1` by default) | Concurrent `INSERT`s on the same server are delivered exactly once. This is local insert-path atomicity only; other replicas and `Distributed` paths are outside the cut. `POPULATE` together with `TO` is now allowed |
| `run_query_in_background` | With `SETTINGS run_query_in_background = 1`, the server returns an empty result immediately and runs to completion even if the connection drops | For long `INSERT ... SELECT`, `CREATE TABLE ... AS SELECT`, and `POPULATE` work. The result is discarded; track the `query_id` in `system.processes` and `system.query_log` |
| Adaptive parallel `GROUP BY` | `enable_adaptive_aggregator` is on by default. Each thread freezes its hash table at a threshold and routes rare keys into buckets to aggregate once | Blends the merging and splitting strategies with data distribution. A fused GROUP BY + ORDER BY + LIMIT optimization comes with it |
| Packed string aggregation keys | `enable_packed_string_keys_in_aggregation` on by default: a single `String` key uses a 16-byte packed reference with up to 11 bytes inline | Faster for most workloads, though the legacy method can win for very few distinct keys longer than 11 bytes |
| Column statistics on insert | Small tables materialize statistics during `INSERT` (`materialize_statistics_on_insert_max_table_size` default 25 GiB) | The cost-based join optimizer gets accurate estimates for freshly loaded dimension tables right away |
| IEJoin | `ie_join` added to `join_algorithm`; joins with two inequality conditions use a sort-based algorithm instead of a filtered CROSS JOIN | Release material shows a 200K × 200K interval join dropping from 112s to 1.06s |
| `X-ClickHouse-Format` | This header now overrides the `FORMAT` clause in the query | Can affect HTTP proxies and tools that force an output format |
| Unquoted numeric `DateTime` in `JSONEachRow` | Interpreted as a Unix timestamp | Previously an integer fed to `DateTime64` was read as a raw scaled value and showed up around 1970. Quoted strings and ClickHouse's own output are unaffected |
| `AggregatingMergeTree` schema check | Columns that are neither in the sorting key nor aggregate states (`AggregateFunction`, `SimpleAggregateFunction`) are rejected at creation | Such columns were silently collapsed to an arbitrary value during merges, producing wrong results. Restore with `allow_dimensions_outside_sorting_key = 1` |
| Unified insert deduplication hash | Synchronous and asynchronous inserts share one hash; the server refuses to start if `insert_deduplication_version` is a legacy value | The docs describe a `compatible_double_hashes` step for rolling upgrades |

### 1.3 26.11 and 26.12 — a cost-based join optimizer and `INSERT ... RETURNING`

26.11 turned on the cost-based join order optimizer by default. It uses a dynamic-programming algorithm called DPsub to compare join trees for up to 10 tables and falls back to the greedy approach beyond that. It also reorders `LEFT`, `RIGHT`, `FULL`, `SEMI`, and `ANTI` joins where the result does not change, guarded by a conflict detector. The same release added `INSERT ... RETURNING`, which runs a SELECT over the incoming batch — including values produced by `DEFAULT` and `MATERIALIZED` expressions — and returns the result in the same query. Inside `RETURNING`, `FROM table` refers to the incoming batch, not the existing table contents. Vortex reading and writing also arrived in this release.

The latest patches per line as of December 22:

| Line | Latest release | Note |
|---|---|---|
| 26.12 | `v26.12.4.14-stable` (2026-12-22) | Latest stable |
| 26.11 | `v26.11.28.15-stable` (2026-12-22) | Cost-based join optimizer, `INSERT ... RETURNING`, Vortex |
| 26.10 | `v26.10.38.16-stable` (2026-12-22) | Stable line |
| 26.8 | `v26.8.73.10-lts` (2026-12-22) | 26.8 LTS first shipped 2026-08-27. Baseline for this article |
| 26.3 | `v26.3.83.10-lts` (2026-12-22) | Previous LTS line |

## 2. MergeTree `ORDER BY`, `PRIMARY KEY`, and `PARTITION BY` Design Principles

### 2.1 The sparse index binary-searches the leading column

The primary index stores the first row value of each granule. With `ORDER BY (tenant_id, event_time, event_id)`, each index entry is the leading `(tenant_id, event_time, event_id)` tuple of a granule. For a multi-column key, ClickHouse binary-searches the first column and then narrows the matching range for later columns with a generic exclusion search. So:

- **Put low-cardinality columns first.** A column with few distinct values, like `tenant_id` or `status`, keeps equal values contiguous so whole ranges can be skipped, and it compresses better. A unique `event_id` at the front gives little to skip because every value appears once.
- **The columns your queries filter on must be at the front.** `WHERE tenant_id = ...` prunes quickly through the first column; `WHERE event_time = ...` alone barely uses the index.
- **Append the column that uniquely identifies a row at the end.** A PostgreSQL primary key `id` usually goes at the end as a suffix. Columns after the first skip less than the first.
- A long sorting key hurts insert performance and memory, but adding columns to the key does not by itself slow down SELECT. Keep only what earns its place.
- The docs strongly discourage `Nullable` in the key (it needs `allow_nullable_key`, and NULL sorts last via `NULLS_LAST`). `ORDER BY tuple()` creates a table with no key, which throws away sorting and indexing benefits.

You can specify `PRIMARY KEY` separately from `ORDER BY`: `ORDER BY` is the in-part sort order and index basis, and `PRIMARY KEY` is how much of the index entry to keep. Usually they are the same. If you make them different, also check how `FINAL` behaves on `ReplacingMergeTree` (section 3.4).

### 2.2 `PARTITION BY` is a data-management tool, not a query accelerator

The docs are explicit: "Partitioning is primarily a data management technique, not a query optimization tool: to speed up queries, rely on the ORDER BY expression first." In most cases you do not need a partition key, and if you do, generally not more granular than by month. Partitions earn their keep in a few places:

- Retention and TTL: drop an old period with `ALTER TABLE ... DROP PARTITION`, or let TTL drop whole parts.
- `FINAL` merge scope on `ReplacingMergeTree`: when the partition key is inside the sorting key, deduplication happens per partition, and a partition already merged into one part is read without `FINAL` work (section 3.4).
- Backup and movement: `FREEZE` parts per partition or move them between disks and volumes.

What not to do is clear. Partitioning by `tenant_id`, `user_id`, or `request_id` explodes the number of partitions, and because parts merge only within a partition, the part count crosses the threshold into `Too many parts`. With many tenants, make the tenant the first `ORDER BY` column and split tables or databases when you need real isolation. There is no `ALTER` that changes a partition key, so choose it carefully up front; changing it later means creating a new table and copying.

### 2.3 A production DDL example

An event log with 90-day retention:

```sql
CREATE TABLE events
(
    tenant_id      UInt32,
    event_time     DateTime64(3, 'UTC'),
    event_type     LowCardinality(String),
    event_id       UInt64 CODEC(Delta, ZSTD),
    user_id        UInt64,
    payload        JSON
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (tenant_id, toDate(event_time), event_type, event_id)
TTL toDateTime(event_time) + INTERVAL 90 DAY DELETE
SETTINGS index_granularity = 8192;
```

- `tenant_id` leads. Most queries filter by tenant, and each tenant has enough data for long runs of equal values.
- `toDate(event_time)` serves date filters and compression, and `event_type` is the low-cardinality second filter. `event_id` at the end makes rows unique.
- The partition key `toYYYYMM(event_time)` derives from a column in the sorting key, so versions of the same row never land in different partitions. That matters especially for `ReplacingMergeTree`.
- The TTL `DELETE` rule removes rows older than 90 days in the background. If you want to drop whole periods, consider `TTL ... TO DISK` or dropping partitions.

```mermaid
flowchart TD
  A["Most-filtered columns first<br/>low cardinality to high"] --> B["Append the column that<br/>uniquely identifies a row"]
  B --> C{"ReplacingMergeTree?"}
  C -->|"Yes"| D["Sorting-key columns immutable<br/>partition key inside sorting key"]
  C -->|"No"| E["Settle the key by<br/>filters and compression"]
  D --> F["PARTITION BY monthly<br/>for TTL and part management"]
  E --> F
```

## 3. `ReplacingMergeTree`, `FINAL`, and Soft Deletes in Practice

### 3.1 `ORDER BY` decides identity and `ver` picks the winner

`ReplacingMergeTree` collapses rows with the same `ORDER BY` values. Identity is defined by `ORDER BY`, not `PRIMARY KEY`. With a version column `ver`, a merge keeps the row with the highest `ver`; ties keep the last inserted row. Without `ver`, the last inserted row wins.

An `is_deleted` column turns it into a soft-delete table. In `ReplacingMergeTree(ver, is_deleted)`, a latest-version row with `is_deleted = 1` means deleted, and `FINAL` hides it. Note that **merges do not remove deleted rows**: the tombstone stays so that a later insert with a lower version still sees the deletion. To actually remove tombstones, enable `allow_experimental_replacing_merge_with_cleanup = 1` and run `OPTIMIZE TABLE ... FINAL CLEANUP`, or let all parts of a partition exceed `min_age_to_force_merge_seconds` with the automatic merge settings. The docs require that no lower versions will be inserted afterwards and that all replicas are in sync. For delete-heavy workloads (more than about 10%), the docs recommend dropping partitions or reloading instead.

One more constraint: sorting-key columns must be **immutable**. If you put a PostgreSQL primary key in the sorting key and that value changes, the new version is a different row and both versions stay. Since background merges are only eventually consistent, correct results need deduplication at query time.

### 3.2 `FINAL` vs `argMax`

There are two ways to read exact results.

- `SELECT ... FROM table FINAL WHERE ...` deduplicates and removes deletes at query time. It is simple and keeps index and partition optimizations.
- `argMax(col, ver)` aggregation groups by the key and picks the value from the highest-version row. It fits aggregations where the key filter is weak or rows are already grouped.

```sql
-- Option 1: FINAL
SELECT order_id, status, amount
FROM orders FINAL
WHERE customer_id = 42 AND is_deleted = 0;

-- Option 2: argMax
SELECT
    order_id,
    argMax(status, version) AS status,
    argMax(amount, version) AS amount
FROM orders
WHERE customer_id = 42
GROUP BY order_id
HAVING argMax(is_deleted, version) = 0;
```

Running `OPTIMIZE TABLE ... FINAL` to remove duplicates is not recommended. It reads and rewrites the whole table and gives no guarantee about versions that arrive later. Use it only for one-off work or partitions that will never change again.

### 3.3 A soft-delete DDL

```sql
CREATE TABLE orders
(
    order_id     UInt64,
    customer_id  UInt32,
    created_at   DateTime64(3, 'UTC'),
    status       LowCardinality(String),
    amount       Decimal(12, 2),
    version      UInt64,
    is_deleted   UInt8 DEFAULT 0
)
ENGINE = ReplacingMergeTree(version, is_deleted)
PARTITION BY toYYYYMM(created_at)
ORDER BY (customer_id, toYYYYMM(created_at), order_id);
```

- `customer_id` leads and `order_id`, which uniquely identifies the order, sits at the end as a suffix of the PostgreSQL primary key.
- The partition key `toYYYYMM(created_at)` is inside the sorting key. `created_at` never changes for an order, so all versions of an order live in the same partition.
- Take `version` from the source system's `updated_at`, a monotonic counter, or the CDC version. Equal versions keep the last inserted row, so a replayed insert is safe.
- Deletes insert a new version with `is_deleted = 1`. A row-by-row `DELETE FROM` creates a patch part per row and adds merge cost, so pipe CDC or application delete events into this row instead.

### 3.4 Keeping `FINAL` fast

`FINAL` is fast when the index and partition pruning shrink the data before deduplication starts. The official docs show the difference in numbers:

| Query | Parts read | Rows read | Marks |
|---|---|---|---|
| `FINAL WHERE status = 'shipped'` (not in sorting key) | 12 | 1,100,000 | 134 |
| `FINAL WHERE customer_id = 42` (leading sorting key) | 12 | 104,142 | 12 |
| `FINAL WHERE created_at >= '2026-06-01'` (partition key inside sorting key) | 2 | 172,205 | 21 |

Four rules follow.

1. **Filter on the leading sorting-key columns.** Check what is actually read with `EXPLAIN ESTIMATE`.
2. **Keep the partition key inside the sorting key.** When versions of a key cannot live in different partitions, ClickHouse prunes partitions before `FINAL` and deduplicates each partition on its own; a partition already merged into one part is read with no deduplication work. The automatic decision (`enable_automatic_decision_for_merging_across_partitions_for_final`, 26.2, on by default) looks at the **`PRIMARY KEY`, not the whole sorting key**. If you declared a `PRIMARY KEY` shorter than `ORDER BY`, the partition-key columns must be in the `PRIMARY KEY` too.
3. **Remember the post-26.3 default.** If the partition key is not in the sorting key, 26.3 makes `defer_partition_pruning_after_final = 1` the default, so `FINAL` queries do not prune partitions (versions could be in different ones). If you know versions stay in one partition, `do_not_merge_across_partitions_select_final = 1` deduplicates per partition, or `defer_partition_pruning_after_final = 0` restores pruning alone. If the assumption breaks, duplicates or stale versions show up.
4. **`query_plan_optimize_lazy_final` is off by default.** Added in 26.4, it first builds a primary-key set from matching rows and re-reads the table, which helps only when the filter is very selective (a key range or unique id). It is slower when many rows match (30–45% slower at 10–50% selectivity, up to 5× with `LIMIT 1`), so check `EXPLAIN` before turning it on.

## 4. Materialized Views — Incremental vs Refreshable

### 4.1 An incremental MV is a trigger that runs at INSERT time

An incremental materialized view in ClickHouse is not a stored snapshot like a PostgreSQL MV. It is a trigger that runs a query on each block inserted into the source table and writes the result into a **target table**. So:

- It only processes data inserted after the view was created. Historical data comes from `POPULATE` or a separate backfill.
- The target table should be an engine that can merge partial states, such as `SummingMergeTree` or `AggregatingMergeTree`.
- The `GROUP BY` columns of the aggregation must line up with the target table's `ORDER BY`. A mismatch means poor merges or wrong values.
- Patterns that filter or join the source table inside the MV run per block, so changes to a joined lookup table are not retroactively applied to old blocks.

Since 26.8, `POPULATE` takes a brief exclusive lock on the source and registers the subscription together with the snapshot of existing data, so concurrent `INSERT`s on the same server are neither missed nor duplicated. That guarantee covers the local insert path only and requires a `MergeTree`-family or `Memory` source. Rows arriving on another replica or through a `Distributed` path can still fall through, and `CREATE OR REPLACE`, `REPLACE`, and `Replicated` databases use the legacy non-atomic path. If `POPULATE` fails, the view is rolled back, but rows already inserted into the `TO` target stay, so retrying inserts them again. For an exact backfill, load into an empty target or use a deduplicating engine such as `ReplacingMergeTree`. On ClickHouse Cloud `POPULATE` is not supported, so create the view and backfill with a separate `INSERT ... SELECT`.

### 4.2 `SummingMergeTree` and `AggregatingMergeTree`

`SummingMergeTree` merges rows with the same `ORDER BY` values and sums numeric columns, which fits sums and counts. Because merges are asynchronous, queries either aggregate with `GROUP BY` again or use `FINAL`.

```sql
CREATE TABLE up_down_votes_per_day
(
    day       Date,
    up_votes  UInt32,
    down_votes UInt32
)
ENGINE = SummingMergeTree
ORDER BY day;

CREATE MATERIALIZED VIEW up_down_votes_per_day_mv TO up_down_votes_per_day AS
SELECT
    toDate(CreationDate) AS day,
    countIf(VoteTypeId = 2) AS up_votes,
    countIf(VoteTypeId = 3) AS down_votes
FROM votes
GROUP BY day;
```

`AggregatingMergeTree` stores mergeable intermediate states of any aggregate using the `-State` and `-Merge` combinators — averages, unique counts, quantiles. Aggregates whose state is simple, like `sum`, `min`, `max`, and `any`, can be stored as plain values with `SimpleAggregateFunction`.

```sql
CREATE TABLE post_stats_daily
(
    day            Date,
    post_id        UInt32,
    views          SimpleAggregateFunction(sum, UInt64),
    avg_score      AggregateFunction(avg, Float64),
    p99_score      AggregateFunction(quantile(0.99), Float64)
)
ENGINE = AggregatingMergeTree
ORDER BY (day, post_id);

CREATE MATERIALIZED VIEW post_stats_daily_mv TO post_stats_daily AS
SELECT
    toDate(CreationDate) AS day,
    PostId AS post_id,
    count() AS views,
    avgState(Score) AS avg_score,
    quantileState(0.99)(Score) AS p99_score
FROM posts
GROUP BY day, post_id;

SELECT day, sumMerge(views) AS views, avgMerge(avg_score) AS avg_score
FROM post_stats_daily
GROUP BY day;
```

In 26.8, `AggregatingMergeTree` rejects at table creation any column that is neither in the sorting key nor an aggregate state. Such a column used to collapse to an arbitrary value during merges, skewing `GROUP BY` or filters. If you really need a dimension column, put it in the sorting key or keep legacy behavior with `allow_dimensions_outside_sorting_key = 1`.

### 4.3 A refreshable MV is a periodic full recomputation

Refreshable MVs periodically recompute a result that is hard to build incrementally — complex joins, top-N, lookup tables — and write it to a table.

```sql
CREATE MATERIALIZED VIEW posts_with_links_mv
REFRESH EVERY 1 HOUR TO posts_with_links AS
SELECT ...
FROM posts
LEFT JOIN postlinks ON ...;

SELECT database, view, status,
       last_success_time, next_refresh_time, read_rows, written_rows
FROM system.view_refreshes;
```

- Set the interval with `REFRESH EVERY 1 MINUTE`; adding `APPEND` appends results instead of replacing the whole table, which gives you point-in-time snapshots.
- If the interval is shorter than the query runtime, refreshes slip or overlap. Check `last_success_time`, `next_refresh_time`, and `status` in `system.view_refreshes` before picking the interval.
- Refreshable MVs that are not coordinated through ClickHouse Keeper forget when they last refreshed, so after a server restart several can refresh at once.
- Views can depend on each other, forming a DAG where the next view runs once the previous finishes.
- If the source is something CDC cannot capture, such as a PostgreSQL view, a refreshable MV reading the `postgresql()` table function can re-read it on a schedule.

```mermaid
flowchart TD
  A{"Computed only from new blocks<br/>of a single table?"} -->|"Yes"| B["Incremental MV<br/>transform at INSERT time"]
  A -->|"No"| C{"Periodic full<br/>recomputation acceptable?"}
  C -->|"Yes"| D["Refreshable MV<br/>REFRESH EVERY ... TO"]
  C -->|"No"| E["Redesign source<br/>denormalize · adjust ORDER BY"]
  B --> F["Target table<br/>Summing · AggregatingMergeTree"]
  D --> G["Watch system.view_refreshes<br/>for success and next time"]
```

| Aspect | Incremental MV | Refreshable MV |
|---|---|---|
| Update time | At insert, per new block | On a schedule, full recompute |
| Best for | Single-table aggregation and transformation | Complex joins, top-N, lookups |
| State stored | Partial states in `Summing`/`AggregatingMergeTree` | Full result in the target table |
| Historical data | `POPULATE` or separate backfill | First refresh fills everything |
| Cost | Added to the insert path | Full source scan per refresh |
| Watch out for | Lookup changes not applied retroactively | Interval shorter than runtime causes slips |

## 5. Ingestion — Batches, `async_insert`, Kafka, and Postgres CDC

### 5.1 Batch size and idempotent retries

Every synchronous INSERT creates at least one part. The docs recommend **at least 1,000 rows, ideally 10,000–100,000 rows per batch**, and **about one INSERT per second**. Pre-sorting the batch by the sorting key lets the server skip its sort step. The Native format is the most efficient, the Java client uses RowBinary, and `JSONEachRow` costs more to parse and suits low volume or quick integration.

Retries are idempotent. ClickHouse deduplicates inserts by a hash of the whole block, so resending **the same content in the same order** inserts it once. Replicated tables keep hashes in Keeper within `replicated_deduplication_window` (default: the most recent 10,000 blocks) and `replicated_deduplication_window_seconds` (default 3,600 seconds). A plain `MergeTree` needs a positive `non_replicated_deduplication_window` to get this deduplication. Since 26.2 async inserts are deduplicated too, and since 26.8 both synchronous and asynchronous inserts use one unified hash. On retry, do not add, remove, or reorder rows; resend the exact batch.

### 5.2 `async_insert` — the server batches for you

For many small inserts — logs, metrics, traces — the server can buffer rows and flush to disk when a threshold is reached.

```sql
INSERT INTO events
SETTINGS async_insert = 1, wait_for_async_insert = 1
FORMAT JSONEachRow
{...}
```

| Setting | Default | Meaning |
|---|---|---|
| `async_insert_max_data_size` | 10 MiB (100 MiB on Cloud) | Flush when the buffer reaches this size |
| `async_insert_busy_timeout_ms` | Adaptive 50–200 ms (up to 1,000 ms on Cloud) | `async_insert_use_adaptive_busy_timeout` (24.2+, default) moves the timeout between min and max with the incoming rate |
| `async_insert_max_query_number` | 450 | Flush when this many insert queries are buffered |
| `async_insert_threads` | 16 | Flush threads and the number of buffer queue shards |
| `wait_for_async_insert` | 1 | Reply after the flush completes. 0 replies as soon as data is buffered and hides flush failures |

The docs strongly recommend using `wait_for_async_insert = 1` with `async_insert = 1`. Parsing and schema validation happen at flush time, and if any row fails, the whole query's data is rejected. Buffers are kept per insert shape and settings combination, and per node in a cluster. A high-cardinality partition key still causes `Too many parts` with async inserts. Run `SYSTEM FLUSH ASYNC INSERT QUEUE` before shutdown.

### 5.3 Kafka — delivery guarantees by path

There are three ways from Kafka into ClickHouse, with different guarantees.

| Path | Delivery | Notes |
|---|---|---|
| Kafka table engine | At-least-once | Consumes inside the ClickHouse server. Simple to set up, scales only with the server, limited error handling and debugging. No exactly-once |
| Kafka Connect Sink | Exactly-once optional (`exactlyOnce`) | Uses KeeperMap as a state store to form consistent blocks. Deletes (tombstones) are not supported |
| ClickPipes for Kafka | Exactly-once optional | Managed. Exactly-once deduplicates by insert token only within the table's deduplication window (10,000 blocks or one hour by default) |

Consumers commit offsets after the block is inserted, so a crash in between makes the block get read again. There are two ways to absorb that replay.

- **Event topics**: put the `_partition` and `_offset` virtual columns at the end of `ORDER BY` on a `ReplacingMergeTree`. A replayed message collapses to the same key; read with `FINAL`.
- **Keyed topics**: use the message key as the sorting key and carry a version and delete flag in the value, reading with `ReplacingMergeTree(version, is_deleted)`. A tombstone (null value) means "delete this key", so write it as an `is_deleted = 1` row. The Kafka table engine docs do not describe null-value messages, so verify that path or use ClickPipes or the Connect sink for tombstones.

On a compacted topic, tombstones are dropped after `delete.retention.ms` (24 hours by default), so a consumer stopped longer than that can miss deletes. The Kafka table engine commits offsets after the MV insert completes, but new parts are not fsynced by default, so a power loss can silently drop rows; set `fsync_after_insert` and `fsync_part_directory` on the target tables to narrow that window.

### 5.4 Postgres CDC — ClickPipes and PeerDB

Postgres changes reach ClickHouse through ClickPipes for Postgres on ClickHouse Cloud (built on PeerDB), or through PeerDB/ClickPipes open source when self-hosting. The principle is the same: PostgreSQL logical decoding (`wal_level = logical`), a replication slot, and a publication deliver committed changes only, and updates become new version rows while deletes become deleted-marked rows in a `ReplacingMergeTree`.

```sql
-- PostgreSQL: replica identity matching the ClickHouse ordering key
CREATE UNIQUE INDEX orders_tenant_id_idx ON orders (tenant_id, id);
ALTER TABLE orders REPLICA IDENTITY USING INDEX orders_tenant_id_idx;

-- ClickHouse: destination table in the shape ClickPipes/PeerDB creates
CREATE TABLE orders
(
    id              Int64,
    tenant_id       Int32,
    created_at      DateTime64(6),
    status          String,
    amount          Decimal(12, 2),
    _peerdb_synced_at DateTime64(9) DEFAULT now64(),
    _peerdb_is_deleted Int8,
    _peerdb_version Int64
)
ENGINE = ReplacingMergeTree(_peerdb_version)
PARTITION BY toYYYYMM(created_at)
ORDER BY (tenant_id, toYYYYMM(created_at), id);

-- Reads: deduplicate and exclude deleted rows
SELECT count()
FROM orders FINAL
WHERE _peerdb_is_deleted = 0 AND tenant_id = 7;
```

Where production setups usually trip:

- **Slot and publication**: set `wal_level = logical`, and create a slot and publication. An unconsumed slot piles up WAL and can hit `max_slot_wal_keep_size`; watch `pg_replication_slots` and WAL disk usage. The Debezium side is covered in more depth in [CDC with Debezium for PostgreSQL](/en/posts/cdc-debezium-postgresql-production-design/).
- **No proxies**: CDC cannot connect through PgBouncer, RDS Proxy, or Supabase Pooler. Use the real database address.
- **Primary key or replica identity required**: a table without a primary key needs `REPLICA IDENTITY FULL` or `USING INDEX`. Without either, replication cannot work. `FULL` writes more WAL on tables with frequent updates and deletes.
- **Primary key updates**: changing a PostgreSQL primary key looks like a new row with a different key in ClickHouse, leaving both the old and new rows. Design primary keys as immutable.
- **Ordering key different from the primary key**: the PostgreSQL primary key must be a suffix of the ClickHouse `ORDER BY`, and the PostgreSQL `REPLICA IDENTITY` must include the other ordering-key columns (a unique index or `FULL`) so they are populated on updates and deletes. For a keyless table with `FULL`, ClickPipes uses every column as the ordering key, which leaves the old row visible on update and collapses identical rows on delete.
- **Deletes and TOAST**: PostgreSQL sends only primary-key (or replica identity) column values in a DELETE event; other columns arrive as NULL and fail to match the existing row if they are in the sorting key. `REPLICA IDENTITY FULL` also sends unchanged TOAST columns.
- **Rollbacks and views**: rolled-back transactions are never replicated. Logical replication cannot capture views or materialized views; replicate the underlying tables and rebuild the view in ClickHouse, or use a refreshable MV over the `postgresql()` table function.
- **Retention differences**: deleting old rows in PostgreSQL replicates those deletes. To keep data longer in ClickHouse, exclude DELETEs from the publication or handle them in the query layer.

```mermaid
sequenceDiagram
  participant PG as PostgreSQL
  participant Slot as Replication slot · logical decoding
  participant CP as ClickPipes · PeerDB
  participant CH as ReplacingMergeTree
  PG->>Slot: WAL records committed changes only
  Slot->>CP: INSERT · UPDATE · DELETE events
  CP->>CH: Insert new version row with _peerdb_version
  CP->>CH: Delete marked with _peerdb_is_deleted = 1
  Note over CH: Background merges are asynchronous<br/>eventual consistency only
  CH-->>CH: SELECT FINAL · is_deleted = 0
```

## 6. Troubleshooting and Checklist

### 6.1 `Too many parts` — the cause is on the producing side

One synchronous INSERT creates at least one part, and a batch spanning several partition values creates a part per partition. When background merges cannot keep up and active parts per partition cross the threshold, `parts_to_delay_insert` (default 1,000) slows inserts down and `parts_to_throw_insert` (default 3,000) fails them with `Too many parts ... Merges are processing significantly slower than inserts`. Both defaults are for 25.1 and later; earlier versions used 150 and 300. There is also a table-wide limit, `max_parts_in_total`.

```sql
-- Active parts per partition
SELECT database, table, partition_id,
       count() AS active_parts,
       sum(rows) AS rows,
       formatReadableSize(sum(bytes_on_disk)) AS size_on_disk
FROM system.parts
WHERE active AND database = currentDatabase() AND table = 'events'
GROUP BY database, table, partition_id
ORDER BY active_parts DESC
LIMIT 20;

-- Merges in progress
SELECT database, table, elapsed, progress, num_parts, result_part_name
FROM system.merges
ORDER BY elapsed DESC;

-- Insert frequency and part creation
SELECT event_type, count() AS inserts, sum(rows) AS rows,
       max(rows) AS max_rows, avg(rows) AS avg_rows
FROM system.part_log
WHERE event_date >= today() - 1 AND table = 'events' AND event_type = 'NewPart'
GROUP BY event_type;
```

There are usually four causes. ① Frequent small synchronous inserts — fix with client batching (10,000–100,000 rows, about once per second) or `async_insert`. ② A high-cardinality partition key — switch to something low-cardinality such as monthly. ③ One INSERT spanning many partitions — split the batch along partition boundaries. ④ Low disk space or storage bottlenecks failing merges — check `system.merges`, server logs, and disk usage. Raising `parts_to_throw_insert` only hides the cause and adds filesystem, metadata, and query overhead; the docs advise not to raise it before finding the cause.

### 6.2 `EXPLAIN ESTIMATE` and the pitfalls of lightweight deletes

Use `EXPLAIN ESTIMATE` to see whether the key actually skips data. If the parts, rows, and marks read do not change much with your `WHERE` conditions, the sorting or partition key does not match the queries.

```sql
EXPLAIN ESTIMATE
SELECT sum(amount) FROM orders FINAL WHERE customer_id = 42 AND is_deleted = 0;
```

Be careful with other delete paths. Lightweight `DELETE FROM` creates a patch part per row and applies it at merge time, and lightweight UPDATE patch parts moved to a v2 on-disk format in 26.8 but are still not for frequent small changes. Pick one path for deletes — `ALTER TABLE ... DROP PARTITION` or TTL for bulk, and `ReplacingMergeTree` `is_deleted` or lightweight delete for row-level streams — and avoid mixing them on one table. For the principles behind index and partition choices, compare with [PostgreSQL partitioning and retention](/en/posts/postgresql-partitioning-retention-design/) and [PostgreSQL index design](/en/posts/postgresql-index-design/). For vacuum and bloat see [PostgreSQL VACUUM and autovacuum](/en/posts/postgresql-vacuum-autovacuum-tuning/), and for identifiers to use in event keys see [distributed ID design](/en/posts/distributed-id-uuidv7-tsid-snowflake-design/).

### 6.3 Production checklist

- [ ] The first sorting-key column is the most-filtered column, ordered from low to high cardinality
- [ ] For `ReplacingMergeTree`, every sorting-key column is immutable and the source primary key is a suffix of the sorting key
- [ ] The partition key is inside the sorting key and has low cardinality, such as monthly
- [ ] If `PRIMARY KEY` is shorter than `ORDER BY`, the partition-key columns are in `PRIMARY KEY` too
- [ ] `FINAL` queries filter on the leading sorting-key columns, verified with `EXPLAIN ESTIMATE`
- [ ] The `is_deleted` ratio is low, and merge/`FINAL CLEANUP` procedures and conditions are documented
- [ ] Incremental MV `GROUP BY` matches the target table's `ORDER BY`, and the local limits of 26.8 `POPULATE` are understood
- [ ] Refreshable MV intervals are longer than the runtime, and `system.view_refreshes` is monitored
- [ ] INSERT batches are 10,000–100,000 rows at about one per second, and retries resend the identical batch
- [ ] Small concurrent writes use `async_insert = 1, wait_for_async_insert = 1`
- [ ] Kafka and CDC replays and deletes are absorbed by the `ReplacingMergeTree` key, version, and delete columns
- [ ] PostgreSQL `wal_level = logical`, slot, publication, `REPLICA IDENTITY`, and slot WAL lag are monitored
- [ ] Alerts cover `system.parts`, `system.merges`, and `system.part_log`
- [ ] You know that upgrading to 26.8 changes part counts and row order through `max_insert_threads = auto`

For retry and DLQ design on the ingestion side, see [Kafka consumer retries and DLQ](/en/posts/kafka-consumer-retry-dlq-design/) and [message queue comparison](/en/posts/message-queue-kafka-rabbitmq-sqs-design/); for exporting events safely, [Transactional Outbox](/en/posts/transactional-outbox-pattern/); and for ClickHouse's own metrics, [structured logging and metrics](/en/posts/structured-logging-and-metrics-design/).
