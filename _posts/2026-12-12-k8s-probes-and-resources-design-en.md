---
layout: post
title: "Kubernetes Probes & Resource Limits in Practice: Liveness, Readiness, Startup, CPU Throttling, OOMKilled & Spring Boot 4"
summary: "Blank probes send traffic as soon as the process starts; a DB hiccup restarts every pod. CFS quota math, telling 137 apart, JVM heap budgets, 1.37 MemoryQoS."
image: /img/og/k8s-probes-and-resources-design-en.png
image_alt: "Kubernetes Probes & Resource Limits in Practice: Liveness, Readiness, Startup, CPU Throttling, OOMKilled & Spring Boot 4"
category: Dev
lang: en
ref: k8s-probes-and-resources-design
permalink: /en/posts/k8s-probes-and-resources-design/
---

<dl class="facts">
  <div><dt>Probe defaults</dt><dd>10s<small>period</small></dd></div>
  <div><dt>Liveness job</dt><dd>deadlock recovery</dd></div>
  <div><dt>Readiness job</dt><dd>traffic gate</dd></div>
  <div><dt>CPU limit</dt><dd>CFS quota</dd></div>
  <div><dt>OOMKilled</dt><dd>Exit 137</dd></div>
</dl>

## "The rollout succeeded, and we served 502s for 90 seconds"

Friday afternoon deploy. The rollout reported `successfully rolled out`. The dashboard still showed 502s for about 90 seconds, and by Monday one pod was sitting at `RESTARTS 7`. No application code had changed.

In most of these cases the culprit is the Deployment YAML. Kubernetes' defaults only tell you that the container process is alive. They do not tell you whether that process is ready to accept requests, whether it is deadlocked, or how close it is living to its memory limit. Leave the defaults in place and four things happen at once.

1. **With no probes, the container is registered as an endpoint the moment it goes `Running`.** Traffic arrives while the Spring context is still starting.
2. **Put a DB check in liveness and a 30-second DB blip restarts every pod at once.** When the restarts finish, the DB is still unwell, so the pods restart again.
3. **Set a 1-core CPU limit and the kernel refills the quota every 100ms; a burst of threads stalls for the rest of the period.** Average CPU reads 20%, and p99 triples.
4. **Misread OOMKilled as an application leak and you will keep raising the heap until it dies again.** Exit code 137 does not only mean OOM.

This post walks through those four in order: how the three probes divide the work, how they line up with the availability states in Spring Boot 4 Actuator, the CFS quota arithmetic and how to observe throttling, how to budget a JVM heap inside a cgroup limit, and what K8s 1.37's MemoryQoS and In-Place Pod Resize changed.

## 1. The three probes answer three different questions

| Probe | Question it asks | On failure | When it runs |
|---|---|---|---|
| Startup | "Has initialization finished?" | Kill the container, apply restart policy | Once at start, until it succeeds |
| Liveness | "Is a restart the only way out?" | Restart the container | Continuously, after startup succeeds |
| Readiness | "Can it take traffic right now?" | Remove the Pod IP from EndpointSlices | Continuously, after startup succeeds |

All three share the same defaults: `initialDelaySeconds 0`, `periodSeconds 10`, `timeoutSeconds 1`, `successThreshold 1`, `failureThreshold 3`. An HTTP probe treats any status from 200 up to (but not including) 400 as success. Which combinations of these numbers cause incidents is what the rest of this section is about.

### 1.1 Startup probe: turn boot time into a budget

The startup probe exists for one reason: **so that slow boots are not paid for out of the liveness probe's `initialDelaySeconds`.**

The old approach was `initialDelaySeconds: 120` on liveness. It loses twice.

- A boot that takes 121 seconds still fails. Raising the number again also delays failure detection after a fast boot.
- `initialDelaySeconds` only delays the first check, so a deadlock in the later part of startup goes unnoticed for the rest of the delay.

A startup probe carves the boot phase out. `failureThreshold × periodSeconds` becomes the boot budget, and exceeding it kills the container and applies the restart policy. For `periodSeconds: 5` and `failureThreshold: 24`, that budget is 120 seconds (plus up to `timeoutSeconds` per check). While the budget lasts, liveness and readiness **do not run at all** — the docs state that Kubernetes does not execute liveness or readiness probes until the startup probe succeeds.

Two practical notes.

- **Point startup and liveness at the same endpoint.** The Kubernetes docs recommend it. If the boot criterion and the liveness criterion differ, you get a window where startup passed but liveness keeps failing.
- **Budget twice the measured boot time.** If the deployment log says `Started Application in 42.3 seconds`, give it 90–120 seconds. JVM warmup, schema migration and cache loading all lengthen the tail. A budget tuned exactly to the happy path gives you a restart loop only on the days deploys are slow.

