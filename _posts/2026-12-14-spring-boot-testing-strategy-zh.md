---
layout: post
title: "Spring Boot测试实战策略：Testcontainers、上下文缓存、@MockitoBean与异步验证"
summary: "测试慢、偶尔失败，原因往往不是代码，而是上下文与容器的生命周期。Spring Boot 4.0的测试变更、32个LRU缓存、@MockitoBean陷阱、Testcontainers生命周期与@Transactional回滚的边界。"
image: /img/og/spring-boot-testing-strategy-zh.png
image_alt: "Spring Boot测试实战策略：Testcontainers、上下文缓存、@MockitoBean与异步验证"
category: 开发
lang: zh
ref: spring-boot-testing-strategy
permalink: /zh/posts/spring-boot-testing-strategy/
---

<dl class="facts">
  <div><dt>缓存上限</dt><dd>32</dd></div>
  <div><dt>容器</dt><dd class="long">Spring Bean</dd></div>
  <div><dt>模拟</dt><dd class="long">@MockitoBean</dd></div>
  <div><dt>异步等待</dt><dd class="long">Awaitility</dd></div>
</dl>

## “测试要跑四分钟，可我什么都没改”

你只改了一行。CI 日志里 `Started OrderApiIT in 18.4 seconds` 出现了六次，也就是启动了六个应用上下文。另一天同一个提交能过，第二天却失败，报 `Connection refused`，原因是两个测试类之前停掉的 PostgreSQL 容器。

测试代码本身没问题，**错的是生命周期**。Spring 的上下文缓存和 JVM 同寿，而 Testcontainers 的 JUnit 扩展在测试类结束时就把容器停掉。两个生命周期一错位，测试就会悄悄变慢，偶尔崩掉。

以下六个地方，是 Spring Boot 4.0 上最常踩的坑。

1. **单元测试里 `@Mock` 没被填充。** 4.0 移除了 `MockitoTestExecutionListener`。
2. **明明配置相同，上下文却反复启动。** 字段名和容器设置都进了缓存键。
3. **`@MockBean` 编译不过。** 4.0 已移除，替代品还藏着一个坑。
4. **只有第一个测试类能过。** 静态 `@Container` 撞上了上下文缓存。
5. **`@Transactional` 测试留下了数据。** 回滚只作用于同一个线程的事务。
6. **`Thread.sleep(3000)` 只在 CI 上失败。** 异步断言应等条件，不该等时间。

## 1. 测试金字塔与 Spring Boot 4.0 的变更

### 1.1 单元测试跑在框架之外

最快的测试根本不启动 Spring。只要 `@ExtendWith(MockitoExtension.class)`，就不需要上下文、容器和端口。

```java
@ExtendWith(MockitoExtension.class)
class PricingServiceTest {

    @Mock
    DiscountPolicy discountPolicy;

    @Captor
    ArgumentCaptor<Money> amountCaptor;

    @Test
    void appliesMemberDiscount() {
        given(discountPolicy.discountFor(any())).willReturn(Money.of(1_000));
        var service = new PricingService(discountPolicy);

        var price = service.price(Money.of(10_000), MemberGrade.GOLD);

        assertThat(price).isEqualTo(Money.of(9_000));
        verify(discountPolicy).discountFor(amountCaptor.capture());
    }
}
```

**4.0 的变化就在这里。** 3.4 标记为废弃的 `MockitoTestExecutionListener` 已在 4.0 移除。这个监听器会在 `@SpringBootTest` 里悄悄填充 `@Mock`、`@Captor` 字段，所以 3.x 能过的测试在 4.0 会以 `@Captor` 为 `null` 的形式坏掉。迁移指南的原话是：

> The `MockitoTestExecutionListener` deprecated in Spring Boot 3.4 has been removed in this release. This might catch a few users out since the listener was only indirectly used and so deprecation warnings were easy to miss.
> If you find your `@Mock` or `@Captor` annotated fields aren't working as expected, you should use `MockitoExtension` from Mockito itself.

也就是说，在 `@SpringBootTest` 上挂 `@Mock` 的写法，现在必须显式加 `@ExtendWith(MockitoExtension.class)`。反过来，`@MockitoBean` 由 Spring 自己处理，与 `MockitoExtension` 无关。两者容易混，列个表：

