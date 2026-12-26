---
layout: post
title: "Spring Modulith 2.2 실무 설계 — 모듈 경계 검증, Event Publication Registry, Flyway·Outbox까지"
summary: "Spring Modulith 2.2의 리스너 트랜잭션 내부 완료 처리, ABANDONED 상태와 AbandonPolicy, Event Publication Registry 운영, 모듈별 Flyway와 Outbox 외부화, Scenario 테스트까지 실무 기준으로 정리합니다."
image: /img/og/spring-modulith-modular-monolith-design.png
image_alt: "Spring Modulith 2.2 실무 설계 — 모듈 경계 검증, Event Publication Registry, Flyway·Outbox까지"
category: 개발
lang: ko
ref: spring-modulith-modular-monolith-design
---

<dl class="facts">
  <div><dt>최신 버전</dt><dd class="long">2.2.0 <small>11-19</small></dd></div>
  <div><dt>완료 기본값</dt><dd class="long">in-listener</dd></div>
  <div><dt>신규 상태</dt><dd class="long">ABANDONED</dd></div>
  <div><dt>모듈 Flyway</dt><dd class="long">모듈별 테이블</dd></div>
</dl>

마이크로서비스를 쪼개는 이유는 대개 팀과 배포 단위인데, 그 대가로 트랜잭션 하나가 여러 서비스에 걸치고 이벤트 전달 보장을 직접 만들어야 합니다. 반대로 **모듈러 모놀리스**는 배포는 하나로 두고 경계는 코드 안에서 강제합니다. 문제는 "코드 안에서 강제"가 선언만으로는 되지 않는다는 점입니다. 패키지 하나 잘못 참조하는 순간 경계는 문서 속 규칙으로 전락합니다.

Spring Modulith는 이 경계를 **검증 가능한 구조**로 만듭니다. 모듈 간 호출은 공개 API나 이벤트로만, 내부 패키지 참조는 ArchUnit 규칙으로 차단, 모듈 간 이벤트 전달은 Event Publication Registry(EPR)가 같은 트랜잭션에 기록해 유실을 막습니다. **2.2.0**은 2026-11-19에 GA(같은 날 2.1.3, 2.0.10 패치)됐고 Spring Boot **4.2.0**·Spring Framework **7.1**을 기준으로 빌드됩니다. 이번 릴리스의 중심은 화려한 신기능보다 **기본 동작의 정합성**입니다 — 이벤트 완료 처리가 리스너 트랜잭션 안으로 들어와 "리스너는 커밋됐는데 완료 표시만 실패"하는 창을 없앴고, 재제출해도 소용없는 실패를 `ABANDONED`로 구분하기 시작했습니다.

이 글은 2.2를 새로 쓰거나 2.1에서 올리는 백엔드 팀을 기준으로, 경계 설계 → 강제 수단 → 이벤트 저장소 운영 → 모듈별 마이그레이션 → 외부화·Outbox → 테스트·운영 체크리스트 순서로 정리합니다. Outbox 패턴 자체의 SQL 설계는 [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)에서 이미 다뤘으니, 여기서는 **Spring Modulith가 대신 만들어 주는 부분과 직접 채워야 하는 부분**을 구분하는 데 집중합니다.

1. 모듈러 모놀리스의 조건 — 2.0 → 2.2 변화 지도
2. 모듈 경계 설계 — 패키지 규칙, `NamedInterface`, `allowedDependencies`
3. 경계의 강제 — `verify()`, 기동 검증, 문서화, 관측
4. 이벤트로 연결하기 — Event Publication Registry 실무와 2.2의 완료 시점·`AbandonPolicy`
5. 모듈별 Flyway 마이그레이션과 이벤트 외부화·Outbox
6. 테스트 전략·운영·장애 대응·체크리스트 12항목

## 1. 모듈러 모놀리스의 조건 — 2.0 → 2.2 변화 지도

### 1.1 무엇을 강제하느냐

Spring Modulith가 강제하는 것은 세 가지입니다.

- **구조** — 애플리케이션 모듈의 의존 그래프에 순환이 없고, 다른 모듈의 내부 패키지를 참조하지 않으며, 선언한 상대에게만 의존합니다.
- **연결** — 모듈 사이의 느슨한 결합은 도메인 이벤트로 하고, 트랜잭션 커밋과 이벤트 전달 사이의 간극은 EPR 테이블이 메웁니다.
- **수명주기** — 스키마 마이그레이션, 초기화 순서, 테스트 부트스트랩이 모듈 의존 순서를 따릅니다.

이 세 가지 중 어느 하나라도 손으로 관리하면 프로젝트가 커질수록 어긋납니다. 2.x의 각 릴리스도 이 세 축을 따라 왔습니다.

### 1.2 2.0 → 2.1 → 2.2

| 버전 (날짜) | 기준 | 핵심 변화 |
|---|---|---|
| **2.0.0** (2025-11-21) | Spring Boot 4.0 / Framework 7 | 이벤트 발행 생명주기 개편(`PUBLISHED`·`PROCESSING`·`FAILED`·`RESUBMITTED`, 시도 횟수), 모듈별 Flyway 마이그레이션, 기동 시 구조 검증, Jackson 3 직렬화 |
| **2.1.0** (2026-06-11) | Spring Boot 4.1 | 이벤트 외부화 **outbox 모드**(Namastack·JobRunr), `@ModuleSlicing`으로 Boot 슬라이스 테스트와 결합, `PublishedEvents`·`Scenario`가 모든 스레드 이벤트 감지, `registry-trigger-annotation`, JDBC 스키마 기본 생성 |
| **2.2.0** (2026-11-19) | Spring Boot 4.2 / Framework 7.1 | 완료 처리가 **리스너 트랜잭션 내부**가 기본(`in-listener`), `ABANDONED` 상태와 `AbandonPolicy`, `module :: **` 의존 선언, `NamedInterface` 타입 단위 등록, `EventResult.notToArrive()`, `Moments` 초·시 단위, 테스트에서 `Moments` 스케줄링 자동 비활성 |

2.2의 기능 목록은 짧지만 **업그레이드 시 동작이 조용히 바뀌는 항목**이 넷 있습니다. 공식 릴리스 노트와 Arconia의 OpenRewrite 마이그레이션 문서를 대조해 정리하면 다음과 같습니다.

- `spring.modulith.events.completion` 기본값이 `in-listener`가 됐습니다. 이전 동작(리스너 커밋 후 별도 트랜잭션으로 완료)으로 돌리려면 `in-interceptor`를 명시합니다.
- `spring.modulith.events.staleness` 아래 **0으로 둔 타임아웃이 있으면 기동에 실패**합니다. 설정을 빼면 그 상태는 모니터링 대상에서 빠집니다.
- 외부화 이벤트의 라우팅 대상·키 SpEL은 **원본 이벤트** 기준으로 평가됩니다(매핑된 페이로드가 아님).
- `Moments`를 쓰는 테스트에서 스케줄링이 자동으로 꺼집니다. 시간 기반 이벤트는 `TimeMachine`으로 시간을 밀 때만 발행됩니다.

