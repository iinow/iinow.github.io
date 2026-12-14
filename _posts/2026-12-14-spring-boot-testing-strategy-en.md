---
layout: post
title: "Spring Boot Testing Strategy: Testcontainers, Context Caching, @MockitoBean, and Async Tests"
summary: "Flaky, slow tests are a lifecycle problem, not a code problem: Boot 4.0 test changes, the 32-entry context cache, @MockitoBean traps, and container lifecycle."
image: /img/og/spring-boot-testing-strategy-en.png
image_alt: "Spring Boot Testing Strategy: Testcontainers, Context Caching, @MockitoBean, and Async Tests"
category: Dev
lang: en
ref: spring-boot-testing-strategy
permalink: /en/posts/spring-boot-testing-strategy/
---

<dl class="facts">
  <div><dt>Cache size</dt><dd>32</dd></div>
  <div><dt>Containers</dt><dd class="long">Spring beans</dd></div>
  <div><dt>Mocking</dt><dd class="long">@MockitoBean</dd></div>
  <div><dt>Async waits</dt><dd class="long">Awaitility</dd></div>
</dl>

## “The tests take four minutes, and I changed nothing”

You changed one line. The CI log shows `Started OrderApiIT in 18.4 seconds` six times. That is six application contexts. Another day the same commit passes, and the next day it fails with `Connection refused`, because the PostgreSQL container was stopped two test classes ago.

The test code is fine. **The lifecycle is wrong.** Spring's context cache lives as long as the JVM, while Testcontainers' JUnit extension stops a container when the test class ends. Where those two lifetimes disagree, your suite quietly gets slower and occasionally breaks.

Here are the six places this shows up in practice, on Spring Boot 4.0.

1. **`@Mock` fields were left null.** The `MockitoTestExecutionListener` was removed in 4.0.
2. **The context reloads even though nothing changed.** Field names and container setup are part of the cache key.
3. **`@MockBean` no longer compiles.** It was removed, and its replacement hides a trap.
4. **Only the first test class passes.** A static `@Container` meets the context cache.
5. **A `@Transactional` test leaves data behind.** Rollback only reaches the thread it started on.
6. **`Thread.sleep(3000)` fails only on CI.** Async assertions must wait for a condition, not a duration.

## 1. The test pyramid, and what Spring Boot 4.0 changed

### 1.1 Unit tests live outside the framework

The fastest tests never start Spring. With `@ExtendWith(MockitoExtension.class)` you need no context, no container, and no port.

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

**This is where 4.0 bites.** `MockitoTestExecutionListener`, deprecated in 3.4, is gone. That listener was what quietly populated `@Mock` and `@Captor` fields inside `@SpringBootTest` classes, so tests that passed on 3.x now fail with a null captor. From the migration guide:

> The `MockitoTestExecutionListener` deprecated in Spring Boot 3.4 has been removed in this release. This might catch a few users out since the listener was only indirectly used and so deprecation warnings were easy to miss.
> If you find your `@Mock` or `@Captor` annotated fields aren't working as expected, you should use `MockitoExtension` from Mockito itself.

`@MockitoBean` is different: Spring processes it directly, so it has nothing to do with `MockitoExtension`. Keep the two straight with this table.

| What you use | Who populates it | On 4.0 |
|---|---|---|
| `@Mock`, `@Captor`, `@InjectMocks` | Mockito's `MockitoExtension` | Add `@ExtendWith(MockitoExtension.class)` |
| `@MockitoBean`, `@MockitoSpyBean` | Spring TestContext bean override | Works as before |

### 1.2 Where the slice ends and integration begins

`@WebMvcTest` and `@DataJpaTest` load one slice of the application. Controller serialization, validation, and exception mapping fit in `@WebMvcTest`; query behavior and mapping fit in `@DataJpaTest`.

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

`@DataJpaTest` is transactional by default and rolls back at the end of each test. It also swaps in an embedded database (the javadoc says “They also use an embedded in-memory database (replacing any explicit or usually auto-configured DataSource)”). Both defaults are convenient, and both bring the traps in section 5 with them.

