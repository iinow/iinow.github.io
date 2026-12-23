---
layout: post
title: "Temporal 与 Durable Execution 实战设计：确定性、Saga 回滚、Worker Versioning 与 Spring Boot 4"
summary: "基于 Temporal Server v1.33 与 Java SDK 1.42，梳理确定性、Replay、Activity 重试与 Saga 补偿、Worker Versioning 与补丁、Continue-As-New、Spring Boot 4 集成与重放测试。"
image: /img/og/temporal-durable-execution-spring-boot-design-zh.png
image_alt: "Temporal 与 Durable Execution 实战设计：确定性、Saga 回滚、Worker Versioning 与 Spring Boot 4"
category: 开发
lang: zh
ref: temporal-durable-execution-spring-boot-design
permalink: /zh/posts/temporal-durable-execution-spring-boot-design/
---

<dl class="facts">
  <div><dt>服务器</dt><dd class="long">v1.33.0</dd></div>
  <div><dt>Java SDK</dt><dd class="long">v1.42.0</dd></div>
  <div><dt>版本管理</dt><dd class="long">PINNED</dd></div>
  <div><dt>启动器</dt><dd class="long">Boot 4</dd></div>
</dl>

Temporal 是一个 Durable Execution 平台：你仍然像写普通 Java 方法一样写 Workflow 代码，而它把执行过程记录到只追加的 **Event History** 中，让流程在故障之后能接着执行。核心很简单：把外部 API、数据库、LLM 调用这类非确定性工作推到 **Activity** 里，**Workflow** 只描述“按什么顺序做什么”。Worker 挂掉后，另一个 Worker 会从头重放（Replay）Event History 来恢复状态，再从已记录的位置之后继续真正的工作。因此，**确定性**——同样的输入必须按同样的顺序产生同样的 Command——是整个模型的中心。

截至 2026 年 12 月，最新稳定版是 Temporal Server `v1.33.0`（2026-12-17）和 Temporal Java SDK `v1.42.0`（2026-12-08）。Worker Versioning 于 2026 年 3 月 30 日 GA，Upgrade on Continue-As-New 同日进入 Public Preview。Java SDK 1.42 带来一项 Breaking Change：把 Spring AI 集成模块移出了 BOM；`temporal-spring-boot-starter` 同时支持 Spring Boot 2.x、3.x 和 4.x。

本文从六个方面梳理上线前必须确定的设计。

1. Durable Execution 原理与 Temporal Server 1.33 / Java SDK 1.42 的变化
2. 确定性规则、Replay 机制与 `Workflow.getVersion()` 补丁
3. Activity 超时、重试与 Saga 补偿模式
4. Worker Versioning（GA）、发布策略与版本管理判断指南
5. 长时运行 Workflow——Event History 上限、Continue-As-New、Signal/Update/Query、Upgrade on Continue-As-New
6. Spring Boot 4 集成、`WorkflowReplayer` 测试与运维检查清单

## 1. Durable Execution 原理与 2026 年 12 月的版本格局

### 1.1 通过重放 Event History 恢复状态

Temporal 不会在别处另存 Workflow 的运行状态。Workflow 代码的局部变量就是状态，而产生这些状态的命令和结果按顺序写入 Event History。Worker 拿到 Workflow Task 后，SDK 会从头重放完整的 Event History：重新执行代码，把记录下来的 Activity 结果、定时器到期和 Signal 原样注入，恢复局部变量。只有追上最新事件之后，它才真正执行新代码，并把产生的 Command 返回给服务器。

在 Java SDK 中，每个 Workflow 执行的代码都运行在一把全局锁保护的单线程上，因此不需要 `synchronized` 或 `ConcurrentHashMap` 来保证顺序。代价是：要用 `Workflow.sleep()` 而不是 `Thread.sleep()`，用 `Async.function()` 而不是 `CompletableFuture`，获取当前时间和随机数也要用 `Workflow` 提供的 API。

```mermaid
flowchart TD
  C["客户端<br/>启动 Workflow"] --> S["Temporal Server<br/>在 Event History 记录命令"]
  S --> T["Task Queue"]
  T --> W["Worker<br/>重放 Event History"]
  W -->|"新的 Command"| S
  W -->|"Activity Task"| A["Activity Worker<br/>HTTP · DB · LLM 调用"]
  A -->|"结果 · 失败 · 重试"| S
  W -->|"完成"| R["最终结果"]
```

### 1.2 Temporal Server v1.33.0 — Visibility 模式与遗留清理

v1.33.0 于 2026 年 12 月 17 日发布。升级前必须**先升级 Visibility 模式**。MySQL 和 PostgreSQL 的 Visibility 模式为 `v1.15`，Elasticsearch 映射为 `v15`，这次更新会加入内置搜索属性 `TemporalPriorityKey` 和 `TemporalFairnessKey`。

