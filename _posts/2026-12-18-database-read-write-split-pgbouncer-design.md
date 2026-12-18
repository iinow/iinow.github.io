---
layout: post
title: "DB Read/Write 분리와 PgBouncer 실무 설계 — LazyConnectionDataSourceProxy 함정부터 복제 지연, Read-Your-Own-Writes까지"
summary: "DB Read/Write 분리 실무 설계. LazyConnectionDataSourceProxy 함정과 전파, PgBouncer 1.26.2 트랜잭션 풀링·prepared statement, 복제 지연 측정과 hot standby 충돌, Read-Your-Own-Writes 폴백까지."
image: /img/og/database-read-write-split-pgbouncer-design.png
image_alt: "DB Read/Write 분리와 PgBouncer 실무 설계 — LazyConnectionDataSourceProxy 함정부터 복제 지연, Read-Your-Own-Writes까지"
category: 개발
lang: ko
ref: database-read-write-split-pgbouncer-design
---

<dl class="facts">
  <div><dt>PgBouncer</dt><dd>1.26.2</dd></div>
  <div><dt>prepared</dt><dd>200</dd></div>
  <div><dt>대기 한도</dt><dd>30<small>초</small></dd></div>
  <div><dt>RYOW</dt><dd>LSN</dd></div>
</dl>

## DB를 하나 더 붙였는데 읽기가 그대로 주 서버로 간다

트래픽이 늘면 가장 먼저 떠올리는 처방이 **Read/Write 분리**입니다. 쓰기는 Primary, 읽기는 스트리밍 복제본(Replica)으로 보내고, 애플리케이션 앞에는 PgBouncer를 세워 커넥션 수를 줄입니다. 구성도, 설정도 어렵지 않아 보입니다. 그런데 막상 띄워 보면 대시보드의 Replica 읽기 트래픽이 0에 가깝고, Primary의 커넥션 수는 줄지 않습니다.

원인은 대개 세 가지 중 하나입니다. 첫째는 Spring의 커넥션 획득 순서 때문에 **읽기 전용 트랜잭션도 Primary로 새는** 문제, 둘째는 `REQUIRED` 전파와 1차 캐시처럼 **트랜잭션 의미가 라우팅 결정을 덮어쓰는** 문제, 셋째는 PgBouncer의 **Transaction pooling과 prepared statement**가 맞물리며 생기는 오류입니다. 라우팅을 뚫고 나면 이번에는 "방금 저장했는데 다시 열면 없다"는 **복제 지연**과 **Read-Your-Own-Writes(RYOW)** 문제가 기다립니다.

이 글은 Spring Boot 4.2(Framework 7.1)와 PostgreSQL, PgBouncer 1.26.2 조합을 기준으로 다음을 정리합니다.

1. `AbstractRoutingDataSource`와 `LazyConnectionDataSourceProxy`가 왜 갈리는지, 6.1.2+에서 달라진 점
2. 트랜잭션 전파(`REQUIRED`·`REQUIRES_NEW`·`SUPPORTS`)와 readOnly가 만나는 지점
3. PgBouncer 1.26.2 보안 릴리스와 세 가지 풀링 모드, Transaction pooling에서 못 쓰는 기능과 대응
4. LSN 기반 복제 지연 측정과 `max_standby_streaming_delay`·`hot_standby_feedback`의 충돌
5. TTL 핀·LSN 워터마크·`synchronous_commit = remote_apply`·폴백 서킷 브레이커로 RYOW를 지키는 설계

`@Transactional` 자체의 함정은 [Spring @Transactional 실무 함정](/posts/spring-transactional-pitfalls/)에서 따로 다뤘으니, 여기서는 읽기 전용 라우팅 이후의 이야기에 집중합니다.

## 1. 왜 Read/Write 분리가 생각대로 안 도는가 — AbstractRoutingDataSource의 함정

### 1.1 흔히 쓰는 라우팅 구성

가장 널리 퍼진 예제는 두 개의 `DataSource`(Primary·Replica)를 만들고 `AbstractRoutingDataSource`로 감싼 뒤, `determineCurrentLookupKey()`가 `TransactionSynchronizationManager.isCurrentTransactionReadOnly()`를 보고 대상을 고르는 코드입니다.

```java
public class ReadWriteRoutingDataSource extends AbstractRoutingDataSource {
    @Override
    protected Object determineCurrentLookupKey() {
        return TransactionSynchronizationManager.isCurrentTransactionReadOnly()
            ? "replica" : "primary";
    }
}
```

`@Transactional(readOnly = true)`가 붙은 서비스는 Replica로, 나머지는 Primary로 간다는 발상 자체는 맞습니다. 문제는 **그 `determineCurrentLookupKey()`가 호출되는 시점**입니다.

### 1.2 문제는 커넥션 획득 순서다

트랜잭션 시작을 따라가 보면 순서가 이렇게 됩니다.

1. `JpaTransactionManager.doBegin()`이 `EntityManager`를 만들고, `HibernateJpaDialect.beginTransaction()`을 통해 JDBC `Connection`을 **먼저** 얻습니다. 격리 수준·읽기 전용 플래그·flush mode 같은 속성을 커넥션에 걸어야 하기 때문입니다.
2. 이 시점에 `DataSource.getConnection()`이 호출되고, `AbstractRoutingDataSource`는 곧바로 `determineCurrentLookupKey()`를 실행합니다.
3. `TransactionSynchronizationManager.prepareSynchronization()`은 그 **뒤에** 실행됩니다. `isCurrentTransactionReadOnly()`가 `true`가 되는 것은 동기화 속성을 채운 뒤, 즉 2번 이후입니다.

```mermaid
sequenceDiagram
  participant C as 호출자
  participant TM as JpaTransactionManager
  participant D as AbstractRoutingDataSource
  participant P as Primary 풀
  participant S as TransactionSynchronizationManager
  C->>TM: getTransaction(readOnly = true)
  TM->>D: doBegin · getConnection()
  D->>S: isCurrentTransactionReadOnly()
  S-->>D: false · 아직 동기화 전
  D->>P: lookupKey = primary
  TM->>S: prepareSynchronization · readOnly = true
  Note over TM,S: 커넥션은 이미 Primary에 바인딩됨
```

결과적으로 읽기 전용 트랜잭션에서도 키를 고르는 순간 플래그가 서 있지 않아 `false`가 반환되고, 모든 트랜잭션이 Primary로 갑니다. 코드만 보면 완벽해 보이는데 로그와 대시보드에는 흔적조차 남기지 않는 실수입니다. `DataSourceTransactionManager`도 구조가 같습니다 — 커넥션을 먼저 얻고 그다음에 readOnly를 적용합니다. Hibernate는 여기에 더해 `FlushMode` 조정까지 `beginTransaction()` 안에서 하므로, `doBegin()` 초반의 커넥션 획득은 피할 수 없습니다.

