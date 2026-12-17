---
layout: post
title: "PostgreSQL 파티셔닝과 데이터 보관 실무 설계 — RANGE·프루닝부터 DETACH CONCURRENTLY·pg_partman까지"
summary: "수억 건 로그 테이블을 DELETE 대신 RANGE 파티션으로 보관하는 실무 설계. PK·UNIQUE 제약의 한계, 프루닝이 깨지는 조건, ATTACH·DETACH CONCURRENTLY의 락 수준과 DEFAULT 파티션 함정, pg_partman 5.x 보관 정책까지 정리합니다."
image: /img/og/postgresql-partitioning-retention-design.png
image_alt: "PostgreSQL 파티셔닝과 데이터 보관 실무 설계 — RANGE·프루닝부터 DETACH CONCURRENTLY·pg_partman까지"
category: 개발
lang: ko
ref: postgresql-partitioning-retention-design
---

<dl class="facts">
  <div><dt>파티셔닝</dt><dd>RANGE</dd></div>
  <div><dt>프루닝</dt><dd>on</dd></div>
  <div><dt>ATTACH 락</dt><dd>SUE</dd></div>
  <div><dt>pg_partman</dt><dd>5.x</dd></div>
</dl>

## “새벽 세 시에 시작한 DELETE가 아침까지 돌았습니다”

이벤트 로그 테이블이 8억 건, 1.4TB였습니다. 보관 정책은 코드 한 줄이었습니다.

```sql
DELETE FROM event_log WHERE created_at < now() - interval '90 days';
```

매일 03:00에 배치로 돌렸는데, 어느 날부터 2시간 40분이 걸렸습니다. 삭제는 끝났지만 디스크는 그대로였습니다. `DELETE`는 행을 지운 표시만 남기고 페이지를 재사용 가능하게 만들 뿐, 운영체제에 공간을 돌려주지 않기 때문입니다. 그 사이 autovacuum은 따라오지 못했고, 테이블과 인덱스는 부풀었고, 디스크 사용률은 92%까지 올라갔습니다.

급하게 `VACUUM FULL`을 걸었다가 더 큰일이 났습니다. 테이블 전체를 다시 쓰는 동안 `ACCESS EXCLUSIVE` 락이 잡혀 조회와 쓰기가 함께 멈췄습니다. 결국 [PostgreSQL 19의 REPACK](/posts/postgresql-19/) 같은 온라인 재작성 수단을 논하기 전에, **지우는 방식 자체를 바꿔야 한다**는 결론에 도달했습니다.

이 글은 그 결정 이후의 설계입니다. 로그·이벤트·Outbox처럼 “쌓이기만 하고 오래된 것부터 버리는” 테이블에서, 파티션이 왜 `DELETE`를 대체하는지, 그리고 실제로 붙이면 반드시 만나는 네 가지 함정 — **PK·UNIQUE 제약**, **프루닝이 조용히 깨지는 조건**, **파티션 추가·분리의 락 수준**, **DEFAULT 파티션의 양날의 검** — 을 PostgreSQL 18 문서 기준으로 정리합니다. 보관 대상 테이블의 Outbox 구현은 [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/), 인덱스 설계는 [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/), 무중단 DDL 전반은 [무중단 스키마 마이그레이션](/posts/zero-downtime-schema-migration/)에서 이어집니다.

## 1. DELETE와 파티셔닝은 지우는 단위가 다르다

### 1.1 DELETE는 행을 지우고, 파티셔닝은 테이블을 지운다

`DELETE`는 MVCC 규칙에 따라 행마다 새 버전을 남기고 이전 버전을 dead tuple로 만듭니다. 8억 건 중 3천만 건을 지우면 dead tuple 3천만 개가 생기고, 이 공간을 재사용하려면 `VACUUM`이 해당 페이지를 훑어야 합니다. 문제는 세 가지가 겹친다는 점입니다.

