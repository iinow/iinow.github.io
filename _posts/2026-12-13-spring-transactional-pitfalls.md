---
layout: post
title: "Spring @Transactional 실무 함정 — UnexpectedRollbackException, REQUIRES_NEW, 읽기 전용 라우팅까지"
summary: "체크 예외는 커밋되고, 안쪽에서 터진 예외는 밖에서 삼켜도 조용히 롤백되며, REQUIRES_NEW는 스레드 하나가 커넥션 둘을 쥐게 만듭니다. 프록시·롤백 규칙·풀 고갈·Replica 라우팅·AFTER_COMMIT·OSIV를 소스로 확인했습니다."
image: /img/og/spring-transactional-pitfalls.png
image_alt: "Spring @Transactional 실무 함정 — UnexpectedRollbackException, REQUIRES_NEW, 읽기 전용 라우팅까지"
category: 개발
lang: ko
ref: spring-transactional-pitfalls
---

<dl class="facts">
  <div><dt>기본 프록시</dt><dd>CGLIB</dd></div>
  <div><dt>체크 예외</dt><dd>커밋</dd></div>
  <div><dt>REQUIRES_NEW</dt><dd>2<small>커넥션</small></dd></div>
  <div><dt>풀 공식</dt><dd>N×(C−1)+1</dd></div>
  <div><dt>OSIV 기본</dt><dd>on</dd></div>
</dl>

## "커밋은 성공했는데 주문이 사라졌다"

화요일 밤에 감사 로그를 붙였습니다. 수요일 아침 정산 담당자가 물었습니다. "어제 밤 주문 12건이 장부에 없는데요." 애플리케이션 로그에는 이 한 줄이 있었습니다.

```
org.springframework.transaction.UnexpectedRollbackException:
  Transaction silently rolled back because it has been marked as rollback-only
```

그 위에는 우리 코드가 `try-catch`로 조용히 삼킨 `OutOfStockException`이 있었습니다. 재고가 없어서 실패한 주문은 정상적으로 실패했어야 했고, 감사 로그는 남아야 했습니다. 실제로는 **주문도 감사 로그도 하나도 남지 않았고**, 컨트롤러는 200을 돌려줬습니다.

`@Transactional`은 배우기 쉽고, 그래서 실무에서 가장 자주 잘못 쓰는 애노테이션입니다. 이 글은 운영에서 실제로 깨지는 지점을 여섯 개로 정리합니다.

1. **같은 클래스 안에서 `this.method()`로 부른 메서드의 `@Transactional`이 아무 일도 하지 않았습니다.**
2. **안쪽에서 터진 예외를 바깥에서 삼켰는데, 커밋 시점에 `UnexpectedRollbackException`이 터지고 저장한 것이 전부 사라졌습니다.**
3. **`REQUIRES_NEW` 감사 로그를 붙인 뒤 트래픽이 늘자 `Connection is not available, request timed out after 30000ms`가 시작됐습니다.**
4. **`readOnly = true`를 붙였는데 replica로 가지 않고 primary만 썼습니다.**
5. **`AFTER_COMMIT` 리스너에서 저장한 알림 이력이 조용히 사라졌습니다.**
6. **아무 설정도 하지 않았는데 OSIV가 켜져 있었고, 외부 API를 부르는 동안 커넥션을 쥐고 있었습니다.**

여섯 가지 모두 "애노테이션 하나 붙이면 트랜잭션이 된다"는 모델이 틀렸기 때문에 생깁니다. 트랜잭션은 **프록시를 지난 호출**에만 붙고, **기본 롤백 대상은 런타임 예외뿐**이며, **경계를 넘을 때마다 커넥션이라는 유한한 자원을 하나 더 잡습니다**. 이 글은 그 세 문장을 코드와 소스로 확인합니다.

## 1. `@Transactional`은 메서드가 아니라 호출 경로에 붙는다

### 1.1 프록시가 끼어드는 지점

`@Transactional`은 애노테이션을 읽어서 무언가를 해 주는 마법이 아닙니다. 스프링이 그 빈을 **프록시로 감싸고**, 프록시의 메서드가 호출될 때 `TransactionInterceptor`가 트랜잭션을 열고, 원본 객체(target)의 메서드를 부르고, 결과에 따라 커밋이나 롤백을 합니다. 즉 트랜잭션이 걸리는 것은 **프록시를 통과한 호출**입니다.

```mermaid
flowchart TB
  C["OrderController"] --> P["OrderService 프록시"]
  P --> I["TransactionInterceptor"]
  I --> T["트랜잭션 시작"]
  T --> M["target.placeOrder()"]
  M --> S["this.saveHistory()<br/>프록시를 지나지 않음"]
  S --> X["@Transactional 무시<br/>바깥 트랜잭션에 그냥 참여"]
  M --> H["historyService.save()<br/>별도 빈"]
  H --> P2["HistoryService 프록시"]
  P2 --> I2["REQUIRES_NEW 실행"]
```

프록시를 만드는 방법은 두 가지이고, 스프링 부트의 기본값이 실무에서 중요합니다.

