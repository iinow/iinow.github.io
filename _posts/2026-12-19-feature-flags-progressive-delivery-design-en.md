---
layout: post
title: "Feature Flags & Progressive Delivery in Practice: OpenFeature, Argo Rollouts, Canary, and Debt Governance"
summary: "Feature flags and progressive delivery: four toggle types, OpenFeature 1.23.0 hooks, Argo Rollouts v1.11.0 canary and blue-green, Expand-Contract, flag debt."
image: /img/og/feature-flags-progressive-delivery-design-en.png
image_alt: "Feature Flags & Progressive Delivery in Practice: OpenFeature, Argo Rollouts, Canary, and Debt Governance"
category: Dev
lang: en
ref: feature-flags-progressive-delivery-design
permalink: /en/posts/feature-flags-progressive-delivery-design/
---

<dl class="facts">
  <div><dt>Toggle types</dt><dd>4</dd></div>
  <div><dt>OpenFeature</dt><dd>1.23.0</dd></div>
  <div><dt>Rollouts</dt><dd>v1.11.0</dd></div>
  <div><dt>Schema</dt><dd>Expand</dd></div>
</dl>

## Deployed, but the feature is still off

Shipping a new feature does not mean deploying it and releasing it on the same day. The code can already be in production while a flag keeps it invisible to users; when the time is right, you flip the flag. A **feature flag** is the simplest way to separate **deployment from release**.

The trouble starts after the flag is turned on. Flags that outlive the launch double the branches in your code. A canary rollout sends 5% of traffic to the new version, errors appear, and when you try to roll back the database schema has already changed so the old version cannot read it. Or the rollout machinery is in place but nobody defined what to watch before stopping, so a human still approves releases at 3 a.m. from a dashboard.

This article covers the following, based on OpenFeature Java SDK 1.23.0, Argo Rollouts v1.11.0 with the Gateway API traffic plugin v0.18.0, and Spring Boot 4.2.

1. Hodgson/Fowler's four toggle types, and how longevity and dynamism decide where a flag lives and how it gets cleaned up
2. OpenFeature's vendor-neutral API, providers, and hooks; the Spec 1.4.10 guarantee; and OpenTelemetry observability
3. Argo Rollouts canary and blue-green, the Gateway API plugin v0.18.0, and automatic rollback with AnalysisTemplate
4. Database schema compatibility and Expand-Contract so rollbacks do not break
5. Governing flag technical debt with metadata and CI detection

Shutdown handling and health checks for zero-downtime deployments were covered in [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/) and [Kubernetes Probes and Resource Limits in Practice](/en/posts/k8s-probes-and-resources-design/). Here we focus on splitting traffic between versions and exposing features.

## 1. Separating Deployment from Release, and the Four Toggle Types

### 1.1 Deployment is not the same thing as release

**Deployment** means a new artifact is running in an environment. **Release** means users start using the new feature. Traditional deployments bundled the two: feature code, schema changes, and config changes all went out together, so one bad line meant rolling everything back.

Feature flags separate them. Incomplete features can be merged to trunk and deployed as latent code, and the release date is a product and operations decision. When something breaks, you turn the flag off and cut the feature in seconds without redeploying. Progressive delivery adds automated traffic shifting on top: raise the percentage step by step, watch metrics, and stop or roll back.

### 1.2 Pete Hodgson's four toggles

Treating every feature flag the same way eventually hurts. In *Feature Toggles (aka Feature Flags)* (2017) on martinfowler.com, Pete Hodgson classified toggles along two axes — **longevity** and **dynamism** — into four categories.

| Type | Longevity | Dynamism | Typical use |
|---|---|---|---|
| Release Toggle | Usually days to a week or two; product toggles longer | Static (on/off) | Merge unfinished features to trunk, coordinate launch timing |
| Experiment Toggle | Until statistical significance (hours to weeks) | Varies per request (consistent bucket) | A/B tests, UI copy and purchase-flow experiments |
| Ops Toggle | Mostly short-lived, some kill switches last years | Reconfigured immediately by operators | Load shedding, disabling expensive features, incident mitigation |
| Permission Toggle | Up to several years | Varies per request (user, plan, tenant) | Paid features, internal alpha/beta, specific customers |

An Experiment Toggle needs **consistent cohort assignment** so the same user always takes the same code path. Typically you hash a stable key such as `userId` into buckets (in OpenFeature that key is `targetingKey`). The configuration stays fixed while the experiment runs: changing the split mid-flight mixes the samples and invalidates the statistics.

