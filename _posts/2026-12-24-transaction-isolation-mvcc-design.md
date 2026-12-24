---
layout: post
title: "트랜잭션 격리 수준과 MVCC 실무 설계 — Lost Update·Write Skew부터 PostgreSQL SSI, MySQL InnoDB까지"
summary: "PostgreSQL·MySQL InnoDB 격리 수준의 차이, Lost Update·Write Skew 재현, SSI와 SIReadLock·subxid 64개 함정, Consistent vs Current Read, 40001 재시도까지 정리합니다."
image: /img/og/transaction-isolation-mvcc-design.png
image_alt: "트랜잭션 격리 수준과 MVCC 실무 설계 — Lost Update·Write Skew부터 PostgreSQL SSI, MySQL InnoDB까지"
category: 개발
lang: ko
ref: transaction-isolation-mvcc-design
---

<dl class="facts">
  <div><dt>PG 기본</dt><dd class="long">RC</dd></div>
  <div><dt>MySQL 기본</dt><dd class="long">RR</dd></div>
  <div><dt>subxid 캐시</dt><dd class="long">64</dd></div>
  <div><dt>재시도 코드</dt><dd class="long">40001</dd></div>
</dl>

"트랜잭션 격리 수준을 올리면 안전하다"는 말은 절반만 맞습니다. PostgreSQL의 기본 `READ COMMITTED`와 MySQL InnoDB의 기본 `REPEATABLE READ`는 같은 이름의 레벨이어도 내부 동작이 다르고, `REPEATABLE READ`를 써도 **Write Skew** 같은 직렬화 이상 현상은 막지 못합니다. 반대로 `SERIALIZABLE`을 켜면 안전해지는 대신 애플리케이션이 `40001`(`serialization_failure`)을 받고 **트랜잭션 전체를 다시 시도**하는 구조를 갖춰야 합니다.

2026년 12월 기준으로 기준 문서는 세 가지입니다. 격리 수준의 정의와 SSI 동작은 **PostgreSQL 19 공식 문서 13.2 Transaction Isolation**과 **13.5 Serialization Failure Handling**, MVCC 내부와 서브트랜잭션은 **67.3 Subtransactions**, InnoDB의 격리 수준과 읽기 방식은 **MySQL 8.4 Reference Manual 17.7.2**가 기준입니다. 이 문서들의 문장을 그대로 옮기면 마이그레이션 때 상상을 초월하는 함정을 만납니다. 예를 들어 MySQL `REPEATABLE READ`에서 `SELECT COUNT(*)`가 0건이었는데 바로 다음 `DELETE`가 다른 트랜잭션이 막 커밋한 여러 행을 지웁니다. PostgreSQL `SERIALIZABLE`은 블로킹 없이 숨은 predicate lock(`SIReadLock`)을 남기고, `SAVEPOINT`를 반복하면 백엔드당 64개를 넘는 `subxid`가 `pg_subtrans` 디스크 조회로 이어집니다.

이 글은 운영에 올리기 전에 정해야 할 설계를 여섯 갈래로 다룹니다.

1. SQL 표준 4단계와 PostgreSQL·InnoDB의 실제 구현 차이
2. Dirty Read·Non-Repeatable Read·Phantom·Lost Update·Write Skew와 방어 선택
3. PostgreSQL MVCC 내부(스냅샷·Hint Bit·subxid 64개)와 SSI(`SIReadLock`)
4. MySQL InnoDB의 Consistent Read vs Current Read, Gap Lock과 SERIALIZABLE
5. 격리 수준 선택 전략과 Spring `@Transactional` + `40001` 재시도 패턴
6. 운영 진단·모니터링·장애 대응과 체크리스트 12항목

## 1. SQL 표준과 실제 엔진의 차이

### 1.1 표준은 네 단계, 엔진은 구현이 다르다

SQL 표준은 네 가지 격리 수준을 이상 현상의 허용 여부로 정의합니다. PostgreSQL 문서 13.2는 이상 현상을 네 개로 정리합니다. **Dirty Read**는 아직 커밋되지 않은 다른 트랜잭션이 쓴 데이터를 읽는 것, **Non-Repeatable Read**는 다시 읽은 값이 다른 트랜잭션의 커밋으로 바뀐 것, **Phantom Read**는 같은 조건의 쿼리 결과 집합이 바뀐 것, **Serialization Anomaly**는 커밋된 트랜잭션 묶음의 결과가 어떤 직렬 실행 순서로도 설명되지 않는 것입니다.

PostgreSQL은 요청으로는 표준 4단계를 모두 받지만 내부적으로는 **3단계**만 구현합니다. `READ UNCOMMITTED`를 요청해도 `READ COMMITTED`처럼 동작합니다. MVCC 구조에서 유일하게 합리적인 매핑이기 때문입니다. 또한 PostgreSQL의 `REPEATABLE READ`는 Dirty Read·Non-Repeatable Read뿐 아니라 **Phantom Read도 허용하지 않습니다**. 표준은 최소 보장만 정하므로 더 강한 보장은 허용됩니다. 대신 `Repeatable Read`에서는 Serialization Anomaly가 가능합니다.

MySQL InnoDB는 표준 4단계를 모두 제공하고 기본값이 **`REPEATABLE READ`**입니다. `READ COMMITTED`에서는 문장마다 새 스냅샷을 읽고 갭 락(Gap Lock)이 꺼지며, 유일하게 행 기반 바이너리 로그만 지원합니다(`binlog_format=MIXED`면 서버가 자동으로 ROW로 바꿉니다). `SERIALIZABLE`은 `REPEATABLE READ`에 가깝지만, `autocommit`이 꺼져 있으면 일반 `SELECT`를 암묵적으로 `SELECT ... FOR SHARE`로 바꿔 읽기까지 잠급니다.

| 격리 수준 | PostgreSQL 동작 | MySQL InnoDB 동작 |
|---|---|---|
| READ UNCOMMITTED | RC로 동작 (Dirty Read 불가) | Dirty Read 가능, 나머지는 RC와 동일 |
| READ COMMITTED | 기본값 · 문장마다 새 스냅샷 | 문장마다 새 스냅샷 · 갭 락 비활성 |
| REPEATABLE READ | 스냅샷 고정 · Phantom 불가 · 이상 현상 가능 | 기본값 · 첫 읽기 스냅샷 · 잠금 읽기는 최신 |
| SERIALIZABLE | SSI · 무블로킹 · `40001` 중단 | 일반 SELECT를 `FOR SHARE`로 잠금 · 블로킹/데드락 |

한 가지 공통 주의점이 있습니다. PostgreSQL 문서는 시퀀스(sequence) 값이 트랜잭션과 무관하게 즉시 보이고 롤백되지 않는다고 명시합니다. 시퀀스는 식별자 발급용이지 "롤백 가능한 카운터"가 아닙니다. [분산 ID 생성 실무 설계](/posts/distributed-id-uuidv7-tsid-snowflake-design/)에서 다룬 UUIDv7·TSID처럼 충돌 없는 ID를 만드는 데만 쓰고, 업무 카운터는 일반 행과 잠금으로 다뤄야 합니다.

### 1.2 MVCC의 핵심: 읽기는 막지 않고, 쓰기는 새 버전을 만든다

두 엔진 모두 MVCC(다중 버전 동시성 제어)를 씁니다. 행을 제자리에서 고치는 대신 새 버전을 만들고, 각 버전에 **언제 누가 만들었고 언제 지웠는지**(PostgreSQL은 `xmin`/`xmax` 트랜잭션 ID, InnoDB는 `DB_TRX_ID`와 undo 로그)를 남깁니다. `SELECT`는 자기 스냅샷 시점에 보이는 버전을 고르고, 그동안 다른 트랜잭션이 같은 행을 고쳐도 읽기를 막지 않습니다. 이 장점의 대가는 두 가지입니다.

