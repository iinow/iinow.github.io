---
layout: post
title: "GraphQL 实战设计：DataLoader、安全限制、Persisted Queries 与 Spring for GraphQL 2.1"
summary: "从 GraphQL 的引入判断，到 DataLoader 解决 N+1、graphql-java 26 复杂度限制、APQ 与 PQL safelisting，以及 Spring for GraphQL 2.1 安全补丁的实战整理。"
image: /img/og/graphql-production-design-zh.png
image_alt: "GraphQL 实战设计：DataLoader、安全限制、Persisted Queries 与 Spring for GraphQL 2.1"
category: 开发
lang: zh
ref: graphql-production-design
permalink: /zh/posts/graphql-production-design/
---

<dl class="facts">
  <div><dt>Spring GraphQL</dt><dd>v2.1.1</dd></div>
  <div><dt>GraphQL Java</dt><dd>26.2</dd></div>
  <div><dt>默认 maxDepth</dt><dd>100</dd></div>
  <div><dt>安全清单</dt><dd>PQL</dd></div>
</dl>

GraphQL 把端点收成一个，但代价是**把查询形状的责任从服务器交给了客户端**。在 REST 里，`/orders` 一次请求的成本由服务器决定；在 GraphQL 里，一次请求的成本取决于客户端选了哪些字段、多深、多少别名、是否批量。所以 GraphQL 在实战中出问题的地方往往不是语法，而是运维——每个列表字段都出现 N+1，循环查询和一百个别名把数据库拖垮，schema 探测和任意文档执行完全敞开，老版本的 Spring for GraphQL 没有打安全补丁。

本文以 2026 年 12 月的基线——**Spring for GraphQL 2.1.1**（2026-12-17，由 Spring Boot 4.2.1 管理）、**GraphQL Java 26.2**（2026-11-13）、**java-dataloader 6.0.0**、**Apollo Router v2.19.2**（2026-12-03，若前置网关）——把 GraphQL 的运维设计分成六个部分。

1. 与 REST 有什么不同，什么时候引入
2. N+1 问题与 DataLoader——批处理策略、请求作用域、缓存污染
3. 查询复杂度限制与 DoS 防御——从 graphql-java 26 的默认值到基于成本的限制
4. Persisted Queries——APQ 与构建期注册的 PQL（Trusted Documents），逐步 safelisting
5. Spring for GraphQL 2.1 实战配置——传输层、三个安全补丁、异常处理与字段级授权
6. 可观测性、部分失败与运维检查清单

与 REST 的边界可参考 [REST API 版本控制与向后兼容实战设计](/zh/posts/api-versioning-backward-compatibility-design/)和 [HTTP 缓存与 CDN 实战设计](/zh/posts/http-caching-cdn-design/)，限流可参考 [API 限流实战设计](/zh/posts/api-rate-limiting-design/)。数据层的 N+1 可以配合 [JPA N+1 问题与抓取策略实战](/zh/posts/jpa-n-plus-one-and-fetch-strategy/) 一起读。

## 1. GraphQL 实战与 REST 的不同及引入标准

### 1.1 单一端点改变了什么

- GraphQL 用 schema 定义类型契约，通过一个 `POST /graphql` 接收 query、mutation、subscription。它减少过度获取（拿到不需要的字段）和获取不足（每个页面调用多次），让客户端只挑需要的字段。
- 但这种灵活性意味着**请求成本是客户端输入**。REST 里每个端点的成本、缓存键、权限都是固定的；GraphQL 里在同一个 URL、同一个 200 响应里，成本可以差出几个数量级。
- 按 GraphQL over HTTP 规范，客户端请求 `application/graphql-response+json` 时，解析和校验失败可以用 4xx；执行中的字段错误仍以 `200 OK` 和 `errors[]` 返回。只看 HTTP 状态码的监控会漏掉这些错误。

| 方面 | REST | GraphQL | 实战做法 |
|---|---|---|---|
| 缓存 | 按 URL、方法，CDN 与 ETag 直接可用 | POST 单一 URL，普通 HTTP 缓存不生效 | 允许 GET、QUERY，只带哈希的请求配合 CDN，Router `response_cache` |
| 限流 | 按端点的请求数 | 单次请求成本可变 | 深度、字段数、复杂度限制 + 基于成本的预算 |
| 可观测性 | 按路径看延迟、错误率 | 操作名、字段路径由客户端决定 | 把 operation name、field path 放进 span，注意指标基数 |
| 安全 | 按路径授权，IDOR 在路径参数里 | 所有字段都经过同一个 URL | 字段、resolver 级授权，introspection 与 safelist |
| 演进 | 版本 URI、Header，Deprecation | 向 schema 加字段、`@deprecated` | 删除字段前观测使用量，遵守兼容规则 |

### 1.2 值得引入与收益有限的情况

- **适合**：Web、移动端、合作伙伴等多个客户端且每屏需要的数据组合不同；聚合多个服务的 BFF；从 schema 生成客户端代码的组织；多个团队共享同一张领域图（Federation）。
- **收益有限**：单客户端的简单 CRUD、以静态 CDN 缓存为核心的公开查询 API、以上传下载为主的 API。这些场景用 REST 更简单，缓存、监控、套餐体系都能照旧。
- **与 gRPC 对比**：服务间内部通信 gRPC 依然更快、契约更紧。GraphQL 适合**客户端挑选字段的边界**（BFF、网关）。把内部通信原样保留，只为了模仿客户端选择性而硬塞一层 GraphQL，通常只会增加复杂度。

### 1.3 选型决策流程

```mermaid
flowchart TD
  A["有多个客户端且每屏需要的数据不同吗?"] -->|"是，Web、App、合作伙伴"| B["考虑 GraphQL：schema 契约与字段选择"]
  A -->|"否，单客户端简单 CRUD"| C["保持 REST 或 gRPC"]
  B --> D["以连接、聚合为核心的 resolver 很多吗?"]
  D -->|"否，以实体查询为主"| E["用 DataLoader 挡住 N+1，并设计第 3、4 章的限制"]
  D -->|"是"| F["考虑 REST 或 gRPC 后端 + 薄 BFF 的组合"]
  E --> G["用 Spring for GraphQL 2.1 或 Apollo Router 实现"]
  F --> G
```

