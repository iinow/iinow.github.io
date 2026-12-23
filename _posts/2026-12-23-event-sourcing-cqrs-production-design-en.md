---
layout: post
title: "Event Sourcing and CQRS in Practice: Event Store, Sequence Gaps, Projections, and Upcasting"
summary: "Event Sourcing and CQRS on PostgreSQL and KurrentDB 26.2: optimistic concurrency, sequence gaps and high-water marks, projections, upcasting, and GDPR."
image: /img/og/event-sourcing-cqrs-production-design-en.png
image_alt: "Event Sourcing and CQRS in Practice: Event Store, Sequence Gaps, Projections, and Upcasting"
category: Dev
lang: en
ref: event-sourcing-cqrs-production-design
permalink: /en/posts/event-sourcing-cqrs-production-design/
---

<dl class="facts">
  <div><dt>KurrentDB</dt><dd class="long">26.2.3</dd></div>
  <div><dt>Axon</dt><dd class="long">5.4.3</dd></div>
  <div><dt>Concurrency</dt><dd class="long">UNIQUE</dd></div>
  <div><dt>Checkpoint</dt><dd class="long">HWM</dd></div>
</dl>

Event Sourcing does not store only the current state. It stores **every fact that changed the state, in order**. State is rebuilt by folding the events when you need it, and query-facing views are maintained by separate read models called projections. Splitting the write model from the read model is CQRS. The big win is being able to answer "what happened, and why" from the data itself; the price is operational work around the event store, projections, and schema evolution.

As of December 2026 the tooling falls into three camps. **KurrentDB** (formerly EventStoreDB), the dedicated event store, is at `26.2.3` (2026-10-19), and `26.2` (2026-09-30) changed the licensing so that **a single node gets every licensed feature for free**. On the JVM, **Axon Framework** is at `5.4.3` (2026-12-08). On .NET, **Marten** uses PostgreSQL as its event store and has reached `10.6.0` (2026-12-22). Implementing directly on PostgreSQL tables is still the most common choice, and it is where traps such as the gap problem land on your desk.

This article covers the design decisions you have to settle before going to production, in six parts.

1. Where Event Sourcing and CQRS fit, where they do not, and the 2026 tool landscape
2. A PostgreSQL event store schema and optimistic concurrency
3. The sequence gap problem and high-water mark checkpoints
4. Snapshots, projections, and blue-green rebuilds
5. Event schema evolution (upcasting), GDPR, and personal data
6. A production checklist and links to related posts

## 1. Where Event Sourcing and CQRS fit, and where they do not

### 1.1 Events are the source of truth

In a CRUD system, one row in `orders` is the order state at this instant. With Event Sourcing you delete that row and append `OrderPlaced`, `OrderLineAdded`, `OrderShipped` and friends to an append-only log. The current state of an order is the result of applying that stream's events in order; it is not stored anywhere else as the canonical copy.

A write request loads an aggregate by replaying its events, decides which new events to produce, and appends them to the store. At the same time the store must check optimistic concurrency ("write only if the version I read is still current"), and stored events are never updated or deleted. If a fact was wrong, you append a correcting event.

Reads are served by projections that consume the events and materialize whatever shape a query needs: lists, aggregates, search indexes. Many read models can be derived from the same log, and a new requirement can be backfilled by replaying from the start. The write model only guards consistency; the read model only optimizes queries. That separation is the point of CQRS.

```mermaid
flowchart TB
  C["Write request<br/>Command"] --> A["Aggregate<br/>state = fold of events"]
  A --> V{"Expected version<br/>matches?"}
  V -->|"yes"| ES[("Event store<br/>append-only")]
  V -->|"no"| R["409 Conflict<br/>reload and retry"]
  ES --> P["Projection<br/>idempotent consume · checkpoint"]
  ES --> S["Snapshot<br/>saved every N events"]
  S --> A
  P --> RM[("Read model<br/>query tables")]
  Q["Read request<br/>Query"] --> RM
```

### 1.2 Compared with CRUD, Transactional Outbox, and a double-entry ledger

Before adopting Event Sourcing, check whether an existing pattern is enough. The four approaches overlap in purpose but differ in what is authoritative.

| Approach | What it stores | Reads | Fits | Cost and limits |
|---|---|---|---|---|
| CRUD | One copy of current state | Domain tables directly | Simple master data, strong immediate consistency | History and audit need extra tables; the reason for a change is lost |
| Transactional Outbox | Current state + messages to publish | Domain tables | Publishing integration events safely from an existing system | The table is still the source of truth; past states cannot be reconstructed |
| Double-entry ledger | Debit and credit entries (append) | Balance views, ledger | Payments and settlement where amount integrity and audit matter | Specific to money and accounts; overkill for most domains |
| Event Sourcing + CQRS | Every state-changing event | Projection read models | Complex domains, full history, reprocessing, multiple read models | Schema evolution, projection operations, rebuild cost |

