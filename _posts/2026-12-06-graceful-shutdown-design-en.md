---
layout: post
title: "Graceful Shutdown in Practice: Zero-Downtime Deploys with Spring Boot & Kubernetes"
summary: "Turning on server.shutdown=graceful does not remove 502s from your deploys. The moment a Pod goes Terminating, the kubelet's SIGTERM and the control plane's endpoint removal start racing at different speeds. This post covers how preStop absorbs that gap, how to size terminationGracePeriodSeconds, and how Spring Boot's SmartLifecycle phases and executor defaults actually shut down."
image: /img/og/graceful-shutdown-design-en.png
image_alt: "Graceful Shutdown in Practice: Zero-Downtime Deploys with Spring Boot & Kubernetes"
category: Dev
lang: en
ref: graceful-shutdown-design
permalink: /en/posts/graceful-shutdown-design/
---

<dl class="facts">
  <div><dt>Shutdown budget</dt><dd>60<small>s</small></dd></div>
  <div><dt>preStop wait</dt><dd>10<small>s</small></dd></div>
  <div><dt>Web server drain phase</dt><dd>MAX<small> − 1024</small></dd></div>
  <div><dt>Default phase timeout</dt><dd>30<small>s</small></dd></div>
</dl>

## "We only see 502s during deploys"

It is Monday morning. For the three minutes the deploy alert is open, the dashboard shows 502s. The rest of the week it is zero. You turned on `server.shutdown=graceful`. You added a `preStop`. And the more often you roll pods, the more 502s you collect.

There is more than one cause. **Deleting a Pod and removing that Pod from the traffic path are done by different systems, at different speeds.** The kubelet starts terminating containers the moment it is notified. The control plane updates the endpoint list at the same time. Neither waits for the other.

First, name the errors. **502** means the gateway (nginx, ALB) could not connect to the upstream (connection refused), or the connection was reset mid-response. **504** means the upstream did not answer in time. A wrong shutdown order mostly produces 502; timeouts that are too tight mostly produce 504.

The path of this post: the two parallel tracks of a Pod termination, the gap that `preStop` absorbs, PID 1 and signals, the `terminationGracePeriodSeconds` budget, Spring Boot's phase ordering, the executors and workers that the web server drain does not cover, and finally a full YAML set plus how to verify it.

| Spring Boot | Default `server.shutdown` |
|---|---|
| 3.3 and earlier | `immediate` |
| 3.4 – 4.2 | `graceful` |

Graceful shutdown of the embedded web server became the default in 3.4. So on recent versions it is already on, and 502s still happen on top of it.

## 1. A Pod termination runs on two tracks at once

Whether you run `kubectl delete pod` or a rolling update, two procedures run in parallel while a Pod disappears.

### 1.1 The kubelet track starts immediately

When the API server records a `deletionTimestamp` and `terminationGracePeriodSeconds` on the Pod, the kubelet on that node begins the local shutdown right away. **The grace period countdown starts here too.**

1. If a `preStop` hook exists, the kubelet runs it inside the container and **waits for it to finish.**
2. It asks the container runtime to send TERM. If the image defines a different `STOPSIGNAL`, that signal is sent instead.
3. When the grace period expires, it sends SIGKILL to whatever is left.

Two things matter here. First, **`preStop` does not get its own time; it spends the same budget as the grace period.** Second, if `preStop` outlives the grace period, the kubelet requests a one-off 2-second extension and then goes straight to SIGKILL. That 2 seconds is not a design allowance; it is a small delay on an accident.

### 1.2 The control plane track follows asynchronously

At almost the same moment, the control plane decides how to treat this Pod in the endpoint list. A terminating Pod is not removed from the list immediately; it is marked `terminating: true`, `serving: false`. That mark has to travel to each node's kube-proxy (iptables/IPVS rules), then through the Ingress controller and the load balancer API, and finally into the data plane, before traffic actually stops.

Every hop has a polling interval and a propagation delay. Numbers published by the AWS Load Balancer Controller side put ELB API propagation under 60 seconds for ALB and kube-proxy iptables rule updates at 10 to 30 seconds. Your cluster size, proxy mode and controller version will differ, so measure instead of copying. The one thing to remember is that **this track is not zero seconds.**