决定引入之后，先定三件事：① resolver 如何批量读取数据（第 2 章），② 单次请求能有多大（第 3 章），③ 只允许执行哪些文档（第 4 章）。第 5 章讲这三件事在 Spring 里怎么落地。

### 1.4 生产就绪视角的权衡

- **减少过度获取 vs N+1 与复杂度攻击**：选择字段的自由会乘以数据层调用次数和查询成本。得到灵活性的同时，也要买下批处理和限制。
- **类型安全的 schema vs 演进规则**：删除字段、改类型都是破坏性变更。没有 `@deprecated(reason: ...)` 和使用量统计就不要删字段。把 [REST API 版本控制与向后兼容实战设计](/zh/posts/api-versioning-backward-compatibility-design/)里的原则原样用到 schema 上。
- **单一端点 vs 精细流量控制**：如果 WAF、套餐、缓存都按路径工作，GraphQL 只有一个路径。所以控制单位要移到操作（operation）和成本上。

## 2. N+1 问题与 DataLoader 实战设计

### 2.1 GraphQL 里 N+1 的样子

```graphql
query RecentBooks {
  books(first: 20) {
    id
    title
    author { id name }
  }
}
```

- `books` resolver 执行 1 次，`Book.author` 每本书执行 1 次 → **1 + 20 次查询**。再深入一层 `author.books` 就是 1 + 20 + 20×N。嵌套列表按乘法膨胀。
- GraphQL Java 的 `DataLoader` 把同一个 tick 里的 `load(key)` 收集起来，通过一次批处理调用交给批处理函数。`load` 返回 `CompletableFuture`（Spring 的 `Mono` 批处理函数返回 `Mono`），引擎在确定的 dispatch 时机调用批处理函数。
- DataLoader 在请求内按 key 缓存结果。一次请求里对同一个 Author ID 调用 20 次 `load`，批处理函数只看到一次。请求结束后 DataLoader 和缓存都被丢弃（Spring 按请求把它注册进 `DataLoaderRegistry`）。

### 2.2 Spring for GraphQL 接线——`@BatchMapping` 与 `BatchLoaderRegistry`

- 一个 `@BatchMapping` 接收父列表并返回 `Map<父, 子>` 就够了。它内部透明地完成 `BatchLoaderRegistry` 注册和 DataFetcher 绑定。作为 key 的 `Book` 需要 `equals`/`hashCode`，Java record 会自动生成。
- 需要按参数、上下文过滤等更细控制时，直接用 `BatchLoaderRegistry`。

```java
@Controller
public class BookController {

    private final BookRepository books;
    private final AuthorRepository authors;

    @QueryMapping
    public List<Book> books(@Argument int first) {
        return books.findRecent(Math.min(first, 50));
    }

    @BatchMapping
    public Mono<Map<Book, Author>> author(List<Book> list) {
        return Mono.fromCallable(() -> {
            Set<Long> ids = list.stream().map(Book::authorId).collect(Collectors.toSet());
            Map<Long, Author> byId = authors.findAllById(ids).stream()
                    .collect(Collectors.toMap(Author::id, Function.identity()));
            return list.stream().collect(Collectors.toMap(
                    Function.identity(), book -> byId.get(book.authorId())));
        }).subscribeOn(Schedulers.boundedElastic());
    }
}
```

```java
@Configuration
public class BatchConfig {

    public BatchConfig(BatchLoaderRegistry registry, AuthorRepository authors) {
        registry.forTypePair(Long.class, Author.class)
                .withName("authorById")
                .withOptions(options -> options.setMaxBatchSize(500))
                .registerMappedBatchLoader((ids, env) -> Mono.fromSupplier(() -> {
                    Map<Long, Author> byId = new HashMap<>();
                    authors.findAllById(ids).forEach(a -> byId.put(a.id(), a));
                    return byId;
                }));
    }
}
```

- 用 `forTypePair(Long.class, Author.class)` 时，DataLoader 名称默认是值类型的全限定类名，`@SchemaMapping` 方法不写名字，只靠 `DataLoader<Long, Author>` 泛型参数就能找到。若用 `withName("authorById")` 改名，`@SchemaMapping` 的 DataLoader 参数名也必须是 `authorById`。
- `withOptions` 接收 `DataLoaderOptions.Builder`，可设 `setMaxBatchSize`、`setCachingEnabled` 等。批处理大小上限用来守住 `IN (...)` 参数个数和数据库限制（例如 500）。
- `registerMappedBatchLoader` 接收 `Set<K>`，返回 `Mono<Map<K, V>>`，缺失的 key 可以不在 map 里。`registerBatchLoader` 则是按输入顺序返回 `List<V>` 的变体。
- 用 `BatchLoaderRegistry` 可以保证访问 `GraphQLContext` 和上下文传播（包括 Spring Security）。直接往 `DataLoaderRegistry` 注册 DataLoader 就享受不到这些。
- 在批处理函数里调用 JPA 仓库会发出一次 `IN` 查询。但 [JPA N+1 问题与抓取策略实战](/zh/posts/jpa-n-plus-one-and-fetch-strategy/)里的抓取策略要在这里重算一遍：`findAllById` 加载实体后又去碰它们的懒加载关联，N+1 只是下移了一层。加载器查询要用 `JOIN FETCH` 带上需要的关联，或者用 DTO 投影断开。

### 2.3 DataLoader 5.0 → 6.0 变了什么

- GraphQL Java 25.0（2025-11-10）引入了 **DataLoader 5.0.0**：`DataLoaderOptions` 的可变 `set` 方法被移除，只留 builder（以编译错误暴露），DataLoader 有了名字，计数器改成 `LongAdder`。
- **java-dataloader 6.0.0**（2025-11-05）把内部同步改成 CAS。`CacheMap.putIfAbsentAtomically` 必须原子且线程安全。默认实现是 `ConcurrentHashMap`，普通用户不受影响；只有自定义 `CacheMap` 的代码需要改。
- Spring for GraphQL 2.1.1 → GraphQL Java 26.2 → java-dataloader 6.0.0；Spring for GraphQL 2.0.8 → GraphQL Java 25.2 → java-dataloader 6.0.0。两代都使用 5.0 之后的 DataLoader API。

### 2.4 Dispatch 策略——PER_LEVEL、CHAINED、EXHAUSTED

