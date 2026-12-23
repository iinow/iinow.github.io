---
layout: post
title: "Temporal & Durable Execution in Production: Determinism, Sagas, Worker Versioning, and Spring Boot 4"
summary: "Temporal Server v1.33 and Java SDK 1.42 in practice: determinism, replay, retries, Saga compensation, Worker Versioning, Continue-As-New, and Spring Boot 4."
image: /img/og/temporal-durable-execution-spring-boot-design-en.png
image_alt: "Temporal & Durable Execution in Production: Determinism, Sagas, Worker Versioning, and Spring Boot 4"
category: Dev
lang: en
ref: temporal-durable-execution-spring-boot-design
permalink: /en/posts/temporal-durable-execution-spring-boot-design/
---

<dl class="facts">
  <div><dt>Server</dt><dd class="long">v1.33.0</dd></div>
  <div><dt>Java SDK</dt><dd class="long">v1.42.0</dd></div>
  <div><dt>Versioning</dt><dd class="long">PINNED</dd></div>
  <div><dt>Starter</dt><dd class="long">Boot 4</dd></div>
</dl>

Temporal is a Durable Execution platform that lets you write Workflow code like an ordinary Java method while recording every step in an append-only **Event History**, so execution can pick up where it left off after a crash. The idea is simple. Push non-deterministic work — external APIs, databases, LLM calls — into **Activities**, and keep only the sequence of decisions in the **Workflow**. If a Worker dies, another Worker replays the Event History from the beginning to rebuild state, then continues real work from the point after the recorded events. That is why **determinism** — the same input must produce the same Commands in the same order — sits at the center of the model.

As of December 2026, the latest stable releases are Temporal Server `v1.33.0` (2026-12-17) and Temporal Java SDK `v1.42.0` (2026-12-08). Worker Versioning reached GA on March 30, 2026, and Upgrade on Continue-As-New entered Public Preview the same day. Java SDK 1.42 carries a breaking change that removes the Spring AI integration module from the BOM, and `temporal-spring-boot-starter` supports Spring Boot 2.x, 3.x, and 4.x.

This article covers six design areas you need to settle before running Temporal in production.

1. How Durable Execution works and what changed in Server 1.33 and Java SDK 1.42
2. Determinism rules, replay mechanics, and patching with `Workflow.getVersion()`
3. Activity timeouts, retries, and the Saga compensation pattern
4. Worker Versioning (GA), rollout strategies, and the versioning decision guide
5. Long-running Workflows — Event History limits, Continue-As-New, Signal/Update/Query, and Upgrade on Continue-As-New
6. Spring Boot 4 integration, `WorkflowReplayer` tests, and an operations checklist

## 1. Durable Execution and the December 2026 release landscape

### 1.1 State is rebuilt by replaying the Event History

Temporal does not store your Workflow's runtime state anywhere else. The local variables of the Workflow code are the state, and the commands and results that produced them are appended to the Event History in order. When a Worker receives a Workflow Task, the SDK replays the full Event History by re-running your code, feeding recorded Activity results, timer expirations, and Signals back in to restore local variables. Only after catching up to the latest event does it actually run new code and return the resulting Commands to the server.

In the Java SDK, Workflow code runs on a single thread guarded by one global lock per Workflow Execution. Order is preserved without `synchronized` or `ConcurrentHashMap`. In exchange, use `Workflow.sleep()` instead of `Thread.sleep()`, `Async.function()` instead of `CompletableFuture`, and the clock and random APIs that `Workflow` provides.

```mermaid
flowchart TD
  C["Client<br/>start workflow"] --> S["Temporal Server<br/>records commands in Event History"]
  S --> T["Task Queue"]
  T --> W["Worker<br/>replays Event History"]
  W -->|"new Command"| S
  W -->|"Activity Task"| A["Activity Worker<br/>HTTP · DB · LLM calls"]
  A -->|"result · failure · retry"| S
  W -->|"done"| R["Final result"]
```

### 1.2 Temporal Server v1.33.0 — Visibility schema and legacy cleanup

v1.33.0 shipped on December 17, 2026. You must **update the Visibility schema before upgrading**. The MySQL and PostgreSQL Visibility schema is `v1.15` and the Elasticsearch mapping is `v15`; these updates add the built-in `TemporalPriorityKey` and `TemporalFairnessKey` Search Attributes.

| Component | Version | Date | Why it matters here |
|---|---|---|---|
| Temporal Server | `v1.33.0` | 2026-12-17 | Update Visibility schema to v1.15 and ES mapping v15 first |
| Temporal Server patch | `v1.32.4` | 2026-12-18 | Internal Frontend HTTP TLS and Go/x-net security fixes on the 1.32 line |
| Temporal Java SDK | `v1.42.0` | 2026-12-08 | Spring AI removed from BOM; Spring Boot auto-configures `ActivityClient` and `NexusClient` |
| Worker Versioning | GA | 2026-03-30 | Upgrade on Continue-As-New is Public Preview |
| `temporal-spring-boot-starter` | `1.42.0` | 2026-12-08 | Supports Spring Boot 2.x, 3.x, and 4.x |

Changes in v1.33 that matter in production:

