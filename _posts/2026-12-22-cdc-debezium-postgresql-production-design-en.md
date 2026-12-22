---
layout: post
title: "CDC with Debezium 3.8 & PostgreSQL — Preventing WAL Bloat, Failover Slots, and Outbox EventRouter"
summary: "Debezium 3.8.0.Final and PostgreSQL 15–19 in production: logical decoding, three WAL bloat defenses, failover slots with pg_upgrade, and Outbox EventRouter."
image: /img/og/cdc-debezium-postgresql-production-design-en.png
image_alt: "CDC with Debezium 3.8 & PostgreSQL — Preventing WAL Bloat, Failover Slots, and Outbox EventRouter"
category: Dev
lang: en
ref: cdc-debezium-postgresql-production-design
permalink: /en/posts/cdc-debezium-postgresql-production-design/
---

<dl class="facts">
  <div><dt>Debezium</dt><dd class="long">3.8.0</dd></div>
  <div><dt>Supported</dt><dd class="long">PG 15–19</dd></div>
  <div><dt>Idle slot cap</dt><dd class="long">PG 18+</dd></div>
  <div><dt>Output plugin</dt><dd class="long">pgoutput</dd></div>
</dl>

Change Data Capture (CDC) reads the log a database already writes and streams it out as change events. In PostgreSQL that means decoding the Write-Ahead Log (WAL) through **logical decoding** and shipping the result to a broker such as Kafka. Debezium's PostgreSQL connector sits on top of that layer, and **Debezium 3.8.0.Final** went GA on **17 December 2026**. It adds support for PostgreSQL 19 and SQL Server 2025, and the PostgreSQL connector gains an option to drain the replication stream during shutdown plus faster `pgoutput` string decoding.

What makes CDC hard in production is rarely the core loop of "capture the change and send it to Kafka". It is the **failure modes around it**. Stop the connector after the slot exists and WAL piles up until the primary's disk fills. Let the slot get invalidated and you are back to a fresh snapshot. Promote the primary and the logical slot is gone; re-snapshot an old outbox table and events you already sent go out again. This article lays out what to decide before putting CDC into production, in code and SQL, against **Debezium 3.8.0.Final and PostgreSQL 15–19**.

1. CDC architecture and logical replication — WAL, slots, publications, snapshots
2. What changed in Debezium 3.8.0.Final and PostgreSQL 15–19 compatibility
3. WAL bloat and three layers of defense — `max_slot_wal_keep_size`, `idle_replication_slot_timeout`, `heartbeat.action.query`
4. Failover Slots, zero-drama `pg_upgrade`, and snapshot strategy
5. Outbox EventRouter SMT in practice, and the usual traps
6. Monitoring SQL, incident runbook, and a pre-deployment checklist

## 1. CDC Architecture and Logical Replication

### 1.1 The three parts of WAL-based CDC

Every change in PostgreSQL is written to the **WAL** before it overwrites a table page. Logical decoding reads that physical log and turns it into logical messages ("this row in this table changed this way"). Three parts make it work.

- **Output plugin**: turns WAL records into a format a consumer can read. PostgreSQL ships `pgoutput`, which PostgreSQL's own logical replication uses too. Debezium supports `pgoutput` and the community-maintained `decoderbufs`, and the **default for `plugin.name` is `decoderbufs`**, so you must set `pgoutput` explicitly when you want it.
- **Replication slot**: a persistent object that remembers where decoding is and which WAL has not been consumed yet. While the slot exists, PostgreSQL will not remove WAL before its position, nor the system catalog rows decoding still needs. Slot names are unique across the cluster, and only one consumer can read a slot at a time.
- **Publication**: tells `pgoutput` which tables to publish. You can list tables (`CREATE PUBLICATION cdc_pub FOR TABLE public.orders, public.order_items;`) or use `FOR ALL TABLES`. If the publication is `FOR ALL TABLES` while the connector's `table.include.list` is small, the slot still decodes every table's changes. Do not leave filtering only to the connector; put it in the publication as well.

`REPLICA IDENTITY` belongs here too. The `before` image of `UPDATE` and `DELETE` events is built from the primary key or the columns named by `REPLICA IDENTITY`. Tables without a primary key should use `REPLICA IDENTITY FULL` or be left out of CDC. `FULL` on a keyless, busy table inflates WAL substantially.

```mermaid
flowchart TD
  A["Application transaction<br/>INSERT · UPDATE · DELETE"] --> B["PostgreSQL WAL<br/>wal_level = logical"]
  B --> C["Logical decoding pgoutput<br/>publication filter"]
  C --> D["Replication slot<br/>restart_lsn<br/>confirmed_flush_lsn"]
  D --> E["Debezium connector<br/>snapshot · offsets<br/>schema history"]
  E --> F["Kafka topics<br/>topic.prefix.schema.table"]
  F --> G["Downstream consumers<br/>inbox deduplication"]
```

### 1.2 The two LSNs a slot remembers, and at-least-once delivery

The first columns to look at in `pg_replication_slots` are the two LSNs.

| Column | Meaning | How to read it in operations |
|---|---|---|
| `restart_lsn` | Position of the **oldest WAL PostgreSQL cannot remove yet** for this slot | Its distance from `pg_current_wal_lsn()` is the WAL the slot is pinning |
| `confirmed_flush_lsn` | Position the consumer **confirmed it has received** | If it lags `restart_lsn`, decoding/resend is in progress or `restart_lsn` cleanup is slow |
| `active` / `inactive_since` | Streaming now, or since when it has been idle | A long `active=false` means a failed or stopped connector, or an abandoned slot |
| `wal_status` | `reserved`, `extended`, `unreserved`, `lost` | `unreserved` warns that WAL may be removed at the next checkpoint; `lost` is unusable |
| `safe_wal_size` | WAL bytes that can still be written before the slot is `lost` | `NULL` when `max_slot_wal_keep_size` is `-1` or the slot is `lost` |