- **오래된 버전 청소**: `VACUUM`이 필요합니다. [PostgreSQL VACUUM과 Autovacuum 실무 튜닝](/posts/postgresql-vacuum-autovacuum-tuning/)에서 다룬 `xmin` horizon과 dead tuple 정리가 밀리면 bloat와 wraparound가 옵니다. InnoDB는 undo 로그와 purge 스레드가 같은 일을 합니다.
- **스냅샷의 착시**: "트랜잭션 동안 같은 데이터를 본다"는 것은 **읽기**에 대한 약속이고, 그 스냅샷이 직렬 실행 가능성을 보장하지는 않습니다. 그 간극을 메우는 것이 잠금(락), 원자적 UPDATE, 제약, 그리고 PostgreSQL의 SSI입니다.

## 2. 핵심 이상 현상과 재현

### 2.1 다섯 가지 이상 현상

격리 수준을 고를 때 실제로 문제가 되는 것은 다섯 가지입니다. 앞의 셋은 표준 용어이고, 뒤의 둘은 스냅샷 격리(PostgreSQL `REPEATABLE READ`, MySQL InnoDB 기본값)에서도 발생하는 현상입니다.

| 이상 현상 | 내용 | 주로 발생하는 곳 | 대표 방어 |
|---|---|---|---|
| Dirty Read | 커밋 안 된 값을 읽음 | `READ UNCOMMITTED` (InnoDB) | 격리 수준 하향 금지 |
| Non-Repeatable Read | 같은 행을 다시 읽으면 값이 다름 | `READ COMMITTED` | 스냅샷 격리, 단일 문장화 |
| Phantom Read | 같은 조건 결과 집합이 바뀜 | `READ COMMITTED` (InnoDB) | 스냅샷, Next-Key Lock, Materialize |
| Lost Update | 두 트랜잭션의 갱신 하나가 덮임 | 읽고-고쳐-쓰는 애플리케이션 코드 | 원자적 UPDATE, 행 잠금, 낙관적 버전 |
| Write Skew | 서로 다른 행을 고치는데 조건이 함께 깨짐 | 스냅샷 격리 전반 | SERIALIZABLE, 교차 행 잠금, 제약 |

### 2.2 Non-Repeatable Read와 Phantom — 스냅샷의 범위

PostgreSQL `READ COMMITTED`에서 `SELECT`는 **쿼리가 시작된 시점**의 스냅샷으로 데이터베이스를 봅니다. 두 개의 `SELECT` 사이에 다른 트랜잭션이 커밋되면 두 결과가 달라질 수 있습니다. 반면 `REPEATABLE READ`는 **트랜잭션의 첫 비(非)트랜잭션 제어 문장 시작 시점** 스냅샷을 씁니다. 그래서 같은 트랜잭션의 연속 `SELECT`는 같은 데이터를 봅니다.

MySQL InnoDB `REPEATABLE READ`의 기준점은 조금 다릅니다. 일관된 읽기(Consistent Nonlocking Read)는 **트랜잭션의 첫 번째 그러한 `SELECT`**가 만든 스냅샷을 씁니다. `BEGIN`이 아니라 첫 `SELECT` 시점입니다. `START TRANSACTION WITH CONSISTENT SNAPSHOT`을 쓰면 시작 시점에 스냅샷을 고정합니다. `READ COMMITTED`는 일관된 읽기마다 자기 스냅샷을 새로 설정합니다.

Phantom Read는 InnoDB `REPEATABLE READ`에서도 잠금 읽기와 DML에는 나타나지 않습니다. 유니크 인덱스 등치 조건이 아닌 범위 검색은 **Next-Key Lock**(레코드 락 + 갭 락)으로 범위를 잠가 다른 세션의 삽입을 막기 때문입니다. 반대로 `READ COMMITTED`는 갭 락을 외래키·중복키 검사에만 쓰므로 범위 검색 중 다른 세션이 끼어들어 phantom이 생길 수 있습니다. 락 구조 자체는 [MySQL InnoDB 락과 데드락 실무](/posts/mysql-innodb-locks-and-deadlocks/)에서 자세히 다뤘습니다.

### 2.3 Lost Update — 읽고 계산해서 덮어쓰기

가장 흔한 사고는 애플리케이션에서 읽고 계산해서 절대값으로 덮어쓰는 코드입니다.

```sql
-- 트랜잭션 A                            -- 트랜잭션 B
SELECT balance FROM accounts WHERE id = 1;  -- 100,000
                                           SELECT balance FROM accounts WHERE id = 1; -- 100,000
UPDATE accounts SET balance = 90000
  WHERE id = 1;
                                           UPDATE accounts SET balance = 80000
                                             WHERE id = 1;  -- A의 출금이 사라짐
COMMIT;
                                           COMMIT;
```

두 엔진의 반응이 다릅니다. **PostgreSQL `REPEATABLE READ`**에서 A가 먼저 커밋하면, B의 `UPDATE`는 자신이 시작할 때 없던 새 버전을 만났으므로 `could not serialize access due to concurrent update`(`40001`)로 **B를 롤백**합니다. 같은 `REPEATABLE READ`라도 **MySQL InnoDB**는 `UPDATE`가 최신 커밋 버전을 현재 읽기(Current Read)로 읽어 잠그고 80,000으로 덮어써 B도 성공합니다. 즉 MySQL의 스냅샷 격리는 Lost Update를 조용히 허용합니다.

방어는 격리 수준에 기대지 않고 **쓰기 자체를 원자적으로** 만듭니다.

```sql
-- 1. 원자적 UPDATE: 조건과 변경을 한 문장으로 (가장 단순·강력)
UPDATE accounts
SET balance = balance - :amount
WHERE id = :id AND balance >= :amount;
-- 영향 행 수 0이면 잔액 부족

-- 2. 행 잠금 후 계산: 교차 트랜잭션까지 직렬화
SELECT balance FROM accounts WHERE id = :id FOR UPDATE;
-- 읽고 검증한 뒤 UPDATE

-- 3. 낙관적 버전: 충돌 시 0행 갱신 → 애플리케이션이 재시도/409
UPDATE accounts
SET balance = :new_balance, version = version + 1
WHERE id = :id AND version = :expected_version;
```

이중 원장이나 계좌 이체처럼 두 행 이상의 합(차변=대변)을 지켜야 하면 원자적 UPDATE 하나로 끝나지 않습니다. 그때는 트랜잭션 설계와 멱등성·정합성 검증을 함께 봐야 하며, [복식부기 원장과 결제 실무 설계](/posts/double-entry-ledger-payment-design/)와 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)가 이어지는 글입니다. MySQL이면 `UPDATE ... WHERE balance >= :amount`가 현재 읽기로 행을 잠그므로 원자적 UPDATE 자체는 안전합니다.

### 2.4 Write Skew — 서로 다른 행을 고치는데 조건이 깨진다

Write Skew는 두 트랜잭션이 **겹치는 행 집합을 읽고, 서로 다른 행을 쓴 뒤**, 각자 자기가 쓴 행만 확인하면 문제없다고 판단하는 경우입니다. PostgreSQL 문서 13.2.3의 고전 예시(합계를 읽고 다른 분류에 행을 삽입)와 같은 구조로, 당직 시스템에서 흔히 생깁니다. "당직자는 최소 2명"이라는 규칙 아래, 의사 A와 B가 동시에 자신의 당직을 내려놓는 상황입니다.

