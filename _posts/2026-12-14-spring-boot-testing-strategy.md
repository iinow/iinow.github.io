---
layout: post
title: "Spring Boot 테스트 실무 전략 — Testcontainers, 컨텍스트 캐싱, @MockitoBean, 비동기 검증까지"
summary: "테스트가 느리고 가끔 터지는 이유는 대개 코드가 아니라 컨텍스트와 컨테이너의 수명입니다. Spring Boot 4.0 테스트 변경점, 32개 LRU 캐시, @MockitoBean 함정, Testcontainers 생명주기, @Transactional 롤백의 한계를 짚습니다."
image: /img/og/spring-boot-testing-strategy.png
image_alt: "Spring Boot 테스트 실무 전략 — Testcontainers, 컨텍스트 캐싱, @MockitoBean, 비동기 검증까지"
category: 개발
lang: ko
ref: spring-boot-testing-strategy
---

<dl class="facts">
  <div><dt>캐시 기본</dt><dd>32개</dd></div>
  <div><dt>컨테이너</dt><dd class="long">Spring 빈</dd></div>
  <div><dt>모킹</dt><dd class="long">@MockitoBean</dd></div>
  <div><dt>비동기 대기</dt><dd class="long">Awaitility</dd></div>
</dl>

## “테스트는 4분인데, 코드는 그대로였다”

CI에서 테스트가 12분 걸린다고 합시다. 코드는 한 줄 고쳤는데, 로그를 보면 `Started OrderApiIT in 18.4 seconds`가 여섯 번 찍혀 있습니다. 스프링 컨텍스트를 여섯 번 띄운 것입니다. 다른 날에는 같은 커밋이 통과했다가 다음 날 실패합니다. 에러 메시지는 `Connection refused`이고, 원인은 두 클래스 전에 끝난 PostgreSQL 컨테이너입니다.

테스트 코드 자체는 맞습니다. **틀린 것은 수명(lifecycle)입니다.** 스프링의 컨텍스트 캐시는 프로세스가 끝날 때까지 살아 있고, Testcontainers의 JUnit 확장은 클래스가 끝나면 컨테이너를 내립니다. 두 수명이 어긋나는 순간, 조용히 느려지고 가끔 터집니다.

이 글은 Spring Boot 4.0 기준으로 실무에서 실제로 막히는 지점을 여섯 개로 정리합니다.

1. **단위 테스트에서 `@Mock`이 안 채워졌습니다.** 4.0에서 `MockitoTestExecutionListener`가 사라졌습니다.
2. **같은 설정인데 컨텍스트가 계속 새로 뜹니다.** 캐시 키에 필드 이름과 컨테이너 설정이 들어갑니다.
3. **`@MockBean`이 컴파일되지 않습니다.** 4.0에서 제거됐고, 대체재는 위치를 가립니다.
4. **첫 테스트 클래스만 통과합니다.** 정적 `@Container`와 컨텍스트 캐시가 만나는 지점입니다.
5. **`@Transactional` 테스트인데 데이터가 남습니다.** 롤백은 같은 스레드의 트랜잭션에만 닿습니다.
6. **`Thread.sleep(3000)`이 CI에서만 깨집니다.** 비동기 검증은 시간이 아니라 조건을 기다려야 합니다.

## 1. 테스트 피라미드와 Spring Boot 4.0의 변경점

### 1.1 단위 테스트는 프레임워크 밖에서 돈다

가장 빠른 테스트는 스프링을 띄우지 않습니다. `@ExtendWith(MockitoExtension.class)`만 붙이면 컨텍스트도, 컨테이너도, 포트도 필요 없습니다.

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

**Spring Boot 4.0에서 달라진 점이 여기 있습니다.** 3.4에서 deprecated 됐던 `MockitoTestExecutionListener`가 4.0에서 제거됐습니다. 이 리스너는 `@SpringBootTest` 안에서 `@Mock`·`@Captor` 필드를 조용히 채워 주던 장치였습니다. 그래서 3.x에서 잘 돌던 테스트가 4.0에서 `@Captor`가 `null`이 되는 식으로 깨집니다. Spring Boot 마이그레이션 가이드의 표현은 이렇습니다.

> The `MockitoTestExecutionListener` deprecated in Spring Boot 3.4 has been removed in this release. This might catch a few users out since the listener was only indirectly used and so deprecation warnings were easy to miss.
> If you find your `@Mock` or `@Captor` annotated fields aren't working as expected, you should use `MockitoExtension` from Mockito itself.

