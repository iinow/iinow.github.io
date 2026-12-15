---
layout: post
title: "MySQL InnoDB 락과 데드락 실무 — Gap Lock, Next-Key Lock, 격리 수준부터 performance_schema 분석까지"
summary: "데드락과 락 대기는 SQL의 의미가 아니라 인덱스와 격리 수준이 정합니다. MySQL 8.4 기준으로 갭 락·넥스트키 락·인서트 인텐션 락이 잠그는 범위, READ COMMITTED와의 차이, 실무 데드락 3패턴, performance_schema 진단 쿼리를 정리합니다."
image: /img/og/mysql-innodb-locks-and-deadlocks.png
image_alt: "MySQL InnoDB 락과 데드락 실무 — Gap Lock, Next-Key Lock, 격리 수준부터 performance_schema 분석까지"
category: 개발
lang: ko
ref: mysql-innodb-locks-and-deadlocks
---

<dl class="facts">
  <div><dt>기본 격리</dt><dd class="long">REPEATABLE READ</dd></div>
  <div><dt>락 대기 기본</dt><dd>50<small>초</small></dd></div>
  <div><dt>교착 감지</dt><dd>ON</dd></div>
  <div><dt>큐 선점</dt><dd class="long">SKIP LOCKED</dd></div>
</dl>

## “재고는 남아 있는데 주문이 멈췄다”

새벽 2시에 취소 워커 8대가 같은 주문 테이블을 건드렸고, 로그에는 `Deadlock found when trying to get lock; try restarting transaction`(1213)이 초당 몇 건씩 찍혔습니다. 재시도는 3회 있었는데도 같은 초에 다시 죽었습니다. 두 워커가 **같은 두 행을 서로 반대 순서로** 잡고 있었기 때문에, 재시도 횟수를 늘려도 같은 자리에서 다시 만납니다.

다른 날에는 데드락이 아니라 대기였습니다. 관리자 페이지의 일괄 취소 API가 50초를 기다린 끝에 `Lock wait timeout exceeded`(1205)로 504를 냈고, 그동안 커넥션 풀은 말라 있었습니다. 원인은 `WHERE order_no = ?`에 인덱스가 없어서, 한 건을 취소하려던 `UPDATE`가 테이블 전체를 스캔하며 모든 행과 갭을 잠근 것이었습니다.

두 사건 모두 SQL 문장 자체는 틀리지 않았습니다. **InnoDB의 락 범위는 문장이 무엇을 의미하는지가 아니라, 그 문장이 어떤 인덱스를 어떤 모양으로 스캔했는지, 그리고 격리 수준이 무엇인지로 정해집니다.** 이 글은 MySQL 8.4 기준으로 그 결정 지점을 여섯 개로 나눠 정리합니다.

1. **의도 락·레코드 락·갭 락·넥스트키 락·인서트 인텐션 락이 각각 무엇을 잠그는지** 구분하지 못하면 데드락 로그를 읽을 수 없습니다.
2. **같은 `UPDATE`가 어떤 날은 한 행만, 어떤 날은 테이블 전체를 잠급니다.** 인덱스와 조건의 모양이 범위를 정합니다.
3. **`REPEATABLE READ`와 `READ COMMITTED`는 갭 락과 스냅샷에서 갈립니다.** 격리 수준을 바꾸면 대기와 교착의 모양도 바뀝니다.
4. **실무 데드락은 세 가지 모양으로 반복됩니다.** 반대 순서, S 락 승격, 갭 락과 인서트 인텐션입니다.
5. **대기는 기다리지 않게 만들 수 있고**(`NOWAIT`·`SKIP LOCKED`), **타임아웃은 문장만 롤백합니다.**
6. **`performance_schema.data_locks`·`data_lock_waits`로 “누가 누구를 막는지”를 직접 볼 수 있습니다.**

## 1. 락의 계층 — 무엇이 무엇을 잠그는가

InnoDB의 락은 한 종류가 아닙니다. 같은 행 하나를 두고도 테이블 수준의 표지(의도 락), 레코드 자체, 레코드 앞의 갭, 그리고 삽입 직전의 의도가 각각 다른 객체로 잡힙니다. `SHOW ENGINE INNODB STATUS`의 `LOCK WAIT` 절이나 `data_locks`의 `LOCK_MODE`를 읽으려면 이 네 가지를 먼저 구분해야 합니다.

### 1.1 의도 락은 “행을 잠그겠다”는 표지다

InnoDB는 행 락과 테이블 락을 함께 쓰기 위해 다중 입도(multiple granularity) 잠금을 씁니다. 행을 잠그기 전에 테이블에 의도 락을 먼저 겁니다.

- `SELECT ... FOR SHARE`는 테이블에 `IS`를, 행에 `S`를 겁니다.
- `SELECT ... FOR UPDATE`는 테이블에 `IX`를, 행에 `X`를 겁니다.

| 보유 \ 요청 | `X` | `IX` | `S` | `IS` |
|---|---|---|---|---|
| `X` | 충돌 | 충돌 | 충돌 | 충돌 |
| `IX` | 충돌 | 호환 | 충돌 | 호환 |
| `S` | 충돌 | 충돌 | 호환 | 호환 |
| `IS` | 충돌 | 호환 | 호환 | 호환 |

`IX`끼리, `IS`끼리, `IX`와 `IS`가 호환된다는 점이 핵심입니다. 그래서 서로 다른 트랜잭션이 같은 테이블의 서로 다른 행을 자유롭게 잠글 수 있습니다. 매뉴얼의 표현은 이렇습니다.

