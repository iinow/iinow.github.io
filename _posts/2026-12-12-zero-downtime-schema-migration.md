---
layout: post
title: "무중단 스키마 마이그레이션 실무 — ALTER TABLE 락 함정부터 Expand-Contract, PG 18·MySQL 8.4까지"
summary: "3초짜리 ALTER TABLE이 트래픽을 세웁니다. 락 대기열, PG 18 NOT NULL NOT VALID, MySQL 8.4 INSTANT의 64회 한계, Flyway CONCURRENTLY 함정, Expand-Contract 4단계를 SQL로 정리합니다."
image: /img/og/zero-downtime-schema-migration.png
image_alt: "무중단 스키마 마이그레이션 실무 — ALTER TABLE 락 함정부터 Expand-Contract, PG 18·MySQL 8.4까지"
category: 개발
lang: ko
ref: zero-downtime-schema-migration
---

<dl class="facts">
  <div><dt>PG 락 타임아웃</dt><dd>2<small>초</small></dd></div>
  <div><dt>MySQL 8.4 INSTANT</dt><dd>64<small>회</small></dd></div>
  <div><dt>PG 18 NOT NULL</dt><dd>NOT VALID</dd></div>
  <div><dt>Expand-Contract</dt><dd>4<small>단계</small></dd></div>
</dl>

## "컬럼 하나 추가했는데 3분 동안 500이 났다"

주문 테이블에 채널 컬럼을 하나 붙이는 배포였습니다. 마이그레이션 파일에는 한 줄이 들어 있었습니다.

```sql
ALTER TABLE orders ADD COLUMN channel varchar(32);
```

빈 테이블에서라면 밀리초 단위입니다. 운영에서는 이 문장이 락을 잡는 데 48초를 기다렸고, 그 48초 동안 새로 들어온 요청이 전부 같은 줄에 섰습니다. APM에는 p99가 48초로 찍혔고, 커넥션 풀이 마르고, 헬스 체크가 타임아웃 나서 파드가 재시작됐습니다. DDL 자체는 2초 만에 성공했습니다. 장애를 만든 것은 DDL이 아니라 **DDL이 서 있던 대기열**이었습니다.

이 글은 그 대기열이 어떻게 생기는지, PostgreSQL과 MySQL 8.4에서 각각 어떤 DDL이 안전하고 어떤 것이 조용히 테이블을 다시 쓰는지, 그리고 코드 배포와 스키마 변경을 어떻게 분리하는지를 정리합니다. 타임아웃 예산 자체는 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)에서 다뤘고, 여기서는 락과 DDL에만 집중합니다.

## 1. 왜 짧은 ALTER TABLE이 서비스 전체를 세우는가

### 1.1 PostgreSQL — ACCESS EXCLUSIVE는 뒤에 줄을 세운다

PostgreSQL의 테이블 락은 모드마다 충돌 관계가 다릅니다. `ALTER TABLE`의 대부분 형태는 **`ACCESS EXCLUSIVE`** 를 요청하고, 이 모드는 `ACCESS SHARE`를 포함한 모든 모드와 충돌합니다. 평범한 `SELECT`가 잡는 것이 `ACCESS SHARE`입니다.

여기까지만 보면 "SELECT 하나가 5초 걸리면 ALTER가 5초 기다리겠구나"로 끝납니다. 실제 피해는 그 다음에 생깁니다. PostgreSQL은 대기 중인 락 요청을 건너뛰고 뒤쪽 요청을 먼저 처리하지 않습니다(기아 방지). 그래서 `ALTER TABLE`이 락을 기다리기 시작한 순간, **그 뒤에 도착한 `SELECT`·`INSERT`·`UPDATE`까지 `ALTER TABLE` 뒤에 줄을 섭니다.**

```mermaid
sequenceDiagram
    participant L as 긴 SELECT
    participant A as ALTER TABLE
    participant Q as 이후 요청 전체
    L->>L: 분석 쿼리 48초 실행, ACCESS SHARE 보유
    A->>A: ACCESS EXCLUSIVE 요청, 대기열에 들어감
    Q->>Q: SELECT도 INSERT도 A 뒤에서 대기
    Note over L: 커밋, 락 해제
    A->>A: 락 획득, DDL 2초 실행
    Note over Q: 그제서야 처리 재개
```

그래서 실제 정지 시간은 "DDL 2초"가 아니라 "락 대기 48초 + DDL 2초"이고, 그 사이 도착한 요청은 전부 그 시간을 기다립니다. 커넥션 풀이 30개라면 31번째 요청부터는 풀을 기다리다 타임아웃 납니다. 락 대기 하나가 커넥션 고갈로 번지는 경로입니다.

락을 오래 잡는 범인이 되는 경우는 세 가지입니다.

- **오래 걸리는 쿼리.** 리포트용 집계, 배치 조회, 인덱스가 없는 조건의 풀 스캔. 문장이 끝날 때까지 `ACCESS SHARE`를 잡습니다.
- **`idle in transaction`.** `BEGIN`으로 시작해 `SELECT` 한 번 하고 애플리케이션이 다른 일을 하는 상태입니다. 락은 트랜잭션이 끝날 때까지 유지되는데, 세션은 `Sleep`으로 보여서 눈에 띄지 않습니다.
- **풀에 반납되지 않은 트랜잭션.** `@Transactional` 안에서 외부 API를 호출하거나, 예외 경로에서 롤백이 누락된 코드가 여기 해당합니다.