| | JDK 동적 프록시 | CGLIB |
|---|---|---|
| 만드는 방법 | 인터페이스 구현 | 클래스 상속(바이트코드 생성) |
| 주입 타입 | 인터페이스로 주입해야 함 | 구체 클래스로 주입 가능 |
| 못 하는 것 | 인터페이스에 없는 메서드 | `final` 클래스, `final`·`private` 메서드 |
| 부트 기본 | `spring.aop.proxy-target-class=false`일 때만 | **기본** |

스프링 부트 4.0의 `TransactionAutoConfiguration`은 이렇게 갈립니다.

```java
@EnableTransactionManagement(proxyTargetClass = false)
@ConditionalOnBooleanProperty(name = "spring.aop.proxy-target-class", havingValue = false)
static class JdkDynamicAutoProxyConfiguration { }

@EnableTransactionManagement(proxyTargetClass = true)
@ConditionalOnBooleanProperty(name = "spring.aop.proxy-target-class", matchIfMissing = true)
static class CglibAutoProxyConfiguration { }
```

`matchIfMissing = true`가 핵심입니다. **아무 설정도 하지 않으면 CGLIB**이고, 그래서 인터페이스를 구현한 서비스도 클래스 프록시로 감쌉니다. CGLIB는 상속으로 프록시를 만들기 때문에 `final` 메서드에는 개입할 수 없습니다. `final` 메서드에 `@Transactional`을 붙이면 **예외도 경고도 없이** 트랜잭션이 걸리지 않습니다. Kotlin을 쓴다면 클래스가 기본 `final`이라 `kotlin-spring`(all-open) 플러그인이 없으면 같은 일이 클래스 단위로 일어납니다.

### 1.2 자가 호출: 조용히 아무 일도 일어나지 않는다

가장 흔한 형태입니다.

```java
@Service
public class OrderService {

    private final OrderRepository orderRepository;
    private final HistoryRepository historyRepository;

    @Transactional
    public void placeOrder(OrderCommand command) {
        Order order = orderRepository.save(Order.from(command));
        saveHistory(order);          // this.saveHistory(order)와 같다
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void saveHistory(Order order) {
        historyRepository.save(History.of(order));
    }
}
```

`placeOrder`는 프록시를 지나므로 트랜잭션이 열립니다. 하지만 `placeOrder` 안에서 `this`는 **프록시가 아니라 원본 객체**입니다. 그래서 `saveHistory` 호출은 인터셉터를 지나지 않고, `REQUIRES_NEW`는 실행되지 않으며, 그 안의 저장은 바깥 트랜잭션에 그대로 참여합니다. 바깥이 롤백되면 "롤백돼도 남아야 하는 감사 로그"도 같이 사라집니다.

바깥 메서드에 `@Transactional`이 없으면 더 조용합니다. 트랜잭션이 아예 없으니 각 저장이 자기 커밋으로 나가고, 중간에 실패하면 **앞부분만 저장된 상태**가 남습니다.

### 1.3 고치는 세 가지 방법

**첫째, 구조를 나눕니다.** 실무에서 거의 항상 이 답이 맞습니다.

```java
@Service
@RequiredArgsConstructor
public class OrderService {

    private final OrderRepository orderRepository;
    private final OrderHistoryService historyService;   // 별도 빈

    @Transactional
    public void placeOrder(OrderCommand command) {
        Order order = orderRepository.save(Order.from(command));
        historyService.save(order);   // 프록시를 지난다
    }
}
```

**둘째, 경계를 코드로 씁니다.** 호출 한두 곳만 트랜잭션이 필요하거나, 트랜잭션 안에서 외부 API를 부르는 구간을 떼어 내고 싶을 때 좋습니다. 부트는 `TransactionTemplate` 빈을 자동 구성합니다.

```java
@Service
@RequiredArgsConstructor
public class OrderService {

    private final TransactionTemplate txTemplate;
    private final OrderRepository orderRepository;

    public void placeOrder(OrderCommand command) {
        txTemplate.executeWithoutResult(status -> {
            orderRepository.save(Order.from(command));
        });
        // 여기부터는 트랜잭션 밖 — 외부 API 호출, 알림 발송
    }
}
```

**셋째, 프록시를 자기 자신에게 주입합니다.** `@Lazy OrderService self`나 `AopContext.currentProxy()`를 쓰는 방법인데, 권하지 않습니다. `AopContext`는 `exposeProxy = true`가 필요하고, 스레드에 묶인 상태에 의존하며, 비동기·테스트에서 조용히 깨집니다. 구조를 나누는 비용보다 이 장치를 이해하고 유지하는 비용이 큽니다.

### 1.4 걸렸는지 확인하는 법

자가 호출은 눈으로 찾기 어렵습니다. 테스트에서 직접 확인하는 편이 빠릅니다.

```java
@Test
void placeOrder_는_실제_트랜잭션_안에서_돈다() {
    orderService.placeOrder(command);
    // 서비스 내부에 이 한 줄을 임시로 넣어 확인한다
    // assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isTrue();
}
```

`TransactionSynchronizationManager.isActualTransactionActive()`가 `false`면 그 시점에 트랜잭션이 없습니다. `REQUIRES_NEW`가 정말 새 트랜잭션을 열었는지는 `isCurrentTransactionReadOnly()`나 커넥션 풀의 활성 커넥션 수(요청 하나에 2개)로 확인할 수 있습니다.