One more from the Spring Boot side: the Actuator docs note that a startup probe is often not strictly necessary, because readiness fails until startup tasks are done, so traffic stays out anyway. The case that needs it is **a boot long enough that liveness would kill the app mid-startup**.

### 1.2 Liveness probe: "is a restart the only way out?"

Liveness has exactly one question to answer: **"Is there any way out of this state other than restarting the container?"** Deadlocks, fatal internal locks, unrecoverable thread-pool exhaustion qualify.

The most common and most expensive mistake here is **putting external dependency checks in liveness**. This is a configuration you see in the wild.

```yaml
# Don't: liveness that looks at the database
livenessProbe:
  httpGet:
    path: /actuator/health      # aggregates DB, Redis, Kafka
    port: 8080
  periodSeconds: 10
  failureThreshold: 3
```

`/actuator/health` aggregates every HealthIndicator by default. So when the DB dies for 30 seconds:

1. Within 30 seconds, liveness fails three times in a row on every pod.
2. The kubelet restarts all of them at once.
3. The new pods cannot start without the DB. If context initialization blocks on a connection, they exit.
4. Restarts repeat, and with no pods left the service is down.

A single 30-second DB blip turned into a cluster-wide restart storm. That is why the Kubernetes docs put a caution next to liveness about cascade failures, and why Spring Boot says liveness "should not depend on health checks for external systems."

What belongs in liveness is state you can decide from inside the process.

- Is the process alive (does the HTTP server answer)
- Is the internal worker pool fully exhausted so no request makes progress
- Has a deadlock detector tripped

A common pattern is to give liveness a higher `failureThreshold` than readiness while pointing both at the same cheap endpoint. Readiness fails first and drains traffic; liveness restarts only if the app still has not recovered.

### 1.3 Readiness probe: "can it take traffic right now?"

When readiness fails, the kubelet sets the Pod's `Ready` condition to `false`, and the EndpointSlice controller removes the Pod IP from the EndpointSlices of every matching Service. When it recovers, the IP goes back. The container is not restarted.

Three behaviours are worth knowing precisely.

- **Before the first check, it counts as failed.** The docs say the readiness result is considered a failure before the initial delay. A pod still inside `initialDelaySeconds` is treated as not ready.
- **While not ready, it may be probed more often than `periodSeconds`.** This exists to make pods ready faster, so a 10-second period does not mean recovery is only reflected every 10 seconds.
- **All pods unready means connection refused, not 503.** A ClusterIP or NodePort Service with an empty endpoint set does not accept connections at all. There is no HTTP response, so clients see `Connection refused`. The Spring Boot docs call this out.

So "should readiness check the DB" is a trade-off, not a preference.

| Choice | When the shared DB dies | What you gain / lose |
|---|---|---|
| Include a DB check | Every pod unready → zero endpoints → connection refused | No error responses / availability is now tied to the DB |
| Leave it out | Traffic keeps flowing, 5xx or fallbacks | Partial functionality / error rate up, timeouts upstream |
| Include selectively | Only the core path is gated | More moving parts, health groups to maintain |

The Spring Boot default is **not to add other HealthIndicators to the readiness group**. It looks only at `readinessState`. That default is sensible. Pulling every pod out of traffic when one shared DB dies gives users silence instead of 5xx, and loses the features that still work without the DB (static content, cache hits).

Readiness earns its keep elsewhere.

- **Draining a pod being shut down** — though the control plane is faster at this; the graceful shutdown post covers it.
- **Maintenance mode** — an operator flips a pod to `REFUSING_TRAFFIC` to take it out of rotation.
- **Self-removal under overload** — go unready when the queue or thread pool saturates, and traffic spreads to other pods. Cap this, because if all pods saturate you get zero endpoints.

### 1.4 Start from defaults, then narrow with measurements

| Field | Default | Raise it when | Lower it when | Watch out |
|---|---|---|---|---|
| `periodSeconds` | 10 | Probe cost is high | You need faster detection | Short periods load both kubelet and app |
| `timeoutSeconds` | 1 | The app is slow | — | 1 second loses to a GC pause |
| `failureThreshold` | 3 | You must tolerate short blips | You want faster restarts | 1 turns one slow check into a restart |
| `successThreshold` | 1 | To stop readiness flapping | — | Must be 1 for liveness and startup |
| `initialDelaySeconds` | 0 | Only when there is no startup probe | — | Ignored once a startup probe exists |

