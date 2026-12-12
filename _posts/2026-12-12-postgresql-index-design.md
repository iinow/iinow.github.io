---
layout: post
title: "PostgreSQL 인덱스 실무 설계 — B-Tree·Covering·부분·GIN·BRIN부터 EXPLAIN BUFFERS와 HOT 트레이드오프까지"
summary: "인덱스는 많이 만들수록 빨라지지 않습니다. B-Tree 컬럼 순서(ESR)와 표현식 인덱스 함정, INCLUDE가 HOT을 깨는 이유, GIN fastupdate 지연 스파이크, BRIN 상관계수, EXPLAIN BUFFERS 판독까지 실무 기준으로 정리합니다."
image: /img/og/postgresql-index-design.png
image_alt: "PostgreSQL 인덱스 실무 설계 — B-Tree·Covering·부분·GIN·BRIN부터 EXPLAIN BUFFERS와 HOT 트레이드오프까지"
category: 개발
lang: ko
ref: postgresql-index-design
---

<dl class="facts">
  <div><dt>복합 인덱스 순서</dt><dd>ESR</dd></div>
  <div><dt>GIN 유휴 목록</dt><dd>4<small>MB</small></dd></div>
  <div><dt>BRIN 페이지 범위</dt><dd>128</dd></div>
  <div><dt>상관계수 기준</dt><dd>0.9</dd></div>
</dl>

## "인덱스를 세 개 더했더니 배치가 세 배 느려졌다"

주문 조회 API가 느리다는 제보를 받고 인덱스 세 개를 추가했습니다. `CREATE INDEX CONCURRENTLY`로 3분 만에 끝났고 조회 응답은 120ms에서 8ms로 줄었습니다. 다음 날 아침, 같은 서비스의 정산 배치가 세 배 느려져 있었습니다.

인덱스가 부족해서 생긴 일이 아니었습니다. 새로 만든 세 개가 각각 다른 방식으로 쓰기 경로를 방해하고 있었습니다.

1. `INCLUDE`에 요청마다 바뀌는 컬럼을 넣었습니다. 그 순간부터 `orders`의 모든 `UPDATE`가 HOT 업데이트가 아니게 됐고, 갱신마다 인덱스 엔트리가 새로 생겼습니다.
2. 부분 인덱스는 술어와 실제 쿼리 조건이 달라 한 번도 선택되지 않았습니다. 크기와 쓰기 비용만 남았습니다.
3. 시간 컬럼에 건 BRIN은 백필로 물리 순서가 깨진 뒤부터 `Rows Removed by Index Recheck`가 폭증했습니다.

세 가지 모두 "인덱스 종류를 잘못 골랐다"기보다 **인덱스를 만든 뒤에 확인하지 않았다**는 같은 실수였습니다.

이 글은 인덱스 종류를 나열하는 대신 실무에서 확인하는 순서대로 정리합니다. 어떤 컬럼 순서로 만들 것인가(B-Tree), 힙을 읽지 않게 하려면 무엇이 필요한가(Covering·Visibility Map·HOT), 일부 행만 인덱싱할 것인가(부분), 역색인을 쓸 것인가(GIN), 물리 순서에 걸 것인가(BRIN), 그리고 마지막으로 만든 인덱스가 실제로 쓰이는지 어떻게 확인하는가(EXPLAIN·통계 뷰)입니다.

키셋 페이지네이션용 복합 인덱스는 [커서 기반 페이지네이션 실무 설계](/posts/cursor-pagination-design/)에서, 무중단으로 인덱스를 만들고 지우는 절차는 [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/)에서 자세히 다뤘습니다. 여기서는 "어떤 인덱스를 만들 것인가"와 "그 인덱스가 일하게 하려면 무엇이 필요한가"에 집중합니다.

## 1. B-Tree — 컬럼 순서가 성능을 결정한다

### 1.1 등치 → 정렬 → 범위 (ESR)

B-Tree 인덱스는 선언한 컬럼 순서대로 정렬된 구조입니다. 그래서 인덱스가 쿼리에 도움이 되는 방식도 그 순서에 그대로 묶입니다. 자주 보는 쿼리부터 봅니다.

```sql
-- 내 주문 내역, 최근 30일, 최신순 20건
SELECT id, total_amount, created_at
FROM orders
WHERE user_id = $1
  AND created_at >= now() - interval '30 days'
ORDER BY created_at DESC
LIMIT 20;
```

후보는 두 가지입니다.

```sql
-- A: 등치 조건 먼저, 정렬·범위 나중
CREATE INDEX CONCURRENTLY orders_user_created_idx
  ON orders (user_id, created_at DESC);

-- B: 정렬 컬럼 먼저, 등치 조건 나중
CREATE INDEX CONCURRENTLY orders_created_user_idx
  ON orders (created_at DESC, user_id);
```

A를 쓰면 인덱스 안에서 `user_id = 42` 구간을 잡고, 그 안에서 이미 `created_at` 내림차순으로 정렬된 앞부분 20건만 읽습니다. 정렬 단계가 없습니다.

```
Index Scan using orders_user_created_idx on orders
  Index Cond: ((user_id = 42) AND (created_at >= (now() - '30 days'::interval)))
  Buffers: shared hit=6
```

B를 쓰면 인덱스가 정렬해 둔 순서는 `created_at` 기준입니다. 최근 30일 구간을 훑으면서 `user_id`를 매번 확인해야 하고, 그 사용자의 주문이 드물면 훑는 양이 훨씬 많아집니다.

```
Index Scan using orders_created_user_idx on orders
  Index Cond: (created_at >= (now() - '30 days'::interval))
  Filter: (user_id = 42)
  Rows Removed by Filter: 18342
```