- **Visibility queries**: Datetime values now accept relative timestamps such as `NOW() - '1h30m'`. Units are case-sensitive and combine `ns`, `us` (or `µs`), `ms`, `s`, `m`, `h`, and `d`. The legacy Visibility query converter is gone, so remove any `system.visibilityEnableUnifiedQueryConverter` overrides. `system.visibilityAllowList` now defaults to `false`; Elasticsearch Search Attributes that store lists must use `KeywordList`.
- **Legacy Worker Versioning**: The old Build ID Compatibility and Versioning Rules APIs remain opt-in in v1.33 but are planned for removal in v1.34. Use the `deprecated_worker_versioning_poll` metric to find remaining legacy pollers and `frontend.blockOldVersioningPollers` to reject them when ready.
- **Poller autoscaling defaults**: `matching.useSignalsV2ForPollerScaling` changes `false` → `true`, `pollerScalingTaskAddToDispatchRatio` `1.2` → `1.05`, `pollerScalingWaitTime` `1s` → `5s`, and `enablePollerScalingDecisionMetrics` `false` → `true`. Automatic enrollment remains opt-in via `frontend.pollerAutoscalingAutoEnroll`.
- **Classic matcher removal**: Remove overrides for `matching.useNewMatcher`, `matching.autoEnableV2`, `matching.syncMatchWaitDuration`, and `matching.minTaskThrottlingBurstSize`. Configure fairness with `matching.enableFairness`.
- **Nexus**: Standalone Nexus Operations are in Public Preview (`nexusoperation.enableStandalone` is on by default), and running Workflow-scheduled Nexus Operations on the CHASM backend raises the concurrent limit from 30 to 2,000 per Workflow (opt-in via `nexusoperation.enableChasmWorkflowOperations` and a per-Namespace rollout percentage).
- **Other changes**: The internal Frontend HTTP port now follows internode TLS settings (the same fix is backported into v1.32.4). For PostgreSQL Unix sockets configured with `connectAddr: '@'`, set `connectAttributes.host` to the socket directory. Starting in 1.34, the CLI in the `temporalio/admin-tools` image is built without the dev server, so `temporal server start-dev` will no longer work there.

### 1.3 Java SDK v1.42.0 — breaking changes to check before upgrading

Java SDK `v1.42.0` was released on December 8, 2026. The headline items are the Spring AI module split and an interceptor signature change.

- **Spring AI split**: After relocation POMs in 1.41.0 and 1.41.1, `io.temporal:temporal-spring-ai` was removed from the SDK BOM in 1.42.0. Declare the standalone `io.temporal:spring-ai` module with an explicit version. That release requires Java 17+, Spring AI 2, Spring Boot 4.2+, and Temporal Java SDK 1.40.0+. Applications on Spring AI 1 / Spring Boot 3 must pin `io.temporal:temporal-spring-ai:1.40.x` until they migrate. Workflow histories produced by the old module are not replay-compatible with the new one, so finish existing executions or keep them on a separate Worker Deployment Version.
- **`WorkflowOutboundCallsInterceptor` signature change**: New methods were added: `getVersion(..., GetVersionOptions)`, `upsertTypedSearchAttributes(..., UpsertSearchAttributesOptions)`, and `upsertMemo(Map, UpsertMemoOptions)`. Hand-written implementations must add them; extending `WorkflowOutboundCallsInterceptorBase` is easier.
- **Experimental `@TemporalOperation` handlers**: These now accept only `(TemporalNexusClient, input)`. `TemporalOperationStartContext` and `TemporalOperationCancelContext` are removed; read the request ID and cancellation token from `Nexus.getOperationContext().getInfo()`.
- **Prometheus RPC metrics**: A new `worker_commands` label changes series identity. Queries and alerts that pin the exact label set need updating.
- **Added**: Spring Boot now auto-configures `ActivityClient` for the root and non-root namespaces and provides singleton `NexusClient` beans for the root and each configured non-root namespace, with namespace-specific DataConverters and `TemporalOptionsCustomizer<NexusClientOptions.Builder>`. `NexusClientInterceptor` beans are auto-registered for the root client. Experimental Event Groups (`Workflow.newEventGroup`, `EventGroup.run`, `addEventGroups`) also arrive in this release.
- **Dependencies**: gRPC Java moves from 1.76.0 to 1.86.0. The bundled BoringSSL prefers the hybrid post-quantum key exchange `X25519MLKEM768` for TLS 1.3, which is not post-quantum certificate authentication. Cloud API bindings are at v0.27.0.
- **Fixes**: Metrics for the internal worker-command worker are excluded by default (`TEMPORAL_ENABLE_WORKER_COMMAND_METRICS=true` to include them), client request metrics always carry an `update_name` tag (fixing a Prometheus tag conflict), and Spring Boot applies `TemporalOptionsCustomizer` beans in the same order as an injected list (`Ordered`, `@Order`).

{: .note}
Spring Boot 4 support did not arrive in 1.42. It landed on 2026-03-26 in PR #2787, which only updated metrics and tracing auto-configuration class names for Spring 4; no code changes were needed. As of 1.42, the starter supports Boot 2.x, 3.x, and 4.x.

## 2. Determinism and replay — rules, failure modes, and patching

### 2.1 How replay rebuilds state

When a Workflow Task reaches a Worker, the SDK replays the full Event History from the start. The Commands your code produces must match the recorded events in order. If they do not, the SDK raises `NonDeterministicError` and the Workflow Task fails and retries. A common cause of non-determinism errors in otherwise unchanged code is reading `System.currentTimeMillis()`, calling `new Random()`, or depending on `HashMap` iteration order inside a Workflow: the same input can produce a different Command order on each run.

```mermaid
flowchart TD
  A["Workflow Task arrives<br/>full Event History"] --> B["Re-run code from the start<br/>rebuild state from<br/>recorded results"]
  B --> C{"Do generated Commands<br/>match recorded Events<br/>in order?"}
  C -->|"match"| D["Replay to latest event<br/>then run new code"]
  C -->|"mismatch"| E["NonDeterministicError<br/>Workflow Task fails · retries"]
```