또한 2.1에서 deprecated 된 `IncompleteEventPublications`가 `FailedEventPublications`로 대체되고, 커스텀 브로커 연동에 쓰던 `DelegatingEventExternalizer`가 제거됐습니다. 2.2.1 마일스톤은 이슈 두 건이 닫혀 있지만 2026-12-26 기준 Maven Central 최신 GA는 **2.2.0**입니다.

### 1.3 빌드 기준과 의존성

| 항목 | 2.2.0 기준 버전 |
|---|---|
| Spring Boot | `4.2.0` (2026-11-19, 패치 `4.2.1` 2026-12-18) |
| Spring Framework | `7.1` |
| ArchUnit | `1.5.1` |
| Micrometer Tracing | `1.8.0` |
| Namastack Outbox | `1.10.1` |
| JobRunr | `9.0.4` |
| Java | 25 LTS 권장 (Boot 4.2 최소 Java 17) |

Boot 4.2는 Flyway 12.11, Hibernate 7.4.15를 함께 올립니다. 모듈별 Flyway나 JDBC EPR을 쓰는 팀이라면 이 조합을 기준선으로 잡으면 됩니다.

### 1.4 한 장으로 보는 흐름

```mermaid
flowchart TB
  S["주문 서비스 @Transactional"] --> P["주문 저장 + OrderCompleted 발행"]
  P --> R["EPR: 리스너별 event_publication 행 insert<br/>PUBLISHED, 같은 트랜잭션"]
  R --> C["원본 트랜잭션 커밋"]
  C --> L["@ApplicationModuleListener 실행<br/>PROCESSING"]
  L --> T["리스너 트랜잭션<br/>재고·결제 후속 처리"]
  T --> D{"completion 설정"}
  D -->|"기본 in-listener"| M["커밋 직전 COMPLETED<br/>같은 트랜잭션"]
  D -->|"in-interceptor"| I["리스너 커밋 후<br/>별도 트랜잭션으로 COMPLETED"]
  M --> X["선택: outbox 외부화"]
  I --> X
  X --> B["Kafka·AMQP 브로커"]
  L -.->|"예외"| F["FAILED"]
  F -.->|"AbandonPolicy"| A["ABANDONED"]
```

### 1.5 이 글에서 먼저 정할 다섯 가지

1. 모듈을 어떤 기준으로 나누고, 무엇을 공개 API·`NamedInterface`로 둘 것인가(2장)
2. 경계를 어느 시점에 강제할 것인가 — 테스트만, 아니면 기동 시에도(3장)
3. EPR을 JDBC로 쓸지, 완료 모드(`update`/`delete`/`archive`)를 무엇으로 할지, `ABANDONED` 정책을 둘 것인가(4장)
4. 마이그레이션 파일의 소유권을 모듈별로 나눌 것인가, 외부로 나가는 이벤트를 어떤 Outbox로 보낼 것인가(5장)
5. 통합 테스트를 `Scenario`로 어디까지 검증할 것인가(6장)

## 2. 모듈 경계 설계 — 패키지 규칙, `NamedInterface`, `allowedDependencies`

### 2.1 패키지 규칙 세 단계

Spring Modulith의 모듈 탐지는 `@SpringBootApplication`이 있는 패키지의 **직속 하위 패키지**를 하나의 모듈로 봅니다. 복잡도에 따라 세 단계로 나뉩니다.

- **단순 모듈** — 하위 패키지가 없으면 모듈 패키지의 `public` 타입 전체가 API이고, `package-private` 타입은 다른 패키지에서 컴파일 자체가 안 됩니다.
- **고급 모듈** — 모듈 패키지 아래 하위 패키지를 두면 모듈의 **base package만 API**입니다. `internal` 등 나머지 하위 패키지는 다른 모듈에서 참조할 수 없습니다.
- **중첩 모듈** — 하위 패키지에 `@ApplicationModule`을 붙이면 그 자체가 별도 모듈이 됩니다. 중첩 모듈은 부모 모듈의 내부까지 접근할 수 있지만, 형제 모듈이나 외부 모듈은 `Inventory` 또는 부모가 노출한 타입만 쓸 수 있습니다.

기존 코드를 점진적으로 옮기는 중이라면 `@ApplicationModule(type = Type.OPEN)`으로 내부 참조를 허용할 수 있습니다. 다만 공식 문서도 "완전히 모듈화된 애플리케이션에서 열린 모듈은 패키지 구조 개선이 덜 됐다는 신호"라고 적어 둡니다.

### 2.2 배치 예시

```text
src/main/java/com/acme/shop
├─ ShopApplication.java
├─ order
│  ├─ OrderManagement.java          ← API (Spring bean)
│  ├─ OrderCompleted.java           ← 공개 이벤트
│  ├─ OrderRepository.java
│  └─ internal
│     └─ OrderPricing.java          ← 다른 모듈에서 참조 불가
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

### 2.3 `package-info.java`로 의존 선언하기

```java
// com/acme/shop/order/package-info.java
@org.springframework.modulith.ApplicationModule(
    displayName = "주문",
    allowedDependencies = { "inventory :: **", "payment :: spi", "shared" }
)
package com.acme.shop.order;
```

```java
// com/acme/shop/payment/spi/package-info.java
@org.springframework.modulith.NamedInterface("spi")
package com.acme.shop.payment.spi;
```

`allowedDependencies`를 **한 모듈이라도 선언하면** 그 모듈은 선언한 대상 외의 모듈 의존이 검증에서 거부됩니다. 선언하지 않은 모듈은 기본 규칙(공개 API만)만 적용됩니다. 모듈이 늘수록 하나씩 명시해 두는 편이 리뷰에서 의존 추가를 드러내는 데 유리합니다.

### 2.4 공개 범위와 의존 문법

| 선언 | 접근 범위 | 비고 |
|---|---|---|
| (선언 없음) | 다른 모듈의 base package, 각 `NamedInterface` 패키지 | 기본 규칙 |
| `"order"` | `order`의 base package만 | 내부 패키지는 거부 |
| `"order :: spi"` | `order`의 `spi` 이름 인터페이스만 | base package(`OrderManagement`)는 거부 |
| `"order :: *"` | `order`의 모든 **명시적** `NamedInterface` | base package 제외 |
| `"order :: **"` | base package + 모든 `NamedInterface` | **2.2 신규**(GH-1924), `{"order", "order :: *"}`와 동일 |
| `internal` 등 하위 패키지 | 항상 거부 | 열린 모듈·중첩 모듈의 부모는 예외 |
| `@Modulithic(sharedModules = "shared")` | `shared`를 모든 모듈 테스트와 검증에서 공유 | 공유 모듈이 스스로를 허용 대상에 적던 버그는 2.2에서 수정(GH-1927) |

`:: *`가 base package를 포함하지 않는다는 점은 초보자가 가장 자주 틀리는 부분입니다. "이 모듈이 노출하는 건 다 써도 된다"는 뜻으로 쓰려면 2.2의 `:: **`를 쓰거나 `{"order", "order :: *"}`로 풀어 씁니다.

### 2.5 `NamedInterface`를 타입 단위로 등록하기 (2.2)

패키지 단위 `@NamedInterface` 외에, 2.2부터는 **타입 집합**에 이름 인터페이스를 프로그래밍 방식으로 붙일 수 있습니다(GH-1839). `NamedInterface.of(name, Classes, Predicate)`와 `NamedInterfaces.of(List)`가 공개 API가 됐고, `ApplicationModuleDetectionStrategy`가 `detectNamedInterfaces(...)`를 구현할 때 쓸 수 있습니다.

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

패키지를 옮기지 않고도 "인터페이스 계열 타입만 외부에 연다" 같은 규칙을 세울 수 있습니다. 다만 탐지 전략을 바꾸면 `spring.modulith.detection-strategy` 등록과 프로덕션 소스 배치도 함께 맞춰야 런타임 검증·관측에서 같은 모델을 씁니다(공식 문서의 주의 문구).

### 2.6 의존 방향 그리기

```mermaid
flowchart TB
  subgraph ORDER["order 모듈"]
    O["OrderManagement<br/>allowedDependencies 선언"]
  end
  subgraph PAYMENT["payment 모듈"]
    PS["payment.spi<br/>@NamedInterface spi"]
    PI["payment.internal<br/>외부 참조 금지"]
  end
  I["inventory 모듈<br/>base package = API"]
  SH["shared 모듈<br/>@Modulithic sharedModules"]
  O -->|":: ** 허용: 공개 API와 모든 NamedInterface"| I
  O -->|":: spi 허용"| PS
  O -.->|"검증에서 거부되는 참조"| PI
  I --> SH
