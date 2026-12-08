---
layout: post
title: "서킷 브레이커와 재시도 실무 설계 — Resilience4j 상태 머신, Aspect 순서, 재시도 폭풍 방지"
summary: "재시도 3회를 세 겹으로 붙이면 장애가 27배로 커집니다. Resilience4j 2.4.0 기본값과 Aspect 순서가 실패를 어떻게 세는지, 데드라인과 백오프로 재시도 폭풍을 막는 법을 정리합니다."
image: /img/og/circuit-breaker-and-retry-design.png
image_alt: "서킷 브레이커와 재시도 실무 설계 — Resilience4j 상태 머신, Aspect 순서, 재시도 폭풍 방지"
category: 개발
lang: ko
ref: circuit-breaker-and-retry-design
---

<dl class="facts">
  <div><dt>failureRateThreshold</dt><dd>50<small>%</small></dd></div>
  <div><dt>minimumNumberOfCalls</dt><dd>100<small>건</small></dd></div>
  <div><dt>maxAttempts</dt><dd>3<small>회</small></dd></div>
  <div><dt>waitDuration</dt><dd>500<small>ms 고정</small></dd></div>
</dl>

## "재시도를 붙였더니 장애가 커졌다"

재고 서비스가 느려지기 시작했습니다. 평소 200ms이던 응답이 2초, 5초로 늘었습니다. 클라이언트 팀은 일시적 오류를 견디라고 재시도 3회를 넣어 두었고, 게이트웨이에도 재시도 3회가 있었고, 우리 서비스 안의 재고 API 호출에도 재시도 3회가 있었습니다.

재고 서비스가 잠깐 멈췄다가 돌아왔을 때, 그쪽이 받은 요청은 평소의 **27배**였습니다(3 × 3 × 3). 서비스는 다시 죽었고, 우리는 스스로에게 DDoS를 걸고 있었습니다.

여기서 흔한 처방이 "재시도 횟수를 1로 줄이자"입니다. 그것도 답의 일부지만, 재시도를 없애면 일시적 네트워크 튐이 그대로 사용자 에러가 됩니다. 필요한 것은 **언제 재시도하고, 언제 그만두고, 언제 아예 호출하지 않을지**를 정하는 설계입니다.

이 글은 그 세 가지를 Resilience4j 2.4.0 기준으로 정리합니다. 상태 머신의 기본값이 실패를 어떻게 세는지, 스프링의 Aspect 순서가 그 계산을 어떻게 바꾸는지, 그리고 재시도 폭풍을 막는 데드라인·백오프·예외 분류를 코드와 함께 봅니다.

앞선 글과 이어집니다. 계층별 타임아웃 예산은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)에서, 재시도가 안전하려면 필요한 키는 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)에서 다뤘습니다.

## 1. 상태 머신 — 세 개의 문

서킷 브레이커는 회로 차단기라는 이름 그대로, 실패가 이어지면 **호출 자체를 끊는** 장치입니다. 핵심은 차단이 "에러를 내는 것"이 아니라 "에러를 내지 않고 즉시 돌려보내는 것"이라는 점입니다. 죽은 서비스에 요청을 보내지 않으므로 그 서비스가 회복할 시간을 벌고, 우리 스레드도 붙잡히지 않습니다.

```mermaid
stateDiagram-v2
    [*] --> CLOSED
    CLOSED --> OPEN: 실패율 또는 느린 호출율이 임계값 초과
    OPEN --> HALF_OPEN: waitDurationInOpenState 경과 후 첫 호출
    HALF_OPEN --> CLOSED: 허용된 시험 호출이 모두 성공
    HALF_OPEN --> OPEN: 시험 호출 중 하나라도 실패 또는 느린 호출
    CLOSED --> DISABLED: 설정으로 강제 해제
    DISABLED --> CLOSED
```

- **CLOSED**: 모든 호출을 통과시키고 결과를 슬라이딩 윈도에 기록합니다.
- **OPEN**: 호출을 통과시키지 않고 즉시 `CallNotPermittedException`을 던집니다. 네트워크를 타지 않으므로 응답 시간이 마이크로초 단위입니다.
- **HALF_OPEN**: `permittedNumberOfCallsInHalfOpenState`(기본 10)만큼만 시험 호출을 허용하고, 결과를 보고 CLOSED로 갈지 OPEN으로 돌아갈지 정합니다.
- `DISABLED`·`FORCED_OPEN`·`METRICS_ONLY`는 운영 중 수동 제어용 상태입니다.

