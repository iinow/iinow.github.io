---
layout: post
title: "멀티테넌시 실무 설계 — 격리 모델부터 PostgreSQL RLS, Hibernate 7, 캐시 격리까지"
summary: "사일로·브리지·풀 세 격리 모델의 비용을 비교하고, PostgreSQL RLS의 FORCE·NULLIF·SET LOCAL 함정과 Hibernate 7 @TenantId의 한계, 캐시·락·파일 키 격리까지 운영 기준으로 정리합니다."
image: /img/og/multitenancy-architecture-design.png
image_alt: "멀티테넌시 실무 설계 — 격리 모델부터 PostgreSQL RLS, Hibernate 7, 캐시 격리까지"
category: 개발
lang: ko
ref: multitenancy-architecture-design
---

<dl class="facts">
  <div><dt>격리 모델</dt><dd>3모델</dd></div>
  <div><dt>테넌트 주입</dt><dd>SET LOCAL</dd></div>
  <div><dt>플래너 평가</dt><dd>InitPlan</dd></div>
  <div><dt>방어 계층</dt><dd>2중</dd></div>
</dl>

## “A사 관리자 화면에 B사 송장이 떴습니다”

SaaS를 운영하다 보면 한 번쯤 듣는 제보입니다. 모든 테이블에 `tenant_id`가 있고, 조회 API에는 조건이 붙어 있었습니다. 그런데 정산 리포트를 급하게 `JdbcTemplate`로 짜면서 `where tenant_id = ?`를 빠뜨렸습니다. 첫 페이지는 자기 회사 송장이 최신순으로 보여서 아무도 눈치채지 못했고, 두 번째 페이지에서 남의 회사 송장 번호가 나왔습니다.

원인을 따라가 보니 새는 지점이 하나가 아니었습니다.

1. **리포트 쿼리** — JPA가 만든 SQL이 아니라 손으로 쓴 SQL이라 테넌트 조건이 없었습니다.
2. **Redis 캐시 키** — `invoice:list:page:2`처럼 테넌트 없이 만든 키에 한 회사의 결과가 담겼고, 다른 회사 요청이 그 키를 맞았습니다.
3. **비동기 내보내기 잡** — `@Async`로 넘어간 스레드에서 `ThreadLocal` 테넌트가 비어 있었고, 리졸버가 null을 받고 첫 번째 테넌트로 폴백했습니다.

멀티테넌시는 “테이블에 `tenant_id` 컬럼을 넣었다”로 끝나지 않습니다. **같은 사실(지금 요청은 어느 테넌트인가)을 여러 계층이 각자 다른 방식으로 기억하고, 각 계층마다 다른 방식으로 샙니다.** 이 글은 세 가지 데이터 격리 모델의 실제 비용을 비교하고, PostgreSQL RLS를 두 번째 방어선으로 제대로 세우는 법, Hibernate 7과 Spring Boot 4에서의 구현, 그리고 DB 밖(캐시·락·레이트리밋·파일·로그)의 격리까지 순서대로 정리합니다.

인덱스 설계는 [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/), 스키마 변경은 [무중단 스키마 마이그레이션](/posts/zero-downtime-schema-migration/), 캐시는 [Redis 캐시 실무 설계](/posts/redis-cache-design/), 커넥션 풀은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/), 엔티티 조회 방식은 [JPA N+1 문제와 페치 전략 실무 설계](/posts/jpa-n-plus-one-and-fetch-strategy/)와 함께 보면 이어집니다.

## 1. 데이터 격리 모델 — Silo / Bridge / Pool

### 1.1 세 모델과 실제 비용

| 모델 | 데이터 배치 | 격리 강도 | 비싼 것 | 맞는 상황 |
|---|---|---|---|---|
| **Silo** (database-per-tenant) | 테넌트마다 DB 인스턴스 | 물리적으로 완전 분리 | 테넌트 수만큼 커넥션 풀·백업·모니터링·마이그레이션 | 규제·계약이 물리 분리를 요구, 대형 고객 소수 |
| **Bridge** (schema-per-tenant) | 한 DB 안에 테넌트마다 스키마 | 스키마 단위 분리 | 스키마 수만큼 DDL·카탈로그 비대·`search_path` 전환 | 테넌트 수백~수천, 중간 수준 격리 |
| **Pool** (shared table + discriminator) | 한 스키마·한 테이블에 `tenant_id` | 행 단위(애플리케이션·DB 정책에 의존) | 누락 시 유출, 노이지 네이버 | 테넌트 수만 단위, 셀프서비스 가입 |