| 策略 | dispatch 时机 | 优点 | 注意事项 |
|---|---|---|---|
| `PER_LEVEL`（默认） | 某一深度的所有 DataFetcher 结束后 dispatch 该层 DataLoader | 可预测，按层批处理清晰；25.0 做了重构和性能优化 | 层数深会多次 dispatch |
| `CHAINED` | 保持按层 dispatch，同时自动 dispatch 在批处理加载器内部调用的其他 DataLoader | 加载器里再调加载器不会卡住 | 实验 API，默认关闭。所有 DataLoader 必须经 `DataFetchingEnvironment.getLoader()` 获取 |
| `EXHAUSTED` | 引擎空闲时（没有运行中的 DataFetcher 或批处理加载器）dispatch，JS DataLoader 风格 | 一次收集最多的工作 | 实验 API，默认关闭。延迟和内存行为不同 |

- 两个实验策略通过每个请求的 `GraphQLContext` 标志开启（`__GJ_enable_data_loader_chaining`、`__GJ_enable_data_loader_exhausted_dispatching`），也有便捷 API。

```java
GraphQL.unusualConfiguration(executionInput)
        .dataloaderConfig()
        .enableDataLoaderChaining(true);   // 或 enableDataLoaderExhaustedDispatching(true)
```

- 两者都是 `@ExperimentalApi`，是请求级设置而非全局默认。实战基准是**先用默认的 PER_LEVEL**；存在 DataLoader 里调用另一个 DataLoader 的路径（例如 book → author → organization）时再试 CHAINED。CHAINED 是自动链式 dispatch，不是把批处理无限放大。EXHAUSTED 要测过延迟分布再决定。

### 2.5 请求作用域、缓存污染与内存

- DataLoader 绝不能是单例。Spring 的 `BatchLoaderRegistry` 按请求注册到 `DataLoaderRegistry`，请求结束就丢弃。自己创建并放在 `static` 里，缓存会跨请求混合，把别的用户的数据给出去。
- **把权限、租户放进 key。** 同一个 Author ID 因租户或权限结果不同时，用 `(tenantId, authorId)` 作 key，或者过滤批处理结果并让缓存只在请求范围内。
- 缓存只活一个请求，但一次请求读很大的列表照样按比例占内存。给列表字段的页大小设上限（3.3 节），并用 `setMaxBatchSize` 限制单批 key 数。
- 只有在确实想把同一个 key 多次交给批处理函数时才考虑 `setCachingEnabled(false)`。大多数读取保持开启，避免重复 I/O。是否缓存异常结果（`setCachingExceptionsEnabled`）也要定成策略。

### 2.6 `@defer`、订阅、异步与 dispatch

- GraphQL Java 25.0 让 `@defer` 块内的 DataLoader 能工作（#3980）；26.0 修复了多个 `@defer` 片段下的 dispatch 问题（#4270），并让增量 `@defer` 更早开始执行（#4174）。25.0 还加入了订阅中的 DataLoader dispatch（#3988）。
- 用 `@defer` 时，初始响应和延迟片段共享同一请求的 DataLoader 缓存。延迟片段再读已缓存的 key 不会产生额外查询。
- Spring for GraphQL 2.1.1 修复了 SSE 订阅在 complete 事件失败时静默取消的问题（#1576），以及 WebFlux `GraphQlWebSocketHandler` 收到非请求的 PONG 控制帧就关闭会话的问题（#1575）。实时订阅设计配合 [SSE 与 WebSocket 实战设计](/zh/posts/sse-vs-websocket-realtime-design/) 一起看。
- 2.0.4 还修了 DataLoader 返回 null 时 observation 不关闭的问题（#1448）。DataLoader 指标不对时先看版本（6.1 节）。

```mermaid
sequenceDiagram
  participant C as 客户端
  participant E as GraphQL Java 引擎
  participant R as BookController
  participant DL as Author DataLoader
  participant DB as PostgreSQL
  C->>E: query books first 20 with author
  E->>R: books(20)
  R->>DB: SELECT id, title, author_id FROM book ORDER BY id DESC LIMIT 20
  DB-->>R: 20 本 Book
  E->>R: author(List Book) BatchMapping
  R->>DL: load 20 个 authorId
  DL->>DB: SELECT * FROM author WHERE id IN 20 ids
  DB-->>DL: 20 条 Author
  DL-->>E: 按 Book 映射 Author
  E-->>C: 含 author 的 20 条 data
  Note over DL: 同一请求内按 key 缓存，请求结束即丢弃
```

## 3. 查询复杂度限制与 DoS 防御

### 3.1 GraphQL 特有的攻击面

- **深度**：像 `friends { friends { friends ... } }` 那样沿循环关系往下钻的查询。
- **宽度与别名**：深度不深，却用 `friends1: friends...` 到 `friends100: ...` 一百个别名把下游调用放大一百倍。
- **批量（batching）**：一个 HTTP 请求里用文档数组 `[...]` 发多个操作。它绕过按请求数的限流，成为对密码、OTP、令牌等敏感字段的暴力尝试通道。
- **超大分页**：`first: 99999999` 这样的参数。只靠 schema 类型校验挡不住大小。
- **introspection 与 GraphiQL**：摸清整个 schema、已弃用字段、内部字段的踏板。拼错字段时的提示（“Did you mean …”）也是线索。
- **昂贵字段**：聚合、搜索、外部调用的 resolver。同样的深度和数量，成本完全不同。

### 3.2 graphql-java 26.0 内置——`QueryComplexityLimits`

- 26.0（2026-04-23）的破坏性变更：`QueryComplexityLimits` **在标准校验中默认强制生效**。默认 `maxDepth=100`、`maxFieldsCount=100,000`。超出会产生 `ValidationErrorType.MaxQueryDepthExceeded` / `MaxQueryFieldsExceeded` 校验错误（内部由校验器把 `QueryComplexityLimitsExceeded` 转成 ValidationError）。
- 它是基于 `ExecutableNormalizedOperation`（ENO）的复杂度计算的轻量替代，只看深度和字段数，不估算 resolver 权重或列表结果大小。
- 字段数**在每个片段展开位置各计一次**。同名字段别名不同就分别计数。无论 `@skip`/`@include` 都计入所有选择。所以别名攻击第一道防线就是字段数限制。
- 按请求设置时放入 `GraphQLContext` 的 `QueryComplexityLimits.KEY`。