A Permission Toggle opens a feature to a specific set of users rather than a random cohort. Hodgson calls turning a feature on for internal staff first a "Champagne Brunch", distinct from a random canary release. Some permission toggles, like paid-plan features, last for years.

### 1.3 Longevity and dynamism decide where a flag lives and how it dies

The split between the two axes is the heart of the design.

- **Long-lived Ops and Permission toggles** belong in durable stores such as a database, a configuration management system, or an authorization system. Operators must be able to change them without a deployment (a kill switch is a "manually managed circuit breaker"), so pinning them only in a deployment manifest is wrong. Long-lived does not mean "never cleaned up"; it means the flag needs an owner, change history, and audit.
- **Short-lived Release toggles** are targets for CI/CD and code cleanup. Living in code for a few days and then disappearing is normal; once rollout reaches 100%, you delete the flag branch and the old code path together.
- **Experiment toggles** keep their routing configuration fixed for the duration and compute the bucket dynamically per request. The experiment platform owns them, and they end when the result is in.

```mermaid
flowchart TD
  Q["Put a new feature behind a flag"] --> L{"Will it be deleted<br/>with its code in days to 2 weeks?"}
  L -->|"Yes · launch"| REL["Release Toggle<br/>static on/off · CI/CD cleanup"]
  L -->|"No"| E{"Plan to measure A/B results<br/>with metrics?"}
  E -->|"Yes"| EXP["Experiment Toggle<br/>hash targetingKey · keep for experiment"]
  E -->|"No"| P{"Access by user, plan,<br/>or tenant?"}
  P -->|"Yes"| PERM["Permission Toggle<br/>DB or auth system · long-lived"]
  P -->|"No"| OPS["Ops Toggle<br/>kill switch · load shedding · config"]
```

Throwing every flag into one store without classification means old Release flags never get deleted, or kill switches can only be flipped by redeploying code. Walk through this decision tree before adding a flag.

## 2. OpenFeature 1.23.0 — A Vendor-Neutral API and Spring Boot Integration

### 2.1 Why OpenFeature instead of a vendor SDK

Put a vendor SDK directly into your code and switching flag vendors rewrites your codebase. CNCF's **OpenFeature** breaks that coupling by standardizing the evaluation API, SDKs, and the Provider interface. The application only uses an OpenFeature `Client`; a `Provider` performs the actual evaluation. Switching flag systems means swapping the provider.

The current Java dependencies at the time of writing:

```groovy
implementation 'dev.openfeature:sdk:1.23.0'                              // 2026-09-28
implementation 'dev.openfeature.contrib.providers:flagd:0.15.0'        // 2026-10-15
```

The SDK has three layers: API (a global singleton), Client, and Provider. Evaluation context merges in Global → Client → Invocation order, with later values overriding earlier ones.

### 2.2 Basic usage — API, Provider, Client, EvaluationContext

In Spring Boot, register the `OpenFeatureAPI` singleton and a `Client` as beans. At startup, `setProviderAndWait(...)` waits until the provider is ready or in error. With only `setProvider(...)`, the first request right after startup may hit a provider that is not initialized yet.

```java
@Configuration
public class FeatureFlagConfig {

    @Bean
    public OpenFeatureAPI openFeatureAPI() {
        OpenFeatureAPI api = OpenFeatureAPI.getInstance();
        api.setProviderAndWait(new FlagdProvider());   // wait until ready
        return api;
    }

    @Bean
    public Client featureClient(OpenFeatureAPI api) {
        Client client = api.getClient("checkout-service");
        // Client context — merged into every evaluation as a baseline
        client.setEvaluationContext(new ImmutableContext(
            Map.of("region", new Value("kr"))));
        return client;
    }
}
```

Feature code evaluates with an invocation-level context.

```java
EvaluationContext ctx = new ImmutableContext(userId, Map.of(
    "plan", new Value(plan),
    "tenant", new Value(tenantId)));

// just the value
boolean enabled = client.getBooleanValue("checkout.new-flow", false, ctx);

// value plus reason and error code
FlagEvaluationDetails<Boolean> details =
    client.getBooleanDetails("checkout.new-flow", false, ctx);
// details.getValue(), details.getReason(), details.getErrorCode(), details.getVariant()
```

