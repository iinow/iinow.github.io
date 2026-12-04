---
layout: post
title: "분산 락 실무 설계 — Redis SET NX와 Redisson Watchdog, Fencing Token까지"
summary: "분산 락은 만능이 아닙니다. 조건부 UPDATE나 유니크 제약으로 끝나는 일은 DB에 맡기고, 정말 락이 필요한 곳만 골라야 합니다. 이 글은 PostgreSQL 비관적·낙관적 락과 Advisory Lock, Redis SET NX PX와 토큰 비교 해제(Redis 8.4 DELEX IFEQ, Lua), Redisson Watchdog의 30초/10초 갱신과 @Transactional 순서 함정, 그리고 Redlock 논쟁과 Fencing Token까지 실무 순서로 정리했습니다."
image: /img/og/distributed-lock-design.png
image_alt: "분산 락 실무 설계 — Redis SET NX와 Redisson Watchdog, Fencing Token까지"
category: 개발
lang: ko
ref: distributed-lock-design
---

<dl class="facts">
  <div><dt>비교 방식</dt><dd>6<small>가지</small></dd></div>
  <div><dt>Watchdog</dt><dd>30<small>초 · 10초 갱신</small></dd></div>
  <div><dt>획득 명령</dt><dd>1<small>회 SET NX PX</small></dd></div>
  <div><dt>Fencing</dt><dd>단조<small> 증가 토큰</small></dd></div>
</dl>

## "재고 1개 남았는데 주문이 두 건"

새벽에 알림이 옵니다. 재고가 하나뿐인 상품에 결제가 두 건 들어왔습니다. 코드에는 분명히 락이 있었습니다. `synchronized`도 있었고, `@Transactional`도 붙어 있었습니다. 서버는 두 대였습니다.

분산 락 이야기는 대개 여기서 시작하지만, 실제로 이 사고의 원인은 락이 아닌 경우가 더 많습니다. 락을 **어디에** 걸었는지, 락으로 **무엇을** 보장하려 했는지가 정의되지 않았기 때문입니다.

락을 설계하기 전에 정해야 하는 것은 딱 하나입니다. **이 락이 없을 때 잃는 것이 무엇인가.**

- **효율성(efficiency)을 위한 락** — 같은 일을 두 번 하면 비용이 두 배가 됩니다. 이메일이 두 번 나가고, 리포트 배치가 두 번 돌고, 외부 API를 두 번 호출합니다. 락이 가끔 실패해도 데이터가 깨지지는 않습니다. 손해는 비용과 사용자 경험입니다.
- **정합성(correctness)을 위한 락** — 락이 실패하면 잔액이 틀어지고, 재고가 음수가 되고, 데이터가 사라집니다. 여기서는 "거의 항상 맞는" 락이 의미가 없습니다. 한 번 틀리면 끝입니다.

이 구분이 이 글의 뼈대입니다. 효율성 목적이면 가장 가벼운 락을 쓰고 실패를 감수하면 됩니다. 정합성 목적이면 락 하나로는 부족하고, **락이 만료된 뒤에도 늦게 도착한 요청을 거부할 장치**가 필요합니다. 그 장치가 Fencing Token입니다.

## 1. 먼저 물어야 할 것 — 이 일에 락이 필요한가

분산 락을 넣기 전에, 그 임계 영역을 **DB의 한 문장**으로 바꿀 수 있는지 확인하세요. 바꿀 수 있다면 락은 필요 없습니다. 락보다 단순하고, 락보다 빠르고, 락보다 정확합니다.

```sql
-- 재고 차감: 조건을 WHERE 에 넣으면 판단과 쓰기가 한 원자 연산이 됩니다
UPDATE product
   SET stock = stock - 1
 WHERE id = 42
   AND stock >= 1;
-- 영향 행 수 0 이면 "재고 없음" — 애플리케이션이 락을 잡을 이유가 없습니다
```

```sql
-- 중복 요청 차단: 유니크 제약이 곧 락입니다
INSERT INTO payment (idempotency_key, order_id, amount)
VALUES ('01J...', 1001, 29000)
ON CONFLICT (idempotency_key) DO NOTHING;
```