| 使用的东西 | 谁来填充 | 4.0 的情况 |
|---|---|---|
| `@Mock`、`@Captor`、`@InjectMocks` | Mockito 的 `MockitoExtension` | 必须加 `@ExtendWith(MockitoExtension.class)` |
| `@MockitoBean`、`@MockitoSpyBean` | Spring TestContext（Bean 覆盖） | 照旧工作 |

### 1.2 切片测试与集成测试的边界

`@WebMvcTest` 和 `@DataJpaTest` 只启动应用的一小片。控制器的序列化、校验、异常映射放在 `@WebMvcTest`，查询与映射放在 `@DataJpaTest`，通常就够了。

```java
@WebMvcTest(OrderController.class)
class OrderControllerTest {

    @Autowired MockMvc mockMvc;

    @MockitoBean OrderService orderService;

    @Test
    void rejectsBlankRecipient() throws Exception {
        mockMvc.perform(post("/api/orders")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"itemId":"A-100","recipient":"  "}
                                """))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_RECIPIENT"));
    }
}
```

`@DataJpaTest` 默认是 `@Transactional`，每个测试结束回滚；默认还会换成嵌入式数据库（javadoc：“They also use an embedded in-memory database (replacing any explicit or usually auto-configured DataSource)”）。两个默认值都很方便，也把第 5 节的坑一起带了过来。

还有一个常见误解已经不成立：“用 `@SpringBootTest` 就有 MockMvc 和 `TestRestTemplate` 吧？”——**4.0 起不是了。**

> Using the `@SpringBootTest` annotation will no longer provide any MockMVC support. If you want to use MockMVC in your tests you should now add an `@AutoConfigureMockMvc` annotation to the test class.

`WebTestClient`、`TestRestTemplate` 也一样被拿掉了。4.0 需要自己加 `@AutoConfigureWebTestClient`、`@AutoConfigureTestRestTemplate`，以及给新的 `RestTestClient` 用的 `@AutoConfigureRestTestClient`。`TestRestTemplate` 还换了包，变成 `org.springframework.boot.resttestclient.TestRestTemplate`，并需要 `spring-boot-resttestclient` 依赖。升级后“没有可注入的 Bean”的报错，一半来自这里。

### 1.3 模块化改掉的测试依赖与包名

Spring Boot 4.0 把原来集中在一个 `spring-boot-autoconfigure` 里的自动配置拆成按技术划分的模块，`spring-boot-test-autoconfigure` 也一起拆了。于是**每个 starter 都有了对应的 `-test` starter**。

```groovy
dependencies {
    implementation 'org.springframework.boot:spring-boot-starter-webmvc'
    implementation 'org.springframework.boot:spring-boot-starter-data-jpa'

    testImplementation 'org.springframework.boot:spring-boot-starter-test'
    testImplementation 'org.springframework.boot:spring-boot-starter-webmvc-test'
    testImplementation 'org.springframework.boot:spring-boot-starter-data-jpa-test'
    testImplementation 'org.springframework.boot:spring-boot-testcontainers'
    testImplementation 'org.testcontainers:testcontainers-postgresql'
}
```

包也一起搬了，3.x 里熟悉的 import 在 4.0 编译不过。

| 注解 | 3.x 的包 | 4.0 的包 |
|---|---|---|
| `@WebMvcTest`、`@AutoConfigureMockMvc` | `org.springframework.boot.test.autoconfigure.web.servlet` | `org.springframework.boot.webmvc.test.autoconfigure` |
| `@DataJpaTest` | `org.springframework.boot.test.autoconfigure.orm.jpa` | `org.springframework.boot.data.jpa.test.autoconfigure` |

测试运行时也变了。4.0 管理 JUnit Jupiter **6.0.1**（JUnit 6 在 2025 年 9 月 GA）。从 JUnit 5 到 6 主要是清理废弃 API，多数测试能直接编译。`@SpringBootTest` 依旧以元注解形式带着 `@ExtendWith(SpringExtension.class)`（官方文档：“If you are using JUnit 6, there is no need to add the equivalent `@ExtendWith(SpringExtension.class)`”）。同时升上来的还有 Mockito 5.20.0、AssertJ 3.27.6、Awaitility 4.3.0。

