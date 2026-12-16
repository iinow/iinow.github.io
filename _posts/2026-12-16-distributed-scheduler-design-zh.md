---
layout: post
title: "分布式调度器实战设计：@Scheduled与ShedLock、Quartz、K8s CronJob对比"
summary: "3个Pod把凌晨3点的结算任务跑了3遍——根源是@Scheduled的默认值。从单线程、fixedRate补跑、虚拟线程陷阱，到ShedLock 7、Quartz集群、K8s CronJob与幂等设计，逐一梳理。"
image: /img/og/distributed-scheduler-design-zh.png
image_alt: "分布式调度器实战设计：@Scheduled与ShedLock、Quartz、K8s CronJob对比"
category: 开发
lang: zh
ref: distributed-scheduler-design
permalink: /zh/posts/distributed-scheduler-design/
---

<dl class="facts">
  <div><dt>调度线程</dt><dd>1</dd></div>
  <div><dt>锁最长持有</dt><dd>10m</dd></div>
  <div><dt>misfire阈值</dt><dd>60秒</dd></div>
  <div><dt>并发策略</dt><dd class="long">Forbid</dd></div>
</dl>

## “3个Pod把结算任务跑了3遍”

周一凌晨3点，结算邮件本该只发1封，结果发了3封。刚刚把Pod扩到3个，代码一行没改。每个Pod里都带着同一句 `@Scheduled(cron = "0 0 3 * * *")`。

`@Scheduled` 只在一个应用实例内部守时。单实例时没有问题，但在Kubernetes上一扩到2个以上，同一个任务就会按实例数各跑一遍。反过来，如果Pod都正常、任务却一次都没跑，很可能是默认的单个调度线程被慢任务占住导致其他任务饥饿，或者异常只打了日志就被吞掉了。

本文按下面的顺序整理。

1. **`@Scheduled` 的执行语义与陷阱**（第1章）
2. **用ShedLock 7防止重复执行**（第2章）
3. **Quartz JDBC集群与动态调度**（第3章）
4. **Kubernetes CronJob**（第4章）
5. **选型对比表与架构模式**（第5章）
6. **生产检查清单**（第6章）

## 1. `@Scheduled` 的执行语义与陷阱

`@Scheduled` 看着简单，但它的默认值放到生产就会直接变成事故。在走向分布式之前，先整理四个单实例也会踩到的陷阱。

### 1.1 默认只有一个线程

只要有 `@EnableScheduling`，Spring Boot就会自动配置 `ThreadPoolTaskScheduler`。`spring.task.scheduling.pool.size` 的默认值是 **1**。所有被调度的任务共用 **一个线程**。

```properties
spring.task.scheduling.pool.size=4
```

1号任务耗时10分钟，这10分钟里2号、3号任务就只能排队。把多个cron方法堆在一个类里的项目，出现“某个任务从昨天起就不跑了”，原因大多在此。

`fixedRate` 与 `fixedDelay` 的差别也在这里体现出来。

| 方式 | 基准时刻 | 执行落后时 |
|---|---|---|
| `fixedRate` | 上次执行 **开始** 时刻 + 周期 | 不跳过落后的tick，前一次一结束就 **连续补跑（back-to-back）** |
| `fixedDelay` | 上次执行 **结束** 时刻 + 等待 | 结束后再等一段时间执行下一次。不会累积 |
| `cron` | 日历时刻（秒、分、时…） | 时刻过后等下一个tick |

`fixedRate` 的补跑是常见陷阱。设了1分钟周期的 `fixedRate = 60000`，而任务实际要跑5分钟。

```java
@Scheduled(fixedRate = 60_000)  // 每1分钟
void syncOrders() {
    // 实际耗时5分钟
}
```

第一次执行5分钟后结束，期间落后的4个tick **不会被跳过，而是接连执行**。有时补跑会一直持续到第二天早上。可能比周期还久的任务，用 `fixedDelay`（结束后等待）或 `cron` 更安全。

