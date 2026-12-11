---
layout: post
title: "Redis 캐시 실무 설계 — Cache-Aside 정합성부터 스탬피드, Spring Data Redis 4 함정까지"
summary: "캐시는 정합성 문제를 없애지 않고 미룹니다. Cache-Aside에서 왜 값을 고치지 않고 지우는지, DB와 캐시의 순서가 왜 그렇게 정해졌는지, 스탬피드를 Single-Flight와 XFetch로 막는 법, 그리고 Spring Data Redis 4.0이 기본으로 비동기 쓰기를 하고 sync=true를 무시하는 이유를 코드로 정리합니다."
image: /img/og/redis-cache-design.png
image_alt: "Redis 캐시 실무 설계 — Cache-Aside 정합성부터 스탬피드, Spring Data Redis 4 함정까지"
category: 개발
lang: ko
ref: redis-cache-design
---

<dl class="facts">
  <div><dt>put · evict</dt><dd>비동기<small>4.0 기본</small></dd></div>
  <div><dt>immediateWrites</dt><dd>false<small>기본값</small></dd></div>
  <div><dt>락 폴링</dt><dd>50<small>ms</small></dd></div>
  <div><dt>cache-null-values</dt><dd>true<small>Boot 기본</small></dd></div>
</dl>

## "캐시를 붙였더니 30초 동안 가격이 틀렸다"

상품 상세 API가 느려서 TTL 30초짜리 캐시를 붙였습니다. 응답 시간은 200ms에서 8ms가 됐고, DB CPU는 절반으로 떨어졌습니다. 일주일 뒤 운영팀이 물었습니다. "가격 바꾼 게 30초 동안 안 보인다는 문의가 있는데, 원래 그런가요?"

원래 그렇습니다. 캐시를 붙인다는 건 **DB가 가진 단일 진실을 포기하고, "몇 초까지 낡아도 되는가"를 계약으로 정하는 일**입니다. 그 계약을 정하지 않고 TTL만 정하면, 캐시는 성능 문제를 해결하는 대신 정합성 문제를 새로 만듭니다.

그래서 캐시 설계의 첫 질문은 "얼마나 빨라지는가"가 아니라 이 둘입니다.

1. 이 데이터가 낡으면 무엇이 깨지는가? (없는 상품을 보여 주는 것과, 30초 전 가격을 보여 주는 것은 다릅니다)
2. 낡음의 상한을 무엇으로 보장하는가? (TTL인가, 무효화 이벤트인가, 둘 다인가)

이 글은 그 두 질문에 답하는 순서로, 실무에서 반복해서 마주치는 것들을 정리합니다. Cache-Aside의 삭제·순서 규칙, Spring Data Redis 4.0에서 조용히 바뀐 쓰기 동작, 캐시 3대 장애(관통·스탬피드·눈사태)의 방어 패턴입니다.

앞선 글과 이어집니다. 계층별 타임아웃 예산은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/), 캐시가 죽었을 때의 차단은 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/), 커밋과 무효화를 묶는 방법은 [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/)에서 다뤘습니다.

## 1. 캐시 전략 네 가지 — 캐시가 무엇을 책임지는가

전략을 고른다는 건 "읽기와 쓰기를 누가 조율하는가"를 고르는 일입니다.

| 전략 | 읽기 경로 | 쓰기 경로 | 정합성 | 맞는 곳 |
|---|---|---|---|---|
| **Cache-Aside** (Lazy Loading) | 앱이 캐시 조회 → 미스면 DB → 캐시 저장 | DB 갱신 → 캐시 **삭제** | 최종적. TTL이 상한 | 대부분의 조회 API |
| **Read-Through** | 캐시 계층이 로더를 통해 DB 조회 | 캐시가 쓰기를 받아 DB에 반영 | 최종적 | 캐시 클라이언트가 로더를 지원할 때 |
| **Write-Through** | 캐시에서 바로 | 캐시와 DB를 함께(동기) 갱신 | 강함. 단 부분 실패 처리가 필요 | 읽기·쓰기가 모두 잦고 최신이 중요한 소량 데이터 |
| **Write-Behind** (Write-Back) | 캐시에서 바로 | 캐시에 먼저 쓰고 비동기로 DB | 약함. 캐시 유실 = 데이터 유실 | 쓰기 처리량이 최우선인 지표·로그 |

실무 기본값이 Cache-Aside인 이유는 세 가지입니다.

- **캐시가 죽어도 서비스가 죽지 않습니다.** 조회 경로에 "캐시 미스 → DB"가 이미 있으므로, 캐시 장애는 성능 저하로 끝납니다(서킷 브레이커와 폴백을 붙이면 더 분명해집니다).
- **읽힌 것만 캐시에 들어갑니다.** Write-Through는 한 번도 다시 읽히지 않을 데이터까지 캐시에 넣어 메모리를 태웁니다. Cache-Aside는 접근 빈도가 곧 캐시 적중률이 됩니다.
- **캐시를 지워도 데이터는 남습니다.** Redis를 `FLUSHALL` 해도, TTL을 잘못 잡아도 DB가 진실입니다. 이 성질이 사고를 "성능 사고"로 한정해 줍니다.