여기서 놓치기 쉬운 기본값이 하나 있습니다. `automaticTransitionFromOpenToHalfOpenEnabled`의 기본값은 **false**입니다. 즉 OPEN에서 HALF_OPEN으로 넘어가는 데 백그라운드 스레드가 쓰이지 않고, **다음 호출이 들어올 때** 시간을 확인해 전이합니다. 트래픽이 끊긴 새벽에는 서킷이 OPEN인 채로 오래 머문다는 뜻이고, 이는 의도된 동작입니다(호출이 없으면 시험할 것도 없습니다).

상태를 강제로 열어 두는 `FORCED_OPEN`은 점검 중인 외부 API에 유용합니다. 반대로 `METRICS_ONLY`는 통계만 모으고 차단하지 않으므로, 새 서킷 브레이커를 도입할 때 **차단 없이 며칠 관측**하는 데 씁니다. 이 모드로 먼저 돌려 보고 임계값을 정하는 편이 안전합니다.

## 2. 기본값이 실패의 크기를 정한다

`CircuitBreakerConfig`를 아무것도 바꾸지 않고 쓰면 아래 값이 적용됩니다. v2.4.0 소스 기준입니다.

| 설정 | 기본값 | 실무에서 자주 하는 오해 |
|---|---|---|
| `failureRateThreshold` | 50% | 절반이 실패해야 열린다. 대부분의 API에 너무 관대하다 |
| `slowCallRateThreshold` | **100%** | 100%가 임계값이면 사실상 느린 호출 감지가 꺼진 것과 같다 |
| `slowCallDurationThreshold` | 60초 | 응답 예산이 1~2초인 API에는 의미가 없다 |
| `slidingWindowType` | `COUNT_BASED` | 최근 100건 기준. 시간 기준이 아니다 |
| `slidingWindowSize` | 100 | 트래픽이 적으면 이 창이 몇 시간이 된다 |
| `minimumNumberOfCalls` | 100 | 이 표본에 도달하기 전에는 서킷이 **절대** 열리지 않는다 |
| `permittedNumberOfCallsInHalfOpenState` | 10 | 회복 판정에 10건을 쓴다 |
| `waitDurationInOpenState` | 60초 | 열린 뒤 1분을 기다린다 |
| `maxWaitDurationInHalfOpenState` | 0초 | 0은 상한 없음. HALF_OPEN에 무한정 머물 수 있다 |
| `automaticTransitionFromOpenToHalfOpenEnabled` | false | 전이는 다음 호출이 트리거한다 |
| `ignoreExceptions` | 없음 | 모든 예외가 실패로 집계된다 |

### 2.1 `minimumNumberOfCalls = 100` — 서킷이 안 열리는 이유

가장 많이 겪는 함정입니다. 실패율은 표본이 `minimumNumberOfCalls`보다 적으면 **-1을 반환**하고, 상태 머신은 그 값을 "임계값 미달"로 처리합니다.

```java
// CircuitBreakerMetrics.getFailureRate()
int bufferedCalls = snapshot.getTotalNumberOfCalls();
if (bufferedCalls == 0 || bufferedCalls < minimumNumberOfCalls) {
    return -1.0f;   // → BELOW_MINIMUM_CALLS_THRESHOLD, 서킷은 닫힌 채 유지
}
```

분당 5건짜리 내부 API라면 100건을 채우는 데 20분이 걸립니다. 그 20분 동안 상대 서비스가 완전히 죽어 있어도 서킷은 CLOSED이고, 모든 요청은 타임아웃까지 기다립니다. **서킷 브레이커를 달았는데 아무 일도 일어나지 않는다면, 십중팔구 이 값입니다.**

저트래픽 API에서는 `minimumNumberOfCalls`를 10~20으로 낮추고 `slidingWindowSize`도 같이 줄이세요. 두 값의 관계는 `minimumNumberOfCalls ≤ slidingWindowSize`입니다.