정리하면 순서는 **등치(Equality) → 정렬(Sort) → 범위(Range)** 입니다. 이유는 단순합니다. 인덱스는 앞 컬럼이 같은 구간 안에서만 뒤 컬럼 순서를 보장합니다. 등치 조건으로 구간을 먼저 좁히면 그 안에서 정렬된 상태가 유지되고, 정렬 다음에 범위 조건이 오면 "정렬된 상태로 범위를 자른다"가 되어 `LIMIT`까지 한 번에 끝납니다. 반대로 범위 조건을 정렬 앞에 두면 그 뒤의 정렬 보장이 깨집니다.

여기서 흔한 오해가 두 가지 있습니다.

- **"선택도 높은 컬럼을 앞에 둬야 한다"** 는 규칙은 등치 조건끼리 비교할 때만 맞습니다. 등치 조건 컬럼 사이에서는 순서가 성능에 거의 영향을 주지 않습니다(어느 쪽이든 구간이 하나로 좁혀집니다). 반면 정렬·범위 컬럼을 등치 컬럼보다 앞에 두면 위의 B처럼 됩니다.
- **"앞 컬럼이 조건에 없으면 인덱스를 못 쓴다"** 는 PostgreSQL 18부터는 조금 달라졌습니다. PG 18에 들어간 **skip scan**은 앞쪽 컬럼에 조건이 없어도, 그 컬럼의 distinct 값이 적으면 값을 하나씩 건너뛰며 뒤 컬럼 조건으로 찾아갑니다. 예를 들어 `(status, created_at)` 인덱스에 `WHERE created_at >= ...`만 있는 쿼리도, `status` 값이 서너 개라면 쓸 수 있습니다. 다만 이건 **설계를 대신해 주는 안전망이 아닙니다.** 앞 컬럼의 distinct 값이 많아지면 플래너는 다시 포기하고, 건너뛰는 횟수만큼 비용도 늘어납니다. 인덱스는 여전히 ESR로 설계하세요.

한 가지 더. 등치 조건 컬럼의 값 하나가 테이블의 큰 비율을 차지하면(예: `status = 'DONE'`이 95%) 플래너는 인덱스를 버리고 순차 스캔을 고릅니다. 이건 버그가 아니라 정답에 가까운 판단입니다. 그런 쿼리는 인덱스가 아니라 3절의 부분 인덱스로 풀어야 합니다.

### 1.2 함수로 감싼 컬럼은 인덱스를 타지 않는다

인덱스가 있어도 안 타는 대표적인 형태입니다.

```sql
SELECT count(*) FROM events
WHERE DATE(created_at) = DATE '2026-12-01';
```

`created_at`에 인덱스가 있어도 이 쿼리는 인덱스를 쓰지 못합니다. 플래너가 찾는 값이 "`created_at`의 값"이 아니라 "`date(created_at)`의 값"이기 때문입니다. 인덱스에는 원래 값만 정렬돼 있으니, 모든 행에 함수를 적용해 비교하는 것 말고는 방법이 없습니다. 실행 계획에는 `Seq Scan`과 `Filter: (date(created_at) = '2026-12-01'::date)`가 찍힙니다.

해결은 두 가지이고, 순서가 중요합니다.

```sql
-- 1) 쿼리를 범위 조건으로 바꾼다. 대부분의 경우 정답
SELECT count(*) FROM events
WHERE created_at >= DATE '2026-12-01'
  AND created_at <  DATE '2026-12-02';
```

```sql
-- 2) 쿼리를 바꿀 수 없을 때만 표현식 인덱스
CREATE INDEX CONCURRENTLY events_day_idx ON events ((created_at::date));
```

표현식 인덱스는 인덱스 컬럼 자리에 식을 넣는 것이고, 쿼리의 식과 **정확히 같아야** 합니다. `created_at::date`와 `DATE(created_at)`는 같은 식이지만 `date_trunc('day', created_at)`는 다른 식이라, 인덱스를 하나 더 만들지 않는 한 서로를 대신하지 못합니다. ORM이나 레거시 쿼리가 만든 SQL을 손댈 수 없을 때 쓰는 도구입니다.

대소문자 무시 검색도 같은 계열입니다.

```sql
CREATE UNIQUE INDEX CONCURRENTLY users_email_lower_idx ON users (lower(email));

SELECT id FROM users WHERE lower(email) = lower($1);
```

여기서 자주 새는 구멍이 있습니다. `WHERE email = $1` 형태로 조회하는 코드가 하나라도 남아 있으면 그 경로는 이 인덱스를 쓰지 못합니다. 그리고 애플리케이션이 저장할 때 이미 소문자로 정규화한다면, `lower(email)` 인덱스는 필요 없습니다. 컬럼에 평범한 유니크 인덱스를 걸면 됩니다. **표현식 인덱스는 "표현식이 필요한 이유"가 저장 규칙이 아니라 조회 규칙일 때만 만드세요.**

표현식 인덱스의 대가는 쓰기 쪽에 있습니다. 매뉴얼이 명시하듯, 식은 행을 넣을 때와 HOT이 아닌 업데이트마다 다시 계산됩니다. 조회가 쓰기보다 훨씬 많을 때만 남기는 인덱스입니다.

접두사 검색도 함정이 하나 있습니다. 데이터베이스가 C 로케일이 아니면 기본 정렬 규칙으로 만든 B-Tree 인덱스는 `LIKE 'kim%'`에 쓰이지 않습니다.

```sql
-- C 로케일이 아닐 때 접두사 검색용
CREATE INDEX CONCURRENTLY users_email_pattern_idx ON users (email text_pattern_ops);
```

이 인덱스는 `LIKE`에는 쓰이지만 `<`, `>=` 같은 범위 비교에는 쓰이지 않습니다. 두 종류가 모두 필요하면 인덱스도 두 개여야 합니다(등치는 어느 쪽이든 됩니다). 로케일을 C로 두는 선택지도 있지만, 정렬 결과가 바뀌는 결정이라 DB 단위로 쉽게 바꿀 일은 아닙니다.

### 1.3 인덱스가 정렬을 대신하는 조건

`ORDER BY`가 인덱스 순서와 맞으면 정렬 단계가 사라지고, `LIMIT`이 있으면 앞에서 몇 건만 읽고 끝납니다. "맞는다"의 조건은 두 가지입니다.