### 1.3 LazyConnectionDataSourceProxy로 물리 커넥션 획득을 미룬다

해법은 물리 커넥션을 **첫 `Statement`가 만들어지는 순간까지** 잡지 않는 것입니다. `LazyConnectionDataSourceProxy`가 그 역할을 합니다. 트랜잭션 시작 시에는 `ConnectionProxy` 핸들만 돌려주고, 실제 JDBC 커넥션은 첫 SQL을 보낼 때 얻습니다. 그때는 이미 `prepareSynchronization()`이 끝나 `isCurrentTransactionReadOnly()`가 정확한 값을 돌려줍니다. Javadoc에도 "첫 Statement 생성 전에는 커넥션을 얻지 않는다"고 명시되어 있고, `commit()`/`rollback()`은 Statement가 한 번도 없었다면 커넥션 없이 끝냅니다.

즉 기존 라우팅 코드를 버리지 않아도, 라우팅 `DataSource`를 `LazyConnectionDataSourceProxy`로 한 겹 감싸기만 하면 됩니다.

```java
AbstractRoutingDataSource routing = new ReadWriteRoutingDataSource();
routing.setTargetDataSources(targets);          // "primary", "replica"
routing.setDefaultTargetDataSource(primary);
routing.afterPropertiesSet();

return new LazyConnectionDataSourceProxy(routing);
```

### 1.4 Spring Framework 6.1.2+ — setReadOnlyDataSource 하나로 끝

Spring Framework **6.1.2**부터는 `LazyConnectionDataSourceProxy.setReadOnlyDataSource(replicaDataSource)`가 생겼습니다(이슈 #31785). `AbstractRoutingDataSource`와 `determineCurrentLookupKey()`를 직접 만들 필요가 없습니다. 읽기 전용 트랜잭션에서는 `readOnlyDataSource`에서, 나머지는 기본 대상 `DataSource`에서 커넥션을 지연 획득합니다. Boot 3.2+는 물론 Boot 4.2 / Framework 7.1에서도 그대로 쓸 수 있습니다.

javadoc이 밝힌 세부 동작을 놓치면 오해하기 쉬운 부분이 있어 함께 적어 둡니다.

- 이때 Spring은 `Connection.setReadOnly(boolean)`을 건드리지 않습니다. Replica `DataSource`가 이미 읽기 전용으로 설정돼 있다고 가정하기 때문입니다(PostgreSQL hot standby는 애초에 읽기 전용이고, 또는 replica의 `default_transaction_read_only = on`). Primary와 auto-commit·격리 수준 기본값이 같아야 합니다.
- 읽기 전용 판단은 **Spring이 관리하는 트랜잭션 안**에서만 동작합니다. 트랜잭션 밖이나 `NOT_SUPPORTED`·`SUPPORTS`처럼 트랜잭션이 없는 경로는 기본 대상(Primary)으로 갑니다.
- `TransactionAwareDataSourceProxy`와 함께 쓴다면 그쪽이 **가장 바깥**에 와야 합니다.
- 6.1.2부터는 기본 연결 속성을 첫 커넥션 접근 시점에 초기화하므로, 기동 때 확인하고 싶으면 `checkDefaultConnectionProperties()`를 호출합니다.

### 1.5 설정 코드와 확인 포인트

```java
@Configuration
public class DataSourceConfig {

    @Bean
    @ConfigurationProperties("spring.datasource.primary.hikari")
    public HikariDataSource primaryDataSource() {
        return new HikariDataSource();
    }

    @Bean
    @ConfigurationProperties("spring.datasource.replica.hikari")
    public HikariDataSource replicaDataSource() {
        return new HikariDataSource();
    }

    @Bean
    @Primary
    public DataSource dataSource(HikariDataSource primaryDataSource,
                                 HikariDataSource replicaDataSource) {
        LazyConnectionDataSourceProxy proxy =
            new LazyConnectionDataSourceProxy(primaryDataSource);
        proxy.setReadOnlyDataSource(replicaDataSource);   // 6.1.2+
        return proxy;
    }
}
```

```yaml
spring:
  datasource:
    primary:
      hikari:
        jdbc-url: jdbc:postgresql://pgbouncer-primary:6432/app
        maximum-pool-size: 10
        connection-timeout: 3000
    replica:
      hikari:
        jdbc-url: jdbc:postgresql://pgbouncer-replica:6432/app
        maximum-pool-size: 10
        connection-timeout: 3000
```

확인할 점은 세 가지입니다. `@Primary`가 붙은 `DataSource` 빈이 `JpaTransactionManager`에 주입되는지, `open-in-view`가 꺼져 있는지(2.4절), 그리고 실제로 Replica 커넥션이 잡히는지(Replica에서 `pg_stat_activity`의 `application_name`이나 PgBouncer `SHOW POOLS`로 확인)입니다. 이 프록시가 없을 때 생기는 함정은 [Spring @Transactional 실무 함정](/posts/spring-transactional-pitfalls/)의 읽기 전용 라우팅 절과 같은 이야기입니다.

## 2. 트랜잭션 전파가 라우팅을 뒤집는 순간들

라우팅 자체를 고쳐도, **트랜잭션 경계가 어디에 서 있는지**에 따라 읽기가 Primary로 가거나 쓰기가 Replica로 가서 실패합니다. 라우팅 결정 규칙은 단순하게 "지금 활성화된 Spring 트랜잭션이 `readOnly = true`인가" 하나뿐이기 때문에, 전파(propagation)마다 결과가 달라집니다.

### 2.1 REQUIRED는 readOnly도 합쳐진다

기본 전파인 `REQUIRED`는 이미 진행 중인 트랜잭션이 있으면 **합류**합니다. 트랜잭션 정의는 바깥것이 이깁니다.

| 바깥 트랜잭션 | 안쪽 호출 | 실제 결과 |
|---|---|---|
| `readOnly = false` | `@Transactional(readOnly = true)` (REQUIRED) | 합류 — readOnly 무시, Primary로 감 |
| `readOnly = true` | `@Transactional` (REQUIRED, 쓰기) | 합류 — Replica로 가서 `cannot execute ... in a read-only transaction` 또는 쓰기 실패 |
| `readOnly = true` | `@Transactional(readOnly = true)` | 합류 — Replica |
| `readOnly = true` | `@Transactional(propagation = REQUIRES_NEW)` | 새 트랜잭션 — 새 동기화, 새 커넥션 |

자주 나오는 버그는 두 번째 줄입니다. 주문 조회 API가 `@Transactional(readOnly = true)`로 시작했는데, 조회 로그 저장이나 조회수 증가를 같은 전파의 서비스 메서드로 불러 쓰기를 시도하면 그 쓰기는 Replica로 라우팅됩니다. 애플리케이션 단위 테스트는 H2나 단일 DB로 돌아 통과하고, 운영에서 Replica를 붙이는 순간 터집니다. 해결은 둘 중 하나입니다 — 쓰기 메서드를 `REQUIRES_NEW`로 분리하거나, 바깥 트랜잭션에서 readOnly를 빼고 라우팅을 읽기 메서드 과제 단위로 명시합니다.

### 2.2 REQUIRES_NEW·SUPPORTS와 커넥션 풀

- `REQUIRES_NEW`는 바깥 트랜잭션을 일시 중단하고 **두 번째 커넥션**을 잡습니다. 읽기 트랜잭션(Replica) 안에서 쓰기 트랜잭션(Primary)을 열면 풀 두 곳에서 각각 하나씩 잡고 있는 구조가 됩니다. 동시 요청이 늘면 HikariCP 풀 크기를 넘어 데드락에 가까운 대기가 생깁니다. 커넥션 풀 안쪽에서 바깥 트랜잭션과 같은 풀을 기다리는 `REQUIRES_NEW`의 함정은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)에 자세히 다뤘습니다.
- `PROPAGATION_SUPPORTS`는 기존 트랜잭션이 있으면 합류하고, 없으면 트랜잭션 없이 실행합니다. 트랜잭션이 없으면 `TransactionSynchronizationManager`의 readOnly 플래그도 없으므로 라우팅은 Primary로 갑니다. `NOT_SUPPORTED`도 같은 결과입니다. 읽기 메서드에 `SUPPORTS`를 붙여 두고 "트랜잭션 없이도 Replica를 쓰겠지"라고 기대하면 틀립니다.
- 컨트롤러에서 같은 빈의 메서드를 `this.readMethod()`로 직접 부르는 **자기 호출**은 프록시를 거치지 않아 `@Transactional(readOnly = true)`가 적용되지 않습니다. 이미 열린 쓰기 트랜잭션 안이면 Primary로 읽습니다.

