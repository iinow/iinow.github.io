---
layout: post
title: "ClickHouse 실무 설계 — MergeTree ORDER BY, ReplacingMergeTree·FINAL, Materialized View, PostgreSQL CDC까지"
summary: "ClickHouse 26.8 LTS 기준으로 MergeTree ORDER BY·PARTITION BY 설계, ReplacingMergeTree와 FINAL, 증분·Refreshable MV, async_insert와 PostgreSQL CDC 적재까지 정리."
image: /img/og/clickhouse-olap-production-design.png
image_alt: "ClickHouse 실무 설계 — MergeTree ORDER BY, ReplacingMergeTree·FINAL, Materialized View, PostgreSQL CDC까지"
category: 개발
lang: ko
ref: clickhouse-olap-production-design
---

<dl class="facts">
  <div><dt>최신 안정</dt><dd class="long">26.12.4</dd></div>
  <div><dt>LTS</dt><dd class="long">26.8.73</dd></div>
  <div><dt>그래뉴얼</dt><dd class="long">8,192행</dd></div>
  <div><dt>정확 조회</dt><dd class="long">FINAL</dd></div>
</dl>

ClickHouse는 행을 제자리에서 고치는 OLTP 데이터베이스가 아니라, 컬럼 단위로 정렬해 쌓아 둔 **불변 파트(part)** 를 배경에서 합쳐 가며 읽는 OLAP 데이터베이스입니다. PostgreSQL에서는 인덱스를 걸고 `UPDATE`를 실행하면 끝나지만, ClickHouse에서는 같은 요청을 테이블 엔진, 정렬 키, 파티션 키, 적재 경로 네 가지 설계 결정으로 풀어야 합니다. 이 설계를 잘못 잡으면 데이터가 조금만 늘어도 `Too many parts`가 터지고, `FINAL`을 붙인 대시보드가 테이블 전체를 읽고, CDC로 복제한 행이 `FINAL` 뒤에서도 두 개로 보입니다.

2026년 12월 22일 기준 최신 안정판은 `v26.12.4.14-stable`, 장기 지원판은 `v26.8.73.10-lts`입니다. 26.8 LTS는 2026년 8월 27일에 나온 버전으로, 이 글의 기준선입니다. 여기에 26.11에서 기본으로 켜진 비용 기반 JOIN 옵티마이저, `INSERT ... RETURNING`, Vortex 파일 포맷, 그리고 26.8의 `max_insert_threads = auto`나 Atomic `POPULATE`처럼 업그레이드할 때 동작이 달라지는 항목을 함께 정리합니다.

이 글은 운영에 올리기 전에 정해야 할 설계를 여섯 갈래로 다룹니다.

1. OLTP와 다른 ClickHouse 구조 — 불변 파트와 배경 병합, 26.8 LTS·26.11·26.12 변화
2. MergeTree `ORDER BY`·`PRIMARY KEY`·`PARTITION BY` 설계 원칙
3. `ReplacingMergeTree`와 `FINAL`, soft delete 실무 설계
4. Materialized View — 증분 MV와 Refreshable MV, `Summing`·`AggregatingMergeTree`
5. 적재 전략 — 배치, `async_insert`, Kafka, PostgreSQL CDC
6. 운영 트러블슈팅 — `Too many parts`, `EXPLAIN ESTIMATE`, `system.parts` 점검과 체크리스트

## 1. OLTP와 다른 ClickHouse 구조와 26.8 LTS / 26.11~26.12 변화

### 1.1 불변 파트, 그래뉴얼, 배경 병합

ClickHouse의 `MergeTree` 계열 테이블은 `INSERT` 하나마다 새 파트를 디스크에 만듭니다. 파트 안의 행은 `ORDER BY`로 정렬되고, 파트는 `index_granularity`(기본 8,192행) 단위의 **그래뉴얼**로 나뉩니다. 기본 인덱스는 행마다가 아니라 그래뉴얼의 첫 행마다 표식(mark)을 두는 **희소 인덱스**라서, 수십억 행 테이블의 인덱스도 메모리에 들어갑니다. 대신 읽어야 할 범위 양 끝에서 최대 두 그래뉴얼만큼 여분 행을 더 읽을 수 있습니다.

`INSERT`가 만든 파트는 백그라운드 병합이 더 큰 파트로 합칩니다. 이 병합은 비동기이고 언제 끝나는지 보장하지 않습니다. 그래서 `ReplacingMergeTree`의 중복 제거처럼 "병합이 해 주는 일"은 최종적 일관성만 제공합니다. 반대로 파티션은 파트와 함께 데이터 관리 단위가 됩니다. 서로 다른 파티션의 파트는 병합되지 않으므로, 파티션을 잘게 쪼개면 병합이 파티션 안에서만 일어나 파트가 쌓이기 쉽습니다.

```mermaid
flowchart TD
  A["INSERT 블록<br/>정렬 키로 정렬"] --> B["새 파트<br/>디스크에 기록"]
  B --> C["백그라운드 병합<br/>같은 파티션 안에서만"]
  C --> D["큰 파트<br/>그래뉴얼 8,192행 단위"]
  D --> E["SELECT<br/>희소 인덱스로 그래뉴얼 건너뛰기"]
  B -.-> F["증분 MV 트리거<br/>새 블록만 변환"]
  F --> G["대상 테이블<br/>Summing · AggregatingMergeTree"]
```

### 1.2 26.8 LTS — 업그레이드 전에 행동이 달라지는 것

26.8은 LTS라서 운영 클러스터가 오래 머무는 버전입니다. 기능보다 먼저 봐야 할 것은 기본값 변경과 하위 호환 항목입니다.

