---
layout: post
title: "KotlinCoroutines实战设计：结构化并发、取消与异常、SpringBoot4与VirtualThreads"
summary: "以 kotlinx.coroutines 1.11.0、Kotlin 2.4.21 与 Spring Boot 4.2 为基准，梳理结构化并发、取消与异常传播陷阱、Dispatcher、Flow 背压、与虚拟线程的取舍以及 runTest。"
image: /img/og/kotlin-coroutines-spring-boot-4-design-zh.png
image_alt: "KotlinCoroutines实战设计：结构化并发、取消与异常、SpringBoot4与VirtualThreads"
category: 开发
lang: zh
ref: kotlin-coroutines-spring-boot-4-design
permalink: /zh/posts/kotlin-coroutines-spring-boot-4-design/
---

<dl class="facts">
  <div><dt>最新 GA</dt><dd class="long">1.11.0 <small>05-08</small></dd></div>
  <div><dt>Kotlin 基准</dt><dd class="long">2.4.21 <small>Boot 4.2</small></dd></div>
  <div><dt>下一版本</dt><dd class="long">1.12.0 <small>rc01</small></dd></div>
  <div><dt>虚拟线程对比</dt><dd class="long">MVC + VT</dd></div>
</dl>

加上一个 `suspend fun` 就能让阻塞代码变成异步——这种期待在第一次故障时就会破碎。协程并不消灭线程，而是一种在挂起点**协作式让出线程**的模型；唤醒挂起的协程、真正停下被取消的协程，都依赖代码的配合。所以比语法更先要决定的是：**谁来负责这个协程的生命周期**，失败时**异常会流到哪里**。

基准如下：Spring Boot 4.2.0 管理的 kotlinx.coroutines 是 **1.11.0**（2026-05-08 GA），Kotlin 为 **2.4.21**，Spring Framework 为 **7.1.0**。2026-12-18 发布的 **1.12.0-rc01** 引入了 `nonCancellable`、把 `await` 改名为 `consume`、修复了 `limitedParallelism` 饥饿问题——都是挂念很久的课题。本文以 1.11.0 为基准，1.12.0-rc01 的变化会随文标注。

第 1 章搭起结构化并发的骨架，第 2 章讲取消与异常，第 3 章讲 Dispatcher，第 4 章讲 Flow 与背压，第 5 章讲 Spring Boot 4.2 集成和虚拟线程对比，第 6 章讲测试、可观测性与清单。想先比较线程模型本身，可以参考 [Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/) 与 [超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)，本文聚焦协程一侧的选择与边界。

1. 执行模型与结构化并发 — `CoroutineScope`、`Job` 与 `SupervisorJob`、`coroutineScope` 与 `supervisorScope`
2. 取消与异常传播的陷阱 — 吞掉 `CancellationException` 的代码、`CoroutineExceptionHandler`、`nonCancellable`
3. Dispatcher 选择与阻塞隔离 — `Default`、`IO`、`limitedParallelism()`、超时
4. Flow、Channel 与背压 — cold 与 hot、`buffer`、`conflate`、`collectLatest`、`flatMapMerge`
5. Spring Boot 4.2 与 Framework 7.1 集成及虚拟线程 — WebFlux 协程、上下文传播、MVC + VT 对比
6. 测试、可观测性与实战清单 — `runTest`、`DebugProbes`、OpenTelemetry

## 1. 执行模型与结构化并发

### 1.1 协程改变了什么，没改变什么

`suspend fun` 会被编译器改写成**状态机**，在每个挂起点把真实线程还给调用方。当协程到达 `delay`、`await`、`withContext` 等挂起点，该线程就去执行别的协程。这就是 8 个线程能让几千个协程轮流运行的原因。

没改变的部分同样清楚。

- `Thread.sleep`、JDBC、阻塞式 HTTP 客户端**依然占着线程**。在协程里调用也不会让出。
- 协程几乎没有栈。绑定到某个调度器的库 API，一次阻塞调用就能把 `Default` 池的并发度整个吃掉——也就是 CPU 核数那么多。
- 协程真正带来的不是速度，而是**生命周期与失败的规则**：父子树、取消传播、异常传播、结构化等待都由代码强制。

### 1.2 Scope、Job 与父子关系

在 `coroutineScope { }` 中调用 `launch` 或 `async`，新协程就是**子协程**。父协程要等所有子协程结束后才返回。一个子协程因异常失败时，兄弟子协程被取消，异常向上传到父协程。调用方被取消时，所有子协程一起被取消。这三句话就是结构化并发的全部。

```kotlin
suspend fun loadDashboard(userId: String): Dashboard = coroutineScope {
    val profile = async { profileClient.fetch(userId) }
    val orders = async { orderClient.recent(userId) }
    Dashboard(profile.await(), orders.await())
}
```

`coroutineScope` 与 `supervisorScope` 的区别在于**失败是否扩散到兄弟**。如果推荐列表失败时仍想展示用户资料和订单，就需要隔离。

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

注意在 `catch (e: Exception)` 里重新抛出 `CancellationException`。这个模式就是第 2 章的主题。

| 手段 | 子协程失败对兄弟的影响 | 如何到调用方 | 适用位置 |
|---|---|---|---|
| `coroutineScope { }` | 传播——取消兄弟 | 原样抛给调用方 | 一次请求的并行任务 |
| `supervisorScope { }` | 隔离——兄弟继续运行 | 在失败子协程的 `await()` 处 | 部分失败也不能拖垮其余 |
| 带 `SupervisorJob()` 的长生命周期 `CoroutineScope` | 隔离 | 不直接到达（`CoroutineExceptionHandler`） | 服务、组件持有的作用域 |
| 把 `Job()` 直接交给构建器 | 结构直接被切断 | 调用方完全不知情 | 不要使用 |

### 1.3 破坏结构的四种反模式

**① `GlobalScope`** —— 没有父协程，调用方取消、请求结束后它依然在跑。既无法取消，也收不到失败。Spring Framework 文档的控制器示例里 `/deferred` 也用了 `GlobalScope.async`，不要照抄。

**② 把 `Job()` 直接交给构建器** —— `launch(Job()) { ... }` 或 `async(Job() + Dispatchers.IO) { ... }` 会把父 Job 换成新的 Job。父协程不等它、不取消它、也收不到它的失败。kotlinx.coroutines **1.11.0** 增加了 lint 函数，把向协程构建器传 `Job` 的写法标为过时（#4435）。它是 lint 警告而不是编译错误，需要打开 IDE 和静态分析才能看到。

**③ 在服务里随手创建 `CoroutineScope(Dispatchers.IO)`** —— 创建作用域的那一刻就没人知道该由谁取消它，成了孤儿。把作用域注入组件（Spring 里注册为 Bean），让它的生命周期跟随应用关闭。