### 1.2 打开虚拟线程后调度器会变

设置 `spring.threads.virtual.enabled=true`（Java 21+）后，Boot会把 `@Scheduled` 用的调度器自动配置为 `SimpleAsyncTaskScheduler`。此时 `spring.task.scheduling.pool.size` 这类 **与线程池相关的属性会被忽略**。

Framework文档把这个调度器描述为“**只用1个调度线程，但每次执行被调度的任务都会新起一个线程**”。因此：

- `cron`、`fixedRate` 任务每次执行都会新起一个虚拟线程。慢任务的tick堆积时，**同一个任务的执行会互相重叠**（上一次还没结束，下一次就开始了）。
- **`fixedDelay` 任务在单个调度线程上执行**。即使有两个不同的 `fixedDelay` 任务，也 **不会并行，而是按顺序** 执行。

这一行为记录在 Spring Framework 的 issue [#31900](https://github.com/spring-projects/spring-framework/issues/31900)（6.1.2 / Boot 3.2.1）中，官方文档也建议在虚拟线程环境使用 `fixedRate` 或 `cron`。虚拟线程服务里放了多个 `fixedDelay`，却发现“任务怎么排成一列”，就想想这个默认值。（虚拟线程本身的配置见 [Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/)。）

```mermaid
flowchart TD
  A["注册 @Scheduled"] --> B{"执行方式"}
  B -->|"cron · fixedRate"| C["调度线程委派每次执行<br/>虚拟线程下每次执行新起线程"]
  B -->|"fixedDelay"| D["上次结束后等待 delay<br/>同一个调度线程执行下一次"]
  C --> E["pool.size 为1时一个慢任务<br/>就让其余任务饥饿 · fixedRate把落后的tick补跑"]
  D --> F["虚拟线程下仍共用单个调度线程<br/>不同的fixedDelay任务也串行执行 (#31900)"]
```

### 1.3 异常记录日志后被吞掉

`@Scheduled` 方法抛出的异常会被Spring用 `TaskUtils.LOG_AND_SUPPRESS_ERROR_HANDLER` 包住，**打日志后吞掉**。如果直接把任务交给 `ScheduledExecutorService`，第一次异常就会让该任务的后续调度停止；而 `@Scheduled` 则是 **调度仍然活着，却一直悄悄失败**。

于是会出现3天来每小时往日志里打一个 `NullPointerException`，却没人发现的情况。所以 `@Scheduled` 的 **成功、失败、耗时指标和失败告警** 不是可选项，而是基本项。如果必须让失败暴露出来，就在任务内捕获异常、记录指标后重新抛出，或者把执行结果写到单独的表或计数器里。

### 1.4 cron写法与时区

Spring的cron有 **6个字段**（秒 分 时 日 月 星期），与UNIX crontab的5字段不同，不要混淆。日、星期可以写 `?`，并支持范围、列表和步长（`0 0 9-18 * * MON-FRI`）。

```java
@Scheduled(cron = "0 0 3 * * *", zone = "Asia/Seoul")  // 每天 03:00 KST
```

省略 `zone` 时，按 **JVM（服务器）的默认时区** 解析。容器镜像通常运行在UTC，于是按KST写的03:00实际上会在 **中午12点** 跑。生产上建议显式写 `zone = "Asia/Seoul"`，或者调度用UTC、在任务内部处理业务时区。配置文件里的 `spring.jackson.time-zone` 只影响Jackson序列化，不会改变调度器时区。

在有夏令时（DST）的地区，切换时刻的调度可能被 **跳过，或者同一时刻执行两次**。韩国（`Asia/Seoul`）没有DST，但面向全球的服务用UTC调度、在业务日期边界再转换，会更可预测。

## 2. ShedLock — 用分布式锁防止重复执行

多实例时，改动最小又能防住重复执行的办法是 **ShedLock**。截至2026年12月最新版本是 **7.12.0**（2026-11-27，Maven Central），在Java 17以上与 Spring Boot 4.x/3.5、Framework 7.0/6.2 一起测试过。

### 2.1 ShedLock不是分布式调度器

README的第一句话就是要点。

> “if one task is already being executed on one node, execution on other nodes does not wait, it is simply skipped.”
> “ShedLock is not and will never be full-fledged scheduler, it's just a lock.”

其他节点 **不等待，直接跳过（skip）**。因此：

- 它能阻止同一个任务同时跑两次。
- 但它 **不协调调度本身**。任务执行期间到来的那次运行直接消失，也没有补偿执行。
- 适合 **重复执行也安全的（幂等）任务**。执行中崩溃导致锁释放、别的节点再跑一遍，结果也必须相同。
- 锁基于时间，并假设 **节点之间的时钟已同步**。

ShedLock不是协调执行的调度器，而是防止重叠的安全网。如果需要严格的一次执行保证、重试或执行历史，就该看第3章的Quartz，或者 db-scheduler、JobRunr 这类分布式调度器。

```mermaid
sequenceDiagram
  participant P1 as Pod 1
  participant P2 as Pod 2
  participant DB as shedlock 表
  P1->>DB: UPDATE shedlock SET lock_until = ... WHERE name = ... AND lock_until <= now
  DB-->>P1: 1 row updated
  P2->>DB: 尝试同样的 UPDATE
  DB-->>P2: 0 rows updated
  Note over P2: 拿不到锁就跳过，不等待
  P1->>P1: 执行任务后释放锁
```

### 2.2 依赖与基本配置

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
                .usingDbTime()   // 使用数据库服务器时间（UTC）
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
        LockAssert.assertLocked();   // 没有锁就立即失败
        // ...
    }
}
```

只写了 `@EnableScheduling` 而 **忘掉 `@EnableSchedulerLock`** 时，`@SchedulerLock` 会悄无声息地不起作用，方法照常执行。把 `LockAssert.assertLocked()` 放在方法第一行，就能在启动时抓住这个错误（测试里可用 `LockAssert.TestHelper.makeAllAssertsPass(true)` 关掉断言）。

### 2.3 PROXY_METHOD模式与 final、public 陷阱

从 ShedLock 4.0.0 起，Spring集成的默认模式是 **`PROXY_METHOD`**：用AOP代理包住被调度的方法来加锁。好处是不会与 OpenTelemetry 等框架对 `TaskScheduler` 的埋点冲突，而且 **不经过调度器、直接调用方法时锁也生效**。

代价是 **`final` 方法和非 `public` 方法不会被代理，也就没有锁**。调度方法要保持 `public` 且非 `final`。如果用Kotlin，需要 `open` 类或 Spring 编译器插件的 open 处理（带 `@Component` 的类）。可以切到 `TaskScheduler` 代理模式（`PROXY_SCHEDULER`），但它已废弃，和埋点库也配合不好。

### 2.4 lockAtMostFor与lockAtLeastFor

两个参数名字很像，作用却相反。

| 参数 | 含义 | 设错的后果 |
|---|---|---|
| `lockAtMostFor` | 锁 **最多** 持有这么久。节点宕机时的安全网 | 比执行时间短，任务还没结束锁就过期，**两个节点同时执行** |
| `lockAtLeastFor` | 锁 **最少** 持有这么久 | 任务很短且节点时钟偏差大时，可能 **重复执行** |

就像README说的，`lockAtMostFor` 是“**为了节点宕机准备的安全网**”，所以要比正常最大执行时间长 **得多**。15分钟周期的任务，官方示例用 `lockAtMostFor = "14m"` 与 `lockAtLeastFor = "14m"` 配对，保证“15分钟最多一次”。

如果执行时间超过了 `lockAtMostFor`，锁会释放，别的节点就能重新开始同一个任务。**不要靠拉长锁时间来解决**，应该拆分任务，或者把耗时长的处理移到单独的批处理（例如 [Spring Batch 6](/zh/posts/spring-batch-large-scale-design/)）。

### 2.5 表、usingDbTime 与 schema

JDBC锁提供者只用一张 `shedlock` 表。`name` 必须是 **主键**。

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

- `usingDbTime()` 用数据库服务器的UTC时钟，**避开节点之间的时钟偏差**。README“强烈推荐”它，并说明它使用数据库引擎特定的SQL来避免INSERT冲突。不加这个选项就用应用服务器的时钟。
- 自定义schema通过表名的点号写法传入：`new JdbcTemplateLockProvider(dataSource, "my_schema.shedlock")`。依赖 `search_path` 的不带限定名会随部署环境落到别的schema上。
- **不要手动DELETE锁行。** ShedLock会把已有的锁行缓存在内存里，删掉之后在应用重启前不会再建。
- JDBC提供者默认在新的独立事务里执行锁操作。如果用非标准的transaction manager，要显式传 `withTransactionManager(...)`。
- 监控可加 `shedlock-micrometer` 和 `MicrometerLockingTaskExecutorListener` bean，输出 `shedlock.lock.attempts`、`acquired`、`not.acquired`、`execution.duration`、`execution.active`（标签 `lock.name`）。被别的节点占着而跳过的次数就是 `not.acquired`。

## 3. Quartz JDBC集群 — 动态调度与故障恢复

需要Quartz的场景很明确：要 **不改代码、直接从数据库改调度**，需要暂停、恢复、立即执行等管理功能，或者节点宕机后由别的节点把正在跑的任务接着做完。截至2026年12月最新版本是 **2.5.2**（Maven Central），Spring Boot 4 通过 `spring-boot-starter-quartz` 集成。

### 3.1 集群配置

```properties
spring.quartz.job-store-type=jdbc
spring.quartz.jdbc.initialize-schema=never   # 生产用Flyway/Liquibase管理
spring.quartz.properties.org.quartz.scheduler.instanceId=AUTO
spring.quartz.properties.org.quartz.jobStore.class=org.quartz.impl.jdbcjobstore.JobStoreTX
spring.quartz.properties.org.quartz.jobStore.driverDelegateClass=org.quartz.impl.jdbcjobstore.PostgreSQLDelegate
spring.quartz.properties.org.quartz.jobStore.isClustered=true
spring.quartz.properties.org.quartz.jobStore.clusterCheckinInterval=15000
spring.quartz.properties.org.quartz.jobStore.misfireThreshold=60000
```

- `org.quartz.jobStore.isClustered=true` 与 `org.quartz.scheduler.instanceId=AUTO` 会自动给每个节点分配唯一的实例ID。集群中所有节点必须使用同一份 `quartz.properties`（允许不同的只有线程池大小和 instanceId）。
- **绝不能把非集群实例连到同一套表上。** 文档警告会出现“严重的数据损坏”和异常行为。
- **节点之间的时钟要在1秒以内同步（NTP）**，这是Quartz文档的明确要求。
- 生产上把 `spring.quartz.jdbc.initialize-schema=never`，用迁移工具管理表结构。Boot默认只对嵌入式数据库初始化schema。

### 3.2 锁与吞吐量 — 超过三四台之后

Quartz集群靠 **QRTZ_LOCKS表的行锁** 协调触发器的执行。默认SQL是 `SELECT * FROM QRTZ_LOCKS WHERE SCHED_NAME = ? AND LOCK_NAME = ? FOR UPDATE`，获取触发器时锁住 `TRIGGER_ACCESS` 这一行。到了触发时刻，**只有最先抢到锁的那一个节点** 执行。

由于这个结构，**整个集群被一把锁串行化**。官方文档指出，因为使用集群范围的锁，节点 **超过大约3台** 以后，吞吐量会随数据库能力而下降。如果有数千个短任务，建议不要加节点，而是把调度器 **分区** 成多个。

主要默认值如下。

| 配置 | 默认值 | 含义 |
|---|---|---|
| `misfireThreshold` | `60000` ms | 错过执行时刻超过60秒才算misfire |
| `maxMisfiresToHandleAtATime` | `20` | 一次处理的misfire上限。设太大会阻塞其他触发器的执行 |
| `clusterCheckinInterval` | **`7500` ms**（源码） | 向其他节点签到的周期。影响发现宕机节点的速度 |

`clusterCheckinInterval` 在 2.5.x 文档的配置表里写的是 **15000ms**，但 2.5.2 `JobStoreSupport` 源码里的字段默认值是 **7500ms**。在配置文件中显式写出数值，能让意图更清楚。

### 3.3 故障恢复与并发执行

Quartz的强项是故障恢复。给 `JobDetail` 打开 **`requestsRecovery`（requests recovery）** 后，执行中的节点宕机，剩余节点会把该任务接着重跑一遍。不需要恢复的任务则只是释放，等到下一个触发时刻。

要防止同一个Job重叠执行，给Job类加 **`@DisallowConcurrentExecution`**。没有它，触发器重叠时Quartz可能同时运行同一个Job。

在Spring Boot里用 `JobDetail` bean 和 `Trigger` bean（`JobBuilder`、`TriggerBuilder`、`CronScheduleBuilder`）注册任务。默认表前缀是 `QRTZ_`，还有 `spring.quartz.overwrite-existing-jobs`、`spring.quartz.wait-for-jobs-to-complete-on-shutdown` 等选项。停机时等待运行中Job的时间预算与 [Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/) 相关。

## 4. Kubernetes CronJob — 在应用之外调度

也可以把调度从应用里拆出去。CronJob 是 `batch/v1`（1.21起Stable），到点 **创建一个Job对象**，再由Job **创建Pod**。

```yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: settlement-job
spec:
  schedule: "0 3 * * *"          # K8s的cron是5字段 — 没有秒
  timeZone: "Asia/Seoul"          # 1.27起Stable。省略时用控制器节点本地时区
  concurrencyPolicy: Forbid       # 上一个Job没结束就跳过新执行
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