### 1.3 The gap between the tracks is the 502

```mermaid
sequenceDiagram
  participant API as kube-apiserver
  participant LB as kube-proxy / Ingress / ALB
  participant KL as kubelet
  participant APP as Spring Boot app
  API->>API: deletionTimestamp recorded on the Pod
  par kubelet track
    KL->>APP: preStop sleep 10s runs
    Note over KL,APP: For these 10 seconds the app is alive<br/>and serves incoming requests normally
    KL->>APP: SIGTERM delivered
    APP->>APP: refuse new connections, finish in-flight requests
  and control plane track
    API->>LB: EndpointSlice updated serving false terminating true
    LB->>LB: iptables / IPVS rules updated
    LB->>LB: Ingress / LB target removal propagates
  end
  Note over LB,APP: If propagation is late, a request arrives at a closed socket<br/>502 Bad Gateway or connection reset
```

So:

- `server.shutdown=graceful` acts **after SIGTERM arrives.** It refuses new connections and finishes in-flight requests.
- Requests still sitting in a routing table cannot be revived by the app. They go to a Pod whose socket is closed and become 502s.
- "We enabled graceful shutdown, so why 502?" is not a contradiction. The app can start shutting down **before** the traffic path is cleaned up, and `preStop` is what changes that order.

## 2. preStop buys the gap

While `preStop` runs, the application **has not received SIGTERM yet.** It is alive and serving requests normally. During those seconds, the control plane track pulls the Pod out of the traffic path.

So `preStop` is not "a way to stop the app". It is **a way to buy time for routing to be cleaned up before the app stops.**

```yaml
lifecycle:
  preStop:
    exec:
      command: ["/bin/sh", "-c", "sleep 10"]
```

- Distroless images often have no `sleep` binary. `["/bin/sh", "-c", "sleep 10"]` is the safe form. The kubelet runs this with exec inside the container, so it has nothing to do with the PID 1 problem in section 3.
- If `preStop` fails, the kubelet kills the container. `sleep` rarely fails, but check exit codes if you put a script there.
- You do not need the hook on every container. In an ordinary setup without sidecars, the main container is enough.

### 2.1 How long should it be

The answer depends on the traffic path. Reasonable starting points:

| Path | Starting preStop | Why |
|---|---|---|
| Service only (ClusterIP, NodePort) | 5–10s | kube-proxy rule updates |
| Behind an Ingress controller (nginx, etc.) | 10–20s | controller reacts to endpoint changes |
| ALB/NLB via AWS Load Balancer Controller | 30–60s | controller work plus ELB API propagation |

With ALB, look at the target group's deregistration delay (`deregistration_delay.timeout_seconds`) as well. The default is **300 seconds**; leave it and set `preStop` to 300 and one rolling deploy takes over five minutes. Most teams lower the delay to 30–60 seconds and size `preStop` to match.

The two values have different jobs. **The deregistration delay is time for requests already started to finish.** **`preStop` is time for routing to be cleaned up.** Cut the deregistration delay too far and long requests end in 5xx.

## 3. PID 1 has to receive SIGTERM

If the Dockerfile's `ENTRYPOINT` uses the shell form, the signal never reaches the JVM.

```dockerfile
# shell form: /bin/sh -c "java -jar app.jar" becomes PID 1
ENTRYPOINT java -jar app.jar

# exec form: java is PID 1
ENTRYPOINT ["java", "-jar", "app.jar"]
```

In the shell form, `/bin/sh` becomes PID 1, and sh does not forward SIGTERM to its child. The JVM never sees TERM, never starts draining, and is SIGKILLed when the grace period ends. The exit code is **137** (128 + 9). A clean SIGTERM exit is **143** (128 + 15).

Check it like this:

```bash
kubectl exec deploy/order-api -- cat /proc/1/cmdline | tr '\0' ' '
# java -jar app.jar  → good
# /bin/sh -c java ...  → shell form, signals are lost
```

If you start through a script, `exec` it. `exec` replaces the shell with the JVM and hands over PID 1.