- Every typed method takes a default, as in `getBooleanValue(key, defaultValue, ctx)`. The default is the "safe behavior when the value cannot be obtained".
- The first argument of `ImmutableContext(targetingKey, attributes)` is the `targetingKey`. It anchors consistent bucketing and targeting, so pass a stable user id rather than something that changes per request (a session id or trace id).
- Use `getBooleanValue` when you only need the value, and `FlagEvaluationDetails` from `getBooleanDetails` when you need `reason`, `errorCode`, and `variant` for observability or debugging.

### 2.3 Spec Requirement 1.4.10 — evaluation never throws

The most important guarantee in the OpenFeature specification is **Requirement 1.4.10**.

> Methods, functions, or operations on the client MUST NOT throw exceptions, or otherwise abnormally terminate. Flag evaluation calls must always return the `default value` in the event of abnormal execution.

So flag evaluation code needs no try/catch. Even if the provider is not ready or the network is down, no exception escapes; the default value comes back and `FlagEvaluationDetails` records what went wrong in `errorCode` and `reason`.

| Error Code | Meaning | Common cause |
|---|---|---|
| `PROVIDER_NOT_READY` | Evaluated before initialization | Evaluation right after startup, provider connection lost |
| `FLAG_NOT_FOUND` | Flag key does not exist | Typo, old code referencing a deleted flag, environment mismatch |
| `TYPE_MISMATCH` | Flag type differs from requested type | Requesting a string flag as a boolean |
| `TARGETING_KEY_MISSING` | Provider requires a targetingKey | User id missing from the invocation context |
| `INVALID_CONTEXT` / `PARSE_ERROR` | Context or flag definition violates rules | Wrong attribute type, broken config file |
| `PROVIDER_FATAL` / `GENERAL` | Irrecoverable or other error | Bad credentials, unknown failure |

`reason` tells you how the value was determined.

| Reason | Meaning |
|---|---|
| `STATIC` | Fixed value with no dynamic evaluation |
| `DEFAULT` | Fell back to the default because there was no dynamic result |
| `TARGETING_MATCH` | Selected by a rule or user targeting match |
| `SPLIT` | Result of pseudorandom assignment (percentage bucket) |
| `CACHED` | Read from cache |
| `DISABLED` | Flag disabled in the management system |
| `STALE` | Value may be out of date |
| `ERROR` | Default returned because of an error |

This leads to a practical decision: **the default value must depend on the toggle type.** For a Release Toggle, the previous behavior (for a new feature, `false`) is the safe default. For an Ops kill switch, having the feature off during a flag-system outage may cause the bigger incident, so a fail-open default (for example `true`) is the right design. Permission toggles keep the default `false` to stay restrictive.

The spec also recommends that client evaluation methods not write log messages (Requirement 1.4.11). Evaluation runs on the hot path of every request, and code deployed before a flag is defined will happily produce thousands of `FLAG_NOT_FOUND` lines per second. Move logging and metrics into hooks.

### 2.4 The hook lifecycle and metric recording

Hooks are middleware around evaluation stages. There are four:

- `before` — right before evaluation. It can return an `Optional<EvaluationContext>` to enrich the context.
- `after` — right after a successful evaluation, receiving `FlagEvaluationDetails`.
- `error` — when evaluation fails, receiving the exception.
- `finally` — always runs, success or failure, receiving the final `FlagEvaluationDetails`. In Java, `finally` is reserved, so the method is named **`finallyAfter`** (spec conditional requirement 4.3.9.1).

Hooks can be registered globally (`api.addHooks`), per client (`client.addHooks`), or per invocation (`FlagEvaluationOptions.builder().hook(...)`). If a `before` or `after` hook throws, the `error` hooks run and the default value is returned.

```java
public class FlagMetricsHook implements Hook<Object> {

    private final MeterRegistry meterRegistry;

    @Override
    public Optional<EvaluationContext> before(HookContext<Object> ctx, Map<String, Object> hints) {
        return Optional.empty();
    }

    @Override
    public void after(HookContext<Object> ctx, FlagEvaluationDetails<Object> details,
                      Map<String, Object> hints) {
        // success-only logic — record metrics once in finallyAfter
    }

    @Override
    public void error(HookContext<Object> ctx, Exception error, Map<String, Object> hints) {
        // error logging and alerting
    }

    @Override
    public void finallyAfter(HookContext<Object> ctx, FlagEvaluationDetails<Object> details,
                             Map<String, Object> hints) {
        meterRegistry.counter("feature_flag.evaluations",
                "flag", ctx.getFlagKey(),
                "variant", String.valueOf(details.getVariant()),
                "reason", String.valueOf(details.getReason()),
                "error", details.getErrorCode() == null ? "none" : details.getErrorCode().name()
        ).increment();
    }
}
```