| 변경 | 내용 | 운영 영향 |
|---|---|---|
| `max_insert_threads` 기본값 | `1` → `auto`(서버 CPU 코어 수, 메모리 압박 시 축소) | `INSERT SELECT`와 조건을 만족하는 일반 `INSERT`가 병렬화됩니다. 파트 수와 행 순서가 달라질 수 있어, 이전 동작이 필요하면 `max_insert_threads = 1` 또는 `compatibility` 26.8 미만 |
| Atomic `POPULATE` | `CREATE MATERIALIZED VIEW ... POPULATE`가 기본(`materialized_views_populate_atomically = 1`)으로 소스 테이블에 짧은 배타 락을 걸고 구독과 스냅샷을 함께 잡습니다 | 같은 서버의 동시 `INSERT`가 누락·중복 없이 정확히 한 번 전달됩니다. 단일 로컬 서버 기준이며, 다른 레플리카·Distributed 경로는 제외입니다. `POPULATE`와 `TO`를 함께 쓰는 문법도 허용됩니다 |
| `run_query_in_background` | `SETTINGS run_query_in_background = 1`이면 서버가 빈 결과를 바로 돌려주고 연결이 끊겨도 끝까지 실행 | `INSERT ... SELECT`, `CREATE TABLE ... AS SELECT`, `POPULATE` 같은 장기 작업용. 결과는 버려지고 `query_id`로 `system.processes`·`system.query_log`에서 추적 |
| 적응형 병렬 `GROUP BY` | `enable_adaptive_aggregator` 기본. 스레드별 해시 테이블을 얼리다가 드문 키는 버킷으로 보내 나중에 한 번만 집계 | 데이터 분포에 따라 병합식·분할식을 섞습니다. GROUP BY + ORDER BY + LIMIT 융합 최적화도 함께 들어옴 |
| 문자열 키 집계 | `enable_packed_string_keys_in_aggregation` 기본. 단일 `String` 키에 16바이트 압축 참조(11바이트까지 인라인) 사용 | 대부분 빨라지지만, 11바이트보다 긴 키가 아주 적은 종류일 때는 예전 방식이 나을 수 있음 |
| 컬럼 통계 자동 생성 | 작은 테이블은 `INSERT` 시점에 통계를 만듭니다(`materialize_statistics_on_insert_max_table_size` 기본 25 GiB) | 비용 기반 JOIN 옵티마이저가 갓 적재한 차원 테이블의 추정치를 바로 씁니다 |
| IEJoin | `join_algorithm`에 `ie_join` 추가. 부등호 두 개로 조인하는 구간·범위 조인이 필터드 CROSS JOIN 대신 정렬 기반으로 실행 | 20만 × 20만 구간 조인이 112초에서 1.06초로 줄어든 예시가 릴리스 자료에 있습니다 |
| `X-ClickHouse-Format` | 이 헤더가 쿼리 문자열의 `FORMAT` 절을 덮어씁니다 | HTTP 중계·프록시가 포맷을 강제하는 도구에 영향 가능 |
| `JSONEachRow` 숫자 `DateTime` | 따옴표 없는 `DateTime`·`DateTime64` 숫자를 Unix 타임스탬프로 해석 | 이전에는 `DateTime64`에 정수를 넣으면 스케일된 원시값으로 읽혀 1970년대로 보였습니다. 따옴표 친 문자열과 ClickHouse 출력은 영향 없음 |
| `AggregatingMergeTree` 스키마 검사 | 정렬 키에도 없고 집계 상태(`AggregateFunction`·`SimpleAggregateFunction`)도 아닌 컬럼을 생성 시 거부 | 그런 컬럼은 병합 때 임의 값으로 접혀 잘못된 결과를 냈습니다. 예전 동작은 `allow_dimensions_outside_sorting_key = 1` |
| 통합 INSERT 중복 제거 해시 | 동기·비동기 INSERT가 같은 해시를 씁니다. `insert_deduplication_version`에 옛 값이 남아 있으면 서버가 뜨지 않음 | 롤링 업그레이드 시 `compatible_double_hashes`를 먼저 거치는 절차가 문서에 안내됩니다 |

### 1.3 26.11과 26.12 — 기본이 된 비용 기반 조인과 `INSERT ... RETURNING`

26.11은 JOIN 순서를 비용으로 고르는 옵티마이저를 기본으로 켰습니다. DPsub라는 동적 계획법으로 최대 10개 테이블의 조인 트리를 비교하고, 10개를 넘으면 기존 탐욕 방식으로 돌아갑니다. `LEFT`·`RIGHT`·`FULL`과 `SEMI`·`ANTI` 조인도 결과가 바뀌지 않는 범위에서 재정렬하며, 이를 위한 충돌 감지기가 들어갔습니다. 같은 릴리스에 `INSERT ... RETURNING`이 추가되어, 들어오는 배치에 대해 `DEFAULT`·`MATERIALIZED`로 채워진 값까지 포함한 요약을 같은 쿼리에서 돌려받을 수 있습니다. `RETURNING` 안의 `FROM 테이블`은 기존 테이블 내용이 아니라 이번에 넣는 배치를 가리킵니다. Vortex 컬럼 포맷 읽기·쓰기도 이 버전에 들어왔습니다.

12월 22일 현재 각 라인의 최신 패치는 다음과 같습니다.

| 라인 | 최신 릴리스 | 비고 |
|---|---|---|
| 26.12 | `v26.12.4.14-stable` (2026-12-22) | 최신 안정판 |
| 26.11 | `v26.11.28.15-stable` (2026-12-22) | 비용 기반 JOIN 옵티마이저, `INSERT ... RETURNING`, Vortex |
| 26.10 | `v26.10.38.16-stable` (2026-12-22) | 안정판 라인 |
| 26.8 | `v26.8.73.10-lts` (2026-12-22) | 26.8 LTS 원릴리스 2026-08-27. 이 글의 기준선 |
| 26.3 | `v26.3.83.10-lts` (2026-12-22) | 이전 LTS 라인 |

## 2. MergeTree `ORDER BY`·`PRIMARY KEY`·`PARTITION BY` 설계 원칙

### 2.1 희소 인덱스는 "앞 컬럼"을 이분 탐색한다

기본 인덱스는 그래뉴얼의 첫 행 값만 저장합니다. `ORDER BY (tenant_id, event_time, event_id)`라면 인덱스 항목은 `(tenant_id, event_time, event_id)` 튜플의 첫 행 값입니다. 여러 컬럼 키에서 ClickHouse는 첫 컬럼은 이분 탐색으로 찾고, 뒤따르는 컬럼은 앞 컬럼의 같은 값 구간 안에서 일반 제외 검색(generic exclusion search)으로 좁힙니다. 그래서

- **카디널리티가 낮은 컬럼을 앞에 둡니다.** `tenant_id`나 `status`처럼 값 종류가 적은 컬럼이 앞에 있으면 같은 값이 오래 이어져 구간을 크게 건너뛸 수 있고, 압축률도 좋아집니다. 반대로 유일한 `event_id`를 맨 앞에 두면 각 값이 한 번씩만 나와 범위를 좁히는 이점이 거의 없습니다.
- **쿼리에서 자주 거르는 컬럼이 앞에 와야 합니다.** `WHERE`에 `tenant_id`만 있으면 첫 컬럼으로 빠르게 좁히지만, `event_time`만 있으면 인덱스를 거의 쓰지 못합니다.
- **행을 유일하게 정하는 컬럼은 맨 뒤에 붙입니다.** 예를 들어 PostgreSQL 기본 키 `id`는 정렬 키의 접미사로 둡니다. 두 번째 컬럼부터는 건너뛰기 효과가 앞 컬럼보다 작습니다.
- 정렬 키가 길면 INSERT 성능과 메모리 사용이 나빠지지만, 키에 컬럼을 더 넣는 것 자체가 SELECT 성능을 떨어뜨리지는 않습니다. 필요한 컬럼만 남기세요.
- `Nullable` 컬럼을 키에 쓰는 것은 문서가 강하게 권하지 않습니다(`allow_nullable_key`를 켜야 하고, NULL은 `NULLS_LAST`로 정렬). `ORDER BY tuple()`로 키 없이 만들 수도 있지만, 그건 정렬·인덱스 이점을 모두 버리는 선택입니다.

