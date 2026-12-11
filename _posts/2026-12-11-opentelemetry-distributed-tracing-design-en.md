---
layout: post
title: "OpenTelemetry Distributed Tracing in Practice: Spring Boot 4, Async & Kafka Propagation, and Tail Sampling"
summary: "The trace is missing exactly when you need it. Spring Boot samples 10% by default, traceId disappears the moment work crosses into @Async, and a Kafka consumer starts a brand-new trace. This covers where the W3C traceparent breaks, what Spring Boot 4.0's OTel starter does and does not do, and how to stop sampling at the head and cut the tail in a Collector instead."
image: /img/og/opentelemetry-distributed-tracing-design-en.png
image_alt: "OpenTelemetry Distributed Tracing in Practice: Spring Boot 4, Async & Kafka Propagation, and Tail Sampling"
category: Dev
lang: en
ref: opentelemetry-distributed-tracing-design
permalink: /en/posts/opentelemetry-distributed-tracing-design/
---

<dl class="facts">
  <div><dt>default sampling</dt><dd>10<small>%</small></dd></div>
  <div><dt>traceparent</dt><dd>55<small>chars</small></dd></div>
  <div><dt>Kafka propagation</dt><dd>off</dd></div>
  <div><dt>tail decision wait</dt><dd>30<small>s</small></dd></div>
</dl>

## "The trace is only missing on the days it matters"

It is 2am and you open the tracing backend. Last 30 minutes, the service that paged. You get one of two results: nothing at all, or **only the requests that succeeded**.

The first is sampling. Spring Boot's `management.tracing.sampling.probability` defaults to `0.1`, so one request in ten is stored. The second is arithmetic. On a system with a 1% error rate and 10% sampling, the 100 requests stored out of every 1,000 contain one error on average — and there is no reason it is the order you are chasing. **Ratio sampling drops errors at exactly the same rate as successes.**

Two more problems stack on top. The moment work moves into `@Async`, the traceId disappears from the logs. Cross a Kafka topic and the consumer starts a completely new trace. All three are one-line fixes, and the line is missing because a default is off (propagation) or on (10% sampling).

This post starts from what W3C Trace Context actually carries, goes through what Spring Boot 4.0's new OTel starter automates and what it leaves to you, how to hold context across thread and topic boundaries, and why you should stop sampling at the head and cut the tail in a Collector. Where the official docs and the real behaviour differ, I checked the source and the issues and wrote down what I found.

It continues a series. The diagnostic order here extends the one in [Timeouts and connection pools in practice](/en/posts/timeout-and-connection-pool-design/), the shutdown ordering that keeps you from losing the last spans is in [Graceful shutdown in practice](/en/posts/graceful-shutdown-design/), the structure that separates publishing from the request is in [The transactional outbox pattern](/en/posts/transactional-outbox-pattern/), and where traces break on retries and DLTs is in [Kafka consumer retries and DLQ in practice](/en/posts/kafka-consumer-retry-dlq-design/).

## 1. A trace is a contract, not a request

Distributed tracing works not because services trust each other but because **everyone follows the same rule written in one header**. That rule is W3C Trace Context, and the string that actually travels is one line: `traceparent`.

```
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
tracestate:  rojo=1,congo=2
```

`traceparent` is four hyphen-separated fields, and with version `00` it is **exactly 55 characters**. The fixed width matters: the moment a 32-hex trace-id shrinks to 16, another system treats the request as a different trace.

| Field | Length | In the example | Meaning |
|---|---|---|---|
| version | 2 hex | `00` | Currently `00`. `ff` is forbidden |
| trace-id | 32 hex | `4bf92f35…e4736` | 16 bytes. **Never changes** across hops. All-zero forbidden |
| parent-id | 16 hex | `00f067aa0ba902b7` | 8 bytes. **The span id of the caller** |
| trace-flags | 2 hex | `01` | bit0 = sampled. The other six bits are reserved |

The field people misread most is `parent-id`. The name says parent, but it is "the id of the span that called me". So on A → B → C the trace-id stays the same, and the `parent-id` B sends to C is **B's own span id**. The tree is folded into the header.

bit0 of `trace-flags` is the sampling decision: `01` store, `00` drop. The rest are reserved, so you test **`flags & 0x01`**, never the string `00`/`01`.