1. **VACUUM이 지워도 파일 크기는 줄지 않습니다.** 재사용 가능 표시만 남기므로 테이블·인덱스 파일은 그대로이고, 디스크 사용량은 계속 우상향합니다.
2. **공간을 실제로 반환하려면 다시 쓰기가 필요합니다.** `VACUUM FULL`(또는 PostgreSQL 19의 `REPACK`)은 테이블 전체를 새로 쓰는 동안 오래 강한 락을 잡습니다. 보관 정책을 위해 매일 밤 그 비용을 낼 수는 없습니다.
3. **인덱스도 함께 부풀어 조회가 느려집니다.** 삭제한 행을 가리키는 인덱스 항목이 남아 스캔 비용이 늘고, 결국 [인덱스 재작성](/posts/postgresql-index-design/)까지 해야 합니다.

파티셔닝은 지우는 단위가 다릅니다. 만료된 파티션 하나를 `DROP TABLE`로 떼면 수억 건이 사라져도 개별 행을 건드리지 않습니다. 공식 문서의 표현 그대로입니다.

> This can very quickly delete millions of records because it doesn't have to individually delete every record. Note however that the above command requires taking an ACCESS EXCLUSIVE lock on the parent table.

여기서 주목할 점은 **속도가 아니라 락의 성격**입니다. 행을 지우는 `DELETE`는 짧은 락을 오래 잡고, 파티션을 떼는 명령은 강한 락을 아주 짧게 잡습니다. 후자는 4장에서 다루는 `DETACH PARTITION CONCURRENTLY`로 락 수준까지 낮출 수 있습니다.

```mermaid
flowchart TD
  A["90일 지난 데이터 정리"] --> B{"무엇을 지우나?"}
  B -->|"행 단위 DELETE"| C["dead tuple 누적"]
  C --> D["VACUUM이 공간 재사용<br/>파일 크기는 그대로"]
  D --> E["Bloat · 인덱스 비대"]
  E --> F["VACUUM FULL · REPACK<br/>강한 락 · 전체 재작성"]
  B -->|"파티션 단위"| G["DROP TABLE<br/>또는 DETACH"]
  G --> H["메타데이터 연산<br/>행을 건드리지 않음"]
  H --> I["공간 즉시 회수<br/>VACUUM 부하 없음"]
```

### 1.2 파티션 수는 “많을수록 좋다”가 아니다

파티셔닝의 첫 유혹은 잘게 쪼개는 것입니다. 하지만 파티션마다 플래너가 플랜 노드를 만들고, 그 파티션을 건드리는 **모든 세션이 메타데이터를 자기 로컬 메모리에 적재**합니다. 공식 문서는 플래너가 “a few thousand partitions”까지는 비교적 잘 견딘다고 적으면서, 프루닝 후 남는 파티션이 많을수록 계획 시간과 메모리가 늘고 세션별 메모리 사용량이 시간에 따라 커진다고 경고합니다.

락도 함께 봐야 합니다. 실행 초기화 단계에서 프루닝된 파티션도 실행 시작 시점에는 락이 잡히고, 락은 파티션마다 하나씩 소모됩니다.

> The default, 64, has historically proven sufficient, but you might need to raise this value if you have queries that touch many different tables in a single transaction, e.g. query of a parent table with many children.

실무 기준으로는 **일 단위 90~180개, 월 단위 24~36개** 정도가 무난합니다. 일 파티션으로 3년을 잡으면 1,000개가 넘어가므로, 보관 기간이 길면 간격을 월로 키우는 편이 낫습니다. “파티션을 늘리면 조회가 빨라진다”는 가정은 프루닝이 동작할 때만 성립합니다.

## 2. 파티션 키와 PK·UNIQUE — 전역 유니크 인덱스는 없다

### 2.1 모든 유니크 제약에 파티션 키가 들어가야 한다

파티셔닝으로 넘어올 때 가장 먼저 부딪히는 벽입니다. PostgreSQL은 파티션을 가로지르는 **전역 유니크 인덱스(Global Unique Index)를 지원하지 않습니다.** 각 파티션의 인덱스는 자기 파티션 안에서만 유니크함을 보장할 수 있으므로, 서로 다른 파티션 간 중복은 구조적으로 막을 수 없습니다. 그래서 공식 문서는 이렇게 규정합니다.