- 컬럼 순서와 방향이 **앞에서부터** 일치해야 합니다. `(created_at DESC, id DESC)` 인덱스는 `ORDER BY created_at DESC, id DESC`를 만족하지만 `ORDER BY created_at DESC`만으로도 쓸 수 있습니다(뒤 컬럼이 잘려도 됨). 반대로 `ORDER BY id DESC`만으로는 못 씁니다.
- **NULL 순서**까지 맞아야 합니다. PostgreSQL의 기본값은 `ASC`에 `NULLS LAST`, `DESC`에 `NULLS FIRST`입니다. 그래서 `ORDER BY created_at DESC`는 `(created_at DESC)` 인덱스와 맞지만, `ORDER BY created_at DESC NULLS LAST`는 `(created_at DESC NULLS LAST)` 인덱스가 따로 필요합니다.

정렬 방향이 컬럼마다 섞이는 경우(`created_at DESC, id ASC`)는 인덱스도 그 방향 조합 그대로 만들어야 하고, 그러면 다른 쿼리에는 못 씁니다. 커서 페이지네이션에서 이 조합이 자주 문제가 되는데, 자세한 처리는 [커서 기반 페이지네이션 실무 설계](/posts/cursor-pagination-design/)에 정리해 두었습니다.

## 2. Covering Index와 HOT — INCLUDE의 대가

### 2.1 INCLUDE로 힙 접근 줄이기

인덱스로 조건을 찾은 뒤에도, 돌려줄 컬럼이 인덱스에 없으면 행마다 힙을 읽어야 합니다. `INCLUDE`는 이때 읽을 컬럼을 잎 엔트리에 같이 저장합니다.

```sql
CREATE INDEX CONCURRENTLY orders_user_recent_idx
  ON orders (user_id, created_at DESC)
  INCLUDE (status, total_amount);
```

```sql
SELECT status, total_amount, created_at
FROM orders
WHERE user_id = 42
ORDER BY created_at DESC
LIMIT 20;
```

이 쿼리는 이제 `Index Only Scan`으로 끝납니다. 중요한 성질이 몇 가지 있습니다.

- `INCLUDE` 컬럼은 **검색 키가 아닙니다.** `WHERE status = 'PAID'`처럼 조건으로 쓸 수 없고, 정렬에도 참여하지 않습니다. 검색은 여전히 `(user_id, created_at)`가 담당합니다.
- 잎 엔트리에만 저장되고, 트리 탐색에 쓰이는 상위 레벨에서는 잘려 나갑니다. 그래서 키를 늘리지 않고 "짐"만 싣는 구조가 됩니다.
- `UNIQUE` 제약에도 쓸 수 있습니다. 유일성은 키 컬럼에만 적용됩니다.

```sql
-- email 로 찾아서 id 만 돌려주는 조회가 많을 때
ALTER TABLE users
  ADD CONSTRAINT users_email_key UNIQUE (email) INCLUDE (id);
```

대가는 공간입니다. 잎 엔트리가 넓어지고, 그만큼 캐시에 덜 들어갑니다. 넣을 컬럼을 고를 때 기준은 "그 쿼리가 자주 돌고, 컬럼 수가 적고, 값이 작은가"입니다. `text` 큰 컬럼이나 `jsonb`를 통째로 넣는 건 대개 손해입니다.

### 2.2 Index Only Scan에도 Heap Fetches가 남는 이유

`Index Only Scan`이라는 이름은 "힙을 절대 안 읽는다"가 아닙니다. 인덱스 엔트리에는 MVCC 가시성 정보가 없습니다. 인덱스에서 찾은 행이 지금 트랜잭션에 보여도 되는지 확인해야 하고, 그 확인을 힙에서 하면 결국 힙을 읽는 것입니다.

이 비용을 줄이려고 PostgreSQL이 두는 것이 **Visibility Map**입니다. 힙 페이지마다 2비트를 두고, 하나는 `ALL_VISIBLE`(그 페이지의 모든 튜플이 모든 트랜잭션에 보임), 다른 하나는 `ALL_FROZEN`을 표시합니다. 읽을 때 이 비트가 서 있으면 힙을 건너뜁니다.

문제는 이 비트를 **VACUUM만 세우고, 그 페이지를 수정하는 어떤 작업이든 지운다**는 점입니다. `INSERT`·`UPDATE`·`DELETE`가 한 번이라도 닿은 페이지는 다시 vacuum이 돌기 전까지 `ALL_VISIBLE`이 아닙니다. 그래서 방금 대량으로 갱신한 테이블에서는 `Index Only Scan`이 사실상 `Index Scan`보다 나을 게 없습니다.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT status, total_amount FROM orders
WHERE user_id = 42
ORDER BY created_at DESC
LIMIT 20;
```

```
Index Only Scan using orders_user_recent_idx on orders
  (cost=0.43..412.10 rows=18 width=24) (actual time=0.031..0.208 rows=20 loops=1)
  Index Cond: (user_id = 42)
  Heap Fetches: 412
  Buffers: shared hit=19
```

20건을 돌려주는데 힙을 412번 봤습니다. 인덱스에 다 있는데도요. 이 숫자가 크면 `Index Only Scan`은 이름뿐입니다.

확인과 대응은 이렇게 합니다.

```sql
-- 페이지 단위 all-visible 비율
SELECT * FROM pg_visibility_map_summary('orders');

-- 이 테이블만 더 자주 vacuum 하도록
ALTER TABLE orders SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_vacuum_insert_scale_factor = 0.02
);

VACUUM (ANALYZE) orders;
```

```mermaid
flowchart TB
  Q["쿼리가 쓰는 컬럼"] --> A{"전부 인덱스에 있나<br/>키 또는 INCLUDE"}
  A -->|"아니오"| N1["Index Scan<br/>행마다 힙에서 컬럼 읽기"]
  A -->|"예"| B{"힙 페이지가<br/>ALL_VISIBLE 인가"}
  B -->|"아니오"| N2["Heap Fetches 증가<br/>결국 힙을 방문"]
  B -->|"예"| N3["Index Only Scan<br/>힙 접근 없음"]