```sql
-- PostgreSQL REPEATABLE READ (MySQL InnoDB REPEATABLE READ도 동일하게 통과)
-- 트랜잭션 A                               -- 트랜잭션 B
BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT count(*) FROM on_call
  WHERE on_call = true;  -- 2
                                           BEGIN ISOLATION LEVEL REPEATABLE READ;
                                           SELECT count(*) FROM on_call
                                             WHERE on_call = true;  -- 2
UPDATE on_call SET on_call = false
  WHERE id = 'A';
                                           UPDATE on_call SET on_call = false
                                             WHERE id = 'B';
COMMIT;  -- 성공
                                           COMMIT;  -- 성공 → 당직자 0명
```

```mermaid
sequenceDiagram
  participant A as 의사 A 트랜잭션
  participant B as 의사 B 트랜잭션
  participant DB as on_call 테이블
  A->>DB: SELECT count(*) WHERE on_call = true
  DB-->>A: 2명
  B->>DB: SELECT count(*) WHERE on_call = true
  DB-->>B: 2명
  A->>DB: UPDATE on_call SET on_call = false WHERE id = A
  B->>DB: UPDATE on_call SET on_call = false WHERE id = B
  A->>DB: COMMIT 성공
  B->>DB: COMMIT 성공
  Note over A,B: 당직자 0명 · 불변식 위반
```

두 트랜잭션이 쓰는 행이 서로 달라 행 잠금이 충돌하지 않고, 읽기는 스냅샷이라 상대의 커밋을 보지 못했습니다. PostgreSQL 문서 13.2.2는 이 구간을 이렇게 경고합니다. `REPEATABLE READ`의 일관된 뷰는 "동시 트랜잭션의 어떤 직렬 실행과도 일치하지 않을 수 있으며", 이 수준에서 업무 규칙을 강제하는 트랜잭션은 **명시적 잠금 없이는 제대로 동작하지 않는다**는 것입니다.

방어 수단은 네 가지입니다.

1. **교차하는 행을 먼저 잠근다**: `SELECT ... FROM on_call WHERE on_call = true FOR UPDATE`. 두 트랜잭션 모두 같은 행에 잠금을 걸므로 한쪽이 기다리고, 커밋 뒤 상대가 바뀐 값을 봅니다. PostgreSQL RR에서는 대기 후 `40001`, MySQL RR에서는 잠금이 풀리면 최신 행을 다시 읽어 조건을 재평가합니다. 조건이 **없는 행**에 대한 것(예: "해당 시간대에 예약이 없어야 한다")이면 갭 락이나 별도 상위 행(스케줄·슬롯 행)을 만들어 잠가야 합니다.
2. **PostgreSQL `SERIALIZABLE`(SSI)**: 잠금 없이 읽기/쓰기 의존성을 추적해 위험한 조합을 `40001`로 중단합니다.
3. **제약·유일성으로 불변식을 데이터에 박는다**: 합계가 0 이상이어야 한다면 `CHECK`, 중복이 없어야 한다면 유니크 제약, 항목별 잠금·카운터 행을 둡니다.
4. **직렬화 지점(advisory lock·분산 락)**: 같은 불변식을 건드리는 작업끼리 같은 키로 잠급니다. [분산 락 실무 설계](/posts/distributed-lock-design/)의 `pg_advisory_xact_lock`·Redis 락은 DB를 넘어서는 구간을 묶을 때 유용하지만, DB 내부 불변식에는 트랜잭션 내 잠금이 더 저렴합니다.

### 2.5 어떤 방어를 고를지

```mermaid
flowchart TB
  Q0["동시성 문제가 보이나?"] --> Q1{"같은 행을<br/>읽고 고쳐 쓰나?"}
  Q1 -->|"예"| A1["원자적 UPDATE<br/>행 잠금 · 낙관적 버전"]
  Q1 -->|"아니오"| Q2{"여러 행의 합계·개수<br/>불변식을 지켜야 하나?"}
  Q2 -->|"예 · Write Skew"| Q3{"교차하는 행을<br/>먼저 잠글 수 있나?"}
  Q3 -->|"예"| A2["SELECT FOR UPDATE<br/>잠금 순서 통일"]
  Q3 -->|"아니오"| A3["PostgreSQL SERIALIZABLE<br/>제약 · 직렬화 지점"]
  Q2 -->|"아니오 · 스냅샷 일관성"| A4["REPEATABLE READ<br/>읽기 전용 트랜잭션"]
```

판단 기준은 단순합니다. **같은 행**의 갱신이면 잠금이나 원자적 문장이 가장 싸고, **여러 행에 걸친 불변식**이면 SSI나 제약·직렬화 지점이 필요합니다. "격리 수준을 하나 올리면 다 해결된다"는 접근은 MySQL에서는 블로킹과 데드락을 부르고, PostgreSQL에서는 지금 다루는 `40001` 재시도를 빠뜨리게 만듭니다.

## 3. PostgreSQL MVCC 내부와 SSI

### 3.1 스냅샷과 튜플 헤더 — `xmin`, `xmax`, Hint Bit

PostgreSQL의 모든 행 버전은 힙 튜플 헤더에 `xmin`(이 버전을 만든 트랜잭션 ID)과 `xmax`(이 버전을 삭제·갱신한 트랜잭션 ID, 아직 없으면 0)를 가집니다. `UPDATE`는 제자리 수정이 아니라 **새 튜플 버전**을 만들고 옛 버전의 `xmax`에 자기 xid를 적습니다. `DELETE`는 `xmax`만 적습니다.

스냅샷(snapshot)은 `xmin`(이 시점에 진행 중인 가장 오래된 xid), `xmax`(아직 발급되지 않은 첫 xid), `xip`(진행 중인 xid 목록)으로 구성됩니다. 백엔드는 공유 메모리의 `ProcArray`에서 활동 중인 트랜잭션을 읽어 스냅샷을 만들고, `xmax`의 상한은 `latestCompletedXid + 1`로 잡습니다. 어떤 버전이 보이는지는 이 스냅샷과 튜플의 `xmin`/`xmax`를 비교해 정합니다.

여기서 성능과 직결되는 것이 **Hint Bit**입니다. 튜플의 생성·삭제 트랜잭션이커밋됐는지 확인하려면 `pg_xact`(CLOG)를 봐야 하는데, 매 읽기마다 그럽니다. PostgreSQL은 한 번 확인한 결과를 튜플 헤더의 4개 비트에 남깁니다. `HEAP_XMIN_COMMITTED`·`HEAP_XMIN_INVALID`·`HEAP_XMAX_COMMITTED`·`HEAP_XMAX_INVALID`가 그것입니다. 이후 읽기는 이 비트만 보면 됩니다. Hint Bit를 세우는 것은 페이지를 수정하는 일이므로 WAL과 버퍼 dirty를 유발합니다. 읽기 전용 replica에서도 첫 읽기가 Hint Bit를 세우려면 페이지 수정이 필요해 `hot_standby` 충돌이 생기는 이유가 여기 있습니다.

MVCC의 나머지 절반은 청소입니다. 어떤 버전도 볼 수 없는 시점이 지나야 `VACUUM`이 dead tuple을 정리하고 인덱스를 정리합니다. 긴 트랜잭션이 `xmin` horizon을 붙잡으면 청소가 밀립니다. 그래서 `idle_in_transaction_session_timeout`과 짧은 트랜잭션이 격리 수준만큼이나 중요합니다(자세한 튜닝은 [PostgreSQL VACUUM과 Autovacuum 실무 튜닝](/posts/postgresql-vacuum-autovacuum-tuning/)).

### 3.2 서브트랜잭션과 subxid 64개 함정

PostgreSQL 문서 67.3은 서브트랜잭션을 이렇게 설명합니다. `SAVEPOINT`로 명시적으로 시작할 수 있고, **PL/pgSQL의 `EXCEPTION` 절**이나 PL/Python·PL/Tcl도 서브트랜잭션을 만듭니다. 서브트랜잭션에 실제 트랜잭션 ID가 부여되면 `subxid`라고 부르고, 쓰기를 시도하는 순간 부여되며 부모 트랜잭션들까지 xid를 받습니다. 부모-자식 관계는 `pg_subtrans` 디렉터리에 기록됩니다.