### 2.3 1차 캐시·FlushMode와 readOnly의 실제 의미

`@Transactional(readOnly = true)`는 라우팅 스위치이자 Hibernate에 주는 힌트입니다. Spring의 `HibernateJpaDialect`는 읽기 전용 트랜잭션에서 `FlushMode.MANUAL`로 바꿔 dirty checking과 자동 flush를 끕니다. 그래서 readOnly 트랜잭션 안에서 관리되는 엔티티의 필드를 바꿔도 **UPDATE는 나가지 않고 조용히 무시**됩니다. 쓰기 메서드에 실수로 readOnly를 붙이면 오류조차 나지 않는다는 뜻입니다.

또한 1차 캐시(영속성 컨텍스트)는 readOnly와 무관하게 트랜잭션 동안 살아 있습니다. 같은 readOnly 트랜잭션에서 같은 엔티티를 두 번 조회하면 두 번째는 DB로 가지 않으므로 다른 트랜잭션의 변경을 보지 못합니다. 반대로 쓰기 트랜잭션 커밋 직후 같은 요청 안의 다른 readOnly 메서드가 새 트랜잭션을 열면 이제 1차 캐시는 비어 있고, 바라보는 서버는 Replica입니다. 여기서 복제 지연이 드러납니다(5장).

정리하면 `readOnly = true`는 "이 트랜잭션은 쓰지 않는다"는 **계약**입니다. 쓰기가 실패하도록 DB 쪽에서 보장하려면 Replica가 실제로 읽기 전용이어야 하고(PostgreSQL hot standby는 기본적으로 그렇습니다), Primary 쪽 `default_transaction_read_only`는 건드리지 않는 것이 일반적입니다.

### 2.4 OSIV가 켜져 있으면

Spring Boot 4.0.x의 `spring.jpa.open-in-view` 기본값은 `true`입니다. OSIV가 켜져 있으면 요청이 들어오는 순간 `EntityManager`가 바인딩되고, 뷰 렌더링 중의 지연 로딩도 트랜잭션 밖에서 커넥션을 잡습니다. 이 경로에는 readOnly 플래그가 없어서 Primary로 갑니다. 라우팅이 동작하더라도 뷰에서 실행되는 N+1 쿼리가 전부 Primary로 몰리는 이유입니다. 실무에서는 `spring.jpa.open-in-view=false`로 끄고 필요한 로딩을 서비스 안에서 끝내는 편이 라우팅과 예측 가능성 모두에 낫습니다. 이 주제는 [JPA N+1 문제와 페치 전략 실무 설계](/posts/jpa-n-plus-one-and-fetch-strategy/)에서 다뤘습니다.

## 3. PgBouncer 1.26.2와 Transaction Pooling 실무

### 3.1 2026-12-15 보안 릴리스 1.26.2

PgBouncer 최신 버전은 **1.26.2**(2026-12-15, 코드네임 "Ten for the price of one")입니다. 이번 릴리스는 **CVE-2026-145678부터 CVE-2026-145687까지 열 건의 보안 취약점**을 고치므로, 모든 PgBouncer 사용자에게 업그레이드가 권고됩니다. 풀링·인증과 직결되는 항목만 추리면 다음과 같습니다.

- **CVE-2026-145681** — `Parse` 메시지 처리 중 OOM이 나면 prepared statement 데이터를 이중 해제할 수 있습니다. `max_prepared_statements`가 켜져 있을 때 1.21.0~1.26.1이 영향받고, 이 상황에서 prepared statement 상태가 어긋난 서버 커넥션이 닫히지 않고 풀로 반환될 수 있습니다. **이 글의 3.4절 주제와 곧바로 연결됩니다.**
- **CVE-2026-145683** — transaction·statement pooling에서 클라이언트가 패킷(예: 큰 `CopyData`)을 보내는 도중 서버 커넥션이 풀로 반환되고, 패킷의 나머지가 같은 슬롯을 다음에 쓰는 **다른 사용자·다른 DB의 서버 커넥션**으로 갈 수 있었습니다. 기본값인 session pooling은 영향받지 않습니다.
- **CVE-2026-145678** — `auth_query`가 NULL 비밀번호를 반환하면 PgBouncer가 문자열 `md5`를 비밀번호로 저장하고, 그 사용자에 대해 비밀번호 `md5`를 받아들였습니다. 비밀번호 만료(`VALID UNTIL`) 역할이나 비밀번호 없는 역할이 대상입니다.
- **CVE-2026-145682** — `auth_query` 사용 시 `auth_user`의 서버 커넥션을 정리하기 전에 클라이언트 로그인을 재개해, `auth_user` 권한으로 쿼리를 실행할 수 있었습니다.
- **CVE-2026-145680** — `auth_type = scram-sha-256`에서 저장된 비밀번호가 빈 문자열인 사용자가 빈 비밀번호로 로그인할 수 있었습니다.