### 2.2 `slowCallRateThreshold = 100%` — 느린 호출 감지가 꺼져 있다

이 값이 100이라는 것은 "모든 호출이 느려야" 느린 호출 임계값을 넘는다는 뜻입니다. 실제로는 그 전에 실패율이 먼저 올라가거나, 아예 아무 일도 일어나지 않습니다. 기본 `slowCallDurationThreshold` 60초도 대부분의 API 예산보다 훨씬 깁니다.

지연 장애는 실패율로 잘 잡히지 않습니다. 응답은 오는데 3초 걸리는 상황은 "성공"으로 집계되니까요. 그런데 그 3초가 쌓이면 스레드가 고갈되고, 그다음에야 실패가 시작됩니다. **느린 호출은 실패의 예고편이라서, 실패율보다 먼저 잡아야 합니다.**

```yaml
resilience4j:
  circuitbreaker:
    instances:
      inventory:
        failure-rate-threshold: 50
        slow-call-rate-threshold: 50
        slow-call-duration-threshold: 1s      # read timeout과 같은 급으로
        sliding-window-type: COUNT_BASED
        sliding-window-size: 30
        minimum-number-of-calls: 15
        permitted-number-of-calls-in-half-open-state: 5
        wait-duration-in-open-state: 10s
        max-wait-duration-in-half-open-state: 30s
        register-health-indicator: true
```

여기서 `slowCallDurationThreshold`는 **호출 하나의 전체 소요 시간** 기준입니다. 재시도가 바깥에 있으면 재시도 3회를 포함한 시간이 한 번에 측정되므로, 1초짜리 read timeout에 3회 재시도라면 3초 이상이 느린 호출이 됩니다. 이 값은 재시도 횟수까지 고려해 정해야 합니다.

### 2.3 `COUNT_BASED`와 `TIME_BASED`

| | `COUNT_BASED` | `TIME_BASED` |
|---|---|---|
| 창의 단위 | 최근 N건 | 최근 N초 |
| 트래픽이 늘면 | 창이 짧아진다(빠른 반응) | 창 길이가 일정하다 |
| 트래픽이 줄면 | 창이 길어진다(느린 반응) | 표본이 부족해질 수 있다 |
| 적합한 곳 | 트래픽이 일정한 API | 버스트가 심한 API |

트래픽이 일정하다면 `COUNT_BASED`가 해석하기 쉽습니다. 다만 새벽처럼 트래픽이 급감하는 시간대에는 표본이 모자라 서킷이 둔해집니다. 그런 환경이라면 `TIME_BASED`로 두고 `slidingWindowSize`를 초 단위(예: 60)로 읽으세요.

v2.4.0에는 슬라이딩 윈도 동기화 전략도 추가됐습니다. 기본은 `SYNCHRONIZED`이고, `LOCK_FREE`를 고르면 락 없이 CAS로 집계합니다. 다만 `TIME_BASED` + `LOCK_FREE` 조합에서 `slidingWindowSize`가 2보다 작으면 설정이 거부됩니다. 스프링 설정 프로퍼티로는 노출되지 않아, 필요하면 `CircuitBreakerConfig.custom()`이나 커스터마이저에서 지정합니다.

## 3. Resilience4j 2.4.0 — 버전과 스레드

이 글의 기준 버전은 **2.4.0**(2026-03-14 릴리스)입니다. 최신 안정 릴리스이고, `resilience4j-spring-boot4` 모듈이 포함되어 Spring Boot 4 / Spring Cloud 5를 지원합니다. 2.3.0(2025-01-03)에서는 두 가지가 바뀌었습니다.

- **`Synchronized` → `ReentrantLock`**: 가상 스레드에서 `synchronized` 블록에 들어간 스레드가 캐리어 스레드를 붙잡는 pinning 문제를 피합니다.
- **lock-free 슬라이딩 윈도**: 내부 집계를 CAS 기반으로 처리하는 구현이 추가됐습니다.

Java 21 이상에서 가상 스레드를 켰다면 이 변화가 체감됩니다. 서킷 브레이커와 재시도는 모든 요청이 지나가는 지점이라, 여기서 pinning이 생기면 가상 스레드의 이점이 그 지점에서 사라집니다.

