---
layout: post
title: "熔断器与重试实战设计：Resilience4j状态机、Aspect顺序与防止重试风暴"
summary: "三层各重试三次，会把一次故障放大成27倍流量。看清Resilience4j 2.4.0的默认值与Aspect顺序如何统计失败，并用截止时间、退避与异常分类挡住重试风暴。"
image: /img/og/circuit-breaker-and-retry-design-zh.png
image_alt: "熔断器与重试实战设计：Resilience4j状态机、Aspect顺序与防止重试风暴"
category: 开发
lang: zh
ref: circuit-breaker-and-retry-design
permalink: /zh/posts/circuit-breaker-and-retry-design/
---

<dl class="facts">
  <div><dt>failureRateThreshold</dt><dd>50<small>%</small></dd></div>
  <div><dt>minimumNumberOfCalls</dt><dd>100<small>次</small></dd></div>
  <div><dt>maxAttempts</dt><dd>3<small>次</small></dd></div>
  <div><dt>waitDuration</dt><dd>500<small>ms 固定</small></dd></div>
</dl>

## “加了重试，故障反而更大”

库存服务开始变慢。原本 200ms 返回的调用变成 2 秒、5 秒。客户端团队为了扛住偶发抖动加了 3 次重试；网关也配了 3 次重试；我们服务内部调用库存 API 的地方还有 3 次重试。

库存服务短暂停顿后恢复时，它收到的请求量是平时的**27 倍**（3 × 3 × 3）。它再次倒下，而我们给自己制造了一场 DDoS。

常见的处方是“把重试降到 1 次”。这只是答案的一部分，因为去掉重试会把每一次网络抖动直接变成用户可见的错误。真正需要的是这套设计：**什么时候重试、什么时候放弃、什么时候干脆不发起调用。**

本文以 Resilience4j 2.4.0 为准讲这三件事：状态机的默认值怎样统计失败，Spring 的 Aspect 顺序怎样悄悄改变这个统计，以及截止时间、退避和异常分类如何阻止重试把故障放大。

本文是前两篇的延续。分层超时预算见[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)，让重试安全的前提见[API 幂等键实战设计](/zh/posts/idempotency-key-design/)。

## 1. 状态机：三道门

熔断器名副其实：失败累积到一定程度，它**切断调用本身**。关键点在于，切断不是“返回一个错误”，而是“不碰网络，立刻返回”。请求不再落到已经死掉的服务上，那个服务因此获得恢复时间，我们的线程也不会被占住。

```mermaid
stateDiagram-v2
    [*] --> CLOSED
    CLOSED --> OPEN: 失败率或慢调用率超过阈值
    OPEN --> HALF_OPEN: waitDurationInOpenState 结束后的第一次调用
    HALF_OPEN --> CLOSED: 允许的试探调用全部成功
    HALF_OPEN --> OPEN: 任一试探调用失败或过慢
    CLOSED --> DISABLED: 通过配置强制解除
    DISABLED --> CLOSED
```

- **CLOSED**：放行所有调用，把结果记入滑动窗口。
- **OPEN**：不放行，直接抛出 `CallNotPermittedException`。不经过网络，响应时间在微秒级。
- **HALF_OPEN**：只允许 `permittedNumberOfCallsInHalfOpenState`（默认 10）次试探，再根据结果决定关闭还是重新打开。
- `DISABLED`、`FORCED_OPEN`、`METRICS_ONLY` 用于运维中的手动控制。

有一个容易漏掉的默认值：`automaticTransitionFromOpenToHalfOpenEnabled` 默认为 **false**。OPEN 到 HALF_OPEN 的迁移不使用后台线程，而是**下一次调用到来时**检查已过时间再迁移。这意味着夜里没有流量时熔断器会长时间停在 OPEN——这是有意的设计：没有调用就没什么可试探的。

`FORCED_OPEN` 在依赖方计划维护时很有用。反过来，`METRICS_ONLY` 只统计不拦截，适合在引入新熔断器时**先观察几天**：先在这个模式下跑，再决定阈值，比直接开启拦截安全得多。

## 2. 默认值决定了一次故障的大小

完全不改动 `CircuitBreakerConfig` 时，适用下面这些值（v2.4.0 源码）。

