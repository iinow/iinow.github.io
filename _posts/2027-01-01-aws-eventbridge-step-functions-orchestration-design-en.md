---
layout: post
title: "AWS EventBridge & Step Functions in Production: 2026 Custom Event Bus, Pipes, Scheduler, JSONata & TestState"
summary: "A 2026 guide to the new EventBridge Custom Event Bus vs Classic, Pipes, Scheduler, Step Functions Standard vs Express, Distributed Map, JSONata and TestState."
image: /img/og/aws-eventbridge-step-functions-orchestration-design-en.png
image_alt: "AWS EventBridge & Step Functions in Production: 2026 Custom Event Bus, Pipes, Scheduler, JSONata & TestState"
category: Dev
lang: en
ref: aws-eventbridge-step-functions-orchestration-design
permalink: /en/posts/aws-eventbridge-step-functions-orchestration-design/
---

<dl class="facts">
  <div><dt>Bus retention</dt><dd>365<small>days</small></dd></div>
  <div><dt>Classic retries</dt><dd>185</dd></div>
  <div><dt>Per 1k transitions</dt><dd>$0.025</dd></div>
  <div><dt>Pipes per 1M</dt><dd>$0.40</dd></div>
</dl>

On September 24, 2026, Amazon EventBridge changed in a way it had not for years. An **enhanced Custom event bus** (the new Custom Event Bus below) joined the existing custom bus, and the existing one was renamed `Custom event bus - classic`. The new bus can be shared across accounts through AWS RAM, retains events for 1 to 365 days, delivers in order within an `EventGroupId`, and deduplicates at publish time. The CLI split into `aws events` and `aws eventsv2`, which is one of the first things teams trip over during migration.

Step Functions also accumulated features that change day-to-day design. JSONata and workflow variables (November 2024) simplified passing data between states, and the enhanced **TestState API** (November 20, 2025) lets you unit-test states and error handling without deploying. Pipes and Scheduler kept widening the "no glue code, no cron Lambda" path, adding 619 SDK API actions in May 2026.

