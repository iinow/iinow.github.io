---
layout: post
title: "特性开关与阶段发布实战设计：OpenFeature、Argo Rollouts、流量切换与生命周期管理"
summary: "特性开关与阶段发布实战设计：4类开关、OpenFeature 1.23.0 Hook与OTel观测性、Argo Rollouts v1.11.0金丝雀/蓝绿与自动回滚、Expand-Contract以及开关技术债务治理。"
image: /img/og/feature-flags-progressive-delivery-design-zh.png
image_alt: "特性开关与阶段发布实战设计：OpenFeature、Argo Rollouts、流量切换与生命周期管理"
category: 开发
lang: zh
ref: feature-flags-progressive-delivery-design
permalink: /zh/posts/feature-flags-progressive-delivery-design/
---

<dl class="facts">
  <div><dt>开关类型</dt><dd>4<small>种</small></dd></div>
  <div><dt>OpenFeature</dt><dd>1.23.0</dd></div>
  <div><dt>Rollouts</dt><dd>v1.11.0</dd></div>
  <div><dt>Schema</dt><dd>Expand</dd></div>
</dl>

## 已经部署了，功能却还关着

做完一个新功能，不必把部署和发布绑在同一天。代码已经上了生产环境，但开关还关着，用户看不到；时机成熟时，只需把开关打开。**特性开关（Feature Flag）** 就是把**部署（Deployment）与发布（Release）分离**的最简单工具。

麻烦从打开开关之后开始。发布结束的开关留在代码各处，把分支翻了一倍；金丝雀发布只把 5% 的流量给了新版本，出现错误想回滚时，数据库结构已经变了，旧版本读不了。又或者滚动发布的机制齐全，却没定好看什么指标才停止，结果还是人在凌晨盯着仪表盘点批准。

本文以 OpenFeature Java SDK 1.23.0、Argo Rollouts v1.11.0 与 Gateway API 流量插件 v0.18.0、Spring Boot 4.2 为基准，整理以下内容。

1. Hodgson／Fowler 的 4 类开关，以及如何按寿命与动态性划分存储位置和清理方式
2. OpenFeature 的供应商中立 API、Provider、Hook，Spec 1.4.10 的保证与 OpenTelemetry 观测性
3. Argo Rollouts 的金丝雀、蓝绿发布，Gateway API 插件 v0.18.0，AnalysisTemplate 自动回滚
4. 让回滚不至于失效的数据库结构兼容性与 Expand-Contract
5. 用元数据与 CI 检测治理开关的技术债务

零停机部署的停机处理与健康检查已在[Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)和[Kubernetes Probe 与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/)中讨论过，这里聚焦版本之间的流量切分与功能开放。

## 1. 部署与发布的分离，以及 4 类开关

### 1.1 部署（Deployment）与发布（Release）不是一回事

**部署**是新的制品被放到运行环境里跑起来，**发布**是用户开始使用新功能。传统部署把两者捆在一起，功能代码、结构变更、配置变更一次性上线。所以一行写错，就得把整个东西回滚。

特性开关把两者分开。未完成的功能也可以合并到主干并部署（潜在代码），发布时机由产品和运维决定。出了故障，不用重新部署代码，只关掉开关，几秒内就能屏蔽功能。渐进式交付（Progressive Delivery）则在此之上加了自动化：按步骤提高流量比例，盯着指标决定继续、停止还是回滚。

### 1.2 Pete Hodgson 的四类开关

把特性开关一律当同一种东西处理，迟早要出问题。Pete Hodgson 在 martinfowler.com 的文章 *Feature Toggles (aka Feature Flags)*（2017）中，用**寿命（longevity）**和**动态性（dynamism）**两个维度把开关分成四类。

| 类型 | 寿命 | 动态性 | 典型用途 |
|---|---|---|---|
| Release Toggle | 通常几天到 1～2 周，产品开关可能更长 | 静态（开／关） | 把未完成功能合并进主干，协调上线时机 |
| Experiment Toggle | 到获得统计显著性为止（几小时到几周） | 每个请求不同（一致的分桶） | A/B 测试、界面文案与购买流程实验 |
| Ops Toggle | 大多较短，少数 kill switch 长达数年 | 运维人员即时重新配置 | 限流、关闭昂贵功能、故障缓解 |
| Permission Toggle | 可达数年 | 每个请求不同（用户、套餐、租户） | 付费功能、内部 alpha／beta、特定客户 |

