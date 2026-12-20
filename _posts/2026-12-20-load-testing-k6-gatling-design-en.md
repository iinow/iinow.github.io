---
layout: post
title: "Production Load Testing Design: k6 vs Gatling, Open vs Closed Models, and Coordinated Omission"
summary: "k6 v2.4.0 and Gatling 3.17.0 in practice: Open, Closed, and Hybrid models, Coordinated Omission, SLO thresholds, bottleneck diagnosis, and CI automation."
image: /img/og/load-testing-k6-gatling-design-en.png
image_alt: "Production Load Testing Design: k6 vs Gatling, Open vs Closed Models, and Coordinated Omission"
category: Dev
lang: en
ref: load-testing-k6-gatling-design
permalink: /en/posts/load-testing-k6-gatling-design/
---

<dl class="facts">
  <div><dt>k6</dt><dd>v2.4.0</dd></div>
  <div><dt>Gatling</dt><dd>3.17.0</dd></div>
  <div><dt>Model</dt><dd>Open</dd></div>
  <div><dt>SLO metric</dt><dd>p95·p99</dd></div>
</dl>

## Why load tests lie

A good load test result does not say "it handled N requests per second." It says **under which conditions latency appeared, and whether that latency stays inside the user SLO**. Yet many teams pick a tool first, run a script, read "p99 80ms, looks great," and ship. On the day traffic spikes, real users wait eight seconds. Much of that illusion comes not from a tool bug but from **the choice of measurement model**.

This article uses the December 2026 baselines — **Grafana k6 v2.4.0** (2026-11-12) and **Gatling 3.17.0** (2026-12-15) — to cover six parts: why load tests lie, how to write the scripts, how to observe and diagnose, and how to wire it into CI/CD.

1. Why load tests lie — Coordinated Omission and Open, Closed, and Hybrid models
2. Six test types and SLO design
3. Practical Grafana k6 v2.4.0 scripts
4. Gatling 3.17 and 3.16 — the Java SDK compared with k6
5. Metric collection and bottleneck diagnosis
6. CI/CD automation and the pre-production checklist

Timeout and connection pool sizing are covered in [Timeout and Connection Pool Design in Practice](/en/posts/timeout-and-connection-pool-design/), and retry storms and failure propagation in [Circuit Breakers and Retries in Practice](/en/posts/circuit-breaker-and-retry-design/); the same principles apply here.

## 1. Why load tests lie — Coordinated Omission and Open, Closed, and Hybrid

### 1.1 The Closed model erases slow periods

Most beginner load tests are **Closed models**. Ten virtual users (VUs) each send one request and send the next **only after the response comes back**. The number of in-flight requests is fixed.

In this model, when the server stalls, the load generator **stalls too**. For a test meant to send 100 RPS with 100ms responses, ten VUs are enough. Now suppose the server freezes for five seconds.

- All ten VUs wait five seconds. Only **ten five-second samples** get recorded.
- In normal operation, the requests that should have arrived during those five seconds number 500. Those 500 requests are **never sent**, so they drop out of the measurement.
- In a 60-second test (about 6,000 requests), a five-second freeze accounts for roughly 0.16%: p99 stays in the 100ms range and only p99.9 reveals the five seconds.

This is **Coordinated Omission**, a term coined by Gil Tene. Because the tool slows its arrival rate to match the server's latency, the longer the slow period, the smaller its share of the samples. If the server freezes for ten seconds, p99 can paradoxically look even better.

There are two remedies. The first is to use an **Open model**, separating arrival time from response time (Section 1.2). The second is to correct the samples already collected: HdrHistogram records the actual elapsed time `endOfOperation - intendedStart` with `recordValue()`, and to fill in the requests that were omitted it uses `recordValueWithExpectedInterval(value, expectedInterval)`, adding synthetic samples at the expected arrival interval. k6 and Gatling both provide Open model executors, so the omission can be removed at the tool level.

### 1.2 The Open model promises an arrival rate