| 值 | 行为 |
|---|---|
| `Allow`（默认） | 即使上一个Job还没结束，也创建新Job |
| `Forbid` | 上一个Job仍在运行，就 **跳过** 新执行 |
| `Replace` | **替换** 上一个Job，重新开始 |

该策略 **只作用于同一个CronJob创建的Job**，不同CronJob之间没有约束。用 `Forbid` 时要注意，上一次执行结束后 `startingDeadlineSeconds` 仍然生效，所以结束得晚时那一轮仍可能被执行。

### 4.2 startingDeadlineSeconds与错过的执行

`startingDeadlineSeconds` 规定错过调度时刻后 **最晚可以延迟多久启动**。省略则没有期限。

- 该值 **小于10秒时，可能根本不会被调度**，因为CronJob控制器每 **10秒** 才检查一次。
- 设置该值后，控制器只统计 `startingDeadlineSeconds` 窗口内错过的次数。
- 自上次检查以来错过 **超过100次**，会记录 `TooManyMissedTimes` 警告事件，并且 **只执行最近错过的那一次**，更早的不会再跑。

```text
too many missed start times. Set or decrease .spec.startingDeadlineSeconds or check clock skew
```

### 4.3 at-least-once与幂等性

Kubernetes文档说CronJob“大约在每个调度时刻创建一次Job”。存在 **创建两个Job、或者一个都没创建** 的情况，文档也直接写着“Jobs that you define should be idempotent”。