자동 커밋 모드의 `SELECT`는 문장이 끝나면 락을 놓습니다. 그래서 "짧은 쿼리"는 문제가 아닙니다. 문제는 **트랜잭션 경계**입니다.

### 1.2 MySQL — MDL도 같은 구조이고, 타임아웃이 1년이다

InnoDB의 메타데이터 락(MDL)도 원리가 같습니다. 트랜잭션 안의 `SELECT`·`UPDATE`는 그 테이블에 공유 MDL을 잡고 **커밋까지 유지**합니다. `ALTER TABLE`은 배타 MDL이 필요한데, 잡을 때까지 기다리는 동안 뒤따르는 요청들이 배타 요청 뒤에 섭니다. MySQL은 대기 중인 배타 요청에 우선순위를 주므로, 단순 `SELECT`조차 그 뒤에서 멈춥니다.

여기에 MySQL 특유의 함정이 하나 더 있습니다. `lock_wait_timeout`의 기본값이 **31536000초, 1년**입니다. 사실상 무한 대기입니다. 막는 트랜잭션이 30분째 열려 있으면 `ALTER TABLE`도 30분을 기다리고, 그 30분 동안 그 테이블을 쓰는 모든 요청이 멈춥니다. `SHOW PROCESSLIST`로 보면 이렇게 나옵니다.

```
| Id  | Command | Time | State                          | Info                     |
| 488 | Sleep   |   31 |                                | NULL                     |  <- 원인
| 489 | Query   |   29 | Waiting for table metadata lock | ALTER TABLE demo.orders … |
| 490 | Query   |   27 | Waiting for table metadata lock | SELECT … FROM demo.orders |
```

`Sleep` 상태인 488번이 범인입니다. 트랜잭션을 열어 두고 아무것도 하지 않는 세션입니다.

### 1.3 대책은 타임아웃과 재시도다

DDL에 걸리는 시간을 줄이는 것보다, **락을 못 잡으면 빨리 포기하고 나중에 다시 하는 것**이 훨씬 중요합니다. 락을 기다리는 동안은 아무 일도 하지 않으면서 뒤의 트래픽만 막기 때문입니다.

PostgreSQL은 두 개의 타임아웃을 함께 씁니다.

```sql
SET LOCAL lock_timeout = '2s';        -- 락 획득 대기 상한
SET LOCAL statement_timeout = '30s';  -- 문장 실행 상한 (스캔·리빌드)
ALTER TABLE orders ADD COLUMN channel varchar(32);
```

둘은 역할이 다릅니다. `lock_timeout`이 없으면 락 대기에서 영원히 서 있고, `statement_timeout`이 없으면 락을 잡은 뒤 오래 도는 리빌드가 그대로 진행됩니다. 리라이트가 필요한 DDL이라면 `statement_timeout`은 오히려 위험하므로, 그때는 락만 짧게 잡고 실행 시간은 따로 판단해야 합니다.

실패하면 재시도합니다. `lock_timeout` 초과는 SQLSTATE `55P03`(`lock_not_available`)으로 옵니다.

```sql
CREATE OR REPLACE PROCEDURE ddl_with_retry(stmt text, attempts int DEFAULT 5)
LANGUAGE plpgsql AS $$
BEGIN
  FOR i IN 1..attempts LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '2s', true);
      PERFORM set_config('statement_timeout', '30s', true);
      EXECUTE stmt;
      RETURN;
    EXCEPTION WHEN lock_not_available OR query_canceled THEN
      PERFORM pg_sleep(2 * i + random());   -- 지터를 섞어 재시도가 몰리지 않게
      RAISE NOTICE 'attempt % failed, retrying', i;
    END;
  END LOOP;
  RAISE EXCEPTION 'could not acquire lock after % attempts: %', attempts, stmt;
END $$;
```

`set_config(..., true)`는 `SET LOCAL`과 같습니다. 예외 블록을 쓸 때는 이 형태가 확실합니다. 재시도 간격에 지터를 넣는 이유는, 여러 인스턴스가 같은 시각에 같은 DDL을 재시도하면 또 같이 실패하기 때문입니다.

MySQL은 세션 변수 하나로 끝납니다.

```sql
SET SESSION lock_wait_timeout = 2;
ALTER TABLE orders ADD COLUMN channel VARCHAR(32), ALGORITHM=INSTANT;
```

MySQL에는 PostgreSQL의 `statement_timeout`에 해당하는 DDL 실행 상한이 없습니다(`max_execution_time`은 `SELECT`에만 적용됩니다). 실행 시간이 걱정되는 변경은 `pt-kill` 같은 도구나 클라이언트 타임아웃으로 따로 관리해야 합니다.

마지막으로 원인을 없애는 설정입니다. PostgreSQL에서는 유휴 트랜잭션을 서버가 정리하게 할 수 있습니다.

```sql
ALTER ROLE app SET idle_in_transaction_session_timeout = '30s';
```

이미 락을 잡고 있는 세션을 찾는 쿼리는 이렇습니다.

```sql
SELECT pid, state, wait_event_type, wait_event,
       now() - xact_start AS xact_age, left(query, 60) AS query
FROM pg_stat_activity
WHERE backend_type = 'client backend'
ORDER BY xact_start NULLS LAST
LIMIT 10;
```

