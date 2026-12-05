---
layout: post
title: "커서 기반 페이지네이션 실무 설계 — OFFSET의 함정부터 Keyset 인덱스, 불투명 커서까지"
summary: "OFFSET은 '몇 개를 건너뛸지'만 말합니다. 페이지가 깊어지면 O(N+K)로 느려지고, 그 사이 글이 등록되면 경계에서 중복되거나 빠집니다. 이 글은 Keyset 조건과 (created_at, id) tiebreaker, PostgreSQL의 Row Value Comparison과 MySQL 8.0/8.4가 정반대로 동작하는 옵티마이저 차이, 정렬 방향·NULL 함정, limit+1로 COUNT(*) 생략하기, Spring Data Window<T>와 KeysetScrollPosition, HMAC으로 서명한 불투명 커서 API까지 실무 순서로 정리했습니다."
image: /img/og/cursor-pagination-design.png
image_alt: "커서 기반 페이지네이션 실무 설계 — OFFSET의 함정부터 Keyset 인덱스, 불투명 커서까지"
category: 개발
lang: ko
ref: cursor-pagination-design
---

<dl class="facts">
  <div><dt>OFFSET 비용</dt><dd>O(N<small> + K</small>)</dd></div>
  <div><dt>200만 행 지점</dt><dd>300<small>ms → 0.1ms</small></dd></div>
  <div><dt>다음 페이지 판별</dt><dd>limit<small> + 1</small></dd></div>
  <div><dt>커서 서명</dt><dd>HMAC<small>-SHA256</small></dd></div>
</dl>

## "2페이지 첫 글이 1페이지 마지막 글과 똑같습니다"

월요일 아침에 게시판 문의가 들어옵니다. "3페이지에서 봤던 글이 4페이지에는 없어요." 재현은 어렵지 않습니다. 목록을 보는 사이 새 글이 하나 등록되면 그 뒤의 모든 글이 한 칸씩 밀립니다. 이미 본 글은 다시 나오고, 아직 못 본 글 하나는 영영 지나갑니다.

원인은 `OFFSET`이 **위치**를 가리키기 때문입니다. `OFFSET 20`은 "21번째 글부터"가 아니라 "앞의 20개를 건너뛰고"입니다. 건너뛸 20개가 무엇인지는 요청하는 순간의 데이터로 정해지고, 그 데이터는 응답하는 순간 이미 달라져 있을 수 있습니다.

커서 기반 페이지네이션(Keyset Pagination)은 위치 대신 **값**을 기억합니다. "이 글 다음"이 아니라 "`created_at`이 이 값이고 `id`가 이 값인 행 다음"입니다. 값은 변하지 않으므로 새 글이 들어와도 경계가 흔들리지 않습니다.

이 글은 순서대로 이렇게 갑니다. OFFSET이 무너지는 두 축(비용과 정합성), Keyset의 SQL과 인덱스, PostgreSQL과 MySQL이 **정반대로** 동작하는 지점, 정렬 방향과 `NULL` 함정, `limit + 1`로 `COUNT(*)`를 없애는 법, Spring Data `Window<T>`와 `KeysetScrollPosition`, 그리고 커서를 그대로 노출하지 않는 불투명 커서 API 설계입니다.

## 1. OFFSET의 두 가지 한계

### 1.1 읽고 버리는 비용 — O(N + K)

```sql
SELECT id, title, created_at
  FROM post
 ORDER BY created_at DESC
 LIMIT 20 OFFSET 20000;
```

이 쿼리는 20건을 돌려주기 위해 **20,020건을 읽습니다.** 인덱스를 타더라도 마찬가지입니다. 인덱스 스캔은 정렬된 리프를 앞에서부터 20,020개 걸어가고, 앞의 20,000개는 버립니다. 정렬이 메모리에서 일어나면 그 비용은 더 커집니다 — `Sort Method: external merge Disk:` 같은 줄이 `EXPLAIN (ANALYZE)`에 찍히는 순간입니다.

비용은 페이지 번호에 비례합니다. 1페이지는 21건, 1000페이지는 20,021건, 100,000페이지는 2,000,021건입니다. 200만 행 지점에서 같은 조건의 OFFSET 페이지는 300ms를 넘고, Keyset으로 같은 지점을 조회하면 0.1ms 수준입니다. 절대값은 하드웨어와 행 폭에 따라 달라지지만 모양은 달라지지 않습니다 — **OFFSET은 선형, Keyset은 상수**입니다.

목록 화면이 "총 12만 건, 6,000페이지"를 보여 줘야 한다면 이야기가 하나 더 붙습니다. 매 페이지 `COUNT(*)`를 돌려야 하고, 그 비용은 페이지 수만큼 반복됩니다.

```sql
-- 페이지를 넘길 때마다 전체 조건을 다시 세는 쿼리
SELECT COUNT(*) FROM post WHERE board_id = 7 AND deleted_at IS NULL;
```

### 1.2 데이터 밀림 — 중복 노출과 항목 누락

정합성 문제는 더 조용하고 더 고약합니다.