| 组件 | 版本 | 日期 | 本文关注点 |
|---|---|---|---|
| Temporal Server | `v1.33.0` | 2026-12-17 | 需先升级 Visibility 模式 v1.15 与 ES 映射 v15 |
| Temporal Server 补丁 | `v1.32.4` | 2026-12-18 | 1.32 分支的内部 Frontend HTTP TLS 与 Go/x-net 安全修复 |
| Temporal Java SDK | `v1.42.0` | 2026-12-08 | Spring AI 移出 BOM；Spring Boot 自动配置 `ActivityClient`、`NexusClient` |
| Worker Versioning | GA | 2026-03-30 | Upgrade on Continue-As-New 为 Public Preview |
| `temporal-spring-boot-starter` | `1.42.0` | 2026-12-08 | 支持 Spring Boot 2.x、3.x、4.x |

v1.33 中影响生产的变化如下。

- **Visibility 查询**：Datetime 值可以写相对时间，例如 `NOW() - '1h30m'`。单位区分大小写，可组合 `ns`、`us`（或 `µs`）、`ms`、`s`、`m`、`h`、`d`。旧的 Visibility 查询转换器已移除，因此要删掉 `system.visibilityEnableUnifiedQueryConverter` 覆盖项。`system.visibilityAllowList` 默认值改为 `false`，Elasticsearch 中存列表的搜索属性必须用 `KeywordList`。
- **遗留 Worker Versioning**：旧的 Build ID Compatibility 与 Versioning Rules API 在 v1.33 仍以 opt-in 形式保留，计划在 v1.34 移除。用 `deprecated_worker_versioning_poll` 指标找出仍在运行的旧轮询器，准备好后用 `frontend.blockOldVersioningPollers` 拒绝它们。
- **Poller 自动扩缩默认值**：`matching.useSignalsV2ForPollerScaling` 由 `false` → `true`，`pollerScalingTaskAddToDispatchRatio` 由 `1.2` → `1.05`，`pollerScalingWaitTime` 由 `1s` → `5s`，`enablePollerScalingDecisionMetrics` 由 `false` → `true`。自动注册仍需通过 `frontend.pollerAutoscalingAutoEnroll` 开启。
- **移除 Classic matcher**：需要删除 `matching.useNewMatcher`、`matching.autoEnableV2`、`matching.syncMatchWaitDuration`、`matching.minTaskThrottlingBurstSize` 覆盖项；公平性用 `matching.enableFairness` 配置。
- **Nexus**：Standalone Nexus Operation 进入 Public Preview（`nexusoperation.enableStandalone` 默认开启）；把 Workflow 调度的 Nexus Operation 放到 CHASM 后端后，单个 Workflow 的并发上限从 30 提高到 2,000（通过 `nexusoperation.enableChasmWorkflowOperations` 和 Namespace 级 rollout 比例开启）。
- **其他**：内部 Frontend HTTP 端口改为遵循 internode TLS 配置（同一修复也回移植到 v1.32.4）。PostgreSQL Unix 套接字使用 `connectAddr: '@'` 时，需要把套接字目录填到 `connectAttributes.host`。从 1.34 开始，`temporalio/admin-tools` 镜像里的 CLI 不再内置 dev 服务器，`temporal server start-dev` 将无法使用。

### 1.3 Java SDK v1.42.0 — 升级前要看的 Breaking Change

Java SDK `v1.42.0` 于 2026 年 12 月 8 日发布，最显眼的是 Spring AI 模块拆分和拦截器签名变化。

- **Spring AI 集成拆分**：在 1.41.0、1.41.1 的 relocation POM 之后，`io.temporal:temporal-spring-ai` 在 1.42.0 的 SDK BOM 中被移除。需要显式声明独立模块 `io.temporal:spring-ai` 及其版本。该独立版本要求 Java 17+、Spring AI 2、Spring Boot 4.2+、Temporal Java SDK 1.40.0+。Spring AI 1 / Spring Boot 3 应用在迁移前应固定 `io.temporal:temporal-spring-ai:1.40.x`。旧模块产生的 Spring AI Workflow History 与新模块不兼容，不能相互 replay，因此要么结束已有执行，要么把它们放到单独的 Worker Deployment Version 上。
- **`WorkflowOutboundCallsInterceptor` 签名变化**：新增 `getVersion(..., GetVersionOptions)`、`upsertTypedSearchAttributes(..., UpsertSearchAttributesOptions)`、`upsertMemo(Map, UpsertMemoOptions)` 方法。手写实现必须补上这些方法，继承 `WorkflowOutboundCallsInterceptorBase` 更省事。
- **实验性 `@TemporalOperation` 处理器**：现在只接受 `(TemporalNexusClient, input)`。`TemporalOperationStartContext` 和 `TemporalOperationCancelContext` 已移除，请求 ID 与取消令牌改从 `Nexus.getOperationContext().getInfo()` 读取。
- **Prometheus RPC 指标**：新增 `worker_commands` 标签，序列标识随之变化。固定了精确标签集的查询和告警需要调整。
- **新增**：Spring Boot 会为 root 和 non-root Namespace 自动配置 `ActivityClient`，并为 root 及各配置的 non-root Namespace 提供 `NexusClient` 单例 Bean（含按 Namespace 的 DataConverter 与 `TemporalOptionsCustomizer<NexusClientOptions.Builder>`）。root 客户端会自动注册 `NexusClientInterceptor`。实验性 Event Groups（`Workflow.newEventGroup`、`EventGroup.run`、`addEventGroups`）也在本版加入。
- **依赖**：gRPC Java 从 1.76.0 升级到 1.86.0。内置 BoringSSL 在 TLS 1.3 中优先使用混合后量子密钥交换 `X25519MLKEM768`，但这并不等于后量子证书认证。Cloud API 绑定为 v0.27.0。
- **修复**：内部 worker-command worker 的指标默认排除（设置 `TEMPORAL_ENABLE_WORKER_COMMAND_METRICS=true` 才包含）；客户端请求指标始终带 `update_name` 标签，解决了 Prometheus 标签冲突；Spring Boot 的 `TemporalOptionsCustomizer` Bean 按与注入列表相同的顺序（`Ordered`、`@Order`）应用。