```

### 2.7 도메인 이벤트도 경계의 일부

모듈 사이의 결합을 이벤트로 줄일 때 지켜야 할 규칙이 두 가지 있습니다.

- **이벤트는 발행 모듈의 공개 패키지에 둡니다.** `order.internal`에 있는 이벤트를 다른 모듈 리스너가 타입으로 참조하면 경계 위반입니다.
- **발행·구독 방향은 단방향으로 유지합니다.** `order`가 `OrderCompleted`를 내고 `inventory`가 듣습니다. `inventory`가 다시 `order`의 빈을 호출하지 않도록, 받은 이벤트로 해야 할 일은 자기 모듈 안에서 끝냅니다.

2.2에서는 부모 타입에 붙은 `@DomainEvent`를 탐지하지 못하던 버그(GH-1118)와, 노출되지 않은 타입을 참조할 때의 모호한 위반 메시지(GH-1778)가 고쳐졌습니다. 문서화 캔버스가 놓친 이벤트가 있다면 상속 구조를 확인해 볼 만합니다.

## 3. 경계의 강제 — `verify()`, 기동 검증, 문서화, 관측

### 3.1 `ApplicationModules.verify()`가 검사하는 것

```java
ApplicationModules modules = ApplicationModules.of(ShopApplication.class);
modules.verify();
```

검증 항목은 세 가지입니다.

1. **모듈 수준 순환 없음** — 의존 그래프가 DAG여야 합니다.
2. **내부 패키지 참조 금지** — 다른 모듈의 internal 패키지 타입 참조를 거부합니다.
3. **선언한 의존만 허용** — `allowedDependencies`를 선언한 모듈은 그 대상 외의 참조를 거부합니다.

클래스패스에 jMolecules ArchUnit 통합이 있으면 DDD·아키텍처 규칙 검증도 자동으로 함께 돕니다. 특정 위반만 무시하고 싶다면 `verify()` 대신 `detectViolations()`로 받아 필터링한 뒤 `throwIfPresent()`를 호출합니다.

```java
ApplicationModules.of(ShopApplication.class)
    .detectViolations()
    .filter(violation -> !violation.getDescription().contains("legacy"))
    .throwIfPresent();
```

기본 검증을 끄거나 추가 규칙을 붙이려면 `VerificationOptions`를 넘깁니다.

```java
var options = VerificationOptions.defaults()
    .withAdditionalVerifications(JMoleculesArchitectureRules.ensureHexagonal(VerificationDepth.STRICT));

ApplicationModules.of(ShopApplication.class).verify(options);
```

### 3.2 테스트에서 구조를 고정하기

가장 먼저 추가할 테스트는 한 파일짜리 모듈 구조 테스트입니다. 이 테스트가 없으면 나머지 규칙은 아무도 읽지 않는 문서가 됩니다.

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

`spring-modulith-starter-test`를 테스트 스코프에 넣으면 `spring-modulith-core`, `spring-modulith-test`, `spring-modulith-docs`가 함께 들어옵니다.

### 3.3 기동 시에도 검증하기 (2.0+)

테스트를 건너뛰고 배포한 패키지가 경계를 어겼다면, 운영에서 아는 것보다 기동에서 아는 편이 낫습니다. `spring-modulith-runtime`이 클래스패스에 있고 `spring.modulith.runtime.verification-enabled=true`면 `RuntimeApplicationModuleVerifier`가 기동 시 구조를 검증하고 위반이 있으면 컨텍스트를 중단합니다.

```yaml
spring:
  modulith:
    runtime:
      verification-enabled: true