직전 릴리스 흐름도 같이 보면 판단이 쉽습니다. 1.26.1(2026-10-14)은 SCRAM 사용자 인증 우회(CVE-2026-107350)와 무한 루프 DoS 두 건을 고쳤고, 1.26.0(2026-09-23)은 `search_path`와 `default_transaction_read_only`를 기본 추적 대상에 추가하고 `pool_idle_timeout`, 사용자·DB별 `query_wait_timeout`을 넣으며 폐기 예고됐던 online restart(`-R`)를 제거했습니다. **1.26.2 미만은 보안 패치 공백이 크므로 이 글을 쓰는 시점 기준 최소 1.26.2입니다.**

한 가지 브리프에서 바로잡을 점: `max_prepared_statements`의 기본값 `200`은 1.26.2에서 바뀐 것이 아니라 **1.24.0(2025-01-10)**부터입니다. 1.26.2는 그 기능이 켜져 있는 환경의 CVE-2026-145681을 고쳤습니다.

### 3.2 세 가지 풀링 모드

| 항목 | Session pooling | Transaction pooling | Statement pooling |
|---|---|---|---|
| 서버 커넥션 반환 시점 | 클라이언트 연결 종료 | 트랜잭션 종료 | 문장(쿼리) 종료 |
| 여러 문장 트랜잭션 | 가능 | 가능 | 불가(사실상 autocommit 강제) |
| 호환성 | 모든 PostgreSQL 기능 | 세션 기능 일부 제한 | Transaction pooling 제한에 더해 다중 문장 트랜잭션 불가 |
| 적합한 곳 | 세션 상태·`SET`·`LISTEN`·임시 테이블을 쓰는 앱, 관리 도구 | 일반 웹·API 애플리케이션(ORM, HikariCP) | 단순 쿼리 중심, PL/Proxy 같은 특수 환경 |
| 커넥션 다중화 효과 | 낮음(클라이언트가 유휴일 때도 서버 커넥션 점유) | 높음 | 높음 |

실무에서는 대부분 **Transaction pooling**을 씁니다. Spring Boot + HikariCP + JPA 조합은 트랜잭션 단위로만 세션 상태를 쓰기 때문에 대체로 잘 맞습니다. 다만 다음 절의 기능은 깨진다는 점을 알고 써야 합니다.

### 3.3 Transaction pooling에서 쓰지 못하는 기능

PgBouncer 공식 기능 표가 "Never"로 못 박은 항목입니다. 각각 실무에서 자주 걸리는 대응책을 함께 적었습니다.

| 기능 | Transaction pooling | 대응 |
|---|---|---|
| `SET` / `RESET` | Never (시작 파라미터 6종 예외) | 시작 파라미터(`application_name`, `client_encoding`, `DateStyle`, `IntervalStyle`, `TimeZone`, `standard_conforming_strings`)로 넘기거나 `track_extra_parameters`에 추가. PgBouncer 1.26.0은 `search_path`·`default_transaction_read_only`도 기본 추적합니다 |
| `LISTEN` | Never | 전용 DB·사용자 항목을 session pooling으로 분리하거나 PgBouncer를 거치지 않고 직접 연결 |
| `WITH HOLD` 커서 | Never | `WITHOUT HOLD` 커서를 트랜잭션 안에서 소비 |
| `PRESERVE ROWS` / `DELETE ROWS` 임시 테이블 | Never | `ON COMMIT DROP` 임시 테이블을 한 트랜잭션 안에서만 사용 |
| 세션 단위 advisory lock | Never | `pg_advisory_xact_lock()` 계열로 트랜잭션 단위 사용 |
| SQL 레벨 `PREPARE` / `EXECUTE` / `DEALLOCATE` | Never | 드라이버의 프로토콜 레벨 prepared statement 사용(3.4절) |
| `LOAD` 문 | Never | 지원하지 않음. 필요하면 직접 연결 |
| `NOTIFY` | 허용 | — |
| `ON COMMIT DROP` 임시 테이블 | 허용 | — |
| 프로토콜 레벨 prepared plan | 허용 | `max_prepared_statements > 0` 필요 |

특히 `SET`과 임시 테이블은 Hibernate·Spring이 모르는 사이에 쓰는 경우가 많습니다. 예를 들어 `@Transactional` 밖에서 `SET LOCAL statement_timeout`이나 `SET search_path`를 실행하고 같은 요청의 다음 쿼리에서 효과를 기대하면, 그 사이 서버 커넥션이 다른 클라이언트로 바뀌어 효과가 사라지거나 다른 클라이언트에게 샙니다. `SET LOCAL`은 트랜잭션 안에서만 유효하므로 transaction pooling과 잘 맞고, `SET`(세션)은 시작 파라미터·`track_extra_parameters`·`server_reset_query_always` 같은 다른 수단으로 다룹니다.

### 3.4 프로토콜 레벨 prepared statement와 PGBOUNCER_{id}

PostgreSQL JDBC 드라이버(pgjdbc)는 기본적으로 `prepareThreshold=5`라서, 같은 쿼리가 5번 실행되면 서버 측 prepared statement로 승격합니다. Transaction pooling에서는 다음 트랜잭션이 다른 서버 커넥션을 받을 수 있으므로, 이를 처리하지 않으면 드라이버가 `prepared statement "S_1" does not exist` 같은 오류를 냅니다. PgBouncer는 `max_prepared_statements`(기본값 **200**, 1.24.0부터)가 0이 아니면 이걸 프로토콜 수준에서 흡수합니다.

- PgBouncer는 클라이언트가 보낸 prepared statement의 고유 쿼리 문자열마다 내부 이름 `PGBOUNCER_{unique_id}`를 붙이고, 클라이언트가 말한 이름을 이 내부 이름으로 바꿔 전달합니다. 다른 서버 커넥션에 배정돼 그 문장이 아직 없으면 투명하게 먼저 준비(prepare)합니다.
- `max_prepared_statements` 값은 서버 커넥션 하나당 유지하는 LRU 캐시 크기입니다. 0이면 transaction·statement pooling에서 prepared statement 지원이 꺼집니다. 앱이 평소 쓰는 문장 수보다 크게 잡는 것이 좋고, 값이 크면 PostgreSQL·PgBouncer 양쪽 메모리 사용이 늘어납니다(공식 문서 예시로 클라이언트 1,000·고유 쿼리 200개·평균 5kB일 때 약 17MB).
- SQL 레벨 `PREPARE`/`EXECUTE`/`DEALLOCATE`는 이 추적·재작성 대상이 아니라 PostgreSQL로 그대로 전달됩니다. 예외적으로 `DEALLOCATE ALL`과 `DISCARD ALL`은 PgBouncer가 추적한 prepared statement를 클라이언트 단위로 정리합니다.

여기서 운영이 자주 부딪히는 오류가 있습니다.

```
ERROR: cached plan must not change result type
```