```java
QueryComplexityLimits limits = QueryComplexityLimits.newLimits()
        .maxDepth(10)
        .maxFieldsCount(2_000)
        .build();

ExecutionInput input = ExecutionInput.newExecutionInput()
        .query(query)
        .graphQLContext(ctx -> ctx.put(QueryComplexityLimits.KEY, limits))
        .build();
```

- 只对单个请求关闭时放 `QueryComplexityLimits.NONE`。改变 JVM 全局默认的 `QueryComplexityLimits.setDefaultLimits(...)` 只在测试里用；生产不要全局关闭。
- 在 Spring for GraphQL 里通过 `WebGraphQlInterceptor` 按请求设置。

```java
@Bean
WebGraphQlInterceptor complexityLimits() {
    QueryComplexityLimits limits = QueryComplexityLimits.newLimits()
            .maxDepth(10)
            .maxFieldsCount(2_000)
            .build();
    return (request, chain) -> {
        request.configureExecutionInput((input, builder) -> builder
                .graphQLContext(ctx -> ctx.put(QueryComplexityLimits.KEY, limits))
                .build());
        return chain.next(request);
    };
}
```

- 默认的 100/100,000 是安全网而不是目标。schema 浅于 10~15 跳时把 `maxDepth` 降到 10 左右，按一屏合理能请求的字段数（几百到几千）定 `maxFieldsCount`。太低会拒绝正常页面，太高和默认没区别。schema 变化时用测试固定。
- `MaxQueryDepthInstrumentation`、`MaxQueryComplexityInstrumentation`（`graphql.analysis`）仍然存在。前者看深度，后者按类型、字段权重算复杂度。26.0 内置校验之后，通常用 `QueryComplexityLimits` 管深度和字段数，只有需要加权成本时才加 `MaxQueryComplexityInstrumentation` 或自定义计算器。

### 3.3 限制之外的防御——introspection、页大小、超时

- **introspection**：`spring.graphql.schema.introspection.enabled=false` 内部调用 `Introspection.enabledJvmWide(false)`。这是 GraphQL Java 的 JVM 全局设置，不能按请求或角色重新打开。内部 API 关掉；公开 API 把运维工具路径放到认证之后。GraphiQL 的 `spring.graphql.graphiql.enabled` 默认 false，schema 打印器的 `spring.graphql.schema.printer.enabled` 默认 false，生产不要打开。
- **页大小**：每个列表字段，不管是 connection 还是 `first`/`limit`，都要强制上限。在 resolver 里 clamp（`Math.min(first, 50)`），也用参数校验（Bean Validation）拦截。这就是 OWASP 说的 amount limiting。
- **超时与资源**：应用级超时、HTTP 超时、响应大小上限一起设。OWASP 提醒超时可能要在查询已经消耗资源后才触发，所以深度和数量限制优先。
- **批量攻击**：如果允许一个 HTTP 请求多个操作，限制每请求的操作数，并在批处理请求里禁止敏感字段（登录、OTP、令牌签发）或加对象级限流。

### 3.4 基于成本的限制与限流结合

- OWASP 和 graphql.org 提到 query cost analysis：给字段、类型加成本权重，估算请求成本，超过上限就拒绝，通过的请求从客户端预算里扣成本。把它和 [API 限流实战设计](/zh/posts/api-rate-limiting-design/)里的 Token Bucket、GCRA 结合，就从“每分钟 N 个请求”变成“每分钟成本 C”。在 GraphQL 里成本比请求数是更合适的单位。
- 以 Apollo Router 为网关时，`limits` 配置（`max_depth`、`max_height`、`max_aliases`、`max_root_fields`）起同样作用。但 v2.19.2（2026-12-03）七个安全修复之一就是 `max_root_fields` 没统计通过片段选中的根字段，导致可以选择无限根字段（GHSA-f2gm-xj4w-cvcv）。限制只在打了补丁的版本上才真正生效。

### 3.5 OWASP GraphQL Cheat Sheet 清单

| 项目 | 内容 | 本文位置 |
|---|---|---|
| 深度限制 | 防御递归、循环查询；嵌套列表建议更低的单独上限 | 3.2 `QueryComplexityLimits.maxDepth` |
| 数量限制 | 拦截 `first: 99999999`，分页 | 3.3 页大小上限 |
| 宽度、别名、批量限制 | 一百个别名、批量攻击、暴力尝试绕过 | 3.2 字段数，3.3 批量 |
| 成本分析 | 字段权重、最大成本、预算扣减 | 3.4 |
| 限流 | 按 IP 与用户，加上业务逻辑层 | 3.4 |
| 超时 | 应用层与基础设施层 | 3.3 |
| 输入校验 | 自定义标量、enum、allowlist | 3.3 |
| 授权 | 字段与 resolver 访问控制、`node`/`nodes` IDOR | 5.6 |
| 安全默认值 | 限制 introspection 与 GraphiQL，不过度暴露错误 | 3.3、6.2 |

## 4. Persisted Queries——APQ 与注册型 PQL（Trusted Documents）

### 4.1 区分两个问题

- **带宽与延迟**：每次请求都发送长查询文档并解析、校验。只发哈希就能减小开销。
- **safelisting**：生产只执行“我们批准的文档”，从源头挡住恶意深度和别名查询。
- APQ（Automatic Persisted Queries）解决前者，PQL（Persisted Query List）与 Trusted Documents 解决后者。APQ 允许客户端在运行时注册任意文档，所以**不能用来做 safelisting**。

### 4.2 APQ 协议与实战陷阱