`PRIMARY KEY`와 `ORDER BY`를 따로 적을 수도 있습니다. `ORDER BY`는 파트 안의 정렬과 인덱스 기준이고, `PRIMARY KEY`는 인덱스 항목을 어디까지 저장할지 정합니다. 대부분은 같게 두면 되고, 다르게 둘 일이 있다면 `ReplacingMergeTree`의 `FINAL` 동작(3.4절)까지 함께 확인해야 합니다.

### 2.2 `PARTITION BY`는 쿼리 가속이 아니라 데이터 관리 도구다

문서는 이렇게 못 박습니다. "파티셔닝은 주로 데이터 관리 기법이지 쿼리 최적화 도구가 아니다. 쿼리 속도는 먼저 `ORDER BY`로 해결하고, 대부분 파티션 키가 필요 없으며, 필요해도 보통 월 단위보다 잘게 나누지 않는다." 파티션이 실제로 값을 하는 곳은 이렇습니다.

- TTL·보관 정책: `ALTER TABLE ... DROP PARTITION`으로 오래된 기간을 통째로 버리거나, TTL이 파트를 통째로 지울 수 있게 합니다.
- `ReplacingMergeTree`의 `FINAL` 병합 범위: 파티션 키가 정렬 키 안에 있으면 파티션 단위로만 중복을 정리하고, 이미 하나로 병합된 파티션은 `FINAL` 비용 없이 읽습니다(3.4절).
- 백업·이동: 파트를 파티션 단위로 `FREEZE`하거나 디스크·볼륨으로 옮깁니다.

하지 말아야 할 파티셔닝은 명확합니다. `tenant_id`·`user_id`·`request_id`처럼 카디널리티가 높은 컬럼으로 나누면 파티션 수가 폭발하고, 파트는 같은 파티션 안에서만 병합되므로 파트 수가 임계값을 넘어 `Too many parts`로 이어집니다. 테넌트가 많으면 파티션이 아니라 `ORDER BY` 첫 컬럼으로 두고, 진짜 격리가 필요하면 테이블이나 데이터베이스를 나누는 쪽이 맞습니다. 파티션 키를 바꾸는 `ALTER`는 없으므로, 파티션 키는 처음에 신중히 정하고 바꿀 때는 새 테이블을 만들어 옮깁니다.

### 2.3 실무 DDL 예시

이벤트 로그를 90일 보관하는 테이블입니다.

```sql
CREATE TABLE events
(
    tenant_id      UInt32,
    event_time     DateTime64(3, 'UTC'),
    event_type     LowCardinality(String),
    event_id       UInt64 CODEC(Delta, ZSTD),
    user_id        UInt64,
    payload        JSON
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(event_time)
ORDER BY (tenant_id, toDate(event_time), event_type, event_id)
TTL toDateTime(event_time) + INTERVAL 90 DAY DELETE
SETTINGS index_granularity = 8192;
```

- `tenant_id`가 가장 앞입니다. 대부분의 쿼리가 테넌트로 거르고, 테넌트마다 데이터가 충분히 많아 같은 값 구간이 깁니다.
- `toDate(event_time)`은 일자 필터와 압축을 위한 컬럼이고, `event_type`은 카디널리티가 낮은 두 번째 필터입니다. `event_id`를 끝에 두어 행을 유일하게 정합니다.
- 파티션 키 `toYYYYMM(event_time)`은 정렬 키에 쓰인 `event_time`에서 나오므로, 같은 행의 버전이 다른 파티션에 놓이는 일이 없습니다. 이 점은 `ReplacingMergeTree`에서 특히 중요합니다.
- TTL은 `DELETE` 규칙으로 90일이 지난 행을 백그라운드에서 지웁니다. 파티션 단위로 통째로 버리는 게 목적이면 `TTL ... TO DISK`나 파티션 DROP을 함께 고려합니다.

```mermaid
flowchart TD
  A["자주 거르는 컬럼부터<br/>낮은 카디널리티 → 높은 카디널리티"] --> B["행을 유일하게 정하는 컬럼을<br/>맨 뒤에 추가"]
  B --> C{"ReplacingMergeTree인가"}
  C -->|"예"| D["정렬 키 컬럼은 불변<br/>파티션 키를 정렬 키에 포함"]
  C -->|"아니오"| E["필터 · 압축 기준으로<br/>정렬 키 확정"]
  D --> F["PARTITION BY는 월 단위<br/>TTL · 파트 관리용"]
  E --> F
```

## 3. `ReplacingMergeTree`, `FINAL`, soft delete 실무 설계

### 3.1 중복 판정은 `ORDER BY`가 하고, 승자는 `ver`가 정한다

`ReplacingMergeTree`는 같은 `ORDER BY` 값을 가진 행을 하나로 합칩니다. 유일성을 정하는 것은 `PRIMARY KEY`가 아니라 `ORDER BY`입니다. 버전 컬럼 `ver`를 주면 병합 시 같은 키 안에서 가장 큰 `ver` 행이 남고, `ver`가 같으면 마지막에 들어온 행이 남습니다. `ver`를 생략하면 마지막에 들어온 행이 남습니다.

`is_deleted` 컬럼을 지정하면 soft delete가 됩니다. `ReplacingMergeTree(ver, is_deleted)`에서 `is_deleted = 1`인 최신 버전 행은 삭제된 상태를 뜻하고, `FINAL` 조회에서 사라집니다. 단, **병합은 삭제 행을 지우지 않습니다.** 나중에 더 낮은 버전의 행이 들어와도 삭제 상태가 유지되도록 삭제 표식을 남겨 두기 때문입니다. 삭제 행까지 실제로 제거하려면 `allow_experimental_replacing_merge_with_cleanup = 1`과 함께 `OPTIMIZE TABLE ... FINAL CLEANUP`을 쓰거나, 파티션의 모든 파트가 `min_age_to_force_merge_seconds`를 넘기면 자동 병합 설정을 쓰는 방식이고, 문서는 "더 낮은 버전이 다시 들어오지 않을 것"과 "모든 레플리카가 동기화됐을 것"을 조건으로 답니다. 일반적인 대량 삭제 비율(10% 이상)에는 `ReplacingMergeTree` 대신 파티션 DROP이나 재적재가 낫다고 문서는 권합니다.