> To create a unique or primary key constraint on a partitioned table, the partition keys must not include any expressions or function calls and the constraint's columns must include all of the partition key columns.

기존 `PRIMARY KEY (id)`, `UNIQUE (event_id)`는 그대로 쓸 수 없습니다. 선택지는 세 가지입니다.

| 기존 제약 | 파티셔닝 후 설계 | 대가 |
|---|---|---|
| `PRIMARY KEY (id)` | `PRIMARY KEY (created_at, id)` | 조회 시 `id`만으로는 파티션 프루닝 불가 |
| `UNIQUE (event_id)` | `UNIQUE (created_at, event_id)` | 같은 `event_id`가 다른 파티션에 중복될 수 있음 |
| `id`가 시간 순 | UUIDv7·TSID로 `id`에 시각 내장 | 생성기·저장 크기 변경 필요 |

세 번째가 실무에서 가장 깔끔합니다. PostgreSQL 18에는 `uuidv7()`이 내장되어 있고, 선택 인자로 시각을 이동시킬 수도 있습니다(`uuidv7(interval '1 day')`). 값에서 시각을 꺼내는 `uuid_extract_timestamp()`도 함께 제공되므로 “이 행이 어느 파티션에 속하는지”를 `id`만으로 설명할 수 있습니다. UUIDv7 생성기와 값 해석은 [UUID v7 도구](/online/uuid-v7/)에서 바로 확인할 수 있습니다.

```sql
CREATE TABLE event_log (
    id          uuid        NOT NULL DEFAULT uuidv7(),
    created_at  timestamptz NOT NULL DEFAULT now(),
    tenant_id   bigint      NOT NULL,
    kind        text        NOT NULL,
    payload     jsonb       NOT NULL,
    PRIMARY KEY (created_at, id)          -- 파티션 키가 PK에 포함
) PARTITION BY RANGE (created_at);

CREATE TABLE event_log_2026_12_17
    PARTITION OF event_log
    FOR VALUES FROM ('2026-12-17 00:00+09') TO ('2026-12-18 00:00+09');
```

### 2.2 인덱스는 부모에 만들어 상속시킨다 — 단, CONCURRENTLY는 안 된다

부모 테이블에 만든 인덱스는 기존 파티션 전체에 자동 적용되고, 앞으로 추가되는 파티션에도 자동 생성됩니다. 개별 파티션에만 다른 인덱스를 두거나 다른 `TABLESPACE`를 지정하는 것도 가능합니다.

문제는 **파티션드 테이블에는 `CREATE INDEX CONCURRENTLY`를 쓸 수 없다**는 점입니다. 운영 중인 큰 테이블에 인덱스를 추가할 때 그대로 쓰면 락이 길게 잡힙니다. 공식 문서가 제시하는 우회는 세 단계입니다.

```sql
-- 1) 부모에는 INVALID 상태의 인덱스만 만든다 (파티션에 자동 적용되지 않음)
CREATE INDEX CONCURRENTLY ON ONLY event_log (tenant_id, created_at DESC);

-- 2) 각 파티션에 CONCURRENTLY로 만든다
CREATE INDEX CONCURRENTLY event_log_2026_12_17_tenant_idx
    ON event_log_2026_12_17 (tenant_id, created_at DESC);

-- 3) 부모 인덱스에 붙인다 (모두 붙으면 자동으로 VALID)
ALTER INDEX event_log_tenant_id_created_at_idx
    ATTACH PARTITION event_log_2026_12_17_tenant_idx;
```

`UNIQUE`·`PRIMARY KEY` 제약도 같은 방식으로 만들 수 있습니다(제약이 인덱스를 암묵 생성한 뒤 `ALTER INDEX ... ATTACH PARTITION`).

### 2.3 파티션 키는 함수로 감싸지 않는다