Putting `targetingKey` (a user id) in a metric tag explodes cardinality. Tag only low-cardinality fields: flag key, variant, reason, and error code. The cardinality rules are covered in [Structured Logging and Metrics in Practice](/en/posts/structured-logging-and-metrics-design/). Hooks run on the evaluation hot path, so keep synchronous I/O and slow work out of them.

### 2.5 OpenTelemetry observability — attribute names differ by SDK

OpenFeature spec Appendix D maps evaluation results to OpenTelemetry's `feature_flag.evaluation` event. The main semantic-convention attributes are:

| Attribute | Requirement | Value |
|---|---|---|
| `feature_flag.key` | Required | Flag key |
| `feature_flag.result.variant` | Conditionally Required | Variant name (for example `on`, `treatment`) |
| `feature_flag.result.value` | Conditionally Required | Evaluated value — required when no variant exists |
| `feature_flag.result.reason` | Recommended | Lowercase snake_case reason such as `targeting_match` |
| `feature_flag.provider.name` | Recommended | Provider name |
| `feature_flag.context.id` | Recommended | Evaluation context id (usually the targetingKey) |
| `error.type` | Conditionally Required | Error code such as `provider_not_ready` |
| `error.message` | Conditionally Required | Error description |

When `feature_flag.result.variant` is present it is preferred over `value`, since the value itself may be large or sensitive.

One caveat. OpenFeature spec issue **#373** (2026-04) points out that exported attribute names differ across SDKs and hooks. The Java hook, for example, can emit the legacy names `feature_flag.variant` and `feature_flag.provider_name` instead of `feature_flag.result.variant` and `feature_flag.provider.name`, and drop some attributes. Before binding dashboards to attribute names, check what your SDK version actually emits; if needed, record canonical names yourself in the custom hook's `finallyAfter` as an OpenTelemetry span event or Micrometer metric.

```mermaid
sequenceDiagram
  participant A as Application
  participant C as OpenFeature Client
  participant H as Hook
  participant P as Provider flagd
  participant O as OTel recorder
  A->>C: getBooleanDetails(key, defaultValue, ctx)
  C->>H: before
  H-->>C: Optional EvaluationContext
  C->>P: resolve(key, mergedCtx)
  alt normal evaluation
    P-->>C: value, variant, reason
    C->>H: after
  else error
    P-->>C: errorCode, errorMessage
    C->>H: error
  end
  C->>H: finallyAfter
  H->>O: record feature_flag.evaluation event
  C-->>A: FlagEvaluationDetails · defaultValue on error
```

For connecting evaluation with tracing, see the context propagation section in [OpenTelemetry Distributed Tracing in Practice](/en/posts/opentelemetry-distributed-tracing-design/).

## 3. Argo Rollouts v1.11.0 — Canary, Blue-Green, and Automatic Rollback

### 3.1 Canary or blue-green?

Argo Rollouts replaces the Kubernetes `Deployment` with a `Rollout` resource that offers canary and blue-green strategies. Both create a new ReplicaSet alongside the old one, but they split traffic and roll back differently.

| Aspect | Canary | Blue-Green |
|---|---|---|
| Traffic split | Raise the ratio step by step with `setWeight` | Switch the `activeService` selector to the new version at once |
| Version coexistence | Old and new serve requests at the same time | New waits behind `previewService` with no production traffic until promotion |
| Resources | Basic canary scales with the ratio; with a traffic router, stable stays at 100% (up to 2x) | Active and preview both run, roughly 2x |
| Rollback | Abort returns traffic to 100% stable immediately | Point `activeService` back to the old ReplicaSet |
| Defaults | `maxSurge` 25% · `maxUnavailable` 25% | `autoPromotionEnabled` true · `scaleDownDelaySeconds` 30s |
| Best for | Compatible APIs, gradual exposure and observation | Schema-first changes then one switch, pre-verification in preview |

Blue-green reduces the time both versions serve production traffic, but the switch is all at once, so a compatibility problem hits every request. The official docs state that blue-green with ALB Ingress is not supported without a chance of downtime. Also, changing a Service selector has a propagation delay while nodes update iptables, so the controller waits `scaleDownDelaySeconds` (default 30 seconds) before scaling the old pods down.