```sh
#!/bin/sh
exec java $JAVA_OPTS -jar /app/app.jar
```

## 4. The shutdown budget: terminationGracePeriodSeconds

### 4.1 The formula

`terminationGracePeriodSeconds` must cover **preStop + every phase's drain + margin**.

```text
terminationGracePeriodSeconds ≥ preStop + Σ(phase timeouts) + margin
```

preStop 10s, web server drain 20s, worker drain 20s, margin 10s gives **60 seconds**. Size it in the opposite order to intuition: first pick the drain timeout from "how long is our longest request", then pick `preStop` for the path, then add everything up for the grace period.

```text
0s        10s            30s              50s       60s
| preStop |─ web drain ──|─ worker drain ─|─ margin |
          ↑ SIGTERM      ↑ last request   ↑ callback
```

Margin is for more than one thing. Those timeouts are **upper bounds**, and a real drain ends the moment requests finish, so most shutdowns are far quicker than this. The margin covers bean destruction on top, JVM exit (thread cleanup, shutdown hooks), and the kubelet's observation delay.

### 4.2 What happens when you exceed it

- **preStop outlives the grace period** → a 2-second extension, then SIGKILL. The container never even starts draining.
- **The time left after SIGTERM is shorter than the drain** → SIGKILL mid-request. Users see 502/504.
- The symptom shows up as `Last State: Terminated, Reason: Error, Exit Code: 137` in `kubectl describe pod`. But 137 is also OOMKilled, so read `Reason` too. If it says OOMKilled, it is memory, not the budget.

### 4.3 Phase timeouts add up

`spring.lifecycle.timeout-per-shutdown-phase` is not the total shutdown time; it is the timeout for **one phase**. The default is 30 seconds. Split beans across several phases and the worst case multiplies. Two phases of 20 seconds each, plus `preStop` and margin, lands around 60 seconds for the Pod.

```yaml
spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s
```

## 5. Spring Boot's internal shutdown order

### 5.1 Phases run in reverse

`SmartLifecycle` starts from the lowest phase to the highest and stops in the opposite order. **The larger the phase, the earlier it stops.** Beans in the same phase have no guaranteed order.

```mermaid
flowchart TB
  A["K8s: SIGTERM arrives"] --> B["phase 2147483647<br/>plain SmartLifecycle beans stop first"]
  B --> C["phase 2147482623<br/>web server refuses new work, drains in-flight"]
  C --> D["phase 2147481599<br/>web server connector actually stops"]
  D --> E["phase 1073741823<br/>ThreadPoolTaskExecutor · Scheduler stop"]
  E --> F["phase 0<br/>plain Lifecycle components"]
  F --> G["destroy: @PreDestroy, DataSource closed"]
  G --> H["context closes, process exits"]
```

| Phase | What lives there | Source |
|---|---|---|
| `Integer.MAX_VALUE` (2147483647) | default for plain `SmartLifecycle` | `SmartLifecycle.DEFAULT_PHASE` |
| `Integer.MAX_VALUE - 1024` (2147482623) | web server graceful drain | `WebServerApplicationContext.GRACEFUL_SHUTDOWN_PHASE` |
| `Integer.MAX_VALUE - 2048` (2147481599) | web server connector start/stop | `WebServerApplicationContext.START_STOP_LIFECYCLE_PHASE` |
| `Integer.MAX_VALUE / 2` (1073741823) | `ThreadPoolTaskExecutor` · `ThreadPoolTaskScheduler` | `ExecutorConfigurationSupport.DEFAULT_PHASE` (Framework 6.2+) |
| `0` | plain `Lifecycle` that is not `SmartLifecycle` | — |
| negative | your own last-resort cleanup | — |

Three conclusions you can use today:

- **Beans at the default phase stop before the web server.** If an HTTP request depends on such a bean, the bean disappears before the request finishes. A worker that implements `SmartLifecycle` but never sets a phase is exactly this case.
- **The web server drains at `MAX - 1024`.** In Boot 3.x that constant was `WebServerGracefulShutdownLifecycle.SMART_LIFECYCLE_PHASE`; Boot 4.0 moved the name to `WebServerApplicationContext.GRACEFUL_SHUTDOWN_PHASE`. The value is the same.
- **Executors come after the web server.** Framework 6.2 lowered the executor default phase to `MAX / 2`, and Boot 3.4 and later use it. That is why executors are still alive while the web server drains. The ordering is deliberate.