제약 조건 때문에 파티션 키를 `date_trunc('day', created_at)` 같은 표현식으로 바꾸고 싶어집니다. 유니크·PK 제약은 **파티션 키에 표현식이나 함수 호출이 있으면 만들 수 없습니다.** 게다가 프루닝에도 불리합니다. 최근 `pg_partman` 5.5.1 변경 로그에는 UUIDv7 파티션에서 시간 인코더 함수가 `VOLATILE`이라 프루닝이 막혀 모든 자식 테이블을 스캔하던 문제가 `IMMUTABLE`·`PARALLEL SAFE`로 고쳐졌다는 항목이 있습니다. 파티션 키는 **원본 컬럼 그대로**, 타입도 하나로 고정하는 것이 원칙입니다.

## 3. 프루닝 — 플래너가 보는 것은 인덱스가 아니라 경계다

### 3.1 경계만으로 파티션을 제외한다

`enable_partition_pruning`은 기본값이 `on`입니다. 이 기능이 인덱스가 아니라 파티션 경계(제약)만 보고 동작한다는 점이 중요합니다.

> Note that partition pruning is driven only by the constraints defined implicitly by the partition keys, not by the presence of indexes. Therefore it isn't necessary to define indexes on the key columns.

즉 `created_at`에 인덱스가 없어도 `WHERE created_at >= ...` 조건이 있으면 필요한 파티션만 남습니다. 반대로 인덱스가 아무리 좋아도 **조건이 파티션 경계와 맞물리지 않으면 모든 파티션을 훑습니다.**

프루닝은 세 시점에 일어나고, 확인 방법이 다릅니다.

| 시점 | 언제 | `EXPLAIN`에서 보이는 것 |
|---|---|---|
| 계획(Plan-time) | 상수 리터럴 조건 | 사라진 파티션이 플랜에 없음 |
| 실행 초기화(InitPlan) | `PREPARE`·파라미터 값이 실행 시 결정 | `Subplans Removed: N` |
| 실행 중(Run-time) | 조인 내부 파라미터 등 실행 중 변하는 값 | `(never executed)`, `loops` |

중요한 함정이 실행 초기화 단계입니다.

> It's important to note that any partitions removed by the partition pruning done at this stage are still locked at the beginning of execution.

`PREPARE`로 파라미터를 받는 조회가 200개 파티션 중 2개만 읽더라도, 실행 시작 시점에는 200개 파티션에 대한 락을 잡습니다. 파티션 수를 늘릴수록 이 오버헤드가 커지는 이유입니다.

### 3.2 프루닝이 조용히 깨지는 조건

프루닝이 안 되면 에러가 나지 않습니다. 그냥 느려집니다. 대표적인 세 가지입니다.

**① 파티션 키를 함수로 감싼 조건**

```sql
-- 프루닝 불가: 파티션 경계와 비교할 수 없다
WHERE date_trunc('day', created_at) = DATE '2026-12-17'
WHERE created_at::date = DATE '2026-12-17'

-- 프루닝 가능: 반개구간 범위 조건
WHERE created_at >= TIMESTAMPTZ '2026-12-17 00:00+09'
  AND created_at <  TIMESTAMPTZ '2026-12-18 00:00+09'
```

`created_at`에 함수를 씌우는 순간 플래너는 경계와의 관계를 증명할 수 없습니다. 표현식 인덱스를 만들어도 인덱스 스캔이 될 뿐, 파티션은 모두 남습니다. 애플리케이션 코드에서 “날짜 비교”를 만들 때 이 형태가 얼마나 자주 나오는지 세어 보면 답이 나옵니다.

**② `timestamptz`와 `timestamp`를 섞는 것**

파티션 키가 `timestamptz`인데 조건에 `timestamp` 리터럴을 주면, 세션 `TimeZone`에 따라 값이 달라집니다. 플래너가 “이 조건이 어느 경계에 속하는가”를 불변 식으로 증명할 수 없으면 프루닝이 약해지거나 사라집니다. 파티션 경계(`FOR VALUES FROM ... TO ...`)와 조회 조건의 타입을 **한쪽으로 통일**하고, 경계는 UTC 오프셋을 명시해 적는 편이 안전합니다.

