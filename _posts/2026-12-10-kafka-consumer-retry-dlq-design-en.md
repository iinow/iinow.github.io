---
layout: post
title: "Kafka consumer retries and DLQ in practice: Poison pills, ordering, and KIP-848 rebalancing"
summary: "You add retries and the group rebalances every five minutes, while the DLT fills with bytes nobody can read. Why a deserialization failure never reaches the ErrorHandler, the trade-off between blocking and non-blocking retries, the defaults that quietly changed in Spring for Apache Kafka 4.x, and why upgrading to Kafka 4.0 does not turn on KIP-848."
image: /img/og/kafka-consumer-retry-dlq-design-en.png
image_alt: "Kafka consumer retries and DLQ in practice: Poison pills, ordering, and KIP-848 rebalancing"
category: Dev
lang: en
ref: kafka-consumer-retry-dlq-design
permalink: /en/posts/kafka-consumer-retry-dlq-design/
---

<dl class="facts">
  <div><dt>default retries</dt><dd>10<small>0ms apart</small></dd></div>
  <div><dt>max.poll.interval.ms</dt><dd>300000<small>5 min</small></dd></div>
  <div><dt>@RetryableTopic</dt><dd>3<small>attempts</small></dd></div>
  <div><dt>group.protocol</dt><dd>classic<small>client default</small></dd></div>
</dl>

## "We added retries and the group rebalances every five minutes"

The order event consumer fails occasionally. The inventory service times out now and then. So we added retries.

```java
factory.setCommonErrorHandler(new DefaultErrorHandler(
        new DeadLetterPublishingRecoverer(kafkaTemplate),
        new ExponentialBackOff(1000, 2.0)));   // 1s, 2s, 4s, 8s …
```

The day after the deploy, the consumer log showed this every five minutes:

```
Membership in group order-consumer has been lost, re-joining
```

Two things had collided. As the backoff grew, the time spent on a single record passed `max.poll.interval.ms` (300,000ms by default, five minutes), and `poll()` was never called in that window. The broker concluded the consumer was dead and removed it from the group. The partition moved to another instance, which spent the same time on the same record and got evicted in turn. The longer the retry, the **more often the group rebalances**.

The DLT was no cleaner. The value of the records sitting there was not JSON but thirty bytes of binary. Nobody could read it to replay it.

This post covers those two problems and the rest of what keeps coming up when you put consumer retries into production.

It continues a series. The retry policy itself (counts, intervals, jitter) is in [Circuit breakers and retries in practice](/en/posts/circuit-breaker-and-retry-design/), the rules for absorbing duplicates once a DLT defers the failure are in [Idempotency keys in practice](/en/posts/idempotency-key-design/), and the structure that pushes failures out without losing them is in [The transactional outbox pattern](/en/posts/transactional-outbox-pattern/).

## 1. Failures happen in two places

Before designing retries, split the failure by where it happened. In a Kafka consumer, exceptions come from two points, and they leave through different doors.

**First, inside `poll()`.** Turning a record's bytes into an object finishes before `poll()` returns. If that fails, the listener is never called, and the `ErrorHandler` is never called either. The exception comes out through `poll()` on the container thread.

**Second, inside the listener.** The object was built fine but the processing logic failed. That exception travels listener → container → `ErrorHandler` and takes the retry and DLT path you configured.

The distinction matters because in the first case **your retry configuration never runs once**. Blocking retries, non-blocking retries, fatal exception classification — all of it sits behind the listener.

```mermaid
flowchart TB
  P["poll()"] --> D{"bytes to object?"}
  D -->|"failed"| E["listener never called<br/>exception leaves poll()"]
  E --> F["every retry setting bypassed"]
  D -->|"ok"| L["listener runs"]
  L --> T{"exception class"}
  T -->|"6 fatal types"| F2["straight to the recoverer<br/>no retries"]
  T -->|"transient"| S{"retry style"}
  S -->|"Blocking"| B["seek on the same partition<br/>the thread waits"]
  S -->|"Non-Blocking"| N["forward to -retry topic<br/>offset is committed"]
  B --> R{"attempts left?"}
  N --> R
  R -->|"yes"| L
  R -->|"exhausted"| F2
  F2 --> DL["DLT publish"]
```