**④ 在请求处理路径上 `runBlocking`** —— 占住事件循环或池中的线程等待。只在测试和 `main` 中使用，不要写在 `suspend` 函数里。另外，`runBlocking` 作用域中的子协程失败时，取消传播和等待并不会像同步代码那样工作，这也是坑。

### 1.4 整体结构图

```mermaid
flowchart TB
  S["@RestController 的 suspend 函数<br/>请求作用域"] --> CS["coroutineScope<br/>等待所有子协程"]
  CS --> A1["async: 查询资料<br/>withContext IO"]
  CS --> A2["async: 最近订单<br/>withContext IO"]
  CS --> A3["async: 推荐列表<br/>Default 调度器"]
  A1 --> J["父 Job<br/>子协程结束才完成"]
  A2 --> J
  A3 --> J
  J --> R["组装响应后返回"]
  A2 -.->|"异常"| X["取消兄弟<br/>异常传到父协程"]
  X --> EH["CoroutineExceptionHandler<br/>只在根作用域被调用"]
```

### 1.5 先决定的五件事

1. 请求或任务的生命周期由谁负责——`coroutineScope`、`supervisorScope` 还是长生命周期作用域（第 1、2 章）
2. 取消与超时是否由代码协作处理——是否重新抛出 `CancellationException`（第 2 章）
3. 阻塞代码隔离到哪个调度器，并发上限设多少（第 3 章）
4. 流是保持 cold 的 `Flow`，还是用 hot 的 `StateFlow`、`SharedFlow` 共享，背压放在哪里（第 4 章）
5. 基准运行时选 Spring MVC + 虚拟线程，还是 WebFlux + 协程（第 5 章）

## 2. 取消与异常传播的陷阱

### 2.1 协作式取消

`Job.cancel()` 不会立刻杀死协程，只是把状态改成“请取消”。协程要到下一个挂起点才收到 `CancellationException`。如果两个挂起点之间夹着长循环或阻塞调用，这段时间里取消会被无视。

```kotlin
suspend fun processAll(items: List<Item>) = coroutineScope {
    for (item in items) {
        ensureActive()          // 已取消则抛出 CancellationException
        process(item)           // 即使是不挂起的重活，也会在下一项前停下
    }
}
```

- `ensureActive()` —— 已取消时立即抛出 `CancellationException`。`isActive` 只返回布尔值。
- `yield()` —— 把当前线程让给其他协程，同时检查取消。
- 若是阻塞调用，用 `runInterruptible` 包起来，让 `Thread.interrupt()` 能送达。JDBC 是否响应中断因驱动而异，因此还要配合套接字超时和 `withTimeout`。
- 清理块（`finally`）也在已取消状态下执行，其中的挂起函数会立刻失败，所以需要 2.4 节的 `nonCancellable`。

### 2.2 吞掉 CancellationException 的代码

这是最常见、也最晚被发现的 bug。

```kotlin
// 错误示例：取消被吞掉
suspend fun load(id: String): User? = runCatching {
    api.fetch(id)
}.getOrNull()
```

`runCatching` 会捕获所有 `Throwable`。调用方超时或请求取消而抛出 `CancellationException` 时，它变成 `null` 正常返回。调用方以为任务完成继续往下走，而本该被取消的协程继续运行，占着数据库连接和 CPU。`catch (e: Exception)` 同样如此，因为 `CancellationException` 是 `Exception` 的子类。

```kotlin
// 正确示例：取消重新抛出，只处理业务异常
suspend fun load(id: String): User? = try {
    api.fetch(id)
} catch (e: CancellationException) {
    throw e
} catch (e: IOException) {
    null
}
```

- `withTimeout` 抛出的 `TimeoutCancellationException` 也是 `CancellationException` 的子类。只想捕超时，用 `catch (e: TimeoutCancellationException)` 单独捕获，其他取消照常抛出。
- 在 `finally` 里抛异常会覆盖原始异常。清理失败写日志，保住原始异常。
- `Flow.catch { }` 操作符处理的是上游异常，而不是协作式取消的传播；`collect` 块里的 `try/catch` 遵循同样的规则。
- Spring 的 `@Transactional` 代理默认只对 `RuntimeException` 和 `Error` 回滚。`CancellationException` 泄漏到协程边界之外，可能让事务处理出问题。把事务边界放在 `withContext`、`coroutineScope` 之内，让取消原样通过。事务相关陷阱见 [Spring @Transactional实战指南](/zh/posts/spring-transactional-pitfalls/)。

### 2.3 launch 与 async，以及 CoroutineExceptionHandler 的作用范围

| 构建器 | 异常对兄弟和父协程 | 调用方如何接收 | 处理器 |
|---|---|---|---|
| `launch` | 立即传播——取消兄弟 | 无法接收（只返回 `Job`） | 根协程上的 `CoroutineExceptionHandler` |
| `async` | 传到父协程——取消兄弟 | 在 `Deferred.await()` 重新抛出 | 被 await 时不调用处理器 |
| `withContext` | 直接抛给调用方 | `try/catch` | 无 |
| `coroutineScope` | 子失败取消兄弟并抛给调用方 | `try/catch` | 子协程里的处理器被忽略 |
| `supervisorScope` | 隔离——兄弟继续运行 | 在失败子协程的 `await()` 处 | 根子协程则调用处理器 |

`CoroutineExceptionHandler` 并不像名字那样能抓住所有异常。

- **只有当它位于根协程的上下文中时才被调用。** 放进需要把异常传给父协程的子协程里也会被忽略。所以要挂在 `CoroutineScope(SupervisorJob() + handler)` 或最顶层的 `launch` 上。
- 它不处理 `CancellationException`，正常取消不是错误。
- `async` 把异常存进 `Deferred`，在 `await()` 时抛给调用方，所以由调用方处理的结构不会经过处理器。在 `supervisorScope` 里创建 `async` 却忘了 `await`，异常就会悄无声息地消失。
- 在 JVM 上，未处理的异常最终会交给线程的 `UncaughtExceptionHandler`。全局日志和告警挂在那里，协程的上下文则通过 `CoroutineName` 和 MDC 留下。

```kotlin
val handler = CoroutineExceptionHandler { _, e ->
    log.error("未处理的协程异常", e)
}

// 应用生命周期的作用域：根子协程的异常会到达处理器
@Bean(destroyMethod = "cancel")
fun applicationScope(): CoroutineScope =
    CoroutineScope(SupervisorJob() + Dispatchers.Default + handler)
```

### 2.4 清理工作——从 `withContext(NonCancellable)` 到 `nonCancellable`