`tracestate` is a list of vendor-specific opaque key-value pairs. It is comma-separated like `rojo=1,congo=2`, holds at most 32 members, and keys are lowercase. This is **the only field an intermediary may rewrite**, which is why it carries things you want the next hop to know — like a sampling decision or a probability threshold. OpenTelemetry is moving consistent probability sampling into `tracestate`, and the Collector's tail sampling processor can read and rewrite it.

```mermaid
sequenceDiagram
    participant C as client
    participant G as gateway
    participant O as order-service
    participant S as inventory-service
    C->>G: traceparent 00-4bf9…-00f067aa0ba902b7-01
    Note over G: keeps trace_id 4bf9…, issues its own span_id
    G->>O: traceparent 00-4bf9…-7d3e9a1c4b2f8065-01
    O->>O: business span, DB span
    O->>S: traceparent 00-4bf9…-9b1d2f3a4c5e6d70-01
    Note over O,S: trace_id constant, only parent_id changes
    S-->>O: response
    Note over C,S: one request is one trace_id, the tree is rebuilt from parent_id
```

### 1.1 How B3 differs, and how to migrate

B3 is Zipkin's format, and anything that ran Spring Cloud Sleuth is almost certainly B3. Three differences matter.

| | W3C | B3 single | B3 multi |
|---|---|---|---|
| Headers | `traceparent` + `tracestate` | one `b3` header | five `X-B3-*` headers |
| trace-id width | 32 hex, fixed | 16 or 32 hex | same |
| Sampling | trace-flags bit0 | third field of `b3` | `X-B3-Sampled` |
| Debug | no equivalent | `d` | `X-B3-Flags: 1` |
| Standard | W3C Recommendation | de facto | de facto |

Spring Boot is already a hybrid: the defaults are `consume=[w3c, b3, b3-multi]` and `produce=[w3c]`. **Inbound B3 is already understood.** The problem is the other direction. Send only W3C to a service that reads only B3 and the trace stops there. During the transition, produce both.

```yaml
management:
  tracing:
    propagation:
      produce: w3c,b3      # default is w3c alone
      consume: w3c,b3,b3-multi
```

One caveat. A B3 trace-id is 64 bits and may be 16 hex characters, while W3C is a fixed 32. Converting pads the front with zeros. The same trace then shows up as `791aa50f3059ad66` in one log and `0000000000000000791aa50f3059ad66` in the backend. Do not join on the trace_id string mid-migration; carry a business key (order number, request id) alongside. Micrometer issue #417 documents exactly this confusion.

## 2. Spring Boot 4.0: what the starter does and does not do

Spring Boot 4.0 (GA 2025-11-20) introduced `spring-boot-starter-opentelemetry`. That one dependency brings `micrometer-tracing-bridge-otel` (the Observation-to-OTel API adapter), the OTel SDK, the OTLP span exporter, and `micrometer-registry-otlp`. Picking "OpenTelemetry" on start.spring.io gives you this.

Here is the summary. **Traces need an endpoint or they are not exported. Metrics go out even with no endpoint. Logs need an endpoint *and* an appender.** That asymmetry is the most confusing part of 4.0.

| Property | Default | Notes |
|---|---|---|
| `management.opentelemetry.tracing.export.otlp.endpoint` | none | **Full URL**, including `/v1/traces`. No endpoint, no traces |
| `…tracing.export.otlp.transport` | `http` | http/protobuf. `grpc` is an option. HTTP/JSON is unsupported by the SDK |
| `…tracing.export.otlp.compression` | `none` | `gzip` recommended |
| `…tracing.export.otlp.connect-timeout` / `timeout` | 10s / 10s | |
| `…tracing.export.schedule-delay` | 5s | batch interval |
| `…tracing.export.max-batch-size` / `max-queue-size` | 512 / 2048 | **when the queue is full, spans are dropped** |
| `…tracing.export.timeout` | 30s | per export |
| `…tracing.export.include-unsampled` | false | export unsampled spans too |
| `management.tracing.sampling.probability` | `0.1` | head sampling ratio |
| `management.opentelemetry.tracing.sampler` | `parent-based-trace-id-ratio` | **4.1 and later**. Not in 4.0 |
| `management.otlp.metrics.export.url` | null → `localhost:4318/v1/metrics` | metrics use a separate property |

### 2.1 Trap 1 — metrics are exported whether you asked or not