```

여기서 놓치기 쉬운 원인이 오래 열린 트랜잭션입니다. `idle in transaction` 상태로 스냅샷을 붙잡고 있는 세션이 있으면 vacuum이 그 페이지를 `ALL_VISIBLE`로 표시할 수 없습니다. 인덱스를 아무리 잘 만들어도 `Heap Fetches`가 줄지 않는다면, 인덱스가 아니라 트랜잭션 경계를 먼저 보세요. 이 주제는 [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/)의 락 대기 설명과 같은 뿌리입니다.

### 2.3 INCLUDE가 HOT을 막는 순간

MVCC에서 `UPDATE`는 새 행 버전을 만듭니다. 이때 인덱스 엔트리도 새로 만들어야 하면 비용이 크고, 이를 피하는 최적화가 **HOT(Heap-Only Tuples)** 입니다. HOT이 성립하는 조건은 두 가지입니다.

- 수정된 컬럼을 참조하는 인덱스가 없어야 합니다.
- 새 버전을 넣을 빈 공간이 같은 페이지에 있어야 합니다.

여기서 중요한 건 "참조하는 인덱스"의 범위입니다. 매뉴얼은 "요약 인덱스(summarizing index)를 제외한 인덱스가 참조하는 컬럼을 수정하지 않을 것"이라고 적고 있고, 실제 판정 코드도 이렇게 동작합니다. **`INCLUDE` 컬럼과 부분 인덱스의 `WHERE` 술어에 들어간 컬럼도 참조로 칩니다.** 인덱스 튜플에 값이 들어가 있으니, 그 값이 바뀌면 엔트리도 바뀌어야 하는 게 당연합니다.

```sql
-- updated_at은 거의 모든 UPDATE에서 바뀐다
CREATE INDEX CONCURRENTLY orders_user_notes_idx
  ON orders (user_id) INCLUDE (updated_at, memo);
```

이 인덱스를 만든 순간, `orders`에서 `updated_at`을 건드리는 모든 `UPDATE`는 HOT이 될 수 없습니다. 행 하나를 고칠 때마다 인덱스 리프에 엔트리가 하나씩 쌓이고, 그 엔트리는 vacuum이 지워야 사라집니다. 배치가 느려진 이유가 보통 여기 있습니다.

HOT이 얼마나 되고 있는지는 통계 뷰에서 바로 보입니다.

```sql
SELECT relname, n_tup_upd, n_tup_hot_upd,
       round(100.0 * n_tup_hot_upd / greatest(n_tup_upd, 1), 1) AS hot_pct
FROM pg_stat_user_tables
WHERE relname = 'orders';
```

`hot_pct`가 갑자기 떨어졌다면 그 시점에 인덱스를 하나 추가했을 가능성이 큽니다. 원인 인덱스를 찾는 실전 요령은 이렇습니다. 갱신이 잦은 컬럼을 `pg_index.indkey`와 `pg_index.indnatts`(키+INCLUDE), `pg_index.indexprs`, `pg_index.indpred`에서 찾아보면 됩니다.

HOT 여지를 늘리는 손잡이는 `fillfactor`입니다. 페이지를 꽉 채우지 않고 남겨 두면 새 버전이 같은 페이지에 들어갈 확률이 올라갑니다.

```sql
ALTER TABLE orders SET (fillfactor = 90);
```

주의할 점이 두 가지 있습니다. `fillfactor`는 새로 쓰는 페이지에만 적용되므로 기존 페이지는 `VACUUM FULL`이나 `REPACK`으로 다시 써야 효과가 나타납니다. 그리고 페이지를 비우면 같은 행 수에 더 많은 페이지를 쓰게 되어 순차 스캔과 캐시 효율이 나빠집니다. 갱신이 잦은 테이블(예: 작업 상태, 잡 큐)에만 좁게 쓰세요.

정리하면 규칙은 하나입니다. **갱신이 잦은 컬럼은 `INCLUDE`에 넣지 않습니다.** 조회에서 그 컬럼이 꼭 필요하다면, 대안은 셋 중 하나입니다. (1) 그 컬럼을 빼고 `Heap Fetches`를 받아들인다, (2) `fillfactor`를 낮춰 HOT 여지를 늘린다, (3) 그 컬럼을 자주 바꾸는 테이블과 분리한다.

## 3. 부분 인덱스 — 조건이 맞을 때만 만든다

부분 인덱스는 테이블의 일부 행만 인덱싱합니다. 효과는 세 갈래로 나옵니다. 인덱스가 작아지고, 인덱싱되지 않는 행의 쓰기·vacuum 비용이 사라지고, 같은 크기로 더 정밀한 검색이 가능해집니다.

```sql
CREATE INDEX CONCURRENTLY jobs_pending_idx
  ON jobs (run_at)
  WHERE status IN ('PENDING', 'FAILED')
    AND deleted_at IS NULL;
```

전형적인 잡 큐입니다. 전체 `jobs`는 수천만 건이지만 실제로 폴링하는 대상은 아직 끝나지 않은 수천 건입니다. 전체 인덱스는 그 수천 건을 찾기 위해 수천만 건을 담고 있어야 하지만, 이 인덱스는 필요한 행만 담습니다.

조건은 하나입니다. **쿼리의 `WHERE`가 인덱스 술어를 함의해야** 플래너가 이 인덱스를 후보로 올립니다. 매뉴얼 표현대로 "쿼리의 WHERE 조건이 인덱스 술어를 수학적으로 함의함을 시스템이 인식할 수 있어야" 하고, PostgreSQL은 정교한 정리 증명기를 갖고 있지 않습니다. 그래서 술어를 살짝 다르게 쓰면 조용히 무시됩니다.

```sql
-- 인덱스를 쓴다: status = 'PENDING' 은 status IN (...) 을 함의한다
SELECT id FROM jobs
WHERE status = 'PENDING' AND deleted_at IS NULL
ORDER BY run_at
LIMIT 50;