The determinism rule is "same input, same Workflow API calls in the same order." Replace non-deterministic Java APIs as follows.

| Purpose | Do not use | Workflow API |
|---|---|---|
| Current time | `System.currentTimeMillis()`, `Instant.now()` | `Workflow.currentTimeMillis()`, `Workflow.now()` |
| Random numbers | `new Random()`, `Math.random()` | `Workflow.newRandom()` |
| UUID | `UUID.randomUUID()` | `Workflow.randomUUID()` |
| Waiting | `Thread.sleep()` | `Workflow.sleep(Duration)` |
| Async work | `CompletableFuture`, raw threads | `Async.function()`, `Promise` |
| External calls | HTTP, DB, LLM calls | Activities |
| Logging | `System.out` | `Workflow.getLogger(...)` |
| Iteration order | Relying on `HashMap` or `HashSet` order | `LinkedHashMap`, `TreeMap`, lists |

The 1.42 Javadoc notes that `Workflow.randomUUID()` is reproduced during replay but changes for calls after a Workflow Reset point. Changing log lines, or adding and removing APIs that generate no Commands such as `Workflow.getInfo()`, is safe. By contrast, the APIs below generate Commands, so reordering, adding, or removing them causes non-determinism without versioning.

- Starting or cancelling Timers
- Scheduling or cancelling Activity Executions, including Local Activities
- Starting or cancelling Child Workflow Executions
- Signalling or cancelling Signals to external Workflow Executions
- Scheduling or cancelling Nexus Operations
- Closing a Workflow Execution (complete, fail, cancel, Continue-As-New)
- Patching calls such as `Workflow.getVersion()`
- Upserting Search Attributes or Memos
- `SideEffect` and `MutableSideEffect`

| Change | Safe? | Notes |
|---|---|---|
| Activity arguments, timeouts, RetryPolicy | Yes | Does not affect completed or scheduled Activities; applies to new schedules only |
| Activity type or ID | No | Seen as a new Activity, so Commands diverge |
| Timer duration | Yes | Changing to zero is not safe in every SDK, so patching is safer |
| Signal arguments sent to an external Workflow | Yes | |
| Adding or removing non-Command APIs | Yes | For example `Workflow.getInfo()` |
| Reordering, adding, or removing Commands | No | Requires patching or Worker Versioning |

### 2.2 Patching — the three steps of `Workflow.getVersion()`

When you must ship a code change while old executions are still running, branch the new and old paths with `Workflow.getVersion()`.

```java
// Step 1: keep both the new and the old path.
int version = Workflow.getVersion("fraud-check-added", Workflow.DEFAULT_VERSION, 1);
if (version >= 1) {
    activities.checkFraud(order);
}
activities.processPayment(order);
```

A Workflow running for the first time has no marker, so `maxSupported` (`1`) is chosen and a marker is recorded in the Event History. On later replays with the marker, the recorded value is returned; pre-patch histories without the marker receive `Workflow.DEFAULT_VERSION` (`-1`) and take the old path.

Once all pre-patch executions have finished and their retention has expired, drop the old branch and raise `minSupported`. This step keeps a check so replay fails loudly if an old marker shows up.

```java
// Step 2: remove the old path and set minSupported to 1.
Workflow.getVersion("fraud-check-added", 1, 1);
activities.checkFraud(order);
activities.processPayment(order);
```

After every execution that carries the marker has gone (Step 3), delete the `getVersion` call entirely. Following this order keeps history and code aligned no matter which Worker runs a Workflow during a deployment. If you are new to Temporal, treat patching as a fallback for when you cannot use Worker Versioning.

To find executions with a patch, use the `TemporalChangeVersion` Search Attribute. Since Java SDK 1.30.0, `WorkflowImplementationOptions.setEnableUpsertVersionSearchAttributes(true)` upserts `"<Change ID>-<Version>"` entries automatically on each `getVersion` call. Once enabled, you cannot roll back to an SDK version that lacks the option; without automatic upserts, write the attribute yourself with `Workflow.upsertTypedSearchAttributes(...)`.

```bash
temporal workflow list --query \
  'TemporalChangeVersion = "fraud-check-added-1" AND ExecutionStatus = "Running"'
```

{: .note}
The Java SDK also has an experimental `WorkerOptions.Builder.setPreferredVersionProvider`. During live execution it can stage a new `getVersion` branch by returning `minSupported` while replay still follows history. Returning `null` selects `maxSupported`; an out-of-range value fails the Workflow Task unless you call `VersionPreference.of(version).clampToSupportedRange()`. Keep the provider fast because it runs on the Workflow thread.

## 3. Activity timeouts, retries, and Saga compensation

### 3.1 The four Activity timeouts

There are four Activity timeouts, and each measures a different stage with different retry behavior.

| Option | What it measures | On retry | When to use |
|---|---|---|---|
| `ScheduleToCloseTimeout` | From schedule to final completion, including all attempts and backoff | `ActivityTaskTimedOut` when the budget runs out | Overall business deadline |
| `StartToCloseTimeout` | From when a Worker starts one attempt to completion | Applies per attempt | Maximum runtime of a single attempt |
| `ScheduleToStartTimeout` | From schedule until a Worker picks it up | Non-retryable by design | Queue backlog detection, fail fast |
| `HeartbeatTimeout` | From the last heartbeat to the next heartbeat or completion | Triggers a retry | Liveness for long activities, cancellation delivery |