An **Open model** delivers "N requests per second" regardless of server state. When the server slows down, requests do not decrease; instead, in-flight requests pile up and latency and failures are recorded as they are. This resembles real user traffic.

The relationship between arrival rate and concurrency follows Little's Law.

```
concurrent requests = arrival rate (RPS) × mean response time (seconds)
```

For example, at 300 RPS with an 800ms p95 response time, the steady-state concurrency is 300 × 0.8 = 240. If the server slows to a 3-second response, sustaining 300 RPS requires 900 concurrent requests. An Open model must size its VU pool generously to absorb that growth. When the pool runs out, k6 cannot send the scheduled requests and **dropped iterations** accumulate (Section 3.4).

### 1.3 The Hybrid model — user journeys proceed after each response

Real users send several requests in sequence: login → browse → cart → checkout. Arrivals (new logins) should be Open, but each user's next step must wait for the previous response. **Open arrivals with per-user sequential steps** is the Hybrid model.

In k6, an Open executor (`ramping-arrival-rate`) whose iteration contains several ordered HTTP calls is naturally Hybrid. In Gatling you can define an Open-profile scenario and a Closed-profile scenario **separately**, and if the two groups need to exchange data, Gatling 3.16's shared queues act as the bridge.

### 1.4 Choosing a measurement model

```mermaid
flowchart TD
  A["Do you know the traffic arrival pattern?"] -->|"Yes, an arrival rate per second"| B["Are you measuring the latency of a single request?"]
  A -->|"No, only a concurrent user count"| C["Is the concurrent user count the real constraint? (worker pool, call center)"]
  B -->|"Yes"| D["Open model (constant/ramping-arrival-rate)"]
  B -->|"No, a multi-step user journey"| E["Hybrid model (Open arrivals + next step after response)"]
  C -->|"Yes"| F["Closed model (constant/ramping-vus)"]
  C -->|"No, mostly public APIs"| D
```

| Model | What it controls | Recorded during a server stall | Typical executors | Good for |
|---|---|---|---|---|
| Closed | Concurrent VU count | Omitted (latency understated) | k6 `constant-vus`/`ramping-vus`, Gatling `injectClosed` | Fixed worker pools, internal batch calls |
| Open | Arrivals per second | Recorded as-is | k6 `constant-arrival-rate`/`ramping-arrival-rate`, Gatling `injectOpen` | Public APIs, services with a traffic forecast |
| Hybrid | Arrivals (Open) + sequential steps | Recorded as journey latency | k6 Open executor with a multi-step iteration, Gatling Open scenario with groups | Multi-step journeys such as login and ordering |

## 2. Six test types and SLO design

### 2.1 The six test types

| Type | Purpose | Load pattern | Pass criteria | Tool mapping |
|---|---|---|---|---|
| Smoke | Verify script, environment, auth | 1–5 VUs, 1–2 min | Zero errors, all checks pass | Small k6 `constant-vus`, Gatling `atOnceUsers(2)` |
| Load | Does the system meet SLO at target traffic | 100% of expected peak, 30–60 min | p95, p99, error rate, throughput SLO pass | k6 `ramping-arrival-rate` + hold stage |
| Stress | Find limits and degradation behavior | Step up to 150–300% of target | Where SLO breaks and how it recovers or collapses | Stepped arrival rate, Gatling `incrementUsersPerSec` |
| Soak (Endurance) | Leaks and resource exhaustion over time | 70–80% of target, 2–24 hours | Flat latency trend, healthy memory, connections, GC | Low arrival rate for a long time |
| Spike | Response to sudden bursts | 3–10x burst within seconds, then recovery | 5xx/timeout limits during burst, recovery time | Short k6 stages, Gatling `stressPeakUsers` |
| Breakpoint | Find maximum throughput | Gentle continuous increase to an abort point | The knee where throughput stops rising or errors jump | Long ramp guarded by `abortOnFail` |