在 `finally` 里调用挂起函数关闭连接或删除临时文件，因为协程已被取消，会在第一个挂起点直接抛出 `CancellationException`。很长一段时间里的答案是 `withContext(NonCancellable)`。

```kotlin
// 1.11.0 及以下
try {
    stream.writeTo(file)
} finally {
    withContext(NonCancellable) {
        stream.close()
    }
}
```

`NonCancellable` 是实现 `Job` 的对象，用在 `withContext` 以外的地方会破坏结构化并发。像 `withContext(NonCancellable + Dispatchers.IO)` 那样混入其他元素，块结束后切回原调度器时，会因 **prompt cancellation** 抛出 `CancellationException`，覆盖掉原始异常。所以官方文档建议只把 `NonCancellable` 传给 `withContext`，在块内部再切换调度器。

**1.12.0-rc01** 增加了 **`nonCancellable { }`** 函数（#4768），消除了这个陷阱。

```kotlin
// 1.12.0-rc01 及以上
try {
    stream.writeTo(file)
} finally {
    nonCancellable {
        withContext(Dispatchers.IO) { stream.close() }
    }
}
```

`nonCancellable` 像 `coroutineScope` 一样以 `CoroutineScope` 接收代码块，无论调用方是否取消都会执行到底，块内 `launch` 的子协程也会一起等待。代价是**没有 prompt cancellation 保证**：块刚结束时不会检查调用方是否已取消，清理之后还要继续干活的话，要手动调一次 `ensureActive()`。

- 在 1.12.0-rc01 中，`NonCancellable` 对象被标为过时警告（WARNING），计划 1.13 升为 ERROR、1.14 隐藏。`nonCancellable` 没有实验性标记。
- 还在 1.11.0 的项目可以继续用 `withContext(NonCancellable)`，只要不往里面混其他上下文元素。

### 2.5 Kotlin 2.4.20 —— `StackTraceRecoverable`

协程堆栈恢复是指：一个协程抛出的异常被另一个协程重新抛出时，为了同时看到原始位置和重新抛出的位置而复制异常。此前它只对构造函数接收消息、原因、两者或什么都不接收的异常自动生效。带**额外必填参数**（如错误码）的异常无法复制，堆栈里就丢了协程上下文。

**Kotlin 2.4.20**（2026-09-07）在标准库加入 `StackTraceRecoverable` 接口，让库不依赖 `kotlinx.coroutines` 也能定义复制方式（KT-86595）。

```kotlin
@OptIn(ExperimentalStdlibCoroutineSupportApi::class)
class PaymentDeclinedException private constructor(
    val code: Int,
    cause: Throwable?,
) : IllegalStateException("支付被拒，代码 $code", cause),
    StackTraceRecoverable {

    constructor(code: Int) : this(code, null)

    override fun copyForStackTraceRecovery(): PaymentDeclinedException =
        PaymentDeclinedException(code, this)
}
```

- `copyForStackTraceRecovery()` 返回新实例；不想复制就返回 `null`。
- 需要 `@OptIn(ExperimentalStdlibCoroutineSupportApi::class)`。接口存在于所有目标平台，但 `kotlinx.coroutines` 只在 JVM 上使用它。
- **1.12.0-rc01** 还修复了类从 classpath 消失时堆栈恢复崩溃的问题（#4677）。
- 同一 2.4.20 版本中，JVM 21+ 目标用 `invokedynamic` 编译 `when` 转为 Stable 并默认启用（KT-78079）。它与协程没有直接关系，但改变了 Boot 4.2 管理的 Kotlin 2.4.21 的字节码。

### 2.6 取消与异常的流向

```mermaid
flowchart TB
  P["父协程<br/>coroutineScope"] --> C1["子 A: launch"]
  P --> C2["子 B: async"]
  C1 -.->|"RuntimeException"| PX["异常传到父协程"]
  C2 -.->|"IOException"| F["异常暂存在 Deferred"]
  F -->|"调用 await"| PX
  PX --> CC["取消兄弟 A、B<br/>CancellationException"]
  CC --> CE["finally 清理块<br/>用 nonCancellable 包裹"]
  PX --> H{"是否为根协程"}
  H -->|"是"| EH["CoroutineExceptionHandler<br/>或线程默认处理器"]
  H -->|"否"| UP["传给祖先 Job"]
```

## 3. Dispatcher 选择与阻塞隔离

### 3.1 Default、IO、Unconfined

| 调度器 | 线程 | 默认大小 | 适用位置 |
|---|---|---|---|
| `Dispatchers.Default` | 共享池（`DefaultDispatcher-worker-N`） | `max(2, CPU 核数)` | CPU 计算、挂起函数 API |
| `Dispatchers.IO` | 与 `Default` 同一个池 | 并行阻塞上限 `max(64, 核数)`，可用 `kotlinx.coroutines.io.parallelism` 调整 | JDBC、文件、阻塞 HTTP |
| `Dispatchers.Main` | UI 线程 | 1 | Android、JavaFX 的 UI 更新 |
| `Dispatchers.Unconfined` | 恢复协程的那个线程 | 无 | 测试与特殊用途，不作业务代码默认值 |

三个实现细节值得记住。

- `Default` 与 `IO` **共享同一个线程池**。从 `Default` 切到 `withContext(Dispatchers.IO)` 时，通常会尽力留在同一线程上继续执行，并没有真正的线程切换。
- `IO` 的上限不是严格的线程数，而是**同时执行的阻塞任务数**。启动或关闭中的线程可能短暂超过它。
- 用 `IO.limitedParallelism(n)` 创建的视图不受 `IO` 上限约束（elasticity）。概念上它位于无上限的池之上，平时共享线程。因此 `IO`（64）再加上一个 `limitedParallelism(100)` 视图，峰值时能有 `64 + 100` 个并发任务。

### 3.2 limitedParallelism —— 有名字的专用视图

外部 API 或数据库只能承受一定的并发数时，把这个数字写进代码。

```kotlin
private val dbDispatcher = Dispatchers.IO.limitedParallelism(16, "db")
private val paymentDispatcher = Dispatchers.IO.limitedParallelism(4, "payment-gateway")
```

- 第二个参数 `name` 从 1.9.0 起可用（#4023）。线程转储和 DebugProbes 里能按名字看出属于哪个视图。
- `limitedParallelism(1)` 会把访问串行化。它是**执行顺序保证，而不是保护共享状态的锁**，在它内部再进入同一个视图的嵌套调用会永远等待。
- 用 `Default.limitedParallelism(n)` 创建的视图一旦占满，会导致整个 `Dispatchers.Default` 饥饿（#4802）。**1.12.0-rc01** 把工作线程的重新分派改成公平性请求，修复了这个问题（#4804）；同时修复的 `IO`、`Default` 不再推进的 bug（#4743、#4528、#4751）也在同一版本。如果在 `Default` 上使用了繁忙的 limited 视图，等 1.12 GA 再升级才稳妥。