같은 쿼리 문자열에 여러 클라이언트가 서로 다른 인자·결과 타입을 기대할 때, 또는 **DDL 마이그레이션으로 컬럼을 추가하거나 타입을 바꿀 때** PostgreSQL이 기존 prepared statement의 결과 타입이 달라졌다고 판단해 내는 오류입니다. 가장 흔한 트리거가 "새 컬럼 추가"입니다. PgBouncer 공식 문서가 제시하는 해법은 마이그레이션 후 admin 콘솔에서 `RECONNECT`를 실행해 서버 커넥션의 prepared statement를 재준비하게 하는 것입니다. 무중단 마이그레이션과 함께 쓴다면 [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/)의 Expand-Contract 절차 끝에 `RECONNECT`(또는 해당 풀 비우기)를 넣어 둡니다.

대안으로 JDBC URL에 `prepareThreshold=0`을 줘서 서버 측 prepared statement를 아예 쓰지 않게 할 수 있습니다. 그러면 타입 변경 오류와 `PGBOUNCER_{id}` 캐시 문제에서 자유로워지지만, 실행할 때마다 파싱·계획하는 비용이 남고 PgBouncer prepared statement의 성능 이점(같은 쿼리를 여러 클라이언트가 공유해 한 번만 파싱)도 잃습니다. 먼저 기본값(threshold 5, `max_prepared_statements = 200`)으로 두고, 타입 변경이 잦은 스키마·동적 쿼리가 많은 앱에서만 `prepareThreshold=0`을 검토하는 순서가 낫습니다.

### 3.5 HikariCP + PgBouncer 풀 사이징

두 계층 모두 커넥션 풀을 가지므로 역할을 나눠야 합니다. **HikariCP는 애플리케이션 인스턴스당 작게, PgBouncer의 `default_pool_size`(기본 20)로 PostgreSQL 앞단을 집약**합니다.

```ini
; pgbouncer.ini (Primary 앞단)
[databases]
app = host=primary.db.internal port=5432 dbname=app pool_size=80

[pgbouncer]
listen_port = 6432
pool_mode = transaction
default_pool_size = 80
max_client_conn = 2000
max_prepared_statements = 200
```

- 예를 들어 앱 인스턴스 20대 × Hikari `maximum-pool-size: 10`이면 클라이언트 연결은 최대 200입니다. PgBouncer `pool_size = 80`이면 PostgreSQL에 실제로 열리는 서버 커넥션은 80개 이하로 묶입니다. `max_connections`(보통 수백)와 메모리(커넥션당 work_mem 등)를 기준으로 `default_pool_size`를 정합니다.
- PgBouncer는 `default_pool_size`를 **사용자/데이터베이스 쌍마다** 적용하고, `[databases]`의 `pool_size`로 덮어쓸 수 있습니다. Primary와 Replica는 서로 다른 PgBouncer(또는 서로 다른 `[databases]` 항목과 `host=`)를 두는 것이 일반적입니다. PgBouncer는 스스로 읽기/쓰기를 구분해 라우팅하지 않으므로, 어느 노드로 보낼지는 애플리케이션이 정합니다.
- 유휴 연결 정리에 `pool_idle_timeout`(1.26.0에서 추가)을 쓰고, 대기 한도는 `query_wait_timeout`으로 제한합니다. `reserve_pool_size`(기본 0)로 순간 부하를 흡수할지 결정합니다.
- 부하가 몰렸을 때 PgBouncer의 대기열과 HikariCP의 `connectionTimeOut`(기본 30초)이 어긋나면 원인을 알 수 없는 타임아웃이 납니다. `connection-timeout`과 `query_wait_timeout`을 함께 보고, 풀 크기와 타임아웃 계층은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)의 기준대로 정합니다. 가상 스레드를 켜면 동시 요청이 늘어 풀 경합이 커지므로 [Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/)의 풀 사이징 절도 함께 봅니다.

```mermaid
flowchart TD
  APP["Spring Boot 4.2 앱<br/>HikariCP small pool"] --> PROXY["LazyConnectionDataSourceProxy<br/>setReadOnlyDataSource"]
  PROXY -->|"쓰기 트랜잭션"| HP["Primary Hikari<br/>maximum-pool-size 10"]
  PROXY -->|"readOnly 트랜잭션"| HR["Replica Hikari<br/>maximum-pool-size 10"]
  HP --> PB1["PgBouncer Primary<br/>pool_mode transaction<br/>pool_size 80"]
  HR --> PB2["PgBouncer Replica<br/>pool_mode transaction<br/>pool_size 80"]
  PB1 --> PG1["PostgreSQL Primary"]
  PG1 -->|"스트리밍 복제"| PG2["PostgreSQL Replica<br/>hot standby"]
  PB2 --> PG2
```

## 4. 복제 지연(Replication Lag) 측정과 Hot Standby 충돌

### 4.1 LSN으로 지연을 잰다

PostgreSQL의 스트리밍 복제는 WAL(Write-Ahead Log)을 위치(LSN, Log Sequence Number)로 나타냅니다. Primary의 현재 위치와 Replica가 재생(replay)한 위치의 차이가 곧 복제 지연입니다.

- Primary: `pg_current_wal_lsn()` — 현재 WAL 쓰기 위치
- Replica: `pg_last_wal_replay_lsn()` — 마지막으로 재생한 위치, `pg_last_wal_receive_lsn()` — 스트림으로 마지막으로 받은 위치
- `pg_wal_lsn_diff(lsn_a, lsn_b)` — 두 LSN 차이를 바이트 수로 반환

Primary의 `pg_stat_replication` 뷰에는 Replica별로 어디까지 갔는지가 단계별로 보입니다.

```sql
-- Primary에서 실행
SELECT application_name,
       client_addr,
       state,
       sent_lsn, write_lsn, flush_lsn, replay_lsn,
       pg_wal_lsn_diff(sent_lsn, replay_lsn) AS replay_bytes_behind,
       replay_lag
FROM pg_stat_replication;
```

| 컬럼 | 의미 |
|---|---|
| `sent_lsn` | Primary가 Replica로 보낸 위치 |
| `write_lsn` | Replica가 OS에 쓴 위치 |
| `flush_lsn` | Replica가 디스크에 내린(durable) 위치 |
| `replay_lsn` | Replica가 실제로 재생해 쿼리에서 보이는 위치 |
| `replay_lag` | 마지막 트랜잭션 커밋과 Replica 반영 사이의 시간 간격(interval) |

읽기 일관성 관점에서 중요한 건 **`replay_lsn`** 입니다. `flush_lsn`까지 왔어도 재생이 안 되면 그 데이터는 아직 조회되지 않습니다. 모니터링 지표로는 `pg_wal_lsn_diff(sent_lsn, replay_lsn)`(바이트)과 `replay_lag`(시간)를 함께 보고, 임계치 초과 시 알림을 띄웁니다. Replica 쪽에서는 `SELECT pg_last_wal_replay_lsn(), pg_is_in_recovery();`로 자신의 상태를 확인합니다.

### 4.2 now() - pg_last_xact_replay_timestamp()의 함정