## 2. Poison pills: a deserialization failure never reaches the ErrorHandler

This is the most common production accident in this area. Someone puts a message with a different schema on the topic. A producer bug, another team writing to the same topic, or a schema evolving mid-flight.

With a plain `JacksonJsonDeserializer`, here is what happens.

1. `poll()` fetches the record.
2. The deserializer throws a `SerializationException`.
3. `KafkaConsumer` wraps it in `RecordDeserializationException` and throws it out of `poll()`.
4. **The offset does not advance.** The next `poll()` fetches the same record again.
5. Back to step 2.

The container does not die. It just repeats the log line. That is worse. The partition stays on that offset forever, and every valid message behind it is never processed. Consumer lag climbs and, without an alert, you find out a day later.

### 2.1 Turn the exception into data with ErrorHandlingDeserializer

The fix is to wrap the deserializer. `ErrorHandlingDeserializer` does not throw when the delegate fails. It **returns the record normally**, with a `null` value and the cause plus the raw bytes in a header.

```yaml
spring:
  kafka:
    consumer:
      bootstrap-servers: localhost:9092
      key-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      value-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      properties:
        "[spring.deserializer.key.delegate.class]": org.apache.kafka.common.serialization.StringDeserializer
        "[spring.deserializer.value.delegate.class]": org.springframework.kafka.support.serializer.JacksonJsonDeserializer
        "[spring.json.value.default.type]": com.example.order.OrderEvent
        "[spring.json.trusted.packages]": com.example
```

Now `poll()` succeeds. For a record listener, the container sees the header and **skips the listener**, handing the record directly to the `ErrorHandler`. `DeserializationException` is classified as fatal, so it goes to the recoverer (the DLT) with no retries. The partition moves on to the next offset.

One thing to remember: **your listener can still receive a `null` value.** That happens with batch listeners.

### 2.2 To put raw bytes on the DLT, split the serializer by type

`DeadLetterPublishingRecoverer` publishes the failed record more or less as it is. For a record that failed deserialization, `value()` is a `byte[]`. If the DLT `KafkaTemplate` only has a JSON serializer registered, that `byte[]` either gets mangled into JSON or throws.

So the template that publishes to DLT and retry topics must **pick a serializer by type**.

```java
@Bean
ProducerFactory<String, Object> dlqProducerFactory(KafkaProperties props) {
    return new DefaultKafkaProducerFactory<>(
            props.buildProducerProperties(),
            new StringSerializer(),
            new DelegatingByTypeSerializer(Map.of(
                    byte[].class, new ByteArraySerializer(),          // raw bytes from a failed deserialization
                    OrderEvent.class, new JacksonJsonSerializer<>()    // normal objects
            ), true));
}

@Bean
KafkaTemplate<String, Object> dlqKafkaTemplate(ProducerFactory<String, Object> pf) {
    return new KafkaTemplate<>(pf);
}
```

The second argument (`true`) tells `DelegatingByTypeSerializer` to fall back to an `instanceof` check when no exact type matches. Register only the exact class and subclasses or proxies will miss.

The template's value type must be `Object`. Declare `KafkaTemplate<String, OrderEvent>` and there is nowhere to put a `byte[]`. And since the DLT record's value is `byte[]`, the consumer that reads the DLT should use `ByteArrayDeserializer` and decide in application code. Reading it as JSON just recreates the same failure inside the DLT.

### 2.3 Keys with dots need brackets in YAML

The key that names the delegate (`spring.deserializer.value.delegate.class`) **contains dots.** Written plainly in YAML, Spring tries to build nested maps `spring` → `deserializer` → `value` …, and the trailing `class` is parsed as a list element, producing a `Cannot bind property` error.

```yaml
# wrong — split into nested keys
spring.deserializer.value.delegate.class: org.springframework.kafka.support.serializer.JacksonJsonDeserializer

# right
properties:
  "[spring.deserializer.value.delegate.class]": org.springframework.kafka.support.serializer.JacksonJsonDeserializer
```