문서의 핵심 문장은 이것입니다. **"각 백엔드는 최대 64개의 열린 subxid를 공유 메모리에 캐시하며, 그 이후에는 `pg_subtrans`의 subxid 엔트리를 추가 조회하느라 저장소 I/O 오버헤드가 크게 증가합니다."** 트랜잭션이 열어 둔(롤백·해제하지 않은) 서브트랜잭션이 많을수록 트랜잭션 관리 오버헤드가 커집니다.

실무에서 이 함정은 세 곳에서 나타납니다.

- **PL/pgSQL `BEGIN ... EXCEPTION ... END` 블록을 루프 안에서 반복**: 반복마다 서브트랜잭션이 생깁니다. 대량 적재·백필에서 "행마다 예외 처리"를 넣으면 한 트랜잭션에 수천 개의 서브트랜잭션이 열릴 수 있습니다. 가능하면 집합 단위로 처리하거나 배치를 나눕니다.
- **`SAVEPOINT`를 걸고 `RELEASE SAVEPOINT`를 하지 않음**: 중첩 `REQUIRED` 안에서 `NESTED` 전파(Spring `PROPAGATION_NESTED`)를 쓰거나 드라이버·ORM이 자동으로 거는 savepoint를 해제하지 않으면 열린 개수가 쌓입니다. Spring의 `@Transactional` 기본 `REQUIRED`는 savepoint를 쓰지 않고, 같은 트랜잭션에 참여합니다. 전파 동작은 [Spring @Transactional 실무 함정](/posts/spring-transactional-pitfalls/)에 정리해 두었습니다.
- **서브트랜잭션 xid 소진과 스냅샷 비용**: subxid도 xid 공간을 쓰고, 스냅샷의 진행 중 목록 관리 비용을 키웁니다. 트랜잭션 하나를 지나치게 길게 끌지 말고, 오류 처리는 블록 밖으로 빼서 트랜잭션을 짧게 롤백·재시도하는 편이 낫습니다.

### 3.3 Serializable Snapshot Isolation(SSI)

PostgreSQL의 `SERIALIZABLE`은 9.1부터 **SSI(Serializable Snapshot Isolation)**입니다. 문서 13.2.3은 "`REPEATABLE READ`와 정확히 같게 동작하되, 동시에 실행된 트랜잭션들의 결과가 직렬 실행과 일치하지 못하게 할 조건을 감시한다"고 설명합니다. 이 감시는 `REPEATABLE READ`에 있는 것 이상의 **블로킹을 만들지 않지만**, 감시 비용이 있고, 직렬화 이상을 일으킬 조건이 감지되면 `40001`을 냅니다.

SSI의 도구는 **predicate lock**입니다. PostgreSQL은 실제로 접근한 데이터에 기반해 잠금을 남기고, `pg_locks` 뷰에서 `mode = 'SIReadLock'`으로 보입니다. 이 잠금은 다른 트랜잭션을 막지 않으므로 교착의 원인이 되지 않습니다. 대신 읽기/쓰기 의존성을 기록합니다. T1이 어떤 데이터를 읽었고 T2가 그 데이터를 나중에 쓰면 `T1 --rw--> T2` 엣지가 생깁니다. rw 엣지 두 개가 이어지는 **위험 구조(dangerous structure)** `T1 --rw--> T2 --rw--> T3`에서 T3가 먼저 커밋하면, SSI는 직렬 순서가 없다고 판단해 관련 트랜잭션을 `40001`로 중단합니다.

```mermaid
flowchart TD
  T1["T1 · SELECT count = 2<br/>스냅샷 읽기"] --> R1["rw 엣지 ①<br/>T2가 T1이 읽은 행을 UPDATE"]
  T2["T2 · SELECT count = 2<br/>스냅샷 읽기"] --> R2["rw 엣지 ②<br/>T1이 T2가 읽은 행을 UPDATE"]
  R1 --> D["rw 엣지 두 개가 이어지는<br/>위험 구조 · pivot은 T1 또는 T2"]
  R2 --> D
  D --> E["pivot보다 먼저 커밋하면<br/>다른 쪽 COMMIT 시 40001"]
```

#### 3.3.1 `SIReadLock`의 승격과 파라미터

predicate lock은 처음에는 가능한 한 잘게 잡히지만, 메모리를 무한정 쓸 수 없으므로 거친 단위로 **승격(promotion)**됩니다. 튜플 잠금 여러 개 → 페이지 잠금 → 릴레이션 전체 잠금 순서입니다. 기본값은 PostgreSQL 19 문서 19.12 Lock Management에서 확인합니다.

| 파라미터 | 기본값 | 의미 |
|---|---|---|
| `max_pred_locks_per_transaction` | 64 | 공유 predicate lock 테이블의 프로세스당 객체 수 |
| `max_pred_locks_per_page` | 2 | 한 페이지에서 predicate lock 가능한 행 수, 넘으면 페이지로 승격 |
| `max_pred_locks_per_relation` | -2 | 음수면 `max_pred_locks_per_transaction / 2` = 32, 넘으면 릴레이션으로 승격 |

이 값이 작아서 승격이 잦아지면 **false positive `40001`**이 늘어납니다. 특히 문서는 **"Sequential Scan은 항상 릴레이션 단위 predicate lock을 유발한다"**고 명시합니다. 작은 조건의 `SELECT`가 풀 스캔으로 돌면 테이블 전체에 predicate lock이 걸리고, 조금이라도 겹치는 동시 쓰기가 모두 직렬화 충돌로 보입니다. 그래서 SSI를 쓰는 테이블에서는 [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/)처럼 인덱스 스캔을 유도하고, 필요하면 `max_pred_locks_per_transaction`·`max_pred_locks_per_relation`·`max_pred_locks_per_page`를 올립니다. `random_page_cost`를 낮춰 인덱스 스캔을 선호하게 만드는 것도 문서가 권하는 방법입니다.

`pg_locks`에서 확인하는 방법은 간단합니다.

```sql
-- 현재 걸린 predicate lock(SIReadLock)과 대상
SELECT pid, locktype, mode, relation::regclass AS rel, page, tuple, granted
FROM pg_locks
WHERE mode = 'SIReadLock';

-- 직렬화 트랜잭션에서 오래 붙잡고 있는 스냅샷·xmin
SELECT pid, state, now() - xact_start AS xact_age,
       backend_xid, backend_xmin, left(query, 60) AS query
FROM pg_stat_activity
WHERE xact_start IS NOT NULL
ORDER BY xact_start
LIMIT 20;
```

#### 3.3.2 SSI의 세부 규칙과 23505 예외

- **읽기 전용 트랜잭션**: 문서는 가능한 한 `READ ONLY`로 선언하라고 권합니다. 읽기 전용 트랜잭션은 대개 시작 시점에 자신이 충돌할 수 없다는 것을 판단해 predicate lock을 아예 잡지 않거나 커밋 전에 해제합니다. `SERIALIZABLE READ ONLY DEFERRABLE`은 안전한 스냅샷을 얻을 수 있을 때까지 **기다리는** 유일한 경우입니다(Serializable이지만 블로킹). SSI에서 유일하게 블로킹이 일어나는 지점입니다.
- **SIReadLock은 커밋 후에도 남는다**: 문서는 "SIRead 잠금은 겹치는 읽기-쓰기 트랜잭션이 끝날 때까지 커밋 이후에도 유지돼야 하는 경우가 많다"고 설명합니다. 그래서 오래된 트랜잭션이 predicate lock 테이블을 붙잡습니다.
- **유니크 제약 위반(`23505`) 예외**: 문서는 "키가 없는지 명시적으로 확인한 뒤 삽입해도, 겹치는 Serializable 트랜잭션과의 충돌로 유니크 제약 위반이 날 수 있다"고 명시합니다. 이는 직렬화 실패의 일종이지만 서버가 읽기-쓰기 연결을 보지 못해 `40001` 대신 `23505`로 보고되는 것입니다. 나머지 SSI에서도 `SELECT ... FOR UPDATE`와 명시적 잠금이 필요 없어지는 것은 아닙니다. 문서는 더 이상 필요 없는 명시적 잠금은 제거하라고 권하지만, `FOR UPDATE`가 필요한 애플리케이션 로직은 그대로 둡니다.