If you want your worker to run "after the web server drain, before the executors close", use something like `Integer.MAX_VALUE - 4096`. Avoid `MAX - 2048`: that is where the web server connector itself stops.

### 5.2 How the web server refuses new requests

Tomcat, Jetty and Reactor Netty close the listening socket **at the network layer** when the drain begins. New connections after that are refused. Requests already being processed run to completion, and idle keep-alive connections are closed. A request that arrives on an existing keep-alive connection afterwards may not be served.

So during the drain the app is "alive but not accepting new connections". The time it stays in that state is `timeout-per-shutdown-phase`.

### 5.3 Why readiness does not prevent the 502

When shutdown begins, `/actuator/health/readiness` flips to `REFUSING_TRAFFIC` and returns 503. By then, two things have already happened: the control plane marked the Pod terminating, and the server socket is closed. The probe gets a connection refused, or a 503 that no longer means anything.

Put simply, **a readiness probe decides whether a new Pod is ready for traffic**; **the control plane is what removes a terminating Pod from traffic.** Trying to do the second job with a probe is too late.

Liveness is the opposite risk. If the liveness group includes shared dependencies such as the database, a brief database blip during a deploy makes the kubelet restart the container, and any request you were draining is cut off.

## 6. What the web server drain does not cover

`server.shutdown=graceful` waits for **HTTP requests** only. Everything else running inside the process is out of scope.

### 6.1 Executor defaults do not wait

For `ThreadPoolTaskExecutor`, `waitForTasksToCompleteOnShutdown` defaults to `false` and `awaitTerminationSeconds` to `0`. On shutdown it **interrupts running tasks and discards the queue.** `@Async`, `@Scheduled`, hand-rolled pollers and batch jobs all land here.

| Configuration | Behavior at shutdown | Good for |
|---|---|---|
| default (wait=false, await=0) | interrupt running tasks, drop queue | work you can lose |
| wait=true, await=0 | run everything in the queue too | short queue, no loss allowed |
| wait=true, await=20s | run everything, wait at most 20s | short queue, guaranteed completion |
| wait=false, await=20s | reject new work, wait up to 20s for running ones | long queue, only running work matters |

JDBC calls do not respond well to interrupts. Giving `awaitTerminationSeconds` alone removes a good share of "died with work in progress" cases. It is still a hard limit, so the real fix is keeping a single unit of work under that limit.

### 6.2 A worker drain pattern

Workers that run their own loop (pollers, consumers) should drain through `SmartLifecycle`. Three rules: stop starting new work, call `callback.run()` when the current work finishes, and call it inside the phase timeout.

```java
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.SmartLifecycle;
import org.springframework.stereotype.Component;

@Component
public class OutboxPoller implements SmartLifecycle {

    /** Below the web server stop (MAX - 2048), above the executors (MAX / 2) */
    static final int PHASE = SmartLifecycle.DEFAULT_PHASE - 4096;

    private static final Logger log = LoggerFactory.getLogger(OutboxPoller.class);

    private final AtomicBoolean running = new AtomicBoolean();
    private final AtomicBoolean draining = new AtomicBoolean();
    private final ScheduledExecutorService poller =
            Executors.newSingleThreadScheduledExecutor(r -> new Thread(r, "outbox-poller"));

    @Override
    public int getPhase() {
        return PHASE;
    }

    @Override
    public boolean isAutoStartup() {
        return true;
    }

    @Override
    public boolean isRunning() {
        return running.get();
    }

    @Override
    public void start() {
        running.set(true);
        poller.scheduleWithFixedDelay(this::pollOnce, 0, 500, TimeUnit.MILLISECONDS);
    }

    private void pollOnce() {
        if (draining.get()) {
            return; // do not start another batch
        }
        try {
            drainBatch(); // at most 100 rows, a few seconds at worst
        } catch (Exception e) {
            log.warn("outbox poll failed", e);
        }
    }

    @Override
    public void stop(Runnable callback) {
        draining.set(true);
        poller.shutdown(); // lets the running task finish
        new Thread(() -> {
            try {
                if (!poller.awaitTermination(20, TimeUnit.SECONDS)) {
                    log.warn("outbox poller did not finish within 20s");
                    poller.shutdownNow();
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } finally {
                running.set(false);
                callback.run(); // without this the next phase never starts
            }
        }, "outbox-poller-stop").start();
    }

    @Override
    public void stop() {
        stop(() -> { });
    }
}
```