**③ 파티션 키 없이 조회하는 경로**

`WHERE tenant_id = ?`만 있는 조회, `id` 단독 조회는 프루닝 대상이 아닙니다. 파티션마다 인덱스를 타고 결과를 합칩니다. 기능은 정상이지만 파티션 100개면 인덱스 100번 탐색입니다. 이런 경로가 핵심이면 파티션 키를 다른 축으로 잡거나, 최신 파티션만 보는 별도 뷰·요약 테이블을 검토해야 합니다.

```mermaid
flowchart TD
  Q["조회 조건 도착"] --> P{"파티션 키와<br/>경계 비교인가?"}
  P -->|"함수 · 캐스팅 · 타입 불일치"| S["모든 파티션 스캔<br/>에러 없이 느려짐"]
  P -->|"반개구간 범위"| T{"값을 계획 시<br/>알 수 있나?"}
  T -->|"상수 리터럴"| U["Plan-time 프루닝<br/>플랜에 없는 파티션 없음"]
  T -->|"파라미터 · 서브쿼리"| V["InitPlan 프루닝<br/>Subplans Removed 확인"]
  V --> W["제거된 파티션도<br/>실행 시작 시 락은 잡힘"]
  T -->|"조인 내부 값"| X["Run-time 프루닝<br/>never executed 확인"]
```

## 4. 무중단으로 파티션을 붙이고 떼는 법

### 4.1 락 수준이 명령마다 다르다

보관 운영은 “매일 새 파티션 추가 + 오래된 파티션 제거”의 반복입니다. 같은 목적의 명령이라도 부모 테이블에 잡는 락이 다릅니다.

| 작업 | 부모 테이블 락 | 비고 |
|---|---|---|
| `CREATE TABLE ... PARTITION OF` | `ACCESS EXCLUSIVE` | 쓰기·읽기 모두 대기 |
| `ATTACH PARTITION` | `SHARE UPDATE EXCLUSIVE` | `CREATE TABLE ... LIKE`로 미리 만들고 붙임 |
| `DROP TABLE` (파티션) | `ACCESS EXCLUSIVE` | 가장 빠르지만 순간 차단 |
| `DETACH PARTITION` | `ACCESS EXCLUSIVE` | 데이터는 남겨 두고 분리 |
| `DETACH ... CONCURRENTLY` | `SHARE UPDATE EXCLUSIVE` | 내부 트랜잭션 2개, 조건 있음 |

`SHARE UPDATE EXCLUSIVE`는 `SELECT`·`INSERT`·`UPDATE`·`DELETE`와 호환됩니다. 즉 이 락을 쓰는 경로는 서비스 트래픽을 막지 않습니다.

### 4.2 새 파티션은 “미리 만들어 두고 붙인다”

`CREATE TABLE ... PARTITION OF`는 부모에 `ACCESS EXCLUSIVE`를 잡습니다. 짧더라도 보관 배치가 도는 시간대에 서비스가 멈추면 안 되므로, 공식 문서가 권하는 순서를 씁니다.

```sql
BEGIN;

-- 1) 부모 정의를 복사해 독립 테이블을 만든다 (부모에 영향 없음)
CREATE TABLE event_log_2026_12_18
    (LIKE event_log INCLUDING DEFAULTS INCLUDING CONSTRAINTS);

-- 2) 파티션 경계와 같은 CHECK 제약을 먼저 건다 → 붙일 때 전체 스캔 생략
ALTER TABLE event_log_2026_12_18
    ADD CONSTRAINT event_log_2026_12_18_bound
    CHECK (created_at >= TIMESTAMPTZ '2026-12-18 00:00+09'
       AND created_at <  TIMESTAMPTZ '2026-12-19 00:00+09');

-- 3) 부모에 붙인다: SHARE UPDATE EXCLUSIVE만 잡힌다
ALTER TABLE event_log
    ATTACH PARTITION event_log_2026_12_18
    FOR VALUES FROM ('2026-12-18 00:00+09') TO ('2026-12-19 00:00+09');

-- 4) 중복된 CHECK 제약은 정리
ALTER TABLE event_log_2026_12_18 DROP CONSTRAINT event_log_2026_12_18_bound;

COMMIT;
```