```sql
BEGIN ISOLATION LEVEL SERIALIZABLE;

SELECT count(*) FROM on_call WHERE on_call = true;  -- 2

UPDATE on_call SET on_call = false WHERE id = 'A';

COMMIT;
-- 경쟁 트랜잭션이 먼저 커밋했다면
-- ERROR: could not serialize access due to read/write dependencies among transactions
-- SQLSTATE 40001 · Detail: Reason code: Canceled on identification as a pivot, during commit attempt.
-- Hint: The transaction might succeed if retried.
```

## 4. MySQL InnoDB의 격리 수준과 읽기 함정

### 4.1 Consistent Read와 Current Read

MySQL 8.4 문서 17.7.2.3이 정리하는 핵심은 InnoDB의 `READ COMMITTED`·`REPEATABLE READ`에서 일반 `SELECT`는 **잠금 없는 일관된 읽기(Consistent Nonlocking Read)**이고, `UPDATE`·`DELETE`·잠금 읽기(`SELECT ... FOR UPDATE`, `SELECT ... FOR SHARE`)는 **최신 커밋 상태를 읽는 현재 읽기(Current Read)**라는 점입니다. 같은 트랜잭션 안에서도 일반 `SELECT`와 `UPDATE`가 서로 다른 시점의 데이터를 봅니다.

문서는 이를 "일관된 읽기와 잠금 문장을 한 `REPEATABLE READ` 트랜잭션에서 섞는 것은 권장하지 않는다"고 적습니다. 대표적인 재현 예시가 이것입니다.

```sql
-- REPEATABLE READ (InnoDB 기본값)
SELECT COUNT(c1) FROM t1 WHERE c1 = 'xyz';  -- 0건: 스냅샷에는 없다
DELETE FROM t1 WHERE c1 = 'xyz';            -- 다른 트랜잭션이 막 커밋한 여러 행을 삭제!
```

일반 `SELECT`는 첫 읽기 시점의 스냅샷을 보여 0건이지만, `DELETE`는 최신 커밋 버전을 읽어 조건에 맞는 행을 찾아 지웁니다. 삭제·수정된 결과는 그 트랜잭션에 즉시 보이게 됩니다. 이 함정은 `SELECT`로 존재를 확인한 뒤 `DELETE`·`UPDATE`하는 코드에서 "확인한 것과 다른 행이 바뀌는" 형태로 드러납니다.

### 4.2 잠금 읽기와 갭 락 — `REPEATABLE READ` vs `READ COMMITTED`

InnoDB `REPEATABLE READ`에서 잠금 읽기·`UPDATE`·`DELETE`는 검색 조건에 따라 락이 다릅니다.

- **유니크 인덱스 + 유니크 등치 조건**: 찾은 인덱스 레코드 하나만 잠그고 앞의 갭은 잠그지 않습니다.
- **그 외 조건(범위, 비유니크 인덱스, 인덱스 없음)**: 스캔한 인덱스 범위에 갭 락·Next-Key Lock을 걸어 다른 세션의 삽입을 막습니다. 이 때문에 `REPEATABLE READ`에서 Phantom이 잠금 읽기 기준으로 막힙니다.
- **인덱스가 전혀 없으면**: 풀 스캔한 모든 레코드가 잠깁니다.

`READ COMMITTED`는 문장마다 새 스냅샷을 쓰고 **갭 락을 끕니다**. 외래키 제약 검사와 중복키 검사에만 갭 락을 씁니다. 그 결과 phantom은 생길 수 있지만, 락 경합과 데드락이 줄어듭니다. 문서가 정리한 차이는 표로 정리됩니다.

| 항목 | REPEATABLE READ (기본) | READ COMMITTED |
|---|---|---|
| 일관된 읽기 스냅샷 | 첫 일관된 읽기 시점 고정 | 문장마다 새 스냅샷 |
| 갭 락 | 범위 검색·비유니크에서 사용 | 외래키·중복키 검사 외 비활성 |
| Phantom | 잠금 읽기 기준 방지 | 발생 가능 |
| `UPDATE` 대상 외 행 | 스캔한 행의 락 유지(조건 불일치도) | 조건에 맞는 행만 잠그고 나머지는 즉시 해제 |
| 이미 잠긴 행에 대한 `UPDATE` | 대기 | semi-consistent read 후 필요하면 잠금 |
| 바이너리 로그 | STATEMENT 가능 | ROW 필수(`MIXED`는 자동 ROW) |

`semi-consistent read`는 `READ COMMITTED`의 `UPDATE`에서 이미 잠긴 행을 만났을 때, 잠금을 기다리지 않고 최신 커밋 버전을 먼저 읽어 `WHERE` 조건을 평가하는 동작입니다. 조건에 맞으면 그때 잠금을 얻고, 아니면 풀어 줍니다. 락 대기 감소에 도움이 되지만, "이미 잠긴 행"에만 해당한다는 점을 기억해야 합니다.

### 4.3 InnoDB `SERIALIZABLE`은 SSI가 아니다

MySQL 문서 17.7.2.1은 `SERIALIZABLE`을 "`REPEATABLE READ`와 비슷하지만 `autocommit`이 꺼져 있으면 모든 일반 `SELECT`를 암묵적으로 `SELECT ... FOR SHARE`로 바꾼다"고 설명합니다. `autocommit`이 켜져 있으면 `SELECT`가 자기 자체 트랜잭션이라 읽기 전용으로 직렬화될 수 있어 잠그지 않습니다.

이것은 PostgreSQL SSI와 **결정적으로 다른 접근**입니다. InnoDB는 읽기까지 공유 락을 걸어 블로킹으로 직렬화하고, PostgreSQL은 읽기를 막지 않는 대신 의존성을 추적해 `40001`로 중단합니다.

- **구현**: PostgreSQL은 SSI(스냅샷 + predicate lock 추적), InnoDB는 일반 `SELECT`를 `FOR SHARE`로 잠급니다.
- **읽기 블로킹**: PostgreSQL은 없음(`READ ONLY DEFERRABLE`만 예외), InnoDB는 읽는 행에 S 락을 걸어 있습니다.
- **실패 형태**: PostgreSQL은 `40001` serialization_failure, InnoDB는 락 대기 타임아웃 `1205`·데드락 `1213`입니다.
- **재시도 설계**: PostgreSQL은 `40001`·`40P01` 필수, InnoDB는 타임아웃·데드락 재시도와 잠금 순서 설계가 중심입니다. 읽기 많은 워크로드에서는 락 경합 때문에 불리합니다.

MySQL `SERIALIZABLE`은 XA 트랜잭션이나 동시성·데드락 문제를 진단할 때 쓰는 특수한 수준으로 문서가 소개합니다. 일반 서비스에서 MySQL에 Write Skew 방어가 필요하면 `SERIALIZABLE`보다 **교차 행의 `SELECT ... FOR UPDATE` 잠금 순서 통일**이나 **제약·카운터 행**이 현실적입니다.