In a `.properties` file the brackets are not needed. Switching between the two formats is how people hit this. When this key fails to bind, the delegate class is `null` and `ErrorHandlingDeserializer` treats every record as a failure. The symptom is "every message goes to the DLT".

## 3. Blocking retries: keep ordering, stop the partition

The default tool for an exception thrown inside the listener is `DefaultErrorHandler`. With no configuration it runs `FixedBackOff(0L, 9)`: **ten attempts in total, zero delay**. Nine immediate retries, then the recoverer (an ERROR log by default).

The mechanics: the container **commits offsets up to the failed record** before calling the error handler. The handler seeks back to the failed offset, and the same record (and everything after it) comes back on the next `poll()`. From the listener's point of view, "the same record arrived again".

The advantage is clear: **order within the partition is preserved.** While record 3 is retried, records 4 and 5 are not processed. If a single order's created → paid → shipped events live in one partition in order, you cannot do without this.

The cost is latency. While retrying, the consumer thread holds that partition — in fact every partition assigned to that container. A single failing record blocks everything behind it. That is **head-of-line blocking**.

### 3.1 When total backoff exceeds max.poll.interval.ms, a rebalance arrives

A consumer must call `poll()` again within `max.poll.interval.ms` (300,000ms by default). A blocking retry does not call `poll()` in between. The default `FixedBackOff(0L, 9)` has zero delay so it is safe, but the moment you introduce a backoff the arithmetic changes.

| Backoff | Attempts | Worst-case cumulative wait |
|---|---|---|
| `FixedBackOff(1000, 9)` | 10 | about 9 seconds |
| `ExponentialBackOff(1000, 2.0)` (maxInterval 30s by default) | 10 | about 2m 30s |
| `ExponentialBackOff(2000, 2.0)` (same cap) | 15 | about 5m 30s → rebalance |

Past five minutes the broker removes the consumer from the group. Removal → reassignment → five more minutes on the same record → removed again. With several instances, the instance that receives the partition repeats the cycle, and the log fills with `Membership in group ... has been lost` and rebalance messages. The in-flight offset was never committed so nothing is lost, but **group throughput is close to zero** the whole time.

### 3.2 Pausing the container keeps the session alive

`ContainerPausingBackOffHandler` does not sleep the thread. It **pauses the container** and resumes it when the backoff ends. A paused container keeps issuing empty `poll()` calls, so `max.poll.interval.ms` is satisfied and heartbeats keep flowing.

```java
@Bean
DefaultErrorHandler errorHandler(KafkaTemplate<String, Object> dlqKafkaTemplate,
                                 ListenerContainerRegistry registry,
                                 TaskScheduler scheduler) {
    var handler = new DefaultErrorHandler(
            new DeadLetterPublishingRecoverer(dlqKafkaTemplate),
            new ExponentialBackOff(2000, 2.0));         // maxInterval 30s by default
    handler.setBackOffHandler(new ContainerPausingBackOffHandler(
            new ListenerContainerPauseService(registry, scheduler)));
    return handler;
}
```

`TaskScheduler` is what resumes the paused container. Spring Boot provides one, but if you are not using scheduling elsewhere, declaring it as a bean is the safer bet.

There is an easy trap here. **The retry count comes from the `BackOff` alone.** That is why the default `FixedBackOff(0L, 9)` means ten attempts, and why passing an `ExponentialBackOff` hands it the upper bound. An `ExponentialBackOff` without a maximum elapsed time retries essentially forever — the same state as `FixedBackOff.UNLIMITED_ATTEMPTS`. Set a maximum elapsed time if you use exponential backoff, or state the count explicitly with `FixedBackOff(2000, 9)`. Infinite retries are a stopped partition by definition, and the record never reaches the DLT until the container stops.

Two more cautions.

- **Precision depends on `pollTimeout`.** The time the container waits inside `poll()` (five seconds by default) can stretch the real backoff. If you need second-level accuracy, look at that value too.
- **Pause is per container, not per partition.** Other partitions in the same container stop as well. To stop only one partition, you need a backoff handler built on `ListenerContainerPauseService.pausePartition(...)`.

