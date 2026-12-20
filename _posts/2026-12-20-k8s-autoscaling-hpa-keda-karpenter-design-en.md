---
layout: post
title: "Kubernetes Autoscaling in Practice — HPA, KEDA, Karpenter, and VPA Together"
summary: "Kubernetes autoscaling in practice: HPA v2 behavior, 1.37 tolerance and scale-to-zero, KEDA 2.21 security fixes, Karpenter 1.15, VPA 1.8 and safe combinations."
image: /img/og/k8s-autoscaling-hpa-keda-karpenter-design-en.png
image_alt: "Kubernetes Autoscaling in Practice — HPA, KEDA, Karpenter, and VPA Together"
category: Dev
lang: en
ref: k8s-autoscaling-hpa-keda-karpenter-design
permalink: /en/posts/k8s-autoscaling-hpa-keda-karpenter-design/
---

<dl class="facts">
  <div><dt>Kubernetes</dt><dd>v1.37</dd></div>
  <div><dt>KEDA</dt><dd>v2.21.2</dd></div>
  <div><dt>Karpenter</dt><dd>v1.15.3</dd></div>
  <div><dt>VPA</dt><dd>v1.8.1</dd></div>
</dl>

## Autoscaling is not a matter of switching on one component

Run a Kubernetes cluster for a while and load will always hit three walls in the same order. First, there are not enough pods. Second, there is no room on any node for the pods that did start. Third, the CPU and memory requests assigned to each pod no longer match what it actually uses. Turn on HPA alone and the first wall goes away while the second and third still block you. Add KEDA and you can scale down to zero on events, but the ceilings of partition count and node capacity remain. Autoscaling is a design exercise in dividing up "what gets scaled", not a single installation step.

As of December 2026, all four pieces have recent releases.

- **Kubernetes v1.37** (2026-08-26) — the per-metric `tolerance` field on HPA went GA (`HPAConfigurableTolerance`, introduced as alpha in v1.33), and scale-to-zero with `minReplicas: 0` (`HPAScaleToZero`) reached beta and is enabled by default.
- **KEDA v2.21.2** (2026-12-16) — a security release with three fixes. The v2.21.0 release (2026-09-23) in the same line fixed the critical CVE-2026-77524.
- **Karpenter v1.15.3** (2026-12-15) — latest patch of the v1.15 line (1.15.0 was released 2026-10-10).
- **VPA v1.8.1** (2026-10-21) — a patch on top of 1.8.0 (2026-09-23), supporting Kubernetes 1.36 through 1.38.

This is not a release tour. It covers six things you change in a running cluster.

1. How the four autoscalers divide the work and the overall loop
2. HPA v2 — `behavior` defaults, 1.37 `tolerance`, `minReplicas: 0`, and preventing flapping
3. KEDA 2.21 — `ScaledObject` and `ScaledJob`, Kafka and Prometheus triggers, security notes for 2.21.0–2.21.2
4. Karpenter 1.15 — `NodePool`, the `Balanced` consolidation policy, disruption budgets, graceful shutdown
5. VPA 1.8 — the five `updateMode` values, in-place resize, and combinations that avoid colliding with HPA
6. Production troubleshooting and a checklist

For probe and resource-limit fundamentals, OOMKilled, and CPU throttling, read [Kubernetes Probes and Resource Limits in Practice](/en/posts/k8s-probes-and-resources-design/) first. For the shutdown ordering that prevents 502s during deploys, read [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/). This article builds on both and asks: how many replicas, when, and based on which signal?

## 1. How the four autoscalers divide the work

### 1.1 They each adjust a different axis

The names look alike, but the four tools adjust four different objects.

- **HPA (HorizontalPodAutoscaler)** — adjusts `replicas` on a workload such as a Deployment or StatefulSet. It is part of the core API (`autoscaling/v2`), so nothing extra needs installing. It scales on resource metrics such as CPU and memory, or on custom and external metrics.
- **KEDA** — reads event sources (Kafka lag, queue depth, Prometheus query results and so on), handles the 0↔1 transition itself, and hands 1↔N to an HPA it creates for you. Its real job is pulling "the signal that exists while zero pods are running" into an external metric that HPA can use.
- **Karpenter** — adjusts **nodes**, not pods. It sees unschedulable pods and provisions the nodes they need, then cleans up spare nodes through consolidation, drift, expiration, and repair.
- **VPA (VerticalPodAutoscaler)** — adjusts a pod's `requests` and `limits`. Instead of changing the replica count, it recalculates how much a single pod should be given based on historical usage.

### 1.2 Side by side

| | HPA | KEDA | Karpenter | VPA |
|---|---|---|---|---|
| What it adjusts | Workload `replicas` | Workload `replicas` and Jobs | Nodes (`NodeClaim`) | Container `requests` and `limits` |
| Input signal | CPU, memory, custom and external metrics | 60+ scalers (Kafka, Prometheus, queues, …) | Unschedulable pods, node price and capacity | Historical CPU and memory usage, OOM events |
| Direction and range | 1↔N (limited 0↔N since 1.37) | 0↔1 by KEDA, 1↔N by HPA | Add, remove, replace nodes | Raise and lower requests and limits |
| Timing | 15s sync period, stabilization windows | `pollingInterval` default 30s, `cooldownPeriod` default 300s | Provisioning takes tens of seconds to minutes | Continuously recommends; applies per mode |
| Key constraint | Utilization is undefined without requests | Partition count and `maxReplicaCount` ceilings | NodePool `limits`, instance availability, PDBs | Must not share a resource metric with HPA |
| Typical failure | Flapping, slow scale-up, memory-scaling myths | Stuck at partition count, won't wake from zero | Pending pods left alone, PDB blocks consolidation | Restarts from changing recommendations, chasing HPA |

### 1.3 The whole loop

```mermaid
flowchart TD
  T["Traffic and event sources (HTTP, Kafka, queues)"] --> K["KEDA (external metrics, 0 to 1 activation)"]
  T --> MS["Metrics server (CPU and memory usage)"]
  K --> H["HPA (1 to N, behavior rules)"]
  MS --> H
  H --> R["Deployment replicas change"]
  R --> PP["More pods, Pending when capacity runs out"]
  PP --> KP["Karpenter (NodePool and NodeClass)"]
  KP --> N["Node provisioning and consolidation"]
  N --> MS
  V["VPA recommendations (adjust requests)"] --> R
  V -.->|"never the same CPU metric"| H
```

- **Top half (pod count)** — KEDA exposes event signals as external metrics and owns 0↔1; HPA decides 1↔N using its `behavior` rules.
- **Bottom half (nodes)** — pods that HPA adds but existing nodes cannot fit go `Pending`, and Karpenter launches nodes that satisfy the NodePool requirements. When load drops, HPA removes replicas and Karpenter removes empty or underutilized nodes.
- **Right side (requests)** — requests that VPA adjusts change the pod spec, and with them the denominator of the utilization HPA sees. That is why the VPA dotted edge is drawn so it never meets HPA.