- Apollo APQ v1：客户端附加 `extensions.persistedQuery = {"version": 1, "sha256Hash": "<64 hex>"}`。首次发送某查询时同时带完整文档和哈希，路由器校验哈希后存入缓存。之后只发哈希，路由器从缓存取文档。
- 缓存未命中：首次只发哈希的请求正常返回 `PERSISTED_QUERY_NOT_FOUND` 错误，客户端再带完整文档和哈希重发。哈希不一致返回 `PERSISTED_QUERY_HASH_MISMATCH`，APQ 未启用返回 `PERSISTED_QUERY_NOT_SUPPORTED`。
- Apollo Router 默认开启客户端 APQ 缓存。内存 LRU 默认上限 512 条（`apq.router.cache.in_memory.limit`），多实例可共享分布式 Redis 缓存。发往子图的 APQ 默认关闭。
- **哈希长度校验陷阱**：v2.16.1（2026-07-21）之前，APQ 对客户端传来的 `sha256Hash` 不做长度检查就 `hex::decode`，一个兆字节长的 hex 字符串就能消耗 CPU 和内存。现在长度不是正好 64 个字符就直接在解码前拒绝，走普通的 `PERSISTED_QUERY_NOT_FOUND`。同样的修复也回溯到了 v2.10.5。用旧 Router 要马上升级。
- APQ 是**文档缓存**，不是响应缓存。响应缓存是另一回事（HTTP 缓存、Router `response_cache`）。

### 4.3 注册型 PQL——构建期注册、safelisting、查询计划预热

- PQL（Persisted Query List）：在客户端构建时生成操作清单（文档 + ID）并注册到服务端（GraphOS），客户端用 ID（通常是哈希）发送操作。graphql.org 称其为 trusted documents，并说明作为 GraphQL over HTTP 规范的一部分正在标准化。
- 因为是构建期注册，PQL 就变成**允许清单（safelist）**。未批准的操作返回 `PERSISTED_QUERY_NOT_IN_LIST`；要求 ID 却发自由文档返回 `PERSISTED_QUERY_ID_REQUIRED`。
- 路由器可以预热查询计划缓存（`experimental_prewarm_query_plan_cache.on_reload`），减少部署后首位用户的延迟。
- 公开 API（第三方客户端）不能用 safelisting。graphql.org 也明确指出 trusted documents 面向第一方客户端。公开 API 靠第 3 章的限制和授权。

### 4.4 四个安全级别与逐步上线

| 级别 | 配置 | 行为 | 进入下一步的条件 |
|---|---|---|---|
| Allow operation IDs | `persisted_queries.enabled: true` | 提供 ID 就用，自由文档也照常允许。可与 APQ 并用 | 客户端开始发布 PQL |
| Audit mode | `+ log_unknown: true` | 未注册操作记 WARN 日志 | 日志里不再出现未注册操作 |
| Safelisting | `safelist.enabled: true`、`apq.enabled: false` | 只允许已注册操作，可用 ID 或文档字符串 | 所有客户端都准备好发送 ID |
| Safelisting with IDs only | `+ safelist.require_id: true` | 拒绝文档字符串，只允许 ID | — |

```yaml
persisted_queries:
  enabled: true
  log_unknown: true
  safelist:
    enabled: true
    require_id: false
apq:
  enabled: false # safelisting 与 APQ 不能并用
```

- 打开 safelisting 时**必须关掉 APQ**，因为 APQ 是客户端在运行时注册文档的通道。忘了这个组合，safelist 就形同虚设。
- 各级别都要求 Router v1.32.0 以上（更早的名字是 `preview_persisted_queries`）。`log_unknown` 在 safelisting 期间也开着能看到被拒绝的操作。个别请求可以用 Rhai 脚本、协处理器对 safelist 强制做例外（例如内部调试请求）。
- 无论到哪一级，先把客户端和操作一起发布的流水线做好。客户端用了新操作却漏了 PQL 注册，safelisting 阶段该请求就会被拒绝。

### 4.5 与 HTTP GET、QUERY 及 CDN 缓存的结合

- APQ 通常在 POST 正文里带哈希。用 HTTP GET 时查询字符串里只有 `extensions`（哈希），URL 短且恒定，对 CDN 和中间缓存有利。Spring for GraphQL 2.1 也支持 HTTP GET，但默认关闭，要用 `spring.graphql.http.methods` 开启（5.3 节）。先确认变量里若有敏感信息会进访问日志、浏览器历史和 Referer。
- CDN 缓存失效遵循 [HTTP 缓存与 CDN 实战设计](/zh/posts/http-caching-cdn-design/)里的 `Cache-Control`、`ETag`、`Vary` 规则。Apollo Router v2.18.0（2026-09-30）加了 `response_cache.cdn_invalidation`，输出 `Cache-Tag` 响应头供 CDN 按标签清理（默认关闭，`max_bytes` 默认 16,384）。同一版本还用 `is_deferred` 遥测选择器区分 `@defer` 延迟拉取，并加入 `RedactedError` 选项，把 JWT 认证错误统一成笼统消息，不暴露允许的算法、issuer、audience。
- Router v2.19.0（2026-10-22）要求连接器响应缓存遵循 `Cache-Control` 语义并显式声明 `cache_key_headers`。文档指出漏掉 API 依赖的某个 Header，可能把不同用户的响应混在一起。

### 4.6 Spring for GraphQL 一侧的实现

- Spring for GraphQL 没有内置 APQ 协议处理器。解析、校验的开销用 GraphQL Java 的 `PreparsedDocumentProvider` 降低；Spring 文档以 `ApolloPersistedQuerySupport` 为例（在 `GraphQlSource.Builder#configureGraphQl` 里调 `graphQLBuilder.preparsedDocumentProvider(...)`）。
- 能放网关时，把 APQ、PQL、safelisting、成本限制交给 Apollo Router，Spring 服务专注字段授权和数据加载，分工最干净。没有网关时，在 `WebGraphQlInterceptor` 里读 `extensions` 的 `persistedQuery`，校验哈希到文档的映射，不在允许清单就返回错误。无论哪种，都用测试守住**不执行未注册文档**的路径。

```mermaid
sequenceDiagram
  participant C as 客户端
  participant R as Apollo Router
  participant S as 子图
  C->>R: 只带 APQ 哈希的请求 version 1 sha256Hash
  R-->>C: PERSISTED_QUERY_NOT_FOUND
  C->>R: 重发完整查询与 sha256Hash
  R->>R: 校验哈希一致后写入缓存
  R->>S: 执行已校验的查询计划
  S-->>R: 结果
  R-->>C: data 与 errors
  C->>R: 后续请求只发哈希
  R->>S: 从缓存取文档后执行
  S-->>R: 结果
  R-->>C: 响应
  Note over R: safelist 模式下，注册 ID 之外的请求以 PERSISTED_QUERY_NOT_IN_LIST 拒绝
```