### 3.3 withContext 的切换成本

`withContext` 并不是每次都跳到另一个线程。

- **同一个调度器**时走 `isDispatchNeeded()` 返回 false 的快速路径，不经过分派直接执行代码块。
- `Default` ↔ `IO` 共享线程池，多数情况下在同一线程上继续。
- 自定义调度器、切换到 `limitedParallelism` 视图会有真正的分派开销。

所以规矩有两条：不要给每个小函数都包一层 `withContext(Dispatchers.IO)`，**整段阻塞逻辑包一次**；同时记住 `withContext` 遵守 **prompt cancellation**——即使块执行成功，切回原调度器的那一刻若检测到取消，就会抛出 `CancellationException`，取消优先于块的结果。

### 3.4 隔离 JDBC 与阻塞 I/O

JPA、JDBC、MyBatis 从声明上看就是同步的。在协程里调用会占住调用线程；直接在 WebFlux 请求线程（事件循环）上调用，就会堵住它，连其他请求一起停下来。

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

- 把隔离点放在**仓储或客户端适配器边界的一处**。让 `withContext` 蔓延到控制器和服务，调度器就成了业务代码的事。
- `runInterruptible { ... }` 在阻塞调用期间遇到取消时尝试 `Thread.interrupt()`。适合套接字读取这类响应中断的调用，对忽略中断的驱动无效。
- 如果连接池允许的并发查询数小于 `dbDispatcher` 的并行度，瓶颈就在 **HikariCP 的等待队列**而不是协程。池大小和超时要一起看（5.7 节）。
- JDK 21+ 可以把虚拟线程执行器（`Executors.newVirtualThreadPerTaskExecutor().asCoroutineDispatcher()`）当作专用调度器。它适合阻塞调用很多的客户端，但也会带来固定（pinning）与池配置等虚拟线程的约束。

### 3.5 1.11.0 —— 用 CoroutineDispatcher 作上下文键已过时

1.10 及以前用 `coroutineContext[CoroutineDispatcher]` 取当前调度器。**1.11.0** 把以 `CoroutineDispatcher` 作为协程上下文键的写法标为过时，建议改用 `ContinuationInterceptor`（#4333）。

```kotlin
// 1.10 及以前
val dispatcher = coroutineContext[CoroutineDispatcher] ?: Dispatchers.Default

// 1.11.0+
val dispatcher =
    coroutineContext[ContinuationInterceptor] as? CoroutineDispatcher ?: Dispatchers.Default
```

用调度器做键的工具函数或拦截器，搜出来一并改掉。1.11.0 的其他小功能还有 `CompletableDeferred.asDeferred`（只读 `Deferred` 视图，#4408）和返回 `StateFlow` 的 `StateFlow.onSubscription` 重载（#4275）。

### 3.6 超时 —— `withTimeout` 与 `withTimeoutOrNull`

```kotlin
val user = withTimeout(300.milliseconds) { userClient.fetch(id) }
val cached = withTimeoutOrNull(50.milliseconds) { cache.get(id) }   // 超时返回 null
```

- `withTimeout` 超时抛出 `TimeoutCancellationException`，它是 `CancellationException` 的子类，2.2 节的规则同样适用。用 `catch (e: Exception)` 捕掉，超时看起来像正常流程，取消传播也断了。
- `withTimeoutOrNull` 把超时变成 `null`。只用在可选的辅助查询，必需依赖用 `withTimeout` 让失败暴露出来。
- `withTimeout` 是**协作式**的，不会停下阻塞调用。如果超时里包着 JDBC，还要配合 `runInterruptible` 或套接字超时。
- 嵌套时外层预算必须大于内层。比如整个请求预算 5 秒，内层调用设 1～2 秒，只等剩余时间。分层预算与 `statement_timeout` 见 [超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)。
- 把协程超时和重试一起用时，尝试次数和总预算分开管理。重试风暴见 [熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)。

### 3.7 调度器选择

```mermaid
flowchart TD
  Q["这个任务会占着线程等待吗"] -->|"否: CPU 计算或挂起 API"| D["Dispatchers.Default"]
  Q -->|"是: JDBC、文件、阻塞 HTTP"| IO["Dispatchers.IO<br/>上限 max(64, 核数)"]
  D --> DQ{"需要串行化吗"}
  DQ -->|"是"| D1["Default.limitedParallelism(1)"]
  DQ -->|"否"| D2["共享 Default 池"]
  IO --> IQ{"要按外部限额<br/>限制并发数吗"}
  IQ -->|"是"| I1["IO.limitedParallelism(n, 名称)"]
  IQ -->|"否"| I2["共享 IO 视图"]
  I1 --> T["用 withTimeout、withTimeoutOrNull 设上限"]
  I2 --> T
```

## 4. Flow、Channel 与背压

### 4.1 cold 的 Flow 与 hot 的 StateFlow、SharedFlow

| 类型 | 何时生产 | 是否保留值 | 典型用途 |
|---|---|---|---|
| `Flow` | 每次收集都重新运行（cold） | 不保留 | 查询流水线、流式响应 |
| `StateFlow` | 始终存活（hot） | 保留最新 1 个值，相等值合并 | UI、请求状态、缓存快照 |
| `SharedFlow` | 始终存活（hot） | 由 `replay`、`extraBufferCapacity` 配置 | 事件广播 |
| `Channel` | 创建起就有缓冲 | `capacity`（默认 rendezvous） | 任务分发（fan-out）、单消费者（actor） |

- `Flow` **由收集方决定生产速度**。`emit` 会挂起直到消费者处理完，天然形成背压。
- `StateFlow` 始终有当前值，可通过 `.value` 读取。相等的值（`equals`）不会重复发送，新收集者立即收到最新值。
- `SharedFlow` 默认缓冲为 0。要无损地发给多个收集者，就设置 `extraBufferCapacity`，或者用 `onBufferOverflow` 决定慢收集者怎么处理。
- `Channel` 默认是 rendezvous：`send` 和 `receive` 会合后继续。用 `capacity` 设定缓冲，当作协程之间的任务队列。

### 4.2 buffer、conflate、collectLatest

普通 `Flow` 的生产者和消费者排成一条线顺序执行。消费慢，生产也慢。在中间加缓冲的就是 `buffer`、`conflate`、`collectLatest`。