읽고-판단하고-쓰는 세 단계를 애플리케이션에서 하면 그 사이가 벌어집니다. 그 벌어진 틈을 DB가 대신 막아 주는 것이 조건부 `UPDATE`, `ON CONFLICT`, 유니크 제약, 시퀀스, `SELECT ... FOR UPDATE`입니다.

```mermaid
flowchart TB
  A["임계 영역 발견"] --> B{"DB 한 문장으로<br/>표현할 수 있나"}
  B -->|"예"| C["조건부 UPDATE<br/>ON CONFLICT DO NOTHING<br/>유니크 제약"]
  C --> C1["락 없음 - 가장 단순하고 빠름"]
  B -->|"아니오"| D{"임계 영역이<br/>한 트랜잭션 안인가"}
  D -->|"예"| E["비관적 락 FOR UPDATE<br/>낙관적 락 version<br/>PG Advisory Lock"]
  D -->|"아니오"| F{"외부 호출·배치·<br/>여러 리소스에 걸침"}
  F -->|"예"| G["분산 락 후보<br/>단일 Redis + 토큰<br/>Redisson Watchdog"]
  G --> H{"실패 시 데이터가<br/>깨지는가"}
  H -->|"효율성 목적"| I["best-effort 락<br/>실패 로그와 재시도"]
  H -->|"정합성 목적"| J["락 + Fencing Token<br/>저장소가 토큰 검증"]
  E --> K["트랜잭션 경계와<br/>커넥션 풀 확인"]
  I --> K
  J --> K
```

락이 정말 필요한 경우는 대체로 이 셋입니다.

1. **DB 트랜잭션 밖의 임계 영역** — 외부 결제 API를 한 번만 호출해야 한다, 메일을 중복 발송하면 안 된다, 배치가 두 노드에서 동시에 돌면 안 된다. DB 트랜잭션은 네트워크 너머의 API 호출까지 감싸 주지 않습니다.
2. **여러 테이블·여러 리소스에 걸친 직렬화** — 주문 테이블, 재고 테이블, 쿠폰 테이블을 한 번에 다루면서 "이 주문 처리"라는 논리적 단위를 잠가야 하는 경우.
3. **DB가 아닌 자원의 보호** — 파일, 오브젝트 스토리지 경로, 스케줄러 잡.

여기에 해당하지 않는데 락을 넣으면, 락을 관리하는 비용과 락이 틀렸을 때의 장애만 남습니다.

## 2. DB 안에서 끝내기 — 비관적 락, 낙관적 락, Advisory Lock

### 2.1 비관적 락 — `FOR UPDATE`

행을 읽는 순간 잠급니다. 같은 행을 노리는 다른 트랜잭션은 대기합니다.

```sql
BEGIN;
SELECT id, stock FROM product WHERE id = 42 FOR UPDATE;
UPDATE product SET stock = stock - 1 WHERE id = 42;
COMMIT;
```

대기는 곧 장애 전파입니다. 커넥션 풀이 10개인데 10개가 락 대기로 묶이면 그 서비스는 그 순간 죽은 것과 같습니다. 그래서 실무에서는 세 가지를 같이 씁니다.

- **`NOWAIT`** — 잠겨 있으면 바로 실패합니다. 사용자에게 "잠시 후 다시"를 주거나, 다른 경로로 우회할 때.
- **`FOR UPDATE SKIP LOCKED`** — 잠긴 행은 건너뛰고 다음 행을 가져옵니다. 큐·아웃박스·배치 워커에서 여러 워커가 같은 테이블을 나눠 처리할 때의 표준입니다.
- **`statement_timeout`** — 무한 대기를 잘라 냅니다. `lock_timeout`을 따로 두면 락 대기만 짧게 끊을 수 있습니다.

```sql
-- 워커 여러 대가 같은 큐를 나눠 가질 때
SELECT id FROM outbox
 WHERE published_at IS NULL
 ORDER BY id
   FOR UPDATE SKIP LOCKED
 LIMIT 50;
```

### 2.2 낙관적 락 — `version` 컬럼

대기 대신 충돌을 감지합니다. 읽을 때의 버전과 쓸 때의 버전이 같아야 반영됩니다.