The 1-second `timeoutSeconds` default is a frequent problem for JVMs. One G1 full GC or a JIT compilation spike can cross a second. If liveness fails then, a perfectly healthy app gets restarted. Two to three seconds is safer.

`successThreshold` only matters for readiness. It sets how many consecutive successes are needed to go back to Ready. Setting it to 2 reduces endpoint add/remove churn from momentary network blips.

```mermaid
flowchart TB
  subgraph START[1 Start]
    S[Container created] --> SP{Startup probe}
  end
  subgraph READY[2 Traffic readiness]
    RP{Readiness probe}
    T[IP added to EndpointSlice<br/>traffic flows]
    NT[IP removed from EndpointSlice<br/>traffic blocked]
  end
  subgraph LIVE[3 Liveness]
    LP{Liveness probe}
    RS[Container restarts]
  end
  SP -- ok --> RP
  SP -- budget spent --> RS
  RP -- ok --> T
  RP -- fail --> NT
  NT -- recovered --> RP
  T --> LP
  LP -- fail --> RS
```

## 2. Spring Boot 4 Actuator and availability states

### 2.1 Two state machines

Spring Boot tracks application availability with two enums.

| Interface | States | Meaning |
|---|---|---|
| `ApplicationAvailability.LivenessState` | `CORRECT` / `BROKEN` | Is the application internally healthy |
| `ApplicationAvailability.ReadinessState` | `ACCEPTING_TRAFFIC` / `REFUSING_TRAFFIC` | Can it take traffic |

Each is exposed as a HealthIndicator through `LivenessStateHealthIndicator` and `ReadinessStateHealthIndicator`. They appear in `/actuator/health` as components and are also exposed as their own health groups.

```
GET /actuator/health/liveness   → {"status":"UP"}
GET /actuator/health/readiness  → {"status":"UP"}  or 503 {"status":"OUT_OF_SERVICE"}
```

These groups are **enabled automatically in a Kubernetes environment**. To hit the same paths locally, set `management.endpoint.health.probes.enabled=true`. When readiness is `REFUSING_TRAFFIC` the HTTP status is 503, which is what the readiness probe reacts to; liveness only returns 503 when it is `BROKEN`.

### 2.2 Split the management port? Expose /livez and /readyz on the main port

Separating Actuator with `management.server.port` is good for security. The cost is that **your probes can lie.** The management port does not share the main application's web infrastructure (port, connection pools, framework components), so the probe can return 200 while the main server cannot accept new connections. This is exactly why the Spring Boot docs recommend publishing the additional paths.

```yaml
management:
  server:
    port: 9090
  endpoint:
    health:
      probes:
        enabled: true
        add-additional-paths: true   # /livez and /readyz on the main port
```

Now the kubelet probes `/livez` and `/readyz` on the main port (8080), and the verdict is about the server that actually takes traffic.

There is a trap here. Do not configure the path per group.

```yaml
# Dangerous: this creates a new group that includes every HealthIndicator
management:
  endpoint:
    health:
      group:
        readiness:
          additional-path: server:/readyz
```

Writing `additional-path` directly on a group makes Spring Boot **create** a group with that name. With an empty `include`, that means "include all HealthIndicators", so DB, Redis and disk checks all land inside readiness. One failing group takes `/readyz` down and the pod out of rotation — the exact configuration section 1.3 argues against. When you use `additional-path`, always pair it with `include: readinessState`, or use `probes.add-additional-paths` as above.

### 2.3 Changing state from code

Inject `ApplicationAvailability` and the application can move its own state.

```java
@Component
class MaintenanceMode {

    private final ApplicationAvailability availability;

    MaintenanceMode(ApplicationAvailability availability) {
        this.availability = availability;
    }

    void enter() {
        AvailabilityChangeEvent.publish(availability, ReadinessState.REFUSING_TRAFFIC);
    }

    void exit() {
        AvailabilityChangeEvent.publish(availability, ReadinessState.ACCEPTING_TRAFFIC);
    }
}
```

Liveness deserves more care. Publishing `LivenessState.BROKEN` makes Kubernetes restart the container, so reserve it for genuinely unrecoverable internal state — a deadlocked worker pool with no self-recovery path, for example.

Readiness is also useful during startup. Holding `REFUSING_TRAFFIC` until cache warmup or large config loading finishes controls when traffic starts without a startup probe. In that case liveness must stay `CORRECT`; you do not want the app killed for still warming up.

### 2.4 Where it meets graceful shutdown

On SIGTERM, Spring Boot stops accepting new requests and finishes in-flight ones. During that, readiness moves to `REFUSING_TRAFFIC` and `/actuator/health/readiness` returns 503. `server.shutdown` has defaulted to `graceful` since Spring Boot 3.4.

