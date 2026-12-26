---
layout: post
title: "Spring Modulith 2.2 实战：模块边界校验、EPR、Flyway与Outbox"
summary: "Spring Modulith 2.2 把事件完成处理移入监听器事务，新增 ABANDONED 与 AbandonPolicy，并支持按模块的 Flyway 迁移与 Outbox 外部化。本文从边界校验到运维逐一拆解。"
image: /img/og/spring-modulith-modular-monolith-design-zh.png
image_alt: "Spring Modulith 2.2 实战：模块边界校验、EPR、Flyway与Outbox"
category: 开发
lang: zh
ref: spring-modulith-modular-monolith-design
permalink: /zh/posts/spring-modulith-modular-monolith-design/
---

<dl class="facts">
  <div><dt>最新版本</dt><dd class="long">2.2.0 <small>11-19</small></dd></div>
  <div><dt>完成默认值</dt><dd class="long">in-listener</dd></div>
  <div><dt>新增状态</dt><dd class="long">ABANDONED</dd></div>
  <div><dt>模块 Flyway</dt><dd class="long">独立历史表</dd></div>
</dl>

拆分微服务的理由大多是团队和部署单元，代价是一个事务横跨多个服务，事件投递的保证得自己造。反过来，**模块化单体**只保留一个部署物，把边界放在代码里强制。问题在于“在代码里强制”不能只靠声明：一条错误的包引用，就能让边界沦为谁都不看的文档条款。

Spring Modulith 把边界变成**可校验的结构**：模块之间只能通过公开 API 或事件调用，内部包引用由 ArchUnit 规则拦截，跨模块事件由 Event Publication Registry（EPR）写进同一个事务，避免悄悄丢失。**2.2.0** 于 2026-11-19 正式发布（同日发布 2.1.3 与 2.0.10 补丁版），基于 Spring Boot **4.2.0** 和 Spring Framework **7.1** 构建。这一版的看点不是耀眼的新功能，而是**默认行为的正确性**：事件完成标记进入监听器事务，消除了“监听器已提交、完成标记却失败”的窗口；对重投也无济于事的失败，开始用 `ABANDONED` 单独区分。

本文面向刚采用 2.2 或从 2.1 升级的后端团队，按边界设计 → 强制手段 → 事件注册表运维 → 按模块迁移 → 外部化与 Outbox → 测试与运维清单的顺序展开。Outbox 模式本身的 SQL 设计已在[Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)中讲过，这里聚焦 **Spring Modulith 替你做了什么、还缺什么需要自己补**。

1. 模块化单体要强制什么——2.0 → 2.2 变化总览
2. 模块边界设计——包规则、`NamedInterface`、`allowedDependencies`
3. 边界强制——`verify()`、启动校验、文档生成、可观测性
4. 用事件连接模块——Event Publication Registry 实战与 2.2 的完成时机、`AbandonPolicy`
5. 按模块的 Flyway 迁移与事件外部化、Outbox
6. 测试策略、运维、故障应对与 12 项清单

## 1. 模块化单体要强制什么——2.0 → 2.2 变化总览

### 1.1 要强制的三件事

Spring Modulith 强制三件事。

- **结构**——应用模块的依赖图无环，不引用其他模块的内部包，只依赖自己声明的目标。
- **连接**——模块之间通过领域事件松耦合，业务提交与事件投递之间的空隙由 EPR 表填补。
- **生命周期**——模式迁移、初始化顺序、测试启动都按模块依赖顺序进行。

三件事里任何一件靠手工维护，项目越大越会走样。2.x 的各个版本也一直沿这三条线演进。

### 1.2 2.0 → 2.1 → 2.2

| 版本（日期） | 基线 | 主要变化 |
|---|---|---|
| **2.0.0**（2025-11-21） | Spring Boot 4.0 / Framework 7 | 事件发布生命周期重构（`PUBLISHED`、`PROCESSING`、`FAILED`、`RESUBMITTED`，尝试次数），按模块的 Flyway 迁移，启动时结构校验，Jackson 3 事件序列化 |
| **2.1.0**（2026-06-11） | Spring Boot 4.1 | 事件外部化的 **outbox 模式**（Namastack、JobRunr），`@ModuleSlicing` 与 Boot 切片测试结合，`PublishedEvents`、`Scenario` 默认可见所有线程的事件，`registry-trigger-annotation`，默认开启 JDBC 模式创建 |
| **2.2.0**（2026-11-19） | Spring Boot 4.2 / Framework 7.1 | 完成处理默认在**监听器事务内**（`in-listener`），`ABANDONED` 状态与 `AbandonPolicy`，`module :: **` 依赖声明，按类型注册 `NamedInterface`，`EventResult.notToArrive()`，`Moments` 的秒、小时粒度，测试中自动关闭 `Moments` 调度 |

2.2 的功能清单很短，但有四项**升级后行为会悄悄改变**。把官方发布说明与 Arconia 的 OpenRewrite 迁移文档对照后，可以归纳如下。

- `spring.modulith.events.completion` 默认值变为 `in-listener`。想保留旧行为（监听器提交后另起事务完成），显式设为 `in-interceptor`。
- `spring.modulith.events.staleness` 下**任何留在 0 的超时都会导致启动失败**。不需要监控的状态，把属性删掉即可。
- 外部化事件的路由目标和路由键 SpEL 改为对**原始事件**求值，而不是映射后的载荷。
- 使用 `Moments` 的测试不再自动启用调度；时间流逝事件只在测试推动 `TimeMachine` 时发出。

另外，2.1 中标记废弃的 `IncompleteEventPublications` 被 `FailedEventPublications` 取代，自定义 broker 集成用的 `DelegatingEventExternalizer` 已移除。2.2.1 里程碑虽已关闭两个议题，但截至 2026-12-26，Maven Central 上的最新正式版仍是 **2.2.0**。

### 1.3 构建基线与依赖版本

| 组件 | 2.2.0 对应版本 |
|---|---|
| Spring Boot | `4.2.0`（2026-11-19；补丁 `4.2.1` 于 2026-12-18） |
| Spring Framework | `7.1` |
| ArchUnit | `1.5.1` |
| Micrometer Tracing | `1.8.0` |
| Namastack Outbox | `1.10.1` |
| JobRunr | `9.0.4` |
| Java | 建议 25 LTS（Boot 4.2 最低要求 Java 17） |