> Intention locks do not block anything except full table requests (for example, `LOCK TABLES ... WRITE`). The main purpose of intention locks is to show that someone is locking a row, or going to lock a row in the table.

실무에서 이 문장이 문제가 되는 자리는 `LOCK TABLES ... WRITE`를 쓰는 배치나, `mysqldump`·`pt-online-schema-change` 같은 도구가 테이블 락을 잡는 순간입니다. 열린 트랜잭션이 `IX`를 들고 있으면 그 요청은 대기합니다.

여기서 자주 헷갈리는 것이 **DDL 대기는 InnoDB 락이 아니라 메타데이터 락(MDL)** 이라는 점입니다. `ALTER TABLE`이 기다리는 것은 `lock_wait_timeout`(기본 31536000초, 사실상 무한)이 지배하고, `innodb_lock_wait_timeout`과는 다른 변수입니다. 이 구분은 [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/)에서 더 자세히 다뤘습니다.

### 1.2 레코드 락은 행이 아니라 인덱스 레코드에 걸린다

레코드 락은 이름과 달리 “행”이 아니라 **인덱스 레코드**에 걸립니다. 매뉴얼도 “Record locks always lock index records, even if a table is defined with no indexes”라고 못 박습니다. 인덱스가 하나도 없는 테이블이라면 InnoDB가 숨은 클러스터드 인덱스(`GEN_CLUST_INDEX`, 6바이트 row id)를 만들어 그것으로 잠급니다.

이 사실에서 실무적인 결론이 두 개 나옵니다.

- **PK가 없으면 “같은 행”을 특정할 수 없습니다.** 값이 모두 같은 두 행도 숨은 row id가 달라 서로 다른 레코드이고, 락은 그 위에 걸립니다. 복제·정리 작업에서 “같은 값이니 같은 락이겠지”라고 가정하면 어긋납니다.
- **세컨더리 인덱스 컬럼을 바꾸는 `UPDATE`는 인덱스 두 곳을 건드립니다.** 새 엔트리를 넣고, 옛 엔트리를 delete-mark 합니다. 이때 잠그는 범위는 `WHERE`가 탄 인덱스와 클러스터드 인덱스 양쪽입니다(2.4절).

### 1.3 갭 락은 삽입만 막는다

갭 락은 인덱스 레코드 사이, 첫 레코드 앞, 마지막 레코드 뒤의 구간에 걸립니다. 예를 들어 `SELECT c1 FROM t WHERE c1 BETWEEN 10 AND 20 FOR UPDATE;`는 그 구간의 빈틈에 다른 트랜잭션이 15를 넣는 것을 막습니다.

> Gap locks in `InnoDB` are “purely inhibitive”, which means that their only purpose is to prevent other transactions from inserting to the gap. Gap locks can co-exist. A gap lock taken by one transaction does not prevent another transaction from taking a gap lock on the same gap. There is no difference between shared and exclusive gap locks. They do not conflict with each other, and they perform the same function.

이 문장이 데드락의 절반을 설명합니다. **같은 갭에 두 트랜잭션이 갭 락을 동시에 잡을 수 있습니다.** 둘 다 “삽입 금지” 표지일 뿐이라 `S`·`X` 구분이 의미가 없기 때문입니다. 그리고 둘 다 그 갭에 삽입하려는 순간, 서로의 표지에 걸립니다(4.3절).

### 1.4 넥스트키 락 = 레코드 락 + 앞쪽 갭 락

넥스트키 락은 인덱스 레코드에 대한 레코드 락과, 그 레코드 **앞쪽** 갭에 대한 갭 락의 조합입니다. 인덱스에 10, 11, 13, 20이 있으면 구간은 이렇게 나뉩니다.

```none
(-∞, 10]
(10, 11]
(11, 13]
(13, 20]
(20, +∞)
```

마지막 구간은 “인덱스의 가장 큰 값보다 큰” 가상 레코드인 supremum을 잠급니다. supremum은 실제 레코드가 아니므로 결과적으로 마지막 값 뒤의 갭만 잠깁니다. 기본 격리 수준인 `REPEATABLE READ`에서 InnoDB는 검색과 인덱스 스캔에 이 넥스트키 락을 써서 phantom row를 막습니다.

### 1.5 인서트 인텐션 락 — 삽입 직전의 의도

인서트 인텐션 락은 `INSERT`가 행을 넣기 전에 거는 갭 락의 일종입니다. 목적은 같은 갭에 삽입하려는 트랜잭션끼리 **같은 위치가 아니면** 서로 기다리지 않게 하는 것입니다. 인덱스에 4와 7이 있을 때, 한 트랜잭션이 5를, 다른 트랜잭션이 6을 넣으면 각자 인서트 인텐션 락을 잡지만 서로 막지 않습니다.

반대로 그 갭에 이미 갭 락(또는 넥스트키 락)이 걸려 있으면 인서트 인텐션 락은 대기합니다. “삽입 금지” 표지에 “삽입하겠다”고 줄을 서는 셈입니다. 이 비대칭이 4.3절 데드락의 다른 절반입니다.

```mermaid
flowchart TB
  IDX["인덱스 레코드 10 · 11 · 13 · 20"] --> NK["Next-Key Lock<br/>레코드 + 앞쪽 갭"]
  NK --> I1["(-∞, 10]"]
  NK --> I2["(10, 11]"]
  NK --> I3["(11, 13]"]
  NK --> I4["(13, 20]"]
  NK --> I5["(20, +∞)<br/>supremum"]
  IDX --> II["Insert Intention Lock<br/>삽입 직전, 갭에만"]
  II --> J1["4와 7 사이에 5 삽입"]
  II --> J2["같은 갭의 6 삽입과는<br/>서로 막지 않음"]
  GAP["같은 갭의 갭 락"] --> J3["있으면 인서트 인텐션은 대기"]
  J1 --> J3
```