### 4.7 Router v2.19.2 的七个安全修复（2026-12-03）

| GHSA | 问题 | 影响与应对 |
|---|---|---|
| GHSA-f2gm-xj4w-cvcv | `limits.max_root_fields` 未统计通过内联或命名片段选择的根字段 | 可用片段选择无限根字段。2.19.2 |
| GHSA-fwm7-w7w6-x4wm | `@interfaceObject` 字段的 `@requires`、`@fromContext` 缺少传递性访问控制检查 | 需要重组 supergraph；只升级 Router 不够 |
| GHSA-273f-mp67-f4rw | `@requiresScopes`、`@policy` 的值不是字符串列表的列表时被忽略 | 未满足的要求被当作已满足的绕过。2.19.2 并重组 |
| GHSA-jgwr-x8v6-6q65 | 通过命名片段选择联合成员时跳过授权过滤 | 可选中未授权字段。2.19.2 |
| GHSA-h49w-hrj5-v553 | `@defer` 里的 `@skip`、`@include` 导致查询计划器 panic | 特定操作 panic。2.19.2 |
| GHSA-2f9q-v356-mm6g | 查询去重在 Rhai、协处理器钩子执行前判定 | 钩子改过的请求被当作同一请求。2.19.2 |
| GHSA-j3fq-jx5v-cfv3 | 连接器字符串方法按字节而非字符计算 | 非 ASCII 字符串结果变化的兼容性变更。2.19.2 |

- 这份历史说明网关安全绑定在 Router 版本上。safelist、成本限制、授权过滤大多是 Router 侧功能，所以要把 [Authorization 实战设计](/zh/posts/authorization-rbac-abac-rebac-design/)里的多层防御和 Router 版本管理放在一起。

## 5. Spring for GraphQL 2.1 实战配置

### 5.1 基线与版本矩阵

- 2026 年 12 月中旬：Spring Boot **4.2.1**（2026-12-18）管理 Spring for GraphQL **2.1.1**、GraphQL Java **26.2**、java-dataloader **6.0.0**、Spring Framework **7.1.1**、Spring Security **7.2.1**（已核对 Maven POM）。Boot 4.2.0（2026-11-19）对应 Spring for GraphQL 2.1.0 / GraphQL Java 26.1。
- Boot 4.0.x~4.1.x 线（4.1.4、4.0.11，2026-12-18）管理 Spring for GraphQL **2.0.8**（2026-12-17）与 GraphQL Java **25.2**。2.0.8 也回溯了 2.1.1 的两个缺陷修复（#1587/#1588、#1576/#1575）。
- 代际：Spring for GraphQL 2.1.x = Boot 4.2.x / GraphQL Java 26.0+；2.0.x = Boot 4.0~4.1 / GraphQL Java 25.0+；1.4.x = Boot 3.5 / GraphQL Java 24.0+。
- 2.1.1 的实际价值：SSE 订阅 complete 事件失败时静默取消（#1576）、WebFlux WebSocket 的非请求 PONG 处理（#1575）、GraphQL Java 26.2 升级 Guava 33.8.0（针对 CVE-2026-102554 的扫描器响应；GraphQL Java 自身请求处理不受影响）。

### 5.2 三个安全补丁——2.0.4（2026-06-10）堵住了什么

| CVE | 缺陷 | 易受影响的条件 | 修复 |
|---|---|---|---|
| CVE-2026-41699（HIGH） | 处理分页（Connection）查询时的不安全反序列化，条件具备可导致远程代码执行 | 暴露 Connection 字段且类路径有可用于反序列化利用的类 | 2.0.4 / 1.4.6 |
| CVE-2026-41700（HIGH） | 跨站 WebSocket 劫持（CSWSH） | 启用 WebSocket 传输 + 基于 Cookie 的会话认证 + 未配置 WebSocket 级 Origin 校验 | 2.0.4 / 1.4.6 |
| CVE-2026-41856（HIGH） | `@Controller` 数据获取器在类型层级中的注解检测遗漏 | Spring Security + `@EnableMethodSecurity` + `@Controller` 类型层级；授权注解可能在运行时被忽略 | 2.0.4 / 1.4.6 |

- 影响范围是 2.0.0~2.0.3、1.4.0~1.4.5、1.2.0~1.3.8。用 2.0.4 以上（现在是 2.1.1、2.0.8）即可解决。同时使用分页字段和字段授权的服务要优先升级。CVE-2026-41856 正是 [Authorization 实战设计](/zh/posts/authorization-rbac-abac-rebac-design/)里讲的 `@PreAuthorize` 保护在 GraphQL 控制器层可能失效的案例。

### 5.3 传输层 2.1——HTTP GET、QUERY、按传输限制操作类型、OPTIONS

- 2.1.0-M1（2026-09-24）的新特性：HTTP GET（#1450）、HTTP QUERY（RFC 10008，#1505）、按传输限制允许的操作类型（#1506/#1507）、每个 WebSocket 会话的最大订阅数（#1502）、配置时拒绝不支持的 HTTP 方法（#1526）。2.1.0（2026-11-19）加入 GraphiQL 6.0.1 和 HTTP OPTIONS 支持（#1552）。
- Boot 配置：

```yaml
spring:
  graphql:
    http:
      path: /graphql
      methods: [POST, QUERY]   # 默认是 POST；要允许 GET 就加上 GET
      sse:
        methods: [POST]
        timeout: 60s
    websocket:
      path: /graphql-ws        # 不配置则不启用 WebSocket 端点
      connection-init-timeout: 10s
      keep-alive: 30s
```

- HTTP GET 规则：查询字符串里的 `query`、`operationName` 是普通参数，`variables`、`extensions` 各自是 JSON 字符串；空的 `variables`、`extensions` 视同不存在。**用 GET 发 mutation 会返回 405 和 `Allow` 头**；用 QUERY 发 mutation 返回 422（Unprocessable Content），没有 `Allow` 头。
- 注意：没有 `Content-Type` 头的 GET 可能是 CORS simple request，Spring Security 的 `CsrfFilter` 也把 GET 当作安全方法，不要求 CSRF 令牌。相反，QUERY 不是安全方法，需要 CORS 预检和 CSRF 令牌。原本对 POST 关闭 CSRF 的应用迁到 QUERY 后就需要令牌了。
- 按传输限制操作类型，是把允许的类型附加在 `ExecutionGraphQlRequest` 上，执行前的自定义 `Instrumentation` 检查；不允许的类型以 `OperationNotSupported` 错误类型拒绝并反映到 HTTP 状态。“HTTP POST 只到 query、mutation，subscription 只在 SSE、WebSocket”是基本规则。
- `spring.graphql.http.methods`（默认 POST）和 `spring.graphql.http.sse.methods`（默认 POST）在 Boot 4.2.0 加入。