- `startingDeadlineSeconds` 很大或未设置且 `concurrencyPolicy: Allow` 时，会 **至少执行一次（at least once）**。
- 从 v1.32 起，创建的Job会带上 **`batch.kubernetes.io/cronjob-scheduled-timestamp`** 注解（RFC3339），记录原本的调度时刻，可用于审计和日志。
- 重试用Job的 `backoffLimit`（默认6）和 `activeDeadlineSeconds` 限制。
- `suspend: true` 停止后续执行。暂停期间到点的调度算作错过；没有 `startingDeadlineSeconds` 时，解除暂停后立即执行最近的一次。
- `successfulJobsHistoryLimit` 默认3，`failedJobsHistoryLimit` 默认1。

### 4.4 Pod启动开销与终止预算

CronJob每次都从头启动Pod。光JVM和Spring上下文启动就要数秒到数十秒；一个5秒的任务每分钟跑一次，开销比工作本身还大。

- **频繁（1分钟以内）、短小的任务**：应用内调度器（`@Scheduled` + ShedLock）更合适。
- **低频（按小时、按天）且繁重的任务、需要独立隔离的任务**：CronJob更合适。
- 停机时要在 `terminationGracePeriodSeconds`（Pod默认30秒）内、SIGKILL到来之前清理完。可像 `terminationGracePeriodSeconds: 60` 那样拉长，与应用 graceful shutdown 预算对齐（[Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)）。
- 资源 request、limit 与 `/actuator/health` 探针按 [Kubernetes Probe与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/) 来定。
- 处理几十万条记录的大批量任务，让CronJob唤醒 **Spring Batch 6** 应用来跑（[Spring Batch 6 大批量批处理实战设计](/zh/posts/spring-batch-large-scale-design/)）。