**Silo의 진짜 비용은 스토리지가 아니라 커넥션입니다.** 테넌트마다 풀을 두면 커넥션 수가 테넌트 수에 비례합니다. 1,000 테넌트에 풀당 10개면 10,000 커넥션이고, PostgreSQL `max_connections` 기본값은 100입니다(프로세스·메모리 때문에 실효 상한은 수백 수준). 결국 PgBouncer 같은 풀러가 전제가 되고, “테넌트 ID → DataSource” 라우팅, 백업·복구·업그레이드를 N번 반복하는 운영 비용이 붙습니다. 대신 장애·백업·복구의 반경이 테넌트 하나로 잘리고, 테넌트별로 다른 스키마 버전을 허용할 수 있습니다.

**Bridge는 전환이 조용히 새는 모델입니다.** 같은 커넥션을 여러 테넌트가 나눠 쓰므로, 커넥션을 꺼낼 때 `SET search_path` 또는 `Connection.setSchema(...)`로 전환하고 **반납할 때 반드시 되돌려야** 합니다. 되돌리지 않으면 다음 요청이 남의 스키마를 봅니다. 스키마가 수천 개를 넘으면 `pg_class`·`pg_attribute` 같은 카탈로그가 커지고, 같은 DDL을 스키마마다 반복하는 Flyway/Liquibase 마이그레이션 시간이 선형으로 누적됩니다. `search_path`가 바뀌면 그 세션에 캐시된 실행 계획도 무효화되어 다시 계획을 세웁니다(비정규화된 이름이 다른 테이블을 가리키게 되므로). 그리고 스키마마다 시퀀스가 따로 생기므로 **ID가 전역 고유하지 않습니다** — 캐시 키·로그·큐 메시지에 테넌트 ID를 반드시 붙여야 하는 이유가 여기서 한 번 더 나옵니다.

**Pool은 가장 싸고 가장 위험합니다.** 스키마 변경 한 번, 커넥션 풀 하나, 테넌트 추가는 `INSERT` 한 행입니다. 대신 조건을 빠뜨린 그 한 줄이 곧 데이터 유출이고, 한 테넌트의 대량 쓰기가 공유 버퍼·락·커넥션을 잠식하는 **노이지 네이버(Noisy Neighbor)** 문제가 늘 따라옵니다. 1장의 사고는 이 모델의 전형적인 실패입니다.

### 1.2 고르는 기준

```mermaid
flowchart TD
  A["격리 모델 선택"] --> B{"규제·계약이<br/>물리 분리를 요구하나?"}
  B -->|"예"| C["Silo<br/>테넌트별 DB"]
  B -->|"아니오"| D{"테넌트 수가<br/>수만 이상인가?"}
  D -->|"예"| E["Pool<br/>tenant_id + RLS"]
  D -->|"아니오"| F{"테넌트별 스키마 버전·<br/>확장이 필요한가?"}
  F -->|"예"| G["Bridge<br/>schema-per-tenant"]
  F -->|"아니오"| E
  C --> H["어느 모델이든<br/>2차 방어선은 필요"]
  G --> H
  E --> H
```

실무에서는 하나만 고르지 않는 경우가 많습니다. 기본은 Pool로 두고, 계약상 물리 분리를 요구하는 대형 고객만 Silo로 빼는 하이브리드입니다. 이때 **두 경로가 같은 코드를 타야** 하고, “이 요청이 어느 모델인지”를 애플리케이션 코드가 아니라 라우팅 계층에서 결정해야 합니다. 모델 판단이 서비스 메서드마다 흩어지면 그 순간이 유출 지점이 됩니다.

## 2. PostgreSQL RLS — 두 번째 방어선을 제대로 세우기

Pool 모델에서 애플리케이션 조건 누락을 막는 마지막 겹이 **행 수준 보안(Row-Level Security)** 입니다. 다만 RLS는 “켜면 되는 기능”이 아니라, 한 군데를 틀리면 조용히 0행이 되거나 모든 쿼리가 에러가 되는 기능입니다. 순서대로 봅니다.

### 2.1 켜는 것만으로는 부족하다 — ENABLE, FORCE, role

```sql
ALTER TABLE invoice ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice FORCE  ROW LEVEL SECURITY;   -- 테이블 소유자에게도 정책 적용
```

`ENABLE`만 걸면 **테이블 소유자는 정책을 우회**합니다. 운영에서는 주로 애플리케이션이 테이블 소유자 계정으로 붙기 때문에, `ENABLE`만 켜 두고 “RLS를 켰다”고 믿는 구성이 흔합니다. `FORCE`를 걸면 소유자도 정책을 받습니다.