```kotlin
// 生产者最多领先 16 个，消费者按顺序处理
priceFeed.flowOn(Dispatchers.IO)
    .buffer(16)
    .collect { price -> update(price) }

// 丢掉中间值，只处理最新值 —— UI、看板
priceFeed.conflate().collect { price -> render(price) }

// 新值到来时取消上一个处理块 —— 搜索、自动补全
queryChanges.collectLatest { query -> search(query) }
```

| 操作符 | 作用 | 注意 |
|---|---|---|
| `buffer(n)` | 在生产者和消费者之间放一个容量 n 的 Channel | 保持顺序，内存里 n 个值 |
| `conflate()` | 缓冲容量 1 且 `DROP_OLDEST`，只消费最新值 | 仅适用于可以丢中间值的场景 |
| `collectLatest { }` | 新值到来时取消上一个块 | 在块里写清理（`finally`） |
| `flowOn(调度器)` | 改变**上游**操作符和生产者的上下文 | 下游的 `collect` 仍在收集方的调度器上 |
| `channelFlow { }` | 多个协程通过 `send` 并发生产 | 结构化等待子协程 |
| `buffer(n, BufferOverflow.DROP_OLDEST)` | 缓冲满时丢最旧的值 | 默认是 `SUSPEND` |

`flowOn` 的位置很重要。它**只作用于自己上方**，不作用于收集方。所以 `collect` 里的阻塞调用不会被 `flowOn(Dispatchers.IO)` 搬走；要么给 `collect` 包一层 `withContext`，要么把 `flowOn` 放在流水线最前面。

### 4.3 flatMapMerge 与 flatMapLatest

一个事件展开成多个异步查询时使用。

```kotlin
suspend fun enrichAll(ids: List<Long>): List<Detail> =
    ids.asFlow()
        .flatMapMerge(concurrency = 8) { id ->
            flow { emit(detailClient.fetch(id)) }.flowOn(dbDispatcher)
        }
        .toList()
```

- `flatMapMerge(concurrency)` 让内部 `Flow` 最多并行 concurrency 个，结果按到达顺序发出。把 N+1 查询改成协程时的默认选择。
- `flatMapLatest` 在新值到来时取消上一个内部 `Flow`，适用于搜索词变化时丢弃旧查询。
- `flatMapConcat` 逐个顺序发出内部 `Flow`，只在顺序本身有意义时使用。
- **1.12.0-rc01** 修复了 `flatMapMerge` 未原子启动上游的问题（#4815），以及 `merge`、`flatMapMerge` 后面接 `buffer` 时缓冲未融合的问题（#4795）。

### 4.4 1.11.0、1.12.0-rc01 变更

| 版本 | 变更 | 实战影响 |
|---|---|---|
| 1.11.0 | 新增 `SharedFlow.asFlow()`（#4530） | 把热流以 `Flow` 类型传出，收集方不必依赖 hot 语义。`replay` 和缓冲行为不变 |
| 1.11.0 | 把 `Flow` 收集成 `Map` 的终端操作符 —— `associate`、`associateBy`、`associateWith`、`groupBy`（#1541） | 不再需要 `toList().toMap()` 的绕路 |
| 1.11.0 | 返回 `Nothing` 的 `StateFlow.collectLatest` 重载（#4454） | 编译器能找出 `collectLatest` 之后的不可达代码 |
| 1.11.0 | 修复 `SharedFlow` 订阅者与发射者同时取消时状态损坏（#4583）、`flowOn` 对 `ThreadContextElement` 更新处理错误（#4403） | 建议升级 |
| 1.12.0-rc01 | 简单无分派路径上 `flow` 的发射性能提升约 20%（#4767） | 热路径流水线有明显感受 |
| 1.12.0-rc01 | 发射时未恢复线程上下文元素（#4754）、无缓冲 `SharedFlow` 偶发丢值（#4759） | 上下文与事件丢失的修复 |
| 1.12.0-rc01 | 取消源的 `await` 重载改名为 `consume`（#4329），新增 `mayInterruptIfRunning`（#4814） | 使用 `kotlinx-coroutines-jdk8`（Future）或 `kotlinx-coroutines-guava` 的 `await()` 的代码改为 `consume()`。`Deferred.await()` 不变 |

`consume` 改名是为了区分两种 `await`。`Deferred.await()` 可以有多个消费者各自等待而不取消源；而 `kotlinx-coroutines-jdk8`、`guava` 的 `Future.await()` 在等待的协程被取消时会把 `Future` 本身取消。名字相同却和 `future.asDeferred().await()` 行为不同，正是混乱的来源。现在取消源的一侧叫 `consume()`，`Future.consume()` 用 `mayInterruptIfRunning` 选择取消时是否调用 `cancel(true)`。

另外，**1.12.0-rc01** 的 `kotlinx-coroutines-slf4j` 为 `MDCContext` 增加了 `plus` 函数（#4600），合并 MDC 映射的代码更简短。

### 4.5 状态与事件流的实战模式

服务持有热流并与多个消费者共享时，最常用的形状是 `stateIn` 和 `shareIn`。

```kotlin
class PriceService(
    private val client: PriceClient,
    scope: CoroutineScope,
) {
    private val refresh = MutableSharedFlow<Unit>(extraBufferCapacity = 1)

    val prices: StateFlow<Map<String, Price>> = refresh
        .flatMapLatest { flow { emit(client.fetchAll()) }.flowOn(Dispatchers.IO) }
        .catch { e -> log.warn("行情刷新失败", e); emit(emptyMap()) }
        .stateIn(scope, SharingStarted.WhileSubscribed(5_000), emptyMap())

    fun refresh() { refresh.tryEmit(Unit) }
}
```

- `stateIn` 的第三个参数是初始值。没有收集者时上游怎么做由 `SharingStarted` 决定。`WhileSubscribed(5_000)` 在最后一个收集者离开后再保留上游 5 秒，避免屏幕旋转或短暂重新订阅时重新拉取。
- `shareIn` 生成没有初始值的 `SharedFlow`。用于事件广播，并明确写出 `replay` 和缓冲策略。
- `tryEmit` 在没有缓冲时会失败。不允许丢失的信号，就用 `capacity = 0` 并调用 `MutableSharedFlow` 的挂起 `emit`。
- 传给 `stateIn` 的作用域结束，流也随之结束。传请求作用域就会随请求结束而结束，所以通常注入应用生命周期的位置。
- 用 HTTP 输出实时流的选择（SSE、WebSocket）在 [SSE与WebSocket实战设计](/zh/posts/sse-vs-websocket-realtime-design/) 中比较过。

## 5. Spring Boot 4.2 与 Framework 7.1 集成及虚拟线程

### 5.1 基准