```mermaid
flowchart TB
  Q["要验证什么"] --> U{"不依赖框架的<br/>计算与分支"}
  U -->|"是"| UNIT["单元测试<br/>MockitoExtension"]
  U -->|"否"| W{"HTTP 边界<br/>序列化与校验"}
  W -->|"是"| MVC["@WebMvcTest<br/>控制器切片"]
  W -->|"否"| D{"数据库特性<br/>JSONB、锁、索引"}
  D -->|"否"| JPA["@DataJpaTest<br/>嵌入式或容器"]
  D -->|"是"| IT["@SpringBootTest<br/>+ Testcontainers"]
```

## 2. TestContext 缓存：缓存键与 32 个 LRU

### 2.1 键相同才会复用

Spring 不会为每个测试类新建上下文。它用 `MergedContextConfiguration` 生成键，去 `static` 缓存里查，命中就直接复用。官方文档列出的键组成是：

- `locations`、`classes`、`contextInitializerClasses`（来自 `@ContextConfiguration`）
- `contextCustomizers` —— **`@DynamicPropertySource` 方法、`@MockitoBean`／`@MockitoSpyBean`／`@TestBean` 这类 Bean 覆盖**，以及 Spring Boot 测试支持的多种功能
- `contextLoader`、`parent`
- `activeProfiles`
- `propertySourceDescriptors`、`propertySourceProperties`（来自 `@TestPropertySource`）
- `resourceBasePath`（来自 `@WebAppConfiguration`）

日常真正起作用的是第三行。**模拟配置也算进缓存键。** “同一个 `@SpringBootTest` 怎么启动了两遍”的答案，通常是 `@MockitoBean` 字段名不同，或者 `@DynamicPropertySource` 每次都注册不同的值。日志里出现 `could not find cached context`，就是键分叉了。

### 2.2 超过 32 个开始 LRU 淘汰

缓存默认最多**32 个**，超过就按最久未使用淘汰并关闭。

> The size of the context cache is bounded with a default maximum size of 32. Whenever the maximum size is reached, a least recently used (LRU) eviction policy is used to evict and close stale contexts.

小服务很少碰到 32 个，但语言、profile、模拟组合一多，单仓很容易到达。此后前面用过的上下文会被重新加载，总时间呈阶梯式上涨。看情况有两个办法：

```properties
# 用 DEBUG 查看命中和未命中，以及当前大小
logging.level.org.springframework.test.context.cache=DEBUG
```

```shell
# 真需要时再调大（默认 32）
./gradlew test -Dspring.test.context.cache.maxSize=64
```

调大数字只是缓解症状。根本是统一键：别让每个测试用自己的 profile，也别让同一个 mock 在每个类里叫不同名字。

```mermaid
flowchart TB
  T["测试类"] --> K["缓存键<br/>MergedContextConfiguration"]
  K --> K1["classes、locations"]
  K --> K2["activeProfiles、@TestPropertySource"]
  K --> K3["contextCustomizers<br/>@DynamicPropertySource<br/>@MockitoBean、@ServiceConnection"]
  K1 --> H{"缓存里已有<br/>相同的键吗"}
  K2 --> H
  K3 --> H
  H -->|"有"| HIT["复用上下文"]
  H -->|"没有"| MISS["重新加载"]
  MISS --> PUT["写入缓存"]
  PUT --> LRU{"超过 32 个"}
  LRU -->|"是"| EV["淘汰 LRU 并关闭"]
  LRU -->|"否"| NEXT["下一个测试"]
  HIT --> NEXT
  EV --> NEXT
```

### 2.3 `@DirtiesContext` 不要和并行执行一起用

`@DirtiesContext` 的意思是“这个上下文被污染了，关掉重建”。单独用是正确工具，并行执行时却是竞态：一个线程把上下文从缓存里移除并关闭，另一个线程还在用它。官方文档不建议这个组合，还写了症状。

> Do not run tests in parallel if the tests: Use Spring Framework's `@DirtiesContext` support. Use Spring Framework's `@MockitoBean` or `@MockitoSpyBean` support.
> If parallel test execution fails with an exception stating that the `ApplicationContext` for the current test is no longer active, this typically means that the `ApplicationContext` was removed from the `ContextCache` in a different thread.