That transition, however, happens **late**. By the time the kubelet sends SIGTERM, the control plane has already marked the pod terminating and removed the endpoint, and the server socket is closing. Readiness is slower than the control plane at draining traffic. Absorbing that gap with `preStop`, and sizing the shutdown budget against `terminationGracePeriodSeconds`, is covered in [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/).

## 3. A CPU limit is not a ceiling, it is a quota that resets every 100ms

### 3.1 What cpu.max actually holds

In cgroup v2 the CPU bandwidth limit is a single file, `cpu.max`, formatted `$MAX $PERIOD` in microseconds. The default is `max 100000`: unlimited, with a 100ms period.

- `limits.cpu: 1` → `100000 100000`
- `limits.cpu: 1.5` → `150000 100000`
- `limits.cpu: 500m` → `50000 100000`
- `limits.cpu: 250m` → `25000 100000`

One property matters more than the rest. **`$MAX` is not wall-clock time; it is CPU time summed across every thread in the cgroup on every CPU during the period.** Quota is handed out in slices to per-CPU run queues as threads become runnable, and once it is gone those threads cannot run until the next period refills it. That is throttling.

The kubelet side is worth checking too. `cpuCFSQuota` (default `true`) enables the enforcement itself, and `cpuCFSQuotaPeriod` defaults to `100ms`. Changing the period requires the `CustomCPUCFSQuotaPeriod` gate, and the value must be between 1ms and 1s.

### 3.2 Why p99 explodes in a multi-threaded app

Do the arithmetic. `limits.cpu: 1` (`100000 100000`), 200 Tomcat threads, and a request that burns 50ms of CPU.

At ten requests a second you never touch the quota. Then traffic spikes and eight threads run at once. Those threads share the quota: eight runnable threads drain 100ms of quota in **about 12.5ms**, and all eight stall for the remaining 87.5ms. Each request needs 50ms of CPU, but wall-clock time becomes 50ms of its own work plus waiting, easily over 130ms.

What you see in monitoring:

- Average CPU: 20–30% (there is clearly headroom)
- `container_cpu_cfs_throttled_periods_total` ratio: above 60%
- p50: 60ms, **p99: above 400ms**

That is the answer to "CPU is idle, so why is it slow?" The average shows the slack across the whole period; the latency is created **at the moment the quota runs out**. JVMs are extra exposed because they carry many threads: GC threads, JIT compiler threads and pool housekeeping all draw from the same quota as request threads.

Go and Node.js are no different. The more cores and the burstier the workload, the faster the quota drains. A 100ms period is longer than a user-perceptible stall, so a stall at the period boundary lands directly in user latency.

### 3.3 The no-CPU-limit strategy

Which is why many teams drop CPU limits entirely: **set the request, leave the limit empty.**

| | Request only (no limit) | Request = limit (Guaranteed) |
|---|---|---|
| Scheduling | Guaranteed by request | Guaranteed by request |
| Bursts | Use whatever the node has left | Capped at the limit |
| Throttling | None | Possible every period |
| Neighbour impact | Bursts can slow neighbours | Isolated |
| HPA | Scales on usage vs request | Same |
| Risk | Starves others on a packed node | Distorted p99, needless restarts |

The price of request-only is that you can disturb neighbours, so pair it with a few conditions.

- The node has headroom, and `kubeReserved`/`systemReserved` carve out the system share.
- HPA scales on usage relative to request, so set the request to measured p95 usage.
- Bursty workloads (batch, night jobs) live in a separate node pool.

If you must keep a limit (multi-tenancy, chargeback, isolation requirements), **four to eight times the request** is a better setting. A 1-core request with a 1-core limit throttles constantly; a 1-core request with a 4-core limit lets bursts through while still capping a runaway.

### 3.4 Observing throttling

You can read it from inside the pod.

```bash
kubectl exec deploy/order-api -- cat /sys/fs/cgroup/cpu.max
# 100000 100000

kubectl exec deploy/order-api -- cat /sys/fs/cgroup/cpu.stat
# nr_periods 148212
# nr_throttled 92041
# throttled_usec 812344512
```

`nr_periods` counts elapsed enforcement periods, `nr_throttled` counts the ones that got throttled, and `throttled_usec` is total throttled time. In cgroup v2 all of these are microseconds; cgroup v1 reported `throttled_time` in nanoseconds.

These five bandwidth fields in `cpu.stat` count **only throttling caused by this cgroup's own limit**. Time lost to a parent cgroup's limit is not included. For that, read `throttled_usec` in `cpu.stat.local` (which may not exist on older kernels).

