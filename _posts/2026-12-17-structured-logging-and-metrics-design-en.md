---
layout: post
title: "Structured Logging and Metrics in Practice: JSON Logs, PII Masking, AsyncAppender, and Cardinality"
summary: "Spring Boot 4 ECS structured logging, layered PII masking, AsyncAppender drop defaults, MDC propagation, and Prometheus cardinality, histograms, and exemplars."
image: /img/og/structured-logging-and-metrics-design-en.png
image_alt: "Structured Logging and Metrics in Practice: JSON Logs, PII Masking, AsyncAppender, and Cardinality"
category: Dev
lang: en
ref: structured-logging-and-metrics-design
permalink: /en/posts/structured-logging-and-metrics-design/
---

<dl class="facts">
  <div><dt>Output format</dt><dd>ECS</dd></div>
  <div><dt>Queue size</dt><dd>256</dd></div>
  <div><dt>Drop threshold</dt><dd>20%</dd></div>
  <div><dt>Flush budget</dt><dd>1s</dd></div>
</dl>

## "We can't find the order in the logs"

At two in the morning, an alert said the p99 of the payment API had passed four seconds. The first message the on-call engineer posted was this:

> I searched for order `A8F2-1043` and got zero hits. Are we not logging at all?

We were logging. Like this:

```text
2026-12-17 02:11:07.421  INFO 7712 --- [http-nio-8080-exec-4] c.e.order.PaymentService : payment approved orderId=A8F2-1043 amount=12900
```

Readable enough for a human. But a search for `orderId:A8F2-1043` in the log system returns nothing, because `orderId` is part of the message string, not a field. Two more things surfaced that same night.

1. **A card number was logged in the clear.** The failure path dumped the whole payment-gateway response body, PAN included. Nobody saw it until a screen was shared during the incident call.
2. **Days later, metrics took Prometheus down.** Someone wanted per-order latency, so `orderId` went into a Timer tag. Series count passed two million in a day and scrapes started timing out. The metrics died before the logs could.

All three incidents come down to one thing: **we designed logs and metrics as something we write, not as something we will later search and aggregate.** This post covers the four places that decision lives — format (structure), content (masking), path (async), and aggregation (cardinality) — on Spring Boot 4, Micrometer, and Logback.

For connecting this to traces, see [OpenTelemetry distributed tracing in practice](/en/posts/opentelemetry-distributed-tracing-design/); for context across async boundaries, [Spring Boot 4 virtual threads](/en/posts/spring-boot-4-virtual-threads/); for losing logs at shutdown, [Graceful shutdown in practice](/en/posts/graceful-shutdown-design/); for the probes behind those alerts, [Kubernetes probes and resource limits](/en/posts/k8s-probes-and-resources-design/); and for the trace ID on error responses, [RFC 9457 Problem Details](/en/posts/spring-boot-error-handling-problem-details/).

## 1. Structured logging — the part three properties finish

### 1.1 Built into Boot 4

Spring Boot 4 makes structured logging a framework feature. No extra encoder library; properties alone produce JSON output.

```properties
spring.application.name=order-service
logging.structured.format.console=ecs
logging.structured.format.file=ecs
```

Three formats ship built in.

| Format | id | Notes |
|---|---|---|
| Elastic Common Schema | `ecs` | Field names and nesting follow ECS 8.11. Best for Elastic and OpenSearch ingestion |
| Logstash | `logstash` | Flat keys: `@timestamp`, `@version`, `logger_name`, `level_value`. Compatible with older pipelines |
| Graylog GELF | `gelf` | Underscore-prefixed keys such as `short_message` and `_process_pid`. For Graylog |

With `ecs`, a line becomes this.

```json
{"@timestamp":"2026-12-17T02:11:07.421138Z","log":{"level":"INFO","logger":"com.example.order.PaymentService"},"process":{"pid":7712,"thread":{"name":"http-nio-8080-exec-4"}},"service":{"name":"order-service"},"message":"payment approved","orderId":"A8F2-1043","ecs":{"version":"8.11"}}
```