One common assumption is no longer true: “With `@SpringBootTest` I get MockMvc and `TestRestTemplate`, right?” **Not since 4.0.**

> Using the `@SpringBootTest` annotation will no longer provide any MockMVC support. If you want to use MockMVC in your tests you should now add an `@AutoConfigureMockMvc` annotation to the test class.

`WebTestClient` and `TestRestTemplate` disappeared the same way. You now add `@AutoConfigureWebTestClient`, `@AutoConfigureTestRestTemplate`, or `@AutoConfigureRestTestClient` for the new `RestTestClient`. `TestRestTemplate` also moved to `org.springframework.boot.resttestclient.TestRestTemplate` and needs the `spring-boot-resttestclient` dependency. Half of the “no qualifying bean” errors after an upgrade come from this change.

### 1.3 What modularization did to test dependencies and packages

Spring Boot 4.0 split the single `spring-boot-autoconfigure` jar into per-technology modules, and split `spring-boot-test-autoconfigure` the same way. Every starter now has a matching `-test` starter.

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

Packages moved as well, so familiar 3.x imports stop compiling.

| Annotation | 3.x package | 4.0 package |
|---|---|---|
| `@WebMvcTest`, `@AutoConfigureMockMvc` | `org.springframework.boot.test.autoconfigure.web.servlet` | `org.springframework.boot.webmvc.test.autoconfigure` |
| `@DataJpaTest` | `org.springframework.boot.test.autoconfigure.orm.jpa` | `org.springframework.boot.data.jpa.test.autoconfigure` |

The test runtime changed too. 4.0 manages JUnit Jupiter **6.0.1** (JUnit 6 went GA in September 2025). Moving from JUnit 5 to 6 mostly removes deprecated APIs, so most suites compile unchanged. `@SpringBootTest` is still meta-annotated with `@ExtendWith(SpringExtension.class)` — the docs put it as “If you are using JUnit 6, there is no need to add the equivalent `@ExtendWith(SpringExtension.class)`”. The versions that came along are Mockito 5.20.0, AssertJ 3.27.6, and Awaitility 4.3.0.

```mermaid
flowchart TB
  Q["What are you checking?"] --> U{"Pure logic,<br/>no framework?"}
  U -->|"Yes"| UNIT["Unit test<br/>MockitoExtension"]
  U -->|"No"| W{"HTTP boundary,<br/>serialization?"}
  W -->|"Yes"| MVC["@WebMvcTest<br/>controller slice"]
  W -->|"No"| D{"Database features<br/>JSONB, locks, indexes?"}
  D -->|"No"| JPA["@DataJpaTest<br/>embedded or container"]
  D -->|"Yes"| IT["@SpringBootTest<br/>+ Testcontainers"]
```

## 2. The TestContext cache: one key, 32 entries

### 2.1 Same key, same context

Spring does not build a context per test class. It derives a `MergedContextConfiguration` key, looks it up in a `static` cache, and reuses the match. The reference documentation lists the key components:

- `locations`, `classes`, `contextInitializerClasses` (from `@ContextConfiguration`)
- `contextCustomizers` — **`@DynamicPropertySource` methods, bean overrides such as `@MockitoBean`, `@MockitoSpyBean`, and `@TestBean`**, and various Spring Boot testing features
- `contextLoader`, `parent`
- `activeProfiles`
- `propertySourceDescriptors`, `propertySourceProperties` (from `@TestPropertySource`)
- `resourceBasePath` (from `@WebAppConfiguration`)

The third line is the one that matters day to day. **Mock configuration is part of the cache key.** When “the same `@SpringBootTest`” loads twice, the cause is usually a differently named `@MockitoBean` field or a `@DynamicPropertySource` that registers a different value each time. A `could not find cached context` line in the log means the key diverged.

### 2.2 Eviction starts at 32

The cache holds **32** contexts by default, then evicts least recently used ones.

> The size of the context cache is bounded with a default maximum size of 32. Whenever the maximum size is reached, a least recently used (LRU) eviction policy is used to evict and close stale contexts.

Small services rarely reach 32. Monorepos with combinations of language, profile, and mocking reach it easily, and from then on contexts reload in a loop while total time climbs in steps. Two ways to see what is happening:

```properties
# Hit/miss and current size at DEBUG
logging.level.org.springframework.test.context.cache=DEBUG
```

```shell
# Raise it when you actually need more (default 32)
./gradlew test -Dspring.test.context.cache.maxSize=64
```

Raising the number treats the symptom. The fix is to unify keys: stop giving every test its own profile, and stop naming the same mock differently in each class.

```mermaid
flowchart TB
  T["Test class"] --> K["Cache key<br/>MergedContextConfiguration"]
  K --> K1["classes, locations"]
  K --> K2["activeProfiles, @TestPropertySource"]
  K --> K3["contextCustomizers<br/>@DynamicPropertySource<br/>@MockitoBean, @ServiceConnection"]
  K1 --> H{"Same key already<br/>in the cache?"}
  K2 --> H
  K3 --> H
  H -->|"Yes"| HIT["Reuse context"]
  H -->|"No"| MISS["Load new context"]
  MISS --> PUT["Store in cache"]
  PUT --> LRU{"More than 32?"}
  LRU -->|"Yes"| EV["Evict LRU and close"]
  LRU -->|"No"| NEXT["Next test"]
  HIT --> NEXT
  EV --> NEXT
```

### 2.3 Do not combine `@DirtiesContext` with parallel runs

`@DirtiesContext` says “this context is corrupted, close it and rebuild”. On its own it is the right tool. In parallel execution it is a race: one thread removes and closes a context from the cache while another thread is still using it. The documentation discourages the combination and even describes the symptom.

> Do not run tests in parallel if the tests: Use Spring Framework's `@DirtiesContext` support. Use Spring Framework's `@MockitoBean` or `@MockitoSpyBean` support.
> If parallel test execution fails with an exception stating that the `ApplicationContext` for the current test is no longer active, this typically means that the `ApplicationContext` was removed from the `ContextCache` in a different thread.

So a parallel suite that fails with that message is failing in the cache, not in your code. Before enabling parallelism, remove `@DirtiesContext` and bean overrides from the parallel pool, and move tests that mutate shared state (database, broker, filesystem) into their own execution group.

### 2.4 A fork wipes the cache

The cache is a `static` variable. A new JVM means an empty cache: “if tests run in separate processes, the static cache is cleared between each test execution, which effectively disables the caching mechanism.”

- Maven Surefire's `forkMode=always`/`pertest` starts a JVM per class, so nothing is ever reused.
- Gradle's `forkEvery` does the same. A value added to avoid memory leaks can double your test time.

```groovy
test {
    // 0 (default) runs everything in one JVM. Any other value resets the cache.
    // forkEvery = 200
    maxParallelForks = 2
}
```

## 3. `@MockBean` is gone: `@MockitoBean` and `@MockitoSpyBean`

### 3.1 The place where it is silently ignored

`@MockBean` was deprecated in 3.4 and removed in 4.0. The replacement comes from Spring Framework:

```java
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
```

Most migrations are mechanical, but one case fails without a sound. **`@MockitoBean` inside a `@Configuration` or `@TestConfiguration` class is not processed.** It compiles, the context starts, no warning appears, and the real bean is injected.

```java
@TestConfiguration
class SharedMocks {
    @MockitoBean PaymentClient paymentClient;   // ignored
}
```

With `@MockBean` this worked, because `@TestConfiguration` is meta-annotated with `@Component`. The new annotation only handles declarations tied to the test class: a non-static field on the test class or a superclass, a field on the enclosing class of a `@Nested` test, a constructor parameter, or the type level of the test class. To share mocks, use a meta-annotation instead of a configuration class.

```java
@Target(ElementType.TYPE)
@Retention(RetentionPolicy.RUNTIME)
@MockitoBean(types = {PaymentClient.class, NotificationSender.class})
public @interface SharedMocks {
}
```

### 3.2 The field name is part of the cache key

Mock the same bean in several test classes with differently named fields and you split the context cache. The documentation warns about it directly:

> Qualifiers, including the name of a field, are used to determine if a separate `ApplicationContext` needs to be created. If you are using this feature to mock or spy the same bean in several test classes, make sure to name the fields consistently to avoid creating unnecessary contexts.