In Prometheus, build the ratio from cAdvisor metrics.

```promql
sum by (pod) (rate(container_cpu_cfs_throttled_periods_total[5m]))
  / sum by (pod) (rate(container_cpu_cfs_periods_total[5m]))
```

One cAdvisor quirk: the `container_cpu_cfs_*` series are **only exposed when the CPU quota is non-zero**. Remove the limit and the metrics disappear. An empty dashboard then means "no limit", not "no throttling". Clusters that run without limits should watch node-level signals instead — `node_cpu_seconds_total`, node load, and latency of neighbouring pods.

## 4. Memory does not compress

CPU can be made to "use less" with a quota. Memory that has been allocated cannot be taken back, and past the limit the kernel kills the process. The Kubernetes docs are explicit about the difference: CPU limits are enforced immediately by throttling, while **memory limits are enforced reactively by OOM kills** — crossing the limit does not kill you at once, the kernel kills when it detects memory pressure.

### 4.1 OOMKilled and exit code 137

Cross the cgroup's `memory.max` and the kernel OOM killer kills a process inside that cgroup. The kubelet records the reason as `OOMKilled`, and the container comes back per its restart policy.

```bash
kubectl describe pod order-api-7d9c9f8b6-2xk4p -n prod
```

```
    Last State:     Terminated
      Reason:       OOMKilled
      Exit Code:    137
      Started:      Fri, 12 Dec 2026 03:11:42 +0900
      Finished:     Fri, 12 Dec 2026 03:41:07 +0900
    Restart Count:  7
```

**Exit code 137 is not exclusive to OOM.** 137 = 128 + 9 (SIGKILL). The same 137 also shows up here.

| Code | Signal | Common cause |
|---|---|---|
| 137 | SIGKILL | cgroup OOM, kubelet force-kill after `terminationGracePeriodSeconds`, `-XX:+ExitOnOutOfMemoryError` |
| 143 | SIGTERM | Terminated by the normal signal (graceful shutdown worked) |
| 139 | SIGSEGV | Native library crash |
| 1 | — | Application exited with an exception |

The discriminator is the `Reason` field. `OOMKilled` means the cgroup limit was exceeded; `Error` with 137 means something else — the grace period ran out, or an external SIGKILL. A typical `reason: Error` 137 is a pod that exceeded its shutdown budget during `preStop` or draining. Diagnose that as a memory leak and you will keep raising the heap while returning to the same place.

One more: if restarts repeat with no `OOMKilled` event, look outside the cgroup — node-level OOM or a runtime problem. Check `kubectl get events` together with the node's `dmesg`.

### 4.2 The JVM heap budget

The JVM is container-aware (JDK 10+, backported to 8u191). `UseContainerSupport` is on by default, and without `-Xmx` the max heap is a fraction of the cgroup limit.

| Flag | Default | Meaning |
|---|---|---|
| `-XX:MaxRAMPercentage` | 25 | Max heap as a share of available memory |
| `-XX:InitialRAMPercentage` | 1.5625 | Initial heap share |
| `-XX:MinRAMPercentage` | 50 | The share used instead for very small memory (under ~256MB) |

The 25% default is conservative. With a 1GiB limit the heap gets 256MiB and 768MiB sits idle. But taking the commonly recommended 70–75% at face value means the following must all fit in the remaining 25–30%.

| Item | Rough size | Notes |
|---|---|---|
| Metaspace | 80–150MiB | Scales with class count, no default cap |
| Thread stacks | 1MiB × thread count | 200 threads reserves 200MiB |
| Direct ByteBuffers | Up to max heap | `MaxDirectMemorySize` defaults to max heap |
| Code cache | 50–250MiB | JIT output |
| GC structures | A few % of heap | G1 card table, remembered sets |
| JVM C++ heap, malloc | Tens of MiB | Confirm with Native Memory Tracking |
| Page cache | Variable | File reads, charged to the container cgroup |

With a 1GiB limit and `MaxRAMPercentage=70`, the heap is 716MiB and 308MiB remain. Put 200MiB of thread stacks in there and roughly 100MiB is left for everything else. When load pushes stack residency up and direct buffers grow, you cross the limit and the container is OOMKilled. If the container dies without any OutOfMemoryError in the heap, suspect this structure first.