```sql
UPDATE product
   SET stock = stock - 1, version = version + 1
 WHERE id = 42 AND version = 7;
```

영향 행 수가 0이면 그 사이 누가 먼저 바꾼 것입니다. 충돌률이 낮고 재시도가 싼 작업(설정 편집, 프로필 수정)에는 이 방식이 가장 비용이 적습니다. 반대로 충돌이 잦은 카운터에는 재시도 폭풍이 됩니다.

### 2.3 PostgreSQL Advisory Lock

행이 아니라 **숫자 키**를 잠급니다. 테이블에 행을 만들지 않아도 되고, 트랜잭션과 무관한 임계 영역에도 쓸 수 있습니다.

```sql
-- 트랜잭션 종료 시 자동 해제 (권장)
SELECT pg_try_advisory_xact_lock(842001337);

-- 세션 종료까지 유지 (주의)
SELECT pg_try_advisory_lock(842001337);
```

여기서 실무 사고가 자주 납니다.

- **세션 레벨 락의 누수** — `pg_try_advisory_lock`은 `UNLOCK`이나 세션 종료까지 유지됩니다. 커넥션 풀(HikariCP)에서 커넥션을 반납해도 락은 남습니다. 다음 요청이 그 커넥션을 받으면 자기가 잡지 않은 락을 들고 시작하고, `unlock`을 빠뜨린 요청 하나가 영구 락을 만듭니다. **PgBouncer의 transaction pooling**에서는 세션보다 트랜잭션이 짧아서 더 위험합니다. 트랜잭션이 끝나면 자동 해제되는 `pg_try_advisory_xact_lock`을 기본으로 쓰세요.
- **공유 메모리 풀** — 어드바이저리 락은 `max_locks_per_transaction`(기본 64)으로 결정되는 공유 락 테이블을 씁니다. 락을 대량으로 잡는 코드가 있으면 이 값이 부족해 `out of shared memory`가 납니다. 락 개수를 세는 것이 아니라, 락을 오래 잡는 트랜잭션 수를 줄이는 것이 답입니다.
- **64비트 키 충돌** — `bigint` 하나는 해시 공간이 넓지만 0이 아닙니다. 애플리케이션이 `hash(orderId)`를 넣으면 다른 주문이 같은 키를 받아 서로를 막을 수 있습니다. 충돌은 정합성 문제가 아니라 **불필요한 대기**입니다. 그래도 중요한 키는 테이블 ID와 시퀀스를 조합해 직접 만들거나, 두 개의 `int`를 받는 형태(`pg_try_advisory_xact_lock(classid, objid)`)로 네임스페이스를 나누세요.

## 3. Redis 단일 인스턴스 — `SET NX PX`가 끝내 주는 것과 못 하는 것

DB 밖의 임계 영역이라면 Redis가 가장 흔한 선택입니다. 정석은 명령 하나입니다.

```bash
SET lock:order:123 <random-token> NX PX 30000
```

- **`NX`** — 키가 없을 때만 씁니다. 있으면 `nil`이 오고, 그게 "획득 실패"입니다.
- **`PX 30000`** — 30초 뒤 자동 해제. 프로세스가 죽어도 락이 영원히 남지 않습니다.
- **단일 명령** — `SETNX` 하고 `EXPIRE`를 따로 하면 그 사이에 죽었을 때 TTL 없는 락이 남습니다. `SET ... NX PX`는 그 둘을 원자로 묶습니다.

그리고 **`<random-token>`** 이 핵심입니다. 값이 왜 필요한지는 해제 단계에서 드러납니다.

### 3.1 해제의 함정 — `DEL`은 왜 틀렸나

```bash
DEL lock:order:123        # 이렇게 하면 안 됩니다
```

클라이언트 A가 락을 잡고 30초를 넘게 작업했습니다. TTL이 만료돼 락이 사라졌고, 클라이언트 B가 같은 키를 잡았습니다. 이제 A가 작업을 마치고 `DEL`을 호출합니다. 지워지는 것은 B의 락입니다. B가 아직 일하는 중인데 C가 들어옵니다.