所以并行跑出这个异常，问题在缓存，不在代码。要开并行，先把 `@DirtiesContext` 和 Bean 覆盖从并行池里拿出去，再把会改共享状态（数据库、消息中间件、文件系统）的测试分到独立执行组。

### 2.4 进程分叉会清空缓存

缓存是 `static` 变量，换 JVM 就没了。文档的说法是：“if tests run in separate processes, the static cache is cleared between each test execution, which effectively disables the caching mechanism.”

- Maven Surefire 的 `forkMode=always`／`pertest` 每个类开新 JVM，缓存每次都是空的。
- Gradle 的 `forkEvery` 效果相同。为防内存泄漏加的值，可能让测试时间翻倍。

```groovy
test {
    // 默认（0）在一个 JVM 里全跑完。给了值，缓存就按这个粒度重置。
    // forkEvery = 200
    maxParallelForks = 2
}
```

## 3. `@MockBean` 已经没了：`@MockitoBean` 与 `@MockitoSpyBean`

### 3.1 会被静默忽略的位置

3.4 废弃，4.0 移除。替代品来自 Spring Framework：

```java
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
```

迁移大多是机械替换，但有一处会无声失败：**`@Configuration`／`@TestConfiguration` 类里的 `@MockitoBean` 不会被处理。** 能编译、能启动、没有告警，注入的却是真实 Bean。

```java
@TestConfiguration
class SharedMocks {
    @MockitoBean PaymentClient paymentClient;   // 被忽略
}
```

`@MockBean` 时代这样能行，是因为 `@TestConfiguration` 带有 `@Component` 元注解。新注解只处理与测试类绑定的声明：测试类或其父类的非静态字段、`@Nested` 外层类的字段、构造器参数、测试类的类型级别。想共享就用**元注解**，不要用配置类。

```java
@Target(ElementType.TYPE)
@Retention(RetentionPolicy.RUNTIME)
@MockitoBean(types = {PaymentClient.class, NotificationSender.class})
public @interface SharedMocks {
}
```

### 3.2 字段名也是缓存键

在多个测试类里模拟同一个 Bean，字段名不同就会拆开上下文缓存。文档直接警告：

> Qualifiers, including the name of a field, are used to determine if a separate `ApplicationContext` needs to be created. If you are using this feature to mock or spy the same bean in several test classes, make sure to name the fields consistently to avoid creating unnecessary contexts.

`@MockitoBean OrderService orderService;` 和 `@MockitoBean OrderService service;` 是两个键。团队定一条“模拟字段与 Bean 同名”的规则，问题就消失了。同类型有多个候选时，加 `@Qualifier`，或用 `@MockitoBean("ps1")` 指定名字。

### 3.3 `REPLACE` 与 `WRAP`：是否保留代理

两个注解替换 Bean 的方式不同。

| | 策略 | AOP 代理 | 使用场景 |
|---|---|---|---|
| `@MockitoBean` | `REPLACE_OR_CREATE`，`enforceOverride = true` 时为 `REPLACE` | 无（绕过） | 协作者完全用假的 |
| `@MockitoSpyBean` | `WRAP` | 保留（代理包住间谍对象） | 保留真实行为，只替换一部分 |

`enforceOverride = true` 的后果，文档写得很清楚：“Because this strategy replaces the bean directly, bypassing the container's normal bean post-processing, the resulting mock is a bare object: it is never wrapped in a Spring AOP proxy, even if the original bean would have been — for example, due to `@Transactional`, `@Cacheable`, or `@Retryable`.”

这个差别会在一个具体时刻冒出来。对带 `@Transactional` 的服务用 `@MockitoSpyBean` 再 `verify()`，要验证的是代理**内部**的间谍对象，而不是 Spring 生成的代理。反过来用 `enforceOverride = true` 模拟，事务、缓存、重试全没了。“模拟之后事务不生效了”通常就是这个。

Spring Framework 7 放宽了可覆盖的范围。以前只能覆盖单例 Bean，prototype 或自定义作用域的 Bean 会抛 `IllegalStateException`；7 起可以覆盖，但 Bean 定义会转成 `singleton`。对作用域代理（`@Scope(proxyMode = TARGET_CLASS)`）用 `@MockitoSpyBean` 仍然会抛异常。

## 4. Testcontainers：把容器变成 Spring Bean