```

같은 런타임 모듈이 `ApplicationModuleInitializer` 빈을 모듈 의존 순서대로 실행하고, `ApplicationModules` 빈을 노출합니다. 초기화 코드의 순서를 `@Order`로 손으로 맞출 필요가 없어지는 셈입니다.

### 3.4 문서 자동 생성 — C4·UML·Module Canvas

`Documenter`는 세 가지 산출물을 만듭니다. 기본 출력 경로는 빌드 디렉터리의 `spring-modulith-docs`입니다.

- **컴포넌트 다이어그램** — `writeModulesAsPlantUml()`은 전체 모듈 관계를 C4 스타일(기본)로, `writeIndividualModulesAsPlantUml()`은 모듈별 부분 그래프를 PlantUML로 씁니다. 전통적인 UML 스타일이 필요하면 `DiagramOptions.defaults().withStyle(DiagramStyle.UML)`.
- **Application Module Canvas** — `writeModuleCanvases()`는 모듈별로 공개 Spring 컴포넌트, 애그리거트 루트, 발행 이벤트, 구독 이벤트, 설정 속성을 표로 정리합니다. Asciidoc 표라서 설계 리뷰 자료로 그대로 쓸 수 있습니다.
- **통합 문서** — `writeDocumentation()` 또는 `writeAggregatingDocument()`가 모든 다이어그램과 캔버스를 링크하는 `all-docs.adoc`을 만듭니다.

캔버스에 발행 이벤트를 띄우려면 이벤트 타입에 jMolecules `@DomainEvent`(또는 `DomainEvent` 구현)가 필요하고, 설정 속성 설명은 `spring-boot-configuration-processor` 메타데이터에서 뽑습니다. 모듈 설명은 `package-info.java` Javadoc에서 가져옵니다(2.0). 2.2에서는 생성된 PlantUML의 관계 순서가 매번 달라지던 문제(GH-1991)와 AOT 빌드에서 초기화 순서가 사라지던 문제(GH-1864)가 수정됐습니다.

### 3.5 런타임 관측 — 액추에이터와 Micrometer

`spring-modulith-starter-insight`(런타임 스코프)를 넣으면 액추에이터와 관측 지원이 한 번에 붙습니다.

- **`/actuator/modulith`** — 모듈별 `basePackage`, `displayName`, `dependencies[].target`, `dependencies[].types`(`DEFAULT`, `USES_COMPONENT`, `EVENT_LISTENER`)를 JSON으로 보여 줍니다. "이 모듈이 저 모듈을 이벤트로만 의존하는지, 빈 주입으로 의존하는지"를 운영 중에도 확인할 수 있습니다.
- **관측 스팬** — 모듈 공개 API의 빈 호출과 이벤트 리스너 실행에 Micrometer 스팬이 붙습니다. 태그는 `module.identifier`, `module.name`, `module.method`, `module.invocation-type`(`bean` 또는 `event listener`).
- **지표** — `module.events.published`(전체 이벤트)와 `module.events.published.$moduleIdentifier.$simpleEventTypeName`(개별 이벤트) 카운터를 등록합니다. 개별 이벤트 지표에 도메인 태그를 더하려면 `ModulithEventMetricsCustomizer`를 빈으로 등록합니다.

2.1에서 관측 지원이 API(`spring-modulith-observability-api`)와 코어(`spring-modulith-observability-core`)로 나뉘었고, 2.2에서는 모듈 API에 선언됐지만 노출되지 않은 타입에서 구현된 메서드가 관측에서 빠지던 문제(GH-1712)와 제네릭 타입 처리 버그(GH-1748)가 고쳐졌습니다. 분산 추적 배선 자체는 Spring Boot 4.2의 OpenTelemetry 지원에 얹습니다.

### 3.6 수단별 역할

| 수단 | 언제 도나 | 실패 시점 | 대표 설정·API |
|---|---|---|---|
| `ApplicationModules.verify()` | 단위·구조 테스트 | CI | `spring-modulith-starter-test` |
| 기동 검증 | 배포 직후 | 컨텍스트 시작 | `spring.modulith.runtime.verification-enabled=true` |
| `Documenter` | 문서 빌드 | 테스트(선택) | `spring-modulith-docs` |
| 액추에이터 | 운영 중 | 없음(조회) | `/actuator/modulith` |
| 관측 스팬·지표 | 운영 중 | 없음 | `spring-modulith-starter-insight` |

## 4. 이벤트로 연결하기 — Event Publication Registry 실무와 2.2의 완료 시점·`AbandonPolicy`

### 4.1 `@ApplicationModuleListener`와 EPR

모듈 간 후속 처리는 `@ApplicationModuleListener`로 시작합니다. 이 애노테이션은 `@Async` + `@TransactionalEventListener` + `@Transactional(propagation = REQUIRES_NEW)` 조합을 줄인 것입니다.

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

발행 쪽은 `ApplicationEventPublisher`로 이벤트만 던지고 끝납니다.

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

EPR은 발행 시점에 **그 이벤트를 받을 트랜잭션 리스너마다** `event_publication` 행을 원본 비즈니스 트랜잭션 안에서 INSERT합니다. 리스너가 3개면 행도 3개입니다. 리스너가 실패하면 그 행이 남아 재제출 대상이 되고, 성공하면 완료로 표시됩니다. 기본 감지 대상은 `@TransactionalEventListener`(AFTER_COMMIT) 메타 애노테이션이 붙은 리스너 전부이고, `spring.modulith.events.registry-trigger-annotation`을 지정하면 그 애노테이션이 붙은 리스너만 EPR 대상으로 좁힙니다(2.1.2+, GH-1630). 예를 들어 `@ApplicationModuleListener`만 남기면 일반 `@TransactionalEventListener`로 캐시나 로그만 다루는 리스너는 직렬화 대상에서 빠집니다.

### 4.2 발행 상태 6종

2.0에서 생명주기가 생겼고, 2.2에서 `ABANDONED`가 더해졌습니다. 각 발행 행은 상태 외에 **완료 시도 횟수**(`completionAttempts`, `PROCESSING`으로 갈 때 증가)와 **마지막 재제출 시각**(`lastResubmissionDate`)을 기록합니다.

```mermaid
stateDiagram-v2
  state "PUBLISHED 발행 저장됨" as PUBLISHED
  state "PROCESSING 리스너 실행 중" as PROCESSING
  state "COMPLETED 완료" as COMPLETED
  state "FAILED 실패" as FAILED
  state "RESUBMITTED 재제출됨" as RESUBMITTED
  state "ABANDONED 포기" as ABANDONED
  [*] --> PUBLISHED: 발행 트랜잭션 커밋
  PUBLISHED --> PROCESSING: 리스너 진입, completion_attempts 증가
  PROCESSING --> COMPLETED: 리스너 트랜잭션 커밋 직전 in-listener
  PROCESSING --> FAILED: 리스너 예외
  PROCESSING --> FAILED: Staleness Monitor 감지
  PUBLISHED --> FAILED: Staleness Monitor 감지
  FAILED --> RESUBMITTED: FailedEventPublications.resubmit
  RESUBMITTED --> PROCESSING: 재실행
  FAILED --> ABANDONED: AbandonPolicy ABANDON
  COMPLETED --> [*]: purge 또는 archive
  ABANDONED --> [*]: purge