더 안전한 구성은 **테이블 소유자가 아닌 별도 런타임 role로 접속**하는 것입니다. 이때 그 role이 `SUPERUSER`이거나 `BYPASSRLS` 속성을 가지면 정책이 통째로 무시되므로, 권한을 확인해야 합니다.

```sql
SELECT rolname, rolsuper, rolbypassrls
FROM pg_roles
WHERE rolname = 'app_rw';    -- rolsuper = false, rolbypassrls = false 여야 한다
```

RLS 활성화와 정책 생성은 **테이블 소유자만** 할 수 있습니다. 그래서 마이그레이션 role(소유자)과 런타임 role(정책 적용 대상)을 분리하는 구성이 자연스럽습니다.

### 2.2 USING과 WITH CHECK, default-deny

정책이 하나도 없는데 RLS가 켜져 있으면 **default-deny** 입니다. 아무 행도 보이지 않고 수정도 되지 않습니다. 이 동작은 장애로 보이지만, 사실은 가장 안전한 기본값입니다.

```sql
CREATE POLICY tenant_isolation ON invoice
  FOR ALL
  USING      (tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid))
  WITH CHECK (tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid));
```

- **`USING`** — 기존 행을 읽기·수정·삭제 대상으로 고를 때의 필터입니다.
- **`WITH CHECK`** — `INSERT`·`UPDATE`로 **새로 만들어지는 행**의 검증입니다. 생략하면 `USING`과 같은 식이 적용됩니다. 그래서 `WITH CHECK`를 따로 쓰지 않으면 “남의 테넌트 행을 내 테넌트로 바꿔 넣는” UPDATE가 정책에 걸립니다.
- 정책 여러 개는 기본이 **OR(permissive)** 로 합쳐지고, `AS RESTRICTIVE`는 **AND**로 합쳐집니다.
- **`TRUNCATE`와 `REFERENCES`(외래키)는 RLS 대상이 아닙니다.** 앱 role에 `TRUNCATE` 권한을 주면 테넌트 구분 없이 테이블이 비워집니다. 권한 자체를 빼세요.
- 정책 식은 사용자 쿼리의 조건보다 **먼저** 평가됩니다. 예외는 `leakproof`로 표시된 함수뿐이고, 옵티마이저가 그 함수만 정책보다 앞당겨 평가할 수 있습니다.

### 2.3 current_setting과 빈 문자열 함정

테넌트 ID는 세션 변수(커스텀 GUC)로 넘기는 게 표준적인 방법입니다. `current_setting('app.tenant_id', true)`의 두 번째 인자 `missing_ok = true`는 “설정이 없으면 에러 대신 `NULL`”을 뜻합니다. 이 인자를 빼면 미설정 시 `unrecognized configuration parameter` 에러가 납니다.

여기에 실무에서 가장 많이 걸리는 함정이 있습니다.

> **한 세션에서 그 이름을 한 번이라도 `SET`한 뒤에는, 커밋·롤백·`RESET`·`DISCARD ALL`을 거쳐도 `current_setting('app.tenant_id', true)`가 `NULL`이 아니라 빈 문자열 `''`을 돌려준다.**

GUC는 NULL을 값으로 인정하지 않기 때문입니다. 그래서 다음 두 가지가 조용히 어긋납니다.

- `''::uuid` 캐스팅은 `invalid input syntax for type uuid: ""` 에러를 냅니다. 정책에 직접 캐스팅을 쓰면, 그 커넥션이 한 번이라도 테넌트를 가진 뒤부터는 **테이블의 모든 쿼리가 실패**합니다. 메시지에 테이블 이름도 정책 이름도 없어서 원인을 찾기 어렵습니다.
- `current_setting(...) IS NULL`로 “테넌트 없음”을 검사하거나 `COALESCE(current_setting(...), 'fallback')`으로 기본값을 주는 코드는 **빈 문자열을 통과**시킵니다. 폴백이 영원히 적용되지 않습니다.

해결은 하나입니다. **읽는 쪽마다 `NULLIF(..., '')`로 감싸서 “설정 안 됨”의 두 가지 표기를 하나로 만듭니다.** 커넥션 풀은 정의상 “한 번이라도 그 이름을 본 세션”을 돌려주므로, 개발 환경의 새 세션에서는 재현되지 않고 운영에서만 터집니다.

한 가지 더, `current_setting`은 `text`를 돌려줍니다. `uuid` 컬럼과 비교하려면 캐스팅이 필요하고, 빠뜨리면 정책 생성 시점에 `operator does not exist: uuid = text`로 거부됩니다.