포인트는 **`CHECK` 제약으로 “이 테이블의 모든 행이 파티션 경계 안에 있다”를 미리 증명**하는 것입니다. 그러면 `ATTACH`가 테이블을 스캔해 검증하는 단계를 건너뜁니다. 제약이 없으면 `ATTACH`는 대상 테이블에 `ACCESS EXCLUSIVE`를 잡은 채 전체 스캔을 합니다. 데이터를 먼저 적재해야 한다면 2)와 3) 사이에 넣으면 됩니다.

### 4.3 만료 파티션은 `DETACH PARTITION CONCURRENTLY`로 뗀다

`DROP TABLE`과 일반 `DETACH PARTITION`은 부모에 `ACCESS EXCLUSIVE`를 잡습니다. PostgreSQL 14부터 있는 `DETACH PARTITION ... CONCURRENTLY`는 내부적으로 **두 개의 트랜잭션**을 씁니다.

> During the first transaction, a SHARE UPDATE EXCLUSIVE lock is taken on both parent table and partition, and the partition is marked as undergoing detach; at that point, the transaction is committed and all other transactions using the partitioned table are waited for. Once all those transactions have completed, the second transaction acquires SHARE UPDATE EXCLUSIVE on the partitioned table and ACCESS EXCLUSIVE on the partition, and the detach process completes.

제약도 함께 알아야 합니다. **트랜잭션 블록 안에서는 실행할 수 없고**, 중단되면 `FINALIZE`로 마무리해야 하며, 한 파티션드 테이블에서 **동시에 하나의 파티션만 detach 대기 상태**가 될 수 있습니다.

```mermaid
sequenceDiagram
    participant OP as 운영 배치
    participant P as 부모 테이블
    participant C as 만료 파티션
    participant APP as 애플리케이션
    OP->>P: ALTER TABLE DETACH PARTITION CONCURRENTLY
    Note over P,C: 1차 트랜잭션 · SHARE UPDATE EXCLUSIVE<br/>detach 진행 중으로 표시
    APP->>P: SELECT · INSERT 계속 가능
    Note over P: 기존 트랜잭션 종료 대기
    Note over P,C: 2차 트랜잭션 · 부모 SUE · 파티션 AEL
    OP->>C: 파티션 경계와 같은 CHECK 제약 자동 추가
    Note over OP,C: 백업 · COPY · DROP TABLE로 마무리
```

### 4.4 DEFAULT 파티션은 양날의 검이다

`DEFAULT` 파티션은 경계 밖 데이터를 받아 “INSERT가 실패하는 장애”를 막아 줍니다. pg_partman도 기본으로 만들어 줍니다. 그런데 운영에서는 세 가지 대가가 있습니다.

1. **새 파티션을 붙일 때 DEFAULT를 스캔합니다.** 새 파티션 경계에 해당하는 행이 DEFAULT에 있는지 확인해야 하므로, DEFAULT 파티션에 `ACCESS EXCLUSIVE`를 잡고 전체 스캔합니다. 행이 실제로 있으면 `ATTACH`가 에러로 실패합니다. 미리 “겹치는 행이 없다”는 `CHECK` 제약을 걸어 두면 스캔을 생략할 수 있습니다.
2. **`DETACH PARTITION ... CONCURRENTLY` 자체가 허용되지 않습니다.** 공식 문서에 명시된 제한입니다. `DEFAULT` 파티션이 있는 구조에서는 4.3의 무중단 분리를 쓸 수 없고, `ACCESS EXCLUSIVE`를 잡는 일반 `DETACH`로 돌아가야 합니다.
3. **DEFAULT에 데이터가 쌓이면 성능이 무너집니다.** 경계 밖 데이터가 많아지면 파티션 프루닝이 사실상 무력해지고, 파티션 추가 비용도 커집니다.