```mermaid
sequenceDiagram
  participant A as 클라이언트 A
  participant R as Redis
  participant B as 클라이언트 B
  participant C as 클라이언트 C
  A->>R: SET lock:order:123 token-A NX PX 30000
  R-->>A: OK
  Note over A: 외부 API 응답이 늦어 30초 초과
  R-->>R: TTL 만료 - 키 자동 삭제
  B->>R: SET lock:order:123 token-B NX PX 30000
  R-->>B: OK
  A->>R: DEL lock:order:123
  Note over R: A가 B의 락을 지움
  C->>R: SET lock:order:123 token-C NX PX 30000
  R-->>C: OK
  Note over B,C: B와 C가 동시에 임계 영역에 있음
```

해결은 "내 값일 때만 지운다"입니다. 읽기와 삭제가 원자적이어야 하므로 Lua로 묶습니다.

```lua
-- KEYS[1] = lock key, ARGV[1] = 내 토큰
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
```

Redis 8.4(2025-11-18 GA)부터는 이걸 명령 하나로 할 수 있습니다.

```bash
DELEX lock:order:123 IFEQ <random-token>
# 삭제했으면 1, 없거나 값이 다르면 0
```

`DELEX`는 `IFEQ`/`IFNE`(값 비교), `IFDEQ`/`IFDNE`(XXH3 다이제스트 비교)를 받고, `IFEQ`는 O(1)입니다. 8.4 이전이라면 Lua가 여전히 표준입니다. 어느 쪽이든 **값 비교와 삭제가 한 번에** 일어나야 한다는 점이 본질입니다.

### 3.2 남는 한계 — 복제 지연과 Failover

Redis 락의 진짜 약점은 해제가 아니라 **획득 직후**에 있습니다. `SET NX PX`는 마스터에만 쓰고, 복제는 비동기입니다.

1. 마스터가 락을 받고 클라이언트 A에게 OK를 줍니다.
2. A가 일을 시작합니다.
3. 마스터가 죽습니다. 복제본에는 그 락이 아직 도착하지 않았습니다.
4. 복제본이 승격하고, 클라이언트 B가 같은 키를 잡습니다.

이 순간 A와 B가 같이 일합니다. Redis 문서도 이 지점을 명시하고, Kleppmann도 같은 지점을 지적합니다. **단일 Redis 락은 효율성 목적에는 충분하고, 정합성 목적에는 충분하지 않습니다.** 정합성이 필요하면 이 글의 마지막 절, Fencing Token이 필요합니다.

## 4. Redisson — 대기 큐와 Watchdog, 그리고 `@Transactional` 순서 함정

`SET NX`만으로는 대기·재시도·연장을 직접 짜야 합니다. Redisson은 그 부분을 `RLock`으로 감쌉니다. 최신 버전은 4.8.0(Maven Central, 2026-10)입니다.

```java
RLock lock = redisson.getLock("lock:order:" + orderId);
boolean acquired = lock.tryLock(3, TimeUnit.SECONDS);   // 최대 3초 대기, leaseTime 없음
if (!acquired) {
    throw new IllegalStateException("주문 처리 중입니다. 잠시 후 다시 시도해 주세요.");
}
try {
    processOrder(orderId);
} finally {
    lock.unlock();      // 반드시 finally, 잡은 스레드만 해제 가능
}
```

### 4.1 대기 방식 — 스핀 락이 아니라 Pub/Sub

직접 구현하면 보통 `while` 루프로 `SET NX`를 재시도합니다. 대기자가 100명이면 초당 수백 번의 헛된 명령이 Redis로 갑니다. Redisson의 `RLock`은 락이 풀릴 때 채널로 알림을 보내고, 대기자는 그 알림을 받고 깨어납니다. 재시도 간격을 튜닝하는 대신 **대기 시간 상한(`waitTime`)** 을 정하는 쪽이 맞습니다.

### 4.2 Watchdog — 인자 하나로 켜지고 꺼진다

`RLock`에서 가장 많이 틀리는 부분입니다.

