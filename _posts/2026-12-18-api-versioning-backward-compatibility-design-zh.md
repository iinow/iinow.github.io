---
layout: post
title: "REST API版本控制与向后兼容实战设计：URI与Header策略、RFC 9745 Deprecation与Spring Boot 4"
summary: "REST API版本控制与向后兼容实战设计：破坏性变更判定、Expand-Contract、URI/Header/Query/媒体类型四大策略、Spring Framework 7原生版本管理，以及RFC 9745与RFC 8594弃用头部的完整生命周期。"
image: /img/og/api-versioning-backward-compatibility-design-zh.png
image_alt: "REST API版本控制与向后兼容实战设计：URI与Header策略、RFC 9745 Deprecation与Spring Boot 4"
category: 开发
lang: zh
ref: api-versioning-backward-compatibility-design
permalink: /zh/posts/api-versioning-backward-compatibility-design/
---

<dl class="facts">
  <div><dt>Deprecation RFC</dt><dd>9745</dd></div>
  <div><dt>Sunset RFC</dt><dd>8594</dd></div>
  <div><dt>Spring Framework</dt><dd>7.0</dd></div>
  <div><dt>不支持的版本</dt><dd>400</dd></div>
</dl>

## “v1 响应里只改了一个字段名，App 就挂了”

那是一个周五晚上的发布。在 `GET /api/orders/{id}` 的响应里，我们把 `totalAmount` 缩短成 `amount`，把 `status` 的值从 `PAID` 改成小写 `paid`，还给 `POST /api/orders` 新增了表示币种的必填字段 `currency`。同一天一起发布的 Web 前端一切正常。

到了周末，三处出了问题。

- **移动端 App 1.4.2** — 应用商店审核和用户更新要两周，已经发布出去的版本原封不动。因为没有 `totalAmount`，订单历史页面的合计显示成了 0。
- **合作方的结算批处理** — 每天夜里按 `status == "PAID"` 过滤出来的列表变空了。服务器返回 200，只有客户端悄悄坏了。
- **公司内部另一个团队的客户端** — 它不发送 `currency`，订单创建开始被 400 拦下。

这些都不是“服务器 bug”，而是**破坏了契约的变更**。原因归结为一点：改响应 schema 很容易，却没有一套流程去确认这个变更会对**已经发出去的代码**产生什么影响，也没有传递变更的手段（版本和弃用信息）。

本文梳理这条线：① 什么是破坏性变更、什么是安全变更（以及 OpenAPI diff 抓不到的部分），② URI、Header、Query、媒体类型四种版本策略的实际取舍，③ Spring Framework 7 / Spring Boot 4 的原生 API 版本管理，④ 用 RFC 9745 `Deprecation` 与 RFC 8594 `Sunset` 头部结束一个版本的生命周期。与响应缓存的关系见 [HTTP 缓存与 CDN 实战设计](/zh/posts/http-caching-cdn-design/)，错误响应格式见 [Spring Boot 异常处理与 RFC 9457 Problem Details](/zh/posts/spring-boot-error-handling-problem-details/)。

## 1. 向后兼容的界线 — 什么样的变更会破坏兼容

### 1.1 向后兼容就是“只做加法”

向后兼容的定义很简单：**新服务器原样接受现有客户端的请求，并原样返回这些客户端期待的响应。** 关键在于，“现有客户端期待什么”不在 schema 里，而在**客户端代码**里。

GitHub REST API 文档把这条界线明确分为 breaking change 和 additive change。破坏性的包括：删除操作；删除或重命名参数、响应字段；新增必填参数；把可选参数改为必填；改变类型；删除 enum 值；给已有参数新增校验规则；改变认证或授权要求。相反，新增操作、可选参数、可选请求头、响应字段或响应头、enum 值，都是适用于所有受支持版本的 additive 变更。