주의할 점은 정렬 키 컬럼이 **변이(immutable)** 여야 한다는 것입니다. PostgreSQL 기본 키를 정렬 키에 넣을 때 그 컬럼이 바뀌는 값이면, 같은 행이 아니라 다른 행으로 인식되어 두 버전이 모두 남습니다. 그리고 배경 병합은 최종적 일관성만 보장하므로, 정확한 결과가 필요하면 조회 시점에 중복을 정리해야 합니다.

### 3.2 `FINAL` vs `argMax` 집계

정확한 조회는 두 가지 방법이 있습니다.

- `SELECT ... FROM table FINAL WHERE ...`: 쿼리 시점에 중복과 삭제를 정리합니다. 문법이 단순하고 인덱스·파티션 최적화를 그대로 받습니다.
- `argMax(col, ver)` 집계: 키로 `GROUP BY`하면서 버전이 가장 큰 행의 값을 고릅니다. 정렬 키 필터가 약하거나 이미 키별로 묶여 있는 집계에 잘 맞습니다.

```sql
-- 방법 1: FINAL
SELECT order_id, status, amount
FROM orders FINAL
WHERE customer_id = 42 AND is_deleted = 0;

-- 방법 2: argMax
SELECT
    order_id,
    argMax(status, version) AS status,
    argMax(amount, version) AS amount
FROM orders
WHERE customer_id = 42
GROUP BY order_id
HAVING argMax(is_deleted, version) = 0;
```

`OPTIMIZE TABLE ... FINAL`로 중복을 없애 두는 방법은 권장되지 않습니다. 테이블 전체를 읽고 다시 쓰기 때문이고, 이후 들어오는 새 버전에 대비한 보장도 아닙니다. 일회성 작업이나 파티션이 더 이상 변하지 않을 때만 쓰세요.

### 3.3 soft delete DDL

```sql
CREATE TABLE orders
(
    order_id     UInt64,
    customer_id  UInt32,
    created_at   DateTime64(3, 'UTC'),
    status       LowCardinality(String),
    amount       Decimal(12, 2),
    version      UInt64,
    is_deleted   UInt8 DEFAULT 0
)
ENGINE = ReplacingMergeTree(version, is_deleted)
PARTITION BY toYYYYMM(created_at)
ORDER BY (customer_id, toYYYYMM(created_at), order_id);
```

- `customer_id`가 앞, 주문을 유일하게 정하는 `order_id`가 끝입니다. PostgreSQL 기본 키 `order_id`가 정렬 키의 접미사입니다.
- 파티션 키 `toYYYYMM(created_at)`이 정렬 키 안에 있습니다. `created_at`은 주문이 바뀌어도 변하지 않으므로, 같은 주문의 모든 버전이 같은 파티션에 들어갑니다.
- 버전은 원천 시스템의 `updated_at`이나 단조 증가 카운터, CDC 버전을 씁니다. 같은 버전이면 마지막에 들어온 행이 이기므로, 재전송으로 같은 행이 다시 와도 안전합니다.
- 삭제는 `is_deleted = 1`인 새 버전 행을 넣는 방식입니다. 한 건씩 `DELETE FROM`을 날리는 경량 삭제는 행마다 패치 파트를 만들고 병합 비용을 키우므로, CDC나 애플리케이션 삭제 이벤트를 이 행으로 흘려보냅니다.

### 3.4 `FINAL`을 빠르게 유지하는 법

`FINAL`은 인덱스와 파티션 프루닝이 먼저 데이터를 줄인 뒤에 중복을 정리할 때 빠릅니다. 공식 문서의 예시는 이 차이를 숫자로 보여 줍니다.

| 쿼리 | 읽는 파트 | 읽는 행 | 마크 |
|---|---|---|---|
| `FINAL WHERE status = 'shipped'` (정렬 키 아님) | 12 | 1,100,000 | 134 |
| `FINAL WHERE customer_id = 42` (정렬 키 첫 컬럼) | 12 | 104,142 | 12 |
| `FINAL WHERE created_at >= '2026-06-01'` (파티션 키가 정렬 키 안) | 2 | 172,205 | 21 |

정리하면 네 가지입니다.

1. **정렬 키 선두 컬럼으로 거릅니다.** `EXPLAIN ESTIMATE`로 실제 읽는 파트·행·마크를 확인합니다.
2. **파티션 키를 정렬 키에 포함합니다.** 같은 키의 버전이 다른 파티션에 있을 수 없으면, ClickHouse는 `FINAL` 전에 파티션을 먼저 자르고 파티션마다 따로 중복을 정리합니다. 하나로 병합된 파티션은 중복 정리 비용 없이 읽습니다. 이 자동 판단은 `enable_automatic_decision_for_merging_across_partitions_for_final`(26.2, 기본 켜짐)이 하지만 **정렬 키가 아니라 `PRIMARY KEY`를 봅니다.** `PRIMARY KEY`를 `ORDER BY`보다 짧게 잡았다면 파티션 키 컬럼이 `PRIMARY KEY`에도 들어 있어야 합니다.
3. **26.3 이후 기본값을 기억합니다.** 파티션 키 컬럼이 정렬 키에 없으면, 26.3부터 `defer_partition_pruning_after_final = 1`이 기본이라 `FINAL` 쿼리에서 파티션 프루닝이 미뤄집니다(같은 키가 다른 파티션에 있을 수 있어서입니다). 정말 같은 키의 버전이 한 파티션에만 산다면 `do_not_merge_across_partitions_select_final = 1`(파티션별 정리)이나 `defer_partition_pruning_after_final = 0`(프루닝만 복원)으로 되돌릴 수 있지만, 그 가정이 깨지면 중복·구버전이 보입니다.
4. **`query_plan_optimize_lazy_final`은 기본 꺼짐입니다.** 26.4에 추가된 이 설정은 조건이 맞는 행이 아주 적을 때(키 범위나 유일 ID) 먼저 기본 키 집합을 만들어 다시 읽는 방식입니다. 매칭 행이 많으면 오히려 느려지므로(10~50% 선택도에서 30~45%, `LIMIT 1`에서 최대 5배) 기본값을 켜기 전에 `EXPLAIN`으로 확인합니다.

