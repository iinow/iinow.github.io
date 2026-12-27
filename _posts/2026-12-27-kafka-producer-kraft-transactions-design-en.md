---
layout: post
title: "Kafka Producer, KRaft & Transactions in Production: acks=all, Idempotence, KIP-890 EOS, and Spring Kafka 4.2"
summary: "Kafka 4.4 producer defaults (acks=all, idempotence, batching, compression), ISR durability, KRaft 4.x changes, KIP-890 transactions, and Spring Kafka 4.2."
image: /img/og/kafka-producer-kraft-transactions-design-en.png
image_alt: "Kafka Producer, KRaft & Transactions in Production: acks=all, Idempotence, KIP-890 EOS, and Spring Kafka 4.2"
category: Dev
lang: en
ref: kafka-producer-kraft-transactions-design
permalink: /en/posts/kafka-producer-kraft-transactions-design/
---

<dl class="facts">
  <div><dt>Kafka</dt><dd>4.4.0</dd></div>
  <div><dt>Spring Kafka</dt><dd>4.2.1</dd></div>
  <div><dt>Transactions</dt><dd class="long">KIP-890</dd></div>
  <div><dt>Default acks</dt><dd class="long">acks=all</dd></div>
</dl>

Behind a single `kafkaTemplate.send()` sits a line of components: the partitioner, the batch buffer, the Sender thread, the leader and its ISR followers, and — once transactions are involved — the transaction coordinator. Several defaults along that line changed with Kafka 4.x. Since 3.0 the Java client defaults to `acks=all` and `enable.idempotence=true`; in 4.0 `linger.ms` went from 0 to 5ms (KIP-1030) and the KIP-890 server-side defense for transactions became active by default. ZooKeeper mode was removed in 4.0, so 4.4 supports KRaft only.

Better defaults do not make "exactly-once" automatic. `min.insync.replicas` still defaults to 1, so with `acks=all` alone a single live leader is enough to acknowledge a write, and an idempotent producer only removes duplicates within one producer session and one partition — it says nothing about application-level retries or database writes. The baseline for this article is **Apache Kafka 4.4.0** (2026-10-22, 25 KIPs and 963 commits), **4.3.2** (2026-10-23), **Spring for Apache Kafka 4.2.1** (tagged 2026-12-17, Maven Central announcement 12-24; `kafka-clients` 4.4.0, Spring Framework 7.1), and **Spring Boot 4.2.1**.

Section 1 walks the producer send path and the 4.4.0 defaults; Section 2 covers the durability conditions created by `acks=all`, `min.insync.replicas`, and ISR; Section 3 the batching, compression, and partitioning trade-offs; Section 4 the KRaft 4.x operational changes; Section 5 KIP-890 transactions and Spring Kafka 4.2 configuration; and Section 6 metrics, failure handling, and a 12-point checklist. For consumer-side retries see [Kafka Consumer Retries and DLQ](/en/posts/kafka-consumer-retry-dlq-design/), for schema compatibility [Kafka Schema Registry and Event Schema Evolution](/en/posts/kafka-schema-registry-evolution-design/), for atomicity with a database [Transactional Outbox](/en/posts/transactional-outbox-pattern/) and [CDC with Debezium](/en/posts/cdc-debezium-postgresql-production-design/), for retry design [Idempotency Keys](/en/posts/idempotency-key-design/), and for choosing a queue at all [Message Queues in Practice](/en/posts/message-queue-kafka-rabbitmq-sqs-design/).

## 1. The Producer Send Path and Its Defaults — What Is Guaranteed by Default and What Is Not

### 1.1 From `send()` to the Response

A producer travels a fairly long path before the `Future<RecordMetadata>` returned by `send()` completes. The calling thread only serializes and picks a partition; a separate Sender thread does the actual sending in batches.

```mermaid
flowchart TB
  APP["send()<br/>KafkaTemplate · KafkaProducer"] --> SER["Serialization<br/>key · value Serializer"]
  SER --> PART["Partition choice<br/>hash if keyed<br/>sticky batching otherwise"]
  PART --> ACC["RecordAccumulator<br/>per-partition batch buffer · buffer.memory 32MiB"]
  ACC -->|"batch.size reached<br/>or linger.ms 5ms"| SND["Sender thread<br/>per-partition ProduceRequest"]
  SND --> LDR["Leader broker<br/>append to log"]
  LDR --> ISR["ISR follower replication<br/>replica.lag.time.max.ms 30s"]
  ISR -->|"acks=all"| CB["Response · RecordMetadata<br/>offset returned · callback"]
  LDR -->|"acks=0 · acks=1"| CB
```

Each stage has its own timeout and default. The calling thread blocks for up to `max.block.ms` (60s) waiting for metadata or buffer space; the Sender thread gives each request `request.timeout.ms` (30s); and the overall bound from the `send()` call to a success or failure report is `delivery.timeout.ms` (120s). The documentation states that `delivery.timeout.ms` must be greater than or equal to the sum of `request.timeout.ms` and `linger.ms`. The defaults (120s, 30s, 5ms) leave plenty of room, but if you raise `request.timeout.ms` to 60s or set a large `linger.ms`, check that inequality first.

### 1.2 Java Client 4.4.0 Defaults