| 配置 | 默认值 | 常见误解 |
|---|---|---|
| `failureRateThreshold` | 50% | 一半调用失败才打开，对多数 API 太宽松 |
| `slowCallRateThreshold` | **100%** | 阈值是 100% 时，慢调用检测等于关闭 |
| `slowCallDurationThreshold` | 60 秒 | 对预算 1~2 秒的 API 毫无意义 |
| `slidingWindowType` | `COUNT_BASED` | 窗口是最近 100 次调用，不是最近一段时间 |
| `slidingWindowSize` | 100 | 流量小时这个窗口能横跨几小时 |
| `minimumNumberOfCalls` | 100 | 达不到这个样本量，熔断器**绝不会**打开 |
| `permittedNumberOfCallsInHalfOpenState` | 10 | 用 10 次调用判断是否恢复 |
| `waitDurationInOpenState` | 60 秒 | 打开后等一分钟 |
| `maxWaitDurationInHalfOpenState` | 0 秒 | 0 表示无上限，可以无限停在 HALF_OPEN |
| `automaticTransitionFromOpenToHalfOpenEnabled` | false | 由下一次调用触发迁移 |
| `ignoreExceptions` | 无 | 所有异常都算失败 |

### 2.1 `minimumNumberOfCalls = 100`：熔断器为什么不开

这是最常踩的坑。样本量低于 `minimumNumberOfCalls` 时，失败率返回 **-1**，状态机把它当作“未达阈值”。

```java
// CircuitBreakerMetrics.getFailureRate()
int bufferedCalls = snapshot.getTotalNumberOfCalls();
if (bufferedCalls == 0 || bufferedCalls < minimumNumberOfCalls) {
    return -1.0f;   // → BELOW_MINIMUM_CALLS_THRESHOLD，熔断器保持关闭
}
```

对一个每分钟 5 次的内部 API，攒满 100 次要 20 分钟。这 20 分钟里即使下游完全宕机，熔断器仍是 CLOSED，每个请求都要等到超时。**装了熔断器却什么都没发生，通常就是这个值。**

流量低的 API 把 `minimumNumberOfCalls` 降到 10~20，并同步缩小 `slidingWindowSize`。要维持的关系是 `minimumNumberOfCalls ≤ slidingWindowSize`。

### 2.2 `slowCallRateThreshold = 100%`：慢调用检测是关着的

阈值是 100 意味着“每一次调用都慢”才会触发。实际上要么失败率先涨上去，要么什么都没发生。默认的 `slowCallDurationThreshold` 60 秒也远超多数接口预算。

延迟型故障在失败率里体现得很差，因为 3 秒才返回但成功的调用会被记为成功。可这些 3 秒会累积，占满线程，然后失败才开始出现。**慢调用是故障的预告片，应该比失败率先被捕获。**

```yaml
resilience4j:
  circuitbreaker:
    instances:
      inventory:
        failure-rate-threshold: 50
        slow-call-rate-threshold: 50
        slow-call-duration-threshold: 1s      # 与 read timeout 同一量级
        sliding-window-type: COUNT_BASED
        sliding-window-size: 30
        minimum-number-of-calls: 15
        permitted-number-of-calls-in-half-open-state: 5
        wait-duration-in-open-state: 10s
        max-wait-duration-in-half-open-state: 30s
        register-health-indicator: true
```

注意 `slowCallDurationThreshold` 量的是**一次调用的总耗时**。如果重试在熔断器外面，一次测量会包含 3 次尝试，那么 1 秒的 read timeout 加 3 次尝试就意味着超过 3 秒即为慢调用。这个值要结合重试次数来定。

### 2.3 `COUNT_BASED` 与 `TIME_BASED`

| | `COUNT_BASED` | `TIME_BASED` |
|---|---|---|
| 窗口单位 | 最近 N 次调用 | 最近 N 秒 |
| 流量上升时 | 窗口变短（反应更快） | 窗口长度不变 |
| 流量下降时 | 窗口变长（反应变钝） | 可能样本不足 |
| 适合 | 流量稳定的 API | 突发流量大的 API |

流量稳定时 `COUNT_BASED` 更好解释。但凌晨流量骤降的时段样本会不足，熔断器变钝。这种环境下用 `TIME_BASED`，把 `slidingWindowSize` 按秒来读（例如 60）。