즉 `@SpringBootTest`에 `@Mock`을 얹어 쓰던 습관은 이제 `@ExtendWith(MockitoExtension.class)`를 명시해야 합니다. 반대로 `@MockitoBean`은 스프링이 직접 처리하므로 `MockitoExtension`과 무관합니다. 헷갈리기 쉬운 지점이라 표로 정리하면 다음과 같습니다.

| 쓰는 것 | 누가 채우나 | 4.0에서 |
|---|---|---|
| `@Mock`, `@Captor`, `@InjectMocks` | Mockito의 `MockitoExtension` | `@ExtendWith(MockitoExtension.class)` 필수 |
| `@MockitoBean`, `@MockitoSpyBean` | Spring TestContext (bean override) | 그대로 동작 |

### 1.2 슬라이스와 통합 테스트의 경계

`@WebMvcTest`와 `@DataJpaTest`는 “애플리케이션의 한 조각만” 띄웁니다. 컨트롤러의 직렬화·검증·예외 매핑은 `@WebMvcTest`로, 쿼리와 매핑은 `@DataJpaTest`로 충분한 경우가 많습니다.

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

`@DataJpaTest`는 기본이 `@Transactional`이고, 끝나면 롤백합니다. 임베디드 DB로 갈아 끼우는 것도 기본 동작입니다(자바독: “They also use an embedded in-memory database (replacing any explicit or usually auto-configured DataSource)”). 이 기본값이 편한 만큼 5절의 함정을 함께 데려옵니다.

그리고 여기서 자주 하는 오해가 하나 있습니다. “`@SpringBootTest`면 MockMvc도 되고 `TestRestTemplate`도 되지 않나?” — **4.0부터 아닙니다.** 마이그레이션 가이드는 이렇게 못 박습니다.

> Using the `@SpringBootTest` annotation will no longer provide any MockMVC support. If you want to use MockMVC in your tests you should now add an `@AutoConfigureMockMvc` annotation to the test class.

`WebTestClient`·`TestRestTemplate`도 같은 방식으로 빠졌습니다. 4.0에서는 `@AutoConfigureWebTestClient`, `@AutoConfigureTestRestTemplate`, 그리고 새로 들어온 `RestTestClient`용 `@AutoConfigureRestTestClient`를 직접 붙여야 합니다. `TestRestTemplate`은 패키지도 `org.springframework.boot.resttestclient.TestRestTemplate`로 옮겨 갔고 `spring-boot-resttestclient` 의존성이 따로 필요합니다. 업그레이드 후 “주입할 빈이 없다”는 에러의 절반은 이 변경입니다.

### 1.3 모듈화가 바꾼 테스트 의존성과 패키지

Spring Boot 4.0은 `spring-boot-autoconfigure` 하나에 몰려 있던 자동 구성을 기술별 모듈로 쪼갰고, `spring-boot-test-autoconfigure`도 같이 쪼갰습니다. 그래서 **모든 스타터에 대응하는 `-test` 스타터**가 생겼습니다.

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

패키지도 함께 움직였습니다. 3.x에서 익숙하던 import는 4.0에서 컴파일되지 않습니다.

| 애노테이션 | 3.x 패키지 | 4.0 패키지 |
|---|---|---|
| `@WebMvcTest`, `@AutoConfigureMockMvc` | `org.springframework.boot.test.autoconfigure.web.servlet` | `org.springframework.boot.webmvc.test.autoconfigure` |
| `@DataJpaTest` | `org.springframework.boot.test.autoconfigure.orm.jpa` | `org.springframework.boot.data.jpa.test.autoconfigure` |

테스트 런타임의 기본도 바뀌었습니다. 4.0은 JUnit Jupiter **6.0.1**을 관리합니다(JUnit 6 GA는 2025년 9월). JUnit 5에서 6으로의 전환은 deprecated API 정리 수준이라 대개 그대로 컴파일되지만, `@SpringBootTest`가 이미 `@ExtendWith(SpringExtension.class)`를 메타 애노테이션으로 갖고 있다는 점은 그대로입니다(공식 문서: “If you are using JUnit 6, there is no need to add the equivalent `@ExtendWith(SpringExtension.class)`”). 같이 올라온 버전은 Mockito 5.20.0, AssertJ 3.27.6, Awaitility 4.3.0입니다.