`@MockitoBean OrderService orderService;` and `@MockitoBean OrderService service;` are two different keys. A team rule of “mock fields are named after the bean” removes the problem. When several candidates share a type, add `@Qualifier` or name the bean with `@MockitoBean("ps1")`.

### 3.3 `REPLACE` versus `WRAP`: do you keep the proxy?

The two annotations substitute a bean differently.

| | Strategy | AOP proxy | Use when |
|---|---|---|---|
| `@MockitoBean` | `REPLACE_OR_CREATE`, or `REPLACE` with `enforceOverride = true` | none (bypassed) | The collaborator should be entirely fake |
| `@MockitoSpyBean` | `WRAP` | kept (the proxy wraps the spy) | Keep real behavior, stub a part |

The docs describe the consequence of `enforceOverride = true`: “Because this strategy replaces the bean directly, bypassing the container's normal bean post-processing, the resulting mock is a bare object: it is never wrapped in a Spring AOP proxy, even if the original bean would have been — for example, due to `@Transactional`, `@Cacheable`, or `@Retryable`.”

That difference shows up in a specific moment. Spy on a `@Transactional` service with `@MockitoSpyBean` and call `verify()`, and you must verify the spy inside the proxy, not the proxy Spring created. Mock it with `enforceOverride = true` instead, and transactions, caching, and retries are all gone. “I mocked it and the transaction stopped applying” is usually this.

Spring Framework 7 widened what can be overridden. Previously only singleton beans could be overridden, and prototype or custom-scoped beans raised `IllegalStateException`; now they can be overridden, though the bean definition is converted to `singleton`. Spying on a scoped proxy (`@Scope(proxyMode = TARGET_CLASS)`) still fails with an exception.

## 4. Testcontainers: make the container a Spring bean

### 4.1 The container stops when the class ends

`@Testcontainers` with a static `@Container` field is the most common setup, and its lifetime is the problem. The JUnit extension stops the container when the test class finishes, while Spring keeps the context in the cache for the next class. The result is “first class passes, everything after it gets `Connection refused`”. Spring Boot documents the trap explicitly:

> When using the JUnit extension, container instances are stopped after the test class has run (for static fields) or after each test method (for non-static fields). This can cause issues when used with Spring Boot tests, as Spring's TestContext Framework may cache the `ApplicationContext` beyond that point and reuse it for another test class or method with the same configuration. If the cached application context contains beans that depend on a container that has already been stopped, later tests or bean destruction callbacks may fail.

```mermaid
sequenceDiagram
  participant A as Test class A
  participant E as Testcontainers extension
  participant C as Context cache
  participant B as Test class B
  A->>E: start static Container field
  A->>C: load context (URL = container port)
  A->>E: class ends, container stops
  Note over C: context stays in the cache
  B->>C: same configuration, reused
  B->>C: try to get a connection
  C-->>B: Connection refused
```

### 4.2 Fix one: register the container as a bean

The recommended approach ties the container's lifetime to the context. Container beans start before every other bean and stop after all other beans are destroyed (“Container beans are created and started before all other beans. Container beans are stopped after the destruction of all other beans.”).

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

`GenericContainer` needs the `name`. From a `@Bean` method Spring Boot will not call the method to read the image name, because “Spring Boot won't call the bean method to get the Docker image name, because this would cause eager initialization issues”. A typed container reveals its service through the return type; a generic one cannot, so `name = "redis"` is required. Redis has no official module, which is why it takes this form. Do not forget `withExposedPorts(6379)`.

If your team keeps static fields in an interface, `@ImportTestcontainers` gives the same effect.

```java
@SpringBootTest
@ImportTestcontainers(PostgresContainers.class)
class OrderRepositoryIT { /* ... */ }
```

### 4.3 Fix two: the singleton container

If you would rather not make containers beans, drop the JUnit extension entirely. Start once in a `static` block and omit `@Container` and `@Testcontainers`. Ryuk cleans up when the JVM exits.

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