## 2. 같은 SQL, 다른 잠금 — 인덱스가 범위를 정한다

`SELECT ... FOR UPDATE`와 `UPDATE`는 “조건에 맞는 행을 잠근다”고 이해하기 쉽습니다. 하지만 실제로 InnoDB가 잠그는 것은 **스캔한 인덱스 레코드 전부**입니다. 그래서 같은 문장이 인덱스에 따라 한 행만 잠그기도 하고, 테이블 전체를 잠그기도 합니다.

### 2.1 유니크 인덱스 등치 조건 — 레코드 락 하나

유니크 인덱스로 유니크한 행 하나를 찾는 문장은 그 레코드만 잠그고 앞쪽 갭은 잠그지 않습니다.

```sql
-- id가 PK(유니크)이므로 레코드 락만. 앞 갭에 누가 넣어도 상관없다.
SELECT * FROM child WHERE id = 100 FOR UPDATE;
```

주의할 예외가 두 가지 있습니다. 첫째, **다중 컬럼 유니크 인덱스의 일부 컬럼만 조건에 쓰면 갭 락이 발생합니다.** 매뉴얼도 “This does not include the case that the search condition includes only some columns of a multiple-column unique index; in that case, gap locking does occur”라고 적어 둡니다. `UNIQUE (tenant_id, order_no)`에서 `WHERE order_no = ?`만 쓰는 멀티테넌트 스키마가 대표적입니다.

둘째, **찾는 값이 없으면 갭 락이 걸립니다.** 행이 없으니 레코드를 잠글 수 없고, “그 값이 들어갈 자리”를 잠급니다.

```sql
-- user_id = 42가 없으면, 42가 들어갈 갭을 잠근다. 이후 INSERT 42는 대기.
DELETE FROM coupons WHERE user_id = 42;
```

### 2.2 비유니크 인덱스·범위 조건 — 넥스트키 락

비유니크 인덱스나 범위 조건은 스캔한 구간 전체를 넥스트키 락으로 잠급니다.

```sql
SELECT * FROM orders
 WHERE created_at BETWEEN '2026-12-01' AND '2026-12-07'
 FOR UPDATE;
```

이 트랜잭션이 끝날 때까지 `created_at = '2026-12-03 10:00'`인 새 주문의 `INSERT`는 기다립니다. 값이 실제로 있는지와 무관하게, 그 구간의 빈틈이 모두 잠기기 때문입니다.

### 2.3 인덱스가 없으면 테이블이 잠긴다

`WHERE`에 쓴 컬럼에 인덱스가 없으면 InnoDB는 클러스터드 인덱스를 처음부터 끝까지 스캔하고, 만나는 모든 레코드와 갭을 잠급니다. 마지막에는 supremum까지 잠급니다.

```sql
-- order_no에 인덱스가 없다면: 취소 1건인데 테이블 전체가 잠긴다
UPDATE orders SET status = 'CANCELED' WHERE order_no = 'A-100';
```

이때 `performance_schema.data_locks`에는 이런 행이 보입니다.

```none
INDEX_NAME: PRIMARY
LOCK_TYPE:  RECORD
LOCK_MODE:  X
LOCK_STATUS: GRANTED
LOCK_DATA:  supremum pseudo-record
```

`LOCK_MODE`가 `X` 하나뿐인 것(콤마가 없는 것)은 넥스트키 락입니다. 그리고 `LOCK_DATA: supremum pseudo-record`는 “마지막 값 뒤부터 무한대까지 잠갔다”는 뜻입니다. 열린 범위 조건이나 풀 스캔에서 자주 나오는 결과입니다.

작은 테이블에서는 한 번 더 조심해야 합니다. **인덱스가 있어도 옵티마이저가 풀 스캔을 고르면 전부 잠깁니다.** 행이 몇 개 없는 테이블이라면 인덱스 탐색보다 풀 스캔이 싸다고 판단하기 때문입니다. 락 범위를 확인할 때는 `EXPLAIN`으로 `type`이 `ALL`인지 먼저 보세요.

중첩 서브쿼리도 함정입니다. 바깥 문장의 잠금 읽기는 안쪽 서브쿼리 테이블을 잠그지 않습니다.

```sql
-- t2는 잠기지 않는다
SELECT * FROM t1 WHERE c1 = (SELECT c1 FROM t2) FOR UPDATE;
-- 잠그려면 서브쿼리에도 붙인다
SELECT * FROM t1 WHERE c1 = (SELECT c1 FROM t2 FOR UPDATE) FOR UPDATE;
```

### 2.4 세컨더리 인덱스로 잠그면 PK 레코드도 잠긴다

`UPDATE`가 세컨더리 인덱스를 타면, 락은 세컨더리 인덱스 엔트리와 클러스터드 인덱스 레코드 **양쪽**에 걸립니다. 값이 같은 행이 많을수록 넓게 잠깁니다. 실제 `data_locks` 출력은 이런 모양입니다.

```none
INDEX_NAME: CountryCode   LOCK_MODE: X            LOCK_DATA: 'LUX', 2452
INDEX_NAME: PRIMARY       LOCK_MODE: X,REC_NOT_GAP LOCK_DATA: 2452
INDEX_NAME: CountryCode   LOCK_MODE: X,GAP         LOCK_DATA: 'LVA', 2434
```

세 줄을 읽는 법은 이렇습니다.

