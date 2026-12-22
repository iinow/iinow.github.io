---
layout: post
title: "Distributed ID Design in Practice — From UUID v4 Fragmentation to UUID v7, TSID, Snowflake, and PostgreSQL 18"
summary: "UUID v4 fragmentation, RFC 9562 UUID v7 bits and monotonicity, TSID and Snowflake clock traps, PostgreSQL 18/19 uuidv7(), MySQL BINARY(16), Hibernate 7.4."
image: /img/og/distributed-id-uuidv7-tsid-snowflake-design-en.png
image_alt: "Distributed ID Design in Practice — From UUID v4 Fragmentation to UUID v7, TSID, Snowflake, and PostgreSQL 18"
category: Dev
lang: en
ref: distributed-id-uuidv7-tsid-snowflake-design
permalink: /en/posts/distributed-id-uuidv7-tsid-snowflake-design/
---

<dl class="facts">
  <div><dt>UUID v7</dt><dd>RFC 9562</dd></div>
  <div><dt>TSID</dt><dd>64<small>bit</small></dd></div>
  <div><dt>PostgreSQL</dt><dd>18+</dd></div>
  <div><dt>Hibernate</dt><dd>7.4</dd></div>
</dl>

Choosing a table's primary key is a decision you make once during schema design and then barely touch. Yet it follows you for a decade or more, shaping write throughput, index size, partitioning, API security, and how data is merged across services. In the days of a single database with `AUTO_INCREMENT` or `BIGSERIAL`, this mostly just worked. Now rows are created in different services and regions, events travel through Kafka and webhooks, and Pods are replaced constantly in Kubernetes. If an ID is "a number the database hands out," bottlenecks and collisions show up quickly in this environment.

As of December 2026, the options have become fairly clear. RFC 9562 (May 2024) standardized UUID v7, PostgreSQL 18 (2025-09-25) shipped a native `uuidv7()`, and 19 (2026-11-19) added a `uuid`↔`bytea` cast plus the order-preserving `base32hex` encoding. In the Java world, Hibernate ORM 7.4.18.Final (2026-12-07, managed by Spring Boot 4.2.1) provides `UuidGenerator.Style.VERSION_7`, and when you need a 64-bit integer, TSID and Snowflake remain strong alternatives. This article explains **why** you would choose each one and **where** it breaks, in six parts with real settings and code.

1. Why the PK/ID choice drives performance and operations — limits of AUTO_INCREMENT, B-tree fragmentation of UUID v4, comparison table
2. RFC 9562 UUID v7 — bit layout, three ways to stay monotonic within a millisecond, security and privacy
3. Snowflake and TSID — clock rollback and worker ID traps for 64-bit IDs, and how ULID compares
4. PostgreSQL 18/19 `uuidv7()` and MySQL storage — `BINARY(16)`, `UUID_TO_BIN`, partitioning
5. Java, Spring Boot, and Hibernate 7 in practice — `VERSION_7`, uuid-creator, TSID, JSON serialization, the `Persistable` trap
6. Decision guide, migration, and an operations checklist

If you want to generate values or paste one in to inspect it, use the site's [UUID v7 generator](/en/online/uuid-v7/) and [TSID generator](/en/online/tsid/). Both compute entirely in your browser and send nothing to a server.

## 1. Why the DB PK/ID choice drives performance and operations

### 1.1 The limits of `AUTO_INCREMENT` and `BIGSERIAL`

Sequential integer primary keys are still the best choice for many workloads. They take 8 bytes, increase monotonically so B-tree inserts happen only at the right edge, and are easy for humans to read. The problem begins with the premise that the value belongs to **one database's sequence**.

- **A single bottleneck in distributed systems**: the sequence is owned by one database instance. If several services share a numbering scheme, they must ask a central database or a dedicated ID service on every write, and that round trip sits in the write path. Sequence caches (`CACHE`) and Hi/Lo block allocation reduce the round trips, but now you add operational state — the list of participants holding blocks — and gaps whenever a participant restarts.
- **Multi-database and shard collisions**: two databases each running `BIGSERIAL` will hand out the same numbers. To merge data later or load it into an analytics store without PK collisions, you must manually split offsets (push a shard ID into the high bits) or maintain a mapping table.
- **Exposed sequence numbers, scale, and IDOR**: a URL like `/orders/1001` tells you the system's size and creation order, and you can guess the next value (`1002`) to try accessing it. **IDOR (Insecure Direct Object Reference)** starts exactly here. Without an authorization check, changing one digit opens someone else's order. Hiding the PK can never replace authorization, but sequential numbers make guessing and bulk enumeration far too easy.
- **Gaps from rollbacks and caches**: sequences are non-transactional. With `CACHE 100`, a restart skips a hundred values, and a failed insert still consumes a number. The assumption that "the number equals the row count" breaks.

In short, for a single database, a single service, and an internal ID never exposed to the outside, a `BIGINT` sequence is the simplest and best choice. If any one of those premises fails, look at the other options.

### 1.2 B-tree fragmentation of random `UUID v4`

A UUID v4 is 122 bits of randomness. Any node can generate one with virtually no collision risk, and you cannot learn the generation time or order from it. The flip side is that it has **no ordering at all**. Each new row's key scatters across the index, which costs a B-tree as follows.

**MySQL InnoDB — the clustered index is the table**

InnoDB stores rows in primary-key order in a **clustered index** (a B+tree), and every secondary index entry carries the PK value. Inserting random PKs means:

- Every insert lands on a random leaf page. When the page fills, a **page split** occurs, leaving both halves roughly half full, and that free space rarely fills again. The table file grows even for the same row count, the buffer pool has more pages to hold, and cache misses rise.
- Each insert has to read and rewrite a random leaf page, which increases **write amplification**. Secondary indexes insert in the same random order, and each one duplicates the 16-byte PK, so every index is larger than with an 8-byte integer PK.
- With a sequential PK, inserts only touch the rightmost page, splits only happen at the right edge, and pages stay far fuller. Bulk insert benchmarks commonly show the table size roughly doubling with random keys.

**PostgreSQL — the heap is unordered, but the index is not**