You must set either `StartToCloseTimeout` or `ScheduleToCloseTimeout`; an Activity cannot be scheduled without one of them. `ScheduleToStartTimeout` measures queue time when Workers are absent or saturated and does not retry when it expires. Send heartbeats with `Activity.getExecutionContext().heartbeat(details)`; a retried attempt can resume from `getHeartbeatDetails(...)`. Cancellation also rides on heartbeats, so an Activity that never heartbeats reacts slowly to cancellation.

```java
private final PaymentActivities payments = Workflow.newActivityStub(
    PaymentActivities.class,
    ActivityOptions.newBuilder()
        .setStartToCloseTimeout(Duration.ofSeconds(30))
        .setScheduleToCloseTimeout(Duration.ofMinutes(10))
        .setScheduleToStartTimeout(Duration.ofSeconds(30))
        .setHeartbeatTimeout(Duration.ofSeconds(15))
        .setRetryOptions(RetryOptions.newBuilder()
            .setInitialInterval(Duration.ofSeconds(1))
            .setBackoffCoefficient(2.0)
            .setMaximumInterval(Duration.ofSeconds(30))
            .setMaximumAttempts(5)
            .setDoNotRetry("INVALID_CARD")
            .build())
        .build());
```

### 3.2 Retry defaults and the deadline budget

Activities retry by default even without an explicit RetryPolicy. The default is exponential backoff with coefficient 2.0, a 1-second initial interval, a 100-second maximum interval, maximum attempts 0 (unlimited), and no non-retryable error types. Workflow Executions themselves do not retry by default. Workflow Tasks retry with exponential backoff capped at 10 minutes until the Workflow Execution Timeout (unlimited by default). An Activity that is safe to run again can retry freely, but anything that may already have succeeded — a payment or an email — must be idempotent before you attach retries (see [Idempotency-Key design in practice](/en/posts/idempotency-key-design/)).

- **Non-retryable errors**: Set types with `RetryOptions.Builder.setDoNotRetry("ERROR_TYPE")`, or throw `ApplicationFailure.newNonRetryableFailure(message, type)` inside the Activity. A declined card should not burn the retry budget.
- **Custom next retry delay**: `ApplicationFailure.newFailureWithCauseAndDelay(message, type, cause, delay)` overrides the interval computed by the RetryPolicy. Read `Activity.getExecutionContext().getInfo().getAttempt()` to vary the delay per attempt.
- **Budget math**: Worst-case latency is `max attempts × StartToCloseTimeout + sum of backoffs`. Five attempts × 30 s plus (1+2+4+8) s is 165 s, comfortably inside a 10-minute `ScheduleToCloseTimeout`. If that sum exceeds `ScheduleToCloseTimeout` or a higher-level deadline, the Activity eventually times out and the Workflow fails.
- **Queue backlog**: `ScheduleToStartTimeout` surfaces missing or saturated Workers early. For the matching HTTP and DB timeout budgets, see [Timeouts and connection pools in practice](/en/posts/timeout-and-connection-pool-design/); for circuit breakers and backoff to stop retry storms, see [Circuit breakers and retries in practice](/en/posts/circuit-breaker-and-retry-design/).

### 3.3 Saga compensation — `io.temporal.workflow.Saga`

When a multi-step process fails midway, the earlier steps must be undone. Temporal's `Saga` is a Workflow-code helper that records compensations and runs them in reverse on failure. It is not a server feature: compensation calls are Activities recorded in the Event History and retried under their own RetryPolicy. Compensation Activities therefore must be idempotent and tolerate "maybe it never ran" — the action may have succeeded after a timeout.

```java
public class OrderSagaWorkflowImpl implements OrderSagaWorkflow {
    private final OrderActivities activities = Workflow.newActivityStub(
        OrderActivities.class,
        ActivityOptions.newBuilder()
            .setStartToCloseTimeout(Duration.ofSeconds(30))
            .setRetryOptions(RetryOptions.newBuilder()
                .setInitialInterval(Duration.ofSeconds(1))
                .setMaximumAttempts(3)
                .setDoNotRetry("COMPENSATION_NOT_NEEDED")
                .build())
            .build());

    @Override
    public String placeOrder(Order order) {
        Saga saga = new Saga(new Saga.Options.Builder()
            .setParallelCompensation(true)
            .setContinueWithError(true)
            .build());
        try {
            String reservationId = Workflow.randomUUID().toString();
            saga.addCompensation(activities::releaseStock, reservationId, order);
            activities.reserveStock(reservationId, order);

            String paymentId = Workflow.randomUUID().toString();
            saga.addCompensation(activities::voidPayment, paymentId, order);
            activities.authorizePayment(paymentId, order);

            activities.ship(order);
            return "placed";
        } catch (ActivityFailure e) {
            Workflow.newDetachedCancellationScope(() -> saga.compensate()).run();
            throw e;
        }
    }
}
```

Register a compensation **just before** the real call. If the call fails with a timeout, the server may already have completed it, and registering afterward would miss that case. Conversely, a pre-registered compensation may be invoked for a step that never ran, so write it to succeed when there is nothing to undo. Wrapping `saga.compensate()` in `Workflow.newDetachedCancellationScope(...)` ensures compensations still run even when the Workflow itself is cancelled.

| Option | Default | Behavior |
|---|---|---|
| `parallelCompensation` | `false` | Sequential compensation runs in reverse registration order. `true` runs all compensations concurrently and collects failures in a `CompensationException` with suppressed exceptions |
| `continueWithError` | `false` | Whether sequential compensation continues after a failure. Only meaningful when `false` is overridden; parallel compensation always runs everything |