### 5.4 WebSocket——graphql-ws 与会话订阅上限

- Boot 只有配置了 `spring.graphql.websocket.path` 才暴露 WebSocket 端点（Servlet 应用加 `spring-boot-starter-websocket`，WebFlux 无需额外依赖）。协议是 graphql-ws，除了订阅也可以传普通查询。
- 2.1 的 `maxSubscriptionsPerSession`（默认 -1，无限制）限制每个会话的并发订阅数，达到上限就关闭会话。Boot 4.2 的 `spring.graphql.websocket.*` 只暴露 `path`、`connection-init-timeout`（默认 60s）、`keep-alive`，所以要自己注册 `GraphQlWebSocketHandler`  bean 来设这个选项（自动配置带 `@ConditionalOnMissingBean`）。

```java
@Bean
GraphQlWebSocketHandler graphQlWebSocketHandler(WebGraphQlHandler handler,
                                                HttpMessageConverter<Object> jsonConverter) {
    return GraphQlWebSocketHandler.builder(handler, jsonConverter, Duration.ofSeconds(10))
            .maxSubscriptionsPerSession(20)
            .keepAliveDuration(Duration.ofSeconds(30))
            .build();
}
```

- MVC 的 WebSocket 消息缓冲大小由 Jakarta WebSocket 的 `ServerContainer.setDefaultMaxTextMessageBufferSize` 设定；WebFlux 跟随底层服务器配置。
- 2.1.1 的 WebFlux PONG 修复（#1575）修的是收到保活控制帧就关闭会话的缺陷。实时订阅设计配合 [SSE 与 WebSocket 实战设计](/zh/posts/sse-vs-websocket-realtime-design/) 一起看。

### 5.5 异常处理——脱敏、`@GraphQlExceptionHandler`、状态码边界

- 未解决的异常默认归类为 `ErrorType.INTERNAL_ERROR`，响应消息是只包含类别名和 `executionId` 的不透明句子（有意防止泄露实现细节）。未解决异常带 `executionId` 以 ERROR 级别记录，已解决异常以 DEBUG 级别记录。这个 `executionId` 是客户端响应和服务器日志之间的连接点。
- `@GraphQlExceptionHandler` 写在控制器里只作用于该控制器的异常，写在 `@ControllerAdvice` 里作用于所有控制器。它以 `GraphQlErrorBuilder` 为参数，返回 `GraphQLError`、`Collection<GraphQLError>`、`void`、`Mono` 等，并用 `ErrorType`（BAD_REQUEST、UNAUTHORIZED、FORBIDDEN、NOT_FOUND、INTERNAL_ERROR）和消息来定义。
- 非控制器 `DataFetcher` 的异常由 `DataFetcherExceptionResolver`（或 `DataFetcherExceptionResolverAdapter`）bean 解决。多个解析器按顺序调用，第一个解决的生效。
- **请求级错误 `DataFetcherExceptionResolver` 抓不到。** 解析、校验错误发生在执行前，要在 `WebGraphQlInterceptor` 里看 `ExecutionResult` 做转换。深度、字段数超限（3.2 节）也走这条路径。
- GraphQL 的错误在 `errors[]` 里，而不是 HTTP 状态码。和 REST 的 RFC 9457 Problem Details 不同（[Spring Boot 异常处理与 RFC 9457 Problem Details 实战](/zh/posts/spring-boot-error-handling-problem-details/)），客户端和监控要看 `errors[].extensions.classification` 和 `graphql.outcome`。
- GraphQL Java 26.0 加入了在 `DataFetcherExceptionHandler` 把异常映射成错误**之后**观测 `DataFetcherResult` 的 instrumentation 钩子（`onExceptionHandled`，#4206/#4207）。把异常日志和指标挂在这里，看到的是脱敏后的结果。

### 5.6 字段级授权与上下文传播

- HTTP URL 安全只能整体拦截 `/graphql` 端点，无法区分同一 URL 上的不同操作和字段。字段级授权要**在获取数据的服务方法上加 `@PreAuthorize`、`@Secured`**。Spring for GraphQL 的上下文传播会把安全上下文送到数据获取层。
- resolver 不要直接读数据库，而是经由服务层，让授权、事务、缓存集中在一处。`@BatchMapping` 内部也是 DataFetcher，同样适用这一原则。
- 2.0.4 之前，类型层级里的 `@Controller` 上的授权注解可能被忽略（5.2 节）。使用注解授权就升级版本，并保留一个控制器继承结构上加 `@PreAuthorize` 的测试。
- 授权模型选择（RBAC、ABAC、ReBAC）与 PDP 调用沿用 [Authorization 实战设计](/zh/posts/authorization-rbac-abac-rebac-design/)的内容。GraphQL 所有字段都经过一个端点，所以 OWASP“边和节点都要检查”的建议更加重要。

## 6. 可观测性、错误处理与运维检查清单

### 6.1 Micrometer 观测——记录哪些名称