복제 지연을 재는 오래된 쿼리로 `SELECT now() - pg_last_xact_replay_timestamp()`가 있습니다. 이 함수는 Replica가 마지막으로 재생한 **트랜잭션의 커밋 타임스탬프**를 돌려주므로, 트랜잭션이 계속 흐르는 Primary에서는 지연을 잘 반영합니다. 그런데 **한가한 Primary**에서는 새 커밋이 없으니 이 값이 계속 커집니다. 밤사이 트래픽이 끊긴 시스템에서 "복제 지연 3시간" 알림이 울리는 대표적인 거짓 양성입니다.

그래서 지연 판단은 LSN 차이를 기준으로 하고, `pg_last_xact_replay_timestamp()`는 "최근 트랜잭션이 있었다면" 정도의 참고 지표로만 씁니다. Replica가 정지 상태(`pg_is_in_recovery() = false` 또는 연결 끊김)인지도 함께 봐야 합니다.

### 4.3 max_standby_streaming_delay와 hot_standby_feedback

Replica에서 읽기 쿼리가 도는 동안 WAL을 재생하다 보면 충돌이 납니다. 예를 들어 조회가 오래 붙잡고 있는 행을 Primary의 VACUUM이 정리하려 하거나, `DROP TABLE` 같은 DDL이 재생되는 상황입니다. PostgreSQL은 재생을 잠시 미루며 쿼리를 기다려 주지만, 한도가 있습니다.

- **`max_standby_streaming_delay`** — 스트리밍 복제에서 재생을 미룰 수 있는 최대 시간. 기본값 **30초**, `-1`이면 무제한 대기. 초과하면 Replica는 재생을 강행하기 위해 충돌한 쿼리를 취소합니다.

  ```
  ERROR: canceling statement due to conflict with recovery
  ```

  (SQLSTATE `40001`, `serialization_failure`로 올라옵니다.)
- **`max_standby_archive_delay`** — WAL 아카이브 복구 경로의 같은 한도(기본 30초).
- **`hot_standby_feedback = on`** — Replica가 WAL 수신자가 보내는 피드백 메시지에 자신의 가장 오래된 `xmin`(그리고 catalog xmin)을 실어 Primary에 알려 줍니다. Primary의 VACUUM은 그 xmin보다 오래된 행을 정리하지 않으므로 Replica 쿼리와 충돌하지 않습니다. 전송 간격은 **`wal_receiver_status_interval`**(기본 **10초**)입니다.

트레이드오프가 분명합니다. `hot_standby_feedback`를 켜면 Replica 쿼리가 취소되지 않는 대신, 오래 걸리는 읽기 쿼리가 Primary의 dead tuple 정리를 막아 **bloat**를 키웁니다. VACUUM이 오래된 행을 지우지 못해 테이블·인덱스가 부풀고, 그 부풀림이 다시 스캔 성능을 떨어뜨리는 악순환이 됩니다. Bloat 관리와 autovacuum 튜닝은 [PostgreSQL VACUUM과 Autovacuum 실무 튜닝](/posts/postgresql-vacuum-autovacuum-tuning/)에, 인덱스·테이블 정리와 보관 주기는 [PostgreSQL 파티셔닝과 데이터 보관 실무 설계](/posts/postgresql-partitioning-retention-design/)에 정리해 두었습니다.

실무 선택은 세 갈래입니다.

1. **기본(스트리밍 지연 30초, feedback off)** — 짧은 온라인 쿼리만 Replica로 보내면 충돌이 드뭅니다. 가장 단순합니다.
2. **분석·리포트처럼 긴 쿼리는 전용 Replica에서** — 그 Replica에만 `max_standby_streaming_delay = -1`과 `hot_standby_feedback = on`을 주고, Primary bloat를 모니터링합니다. 장시간 쿼리는 `statement_timeout`으로 상한을 둡니다.
3. **충돌이 났을 때 애플리케이션이 재시도** — `40001` 오류를 받으면 짧은 백오프 후 Primary 또는 다른 Replica로 재시도합니다. 재시도 정책은 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)를 따릅니다.

## 5. Read-Your-Own-Writes(RYOW)와 안전한 폴백 설계

### 5.1 쓰자마자 읽기에서 사라지는 데이터

Read/Write 분리를 켜면 가장 먼저 사용자 불만이 나오는 지점이 **쓰기 직후의 읽기**입니다. 사용자가 프로필을 수정하고 저장했는데 리다이렉트된 페이지가 Replica에서 읽혀 이전 값을 보여 줍니다. 결제를 마쳤는데 주문 상세가 "주문 없음"으로 뜹니다. 쓰기가 Primary에 커밋된 뒤 WAL이 Replica에 전달·재생되기까지의 짧은 창(보통 수 ms~수백 ms, 부하·GC·네트워크 상태에 따라 수 초) 동안 이런 일이 생깁니다. 이를 보장하는 성질이 **Read-Your-Own-Writes(RYOW)** 입니다. "내가 쓴 것은 내가 다시 읽을 때 반드시 보인다."

해결 방식은 한 가지가 아니라 층위를 겹칩니다. 쓰기 직후 **어디로 읽게 할지**를 정하는 라우팅 제어(핀 고정·LSN 워터마크)와, 쓰기와 읽기 사이의 지연을 없애는 복제 옵션(`synchronous_commit = remote_apply`), 그리고 Replica가 이상할 때 안전하게 되돌리는 폴백입니다.

### 5.2 방법 1 — 짧은 TTL 핀

가장 단순한 방법은 "방금 쓴 사용자는 잠시 Primary에서 읽는다"입니다. 쓰기가 커밋되면 Redis·세션·쿠키에 짧은 TTL의 핀을 남기고, 라우팅 결정 시 핀이 있으면 Replica 대신 Primary를 고릅니다.

```java
// 쓰기 커밋 직후
redis.opsForValue().set("rw:pin:" + userId, "1", Duration.ofSeconds(5));

// 읽기 라우팅
boolean pinned = redis.hasKey("rw:pin:" + userId);
if (pinned) {
    return TransactionDefinition.PROPAGATION_REQUIRES_NEW;  // Primary로 보내는 readOnly=false 트랜잭션
}
```

- **TTL은 복제 지연의 상한보다 길게** 잡아야 합니다. 평시 지연이 100ms라 5초면 충분하지만, 지연이 순간적으로 3초까지 튀면 TTL 안에서도 stale을 볼 수 있습니다. 그래서 핀은 대략적 안전장치이고, 정확한 보장은 LSN 워터마크나 `remote_apply`가 맡습니다.
- 핀 단위를 사용자·세션·요청 중 무엇으로 할지 정해야 합니다. 사용자 단위면 모든 탭·기기 읽기가 Primary로 가서 효과가 넓고, 요청 단위(쿠키)면 범위가 좁습니다.
- 읽기 메서드가 이미 `@Transactional(readOnly = true)`로 열려 있다면 핀을 봐도 Replica로 갑니다. 핀이 있을 때는 readOnly를 끄거나 바깥 라우팅을 Primary로 강제하는 구조가 필요합니다.