Spring Boot 4.2 同时把 Flyway 升到 12.11、Hibernate 升到 7.4.15。使用模块级 Flyway 或 JDBC EPR 的团队，可以把这组版本当作基线。

### 1.4 一张图看完整流程

```mermaid
flowchart TB
  S["订单服务 @Transactional"] --> P["保存订单并发布 OrderCompleted"]
  P --> R["EPR: 为每个监听器插入 event_publication 行<br/>PUBLISHED，同一事务"]
  R --> C["原事务提交"]
  C --> L["@ApplicationModuleListener 执行<br/>PROCESSING"]
  L --> T["监听器事务<br/>库存、支付后续处理"]
  T --> D{"completion 配置"}
  D -->|"默认 in-listener"| M["提交前一刻 COMPLETED<br/>同一事务"]
  D -->|"in-interceptor"| I["监听器提交后<br/>另起事务 COMPLETED"]
  M --> X["可选：outbox 外部化"]
  I --> X
  X --> B["Kafka 或 AMQP broker"]
  L -.->|"抛出异常"| F["FAILED"]
  F -.->|"AbandonPolicy"| A["ABANDONED"]
```

### 1.5 先定五件事

1. 模块按什么划分，哪些作为公开 API 或 `NamedInterface`（第 2 章）
2. 边界在什么时候强制——只在测试，还是启动时也校验（第 3 章）
3. EPR 用不用 JDBC、完成模式选 `update`/`delete`/`archive`、要不要 `ABANDONED` 策略（第 4 章）
4. 迁移文件是否按模块划分所有权，外部事件走哪种 Outbox（第 5 章）
5. `Scenario` 集成测试验证到哪一层（第 6 章）

## 2. 模块边界设计——包规则、`NamedInterface`、`allowedDependencies`

### 2.1 包规则的三层级

Spring Modulith 的模块检测把 `@SpringBootApplication` 所在包的**直接子包**各看作一个模块。按复杂度分三层。

- **简单模块**——没有子包时，模块包下的全部 `public` 类型都是 API，`package-private` 类型在其他包根本编译不过。
- **高级模块**——模块包下再有子包时，只有模块的**基础包**是 API；`internal` 等其他子包禁止被其他模块引用。
- **嵌套模块**——子包上标 `@ApplicationModule` 就自成模块。嵌套模块可以访问父模块内部，但兄弟模块和外部模块只能看到父模块公开的类型。

遗留代码逐步迁移时，可以用 `@ApplicationModule(type = Type.OPEN)` 放开内部引用。不过官方文档也提醒：在已经充分模块化的应用里出现开放模块，通常说明包结构还不到位。

### 2.2 目录示例

```text
src/main/java/com/acme/shop
├─ ShopApplication.java
├─ order
│  ├─ OrderManagement.java          ← API（Spring Bean）
│  ├─ OrderCompleted.java           ← 公开事件
│  ├─ OrderRepository.java
│  └─ internal
│     └─ OrderPricing.java          ← 其他模块不可引用
├─ inventory
│  ├─ InventoryManagement.java
│  └─ internal
│     └─ StockLedger.java
├─ payment
│  ├─ PaymentManagement.java
│  ├─ spi
│  │  ├─ package-info.java          ← @NamedInterface("spi")
│  │  └─ PaymentGateway.java
│  └─ internal
│     └─ PgPaymentGateway.java
├─ shared
│  └─ Money.java
└─ ShopApplicationTests.java
```

### 2.3 用 `package-info.java` 声明依赖

```java
// com/acme/shop/order/package-info.java
@org.springframework.modulith.ApplicationModule(
    displayName = "订单",
    allowedDependencies = { "inventory :: **", "payment :: spi", "shared" }
)
package com.acme.shop.order;
```

```java
// com/acme/shop/payment/spi/package-info.java
@org.springframework.modulith.NamedInterface("spi")
package com.acme.shop.payment.spi;
```

只要模块声明了**任意** `allowedDependencies`，校验就会拒绝清单以外的依赖。没声明的模块沿用默认规则（仅公开 API）。模块越多，越应该逐个写明，这样新增依赖在代码评审里一眼可见。

### 2.4 可见范围与依赖语法

| 声明 | 可访问范围 | 说明 |
|---|---|---|
| （未声明） | 其他模块的基础包及其各 `NamedInterface` 包 | 默认规则 |
| `"order"` | 仅 `order` 的基础包 | 内部包被拒绝 |
| `"order :: spi"` | 仅 `order` 的 `spi` 命名接口 | 基础包里的 `OrderManagement` 被拒绝 |
| `"order :: *"` | `order` 所有**显式声明**的命名接口 | 不含基础包 |
| `"order :: **"` | 基础包加全部命名接口 | **2.2 新增**（GH-1924），等价于 `{"order", "order :: *"}` |
| `internal` 等子包 | 一律拒绝 | 开放模块与嵌套模块的父模块例外 |
| `@Modulithic(sharedModules = "shared")` | 所有模块测试与校验共享 `shared` | 共享模块把自己列为允许目标的问题已在 2.2 修复（GH-1927） |

最容易踩的坑是以为 `:: *` 包含基础包。它不包含。想表达“这个模块暴露的都能用”，用 2.2 的 `:: **`，或者写成 `{"order", "order :: *"}`。

### 2.5 按类型注册 `NamedInterface`（2.2）

除了包级 `@NamedInterface`，2.2 还允许通过编程方式把命名接口绑到**一组类型**上（GH-1839）。`NamedInterface.of(name, Classes, Predicate)` 与 `NamedInterfaces.of(List)` 成为公开 API，可在 `ApplicationModuleDetectionStrategy` 的 `detectNamedInterfaces(...)` 中使用。

```java
public class ShopNamedInterfaces implements ApplicationModuleDetectionStrategy {

  @Override
  public Stream<JavaPackage> getModuleBasePackages(JavaPackage root) {
    return ApplicationModuleDetectionStrategy.directSubPackage().getModuleBasePackages(root);
  }

  @Override
  public NamedInterfaces detectNamedInterfaces(JavaPackage basePackage,
      ApplicationModuleInformation information) {
    var spi = NamedInterface.of("spi", basePackage,
        javaClass -> javaClass.getSimpleName().endsWith("Gateway"));

    return NamedInterfaces.of(List.of(spi));
  }
}
```