MySQL은 `sys.schema_table_lock_waits`(누가 누구를 막는지)와 `information_schema.innodb_trx`(오래 열린 트랜잭션)를 봅니다.

## 2. PostgreSQL 무중단 DDL 실무 패턴

### 2.1 컬럼 추가 — 기본값이 결정한다

PostgreSQL 11부터, `ADD COLUMN`에 **휘발성이 아닌** 기본값을 주면 테이블을 다시 쓰지 않습니다. 기본값은 문장 실행 시점에 한 번 평가되어 카탈로그(`pg_attribute.attmissingval`)에 저장되고, 기존 행을 읽을 때 그 값이 채워집니다.

```sql
-- 리라이트 없음: 상수, now() 같은 stable 함수
ALTER TABLE orders ADD COLUMN channel varchar(32) NOT NULL DEFAULT 'web';
ALTER TABLE orders ADD COLUMN imported_at timestamptz NOT NULL DEFAULT now();
```

`NOT NULL`까지 한 문장에 붙일 수 있다는 점이 중요합니다. 기본값이 NULL이 아니고 모든 기존 행이 그 값을 읽으므로, 스캔도 리라이트도 필요 없습니다.

반대로 **휘발성(volatile)** 기본값은 전체 리라이트입니다.

```sql
-- 전체 테이블·인덱스 리라이트. ACCESS EXCLUSIVE를 리빌드 내내 잡는다
ALTER TABLE orders ADD COLUMN public_id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE orders ADD COLUMN touched_at timestamptz NOT NULL DEFAULT clock_timestamp();
```

`gen_random_uuid()`나 `clock_timestamp()`처럼 행마다 다른 값이 필요한 경우입니다. 리라이트는 세 가지 대가를 치릅니다.

- 리빌드가 끝날 때까지 `ACCESS EXCLUSIVE`를 잡습니다. 읽기도 막힙니다.
- 디스크를 최대 두 배 씁니다.
- **리라이트 계열 `ALTER TABLE`은 MVCC 안전하지 않습니다.** 리라이트 이전에 스냅샷을 잡은 트랜잭션에는 그 테이블이 빈 것처럼 보입니다. 오래 열린 트랜잭션이 있는 서비스에서 리라이트를 하면, 그 트랜잭션이 갑자기 0건을 읽습니다.

행마다 값이 달라야 한다면 문장 하나로 끝내지 말고 3단계로 나눕니다. ① NULL 허용 컬럼 추가 → ② 배치 백필 → ③ 2.2절의 `NOT NULL` 절차입니다.

빠른 경로도 `ACCESS EXCLUSIVE`를 **짧게** 잡습니다. 짧다고 무시하면 1.1절의 대기열에 서고, 그때는 밀리초짜리 DDL이 분 단위 정지로 보입니다. `lock_timeout`은 항상 붙이세요.

### 2.2 NOT NULL — PG 12~17과 PG 18 이후가 다르다

기존 컬럼에 `NOT NULL`을 붙이는 일은 원래 위험했습니다. `ALTER COLUMN ... SET NOT NULL`은 모든 행에 NULL이 없다는 것을 증명해야 하고, 증명은 전체 스캔이며, 스캔 내내 `ACCESS EXCLUSIVE`입니다.

**PG 12~17의 우회로**는 `CHECK` 제약을 증인으로 세우는 것입니다.

```sql
SET lock_timeout = '2s';
ALTER TABLE orders ADD CONSTRAINT orders_channel_nn CHECK (channel IS NOT NULL) NOT VALID;
-- 위 문장은 스캔하지 않는다. 새로 들어오는 NULL은 이미 거부된다.

-- 백필 (2.1절의 배치 방식)
UPDATE orders SET channel = 'web' WHERE channel IS NULL;

ALTER TABLE orders VALIDATE CONSTRAINT orders_channel_nn;   -- 스캔, SHARE UPDATE EXCLUSIVE

SET lock_timeout = '2s';
ALTER TABLE orders ALTER COLUMN channel SET NOT NULL;        -- 유효한 CHECK 덕에 스캔 생략
ALTER TABLE orders DROP CONSTRAINT orders_channel_nn;
```

각 단계의 락은 이렇게 다릅니다.

| 문장 | 락 | 스캔 |
|---|---|---|
| `ADD CONSTRAINT ... CHECK ... NOT VALID` | `ACCESS EXCLUSIVE`, 아주 짧게 | 없음 |
| `VALIDATE CONSTRAINT` | `SHARE UPDATE EXCLUSIVE` | 있음, DML 허용 |
| `SET NOT NULL` (유효한 CHECK 존재) | `ACCESS EXCLUSIVE`, 아주 짧게 | 없음 |
| `DROP CONSTRAINT` | `ACCESS EXCLUSIVE`, 아주 짧게 | 없음 |

주의할 점이 세 가지 있습니다.

- **4·5단계를 한 `ALTER TABLE`에 묶지 마세요.** `SET NOT NULL`과 `DROP CONSTRAINT`를 같은 명령에 넣으면, 매뉴얼이 명시한 대로 "같은 명령에서 CHECK가 삭제되므로" 스캔이 돌아옵니다.
- **CHECK 식은 정확히 `col IS NOT NULL`이어야 합니다.** `CHECK (channel <> '')` 같은 식은 NULL 부재를 증명하지 못합니다.
- **`VALIDATE CONSTRAINT`는 `SHARE UPDATE EXCLUSIVE`만 잡습니다.** 이 락은 DML과 충돌하지 않으므로, 긴 스캔이 돌아도 읽기·쓰기는 계속됩니다.