| 项目 | 以 Spring Boot 4.2.0 为基准 | 备注 |
|---|---|---|
| Spring Framework | `7.1.0` | 补丁 `7.1.1` |
| Kotlin | `2.4.21` | BOM 管理。最低基准 2.2（`apiVersion`、`languageVersion=2.2`） |
| kotlinx.coroutines | `1.11.0` | BOM 管理。1.12.0 仍是 rc01 |
| `io.micrometer:context-propagation` | `1.2.1` | 协程自动上下文传播所需 |
| `org.jspecify:jspecify` | `1.0.1` | 自动转换为 Kotlin null-safety |
| 补丁版本 | `4.2.1`（2026-12-18） | 4.2.0 于 2026-11-19 发布 |

Spring Boot 4.0 与 Framework 7.0 以 Kotlin 2.2 为基准，4.1 用 Kotlin 2.3，**4.2 与 Framework 7.1 利用 Kotlin 2.4**。做库时把 stdlib 基准定在 2.2（编译器选项 `apiVersion`、`languageVersion=2.2`），应用直接用 4.2 管理的 2.4.21 即可。4.2.0 同样把 coroutines 升到 1.11.0。

### 5.2 Kotlin 2.4 配置 —— 注解目标与 JSpecify

**注解目标。** 从 Kotlin 2.2 起默认的 use-site 目标规则变了，`@Email` 这类注解也开始作用到构造参数上；2.2～2.3 需要显式加上 `-Xannotation-default-target=param-property`。**Kotlin 2.4.0** 起新规则成为默认——作用于 `param` 和 `property`，仅当 `property` 不适用时才用 `field`。

```kotlin
kotlin {
    compilerOptions {
        // 让 Kotlin 2.2、2.3 与 2.4 行为一致。2.4.0+ 已是默认值，无需添加
        freeCompilerArgs.add("-Xannotation-default-target=param-property")
    }
}
```

这个变化对业务代码重要，是因为 Jakarta Bean Validation。以前构造属性上漏写 `@field:`，校验就会默默失效；现在注解同时落到 `@param` 和 `@field`，校验会生效。可能出现“以前能通过的非法请求现在返回 400”的变化，从 2.2、2.3 升上来的团队先跑边界校验测试。退回旧规则的临时退路是 `-Xannotation-default-target=first-only`。

**JSpecify。** Spring Framework 7 用 JSpecify 注解声明 API 的可空性，Kotlin 2.1+ 自动转换为 Kotlin 的 null-safety。Spring、Reactor、Micrometer API 中的平台类型实际已经消失，可能返回 null 的地方会显示为 `T?`。旧代码里用 `!!` 强压的地方，编译器会给出警告或错误。

**插件。** `kotlin("plugin.spring")` 自动为 `@Configuration`、`@Component` 类应用 `all-open`。`kotlin("plugin.noarg")` 为 JPA 实体生成构造函数。两者都保留。

### 5.3 WebFlux 协程控制器

Spring Framework 在 WebFlux 与 Spring MVC 中都支持 `suspend` 函数和 `Flow` 返回值。先看 WebFlux 形式。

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

- `suspend fun` 替代 `Mono<T>`，`Flow<T>` 替代 `Flux<T>`。返回值可能为空就用 `T?`。
- `coRouter { }` 和 `CoWebFilter` 属于 WebFlux 函数式 API。

```kotlin
@Bean
fun orderRoutes(handler: OrderHandler) = coRouter {
    GET("/orders", handler::list)
    GET("/orders/{id}", handler::get)
}
```

- `CoWebFilter` 可以按请求定制协程上下文（调度器等）。Spring 把协程适配为 Reactor 的那一点（`CoroutinesUtils#invokeSuspendingFunction`）默认调度器是 `Dispatchers.Unconfined`，第一次挂起前在请求线程上运行。把阻塞调用留在这条路径上会堵住事件循环，所以按 3.4 节用 `withContext` 隔离。
- 把 `Flow<T>` 输出为 SSE 或 JSON 流的选择以及反向代理缓冲，在 [SSE与WebSocket实战设计](/zh/posts/sse-vs-websocket-realtime-design/) 中整理过。

### 5.4 上下文传播 —— traceId 与 MDC

协程会切换线程，放在 `ThreadLocal` 里的 traceId、MDC、安全上下文不会自动跟到下一个线程。Spring Boot 4.0 与 Framework 7.0 为协程加入了自动上下文传播。

```yaml
spring:
  reactor:
    context-propagation: auto
```

```kotlin
implementation("io.micrometer:context-propagation")
```

两者都具备时，`CoroutinesUtils#invokeSuspendingFunction` 会在开启 `Hooks.enableAutomaticContextPropagation()` 的状态下调用 suspend 函数，切换调度器后 Micrometer Observation、traceId、MDC 也能接上。自己创建的协程（`launch`、`flow`、`withContext`）由 `PropagationContextElement` 承担同样的职责。

- **自己管理 MDC 时** —— `kotlinx-coroutines-slf4j` 的 `MDCContext()` 把当前线程的 MDC 带进协程上下文，并在每次调度器切换时恢复。

```kotlin
withContext(MDCContext(mapOf("orderId" to id.toString()))) {
    log.info("开始处理订单")      // 日志格式包含 %X{orderId} 时会一并输出
}
```

- **1.12.0-rc01** 为 `MDCContext` 增加了 `plus` 运算符（#4600），合并两个映射的代码更短。
- 标在 `@Scheduled` 上的 `suspend` 函数，从 Framework 7.0 起也通过 `PropagationContextElement` 接上可观测性。
- 只看线程名已经分不清是哪个协程。把 `CoroutineName("order-$id")` 放进上下文，并把协程名写进 NDJSON 日志字段，线上追踪会容易得多。结构化日志配置见 [结构化日志与指标实战设计](/zh/posts/structured-logging-and-metrics-design/)。
- Span 如何跨协程边界延续，见 [OpenTelemetry分布式追踪实战](/zh/posts/opentelemetry-distributed-tracing-design/)。

### 5.5 Spring MVC + 虚拟线程 vs WebFlux + 协程

两个工具在不同层解决同一个问题（少占线程、代码好读）。判断标准是**你已经在哪个技术栈上**。