### 3.2 Pod counts depend on whether trafficRouting is set

The most common canary misconception is that `setWeight` is the actual traffic ratio.

- **No traffic router (basic canary)** — the controller approximates the weight by pod count. As in the official example, with replicas 10 and `setWeight: 10`, you get 1 new pod and 9 old pods. For `setWeight: 41` it picks the closest whole ratio, 4:6. Matching fine-grained 1% or 5% ratios with pods takes dozens of replicas, which is why you pair the canary with a traffic router.
- `maxSurge` and `maxUnavailable` (default 25% each) apply only to this **basic canary** pod math. When `trafficRouting` is set, the stable ReplicaSet stays at full 100% scale during the update, and you control canary pod count separately with `setCanaryScale` — available only with a traffic router, in three forms: `replicas`, `weight`, and `matchTrafficWeight`.
- Mixing `setCanaryScale` and `setWeight` carelessly sends traffic beyond pod capacity. With replicas 10, `setCanaryScale.weight: 10` (1 pod) followed by `setWeight: 90` puts 90% of traffic on one pod. You must reset with `matchTrafficWeight: true` to restore the default behavior.
- `dynamicStableScale: true` (since v1.1) shrinks stable as traffic moves to canary to save resources. The trade-off is a longer recovery on Abort, since stable has to scale back up.

### 3.3 Gateway API plugin v0.18.0 — percentage weights and header routing

Kubernetes Gateway API expresses traffic splitting with standard resources such as `HTTPRoute` (see [Kubernetes Gateway API in Practice](/en/posts/kubernetes-gateway-api-design/)). Argo Rollouts' Gateway API traffic router plugin edits the `HTTPRoute` `backendRefs` weights directly so `setWeight` is honored exactly. The plugin name is `argoproj-labs/gatewayAPI`, configured under `trafficRouting.plugins` with `httpRoute` and an optional `namespace`.

Releases **v0.17.0** (2026-09-01) and **v0.18.0** (2026-11-18) brought changes that matter in production.

- **v0.17.0 — pingPong on every route type** — supports the `pingPong` strategy for `HTTPRoute`, `GRPCRoute`, `TCPRoute`, and `TLSRoute`. It alternates stable and preview pods to move long-lived connections (WebSocket, gRPC streams) to the new version without downtime (requires Argo Rollouts v1.10.0+).
- **v0.17.0 — `maxTrafficWeight` above 100** — enables fine-grained canaries with weights over 100. The catch: rollouts that already set `maxTrafficWeight` change meaning. With `maxTrafficWeight: 1000`, `setWeight: 10` is **1%**, not 10%. Review `setWeight` values before upgrading.
- **v0.18.0 — `setHeaderRoute` prefix escaped and anchored** — Gateway API has no header prefix match type, so the plugin turns a prefix into a `RegularExpression`. It used to build `<prefix>.*` verbatim; it now builds `^<prefix>.*`, escaping regex characters in the prefix. This fixes unanchored implementations such as Traefik matching `canary` against `not-canary`, and `prefix: v1.0` matching `v1x0`.
- **v0.18.0 — header routes inherit the original route** — routes created for header-based steps inherit timeouts, retries, and filters from the original `HTTPRoute`. Experiment backend ports are also matched to each route's stable port when the stable Service exposes several ports.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: checkout
spec:
  replicas: 10
  selector:
    matchLabels:
      app: checkout
  template:
    metadata:
      labels:
        app: checkout
    spec:
      containers:
        - name: checkout
          image: registry.example.com/checkout:2.4.0
          ports:
            - containerPort: 8080
  strategy:
    canary:
      stableService: checkout-stable
      canaryService: checkout-canary
      trafficRouting:
        plugins:
          argoproj-labs/gatewayAPI:
            httpRoute: checkout-route
            # namespace: checkout        # defaults to the Rollout namespace
      analysis:
        templates:
          - templateName: checkout-canary
        args:
          - name: service
            value: checkout-stable
      steps:
        - setWeight: 5
        - pause: { duration: 2m }
        - setWeight: 25
        - pause: { duration: 5m }
        - setWeight: 50
        - pause: { duration: 5m }
        - setWeight: 100