-- 안 쓴다: deleted_at 조건이 빠졌다
SELECT id FROM jobs
WHERE status = 'PENDING'
ORDER BY run_at
LIMIT 50;
```

여기에 실무에서 자주 걸리는 함정이 하나 더 있습니다. **파라미터로 넘긴 값은 술어를 함의하지 못합니다.**

```sql
-- prepared statement, status = $1
-- $1 이 무엇이든 status IN ('PENDING','FAILED') 를 함의한다고 볼 수 없다
```

JDBC 같은 드라이버는 서버 측 prepared statement를 몇 번 실행한 뒤 일반 계획(generic plan)으로 넘어갑니다. 처음에는 상수로 치환된 계획이 나와 부분 인덱스를 썼는데, 이후 일반 계획으로 바뀌면서 인덱스를 놓치는 일이 생깁니다. 지연이 어느 시점부터 계단처럼 올라간다면 이 경로를 의심하세요. 대응은 쿼리에 상수를 쓰거나, 꼭 필요하면 해당 세션에서 `plan_cache_mode = force_custom_plan`을 쓰는 것입니다.

부분 인덱스의 또 다른 쓰임은 **소프트 삭제와 유일성**입니다. 삭제된 행은 유일성 검사에서 빼고 싶을 때 씁니다.

```sql
CREATE UNIQUE INDEX CONCURRENTLY users_active_email_key
  ON users (lower(email))
  WHERE deleted_at IS NULL;
```

탈퇴한 사용자의 이메일은 재사용할 수 있고, 살아 있는 사용자끼리는 중복이 막힙니다.

대가는 술어 컬럼의 갱신입니다. 술어에 들어간 컬럼이 바뀌면 행이 인덱스에 들어오거나 빠지고, 그 갱신은 HOT이 될 수 없습니다(2.3절). `status`가 `PENDING → RUNNING → DONE`으로 흐르는 잡 큐는 행마다 몇 번뿐이라 괜찮지만, 초당 수천 번 갱신되는 컬럼을 술어로 쓰면 인덱스가 오히려 병목이 됩니다.

## 4. GIN — 역색인의 쓰기 비용과 fastupdate

GIN은 값 하나에서 여러 키를 뽑아 뒤집힌 목록을 만드는 인덱스입니다. `jsonb`, 배열, 전문 검색처럼 "한 값 안에 여러 항목"이 있는 타입에 씁니다. B-Tree가 "값의 순서"를 다루는 반면, GIN은 "항목의 존재"를 다룹니다.

### 4.1 jsonb_ops와 jsonb_path_ops

`jsonb`에는 두 가지 GIN 연산자 클래스가 있고, 기본값은 `jsonb_ops`입니다.

| | `jsonb_ops` (기본) | `jsonb_path_ops` |
|---|---|---|
| 지원 연산자 | `?`, `?|`, `?&`, `@>`, `@?`, `@@` | `@>`, `@?`, `@@` |
| 인덱스 항목 | 키와 값 각각 | 키 경로+값의 해시 |
| 인덱스 크기 | 큼 | 작음 |
| 키 존재 확인 | 가능 | 불가능 |
| 빈 구조 `{"a": {}}` | 항목을 만든다 | 항목을 만들지 않는다 |

`jsonb_path_ops`가 더 작고 빠른 이유는 명확합니다. `{"foo": {"bar": "baz"}}`를 인덱싱할 때 `jsonb_ops`는 `foo`, `bar`, `baz` 세 항목을 만들고, `jsonb_path_ops`는 셋을 하나로 묶은 해시 항목 하나를 만듭니다. 포함 관계(`@>`) 검색이 훨씬 정밀해집니다.

```sql
CREATE INDEX CONCURRENTLY events_payload_idx
  ON events USING GIN (payload jsonb_path_ops);

SELECT id, created_at FROM events
WHERE payload @> '{"type": "order.created", "channel": "web"}';
```

대신 잃는 것이 있습니다. 키가 존재하는지만 확인하는 `?` 연산자와, 값이 없는 빈 구조를 찾는 검색입니다. 후자는 인덱스 항목 자체가 없어서 전체 인덱스 스캔이 됩니다. 애플리케이션이 그런 조회를 한다면 `jsonb_ops`를 쓰거나, 키 존재 여부를 별도 컬럼으로 꺼내 B-Tree 인덱스를 거세요.

### 4.2 pending list가 만드는 들쭉날쭉한 지연

GIN의 진짜 비용은 쓰기에 있습니다. 행 하나를 넣을 때 키가 여러 개 추출되고, 그 키마다 인덱스 항목이 생깁니다. 그래서 PostgreSQL은 기본값으로 **`fastupdate = on`** 을 쓰고, 새 항목을 메인 구조에 바로 넣지 않고 정렬되지 않은 임시 목록(**pending list**)에 쌓아 둡니다.

```mermaid
flowchart TB
  I["INSERT / UPDATE"] --> P["pending list 에 추가<br/>정렬되지 않은 임시 목록"]
  P --> T{"4 MB 초과 또는<br/>vacuum·autoanalyze·gin_clean_pending_list"}
  T -->|"아니오"| R["조회는 pending list 까지 훑는다<br/>조금 느리지만 예측 가능"]
  T -->|"예"| M["메인 구조로 일괄 병합<br/>그 작업을 한 쿼리가 떠안는다"]