그래서 실무 원칙은 이렇게 정리됩니다. **무중단 분리가 필요하면 `DEFAULT` 없이 운영하고, `premake`를 넉넉히 두어 경계 밖 INSERT를 구조적으로 막는다.** 부득이 `DEFAULT`를 둔다면 `check_default()` 같은 모니터링으로 “DEFAULT에 행이 0인지”를 매일 확인해야 합니다.

## 5. pg_partman 5.x — 자동화와 아카이빙

### 5.1 5.x는 선언적 파티셔닝 전용이다

`pg_partman`은 파티션 생성·보관을 자동화하는 확장입니다. 2026-12 기준 최신은 **5.5.1**이고, 최소 PostgreSQL은 **14**입니다. 5.x에서 가장 중요한 변화는 다음 두 가지입니다.

- **트리거 기반 파티셔닝 지원 제거.** 모든 파티셔닝이 내장 선언적 파티셔닝으로 이뤄집니다. `type`은 선언적 방식의 종류를 뜻하며, 현재 **range**와 (정수 간격 1일 때의) **list**를 지원합니다.
- **함수 이름 변경.** `create_parent()`는 5.4.0에서 `create_partition()`으로 대체됐습니다(구 이름은 호환용으로 유지).

```sql
SELECT partman.create_partition(
    p_parent_table          := 'public.event_log',
    p_control               := 'created_at',
    p_interval              := '1 day',
    p_premake               := 14,          -- 기본 4 (현재 포함 최소 5개 유지)
    p_default_table         := false,       -- 무중단 DETACH CONCURRENTLY를 쓰려면
    p_automatic_maintenance := 'on'
);
```

`p_premake`는 “현재 파티션보다 몇 개를 미리 더 만들어 둘지”입니다. 기본값 4는 일 파티션이면 나흘치 여유밖에 되지 않으므로, 주말·연휴를 넘기려면 14 이상으로 두는 편이 안전합니다. `run_maintenance()`를 주기 실행하면 새 파티션 생성과 보관 정책이 함께 처리됩니다. 실행 주체는 `pg_cron`이나 확장에 포함된 백그라운드 워커(`pg_partman_bgw`)입니다.

> 5.5.0에서 백그라운드 워커의 기본 역할이 `partman_maintainer`로 바뀌었습니다. 이 역할이 없거나 권한이 없으면 워커가 조용히 실패하므로, 업그레이드 후 `pg_partman_bgw.role` 설정과 역할 권한을 먼저 확인해야 합니다.

### 5.2 보관(retention) 설정의 세 가지 주의점

`retention`은 `part_config` 테이블(또는 함수 인자)에 interval로 적습니다.

```sql
UPDATE partman.part_config
   SET retention                = '90 days',
       retention_keep_table     = true,   -- 기본값: DROP이 아니라 분리
       automatic_maintenance    = 'on'
 WHERE parent_table = 'public.event_log';
```

- **단위를 반드시 적습니다.** 단위 없는 숫자는 초로 해석됩니다. `90`이라고 쓰면 90초가 되어 거의 모든 파티션이 대상이 됩니다.
- **기본은 DROP이 아니라 분리입니다.** `retention_keep_table`이 기본 `true`라서 테이블은 detach만 되고 남습니다. 데이터를 정말 버리려면 `false`로 바꾸거나, 분리 후 `DROP TABLE`을 별도로 실행합니다.
- **다른 스키마로 옮길 수 있습니다.** `retention_schema`를 지정하면 삭제 대신 그 스키마로 테이블을 이동시킵니다. 이 옵션을 쓰면 `retention_keep_table`은 무시됩니다.

한 가지 더: **pg_partman의 보관 처리는 `DETACH PARTITION CONCURRENTLY`를 쓰지 않습니다.** 확장 문서에 그 옵션이 없으므로, 보관 배치가 도는 순간 부모에는 `ACCESS EXCLUSIVE`가 잡힙니다. 무중단이 꼭 필요하면 `automatic_maintenance = 'off'`로 두고, 만료 파티션 분리만 직접 `DETACH ... CONCURRENTLY`로 실행하는 편이 안전합니다.