- 첫 줄: 세컨더리 인덱스 `CountryCode`의 `'LUX'` 엔트리에 넥스트키 락(그 앞 갭 포함).
- 둘째 줄: 그 엔트리가 가리키는 클러스터드 인덱스 레코드(PK 2452)에 레코드 락만(`REC_NOT_GAP`).
- 셋째 줄: 다음 값 `'LVA'` 앞 갭에 갭 락. 같은 세컨더리 값이 여러 행이면 이 범위가 그만큼 넓어집니다.

“세컨더리 인덱스로 좁게 잠갔다”고 믿었는데 PK 레코드 락 때문에 다른 트랜잭션이 그 행 하나를 건드리지 못하는 상황이 여기서 나옵니다.

## 3. `REPEATABLE READ` vs `READ COMMITTED`

MySQL의 기본 격리 수준은 `REPEATABLE READ`입니다. 그리고 두 수준의 차이는 “읽기 일관성”보다 **갭 락을 쓰는지**에서 실무적으로 크게 갈립니다.

### 3.1 기본값 `REPEATABLE READ` — 스냅샷과 잠금 읽기는 다른 세상을 본다

`REPEATABLE READ`에서 비잠금 `SELECT`는 트랜잭션의 첫 읽기 시점에 만들어진 스냅샷을 계속 읽습니다. 반면 `FOR UPDATE`·`FOR SHARE`·`UPDATE`·`DELETE`는 **가장 최신 상태**를 보고 잠급니다. 이 둘을 한 트랜잭션에 섞으면 판단이 어긋납니다.

```sql
START TRANSACTION;
SELECT balance FROM account WHERE id = 1;                 -- 스냅샷: 100
UPDATE account SET balance = balance - 100 WHERE id = 1;  -- 최신 값 기준으로 계산
COMMIT;
```

스냅샷에서 100을 읽고 “출금 가능”이라고 판단했지만, 그 사이 다른 트랜잭션이 이미 출금했다면 `UPDATE`는 최신 값(0)에서 100을 빼려다 조건에 걸리거나 음수가 됩니다. 매뉴얼이 이 조합을 권하지 않는 이유입니다.

> It is not recommended to mix locking statements (`UPDATE`, `INSERT`, `DELETE`, or `SELECT ... FOR ...`) with non-locking `SELECT` statements in a single `REPEATABLE READ` transaction, because typically in such cases you want `SERIALIZABLE`.

실무 규칙으로 바꾸면 간단합니다. **잠금 읽기로 결정할 트랜잭션에서는 처음부터 `FOR UPDATE`로 읽고, 같은 트랜잭션 안에서 비잠금 `SELECT`로 같은 데이터를 다시 판단하지 않습니다.**

### 3.2 `READ COMMITTED` — 갭 락을 끄고, 불일치 행 락을 바로 푼다

`READ COMMITTED`에서는 모든 일관된 읽기가 문장마다 새 스냅샷을 만듭니다. 잠금 쪽은 더 극적으로 달라집니다.

- 잠금 읽기·`UPDATE`·`DELETE`는 **갭 락을 쓰지 않습니다.** 갭 락은 외래키 제약 검사와 중복 키 검사에만 남습니다.
- `UPDATE`·`DELETE`는 `WHERE`에 맞지 않는 행의 레코드 락을 조건 평가 직후 **바로 해제**합니다.
- 이미 잠긴 행을 `UPDATE`할 때는 semi-consistent read로 최신 커밋 버전을 읽어 조건 일치 여부를 판단합니다.
- 바이너리 로그는 ROW 형식만 지원합니다(8.4 기본값이 ROW).

차이는 예제 하나로 드러납니다. 인덱스가 없는 테이블 `t`에 `(1,2),(2,3),(3,2),(4,3),(5,2)`가 있고, 세션 A가 `UPDATE t SET b = 5 WHERE b = 3`을 실행한다고 합시다.

```none
# REPEATABLE READ: 조건에 맞지 않는 행도 커밋까지 잡고 있는다
x-lock(1,2); retain
x-lock(2,3); update(2,3) to (2,5); retain
x-lock(3,2); retain
x-lock(4,3); update(4,3) to (4,5); retain
x-lock(5,2); retain

# READ COMMITTED: 조건에 맞지 않는 행은 바로 푼다
x-lock(1,2); unlock(1,2)
x-lock(2,3); update(2,3) to (2,5); retain
x-lock(3,2); unlock(3,2)
x-lock(4,3); update(4,3) to (4,5); retain
x-lock(5,2); unlock(5,2)
```

`REPEATABLE READ`에서는 두 번째 세션의 `UPDATE`가 첫 행에서 바로 막히고, `READ COMMITTED`에서는 semi-consistent read로 최신 값을 확인하며 진행합니다.

### 3.3 한눈에 비교

| | `REPEATABLE READ` | `READ COMMITTED` |
|---|---|---|
| 비잠금 `SELECT` | 트랜잭션 첫 읽기 시점 스냅샷 | 문장마다 새 스냅샷 |
| 잠금 읽기·`UPDATE` | 넥스트키 락(갭 포함) | 레코드 락(갭 락은 FK·중복 키만) |
| Phantom row | 차단 | 발생 가능 |
| 조건 불일치 행 락 | 커밋까지 유지 | `WHERE` 평가 후 즉시 해제 |
| 교착 확률 | 상대적으로 높음 | 낮아지지만 0은 아님 |
| 바이너리 로그 | ROW·MIXED | ROW만 |
| `LOCK_DATA`의 supremum | 자주 등장 | 드묾 |

`READ COMMITTED`가 만능은 아닙니다. phantom row가 생길 수 있으므로 “조회 결과 개수에 따라 다른 행을 넣는” 로직은 이 수준에서 안전하지 않습니다. 그리고 교착이 줄어들 뿐 사라지지는 않습니다. 매뉴얼의 표현이 정확합니다.