Expand in the order **Smoke → Load → Stress → Soak → Spike**. Breakpoint runs separately when sizing capacity, for example HPA targets in [Kubernetes Autoscaling in Practice](/en/posts/k8s-autoscaling-hpa-keda-karpenter-design/).

### 2.2 Turning SLOs into pass/fail thresholds

An SLO must be written as **numbers and aggregation methods**, not prose.

- **Latency**: p95 and p99 as primary criteria; look at averages only for reference, because user experience breaks in the tail. p99.9 and max catch rare events such as pauses and restarts in an Open model.
- **Error rate**: the share of HTTP 5xx and network errors. If 429 (rate limiting) is intended behavior, track it as a separate metric ([API Rate Limiting in Practice](/en/posts/api-rate-limiting-design/)).
- **Throughput**: whether target RPS was actually achieved (`http_reqs` count/rate) alongside **dropped requests** (`dropped_iterations`).
- **Endurance**: in a Soak test, compare the p95 of the last 10 minutes against the first 10 minutes.

SLOs must be wired to **thresholds that decide pass/fail automatically**. In k6 that is `thresholds`; in Gatling 3.17 it is `slos(...)`. If a threshold fails and CI stays green, the load test is documentation, not a quality gate.

### 2.3 Test data and environment

- **Data preparation**: seed login accounts, products, stock, and idempotency keys, and reset to the same state every run. Cache state is part of the test conditions too ([Redis Cache Design in Practice](/en/posts/redis-cache-design/)).
- **Traffic model**: derive URL/method mix, think time, and session length from production metrics.
- **Isolation**: prefer staging with the same specs as production. If the environment must be shared, announce the load window and isolate write requests.
- **Warm-up**: exclude the period before JIT compilation, connection pool warm-up, and cache fill. For JVM services, watch the metrics from [JVM Memory and GC Tuning in Practice](/en/posts/jvm-gc-memory-tuning-design/) as well.

### 2.4 Running a load test

```mermaid
sequenceDiagram
  participant CI as CI runner
  participant G as Load generator
  participant S as Target service
  participant M as Metrics store
  CI->>G: Run Smoke, verify script and auth
  G->>S: Small request volume
  S-->>G: Healthy responses
  CI->>G: Run Load, ramp to target arrival rate and hold
  loop Measurement window
    G->>S: N arrivals per second
    S-->>G: Responses and latency recorded
    G->>M: Send k6 or OpenTelemetry metrics
  end
  Note over CI,G: Threshold failure becomes a non-zero CI exit code
  CI->>G: Run Stress and Spike to find limits
```

## 3. Practical Grafana k6 v2.4.0 scripts

### 3.1 The k6 v2.4.0 baseline

**Grafana k6 v2.4.0** shipped on 2026-11-12, after v2.3.0 (2026-09-21), with the following.

- **Execution hierarchy tracing (experimental)**: `--features=native-tracing --traces-output=otel=http://localhost:4318` exports `k6.run → scenario → vu → iteration` spans to OpenTelemetry. Browser spans become children of the matching iteration.
- **WebCrypto Ed25519 and X25519**: signing, verification, and key agreement, including key generation, import/export, and JWK support.
- **Debug log credential redaction**: `--http-debug-redact` (or `K6_HTTP_DEBUG_REDACT`) masks `Authorization`, `Cookie`, `X-API-Key`, and similar headers plus gRPC metadata. It is off by default and does not mask URL query strings or bodies.
- **Structured gRPC errors**: details from `grpc-status-details-bin` are exposed as `response.error.details`, so scripts can inspect field validation errors and retry information.
- **HTTP QUERY method**: the `http.query(url, body, params)` helper.
- **Output deprecation**: the built-in `influxdb` and `experimental-prometheus-rw` outputs are **deprecated ahead of k6 v3** and now log a warning. The official recommendation is to move to the **`opentelemetry` metrics output**.
- On upgrade, `browser_data_received` now uses the encoded transfer size from Chrome DevTools; values can change for compressed responses, so recheck thresholds.