### 1.4 Delays and limits at the seams

1. **Scaling up is never instant.** HPA decides every 15 seconds, and a new pod still has to be scheduled, pull its image, start, and pass probes before it serves traffic. If a new node is needed as well, Karpenter adds tens of seconds to minutes. Latency-sensitive services therefore keep some headroom in `minReplicas`, or hold spare capacity with pause pods. Large images that slow startup grow this delay directly; see [Spring Boot Docker Image Optimization in Practice](/en/posts/spring-boot-docker-image-optimization/) for shrinking them.
2. **HPA alone cannot scale on CPU or memory to zero.** At zero pods there is nothing left to report CPU or memory. Even `minReplicas: 0` in v1.37 only works with at least one Object or External metric. That is KEDA's territory.
3. **VPA recommendations are bounded by node size.** However large a request VPA recommends, a pod whose request exceeds the allocatable of the largest instance will stay Pending. Cap recommendations with `maxAllowed` and read them alongside the Karpenter NodePool's instance constraints.
4. **Karpenter consolidation re-creates pods.** It saves cost by evicting pods, so without PDBs and termination grace periods in place, consolidation either stalls or hurts availability.

## 2. HPA v2 in practice — behavior, tolerance, scale-to-zero

### 2.1 The formula and default behavior

The HPA controller computes the desired replica count from the ratio of the current metric value to the target.

`desiredReplicas = ceil(currentReplicas × currentMetricValue / desiredMetricValue)`

If the target is `100m` and pods currently average `200m`, the ratio is 2.0 and the replica count doubles; at `50m` it halves. However, if the ratio is close enough to 1.0 (within a tolerance of 10% by default, so 0.9–1.1), it does nothing. The kube-controller-manager flag `--horizontal-pod-autoscaler-tolerance` changes this cluster-wide default.

A few details are easy to miss.

- **Sync period** — every `--horizontal-pod-autoscaler-sync-period`, 15 seconds by default, the controller reads metrics and decides.
- **Stabilization on the way down** — with no other configuration, the controller takes the **highest** recommendation within the last 5 minutes (`--horizontal-pod-autoscaler-downscale-stabilization`). A brief dip does not shrink the workload immediately. (Setting `behavior.scaleDown.stabilizationWindowSeconds` takes precedence.)
- **Starting pods and missing metrics** — for CPU metrics, pods that are not yet Ready are conservatively counted as consuming 0% when deciding to scale up. The related flags are `--horizontal-pod-autoscaler-initial-readiness-delay` (30 seconds) and `--horizontal-pod-autoscaler-cpu-initialization-period` (5 minutes). Apps that burn CPU while starting, such as JVMs, need a `startupProbe` covering that window, or HPA will over-scale the moment they start.
- **Multiple metrics** — the largest desired replica count across all metrics wins. If one metric cannot be fetched and the others suggest scaling down, the downscale is skipped while a suggested upscale is still honored.
- **No request, no utilization.** If a pod (or, without pod-level requests, the sum of its regular and sidecar containers) sets no request for the resource, that metric is ignored, and an HPA that only has CPU will do nothing. When `kubectl describe hpa` shows `unknown` or `FailedGetResourceMetric`, look at requests first.

### 2.2 behavior defaults — 15 seconds or 60?

When `behavior` is omitted from `autoscaling/v2`, the controller uses these defaults.

| Direction | `stabilizationWindowSeconds` | Default `policies` | Default `selectPolicy` |
|---|---|---|---|
| `scaleUp` | 0 (no stabilization) | At most 4 pods per 15s **or** 100% per 15s, whichever is larger | `Max` |
| `scaleDown` | 300 | 100% per 15s (can go down to minReplicas) | `Max` |

There is a documentation discrepancy here. The `HorizontalPodAutoscalerBehavior` description in the Kubernetes API reference says the scaleUp default is "4 pods per 60 seconds / double the pods per 60 seconds", while `HPAScalingRules` on the same page says "in a 15s window", and the concepts page and controller defaults both use `periodSeconds: 15`. When you calculate real behavior, use **15 seconds**.

A common production shape looks like this.

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: order-api
  namespace: prod
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: order-api
  minReplicas: 3
  maxReplicas: 40
  metrics:
  - type: Resource
    resource:
      name: cpu
      target:
        type: Utilization
        averageUtilization: 60
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 0
      tolerance: 0.05          # 5%, GA in v1.37
      selectPolicy: Max
      policies:
      - type: Percent
        value: 100
        periodSeconds: 15
      - type: Pods
        value: 4
        periodSeconds: 15
    scaleDown:
      stabilizationWindowSeconds: 300
      tolerance: 0.1           # 10%
      selectPolicy: Max
      policies:
      - type: Percent
        value: 100
        periodSeconds: 15
```

- `selectPolicy: Max` picks the policy that allows the **largest** change. `Min` picks the more conservative one, and `Disabled` stops scaling in that direction.
- You do not need two policies. To cap scale-up at four pods per 15 seconds, keep just the `Pods` policy. If that is too slow during traffic spikes, add `Percent` and use `Max`.
- `stabilizationWindowSeconds` can be up to 3600 seconds and `periodSeconds` up to 1800 seconds.

### 2.3 Kubernetes v1.37 — per-metric tolerance goes GA

Kubernetes v1.37 (2026-08-26) promoted `HPAConfigurableTolerance` from KEP-4951 to GA. It arrived as alpha in v1.33 and moved to beta, enabled by default, in v1.35; it is now locked on and cannot be disabled or opted out of (setting the gate explicitly is ignored without error).

- `spec.behavior.scaleUp.tolerance` and `scaleDown.tolerance` take a per-direction tolerance. The type is `Quantity`, `0.05` means 5% and `0.1` means 10%, and it must be zero or greater.
- When unset, the cluster-wide default of 10% applies (`--horizontal-pod-autoscaler-tolerance`).
- For example, with a memory target of 100Mi and a scaleUp tolerance of 5% (0.05), HPA scales up only above 105Mi.

The use is plain. Latency-sensitive services tighten `scaleUp.tolerance` to 0.02–0.05 so they react quickly to rising load, and loosen `scaleDown.tolerance` to 0.1–0.2 so ripples do not move them. Workloads with noisy metrics widen both to reduce flapping. Remember that tolerance means "how far from target before acting": setting it to zero lets tiny fluctuations trigger a scaling decision every cycle.

### 2.4 minReplicas: 0 — scaling to zero with HPA alone

In v1.37, `HPAScaleToZero` moved to beta and is enabled by default (alpha since v1.16). An HPA can now set `minReplicas: 0`, with conditions.

- **At least one Object or External metric is required.** The API server rejects `minReplicas: 0` on an HPA that only has resource metrics (CPU or memory), because at zero pods there is nothing to measure.
- **The `ScaledToZero` condition** tells an HPA-driven scale-down apart from an operator pausing a workload at zero. When HPA scales a workload from one or more replicas to zero, it records `ScaledToZero=True` and keeps evaluating object or external metrics. Scaling back up flips it to `ScaledToZero=False` (`NotScaledToZero`). A workload at zero without `ScaledToZero=True` is treated as manually paused and will not be woken.
- **HTTP services need a buffer.** A Kubernetes Service does not hold requests while no pod is Ready, so this fits consumers, batch jobs, and GPU work where "work queues up and is handled later". For an HTTP API, put a queue or buffer in front or keep `minReplicas` at 1 or more.
- **Cold-start cost** — the pod only starts after the metric arrives, so the time to wake to one replica is added latency. The default 5-minute scaleDown stabilization still applies.

An example external-metric HPA follows, assuming an adapter such as Prometheus Adapter exposes `queue_consumer_lag` through the External Metrics API (`external.metrics.k8s.io`).

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: queue-worker
  namespace: prod
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: queue-worker
  minReplicas: 0
  maxReplicas: 10
  metrics:
  - type: External
    external:
      metric:
        name: queue_consumer_lag
        selector:
          matchLabels:
            name: worker_tasks
      target:
        type: Value
        value: "30"
```