```

이 구조의 대가는 두 가지입니다.

- pending list에 항목이 있는 동안은 **읽기 쿼리도 이 목록을 훑어야** 합니다. 인덱스가 클수록 손해가 커집니다.
- 목록이 `gin_pending_list_limit`(기본 **4 MB**)을 넘으면 병합이 일어나는데, 이 작업이 백그라운드가 아니라 **삽입하던 포그라운드 쿼리**에서 돌 수 있습니다. 그 순간 한 쿼리만 수십~수백 ms 튑니다.

결과적으로 지연이 두 봉우리로 갈라집니다(bimodal). 평소에는 빠르고, 임계치를 넘길 때마다 느려집니다. 배치 쓰기가 몰리는 시간대에 p99만 튀는 패턴이 나오면 이걸 의심하세요.

```sql
-- 지연 민감 테이블: pending list 를 쓰지 않는다
ALTER INDEX events_payload_idx SET (fastupdate = off);
SELECT gin_clean_pending_list('events_payload_idx');   -- 남은 항목 정리

-- 또는 임계치를 키워 포그라운드 병합 빈도를 낮춘다
ALTER INDEX events_payload_idx SET (gin_pending_list_limit = '16MB');
```

주의할 점이 있습니다. `fastupdate`를 끄면 **이후 삽입**이 pending list를 거치지 않을 뿐, 이미 쌓인 항목은 그대로 남습니다. 끈 뒤에 `VACUUM`이나 `gin_clean_pending_list()`로 한 번 비워야 효과가 납니다. 그리고 끄는 순간 건당 삽입 비용은 올라갑니다. 쓰기가 아주 많은 테이블에서는 "끄는 것"보다 "autovacuum을 적극적으로 돌려 병합을 백그라운드로 보내는 것"이 나은 선택입니다.

PostgreSQL 18에서는 GIN 인덱스를 병렬로 만들 수 있게 됐습니다. 큰 JSONB 컬럼에 인덱스를 처음 거는 시간이 문제였다면 이 버전부터 체감이 다릅니다.

### 4.3 GIN을 고르지 말아야 할 때

- **쓰기가 지배적인 워크로드.** 초당 수천 건 삽입되는 이벤트 테이블에 GIN을 걸면, 인덱스 유지 비용이 검색 이득을 넘습니다. 그런 테이블은 최근 데이터만 인덱싱하고(부분 인덱스), 오래된 데이터는 파티션으로 떼어내는 편이 낫습니다.
- **정렬된 결과가 필요할 때.** GIN은 순서를 제공하지 않습니다. `ORDER BY`가 필요하면 별도 B-Tree나 정렬이 붙습니다.
- **선택도가 낮을 때.** 거의 모든 행이 같은 키를 갖는다면 GIN은 아무것도 줄여 주지 못합니다.
- **`LIKE '%단어%'` 검색.** 이건 GIN이 아니라 `pg_trgm`의 `gin_trgm_ops` 조합입니다.

## 5. BRIN — 물리적 순서에 대한 베팅

BRIN(Block Range Index)은 행을 가리키는 인덱스가 아닙니다. 테이블을 몇 페이지씩 묶은 **블록 범위**마다 "이 범위에 들어 있는 값의 최소·최대"만 요약해 저장합니다. 인덱스가 테이블 크기에 비해 아주 작아지는 대신, 정확도는 물리적 배치에 달려 있습니다.

```sql
CREATE INDEX CONCURRENTLY events_created_brin
  ON events USING BRIN (created_at)
  WITH (pages_per_range = 32, autosummarize = on);
```

`pages_per_range`의 기본값은 **128**입니다. 작게 잡으면 요약이 촘촘해져 더 많은 범위를 건너뛸 수 있지만 인덱스가 커지고, 크게 잡으면 인덱스는 작아지지만 한 범위가 넓어져 건너뛰는 효율이 떨어집니다. 8KB 페이지 128개면 약 1MB 단위로 요약하는 셈입니다.

`autosummarize`는 기본 **off** 입니다. 새 페이지 범위가 생기면 vacuum이 돌 때까지 요약이 없고, 요약이 없는 범위는 검색에서 제대로 걸러지지 않습니다. 자동 요약을 켜거나, 주기적으로 직접 요약합니다.

```sql
SELECT brin_summarize_new_values('events_created_brin');
```

### 5.1 요약 인덱스의 대가: lossy recheck

BRIN은 **lossy** 합니다. 요약 정보로 "이 범위에는 값이 있을 수 있다"까지만 알 수 있고, 정확한 행은 다시 확인해야 합니다. 그래서 실행 계획에 `Recheck Cond`와 `Rows Removed by Index Recheck`, `Heap Blocks: lossy=...`가 등장합니다.

```
Bitmap Heap Scan on events
  Recheck Cond: ((created_at >= '2026-12-01'::date) AND (created_at < '2026-12-02'::date))
  Rows Removed by Index Recheck: 2431
  Heap Blocks: lossy=38
  Buffers: shared hit=41 read=312
```

`Rows Removed by Index Recheck`는 손해가 아니라 정상 동작입니다. BRIN은 원래 그렇게 쓰는 인덱스입니다. 문제는 이 숫자가 **수십만**으로 커질 때입니다. 그때는 인덱스가 일을 못 하고, 사실상 순차 스캔보다 느려집니다.

### 5.2 상관계수가 무너졌을 때

BRIN이 전제하는 것은 하나입니다. 값의 순서와 물리적 위치의 순서가 비슷해야 합니다. 이 상관관계는 통계 뷰에서 숫자로 보입니다.

```sql
SELECT attname, correlation
FROM pg_stats
WHERE schemaname = 'public' AND tablename = 'events' AND attname = 'created_at';
```

`correlation`은 -1에서 1 사이이고, 1에 가까우면 값이 물리 순서대로 쌓였다는 뜻입니다. 실무 기준으로 **절댓값이 0.9 이상**이면 BRIN이 잘 맞고, 0.5 아래로 떨어지면 BRIN은 거의 무의미합니다.

```mermaid
flowchart TB
  B["BRIN 인덱스"] --> C{"pg_stats.correlation<br/>절댓값 0.9 이상인가"}
  C -->|"예"| D["범위 요약이 정확<br/>적은 블록만 읽는다"]
  C -->|"아니오"| E["요약이 겹침<br/>lossy recheck 폭증"]
  E --> F["대응<br/>CLUSTER·REPACK 또는 인덱스 교체"]