You can still use `@ServiceConnection` here by annotating the static field instead of registering properties. Ports are fixed when the context loads, though, so with several parallel contexts the bean approach in 4.2 is safer.

### 4.4 Testcontainers 2.x coordinates and packages

Boot 4.0 manages Testcontainers **2.0.2** (4.2.0 manages 2.0.5). Coming from 1.x, the build breaks first.

| 1.x | 2.x |
|---|---|
| `org.testcontainers:postgresql` | `org.testcontainers:testcontainers-postgresql` |
| `org.testcontainers:junit-jupiter` | `org.testcontainers:testcontainers-junit-jupiter` |
| `org.testcontainers.containers.PostgreSQLContainer` | `org.testcontainers.postgresql.PostgreSQLContainer` |

The 2.0 release notes list three changes: every module gained the `testcontainers-` prefix, container classes moved into per-module packages, and JUnit 4 support was removed. The self-referential generic also disappeared, so you write `PostgreSQLContainer`, not `PostgreSQLContainer<T>`. That is why fixing only the import still fails to compile.

### 4.5 `withReuse` is for local work only

Container startup is slow enough that reuse looks attractive. The docs are blunt: “Reusable Containers is still an experimental feature and the behavior can change. Those containers won't stop after all tests are finished.” and “Reusable containers are not suited for CI usage”. To enable it, put `testcontainers.reuse.enable=true` in `~/.testcontainers.properties` and call `withReuse(true)`. Data survives between runs and Ryuk does not clean up. Keep it for local `bootTestRun` development, never for automated tests.

## 5. What H2 and `@Transactional` hide

### 5.1 `MODE=PostgreSQL` shares a name, not behavior

Running H2 locally and PostgreSQL in production is still common. `MODE=PostgreSQL` imitates a few syntax rules; the behavior differs.

- **JSONB**: H2 maps the name `JSONB` onto its own JSON type. Operators such as `@>`, `->>`, and index classes such as `jsonb_path_ops` do not exist.
- **Partial indexes**: `CREATE INDEX ... WHERE` is not supported, so a rule like “one active order per customer” exists only in production (h2database issue #2054 has been open since 2019).
- **Locking and isolation**: `FOR UPDATE` wait semantics and isolation levels do not match PostgreSQL, so queue and claim logic cannot be verified.
- **Migrations**: PostgreSQL Flyway scripts do not run on H2. Tests then run on a Hibernate-generated schema, and the real migrations go untested.

`MODE=PostgreSQL` can be enough for a unit-like `@DataJpaTest`. When the subject is JSONB, partial indexes, `SKIP LOCKED`, or isolation, a passing H2 test proves nothing. Use the container from section 4.

### 5.2 Where `@Transactional` rollback does not reach

A `@Transactional` test rolls back at the end, which is convenient. But that transaction belongs to the **test thread**. Spring Boot spells it out:

> If your test is `@Transactional`, it rolls back the transaction at the end of each test method by default. However, as using this arrangement with either `RANDOM_PORT` or `DEFINED_PORT` implicitly provides a real servlet environment, the HTTP client and server run in separate threads and, thus, in separate transactions. Any transaction initiated on the server does not roll back in this case.

The same mismatch applies across the board.

| Situation | Why it breaks | Result |
|---|---|---|
| `RANDOM_PORT` HTTP request | Server runs on another thread and connection | Committed data stays |
| `@Async`, Kafka consumer | Separate thread | Uncommitted test data is invisible |
| `AFTER_COMMIT` listener | No commit happens | Listener verification sees zero events |
| `REQUIRES_NEW` | The inner transaction really commits | Test rollback cannot undo it |

There is a second cost. A `@Transactional` test keeps the transaction open, so lazy loading always succeeds and a constraint violation that would fail at commit never surfaces. It is the same illusion as open-session-in-view in production, covered in more depth in [Spring @Transactional pitfalls](/en/posts/spring-transactional-pitfalls/).

### 5.3 So what do you isolate with?

Once you give up transactional rollback for integration tests, you have to clean up deliberately. Three options:

```java
// 1) TRUNCATE before each test. Fast and certain; CASCADE handles FKs.
@BeforeEach
void clean() {
    jdbc.execute("TRUNCATE TABLE order_item, orders RESTART IDENTITY CASCADE");
}
```

```java
// 2) @Sql, when setup data and cleanup belong in one script.
@Sql(statements = "TRUNCATE TABLE orders RESTART IDENTITY CASCADE",
     executionPhase = Sql.ExecutionPhase.BEFORE_TEST_METHOD)
class OrderApiIT { /* ... */ }
```

3) Give a test class its own context and database. That splits the cache key, so contexts reload for every class; use it only where it pays for itself. Table order and foreign keys change with the schema, so reading the table list from `information_schema` beats hard-coding it.