After compensation, rethrow the original `ActivityFailure` so the caller sees the failure. Recording the failure separately or sending an alert is the Workflow's outer layer's job. For the broader Saga pattern and alternatives, see [Saga pattern in distributed transactions](/en/posts/saga-pattern-distributed-transaction-design/) and [Transactional Outbox pattern](/en/posts/transactional-outbox-pattern/). For a queue-based retry and DLQ comparison, see [Kafka consumer retries and DLQ](/en/posts/kafka-consumer-retry-dlq-design/).

## 4. Worker Versioning (GA) and the versioning decision guide

### 4.1 Why version deployments at all

Patching manages branches inside your code. Worker Versioning instead splits the **deployment itself into versions**, so old Workflows run on old Workers and new Workflows run on new Workers. The Temporal documentation states that if you can run versioned Worker deployments, Worker Versioning should be the default recommendation over patching. Worker Versioning went GA on March 30, 2026; the older experimental Build ID Compatibility and Versioning Rules APIs remain opt-in through v1.33 and are slated for removal in v1.34.

### 4.2 Deployments, versions, ramping, and PINNED / AUTO_UPGRADE

| Term | Meaning |
|---|---|
| Worker Deployment | The service/deployment unit. Groups versions under one `deployment-name` |
| Worker Deployment Version | Deployment name + Build ID. All Workers of the same build |
| Current Version | Where new Workflows and Auto-Upgrade Workflows go by default |
| Ramping Version | Receives a `0–100%` share of new Workflows; the rest go to Current |
| Target Version | The version a Workflow moves to next (Current or Ramping), decided by Workflow ID |
| `PINNED` | Stays on the Worker Deployment Version where it started until completion. No patching. Used with rainbow deployments |
| `AUTO_UPGRADE` | Moves automatically at Workflow Task boundaries when a new version becomes Current or Ramping. You must keep the code replay-safe with patching |

Turn versioning on by tagging the Worker with a version and declaring a behavior per Workflow Type.

```java
WorkerOptions options = WorkerOptions.newBuilder()
    .setDeploymentOptions(WorkerDeploymentOptions.newBuilder()
        .setVersion(new WorkerDeploymentVersion("orders-worker", System.getenv("BUILD_ID")))
        .setUseVersioning(true)
        .build())
    .build();

Worker worker = factory.newWorker("orders-tq", options);
worker.registerWorkflowImplementationTypes(OrderEntityWorkflowImpl.class);
```

```java
public class OrderEntityWorkflowImpl implements OrderEntityWorkflow {
    @Override
    @WorkflowVersioningBehavior(VersioningBehavior.PINNED)
    public String run(OrderEntityInput input) { /* ... */ }
}
```

Put `@WorkflowVersioningBehavior` on the **implementation method**, not the interface. To cover every Workflow at once, use `WorkerOptions.Builder.setDefaultVersioningBehavior(...)`. If a Workflow declares a behavior while its Worker does not enable versioning, the server rejects the Workflow Task and it retries rather than failing outright. Roll out with the CLI.

```bash
temporal worker deployment describe --name "orders-worker"

# Send 5% of new Workflows to the new build.
temporal worker deployment set-ramping-version \
  --deployment-name "orders-worker" --build-id "$BUILD_ID" --percentage 5

# Promote it to Current when healthy.
temporal worker deployment set-current-version \
  --deployment-name "orders-worker" --build-id "$BUILD_ID"

# Move one PINNED Workflow to a fixed build.
temporal workflow update-options --workflow-id "$WF_ID" \
  --versioning-override-behavior pinned \
  --versioning-override-deployment-name "orders-worker" \
  --versioning-override-build-id "$FIXED_BUILD_ID"
```

`update-options` also accepts `--query`, so you can move only executions matching something like `TemporalWorkerDeploymentVersion='orders-worker:1.42.0'`. To combine a Reset with a version move, use `temporal workflow reset with-workflow-update-options`. To convert a long-lived PINNED Workflow to AUTO_UPGRADE, pass `--versioning-override-behavior auto_upgrade`; the Workflow moves to its Target Version, so the code it lands on must already be patched.

```mermaid
flowchart TD
  A["Deploy new build<br/>Build ID = 1.43"] --> B["Ramp 5%<br/>only new workflows"]
  B --> C{"Error rate · latency OK?"}
  C -->|"No"| D["Stop ramp<br/>instant rollback to<br/>previous build"]
  C -->|"Yes"| E["Promote to Current<br/>AUTO_UPGRADE moves<br/>to new build"]
  E --> F["Keep old-build Workers<br/>until PINNED workflows finish"]
  F --> G["Retire old build<br/>after drainage"]
```

### 4.3 Choosing a versioning behavior

The documentation's decision guide depends on Workflow duration and whether the Workflow uses Continue-As-New.

| Workflow duration | Continue-As-New | Recommended behavior | Patching required |
|---|---|---|---|
| Short (finishes before next deploy) | N/A | `PINNED` | Never |
| Medium (spans multiple deploys) | No | `AUTO_UPGRADE` | Yes |
| Long (weeks to years) | Yes | `PINNED` + Upgrade on Continue-As-New | Never |
| Long (weeks to years) | No | `AUTO_UPGRADE` + patching | Yes |

Know the operational constraints up front.