**PG 18(2025-09)부터는 이 우회로가 필요 없습니다.** `NOT NULL`이 이름을 가진 진짜 제약이 되어 `NOT VALID`를 붙일 수 있게 됐습니다.

```sql
SET lock_timeout = '2s';
ALTER TABLE orders ADD CONSTRAINT orders_channel_nn NOT NULL channel NOT VALID;

-- 백필 후
ALTER TABLE orders VALIDATE CONSTRAINT orders_channel_nn;   -- 진짜 NOT NULL이 된다
```

`CHECK` 제약을 만들었다 지우는 단계가 사라집니다. `pg_constraint`에 `contype = 'n'`으로 기록되고, `\d+`에서도 따로 보입니다.

여기서 자주 틀리는 문법이 있습니다.

```sql
-- 문법 오류. NOT VALID는 이름 있는 제약의 속성이라 ADD CONSTRAINT에만 붙는다
ALTER TABLE orders ALTER COLUMN channel SET NOT NULL NOT VALID;
```

그리고 이미 `NOT VALID` 상태의 not-null 제약이 있는 컬럼에 `SET NOT NULL`을 실행하면, 그 제약을 검증합니다. 두 문법이 서로를 이해합니다.

PG 18 이전 방식에는 카탈로그에 흔적이 남습니다. `CHECK`를 검증해도 컬럼은 여전히 "nullable"로 기록됩니다. 검증된 CHECK가 있는지만 다를 뿐입니다. 이후 리라이트나 가상 컬럼 계산이 카탈로그의 null 허용 표시를 읽는 경로가 있어, "제약이 있는데 카탈로그는 nullable"인 상태가 예상과 다른 동작을 만들 수 있습니다. PG 18 이후라면 진짜 `NOT NULL` 제약을 만드는 쪽이 낫습니다.

```mermaid
flowchart TB
  S["기존 컬럼을 NOT NULL로"] --> V{"PostgreSQL 버전"}
  V -->|"18 이상"| A["ADD CONSTRAINT 이름 NOT NULL 컬럼 NOT VALID<br/>짧은 ACCESS EXCLUSIVE"]
  A --> B["VALIDATE CONSTRAINT<br/>SHARE UPDATE EXCLUSIVE"]
  B --> G["진짜 NOT NULL 제약"]
  V -->|"12 ~ 17"| C["CHECK 컬럼 IS NOT NULL NOT VALID<br/>짧은 ACCESS EXCLUSIVE"]
  C --> D["배치 백필"]
  D --> E["VALIDATE CONSTRAINT"]
  E --> F["SET NOT NULL, 그다음 DROP CONSTRAINT<br/>두 명령으로 나눠서"]
  F --> H["컬럼 속성 NOT NULL<br/>카탈로그는 여전히 nullable"]
```

### 2.3 인덱스 — CONCURRENTLY의 대가

`CREATE INDEX`는 기본적으로 `SHARE` 락을 잡습니다. `SHARE`는 `INSERT`·`UPDATE`·`DELETE`와 충돌하므로, 인덱스 생성 시간 동안 쓰기가 멈춥니다. `CREATE INDEX CONCURRENTLY`는 `SHARE UPDATE EXCLUSIVE`만 잡아 DML을 허용합니다.

대가가 있습니다.

- 테이블을 두 번 스캔합니다. 한 번은 인덱스 빌드, 한 번은 그 사이에 커밋된 행 검증입니다.
- 시작 시점에 열려 있던 트랜잭션이 끝나기를 기다립니다. 그 트랜잭션이 오래 살아 있으면 `CONCURRENTLY`도 같이 기다립니다. `lock_timeout`은 여기에 걸리지 않습니다.
- 트랜잭션 블록 안에서 실행할 수 없습니다.
- 실패하면 **`INVALID` 인덱스가 남습니다.** 쿼리 플래너는 쓰지 않지만 `INSERT`·`UPDATE`마다 유지 비용은 냅니다.

`INVALID` 인덱스는 이렇게 찾고 정리합니다.

```sql
SELECT c.relname, pg_size_pretty(pg_relation_size(c.oid)) AS size
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
WHERE NOT i.indisvalid;

DROP INDEX CONCURRENTLY IF EXISTS orders_channel_idx;
```

`UNIQUE` 인덱스의 `CONCURRENTLY` 생성이 실패했다면 원인은 대개 중복 값입니다. 중복을 정리하지 않고 다시 걸면 계속 실패하고, 그때마다 `INVALID` 인덱스가 하나씩 쌓입니다.

`DROP INDEX CONCURRENTLY`도 제약이 있습니다. 한 번에 하나만, `CASCADE` 불가, 그리고 **`UNIQUE`·`PRIMARY KEY` 제약을 받치는 인덱스는 이 방식으로 못 지웁니다.** 그건 `ALTER TABLE ... DROP CONSTRAINT`로 지웁니다. 파티션 테이블의 인덱스도 `CONCURRENTLY`로 삭제할 수 없습니다.

인덱스 재생성은 `REINDEX INDEX CONCURRENTLY`(PG 12+)나 `REINDEX TABLE CONCURRENTLY`를 씁니다.

### 2.4 Flyway — 락을 잡고 있는 도구 안에서는 CONCURRENTLY가 멈춘다