- **If you only need history**, Outbox or CDC is enough. For safe publishing, polling, and cleanup around Outbox, see [Transactional Outbox in practice](/en/posts/transactional-outbox-pattern/). For turning database changes themselves into an event stream, see [CDC and Debezium with PostgreSQL logical replication](/en/posts/cdc-debezium-postgresql-production-design/).
- **If money integrity is the only goal**, a double-entry ledger is the more direct tool. Schema, lock ordering, and three-way reconciliation are covered in [Double-entry ledger and payment settlement design](/en/posts/double-entry-ledger-payment-design/).
- **If you must reconstruct state from events, recompute as of a past point in time, and derive several read models**, Event Sourcing is the fit.

### 1.3 Where it fits, and where it does not

Event Sourcing works well when:

- **Audit and explainability are requirements**: regulated industries, settlement, inventory, reservations — domains where "who, when, and why" must be reproducible after the fact
- **Time travel and reprocessing**: you actually need to fix a buggy projection and replay the events from the beginning
- **Multiple or fast-changing read models**: lists, aggregates, search, and dashboards derived from the same log
- **Facts to deliver to other systems**: keep command outcomes as events for other services to consume

It is usually the wrong tool when:

- **Simple CRUD master data** with no history requirement and one table would do
- **Strong immediate consistency is intrinsic**: complex queries that must read inside the same transaction (keep such needs local and solve the rest with projections)
- **The team has no operational runway**: without the tooling and people to handle gaps, projection lag, rebuilds, and schema evolution, CRUD + Outbox is better
- **Personal data naturally lands in events** and deletion requests are strong (see chapter 5)
- **Event volume and storage cost are large while retention must be short**: append-only logs are hard to delete; design retention first

### 1.4 Implementation options as of December 2026

| Option | Store | Latest | Why it matters here |
|---|---|---|---|
| Hand-rolled | PostgreSQL | PG 18, 19 | Maximum control; you design gaps, checkpoints, upcasting, and rebuilds yourself |
| KurrentDB | Dedicated event store | `26.2.3` (2026-10-19), LTS `26.0` | Since 26.2, single node includes licensed features for free; multi-node is Enterprise |
| Axon Framework | JPA, JDBC, PostgreSQL, Axon Server | `5.4.3` (2026-12-08) | 5.4 revived sagas and deadlines in a legacy module; 5.4.3 adds snapshot transformation |
| Marten | PostgreSQL | `10.6.0` (2026-12-22), `9.64.2` maintained | The library ships async projections and high-water mark detection |

**KurrentDB 26.x**: `26.2` (2026-09-30) is a short-term support (STS) release that simplified licensing. A single node gets connectors, Arrow Flight SQL, OAuth and LDAP, policy-based authorization, OpenTelemetry exporters, and auto-scavenging with no license key. On the other hand, **multi-node deployments (clusters and read-only replicas), archiving, and encryption at rest require an Enterprise license**. The new **Kontrol Plane** is an optional Raft-based layer that appoints the cluster leader; it is off by default and the existing Paxos-derived election remains the default. User-defined indexes can now span multiple fields, the web UI is unified, and 26.2 adds a truncate API for parked persistent subscription messages, a `DisableTls` option that turns off only transport security, and a maximum of 600,000 chunks (about 150 TB). The upgrade caveat: **transient projections were removed and replaced by SQL queries over indexes**. In patches, `26.2.2` (2026-10-07) fixed a gRPC streaming memory leak and added opt-in `FellBehind` notifications when a subscription drops back to catch-up, and `26.2.3` (2026-10-19) cleaned up subscription termination logs. The experimental **Projections V2** arrived in `26.1` (2026-05-04) with parallel partition processing and atomic checkpoints, but its checkpoint and state format is incompatible with V1 (see chapter 4).

**Axon Framework 5.4**: `5.4.0` (2026-10-12) revived sagas and deadlines — removed in 5.x — in Axoniq's `axoniq-legacy` module, and added a Spring Boot compatibility matrix (5.0.3+ supports Boot 3 and 4; 4.13 supports Boot 2, 3, and 4). `5.4.2` (2026-11-16) brought a Spring Cloud Connector example for Spring Boot 4 and a fix for the Consistency Marker position in the JPA event storage engine when sourcing after a snapshot (`#5256`). `5.4.3` (2026-12-08) stops sourcing from failing when the snapshot store throws (`#5363`) and looks snapshots up by name and acceptable versions; on the same day, Axoniq Framework 5.4.3 added **Snapshot Transformation** to move existing snapshots to the new format.