One note if you already use `logstash-logback-encoder`: check the version. **The 9.0 line requires Jackson 3 (`tools.jackson.core`)**, while 8.x and earlier target Jackson 2. Spring Boot 4 uses Jackson 3, so 8.x fails at encoder initialization with class conflicts. If the built-in formats cover your case, dropping the dependency is simpler.

### 1.2 What becomes a field, and what does not

Only two inputs become JSON fields in the ECS output.

- **MDC** — `MDC.put("orderId", id)`. Every key-value pair lands as a top-level field.
- **The SLF4J fluent API** — `log.atInfo().addKeyValue("orderId", id).log("payment approved")`.

```java
try (var ignored = MDC.putCloseable("orderId", orderId)) {
    log.atInfo()
       .addKeyValue("amount", amount)
       .addKeyValue("pg", "toss")
       .log("payment approved");
}
```

Conversely, **`orderId=...` written inside the message string is not structured.** The formatter receives the message as a string, so `log.info("payment approved orderId=" + id)` leaves it all inside `message`. That is exactly the first incident. Switching the format to JSON changes nothing while the call sites stay the same. **The cost of structured logging is not the property; it is editing the call sites.**

So migrate in two steps. First turn on the format so the pipeline accepts JSON. Then decide the list of values you actually search by — order ID, member identifier, request ID, tenant, state transitions — and move only those to MDC or the fluent API. Trying to fix every log line never finishes; a search list usually narrows the work to thirty or fifty call sites.

### 1.3 MDC values are all Strings — and the type collision

The second trap is types. MDC is a `Map<String, String>`, so every value is a string. ECS has fields that must be numbers, and using those names as MDC keys breaks the spec.

- `url.port` is a `long` in ECS. Through MDC it becomes `"url.port":"8080"`, which collides with Elastic mappings.
- The same happens to `http.response.status_code`, `source.port`, and other numeric fields.