### 4.4 잠금 읽기로 Write Skew 막기

MySQL InnoDB `REPEATABLE READ`에서 당직 예시를 막으려면 `SELECT`를 잠금 읽기로 바꿉니다.

```sql
START TRANSACTION;
SELECT count(*) FROM on_call WHERE on_call = true FOR UPDATE;  -- 두 행에 S 락
UPDATE on_call SET on_call = false WHERE id = 'A';
COMMIT;
```

두 트랜잭션이 같은 두 행에 `FOR SHARE`(=`FOR UPDATE`의 상호 배타) 락을 잡으려 하므로 한쪽이 기다립니다. 먼저 커밋한 쪽이 행을 바꾸면 두 번째 트랜잭션은 잠금이 풀린 뒤 최신 커밋 버전을 읽어 `count = 1`을 보고 스스로 중단할 수 있습니다. 단, `SELECT ... FOR UPDATE`가 **갭 락까지 포함**하므로 범위 조건과 인덱스 설계에 따라 데드락이 생길 수 있습니다. 잠금을 얻는 순서를 통일하고, 가능하면 `ON DUPLICATE KEY UPDATE`나 `FOR UPDATE SKIP LOCKED`(작업 큐)를 검토합니다. [MySQL InnoDB 락과 데드락 실무](/posts/mysql-innodb-locks-and-deadlocks/)의 `performance_schema.data_locks`·`data_lock_waits` 분석도 함께 보세요.

## 5. 격리 수준 선택 전략과 Spring @Transactional + 40001 재시도

### 5.1 업무 패턴별 선택 가이드

격리 수준은 전역 기본값으로 정하되, **불변식 단위로 예외**를 두는 것이 실무적입니다. 대부분의 OLTP는 `READ COMMITTED`나 `REPEATABLE READ`로 충분하고, 쓰기 경합이 있는 특정 트랜잭션만 잠금·SSI·제약으로 강하게 보호합니다.

| 업무 패턴 | 권장 방식 | 대가·주의 |
|---|---|---|
| 단일 행 잔액·재고 차감 | 원자적 UPDATE 또는 `FOR UPDATE` | 잠금 대기 · 조건 미충족 시 영향 행 0 확인 |
| 읽고-검증-쓰기 (같은 행) | 낙관적 버전(`WHERE version = :v`) | 충돌 시 재시도·409 응답 |
| 여러 행 합계·개수 불변식 (Write Skew) | PG: `SERIALIZABLE` + 재시도 / MySQL: 교차 행 잠금·제약 | `40001` 재시도, 데드락 |
| 긴 목록을 같은 시점으로 일관되게 조회 | PG: `REPEATABLE READ` / MySQL: `REPEATABLE READ` 첫 읽기 | 긴 스냅샷 → VACUUM·purge 지연 |
| 대량 분석·리포트 | 읽기 복제본 + `READ ONLY` 트랜잭션 | 복제 지연 |
| 교차 서비스 경계 트랜잭션 | 로컬 트랜잭션 + Outbox/Saga | 최종 일관성 |

한 가지 원칙은 격리 수준과 무관합니다. **트랜잭션을 짧게 유지**해야 합니다. PostgreSQL은 `idle_in_transaction_session_timeout`·`statement_timeout`·`lock_timeout`을, MySQL은 `innodb_lock_wait_timeout`·`wait_timeout`을 트랜잭션 길이에 맞게 설정합니다. 트랜잭션 안에서 외부 HTTP 호출을 하면 격리 수준이 아무리 높아도 락 대기 시간만 늘어납니다. [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)의 계층별 타임아웃 예산을 함께 적용하세요.

### 5.2 Spring `@Transactional`의 격리 수준 적용 규칙

Spring의 `@Transactional(isolation = ...)` 기본값은 `Isolation.DEFAULT`입니다(`@Transactional(isolation = Isolation.SERIALIZABLE)`처럼 명시). JDBC 드라이버에 아무것도 지정하지 않고 **데이터베이스 기본값**을 따르므로, 같은 코드가 PostgreSQL(`READ COMMITTED`)과 MySQL(`REPEATABLE READ`)에서 다르게 동작할 수 있습니다.

- **새 트랜잭션을 시작할 때만 적용됩니다**: `REQUIRED`(기본값)에서 이미 진행 중인 트랜잭션에 참여하면 그 트랜잭션의 격리 수준을 유지합니다. 격리 수준을 바꾸려면 `REQUIRES_NEW`로 새 트랜잭션을 시작해야 합니다.
- **`REQUIRES_NEW`의 부작용**: 바깥 트랜잭션의 커넥션을 두 개 잡고, 바깥이 롤백돼도 안쪽은 커밋됩니다. 커넥션 풀 고갈과 정합성 문제를 함께 봐야 합니다.
- **프록시 경계**: 같은 클래스 내부 호출(self-invocation)이나 `private` 메서드는 프록시를 타지 않아 격리 수준·전파가 무시됩니다. 자세한 함정은 [Spring @Transactional 실무 함정](/posts/spring-transactional-pitfalls/)에 있습니다.
- **MySQL과 PostgreSQL 혼용**: 테스트를 H2나 다른 DB로 돌리면 격리 수준의 동작 차이를 놓칩니다. PostgreSQL의 `40001` 동작은 MySQL 테스트에서 재현되지 않습니다.

```java
// SERIALIZABLE 트랜잭션은 트랜잭션 템플릿으로 명시하고, 재시도는 바깥에서 감쌉니다.
private final TransactionTemplate serializableTx;

public SerializableTxTemplate(PlatformTransactionManager txManager) {
    this.serializableTx = new TransactionTemplate(txManager);
    this.serializableTx.setIsolationLevel(TransactionDefinition.ISOLATION_SERIALIZABLE);
    this.serializableTx.setTimeout(5); // 초 · 락 대기를 제한
}

public Boolean takeOffCall(UUID doctorId) {
    return retry.execute(ctx ->
        serializableTx.execute(status -> {
            long onCall = jdbc.queryForObject(
                "SELECT count(*) FROM on_call WHERE on_call = true", Long.class);
            if (onCall <= 1) {
                return false; // 불변식 위반 → 커밋 전에 로직으로 중단
            }
            jdbc.update("UPDATE on_call SET on_call = false WHERE id = ?", doctorId);
            return true;
        })
    );
}
```

### 5.3 `40001` 재시도 패턴 — 경계, 예외 번역, 백오프

PostgreSQL 문서 13.5는 직렬화 실패 처리 원칙을 명확히 합니다.

- `REPEATABLE READ`와 `SERIALIZABLE` 모두 직렬화 오류를 낼 수 있고, SQLSTATE는 항상 **`40001`**입니다. 교착 오류 **`40P01`**도 재시도하는 것이 좋습니다.
- **트랜잭션 전체를 처음부터 다시 시도**해야 합니다. 어떤 SQL을 발행할지 결정하는 로직과 값 선택까지 포함합니다. PostgreSQL이 자동 재시도를 제공하지 않는 이유가 바로 이것입니다.
- 유니크 키 위반 `23505`, 배제 제약 위반 `23P01`은 직렬화 실패의 일종으로 날 수 있지만, 영구적인 오류일 수도 있으므로 무조건 재시도하지 말고 업무 맥락에서 판단합니다.
- 경합이 심하면 한 번에 성공하지 못하고 여러 번 시도해야 할 수 있습니다.

#### 5.3.1 예외가 어떤 타입으로 올라오는가