```mermaid
sequenceDiagram
  participant U as 사용자
  participant API as API 서버
  participant DB as PostgreSQL
  U->>API: 1페이지 요청 offset 0 limit 3
  API->>DB: ORDER BY created_at DESC LIMIT 3 OFFSET 0
  DB-->>API: A, B, C
  Note over U,DB: 그 사이 새 글 N이 맨 앞에 등록됨
  U->>API: 2페이지 요청 offset 3 limit 3
  API->>DB: ORDER BY created_at DESC LIMIT 3 OFFSET 3
  DB-->>API: C, D, E
  Note over U: C를 두 번 봄 - N은 못 봄
```

반대 방향도 똑같이 일어납니다. 1페이지를 본 뒤 앞쪽 글이 하나 삭제되면 2페이지는 한 칸 당겨져 D가 아니라 E부터 시작하고, D는 어느 페이지에도 나오지 않습니다. 사용자는 "글이 사라졌다"고 느끼고, 운영자는 재현이 안 되는 버그 리포트를 받습니다.

이 현상을 데이터 밀림(Data Drift)이라고 부릅니다. 정렬 기준이 `updated_at`처럼 **바뀌는 값**이면 삽입·삭제가 없어도 똑같이 발생합니다. 글 하나를 수정해 맨 앞으로 올라오면, 아래에 있던 글들이 한 칸씩 밀립니다.

## 2. Keyset — "여기서부터"를 조건으로 옮긴다

Keyset은 마지막으로 본 행의 정렬 값을 그대로 `WHERE`에 넣습니다.

```sql
-- 첫 페이지: 조건 없이 정렬만
SELECT id, title, created_at
  FROM post
 WHERE board_id = 7
 ORDER BY created_at DESC, id DESC
 LIMIT 21;

-- 다음 페이지: 마지막 행의 (created_at, id) 를 조건으로
SELECT id, title, created_at
  FROM post
 WHERE board_id = 7
   AND (created_at, id) < ('2026-12-05 09:00:00+09', 1042)
 ORDER BY created_at DESC, id DESC
 LIMIT 21;
```

`LIMIT 21`은 실수가 아닙니다. 20건만 돌려주고 1건은 "다음이 있는지" 판단에만 씁니다(6절).

### 2.1 tiebreaker가 없으면 행이 사라진다

가장 흔한 구현 실수가 `created_at` 하나만 조건에 쓰는 것입니다.

```sql
-- 이렇게 하면 같은 시각의 행이 일부 영구 누락됩니다
WHERE created_at < '2026-12-05 09:00:00+09'
ORDER BY created_at DESC
LIMIT 20;
```

`created_at`이 같은 행이 5개 있고 그중 3개를 봤다면, 다음 페이지는 `created_at < ...`이므로 **나머지 2개를 건너뜁니다.** 같은 시각에 5건이 들어가는 일은 흔합니다. 배치가 한꺼번에 넣거나, 마이크로초 이하를 잘라 저장하거나, 시계 해상도가 낮으면 바로 생깁니다.

정렬 키는 반드시 **전순서(total order)** 를 만들어야 합니다. 그래서 유니크한 `id`를 붙입니다.

```sql
ORDER BY created_at DESC, id DESC          -- 정렬
WHERE (created_at, id) < ($1, $2)          -- 커서
```

정렬과 커서의 컬럼 순서·방향이 **정확히 같아야** 합니다. `ORDER BY created_at DESC, id DESC`인데 커서를 `(created_at, id) > (...)`로 쓰면 방향이 뒤집혀 첫 페이지를 다시 받습니다. 이 실수는 빌드도 테스트도 통과하고, 무한 스크롤에서 "더 보기"가 처음으로 돌아갈 때만 드러납니다.

UUID를 PK로 쓴다면 정렬 가능한 UUIDv7이 tiebreaker로 쓰기 좋습니다. 랜덤 UUIDv4는 정렬 키로 부적합합니다 — 인덱스 단편화와 함께 페이지 경계가 매번 새로 흩어집니다.

### 2.2 인덱스가 곧 쿼리

Keyset의 성능은 전부 인덱스에서 나옵니다. 정렬과 같은 순서·방향의 복합 인덱스가 없으면 DB는 조건을 만족하는 행을 찾기 위해 어차피 넓게 훑습니다.

```sql
CREATE INDEX idx_post_board_created_id
    ON post (board_id, created_at DESC, id DESC);
```

- **필터 컬럼을 맨 앞에 둡니다.** `board_id = 7`이 항상 붙는다면 `(board_id, created_at DESC, id DESC)`가 맞습니다. `(created_at, id)`만 있으면 인덱스를 타고 게시판 조건을 나중에 거르게 됩니다.
- **방향을 인덱스에 적어 둡니다.** PostgreSQL은 역방향 스캔도 하므로 `(created_at, id)` 오름차순 인덱스로 `DESC` 정렬을 커버할 수 있지만, 혼합 방향(4절)에서는 이야기가 달라집니다.
- **정렬 키는 `NOT NULL`이어야 합니다.** 4절의 `NULL` 문제와 직결됩니다.