### 4.1 测试类结束，容器就停了

`@Testcontainers` 配静态 `@Container` 是最常见的写法，问题出在生命周期。Testcontainers 的 JUnit 扩展在**测试类结束时停止容器**，而 Spring 把上下文留在缓存里给下一个类复用。结果就是“第一个类通过，第二个开始 `Connection refused`”。Spring Boot 文档明确警告了这一点。

> When using the JUnit extension, container instances are stopped after the test class has run (for static fields) or after each test method (for non-static fields). This can cause issues when used with Spring Boot tests, as Spring's TestContext Framework may cache the `ApplicationContext` beyond that point and reuse it for another test class or method with the same configuration. If the cached application context contains beans that depend on a container that has already been stopped, later tests or bean destruction callbacks may fail.

```mermaid
sequenceDiagram
  participant A as 测试类 A
  participant E as Testcontainers 扩展
  participant C as 上下文缓存
  participant B as 测试类 B
  A->>E: 启动静态 Container 字段
  A->>C: 加载上下文（URL 为容器端口）
  A->>E: 类结束，容器 stop
  Note over C: 上下文仍留在缓存里
  B->>C: 相同配置，直接复用
  B->>C: 尝试获取连接
  C-->>B: Connection refused
```

### 4.2 解法一：把容器注册为 Bean

推荐做法是把容器交给 Spring 管理，让生命周期与上下文一致。容器 Bean 比其他所有 Bean 先创建并启动，等其他所有 Bean 销毁后再停止（文档：“Container beans are created and started before all other beans. Container beans are stopped after the destruction of all other beans.”）。

```java
@TestConfiguration(proxyBeanMethods = false)
class Containers {

    @Bean
    @ServiceConnection
    PostgreSQLContainer postgres() {
        return new PostgreSQLContainer("postgres:18-alpine");
    }

    @Bean
    @ServiceConnection(name = "redis")
    GenericContainer<?> redis() {
        return new GenericContainer<>("redis:8-alpine").withExposedPorts(6379);
    }
}
```

`GenericContainer` 必须给 `name`。在 `@Bean` 方法上，Spring Boot 不会调用方法来取镜像名，因为“Spring Boot won't call the bean method to get the Docker image name, because this would cause eager initialization issues”。有类型的容器靠返回类型判断服务，通用容器不行，所以得写 `name = "redis"`。Redis 没有官方模块，才用这种写法。`withExposedPorts(6379)` 也别漏。

如果团队习惯把静态字段放在接口里，`@ImportTestcontainers` 能达到同样效果。

```java
@SpringBootTest
@ImportTestcontainers(PostgresContainers.class)
class OrderRepositoryIT { /* ... */ }
```

### 4.3 解法二：单例容器

不想把容器做成 Bean，就干脆不用 JUnit 扩展。在 `static` 块里启动一次，不加 `@Container` 和 `@Testcontainers`，JVM 退出时由 Ryuk 清理。

```java
abstract class IntegrationTestBase {

    static final PostgreSQLContainer POSTGRES =
            new PostgreSQLContainer("postgres:18-alpine");

    static {
        POSTGRES.start();
    }

    @DynamicPropertySource
    static void props(DynamicPropertyRegistry registry) {
        registry.add("spring.datasource.url", POSTGRES::getJdbcUrl);
        registry.add("spring.datasource.username", POSTGRES::getUsername);
        registry.add("spring.datasource.password", POSTGRES::getPassword);
    }
}
```

这种写法也能用 `@ServiceConnection`，把注解放在静态字段上即可，不必写 `@DynamicPropertySource`。但端口在上下文加载时就固定了，若并行启动多个上下文，4.2 的 Bean 方式更安全。

### 4.4 Testcontainers 2.x 的坐标与包名

Boot 4.0 管理 Testcontainers **2.0.2**（4.2.0 管理 2.0.5）。从 1.x 升上来，先坏的是构建。

| 1.x | 2.x |
|---|---|
| `org.testcontainers:postgresql` | `org.testcontainers:testcontainers-postgresql` |
| `org.testcontainers:junit-jupiter` | `org.testcontainers:testcontainers-junit-jupiter` |
| `org.testcontainers.containers.PostgreSQLContainer` | `org.testcontainers.postgresql.PostgreSQLContainer` |