- **Not compatible with rolling deployments**: Worker Versioning needs two or more versions polling at the same time. Replacing pods one by one cannot satisfy that. Blue-green keeps two versions; rainbow deployments with PINNED keep two or more. Keep old-version Workers until every PINNED Workflow finished and drained. Pair this with [Graceful shutdown in practice](/en/posts/graceful-shutdown-design/) for clean Worker termination.
- **Queue blocking**: If the Current or Ramping version goes down or lacks capacity during a ramp, new and AUTO_UPGRADE Workflows meant for the other version can stall on the Task Queue. Keep both versions provisioned with headroom.
- **The PINNED trap**: PINNED Workflows that live for months keep old builds from draining. Design long-lived Workflows around upgrading at Continue-As-New boundaries (Section 5.4).
- **Child Workflows**: Child Workflows of an AUTO_UPGRADE parent default to AUTO_UPGRADE unless specified otherwise.
- **Default behavior**: Teams adopting Worker Versioning often set `DefaultVersioningBehavior` to AUTO_UPGRADE until every Workflow Type is annotated, then remove the default and make each type explicit.
- **Limits**: The server caps the number of Worker Deployments, versions, and Task Queues; check those before enabling versioning.

## 5. Long-running Workflows — Continue-As-New, Signal/Update/Query, and Upgrade on Continue-As-New

### 5.1 Event History limits and replay cost

There is no limit on how long a Workflow Execution can run. Event History, however, keeps growing. Temporal logs a warning after 10,240 events and terminates a Workflow Execution when:

- Event History exceeds 51,200 events
- Updates exceed 2,000
- Signals exceed 10,000

As you approach these limits, replay volume grows and Workflow Tasks take longer. When a Workflow is evicted from the sticky cache or a Worker restarts, the whole history is replayed again. Long-lived Workflows therefore need a design that checkpoints state and rolls over to fresh history.

### 5.2 Continue-As-New — checkpoint and new Run

Continue-As-New closes the current Run successfully and starts a new Run with the same Workflow ID, a new Run ID, and an empty Event History. Pass the current state as Workflow input. A common shape is an input object with an `Optional<State>` field: the original caller passes `Optional.empty()` and Continue-As-New passes `Optional.of(state)`.

```java
public class OrderEntityWorkflowImpl implements OrderEntityWorkflow {
    private final Deque<String> inbox = new ArrayDeque<>();
    private OrderState state = OrderState.initial();
    private boolean testContinueAsNew;

    @Override
    public String run(OrderEntityInput input) {
        input.state().ifPresent(s -> state = s);
        testContinueAsNew = input.testContinueAsNew();
        while (true) {
            Workflow.await(() -> !inbox.isEmpty() || shouldContinueAsNew());
            while (!inbox.isEmpty()) {
                state = apply(state, inbox.removeFirst());
            }
            if (shouldContinueAsNew()) {
                Workflow.continueAsNew(new OrderEntityInput(Optional.of(state), testContinueAsNew));
            }
        }
    }

    private boolean shouldContinueAsNew() {
        if (Workflow.getInfo().isContinueAsNewSuggested()) {
            return true;
        }
        // A test-only shortcut. In production, trust the server's suggestion.
        return testContinueAsNew && Workflow.getInfo().getHistoryLength() > 2_000;
    }

    @SignalMethod
    public void submit(String command) {
        inbox.addLast(command);
    }
}
```

`Workflow.getInfo().isContinueAsNewSuggested()` is the server's signal that it is time. The experimental `getSuggestContinueAsNewReasons()` tells you why (event count, history size, and so on). Do not call `continueAsNew` from inside Signal or Update handlers; return to the main Workflow loop and process the inbox first. Unprocessed Signals do not carry over to the new Run, and Update completion (`WorkflowExecutionUpdateCompleted`) could be lost. To process Updates exactly once across Continue-As-New, deduplicate by the Update ID from `Workflow.getCurrentUpdateInfo()`. In tests, lower the history threshold with a flag such as `testContinueAsNew` to exercise the path quickly. For the scheduling side of periodic long-running Workflows, see [Distributed scheduler design](/en/posts/distributed-scheduler-design/).

### 5.3 Signal, Query, and Update

There are three ways for the outside world to talk to a Workflow.

| Mechanism | Direction | Return value | Event History | Notes |
|---|---|---|---|---|
| Signal | Async, one-way | None | `WorkflowExecutionSignaled` | Caller owns retries and ordering. 10,000 limit |
| Query | Sync read | Value | Not recorded | Must not mutate state. Works on closed Workflows too |
| Update | Sync request/response | Value or exception | `UpdateAccepted`, `UpdateCompleted` | Validator rejects before history. 2,000 limit |

```java
@UpdateMethod
public int addItem(AddItemCommand command) {
    state = state.withItem(command.itemId());
    return state.items().size();
}

@UpdateValidatorMethod(updateName = "addItem")
public void validateAddItem(AddItemCommand command) {
    if (state.items().contains(command.itemId())) {
        throw new IllegalArgumentException("duplicate item: " + command.itemId());
    }
}

@QueryMethod
public OrderStatus status() {
    return state.status();
}
```

An Update validator takes the same arguments, returns `void`, and cannot mutate state. If it throws, the Update is rejected before `WorkflowExecutionUpdateAccepted` enters history. Throwing `ApplicationFailure` from an Update handler fails the Update; any other exception fails the Workflow Task and retries it. Handlers may block and can call Activities or `Workflow.sleep()`. You cannot send an Update directly from one Workflow to another; do it through an Activity and the client. Callers either invoke the `@UpdateMethod` on a typed stub and wait for completion, or call `client.startUpdate(...)` to await only acceptance and retrieve the result later through a `WorkflowUpdateHandle`.

### 5.4 Upgrade on Continue-As-New — switch versions at the boundary