Spring Framework 6.2(Boot 4 기준)는 `JpaTransactionManager` + `HibernateJpaDialect`가 커밋·롤백 시점의 Hibernate 예외를 가능한 한 `DataAccessException` 하위 타입으로 번역합니다. 이전에는 JPA 커밋이 거절되면 `JpaSystemException: Unable to commit against JDBC Connection`이나 `TransactionSystemException`으로 올라와 `CannotAcquireLockException`으로 잡히지 않는 문제가 있었습니다(spring-framework #31274). 6.0.3부터 SQL 상태 `40001`은 `CannotAcquireLockException`(공통 상위 타입 `PessimisticLockingFailureException`)으로 분류되고, `CannotSerializeTransactionException`은 일관성 없는 JDBC 의미 때문에 deprecated입니다.

그래도 방어적으로 **예외 타입과 루트 원인의 SQLSTATE를 함께** 확인하는 것이 안전합니다. JDBC 직접 사용은 `SQLException`의 SQLSTATE, JPA는 루트 `SQLException`의 SQLSTATE, MySQL은 `errorCode` 1213(데드락)·1205(락 대기 타임아웃)까지 봅니다.

```java
static boolean isRetryable(Throwable ex) {
    for (Throwable t = ex; t != null; t = t.getCause()) {
        if (t instanceof CannotAcquireLockException
                || t instanceof PessimisticLockingFailureException
                || t instanceof CannotSerializeTransactionException) {
            return true;
        }
        if (t instanceof SQLException se) {
            String state = se.getSQLState();
            if ("40001".equals(state) || "40P01".equals(state)) {
                return true;
            }
            if (se.getErrorCode() == 1213 || se.getErrorCode() == 1205) {
                return true; // MySQL 데드락 · 락 대기 타임아웃
            }
        }
        if (t instanceof OptimisticLockingFailureException) {
            return true; // 낙관적 버전 충돌
        }
    }
    return false;
}
```

#### 5.3.2 재시도 경계는 `@Transactional` 바깥에 둔다

가장 흔한 오류는 `@Transactional` 메서드 **안에서** 재시도 루프를 돌리는 것입니다. 같은 트랜잭션이 `40001`로 롤백돼 이미 중단(aborted) 상태이므로 다시 시도해도 성공하지 못합니다. 재시도 경계는 반드시 트랜잭션 **바깥**에 있어야 하고, 그래서 `@Transactional`과 `@Retryable`(또는 Resilience4j `Retry`)을 한 메서드에 겹쳐 두지 말고 **서로 다른 빈의 메서드**로 분리합니다. Aspect 순서(재시도가 트랜잭션보다 바깥)를 명시해야 하는 이유는 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)에 정리해 두었습니다.

```java
@Service
class TransferRetryService {
    private static final int MAX_ATTEMPTS = 4;
    private final TransactionTemplate tx;
    private final SecureRandom random = new SecureRandom();

    TransferRetryService(PlatformTransactionManager txManager) {
        this.tx = new TransactionTemplate(txManager);
        this.tx.setIsolationLevel(TransactionDefinition.ISOLATION_SERIALIZABLE);
        this.tx.setTimeout(5); // 초 · 락 대기를 제한
    }

    <T> T executeWithRetry(Supplier<T> workInsideTx) {
        for (int attempt = 1; ; attempt++) {
            try {
                return tx.execute(status -> workInsideTx.get()); // 매번 새 트랜잭션
            } catch (RuntimeException ex) {
                if (!isRetryable(ex) || attempt >= MAX_ATTEMPTS) {
                    throw ex;
                }
                backoff(attempt);
            }
        }
    }

    private void backoff(int attempt) {
        // Full Jitter: [0, min(1s, 50ms × 2^(attempt-1))) 에서 무작위 대기
        long ceiling = Math.min(1_000L, 50L << (attempt - 1));
        long sleepMs = (long) (random.nextDouble() * ceiling);
        try {
            Thread.sleep(sleepMs);
        } catch (InterruptedException ie) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted", ie);
        }
    }
}
```

Spring Retry의 `RetryTemplate.builder().exponentialBackoff(initial, multiplier, max, randomized)`나 Resilience4j `RetryConfig`의 `enableRandomizedWait()`·`randomizedWaitFactor`(0~1)로도 같은 지터를 넣을 수 있습니다. **Full Jitter**는 대기 시간을 `[0, min(cap, base × 2^attempt))`에서 무작위로 고르는 방식으로, 여러 인스턴스가 같은 시점에 재시도해 같은 행에서 다시 충돌하는 **thundering herd**를 줄입니다.

#### 5.3.3 재시도해도 되는 작업의 조건

재시도는 트랜잭션 전체를 다시 실행하므로 작업이 **재실행에 안전**해야 합니다.

- **외부 부수 효과를 트랜잭션 안에서 하지 않습니다**: 이메일·결제 API·HTTP 호출은 재시도마다 중복될 수 있고, 실패한 트랜잭션의 외부 호출은 되돌릴 수 없습니다. 부수 효과는 커밋 뒤에 Outbox로 발행하거나([Transactional Outbox 패턴](/posts/transactional-outbox-pattern/)), 별도 단계로 분리합니다.
- **재실행 결과가 같아야 합니다**: 난수·현재 시각으로 ID를 만들면 재시도마다 다른 행이 생길 수 있습니다. 멱등성 키나 비즈니스 유일 키로 중복을 막습니다([API 멱등성 키 실무 설계](/posts/idempotency-key-design/)). 여러 서비스에 걸친 보상은 [Saga 패턴 실무 설계](/posts/saga-pattern-distributed-transaction-design/)로 다룹니다.
- **스냅샷 읽기·긴 I/O를 넣지 않습니다**: 재시도 간격 동안 락을 잡고 있으면 다른 트랜잭션의 충돌을 부릅니다. `SELECT` 결과를 바탕으로 HTTP로 다른 서비스에 물어보는 구조는 재시도 비용이 큽니다. 필요하면 [읽기 복제본과 PgBouncer 라우팅](/posts/database-read-write-split-pgbouncer-design/)으로 무거운 읽기를 분리합니다.
- **무한 재시도를 막습니다**: 제한 횟수 소진 시 503(또는 업무 오류 409)으로 반환하고 지표를 남깁니다. 재시도가 겹치면 요청을 더 쌓지 않도록 [서킷 브레이커](/posts/circuit-breaker-and-retry-design/)와 함께 봅니다.

```mermaid
sequenceDiagram
  participant C as 호출자
  participant R as 재시도 래퍼
  participant T as 트랜잭션 경계
  participant S as 서비스 로직
  participant DB as PostgreSQL
  C->>R: transfer(command)
  loop 최대 4회 · Full Jitter 대기
    R->>T: 새 트랜잭션 시작
    T->>S: 비즈니스 로직 실행
    S->>DB: SELECT · UPDATE
    DB-->>S: 결과
    S->>T: 반환
    T->>DB: COMMIT
    alt 성공
      DB-->>T: OK
      T-->>R: 반환
    else 40001 또는 40P01
      DB-->>T: ERROR serialization_failure
      T-->>R: CannotAcquireLockException
      R->>R: 백오프 · 지터 후 새 트랜잭션
    end
  end
  R-->>C: 성공 또는 최종 실패
```

## 6. 운영 진단·모니터링과 체크리스트

### 6.1 무엇을 관찰할 것인가

격리 수준 문제는 대부분 "가끔 데이터가 이상하다"로 시작해, 진단 없이는 재현이 어렵습니다. 처음부터 관찰 지점을 남겨 둡니다.