```mermaid
flowchart TB
  Q["무엇을 검증하는가"] --> U{"스프링 없이<br/>계산·분기만인가"}
  U -->|"예"| UNIT["단위 테스트<br/>MockitoExtension"]
  U -->|"아니오"| W{"HTTP 경계<br/>직렬화·검증인가"}
  W -->|"예"| MVC["@WebMvcTest<br/>컨트롤러 슬라이스"]
  W -->|"아니오"| D{"DB 기능<br/>JSONB·잠금·인덱스"}
  D -->|"아니오"| JPA["@DataJpaTest<br/>임베디드 또는 컨테이너"]
  D -->|"예"| IT["@SpringBootTest<br/>+ Testcontainers"]
```

## 2. TestContext 캐싱 — 캐시 키와 32개 LRU

### 2.1 키가 같아야 재사용한다

스프링은 테스트 클래스마다 컨텍스트를 새로 만들지 않습니다. `MergedContextConfiguration`을 키로 `static` 캐시에서 찾고, 있으면 그대로 씁니다. 공식 문서가 나열하는 키 구성 요소는 다음과 같습니다.

- `locations`, `classes`, `contextInitializerClasses` (`@ContextConfiguration`)
- `contextCustomizers` — **`@DynamicPropertySource` 메서드, `@MockitoBean`·`@MockitoSpyBean`·`@TestBean` 같은 빈 오버라이드**, 그리고 Spring Boot 테스트 지원의 여러 기능
- `contextLoader`, `parent`
- `activeProfiles`
- `propertySourceDescriptors`, `propertySourceProperties` (`@TestPropertySource`)
- `resourceBasePath` (`@WebAppConfiguration`)

여기서 실무적으로 중요한 것은 목록의 세 번째 줄입니다. **모킹 설정이 캐시 키에 들어갑니다.** “같은 `@SpringBootTest`인데 왜 컨텍스트가 두 번 뜨지?”의 답은 대개 `@MockitoBean` 필드 이름이 다르거나, `@DynamicPropertySource`가 매번 다른 값을 넣기 때문입니다. 로그에 `Spring TestContext ... could not find cached context`가 찍히면 키가 갈라진 것입니다.

### 2.2 32개에서 LRU로 밀려난다

캐시 크기는 기본 **32개**이고, 넘으면 가장 오래 쓰지 않은 컨텍스트를 닫고 내보냅니다.

> The size of the context cache is bounded with a default maximum size of 32. Whenever the maximum size is reached, a least recently used (LRU) eviction policy is used to evict and close stale contexts.

작은 서비스에서는 32개가 넘칠 일이 드물지만, 언어·프로파일·모킹 조합이 늘어나는 모노레포에서는 쉽게 도달합니다. 그때부터는 앞에서 쓴 컨텍스트가 다시 로드되면서 전체 시간이 계단식으로 늘어납니다. 개수를 확인하는 방법은 두 가지입니다.

```properties
# 캐시 히트/미스와 현재 크기를 DEBUG로 본다
logging.level.org.springframework.test.context.cache=DEBUG
```

```shell
# 넘친다면 늘린다 (기본 32)
./gradlew test -Dspring.test.context.cache.maxSize=64
```

숫자를 늘리는 것은 증상 완화입니다. 근본은 키를 통일하는 쪽입니다. 프로파일을 테스트마다 다르게 쓰거나, `@MockitoBean` 필드 이름을 클래스마다 다르게 짓는 습관을 먼저 정리하세요.

```mermaid
flowchart TB
  T["테스트 클래스"] --> K["캐시 키<br/>MergedContextConfiguration"]
  K --> K1["classes · locations"]
  K --> K2["activeProfiles · @TestPropertySource"]
  K --> K3["contextCustomizers<br/>@DynamicPropertySource<br/>@MockitoBean · @ServiceConnection"]
  K1 --> H{"같은 키가<br/>캐시에 있는가"}
  K2 --> H
  K3 --> H
  H -->|"있음"| HIT["컨텍스트 재사용"]
  H -->|"없음"| MISS["새로 로드"]
  MISS --> PUT["캐시에 저장"]
  PUT --> LRU{"32개 초과"}
  LRU -->|"예"| EV["LRU 축출 + close"]
  LRU -->|"아니오"| NEXT["다음 테스트"]
  HIT --> NEXT
  EV --> NEXT
```

### 2.3 `@DirtiesContext`는 병렬 실행과 같이 쓰지 않는다