Check first that the metric is actually visible through the adapter.

```bash
kubectl get --raw \
  '/apis/external.metrics.k8s.io/v1beta1/namespaces/prod/queue_consumer_lag?labelSelector=name%3Dworker_tasks'
```

If nothing comes back, the HPA will not wake from zero either. When the adapter stops answering, the HPA reports `ScalingActive=False` (`FailedGetExternalMetric` and similar); fix the metric pipeline first or scale the workload up by hand.

### 2.5 Preventing flapping

Flapping means scaling up and down in a loop, ruining both cost and availability. There are four levers and they do different jobs.

1. **`stabilizationWindowSeconds`** — chooses which recommendation in a recent window to trust. The scale-down side takes the maximum in the window, so a short lull does not shrink the workload immediately.
2. **`tolerance`** — does nothing at all while deviation from target stays inside the band. Since 1.37 it can differ by direction.
3. **`policies`** — caps how much can change in one period. Check the cap if you need fast reactions to spikes, tighten it if stability matters more.
4. **Clean measurements** — set `startupProbe` and `readinessProbe` properly, and cover runtime warm-up (JVMs, for example) with `cpu-initialization-period` or probes. With sidecars, `type: ContainerResource` lets HPA watch only the main container.

Putting a long stabilization window on scaleUp, on the other hand, delays the reaction to a spike. Keep the default 0 and manage the time until new pods are Ready through `minReadySeconds`, probes, and the stability of your scale-up policies.

## 3. KEDA v2.21 event-driven scaling

### 3.1 What KEDA layers on top of HPA

KEDA runs as an operator and a metrics server (metrics adapter). Creating a `ScaledObject` makes KEDA create an HPA object for the target (`keda-hpa-<name>`) and expose the scaler's metric through the external metrics API. The split is:

- **0↔1 (activation)** — KEDA handles it from the scaler's `IsActive` result. It scales from 0 to 1 only when `activationThreshold` is exceeded (default 0, so a value of 1 or more activates). The activation value must be greater than zero, and the activation threshold takes priority over the scaling threshold.
- **1↔N (scaling)** — the HPA KEDA creates handles it. `threshold` is the target, and `advanced.horizontalPodAutoscalerConfig.behavior` accepts the same `behavior` fields as chapter 2.
- **When `minReplicaCount` is 1 or more**, the scaler is always considered active and `activationThreshold` is ignored; HPA does everything.

Defaults are `pollingInterval` 30 seconds, `cooldownPeriod` 300 seconds, `minReplicaCount` 0, and `maxReplicaCount` 100. `cooldownPeriod` is the wait after the last active reading before scaling **to zero**; 1↔N is HPA's job. During that time, annotations such as `autoscaling.keda.sh/paused`, `paused-replicas`, `paused-scale-in`, `paused-scale-out`, and `force-activation` can pause scaling or block a direction, which keeps maintenance or a deploy from accidentally taking a deployment to zero. When you need to combine several scaler values with a formula, use `advanced.scalingModifiers.formula`.

### 3.2 ScaledObject vs ScaledJob

| | `ScaledObject` | `ScaledJob` |
|---|---|---|
| Target | Deployment, StatefulSet, or a custom resource with a `/scale` subresource | Creates a Kubernetes `Job` per unit of work |
| Pod lifetime | Long-lived consumers | One Job handles one event (or work item) to completion and exits |
| How it scales | KEDA 0↔1 plus HPA 1↔N | Creates one Job per queued item up to `maxReplicaCount` |
| Best for | Continuous HTTP services and consumer groups | Long-running work, batch, export, one-shot runs |
| Main fields | `minReplicaCount`, `maxReplicaCount`, `cooldownPeriod`, `advanced` | `jobTargetRef`, `maxReplicaCount`, `scalingStrategy`, `successfulJobsHistoryLimit`, `failedJobsHistoryLimit` |

A `ScaledJob` example. Completed and failed Job history each default to 100 objects, so lower them to keep Job objects from piling up in the cluster.

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledJob
metadata:
  name: report-export
  namespace: prod
spec:
  jobTargetRef:
    backoffLimit: 3
    template:
      spec:
        restartPolicy: Never
        containers:
        - name: export
          image: registry.example.com/report-export:1.4.2
  pollingInterval: 30
  maxReplicaCount: 20
  successfulJobsHistoryLimit: 3
  failedJobsHistoryLimit: 5
  scalingStrategy:
    strategy: accurate
  triggers:
  - type: prometheus
    metadata:
      serverAddress: http://prometheus.monitoring.svc:9090
      query: sum(report_export_queue_depth)
      threshold: "1"