{: .note}
Spring Boot 4 支持并非 1.42 才加入，而是在 2026 年 3 月 26 日的 PR #2787 中落地，当时只是修正了 Spring 4 中 metrics、tracing 自动配置的类名，没有代码改动。到 1.42 为止，starter 同时支持 Boot 2.x、3.x 和 4.x。

## 2. 确定性与 Replay — 规则、违规症状与补丁

### 2.1 Replay 如何重建状态

Workflow Task 到达 Worker 时，SDK 会从头重放整个 Event History。代码产生的 Command 必须与记录的事件在顺序上一致；不一致就会抛出 `NonDeterministicError`，Workflow Task 失败并重试。代码没改却出现非确定性错误的典型原因，是在 Workflow 里读取 `System.currentTimeMillis()`、调用 `new Random()`，或依赖 `HashMap` 的遍历顺序：同样的输入，每次执行可能产生不同的 Command 顺序。

```mermaid
flowchart TD
  A["Workflow Task 到达<br/>完整 Event History"] --> B["从头重新执行代码<br/>用已记录的结果恢复状态"]
  B --> C{"生成的 Command 与<br/>已记录 Event 是否<br/>按顺序一致"}
  C -->|"一致"| D["重放到最新事件后<br/>执行新代码"]
  C -->|"不一致"| E["NonDeterministicError<br/>Workflow Task 失败 · 重试"]
```

确定性的规则是“同样的输入，同样的 Workflow API 调用，同样的顺序”。非确定性的 Java API 要这样替换。

| 用途 | 不能使用 | Workflow API |
|---|---|---|
| 当前时间 | `System.currentTimeMillis()`、`Instant.now()` | `Workflow.currentTimeMillis()`、`Workflow.now()` |
| 随机数 | `new Random()`、`Math.random()` | `Workflow.newRandom()` |
| UUID | `UUID.randomUUID()` | `Workflow.randomUUID()` |
| 等待 | `Thread.sleep()` | `Workflow.sleep(Duration)` |
| 异步 | `CompletableFuture`、自建线程 | `Async.function()`、`Promise` |
| 外部调用 | HTTP、DB、LLM 调用 | Activity |
| 日志 | `System.out` | `Workflow.getLogger(...)` |
| 集合遍历 | 依赖 `HashMap`、`HashSet` 的顺序 | `LinkedHashMap`、`TreeMap`、列表 |

1.42 的 Javadoc 特别说明：`Workflow.randomUUID()` 在 replay 时会重现相同的值，但在 Workflow Reset 点之后的新调用会得到新值。修改日志文字，或增删不生成 Command 的 API（如 `Workflow.getInfo()`）是安全的。相反，下面这些 API 会生成 Command，没有版本管理就调整顺序、增删都会导致非确定性。

- 启动或取消 Timer
- 调度或取消 Activity 执行（含 Local Activity）
- 启动或取消 Child Workflow
- 向外部 Workflow 发送或取消 Signal
- 调度或取消 Nexus Operation
- 以任何方式结束 Workflow（完成、失败、取消、Continue-As-New）
- `Workflow.getVersion()` 等补丁调用
- Upsert Search Attribute、Upsert Memo
- `SideEffect` 与 `MutableSideEffect`

| 变更 | 是否安全 | 说明 |
|---|---|---|
| Activity 参数、超时、RetryPolicy | 可以 | 不影响已完成或已调度的 Activity，只作用于新的调度 |
| Activity 类型、ID | 不可以 | 会被当成新的 Activity，导致 Command 错位 |
| Timer 时长 | 可以 | 改成 0 在各 SDK 中不一定安全，建议走补丁 |
| 发给外部 Workflow 的 Signal 参数 | 可以 | |
| 增删不生成 Command 的 API | 可以 | 例如 `Workflow.getInfo()` |
| 调整、增删 Command 的顺序 | 不可以 | 需要补丁或 Worker Versioning |

### 2.2 补丁 — `Workflow.getVersion()` 的三步

如果必须通过发布改代码，而仍有未结束的执行，就用 `Workflow.getVersion()` 把新旧分支分开。

```java
// 第 1 步：新路径与旧路径并存。
int version = Workflow.getVersion("fraud-check-added", Workflow.DEFAULT_VERSION, 1);
if (version >= 1) {
    activities.checkFraud(order);
}
activities.processPayment(order);
```