## 2. 기본 롤백 대상은 런타임 예외뿐이다

### 2.1 체크 예외는 커밋된다

스프링의 기본 롤백 규칙은 `DefaultTransactionAttribute.rollbackOn`에 그대로 적혀 있습니다. 롤백 대상은 **`RuntimeException`과 `Error`** 뿐입니다. 체크 예외(`Exception`, `IOException`, 직접 만든 `BusinessException extends Exception`)는 **커밋**됩니다.

| 던진 예외 | 기본 동작 | 흔한 오해 |
|---|---|---|
| `RuntimeException` 하위 | 롤백 | — |
| `Error` 하위 | 롤백 | — |
| 체크 `Exception` 하위 | **커밋** | "예외가 나면 롤백" |
| `rollbackFor = Exception.class` | 롤백 | — |
| `noRollbackFor = DuplicateKeyException.class` | 커밋 | "항상 롤백" |

이 규칙이 특히 위험한 이유는 **비대칭** 때문입니다. `@Repository`에서 나오는 `DataAccessException`은 런타임 예외라 롤백됩니다. 그래서 "DB가 죽으면 롤백되는데, 우리가 만든 검증 예외에서는 앞부분이 저장된 채 커밋된다"는 상황이 됩니다.

```java
@Transactional
public void approve(Long requestId) throws ApprovalException {
    Approval approval = approvals.findById(requestId).orElseThrow();
    approval.approve();
    pointService.grant(approval);            // 여기까지 DB에 반영
    if (approval.needsReview()) {
        throw new ApprovalException("검토 필요");   // 체크 예외 → 커밋!
    }
}
```

`approve()`가 바뀐 상태와 지급된 포인트가 그대로 커밋되고, 호출자는 "실패했다"는 예외를 받습니다. 다음 재시도에서 포인트가 한 번 더 지급됩니다.

대응은 두 가지입니다. 예외를 런타임으로 만들거나(`class ApprovalException extends RuntimeException`), 그 메서드에만 규칙을 붙입니다.

```java
@Transactional(rollbackFor = ApprovalException.class)
public void approve(Long requestId) throws ApprovalException { ... }
```

### 2.2 전역으로 바꾸는 스위치 (6.2+)

스프링 프레임워크 6.2부터 `@EnableTransactionManagement`에 전역 롤백 정책이 생겼습니다. `RollbackOn` enum의 javadoc은 이렇게 적습니다.

> Indicate the rollback behavior for rule-based transactions without custom rollback rules: default is rollback on unchecked exception, this can be switched to rollback on any exception (including checked).

```java
@Configuration
@EnableTransactionManagement(rollbackOn = RollbackOn.ALL_EXCEPTIONS)
class TransactionConfig { }
```

부트의 자동 구성은 `AbstractTransactionManagementConfiguration` 빈이 이미 있으면 물러나므로, 직접 선언한 이 설정이 이깁니다. 다만 **전역 스위치**라는 점을 분명히 봐야 합니다. `rollbackFor`/`noRollbackFor`가 붙은 메서드는 그 규칙이 우선하지만, 규칙이 없는 모든 메서드의 동작이 바뀝니다. "실패하면 커밋해서 흔적을 남긴다"에 기대던 코드가 있으면 그 코드가 조용히 롤백으로 바뀝니다. 운영 중인 서비스에 켜는 스위치가 아니라, 새 서비스나 테스트로 동작 차이를 확인한 뒤 켜는 스위치입니다.

### 2.3 `UnexpectedRollbackException`의 정체

`PROPAGATION_REQUIRED`(기본값)에서 안쪽 메서드는 **새 트랜잭션을 열지 않고 기존 트랜잭션에 참여**합니다. 참여한 트랜잭션에서 런타임 예외가 나면, 인터셉터는 롤백을 수행하는 대신 **지금 트랜잭션을 rollback-only로 표시**합니다. 물리 트랜잭션의 주인은 바깥이기 때문입니다.

이때 바깥이 예외를 `try-catch`로 삼키고 정상 반환하면, 바깥 인터셉터는 커밋을 시도합니다. 트랜잭션 매니저는 그 시점에 rollback-only 표시를 보고, **커밋을 롤백으로 바꾼 뒤** `UnexpectedRollbackException`을 던집니다.

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant O as OrderFacade
  participant S as StockService
  participant T as TransactionManager
  C->>O: placeOrder()
  O->>T: BEGIN (REQUIRED)
  O->>S: deduct()
  S->>T: 기존 트랜잭션에 참여
  S-->>S: OutOfStockException
  S->>T: setRollbackOnly()
  S-->>O: 예외 전파
  O->>O: try-catch로 삼킴
  O->>T: COMMIT 시도
  T-->>O: UnexpectedRollbackException