## 5. 选型 — 对比表与架构模式

### 5.1 一目了然

| 方式 | 防止重复执行 | 修改调度 | 故障恢复 | 适合场景 |
|---|---|---|---|---|
| `@Scheduled`（单实例） | 无 | 发版 | 无 | 本地、开发、只有1台的服务 |
| `@Scheduled` + ShedLock | 分布式锁，其他节点 **skip** | 发版 | 下一个tick（不补偿错过的那次） | 幂等、低频的任务，留在应用内 |
| Quartz JDBC集群 | DB行锁，只有一个节点执行 | **数据库内动态修改** | misfire处理、`requestsRecovery` | 动态调度、管理UI、故障恢复，节点3~4台以内 |
| db-scheduler · JobRunr | 基于DB锁、队列 | DB、代码 | 内置重试与恢复 | 需要轻量分布式调度器时 |
| K8s CronJob | 控制器创建一个Job（偶尔重复 → 必须幂等） | 清单、`kubectl` | Job `backoffLimit`、重试 | 隔离的批处理、繁重或低频任务 |
| CronJob + Spring Batch 6 | 同上 + 分块重启 | 清单 | Job重启、Step重启 | 大数据量处理 |

```mermaid
flowchart TD
  Q1["需要从数据库动态<br/>修改调度吗?"] -->|"是"| QZ["Quartz JDBC集群<br/>或 db-scheduler · JobRunr"]
  Q1 -->|"否"| Q2["任务繁重，或需要<br/>在独立Pod中隔离吗?"]
  Q2 -->|"是"| CJ["K8s CronJob<br/>+ 幂等性保证"]
  Q2 -->|"否"| Q3["多实例下需要<br/>防止重复执行吗?"]
  Q3 -->|"是"| SL["@Scheduled + ShedLock"]
  Q3 -->|"否"| SC["@Scheduled 单实例"]
```