不用挪包，就能立起“只对外开放 Gateway 系列接口”这类规则。更换探测策略时，还要同步 `spring.modulith.detection-strategy` 的注册并把它放进生产源码，否则运行时校验与可观测性用的不是同一套模型（官方文档有此提示）。

### 2.6 画出依赖方向

```mermaid
flowchart TB
  subgraph ORDER["order 模块"]
    O["OrderManagement<br/>声明 allowedDependencies"]
  end
  subgraph PAYMENT["payment 模块"]
    PS["payment.spi<br/>@NamedInterface spi"]
    PI["payment.internal<br/>外部禁止访问"]
  end
  I["inventory 模块<br/>基础包即 API"]
  SH["shared 模块<br/>@Modulithic sharedModules"]
  O -->|":: ** 允许公开 API 与全部 NamedInterface"| I
  O -->|":: spi 允许"| PS
  O -.->|"校验会被拒绝的引用"| PI
  I --> SH
```

### 2.7 领域事件也是边界的一部分

用事件降低模块耦合时，有两条规则要守。

- **事件放在发布模块的公开包里。** 如果其他模块的监听器引用了 `order.internal` 中的事件类型，就是边界违规。
- **发布与订阅保持单向。** `order` 发出 `OrderCompleted`，`inventory` 监听。`inventory` 不能再回调 `order` 的 Bean；收到事件后要做的事，都在自己模块内完成。

2.2 修复了父类型上的 `@DomainEvent` 检测不到的问题（GH-1118），以及引用未公开类型时违规信息含糊的问题（GH-1778）。如果模块画布上少了某个事件，可以检查一下继承链。

## 3. 边界强制——`verify()`、启动校验、文档生成、可观测性

### 3.1 `ApplicationModules.verify()` 检查什么

```java
ApplicationModules modules = ApplicationModules.of(ShopApplication.class);
modules.verify();
```

检查三项。

1. **模块级无环**——依赖图必须是 DAG。
2. **禁止内部包引用**——拒绝引用其他模块 internal 包中的类型。
3. **只允许已声明的依赖**——声明了 `allowedDependencies` 的模块，其余引用一律拒绝。

如果类路径上有 jMolecules 的 ArchUnit 集成，DDD 与架构规则会一起自动运行。只想忽略个别违规，可以改用 `detectViolations()`，过滤后再调用 `throwIfPresent()`。

```java
ApplicationModules.of(ShopApplication.class)
    .detectViolations()
    .filter(violation -> !violation.getDescription().contains("legacy"))
    .throwIfPresent();
```

要关掉默认校验或追加规则，传入 `VerificationOptions`。

```java
var options = VerificationOptions.defaults()
    .withAdditionalVerifications(JMoleculesArchitectureRules.ensureHexagonal(VerificationDepth.STRICT));

ApplicationModules.of(ShopApplication.class).verify(options);
```

### 3.2 用测试钉住结构

最该先补的测试是只有一个文件的模块结构测试。没有它，其他规则都只是没人读的文档。

```java
class ModularityTests {

  static final ApplicationModules modules = ApplicationModules.of(ShopApplication.class);

  @Test
  void verifiesModuleStructure() {
    modules.verify();
  }

  @Test
  void writesDocumentation() {
    new Documenter(modules)
        .writeModulesAsPlantUml()
        .writeIndividualModulesAsPlantUml()
        .writeModuleCanvases();
  }
}
```

在测试作用域引入 `spring-modulith-starter-test`，会一并带入 `spring-modulith-core`、`spring-modulith-test` 和 `spring-modulith-docs`。

### 3.3 启动时也校验（2.0+）

如果某个包绕过了测试、带着违规边界上线，你更希望在启动时发现而不是在生产里。类路径上有 `spring-modulith-runtime` 且 `spring.modulith.runtime.verification-enabled=true` 时，`RuntimeApplicationModuleVerifier` 会在启动阶段校验结构，发现违规则中断上下文。

```yaml
spring:
  modulith:
    runtime:
      verification-enabled: true
```

同一个运行时模块还会按模块依赖顺序执行 `ApplicationModuleInitializer` Bean，并暴露 `ApplicationModules` Bean，初始化顺序不再依赖手工调的 `@Order`。

### 3.4 自动生成文档——C4、UML、Module Canvas

`Documenter` 产出三类文件，默认写到构建目录下的 `spring-modulith-docs`。

- **组件图**——`writeModulesAsPlantUml()` 以 C4 风格（默认）输出整体模块关系，`writeIndividualModulesAsPlantUml()` 输出单个模块的子图。想要传统方框风格，用 `DiagramOptions.defaults().withStyle(DiagramStyle.UML)`。
- **Application Module Canvas**——`writeModuleCanvases()` 为每个模块生成一张 Asciidoc 表：公开 Spring 组件、聚合根、发布与监听的事件、配置属性。可直接用作设计评审材料。
- **汇总文档**——`writeDocumentation()` 或 `writeAggregatingDocument()` 生成链接所有图与画布的 `all-docs.adoc`。

事件要出现在画布上，类型必须带 jMolecules 的 `@DomainEvent`（或实现 `DomainEvent`）；配置属性说明来自 `spring-boot-configuration-processor` 元数据；模块说明取自 `package-info.java` 的 Javadoc（2.0）。2.2 修复了生成 PlantUML 关系顺序不稳定（GH-1991）以及 AOT 构建中初始化顺序丢失（GH-1864）的问题。

### 3.5 运行时洞察——Actuator 与 Micrometer

引入 `spring-modulith-starter-insight`（runtime 作用域）会一次带齐 Actuator 与可观测支持。

- **`/actuator/modulith`**——按模块返回 `basePackage`、`displayName`、`dependencies[].target` 与 `dependencies[].types`（`DEFAULT`、`USES_COMPONENT`、`EVENT_LISTENER`）。生产环境也能看出模块之间是仅靠事件依赖，还是通过 Bean 注入依赖。
- **观测 Span**——模块公开 API 的 Bean 调用与事件监听器执行会生成 Micrometer Span，标签为 `module.identifier`、`module.name`、`module.method`、`module.invocation-type`（`bean` 或 `event listener`）。
- **指标**——注册 `module.events.published`（全部事件）与 `module.events.published.$moduleIdentifier.$simpleEventTypeName`（单类事件）计数器。要给单类事件加领域标签，注册 `ModulithEventMetricsCustomizer` Bean。