`@DirtiesContext`는 “이 컨텍스트는 오염됐으니 닫고 다시 만들어라”입니다. 한 클래스에서만 쓸 때는 정확한 도구지만, 병렬 실행에서는 위험합니다. 한 스레드가 캐시에서 컨텍스트를 빼고 닫는 동안 다른 스레드가 같은 컨텍스트를 쓰고 있을 수 있습니다. 공식 문서도 이 조합을 권하지 않고, 증상까지 적어 두었습니다.

> Do not run tests in parallel if the tests: Use Spring Framework's `@DirtiesContext` support. Use Spring Framework's `@MockitoBean` or `@MockitoSpyBean` support.
> If parallel test execution fails with an exception stating that the `ApplicationContext` for the current test is no longer active, this typically means that the `ApplicationContext` was removed from the `ContextCache` in a different thread.

즉 병렬 실행에서 `@DirtiesContext`나 빈 오버라이드를 쓰면, 실패가 코드가 아니라 캐시 경합에서 나옵니다. 병렬 실행을 켜려면 이 두 가지를 먼저 걷어내고, 상태를 바꾸는 테스트(DB·브로커·파일)를 별도 실행 그룹으로 빼야 합니다.

### 2.4 포크가 캐시를 지운다

캐시는 `static` 변수입니다. JVM이 바뀌면 사라집니다. 문서의 표현대로 “if tests run in separate processes, the static cache is cleared between each test execution, which effectively disables the caching mechanism.”

- Maven Surefire의 `forkMode=always`/`pertest`는 클래스마다 JVM을 새로 띄웁니다. 캐시가 매번 비워집니다.
- Gradle의 `forkEvery`도 같은 효과입니다. 메모리 누수 회피용으로 넣어 둔 값이 테스트 시간을 두 배로 만들 수 있습니다.

```groovy
test {
    // 기본값(0)은 한 JVM에서 전부 실행한다. 값을 주면 그만큼 캐시가 초기화된다.
    // forkEvery = 200
    maxParallelForks = 2
}
```

## 3. `@MockBean`은 없다 — `@MockitoBean`과 `@MockitoSpyBean`

### 3.1 조용히 무시되는 위치

3.4에서 deprecated, 4.0에서 제거됐습니다. 대체재는 스프링 프레임워크의 애노테이션입니다.

```java
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
```

마이그레이션이 기계적인 경우가 대부분이지만, 한 곳에서 조용히 실패합니다. **`@Configuration`·`@TestConfiguration` 클래스 안의 `@MockitoBean`은 처리되지 않습니다.** 컴파일도 되고, 기동도 되고, 경고도 없습니다. 그냥 진짜 빈이 주입됩니다.

```java
@TestConfiguration
class SharedMocks {
    @MockitoBean PaymentClient paymentClient;   // 무시된다
}
```

`@MockBean` 시절에는 `@TestConfiguration`이 `@Component` 메타 애노테이션이라 이 방식이 통했습니다. 새 애노테이션은 “테스트 클래스에 붙은 것”만 처리합니다. 공식 문서가 허용하는 위치는 테스트 클래스(또는 상위 클래스)의 비정적 필드, `@Nested` 바깥 클래스의 필드, 생성자 파라미터, 그리고 테스트 클래스의 타입 레벨입니다. 공유하고 싶다면 설정 클래스가 아니라 **메타 애노테이션**으로 만드세요.

```java
@Target(ElementType.TYPE)
@Retention(RetentionPolicy.RUNTIME)
@MockitoBean(types = {PaymentClient.class, NotificationSender.class})
public @interface SharedMocks {
}
```

### 3.2 필드 이름이 캐시 키다

같은 빈을 여러 테스트 클래스에서 모킹할 때 필드 이름이 다르면 컨텍스트가 쪼개집니다. 프레임워크 문서가 직접 경고합니다.

> Qualifiers, including the name of a field, are used to determine if a separate `ApplicationContext` needs to be created. If you are using this feature to mock or spy the same bean in several test classes, make sure to name the fields consistently to avoid creating unnecessary contexts.

`@MockitoBean OrderService orderService;`와 `@MockitoBean OrderService service;`는 서로 다른 키입니다. 팀 규칙으로 “모킹 필드는 빈 이름과 동일하게”를 정해 두면 이 문제가 사라집니다. 여러 후보 빈이 있을 때는 `@Qualifier`를 붙이거나 `@MockitoBean("ps1")`처럼 이름을 직접 지정합니다.