| Setting | Default | Meaning and caveats |
|---|---|---|
| `acks` | `all` | The leader waits for acknowledgements from the whole ISR. Default since 3.0 |
| `enable.idempotence` | `true` | Prevents duplicates on retries via producer ID and sequence numbers. Default since 3.0 |
| `max.in.flight.requests.per.connection` | `5` | The broker retains at most 5 batches per producer, so going above 5 can break ordering |
| `retries` | `2147483647` | Effectively infinite. The docs recommend controlling retries through `delivery.timeout.ms` |
| `delivery.timeout.ms` | `120000` (2 min) | Overall bound from `send()` to a success or failure report |
| `request.timeout.ms` | `30000` (30s) | Response wait for a single request |
| `max.block.ms` | `60000` (1 min) | Limit on blocking in `send()`, `partitionsFor()`, and the transaction methods |
| `linger.ms` | `5` | Changed from 0 to 5 in 4.0 (KIP-1030) |
| `batch.size` | `16384` | Per-partition batch cap in bytes |
| `buffer.memory` | `33554432` (32MiB) | Total batch buffer. When exhausted, the caller blocks up to `max.block.ms` |
| `compression.type` | `none` | Broker/topic default is `producer` (retain the producer's codec) |
| `max.request.size` | `1048576` (1MiB) | Cap on a single request. Read together with the topic's `max.message.bytes` (default 1048588) |
| `partitioner.adaptive.partitioning.enable` | `true` | Steers batches away from slow partitions. Set `false` if you need even distribution |
| `metadata.max.age.ms` / `metadata.max.idle.ms` | `300000` (5 min) | Metadata refresh interval and idle-topic metadata expiry |
| `retry.backoff.ms` / `retry.backoff.max.ms` | `100` / `1000` | Initial retry backoff and cap (±20% jitter) |
| `connections.max.idle.ms` | `540000` (9 min) | Idle connection cleanup |
| `transactional.id` | `null` | Setting it implies idempotence. By default transactions require at least three brokers |

### 1.3 Where the Defaults Changed, and How Clients Differ

It helps to know the points where defaults moved in recent years.

- **`enable.idempotence=true` and `acks=all`**: Java client defaults since Kafka 3.0. If code migrated from 2.x still sets `acks=1` or `retries=0`, idempotence is silently disabled. Per the documentation, **if conflicting settings exist and `enable.idempotence` is not set explicitly, idempotence is disabled**; if you set it explicitly to `true` and a conflict exists, startup fails with a `ConfigException`.
- **`linger.ms` 0 → 5**: KIP-1030 in Kafka 4.0. The docs argue that larger batches give similar or lower latency overall, but latency-sensitive services should set `linger.ms=0` explicitly to keep 3.x behavior.
- **Non-Java clients**: librdkafka-based clients (`confluent-kafka` 2.x, Go, Node.js `node-rdkafka`, and others) default to `enable.idempotence=false`, `max.in.flight.requests.per.connection=1000000`, `batch.size=1000000`, and `delivery.timeout.ms=300000` (5 min). `acks` defaults to `all`, but with `max.in.flight` at 1,000,000 retries can still reorder records, so you must **explicitly** set `enable.idempotence=true`. Note that Confluent's Python Client 4.4 Preview (Rust core) documented as following the Java client property names and defaults (`enable.idempotence=true`, `batch.size=16384`, `max.in.flight.requests.per.connection=5`). Also, librdkafka's `isolation.level` defaults to `read_committed` while the Java client defaults to `read_uncommitted`, so mixing languages already changes consumer defaults (Section 5.3).

### 1.4 What the Idempotent Producer Actually Covers

| Guarantee | Scope | Outside the scope |
|---|---|---|
| Duplicate writes to the broker | Duplicates and reordering caused by retries within one producer session (PID) and one partition, removed by sequence numbers | An application that calls `send()` again itself, or reprocessing after a consumer rebalance |
| Ordering | Per-partition order while `max.in.flight.requests.per.connection ≤ 5` | Different keys land on different partitions, so there is no global order |
| Transactions | Multiple partitions and `__consumer_offsets` committed or aborted as one unit via `transactional.id` | Database writes, HTTP calls, emails |

In short, the idempotent producer erases "retries within the same session". Exactly-once processing holds only when transactions plus idempotent side effects (or an outbox) are added on top. We return to this boundary in Section 5.5.

## 2. `acks=all`, `min.insync.replicas`, and ISR — The Real Conditions for Durability

### 2.1 Three Values of `acks`

| Value | Leader behavior | Risk of loss | When to use |
|---|---|---|---|
| `0` | Writes to the socket buffer and returns; no acknowledgement awaited | Loss on broker failure or network partition; the offset is always -1 | Data where loss is acceptable, such as logs and metrics |
| `1` | Writes to the leader log and responds | Loss if the leader dies right after responding before followers replicate | Latency-sensitive, loss-tolerant data |
| `all` (= `-1`) | Responds only after the entire ISR acknowledges | No loss as long as at least one replica in the ISR stays alive | The default; all business data such as orders and payments |

`acks=all` waits for the *current ISR*, not every configured replica. If one of three replicas has already dropped out of the ISR, the remaining two acknowledging is enough for success. That is where `min.insync.replicas` adds the next condition.

### 2.2 The Trap of `min.insync.replicas` Defaulting to 1

`min.insync.replicas` is the minimum ISR size required for a write to succeed with `acks=all`, and its **topic and broker default is 1**. On a topic with three replicas, even if both followers leave and only the leader remains in the ISR, `acks=all` writes still succeed while `min.insync.replicas=1`. If that leader then dies, everything written in the meantime is gone. The production standard is three replicas + `min.insync.replicas=2` + `acks=all`. The Kafka documentation describes this combination as requiring a majority of replicas to persist a write before the producer reports success and the record becomes visible to consumers.

`min.insync.replicas` enforces two things. First, the condition for a successful write. Second, regardless of `acks`, **records do not become visible to consumers until they are replicated to all in-sync replicas and the `min.insync.replicas` condition is met**. Also note that the documentation says the meaning of this setting changes when Eligible Leader Replicas (ELR) is enabled in Kafka 4.x, so clusters using ELR should check that documentation separately.

The leader decides ISR membership. If a follower does not send a fetch or does not catch up to the leader's LEO within `replica.lag.time.max.ms` (default 30000ms, 30 seconds), it is removed from the ISR. `replica.fetch.wait.max.ms` (default 500ms) should stay well below that so low-throughput topics do not flap their ISR needlessly.

### 2.3 Two Failures: `NotEnoughReplicas` vs `NotEnoughReplicasAfterAppend`

With `acks=all` and `min.insync.replicas=2`, a producer receives an exception after retries when the ISR shrinks to one replica. The documentation distinguishes `NotEnoughReplicas` from `NotEnoughReplicasAfterAppend`.

```mermaid
flowchart TB
  W["acks=all ProduceRequest arrives"] --> ISR{"Current ISR size ≥<br/>min.insync.replicas?"}
  ISR -->|"No"| E1["NotEnoughReplicas<br/>rejected before append · TimeoutException after retries"]
  ISR -->|"Yes"| AP["Leader appends, waits for ISR replication"]
  AP --> OK{"ISR drops below the<br/>minimum before replication finishes?"}
  OK -->|"No"| S["Success response · RecordMetadata"]
  OK -->|"Yes"| E2["NotEnoughReplicas<br/>AfterAppend<br/>records may remain in the log"]
```

`NotEnoughReplicasAfterAppend` means the leader appended the records and then the ISR fell below the threshold before it could acknowledge. To the producer it is a failure, but the records may still be in the leader log and can commit later. Retrying, or taking a different path on the assumption that "failure means not written", can therefore create duplicates. Both exceptions are retriable transient errors, so the client retries within `retries` (default 2147483647) and `delivery.timeout.ms` (120s) and eventually surfaces a `TimeoutException`. There is no reason to lower `retries`; look at `delivery.timeout.ms` and how fast the ISR recovers.

### 2.4 `unclean.leader.election.enable` and KRaft

`unclean.leader.election.enable` allows a follower outside the ISR to become leader and resume writes; its default is `false`. When `false`, a partition without a majority stops serving reads and writes (a loss of availability). When `true`, availability returns but data that existed only on the out-of-ISR replica is lost. For money and order data, keeping `false` is safer.

The documentation notes a KRaft caveat. **If you enable this dynamically in KRaft mode**, you must wait for the unclean leader election thread to run on its period (default 5 minutes); to elect immediately, run `kafka-leader-election.sh` with the `unclean` option. Assuming it takes effect instantly as in the ZooKeeper era costs time during an incident.

Check related defaults as well. `producer.id.expiration.ms` defaults to 86400000 (one day), and the documentation says setting it at or above `delivery.timeout.ms` "can help prevent expiration during retries and protect against message duplication". If you suspect the rare path where a producer idles for a long time and then retries, look at this value too.

### 2.5 Creating Topics and Checking Settings

In production, set `min.insync.replicas` explicitly per topic. Since Kafka 4.3 the application paths of `num.partitions` and `default.replication.factor` are aligned (KIP-1211), but both default to 1, so it is good practice to pass them explicitly when creating topics instead of relying on -1 (automatic).

```bash
bin/kafka-topics.sh --bootstrap-server localhost:9092 --create --topic orders.incoming \
  --partitions 12 --replication-factor 3 \
  --config min.insync.replicas=2 --config compression.type=producer

bin/kafka-configs.sh --bootstrap-server localhost:9092 --entity-type topics \
  --entity-name orders.incoming --alter --add-config min.insync.replicas=2
```

To check settings on an existing topic, use `kafka-topics.sh --describe` or `kafka-configs.sh --describe`. `min.insync.replicas` is dynamically alterable, so raising the topic default to 2 and lowering it only for exceptional topics is easier to manage.

## 3. Batching, Compression, and Partitioning — Trading Throughput Against Latency

### 3.1 The `linger.ms`, `batch.size`, and `delivery.timeout.ms` Budget

`linger.ms` and `batch.size` decide how much is accumulated before a request goes out. A batch that reaches `batch.size` is sent immediately without waiting for `linger.ms`; a partial batch waits up to `linger.ms`. With the 4.0 default of 5ms, small batches coalesce to some degree without any tuning. If your latency budget is tight, set `linger.ms=0` and watch requests per second and broker load rather than just increasing `batch.size`.

The calling thread blocks in two places. First, while waiting for the Sender to free space in `buffer.memory` (32MiB). Second, while waiting for metadata. Both are bounded by `max.block.ms` (60s); exceeding it raises `BufferExhaustedException` or `TimeoutException`. If you run many producer instances or send large records, increase `buffer.memory` or `batch.size` to cut the request count.

`flush()` pushes out remaining batches immediately but increases latency for other threads sharing the producer. When each request needs an immediate answer, use `Future.get(timeout)` on the result of `send()`; when a thread needs its own producer, Spring Kafka offers `producerPerThread` (Section 5.4).

### 3.2 Compression Codecs

`compression.type` applies **per batch**. Small batches compress poorly. The producer default is `none`, and the topic default is `producer`, which retains whatever codec the producer chose. Forcing a different codec at the broker or topic level makes the broker recompress, which adds round-trip cost.

| Codec | Default level | Characteristics | Good fit |
|---|---|---|---|
| `none` | — | Zero CPU, maximum network and disk | Private networks with ample capacity where only latency matters |
| `gzip` | `compression.gzip.level` `-1` (default level) | Widely compatible, slow, medium-high ratio | When other tooling only understands gzip |
| `snappy` | — | Fast but low ratio | Legacy compatibility |
| `lz4` | `compression.lz4.level` `9` (1–17) | Balanced speed and ratio | Latency-sensitive, high-throughput |
| `zstd` | `compression.zstd.level` `3` (-131072–22) | Strong balance of ratio and speed; the de facto choice since 3.x | JSON event streams, cost reduction |

The `zstd` default level is `3`, and the negative range (-131072–22) maps to speed-first levels. Remember that `lz4` defaults to level `9` (allowed 1–17). For repetitive payloads such as JSON events, batch-level `zstd` alone cuts storage and transfer volume considerably; check the ratio with the producer metric `compression-rate-avg` (compressed / uncompressed).

### 3.3 The Partitioner

| Choice | Behavior | Caveats |
|---|---|---|
| Default (keyed) | Partition chosen by `murmur2` hash | Same key = same partition = per-partition ordering. A hot key creates a hot partition |
| Default (no key) | Sticky batching: keeps producing to one partition until `batch.size` bytes accumulate, then switches | No global order. Larger batches and more even broker load than round-robin |
| `RoundRobinPartitioner` | One record at a time in order, regardless of key | Known uneven-distribution issue (KAFKA-9965). Prefer the default sticky partitioner for new code |
| `partitioner.ignore.keys=true` | Ignores keys for hashing | Per-key ordering disappears |
| `partitioner.rack.aware=true` + `client.rack` | Sticky partition chosen from partitions whose leader is in the same rack | Reduces cross-rack traffic. Keyed records still use the hash path |

`partitioner.adaptive.partitioning.enable` defaults to `true` and steers batches away from partitions whose brokers respond slowly. If even distribution across partitions is a contractual requirement, set it to `false` and accept the impact of slow brokers.

Partition counts can be increased later, but the key-to-partition mapping changes. Changing the partition count sends the same key to a different partition and breaks ordering, so give keyed topics headroom up front.

### 3.4 Configuration Examples by Workload

```properties
# Kafka 4.4.0 Java client — only what changes from the defaults
bootstrap.servers=kafka-1:9092,kafka-2:9092,kafka-3:9092
acks=all
enable.idempotence=true
linger.ms=20
batch.size=32768
compression.type=zstd
delivery.timeout.ms=120000
request.timeout.ms=30000
max.block.ms=60000
buffer.memory=67108864
max.in.flight.requests.per.connection=5
```

| Goal | What to change | Why |
|---|---|---|
| Low latency (order and payment APIs) | `linger.ms=0`, `batch.size=16384`, `compression.type=lz4` | Removes batch waiting and trims per-request latency. Call `send()` on the calling thread and take the result via an async callback or `Future` |
| High throughput (logs and events) | `linger.ms=20–50`, `batch.size=65536–262144`, `buffer.memory=64–128MiB`, `compression.type=zstd` | Cuts the request count to save broker CPU and network |
| Durability first | `acks=all` + topic `min.insync.replicas=2` and RF 3, keep `delivery.timeout.ms` | The Section 2 combination. Leave `retries` at the default (infinite) |
| Transactions | Unique `transactional.id`, `transaction.timeout.ms=60000` | See Section 5. The client waits for the coordinator within `max.block.ms` |

## 4. KRaft 4.x Operational Changes — From 4.0 to 4.4

### 4.1 Release Timeline

| Version | Date | Changes relevant to this article |
|---|---|---|
| 4.0.0 | 2025-03-18 | ZooKeeper removed (KRaft only), KIP-890 transaction protocol v2 active by default, `linger.ms` 5 (KIP-1030) |
| 4.1.0 | 2025-09-02 | Share groups (KIP-932) preview, static-to-dynamic controller quorum upgrade support |
| 4.2.0 | 2026-02-17 | Share groups GA (KIP-932), RENEW ack type and share consumer metrics, and more |
| 4.2.1 | 2026-05-30 | Share group path deadlock fix (KAFKA-20505) |
| 4.2.2 | 2026-09-29 | 4.2 line patch (33 issues) |
| 4.3.0 | 2026-05-22 | KIP-1211 (consistent `num.partitions` and `default.replication.factor` application), KIP-1219 (KRaft fetch byte limits), KIP-1235 (`remote.log.metadata.topic.min.isr`) |
| 4.3.1 | 2026-06-25 | Kafka Streams RocksDB native memory leak fix (KAFKA-20616) |
| 4.3.2 | 2026-10-23 | Two tiered storage data-loss fixes (KAFKA-20732, KAFKA-20979), CVE patches |
| 4.4.0 | 2026-10-22 | 25 KIPs and 963 commits: `bootstrap.resolve.timeout.ms`, `TxnOffsetCommit` v6, controller unregistration, `broker.id` deprecated, and more |

### 4.2 4.4.0 Changes That Matter in Operations

| KIP | What it does | Operational meaning |
|---|---|---|
| KIP-1232 | `broker.id` deprecated | Use `node.id`. Removal is planned for 5.0, and tiered storage plugins now also receive `node.id` |
| KIP-1170 | No forward compatibility for `kafka-storage`-formatted directories | A broker must be **the same version as or newer than** the tool that formatted its directory, regardless of `--release-version` |
| KIP-909 | `bootstrap.resolve.timeout.ms` (default 0) | 0 keeps synchronous resolution; a positive value resolves asynchronously. The constructor returns immediately and failures surface later as `BootstrapResolutionException`. Streams and Connect do not support it yet, and the feature is evolving |
| KIP-1319 | `TxnOffsetCommit` v6 | Topic IDs instead of names, `GenerationId` renamed to `GenerationIdOrMemberEpoch`, and granular error codes `GROUP_ID_NOT_FOUND`, `STALE_MEMBER_EPOCH`, `UNKNOWN_TOPIC_ID` |
| KIP-1312 | Controller unregistration | `kafka-cluster.sh unregister-controller` and `kafka-metadata-quorum.sh remove-controller --unregister`. Error code `CONTROLLER_ID_NOT_REGISTERED` (136), requires metadata 4.4-IV2 |
| KIP-1220 | `kafka-cluster.sh api-versions` | Accepts both `--bootstrap-server` and `--bootstrap-controller`. `kafka-broker-api-versions.sh` is deprecated and will be removed in the next major release |
| KIP-1241 | Delayed tiered storage upload | `remote.copy.lag.bytes` (default -1, derived from `local.retention.bytes`) and `remote.copy.lag.ms` (default 0 = immediately eligible) reduce duplicate uploads |
| KIP-1191 | Dead-letter queues for share groups | After upgrading the feature to `share.version=2`, configure `errors.deadletterqueue.topic.name` and the other `errors.deadletterqueue.*` settings. Default prefix is `dlq.` |
| KIP-1242 | Misrouted connection detection | Clients send cluster and node information. `metadata.cluster.check.enable` defaults to `true`; no check occurs against brokers older than 4.4 |
| KIP-1291 | All 7 `/proc/self/io` fields via JMX | Adds `linux-disk-rchar`, `-wchar`, `-syscr`, `-syscw`, `-cancelled-write-bytes`, enabling page-cache hit-ratio and write-amplification calculations |
| KIP-892 | Kafka Streams transactional state stores | `enable.transactional.statestores` defaults to `false`. When enabled, errors no longer wipe the store; only uncommitted writes are lost and replayed |

The upgrade notes also cover a protocol decoding cap (arrays and collections over 1,000,000 elements and tagged-field sections over 10,000 fields are rejected before allocation), an OAUTHBEARER JWT validator fail-fast (a broker with a JWKS URL but no `sasl.oauthbearer.expected.audience` or `expected.issuer` now fails at startup; set `sasl.oauthbearer.allow.unverified.audience` or `issuer` to `true` to bypass), and CIDR notation in ACL host patterns (KIP-1276, 4.4-IV1). Clusters using OAUTHBEARER should check those two settings before upgrading to 4.4.

### 4.3 Dynamic Controller Quorum and Tool Changes

Kafka 4.x supports KRaft only, so the controller quorum is the cluster's availability boundary. There are two configurations.

- **Static quorum** (`kraft.version=0`): every broker and controller lists all controllers' hosts and ports in `controller.quorum.voters`. Adding or removing a controller means editing every node's configuration.
- **Dynamic quorum** (`kraft.version=1`): the voter set is stored in the metadata log and snapshots, and nodes discover the leader through `controller.quorum.bootstrap.servers` — a list where, like `bootstrap.servers`, only some entries are needed. Kafka 4.1 added support for converting a static quorum to a dynamic one; you remove `controller.quorum.voters` and add `controller.quorum.bootstrap.servers` on every node. In 4.4, KIP-1312 lets you delete an unregistered controller from the metadata.

When formatting a new cluster, if `controller.quorum.voters` is absent and one of `--standalone`, `--initial-controllers`, or `--no-initial-controllers` is used, the directory is formatted as a dynamic quorum. Check `kraft.version` through `FinalizedVersionLevel` in `kafka-features.sh --bootstrap-controller ... describe`: 0 means static, 1 or higher means dynamic.

```bash
# Finalize the 4.4 upgrade (after the rolling restart completes)
bin/kafka-features.sh --bootstrap-server localhost:9092 upgrade --release-version 4.4
# To switch to a dynamic quorum, upgrade only kraft.version
bin/kafka-features.sh --bootstrap-server localhost:9092 upgrade --feature kraft.version=1
```

### 4.4 Upgrade Order and KRaft CLI

```mermaid
flowchart TB
  M["Upgrade plan"] --> ZK{"ZooKeeper mode?"}
  ZK -->|"Yes"| MIG["Migrate to KRaft<br/>via 3.9.x"]
  ZK -->|"No"| VER["Check current feature versions<br/>kafka-features.sh describe"]
  MIG --> VER
  VER --> ROLL["Rolling restart, one broker at a time<br/>swap in 4.4.0 binaries"]
  ROLL --> FMT["Finalize the upgrade<br/>kafka-features.sh upgrade<br/>--release-version 4.4"]
  FMT --> KRAFT{"kraft.version ≥ 1?"}
  KRAFT -->|"No"| DYN["Switch to dynamic quorum<br/>controller.quorum.<br/>bootstrap.servers"]
  KRAFT -->|"Yes"| DONE["Done<br/>4.4 features · metadata version in use"]
  DYN --> DONE
```

From the 4.4.0 upgrade notes: 4.4 supports KRaft mode only, and ZooKeeper clusters must migrate to KRaft first. Software and metadata versions must be at least 3.3.x; KRaft clusters older than 3.3.x go through 3.9.x. Upgrade brokers one at a time, verify behavior, then finalize with `kafka-features.sh upgrade --release-version 4.4`. Because this version carries metadata changes (`IBP_4_4_IV2`), **metadata downgrade is not supported**.

| Task | Command |
|---|---|
| Feature and metadata versions | `bin/kafka-features.sh --bootstrap-controller localhost:9093 describe` |
| Quorum state, leader, high watermark | `bin/kafka-metadata-quorum.sh --bootstrap-server localhost:9092 describe --status` |
| Broker and controller API versions (4.4+) | `bin/kafka-cluster.sh api-versions --bootstrap-server localhost:9092` |
| Unregister a controller (4.4+) | `bin/kafka-cluster.sh unregister-controller` |
| Finalize the upgrade | `bin/kafka-features.sh --bootstrap-server localhost:9092 upgrade --release-version 4.4` |

Two fixes in 4.3.2 are also worth remembering. `KAFKA-20732`: right after a leader election, while `highestOffsetInRemoteStorage` was still -1, size-based retention deleted in-retention data from both local and remote tiers. `KAFKA-20979`: a time index could be truncated across a broker restart, letting time-based retention delete segments that should have been kept. If you use tiered storage with `retention.bytes` near the topic cap, upgrade to 4.3.2 or 4.4.0 and above.

## 5. Transactions, EOS, KIP-890, and Spring Kafka 4.2

### 5.1 The Transaction Path and Its Defaults

A transactional producer is identified by `transactional.id`. When a producer with the same `transactional.id` starts, the coordinator fences the previous instance, so a late record from a zombie instance is rejected with `ProducerFencedException`. Specifying `transactional.id` implies `enable.idempotence`, and by default transactions need at least three brokers (`transaction.state.log.replication.factor` defaults to 3).

| Item | Default | Notes |
|---|---|---|
| `transaction.timeout.ms` | `60000` (1 min) | Measured from when the first partition joins the transaction. The coordinator aborts the transaction after this |
| `transaction.max.timeout.ms` | `900000` (15 min) | Broker setting. A larger client request fails with `InvalidTxnTimeoutException` |
| `transactional.id.expiration.ms` | `604800000` (7 days) | Expires the `transactional.id` when there are no transaction status updates. Ongoing transactions never expire. Read-only setting |
| `transaction.remove.expired.transaction.cleanup.interval.ms` | `3600000` (1 hour) | Cleanup interval for expired transactions |
| `transaction.state.log.num.partitions` | `50` | Partitions of `__transaction_state`. Do not change after deployment |
| `transaction.state.log.replication.factor` | `3` | Internal topic creation fails until the cluster is at least this large |
| `transaction.state.log.min.isr` | `2` | Broker default. The development `config/server.properties` lowers it to 1 |
| `transaction.two.phase.commit.enable` | `false` | Producer setting. When `true`, the broker never expires the transactions this client starts |

The **7-day** default for `transactional.id.expiration.ms` is a commonly missed detail. One day is the default for `producer.id.expiration.ms` (producer ID expiration); the transactional ID expiration default is seven days. That 7-day value is the reference for Spring Kafka's `maxAge` (Section 5.4).

```mermaid
sequenceDiagram
  participant P as Producer
  participant TC as Transaction Coordinator
  participant L as Partition Leader
  participant C as read_committed Consumer
  P->>TC: InitProducerId(transactional.id)
  TC-->>P: producerId · epoch
  P->>P: beginTransaction()
  P->>L: Produce(epoch · records)
  L->>TC: First Produce implicitly adds partition to the transaction
  TC-->>L: Partition added
  L-->>P: acks=all response
  P->>TC: TxnOffsetCommit(consumer offsets)
  TC-->>P: Offset commit staged
  P->>TC: EndTxn(commit)
  TC->>L: WriteTxnMarkers(commit marker)
  TC-->>P: Next epoch assigned
  L-->>C: LSO advances · records visible
```

Transaction markers are control records actually written to each partition log. They consume an offset but are never delivered to consumers. Partitions using transactions therefore have non-contiguous offsets, and counting records by offset arithmetic gives the wrong answer. `__consumer_offsets` is the same kind of log, so the caveat applies there too.

### 5.2 KIP-890 Server-Side Defense — Epoch Bump and Implicit Partition Addition

Starting with Kafka 4.0, **Transactions Server-Side Defense (KIP-890)** is enabled on the server by default. The server closes two holes in the old protocol.

- **Per-transaction epoch bump**: the producer epoch is bumped for every commit or abort marker. Each transaction is uniquely identified by `(producerId, epoch)`, so records or `EndTxn` calls from an earlier transaction that arrive late over a slow network cannot merge into the next transaction. Packets from an older epoch are fenced.
- **Implicit partition addition**: new clients no longer send `AddPartitionsToTxn` explicitly. The first `Produce` of a transaction implicitly adds that partition to the transaction. This removes buggy clients that wrote to a partition before adding it, creating hanging transactions.

What about older clients? KIP-890 was designed in three parts. Part 1 covered flexible fields in transaction state records and the producer ID work from KIP-360; part 2 added the epoch bump and implicit partition addition (4.0+ clients); part 3 added verification for older clients. When a leader receives a Produce from an older client, it verifies through the coordinator whether a transaction is ongoing by calling `AddPartitionsToTxn` in `verifyOnly` mode before writing. That request version is server-internal, requires `CLUSTER` authorization, and cannot be used by clients directly.

The protocol is gated by the `transaction.version` feature flag. It is enabled automatically on the server since Kafka 4.0, and enabling it explicitly means setting `transaction.version=2`. Producer clients at 4.0 and above use the new protocol while the server has it enabled; they upgrade dynamically on their next connection (or reconnect) without a restart. They never upgrade mid-transaction — the new protocol starts with the next transaction. Downgrades are safe and work the same way.

Performance characteristics change too. Previously a client sent `AddPartitionsToTxn` and the server verified it — two calls; the new protocol has the server add partitions in one call. Because `endTransaction` is asynchronous, however, a client may start adding partitions for the next transaction before the markers are written; the server then receives `CONCURRENT_TRANSACTIONS`. The server retries this error starting at `add.partitions.to.txn.retry.backoff.ms` (default 20ms) up to `add.partitions.to.txn.retry.backoff.max.ms` (default 100ms) before returning it to the client. Both are read-only broker settings; overall transaction latency does not increase, but the wait shifts into Produce latency. The legacy-client verification path is visible through `kafka.server:type=AddPartitionsToTxnManager` metrics `VerificationFailureRate` and `VerificationTimeMs`.

Kafka 4.4.0's KIP-1319 bumps `TxnOffsetCommit`, the offset commit API in this flow, to v6. Topic names become topic IDs, `GenerationId` is renamed to `GenerationIdOrMemberEpoch`, and errors previously collapsed into `ILLEGAL_GENERATION` split into `GROUP_ID_NOT_FOUND`, `STALE_MEMBER_EPOCH`, and `UNKNOWN_TOPIC_ID`. In read-process-write paths where a transactional producer commits consumer group offsets, this makes root causes easier to distinguish.

### 5.3 Consumer `isolation.level` and the LSO

To see only records committed by transactional producers, a consumer must set `isolation.level` to `read_committed`. **The Java consumer default is `read_uncommitted`**, so a default consumer on the same topic receives aborted records as well.

- With `read_committed`, `poll()` returns records only up to the **Last Stable Offset (LSO)**. The LSO is one less than the offset of the first open transaction (or the high watermark when no transaction is open), and records after an ongoing transaction are withheld until it completes. While a transaction is open, the consumer cannot read up to the high watermark.
- With `read_committed`, `seekToEnd()` also returns the **LSO**, not the high watermark. While a transaction is open, "catch up to the end" stalls at the LSO.
- One long-lived open transaction stalls every `read_committed` consumer on that partition. `transaction.timeout.ms` (default 60s) and `transaction.max.timeout.ms` (default 15 min) bound it, but a zombie producer, coordinator failure, or slow marker fan-out can pin the LSO for a long time. A pinned LSO is an outage easily misdiagnosed as "the consumer is slow".
- Consumers at `read_uncommitted` (the default) ignore the LSO and receive aborted records too. If even one reader of a topic uses `read_uncommitted`, transaction atomicity is gone for that reader.

There are also per-language default differences. librdkafka-based consumers default `isolation.level` to `read_committed` (Confluent Python Client 2.x and 4.4 Preview docs). The warning "Java consumers default to `read_uncommitted` and are unsafe" is about the Java client; teams mixing consumers should check each client's defaults.

### 5.4 Spring Kafka 4.2 Transaction Configuration

Spring for Apache Kafka 4.2.0 (2026-11-19) is based on `kafka-clients` 4.4.0 and Spring Framework 7.1; 4.2.1 (tagged 2026-12-17, Maven Central announcement 12-24) fixes the exponential cause-chain traversal in `ExceptionMatcher` (CVE-2026-59498) by making it linear and fixes a retry topic back-off longer than one day being silently skipped. On the producer and transaction side, the relevant 4.2.0 change is "Recreate idempotent non-transactional producer after `InvalidPidMappingException`" (#4907).

The shortest way to turn on transactions is `spring.kafka.producer.transaction-id-prefix`. When Spring Boot sees it, it auto-configures a `KafkaTransactionManager` bean and wires it into the listener container.

| Setting or behavior | Value or rule | Caveat |
|---|---|---|
| `spring.kafka.producer.transaction-id-prefix` | Unique per instance | `transactional.id` is `prefix + n` (n starts at 0). Overlapping prefixes fence each other across instances |
| `spring.kafka.template.allow-non-transactional` | Default `false` (added in 4.1) | Calling a transactional template outside a transaction throws `IllegalStateException` by default. When `true`, it sends with a non-transactional producer |
| `DefaultKafkaProducerFactory.maxAge` | Shorter than `transactional.id.expiration.ms` (default 7 days) | Since 2.5.8. Prevents an idle transactional producer from getting `ProducerFencedException` (without a rebalance) after expiry |
| `setProducerPerThread(true)` | Default `false` | Since 2.3. With a producer per thread you must call `closeThreadBoundProducer()` yourself; `destroy()` and `reset()` do not close them |
| `TransactionIdSuffixStrategy` | `DefaultTransactionIdSuffixStrategy(maxCache)` | Since 3.2. Throws `NoProducerAvailableException` when the range is exhausted. With `KafkaTransactionManager` and a `ConcurrentMessageListenerContainer`, set `maxCache ≥ concurrency` |
| `KafkaTemplate.executeInTransaction` | Commits when the callback returns normally, rolls back on exception | If a transaction is already active, it does not reuse it; it starts a new nested transaction |
| Container transactions + non-blocking retries | Cannot be combined | When the listener throws, the container transaction commits and the record goes to the retry topic |
| Synchronization on `KafkaTransactionManager` | Off by default | Do not enable synchronization on both it and a `DataSourceTransactionManager` |
| `ChainedKafkaTransactionManager` | Deprecated since 2.7 | Put a `KafkaTransactionManager` on the container and annotate the listener method with `@Transactional` instead |

`KafkaTransactionManager` is a `PlatformTransactionManager`, but it cannot provide XA transactions. Synchronizing it with a database transaction only orders commits; it is best-effort. As in the documentation's example, calling `kafkaTemplate.send()` inside `@Transactional` (with the database transaction manager) commits the database transaction first and the Kafka transaction second. To commit Kafka first, nest transactions: an outer method on the database manager and an inner `@Transactional` method on the `KafkaTransactionManager`. If the commit of the synchronized transaction fails (after the primary transaction has already committed), versions 2.5.17, 2.6.12, 2.7.9, and 2.8.0 onward throw the exception to the caller; earlier versions logged it at debug level and swallowed it.

```yaml
spring:
  kafka:
    bootstrap-servers: kafka-1:9092,kafka-2:9092,kafka-3:9092
    producer:
      acks: all
      compression-type: zstd
      batch-size: 32KB
      transaction-id-prefix: order-producer-${HOSTNAME}-
      properties:
        linger.ms: 20
    template:
      observation-enabled: true
    consumer:
      isolation-level: read_committed
      enable-auto-commit: false
```

Spring Boot 4.2's `KafkaProperties.Producer` exposes `acks`, `batchSize`, `bufferMemory`, `compressionType`, `retries`, `transactionIdPrefix`, and `properties`. Values without a dedicated field, such as `enable.idempotence` and `linger.ms`, go through `spring.kafka.producer.properties.*`. `spring.kafka.template.observation-enabled` defaults to `false`, so turn it on to get tracing and observations ([OpenTelemetry Distributed Tracing](/en/posts/opentelemetry-distributed-tracing-design/)).

```java
@Configuration
class KafkaTxConfig {

    @Bean
    ProducerFactory<String, String> producerFactory() {
        Map<String, Object> config = new HashMap<>();
        config.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, "kafka-1:9092,kafka-2:9092,kafka-3:9092");
        config.put(ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG, StringSerializer.class);
        config.put(ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG, StringSerializer.class);
        config.put(ProducerConfig.ACKS_CONFIG, "all");
        config.put(ProducerConfig.ENABLE_IDEMPOTENCE_CONFIG, true);
        config.put(ProducerConfig.COMPRESSION_TYPE_CONFIG, "zstd");

        DefaultKafkaProducerFactory<String, String> factory = new DefaultKafkaProducerFactory<>(config);
        factory.setTransactionIdPrefix("order-producer-" + instanceId + "-");
        factory.setMaxAge(Duration.ofHours(6)); // < transactional.id.expiration.ms (default 7 days)
        return factory;
    }

    @Bean
    KafkaTransactionManager<String, String> kafkaTransactionManager(ProducerFactory<String, String> pf) {
        return new KafkaTransactionManager<>(pf);
    }

    @Bean
    KafkaTemplate<String, String> kafkaTemplate(ProducerFactory<String, String> pf) {
        KafkaTemplate<String, String> template = new KafkaTemplate<>(pf);
        template.setAllowNonTransactional(false);
        return template;
    }
}
```

In a read-process-write listener, `kafkaTemplate.send()` automatically joins the transaction started by the container. The consumer offset is committed in the same transaction, so if the listener throws, both the sent records and the offset roll back.

```java
@KafkaListener(topics = "orders.incoming", groupId = "order-processor")
public void process(String order) {
    kafkaTemplate.send("orders.validated", order); // joins the container transaction
}
```

One more caveat: if that listener also writes to a database, the Kafka transaction and the database transaction are separate. If the listener writes to the database and then throws, Kafka rolls back but the database row remains. That boundary is the subject of Section 5.5.

### 5.5 The Exactly-Once Boundary — the Database Is Outside Kafka Transactions

A Kafka transaction can only cover Kafka partitions and `__consumer_offsets` (consumer offsets). Database writes, HTTP calls, and email sends cannot join it, and there is no 2PC/XA between Kafka and a database. The documentation also states that `KafkaTransactionManager` cannot provide XA. "Kafka exactly-once plus a database write" is therefore solved one of three ways.

1. **Transactional Outbox**: write the business table and an outbox table in the same database transaction, and let a separate relay (SKIP LOCKED polling or Debezium CDC) publish to Kafka. This removes the dual-write gap between the database commit and the publish ([Transactional Outbox](/en/posts/transactional-outbox-pattern/), [CDC with Debezium](/en/posts/cdc-debezium-postgresql-production-design/)).
2. **Idempotent consumer**: keep the Kafka transaction and make the database write idempotent — a unique constraint on an event ID or `(topic, partition, offset)`, or key-based handling as in [Idempotency Keys](/en/posts/idempotency-key-design/).
3. **Query-based compensation**: commit the database first and add retry or compensation work when the Kafka publish fails. Simple to implement, but missed compensations must be monitored.

Wrapping a database and Kafka in one `@Transactional` with `KafkaTransactionManager` synchronization only orders commits; it provides no atomicity. If an outage hits mid-commit, one of the two is committed and the other is not. Accepting that limit and designing with one of the three options is the honest approach.

## 6. Observability, Failure Handling, and Checklist

### 6.1 Metrics to Watch

| Layer | Metric | What it tells you |
|---|---|---|
| Producer | `record-send-rate`, `record-error-rate`, `record-retry-rate` | Throughput, error rate, retry rate. If `record-retry-rate` climbs relative to `record-send-rate`, look at ISR, brokers, and the network |
| Producer | `request-latency-avg`, `request-latency-max` | Produce round trip. Near 30s, look at `request.timeout.ms` and the ISR |
| Producer | `batch-size-avg`, `records-per-request-avg`, `compression-rate-avg` | Whether batches coalesce as intended and whether compression helps |
| Producer | `bufferpool-wait-ratio`, `bufferpool-wait-time-ns-total`, `record-queue-time-avg` | Buffer pressure and batching delay. Slowly rising values precede `BufferExhaustedException` |
| Broker | `UnderReplicatedPartitions`, `UnderMinIsrPartitionCount`, `AtMinIsrPartitionCount` | ISR shrinkage. When `UnderMinIsrPartitionCount > 0`, `acks=all` producers start failing |
| Broker | `OfflinePartitionsCount`, `ActiveControllerCount` | Partitions without a leader, and controller election state (the cluster sum should be 1) |
| KRaft | `kafka.server:type=raft-metrics` — `Current Leader`, `High Watermark`, `Log End Offset`, `Average Commit Latency` | Quorum leader and commit latency. A `Current Leader` stuck at -1 means a lost quorum |
| Transactions | `kafka.server:type=transaction-coordinator-metrics,name=partition-load-time-avg`, `AddPartitionsToTxnManager,name=VerificationFailureRate` | Transaction state load time and legacy-client verification failure rate |
| Consumer | Group lag, `records-lag-max`, whether the LSO is pinned | Whether `read_committed` consumers are stuck at the LSO rather than the high watermark |

Spring Boot 4.2's `KafkaMetricsAutoConfiguration` attaches `KafkaClientMetrics` through `MicrometerProducerListener` and `MicrometerConsumerListener`, exposing the JMX metrics as Micrometer meters (`kafka.producer.*`, tagged with `spring.id`). If you define your own `ProducerFactory` bean and replace the default auto-configuration, these listeners can go missing; inject `DefaultKafkaProducerFactoryCustomizer` and call `customize(factory)`, or attach the listener yourself.

### 6.2 Symptom Triage

| Symptom | Common cause | Response |
|---|---|---|
| `TimeoutException: Expiring N record(s)` | No acknowledgement within `delivery.timeout.ms` (120s): ISR shortage, broker overload, leader movement | Check `UnderReplicatedPartitions` and `UnderMinIsrPartitionCount`, request latency, ISR recovery time. `retries` is already infinite |
| `NotEnoughReplicas` | `acks=all` with ISR < `min.insync.replicas` | Find why followers lag (`replica.lag.time.max.ms` 30s). Do not work around it by enabling `unclean.leader.election.enable` |
| `NotEnoughReplicasAfterAppend` | ISR dropped below the threshold after append, before the response | Records may remain in the log. Check retry and duplicate handling |
| `BufferExhaustedException` / `max.block.ms exceeded` | `buffer.memory` (32MiB) exhausted, metadata delayed | Tune `batch.size`, producer count, and `buffer.memory`; check broker reachability |
| `RecordTooLargeException` | Exceeds `max.request.size` (1MiB) or `max.message.bytes` (1048588) | Split or compress payloads; raise both limits together if the topic really needs it |
| `ProducerFencedException`, `InvalidProducerEpochException` | Another instance uses the same `transactional.id`, or reuse after idle expiry (7 days) | Unique prefix per instance, `maxAge` < 7 days |
| `OutOfOrderSequenceException` | Idempotent producer state mismatch (PID or sequence corruption) | Fatal; retries do not fix it. Close and recreate the producer |
| Frequent `CONCURRENT_TRANSACTIONS` | Previous transaction's markers complete slowly, or `EndTxn` is slow | Transient values are normal. If frequent, check marker fan-out, coordinator load, `transaction.timeout.ms` |
| `read_committed` consumers stall | A long-open transaction, or a zombie producer | Confirm the LSO is pinned; check transaction timeouts and coordinator state |
| `InvalidTxnTimeoutException` | `transaction.timeout.ms` > `transaction.max.timeout.ms` (900000) | Keep client timeouts below the broker limit |

### 6.3 Diagnostic Commands

```bash
# Topic ISR and settings (min.insync.replicas, compression.type)
bin/kafka-topics.sh --bootstrap-server localhost:9092 --describe --topic orders.incoming
# Consumer group lag
bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 --describe --group order-processor
# Feature versions (metadata.version, transaction.version, share.version, kraft.version)
bin/kafka-features.sh --bootstrap-controller localhost:9093 describe
# KRaft quorum status
bin/kafka-metadata-quorum.sh --bootstrap-server localhost:9092 describe --status
# 4.4+: broker and controller API versions
bin/kafka-cluster.sh api-versions --bootstrap-server localhost:9092
# Send a test message with explicit settings
bin/kafka-console-producer.sh --bootstrap-server localhost:9092 \
  --topic orders.incoming --producer-property acks=all --producer-property enable.idempotence=true
```

### 6.4 A 12-Point Checklist

1. Adopt **three replicas + `min.insync.replicas=2` + `acks=all`** as the business topic standard. Do not leave the default `min.insync.replicas=1` in place.
2. Confirm **`unclean.leader.election.enable=false`**. Enabling it dynamically in KRaft waits for the election thread's period (default 5 minutes); use `kafka-leader-election.sh` with the `unclean` option for immediate election.
3. **Trust the Java client's `enable.idempotence=true` and `acks=all` defaults**, but check for code that overrides `acks`, `retries`, or `max.in.flight`. Set `enable.idempotence=true` explicitly on librdkafka-based clients.
4. Choose **`linger.ms`, `batch.size`, and `compression.type` (zstd default level 3)** against your latency and throughput budgets, and keep `delivery.timeout.ms` ≥ `request.timeout.ms` + `linger.ms`.
5. Watch **`buffer.memory` (32MiB) and `max.block.ms` (60s)** and alert on `bufferpool-wait-ratio` and `record-queue-time-avg`.
6. Pick **partition keys per entity** so the same key lands on the same partition, and never change the partition count of a keyed topic after the fact. Keyless events use the default sticky partitioner.
7. On 4.x clusters, check **KRaft status, `metadata.version`, and `kraft.version`**; before upgrading to 4.4, check the `kafka-storage` format tool version (KIP-1170) and the OAUTHBEARER fail-fast settings.
8. In 4.4, **`bootstrap.resolve.timeout.ms` defaults to 0 (synchronous)**. If you switch to asynchronous resolution, implement `BootstrapResolutionException` handling and client recreation, and remember Streams and Connect do not support it yet.
9. Give each transactional producer instance a **unique `transactional.id` (prefix)**, keep `transaction.timeout.ms` (60s) ≤ `transaction.max.timeout.ms` (900s), and size producer lifetimes against `transactional.id.expiration.ms` (7 days).
10. **Spring Kafka**: `transaction-id-prefix` + `isolation-level: read_committed` + `enable-auto-commit: false`, `maxAge` < 7 days, `allowNonTransactional` only where needed. Do not mix container transactions with non-blocking retries.
11. When a database is involved, assume **Kafka transactions cannot encompass it** and add an outbox, CDC, or an idempotent consumer.
12. **Metrics and alerts**: producer `record-error-rate`, `record-retry-rate`, `request-latency`, `bufferpool-wait-ratio`; broker `UnderReplicatedPartitions`, `UnderMinIsrPartitionCount`, `OfflinePartitionsCount`, `ActiveControllerCount`; KRaft `Current Leader`; and `read_committed` LSO delay on a dashboard.

For Kafka producer settings, "the defaults are already good" is largely true. They are good because Kafka 3.0 and 4.0 changed `acks=all`, idempotence, `linger.ms=5`, and the KIP-890 transaction protocol to defaults — and the conditions those defaults assume (`min.insync.replicas=2`, a healthy ISR, a unique `transactional.id`, idempotency outside the database) are still the operator's job. If items 1, 3, 9, 10, and 11 of the checklist above are covered, the next incident will not take long to tell "the producer is slow" apart from "Kafka lost data".