```

```java
@Transactional
public void placeOrder(OrderCommand command) {
    orderRepository.save(Order.from(command));
    try {
        stockService.deduct(command.sku(), command.qty());   // 안쪽에서 RuntimeException
    } catch (OutOfStockException e) {
        log.warn("재고 부족, 주문은 유지: {}", command.orderId());   // 여기서 끝난 줄 알았다
    }
}
```

개발자는 "재고 차감만 실패하고 주문은 남는다"고 생각했지만, 실제로는 **주문도 남지 않고**, 예외 메시지도 `OutOfStockException`이 아니라 `Transaction silently rolled back because it has been marked as rollback-only`입니다. 원인 추적이 어려운 이유가 여기 있습니다. 인터셉터는 `Participating transaction failed - marking existing transaction as rollback-only`를 DEBUG로 남기므로, 이 줄을 DEBUG로 켜 두면 원인을 빨리 찾습니다.

올바른 처리 전략은 네 가지입니다.

1. **예외를 그대로 올린다.** 가장 흔한 정답입니다. 부분 실패를 삼키고 싶다면 `try-catch`를 트랜잭션 **바깥**(컨트롤러, `@RestControllerAdvice`)으로 옮깁니다.
2. **실패해야 하는 작업을 별도 트랜잭션으로 분리한다.** `stockService.deduct`에 `REQUIRES_NEW`를 붙이면 그 실패는 자기 트랜잭션에서 끝나고 바깥은 영향받지 않습니다. 대신 3절의 비용을 치릅니다.
3. **명시적으로 롤백을 표시한다.** "이 트랜잭션은 커밋하면 안 된다"를 코드로 남길 때 씁니다.

   ```java
   TransactionAspectSupport.currentTransactionStatus().setRollbackOnly();
   ```
4. **커밋하고 싶다면 `noRollbackFor`를 쓴다.** "예외는 던지되 지금까지의 변경은 남긴다"는 뜻을 명시적으로 적는 방법입니다.

`@Transactional` 안에서 `catch (Exception e) { log.error(...); }`만 하고 넘어가는 코드는, 그 자체로는 아무것도 롤백하지 않는다는 점을 기억해야 합니다. 롤백은 **예외가 프록시 밖으로 나갈 때** 일어납니다.

## 3. `REQUIRES_NEW`: 스레드 하나가 커넥션 두 개를 쥔다

### 3.1 일시 중단(suspend)의 의미

`REQUIRES_NEW`는 "기존 트랜잭션에 참여하지 않고 새로 시작"입니다. 이를 위해 트랜잭션 매니저는 기존 트랜잭션을 **일시 중단**합니다. 스레드에 묶인 리소스(EntityManager, 커넥션 홀더)를 풀어 두었다가, 새 트랜잭션이 끝나면 되돌려 놓습니다.

여기서 중요한 점은 **커넥션이 반납되지 않는다**는 것입니다. 일시 중단은 "이 스레드에서 지금 쓰지 않는다"는 표시일 뿐이고, 물리 커넥션은 바깥 트랜잭션이 끝날 때까지 그대로 점유됩니다. 그래서 `REQUIRES_NEW` 구간에서는 한 스레드가 **물리 커넥션 두 개**를 동시에 잡습니다.

```java
@Service
@RequiredArgsConstructor
public class AuditService {

    private final AuditRepository auditRepository;