首次运行的 Workflow 没有标记，因此选择 `maxSupported`（`1`），并在 Event History 中记录标记。之后的 replay 如果有标记，就返回记录的值；没有标记的旧 History 得到 `Workflow.DEFAULT_VERSION`（`-1`），走旧路径。

等旧的执行全部结束、保留期也过去之后，删掉旧分支并提高 `minSupported`。这一步保留最低版本，让遇到旧标记的 replay 直接失败以便发现遗漏。

```java
// 第 2 步：删除旧路径，把 minSupported 提高到 1。
Workflow.getVersion("fraud-check-added", 1, 1);
activities.checkFraud(order);
activities.processPayment(order);
```

等带标记的执行也全部消失后，把 `getVersion` 调用整个删掉（第 3 步）。按这个顺序做，发布期间无论哪个 Worker 执行 Workflow，History 和代码都能对上。如果刚接触 Temporal，建议把补丁当作无法使用 Worker Versioning 时的备选方案。

要查找仍带补丁的执行，可以用 `TemporalChangeVersion` 搜索属性。从 Java SDK 1.30.0 起，设置 `WorkflowImplementationOptions.setEnableUpsertVersionSearchAttributes(true)` 后，每次 `getVersion` 都会自动 upsert `"<Change ID>-<Version>"` 条目。开启后不能回退到不支持该选项的 SDK 版本；不用自动 upsert 的话，就用 `Workflow.upsertTypedSearchAttributes(...)` 手动记录。

```bash
temporal workflow list --query \
  'TemporalChangeVersion = "fraud-check-added-1" AND ExecutionStatus = "Running"'
```

{: .note}
Java SDK 还有一个实验性的 `WorkerOptions.Builder.setPreferredVersionProvider`。它能在实际执行时决定是否暂缓启用新的 `getVersion` 分支，而 replay 仍遵循 History。返回 `null` 会选择 `maxSupported`；返回越界值会让 Workflow Task 失败，因此可用 `VersionPreference.of(version).clampToSupportedRange()` 兜底。它在 Workflow 线程上运行，要写得足够轻量。

## 3. Activity 超时、重试与 Saga 补偿

### 3.1 四种 Activity 超时

Activity 可以设置四种超时，各自测量的区间和重试行为不同。

| 选项 | 测量区间 | 重试时 | 用途 |
|---|---|---|---|
| `ScheduleToCloseTimeout` | 从调度到最终完成，包含所有尝试与退避 | 预算耗尽时 `ActivityTaskTimedOut` | 业务截止时间 |
| `StartToCloseTimeout` | 从 Worker 开始一次尝试到完成 | 每次尝试单独计算 | 单次尝试的最长执行时间 |
| `ScheduleToStartTimeout` | 从调度到 Worker 取走任务 | 设计上不重试 | 发现队列积压、快速失败 |
| `HeartbeatTimeout` | 从上次心跳到下次心跳或完成 | 触发重试 | 长任务的存活确认、取消传递 |

`StartToCloseTimeout` 和 `ScheduleToCloseTimeout` 至少必须设置一个，两个都没有就无法调度 Activity。`ScheduleToStartTimeout` 衡量的是没有可用或空闲 Worker 时在队列中等待的时间，超时后不会重试。心跳用 `Activity.getExecutionContext().heartbeat(details)` 发送，重试的尝试可以用 `getHeartbeatDetails(...)` 接续上次进度。取消通知也依赖心跳传递，所以不发送心跳的 Activity 无法及时响应取消。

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

### 3.2 重试默认值与截止时间预算

即使不显式设置 RetryPolicy，Activity 也会按默认策略重试。默认值是：指数退避（系数 2.0），初始间隔 1 秒，最大间隔 100 秒，最大尝试次数 0（无限），没有不可重试的错误类型。Workflow 执行本身默认不重试。Workflow Task 会以最长 10 分钟的指数退避重试，直到 Workflow Execution Timeout（默认无限）。可以重复执行的 Activity 才能放心重试；而支付、发邮件这类可能已经成功过的操作，在加重试之前必须保证幂等（参见 [API 幂等键实战设计](/zh/posts/idempotency-key-design/)）。

- **不可重试错误**：用 `RetryOptions.Builder.setDoNotRetry("ERROR_TYPE")` 指定类型，或在 Activity 里抛出 `ApplicationFailure.newNonRetryableFailure(message, type)`。像卡被拒这类重试也没用的错误，不应浪费重试预算。
- **指定下次重试延迟**：`ApplicationFailure.newFailureWithCauseAndDelay(message, type, cause, delay)` 会覆盖 RetryPolicy 计算的间隔。可以读 `Activity.getExecutionContext().getInfo().getAttempt()` 按尝试次数调整延迟。
- **预算计算**：最坏延迟是 `最大尝试次数 × StartToCloseTimeout + 退避之和`。5 次 × 30 秒 + (1+2+4+8) 秒 = 165 秒，放在 10 分钟的 `ScheduleToCloseTimeout` 里还有余量。如果这个和超过 `ScheduleToCloseTimeout` 或上层截止时间，Activity 会在重试途中最终超时，Workflow 随之失败。
- **队列积压**：`ScheduleToStartTimeout` 能提早暴露 Worker 不足或轮询阻塞。配合 HTTP、DB 超时预算可看 [超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)；防止重试风暴的熔断器与退避设计见 [熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)。