PostgreSQL appends tuples to the heap without regard to physical order, so table page splits are much less of an issue than in InnoDB. The unique B-tree index created by the primary key constraint, however, still receives random keys and suffers the same leaf splits and cache misses. On top of that:

- Updating random index pages increases **WAL volume**, and the first modification of a page after a checkpoint adds **full page writes**, making WAL even bigger.
- Frequent random updates and page splits cause index bloat that must be reclaimed with `REINDEX` or `VACUUM`.
- A `uuid` key is 16 bytes versus 8 for `bigint`, so every B-tree index entry is that much larger, and range scans and page splits pay more in comparison and sorting.

Put the other way: if the primary key is only ever used for single-row lookups (`WHERE id = ?`) and write volume is low, UUID v4 is fine. The problems are time-range queries, newest-first ordering, bulk writes, and index size. The rest of this article addresses those.

### 1.3 What a distributed ID actually needs

Before comparing candidates, it helps to list the requirements.

| Requirement | Meaning | When it breaks |
|---|---|---|
| Global uniqueness | IDs minted on different nodes/regions without coordination never collide | PK conflicts, data loss |
| Time sortability (k-sorted) | Creation order matches storage order | Index fragmentation, expensive newest-first sorts |
| Compact size | 8–16 bytes, cheap even when duplicated into indexes | Bloated tables and indexes |
| Unpredictability | Outsiders cannot guess the next value or the scale | Enumeration, IDOR attempts |
| Operability | Clock trouble fails safely with no duplicates or reversals | Broken data integrity |

The last row is the one most often forgotten. Both UUID v7 and Snowflake **depend on the clock**, so you must design how they behave when the clock moves backward or issuance bursts within the same millisecond. And because no single ID satisfies everything, production systems often **separate the internal PK from the external public ID**. For example, use an 8-byte `BIGINT` (or TSID) for joins and foreign keys, and keep an unpredictable `public_id uuid` for API responses and URLs. That lets you optimize internal ordering and size separately from external non-exposure.

### 1.4 Comparing the candidates

| Candidate | Size | Time-ordered | Uniqueness | Main pitfall |
|---|---|---|---|---|
| `BIGINT` IDENTITY / BIGSERIAL | 8 bytes | Yes | DB sequence (central) | Single-DB bottleneck, shard/multi-DB collisions, exposed sequence |
| UUID v4 | 16 bytes | No | 122 random bits | B-tree fragmentation, index bloat, cannot sort by time |
| UUID v7 | 16 bytes | Yes (ms) | Random + optional counter | Timestamp exposure; same-ms order depends on implementation |
| ULID | 16 bytes (26 chars) | Yes (ms) | 80 random bits | Not an RFC standard; weak native DB type/function support |
| TSID | 8 bytes (13 chars) | Yes (ms) | Node ID + counter | 2020 epoch; node ID allocation and operations |
| Snowflake | 8 bytes | Yes (ms) | Worker ID + sequence | Clock rollback, worker ID allocation and autoscaling traps |
| DB Hi/Lo, sequence cache | 8 bytes | Yes | DB blocks/central coordination | DB dependency, participant management, exposed sequence |

The table shows rough character, but the real choice depends heavily on your database, issuance rate, and whether IDs are exposed. Section 6 lays this out as a flowchart. For general index design, see [PostgreSQL Index Design in Practice](/en/posts/postgresql-index-design/); for using sort keys in cursors, see [Cursor-Based Pagination Design](/en/posts/cursor-pagination-design/).

## 2. RFC 9562 UUID v7 — bit layout and monotonicity design

### 2.1 RFC 9562 — the 2024 UUID overhaul

RFC 9562 (May 2024, Standards Track) obsoletes RFC 4122 and defines UUID v6, v7, and v8. Versions 1 and 6 use a Gregorian 100-nanosecond timestamp that is awkward to handle, and v4 cannot be sorted by time. UUID v7 puts a **48-bit Unix-epoch millisecond timestamp first** and fills the rest with random bits and an optional counter, so byte-order comparison equals time order.

One Java detail: the JDK's `java.util.UUID` does not provide a version 7 generator. It has `randomUUID()` (v4), `nameUUIDFromBytes()` (v3), and `fromString()` only. For v7 you need a library or a database function (Section 5).

### 2.2 Bit layout

RFC 9562 §5.7 defines the UUIDv7 field layout as follows.

```mermaid
flowchart TD
  A["unix_ts_ms 48 bits<br/>Unix epoch milliseconds"] --> B["ver 4 bits<br/>0111 = 7"]
  B --> C["rand_a 12 bits<br/>random, sub-ms fraction, or counter"]
  C --> D["var 2 bits<br/>10 = RFC 9562 variant"]
  D --> E["rand_b 62 bits<br/>random or monotonic counter"]
  E --> F["128 bits total<br/>48-bit ms reaches about year 10889"]
```

In the text form, the 13th hex digit (ignoring hyphens) is the version (`7`) and the 17th is the variant (`8`, `9`, `a`, or `b`). Take PostgreSQL's documented example `019535d9-3df7-79fb-b466-fa907fa17f9e`:

- The first 12 hex digits `019535d93df7` = `1740365184503` ms → **2025-02-24 02:46:24.503 UTC**
- The 13th digit `7` = version 7
- The 17th digit `b` = variant `10xx`

The 48-bit millisecond field gives `2^48` ms ≈ 8,919 years, so it works from 1970 to about 10889. But that is only a **timestamp**. Millisecond precision alone does not order UUIDs created in the same millisecond; if you mint more than 1,000 in one millisecond, the leading 48 bits are all identical.

### 2.3 Staying monotonic within a millisecond — RFC 9562 §6.2's three methods

RFC 9562 explains that the 74 bits after the version and variant fields can be filled in three ways to make values increase even within the same millisecond. Pick as needed, or combine them.

```mermaid
flowchart TD
  A["UUID v7 request"] --> B{"Same millisecond as the previous UUID?"}
  B -->|"No"| C["Re-seed with the new timestamp"]
  B -->|"Yes"| D["Guarantee order within the same ms"]
  D --> E["Method 1: fixed counter in rand_a 12 bits<br/>top bit 0 as rollover guard"]
  D --> F["Method 2: random-seeded counter in rand_b 62 bits<br/>increment by a random integer"]
  D --> G["Method 3: store the 1/4096 ms fraction<br/>in rand_a 12 bits"]
  E --> H{"Counter rollover"}
  F --> H
  H -->|"Yes"| I["Wait for the next ms, or advance the timestamp and re-seed"]
```