### 5.3 방법 2 — LSN 워터마크 라우팅

"내 쓰기가 Replica에 반영됐는가?"를 추측하지 않고 **WAL 위치로 정확히 확인**하는 방법입니다. 쓰기 트랜잭션이 커밋된 직후, 그 시점의 Primary WAL 위치를 워터마크로 저장합니다. 읽기 시점에 Replica의 재생 위치(`pg_last_wal_replay_lsn()`)가 워터마크 이상이면 Replica가 방금 쓴 데이터를 반영했다는 뜻이므로 Replica를 써도 됩니다. 아직이면 Primary로 가거나 짧게 기다립니다.

```java
// 1) 쓰기 커밋 직후 워터마크 기록
String watermark = jdbcTemplate.queryForObject(
    "SELECT pg_current_wal_lsn()::text", String.class);
redis.opsForValue().set("ryow:lsn:" + userId, watermark, Duration.ofSeconds(30));

// 2) Replica 커넥션에서 재생 위치 비교
Boolean caughtUp = replicaJdbcTemplate.queryForObject(
    "SELECT pg_last_wal_replay_lsn() >= ?::pg_lsn", Boolean.class, watermark);

if (!Boolean.TRUE.equals(caughtUp)) {
    // Primary 폴백 또는 짧은 대기 후 재확인
}
```

설계할 때 기억할 세부가 있습니다.

- **LSN 비교는 같은 PostgreSQL 클러스터 안에서만 의미가 있습니다.** 다른 클러스터·다른 DB 인스턴스의 LSN은 비교할 수 없습니다. 반대로 같은 클러스터라면 LSN은 클러스터 전체 공통이므로, Replica가 워터마크 이상까지 재생했다면 그보다 앞선 모든 WAL(내가 쓴 커밋 포함)이 반영된 것입니다.
- **`pg_current_wal_lsn()`은 WAL 쓰기 위치**입니다. `COMMIT`이 리턴한 시점이면 기본 `synchronous_commit = on`에서는 커밋 WAL이 Primary 디스크에 flush된 뒤입니다. `synchronous_commit = off`면 커밋이 비동기로 기록되므로 "커밋 리턴 시점의 LSN"과 실제 커밋 레코드 LSN이 어긋날 수 있습니다 — `synchronous_commit = off`를 쓰면서 RYOW를 정확히 보장하기는 어렵습니다.
- **비교하는 재생 위치와 실제 쿼리가 같은 Replica에서 실행돼야 합니다.** Replica가 여러 대이고 앞단에 로드 밸런서나 PgBouncer 풀이 있다면, LSN을 확인한 Replica와 데이터를 읽는 Replica가 다를 수 있습니다. Replica를 하나로 고정하거나(풀 하나에 Replica 하나), 애플리케이션에서 Replica별 카운터를 따로 두고 그 안에서 비교합니다.
- `replay_lsn` 기준 위치를 워터마크로 쓸 수도 있습니다. Primary의 `pg_stat_replication`에서 보는 것보다, Replica가 자기 `pg_last_wal_replay_lsn()`을 직접 돌려주는 편이 더 최신·정확합니다.
- 워터마크가 일정 시간 안에 따라오지 않으면(복제 정체) 무한 대기하지 말고 Primary 폴백으로 넘깁니다(5.5절).

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant A as 애플리케이션
  participant P as Primary
  participant R as Replica
  C->>A: 프로필 저장
  A->>P: UPDATE 커밋
  P-->>A: OK
  A->>P: pg_current_wal_lsn()
  P-->>A: 0/1A2B3C0 · 워터마크 저장
  C->>A: 프로필 다시 조회
  A->>R: pg_last_wal_replay_lsn() >= 워터마크?
  R-->>A: 아직 부족
  A->>P: Primary에서 조회 후 응답
  Note over A,R: 다음 조회에서 Replica가 따라오면 Replica 사용
```

### 5.4 방법 3 — synchronous_commit = remote_apply

복제 지연 창 자체를 없애는 방법도 있습니다. PostgreSQL의 `synchronous_commit`은 트랜잭션 커밋이 어느 단계까지 기다릴지를 정합니다.

| 설정 | 커밋이 기다리는 곳 | RYOW 보장 |
|---|---|---|
| `off` | 로컬 WAL 기록만(비동기 flush) | 없음 |
| `local` | Primary 디스크 flush | 없음(Replica 지연만큼 stale) |
| `on` (기본) | 동기 Replica의 **flush**(디스크 기록) | flush까지는 반영됐지만 아직 재생 전일 수 있음 |
| `remote_write` | 동기 Replica의 OS write | 재생 전 가능 |
| `remote_apply` | 동기 Replica의 **replay(재생)** | 이 커밋을 본 뒤의 읽기는 확실히 보임 |

`synchronous_commit = remote_apply`로 설정하면 커밋이 동기 Replica에 **적용(재생)될 때까지** 기다리므로, 커밋이 리턴된 뒤 그 Replica를 읽으면 방금 쓴 값이 반드시 보입니다. 대신 대가가 있습니다.

- **지연** — 커밋마다 네트워크 왕복 + Replica 재생 시간이 붙습니다. 로컬 커밋이 1~2ms라면 `remote_apply`는 수 ms~수십 ms가 될 수 있어 쓰기 처리량에 직접 영향이 있습니다.
- **가용성** — `synchronous_standby_names`로 지정된 동기 Replica가 없으면 커밋이 그대로 대기합니다. Replica 장애가 곧 쓰기 정지로 이어지지 않도록 동기 대상을 비동기로 전환하는 정책(`synchronous_standby_names` 변경·재적용)을 운영에서 정해 둬야 합니다.
- **대상 한정** — 동기 Replica는 보통 한 대만 지정합니다. 두 번째 Replica는 비동기로 남아 여전히 지연됩니다.

그래서 전역 `synchronous_commit = remote_apply`보다는, 잃으면 안 되는 소수 트랜잭션에만 세션 단위로 `SET LOCAL synchronous_commit = remote_apply`를 거는 편이 현실적입니다. 예를 들어 결제 완료처럼 "커밋 직후 바로 보여야 하는" 쓰기만 그렇게 합니다.

### 5.5 Replica 장애·지연 시 폴백

Replica가 죽었거나 지연이 임계치를 넘었을 때 읽기를 계속 Replica로 보내면 오류가 나거나 stale이 쌓입니다. 반대로 모든 읽기를 곧바로 Primary로 보내면 Primary가 쓰기와 읽기를 함께 짊어져 **쓰기까지 느려지는 연쇄 장애**가 납니다. 닫힌 루프로 설계합니다.

```mermaid
flowchart TD
  Q["읽기 요청"] --> RO{"Spring readOnly 트랜잭션인가?"}
  RO -->|"아니오"| P1["Primary"]
  RO -->|"예"| PIN{"쓰기 직후 핀이 있나?"}
  PIN -->|"예"| P2["Primary"]
  PIN -->|"아니오"| CB{"Replica 서킷 닫힘?<br/>lag 임계치 이하?"}
  CB -->|"아니오 · 장애·지연"| P3["Primary 폴백<br/>+ 상태 기록"]
  CB -->|"예"| WM{"LSN 워터마크를<br/>Replica가 따라왔나?"}
  WM -->|"예 · 워터마크 없음"| R1["Replica"]
  WM -->|"아니오"| W{"짧은 대기 안에<br/>따라오나?"}
  W -->|"예"| R1
  W -->|"아니오"| P4["Primary 폴백"]