### 3.3 Saga 补偿 — `io.temporal.workflow.Saga`

多步骤业务在中途失败时，要回滚之前做过的步骤。Temporal 的 `Saga` 是一个 Workflow 代码辅助类：先登记补偿操作，失败时按逆序执行。服务器并没有一个叫“SAGA”的功能——补偿调用同样是记录在 Event History 中的 Activity，按各自的 RetryPolicy 重试。因此补偿 Activity 也必须幂等，并且要能容忍“不确定是否执行过”（超时后可能其实已成功）的情况。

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

补偿要在实际调用**之前**登记。调用因超时失败时，服务端可能已经成功；若在调用之后才登记，就补不到这种情况。反过来，提前登记的补偿可能被调用到尚未执行的步骤，所以补偿 Activity 要写得宽容：没有可撤销的对象就直接当成功返回。在 `catch` 里套 `Workflow.newDetachedCancellationScope(...)`，是为了即使 Workflow 本身被取消，补偿也不会中断。

| 选项 | 默认值 | 行为 |
|---|---|---|
| `parallelCompensation` | `false` | 顺序补偿按登记的逆序执行；`true` 时全部并行执行，失败会收集进 `CompensationException` 的抑制异常 |
| `continueWithError` | `false` | 顺序补偿中某项失败后是否继续下一项；只在该场景有意义，并行补偿总是全部执行 |

补偿结束后要重新抛出原来的异常（`ActivityFailure`），让调用方知道失败。另行记录失败或发送告警是 Workflow 外层的事。Saga 模式本身的更多设计以及其他做法（Outbox、用重试代替补偿）见 [Saga 模式实战设计](/zh/posts/saga-pattern-distributed-transaction-design/) 与 [Transactional Outbox 模式](/zh/posts/transactional-outbox-pattern/)。与基于消息队列的重试、DLQ 的对比可看 [Kafka 消费者重试与 DLQ 实战设计](/zh/posts/kafka-consumer-retry-dlq-design/)。

## 4. Worker Versioning（GA）与版本管理指南

### 4.1 为什么要拆分部署版本

补丁是在代码里管理分支；Worker Versioning 则把**部署本身拆成版本**：旧 Workflow 在旧 Worker 上运行，新 Workflow 在新 Worker 上运行。Temporal 文档明确建议：只要能运行带版本的 Worker 部署，就应优先用 Worker Versioning 而不是补丁。Worker Versioning 于 2026 年 3 月 30 日 GA；旧的实验性 Build ID Compatibility、Versioning Rules API 在 v1.33 仍是 opt-in，计划在 v1.34 移除。

### 4.2 Deployment、Version、Ramping 与 PINNED / AUTO_UPGRADE

| 术语 | 含义 |
|---|---|
| Worker Deployment | 服务/部署单位，用一个 `deployment-name` 归组各版本 |
| Worker Deployment Version | Deployment 名 + Build ID，同一构建的 Worker 集合 |
| Current Version | 新 Workflow 与 Auto-Upgrade Workflow 默认前往的版本 |
| Ramping Version | 接收 `0~100%` 新 Workflow 的版本，其余去 Current |
| Target Version | 每个 Workflow 下一次要移往的版本（Current 或 Ramping），由 Workflow ID 决定 |
| `PINNED` | 从开始到完成固定在同一个 Worker Deployment Version，无需补丁，配合 rainbow 发布 |
| `AUTO_UPGRADE` | 新版本成为 Current 或 Ramping 后，在 Workflow Task 边界自动迁移，需要用补丁保持 replay 安全 |

开启版本管理需要给 Worker 打上版本，并为每个 Workflow Type 声明行为。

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

`@WorkflowVersioningBehavior` 要加在**实现方法**上，而不是接口上。要一次性覆盖所有 Workflow，可用 `WorkerOptions.Builder.setDefaultVersioningBehavior(...)`。如果 Workflow 声明了行为而 Worker 没有开启版本管理，服务器会拒绝该 Workflow Task 并让其重试，而不是直接失败。发布用 CLI 完成。

```bash
temporal worker deployment describe --name "orders-worker"

# 先放 5% 的新 Workflow 到新构建。
temporal worker deployment set-ramping-version \
  --deployment-name "orders-worker" --build-id "$BUILD_ID" --percentage 5

# 正常后提升为 Current。
temporal worker deployment set-current-version \
  --deployment-name "orders-worker" --build-id "$BUILD_ID"

# 把单个 PINNED Workflow 移到修复构建。
temporal workflow update-options --workflow-id "$WF_ID" \
  --versioning-override-behavior pinned \
  --versioning-override-deployment-name "orders-worker" \
  --versioning-override-build-id "$FIXED_BUILD_ID"
```

`update-options` 还能加 `--query`，例如只移动 `TemporalWorkerDeploymentVersion='orders-worker:1.42.0'` 的执行。要把 Reset 与版本移动一次做完，可使用 `temporal workflow reset with-workflow-update-options`。反过来，把长期滞留的 PINNED Workflow 改成 AUTO_UPGRADE 时加 `--versioning-override-behavior auto_upgrade`；此时 Workflow 会移向 Target Version，目标代码必须已经打好补丁。