v2.4.0 还加入了滑动窗口的同步策略：默认 `SYNCHRONIZED`，也可以选 `LOCK_FREE`，用 CAS 不加锁地聚合。不过 `TIME_BASED` + `LOCK_FREE` 且 `slidingWindowSize` 小于 2 的配置会被校验拒绝。它没有暴露为 Spring 配置属性，需要时通过 `CircuitBreakerConfig.custom()` 或自定义器指定。

## 3. Resilience4j 2.4.0：版本与线程

本文的基准版本是 **2.4.0**（2026 年 3 月 14 日发布），最新稳定版，包含支持 Spring Boot 4 / Spring Cloud 5 的 `resilience4j-spring-boot4` 模块。2.3.0（2025 年 1 月 3 日）有两处变化：

- **`Synchronized` → `ReentrantLock`**：避免虚拟线程进入 `synchronized` 块后占住载体线程的 pinning 问题。
- **无锁滑动窗口**：内部聚合改为基于 CAS 的实现。

在 Java 21 以上开启虚拟线程时，这个变化能感受到。熔断器和重试是所有请求都要经过的位置，那里一旦发生 pinning，虚拟线程的收益就在那一点上消失了。

```gradle
dependencies {
    implementation platform("io.github.resilience4j:resilience4j-bom:2.4.0")
    implementation "io.github.resilience4j:resilience4j-spring-boot4"
    implementation "org.springframework.boot:spring-boot-starter-aop"
    implementation "org.springframework.boot:spring-boot-starter-actuator"
}
```

用 BOM 可以避免 `resilience4j-circuitbreaker`、`retry`、`micrometer` 版本错位。缺少 AOP starter 时，`@CircuitBreaker`、`@Retry` 会被静默忽略：Bean 不会被注册，但也不会报错。

## 4. Aspect 顺序：同一次失败被数几次

这是本文的核心。把 `@Retry` 和 `@CircuitBreaker` 加在同一个方法上会产生两个 AOP 代理，**哪个在外面**决定了失败怎么统计。默认顺序如下。

```mermaid
flowchart TB
  R["Retry Aspect<br/>retryAspectOrder = LOWEST_PRECEDENCE - 5"]
  C["CircuitBreaker Aspect<br/>- 4"]
  L["RateLimiter Aspect<br/>- 3"]
  T["TimeLimiter Aspect<br/>- 2"]
  B["Bulkhead Aspect<br/>- 1"]
  F["实际方法调用"]
  R --> C --> L --> T --> B --> F
```

在 Spring 中，`Ordered` 的值**越小越靠外**。2.4.0 的默认值如下。

| 属性 | 默认值 | 默认链中的位置 |
|---|---|---|
| `resilience4j.retry.retryAspectOrder` | `Ordered.LOWEST_PRECEDENCE - 5` | 最外层 |
| `resilience4j.circuitbreaker.circuitBreakerAspectOrder` | `- 4` | 第二层 |
| `resilience4j.ratelimiter.rateLimiterAspectOrder` | `- 3` | 第三层 |
| `resilience4j.timelimiter.timeLimiterAspectOrder` | `- 2` | 第四层 |
| `resilience4j.bulkhead.bulkheadAspectOrder` | `- 1` | 最内层 |

也就是说，默认情况下**Retry 包住 CircuitBreaker**。三次尝试全部失败时，熔断器记录 **3 次**失败。反过来让 CircuitBreaker 在外层，整个重试组只记 **1 次**。

### 4.1 为什么默认把 Retry 放在外面

这个顺序不是疏忽，而是维护者的意图。Resilience4j 维护者 RobWin 在 issue #2383 中这样回答：

> “如果系统已经不可用，而熔断器还处于关闭状态，我希望把每个请求都算作一次失败，而不是把 3 次以上的重试算成一次失败。那并不能阻止重试风暴。”

含义是：当下游已经挂了、我们的熔断器还是 CLOSED 时，**尽快打开是第一优先**。把三次重试压成一次会让失败率看起来只有三分之一，熔断器迟迟不开，重试流量继续外发。按每次尝试计数则失败率提高到三倍，熔断器开得更快。

这个默认行为也已写进文档（#2387、#2444）。代价是：**Actuator 指标中 `kind="failed"` 的值会大于真实的用户失败数。** 在仪表盘上读失败率的人都必须知道这一点。

### 4.2 想反过来时

如果你希望“瞬时抖动由重试吸收，**只有重试全部失败才算一次**逻辑失败”，就把顺序调换。