The starter brings `micrometer-registry-otlp`, so an `OtlpMeterRegistry` is auto-configured. The `management.otlp.metrics.export.url` default is null, and when it is null Micrometer's `OtlpConfig.url` falls back to `http://localhost:4318/v1/metrics`. The result: **with no configuration at all, the app POSTs to localhost:4318 every five seconds.**

This is not new in 4.0; it is an old Micrometer default. In 3.x you had to add `micrometer-registry-otlp` yourself, so it stayed hidden. In 4.0 the starter adds it for you, so it surfaces. Upgrade an app that only scrapes Prometheus and you start collecting `Failed to publish metrics to OTLP receiver` in the logs. Requests are fine, so nobody notices.

```yaml
management:
  otlp:
    metrics:
      export:
        enabled: false     # turn it off explicitly if you do not want OTLP metrics
```

### 2.2 Trap 2 — logs have infrastructure but no appender

4.0 auto-configures an OTLP log exporter, and adds `management.opentelemetry.logging.export.otlp.endpoint`. It **does not install an appender in Logback or Log4j2**; the Spring blog says so explicitly. The plumbing is there and nobody pushes logs into it, so you set the endpoint and wonder why nothing arrives.

You need three things: the appender dependency, a `logback-spring.xml`, and a bean that hands the `OpenTelemetry` instance to the appender.

```xml
<!-- src/main/resources/logback-spring.xml -->
<configuration>
    <include resource="org/springframework/boot/logging/logback/base.xml"/>

    <appender name="OTEL"
              class="io.opentelemetry.instrumentation.logback.appender.v1_0.OpenTelemetryAppender"/>

    <root level="INFO">
        <appender-ref ref="CONSOLE"/>
        <appender-ref ref="OTEL"/>
    </root>
</configuration>
```

```java
@Component
class InstallOpenTelemetryAppender implements InitializingBean {

    private final OpenTelemetry openTelemetry;

    InstallOpenTelemetryAppender(OpenTelemetry openTelemetry) {
        this.openTelemetry = openTelemetry;
    }

    @Override
    public void afterPropertiesSet() {
        OpenTelemetryAppender.install(this.openTelemetry);
    }
}
```

The dependency is `io.opentelemetry.instrumentation:opentelemetry-logback-appender-1.0`. As of December 2026 there is no stable release, so it carries `-alpha`. It is the only official path to OTLP logs.

### 2.3 Trap 3 — service.name becomes `unknown_service:java`

With no service name in the OTel resource, the SDK fills in `unknown_service:java`. Every service then looks identical in the backend, and your dashboards and alerts become meaningless. Do not assume `spring.application.name` becomes `service.name`; set it explicitly.

```yaml
management:
  opentelemetry:
    resource-attributes:
      service.name: order-service
      deployment.environment.name: prod
      service.version: ${build.version:local}
```

`OTEL_RESOURCE_ATTRIBUTES` and `OTEL_SERVICE_NAME` are merged too, with configuration properties winning. If your pipeline already injects `service.version`, use that value.

### 2.4 The property names moved between releases

Names changed in every release, so a post written for 3.x will quietly send nothing.

| Version | Change |
|---|---|
| 3.x | no starter. `management.otlp.tracing.endpoint`, full URL |
| 4.0 (2025-11-20) | the starter arrives. Moved to `management.opentelemetry.tracing.export.otlp.endpoint` |
| 4.1 (2026-06) | `management.opentelemetry.tracing.sampler`, `spring.task.execution.propagate-context`, `OTEL_*` env mapping |
| 4.2 (2026-11) | shared `management.opentelemetry.otlp.endpoint` (path appended), `management.observations.conventions=open-telemetry`, configurable MDC keys |

The 4.0 configuration changelog lists `management.otlp.tracing.*` as **replaced** by `management.opentelemetry.tracing.export.otlp.*`. If you kept the old keys through an upgrade, check that they still bind. If they do not, the exporter keeps sending to the default `localhost:4318` without an error. The problem is not that tracing is off — it is that **it is going somewhere else**, which takes much longer to notice.

## 3. Context breaks in exactly four places

"Tracing does not work" almost always means one of these four, and each breaks for a different reason, so a symptom-to-place map makes diagnosis fast.