> This greatly reduces the probability of deadlocks, but they can still happen.

### 3.4 무엇을 고를까

- **큐·작업 선점, 대량 배치 `UPDATE`, 짧은 트랜잭션이 많은 서비스**라면 `READ COMMITTED`가 대기와 교착을 줄이는 데 도움이 됩니다.
- **같은 트랜잭션 안에서 여러 번 읽고 그 사이의 일관성이 업무 규칙**이라면 `REPEATABLE READ`를 유지하고, 대신 잠금 읽기로 일관되게 읽으세요.
- **Group Replication multi-primary**라면 매뉴얼이 `READ COMMITTED`를 권합니다.

> For a group in multi-primary mode, unless you rely on `REPEATABLE READ` semantics in your applications, we recommend using the `READ COMMITTED` isolation level with Group Replication. `InnoDB` does not use gap locks in `READ COMMITTED`, which aligns the local conflict detection within `InnoDB` with the distributed conflict detection performed by Group Replication.

이유도 같은 문서에 있습니다. Group Replication의 인증(certification) 과정은 갭 락 정보를 볼 수 없어서, `REPEATABLE READ`의 갭 락으로 막은 충돌을 그룹 차원에서는 감지하지 못합니다.

```mermaid
flowchart TB
  S["격리 수준 선택"] --> RR["REPEATABLE READ<br/>기본값"]
  S --> RC["READ COMMITTED"]
  RR --> RR1["첫 읽기 시점 스냅샷<br/>비잠금 SELECT는 락 없음"]
  RR --> RR2["잠금 읽기·UPDATE·DELETE<br/>Next-Key Lock"]
  RR2 --> RR3["갭까지 잠가<br/>Phantom 차단"]
  RC --> RC1["문장마다 새 스냅샷"]
  RC --> RC2["갭 락 비활성<br/>FK·중복 키 검사만"]
  RC2 --> RC3["Phantom 가능<br/>대기·교착은 감소"]
  RR3 --> Q{"같은 트랜잭션에서<br/>반복 읽기 일관성이 필요한가"}
  RC3 --> Q
  Q -->|"필요"| KEEP["REPEATABLE READ 유지"]
  Q -->|"불필요"| SWITCH["READ COMMITTED 검토"]
```

## 4. 실무 데드락 3패턴

데드락은 “여러 트랜잭션이 서로가 가진 락을 기다리는 상태”입니다. InnoDB는 교착을 감지하면 **삽입·수정·삭제한 행 수가 적은 트랜잭션**을 희생자로 골라 롤백합니다. 즉 애플리케이션은 언제든 1213을 받을 수 있고, 재시도는 선택이 아니라 전제입니다. 문제는 재시도해도 같은 자리에서 다시 죽는 구조입니다.

### 4.1 패턴 ① — 반대 순서로 행을 잠근다

가장 흔한 모양입니다. 계좌 이체에서 A→B와 B→A가 동시에 들어오면, 두 트랜잭션이 서로의 락을 기다립니다.

```sql
-- 세션 A: 계좌 1 → 계좌 2
START TRANSACTION;
UPDATE account SET balance = balance - 100 WHERE id = 1;
UPDATE account SET balance = balance + 100 WHERE id = 2;

-- 세션 B: 계좌 2 → 계좌 1
START TRANSACTION;
UPDATE account SET balance = balance + 100 WHERE id = 2;
UPDATE account SET balance = balance - 100 WHERE id = 1;
```

해법은 순서를 고정하는 것입니다. 두 계좌 ID를 정렬해 작은 쪽부터 잠그면, 두 트랜잭션이 같은 순서로 줄을 서므로 교착이 생기지 않습니다.

```java
// 항상 작은 ID부터 잠근다
long first = Math.min(fromId, toId);
long second = Math.max(fromId, toId);
accountRepository.lockById(first);   // SELECT ... FOR UPDATE
accountRepository.lockById(second);
```

`WHERE id IN (1, 2)`처럼 한 문장으로 묶는 것만으로는 순서가 보장되지 않습니다. 잠금 순서는 인덱스 스캔 순서를 따르므로, 애플리케이션에서 정렬해 두 번 잠그거나, 여러 행을 한 문장으로 갱신하는 형태(`UPDATE ... SET balance = balance + CASE ... END WHERE id IN (...)`)로 바꾸는 편이 확실합니다. 어느 쪽이든 **“이 테이블은 항상 이 순서로 잠근다”는 규약**을 코드가 아니라 문서와 리뷰 규칙으로 남겨야 재발하지 않습니다.

### 4.2 패턴 ② — `FOR SHARE`로 읽고 나서 `UPDATE`한다

`FOR SHARE`는 S 락이라 여러 트랜잭션이 같은 행에 동시에 잡을 수 있습니다. 문제는 그다음입니다. 둘 다 그 행을 갱신하려 하면 각자 S 락을 X 락으로 승격해야 하고, 서로의 S 락 때문에 대기합니다.

```sql
-- 세션 A와 B가 같은 순서로 실행
START TRANSACTION;
SELECT balance FROM account WHERE id = 1 FOR SHARE;   -- 둘 다 S 락 획득
UPDATE account SET balance = balance - 100 WHERE id = 1;  -- 둘 다 X 승격 시도
```

매뉴얼도 카운터 예제에서 같은 말을 합니다.

> Here, `FOR SHARE` is not a good solution because if two users read the counter at the same time, at least one of them ends up in deadlock when it attempts to update the counter.