```mermaid
flowchart TB
  L[memory.max<br/>container memory limit] --> H[Heap<br/>MaxRAMPercentage]
  L --> NH[Non-heap]
  L --> PC[Page cache]
  NH --> M[Metaspace]
  NH --> TS[Thread stacks<br/>1MiB x threads]
  NH --> D[Direct ByteBuffers]
  NH --> CC[Code cache, GC structures]
  NH --> N[JVM C++ heap, malloc]
  H --> SUM[Resident total]
  NH --> SUM
  PC --> SUM
  SUM -- over limit --> K[Kernel OOM killer]
  K --> E[Exit 137, OOMKilled]
```

So in practice the heap share depends on the limit.

- 512MiB–1GiB: `MaxRAMPercentage=60–65`, and cut threads (Tomcat `threads.max` at or below 50, or virtual threads)
- 2GiB: `MaxRAMPercentage=70`
- 4GiB and up: `MaxRAMPercentage=70–75`, and set a `-XX:MaxMetaspaceSize` cap too

For thread-heavy services, virtual threads shrink the stack budget dramatically. How to enable them in Spring Boot 4 with one property, and the pinning caveats, is in [Spring Boot 4 virtual threads](/en/posts/spring-boot-4-virtual-threads/).

### 4.3 A diagnosis order

Having an order saves time when OOMKilled shows up.

1. **Check the reason first.** Look at `Last State.Reason` in `kubectl describe` and confirm it says `OOMKilled`. Do not stop at the number 137.
2. **Check what crossed the limit.** Compare `memory.current` with `memory.max`, and split `anon` from `file` in `memory.stat`. `anon` near the limit with small `file` means real usage; a large `file` may mean page cache.
3. **Compare working set.** cAdvisor's `container_memory_working_set_bytes` is `usage - inactive_file`; compare that against the limit.
4. **Look inside the JVM.** `jcmd <pid> GC.heap_info` for heap usage, `jcmd <pid> VM.native_memory summary` (with NMT on) for the native share. Distroless JRE images have no `jcmd`, so attach a debug image or an ephemeral container.
5. **Look at the trend.** Chart heap and working set for the hours before the restart. A sawtooth means GC is fine and the limit is too small; a ramp means a leak.

```promql
container_memory_working_set_bytes{container="app"}
  / on(pod) kube_pod_container_resource_limits{resource="memory"}
```

If any pod crosses 0.9, raise the limit or lower the heap share before the next deploy.

### 4.4 MemoryQoS in K8s 1.37

In Kubernetes 1.37 (released 2026-08-26) MemoryQoS graduated to Beta and is **enabled by default**. It was designed so that the upgrade does not change behaviour for existing workloads.

- The `MemoryQoS` gate is on, but `memoryThrottlingFactor` defaults to `nil`, so no `memory.high` is written. Per the docs, turning the gate on by itself changes nothing on a node.
- `memoryReservationPolicy` defaults to `None`, so no `memory.min` or `memory.low` either.

Opt in explicitly and you get this.

| Setting | Applies to | Effect |
|---|---|---|
| `memoryThrottlingFactor: 0.9` | Burstable, BestEffort | Slows allocation before the hard limit via `memory.high` |
| `memoryReservationPolicy: TieredReservation` | Guaranteed | `memory.min` = request, the kernel cannot reclaim it |
| `memoryReservationPolicy: TieredReservation` | Burstable | `memory.low` = request, preferentially retained |
| — | BestEffort | No protection |

`memory.high` is computed as:

```
memory.high = requests + memoryThrottlingFactor × (limits - requests)
```

With a 256MiB request, a 1GiB limit and a factor of 0.9, that is roughly 947MiB: the kernel slows allocation well before the hard limit to postpone the OOM kill. Guaranteed pods have request equal to limit, so they get no `memory.high`.

Three cautions.

- **`TieredReservation` is a node-wide policy.** Every Guaranteed pod gets `memory.min` and every Burstable pod gets `memory.low`, with no per-pod opt-out. And `memory.min` covers page cache too, so a pod that reads large files holds memory a neighbour could have reclaimed.
- **`TieredReservation` on Guaranteed makes `memory.min` equal `memory.max`.** If the kernel cannot reclaim enough page cache, you hit the limit and get an OOM kill first. Include page-cache headroom in the limit.
- Kernel 5.9 or newer is recommended. Older kernels have a known livelock bug in `memory.high` throttling, and the kubelet logs a warning.

The defaults being `nil` and `None` matters operationally: upgrading to 1.37 will not suddenly throttle memory, and if you had throttling configured, check that `memoryThrottlingFactor` is set explicitly so it survives the upgrade.

### 4.5 In-Place Pod Resize

Deleting and recreating pods just to change resources is over. In-Place Pod Resize went alpha in 1.27, beta in 1.33 and **GA in 1.35**.