```mermaid
flowchart TD
  A["部署新构建<br/>Build ID = 1.43"] --> B["Ramping 5%<br/>仅新 Workflow 走 5%"]
  B --> C{"错误率 · 延迟是否正常"}
  C -->|"否"| D["停止 Ramping<br/>立即回退旧构建"]
  C -->|"是"| E["提升为 Current<br/>AUTO_UPGRADE 迁往新构建"]
  E --> F["保留旧版本 Worker<br/>直到 PINNED Workflow 完成"]
  F --> G["Drain 完成后<br/>下线旧构建"]
```

### 4.3 该选哪种版本行为

文档的判断指南按 Workflow 时长和是否使用 Continue-As-New 来分。

| Workflow 时长 | Continue-As-New | 建议行为 | 需要补丁 |
|---|---|---|---|
| 短（下次发布前完成） | 无关 | `PINNED` | 不需要 |
| 中（跨多次发布） | 否 | `AUTO_UPGRADE` | 需要 |
| 长（数周至数年） | 是 | `PINNED` + Upgrade on Continue-As-New | 不需要 |
| 长（数周至数年） | 否 | `AUTO_UPGRADE` + 补丁 | 需要 |

需要提前了解这些运维约束。

- **与滚动发布不兼容**：Worker Versioning 要求一段时间内两个或更多版本同时轮询，逐个替换 Pod 的滚动发布满足不了这一点。蓝绿保留两个版本，使用 PINNED 的 rainbow 发布同时运行两个以上版本。旧版本 Worker 要一直保留到 PINNED Workflow 全部完成并 drain。Worker 退出时的资源清理可参考 [Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)。
- **队列阻塞**：Ramping 期间，如果 Current 或 Ramping 其中一个版本宕机或容量不足，去往另一版本的 New Workflow、AUTO_UPGRADE Workflow 可能卡在 Task Queue 上。两个版本都要留足余量。
- **PINNED 的陷阱**：存活数月的 PINNED Workflow 会让旧构建永远无法 drain。长寿命 Workflow 要结合 Continue-As-New 边界升级的模式（5.4 节）一起设计。
- **子 Workflow**：AUTO_UPGRADE 父 Workflow 创建的 Child Workflow 若未单独指定，默认也是 AUTO_UPGRADE。
- **默认行为**：刚引入时，常见做法是先设 `DefaultVersioningBehavior` 为 AUTO_UPGRADE，给所有 Workflow Type 加好注解后再移除默认值，逐个显式声明。
- **上限**：Worker Deployment、版本、Task Queue 的数量都有服务器上限，开启前先查文档。

## 5. 长时运行 Workflow — Continue-As-New、Signal/Update/Query、Upgrade on Continue-As-New

### 5.1 Event History 上限与 Replay 成本

Workflow 执行时长本身没有上限，但 Event History 会不断增长。Temporal 在超过 10,240 个事件后记录警告日志，并在以下情况终止 Workflow 执行：

- 事件超过 51,200 个
- Update 超过 2,000 个
- Signal 超过 10,000 个

接近上限时，需要 replay 的量增大，Worker 处理 Workflow Task 的时间也变长。一旦被挤出 sticky cache 或 Worker 重启，就得从头重放很长的 History。因此长寿命 Workflow 需要有整理状态、切换到新 History 的设计。

### 5.2 Continue-As-New — 检查点与新 Run