```

| 상태 | 의미 | 전이 |
|---|---|---|
| `PUBLISHED` | 발행 트랜잭션이 커밋돼 처리를 기다림 | 리스너 진입 시 `PROCESSING` |
| `PROCESSING` | 리스너가 가져가 실행 중. 시도 횟수 증가 | 성공 시 `COMPLETED`, 예외 시 `FAILED` |
| `COMPLETED` | 리스너 성공. 완료 시각 기록(삭제 모드는 행 삭제) | 보관 후 purge |
| `FAILED` | 리스너 예외 또는 Staleness Monitor가 끊긴 행을 실패로 표시 | 재제출 시 `RESUBMITTED`, 정책에 따라 `ABANDONED` |
| `RESUBMITTED` | 실패 행을 다시 대기열로 올림 | 재실행 시 `PROCESSING` |
| `ABANDONED` | 다시 제출해도 소용없다고 정책이 판단해 영구 포기(2.2) | purge만 가능 |

### 4.3 2.2의 완료 시점 — `in-listener` vs `in-interceptor`

이전에는 리스너 트랜잭션이 커밋된 **뒤** 별도 트랜잭션으로 완료 표시를 했습니다. 그 사이에 프로세스가 죽으면 리스너 작업은 반영됐는데 발행 행은 미완료로 남아, 재제출 시 리스너가 두 번 도는 창이 있었습니다. 2.2는 완료 표시를 리스너 트랜잭션의 `TransactionSynchronization`으로 옮겨 커밋 직전에 함께 반영합니다(GH-1961).

| 항목 | `in-listener` (2.2 기본) | `in-interceptor` (2.1 이하 동작) |
|---|---|---|
| 완료 기록 시점 | 리스너 트랜잭션 커밋 직전 | 리스너 트랜잭션 종료 후, 별도 트랜잭션 |
| 원자성 | 리스너 변경과 완료가 함께 커밋/롤백 | 리스너 커밋과 완료 기록이 분리 |
| 완료 기록 실패 시 | 리스너 작업까지 롤백 | 리스너 작업은 남고 행은 미완료 → 재실행 |
| 비동기 리스너(`CompletableFuture`) | 트랜잭션 안에서 완료를 기다린 뒤 성공 시에만 동기화 등록, 실패한 future는 트랜잭션 실패 | 기다리지 않음 |
| 트랜잭션 없음·읽기 전용 | 인터셉터 방식으로 폴백 | 인터셉터 방식 |
| 설정 | `spring.modulith.events.completion: in-listener` | `spring.modulith.events.completion: in-interceptor` |

`in-listener`에서는 **완료 표시를 쓰다가 실패하면 리스너가 한 일도 롤백**됩니다. 대부분은 바람직한 동작이지만, 완료 기록이 리스너 트랜잭션의 잠금·격리 수준에 영향을 받는다는 뜻이기도 합니다. 리스너가 같은 이벤트 행을 오래 잠그는 구조라면 [트랜잭션 격리 수준과 MVCC](/posts/transaction-isolation-mvcc-design/)에서처럼 잠금 시간을 점검해야 합니다. 반대로 "완료 표시 실패가 리스너 업무를 되돌리면 안 된다"는 요구가 있으면 `in-interceptor`로 되돌립니다.

### 4.4 `ABANDONED`와 `AbandonPolicy` (2.2)

역직렬화가 영영 안 되는 페이로드, 영구 오류를 내려주는 하류 시스템처럼 **재제출해도 소용없는 실패**가 있습니다. 2.2는 이런 발행을 `FAILED`와 다른 `ABANDONED`로 표시해 재제출·Staleness Monitor 대상에서 뺍니다.

```java
public interface AbandonPolicy {
  Decision shouldAbandon(EventPublication publication);   // ABANDON, RETAIN, DEFAULT
}
```

- 여러 `AbandonPolicy` 빈을 등록하면 `@Order`/`Ordered` 순서로 묻고, 처음으로 `ABANDON`이나 `RETAIN`을 돌려준 정책이 이깁니다.
- 모두 `DEFAULT`거나 정책이 없으면 **프레임워크 기본값**이 적용됩니다. `spring.modulith.events.resubmission.abandon-after-attempts`(기본 `-1`)가 시도 횟수 상한이고, `-1`이면 기본 정책이 꺼져 2.1과 똑같이 동작합니다.
- 정책은 **리스너가 예외를 던지는 그 순간**의 실패에만 적용됩니다. 이미 `FAILED`로 저장된 과거 행을 소급 적용하지 않습니다. 소급이 필요하면 `FailedEventPublications.applyAbandonPolicy()`를 코드에서 명시적으로 호출합니다.
- `ABANDONED` 행은 `CompletedEventPublications`와 대응하는 `AbandonedEventPublications` 빈으로 조회·삭제합니다. 완료 모드(`update`/`delete`/`archive`)는 `ABANDONED`에도 같은 방식으로 적용됩니다.

```java
@Component
class PoisonMessageAbandonPolicy implements AbandonPolicy {