**Method 1 — Fixed Bit-Length Dedicated Counter**

Use `rand_a` (12 bits, or extend into the leftmost bits of `rand_b` if needed) as a counter. When the timestamp is unchanged, increment the counter by 1; at a new millisecond, re-seed it randomly. It is common to keep **the top bit at 0 as a rollover guard**, leaving an 11-bit counter that orders 2,048 values per millisecond; if you need more, borrow bits from the left of `rand_b`. RFC guidance suggests a counter of at least 12 bits and no more than 42. On overflow, RFC says to **freeze the counter and wait for the next timestamp**, or advance the timestamp by at least 1 ms and re-initialize the counter. It must never knowingly wrap into duplicates.

**Method 2 — Monotonic Random**

Treat all 62 bits of `rand_b` as a "randomly seeded counter." Re-seed it with 62 random bits at each new millisecond, and when the same millisecond repeats, **add an integer larger than zero**. Adding 1 is easy to guess, so systems that care about unpredictability should use a random increment (e.g., 1 to 2^32). The rollover guard works the same way: reserve the leftmost bit or keep the maximum increment smaller than the random field.

**Method 3 — Increased Clock Precision**

Put the sub-millisecond part of the timestamp into `rand_a` as a fraction. Multiply the fraction (0 to 1) of the current millisecond by 4096 and round down. In the RFC example, `.4567` ms gives `0.4567 × 4096 = 1870` → `0x74E` in `rand_a`. On platforms with nanosecond or microsecond clocks, values in the same millisecond order by time without a separate counter. This method can be combined with Method 1 or 2, with the counter following the fraction.

For all three methods, **Monotonic Error Checking** matters. RFC recommends checking that the UUID just generated is greater than the previous one; if not, treat it as a clock rollback, counter rollover, or leap-second issue and raise an error — or at least correct the next value to be greater. Skip this check and a single backward clock step silently breaks ordering from then on.

| Method | Bits used | Strength | Limit |
|---|---|---|---|
| Method 1 | `rand_a` 12 bits (+ left of `rand_b`) | Simple, guarantees order within an ms | Counter length and rollover design; per-ms cap |
| Method 2 | `rand_b` 62 bits | Long counter gives a high cap | Needs random-increment validation and re-seeding |
| Method 3 | `rand_a` 12 bits | Uses real clock precision, no counter | Depends on clock resolution; about 4.096M/s cap |

### 2.4 Security and privacy — living with an exposed timestamp

A UUID v7 carries its creation time in its first 48 bits. That is a feature and a risk. Anyone who receives the ID can learn **the generation time to the millisecond** via `uuid_extract_timestamp()` or a trivial parse, and if several values share an ms, the distribution of the random part hints at issuance volume.