Continue-As-New 会以成功结束当前 Run，并启动一个新 Run：Workflow ID 不变，Run ID 更新，Event History 清空。当前状态通过 Workflow 输入传递。常见做法是输入对象里放一个 `Optional<State>` 字段：最初的调用方传 `Optional.empty()`，Continue-As-New 这边传 `Optional.of(state)`。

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
        // 仅供测试的近路。生产环境信任服务器的提示。
        return testContinueAsNew && Workflow.getInfo().getHistoryLength() > 2_000;
    }

    @SignalMethod
    public void submit(String command) {
        inbox.addLast(command);
    }
}
```

`Workflow.getInfo().isContinueAsNewSuggested()` 就是服务器给出的 Continue-As-New 时机。实验性 API `getSuggestContinueAsNewReasons()` 可以看到原因（事件数、History 大小等）。不要在 Signal、Update 处理器**内部**调用 `continueAsNew`，而是回到主 Workflow 循环、处理完收件箱再调用：未处理的 Signal 不会带入新 Run，Update 的完成（`WorkflowExecutionUpdateCompleted`）也可能丢失。要让 Update 跨 Continue-As-New 恰好处理一次，可用 `Workflow.getCurrentUpdateInfo()` 的 Update ID 去重。测试里可用 `testContinueAsNew` 这样的标志降低 History 长度阈值来快速验证。周期性长时运行 Workflow 的调度设计可结合 [分布式调度器实战设计](/zh/posts/distributed-scheduler-design/) 阅读。

### 5.3 Signal、Query 与 Update

外部与 Workflow 交流有三种方式。

| 方式 | 方向 | 返回值 | Event History | 特点 |
|---|---|---|---|---|
| Signal | 异步单向 | 无 | `WorkflowExecutionSignaled` | 重发与顺序由调用方负责；上限 10,000 |
| Query | 同步读取 | 值 | 不记录 | 禁止修改状态；已关闭的 Workflow 也可查询 |
| Update | 同步请求响应 | 值或异常 | `UpdateAccepted`、`UpdateCompleted` | validator 可在写入 History 前拒绝；上限 2,000 |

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

Update validator 接受相同参数，返回 `void`，不能修改状态。validator 抛异常时，Update 会在写入 `WorkflowExecutionUpdateAccepted` 之前被拒绝。Update 处理器抛出 `ApplicationFailure` 会让 Update 失败；其他异常会让 Workflow Task 失败并重试。处理器允许阻塞，可以调用 Activity 或 `Workflow.sleep()`。Update 不能从一个 Workflow 直接发给另一个 Workflow，要发给别的 Workflow 得通过 Activity 调客户端。客户端可以调用类型化 stub 上的 `@UpdateMethod` 等它完成，也可以用 `client.startUpdate(...)` 只等到受理，再用 `WorkflowUpdateHandle` 取结果。

### 5.4 Upgrade on Continue-As-New — 在边界切换版本

PINNED Workflow 即使 Continue-As-New 也通常留在起始版本。处于 Public Preview 的 Upgrade on Continue-As-New 让它能在这个边界切换到新版本。每个 Run 仍固定在一个版本、不需要补丁；服务器通知 Target Version 已变化后，Workflow 在 Continue-As-New 时把新 Run 的初始版本行为设为 AUTO_UPGRADE。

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

`isTargetWorkerDeploymentVersionChanged()` 是 Java SDK 1.34.0（PR #2811）加入的实验性 API，`InitialVersioningBehavior.AUTO_UPGRADE` 位于 `io.temporal.common` 包。只有新 Run 的第一个 Workflow Task 以 AUTO_UPGRADE 开始，之后又遵循 Workflow Type 上的 PINNED 注解。也就是说每个 Continue-As-New 边界只跨一次新版本。

```mermaid
sequenceDiagram
  participant C as 客户端
  participant S as Temporal Server
  participant W1 as Worker v1 PINNED
  participant W2 as Worker v2
  C->>S: startWorkflow(OrderEntity)
  S->>W1: Workflow Task run 1
  W1-->>S: 命令与等待状态
  Note over S: 将 Current Version 提升为 v2
  S->>W1: 下一个 Workflow Task
  W1->>W1: isTargetWorkerDeploymentVersionChanged = true
  W1->>S: ContinueAsNew + AUTO_UPGRADE 并传状态
  S->>W2: 新 Run 的第一个 Workflow Task
  W2-->>S: 用 v2 代码继续执行
```

限制也很明确：Target Version 的变化只有在 Workflow 执行下一个 Workflow Task 时才刷新，因此休眠中的 Workflow 需要发 Signal 唤醒后才能检查。不要用定时器忙轮询，而是在接受 Update、启动 Activity、启动 Child Workflow 等自然边界检查。上一版本传入的输入对象必须能被新版本接收，输入兼容性由你负责；不兼容时新 Run 的第一个 Workflow Task 会失败。这个模式对 AUTO_UPGRADE Workflow 没有意义，只用于 PINNED。

## 6. Spring Boot 4 集成、重放测试与运维检查清单

### 6.1 依赖与配置

`temporal-spring-boot-starter` 支持 Spring Boot 2.x、3.x、4.x。在 Spring Boot 4 中，web starter 已改名为 `spring-boot-starter-webmvc`。

```gradle
dependencies {
    implementation 'org.springframework.boot:spring-boot-starter-webmvc'
    implementation 'io.temporal:temporal-spring-boot-starter:1.42.0'
    testImplementation 'io.temporal:temporal-testing:1.42.0'
}
```

如果用 Temporal Workflow 包装 Spring AI 智能体，从 1.42 起必须单独声明 `io.temporal:spring-ai`。该模块版本与 SDK 独立，要求 Spring AI 2.1+、Spring Boot 4.2+、Java 17+。如果是 Spring AI 1 / Spring Boot 3，则固定 `io.temporal:temporal-spring-ai:1.40.x`。Spring AI 本身的配置与工具调用见 [Spring AI 指南](/zh/posts/spring-ai-guide/) 和 [MCP 2026 无状态传输与 Spring AI 安全设计](/zh/posts/mcp-2026-stateless-spring-ai-security-design/)。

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

把 Workflow、Activity 实现注册成 Bean 并加上注解即可自动发现。`@WorkflowImpl(taskQueues = "orders-tq")` 和 `@ActivityImpl(taskQueues = "orders-tq")` 的 `taskQueues` 接收 Task Queue 名（不指定名称的 Worker 以 Task Queue 为名），也可以用 `workers` 属性指定 Worker 名。Activity 实现类必须是 Spring Bean（`@Component`）。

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

在 Spring Boot 中启用 Worker Versioning，只需在 Worker 配置里加 `deployment-properties`。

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

需要细调选项时，声明 `TemporalOptionsCustomizer<WorkflowServiceStubsOptions.Builder>` 之类的定制器 Bean。从 1.42 起，root 与 non-root Namespace 的 `ActivityClient`、`NexusClient` Bean 会自动配置，可用 `TemporalOptionsCustomizer<NexusClientOptions.Builder>` 调整。客户端代码用注入的 `WorkflowClient` 创建 stub 并启动。

```java
OrderEntityWorkflow workflow = workflowClient.newWorkflowStub(
    OrderEntityWorkflow.class,
    WorkflowOptions.newBuilder()
        .setWorkflowId("order-" + order.id())
        .setTaskQueue("orders-tq")
        .build());