1. **HTTP outbound** — the client never put the context in a header
2. **Thread boundary** — `@Async`, an executor, virtual threads lose the ThreadLocal
3. **Topic boundary** — Kafka observation is off, so the consumer starts a new trace
4. **Process shutdown** — the JVM exits before the last batch is flushed

```mermaid
flowchart TB
  A["request arrives"] --> B{"traceparent header present?"}
  B -->|"no"| B1["new trace root created"]
  B -->|"yes"| C{"trace-flags bit0 set?"}
  C -->|"no 00"| C1["dropped here too<br/>parent-based sampler"]
  C -->|"yes 01"| D["continues with same trace_id"]
  B1 --> D
  D --> E{"crossing a thread?"}
  E -->|"yes"| F{"propagate-context or TaskDecorator?"}
  F -->|"no"| F1["new root span<br/>no traceId in MDC"]
  F -->|"yes"| G["snapshot restored at submit time"]
  E -->|"no"| G
  G --> H{"crossing Kafka?"}
  H -->|"yes"| I{"observationEnabled?"}
  I -->|"false default"| I1["consumer starts a new trace"]
  I -->|"true"| J["carried in record headers"]
  H -->|"no"| J
  J --> K["next hop, same trace_id"]
  I1 --> L["only linkable by business key"]
```

### 3.1 HTTP outbound — do not `new` a client

Spring Boot wires observation infrastructure into `RestTemplateBuilder`, `RestClient.Builder`, and `WebClient.Builder`. So there is one rule: **inject a builder, never call `new`.**

```java
// context is not attached
var client = new RestClient("https://payment.example.com");

// context is attached
@Service
class PaymentClient {
    private final RestClient client;

    PaymentClient(RestClient.Builder builder) {
        this.client = builder.baseUrl("https://payment.example.com").build();
    }
}
```

A client built with `new` has no ObservationRegistry, so no `traceparent` goes out, and the callee starts a new trace. The symptom is subtle: **your trace shows the payment call span normally, and the payment service's trace exists separately.** Two different trace_ids, no way to join them.

Building `WebClient` yourself with `WebClient.builder()` does the same. Inject the builder and Boot adds the registry and propagation. For third-party SDKs with no builder, wrap calls in a Micrometer `Observation` and attach propagation by hand.

### 3.2 Put the trace_id in the response

The practical value of tracing shows up less on dashboards than **in support**. When a user says "checkout failed", a trace_id in a response header turns a 30-minute hunt into 30 seconds.

```java
@Component
class TraceIdFilter extends OncePerRequestFilter {

    private final Tracer tracer;

    TraceIdFilter(Tracer tracer) {
        this.tracer = tracer;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                                    FilterChain chain) throws ServletException, IOException {
        var context = this.tracer.currentTraceContext().context();
        response.setHeader("X-Trace-Id", context != null ? context.traceId() : "-");
        chain.doFilter(request, response);
    }
}
```

If the frontend records that header in its error screen or console, every ticket arrives with a trace_id attached. Exposing it outside does deserve one thought: decide whether a trace_id reveals anything about your internals. It is a random value, so the risk is low, but write the policy down.

## 4. Thread boundaries: `@Async` and virtual threads

A ThreadLocal is storage attached to a thread. Hand work to another thread and the new one starts with empty ThreadLocals. Tracing keeps context in a ThreadLocal, so inside `@Async` the traceId is gone and the new span has no parent. If your log pattern had `%X{traceId}`, that one field is simply blank.

### 4.1 One property in Boot 4.1

Spring Boot 4.1 added `spring.task.execution.propagate-context`. It defaults to `false`; when you enable it, Boot attaches `ContextPropagatingTaskDecorator` to the auto-configured executor.

```yaml
spring:
  task:
    execution:
      propagate-context: true
```

`ContextPropagatingTaskDecorator` has existed since Spring Framework 6.1. It uses Micrometer Context Propagation's `ContextSnapshot` to **capture the ThreadLocal state when the task is submitted** and restore it on the executing thread, so traceId, spanId, and MDC all travel.

Three ways it silently does nothing. First, without `io.micrometer:context-propagation` on the classpath the property binds but no decorator is registered (the starter brings it in). Second, ThreadLocals you own do not register themselves — you need a `ThreadLocalAccessor` in `ContextRegistry` for them to be in the snapshot. Third, if you declared your own executor bean and switched off Boot's auto-configuration, the property has no effect.