  private static final Set<String> PERMANENT = Set.of(
      "OrderShipped", "InventoryReserved");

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

`retry`와 `DLQ`를 어떻게 나누는지는 [Kafka 컨슈머 재시도와 DLQ 실무 설계](/posts/kafka-consumer-retry-dlq-design/)의 기준이 거의 그대로 적용됩니다. 차이는 브로커의 DLT 대신 DB 행 하나를 `ABANDONED`로 바꾸고, 조회·경보를 그 상태로 건다는 점입니다.

### 4.5 Staleness Monitor

앱이 죽거나 리스너가 멈추면 `PUBLISHED`·`PROCESSING`·`RESUBMITTED`에 갇힌 행이 생깁니다. 정해진 시간이 지나면 스케줄 태스크가 그 행을 `FAILED`로 바꿔 재제출 대상으로 되돌립니다.

```yaml
spring:
  modulith:
    events:
      staleness:
        check-interval: 1m      # 기본 1분
        published: 10m
        processing: 5m
        resubmitted: 10m
```

- 세 상태의 타임아웃 기본값은 모두 `Duration.ZERO`이고, **모두 0이면 모니터 자체가 등록되지 않습니다.**
- 2.2부터 **0으로 쓴 타임아웃이 있으면 기동에 실패**합니다. 끄고 싶은 상태는 설정 자체를 빼야 합니다.
- 2.2에서 고친 관련 버그: 0 타임아웃을 즉시 만료로 보던 문제(GH-1917), 재시도 중인 행을 너무 일찍 stale로 만들던 문제(GH-1836), JDBC·JPA 저장소가 재제출 최소 경과 시간을 무시하던 문제(GH-1908), 완료된 행을 재제출로 가로채 다시 실패로 만들던 문제(GH-1925).
- 설정 키 오타 `check-intervall`(2.1.0)이 2.2에서 `check-interval`로 정정됐습니다(GH-1757).

### 4.6 재제출과 정리

```java
@Component
@RequiredArgsConstructor
class EventMaintenance {

  private final FailedEventPublications failed;
  private final CompletedEventPublications completed;
  private final AbandonedEventPublications abandoned;

  // 실패한 행만, 1분 이상 지난 것부터 100건씩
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

- `FailedEventPublications.resubmit(ResubmissionOptions)`는 `FAILED`만, `IncompleteEventPublications`(2.2에서 deprecated)는 미완료 전체를 대상으로 합니다. 2.2 업그레이드에서는 전자로 옮기는 것이 안전합니다.
- `ResubmissionOptions`는 배치 크기, 최대 동시 실행 수, 최소 경과 시간, 이벤트 타입·시도 횟수 필터를 지원합니다. 재제출은 상태를 `RESUBMITTED`로 바꾸고 마지막 재제출 시각을 갱신합니다.
- `spring.modulith.events.republish-outstanding-events-on-restart`(기본 `false`)는 기동 시 미완료 행을 다시 던지지만, 여러 인스턴스가 떠 있으면 다른 인스턴스가 처리 중인 행을 가로챌 수 있어 공식 문서도 다중 인스턴스 배포에서는 권하지 않습니다. 재제출은 배치 하나에서만 돌리거나 [분산 스케줄러 실무 설계](/posts/distributed-scheduler-design/)의 락으로 감싸세요.

### 4.7 저장소 — JDBC vs JPA

| 항목 | `spring-modulith-starter-jdbc` | `spring-modulith-starter-jpa` |
|---|---|---|
| 동작 | JPA 공급자를 거치지 않고 JDBC로 직접 기록 | JPA 엔티티로 기록 |
| PostgreSQL 스키마 | 공식 문서의 `TEXT`·`TIMESTAMPTZ` 스키마와 일치 | Hibernate가 DDL을 만들면 `serialized_event`가 `varchar(255)`로 잡히는 사례(GH-1057) |
| 스키마 생성 | `spring.modulith.events.jdbc.schema-initialization.enabled`(2.1부터 기본 `true`) | `spring.jpa.hibernate.ddl-auto`에 의존 |
| 권장 | **JPA 앱에서도 권장** | 한 트랜잭션에 이벤트가 많을 때 JPA 배칭을 활용하는 경우 |
| 기타 | `use-legacy-structure`(기본 `false`)로 2.0 이전 컬럼 구성 선택 | JPA 매핑 정합성 이슈로 Deprecation 검토 언급(GH-1543) |

Spring Modulith 메인테이너는 여러 이슈에서 "JPA 배포에서도 JDBC 구현을 쓰라"고 답해 왔습니다. 이벤트 발행 관리에 JPA가 주는 이점이 적고, 스키마를 JPA가 만들면 벤더별 `TEXT` 타입을 표현하지 못합니다. JPA 앱이라도 EPR은 JDBC로 두고, 스키마는 Flyway가 소유하게 하는 구성이 가장 예측 가능합니다.

```sql
-- 2.2 현재 스키마 (PostgreSQL)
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

`spring.modulith.events.jdbc.schema-initialization.enabled=false`로 끄고 Flyway 마이그레이션에 위 DDL을 넣으면, `archive` 모드용 `event_publication_archive` 테이블도 같은 방식으로 관리합니다. 무중단 배포에서 `CREATE INDEX`를 어떻게 붙는지는 [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/)를 참고하세요.

### 4.8 완료 모드 세 가지

| `completion-mode` | 완료 시 하는 일 | `CompletedEventPublications` | 운영 |
|---|---|---|---|
| `update` (기본) | `completion_date`와 상태를 기록 | 조회 가능 | 완료 행이 계속 쌓이므로 purge 필수 |
| `delete` | 행 삭제 | 조회 불가 | 정리 부담 없음, 이력 포기 |
| `archive` | `event_publication_archive`로 복사 후 원본 삭제 | 조회 가능 | 이력과 테이블 크기 둘 다 관리 |

`ABANDONED`도 같은 완료 모드 전략을 따르므로, `delete`라면 포기된 행도 사라집니다. 감사 목적이면 `archive`가 출발점입니다.

### 4.9 2.2 실무 설정 예시

```yaml
spring:
  modulith:
    events:
      completion: in-listener            # 2.2 기본값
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
          enabled: false                 # Flyway가 스키마 소유
    runtime:
      verification-enabled: true
      flyway-enabled: true
```

### 4.10 EPR은 at-least-once다

EPR이 보장하는 것은 **최소 한 번** 전달입니다. `in-listener`로 창을 줄였어도 재제출, 프로세스 크래시, `in-interceptor` 폴백에서는 같은 이벤트가 다시 실행될 수 있습니다. 리스너는 멱등해야 합니다.

- 업무 테이블에 `UNIQUE (aggregate_id, event_id)` 같은 인박스 키를 두고 중복은 무시합니다.
- 키 없이 "증감"을 하는 로직이라면 이벤트 ID를 조건으로 한 조건부 UPDATE가 필요합니다.
- 리스너가 외부 API를 호출한다면 그 요청에도 멱등성 키를 실어 보냅니다.

이 조합은 [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)의 인박스 절과 [Spring `@Transactional` 함정](/posts/spring-transactional-pitfalls/)의 롤백·프록시 주의점을 함께 보면 그림이 맞습니다.

## 5. 모듈별 Flyway 마이그레이션과 이벤트 외부화·Outbox

### 5.1 모듈이 자기 테이블의 마이그레이션을 소유한다 (2.0+)

모듈별 스키마를 가지면 "테이블은 `order` 모듈이 만든다"는 소유권이 생깁니다. `spring.modulith.runtime.flyway-enabled=true`를 켜면 Spring Modulith가 Flyway 설정을 손봅니다.

| 위치 | 처리 |
|---|---|
| `classpath:db/migration` (기본 위치) | 루트 폴더가 `db/migration/__root`로 바뀜. 기본 버전 추적 테이블(`flyway_schema_history`) 사용 |
| `classpath:db/migration/$moduleIdentifier` | 모듈별 추적 테이블 `flyway_schema_history_$moduleIdentifier` 사용, baseline version 0, baseline-on-migrate |
| 와일드카드로 끝나는 location | 커스터마이즈되지 않음 |
| 모듈 의존 순서 | 의존하는 모듈의 마이그레이션이 먼저 실행됨 |
| 테스트 | 기본 마이그레이션 + 그 테스트에 포함된 모듈의 마이그레이션만 실행 |

버전 번호는 사실상 **모듈 범위**가 됩니다. `order`의 `V1__create_orders.sql`과 `inventory`의 `V1__create_stock.sql`이 충돌하지 않습니다. 대신 전역 순서를 전제로 한 번호(예: "배포 7차")는 쓰지 않습니다.

```text
src/main/resources/db/migration
├─ __root
│  └─ V1__extensions.sql            ← 모든 환경 공통(확장·공통 스키마)
├─ order
│  ├─ V1__orders.sql
│  └─ V2__orders_add_currency.sql
├─ inventory
│  └─ V1__stock.sql
└─ payment
   └─ V1__payments.sql
```

마이그레이션 실행을 더 좁히고 싶으면 `org.springframework.modulith.runtime.flyway.MigrationFilter` 빈을 등록합니다. 2.1에서는 마이그레이션 파일이 없는 모듈에 대해 Flyway를 실행하지 않게 하는 최적화(GH-1684)가 들어왔고, 2.2에서는 `__root` 마이그레이션이 테스트에서 실행되지 않던 버그(GH-1750)가 수정됐습니다.

주의할 점 하나 — 모듈별 Flyway는 **실행 순서**를 의존 그래프에 맞추지만, 운영 중 DDL의 잠금 위험까지 없애 주지는 않습니다. `ALTER TABLE`은 여전히 [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/)의 expand-contract로 다뤄야 합니다. 모듈 간 외래 키를 걸지 않고 ID 참조로 두는 것도 이때 결정할 설계입니다.

### 5.2 이벤트 외부화의 세 단계

다른 모듈이 아닌 **바깥 시스템**으로 보낼 이벤트는 `@Externalized`로 고릅니다. 동작은 세 단계입니다.

1. **선택** — 기본은 Spring Boot 자동 구성 패키지 안에 있으면서 `@Externalized`(Spring Modulith 또는 jMolecules)가 붙은 이벤트 타입입니다. 프로그래밍 방식 `EventExternalizationConfiguration.externalizing().select(...)`으로 타입·패키지 기준 선택도 가능합니다.
2. **매핑(선택)** — 원본 이벤트를 외부용 페이로드로 바꾸거나 헤더를 더합니다. Kafka·AMQP는 헤더 추가를 지원합니다.
3. **라우팅** — `@Externalized("customer-created::#{#this.getLastname()}")`처럼 `$target::$key` 패턴을 쓰고 둘 다 SpEL입니다. 지정하지 않으면 애플리케이션 기준 상대 타입명(`sample.SampleEvent`)이 대상이 됩니다.

```java
@Externalized("shop.orders.order-completed::#{#this.orderId()}")
public record OrderCompleted(OrderId orderId, List<OrderLine> lines, Instant completedAt) {}
```

같은 이벤트를 여러 스레드가 동시에 브로커로 보내면 뒤 이벤트가 앞 이벤트를 추월할 수 있습니다. 순서가 중요하면 `spring.modulith.events.externalization.serialize-externalization=true`(2.0+)로 한 번에 하나만 전송합니다.

### 5.3 기본 외부화 vs Outbox 모드

Spring Modulith의 기본 외부화는 **비동기 `@ApplicationModuleListener` 하나**가 브로커로 전송하는 구조입니다. 간단하지만 공식 문서 스스로 "실제 Outbox 구현에 기대하는 핵심 기능이 빠져 있다"고 적어 둡니다. 2.1부터 `spring.modulith.events.externalization.mode=outbox`로 Namastack Outbox나 JobRunr에 위임할 수 있습니다.

| 항목 | `module-listener` (기본) | Namastack Outbox | JobRunr Outbox |
|---|---|---|---|
| 켜는 법 | 기본 | `spring-modulith-starter-namastack` + `mode=outbox` | `spring-modulith-starter-jobrunr` + `mode=outbox` |
| 저장 | EPR 테이블(`event_publication`) | 별도 outbox 저장소(관계형 DB) | JobRunr 저장소(기본 SQL) |
| 순서 보장 | `serialize-externalization=true`로만 직렬화 | 키 단위 순서 유지 | 잡 스케줄러 큐 |
| 재시도 | EPR 재제출 API | Outbox 폴러의 재시도 | JobRunr 재시도 |
| 트랜잭션 참여 | EPR이 같은 트랜잭션에 기록 | 비즈니스 트랜잭션에 outbox 행 기록 | DataSource 프록시로 Spring 트랜잭션 참여(GH-1655) |
| 최신 의존성 | 내장 | Namastack Outbox `1.10.1` | JobRunr `9.0.4` |
| 제약 | 세밀한 순서·백오프 정책 없음 | 관계형 DB만 지원 | JobRunr 저장소 운영 필요 |

`mode=outbox`에서도 EPR은 선택(`@Externalized`)과 외부용 매핑을 그대로 담당하고, 실제 전송만 Outbox가 맡습니다. 외부화가 끝나면 `EventExternalized` 이벤트가 발행돼(2.1, GH-1642) 후속 통계나 로그를 붙일 수 있습니다. RabbitMQ로 보낸다면 outbox 모드에서 publisher confirm이 필수(2.1, GH-1727)이고, 전송은 blocking으로 동작합니다(GH-1687).

### 5.4 외부화 경로 결정

```mermaid
flowchart TB
  E["@Externalized 도메인 이벤트 발행"] --> M{"externalization.mode"}
  M -->|"module-listener 기본"| ML["@ApplicationModuleListener가<br/>커밋 후 브로커로 전송"]
  M -->|"outbox 2.1+"| OX["Namastack Outbox<br/>또는 JobRunr 9"]
  OX --> OT["같은 트랜잭션에 outbox 행 저장<br/>비즈니스 커밋과 함께 확정"]
  OT --> OD["폴러가 비동기 전송<br/>키 순서 유지와 재시도"]
  ML --> B["Kafka·AMQP 브로커"]
  OD --> B
  ML -.->|"실패 시 EPR 재제출"| RS["FailedEventPublications"]
  OD -.->|"재시도 소진"| DL["실패 기록과 알림"]
```

### 5.5 2.2에서 고친 외부화 버그

외부화를 운영에 쓰고 있다면 2.2 업그레이드만으로 해결되는 문제가 여럿 있습니다.

- 라우팅 SpEL을 매핑된 페이로드가 아니라 **원본 이벤트**에 평가하도록 수정(GH-1896). 위 5.2의 예시처럼 원본 기준으로 식을 쓰면 됩니다.
- Namastack Outbox에 매핑된 값이 아닌 원본 도메인 이벤트를 저장(GH-1895), Namastack 라우팅 키 해석 오류 수정(GH-1861).
- `ApplicationListener.forPayload(...)` 리스너와 함께 쓸 때 `ClassCastException`(GH-1783).
- 클래스패스에 Jackson 2가 있을 때 Rabbit 설정이 충돌하던 문제(GH-1776).
- 비직렬화 이벤트가 `registry-trigger-annotation`으로 제외한 리스너에서도 터지던 문제(GH-1903).
- MongoDB 저장소의 archive 완료 모드 오류(GH-1412), MongoDB Staleness Monitor의 `FAILED` 표시 오류(GH-1855).

## 6. 테스트 전략·운영·장애 대응·체크리스트

### 6.1 `@ApplicationModuleTest`로 모듈 단위 부트스트랩

`@ApplicationModuleTest`는 `@SpringBootTest`처럼 모든 계층을 올리되, **테스트가 속한 모듈과 그 의존만** 올립니다.

- `STANDALONE`(기본) — 현재 모듈만
- `DIRECT_DEPENDENCIES` — 직접 의존 모듈까지
- `ALL_DEPENDENCIES` — 의존 트리 전체

효력 의존(다른 모듈의 빈)이 있으면 부트스트랩이 실패하는데, 모듈을 늘리기보다 `@MockitoBean`으로 끊는 편이 낫습니다. 빈 주입의존이 많다는 것 자체가 이벤트로 바꿔야 할 결합 신호입니다.

2.1부터는 Boot 슬라이스 테스트와도 결합합니다. `@ModuleSlicing`을 `@DataJpaTest` 같은 슬라이스에 붙이면 가로(계층)와 세로(모듈)를 동시에 자릅니다.

```java
@ModuleSlicing
@DataJpaTest
class OrderRepositoryTests {
  @Autowired OrderRepository orders;
  // …
}
```

참고로 Boot 4의 테스트 애노테이션은 패키지가 옮겨졌습니다(`org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest`). Boot 4.2에서 `@Nested` 테스트 클래스에서 `@ApplicationModuleTest`가 제대로 풀리던 문제도 2.2 RC에서 고쳐졌습니다(GH-1890).

### 6.2 `Scenario` API와 `notToArrive()`

`Scenario`는 "자극 → 기대 결과"를 한 줄기로 씁니다. `publish()`나 `stimulate()`로 시작해 `andWaitForEventOfType(...)`, `matching(...)`, `toArriveAndVerify(...)`로 끝냅니다. 자극은 새 트랜잭션 콜백 안에서 실행되므로 `@Transactional` 테스트 롤백에 묶이지 않습니다 — DB 변경은 직접 정리해야 합니다(`andCleanup(...)`).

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

`notToArrive()`는 2.2 신규(GH-1357)입니다. 이벤트가 없다는 사실은 기다려야만 증명되므로 **설정한 대기 시간을 꽉 채우고 성공**합니다. 기본 대기 시간을 그대로 두면 테스트가 느려지니 `andWaitAtMost`로 짧게 잡습니다. 자극의 반환값까지 검증하려면 `notToArriveAndVerify(result -> ...)`.

`PublishedEvents`·`AssertablePublishedEvents`를 파라미터로 받아 `ofType(...).matching(...)`으로 검증할 수도 있습니다. 2.1부터 두 API 모두 **모든 스레드에서 발행된 이벤트**를 기본으로 봅니다(`spring.modulith.test.thread-bound-published-events=false`). 비동기 리스너가 낸 이벤트까지 잡히므로, 정확한 개수를 단언하던 테스트는 한 번 점검해야 합니다.

### 6.3 변경 감지 테스트 실행

`spring-modulith-junit`을 테스트 스코프에 넣으면 JUnit 확장이 **변경된 모듈과 그에 의존하는 모듈의 테스트만** 실행합니다.

- 감지 방식: `spring.modulith.test.file-modification-detector`에 `uncommitted-changes`, `reference-commit`, `default`(기본 — 커밋 안 된 변경 + 추적 브랜치에 푸시 안 된 변경) 또는 `FileModificationDetector` 구현체 이름.
- CI에서는 `spring.modulith.test.reference-commit`에 마지막 성공 빌드의 커밋을 넣습니다.
- 변경이 하나도 없을 때의 동작은 `spring.modulith.test.on-no-changes`(기본 `execute-all`, `skip-all`로 스킵).
- IDE 실행, 빌드 파일 변경, 클래스패스 리소스 변경, 변경 없음은 최적화를 끕니다.
- 2.2에서 git 서브모듈 작업 트리에서 감지기가 실패하던 문제(GH-1849)와 JUnit 병렬 클래스 실행 시 `ConcurrentModificationException`(GH-1789)이 고쳐졌습니다.

테스트 느려지는 원인을 컨텍스트 캐싱·컨테이너 수명부터 찾는 일반 전략은 [Spring Boot 테스트 실무 전략](/posts/spring-boot-testing-strategy/)에 정리해 두었습니다.

### 6.4 `Moments`와 시간 이벤트

`spring-modulith-moments`를 넣으면 `SecondHasPassed`부터 `YearHasPassed`까지 기간 경과 이벤트를 리스너로 받을 수 있습니다.

- `spring.modulith.moments.granularity` — `seconds`, `minutes`, `hours`(기본), `days`. 세밀한 값을 고르면 상위 단위 이벤트도 함께 발행됩니다(2.2에서 초·시 추가, GH-1688).
- `enable-time-machine=true`면 `Moments` 빈이 `TimeMachine`이 되어 테스트에서 시간을 밀어 중간 이벤트를 한꺼번에 발행할 수 있습니다.
- `locale`(주 경계 계산), `zone-id`(기본 UTC), `quarter-start-month`로 경계를 조정합니다.
- **2.2부터 테스트에서는 스케줄링이 자동으로 꺼집니다**(GH-1995). 배치 주기와 무관하게 테스트가 결정적이 됩니다. 운영 코드의 스케줄러에 의존하던 테스트는 `TimeMachine`으로 바꿔야 합니다.
- 2.2에서 `WeekHasPassed`가 로케일의 주 시작 요일을 무시하던 문제(GH-2017)와 시간 이동 이벤트 발행 순서(GH-1976)가 수정됐습니다.

### 6.5 운영 — 상태가 곧 대시보드다

EPR을 켰다면 `event_publication` 테이블이 곧 운영 대시보드입니다.

```sql
-- 상태별 적체
SELECT status, count(*) AS rows, min(publication_date) AS oldest
FROM event_publication
GROUP BY status
ORDER BY rows DESC;

-- 재시도 중인 실패 행
SELECT id, event_type, listener_id, completion_attempts,
       publication_date, last_resubmission_date
FROM event_publication
WHERE status IN ('FAILED', 'RESUBMITTED')
ORDER BY publication_date
LIMIT 50;
```

경보 기준은 팀마다 다르지만 경험적으로는 다음 세 가지가 먼저입니다.

- `status = 'FAILED'` 행이 N분 이상 줄지 않음 → 재제출 배치가 도는지, 리스너가 계속 실패하는지 확인
- `status = 'PROCESSING'` 행이 `staleness.processing`보다 오래 남음 → Staleness Monitor 활성화 여부와 리스너 지연
- `event_publication` 전체 행 수가 선형으로 증가 → purge 배치가 안 도는지, `completion-mode`를 `archive`·`delete`로 바꿀지 검토

액추에이터 `/actuator/modulith`로 모듈 의존 그래프를 API로 뽑아 문서·경보와 대조할 수도 있고, `module.events.published` 지표로 모듈별 이벤트 발행량 추이를 볼 수 있습니다.

### 6.6 증상별 대응

| 증상 | 흔한 원인 | 대응 |
|---|---|---|
| 기동 실패: staleness 설정 | 2.2에서 0 타임아웃 금지 | 0인 항목 삭제, 필요한 상태만 양수로 |
| 재제출해도 계속 실패 | 직렬화 불가 페이로드·영구 오류 | `AbandonPolicy`로 `ABANDONED` 처리, 로그·경보 연결 |
| 같은 이벤트가 두 번 실행 | at-least-once, `in-interceptor` 폴백, 크래시 | 리스너 멱등화(인박스 키·조건부 UPDATE) |
| `serialized_event` 길이 초과 | JPA가 만든 `varchar(255)` 스키마 | JDBC 스타터 + Flyway 소유 스키마(GH-1057) |
| 완료 행이 무한 증가 | `update` 모드 + purge 없음 | purge 배치 또는 `archive`/`delete` |
| 이벤트는 커밋됐는데 리스너가 안 돎 | `registry-trigger-annotation` 오설정·트랜잭션 밖 발행 | 감지 대상 애노테이션 확인, 발행을 트랜잭션 안으로 |
| 외부 브로커만 실패 | 기본 외부화의 재시도 한계 | `mode=outbox` + Namastack·JobRunr, 실패 행 모니터링 |
| 모듈 구조 위반이 운영에서 발견 | 테스트만 있고 기동 검증 없음 | `verification-enabled=true` |

### 6.7 체크리스트 12항목

1. 모듈은 최상위 패키지 기준으로 나누고, API와 `internal`을 분리했는가
2. `allowedDependencies`를 모듈마다 명시했는가(`:: *`와 `:: **`의 차이를 확인)
3. 구조 테스트(`ApplicationModules.verify()`)가 CI에서 돌고 있는가
4. 운영 프로파일에 `spring.modulith.runtime.verification-enabled=true`를 켰는가
5. `Documenter` 산출물(다이어그램·캔버스)을 설계 문서에 연결했는가
6. EPR은 JDBC 스타터로 두고 스키마는 Flyway가 소유하는가
7. `completion`(2.2 기본 `in-listener`)과 `completion-mode`를 의식적으로 골랐는가
8. `staleness` 타임아웃을 양수로 설정하고 경보를 걸었는가
9. `AbandonPolicy` 또는 `abandon-after-attempts`로 영구 실패를 분리했는가
10. 재제출 배치를 단일 인스턴스 또는 분산 락으로 보호했는가
11. 모든 리스너가 멱등한가
12. 이벤트를 외부로 보낸다면 `module-listener`로 충분한지, Outbox 모드가 필요한지 결정했는가

### 6.8 함께 읽기

- [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/) — SKIP LOCKED 폴링·아웃박스 테이블·CDC와 EPR의 차이
- [Spring Boot 테스트 실무 전략](/posts/spring-boot-testing-strategy/) — 컨텍스트 캐시·Testcontainers·`@MockitoBean`
- [Spring `@Transactional` 함정](/posts/spring-transactional-pitfalls/) — 프록시·롤백·`REQUIRES_NEW`의 경계
- [분산 스케줄러 실무 설계](/posts/distributed-scheduler-design/) — 재제출·purge 배치를 한 인스턴스로 묶는 법
- [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/) — 모듈별 Flyway 위에 expand-contract 얹기
- [Kafka 컨슈머 재시도와 DLQ 실무 설계](/posts/kafka-consumer-retry-dlq-design/) — `ABANDONED`와 DLT의 역할 비교