2.1 把可观测支持拆成 `spring-modulith-observability-api` 与 `spring-modulith-observability-core`；2.2 修复了“在模块 API 上声明、但在未公开类型中实现的方法”未被拦截的问题（GH-1712）以及 `FormattableType` 的泛型处理缺陷（GH-1748）。分布式追踪的接线本身交给 Spring Boot 4.2 的 OpenTelemetry 支持。

### 3.6 手段与职责

| 手段 | 运行时机 | 失败时点 | 主要配置或 API |
|---|---|---|---|
| `ApplicationModules.verify()` | 单元、结构测试 | CI | `spring-modulith-starter-test` |
| 启动校验 | 部署之后 | 上下文启动 | `spring.modulith.runtime.verification-enabled=true` |
| `Documenter` | 文档构建 | 测试（可选） | `spring-modulith-docs` |
| Actuator | 运行期 | 不失败（只读） | `/actuator/modulith` |
| Span 与指标 | 运行期 | 不失败 | `spring-modulith-starter-insight` |

## 4. 用事件连接模块——Event Publication Registry 实战与 2.2 的完成时机、`AbandonPolicy`

### 4.1 `@ApplicationModuleListener` 与 EPR

跨模块的后续处理从 `@ApplicationModuleListener` 开始。它是 `@Async` + `@TransactionalEventListener` + `@Transactional(propagation = REQUIRES_NEW)` 的简写。

```java
@Component
@RequiredArgsConstructor
class InventoryManagement {

  private final StockRepository stock;

  @ApplicationModuleListener
  void on(OrderCompleted event) {
    event.lines().forEach(line -> stock.decrease(line.sku(), line.quantity()));
  }
}
```

发布侧只需要把事件交给 `ApplicationEventPublisher`。

```java
@Service
@RequiredArgsConstructor
class OrderManagement {

  private final OrderRepository orders;
  private final ApplicationEventPublisher events;

  @Transactional
  public void complete(OrderId id) {
    var order = orders.findById(id).orElseThrow();
    order.complete();
    events.publishEvent(new OrderCompleted(order.getId(), order.lines()));
  }
}
```

发布时，EPR 会在原业务事务内，为**每个事务监听器**各插入一行 `event_publication`。三个监听器就是三行。监听器失败，行会留下等待重投；成功则标记完成。默认跟踪所有带 AFTER_COMMIT 的 `@TransactionalEventListener`（含元注解）；设置 `spring.modulith.events.registry-trigger-annotation` 后，只有带该注解的监听器才进 EPR（2.1.2+，GH-1630）。比如设为 `@ApplicationModuleListener`，只做缓存刷新或打日志的普通 `@TransactionalEventListener` 就不会再被序列化。

### 4.2 六种发布状态

生命周期在 2.0 引入，2.2 增加了 `ABANDONED`。除状态外，每行还记录**完成尝试次数**（`completionAttempts`，进入 `PROCESSING` 时加一）和**最后重投时间**（`lastResubmissionDate`）。

```mermaid
stateDiagram-v2
  state "PUBLISHED 已保存，等待处理" as PUBLISHED
  state "PROCESSING 监听器执行中" as PROCESSING
  state "COMPLETED 完成" as COMPLETED
  state "FAILED 失败" as FAILED
  state "RESUBMITTED 已重新排队" as RESUBMITTED
  state "ABANDONED 永久放弃" as ABANDONED
  [*] --> PUBLISHED: 发布事务提交
  PUBLISHED --> PROCESSING: 监听器取得，completion_attempts 加一
  PROCESSING --> COMPLETED: 监听器事务提交前，in-listener
  PROCESSING --> FAILED: 监听器抛出异常
  PROCESSING --> FAILED: Staleness Monitor 判定
  PUBLISHED --> FAILED: Staleness Monitor 判定
  FAILED --> RESUBMITTED: FailedEventPublications.resubmit
  RESUBMITTED --> PROCESSING: 再次执行
  FAILED --> ABANDONED: AbandonPolicy 返回 ABANDON
  COMPLETED --> [*]: purge 或 archive
  ABANDONED --> [*]: purge
```

| 状态 | 含义 | 迁移 |
|---|---|---|
| `PUBLISHED` | 发布事务已提交，等待处理 | 被监听器取得后进入 `PROCESSING` |
| `PROCESSING` | 监听器已取得并执行中，尝试次数加一 | 成功转 `COMPLETED`，异常转 `FAILED` |
| `COMPLETED` | 监听器成功。写入完成时间（删除模式下删除该行） | 之后 purge |
| `FAILED` | 监听器抛异常，或 Staleness Monitor 把卡住的行标为失败 | 重投转 `RESUBMITTED`，按策略转 `ABANDONED` |
| `RESUBMITTED` | 失败行被重新排队 | 再次执行转 `PROCESSING` |
| `ABANDONED` | 策略判断重投无意义，永久放弃（2.2） | 只能 purge |

### 4.3 2.2 的完成时机——`in-listener` 与 `in-interceptor`

过去，完成标记在监听器事务提交**之后**，由另一个事务写入。若进程恰好在这中间挂掉，监听器的改动已落库而发布行仍未完成，重投就会把监听器再跑一遍。2.2 把完成标记放进监听器事务的 `TransactionSynchronization`，在提交前一起写入（GH-1961）。

| 项目 | `in-listener`（2.2 默认） | `in-interceptor`（2.1 及以前） |
|---|---|---|
| 写入完成标记的时机 | 监听器事务提交前一刻 | 监听器事务结束后，另起事务 |
| 原子性 | 监听器改动与完成标记一起提交或回滚 | 监听器提交与完成记录分离 |
| 写标记失败时 | 监听器的处理也一起回滚 | 处理保留、行未完成，进而重跑监听器 |
| 异步监听器（`CompletableFuture`） | 在事务内等待完成，成功才注册同步；失败的 future 让事务失败 | 不等待 |
| 无事务或只读事务 | 回退到拦截器方式 | 拦截器方式 |
| 配置 | `spring.modulith.events.completion: in-listener` | `spring.modulith.events.completion: in-interceptor` |

在 `in-listener` 下，**写完成标记失败会让监听器的处理一起回滚**。这通常正是想要的结果，但也意味着完成标记要参与监听器事务的锁与隔离级别。监听器若长时间锁住同一事件行，就该像[事务隔离级别与 MVCC 实战设计](/zh/posts/transaction-isolation-mvcc-design/)那样检查锁时长。反过来，如果业务上要求“完成标记失败绝不能撤销监听器的处理”，就切回 `in-interceptor`。