```

```mermaid
flowchart TD
  U["Rollout detects new revision"] --> S["Create canary ReplicaSet<br/>wire stableService and canaryService"]
  S --> W1["setWeight 5<br/>pause 2m"]
  W1 --> A1{"AnalysisRun<br/>error rate and p99 OK?"}
  A1 -->|"fail · over failureLimit"| AB["Abort<br/>traffic 100% stable · scale down canary"]
  A1 -->|"pass"| W2["setWeight 25 to 50<br/>pause 5m"]
  W2 --> A2{"AnalysisRun OK?"}
  A2 -->|"fail"| AB
  A2 -->|"pass"| W3["setWeight 100<br/>scale down stable"]
```

### 3.4 AnalysisTemplate — deciding what to watch before stopping

An `AnalysisTemplate` queries metrics such as Prometheus periodically and judges success or failure; when a Rollout updates it instantiates one as an `AnalysisRun`. A run ends as `Successful`, `Failed`, or `Inconclusive`, and that result continues, aborts, or pauses the Rollout. There are two styles of analysis.

- **Background analysis** — attached to `strategy.canary.analysis`, it runs alongside the canary steps. `startingStep` delays its start.
- **Inline analysis** — an `analysis` step inside `steps` that blocks that step until the run completes.
- Blue-green uses `prePromotionAnalysis` and `postPromotionAnalysis` before and after promotion.

Here is a template that watches error rate and p99 latency every minute and aborts when consecutive failures exceed `failureLimit`.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AnalysisTemplate
metadata:
  name: checkout-canary
spec:
  args:
    - name: service
  metrics:
    - name: error-rate
      interval: 1m
      successCondition: result[0] < 0.005
      failureLimit: 2
      provider:
        prometheus:
          address: http://prometheus.monitoring:9090
          query: |
            sum(rate(http_server_requests_seconds_count{service="{{args.service}}",status=~"5.."}[2m]))
            /
            clamp_min(sum(rate(http_server_requests_seconds_count{service="{{args.service}}"}[2m])), 0.000001)
    - name: p99-latency
      interval: 1m
      successCondition: result[0] < 0.3
      failureLimit: 2
      provider:
        prometheus:
          address: http://prometheus.monitoring:9090
          query: |
            histogram_quantile(0.99,
              sum by (le) (rate(http_server_requests_seconds_bucket{service="{{args.service}}"}[2m])))
```

A few design notes.

- **With small samples, a 5% canary's error rate lies in both directions.** One 500 out of twenty requests is already 5%. Add a minimum-volume condition (for example `and sum(rate(...)) > 1`), or use absolute error counts and looser thresholds. The `clamp_min` above prevents dividing by zero and producing `NaN` when traffic is idle.
- `failureLimit` is how many failures stop the rollout. Use 2 or 3 to absorb noise, and catch fatal errors quickly with a separate metric condition.
- On Abort, the Rollout returns traffic to stable and scales the canary down.

What changed in **Argo Rollouts v1.11.0** (2026-12-09) that matters in production:

- **BREAKING — Web metric provider on empty and non-JSON bodies** — previously, empty or non-JSON responses skipped the conditions and always counted as `Successful`. From v1.11.0, `successCondition` and `failureCondition` are evaluated for those responses too. Templates relying on the old behavior must be updated.
- **BREAKING — dashboard binds 127.0.0.1** — `kubectl argo rollouts dashboard` and the bundled dashboard Deployment now bind `127.0.0.1` by default. Expose it through a Service only with an explicit `--address 0.0.0.0`.
- **Metric provider additions** — Prometheus basic auth and Google Managed Prometheus auth, plus a per-metric accountId override for New Relic.
- **Weight and abort fixes** — reject `maxTrafficWeight` below 1 (#4924), avoid int32 overflow for large `maxTrafficWeight` (#4923), shift traffic to stable aborting before scaling down the canary (#4900), and clear canary traffic weights when switching to blue-green (#4223).

(Referencing one `AnalysisTemplate` inside another is a composition feature from v1.7 in 2024, not a v1.11.0 change.)

## 4. Why Rollbacks Break — Schema Compatibility and Expand-Contract

### 4.1 When a 5% canary becomes a full outage

In any canary or blue-green update, **version N and version N+1 look at the same database at the same time.** Turning a flag off to hide the new feature does not change the fact that old and new share tables, columns, and cache serialization formats. If the new version made a change the old version cannot handle, an Abort does not help: the old version can no longer read or write.

Typical cases:

- Dropping or renaming a column immediately — the old code's SELECT and INSERT statements fail.
- Adding `NOT NULL` without a default — old code inserting without that column fails.
- Type or length changes, enum value changes — old parsers break.
- Redis or JSON serialization schema changes — old and new pods cannot read each other's cache.
- Adding a required field to an event schema — old consumers fail to deserialize.

Progressive delivery is therefore a **schema compatibility strategy** before it is an application deployment strategy. The lock-safe DDL and Expand-Contract steps from [Zero-Downtime Schema Migration in Practice](/en/posts/zero-downtime-schema-migration/) have to be attached to the deployment order.

### 4.2 The four Expand-Contract steps

| Step | What you do | Compatibility at that point |
|---|---|---|
| 1. Expand | Add a new nullable column or new table | Old code ignores the new column and works |
| 2. Dual Write + Backfill | New code writes both structures; backfill existing rows | Old code only needs the old column |
| 3. Switch Read | Switch reads to the new column behind a flag | New code deployed and verified before the old one goes away |
| 4. Contract | Remove the old column or constraint after old code is gone | Safe because no old version remains |

```mermaid
flowchart TD
  E1["1. Expand<br/>add nullable column · prepare dual write"] --> E2["2. Dual Write + Backfill<br/>old and new code can both read"]
  E2 --> E3["3. Switch Read<br/>read new column behind a flag"]
  E3 --> E4["4. Contract<br/>after old code is removed, DROP old column"]
  E4 --> C["Remove flag · expiry date reached"]
  E2 -.->|"rollback"| E1
  E3 -.->|"rollback · flag off"| E2
```

The point is **never to run Contract in the same release as Switch Read.** Switch Read can be reverted with a flag; a dropped column cannot. Dropping the old column is a separate release after every old pod has terminated and the rollback window has passed. The period between Expand and Contract must be longer than that window.

### 4.3 Turning a flag off does not undo data

Turning a flag off blocks the new code path, but **side effects already executed** remain: values written to new columns, events already published, cache and search index changes, external payments and notifications. So define a rollback procedure for each flag in advance.

- Confirm the old code can ignore data written by the new code (the Expand state above).
- Guard outbound requests with idempotency keys ([API Idempotency Key Design](/en/posts/idempotency-key-design/)), and clean up events through an outbox or compensation path ([Transactional Outbox Pattern](/en/posts/transactional-outbox-pattern/)).
- If a cache or serialization schema changed, rollback needs TTL expiry or explicit invalidation ([Redis Cache Design](/en/posts/redis-cache-design/)).
- "Turn the flag off and we're back" is true only for code paths. Data needs its own design for going back.

## 5. Flag Technical Debt Governance

### 5.1 Flags are not free — they are debt, not branches

A flag is not just one `if/else`. Each evaluation point adds a branch, you have to test old and new paths together, and N nested flags multiply into 2^N combinations. Leaving a launch-complete flag around forces new code to keep the old path alive and drags tests into combinations that never run in production.

Leaving old code and flags around has a real cost. On August 1, 2012, **Knight Capital** deployed new code to its order router SMARS but failed to copy it to one of eight servers. The new code repurposed a flag that had once enabled a feature called "Power Peg"; on the server that missed the copy, the Power Peg code unused since 2003 was still present. In 45 minutes, 212 orders turned into more than 4 million executions across 397 million shares, and the SEC put the loss at more than $460 million (early press reports said $440 million). Dead code, a repurposed flag, and an incomplete deployment check combined. Cleaning up flags is risk management, not tidiness.

### 5.2 Enforce metadata — owner, expiry, ticket

Record the following metadata whenever you create a flag. It can live in the flag definition metadata of an OpenFeature provider such as flagd, next to the constant or annotation in code, or as attributes in a flag management system.

| Field | Example | Why it matters |
|---|---|---|
| Owner | `checkout-team` | Tells you who to ask when the flag is forgotten |
| Type | `release` / `experiment` / `ops` / `permission` | Decides storage and cleanup approach |
| Expiry | `2027-01-15` | Promises a cleanup deadline after 100% rollout |
| Tracker | `CHECKOUT-1234` | Links the cleanup PR to an issue |
| Default value | `false` | Documents behavior during a flag-system outage |
| Cleanup plan | `delete old path in February release` | Schedules the work before expiry |

A CI lint fails the build when a new flag lacks metadata, and checks that Release toggles have an `expires_at` within 30 days. Permission and Ops toggles require an annual review cadence and a runbook instead of an expiry date.

### 5.3 N days after 100% rollout — detection and automated cleanup PRs

If finding stale flags depends on human memory, nobody finds them. Let CI read evaluation telemetry and flag definitions.

- **Telemetry-based detection** — from `reason` and `variant` metrics, find Release flags where every evaluation returns the same variant (for example 100% `true`) for a period. Build a "100% rolled out, N days elapsed" list and notify the owner.
- **Definition file scanning** — when flag definitions live in files or Git as in flagd, CI reads the definitions and finds flags past their expiry or left with only `defaultVariant`.
- **Automated cleanup PRs** — for qualifying Release and Experiment flags, CI opens a PR that removes the branch, old path, and flag definition together. Humans only review and merge.
- **Block expired flag references** — fail the build when new code references an expired flag key, so debt cannot grow back.
- **Flag age dashboard** — report total flags, oldest flag age, and distribution by type; alert over thresholds. Keep Ops kill switches out of auto-deletion, but document owner, runbook, and review cadence.

### 5.4 Test matrix — rules to keep 2^N small

- **Forbid nested flags.** Never read flag B inside flag A. If features must combine, use one flag with several variants, or split into two-stage releases.
- **Test both states on critical paths.** Run the new-path integration test at least once with the flag on and the old path with it off. Test flag evaluation itself in unit tests by swapping the provider or injecting results.
- **The old path is under contract until cleanup.** Before 100% rollout the old code is the default behavior, so changes that break it must be caught before the canary, not after. See [Spring Boot Testing Strategy](/en/posts/spring-boot-testing-strategy/) for the broader test approach.

## 6. Wrap-up — Checklist Before You Adopt This

- **Pick the type first** — decide whether it is Release, Experiment, Ops, or Permission, and choose storage (CI/CD vs config management or DB) and cleanup based on longevity and dynamism.
- **OpenFeature SDK 1.23.0, flagd provider 0.15.0** — confirm provider readiness at startup with `setProviderAndWait(...)` and check the default matches the outage behavior (previous behavior for Release, fail-open for kill switches).
- **Evaluation never throws (Spec 1.4.10)** — record `reason` and `errorCode` from `getBooleanDetails`, and do not log on the client evaluation path (1.4.11).
- **Record metrics in the `finallyAfter` hook** — tag only flag key, variant, reason, and errorCode, never targetingKey. OTel attribute names differ by SDK (#373); verify emitted attributes or write canonical names from a custom hook.
- **Argo Rollouts v1.11.0** — basic canary approximates by pod ratio (`maxSurge`/`maxUnavailable` 25%); use the Gateway API plugin v0.18.0 and `maxTrafficWeight` for 1% steps. Since v0.17.0, `maxTrafficWeight` over 100 changes how `setWeight` is interpreted.
- **AnalysisTemplates include a minimum sample** — error rate, p99 latency, `failureLimit`, and a minimum request volume condition. v1.11.0 changed Web metric provider handling of empty and non-JSON bodies and the dashboard 127.0.0.1 bind; check templates and deployment settings.
- **Schema stays N/N+1 compatible with Expand-Contract** — never Contract in the same release as Switch Read. A flag off only reverts code paths, so define rollback for data, events, and cache separately.
- **Leave owner, expiry, issue, and default on every flag** — have CI open a cleanup PR for Release flags N days after 100% rollout. Forbid nested flags and test both flag states on critical paths.

Feature flags and progressive delivery are less a "ship faster" technique than a way to **separate deployment from release and design for rollback**. Decide each flag's lifetime, decide its default when evaluation fails, keep schemas N/N+1 compatible, and delete flags after launch — with those four in place, a 5% canary and an Abort button finally become safe controls.

Related posts: [Kubernetes Gateway API in Practice](/en/posts/kubernetes-gateway-api-design/), [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/), [Kubernetes Probes and Resource Limits in Practice](/en/posts/k8s-probes-and-resources-design/), [Zero-Downtime Schema Migration in Practice](/en/posts/zero-downtime-schema-migration/), [OpenTelemetry Distributed Tracing in Practice](/en/posts/opentelemetry-distributed-tracing-design/), [Structured Logging and Metrics in Practice](/en/posts/structured-logging-and-metrics-design/), [Circuit Breaker and Retry in Practice](/en/posts/circuit-breaker-and-retry-design/), [Spring Boot Testing Strategy](/en/posts/spring-boot-testing-strategy/), [API Idempotency Key Design](/en/posts/idempotency-key-design/), [Transactional Outbox Pattern](/en/posts/transactional-outbox-pattern/).