### 4.2 Register the decorator for your own executors

With your own `ThreadPoolTaskExecutor`, or `@Async("customExecutor")`, register a `TaskDecorator` bean and Boot collects it into the executor. From 4.1.1 Boot chains your decorator and the propagation decorator in a `CompositeTaskDecorator`, so both survive.

```java
@Configuration(proxyBeanMethods = false)
class AsyncConfig {

    @Bean
    TaskDecorator contextPropagatingTaskDecorator() {
        return new ContextPropagatingTaskDecorator();
    }

    @Bean("reportExecutor")
    ThreadPoolTaskExecutor reportExecutor(TaskDecorator decorator) {
        var executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(4);
        executor.setMaxPoolSize(8);
        executor.setQueueCapacity(200);
        executor.setTaskDecorator(decorator);
        executor.setThreadNamePrefix("report-");
        return executor;
    }
}
```

### 4.3 Virtual threads have the same problem

Set `spring.threads.virtual.enabled=true` and Boot swaps the application executor for a virtual-thread-based `SimpleAsyncTaskExecutor`. **Virtual threads do not solve context propagation.** A new virtual thread also starts with empty ThreadLocals; all you saved is the cost of parking a platform thread.

The good news is that the decorator still applies at the builder stage for virtual threads (in Boot 4.1's `TaskExecutorConfigurations`, the `SimpleAsyncTaskExecutorBuilder` receives both `virtualThreads(true)` and `taskDecorator(...)`). So `propagate-context: true` works there too.

One thing to keep in mind: you can create hundreds of thousands of virtual threads, so the **per-task snapshot cost** scales with them. For a structure that fires huge numbers of very small tasks, propagation can become the bottleneck. The snapshot is a copy taken at submission time, and a long-lived task keeps carrying a stale traceId. That is by design, not a bug — so do not use propagation for long-running work (schedulers, batch); start a new trace there instead.

### 4.4 Three ways it still breaks

- **Self-invocation.** Calling an `@Async` method from inside the same class bypasses the proxy, so it runs synchronously. The trace is intact but nothing is asynchronous.
- **`CompletableFuture.supplyAsync(fn)`.** With no executor argument it uses `ForkJoinPool.commonPool`, which has no decorator. Always pass the executor as the second argument.
- **`new Thread(...)`, `Executors.newFixedThreadPool(...)`, `parallelStream()`.** None of these go through Boot's executor.

## 5. Kafka: crossing a topic starts a new trace

The most common cause, and the slowest to find. Spring Kafka's observation is **off by default** — both on `KafkaTemplate` and on the listener container.

```yaml
spring:
  kafka:
    template:
      observation-enabled: true
    listener:
      observation-enabled: true
```

```java
@Bean
ConcurrentKafkaListenerContainerFactory<String, OrderEvent> orderListenerFactory(
        ConsumerFactory<String, OrderEvent> cf) {
    var factory = new ConcurrentKafkaListenerContainerFactory<String, OrderEvent>();
    factory.setConsumerFactory(cf);
    factory.getContainerProperties().setObservationEnabled(true);
    return factory;
}
```

With it on, this happens: `KafkaTemplate` opens an observation, Micrometer Tracing **injects `traceparent` into the record headers**, and the consumer extracts it to create a child span of the same trace_id. The producer side is a send observation, the consumer side is a listener observation, and joining them is what makes "HTTP request → topic → consumer → DB" one line.

Three things worth knowing.

- **The producer span ends at the ack.** Spring Kafka stops the observation in the producer callback, so `linger.ms`, `acks=all`, and broker latency all sit inside the span. If producer spans suddenly grow by 100ms, look at batching settings before the application.
- **A batch listener produces one span per batch.** Per-record spans require `recordObservationsInBatch`, and even then the observation is not propagated into the listener method.
- **If the parent was not sampled, the consumer will not sample either.** That is the parent-based sampler working as intended; `probability=1.0` on the consumer cannot revive a `00` decision.

### 5.1 Traces are supposed to break at retries and DLTs

This one needs a design decision. When a record goes to a retry topic or a DLT, that publish is **a separate action taken at the failure**, not a continuation of the failed handling. You cannot make it a child of a consumer span that already ended. The framework copies headers (`kafka_dlt-original-topic`, `-offset`, and so on), but those say "where it came from", not "which trace it was".

Two approaches that work.

- **Link instead of parent.** Preserve the original `traceparent` in a header of your own (`x-origin-traceparent`) and attach it as a span link when you process the DLT. The trace does not continue, but you can follow "this failure came from that trace" in the backend.
- **Find it by business key.** The trace_id is a convenience; the order number is the contract. If the DLT record carries the order number, replay works even with a broken trace. A recovery tool that depends on traces dies the moment traces are lost.

### 5.2 With an outbox, publishing is detached from the request

The transactional outbox pattern publishes from a different process, and that process does not know the original trace. Trying to "fix" that by forcing propagation is the wrong direction. **Store the trace context on the outbox row** and read it back when publishing, using it as a parent or a link.

```sql
ALTER TABLE outbox ADD COLUMN trace_parent text;   -- context to use when publishing
```

Then "order API → outbox → publish → payment consumer" is one trace, and a delayed publish still knows when the original request happened. Do not give up tracing to save one column.

## 6. Do not cut at the head; cut the tail

Now sampling. This is where the 10% problem gets addressed head-on.

**Head sampling** decides at the first span of a trace. The SDK picks with `probability` and the decision rides in `trace-flags` across every hop. The upside is predictable cost and simple implementation. The downside is that **at decision time you know nothing**: not that this request will take three seconds, not that it will return 500, not that it will throw. So errors are dropped at the same rate as successes.

**Tail sampling** decides after the trace ends. The Collector buffers spans per trace_id, and once `decision_wait` passes it evaluates policies: keep 100% if any span has an error, keep 100% if the trace took over two seconds, keep 5% of the rest. That **keeps every error while cutting steady-state cost to 5%.**

| | Head sampling (SDK) | Tail sampling (Collector) |
|---|---|---|
| Decision moment | root span start | after the trace finishes |
| Input to the decision | one probability | errors, latency, attributes, policy mix |
| Error retention | proportional to the ratio | can be 100% by policy |
| Cost | saved inside the app | app-to-collector traffic is unchanged |
| Memory | none | per-trace buffer required |
| Routing constraint | none | all spans of a trace to one instance |
| Effort | one property | collector topology design |

The realistic answer is **use both**: keep the SDK generous (1.0 or 0.3) and do the real cutting in the Collector. Cut to 10% in the app and the Collector can never recover the other 90%. Run 100% in both the app and the Collector and storage cost explodes. There should be one place that cuts, and it should be the place with the most information — the Collector.

### 6.1 Choosing a sampler (4.1+)

4.0 has no sampler property; it uses `parentBased(traceIdRatioBased)` internally. 4.1 added `management.opentelemetry.tracing.sampler`.

| Value | Behaviour |
|---|---|
| `always-on` | keep everything |
| `always-off` | drop everything (emergency switch) |
| `trace-id-ratio` | keep by `probability`, ignoring the parent |
| `parent-based-always-on` | follow the parent, store if there is none |
| `parent-based-always-off` | follow the parent, drop if there is none |
| `parent-based-trace-id-ratio` (default) | follow the parent, `probability` if there is none |

The reason to stay on `parent-based-trace-id-ratio` in production is consistency. If the gateway decides 1% and a downstream service decides 100%, **traces come out in pieces**; the other direction leaves nothing at all. So when you tail-sample in the Collector, raise the app's `probability` to 1.0 — every parent decision becomes `01`, and downstreams collect consistently.

### 6.2 Collector topology: two tiers

The one hard requirement of tail sampling is that **all spans of a trace reach the same Collector instance**. Scatter them and each instance decides on part of a trace, which yields traces that are clipped even though they had an error, or traces missing their tail. Bad data accumulates quietly and is very hard to trace back.

The fix is routing by trace_id in front. OTel Collector Contrib's `loadbalancingexporter` uses a `traceID` routing key by default (hash ring, DNS-based). So tier one receives and forwards by trace_id; tier two actually samples.

```mermaid
flowchart TB
  A1["order-service"] --> R["tier 1 collector<br/>otlp receiver"]
  A2["payment-service"] --> R
  R --> LB["loadbalancingexporter<br/>routing_key: traceID"]
  LB --> S1["tier 2 collector A<br/>tail_sampling"]
  LB --> S2["tier 2 collector B<br/>tail_sampling"]
  S1 --> BK["trace backend"]
  S2 --> BK
  S1 --> DR["dropped traces"]
```

```yaml
# tier 1: receive and route by trace_id only
receivers:
  otlp:
    protocols:
      http:
      grpc:

exporters:
  loadbalancing:
    routing_key: traceID
    protocol:
      otlp:
        tls:
          insecure: true
    resolver:
      dns:
        hostname: tail-collector-headless.observability.svc.cluster.local
        port: 4317

service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [loadbalancing]
```

```yaml
# tier 2: evaluate policies per trace
processors:
  tail_sampling:
    decision_wait: 10s
    num_traces: 100000
    expected_new_traces_per_sec: 2000
    policies:
      - name: errors
        type: status_code
        status_code:
          status_codes: [ERROR]
      - name: slow
        type: latency
        latency:
          threshold_ms: 2000
      - name: baseline
        type: probabilistic
        probabilistic:
          sampling_percentage: 5

exporters:
  otlphttp:
    endpoint: http://tempo.observability.svc.cluster.local:4318

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [tail_sampling]
      exporters: [otlphttp]
```

Policies are ORed: if any one says keep, the trace is kept. So the configuration above means "100% of errors, 100% over two seconds, 5% of the rest". `probabilistic` hashes the trace_id, so the same trace gets the same answer on any instance.

### 6.3 What tail sampling costs

It is not free. Do three calculations first.

- **Memory.** Traces sit in memory for `decision_wait`. `num_traces` (default 50,000) is the cap, and by default the oldest traces are evicted when it is full. At 2,000 traces per second, 20 spans each, 1KB per span, ten seconds of waiting is roughly 400MB. Size the pod limit for that.
- **Decision latency and clipped tails.** With `decision_wait: 10s`, a 12-second request loses its last spans, which arrive after the decision. Systems with many long requests should raise `decision_wait`, or use `decision_wait_after_root_received` to decide sooner once the root arrives. Recent versions also expose `sampling_strategy` (`trace-complete` or `span-ingest`) to trade decision timing against memory.
- **Dependence on attribute names.** Policies read span attributes. Setting `management.observations.conventions=open-telemetry` in 4.2 renames things like `http.status_code` to the stable OTel conventions. If a policy uses `ottl_condition` with attribute names written out, changing conventions silently makes the policy match nothing. Prefer policies that read **span status** (`status_code`) where you can.

## 7. Diagnosis order

1. **Is there a trace_id?** Check the response header and the logs. If not, confirm the entry point creates a span and `probability` is not zero.
2. **Where did it break?** With two traces, the hop between them is the culprit. Outbound HTTP means a `new` client, threads mean a missing decorator, topics mean observation.
3. **Was the parent sampled?** Look at `trace-flags`. Downstream at 100% with nothing stored means the parent said `00`.
4. **Did it reach the Collector?** Add a debug exporter for a minute. Check the app logs for exporter failures. A full queue drops spans silently (`max-queue-size` 2048).
5. **Was it stored?** Check whether a tail policy rejected it, or whether it was lost while waiting for a decision. "Not in the backend" and "not collected" are different problems.

## 8. What you actually have to decide

1. **Pick the propagation format.** W3C for anything new. While B3 lingers, produce `w3c,b3` both and give up joining on the trace_id string.
2. **Build clients from builders.** `new` is the most common single line that breaks propagation.
3. **Be generous in the app, cut in the Collector.** Keep the app's `probability` at 1.0 (or at least 0.3) and let the tail keep errors and slow traces at 100%.
4. **One line at the thread boundary.** `spring.task.execution.propagate-context: true` on 4.1, or a `ContextPropagatingTaskDecorator` bean for your own executor. Virtual threads do not solve this for you.
5. **Turn on Kafka observation.** And accept that traces break at retries, DLTs, and outboxes — that is structure, not a defect. Join with links and business keys.
6. **Put the Collector near the app and route per trace.** Tail sampling buys error retention with memory and decision latency. Do that arithmetic before rollout, or you will be back asking why traces are clipped.

One last thing. The point of distributed tracing is not to store many traces; it is to **follow that one failing request all the way**. Keeping that one means keeping traces by error and latency, and that means deciding later. Sampling is not a cost knob — it is a choice about what you are willing to lose. Decide that you will not lose errors first, and the rest of the numbers follow.
