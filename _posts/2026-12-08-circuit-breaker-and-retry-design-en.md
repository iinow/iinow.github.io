---
layout: post
title: "Circuit Breaker and Retry Design — Resilience4j State Machine, Aspect Order, and Preventing Retry Storms"
summary: "Three retry layers turn one outage into 27x traffic. What Resilience4j 2.4.0 counts, why Aspect order decides it, and how to bound retries."
image: /img/og/circuit-breaker-and-retry-design-en.png
image_alt: "Circuit Breaker and Retry Design — Resilience4j State Machine, Aspect Order, and Preventing Retry Storms"
category: Dev
lang: en
ref: circuit-breaker-and-retry-design
permalink: /en/posts/circuit-breaker-and-retry-design/
---

<dl class="facts">
  <div><dt>failureRateThreshold</dt><dd>50<small>%</small></dd></div>
  <div><dt>minimumNumberOfCalls</dt><dd>100<small> calls</small></dd></div>
  <div><dt>maxAttempts</dt><dd>3<small> total</small></dd></div>
  <div><dt>waitDuration</dt><dd>500<small>ms fixed</small></dd></div>
</dl>

## "We added retries and the outage got worse"

The inventory service started to slow down. A call that normally took 200ms took two seconds, then five. The client team had already added three retries to ride out blips. The gateway had three retries of its own. So did the inventory call inside our service.

When the inventory service came back after a short pause, the traffic it received was **27 times** normal (3 × 3 × 3). It fell over again, and we had DDoS'd ourselves.

The usual fix is "reduce retries to one". That is part of the answer, but removing retries turns every transient network hiccup into a user-facing error. What you need instead is a design that decides **when to retry, when to give up, and when not to call at all.**

This post covers those three on Resilience4j 2.4.0: what the state machine's defaults count, how Spring's Aspect order can silently change that count, and the deadline, backoff and exception rules that keep retries from becoming an amplifier.

It continues two earlier posts. For the per-layer timeout budget, see [Timeouts and Connection Pools in Practice](/en/posts/timeout-and-connection-pool-design/); for the key that makes a retry safe, see [API Idempotency Key Design](/en/posts/idempotency-key-design/).

## 1. The state machine — three doors

A circuit breaker does what its name says: once failures pile up, it **cuts the call**. The important part is that cutting means "return immediately without an error from the network", not "throw a different error". Requests never reach a dead service, so that service gets time to recover and our threads are not pinned to it.

```mermaid
stateDiagram-v2
    [*] --> CLOSED
    CLOSED --> OPEN: failure rate or slow call rate above threshold
    OPEN --> HALF_OPEN: first call after waitDurationInOpenState
    HALF_OPEN --> CLOSED: all permitted trial calls succeed
    HALF_OPEN --> OPEN: any trial call fails or is slow
    CLOSED --> DISABLED: released by configuration
    DISABLED --> CLOSED
```

- **CLOSED**: pass every call and record the outcome in a sliding window.
- **OPEN**: pass nothing and throw `CallNotPermittedException` immediately. No network round trip, so the response time is microseconds.
- **HALF_OPEN**: allow `permittedNumberOfCallsInHalfOpenState` (default 10) trial calls, then decide whether to close or reopen.
- `DISABLED`, `FORCED_OPEN` and `METRICS_ONLY` are for manual control in production.

One default is easy to miss. `automaticTransitionFromOpenToHalfOpenEnabled` is **false** by default. No background thread watches the clock: the breaker checks the elapsed time when the **next call arrives** and transitions then. On a quiet night with no traffic, the breaker stays OPEN for a long while. That is intended — with no calls, there is nothing to probe.

`FORCED_OPEN` is useful during planned maintenance of a dependency. `METRICS_ONLY` records statistics without blocking, which is how you should introduce a new breaker: observe for a few days, then set thresholds and enable blocking.

## 2. The defaults decide the size of a failure

With an untouched `CircuitBreakerConfig`, these are the values that apply. Source: v2.4.0.