### 3.3 `REPLACE`와 `WRAP` — 프록시를 남길 것인가

두 애노테이션은 빈을 대체하는 방식이 다릅니다.

| | 전략 | AOP 프록시 | 쓰는 때 |
|---|---|---|---|
| `@MockitoBean` | `REPLACE_OR_CREATE` → `enforceOverride = true`면 `REPLACE` | 없음(우회) | 협력 객체를 완전히 가짜로 |
| `@MockitoSpyBean` | `WRAP` | 유지(프록시가 스파이를 감쌈) | 실제 동작에 일부만 끼워 넣기 |

`enforceOverride = true`의 결과는 문서에 이렇게 적혀 있습니다. “Because this strategy replaces the bean directly, bypassing the container's normal bean post-processing, the resulting mock is a bare object: it is never wrapped in a Spring AOP proxy, even if the original bean would have been — for example, due to `@Transactional`, `@Cacheable`, or `@Retryable`.”

이 차이가 실무에서 문제가 되는 순간은 명확합니다. `@Transactional`이 걸린 서비스에 `@MockitoSpyBean`을 붙이고 `verify()`를 하면, 스프링이 만든 프록시가 아니라 프록시 **안쪽**의 스파이를 검증해야 합니다. 반대로 `enforceOverride = true`로 모킹하면 트랜잭션·캐시·재시도가 전부 사라집니다. “모킹했더니 트랜잭션이 안 걸린다”는 대개 이 동작입니다.

스프링 프레임워크 7에서는 오버라이드 대상이 넓어졌습니다. 예전에는 싱글톤 빈만 오버라이드할 수 있었고 prototype·scoped 빈은 `IllegalStateException`이 났는데, 7부터는 오버라이드가 가능합니다. 대신 해당 빈 정의가 `singleton`으로 바뀝니다. scoped proxy(`@Scope(proxyMode = TARGET_CLASS)`)에 `@MockitoSpyBean`을 쓰는 것은 여전히 예외입니다.

## 4. Testcontainers — 컨테이너를 Spring 빈으로

### 4.1 클래스가 끝나면 컨테이너가 멈춘다

`@Testcontainers` + 정적 `@Container`는 가장 널리 쓰이는 형태입니다. 문제는 수명입니다. Testcontainers의 JUnit 확장은 **테스트 클래스가 끝나면 컨테이너를 정지**합니다. 스프링은 그 컨텍스트를 캐시에 남겨 다음 클래스에 재사용합니다. 결과는 “첫 클래스는 통과, 두 번째부터 `Connection refused`”입니다. Spring Boot 문서가 이 함정을 명시적으로 경고합니다.

> When using the JUnit extension, container instances are stopped after the test class has run (for static fields) or after each test method (for non-static fields). This can cause issues when used with Spring Boot tests, as Spring's TestContext Framework may cache the `ApplicationContext` beyond that point and reuse it for another test class or method with the same configuration. If the cached application context contains beans that depend on a container that has already been stopped, later tests or bean destruction callbacks may fail.

```mermaid
sequenceDiagram
  participant A as 테스트 클래스 A
  participant E as Testcontainers 확장
  participant C as 컨텍스트 캐시
  participant B as 테스트 클래스 B
  A->>E: 정적 Container 필드 시작
  A->>C: 컨텍스트 로드 (URL = 컨테이너 포트)
  A->>E: 클래스 종료 → 컨테이너 stop
  Note over C: 캐시에는 컨텍스트가 남아 있음
  B->>C: 같은 설정으로 조회 → 재사용
  B->>C: 커넥션 획득 시도
  C-->>B: Connection refused
```

### 4.2 해법 1 — 컨테이너를 빈으로 등록한다

가장 권장되는 방식은 컨테이너를 스프링 빈으로 만들어 수명을 컨텍스트에 묶는 것입니다. 그러면 컨테이너는 다른 모든 빈보다 먼저 시작하고, 다른 모든 빈이 종료된 뒤에 멈춥니다(문서: “Container beans are created and started before all other beans. Container beans are stopped after the destruction of all other beans.”).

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