```gradle
dependencies {
    implementation platform("io.github.resilience4j:resilience4j-bom:2.4.0")
    implementation "io.github.resilience4j:resilience4j-spring-boot4"
    implementation "org.springframework.boot:spring-boot-starter-aop"
    implementation "org.springframework.boot:spring-boot-starter-actuator"
}
```

BOM을 쓰면 `resilience4j-circuitbreaker`·`retry`·`micrometer` 버전이 어긋나지 않습니다. AOP 스타터가 없으면 `@CircuitBreaker`·`@Retry` 어노테이션이 조용히 무시됩니다(빈이 등록되지 않을 뿐 에러가 나지 않습니다).

## 4. Aspect 순서 — 같은 실패를 몇 번 세는가

여기가 이 글의 핵심입니다. `@Retry`와 `@CircuitBreaker`를 같은 메서드에 붙이면 두 개의 AOP 프록시가 생기고, **어느 쪽이 바깥에 있느냐**에 따라 실패 집계가 달라집니다. 기본 순서는 이렇습니다.

```mermaid
flowchart TB
  R["Retry Aspect<br/>retryAspectOrder = LOWEST_PRECEDENCE - 5"]
  C["CircuitBreaker Aspect<br/>- 4"]
  L["RateLimiter Aspect<br/>- 3"]
  T["TimeLimiter Aspect<br/>- 2"]
  B["Bulkhead Aspect<br/>- 1"]
  F["실제 메서드 호출"]
  R --> C --> L --> T --> B --> F
```

스프링에서 `Ordered` 값이 **작을수록 바깥**입니다. 2.4.0의 기본값은 다음과 같습니다.

| 프로퍼티 | 기본값 | 기본 순서에서의 위치 |
|---|---|---|
| `resilience4j.retry.retryAspectOrder` | `Ordered.LOWEST_PRECEDENCE - 5` | 가장 바깥 |
| `resilience4j.circuitbreaker.circuitBreakerAspectOrder` | `- 4` | 두 번째 |
| `resilience4j.ratelimiter.rateLimiterAspectOrder` | `- 3` | 세 번째 |
| `resilience4j.timelimiter.timeLimiterAspectOrder` | `- 2` | 네 번째 |
| `resilience4j.bulkhead.bulkheadAspectOrder` | `- 1` | 가장 안쪽 |

즉 기본값에서는 **Retry가 CircuitBreaker를 감쌉니다.** 재시도 3회가 모두 실패하면 서킷 브레이커는 실패를 **3건**으로 기록합니다. 반대로 CircuitBreaker가 바깥에 있으면 재시도 묶음 전체가 **1건**으로 기록됩니다.

### 4.1 왜 기본값이 "Retry 바깥"인가

이 순서는 실수가 아니라 유지보수자의 의도입니다. Resilience4j 메인테이너 RobWin은 이슈 #2383에서 이렇게 답했습니다.

> "시스템이 사용 불가능한데 서킷 브레이커가 아직 닫혀 있다면, 나는 모든 요청을 실패로 세고 싶다. 3번 이상의 재시도를 하나의 실패로 세는 것이 아니라. 그것이 재시도 폭풍을 막을 것이다."

의미는 이렇습니다. 하위 서비스가 죽었는데 우리 서킷이 아직 CLOSED라면, **빨리 열리는 것이 최우선**입니다. 재시도 3회를 1건으로 뭉개면 실패율이 1/3로 보여 서킷이 늦게 열리고, 그동안 재시도 트래픽이 계속 나갑니다. 매 시도를 실패로 세면 실패율이 3배로 올라 서킷이 더 빨리 열립니다.