    @Transactional(propagation = Propagation.REQUIRES_NEW, timeout = 3)
    public void recordDenied(String actor, String reason) {
        auditRepository.save(AuditLog.denied(actor, reason));
    }
}
```

### 3.2 풀 고갈은 산수다

HikariCP 위키의 "Pool-locking" 절은 이 상황의 공식을 그대로 적어 둡니다.

> The calculation of pool size in order to avoid deadlock is a fairly simple resource allocation formula: **pool size = Tn x (Cm - 1) + 1**. Where Tn is the maximum number of threads, and Cm is the maximum number of simultaneous connections held by a single thread.

`REQUIRES_NEW`를 쓰는 요청은 `Cm = 2`입니다. 요청 스레드가 200개(톰캣 기본 `max-threads`)라면, 데드락을 절대 피하는 풀 크기는 `200 × (2 − 1) + 1 = 201`입니다. 현실적인 풀 크기(10~20)에서는 **풀이 가득 차는 순간 모든 스레드가 두 번째 커넥션을 기다리며 멈춥니다.**

작은 예로 확인해 봅시다. 풀 10개, 동시 요청 10개, 모든 요청이 `REQUIRES_NEW`를 한 번 부른다고 가정합니다.

| 시점 | 활성 커넥션 | 대기 중인 스레드 | 상태 |
|---|---|---|---|
| 요청 5개 진입 | 10 (바깥 5 + 안쪽 5) | 0 | 정상 |
| 요청 10개 진입 | 10 (바깥 10) | 10 | 안쪽 커넥션 대기 |
| `connectionTimeout` 경과 | 10 | 10 | 전부 `SQLTransientConnectionException` |

10개 스레드가 각각 바깥 커넥션을 쥔 채 두 번째를 기다리고, 그 커넥션을 반납할 사람이 없습니다. 30초(하이카리 기본 `connectionTimeout`) 뒤에 전부 실패합니다.

```
java.sql.SQLTransientConnectionException: HikariPool-1 - Connection is not available,
request timed out after 30000ms.
```

이 실패는 **트래픽이 조금 늘면 갑자기** 나타납니다. 부하 테스트에서 20 TPS까지 멀쩡하다가 30 TPS에서 무너지는 식이라, 원인을 코드가 아니라 인프라에서 찾기 쉽습니다.

### 3.3 같은 행을 건드리면 락에서도 만난다

커넥션만의 문제가 아닙니다. `REQUIRES_NEW` 안쪽이 바깥 트랜잭션이 이미 수정한 행을 다시 건드리면, 안쪽은 **바깥 트랜잭션이 쥔 행 락**을 기다립니다. 바깥은 안쪽이 끝나기를 기다리고, 안쪽은 바깥이 끝나기를 기다립니다. 같은 스레드의 두 커넥션이 서로를 기다리는 구조입니다.

PostgreSQL의 `lock_timeout` 기본값은 `0`(무한 대기)이고 `statement_timeout`도 기본 `0`입니다. 그래서 이 상태는 빠르게 실패하지 않고, 커넥션 두 개를 쥔 채로 **영원히** 매달립니다. DB의 데드락 감지기가 두 세션의 교착을 잡아 주는 경우도 있지만, 한쪽이 `SELECT ... FOR UPDATE`가 아니라 단순 `UPDATE` 대기라면 잡히지 않고 `lock_timeout`까지 버팁니다.

### 3.4 언제 `REQUIRES_NEW`가 정당한가

정당한 자리는 좁고 분명합니다.

- **부모가 롤백돼도 남아야 하는 짧은 쓰기.** 감사 로그, 접근 거부 기록, 실패 이력.
- **부모의 락을 건드리지 않는 별도 테이블.** 위 3.3의 교착을 피하는 조건입니다.
- **시간이 짧은 작업.** `timeout`을 반드시 붙여 최악의 대기 시간을 자릅니다.

```java
@Transactional(propagation = Propagation.REQUIRES_NEW, timeout = 3)
public void recordDenied(String actor, String reason) { ... }
```

반대로 **요청 경로 한가운데서 외부 API 호출이나 대량 배치를 `REQUIRES_NEW`로 감싸는 것**은 피해야 합니다. 그 순간 요청 하나가 커넥션 두 개를 잡고, 두 번째 커넥션을 잡는 시간에 외부 API의 타임아웃이 그대로 들어옵니다.

알림·이벤트 발행처럼 "부모 커밋 이후에 확실히 처리"가 목적이라면 `REQUIRES_NEW`보다 **Outbox 패턴**이 낫습니다. 같은 트랜잭션 안에서 outbox 테이블에 적기만 하고, 별도 워커가 커밋된 행만 읽어 발행합니다. 커넥션을 하나 더 잡지 않고, 유실도 없습니다. 자세한 구현은 [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/)과 [타임아웃과 커넥션 풀 설계](/posts/timeout-and-connection-pool-design/)에 정리해 두었습니다.

## 4. `readOnly = true`는 힌트 세 개를 한꺼번에 움직인다

### 4.1 JPA: flush를 멈춘다

`@Transactional(readOnly = true)`를 붙이면 스프링의 `HibernateJpaDialect`가 세션의 flush 모드를 바꿉니다. 소스에는 이유까지 적혀 있습니다.

```java
protected FlushMode prepareFlushMode(Session session, boolean readOnly) {
    FlushMode flushMode = session.getHibernateFlushMode();
    if (readOnly) {
        // We should suppress flushing for a read-only transaction.
        if (!flushMode.equals(FlushMode.MANUAL)) {
            session.setHibernateFlushMode(FlushMode.MANUAL);
            return flushMode;
        }
    }
    ...
}
```

`FlushMode.MANUAL`이 되면 커밋 직전의 자동 flush가 사라집니다. 트랜잭션 전용 EntityManager라면 `session.setDefaultReadOnly(true)`까지 함께 걸려, 로드한 엔티티가 읽기 전용이 되고 더티 체킹 대상에서 빠집니다. 조회만 하는 서비스에 `readOnly = true`를 붙이라는 말은 성능 팁이면서, **실수로 flush가 나가는 것을 막는 안전장치**이기도 합니다.

### 4.2 JDBC: 드라이버가 트랜잭션을 `READ ONLY`로 시작한다

`@Transactional`의 readOnly는 JDBC `Connection.setReadOnly(true)`로도 전달됩니다. PostgreSQL 드라이버(pgjdbc)는 `readOnlyMode` 옵션의 기본값이 `transaction`이라, **`autoCommit = false`이고 readOnly가 true면 `BEGIN READ ONLY`를 보냅니다.** 이때 읽기 전용 트랜잭션에서 쓰기를 시도하면 서버가 거절합니다.

```
ERROR: cannot execute INSERT in a read-only transaction
```

중요한 것은 **타이밍**입니다. 드라이버는 트랜잭션을 시작할 때(`BEGIN`) 이 플래그를 읽습니다. 그래서 readOnly가 트랜잭션 시작 이후에 적용되면, 드라이버는 이미 일반 `BEGIN`을 보낸 뒤이고 서버 쪽 트랜잭션은 읽기 전용이 아닙니다. "readOnly를 붙였는데 replica로도 안 가고 읽기 전용도 아니다"가 되는 흔한 경로입니다.

### 4.3 라우팅: 커넥션을 언제 잡는가가 전부다

Replica 라우팅의 핵심 질문은 하나입니다. **"이 트랜잭션이 읽기 전용인지 아는 시점에 커넥션을 잡는가."**

`AbstractRoutingDataSource`는 `getConnection()`이 호출될 때 `determineCurrentLookupKey()`로 대상을 고릅니다. 그런데 `DataSourceTransactionManager`의 `doBegin`은 **커넥션을 먼저 얻고, 그다음에** readOnly 같은 속성을 커넥션에 적용합니다. 즉 키를 정하는 순간 readOnly 플래그가 아직 서 있지 않습니다. OSIV가 켜져 있으면 요청 시작 시점에 EntityManager가 바인딩되므로 상황이 더 나빠집니다.

`LazyConnectionDataSourceProxy`가 이 문제를 없앱니다. 이 프록시는 트랜잭션 시작 시점에 커넥션을 잡지 않고, **첫 Statement가 실행될 때** 잡습니다. 그 시점에는 readOnly 플래그가 이미 정해져 있으므로 라우팅이 올바르게 동작합니다. javadoc도 이 효과를 명시합니다.

> This DataSource proxy allows to avoid fetching JDBC Connections from a pool unless actually necessary. … As a bonus, this allows for taking the transaction-synchronized read-only flag and/or isolation level into account in a routing DataSource.

6.1.2부터는 읽기 전용 트랜잭션에 쓸 DataSource를 아예 따로 지정할 수 있습니다(`setReadOnlyDataSource`). 라우팅 키를 직접 계산하지 않아도 된다는 뜻입니다.

```mermaid
flowchart TB
  subgraph oldWay ["AbstractRoutingDataSource만 쓸 때"]
    A["트랜잭션 시작"] --> B["getConnection()"]
    B --> C["lookupKey 계산<br/>readOnly 플래그는 아직 없음"]
    C --> D["Primary 커넥션"]
  end
  subgraph newWay ["LazyConnectionDataSourceProxy를 앞에 둘 때"]
    E["트랜잭션 시작"] --> F["커넥션을 잡지 않음"]
    F --> G["첫 Statement 실행"]
    G -->|readOnly true| H["Replica"]
    G -->|readOnly false| I["Primary"]
  end
  oldWay --> newWay