Write-Behind는 반대 성질이라 매력적입니다. 쓰기를 캐시에만 하면 DB 왕복이 사라지니 처리량이 몇 배가 됩니다. 대신 캐시 노드가 죽는 순간 아직 기록되지 않은 쓰기가 함께 사라집니다. 주문·결제·재고처럼 유실이 곧 사고인 데이터에는 쓰지 않습니다. 쓰기 처리량이 병목이고 유실을 견딜 수 있는 곳(조회수, 최근 본 상품, 로그 집계)에서만 씁니다.

```java
public Product get(long id) {
    String key = "product:v1:" + id;
    Product cached = redis.opsForValue().get(key);
    if (cached != null) {
        return cached;
    }
    Product product = repository.findById(id).orElseThrow(() -> new NotFoundException(id));
    redis.opsForValue().set(key, product, ttlWithJitter(Duration.ofMinutes(10)));
    return product;
}
```

키에 `v1`을 넣은 건 의도적입니다. 값의 스키마나 계산 방식이 바뀌면 `v2`로 올려 새 키 공간을 쓰고, 옛 키는 TTL로 사라지게 합니다. 배포할 때 캐시를 비우는 절차를 만들 필요가 없어집니다.

## 2. Cache-Aside — 갱신이 아니라 삭제

가장 많이 하는 실수가 "DB를 고쳤으니 캐시도 고친다"입니다. 정답은 **캐시를 지우는 것**이고, 그것도 정해진 순서로 지워야 합니다.

### 2.1 값을 덮어쓰지 않는 이유

**첫째, 동시 쓰기에서 순서가 뒤집힙니다.** 두 요청이 같은 키를 갱신한다고 해 봅시다. A가 DB에 `v2`를 쓰고, B가 DB에 `v3`를 씁니다. 그리고 캐시에 쓰는 순서가 뒤집히면 캐시에는 `v2`가 남습니다. DB는 `v3`인데 캐시는 `v2`인 상태가 TTL까지 갑니다. 캐시 쓰기 순서를 DB 커밋 순서와 같게 만드는 보장은 없으므로, 값 update는 어떤 순서로 해도 안전하지 않습니다.

**둘째, 캐시 값을 만드는 비용이 큽니다.** 상품 상세가 상품·재고·쿠폰·리뷰 수를 조합한 결과라면, 쓰기 경로에서 그 조합을 다시 계산해야 합니다. 그 사이 다른 테이블이 바뀌면 캐시에는 어중간한 조합이 들어갑니다. 삭제는 그런 계산을 하지 않습니다. 다음 읽기가 평소의 읽기 경로로 최신 값을 만듭니다.

**셋째, 실패했을 때의 결과가 다릅니다.** update가 실패하면 옛 값이 TTL까지 남습니다. 성공해도 경합에서 진 값이 남을 수 있습니다. delete가 실패해도 결과는 "다음 읽기가 DB를 한 번 더 본다"입니다. **틀린 값을 남기는 것보다 한 번 더 읽는 편이 낫습니다.**

### 2.2 왜 DB를 먼저 쓰고 캐시를 나중에 지우는가

순서를 반대로 하면 창이 넓어집니다.

- **캐시 먼저 삭제** → 그 순간 들어온 읽기가 미스 → DB에서 **아직 커밋 전인 옛 값**을 읽어 캐시에 저장 → 쓰기 커밋 → 캐시에는 옛 값. 이 경합 창은 "삭제 시점 ~ 커밋 시점", 즉 **트랜잭션 길이 전체**입니다. 트랜잭션이 300ms면 300ms 동안 들어온 모든 읽기가 옛 값을 되돌려 놓을 수 있습니다.
- **DB 먼저 커밋 후 삭제** → 남는 경합은 "읽기가 커밋 전에 옛 값을 읽고, 캐시 저장은 삭제 이후에 하는" 경우입니다. 창이 **읽기 한 번의 응답 시간**(수십 ms)으로 줄어듭니다.

두 방식 모두 100%는 아닙니다. DB-first가 남기는 좁은 창을 덮는 것이 아래 보완들입니다.

```mermaid
sequenceDiagram
    participant R as 읽기 요청 A
    participant C as Redis
    participant D as DB
    participant W as 쓰기 요청 B
    R->>C: GET product 100
    C-->>R: miss
    R->>D: SELECT product 100 (가격 1000원)
    W->>D: UPDATE product 100 (가격 2000원)
    D-->>W: commit
    W->>C: DEL product 100
    R->>C: SET product 100 (가격 1000원)
    Note over C,D: 옛 값이 캐시에 다시 들어간다. TTL까지 유지된다
```

읽기 A는 커밋 전에 `1000원`을 읽었고, 저장은 삭제 뒤에 했습니다. DB-first 순서에서도 이 창은 남습니다.