**Marten**: a .NET event store on PostgreSQL whose library manages the async projection daemon and high-water mark detection. `10.6.0` (2026-12-22) is the latest, with `9.64.2` on the 9.x maintenance line. Chapter 3 of this article takes the high-water mark detection hardening Marten published in July 2026 (V9.16.1, PR #4977) and explains how to apply it to a hand-rolled PostgreSQL store.

## 2. PostgreSQL event store schema and optimistic concurrency

### 2.1 The minimal schema: streams and events

An event store needs two tables. `streams` holds the current version and type per stream; `events` holds the events.

```sql
CREATE TABLE streams (
  stream_id   uuid PRIMARY KEY,
  stream_type text   NOT NULL,
  version     bigint NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE events (
  global_position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  stream_id       uuid   NOT NULL REFERENCES streams(stream_id),
  sequence_number bigint NOT NULL,                 -- 1-based position inside the stream
  event_type      text   NOT NULL,                 -- past-tense name such as 'OrderPlaced'
  schema_version  integer NOT NULL DEFAULT 1,      -- version used by upcasting
  payload         jsonb  NOT NULL,
  metadata        jsonb  NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key text,                            -- optional: duplicate command guard
  txid            xid8   NOT NULL DEFAULT pg_current_xact_id(),
  recorded_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT events_stream_seq_unique UNIQUE (stream_id, sequence_number)
);

CREATE UNIQUE INDEX events_idempotency_unique
  ON events (stream_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX events_type_position_idx ON events (event_type, global_position);
```

Design notes:

- The **`(stream_id, sequence_number)` UNIQUE constraint** is the last line of defense for optimistic concurrency — the database refuses two events with the same number in one stream.
- **`global_position` is a convenience global order**. Whether it is `IDENTITY` or `BIGSERIAL`, the number comes from a sequence, so it is assigned before commit and can land out of commit order. That is where the gap problem in chapter 3 comes from.
- **`payload` stays JSONB**, while `event_type` and `schema_version` are columns. Indexes and the upcasting chain work off those two values.
- **`txid` (xid8)** lets you later decide, from MVCC metadata, whether the transaction that wrote an event has already finished.
- **`metadata`** carries context separate from the payload: correlation IDs, user IDs, trace IDs. Never personal data.

### 2.2 Append SQL and optimistic concurrency

The stream version check and the event insert can be a single statement. The version is bumped only when the expected version matches, and that version becomes the `sequence_number`.

```sql
-- $1 stream_id, $2 stream_type, $3 expected_version, $4 event_type,
-- $5 schema_version, $6 payload, $7 metadata, $8 idempotency_key
WITH appended AS (
  INSERT INTO streams (stream_id, stream_type, version)
  VALUES ($1, $2, 1)
  ON CONFLICT (stream_id) DO UPDATE
    SET version = streams.version + 1
    WHERE streams.version = $3
  RETURNING version
)
INSERT INTO events (stream_id, sequence_number, event_type, schema_version,
                    payload, metadata, idempotency_key)
SELECT $1, version, $4, $5, $6::jsonb, $7::jsonb, $8
FROM appended;
```

For a new stream, pass `expected_version = 0`. If another writer committed to the same stream first, the `ON CONFLICT ... WHERE streams.version = $3` clause updates nothing, the CTE `appended` is empty, and zero events are inserted. The application sees zero rows affected and either answers `409 Conflict` or reloads the stream and re-applies the command.

**Do not serialize appends with a global advisory lock.** Streams are independent, so appends to different streams proceed concurrently without contention. Marten's high-water mark write-up also points out that a global advisory lock is a great way to hamstring application throughput.

```mermaid
sequenceDiagram
  participant W1 as Writer A
  participant W2 as Writer B
  participant DB as PostgreSQL
  W1->>DB: Load stream · version 7
  W2->>DB: Load stream · version 7
  W1->>DB: UPDATE streams SET version = 8 WHERE version = 7
  DB-->>W1: 1 row · INSERT seq 8
  W1->>DB: COMMIT
  W2->>DB: UPDATE streams SET version = 8 WHERE version = 7
  DB-->>W2: 0 rows · expected version mismatch
  W2->>DB: ROLLBACK, reload, retry
```

To append several events at once, precompute the sequence numbers from the expected version and let `UNIQUE (stream_id, sequence_number)` reject duplicates. Side effects that leave the process (email, message publishing) belong in the same transaction as an outbox row, as described in [Transactional Outbox in practice](/en/posts/transactional-outbox-pattern/).

### 2.3 Idempotency keys — so a retry does not create a second event

Clients retry after a network timeout all the time, and a second append would put a duplicate fact in the stream. A partial unique index on `idempotency_key` makes the database accept the command only once.

```sql
-- If an event with the same key already exists, do nothing
INSERT INTO events (stream_id, sequence_number, event_type, schema_version,
                    payload, metadata, idempotency_key)
VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)
ON CONFLICT (stream_id, idempotency_key) WHERE idempotency_key IS NOT NULL
DO NOTHING
RETURNING global_position;
```

If zero rows come back, read the existing event with that key and return its result. `ON CONFLICT DO NOTHING` does not raise an exception, so the transaction can continue — but if the CTE already bumped `streams.version`, that change must be rolled back with it. In practice it is simpler to run the append statement from 2.2 inside a savepoint or its own transaction and catch the unique violation (SQLSTATE `23505`), then read the existing event. The general rules on scope, retention, and fingerprint comparison are the same as in [API idempotency key design](/en/posts/idempotency-key-design/).

### 2.4 Indexes and partitioning

- **Stream reads** are covered by `UNIQUE (stream_id, sequence_number)`. `WHERE stream_id = $1 ORDER BY sequence_number` comes back in index order.
- **Subscriptions by type** need an `(event_type, global_position)` index. A projection that reads everything in global order follows the primary key (`global_position`).
- **Keep indexes minimal.** Even an append-only table pays every index on INSERT and during VACUUM. For index fundamentals see [PostgreSQL index design](/en/posts/postgresql-index-design/); for bloat and vacuum see [PostgreSQL VACUUM and autovacuum tuning](/en/posts/postgresql-vacuum-autovacuum-tuning/).
- **Events with a retention period** may warrant RANGE partitioning by `recorded_at`. Whether the log can actually be deleted is a retention and GDPR question (chapter 5). Partition operations are in [PostgreSQL partitioning and data retention design](/en/posts/postgresql-partitioning-retention-design/).
- **Event IDs** should be surrogate keys rather than natural keys. If an identifier must be exposed, use a time-sortable value such as UUID v7 or TSID from [Distributed ID generation in practice](/en/posts/distributed-id-uuidv7-tsid-snowflake-design/).

## 3. The sequence gap problem and high-water mark checkpoints

### 3.1 Why gaps exist

Sequences (`IDENTITY`, `BIGSERIAL`) hand out numbers **independently of transactions**. So the global `global_position` can have holes.

1. **Commit order inversion**: transaction A takes 1000 and has not committed yet; transaction B takes 1001 and commits first. At that instant the committed events are `...999, 1001, 1002`, and 1000 looks empty.
2. **Rollback**: the transaction that took 1000 rolls back, and 1000 stays empty forever.
3. **Long transactions**: a transaction that takes seconds to commit produces a slow commit.

`sequence_number` inside a stream comes from `streams.version`, so it has no such gaps. Gaps only matter to **projections and subscribers that read many streams in global order**.

### 3.2 The accident of advancing past the high-water mark

A projection stores how far it got in `checkpoints(projection_name, last_position)`. If the projector has `last_position = 999` and only sees 1001 and 1002, it has two choices:

- **Wait at 999**, because 1000 has not committed yet (the correct behavior).
- Assume 1000 was rolled back, **process 1001 and 1002, and set the checkpoint to 1002** (the accident).

With the second choice, when 1000 commits later it is already below the checkpoint and is never projected. The event is plainly in the event store yet missing from the read model — silent data loss. The **high-water mark (HWM)** is the highest position of the committed, contiguous prefix; a projection may only advance up to the HWM.

This has actually happened. In July 2026 Marten published "Never Skip an Event", describing how its high-water detector skipped numbers held by committing transactions **because READ COMMITTED gives each statement a different snapshot**. The leading-gap probe, the interior-gap query, and the `max()` fallback ran together; a commit landed in between, and the three statements judged from three different instants. The fix was to make each detector **one statement, one snapshot** (V9.16.1, PR #4977), and to replace wall-clock guesses with `GapLivenessProbe`, which checks for evidence that the reserving transaction is still alive.

```mermaid
sequenceDiagram
  participant TA as Transaction A
  participant TB as Transaction B
  participant DB as events
  participant P as Projector
  TA->>DB: INSERT 1000 · uncommitted
  TB->>DB: INSERT 1001 · 1002
  TB-->>DB: COMMIT
  P->>DB: Compute high-water mark
  DB-->>P: settled at 999 · 1000 still in flight
  Note over P: Hold at 999 until 1000 commits
  TA-->>DB: COMMIT
  P->>DB: Compute again
  DB-->>P: settled at 1002
  P->>DB: Process 1000 through 1002 in order
```

### 3.3 Gap strategies compared

| Strategy | How it works | Upside | Risk |
|---|---|---|---|
| Wall-clock timeout skip | Skip a gap that stays empty for N seconds | Simple to build | Mistakes a slow commit for a rollback and loses events; worse with short thresholds |
| Settle-then-process / txid low-watermark | Advance to the max position among rows where `txid < xmin` | No guessing; holes from finished transactions are skipped safely | A long-open transaction (even read-only) pins xmin and stalls progress |
| Transaction-evidence probe (Marten `GapLivenessProbe`) | Check `pg_locks`, `pg_stat_activity`, and `pg_snapshot_xip` for a transaction that could still fill the gap; skip only proven-dead gaps | Safe, and still releases rolled-back holes | More code to write and observe |
| Global advisory lock on appends | No gaps at all | Simple | Serializes writes; does not scale |
| Per-stream ordering only | Project using stream versions | Simplest when global order is unnecessary | Unusable for projections that need cross-stream order |

Here `xmin` is the snapshot's `pg_snapshot_xmin(pg_current_snapshot())` value. The full expression and query are in section 3.4.

### 3.4 Computing the HWM in PostgreSQL

The simplest HWM is "the last position from which committed events are contiguous starting at `last_position + 1`". Finding the first gap with a `lag` window function in one statement keeps the decision on a single snapshot.

```sql
WITH cp AS (
  SELECT last_position FROM projection_checkpoints WHERE projection_name = $1
),
batch AS (
  SELECT e.global_position,
         lag(e.global_position, 1, (SELECT last_position FROM cp))
           OVER (ORDER BY e.global_position) AS prev_position
  FROM events e
  WHERE e.global_position > (SELECT last_position FROM cp)
  ORDER BY e.global_position
  LIMIT 1000
)
SELECT COALESCE(
  (SELECT prev_position FROM batch
    WHERE global_position > prev_position + 1
    LIMIT 1),
  (SELECT max(global_position) FROM batch),
  (SELECT last_position FROM cp)
) AS high_water_mark;
```

When it hits the first gap it stops at the settled position just before it (`prev_position`); with no gap it advances to the end of the batch. The calculation runs again on the next poll, so when a slow transaction commits the HWM follows naturally.

**A permanent hole left by a rollback** cannot be passed by this calculation alone. That is where a `txid`-based low-watermark helps.

```sql
-- Rows whose txid is below xmin belong to committed or rolled-back transactions
SELECT COALESCE(max(global_position), 0) AS settled_position
FROM events
WHERE txid < pg_snapshot_xmin(pg_current_snapshot());
```

`pg_snapshot_xmin` is the lowest transaction ID still in progress. Rows with a smaller `txid` belong to transactions that have already ended: committed rows are visible and rolled-back numbers will stay empty forever. So it is safe to advance to this value. Set `idle_in_transaction_session_timeout` low (for example 30–60 seconds, with batch and reporting sessions separated) so that **long-open transactions that write nothing** cannot pin xmin.

Marten's `GapLivenessProbe` goes one step further. Measuring from when the gap was first observed, it checks `pg_locks` (granted RowExclusiveLock on the events table lineage), `pg_stat_activity` (open transactions started before the observation), and `pg_snapshot_xip` (in-progress write xids below the snapshot xmax at observation). If any evidence of life exists it waits; **only a gap proven dead** is skipped. The skip never goes past the reserved ceiling recorded when the gap was first seen, and every skip is logged at `Warning`. The defaults are `ProjectionOptions.UseTransactionEvidenceForGapSkipping = true` and `SkipStaleGapsDespiteLiveTransactionsAfter = null` (never knowingly skip a live writer). If you build this yourself, copying those three signals plus a per-gap age clock is the safe design.

### 3.5 What to observe in production

- Export as metrics the **HWM-to-checkpoint lag**, the **age of the oldest gap**, and the **number of skipped ranges**. A skipped range deserves an alert.
- When a gap lingers, look for `idle in transaction` sessions and long transactions in `pg_stat_activity` first. Most stalls come from there.
- With several projectors, use `FOR UPDATE SKIP LOCKED` or an advisory lock so that **only one worker takes a given projection's batch** — and do not confuse that with a global lock on appends.
- Record skipped ranges in a table such as `skipped_ranges(projection_name, from_position, to_position, reason, skipped_at)` so you can later answer why a stretch is missing.

## 4. Snapshots, projections, and rebuild operations

### 4.1 Snapshots — a disposable cache that cuts replay cost

Once a stream has thousands of events, folding from the start on every load gets expensive. A **snapshot** serializes the aggregate state every N events (usually 100–500); to restore, read the snapshot and apply only the events after it.

- Store the **stream version, schema version, and serialization format version** with the snapshot. If the event schema changed or an upcaster was fixed, treat the snapshot as invalid and delete it.
- **Snapshots must be disposable.** If a snapshot is missing or corrupt, fall back to replaying all events. Axon 5.4.3's fix so that sourcing does not fail when the snapshot store throws (`#5363`) reflects exactly this rule.
- The only reason to transform a snapshot is the rebuild cost of an entity with a huge number of events. Axoniq Framework 5.4.3 added **Snapshot Transformation** to convert old snapshots into the new format. In general, though, keeping the ability to recreate snapshots is simpler than maintaining conversion code.

### 4.2 Projection checkpoints and idempotent application

A projection must apply events and advance its checkpoint **in one transaction**, or the read model and the checkpoint can run ahead of each other.

```sql
BEGIN;

-- Make the read model update idempotent on the event position
INSERT INTO order_summary (order_id, status, total_minor, last_position)
VALUES ($1, $2, $3, $4)
ON CONFLICT (order_id) DO UPDATE
  SET status = EXCLUDED.status,
      total_minor = EXCLUDED.total_minor,
      last_position = EXCLUDED.last_position
  WHERE order_summary.last_position < EXCLUDED.last_position;

-- Advance the checkpoint with a CAS so a slow worker cannot move it backward
UPDATE projection_checkpoints
   SET last_position = $4, updated_at = now()
 WHERE projection_name = 'order_summary'
   AND last_position < $4;

COMMIT;
```

Comparing on `last_position` in the read model, or filtering with a unique `processed_events(projection_name, global_position)` table, makes at-least-once delivery behave like exactly-once application. Side effects such as calling an external API or sending email should stay out of the projection transaction and go through an outbox.

### 4.3 Blue-green rebuilds

When you change the shape of a read model or fix a buggy projection, **do not wipe the table that is serving traffic**; rebuild into a new one.

1. Create a new read model table (`order_summary_v2`) and a new projection name (`order_summary_v2`).
2. Replay events from `global_position = 0` in batches. This can take hours on a large log, so tune batch size and sleep to control database load.
3. When the checkpoint catches up to the HWM, compare row counts, sums, and sample rows between the two tables.
4. Switch the query code or view to `v2`. Keep `v1` around for a while so you can roll back.
5. Once stable, remove the `v1` projection and table.

```mermaid
flowchart TB
  ES[("Event store")] --> P1["Projection v1<br/>read model A"]
  ES --> P2["Projection v2<br/>read model B (new)"]
  P2 --> CMP{"Checkpoint caught up<br/>to the HWM?"}
  CMP -->|"no"| W["Compare counts, sums, samples"]
  W --> CMP
  CMP -->|"yes"| SW["Switch query code or view<br/>to read model B"]
  SW --> DROP["Remove read model A<br/>and v1 projection"]
```

Being able to rebuild is a major reason to pick Event Sourcing. Conversely, **if you never measure rebuild time**, you cannot estimate recovery time during an incident. When the projection table schema itself changes, follow the Expand-Contract order from [Zero-downtime schema migration](/en/posts/zero-downtime-schema-migration/).

### 4.4 Eventual consistency and the UX

Because projections are asynchronous, there is a window in which "I created an order but it is not in the list yet". Screens that must show the result of what the user just did should **require a version from the read model**.

- Return the stream version or `global_position` in the write response.
- On read, check whether the projection has reached at least that version; if not, poll briefly or wait (for example every 300 ms up to 2 seconds).
- If it still is not there, show the item from the write response first and mark it as "pending".
- For long-lived live screens, push projection completion over SSE or WebSocket. See [SSE vs WebSocket in practice](/en/posts/sse-vs-websocket-realtime-design/) for the connection trade-offs.

### 4.5 KurrentDB Projections V2 versus polling yourself

With KurrentDB there are two ways to build projections.

| Approach | How it works | Upside | Watch out for |
|---|---|---|---|
| Built-in projections (JS) | A JS handler inside KurrentDB processes events | No extra process; derived and transformed streams | V2 is experimental and lacks `outputState()` result streams, `trackEmittedStreams`, and bi-state |
| `$all` subscription + your own checkpoint | A client reads `$all` and writes to its read-model DB | Read model, transactions, and rebuilds stay in PostgreSQL | Gaps, checkpoints, and duplicates are your job |

- **Projections V2** (26.1, experimental): chosen only **at creation** with `engineversion=2`. It processes partitions in parallel (4 slots by default) and writes checkpoints atomically as a single multi-stream write. Its checkpoint event type (`$ProjectionCheckpoint.V2`) and state format are incompatible with V1, so there is no automatic migration: stop the V1 projection, delete it, recreate it with `engineversion=2`, and reprocess from the start. V1 features `outputState()` result streams, `trackEmittedStreams`, and bi-state (`$initShared`) are not supported in V2. V1 remains the default and V2 is opt-in per projection.
- **Changes in 26.2**: transient projections were removed in favor of SQL queries backed by secondary and user-defined indexes. Arrow Flight SQL (26.1) and SQL indexes are free on a single node since 26.2, and multi-field user-defined indexes also arrived in 26.2.
- **Polling yourself** is still a realistic choice when the read model lives in PostgreSQL and you want transactions, rebuilds, and deployment in the same toolchain. KurrentDB persistent subscriptions track consumer positions on the server, which reduces checkpoint work compared with raw `$all`, but they are still separate from the read-model transaction, so idempotency is still required.

## 5. Event schema evolution (upcasting), GDPR, and personal data

### 5.1 Immutable logs and schema changes

Events in the store are facts that happened, so they are never deleted or edited. Over time, though, `OrderPlaced` needs a `currency`, its `shippingAddress` needs to be split, and a field needs renaming. Stored events keep the old shape while new code expects the new one. There are four ways to bridge the gap.

### 5.2 Four strategies compared

| Strategy | How | Rewrites? | Upside | Downside |
|---|---|---|---|---|
| Weak schema | Deserialize leniently (missing fields get defaults, unknown fields are ignored) | No | Simplest to build and deploy | Hard to express meaning changes; a wrong default silently corrupts state |
| Upcasting | Transform to the latest shape at read time through a version chain | No | Stored data stays immutable; the conversion history lives in code | Upcasters can never be deleted (old events stay forever); read-time cost |
| New event type | Define `OrderShippedV2` and use it for new events | No | The meaning change is visible in the type; handlers are version-explicit | Subscribers and handlers must handle both types |
| Copy-and-transform | Re-load events into a new stream or new type | Yes | Large cleanups and breaking changes | Expensive; dual writes and dual subscriptions during transition |

In practice you combine them: **added fields and defaulted values via weak schema, meaningful transformations via upcasting, and genuinely different facts as a new event type**. Use copy-and-transform only when really needed, after checking whether a new type or an upcaster can solve it.

### 5.3 A single-step upcaster chain

Each upcaster transforms **one step**, such as v1 → v2 or v2 → v3, and a read-time chain applies the steps up to the latest version. Stored events are untouched.

```java
public interface EventUpcaster {
    String eventType();
    int fromVersion();                 // receives the payload at this version
    JsonNode upcast(JsonNode payload); // returns the fromVersion + 1 shape
}

public final class UpcasterChain {
    private final Map<String, Map<Integer, EventUpcaster>> steps;

    public UpcasterChain(List<EventUpcaster> upcasters) {
        this.steps = upcasters.stream().collect(
            Collectors.groupingBy(EventUpcaster::eventType,
                Collectors.toMap(EventUpcaster::fromVersion, Function.identity())));
    }

    public StoredEvent upcast(StoredEvent event) {
        JsonNode payload = event.payload();
        int version = event.schemaVersion();
        while (true) {
            EventUpcaster step = steps
                .getOrDefault(event.eventType(), Map.of())
                .get(version);
            if (step == null) break;
            payload = step.upcast(payload);
            version++;
        }
        return new StoredEvent(event.eventType(), version, payload, event.metadata());
    }
}

// OrderPlaced v1 -> v2: add currency (default KRW)
// OrderPlaced v2 -> v3: split shippingAddress into street, city, zipCode
```

- **Store `schema_version` per event** and always write new events at the latest version. After the chain runs on read, you have the latest shape.
- Keep upcasters **pure** and cover them with unit tests using old payload samples. Depending on an external API or the current time makes the same event produce different state.
- Deploy **readers first, writers last**. If code that writes the new version ships first, subscribers that do not know the new version meet events they cannot interpret.
- Projection rebuilds pass through the upcaster too, so mark a handler's projection for rebuild whenever you fix its upcaster.
- Invalidate snapshots when an upcaster changes (section 4.1).

### 5.4 GDPR and personal data — first, keep it out of events

Event logs are hard to delete and live for a long time. **The best defense is to keep direct identifiers out of event payloads.**

- Put only **reference IDs** such as `customer_id` in events; names, emails, phone numbers, addresses, and card data live in a separate store.
- Encrypt the personal data store with a **per-subject key**.
- When a deletion request arrives, **destroy that subject's key** (crypto-shredding) so personal data inside events can no longer be read. The event stream itself stays intact.

| Approach | What it does | Strength | Caveat |
|---|---|---|---|
| Separate PII | Events hold only reference IDs; PII in another store | Log unchanged; deletion and correction are easy | Interpreting events needs a join; access control on the store is mandatory |
| Crypto-shredding | Destroy the per-subject key so ciphertext is unreadable | Preserves immutability; no stream deletion | **Encrypted personal data may still count as personal data if re-identification remains possible** — check with legal and your DPA. Keys must not survive in backups or KMS |
| Stream deletion or truncation | Delete, scavenge, or truncate the stream | Physical removal | Consistency of other events and projections; copies remain in backups, PITR, and WAL |
| Copy-and-transform redaction | Rewrite into a new stream without the PII event | Gradual cleanup | Rewrite cost and duration; retention policy for the original |

- **The legal reading of crypto-shredding**: GDPR Recital 26 says the rules do not apply to anonymous information, but data that can still be attributed using additional information is personal data. An encrypted value with a surviving key is closer to pseudonymisation. Verify that the key is truly destroyed, that it does not remain in backups, KMS, or key-rotation history, and that derived read models hold no plaintext.
- **Clean projections too.** Crypto-shredded events do nothing if the read model still holds the decrypted name. For a deletion request, audit read models, search indexes, caches, and backup policies.
- **Correct with correcting events, not destructive edits.** Fix facts through compensating events such as `AddressChanged` or `OrderCorrected`, and remove only the wrongly recorded PII as above.
- **Retention and partitioning**: drop partitions or erase records when retention expires. Design backup and PITR retention to follow the same policy, alongside [PostgreSQL backup, PITR, and disaster recovery](/en/posts/postgresql-backup-pitr-dr-design/).

## 6. A production checklist and related reading

### 6.1 Questions before adopting

- [ ] Must this system's state be **reconstructible from events**? If you only need history or audit, is Outbox, CDC, or a ledger enough?
- [ ] Do you have more than one read model, or one that changes often? Do you have people to operate several projections?
- [ ] What is the stream ID, and where is the consistency boundary of a stream? Are there transactions that must change two streams at once?
- [ ] Do events contain PII? If so, have you designed key management and deletion procedures?
- [ ] Do you have volume figures (events/day, retention, database size) and a plan for indexes, VACUUM, and partitioning?
- [ ] Are the schema version and upcaster rules and the deploy order (readers first, writers last) documented?
- [ ] Have you measured rebuild time and rebuild load on the database?
- [ ] If you use a framework such as KurrentDB, Axon, or Marten, have you checked versions and licensing (for example, KurrentDB 26.2 requires a license for multi-node deployments)?

### 6.2 Incident playbook

| Symptom | Look first at | Response |
|---|---|---|
| Projection lag grows | Checkpoint vs HWM gap, worker count, batch size | Parallelize, tune batch size, remove external calls from handlers |
| Checkpoint stuck at one point | Gap age, `idle in transaction` in `pg_stat_activity` | End long transactions, set `idle_in_transaction_session_timeout`, skip only with evidence of death |
| A specific event is missing from a read model | Skipped-range logs or `skipped_ranges`, whether the event exists in the store | Rewind the HWM to a safe point or reapply that stream / rebuild |
| Batch keeps failing on a handler exception | Poison event, deserialization error | Quarantine to an event quarantine table or DLQ, fix the upcaster, replay |
| Snapshot and events disagree | Snapshot schema and version, recent upcaster change | Invalidate the snapshot and fall back to full replay |
| Append 409s spike | Contention on one stream, retry policy | Revisit stream boundaries, bounded retries with jitter |
| Projection rebuild takes too long | Event count, batch size, indexes and load | Parallelize the blue-green rebuild, use dedicated rebuild workers, rehearse and time rebuilds regularly |

### 6.3 Related posts

- Safe event publishing: [Transactional Outbox in practice](/en/posts/transactional-outbox-pattern/)
- Sagas and compensating transactions: [Saga pattern for distributed transactions](/en/posts/saga-pattern-distributed-transaction-design/)
- Money integrity and ledgers: [Double-entry ledger and payment settlement design](/en/posts/double-entry-ledger-payment-design/)
- Database changes as events: [CDC and Debezium with PostgreSQL logical replication](/en/posts/cdc-debezium-postgresql-production-design/)
- Long-running orchestration: [Temporal and durable execution in practice](/en/posts/temporal-durable-execution-spring-boot-design/)
- Retries and duplicate defense: [API idempotency key design](/en/posts/idempotency-key-design/)
- Indexes, VACUUM, partitioning: [PostgreSQL index design](/en/posts/postgresql-index-design/) · [PostgreSQL VACUUM and autovacuum tuning](/en/posts/postgresql-vacuum-autovacuum-tuning/) · [PostgreSQL partitioning and data retention design](/en/posts/postgresql-partitioning-retention-design/)
- Event IDs and sortable identifiers: [Distributed ID generation in practice](/en/posts/distributed-id-uuidv7-tsid-snowflake-design/)
- Pushing projection results to the browser: [SSE vs WebSocket in practice](/en/posts/sse-vs-websocket-realtime-design/)
- Zero-downtime schema changes: [Zero-downtime schema migration](/en/posts/zero-downtime-schema-migration/)

Event Sourcing succeeds or fails less on the idea of "storing events" than on **the operating rules for reading those events safely, recomputing them, and evolving them**. Let the database constraints enforce optimistic concurrency, never advance past the high-water mark across a live gap, keep projections rebuildable at any time, and design schema evolution and personal-data policy from day one — and the benefits of Event Sourcing last.