### 4.4 `ABANDONED` 与 `AbandonPolicy`（2.2）

有些失败永远不值得重投：反序列化不了的载荷，或者下游系统返回的永久性错误。2.2 把这类发布标为 `ABANDONED` 而不是 `FAILED`，使其退出重投与 Staleness Monitor 的视野。

```java
public interface AbandonPolicy {
  Decision shouldAbandon(EventPublication publication);   // ABANDON, RETAIN, DEFAULT
}
```

- 可以注册多个 `AbandonPolicy` Bean，按 `@Order`/`Ordered` 顺序询问，第一个返回 `ABANDON` 或 `RETAIN` 的策略生效。
- 全部返回 `DEFAULT`（或没有注册策略）时，采用**框架默认策略**：`spring.modulith.events.resubmission.abandon-after-attempts`（默认 `-1`）是尝试次数上限；为 `-1` 时默认策略关闭，行为与 2.1 相同。
- 策略只在**监听器抛异常的那一刻**生效，不会追溯已处于 `FAILED` 的行。需要追溯时，在代码里显式调用 `FailedEventPublications.applyAbandonPolicy()`。
- `ABANDONED` 行通过 `AbandonedEventPublications` Bean 查询和清理，与 `CompletedEventPublications` 对应。完成模式（`update`/`delete`/`archive`）对 `ABANDONED` 同样适用。

```java
@Component
class PoisonMessageAbandonPolicy implements AbandonPolicy {

  @Override
  public Decision shouldAbandon(EventPublication publication) {
    var attempts = publication.getCompletionAttempts();
    if (publication.getEventType().startsWith("com.acme.shop.order.") && attempts >= 5) {
      return Decision.ABANDON;
    }
    if (attempts >= 10) {
      return Decision.ABANDON;
    }
    return Decision.DEFAULT;
  }
}
```

重试与死信队列的划分标准，几乎可以照搬 [Kafka 消费者重试与 DLQ 实战设计](/zh/posts/kafka-consumer-retry-dlq-design/)。区别在于：不再用 broker 的 DLT，而是把数据库里的一行改成 `ABANDONED`，并围绕这个状态做查询和告警。

### 4.5 Staleness Monitor

应用崩溃或监听器卡住时，会出现滞留在 `PUBLISHED`、`PROCESSING`、`RESUBMITTED` 的行。超过设定时长后，定时任务会把这些行改成 `FAILED`，让重投机制接走。

```yaml
spring:
  modulith:
    events:
      staleness:
        check-interval: 1m      # 默认 1 分钟
        published: 10m
        processing: 5m
        resubmitted: 10m
```

- 三个状态的超时默认都是 `Duration.ZERO`，**三者全为 0 时监控器根本不注册**。
- 2.2 起，**任何保留为 0 的超时都会导致启动失败**。不想监控的状态，把属性删掉。
- 2.2 修复的相关缺陷：把 0 超时当作立即过期（GH-1917）、重试中的行被过早标为 stale（GH-1836）、JDBC 与 JPA 仓库忽略重投最小间隔（GH-1908）、已完成的行被当作重投对象再次标为失败（GH-1925）。
- 2.1.0 里拼错的配置键 `check-intervall` 在 2.2 修正为 `check-interval`（GH-1757）。

### 4.6 重投与清理

```java
@Component
@RequiredArgsConstructor
class EventMaintenance {

  private final FailedEventPublications failed;
  private final CompletedEventPublications completed;
  private final AbandonedEventPublications abandoned;

  // 只处理 FAILED，超过 1 分钟的行，每次 100 条
  @Scheduled(fixedDelayString = "PT1M")
  void resubmitFailed() {
    failed.resubmit(ResubmissionOptions.defaults()
        .withBatchSize(100)
        .withMinAge(Duration.ofMinutes(1)));
  }

  @Scheduled(cron = "0 30 4 * * *")
  void purge() {
    completed.deletePublicationsOlderThan(Duration.ofDays(7));
    abandoned.deletePublicationsOlderThan(Duration.ofDays(30));
  }
}
```

- `FailedEventPublications.resubmit(ResubmissionOptions)` 只针对 `FAILED`；`IncompleteEventPublications`（2.2 已废弃）针对全部未完成行。升级到 2.2 时，建议改用前者。
- `ResubmissionOptions` 支持批大小、最大并发数、最小间隔，以及按事件类型或尝试次数过滤。重投会把行改成 `RESUBMITTED` 并更新最后重投时间。
- `spring.modulith.events.republish-outstanding-events-on-restart`（默认 `false`）会在启动时重新投递未完成的行，但多实例部署时其他实例可能仍在处理这些行，官方文档也不建议在那里开启。重投请只在一个批处理节点上跑，或用[分布式调度器实战设计](/zh/posts/distributed-scheduler-design/)里的锁包起来。

### 4.7 持久化——JDBC 与 JPA

| 项目 | `spring-modulith-starter-jdbc` | `spring-modulith-starter-jpa` |
|---|---|---|
| 机制 | 绕过 JPA 提供者，直接用 JDBC 写入 | 通过 JPA 实体持久化 |
| PostgreSQL 模式 | 与文档中的 `TEXT`、`TIMESTAMPTZ` 结构一致 | Hibernate 生成的 DDL 会把 `serialized_event` 建成 `varchar(255)`（GH-1057） |
| 模式初始化 | `spring.modulith.events.jdbc.schema-initialization.enabled`（2.1 起默认 `true`） | 取决于 `spring.jpa.hibernate.ddl-auto` |
| 建议 | **JPA 应用也推荐** | 单个事务内事件很多、需要 JPA 批处理时 |
| 其他 | `use-legacy-structure`（默认 `false`）可回到 2.0 以前的列结构 | 映射一致性问题导致可能被弃用（GH-1543） |

维护者在多个议题中反复回答：即使是 JPA 部署，也请用 JDBC 实现。事件发布管理从 JPA 中获益有限，而让 Hibernate 建表无法表达各厂商的 `TEXT` 类型。JPA 应用也把 EPR 放在 JDBC，并让 Flyway 掌管模式，是最可预测的组合。