이 기본 동작은 문서에도 명시돼 있습니다(#2387, #2444). 그리고 그 대가로 **Actuator 지표의 `kind="failed"` 값이 실제 사용자 실패 건수보다 커집니다.** 대시보드에서 실패율을 읽을 때 이 점을 알고 있어야 합니다.

### 4.2 반대로 하고 싶을 때

"일시적 네트워크 튐은 재시도로 흡수하고, **재시도까지 모두 실패했을 때만** 1건의 논리적 실패로 세고 싶다"면 순서를 뒤집습니다.

```yaml
resilience4j:
  circuitbreaker:
    circuitBreakerAspectOrder: 1
  retry:
    retryAspectOrder: 2
```

절대값은 중요하지 않고 **상대 순서만** 중요합니다. CircuitBreaker가 Retry보다 작은 값이면 CircuitBreaker가 바깥입니다. 이때는 반대 현상이 생깁니다. 하위 서비스가 죽어도 서킷이 늦게 열리고, 재시도 트래픽이 그만큼 더 나갑니다. 그래서 이 선택을 할 때는 다음을 함께 맞춰야 합니다.

- `failureRateThreshold`를 낮춘다(예: 30%).
- `minimumNumberOfCalls`를 작게 잡아 빨리 판정한다.
- 재시도는 **한 계층에서만** 한다(4.4 참고).

### 4.3 코드로 순서를 직접 제어하기

어노테이션 대신 데코레이터를 직접 조립하면 순서가 코드에 드러납니다. 바깥에 오는 것이 먼저 감싸는 쪽입니다.

```java
Supplier<Invoice> call = () -> billingClient.charge(orderId);

// 기본과 같은 순서: Retry가 바깥 → 서킷은 시도마다 실패를 센다
Supplier<Invoice> retryOutside = Retry.decorateSupplier(
        retry, CircuitBreaker.decorateSupplier(circuitBreaker, call));

// 반대 순서: CircuitBreaker가 바깥 → 재시도 묶음이 1건
Supplier<Invoice> circuitBreakerOutside = CircuitBreaker.decorateSupplier(
        circuitBreaker, Retry.decorateSupplier(retry, call));
```

이 방식의 장점은 순서가 리뷰에서 보인다는 것입니다. `application.yml`의 숫자 두 개는 리뷰에서 지나치기 쉽습니다.

주의할 점도 있습니다. 같은 클래스 안에서 `this.other()`로 호출하면 프록시를 타지 않아 어노테이션이 **조용히 무시**됩니다. 서킷 브레이커가 안 걸린 것 같으면 첫 번째로 확인할 곳입니다.

## 5. 재시도 폭풍을 막는 다섯 가지

`RetryConfig`의 기본값은 `maxAttempts = 3`(최초 호출 포함), `waitDuration = 500ms` 고정입니다. 그리고 **모든 예외를 재시도 대상으로 봅니다.** 이 세 가지가 조합되면 폭풍이 만들어집니다.

```mermaid
flowchart TB
  U["사용자 · 외부 클라이언트<br/>재시도 3회"] --> G["API Gateway<br/>재시도 3회"]
  G --> S["우리 서비스 A<br/>Feign/HTTP 재시도 3회"]
  S --> H["하위 서비스 B<br/>처리량 초과"]
  H --> X["응답 지연 · 5xx"]
  X --> S
  X --> G
  X --> U
  N["증폭: 3 × 3 × 3 = 27배<br/>인스턴스 수까지 곱해진다"] -.-> H
```

### 5.1 고정 500ms는 동기화된 재시도다

모든 인스턴스가 같은 순간에 실패하면, 같은 500ms 뒤에 **동시에** 다시 몰립니다. 죽어 가는 서비스에 파도가 규칙적으로 때리는 셈입니다. 지수 백오프에 jitter를 섞으면 그 파도가 흩어집니다.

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

대기 시간은 300ms → 600ms → 1.2s로 늘고, `randomizedWaitFactor: 0.5`면 각 값의 ±50% 범위에서 흔들립니다. 상한(`exponentialMaxWaitDuration`)은 재시도가 요청 예산을 넘지 않게 막는 장치입니다.

`randomizedWaitFactor`는 0과 1 사이여야 하고, 그 밖의 값은 `IllegalArgumentException`으로 애플리케이션이 뜨지 않습니다. `exponentialBackoffMultiplier`를 생략하면 1.5가 기본입니다.

### 5.2 재시도하면 안 되는 예외를 재시도하고 있다

기본값은 모든 예외를 재시도합니다. 그런데 `400 Bad Request`나 잔액 부족 같은 비즈니스 예외는 몇 번을 다시 보내도 결과가 같습니다. 그 재시도는

- 사용자의 응답을 그만큼 늦추고,
- 서킷 브레이커의 실패율을 부풀려 **정상 호출까지 차단**하게 만듭니다.

`ignore-exceptions`에 4xx 계열과 비즈니스 예외를 넣으세요. `retry-exceptions`와 `ignore-exceptions`에 같은 타입을 겹쳐 쓰면 어느 쪽이 이기는지가 버전 설정에 달려 있으니, 한쪽만 쓰는 편이 안전합니다.

### 5.3 비멱등 쓰기는 재시도하지 않는다

결제·주문 생성 같은 `POST`는 재시도가 곧 중복 요청입니다. 네트워크 타임아웃은 "실패"가 아니라 **"결과를 모름"** 입니다. 서버는 결제를 마쳤는데 응답만 유실됐을 수 있습니다.

재시도하려면 요청에 멱등성 키를 붙여 서버가 같은 요청을 한 번만 처리하게 해야 합니다. 키 없이 재시도하는 것은 도박입니다. 설계 방법은 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)에 정리해 두었습니다.