客户端侧撑得住这一点的是 **Tolerant Reader**（宽容的读取者）：只读自己的字段，忽略不认识的字段，遇到不认识的 enum 值也不崩，走默认分支。只有服务器的**加性变更**与客户端的**宽容读取**对上，才能少建版本。顺便和 gRPC 对比一下很有意思 —— 就像 [gRPC 实战设计](/zh/posts/grpc-production-design/) 里说的，Protobuf 用字段编号和 `reserved` 把兼容性规则放在编译期强制执行，而基于 JSON 的 REST API 没有这种强制机制，只能靠人和自动化来补位。

### 1.2 破坏性变更与安全变更

把日常评审里会出现分歧的变更列成表，大致如下。

| 变更 | 判定 | 原因 |
|---|---|---|
| 请求新增可选字段 | 安全 | 不发送的客户端用默认值照常工作 |
| 响应新增字段 | 条件安全 | 客户端必须忽略未知字段 |
| 新增端点 | 安全 | 不影响已有路径和行为 |
| 新增 enum 输入值 | 安全 | 已有值的含义不变 |
| 新增 enum 输出值 | 有条件 | 处理不了未知值的客户端会坏 |
| 新增必填请求字段 | 破坏 | 之前合法的请求变成 400 |
| 删除、重命名、改类型字段 | 破坏 | 反序列化失败或含义改变 |
| 改方法、路径、状态码 | 破坏 | 路由和分支逻辑错位 |
| 加强校验（范围、正则） | 破坏 | 之前合法的请求被拒 |
| 改变响应嵌套结构 | 破坏 | 下面的路径取不到值 |
| 加强认证或权限要求 | 破坏 | 之前能调的变成 401/403 |

### 1.3 为什么“有条件”真的是有条件的

表里标为“有条件”的项，服务器一侧判断不了，得看客户端实现。

**响应新增字段与 Jackson 3。** Spring Boot 4 默认使用 Jackson 3，而 Jackson 3 默认关闭 `FAIL_ON_UNKNOWN_PROPERTIES`，未知响应字段会被忽略，所以两端都是 Boot 4 时新增字段大体安全。不过 Boot 4 的 `spring.jackson.use-jackson2-defaults=true` 会重新打开这个开关（spring-boot #49951），已在 4.0.5 之后修复。其他技术栈的默认值各不相同 —— 多数动态语言客户端会忽略未知字段，但开了严格 schema 校验（例如“禁止额外字段”模式）的客户端，从那一刻起就会抛 400 或异常。

**扩展 enum 输出值。** 给输入 enum 加值是安全的，给输出 enum 加值只对认识该值的客户端安全。没有 default 分支的 `switch (status) { case PAID -> ...; case ... }`，在这个值出现的第一刻就是错误。

**数字与 null 的陷阱。** 把 32 位的 `id` 换成 64 位 JSON number，JavaScript 客户端在超过 `2^53 - 1` 时会悄悄四舍五入。以前一直有值的字段现在偶尔发 `null` 或干脆省略，没写 null 检查的客户端就崩了。把字段类型从字符串 `"1000"` 改成数字 `1000` 同样是破坏性变更。

**schema 之外的改变。** OpenAPI diff 工具能抓 schema 变化，却抓不到**排序顺序、默认分页大小、舍入规则、时区（UTC→KST）、错误码字符串、幂等语义**的变更。这类变更只有文档、发布说明和契约测试能兜底。[API 幂等键实战设计](/zh/posts/idempotency-key-design/) 里讨论的重试语义变化也属于这一类。

### 1.4 Expand-Contract —— 在保持兼容的前提下改变的四个阶段

如果破坏性变更没法“一次到位”，就把变更拆到多次发布里，让**两种形态暂时共存**。这和 [零停机 schema 迁移](/zh/posts/zero-downtime-schema-migration/) 中给列改名的 Expand-Contract 是同一个模式。

```mermaid
flowchart TD
  S1["1. Expand — 新增字段或端点<br/>保留原有响应"] --> S2["2. Dual Write — 读写都<br/>同时记录两种形态"]
  S2 --> S3["3. Migrate — 迁移客户端<br/>确认旧版本调用量归零"]
  S3 --> S4["4. Contract — 删除旧字段和端点<br/>在 Deprecation 宽限期之后"]
```