## 3. PostgreSQL — Row Value Comparison이 인덱스로 내려간다

PostgreSQL에서는 2절의 `(created_at, id) < ($1, $2)`가 그대로 인덱스 조건이 됩니다.

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title, created_at
  FROM post
 WHERE board_id = 7
   AND (created_at, id) < ('2026-12-05 09:00:00+09', 1042)
 ORDER BY created_at DESC, id DESC
 LIMIT 21;
```

```text
Limit  (cost=0.43..86.90 rows=21 width=64) (actual time=0.031..0.148 rows=21 loops=1)
  ->  Index Scan using idx_post_board_created_id on post
        (cost=0.43..41325.10 rows=10000 width=64) (actual time=0.029..0.144 rows=21 loops=1)
        Index Cond: (ROW(created_at, id) < ROW('2026-12-05 09:00:00+09'::timestamptz, 1042))
        Buffers: shared hit=4
Execution Time: 0.181 ms
```

읽은 버퍼가 4개입니다. 페이지 깊이와 무관하게 4개 안팎입니다. 이게 Keyset의 전부입니다.

### 3.1 같은 뜻의 OR 확장식은 Filter로 떨어진다

"읽기 쉽게" 조건을 풀어 쓰는 경우가 많습니다.

```sql
WHERE created_at < '2026-12-05 09:00:00+09'
   OR (created_at = '2026-12-05 09:00:00+09' AND id < 1042)
```

의미는 같지만 플랜이 달라집니다.

```text
Limit  (cost=0.43..4127.00 rows=21 width=64) (actual time=0.041..6.902 rows=21 loops=1)
  ->  Index Scan using idx_post_board_created_id on post
        Filter: ((created_at < '...'::timestamptz) OR ((created_at = '...'::timestamptz) AND (id < 1042)))
        Rows Removed by Filter: 118420
Execution Time: 7.024 ms
```

`Index Cond`가 아니라 `Filter`입니다. 인덱스는 `board_id = 7` 구간을 훑고, 그 위에서 행마다 조건을 계산합니다. `Rows Removed by Filter`가 11만 건이라는 것은 **11만 개 인덱스 항목을 읽고 버렸다**는 뜻입니다. 페이지 경계가 우연히 21건을 빨리 채우면 빨라 보이고, 조건이 희박한 페이지에서는 OFFSET과 다를 바 없어집니다.

정리하면 PostgreSQL에서는 **Row Value Comparison이 정답이고 OR 확장식이 함정**입니다. 플래너 버전·통계·선택도에 따라 OR 형태도 `BitmapOr` 등으로 다르게 풀릴 수 있으니, 결론은 항상 `EXPLAIN (ANALYZE, BUFFERS)`로 확인하세요. 판단 기준은 세 줄입니다 — `Index Scan`인가, `Index Cond`에 `ROW(...)`가 보이는가, `Rows Removed by Filter`가 작은가.

## 4. MySQL 8.0/8.4 — 정확히 반대다

여기가 이 글에서 가장 실무적인 함정입니다. **MySQL에서는 같은 Row Value Comparison이 인덱스 레인지로 최적화되지 않습니다.**

MySQL 8.0/8.4 매뉴얼 10.2.1.22 "Row Constructor Expression Optimization"은 예시로 `PRIMARY KEY(c1, c2, c3)`인 테이블에서 이렇게 보여 줍니다.

```sql
-- (1) 로우 생성자: 인덱스 앞부분만 쓴다
SELECT * FROM t1 WHERE c1 = 1 AND (c2, c3) > (1, 1);
-- type: ref, key_len: 4  ← c1 만 사용, c2·c3 는 행마다 비교

-- (2) 확장식: 인덱스 전체를 레인지로 쓴다
SELECT * FROM t1 WHERE c1 = 1 AND (c2 > 1 OR ((c2 = 1) AND (c3 > 1)));
-- type: range, key_len: 12 ← c1·c2·c3 모두 사용
```

`key_len`이 4에서 12로 늘어난 것이 핵심입니다. (1)은 `c1` 구간을 훑으면서 `(c2, c3)`를 **행마다** 비교하고, (2)는 인덱스에서 시작 지점을 찾아 그 지점부터 읽습니다. 매뉴얼은 이어서 "로우 생성자를 `AND`/`OR` 식과 섞지 말고 하나만 쓰라"고 정리합니다.

그래서 MySQL에서는 이렇게 씁니다.

```sql
SELECT id, title, created_at
  FROM post
 WHERE board_id = ?
   AND (created_at < ?
        OR (created_at = ? AND id < ?))
 ORDER BY created_at DESC, id DESC
 LIMIT ?;