If the backoff needs to be minutes long, or one partition's failure must not hold up other messages for long, the answer is non-blocking retries.

## 4. Non-blocking retries: give up ordering, gain throughput

`@RetryableTopic` **forwards the failed record to a separate topic** and commits the main partition's offset. The main consumer moves straight to the next record.

```java
@RetryableTopic(
        attempts = "4",
        backOff = @BackOff(delay = 1000, multiplier = 2.0, maxDelay = 10_000),
        dltTopicSuffix = "-dlt")
@KafkaListener(topics = "order-events", groupId = "order-consumer")
public void onOrderEvent(OrderEvent event) {
    inventoryService.reserve(event);
}

@DltHandler
public void onDeadLetter(OrderEvent event,
                         @Header(KafkaHeaders.DLT_EXCEPTION_CAUSE_FQCN) String cause,
                         @Header(KafkaHeaders.DLT_ORIGINAL_OFFSET) long originalOffset) {
    deadLetterRepository.save(event, cause, originalOffset);
}
```

The path is not simple. The framework takes the failure instead of the listener, publishes to the next destination topic, and that topic's consumer **pauses the partition until the timestamp in the header** and then resumes.

```mermaid
sequenceDiagram
    participant M as main consumer
    participant T as order-events-retry-1000
    participant D as order-events-dlt
    M->>T: processing failed → attempts=1, backoff-timestamp=now+1s
    Note over M: failed record offset committed (moves on)
    T->>T: pause partition until due time
    T->>T: resume, reprocess (attempt 1)
    T->>T: failed again → attempts=2, now+2s
    T->>T: resume, reprocess (attempt 2)
    T->>D: attempts exhausted → publish to DLT
    Note over D: DltHandler or the default logging consumer
```

The delay travels in the `retry_topic-backoff-timestamp` header. The retry consumer does not read that partition before the due time, so nothing sleeps; **the message waits in the topic**. That is why a ten-minute backoff is unrelated to `max.poll.interval.ms`, and other records keep flowing.

### 4.1 The defaults are shorter than you think

`@RetryableTopic` defaults to `attempts = "3"` and `backOff = @BackOff` (fixed 1000ms). That is **one initial delivery plus two retries**, two seconds of total waiting. Often too little to absorb a momentary timeout. Set it explicitly.

Topic names differ by version. Starting with Spring for Apache Kafka **4.1**, retries with the same interval **reuse a single topic** by default (`sameIntervalTopicReuseStrategy = SINGLE_TOPIC`). With default settings you get just `order-events-retry` and `order-events-dlt`.

Exponential backoff splits the topic per interval (`-retry-1000`, `-retry-2000`, `-retry-4000` …). To have one topic per interval, set `sameIntervalTopicReuseStrategy = MULTIPLE_TOPICS`. Either way, the default publish goes to **the same partition number as the original**, so give the retry and dlt topics the same partition count as the source (with fewer, you get a warning and the producer picks a partition).

### 4.2 What non-blocking breaks

- **Ordering.** While record 3 of partition 0 sits in the retry topic, records 4 and 5 are processed first. If the retry succeeds, 3 is applied after 5. If per-key ordering matters, you cannot use this. (Yes, ordering breaks even though the records arrived in order on one partition. That is the fundamental difference from blocking retries.)
- **Batch listeners.** `@RetryableTopic` cannot be used with batch listeners. For DLT with batches, use `DefaultErrorHandler` plus `DeadLetterPublishingRecoverer` and throw `BatchListenerFailedException`.
- **Container transactions.** `@RetryableTopic` cannot be combined with container transactions.
- **Group id.** Without an explicit `groupId`, retry topic consumers share one group and a rebalance on a retry topic shakes the main topic too. Always set `groupId` so the retry consumers get their own group derived from it.
- **Template.** Without a `kafkaTemplate` attribute, the framework looks up a bean named `defaultRetryTopicKafkaTemplate` and fails to start if there is none. The `DelegatingByTypeSerializer` setup from earlier is needed here too.