```sql
-- 2.2 现行结构（PostgreSQL）
CREATE TABLE IF NOT EXISTS event_publication
(
  id                     UUID NOT NULL,
  listener_id            TEXT NOT NULL,
  event_type             TEXT NOT NULL,
  serialized_event       TEXT NOT NULL,
  publication_date       TIMESTAMP WITH TIME ZONE NOT NULL,
  completion_date        TIMESTAMP WITH TIME ZONE,
  status                 TEXT,
  completion_attempts    INT,
  last_resubmission_date TIMESTAMP WITH TIME ZONE,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS event_publication_serialized_event_hash_idx
  ON event_publication USING hash(serialized_event);
CREATE INDEX IF NOT EXISTS event_publication_by_completion_date_idx
  ON event_publication (completion_date);
```

把 `spring.modulith.events.jdbc.schema-initialization.enabled=false`，再将上面的 DDL 放进 Flyway 迁移；使用 archive 模式时，`event_publication_archive` 也照此管理。无停机部署时 `CREATE INDEX` 怎么写，见[无停机模式迁移实战](/zh/posts/zero-downtime-schema-migration/)。

### 4.8 三种完成模式

| `completion-mode` | 完成时的动作 | `CompletedEventPublications` | 运维 |
|---|---|---|---|
| `update`（默认） | 写入 `completion_date` 和状态 | 可查询 | 完成行持续累积，必须 purge |
| `delete` | 删除该行 | 不可查询 | 无需清理，但失去历史 |
| `archive` | 复制到 `event_publication_archive` 后删除原行 | 可查询 | 兼顾历史与表大小 |

`ABANDONED` 遵循同一模式，因此 `delete` 也会删掉放弃的行。需要审计的话，从 `archive` 起步更稳妥。

### 4.9 2.2 实战配置示例

```yaml
spring:
  modulith:
    events:
      completion: in-listener            # 2.2 默认值
      completion-mode: archive
      registry-trigger-annotation: org.springframework.modulith.events.ApplicationModuleListener
      resubmission:
        abandon-after-attempts: 10
      staleness:
        check-interval: 1m
        processing: 5m
        published: 10m
        resubmitted: 10m
      jdbc:
        schema-initialization:
          enabled: false                 # 模式由 Flyway 掌管
    runtime:
      verification-enabled: true
      flyway-enabled: true
```

### 4.10 EPR 是 at-least-once

EPR 保证的是**至少一次**投递。`in-listener` 缩窄了窗口，但重投、进程崩溃或回退到 `in-interceptor` 时，同一个事件仍可能再次执行。监听器必须幂等。

- 在业务表上设置类似 `UNIQUE (aggregate_id, event_id)` 的收件箱键，重复时忽略。
- 没有键的增减逻辑，改用带事件 ID 条件的条件 UPDATE。
- 监听器若调用外部 API，也在请求里带上幂等键。

这套组合可以对照[Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)的收件箱一节，以及 [Spring `@Transactional` 常见陷阱](/zh/posts/spring-transactional-pitfalls/)里代理与回滚的注意点。

## 5. 按模块的 Flyway 迁移与事件外部化、Outbox

### 5.1 模块拥有自己表的迁移（2.0+）

模块各自持有模式，就产生了“表由 `order` 模块创建”的所有权。开启 `spring.modulith.runtime.flyway-enabled=true` 后，Spring Modulith 会调整 Flyway 配置。

| 位置 | 处理方式 |
|---|---|
| `classpath:db/migration`（默认位置） | 根目录改为 `db/migration/__root`，使用默认历史表（`flyway_schema_history`） |
| `classpath:db/migration/$moduleIdentifier` | 历史表为 `flyway_schema_history_$moduleIdentifier`，baseline version 0，baseline-on-migrate |
| 以通配符结尾的 location | 不做定制 |
| 模块依赖顺序 | 先执行被依赖模块的迁移 |
| 测试 | 只执行根迁移和该测试涉及模块的迁移 |

版本号实际上变成**模块内作用域**：`order` 的 `V1__create_orders.sql` 与 `inventory` 的 `V1__create_stock.sql` 不会冲突。相应地，不要再使用以全局顺序为前提的编号（例如“第 7 次发布”）。

```text
src/main/resources/db/migration
├─ __root
│  └─ V1__extensions.sql            ← 所有环境通用（扩展、公共模式）
├─ order
│  ├─ V1__orders.sql
│  └─ V2__orders_add_currency.sql
├─ inventory
│  └─ V1__stock.sql
└─ payment
   └─ V1__payments.sql
```

想进一步缩小执行范围，可注册 `org.springframework.modulith.runtime.flyway.MigrationFilter` Bean。2.1 增加了“没有迁移文件的模块不执行 Flyway”的优化（GH-1684），2.2 修复了测试中不执行 `__root` 迁移的问题（GH-1750）。

有一点要注意：模块级 Flyway 只是让**执行顺序**对齐依赖图，并不消除线上 DDL 的锁风险。`ALTER TABLE` 仍要按[无停机模式迁移实战](/zh/posts/zero-downtime-schema-migration/)的 expand-contract 处理。模块之间不建外键、只用 ID 引用，也是在这个阶段决定的设计。

### 5.2 事件外部化的三个步骤

发往**外部系统**（而不是其他模块）的事件用 `@Externalized` 选择，动作分三步。

1. **选择**——默认是位于 Spring Boot 自动配置包内、带 `@Externalized`（Spring Modulith 或 jMolecules）注解的事件类型。也可以用编程方式的 `EventExternalizationConfiguration.externalizing().select(...)` 按类型或包选择。
2. **映射（可选）**——把原始事件换成对外载荷，或添加消息头。Kafka 和 AMQP 支持添加消息头。
3. **路由**——用 `@Externalized("customer-created::#{#this.getLastname()}")` 这样的 `$target::$key` 形式，两端都是 SpEL。不指定时，目标是相对应用包的类型名（`sample.SampleEvent`）。

```java
@Externalized("shop.orders.order-completed::#{#this.orderId()}")
public record OrderCompleted(OrderId orderId, List<OrderLine> lines, Instant completedAt) {}
```

多个线程同时向 broker 发送时，后发的事件可能越过先发的。顺序重要时，用 `spring.modulith.events.externalization.serialize-externalization=true`（2.0+）串行发送。

### 5.3 默认外部化与 Outbox 模式