### 5.2 调度器只负责唤醒，实际工作保持幂等

无论选哪种工具，安全的形态都一样：假设 **触发器会多次到达（at-least-once）**，把执行本身做成幂等。

```mermaid
flowchart LR
  T["触发器<br/>@Scheduled + ShedLock 或 CronJob"] --> R["执行记录<br/>job_run(job_name, scheduled_for) UNIQUE"]
  R -->|"INSERT 成功"| B["实际工作<br/>Spring Batch 6 · 幂等处理"]
  R -->|"已存在"| S["跳过 · 只留记录"]
  B --> M["成功 · 失败 · 耗时指标"]
  B --> H["成功时发送 Heartbeat"]
  H --> D["Dead Man's Switch<br/>没有心跳就告警"]
```

- **幂等键** 用调度时刻或业务日期这类自然键来构造（例如 `settlement-2026-12-16`）。在执行记录表上加 `UNIQUE(job_name, scheduled_for)`，已存在就跳过。
- **调度器只负责唤醒**，实际处理交给队列、Worker或批处理，就能把调度节点的故障与工作负载分开。
- 把 **成功、失败、耗时、跳过** 记成指标。`@Scheduled` 会吞掉异常（1.3节），所以失败不能只留在日志里。
- **Dead Man's Switch / Heartbeat**：每次成功都向外部监控（或中央健康服务）发一个信号，规定时间内没有信号就告警。“任务没跑”这种 **缺席的信号**，只靠服务器内部指标很难发现。
- 用了锁的话，也把 **拿锁失败（skip）次数** 纳入指标。ShedLock 里就是 `shedlock.lock.not.acquired`。