### 5.4 데드라인 안에서만 재시도한다

재시도는 공짜가 아닙니다. 시도 횟수만큼 타임아웃과 백오프가 더해집니다. 요청 예산이 5초일 때를 계산해 봅니다.

```text
시도 1회 비용 = connect 500ms + read 1500ms = 2.0s
재시도 3회 총합 = 2.0 × 3 = 6.0s
백오프 합계 = 300ms + 600ms = 0.9s
최악의 응답 시간 = 6.9s   ← 예산 5초를 이미 넘었다
```

이 계산이 5초를 넘으면, 사용자는 이미 504를 받고 떠난 뒤에 우리는 세 번째 시도를 시작합니다. 선택지는 두 가지입니다. `read-timeout`을 800ms로 줄여 총합을 예산 안에 넣거나, `max-attempts`를 2로 줄이거나. 순서는 항상 **바깥 예산 → 안쪽 타임아웃 → 재시도 횟수**입니다.

### 5.5 한 계층에서만 재시도한다

가장 효과가 큰 규칙입니다. 재시도는 **호출을 소유한 계층 한 곳**에서만 합니다. 게이트웨이가 재시도하면 서비스는 재시도하지 않고, 서비스가 재시도하면 클라이언트는 재시도하지 않습니다. 여러 계층이 각자 재시도하면 곱셈이 됩니다.

게이트웨이·서비스 메시처럼 정책을 중앙에서 관리하는 계층이 있다면 거기서 재시도를 맡기고, 애플리케이션은 멱등성과 서킷 브레이커에 집중하는 편이 단순합니다. gRPC처럼 재시도 예산(`maxTokens`·`tokenRatio`)으로 "전체 요청 대비 재시도 비율"을 제한하는 방식도 같은 사고입니다 — 재시도가 실패를 증폭하지 않도록 상한을 두는 것.

## 6. Fallback — 서킷이 열린 것과 실패한 것을 구분하기

`fallbackMethod`는 예외를 다른 응답으로 바꾸는 장치입니다. 여기서 가장 중요한 구분은 **차단된 호출**(`CallNotPermittedException`)과 **실패한 호출**입니다. 둘은 사용자에게 다른 의미입니다.

```java
@Service
public class BillingService {

    @CircuitBreaker(name = "billing", fallbackMethod = "chargeFallback")
    @Retry(name = "billing")
    public Invoice charge(String orderId, Money amount) {
        return billingClient.charge(orderId, amount);
    }

    // 서킷이 열려 호출 자체가 차단된 경우: "지금은 안 된다"를 정직하게 알린다
    private Invoice chargeFallback(String orderId, Money amount,
                                   CallNotPermittedException e) {
        log.warn("billing circuit open, order={}", orderId);
        return Invoice.pending(orderId);   // 접수 대기 상태로 응답
    }

    // 실제 호출이 실패한 경우: 재시도까지 끝난 뒤의 실패
    private Invoice chargeFallback(String orderId, Money amount, Exception e) {
        log.error("billing failed, order={}", orderId, e);
        throw new BillingUnavailableException(orderId, e);
    }
}
```

폴백 메서드의 규칙은 소스에서 확인할 수 있습니다.

