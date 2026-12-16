---
layout: post
title: "Distributed Schedulers in Practice: From @Scheduled Pitfalls to ShedLock, Quartz, and K8s CronJob"
summary: "Three pods ran the 3 a.m. settlement three times. @Scheduled defaults, virtual-thread traps, ShedLock 7, Quartz clustering, K8s CronJob, and idempotency."
image: /img/og/distributed-scheduler-design-en.png
image_alt: "Distributed Schedulers in Practice: From @Scheduled Pitfalls to ShedLock, Quartz, and K8s CronJob"
category: Dev
lang: en
ref: distributed-scheduler-design
permalink: /en/posts/distributed-scheduler-design/
---

<dl class="facts">
  <div><dt>Pool size</dt><dd>1</dd></div>
  <div><dt>Lock at most</dt><dd>10m</dd></div>
  <div><dt>Misfire threshold</dt><dd>60s</dd></div>
  <div><dt>Concurrency</dt><dd class="long">Forbid</dd></div>
</dl>

## "Three pods, and the settlement batch ran three times"

It was 3 a.m. on Monday. One settlement email was supposed to go out; three went out instead. We had just scaled to three pods, and nothing in the code had changed. Each pod still carried the same `@Scheduled(cron = "0 0 3 * * *")`.

`@Scheduled` keeps time only within one application instance. With a single instance there is no problem, but the moment you scale to two or more pods on Kubernetes, the same job runs once per pod. In the opposite case — pods look healthy but a batch never ran — the likely cause is a single default scheduler thread blocked by a slow task, or an exception that was logged and swallowed.

This article covers the following.

1. **`@Scheduled` execution semantics and pitfalls** (Section 1)
2. **Preventing duplicate runs with ShedLock 7** (Section 2)
3. **Quartz JDBC clustering and dynamic schedules** (Section 3)
4. **Kubernetes CronJob** (Section 4)
5. **Comparison table and architecture patterns** (Section 5)
6. **Production checklist** (Section 6)

## 1. `@Scheduled` execution semantics and pitfalls

`@Scheduled` looks simple, but its defaults turn straight into production incidents. Before moving to a distributed setup, here are four pitfalls that show up even on a single instance.

### 1.1 The default pool has one thread

When `@EnableScheduling` is present, Spring Boot auto-configures a `ThreadPoolTaskScheduler`. The default of `spring.task.scheduling.pool.size` is **1**. Every scheduled task shares **one thread**.

```properties
spring.task.scheduling.pool.size=4
```

If task 1 takes 10 minutes, tasks 2 and 3 wait the whole time. Most "this job hasn't run since yesterday" reports come from projects that put several cron methods in one class like this.

The difference between `fixedRate` and `fixedDelay` matters here too.

| Mode | Reference point | When a run falls behind |
|---|---|---|
| `fixedRate` | Previous **start** time + period | Does not skip missed ticks; fires them **back-to-back** as soon as the previous run finishes |
| `fixedDelay` | Previous **end** time + delay | Schedules the next run after the delay. No accumulation |
| `cron` | Calendar time (second, minute, hour…) | Waits for the next tick once the time has passed |

The `fixedRate` burst is a common trap. Take a `fixedRate = 60000` job (every minute) whose actual work takes 5 minutes.

```java
@Scheduled(fixedRate = 60_000)  // every minute
void syncOrders() {
    // actually takes five minutes
}
```

When the first run finishes 5 minutes later, the four missed ticks are **not skipped** — they run one after another. The backlog keeps firing into the next morning. For any job that can take longer than its period, `fixedDelay` (wait after completion) or `cron` is safer.

### 1.2 Turning on virtual threads changes the scheduler

With `spring.threads.virtual.enabled=true` (Java 21+), Boot auto-configures `SimpleAsyncTaskScheduler` as the scheduler for `@Scheduled`. **Pool-related properties such as `spring.task.scheduling.pool.size` are ignored.**

The Framework documentation describes this scheduler as using **a single scheduler thread** but **firing up a new thread for every scheduled task execution**. As a result:

- `cron` and `fixedRate` tasks get a new virtual thread per run. When a slow task falls behind, **executions of the same task can overlap** (the next run starts before the previous one finishes).
- **`fixedDelay` tasks run on the single scheduler thread.** Even two different `fixedDelay` tasks **do not run in parallel**; they run one after another.

This behavior was documented in Spring Framework issue [#31900](https://github.com/spring-projects/spring-framework/issues/31900) (6.1.2 / Boot 3.2.1), and the official documentation recommends `fixedRate` or `cron` in a virtual-thread setup. If you wonder why several `fixedDelay` jobs line up behind each other on a virtual-thread service, this default is the reason. (Virtual threads themselves are covered in [Spring Boot 4 virtual threads](/en/posts/spring-boot-4-virtual-threads/).)

```mermaid
flowchart TD
  A["@Scheduled registered"] --> B{"Trigger mode"}
  B -->|"cron · fixedRate"| C["Scheduler thread delegates each run<br/>with virtual threads, a new thread per run"]
  B -->|"fixedDelay"| D["Wait delay after the previous run ends<br/>next run on the same scheduler thread"]
  C --> E["With pool.size 1, one slow task<br/>starves the rest · fixedRate bursts missed ticks"]
  D --> F["Under virtual threads, fixedDelay tasks share<br/>one scheduler thread and run serially (#31900)"]
```

### 1.3 Exceptions are logged and swallowed

An exception thrown from an `@Scheduled` method is wrapped by Spring's `TaskUtils.LOG_AND_SUPPRESS_ERROR_HANDLER`: it is **logged and swallowed**. If you hand a task straight to a `ScheduledExecutorService`, the first exception cancels its future runs. With `@Scheduled`, the schedule **stays alive and keeps failing quietly**.

You end up with an hourly `NullPointerException` in the logs since three days ago that nobody noticed. That is why **success/failure/duration metrics and failure alerts** are not optional for `@Scheduled`. If failures must surface, catch them inside the task, record a metric, and rethrow — or write the outcome to a separate table or counter.

### 1.4 Cron syntax and time zones

Spring cron has **six fields** (second, minute, hour, day of month, month, day of week). It differs from the five-field UNIX crontab, so don't mix them up. `?` is allowed for day-of-month and day-of-week, and ranges, lists, and steps work (`0 0 9-18 * * MON-FRI`).

```java
@Scheduled(cron = "0 0 3 * * *", zone = "Asia/Seoul")  // 03:00 KST every day
```

If you omit `zone`, the expression is resolved in the **JVM (server) default time zone**. Container images usually run in UTC, so a 03:00 KST schedule actually fires at **noon**. In practice, set `zone = "Asia/Seoul"` explicitly, or keep schedules in UTC and handle the business time zone inside the job. `spring.jackson.time-zone` only affects Jackson serialization; it does not change the scheduler time zone.

In a time zone with daylight saving time, a schedule can be **skipped or run twice** around the transition. Korea (`Asia/Seoul`) has no DST, but for a global service it is more predictable to schedule in UTC and convert at the business date boundary.

## 2. ShedLock — stopping duplicate runs with a distributed lock

When there are multiple instances, **ShedLock** is the smallest change that prevents duplicate execution. As of December 2026 the latest release is **7.12.0** (2026-11-27, Maven Central), and it is tested with Spring Boot 4.x/3.5 and Framework 7.0/6.2 on Java 17+.

### 2.1 ShedLock is not a distributed scheduler

The README says it plainly:

> "if one task is already being executed on one node, execution on other nodes does not wait, it is simply skipped."
> "ShedLock is not and will never be full-fledged scheduler, it's just a lock."

Other nodes **do not wait — they skip**. So:

- It stops the same task from running twice at the same time.
- It does **not coordinate the schedule itself.** A run that arrives while the task is executing simply disappears; there is no compensating run.
- It fits **idempotent tasks that are safe to run repeatedly**. If a crash releases the lock and another node runs the job again, the result must be the same.
- Locks are time-based, and ShedLock assumes **synchronized clocks across nodes**.

ShedLock is a safety net against overlap, not a scheduler that coordinates runs. If you need exactly-once execution guarantees, retries, or execution history, look at Quartz in Section 3, or a distributed scheduler such as db-scheduler or JobRunr.

```mermaid
sequenceDiagram
  participant P1 as Pod 1
  participant P2 as Pod 2
  participant DB as shedlock table
  P1->>DB: UPDATE shedlock SET lock_until = ... WHERE name = ... AND lock_until <= now
  DB-->>P1: 1 row updated
  P2->>DB: same UPDATE attempt
  DB-->>P2: 0 rows updated
  Note over P2: no lock means skip, no waiting
  P1->>P1: run the job, then release the lock
```

### 2.2 Dependencies and basic setup

```xml
<dependency>
    <groupId>net.javacrumbs.shedlock</groupId>
    <artifactId>shedlock-spring</artifactId>
    <version>7.12.0</version>
</dependency>
<dependency>
    <groupId>net.javacrumbs.shedlock</groupId>
    <artifactId>shedlock-provider-jdbc-template</artifactId>
    <version>7.12.0</version>
</dependency>
```

```java
@Configuration
@EnableScheduling
@EnableSchedulerLock(defaultLockAtMostFor = "PT10M")
class SchedulingConfig {

    @Bean
    LockProvider lockProvider(DataSource dataSource) {
        return new JdbcTemplateLockProvider(
            JdbcTemplateLockProvider.Configuration.builder()
                .withJdbcTemplate(new JdbcTemplate(dataSource))
                .usingDbTime()   // use the DB server clock (UTC)
                .build()
        );
    }
}
```

```java
@Component
class SettlementJob {

    @Scheduled(cron = "0 0 3 * * *", zone = "Asia/Seoul")
    @SchedulerLock(name = "settlementJob",
                   lockAtMostFor = "PT10M",
                   lockAtLeastFor = "PT30S")
    void settle() {
        LockAssert.assertLocked();   // fail immediately if run without a lock
        // ...
    }
}
```

With `@EnableScheduling` but **without `@EnableSchedulerLock`**, `@SchedulerLock` silently does nothing — the method just runs. Putting `LockAssert.assertLocked()` on the first line catches this at startup. (In tests you can turn the assertion off with `LockAssert.TestHelper.makeAllAssertsPass(true)`.)

### 2.3 PROXY_METHOD mode and the final/public trap

Since ShedLock 4.0.0, the default Spring integration mode is **`PROXY_METHOD`**: an AOP proxy wraps the scheduled method and takes the lock. It does not collide with `TaskScheduler` instrumentation such as OpenTelemetry, and **the lock applies even when the method is called directly**, bypassing the scheduler.

The flip side: **`final` methods and non-`public` methods are not proxied, so they get no lock.** Keep scheduled methods `public` and non-`final`. In Kotlin, use an `open` class or let the Spring compiler plugin open the class (it does for `@Component` classes). You can switch to the `TaskScheduler` proxy mode (`PROXY_SCHEDULER`), but it is deprecated and does not play well with instrumentation libraries.

### 2.4 lockAtMostFor and lockAtLeastFor

The two parameters have similar names but opposite jobs.

| Parameter | Meaning | If you get it wrong |
|---|---|---|
| `lockAtMostFor` | Hold the lock for **at most** this long. A safety net for a dead node | Shorter than the run: the lock expires before the task ends, and **two nodes run at once** |
| `lockAtLeastFor` | Hold the lock for **at least** this long | Short tasks with large clock skew can execute **more than once** |

As the README puts it, `lockAtMostFor` is a "**safety net in case that the node executing the task dies**", so it must be **much longer** than the maximum normal execution time. For a 15-minute schedule, the documented example pairs `lockAtMostFor = "14m"` with `lockAtLeastFor = "14m"` to guarantee at most one run in fifteen minutes.

If a run lasts longer than `lockAtMostFor`, the lock is released and another node can start the same job. **Do not fix this by inflating the lock.** Split the job, or move the long-running work into a separate batch (for example, [Spring Batch 6](/en/posts/spring-batch-large-scale-design/)).

### 2.5 The table, usingDbTime, and schemas

The JDBC lock provider uses a single `shedlock` table. `name` must be the **primary key**.

```sql
-- PostgreSQL
CREATE TABLE shedlock(
  name       VARCHAR(64)  NOT NULL,
  lock_until TIMESTAMP    NOT NULL,
  locked_at  TIMESTAMP    NOT NULL,
  locked_by  VARCHAR(255) NOT NULL,
  PRIMARY KEY (name)
);
```

- `usingDbTime()` uses the DB server clock in UTC and **avoids clock skew between nodes**. The README "strongly recommends" it and notes that it uses DB-specific SQL to prevent INSERT conflicts. Without it, the application server clock is used.
- Pass a custom schema by dot notation in the table name: `new JdbcTemplateLockProvider(dataSource, "my_schema.shedlock")`. An unqualified name relying on `search_path` can resolve to an unexpected schema depending on the environment.
- **Do not manually DELETE lock rows.** ShedLock caches existing lock rows in memory; a deleted row is not recreated until the app restarts.
- The JDBC provider runs lock operations in a new transaction by default. With a nonstandard transaction manager, pass `withTransactionManager(...)` explicitly.
- For monitoring, add `shedlock-micrometer` and a `MicrometerLockingTaskExecutorListener` bean. It publishes `shedlock.lock.attempts`, `acquired`, `not.acquired`, `execution.duration`, and `execution.active` (tagged `lock.name`). `not.acquired` shows how often a run was skipped because another node held the lock.

## 3. Quartz JDBC cluster — dynamic schedules and failover

The moment you need Quartz is clear: when schedules must be **changed in the database without a code deploy**, when you need admin operations such as pause, resume, or run-now, or when a node dies and another node must pick up the job that was running. As of December 2026 the latest release is **2.5.2** (Maven Central), and Spring Boot 4 integrates it via `spring-boot-starter-quartz`.

### 3.1 Cluster configuration

```properties
spring.quartz.job-store-type=jdbc
spring.quartz.jdbc.initialize-schema=never   # manage the schema with Flyway/Liquibase in production
spring.quartz.properties.org.quartz.scheduler.instanceId=AUTO
spring.quartz.properties.org.quartz.jobStore.class=org.quartz.impl.jdbcjobstore.JobStoreTX
spring.quartz.properties.org.quartz.jobStore.driverDelegateClass=org.quartz.impl.jdbcjobstore.PostgreSQLDelegate
spring.quartz.properties.org.quartz.jobStore.isClustered=true
spring.quartz.properties.org.quartz.jobStore.clusterCheckinInterval=15000
spring.quartz.properties.org.quartz.jobStore.misfireThreshold=60000
```

- `org.quartz.jobStore.isClustered=true` and `org.quartz.scheduler.instanceId=AUTO` assign each node a unique instance ID automatically. Every node in the cluster must use the same `quartz.properties` (the only allowed differences are thread pool size and instanceId).
- **Never connect a non-clustered instance to the same set of tables.** The documentation warns of "serious data corruption" and erratic behavior.
- **Node clocks must be synchronized within one second (NTP).** This is an explicit requirement in the Quartz documentation.
- Keep `spring.quartz.jdbc.initialize-schema=never` in production and manage the schema with a migration tool. Boot's default only initializes the schema for an embedded database.

### 3.2 Locks and throughput — beyond three or four nodes

A Quartz cluster coordinates trigger firing with **row locks in the QRTZ_LOCKS table**. The default SQL is `SELECT * FROM QRTZ_LOCKS WHERE SCHED_NAME = ? AND LOCK_NAME = ? FOR UPDATE`, and acquiring triggers takes a lock on the row named `TRIGGER_ACCESS`. When a trigger is due, **only the node that grabs the lock first** fires it.

Because of this, **the whole cluster serializes on one lock**. The official documentation notes that because the scheduler uses a cluster-wide lock, throughput degrades as you add nodes **beyond about three**, depending on the database. If you have thousands of short jobs, it recommends **partitioning** the schedule across multiple schedulers instead of adding nodes.

Key defaults:

| Setting | Default | Meaning |
|---|---|---|
| `misfireThreshold` | `60000` ms | A trigger must miss its time by more than 60 seconds to count as a misfire |
| `maxMisfiresToHandleAtATime` | `20` | Cap on misfires handled in one pass. A high number can block other triggers from firing |
| `clusterCheckinInterval` | **`7500` ms** (source) | How often a node checks in; affects how fast a dead node is detected |

The 2.5.x documentation table lists `clusterCheckinInterval` as **15000 ms**, but the field default in the 2.5.2 `JobStoreSupport` source is **7500 ms**. Setting the value explicitly in your config file makes the intent visible.

### 3.3 Failover and concurrent execution

Quartz's strength is failover. If a `JobDetail` has **`requestsRecovery` ("requests recovery")** set, then when the node running it dies, a surviving node re-executes the job. Jobs not marked for recovery are simply released until their next trigger time.

To keep the same Job from overlapping with itself, annotate the Job class with **`@DisallowConcurrentExecution`**. Without it, Quartz can run the same Job concurrently when triggers overlap.

In Spring Boot, register jobs with `JobDetail` and `Trigger` beans (`JobBuilder`, `TriggerBuilder`, `CronScheduleBuilder`). The default table prefix is `QRTZ_`; options such as `spring.quartz.overwrite-existing-jobs` and `spring.quartz.wait-for-jobs-to-complete-on-shutdown` are available. The time budget for waiting on running jobs during shutdown connects to [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/).

## 4. Kubernetes CronJob — scheduling outside the app

You can also separate the schedule from the application. A CronJob is `batch/v1` (Stable since 1.21): at the scheduled time it **creates a Job object**, and the Job **creates a Pod**.

```yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: settlement-job
spec:
  schedule: "0 3 * * *"          # K8s cron has 5 fields — no seconds
  timeZone: "Asia/Seoul"          # Stable since 1.27. Defaults to controller node local time
  concurrencyPolicy: Forbid       # skip the new run if the previous Job is still running
  startingDeadlineSeconds: 300
  successfulJobsHistoryLimit: 3
  failedJobsHistoryLimit: 1
  jobTemplate:
    spec:
      backoffLimit: 2
      activeDeadlineSeconds: 3600
      template:
        spec:
          restartPolicy: Never
          terminationGracePeriodSeconds: 60
          containers:
            - name: settlement
              image: registry.example.com/settlement:1.0.0
```

### 4.1 concurrencyPolicy

| Value | Behavior |
|---|---|
| `Allow` (default) | Creates a new Job even if the previous one has not finished |
| `Forbid` | **Skips** the new run if the previous Job is still running |
| `Replace` | **Replaces** the running Job with a new one |

The policy applies **only to Jobs created by the same CronJob**; separate CronJobs do not constrain each other. With `Forbid`, remember that `startingDeadlineSeconds` still applies after the previous run finishes — so a late finish may still let that occurrence run.

### 4.2 startingDeadlineSeconds and missed runs

`startingDeadlineSeconds` sets **how late a missed Job may start**. If omitted, there is no deadline.

- If the value is **less than 10 seconds, the CronJob may not be scheduled at all**, because the CronJob controller checks every **10 seconds**.
- When it is set, the controller counts missed schedules only within the `startingDeadlineSeconds` window.
- If more than **100 schedules** are missed since the last check, the controller records a `TooManyMissedTimes` warning event and starts **only the most recent missed run**. Earlier ones are never started.

```text
too many missed start times. Set or decrease .spec.startingDeadlineSeconds or check clock skew
```

### 4.3 At-least-once and idempotency

The Kubernetes docs say a CronJob creates a Job "approximately once per execution time of its schedule." There are circumstances where **two Jobs are created, or no Job is created**, and the docs state directly: "Jobs that you define should be idempotent."

- With a large or unset `startingDeadlineSeconds` and `concurrencyPolicy: Allow`, Jobs run **at least once**.
- Since v1.32, created Jobs carry the **`batch.kubernetes.io/cronjob-scheduled-timestamp`** annotation (RFC3339). It records the originally scheduled time, useful for audit and logs.
- Bound retries with the Job's `backoffLimit` (default 6) and `activeDeadlineSeconds`.
- `suspend: true` stops future runs. Schedules that fall during suspension count as missed; without `startingDeadlineSeconds`, unsuspending starts the most recent one immediately.
- `successfulJobsHistoryLimit` defaults to 3 and `failedJobsHistoryLimit` to 1.

### 4.4 Pod startup overhead and the termination budget

A CronJob starts a Pod from scratch every time. Just booting the JVM and Spring context takes seconds to tens of seconds. Run a five-second task every minute this way, and the overhead exceeds the work.

- **Frequent (sub-minute), short tasks**: an in-app scheduler (`@Scheduled` + ShedLock) is better.
- **Rare (hourly or daily), heavy tasks that need isolation**: CronJob is better.
- On shutdown, clean up before SIGKILL arrives within `terminationGracePeriodSeconds` (Pod default 30 seconds). Raise it (for example to 60) and align it with the application's graceful shutdown budget ([Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/)).
- Set resource requests/limits and `/actuator/health` probes following [Kubernetes Probes and Resource Limits in Practice](/en/posts/k8s-probes-and-resources-design/).
- For large batches processing hundreds of thousands of records in chunks, let the CronJob wake a **Spring Batch 6** application ([Spring Batch 6 Large-Scale Batch Design](/en/posts/spring-batch-large-scale-design/)).

## 5. Choosing — comparison table and architecture patterns

### 5.1 At a glance

| Approach | Duplicate prevention | Schedule changes | Failover | Best for |
|---|---|---|---|---|
| `@Scheduled` (single instance) | None | Code deploy | None | Local/dev, single-instance service |
| `@Scheduled` + ShedLock | Distributed lock; other nodes **skip** | Code deploy | Next tick (no compensation for missed runs) | Idempotent, infrequent jobs kept in-app |
| Quartz JDBC cluster | DB row lock; only one node fires | **Dynamic, in the DB** | Misfire handling, `requestsRecovery` | Dynamic schedules, admin UI, failover, up to 3–4 nodes |
| db-scheduler · JobRunr | DB lock/queue based | DB or code | Built-in retries and recovery | When you need a lightweight distributed scheduler |
| K8s CronJob | Controller creates one Job (rare duplicates → idempotency required) | Manifest, `kubectl` | Job `backoffLimit`, retries | Isolated batch, heavy or infrequent jobs |
| CronJob + Spring Batch 6 | As above + chunk restart | Manifest | Job restart, Step restart | Large-scale data processing |

```mermaid
flowchart TD
  Q1["Change schedules dynamically<br/>in the database?"] -->|"yes"| QZ["Quartz JDBC cluster<br/>or db-scheduler · JobRunr"]
  Q1 -->|"no"| Q2["Heavy job, or isolate it<br/>in its own Pod?"]
  Q2 -->|"yes"| CJ["K8s CronJob<br/>+ idempotency"]
  Q2 -->|"no"| Q3["Multiple instances and<br/>must prevent duplicate runs?"]
  Q3 -->|"yes"| SL["@Scheduled + ShedLock"]
  Q3 -->|"no"| SC["@Scheduled single instance"]
```

### 5.2 Let the scheduler only wake things up; make the work idempotent

Whatever tool you pick, the safe shape is the same. Assume **triggers can arrive more than once (at-least-once)** and make the execution itself idempotent.

```mermaid
flowchart TD
  T["Trigger<br/>@Scheduled + ShedLock or CronJob"] --> R["Execution record<br/>job_run(job_name, scheduled_for) UNIQUE"]
  R -->|"INSERT succeeds"| B["Actual work<br/>Spring Batch 6 · idempotent processing"]
  R -->|"already exists"| S["Skip · record only"]
  B --> M["Success · failure · duration metrics"]
  B --> H["Send Heartbeat on success"]
  H --> D["Dead Man's Switch<br/>alert when the heartbeat is missing"]
```

- Build an **idempotency key** from a natural key such as the scheduled time or business date (for example `settlement-2026-12-16`). Put `UNIQUE(job_name, scheduled_for)` on the execution table and skip if the row already exists.
- **Let the scheduler only wake things up** and hand the real work to a queue, worker, or batch job; that separates scheduler-node failures from workload.
- Record **success, failure, duration, and skips** as metrics. Because `@Scheduled` swallows exceptions (Section 1.3), failures must not live only in logs.
- **Dead Man's Switch / Heartbeat**: send a signal to an external monitor (or a central health server) on every success, and alert when the signal is missing for the expected interval. The **absence of a signal** — "the job didn't run" — is hard to detect from in-server metrics alone.
- When you use locks, also watch the **lock-not-acquired (skip) count**. ShedLock exposes this as `shedlock.lock.not.acquired`.

## 6. Production checklist

- [ ] Do you know that `spring.task.scheduling.pool.size` defaults to 1, and is no slow task starving the others?
- [ ] Can a `fixedRate` job take longer than its period? If so, did you switch to `fixedDelay` or `cron`?
- [ ] If virtual threads are on, have you accounted for `fixedDelay` jobs serializing on the single scheduler thread?
- [ ] Are `@Scheduled` exceptions that are logged and swallowed backed by metrics and alerts?
- [ ] Is `zone = "Asia/Seoul"` set on crons, and have you remembered that containers run in UTC?
- [ ] In a service with two or more instances, does every `@Scheduled` job have ShedLock (or another coordination mechanism)?
- [ ] Did you remember `@EnableSchedulerLock`, and do you verify it with `LockAssert.assertLocked()`?
- [ ] Is `lockAtMostFor` comfortably longer than the maximum run time? Is `lockAtLeastFor` set for short tasks?
- [ ] Is `usingDbTime()` enabled, and is `name` the primary key of the `shedlock` table?
- [ ] If you use Quartz, are `isClustered=true` and `instanceId=AUTO` set, and are node clocks within one second?
- [ ] Does the CronJob set `concurrencyPolicy`, `startingDeadlineSeconds`, and `timeZone`, with `startingDeadlineSeconds` at 10 seconds or more?
- [ ] Do you have an idempotency key and an execution-record table so duplicate triggers are harmless?
- [ ] Do you have duration, success/failure, and skip metrics plus a Dead Man's Switch (heartbeat) alert?

## Wrapping up

The three settlement emails started with one line: `@Scheduled` is per instance. There are four ways to fix that line, and the requirement tells you which one to pick.

1. **There are pitfalls even on one instance.** Default pool size 1, `fixedRate` bursts, `fixedDelay` serialization under virtual threads, swallowed exceptions, and the UTC time zone.
2. **If you only need to stop duplicates and the job is idempotent, use `@Scheduled` + ShedLock.** Smallest change; other nodes skip.
3. **If schedules must change in the database and failures must recover, use a Quartz JDBC cluster.** Beyond 3–4 nodes, suspect lock contention.
4. **If the job should run isolated outside the app or at large scale, use K8s CronJob (+ Spring Batch 6).** Assume at-least-once and make it idempotent.

Whichever scheduler you choose, the last line of defense is the **idempotency key, the execution record, and the heartbeat alert**.

Related reading: [Distributed Lock Design in Practice](/en/posts/distributed-lock-design/), [Spring Batch 6 Large-Scale Batch Design](/en/posts/spring-batch-large-scale-design/), [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/), [Kubernetes Probes and Resource Limits in Practice](/en/posts/k8s-probes-and-resources-design/), [Spring Boot 4 virtual threads](/en/posts/spring-boot-4-virtual-threads/).