Note that k6 maintains a 1.x line (1.8.3, 2026-11-13) alongside the latest 2.x line. New projects should start on 2.4.0.

### 3.2 Two worlds of executors — Open and Closed

| Kind | Executor | Key options | Behavior |
|---|---|---|---|
| Open | `constant-arrival-rate` | `rate`, `timeUnit`, `duration`, `preAllocatedVUs`, `maxVUs` | Constant iteration arrival rate |
| Open | `ramping-arrival-rate` | `startRate`, `timeUnit`, `stages[{target,duration}]`, `preAllocatedVUs`, `maxVUs` | Arrival rate changes by stage |
| Closed | `constant-vus` | `vus`, `duration` | Fixed VU count |
| Closed | `ramping-vus` | `stages[{target,duration}]`, `startVUs` | VU count changes by stage |
| Closed | `shared-iterations`, `per-vu-iterations` | `iterations`, `maxDuration` | Fixed number of iterations |

- In an Open executor, one iteration can contain several ordered HTTP calls. Arrivals are evenly spaced and steps follow responses, which implements the Hybrid model from Section 1.3.
- The `externally-controlled` executor was removed in v2.0; scripts that scaled VUs from outside need migration.
- `preAllocatedVUs` is the pool reserved at start and `maxVUs` the ceiling it can grow to. Size it with Little's Law: `target RPS × p95 response (seconds)`, plus 1.5–3x headroom.

### 3.3 A practical script — order API

```javascript
import http from 'k6/http';
import { check } from 'k6';
import { Trend, Rate } from 'k6/metrics';

const loginDuration = new Trend('login_duration', true);
const orderCreated = new Rate('order_created');

export const options = {
  scenarios: {
    // Open model: ramp arrival rate 20 -> 300 per second, then hold for 10 minutes
    orders: {
      executor: 'ramping-arrival-rate',
      startRate: 20,
      timeUnit: '1s',
      preAllocatedVUs: 120,      // 300 RPS x about 0.4s of headroom
      maxVUs: 600,               // absorb response times up to about 2x
      stages: [
        { target: 100, duration: '2m' },
        { target: 300, duration: '3m' },
        { target: 300, duration: '10m' },
        { target: 0, duration: '1m' },
      ],
    },
  },
  thresholds: {
    // Several conditions for one metric must live in one array
    http_req_duration: [
      { threshold: 'p(95)<800', abortOnFail: true, delayAbortEval: '30s' },
      { threshold: 'p(99)<2000' },
    ],
    'http_req_duration{name:POST /orders}': ['p(95)<1200'],
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    dropped_iterations: ['count<30'],
  },
};

export default function () {
  const base = __ENV.BASE_URL;
  const login = http.post(`${base}/auth/login`, JSON.stringify({
    email: __ENV.TEST_EMAIL, password: __ENV.TEST_PASSWORD,
  }), { headers: { 'Content-Type': 'application/json' }, tags: { name: 'POST /auth/login' } });
  loginDuration.add(login.timings.duration);
  check(login, { 'login 200': (r) => r.status === 200 });
  if (login.status !== 200) return;

  const token = login.json('accessToken');
  const res = http.post(`${base}/orders`, JSON.stringify({
    sku: 'SKU-1001', qty: 1, idempotencyKey: `${__VU}-${__ITER}`,
  }), {
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    tags: { name: 'POST /orders' },
  });
  const ok = check(res, { 'order 201': (r) => r.status === 201 });
  orderCreated.add(ok);
}
```

- Fixing the request name with `tags: { name: ... }` lets you set per-endpoint thresholds such as `http_req_duration{name:POST /orders}`. Always pin the tag name for URLs with path parameters, or label cardinality explodes.
- `abortOnFail: true` alone can stop the test on the first few samples; `delayAbortEval: '30s'` gives early data time to accumulate. In Grafana Cloud k6 thresholds are evaluated every 60 seconds, so an abort can be delayed by up to 60 seconds.
- `http_req_failed` counts responses outside 200–399 and network errors as failures by default. To reject normal business responses such as 409 from the failure count, judge them with `responseCallback` or a separate Rate metric.
- Writing the same metric key twice in an object leaves **only the last one and silently ignores the earlier one**. Group conditions into a single array as above.