```

`scalingStrategy.strategy` is one of `default`, `accurate`, `eager`, or `custom`. `accurate` is a reasonable default when you want running Jobs counted so KEDA does not overlaunch.

### 3.3 The Kafka trigger — scale on lag, remember the partition ceiling

Kafka is KEDA's most used trigger. The key parameters are:

- `bootstrapServers`, `consumerGroup`, `topic` — omit `topic` to look at total lag across all topics the consumer group subscribes to.
- `lagThreshold` — total lag across partitions above which scaling starts (default 10).
- `activationLagThreshold` — the 0↔1 activation value (default 0). Keeping it below `lagThreshold` wakes one replica first and scales out from there.
- `offsetResetPolicy` — where a new consumer starts; `latest` by default.
- `allowIdleConsumers` — default `false`. **While false, replica count never exceeds the number of partitions on the topic.** Extra consumers beyond the partition count would be idle anyway. Without `topic`, the sum of partitions across the consumer group's topics is the ceiling.
- `limitToPartitionsWithLag` — when `true`, replicas cannot exceed the number of partitions with non-zero lag (requires `topic`, cannot be combined with `allowIdleConsumers`).
- `ensureEvenDistributionOfPartitions` — keeps replicas even across partitions.
- `fullMetadata` — default `true`. On large clusters, set `false` (requires `topic`) to cut memory use.
- `partitionLimitation`, `sasl`, `tls`, `version`, and others.

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: order-consumer
  namespace: prod
spec:
  scaleTargetRef:
    name: order-consumer
  minReplicaCount: 0
  maxReplicaCount: 24
  pollingInterval: 15
  cooldownPeriod: 300
  triggers:
  - type: kafka
    metadata:
      bootstrapServers: kafka.prod.svc:9093
      consumerGroup: order-consumer
      topic: order.events
      lagThreshold: "1000"
      activationLagThreshold: "1"
      offsetResetPolicy: latest
      sasl: scram_sha512
      tls: enable
    authenticationRef:
      name: kafka-auth
---
apiVersion: keda.sh/v1alpha1
kind: TriggerAuthentication
metadata:
  name: kafka-auth
  namespace: prod
spec:
  secretTargetRef:
  - parameter: username
    name: kafka-credentials
    key: username
  - parameter: password
    name: kafka-credentials
    key: password
  - parameter: ca
    name: kafka-credentials
    key: ca
```

One trap: if the consumer group has never committed an offset and `minReplicaCount` is 0, lag can read as 0, scale the consumer group to zero, and then fail to discover the topic and wake up. Fix it by setting `minReplicaCount` to at least 1 or by adding a second trigger that names `topic`. Also, setting `maxReplicaCount` above the partition count still stops at the partition count unless `allowIdleConsumers: true`. Chapter 6 returns to this.

### 3.4 The Prometheus trigger — the query must return a single vector

The Prometheus trigger scales on the result of an arbitrary PromQL query. `query` must return **a vector with a single element or a scalar**, `threshold` is the target, and `activationThreshold` is the activation value. `ignoreNullValues` defaults to `true` (an empty result is ignored); set it to `false` if you want a lost Prometheus target to surface as an error. Authentication goes through `authModes` (`bearer`, `basic`, `tls`, `custom`, …) and a `TriggerAuthentication`.

```yaml
apiVersion: keda.sh/v1alpha1
kind: TriggerAuthentication
metadata:
  name: prom-auth
  namespace: prod
spec:
  secretTargetRef:
  - parameter: bearerToken
    name: prom-token
    key: token
---
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: invoice-renderer
  namespace: prod
spec:
  scaleTargetRef:
    name: invoice-renderer
  minReplicaCount: 1
  maxReplicaCount: 30
  pollingInterval: 30
  cooldownPeriod: 180
  triggers:
  - type: prometheus
    metadata:
      serverAddress: http://prometheus.monitoring.svc:9090
      query: sum(pending_invoice_jobs{namespace="prod"})
      threshold: "50"
      activationThreshold: "1"
      ignoreNullValues: "false"
      authModes: bearer
    authenticationRef:
      name: prom-auth
```