```

확인은 `EXPLAIN`의 세 칸입니다.

```text
type: range
key: idx_post_board_created_id
rows: 21  (스캔 예상 행 수가 페이지 크기에 가깝다)
```

주의할 점이 몇 가지 더 있습니다.

- **MySQL 8.0부터 `DESC` 인덱스가 실제로 동작합니다.** 5.7에서는 `DESC` 키워드가 무시되어 오름차순 인덱스로 저장됐습니다. `ORDER BY created_at DESC, id DESC`에 맞는 인덱스를 쓰려면 8.0 이상이어야 합니다.
- **`OR` 조건은 인덱스 레인지를 두 구간으로 합칩니다.** `created_at < ?` 구간과 `created_at = ? AND id < ?` 구간입니다. 옵티마이저가 두 구간을 합쳐 읽는지 `EXPLAIN`으로 확인하세요. `type`이 `ALL`이면 인덱스가 없거나 조건이 함수로 감싸진 것입니다.
- **`ORDER BY`와 `LIMIT`이 남아 있으면 정렬 비용이 붙습니다.** `Extra`에 `Using filesort`가 보이면 인덱스가 정렬까지 커버하지 못한 것입니다.

**결론: 같은 SQL을 두 DB에 쓰지 마세요.** PostgreSQL은 `(a, b) < ($1, $2)`, MySQL은 `a < ? OR (a = ? AND b < ?)`입니다. 마이그레이션할 때 Keyset 쿼리는 반드시 `EXPLAIN`을 다시 봐야 하는 목록에 넣으세요.

```mermaid
flowchart TB
  subgraph PG["PostgreSQL"]
    P1["(created_at, id) < ($1, $2)"] --> P2["Index Cond<br/>idx_post_board_created_id"]
    P3["created_at < $1<br/>OR (created_at = $1 AND id < $2)"] --> P4["Filter<br/>Rows Removed by Filter"]
    P2 --> P5["버퍼 4개 · 0.18ms"]
    P4 --> P6["인덱스 11만 건 훑고 버림 · 7ms"]
  end
  subgraph MY["MySQL 8.0 / 8.4"]
    M1["(created_at, id) < (?, ?)"] --> M2["type: ref<br/>key_len 이 앞 컬럼까지만"]
    M3["created_at < ?<br/>OR (created_at = ? AND id < ?)"] --> M4["type: range<br/>key_len 전체"]
  end
  P5 --> X["EXPLAIN 으로 확인<br/>Index Cond · type · rows"]
  P6 --> X
  M2 --> X
  M4 --> X
```

## 5. 정렬 방향과 NULL

### 5.1 방향을 섞으면 Row Value 비교가 어긋난다

`ORDER BY created_at DESC, id ASC`처럼 방향을 섞는 요구가 있습니다. "최신순, 동시각이면 오래된 ID 먼저" 같은 정책입니다. 이때 `(created_at, id) < ($1, $2)`는 사전식 비교이므로 정렬 방향과 맞지 않습니다.

- 첫 페이지는 `DESC, ASC`로 정렬되는데, 커서는 `DESC, DESC` 기준으로 자릅니다. 두 번째 페이지에서 같은 시각의 행이 다시 나오거나 건너뛰어집니다.
- 플래너도 이 조건을 인덱스 조건으로 쓰기 어렵습니다. 인덱스를 `(created_at DESC, id ASC)`로 만들어도 `ROW(...)` 비교는 열 순서대로의 사전식이라, 두 번째 키의 방향이 반대면 앞부분만 인덱스 조건이 됩니다.

해결은 두 가지입니다. **정렬 방향을 통일**하거나(`DESC, DESC` 또는 `ASC, ASC`), 정말 섞어야 한다면 **`UNION ALL`로 두 갈래를 나눕니다.**

```sql
-- created_at DESC, id ASC 를 지켜야 할 때: 같은 시각 구간과 그 아래 구간을 나눠 조회
(SELECT id, created_at FROM post
  WHERE created_at = $1 AND id > $2
  ORDER BY id ASC
  LIMIT 21)
UNION ALL
(SELECT id, created_at FROM post
  WHERE created_at < $1
  ORDER BY created_at DESC, id ASC
  LIMIT 21)
ORDER BY created_at DESC, id ASC
LIMIT 21;
```

```mermaid
flowchart TB
  A["정렬 키 두 개"] --> B{"방향이 같은가"}
  B -->|"같다 - DESC, DESC"| C["Row Value 비교 한 번<br/>인덱스 (a DESC, b DESC)"]
  B -->|"섞였다 - DESC, ASC"| D{"꼭 섞어야 하나"}
  D -->|"아니오"| E["같은 방향으로 통일"]
  D -->|"예"| F["UNION ALL 두 갈래<br/>각 갈래는 같은 방향"]
  C --> G{"정렬 컬럼에 NULL 이 있나"}
  E --> G
  F --> G
  G -->|"없다 - NOT NULL"| H["그대로 진행"]
  G -->|"있다"| I["NOT NULL 로 바꾸거나<br/>COALESCE + 표현식 인덱스"]
  I --> H