해법은 “읽은 값을 반드시 갱신할 것이라면 처음부터 `FOR UPDATE`”입니다. 반대로 조회만 하고 갱신하지 않는 경로라면 `FOR SHARE`도 괜찮습니다. 판단 기준은 **그 트랜잭션 안에서 그 행을 쓸 것인가** 하나입니다.

### 4.3 패턴 ③ — 없는 행의 갭 락 + `INSERT`

쿠폰 발급처럼 “없으면 만들고, 있으면 갱신”하는 코드에서 자주 나옵니다. 먼저 `DELETE`나 `SELECT ... FOR UPDATE`로 존재를 확인하고, 없으면 `INSERT`하는 구조입니다.

1. 세션 A: `DELETE FROM coupons WHERE user_id = 42;` — 42가 없으므로 그 갭에 갭 락.
2. 세션 B: 같은 `DELETE` — 갭 락은 공존하므로 **둘 다 획득**.
3. 세션 A: `INSERT INTO coupons (user_id, ...) VALUES (42, ...);` — B의 갭 락 때문에 인서트 인텐션 대기.
4. 세션 B: 같은 `INSERT` — A의 갭 락 때문에 대기. 서로를 기다리므로 교착.

```mermaid
sequenceDiagram
  participant A as 세션 A
  participant T as coupons 갭
  participant B as 세션 B
  A->>T: DELETE user_id 42 (없는 행, 갭 락)
  B->>T: DELETE user_id 42 (같은 갭, 공존)
  A->>T: INSERT user_id 42 (인서트 인텐션 대기)
  B->>T: INSERT user_id 42 (인서트 인텐션 대기)
  Note over A,B: 서로의 갭 락을 기다림 → 1213
```

해법은 선잠금을 없애는 것입니다. “없으면 만든다”는 로직은 조회·삭제를 먼저 하지 말고 `INSERT ... ON DUPLICATE KEY UPDATE`나 유니크 제약 + 재시도로 처리하면 갭 락 없이 레코드 락만으로 끝납니다. 다만 `ON DUPLICATE KEY UPDATE`에도 함정이 있습니다(4.4절).

### 4.4 `INSERT ... ON DUPLICATE KEY UPDATE`의 중복 키 S 락

`ON DUPLICATE KEY UPDATE`는 중복 키를 만나면 그 인덱스 엔트리에 S 락을 잡습니다. S 락은 공존하므로, 여러 세션이 같은 키로 동시에 들어오면 둘 다 S 락을 들고 각자 X 락으로 승격하려다 교착합니다.

- T1이 새 행을 삽입하고 X 락을 들고 커밋을 기다립니다.
- T2와 T3가 같은 키로 `INSERT ... ON DUPLICATE KEY UPDATE`를 실행합니다. 둘 다 중복 키 검사에서 S 락을 잡습니다(공존).
- T2가 X 승격을 시도하고, T3도 시도합니다. 둘 다 상대의 S 락을 기다립니다 → 1213.

대응은 세 가지입니다. 배치 처리에서 키를 정렬해 한 방향으로만 넣기, 실패 시 지수 백오프로 재시도, 그리고 정말 필요한 곳이 아니면 중복 키 검사 자체를 줄이는 것입니다.

### 4.5 재시도는 “무엇을 다시 실행하는가”가 핵심이다

1213(교착)과 1205(대기 타임아웃)는 롤백 범위가 다릅니다. 1213은 트랜잭션 전체가 롤백되고, 1205는 기본 설정에서 **그 문장만** 롤백됩니다. 그래서 같은 재시도 루프를 붙여도 결과가 다릅니다.

```java
@Retryable(
    retryFor = {DeadlockLoserDataAccessException.class},
    maxAttempts = 3,
    backoff = @Backoff(delay = 50, multiplier = 2.0, random = true))
@Transactional
public void cancelOrder(long orderId) {
    // 트랜잭션 전체를 다시 실행한다. 안에서 외부 API를 부르지 않는다.
}
```

재시도가 안전하려면 두 가지가 필요합니다. 첫째, 트랜잭션 경계가 재시도 단위 안에 있어야 합니다(`@Transactional`이 `@Retryable` 안쪽). 둘째, **재시도가 중복 부수효과를 만들지 않아야 합니다.** 결제·메일 같은 외부 호출이 트랜잭션 안에 있으면 재시도마다 다시 나갈 수 있으므로 [멱등성 키 설계](/posts/idempotency-key-design/)와 [Spring @Transactional 실무 함정](/posts/spring-transactional-pitfalls/)에서 다룬 경계 규칙을 같이 적용하세요.

## 5. 대기 제어 — `NOWAIT`, `SKIP LOCKED`, 타임아웃

락을 피할 수 없다면, 최소한 오래 기다리지는 않게 만들 수 있습니다.

### 5.1 `NOWAIT` — 기다리지 않고 실패한다

`SELECT ... FOR UPDATE NOWAIT`는 요청한 행이 잠겨 있으면 기다리지 않고 즉시 `ERROR 3572`를 냅니다. 대시보드 새로고침, 헬스 체크, 캐시 워머처럼 “조금 오래된 값을 보여 주거나 바로 실패하는 편이 낫다”는 경로에 맞습니다.

```sql
SELECT * FROM orders WHERE id = 42 FOR UPDATE NOWAIT;
-- ERROR 3572 (HY000): 즉시 획득 실패
```

실패한 문장은 아무 락도 잡지 않으므로, 앞서 실행한 문장은 그대로 남고 트랜잭션도 열려 있습니다. 애플리케이션에서는 이 오류를 “다른 작업이 선점함”이라는 신호로 처리하고 다른 일을 하면 됩니다.