| 维度 | Spring MVC + Virtual Threads | WebFlux + Kotlin Coroutines |
|---|---|---|
| 开启方式 | `spring.threads.virtual.enabled=true`，JDK 21+（推荐 24+） | `kotlinx-coroutines-core`、`kotlinx-coroutines-reactor`，WebFlux starter |
| 代码风格 | 现有同步代码不动，JDBC、MyBatis、JPA 可用 | 用 `suspend`、`Flow` 把异步 API 写成顺序语法 |
| 阻塞调用 | 阻塞期间虚拟线程释放载体线程 | 接近禁区——用 `withContext(IO)` 隔离，不让事件循环被堵 |
| 并发限制 | 没有池——`@ConcurrencyLimit`、`Semaphore`、HikariCP | 结构化并发加 `limitedParallelism`，也可用 `@ConcurrencyLimit` |
| 取消与超时 | 线程中断、客户端超时 | 结构化取消、`withTimeout`、`withTimeoutOrNull` |
| 流与背压 | `SseEmitter`、返回 `Flux` | 返回 `Flow`，`buffer`、`conflate`、`collectLatest` |
| 调试 | 熟悉的线程堆栈 | 协程调试器、`DebugProbes`、堆栈恢复 |
| 适合场景 | MVC + JDBC 的现有服务，Kotlin 也可用 | 已在 WebFlux/Reactor、外部 API 多多调用、流式场景 |

- 已经在 WebFlux 或 Reactor 上运行的，协程是正确选择。虚拟线程不是从响应式栈迁出的路径。
- MVC + JDBC 的服务用虚拟线程就够了，Kotlin 也照常可用。两者都提供好读的顺序式风格；协程额外提供作用域、调度器、取消、结构化并发以及 `Flow`、`Channel`。
- MVC 里 `suspend` 控制器也能运行，但默认调度器是 `Dispatchers.Unconfined`，而 Servlet 线程除非是虚拟线程，否则依然被阻塞调用绑住。“MVC + 协程”不能替代开启虚拟线程。
- 打开虚拟线程后瓶颈转移到 HikariCP 连接与下游的过程，以及固定（pinning），在 [Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/) 中整理过。官方 FAQ 也明确给出“已在 WebFlux、Reactor 就用协程，MVC、JDBC 就用虚拟线程”的标准，并强调等待中的请求虽然释放载体线程，**却仍占着数据库连接**，连接池、超时和并发限制依旧必要。

### 5.6 请求处理路径对比

```mermaid
flowchart TB
  R["HTTP 请求"] --> M["Spring MVC + Virtual Threads<br/>spring.threads.virtual.enabled=true"]
  R --> W["WebFlux + Coroutines<br/>suspend 与 Flow 控制器"]
  M --> M1["每个请求一个虚拟线程<br/>JDBC、MyBatis 照常调用"]
  W --> W1["事件循环加 suspend<br/>用 WebClient、R2DBC 做异步"]
  M1 --> M2["瓶颈: HikariCP 池与下游限额<br/>用 @ConcurrencyLimit 封顶"]
  W1 --> W2["瓶颈: 会不会堵住事件循环<br/>阻塞用 withContext(IO) 隔离"]
  M2 --> C["共同点: 超时预算、连接池、重试、熔断器"]
  W2 --> C
  C --> O["可观测性: traceId 与 MDC 传播"]
```

虚拟线程不进池，所以“同时能跑多少虚拟线程”没有默认上限。Spring Framework 7.0 的 `@ConcurrencyLimit` 正好填上这个位置。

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

- 默认策略是 `BLOCK`（达到上限就等待），等待时间由 Framework 7.1.1 的 `accessTimeout` 决定。想快速拒绝，用 `policy = ThrottlePolicy.REJECT`（7.0.3+）。
- 定额度时看的不是 CPU 核数，而是**要保护的资源**：数据库连接池、外部 API 每秒限额、重 CPU 运算。

### 5.7 连接池与超时预算

| 层次 | 示例 | 在哪里设置 |
|---|---|---|
| 网关、ALB | 10 秒 | 基础设施配置 |
| 整个协程 | `withTimeout(5.seconds)` | 控制器或服务入口 |
| 外部 HTTP 响应 | 2 秒 | `responseTimeout` 或 `awaitBody` 外面的 `withTimeout` |
| 连接等待 | 1 秒 | `spring.datasource.hikari.connection-timeout` |
| 查询 | 2 秒 | `statement_timeout`、`@Transactional(timeout = ...)` |
| 连接池大小 | 10～16 | `maximum-pool-size`，以实测调整 |

最外层的预算必须始终大于内层。协程的 `withTimeout` 要比**内部客户端与连接等待的超时长**才有意义。反过来，若连接等待（1 秒）超过整体预算（5 秒），就会变成排队而不是快速失败。分层计算与 HikariCP 调优公式见 [超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)。

### 5.8 配置示例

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
      enabled: false   # 选择了 WebFlux + Coroutines 就不开启
```

若选 MVC + 虚拟线程，则反过来设 `spring.threads.virtual.enabled: true`，并用 `@ConcurrencyLimit` 或 `Semaphore` 限制并发，而不是控制器线程池。两者同时开启会在虚拟线程之上再叠协程，成为混合运行时，所以团队要定下一个基准。

## 6. 测试、可观测性与实战清单

### 6.1 `runTest` 与虚拟时间

`runTest` 不会真正等待 `delay`，而是推进测试调度器的虚拟时钟。

```kotlin
class RetryPolicyTest {