| Setting | Default | What people get wrong |
|---|---|---|
| `failureRateThreshold` | 50% | Half the calls must fail. Too lenient for most APIs |
| `slowCallRateThreshold` | **100%** | At 100%, slow-call detection is effectively off |
| `slowCallDurationThreshold` | 60s | Meaningless for an API with a one or two second budget |
| `slidingWindowType` | `COUNT_BASED` | The window is the last 100 calls, not the last minute |
| `slidingWindowSize` | 100 | With low traffic this window can span hours |
| `minimumNumberOfCalls` | 100 | Below this sample size the breaker **never** opens |
| `permittedNumberOfCallsInHalfOpenState` | 10 | Recovery is judged on ten calls |
| `waitDurationInOpenState` | 60s | One minute of waiting once open |
| `maxWaitDurationInHalfOpenState` | 0s | 0 means no cap — HALF_OPEN can last forever |
| `automaticTransitionFromOpenToHalfOpenEnabled` | false | The next call triggers the transition |
| `ignoreExceptions` | none | Every exception counts as a failure |

### 2.1 `minimumNumberOfCalls = 100` — why your breaker never opens

This is the most common trap. Below the minimum sample, the failure rate is **-1**, and the state machine treats that as "below threshold".

```java
// CircuitBreakerMetrics.getFailureRate()
int bufferedCalls = snapshot.getTotalNumberOfCalls();
if (bufferedCalls == 0 || bufferedCalls < minimumNumberOfCalls) {
    return -1.0f;   // → BELOW_MINIMUM_CALLS_THRESHOLD, breaker stays closed
}
```

For an internal API that sees five calls a minute, reaching 100 calls takes twenty minutes. During those twenty minutes the downstream can be completely dead and the breaker stays CLOSED, so every request waits for its timeout. **If you installed a circuit breaker and nothing ever happens, this value is usually why.**

For low-traffic APIs, lower `minimumNumberOfCalls` to 10–20 and shrink `slidingWindowSize` with it. The relationship to keep is `minimumNumberOfCalls ≤ slidingWindowSize`.

### 2.2 `slowCallRateThreshold = 100%` — slow-call detection is off

A threshold of 100 means "every single call must be slow" before the slow-call rate trips. In practice the failure rate rises first, or nothing happens at all. The default `slowCallDurationThreshold` of 60 seconds is also far above most request budgets.

Latency failures do not show up well in a failure rate, because a three-second response that succeeds is counted as a success. But those seconds pile up, threads are consumed, and only then do failures start. **Slow calls are the trailer for failures, so they should trip before the failure rate does.**

```yaml
resilience4j:
  circuitbreaker:
    instances:
      inventory:
        failure-rate-threshold: 50
        slow-call-rate-threshold: 50
        slow-call-duration-threshold: 1s      # same order as the read timeout
        sliding-window-type: COUNT_BASED
        sliding-window-size: 30
        minimum-number-of-calls: 15
        permitted-number-of-calls-in-half-open-state: 5
        wait-duration-in-open-state: 10s
        max-wait-duration-in-half-open-state: 30s
        register-health-indicator: true
```

Note that `slowCallDurationThreshold` measures the **whole duration of one call**. With retries outside the breaker, one measurement covers all three attempts, so a one-second read timeout with three attempts makes anything over three seconds "slow". Set this value with the retry count in mind.

### 2.3 `COUNT_BASED` vs `TIME_BASED`

| | `COUNT_BASED` | `TIME_BASED` |
|---|---|---|
| Unit of the window | the last N calls | the last N seconds |
| When traffic grows | window shortens (faster reaction) | window length stays fixed |
| When traffic drops | window lengthens (slower reaction) | may run out of samples |
| Good for | steady-traffic APIs | bursty APIs |

With steady traffic, `COUNT_BASED` is easier to reason about. But at 4 a.m., when traffic collapses, the sample is too small and the breaker goes dull. In that kind of environment use `TIME_BASED` and read `slidingWindowSize` in seconds (for example 60).