```yaml
resilience4j:
  circuitbreaker:
    circuitBreakerAspectOrder: 1
  retry:
    retryAspectOrder: 2
```

绝对值不重要，**相对顺序**才重要；熔断器的值小于重试，它就在外层。这时会出现相反的现象：下游挂了熔断器开得晚，重试流量会更多地外泄。所以做这个选择时要同时调整：

- 降低 `failureRateThreshold`（例如 30%）；
- 减小 `minimumNumberOfCalls`，让判断更快；
- 重试只在**一层**做（见 4.5）。

### 4.3 用代码控制顺序

不用注解、自己组装装饰器，顺序就会显示在代码里。放在外层的先包裹。

```java
Supplier<Invoice> call = () -> billingClient.charge(orderId);

// 与默认一致：Retry 在外，熔断器按每次尝试计失败
Supplier<Invoice> retryOutside = Retry.decorateSupplier(
        retry, CircuitBreaker.decorateSupplier(circuitBreaker, call));

// 反过来：CircuitBreaker 在外，整个重试组记 1 次
Supplier<Invoice> circuitBreakerOutside = CircuitBreaker.decorateSupplier(
        circuitBreaker, Retry.decorateSupplier(retry, call));
```

好处是顺序能在评审中看见。`application.yml` 里的两个数字很容易被略过。

还有一个注意点：在同一个类里用 `this.other()` 调用不会走代理，注解会被**静默忽略**。如果感觉熔断器没生效，先查这里。

## 5. 防止重试风暴的五条规则

`RetryConfig` 的默认值是 `maxAttempts = 3`（含首次调用）、`waitDuration = 500ms` 固定，并且**所有异常都可重试**。三者叠加就会形成风暴。

```mermaid
flowchart TB
  U["用户或外部客户端<br/>重试 3 次"] --> G["API 网关<br/>重试 3 次"]
  G --> S["本服务 A<br/>HTTP 客户端重试 3 次"]
  S --> H["下游服务 B<br/>超出处理能力"]
  H --> X["响应变慢与 5xx"]
  X --> S
  X --> G
  X --> U
  N["放大：3 × 3 × 3 = 27 倍<br/>再乘以实例数"] -.-> H
```

### 5.1 固定 500ms 是同步的重试

所有实例在同一刻失败，就会在 500ms 后**同时**再次涌来。对正在倒下的服务来说，这是一波接一波规则的浪。指数退避加抖动能把浪打散。

```yaml
resilience4j:
  retry:
    instances:
      inventory:
        max-attempts: 3
        wait-duration: 300ms
        enable-exponential-backoff: true
        exponential-backoff-multiplier: 2.0
        exponential-max-wait-duration: 2s
        enable-randomized-wait: true
        randomized-wait-factor: 0.5
        ignore-exceptions:
          - com.example.order.BusinessException
          - org.springframework.web.client.HttpClientErrorException
```

等待时间变为 300ms → 600ms → 1.2 秒，`randomizedWaitFactor: 0.5` 让每个值在 ±50% 内浮动。上限（`exponentialMaxWaitDuration`）用来保证重试不突破请求预算。

`randomizedWaitFactor` 必须在 0 到 1 之间，否则 `IllegalArgumentException` 会让应用无法启动。省略 `exponentialBackoffMultiplier` 时默认 1.5。

### 5.2 你在重试根本不会成功的异常

默认会重试一切。但 `400 Bad Request` 或“余额不足”这类业务异常，发多少次结果都一样。这些重试会

- 让用户的响应多等这么久；
- 抬高熔断器的失败率，最终**连正常调用也被拦截**。

把 4xx 和业务异常放进 `ignore-exceptions`。如果在 `retry-exceptions` 和 `ignore-exceptions` 里写同一个类型，哪个生效取决于版本设置，所以只写在一处。

### 5.3 非幂等写操作不要重试

支付、下单这类 `POST`，重试就是重复请求。网络超时不是“失败”，而是**“结果未知”**：服务器可能已经扣款，只是响应丢了。

要重试就必须带上[幂等键](/zh/posts/idempotency-key-design/)，让服务器只处理一次。不带键的重试是在拿钱赌运气。

### 5.4 只在截止时间内重试

重试不是免费的：每次尝试加一个超时，每个间隔加一段退避。以 5 秒的请求预算为例。