This guide cross-checks the official documentation as of late December 2026 and early January 2027 (EventBridge User Guide, pricing page, What's New; Step Functions Developer Guide and pricing page; Scheduler User Guide) and walks through six decisions in the order you meet them. Dollar amounts are US East (N. Virginia, `us-east-1`) unless stated otherwise. Seoul is not a launch Region for the new bus, so CLI examples use Tokyo (`ap-northeast-1`).

1. The four bus types and the September 2026 Custom Event Bus — pricing, quotas, launch Regions
2. New bus patterns — PutRawEvents, filters, FIFO, deduplication, JSONata transforms, DLQ
3. Classic bus limits, Archive & Replay, direct cross-account targets
4. Pipes and Scheduler — when to use them and where the bill comes from
5. Step Functions — Standard vs Express, Distributed Map, Saga, JSONata, variables, TestState
6. Anti-patterns, diagnostic commands, a 12-row troubleshooting table, and a 12-item checklist

## 1. The Four Bus Types and the September 2026 Custom Event Bus

### 1.1 How to tell the four buses apart

EventBridge now has four kinds of event buses. "Custom event bus" and "Custom event bus - classic" are the most common source of confusion, so start with the console name, the CLI, and the routing unit.

| Bus | Routing unit | Purpose and traits |
|---|---|---|
| New Custom Event Bus | Subscriber: one per target | Organization-wide event backbone. AWS RAM sharing, 1–365 day retention, FIFO, deduplication. CLI `aws eventsv2`, console name `Custom Event Bus` |
| Custom Event Bus - Classic | Rule: up to 5 targets | The custom bus since 2019. Archive and replay, direct cross-account targets. CLI `aws events` |
| Default bus | Rule | Exists in every account. Receives AWS service change (management) events. Ingestion is free |
| Partner bus | Rule | Receives SaaS partner events |

The new bus was announced on September 24, 2026, and the existing API (`aws events`) stays as it is. Both can run side by side in one account and Region. The new bus keeps the `events:` IAM namespace and the `events.amazonaws.com` service principal, but its resource ARN takes the form `event-busv2/...`, and both bus and subscriber ARNs end in an identifier EventBridge generates. **Store the full ARN, not the name.**

### 1.2 What the new bus changes compared with Classic

| Capability | New Custom Event Bus | Custom Event Bus - Classic |
|---|---|---|
| Cross-account | Share the bus with AWS RAM. Each consumer account creates its own subscribers | Allow through the bus policy, or forward to a bus in the other account |
| Retention | Built into the bus, 1–365 days (1 day if omitted) | None. Add an Archive to keep events |
| Ordering | FIFO within an event group (`EventGroupId`), per subscriber | Not available |
| Replay | A subscriber's starting position over retained events | Replay from an archive |
| Publish API | `PutEvents` (JSON), `PutRawEvents` (JSON, Avro, Protobuf, raw bytes) | `PutEvents` (JSON) only |
| Deduplication | At publish time, content-based or `DeduplicationId`, 5-minute window | Not available |
| Routing unit | One filter, transform, and target per subscriber | One rule with up to five targets |
| Filter | Scopes `DATA`, `METADATA`, `SYSTEM_METADATA`; no wildcards | Event patterns (limited wildcard support) |
| Pricing | Data volume in GB | Event count in 64 KB chunks |

The new bus also has an **event source** resource. It pulls events onto the bus from an AWS service, a SaaS partner, or an external system that posts events over HTTPS (a webhook event source). Signature verification and retry design for inbound webhooks are covered in [Webhook design in practice](/en/posts/webhook-design/).

```mermaid
flowchart TD
  Q1{"Receiving AWS service events?"} -->|"Yes"| DEF["Default bus + rules"]
  Q1 -->|"No, SaaS partner"| PART["Partner bus + rules"]
  Q1 -->|"No, my application"| Q2{"Share, order, retention?"}
  Q2 -->|"Yes, supported Region"| NEW["New Custom Event Bus<br/>aws eventsv2"]
  Q2 -->|"No, or Seoul Region"| CLS["Custom Event Bus - Classic<br/>aws events"]
  NEW --> SUB["Subscriber → 1 target"]
  CLS --> RULE["Rule → up to 5 targets"]
```

### 1.3 Launch Regions — Seoul is not one of them yet

At launch the new bus is available in **14 Regions**: US (N. Virginia, Ohio, Oregon), Europe (Ireland, Frankfurt, Stockholm, Spain), and Asia Pacific (Tokyo, Singapore, Sydney, Malaysia, Thailand, Mumbai, Hong Kong). **Seoul (`ap-northeast-2`) is not included.** As of January 2027, a new event backbone in Seoul has to use the Classic bus or a new bus in another Region. Check the EventBridge feature availability page for the current list.

### 1.4 New bus pricing — data volume, not event count

The new bus bills on **data transferred**, not event count. Each event is rounded **up** to the nearest 1 KB, so a 300-byte event bills as 1 KB.

| Item | Price (us-east-1) | Note |
|---|---|---|
| New bus ingress | `$0.18`/GB for first 5 TB/month | `$0.12` for 5–25 TB, `$0.08` for 25–125 TB, `$0.05` above 125 TB |
| New bus egress | `$0.05`/GB | Per subscriber. Failed retries are billed again |
| New bus storage | First 24 hours included, then `$0.08`/GB-month | Up to 365 days. The bus owner pays for longer retention |
| Event evaluation | `$0.15`/million events | Content-based deduplication, JSONata transforms. Metered in 64 KB chunks. Only when configured |
| Classic custom and partner events | `$1.00`/million | One event per 64 KB chunk |
| Classic management events | Free ingestion | `$1.00`/million when delivered to a service in another account |
| Classic cross-account delivery | `$1.00`/million | Delivery to a service in the same account is free |
| Archive processing and storage | `$0.10`/GB · `$0.023`/GB-month | Replays bill as custom events (`$1.00`/million) |
| Pipes | `$0.40`/million requests | One request per 64 KB chunk. Only requests past the filter |
| Scheduler | 14 million invocations/month free, then `$1.00`/million | Free tier is global across Regions (except GovCloud) |
| API destinations | `$0.20`/million | Same for public and private (PrivateLink) |

The official examples make this concrete. Publishing 1 million events of 2 KB to two subscribers produces 2 GB ingress and 4 GB egress, so `(2 GB × $0.18) + (4 GB × $0.05) = $0.56`. The larger example — 1,000 events per second (2.592 billion a month, 2 KB each), two subscribers (one with a JSONata transform), 7-day retention, 1% failure with the default five retries — comes to ingress `$922`, egress `$518`, retry egress `$26`, event evaluation `$778`, and storage `$83`, about **`$2,327` a month**. Event evaluation (content-based dedupe at `$0.15`/M plus JSONata at `$0.15`/M) is what inflates this bill. **Use `DeduplicationId` instead of content-based dedupe, and attach transforms only where needed.**

### 1.5 New bus quotas and fixed limits

| Item | Default or limit |
|---|---|
| Buses owned per account and Region | 5 (adjustable). Shared buses do not count |
| Event sources per account and Region | 200 (adjustable) |
| Subscribers per bus | 10,000 (adjustable). Counts every account the bus is shared with |
| Events per second per bus | 500,000 (fixed). Across all sources and accounts |
| Ingestion per event group per second | 1,500 (fixed). Event count plus total KB in a one-second window |
| Resource policy size | 20,480 bytes (adjustable) |
| Retention | 1–365 days (1 day if omitted) |
| Subscriber retries | 0–185 attempts (default 5), max event age 60–86,400 s (default 300) |
| Batching | 1–500 items, window 0–300 s (default 0) |
| Target invocation timeout | 1–30 s (default 30). Lambda, Step Functions, API Gateway |
| Publish request | 1–100 entries, 1 MB total per request (over the limit rejects the whole request) |
| Deduplication window | 300 seconds (fixed) |
| JSONata expression length | 8,192 chars for a transformer, 262,144 for a universal target `Input` |
| Filters | Up to 3 (one per scope), 4,096 bytes total, 1,000 `$or` combinations |
| Operational limits | 24 filter changes per subscriber in 24 hours, one subscriber create or delete in progress per bus, 5 replaying subscribers per bus |

The last row bites in practice. `CreateSubscriber` and `DeleteSubscriber` run one at a time across the whole bus, so a second call gets `ConcurrentModificationException`. When infrastructure code creates several subscribers at once, create them sequentially with retry. At most five subscribers per bus can replay from a past position at the same time, and the sixth fails with `LimitExceededException`.

Do not misread the 1,500/s group formula. It counts **event count plus event size in KB**, so with 2 KB events a single group takes about 500 events per second. A fine-grained `EventGroupId` such as a customer ID is fine, but funneling everything into one "global" group for total order hits the ceiling quickly.

### 1.6 Creating the bus and attaching a subscriber

A new bus starts in `CREATING`. Publish and create subscribers once `DescribeEventBus` reports `ACTIVE`. You can set the retention period and a KMS key at creation.

```bash
BUS_ARN=$(aws eventsv2 create-event-bus \
  --name orders-bus \
  --storage-configuration RetentionPeriodInDays=7 \
  --region ap-northeast-1 \
  --query EventBusArn --output text)

aws eventsv2 wait event-bus-active \
  --event-bus-arn "$BUS_ARN" --region ap-northeast-1
```

A subscriber bundles filters, an optional transform, and one target. The subscriber below delivers orders of 500 or more to an SQS FIFO queue, sets 24-hour and 185-attempt retries, and sends exhausted events to a DLQ. The queue's message group and deduplication IDs are filled from the event's system metadata through JSONata expressions.

{% raw %}
```bash
aws eventsv2 create-subscriber \
  --name orders-to-fifo \
  --event-bus-arn "$BUS_ARN" \
  --type FIFO \
  --filter-configuration '{
    "Filters": [
      { "Scope": "DATA", "Pattern": "{\"detail\":{\"total\":[{\"numeric\":[\">=\",500]}]}}" }
    ]
  }' \
  --invoke-configuration '{
    "TargetArn": "arn:aws:sqs:ap-northeast-1:111122223333:orders.fifo",
    "RoleArn": "arn:aws:iam::111122223333:role/EventBusDeliveryRole",
    "SqsParameters": {
      "MessageGroupId": "{% $events.SystemMetadata.EventGroupId %}",
      "MessageDeduplicationId": "{% $events.SystemMetadata.DeduplicationId %}"
    }
  }' \
  --retry-policy '{"MaxRetryAttempts":185,"MaxEventAgeInSeconds":86400}' \
  --on-failure-configuration '{"Arn":"arn:aws:sqs:ap-northeast-1:111122223333:orders-dlq"}'
```
{% endraw %}

> The code block above is wrapped in a raw block so Jekyll's Liquid engine does not evaluate the JSONata delimiters first. The page shows the original expressions.

## 2. New Bus Patterns — Publishing, Filters, Ordering, Deduplication, Transforms

### 2.1 PutEvents vs PutRawEvents — the payload shape decides your filters and transforms

The new bus has two publish APIs. Which one you choose **permanently determines how you write subscriber filters and transformers**, so decide before writing your first subscriber.

| Item | PutEvents | PutRawEvents |
|---|---|---|
| Payload field | `Detail` (JSON string) | `Data` (bytes in any format) |
| Required per entry | `Source`, `DetailType` | `Data`, `SystemMetadata.ContentType` |
| Content type | EventBridge sets `application/eventbridge+json` | You choose `application/json`, `avro`, `protobuf`, or `octet-stream` |
| Custom metadata | None | `Metadata` map (up to 100 keys) |
| Ordering and dedupe inputs | `SystemMetadata.EventGroupId`, `DeduplicationId` | The same |
| When to use | JSON, and you want the classic envelope | Byte-exact payloads, CloudEvents, or binary formats |

`PutEvents` is a convenience over `PutRawEvents`. EventBridge builds a JSON envelope from `Source`, `DetailType`, and `Detail`, stores it with `application/eventbridge+json`, and subscribers see your fields under `Data.detail`. When you send a structured-mode CloudEvent with `PutRawEvents`, the whole envelope becomes `Data`, and filters read top-level attributes such as `type` and `source` plus fields inside `data`.

{% raw %}
```bash
ENCODED=$(base64 < cloudevent.json | tr -d '\n')

aws eventsv2 put-raw-events \
  --event-bus-arn "$BUS_ARN" \
  --entries "[{
    \"Data\": \"$ENCODED\",
    \"Metadata\": {\"tenant\": \"acme\"},
    \"SystemMetadata\": {
      \"ContentType\": \"application/json\",
      \"EventGroupId\": \"order-42\",
      \"DeduplicationId\": \"evt-001\"
    }
  }]" \
  --region ap-northeast-1
```
{% endraw %}

The CloudEvent body looks like `{"specversion":"1.0","id":"evt-001","source":"/shop/orders","type":"com.shop.order.placed","time":"2027-01-01T04:00:00Z","data":{"orderId":"order-42","total":820}}`. A CloudEvents batch array sent as a single entry is routed, filtered, and billed as one event, so send separate entries for separate events.

Both APIs accept 1 to 100 entries per request and return **one result per entry** (`SuccessCode` or `ErrorCode`) in request order. If you only look at HTTP 200, you miss partial failures. `SuccessCode` is `PUBLISHED` or `DEDUPLICATED`; the latter means the entry was suppressed as a duplicate, not that it failed. There is one exception to per-entry acceptance: if the total request size exceeds 1 MB, EventBridge rejects the **whole request** with `InvalidInputException` and publishes none of its entries. The size is counted after decoding (including `Data` and customer `Metadata` keys and values), so a compressed batch under the limit on the wire can still exceed it.

### 2.2 Filters — three scopes, ANDed together, no wildcards

A subscriber's `FilterConfiguration` holds a list of filters. Each filter has a `Pattern` (an EventBridge event pattern as a JSON string) and one `Scope`. At most one filter per scope, and all filters are **ANDed**. Omit `FilterConfiguration` entirely and the subscriber receives every event on the bus.

| Scope | What it examines | Constraints |
|---|---|---|
| `DATA` | Event data. With `PutEvents`, the envelope under `detail`; with `PutRawEvents`, the payload you sent | Every pattern operator except wildcards |
| `METADATA` | Key-value pairs the publisher set in `Metadata` with `PutRawEvents` | Exact matches only. Arrays of exact values; no `prefix`, `numeric`, `exists`, or `$or` |
| `SYSTEM_METADATA` | Fields EventBridge sets | Every operator except wildcards |

System metadata filters can read `ContentType`, `DeduplicationId`, `EventGroupId`, `aws:EventId`, `aws:IngestionTime`, and `aws:DeliveryType`. `aws:DeliveryType` is `LIVE` for real-time delivery and `REPLAY` when read from retained history, which is handy for idempotency branching during a replay.

One difference from Classic: **subscriber filters on the new bus do not support wildcard matching.** Teams that used classic rules like `{"source":[{"prefix":"com.shop."}]}` need explicit lists of `source` and `detail-type` values, or the `DATA` filter's `prefix` string operator (which is not a wildcard). A `METADATA` filter never matches a `PutEvents` event, because those events carry no publisher metadata.

### 2.3 FIFO ordering and deduplication — publish time vs delivery time

Ordering is a **property of the subscriber**; deduplication happens **when you publish**. They are configured in different places and guarantee different things.

A subscriber's `Type` is `UNORDERED` (the default, parallel delivery for maximum throughput) or `FIFO`. A FIFO subscriber delivers events in the order they were published within the event group you set with `SystemMetadata.EventGroupId`. An event group **belongs to the account that published it**, so two accounts publishing to a shared bus with the same `EventGroupId` create two separate groups: their events are not ordered relative to each other, and they do not share the group's throughput.

The FIFO trap shows up on failure. Per the official documentation, **within a FIFO subscriber a failed delivery holds up every event group, not only the group of the failed event.** One target call can carry events from several groups; if that call fails, EventBridge retries every event in it, and the subscriber reads no further events from the bus while it retries. The common claim that "other groups keep flowing" is not what the documentation says. So always pair a FIFO subscriber with a `RetryPolicy` and a DLQ, and for a Lambda target set `InvocationType` to `REQUEST_RESPONSE`. With `EVENT` (asynchronous invoke), order holds only until the hand-off into Lambda's asynchronous queue.

Deduplication works one of two ways. On the request, `DeduplicationConfiguration: {"DeduplicationType":"CONTENT_BASED"}` makes EventBridge hash each entry and suppress a hash it has already accepted. Or set `SystemMetadata.DeduplicationId` on each entry to a key the producer already has, such as an idempotency key. Either way the window is **5 minutes (300 seconds)**, scoped to your account and, when an entry carries an `EventGroupId`, to that group. A suppressed entry returns `SuccessCode: DEDUPLICATED`.

Content-based dedupe has two cautions. First, entries are duplicates only when **both `Data` and the customer `Metadata` map are identical**; put a per-record offset or timestamp in `Metadata` and every entry becomes unique, suppressing nothing. Second, content-based dedupe bills as **event evaluation** (`$0.15`/million). If the producer already has a key, `DeduplicationId` is cheaper and more precise. And a five-minute window does not replace consumer idempotency: retries, replays, and subscriber migrations can deliver the same event again. For consumer-side idempotency keys, see [API idempotency key design](/en/posts/idempotency-key-design/).

```mermaid
sequenceDiagram
  participant P as Order service
  participant B as New bus
  participant S as FIFO subscriber
  participant L as Settlement Lambda
  participant D as DLQ
  P->>B: PutEvents with EventGroupId order-42 and DeduplicationId
  B-->>P: PUBLISHED or DEDUPLICATED
  B->>S: Event matching DATA filter
  S->>S: JSONata transform then ordered delivery
  S->>L: REQUEST_RESPONSE invoke
  L-->>S: Lambda TooManyRequestsException
  S->>L: Retry 5 attempts within 300 s by default
  L-->>S: Retries exhausted
  S->>D: OnFailureConfiguration SQS queue
  D-->>S: Failure reason recorded as errorMessage
```

### 2.4 JSONata transforms — a transform error is a delivery failure

A subscriber's `Transformer.Type` is `RAW` (default, the payload alone), `WITH_METADATA` (the full event), or `JSONATA`. A JSONata transform puts its expression in `JsonataConfiguration.Expression`, where the whole event is available as `$events`. The expression is capped at 8,192 characters.

The key behaviour is that **syntax is checked when you create the subscriber, and evaluation happens at delivery time**. A syntax error is caught at creation, but an expression that throws or produces no value at runtime makes that event's **delivery fail** and head down the retry and DLQ path. Test expressions against real events before depending on them. Transforms also bill as event evaluation, so attach them only to subscribers that need them.

### 2.5 Subscriber retries and DLQ — the defaults differ from Classic

The most dangerous difference in a migration is the retry default. A classic rule target retries for **24 hours and 185 attempts** by default; a new bus subscriber defaults to **300 seconds and 5 attempts**. The migration guide itself warns that if consumers depend on a day of retries during an outage, set `MaxEventAgeInSeconds: 86400` and `MaxRetryAttempts: 185` on each subscriber and attach a DLQ. Left at the defaults, events that fail for more than five minutes are not delivered late; they go to the DLQ, or are dropped if there is none.

The DLQ named by `OnFailureConfiguration.Arn` must be a **standard Amazon SQS queue**. The dead-letter record's `errorMessage` is truncated to 1,024 characters, so do not expect the full cause string. Limits are `MaxRetryAttempts` 0–185 and `MaxEventAgeInSeconds` 60–86,400, with `RetryStrategy` defaulting to `ALL`.

### 2.6 Mapping Classic constructs to the new bus

| Classic | New Custom Event Bus |
|---|---|
| Rule plus one target | One subscriber |
| Rule with five targets | Five subscribers on the same bus |
| Rule event pattern | `DATA` scope filter (no wildcards) |
| Input transformer | `Transformer.Type: JSONATA` |
| Target dead-letter queue | Subscriber `OnFailureConfiguration` |
| Target retry policy (24 h, 185 attempts) | `RetryPolicy` (defaults to 5 attempts in 300 s; set explicitly) |
| Archive and Replay | Bus retention plus subscriber starting position |
| Bus owner writing rules per consumer | Consumer accounts creating their own subscribers |
| `events:PutEvents` | `PutEvents`, plus `PutRawEvents` for non-JSON |

## 3. Classic Bus Limits, Archive & Replay, Cross-Account Targets

### 3.1 Classic bus limits that still matter

Because the new bus is not in Seoul and most existing workloads sit on Classic, its limits remain the practical baseline.

| Item | Value |
|---|---|
| Rules per bus | 300 (100 in af-south-1 and eu-south-1). Adjustable |
| Targets per rule | 5 (fixed) |
| Rules with wildcards | 30 per bus (fixed) |
| Event buses per account and Region | 100 |
| Event pattern size | 2,048 characters |
| `PutEvents` per second (Seoul) | 600 TPS (10,000 TPS in us-east-1 and us-west-2) |
| Invocations per second (Seoul) | 1,100/s (18,750/s in us-east-1 and us-west-2) |
| Target retry on failure | 24 hours and 185 attempts by default, exponential backoff with jitter |
| Target DLQ | SQS queue, set with `DeadLetterConfig` |

Seoul's `PutEvents` limit of 600 TPS is lower than the big Regions, which shows up in load tests. When you hit the throttle, publishes are delayed, so check the per-Region table before sizing publish rates.

### 3.2 Archive & Replay — order is not guaranteed

Classic buses do not retain events, so to reprocess history you create an **Archive**. An archive can filter with an event pattern, and if you give no retention period it stores events indefinitely. Each archive takes events from a single source bus, and the source bus cannot be changed after creation.

There can be **ten active concurrent replays** per account and Region. A replay processes events by **event time in one-minute intervals**, and it does not necessarily preserve the order in which events arrived in the archive: a 20-minute window replays everything from the first minute, then the second, and so on. Events also take time to reach the archive after arriving on the bus, so AWS recommends waiting **at least 10 minutes** before replaying. Replaying the window of an incident that just ended can silently miss the last few events.

Replayed events carry a `replay-name` metadata field. EventBridge creates a managed rule on the source bus that matches only events without `replay-name`, so replayed events do not flow back into the archive. Replay records are deleted after 90 days, and replaying does not remove events from the archive. Replays are billed at the custom events rate.

### 3.3 Direct cross-account targets and IPv6

Since January 21, 2025, a classic bus rule can target an SQS queue, Lambda function, Kinesis Data Streams stream, SNS topic, or API Gateway in another account **directly**, with no intermediate bus or Lambda. It takes trust on both sides: an IAM execution role on the source account's rule target, and a resource-based policy on the target resource allowing that role. Only targets that support resource-based policies can be delivered to.

Since July 31, 2025, every EventBridge service (buses, Pipes, Scheduler, Schemas) has IPv6 dual-stack endpoints such as `events.region.api.aws`. Global endpoints do not support dual-stack, and the documentation notes that configuring an SDK for dual-stack makes `PutEvents` call an endpoint that does not exist, so verify before turning it on.

## 4. Pipes and Scheduler — Cutting Glue Code and Cron Lambdas

### 4.1 EventBridge Pipes — one-to-one point-to-point

Pipes is a resource for a single source to a single target pipeline, with optional **filter → enrich → transform** steps. Sources are DynamoDB Streams, Kinesis, Amazon MQ, Amazon MSK, SQS, and self-managed Apache Kafka (including Confluent Cloud, CloudKarafka, and Redpanda). If you need fan-out to several consumers, use a bus; if you need a call at a set time, use Scheduler.

| Source | Default maximum concurrent executions per pipe |
|---|---|
| SQS | 1,250 |
| DynamoDB Streams, Kinesis | `ParallelizationFactor` (1–10) × number of shards |
| Apache Kafka, MSK | Number of partitions (up to 1,000) |
| Amazon MQ | 5 |

One pipe execution, including enrichment and target processing, is capped at **5 minutes** and cannot be raised. Batch size is the smaller of what the source and the target support. For example, Kinesis sources go up to 10,000 records, while an SQS target accepts at most 10 per batch, so a Kinesis-to-SQS pipe is capped at 10. CloudWatch Logs targets take 10,000; EventBridge buses 10; Firehose and Kinesis targets 500; SNS and SQS 10; Lambda and Step Functions are customer-defined.

SQS, Kinesis, and DynamoDB sources support **partial batch failure**: if part of a batch fails, only the remainder is retried. DLQ behaviour follows the source. For SQS sources the DLQ is configured on the **source queue** (redrive policy), not on the pipe, and the recommendation is `maxReceiveCount` of at least 5. Stream sources can attach a pipe DLQ to an SQS standard queue or SNS topic; FIFO DLQs are not supported. MSK and self-managed Kafka sources do not support a pipe DLQ. For SQS sources, set the visibility timeout to at least **six times** the combined enrichment and target runtime so retries have room.

Quotas are 1,000 concurrent pipe executions per account and Region (3,000 in us-east-1, us-west-2, and eu-west-1) and 1,000 pipes per account. Pricing is `$0.40` per million requests **after filtering**, with each 64 KB chunk counted as one request. Records rejected by the filter are not billed (and for SQS sources, filtered-out messages are deleted from the queue).

```bash
aws pipes create-pipe \
  --name orders-sqs-to-sfn \
  --role-arn arn:aws:iam::111122223333:role/PipesExecutionRole \
  --source arn:aws:sqs:ap-northeast-2:111122223333:orders-queue \
  --source-parameters '{"SqsQueueParameters":{"BatchSize":10,"MaximumBatchingWindowInSeconds":20}}' \
  --filter-criteria '{"Filters":[{"Pattern":"{\"type\":[\"OrderPlaced\"]}"}]}' \
  --target arn:aws:states:ap-northeast-2:111122223333:stateMachine:order-workflow \
  --target-parameters '{"StepFunctionStateMachineParameters":{"InvocationType":"REQUEST_RESPONSE"}}'
```

### 4.2 EventBridge Scheduler — cron, time zones, and flexible windows

Scheduler launched on November 10, 2022 as a separate service that invokes target APIs **directly**, with no event bus. Scheduled rules on classic buses are now documented as legacy, and Scheduler is the recommended tool for time-based invocation. Since July 16, 2025 it is available in **all AWS Regions** including GovCloud. On May 12, 2026 it added **619 SDK API actions** across 13 services, so you can call actions such as Lambda Managed Instances' `PutFunctionScalingConfig` directly on a schedule (more than 270 services and 6,000 API operations in total).

The main capabilities:

- **Expressions**: `at()` (one-time), `rate()`, and `cron()`. Supports IANA time zones (for example `Asia/Seoul`) and daylight saving time. Without a time zone, it evaluates in UTC.
- **Flexible time window**: `OFF` fires on the minute; `FLEXIBLE` spreads invocations within a window you set (for example 15 minutes) to improve reliability. You must set this explicitly.
- **Delivery**: at-least-once. Retries default to 24 hours and 185 attempts (ranges 60–86,400 seconds, 0–185), and the DLQ is a standard Amazon SQS queue. The dead-letter record includes `EXHAUSTED_RETRY_CONDITION` (`MaximumRetryAttempts` or `MaximumEventAgeInSeconds`) explaining which limit was hit.
- **Cleanup**: one-time schedules and recurring schedules with an end date can use `ActionAfterCompletion: DELETE` to remove themselves after the last run. An `at()` schedule otherwise stays in the account and counts toward the schedule quota.
- **Input**: target `Input` is up to 256 KB and can include context attributes such as `<aws.scheduler.scheduled-time>`, `<aws.scheduler.execution-id>`, and `<aws.scheduler.attempt-number>`.
- **Structure**: up to 500 schedule groups per account, with tags for cost and ownership. Targets are templated targets (SQS, Lambda, Step Functions and others) and universal targets (`arn:aws:scheduler:::aws-sdk:service:apiAction`).
- **Quotas**: 10,000,000 schedules per Region (adjustable), `CreateSchedule` request rate 250 TPS in Seoul (5,000 TPS in ten primary Regions), invocation throttle 500 TPS in Seoul (1,000 TPS in primary Regions), and 10 TPS for per-schedule reads and writes.
- **Pricing**: 14 million invocations a month free, then `$1.00`/million. The free tier is global across Regions and does not roll over.

```bash
aws scheduler create-schedule \
  --name reopen-check-2027q1 \
  --schedule-expression 'at(2027-01-02T09:00:00)' \
  --schedule-expression-timezone 'Asia/Seoul' \
  --flexible-time-window '{"Mode":"OFF"}' \
  --action-after-completion DELETE \
  --target '{
    "Arn": "arn:aws:lambda:ap-northeast-2:111122223333:function:send-report",
    "RoleArn": "arn:aws:iam::111122223333:role/SchedulerRole",
    "Input": "{\"job\":\"report\",\"scheduledTime\":\"<aws.scheduler.scheduled-time>\"}",
    "RetryPolicy": {"MaximumRetryAttempts": 10, "MaximumEventAgeInSeconds": 3600},
    "DeadLetterConfig": {"Arn": "arn:aws:sqs:ap-northeast-2:111122223333:scheduler-dlq"}
  }'
```

Scheduler is at-least-once too, so the same schedule can fire a target twice. Make target work idempotent on the schedule name and scheduled time. If you need exactly once, Scheduler is not the tool; use a Step Functions Standard workflow or consumer idempotency.

### 4.3 Choosing between bus, Pipes, Scheduler, and Step Functions

| Tool | When to use it |
|---|---|
| EventBridge bus | Several consumers need the same event (fan-out), per-type filters and transforms, consumer isolation |
| EventBridge Pipes | One source to one target. Pull from a queue or stream, filter, enrich, transform, with no glue code |
| EventBridge Scheduler | Calls at a fixed time, interval, or time zone. Removes the cron Lambda |
| Step Functions | Multiple steps, branching, long waits (up to a year), compensation (Saga), mass parallelism, auditable history |

```mermaid
flowchart TD
  Q0["Requirement"] --> Q1{"Call an API at a set time?"}
  Q1 -->|"Yes"| SCH["EventBridge Scheduler"]
  Q1 -->|"No"| Q2{"One source to one target glue?"}
  Q2 -->|"Yes"| PIPES["EventBridge Pipes"]
  Q2 -->|"No"| Q3{"Steps, branch, compensation?"}
  Q3 -->|"Yes, over 5 min or exactly once"| SFN["Step Functions Standard"]
  Q3 -->|"Yes, high volume under 5 min"| SFNE["Step Functions Express"]
  Q3 -->|"No, fan out to many consumers"| BUS["EventBridge bus"]
```

## 5. Step Functions — Workflow Type through JSONata and TestState

### 5.1 Standard vs Express — the type is immutable

You choose `Standard` (default) or `Express` when you create the state machine, and **the type cannot be changed afterwards**. Decide with runtime, execution guarantees, and billing in view from the start.

| Item | Standard | Express |
|---|---|---|
| Maximum duration | 1 year | 5 minutes |
| Execution guarantee | Exactly once | Async: at least once; sync: at most once |
| Execution history | Kept 90 days, readable through the Step Functions API and console | Not stored by Step Functions. Enable CloudWatch Logs |
| Execution history size | 25,000 events | Effectively unlimited within the 5 minutes |
| `.sync`, `.waitForTaskToken` | Supported | Not supported |
| Distributed Map | Supported | Not supported |
| Activities | Supported | Not supported |
| Start idempotency | Same execution name returns an idempotent response automatically | Not managed. Same name runs concurrently |
| Pricing | Per state transition | Per request plus duration × memory |

Non-idempotent work that must happen exactly once, such as charging a card or starting a cluster, belongs on Standard. Short, high-volume workloads such as IoT transforms, stream processing, and mobile backends fit Express. Note that running a synchronous Express workflow from the console makes the `StartSyncExecution` request expire after **60 seconds**; test a full five-minute synchronous Express through the SDK or CLI.

### 5.2 Pricing and worked examples

| Item | Price (us-east-1) | Note |
|---|---|---|
| Standard state transition | `$0.000025` | 4,000 transitions/month free, permanent. Retries and Distributed Map child starts are transitions too |
| Express requests | `$1.00`/million | Console tests count as requests |
| Express duration (first 1,000 GB-hours) | `$0.06000`/GB-hour | = `$0.00001667`/GB-second |
| Express duration (next 4,000 GB-hours) | `$0.03000`/GB-hour | Beyond that `$0.01642`/GB-hour |
| Billing units | Duration rounded up to 100 ms, memory in 64 MB chunks | Memory estimate: 50 MB + definition size + (payload size × Map and Parallel steps) |

Two official examples give the feel. With a 10 KB definition and no Map, memory bills at 64 MB; running 1 million executions averaging 30 seconds costs `$1.00` in requests plus `$31.26` in duration, **`$32.26`**. The Distributed Map example processes 1 million S3 objects with Express children (30 seconds, 64 MB) and a Standard parent that makes 1,000,005 state transitions: Standard transitions `$24.90` (after the 4,000 free), Express requests `$1.00`, and Express duration 520.83 GB-hours × `$0.06` = `$31.25`, for **`$57.15`**. The point is that this is not "$57.15 for 1 million Express children": **the Standard parent transitions are the bulk ($24.90)**. In a Distributed Map with many children, each child start is also billed as a parent transition, so reducing children with `ItemBatcher` cuts transition cost at the same time.

### 5.3 Service quotas

| Item | Value |
|---|---|
| State machine definition size | 1 MB (fixed) |
| API request size | 1 MB |
| Input/output per task, state, or execution | 256 KiB |
| Execution history | 25,000 events (execution fails when exceeded) |
| Open Standard executions | 1,000,000 per account and Region |
| Standard state transition token bucket | 5,000/s in us-east-1, us-west-2, eu-west-1; 800/s in other Regions, including Seoul. Adjustable |
| Express state transitions | No limit |
| Redrive window | 14 days after completion |
| Published versions and aliases | 1,000 and 100 per state machine |
| Distributed Map open Map Runs | 1,000. Up to 1,000 redrives |

Seoul's Standard transition refill rate of 800/s is the first wall in large orchestration workloads. New AWS accounts start with lower state transition quotas that AWS raises automatically with usage, as the documentation notes.

### 5.4 Distributed Map — 10,000 parallel children and failure thresholds

The Map state has two modes. Inline Map iterates inside the parent execution, with up to 40 concurrent iterations sharing the parent's 25,000-event history and 256 KiB input limit. Distributed Map starts a **separate child execution per iteration**, up to **10,000** in parallel, and can read input directly from S3 (CSV, JSON, and so on; input files up to 10 GB). A Map Run dispatches children at up to 1,000 TPS for Express and 100 TPS for Standard.

| Item | Inline Map | Distributed Map |
|---|---|---|
| Concurrent iterations | Up to 40 | Up to 10,000 |
| Input | JSON array (within 256 KiB) | JSON array or S3 objects (CSV, JSON) |
| Execution history | Shared with the parent (25,000 limit) | Separate history per child |
| Child transition billing | None | One parent transition per child start plus child workflow charges |
| Failure tolerance | Whole Map fails by default | `ToleratedFailurePercentage`, `ToleratedFailureCount` |
| Batching | None | `ItemBatcher` (up to 256 KiB per batch) |

If you omit `MaxConcurrency` or set it to 0, Step Functions runs 10,000 children with no limit. When the downstream is Lambda, that exceeds the account concurrency (default 1,000) and function reserved concurrency and piles up throttles. Concurrency math and SQS batching for Lambda are covered in [AWS Lambda in practice](/en/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/). When failures exceed the tolerated threshold the Map Run fails with `States.ExceedToleratedFailureThreshold`, but children already running may continue briefly after the threshold is crossed. Express children run at least once, so child work must be idempotent.

```json
{
  "Type": "Map",
  "Label": "ChargeOrders",
  "ItemReader": {
    "Resource": "arn:aws:states:::s3:getObject",
    "ReaderConfig": {"InputType": "CSV", "HeaderRow": true},
    "Parameters": {"Bucket": "orders-import", "Key": "2027-01-01/orders.csv"}
  },
  "ItemBatcher": {"MaxItemsPerBatch": 100},
  "ItemSelector": {"order": "$$.Map.Item.Value", "index": "$$.Map.Item.Index"},
  "MaxConcurrency": 200,
  "ToleratedFailurePercentage": 1,
  "ItemProcessor": {
    "ProcessorConfig": {"Mode": "DISTRIBUTED", "ExecutionType": "EXPRESS"},
    "StartAt": "Charge",
    "States": {
      "Charge": {
        "Type": "Task",
        "Resource": "arn:aws:states:::lambda:invoke",
        "Parameters": {"FunctionName": "charge-order", "Payload.$": "$"},
        "End": true
      }
    }
  },
  "End": true
}
```

This example is a JSONPath state machine. In a JSONata state machine, use `Arguments` instead of `Parameters`, and pass `$states.input` as an expression for `Payload` instead of `Payload.$`. You can set `QueryLanguage` per state, but mixing JSONPath and JSONata fields inside one state is rejected.

### 5.5 Error handling and Saga — retry the transient, compensate the business failure

Step Functions error handling has two axes: `Retry` and `Catch`. `Retry` handles transient errors (throttles, timeouts, service exceptions) with exponential backoff and **full jitter** (`JitterStrategy: FULL`). `Catch` routes to a compensation or fallback path when retries are exhausted or a business error occurs.

- `States.ALL` must appear **alone** in `ErrorEquals` and only in the last retrier or catcher. `States.Runtime` and `States.DataLimitExceeded` are terminal and are not caught by `States.ALL`.
- Each retry bills as a state transition. A large `MaxAttempts` without `MaxDelaySeconds` stretches failures into long waits and higher bills. `JitterStrategy` defaults to `NONE`, so there is no jitter unless you ask for it.
- Asynchronous Lambda failures can surface as `Lambda.Unknown` or `Sandbox.Timedout`, so catching `Lambda.TooManyRequestsException`, `Lambda.ServiceException`, and `States.TaskFailed` together is safer.

In an order saga, the steps are reserve stock → charge payment, and a payment failure goes to a release-stock compensation state. The compensation API must be idempotent (for example, release keyed by `orderId`) because it may be invoked more than once. For storing saga state and publishing events in one transaction, see [Saga pattern design](/en/posts/saga-pattern-distributed-transaction-design/) and [Transactional Outbox](/en/posts/transactional-outbox-pattern/). The wider picture of flowing events to many consumers and verifying eventual consistency is in [Event sourcing and CQRS](/en/posts/event-sourcing-cqrs-production-design/), and queue-based retries and DLQs are compared in [Message queues compared](/en/posts/message-queue-kafka-rabbitmq-sqs-design/).

```mermaid
flowchart TD
  A["API Gateway order request"] --> B["Standard: validate order"]
  B --> C["Reserve stock Task"]
  C --> D["Charge payment Task"]
  D -->|"Success"| F["Distributed Map:<br/>1M Express children"]
  D -->|"Failure"| E["Catch: release stock"]
  F --> G["Settlement and notify Task"]
  E --> H["Failure response + DLQ"]
```

### 5.6 JSONata and workflow variables

JSONata and workflow variables, introduced in November 2024, changed how data moves between states. A JSONPath state used five fields — `InputPath`, `Parameters`, `ResultSelector`, `ResultPath`, and `OutputPath`. A JSONata state shrinks that to **two fields, `Arguments` and `Output`**, and JSONata expressions are written as strings wrapped in curly braces with percent signs. Step Functions implements JSONata 2.0.6; every function and operator is supported except `$eval`, for which you use `$parse`.

| Item | JSONPath | JSONata |
|---|---|---|
| I/O fields | `InputPath`, `Parameters`, `ResultSelector`, `ResultPath`, `OutputPath` | `Arguments`, `Output` |
| Key notation | `Payload.$` style suffixes | Expressions such as `$states.input.x` |
| Adoption | Top-level or per-state `QueryLanguage`; default is `JSONPath` | Can convert state by state |
| Mixing | JSONata fields in a JSONPath state are invalid | JSONPath fields in a JSONata state are invalid |
| Timing | `Arguments` before the call, `Output` after | Same. `Assign` and `Output` are evaluated in parallel |

Variables are declared in `Assign` as a JSON object and referenced with a `$` prefix. `Pass`, `Task`, `Map`, `Parallel`, `Choice`, and `Wait` support `Assign`; `Succeed` and `Fail` have no top-level `Assign`. You can also place `Assign` inside `Choice` rules and inside `Catch`. You cannot assign to part of a variable (no `x.y` or `x[2]`).

Four rules are where people trip:

1. **All expressions are evaluated first, using the values from state entry**, and assignments happen afterwards. In one `Assign`, setting `x` from `$a` and `nextX` from the existing `$x` gives `nextX` the old value of `$x`; the new `x` is visible from the **next state** on. A state's `Assign` and `Output` run in parallel, so an assignment does not automatically appear in that state's `Output`.
2. **Size limits**: 256 KiB per variable, 256 KiB combined in one `Assign`, and 10 MiB of all stored variables per execution. For data larger than 256 KiB, keep it in S3 and pass the key.
3. **Scopes**: `Parallel` branches and `Map` iterations get their own scope. They can read outer variables but not variables from sibling branches or iterations. An inner scope **cannot assign the same name** as one assigned in an outer scope. When a Map or Parallel completes, its variables go out of scope, so return results through `Output`. A `Catch` `Assign` writes to the outer scope as an exception.
4. **Distributed Map exception**: Distributed Map cannot read outer-scope variables at all. Pass outer values into child input through `ItemSelector`, and do not reuse outer variable names inside, or you get "already defined in a parent scope".

The example below is an order saga state machine in JSONata with variables. Notice that `Catch` has no `ResultPath`: JSONPath fields are disabled in JSONata states, and error details are read from `$states.errorOutput`.

{% raw %}
```json
{
  "QueryLanguage": "JSONata",
  "StartAt": "Init",
  "States": {
    "Init": {
      "Type": "Pass",
      "Assign": {
        "orderId": "{% $states.input.orderId %}",
        "itemCount": "{% $count($states.input.items) %}"
      },
      "Output": {
        "orderId": "{% $orderId %}",
        "items": "{% $states.input.items %}"
      },
      "Next": "CheckAmount"
    },
    "CheckAmount": {
      "Type": "Choice",
      "Choices": [
        { "Condition": "{% $states.input.total >= 500 %}", "Next": "ReserveStock" }
      ],
      "Default": "ReserveStock"
    },
    "ReserveStock": {
      "Type": "Task",
      "Resource": "arn:aws:states:::lambda:invoke",
      "Arguments": {
        "FunctionName": "reserve-stock",
        "Payload": {
          "orderId": "{% $orderId %}",
          "items": "{% $states.input.items %}"
        }
      },
      "Assign": {
        "reservationId": "{% $states.result.Payload.reservationId %}"
      },
      "Output": "{% $states.result.Payload %}",
      "Retry": [
        {
          "ErrorEquals": ["Lambda.TooManyRequestsException", "Lambda.ServiceException"],
          "IntervalSeconds": 1,
          "MaxAttempts": 4,
          "BackoffRate": 2,
          "MaxDelaySeconds": 30,
          "JitterStrategy": "FULL"
        }
      ],
      "Catch": [
        { "ErrorEquals": ["States.ALL"], "Next": "ReleaseStock" }
      ],
      "Next": "ChargePayment"
    },
    "ChargePayment": {
      "Type": "Task",
      "Resource": "arn:aws:states:::lambda:invoke",
      "Arguments": {
        "FunctionName": "charge-payment",
        "Payload": {
          "orderId": "{% $orderId %}",
          "reservationId": "{% $reservationId %}",
          "idempotencyKey": "{% $orderId & '-pay' %}"
        }
      },
      "Output": "{% $states.result.Payload %}",
      "Catch": [
        { "ErrorEquals": ["States.ALL"], "Next": "ReleaseStock" }
      ],
      "End": true
    },
    "ReleaseStock": {
      "Type": "Task",
      "Resource": "arn:aws:states:::lambda:invoke",
      "Arguments": {
        "FunctionName": "release-stock",
        "Payload": {
          "orderId": "{% $orderId %}",
          "reservationId": "{% $reservationId %}",
          "reason": "{% $states.errorOutput.Cause %}"
        }
      },
      "Output": {
        "status": "COMPENSATED",
        "orderId": "{% $orderId %}"
      },
      "End": true
    }
  }
}
```
{% endraw %}

### 5.7 The TestState API — unit-test states without deploying

The enhanced TestState API from November 20, 2025 runs one state definition (or a named state within a full definition) without deploying a state machine, and returns the outcome. It is available through the AWS CLI and SDKs in every Region and can be called from any test framework over HTTP — Jest, pytest, JUnit — which makes it a natural fit for CI/CD.

| Option | Meaning |
|---|---|
| `mock.result` / `mock.errorOutput` | Mock a success result or an error. Passing both in one call is a validation error |
| `fieldValidationMode` | Validates mocked responses against AWS API models: `STRICT` (default), `PRESENT`, `NONE` |
| `roleArn` | Optional when a mock is given; you can test state logic without IAM permissions |
| `stateName` | Tests one named state in a complete state machine definition. `definition` must be a full machine |
| `inspectionLevel` | `INFO` (default, final output), `DEBUG` (I/O processing included), `TRACE` (HTTP task request and response) |
| `stateConfiguration.retrierRetryCount` | How many retries that Retry has already performed |
| `stateConfiguration.errorCausedByState` | The child state that produced the mocked error in a Map or Parallel |
| `stateConfiguration.mapIterationFailureCount` | Number of failed Map iterations |
| `stateConfiguration.mapItemReaderData` | Data read by a Distributed Map `ItemReader` |
| `variables` | Seed variable values for the tested state |

A mock can only be given for `Task`, `Map`, or `Parallel` states, and it is **required** to test `Map`, `Parallel`, `Activity`, `.sync`, or `.waitForTaskToken` patterns. Mock contract validation is not supported for HTTP Task, API Gateway, EKS Call, or EKS RunJob integrations. The response `status` is success, `RETRIABLE`, or `CAUGHT_ERROR` and so on, and `inspectionData.errorDetails` tells you which `Retry` applied (`retryIndex`), the backoff in seconds (`retryBackoffIntervalSeconds`), and which `Catch` handled the error (`catchIndex`). `nextState` verifies the transition directly.

{% raw %}
```bash
aws stepfunctions test-state \
  --definition '{
    "Type": "Task",
    "Resource": "arn:aws:states:::lambda:invoke",
    "Arguments": {"FunctionName": "charge-payment", "Payload": {"orderId": "{% $orderId %}"}},
    "Retry": [{"ErrorEquals": ["Lambda.TooManyRequestsException"], "IntervalSeconds": 2, "MaxAttempts": 3, "BackoffRate": 2}],
    "End": true
  }' \
  --input '{"orderId": "order-42"}' \
  --variables '{"orderId": "order-42"}' \
  --state-configuration '{"retrierRetryCount": 1}' \
  --mock '{"errorOutput": {"error": "Lambda.TooManyRequestsException", "cause": "Rate exceeded"}}' \
  --inspection-level DEBUG
```
{% endraw %}

This call returns `status: RETRIABLE`, `retryIndex: 0`, and `retryBackoffIntervalSeconds: 4` (2 seconds × 2^1). The same test in pytest:

{% raw %}
```python
import json
import boto3

sfn = boto3.client("stepfunctions", region_name="ap-northeast-2")
DEFN = json.load(open("statemachine/order.asl.json"))

def test_payment_throttling_backoff():
    res = sfn.test_state(
        definition=json.dumps(DEFN["States"]["ChargePayment"]),
        input=json.dumps({"orderId": "order-42"}),
        variables=json.dumps({"orderId": "order-42", "reservationId": "rsv-7"}),
        stateConfiguration={"retrierRetryCount": 1},
        mock={"errorOutput": {"error": "Lambda.TooManyRequestsException", "cause": "Rate exceeded"}},
        inspectionLevel="DEBUG",
    )
    assert res["status"] == "RETRIABLE"
    details = res["inspectionData"]["errorDetails"]
    assert details["retryIndex"] == 0
    assert details["retryBackoffIntervalSeconds"] == 4
```
{% endraw %}

TestState validates the actual path through error handling, not just the syntax of a definition. Running `retrierRetryCount` from 0 through 3 in CI checks each backoff and whether the state after exhaustion is the compensation state, which catches regressions from reordering `Catch` or changing `JitterStrategy` before deployment. For the event boundary (bus, Pipes, Scheduler, API Gateway), see [Amazon API Gateway in practice](/en/posts/aws-api-gateway-http-rest-authorizer-throttling-design/).

## 6. Anti-Patterns, Diagnostic Commands, Troubleshooting, Checklist

### 6.1 Anti-patterns that show up in 2026

- **Name confusion**: mixing up console `Custom Event Bus` and `Custom Event Bus - Classic`, trying to create the new bus with `aws events`, or querying classic rules with `aws eventsv2`. Check the CLI, the ARN, and the console label together.
- **Subscribers or targets without a DLQ**: classic retries for 24 hours and 185 attempts, then drops; a new subscriber gives up after **5 minutes and 5 attempts**. Without a DLQ, events vanish quietly after an incident.
- **Expecting classic retry defaults on a new subscriber**: the defaults are 300 seconds and 5 attempts. During migration, set `MaxRetryAttempts: 185` and `MaxEventAgeInSeconds: 86400` and attach a DLQ.
- **Lambda `EVENT` invoke on a FIFO subscriber**: order only holds up to Lambda's asynchronous queue. Use `REQUEST_RESPONSE` and keep the function timeout inside the invocation timeout (30 seconds max).
- **FIFO subscriber without retry policy or DLQ**: one failure holds up every event group. Send exhausted events to a DLQ so the subscriber does not stall.
- **Expecting wildcard filters**: subscriber filters on the new bus do not support wildcards. Copying a classic pattern over will not match.
- **Content-based dedupe with changing `Metadata`**: an offset or timestamp makes every entry unique and suppresses nothing. Use `DeduplicationId` or keep `Metadata` identical across duplicates.
- **Distributed Map with no `MaxConcurrency`**: 10,000 children overrun Lambda concurrency (default 1,000) and flood throttles and DLQs. Set a concurrency that fits the downstream.
- **Non-idempotent payment work on Express**: async Express runs at least once, so a payment can post twice. Use Standard when exactly once matters.
- **Mixing JSONPath and JSONata fields**: a state with both is rejected. Convert with per-state `QueryLanguage`, and never use `ResultPath` in a JSONata state.
- **Retry bill shock**: retries are state transitions. Set `MaxAttempts`, `MaxDelaySeconds`, and `JitterStrategy`, and turn off retries for business errors with `MaxAttempts: 0`.
- **Leaving one-time Scheduler schedules behind**: an `at()` schedule stays in the account and counts toward quota. Add `ActionAfterCompletion: DELETE`.

### 6.2 Diagnostic commands

```bash
# New bus and subscribers
aws eventsv2 describe-event-bus --event-bus-arn "$BUS_ARN"
aws eventsv2 list-subscribers --event-bus-arn "$BUS_ARN"
aws eventsv2 describe-subscriber --subscriber-arn "$SUB_ARN"

# Classic rules, targets, archives
aws events list-rules --event-bus-name orders-classic
aws events list-targets-by-rule --rule orders-to-queue --event-bus-name orders-classic
aws events describe-archive --archive-name orders-archive
aws events describe-replay --replay-name orders-replay-0101

# Pipes and Scheduler
aws pipes describe-pipe --name orders-sqs-to-sfn
aws scheduler get-schedule --name reopen-check-2027q1

# Step Functions executions and state tests
aws stepfunctions describe-execution --execution-arn "$EXEC_ARN"
aws stepfunctions get-execution-history --execution-arn "$EXEC_ARN" --max-items 20
aws stepfunctions test-state --definition file://state.json --input '{"orderId":"order-42"}' --inspection-level DEBUG
```

When a classic target raises `FailedInvocations`, read the `errorCode` and `errorMessage` in the DLQ first and separate a delivery failure from an authorization or target error (4xx). On the new bus, check CloudTrail data events and subscriber logging (`LogConfiguration`) for delivery failures. In Step Functions, read `TaskFailed` and `TaskTimedOut` events and retry counts in the execution history to verify your `Retry` and `Catch` design.

### 6.3 Troubleshooting by symptom

| Symptom | Cause | Fix |
|---|---|---|
| `aws eventsv2` cannot find the bus | An unsupported Region such as Seoul, or a classic bus | Check supported Regions; use `aws events` for classic |
| Matching events never arrive | Subscriber filters do not support wildcards, or the scope is wrong | Use explicit lists or inequality in `DATA`. Move fields to `SYSTEM_METADATA` |
| `CreateSubscriber` returns `ConcurrentModificationException` | Only one subscriber create or delete runs per bus at a time | Create sequentially and retry with backoff |
| Every publish returns `DEDUPLICATED` | Same `DeduplicationId` or identical content within 5 minutes | Expected. Count `PUBLISHED` and `DEDUPLICATED` separately |
| Only some subscribers receive events | Request exceeded 1 MB and was rejected whole, or per-entry `ErrorCode` was ignored | Shrink the batch and check each entry result |
| A classic target keeps retrying | Even 4xx permanent errors retry for 24 hours | Attach a target DLQ, tune `RetryPolicy`, classify by `errorCode` |
| The archive misses the last events | Archive delivery lag | Wait at least 10 minutes before replay. Remember 1-minute, event-time processing |
| A Scheduler schedule never fires | Missing flexible time window, or execution role trust | Set `FlexibleTimeWindow` explicitly; check trust for `scheduler.amazonaws.com` |
| Pipes cannot invoke the target | Batch size above the target limit, 5-minute cap, or low concurrency | Check the target batch limit, shorten runtime, raise concurrency |
| Step Functions fails with `States.DataLimitExceeded` | Payload over 256 KiB | Store the body in S3 and pass the key. Check the 256 KiB variable limit too |
| Standard fails with `ExecutionLimitExceeded` | 1 million open executions or 25,000 history events | Move Map to Distributed, or split executions |
| Lambda throttles under Distributed Map | `MaxConcurrency` unset, expanding to 10,000 | Set `MaxConcurrency` to downstream concurrency and reduce children with `ItemBatcher` |

### 6.4 A 12-item production checklist

- [ ] Confirmed the bus type (new Custom, Classic, Default, Partner) and Region availability, including whether Seoul supports it
- [ ] Stored full ARNs in configuration and code, accounting for renames and re-creation
- [ ] Set subscriber retries (`MaxRetryAttempts`, `MaxEventAgeInSeconds`) and an SQS DLQ explicitly
- [ ] Gave classic targets a DLQ and retry policy, and separated permanent 4xx errors
- [ ] Checked per-entry `SuccessCode` and `ErrorCode` on `PutEvents`, and respect the 1 MB request limit
- [ ] Reflected filter scopes (`DATA`, `METADATA`, `SYSTEM_METADATA`) and the lack of wildcards
- [ ] FIFO subscribers have a group key (`EventGroupId`), retries, a DLQ, and Lambda `REQUEST_RESPONSE`
- [ ] Prefer `DeduplicationId` for dedupe; with content-based dedupe, `Metadata` is stable and the cost is budgeted
- [ ] Attached JSONata transforms only where needed and tested that expression failures reach the DLQ
- [ ] Chose the Step Functions type from runtime, guarantees, and cost, and documented that it is immutable
- [ ] Distributed Map `MaxConcurrency`, `ItemBatcher`, and failure threshold fit downstream limits
- [ ] Runs TestState in CI to verify Retry and Catch paths before deployment

### 6.5 Closing

In 2026, EventBridge and Step Functions moved past "receive an event and invoke Lambda." Buses now carry retention, ordering, and deduplication, and workflows offer testable error handling and mass parallelism. Even with all the change, the choice stays simple: **many consumers means a bus, one-to-one glue means Pipes, a time means Scheduler, and steps, compensation, or long waits mean Step Functions**. Decide the bus type, retry defaults, DLQ, concurrency, and idempotency up front, and new Regions or features in 2027 will not shake the design.