```java
lock.tryLock(3, TimeUnit.SECONDS);            // leaseTime 없음 → Watchdog ON
lock.tryLock(3, 10, TimeUnit.SECONDS);        // leaseTime 10초 명시 → Watchdog OFF
lock.lock(10, TimeUnit.SECONDS);              // 이것도 Watchdog OFF
```

- **leaseTime을 주지 않으면** Watchdog이 살아 있습니다. 기본 `lockWatchdogTimeout`은 30초이고, 그 1/3인 **10초마다** 만료를 연장합니다. 작업이 5분이 걸려도 락은 유지됩니다. 대신 클라이언트가 죽으면 최대 30초 동안 락이 남습니다.
- **leaseTime을 명시하면** Watchdog은 꺼집니다. 10초짜리 락은 작업이 11초 걸리면 그대로 만료되고, 다른 노드가 들어옵니다. "10초 안에 끝나겠지"는 거의 항상 틀립니다. 외부 API 타임아웃, GC, 커넥션 풀 대기가 겹치면 10초는 순식간입니다.

그래서 기본값은 **leaseTime을 주지 않는 것**입니다. 짧은 lease가 꼭 필요한 경우(장애 복구 시간을 줄여야 하는 경우)라면 작업 상한을 코드로 강제하고, 정합성이 중요하면 Fencing Token을 함께 두세요.