## 5. Which one to pick

| | Blocking (`DefaultErrorHandler`) | Non-Blocking (`@RetryableTopic`) |
|---|---|---|
| Where retries happen | same partition, same consumer | separate topic (`-retry`) |
| Order within a partition | **preserved** | broken |
| Other records during failure | wait on the same container's partitions | keep flowing |
| Offsets | committed up to the failed record | failed record committed too |
| Long delays (minutes) | limited by `max.poll.interval.ms` | no such limit |
| Delay precision | affected by `pollTimeout` | affected by `pollTimeout` |
| Batch listeners | supported | not supported |
| Transactions | `DefaultAfterRollbackProcessor` | not supported |
| DLT | published by the recoverer | `-dlt` topic + `@DltHandler` |
| Setup cost | one error handler bean | annotation + auto-created topics |

The decision is short.

- **Ordering is a contract → blocking.** Keep the maximum backoff inside `max.poll.interval.ms`, and add `ContainerPausingBackOffHandler` if it may grow. Capping backoff at 30–60 seconds resolves most cases.
- **Ordering is not a contract and failures are frequent → non-blocking.** Payment notifications, search index updates, third-party API calls: anything that only needs "eventually, once".
- **Both → split the topics.** Mixing order-sensitive and order-insensitive events on one topic means doing neither well.

## 6. Things that slip through even when configured

### 6.1 Six fatal exceptions are never retried

`DefaultErrorHandler` treats the following as **non-retryable (fatal)** and goes to the recoverer on the first failure.

`DeserializationException`, `MessageConversionException`, `ConversionException`, `MethodArgumentResolutionException`, `NoSuchMethodException`, `ClassCastException`

Those will not resolve on a retry, so the list is reasonable. What people forget is that `ClassCastException` is on it. A `ClassCastException` caused by a wrong listener parameter type goes straight to the DLT with no retry. If you dig through the DLT and find the cause is a type mismatch in deployed code, this is why.

To exclude your own permanent failures from retries, register them.

```java
handler.addNotRetryableExceptions(OrderAlreadyCancelledException.class);
```

### 6.2 Exceptions extending Error bypass the error handler entirely

`DefaultErrorHandler` only handles `RuntimeException` descendants. An exception extending `Error` (including a homemade `AssertionError` subclass) never reaches the handler and **terminates the consumer immediately**. Connection closed, no retry, no recovery.

Worse, the result looks like "the application is up but that consumer is dead". Health checks pass and lag quietly grows. When you write an exception class, check that it extends `RuntimeException`, not `Error`.

### 6.3 When the DLT has fewer partitions than the source

The default destination of `DeadLetterPublishingRecoverer` is `<source-topic>-dlt` on **the same partition number**. If the DLT has three partitions and the source has twelve, nine of them do not exist.

Since Spring for Apache Kafka 2.7 the recoverer checks whether the partition exists before publishing and, if not, **logs a WARN and lets the producer choose** (`verifyPartition`, on by default). So it no longer fails. What you get instead is a broken correspondence between DLT and source partitions, and a warning per record. If you want a one-to-one mapping, create the DLT with the same partition count; if you do not care, set the resolver explicitly.

```java
new DeadLetterPublishingRecoverer(template,
        (record, ex) -> new TopicPartition(record.topic() + "-dlt", -1));   // -1 = let the producer decide
```

Retry topics have the same issue; there it is solved with `DeadLetterPublishingRecovererFactory.setPartitionResolver((cr, nextTopic) -> null)`.

Also note that the default DLT suffix changed from `.DLT` to `-dlt` in 3.3. An application coming up from 3.2 or earlier **starts writing to a different topic** without touching any configuration.

### 6.4 With batch listeners, nothing is automatic

In a batch listener a single failing record still delivers the whole batch to the listener, so the framework has no way to know which one failed. You have to tell it.