1. **Expand** — 新增 `amount` 字段，同时继续返回 `totalAmount`。请求里带新字段就接收，不带也能工作。
2. **Dual Write** — 新的写入路径同时记录两边，或从一边派生，让两个值保持同样含义。需要回填就用批处理或读取时转换补上。
3. **Migrate** — 把客户端迁到新字段。服务器同时提供两种形态，客户端发布顺序就自由了。用按版本的调用量指标确认旧版本流量已接近零。
4. **Contract** — 过了足够的宽限期再删掉旧字段。到这一步破坏性变更才算完成，但已经没剩多少客户端，谁也不会坏。

**两道自动检查。** 第一，在 CI 里比对两份 OpenAPI 规范，标出 breaking 变更。把两份规范贴进博客的 [在线 OpenAPI Diff 工具](/zh/online/openapi-diff/)，它会按端点标出破坏性还是安全变更，PR 阶段就能机械地拦下“这个改动会破坏 v1”。第二，用消费者驱动的契约测试（Consumer-Driven Contract Test，例如 Pact）把客户端真正期待的字段和状态码固定成契约。就像 [Spring Boot 测试实战策略](/zh/posts/spring-boot-testing-strategy/) 里说的，这类测试要靠共享测试上下文保持轻量。

## 2. 四种版本策略

API 版本化没有“最优解”。Spring 团队在介绍这个功能时，也顺带提到了 Roy Fielding 并不推荐版本化。归根到底，这是**把版本放在哪里，以及它在缓存、路由、日志和开发者体验上留下什么成本**的问题。

### 2.1 URI 路径 — `/api/v1/orders`

最常见的做法。版本是 URL 的一部分，浏览器地址栏、日志、CDN 缓存键、API 网关路由规则就都自然按版本分开。把 `/api/v1/*` 路由到旧服务、`/api/v2/*` 路由到新服务，在网关里也很自然（[Kubernetes Gateway API 实战设计](/zh/posts/kubernetes-gateway-api-design/) 里的路径匹配就是一例）。

- 优点：直观易懂，测试调试简单，缓存、路由、监控都免费按版本区分。
- 缺点：违背“URI 是资源不变标识符”的 REST 原则；路径按版本重复；文档结构随版本膨胀。版本进了路径，同一个资源就有了不同的 URI，链接、书签、权限规则也得按版本分别管理。

### 2.2 请求头 — `API-Version: 1.0`

让 URI 保持干净，把版本放进请求头。Spring Framework 7 文档的默认示例用的就是 `API-Version` 头。也方便网关或服务网格统一注入。

- 优点：路径只指向资源，同一个端点可以并排放不同版本的处理器。
- 缺点：在浏览器地址栏或 curl 里试很麻烦。**在缓存上风险最大。** 一个 URL 按版本返回不同内容，必须加 `Vary: API-Version`，并让 CDN、代理把它纳入缓存键。漏了，v2 客户端就会拿到 v1 的缓存（见 [HTTP 缓存与 CDN 实战设计](/zh/posts/http-caching-cdn-design/) 的 `Vary` 一节）。在浏览器里，自定义请求头会触发 CORS 预检，`Access-Control-Allow-Headers` 里必须有 `API-Version`。

### 2.3 查询参数 — `?version=1.0`

地址里直接看得见，测试和分享最容易，适合人工直接调用的管理 API 或内部工具。

- 优点：浏览器和 curl 立刻能试，日志里也留有版本。
- 缺点：缓存键包含查询串，版本会把缓存切开，还会和无关参数混在一起。作为可选参数，“不传是什么版本”变得含糊，路由规则分散在边缘设备和代码里。

### 2.4 媒体类型参数 — `Accept: application/json;version=1.0`

把版本放进内容协商，是最贴近 REST 原则的方式。`application/vnd.example.v1+json` 这类厂商媒体类型属于同一类。Spring Framework 7 用 `useMediaTypeParameter(MediaType.APPLICATION_JSON, "version")` 支持它。