## 4. Materialized View — 증분 MV와 Refreshable MV

### 4.1 증분 MV는 INSERT 시점에 도는 트리거다

ClickHouse의 증분 Materialized View는 PostgreSQL의 MV처럼 저장된 스냅샷이 아니라, 소스 테이블에 블록이 들어올 때 그 블록에만 쿼리를 실행해 결과를 **대상 테이블**에 넣는 트리거입니다. 그래서

- MV를 만든 뒤 들어오는 데이터만 처리합니다. 과거 데이터는 `POPULATE`나 별도 백필로 채웁니다.
- 대상 테이블은 `SummingMergeTree`·`AggregatingMergeTree`처럼 부분 상태를 합칠 수 있는 엔진이어야 합니다.
- 집계 쿼리의 `GROUP BY` 컬럼은 대상 테이블의 `ORDER BY`와 맞춰야 합니다. 어긋나면 병합이 안 되거나 값이 어긋납니다.
- MV의 `SELECT`에서 소스 테이블을 거르거나 조인하는 패턴은 블록 단위로만 동작하므로, 조인 테이블이 변하면 결과가 과거 블록에 소급되지 않습니다.

`POPULATE`는 26.8부터 소스 테이블에 짧은 배타 락을 걸고 구독 등록과 기존 데이터 스냅샷을 함께 잡아, 같은 서버에 동시에 들어오는 `INSERT`가 누락되거나 중복되지 않습니다. 단, 이 보장은 로컬 `INSERT` 경로만이고 `MergeTree` 계열과 `Memory` 소스에만 적용됩니다. 다른 레플리카나 `Distributed` 경로로 들어오는 행은 여전히 빠질 수 있고, `CREATE OR REPLACE`·`REPLACE`·`Replicated` 데이터베이스는 예전 비원자적 방식을 씁니다. `POPULATE`가 실패하면 MV는 롤백되지만, `TO` 대상 테이블에 이미 들어간 행은 남으므로 다시 만들면 그 행들이 또 들어갈 수 있습니다. 정확한 백필이 필요하면 비운 대상에 넣거나 `ReplacingMergeTree`처럼 중복을 합치는 엔진을 씁니다. ClickHouse Cloud에서는 `POPULATE`가 지원되지 않으므로 MV를 만들고 별도 `INSERT ... SELECT`로 백필하는 방식을 씁니다.

### 4.2 `SummingMergeTree`와 `AggregatingMergeTree`

`SummingMergeTree`는 같은 `ORDER BY` 값의 행을 하나로 합치면서 숫자 컬럼을 더합니다. 합계·건수 집계에 씁니다. 병합이 비동기이므로 조회할 때는 `GROUP BY`로 다시 합치거나 `FINAL`을 씁니다.

```sql
CREATE TABLE up_down_votes_per_day
(
    day       Date,
    up_votes  UInt32,
    down_votes UInt32
)
ENGINE = SummingMergeTree
ORDER BY day;

CREATE MATERIALIZED VIEW up_down_votes_per_day_mv TO up_down_votes_per_day AS
SELECT
    toDate(CreationDate) AS day,
    countIf(VoteTypeId = 2) AS up_votes,
    countIf(VoteTypeId = 3) AS down_votes
FROM votes
GROUP BY day;
```

`AggregatingMergeTree`는 `-State`, `-Merge` 조합자로 아무 집계 함수의 중간 상태나 평균·유니크 개수·분위수 같은 합칠 수 있는 상태를 저장합니다. `sum`·`min`·`max`·`any`처럼 중간 상태가 단순한 함수는 `SimpleAggregateFunction(sum, UInt64)`로 일반 값처럼 저장할 수 있습니다.

```sql
CREATE TABLE post_stats_daily
(
    day            Date,
    post_id        UInt32,
    views          SimpleAggregateFunction(sum, UInt64),
    avg_score      AggregateFunction(avg, Float64),
    p99_score      AggregateFunction(quantile(0.99), Float64)
)
ENGINE = AggregatingMergeTree
ORDER BY (day, post_id);

CREATE MATERIALIZED VIEW post_stats_daily_mv TO post_stats_daily AS
SELECT
    toDate(CreationDate) AS day,
    PostId AS post_id,
    count() AS views,
    avgState(Score) AS avg_score,
    quantileState(0.99)(Score) AS p99_score
FROM posts
GROUP BY day, post_id;

SELECT day, sumMerge(views) AS views, avgMerge(avg_score) AS avg_score
FROM post_stats_daily
GROUP BY day;
```

26.8의 `AggregatingMergeTree`는 정렬 키에도 없고 집계 상태도 아닌 컬럼을 테이블 생성 시 거부합니다. 그런 컬럼은 병합 때 임의의 값 하나로 접혀 `GROUP BY`나 필터 결과가 틀어졌기 때문입니다. 차원 컬럼이 정말 필요하면 정렬 키에 넣거나 `allow_dimensions_outside_sorting_key = 1`로 예전 동작을 유지해야 합니다.

### 4.3 Refreshable MV는 주기적 전체 재계산이다

Refreshable MV는 복잡한 조인, Top-N, 룩업 테이블처럼 증분으로 쌓기 어려운 결과를 주기적으로 전체 재계산해 테이블에 씁니다.

```sql
CREATE MATERIALIZED VIEW posts_with_links_mv
REFRESH EVERY 1 HOUR TO posts_with_links AS
SELECT ...
FROM posts
LEFT JOIN postlinks ON ...;

SELECT database, view, status,
       last_success_time, next_refresh_time, read_rows, written_rows
FROM system.view_refreshes;
```

- `REFRESH EVERY 1 MINUTE`처럼 주기를 정하고, `APPEND`를 붙이면 결과를 교체하지 않고 뒤에 추가해 시점 스냅샷으로 씁니다.
- 갱신 주기가 쿼리 실행 시간보다 짧으면 다음 갱신이 밀리거나 겹치므로, `system.view_refreshes`의 `last_success_time`·`next_refresh_time`·`status`를 보고 주기를 정합니다.
- Keeper로 조율하지 않는 Refreshable MV는 서버가 재시작하면 마지막 갱신 시각을 잊어 여러 뷰가 한꺼번에 갱신될 수 있습니다.
- 뷰끼리 의존 관계를 두어 앞 뷰가 끝난 뒤 다음 뷰를 돌리는 DAG도 만들 수 있습니다.
- 소스가 PostgreSQL 뷰처럼 CDC가 잡지 못하는 것이면, `postgresql()` 테이블 함수를 읽는 Refreshable MV로 주기적으로 다시 읽는 방법이 있습니다.