WorkflowClient.start(workflow::run, new OrderEntityInput(Optional.empty(), false));
```

把 Workflow ID 固定为业务键（`order-<id>`），就能方便地防止同一订单重复启动。默认情况下，同 ID 的 Workflow 正在运行时，新启动会被拒绝，所以会重试的客户端用同一个 ID 重发也是安全的。已关闭的 Workflow 能否用同 ID 再次启动由 `WorkflowIdReusePolicy` 决定。

### 6.2 `TestWorkflowEnvironment` 与 `WorkflowReplayer`

测试最好分两层：Workflow 逻辑、定时器、重试用内存测试服务器 `TestWorkflowEnvironment` 验证；History 兼容性用 `WorkflowReplayer` 验证。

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
        // 不等待定时器，直接跳过时间。
        env.sleep(Duration.ofHours(2));
        assertEquals("SHIPPED", workflow.status());
    }
}
```

`TestWorkflowEnvironment` 支持自动时间跳跃，几天的定时器也能瞬间通过。用 Mockito 替换 Activity 时一定要加 `withSettings().withoutAnnotations()`：如果 `@ActivityInterface` 被复制到 mock 类上，Temporal 会把 mock 当作真实 Activity 实现来注册并出错。JUnit 5 用 `TestWorkflowExtension`（`temporal-testing-junit5` capability），JUnit 4 用 `TestWorkflowRule`，单独的 Activity 测试用 `TestActivityEnvironment`。需要启动完整 Spring 上下文的集成测试，设置 `spring.temporal.test-server.enabled: true` 把连接指向内存测试服务器。Spring Boot 测试的上下文缓存、`@MockitoBean` 等一般原则与 [Spring Boot 测试实战策略](/zh/posts/spring-boot-testing-strategy/) 相同。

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

`WorkflowReplayer` 用新代码重放 JSON 或从服务器取回的 History，在发布前发现非确定性。定期把生产 History 导出放进仓库并在 CI 中跑，就能在发布前发现漏打的补丁和 `getVersion` 分支写错。`replayWorkflowExecutions(histories, true, ...)` 可从服务器拉取 History 直接重放，适合检查预发 Namespace 的执行。

### 6.3 运维检查清单

- [ ] Workflow 代码只使用 `Workflow` API，不用 `System.currentTimeMillis()`、`new Random()`、`UUID.randomUUID()`、`Thread.sleep()`
- [ ] 外部 HTTP、DB、LLM 调用都放在 Activity 里
- [ ] 每个 Activity 都设置了 `StartToCloseTimeout` 或 `ScheduleToCloseTimeout`，重试总预算在 `ScheduleToCloseTimeout` 与上层截止时间内
- [ ] Activity 与补偿 Activity 都是幂等的，并声明了不可重试的错误类型
- [ ] 长时 Activity 有心跳和 `HeartbeatTimeout`，并能响应取消
- [ ] 多步骤失败路径在调用前登记 Saga 补偿，补偿后重新抛出原始异常
- [ ] 发布策略是蓝绿或 rainbow 而非滚动，旧版本 Worker 保留到 drain 完成
- [ ] 每个 Workflow Type 有意选择了 PINNED 或 AUTO_UPGRADE，AUTO_UPGRADE 路径已打补丁
- [ ] 依据 Event History 上限（51,200 事件、2,000 Update、10,000 Signal）与 `isContinueAsNewSuggested()` 执行 Continue-As-New
- [ ] 不在 Signal、Update 处理器内调用 Continue-As-New，并用 Update ID 去重
- [ ] Upgrade on Continue-As-New 有输入兼容性检查，以及用 Signal 唤醒休眠 Workflow 的运维步骤
- [ ] CI 中有 `WorkflowReplayer` 重放测试，并包含真实生产 History 样本
- [ ] 升级服务器时先升级 Visibility 模式（v1.15、ES v15），并在 v1.34 前清除遗留 Worker Versioning 轮询器
- [ ] 升级 Java SDK 1.42 时调整了 Spring AI 模块坐标与 `WorkflowOutboundCallsInterceptor` 实现
- [ ] Temporal Cloud 或自建服务器的 Namespace 保留期长于重试与重放测试窗口

Temporal 把“失败就重试”交给框架，代价是对编排代码提出一条规则：确定性。守住确定性和 Event History 上限，拆分发布版本，认真设计 Saga 与 Continue-As-New，无论 Worker 什么时候挂掉，业务流程都能继续走下去。