`GenericContainer`에는 `name`이 필요합니다. `@Bean` 메서드에서는 이미지 이름을 얻기 위해 메서드를 호출하지 않기 때문입니다(문서: “Spring Boot won't call the bean method to get the Docker image name, because this would cause eager initialization issues”). 타입 있는 컨테이너는 반환 타입으로 서비스를 알아내지만, `GenericContainer`는 이름이 없으면 어떤 `ConnectionDetails`를 만들지 알 수 없습니다. Redis는 공식 모듈이 없어 이 형태를 씁니다. `withExposedPorts(6379)`도 빠뜨리면 안 됩니다.

정적 필드를 인터페이스에 모아 두는 팀이라면 `@ImportTestcontainers`로 같은 효과를 냅니다.

```java
@SpringBootTest
@ImportTestcontainers(PostgresContainers.class)
class OrderRepositoryIT { /* ... */ }
```

### 4.3 해법 2 — 싱글톤 컨테이너

컨테이너를 빈으로 만들기 싫다면, JUnit 확장을 아예 쓰지 않는 방법이 있습니다. `static` 블록에서 한 번 시작하고 `@Container`·`@Testcontainers`를 붙이지 않습니다. 컨테이너는 JVM이 끝날 때 Ryuk가 정리합니다.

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

이 패턴에서도 `@ServiceConnection`을 쓰고 싶다면 `@DynamicPropertySource` 대신 정적 필드에 애노테이션을 붙이면 됩니다. 다만 이 경우 포트가 컨텍스트 로드 시점에 고정되므로, 병렬로 여러 컨텍스트를 띄우는 구성에서는 4.2의 빈 방식이 더 안전합니다.

### 4.4 Testcontainers 2.x의 좌표와 패키지

Boot 4.0은 Testcontainers **2.0.2**를 관리합니다(4.2.0은 2.0.5). 1.x에서 올라오면 좌표가 바뀌어 빌드가 먼저 깨집니다.

| 1.x | 2.x |
|---|---|
| `org.testcontainers:postgresql` | `org.testcontainers:testcontainers-postgresql` |
| `org.testcontainers:junit-jupiter` | `org.testcontainers:testcontainers-junit-jupiter` |
| `org.testcontainers.containers.PostgreSQLContainer` | `org.testcontainers.postgresql.PostgreSQLContainer` |

2.0 릴리스 노트가 정리한 변경은 세 가지입니다. 모든 모듈에 `testcontainers-` 접두사가 붙었고, 컨테이너 클래스가 모듈별 패키지로 옮겨 갔고, JUnit 4 지원이 제거됐습니다. 덤으로 `PostgreSQLContainer<T>`의 자기 참조 제네릭이 사라져 `PostgreSQLContainer`로 씁니다. import만 고치면 컴파일이 안 되는 이유가 이것입니다.

### 4.5 `withReuse`는 로컬 전용이다

컨테이너 시작이 느려서 reuse를 켜고 싶어집니다. 공식 문서는 실험 기능이라고 못 박습니다. “Reusable Containers is still an experimental feature and the behavior can change. Those containers won't stop after all tests are finished.” 그리고 CI에는 쓰지 말라고 합니다(“Reusable containers are not suited for CI usage”). 켜려면 `~/.testcontainers.properties`에 `testcontainers.reuse.enable=true`를 넣고 `withReuse(true)`를 붙입니다. 데이터가 남아 테스트끼리 간섭하고, Ryuk가 정리하지 않습니다. 로컬에서 `bootTestRun`으로 개발할 때만 쓰고, 자동 테스트에는 쓰지 않는 편이 좋습니다.

## 5. H2와 `@Transactional`이 감추는 것

### 5.1 `MODE=PostgreSQL`은 이름만 비슷하다

로컬에서는 H2로 돌리고 운영은 PostgreSQL인 구성이 아직도 많습니다. `MODE=PostgreSQL`은 문법 몇 개를 흉내 낼 뿐, 동작은 다릅니다.

- **JSONB**: H2는 `JSONB`라는 타입 이름을 자기 JSON 타입에 매핑합니다. `@>`, `->>`, `jsonb_path_ops` 같은 연산자·인덱스는 없습니다.
- **부분 인덱스**: `CREATE INDEX ... WHERE`는 지원하지 않습니다. “활성 주문은 사용자당 하나” 같은 제약을 운영에서만 갖게 됩니다(h2database 이슈 #2054는 2019년에 열린 채 열려 있습니다).
- **잠금·격리**: `FOR UPDATE` 계열의 대기 의미와 격리 수준이 PostgreSQL과 같지 않아, 큐·선점 로직을 검증할 수 없습니다.
- **마이그레이션**: PostgreSQL용 Flyway 스크립트가 H2에서 돌지 않아, 테스트는 Hibernate가 만든 스키마로 돌고 실제 마이그레이션은 검증되지 않습니다.

`MODE=PostgreSQL`은 단위에 가까운 `@DataJpaTest`에는 충분할 수 있습니다. 하지만 JSONB·부분 인덱스·`SKIP LOCKED`·격리 수준이 주제인 테스트라면, 그 테스트는 H2에서 통과해도 아무것도 보증하지 않습니다. 4절의 컨테이너를 쓰세요.

### 5.2 `@Transactional` 롤백이 닿지 않는 곳

테스트에 `@Transactional`을 붙이면 끝나고 롤백되니 편합니다. 하지만 그 트랜잭션은 **테스트 스레드의 트랜잭션**입니다. Spring Boot 문서가 정확히 적어 두었습니다.

> If your test is `@Transactional`, it rolls back the transaction at the end of each test method by default. However, as using this arrangement with either `RANDOM_PORT` or `DEFINED_PORT` implicitly provides a real servlet environment, the HTTP client and server run in separate threads and, thus, in separate transactions. Any transaction initiated on the server does not roll back in this case.

같은 이유로 다음이 전부 어긋납니다.

| 상황 | 왜 어긋나는가 | 결과 |
|---|---|---|
| `RANDOM_PORT` HTTP 요청 | 서버가 다른 스레드·다른 커넥션 | 커밋된 데이터가 남는다 |
| `@Async`, Kafka 컨슈머 | 별도 스레드 | 테스트 트랜잭션의 미커밋 데이터가 안 보인다 |
| `AFTER_COMMIT` 리스너 | 커밋이 없으니 이벤트가 안 뜬다 | 리스너 검증이 조용히 0건 |
| `REQUIRES_NEW` | 새 트랜잭션이 실제로 커밋 | 테스트 롤백이 되돌리지 못한다 |

추가로, `@Transactional` 테스트는 지연 로딩과 flush를 숨깁니다. 테스트 트랜잭션이 계속 열려 있으니 지연 로딩이 항상 성공하고, 커밋 시점에 터질 제약 위반을 놓칩니다. 운영에서 열린 세션(OSIV)과 같은 착시입니다. 이 주제는 [Spring @Transactional 실무 함정](/posts/spring-transactional-pitfalls/)에서 더 깊게 다뤘습니다.

### 5.3 그래서 무엇으로 격리하는가

통합 테스트에서 트랜잭션 롤백을 포기했다면, 대신 데이터를 지워야 합니다. 선택지는 세 가지입니다.

```java
// 1) 매 테스트 전에 TRUNCATE — 빠르고 확실하다. FK는 CASCADE로 정리.
@BeforeEach
void clean() {
    jdbc.execute("TRUNCATE TABLE order_item, orders RESTART IDENTITY CASCADE");
}
```

```java
// 2) @Sql로 스크립트를 실행한다. 초기 데이터와 정리를 한곳에서 관리할 때.
@Sql(statements = "TRUNCATE TABLE orders RESTART IDENTITY CASCADE",
     executionPhase = Sql.ExecutionPhase.BEFORE_TEST_METHOD)
class OrderApiIT { /* ... */ }
```

3) 테스트 클래스마다 컨텍스트를 분리해 DB를 따로 쓰는 방법도 있습니다. 다만 캐시 키가 갈라져 컨텍스트를 계속 새로 띄우므로, 정말 필요한 곳에만 쓰세요. 정리 순서와 FK 의존성은 스키마가 바뀔 때마다 같이 바뀌므로, 테이블 목록을 하드코딩하기보다 `information_schema`에서 읽어 만드는 편이 안전합니다.

## 6. 비동기·메시징 — 시간이 아니라 조건을 기다린다

### 6.1 `Thread.sleep`이 CI에서만 깨지는 이유

로컬에서는 3초면 끝나는 비동기 처리가 CI에서는 4초가 걸립니다. 반대로 대부분의 실행에서는 0.2초 만에 끝나는데 매번 3초를 버립니다. 더 나쁜 경우는 “느린 대신 통과”입니다. 컨슈머가 아직 처리하지 않았는데 assert가 먼저 돌아 실패하거나, 반대로 이전 테스트의 데이터를 읽어 통과합니다. 시간을 기다리는 테스트는 **빠르지도, 안정적이지도 않습니다.**

### 6.2 Awaitility 기본형

Boot 4.0은 Awaitility 4.3.0을 관리합니다. 조건이 참이 될 때까지 짧은 간격으로 다시 확인하고, 시간이 넘으면 마지막 실패를 그대로 보여 줍니다.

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

`untilAsserted`를 쓰면 실패 메시지에 마지막 AssertJ 실패가 그대로 남습니다. `until(() -> ...)`로 boolean만 기다리면 왜 실패했는지 알 수 없습니다. 폴링 간격은 기본 100ms지만, 브로커를 거치는 테스트라면 200~500ms로 늘려 불필요한 호출을 줄이는 편이 좋습니다.

### 6.3 무엇을 기다릴지 정한다

- **상태를 기다린다.** “이벤트가 발행됐다”보다 “출고 레코드가 생겼다”가 낫습니다. 구현을 바꿔도 테스트가 살아남습니다.
- **호출을 기다린다.** 외부 시스템이라면 `Mockito.verify(timeout(5000)).send(...)`로도 충분합니다. 다만 이 경우 스레드 경계를 넘는지 확인해야 합니다.
- **실패를 기다린다.** 재시도·DLQ 테스트는 “언젠가 DLT에 들어간다”를 기다립니다. [Kafka 컨슈머 재시도와 DLQ 실무 설계](/posts/kafka-consumer-retry-dlq-design/)의 설정값(재시도 10회, `FixedBackOff(0L, 9)`)이라면 최대 대기 시간을 그에 맞춰 잡아야 합니다.
- **타임아웃을 짧게 유지한다.** `atMost`가 30초인 테스트는 실패했을 때 30초를 버립니다. 정상 경로가 100ms라면 2~5초면 충분합니다.

### 6.4 통합 테스트 체크리스트

- [ ] 컨텍스트가 몇 번 로드됐는지 `org.springframework.test.context.cache` DEBUG로 확인했는가.
- [ ] `@MockitoBean` 필드 이름이 클래스마다 다른가.
- [ ] `@Configuration` 안에 `@MockitoBean`을 두지 않았는가.
- [ ] 컨테이너를 정적 `@Container`로 두고 컨텍스트를 공유하고 있지 않은가.
- [ ] `@SpringBootTest`에 `@AutoConfigureMockMvc`·`@AutoConfigureRestTestClient`를 붙였는가.
- [ ] `@Transactional` 테스트가 `RANDOM_PORT`·`@Async`·`AFTER_COMMIT`을 검증하고 있지 않은가.
- [ ] H2에서 통과하는 테스트가 PostgreSQL 기능(JSONB·부분 인덱스·잠금)을 검증한다고 착각하고 있지 않은가.
- [ ] 비동기 검증이 `Thread.sleep`이 아니라 조건 대기인가.
- [ ] 테스트 데이터가 실행 순서에 의존하지 않는가(병렬 실행에서도 통과하는가).

## 마무리

테스트 전략은 도구 선택이 아니라 **수명 설계**입니다. 컨텍스트는 프로세스만큼 살고, 컨테이너는 컨텍스트만큼 살아야 하며, 트랜잭션은 스레드를 넘지 않습니다. 이 세 문장이 1~5절의 거의 모든 함정을 설명합니다. 6절의 Awaitility는 그 위에서 “언제 끝났다고 볼 것인가”를 코드로 적는 일입니다.

우선순위를 정하면 이렇습니다. 먼저 단위 테스트를 늘려 컨텍스트가 필요 없는 검증을 밖으로 빼고, 슬라이스 테스트로 경계를 덮고, 통합 테스트는 컨테이너를 빈으로 두고 몇 개만 유지하세요. 그다음 CI 시간을 재고, 캐시 로그로 컨텍스트 개수를 세고, 실패한 테스트의 타임아웃을 줄이세요. 숫자가 안 움직이면 애노테이션이 아니라 수명이 틀린 것입니다.

관련해서 [JPA N+1과 페치 전략](/posts/jpa-n-plus-one-and-fetch-strategy/), [Spring @Transactional 실무 함정](/posts/spring-transactional-pitfalls/), [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/), [Kafka 컨슈머 재시도와 DLQ](/posts/kafka-consumer-retry-dlq-design/), [Spring Boot Docker 이미지 최적화](/posts/spring-boot-docker-image-optimization/)를 같이 보면 테스트가 검증해야 할 운영 쪽 절반이 정리됩니다.