Experiment Toggle 需要**一致的队列分配**，让同一用户始终走同一条代码路径。通常对 `userId` 这样的稳定键做哈希来分桶（在 OpenFeature 中这个键就是 `targetingKey`）。实验运行期间配置保持固定：中途改比例会让样本混杂，统计失效。

Permission Toggle 不是随机队列，而是把功能开放给特定用户集合。Hodgson 把先给内部员工打开叫作“香槟早午餐（Champagne Brunch）”，与随机的金丝雀发布区分开。像付费套餐功能那样延续数年的 Permission Toggle 也存在。

### 1.3 寿命与动态性不同，存储与清理方式也不同

两个维度的分界点，是实战设计的核心。

- **寿命长的 Ops、Permission Toggle** —— 放在数据库、配置管理系统、权限系统这类长期存储里。运维人员必须不部署就能即时修改（kill switch 就是“手动管理的断路器”），所以不能只写死在部署清单里。寿命长不代表不用清理，而是需要负责人、变更记录与审计。
- **寿命短的 Release Toggle** —— 是 CI/CD 与代码清理的对象。在代码里待几天就消失是正常的；100% 滚动发布完成后，把开关分支与旧代码路径一起删掉。
- **Experiment Toggle** —— 实验期间固定路由配置，按请求动态计算分桶。由实验平台负责，出结果就结束。

```mermaid
flowchart TD
  Q["把新功能放到开关后面"] --> L{"几天到 2 周内<br/>连同代码一起删掉？"}
  L -->|"是 · 上线用"| REL["Release Toggle<br/>静态开／关 · CI/CD 清理"]
  L -->|"否"| E{"计划用指标衡量<br/>A/B 结果？"}
  E -->|"是"| EXP["Experiment Toggle<br/>哈希 targetingKey · 实验期内保留"]
  E -->|"否"| P{"按用户、套餐、租户<br/>授权？"}
  P -->|"是"| PERM["Permission Toggle<br/>数据库或权限系统 · 寿命长"]
  P -->|"否"| OPS["Ops Toggle<br/>kill switch · 限流 · 配置管理"]
```

不分类地把所有开关塞进一个地方，旧 Release 开关就删不掉；反过来，kill switch 只能靠部署代码来开关。加开关之前，先过一遍这棵决策树。

## 2. OpenFeature 1.23.0 —— 供应商中立的 API 与 Spring Boot 集成

### 2.1 为什么用 OpenFeature 而不是供应商 SDK

把供应商 SDK 直接写进代码，换一个开关管理工具，整个代码都得跟着换。CNCF 的 **OpenFeature** 把开关评估 API、SDK 和 Provider 接口标准化的方式切断了这种耦合。应用只看 OpenFeature 的 `Client`，真正的评估由 `Provider` 负责。换开关系统时只换 Provider。

截至撰写时的 Java 依赖如下。

```groovy
implementation 'dev.openfeature:sdk:1.23.0'                              // 2026-09-28
implementation 'dev.openfeature.contrib.providers:flagd:0.15.0'        // 2026-10-15
```

OpenFeature SDK 分三层：API（全局单例）、Client、Provider。评估上下文按全局（Global）→ 客户端（Client）→ 调用（Invocation）的顺序合并，后出现的值覆盖前面的值。

### 2.2 基本用法 —— API、Provider、Client、EvaluationContext

在 Spring Boot 里把 `OpenFeatureAPI` 单例和 `Client` 注册为 Bean。启动时用 `setProviderAndWait(...)` 等待 Provider 就绪或进入错误状态。只用 `setProvider(...)` 的话，启动后第一个请求可能遇到还没初始化的 Provider。

```java
@Configuration
public class FeatureFlagConfig {

    @Bean
    public OpenFeatureAPI openFeatureAPI() {
        OpenFeatureAPI api = OpenFeatureAPI.getInstance();
        api.setProviderAndWait(new FlagdProvider());   // 等待就绪
        return api;
    }

    @Bean
    public Client featureClient(OpenFeatureAPI api) {
        Client client = api.getClient("checkout-service");
        // 客户端上下文 —— 作为基准合并进每次评估
        client.setEvaluationContext(new ImmutableContext(
            Map.of("region", new Value("kr"))));
        return client;
    }
}
```

功能代码中带上调用级上下文来评估。

```java
EvaluationContext ctx = new ImmutableContext(userId, Map.of(
    "plan", new Value(plan),
    "tenant", new Value(tenantId)));

// 只需要值
boolean enabled = client.getBooleanValue("checkout.new-flow", false, ctx);

// 连原因和错误码一起看
FlagEvaluationDetails<Boolean> details =
    client.getBooleanDetails("checkout.new-flow", false, ctx);
// details.getValue(), details.getReason(), details.getErrorCode(), details.getVariant()
```