### 5.2 `SKIP LOCKED` — 잠긴 행을 건너뛴다

작업 큐에는 이쪽이 맞습니다. 여러 워커가 같은 테이블에서 일감을 가져갈 때, 잠긴 행은 결과에서 아예 빠지므로 각자 다른 행을 집어 갑니다.

```sql
START TRANSACTION;
SELECT id FROM jobs
 WHERE status = 'PENDING'
 ORDER BY id
 LIMIT 100
 FOR UPDATE SKIP LOCKED;
-- 이 100건을 처리하고 커밋
```

주의할 점이 세 가지입니다. 첫째, 매뉴얼이 명시하듯 `SKIP LOCKED`는 **일관된 뷰가 아닙니다**. “지금 처리 가능한 행” 목록일 뿐이므로 일반 트랜잭션 로직에 쓰면 안 됩니다. 둘째, `NOWAIT`과 `SKIP LOCKED`는 문장 기반 복제에 안전하지 않습니다. 셋째, 큐 패턴의 본질은 락이 아니라 **트랜잭션을 짧게 유지하는 것**입니다. 선점한 트랜잭션 안에서 외부 API를 부르면 락을 오래 들고 있게 되고, 그 순간 대기와 타임아웃이 돌아옵니다. 이 구조는 [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/)과 [분산 락 실무 설계](/posts/distributed-lock-design/)에서 더 깊게 다뤘습니다.

### 5.3 타임아웃 — 문장만 롤백된다

`innodb_lock_wait_timeout`의 기본값은 50초이고, 넘으면 `ERROR 1205`가 납니다. 중요한 것은 롤백 범위입니다.

> A lock wait timeout causes `InnoDB` to roll back the current statement (the statement that was waiting for the lock and encountered the timeout). To have the entire transaction roll back, start the server with `--innodb-rollback-on-timeout` enabled.

기본 설정(`innodb_rollback_on_timeout=OFF`)에서 1205를 잡고 `COMMIT`하면, **앞서 성공한 문장들이 그대로 반영됩니다.** “타임아웃이면 실패니까 롤백되겠지”라고 가정한 코드가 부분 반영을 만드는 지점입니다. 1205를 받으면 명시적으로 `ROLLBACK`하고 처음부터 다시 하거나, 서버 설정을 켜서 트랜잭션 전체가 롤백되게 하는 편이 안전합니다.

50초는 API 응답 시간으로 너무 깁니다. 짧은 트랜잭션이 원칙인 서비스라면 세션 단위로 줄이는 편이 낫습니다.

```sql
SET SESSION innodb_lock_wait_timeout = 3;
```

이 변수는 InnoDB 행 락에만 적용됩니다. 커넥션을 오래 잡는 문제 자체는 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)의 계층별 예산으로 함께 봐야 합니다.

### 5.4 교착 감지 — 누가 죽는가, 언제 끄는가

교착 감지는 기본으로 켜져 있고(`innodb_deadlock_detect=ON`), 희생자는 삽입·수정·삭제한 행 수가 적은 트랜잭션입니다. 감지에도 한계가 있습니다.

> If the `LATEST DETECTED DEADLOCK` section ... includes a message stating TOO DEEP OR LONG SEARCH IN THE LOCK TABLE WAITS-FOR GRAPH, WE WILL ROLL BACK FOLLOWING TRANSACTION, this indicates that the number of transactions on the wait-for list has reached a limit of 200. ... The same error may also occur if the locking thread must look at more than 1,000,000 locks owned by transactions on the wait-for list.

즉 초당 수천 건이 같은 행에 몰리는 환경에서는 감지 자체가 비용입니다. 매뉴얼도 고동시성 시스템에서는 감지를 끄고 `innodb_lock_wait_timeout`으로 롤백하는 편이 더 효율적일 수 있다고 적습니다. 감지를 끄면 교착이 “타임아웃 날 때까지 기다리는 상태”로 바뀌므로, 그때는 타임아웃을 짧게(1~3초) 두고 재시도를 촘촘히 설계해야 합니다.

원인을 찾을 때는 모든 교착을 에러 로그에 남기세요.

```sql
SET GLOBAL innodb_print_all_deadlocks = ON;  -- 기본 OFF
```

## 6. 진단 — `performance_schema`로 누가 누구를 막는지 본다

`SHOW ENGINE INNODB STATUS`의 `TRANSACTIONS` 절은 사람이 읽기 좋지만, 프로그램으로 수집하기에는 부적합합니다. MySQL 8.0 이후에는 `performance_schema.data_locks`와 `data_lock_waits`가 같은 정보를 테이블로 제공합니다. 락 정보는 이미 서버가 들고 있는 것이라 수집을 켜고 끄는 계측기도, 크기를 정하는 변수도 없습니다.

### 6.1 `LOCK_MODE` 읽는 법

`data_locks.LOCK_MODE`의 값은 접근 권한을 그대로 적은 것입니다.

| `LOCK_MODE` | 의미 | 흔한 자리 |
|---|---|---|
| `X,REC_NOT_GAP` | 레코드 자체에만 X | 유니크 인덱스 등치 조건, PK 락 |
| `X` | 레코드 + 앞쪽 갭(넥스트키) | 비유니크·범위 조건 |
| `X,GAP` | 갭에만 X | 범위 끝, 세컨더리 인덱스 경계 |
| `X,INSERT_INTENTION` | 갭에 삽입하려는 의도 | `INSERT` 대기 |
| `S`, `S,REC_NOT_GAP`, `S,GAP` | 위의 공유 버전 | `FOR SHARE` |
| `IS`, `IX` | 테이블 수준 의도 락 | 모든 트랜잭션 |

