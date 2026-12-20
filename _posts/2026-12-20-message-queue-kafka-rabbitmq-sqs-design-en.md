---
layout: post
title: "Message Queues in Practice: Choosing and Designing with Kafka, RabbitMQ, and AWS SQS"
summary: "Kafka 4.4 Share Groups, RabbitMQ 4.4 quorum queue delays, and SQS FIFO, visibility timeout, and partial batch failures in practice."
image: /img/og/message-queue-kafka-rabbitmq-sqs-design-en.png
image_alt: "Message Queues in Practice: Choosing and Designing with Kafka, RabbitMQ, and AWS SQS"
category: Dev
lang: en
ref: message-queue-kafka-rabbitmq-sqs-design
permalink: /en/posts/message-queue-kafka-rabbitmq-sqs-design/
---

<dl class="facts">
  <div><dt>Kafka</dt><dd>4.4.0</dd></div>
  <div><dt>RabbitMQ</dt><dd>4.4.2</dd></div>
  <div><dt>SQS ceiling</dt><dd>12<small>h</small></dd></div>
  <div><dt>Share Group</dt><dd>KIP-932</dd></div>
</dl>

## With message queues, what you guarantee matters more than what you pick

"Which is better, Kafka or RabbitMQ?" has no good answer. They do not solve the same problem. Kafka is an **event log** designed to keep records around and let multiple consumer groups read from their own offsets. RabbitMQ centers on a **queue where a broker routes messages, consumers process them, and ACK them**. AWS SQS offers that queue as a **managed API**. All three look alike from the outside — "hand off work asynchronously" — but delivery guarantees, ordering, reprocessing, and delays are designed very differently in each.

In production, most incidents come not from picking the wrong queue but from **assuming the wrong guarantee**. When beliefs like "a queue delivers once", "messages arrive in order", "if I die before ACK it comes back", or "putting it in the DLQ ends the problem" meet real behavior, you get duplicate payments, out-of-order state, endless retries, and growing backlogs.

As of December 2026, the current baselines for the three products are:

- **Apache Kafka 4.4.0** (2026-10-22) — KRaft-only since ZooKeeper was removed in 4.0, with the new consumer group protocol **KIP-848** now generally available. **KIP-932 Queues for Kafka (Share Groups)** became production-ready in 4.2 (2026-02-17), and 4.4.0 adds **KIP-1191 share group DLQs**.
- **RabbitMQ 4.4.2** (2026-12-14) — classic queue mirroring was removed in 4.0 and CQv1 storage in 4.3.0. The standard architecture is now the Raft-based **quorum queue**, and after 4.3's delayed retry and consumer timeout, 4.4 adds **delayed messages**, **deferred messages**, and **AZ-aware member placement**.
- **Amazon SQS** — Standard and FIFO queues, a High Throughput FIFO mode, Lambda partial batch responses (`ReportBatchItemFailures`), and a hard ceiling of 12 hours on visibility timeout.

This article is organized into six parts:

1. Log vs broker vs managed queue — architecture and selection criteria
2. Apache Kafka 4.4 — event streaming and KIP-932 Share Groups
3. RabbitMQ 4.4 — quorum queues and three message delay patterns
4. AWS SQS — Standard and FIFO, visibility timeout, and partial batch failures
5. Delivery guarantees, idempotency, ordering, and DLQ patterns
6. Troubleshooting and a selection checklist

For Kafka consumer retry and DLQ internals, see [Kafka Consumer Retry and DLQ Design](/en/posts/kafka-consumer-retry-dlq-design/). For emitting events together with a database transaction, see [Transactional Outbox Pattern in Practice](/en/posts/transactional-outbox-pattern/).

## 1. Log vs broker vs managed queue — architecture and selection criteria

### 1.1 Core comparison

| Aspect | Apache Kafka 4.4 | RabbitMQ 4.4 | Amazon SQS |
|---|---|---|---|
| Core model | Partitioned append-only log | Broker routing plus queues | Managed distributed queue (pull API) |
| Message lifetime | Retained for the retention window (replayable) | Gone once ACKed (streams are separate) | Gone once deleted (no replay) |
| Consumption unit | Consumer group offset per partition; Share Groups use per-record locks | Queue with consumer prefetch, per-message ACK | Per-message receipt handle and visibility timeout |
| Ordering | Per partition (key) | FIFO in a single queue; redelivery can reorder | Best effort on Standard; per MessageGroupId on FIFO |
| Delivery guarantee | At-least-once by default (EOS with transactions) | At-least-once with manual ACK | At-least-once on Standard; FIFO preserves order within a group |
| Delay and scheduling | Not built in (topics plus a scheduler) | 4.3 delayed retry; 4.4 delayed and deferred messages | `DelaySeconds` up to 15 minutes, visibility timeout |
| Routing | Topic subscriptions, key hash partitioning | Exchanges: direct, topic, fanout, headers | Per queue, no routing |
| Operational burden | Brokers, KRaft, partitions, rebalances | Erlang cluster, queues, policies | Managed by AWS; IAM, quotas, DLQs |
| Best fit | Event streaming, log collection, replay and analytics pipelines | Work distribution, rich routing, scheduled or ordered work | AWS-native async work, serverless integration |