- 优点：同一个 URL 协商表示格式和版本，这个头本来就在 `Vary: Accept` 里，和缓存规则合得来。
- 缺点：配置和调试最复杂，浏览器、监控工具、网关往往不能正确显示或路由媒体类型参数。不同客户端库默认的 `Accept` 头不一样，也容易出岔子。

### 2.5 一览对比

| 策略 | 优点 | 缺点 |
|---|---|---|
| 路径 `/api/v1/orders` | 缓存、路由、日志自然分开 | 破坏 URI 不变性，路径和文档重复 |
| 请求头 `API-Version: 1.0` | URI 干净，边缘可统一注入 | 浏览器、curl 不好试；漏 `Vary` 出缓存事故；CORS 预检 |
| 查询 `?version=1.0` | 最好试、好分享，日志可见版本 | 污染缓存键，可选参数混淆，路由规则分散 |
| 媒体类型 `application/json;version=1.0` | 忠于内容协商，与 `Vary: Accept` 一致 | 配置调试复杂，工具支持弱 |

### 2.6 版本格式 — SemVer 与日期式

和策略同样重要的是**版本里放什么数字（或日期）**。

- **语义化版本** — `1.0`、`1.2.3`。通常只公开 major，minor 用于兼容的新增。Spring 默认的 `SemanticApiVersionParser` 把 major、minor、patch 解析成整数，缺的部分补 0，所以 `1` 和 `1.0` 比较为同一版本。patch 版本通常不出现在 API 契约里。
- **日期式** — GitHub REST API 用发布日期命名版本，例如 `X-GitHub-Api-Version: 2026-03-10`，不带头时默认 `2022-11-28`。新版本发布后，上一个版本至少再支持 24 个月；请求不再支持的版本会得到 `410 Gone`。Stripe 也在 `Stripe-Version` 头里用 `2026-12-16.endive` 这类日期式版本。变更频繁又小的组织，用日期更容易追溯“什么时候变的”。但日期字符串默认解析器没法比较大小，需要自定义解析器。

### 2.7 怎么选

```mermaid
flowchart TD
  Q1{"API 有组织外的<br/>消费者吗?"} -->|"有 · 公开 API"| A["URI 路径版本<br/>/api/v1/orders"]
  Q1 -->|"没有 · 内部服务"| Q2{"CDN、代理缓存<br/>按版本分开吗?"}
  Q2 -->|"是"| B["URI 路径，或<br/>Vary: API-Version"]
  Q2 -->|"否"| Q3{"已经在用<br/>Accept 协商吗?"}
  Q3 -->|"是"| C["媒体类型参数<br/>application/json;version=1.0"]
  Q3 -->|"否"| D["请求头<br/>API-Version: 1.0"]
```

无论选哪种，**只选一种并在所有层级保持一致**才重要。需求来了就临时加一种，最后同一个 API 里会混着 `/v1`、请求头和查询参数。

## 3. Spring Framework 7 / Spring Boot 4 的原生 API 版本管理

2025 年 11 月 13 日 GA 的 Spring Framework 7.0 和 11 月 20 日的 Spring Boot 4.0，把 API 版本管理做成了框架功能。以前要么在 `@RequestMapping` 里手写 `/v1`，要么自己写拦截器；现在**版本解析、解析器转换、校验、映射和弃用提示**都收进一个策略 `ApiVersionStrategy`。这个功能覆盖 MVC 与 WebFlux、`RestClient`、`WebClient`、HTTP Interface 客户端和测试客户端。

### 3.1 启用 — 属性或配置类二选一

用 Boot 属性开启是这样：

```properties
spring.mvc.apiversion.use.header=API-Version
spring.mvc.apiversion.supported=1.2,1.3,2.0
```

WebFlux 用 `spring.webflux.apiversion.*`，名字相同。主要属性如下。