```text
单次尝试 = connect 500ms + read 1500ms = 2.0 秒
三次尝试 = 2.0 × 3 = 6.0 秒
退避合计 = 300ms + 600ms = 0.9 秒
最坏响应时间 = 6.9 秒   ← 已经超出 5 秒预算
```

当这个数字超出预算时，用户早已收到 504 离开，我们才开始第三次尝试。只有两个选择：把 `read-timeout` 降到 800ms 让总和落进预算，或把 `max-attempts` 降到 2。顺序永远是**外层预算 → 内层超时 → 尝试次数**。

### 5.5 只在一层重试

这是效果最大的规则。重试只放在**拥有这次调用的那一层**：网关重试，服务就不重试；服务重试，客户端就不重试。多层各自重试会变成乘法。

如果网关或服务网格能集中管理策略，就把重试交给它，应用层专注幂等和熔断。gRPC 那种用重试预算（`maxTokens`、`tokenRatio`）限制“重试占总请求的比例”的做法也是同一个思路：给重试设上限，让它无法放大故障。

## 6. 降级：把“被拦截”和“真失败”分开

`fallbackMethod` 把异常换成另一种响应。这里最重要的区分是**被拦截的调用**（`CallNotPermittedException`）和**失败的调用**，对用户来说含义不同。

```java
@Service
public class BillingService {

    @CircuitBreaker(name = "billing", fallbackMethod = "chargeFallback")
    @Retry(name = "billing")
    public Invoice charge(String orderId, Money amount) {
        return billingClient.charge(orderId, amount);
    }

    // 熔断器打开，调用被拦截：诚实地告诉用户“现在不行”
    private Invoice chargeFallback(String orderId, Money amount,
                                   CallNotPermittedException e) {
        log.warn("billing circuit open, order={}", orderId);
        return Invoice.pending(orderId);   // 以“受理待处理”响应
    }

    // 调用确实失败：重试耗尽之后的失败
    private Invoice chargeFallback(String orderId, Money amount, Exception e) {
        log.error("billing failed, order={}", orderId, e);
        throw new BillingUnavailableException(orderId, e);
    }
}
```

降级方法的规则可以在源码里确认。

- 与原方法**同名、同返回类型**，参数相同，**末尾多一个 `Throwable` 子类型**。
- 有多个候选时，选异常类型为抛出异常**最近父类**的那个（上例中 `CallNotPermittedException` 走第一个，其余走第二个）。
- 名字写错不会报错：只会留下 **WARN 日志且没有降级**，原异常继续向外抛。这就是你会看到 `No fallback method match found` 的原因。

还有一个坑。在 `@Retry` 和 `@CircuitBreaker` **两边都**指定 `fallbackMethod` 时，内层（默认顺序下是熔断器）的降级先执行，外层 Retry 会把这次调用看作**成功**。本应重试的失败被降级吞掉了。降级只写在**最外层的那个 Aspect** 上。

### 6.1 与 Bulkhead、TimeLimiter 的组合

熔断器保护你免受“已死的依赖”，舱壁保护“自己的资源”，职责不同。

| 组件 | 默认值 | 挡住什么 | 用在什么时候 |
|---|---|---|---|
| CircuitBreaker | 失败率 50%、样本 100 | 对已死下游的调用 | 只要有远程依赖就应常备 |
| Bulkhead（semaphore） | 并发 25、等待 0 | 某个依赖占满你的线程 | 慢依赖旁边 |
| TimeLimiter | — | 没有响应的调用永远挂着 | 异步（`CompletionStage`）调用 |

`@TimeLimiter` 要求**返回类型是 `CompletionStage`**，加在同步方法上会抛 `CompletionStage expected.`。要给同步调用限时，请用 HTTP 客户端的 read timeout：更准确，也更少占线程。

`Bulkhead` 的默认 `maxWaitDuration` 是 **0**：没有空位就立即拒绝。这个默认通常是对的——让调用方等待正是线程堆积的来源。

## 7. 该看什么：指标与日志

熔断器不是“配完就忘”的东西。要看到它开和关，才知道阈值是否合适。Micrometer 的指标名如下。