### 2.4 SET LOCAL과 PgBouncer — 세션에 남기지 마라

테넌트를 세션에 심는 방법은 두 가지이고, 그중 하나는 풀링 환경에서 유출입니다.

```sql
SET app.tenant_id = '...';                        -- 세션 단위: 위험
SET LOCAL app.tenant_id = '...';                  -- 트랜잭션 단위: 안전
SELECT set_config('app.tenant_id', $1, true);      -- 트랜잭션 단위 + 파라미터 바인딩: 권장
```

- `SET`/`RESET`은 **세션 단위**입니다. 커넥션이 풀에 반납되고 다른 테넌트 요청이 그 커넥션을 받으면 이전 테넌트 컨텍스트가 그대로 남습니다.
- PgBouncer의 **transaction pooling**에서는 서버 커넥션이 트랜잭션 단위로 재할당되므로, 공식 기능표에 `SET`/`RESET`이 **“Never”** 로 적혀 있습니다. 즉 “세션 값이 남는” 것이 아니라 “다음 클라이언트가 남의 값을 이어받는” 상황이 됩니다.
- 반드시 **명시적 트랜잭션 안에서** `SET LOCAL` 또는 `set_config(..., true)`를 씁니다. `set_config`의 세 번째 인자가 `true`면 트랜잭션 로컬입니다. 값이 파라미터로 바인딩되므로 문자열 조합도 피할 수 있습니다.
- 자동커밋 상태에서 `SET LOCAL`은 그 문장 하나짜리 트랜잭션으로 끝나 **아무 효과가 없습니다.** “설정했는데 0행”의 흔한 원인입니다.

```mermaid
sequenceDiagram
    participant W as 웹 요청
    participant S as 서비스 계층
    participant J as Hibernate
    participant P as PgBouncer
    participant D as PostgreSQL
    W->>S: Authorization 토큰에서 tenantId 확정
    S->>J: 트랜잭션 시작
    J->>P: 커넥션 요청
    P->>D: 서버 커넥션 하나 할당
    J->>D: SELECT set_config('app.tenant_id', $1, true)
    Note over D: 트랜잭션 로컬 값, 커밋이나 롤백에서 사라짐
    J->>D: select ... from invoice where ...
    D-->>J: 해당 테넌트 행만 반환
    J->>P: COMMIT
    P->>D: 커넥션 회수, 세션 값은 기본값으로
    Note over P,D: 같은 커넥션이 다음 테넌트에 쓰여도 컨텍스트 없음
```

### 2.5 인덱스와 플래너 — 정책이 느려지는 지점

RLS를 켠 뒤 “갑자기 느려졌다”는 대개 정책 식의 모양 때문입니다.

- **스칼라 서브쿼리로 감싼다.** `tenant_id = current_setting(...)::uuid`처럼 함수를 조건에 직접 쓰면 플래너가 행마다 `SubPlan`으로 재평가하는 계획이 나옵니다. `(SELECT NULLIF(current_setting(...), '')::uuid)`로 감싸면 쿼리당 한 번만 평가하는 `InitPlan`으로 끌어올려집니다. 계획 모양은 버전과 통계에 따라 달라지므로 `EXPLAIN (ANALYZE, BUFFERS)`로 직접 확인하세요.
- **`tenant_id`가 인덱스 선두에 있어야 한다.** 인덱스가 `(created_at)`뿐이면 테넌트 필터가 인덱스 조건으로 들어가지 못하고 힙에서 걸러집니다. 그러면 작은 테넌트의 조회가 큰 테넌트의 행을 함께 훑는 노이지 네이버가 됩니다. `(tenant_id, created_at DESC)` 복합 인덱스가 기본이고, 유니크 제약도 `UNIQUE (tenant_id, invoice_no)`로 테넌트 안에서만 유일하게 만듭니다.
- **뷰 뒤에 숨기지 않는다.** PostgreSQL 뷰는 기본이 `security_invoker = false`라서 **뷰 소유자 권한으로, 뷰 소유자 기준 RLS로** 실행됩니다. PG 15 이상에서는 `WITH (security_invoker = true)`를 지정해야 호출자의 RLS가 적용됩니다. 행 노출을 제한하는 뷰라면 `security_barrier`도 함께 검토합니다.
- 큰 테넌트만 `PARTITION BY LIST (tenant_id)`로 떼어 내는 구성도 같은 문제를 다르게 푸는 방법입니다. 다만 파티션 프루닝이 정책 식과 만나는 지점은 꼭 `EXPLAIN`으로 확인합니다.