2.0 发布说明列了三项变化：所有模块加上 `testcontainers-` 前缀，容器类搬到各自的模块包，移除 JUnit 4 支持。另外自引用泛型也没了，写 `PostgreSQLContainer` 而不是 `PostgreSQLContainer<T>`。只改 import 仍然编译不过，原因就在这里。

### 4.5 `withReuse` 只适合本地

容器启动慢，很容易想开 reuse。官方文档说得很直白：“Reusable Containers is still an experimental feature and the behavior can change. Those containers won't stop after all tests are finished.” 而且不建议用于 CI（“Reusable containers are not suited for CI usage”）。要开启就在 `~/.testcontainers.properties` 里写 `testcontainers.reuse.enable=true`，再加 `withReuse(true)`。数据会残留、测试互相干扰，Ryuk 也不清理。只在本地 `bootTestRun` 开发时用，别用在自动测试里。

## 5. H2 与 `@Transactional` 藏起来的东西

### 5.1 `MODE=PostgreSQL` 只是名字像

本地用 H2、生产用 PostgreSQL 的配置现在还有。`MODE=PostgreSQL` 只模仿几条语法，行为并不相同。

- **JSONB**：H2 把 `JSONB` 这个类型名映射到自己的 JSON 类型，`@>`、`->>`、`jsonb_path_ops` 这类运算符和索引类都没有。
- **部分索引**：不支持 `CREATE INDEX ... WHERE`，“每个客户只能有一个有效订单”这样的约束只在生产存在（h2database 的 issue #2054 从 2019 年开到现在）。
- **锁与隔离**：`FOR UPDATE` 系列的等待语义和隔离级别与 PostgreSQL 不同，队列、抢占类逻辑无法验证。
- **迁移**：给 PostgreSQL 写的 Flyway 脚本在 H2 上跑不了，测试跑的是 Hibernate 生成的 schema，真实迁移没有验证。

`MODE=PostgreSQL` 对接近单元的 `@DataJpaTest` 可能够用。但主题是 JSONB、部分索引、`SKIP LOCKED`、隔离级别时，H2 通过什么也证明不了。请用第 4 节的容器。

### 5.2 `@Transactional` 回滚到不了的地方

给测试加 `@Transactional`，结束时回滚，很省事。但那个事务属于**测试线程**。Spring Boot 文档写得很准确：

> If your test is `@Transactional`, it rolls back the transaction at the end of each test method by default. However, as using this arrangement with either `RANDOM_PORT` or `DEFINED_PORT` implicitly provides a real servlet environment, the HTTP client and server run in separate threads and, thus, in separate transactions. Any transaction initiated on the server does not roll back in this case.

同样的错位会出现在下面每一处。

| 情况 | 为什么错位 | 结果 |
|---|---|---|
| `RANDOM_PORT` 的 HTTP 请求 | 服务端在别的线程和连接 | 已提交数据留下 |
| `@Async`、Kafka 消费者 | 独立线程 | 测试事务未提交的数据看不见 |
| `AFTER_COMMIT` 监听器 | 没有提交，事件不触发 | 监听器断言静默为 0 条 |
| `REQUIRES_NEW` | 内层事务真的提交了 | 测试回滚撤不掉 |

还有一层代价。`@Transactional` 测试让事务一直开着，延迟加载永远成功，本该在提交时爆的约束冲突被藏住。这和生产的 open-session-in-view 是同一种错觉，详见[《Spring @Transactional 实战陷阱》](/zh/posts/spring-transactional-pitfalls/)。

### 5.3 那用什么隔离

集成测试放弃事务回滚后，就得主动清理数据。三个选择：

```java
// 1) 每个测试前 TRUNCATE。快且确定，外键用 CASCADE 处理。
@BeforeEach
void clean() {
    jdbc.execute("TRUNCATE TABLE order_item, orders RESTART IDENTITY CASCADE");
}
```

```java
// 2) @Sql，适合把初始数据和清理放在一处管理。
@Sql(statements = "TRUNCATE TABLE orders RESTART IDENTITY CASCADE",
     executionPhase = Sql.ExecutionPhase.BEFORE_TEST_METHOD)
class OrderApiIT { /* ... */ }
```