- **When the timestamp itself is sensitive** (signup time, payment time, internal event time you would rather hide), do not expose the UUID v7 directly. Keep a separate random `public_id`, or use an internal PK of v7/TSID and show something else.
- Do not use a UUID v7 as a **secret token**. Where unpredictability is the basis of security — session tokens, password reset links — you need 128+ bits of CSPRNG randomness; v7's leading 48 bits are a fixed time, reducing effective entropy.
- **An increment-by-1 counter** makes the random part of consecutive IDs almost identical, exposing sequence numbers and volume. For externally visible IDs, prefer Method 2's random increment or the plain 62-bit `rand_b` randomness.
- Conversely, if the creation time is public anyway (a post's publish time), the timestamp exposure is not a burden.

### 2.5 UUID v7 in Java — library choices

Since the JDK has none, use a library. The popular `com.github.f4b6a3:uuid-creator` follows RFC 9562 and offers each of the three methods (API and versions in Section 5.3). Hibernate 7's `@UuidGenerator(style = VERSION_7)` also ships a Method 3-based generator (Section 5.2). Whichever you use, understand the difference between **monotonicity within a process** and **uniqueness across instances**. UUID v7's wide random part makes cross-node uniqueness safe, but precise time ordering of IDs collected from several instances is guaranteed only within each instance.

## 3. Snowflake and TSID — designing 64-bit integer IDs and their operational traps

### 3.1 The classic Snowflake layout

Twitter's Snowflake splits a 64-bit signed integer like this.

| Field | Bits | Meaning |
|---|---|---|
| Sign | 1 | Always 0 (so values stay non-negative) |
| Timestamp | 41 | Milliseconds since a custom epoch. Twitter's epoch is `1288834974657` (2010-11-04 01:42:54.657 UTC) |
| Machine ID | 10 | 5 datacenter bits + 5 worker bits, up to 1,024 nodes |
| Sequence | 12 | Up to 4,096 per node per millisecond |

A 41-bit millisecond timestamp covers `2^41` ms ≈ **69.7 years**. The theoretical per-node ceiling is 4,096 IDs per ms, about 4.096 million per second. The 64-bit signed integer fits in `BIGINT` and takes 8 bytes, light on indexes. The epoch sets the lifetime, so choose it with room beyond the service's expected life.

Snowflake's real difficulty is not the bit layout but **the clock and the worker ID**.

### 3.2 Clock skew and rollback

Snowflake-family generators rely on the assumption that "the current time is greater than or equal to the last time." System clocks, however, can move backward. This happens when NTP decides the offset is large and **steps** the clock at once, when a VM live-migrates or wakes from sleep, or when leap seconds are handled. If the clock goes back 5 ms, timestamps for that 5 ms window have already been used, so the normal logic would produce the same (timestamp, worker, sequence) combination again — a **duplicate ID**.

```mermaid
sequenceDiagram
  participant G as ID generator
  participant C as System clock chrony
  participant M as Monitoring and alerts
  G->>C: Read the current time
  C-->>G: now is less than lastTimestamp (rollback detected)
  alt Small rollback (e.g. 10 ms or less)
    G->>G: Sleep until the next millisecond and retry
    G-->>G: Keep monotonic order
  else Large rollback
    G->>M: ClockMovedBackwards exception and alert
    G-->>G: Refuse to issue (prevent duplicates and reversals)
  end
  Note over G,C: Never reserve future timestamps or clamp to the current time
```

In practice there are three rules.

1. **Wait out small rollbacks.** For a rollback of, say, 10 ms or less, it is common to sleep until the last timestamp is reached again and retry. The paper *Stateless Snowflake* (arXiv:2512.11643, 2025-12-12) also waits on rollbacks up to 10 ms and fails fast with `ClockMovedBackwardsException` for larger ones. Waiting forever ties up requests, so bound the wait and fail with an alert beyond it.
2. **Do not reserve future timestamps or clamp to the past.** Pushing the clock forward ("always +1 ms from the last value") builds a growing gap after a restart or when mixed with other nodes; issuance blocks until the real clock catches up. Clamping to the current time can regenerate past timestamps and cause duplicates. RFC 9562 allows advancing the timestamp slightly on counter rollover and re-seeding, in the same spirit, but that advance must stay around 1 ms.
3. **Let `chrony` slew the clock.** Configure NTP so it does not step on large offsets in normal operation: allow `makestep` only right after boot and let it adjust gradually (`maxslewrate`). Check for post-live-migration time jumps and leap-second smearing. Export rollback counts and offset as metrics, with alerts.

### 3.3 The worker ID allocation trap

If two nodes share a worker ID, they can use the same sequence in the same millisecond and **collide**. In the container era this allocation is surprisingly tricky.

- **Kubernetes Deployments and autoscaling**: you cannot know ahead of time how many Pods will run, and new Pods get random names. Picking a worker ID at `random(0, 1023)` raises collision odds with node count via the birthday problem. For example, with 100 nodes the chance that some pair collides is close to 99%. A collision may still survive if the nodes never share a millisecond, but that is not a safe design.
- **StatefulSet ordinal limits**: using `pod-0`, `pod-1` ordinals as worker IDs is better than Deployments, but scaling is capped by the ordinal range and diverges from autoscalers that expect arbitrary ordinals. You also have to check rolling-update and restart ordering for overlapping ordinals.
- **Leases — DB, Redis, or etcd**: a node grabs a `worker_id` at startup and renews a **TTL lease**. New nodes only receive IDs whose leases have expired, and the lease carries a **fencing token (monotonic version)** so that "only the new owner's writes count, even if the old owner is still alive." In a DB, take the lease atomically with `INSERT ... ON CONFLICT` or a conditional `UPDATE ... WHERE expires_at < now()`, and extend it with a heartbeat. In Redis, use a TTL key plus a Lua CAS; in etcd, a lease. The trap is **when a GC pause or network partition prevents renewal and the ID gets reclaimed**. An old node can be paused, wake up, and issue with the same worker ID. So losing a lease must stop issuance immediately (fail-closed), and a new owner must start after the previous owner's last sequence/timestamp, enforced by fencing.
- **Network-derived identity (Stateless Snowflake)**: the paper (arXiv:2512.11643) derives the worker ID from **the last 16 bits of the Pod's private IPv4**, eliminating the lease service. The layout is 1-41-16-6: 16 worker bits and 6 sequence bits (64 per ms). It argues zero collision probability if IPs are unique in the subnet and never assigned to two live Pods at once. However, (1) it assumes a /16 or larger subnet, (2) the per-ms cap is only 64, (3) you must confirm **multi-NIC, IPv6, and different CNI/IP ranges** with the network team, and (4) you need to be sure the clock after IP reuse is strictly ahead of the previous user's. It is a good option only when workloads are simple and Pod IPs are stable.

Ultimately, worker ID allocation is not just "assign without overlap" but "never emit duplicate IDs even when overlap happens." Remember that the sequence only increases within a node; ordering across nodes is the timestamp's job.

### 3.4 TSID — Time-Sorted Unique Identifier

TSID combines ideas from Twitter Snowflake and ULID into a 64-bit ID format proposed in the late 2010s. The default layout is:

| Field | Bits | Meaning |
|---|---|---|
| Timestamp | 42 | Milliseconds since **2020-01-01 00:00:00 UTC** |
| Node | 10 | Default; adjustable from 0 to 20 bits |
| Counter | 12 | Default; shrinks as node bits grow (node + counter = 22 bits) |

- A 42-bit millisecond timestamp covers about **139 years** unsigned, or about **69 years** in a signed 64-bit `BIGINT` that spends the top bit on sign. From the 2020 epoch, a signed `BIGINT` lasts until 2089.
- With the default 10 node bits (1,024 nodes) and 12 counter bits (4,096 per ms), adjusting node bits between 0 and 20 trades counter bits. The counter is re-seeded randomly every millisecond.
- The node comes from library environment variables (`TSID_NODE`, `TSID_NODE_COUNT`) or system properties; if unspecified, it is picked **randomly**. As with Snowflake, unique node IDs are a precondition.
- The string form is **13 characters of Crockford Base32**: URL-safe, case-insensitive, no hyphens, shorter than UUID (36 chars) or ULID (26). Example: `01226N0640J7Q`. In JavaScript, where numbers beyond 2^53 lose precision, use this string.
- `f4b6a3/tsid-creator` is in maintenance mode (only maintained, no new features), and Vlad Mihalcea's `io.hypersistence:hypersistence-tsid` is the fork for Hibernate integration (2.1.4, 2025-02-13). Pin whichever you use and be explicit about which one it is.

### 3.5 ULID vs UUID v7 vs TSID

ULID is 128 bits (48-bit ms + 80-bit randomness) rendered as 26 Crockford Base32 characters. It has no version or variant bits, and implementations usually make the random part increase within a millisecond. Its layout is close to UUID v7, with differences.

| Aspect | ULID | UUID v7 | TSID |
|---|---|---|---|
| Size | 128 bits (16B) | 128 bits (16B) | 64 bits (8B) |
| String | Crockford Base32, 26 chars | 36 chars (hyphenated) / 32 (no hyphens) | Crockford Base32, 13 chars |
| Timestamp | 48-bit ms | 48-bit ms | 42-bit ms (2020 epoch) |
| Rest | 80 random bits | `rand_a` 12 + `rand_b` 62 | Node + counter, 22 bits |
| Standard | Community spec | **RFC 9562 standard** | Community library (de facto) |
| DB support | Almost no native types/functions | PostgreSQL 18+ `uuid`, `uuidv7()` | Stored as `BIGINT` |
| Node concept | None (no cross-node ordering) | None (same-ms order implementation-specific) | Yes (needs node ID) |
| Best fit | 128-bit random string IDs | Standard UUID type in DB and APIs | 8-byte PK, ordering, Hibernate |

ULID's 80 random bits are fully random and it has no node ID, so the order of values from multiple servers within the same millisecond is not guaranteed. UUID v7 is the standard with native PostgreSQL support, and TSID is the lightest at 8 bytes. In all three, **time ordering holds only within a node**.

## 4. PostgreSQL 18/19 `uuidv7()` and MySQL storage strategies

### 4.1 PostgreSQL 18's native `uuidv7()`

PostgreSQL 18 (2025-09-25) added `uuidv7()` and `uuidv4()`.

| Function | Description |
|---|---|
| `uuidv7()` | Generates an RFC 9562 UUID v7 |
| `uuidv7(shift interval)` | Generates a v7 with the timestamp shifted by `shift` (useful for backfills). Infinite or out-of-range shifts are rejected from 18.6 |
| `uuidv4()` | Alias for `gen_random_uuid()` |
| `uuid_extract_timestamp(uuid)` | Extracts the timestamp from v1 or v7. v7 support arrived in 18 (the function itself arrived in 17 for v1) |
| `uuid_extract_version(uuid)` | Extracts the version of an RFC 9562 variant (since 17) |

The implementation uses **RFC 9562 Method 3**. It stores a 1/4096 ms sub-millisecond fraction in `rand_a`'s 12 bits, and within a backend (session) `get_real_time_ns_ascending()` returns a timestamp at least one step (`SUBMS_MINIMAL_STEP_NS`) beyond the previous one, guaranteeing **monotonic increase within a backend even when the clock goes backward or issuance bursts**. The theoretical ceiling is about 4.096 million per second.

There are platform differences. On macOS and MSVC builds, the realtime clock has microsecond resolution, giving only 10 bits (1/1024 ms) of sub-millisecond information. PostgreSQL still uses the 12-bit field but **mixes the lowest 2 bits with CSPRNG randomness** (`uuid->data[7] ^= uuid->data[8] >> 6`), preserving monotonicity while adding entropy.

```sql
-- PostgreSQL 18+
CREATE TABLE orders (
    id          uuid PRIMARY KEY DEFAULT uuidv7(),
    customer_id uuid NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);

SELECT uuid_extract_version(id)   AS version,      -- 7
       uuid_extract_timestamp(id) AS generated_at
FROM orders
ORDER BY id DESC
LIMIT 10;
```

**Two cautions.** First, monotonicity is guaranteed **only within the same backend process**. Combine UUIDs from several connections or instances (PgBouncer transaction pooling, read/write splitting, replicas) and the order within a millisecond can interleave. If you need global ordering, force a sequence in the application or sort with `created_at` as well (see [Database Read/Write Split and PgBouncer Design](/en/posts/database-read-write-split-pgbouncer-design/)). Second, `uuidv7(interval)` is handy for backfills, but **day-level interval arithmetic follows the session time zone**, and mixing different shifts can break ordering. Minor versions before 18.6 silently wrapped out-of-range shifts into bogus UUIDs, so check the minor version before a backfill and pin `SET TimeZone = 'UTC'` for safety.

### 4.2 What changed in PostgreSQL 19

PostgreSQL 19 (2026-11-19) keeps the same UUID functions. What improved is the **storage and wire format**.

- A cast between `uuid` and `bytea` was added; previously you had to go through `uuid::text`.
- `encode()` and `decode()` now support **`base32hex`** and `base64url`. Encoding the 16 bytes of a UUID v7 as `base32hex` yields 26 characters (32 with `=` padding, removable with `rtrim`), and it **preserves sort order under the `C` collation**. It is shorter than the 36-character UUID string, handy for logs and external keys.

```sql
-- PostgreSQL 19+
SELECT encode(uuidv7()::bytea, 'base32hex');                      -- 26 chars plus '=' padding
SELECT rtrim(encode(uuidv7()::bytea, 'base32hex'), '=');           -- strip padding
SELECT decode(rtrim(encode(uuidv7()::bytea, 'base32hex'), '='), 'base32hex');
```

Remember this is **text, not the UUID type**, and comparison depends on collation. Use `COLLATE "C"` if you compare it, and keep storing the `uuid` column.

### 4.3 Indexes, partitioning, and query patterns

The advantage of a UUID v7 PK is that **inserts only touch the right edge**. `ORDER BY id` is creation-time order, so it also works as a cursor pagination sort key. Time-range queries, however, have a catch.

- **Keep a `created_at` column and put time conditions there.** `uuid_extract_timestamp(id)` is a function and is hard to index (you can build an expression index, but a `created_at` column is simpler).
- **When using a UUID boundary, know it is a millisecond boundary.** `WHERE id >= uuidv7(INTERVAL '-1 day')` uses a random UUID at the same millisecond one day ago as the boundary, so **values within that 1 ms may be partly included or excluded.** It is fine as a coarse filter, but exact boundaries belong to `created_at`.
- **Partitioning by `created_at` RANGE is the natural fit.** Hash partitioning a UUID v7 throws away the ordering benefit, and RANGE on `id` requires human-unfriendly `uuidv7(...)` boundaries that shift during backfills. Monthly or daily partitions on `created_at` with `DROP` for old partitions make retention simple (see [PostgreSQL Partitioning and Retention Design](/en/posts/postgresql-partitioning-retention-design/)).

```sql
CREATE TABLE events (
    id         uuid        NOT NULL DEFAULT uuidv7(),
    created_at timestamptz NOT NULL DEFAULT now(),
    payload    jsonb       NOT NULL,
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

-- Retention by detaching a whole old partition
-- ALTER TABLE events DETACH PARTITION events_2026_11;
-- DROP TABLE events_2026_11;
```

The PK is the composite `(id, created_at)` because PostgreSQL requires the partition key to be part of the primary key. With that, a unique constraint on `id` alone cannot enforce global uniqueness across partitions: `id` is unique only within a partition, and global uniqueness rests on UUID v7's randomness. If you truly need strict global uniqueness, establish a convention for querying and referencing by `(id, created_at)`.

### 4.4 MySQL 8.4 — `BINARY(16)` and `UUID_TO_BIN`

MySQL 8.4 has no UUID v7 generator (built-in `UUID()` returns v1; MariaDB 11.7 added `UUID_v7()`). So generate v7 **in the application**.

```sql
CREATE TABLE orders (
    id          BINARY(16) NOT NULL PRIMARY KEY,
    created_at  DATETIME(3) NOT NULL,
    total_cents BIGINT NOT NULL
) ENGINE = InnoDB;

-- App-generated UUID v7: store the 16 bytes as-is, with no swap (0)
INSERT INTO orders (id, created_at, total_cents)
VALUES (UUID_TO_BIN('019535d9-3df7-79fb-b466-fa907fa17f9e', 0), NOW(3), 4200);

SELECT BIN_TO_UUID(id, 0) AS id, created_at
FROM orders
WHERE id >= UUID_TO_BIN('019535d9-3df7-79fb-b466-fa907fa17f9e', 0)
ORDER BY id DESC
LIMIT 10;
```

- **Use `BINARY(16)`.** `CHAR(36)` reserves up to 144 bytes in utf8mb4, compares with string collation, and is duplicated into every secondary index.
- **For v7 use `UUID_TO_BIN(uuid, 0)`.** The second argument `1` (swap) is for **v1**, swapping `time_low` and `time_high` to move time forward. Applied to v7, it turns `019535d9-3df7-...` into `79fb019535d9...` and **breaks time ordering**. Use the same flag when reading.
- The byte order of `BINARY(16)` matches UUID byte order, so v7 sorts naturally. MySQL compares `BINARY` bytewise, ignoring collation.
- With a v7 primary key in InnoDB's clustered index, inserts stay at the right edge and v4's page-split and write-amplification problems disappear. For how the PK and secondary indexes relate to locks, see [MySQL InnoDB Locks and Deadlocks](/en/posts/mysql-innodb-locks-and-deadlocks/).
- Keep time queries and partitioning on `created_at DATETIME(3)`; it is human-readable and index-friendly.

## 5. Java, Spring Boot, and Hibernate 7 in practice

### 5.1 Baseline versions

Verified as of December 2026.

| Component | Version | Note |
|---|---|---|
| Spring Boot | 4.2.1 (2026-12-18) | Jackson 3 by default |
| Hibernate ORM | 7.4.18.Final (2026-12-07) | Managed by Boot 4.2.1; 8.0.0.CR3 (2026-12-11) in development |
| uuid-creator | 6.1.1 (2025-04-13) | `com.github.f4b6a3:uuid-creator` |
| hypersistence-tsid | 2.1.4 (2025-02-13) | `io.hypersistence:hypersistence-tsid` |
| hypersistence-utils | 3.16.1 (2026-12-14) | Hibernate 7.4/7.3 use `hypersistence-utils-hibernate-73` |
| PostgreSQL JDBC | 42.7.15 | Managed by Boot 4.2.1 |

### 5.2 Hibernate `@UuidGenerator(style = VERSION_7)` — since 7.0, still `@Incubating`

Hibernate 7.0 added `VERSION_6` and `VERSION_7` to `UuidGenerator.Style` (absent in 6.5 and 6.6). Usage is one line.

```java
import jakarta.persistence.*;
import org.hibernate.annotations.UuidGenerator;

@Entity
@Table(name = "orders")
public class Order {

    @Id
    @UuidGenerator(style = UuidGenerator.Style.VERSION_7) // @Incubating (Hibernate 7.0+)
    private UUID id;

    @Column(nullable = false)
    private UUID customerId;

    @Column(nullable = false)
    private Instant createdAt;
}
```

The implementation class `UuidVersion7Strategy` combines **Method 3** (a 1/4096 ms sub-millisecond fraction in `rand_a`'s 12 bits) with a **62-bit pseudorandom sequence**. In the same millisecond, if the random sequence is greater than the previous one it is used as-is; if it is less or equal, **the timestamp is advanced by 245 nanoseconds** (the smallest nanosecond step that moves the 12-bit sub-ms field). Ordering is therefore monotonic within one strategy instance. Note that the Javadoc marks the class `@Incubating`, and this behavior is from the 7.4 source, so **re-run your tests on every upgrade**. Compare it with explicit counters (RFC Method 1/2) or generating in PostgreSQL 18+ before deciding.

Also note that `@UuidGenerator`'s default (`AUTO`→`RANDOM`) and `@GeneratedValue(strategy = GenerationType.UUID)` produce v4. `@UuidGenerator(style = TIME)` is v1-style (IP-based node), not v7.

### 5.3 uuid-creator 6.1.1

A complete RFC 9562 implementation that offers the three v7 variants.

```java
import com.github.f4b6a3.uuid.UuidCreator;

UUID a = UuidCreator.getTimeOrderedEpoch();       // Method 1: 48b time + 26b counter (+1) + 48b random
UUID b = UuidCreator.getTimeOrderedEpochPlus1();  // Method 2: 74b monotonic random, +1 each
UUID c = UuidCreator.getTimeOrderedEpochPlusN();  // Method 2: 74b monotonic random, random 1..2^32 increment
UUID d = UuidCreator.getTimeOrderedEpochFast();   // ThreadLocalRandom (logs and non-security use)
UUID e = UuidCreator.getTimeOrderedEpoch(Instant.parse("2026-01-01T00:00:00Z")); // a specific instant
```

- The default `getTimeOrderedEpoch()` uses **Method 1**: increment the counter by 1 while the timestamp repeats, re-seed randomly at a new millisecond. For externally visible IDs that need unpredictability, `PlusN` (random increments) makes guessing harder.
- `getTimeOrderedEpochFast()` uses `ThreadLocalRandom` and is not cryptographically secure. The docs recommend it for logging and similar uses.
- The library has had no release since April 2025, and its README states that it is not supported or maintained by any organization. Pin the version and wrap it in an internal abstraction so you have a place to swap it out.
- On PostgreSQL 18+ you also have `uuidv7()` in the database; use Section 4.1 to decide whether backend-local monotonicity is enough.

### 5.4 TSID — `hypersistence-tsid` and Hibernate integration

When you need a 64-bit `BIGINT` PK, TSID is a good choice. The libraries come in two layers.

- `io.hypersistence:hypersistence-tsid:2.1.4` — the TSID generation core (`TSID.Factory`, `TSID`).
- `io.hypersistence:hypersistence-utils-hibernate-73:3.16.1` — the `@Tsid` annotation and `TsidGenerator` for Hibernate 7.4/7.3 (Hibernate 8 uses `hypersistence-utils-hibernate-80`).

```java
import io.hypersistence.utils.hibernate.id.Tsid;
import jakarta.persistence.*;

@Entity
@Table(name = "orders")
public class Order {

    @Id
    @Tsid
    private Long id;          // Works with Long, String, or TSID types

    @Column(nullable = false)
    private String status;
}
```

To specify a node, provide a `Supplier<TSID.Factory>` and pass it via `@Tsid(CustomTsidSupplier.class)`, or register a generator directly.

```java
import io.hypersistence.tsid.TSID;

// Inject the node ID from an env var or system property; fail explicitly rather than defaulting silently
int node = Integer.parseInt(System.getenv().getOrDefault("TSID_NODE", "0"));
TSID.Factory factory = TSID.Factory.builder()
        .withNode(node)
        .build();

long id    = factory.generate().toLong();     // BIGINT PK
String ext = factory.generate().toString();   // Crockford Base32, 13 chars (e.g. 0J3T8RZ2K9Q5A)
```

- The default is 10 node bits and 12 counter bits (4,096 per ms). If you have more than 1,024 nodes or want to encode a Pod IP as the worker, adjust bits with `withNodeBits(...)` and accept the smaller counter.
- If you do not specify a node, the library picks one **randomly**. In production, always inject `TSID_NODE` and ensure uniqueness per Pod with the lease approach in Section 3.3.
- `TsidGenerator` fills `id` at persist time, so the application does not pre-mint it. That also lets `save()` take the `persist()` path (Section 5.6).

### 5.5 JSON serialization of 64-bit IDs — JavaScript `Number.MAX_SAFE_INTEGER`

Snowflake and TSID use the full 64-bit integer. A 2026 TSID is already around `9.2 × 10^17`, well beyond **`Number.MAX_SAFE_INTEGER = 2^53 − 1 = 9,007,199,254,740,991`**, the largest integer JavaScript `Number` represents exactly. JSON sends integers as numbers, and `JSON.parse()` silently rounds.

```javascript
JSON.parse('{"id":923001893683204096}').id
// 923001893683204100  ← the trailing digits already differ
```

The same ID queried with a different value leads to cache/key collisions and 404s that are hard to reproduce. **Serialize 64-bit IDs as strings in responses.**

```java
import com.fasterxml.jackson.annotation.JsonFormat;

public record OrderResponse(
        @JsonFormat(shape = JsonFormat.Shape.STRING) Long id,  // "923001893683204096"
        String status
) {}
```

- `@JsonFormat` lives in the same package (`com.fasterxml.jackson.annotation`) in both Jackson 2 and 3. Spring Boot 4 defaults to Jackson 3, where `ToStringSerializer` is `tools.jackson.databind.ser.std.ToStringSerializer`.
- To stop leaks **globally**, register a string serializer for `Long`/`long` via Boot 4's `JsonMapperBuilderCustomizer`. Since that changes the contract for existing clients, roll it out field by field starting with public IDs, or behind an API version.
- Declare `type: string` in the OpenAPI schema too, or client generators will map it to `number`.
- The simplest option is to **use a string ID from the start**. If the field type is TSID's 13-char Crockford Base32 or a UUID v7 string, this problem never arises.

### 5.6 The JPA `Persistable<ID>` trap — a pre-assigned ID makes `merge()` run a SELECT

Spring Data JPA's `save()` decides whether the argument is new: `persist()` if new, otherwise `merge()`. The default check is "new if the id is null." If you **pre-fill a UUID v7 or TSID in the constructor or a factory method**, the entity already has an id, so unless it has an `@Version`, even a new row goes to `merge()`. Hibernate then runs a **`SELECT ... WHERE id = ?`** to check for an existing row before the INSERT. In a measured benchmark, `saveAll()` of 100 rows issued 100 SELECTs. (The symptom resembles the lazy-loading SELECTs in [JPA N+1 and Fetch Strategies](/en/posts/jpa-n-plus-one-and-fetch-strategy/), but the cause is different.)

There are three fixes.

1. **Let Hibernate generate the ID.** With `@UuidGenerator(style = VERSION_7)` or `@Tsid`, the id is null until persist, so `save()` takes `persist()`. Zero SELECTs.
2. **Implement `Persistable<ID>`.** If you must pre-mint IDs, let the entity answer whether it is new.

```java
import jakarta.persistence.*;
import org.springframework.data.domain.Persistable;

@Entity
public class Order implements Persistable<UUID> {

    @Id
    private UUID id;               // Filled with a UUID v7 at construction time

    @Transient
    private boolean isNew = true;

    @Override
    public UUID getId() { return id; }

    @Override
    public boolean isNew() { return isNew; }

    @PostLoad
    @PostPersist
    void markNotNew() { this.isNew = false; }
}
```

3. **Add a boxed `@Version Long version;` field.** A new entity has `version == null`, so Spring Data treats it as new. The cost is an extra optimistic-locking column.

Filling the ID in a constructor (e.g., `new Order(UuidCreator.getTimeOrderedEpoch(), ...)`) is convenient in tests, but if you do not know this cost, every insert gains a SELECT. Check your SQL log for `select ... where id=?` right before `insert ...`.

### 5.7 Verifying a generator — monotonicity and uniqueness tests

Whatever generator you choose, pin these two properties in a unit test.

```java
@Test
void tsidIsUniqueAndIncreasing() {
    TSID.Factory factory = TSID.Factory.builder().withNode(7).build();
    long prev = Long.MIN_VALUE;
    Set<Long> seen = new HashSet<>();
    for (int i = 0; i < 100_000; i++) {
        long id = factory.generate().toLong();
        assertTrue(id > prev, "not monotonic: " + id + " <= " + prev);
        assertTrue(seen.add(id), "duplicate: " + id);
        prev = id;
    }
}
```

For UUID v7, test order when values burst within the same millisecond (monotonicity) and uniqueness when many threads generate concurrently. When swapping generators, re-run with the **real generator settings** (node ID, time zone, Hibernate version), not just the unit test.

## 6. Decision guide, migration, and checklist

### 6.1 Choosing by workload

```mermaid
flowchart TD
  A["PK and ID design for a new table"] --> B{"Are IDs exposed in URLs or APIs?"}
  B -->|"Yes"| C["Keep the public ID unpredictable<br/>Separate the internal PK as BIGINT, TSID, or UUID v7"]
  B -->|"No"| D{"Is the database PostgreSQL 18+?"}
  D -->|"Yes"| E["Use uuidv7() by default<br/>Consider TSID or app generation for millions per second"]
  D -->|"No"| F{"Do you need a 64-bit integer ID?"}
  F -->|"Yes"| G["TSID (10 node bits, 12 counter bits)<br/>Many workers or custom epoch: Snowflake with leases"]
  F -->|"No"| H["Generate UUID v7 in the app<br/>Hibernate VERSION_7 or uuid-creator"]
```

- **If some IDs are exposed**, first decide whether to separate the public ID from the internal PK. That single decision cleans up most security, ordering, and size issues.
- **A single service on PostgreSQL 18+** gets standard UUIDs plus time ordering with the least code via `uuid DEFAULT uuidv7()`.
- **For an 8-byte PK, or if you do not want to ship 64-bit integers as strings to clients**, TSID is the natural fit, and its Hibernate integration is mature.
- **Millions of IDs per second, multiple data centers, or a custom epoch** call for Snowflake-style generation, where the real work is worker-ID leasing and clock-sync operations.

### 6.2 Migration — UUID v4 → v7, BIGSERIAL → TSID/UUID v7

Changing the PK is not "alter the column type"; it is a **move to a new identifier system**. Altering a hot table's PK in place breaks zero downtime with locks and cascading FKs. The safe sequence follows the Expand-Contract pattern from [Zero-Downtime Schema Migration](/en/posts/zero-downtime-schema-migration/).

1. **Use the new ID for new rows first.** Leave the existing `BIGSERIAL` as is, add a nullable `id_v7 uuid` (or `tsid bigint`) column, and fill it for new rows, keeping both in sync via dual writes or a trigger.
2. **Backfill in batches, with time embedded.** On PostgreSQL 18.6+ you can encode each row's original time with `uuidv7(created_at - clock_timestamp())`. Set `SET TimeZone = 'UTC'`, limit batch size, use a resumable cursor, and record the boundary because new rows keep arriving during the backfill. Re-mapping old IDs breaks external links, so **never change an ID that has already been exposed outside**.
3. **Switch reads, then swap.** Move FKs and unique indexes to the new column, and give API responses a period where the new ID format is emitted. Export IDs as strings from the start so external clients do not parse them as numbers.
4. **Accept that old UUID v4 and new v7 do not share a timeline.** v4 has no timestamp, so time-range queries and ordering should use `created_at`; `ORDER BY id` is meaningful only among the new rows.
5. **Moving BIGSERIAL → TSID** changes the value range entirely (positive, large values). If you exposed the `BIGINT`, convert it to a string and roll out the JavaScript clients first.

### 6.3 Operations checklist

- **Clock sync**: confirm `chrony`/NTP slews in normal operation and `makestep` is limited to boot. Check clocks after VM live migration, snapshot restore, and sleep; monitor per-node offset as a metric.
- **Rollback handling**: test that small rollbacks wait and large ones fail with an exception and alert. Never casually reserve future timestamps.
- **Worker/node IDs**: leases (TTL + fencing), ID reuse across restarts and autoscaling, node count caps (TSID 10 bits = 1,024). If you suspect duplicate IDs, inspect the same-ms, same-node combination first.
- **Counter ceilings**: ensure per-millisecond bursts stay under the sequence (4,096 per ms per node) or UUID v7 counter limits, and that exceeding them waits or fails.
- **JSON serialization**: 64-bit IDs are strings in responses, and OpenAPI and client generators agree. Do not treat IDs as numbers in logs or trace attributes either.
- **`Persistable` and `save()` SELECTs**: check the SQL log for `select ... where id = ?` before inserts.
- **Index size and bloat**: after moving v4→v7, measure index size and splits with `pg_stat_user_indexes`, `pgstatindex`, and InnoDB page fill. Use the `created_at` index for time-range queries.
- **Partitioning and retention**: manage retention with `created_at` RANGE partitions and `DROP` of old partitions.
- **Privacy**: review whether UUID v7/TSID timestamp exposure is sensitive; if so, split the public ID to a random value. Never use UUID v7 as a secret token.
- **Events and outbox**: event IDs and idempotency keys follow the same rules. See [Transactional Outbox Pattern](/en/posts/transactional-outbox-pattern/) and [Idempotency-Key Design](/en/posts/idempotency-key-design/) for how ID generation interacts with message duplication and ordering.

---

Distributed IDs start as a problem of "minting collision-free values," but what really drives operations is three axes: **ordering (indexes)**, **clock and workers (uniqueness)**, and **exposure (security)**. With PostgreSQL 18+'s `uuidv7()` and Hibernate 7.4's `VERSION_7`, you can now get time ordering with the standard UUID type; when you need 8 bytes, TSID is a strong alternative. Whichever you choose, the same pitfalls — same millisecond, clock rollback, node IDs, and JSON number range — must be checked. To try generating values, use the [UUID v7 generator](/en/online/uuid-v7/) and [TSID generator](/en/online/tsid/); for the other PostgreSQL 19 changes, see [PostgreSQL 19](/en/posts/postgresql-19/).