## 3. Hibernate 7과 Spring Boot 4

### 3.1 두 개의 SPI

Hibernate 7(`7.4.x` 대역)은 멀티테넌시용 계약을 두 개 제공하고, 둘 다 테넌트 식별자 타입이 제네릭입니다.

| 계약 | 패키지 | 역할 | 쓰이는 모델 |
|---|---|---|---|
| `CurrentTenantIdentifierResolver<T>` | `org.hibernate.context.spi` | 지금 스레드의 테넌트 식별자 결정 | 전부 |
| `MultiTenantConnectionProvider<T>` | `org.hibernate.engine.jdbc.connections.spi` | 테넌트별 커넥션 제공 | Silo, Bridge |

리졸버에서 두 가지를 정할 수 있습니다.

- `validateExistingCurrentSessions()` — `true`면 이미 열려 있는 세션의 테넌트와 지금 해석한 값이 다를 때 `TenantIdentifierMismatchException`을 던집니다. “한 요청 안에서 테넌트가 바뀌는” 사고를 개발 단계에서 잡아 줍니다.
- `isRoot(T)` — 기본 구현은 `false`입니다. 모든 파티션에 접근하는 루트 테넌트를 표현할 때 씁니다.

7.x에서 `MultiTenantConnectionProvider`에는 읽기 복제본용 `getReadOnlyConnection(T)`·`releaseReadOnlyConnection(T, Connection)`(7.2)과 “이 프로바이더가 스키마·읽기 전용 모드를 직접 처리하는가”를 알리는 `handlesConnectionSchema()`·`handlesConnectionReadOnly()`가 더해졌습니다. 커넥션을 직접 만지는 프로바이더라면 이 값들을 정직하게 돌려줘야 Hibernate가 같은 일을 두 번 하지 않습니다.

### 3.2 Spring Boot 4에서 등록하기

Spring Boot 4에서는 이 콜백의 패키지가 바뀌었습니다. **`org.springframework.boot.hibernate.autoconfigure.HibernatePropertiesCustomizer`** 입니다(3.x의 `org.springframework.boot.autoconfigure.orm.jpa` 아래가 아닙니다).

```java
@Configuration
class MultiTenancyConfig implements HibernatePropertiesCustomizer {

    private final TenantIdentifierResolver resolver;          // CurrentTenantIdentifierResolver<String>
    private final MultiTenantConnectionProvider<String> provider;  // Silo·Bridge에서만

    MultiTenancyConfig(TenantIdentifierResolver resolver,
                       MultiTenantConnectionProvider<String> provider) {
        this.resolver = resolver;
        this.provider = provider;
    }

    @Override
    public void customize(Map<String, Object> hibernateProperties) {
        hibernateProperties.put(
                MultiTenancySettings.MULTI_TENANT_IDENTIFIER_RESOLVER, resolver);
        hibernateProperties.put(
                MultiTenancySettings.MULTI_TENANT_CONNECTION_PROVIDER, provider);
    }
}
```

`MultiTenancySettings`의 값에는 인스턴스, `Class`, 클래스 이름 문자열을 모두 넣을 수 있습니다. 그리고 Hibernate는 부팅하면서 `DatabaseMetaData`를 읽어야 하므로 테넌트 없는 커넥션이 필요합니다. 그때 쓰는 것이 `MultiTenantConnectionProvider.getAnyConnection()`이고, 부팅 단계에서 쓸 테넌트를 정하려면 `TENANT_IDENTIFIER_TO_USE_FOR_ANY_KEY`를 씁니다. **`getAnyConnection()`은 테넌트와 무관한 기본 커넥션을 돌려줘야** 하고, 여기서 테넌트 스키마로 전환해 버리면 안 됩니다.

리졸버는 이렇게 씁니다. 핵심은 **폴백을 두지 않는 것**입니다.

```java
@Component
class TenantIdentifierResolver implements CurrentTenantIdentifierResolver<String> {

    @Override
    public String resolveCurrentTenantIdentifier() {
        String tenantId = TenantContext.current();
        if (tenantId == null) {
            // "public"·첫 번째 테넌트로 폴백하지 않는다. fail-closed.
            throw new IllegalStateException("tenant context is missing");
        }
        return tenantId;
    }

    @Override
    public boolean validateExistingCurrentSessions() {
        return true;   // 세션 도중 테넌트가 바뀌면 TenantIdentifierMismatchException
    }
}
```