```

- **헬스체크와 임계치** — Replica별로 `pg_is_in_recovery()`·연결 상태, `replay_lag` 또는 `pg_wal_lsn_diff` 바이트를 주기적으로 확인합니다. 임계치(예: `replay_lag > 2초` 또는 오류 연속 N회)를 넘으면 서킷을 엽니다.
- **서킷 브레이커** — Replica 호출을 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)의 상태 머신(half-open으로 간헐 확인)으로 감쌉니다. 열린 동안은 Primary로 폴백합니다.
- **폴백이 Primary를 죽이지 않게** — 폴백은 모든 읽기 동시에 쏟아지면 안 됩니다. Primary의 여유 용량과 폴백 비율 상한을 정하고, 폴백 시 캐시·정적 응답으로 부담을 덜며, 실패한 조회를 재시도로 증폭하지 않습니다. 서킷이 다시 닫힐 때는 점진적으로 트래픽을 돌려놓습니다(hysteresis).
- **읽기 전용 트래픽의 우선순위** — 재고 확인처럼 정확성이 중요한 읽기는 처음부터 Primary로, 목록·검색처럼 지연에 관대한 읽기만 Replica로 보내는 규칙을 두면 폴백 상황이 단순해집니다. 멀티테넌트 시스템이라면 테넌트별 격리 모델과 라우팅을 함께 설계합니다([멀티테넌시 실무 설계](/posts/multitenancy-architecture-design/)).
- **관측** — 라우팅 결과(Primary/Replica 선택 비율), 폴백 횟수, 워터마크 미달로 인한 대기·폴백 시간, 충돌 취소(`40001`) 건수를 지표로 남깁니다. 인덱스·쿼리 플랜이 나쁘면 Replica 쿼리가 길어져 hot standby 충돌과 bloat가 함께 커지므로 [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/)의 기준으로 먼저 쿼리를 다듬습니다.

## 6. 마무리 — 도입 전 체크리스트

- **라우팅이 실제로 동작하는가** — `AbstractRoutingDataSource`만 두면 `doBegin`이 커넥션을 먼저 잡아 전부 Primary로 갑니다. `LazyConnectionDataSourceProxy`로 감싸거나, 6.1.2+라면 `setReadOnlyDataSource(replica)`를 쓰고 Replica `pg_stat_activity`로 확인합니다.
- **트랜잭션 경계를 점검한다** — `readOnly` 바깥 트랜잭션 안의 `REQUIRED` 쓰기는 Replica로 가 실패합니다. `REQUIRES_NEW`는 풀을 두 배로 쓰므로 풀 크기와 함께 봅니다. 자기 호출·`SUPPORTS`·OSIV(`open-in-view=false`)도 확인합니다.
- **readOnly는 계약이다** — FlushMode가 `MANUAL`이 되어 UPDATE가 조용히 무시됩니다. Replica는 실제로 읽기 전용(hot standby)으로 둡니다.
- **PgBouncer는 1.26.2 이상** — 2026-12-15 릴리스는 CVE 열 건(그중 prepared statement 이중 해제 CVE-2026-145681, transaction pooling 패킷 혼선 CVE-2026-145683)을 고쳤습니다. `max_prepared_statements` 기본값 200은 1.24.0부터입니다.
- **Transaction pooling의 Never 기능을 피한다** — 세션 `SET`, `LISTEN`, `WITH HOLD` 커서, `PRESERVE ROWS` 임시 테이블, 세션 advisory lock, SQL 레벨 `PREPARE`. 각각 시작 파라미터·`SET LOCAL`·`pg_advisory_xact_lock()`·`ON COMMIT DROP`으로 바꿉니다. DDL 후 `cached plan must not change result type`이 보이면 `RECONNECT`를 검토합니다.
- **풀은 두 계층으로 나눈다** — HikariCP는 인스턴스당 작게(예: 10), PgBouncer `default_pool_size`로 PostgreSQL 앞단을 집약합니다. Primary·Replica용 PgBouncer를 따로 둡니다.
- **지연은 LSN으로 잰다** — `pg_wal_lsn_diff(sent_lsn, replay_lsn)`과 `replay_lag`. `now() - pg_last_xact_replay_timestamp()`는 한가한 Primary에서 거짓으로 커집니다.
- **Hot standby 충돌을 설계한다** — `max_standby_streaming_delay` 기본 30초, 초과 시 `40001` 취소. `hot_standby_feedback = on`은 취소를 줄이는 대신 Primary bloat를 키웁니다(`wal_receiver_status_interval` 기본 10초).
- **RYOW를 층위로 보장한다** — 짧은 TTL 핀 → LSN 워터마크 비교 → 필요하면 `synchronous_commit = remote_apply`(지연·가용성 트레이드오프) → Replica 장애 시 서킷 브레이커 기반 Primary 폴백(과부하 방지 포함).

Read/Write 분리는 DB 하나를 더 붙이는 일이 아니라 **트랜잭션의 경계, 세션의 한계, 복제의 시간차**를 코드와 설정으로 다루는 일입니다. 라우팅이 동작하는지만 확인하고 넘어가면 5장의 RYOW 문제가 운영에서 터지고, PgBouncer를 기본값으로만 쓰면 prepared statement와 세션 기능에서 걸립니다. 네 지점 — 커넥션 획득 시점, 전파, PgBouncer 풀링, 복제 지연 — 을 차례로 짚으면 분리 구성은 훨씬 조용해집니다.

함께 보면 좋은 글: [Spring @Transactional 실무 함정](/posts/spring-transactional-pitfalls/), [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/), [Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/), [멀티테넌시 실무 설계](/posts/multitenancy-architecture-design/), [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/), [PostgreSQL VACUUM과 Autovacuum 실무 튜닝](/posts/postgresql-vacuum-autovacuum-tuning/), [PostgreSQL 파티셔닝과 데이터 보관 실무 설계](/posts/postgresql-partitioning-retention-design/), [분산 락 실무 설계](/posts/distributed-lock-design/), [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/), [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/).