## 6. Async and messaging: wait for a condition, not a duration

### 6.1 Why `Thread.sleep` fails only on CI

An async job that takes 3 seconds locally takes 4 on CI. Most runs finish in 200ms and still wait the full 3 seconds. The worse case is passing rather than failing: the assertion runs before the consumer processed anything and fails, or reads data from the previous test and passes. A test that waits a fixed duration is neither fast nor stable.

### 6.2 The Awaitility shape

Boot 4.0 manages Awaitility 4.3.0. It re-checks a condition at a short interval and, when time runs out, reports the last failure unchanged.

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

`untilAsserted` keeps the final AssertJ failure in the message. `until(() -> ...)` with a boolean tells you nothing about why it failed. The default poll interval is 100ms; for tests that cross a broker, 200–500ms cuts unnecessary round trips.

### 6.3 Decide what you are waiting for

- **Wait for state.** “A shipment record exists” survives refactoring better than “an event was published”.
- **Wait for a call.** For an external system, `Mockito.verify(timeout(5000)).send(...)` is enough — provided you checked that the thread boundary allows it.
- **Wait for a failure.** Retry and DLQ tests wait for “eventually it lands in the DLT”. With the settings from [Kafka consumer retries and DLQ](/en/posts/kafka-consumer-retry-dlq-design/) (10 attempts, `FixedBackOff(0L, 9)`), size the timeout accordingly.
- **Keep timeouts short.** An `atMost` of 30 seconds costs 30 seconds on every failure. If the happy path is 100ms, 2–5 seconds is plenty.

### 6.4 Integration test checklist

- [ ] Did you check how often the context loads, with `org.springframework.test.context.cache` at DEBUG?
- [ ] Do `@MockitoBean` field names differ between classes?
- [ ] Is any `@MockitoBean` sitting inside a `@Configuration` class?
- [ ] Are you sharing a context that depends on a static `@Container`?
- [ ] Did you add `@AutoConfigureMockMvc` or `@AutoConfigureRestTestClient` to `@SpringBootTest`?
- [ ] Does a `@Transactional` test verify `RANDOM_PORT`, `@Async`, or `AFTER_COMMIT` behavior?
- [ ] Does a test passing on H2 claim to verify PostgreSQL features (JSONB, partial indexes, locking)?
- [ ] Do async assertions wait for a condition instead of using `Thread.sleep`?
- [ ] Is test data independent of execution order, so the suite passes in parallel?

## Closing

A testing strategy is a lifecycle design, not a tool choice. The context lives as long as the process, the container should live as long as the context, and a transaction never crosses a thread. Those three sentences explain almost every trap in sections 1 through 5. Awaitility in section 6 is how you write down what “done” means, on top of that design.

In priority order: move verification that needs no context into unit tests, cover boundaries with slices, and keep a few integration tests with containers as beans. Then measure CI time, count contexts in the cache log, and shorten the timeouts on failing tests. If the numbers do not move, the lifecycle is wrong, not the annotations.

For the operations side of what these tests should verify, see [JPA N+1 and fetch strategies](/en/posts/jpa-n-plus-one-and-fetch-strategy/), [Spring @Transactional pitfalls](/en/posts/spring-transactional-pitfalls/), [the transactional outbox pattern](/en/posts/transactional-outbox-pattern/), [Kafka consumer retries and DLQ](/en/posts/kafka-consumer-retry-dlq-design/), and [Spring Boot Docker image optimization](/en/posts/spring-boot-docker-image-optimization/).