If you never call `callback.run()`, Spring waits out the phase timeout, logs a warning and moves on. Every shutdown then takes the full timeout, and the beans after you are delayed too.

### 6.3 DataSource ordering

`stop()` runs before `destroyBeans()`, so **the connection pool is still open during the drain.** Do not close the pool inside your worker's `stop()`. `HikariDataSource` is closed later, in the destroy phase.

`@PreDestroy` runs after all lifecycle stops, in the destroy phase. That is fine for simple cleanup, but if the order relative to the web server drain matters, use `SmartLifecycle`.

## 7. Putting it together

### 7.1 Deployment

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-api
spec:
  replicas: 4
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  minReadySeconds: 5
  template:
    metadata:
      labels:
        app: order-api
    spec:
      terminationGracePeriodSeconds: 60   # preStop 10 + web drain 20 + worker 20 + margin 10
      containers:
        - name: app
          image: registry.example.com/order-api:1.8.3
          ports:
            - containerPort: 8080
          lifecycle:
            preStop:
              exec:
                command: ["/bin/sh", "-c", "sleep 10"]
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: 8080
            periodSeconds: 5
            failureThreshold: 2
          livenessProbe:
            httpGet:
              path: /actuator/health/liveness
              port: 8080
            periodSeconds: 10
            failureThreshold: 3
```

`maxUnavailable: 0` with `maxSurge: 1` makes the rollout wait for a ready new Pod before deleting an old one. `minReadySeconds` adds a short observation window after the new Pod starts taking traffic. Neither prevents 502s directly, but together they stop the deploy from killing an old Pod while the new one is not ready.

### 7.2 application.yaml

```yaml
server:
  shutdown: graceful        # default since Boot 3.4; required on 3.3 and earlier

spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s

management:
  endpoints:
    web:
      exposure:
        include: health
  endpoint:
    health:
      probes:
        enabled: true
      group:
        readiness:
          include: readinessState
```

`probes.enabled` turns on automatically in a Kubernetes environment, but setting it explicitly lets you hit the same paths locally. Leaving the database check out of the readiness group is the default, and the default is the safe choice.

### 7.3 Executor

```java
@Configuration
public class AsyncConfig {

    @Bean
    ThreadPoolTaskExecutor settlementExecutor() {
        ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(8);
        executor.setMaxPoolSize(8);
        executor.setQueueCapacity(50);
        executor.setThreadNamePrefix("settlement-");
        executor.setWaitForTasksToCompleteOnShutdown(false); // reject new work
        executor.setAwaitTerminationSeconds(15);             // wait for running work only
        return executor;
    }
}
```

A short queue of 50 with "wait for running work only". A large queue plus `wait=true` tends to blow past the grace period while it chews through the backlog.

## 8. Verifying that it is really zero

Configuration cannot be verified by reading it. Put load on the service during a rollout and count.

```bash
# 1) start load
hey -z 5m -c 100 https://api.example.com/actuator/health/liveness > /tmp/hey.txt &

# 2) roll the deployment
kubectl rollout restart deploy/order-api
kubectl rollout status deploy/order-api

# 3) look at the status code distribution
grep -A6 'Status code distribution' /tmp/hey.txt
```

Four things to check:

- **Zero 502/504 in the distribution.** It is intermittent, so run 100 concurrent clients for five minutes.
- **The drain shows up in the log.** The gap between `Commencing graceful shutdown` and `Graceful shutdown complete` is the actual drain time.
- **Exit code 143, not 137.** 137 sends you back to the budget or PID 1.
- **A slow in-flight request still ends with 200.** This is the most convincing check.

```bash
# logs from terminating pods
kubectl logs -l app=order-api --timestamps --since=10m \
  | grep -E 'Commencing graceful shutdown|Graceful shutdown complete'