- 注册 `GraphQlObservationInstrumentation`（`org.springframework.graphql.observation`）且存在 `ObservationRegistry` 时，会出现三种 observation：`graphql.request`（所有传输通用）、`graphql.datafetcher`（只针对非平凡的数据获取，Java 对象属性读取除外）、`graphql.dataloader`（`@BatchMapping` 与手动注册的 DataLoader）。
- 通用键：`graphql.operation.type`（query、mutation、subscription，解析失败时为 operation）、`graphql.outcome`（SUCCESS / REQUEST_ERROR / INTERNAL_ERROR）、`graphql.execution.id`（高基数）、`graphql.operation.name`（客户端提供，高基数）。
- datafetcher：`graphql.error.type`、`graphql.field.name`、`graphql.outcome`、`graphql.field.path`（例如 `/bookById`，高基数）。dataloader：`graphql.error.type`、`graphql.loader.name`、`graphql.outcome`、`graphql.loader.size`（高基数）。
- **operation name 和 field path 由客户端决定。** 拿来做指标标签会导致基数爆炸。把它们放在 span 属性和日志字段里，指标只用 operation type、outcome 这类低基数键或白名单。
- 追踪方面，传输层（HTTP）的埋点把父 observation 放进 GraphQL 上下文的 `micrometer.observation` 键，GraphQL 内部的 observation 挂在它下面。Spring Boot 4 的 OTel 配置、传播、采样遵循 [OpenTelemetry 分布式追踪实战](/zh/posts/opentelemetry-distributed-tracing-design/)，2.1.1 使用 Micrometer 1.18.1 / Tracing 1.8.1。
- 2.0.4 修复了 DataLoader 返回 null 时 observation 不关闭的缺陷（#1448）。DataLoader 指标不对时先查版本。

### 6.2 部分失败与 Federation 边界

- GraphQL 响应可以同时带 `data` 和 `errors`。non-null 字段出错时，null 会向上冒泡到最近的 nullable 父字段。客户端要按 `data` 可能部分缺失来设计页面。
- 在 Federation（多个子图）中，一个子图的失败会和其他子图成功的 `data` 一起出现在 `errors[]` 里。Spring for GraphQL 2.0.7（2026-11-19）改进了 Federation 请求的默认异常处理（#1514）。
- 网关的错误暴露是另一套策略。Apollo Router 按子图错误包含设置默认隐藏细节。像 v2.18.0 的 `RedactedError`（把 JWT 认证错误统一成 “Authentication failed”）那样，不把失败原因、算法、issuer、audience 暴露出去，同时在内部记录 `authentication.jwt.failure_code`，是更好的做法。
- 服务间追踪按 [OpenTelemetry 分布式追踪实战](/zh/posts/opentelemetry-distributed-tracing-design/)传播 traceparent，把 GraphQL 请求 → DataLoader 批处理 → DB、子图调用串进一条 trace。DataLoader 批处理函数支持上下文传播，但要确认自己创建的 Executor 没有丢上下文。
- 用 `@GraphQlExceptionHandler` 把领域异常映射到 `NOT_FOUND`、`BAD_REQUEST`，不把内部异常、堆栈、SQL 消息放进响应。服务器日志里一起记录 `executionId`、operation name、trace ID，方便关联。

### 6.3 指标与告警

- 按操作的延迟（p50、p95、p99）和错误率（`graphql.outcome`）——操作名用白名单或前 N 个。
- 拒绝数：`MaxQueryDepthExceeded`、`MaxQueryFieldsExceeded` 比例，Router 的 `MAX_ROOT_FIELDS_LIMIT` 等限制拒绝，APQ 未命中（`PERSISTED_QUERY_NOT_FOUND`）率，safelist 拒绝（`PERSISTED_QUERY_NOT_IN_LIST`、`PERSISTED_QUERY_ID_REQUIRED`）数。
- DataLoader：批大小分布（`graphql.loader.size`）、批调用数与数据源查询数之比、各加载器错误率。
- 资源：数据库连接池等待、批处理函数耗时、响应大小。

### 6.4 上线前检查流程

```mermaid
flowchart TD
  A["开始上线前检查"] --> B["深度、字段数限制是否按 schema 调低了?"]
  B -->|"否"| B1["在 WebGraphQlInterceptor 里为每个请求设置 QueryComplexityLimits"]
  B -->|"是"| C["每个列表字段都有页大小上限吗?"]
  C -->|"否"| C1["在 resolver 与参数校验中强制 first、limit 上限"]
  C -->|"是"| D["每条 N+1 路径都有请求作用域的 DataLoader 吗?"]
  D -->|"否"| D1["用 BatchLoaderRegistry 注册并检查缓存键与租户"]
  D -->|"是"| E["启用了 Persisted Queries 或 safelisting 吗?"]
  E -->|"否"| E1["从审计模式 log_unknown 开始"]
  E -->|"是"| F["是 Spring for GraphQL 2.1.1 和 GraphQL Java 26.2 以上吗?"]
  F -->|"否"| F1["升级到包含三个 2.0.4 安全补丁的版本"]
  F -->|"是"| G["生产部署并接入指标与告警"]
  F1 --> G
```

### 6.5 检查清单

- [ ] schema 的每个列表字段都有页大小上限，并在 resolver 中强制
- [ ] `QueryComplexityLimits` 已按 schema 调低，并通过 `WebGraphQlInterceptor` 按请求应用（不依赖默认的 100/100,000）
- [ ] 有别名、批量（单请求多操作）限制与敏感字段保护
- [ ] 每条 N+1 路径都有 `@BatchMapping` 或 `BatchLoaderRegistry`，DataLoader 是请求作用域
- [ ] DataLoader 缓存键包含权限、租户，或只在请求范围内缓存
- [ ] 生产环境关闭了 introspection、GraphiQL、schema 打印器，或放在认证之后
- [ ] Spring for GraphQL 为 2.1.1（或 2.0.8）以上、GraphQL Java 为 26.2（或 25.2）以上，包含 2.0.4 的三个安全补丁
- [ ] 若启用 HTTP GET、QUERY，确认了 mutation 拦截（405、422）、CSRF、敏感变量日志暴露
- [ ] 异常用 `ErrorType` 和 `executionId` 脱敏，请求级错误在拦截器中处理
- [ ] 字段、resolver 级授权（`@PreAuthorize` 等）在服务层
- [ ] 使用网关（Apollo Router 等）时，管理 safelisting 阶段、Router 补丁版本与 supergraph 重组
- [ ] 用 `graphql.request`、`graphql.outcome`、DataLoader 指标设置告警，不把 operation name 用作指标标签

GraphQL 的灵活不是免费的。把选字段的自由交给客户端的同时，服务器必须**限制请求的形状（第 3 章）、批量读取数据（第 2 章）、收窄可执行的文档（第 4 章）、让错误和延迟可见（第 6 章）**。Spring for GraphQL 2.1 和 GraphQL Java 26 已经把深度与字段数限制、传输约束和安全补丁带进了框架。剩下的，是 schema 设计和运维策略的事。