```mermaid
flowchart TD
  A{"단일 테이블의<br/>새 블록만으로 갱신되나"} -->|"예"| B["증분 MV<br/>INSERT 시점 변환"]
  A -->|"아니오"| C{"주기적 전체 재계산이<br/>허용되나"}
  C -->|"예"| D["Refreshable MV<br/>REFRESH EVERY ... TO"]
  C -->|"아니오"| E["원본 테이블 재설계<br/>비정규화 · ORDER BY 조정"]
  B --> F["대상 테이블<br/>Summing · AggregatingMergeTree"]
  D --> G["system.view_refreshes로<br/>성공 · 다음 시각 확인"]
```

| 항목 | 증분 MV | Refreshable MV |
|---|---|---|
| 갱신 시점 | INSERT 시점, 새 블록마다 | 정해진 주기, 전체 재계산 |
| 적합한 작업 | 단일 테이블 집계·변환 | 복잡한 조인, Top-N, 룩업 |
| 상태 저장 | `Summing`·`AggregatingMergeTree`의 중간 상태 | 대상 테이블에 결과 전체 |
| 과거 데이터 | `POPULATE` 또는 별도 백필 | 첫 갱신이 자동으로 전체를 채움 |
| 비용 | INSERT 경로에 추가 | 갱신마다 원본 전체 스캔 |
| 주의점 | 조인·룩업 변경이 소급되지 않음 | 주기가 실행 시간보다 짧으면 밀림 |

## 5. 적재 전략 — 배치, `async_insert`, Kafka, PostgreSQL CDC

### 5.1 배치 크기와 멱등 재시도

동기 INSERT는 쿼리마다 파트를 최소 하나 만듭니다. 문서의 권장은 **최소 1,000행, 가능하면 10,000~100,000행 배치**와 **초당 약 한 번의 INSERT**입니다. 배치를 보낼 때는 정렬 키 순서로 미리 정렬하면 서버의 정렬 단계를 건너뜁니다. 포맷은 Native가 가장 효율적이고, Java 클라이언트는 RowBinary, `JSONEachRow`는 파싱 비용이 커서 소량이나 빠른 연동에 씁니다.

재시도는 멱등합니다. ClickHouse는 블록 전체의 해시로 중복 INSERT를 제거하므로, **같은 내용을 같은 순서로** 다시 보내면 한 번만 들어갑니다. 복제 테이블은 `replicated_deduplication_window`(기본 최근 10,000블록)와 `replicated_deduplication_window_seconds`(기본 3,600초) 창 안에서 해시를 Keeper에 보관합니다. 복제가 아닌 `MergeTree`는 `non_replicated_deduplication_window`를 양수로 둬야 이 중복 제거가 켜집니다. 26.2부터 비동기 INSERT도 중복 제거 대상이 됐고, 26.8부터는 동기·비동기 모두 같은 통합 해시를 씁니다. 재시도할 때는 행을 추가·삭제·재정렬하지 말고 보냈던 배치 그대로 다시 보내야 합니다.

### 5.2 `async_insert` — 서버가 대신 모아 준다

클라이언트에서 배치하기 어려운 로그·메트릭·트레이스처럼 작은 INSERT가 많으면 서버가 버퍼에 모았다가 조건이 차면 디스크로 내려 줍니다.

```sql
INSERT INTO events
SETTINGS async_insert = 1, wait_for_async_insert = 1
FORMAT JSONEachRow
{...}
```

| 설정 | 기본값 | 설명 |
|---|---|---|
| `async_insert_max_data_size` | 10 MiB (Cloud 100 MiB) | 버퍼가 이 크기에 차면 flush |
| `async_insert_busy_timeout_ms` | 적응형 50~200 ms (Cloud 최대 1,000 ms) | `async_insert_use_adaptive_busy_timeout`(24.2+, 기본)이 유입 속도에 따라 최소~최대 사이에서 조정 |
| `async_insert_max_query_number` | 450 | 버퍼에 쌓인 INSERT 쿼리 수가 이 값에 닿으면 flush |
| `async_insert_threads` | 16 | flush 스레드 수이자 버퍼 큐의 샤드 수 |
| `wait_for_async_insert` | 1 | flush가 끝난 뒤에 응답. 0은 버퍼에 넣자마자 응답하고 실패해도 클라이언트가 모름 |

`async_insert = 1`이면 `wait_for_async_insert = 1`을 함께 쓰는 것이 문서의 강한 권고입니다. 파싱·스키마 검증은 flush 시점에 일어나서, 한 행이라도 오류면 그 쿼리의 데이터 전체가 거부됩니다. 버퍼는 INSERT 모양과 설정 조합별로, 클러스터에서는 노드별로 따로 있습니다. 파티션 키 카디널리티가 높으면 비동기여도 `Too many parts`는 납니다. 종료 전 버퍼를 비우려면 `SYSTEM FLUSH ASYNC INSERT QUEUE`를 실행합니다.

### 5.3 Kafka — 세 가지 경로의 전달 보장

Kafka에서 ClickHouse로 들어오는 경로는 셋이고, 전달 보장이 다릅니다.

| 경로 | 전달 보장 | 특징 |
|---|---|---|
| Kafka 테이블 엔진 | at-least-once | ClickHouse 서버 안에서 소비. 설정이 간단하지만 컨슈머가 서버와 함께만 확장되고 오류 처리·디버깅이 제한적. exactly-once는 없음 |
| Kafka Connect Sink | exactly-once 선택(`exactlyOnce`) | KeeperMap을 상태 저장소로 써서 블록을 일관되게 구성. 삭제(톰스톤)는 지원하지 않음 |
| ClickPipes for Kafka | exactly-once 선택 | 관리형. 정확히 한 번 모드의 중복 제거는 테이블 중복 제거 창(기본 10,000블록 또는 1시간) 안에서만 동작 |

컨슈머는 블록을 INSERT한 뒤에 오프셋을 커밋하므로, 그 사이에 죽으면 같은 블록을 다시 읽습니다. 이 재전송을 흡수하는 방법은 두 가지입니다.

- **이벤트 토픽**: `ORDER BY` 끝에 `_partition`, `_offset` 가상 컬럼을 붙여 `ReplacingMergeTree`로 두면, 같은 메시지의 재전송이 같은 키로 접힙니다. `FINAL`로 읽습니다.
- **키 기반 토픽**: 메시지 키를 정렬 키로 두고, 값에 버전과 삭제 표식을 넣어 `ReplacingMergeTree(version, is_deleted)`로 읽습니다. 톰스톤(null 값)은 "이 키를 지웠다"는 뜻이므로 `is_deleted = 1` 행으로 바꿔 넣습니다. Kafka 테이블 엔진 문서는 null 값 메시지 처리를 다루지 않으므로, 톰스톤이 필요하면 직접 확인하거나 ClickPipes·Connect 경로를 씁니다.