One property matters a lot: **a slot's current position is persisted only at checkpoint**. If the server crashes, the slot can rewind to the last checkpoint and changes since then are sent again. Add the gap between Kafka Connect offset commits and WAL streaming, and Debezium CDC is **at-least-once**. Duplicates are normal; consumers must deduplicate by the event `id` or a domain key. The inbox pattern and retry/DLQ design on the consuming side are covered in [Transactional Outbox in Practice](/en/posts/transactional-outbox-pattern/) and [Kafka Consumer Retry and DLQ Design](/en/posts/kafka-consumer-retry-dlq-design/).

### 1.3 PostgreSQL settings and privileges to settle before go-live

`wal_level` only changes at server start (restart needed), and sender and slot counts need headroom. **PostgreSQL 19 has an exception**: even with `wal_level=replica`, the server raises `effective_wal_level` to `logical` as soon as one logical slot exists, and drops it back to `replica` when the last logical slot is dropped or invalidated. Synced logical slots on a standby can be invalidated when that happens, so if you run standbys, set `wal_level=logical` explicitly on the primary.

```sql
-- postgresql.conf (wal_level needs a restart; the rest apply on reload)
wal_level = logical
max_wal_senders = 20          -- standbys + connectors + reconnect headroom
max_replication_slots = 20    -- physical slots + logical slots + replacement headroom
max_slot_wal_keep_size = '20GB'      -- WAL a slot may retain (invalidate on overflow)
idle_replication_slot_timeout = '3d' -- PostgreSQL 18+, idle slot time cap (invalidate on overflow)
```

```sql
-- Dedicated replication role, separate from the application account
CREATE ROLE debezium LOGIN PASSWORD :'debezium_password';
ALTER ROLE debezium WITH REPLICATION;
GRANT USAGE ON SCHEMA public TO debezium;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO debezium;
GRANT EXECUTE ON FUNCTION pg_logical_emit_message(boolean, text, text) TO debezium;

-- Create publications up front so the connector does not need superuser
CREATE PUBLICATION cdc_pub FOR TABLE public.orders, public.order_items, public.outbox;
```

`pg_logical_emit_message` grants `EXECUTE` to `PUBLIC` by default, but on a hardened cluster where that was revoked you need the `GRANT EXECUTE` above. If you let the connector create the publication, `pgoutput` requires `CREATE` or superuser, so it is better to create the publication up front and set `publication.autocreate.mode=disabled` to fail fast on misconfiguration.

### 1.4 Where the snapshot ends and WAL streaming begins

On first start the connector reads tables at a consistent point (`REPEATABLE READ`) and emits **snapshot** events (`op=r`), then streams WAL from that LSN onward. If the snapshot fails partway, the offset is not marked complete, so a restart begins the snapshot from scratch. For large tables, watch whether the snapshot finishes and how much WAL accumulates meanwhile (the LSN gap from 1.2). Snapshot modes and their traps are in 4.3.

## 2. What Changed in Debezium 3.8.0.Final and PostgreSQL 15–19 Compatibility

### 2.1 Baseline: 3.8.0.Final (2026-12-17)

As of 22 December 2026, the Debezium 3.8 test matrix is:

| Component | 3.8.0.Final baseline | Note |
|---|---|---|
| Java | 17+ (connectors), 21+ (Server, Operator, Outbox, Quarkus extension) | Some features such as the AI decision SMT need 21+ |
| Kafka Connect | 3.1 or later | |
| PostgreSQL | **15, 16, 17, 18, 19** | PostgreSQL 14 left the matrix after upstream EOL on 2026-11-12 (dbz#3178) |
| Output plugins | `pgoutput`, `decoderbufs` | `pgoutput` is built into PostgreSQL |
| PostgreSQL JDBC | `42.7.15` | Security release |

The other headlines of this release are a new Elasticsearch sink connector, the JDBC sink defaulting to the shared sink framework, and a rebuilt Oracle transaction buffer. For our topic, the PostgreSQL connector and its surroundings look like this.

### 2.2 PostgreSQL connector changes

| Change | Default / condition | Operational impact |
|---|---|---|
| `database.shutdown.drain.timeout.ms` | `0` (disabled) | When the server cuts the regular connection during a fast shutdown, the connector keeps reading the replication stream for a limited time and confirms the last processed commit LSN (dbz#2951). `pg_upgrade` on PG 17+ migrates a logical slot only if all its changes are confirmed, so enable this for a smoother major upgrade |
| `pgoutput` string decoding optimization | Always | 1.4–2x throughput for length-prefixed strings and up to 4.6x for null-terminated strings, with lower GC pressure (dbz#2710) |
| `include.schema.comments` | `false` | When enabled, column comments read at snapshot or schema refresh travel in the event schema documentation (dbz#2534) |
| Slot/offset mismatch warnings | Always | At startup the connector warns when the slot and stored offset do not line up, and logs periodic warnings while waiting, pointing at `offset.mismatch.strategy` (dbz#1337) |
| `text[]` / `varchar[]` defaults | Fixed | Array defaults such as `DEFAULT '{}'` now appear in the schema (dbz#1269) |
| `NULL` elements in `ENUM` arrays | Schema change | `ARRAY['plain', NULL]` is preserved. The element schema becomes optional instead of required, producing a new Avro / Schema Registry version (dbz#2771) |
| `VARBIT(1)` mapping | Schema change | Emitted as `io.debezium.data.Bits` (BYTES), not boolean. `BIT(1)` is still boolean (dbz#2772) |
| PostgreSQL 19 support | — | Tested against PostgreSQL 19 with both `pgoutput` and `decoderbufs`, and `quay.io/debezium/postgres:19` is available (dbz#2228) |

Beta1 also fixed a PostgreSQL connector that **retried an invalidated replication slot forever while the task stayed `RUNNING`**. If 3.7 or earlier showed a green connector while the slot was `lost`, 3.8 surfaces a failure. Watching the slot state directly in monitoring is still essential.

### 2.3 What to check before upgrading — JDBC driver and downstream contracts

- **JDBC 42.7.15**: if you pass `ssl` with an invalid value and no `sslmode`, the driver now rejects it. If you pass driver properties through to the connector or JDBC sink, set `sslmode` explicitly.
- **PostgreSQL 14**: no longer supported. If you still run 14, upgrade to 15–19 alongside moving to Debezium 3.8.
- **Schema contracts**: the `ENUM` array element schema (now optional) and `VARBIT(1)` (BOOLEAN to BYTES) can break downstream deserialization. Check Schema Registry compatibility and consumer code first.
- **JDBC sink**: legacy mode is gone and `buffer.mode` defaults to `deduplication` (only the newest event per key within a batch). To write every event, set `buffer.mode=passthrough`.
- **Debezium Server**: the Kafka sink's `wait.message.delivery.timeout.ms` now defaults to `0`, deferring to the producer's `delivery.timeout.ms`. If you relied on 30 seconds, set it explicitly.

### 2.4 Baseline connector configuration

This is the baseline to register through the Kafka Connect REST API. Leaving out `plugin.name` silently selects `decoderbufs`, so setting `pgoutput` is the first checkpoint.

```json
{
  "name": "commerce-cdc",
  "config": {
    "connector.class": "io.debezium.connector.postgresql.PostgresConnector",
    "tasks.max": "1",
    "database.hostname": "pg-primary.internal",
    "database.port": "5432",
    "database.user": "debezium",
    "database.password": "${file:/opt/kafka/secrets/pg.properties:debezium_password}",
    "database.dbname": "commerce",
    "topic.prefix": "commerce",
    "plugin.name": "pgoutput",
    "slot.name": "debezium_commerce",
    "slot.drop.on.stop": "false",
    "publication.name": "cdc_pub",
    "publication.autocreate.mode": "disabled",
    "table.include.list": "public.orders,public.order_items,public.outbox",
    "schema.history.internal.kafka.bootstrap.servers": "kafka-1:9092,kafka-2:9092",
    "schema.history.internal.kafka.topic": "schema-changes.commerce",
    "heartbeat.interval.ms": "10000",
    "heartbeat.action.query": "SELECT pg_logical_emit_message(false, 'heartbeat', now()::varchar)",
    "status.update.interval.ms": "10000",
    "database.shutdown.drain.timeout.ms": "120000",
    "provide.transaction.metadata": "false"
  }
}
```

`tasks.max` is 1 for the PostgreSQL connector. `topic.prefix` must not be changed later, and the schema history topic (`schema.history.internal.kafka.topic`) should be compacted. `slot.drop.on.stop` defaults to `false`, and Debezium's documentation marks it as test-only.

## 3. WAL Bloat and Three Layers of Defense

### 3.1 How a slot ends up pinning WAL

There is one WAL for the whole cluster and slots are **per database**. That asymmetry causes most incidents.

- **Another database on the same instance is busy**: when the captured database is quiet, its slot receives nothing and `confirmed_flush_lsn` stops moving. Meanwhile the slot pins WAL produced by the other database too.
- **Captured tables are quiet but other tables are busy**: with a `FOR ALL TABLES` publication, or when the connector decodes every table and filters by `table.include.list`, the connector emits few events, so offset commits and LSN acknowledgements are rare.
- **The connector is stopped, failed, or deleted**: `slot.drop.on.stop=false` leaves the slot behind. Delete the connector without dropping the slot and WAL grows forever.
- **An abandoned test slot**: a test chart or another tool left a slot behind. Check `pg_replication_slots` first.
- **A long snapshot**: while the snapshot runs, streaming stays at the snapshot's starting LSN.

You see `pg_wal` grow, `wal_status` drop from `extended` to `unreserved`, and eventually a full disk. Once `unreserved`, WAL is removed at the next checkpoint and the slot becomes `lost`.

### 3.2 Layer one — keep the slot moving on low-traffic databases: `heartbeat.action.query`

The first move is to give the slot a reason to advance. `heartbeat.interval.ms` alone makes Debezium emit **connector-side heartbeat records** (default topic `__debezium-heartbeat.<topic.prefix>`), but **creates no WAL record in PostgreSQL**. With no new change there is no new LSN to confirm, and the slot stands still. Pair it with `heartbeat.action.query` so a real change is written to WAL periodically. There are two ways.

**Option A — table-less messages (PostgreSQL 14+, `pgoutput` only)**

```json
"heartbeat.interval.ms": "10000",
"heartbeat.action.query": "SELECT pg_logical_emit_message(false, 'heartbeat', now()::varchar)"
```

`pg_logical_emit_message` writes a logical decoding message straight into WAL. Debezium reads it as a message event with `op: "m"` and by default emits it to `<topic.prefix>.message`. No table, grants, or publication entry are needed, and `message.prefix.include.list` / `message.prefix.exclude.list` can filter it alongside other message prefixes.

**Option B — updating a heartbeat table**

```sql
CREATE TABLE public.debezium_heartbeat (
    id         int PRIMARY KEY,
    updated_at timestamptz NOT NULL
);
INSERT INTO public.debezium_heartbeat (id, updated_at) VALUES (1, now())
ON CONFLICT (id) DO NOTHING;
ALTER PUBLICATION cdc_pub ADD TABLE public.debezium_heartbeat;
GRANT SELECT, INSERT, UPDATE ON public.debezium_heartbeat TO debezium;
```

```json
"heartbeat.interval.ms": "10000",
"heartbeat.action.query": "INSERT INTO public.debezium_heartbeat (id, updated_at) VALUES (1, now()) ON CONFLICT (id) DO UPDATE SET updated_at = excluded.updated_at"
```

The heartbeat table **must be part of the publication**. Without it the WAL record exists but the connector never consumes it, so the slot does not advance. Once the table exists, its changes flow to a Kafka topic too: include it in `table.include.list` and have consumers ignore it, or filter it out. Either way, a 10–30 second interval is enough, and `message.prefix.exclude.list=heartbeat` or an SMT predicate keeps downstream topics clean.

Know `lsn.flush.mode` as well. The default `connector` acknowledges LSNs as change events are processed. `connector_and_driver` lets the JDBC driver's keep-alive acknowledge the server-reported LSN even without change events, so the slot follows unmonitored WAL activity (`CHECKPOINT`, `VACUUM`, `pg_switch_wal()`). However, the slot can then run ahead of the stored offset, so set `offset.mismatch.strategy` to `trust_slot` or `trust_greater_lsn`. If `heartbeat.interval.ms=0` and `provide.transaction.metadata=false`, the connector internally sets the heartbeat interval to 10 minutes (600000 ms).

### 3.3 Layers two and three — a time cap and a size cap

Heartbeats are prevention. The two caps are what **protect the primary** when something has gone wrong. Since PostgreSQL 18 you can cap both size and time.

| | Size cap `max_slot_wal_keep_size` | Time cap `idle_replication_slot_timeout` |
|---|---|---|
| Introduced | PostgreSQL 13+ | **PostgreSQL 18+** |
| Default | `-1` (unlimited) | `0` (disabled) |
| Unit | MB when no unit is given | Seconds when no unit is given |
| What it measures | How far `restart_lsn` trails the current LSN | How long the slot has been idle, from `pg_replication_slots.inactive_since` |
| When invalidation happens | At checkpoint | At checkpoint (a manual `CHECKPOINT` forces it) |
| `invalidation_reason` | `wal_removed` | `idle_timeout` |
| Exemptions | — | Slots that never reserved WAL, and `synced=true` slots on a standby |

The size cap is a choice to **save the disk and sacrifice CDC**. Exceed it and the slot is invalidated at the next checkpoint, WAL is removed, and the connector must take a fresh snapshot. Size the limit below the disk headroom minus WAL archive and standby needs, and alert well before it fires. When `max_slot_wal_keep_size` is set, `pg_replication_slots.safe_wal_size` shows the remaining headroom.

The time cap catches what the size cap misses: **a low-traffic database whose slot is idle but still pins catalog rows**. A quiet database's slot can trail by only a little WAL yet sit idle for days, pinning `catalog_xmin` and driving catalog and table bloat, or even toward the transaction ID wraparound safety line (see [PostgreSQL VACUUM and Autovacuum Tuning](/en/posts/postgresql-vacuum-autovacuum-tuning/)). The time cap invalidates such slots with `idle_timeout`. An invalidated slot is not dropped; it stays in `pg_replication_slots` until you call `pg_drop_replication_slot()`. The server logs `invalidating obsolete replication slot`.

The time cap has a subtle trap: **`inactive_since` is reset to the current time when the server restarts**. One restart gives every abandoned slot a fresh full timeout. The setting is applied on reload (`sighup`), and the check runs at checkpoint, so invalidation can lag by up to `checkpoint_timeout`. It also means pausing a live connector for more than the timeout and resuming later can find the slot already invalidated.

```mermaid
flowchart TD
  A["WAL pinned by a slot grows<br/>check pg_replication_slots"] --> B{"Does heartbeat.action.query<br/>create WAL on low-traffic databases?"}
  B -->|"Yes"| C["Slot keeps advancing<br/>catalog_xmin is released"]
  B -->|"No"| D{"PG 18+ and<br/>idle_replication_slot_timeout set?"}
  D -->|"Yes"| E["After the timeout, idle_timeout<br/>slot invalidated · re-snapshot"]
  D -->|"No"| F{"Is max_slot_wal_keep_size<br/>set?"}
  F -->|"Yes"| G["Over the cap, wal_removed<br/>slot invalidated · primary protected"]
  F -->|"No"| H["pg_wal fills the disk<br/>primary outage"]
  C --> I["Monitor safe_wal_size · inactive_since<br/>keep a re-snapshot runbook ready"]
  E --> I
  G --> I
```

### 3.4 All three layers in one configuration

```ini
# postgresql.conf — apply with ALTER SYSTEM + pg_reload_conf() (wal_level still needs a restart)
wal_level = logical
max_slot_wal_keep_size = '20GB'
idle_replication_slot_timeout = '3d'   # PostgreSQL 18+
checkpoint_timeout = '5min'            # invalidation check cadence — shorter means faster action
```

```properties
# Connector — give the slot a reason to advance, and drain on shutdown
heartbeat.interval.ms=10000
heartbeat.action.query=SELECT pg_logical_emit_message(false, 'heartbeat', now()::varchar)
message.prefix.exclude.list=heartbeat
status.update.interval.ms=10000
offset.flush.interval.ms=60000
database.shutdown.drain.timeout.ms=120000
```

Debezium recommends setting `database.shutdown.drain.timeout.ms` longer than `offset.flush.interval.ms` (60 s default) plus `status.update.interval.ms` (10 s default). That is 70 seconds plus time to process the remaining changes, so 120 seconds is a reasonable value. The option is ignored when `lsn.flush.mode=manual`.

The roles fit together like this. **Heartbeats** keep slots moving. The **time cap** stops an idle slot from pinning an old `catalog_xmin`. The **size cap** stops WAL from outgrowing the disk in the meantime. A size cap alone misses bloat on low-traffic databases; a time cap alone misses a write burst. Set both.

## 4. Failover Slots, Zero-Drama `pg_upgrade`, and Snapshot Strategy

### 4.1 Promoting a primary used to lose the slot — Failover Slots (PostgreSQL 17+)

Logical slots used to live only on the primary. Promote a standby and the slot is gone, so the connector has no position to continue from: you re-snapshot or lose everything in between. PostgreSQL 17 introduced **failover slots**: a logical slot created with `failover=true` is synchronized periodically to standbys so consumption can resume at the same LSN after promotion.

The configuration spans the connector, the primary, and the standby.

- **Connector**: `slot.failover=true` (Debezium 3.0.5+, effective only when connecting to a PostgreSQL 17+ primary). The connector creates the slot, so an existing slot must be recreated to pick up the flag.
- **Standby (`postgresql.conf`)**: use a physical slot via `primary_slot_name`, set `hot_standby_feedback=on` and `sync_replication_slots=on`, and include **`dbname=` in `primary_conninfo`**. `dbname` is used only for slot synchronization.
- **Primary (`postgresql.conf`)**: `synchronized_standby_slots='standby_a'` (the standby's physical slot name). Logical WAL senders wait until the standby confirms receipt of WAL, so a consumer cannot run ahead of the standby and leave a data gap right after promotion.

```sql
-- Primary: check that the slot is failover-enabled
SELECT slot_name, failover, synced, active, wal_status
FROM pg_replication_slots
WHERE slot_name = 'debezium_commerce';

-- Standby: check failover readiness before promotion
SELECT slot_name, (synced AND NOT temporary AND invalidation_reason IS NULL) AS failover_ready
FROM pg_replication_slots
WHERE slot_name = 'debezium_commerce';

-- When a manual sync is needed (automatic slotsync is recommended; manual is for testing)
SELECT pg_sync_replication_slots();
```

```mermaid
sequenceDiagram
  participant P as Primary (PG 17+)
  participant S as Standby
  participant D as Debezium connector
  D->>P: Streams with slot.failover=true logical slot
  Note over S: primary_slot_name · sync_replication_slots=on<br/>hot_standby_feedback=on · dbname included
  P->>S: WAL streaming (physical slot standby_a)
  S->>S: slotsync worker syncs failover slot
  Note over P: synchronized_standby_slots=standby_a<br/>consumer cannot outrun the standby
  Note over P: Primary failure
  S->>S: Promotion (synced=true · not temporary)
  D->>S: Point connector database.hostname at the new primary
  S-->>D: Streaming resumes at the same LSN
```

Follow Debezium's recovery procedure after promotion. **Do not drop or recreate the slot.** Pause the connector, confirm the slot is intact, point it at the new primary, and resume. A slot on the standby is usable only if it had become persistent (`synced=true`, `temporary=false`) before promotion; a temporary synced slot is removed at promotion. Make the `failover_ready` query a habit before any planned promotion.

PostgreSQL 19 makes this easier to operate. `pg_sync_replication_slots()` retries slots that the standby could not persist yet because it lacked WAL, and `pg_stat_replication_slots.slotsync_skip_count` / `slotsync_last_skip` plus `pg_replication_slots.slotsync_skip_reason` (`wal_not_flushed`, `wal_or_rows_removed`, `no_consistent_snapshot`, `slot_invalidated`) let you see in SQL why synchronization was skipped. You no longer have to find out from logs that slot sync has silently fallen behind.

### 4.2 `pg_upgrade` and preserving logical slots

`pg_upgrade` migrates logical slots **only when the old cluster is version 17.0 or later**. Older slots are silently ignored. The PostgreSQL documentation lists the conditions.

- The new cluster's `wal_level` must be `replica` or `logical`.
- The new cluster's `max_replication_slots` must be at least the number of slots in the old cluster.
- Output plugins used by the old cluster's slots must be installed in the new executable directory and listed in `output_plugin_libraries`.
- **The old cluster must have replicated (confirmed) all transactions and logical decoding messages to its subscribers.** Any unconsumed WAL left for a slot fails the upgrade.
- Every slot must be usable (`conflicting=false`, not invalidated).
- The new cluster must have no permanent logical slots (temporary slots only).

Step by step:

1. **Pre-checks**: confirm the old cluster is 17.0 or later, no slot is invalidated (`conflicting=false`), and `output_plugin_libraries` is right.
2. **Prepare the drain**: enable `database.shutdown.drain.timeout.ms` on the connector and wait until every slot has caught up with WAL.
3. **Stop the connector cleanly**: let Kafka Connect commit offsets. Leave the slot in place (do not use `slot.drop.on.stop`).
4. **Run `pg_upgrade`**: upgrade with `--link` or `--copy` and start the new cluster.
5. **Verify and resume**: check the slot and its LSN in `pg_replication_slots` on the new cluster, then resume the connector. Re-register the connection details if the host changed.

Debezium 3.8's `database.shutdown.drain.timeout.ms` plays a part here. Even when a fast shutdown cuts the regular connection, the connector keeps reading the replication stream for the configured time, confirms remaining changes, and confirms the last processed commit LSN. Set it longer than `offset.flush.interval.ms` (60 s) + `status.update.interval.ms` (10 s) + remaining processing time. However, **do not use `slot.drop.on.stop` for upgrades**; Debezium's documentation calls it test-only. PostgreSQL 19 also optimized `pg_upgrade`'s caught-up check to examine only the most-behind slot per database, cutting the check time on clusters with many slots. For backups and PITR around the upgrade, see [PostgreSQL Backup, PITR, and DR Design](/en/posts/postgresql-backup-pitr-dr-design/); for the full PostgreSQL 19 story, see [PostgreSQL 19](/en/posts/postgresql-19/).

### 4.3 Snapshot strategy — `snapshot.mode` and incremental snapshot signals

`snapshot.mode` decides when the connector reads whole tables. Misread the default and topics fill with the same rows again on every restart.

| `snapshot.mode` | When it snapshots | When to use |
|---|---|---|
| `initial` (default) | Once, when there are no offsets | First rollout. Restarts stream from the stored LSN |
| `initial_only` | Snapshots once and stops without streaming | Initial load only (e.g., Debezium Engine) |
| `no_data` | No snapshot. With no offsets, streams from when the slot was created | Only when you are sure all data of interest is still in WAL. Cannot backfill new tables |
| `when_needed` | No offsets, or the stored LSN is no longer available | Recovery after an invalidated slot or lost LSN |
| `always` | Full snapshot on every start | **Never as a production default.** Every restart re-emits old rows as `op=r` |

The trap with `always` is not just duplicates. Every restart re-reads large tables while streaming falls behind, and if an outbox table is in the snapshot, already-published events go out again (5.3). For backfilling a new table, use an **incremental snapshot signal** instead of `always`.

```sql
-- Signal table: the basic shape is three columns — id, type, data
CREATE TABLE public.debezium_signal (
    id   varchar(42) PRIMARY KEY,
    type varchar(32) NOT NULL,
    data varchar(2048)
);

-- Re-read past rows of orders without stopping the stream
INSERT INTO public.debezium_signal (id, type, data)
VALUES ('backfill-orders-20261222', 'execute-snapshot',
        '{"data-collections": ["public.orders"], "type": "incremental"}');
```

Include the signal table in the publication and set `signal.data.collection=public.debezium_signal` on the connector (the default channel is `signal.enabled.channels=source`). In 3.8 the `signal.data.collection` setting is validated at configuration validation time and reports at startup whether the table exists, has the right form, and still has at least three columns after column filtering (dbz#2633). However `signal.data.collection.validation.enabled` defaults to `false`, so set it to `true` to enforce validation. The signal table produces change events like any other table, so either keep it out of `table.include.list` or make consumers and SMTs ignore it.

## 5. Outbox EventRouter SMT in Practice and the Usual Traps

### 5.1 What EventRouter does, and the default columns

The **Transactional Outbox pattern** writes business data and the event to publish in the same database transaction, then streams the outbox table over CDC, closing the gap between "DB committed" and "event not sent". Debezium's `io.debezium.transforms.outbox.EventRouter` SMT turns one outbox row into one Kafka message. The default table shape and options are:

| Outbox column (default) | SMT option | Effect |
|---|---|---|
| `id` | `table.field.event.id` | Event identifier goes into the `id` message header. The consumer's dedupe key |
| `aggregateid` | `table.field.event.key` | Becomes the message **key**. Same key, same partition, so order is kept |
| `aggregatetype` | `route.by.field` | Becomes part of the topic name |
| `type` | `table.fields.additional.placement` to header/envelope | Event kind (e.g., `OrderCreated`) |
| `payload` | `table.field.event.payload` | Message value. A JSON string by default, a JSON object when expansion is enabled |

The topic name comes from `route.topic.replacement`, default `outbox.event.${routedByValue}`, where `${routedByValue}` is replaced with the `aggregatetype` value. `aggregatetype=order` goes to `outbox.event.order`. `table.expand.json.payload=true` expands the escaped JSON string into real JSON; pair it with `value.converter=org.apache.kafka.connect.json.JsonConverter` and `value.converter.schemas.enable=false`.

### 5.2 Production configuration — apply EventRouter to the outbox only

The connector sends other tables, heartbeats, and logical message events down the same SMT pipeline. Enabling EventRouter globally makes it try to transform records that are not outbox-shaped, which causes errors or silently drops them. Always restrict it with a **predicate to the outbox topic**.

```properties
# Apply EventRouter only to the outbox table
transforms=outbox
transforms.outbox.type=io.debezium.transforms.outbox.EventRouter
transforms.outbox.predicate=isOutbox
transforms.outbox.route.by.field=aggregatetype
transforms.outbox.route.topic.replacement=outbox.event.${routedByValue}
transforms.outbox.table.field.event.id=id
transforms.outbox.table.field.event.key=aggregateid
transforms.outbox.table.field.event.payload=payload
transforms.outbox.table.expand.json.payload=true
transforms.outbox.table.fields.additional.placement=type:header:eventType,occurred_at:header:occurredAt,traceparent:header:traceparent
transforms.outbox.table.op.invalid.behavior=fatal
transforms.outbox.table.field.additional.missing=fatal

predicates=isOutbox
predicates.isOutbox.type=io.debezium.transforms.predicates.TopicNameMatches
predicates.isOutbox.pattern=.*\.outbox

value.converter=org.apache.kafka.connect.json.JsonConverter
value.converter.schemas.enable=false
```

The predicate `pattern` matches the record's topic name before routing (the default `topic.prefix.schema.table`, e.g., `commerce.public.outbox`). In `table.fields.additional.placement=column:placement[:alias]`, placement is `header`, `envelope`, or `partition`. A field placed in the `envelope` turns the message value into an envelope around `payload` and the extra fields, so agree on the consumer contract first. `source.lsn` and `txId` are not carried in the message by default; if you need ordering or trace propagation, put **columns such as `occurred_at` and `traceparent` on the outbox table** and emit them as headers as above.

### 5.3 Common traps — deletes, updates, and re-publishing from snapshots

```mermaid
sequenceDiagram
  participant A as Order service
  participant P as PostgreSQL
  participant D as Debezium + EventRouter
  participant K as Kafka
  participant C as Consumer
  A->>P: BEGIN
  A->>P: INSERT orders
  A->>P: INSERT outbox (type OrderCreated)
  A->>P: COMMIT
  P-->>D: WAL stream (public.outbox)
  D->>D: Check predicate, then EventRouter transform
  D->>K: outbox.event.order (key aggregateid)
  Note over K: Header id · eventType / value payload JSON
  K-->>C: Delivered in partition order
  C->>C: Inbox INSERT ON CONFLICT DO NOTHING
```

- **`DELETE` is filtered out automatically.** Deleting outbox rows for cleanup produces no event, and no tombstone is produced by default (`route.tombstone.on.empty.payload=false`). Clean up by dropping partitions rather than deleting rows; partition DDL is not a row event and never enters CDC.
- **`UPDATE` does not become an event.** `table.op.invalid.behavior` defaults to `warn`, which logs and skips; `error` only logs; `fatal` stops the connector. In production set `fatal` so code that accidentally updates the outbox surfaces early. It also means you cannot mix this with a polling relay that `UPDATE`s `published_at` on the same table.
- **Snapshots (`op=r`) pass through.** EventRouter re-publishes snapshot rows as events. With `snapshot.mode=always`, a re-snapshot, an incremental snapshot, or a new connector's first snapshot, old outbox rows still present are sent again. Before any re-snapshot, `DROP` expired partitions so the outbox is empty, or move the outbox to its own connector and keep it out of snapshots.
- **Heartbeat and message events stay outside the predicate.** Keep `op=m` messages from `pg_logical_emit_message` (`<topic.prefix>.message`) and `__debezium-heartbeat.<topic.prefix>` heartbeats out of EventRouter with the predicate. Adding `message.prefix.exclude.list=heartbeat` keeps topics tidy too.
- **Consumers still have to handle at-least-once.** Use the `id` header as the primary key of the consumer inbox table and process with `INSERT ... ON CONFLICT DO NOTHING` in the same transaction. Aggregates that depend on event order rely on the partition order of the `aggregateid` key; for compensation and cross-service sagas, see [Saga Pattern and Distributed Transactions](/en/posts/saga-pattern-distributed-transaction-design/). HTTP retry duplicates are a separate layer covered in [API Idempotency Keys in Practice](/en/posts/idempotency-key-design/).

```sql
-- Partitioned outbox: the partition key must be part of the primary key
CREATE TABLE public.outbox (
    id            uuid        NOT NULL,
    aggregatetype varchar(64) NOT NULL,
    aggregateid   varchar(128) NOT NULL,
    type          varchar(128) NOT NULL,
    payload       jsonb       NOT NULL,
    occurred_at   timestamptz NOT NULL,
    traceparent   text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
```

The `traceparent` column is the place to carry trace context already stored in the outbox, as described in [OpenTelemetry Distributed Tracing](/en/posts/opentelemetry-distributed-tracing-design/). For partition creation and retention, see [PostgreSQL Partitioning and Retention](/en/posts/postgresql-partitioning-retention-design/).

## 6. Monitoring SQL, Incident Runbook, and Pre-Deployment Checklist

### 6.1 SQL to watch slots and WAL

Put four numbers per slot on the dashboard: **remaining WAL (`safe_wal_size`)**, **idle time (`inactive_since`)**, **`wal_status` / `invalidation_reason`**, and **connector lag (the gap between `confirmed_flush_lsn` and the current LSN)**.

```sql
-- Logical slot state at a glance
SELECT
    slot_name,
    active,
    wal_status,
    safe_wal_size,
    pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn))          AS retained_wal,
    pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn))  AS unconsumed_wal,
    inactive_since,
    now() - inactive_since                                AS idle_for,
    invalidation_reason,
    failover,
    synced
FROM pg_replication_slots
WHERE slot_type = 'logical'
ORDER BY pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) DESC NULLS LAST;
```

```sql
-- pg_wal directory size and file count
SELECT count(*) AS wal_files, pg_size_pretty(sum(size)) AS wal_total
FROM pg_ls_waldir();

-- Decoding work per slot (PG 14+; large spill means decoding exceeds memory)
SELECT slot_name, total_txns, total_bytes, spill_txns, spill_count,
       pg_size_pretty(spill_bytes) AS spilled
FROM pg_stat_replication_slots;
```

Alert thresholds vary by team, but at minimum alert on these: `wal_status` is `unreserved` or `invalidation_reason` is not `NULL` (immediate); `safe_wal_size` falls below a threshold such as 5 GB (warning); a slot that should be running has `inactive_since` older than five minutes (warning); `unconsumed_wal` keeps growing (warning). Watch disk usage of `pg_wal` too. On the Debezium side, watch the Kafka Connect connector `state` (`RUNNING`/`FAILED`) and the task `trace`. Debezium 3.8 fixed invalidated slots masquerading as `RUNNING`, but "RUNNING with no events" remains a separate signal.

### 6.2 Incident runbook

| Symptom | Cause | Response |
|---|---|---|
| `wal_status=unreserved`, `safe_wal_size` dropping fast | Slow or stopped connector, low-traffic database, long snapshot | Check connector state and `heartbeat.action.query`. If invalidation is imminent, prepare the re-snapshot plan first |
| `invalidation_reason=wal_removed` / `idle_timeout` | Size or time cap exceeded | The slot is unusable. Drop it with `pg_drop_replication_slot()` and restart the connector with `snapshot.mode=when_needed`, or reset offsets and take a fresh snapshot. Changes in between are re-emitted; assume consumer duplicates |
| Slot is `lost` yet the connector keeps retrying | The infinite retry in 3.7 or earlier | Upgrading to 3.8 surfaces the task as failed. Drop the slot and re-snapshot |
| `pg_wal` nearly fills the disk | No cap configured, abandoned slot | Find the offending slot in `pg_replication_slots` and `pg_drop_replication_slot()` it; add disk in an emergency. Then set `max_slot_wal_keep_size` |
| Startup warning about slot/offset mismatch | Manual `pg_replication_slot_advance()`, `lsn.flush.mode=connector_and_driver`, slot recreation, lost offsets | Review `offset.mismatch.strategy`. Use `trust_offset` to detect potential data loss, `trust_slot`/`trust_greater_lsn` when you trust the slot |
| Connector `RUNNING`, no events | Table missing from the publication, `table.include.list` mismatch, `REPLICA IDENTITY` issue, no heartbeat | Check the publication with `pg_publication_tables`, slot `active` and `confirmed_flush_lsn`, and connector logs |
| Stream stops suddenly | Primary failure and promotion | Check that the promoted server has the slot with `synced=true` and not temporary. If so, change the host and resume; otherwise re-snapshot |
| Connector fails after an upgrade | `pg_upgrade` could not migrate the slot (old cluster before 17, catch-up failure, missing `output_plugin_libraries`) | Check slot state, create a new slot and re-snapshot. Re-check the conditions in 4.2 before retrying |

The failover recovery order bears repeating. Pause the connector, check `pg_replication_slots` on the promoted cluster for a slot with `failover=true`, `synced=true`, `temporary=false`, and `invalidation_reason IS NULL`. If it exists, change the connector's `database.hostname` to the new primary and resume. If the synced slot was temporary, it vanished at promotion, so catch up with `when_needed` or an incremental snapshot. For splitting read load and PgBouncer pooling, see [Read/Write Split and PgBouncer Design](/en/posts/database-read-write-split-pgbouncer-design/).

### 6.3 Pre-deployment checklist

- [ ] Set `wal_level=logical` on the primary. Do not rely on PG 19's automatic `effective_wal_level` switch when you run standbys.
- [ ] Size `max_wal_senders` and `max_replication_slots` for standbys, connectors, and replacement headroom.
- [ ] Give the dedicated replication role `REPLICATION`, `SELECT`, and `EXECUTE` on `pg_logical_emit_message`. Create publications up front and start with `publication.autocreate.mode=disabled`.
- [ ] Set `plugin.name=pgoutput` explicitly (the default is `decoderbufs`).
- [ ] Give every connector a unique `slot.name` and keep `slot.drop.on.stop=false`.
- [ ] Set `max_slot_wal_keep_size` below the disk headroom, and on PG 18+ set `idle_replication_slot_timeout`. Tell the team both invalidate only at checkpoint and a server restart resets the idle clock.
- [ ] Set `heartbeat.interval.ms` together with `heartbeat.action.query`: `pg_logical_emit_message` (PG 14+, pgoutput) or a heartbeat table included in the publication.
- [ ] Decide retention and filtering for the heartbeat and message topics (`__debezium-heartbeat.<topic.prefix>`, `<topic.prefix>.message`).
- [ ] Check `status.update.interval.ms` and `offset.flush.interval.ms`, and set `database.shutdown.drain.timeout.ms` longer than their sum. Drain is ignored with `lsn.flush.mode=manual`.
- [ ] Document `lsn.flush.mode` and `offset.mismatch.strategy`. With `connector_and_driver`, confirm the trust assumptions (`trust_slot`/`trust_greater_lsn`).
- [ ] On PG 17+, set `slot.failover=true`, the standby's `sync_replication_slots=on`, `hot_standby_feedback=on`, `primary_slot_name`, `dbname` in `primary_conninfo`, and the primary's `synchronized_standby_slots`. Check `failover_ready` before any promotion.
- [ ] Before `pg_upgrade`, verify old cluster 17.0+, slot catch-up, `output_plugin_libraries`, no invalidated slots, and no permanent slots in the new cluster.
- [ ] Keep `snapshot.mode=initial` as the default and never use `always`. Handle new tables and backfills with incremental snapshot signals and test them.
- [ ] Put a predicate (`TopicNameMatches`) on EventRouter, and verify `table.expand.json.payload=true`, `JsonConverter`, `schemas.enable=false`, and `table.op.invalid.behavior=fatal`.
- [ ] Drop expired outbox partitions before any re-snapshot to prevent re-publishing. Add ordering/tracing columns such as `occurred_at` and `traceparent` to the outbox.
- [ ] Monitoring: alert on `wal_status`, `safe_wal_size`, `inactive_since`, `invalidation_reason`, `unconsumed_wal`, `pg_wal` size, and connector/task state.
- [ ] Before upgrading to Debezium 3.8, check `ENUM` array schemas, `VARBIT(1)` to BYTES, and the JDBC 42.7.15 `ssl`/`sslmode` change in staging.
- [ ] Implement inbox deduplication keyed by the `id` header, assuming at-least-once delivery.

---

CDC is easy to start because PostgreSQL already writes the WAL it reads; production success depends on **how well you manage the persistent promise that is a slot**. Give the slot a reason to advance with heartbeats, protect the primary with time and size caps, carry promotions and upgrades with PG 17+ failover slots and the 3.8 drain option, and keep old outbox rows from re-publishing with a predicate and snapshot hygiene. With those four in place, Debezium 3.8 becomes a predictable event pipeline on PostgreSQL 15 through 19. From there, design consumption with an inbox and idempotency, and compensation flows with the saga pattern.