| 属性 | 作用 |
|---|---|
| `spring.mvc.apiversion.use.header` | 从请求头解析版本 |
| `spring.mvc.apiversion.use.path-segment` | 从路径第 N 段解析 |
| `spring.mvc.apiversion.use.query-parameter` | 从查询参数解析 |
| `spring.mvc.apiversion.use.media-type-parameter` | 从 `Accept`/`Content-Type` 参数解析 |
| `spring.mvc.apiversion.supported` | 支持的版本列表 |
| `spring.mvc.apiversion.default` | 未带版本时的默认版本 |
| `spring.mvc.apiversion.required` | 是否拒绝不带版本的请求 |
| `spring.mvc.apiversion.detect-supported` | 是否把映射里声明的版本自动纳入支持（默认 `true`） |

用 Java 配置实现同样的事，就重写 `WebMvcConfigurer.configureApiVersioning(ApiVersionConfigurer)`。

```java
@Configuration
public class WebConfig implements WebMvcConfigurer {

    @Override
    public void configureApiVersioning(ApiVersionConfigurer configurer) {
        configurer.useRequestHeader("API-Version")
                  .addSupportedVersions("1.2", "1.3", "2.0");
    }
}
```

要注意的是**不要把属性和 `configureApiVersioning` 同时放**。官方文档也说明两者选其一。

### 3.2 映射 — `version` 属性与基准版本（baseline）

开启版本管理后，`@RequestMapping` 系列注解多了 `version` 属性。

```java
@RestController
@RequestMapping("/orders")
public class OrderController {

    @GetMapping(path = "/{id}", version = "1.2+")
    OrderResponse getOrder(@PathVariable Long id) {
        // 对 1.2 及以上所有受支持版本生效的基准版本映射
        ...
    }

    @GetMapping(path = "/{id}", version = "2.0")
    OrderResponseV2 getOrderV2(@PathVariable Long id) {
        // 只在 2.0 改变响应结构的端点单独拆出方法
        ...
    }
}
```

关键在 `"1.2+"` 这个**基准版本（baseline）**写法。当受支持版本为 `1.2`、`1.3`、`2.0` 时，`version = "1.2+"` 的方法对未变的端点同时处理 1.2 和 1.3。新版本出来时不必复制所有控制器方法，只给行为真的变了的端点加 `version = "2.0"` 方法即可。2.0 里没变的端点继续由那一个 `1.2+` 方法承担。

请求头、查询、媒体类型策略只靠 `version` 属性就能完成映射，而**路径分段策略**得在路径里留出版本的位置。

```java
@RestController
@RequestMapping("/api/{version}/orders")
public class OrderController { /* @GetMapping("/{id}") ... */ }
```

```java
configurer.usePathSegment(1)   // /api/{version}/orders → 索引 1
          .addSupportedVersions("1.2", "2.0");
```

路径分段的解析器不允许返回 `null`，也就不会让位给其他解析器。也就是说开启路径版本后，它不会和别的策略混着用。

### 3.3 解析器与校验 — 400 从哪里来

默认解析器是 `SemanticApiVersionParser`。它也接受带 `v` 前缀的 `v2.0`，并把 `1` 和 `1.0` 视为同一版本。要按日期做版本，就换掉 `ApiVersionParser`。这是个函数式接口，一个 lambda 就够。

```java
configurer.setVersionParser(version -> LocalDate.parse(version));
```

校验体现为两种异常：

- **不支持的版本** — `InvalidApiVersionException` → 400。例如支持列表是 `1.0, 2.0` 却请求 `3.0`。
- **缺少版本** — `MissingApiVersionException` → 400。版本为必填而请求没带这个头时发生。

记住一条规则就不会乱：**开启版本管理后版本默认必填**，设置了 `defaultVersion` 就会自动变成可选。反过来，只设 `required=false` 而不给默认版本时，没带版本的请求会使用**最新版本**。旧客户端不带头的状态下打开这个，某天就会一起跳到最新行为。