## 6. 生产检查清单

- [ ] 知道 `spring.task.scheduling.pool.size` 默认是1吗？有没有让一个慢任务把其他任务饿着？
- [ ] `fixedRate` 任务有可能跑得比周期还久吗？如果是，改成 `fixedDelay` 或 `cron` 了吗？
- [ ] 如果开了虚拟线程，知道 `fixedDelay` 任务会在单个调度线程上串行执行吗？
- [ ] `@Scheduled` 的异常记录日志后会被吞掉，这一点用指标和告警补上了吗？
- [ ] cron 里写了 `zone = "Asia/Seoul"` 吗？有没有忘了容器跑在UTC？
- [ ] 两个以上实例的服务里，`@Scheduled` 任务加上 ShedLock（或其他协调机制）了吗？
- [ ] 没漏掉 `@EnableSchedulerLock` 吗？用 `LockAssert.assertLocked()` 验证了吗？
- [ ] `lockAtMostFor` 比最大执行时间足够长吗？给短任务设了 `lockAtLeastFor` 吗？
- [ ] 打开 `usingDbTime()` 了吗？`shedlock` 表的 `name` 是主键吗？
- [ ] 用Quartz的话，配了 `isClustered=true`、`instanceId=AUTO`，节点时钟在1秒以内吗？
- [ ] CronJob 写明了 `concurrencyPolicy`、`startingDeadlineSeconds`、`timeZone` 吗？`startingDeadlineSeconds` 在10秒以上吗？
- [ ] 为了让触发器重复也安全，设了幂等键和执行记录表吗？
- [ ] 有耗时、成功/失败、skip 次数的指标和 Dead Man's Switch（心跳）告警吗？

## 总结

开头的3封结算邮件，始于 `@Scheduled` 是按实例计的这一行。修这一行有四种办法，选哪种取决于需求。

1. **单实例也有陷阱。** 线程默认1、`fixedRate` 补跑、虚拟线程下 `fixedDelay` 串行、被吞掉的异常、UTC时区。
2. **只要防重复且任务幂等，就用 `@Scheduled` + ShedLock。** 改动最小，其他节点 skip。
3. **要在数据库改调度、需要故障恢复，就用 Quartz JDBC集群。** 超过3~4台节点就要怀疑锁竞争。
4. **要在应用外隔离运行或数据量大，就用 K8s CronJob（+ Spring Batch 6）。** 以 at-least-once 为前提做成幂等。

无论换成哪种调度器，最后一道防线都是 **幂等键、执行记录，以及心跳告警**。

相关阅读：[分布式锁实战设计](/zh/posts/distributed-lock-design/)、[Spring Batch 6 大批量批处理实战设计](/zh/posts/spring-batch-large-scale-design/)、[Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)、[Kubernetes Probe与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/)、[Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/)。