This is a known, still-open issue (spring-boot #49270, "ECS structured logging logs some ECS fields with incorrect types", open as of December 2026). Three practical responses.

1. **Do not use reserved ECS field names as MDC keys.** Use your own namespace, `app.server.port` instead of `url.port`. Cheapest and safest.
2. **Fill ECS fields through the official properties** such as `logging.structured.ecs.service.*`. That removes most reasons to hand-build numeric fields.
3. If you truly need the ECS field, extend `StructuredLogFormatter` (with an `ILoggingEvent` generic under Logback) or `JsonWriterStructuredLogFormatter` to serialize it as a number.

### 1.4 Adjusting fields — exclude, rename, add

When your ingestion target expects different names, adjust without touching XML.

| Property | What it does | Example |
|---|---|---|
| `logging.structured.json.include` / `exclude` | Filter specific paths | `exclude=log.level` |
| `logging.structured.json.rename` | Rename a member | `rename.process.id=procid` |
| `logging.structured.json.add` | Add a fixed member | `add.corpname=mycorp` |

```properties
logging.structured.json.exclude=log.level
logging.structured.json.rename.process.id=procid
logging.structured.json.add.corpname=mycorp
logging.structured.ecs.service.name=order-service
logging.structured.ecs.service.version=4.2.0
logging.structured.ecs.service.environment=production
logging.structured.ecs.service.node-name=order-7d9f
```

`ecs.service.name` defaults to `spring.application.name`, and `version` to `spring.application.version`. For more complex changes, implement `StructuredLoggingJsonMembersCustomizer` and register it with `logging.structured.json.customizer`.

### 1.5 Stack traces are a cost

When an exception is logged, the whole stack trace goes into a JSON string. A hundred-frame exception at tens per second costs more in storage and parser time than the message itself. Boot 4 tunes this with properties.

| Property | Values | Purpose |
|---|---|---|
| `logging.structured.json.stacktrace.root` | `first` / `last` | Whether the cause comes first (`last` is the Java default) |
| `logging.structured.json.stacktrace.max-length` | characters | Maximum length of the field |
| `logging.structured.json.stacktrace.max-throwable-depth` | frames | Limit including common and suppressed frames |
| `logging.structured.json.stacktrace.include-common-frames` | `true` / `false` | Keep frames like `java.base` |
| `logging.structured.json.stacktrace.include-hashes` | `true` / `false` | Add a stack trace hash field |

`include-hashes` is the practically useful one. The same exception from the same code path hashes the same, so you can group by hash and count "exception groups new since this deploy". It is far cheaper than comparing full strings and gives per-group counts on a dashboard. Keeping only the hash loses the original text, though, so **store originals on a sampled path (a file or a low-retention bucket) and aggregate by hash**. To replace the printer itself, implement `StackTracePrinter` and set `logging.structured.json.stacktrace.printer`; use `logging-system` to fall back to the logging system's own output.

### 1.6 What gets silently ignored with a custom logback-spring.xml

Defining appenders yourself in `logback-spring.xml` **replaces** Boot's default configuration. If you leave `<encoder>` as a `PatternLayout`, the `logging.structured.format.*` properties do nothing. No error, no warning. To keep structured output, swap the encoder and pass the system property through.

```xml
<appender name="CONSOLE" class="ch.qos.logback.core.ConsoleAppender">
  <encoder class="org.springframework.boot.logging.logback.StructuredLogEncoder">
    <format>${CONSOLE_LOG_STRUCTURED_FORMAT}</format>
    <charset>${CONSOLE_LOG_CHARSET}</charset>
  </encoder>
</appender>
```

Boot maps `logging.structured.format.console` and `file` to the `CONSOLE_LOG_STRUCTURED_FORMAT` and `FILE_LOG_STRUCTURED_FORMAT` system properties. If your custom config does not use them, the format is empty and you may emit blank lines instead of JSON. When you insert an AsyncAppender, the same encoder goes on the child appender.

### 1.7 Changing log levels without a restart

"This package at DEBUG for five minutes" has to work without a deploy. Actuator's `loggers` endpoint does it.

```bash
curl -X POST http://localhost:8080/actuator/loggers/com.example.order \
  -H 'Content-Type: application/json' \
  -d '{"configuredLevel":"DEBUG"}'
```

To raise and lower several loggers at once, use `logging.group`. Boot predefines `web` and `sql`.

```properties
logging.group.payment=com.example.order.payment,com.example.pg.client
logging.level.payment=debug
```

Two cautions. First, this endpoint **changes log levels**, so do not expose it publicly (internal network, authentication required). Second, DEBUG multiplies the log volume on that path by tens, which starts the AsyncAppender drops from section 3. When you raise a level, watch the queue and drop metrics with it.

```mermaid
flowchart TD
  A["Log call<br/>MDC or fluent API"] --> B["StructuredLogFormatter<br/>ecs, logstash, gelf"]
  B --> C["One line of JSON on stdout"]
  C --> D["Collector<br/>Fluent Bit, Vector, OTel Collector"]
  D --> E["Parse and re-check masking"]
  E --> F["Store and search"]
  A -.->|"key=value inside the message"| G["Stays in the message field<br/>and is never searchable"]
```

## 2. PII and secrets — where masking belongs

### 2.1 Why regex masking alone leaks

Masking in the log pipeline with regular expressions is common and not wrong, but on its own it leaks in three places.

1. **Format variants.** Catching `1234-5678-9012-3456`, `1234 5678 9012 3456`, and `1234567890123456` takes several patterns, and full-width characters or URL encoding slip past one of them.
2. **Stack traces and exception messages.** Mask the message but leave the `throwable` string alone, and the moment a gateway response body rides up in an exception message, the card number is back. `%ex` and the structured exception field must go through the same masking path.
3. **Cost and ReDoS.** Running a complex regex over every line kills collector CPU first, and a pattern with heavy backtracking can stall the pipeline on a single input.

### 2.2 The principle — mask before it becomes a log

There is one direction. **Mask where the value is created, not in the pipeline.** The answers on the Spring Boot issue point the same way: rather than erasing with regex in the log backend, make `toString()` stop emitting the sensitive value in the first place.

```java
public record CardNumber(String value) {

    @Override
    public String toString() {
        return "CardNumber(**** **** **** " + value.substring(value.length() - 4) + ")";
    }
}
```

Now if someone writes `log.info("card={}", card)` by mistake, the original never leaves. With raw strings, one wrong call site is enough. Where a third-party response cannot be wrapped in a value object, put an adapter in front of logging that converts it to a masked representation and make **never passing the raw object as a log argument** a review rule.

### 2.3 The second layer — masking at the formatter

Framework logs and third-party client logs are territory you cannot fully rewrite. Add a second line there.

| Target | Pattern example | Treatment |
|---|---|---|
| JWT / Bearer token | `Bearer\s+[A-Za-z0-9._-]{20,}`, `eyJ[A-Za-z0-9._-]{10,}` | Keep the first eight characters, mask the rest |
| Authorization / API key header | `(?i)authorization\s*[:=]\s*\S+` / `(?i)x-api-key\s*[:=]\s*\S+` | Mask the whole value |
| URL credentials | `://[^:/\s]+:[^@/\s]+@` | Mask the password segment |
| Card number (PAN) | 13–19 digits with separators, Luhn-valid | Mask the middle |
| National ID (KR) | `\d{6}-?[1-4]\d{6}` | Mask the trailing digits |
| DB connection string | `(?i)password=[^;&\s]+` / `(?i)pwd=[^;&\s]+` | Mask the value |

Two implementation points. One is a Logback `MessageConverter` subclass that masks in `convert()` (applies to both pattern layouts and structured encoders); the other is `StructuredLoggingJsonMembersCustomizer` that removes members from the JSON. The first covers the message string, the second covers the field level. **Install both and prove with a test that stack traces are masked too.** A test that deliberately throws an exception containing a card number keeps this layer from quietly switching off.

### 2.4 In containers, do not tail files

Rolling logs to a file and tailing them from a sidecar adds a component to operate. You have to handle rotation, inode replacement, and loss during pod termination separately, and an app can fill the node disk. The standard is **one line of JSON on stdout**. A node-level collector (Fluent Bit, Vector, OTel Collector) reads it and forwards it, and masking re-validation happens in that pipeline.

Order matters. **Mask in the application before export, then verify again in the collector.** Trusting only collector rules means the day those rules change, originals land in storage; trusting only the app misses framework logs. A counter at the end of the pipeline that counts PAN and JWT pattern hits lets you alert the moment masking is bypassed.

```mermaid
flowchart TD
  A["Value creation<br/>value object toString masks"] --> B["Log call<br/>raw object never passed"]
  B --> C["Formatter and converter<br/>regex second pass"]
  C --> D["Stack traces and exception fields<br/>same masking path"]
  D --> E["Collector pipeline<br/>pattern re-check"]
  E --> F["Store and query"]
  E -.->|"not zero hits"| G["Alert"]
```

## 3. AsyncAppender — what you gain and quietly lose

### 3.1 Why turn it on, and what it costs

Log I/O happens on the request thread. If the disk is slow or the collector path is blocked, the request stalls at the moment it logs. `AsyncAppender` puts events on a queue and lets a worker thread write them, moving that latency off the request path. In exchange it is an appender built on the assumption of **loss**.

| Property | Default | Meaning |
|---|---|---|
| `queueSize` | **256** | Capacity of the `BlockingQueue` in events |
| `discardingThreshold` | **20%** of the queue (51 of 256) | Below this remaining capacity, drop `TRACE`, `DEBUG`, and `INFO`, keeping `WARN` and `ERROR`. `0` keeps everything |
| `neverBlock` | **false** | When the queue is full, the application thread blocks. `true` drops the message instead |
| `includeCallerData` | **false** | Skip class, method, and line extraction (stack walking) |
| `maxFlushTime` | **1000ms** | Flush wait on shutdown. `0` waits for everything |

Understand exactly what `neverBlock=false` does. When the queue fills, the application thread **stops until space frees up.** Under load, asynchronous logging becomes pseudo-synchronous. That is designed behaviour: no loss, at the cost of latency.

### 3.2 Where loss actually hurts

The problem is that `discardingThreshold` drops **by level only**. If your audit logs — payment state transitions, permission changes, deletion requests — are `INFO`, then under load exactly those disappear first. An incident with no audit trail is the worst combination.

Two ways out.

- **Split audit logs onto their own appender.** Do not put those events on the dropping AsyncAppender; send them to a synchronous appender (a separate file or a separate topic). It can be slower, so pick the audit set minimally.
- **Give the audit logger an appender with `discardingThreshold=0`,** on its own logger. Raising levels distorts meaning, so a separate logger is better.

Whichever you choose, **observe the drops**. Logback does not expose drop counts by default, so either wrap the `Appender` to count threshold entry and drops, or expose queue depth as a gauge. Knowing the moment the drop counter moves is far cheaper than figuring out post hoc why logs are missing.

### 3.3 Size the queue by bursts, not throughput

256 is small. In a service with 200 application threads, a burst of thousands per second fills the queue in milliseconds. Size the queue as `log rate × time the worker may be blocked`. At 2,000 events per second with 200ms of collector latency, you need at least 400 slots; doubling for headroom puts you at 800–1,000.

A bigger queue costs heap. Each event holds the message, MDC, and any exception, so a 10,000-slot queue can hold tens of megabytes. Heap pressure turning into OOM is covered in [JVM memory and GC tuning](/en/posts/jvm-gc-memory-tuning-design/). **Size the queue and the heap budget together.**

### 3.4 MDC and trace IDs do not cross threads by themselves

`AsyncAppender` copies the MDC itself (the event carries an MDC snapshot from creation time). The problem is one step earlier: **where your application hands work to another thread.**

- Work passed to `@Async` runs on a new thread whose MDC is empty.
- Virtual threads are created per request, so `ThreadLocal`-backed MDC does not follow automatically.
- Reactor chains hop between scheduler threads and lose the context.

From Spring Boot 4.1 you can enable context propagation at the `@Async` executor boundary with `spring.task.execution.propagate-context=true`. Earlier, or for finer control, attach Micrometer Context Propagation's `ContextPropagatingTaskDecorator` to the executor.

```java
@Bean
TaskDecorator loggingContextDecorator() {
    return new ContextPropagatingTaskDecorator();
}
```

Without this, logs from async work carry no `traceId` or `tenantId`, and you can never tell which request produced them. Propagation rules on the tracing side are in [OpenTelemetry distributed tracing in practice](/en/posts/opentelemetry-distributed-tracing-design/); virtual-thread pitfalls are in [Spring Boot 4 virtual threads](/en/posts/spring-boot-4-virtual-threads/).

### 3.5 Where the last logs vanish at shutdown

`maxFlushTime` is the flush budget at shutdown. Events not processed within 1,000ms are discarded. And shutdown is exactly when **the most important logs appear** — shutdown reason, in-flight requests, connection cleanup failures. Losing those restarts the next investigation from scratch.

The order has to fit the shutdown budget: SIGTERM → stop accepting traffic → finish in-flight requests → stop the logger context (flush) → exit. Kubernetes sends SIGKILL when `terminationGracePeriodSeconds` runs out, so the flush has to fit inside that budget. See [Graceful shutdown in practice](/en/posts/graceful-shutdown-design/) for the sequencing and the arithmetic.

```mermaid
flowchart TD
  A["Application thread"] --> B{"Queue remaining above 20%?"}
  B -->|"yes"| C["Enqueue"]
  B -->|"no"| D{"Level WARN or ERROR?"}
  D -->|"yes"| C
  D -->|"no"| E["Drop TRACE, DEBUG, INFO"]
  C --> F["Worker thread writes"]
  F --> G["Console and file appender"]
  C --> H{"Queue full?"}
  H -->|"neverBlock=false"| I["Application thread blocks"]
  H -->|"neverBlock=true"| E
```

## 4. Metrics — where one tag becomes millions of series

### 4.1 A tag is a time series, not a dimension

One metric name plus one tag combination is one time series. Put `uri=/orders/A8F2-1043` on `http.server.requests` and you get a series per order. At 100,000 orders a day that is 100,000 series; add lookup endpoints and you reach millions. Three things then fail in order.

1. **JVM heap** — the Micrometer registry holds Meter objects, so application heap grows first.
2. **Scrapes** — response bodies get large, scrapes time out, and metrics go blank for a while.
3. **The Prometheus TSDB** — head-block memory and cardinality limits kick in, and alerts unrelated to this service start flapping.

The third incident from the opening ran through exactly this sequence.

### 4.2 Three stages — normalize, detect, cap

| Stage | Tool | What it does |
|---|---|---|
| ① Normalize | Templated URIs, categories | Closes the value set: `/orders/{id}`, `outcome=CLIENT_ERROR`, `status=4xx` |
| ② Detect | `HighCardinalityTagsDetector` | Alerts when meters sharing a name exceed a threshold |
| ③ Cap | `MeterFilter.ignoreTags`, `maximumAllowableTags` | Drops tags or limits their count |

`HighCardinalityTagsDetector` counts meters with the same name, which catches unbounded tag growth early.

```java
registry.config().withHighCardinalityTagsDetector(r ->
    new HighCardinalityTagsDetector.Builder(r)
        .threshold(1000)
        .delay(Duration.ofMinutes(5))
        .highCardinalityMeterInfoConsumer(info ->
            log.warn("high cardinality meter name={} count={}", info.getName(), info.getCount()))
        .build());
```

A cap is **a safety net, not a fix.** `maximumAllowableTags` rejects the meter once you cross the line, so the metric quietly disappears from dashboards. The real fix is removing the tag or normalizing the value.

```java
registry.config()
    .meterFilter(MeterFilter.ignoreTags("userId", "requestId", "traceId"))
    .meterFilter(MeterFilter.maximumAllowableTags(
        "http.server.requests", "uri", 100, MeterFilter.deny()));
```

Normalization matters most in HTTP instrumentation. Spring's Observation uses **templated paths** (`/orders/{id}`) by default, but custom filters or proxied routes sometimes leak the expanded URI. Where you add tags yourself, never put the raw path in `uri`, and never use user input as a tag value.

When a high-cardinality value is genuinely needed, send it through the Observation's **highCardinalityKeyValue** rather than a metric tag. It never becomes a metric tag and goes only to traces and logs.

```java
observation.highCardinalityKeyValue("orderId", orderId);
```

### 4.3 Client-side percentiles do not add up

To graph p95 latency, many teams enable `publishPercentiles(0.95)`. That computes a percentile **per instance** and ships the value. Aggregation is the problem.

- Ten pods each send their own p95. Averaging them in Prometheus gives the average of p95s, not the p95 of all requests.
- With uneven traffic the error grows, and one slow pod's p95 is diluted by the average.
- An alert on "p95 > 500ms" stays quiet while a single pod is badly slow, because the average looks fine.

Metrics for aggregation and alerting need **server-side histograms**.

```java
Timer.builder("order.payment.duration")
     .publishPercentileHistogram()
     .serviceLevelObjectives(Duration.ofMillis(100), Duration.ofMillis(300), Duration.ofMillis(1000))
     .minimumExpectedValue(Duration.ofMillis(1))
     .maximumExpectedValue(Duration.ofSeconds(10))
     .register(registry);
```

`publishPercentileHistogram()` emits Micrometer's bucket set. The default generator yields **276 buckets**, but Micrometer ships only those inside `minimumExpectedValue`–`maximumExpectedValue`. For the timer default range (1ms–1min) that is **73 buckets**. Narrowing the range reduces buckets and adjusts both accuracy and memory.

Prometheus computes with those buckets through `histogram_quantile()`.

```promql
histogram_quantile(0.95,
  sum by (le) (rate(order_payment_duration_seconds_bucket[5m])))
```

The key is to `sum by (le)` across pods first, then compute the quantile. That order is what makes it the overall p95. Adding SLO buckets lets you read "share under 300ms" without a separate calculation.

### 4.4 Exemplars — jump to a trace without adding cardinality

A histogram tells you when it was slow, not which request it was. An exemplar attaches a trace ID to a time series **value**. Because it lives on the value rather than as a label, it does not increase cardinality.

Three conditions.

1. **Scrape in OpenMetrics format.** The Prometheus text format has no exemplars.
2. Tracing must be on, since the current span's `trace_id` and `span_id` are read.
3. On Boot 4.0+, `PrometheusExemplarsAutoConfiguration` wires it automatically.

```text
order_payment_duration_seconds_bucket{le="0.3"} 41.0 # {span_id="9c1f...",trace_id="4b8e..."} 0.284 1765921
```

The scrape must send `Accept: application/openmetrics-text; version=1.0.0`; without that header Boot's Prometheus endpoint answers in plain text. Scope is controlled by `management.tracing.exemplars.include` (`none`, `sampled-traces`, `all`). **Prometheus does not support `all`**, so setting it fails at startup with a configuration exception. `sampled-traces` is the production default.

The payoff shows up during incidents. See a p95 spike in Grafana, click the exemplar at that point, and land on the trace from the same moment. It is the only way to reach "which request" without adding tags.

```mermaid
flowchart TD
  R["Request handling"] --> T["Timer record"]
  T --> P["publishPercentiles<br/>per-pod p95, not aggregable"]
  T --> H["publishPercentileHistogram<br/>73 buckets"]
  H --> Q["histogram_quantile<br/>overall p95"]
  H --> E["Exemplar<br/>trace_id and span_id"]
  E --> X["Jump from spike to trace"]
  P -.->|"average of p95s"| Y["Alert arrives late"]
```

## 5. A table for deciding what goes where

Turning on every tool without deciding what to record leaves logs as noise and metrics as gaps. The shape of the question decides.

| Question | Where | Why |
|---|---|---|
| "How was this order handled?" | Logs (structured fields) | Per-item history; metrics cannot answer for one item |
| "What is the error rate now?" | Metrics | Aggregation and alerting need a closed tag set |
| "Where was this request slow?" | Traces | Span-level breakdown |
| "Was there an auditable change?" | Logs (separate appender) | Different retention and integrity needs |
| "Did new exceptions rise after this deploy?" | Logs (stack hash) | Grouping by hash is cheap |

Do not record the same fact in all three. **Logs are facts, metrics are aggregates, traces are paths.** Mixing the roles brings back all three incidents: make logs aggregate and cardinality explodes, ask metrics about individual items and tags explode, demand full retention from traces and cost explodes.

One `application.yml` for the whole thing.

```yaml
spring:
  application:
    name: order-service
  task:
    execution:
      propagate-context: true      # Boot 4.1+

logging:
  structured:
    format:
      console: ecs
      file: ecs
    ecs:
      service:
        environment: production
    json:
      stacktrace:
        root: first
        max-throwable-depth: 30
        include-common-frames: false
        include-hashes: true
  level:
    root: info
    com.example.order: info

management:
  tracing:
    sampling:
      probability: 0.1
    exemplars:
      include: sampled-traces
  endpoints:
    web:
      exposure:
        include: health,info,prometheus,loggers
```

Lower `sampling.probability` reduces traces, and therefore how often exemplars appear. Head sampling alone cannot guarantee a sample at the moment of failure; that needs tail sampling, covered in [OpenTelemetry distributed tracing in practice](/en/posts/opentelemetry-distributed-tracing-design/).

## 6. Wrap-up — a checklist for four layers

- **Format** — turn on `logging.structured.format.console=ecs` and move only the values you search by into MDC or the fluent API. `key=value` in the message string never becomes a field. With a custom `logback-spring.xml`, declare `StructuredLogEncoder` and `${CONSOLE_LOG_STRUCTURED_FORMAT}`.
- **Content** — mask in value object `toString()` first, mask again in a formatter or converter, and route stack traces through the same path. In containers, stdout plus collector re-validation. Keep a counter for masking bypasses.
- **Path** — `AsyncAppender` defaults assume loss (`queueSize` 256, drops `INFO` and below at 20% remaining, blocks when `neverBlock` is false). Separate audit logs, size the queue by burst and heap budget, and fit the shutdown flush inside the budget.
- **Aggregation** — only closed tag sets. Normalize with templated URIs and categories, detect with `HighCardinalityTagsDetector`, and treat `MeterFilter` caps as a net. Export percentiles for alerts as histograms and use `sum by (le)` before `histogram_quantile()`. Connect individual requests through exemplars.

Fix them in that order. Without format, nothing else is searchable; without masking, turning on format makes sensitive data easier to search. And on the first day of structured logs, **look through what is actually being written, once**. The odds that a card number is in there are higher than you think.