支持版本列表默认**从控制器映射自动发现** —— 部署了新版本的映射，那一瞬间该版本就生效了。想先预备下一个版本又不开放，就设 `detect-supported=false`，只放行 `supported` 里写明的版本。要把 400 的响应体统一成 RFC 9457 `ProblemDetail`，就在 `@RestControllerAdvice` 里把这两种异常转成 `ProblemDetail`（[RFC 9457 Problem Details](/zh/posts/spring-boot-error-handling-problem-details/)）。

### 3.4 请求到达处理器的路径

```mermaid
sequenceDiagram
  participant C as 客户端
  participant S as ApiVersionStrategy
  participant M as 处理器映射
  participant H as 控制器
  C->>S: GET /orders/42 + API-Version 1.2
  S->>S: Resolver 解析与 Parser 转换
  alt 不支持的版本
    S-->>C: 400 InvalidApiVersionException
  else 支持的版本
    S->>M: 选择 version 1.2 映射
    M->>H: 调用处理器
    H-->>S: 响应
    S-->>C: 追加 Deprecation · Sunset · Link 头
  end
```

### 3.5 客户端与测试里怎么带版本

版本在请求头里时，客户端用 `ApiVersionInserter` 一次决定“放在哪、怎么放”，每次调用只传版本值。

```java
RestClient client = RestClient.builder()
        .baseUrl("http://localhost:8080")
        .apiVersionInserter(ApiVersionInserter.useHeader("API-Version"))
        .build();

OrderResponse order = client.get().uri("/orders/{id}", 42L)
        .apiVersion(1.1)
        .retrieve()
        .body(OrderResponse.class);
```

也可以用 Boot 属性：`spring.http.client.restclient.apiversion.insert.header=API-Version`。HTTP Interface 客户端把版本写在注解上：`@GetExchange(url = "/{id}", version = "1.1")`。测试里把同一个 inserter 交给 `RestTestClient`、`WebTestClient`，给 MockMvc 传 `ApiVersionInserter` 和 `ApiVersionStrategy`。

## 4. Deprecation 与 Sunset — 怎么结束一个版本

比新建版本更难的，是**结束旧版本**。“下个月会下线”只发一封邮件是不够的。响应本身要用机器可读的头说清楚“这个版本已弃用，到这里为止”。这两个标准就是 RFC 9745（`Deprecation`，2025 年 3 月，Standards Track）和 RFC 8594（`Sunset`，2019 年 5 月，Informational）。

### 4.1 两个头的语法与区别

| 头 | 格式 | 含义 | 示例 |
|---|---|---|---|
| `Deprecation` | Structured Field Date（RFC 9651 §3.3.7）`@` 加 epoch 秒 | 弃用开始（或计划）时间 | `Deprecation: @1796083200` |
| `Sunset` | HTTP-date（RFC 8594） | 预计停止响应的时间 | `Sunset: Wed, 30 Jun 2027 00:00:00 GMT` |
| `Link` | `rel="deprecation"` / `rel="sunset"` | 迁移指南或政策文档 URL | `rel="deprecation"; type="text/html"` |

- `@1796083200` 是 2026 年 12 月 1 日 00:00 UTC。RFC 9745 把 `Deprecation` 定义为 **Item Structured Field**，值必须是 RFC 9651 的 Date 类型（`@` 后跟 Unix 秒整数）。这和早期草案的 `Deprecation: true` 写法不同。实际上 GitHub REST API 文档现在仍在 `Deprecation` 里发 RFC 7231 格式的 HTTP-date（例如 `Wed, 27 Nov 2019 14:34:29 GMT`），所以客户端同时兼容 `true`、`@秒` 和 HTTP-date 最稳妥。
- **`Sunset` 不能早于 `Deprecation`。** RFC 9745 §4 明确写道：Sunset 的时间戳不得早于 Deprecation 的时间戳（MUST NOT）。如果因为配置失误出现这种情况，应视为客户端开发者该向服务端开发者确认的问题。
- **弃用不改变行为。** RFC 9745 §5：带了 `Deprecation` 头的资源仍按以前的方式工作。弃用信息只是提示，客户端应当在其缺席时也能工作。
- `Link` 头用 RFC 8288 格式：迁移文档用 `rel="deprecation"`，下线说明用 `rel="sunset"`。RFC 9745 也介绍了只发 `Link` 不发 `Deprecation` 来事先公布弃用政策的用法。