| 指标 | 类型 | 标签 | 怎么读 |
|---|---|---|---|
| `resilience4j.circuitbreaker.state` | Gauge | `name`、`state` | `state="open"` 为 1 的时间序列表示已打开 |
| `resilience4j.circuitbreaker.calls` | Timer | `name`、`kind` | `kind` = successful、failed、ignored、not_permitted |
| `resilience4j.circuitbreaker.not.permitted.calls` | Counter | `name` | 被拦截的调用，熔断器真正起作用的量 |
| `resilience4j.circuitbreaker.buffered.calls` | Gauge | `name`、`kind` | 窗口内的样本数 |
| `resilience4j.circuitbreaker.slow.calls` | Gauge | `name`、`kind` | 慢调用数 |
| `resilience4j.circuitbreaker.failure.rate` | Gauge | `name` | 样本不足时为 -1 |
| `resilience4j.retry.calls` | Counter | `name`、`kind` | 成功与失败 × 有无重试共四种 |

`failure.rate` 显示 **-1** 不是“失败率 -1%”，而是“样本还不足以计算”。如果仪表盘把 -1 四舍五入成 0，最该看到的状态就被藏起来了。让它原样显示。

在 Prometheus 里名字会变：点变下划线，Timer 加 `_seconds_count`。

```text
# 熔断器处于打开状态的实例
resilience4j_circuitbreaker_state{state="open"} == 1

# 最近五分钟被拦截的调用比例
sum by (name) (rate(resilience4j_circuitbreaker_not_permitted_calls_total[5m]))

# 重试后仍失败的调用 —— 风暴信号
sum by (name) (rate(resilience4j_retry_calls_total{kind="failed_with_retry"}[5m]))
```

最后这个指标突然上升，说明重试正在工作，同时下游正在倒下。这个时候加重试只会更糟。

把状态迁移写成日志。

```java
@Bean
ApplicationRunner circuitBreakerLogging(CircuitBreakerRegistry registry) {
    return args -> registry.getAllCircuitBreakers().forEach(cb ->
        cb.getEventPublisher().onStateTransition(event ->
            log.warn("circuit {} : {} -> {}",
                event.getCircuitBreakerName(),
                event.getStateTransition().getFromState(),
                event.getStateTransition().getToState())));
}
```

迁移日志里一并记录**当时的失败率与样本数**（事件里可以用 `getCircuitBreaker().getMetrics()` 读到），调阈值会轻松很多。

## 8. 落地顺序

要在运行中的服务里加这套东西，按这个顺序最安全。

1. **列出每个调用需要什么。** 对每个远程依赖写下：熔断器、能否重试（幂等性）、请求预算。
2. **只保留一层重试。** 网关、网格、应用三选一，其余的关掉。
3. **决定 Aspect 顺序。** 默认（Retry 在外）指标会膨胀、熔断器开得更快；反过来指标准确但开得更慢。把理由写进注释。
4. **让 `minimumNumberOfCalls` 匹配流量。** 目标是一到两分钟的调用量，不要留 100。
5. **打开慢调用检测。** `slowCallRateThreshold` 约 50%，`slowCallDurationThreshold` 接近 read timeout。
6. **加入指数退避与抖动。** 不要保留固定 500ms。
7. **用 `ignore-exceptions` 排除 4xx 与业务异常**，别让失败率被污染。
8. **算清截止时间。** `max-attempts × (connect + read) + 退避 ≤ 请求预算`。
9. **降级只写在外层 Aspect 上**，并区分“被拦截”和“真失败”。
10. **把指标与迁移日志放上仪表盘**：`state`、`not_permitted`、`failed_with_retry`、`failure.rate`（含 -1）。
11. **先用 `METRICS_ONLY` 之类的观察模式跑几天**，确认阈值在真实流量下合理，再开启拦截。

## 结语

熔断器和重试不是“消除故障”的工具，而是**决定故障扩散范围**的工具。配错了，重试会变成负载放大器，熔断器会变成永远不会打开的装饰。

用三句话总结。

- **先怀疑默认值。** 对多数服务来说，`minimumNumberOfCalls` 的 100 和 `slowCallRateThreshold` 的 100% 等于“什么都不做”。
- **Aspect 顺序决定了失败的计量单位。** 默认把一次重试记成一次失败，这是为了阻止重试风暴而做的有意选择；要反过来，得知道自己为什么。
- **重试只在一层、只在截止时间内、只对幂等调用。** 这三条做不到，不如把重试去掉。

把这三件做对，下游倒下的那天你收到的不是 27 倍流量，而是“暂时只有这个功能不可用”的提示。