토픽이 컴팩션되면 톰스톤은 `delete.retention.ms`(기본 24시간)가 지나면 사라지므로, 컨슈머가 오래 멈춰 있으면 삭제를 놓칠 수 있습니다. Kafka 테이블 엔진은 오프셋을 MV INSERT가 끝나면 커밋하지만 새 파트가 기본으로 fsync되지 않아, 정전 시 조용히 행이 사라질 수 있습니다. 대상 테이블에 `fsync_after_insert`·`fsync_part_directory`를 켜서 이 창을 줄입니다.

### 5.4 PostgreSQL CDC — ClickPipes와 PeerDB

PostgreSQL의 변경을 ClickHouse로 복제하는 경로는 ClickHouse Cloud의 ClickPipes for Postgres(내부가 PeerDB)와, 셀프 호스팅에서 쓰는 PeerDB/ClickPipes 오픈소스 조합이 있습니다. 원리는 같습니다. PostgreSQL의 논리 디코딩(`wal_level = logical`)과 복제 슬롯, 발행(publication)으로 커밋된 변경만 받아, UPDATE를 새 버전 행으로, DELETE를 삭제 표시 행으로 바꿔 `ReplacingMergeTree`에 넣습니다.

```sql
-- PostgreSQL: 복제 대상 테이블과 정렬 키에 맞춘 replica identity
CREATE UNIQUE INDEX orders_tenant_id_idx ON orders (tenant_id, id);
ALTER TABLE orders REPLICA IDENTITY USING INDEX orders_tenant_id_idx;

-- ClickHouse: ClickPipes/PeerDB가 만드는 형태의 대상 테이블
CREATE TABLE orders
(
    id              Int64,
    tenant_id       Int32,
    created_at      DateTime64(6),
    status          String,
    amount          Decimal(12, 2),
    _peerdb_synced_at DateTime64(9) DEFAULT now64(),
    _peerdb_is_deleted Int8,
    _peerdb_version Int64
)
ENGINE = ReplacingMergeTree(_peerdb_version)
PARTITION BY toYYYYMM(created_at)
ORDER BY (tenant_id, toYYYYMM(created_at), id);

-- 조회: 중복 제거 + 삭제 행 제외
SELECT count()
FROM orders FINAL
WHERE _peerdb_is_deleted = 0 AND tenant_id = 7;
```

운영에서 자주 걸리는 곳은 이렇습니다.

- **복제 슬롯과 발행**: `wal_level = logical`이어야 하고, 슬롯과 발행이 있어야 합니다. 슬롯이 소비되지 않으면 WAL이 쌓여 `max_slot_wal_keep_size`에 걸릴 수 있으니 `pg_replication_slots`와 WAL 디스크 사용량을 감시합니다. Debezium 쪽 설정은 [CDC·Debezium 실무 설계](/posts/cdc-debezium-postgresql-production-design/)에서 더 자세히 다뤘습니다.
- **프록시 연결 불가**: PgBouncer, RDS Proxy, Supabase Pooler 같은 풀러를 거쳐서는 CDC 복제를 붙일 수 없습니다. 실제 데이터베이스 주소로 연결합니다.
- **기본 키 또는 replica identity 필수**: 테이블에 기본 키가 없으면 `REPLICA IDENTITY FULL`이나 `USING INDEX`가 있어야 합니다. 둘 다 없으면 복제가 되지 않습니다. `FULL`은 갱신·삭제가 잦은 테이블에서 WAL을 더 많이 씁니다.
- **기본 키 변경**: PostgreSQL에서 기본 키를 바꾸면 ClickHouse에서는 다른 키의 새 행으로 보여, 옛 행과 새 행이 모두 남습니다. 기본 키는 불변으로 설계합니다.
- **정렬 키를 기본 키와 다르게 할 때**: ClickHouse `ORDER BY`의 끝에 PostgreSQL 기본 키가 접미사로 와야 하고, 정렬 키의 나머지 컬럼이 바뀌거나 삭제될 때 값이 비지 않도록 PostgreSQL의 `REPLICA IDENTITY`를 그 컬럼을 포함한 유니크 인덱스나 `FULL`로 둡니다. 기본 키가 없는 테이블에 `FULL`을 쓰면 ClickPipes는 모든 컬럼을 정렬 키로 잡아, 업데이트가 옛 행을 남기고 같은 행을 지우면 전부 접힙니다.
- **삭제와 TOAST**: PostgreSQL은 DELETE 이벤트에 기본 키(또는 replica identity) 컬럼 값만 보냅니다. 나머지 컬럼은 NULL로 와서, 정렬 키에 그 컬럼이 있으면 삭제 행이 기존 행과 합쳐지지 않습니다. `REPLICA IDENTITY FULL`은 바뀌지 않은 TOAST 컬럼도 함께 보냅니다.
- **롤백·뷰**: 롤백된 트랜잭션은 복제되지 않습니다. 뷰와 구체화 뷰는 논리 복제가 잡지 못하므로, 뷰가 읽는 테이블을 복제해 ClickHouse에서 뷰를 다시 만들거나 `postgresql()` 테이블 함수를 읽는 Refreshable MV를 씁니다.
- **보관 기간 차이**: PostgreSQL에서 오래된 행을 지우면 그 DELETE가 그대로 복제됩니다. ClickHouse에 더 오래 남기고 싶으면 발행에서 DELETE를 빼거나 조회 계층에서 다룹니다.

```mermaid
sequenceDiagram
  participant PG as PostgreSQL
  participant Slot as 복제 슬롯 · 논리 디코딩
  participant CP as ClickPipes · PeerDB
  participant CH as ReplacingMergeTree
  PG->>Slot: 커밋된 변경만 WAL에 기록
  Slot->>CP: INSERT · UPDATE · DELETE 이벤트
  CP->>CH: 새 버전 행과 _peerdb_version 삽입
  CP->>CH: 삭제는 _peerdb_is_deleted = 1
  Note over CH: 백그라운드 병합은 비동기<br/>최종 일관성만 보장
  CH-->>CH: SELECT FINAL · is_deleted = 0
```

## 6. 운영 트러블슈팅과 체크리스트

### 6.1 `Too many parts` — 원인은 파트를 빨리 만드는 쪽에 있다