- 원래 메서드와 **같은 이름·같은 반환 타입**, 같은 파라미터에 **마지막에 `Throwable` 하위 타입 하나**를 더한 형태여야 합니다.
- 예외 타입이 여러 개 있으면 **가장 가까운 상위 타입**을 가진 폴백이 선택됩니다(위 예에서 `CallNotPermittedException`은 첫 번째, 나머지는 두 번째).
- 이름을 잘못 적으면 예외가 나지 않고 **WARN 로그만 남고 폴백 없이 원래 예외가 전파**됩니다. `No fallback method match found` 로그를 한 번쯤 보게 되는 이유입니다.

여기에 함정이 하나 더 있습니다. `@Retry`와 `@CircuitBreaker` **양쪽에** `fallbackMethod`를 지정하면, 안쪽(기본 순서에서는 CircuitBreaker)의 폴백이 먼저 동작합니다. 그러면 바깥의 Retry는 그 호출을 **성공**으로 봅니다. 재시도가 필요한 실패가 폴백에 흡수되어 사라지는 것입니다. 폴백은 **가장 바깥 Aspect 하나에만** 지정하세요.

### 6.1 Bulkhead·TimeLimiter와의 조합

서킷 브레이커는 "죽은 서비스"를 막고, 벌크헤드는 "우리 자원"을 지킵니다. 둘은 역할이 다릅니다.

| 장치 | 기본값 | 막는 것 | 언제 쓰나 |
|---|---|---|---|
| CircuitBreaker | 실패율 50%·표본 100 | 죽은 하위 서비스로의 호출 | 원격 의존성이 있을 때 항상 |
| Bulkhead (semaphore) | 동시 25, 대기 0 | 한 의존성이 우리 스레드를 다 잡는 것 | 느린 의존성 옆에서 |
| TimeLimiter | — | 응답 없는 호출이 영원히 남는 것 | 비동기(`CompletionStage`) 호출에 |

`@TimeLimiter`는 **반환 타입이 `CompletionStage`여야** 동작합니다. 동기 메서드에 붙이면 `CompletionStage expected.` 예외가 납니다. 동기 코드에서 시간을 제한하려면 HTTP 클라이언트의 read timeout을 쓰세요. 그쪽이 더 정확하고 스레드도 덜 씁니다.

`Bulkhead`의 기본 `maxWaitDuration`은 **0**입니다. 자리가 없으면 기다리지 않고 즉시 거절합니다. 이 기본값이 대개 옳습니다 — 기다리게 하면 그 시간만큼 스레드가 쌓이니까요.

## 7. 무엇을 봐야 하는가 — 지표와 로그

서킷 브레이커는 "설정하고 잊는" 물건이 아닙니다. 열렸다 닫혔다 하는 것을 봐야 임계값이 맞는지 알 수 있습니다. Micrometer 기준 지표 이름은 다음과 같습니다.

| 지표 | 타입 | 태그 | 읽는 법 |
|---|---|---|---|
| `resilience4j.circuitbreaker.state` | Gauge | `name`, `state` | `state="open"`이 1인 시계열이 있으면 열린 것 |
| `resilience4j.circuitbreaker.calls` | Timer | `name`, `kind` | `kind` = successful·failed·ignored·not_permitted |
| `resilience4j.circuitbreaker.not.permitted.calls` | Counter | `name` | 차단된 호출 수. 서킷이 실제로 일한 양 |
| `resilience4j.circuitbreaker.buffered.calls` | Gauge | `name`, `kind` | 윈도에 쌓인 표본 수 |
| `resilience4j.circuitbreaker.slow.calls` | Gauge | `name`, `kind` | 느린 호출 수 |
| `resilience4j.circuitbreaker.failure.rate` | Gauge | `name` | 표본 부족이면 -1 |
| `resilience4j.retry.calls` | Counter | `name`, `kind` | 성공·실패 × 재시도 유무 4가지 |

`failure.rate`가 **-1**로 보이면 그건 "실패율 -1%"가 아니라 "아직 표본이 부족해 계산하지 않음"입니다. 대시보드에서 -1을 0으로 반올림해 보여 주면 아무도 모릅니다. -1을 그대로 보이게 두세요.