- 像 `getBooleanValue(key, defaultValue, ctx)` 这样，每个类型方法都必须传入默认值。默认值就是“拿不到值时的安全行为”。
- `ImmutableContext(targetingKey, attributes)` 的第一个参数是 `targetingKey`。它是用户一致分桶与定向的依据，所以不要放每次请求都变的值（会话 ID、追踪 ID），而要放稳定的用户 ID。
- 只需要值时用 `getBooleanValue`；观测与调试则用 `getBooleanDetails` 返回的 `FlagEvaluationDetails` 中的 `reason`、`errorCode`、`variant`。

### 2.3 Spec Requirement 1.4.10 —— 评估不抛异常

OpenFeature 规范最重要的保证是 **Requirement 1.4.10**。

> 客户端的任何方法、函数或操作都不得抛出异常或以其他方式异常终止（MUST NOT）。在异常执行（网络故障、未处理的错误等）情况下，开关评估调用必须始终返回 `default value`。

因此开关评估代码不需要 try/catch。即使 Provider 还没就绪或网络中断，异常也不会抛出，默认值照样返回，出了什么问题记在 `FlagEvaluationDetails` 的 `errorCode` 和 `reason` 里。

| Error Code | 含义 | 常见原因 |
|---|---|---|
| `PROVIDER_NOT_READY` | 初始化前就进行了评估 | 启动后立即评估、Provider 连接断开 |
| `FLAG_NOT_FOUND` | 开关键不存在 | 拼写错误、开关删除后旧代码仍在引用、环境不一致 |
| `TYPE_MISMATCH` | 开关类型与请求类型不一致 | 把字符串开关当作布尔值请求 |
| `TARGETING_KEY_MISSING` | Provider 要求 targetingKey 却没有 | 调用上下文缺少用户 ID |
| `INVALID_CONTEXT` / `PARSE_ERROR` | 上下文或开关定义不符合规则 | 属性类型错误、配置文件损坏 |
| `PROVIDER_FATAL` / `GENERAL` | 不可恢复错误或其他错误 | 凭证错误、未知失败 |

`reason` 表示值是如何决定的。

| Reason | 含义 |
|---|---|
| `STATIC` | 没有动态评估的固定值 |
| `DEFAULT` | 没有动态评估结果，回落到默认值 |
| `TARGETING_MATCH` | 命中规则或用户定向而被选中 |
| `SPLIT` | 伪随机分配（比例分桶）的结果 |
| `CACHED` | 从缓存读取 |
| `DISABLED` | 开关在管理系统中被禁用 |
| `STALE` | 可能不是最新的值 |
| `ERROR` | 因错误返回了默认值 |

这里有一个实战判断：**默认值应当随开关类型而变化。** Release Toggle 的默认值是旧行为（新功能就是 `false`）才安全。而 Ops kill switch 如果在开关系统故障时把功能关掉，可能造成更大的事故，所以把默认值设为正常行为（例如 `true`）的 fail-open 设计才合适。Permission Toggle 则保持默认值 `false`，让权限收窄。

规范还建议客户端评估方法不要写日志（Requirement 1.4.11）。评估是每个请求都走的频繁路径，如果代码在开关定义之前就部署了，`FLAG_NOT_FOUND` 日志每秒会刷几千行。日志和指标要移到 Hook 里。

### 2.4 Hook 生命周期与指标记录

Hook 是套在评估阶段上的中间件，分四个阶段。

- `before` —— 评估之前。可以返回 `Optional<EvaluationContext>` 来补充评估上下文。
- `after` —— 评估成功之后，接收 `FlagEvaluationDetails`。
- `error` —— 评估失败时，接收异常。
- `finally` —— 无论成败都执行，接收最后的 `FlagEvaluationDetails`。Java 中 `finally` 是保留字，所以方法名是 **`finallyAfter`**（规范条件 4.3.9.1）。