```

상관관계를 무너뜨리는 대표적인 작업이 백필입니다. 오래된 행의 값을 `UPDATE`하면 MVCC가 새 버전을 힙 끝에 쓰고, 인덱스 값은 오래된 위치에 남습니다. 몇 번의 대량 백필 뒤에는 시간 컬럼의 값이 테이블 전체에 흩어지고, 모든 범위의 최소·최대가 서로 겹칩니다.

이때 할 수 있는 일은 세 가지입니다.

- **물리 순서를 다시 맞춘다.** `CLUSTER`는 테이블을 다시 쓰면서 정렬하고, PostgreSQL 19부터는 `REPACK (CONCURRENTLY)`로 읽기·쓰기를 막지 않고 같은 일을 할 수 있습니다. 자세한 절차는 [PostgreSQL 19 — REPACK부터 pg_plan_advice까지](/posts/postgresql-19/)에 정리했습니다.
- **요약을 버리고 새로 만든다.** 값이 크게 바뀐 범위는 `brin_desummarize_range()`로 요약을 지우고 다시 요약하게 할 수 있습니다.
- **BRIN을 포기한다.** 갱신이 잦은 테이블이라면 B-Tree가 맞습니다.

BRIN의 좋은 점 하나는 **HOT을 막지 않는다**는 것입니다. 요약 인덱스는 HOT 판정에서 예외로 처리되어, 값을 바꿔도 HOT 업데이트가 그대로 됩니다(2.3절). 쓰기가 많은 append-only 테이블에 BRIN이 잘 맞는 이유가 여기에도 있습니다.

BRIN이 맞는 테이블은 분명합니다. 행이 거의 지워지지 않고 시간순으로 쌓이는 로그·이벤트·메트릭 테이블, 수억 건 규모, 조회는 항상 시간 범위로 자르는 경우입니다. 반대로 임의 UUID를 PK로 쓰는 테이블(상관계수 ≈ 0)이나 갱신이 잦은 테이블에는 걸지 마세요. UUIDv7처럼 시간순으로 정렬되는 키는 상관관계가 좋아 BRIN과 잘 맞습니다.

### 5.3 한눈에 보는 선택 기준

| 목적 | 인덱스 | 확인할 것 |
|---|---|---|
| 등치·범위·정렬·유일성 | B-Tree | 컬럼 순서(ESR), 식이 그대로 쓰이는가 |
| 컬럼 몇 개 더 돌려주기 | B-Tree + `INCLUDE` | 그 컬럼이 자주 갱신되는가(HOT) |
| 일부 행만 빠르게 | 부분 인덱스 | 쿼리가 술어를 함의하는가, 파라미터화되지 않았는가 |
| JSONB·배열·전문 검색 | GIN | 쓰기량, pending list, 정렬 불가 |
| 대용량 append-only 시계열 | BRIN | `pg_stats.correlation` |

## 6. EXPLAIN (ANALYZE, BUFFERS) 판독법

### 6.1 무엇을 먼저 보는가

여기까지의 결정은 모두 실행 계획에서 검증됩니다. 먼저 버전별 차이를 알아 두면 편합니다.

- PostgreSQL **18부터 `EXPLAIN ANALYZE`에 `BUFFERS`가 자동으로 포함**됩니다. 13~17에서는 `EXPLAIN (ANALYZE, BUFFERS)`처럼 명시해야 합니다.
- PostgreSQL **19**는 `IO` 옵션을 추가했습니다. `EXPLAIN (ANALYZE, IO)`로 프리페치 큐(평균·최대 거리, 큐 용량)와 발행된 I/O 요청(총 요청 수, 평균 크기, 대기 횟수, 동시 요청 수)을 볼 수 있습니다. `ANALYZE`와 함께만 쓸 수 있고 기본값은 꺼짐입니다.

계획을 볼 때 순서는 이렇게 잡는 것이 빠릅니다.

1. **실행 시간이 가장 큰 노드**를 찾습니다. 트리 위쪽이 아니라 `actual time`의 합이 큰 노드입니다.
2. **추정 행수와 실제 행수**를 비교합니다. `rows=18`인데 `actual rows=20000`이면 플래너가 잘못 알고 있고, 그 때문에 조인 방식이나 스캔 방식이 틀렸을 수 있습니다.
3. **`Rows Removed by Filter`** 를 봅니다. 인덱스로 찾은 뒤 버린 행이 많다는 뜻이고, 조건이 인덱스에 없다는 신호입니다.
4. **`Heap Fetches`**, **`Rows Removed by Index Recheck`**, **`Heap Blocks: lossy`** 를 봅니다. 각각 2.2절, 5.1절의 문제입니다.
5. **`Buffers`의 `shared hit + shared read` 합계**를 봅니다. 시간(ms)보다 이 숫자가 안정적입니다. 콜드 캐시와 웜 캐시에서 시간은 몇 배씩 달라지지만, 블록 수는 같기 때문입니다.
6. **`temp read` / `temp written`** 이 0이 아니면 정렬이나 해시가 메모리를 넘어 디스크로 넘어간 것입니다. `work_mem`을 봅니다.

`UPDATE`·`DELETE`·`INSERT`의 계획도 같은 방식으로 봅니다. 데이터를 실제로 바꾸지 않고 측정하려면 트랜잭션으로 감쌉니다.

```sql
BEGIN;
EXPLAIN (ANALYZE, BUFFERS)
UPDATE orders SET status = 'PAID' WHERE id = 42;
ROLLBACK;
```

운영에서는 `auto_explain`으로 느린 쿼리의 계획을 로그에 남기는 편이 낫습니다. 재현이 어려운 문제일수록 그때의 계획이 유일한 단서입니다.

### 6.2 안 쓰이는 인덱스와 블로트 정리

인덱스는 공짜가 아닙니다. 모든 `INSERT`와 HOT이 아닌 `UPDATE`가 유지 비용을 냅니다. 그래서 만든 인덱스가 실제로 쓰이는지 주기적으로 확인해야 합니다.

```sql
SELECT schemaname, relname, indexrelname, idx_scan,
       pg_size_pretty(pg_relation_size(indexrelid)) AS size