### 3.4 dropped_iterations and aborting

`dropped_iterations` counts the iterations an Open executor had to discard because no VU was free at the scheduled moment. The k6 documentation lists two causes.

1. **Configuration**: drops from the start mean `preAllocatedVUs`/`maxVUs` are too small.
2. **SUT degradation**: drops rising mid-test mean responses are slow and VUs are stuck. It is a **signal of trouble**.

Set an upper bound as a threshold (`dropped_iterations: ['count<30']`). Be aware that Prometheus remote write has a known issue (grafana/k6#5455, still open as of August 2026) where `k6_dropped_iterations_total` is not sent at all when there are zero drops. Treat "no data" as zero on dashboards, or use `absence()` and default-0 handling.

```mermaid
flowchart TD
  A["ramping-arrival-rate scheduler"] -->|"Compute stage target rate"| B["Request an iteration start at arrival time"]
  B --> C{"Is a VU available?"}
  C -->|"Yes"| D["Run iteration: ordered HTTP requests"]
  D -->|"Response complete"| E["Release VU, record latency and checks"]
  E --> B
  C -->|"No, maxVUs exhausted"| F["dropped_iterations increases"]
  F --> G{"Did it start early in the test?"}
  G -->|"Yes"| H["Increase preAllocatedVUs and maxVUs"]
  G -->|"No, rising mid-test"| I["Investigate SUT: pool exhaustion, GC, CPU throttling"]
```

## 4. Gatling 3.17 and 3.16 — the Java SDK compared with k6

### 4.1 From 3.16.0 to 3.17.0

- **Gatling 3.16.0** (2026-09-29) added **shared queues** for communication between virtual users (`sharedQueue("name").put/take/poll/size`, with an optional `timeout` on `take`), a JVM **GraphQL SDK** (queries and mutations, checks on `data`/`errors`/`extensions`, error policies, APQ, WebSocket subscriptions), **mTLS improvements** with per-VU client certificates from a single PKCS#12 file, `setInSession`, incremental counters, `postCheck`, and the `randomString` and `randomOneOf` EL functions. 3.16.1 followed on 2026-11-16.
- **Gatling 3.17.0** (2026-12-15) makes **SLOs replace assertions**. `setUp(...).slos(...)` declares latency, error-ratio, and throughput targets and fails the run when they are not met. `assertions` are deprecated but still work, evaluated as equivalent SLOs with a log of the replacement code. The release also adds `perUser` feeders (each VU walks its own copy of the sequence), browser-like CORS (`enableCors`), JsonPath aligned with RFC 9535, and the `#{foo.default(bar)}` EL function.
- **Requirements**: the JVM SDK supports Java, Kotlin, and Scala on 64-bit OpenJDK LTS 11 through 25, with Maven 3.6.3+ or Gradle 7.6+. The JavaScript/TypeScript SDK needs Node.js 24+ LTS and npm 11+ and supports HTTP only (the GraphQL SDK is JVM-only too).
- **Licensing**: the core is Apache 2.0, but the default HTML report module is built on Highcharts and is not open source (`gatling-highcharts`). k6 is AGPL-3.0. Check both if you have internal distribution or embedding policies.

### 4.2 Injection profiles — Open and Closed are separate APIs

Gatling makes the model explicit in the API name.

- **Open** `injectOpen(...)`: `nothingFor`, `atOnceUsers`, `rampUsers(...).during(...)`, `constantUsersPerSec(r).during(d)` (with `.randomized()` for random gaps), `rampUsersPerSec(r1).to(r2).during(d)`, `incrementUsersPerSec(...)` for staircases, and `stressPeakUsers(n).during(d)`.
- **Closed** `injectClosed(...)`: `constantConcurrentUsers(n).during(d)`, `rampConcurrentUsers(n1).to(n2).during(d)`, and `incrementConcurrentUsers(...)`.

You cannot mix Open and Closed steps inside one scenario's injection profile; doing so throws. Put the journey population in an `injectOpen` scenario and the fixed worker population in an `injectClosed` scenario, and register both in `setUp`. When the two groups must pass values such as IDs, the 3.16 shared queue is the bridge.

```java
import io.gatling.javaapi.core.*;
import io.gatling.javaapi.http.*;

import static io.gatling.javaapi.core.CoreDsl.*;
import static io.gatling.javaapi.http.HttpDsl.*;

public class OrderSimulation extends Simulation {
  HttpProtocolBuilder httpProtocol = http.baseUrl("https://staging.example.com");

  ScenarioBuilder shoppers = scenario("shoppers")
      .exec(http("Login").post("/auth/login").body(StringBody("...")).asJson()
          .check(jmesPath("accessToken").saveAs("token")))
      .pause(1, 3)
      .exec(http("Create order").post("/orders").asJson()
          .body(StringBody("{\"sku\":\"SKU-1001\",\"qty\":1}"))
          .header("Authorization", session -> "Bearer " + session.getString("token"))
          .check(status().is(201)));

  {
    setUp(
        shoppers.injectOpen(
            rampUsersPerSec(20).to(300).during(180),
            constantUsersPerSec(300).during(600))
            .protocols(httpProtocol)
    ).slos(
        slo.requests().responseTime().percentile(95.0).lt(800.0),
        slo.requests().responseTime().percentile(99.0).lt(2000.0),
        slo.requests().errorRatio().lt(1.0)
    );
  }
}
```

- `slo.requests()` covers all requests together, `slo.forEachRequest()` applies to each request, and `slo.group("Checkout")` scopes to a group. Measures include `responseTime()`, `errorRatio()`, and `throughput()`; conditions close with `lt`/`lte`/`between`. Duration statistics include `percentile(95.0)`, `mean()`, and `max()`.
- Projects on 3.17 or earlier were probably using `.assertions(global().responseTime().percentile(95.0).lt(800.0), ...)`. It still works, but new tests should use SLOs; CI failure is still exit code 1.

### 4.3 k6 vs Gatling comparison

| Item | Grafana k6 v2.4.0 | Gatling 3.17.0 |
|---|---|---|
| Scripting language | JavaScript (Sobek inside the Go engine) | Java, Kotlin, Scala JVM SDK; JS/TS SDK (Node 24+, HTTP only); GraphQL SDK (JVM) |
| Open executors | `constant-arrival-rate`, `ramping-arrival-rate` | `injectOpen` |
| Closed executors | `constant-vus`, `ramping-vus`, iteration executors | `injectClosed` |
| Pass/fail criteria | `thresholds` (long form with `abortOnFail`) | `slos(...)` (3.17, assertions deprecated) |
| Reporting | Text summary, `handleSummary()`, Grafana/OTel export | HTML report (Highcharts module), Graphite, InfluxDB, OTel |
| Ecosystem | xk6 extensions, browser module, cloud | Enterprise (distributed runs), Recorder, detailed scenario DSL |
| License | AGPL-3.0 | Apache 2.0 core; default HTML report module is non-OSS |
| Best fit | JS/TS teams wanting a light CI integration and the Grafana stack | JVM teams wanting complex journeys and HTML reports |

Both tools provide Open and Closed models clearly, so **the quality of scenarios and thresholds** matters more than the tool. Load generator bottlenecks show up the same way in both.

## 5. Metric collection and bottleneck diagnosis

### 5.1 Prometheus remote write and Native Histograms

The traditional way to ship k6 results to long-term storage and dashboards is the `experimental-prometheus-rw` output. It is deprecated in v2.4.0 and will be removed in v3, so new pipelines should use the `opentelemetry` output. If you keep an existing pipeline, know these environment variables precisely.

| Variable | Meaning | Caveat |
|---|---|---|
| `K6_PROMETHEUS_RW_SERVER_URL` | Remote write endpoint | Prometheus 2.x needs `--web.enable-remote-write-receiver` |
| `K6_PROMETHEUS_RW_TREND_STATS` | Trend statistics to export (`p(95),p(99),min,max,avg,med`) | Conflicts with Native Histograms |
| `K6_PROMETHEUS_RW_TREND_AS_NATIVE_HISTOGRAM` | Send Trends as Native Histograms | With `true`, percentiles are computed in the store |
| `K6_PROMETHEUS_RW_PUSH_INTERVAL` | Push interval, **5 seconds** by default | Check for last-sample loss on very short tests |
| `K6_PROMETHEUS_RW_STALE_MARKERS` | Send stale markers | Cleans up graph gaps after the test ends |
| `K6_PROMETHEUS_RW_SIGV4_TOKEN` | AWS session credential signing (new in v2.4.0) | Use with region and access keys |

Sending Trends as Native Histograms lets Prometheus compute any p95 or p99 with `histogram_quantile` instead of fixing the statistics up front, which suits the tail of an Open model. Metric names carry the `k6_` prefix and a unit suffix, such as `k6_http_req_duration_seconds`.

### 5.2 Load generator bottleneck checklist

When a load test fails, the first question is **"is the slow part the service or the load generator?"**

- **Ephemeral port exhaustion**: the Linux default `ip_local_port_range` (32768–60999) gives about 28,000 ports. Thousands of new connections per second to one destination fill `TIME_WAIT` and produce `cannot assign requested address`. Flags that disable keep-alive reuse, `--no-connection-reuse` and `--no-vu-connection-reuse`, burn ports faster.
- **File descriptor limit**: a low `ulimit -n` prevents sockets from opening. Set it above VUs × concurrent connections.
- **CPU and memory**: k6 runs a JS runtime per VU, so scripts heavy in TLS and JSON parsing saturate generator CPU first. Flat server latency with rising `dropped_iterations` or generator CPU near 100% points to the generator.
- **DNS, NAT, and bandwidth**: resolving the hostname on every request, cloud NAT gateway connection and bandwidth limits, and TLS handshakes can ruin the test before the server is touched. Split generators across machines and send from a separate subnet or network interface from the target application.
- **How to check**: on the generator, inspect `TIME_WAIT` and `ESTABLISHED` counts with `ss -s` and `netstat`, and compare against a small direct probe from a separate socket. Plot k6 `vus`, `dropped_iterations`, and generator CPU on the same timeline.

### 5.3 SUT bottleneck checklist

- **CPU throttling**: when a container hits its CPU limit, `nr_throttled` and `throttled_usec` in `cpu.stat` jump even if CPU utilization does not look high.
- **Connection pool exhaustion**: when HikariCP `pending` and `active` saturate and `connectionTimeout` (30 seconds by default) fires, application threads are alive but throughput collapses ([Timeout and Connection Pool Design in Practice](/en/posts/timeout-and-connection-pool-design/)).
- **DB locks and connection limits**: watch for lock waits and `max_connections` errors in scenarios that update the same rows. When retries overlap, check whether the backoff from [Circuit Breakers and Retries in Practice](/en/posts/circuit-breaker-and-retry-design/) reduces the pile-up.
- **GC pauses**: if only p99 spikes while p95 stays fine in an Open model, suspect GC pauses or safepoint stops. Correlate GC logs and JFR ([JVM Memory and GC Tuning in Practice](/en/posts/jvm-gc-memory-tuning-design/)).
- **Autoscaling delay**: check whether the system can absorb traffic during the tens of seconds to minutes it takes HPA, KEDA, or Karpenter to launch new instances ([Kubernetes Autoscaling in Practice](/en/posts/k8s-autoscaling-hpa-keda-karpenter-design/)).
- **Deploy and shutdown boundaries**: deploying under load mixes 502s into the results during draining. Test that no request vanishes within the shutdown budget in [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/).
- **Trace correlation**: inspect service-to-service bottlenecks with [OpenTelemetry Distributed Tracing in Practice](/en/posts/opentelemetry-distributed-tracing-design/) traces, and connect iterations to server spans with k6 v2.4.0 `native-tracing`.

### 5.4 Diagnosis flow

```mermaid
flowchart TD
  A["Latency or failures spike in a load test"] --> B{"Generator CPU, dropped_iterations, TIME_WAIT?"}
  B -->|"High"| C["Load generator bottleneck: add VUs or generators, check ports and limits"]
  B -->|"Normal"| D{"Has p50 increased too?"}
  D -->|"Yes, everything is slower"| E["Check CPU throttling, DB locks, pool waits, external dependencies"]
  D -->|"No, only p99 spikes"| F["Check GC pauses, slow queries, low-level retries, one bad instance"]
  E --> G["Align metric and trace timelines"]
  F --> G
  G --> H["Fix and rerun the same profile for regression comparison"]
```

## 6. CI/CD automation and the pre-production checklist

### 6.1 Where each test runs in the pipeline

- **Before merge**: Smoke and a short Load test (2–5 minutes) to catch threshold violations and script errors. Cheap enough to run often.
- **Nightly and release candidates**: full Load, Stress, a weekly Soak, and a pre-release Spike in staging.
- **Failure propagation**: k6 exits with code **99** when thresholds fail, so the shell sees the failure. Gatling fails the run and exits with code **1** when an SLO (or assertion) is missed. Do not swallow it with `|| true`.
- **Result retention**: in k6, keep JSON or HTML summaries with `handleSummary()` or `--summary-export` as CI artifacts and ship time series to Prometheus or OTel. In Gatling, upload the HTML report as an artifact.
- **Trend comparison**: compare **regressions against the previous baseline** rather than absolute numbers, always with the same profile, data, and environment.

{% raw %}
```yaml
name: load-test
on:
  workflow_dispatch:
  schedule:
    - cron: '0 18 * * *'

jobs:
  k6-load:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Run k6 load test
        run: |
          K6_PROMETHEUS_RW_SERVER_URL="${{ secrets.PROM_RW_URL }}" \
          K6_PROMETHEUS_RW_TREND_STATS="p(95),p(99),min,max,avg,med" \
          k6 run -o experimental-prometheus-rw --summary-export=summary.json tests/load.js
        env:
          BASE_URL: ${{ vars.STAGING_BASE_URL }}
          TEST_EMAIL: ${{ secrets.TEST_EMAIL }}
          TEST_PASSWORD: ${{ secrets.TEST_PASSWORD }}
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: k6-summary
          path: summary.json
```
{% endraw %}

> The GitHub Actions expressions in this workflow are wrapped in a raw block so Jekyll's Liquid engine does not evaluate them first. The page shows the original expressions.

### 6.2 Pre-production checklist

- [ ] Request mix, think time, and sessions match a traffic model derived from production metrics
- [ ] You can state whether the measurement model is Open, Closed, or Hybrid, and why
- [ ] SLOs are written as numbers for p95, p99, error rate, throughput, and the `dropped_iterations` ceiling
- [ ] Threshold or SLO failures propagate to a CI exit code, and regressions are compared with a baseline
- [ ] Generator CPU, ports, file descriptors, and network limits are sized in advance
- [ ] Staging matches production specs and settings, and test data resets to the same state every run
- [ ] Service metrics during the test (CPU throttling, connection pools, GC, DB locks, autoscaling, traces) share one timeline
- [ ] A procedure cleans up test data, scaled-out instances, and alerts after the run
- [ ] You never load production directly; if unavoidable, isolate with traffic mirroring, shadow traffic, or feature flags

The point of load testing is not a passing stamp but **knowing in advance how the system breaks under a given load**. Put the measurement model on Open, translate SLOs into thresholds, and learn to tell whether the generator or the service hits its limit first — then the numbers become trustworthy for the first time.