```

```java
@Configuration
class DataSourceConfig {

    @Bean
    DataSource routingDataSource(@Qualifier("primary") DataSource primary,
                                 @Qualifier("replica") DataSource replica) {
        AbstractRoutingDataSource routing = new AbstractRoutingDataSource() {
            @Override
            protected Object determineCurrentLookupKey() {
                return TransactionSynchronizationManager.isCurrentTransactionReadOnly()
                        ? "replica" : "primary";
            }
        };
        routing.setDefaultTargetDataSource(primary);
        routing.setTargetDataSources(Map.of("primary", primary, "replica", replica));
        routing.afterPropertiesSet();
        return routing;
    }

    @Bean
    DataSource dataSource(DataSource routingDataSource) {
        // 커넥션 획득을 첫 Statement까지 미뤄 readOnly 플래그를 볼 수 있게 한다
        return new LazyConnectionDataSourceProxy(routingDataSource);
    }
}
```

라우팅 키를 직접 다루지 않고 6.1.2의 기능만 쓰는 방법도 있습니다.

```java
@Bean
DataSource dataSource(@Qualifier("primary") DataSource primary,
                      @Qualifier("replica") DataSource replica) {
    LazyConnectionDataSourceProxy proxy = new LazyConnectionDataSourceProxy(primary);
    proxy.setReadOnlyDataSource(replica);   // 읽기 전용 트랜잭션에서만 replica
    return proxy;
}
```

### 4.4 라우팅을 켠 뒤에 남는 함정

- **Replica 지연(lag).** 쓰고 바로 읽는 경로에서 방금 저장한 값이 replica에 아직 없습니다. "주문 생성 후 상세 조회"처럼 읽기 직후에 쓰기 결과를 봐야 하는 경로는 primary로 고정해야 합니다. 트랜잭션 하나만 보고 판단할 수 없으니, 요청 단위로 "이 요청은 primary만" 플래그를 두는 방식이 흔합니다.
- **readOnly 트랜잭션 안에서의 쓰기.** 애플리케이션 코드가 실수로 `save()`를 부르면, replica라면 `cannot execute ... in a read-only transaction`으로 죽습니다. 이건 안전장치가 작동한 것이므로, readOnly를 지우지 말고 코드를 고쳐야 합니다.
- **기존 트랜잭션과 설정이 다를 때.** `validateExistingTransaction`을 켜면 readOnly·격리 수준이 기존 트랜잭션과 어긋날 때 `IllegalTransactionStateException`으로 알려 줍니다. 조용히 잘못된 커넥션을 쓰는 것보다 낫습니다.

## 5. `@TransactionalEventListener`의 `AFTER_COMMIT`은 이미 커밋된 뒤다

### 5.1 단계별로 무엇이 가능한가

`@TransactionalEventListener`는 트랜잭션 동기화 단계에 맞춰 리스너를 실행합니다. 기본값은 `AFTER_COMMIT`입니다.

| 단계 | 실행 시점 | 트랜잭션 상태 | 그 안에서의 DB 쓰기 |
|---|---|---|---|
| `BEFORE_COMMIT` | 커밋 직전 | 살아 있음 | 참여해서 함께 커밋 |
| `AFTER_COMMIT` (기본) | 커밋 완료 직후 | 리소스는 묶여 있으나 **더는 커밋 불가** | 조용히 유실 |
| `AFTER_ROLLBACK` | 롤백 직후 | 끝남 | 조용히 유실 |
| `AFTER_COMPLETION` | 둘 다 | 끝남 | 조용히 유실 |

`AFTER_COMMIT`에서 `save()`를 부르면 코드는 예외 없이 지나가고, 조회도 됩니다. 데이터만 사라집니다. 스프링 메인테이너의 답변은 이 현상을 정확히 설명합니다.

> When your `@TransactionalEventListener` method is invoked after the transaction has already been committed, the transaction is still active for the current thread; however, you can no longer commit changes with that transaction.

`TransactionSynchronization.afterCompletion`의 javadoc도 같은 말을 합니다.

> The transaction will have been committed or rolled back already, but the transactional resources might still be active and accessible. As a consequence, any data access code triggered at this point will still "participate" in the original transaction, allowing to perform some cleanup (with no commit following anymore!), unless it explicitly declares that it needs to run in a separate transaction.

### 5.2 이슈 #26974가 남긴 결론

이 동작은 [spring-framework#26974](https://github.com/spring-projects/spring-framework/issues/26974)로 보고됐습니다. 제목 그대로 `AFTER_COMMIT` 리스너의 `save()`가 "조용히 버려지는" 문제였고, 결론은 **버그가 아니라 설계**였습니다. 메인테이너는 "works as designed"으로 닫았다가, 같은 내용을 `TransactionPhase` javadoc에 더 눈에 띄게 적기 위해 다시 열었습니다. 즉 프레임워크가 고쳐 줄 문제가 아니라, 우리가 경계를 이해해야 하는 문제입니다.

### 5.3 고치는 방법

리스너에서 정말로 DB를 써야 한다면, **명시적으로 새 트랜잭션**을 열어야 합니다. 두 가지 형태가 있습니다.

```java
@Component
@RequiredArgsConstructor
public class OrderEventListener {