```

### 5.2 NULL은 비교를 UNKNOWN으로 만든다

`created_at`이나 `updated_at`에 `NULL`이 들어갈 수 있으면 Keyset은 조용히 깨집니다.

```sql
SELECT (NULL::timestamptz, 5) < ('2026-12-05'::timestamptz, 10);
-- 결과: NULL (UNKNOWN)
```

`WHERE`는 `UNKNOWN`을 `FALSE`처럼 다루므로 그 행은 결과에서 빠집니다. `updated_at IS NULL`인 행이 하나 있다면, 그 행은 어떤 커서로도 도달할 수 없습니다. 게다가 `NULL`의 정렬 위치는 DB·방향별 기본값에 따릅니다(PostgreSQL은 `DESC`에서 기본이 `NULLS FIRST`). 페이지 경계가 1페이지와 2페이지 사이 어딘가에서 어긋납니다.

Spring Data 문서도 같은 이유로 **Keyset-Filtering은 정렬 속성이 `NOT NULL`이어야 한다**고 명시합니다. 저장소별 `NULL` 비교 동작과 인덱스 사용 조건 때문입니다.

선택지는 셋입니다.

1. **컬럼을 `NOT NULL`로 바꿉니다.** 가장 좋습니다. 기본값(`DEFAULT now()`)과 백필로 해결됩니다.
2. **`COALESCE`로 정렬하고 표현식 인덱스를 만듭니다.** `ORDER BY COALESCE(updated_at, 'epoch') DESC, id DESC` + `CREATE INDEX ... ON post ((COALESCE(updated_at, 'epoch')) DESC, id DESC)`. 인덱스 정의와 쿼리 식이 **글자 단위로 같아야** 플래너가 매칭합니다.
3. **커서에 `NULL` 여부를 함께 담습니다.** `(is_null, created_at, id)` 3열 비교. 동작하지만 커서가 커지고 모든 쿼리에 같은 규칙을 강제해야 합니다.

## 6. hasNext는 limit + 1로, COUNT(*)는 잊어라

총 건수를 화면에 꼭 보여 줘야 하는 경우가 아니라면 `COUNT(*)`를 페이지마다 돌릴 이유가 없습니다. Keyset에서는 "다음이 있는지"만 알면 됩니다.

```java
int size = 20;
List<PostRow> rows = query.fetch(cursor, size + 1);   // 1건 더 읽는다

boolean hasNext = rows.size() > size;
if (hasNext) {
    rows = rows.subList(0, size);                     // 응답에서는 잘라 낸다
}
ScrollCursor next = hasNext ? ScrollCursor.of(rows.get(size - 1)) : null;
```

`COUNT(*)`가 비싼 이유는 명확합니다. 조건에 맞는 **전체** 인덱스 구간을 세야 하므로 페이지 깊이와 무관하게 매번 같은 비용이 듭니다. 1,200만 건 게시판에서 6,000페이지를 넘기는 화면이 있다면, 그 화면은 목록을 그리는 시간보다 총 건수를 세는 시간이 더 깁니다.

총 건수가 정말 필요하면 이렇게 나눕니다.

- **대략값으로 충분하면** 통계에서 가져옵니다. PostgreSQL은 `pg_class.reltuples`(VACUUM/ANALYZE 후 갱신)나 `EXPLAIN`의 `rows` 추정치를, MySQL은 `information_schema.TABLES.TABLE_ROWS`(InnoDB 추정치)를 씁니다.
- **정확한 값이 필요하면** 캐시합니다. 게시판별 카운터 테이블을 두고 글 작성·삭제 트랜잭션에서 증감시키거나, Redis 카운터를 주기적으로 재계산합니다. 트랜잭션 안에서 카운터를 갱신하면 "목록과 총 건수가 잠깐 어긋나는" 문제를 감수해야 하고, 밖에서 갱신하면 반대로 목록이 먼저 보입니다. 어느 쪽이든 화면에서 "약 12만 건"처럼 표기하는 편이 정직합니다.
- **정확한 값이 첫 페이지만 필요하면** 첫 요청에서만 `COUNT(*)`를 돌리고 커서에 실어 보냅니다.

## 7. Spring Data JPA — Window&lt;T&gt;와 KeysetScrollPosition

Spring Data 3.1부터 `Window<T>`와 `KeysetScrollPosition`이 있어서, Keyset 조건을 직접 조립하지 않아도 됩니다.

```java
public interface PostRepository extends Repository<Post, Long> {

    // 정렬은 메서드 이름에, 커서는 ScrollPosition 으로
    Window<Post> findFirst20ByBoardIdOrderByCreatedAtDescIdDesc(Long boardId,
                                                                KeysetScrollPosition position);
}
```

```java
@Service
public class PostFeedService {

    private final PostRepository posts;

    public PostFeedService(PostRepository posts) {
        this.posts = posts;
    }