동기 INSERT 하나가 파트를 최소 하나 만들고, 행이 여러 파티션 값에 걸치면 파티션마다 파트를 만듭니다. 배경 병합이 못 따라가 활성 파트 수가 파티션당 임계값을 넘으면 `parts_to_delay_insert`(기본 1,000)가 INSERT를 늦추고, `parts_to_throw_insert`(기본 3,000)가 `Too many parts ... Merges are processing significantly slower than inserts`로 끊습니다. 두 기본값은 25.1 이후 기준이고 그 전에는 150·300이었습니다. 테이블 전체 파트 수 한도인 `max_parts_in_total`도 따로 있습니다.

```sql
-- 파티션별 활성 파트 수
SELECT database, table, partition_id,
       count() AS active_parts,
       sum(rows) AS rows,
       formatReadableSize(sum(bytes_on_disk)) AS size_on_disk
FROM system.parts
WHERE active AND database = currentDatabase() AND table = 'events'
GROUP BY database, table, partition_id
ORDER BY active_parts DESC
LIMIT 20;

-- 현재 진행 중인 병합
SELECT database, table, elapsed, progress, num_parts, result_part_name
FROM system.merges
ORDER BY elapsed DESC;

-- INSERT 쿼리 빈도와 파트 생성 확인
SELECT event_type, count() AS inserts, sum(rows) AS rows,
       max(rows) AS max_rows, avg(rows) AS avg_rows
FROM system.part_log
WHERE event_date >= today() - 1 AND table = 'events' AND event_type = 'NewPart'
GROUP BY event_type;
```

원인은 대개 넷입니다. ① 빈번한 소량 동기 INSERT — 클라이언트 배치(10,000~100,000행, 초당 1회 이하)나 `async_insert`로 고칩니다. ② 카디널리티 높은 파티션 키 — 월 단위 같은 낮은 카디널리티로 바꿉니다. ③ 한 INSERT가 많은 파티션 값에 걸침 — 배치를 파티션 경계에 맞춰 나눕니다. ④ 디스크 여유 부족·스토리지 병목으로 병합이 실패 — `system.merges`와 서버 로그, 디스크 사용량을 봅니다. `parts_to_throw_insert`를 올리는 것은 원인을 덮는 임시방편이고, 파일·메타데이터 부담과 조회 성능 저하를 부릅니다. 문서도 원인을 찾기 전에는 올리지 말라고 합니다.

### 6.2 `EXPLAIN ESTIMATE`와 경량 삭제의 함정

설계한 키가 실제로 얼마나 건너뛰는지는 `EXPLAIN ESTIMATE`로 봅니다. 파트 수·행 수·마크 수가 `WHERE` 조건에 따라 크게 달라지지 않으면 정렬 키나 파티션 키가 쿼리와 안 맞는 것입니다.

```sql
EXPLAIN ESTIMATE
SELECT sum(amount) FROM orders FINAL WHERE customer_id = 42 AND is_deleted = 0;
```

삭제의 다른 길도 조심해야 합니다. 경량 `DELETE FROM`은 행마다 패치 파트를 만들고 병합 때 적용되며, 경량 UPDATE 패치 파트는 26.8에서 v2 온디스크 포맷으로 바뀌었지만 여전히 빈번한 소량 변경용이 아닙니다. 대량 삭제는 `ALTER TABLE ... DROP PARTITION`이나 TTL, 행 단위 변경·삭제 스트림은 `ReplacingMergeTree`의 `is_deleted`나 경량 삭제 중 하나로 경로를 정해 두고, 같은 테이블에서 섞지 않는 편이 좋습니다. 인덱스·파티션·보관 기간 설계는 [PostgreSQL 파티셔닝과 보관 정책](/posts/postgresql-partitioning-retention-design/)과 [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/)의 원리와 비교해 읽으면 좋습니다. VACUUM·블로트 정리는 [PostgreSQL VACUUM과 Autovacuum](/posts/postgresql-vacuum-autovacuum-tuning/)에서, 이벤트 ID와 정렬 키에 쓸 식별자는 [분산 ID 실무 설계](/posts/distributed-id-uuidv7-tsid-snowflake-design/)를 참고하세요.

### 6.3 운영 체크리스트

- [ ] 정렬 키 첫 컬럼이 가장 자주 거르는 컬럼이고, 카디널리티가 낮은 순서인가
- [ ] `ReplacingMergeTree`라면 정렬 키 컬럼이 모두 불변인가, 원천 기본 키가 정렬 키의 접미사인가
- [ ] 파티션 키가 정렬 키 안에 있고, 월 단위처럼 낮은 카디널리티인가
- [ ] `PRIMARY KEY`를 `ORDER BY`보다 짧게 잡았다면 파티션 키 컬럼이 `PRIMARY KEY`에도 들어 있는가
- [ ] `FINAL` 쿼리가 정렬 키 선두 컬럼으로 거르는가, `EXPLAIN ESTIMATE`로 확인했는가
- [ ] `is_deleted` 삭제 비율이 낮고, 병합·`FINAL CLEANUP` 절차와 조건이 문서화됐는가
- [ ] 증분 MV의 `GROUP BY`가 대상 테이블 `ORDER BY`와 같은가, 26.8 `POPULATE`의 로컬 한계를 아는가
- [ ] Refreshable MV의 주기가 실행 시간보다 길고, `system.view_refreshes`를 보는가
- [ ] INSERT 배치가 10,000~100,000행·초당 1회 수준이고, 재시도는 같은 배치 그대로인가
- [ ] 소량 동시 쓰기에는 `async_insert = 1, wait_for_async_insert = 1`을 쓰는가
- [ ] Kafka·CDC의 재전송·삭제가 `ReplacingMergeTree` 키와 버전·삭제 컬럼으로 흡수되는가
- [ ] PostgreSQL의 `wal_level = logical`, 슬롯·발행·`REPLICA IDENTITY`, 슬롯 WAL 적체를 감시하는가
- [ ] `system.parts`·`system.merges`·`system.part_log` 알림이 걸려 있는가
- [ ] 26.8 업그레이드 시 `max_insert_threads = auto`로 파트 수·행 순서가 달라지는 것을 인지하고 있는가

적재 경로의 재시도·DLQ 설계는 [Kafka 컨슈머 재시도와 DLQ](/posts/kafka-consumer-retry-dlq-design/)와 [메시지 큐 비교 설계](/posts/message-queue-kafka-rabbitmq-sqs-design/), 이벤트를 안전하게 내보내는 쪽은 [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/)을, ClickHouse 자체 지표 수집은 [구조화 로그와 메트릭 설계](/posts/structured-logging-and-metrics-design/)를 참고하세요.