여기서 많이 막힙니다. Flyway는 9.1.0부터 PostgreSQL에서 **advisory lock을 트랜잭션 락으로** 잡습니다(`flyway.postgresql.transactional.lock=true`가 기본). 이 락은 `migrate` 전체에 걸쳐 **별도 커넥션의 트랜잭션**에서 유지됩니다.

문제는 마이그레이션 스크립트에 `executeInTransaction=false`(또는 같은 이름의 `.sql.conf`)를 넣어도 이 락은 사라지지 않는다는 점입니다. 두 설정은 서로 다른 커넥션에 적용됩니다. 그래서 `CREATE INDEX CONCURRENTLY`를 넣으면 이미 열린 트랜잭션이 있는 상태에서 시작하려다 대기하거나 멈춥니다. Flyway 이슈 #3961은 2024-10에 등록되어 2026-12 기준 여전히 열려 있고, 10.x·11.x·12.0.3에서 재현 보고가 이어졌습니다.

해결은 둘 중 하나입니다.

- **`flyway.postgresql.transactional.lock=false`를 설정하고** 마이그레이션 스크립트에는 `.sql.conf`로 `executeInTransaction=false`를 둡니다. 세션 락으로 바뀌어 `CONCURRENTLY`가 돕니다.
- **`CONCURRENTLY`가 필요한 DDL을 마이그레이션 파이프라인 밖으로 뺍니다.** 운영 런북이나 별도 잡으로 실행하고, 마이그레이션에는 "인덱스가 있는지" 확인하는 문장만 남깁니다.

첫 번째 방법을 쓸 때는 환경을 봐야 합니다. 세션 락은 커넥션에 묶이므로, PgBouncer의 transaction pooling처럼 세션이 고정되지 않는 경로를 거치면 락 자체가 유지되지 않을 수 있습니다. 트랜잭션 락이 기본이 된 배경에도 그 문제가 있습니다.

같은 이유로, 정적 분석 도구(squawk의 `require-concurrent-index-creation` 같은 규칙)를 켜면 Flyway 환경에서 곧바로 걸립니다. 규칙이 틀린 게 아니라 도구 쪽 설정이 따라와야 합니다.

### 2.5 PG 19의 REPACK (CONCURRENTLY)

PG 19가 2026-11-19에 나왔습니다. 이 글 주제와 직접 닿는 변화가 하나 있습니다. `VACUUM FULL`과 `CLUSTER`를 대체하는 `REPACK` 명령이고, `REPACK (CONCURRENTLY)`는 **읽기·쓰기를 막지 않고** 테이블을 다시 씁니다. 리라이트가 필요했던 대형 테이블 작업(백필 후 bloat 정리, 인덱스 순서 재구성)을 무중단으로 처리할 수 있는 자리가 생겼습니다.

새 명령이므로 대형 테이블에서는 그대로 믿지 말고 리허설과 모니터링을 붙이세요. `max_repack_replication_slots` 같은 새 변수도 함께 봐야 합니다. 자세한 내용은 [PostgreSQL 19 — REPACK부터 pg_plan_advice까지](/posts/postgresql-19/)에 정리해 두었습니다.

## 3. MySQL 8.4 — INSTANT가 기본이라는 뜻

### 3.1 64회라는 한계

MySQL 8.0.12부터 `ADD COLUMN`의 기본 알고리즘이 `INSTANT`가 됐고, 8.0.29에서 위치를 가리지 않는 추가와 `DROP COLUMN`까지 확장됐습니다. 8.4에서는 `ADD COLUMN`·`DROP COLUMN` 모두 `INSTANT`가 기본입니다. 데이터를 다시 쓰지 않고 데이터 딕셔너리의 메타데이터만 바꾸므로, 대형 테이블에서도 순식간입니다.

여기에 **조용한 카운터**가 붙어 있습니다. `INSTANT`로 컬럼을 추가하거나 삭제할 때마다 `INFORMATION_SCHEMA.INNODB_TABLES.TOTAL_ROW_VERSIONS`가 1씩 증가하고, 8.0~8.4에서는 **64회**가 상한입니다(9.1.0부터 255회). 한계에 닿으면 `ALGORITHM=INSTANT`는 `ERROR 4092`로 거부됩니다.

문제는 `ALGORITHM`을 생략했을 때입니다. MySQL은 명시가 없으면 "할 수 있는 가장 싼 알고리즘"을 **조용히** 고릅니다. 카운터가 꽉 찬 테이블에 `ALTER TABLE orders ADD COLUMN memo varchar(200);`을 실행하면, `INSTANT`가 아니라 `INPLACE`(리빌드)로 내려가서 실행됩니다. 에러도 경고도 없습니다. 마이그레이션은 성공했는데, 그 사이 테이블 리빌드가 돌았고 복제 지연이 쌓였습니다.

그래서 두 가지를 같이 합니다. 항상 알고리즘을 명시해서 실패를 즉시 드러내고, 카운터를 모니터링합니다.

```sql
ALTER TABLE orders ADD COLUMN memo varchar(200), ALGORITHM=INSTANT;   -- 불가하면 4092로 즉시 실패
```

```sql
SELECT NAME, TOTAL_ROW_VERSIONS, 64 - TOTAL_ROW_VERSIONS AS remaining
FROM information_schema.INNODB_TABLES
WHERE TOTAL_ROW_VERSIONS > 0
ORDER BY TOTAL_ROW_VERSIONS DESC;
```