Prometheus에서는 이름이 바뀝니다. 점은 밑줄로, Timer는 `_seconds_count`가 붙습니다.

```text
# 서킷이 열린 인스턴스
resilience4j_circuitbreaker_state{state="open"} == 1

# 최근 5분 차단된 호출 비율
sum by (name) (rate(resilience4j_circuitbreaker_not_permitted_calls_total[5m]))

# 재시도로 실패한 호출 — 폭풍의 신호
sum by (name) (rate(resilience4j_retry_calls_total{kind="failed_with_retry"}[5m]))
```

마지막 지표가 갑자기 올라가면 재시도가 일하고 있다는 뜻이고, 동시에 하위 서비스가 죽어 가고 있다는 뜻입니다. 이때 재시도를 늘리는 것은 악화입니다.

로그는 전이 이벤트로 남깁니다.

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

전이 로그에는 **당시의 실패율과 표본 수**를 같이 남기면 임계값 조정이 쉬워집니다. 이벤트에서 `getCircuitBreaker().getMetrics()`로 읽을 수 있습니다.

## 8. 적용 순서

지금 운영 중인 서비스에 넣는다면 이 순서가 안전합니다.

1. **어느 호출에 무엇이 필요한지 정한다.** 원격 의존성마다 서킷 브레이커, 재시도 가능 여부(멱등성), 요청 예산을 표로 적습니다.
2. **재시도 계층을 하나로 정한다.** 게이트웨이·메시·애플리케이션 중 한 곳만 재시도하게 하고, 나머지는 끕니다.
3. **Aspect 순서를 결정한다.** 기본(Retry 바깥)이면 지표가 부풀고 서킷이 빨리 열립니다. 뒤집으면 지표는 정확하지만 서킷이 늦게 열립니다. 결정한 이유를 주석으로 남깁니다.
4. **`minimumNumberOfCalls`를 트래픽에 맞춘다.** 분당 호출 수 × 1~2분이 되도록 잡고, 100을 그대로 두지 않습니다.
5. **느린 호출 임계값을 켠다.** `slowCallRateThreshold` 50%, `slowCallDurationThreshold`를 read timeout 근처로.
6. **재시도에 지수 백오프와 jitter를 넣는다.** 고정 500ms를 그대로 두지 않습니다.
7. **`ignore-exceptions`로 4xx와 비즈니스 예외를 뺀다.** 서킷 실패율이 오염되지 않게.
8. **데드라인을 계산한다.** `max-attempts × (connect + read) + 백오프 ≤ 요청 예산`.
9. **폴백은 바깥 Aspect 하나에만.** 차단과 실패를 다른 응답으로 구분합니다.
10. **지표와 전이 로그를 대시보드에 올린다.** `state`, `not_permitted`, `failed_with_retry`, `failure.rate`(-1 포함).
11. **`METRICS_ONLY`나 관측 모드로 며칠 돌려 본다.** 임계값이 실제 트래픽에서 타당한지 확인한 뒤 차단을 켭니다.

## 마무리

서킷 브레이커와 재시도는 "장애를 없애는" 도구가 아니라 **장애의 전파를 정하는** 도구입니다. 잘못 설정하면 재시도가 부하 증폭기가 되고, 서킷 브레이커는 열리지 않는 장식이 됩니다.

정리하면 세 문장입니다.

- **기본값을 먼저 의심하라.** `minimumNumberOfCalls 100`과 `slowCallRateThreshold 100%`는 대부분의 서비스에서 "아무것도 하지 않는" 설정입니다.
- **Aspect 순서가 실패의 단위를 정한다.** 기본값은 재시도 1회를 실패 1건으로 세고, 그것이 재시도 폭풍을 막는 의도된 선택입니다. 뒤집는다면 그 이유를 알고 뒤집어야 합니다.
- **재시도는 한 계층, 데드라인 안에서, 멱등한 호출에만.** 이 세 조건을 못 맞추면 재시도를 빼는 편이 낫습니다.

이 세 가지를 갖추면, 하위 서비스가 죽는 날 우리가 받는 것은 27배의 트래픽이 아니라 "이 기능만 잠시 안 됩니다"라는 안내입니다.
