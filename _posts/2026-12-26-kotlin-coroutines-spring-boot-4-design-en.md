---
layout: post
title: "Kotlin Coroutines in Practice: Structured Concurrency, Cancellation, and Spring Boot 4"
summary: "Structured concurrency, cancellation traps, dispatcher choice, Flow backpressure, Spring Boot 4.2 vs virtual threads, and runTest on kotlinx.coroutines 1.11.0."
image: /img/og/kotlin-coroutines-spring-boot-4-design-en.png
image_alt: "Kotlin Coroutines in Practice: Structured Concurrency, Cancellation, and Spring Boot 4"
category: Dev
lang: en
ref: kotlin-coroutines-spring-boot-4-design
permalink: /en/posts/kotlin-coroutines-spring-boot-4-design/
---

<dl class="facts">
  <div><dt>Latest GA</dt><dd class="long">1.11.0 <small>May 8</small></dd></div>
  <div><dt>Kotlin baseline</dt><dd class="long">2.4.21 <small>Boot 4.2</small></dd></div>
  <div><dt>Next release</dt><dd class="long">1.12.0 <small>rc01</small></dd></div>
  <div><dt>Virtual threads</dt><dd class="long">MVC + VT</dd></div>
</dl>

The hope that adding `suspend fun` turns blocking code into non-blocking code breaks at the first incident. Coroutines do not remove threads. They yield a thread **cooperatively** at suspension points, and both sides of that deal — resuming a suspended coroutine and actually stopping a cancelled one — depend on your code cooperating too. So the decisions that come before syntax are: **who owns this coroutine's lifetime**, and **where the exception flows when it fails**.

Here is the baseline. Spring Boot 4.2.0 manages kotlinx.coroutines **1.11.0** (GA 2026-05-08), Kotlin **2.4.21**, and Spring Framework **7.1.0**. On 2026-12-18, **1.12.0-rc01** landed with `nonCancellable`, the `await` to `consume` rename, and a fix for `limitedParallelism` starvation — long-standing items finally moving. This article is written against 1.11.0 and flags what changes in 1.12.0-rc01 as it goes.

Chapter 1 sets up structured concurrency, then chapter 2 covers cancellation and exceptions, chapter 3 dispatchers, chapter 4 Flow and backpressure, chapter 5 Spring Boot 4.2 integration and the virtual threads comparison, and chapter 6 testing, observability, and a checklist. If you want to compare thread models first, [Virtual threads in Spring Boot 4](/en/posts/spring-boot-4-virtual-threads/) and [Timeout & Connection Pool Design](/en/posts/timeout-and-connection-pool-design/) already cover the stack; this piece focuses on the coroutine choices and their boundaries.

1. Execution model and structured concurrency — `CoroutineScope`, `Job` vs `SupervisorJob`, `coroutineScope` vs `supervisorScope`
2. Cancellation and exception propagation pitfalls — swallowing `CancellationException`, `CoroutineExceptionHandler`, `nonCancellable`
3. Picking dispatchers and isolating blocking calls — `Default`, `IO`, `limitedParallelism()`, timeouts
4. Flow, Channel, and backpressure — cold vs hot, `buffer`, `conflate`, `collectLatest`, `flatMapMerge`
5. Spring Boot 4.2 and Framework 7.1 integration — coroutine controllers, context propagation, MVC + VT
6. Testing, observability, and a 12-point checklist — `runTest`, `DebugProbes`, OpenTelemetry

## 1. Execution model and structured concurrency

### 1.1 What coroutines change and what they do not

A `suspend fun` is compiled into a **state machine** that hands the actual thread back to its caller at each suspension point. When a coroutine reaches `delay`, `await`, or `withContext`, that thread goes off to run other coroutines. That is how thousands of coroutines take turns on eight threads.

What does not change is just as clear.

- `Thread.sleep`, JDBC, and blocking HTTP clients **still hold a thread**. Calling them inside a coroutine does not yield.
- Coroutines have small or no stacks. On a library API bound to a dispatcher, a single blocking call can eat the entire concurrency of the `Default` pool — one thread per CPU core.
- The real gain is not speed but **rules for lifetime and failure**: the parent-child tree, cancellation propagation, exception propagation, and structured waiting are enforced by code.

### 1.2 Scope, Job, parent and child

Calling `launch` or `async` inside `coroutineScope { }` makes the new coroutine a **child**. The parent does not return until all children finish. When one child fails with an exception, its siblings are cancelled and the exception travels up to the parent. When the caller is cancelled, every child is cancelled with it. Those three sentences are all of structured concurrency.

```kotlin
suspend fun loadDashboard(userId: String): Dashboard = coroutineScope {
    val profile = async { profileClient.fetch(userId) }
    val orders = async { orderClient.recent(userId) }
    Dashboard(profile.await(), orders.await())
}
```

The difference between `coroutineScope` and `supervisorScope` is **whether failure spreads to siblings**. If the recommendation lookup failing should still leave the profile and orders visible, isolate it.

```kotlin
suspend fun <T> Deferred<T>.awaitOrNull(): T? = try {
    await()
} catch (e: CancellationException) {
    throw e
} catch (e: Exception) {
    null
}

suspend fun enrich(userId: String): Enriched = supervisorScope {
    val profile = async { profileClient.fetch(userId) }
    val recommendations = async { recommendClient.fetch(userId) }
    Enriched(profile.await(), recommendations.awaitOrNull())
}
```

The catch is rethrowing `CancellationException` from inside `catch (e: Exception)`. That pattern is the subject of chapter 2.

| Mechanism | Child failure hits siblings | Reaches the caller | Where it belongs |
|---|---|---|---|
| `coroutineScope { }` | Propagates — siblings cancelled | Rethrown to the caller | One request's parallel work |
| `supervisorScope { }` | Isolated — siblings keep running | At `await()` of the failed child | When some parts may fail and the rest must survive |
| Long-lived `CoroutineScope` with `SupervisorJob()` | Isolated | Not directly (`CoroutineExceptionHandler`) | Scopes owned by services and components |
| Passing `Job()` directly to a builder | Structure is severed | Caller never learns | Do not use |

### 1.3 Four anti-patterns that break the structure

**① `GlobalScope`** — no parent means it keeps running after the caller is cancelled and after the request ends. There is no way to cancel it and no way to receive its failure. The Spring Framework controller example even uses `GlobalScope.async` for its `/deferred` endpoint; do not copy it verbatim.