v2.4.0 also added a synchronization strategy for the sliding window: `SYNCHRONIZED` by default, or `LOCK_FREE` to aggregate with CAS and no lock. `TIME_BASED` + `LOCK_FREE` with a `slidingWindowSize` below 2 is rejected by validation. It is not exposed as a Spring property, so set it through `CircuitBreakerConfig.custom()` or a customizer.

## 3. Resilience4j 2.4.0 — versions and threads

The reference version for this post is **2.4.0** (released 2026-03-14), the latest stable release, which includes the `resilience4j-spring-boot4` module for Spring Boot 4 / Spring Cloud 5. Two things changed in 2.3.0 (2025-01-03):

- **`Synchronized` → `ReentrantLock`**: avoids virtual-thread pinning, where a thread blocked inside a `synchronized` block keeps its carrier thread from doing anything else.
- **A lock-free sliding window**: an internal aggregation path built on CAS.

If you run Java 21+ with virtual threads, this matters. A circuit breaker and a retry sit in front of every request, so pinning there erases the benefit of virtual threads exactly where traffic concentrates.

```gradle
dependencies {
    implementation platform("io.github.resilience4j:resilience4j-bom:2.4.0")
    implementation "io.github.resilience4j:resilience4j-spring-boot4"
    implementation "org.springframework.boot:spring-boot-starter-aop"
    implementation "org.springframework.boot:spring-boot-starter-actuator"
}
```

The BOM keeps `resilience4j-circuitbreaker`, `retry` and `micrometer` on matching versions. Without the AOP starter, `@CircuitBreaker` and `@Retry` are silently ignored — no bean is registered, and nothing fails loudly.

## 4. Aspect order — how many times one failure counts

This is the core of the post. Put `@Retry` and `@CircuitBreaker` on the same method and you get two AOP proxies. **Which one is on the outside** decides how failures are counted. The default order is this:

```mermaid
flowchart TB
  R["Retry Aspect<br/>retryAspectOrder = LOWEST_PRECEDENCE - 5"]
  C["CircuitBreaker Aspect<br/>- 4"]
  L["RateLimiter Aspect<br/>- 3"]
  T["TimeLimiter Aspect<br/>- 2"]
  B["Bulkhead Aspect<br/>- 1"]
  F["the actual method call"]
  R --> C --> L --> T --> B --> F
```

In Spring, a **lower** `Ordered` value is further outside. The 2.4.0 defaults are:

| Property | Default | Position in the default chain |
|---|---|---|
| `resilience4j.retry.retryAspectOrder` | `Ordered.LOWEST_PRECEDENCE - 5` | outermost |
| `resilience4j.circuitbreaker.circuitBreakerAspectOrder` | `- 4` | second |
| `resilience4j.ratelimiter.rateLimiterAspectOrder` | `- 3` | third |
| `resilience4j.timelimiter.timeLimiterAspectOrder` | `- 2` | fourth |
| `resilience4j.bulkhead.bulkheadAspectOrder` | `- 1` | innermost |

So by default **Retry wraps CircuitBreaker.** When all three attempts fail, the breaker records **three** failures. Reverse the order and the whole retry bundle counts as **one**.

### 4.1 Why the default puts Retry outside

The order is deliberate, not an accident. Resilience4j maintainer RobWin explained it in issue #2383:

> "If a system is unavailable, but circuit breaker is still closed, then I want to count every request as a failure and not 3 or more retry attempts as a single failure. This would not prevent a retry storm."

The reasoning: when the downstream is down but our breaker is still CLOSED, **opening fast is the priority**. Collapsing three attempts into one failure makes the failure rate look a third of what it is, so the breaker opens late while retry traffic keeps flowing. Counting every attempt raises the rate threefold and opens the breaker sooner.