### 3.3 @TenantId — 편하지만 세 가지를 덮지 못한다

Pool 모델에서는 `@TenantId`(`org.hibernate.annotations.TenantId`)가 강력합니다.

```java
@Entity
class Invoice {
    @Id @GeneratedValue Long id;

    @TenantId
    String tenantId;        // 애플리케이션이 직접 set할 수 없다

    String invoiceNo;
    Instant createdAt;
}
```

- insert 시 현재 테넌트로 **자동 채움**됩니다.
- JPQL/HQL과 `findById`에 `tenant_id = ?`가 **자동으로 붙습니다.** 다른 테넌트의 ID로 `findById`를 호출하면 예외가 아니라 `Optional.empty()`가 돌아옵니다.

그런데 이 자동 필터가 적용되지 않는 경로가 남습니다.

1. **네이티브 SQL과 `JdbcTemplate`.** Hibernate 7 가이드도 “Native SQL queries are not automatically filtered by tenant id; you'll have to do that part yourself”라고 못 박습니다. `@Query(nativeQuery = true)`, 리포트, 마이그레이션 스크립트가 여기 해당합니다.
2. **`@Async`·스레드 풀 경계.** 테넌트 컨텍스트를 `ThreadLocal`에 두는 이상, 다른 스레드로 넘어가면 사라집니다. 1장의 세 번째 누수가 정확히 이것입니다. `TaskDecorator`로 컨텍스트를 복사해 넘기고, 복사하지 못한 경로는 리졸버가 **예외를 던져 fail-closed**로 막아야 합니다.
3. **배치·리포팅·복제본 읽기.** Hibernate를 거치지 않거나 다른 DataSource를 쓰는 경로입니다.

그래서 결론은 “Hibernate 자동 필터 + DB 정책”의 이중 구성입니다.

```java
@Bean
TaskDecorator tenantAwareTaskDecorator() {
    return task -> {
        String tenantId = TenantContext.current();     // 제출 스레드의 값
        return () -> {
            TenantContext.set(tenantId);
            try {
                task.run();
            } finally {
                TenantContext.clear();
            }
        };
    };
}
```

```mermaid
flowchart TD
  R["요청"] --> A["인증 필터<br/>토큰에서 tenantId 확정"]
  A --> T["TenantContext<br/>ThreadLocal"]
  T --> H["1차 · Hibernate @TenantId<br/>생성 SQL에 tenant_id"]
  H --> P["2차 · PostgreSQL RLS<br/>정책이 최종 강제"]
  P --> K["3차 · 캐시·락·파일 키<br/>tenant 프리픽스"]
  T --> N["네이티브 SQL · JdbcTemplate"]
  N --> P
  T --> X["@Async · 배치"]
  X --> D["TaskDecorator로 컨텍스트 전파"]
  D --> P
```

### 3.4 Schema-per-tenant 구현

Hibernate 7.1부터는 `TenantSchemaMapper`를 등록하면 새로 얻은 커넥션에 `Connection.setSchema(...)`를 호출해 줍니다. 직접 프로바이더를 구현할 때는 얻기와 반납을 한 쌍으로 다뤄야 합니다.

```java
class SchemaPerTenantProvider extends AbstractMultiTenantConnectionProvider<String> {

    private final DataSource dataSource;

    SchemaPerTenantProvider(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    @Override
    protected Connection getConnection(String tenantId) throws SQLException {
        Connection connection = dataSource.getConnection();
        try {
            connection.setSchema(schemaOf(tenantId));      // search_path 전환
            return connection;
        } catch (SQLException e) {
            connection.close();
            throw e;
        }
    }

    @Override
    protected void releaseConnection(String tenantId, Connection connection) throws SQLException {
        try {
            connection.setSchema("public");                // 반납 전 원복
        } finally {
            connection.close();
        }
    }

    @Override public Connection getAnyConnection() throws SQLException {
        return dataSource.getConnection();                 // 테넌트 없음
    }

    @Override public void releaseAnyConnection(Connection connection) throws SQLException {
        connection.close();
    }

    @Override public boolean supportsAggressiveRelease() {
        return false;
    }

    @Override protected DataSource getDataSource() {
        return dataSource;
    }
}
```

`releaseConnection`의 원복이 이 구현의 전부라고 해도 됩니다. 빠뜨리면 커넥션 풀에서 다음 테넌트가 이전 테넌트의 스키마를 봅니다. 그리고 이 모델은 **ID가 전역 고유하지 않다**는 사실을 애플리케이션 전체가 받아들여야 합니다. 네이티브 SQL은 여기서는 스키마 때문에 자연히 격리되지만, 캐시 키·로그·큐 메시지·외부 API에는 테넌트 ID를 붙여야 합니다. ID를 전역 고유하게 만들고 싶다면 TSID나 UUIDv7처럼 테넌트와 무관한 생성기를 씁니다.