**② Passing `Job()` to a builder** — `launch(Job()) { ... }` or `async(Job() + Dispatchers.IO) { ... }` swaps the parent's Job for a fresh one. The parent neither waits for it, nor cancels it, nor receives its failure. kotlinx.coroutines **1.11.0** added lint functions that mark passing a `Job` to coroutine builders as deprecated (#4435). It is a lint warning, not a compile error, so your IDE and static analysis need to be on.

**③ Creating `CoroutineScope(Dispatchers.IO)` on the spot inside a service** — the moment you create a scope nobody knows who cancels it, and it becomes an orphan. Inject the scope into the component (in Spring, register a `CoroutineScope` bean) and tie its lifetime to application shutdown.

**④ `runBlocking` on the request path** — it pins an event loop or pool thread while waiting. Use it only in tests and `main`, never inside a `suspend` function. Also note that when a child of the `runBlocking` scope fails, cancellation propagation and waiting do not behave like plain synchronous code.

### 1.4 The whole picture

```mermaid
flowchart TB
  S["@RestController suspend function<br/>request scope"] --> CS["coroutineScope<br/>waits for every child"]
  CS --> A1["async: profile lookup<br/>withContext IO"]
  CS --> A2["async: recent orders<br/>withContext IO"]
  CS --> A3["async: recommendations<br/>Default dispatcher"]
  A1 --> J["parent Job<br/>completes when children do"]
  A2 --> J
  A3 --> J
  J --> R["assemble response and return"]
  A2 -.->|"exception"| X["cancel siblings<br/>propagate to parent"]
  X --> EH["CoroutineExceptionHandler<br/>invoked on root scopes only"]
```

### 1.5 Five decisions to make first

1. Who owns each request or job's lifetime — `coroutineScope`, `supervisorScope`, or a long-lived scope (chapters 1–2)
2. Whether your code takes cancellation and timeouts cooperatively — do you rethrow `CancellationException` (chapter 2)
3. Which dispatcher isolates blocking work, and how you cap its concurrency (chapter 3)
4. Whether a stream stays a cold `Flow` or becomes a shared hot `StateFlow`/`SharedFlow`, and where backpressure lives (chapter 4)
5. Which runtime you standardize on — Spring MVC + virtual threads, or WebFlux + coroutines (chapter 5)

## 2. Cancellation and exception propagation pitfalls

### 2.1 Cooperative cancellation

`Job.cancel()` does not kill a coroutine on the spot. It only flips the state to "please cancel". The coroutine receives `CancellationException` at its next suspension point. If a long loop or blocking call sits between two suspension points, cancellation is ignored for that whole stretch.

```kotlin
suspend fun processAll(items: List<Item>) = coroutineScope {
    for (item in items) {
        ensureActive()          // throws CancellationException if cancelled
        process(item)           // even non-suspending heavy work stops before the next item
    }
}
```

- `ensureActive()` — throws `CancellationException` immediately if the coroutine is cancelled. `isActive` only returns a boolean.
- `yield()` — hands the current thread to other coroutines and checks cancellation.
- For blocking calls, wrap with `runInterruptible` so `Thread.interrupt()` reaches the thread. JDBC drivers vary in whether they honour interrupts, so pair it with socket timeouts and `withTimeout`.
- Cleanup blocks (`finally`) also run in a cancelled state. Suspending calls inside them fail immediately, which is why section 2.4's `nonCancellable` matters.

### 2.2 Code that swallows CancellationException

The most common bug — and the one found latest.

```kotlin
// Wrong: cancellation gets swallowed
suspend fun load(id: String): User? = runCatching {
    api.fetch(id)
}.getOrNull()
```

`runCatching` catches every `Throwable`. If the caller times out or the request is cancelled and `CancellationException` is thrown, it turns into `null` and returns normally. The caller assumes the work completed and moves on, while the coroutine that was supposedly cancelled keeps running, holding DB connections and CPU. `catch (e: Exception)` swallows it just the same, because `CancellationException` is a subtype of `Exception`.

```kotlin
// Right: rethrow cancellation, handle only business failures
suspend fun load(id: String): User? = try {
    api.fetch(id)
} catch (e: CancellationException) {
    throw e
} catch (e: IOException) {
    null
}
```

- `TimeoutCancellationException`, thrown by `withTimeout`, is also a `CancellationException`. To catch only timeouts, use `catch (e: TimeoutCancellationException)` and let other cancellation through.
- An exception thrown inside `finally` replaces the original exception. Log cleanup failures and keep the original.
- The `Flow.catch { }` operator handles upstream exceptions, not exceptions thrown by cooperative cancellation; the same `try/catch` rules apply inside `collect`.
- Spring's `@Transactional` proxy rolls back by default only on `RuntimeException` and `Error`. A `CancellationException` leaking out of the coroutine boundary can leave transaction handling in a strange state. Keep the transaction boundary inside `withContext`/`coroutineScope` and let cancellation pass through. Transaction pitfalls are covered in [Spring `@Transactional` Pitfalls](/en/posts/spring-transactional-pitfalls/).

### 2.3 launch vs async, and where CoroutineExceptionHandler actually works

| Builder | Exception to siblings and parent | How the caller receives it | Handler |
|---|---|---|---|
| `launch` | Propagates immediately — siblings cancelled | Cannot (returns only a `Job`) | `CoroutineExceptionHandler` on the root coroutine |
| `async` | Propagates to the parent — siblings cancelled | Rethrown at `Deferred.await()` | Not invoked when awaited |
| `withContext` | Thrown straight to the caller | `try/catch` | None |
| `coroutineScope` | Child failure cancels siblings, thrown to the caller | `try/catch` | Child handlers are ignored |
| `supervisorScope` | Isolated — siblings keep running | At `await()` of the failed child | For root children |

`CoroutineExceptionHandler` is not the catch-all its name suggests.

- **It is invoked only when it sits in the context of a root coroutine.** Put it in a child that propagates exceptions to its parent and it is ignored. That is why it goes on `CoroutineScope(SupervisorJob() + handler)` or a top-level `launch`.
- It never handles `CancellationException`; normal cancellation is not an error.
- `async` stores the exception in its `Deferred` and rethrows it at `await()`, so if the caller handles it the handler never runs. Create an `async` inside `supervisorScope` and forget to `await` it, and the exception disappears silently.
- On the JVM, an unhandled exception eventually reaches the thread's `UncaughtExceptionHandler`. Attach global logging and alerting there, and keep per-coroutine context in `CoroutineName` and MDC.

```kotlin
val handler = CoroutineExceptionHandler { _, e ->
    log.error("unhandled coroutine exception", e)
}

// Application-lifetime scope: exceptions from root children reach the handler
@Bean(destroyMethod = "cancel")
fun applicationScope(): CoroutineScope =
    CoroutineScope(SupervisorJob() + Dispatchers.Default + handler)
```