Spring Modulith 内置的外部化是**一个异步 `@ApplicationModuleListener`** 推送到 broker。它简单，但官方文档自己也写明：“缺少开发者对真正 Outbox 实现所期待的关键能力。”从 2.1 起，可以设 `spring.modulith.events.externalization.mode=outbox`，把配送委托给 Namastack Outbox 或 JobRunr。

| 项目 | `module-listener`（默认） | Namastack Outbox | JobRunr Outbox |
|---|---|---|---|
| 启用方式 | 默认 | `spring-modulith-starter-namastack` + `mode=outbox` | `spring-modulith-starter-jobrunr` + `mode=outbox` |
| 存储 | EPR 表（`event_publication`） | 自有 outbox 存储（关系型数据库） | JobRunr 存储（默认 SQL） |
| 顺序保证 | 仅靠 `serialize-externalization=true` | 按 key 保序 | 作业调度器队列 |
| 重试 | EPR 重投 API | Outbox 轮询器重试 | JobRunr 重试 |
| 参与事务 | EPR 在同一事务写入 | 业务事务中写入 outbox 行 | DataSource 代理接入 Spring 事务（GH-1655） |
| 自带版本 | 内置 | Namastack Outbox `1.10.1` | JobRunr `9.0.4` |
| 限制 | 没有细粒度的顺序与退避策略 | 仅关系型数据库 | 需要运维 JobRunr 存储 |

即使使用 `mode=outbox`，选择（`@Externalized`）和对外映射仍由 EPR 负责，只有实际配送交给 Outbox。外部化完成后会发布 `EventExternalized` 事件（2.1，GH-1642），可以挂上统计或日志。投递到 RabbitMQ 时，outbox 模式要求 publisher confirm（2.1，GH-1727），且配送是阻塞式的（GH-1687）。

### 5.4 选择外部化路径

```mermaid
flowchart TB
  E["发布带 @Externalized 的领域事件"] --> M{"externalization.mode"}
  M -->|"module-listener 默认"| ML["@ApplicationModuleListener<br/>提交后发送到 broker"]
  M -->|"outbox 2.1+"| OX["Namastack Outbox<br/>或 JobRunr 9"]
  OX --> OT["同一事务写入 outbox 行<br/>与业务提交一起确定"]
  OT --> OD["轮询器异步投递<br/>按 key 保序并重试"]
  ML --> B["Kafka 或 AMQP broker"]
  OD --> B
  ML -.->|"失败时由 EPR 重投"| RS["FailedEventPublications"]
  OD -.->|"重试耗尽"| DL["失败记录与告警"]
```

### 5.5 2.2 修复的外部化缺陷

如果外部化已在生产使用，升级本身就能修掉几项问题。

- 路由 SpEL 改为对**原始事件**求值，而不是映射后的载荷（GH-1896）。按 5.2 的示例以原始事件为基准写表达式即可。
- Namastack Outbox 保存原始领域事件而非映射值（GH-1895），并修复 Namastack 路由键解析（GH-1861）。
- 使用 `ApplicationListener.forPayload(...)` 构造的监听器时出现 `ClassCastException`（GH-1783）。
- 类路径存在 Jackson 2 时的 Rabbit 配置冲突（GH-1776）。
- 已被 `registry-trigger-annotation` 排除的监听器仍因不可序列化事件而崩溃（GH-1903）。
- MongoDB 存储的 archive 完成模式（GH-1412）以及 Staleness Monitor 写入 `FAILED` 的问题（GH-1855）。

## 6. 测试策略、运维、故障应对与 12 项清单

### 6.1 用 `@ApplicationModuleTest` 按模块启动

`@ApplicationModuleTest` 像 `@SpringBootTest` 一样启动全部层次，但把启动范围限制在**测试所在模块及其依赖**。

- `STANDALONE`（默认）——只启动当前模块
- `DIRECT_DEPENDENCIES`——加上直接依赖
- `ALL_DEPENDENCIES`——整棵依赖树

如果存在其他模块的 Bean（外发依赖），启动会失败；与其扩大模块范围，不如用 `@MockitoBean` 断开。跨模块注入依赖过多，本身就是该改用事件的信号。

从 2.1 起还能与 Boot 的切片测试结合。把 `@ModuleSlicing` 加在 `@DataJpaTest` 等注解上，就能同时按横向（层次）和纵向（模块）切片。

```java
@ModuleSlicing
@DataJpaTest
class OrderRepositoryTests {
  @Autowired OrderRepository orders;
  // …
}
```

另外，Boot 4 中测试注解的包名有变化（`org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest`）。Boot 4.2 下 `@Nested` 类上 `@ApplicationModuleTest` 解析不正确的问题，也在 2.2 RC 中修复（GH-1890）。

### 6.2 `Scenario` API 与 `notToArrive()`

`Scenario` 把“刺激 → 期望结果”写成一条链：以 `publish()` 或 `stimulate()` 开始，接 `andWaitForEventOfType(...)`、`matching(...)`，以 `toArriveAndVerify(...)` 收尾。刺激在新的回调事务里执行，不受 `@Transactional` 测试回滚保护；数据库改动要自己清理（`andCleanup(...)` 等）。

```java
@ApplicationModuleTest
class InventoryIntegrationTests {

  @Test
  void completedOrderDecreasesStock(Scenario scenario) {
    scenario.publish(new OrderCompleted(orderId, List.of(new OrderLine("SKU-1", 2))))
        .andWaitForEventOfType(StockDecreased.class)
        .matching(event -> event.sku().equals("SKU-1"))
        .toArriveAndVerify(event -> assertThat(event.remaining()).isEqualTo(8));
  }

  @Test
  void cancelledOrderDoesNotDecreaseStock(Scenario scenario) {
    scenario.publish(new OrderCancelled(orderId))
        .andWaitAtMost(Duration.ofSeconds(1))
        .forEventOfType(StockDecreased.class)
        .notToArrive();
  }
}
```

`notToArrive()` 是 2.2 新增（GH-1357）。“事件没来”只能靠等待证明，所以它会**跑满设定的等待时间后才通过**。默认等待偏长，记得用 `andWaitAtMost` 缩短。还要验证刺激返回值时，用 `notToArriveAndVerify(result -> ...)`。

也可以把 `PublishedEvents` 或 `AssertablePublishedEvents` 作为参数注入，用 `ofType(...).matching(...)` 断言。自 2.1 起，两个 API 默认都能看到**所有线程**发布的事件（`spring.modulith.test.thread-bound-published-events=false`）。异步监听器发出的事件也会被捕获，原先断言精确条数的测试值得复查一遍。