### 3.5 RLS 컨텍스트는 트랜잭션 첫 문장에서

Pool 모델에서 RLS를 쓰려면 “커넥션을 얻은 직후, 트랜잭션이 살아 있는 동안” `set_config`를 실행해야 합니다. 커넥션 획득 훅에 넣고 싶어지지만, 그 시점에는 아직 트랜잭션이 없어 `SET LOCAL`이 효과를 잃습니다. 트랜잭션 안에서 JdbcTemplate으로 실행하면 그 커넥션에 그대로 적용됩니다.

```java
@Component
class TenantTransaction {

    private final TransactionTemplate tx;
    private final JdbcTemplate jdbc;

    TenantTransaction(PlatformTransactionManager txManager, JdbcTemplate jdbc) {
        this.tx = new TransactionTemplate(txManager);
        this.jdbc = jdbc;
    }

    <T> T execute(Supplier<T> work) {
        String tenantId = TenantContext.require();
        return tx.execute(status -> {
            jdbc.queryForObject(
                    "select set_config('app.tenant_id', ?, true)", String.class, tenantId);
            return work.get();
        });
    }
}
```

JPA를 함께 쓰면 이 첫 문장이 커넥션을 먼저 잡고, 이후 EntityManager가 같은 트랜잭션의 같은 커넥션을 씁니다. `@Transactional`과 순서를 맞추는 게 어렵다면, 트랜잭션 시작 직후에 실행되는 인터셉터를 하나 두고 **모든 서비스 트랜잭션이 그 경로를 지나게** 만드는 편이 안전합니다. 테넌트가 없는 트랜잭션이 필요하면(스키마 마이그레이션, 테넌트 생성) 별도 경로로 분리하고, 그 경로는 RLS 대상이 아닌 role로 실행합니다.

## 4. DB 밖의 격리 — 캐시·락·레이트리밋·파일·로그

DB를 완벽히 격리해도 **캐시 키 하나에 테넌트가 빠지면** 1장의 두 번째 누수가 그대로 재현됩니다. 격리 지점을 목록으로 만들어 두고, 키를 만드는 코드를 한 곳으로 모읍니다.

### 4.1 캐시 키

```text
잘못된 키:  invoice:list:page:2
올바른 키:  tenant:{tenantId}:invoice:list:page:2
```

Redis Cluster를 쓴다면 테넌트 단위 연산(멀티키, Lua)이 같은 슬롯에 모이도록 해시 태그를 씁니다 — `{tenant:T1}:invoice:…`. 캐시 무효화도 테넌트 단위로 지울 수 있어야 합니다(테넌트 삭제·데이터 이전 때). L1 캐시(Caffeine 등)를 함께 쓴다면 L1 키에도 같은 프리픽스가 필요합니다. 자세한 전략은 [Redis 캐시 실무 설계](/posts/redis-cache-design/)에 정리해 두었습니다.

### 4.2 분산 락과 레이트리밋

- **분산 락 키**에 테넌트를 넣습니다. `lock:invoice:1042`는 테넌트가 다르면 다른 리소스인데, ID만 쓰면 테넌트끼리 불필요하게 경합합니다. `lock:{tenantId}:invoice:1042`가 맞습니다. 락 구현 자체는 [분산 락 실무 설계](/posts/distributed-lock-design/)를 참고하세요.
- **레이트리밋은 두 단계**로 겁니다. 테넌트 버킷(계약 한도)과 사용자 버킷(개별 남용)입니다. 테넌트 버킷이 없으면 한 테넌트의 배치가 전체 한도를 먹고 다른 테넌트가 429를 받습니다 — Pool 모델의 노이지 네이버를 애플리케이션 계층에서 재현하는 셈입니다. 알고리즘과 Lua 구현은 [API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/)에 있습니다.

### 4.3 파일과 오브젝트 스토리지

- 오브젝트 키에 테넌트를 넣습니다 — `tenants/{tenantId}/invoices/2026/1042.pdf`.
- Presigned URL을 발급할 때 **요청한 사용자가 그 테넌트의 그 객체에 접근할 수 있는지**를 먼저 검증합니다. URL만 있으면 누구나 열 수 있는 구조라, 발급 시점이 유일한 통제 지점입니다.
- CDN을 앞에 둔다면 서명 URL·캐시 키가 테넌트 경계를 넘지 않게 합니다. 업로드 검증·멀티파트 구성은 [대용량 파일 업로드·다운로드 실무 설계](/posts/presigned-url-file-upload-design/)에 정리했습니다.