카운터는 테이블을 리빌드하면 0으로 돌아갑니다. 점검 시간에 미리 정리해 두면, 급할 때 `INSTANT` 경로를 쓸 수 있습니다.

```sql
-- 리빌드. TOTAL_ROW_VERSIONS가 0으로 초기화된다
ALTER TABLE orders ENGINE=InnoDB, ALGORITHM=INPLACE, LOCK=NONE;
OPTIMIZE TABLE orders;
```

`ERROR 4092`는 두 가지 뜻으로 나옵니다. 하나는 위의 행 버전 한계, 다른 하나는 **행 크기 초과**입니다(컬럼을 추가했더니 최대 행 크기를 넘김). 에러 번호만 보고 판단하지 말고 메시지를 읽어야 합니다. `ERROR 4158`은 내부 표현의 컬럼 수 상한(1022개)을 넘긴 경우입니다.

### 3.2 INSTANT가 안 되는 조건

문서에 정리된 예외입니다.

- `ROW_FORMAT=COMPRESSED` 테이블, `FULLTEXT` 인덱스가 있는 테이블
- 데이터 딕셔너리 테이블스페이스에 있는 테이블, 임시 테이블
- 컬럼 타입 변경 — `INPLACE`도 불가, `COPY`(리빌드, DML 차단)
- `VARCHAR` 길이 확장 — `INPLACE`, 리빌드는 없지만 메타데이터만도 아님
- `NOT NULL` 전환 — `INPLACE` + 리빌드
- 한 `ALTER TABLE` 안에 `INSTANT` 불가 동작을 섞는 것

`VARCHAR` 길이 확장은 자주 하는 작업이라 눈여겨볼 만합니다. `INPLACE`는 테이블 리빌드 없이 되지만 `LOCK=NONE`까지 확인해야 하고, 인덱스에 영향을 주는 변경이면 이야기가 달라집니다.

### 3.3 NOT NULL 전환과 sql_mode 함정

MySQL에서 `NULL` 허용 컬럼을 `NOT NULL`로 바꾸는 것은 `ALGORITHM=INPLACE` + **테이블 리빌드**입니다. 동시 DML은 허용되지만, 리빌드 시간과 디스크, 복제 지연을 치릅니다.

그리고 조건이 하나 붙습니다. `STRICT_ALL_TABLES`나 `STRICT_TRANS_TABLES`가 `sql_mode`에 있어야 합니다. 없으면 이 변경은 온라인 경로를 쓸 수 없습니다. 관리형 서비스에서 `sql_mode`가 비어 있는 경우가 있어, 같은 마이그레이션이 한 환경에서는 조용히 지나가고 다른 환경에서는 `LOCK=NONE`이 막혀 쓰기가 멈추는 일이 생깁니다.

```sql
SELECT @@sql_mode;
-- STRICT_TRANS_TABLES 가 없으면 먼저 맞춘다
SET SESSION sql_mode = CONCAT(@@sql_mode, ',STRICT_TRANS_TABLES');
```

`NOT NULL` 전환은 문서에도 조건이 명시되어 있습니다. 컬럼에 NULL이 있으면 실패하고, 외래키 컬럼이면 참조 무결성 문제로 거부될 수 있습니다. 백필로 NULL을 먼저 없애고 들어가세요.

### 3.4 리빌드가 필요할 때

리빌드가 불가피하고 테이블이 크다면 `gh-ost`나 `pt-online-schema-change`를 씁니다. 둘 다 그림자 테이블에 새 스키마를 만들고 데이터를 옮기면서 변경분을 따라잡은 뒤, 짧은 순간에 이름을 바꿔치기합니다.

- `gh-ost`는 binlog를 읽어 변경분을 반영합니다. 트리거를 만들지 않아 원본에 부하가 덜하고, 실행 중 스로틀과 중단이 자유롭습니다. 대신 `binlog_format=ROW`, `binlog_row_image=FULL` 같은 조건이 필요합니다.
- `pt-online-schema-change`는 트리거를 만듭니다. 외래키가 있는 테이블에서는 옵션(`--alter-foreign-keys-method`)을 따져야 하고, 트리거가 이미 있는 테이블에서는 쓰기 어렵습니다.

두 도구 모두 PK가 없거나 PK가 자주 바뀌는 테이블에서는 위험합니다. 그리고 마지막 컷오버 순간에는 짧은 락이 필요합니다. "완전 무중단"이 아니라 "짧은 순단"이라는 점을 전제로 계획하세요.

## 4. Expand-Contract 4단계

여기까지는 "한 문장을 어떻게 안전하게 실행하는가"였습니다. 실제 배포에서는 문장 하나로 끝나지 않습니다. 롤링 배포 중에는 구버전과 신버전 애플리케이션이 동시에 살아 있고, 둘은 서로 다른 스키마를 기대합니다. 그래서 컬럼 이름 변경이나 삭제를 한 번에 실행하면, 배포 중인 구버전 인스턴스가 곧바로 깨집니다.

`RENAME COLUMN`이 대표적입니다. MySQL 8.4에서는 `INSTANT`로 끝나는 아주 싼 작업이지만, 구버전 코드의 `SELECT old_name`은 그 순간부터 실패합니다. 싼 DDL이 비싼 장애를 만드는 경우입니다.

해법은 스키마 변경을 네 단계로 쪼개고, 각 단계 사이에 코드 배포를 넣는 것입니다.