实际响应长这样。

```http
HTTP/1.1 200 OK
Content-Type: application/json
Deprecation: @1796083200
Sunset: Wed, 30 Jun 2027 00:00:00 GMT
Link: <https://api.example.com/docs/migrate-orders-v2>; rel="deprecation"; type="text/html"
Link: <https://api.example.com/docs/orders-v1-retirement>; rel="sunset"; type="text/html"
```

### 4.2 在 Spring Framework 7 里自动加头

Spring Framework 7 内置了实现这两个 RFC 的 `StandardApiVersionDeprecationHandler`。用 `configureVersion("1.0")` 指定弃用版本，再在返回的 `VersionSpec` 上挂日期和链接。

```java
@Configuration
public class WebConfig implements WebMvcConfigurer {

    @Override
    public void configureApiVersioning(ApiVersionConfigurer configurer) {
        StandardApiVersionDeprecationHandler deprecation =
                new StandardApiVersionDeprecationHandler();
        deprecation.configureVersion("1.0")
                   .setDeprecationDate(ZonedDateTime.parse("2026-12-01T00:00:00Z"))
                   .setSunsetDate(ZonedDateTime.parse("2027-06-30T00:00:00Z"))
                   .setDeprecationLink(URI.create(
                           "https://api.example.com/docs/migrate-orders-v2"))
                   .setSunsetLink(URI.create(
                           "https://api.example.com/docs/orders-v1-retirement"));

        configurer.useRequestHeader("API-Version")
                  .addSupportedVersions("1.0", "1.1", "2.0")
                  .setDeprecationHandler(deprecation);
    }
}
```

`VersionSpec` 还有 `setRequestPredicate(...)`，可以把弃用头限定到某些请求（比如只对 `GET`）。只用属性配置加不了弃用处理器，所以要做弃用的应用，用一处 Java 配置统一管理 `configureApiVersioning` 更清爽。

### 4.3 版本生命周期与指标

```mermaid
flowchart TD
  A["Active — 所有客户端在用"] -->|"公告、更新日志 + Deprecation 头"| B["Deprecated — 保持原有行为<br/>追踪调用量、引导迁移"]
  B -->|"Sunset 到期"| C["Sunset — 410 Gone<br/>或网关拦截"]
  C --> D["Removed — 从 supported 移除"]
```

运营上要守的顺序：

1. **公告和带头同时开启。** 更新日志、开发者文档、给主要合作方的直接联系，加上所有响应上的 `Deprecation`、`Sunset`、`Link`。只加在一个端点上，不用这个端点的客户端就不知道。弃用政策可以挂在 API 首页文档的 `rel="deprecation"` 链接里。
2. **用指标看每个版本的调用量。** 在过滤器或拦截器里读请求版本，用 `version` 标签记到 Micrometer 计数器；条件允许再按 API Key、OAuth `client_id`、`User-Agent` 区分客户端。有了“还在用 v1 的客户端清单”，才能定下线时间。别让基数膨胀：只给版本这类取值少的维度打标签，客户端标识放到日志或基于日志的聚合里（[结构化日志与指标实战设计](/zh/posts/structured-logging-and-metrics-design/)）。
3. **留足宽限期。** GitHub 承诺新版本发布后至少支持 24 个月。即使是内部 API，如果有移动端这种无法强制更新的客户端，宽限期也要比 App 的支持周期更长。
4. **Sunset 之后用 410 区分。** 从支持列表里移除，会和不认识的版本一样变成 `InvalidApiVersionException` → 400。要更明确地说“它曾经有效、现在已经消失”，就给这个版本返回 `410 Gone`，或在网关拦截。GitHub 对不再支持的版本也返回 `410 Gone`。把 400（请求有误）和 410（资源已移除）分开，客户端调试会轻松很多。
5. **清理缓存。** 开启弃用头之前缓存在 CDN、代理上的响应里面没有这些头。开启时清理对应路径的缓存，或让 TTL 保持较短，客户端才能立刻看到。