    public FeedResponse page(Long boardId, ScrollPosition position) {
        // position 이 없으면 첫 창. ScrollPosition.keyset() 이 "맨 앞"을 뜻한다
        KeysetScrollPosition start = position instanceof KeysetScrollPosition k
                ? k
                : ScrollPosition.keyset();

        Window<Post> window = posts.findFirst20ByBoardIdOrderByCreatedAtDescIdDesc(boardId, start);

        List<Post> items = window.getContent();                 // 최대 20건
        boolean hasNext = window.hasNext();                     // 다음 창이 있는지
        ScrollPosition next = hasNext
                ? window.positionAt(items.size() - 1)           // 마지막으로 돌려준 행의 위치
                : null;

        return new FeedResponse(items, next, hasNext);
    }
}
```

`window.getContent()`가 20건보다 적으면 그게 마지막 창입니다. `window.isLast()`로도 같은 판단을 할 수 있습니다. 받은 `ScrollPosition`을 그대로 다음 요청에 넘기면 됩니다 — 위치는 배타적이라 "그 행 다음"부터 시작합니다.

### 7.1 문서가 명시한 제약

- **정렬 속성은 `NOT NULL`이어야 합니다.** 5.2절의 `NULL` 문제 그대로입니다. nullable 컬럼으로 Keyset을 돌리면 "예상치 못한 결과"가 나온다고 문서가 경고합니다.
- **정렬에 쓴 속성은 조회 결과에 반드시 포함되어야 합니다.** 엔티티를 그대로 쓰면 문제가 없지만, 인터페이스 프로젝션·DTO 프로젝션을 쓰면 `created_at`과 `id`를 빼먹기 쉽습니다. 빠지면 커서를 추출하는 단계에서 실패합니다.
- **정렬에 PK가 자동으로 붙습니다.** 문서에 따르면 Keyset 메커니즘이 정렬 순서에 기본 키(복합 키면 나머지 부분까지)를 덧붙여 결과를 유니크하게 만듭니다. 2.1절의 tiebreaker를 프레임워크가 대신 넣어 주는 셈입니다. 그래도 **인덱스는 직접 만들어야 합니다.** 자동으로 붙는 것은 정렬 조건이지 인덱스가 아닙니다.
- **`Sort`를 동적으로 넘길 때는 주의합니다.** 정렬을 요청마다 바꾸면 인덱스도 그 조합을 커버해야 하고, 정렬 키 집합이 바뀌면 이전 커서는 의미가 없어집니다. 커서에 정렬 방식의 해시를 넣어(8절) 막는 편이 안전합니다.

### 7.2 직접 SQL을 쓰는 편이 나은 경우

`Window`는 파생 쿼리와 잘 맞습니다. 다음 경우에는 8절의 커서를 직접 만드는 쪽이 낫습니다.

- 조인·`GROUP BY`·윈도 함수가 섞여 정렬 키가 투영에 자연스럽게 안 들어가는 경우
- 검색 조건이 동적으로 조립되는 경우(QueryDSL, Criteria)
- 여러 DB를 함께 지원해야 하는 경우(3·4절의 문법 차이를 직접 다뤄야 합니다)
- 커서를 외부에 노출해야 하는 경우(불투명 커서, 서명, 만료)

## 8. 불투명 커서 — 값을 숨기고, 서명으로 고정한다

`nextCursor`에 `"2026-12-05T09:00:00Z|1042"`를 그대로 담으면 편합니다. 대신 세 가지를 잃습니다.

1. **조작 가능성** — 클라이언트가 아무 값이나 넣어 임의 지점부터 조회합니다. 권한 검사가 커서 값에 의존한다면 그대로 구멍이 됩니다.
2. **필터 변경 감지 불가** — `board_id=7`로 받은 커서를 `board_id=8` 요청에 그대로 쓰면, 다른 게시판의 중간부터 조회됩니다. 사용자에게는 "게시판을 바꿨는데 글이 반만 보인다"로 보입니다.
3. **내부 스키마 노출** — 컬럼명·타입·정렬 방식이 API 계약이 되어 버립니다. 정렬 키를 바꾸는 순간 하위 호환이 깨집니다.

해결은 **Base64URL 인코딩 + HMAC-SHA256 서명**입니다.

```json
{
  "items": [
    { "id": 1042, "title": "커서 기반 페이지네이션 실무 설계", "createdAt": "2026-12-05T09:00:00Z" }
  ],
  "nextCursor": "djF8MjAyNi0xMi0wNVQwOTowMDowMFp8MTA0MnxzaGEyNTY6OWYzYzFkfDdmYTNmYzJh",
  "hasNext": true
}
```

커서 안쪽은 이렇게 생겼습니다(URL-safe Base64로 감싸기 전).

```text
v1|2026-12-05T09:00:00Z|1042|sha256:9f3c1d...|1764973200|9c1f4a...
   ↑ 버전  ↑ 정렬 키 값   ↑ id  ↑ 필터 해시      ↑ 만료(epoch)  ↑ HMAC
```

```java
public final class CursorCodec {

    private static final String VERSION = "v1";
    private static final char SEP = '|';

    private final Mac mac;          // HmacSHA256, 키는 KMS/환경변수에서
    private final Clock clock;

    public String encode(Instant createdAt, long id, String filterHash) {
        long exp = clock.instant().plus(Duration.ofHours(24)).getEpochSecond();
        String payload = String.join(String.valueOf(SEP),
                VERSION, createdAt.toString(), Long.toString(id), filterHash, Long.toString(exp));

        byte[] sig = mac.doFinal(payload.getBytes(StandardCharsets.UTF_8));
        String signed = payload + SEP + HexFormat.of().formatHex(sig);

        return Base64.getUrlEncoder().withoutPadding()
                .encodeToString(signed.getBytes(StandardCharsets.UTF_8));
    }