A PINNED Workflow normally stays on its starting version even across Continue-As-New. Upgrade on Continue-As-New, in Public Preview, lets it cross to a new version at that boundary. Each Run remains pinned to one version with no patching needed; when the server reports that the Target Version changed, the Workflow performs Continue-As-New with the new Run's initial versioning behavior set to AUTO_UPGRADE.

```java
if (Workflow.getInfo().isContinueAsNewSuggested()
        || Workflow.getInfo().isTargetWorkerDeploymentVersionChanged()) {
    ContinueAsNewOptions options = ContinueAsNewOptions.newBuilder()
        .setInitialVersioningBehavior(InitialVersioningBehavior.AUTO_UPGRADE)
        .build();
    Workflow.newContinueAsNewStub(OrderEntityWorkflow.class, options)
        .run(new OrderEntityInput(Optional.of(state), testContinueAsNew));
    throw new IllegalStateException("unreachable");
}
```

`isTargetWorkerDeploymentVersionChanged()` is experimental and arrived in Java SDK 1.34.0 (PR #2811); `InitialVersioningBehavior.AUTO_UPGRADE` lives in `io.temporal.common`. Only the first Workflow Task of the new Run starts as AUTO_UPGRADE; afterward the Workflow follows the PINNED annotation on its type again. In other words, it crosses to the new version once per Continue-As-New boundary.

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Temporal Server
  participant W1 as Worker v1 PINNED
  participant W2 as Worker v2
  C->>S: startWorkflow(OrderEntity)
  S->>W1: Workflow Task run 1
  W1-->>S: commands and wait state
  Note over S: Promote Current Version to v2
  S->>W1: Next Workflow Task
  W1->>W1: isTargetWorkerDeploymentVersionChanged = true
  W1->>S: ContinueAsNew + AUTO_UPGRADE with state
  S->>W2: First Workflow Task of new run
  W2-->>S: Continue on v2 code
```

The limits are clear. Target Version changes refresh only when the Workflow runs a Workflow Task, so sleeping Workflows need a Signal to wake up and check. Do not busy-poll with a timer; check at natural boundaries such as accepting an Update, starting an Activity, or starting a Child Workflow. The new version must also accept the input object passed by the previous version; compatibility is your responsibility, and an incompatible input fails the first Workflow Task of the new Run. The pattern adds nothing for AUTO_UPGRADE Workflows, so use it with PINNED only.

## 6. Spring Boot 4 integration, replay tests, and an operations checklist

### 6.1 Dependencies and configuration

`temporal-spring-boot-starter` supports Spring Boot 2.x, 3.x, and 4.x. In Spring Boot 4, the web starter was renamed to `spring-boot-starter-webmvc`.

```gradle
dependencies {
    implementation 'org.springframework.boot:spring-boot-starter-webmvc'
    implementation 'io.temporal:temporal-spring-boot-starter:1.42.0'
    testImplementation 'io.temporal:temporal-testing:1.42.0'
}
```

If you wrap a Spring AI agent in a Temporal Workflow, 1.42 requires declaring `io.temporal:spring-ai` separately. Its version is independent of the SDK and it needs Spring AI 2.1+, Spring Boot 4.2+, and Java 17+. On Spring AI 1 / Spring Boot 3, pin `io.temporal:temporal-spring-ai:1.40.x`. For Spring AI itself and tool calling, see the [Spring AI guide](/en/posts/spring-ai-guide/) and [MCP 2026 stateless transport and Spring AI security](/en/posts/mcp-2026-stateless-spring-ai-security-design/).

```yaml
spring:
  temporal:
    connection:
      target: localhost:7233
    namespace: default
    start-workers: true
    workers-auto-discovery:
      workflow-packages:
        - com.example.orders.temporal
    workers:
      - task-queue: orders-tq
        name: orders-worker
    workflow-cache:
      max-instances: 1000
      max-threads: 8
```

Register Workflow and Activity implementations as beans; the annotations make them discoverable. On `@WorkflowImpl(taskQueues = "orders-tq")` and `@ActivityImpl(taskQueues = "orders-tq")`, `taskQueues` takes Task Queue names (Workers are named by task queue if no name is given) and the `workers` attribute takes Worker names. Activity implementation classes must be Spring beans (`@Component`).

```java
@Component
@ActivityImpl(taskQueues = "orders-tq")
public class OrderActivitiesImpl implements OrderActivities {
    @Override
    public void reserveStock(String reservationId, Order order) { /* ... */ }
}

@WorkflowImpl(taskQueues = "orders-tq")
public class OrderEntityWorkflowImpl implements OrderEntityWorkflow {
    @Override
    @WorkflowVersioningBehavior(VersioningBehavior.PINNED)
    public String run(OrderEntityInput input) { /* ... */ }
}
```

To enable Worker Versioning through Spring Boot, add `deployment-properties` to the Worker configuration.

```yaml
    workers:
      - task-queue: orders-tq
        name: orders-worker
        deployment-properties:
          deployment-name: orders-worker
          build-id: ${BUILD_ID}
          use-versioning: true
          default-versioning-behavior: pinned
```

For fine-grained tuning, declare customizer beans such as `TemporalOptionsCustomizer<WorkflowServiceStubsOptions.Builder>`. Starting in 1.42, `ActivityClient` and `NexusClient` beans are auto-configured for root and non-root namespaces, adjustable via `TemporalOptionsCustomizer<NexusClientOptions.Builder>`. Client code builds a stub from the injected `WorkflowClient` and starts it.

```java
OrderEntityWorkflow workflow = workflowClient.newWorkflowStub(
    OrderEntityWorkflow.class,
    WorkflowOptions.newBuilder()
        .setWorkflowId("order-" + order.id())
        .setTaskQueue("orders-tq")
        .build());
WorkflowClient.start(workflow::run, new OrderEntityInput(Optional.empty(), false));
```

Fixing the Workflow ID to a business key (`order-<id>`) makes duplicate starts easy to prevent. By default a running Workflow with the same ID rejects a new start, so retrying clients can resend with the same ID safely. Reusing an ID after the Workflow is closed is governed by `WorkflowIdReusePolicy`.

### 6.2 `TestWorkflowEnvironment` and `WorkflowReplayer`

Split tests into two layers: verify Workflow logic, timers, and retries with the in-memory test server `TestWorkflowEnvironment`, and verify history compatibility with `WorkflowReplayer`.

```java
public class OrderEntityWorkflowTest {
    @RegisterExtension
    static final TestWorkflowExtension testWorkflow = TestWorkflowExtension.newBuilder()
        .setWorkflowTypes(OrderEntityWorkflowImpl.class)
        .setDoNotStart(true)
        .build();

    @Test
    void completesAfterRestock(TestWorkflowEnvironment env, Worker worker, WorkflowClient client) {
        worker.registerActivitiesImplementations(mock(OrderActivities.class,
            withSettings().withoutAnnotations()));
        env.start();
        OrderEntityWorkflow workflow = client.newWorkflowStub(OrderEntityWorkflow.class,
            WorkflowOptions.newBuilder().setTaskQueue(worker.getTaskQueue()).build());
        WorkflowClient.start(workflow::run, new OrderEntityInput(Optional.empty(), false));
        // Skip time instead of waiting for the timer.
        env.sleep(Duration.ofHours(2));
        assertEquals("SHIPPED", workflow.status());
    }
}
```

`TestWorkflowEnvironment` supports automatic time skipping, so multi-day timers pass instantly. When substituting an Activity with Mockito, always add `withSettings().withoutAnnotations()`: if `@ActivityInterface` is copied onto the mock class, Temporal tries to register the mock as a real Activity implementation and breaks. Use `TestWorkflowExtension` (with the `temporal-testing-junit5` capability) on JUnit 5, `TestWorkflowRule` on JUnit 4, and `TestActivityEnvironment` for standalone Activity tests. For full Spring context integration tests, set `spring.temporal.test-server.enabled: true` so the connection points at the in-memory test server. General Spring Boot test principles such as context caching and `@MockitoBean` are the same as in [Spring Boot testing strategy](/en/posts/spring-boot-testing-strategy/).

```java
class OrderWorkflowReplayTest {
    @Test
    void replaysProductionHistory() {
        WorkflowReplayer.replayWorkflowExecution(
            new File("src/test/resources/histories/order-42.json"),
            OrderEntityWorkflowImpl.class);
    }

    @Test
    void replaysBatchOfHistories() {
        List<WorkflowExecutionHistory> histories = HistoryFixtureLoader.loadAll();
        WorkflowReplayer.replayWorkflowExecutions(
            histories, true, OrderEntityWorkflowImpl.class, OrderSagaWorkflowImpl.class);
    }
}
```

`WorkflowReplayer` replays JSON or server-fetched history against new code, catching non-determinism before deployment. Exporting production histories periodically into the repository and running them in CI catches missing patches and `getVersion` branch typos before a deploy. `replayWorkflowExecutions(histories, true, ...)` pulls histories from a server and is handy for checking executions in a staging namespace.

### 6.3 Operations checklist

- [ ] Workflow code uses only `Workflow` APIs — no `System.currentTimeMillis()`, `new Random()`, `UUID.randomUUID()`, or `Thread.sleep()`
- [ ] All external HTTP, DB, and LLM calls live inside Activities
- [ ] Every Activity sets `StartToCloseTimeout` or `ScheduleToCloseTimeout`, and the total retry budget fits inside `ScheduleToCloseTimeout` and upstream deadlines
- [ ] Activities and compensation Activities are idempotent, with non-retryable error types declared
- [ ] Long-running Activities send heartbeats, set `HeartbeatTimeout`, and react to cancellation
- [ ] Multi-step failure paths register Saga compensations just before the call and rethrow the original exception after compensating
- [ ] Deployments are blue-green or rainbow, not rolling, and old-build Workers stay up until drained
- [ ] Each Workflow Type chooses PINNED or AUTO_UPGRADE deliberately, and AUTO_UPGRADE paths are patched
- [ ] Continue-As-New triggers on Event History limits (51,200 events, 2,000 Updates, 10,000 Signals) and `isContinueAsNewSuggested()`
- [ ] Continue-As-New is never called from Signal or Update handlers, and Updates are deduplicated by Update ID
- [ ] Upgrade on Continue-As-New has input-compatibility checks and a runbook to wake sleeping Workflows with a Signal
- [ ] A `WorkflowReplayer` replay test runs in CI and includes real production history samples
- [ ] Server upgrades update the Visibility schema (v1.15, ES v15) first, and legacy Worker Versioning pollers are gone before v1.34
- [ ] The Java SDK 1.42 upgrade updates the Spring AI module coordinates and `WorkflowOutboundCallsInterceptor` implementations
- [ ] Namespace retention on Temporal Cloud or self-hosted is longer than the retry and replay-test window

Temporal hands "retry on failure" to the framework in exchange for one rule on orchestration code: determinism. Keep determinism and Event History limits in mind, split deployment versions, and design Sagas and Continue-As-New deliberately, and your business flows continue no matter when a Worker dies.