### 2.3 남는 경합을 덮는 네 가지

**① 삭제를 커밋 이후로 미룹니다.** 트랜잭션 안에서 삭제하면 커밋 전에 다른 읽기가 옛 값을 캐시에 넣을 수 있습니다. `@TransactionalEventListener(phase = AFTER_COMMIT)`이나 `TransactionSynchronization.afterCommit()`으로 커밋된 뒤에 지웁니다. 롤백되면 지울 필요도 없습니다.

**② 커밋 후 한 번 더 지웁니다(Delayed Double Delete).** 첫 삭제 직후의 읽기가 옛 값을 다시 넣을 수 있으므로, 읽기+저장에 걸리는 시간(보통 수십~수백 ms)보다 조금 긴 지연 뒤에 한 번 더 지웁니다. 비용은 `DEL` 한 번이고, 구현은 지연 큐나 스케줄러로 충분합니다. 지연보다 오래 걸리는 읽기가 있으면 여전히 남으므로, 이건 TTL과 함께 쓰는 보조 수단입니다.

**③ 무효화를 트랜잭션에 묶습니다(Outbox/CDC).** 커밋과 같은 트랜잭션에 무효화 이벤트를 적고, 별도 소비자가 순서대로 캐시를 지웁니다. 유실이 없고, 재처리와 감사가 가능합니다. 무효화가 업무상 반드시 일어나야 하는 데이터(권한, 재고, 가격)라면 이 방식이 기준입니다. 서비스가 늘어날수록 "어느 서비스가 어떤 캐시를 지우는가"를 한 곳에 모을 수 있다는 점도 큽니다.

**④ TTL은 항상 상한으로 남깁니다.** 위 보완은 모두 창을 좁힐 뿐입니다. 버그·장애·배포 누락으로 무효화가 한 번 새면, 마지막 방어선은 TTL입니다. "무효화가 완벽하니 TTL은 길게"는 순서가 반대입니다. **TTL을 짧게 잡을 수 있는 데이터에만 캐시를 붙이고, 무효화는 TTL을 늘리기 위한 수단으로 씁니다.**

## 3. Spring Data Redis 4.0 — 기본 쓰기가 비동기다

여기서부터는 Spring Boot 4.0 / Spring Data Redis 4.0(2025-11-14 GA) 기준입니다. 3.x에서 올라온 애플리케이션이 조용히 다르게 동작하는 지점이 두 개 있습니다.

첫 번째는 `RedisCacheWriter`의 쓰기 동작입니다. **`RedisConnectionFactory`가 `ReactiveRedisConnectionFactory`를 구현하면, 기본 `RedisCacheWriter`가 `put`, `evict`, `clear`를 비동기(fire-and-forget)로 실행합니다.** 기본 드라이버인 `LettuceConnectionFactory`가 이를 구현하고, Redisson의 팩토리도 구현합니다. `JedisConnectionFactory`는 구현하지 않습니다. 즉 **리액티브 코드를 한 줄도 쓰지 않은 평범한 Spring Boot 애플리케이션도, Boot 4로 올리면 캐시 쓰기가 비동기가 됩니다.**

```mermaid
sequenceDiagram
    participant S as 서비스 스레드
    participant W as RedisCacheWriter
    participant N as Lettuce 이벤트 루프
    participant C as Redis
    S->>W: cache.put(key, value)
    W->>N: store(...) CompletableFuture 반환
    W-->>S: 즉시 반환 (Redis에는 아직 없음)
    S->>C: 같은 키를 다시 읽음
    C-->>S: null (미스, DB 재조회)
    N->>C: SET key value
```

코드로는 `put`이 이렇게 갈라집니다.

```java
// DefaultRedisCacheWriter (4.0) - 요약
if (writeAsynchronously()) {
    asyncCacheWriter.store(name, key, value, ttl).thenRun(() -> statistics.incPuts(name));
} else {
    execute(name, connection -> { doPut(connection, name, key, value, ttl); return "OK"; });
}
```

비동기 경로에는 **오류 처리가 없습니다.** `thenRun`으로 통계만 올리므로, Redis가 거부하거나 연결이 끊겨도 예외가 호출자에게 오지 않고 로그도 남지 않습니다.

실무에서 이게 문제가 되는 장면은 세 가지입니다.