### 5.3 분리한 파티션은 “지우기 전에 보관한다”

`retention_keep_table = true`의 진짜 목적은 아카이빙입니다. 분리된 테이블은 평범한 테이블이므로 `COPY`, `pg_dump`, 또는 오브젝트 스토리지로 내보내는 도구를 그대로 쓸 수 있습니다.

```mermaid
flowchart TD
  A["run_maintenance()"] --> B{"새 파티션<br/>필요한가?"}
  B -->|"예"| C["미리 생성<br/>premake 유지"]
  B -->|"아니오"| D{"retention 초과<br/>파티션 있나?"}
  D -->|"없음"| E["종료"]
  D -->|"있음"| F["DETACH<br/>retention_keep_table"]
  F --> G["COPY · pg_dump<br/>Parquet · S3 적재"]
  G --> H["검증 후 DROP TABLE"]
  F --> I["DEFAULT 파티션 감시<br/>check_default()"]
```

적재가 끝난 뒤 `DROP TABLE`을 실행하면 그때는 이미 서비스 쿼리 대상이 아니므로 락이 문제되지 않습니다. 반대로 “분리와 동시에 삭제”를 원한다면 `retention_keep_table = false`가 되고, 그 순간의 `ACCESS EXCLUSIVE`를 감수해야 합니다. **보관 기간이 지난 데이터를 정말 버려도 되는지**는 기술 문제가 아니라 정책 문제이므로, 삭제 전에 한 번 더 확인하는 단계를 두는 편이 좋습니다.

## 6. 마무리 — 도입 전 체크리스트

- **지우는 단위** — 행 단위 `DELETE`를 파티션 단위 `DROP`·`DETACH`로 바꾼다. 공간 반환과 VACUUM 부하가 함께 사라진다.
- **제약** — 모든 `PRIMARY KEY`·`UNIQUE`에 파티션 키를 넣는다. `id`에 시각을 담는 UUIDv7·TSID가 가장 깔끔하다.
- **파티션 수** — 플래너는 수천 개까지 견디지만, 세션 메모리와 락은 파티션 수에 비례한다. 일·월 간격으로 100~300개를 목표로 한다.
- **프루닝** — 조건은 반개구간 범위로 쓰고, 파티션 키를 함수로 감싸지 않는다. `timestamptz`/`timestamp`를 섞지 않는다.
- **추가** — `CREATE TABLE ... PARTITION OF` 대신 `LIKE` + `CHECK` + `ATTACH PARTITION`으로 `SHARE UPDATE EXCLUSIVE`만 잡는다.
- **분리** — `DETACH PARTITION ... CONCURRENTLY`는 트랜잭션 블록 밖에서, `DEFAULT` 파티션이 없을 때만 동작한다.
- **DEFAULT** — 장애 방지와 무중단 분리는 함께 얻기 어렵다. `premake`를 넉넉히 두고 `DEFAULT` 없이 가는 쪽을 기본으로 검토한다.
- **자동화** — pg_partman 5.x의 `create_partition()`·`run_maintenance()`·`retention`을 쓰되, 단위 없는 숫자가 초로 해석되는 점과 보관 처리가 `CONCURRENTLY`가 아니라는 점을 기억한다.

파티셔닝은 “큰 테이블을 쪼개는 일”이 아니라 **데이터의 수명을 스키마 구조로 표현하는 일**입니다. 보관 정책을 코드 한 줄의 `DELETE`로 두는 동안에는 매일 밤 같은 비용을 치릅니다. 파티션 경계를 한 번 제대로 잡아 두면, 그 비용은 `DROP TABLE` 한 줄로 줄어듭니다. 함께 보면 좋은 글: [PostgreSQL VACUUM·autovacuum 튜닝](/posts/postgresql-vacuum-autovacuum-tuning/), [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/), [무중단 스키마 마이그레이션](/posts/zero-downtime-schema-migration/), [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/), [PostgreSQL 19](/posts/postgresql-19/).