```bash
kubectl patch pod order-api-7d9c9f8b6-2xk4p -n prod \
  --subresource resize \
  --type merge \
  -p '{"spec":{"containers":[{"name":"app","resources":{"requests":{"memory":"1536Mi"},"limits":{"memory":"1536Mi"}}}]}}'
```

- `spec.containers[].resources` is the desired value; `status.containerStatuses[].resources` is what is actually applied.
- If a container's `resizePolicy.restartPolicy` is `NotRequired`, only cgroups are updated; with `RestartContainer` the container restarts.
- 1.35 allowed **decreasing the memory limit**. The kubelet applies it only if current usage is below the new limit, but that check is best-effort.
- A resize that cannot be placed is recorded as `PodResizePending` (`Infeasible` or `Deferred`) and retried in priority order: PriorityClass, then QoS class, then how long it has been deferred.
- **A resize that would change the QoS class is rejected at admission.** Patches that alter the request/limit relationship do not go through.

Pod-level resources have been Beta since 1.34, and in-place resizing of pod-level resources is Beta in 1.36 — useful for pods with many sidecars, where computing per-container values is guesswork.

Automation followed. VPA's `InPlaceOrRecreate` mode went GA in VPA 1.6.0 and falls back to pod recreation only when in-place is impossible. Memory limit decreases are not supported under a `PreferNoRestart` policy, so those fall back to recreation, and updates that would change the QoS class fail.

## 5. How traffic moves during a rollout and an incident

The best way to check a probe setup is to **draw when traffic arrives and when it leaves.**

```mermaid
sequenceDiagram
  participant D as Deployment
  participant KL as kubelet
  participant APP as Spring Boot Pod
  participant ES as EndpointSlice
  participant ING as Ingress / Service
  D->>KL: schedule new pod, create container
  KL->>APP: process starts
  Note over KL,APP: no liveness or readiness until startup passes
  KL->>APP: Startup probe GET /livez
  APP-->>KL: 200 OK
  KL->>APP: Readiness probe GET /readyz
  APP-->>KL: 200 OK, ACCEPTING_TRAFFIC
  KL->>ES: Ready condition true
  ES->>ING: add IP to endpoint list
  ING->>APP: traffic flows
  Note over APP: DB latency, thread pool saturated
  KL->>APP: Readiness probe
  APP-->>KL: 503, REFUSING_TRAFFIC
  KL->>ES: Ready condition false
  ES->>ING: remove IP from endpoints
  ING->>APP: new traffic stops
  KL->>APP: Liveness probe
  APP-->>KL: 200 OK, no restart
  Note over ES,APP: after DB recovery, 200 restores traffic
```

Four things to take from it.

- Liveness does not run before startup succeeds, so a slow boot does not become a restart.
- Readiness can fail while the pod is alive. Traffic leaves but liveness keeps returning 200. That separation is what stops a DB outage from becoming a restart storm.
- Endpoint removal is asynchronous. Requests can still arrive for a few seconds after readiness returns 503. The app absorbs them, or retries upstream do. Retry design is in [Circuit breakers and retries in practice](/en/posts/circuit-breaker-and-retry-design/), and the per-layer timeout budget is in [Timeouts and connection pools in practice](/en/posts/timeout-and-connection-pool-design/).
- While liveness returns 200, nothing happens. That is correct. Restarts should be the last resort.

## 6. A production manifest you can copy

### 6.1 Deployment

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-api
  namespace: prod