### 1.2 Model differences — pull log, push/ACK queue, managed pull

**Kafka is a log.** Producers append records to the end of a partition, and consumers read from their own offset. The broker only tracks an offset per consumer group; it does not track per-message acknowledgements. That is why multiple consumer groups can read the same topic independently and replay data while it is still within retention. The trade-off is that **partition count caps parallelism** and a single slow record holds back everything behind it in the same partition.

**RabbitMQ is a broker-pushed queue.** Producers publish to an exchange, and the exchange routes messages to queues by binding rules. Queued messages are pushed to consumers within their prefetch limit and stay in the queue until the consumer sends `basic.ack`. If a connection drops or a consumer times out before ACK, the message is redelivered. Messages exist only while they sit in the queue, so "read yesterday's messages again" is not its job (streams or Kafka cover that). This model excels at **rich control — exchanges, bindings, priorities, TTL, DLX, delays — and natural backpressure via per-consumer prefetch**.

**Amazon SQS is a managed pull queue.** Once a consumer fetches messages with `ReceiveMessage`, they stay invisible to other consumers for the **visibility timeout**. The message disappears only when the consumer calls `DeleteMessage`; if it crashes or misses the deadline, the message becomes visible again. In other words, **the visibility timeout is the ACK lease**. Consumers pull (polling or Lambda event source mappings), so there is no broker-driven push backpressure.

### 1.3 Decision flow

```mermaid
flowchart TD
  A["Do you need to replay messages later?"] -->|"Yes"| B["Is it an event stream read independently by several consumers?"]
  B -->|"Yes"| K["Apache Kafka"]
  B -->|"No, it is a work queue"| C["Do you need rich routing, delays, priorities, or scheduling?"]
  A -->|"No"| C
  C -->|"Yes"| R["RabbitMQ Quorum Queue"]
  C -->|"No"| D["Are managed AWS services and minimum ops your priority?"]
  D -->|"Yes"| S["Amazon SQS"]
  D -->|"No"| R
```

A common mistake is **using Kafka as a work queue** or **using SQS as an event store**. If you put work items on a Kafka topic and expect "process once", consumer group offset commits will still produce duplicates, and one slow record blocks the whole partition. Conversely, an event that must be reprocessable does not belong only in SQS, because a deleted or expired message cannot be brought back. In 2026 Kafka offers near-queue semantics through KIP-932 Share Groups for **record-level parallelism**, but it still sits on top of partitions, retention, and offsets — understand that log model before adopting it.

One more thing crosses all three products: **dual writes**. Unless the database commit and the message publish share one transaction, you need the outbox pattern to own publishing ([Transactional Outbox](/en/posts/transactional-outbox-pattern/)). Retry storms and failure propagation follow the same rules we covered in [Circuit Breakers and Retries in Practice](/en/posts/circuit-breaker-and-retry-design/).

## 2. Apache Kafka 4.4 — event streaming and KIP-932 Share Groups

### 2.1 The Kafka 4.4.0 baseline

Apache Kafka 4.4.0 was released on 2026-10-22 (25 KIPs and 963 commits since 4.3.0). The active support lines are 4.4, 4.3.2, and 4.2.2.

| Item | Detail |
|---|---|
| 4.4.0 release | 2026-10-22, 25 KIPs |
| 4.3.2 release | 2026-10-23; fixes two data-loss bugs around tiered storage size preservation and time-index truncation |
| ZooKeeper | Removed in 4.0; KRaft only |
| Java requirements | Java 17+ for brokers and Connect, Java 11+ for clients, Java 25 supported |
| New consumer group protocol | KIP-848, GA in 4.0. The broker computes incremental, cooperative assignments |
| Share Groups | KIP-932, production-ready in 4.2; KIP-1191 DLQ added in 4.4.0 |

### 2.2 The partition-level ceiling of classic consumer groups

In a classic Kafka consumer group, parallelism is fixed by **partition count**. Twelve partitions with twenty consumers leaves eight consumers idle. If records are skewed to one key (say, a large customer ID), one partition gets hot while the others sit idle. Within a partition, records are processed in offset order, so one record held up by retries blocks everything behind it on the same consumer. Teams have worked around this by changing keys, adding partitions, or using retry topics and DLTs ([Kafka Consumer Retry and DLQ Design](/en/posts/kafka-consumer-retry-dlq-design/)).

### 2.3 KIP-932 Queues for Kafka — Share Groups

A Share Group divides a topic's work **by record rather than by partition**. Twenty share consumers on twelve partitions leave none idle. The key mechanics:

- **Per-record acquisition lock**: records returned by `poll` are invisible to other consumers for a period. The default is 30 seconds (`group.share.record.lock.duration.ms` on the broker; clients request it with `share.record.lock.duration.ms`, clamped to the broker's min and max).
- **Three explicit acknowledgements**: `ACCEPT` (success, archived), `RELEASE` (transient failure, eligible for redelivery), and `REJECT` (permanent failure, not redelivered). The default is `share.acknowledgement.mode=implicit`; for per-record control, set it to `explicit` and acknowledge every record before the next poll.
- **Delivery attempt limit**: records whose lock expires or that are released become available again and increase their delivery count. The default limit is `group.share.delivery.count.limit=5` (minimum 2, maximum 10); past it, the record is archived and no longer delivered. This count is approximate, not an exact redelivery counter.
- **Share Partition Start Offset (SPSO)**: each partition tracks its lowest incomplete offset and advances as records complete. Therefore Share Groups **do not preserve key ordering**. If events for the same key must stay in order, keep using a classic consumer group with a partition key.
- **Production-ready in 4.2**: after early access in 4.0 and preview in 4.1, Share Groups became production-ready in 4.2 (2026-02-17), adding lock renewal **RENEW** (KIP-1222), the `ShareAcquireMode` options `batch_optimized` and `record_limit` (KIP-1206), and share group lag metrics (KIP-1226).

| Aspect | Consumer Group | Share Group (4.2+) |
|---|---|---|
| Unit of work | Whole partitions assigned | Per-record lock |
| Parallelism ceiling | Number of partitions | Record-level, independent of partition count |
| Ordering | Offset order within a partition | None (concurrent processing, completion order irrelevant) |
| Redelivery | On failure before offset commit or explicit `seek` | Automatic on lock expiry or RELEASE |
| Poison pills | Retry topics and DLTs (e.g. Spring Kafka) | REJECT, delivery limit, and DLQ in 4.4 |
| Best fit | Event sourcing, ordered stream processing, CDC | High-volume work queues, mixed slow jobs, partition hotspots |

### 2.4 KIP-1191 — share group DLQs (Kafka 4.4.0)

The 4.4.0 share group DLQ moves **records that were rejected or hit the delivery attempt limit** to a dedicated DLQ topic.

- Upgrade the cluster feature `share.version` to **2** to enable DLQs.
- Set the share group dynamic config `errors.deadletterqueue.topic.name` to the DLQ topic name (default `""`, disabled).
- The DLQ topic name must start with the cluster dynamic config `errors.deadletterqueue.topic.name.prefix` (default `dlq.`).
- If you create the DLQ topic yourself, set its dynamic config `errors.deadletterqueue.group.enable` to `true`. Setting the cluster config `errors.deadletterqueue.auto.create.topics.enable` (default `false`) lets the cluster create it.
- By default, DLQ records carry only **original metadata** such as group, topic, partition, offset, and delivery count. Set `errors.deadletterqueue.copy.record.enable` to `true` to copy the original record payload as well.

An explicit-ack Java client looks like this:

```java
Properties props = new Properties();
props.put("bootstrap.servers", "broker1:9092,broker2:9092");
props.put("group.id", "order-work-share");
props.put("share.acknowledgement.mode", "explicit");
props.put("key.deserializer", "org.apache.kafka.common.serialization.StringDeserializer");
props.put("value.deserializer", "org.apache.kafka.common.serialization.StringDeserializer");

try (KafkaShareConsumer<String, String> consumer =
         new KafkaShareConsumer<>(props, new StringDeserializer(), new StringDeserializer())) {
    consumer.subscribe(List.of("orders.work"));
    while (true) {
        ConsumerRecords<String, String> records = consumer.poll(Duration.ofSeconds(1));
        for (ConsumerRecord<String, String> record : records) {
            try {
                process(record);                                  // make it idempotent
                consumer.acknowledge(record, AcknowledgeType.ACCEPT);
            } catch (TransientException e) {
                consumer.acknowledge(record, AcknowledgeType.RELEASE); // redeliver later
            } catch (PermanentException e) {
                consumer.acknowledge(record, AcknowledgeType.REJECT);  // goes to the DLQ
            }
        }
        consumer.commitAsync();
    }
}
```

Inspect share groups with `kafka-share-groups.sh`:

```bash
kafka-share-groups.sh --bootstrap-server broker1:9092 --describe --group order-work-share
```

### 2.5 KIP-848 and Spring configuration

KIP-848 is the new consumer group protocol in which the broker computes assignments and clients receive incremental updates. It became GA in Kafka 4.0 (2025-03-18), and rebalances are far quieter than with the classic protocol. Note that the client default is still `classic`, so you must opt in.

```yaml
# application.yml (Spring Kafka 4.x + kafka-clients 4.4.0)
spring:
  kafka:
    bootstrap-servers: broker1:9092,broker2:9092
    consumer:
      group-id: order-consumer
      enable-auto-commit: false
      auto-offset-reset: earliest
      properties:
        group.protocol: consumer          # KIP-848 protocol
    listener:
      ack-mode: record
      concurrency: 6
```

- With `group.protocol=consumer`, the group uses `group.consumer.session.timeout.ms` (default 45000), `group.consumer.heartbeat.interval.ms` (default 5000), and `group.consumer.assignors`.
- Share Groups and classic consumer groups can read the same topic, but they cannot share a group ID. Keep topics used as work queues on a dedicated share group.
- Order-sensitive events (order state transitions, for example) belong on key-partitioned classic consumer groups, not Share Groups.
- For rebalance and retry pitfalls, see [Kafka Consumer Retry and DLQ Design](/en/posts/kafka-consumer-retry-dlq-design/). For trace propagation, see [OpenTelemetry Distributed Tracing in Practice](/en/posts/opentelemetry-distributed-tracing-design/).

## 3. RabbitMQ 4.4 — quorum queues and three message delay patterns

### 3.1 The standard architecture after 4.x — quorum queues

RabbitMQ 4.x retired the old high-availability features of classic queues.

- **Classic queue mirroring was removed in 4.0.** Use quorum queues for replicated high availability.
- **CQv1 storage was removed in 4.3.0.** Declaring a queue with `x-queue-mode` set to any value or `x-queue-version: 1` now fails. Classic queues that migrated to CQv2 in 4.2 continue to work.
- Since 4.3.0, `transient_nonexcl_queues` (non-durable, non-exclusive classic queues) are disabled by default.
- **RabbitMQ 4.4 requires at least Erlang/OTP 27.0** and supports Erlang 28 and 29 (on Erlang 29, the post-quantum TLS 1.3 group `x25519mlkem768` is the default preference).

**Quorum queues are replicated queues built on the Raft consensus algorithm.** The default group has three members, and a majority (two) must be alive for writes and consumption. Messages accepted by the leader are confirmed only after replication to a majority, so the queue survives a node loss and the leader is replaced without message loss. The cost is higher latency than classic queues because of Raft replication and fsync, and storage multiplied by the member count.

### 3.2 When to use quorum queues — and when not to

| Aspect | Guidance |
|---|---|
| Good fit | Durable work queues; business messages needing ordering, priority, or delay; poison pill isolation via DLX |
| Member count | Default 3. Five members on a five-node cluster is usually not worth the write latency and cost |
| Queue count | Far more than 5,000 quorum queues is not recommended (member and Raft state overhead) |
| Poor fit | Ephemeral ultra-low-latency work, sustained backlogs of 5M+ messages, large fanout |
| Alternatives | Streams for those cases; Kafka when partition and retention semantics are required |

Since 4.3, quorum queues can dead-letter or drop messages that exceed **delivery-limit** (default 20), and **consumer timeout** reclaims messages held unacknowledged for too long. From 4.4.0, changing a `delivery-limit` policy applies to existing quorum queues, and removing the policy returns them to the default 20. A negative value means no limit.

### 3.3 Three delay patterns — delayed message vs delayed retry vs deferred message

RabbitMQ 4.4 quorum queues handle delay in three distinct ways. The names look similar, but the purposes differ.

| Pattern | Since | Configured with | Behavior | Problem it solves |
|---|---|---|---|---|
| Delayed message (publish delay) | 4.4 | `x-opt-delivery-time` (Unix ms) | Routed and replicated immediately, delivered only at the given time | "Process in 15 minutes", scheduled runs, cooldowns |
| Delayed retry | 4.3 | `x-delayed-retry-type`, `-min`, `-max`, or `x-opt-delivery-time` on redelivery | Returned messages are held in a delayed state and redelivered with linear backoff | Transient failures (downstream outage, rate limits) |
| Deferred message (hold and reorder) | 4.4 | AMQP 1.0 `modified` outcome with `x-opt-deferral-token` and `x-opt-delivery-time` | Hold with a token until the prerequisite is ready, then claim by token | Reordering (resequencer), waiting on dependent work |

- **Delayed messages** work on quorum queues without any plugin. Routing and replication happen immediately and the confirm follows replication, but the message is not consumable until the specified time. Delayed messages **count toward queue length limits**. AMQP 1.0 uses the `x-opt-delivery-time` message annotation (timestamp or integer); AMQP 0-9-1 uses a `long` header. Unlike the older `rabbitmq_delayed_message_exchange` plugin, you do not need a special exchange.
- **Delayed retry** arrived in 4.3. The delay is linear backoff: `min(delayed-retry-min × delivery_count, delayed-retry-max)`. `x-delayed-retry-type` is one of `disabled` (default), `all`, `failed`, or `returned`. Watch out: since 4.3, `delivery-limit` counts `delivery-count` (failed delivery attempts), so AMQP 0-9-1 `basic.nack(requeue=true)` or consumer timeouts do not count toward the limit and can lead to **unlimited redeliveries**. To bound retries, use failure-style returns (`basic.reject`, AMQP 1.0 `modified` with `delivery_failed=true`), or combine DLX and TTL retry queues.
- **Deferred messages** are for work that cannot run yet but must not be discarded. An AMQP 1.0 consumer settles the delivery with a `modified` outcome whose `message-annotations` carry `x-opt-deferral-token` (a string of at most 256 UTF-8 bytes) and `x-opt-delivery-time` (a deadline). Later, any consumer on that queue can send a `flow` performative with the `rabbitmq:deferral-tokens` link property listing tokens, and those messages are delivered **ahead of** the available backlog. If nobody claims a message before the deadline, it becomes available to all consumers again. The RabbitMQ AMQP 1.0 Java client 1.7.0 or later exposes `context.defer("order-42", Duration.ofHours(1))` and `consumer.claimDeferred("order-42")`. After connection recovery, repeat outstanding claims.

```mermaid
sequenceDiagram
  participant P as Publisher
  participant Q as Quorum queue
  participant C1 as Consumer A
  participant C2 as Consumer B
  P->>Q: Publish message with delivery time 15 minutes out
  Q->>C1: Deliver
  Note over C1: Prerequisite order is not complete yet
  C1->>Q: Settle with modified, deferral token order-42 and deadline
  Q->>C2: Keep delivering other messages
  C1->>Q: Send flow with deferral-tokens order-42
  Q-->>C1: Deliver the deferred message ahead of backlog
  C1->>Q: Settle as accepted
  Note over Q: If unclaimed at the deadline, release to all consumers
```

Publishing a delayed message and deferring work with the AMQP 1.0 Java client:

```java
// Delayed message: deliver in 15 minutes
Message delayed = publisher.message(body)
    .annotation("x-opt-delivery-time", Instant.now().plus(Duration.ofMinutes(15)).toEpochMilli())
    .build();
publisher.publish(delayed, ctx -> { /* handle confirm */ });

// Deferred message: hold for up to an hour, claim when the prerequisite is done
context.defer("order-42", Duration.ofHours(1));
// after the prerequisite order completes
consumer.claimDeferred("order-42");
```

### 3.4 AZ-aware member placement (RabbitMQ 4.4.0)

Default quorum queue placement is unaware of availability zones. Even with nodes spread across three AZs, all three queue members can land in one AZ, taking the whole queue down if that AZ fails. 4.4 lets nodes declare their zone with a tag and spreads members across zones.

```conf
# rabbitmq.conf — same key on every node, value is that node's zone
node_tags.az = az1
quorum_queue.member_placement_tag = az
```

```bash
# Or apply it to specific queues with a policy (policy > queue argument > config file)
rabbitmqctl set_policy qq-az-aware "^orders\." \
  '{"member-placement-tag":"az","delivery-limit":10,"delayed-retry-type":"failed","delayed-retry-min":5000,"delayed-retry-max":60000}' \
  --apply-to queues
```

- There are three ways to configure it: `quorum_queue.member_placement_tag` in `rabbitmq.conf`, `member-placement-tag` in a (operator) policy, or the `x-member-placement-tag` queue argument. Precedence is policy over queue argument over config file.
- On a seven-node cluster (three in az1, two in az2, two in az3), every three-member queue gets one member in each zone. If no node carries the tag, RabbitMQ logs a warning and falls back to default placement. Untagged nodes form a separate group.
- With AZ-aware placement, the node the declaring client connects to is not necessarily a member. `queue-leader-locator` still chooses the leader. `rabbitmq-queues quorum_status` gains an AZ column.
- 4.4.0 also adds native STOMP (no longer built on AMQP 0-9-1), AMQP 1.0 Connection Uniqueness ("sole connection" exclusive ownership, managed with `rabbitmqctl sole_connection_status`), and the `x-name-prefix` queue argument for server-named queues.

## 4. AWS SQS — Standard and FIFO, visibility timeout, and partial batch failures

### 4.1 Standard vs FIFO vs High Throughput FIFO

| Aspect | Standard | FIFO | High Throughput FIFO |
|---|---|---|---|
| Ordering | Best effort (no guarantee) | Strict order within a MessageGroupId | Strict order within a MessageGroupId |
| Throughput | Nearly unlimited (auto-scales) | 300 TPS per partition per API action; 3,000 messages/s with batching | Regional quota (e.g. 70,000 TPS in us-east-1, 9,000 TPS in Tokyo); up to 10x with batching |
| Deduplication | None (at-least-once) | 5-minute deduplication ID, queue scope by default | Deduplication scope `Message group`, throughput limit `Per message group ID` |
| In-flight limit | — | 120,000 | 120,000 |
| Delayed delivery | `DelaySeconds` up to 15 minutes | `DelaySeconds` up to 15 minutes (affects group order) | Up to 15 minutes |
| Best fit | High-volume parallel work, notifications | Order-sensitive order and inventory events | High volume with preserved ordering |

High Throughput FIFO requires all three options together: `DeduplicationScope=messageGroup` and `FifoThroughputLimit=perMessageGroupId`. The throughput limit then applies **per MessageGroupId** rather than per queue, so how finely you split group IDs determines throughput. With batching, AWS recommends grouping messages with the same `MessageGroupId` into one `SendMessageBatch`, receiving up to ten messages with `MaxNumberOfMessages=10`, and batching `DeleteMessageBatch` and `ChangeMessageVisibilityBatch` from those receipt handles. On standard queues, supplying a `MessageGroupId` enables fair queues.

### 4.2 Visibility timeout — 30-second default, 12-hour ceiling

The SQS visibility timeout is a lease meaning "I am processing this; do not show it to anyone else."

- The default is **30 seconds**; you can change it per queue or per message with `ChangeMessageVisibility`.
- The maximum is **12 hours (43,200 seconds) from the time a message is first received**. Extending with `ChangeMessageVisibility` does not reset this 12-hour limit, and requesting more than the time remaining returns an error. Work that cannot finish within 12 hours must be split into steps or moved to another orchestrator such as Step Functions.
- When the timeout expires the message becomes visible again, and the **previous receipt handle becomes invalid**. Calling `DeleteMessage` or `ChangeMessageVisibility` with it after expiry can fail.
- A timeout changed with `ChangeMessageVisibility` is not persisted. If the message is not deleted, the next receive applies the queue's original timeout.
- On **FIFO** queues, while a message for a `MessageGroupId` is in flight, later messages in the same group stay unavailable until it is deleted or becomes visible again. A message that uses the whole 12 hours blocks its entire group for that long.
- To hand a message back immediately, set `ChangeMessageVisibility` to `0`.

### 4.3 Extending visibility with a heartbeat

When processing time varies, it is usually better to set a moderate timeout and **extend it periodically while working** than to start with a huge one, so a crashed worker's messages come back quickly. AWS recommends matching the visibility timeout to processing time and using a heartbeat mechanism to extend it when work runs long.

```mermaid
sequenceDiagram
  participant W as Worker Lambda
  participant Q as SQS FIFO
  participant H as Heartbeat loop
  W->>Q: ReceiveMessage up to 10 messages
  Q-->>W: Return batch and receipt handles
  Note over Q: Visibility timeout starts, example 30 seconds
  loop Every 20 seconds while processing
    H->>Q: ChangeMessageVisibility to extend
    Q-->>H: Renewed, 12-hour ceiling from first receive
  end
  alt Completed
    W->>Q: DeleteMessageBatch
  else Worker crashed
    Note over Q: Extensions stop, timeout expires
    Q->>W: Redeliver to another consumer, duplicates possible
  end
```

- **The timeout must exceed the maximum processing time.** Processing that takes 40 seconds under a 30-second timeout lets another consumer receive the same message and **process it twice concurrently**.
- You cannot set it beyond 12 hours, and setting it very long delays redelivery when a worker dies. Heartbeat extension reduces both risks.
- For Lambda event source mappings, keep the function timeout shorter than the visibility timeout so the function can finish within its run.

### 4.4 Lambda partial batch responses and preventing the snowball

When Lambda receives up to ten messages from SQS, the default is **whole-batch retry: one failure makes even successful messages visible again**. To avoid reprocessing messages you already processed, turn on `ReportBatchItemFailures` on the event source mapping and return only the IDs of failed messages.

```java
// Event source mapping with FunctionResponseTypes = ["ReportBatchItemFailures"]
public Map<String, Object> handle(SQSEvent event) {
    List<Map<String, String>> failures = new ArrayList<>();
    for (SQSEvent.SQSMessage msg : event.getRecords()) {
        try {
            process(msg);                       // guard duplicates with an idempotency key
        } catch (Exception e) {
            failures.add(Map.of("itemIdentifier", msg.getMessageId()));
            // FIFO: stop after the first failure and report all remaining messages as failed
            if (isFifo) {
                for (SQSEvent.SQSMessage rest : remainingAfter(event, msg)) {
                    failures.add(Map.of("itemIdentifier", rest.getMessageId()));
                }
                break;
            }
        }
    }
    return Map.of("batchItemFailures", failures);
}
```

- The response shape is `{"batchItemFailures":[{"itemIdentifier":"id2"},{"itemIdentifier":"id4"}]}`. Only those messages reappear after their visibility timeout.
- **On FIFO, stop processing at the first failure and include the failed message and every unprocessed message after it in `batchItemFailures`**; processing later messages first breaks ordering.
- When `ReportBatchItemFailures` is on and the function returns a response, **Lambda applies no backoff**. It backs off only on exceptions or timeouts. So separate expected item failures (returned in the response) from unexpected whole-invocation failures (thrown).
- **The snowball anti-pattern**: without a DLQ or retry limit, a failing message keeps coming back and sits at the front of every fresh batch, dragging healthy messages into repeated reprocessing. One failure grows into a snowball that rolls over the whole queue. Always configure a **DLQ with `maxReceiveCount` (a redrive policy)** so failed messages are isolated once they hit the limit. To add delay between attempts, adjust the visibility timeout for the failed item or design backoff explicitly.

## 5. Delivery guarantees, idempotency, ordering, and DLQ patterns

### 5.1 Duplicates, ordering, and poison pills across the three

| Concern | Kafka 4.4 | RabbitMQ 4.4 quorum queue | Amazon SQS |
|---|---|---|---|
| Default delivery | At-least-once; EOS if consume-process-produce is transactional | At-least-once (manual ACK, redelivery possible) | Standard at-least-once; FIFO guarantees order, still at-least-once |
| Where duplicates arise | Crash before offset commit, share group lock expiry, retry topics | Connection loss before ACK, consumer timeout, nack, delayed retry | Visibility timeout expiry, partial batch redelivery, long processing |
| Ordering | Within a partition; Share Groups do not guarantee order | FIFO in a single queue; strict priority with 32 levels since 4.3; redelivery, priority, and delays can break global order | Standard none; FIFO within a MessageGroupId |
| Poison pills | Classic groups have no built-in DLT: retry topics and Spring Kafka `DefaultErrorHandler` + `DeadLetterPublishingRecoverer`. Share Groups: REJECT, delivery limit, and 4.4 KIP-1191 DLQ | DLX plus `delivery-limit` (default 20); `x-delayed-retry` for backoff | Redrive policy `maxReceiveCount` plus DLQ; partial batch responses |
| Replay tools | Dedicated replay consumer at a chosen offset; republish from the DLQ topic | Republish from the DLQ (shovel or Management UI) | Republish from the DLQ to the source queue (console, CLI), message move tasks |

- **Treat duplicates as part of normal operation.** All three default to at-least-once; exactly-once outcomes come from **idempotency** at the business key level. For the `Idempotency-Key` standard, unique constraints, and conditional updates, see [API Idempotency Key Design](/en/posts/idempotency-key-design/).
- **Shrink the scope that needs ordering.** "Total order across everything" is rarely required. When only per-order or per-user order matters, use that ID as the Kafka partition key, SQS MessageGroupId, or RabbitMQ routing key, and keep parallelism outside that scope.
- **A DLQ is a waiting room, not a destination.** Piling messages into a DLQ without alerts, replay tooling, and a root-cause procedure just creates a pile of invisible data.

### 5.2 Shared patterns — outbox, idempotency keys, DLQ isolation

When you introduce a message queue, design these four things as a set.

1. **Transactional outbox** — write the event to an outbox table in the same database transaction as the business change, and let a poller or CDC publish it. This removes dual writes and "committed but never published" gaps ([Transactional Outbox](/en/posts/transactional-outbox-pattern/)).
2. **Idempotency keys** — carry a unique key (event ID or request ID) in the message and make the consumer produce the same result on the second delivery as on the first. Combine unique constraints with `ON CONFLICT DO NOTHING`, Redis `SET NX`, and conditional state-transition updates ([API Idempotency Key Design](/en/posts/idempotency-key-design/)).
3. **Retry budget and DLQ isolation** — retry only transient errors with bounded attempts and backoff; isolate permanent failures and exhausted messages in a DLQ with original metadata (topic or queue, partition or group ID, offset, delivery count, exception class and message, trace ID). External receivers follow the same principles as [Webhook Design in Practice](/en/posts/webhook-design/).
4. **Observability and shutdown** — track consumer lag, retry counts, and DLQ inflow; during deploys, finish in-flight batches and commit offsets before exit ([Graceful Shutdown Design](/en/posts/graceful-shutdown-design/), [OpenTelemetry Distributed Tracing](/en/posts/opentelemetry-distributed-tracing-design/)). Size consumer counts from lag and partition count ([Kubernetes Autoscaling in Practice](/en/posts/k8s-autoscaling-hpa-keda-karpenter-design/)).

```mermaid
flowchart TD
  A["Consumer receives a message"] --> B["Run business logic, check idempotency key"]
  B --> C{"Succeeded?"}
  C -->|"Yes"| D["ACK, commit offset, or DeleteMessage"]
  C -->|"No"| E{"Transient error and under the retry limit?"}
  E -->|"Yes"| F["Redeliver after delay: visibility release, delayed retry, or retry topic"]
  F --> B
  E -->|"No or limit exceeded"| G["Isolate in DLQ with metadata, exception, and trace"]
  G --> H["Alert and record metrics, fix the root cause"]
  H --> I["Replay to a separate queue or topic at a controlled rate"]
  I --> A
```

- Replays should always use a **separate path**. Dropping DLQ messages straight back into the source queue repeats the same failure or mixes them with live traffic. After fixing the cause, feed them through a dedicated replay queue or topic at a limited rate, or in Kafka read the DLQ topic with a separate consumer group and republish.
- Always keep **original location and trace ID** with DLQ messages. Without headers like Kafka DLT's `kafka_dlt-original-topic/-partition/-offset`, you cannot tell where a message came from or what failed.
- Alert on DLQ inflow. Zero is normal; a sudden rise usually points to a downstream outage or a schema change from a deploy.

## 6. Troubleshooting and a selection checklist

### 6.1 Six common production failures

| Symptom | Cause | Diagnosis | Response |
|---|---|---|---|
| Kafka partition hotspot — lag grows on one partition only | Skewed keys (a big customer, one ID), too few partitions | Compare per-partition `RecordsLagMax` and offsets | Add sub-keys or a hash to the key, add partitions, or switch queue-like work to KIP-932 Share Groups |
| Kafka rebalance loop — consumers keep leaving the group | Processing exceeds `max.poll.interval.ms` (default 5 minutes), oversized batches, slow external calls | `LeaveGroup` and `MaxPollIntervalExceeded` in consumer logs | Lower `max.poll.records`, split processing, consider KIP-848 ([Kafka retry and DLQ](/en/posts/kafka-consumer-retry-dlq-design/)) |
| RabbitMQ memory alarm and blocked publishers — backlog growing | No consumers, prefetch too low, missing ACKs, quorum queue memory and disk | `rabbitmq-diagnostics memory_breakdown`, `rabbitmqctl list_queues name messages messages_unacknowledged consumers`, `blocked` state | Tune prefetch, fix missing ACKs, add TTL or max-length policies, consider streams for huge backlogs |
| RabbitMQ redelivery never stops — `delivery-limit` does not trigger | Since 4.3, `basic.nack` requeue and consumer timeout do not count toward `delivery-count` | Check `delivery-limit` in `rabbitmqctl list_queues` or policies and the redelivery pattern | Return failures with `basic.reject` or `delivery_failed=true`; revisit DLX and delayed retry design |
| SQS duplicate processing — two workers handle the same message at once | Visibility timeout shorter than processing time, no heartbeat | `ApproximateReceiveCount` of 2 or more, processing-time logs | Set the timeout above processing time, add `ChangeMessageVisibility` heartbeats, make consumers idempotent |
| SQS snowball or stalled FIFO group — one failing message drags batches forever | No DLQ or `maxReceiveCount`; FIFO does not stop at the first failure | Empty DLQ, the same message ID failing repeatedly, backlog growing behind that group | Configure a DLQ and redrive policy; on FIFO, stop at the first failure in partial batch responses and report remaining items |

### 6.2 Selection checklist

Answer these in order before adopting a queue. Earlier answers often settle the later questions.

1. **Do you need replay?** If you must read data again within a retention window, you need a log (Kafka). SQS and RabbitMQ do not bring back ACKed or deleted messages.
2. **What is the scope that must stay ordered?** Total order means giving up parallelism: one partition, one group, or one queue. Usually per-entity order is enough.
3. **Do you need delays, scheduling, or priorities?** RabbitMQ exchanges, priorities, and the 4.3/4.4 delay features are the most detailed. SQS `DelaySeconds` caps at 15 minutes, and Kafka has no built-in delay.
4. **What are the throughput and key distribution?** Partition count caps Kafka, group ID count caps SQS FIFO, and queue and node count cap RabbitMQ.
5. **What ops capacity and budget do you have?** Kafka and RabbitMQ require running clusters (Erlang, Raft, KRaft, disks, monitoring); SQS is managed by AWS. Pick what your team can actually operate.
6. **Have you designed retries, DLQs, idempotency, and observability?** With any product, missing consumer idempotency, DLQ alerting, replay procedures, or trace propagation will eventually cause incidents.

### 6.3 Pre-launch checklist

- [ ] Checked key, partition, and group ID cardinality and hotspot potential
- [ ] Verified consumer idempotency keys and duplicate scenarios in tests
- [ ] Decided retry counts, backoff, delay, DLQ, and redrive limits
- [ ] Built DLQ alerting and a replay tool or procedure
- [ ] Confirmed consumers finish in-flight batches and commit offsets on shutdown
- [ ] Set visibility timeout, consumer timeout, or lock duration against processing time, with a heartbeat
- [ ] Added per-partition, group, and queue lag plus DLQ inflow to dashboards
- [ ] Checked backward compatibility with older consumers for schema changes

A message queue is ultimately about **making a promise that a failed job can be retried and a job processed twice is harmless**. Kafka's log and Share Groups, RabbitMQ's quorum queues and delay patterns, and SQS's visibility timeout and partial batch responses all express that promise differently. Write down which promise you actually need before you pick a product, and the rest of the choice gets much easier.