A bug reported on 2026-12-14 (#8482) is worth noting too. Up to 2.21.1, the Prometheus scaler pulled the sample value with an unchecked `val.(string)` assertion. A compatible server returning the value as a JSON number caused a panic, and the scale loop had no recovery, so **the whole keda-operator process exited**. The fix (#8485, cherry-picked to the 2.21 branch as #8494) shipped in v2.21.2 (2026-12-16), so anyone using the Prometheus trigger should move to 2.21.2 or newer. To cover the case where a scaler is in error, set `fallback` (`failureThreshold`, `replicas`) so a minimum capacity holds while the metric source is down (not supported for CPU or memory triggers; `ScaledObject` only).

### 3.5 TriggerAuthentication vs ClusterTriggerAuthentication

- A `TriggerAuthentication` must live in the **same namespace** as the `ScaledObject`. It separates credentials (secrets, Pod Identity, Vault and so on) from the scaling resource, and lets another team manage them if needed.
- A `ClusterTriggerAuthentication` is cluster-scoped and shared by `ScaledObject`s in several namespaces. Reference it in `authenticationRef` with `kind: ClusterTriggerAuthentication`.

In 2.21.2 this distinction changes behavior. On clusters that enable the multi-tenant hardening option `KEDA_RESTRICT_SECRET_ACCESS=true` (Helm `permissions.operator.restrict.secret`), Secrets are now read only for a **`ClusterTriggerAuthentication` or a `TriggerAuthentication` in the KEDA namespace**. A `TriggerAuthentication` in another namespace that references a Secret stops working and has to move to a `ClusterTriggerAuthentication`. Clusters that do not enable the option are unaffected.

### 3.6 Security fixes in 2.21.0–2.21.2 — why you should upgrade

KEDA's operator reads and processes CRDs that tenants create (`ScaledObject`, `TriggerAuthentication`). Most advisories therefore take the shape "can a user who can create a ScaledObject use the operator's privileges?" The recent patches fix four issues.

| Version | Advisory | What it was | What changes on upgrade |
|---|---|---|---|
| 2.21.0 | CVE-2026-77524 (GHSA-637c-6jxx-4rwm, Critical) | A namespace admin could use a `TriggerAuthentication` to make the operator send its own ServiceAccount token (cluster-wide Secret read) to an attacker URL | `operator.serviceAccountTokens.mode: enforce-audience` is the default. Vault Kubernetes auth and every `boundServiceAccountToken` authentication (Metrics API, Prometheus, Loki, Datadog Cluster Agent, …) needs an audience mapping |
| 2.21.2 | GHSA-g2j2-cwr8-7p65 (High) | The MySQL scaler's `connectionString` with `allowAllFiles=true` let the operator pod read arbitrary files (affects 1.2.0–2.21.1) | Connection strings containing `allowAllFiles=true` are rejected (`connectionString must not set 'allowAllFiles'`). There is no opt-out |
| 2.21.2 | GHSA-cq2x-jhr2-mfr4 (High) | With `KEDA_RESTRICT_SECRET_ACCESS=true`, a `TriggerAuthentication` in another namespace could read Secrets from the KEDA namespace (2.13.0–2.21.1) | The behavior change in section 3.5 |
| 2.21.2 | GHSA-3873-j865-m24m (Moderate) | The gRPC mTLS between operator and metrics server trusted certificates issued by any CA in the system trust store (2.10.0–2.21.1) | `ca.crt` must contain the CA that issued `tls.crt`. `KEDA_SERVICE_TRUST_SYSTEM_CA_POOL=true` on both components restores the old behavior and is not recommended |

Other changes in 2.21.0: the Temporal scaler's deprecated `buildId`, `selectAllActive`, and `selectUnversioned` settings were removed, so a `ScaledObject` or `ScaledJob` that still contains them fails metadata parsing (migrate versioned workers to `workerDeploymentName` and `workerDeploymentBuildId`, and drop them for unversioned workers). The Azure Pipelines scaler now includes assigned, unfinished jobs by default (`scaleOnInFlight: true`). The Liiklus scaler is deprecated because upstream is unmaintained.

Migrating CVE-2026-77524 is a Helm values exercise. In `enforce-audience` mode, add entries with `name`, `namespace`, and `audience` to `permissions.operator.restrict.serviceAccountTokenCreationRoles` so token minting is allowed only for exact ServiceAccounts, and choose audiences your Kubernetes API server does not accept (for example `vault`, `metrics-api`). The receiver must also be configured to accept that audience. A `TriggerAuthentication` or `ClusterTriggerAuthentication` cannot pick the audience itself. And for multi-tenant clusters, the common precondition across all these advisories: restrict RBAC to create `ScaledObject`, `ScaledJob`, and `TriggerAuthentication` to users you would trust with the operator's permissions.

## 4. Karpenter v1.15 node provisioning and disruption

### 4.1 NodePool and NodeClass

Karpenter is configured with the `karpenter.sh/v1` `NodePool` and a provider NodeClass (for AWS, `karpenter.k8s.aws/v1` `EC2NodeClass`). The `v1beta1` API was removed in Karpenter 1.1.0, so migration is required before upgrading. The NodePool defines the node template (requirements, taints, lifetime) and policy (limits, disruption); the NodeClass defines the infrastructure details such as subnets, security groups, AMIs, and the IAM role.

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: general
spec:
  template:
    spec:
      nodeClassRef:
        group: karpenter.k8s.aws
        kind: EC2NodeClass
        name: general
      requirements:
      - key: karpenter.k8s.aws/instance-category
        operator: In
        values: ["c", "m", "r"]
      - key: karpenter.k8s.aws/instance-generation
        operator: Gte
        values: ["6"]
      - key: kubernetes.io/arch
        operator: In
        values: ["arm64", "amd64"]
      - key: karpenter.sh/capacity-type
        operator: In
        values: ["spot", "on-demand"]
      - key: topology.kubernetes.io/zone
        operator: In
        values: ["ap-northeast-2a", "ap-northeast-2b", "ap-northeast-2c"]
      expireAfter: 720h
      terminationGracePeriod: 2h
  limits:
    cpu: "200"
    memory: 800Gi
  disruption:
    consolidationPolicy: Balanced
    consolidateAfter: 1m
    budgets:
    - nodes: "10%"
    - nodes: "0"
      schedule: "0 0 * * mon-fri"
      duration: 9h
      reasons: ["Underutilized"]
---
apiVersion: karpenter.k8s.aws/v1
kind: EC2NodeClass
metadata:
  name: general
spec:
  role: KarpenterNodeRole-prod
  amiSelectorTerms:
  - alias: al2023@latest
  subnetSelectorTerms:
  - tags:
      karpenter.sh/discovery: prod
  securityGroupSelectorTerms:
  - tags:
      karpenter.sh/discovery: prod
  kubelet:
    kubeReserved:
      cpu: 200m
      memory: 100Mi
    systemReserved:
      cpu: 100m
      memory: 100Mi
```

- `requirements` constrains instance category, generation, architecture, capacity type, and availability zones. The alpha `minValues` field forces the scheduler to consider at least that many instance families.
- `limits` caps the NodePool's total cpu, memory, and nodes. Once hit, Karpenter launches no more nodes.
- `expireAfter` defaults to `720h` (30 days) and can be set to `Never`. `terminationGracePeriod` is the maximum time allowed for draining; changing it on an existing NodePool drifts its NodeClaims.
- `weight` (higher wins), `replicas` (a static NodePool with a fixed node count), and `startupTaints` (taints applied only during initialization) also exist.
- On EC2NodeClass, `subnetSelectorTerms` and `securityGroupSelectorTerms` are required, and either `role` or `instanceProfile` provides the node's IAM identity. An alias term such as `alias: al2023@latest` cannot be mixed with other terms. Until a NodeClass is `Ready`, not a single node launches; check its conditions (`ValidationSucceeded`, etc.).

### 4.2 The three consolidation policies

The same `consolidationPolicy` field trades cost savings against pod disruption differently depending on what it is set to.

| Policy | Nodes considered | When to pick it |
|---|---|---|
| `WhenEmpty` | Only "empty" nodes, where every remaining pod has zero disruption cost (DaemonSets, user overrides, pods marked cheap) | Most conservative: only removes nodes without evicting real pods |
| `Balanced` | Nodes where cost savings outweigh the disruption to running pods | You want most of the savings of `WhenEmptyOrUnderutilized` without the churn from marginal consolidations |
| `WhenEmptyOrUnderutilized` (default) | Any node that can be removed or replaced to reduce cost | You want the lowest cost and accept the pod disruption it takes |

`Balanced` scores each consolidation move.

`score = (savings / nodepool_total_cost) / (disruption_cost / nodepool_total_disruption_cost)`

A move is approved when `score >= 1/k`, and with the default `k = 2` the threshold is 0.5. Every pod starts with a disruption cost of 1.0; pods with higher `pod.spec.priority` or a disruption-cost annotation carry more weight, pushing their node away from consolidation. Karpenter v1.15 reads the `karpenter.sh/disruption-cost` annotation for this, and `controller.kubernetes.io/pod-deletion-cost` is deprecated for steering consolidation (it is only used as a fallback while the alpha `PodDeletionCostManagement` gate is disabled). Approved moves emit a `ConsolidationApproved` event on the Node and NodeClaim (single-node) or the NodePool (multi-node), and the score is visible in the `karpenter_consolidation_score` and `karpenter_consolidation_moves_total` metrics and debug logs.

One thing is commonly misstated: `Balanced` did **not** first appear in v1.15. It was introduced in **v1.14.0** (2026-07-11, #2962) and is still provided in v1.15. v1.15.3 (2026-12-15) is the patch that reverted consolidation candidate sorting to disruption cost (#3459 backport).

`consolidateAfter` is the wait after a pod is added or removed on a node before that node becomes a consolidation candidate. It defaults to `0s`, and `Never` disables consolidation (since 1.14 it also applies to destination nodes). Too short a value makes Karpenter chase workloads that are still settling; with `Balanced`, 1–5 minutes is a steadier choice.

v1.15 also brings noteworthy changes. Node Auto Repair moves from forceful deletion to a **voluntary disruption method** limited by the `Unhealthy` disruption budget, and stops repairing a NodePool when more than 20% of its nodes are unhealthy (alpha since v1.1.0, `NodeRepair` gate). Reboot as a repair action (`RebootForRepair` AWS gate, alpha) and terminate-first drift and repair for capacity-constrained NodePools (`TerminateFirstDrift`, `TerminateFirstRepair` gates) were added as alpha.

### 4.3 Disruption budgets

If `disruption.budgets` is omitted, Karpenter uses one budget of `nodes: 10%`. Budgets apply only to voluntary disruption such as Drift, Consolidation, and Node Auto Repair; **they do not stop forceful Expiration or Interruption.**

- `reasons` accepts `Drifted`, `Underutilized`, `Empty`, and `Unhealthy`. Leaving it empty applies the budget to all reasons. When several budgets match a reason, the **smallest** value wins.
- The node count starts from "initialized nodes owned by the NodePool", minus nodes currently being deleted or rebooted and NotReady nodes. Uninitialized nodes and instances already terminating are not counted at all.
- For percentage budgets, `allowed_disruptions = roundup(total × percentage) - total_deleting - total_notready`. The `Unhealthy` reason alone omits `- total_notready`, because those NotReady nodes are the ones repair is replacing.
- Example: 10 nodes, 2 of them NotReady, with a `10%` budget, allow `roundup(10 × 0.1) - 0 = 1` repair and no other disruptions. Because of rounding up, any non-zero percentage allows at least one disruption in a NodePool that has nodes.
- `schedule` is a UTC cron (no timezones, macros such as `@daily` supported) and `duration` may combine minutes and hours like `10h5m`. The two must be set together.

### 4.4 Graceful shutdown and PDBs

Karpenter puts a finalizer on every node and NodeClaim. When deletion is requested, the Termination Controller works through:

1. Add the `karpenter.sh/disrupted:NoSchedule` taint so no new pods schedule there.
2. Evict pods through the Kubernetes Eviction API, **respecting PDBs**, skipping static pods, pods that tolerate the taint, and succeeded or failed pods. Wait for the node to drain fully.
3. Verify `VolumeAttachment` objects for drainable pods are deleted.
4. Terminate the NodeClaim with the cloud provider.
5. Remove the node finalizer so the API server deletes the node object.

Setting `terminationGracePeriod` (on the NodePool's `spec.template.spec`) forces deletion of leftover pods and termination of the instance once that time has passed. With a value set, Drift can proceed even when pods have blocking PDBs or `karpenter.sh/do-not-disrupt`, and Karpenter deletes pods ahead of the deadline so their own `terminationGracePeriodSeconds` is respected. Conversely, if a pod's `terminationGracePeriodSeconds` exceeds the node's, the pod may be deleted sooner than it expects. When setting termination budgets, move the arithmetic from [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/) up to the node layer.

Tight PDBs block consolidation. `minAvailable: 100%`, `maxUnavailable: 0`, or a PDB on a single-replica Deployment leaves no pod to evict. Karpenter emits an `Unconsolidatable` event on such nodes (`pdb default/inflate-pdb prevents pod evictions`, `can't replace with a lower-priced node`, and similar). When you see those, suspect the PDB. If consolidation happens often enough to cause application errors, consider `karpenter.sh/do-not-disrupt` or tuning `consolidateAfter`. Preferred anti-affinity and topology spreads can also limit consolidation.

### 4.5 Disruption methods at a glance

| Method | Trigger | Budget reason | Character |
|---|---|---|---|
| Consolidation | Consolidation policy | `Underutilized`, `Empty` | Voluntary (budgets, PDBs respected) |
| Drift | NodePool or NodeClass change | `Drifted` | Voluntary. Behavioral fields such as `weight`, `limits`, and `disruption.*` do not drift nodes |
| Node Auto Repair | Node status conditions (for example Ready=False for 30 minutes) | `Unhealthy` | Voluntary (v1.15, 20% breaker) |
| Expiration | `expireAfter` (default 720h) | None | Forceful; drains start immediately |
| Interruption | Spot interruption notices, maintenance events | None | Near-forceful; drains early and prepares a replacement |

### 4.6 The disruption decision flow

```mermaid
flowchart TD
  A["Disruption signal (Drift, Consolidation, Repair)"] --> B["Select candidate nodes (check for unevictable pods)"]
  B --> C{"Disruption budget headroom available?"}
  C -->|"No"| W["DisruptionBlocked, wait"]
  C -->|"Yes"| D["Scheduling simulation, pre-spin replacement"]
  D --> E["karpenter.sh/disrupted<br/>NoSchedule taint"]
  E --> F["Evict pods via the Eviction API (PDBs respected)"]
  F --> G["Clean up volume attachments, terminate NodeClaim"]
  G --> H["Delete node, remove finalizer"]
```

## 5. VPA v1.8 and in-place resize

### 5.1 Components and recommendations

VPA is installed as a CRD (`autoscaling.k8s.io/v1`) and consists of three parts.

- **recommender** — analyzes historical usage and OOM events and writes target, lower bound, and upper bound recommendations into `.status.recommendation`.
- **updater** — when a running pod's requests differ significantly from the recommendation, evicts the pod or resizes it in place according to `updateMode`.
- **admission controller** — a mutating webhook that fills new pods' requests with the target recommendation.

It needs Metrics Server (`metrics.k8s.io`) and respects PDBs. VPA 1.8.x supports Kubernetes 1.36 through 1.38. v1.8.1 (2026-10-21) fixed the InPlace updater treating a days-old `lastState` OOM as a fresh quick OOM (#10385) and computing DaemonSet replica count from `DesiredNumberScheduled` instead of `NumberReady` (#10373). v1.8.0 (2026-09-23) added a 5MB limit on admission request payloads returning 413 (#9690), validation for `controlledResources` (#9951), and a checkpoint loading fix (#10045).

### 5.2 Five updateMode values (plus the deprecated Auto)

| Mode | When recommendations are applied | Pod disruption | Notes |
|---|---|---|---|
| `Off` | Never | None | Recommendations are recorded in `.status` only. Manual apply and dry runs |
| `Initial` | At pod creation only | None | Running pods are not changed |
| `Recreate` (default) | Evict and recreate the pod | Yes | Respects PDBs. The oldest method |
| `InPlaceOrRecreate` | In-place first, evict if not possible | In-place preferred | GA in VPA 1.6.0. Needs `InPlacePodVerticalScaling` on K8s 1.33+ |
| `InPlace` | In-place only | None (never evicts) | Alpha in VPA 1.7.0. Needs the VPA `InPlace` feature gate |
| `Auto` (deprecated) | — | Yes | Deprecated since VPA 1.4.0; currently an alias for `Recreate` |

A warning is in order. Per the API docs and `types.go`, omitting `updateMode` defaults to **`Recreate`** ("The default is 'Recreate'"). If you only want recommendations, you must write `updateMode: Off` explicitly. Creating a bare `VerticalPodAutoscaler` object lets the updater evict pods.

### 5.3 In-place updates and fallback to recreation

`InPlaceOrRecreate` first attempts to change container resources in place and falls back to eviction when it cannot. It attempts an update when:

- a container's requests fall outside the recommended bounds,
- a quick OOM occurs, or
- for pods running longer than 12 hours, when the recommendation differs by more than 10%.

The documented fallback conditions are: in-place update is infeasible (node resources and so on), the update is deferred for more than 5 minutes, an update in progress takes more than an hour, the update would change the pod's QoS class, or memory limit downscaling is required for a container with `resizePolicy: PreferNoRestart`. Other constraints:

- **All containers in a pod are updated together** (no partial updates).
- An in-place update fails if it would change the pod's QoS class.
- By default VPA still applies disruption-budget checks to in-place updates. The `--in-place-skip-disruption-budget` flag (default `false`) skips them only when every container has `NotRequired` resize policy for both CPU and memory, or no resize policy at all.
- `InPlace` mode (alpha) never evicts. It records infeasible attempts and retries only when the recommendation drops below a previously infeasible value; that record is kept in memory, so an updater restart retries once.
- Metrics include `vpa_updater_in_place_updated_pods_total` and `vpa_updater_failed_in_place_update_attempts_total`.

The underlying Kubernetes In-Place Pod Resize went GA in 1.35 (pod-level resources and pod-level in-place are beta in 1.36), and VPA 1.8 presumes the feature gate on Kubernetes 1.33+. While an in-place resize is pending, a pod may show `PodResizePending` (Infeasible or Deferred); check pod conditions and events alongside VPA status.

### 5.4 A VPA example

```yaml
apiVersion: autoscaling.k8s.io/v1
kind: VerticalPodAutoscaler
metadata:
  name: order-api-vpa
  namespace: prod
spec:
  targetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: order-api
  updatePolicy:
    updateMode: InPlaceOrRecreate
  resourcePolicy:
    containerPolicies:
    - containerName: "*"
      controlledResources: ["memory"]
      controlledValues: RequestsAndLimits
      minAllowed:
        memory: 256Mi
      maxAllowed:
        memory: 2Gi
```

- Omitting `controlledResources` manages both CPU and memory. Limit it as with `["memory"]`; since v1.8.0 invalid values trigger a warning.
- `controlledValues` is `RequestsAndLimits` (default, preserving the original request:limit ratio) or `RequestsOnly` (requests only).
- `minAllowed` and `maxAllowed` bound recommendations. If VPA recommends more than the largest node can allocate, pods go Pending, so pick a realistic cap and read it with the Karpenter NodePool's instance limits. Cluster-wide caps also exist as recommender flags `--container-recommendation-max-allowed-cpu` and `--container-recommendation-max-allowed-memory`.
- To exclude a single container, add a `containerPolicies` entry for it with `mode: "Off"`.

### 5.5 HPA and VPA collision — never on the same resource metric

The official VPA known limitation is explicit: **VPA should not be used with HPA on the same resource metric (CPU or memory).** It can be used together with HPA on separate resource metrics (VPA on memory, HPA on CPU) or when HPA scales on custom or external metrics.

The reason is in the formula. HPA utilization is `usage / request`. When VPA raises the CPU request, utilization falls for the same usage, HPA decides to scale down, usage per pod rises again, and HPA scales back up. VPA moves the denominator while HPA moves the numerator, and the two chase each other over the same CPU.

```mermaid
sequenceDiagram
  participant M as Metrics server
  participant H as HPA
  participant V as VPA
  participant P as Pods
  P->>M: Report CPU usage
  M->>H: Average utilization 65% (target 60%)
  H->>P: Increase replicas
  V->>P: Raise CPU request (in-place or recreate)
  P->>M: Same usage, larger request
  M->>H: Utilization drops to 40%
  H->>P: Decrease replicas
  Note over H,V: Request is the denominator and usage the numerator, so both push the same CPU against each other
```

There are three workable combinations.

| Pattern | VPA | HPA | When to use |
|---|---|---|---|
| A. Recommend only | `updateMode: Off` | CPU utilization | First adoption, quarterly right-sizing. Read recommendations and pin requests by hand |
| B. Split resources | `controlledResources: ["memory"]`, prefer `InPlaceOrRecreate` | CPU utilization | API services with variable memory use |
| C. Split axes | CPU and memory | KEDA, custom, or external metrics (queue depth, RPS) | Event-driven consumers and queues |

- **Pattern B** has VPA touch only memory, so it does not move HPA's CPU utilization denominator (the CPU request). With `Recreate`, though, every memory recommendation change restarts pods; `InPlaceOrRecreate` avoids the restart.
- **Pattern C** targets signals unrelated to CPU and memory ratios, so VPA can manage both CPU and memory without collision.
- Setting HPA to an average value (`averageValue`) instead of `averageUtilization` makes it less sensitive to request changes, but the issue tracker notes that if the request drops below the target value, throttling can delay the scale-up signal. What the official docs recommend is splitting the metrics.
- In patterns B and C, periodically check that VPA and HPA point at the same Deployment and that `kubectl describe vpa` and `hpa` events show no `FailedGetResourceMetric`.

## 6. Production troubleshooting and checklist

### 6.1 Pods are Pending and nodes are not growing

When HPA adds replicas but pods sit in `Pending` and no node appears, look at Karpenter.

1. **Do NodePool and pod requirements overlap?** If a pod's `nodeSelector`, affinity, or tolerations do not match the NodePool's `requirements` and taints, Karpenter will not launch a node from that pool. Check `kubectl get nodepool` status and the pod's events with `kubectl describe pod`.
2. **Has a limit been hit?** Check the NodePool status `nodes` and `resources` against `limits` (cpu, memory, nodes).
3. **Is the NodeClass Ready?** If a subnet, security group, or AMI selector is empty or fails validation, no node launches at all. Check `SubnetsReady`, `SecurityGroupsReady`, `AMIsReady`, and `ValidationSucceeded` in `kubectl get ec2nodeclass <name> -o jsonpath='{.status.conditions}'`.
4. **Instance availability** — spot shortages or instance type restrictions leave `InsufficientCapacity` style messages in Karpenter logs and NodeClaim events. Use `kubectl get nodeclaims` to see which NodeClaim failed.
5. **Is the request itself too large?** If one pod's CPU or memory request exceeds the allocatable of the largest instance the NodePool allows, it stays Pending forever. Lower the requests or the VPA `maxAllowed`.

### 6.2 Kafka consumers stop at the partition count

The KEDA Kafka trigger by default limits replicas to the number of partitions on the topic (or the sum across the consumer group's topics when `topic` is omitted), because consumers beyond the partition count would sit idle. If lag builds but pods never exceed the partition count, check the following.

- Setting `allowIdleConsumers: true` allows going past the partition count, at the cost of idle consumers; use it only when you need more pods for another reason (for example, per-pod throughput limits).
- `limitToPartitionsWithLag: true` caps replicas at the number of partitions with non-zero lag and avoids unnecessary scale-out.
- If throughput truly falls short, add partitions. But ordering for messages sharing a key splits at the moment partitions are added, so decide together with the partition and key design in [Kafka Consumer Retry and DLQ in Practice](/en/posts/kafka-consumer-retry-dlq-design/).
- `ensureEvenDistributionOfPartitions: true` spreads partitions evenly across consumers, and `fullMetadata: false` reduces metadata cost on large clusters.

### 6.3 The memory-scaling misconception

With memory as the HPA metric it is tempting to assume "more pods means the memory gets divided". In many workloads (kernel buffers, JVM heaps, connection pools, caches) per-pod memory barely drops when you add pods, and stays near the ceiling until GC or eviction. As a result, memory HPAs scale up in one direction and rarely come down, sticking at `maxReplicas`.

- Leave memory to VPA (patterns A and B) or to manual request tuning, and give HPA metrics that move with load: CPU, RPS, queue length.
- If you must use a memory HPA, set `scaleDown.stabilizationWindowSeconds` and `tolerance` generously and account for warm-up, since new pods start with a small memory footprint while filling caches.
- When a container's memory limit is much larger than its request, utilization can look low while a single pod is actually using much more than average.

### 6.4 PDBs block consolidation

If `kubectl describe node` shows `Unconsolidatable` events with `pdb ... prevents pod evictions`, the PDB is the cause.

- `minAvailable: 100%`, `maxUnavailable: 0`, or a PDB on a single-replica Deployment leaves zero pods evictable. Use `maxUnavailable: 1` or `minAvailable: replicas - 1` so at least one pod can leave.
- Pods annotated `karpenter.sh/do-not-disrupt` are skipped by consolidation and drift. Keep the annotation for pods that truly need it, and plan when to remove it.
- Preferred anti-affinity and topology spreads can also stop Karpenter from placing collected pods on other nodes.
- To turn consolidation off or allow only drift, use `consolidationPolicy: WhenEmpty`, `consolidateAfter: Never`, or a reason-specific budget with `Underutilized: 0`.
- Both Karpenter's `disruption.budgets` and the PDB must pass before a pod moves. Making only one of them generous does nothing.

### 6.5 CPU throttling and missing requests

- **No requests means HPA stops.** CPU utilization is relative to requests, so pods without requests have undefined utilization and HPA does nothing. A container with only a limit and no request may have its request defaulted to the limit at admission; set the intended request explicitly.
- **A low limit throttles even at low utilization.** Utilization is usage relative to request. With request=limit and bursty traffic, pods can hit the CFS quota before HPA reaches its target (say 60%), adding latency. Watch `nr_throttled` and `throttled_usec` in `cpu.stat` or `container_cpu_cfs_throttled_periods_total`.
- **Too low a request scales early, too high scales late.** A request far below actual usage makes utilization look high and over-scales; a request that is too high keeps utilization under target even when load spikes. Tune target utilization and requests together using at least a few days of usage distribution. See the throttling and QoS sections of [Kubernetes Probes and Resource Limits in Practice](/en/posts/k8s-probes-and-resources-design/) for the details.

### 6.6 Diagnostic flow

```mermaid
flowchart TD
  A["Scaling does not behave as expected"] --> B{"Are pods Pending?"}
  B -->|"Yes"| C["Check NodePool limits, requirements, NodeClass status"]
  B -->|"No"| D{"Does the HPA event show unknown or FailedGetResourceMetric?"}
  D -->|"Yes"| E["Check missing requests, metrics server, adapter"]
  D -->|"No"| F{"Is CPU throttling high?"}
  F -->|"Yes"| G["Check limit and request ratio, CFS quota"]
  F -->|"No"| H{"Did Kafka consumers stop at the partition count?"}
  H -->|"Yes"| I["Check partition count and allowIdleConsumers"]
  H -->|"No"| J["Check VPA, PDBs, stabilizationWindow, tolerance"]
```

### 6.7 Checklist

**HPA**

- Every container has a request, and the utilization target sits at roughly 50–70% of observed load
- You have set `stabilizationWindowSeconds`, `policies`, and `tolerance` in `behavior` (and know the defaults)
- Slow-starting apps are covered by `startupProbe` and `readinessProbe`
- With sidecars, you use the `ContainerResource` metric to watch only the main container
- No VPA shares the same CPU or memory metric

**KEDA**

- `minReplicaCount: 0` is only used where cold start is acceptable (and HTTP has a buffer)
- `activationThreshold` is below `threshold`, and `pollingInterval` and `cooldownPeriod` fit the SLO
- For Kafka, you have checked the partition count, `allowIdleConsumers`, and `limitToPartitionsWithLag`
- Secrets live in `TriggerAuthentication` or `ClusterTriggerAuthentication`, and RBAC to create `ScaledObject`s is restricted
- You run v2.21.2 or newer, and if you use bound service account tokens, the audience mapping and `enforce-audience` migration are done
- `fallback.replicas` guarantees a minimum capacity while the metric source is down

**Karpenter**

- NodePools per workload class either do not overlap or are ordered by `weight`
- `limits`, `expireAfter`, and `terminationGracePeriod` are set
- You chose `consolidationPolicy` (especially `Balanced`) and `consolidateAfter` deliberately
- `disruption.budgets` are split by reason and the UTC schedule is checked
- PDBs allow at least one eviction, and `Unconsolidatable` events are monitored
- NodeClass conditions (`Ready`) are checked, and AMI changes start with a small drift budget

**VPA**

- `updateMode` is explicit (remember the default is `Recreate`)
- You started with `Off` to observe recommendations before applying them
- `minAllowed`, `maxAllowed`, and `controlledResources` bound the scope
- It does not share a resource metric with HPA (memory-only VPA, or HPA on custom or external metrics)
- With in-place updates, you watch the `vpa_updater_in_place_*` metrics and `PodResizePending` status

Autoscaling settings are not set-and-forget values. As traffic patterns, instance prices, and application startup times change, so do target utilization and stabilization windows. The most reliable way to run this is to put HPA events, KEDA scaler errors, Karpenter's `DisruptionBlocked` and `Unconsolidatable` events, and VPA recommendation changes on a dashboard and revisit them once a quarter. For progressive traffic shifting during deploys, see [Feature Flags and Progressive Delivery in Practice](/en/posts/feature-flags-progressive-delivery-design/); for timeout budgets across pods and nodes, see [Timeouts and Connection Pools in Practice](/en/posts/timeout-and-connection-pool-design/); and for traffic entering the cluster, see [Kubernetes Gateway API in Practice](/en/posts/kubernetes-gateway-api-design/). To trace autoscaling metrics end to end, read [OpenTelemetry Distributed Tracing in Practice](/en/posts/opentelemetry-distributed-tracing-design/) alongside this.