    private final NotificationRepository notificationRepository;
    private final PlatformTransactionManager txManager;

    @TransactionalEventListener          // AFTER_COMMIT
    public void on(OrderPlacedEvent event) {
        TransactionTemplate template = new TransactionTemplate(txManager);
        template.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        template.executeWithoutResult(status ->
                notificationRepository.save(Notification.of(event)));
    }
}
```

`@Transactional`을 붙인 **별도 빈**을 호출하는 방법도 같은 효과입니다.

```java
@Component
@RequiredArgsConstructor
public class OrderEventListener {

    private final NotificationWriter writer;   // 별도 빈

    @TransactionalEventListener
    public void on(OrderPlacedEvent event) {
        writer.write(event);                   // REQUIRES_NEW가 실제로 적용된다
    }
}
```

```java
@Component
@RequiredArgsConstructor
public class NotificationWriter {

    private final NotificationRepository notificationRepository;

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void write(OrderPlacedEvent event) {
        notificationRepository.save(Notification.of(event));
    }
}
```

여기에 두 가지를 더 붙이는 것이 좋습니다.

- **멱등하게 만든다.** 커밋 후 리스너가 실패하면 재시도 경로가 없습니다. 나중에 별도 워커로 옮길 때를 위해 키를 남겨 두세요.
- **요청 스레드에서 오래 걸리는 일을 하지 않는다.** 리스너는 커밋한 스레드에서 동기로 실행되므로, 여기서 외부 API를 부르면 응답 시간이 그대로 늘어납니다. `@Async`로 넘기면 커넥션 문제는 줄지만, 예외가 어디에도 보고되지 않는 실패 모드가 생깁니다.

"커밋된 사실을 확실히 전달"이 목적이라면 Outbox가 정답입니다. 같은 트랜잭션에서 outbox 행을 쓰고, 별도 워커가 커밋된 행만 발행하면 리스너의 실패 모드 자체가 사라집니다. [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/)과 [멱등성 키 설계](/posts/idempotency-key-design/)를 함께 보면 좋습니다.

## 6. OSIV는 부트 4.0에서도 기본으로 켜져 있다

### 6.1 기본값의 근거

Spring Boot 4.0의 `JpaBaseConfiguration`은 이렇게 선언합니다.

```java
@ConditionalOnBooleanProperty(name = "spring.jpa.open-in-view", matchIfMissing = true)
protected static class JpaWebConfiguration { ... }
```

`matchIfMissing = true` — **설정하지 않으면 켜집니다.** 그리고 값이 `null`이면(즉 사용자가 명시하지 않았으면) 기동할 때 경고를 남깁니다.

```
spring.jpa.open-in-view is enabled by default. Therefore, database queries may be
performed during view rendering. Explicitly configure spring.jpa.open-in-view to disable this warning
```

기본값을 끄자는 제안은 [spring-boot#47547](https://github.com/spring-projects/spring-boot/issues/47547)로 올라왔고, 4.0 직전이라 보류되었습니다.

> We discussed this today and we'd like to review the default setting of `spring.jpa.open-in-view` at some point, but we aren't ready to make any changes this close to 4.0.0-RC1. All things considered, we're going to leave things as they are for now.

### 6.2 무엇이 문제인가

OSIV는 HTTP 요청이 시작될 때 EntityManager를 열고, 요청이 끝날 때 닫습니다. Hibernate는 지연 획득 모드에서 **첫 Statement에서 커넥션을 잡고, EntityManager가 닫힐 때까지 반납하지 않습니다.** 즉 트랜잭션이 끝난 뒤의 뷰 렌더링, 외부 API 호출, 파일 업로드 처리 시간 동안에도 **커넥션 하나를 계속 점유**합니다.

증상은 두 가지로 나타납니다.

- **풀 고갈.** 동시 요청 200개 중 100개가 응답 직전에 외부 API를 3초씩 부르면, 그 3초 동안 커넥션 100개가 놀고 있습니다. 풀이 20개면 요청 대부분이 `Connection is not available`로 죽습니다.
- **숨은 N+1.** 지연 로딩이 뷰에서도 동작하므로, "왜 쿼리가 200번 나가지"를 서비스 계층만 봐서는 알 수 없습니다. OSIV를 끄면 그 자리에서 `LazyInitializationException`이 나고, 문제가 드러납니다.

### 6.3 끄고 나서 할 일

```yaml
spring:
  jpa:
    open-in-view: false