    public Cursor decode(String raw, String expectedFilterHash) {
        String signed = new String(
                Base64.getUrlDecoder().decode(raw), StandardCharsets.UTF_8);

        int cut = signed.lastIndexOf(SEP);
        if (cut < 0) throw CursorException.invalid();

        String payload = signed.substring(0, cut);
        byte[] given = HexFormat.of().parseHex(signed.substring(cut + 1));
        byte[] expected = mac.doFinal(payload.getBytes(StandardCharsets.UTF_8));

        // 길이가 달라도 타이밍이 새지 않도록 상수 시간 비교
        if (!MessageDigest.isEqual(given, expected)) throw CursorException.invalid();

        String[] parts = payload.split("\\" + SEP, -1);
        if (parts.length != 5) throw CursorException.invalid();
        if (!VERSION.equals(parts[0])) throw CursorException.stale();
        if (clock.instant().getEpochSecond() > Long.parseLong(parts[4])) throw CursorException.expired();
        if (!parts[3].equals(expectedFilterHash)) throw CursorException.filterMismatch();

        return new Cursor(Instant.parse(parts[1]), Long.parseLong(parts[2]));
    }
}
```

설계에서 정할 것들입니다.

- **필터 해시를 서명 대상에 넣습니다.** `board_id`, `q`, `tag` 같은 조건을 정규화(정렬·소문자화)해 SHA-256한 값을 커서에 넣고, 요청마다 다시 계산해 비교합니다. 조건이 바뀌었으면 `400 invalid_cursor`와 함께 첫 페이지부터 다시 받게 합니다.
- **버전을 넣습니다.** `v1`이 없으면 나중에 정렬 키를 바꿀 때 옛 커서를 구분할 수 없습니다.
- **만료를 넣습니다.** 커서는 읽기 전용이고 서버 상태를 갖지 않으므로 오래 살아도 위험은 적지만, 데이터 보존 정책(예: 90일)보다 긴 커서는 의미가 없습니다. 만료된 커서는 `410 gone`으로 답하고 클라이언트가 처음부터 다시 읽게 합니다.
- **서명 키를 로테이션합니다.** 키 ID를 커서에 넣지 않으면 키를 바꾸는 순간 모든 커서가 무효가 됩니다. 무효화가 곧 배포라면 괜찮지만, 보통은 `v1|kid|...`로 키 ID를 함께 서명합니다.
- **`405`나 `500`으로 답하지 않습니다.** 잘못된 커서는 클라이언트 오류입니다. `400`에 `{"code":"invalid_cursor","message":"목록을 처음부터 다시 불러와 주세요"}`처럼 복구 방법을 담습니다.

```mermaid
flowchart TB
  A["GET /posts?boardId=7&cursor=..."] --> B["Base64URL 디코드"]
  B --> C{"HMAC-SHA256<br/>서명 일치"}
  C -->|"불일치"| E["400 invalid_cursor<br/>첫 페이지부터 다시"]
  C -->|"일치"| D{"필터 해시 일치<br/>board_id·q·tag"}
  D -->|"불일치"| E
  D -->|"일치"| V{"만료 시각 지남"}
  V -->|"예"| G["410 gone<br/>처음부터 다시"]
  V -->|"아니오"| F["Keyset 조건 조립<br/>created_at, id"]
  F --> H["LIMIT size + 1"]
  H --> I{"행 수 > size"}
  I -->|"아니오"| J["hasNext false<br/>nextCursor null"]
  I -->|"예"| K["마지막 행 잘라내기<br/>nextCursor 발급"]
  J --> L["응답 items · nextCursor · hasNext"]
  K --> L
```

### 8.1 커서가 깨지는 순간들

- **정렬 키를 바꿨습니다.** `created_at` 기준 커서를 `like_count` 정렬에 쓰면 서명은 맞지만 의미가 다릅니다. 정렬 방식도 서명 대상에 넣으세요.
- **커서를 캐시했습니다.** CDN이나 프록시가 `cursor`별로 응답을 캐시하면, 같은 커서에 다른 목록이 옵니다. `Cache-Control: private, no-store` 또는 커서를 요청 본문으로 옮기세요.
- **커서를 로그에 남겼습니다.** 커서 자체는 비밀이 아니게 설계하는 것이 맞습니다(서명이 조작을 막습니다). 다만 필터 해시가 사용자 조건을 드러내므로 검색어가 민감하면 본문에 두세요.
- **정렬 값이 바뀌는 컬럼입니다.** `updated_at`으로 정렬하면 1.2절의 밀림이 Keyset에서도 재현됩니다. 커서가 가리키는 값이 바뀌면 그 행은 다른 위치로 이동합니다. 불변 컬럼(`created_at`, `id`)으로 정렬하거나, 변경 시 순서가 바뀌어도 된다는 것을 제품이 허용해야 합니다.

## 9. 실무 체크리스트

| 항목 | 확인 방법 |
|---|---|
| 조건이 인덱스로 내려가는가 | PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)`의 `Index Cond`, MySQL `EXPLAIN`의 `type: range` |
| 정렬 키가 유니크한가 | `ORDER BY`에 PK 또는 유니크 컬럼 포함 |
| 정렬 키가 `NOT NULL`인가 | `information_schema.columns.is_nullable`, 마이그레이션에서 `SET NOT NULL` |
| 방향이 통일됐는가 | `ORDER BY a DESC, b DESC` 또는 `UNION ALL` 분기 |
| 총 건수를 매번 세지 않는가 | 쿼리 로그에서 `COUNT(*)` 제거 확인 |
| 페이지 크기에 상한이 있는가 | `size` 최대 100, 초과 시 `400` 또는 클램프 |
| 커서가 서명됐는가 | 서명 없는 Base64를 변조해 `400` 확인 |
| 필터 변경이 감지되는가 | 다른 `board_id`로 같은 커서를 보내 `400` 확인 |
| 깊은 페이지 남용을 막는가 | 커서를 못 쓰는 클라이언트의 `OFFSET` 상한, [Rate Limiting](/posts/api-rate-limiting-design/) |