```java
@KafkaListener(id = "batch-deser", topics = "orders", containerFactory = "batchFactory")
public void listen(List<ConsumerRecord<String, OrderEvent>> records) {
    for (int i = 0; i < records.size(); i++) {
        var record = records.get(i);
        if (record.value() == null) {                 // left behind by ErrorHandlingDeserializer
            throw new BatchListenerFailedException("Deserialization", record);
        }
        try {
            process(record.value());
        } catch (Exception e) {
            throw new BatchListenerFailedException("Processing", e, i);
        }
    }
}
```

With `BatchListenerFailedException` the container **commits up to that index** and retries from the failed record. Once retries are exhausted, **only the failed record** goes to the DLT and the rest continue. Throwing a plain exception makes the whole batch the retry unit.

What happens if you skip the `null` check? A record whose `value()` is `null` reaches `process(null)`, throws a `NullPointerException`, and the cause is recorded as an NPE rather than a `DeserializationException`. When you are investigating the DLT, the real cause is gone.

## 7. What changed in Spring for Apache Kafka 4.x

Here is the version-by-version summary, with GA dates and Kafka client versions.

### 7.1 4.0 — Spring Retry is gone (2025-11-18, kafka-clients 4.1.1)

The biggest change is a dependency. **Spring Retry is no longer a dependency**; retries use Spring Framework 7's core `BackOff` (`org.springframework.util.backoff`). This is a source-incompatible change.

```java
// 3.x
@RetryableTopic(attempts = "5", backoff = @Backoff(delay = 2000, multiplier = 2))
// 4.x
@RetryableTopic(attempts = "5", backOff = @BackOff(delay = 2000, multiplier = 2))
```

- The annotation is `@BackOff` (not `@Backoff`), and `@RetryableTopic`'s attribute is `backOff`. One capital letter.
- String attributes accept `Duration` formats (`"2s"`, `"500ms"`) and support SpEL and property placeholders (`delayString = "${order.retry.delay}"`).
- `RetryTopicConfigurationBuilder.uniformRandomBackoff()` is deprecated in favor of jitter.
- `BinaryExceptionClassifier` → `ExceptionMatcher`.
- `RetryingDeserializer`'s `RecoveryCallback` now receives a `RetryException` (exception plus attempt count).
- Jackson 3 (`tools.jackson`) is supported. `JsonSerializer`/`JsonDeserializer` give way to `JacksonJsonSerializer`/`JacksonJsonDeserializer`, and the Jackson 2 classes are deprecated.

Because `spring-kafka` no longer pulls in `spring-retry`, any `RetryTemplate` in your own code needs to move to the Framework 7 API as well.

### 7.2 4.1 — one topic for the same interval (2026-06-09, kafka-clients 4.2.1)

`@RetryableTopic` already defaulted to `SINGLE_TOPIC` from 3.2, but `RetryTopicConfigurationBuilder` (the programmatic path) defaulted to `MULTIPLE_TOPICS`. From 4.1 both default to `SINGLE_TOPIC`.

In production this shows up as **renamed topics**. If you configured a fixed two-second interval with five attempts through the builder, 3.x produced `-retry-0`, `-retry-1` … (fixed intervals suffix with the index, not the delay), while 4.1 produces a single `-retry`. On upgrade, drain the existing retry topics first; otherwise the new code does not subscribe to the old topics and the messages inside are quietly abandoned.