### 2.4 Cleanup — from `withContext(NonCancellable)` to `nonCancellable`

Call a suspending function in `finally` to close a connection or delete a temp file, and because the coroutine is already cancelled it fails with `CancellationException` at the first suspension point. The long-standing answer was `withContext(NonCancellable)`.

```kotlin
// 1.11.0 and earlier
try {
    stream.writeTo(file)
} finally {
    withContext(NonCancellable) {
        stream.close()
    }
}
```

`NonCancellable` is an object implementing `Job`, and using it anywhere other than `withContext` breaks structured concurrency. Mix another element in, as in `withContext(NonCancellable + Dispatchers.IO)`, and the dispatch back to the original dispatcher at the end of the block can throw `CancellationException` because of **prompt cancellation**, masking the original exception. That is why the official docs say to pass only `NonCancellable` to `withContext` and switch dispatchers inside.

**1.12.0-rc01** removes that trap by adding **`nonCancellable { }`** (#4768).

```kotlin
// 1.12.0-rc01+
try {
    stream.writeTo(file)
} finally {
    nonCancellable {
        withContext(Dispatchers.IO) { stream.close() }
    }
}
```

`nonCancellable` takes a `CoroutineScope` block like `coroutineScope` and runs it to completion regardless of the caller's cancellation. Children launched inside are awaited too. In exchange, it has **no prompt cancellation guarantee**: right after it exits, nothing re-checks whether the caller was cancelled, so call `ensureActive()` once if more work follows the cleanup.

- In 1.12.0-rc01 the `NonCancellable` object is deprecated at WARNING level, planned as ERROR in 1.13 and HIDDEN in 1.14. `nonCancellable` ships without an experimental marker.
- Projects still on 1.11.0 can keep `withContext(NonCancellable)` as long as they never mix other context elements into it.

### 2.5 Kotlin 2.4.20 — `StackTraceRecoverable`

Coroutine stack trace recovery creates a copy of an exception when one coroutine throws it and another rethrows it, so the trace shows both where it originated and where it was rethrown. Until now it worked automatically only for exceptions whose constructors take a message, a cause, both, or nothing. Exceptions with **extra required arguments**, such as an error code, could not be copied and lost their coroutine context in the trace.

**Kotlin 2.4.20** (2026-09-07) adds the `StackTraceRecoverable` interface to the standard library, letting a library define how to copy its exception without depending on `kotlinx.coroutines` (KT-86595).

```kotlin
@OptIn(ExperimentalStdlibCoroutineSupportApi::class)
class PaymentDeclinedException private constructor(
    val code: Int,
    cause: Throwable?,
) : IllegalStateException("Payment declined with code $code", cause),
    StackTraceRecoverable {

    constructor(code: Int) : this(code, null)

    override fun copyForStackTraceRecovery(): PaymentDeclinedException =
        PaymentDeclinedException(code, this)
}
```

- `copyForStackTraceRecovery()` returns the new instance, or `null` if you do not want a copy made.
- Opt in with `@OptIn(ExperimentalStdlibCoroutineSupportApi::class)`. The interface exists on every target, but `kotlinx.coroutines` only uses it on the JVM.
- **1.12.0-rc01** also fixes a crash in stack trace recovery when classes are removed from the classpath (#4677).
- The same 2.4.20 release makes `when`-via-`invokedynamic` compilation Stable and on by default for JVM 21+ targets (KT-78079). Unrelated to coroutines, but it changes the bytecode of the Kotlin 2.4.21 that Boot 4.2 manages.

### 2.6 How cancellation and exceptions flow

```mermaid
flowchart TB
  P["parent coroutine<br/>coroutineScope"] --> C1["child A: launch"]
  P --> C2["child B: async"]
  C1 -.->|"RuntimeException"| PX["propagate to parent"]
  C2 -.->|"IOException"| F["exception held in Deferred"]
  F -->|"await called"| PX
  PX --> CC["siblings A and B cancelled<br/>CancellationException"]
  CC --> CE["finally cleanup block<br/>wrap in nonCancellable"]
  PX --> H{"is it a root coroutine"}
  H -->|"yes"| EH["CoroutineExceptionHandler<br/>or default thread handler"]
  H -->|"no"| UP["propagate to ancestor Job"]
```

## 3. Picking dispatchers and isolating blocking calls

### 3.1 Default, IO, Unconfined

| Dispatcher | Threads | Default size | Where it belongs |
|---|---|---|---|
| `Dispatchers.Default` | Shared pool (`DefaultDispatcher-worker-N`) | `max(2, CPU cores)` | CPU work, suspending APIs |
| `Dispatchers.IO` | Same pool as `Default` | Parallel blocking limit `max(64, cores)`, tuned via `kotlinx.coroutines.io.parallelism` | JDBC, files, blocking HTTP |
| `Dispatchers.Main` | UI thread | 1 | UI updates on Android and JavaFX |
| `Dispatchers.Unconfined` | Whatever thread resumed the coroutine | None | Tests and special cases; never a default in application code |

Three implementation details are worth knowing.

- `Default` and `IO` **share one thread pool**. Moving from `Default` to `withContext(Dispatchers.IO)` usually continues on the same thread best-effort, with no actual thread switch.
- The `IO` limit is not a strict thread count but a limit on **blocking tasks running at the same time**. Threads in start-up or shutdown can briefly exceed it.
- Views created with `IO.limitedParallelism(n)` are not bound by `IO`'s limit (elasticity). Conceptually they sit on an unlimited pool and share threads in steady state. So `IO` (64) plus a `limitedParallelism(100)` view can peak at `64 + 100` concurrent tasks.

### 3.2 limitedParallelism — named, dedicated views

When an external API or database accepts only so many concurrent calls, put that number in code.

```kotlin
private val dbDispatcher = Dispatchers.IO.limitedParallelism(16, "db")
private val paymentDispatcher = Dispatchers.IO.limitedParallelism(4, "payment-gateway")
```

- The second `name` argument has been available since 1.9.0 (#4023). Thread dumps and DebugProbes then show which view a thread belongs to.
- `limitedParallelism(1)` serializes access. It is **an ordering guarantee, not a lock** protecting shared state; a nested call that re-enters the same view waits forever.
- A busy view created with `Default.limitedParallelism(n)` could starve all of `Dispatchers.Default` (#4802). **1.12.0-rc01** fixes this by making worker redispatch a fairness request (#4804). The same release fixes no-progress bugs in `IO` and `Default` (#4743, #4528, #4751). If you run busy limited views on `Default`, plan to move once 1.12 goes GA.

### 3.3 The cost of a withContext switch

`withContext` is not an operation that always jumps to another thread.

- **Same dispatcher** takes the fast path where `isDispatchNeeded()` returns false, running the block without a dispatch.
- `Default` ↔ `IO` share a pool, so in most cases execution continues on the same thread.
- Custom dispatchers and transitions into a `limitedParallelism` view pay a real dispatch.

So there are two rules. Do not wrap every small function in `withContext(Dispatchers.IO)`; **wrap the whole blocking section once**. And remember that `withContext` honours **prompt cancellation**: even if the block succeeded, if cancellation is detected on the way back to the original dispatcher, it throws `CancellationException`. Cancellation wins over the block's result.

### 3.4 Isolating JDBC and blocking I/O

JPA, JDBC, and MyBatis are synchronous by declaration. Called from a coroutine, they hold the calling thread. Called directly on a WebFlux request thread (the event loop), they block that thread and every other request on it.

```kotlin
@Repository
class OrderRepository(private val jdbc: JdbcClient) {

    suspend fun find(id: Long): Order? = withContext(dbDispatcher) {
        jdbc.sql("select * from orders where id = ?")
            .param(id)
            .query(OrderRow::class.java)
            .optional()
            .orElse(null)
    }
}
```

- Put the isolation point **in one place at the repository or client adapter boundary**. Let `withContext` spread into controllers and services and the dispatcher becomes a concern of business code.
- `runInterruptible { ... }` tries `Thread.interrupt()` when cancellation arrives during a blocking call. It suits calls that react to interrupts, such as socket reads, and does nothing for drivers that ignore interrupts.
- If the connection pool allows fewer concurrent queries than the dispatcher's parallelism, the bottleneck is the **HikariCP wait queue**, not the coroutines. Size the pool and its timeouts together (section 5.7).
- On JDK 21+ you can use a virtual-thread executor as a dedicated dispatcher (`Executors.newVirtualThreadPerTaskExecutor().asCoroutineDispatcher()`). It helps clients with lots of blocking calls, but virtual-thread constraints such as pinning and pool configuration come along with it.

### 3.5 1.11.0 — CoroutineDispatcher as a context key is deprecated

Up to 1.10, you retrieved the current dispatcher with `coroutineContext[CoroutineDispatcher]`. **1.11.0** deprecates using `CoroutineDispatcher` as a coroutine context key and points to `ContinuationInterceptor` (#4333).

```kotlin
// 1.10 and earlier
val dispatcher = coroutineContext[CoroutineDispatcher] ?: Dispatchers.Default

// 1.11.0+
val dispatcher =
    coroutineContext[ContinuationInterceptor] as? CoroutineDispatcher ?: Dispatchers.Default
```

Search your utility functions and interceptors that used the dispatcher as a key and switch them. Other small additions in 1.11.0 include `CompletableDeferred.asDeferred` (a read-only `Deferred` view, #4408) and a `StateFlow`-returning overload of `StateFlow.onSubscription` (#4275).

### 3.6 Timeouts — `withTimeout` and `withTimeoutOrNull`

```kotlin
val user = withTimeout(300.milliseconds) { userClient.fetch(id) }
val cached = withTimeoutOrNull(50.milliseconds) { cache.get(id) }   // null on timeout
```

- `withTimeout` throws `TimeoutCancellationException` when time runs out. It is a subtype of `CancellationException`, so the rules of section 2.2 apply. Catch it with `catch (e: Exception)` and a timeout looks like a normal flow while cancellation propagation is cut.
- `withTimeoutOrNull` turns the timeout into `null`. Use it only for optional lookups; for required dependencies use `withTimeout` so the failure is visible.
- `withTimeout` is **cooperative**. It does not stop a blocking call. If JDBC sits inside the timeout, add `runInterruptible` or socket timeouts.
- When nesting, the outer budget must exceed the inner. With a 5-second request budget, inner calls get 1–2 seconds and only wait for what remains. Layered budgets and `statement_timeout` are covered in [Timeout & Connection Pool Design](/en/posts/timeout-and-connection-pool-design/).
- When combining coroutine timeouts with retries, keep attempt count and total budget separate. For retry storms see [Circuit Breaker and Retry Design](/en/posts/circuit-breaker-and-retry-design/).

### 3.7 Picking a dispatcher

```mermaid
flowchart TD
  Q["Does this work hold a thread while waiting"] -->|"No: CPU work or suspending API"| D["Dispatchers.Default"]
  Q -->|"Yes: JDBC, files, blocking HTTP"| IO["Dispatchers.IO<br/>limit max(64, cores)"]
  D --> DQ{"Need serialization"}
  DQ -->|"Yes"| D1["Default.limitedParallelism(1)"]
  DQ -->|"No"| D2["Shared Default pool"]
  IO --> IQ{"Cap concurrency to<br/>an external limit"}
  IQ -->|"Yes"| I1["IO.limitedParallelism(n, name)"]
  IQ -->|"No"| I2["Shared IO view"]
  I1 --> T["withTimeout or withTimeoutOrNull as the cap"]
  I2 --> T
```

## 4. Flow, Channel, and backpressure

### 4.1 Cold Flow and hot StateFlow and SharedFlow

| Kind | When it produces | Value retained | Typical use |
|---|---|---|---|
| `Flow` | Fresh run per collection (cold) | None | Query pipelines, streaming responses |
| `StateFlow` | Always alive (hot) | One latest value; equal values conflated | UI and request state, cache snapshots |
| `SharedFlow` | Always alive (hot) | Configured by `replay` and `extraBufferCapacity` | Event broadcast |
| `Channel` | Buffered from creation | `capacity` (rendezvous by default) | Work distribution (fan-out), single consumer (actor) |

- With a `Flow`, **the collector sets the production pace.** `emit` suspends until the consumer handles the value, which gives you natural backpressure.
- `StateFlow` always has a current value readable via `.value`. Equal values (`equals`) are not re-emitted, and a new collector immediately receives the latest value.
- `SharedFlow` has a default buffer of 0. To deliver to several collectors without loss, set `extraBufferCapacity` — or decide how to drop slow collectors with `onBufferOverflow`.
- A `Channel` is rendezvous by default: `send` and `receive` meet before either proceeds. Set the buffer with `capacity` and use it as a work queue between coroutines.

### 4.2 buffer, conflate, collectLatest

A plain `Flow` runs producer and consumer in one sequential line. Slow consumption makes production slow too. `buffer`, `conflate`, and `collectLatest` put a buffer between them.

```kotlin
// The producer may run 16 ahead, the consumer processes in order
priceFeed.flowOn(Dispatchers.IO)
    .buffer(16)
    .collect { price -> update(price) }

// Drop intermediate values and handle only the latest — UI, dashboards
priceFeed.conflate().collect { price -> render(price) }

// Cancel the previous handling block on a new value — search, autocomplete
queryChanges.collectLatest { query -> search(query) }
```

| Operator | What it does | Watch out for |
|---|---|---|
| `buffer(n)` | Puts a channel of capacity n between producer and consumer | Order preserved, n values in memory |
| `conflate()` | Buffer of 1 with `DROP_OLDEST` — consume only the latest | Only where losing intermediate values is acceptable |
| `collectLatest { }` | Cancels the previous block when a new value arrives | Put cleanup (`finally`) inside the block |
| `flowOn(dispatcher)` | Changes the context of **upstream** operators and producer | The downstream `collect` keeps the collector's dispatcher |
| `channelFlow { }` | Concurrent production from several coroutines via `send` | Awaits child coroutines structurally |
| `buffer(n, BufferOverflow.DROP_OLDEST)` | Drops the oldest value when the buffer is full | Default is `SUSPEND` |

Where you place `flowOn` matters. It applies **only above itself**, never to the collector. So a blocking call inside `collect` is not moved by `flowOn(Dispatchers.IO)`; wrap the collection in `withContext` instead, or put `flowOn` at the head of the pipeline.

### 4.3 flatMapMerge and flatMapLatest

Use these when one event fans out into several asynchronous lookups.

```kotlin
suspend fun enrichAll(ids: List<Long>): List<Detail> =
    ids.asFlow()
        .flatMapMerge(concurrency = 8) { id ->
            flow { emit(detailClient.fetch(id)) }.flowOn(dbDispatcher)
        }
        .toList()
```

- `flatMapMerge(concurrency)` runs inner flows in parallel up to the limit and emits results as they arrive. It is the default choice when turning N+1 lookups into coroutines.
- `flatMapLatest` cancels the previous inner flow when a new value arrives — the pattern for discarding a stale lookup when the query changes.
- `flatMapConcat` emits inner flows one at a time. Use it only when order is part of the meaning.
- **1.12.0-rc01** fixes `flatMapMerge` not starting its upstream atomically (#4815) and `buffer` not fusing after `merge` and `flatMapMerge` (#4795).

### 4.4 What changed in 1.11.0 and 1.12.0-rc01

| Version | Change | Impact in practice |
|---|---|---|
| 1.11.0 | `SharedFlow.asFlow()` added (#4530) | Pass a hot stream as a `Flow` type without collectors relying on hot semantics. `replay` and buffer behaviour are unchanged |
| 1.11.0 | Terminal Flow operators that build a `Map` — `associate`, `associateBy`, `associateWith`, `groupBy` (#1541) | No more `toList().toMap()` workaround |
| 1.11.0 | Overload of `StateFlow.collectLatest` returning `Nothing` (#4454) | The compiler finds unreachable code after `collectLatest` |
| 1.11.0 | Fixed `SharedFlow` invalid state when a subscriber and an emitter cancel simultaneously (#4583); `flowOn` mishandling `ThreadContextElement` updates (#4403) | Upgrade recommended |
| 1.12.0-rc01 | `flow` emission about 20% faster on straightforward no-dispatch paths (#4767) | Noticeable on hot pipelines |
| 1.12.0-rc01 | Flow emissions not restoring thread context elements in some cases (#4754); `SharedFlow` with no buffer occasionally missing emissions (#4759) | Fixes context and event loss |
| 1.12.0-rc01 | `await` overloads that cancelled their source renamed to `consume` (#4329), with `mayInterruptIfRunning` added (#4814) | Code using `await()` on `Future` (`kotlinx-coroutines-jdk8`) or `kotlinx-coroutines-guava` moves to `consume()`. `Deferred.await()` is unchanged |

The `consume` rename separates two kinds of `await`. `Deferred.await()` can be called by several consumers independently without cancelling the source, but `Future.await()` from `kotlinx-coroutines-jdk8` and guava cancels the `Future` itself when the waiting coroutine is cancelled. Same name, different behaviour from `future.asDeferred().await()` — that was the confusion. Now the source-cancelling side is `consume()`, and `Future.consume()` takes `mayInterruptIfRunning` to choose whether cancellation calls `cancel(true)`.

One more: **1.12.0-rc01** adds a `plus` function for `MDCContext` in `kotlinx-coroutines-slf4j` (#4600), simplifying code that merges an MDC map into the context.

### 4.5 Practical patterns for state and event streams

When a service owns a hot stream and shares it among consumers, the most common shape is `stateIn` and `shareIn`.

```kotlin
class PriceService(
    private val client: PriceClient,
    scope: CoroutineScope,
) {
    private val refresh = MutableSharedFlow<Unit>(extraBufferCapacity = 1)

    val prices: StateFlow<Map<String, Price>> = refresh
        .flatMapLatest { flow { emit(client.fetchAll()) }.flowOn(Dispatchers.IO) }
        .catch { e -> log.warn("price refresh failed", e); emit(emptyMap()) }
        .stateIn(scope, SharingStarted.WhileSubscribed(5_000), emptyMap())

    fun refresh() { refresh.tryEmit(Unit) }
}
```

- The third argument to `stateIn` is the initial value. `SharingStarted` decides what the upstream does when there are no collectors. `WhileSubscribed(5_000)` keeps the upstream alive for 5 seconds after the last collector leaves, so rotations and brief re-subscriptions do not refetch.
- `shareIn` produces a `SharedFlow` without an initial value. Use it for event broadcast, stating `replay` and the buffer policy explicitly.
- `tryEmit` fails without a buffer. For a signal that must not be lost, use `capacity = 0` and call the suspending `emit` of `MutableSharedFlow`.
- When the scope passed to `stateIn` ends, the stream ends too. Passing a request scope ends it with the request, so usually you inject an application-lifetime scope.
- For exporting real-time streams over HTTP (SSE, WebSocket), see [SSE vs WebSocket in Practice](/en/posts/sse-vs-websocket-realtime-design/).

## 5. Spring Boot 4.2 and Framework 7.1 integration vs virtual threads

### 5.1 Baseline

| Item | With Spring Boot 4.2.0 | Note |
|---|---|---|
| Spring Framework | `7.1.0` | Patch `7.1.1` |
| Kotlin | `2.4.21` | BOM-managed. Minimum baseline 2.2 (`apiVersion` and `languageVersion=2.2`) |
| kotlinx.coroutines | `1.11.0` | BOM-managed. 1.12.0 is still rc01 |
| `io.micrometer:context-propagation` | `1.2.1` | Required for automatic coroutine context propagation |
| `org.jspecify:jspecify` | `1.0.1` | Translated to Kotlin null-safety |
| Patch release | `4.2.1` (2026-12-18) | 4.2.0 shipped 2026-11-19 |

Spring Boot 4.0 and Framework 7.0 set a Kotlin 2.2 baseline, 4.1 moved to Kotlin 2.3, and **4.2 and Framework 7.1 leverage Kotlin 2.4**. Libraries should keep a 2.2 stdlib baseline (`apiVersion` and `languageVersion=2.2`); applications simply use the 2.4.21 managed by 4.2. 4.2.0 also raises coroutines to 1.11.0 in the BOM.

### 5.2 Kotlin 2.4 setup — annotation targets and JSpecify

**Annotation targets.** Kotlin 2.2 changed the default use-site target rule so annotations such as `@Email` started applying to constructor parameters too, and 2.2–2.3 required `-Xannotation-default-target=param-property` to opt in. **Kotlin 2.4.0** makes the new rule the default — apply to `param` and `property`, and to `field` only when `property` does not apply.

```kotlin
kotlin {
    compilerOptions {
        // For Kotlin 2.2 and 2.3 to match 2.4 behaviour. Not needed from 2.4.0+
        freeCompilerArgs.add("-Xannotation-default-target=param-property")
    }
}
```

This matters to application code because of Jakarta Bean Validation. Previously, forgetting `@field:` on a constructor property silently turned validation off; now the annotation lands on both `@param` and `@field`, and validation runs. That can mean “requests that used to pass now return 400”, so teams coming from 2.2/2.3 should run validation tests at the boundary first. The temporary escape hatch to the old rule is `-Xannotation-default-target=first-only`.

**JSpecify.** Spring Framework 7 declares nullability on its APIs with JSpecify annotations, and Kotlin 2.1+ translates them into Kotlin null-safety automatically. Platform types have effectively disappeared from Spring, Reactor, and Micrometer APIs, and nullable return values show up as `T?`. Places where older code forced values with `!!` will now warn or fail to compile.

**Plugins.** `kotlin("plugin.spring")` applies `all-open` to `@Configuration` and `@Component` classes. `kotlin("plugin.noarg")` generates constructors for JPA entities. Keep both.

### 5.3 Coroutine controllers in WebFlux

Spring Framework supports `suspend` functions and `Flow` return values in both WebFlux and Spring MVC. Here is the WebFlux shape first.

```kotlin
@RestController
class OrderController(
    private val orders: OrderService,
    private val shipping: WebClient,
) {
    @GetMapping("/orders/{id}")
    suspend fun order(@PathVariable id: Long): OrderView = orders.find(id)

    @GetMapping("/orders/stream", produces = [MediaType.TEXT_EVENT_STREAM_VALUE])
    fun stream(): Flow<OrderEvent> = orders.watch()

    @GetMapping("/orders/{id}/preview")
    suspend fun preview(@PathVariable id: Long): Preview = coroutineScope {
        val order = async { orders.find(id) }
        val delivery = async {
            shipping.get().uri("/shipping/{id}", id)
                .retrieve().awaitBody<Delivery>()
        }
        Preview(order.await(), delivery.await())
    }
}
```

- `suspend fun` stands in for `Mono<T>`, and `Flow<T>` for `Flux<T>`. When a result may be empty, return `T?`.
- `coRouter { }` and `CoWebFilter` belong to the WebFlux functional API.

```kotlin
@Bean
fun orderRoutes(handler: OrderHandler) = coRouter {
    GET("/orders", handler::list)
    GET("/orders/{id}", handler::get)
}
```

- A `CoWebFilter` can customize the coroutine context (dispatcher and so on) per request. The default dispatcher at the point Spring adapts coroutines to Reactor (`CoroutinesUtils#invokeSuspendingFunction`) is `Dispatchers.Unconfined`: it runs on the request thread until the first suspension. Leave a blocking call on this path and the event loop stalls, so isolate it with `withContext` as in section 3.4.
- Choices for exporting `Flow<T>` as SSE or a JSON stream, and reverse-proxy buffering, are covered in [SSE vs WebSocket in Practice](/en/posts/sse-vs-websocket-realtime-design/).

### 5.4 Context propagation — traceId and MDC

Coroutines hop between threads, so traceId, MDC, and security context held in `ThreadLocal` do not follow automatically. Spring Boot 4.0 and Framework 7.0 added automatic context propagation for coroutines.

```yaml
spring:
  reactor:
    context-propagation: auto
```

```kotlin
implementation("io.micrometer:context-propagation")
```

With both in place, `CoroutinesUtils#invokeSuspendingFunction` invokes suspend functions with `Hooks.enableAutomaticContextPropagation()` enabled, and Micrometer Observation, traceId, and MDC follow across dispatcher switches. For coroutines you create yourself (`launch`, `flow`, `withContext`), `PropagationContextElement` does the same job.

- **When you manage MDC yourself** — `MDCContext()` from `kotlinx-coroutines-slf4j` carries the current thread's MDC in the coroutine context and restores it on every dispatcher switch.

```kotlin
withContext(MDCContext(mapOf("orderId" to id.toString()))) {
    log.info("starting order processing")      // logged with %X{orderId} when the pattern includes it
}
```

- **1.12.0-rc01** adds a `plus` operator to `MDCContext` (#4600), shortening code that merges two maps.
- `suspend` functions on `@Scheduled` have carried observability through `PropagationContextElement` since Framework 7.0.
- Thread names alone no longer tell you which coroutine you are looking at. Put `CoroutineName("order-$id")` in the context and include the coroutine name in the NDJSON log fields to make production tracing easier. For structured logging setup, see [Structured Logging and Metrics in Practice](/en/posts/structured-logging-and-metrics-design/).
- How spans cross coroutine boundaries is covered in [OpenTelemetry Distributed Tracing in Practice](/en/posts/opentelemetry-distributed-tracing-design/).

### 5.5 Spring MVC + virtual threads vs WebFlux + coroutines

Both tools solve the same problem — readable code without tying up a thread per request — at different layers. The criterion is **which stack you are already on**.

| Criterion | Spring MVC + Virtual Threads | WebFlux + Kotlin Coroutines |
|---|---|---|
| How to enable | `spring.threads.virtual.enabled=true`, JDK 21+ (24+ recommended) | `kotlinx-coroutines-core` and `kotlinx-coroutines-reactor`, WebFlux starter |
| Code style | Existing synchronous code untouched; JDBC, MyBatis, JPA work | Asynchronous APIs in sequential syntax via `suspend` and `Flow` |
| Blocking calls | Virtual threads release the carrier while blocked | Close to forbidden — isolate with `withContext(IO)` to keep the event loop free |
| Concurrency limits | No pool — `@ConcurrencyLimit`, `Semaphore`, HikariCP | Structured concurrency plus `limitedParallelism`; `@ConcurrencyLimit` works too |
| Cancellation and timeouts | Thread interrupts, client timeouts | Structural cancellation, `withTimeout`, `withTimeoutOrNull` |
| Streaming and backpressure | `SseEmitter`, returning `Flux` | Returning `Flow`, with `buffer`, `conflate`, `collectLatest` |
| Debugging | Familiar thread stacks | Coroutine debugger, `DebugProbes`, stack trace recovery |
| Best fit | Existing MVC + JDBC services, Kotlin or Java | Already on WebFlux/Reactor, fan-out to external APIs, streaming |

- If you already run WebFlux or Reactor, coroutines are the right choice. Virtual threads are not a migration path out of a reactive stack.
- MVC + JDBC services are well served by virtual threads, and Kotlin can use them as-is. Both give you readable sequential style; coroutines add scopes, dispatchers, cancellation, structured concurrency, and `Flow`/`Channel`.
- `suspend` controllers do work in MVC, but the default dispatcher is `Dispatchers.Unconfined` and the servlet thread is still bound to blocking calls unless it is a virtual thread. “MVC + coroutines” is not a substitute for enabling virtual threads.
- How bottlenecks move to HikariCP connections and downstream limits once virtual threads are on, and how pinning behaves, are covered in [Virtual threads in Spring Boot 4](/en/posts/spring-boot-4-virtual-threads/). The official FAQ states the rule plainly — WebFlux/Reactor already, coroutines; MVC/JDBC, virtual threads — and stresses that a waiting request releases its carrier thread but **keeps holding its database connection**, so pools, timeouts, and concurrency controls are still required.

### 5.6 Request paths compared

```mermaid
flowchart TB
  R["HTTP request"] --> M["Spring MVC + Virtual Threads<br/>spring.threads.virtual.enabled=true"]
  R --> W["WebFlux + Coroutines<br/>suspend and Flow controllers"]
  M --> M1["one virtual thread per request<br/>JDBC and MyBatis as they are"]
  W --> W1["event loop plus suspend<br/>async via WebClient and R2DBC"]
  M1 --> M2["bottleneck: HikariCP pool and downstream limits<br/>cap with @ConcurrencyLimit"]
  W1 --> W2["bottleneck: blocking the event loop<br/>isolate blocking with withContext(IO)"]
  M2 --> C["shared: timeout budget, pool, retry, circuit breaker"]
  W2 --> C
  C --> O["observability: traceId and MDC propagation"]
```

Virtual threads are never pooled, so there is no default cap on how many run at once. Spring Framework 7.0's `@ConcurrencyLimit` fills that gap.

```kotlin
@Configuration
@EnableResilientMethods
class ResilienceConfig

@Component
class ReportService(private val generator: ReportGenerator) {
    @ConcurrencyLimit(limitString = "4", accessTimeout = "200ms")
    fun generate(): Report = generator.generate()
}
```

- The default policy is `BLOCK` (wait when the limit is reached), and Framework 7.1.1 adds `accessTimeout` to bound the wait. To reject quickly, use `policy = ThrottlePolicy.REJECT` (7.0.3+).
- Set the limit from the **resource you are protecting** — the DB connection pool, an external API rate limit, heavy CPU work — not from the CPU core count.

### 5.7 Connection pool and timeout budget

| Layer | Example | Where it is set |
|---|---|---|
| Gateway / ALB | 10 s | Infrastructure |
| Whole coroutine | `withTimeout(5.seconds)` | Controller or service entry point |
| External HTTP response | 2 s | `responseTimeout` or `withTimeout` around `awaitBody` |
| Connection wait | 1 s | `spring.datasource.hikari.connection-timeout` |
| Query | 2 s | `statement_timeout`, `@Transactional(timeout = ...)` |
| Pool size | 10–16 | `maximum-pool-size`, tuned by measurement |

The outer budget must always exceed the inner. A coroutine `withTimeout` only makes sense if it is **longer than** the client and connection-wait timeouts inside it. Conversely, a 1-second connection wait inside a 5-second budget queues instead of failing fast. Layered budgets and HikariCP sizing formulas are in [Timeout & Connection Pool Design](/en/posts/timeout-and-connection-pool-design/).

### 5.8 Example configuration

```yaml
spring:
  reactor:
    context-propagation: auto
  datasource:
    hikari:
      maximum-pool-size: 12
      connection-timeout: 1000
      leak-detection-threshold: 20000
  threads:
    virtual:
      enabled: false   # left off when you choose WebFlux + Coroutines
```

If you pick MVC + virtual threads, set `spring.threads.virtual.enabled: true` instead and cap concurrency with `@ConcurrencyLimit` or `Semaphore` rather than a controller pool. Turning both on layers coroutines on top of virtual threads, a mixed runtime — so pick one as the team standard.

## 6. Testing, observability, and a production checklist

### 6.1 `runTest` and virtual time

`runTest` does not actually wait for `delay`. It advances the test scheduler's virtual clock.

```kotlin
class RetryPolicyTest {

    @Test
    fun `retries run on virtual time`() = runTest {
        var attempts = 0
        val result = retrying(maxAttempts = 3, delayMillis = 1_000) {
            attempts++
            if (attempts < 3) throw IOException("boom")
            "ok"
        }
        assertEquals("ok", result)
        assertEquals(2_000, currentTime)   // two delays, zero real waiting
    }
}
```

- The test body runs in `TestScope`, with `StandardTestDispatcher` as the default dispatcher. Advance the clock with `advanceTimeBy(ms)`, drain tasks at the current instant with `runCurrent()`, and process all scheduled work with `advanceUntilIdle()`.
- For `delay` to freeze against virtual time, code must run on **the test scheduler's dispatcher**. Real waiting inside `withContext(Dispatchers.IO)` is not shortened by virtual time.
- **1.11.0** raised deprecation levels on some `kotlinx-coroutines-test` APIs (#4604); clean up leftovers from older migrations now.
- Broader JUnit and Spring Boot testing strategy is in [Spring Boot Testing Strategy](/en/posts/spring-boot-testing-strategy/).

### 6.2 `backgroundScope` and collecting StateFlow

A coroutine that keeps collecting a `StateFlow` or `SharedFlow` never ends. If `runTest` waited for it, the test would never finish. Put it on `backgroundScope`.

```kotlin
@Test
fun `collects state changes in order`() = runTest {
    val state = MutableStateFlow(0)
    val seen = mutableListOf<Int>()

    backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) {
        state.toList(seen)
    }

    state.value = 1
    state.value = 2
    assertEquals(listOf(0, 1, 2), seen)
    cancel()   // optional: to stop it explicitly
}
```

- Coroutines on `backgroundScope` are cancelled when the test ends. The test body does not wait for them, which suits infinite collection.
- **1.12.0-rc01** fixes `runTest` cancelling `backgroundScope` **without waiting for the remaining coroutines to finish** (#4685). Before, a late exception from a leftover coroutine could surface as `UncaughtExceptionsBeforeTest` in the next test. On 1.11.0, calling `backgroundScope.coroutineContext[Job]!!.cancelAndJoin()` at the end of the test has the same effect.
- `UnconfinedTestDispatcher(testScheduler)` starts collection immediately, avoiding the race that drops the initial value.

### 6.3 DebugProbes — dumping live coroutines

When a test hangs, or you cannot tell in production where a coroutine is stuck, use `DebugProbes` from `kotlinx-coroutines-debug`.

```kotlin
@Test
fun `find the stuck coroutine`() {
    DebugProbes.install()
    try {
        DebugProbes.dumpCoroutines()        // print stacks of live coroutines to stdout
    } finally {
        DebugProbes.uninstall()
    }
}
```

- `DebugProbes.enableCreationStackTraces` is true by default, so the dump includes **where each coroutine was created**. You can also install it with the JVM option `-Dkotlinx.coroutines.debug=on`.
- `DebugProbes` adds overhead. Turn it on for incident investigation and tests, not permanently in production.
- **1.12.0-rc01** improved the performance of running (#4715) and attaching (#4619) DebugProbes. In 1.10.0 the byte-buddy shading was removed and `AgentPremain` moved to `kotlinx.coroutines.debug.internal.AgentPremain` (#4247).
- This is different from the stack trace recovery of section 2.5: recovery enriches the stack **when an exception crosses a coroutine boundary**, while DebugProbes shows the stacks of **all suspended coroutines**.

### 6.4 Observability — OpenTelemetry and coroutines

- With `spring.reactor.context-propagation=auto` and the `context-propagation` dependency from section 5.4, a span started in a `suspend` controller continues across `withContext` and `async`.
- For background work you launch yourself, attach `PropagationContextElement` or `Observation.observe` manually, or include the context element when you inject the scope.
- Attach per-coroutine context with `CoroutineName` and `MDCContext`, and log `traceId`, `spanId`, and `orderId` as fields. Setup is covered in [Structured Logging and Metrics in Practice](/en/posts/structured-logging-and-metrics-design/) and [OpenTelemetry Distributed Tracing in Practice](/en/posts/opentelemetry-distributed-tracing-design/).
- At shutdown you must wait for in-flight coroutines. The order for cancelling a scope and awaiting its children is covered in [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/).

### 6.5 Symptom playbook

| Symptom | Common cause | Response |
|---|---|---|
| Payment or query continues after request cancel or timeout | `runCatching` or `catch (Exception)` swallows `CancellationException` | Rethrow the cancellation exception (section 2.2) |
| One failure cancels unrelated work | Grouped in one `coroutineScope` or a shared Job | Isolate with `supervisorScope` or `SupervisorJob` |
| Cannot tell where an exception came from | Missing `await` on `async`, no stack trace recovery | `await`, `supervisorScope`, `StackTraceRecoverable` |
| No traceId in logs | Context propagation off, `MDCContext` missing | `spring.reactor.context-propagation=auto` plus the dependency |
| Everything got slower | JDBC or blocking calls on `Default` threads | `withContext(Dispatchers.IO)` or a dedicated `limitedParallelism` view |
| One API only starves | Re-entering the same `limitedParallelism` view from inside it | Separate views, remove nested calls, upgrade to 1.12 GA |
| Work continues after a timeout | `withTimeout` is cooperative; blocking is not stopped | `runInterruptible`, client timeouts, `statement_timeout` |
| Tests never finish | Real `delay` waiting; `runTest` waiting on infinite collection | `runTest` and virtual time, `backgroundScope` |
| MDC shows another request's values | MDC not propagated across dispatchers | `MDCContext()`, automatic context propagation |

### 6.6 A 12-point checklist

1. Every coroutine has a parent scope — no `GlobalScope` or `launch(Job())`
2. No `runBlocking` on the request path
3. `supervisorScope` or `SupervisorJob` where failure must be isolated, `coroutineScope` elsewhere
4. No `runCatching` or `catch (Exception)` that swallows `CancellationException`
5. `finally` cleanup is wrapped in `withContext(NonCancellable)` or `nonCancellable`
6. Every `async` is awaited, or isolated by `supervisorScope`
7. Root scopes carry a `CoroutineExceptionHandler` and logging
8. Blocking calls are isolated on `Dispatchers.IO` or a dedicated `limitedParallelism` view
9. `limitedParallelism(n, name)` matches the external concurrency limit
10. `withTimeout` budgets decrease from outer layers to inner ones
11. Hot streams are shared with `stateIn` or `shareIn`, and `SharingStarted` is chosen deliberately
12. Tests use `runTest` and `backgroundScope`; traceId and `CoroutineName` reach the logs

### 6.7 Further reading

- [Virtual threads in Spring Boot 4](/en/posts/spring-boot-4-virtual-threads/) — what `spring.threads.virtual.enabled` changes and how bottlenecks move
- [Timeout & Connection Pool Design](/en/posts/timeout-and-connection-pool-design/) — layered timeout budgets and HikariCP sizing
- [Circuit Breaker and Retry Design](/en/posts/circuit-breaker-and-retry-design/) — retry storms and failure propagation
- [OpenTelemetry Distributed Tracing in Practice](/en/posts/opentelemetry-distributed-tracing-design/) — traceId across asynchronous boundaries
- [Structured Logging and Metrics in Practice](/en/posts/structured-logging-and-metrics-design/) — MDC, JSON logs, high cardinality
- [SSE vs WebSocket in Practice](/en/posts/sse-vs-websocket-realtime-design/) — exporting `Flow` streams over HTTP
- [Spring Boot Testing Strategy](/en/posts/spring-boot-testing-strategy/) — context cache, Testcontainers, async assertions
- [Spring `@Transactional` Pitfalls](/en/posts/spring-transactional-pitfalls/) — transaction boundaries and `REQUIRES_NEW`
- [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/) — awaiting in-flight work at shutdown