깊은 페이지는 그 자체로 공격 표면입니다. `OFFSET 1000000`을 반복 호출하면 서버는 매번 100만 건을 읽습니다. 캐시가 없는 OFFSET 목록은 [API Rate Limiting](/posts/api-rate-limiting-design/)의 보호 대상입니다.

## 10. 자주 밟는 함정

- **`created_at`만으로 커서를 만든다** — 같은 시각의 행이 영구 누락됩니다. `id`를 tiebreaker로 넣으세요.
- **정렬과 커서의 방향이 다르다** — 첫 페이지를 무한히 반복하거나, 2페이지에서 같은 행이 다시 나옵니다.
- **인덱스 컬럼 순서가 필터와 반대다** — `(created_at, id)`만 있고 필터가 `board_id`라면 인덱스는 타지만 조건이 넓게 남습니다.
- **PostgreSQL에 OR 확장식을 쓴다** — `Filter`로 떨어져 `Rows Removed by Filter`가 커집니다.
- **MySQL에 Row Value 비교를 쓴다** — `type: ref`로 앞 컬럼까지만 인덱스를 씁니다.
- **`NULL` 허용 컬럼으로 정렬한다** — 커서가 `UNKNOWN`이 되어 행이 사라집니다.
- **매 페이지 `COUNT(*)`** — 가장 느린 쿼리가 목록마다 붙습니다.
- **`limit + 1` 없이 `hasNext`를 추정한다** — 마지막 페이지에서 "더 보기"가 한 번 더 나오고 빈 목록이 옵니다.
- **커서를 그대로 노출한다** — 조작·필터 불일치·스키마 결합이 한꺼번에 옵니다.
- **커서 만료·버전을 안 둔다** — 정렬을 바꾸는 배포 때마다 옛 커서가 조용히 잘못된 결과를 냅니다.
- **`size` 상한이 없다** — `size=100000` 한 번으로 DB가 멈춥니다.
- **정렬 값이 바뀌는 컬럼을 쓴다** — `updated_at` Keyset은 OFFSET과 같은 밀림을 재현합니다.

## 정리

- `OFFSET`은 위치를, 커서는 값을 가리킵니다. 위치는 바뀌고 값은 바뀌지 않습니다. 페이지가 깊어질수록 OFFSET은 `O(N + K)`, Keyset은 상수입니다.
- 커서는 **유니크 키를 포함한 전순서**여야 합니다. `ORDER BY created_at DESC, id DESC`와 `(created_at, id) < ($1, $2)`를 한 쌍으로 쓰세요.
- **PostgreSQL은 Row Value Comparison, MySQL은 OR 확장식**입니다. 정확히 반대이므로 같은 SQL을 공유하지 말고, 마이그레이션 때 `EXPLAIN`을 다시 보세요.
- **방향은 통일하고, `NULL`은 없애세요.** 섞어야 하면 `UNION ALL`, `NULL`이 있으면 `NOT NULL` 강제 또는 `COALESCE` + 표현식 인덱스입니다.
- **`hasNext`는 `limit + 1`로, 총 건수는 캐시·추정으로.** 목록 화면에서 가장 비싼 쿼리가 `COUNT(*)`인 경우가 많습니다.
- **커서는 서명해서 내보내세요.** 버전·필터 해시·만료를 서명 대상에 넣으면, 조작과 조건 변경과 배포 충돌을 한 번에 막을 수 있습니다.

페이지네이션은 목록 API에서 가장 먼저 병목이 되는 곳이고, 동시에 가장 늦게 고쳐지는 곳입니다. 처음 만들 때 30분을 들여 인덱스와 커서 모양을 정해 두면, 3년 뒤 페이지 깊이 때문에 생기는 장애를 미리 사는 셈입니다.

---

이 글과 함께 보면 좋은 글: [PostgreSQL 19 — REPACK부터 pg_plan_advice까지](/posts/postgresql-19/), [API 멱등성 키 실무 설계](/posts/idempotency-key-design/), [API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/).
