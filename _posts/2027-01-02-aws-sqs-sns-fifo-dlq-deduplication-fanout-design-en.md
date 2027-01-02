---
layout: post
title: "AWS SQS and SNS in Production: Fair Queues, 1 MiB Payloads, FIFO Throughput, DLQ Redrive, and Fan-out"
summary: "Fair queues, 1 MiB payloads, FIFO throughput and dedup, DLQ redrive, SNS fan-out, filters, and Seoul pricing, checked against the official AWS docs."
image: /img/og/aws-sqs-sns-fifo-dlq-deduplication-fanout-design-en.png
image_alt: "AWS SQS and SNS in Production: Fair Queues, 1 MiB Payloads, FIFO Throughput, DLQ Redrive, and Fan-out"
category: Dev
lang: en
ref: aws-sqs-sns-fifo-dlq-deduplication-fanout-design
permalink: /en/posts/aws-sqs-sns-fifo-dlq-deduplication-fanout-design/
---

<dl class="facts">
  <div><dt>Max payload</dt><dd>1<small>MiB</small></dd></div>
  <div><dt>Dedup window</dt><dd>5<small>min</small></dd></div>
  <div><dt>Fair request</dt><dd>$0.10</dd></div>
  <div><dt>Seoul FIFO TPS</dt><dd class="long">2,400<small>TPS</small></dd></div>
</dl>

Most message queue incidents do not start with a lack of throughput. They start when **defaults and assumptions drift apart**. You build a FIFO queue but hit the Seoul high-throughput limit of 2,400 TPS. One tenant floods a shared standard queue and every other tenant's dwell time spikes. You attach a DLQ whose retention is shorter than the source queue, so messages expire before anyone can inspect them. You wire up the S3 client library to dodge the 256 KiB limit, not knowing the default ceiling moved to 1 MiB in 2025.

Amazon SQS and SNS changed quite a bit between 2025 and 2026. SQS gained **fair queues**(2025-07-21) and **1 MiB payloads**(2025-08-04). SNS gained **FIFO high-throughput mode**(2025-01-21), **fair queue support for standard topics**(2025-07-31), **three new filter operators**(2025-07-31), and **1 MiB payloads as an opt-in**(2026-09-18). In the meantime SNS Message Data Protection closed to new customers(2026-04-30), and EventBridge began supporting 1 MiB events(2026-01-29).