spec:
  replicas: 4
  minReadySeconds: 10
  strategy:
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  selector:
    matchLabels:
      app: order-api
  template:
    metadata:
      labels:
        app: order-api
    spec:
      terminationGracePeriodSeconds: 60
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: app
          image: registry.example.com/order-api:1.9.0
          ports:
            - name: http
              containerPort: 8080
          env:
            - name: JAVA_TOOL_OPTIONS
              value: >-
                -XX:MaxRAMPercentage=70
                -XX:InitialRAMPercentage=70
                -XX:+ExitOnOutOfMemoryError
                -XX:NativeMemoryTracking=summary
                -XX:+HeapDumpOnOutOfMemoryError
                -XX:HeapDumpPath=/tmp
          resources:
            requests:
              cpu: 500m
              memory: 1Gi
            limits:
              memory: 1Gi          # deliberately no CPU limit
          startupProbe:
            httpGet:
              path: /livez
              port: http
            periodSeconds: 5
            failureThreshold: 24   # up to 120s of boot budget
            timeoutSeconds: 2
          livenessProbe:
            httpGet:
              path: /livez
              port: http
            periodSeconds: 10
            timeoutSeconds: 2
            failureThreshold: 3
          readinessProbe:
            httpGet:
              path: /readyz
              port: http
            periodSeconds: 5
            timeoutSeconds: 2
            failureThreshold: 2
          lifecycle:
            preStop:
              exec:
                command: ["/bin/sh", "-c", "sleep 5"]
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
```

Why these values, deliberately.

- **Memory request equals limit.** Memory needs a predictable boundary; if the OOM point moves with node conditions, diagnosis becomes impossible.
- **No CPU limit.** As argued in 3.3. The 500m request is what scheduling and the HPA use.
- **Startup and liveness on the same `/livez`.** One criterion to reason about.
- **Readiness `failureThreshold: 2` at `periodSeconds: 5`.** Traffic drains in about ten seconds, versus thirty with 3 × 10s.
- **`minReadySeconds: 10`.** A pod that goes Ready and immediately dies does not pass the rollout.
- **`preStop sleep 5`.** Absorbs endpoint propagation. Behind an ALB, make it longer.
- **`-XX:+ExitOnOutOfMemoryError`.** After a heap failure the process exits instead of serving traffic half-dead, so Kubernetes replaces it quickly.

### 6.2 application.yaml

```yaml
server:
  shutdown: graceful              # default since Boot 3.4
  tomcat:
    threads:
      max: 50                     # stack budget inside a 1GiB limit
spring:
  lifecycle:
    timeout-per-shutdown-phase: 25s
management:
  endpoint:
    health:
      probes:
        enabled: true
        add-additional-paths: true   # /livez and /readyz on the main port
      group:
        readiness:
          include: readinessState    # no DB, no Redis
  endpoints:
    web:
      exposure:
        include: health
```

`threads.max: 50` is a budget, not a preference. Two hundred threads reserve 200MiB of stacks; to keep a 700MiB heap inside a 1GiB limit you either cut threads or move to virtual threads.

### 6.3 The three QoS classes

| | Guaranteed | Burstable | BestEffort |
|---|---|---|---|
| Criteria | Every container's cpu and memory request equals its limit | Not Guaranteed, and at least one request or limit set | No cpu or memory request or limit at all |
| Eviction order | Last | Second | First |
| Upside | Predictable, isolated, can use the static CPU policy | Flexible, uses spare node capacity | Trivial to configure |
| Downside | No bursts, constant throttling, no memory slack | Can disturb neighbours | Dies first under pressure |
| Good for | DB proxies, payments, latency-critical services | General web APIs (recommended: memory request = limit, no CPU limit) | Batch experiments, not production |

The most balanced combination in practice is **Burstable with memory request = limit and no CPU limit**: memory is predictable, CPU may burst, and the pod is next in the eviction queue after Guaranteed.

One more. The QoS class is fixed when the pod is created and does not change over its lifetime, which is why an in-place resize that would change the class is rejected at admission. To check what you actually get:

```bash
kubectl get pod -n prod -l app=order-api \
  -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.qosClass}{"\n"}{end}'
```

## 7. Pre-deploy checklist

- [ ] A startup probe exists and its budget (`failureThreshold × periodSeconds`) is twice the measured boot time
- [ ] Liveness and startup point at the same endpoint
- [ ] Liveness contains no DB, Redis or external API check (you are not using the whole `/actuator/health`)
- [ ] The readiness group contains only `readinessState` (no `additional-path` written directly on a group)
- [ ] If the management port is separate, `/livez` and `/readyz` are exposed on the main port
- [ ] `timeoutSeconds` is more than the 1-second default and survives a JVM GC pause
- [ ] If a CPU limit exists, it is at least four times the request, and the throttling ratio is on a dashboard
- [ ] Memory request equals limit, and `MaxRAMPercentage` plus threads and direct buffers fit inside the limit
- [ ] You can tell OOMKilled apart from "137 but not OOM" in your dashboards
- [ ] `terminationGracePeriodSeconds` exceeds preStop plus drain plus worker shutdown
- [ ] If HPA is in use, requests track measured p95 usage

Half of this checklist is probes and half is resources. Both are a few lines of YAML, but wrong values come back as 502s and 3 a.m. restarts on every deploy. Probes decide **when traffic enters and leaves**; resources decide **how much room there is to serve it**. Design the two axes separately, confirm them with metrics, and adjust with in-place resize when needed — that order hurts the least.

Further reading on the same path: shutdown order and 502s in [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/), per-layer timeouts and pool sizing in [Timeouts and connection pools in practice](/en/posts/timeout-and-connection-pool-design/), and cutting failure propagation with [Circuit breakers and retries in practice](/en/posts/circuit-breaker-and-retry-design/).