```mermaid
flowchart TB
  E1["1. Expand<br/>새 컬럼 추가, NULL 허용"] --> E2["2. Dual Write + Backfill<br/>앱은 양쪽에 쓰고, 기존 행은 배치로 채움"]
  E2 --> E3["3. Switch Read<br/>새 컬럼에서 읽기, 구버전 인스턴스 종료 확인"]
  E3 --> E4["4. Contract<br/>구 컬럼 쓰기 중단 후 삭제"]
```

### 4.1 Expand — 새 컬럼을 NULL 허용으로 추가

```sql
-- PostgreSQL
SET lock_timeout = '2s';
ALTER TABLE orders ADD COLUMN channel varchar(32);

-- MySQL 8.4
ALTER TABLE orders ADD COLUMN channel VARCHAR(32), ALGORITHM=INSTANT;
```

이 시점에 구버전 애플리케이션은 새 컬럼의 존재를 모릅니다. `INSERT`에 컬럼 목록을 명시했다면 문제없이 동작하고, 새 컬럼에는 NULL이 들어갑니다. 그래서 이 단계에서는 **NULL 허용이 필수**입니다. `NOT NULL`과 기본값을 붙여야 한다면, 기본값이 "의미상 맞는 값"인지 먼저 확인하세요. `DEFAULT ''`로 채운 행은 나중에 "값이 없는 행"과 구분되지 않습니다.

### 4.2 Dual Write + Backfill — 양쪽에 쓰고, 기존 행을 채운다

신버전 애플리케이션은 읽기는 구 컬럼에서, 쓰기는 양쪽에 합니다. 이 단계의 목적은 새 컬럼을 "항상 최신"으로 만드는 것입니다.

기존 행은 배치로 채웁니다. 한 트랜잭션으로 수백만 행을 갱신하면 그 자체가 락과 WAL 폭발입니다.

```sql
WITH batch AS (
    SELECT id FROM orders
    WHERE channel IS NULL
    ORDER BY id
    LIMIT 1000
    FOR UPDATE SKIP LOCKED
)
UPDATE orders o
SET channel = o.legacy_channel
FROM batch
WHERE o.id = batch.id;
```

`FOR UPDATE SKIP LOCKED`는 다른 워커가 잡은 행을 건너뜁니다. 워커를 여러 개 띄워도 같은 행을 두 번 건드리지 않고, 애플리케이션이 그 행을 잠깐 잠가도 기다리지 않습니다.

배치 사이에는 쉬는 시간을 둡니다. 복제 지연(`Seconds_Behind_Master`)이나 WAL 생성량을 보면서 속도를 조절하세요. 백필이 끝났는지는 NULL 개수로 확인합니다.

```sql
SELECT count(*) FROM orders WHERE channel IS NULL;   -- 0이 될 때까지
```

여기서 한 가지를 더 합니다. **양쪽 값이 실제로 같은지 대조**합니다. 백필이 끝난 뒤 임의의 표본에서 `channel`과 `legacy_channel`을 비교해, dual write가 빠진 경로(배치 잡, 관리자 도구, 다른 서비스의 직접 쓰기)가 없는지 확인합니다. 이 검증을 건너뛰면 3단계에서 조용히 데이터가 어긋납니다.

### 4.3 Switch Read — 읽기를 새 컬럼으로

신버전이 새 컬럼을 읽습니다. 이때도 **dual write는 유지**합니다. 구버전 인스턴스가 아직 살아 있어서 구 컬럼에만 쓰고 있을 수 있기 때문입니다.

배포가 끝나고 구버전 인스턴스가 완전히 사라진 것을 확인한 다음에 dual write를 제거합니다. 이 순서를 뒤집으면, 아직 살아 있는 구버전이 쓰는 값이 새 컬럼에 반영되지 않아 그 순간부터 데이터가 갈라집니다.

### 4.4 Contract — 구 컬럼을 지운다

구 컬럼 참조를 코드에서 모두 제거하고, 한 번 더 배포한 뒤에 지웁니다. 남은 참조를 확인하는 방법은 언어마다 다르지만, 최소한 애플리케이션 로그와 느린 쿼리 로그에서 그 컬럼이 등장하지 않는지 보는 것부터 시작합니다.

```sql
-- PostgreSQL: 메타데이터. 단, ACCESS EXCLUSIVE는 짧게 잡는다
SET lock_timeout = '2s';
ALTER TABLE orders DROP COLUMN legacy_channel;

-- MySQL 8.4: INSTANT. TOTAL_ROW_VERSIONS가 1 증가한다
ALTER TABLE orders DROP COLUMN legacy_channel, ALGORITHM=INSTANT;
```

지우기 전에 그 컬럼이 정말 필요 없는지 한 번 더 봅니다. 백업, 분석 파이프라인, 외부 리포트가 그 컬럼을 직접 읽고 있는 경우가 생각보다 많습니다. 애플리케이션 코드만 검색해서는 안 나옵니다.

### 4.5 단계별로 구버전과 신버전이 보는 것

| 단계 | 스키마 | 구버전 앱 | 신버전 앱 |
|---|---|---|---|
| 1. Expand | 새 컬럼 추가(NULL) | 모름. `INSERT`는 컬럼 목록 기준 | 아직 안 씀 |
| 2. Dual Write | 그대로 | 구 컬럼만 씀 | 양쪽에 씀, 읽기는 구 컬럼 |
| 3. Switch Read | 그대로 | 구 컬럼만 씀(곧 사라짐) | 양쪽에 씀, 읽기는 새 컬럼 |
| 4. Contract | 구 컬럼 삭제 | 이미 종료됨 | 새 컬럼만 |