### 4.4 로그·추적·큐

| 지점 | 무엇을 넣나 | 빠뜨리면 |
|---|---|---|
| 로그 | MDC `tenantId` | “어느 고객에서 났는지” 추적 불가 |
| 추적 | span 속성 `tenant.id` | 느린 요청이 어느 테넌트인지 모름 |
| 큐 메시지 | 헤더 `tenantId` | 컨슈머가 컨텍스트 없이 실행 |
| Outbox | `tenant_id` 컬럼 | 재발행 시 테넌트 유실 |
| 배치 | 테넌트 루프 + 반복마다 새 트랜잭션 | 한 테넌트 실패가 전체 롤백 |

컨슈머 쪽에서는 메시지 헤더로 컨텍스트를 복원하고, 헤더가 없으면 처리하지 않는 쪽(fail-closed)이 안전합니다. 고객지원·내부 운영 도구의 교차 테넌트 조회는 **별도 role과 감사 로그**로 분리합니다. “관리자는 다 본다”를 애플리케이션 role에 주면 RLS가 무의미해집니다.

## 5. 온보딩·마이그레이션·삭제

- **테넌트 추가** — Pool은 행 하나, Bridge는 스키마 생성과 DDL 1회, Silo는 DB 프로비저닝입니다. Bridge·Silo는 온보딩이 “배포 작업”이 되므로, 자동화하지 않으면 신규 계약이 개발팀 대기열에 걸립니다.
- **스키마 변경** — Pool은 한 번, Bridge는 스키마 수만큼, Silo는 DB 수만큼입니다. Bridge에서 스키마가 수천 개면 마이그레이션 시간이 그만큼 늘어나고, 도중에 실패한 스키마를 찾아내는 절차가 필요합니다. 무중단 규칙(락 대기열, `lock_timeout`, Expand-Contract)은 [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/)와 같습니다.
- **테넌트 삭제** — 한 트랜잭션으로 끝나지 않습니다. DB 행·캐시·검색 인덱스·오브젝트·백업·로그가 각각 다른 수명을 가집니다. 삭제 요청에는 “무엇을 언제 지웠는지” 감사 기록을 남기고, 백업 보존 기간과의 관계를 계약에 맞춰 정합니다.
- **모델 이동** — Pool에서 Silo로 큰 고객을 옮길 때 ID를 그대로 두면 다른 테넌트와 충돌할 수 있습니다. 이동 계획에 ID 재매핑과 캐시·큐의 기존 키 정리를 함께 넣습니다.

## 6. 마무리 — 계층별 체크리스트

- **모델** — 규제가 물리 분리를 요구하면 Silo, 테넌트 수가 크면 Pool, 그 사이면 Bridge. 하이브리드라면 라우팅을 한 계층에 모은다.
- **RLS** — `ENABLE` + `FORCE`, 소유자가 아닌 런타임 role, `SUPERUSER`·`BYPASSRLS` 금지, `TRUNCATE` 권한 제거, `WITH CHECK` 명시.
- **테넌트 주입** — `SET`은 쓰지 않는다. 트랜잭션 안에서 `set_config(..., true)` 또는 `SET LOCAL`. 읽기는 항상 `NULLIF(current_setting(...), '')`.
- **성능** — 정책 식은 `(SELECT …)`로 감싸 `InitPlan`, 인덱스는 `(tenant_id, …)` 선두, 유니크는 `(tenant_id, …)`, 뷰는 `security_invoker = true`.
- **Hibernate** — 리졸버는 폴백 없이 fail-closed, `validateExistingCurrentSessions()` 켜기, 네이티브 SQL과 `@Async`는 자동 필터 밖임을 전제로 RLS를 2차 방어선으로.
- **DB 밖** — 캐시·락·레이트리밋·오브젝트 키에 테넌트 프리픽스, 로그·추적·큐에 테넌트 필드, 운영 도구는 별도 role과 감사.

테넌트 격리는 한 줄의 코드로 완성되지 않습니다. 대신 **어느 계층에서 무엇이 새는지**를 알고 있으면, 새 기능을 붙일 때마다 “이 경로는 어느 방어선이 잡아 주는가”를 한 번씩 물을 수 있습니다. 그 질문이 습관이 되면 1장의 사고는 대개 배포 전에 걸립니다.