### 6.3 基于变更检测的测试执行

在测试作用域引入 `spring-modulith-junit` 后，JUnit 扩展只运行**发生变更的模块及其下游模块**的测试。

- 检测方式：`spring.modulith.test.file-modification-detector` 设为 `uncommitted-changes`、`reference-commit`、`default`（默认：未提交加上未推送到跟踪分支的变更），或某个 `FileModificationDetector` 实现类名。
- CI 中把 `spring.modulith.test.reference-commit` 设为上一次成功构建的提交号。
- 完全没有变更时的行为由 `spring.modulith.test.on-no-changes` 决定（默认 `execute-all`，`skip-all` 则跳过）。
- IDE 内运行、构建文件变化、类路径资源变化、无变更时，不做优化。
- 2.2 修复了 git 子模块工作树中检测失败（GH-1849）以及并行执行测试类时的 `ConcurrentModificationException`（GH-1789）。

从上下文缓存、容器生命周期入手排查慢测试的一般策略，见 [Spring Boot 测试实战策略](/zh/posts/spring-boot-testing-strategy/)。

### 6.4 `Moments` 与时间事件

引入 `spring-modulith-moments` 后，可以监听从 `SecondHasPassed` 到 `YearHasPassed` 的期限流逝事件。

- `spring.modulith.moments.granularity`——`seconds`、`minutes`、`hours`（默认）、`days`。选更细的粒度也会发出更粗粒度的事件（2.2 加入秒和小时，GH-1688）。
- `enable-time-machine=true` 时，`Moments` Bean 变成 `TimeMachine`，测试可以推进时间并一次性发出中间事件。
- `locale`（周边界计算）、`zone-id`（默认 UTC）、`quarter-start-month` 用于调整边界。
- **2.2 起测试中自动关闭调度**（GH-1995），测试不再受生产周期影响。依赖生产调度器的测试应改用 `TimeMachine`。
- 2.2 还修复了 `WeekHasPassed` 忽略区域设置的每周起始日（GH-2017）以及时间推进事件顺序（GH-1976）的问题。

### 6.5 运维——状态列就是仪表盘

启用 EPR 后，`event_publication` 表就是运维仪表盘。

```sql
-- 按状态看积压
SELECT status, count(*) AS rows, min(publication_date) AS oldest
FROM event_publication
GROUP BY status
ORDER BY rows DESC;

-- 等待重投和重投中的失败行
SELECT id, event_type, listener_id, completion_attempts,
       publication_date, last_resubmission_date
FROM event_publication
WHERE status IN ('FAILED', 'RESUBMITTED')
ORDER BY publication_date
LIMIT 50;
```

告警阈值各团队不同，但经验上先看三条。

- `status = 'FAILED'` 的行 N 分钟没有减少 → 检查重投批处理是否在跑、监听器是否持续失败
- `status = 'PROCESSING'` 的行比 `staleness.processing` 更久 → 检查 Staleness Monitor 是否开启、监听器是否变慢
- `event_publication` 总行数线性增长 → purge 没在跑，或考虑改用 `archive`、`delete`

`/actuator/modulith` 能把模块依赖图以 JSON 取出，与文档、告警对照；`module.events.published` 可看各模块事件发布量走势。

### 6.6 症状与应对

| 症状 | 常见原因 | 应对 |
|---|---|---|
| 启动失败：staleness 配置 | 2.2 拒绝 0 超时 | 删除为 0 的属性，只给需要的状态设正值 |
| 重投一直失败 | 不可序列化的载荷或永久错误 | 用 `AbandonPolicy` 标为 `ABANDONED`，接上日志与告警 |
| 同一事件跑两次 | at-least-once、回退 `in-interceptor`、崩溃 | 监听器幂等化（收件箱键、条件 UPDATE） |
| `serialized_event` 超长 | JPA 建出的 `varchar(255)` 模式 | JDBC starter 加 Flyway 掌管的模式（GH-1057） |
| 完成行无限增长 | `update` 模式没有 purge | 加 purge 批处理，或改 `archive`、`delete` |
| 事务提交了但监听器没跑 | `registry-trigger-annotation` 配错、在事务外发布 | 检查被跟踪的注解，把发布放进事务 |
| 只有外部 broker 失败 | 默认外部化的重试能力有限 | `mode=outbox` 加 Namastack、JobRunr，监控失败行 |
| 生产才发现边界违规 | 只有测试，没有启动校验 | 打开 `verification-enabled=true` |

### 6.7 12 项清单

1. 模块按顶级包划分，公开 API 与 `internal` 分开
2. 每个模块都写明了 `allowedDependencies`（并弄清 `:: *` 与 `:: **` 的区别）
3. CI 中运行着结构测试（`ApplicationModules.verify()`）
4. 生产配置启用了 `spring.modulith.runtime.verification-enabled=true`
5. `Documenter` 产物（图、画布）已挂到设计文档
6. EPR 使用 JDBC starter，模式由 Flyway 掌管
7. 有意选择了 `completion`（2.2 默认 `in-listener`）与 `completion-mode`
8. `staleness` 超时都设为正值，并配了告警
9. 用 `AbandonPolicy` 或 `abandon-after-attempts` 区分了永久失败
10. 重投批处理运行在单实例上，或在分布式锁保护之下
11. 所有监听器都幂等
12. 若要向外部发送事件，已决定 `module-listener` 是否够用、是否需要 Outbox 模式

### 6.8 延伸阅读

- [Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)——SKIP LOCKED 轮询、outbox 表、CDC 与 EPR 的区别
- [Spring Boot 测试实战策略](/zh/posts/spring-boot-testing-strategy/)——上下文缓存、Testcontainers、`@MockitoBean`
- [Spring `@Transactional` 常见陷阱](/zh/posts/spring-transactional-pitfalls/)——代理、回滚与 `REQUIRES_NEW` 的边界
- [分布式调度器实战设计](/zh/posts/distributed-scheduler-design/)——把重投与 purge 批处理绑在一个实例上
- [无停机模式迁移实战](/zh/posts/zero-downtime-schema-migration/)——在模块级 Flyway 之上叠加 expand-contract
- [Kafka 消费者重试与 DLQ 实战设计](/zh/posts/kafka-consumer-retry-dlq-design/)——`ABANDONED` 与 DLT 的角色对比