3）让测试类各用独立上下文和数据库。这样缓存键会分叉，每个类都重新启动上下文，只在确实划算的地方用。表顺序和外键依赖随 schema 变化，与其硬编码表名，不如从 `information_schema` 读出来拼。

## 6. 异步与消息：等条件，不等时间

### 6.1 `Thread.sleep` 为什么只在 CI 失败

本地 3 秒完成的异步处理，在 CI 要 4 秒。反过来，大多数执行 0.2 秒就结束，却每次都白等 3 秒。更糟的是“慢一点但能过”：消费者还没处理，断言先跑了就挂；或者读到上一个测试的数据而通过。等固定时长的测试**既不快，也不稳**。

### 6.2 Awaitility 的基本写法

Boot 4.0 管理 Awaitility 4.3.0。它按短间隔反复检查条件，超时后把最后一次失败原样报出来。

```java
@Test
void shipsOrderAfterPayment() {
    orderService.place(new PlaceOrder("A-100", 2));

    await().atMost(Duration.ofSeconds(5))
           .pollInterval(Duration.ofMillis(100))
           .untilAsserted(() ->
                   assertThat(shipmentRepository.findByOrderId("A-100")).isPresent());
}
```

`untilAsserted` 会把最后一次 AssertJ 失败留在消息里。用 `until(() -> ...)` 只等布尔值，就不知道到底为什么失败。默认轮询间隔是 100ms，经过消息中间件的测试可以放宽到 200～500ms，减少无谓调用。

### 6.3 先决定等什么

- **等状态。** “出库记录出现了”比“事件发出了”更抗重构。
- **等调用。** 外部系统用 `Mockito.verify(timeout(5000)).send(...)` 也可以，但要确认是否跨线程。
- **等失败。** 重试和 DLQ 测试等的是“最终进入 DLT”。按[《Kafka 消费者重试与 DLQ》](/zh/posts/kafka-consumer-retry-dlq-design/)里的设置（重试 10 次，`FixedBackOff(0L, 9)`）来定最大等待时间。
- **超时保持短。** `atMost` 写 30 秒，失败一次就扔 30 秒。正常路径 100ms 的话，2～5 秒足够。

### 6.4 集成测试清单

- [ ] 用 `org.springframework.test.context.cache` 的 DEBUG 确认过上下文加载了几次吗。
- [ ] 各测试类里 `@MockitoBean` 的字段名是否一致。
- [ ] 有没有把 `@MockitoBean` 放在 `@Configuration` 里。
- [ ] 是否用静态 `@Container` 共享着上下文。
- [ ] `@SpringBootTest` 上加了 `@AutoConfigureMockMvc` 或 `@AutoConfigureRestTestClient` 吗。
- [ ] `@Transactional` 测试是否在验证 `RANDOM_PORT`、`@Async`、`AFTER_COMMIT` 行为。
- [ ] 在 H2 上通过的测试，是否真的在验证 PostgreSQL 特性（JSONB、部分索引、锁）。
- [ ] 异步断言是等条件，还是 `Thread.sleep`。
- [ ] 测试数据是否不依赖执行顺序，并行也能通过。

## 结语

测试策略不是工具选择，而是**生命周期设计**。上下文与进程同寿，容器应与上下文同寿，事务不跨线程。这三句话解释了第 1～5 节几乎所有的坑。第 6 节的 Awaitility，是在这之上把“什么算完成”写进代码。

优先顺序是这样：先把不需要上下文的验证移到单元测试，用切片覆盖边界，集成测试只留少数几个并把容器做成 Bean。然后测 CI 时间，用缓存日志数上下文个数，缩短失败测试的超时。数字不动，说明错的是生命周期，不是注解。

配合[《JPA N+1 与抓取策略》](/zh/posts/jpa-n-plus-one-and-fetch-strategy/)、[《Spring @Transactional 实战陷阱》](/zh/posts/spring-transactional-pitfalls/)、[《Transactional Outbox 模式》](/zh/posts/transactional-outbox-pattern/)、[《Kafka 消费者重试与 DLQ》](/zh/posts/kafka-consumer-retry-dlq-design/)、[《Spring Boot Docker 镜像优化》](/zh/posts/spring-boot-docker-image-optimization/)一起读，测试该验证的运维那一半也能补齐。