- **오래된 트랜잭션**: PostgreSQL은 `pg_stat_activity.xact_start`·`backend_xmin`, InnoDB는 `information_schema.innodb_trx`의 `trx_started`를 봅니다. 장기 트랜잭션은 PostgreSQL의 `xmin` horizon과 InnoDB의 purge를 모두 붙잡습니다.
- **락 대기·데드락**: PostgreSQL은 `pg_locks`의 `granted=false` 행과 `SIReadLock`, `log_lock_waits`를, InnoDB는 `performance_schema.data_lock_waits`와 `SHOW ENGINE INNODB STATUS`의 `LATEST DETECTED DEADLOCK`을 봅니다.
- **직렬화 실패 빈도**: PostgreSQL은 애플리케이션 로그·지표의 SQLSTATE `40001`·`40P01`, InnoDB는 데드락 `1213`·타임아웃 `1205`를 집계합니다.
- **predicate lock·undo 메모리**: PostgreSQL은 `pg_locks`의 `SIReadLock` 개수와 `max_pred_locks_*`×`max_connections` 소요를, InnoDB는 undo 로그·purge 지연과 `trx_rows_locked`를 확인합니다.
- **서브트랜잭션·savepoint 누적**: PostgreSQL은 `SAVEPOINT` 해제 여부와 PL/pgSQL 예외 블록 수, InnoDB는 savepoint 사용 여부(권장하지 않음)를 점검합니다.
- **트랜잭션 길이 제한**: PostgreSQL은 `idle_in_transaction_session_timeout`·`statement_timeout`·`lock_timeout`, InnoDB는 `innodb_lock_wait_timeout`(기본 50초)을 기준으로 설정합니다.

`40001`은 DB가 자동으로 지표를 올려 주지 않으므로 **애플리케이션에서 재시도 횟수·성공률·최종 실패를 Micrometer 등으로 계측**해야 합니다. 재시도 횟수가 갑자기 늘면 승격(promotion)이나 풀 스캔 predicate lock이 원인인지 쿼리 계획부터 확인합니다.

### 6.2 장애 대응 표

| 증상 | 먼저 볼 것 | 대응 |
|---|---|---|
| `40001` 급증 | 실행 계획의 풀 스캔 여부, `max_pred_locks_*`, 동시 쓰기 범위 | 인덱스 스캔 유도·파라미터 상향, 충돌 범위 축소 |
| 데드락 `40P01`/`1213` | 잠금 획득 순서, 갭 락 범위, 인덱스 유무 | 잠금 순서 통일, 인덱스 추가, 트랜잭션 축소 |
| `23505`가 간헐 발생 | 유니크 제약·키 생성 로직 | 직렬화 실패 가능성과 영구 충돌 구분 후 재시도 |
| 느린 쿼리·bloat 증가 | `xmin` horizon, 장기 트랜잭션, `idle in transaction` | `idle_in_transaction_session_timeout` 설정, VACUUM 확인 |
| MySQL에서 확인한 행과 다른 행이 삭제됨 | 일반 `SELECT` 뒤 DML, 격리 수준 | `FOR UPDATE`·단일 문장으로 합치기, RC 전환 검토 |
| 재시도해도 계속 실패 | 재시도 경계가 트랜잭션 안쪽인지 | 트랜잭션 바깥으로 재시도 래퍼 이동 |
| 락 대기로 스레드 고갈 | 커넥션 풀·`lock_timeout`·트랜잭션 내 외부 호출 | 타임아웃 예산, Outbox·비동기 분리 |

### 6.3 체크리스트 12항목

- [ ] PostgreSQL(기본 `READ COMMITTED`)과 MySQL(기본 `REPEATABLE READ`)의 기본값 차이를 팀이 알고 있고, `@Transactional`에 `DEFAULT`를 그대로 쓰는 코드의 의미를 설명할 수 있다.
- [ ] 읽고 계산해 절대값으로 덮어쓰는 Lost Update 패턴이 없고, 원자적 UPDATE·행 잠금·낙관적 버전 중 하나로 방어한다.
- [ ] 여러 행에 걸친 불변식(합계·개수·당직·예약)은 Write Skew 가능성을 검토하고, 잠금·SSI·제약·직렬화 지점 중 하나를 골랐다.
- [ ] PostgreSQL `SERIALIZABLE`을 쓰는 경로에 `40001`·`40P01` 재시도가 있고, 재시도는 트랜잭션 바깥에서 새 트랜잭션으로 실행한다.
- [ ] 재시도 횟수 상한과 지수 백오프 + Full Jitter가 있으며, 최종 실패 시 응답 코드와 지표가 정해져 있다.
- [ ] 재시도 대상 예외를 타입(`CannotAcquireLockException`·`PessimisticLockingFailureException`)과 루트 `SQLException`의 SQLSTATE(`40001`·`40P01`·MySQL `1213`/`1205`)로 함께 판별한다.
- [ ] 트랜잭션 안에 외부 HTTP 호출·이메일·결제 같은 부수 효과가 없고, 있다면 Outbox·Saga로 뺐거나 멱등성 키로 보호한다.
- [ ] MySQL `REPEATABLE READ`에서 일반 `SELECT` 결과를 믿고 `UPDATE`/`DELETE`하는 코드가 없고, 필요하면 `FOR UPDATE`·단일 문장으로 바꿨다.
- [ ] MySQL `SERIALIZABLE`과 PostgreSQL SSI의 차이(블로킹 vs `40001`)를 이해하고, MySQL에서는 교차 행 잠금·제약을 우선 검토했다.
- [ ] PostgreSQL SSI 테이블은 인덱스 스캔이 유도되고, `max_pred_locks_per_transaction`(64)·`per_relation`(-2)·`per_page`(2) 승격으로 인한 40001 증가를 점검한다.
- [ ] `SAVEPOINT`·PL/pgSQL `EXCEPTION` 블록·`NESTED` 전파로 열린 subxid가 64개를 넘지 않도록 하고, `RELEASE SAVEPOINT`·짧은 트랜잭션을 지킨다.
- [ ] `idle_in_transaction_session_timeout`·`statement_timeout`·`lock_timeout`(MySQL은 `innodb_lock_wait_timeout`)과 락 대기·`40001`·데드락 지표를 모니터링한다.

### 6.4 함께 보면 좋은 글

- InnoDB 락·Gap Lock·데드락 분석: [MySQL InnoDB 락과 데드락 실무](/posts/mysql-innodb-locks-and-deadlocks/)
- 스냅샷을 붙잡는 `xmin` horizon과 청소: [PostgreSQL VACUUM과 Autovacuum 실무 튜닝](/posts/postgresql-vacuum-autovacuum-tuning/)
- SSI에서 풀 스캔 predicate lock을 줄이는 인덱스 설계: [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/)
- 계좌 이체의 차변·대변 불변식: [복식부기 원장과 결제 실무 설계](/posts/double-entry-ledger-payment-design/)
- 전파·프록시·롤백 함정: [Spring @Transactional 실무 함정](/posts/spring-transactional-pitfalls/)
- 잠금·advisory lock·분산 락: [분산 락 실무 설계](/posts/distributed-lock-design/)
- 재실행 안전성: [API 멱등성 키 실무 설계](/posts/idempotency-key-design/) · [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/) · [Saga 패턴 실무 설계](/posts/saga-pattern-distributed-transaction-design/)
- 타임아웃·커넥션 풀·읽기 분리: [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/) · [읽기 복제본과 PgBouncer 라우팅](/posts/database-read-write-split-pgbouncer-design/)
- 재시도 지터와 서킷 브레이커: [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)
- MVCC·격리 수준과 연계되는 이벤트 저장소: [Event Sourcing과 CQRS 실무 설계](/posts/event-sourcing-cqrs-production-design/)

격리 수준은 "어떤 어긋남을 허용할지"의 계약이고, MVCC는 그것을 구현하는 구조입니다. 같은 행은 원자적 문장으로, 여러 행에 걸친 불변식은 잠금·SSI·제약으로 지키고, `SERIALIZABLE`을 고르면 그 대가인 `40001`을 밖에서 재시도하는 경계까지 설계해야 — 동시성 문제를 예측 가능한 실패로 바꿀 수 있습니다.