This article follows the order of a production design, checked against official documentation from late December 2026 and early January 2027(`docs.aws.amazon.com/sqs/`, `sns/`, the AWS General Reference, the pricing pages, the AWS Price List files for SQS 2026-12-10 and SNS 2026-12-15, and What's New). Dollar amounts compare Seoul(`ap-northeast-2`) and `us-east-1` directly from the price lists, and wherever two documents disagree I give both numbers.

1. What changed in 2025–2026 and how to choose — SQS Standard, FIFO, Fair Queue; SNS Standard, FIFO
2. SQS Fair Queue — noisy neighbor detection, quiet-tenant priority, SNS standard topic support
3. FIFO throughput, deduplication, and partitioning — regional TPS, the 5-minute dedup window, SNS FIFO
4. 1 MiB payloads — different rules for SQS, SNS, and EventBridge, and per-chunk billing
5. Visibility timeout, DLQ, redrive, and Lambda event source mappings
6. SNS fan-out, filter policies, pricing, troubleshooting, and a 12-item checklist

## 1. What changed in 2025–2026 and how to choose

### 1.1 The 2025–2026 timeline

| Date · service | Change and what it means in practice |
|---|---|
| 2025-01-21 SNS | FIFO topic high-throughput mode `FifoThroughputScope=MessageGroup`. Default is 300 MPS per group and 3,000 MPS(or 20 MB/s) per topic |
| 2025-07-17 SNS | Expanded cross-Region delivery: SQS and Lambda between opt-in Regions, and default-Region to opt-in-Region Lambda |
| 2025-07-21 SQS | Fair queues launch. A `MessageGroupId` on a standard queue lets SQS detect noisy neighbors and give quiet tenants priority |
| 2025-07-31 SNS | `MessageGroupId` on standard topics activates fair queues on subscribed SQS standard queues. Same day: wildcard, anything-but wildcard, and anything-but prefix filter operators |
| 2025-08-04 SQS | Maximum message size goes from 256 KiB to 1 MiB for standard and FIFO queues, including the Lambda event source mapping |
| 2026-01-29 EventBridge | Maximum event payload on event buses goes from 256 KB to 1 MB |
| 2026-04-30 SNS | Message Data Protection closes to new customers. Existing policies keep working; the recommended alternative is Lambda plus Amazon Bedrock Guardrails |
| 2026-09-18 SNS | The `MaximumMessageSize` topic attribute opt-in raises the limit to 1 MiB. Above 256 KiB, subscription protocols and subscription count are restricted |

### 1.2 What to choose

| Option | Core behavior and when to use it |
|---|---|
| SQS Standard | No ordering, virtually unlimited throughput. The default for work distribution and buffering |
| SQS Standard + Fair Queue | `MessageGroupId` on a standard queue protects per-tenant dwell time. No ordering guarantee |
| SQS FIFO | Strict ordering per message group and 5-minute deduplication. 300 TPS per API action by default, higher with high-throughput mode |
| SNS Standard topic | Fan out one event to many SQS, Lambda, HTTP, and SMS endpoints. Per-subscription filters and DLQs |
| SNS FIFO topic | Delivers only to SQS queues(FIFO or standard). Ordering and deduplication. No direct email, SMS, or HTTP subscriptions |

Three questions settle most designs: **do you need ordering**(FIFO), **do several tenants share one queue**(fair queue), and **does one event go to several consumers**(SNS fan-out). If the answer to all three is no, a single standard SQS queue is the simplest and cheapest option.

```mermaid
flowchart TB
  A["Message delivery design"] --> B{"Need strict ordering?"}
  B -->|"Yes"| C{"High volume per group?"}
  C -->|"Yes"| D["SQS FIFO + high throughput"]
  C -->|"No"| E["SQS FIFO default mode"]
  B -->|"No"| F{"Fair dwell time per tenant?"}
  F -->|"Yes"| G["SQS Standard + Fair Queue"]
  F -->|"No"| H{"Fan out to subscribers?"}
  H -->|"Yes"| I["SNS topic + filters"]
  H -->|"No"| J["Single SQS Standard queue"]
```

## 2. SQS Fair Queue — spotting noisy neighbors from the in-flight mix

### 2.1 How it works

A fair queue automatically mitigates the problem where one tenant clogs a shared standard queue and raises the **dwell time**(total time from arrival to processing) for every other tenant. Producers attach a tenant identifier as the `MessageGroupId`, and SQS watches the distribution of **in-flight** messages to identify the noisy neighbor and prioritize messages from other tenants.

- **One property turns it on: `MessageGroupId`.** Fairness applies automatically to messages with a `MessageGroupId` in all standard queues, with no consumer code change, no API latency impact, and no throughput limit. Messages without a `MessageGroupId` are each treated as their own distinct tenant, so you should set a tenant ID(customer, client application, request type) on every message you want covered.
- **Detection uses two measures.** ① Concurrency share: the tenant has more than **10% of in-flight messages and at least 30 of its own messages in flight**. ② Processing time share: the tenant's recent share of consumer processing time exceeds **10%**. Either one marks the tenant as noisy; the thresholds are approximate because SQS is a distributed system.
- **It only changes delivery order.** Noisy-tenant messages are not dropped or throttled. When quiet-tenant messages are waiting, consumers receive those first; when none are waiting, noisy messages flow as usual. If several tenants are noisy at once, the one with the fewest in-flight messages goes first.
- **It clears** when the tenant's backlog is fully consumed or when **no messages from that tenant have been in flight for 5 continuous minutes**.
- **There is no per-tenant rate limit.** There is also no cap on the number of tenants, and throughput stays virtually unlimited like any standard queue. Fairness means protecting quiet tenants' latency, not handing out a guaranteed share.
- **Low concurrency weakens detection.** If there are too few in-flight messages for the concurrency threshold to fire, only processing time share can detect a noisy neighbor. Size the consumer fleet accordingly; with a Lambda event source mapping, in-flight count depends on both function concurrency and batch size.

```mermaid
flowchart TB
  P["Producer sets tenant ID"] --> Q["SQS Standard queue"]
  Q --> D{"Detect noisy neighbor"}
  D -->|"Share > 10% and 30+ in flight"| N["Mark as noisy group"]
  D -->|"Processing time > 10%"| N
  D -->|"Neither"| R["Deliver quiet groups first"]
  N --> R
  R --> C["Consumers — no code change"]
```

### 2.2 Fair queues from SNS standard topics

Since 2025-07-31, you can also set a `MessageGroupId` when publishing to an SNS standard topic. The group ID is **forwarded only to subscribed SQS standard queues**, where it activates fair queues; it is not used for, or sent to, any other endpoint type(HTTP, email, Lambda, and so on). Validation matches FIFO topics(up to 128 characters, alphanumerics and specific punctuation). Because an SNS standard topic does not preserve order, the group ID here is a fairness identifier, not an ordering key.

### 2.3 Monitoring and billing

Fair queues emit **quiet-group metrics** alongside the normal queue metrics. Even when the queue-level numbers look bad because of one noisy tenant, the quiet-group metrics show whether well-behaved tenants are affected.

| Metric | Meaning |
|---|---|
| `ApproximateNumberOfNoisyGroups` | Number of message groups classified as noisy |
| `ApproximateNumberOfMessagesVisibleInQuietGroups` | Visible messages excluding noisy groups(the real backlog) |
| `ApproximateNumberOfMessagesNotVisibleInQuietGroups` | In-flight messages excluding noisy groups |
| `ApproximateNumberOfMessagesDelayedInQuietGroups` | Delayed messages excluding noisy groups |
| `ApproximateAgeOfOldestMessageInQuietGroups` | Age of the oldest message excluding noisy groups |

To find which tenant is causing the load, CloudWatch Contributor Insights shows the top-N contributors without paying for high-cardinality custom metrics.

Billing is **double: the standard request rate plus the fair queue request rate**. Send, receive, delete, and change-visibility requests that involve at least one message with a `MessageGroupId` are charged the fair queue rate(`$0.10` per million requests, the same in Seoul and N. Virginia) on top of the standard rate; all other API calls stay at standard rates. In other words, adding a tenant ID raises the core API cost of that queue by 25%(`$0.40 → $0.50` per million).

```bash
aws sqs send-message \
  --queue-url https://sqs.ap-northeast-2.amazonaws.com/123456789012/events-queue \
  --message-body '{"eventId":"evt-1042","tenantId":"tenant-42"}' \
  --message-group-id tenant-42
```

```java
SqsClient sqs = SqsClient.builder().region(Region.AP_NORTHEAST_2).build();

// Standard queue + fair queue: MessageGroupId = tenant ID (no ordering)
sqs.sendMessage(SendMessageRequest.builder()
    .queueUrl(queueUrl)
    .messageBody(body)
    .messageGroupId("tenant-" + tenantId)
    .build());

// FIFO: message group ID + deduplication ID
sqs.sendMessage(SendMessageRequest.builder()
    .queueUrl(fifoQueueUrl)
    .messageBody(body)
    .messageGroupId("order-" + orderId)
    .messageDeduplicationId(eventId)
    .build());
```

## 3. FIFO throughput, deduplication, and partitioning

### 3.1 Default mode and high-throughput mode

In default mode a FIFO queue allows **300 TPS per API action**(SendMessage, ReceiveMessage, DeleteMessage), which becomes 3,000 messages per second when you batch 10. High-throughput mode changes two queue attributes.

- `DeduplicationScope=messageGroup` — deduplication scope moves from the whole queue to each message group.
- `FifoThroughputLimit=perMessageGroupId` — the throughput quota applies per message group ID instead of per queue.

In the console, "Enable high throughput FIFO" sets both together. If you change either one, the queue falls back to normal throughput, and deduplication follows whatever scope you set. SQS stores FIFO data in internal **partitions** chosen by hashing the `MessageGroupId`. Each partition supports 3,000 messages per second with batching(300 TPS unbatched), and SQS automatically adds partitions toward the Regional quota as you approach the limit and may remove them when utilization is low. More distinct group IDs mean more parallelism.

| Region group | Unbatched TPS | Batched messages/s |
|---|---|---|
| N. Virginia · Oregon · Ireland | 70,000 | 700,000 |
| Ohio · Frankfurt | 19,000 (General Reference says 18,000) | 190,000 (General Reference says 180,000) |
| Mumbai · Singapore · Sydney · Tokyo · Spain | 9,000 | 90,000 |
| London · São Paulo | 4,500 | 45,000 |
| All other Regions, including Seoul | 2,400 | 24,000 |

The same table differs between two official pages. The SQS message quotas page in the Developer Guide lists Ohio and Frankfurt at 19,000 TPS and 190,000 MPS and includes Spain in the 9,000 group, while the service quotas table in the AWS General Reference lists 18,000 and 180,000 without Spain. **Seoul(`ap-northeast-2`) sits in "all other Regions" in both documents: 2,400 TPS and 24,000 MPS.** If you plan high-throughput FIFO in Seoul, size the load and message group count against that number first.

With batch APIs, group messages with the same `MessageGroupId` together, and batch deletes using the receipt handles from a single `ReceiveMessage`(`MaxNumberOfMessages=10`) to use partitions well. A FIFO queue supports a maximum of **120,000 in-flight messages**; reaching it does not return an error, but processing can be affected, and you must request an increase through AWS Support.

### 3.2 Deduplication — a 5-minute window

| Item | Detail |
|---|---|
| Deduplication window | 5 minutes. Sending the same `MessageDeduplicationId` again inside the window does not add a second message |
| Explicit ID | `MessageDeduplicationId` is the key you supply. Retrying with the same ID neither duplicates nor breaks order |
| Content-based | `ContentBasedDeduplication=true` hashes the message **body** with SHA-256. Message attributes are not part of the hash |
| High-throughput scope | With `DeduplicationScope=messageGroup`, each group has its own 5-minute window; the default is one window for the whole queue |
| SNS FIFO | A deduplication ID is required on publish and is delivered to subscribed SQS FIFO queues. Content-based hashing also ignores attributes; an explicit ID overrides it |
| With filtering | Adding a message filter to an SNS FIFO topic makes delivery at-most-once |

FIFO "exactly-once" processing comes with conditions. Within a message group, the next message is not visible until the previous one is deleted or its visibility timeout expires, and order is preserved only inside a group. A producer retry with the same deduplication ID inside 5 minutes does not duplicate a message, but a consumer that fails to delete before the visibility timeout can receive it again, so application idempotency still matters. For SNS FIFO, exactly-once also requires the subscribed SQS FIFO queue to exist with permission, the consumer to delete within the visibility timeout, no filtering, and no network disruption.

### 3.3 SNS FIFO throughput and delivery rules

An SNS FIFO topic defaults to `FifoThroughputScope=Topic`: deduplication covers the whole topic, and throughput is **3,000 MPS or 20 MB/s per topic, whichever comes first**. Switching to `MessageGroup` scopes deduplication per group and lifts throughput to the Regional account quota. The change cannot be reverted to `Topic`, so set it when you create the topic.

- **Regional publish limits per account**: N. Virginia 30,000 MPS; Oregon and Ireland 9,000 MPS; Ohio, N. California, Mumbai, **Seoul**, Singapore, Sydney, Tokyo, and Frankfurt get 1,500 MPS for standard topics and 3,000 MPS for FIFO topics; all other Regions get 300 standard and 3,000 FIFO MPS.
- **The per-group ceiling is 300 MPS.** Even in high-throughput mode a single message group cannot exceed 300 MPS, so more group IDs are how you scale.
- **Sudden spikes can be throttled** temporarily while the topic scales, for up to the deduplication window. That is why enabling `MessageGroup` at topic creation is recommended.
- **Scale the subscribed queues too.** When a high-throughput SNS FIFO topic has SQS FIFO subscribers, enabling high-throughput mode on those queues is recommended.
- **Delivery targets**: an SNS FIFO topic can deliver to SQS FIFO queues(order and dedup preserved) and to SQS standard queues(order not guaranteed, duplicates possible). Customer-managed endpoints such as email, SMS, mobile push, and HTTP(S) fail on subscription, and Lambda must be reached through an SQS queue.
- **Cross-Region FIFO** delivery can see lower throughput within a message group because of latency between Regions.

```bash
aws sqs create-queue --queue-name orders.fifo \
  --attributes '{
    "FifoQueue":"true",
    "ContentBasedDeduplication":"false",
    "DeduplicationScope":"messageGroup",
    "FifoThroughputLimit":"perMessageGroupId",
    "VisibilityTimeout":"60",
    "MessageRetentionPeriod":"345600",
    "ReceiveMessageWaitTimeSeconds":"20"
  }'

aws sns create-topic --name order-events.fifo \
  --attributes FifoTopic=true,FifoThroughputScope=MessageGroup
```

## 4. 1 MiB payloads — the rules differ by service

### 4.1 Limits compared

| Service | Maximum size and conditions |
|---|---|
| SQS | Default and maximum **1 MiB**(1,048,576 bytes, attributes included) since 2025-08-04. Larger payloads go through the Extended Client's S3 pointer up to 2 GB(Java and Python, synchronous clients only) |
| SNS | 256 KiB by default. You must raise `MaximumMessageSize` to 1,024–1,048,576 bytes for 1 MiB. Above 256 KiB, only SQS, Firehose, and Lambda subscriptions are allowed and a topic can have at most 100 subscriptions |
| EventBridge | 1 MiB(2026-01-29, excluding some newer Regions) |
| Lambda | 1 MiB for asynchronous invocations(including SQS event source mappings). Synchronous invocations cap at 6 MB, and the whole SQS batch event must also fit within 6 MB |

### 4.2 SQS 1 MiB — the default moved up

For both standard and FIFO queues, the maximum message size is **1 MiB**, and `MaximumMessageSize` can be set between 1,024 and 1,048,576 bytes. The size limit includes not only the body but also message attribute names, types, and values. A batch of 1–10 messages must have a **combined payload of 1 MiB or less**, and Lambda event source mappings receive 1 MiB payloads as-is. One SQS quota table in the AWS General Reference still lists `Message Size 256 KB`, but the Developer Guide's message quotas, the `SendMessage` API, and the pricing page all say 1 MiB, so that entry looks like a stale page.

- **Billing gotcha**: SQS bills **one request per 64 KB chunk** of payload. One 1 MiB message is **16 requests**, and a 200 KB message is 4 requests. A message that used to cost 4 requests at 256 KiB now costs 16 requests at 1 MiB, so price large payloads before sending them as-is.
- **Bigger messages**: the SQS Extended Client Library(Java and Python) stores the body in S3 and sends a reference through SQS for up to 2 GB. The library works with synchronous clients only.
- The 1 MiB ceiling applies automatically to new and existing queues; it is not an opt-in. Only queues where someone explicitly pinned `MaximumMessageSize` to 256 KiB need the value updated.

```bash
aws sqs set-queue-attributes \
  --queue-url https://sqs.ap-northeast-2.amazonaws.com/123456789012/orders-queue \
  --attributes MaximumMessageSize=1048576
```

### 4.3 SNS 1 MiB — opt-in and its price

The SNS default is still **256 KiB**(262,144 bytes). Raise the topic attribute `MaximumMessageSize` to between 1,024 and 1,048,576 bytes to accept 1 MiB. It is available in all Regions since 2026-09-18, and going above 256 KiB requires the topic to meet these conditions. Breaking any of them returns `InvalidParameter`.

| Condition | Above 256 KiB |
|---|---|
| Subscription protocol | Only Amazon SQS, Amazon Data Firehose, and AWS Lambda. HTTP(S), email, SMS, and mobile push are not allowed |
| Subscription count | **100 or fewer** per topic. Existing topics must already have 100 or fewer and no unsupported subscriptions |
| Size validation | The combined body and message attributes are checked against `MaximumMessageSize`. Exceeding it returns `InvalidParameter` |
| `PublishBatch` | The **combined size of all messages in the batch** is checked against the topic's `MaximumMessageSize`, so several 1 MiB messages cannot share a batch |
| SQS subscription | The subscribed queue's own `MaximumMessageSize` does not apply; **the topic's `MaximumMessageSize`** is the effective limit |
| Firehose subscription | Firehose records cap at 1,000 KiB(1,024,000 bytes) including SNS metadata, so set a lower topic limit when Firehose subscribes |
| Lambda subscription | Asynchronous invocation limit is 1 MiB, with no extra configuration |

- **Billing gotcha**: an SNS standard topic bills **one request per 64 KB chunk** of published data, so a 1 MiB publish is 16 requests. A FIFO topic instead counts 1 KB up to the topic's maximum(up to 1 MiB) as **one message**(minimum 1 KB), plus a per-GB payload charge.
- **Bigger messages**: the SNS Extended Client Library(Java) uses an S3 pointer for up to 2 GB and works with both standard and FIFO topics.

```bash
aws sns set-topic-attributes \
  --topic-arn arn:aws:sns:ap-northeast-2:123456789012:order-events \
  --attribute-name MaximumMessageSize \
  --attribute-value 1048576
```

### 4.4 Inline vs claim check — 1 MiB does not mean "put everything in"

| Approach | When to use it and what it costs |
|---|---|
| Inline(≤1 MiB) | Simple, no consumer changes. Billed per 64 KB chunk, and consumer memory and processing time grow |
| S3 pointer(Extended Client, 2 GB) | Over 1 MiB, the same data reused by several consumers, or audit and traceability needs. Separate S3 storage and request charges; synchronous clients only |
| Compression(gzip, etc.) | Fits more inside 1 MiB, but adds CPU overhead and makes payload size less predictable |
| Splitting the data | Small events with hand-managed ordering. The most complex option |

Even with 1 MiB as the default, a claim check(S3 pointer) still wins when **several consumers read the same large payload** or when audit and replay matter. Inlining large payloads raises Lambda memory use and execution time, so rerun load tests after switching.

## 5. Visibility timeout, DLQ, redrive, and Lambda event source mappings

### 5.1 Visibility timeout and long polling

| Item | Default, range, and caveats |
|---|---|
| Visibility timeout | 30 seconds by default, 0 to 12 hours. Extend or shorten with `ChangeMessageVisibility`; 0 makes the message visible immediately |
| Heartbeat | For long-running work, extend periodically. The 12-hour maximum is a hard ceiling |
| Long polling | `WaitTimeSeconds` 1–20 seconds. The queue default is `ReceiveMessageWaitTimeSeconds`; 0 means short polling |
| Message retention | 4 days by default, 60 seconds to 14 days |
| Delayed delivery | `DelaySeconds` 0 to 15 minutes |
| Batch size | Up to 10 messages per request with a combined 1 MiB payload |
| Standard in-flight | About 120,000. At the limit short polling returns `OverLimit`, while long polling returns no error and simply no messages |
| FIFO in-flight | 120,000 per queue(no error, processing may be affected; request an increase via Support). Group parallelism is shown by `ApproximateNumberOfGroupsWithInflightMessages` |

Short polling samples only a subset of servers and answers immediately even when nothing is available; long polling queries all servers and waits up to 20 seconds for a message. Empty responses are still billed as requests, so services with idle consumers should set `ReceiveMessageWaitTimeSeconds=20` as a default. Sending `ChangeMessageVisibility` with 0 to release a message you do not want to process cuts retry delay without waiting out the timeout.

### 5.2 DLQ and redrive policy

| Item | Detail |
|---|---|
| Account, Region, type | The DLQ must be in the same account and Region and of the same type as the source. A FIFO source needs a FIFO DLQ |
| `maxReceiveCount` | 1 to 1,000. A message received that many times without being deleted moves to the DLQ |
| Standard reordering | With `maxReceiveCount > 3`, a message received 3 or more times without deletion moves to the back of the queue. `ApproximateAgeOfOldestMessage` then reflects the next message that has not crossed the threshold |
| Retention trap(standard) | The DLQ keeps the **original enqueue timestamp**, so a shorter DLQ retention lets messages expire earlier than you expect |
| Retention trap(FIFO) | The **enqueue timestamp resets** when a message moves to the DLQ |
| Ordering | Official guidance warns against a DLQ on FIFO queues where order must not break |
| `RedriveAllowPolicy` | Attached to the DLQ: `allowAll`(default), `byQueue`(up to 10 source queue ARNs), or `denyAll` |
| DLQ alarms | Automatic moves do not show up in `NumberOfMessagesSent`. Alarm on `ApproximateNumberOfMessagesVisible` |
| Retention advice | Make the DLQ retention longer than the source queue, ideally 14 days |

### 5.3 DLQ redrive — the move API

| API | Role |
|---|---|
| `StartMessageMoveTask` | Starts an asynchronous move from the DLQ to a destination. Defaults to the source queue; any same-type queue works |
| `ListMessageMoveTasks` | Lists up to the 10 most recent tasks for that DLQ |
| `CancelMessageMoveTask` | Cancels a `RUNNING` task. Messages already moved stay moved |
| Required permissions | On the DLQ: Receive, Delete, GetQueueAttributes, Start(and Cancel); on the destination: SendMessage; with SSE: KMS Decrypt and GenerateDataKey |

A redrive task runs for at most **36 hours**, accounts can have **100 active tasks**, and the console's custom velocity ceiling is **500 messages per second**. Filtering or modifying messages during the move is not supported. Redriven messages are treated as **new messages**: retention resets and they get a new `messageId` and `enqueueTime`. When a FIFO DLQ moves messages back, the deduplication ID is replaced with the original message ID so two independent messages that shared a dedup ID are not collapsed. Redriven messages interleave with new producer traffic in arrival order, so consumers that depend on order should ramp velocity slowly and verify idempotency.

```bash
aws sqs start-message-move-task \
  --source-arn arn:aws:sqs:ap-northeast-2:123456789012:orders-dlq.fifo \
  --destination-arn arn:aws:sqs:ap-northeast-2:123456789012:orders.fifo \
  --max-number-of-messages-per-second 50

aws sqs list-message-move-tasks \
  --source-arn arn:aws:sqs:ap-northeast-2:123456789012:orders-dlq.fifo
```

### 5.4 Lambda event source mapping with SQS

| Setting | Recommendation and limit |
|---|---|
| Visibility timeout | At least **6× the function timeout**. If the batch window is greater than 0, use `6 × timeout + batch window` |
| Function timeout | Must be less than or equal to the queue visibility timeout(validated when you create or update the ESM, not when you change only the function timeout) |
| `maxReceiveCount` | At least 5 is recommended |
| Batch size | Up to 10,000 for standard queues; 10 for FIFO(10,000 in provisioned mode). Above 10 requires a batch window of at least 1 second |
| Batch window | 0 to 300 seconds. For FIFO, only with provisioned mode |
| Partial batch failure | Use `ReportBatchItemFailures` so only failed items retry. Without it the whole batch becomes visible again |
| Provisioned mode | Minimum pollers 2–200(default 2), maximum 2–10,000(default 200). Up to 1 MB/s, 10 concurrent invokes, and 10 polls/s per poller, up to 100,000 concurrent invokes. Extra cost applies |
| Default scaling | Starts at 5 batches, adds up to 300 concurrent invokes per minute, max 1,250. If you set reserved concurrency, use at least 5 |
| Payload | The whole batch event must stay within the 6 MB synchronous invocation limit |

When a Lambda invocation fails, the default is to return the entire batch to the queue and wait for the visibility timeout. Without partial batch responses, successfully processed messages get reprocessed too, so turn on `ReportBatchItemFailures`. When you raise the function timeout, raise the queue visibility timeout first; Lambda does not re-check the 6× rule on function changes, and messages can become visible while still being processed.

### 5.5 SNS subscription DLQs

An SNS DLQ attaches to a **subscription**, not a topic. The subscription and the DLQ must be in the same account and Region, and FIFO topic subscriptions use FIFO queues while standard topic subscriptions use standard queues. For server-side errors toward AWS-managed endpoints(SQS and Lambda), SNS retries up to 100,015 times over 23 days; HTTP, SMTP, SMS, and mobile push endpoints get 50 retries over 6 hours. Client-side errors such as a deleted endpoint or changed permissions are not retried. An encrypted SQS DLQ needs a customer-managed KMS key policy that grants the SNS service principal access, and you alarm on `ApproximateNumberOfMessagesVisible` just like any other DLQ.

## 6. SNS fan-out, filters, pricing, and operations

### 6.1 Filter policies and the new operators

An SNS subscription filter policy is a JSON object evaluated against message **attributes**(`MessageAttributes`, the default) or the message **body**(`MessageBody`, which must be well-formed JSON), depending on `FilterPolicyScope`. Every key in the policy must match(AND), and within a key any listed value matching is enough(OR). Keys not in the policy are ignored.

| Operator | Example |
|---|---|
| Exact match | `"eventType": ["order.created"]` |
| anything-but | `"region": [{"anything-but": ["test", "staging"]}]` |
| prefix · suffix | `"orderId": [{"prefix": "ord-"}], "file": [{"suffix": ".json"}]` |
| anything-but prefix | `"tenant": [{"anything-but": {"prefix": "test-"}}]`(2025-07-31) |
| wildcard | `"eventType": [{"wildcard": "order.*"}]`(2025-07-31) |
| anything-but wildcard | `"path": [{"anything-but": {"wildcard": "*.tmp"}}]`(2025-07-31) |
| numeric | `"amount": [{"numeric": [">=", 100, "<", 500]}]` |
| IP · equals-ignore-case · exists | CIDR addresses, `{"equals-ignore-case": "..."}`, `{"exists": false}` |

```json
{
  "eventType": [{"wildcard": "order.*"}],
  "amount": [{"numeric": [">=", 100]}],
  "tenant": [{"anything-but": {"prefix": "test-"}}]
}
```

A topic can have 200 filter policies and an account 10,000, and adding or changing a policy takes up to **15 minutes** to fully take effect. Attribute-based filtering is free. Payload-based filtering is billed per GB of outbound payload scanned for each subscription with a filter, counts **both matched and filtered-out messages**, and has a 1 KB minimum per message.

| Setting | Behavior and caveats |
|---|---|
| `FilterPolicyScope=MessageAttributes` | Default. Evaluates message attributes only, free |
| `FilterPolicyScope=MessageBody` | Evaluates the JSON body. Per-GB scan charge, minimum 1 KB per message |
| `RawMessageDelivery=true` | SQS and Firehose get the body without the SNS envelope. HTTP gets an `x-amz-sns-rawdelivery: true` header and no attributes |
| Raw + SQS attributes | An SQS subscription with raw delivery accepts up to 100 message attributes. More are discarded and treated as a client-side error |
| Raw + FIFO | Sequence numbers and other SNS metadata are removed |
| SNS FIFO + filter | Filtering makes delivery at-most-once and breaks the exactly-once conditions |

### 6.2 Fan-out architecture and cross-Region delivery

The most common fan-out is one SNS topic with several SQS queue subscriptions, each with its own filter policy, raw delivery setting, and DLQ. Producers only know the topic, and each consumer's buffer, retries, and backlog are isolated in its own queue. With a FIFO topic, subscribe FIFO queues to keep ordering and deduplication.

```mermaid
sequenceDiagram
  participant P as Producer
  participant T as SNS Topic
  participant Q1 as Billing Queue
  participant Q2 as Search Queue
  participant D as Billing DLQ
  P->>T: Publish eventType, amount, tenant
  T->>T: Evaluate each subscription filter
  T->>Q1: Match - deliver with raw body
  Note over Q2: No match - no delivery
  Q1->>Q1: Consumer retries until maxReceiveCount
  Q1->>D: Move after maxReceiveCount
  D-->>Q1: StartMessageMoveTask redrive
```

SNS cross-Region delivery supports only SQS queues and Lambda functions. Between default-enabled Regions the principal is `sns.amazonaws.com`; when an **opt-in Region** is involved, the subscribed resource policy must use `sns.<region>.amazonaws.com`. Opt-in Regions are those launched after 2019-03-20(Hong Kong, Jakarta, Bahrain, Milan, Cape Town, and others), and Seoul is a default-enabled Region. The 2025-07-17 expansion added opt-in-to-opt-in SQS and Lambda delivery and default-to-opt-in Lambda delivery. Cross-account subscriptions work but require confirmation and a queue policy.

```hcl
resource "aws_sqs_queue" "orders_dlq" {
  name                      = "orders-dlq.fifo"
  fifo_queue                = true
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "orders" {
  name                        = "orders.fifo"
  fifo_queue                  = true
  content_based_deduplication = false
  deduplication_scope         = "messageGroup"
  fifo_throughput_limit       = "perMessageGroupId"
  visibility_timeout_seconds  = 60
  receive_wait_time_seconds   = 20
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.orders_dlq.arn
    maxReceiveCount     = 5
  })
}

resource "aws_sqs_queue_redrive_allow_policy" "orders_dlq" {
  queue_url = aws_sqs_queue.orders_dlq.url
  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [aws_sqs_queue.orders.arn]
  })
}
```

### 6.3 Pricing — Seoul versus N. Virginia

From the SQS Price List(2026-12-10). Tier 1 covers up to 100 billion requests per month, and the free tier deducts 1 million requests per month across all Regions.

| Item | Seoul · us-east-1 |
|---|---|
| Standard requests Tier 1 | `$0.40` per million(same in both) |
| Standard requests Tier 2 · Tier 3 | Seoul `$0.35` · `$0.32`, N. Virginia `$0.30` · `$0.24` |
| FIFO requests Tier 1 | `$0.50` per million(same in both) |
| FIFO requests Tier 2 · Tier 3 | Seoul `$0.47` · `$0.43`, N. Virginia `$0.40` · `$0.35` |
| Fair queue requests | `$0.10` per million(same in both), added to the standard rate |
| Payload chunks | One request per 64 KB. 1 MiB = 16 requests |
| Billing boundary | Only FIFO send, receive, delete, and change-visibility are at FIFO rates; all other API calls are at standard rates |

From the SNS Price List(2026-12-15). Standard and FIFO have different structures, and several FIFO lines in Seoul cost about 20% more than in N. Virginia.

| Item | Seoul · us-east-1 |
|---|---|
| Standard publish requests | `$0.50` per million(1 million free per month, same in both) |
| Standard payload-based filtering | Seoul `$0.11`/GB, N. Virginia `$0.09`/GB. Matched and filtered-out both count, 1 KB minimum per message. Attribute filtering is free |
| FIFO publish requests | Seoul `$0.36` per million, N. Virginia `$0.30` per million |
| FIFO ingress payload | Seoul `$0.0204`/GB, N. Virginia `$0.017`/GB |
| FIFO subscriber messages | Seoul `$0.012` per million, N. Virginia `$0.010` per million(published × subscriptions) |
| FIFO egress | Seoul `$0.0012`/GB, N. Virginia `$0.001`/GB |
| FIFO filter scanning | Seoul `$0.11`/GB, N. Virginia `$0.09`/GB |
| FIFO archive | Storage Seoul `$0.025`/GB-month, N. Virginia `$0.023`; processing Seoul `$0.13`/GB, N. Virginia `$0.10` |
| Delivery · chunks | No per-notification charge to SQS or Lambda; data leaving SNS uses Internet Data Transfer rates. Standard publish is one request per 64 KB(1 MiB = 16 requests); FIFO counts 1 KB to 1 MiB as one message(min 1 KB) |

A few quick calculations.

- **Standard queue, 20 million messages/month, 20 KB**: one request per message, so 20M − 1M free = 19M × `$0.40`/million = **`$7.60`**. Add fair queues to the same traffic: 20M × `$0.10`/million = `$2.00`, for **`$9.60`**.
- **Same 20 million on FIFO**: (20M − 1M) × `$0.50`/million = **`$9.50`**. More than standard, and that is the price of ordering and deduplication.
- **1 million 1 MiB messages(standard)**: 16 requests each → 16M − 1M = 15M × `$0.40`/million = **`$6.00`**. More data than the 20 KB example but fewer requests, so it can land cheaper.
- **SNS FIFO, 1 million publishes at 10 KB to 3 FIFO subscriber queues**: publish `$0.36` + ingress about 10 GB × `$0.0204` = `$0.204` + subscriber messages 3M × `$0.012`/million = `$0.036` + egress about 30 GB × `$0.0012` = `$0.036` → **about `$0.64`/month**.

### 6.4 Security and retired features

- **SQS encryption**: SSE-SQS(SQS-managed keys) or SSE-KMS. All requests to an SSE queue must use HTTPS and SigV4, and anonymous requests are rejected. The SSE-KMS data key reuse period defaults to 300 seconds(60–86,400), and KMS call charges are separate.
- **Encryption across the DLQ**: moving from an encrypted source to an unencrypted DLQ leaves the message encrypted, and the reverse leaves it unencrypted. Enable SSE on the DLQ too.
- **SNS FIFO encryption**: SNS FIFO topics also support SSE with KMS keys.
- **Message Data Protection**: closed to new customers since 2026-04-30. Existing policies continue to work with security updates only and no feature enhancements. The official alternative is an inbound SNS topic → Lambda(Amazon Bedrock Guardrails with LOG, BLOCK, or REDACT) → outbound SNS topic pipeline.
- **FIFO API requests**: SNS management calls such as `CreateTopic` and `SetTopicAttributes` use standard rates; only `Publish` and `PublishBatch` to a FIFO topic use FIFO rates.

### 6.5 Troubleshooting by symptom

| Symptom | Cause and fix |
|---|---|
| Only one tenant is slow | No `MessageGroupId` on the standard queue, so fair queues are off. Set a tenant ID on every message and check the `QuietGroups` metrics |
| Fairness does not seem to work | Too few in-flight messages to trigger concurrency share. Raise consumer concurrency and batch size, and check processing time share |
| FIFO stalls at 300 TPS | Default mode. Set `DeduplicationScope=messageGroup` and `FifoThroughputLimit=perMessageGroupId`; in Seoul check the 2,400 TPS and 24,000 MPS limits and the number of groups |
| One group lags behind | Traffic is concentrated in one group and one partition. Split groups finer, such as per order ID, to spread partitions |
| The same message is processed repeatedly | Visibility timeout shorter than processing time, or no partial batch failure handling. Use a heartbeat and `ChangeMessageVisibility`; on Lambda use 6×timeout and `ReportBatchItemFailures` |
| Duplicate messages pile up | Content-based hashing looks at the body only(attributes excluded). Send a stable `MessageDeduplicationId` and check the 5-minute window |
| SNS rejects the 1 MiB setting | More than 100 subscriptions, or HTTP or email subscriptions remain. Keep only SQS, Firehose, and Lambda and at most 100 |
| Only SNS `PublishBatch` fails | The combined size of all messages in the batch exceeds `MaximumMessageSize`. Publish in smaller batches |
| SQS request cost jumps 16× after 1 MiB | One request per 64 KB chunk. Consider an S3 pointer or compression for large payloads read often |
| The DLQ is empty and messages vanished | Standard queues keep the original enqueue time, so a shorter DLQ retention expires them early. Set DLQ retention to 14 days |
| Order is scrambled after redrive | Redrive resets retention and messageId and interleaves with new traffic. Ramp the velocity and verify consumer idempotency |
| Long polling returns `OverLimit` | Standard queue near about 120,000 in-flight. Check for slow or missing deletes and split queues |
| Messages received 3 times move to the back | Standard queue reordering with `maxReceiveCount > 3`. Tune the visibility timeout and DLQ threshold |
| Old filter rules stick for 15 minutes | Filter policy propagation takes up to 15 minutes. Attribute filters are free; body filters are billed per GB |
| Subscribing email or Lambda to an SNS FIFO topic fails | FIFO topics accept SQS subscriptions only. Route Lambda through an SQS queue |
| FIFO ordering breaks after adding a DLQ | Official docs warn about DLQs on order-sensitive FIFO queues. Design DLQ replay order and group IDs separately |

### 6.6 A 12-item production checklist

1. Choose FIFO only if ordering or deduplication is required; otherwise decide whether a shared standard queue needs fair queues(tenant sharing, dwell time). If none apply, one standard queue is the answer.
2. Did you put a tenant `MessageGroupId` on every message in the standard queue? Budget for the added `$0.10` per million fair queue requests and remember there is no ordering guarantee.
3. Watch the fair queue's `ApproximateNumberOfNoisyGroups` and `...InQuietGroups` metrics for quiet tenants' backlog and age.
4. For FIFO high throughput, are both attributes set? In Seoul the limits are 2,400 TPS and 24,000 MPS, and the number of message groups decides parallelism.
5. Do you know deduplication is a 5-minute window and content-based hashing ignores attributes? Use a stable `MessageDeduplicationId` across retries.
6. For SNS FIFO, did you set `FifoThroughputScope=MessageGroup` at creation(it cannot be reverted)? Did you also enable high throughput on subscribed SQS FIFO queues?
7. SQS 1 MiB is the default, while SNS 1 MiB is an opt-in `MaximumMessageSize` with SQS/Firehose/Lambda and 100-subscription limits above 256 KiB. Did you keep the topic limit below 1,000 KiB when Firehose subscribes?
8. Did you price 64 KB chunk billing(1 MiB = 16 requests), the 1 MiB batch total, and the SNS `PublishBatch` combined-size check?
9. Is the visibility timeout matched to real processing time, extended by a heartbeat, and within the 12-hour maximum?
10. Is long polling at 20 seconds on by default? Do you understand the standard `OverLimit` and empty-response behavior around 120,000 in-flight messages, and FIFO group-level parallelism?
11. Is the DLQ the same type and Region as the source with a longer retention? Do you know standard keeps the original timestamp, FIFO resets it, and redrive allows 36 hours, 100 tasks, 500 msg/s, no filtering, and new-message treatment?
12. For Lambda event source mappings, are the 6×timeout(plus batch window) visibility, `ReportBatchItemFailures`, `maxReceiveCount ≥ 5`, and provisioned mode cost all set? Are SNS subscription DLQs and the 15-minute filter propagation in your runbooks?

### 6.7 Wrapping up

SQS and SNS design comes down to **three questions and the defaults**. If order matters, FIFO — with a Seoul high-throughput ceiling of 2,400 TPS and 5-minute per-group deduplication. If you must protect latency in a shared multi-tenant queue, put `MessageGroupId` on a standard queue — fair queues, plus `$0.10` per million requests. If one event goes to several consumers, use an SNS topic with subscription filters — body filters billed per GB. On top of that, 1 MiB payloads are now the SQS default but an SNS opt-in with a 100-subscription limit, and a DLQ will quietly lose or reorder messages unless you know its retention, timestamps, and redrive rules.

To go further: compare brokers in [Message queues in practice](/en/posts/message-queue-kafka-rabbitmq-sqs-design/), dig into consumer retries and DLQs in [Kafka consumer retry and DLQ](/en/posts/kafka-consumer-retry-dlq-design/), remove dual writes with [Transactional Outbox](/en/posts/transactional-outbox-pattern/), design retry-safe keys with [API idempotency keys](/en/posts/idempotency-key-design/), compare event buses and orchestration in [EventBridge and Step Functions](/en/posts/aws-eventbridge-step-functions-orchestration-design/), tune Lambda concurrency and timeouts in [Lambda cold start and concurrency](/en/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/), alarm on DLQs and metrics in [CloudWatch Logs, metrics, and alarms](/en/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/), and check the load balancer and health checks behind them in [ALB and NLB in production](/en/posts/aws-alb-nlb-elb-routing-tls-mtls-design/).