이 표가 깨지는 지점이 곧 장애 지점입니다. 2단계에서 신버전이 새 컬럼에만 쓰면 구버전이 읽는 값이 낡고, 3단계에서 dual write를 먼저 끄면 구버전이 쓴 값이 사라집니다.

## 5. 비교 표와 배포 전 체크리스트

| 작업 | PostgreSQL | MySQL 8.4 |
|---|---|---|
| 컬럼 추가(NULL) | 메타데이터. 짧은 `ACCESS EXCLUSIVE` | `INSTANT`(명시 권장) |
| 컬럼 추가 + 상수 기본값 | PG 11+ 메타데이터, 리라이트 없음 | `INSTANT`. 기본값도 메타데이터 |
| 컬럼 추가 + 휘발성 기본값 | **전체 리라이트** | `INSTANT`로는 불가, `INPLACE` 리빌드 |
| `NOT NULL` 추가 | PG 18+ `NOT VALID` → `VALIDATE` | `INPLACE` 리빌드 + `STRICT` 모드 |
| 인덱스 생성 | `CONCURRENTLY`(두 번 스캔) | `INPLACE`, `LOCK=NONE` |
| 인덱스 삭제 | `CONCURRENTLY`(제약 인덱스 제외) | `INPLACE` |
| 컬럼 삭제 | 메타데이터 | `INSTANT`(카운터 +1) |
| 타입 변경 | 대부분 리라이트 | `COPY`(DML 차단) 또는 도구 |
| 컬럼 이름 변경 | 메타데이터, 구버전 코드는 깨짐 | `INSTANT`, 구버전 코드는 깨짐 |

배포 전에 확인하는 목록입니다.

1. **DDL 세션에 `lock_timeout`(PG) / `lock_wait_timeout`(MySQL)을 걸었는가.** 없으면 이 글의 모든 내용이 무의미해집니다.
2. **오래 열린 트랜잭션이 없는가.** `pg_stat_activity` 또는 `innodb_trx`에서 확인하고, 있다면 원인을 먼저 정리합니다.
3. **`ALGORITHM`을 명시했는가.** MySQL에서 생략은 "조용히 다른 알고리즘"을 뜻합니다.
4. **`TOTAL_ROW_VERSIONS`가 한계에 가깝지 않은가.** 가깝다면 점검 시간에 리빌드로 초기화합니다.
5. **`CONCURRENTLY`가 마이그레이션 도구의 락과 충돌하지 않는가.** Flyway라면 `transactional.lock` 설정을 확인합니다.
6. **리라이트가 필요한가.** 필요하면 실행 시간과 디스크, 복제 지연을 계산하고 시간 창을 잡습니다. MVCC 안전하지 않다는 점도 함께 기억합니다.
7. **스키마 변경과 코드 배포가 분리되어 있는가.** 한 배포에 둘을 넣으면 롤백이 불가능해집니다.
8. **백필에 속도 제한이 있는가.** 배치 크기, 배치 사이 대기, 복제 지연 임계값.
9. **락 대기와 복제 지연에 알림이 있는가.** DDL이 끝난 뒤가 아니라, 도는 동안 알아야 합니다.
10. **되돌릴 방법이 있는가.** `DROP COLUMN`은 되돌릴 수 없습니다. 그 전 단계까지는 코드 롤백으로 복구되게 설계합니다.

## 6. 정리 — DDL은 "얼마나 걸리나"보다 "무엇을 기다리나"다

1. **락 대기열이 진짜 위험입니다.** 짧은 DDL도 대기열에 서면 서비스 전체를 세웁니다. `lock_timeout`과 재시도 루프는 선택이 아니라 기본값입니다.
2. **PostgreSQL은 버전에 따라 문법이 다릅니다.** PG 18부터는 `NOT NULL ... NOT VALID`로 한 단계가 줄었고, 그 이전에는 검증된 `CHECK`를 증인으로 세워야 합니다. 두 단계를 한 `ALTER TABLE`에 묶으면 스캔이 돌아온다는 것도 기억하세요.
3. **MySQL의 `INSTANT`는 기본값이자 함정입니다.** 64회 카운터를 모르면 어느 날 조용히 리빌드로 내려갑니다. `ALGORITHM`을 명시하고 카운터를 봅니다.
4. **도구가 락을 잡고 있으면 도구 설정부터 봅니다.** Flyway의 트랜잭션 락은 `executeInTransaction=false`로 풀리지 않습니다. `CONCURRENTLY`는 파이프라인 밖으로 빼는 것도 좋은 선택입니다.
5. **스키마와 코드는 따로 배포합니다.** Expand-Contract 4단계는 느리지만, 어느 단계에서 멈춰도 서비스가 살아 있습니다. 그게 무중단의 실체입니다.

결국 무중단 마이그레이션은 특별한 문법의 문제가 아닙니다. **락을 얼마나 짧게 잡는가, 그리고 스키마와 코드의 배포 순서를 어떻게 나누는가**의 문제입니다. 이 두 가지가 서 있으면, 나머지는 버전별 문법 차이를 표로 정리해 두는 일로 줄어듭니다.