This release also fixes retry behavior for asynchronous (suspend) listeners. On 4.1.0-M2/RC1, a `suspend @KafkaListener` with `DefaultErrorHandler` **redelivered the same failing record without bound** after retries were exhausted, and with a `DeadLetterPublishingRecoverer` in place it published a DLT copy every cycle (spring-kafka #4465). Fixed in 4.1.0 GA.

### 7.3 4.2 — a handle for failing recovery (2026-11-19, kafka-clients 4.4.0)

The most welcome addition in practice is `maxRecoveryFailures` on `DefaultErrorHandler`. When the recoverer keeps throwing (the DLT topic is missing, or permissions are wrong), the record is no longer redelivered forever; after the nth failure it logs at ERROR and moves on. The default is "no limit", so you have to turn it on.

```java
handler.setMaxRecoveryFailures(3);
```

The DLT partition existence check now also covers batch recovery, and `awaitAsyncResultsOnStop` lets a container wait for in-flight async listener results before committing offsets at shutdown.

Security patches touch this area too. 4.1.1 and 4.0.7 fixed **missing header validation in `DeadLetterPublishingRecovererFactory` that could drive a poison-pill loop** (CVE-2026-59317), and 4.1.0 fixed **forged `retry_topic-attempts` headers that could subvert retry routing and backoff** (CVE-2026-41727). If your DLT and retry topics accept messages from any external path, those versions are the floor.

## 8. KIP-848 does not turn on by upgrading the cluster

Kafka 4.0 (GA 2025-03-18) made KIP-848 generally available: broker-driven target assignments moving incrementally through heartbeats, instead of the stop-the-world JoinGroup/SyncGroup barrier.

The most common misunderstanding is here. **Upgrading the broker to 4.0 does not move your groups.**

- The broker default did change: `group.coordinator.rebalance.protocols` went from `[classic]` to `[classic, consumer]`, so the cluster is ready to accept the new protocol.
- The client default did not. `ConsumerConfig.DEFAULT_GROUP_PROTOCOL` is still `classic`. Unless the application says otherwise, the group does exactly what it did in 2019.

Turning it on is one line.

```yaml
spring:
  kafka:
    consumer:
      properties:
        "[group.protocol]": consumer
```

Know what changes after that.

- **Three client settings are ignored.** `heartbeat.interval.ms`, `session.timeout.ms`, and `partition.assignment.strategy` are not supported under the new protocol. Heartbeat and session are decided by the broker (`group.consumer.heartbeat.interval.ms`, 5000ms by default; `group.consumer.session.timeout.ms`, 45000ms by default), and assignment by the broker's `group.consumer.assignors` (default `uniform,range`).
- **Custom assignors do not work.** If you set `spring.kafka.consumer.partition-assignment-strategy`, it is ignored with a warning. To change the assignor, choose a broker-side one with `group.remote.assignor`, or stay on `group.protocol=classic`.
- **`onPartitionsAssigned` is called more than once.** Incremental rebalancing can call it several times with smaller partition sets. Initialization code that assumes "one rebalance, one callback" (say, resetting a whole cache) breaks here.
- **Against a broker that does not support it, the client fails immediately.** You get an `UnsupportedVersionException` with a message telling you to set `group.protocol=classic`. Upgrade the broker first, the application later.

There is one overlap with retry design. **Under KIP-848 a member that holds on to its partitions too long is still fenced.** A member that fails to hand over its partitions during a rebalance is removed after `rebalance.timeout.ms` (= `max.poll.interval.ms`) with `failed to transition from epoch N`. So the backoff budget problem from section 3 does not disappear when you change protocols. It just shows up later, because rebalances are rarer.

```mermaid
flowchart TB
  Q["Upgrade to a Kafka 4.x cluster"] --> B["broker default<br/>group.coordinator.rebalance.protocols = classic, consumer"]
  B --> C{"did the application set<br/>group.protocol?"}
  C -->|"no (classic default)"| K["JoinGroup / SyncGroup<br/>unchanged"]
  C -->|"consumer"| N["broker-driven incremental assignment<br/>session, heartbeat, assignor come from the broker"]
  N --> L{"handed partitions over in time?"}
  L -->|"no"| F["fenced after rebalance.timeout.ms<br/>failed to transition from epoch"]
  L -->|"yes"| OK["other partitions unaffected"]
  K --> OLD["stop-the-world rebalance<br/>whole group pauses"]
```

## 9. Operations: a DLT is a work queue, not a bin

Create a DLT and leave it alone, and in six months it is a topic nobody opens. Build **the path that reads it and puts records back** from day one.

### 9.1 What the DLT headers tell you

The headers Spring adds to a DLT record:

| Header | Content |
|---|---|
| `kafka_dlt-original-topic` | source topic |
| `kafka_dlt-original-partition` / `-offset` | source position |
| `kafka_dlt-original-timestamp` / `-timestamp-type` | source time |
| `kafka_dlt-original-consumer-group` | the group whose listener failed |
| `kafka_dlt-exception-fqcn` / `-cause-fqcn` | exception classes (often `ListenerExecutionFailedException` and its cause) |
| `kafka_dlt-exception-message` | exception message |
| `kafka_dlt-exception-stacktrace` | full stack trace |

**There is no attempt count.** People expect one and there is none. Blocking attempt counts live in `kafka_deliveryAttempt` (when the container's `deliveryAttemptHeader` is on); non-blocking counts live in `retry_topic-attempts`. To keep the count on the DLT record you must add it yourself with a headers function.

The stack trace header is several kilobytes. A record that fails repeatedly keeps growing it. `stripPreviousExceptionHeaders` (true by default) drops older exception headers, and `appendOriginalHeaders` accumulates the origin. That is why the topic's `max.message.bytes` and the producer's `max.request.size` matter here.

### 9.2 Rules for replaying

```mermaid
flowchart TB
  A["DLT record"] --> B["classify the cause<br/>cause-fqcn + message"]
  B --> C{"can it be fixed?"}
  C -->|"code bug"| D["deploy the fix, then replay"]
  C -->|"bad data"| E["owner corrects the source data"]
  C -->|"external outage"| F["confirm recovery, then replay"]
  D --> G["replay tool<br/>publish back to the source topic"]
  E --> G
  F --> G
  G --> H["absorb duplicates with an idempotency key"]
  H --> I["record the result, commit the DLT offset"]
```

Rules for the replay itself:

- **Publish back to the source topic.** Do not process from the DLT directly. Going through the source topic reuses the normal path, ordering, and monitoring.
- **Preserve the key.** The same key lands on the same partition; lose the key in the DLT and you lose ordering too.
- **Assume idempotency.** The failed record may in fact have **partly succeeded** (the DB committed, only the response failed). Treat replay as at-least-once and absorb duplicates with a business key or an [idempotency key](/en/posts/idempotency-key-design/).
- **Break the loop.** If a DLT record fails and goes back to the DLT, that is a cycle. The DLT consumer's failure should go to separate storage (object storage, a different topic), not to the DLT, and a replay counter in the header should cap attempts.
- **Replays are auditable actions.** If you do not record who injected which record when, nobody can explain two months later why the same record was processed twice.

### 9.3 What to make into metrics

Retries belong in **numbers, not logs**.

- **Attempt distribution.** Most retries should succeed on the first attempt. A spike at nine attempts is not a transient fault; it is a structural one.
- **DLT inflow and cause mix.** Group by `cause-fqcn` and most of it lands in one or two classes. That is your next bug.
- **Retry duration against consumer lag.** If lag climbs as backoff grows, blocking retries are parking the partition.
- **Rebalance frequency.** Periodic `Membership in group ... has been lost` means it is time to redo the budget in section 3.1.

## 10. Wrapping up: decide in order

1. **Wrap the deserializer first.** Without `ErrorHandlingDeserializer`, no retry setting survives a poison pill. Add `DelegatingByTypeSerializer` to the DLT template.
2. **Decide whether ordering is a contract.** If it is, blocking; if not, non-blocking. Everything else follows from this.
3. **For blocking, keep total backoff inside `max.poll.interval.ms`** and add `ContainerPausingBackOffHandler` when it grows. An uncapped exponential backoff is a rebalance generator by design.
4. **For non-blocking, distrust the defaults.** `attempts = 3` is usually too few, and topic names changed in 4.1. Set `groupId` and the template name explicitly.
5. **Ship the DLT reader in the same sprint.** Header preservation, replay to source, idempotency, replay audit. A DLT is not a failure store; it is **a list of work not yet done**.
6. **Treat the cluster version and the client settings separately.** Running Kafka 4.x does not mean KIP-848 is on. And changing the protocol does not change the `max.poll.interval.ms` budget.

The hard part of retry design is not picking a count and an interval. It is **encoding "is this failure worth retrying" in code.** Without that split, retries only delay the outage and add log volume. With it, the retry count is just a number you can tune.