```

끄면 트랜잭션 밖에서 지연 로딩이 즉시 실패합니다. 그 실패를 없애는 방법은 "다시 켜는 것"이 아니라 **필요한 데이터를 트랜잭션 안에서 다 가져오는 것**입니다.

```java
public interface OrderRepository extends JpaRepository<Order, Long> {

    @Query("""
            select o from Order o
            join fetch o.items i
            join fetch i.product
            where o.id = :id
            """)
    Optional<Order> findWithItemsById(Long id);
}
```

```java
@Transactional(readOnly = true)
public OrderDetailResponse get(Long id) {
    return orderRepository.findWithItemsById(id)
            .map(OrderDetailResponse::from)      // DTO로 변환해서 경계 밖으로
            .orElseThrow(() -> new OrderNotFoundException(id));
}
```

`fetch join`이 부적절한 컬렉션 조합이라면 `@EntityGraph`, `@BatchSize`, DTO 프로젝션으로 대응합니다. 중요한 원칙은 하나입니다. **트랜잭션 경계 밖으로 나가는 것은 엔티티가 아니라 DTO**여야 합니다.

OSIV는 서블릿 MVC에만 적용됩니다. 배치·스케줄러·메시지 컨슈머에는 원래 없으므로, "웹에서는 되는데 배치에서 `LazyInitializationException`"이 나는 코드는 이미 설계가 잘못된 코드입니다.

## 7. 배포 전 체크리스트

- [ ] 트랜잭션 경계를 넘는 호출이 **다른 빈**을 지나는가. 같은 클래스 안 호출은 `TransactionSynchronizationManager.isActualTransactionActive()`로 확인한다.
- [ ] `final` 클래스·`final` 메서드에 `@Transactional`을 붙이지 않았는가(Kotlin은 all-open 플러그인 확인).
- [ ] 체크 예외를 던지는 트랜잭션 메서드에 `rollbackFor`가 있는가, 아니면 예외를 런타임으로 바꿨는가.
- [ ] `@Transactional` 안에서 예외를 삼키고 있지 않은가. 삼켜야 한다면 `setRollbackOnly()`를 명시했는가.
- [ ] `REQUIRES_NEW`를 쓰는 경로가 요청 경로에 있는가. 있다면 풀 크기와 동시성으로 `Tn × (Cm − 1) + 1`을 계산했는가.
- [ ] `REQUIRES_NEW` 안쪽이 부모가 잠근 행을 건드리지 않는가.
- [ ] `readOnly = true` 트랜잭션이 실제로 replica로 가는지, 커넥션을 첫 Statement에서 잡는지 확인했는가.
- [ ] 쓰기 직후 읽기가 replica 지연에 걸리지 않는가.
- [ ] `AFTER_COMMIT` 리스너의 DB 쓰기가 `REQUIRES_NEW` 또는 Outbox로 분리되어 있는가.
- [ ] `spring.jpa.open-in-view`를 명시했는가. 껐다면 지연 로딩이 DTO·fetch join으로 해결되어 있는가.

## 마무리

`@Transactional`의 함정은 대부분 **경계에 대한 착각**에서 나옵니다. 프록시를 지나지 않는 호출에는 트랜잭션이 없고, 체크 예외는 커밋되며, 트랜잭션을 새로 열 때마다 커넥션을 하나 더 잡고, 커밋이 끝난 뒤에는 쓸 수 있는 트랜잭션이 없습니다. 이 네 문장을 코드와 소스로 확인해 두면, `UnexpectedRollbackException`도, 30초 뒤의 `Connection is not available`도 훨씬 빨리 원인에 닿습니다.

관련해서 [타임아웃과 커넥션 풀 설계](/posts/timeout-and-connection-pool-design/), [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/), [분산 락 설계](/posts/distributed-lock-design/), [가상 스레드와 Spring Boot 4](/posts/spring-boot-4-virtual-threads/)를 같이 보면 경계 설계가 한 층 더 정리됩니다.