`LOCK_DATA`는 잠근 레코드의 키 값입니다. PK 인덱스면 PK 값, 세컨더리 인덱스면 세컨더리 값과 PK 값이 함께 나오고, supremum이면 문자열 `supremum pseudo-record`가 나옵니다. 페이지가 버퍼 풀에서 밀려났으면 `NULL`일 수 있습니다.

### 6.2 누가 누구를 막는지 한 번에 보기

`data_lock_waits`는 “요청한 락”과 “그것을 막는 락”을 짝지어 줍니다. `data_locks`와 조인하면 대기 사슬이 그대로 보입니다.

```sql
SELECT
  req.ENGINE_TRANSACTION_ID AS waiting_trx,
  req.INDEX_NAME,
  req.LOCK_MODE             AS waiting_mode,
  req.LOCK_DATA             AS waiting_data,
  blk.ENGINE_TRANSACTION_ID AS blocking_trx,
  blk.LOCK_MODE             AS blocking_mode,
  blk.LOCK_DATA             AS blocking_data,
  trx.TRX_STARTED,
  trx.TRX_ROWS_LOCKED,
  LEFT(trx.TRX_QUERY, 80)   AS blocking_query
FROM performance_schema.data_lock_waits w
JOIN performance_schema.data_locks req
  ON req.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
JOIN performance_schema.data_locks blk
  ON blk.ENGINE_LOCK_ID = w.BLOCKING_ENGINE_LOCK_ID
LEFT JOIN information_schema.INNODB_TRX trx
  ON trx.TRX_ID = blk.ENGINE_TRANSACTION_ID
ORDER BY trx.TRX_STARTED;
```

`TRX_STARTED`가 오래된 트랜잭션이 맨 위에 오면 그게 범인입니다. `TRX_ROWS_LOCKED`가 비정상적으로 크면 2.3절의 풀 스캔을 의심하세요. 같은 내용을 `sys.innodb_lock_waits` 뷰로 더 짧게 볼 수도 있고, `sys.schema_table_lock_waits`는 DDL이 기다리는 MDL을 보여 줍니다.

### 6.3 `LATEST DETECTED DEADLOCK` 읽기

`SHOW ENGINE INNODB STATUS`의 교착 절은 두 트랜잭션이 무엇을 들고 무엇을 기다렸는지 순서대로 남깁니다. 읽는 순서는 정해져 있습니다.

1. `TRANSACTION` 두 블록에서 `TRX HAS BEEN WAITING ... FOR THIS LOCK TO BE GRANTED`를 찾습니다. 그 아래 `lock_mode`와 `index`가 기다린 락입니다.
2. 각 블록의 SQL 문장을 봅니다. 같은 테이블·같은 인덱스를 서로 다른 순서로 건드리고 있으면 4.1절입니다.
3. `WE ROLL BACK TRANSACTION (1)`로 누가 희생됐는지 확인합니다. 재시도 로그와 시간을 맞춰 보면 같은 초에 몇 번 재시도했는지 보입니다.

## 마무리

InnoDB 락을 이해한다는 것은 락 종류를 외우는 일이 아니라, **“이 문장이 어떤 인덱스를 스캔하고, 그 결과 무엇을 잠그는가”를 예측하는 일**입니다. 이 글의 내용을 세 문장으로 줄이면 이렇습니다.

- 잠그는 것은 행이 아니라 **인덱스 레코드와 그 앞의 갭**입니다. 인덱스가 없으면 테이블 전체가 잠깁니다.
- 갭 락은 **삽입만 막고 서로 공존**합니다. 그래서 “없는 행을 먼저 잠그고 나중에 넣는” 코드가 교착을 만듭니다.
- 교착과 타임아웃은 정상적인 현상입니다. **재시도 단위와 트랜잭션 경계**를 먼저 정하고, 그다음에 락 범위를 좁히세요.

우선순위는 이렇게 잡으면 됩니다. 먼저 `innodb_print_all_deadlocks`를 켜서 실제 교착을 모으고, `data_lock_waits`로 대기 사슬을 확인하고, `WHERE` 절의 인덱스를 점검하고, 그래도 반복되면 격리 수준과 잠금 순서를 손대세요. 락 대기가 길다면 `NOWAIT`·`SKIP LOCKED`·짧은 타임아웃으로 기다리지 않는 설계를 검토하세요.

### 점검 목록

- [ ] `WHERE`에 쓴 컬럼에 인덱스가 있는가. `EXPLAIN`의 `type`이 `ALL`이 아닌가.
- [ ] 유니크 인덱스 등치 조건인가, 아니면 범위·비유니크·다중 컬럼 일부인가.
- [ ] 트랜잭션이 여러 행을 잠글 때 항상 같은 순서인가.
- [ ] “읽고 나서 갱신”하는 경로에 `FOR SHARE`를 쓰고 있지 않은가.
- [ ] 없는 행을 먼저 잠그고 나중에 삽입하는 코드가 있는가.
- [ ] 1205를 잡은 뒤 `COMMIT`하고 있지 않은가.
- [ ] 재시도가 트랜잭션 전체를 다시 실행하는가. 외부 호출이 트랜잭션 안에 있는가.
- [ ] `innodb_print_all_deadlocks`가 켜져 있는가.

관련해서 [Spring @Transactional 실무 함정](/posts/spring-transactional-pitfalls/), [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/), [멱등성 키 설계](/posts/idempotency-key-design/), [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/), [분산 락 실무 설계](/posts/distributed-lock-design/), [무중단 스키마 마이그레이션](/posts/zero-downtime-schema-migration/)을 같이 보면 락이 만드는 장애의 나머지 절반이 정리됩니다.