# exit code
kubectl get pod <terminated-pod> -o jsonpath='{.status.containerStatuses[0].lastState.terminated.exitCode}{"\n"}'
```

For the slow request, add an endpoint that takes three seconds, fire a request and delete the Pod right after. If that request returns 200, the drain works.

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://api.example.com/slow &
sleep 1
kubectl delete pod -l app=order-api --wait=false
wait
```

## 9. Troubleshooting by symptom

| Symptom | Likely cause | How to check | Fix |
|---|---|---|---|
| Intermittent 502 during deploys | no `preStop`, or too short | load test with concurrency during a rollout | `preStop` 10–60s, enough grace period |
| A steady share of 502s | `ENTRYPOINT` in shell form | `/proc/1/cmdline` | exec form, or `exec` in the script |
| Always exits 137 | grace period < preStop + drain | `Last State` in `describe` | recompute the budget |
| Shutdown always takes the maximum | callback never called, non-daemon threads | presence of `Graceful shutdown complete` | phase timeout, stop your threads |
| Batch jobs cut off mid-work | executor default interrupts | interrupt traces in logs | wait/await/phase |
| Connection pool errors during shutdown | worker closed the pool early | shutdown order in logs | never close the pool in `stop()` |
| Readiness 503 but traffic keeps coming | endpoint removal is the control plane's job | EndpointSlice state | buy time with `preStop` |
| Keep-alive clients get cut | LB idle timeout > server keep-alive | nginx/ALB logs | align both values |
| Rollouts are painfully slow | 300s deregistration delay plus long `preStop` | deploy duration | delay down to 30–60s |

## 10. Checklist

- [ ] `server.shutdown=graceful` is on (explicit on 3.3 and earlier)
- [ ] `spring.lifecycle.timeout-per-shutdown-phase` is longer than the longest request
- [ ] `terminationGracePeriodSeconds` ≥ preStop + phase timeouts + margin
- [ ] `lifecycle.preStop` exists and fits the traffic path
- [ ] `ENTRYPOINT` uses the exec form (confirmed through `/proc/1/cmdline`)
- [ ] readiness and liveness groups are separate, and liveness has no shared dependencies
- [ ] executor `waitForTasksToCompleteOnShutdown` and `awaitTerminationSeconds` are intentional
- [ ] pollers and consumers drain via `SmartLifecycle`, with a phase below the web server
- [ ] no worker closes the DataSource itself
- [ ] a load test during a rollout shows zero 502s
- [ ] exit code is 143 (137 means budget or PID 1)
- [ ] a slow request still ends with 200 during shutdown

## Wrap-up

- **A Pod termination has two tracks.** The kubelet readies SIGTERM immediately; the control plane removes endpoints asynchronously. `server.shutdown=graceful` waits for neither.
- **`preStop` absorbs the gap.** It is not a way to stop the app; it is a way to buy time for routing to be cleaned up first.
- **PID 1 must receive SIGTERM.** A shell-form `ENTRYPOINT` ends in 137 and never drains.
- **The budget is preStop + drain + margin.** The grace period must exceed both, and phase timeouts are per phase.
- **Spring shuts down in reverse phase order.** Default-phase beans die before the web server; executors die after it. Put workers in between.
- **Executors and pollers do not wait by default.** Drain them yourself with `waitForTasksToCompleteOnShutdown`, `awaitTerminationSeconds` and `SmartLifecycle`.

Zero-downtime deploys are not one setting. They are two clocks brought into agreement, with an explicit reservation for the gap between them. Set a 60-second budget once, and you stop counting 502s at every deploy.

---

Related posts: [Idempotency Keys in Practice](/en/posts/idempotency-key-design/), [The Transactional Outbox Pattern in Practice](/en/posts/transactional-outbox-pattern/), [Distributed Locks in Practice](/en/posts/distributed-lock-design/), [API Rate Limiting in Practice](/en/posts/api-rate-limiting-design/).