This behavior is now documented (#2387, #2444). The price is that **the `kind="failed"` value in Actuator metrics is larger than the number of user-visible failures.** Anyone reading failure rate on a dashboard has to know that.

### 4.2 Reversing it

If you want transient blips absorbed by retries and **only a fully failed retry bundle counted as one logical failure**, flip the order.

```yaml
resilience4j:
  circuitbreaker:
    circuitBreakerAspectOrder: 1
  retry:
    retryAspectOrder: 2
```

The absolute numbers do not matter; only their **relative order** does. A smaller value for the breaker puts it outside. The opposite problem then appears: when the downstream dies, the breaker opens late and more retry traffic escapes. If you choose this, adjust together:

- lower `failureRateThreshold` (for example 30%),
- keep `minimumNumberOfCalls` small so the decision comes quickly,
- retry in **one layer only** (see 4.5).

### 4.3 Controlling order in code

Composing decorators yourself makes the order visible in the code. Whatever goes on the outside wraps first.

```java
Supplier<Invoice> call = () -> billingClient.charge(orderId);

// Same as the default: Retry outside, so the breaker counts each attempt
Supplier<Invoice> retryOutside = Retry.decorateSupplier(
        retry, CircuitBreaker.decorateSupplier(circuitBreaker, call));

// Reversed: CircuitBreaker outside, so the retry bundle counts as one
Supplier<Invoice> circuitBreakerOutside = CircuitBreaker.decorateSupplier(
        circuitBreaker, Retry.decorateSupplier(retry, call));
```

The advantage is that the order shows up in code review. Two numbers in `application.yml` are easy to skim past.

One caveat: calling `this.other()` inside the same class bypasses the proxy, so the annotations are **silently ignored**. If a breaker seems not to be applied, check that first.

## 5. Five rules against retry storms

`RetryConfig` defaults are `maxAttempts = 3` (including the first call), `waitDuration = 500ms` fixed, and **every exception is retryable.** Combined, those three build a storm.

```mermaid
flowchart TB
  U["user or external client<br/>3 retries"] --> G["API gateway<br/>3 retries"]
  G --> S["our service A<br/>3 retries on the HTTP client"]
  S --> H["downstream service B<br/>over capacity"]
  H --> X["slow responses and 5xx"]
  X --> S
  X --> G
  X --> U
  N["amplification: 3 × 3 × 3 = 27x<br/>multiplied again by instance count"] -.-> H
```

### 5.1 A fixed 500ms is a synchronized retry

When every instance fails at the same moment, they all come back **at the same moment**, 500ms later. That is a regular wave hitting a service that is already falling over. Exponential backoff with jitter scatters the wave.

```yaml
resilience4j:
  retry:
    instances:
      inventory:
        max-attempts: 3
        wait-duration: 300ms
        enable-exponential-backoff: true
        exponential-backoff-multiplier: 2.0
        exponential-max-wait-duration: 2s
        enable-randomized-wait: true
        randomized-wait-factor: 0.5
        ignore-exceptions:
          - com.example.order.BusinessException
          - org.springframework.web.client.HttpClientErrorException
```

Waits become 300ms, 600ms, 1.2s, then vary within ±50% with `randomizedWaitFactor: 0.5`. The cap (`exponentialMaxWaitDuration`) is what keeps retries from blowing the request budget.

`randomizedWaitFactor` must be between 0 and 1; anything else throws `IllegalArgumentException` and the application will not start. Leave out `exponentialBackoffMultiplier` and the default is 1.5.

### 5.2 You are retrying exceptions that cannot succeed

The default retries everything. But a `400 Bad Request` or an "insufficient balance" business exception returns the same result however many times you send it. Those retries

- delay the user's response by exactly that much, and
- inflate the breaker's failure rate until **healthy calls get blocked too**.

Put 4xx errors and business exceptions in `ignore-exceptions`. If you list the same type in both `retry-exceptions` and `ignore-exceptions`, which one wins depends on version settings, so list it in only one.

### 5.3 Never retry a non-idempotent write

For a `POST` such as a payment or an order, a retry is a duplicate request. A network timeout is not "failed"; it is **"outcome unknown"**. The server may have completed the charge and only the response was lost.

To retry safely, attach an [idempotency key](/en/posts/idempotency-key-design/) so the server processes the request once. Retrying without one is a coin flip with money.

### 5.4 Retry only inside a deadline

Retries are not free: each attempt adds a timeout and each gap adds backoff. Take a five-second request budget.

```text
one attempt  = connect 500ms + read 1500ms = 2.0s
three attempts = 2.0 × 3 = 6.0s
backoff total = 300ms + 600ms = 0.9s
worst-case response = 6.9s   ← already past the 5s budget
```

When that number exceeds the budget, the user has already received a 504 and left by the time we start attempt three. You have two options: lower `read-timeout` to 800ms so the total fits, or lower `max-attempts` to 2. The order of work is always **outer budget → inner timeout → attempt count**.

### 5.5 Retry in one layer only

This is the rule with the biggest effect. Retry where the call is owned: if the gateway retries, the service does not; if the service retries, the client does not. Several layers each retrying multiplies.

If a gateway or service mesh can own the policy centrally, let it own retries and keep the application focused on idempotency and circuit breaking. Schemes that cap retries as a ratio of total requests — gRPC's retry throttling with `maxTokens` and `tokenRatio` — are the same idea: put a ceiling on retries so they cannot amplify a failure.

## 6. Fallbacks — tell "blocked" apart from "failed"

`fallbackMethod` turns an exception into a different response. The distinction that matters is **a blocked call** (`CallNotPermittedException`) versus **a failed call**. They mean different things to a user.

```java
@Service
public class BillingService {

    @CircuitBreaker(name = "billing", fallbackMethod = "chargeFallback")
    @Retry(name = "billing")
    public Invoice charge(String orderId, Money amount) {
        return billingClient.charge(orderId, amount);
    }

    // Blocked because the circuit is open: say "not right now" honestly
    private Invoice chargeFallback(String orderId, Money amount,
                                   CallNotPermittedException e) {
        log.warn("billing circuit open, order={}", orderId);
        return Invoice.pending(orderId);   // accepted, waiting to be processed
    }

    // The call itself failed, after retries were exhausted
    private Invoice chargeFallback(String orderId, Money amount, Exception e) {
        log.error("billing failed, order={}", orderId, e);
        throw new BillingUnavailableException(orderId, e);
    }
}
```

The rules for fallback methods are in the source.

- Same name and return type as the original, the same parameters, plus **one `Throwable` subtype at the end**.
- With several candidates, the one whose exception type is the **closest superclass** of the thrown exception wins (above, `CallNotPermittedException` goes to the first, everything else to the second).
- A typo in the name does not raise an error: you get a **WARN log and no fallback**, and the original exception propagates. That is why you eventually see `No fallback method match found`.

There is another trap. Set `fallbackMethod` on **both** `@Retry` and `@CircuitBreaker` and the inner aspect (CircuitBreaker, under the default order) runs its fallback first. The outer Retry then sees that call as a **success**. A failure that should have been retried is swallowed by the fallback. Put the fallback on **the outermost aspect only**.

### 6.1 Combining with Bulkhead and TimeLimiter

A circuit breaker protects you from a dead dependency; a bulkhead protects your own resources. They do different jobs.

| Component | Default | What it stops | When to use |
|---|---|---|---|
| CircuitBreaker | 50% failure rate, 100 samples | calls to a dead dependency | always, for remote dependencies |
| Bulkhead (semaphore) | 25 concurrent, 0 wait | one dependency consuming all your threads | next to a slow dependency |
| TimeLimiter | — | calls with no response living forever | async (`CompletionStage`) calls |

`@TimeLimiter` requires a **`CompletionStage` return type**. On a synchronous method it throws `CompletionStage expected.`. To bound a synchronous call, use the HTTP client's read timeout: it is more precise and holds fewer threads.

`Bulkhead`'s default `maxWaitDuration` is **0**: with no free permit it rejects immediately. That default is usually right — making callers wait is how threads pile up.

## 7. What to watch — metrics and logs

A circuit breaker is not set-and-forget. You need to see it open and close to know whether the thresholds fit. The Micrometer metric names are:

| Metric | Type | Tags | How to read it |
|---|---|---|---|
| `resilience4j.circuitbreaker.state` | Gauge | `name`, `state` | a series with `state="open"` at 1 means it is open |
| `resilience4j.circuitbreaker.calls` | Timer | `name`, `kind` | `kind` = successful, failed, ignored, not_permitted |
| `resilience4j.circuitbreaker.not.permitted.calls` | Counter | `name` | blocked calls — how much the breaker actually did |
| `resilience4j.circuitbreaker.buffered.calls` | Gauge | `name`, `kind` | samples in the window |
| `resilience4j.circuitbreaker.slow.calls` | Gauge | `name`, `kind` | slow calls |
| `resilience4j.circuitbreaker.failure.rate` | Gauge | `name` | -1 when the sample is too small |
| `resilience4j.retry.calls` | Counter | `name`, `kind` | success and failure, each with or without a retry |

A `failure.rate` of **-1** does not mean minus one percent; it means "not enough samples to compute". Rounding that to 0 on a dashboard hides the one state you most need to see. Leave the -1 visible.

In Prometheus the names change: dots become underscores, and a Timer gains `_seconds_count`.

```text
# instances whose breaker is open
resilience4j_circuitbreaker_state{state="open"} == 1

# share of blocked calls over the last five minutes
sum by (name) (rate(resilience4j_circuitbreaker_not_permitted_calls_total[5m]))

# calls that failed after retrying — the storm signal
sum by (name) (rate(resilience4j_retry_calls_total{kind="failed_with_retry"}[5m]))
```

When the last metric jumps, retries are working and the downstream is dying. Adding retries at that moment makes it worse.

Log the transitions.

```java
@Bean
ApplicationRunner circuitBreakerLogging(CircuitBreakerRegistry registry) {
    return args -> registry.getAllCircuitBreakers().forEach(cb ->
        cb.getEventPublisher().onStateTransition(event ->
            log.warn("circuit {} : {} -> {}",
                event.getCircuitBreakerName(),
                event.getStateTransition().getFromState(),
                event.getStateTransition().getToState())));
}
```

Also log the failure rate and sample count at the time of the transition (`getCircuitBreaker().getMetrics()`), which makes threshold tuning far easier.

## 8. Rollout order

If you are adding this to a running service, this order is safe.

1. **List what each call needs.** For every remote dependency: breaker, whether a retry is safe (idempotency), and the request budget.
2. **Pick one retry layer.** Gateway, mesh or application — one of them retries; turn the rest off.
3. **Decide the Aspect order.** The default (Retry outside) inflates metrics and opens the breaker sooner. Reversed, metrics are accurate but the breaker opens later. Write down why.
4. **Fit `minimumNumberOfCalls` to traffic.** Aim for one or two minutes of calls, not 100 blanket samples.
5. **Turn on slow-call detection.** `slowCallRateThreshold` around 50%, `slowCallDurationThreshold` near the read timeout.
6. **Add exponential backoff and jitter.** Do not keep a fixed 500ms.
7. **Exclude 4xx and business exceptions** with `ignore-exceptions` so the failure rate stays honest.
8. **Do the deadline arithmetic.** `max-attempts × (connect + read) + backoff ≤ request budget`.
9. **Put the fallback on the outermost aspect only**, and distinguish blocked from failed.
10. **Dashboard the metrics and transition logs**: `state`, `not_permitted`, `failed_with_retry`, `failure.rate` (including -1).
11. **Run in observation mode for a few days.** `METRICS_ONLY` or a very lenient threshold first, then enable blocking.

## Wrapping up

Circuit breakers and retries do not remove failures; they **decide how far a failure spreads**. Configured badly, retries become an amplifier and the breaker becomes decoration that never opens.

Three sentences:

- **Suspect the defaults first.** `minimumNumberOfCalls` of 100 and `slowCallRateThreshold` of 100% mean "do nothing" for most services.
- **Aspect order decides the unit of failure.** By default one retry attempt is one failure, and that is a deliberate choice against retry storms. Reverse it only if you know why.
- **Retry in one layer, inside a deadline, for idempotent calls only.** If you cannot meet all three, removing retries is better.

Get those right, and the day a dependency dies you get "this one feature is briefly unavailable" instead of 27 times the traffic.