    @Test
    fun `重试在虚拟时间上运行`() = runTest {
        var attempts = 0
        val result = retrying(maxAttempts = 3, delayMillis = 1_000) {
            attempts++
            if (attempts < 3) throw IOException("boom")
            "ok"
        }
        assertEquals("ok", result)
        assertEquals(2_000, currentTime)   // 两次 delay，实际等待为 0
    }
}
```

- 测试体在 `TestScope` 中运行，默认调度器是 `StandardTestDispatcher`。用 `advanceTimeBy(ms)` 推进时钟，`runCurrent()` 执行同一时刻的任务，`advanceUntilIdle()` 处理所有预约工作。
- 要让 `delay` 跟着虚拟时间走，代码必须运行在**测试调度器的调度器**上。`withContext(Dispatchers.IO)` 里的真实等待不会被虚拟时间缩短。
- `kotlinx-coroutines-test` 在 **1.11.0** 提高了一些 API 的过时级别（#4604），还有遗留迁移的话趁现在清理。
- JUnit 与 Spring Boot 测试策略整体见 [Spring Boot测试实战策略](/zh/posts/spring-boot-testing-strategy/)。

### 6.2 `backgroundScope` 与收集 StateFlow

在测试中持续收集 `StateFlow` 或 `SharedFlow` 的协程不会结束。如果 `runTest` 等它，测试永远结束不了。这时把它放到 `backgroundScope` 上。

```kotlin
@Test
fun `按顺序收集状态变化`() = runTest {
    val state = MutableStateFlow(0)
    val seen = mutableListOf<Int>()

    backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) {
        state.toList(seen)
    }

    state.value = 1
    state.value = 2
    assertEquals(listOf(0, 1, 2), seen)
    cancel()   // 可选：想显式停止时
}
```

- `backgroundScope` 上的协程在测试结束时被取消。测试体不等它们，适合无限收集。
- **1.12.0-rc01** 修复了 `runTest` 取消 `backgroundScope` 后**不等剩余协程结束**的问题（#4685）。此前迟到的协程异常可能以 `UncaughtExceptionsBeforeTest` 形式冒到下一个测试里。在 1.11.0 上，测试末尾手动调用 `backgroundScope.coroutineContext[Job]!!.cancelAndJoin()` 能达到同样效果。
- 用 `UnconfinedTestDispatcher(testScheduler)` 可以立即开始收集 `StateFlow`，避开初始值被漏掉的竞争。

### 6.3 DebugProbes —— 转储仍在运行的协程

测试卡住，或线上不知道协程堵在哪里时，用 `kotlinx-coroutines-debug` 的 `DebugProbes`。

```kotlin
@Test
fun `找出卡住的协程`() {
    DebugProbes.install()
    try {
        DebugProbes.dumpCoroutines()        // 把活着的协程堆栈打印到标准输出
    } finally {
        DebugProbes.uninstall()
    }
}
```

- `DebugProbes.enableCreationStackTraces` 默认是 true，转储里会带上每个协程**在哪里创建**。也可以用 JVM 选项 `-Dkotlinx.coroutines.debug=on` 启用。
- `DebugProbes` 有开销，不要长期开在线上，只在故障排查与测试中使用。
- **1.12.0-rc01** 提升了运行（#4715）与挂载（#4619）DebugProbes 的性能。1.10.0 去掉了 byte-buddy 的 shade，`AgentPremain` 移到了 `kotlinx.coroutines.debug.internal.AgentPremain`（#4247）。
- 它与 2.5 节的堆栈恢复不同：恢复在**异常跨协程边界**时丰富堆栈，DebugProbes 看的是**所有挂起协程**的堆栈。

### 6.4 可观测性 —— OpenTelemetry 与协程

- 有了 5.4 节的 `spring.reactor.context-propagation=auto` 与 `context-propagation` 依赖，在 `suspend` 控制器开始的 span 能跨过 `withContext`、`async` 继续。
- 自己启动的后台任务，需要手动加 `PropagationContextElement` 或 `Observation.observe`，或者在注入作用域时一并带上上下文元素。
- 用 `CoroutineName`、`MDCContext` 附上协程级上下文，把 `traceId`、`spanId`、`orderId` 写成日志字段。配置见 [结构化日志与指标实战设计](/zh/posts/structured-logging-and-metrics-design/) 与 [OpenTelemetry分布式追踪实战](/zh/posts/opentelemetry-distributed-tracing-design/)。
- 停机时要等待运行中的协程。取消作用域并等待子协程的顺序见 [优雅停机实战设计](/zh/posts/graceful-shutdown-design/)。

### 6.5 症状对照

| 症状 | 常见原因 | 处理 |
|---|---|---|
| 请求取消或超时后支付、查询仍在继续 | `runCatching`、`catch (Exception)` 吞掉 `CancellationException` | 重新抛出取消异常（2.2 节） |
| 一个失败把无关任务也取消 | 包在同一个 `coroutineScope` 或共享 Job | 用 `supervisorScope`、`SupervisorJob` 隔离 |
| 不知道异常从哪来 | `async` 漏了 `await`、未实现堆栈恢复 | `await`、`supervisorScope`、`StackTraceRecoverable` |
| 日志没有 traceId | 未配置上下文传播、漏了 `MDCContext` | `spring.reactor.context-propagation=auto` 加依赖 |
| 整体响应变慢 | 在 `Default` 线程上做 JDBC、阻塞调用 | `withContext(Dispatchers.IO)` 或专用 `limitedParallelism` |
| 只有某个 API 饥饿 | 在 `limitedParallelism` 视图内重入同一视图 | 拆分视图、去掉嵌套调用、升级 1.12 GA |
| 超时后任务仍在继续 | `withTimeout` 是协作式的，不会停下阻塞 | `runInterruptible`、客户端超时、`statement_timeout` |
| 测试结束不了 | 真实 `delay` 等待；无限收集让 `runTest` 干等 | `runTest` 与虚拟时间、`backgroundScope` |
| MDC 值串到其他请求 | 调度器切换时 MDC 未传播 | `MDCContext()`、自动上下文传播 |

### 6.6 12 项清单

1. 所有创建协程的地方都有父作用域——没有 `GlobalScope`、`launch(Job())`
2. 请求路径上没有 `runBlocking`
3. 需要隔离失败的地方用了 `supervisorScope`、`SupervisorJob`，其余用 `coroutineScope`
4. 没有吞掉 `CancellationException` 的 `runCatching`、`catch (Exception)`
5. `finally` 清理块用 `withContext(NonCancellable)` 或 `nonCancellable` 包裹
6. 每个 `async` 都有对应的 `await`，或被 `supervisorScope` 隔离
7. 根作用域带上了 `CoroutineExceptionHandler` 与日志
8. 阻塞调用被隔离到 `Dispatchers.IO` 或专用 `limitedParallelism` 视图
9. 使用与外部限额匹配的 `limitedParallelism(n, 名称)`
10. 分层 `withTimeout` 预算由外向内递减
11. 热流用 `stateIn`、`shareIn` 共享，并选定了 `SharingStarted`
12. 用 `runTest`、`backgroundScope` 测试；traceId 与 `CoroutineName` 进入日志

### 6.7 延伸阅读

- [Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/)——`spring.threads.virtual.enabled` 改变了什么，瓶颈如何转移
- [超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)——分层超时预算与 HikariCP 调优
- [熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)——重试风暴与失败传播
- [OpenTelemetry分布式追踪实战](/zh/posts/opentelemetry-distributed-tracing-design/)——跨异步边界的 traceId 传播
- [结构化日志与指标实战设计](/zh/posts/structured-logging-and-metrics-design/)——MDC、JSON 日志与高基数
- [SSE与WebSocket实战设计](/zh/posts/sse-vs-websocket-realtime-design/)——把 `Flow` 流式输出到 HTTP
- [Spring Boot测试实战策略](/zh/posts/spring-boot-testing-strategy/)——上下文缓存、Testcontainers、异步验证
- [Spring @Transactional实战指南](/zh/posts/spring-transactional-pitfalls/)——事务边界与 `REQUIRES_NEW`
- [优雅停机实战设计](/zh/posts/graceful-shutdown-design/)——停机时等待在途任务的顺序