Watchdog도 만능은 아닙니다. 2024년 Redisson 이슈(#5698)에서 갱신이 간헐적으로 누락돼 락이 조기 해제되는 사례가 보고됐고 수정됐습니다. **연장에 의존하는 락은 연장이 실패할 수 있다는 전제로 설계**해야 합니다.

### 4.3 `@Transactional` 안쪽에서 락이 풀리는 문제

Spring에서 가장 조용하고 가장 치명적인 함정입니다.

```java
@DistributedLock(key = "'order:' + #orderId")   // AOP
@Transactional
public void process(Long orderId) { ... }
```

AOP 두 개가 겹치면 실행 순서는 **프록시 체인에서 누가 바깥에 있느냐**로 결정됩니다. 락 AOP가 트랜잭션 안쪽에 있으면 이렇게 됩니다.

```text
락 획득 → 트랜잭션 시작 → 업무 로직 → 락 해제 → 트랜잭션 커밋
                                        ↑
                              여기서 다른 스레드가 들어옴
```

락이 풀린 시점에 아직 커밋 전입니다. 다음 스레드는 락을 잡고 **커밋되지 않은 상태를 읽습니다**. 재고를 다시 1로 보고 또 차감합니다. 갱신 손실이 락을 뚫고 들어옵니다.

```mermaid
flowchart TB
  subgraph W["잘못된 순서 - 락 AOP가 트랜잭션 안쪽"]
    direction LR
    W1["트랜잭션 시작"] --> W2["락 획득"]
    W2 --> W3["업무 로직"]
    W3 --> W4["락 해제"]
    W4 --> W5["트랜잭션 커밋"]
    W4 -.->|"커밋 전 구간에 다른 스레드 진입"| W5
  end
  subgraph R["올바른 순서 - 락이 트랜잭션 바깥쪽"]
    direction LR
    R1["락 획득"] --> R2["트랜잭션 시작"]
    R2 --> R3["업무 로직"]
    R3 --> R4["트랜잭션 커밋"]
    R4 --> R5["락 해제"]
  end
  W5 --> R1
```

해결은 두 가지입니다.

**첫째, 락 AOP의 순서를 트랜잭션보다 바깥으로 올립니다.** Spring의 트랜잭션 어드바이저는 기본 순서가 `Ordered.LOWEST_PRECEDENCE`입니다. 값이 **작을수록 바깥**이므로, 락 AOP에 더 작은 `@Order`를 주면 락이 먼저 걸리고 나중에 풀립니다.

```java
@Aspect
@Order(Ordered.HIGHEST_PRECEDENCE)   // 트랜잭션 어드바이저보다 바깥
@Component
public class DistributedLockAspect {

    private final RedissonClient redisson;

    public DistributedLockAspect(RedissonClient redisson) {
        this.redisson = redisson;
    }

    @Around("@annotation(distributedLock)")
    public Object lock(ProceedingJoinPoint pjp, DistributedLock distributedLock) throws Throwable {
        String key = SpelKey.evaluate(pjp, distributedLock.key());
        RLock lock = redisson.getLock(key);
        if (!lock.tryLock(distributedLock.waitSeconds(), distributedLock.unit())) {
            throw new IllegalStateException("이미 처리 중입니다: " + key);
        }
        try {
            return pjp.proceed();
        } finally {
            if (lock.isHeldByCurrentThread()) {
                lock.unlock();
            }
        }
    }
}
```

**둘째, 트랜잭션 경계를 락 안쪽에서 직접 엽니다.** AOP 순서에 기대지 않으므로 의도가 코드에 그대로 남습니다.

```java
@Service
public class OrderService {

    private final RedissonClient redisson;
    private final TransactionTemplate tx;
    private final OrderRepository orders;

    public OrderService(RedissonClient redisson,
                        PlatformTransactionManager txManager,
                        OrderRepository orders) {
        this.redisson = redisson;
        this.tx = new TransactionTemplate(txManager);
        this.orders = orders;
    }

    public void process(Long orderId) {
        RLock lock = redisson.getLock("lock:order:" + orderId);
        if (!lock.tryLock(3, TimeUnit.SECONDS)) {
            throw new IllegalStateException("이미 처리 중입니다: " + orderId);
        }
        try {
            tx.executeWithoutResult(status -> {
                Order order = orders.findForUpdate(orderId);
                order.confirm();
            });                       // 여기서 커밋
        } finally {
            lock.unlock();            // 커밋 뒤 해제
        }
    }
}
```

주의할 점 하나. `@Order(HIGHEST_PRECEDENCE)`는 **보안·트랜잭션보다도 앞**에 섭니다. 락 획득 전에 인증이 실패해야 하는 경로라면 락을 잡을 필요가 없습니다. 그런 경우 `@Order(Ordered.HIGHEST_PRECEDENCE + 100)`처럼 인증 AOP와 트랜잭션 사이의 값을 고르세요. 숫자를 정했다면 테스트로 순서를 고정하세요 — 이 순서는 코드리뷰에서 보이지 않습니다.

## 5. Redlock과 Fencing Token — 락이 보장하지 않는 것

### 5.1 Redlock이 하려던 일

단일 Redis의 failover 구멍을 메우려고 나온 것이 Redlock입니다.

1. 독립적인 Redis 마스터 **5대**를 준비합니다.
2. 각 노드에 같은 키로 `SET NX PX`를 시도합니다.
3. **과반(3대 이상)** 에서 성공하고, 걸린 시간이 TTL보다 짧으면 획득 성공입니다.
4. 유효 시간은 `TTL - 경과 시간 - 클록 드리프트`로 줄여 잡습니다.

여러 노드가 동시에 죽지 않는 한, 한 대가 죽어도 과반이 남아 락이 유지됩니다. 문제는 **정지(pause)** 입니다.

### 5.2 Kleppmann의 반론 — 시간을 가정하는 락

Martin Kleppmann은 2016년 글에서 Redlock의 안전성이 **동기 시스템 모델**을 가정한다고 지적합니다. 네트워크 지연에 상한이 있고, 프로세스 정지 시간에 상한이 있고, 클록 오차에 상한이 있다는 가정입니다. 이 가정이 깨지면 락은 조용히 깨집니다.

가장 현실적인 시나리오는 GC입니다.

1. 클라이언트 1이 락을 잡고 토큰 33을 받습니다.
2. Stop-the-world GC가 40초 멈춥니다.
3. 그 사이 lease가 만료되고, 클라이언트 2가 토큰 34로 락을 잡습니다.
4. 클라이언트 2가 저장소에 씁니다.
5. GC가 끝난 클라이언트 1이 자기가 아직 락을 들고 있다고 믿고 저장소에 씁니다.

마지막 쓰기가 남의 결과를 덮습니다. 요청이 "늦게 도착"하는 것은 네트워크에서도 똑같이 일어납니다. 락 서비스가 아무리 정확해도, **클라이언트가 자기가 락을 잃었다는 사실을 모르는 시간**이 존재합니다.

antirez의 반론도 있습니다. 값 비교(`SET IFEQ`)와 저장소의 선형성에 기대면 대부분의 경우 충분하다는 주장입니다. 이 논쟁의 실무적 결론은 단순합니다. **락만으로 정합성을 보장하려 하지 말고, 저장소가 최종 판단을 하게 하라.**

### 5.3 Fencing Token — 저장소가 순서를 기억한다

Fencing Token은 락 서비스가 발급하는 **단조 증가 숫자**입니다. 락을 잡을 때마다 33, 34, 35로 올라갑니다. 모든 쓰기 요청에 이 토큰을 싣고, 저장소는 **자기가 본 가장 큰 토큰보다 작은 요청을 거부**합니다.

```mermaid
sequenceDiagram
  participant C1 as 클라이언트 1
  participant L as 락 서비스
  participant C2 as 클라이언트 2
  participant S as 저장소
  C1->>L: 락 획득 요청
  L-->>C1: 승인 - 토큰 33
  Note over C1: Stop-the-world GC 40초
  Note over L: lease 만료
  C2->>L: 락 획득 요청
  L-->>C2: 승인 - 토큰 34
  C2->>S: 쓰기 - fencing_token 34
  S-->>C2: 반영 - 마지막 토큰 34
  C1->>S: 쓰기 - fencing_token 33
  S-->>C1: 거부 - 토큰이 뒤로 갔음
```

저장소 쪽 구현은 한 줄입니다.

```sql
UPDATE account
   SET balance = balance - 1000,
       last_fencing_token = 34
 WHERE id = 7
   AND last_fencing_token < 34;
-- 영향 행 수 0 이면 늦게 도착한 옛 소유자의 요청
```

Redis로 저장소를 만든다면 같은 원리를 `SET`의 `IFEQ`나 Lua 비교로 구현합니다. ZooKeeper라면 `zxid`나 znode 버전이, etcd라면 `revision`이 그대로 펜싱 토큰이 됩니다. **락 서비스가 토큰을 발급하지 못하면, 그 락은 정합성용으로 쓸 수 없습니다.** Kleppmann이 Redlock을 비판한 핵심도 이것입니다 — Redlock은 무작위 값을 쓰지만 그 값에는 순서가 없습니다.

정리하면 역할이 이렇게 나뉩니다.

| 장치 | 막는 것 | 못 막는 것 |
|---|---|---|
| 단일 Redis 락 | 동시 실행으로 인한 중복 작업 | 복제 지연·failover, lease 만료 후 늦은 쓰기 |
| Redlock | Redis 한 대 장애 시의 중복 실행 | 프로세스 정지·클록 점프·네트워크 지연 |
| Fencing Token | 만료 후 늦게 도착한 쓰기 | 토큰을 검사하지 않는 저장소 |
| DB 조건부 UPDATE | 같은 행에 대한 경쟁 자체 | 여러 행·외부 호출에 걸친 임계 영역 |

## 6. 실무 선택 가이드

| 시나리오 | 권장 방식 | 이유 |
|---|---|---|
| 재고 1개 차감, 좋아요 카운터 | DB 조건부 `UPDATE` + 영향 행 수 확인 | 판단과 쓰기가 한 문장, 락 관리 비용 0 |
| 중복 요청 차단 | 유니크 제약 / `ON CONFLICT DO NOTHING` | 제약이 곧 락이고 영원히 유지됨 |
| 설정·프로필 편집 | 낙관적 락(`version`) + 짧은 재시도 | 충돌이 드물고 재시도가 쌈 |
| 큐·아웃박스 워커 | `FOR UPDATE SKIP LOCKED` | 대기 없이 여러 워커가 나눠 처리 |
| 한 트랜잭션 안의 다중 테이블 직렬화 | `pg_try_advisory_xact_lock` | 트랜잭션 종료 시 자동 해제, 커넥션 풀 안전 |
| 외부 API 1회 호출, 배치 잡 1회 실행 | 단일 Redis `SET NX PX` + 토큰 비교 해제 | 임계 영역이 짧고, 실패해도 데이터가 안 깨짐 |
| 같은 일이 길게 돌고 중복 비용이 큼 | Redisson `RLock` + Watchdog(leaseTime 없이) | 대기 큐·자동 연장·재진입 지원 |
| 결제·정산·잔액처럼 틀리면 안 되는 일 | ZooKeeper/etcd 락 또는 DB 락 + **Fencing Token** | 저장소가 최종 순서를 판정 |
| 여러 리전에 걸친 조정 | 합의 기반 시스템 또는 단일 리전 쓰기 고정 | Redis 락은 리전 간 지연을 견디지 못함 |

## 7. 자주 밟는 함정

- **`SETNX`와 `EXPIRE`를 따로** — 그 사이에 프로세스가 죽으면 TTL 없는 락이 영원히 남습니다. `SET ... NX PX`를 쓰세요.
- **`DEL`로 해제** — TTL 만료 뒤 남의 락을 지웁니다. 토큰 비교(Lua 또는 `DELEX ... IFEQ`)를 쓰세요.
- **leaseTime을 습관적으로 명시** — Watchdog이 꺼지고, 작업이 길어지면 락이 먼저 만료됩니다.
- **락 안에서 트랜잭션을 열고 커밋 전에 락 해제** — `@Order`나 `TransactionTemplate`으로 경계를 명시하세요.
- **락 키가 너무 넓음** — `lock:order` 하나로 전체 주문을 잠그면 처리량이 1이 됩니다. `lock:order:{id}`처럼 리소스 단위로 자릅니다.
- **클러스터 해시 태그 누락** — Lua로 여러 키를 다루면 `CROSSSLOT` 오류가 납니다. `lock:{order:123}:saga`처럼 중괄호로 같은 슬롯에 묶으세요.
- **`finally` 없는 `unlock`** — 예외 한 번에 락이 lease 만료까지 남습니다. `isHeldByCurrentThread()` 확인까지 넣으세요.
- **대기 시간 무한** — `tryLock`에 상한을 두고, 실패하면 사용자에게 즉시 알리세요. 무한 대기는 스레드 풀 고갈로 이어집니다.
- **락을 잡고 외부 API 호출** — 외부 타임아웃이 lease보다 길면 락이 먼저 만료됩니다. 외부 호출은 락 밖으로 빼거나, 호출 결과를 멱등하게 만드세요.
- **펜싱 없는 재시도** — "락이 만료됐으니 다시 하면 되지"는 정합성 목적에서는 틀렸습니다. 저장소가 토큰으로 거부해야 합니다.
- **락 획득 실패를 500으로** — 락 경쟁은 장애가 아닙니다. `409`나 `423`, 또는 `429`로 답하고 재시도 시점을 알려 주세요.

## 정리

- 락을 넣기 전에 **DB 한 문장으로 바꿀 수 있는지** 먼저 보세요. 조건부 `UPDATE`와 유니크 제약은 락보다 단순하고 정확합니다.
- 락이 필요하면 **목적을 먼저 정하세요.** 효율성 목적이면 단일 Redis `SET NX PX`로 충분하고, 정합성 목적이면 저장소가 최종 판정을 해야 합니다.
- Redis 해제는 **값 비교와 삭제를 한 번에**. Redis 8.4 이상이면 `DELEX key IFEQ token`, 아니면 Lua입니다.
- Redisson은 대기 큐와 연장을 대신해 주지만, **leaseTime을 주면 Watchdog이 꺼진다**는 사실과 **`@Transactional` 안쪽에서 락이 풀릴 수 있다**는 사실을 먼저 기억하세요.
- 락은 "동시에 하지 않기"를 보장하지만 **"늦게 도착하지 않기"는 보장하지 않습니다.** 정합성이 필요한 자리에는 Fencing Token을 두고, 저장소가 `WHERE last_token < :token`으로 판정하게 하세요.

락은 동시성을 없애는 장치가 아니라, **동시성을 다룰 수 있는 지점으로 모으는 장치**입니다. 어디에 모을지 정하는 것이 설계이고, 그 지점을 지키는 것이 구현입니다.

---

이 글과 함께 보면 좋은 글: [API 멱등성 키 실무 설계](/posts/idempotency-key-design/), [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/), [API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/).