Hook 可以全局注册（`api.addHooks`）、按客户端注册（`client.addHooks`），也可以只对一次调用生效（`FlagEvaluationOptions.builder().hook(...)`）。`before` 或 `after` 抛异常时会执行 `error` Hook，最终返回默认值。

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
        // 成功评估才走的逻辑 —— 指标在 finallyAfter 里只记一次
    }

    @Override
    public void error(HookContext<Object> ctx, Exception error, Map<String, Object> hints) {
        // 错误日志与告警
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

把 `targetingKey`（用户 ID）放进指标标签会让基数爆炸。标签只用开关键、变体、原因、错误码这类取值种类少的字段。高基数治理的标准在[结构化日志与指标实战设计](/zh/posts/structured-logging-and-metrics-design/)中讨论过。Hook 跑在评估的热路径上，不要做同步 I/O 或慢操作。

### 2.5 OpenTelemetry 观测性 —— 属性名因 SDK 而异

OpenFeature 规范附录 D 把评估结果映射到 OpenTelemetry 的 `feature_flag.evaluation` 事件。语义约定的主要属性如下。

| 属性 | 要求级别 | 值 |
|---|---|---|
| `feature_flag.key` | Required | 开关键 |
| `feature_flag.result.variant` | Conditionally Required | 变体名（如 `on`、`treatment`） |
| `feature_flag.result.value` | Conditionally Required | 评估值 —— 没有变体时才必需 |
| `feature_flag.result.reason` | Recommended | 小写 snake_case 的原因，如 `targeting_match` |
| `feature_flag.provider.name` | Recommended | Provider 名称 |
| `feature_flag.context.id` | Recommended | 评估上下文 ID（通常是 targetingKey） |
| `error.type` | Conditionally Required | 如 `provider_not_ready` 的错误码 |
| `error.message` | Conditionally Required | 错误说明 |

存在 `feature_flag.result.variant` 时优先于 `value`，因为值本身可能很大或包含敏感信息。

有一个要注意的地方。OpenFeature 规范议题 **#373**（2026-04）指出，各 SDK 和 Hook 导出的属性名并不一致。例如 Java Hook 可能输出旧名 `feature_flag.variant`、`feature_flag.provider_name`，而不是附录 D 的 `feature_flag.result.variant`、`feature_flag.provider.name`，还会漏掉一些属性。在把仪表盘绑到属性名之前，先确认你的 SDK 版本实际输出什么；需要的话，在 2.4 节的自定义 Hook `finallyAfter` 里用标准名记录 OpenTelemetry span 事件或 Micrometer 指标更稳妥。

```mermaid
sequenceDiagram
  participant A as 应用程序
  participant C as OpenFeature Client
  participant H as Hook
  participant P as Provider flagd
  participant O as OTel 记录
  A->>C: getBooleanDetails(key, defaultValue, ctx)
  C->>H: before
  H-->>C: Optional EvaluationContext
  C->>P: resolve(key, mergedCtx)
  alt 正常评估
    P-->>C: value, variant, reason
    C->>H: after
  else 错误
    P-->>C: errorCode, errorMessage
    C->>H: error
  end
  C->>H: finallyAfter
  H->>O: 记录 feature_flag.evaluation 事件
  C-->>A: FlagEvaluationDetails · 出错时返回 defaultValue
```

把评估与追踪连起来的方法，见 [OpenTelemetry 分布式追踪实战设计](/zh/posts/opentelemetry-distributed-tracing-design/)的上下文传播一节。

## 3. Argo Rollouts v1.11.0 —— 金丝雀、蓝绿发布与自动回滚

### 3.1 金丝雀还是蓝绿

Argo Rollouts 用 `Rollout` 资源取代 Kubernetes 的 `Deployment`，提供金丝雀与蓝绿两种策略。两者都会新建 ReplicaSet 与旧版本共存，但流量分配方式和回滚特性不同。

| 项目 | Canary | Blue-Green |
|---|---|---|
| 流量分配 | 用 `setWeight` 逐步提高比例 | 把 `activeService` 选择器一次性切到新版本 |
| 版本共存 | 旧、新版本同时处理请求 | 新版本在 `previewService` 后等待，提升前不接生产流量 |
| 资源 | 基本金丝雀按比例扩缩；使用流量路由器时 stable 保持 100%，最多 2 倍 | active 与 preview 同时运行，约 2 倍 |
| 回滚 | Abort 立即把流量 100% 退回 stable | 把 `activeService` 指回旧 ReplicaSet |
| 默认值 | `maxSurge` 25% · `maxUnavailable` 25% | `autoPromotionEnabled` true · `scaleDownDelaySeconds` 30 秒 |
| 适用场景 | 兼容的 API、逐步开放与观察 | 先做结构变更再一次性切换，在 preview 中预先验证 |

蓝绿发布缩短了两个版本同时接生产流量的时间，但切换是一次性的，若有兼容性问题所有请求都会受影响。官方文档明确说明蓝绿与 ALB Ingress 组合存在停机风险，因此不支持。另外，修改 Service 选择器后，各节点更新 iptables 存在传播延迟，所以控制器不会马上停掉旧 Pod，而是等待 `scaleDownDelaySeconds`（默认 30 秒）。

### 3.2 有没有 trafficRouting，Pod 数量算法不同

金丝雀最常见的误解，是以为 `setWeight` 就是实际流量比例。

- **没有流量路由器（基本金丝雀）** —— 控制器用 Pod 数量比例来近似权重。按官方示例，replicas 10、`setWeight: 10` 得到新版本 1 个、旧版本 9 个。`setWeight: 41` 则取最接近的整数比 4:6。要用 Pod 数对齐 1%、5% 这样的精细比例，需要几十个 Pod，所以要和流量路由器结合。
- `maxSurge` 与 `maxUnavailable`（默认各 25%）只用于**基本金丝雀**的 Pod 数量计算。设置了 `trafficRouting` 后，stable ReplicaSet 在更新期间保持 100% 规模，改用 `setCanaryScale` 单独控制金丝雀 Pod 数。`setCanaryScale` 只在有流量路由器时可用，有 `replicas`、`weight`、`matchTrafficWeight` 三种形式。
- 把 `setCanaryScale` 与 `setWeight` 用错组合，流量会超出 Pod 容量。例如 replicas 10 时 `setCanaryScale.weight: 10`（1 个 Pod）之后再 `setWeight: 90`，90% 的流量会压到 1 个 Pod 上。要用 `matchTrafficWeight: true` 恢复原来的行为。
- 开启 `dynamicStableScale: true`（v1.1+）后，随着流量移向金丝雀会相应缩减 stable 以节省资源。代价是 Abort 时需要把 stable 重新扩起来，恢复更慢。

### 3.3 Gateway API 插件 v0.18.0 —— 1% 级权重与请求头路由

Kubernetes Gateway API 用 `HTTPRoute` 这样的标准资源表达流量分配（见[Kubernetes Gateway API 实战设计](/zh/posts/kubernetes-gateway-api-design/)）。Argo Rollouts 的 Gateway API 流量路由器插件直接修改 `HTTPRoute` 的 `backendRefs` 权重，让 `setWeight` 原样生效。插件名是 `argoproj-labs/gatewayAPI`，在 `trafficRouting.plugins` 下指定 `httpRoute` 和可选的 `namespace`。

**v0.17.0**（2026-09-01）和 **v0.18.0**（2026-11-18）有影响生产使用的变化。

- **v0.17.0 —— 所有 Route 类型支持 pingPong** —— `HTTPRoute`、`GRPCRoute`、`TCPRoute`、`TLSRoute` 都支持 `pingPong` 策略。它通过在新旧 Pod 间交替路由，把长连接（WebSocket、gRPC 流）平滑迁到新版本（需要 Argo Rollouts v1.10.0+）。
- **v0.17.0 —— `maxTrafficWeight` 可超过 100** —— 为了更细的金丝雀，权重可以超过 100。但已经设置了 `maxTrafficWeight` 的 Rollout 含义会变：`maxTrafficWeight: 1000` 时，`setWeight: 10` 是 **1%** 而不是 10%。升级前要检查 `setWeight` 的值。
- **v0.18.0 —— `setHeaderRoute` 的 prefix 转义并加锚点** —— Gateway API 没有请求头的 prefix 匹配类型，插件会转成 `RegularExpression`。以前直接拼成 `<prefix>.*`，现在拼成 `^<prefix>.*`，并对 prefix 中的正则字符转义。这修掉了 Traefik 这类非锚点实现中 `canary` 也匹配 `not-canary` 的问题，以及 `prefix: v1.0` 也匹配 `v1x0` 的问题。
- **v0.18.0 —— 请求头路由继承原路由设置** —— 基于请求头的路由会继承原 `HTTPRoute` 的超时、重试与过滤器。stable Service 暴露多个端口时，Experiment 后端端口也会匹配到对应路由的端口。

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
            # namespace: checkout        # 省略时为 Rollout 所在命名空间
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
  U["Rollout 检测到新 revision"] --> S["创建 canary ReplicaSet<br/>连接 stableService 与 canaryService"]
  S --> W1["setWeight 5<br/>pause 2m"]
  W1 --> A1{"AnalysisRun<br/>错误率、p99 正常？"}
  A1 -->|"失败 · 超过 failureLimit"| AB["Abort<br/>流量 100% stable · 缩容 canary"]
  A1 -->|"通过"| W2["setWeight 25 → 50<br/>pause 5m"]
  W2 --> A2{"AnalysisRun 正常？"}
  A2 -->|"失败"| AB
  A2 -->|"通过"| W3["setWeight 100<br/>缩容 stable"]
```

### 3.4 AnalysisTemplate —— 定好看什么才停

`AnalysisTemplate` 是定期查询 Prometheus 等指标并判断成功或失败的模板；Rollout 更新时把它实例化成 `AnalysisRun`。结果以 `Successful`、`Failed`、`Inconclusive` 结束，决定 Rollout 继续、Abort 或暂停。分析方式有两种。

- **后台分析** —— 挂在 `strategy.canary.analysis` 上，随金丝雀步骤并行运行。可以用 `startingStep` 推迟开始。
- **内联分析** —— 作为 `steps` 中的 `analysis` 步骤，停在该步骤等结果出来。
- 蓝绿发布用 `prePromotionAnalysis` 与 `postPromotionAnalysis` 检查提升前后。

下面这个模板每分钟查看错误率与 p99 延迟，连续失败超过 `failureLimit` 就 Abort。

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

设计时要记住几点。

- **样本太少时，5% 金丝雀的错误率会误报也会漏报。** 20 个请求里有 1 个 500 就已经是 5%。要同时设最小请求量条件（例如 `and sum(rate(...)) > 1`），或者改用错误数的绝对值、放宽阈值。上面查询里的 `clamp_min` 是为了避免没有流量时除以零得到 `NaN`。
- `failureLimit` 是“失败几次就停”。要承受短暂噪声就设为 2～3，致命错误则用另一条指标条件快速捕获。
- 触发 Abort 后，Rollout 把流量退回 stable 并缩容金丝雀。

**Argo Rollouts v1.11.0**（2026-12-09）变更中影响生产使用的几项：

- **BREAKING —— Web metric provider 对空响应体与非 JSON 的处理** —— 以前响应为空或不是 JSON 时会忽略条件，始终算作 `Successful`。v1.11.0 起这类响应也会评估 `successCondition` 与 `failureCondition`。依赖旧行为的 `AnalysisTemplate` 需要更新。
- **BREAKING —— 仪表盘绑定 127.0.0.1** —— `kubectl argo rollouts dashboard` 和自带的仪表盘 Deployment 默认只绑定 `127.0.0.1`。要通过 Service 暴露，必须显式指定 `--address 0.0.0.0`。
- **指标 Provider 扩展** —— 新增 Prometheus 基本认证和 Google Managed Prometheus 认证，以及 New Relic 按指标覆盖 accountId。
- **权重与 Abort 相关修复** —— 拒绝小于 1 的 `maxTrafficWeight`（#4924）、防止大 `maxTrafficWeight` 的 int32 溢出（#4923）、Abort 时先把流量移到 stable 再缩容 canary（#4900）、切换到蓝绿时清除 canary 权重（#4223）。

（在一个 `AnalysisTemplate` 中引用另一个 `AnalysisTemplate` 的合成能力是 2024 年 v1.7 引入的，不是 v1.11.0 的变更。）

## 4. 回滚失效的真正原因 —— 数据库结构兼容性与 Expand-Contract

### 4.1 5% 的金丝雀怎么会变成全面故障

无论是金丝雀还是蓝绿发布，更新窗口里**N 版本和 N+1 版本同时看着同一个数据库。** 即使关掉开关隐藏了新功能，旧版本和新版本仍然共用表、列和缓存序列化格式。如果新版本做了旧版本无法处理的变更，Abort 也没用——旧版本读不了也写不了。

典型情况如下。

- 立刻删除或重命名列 —— 旧代码的 SELECT、INSERT 失败。
- 没有默认值就直接加 `NOT NULL` 约束 —— 旧代码插入时省略该列而失败。
- 类型、长度变更，枚举值变更 —— 旧代码的解析器坏掉。
- Redis、JSON 序列化结构变更 —— 新旧 Pod 互相读不了对方的缓存。
- 事件结构新增必填字段 —— 旧消费者反序列化失败。

所以渐进式交付在成为应用部署策略之前，首先是**结构兼容性策略**。[零停机数据库结构迁移实战](/zh/posts/zero-downtime-schema-migration/)中讲过的锁安全 DDL 和 Expand-Contract 四个步骤，必须接在部署顺序里。

### 4.2 Expand-Contract 四个步骤

| 步骤 | 做什么 | 此时的兼容性 |
|---|---|---|
| 1. Expand | 新增可空列或新表 | 旧代码忽略新列，正常运行 |
| 2. Dual Write + Backfill | 新代码同时写新旧结构，回填已有数据 | 旧代码只读旧列也正常 |
| 3. Switch Read | 在开关后面把读取切到新列 | 新代码比旧代码先部署并验证 |
| 4. Contract | 旧代码全部下线后删除旧列与约束 | 已无旧版本，所以安全 |

```mermaid
flowchart TD
  E1["1. Expand<br/>新增可空列 · 准备双写"] --> E2["2. Dual Write + Backfill<br/>新旧代码都能读的状态"]
  E2 --> E3["3. Switch Read<br/>在开关后面改用新列读取"]
  E3 --> E4["4. Contract<br/>删除旧代码后 DROP 旧列"]
  E4 --> C["清理开关 · 到期"]
  E2 -.->|"回滚"| E1
  E3 -.->|"回滚 · 开关 off"| E2
```

要点是**不要把 Contract 和 Switch Read 放在同一次发布里**。Switch Read 可以用一个开关退回，DROP 掉的列却退不回来。删除旧列要等旧版本 Pod 全部退出、回滚窗口过去之后，作为单独一次发布来做。Expand 与 Contract 之间的时间要比回滚窗口更长。

### 4.3 关掉开关并不会把数据恢复

关掉开关能挡住新代码路径，但**已经执行的副作用**不会消失：新代码写进新列的值、已经发布的事件、改过的缓存和搜索索引、外部的支付与通知都还在。所以每个开关都要预先定好回滚步骤。

- 回滚时先确认旧代码能忽略新代码写的数据（上面的 Expand 状态）。
- 已经发出去的请求用幂等键防止重试与重复（[API 幂等键实战设计](/zh/posts/idempotency-key-design/)），事件通过 Outbox 或补偿路径整理（[Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)）。
- 如果换了缓存或序列化结构，回滚时需要 TTL 过期或显式失效（[Redis 缓存实战设计](/zh/posts/redis-cache-design/)）。
- “关掉开关就恢复原样”只对代码路径成立。数据需要单独设计恢复方式。

## 5. 开关技术债务治理

### 5.1 开关不是免费的 —— 它不是分支，而是债务

一个开关不只是一个 `if/else`。每个评估点都会多一个分支，旧路径与新路径要一起测试，N 个嵌套开关组合会变成 2^N。上线结束的开关留着不删，新代码就得继续维护旧路径，测试也要覆盖生产里根本不用的组合。

放着旧代码和开关不管，代价有真实的事故为证。2012 年 8 月 1 日，**Knight Capital** 向订单路由器 SMARS 部署新代码时，8 台服务器中有一台没复制成功。新代码复用了曾经开启“Power Peg”功能的开关，而漏掉的那台服务器上还留着 2003 年起就不再使用的 Power Peg 代码。结果 45 分钟里 212 笔订单膨胀成 400 多万次成交、3.97 亿股，SEC 统计损失超过 4.6 亿美元（事故初期报道为 4.4 亿美元）。无用的代码、复用的开关、不完整的部署核对叠在了一起。清理开关是风险管理，不是外观问题。

### 5.2 强制元数据 —— 负责人、到期日、工单

创建开关时必须留下以下元数据。可以放在 flagd 等 OpenFeature Provider 的开关定义 metadata 里、代码旁的常量或注解，或开关管理工具的属性里。

| 字段 | 示例 | 为什么需要 |
|---|---|---|
| 负责人 | `checkout-team` | 被遗忘时知道找谁 |
| 类型 | `release` / `experiment` / `ops` / `permission` | 决定存储和清理方式 |
| 到期日 | `2027-01-15` | 提前约定 100% 滚动发布后的清理期限 |
| 追踪工单 | `CHECKOUT-1234` | 把清理 PR 和工单连起来 |
| 默认值 | `false` | 记录开关系统故障时的行为 |
| 清理计划 | `2 月发布删掉旧路径` | 在到期前预约工作 |

CI 检查发现新开关缺少元数据就让构建失败，并检查 Release Toggle 的 `expires_at` 是否在 30 天以内。Permission、Ops Toggle 不设到期日，而要求每年一次评审安排和运行手册。

### 5.3 100% 滚动发布后 N 天 —— 检测与自动清理 PR

整理开关如果靠人脑记，谁也想不起来。让 CI 读取评估遥测和开关定义文件。

- **基于遥测的检测** —— 从 `reason`、`variant` 指标里找出某段时间所有评估都是同一 variant（例如 100% `true`）的 Release 开关。生成“100% 发布后已过 N 天”的清单，通知负责人。
- **扫描定义文件** —— 像 flagd 那样开关定义在文件或 Git 里时，CI 读取定义，找出已过期的或只剩 `defaultVariant` 的开关。
- **自动清理 PR** —— 对符合条件的 Release、Experiment 开关，CI 自动开 PR 同时删除分支、旧路径和开关定义。人只负责评审和合并。
- **阻止引用过期开关** —— 新代码引用了过期开关键就让构建失败，防止债务再长出来。
- **开关年龄仪表盘** —— 用指标监控开关总数、最老开关的年龄、各类型分布，超过阈值就告警。Ops kill switch 不纳入自动删除，但要记录负责人、运行手册和评审周期。

### 5.4 测试矩阵 —— 让 2^N 变小的规则

- **禁止嵌套开关。** 不要让开关 A 里面再看开关 B。功能需要组合时，用一个开关带多个 variant，或拆成两次发布。
- **关键路径测两种状态。** 新代码路径的集成测试至少用开关开启跑一次，旧路径用关闭跑一次。开关评估本身通过替换测试用 Provider 或注入评估结果放进单元测试。
- **清理之前旧路径也在契约测试范围内。** 100% 滚动发布之前旧代码才是默认行为，只测新路径却弄坏旧路径的变更，必须在金丝雀之前挡住。整体测试策略可参考 [Spring Boot 测试实战策略](/zh/posts/spring-boot-testing-strategy/)。

## 6. 总结 —— 采用前的检查清单

- **先定类型** —— 在 Release、Experiment、Ops、Permission 中选一个，按寿命与动态性决定存储（CI/CD 还是配置管理、数据库）和清理方式。
- **OpenFeature SDK 1.23.0、flagd Provider 0.15.0** —— 启动时用 `setProviderAndWait(...)` 确认 Provider 就绪，检查默认值在故障时是否是正确的行为（Release 是旧行为，kill switch 是 fail-open）。
- **评估不抛异常（Spec 1.4.10）** —— 记录 `getBooleanDetails` 的 `reason`、`errorCode`，客户端评估路径不要写日志（1.4.11）。
- **在 Hook 的 `finallyAfter` 里记录指标** —— 标签只用开关键、variant、reason、errorCode，不要放 targetingKey。OTel 属性名因 SDK 而异（#373），要确认实际输出的属性，或用自定义 Hook 写入标准名。
- **Argo Rollouts v1.11.0** —— 基本金丝雀按 Pod 比例近似（`maxSurge`、`maxUnavailable` 25%），1% 级别用 Gateway API 插件 v0.18.0 和 `maxTrafficWeight`。v0.17.0 起 `maxTrafficWeight` 超过 100 时 `setWeight` 的解释会变。
- **AnalysisTemplate 带上最小样本** —— 错误率、p99 延迟、`failureLimit` 和最小请求量条件一起设置。v1.11.0 改了 Web metric provider 对空响应体、非 JSON 的处理以及仪表盘 127.0.0.1 绑定，要检查模板和部署配置。
- **结构保持 N/N+1 兼容的 Expand-Contract** —— 不要把 Switch Read 和 Contract 放在同一次发布。开关 off 只回退代码路径，数据、事件、缓存要另备回退步骤。
- **每个开关留下负责人、到期日、工单、默认值** —— 100% 发布后 N 天的 Release 开关由 CI 打开清理 PR。禁止嵌套开关，关键路径测开关的两种状态。

特性开关与渐进式交付与其说是“更快部署的技术”，不如说是**把部署与发布分开、把回退设计好的技术**。定好开关的寿命，定好评估失败时的默认值，把结构维持为 N/N+1 兼容，删掉上线结束的开关——这四件事齐了，5% 的金丝雀与 Abort 按钮才真正成为安全的装置。

相关文章：[Kubernetes Gateway API 实战设计](/zh/posts/kubernetes-gateway-api-design/)、[Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)、[Kubernetes Probe 与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/)、[零停机数据库结构迁移实战](/zh/posts/zero-downtime-schema-migration/)、[OpenTelemetry 分布式追踪实战设计](/zh/posts/opentelemetry-distributed-tracing-design/)、[结构化日志与指标实战设计](/zh/posts/structured-logging-and-metrics-design/)、[熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)、[Spring Boot 测试实战策略](/zh/posts/spring-boot-testing-strategy/)、[API 幂等键实战设计](/zh/posts/idempotency-key-design/)、[Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)。