### 4.4 常见陷阱

- **`default` 版本悄悄把版本变成可选。** 设了 `spring.mvc.apiversion.default`，没带版本的请求不会被拒绝，而是按这个版本处理。公开 API 这么配，新客户端也会一直留在旧版本。应把版本设为必填，让客户端库或网关带上请求头。
- **`required=false` 会把最新版本发出去。** 没有默认版本又把版本设为可选时，不带版本的请求会由最新版本处理。在这种状态下发布破坏性变更，一直省掉请求头的客户端会一起跳过去。
- **部署映射就等于开放版本。** `detect-supported` 默认 `true`，提前部署的下一个版本处理器立刻就能被该版本的客户端访问。想分阶段放开，就用 `detect-supported=false` 加显式的 `supported` 列表。
- **把路径分段和其他策略混着用。** 路径解析器不能返回 null，也不会落到别的解析器。开了路径版本化，就别指望请求头或查询解析还能一起工作。
- **在 minor 版本里放破坏性变更。** 在 `1.1 → 1.2` 里删字段，数字涨了契约照样破坏。语义化版本里 breaking 属于 major。基准版本（`1.2+`）是“这个方法处理 1.2 及以后所有版本”的承诺，所以破坏性变更必须放到新的 major。
- **把日期式版本交给默认解析器。** `SemanticApiVersionParser` 读不了日期字符串。换成 `setVersionParser(version -> LocalDate.parse(version))`，映射也写同样的形式 `version = "2026-12-01"`。

## 5. 收尾 — 上线前检查清单

- **先给契约分类** — 新增必填字段、删除或重命名字段、改类型、加强校验、改状态码或路径都是 breaking。加性变更不建新版本直接发。
- **让客户端宽容** — 忽略未知字段，未知 enum 值走默认分支，扛得住 null 和省略。新响应字段和 enum 扩展是否安全，由这个态度决定，不由服务器决定。
- **要改就走 Expand-Contract** — 新增 → 双写与回填 → 迁移 → 移除。和零停机 schema 迁移同一个顺序。
- **在 CI 里挂契约检查** — 用 OpenAPI diff 标出破坏性变更（[在线 OpenAPI Diff 工具](/zh/online/openapi-diff/)），用消费者驱动契约测试固定真实期待。
- **只选一种策略，连缓存和 CORS 一起设计** — 请求头版本要有 `Vary: API-Version` 和 CORS 预检；路径版本要一并考虑文档与路由重复的成本。
- **管理版本数量** — 活跃 major 保持一到两个，没变的端点用基准版本（`1.2+`）一个方法吸收。
- **用头和指标结束版本** — RFC 9745 `Deprecation`、RFC 8594 `Sunset`、`Link` 指引 → 按版本的调用量确认 → 宽限期后 410 或网关拦截。

版本管理不是“往 URI 里加 `/v2` 的规则”，而是**在不破坏已经发出去的客户端的前提下，让 API 能持续变化的契约管理**。先定义什么变更会破坏兼容，再决定版本放在哪里，最后定怎么结束，选择就简单得多。Spring Framework 7 把版本解析、校验和弃用头都收进了框架，剩下的决定就该照着自家 API 的消费者来做，而不是照着历史包袱。

延伸阅读：[HTTP 缓存与 CDN 实战设计](/zh/posts/http-caching-cdn-design/)、[Spring Boot 异常处理与 RFC 9457 Problem Details](/zh/posts/spring-boot-error-handling-problem-details/)、[零停机 schema 迁移](/zh/posts/zero-downtime-schema-migration/)、[gRPC 实战设计](/zh/posts/grpc-production-design/)、[API 幂等键实战设计](/zh/posts/idempotency-key-design/)、[结构化日志与指标实战设计](/zh/posts/structured-logging-and-metrics-design/)。