- **캐시 워밍업 배치.** 짧게 도는 배치가 캐시를 채우고 종료하면, 컨텍스트가 닫히면서 Lettuce 이벤트 루프가 꺼지고 아직 전송되지 않은 쓰기가 유실됩니다. 이후 본 애플리케이션은 전부 미스로 시작합니다. 재현이 들쭉날쭉해서 원인을 찾기 어렵습니다(spring-data-redis #3348이 이 사례를 다룹니다).
- **쓰기 직후 같은 키 읽기.** 무효화 후 바로 다시 채우는 코드는 `put` 직후 `get`을 하므로, 아직 반영되지 않은 캐시를 미스로 읽고 DB를 한 번 더 칩니다. 캐시를 붙여 줄이려던 부하가 역으로 늘어납니다.
- **삭제 직후 읽기.** 무효화가 아직 도착하지 않아 옛 값이 잠깐 보입니다. 창은 짧지만 "절대 옛 값이 보이면 안 되는" 데이터에는 맞지 않습니다.

강한 정합성이 필요한 캐시는 writer를 직접 만들어 넘깁니다.

```java
@Bean
RedisCacheManagerBuilderCustomizer immediateCacheWrites(RedisConnectionFactory connectionFactory) {
    return builder -> builder.cacheWriter(
            RedisCacheWriter.create(connectionFactory,
                    configurer -> configurer.immediateWrites()));
}
```

`evictIfPresent`와 `invalidate`는 설정과 무관하게 **동기**입니다. 무효화만 즉시 반영되면 되는 곳이라면 캐시 API의 이 두 메서드를 쓰는 편이 낫습니다. `Cache.evictIfPresent(key)`는 "지금 지웠다"를 보장하고, `Cache.invalidate()`는 전체를 동기로 비웁니다.

주의할 점이 하나 있습니다. 공식 문서는 **리액티브 드라이버에서 `immediateWrites()`가 블로킹을 만든다**고 명시합니다. 리액티브 파이프라인 안에서 캐시를 쓴다면 즉시 쓰기가 이벤트 루프를 막을 수 있으므로, 리액티브 경로와 블로킹 경로의 캐시 매니저를 분리하는 편이 안전합니다.

그리고 Boot의 기본 직렬화도 한 번은 확인해야 합니다. Boot가 자동 구성하는 `RedisCacheConfiguration`은 값을 `JdkSerializationRedisSerializer`로 직렬화합니다. 클래스가 `Serializable`이어야 하고, 페이로드가 크고, 자바 버전·클래스 변경에 취약합니다. 4.0에서는 Jackson 3 기반 `GenericJacksonJsonRedisSerializer`가 새로 들어왔고, 기존 `GenericJackson2JsonRedisSerializer`·`Jackson2JsonRedisSerializer`는 4.0에서 deprecated(forRemoval)입니다. 캐시 값은 JSON으로 두는 편이 관측과 마이그레이션 모두에 낫습니다.

## 4. `@Cacheable(sync = true)`가 아무것도 하지 않는 이유

두 번째 함정입니다. `sync = true`는 "같은 키의 동시 미스를 하나의 로딩으로 합친다"는 약속입니다. 문제는 **그 약속을 캐시 구현이 지켜야 한다**는 점입니다.

Spring은 `sync = true`일 때 `Cache.get(key, Callable)`로 로딩을 넘깁니다. Redis 쪽 구현은 `RedisCacheWriter.get(name, key, valueLoader, ttl, ...)`인데, 이 메서드가 락을 잡는 조건은 하나뿐입니다. **writer가 locking 모드일 때.**

Boot가 자동 구성하는 캐시 매니저는 `RedisCacheManager.builder(connectionFactory)`로 만들어지고, 이 빌더는 `RedisCacheWriter.nonLockingRedisCacheWriter(connectionFactory)`를 씁니다. 즉 **기본 설정에서 `sync = true`는 Redis 입장에서 아무 의미가 없습니다.** 같은 키로 동시에 100건이 미스 나면 DB에 100번 갑니다. `sync = true`를 붙였으니 괜찮다고 믿은 코드가 정확히 스탬피드에 노출됩니다.

락을 켜면 어떻게 되는지가 더 중요합니다.

```java
RedisCacheWriter writer = RedisCacheWriter.create(connectionFactory,
        configurer -> configurer.enableLocking(lock -> lock.sleepTime(Duration.ofMillis(10))));
```

락 키는 `createCacheLockKey(name)`이 만들고, 값은 **`캐시 이름 + "~lock"`** 입니다. 키 단위가 아니라 **캐시 이름 단위**입니다. 여기에 세 가지가 겹칩니다.

- **기본 폴링이 50ms입니다.** 락을 못 잡은 스레드는 50ms마다 존재를 확인합니다(`sleepTime`을 주지 않으면 `enable`이 50ms로 채웁니다).
- **락 TTL 기본값이 `TtlFunction.persistent()`입니다.** 즉 만료가 없습니다. 락을 잡은 프로세스가 죽으면 그 캐시의 락은 영원히 남습니다.
- **락이 있는 동안 그 캐시의 모든 연산이 기다립니다.** `execute()`가 연산마다 `checkAndPotentiallyWaitUntilUnlocked(name)`를 호출하므로, 한 키를 재계산하는 동안 같은 캐시 이름의 **다른 키 읽기·쓰기까지** 대기합니다.

상품 캐시 하나에 100만 건이 들어 있고 그중 인기 상품 하나가 만료됐다면, 그 재계산이 끝날 때까지 다른 상품 조회도 같은 락을 기다립니다. 동시성이 캐시 이름 하나로 직렬화되는 셈입니다.

그래서 실무에서는 이렇게 나눕니다.

- **캐시 이름을 지연 특성과 갱신 주기로 쪼갭니다.** `product:detail`, `product:stock`처럼 성격이 다른 것은 다른 이름을 씁니다. 한 이름을 공유하는 순간 락도 공유됩니다.
- **락을 쓸 거면 TTL을 반드시 줍니다.** `lockTimeout`으로 재계산 최대 시간보다 조금 긴 TTL을 겁니다(예: p99 재계산 3초 → 락 TTL 10초). 그래야 프로세스 크래시가 그 캐시의 영구 정지로 번지지 않습니다.
- **핫키 보호는 `sync = true`에 맡기지 않습니다.** 키 단위로 합치는 문제는 응용 계층의 Single-Flight(6절)나 키 단위 분산 락으로 풉니다. `sync = true`는 캐시 이름 단위 락이라는 성질 때문에 핫키 하나를 지키려다 캐시 전체를 세우기 쉽습니다.

## 5. 캐시 3대 장애 — 관통·스탬피드·눈사태

세 장애는 이름이 비슷해서 자주 섞입니다. 원인이 다르고, 방어도 다릅니다.

| 장애 | 언제 | 증상 | 1차 방어 |
|---|---|---|---|
| **관통** (Penetration) | **없는** 키를 반복 조회 | 매번 DB. 캐시가 있으나 마나 | 입력 검증, 짧은 TTL의 null 캐시, 대량이면 Bloom Filter |
| **스탬피드** (Breakdown) | **핫키**가 만료된 순간의 동시 미스 | DB 순간 폭주, 타임아웃 연쇄 | Single-Flight, 락 획득 후 재확인, XFetch 조기 재계산 |
| **눈사태** (Avalanche) | **대량 키**가 동시에 만료 / Redis 자체 장애 | 캐시 전체 실효, DB 과부하 | TTL 지터, L1+L2 2단 캐시, 서킷 브레이커와 폴백 |

아래는 읽기 경로에 이 방어를 모두 넣은 모습입니다. 위에서부터 싸고 빠른 방어를 두고, 아래로 갈수록 비싼 연산입니다.

```mermaid
flowchart TB
  R["요청"] --> L1{"L1 Caffeine hit?"}
  L1 -->|hit| RET["값 반환"]
  L1 -->|miss| SF{"같은 키 로딩 중?"}
  SF -->|있음| WAIT["진행 중 Future 대기"]
  WAIT --> RET
  SF -->|없음| LEAD["putIfAbsent로 리더 등록"]
  LEAD --> L2{"L2 Redis hit?"}
  L2 -->|hit| FILL["L1 채우고 반환"]
  FILL --> RET
  L2 -->|miss| XF{"XFetch 조기 재계산<br/>또는 분산 락 획득?"}
  XF -->|획득| DB["DB 조회"]
  XF -->|실패| FB["직전 값 또는 짧은 대기"]
  FB --> RET
  DB --> PUT["TTL 지터로 L2 저장 후 L1 저장"]
  PUT --> RET
```

### 5.1 관통 — 없는 값을 계속 물어볼 때

존재하지 않는 ID로 요청이 오면 캐시는 매번 미스이고, 그 미스는 그대로 DB로 갑니다. 악의적이면 그게 초당 수천 건이 됩니다. 방어는 세 단계입니다.

- **입력 검증.** ID 형식·범위를 먼저 거릅니다. `long`이어야 할 ID에 문자열이 오거나, 음수·0이 오는 요청은 DB까지 갈 이유가 없습니다.
- **null도 짧게 캐시합니다.** "없음"을 30초~1분 캐시하면 같은 요청 1만 건이 DB를 1번 칩니다. 존재하게 될 수 있는 데이터라 TTL은 짧게 잡습니다. Spring Boot는 `spring.cache.redis.cache-null-values` 기본값이 `true`라 null이 그대로 캐시됩니다 — 기능은 켜져 있고, TTL을 정하는 것이 일입니다.
- **대량이면 Bloom Filter.** 존재 가능한 키를 메모리에 두고, "확실히 없음"인 요청을 DB 앞에서 자릅니다. 오탐(있는데 없다고 할 수 있음)은 허용되지만 미탐은 없습니다. 삭제가 어려우므로 재구축 주기를 정해 두고, 키 개수가 수백만 이상일 때만 씁니다.

### 5.2 스탬피드 — 핫키 하나가 만료된 순간

트래픽이 몰리는 키가 만료되면, 그 순간의 모든 요청이 동시에 미스가 되어 같은 DB 쿼리를 동시에 던집니다. 1000 QPS의 키라면 재계산 1초 동안 1000개의 같은 쿼리가 나갑니다. DB가 느려지고, 느려진 만큼 미스가 길어지고, 미스가 길어진 만큼 쿼리가 쌓입니다.

방어는 "같은 키의 재계산을 몇 개로 제한하는가"로 요약됩니다. JVM 안에서는 6절의 Single-Flight, 인스턴스가 여러 개면 7절의 XFetch나 분산 락입니다.

### 5.3 눈사태 — 한꺼번에 만료될 때

같은 시각에 캐시를 채운 키들은 같은 시각에 만료됩니다. 배포 직후 워밍업을 돌렸다면 수십만 키가 정확히 같은 초에 사라집니다. Redis 노드가 죽는 경우도 결과는 같습니다. 캐시가 통째로 비면 모든 요청이 DB로 갑니다.

방어는 TTL을 흩뜨리고, 캐시가 없을 때 DB를 보호하는 것입니다.

```java
Duration ttlWithJitter(Duration base) {
    long baseMillis = base.toMillis();
    long jitter = (long) (baseMillis * 0.1 * ThreadLocalRandom.current().nextDouble());
    return Duration.ofMillis(baseMillis + jitter);   // 10% 안에서 흩뜨린다
}
```

지터만으로는 Redis 장애를 막지 못합니다. 그래서 2단 캐시와 폴백을 함께 둡니다.

- **L1(Caffeine) + L2(Redis).** L1은 각 인스턴스의 힙에 있고 수십 µs에 응답합니다. Redis가 죽어도 L1은 살아 있습니다. 무효화는 Redis Pub/Sub으로 각 인스턴스의 L1을 지웁니다.
- **Pub/Sub은 유실될 수 있습니다.** 구독이 끊긴 사이의 메시지는 사라집니다. 그래서 L1에도 짧은 TTL(예: 1~5초)을 두고, Pub/Sub은 지연을 줄이는 수단으로만 씁니다.
- **폴백에 동시성 제한을 겁니다.** Redis가 죽었을 때 모든 요청이 DB로 가면 2차 장애입니다. 캐시 호출에 서킷 브레이커를 두고, 폴백 경로에도 bulkhead(동시 호출 제한)와 짧은 타임아웃을 겁니다. 폴백은 "직전 값"이나 "빈 값"처럼 싸게 끝나는 쪽이 낫습니다.

### 5.4 캐시 인스턴스는 락·세션과 분리한다

`maxmemory-policy`가 `allkeys-lru`인 인스턴스에 락 키나 세션을 두면, 메모리가 차는 순간 **락이 사라져 상호배제가 깨지고 세션이 로그아웃**됩니다. 캐시는 버려져도 되는 데이터만 담고, 락·세션·큐는 `noeviction` 인스턴스나 별도 인스턴스로 분리합니다. Redis Cluster에서는 데이터베이스 번호 선택이 되지 않으므로 논리 DB 분리도 통하지 않습니다 — 인스턴스를 나눠야 합니다.

## 6. 스탬피드 방어 1 — JVM 안에서 합치기(Single-Flight)

한 인스턴스 안에서 같은 키의 재계산을 하나로 합치는 가장 싼 방법은 `ConcurrentHashMap`입니다. 라이브러리도, 락 서버도 필요 없습니다.

```java
@Component
public class SingleFlight {

    private final ConcurrentHashMap<String, CompletableFuture<Object>> inFlight = new ConcurrentHashMap<>();

    @SuppressWarnings("unchecked")
    public <T> T get(String key, Supplier<T> loader) {
        CompletableFuture<Object> mine = new CompletableFuture<>();
        CompletableFuture<Object> running = inFlight.putIfAbsent(key, mine);

        if (running != null) {
            return (T) running.join();          // 리더가 만든 값을 함께 받는다
        }
        try {
            T value = loader.get();
            mine.complete(value);
            return value;
        } catch (RuntimeException e) {
            mine.completeExceptionally(e);       // 대기자에게도 실패를 전달한다
            throw e;
        } finally {
            inFlight.remove(key, mine);          // 내 항목일 때만 지운다
        }
    }
}
```

읽을 때 조심할 점이 네 가지 있습니다.

- **`putIfAbsent`의 반환값으로 리더를 정합니다.** 리더만 로더를 호출하고, 나머지는 Future를 기다립니다. `computeIfAbsent`를 쓰면 로더가 맵 락 안에서 실행되어 다른 키까지 막히므로 쓰지 않습니다.
- **`remove`는 반드시 2인자로.** `remove(key)`는 내가 아닌 다른 스레드가 새로 등록한 항목을 지울 수 있습니다. `remove(key, mine)`은 값이 내 것일 때만 지웁니다.
- **실패도 전파합니다.** `completeExceptionally`가 없으면 대기자가 영원히 기다립니다. `join()`이 던지는 `CompletionException`은 원인 예외로 풀어서 던집니다.
- **대기에는 상한을 둡니다.** `join()` 대신 `get(timeout)`을 쓰고, 타임아웃이면 직접 DB로 가거나 폴백 값을 돌려줍니다. 리더가 느린 DB에 걸려 있으면 대기자까지 함께 묶이기 때문입니다.

인스턴스가 여러 개면 이 구조는 인스턴스마다 하나씩 동작합니다. 인스턴스 10개면 DB 쿼리는 최대 10개까지 동시에 나갑니다. 그 이상 줄이려면 인스턴스 사이의 조율이 필요합니다.

```java
String lockKey = "lock:product:" + id;
String token = UUID.randomUUID().toString();

if (redis.opsForValue().setIfAbsent(lockKey, token, Duration.ofSeconds(10))) {  // SET NX PX
    try {
        Product cached = readCache(key);
        if (cached != null) {
            return cached;                       // 락을 잡고 나서 한 번 더 확인한다
        }
        Product product = repository.findById(id).orElseThrow(() -> new NotFoundException(id));
        writeCache(key, product);
        return product;
    } finally {
        redis.execute(deleteIfValueMatches, List.of(lockKey), token);  // 내 토큰일 때만 DEL
    }
}
return readCacheOrFallback(key);
```

두 가지가 핵심입니다. **락을 잡은 뒤 캐시를 다시 확인**해야 합니다(기다리는 사이 다른 인스턴스가 이미 채웠을 수 있습니다). 그리고 **해제는 반드시 값 비교 후 삭제**여야 합니다. 내 락이 TTL로 만료된 뒤 다른 인스턴스가 잡은 락을 지우면 상호배제가 깨집니다. 비교 후 삭제는 원래 Lua 스크립트로 했는데, Redis 8.4부터는 `DELEX key IFEQ token` 한 줄로 됩니다(9절).

여기에 더해, 락을 못 잡은 요청이 전부 대기하면 그것대로 부하입니다. 락 획득 타임아웃을 짧게(수십 ms) 두고, 실패하면 직전 값(스테일 허용)이나 짧은 대기를 돌려주는 편이 낫습니다.

## 7. 스탬피드 방어 2 — 확률적 조기 만료(XFetch)

분산 락은 정확하지만 비쌉니다. 락 획득·해제에 왕복이 두 번 더 들고, 락을 잡은 하나가 느리면 나머지가 기다립니다. 다른 접근은 **만료되기 전에 미리, 확률적으로 다시 채우는 것**입니다.

XFetch는 Vattani 등이 VLDB 2015에서 정리한 방법입니다. 캐시 값과 함께 "재계산에 걸린 시간(δ)"과 "만료 시각"을 저장하고, 읽을 때마다 아래 조건을 평가합니다.

```
now − δ × β × ln(rand()) ≥ expiry
```

`rand()`는 (0, 1)의 난수이므로 `ln(rand())`는 음수이고, `−δ × β × ln(rand())`는 항상 양수인 "여유 시간"입니다. 만료가 가까울수록 조건이 참이 될 확률이 높아지고, 재계산이 오래 걸리는 키일수록 더 일찍 다시 채웁니다. β는 기본 1이고, 키우면 더 일찍 재계산합니다.

```java
private static final double BETA = 1.0;

record Entry<T>(T value, long computeMillis, long expiresAtMillis) {}

public <T> T get(String key, Duration ttl, Supplier<T> loader) {
    Entry<T> entry = read(key);                       // value, δ, expiry를 함께 읽는다
    if (entry != null) {
        double lead = -entry.computeMillis() * BETA * Math.log(ThreadLocalRandom.current().nextDouble());
        if (System.currentTimeMillis() + lead < entry.expiresAtMillis()) {
            return entry.value();
        }
    }
    long start = System.nanoTime();
    T fresh = loader.get();
    long took = (System.nanoTime() - start) / 1_000_000;
    write(key, new Entry<>(fresh, took, System.currentTimeMillis() + ttl.toMillis()), ttl);
    return fresh;
}
```

논문의 결과가 흥미롭습니다. 지수 분포를 쓰면 재계산 1회 시간을 단위로 잴 때 **재계산에 참여하는 프로세스 수를 상수 수준(λ=1에서 약 2.4)** 으로 줄이면서, 조기 만료 폭은 `log n`에 그친다고 증명합니다. 균등 분포(Perl CHI 방식)는 스탬피드를 √n으로 줄이려면 √n만큼 일찍 만료시켜야 해서, 하루 한 번 재계산하는 키에는 쓸 수 없습니다.

실무에서 주의할 점은 세 가지입니다.

- **δ를 저장해야 합니다.** 재계산 시간을 모르면 δ를 고정값으로 두게 되고, 실제보다 작으면 조기 만료가 거의 일어나지 않습니다. 값과 함께 δ를 넣고, 변동이 크면 최근 n회 평균을 씁니다.
- **조기 재계산은 "동시에 하나"를 보장하지 않습니다.** 확률적으로 줄일 뿐입니다. 정합성이 중요한 데이터에는 락과 함께 씁니다.
- **β를 키우면 신선도가 떨어집니다.** 만료보다 일찍 값을 갈아치우므로 트래픽은 줄고, 대신 "TTL보다 이른 시점의 값"을 보게 됩니다. TTL을 계약으로 삼는 데이터라면 β를 1 근처로 둡니다.

## 8. Redis 8.4 — 캐시 운영에 바로 쓰이는 변화

Redis 8.4는 2025-11-18 GA입니다. 캐시를 운영하는 입장에서 쓸 만한 것이 네 가지 들어왔습니다.

**`MSETEX` — 여러 키와 TTL을 한 번에.** `MSETEX numkeys key value [key value ...] [NX | XX] [EX | PX | EXAT | PXAT | KEEPTTL]`. 기존에는 `MSET` + `EXPIRE`를 파이프라인으로 보내거나 Lua를 썼습니다. 이제 한 명령으로 원자적으로 씁니다. 목록 화면의 캐시 여러 개를 같은 TTL로 채울 때, 부분 성공으로 TTL이 어긋나는 상태를 없앨 수 있습니다. `NX`/`XX` 조건을 붙이면 "하나라도 있으면 전부 쓰지 않는다" 같은 규칙도 서버에서 처리됩니다.

**`SET`의 CAS 확장과 `DELEX`.** `SET key value IFEQ old`는 값이 `old`일 때만 씁니다. `IFNE`, 그리고 값 대신 해시로 비교하는 `IFDEQ`/`IFDNE`도 있습니다. `DELEX key IFEQ token`은 값이 일치할 때만 지웁니다. 6절의 락 해제 Lua 스크립트가 한 줄이 되고, 낙관적 동시성 제어(읽고 → 고치고 → 바뀌지 않았으면 쓰기)를 스크립트 없이 구현할 수 있습니다. 해시 비교는 `XXH3`이고, `DIGEST key`로 서버 쪽 값을 계산해 클라이언트가 큰 값을 들고 있지 않아도 됩니다.

**I/O 스레딩 처리량 개선.** 릴리스 노트 기준으로 캐시 워크로드(10% `SET`, 90% `GET`, 4코어)에서 30% 이상 처리량이 늘었습니다. 명령 실행 자체는 여전히 단일 스레드이므로, Big Key나 `KEYS`·`SMEMBERS` 같은 O(N) 명령의 비용은 그대로입니다. 이득을 보려면 명령 하나의 크기를 줄이는 것이 먼저입니다.

**`CLUSTER SLOT-STATS`.** 슬롯별 키 수·CPU·네트워크를 볼 수 있어, 핫 슬롯을 찾는 데 `--hotkeys`나 추측에 기대지 않아도 됩니다.

운영 체크리스트로 정리하면 이렇습니다.

- **키 이름 규칙을 정합니다.** `{서비스}:{엔티티}:{버전}:{id}` 형태로 고정하고, 버전을 넣어 배포 시 캐시 세대를 바꿀 수 있게 합니다.
- **Big Key를 만들지 않습니다.** 값이 100KB를 넘거나 컬렉션 원소가 수만 개면, 직렬화 비용·네트워크·삭제 지연이 모두 커집니다. 큰 목록은 쪼개거나 캐시하지 않습니다.
- **`maxmemory-policy`를 데이터 성격에 맞춥니다.** 캐시는 `allkeys-lru`(또는 `allkeys-lfu`), 락·세션·큐는 `noeviction` 인스턴스에 둡니다.
- **히트율과 미스 비용을 함께 봅니다.** 히트율 90%도 미스 10%가 전부 비싼 쿼리면 DB를 죽입니다. 캐시 이름별 히트율(`RedisCacheStatistics`)과 DB 지연을 같이 봅니다.
- **무효화 실패를 지표로 만듭니다.** 3절의 비동기 쓰기는 실패를 조용히 삼키므로, 삭제 요청 수와 실제 키 감소를 비교하거나 `evictIfPresent`의 반환값을 모읍니다.

## 9. 정리 — 순서대로 결정하기

캐시 설계는 코드를 쓰기 전에 정할 것이 다섯 개입니다.

1. **낡아도 되는 시간**을 먼저 정합니다. 그 시간이 TTL이고, TTL을 늘리려면 무효화를 정교하게 만듭니다(반대가 아닙니다).
2. **쓰기 경로**는 DB 커밋 후 캐시 삭제로 통일하고, 삭제는 커밋 이후에 합니다. 더 좁혀야 하면 지연 재삭제나 Outbox를 더합니다.
3. **읽기 경로**에 방어를 층으로 쌓습니다. 입력 검증 → null 캐시 → Single-Flight → (필요하면) 분산 락·XFetch → DB.
4. **Spring Data Redis 4.0의 기본값**을 확인합니다. 비동기 쓰기가 문제가 되는 캐시는 `immediateWrites()`, `sync = true`는 기본 설정에서 무효라는 점을 전제로 설계합니다.
5. **캐시가 죽는 날**을 설계합니다. TTL 지터, L1 캐시, 서킷 브레이커와 폴백, 그리고 캐시 인스턴스 분리까지.

캐시는 성능 도구이면서 동시에 **"언제까지 틀려도 되는가"를 시스템에 새기는 문서**입니다. TTL과 무효화 규칙을 코드가 아니라 설계 문서에 적어 두면, 6개월 뒤 그 데이터를 처음 만지는 사람도 무엇을 믿어도 되는지 알 수 있습니다.