FROM pg_stat_user_indexes
WHERE idx_scan = 0
ORDER BY pg_relation_size(indexrelid) DESC;
```

`idx_scan = 0`이라고 바로 지우면 안 됩니다. 세 가지를 먼저 확인하세요.

- **통계가 리셋된 지 얼마나 됐는가.** `pg_stat_database.stats_reset`을 봅니다. 리셋 직후라면 아직 관측 기간이 짧습니다.
- **제약을 받치는 인덱스인가.** `UNIQUE`·`PRIMARY KEY` 인덱스는 스캔 횟수가 0이어도 유일성을 지키는 일을 합니다. 지우면 안 됩니다.
- **월말 배치처럼 드물게 도는 쿼리가 쓰는가.** 한 달에 한 번 도는 쿼리라면 관측 기간을 최소 한 달로 잡아야 합니다.

중복 인덱스도 자주 생깁니다. 같은 컬럼 조합에 순서만 다른 인덱스, 앞 컬럼이 같은 인덱스가 여럿 있는 경우입니다.

```sql
SELECT indexrelid::regclass AS index,
       indkey::int2[] AS columns,
       indnkeyatts AS key_columns
FROM pg_index
WHERE indrelid = 'orders'::regclass
ORDER BY indkey::int2[];
```

앞 컬럼이 겹치는 인덱스는 뒤쪽을 흡수할 수 있는 경우가 많습니다. `(user_id)`와 `(user_id, created_at DESC)`가 함께 있으면 전자는 후자로 대체됩니다.

블로트가 쌓인 인덱스는 크기만 커지고 스캔은 느려집니다. 재작성은 무중단으로 합니다.

```sql
REINDEX INDEX CONCURRENTLY orders_user_created_idx;
```

`REINDEX INDEX CONCURRENTLY`는 PostgreSQL 12부터 있습니다. PostgreSQL 19라면 `REPACK (CONCURRENTLY)`로 테이블과 인덱스를 함께 정리할 수 있습니다. 인덱스를 지울 때는 `DROP INDEX CONCURRENTLY`를 쓰되, `UNIQUE`·`PRIMARY KEY` 제약을 받치는 인덱스는 `ALTER TABLE ... DROP CONSTRAINT`로 지워야 하고, 파티션 테이블의 인덱스에는 쓸 수 없다는 제약이 있습니다. 자세한 절차는 [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/)에 있습니다.

## 7. 정리 — 인덱스는 선택지를 만드는 일

1. **컬럼 순서는 ESR로 정합니다.** 등치 → 정렬 → 범위. 등치 컬럼끼리의 순서는 성능에 거의 영향이 없고, 정렬·범위 컬럼을 앞에 두면 뒤의 조건이 `Filter`로 밀립니다. PG 18의 skip scan은 안전망이지 설계 원칙이 아닙니다.
2. **함수로 감싼 컬럼은 먼저 쿼리를 고칩니다.** 범위 조건으로 바꿀 수 있으면 인덱스를 만들 이유가 없습니다. 표현식 인덱스는 식이 정확히 일치할 때만 동작하고, 쓰기마다 식을 다시 계산합니다.
3. **`INCLUDE`는 조회를 위한 도구이고, 갱신 컬럼을 넣으면 HOT이 깨집니다.** `INCLUDE` 컬럼과 부분 인덱스 술어 컬럼도 HOT 판정에 들어갑니다. `n_tup_hot_upd`를 보고, 필요하면 `fillfactor`로 여지를 만듭니다.
4. **`Index Only Scan`은 `Heap Fetches`가 0에 가까울 때만 이득입니다.** Visibility Map은 vacuum만 세우고, 페이지를 수정하는 모든 작업이 지웁니다. 오래 열린 트랜잭션이 있으면 인덱스는 아무리 잘 만들어도 소용없습니다.
5. **부분 인덱스는 술어가 쿼리에 그대로 있어야 합니다.** 파라미터로 넘긴 값은 술어를 함의하지 못합니다. 일반 계획으로 바뀌는 시점에 인덱스를 놓치는 일이 생깁니다.
6. **GIN은 쓰기 비용을 먼저 계산합니다.** `fastupdate`의 pending list가 읽기와 지연 양쪽에 영향을 주고, `gin_pending_list_limit`(4 MB)을 넘길 때 포그라운드 병합이 끼어듭니다. 지연이 중요한 테이블은 끄고, 쓰기가 많은 테이블은 백그라운드 병합을 키웁니다.
7. **BRIN은 상관계수에 대한 베팅입니다.** `pg_stats.correlation`의 절댓값이 0.9 근처일 때만 유효하고, 백필로 순서가 깨지면 `Rows Removed by Index Recheck`가 폭증합니다. HOT은 막지 않는다는 장점이 있습니다.
8. **만든 인덱스는 EXPLAIN과 통계 뷰로 검증합니다.** 블록 수로 비교하고, `idx_scan`과 중복 인덱스를 주기적으로 보고, 블로트는 `REINDEX ... CONCURRENTLY`로 정리합니다.

인덱스는 쿼리를 빠르게 만드는 물건이 아니라, 플래너에게 **선택지**를 주는 물건입니다. 선택지가 좋아도 플래너가 그걸 고르지 않으면 아무 일도 일어나지 않고, 고르더라도 쓰기 쪽에서 값을 치릅니다. 그래서 인덱스를 만든 뒤에 할 일은 하나로 모입니다. **EXPLAIN으로 그 선택지가 실제로 쓰이는지 보고, 쓰기 비용이 감당 가능한지 통계로 확인하는 일.** 이 두 가지를 하면, 인덱스는 늘리는 만큼이 아니라 필요한 만큼의 성능이 됩니다.
