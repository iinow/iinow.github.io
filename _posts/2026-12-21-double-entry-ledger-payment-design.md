---
layout: post
title: "복식부기 원장과 결제 정산 실무 설계 — PostgreSQL 스키마, 락 순서, 금액 정밀도, 3자 대사, TigerBeetle 0.18까지"
summary: "복식부기 원장 스키마와 zero-sum 제약, FOR NO KEY UPDATE 락 순서, BIGINT·BigDecimal 금액 정밀도, 3자 대사 파이프라인, TigerBeetle 0.18.2 비교까지 실무 기준으로 정리합니다."
image: /img/og/double-entry-ledger-payment-design.png
image_alt: "복식부기 원장과 결제 정산 실무 설계 — PostgreSQL 스키마, 락 순서, 금액 정밀도, 3자 대사, TigerBeetle 0.18까지"
category: 개발
lang: ko
ref: double-entry-ledger-payment-design
---

<dl class="facts">
  <div><dt>TigerBeetle</dt><dd>0.18.2</dd></div>
  <div><dt>금액 단위</dt><dd>BIGINT</dd></div>
  <div><dt>대사</dt><dd>3자</dd></div>
  <div><dt>정밀도</dt><dd>0.00</dd></div>
</dl>

결제 사고는 대개 "계산을 틀렸다"가 아니라 **모델·동시성·정밀도·정산 시점** 중 한 곳에서 납니다. 두 요청이 같은 잔액을 동시에 읽고 각자 차감해서 잔액이 음수가 되고, 반올림을 단계마다 따로 적용해서 합계가 1원 어긋나고, 카드사 정산 파일과 은행 입금은 맞는데 내부 원장의 수수료 분개만 빠져 있어서 대사가 며칠 동안 열려 있습니다. 이런 문제는 단위 테스트로는 잘 안 잡히고, 운영에서 정산 파일을 받아 본 뒤에야 드러납니다.

이 글은 2026년 12월 기준으로 **PostgreSQL 19**(2026-11-19), **TigerBeetle 0.18.2**(2026-12-18), **Java 25·Spring Boot 4.2**를 축으로, 복식부기 원장과 결제 정산을 실제로 동작하는 수준까지 설계하는 방법을 여섯 부분으로 정리합니다.

1. 복식부기 원리와 불변성 — 차변·대변, 계정 5분류, 역분개
2. PostgreSQL 스키마와 제약 — 4개 테이블, 통화 일치 FK, 커밋 시점 zero-sum 트리거, 스냅샷 함정
3. 동시성과 락 순서 — Lost Update, `FOR NO KEY UPDATE`, 데드락 재시도, 핫 계정
4. 금액 정밀도와 다중 통화 — `long` 최소 단위, `BigDecimal`, ISO 4217, Spring Boot 코드
5. 3자 대사 파이프라인 — 내부 원장·PSP 정산 파일·은행 입금, 시차 창, 예외 7종
6. TigerBeetle 0.18 비교와 도입 체크리스트 — PostgreSQL과의 선택 기준, 전환 순서

원장에 들어오는 요청 자체의 중복 방지는 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)에서 다룬 `Idempotency-Key`와 PostgreSQL 유니크 제약을 그대로 전제로 합니다. 외부 결제사 호출과 원장 쓰기를 한 트랜잭션으로 묶지 않는 방법은 [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)와 [Saga 패턴과 분산 트랜잭션 실무 설계](/posts/saga-pattern-distributed-transaction-design/)를 함께 보면 좋습니다.

## 1. 복식부기 원리와 불변성

### 1.1 잔액 컬럼 하나로 시작하면 어디서 무너지는가

가장 단순한 지갑 테이블은 `balance BIGINT` 하나입니다. 처음에는 잘 동작합니다. 무너지는 지점은 세 가지입니다.

- **설명할 수 없다**: 잔액이 1원 틀렸을 때 "어느 거래에서 틀렸는지"를 알 수 없습니다. 이력은 있지만 차변·대변 짝이 없어서 어느 쪽이 빠졌는지 재구성할 수 없습니다.
- **일부만 쓰인다**: 출금은 성공했는데 수수료 분개가 빠지거나, 환불은 기록했는데 원 거래의 상계가 빠지는 식으로 "한쪽 다리"만 남기 쉽습니다. 단식부기는 이 누락을 구조적으로 막지 못합니다.
- **동시성에 그대로 노출된다**: `SELECT` → 검사 → `UPDATE` 사이에 다른 요청이 끼어들면 잔액이 음수가 됩니다(3장). 잔액 컬럼 하나를 모든 요청이 갱신하는 구조는 핫 계정 경합에도 그대로 취약합니다.

복식부기는 이 세 가지를 **모델 차원에서** 막습니다. 모든 거래는 최소 두 줄(분개)로 기록되고, 차변 합계와 대변 합계가 항상 같습니다. 어느 한 줄이 빠지면 합계가 맞지 않아 커밋 자체가 실패합니다.

### 1.2 차변·대변, 계정 5분류, 정상 잔액

회계의 다섯 계정 분류와 정상 잔액(normal balance)은 다음과 같습니다.

| 분류 | 의미 | 정상 잔액 | 증가하는 쪽 | 예 |
|---|---|---|---|---|
| 자산(asset) | 회사가 가진 것 | 차변(D) | 차변 | PG 입금 대기금, 은행 예금 |
| 부채(liability) | 회사가 갚을 것 | 대변(C) | 대변 | 고객 예치금, 판매자 정산 대기금 |
| 자본(equity) | 소유자 몫 | 대변(C) | 대변 | 자본금, 이익잉여금 |
| 수익(revenue) | 벌어들인 것 | 대변(C) | 대변 | 플랫폼 수수료 수익 |
| 비용(expense) | 쓴 것 | 차변(D) | 차변 | 결제 수수료, 환차손 |

그래서 회계 항등식은 `자산 = 부채 + 자본`이고, 수익·비용까지 넓히면 **차변 합계 = 대변 합계**가 됩니다. 이 글의 스키마는 분개 라인의 `amount_minor`에 부호를 붙입니다. **차변은 양수, 대변은 음수**입니다. 그러면 "한 전표의 합계는 0"이라는 불변식이 `SUM(amount_minor) = 0` 하나로 표현됩니다.

예를 들어 고객 예치금 10,000원으로 9,700원 정산, 300원 수수료가 붙는 결제를 기록하면 이렇게 됩니다.

| 계정 | 분류 | 차변(+) | 대변(−) |
|---|---|---:|---:|
| 고객 예치금 | 부채 | 10,000 | |
| 판매자 정산 대기금 | 부채 | | 9,700 |
| 플랫폼 수수료 수익 | 수익 | | 300 |
| **합계** | | **10,000** | **10,000** |

부채 계정에 차변이 오면 부채가 줄어듭니다(고객 예치금 차감). 부채 계정에 대변이 오면 늘어납니다(판매자에게 줄 돈). 정상 잔액 방향과 반대로 분개하는 것이 이상한 일이 아니라, 잔액이 줄어드는 정상적인 기록입니다.

### 1.3 원장(ledger), 전표(transaction), 분개(entry)

용어를 세 층으로 나눕니다.

- **원장(ledger)**: 계정과목(chart of accounts)과 분개 전체를 담는 장부.
- **전표(journal entry / transaction)**: 하나의 경제적 사건. `ledger_transactions` 한 행. 멱등성 키, 귀속 시각, 상태, 역분개 대상이 붙습니다.
- **분개(entry / line)**: 전표 아래의 차변·대변 줄. `ledger_entries` 행. 계정, 통화, 부호 있는 금액이 있습니다.

이 분리가 중요한 이유는 **전표 단위로 원자성과 설명 가능성**이 생기기 때문입니다. 정산 파일에서 본 거래 하나가 내부 전표 하나에 대응되고, 전표를 펼치면 왜 그 금액이 나왔는지(원금·수수료·환불)가 그대로 보입니다.

### 1.4 불변성(append-only)과 역분개

원장의 분개는 **한 번 쓰면 고치지 않습니다**. `UPDATE`도 `DELETE`도 하지 않습니다. 운영자가 "아까 그 금액 100원으로 고쳐 주세요"라고 해도, 원 분개를 고치는 대신 반대 부호의 분개를 새 전표로 추가합니다. 이것이 **역분개(reversal)**입니다.

- 역분개 전표는 `reverses_id`로 원 전표를 가리키고, 분개 금액은 원 전표의 부호를 뒤집습니다.
- 원 전표당 역분개는 한 번만 허용합니다(부분 유니크 인덱스). 같은 실수를 두 번 뒤집어 원상 복구하는 사고를 막습니다.
- 정정이 아니라 "원래 그런 거래"였다면 역분개 후 새 금액으로 다시 전표를 씁니다.
- 회계 기간이 마감된 전표는 `effective_at`이 그 기간 안에 있으므로 손대지 않고, 정정은 현재 기간에 기록하되 `reverses_id`로 과거 전표를 가리킵니다.

이 규칙 덕분에 원장은 **재생 가능한 로그**가 됩니다. 아무 시점의 분개를 다시 접어도 잔액이 복원되고, 정정 이력도 감사에 그대로 남습니다.

### 1.5 잔액은 투영(projection)이다

조회용 잔액은 `ledger_entries`를 계정별로 접은 결과입니다. 성능 때문에 이 결과를 `account_balances` 테이블에 캐시할 수 있지만, **원본은 어디까지나 분개**입니다. 캐시가 분개와 어긋나면 캐시가 틀린 것이고, 주기적으로 분개 합계와 대조해서 드리프트를 잡아야 합니다(2.4절). 이 구분을 잊으면 "잔액 테이블을 직접 수정"하는 유혹이 생기고, 그 순간 원장의 불변성이 깨집니다.

## 2. PostgreSQL 스키마와 제약

### 2.1 테이블 4개

`ledger_accounts`, `ledger_transactions`, `ledger_entries`, `account_balances` 네 개로 시작합니다.

```sql
-- 1. 계정과목. normal_balance와 category가 서로 어긋나면 계정 자체가 잘못된 것이다
CREATE TABLE ledger_accounts (
  id             BIGINT      PRIMARY KEY,
  code           TEXT        NOT NULL UNIQUE,     -- 예: user_wallet, merchant_payable, platform_fee
  name           TEXT        NOT NULL,
  category       TEXT        NOT NULL
                 CHECK (category IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  normal_balance CHAR(1)     NOT NULL CHECK (normal_balance IN ('D', 'C')),
  currency       CHAR(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  allow_negative BOOLEAN     NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, currency),                          -- 복합 외래키의 대상
  CHECK ((category IN ('asset', 'expense')) = (normal_balance = 'D'))
);

-- 2. 전표 헤더
CREATE TABLE ledger_transactions (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  idempotency_key TEXT        NOT NULL UNIQUE,    -- 요청 재전송을 한 번만 반영한다
  status          TEXT        NOT NULL DEFAULT 'posted'
                  CHECK (status IN ('pending', 'posted', 'voided')),
  effective_at    TIMESTAMPTZ NOT NULL,           -- 어느 회계 기간에 귀속되는가
  posted_at       TIMESTAMPTZ,
  reverses_id     BIGINT      REFERENCES ledger_transactions (id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (reverses_id IS NULL OR reverses_id <> id),
  CHECK ((status = 'posted') = (posted_at IS NOT NULL))
);

-- 원 전표당 역분개는 한 번만
CREATE UNIQUE INDEX ledger_transactions_one_reversal
    ON ledger_transactions (reverses_id)
 WHERE reverses_id IS NOT NULL;

-- 3. 분개 라인. amount_minor는 차변 +, 대변 -
CREATE TABLE ledger_entries (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transaction_id BIGINT      NOT NULL REFERENCES ledger_transactions (id),
  account_id     BIGINT      NOT NULL,
  currency       CHAR(3)     NOT NULL,
  amount_minor   BIGINT      NOT NULL CHECK (amount_minor <> 0),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- 분개 통화가 계정 통화와 다르면 DB가 거부한다
  FOREIGN KEY (account_id, currency) REFERENCES ledger_accounts (id, currency)
);

CREATE INDEX ledger_entries_transaction_idx ON ledger_entries (transaction_id);
CREATE INDEX ledger_entries_account_idx     ON ledger_entries (account_id, id);
```

설계 포인트는 네 가지입니다.

- **통화 일치를 외래키로 강제한다.** `ledger_accounts.id`는 이미 기본키라 단독으로도 참조할 수 있지만, 일부러 `UNIQUE (id, currency)`를 만들고 `ledger_entries (account_id, currency)`에서 복합 외래키로 참조합니다. 이러면 KRW 계정에 USD 분개가 들어오는 버그를 애플리케이션이 아니라 DB가 막습니다. 통화 컬럼 없는 금액 컬럼은 만들지 않습니다.
- **멱등성은 전표의 유니크 제약이 최종 판정이다.** 애플리케이션의 "이미 있나?" 조회는 경합에서 두 요청이 동시에 통과할 수 있습니다. `idempotency_key UNIQUE`가 두 번째 INSERT를 실패시켜 한 번만 반영되게 합니다([API 멱등성 키 실무 설계](/posts/idempotency-key-design/)).
- **역분개는 부분 유니크 인덱스로 한 번만.** `WHERE reverses_id IS NOT NULL` 부분 인덱스라 일반 전표(널)는 제약 대상에서 빠집니다.
- **상태와 시각의 정합성.** `posted`인 전표는 `posted_at`이 반드시 있어야 하고, `pending`·`voided`는 없어야 합니다. `CHECK` 한 줄로 막힙니다.

### 2.2 커밋 시점 zero-sum 검증 — DEFERRABLE 제약 트리거

"전표 하나의 분개 합계는 0이고 분개는 최소 2개"는 DB가 지켜야 하는 불변식입니다. 문제는 애플리케이션이 분개를 **한 줄씩** INSERT한다는 점입니다. 첫 줄을 넣는 순간에는 합계가 0이 아니므로 즉시 검사하는 트리거는 항상 실패합니다.

PostgreSQL의 `CREATE CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED`는 트리거를 **커밋 시점**으로 미룹니다. 커밋할 때 전표의 모든 분개가 보이므로 합계와 개수를 검증할 수 있습니다.

```sql
CREATE FUNCTION assert_ledger_txn_balanced() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  entry_count  INTEGER;
  bad_currency CHAR(3);
BEGIN
  SELECT count(*) INTO entry_count
    FROM ledger_entries
   WHERE transaction_id = NEW.transaction_id;

  IF entry_count < 2 THEN
    RAISE EXCEPTION 'ledger transaction % has % entries', NEW.transaction_id, entry_count
      USING ERRCODE = 'check_violation';
  END IF;

  -- 통화별로 합계가 0이어야 한다. 한 전표에 KRW와 USD가 섞이면 각각 검사한다
  SELECT currency INTO bad_currency
    FROM ledger_entries
   WHERE transaction_id = NEW.transaction_id
   GROUP BY currency
  HAVING sum(amount_minor) <> 0
   LIMIT 1;

  IF bad_currency IS NOT NULL THEN
    RAISE EXCEPTION 'ledger transaction % is unbalanced in %', NEW.transaction_id, bad_currency
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER ledger_txn_balanced
  AFTER INSERT ON ledger_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION assert_ledger_txn_balanced();
```

- 제약 트리거는 `AFTER ... FOR EACH ROW`여야 합니다. 한 전표에 분개 N개면 커밋 시 N번 실행되지만, 검사가 멱등이라 결과는 같습니다.
- `NEW.transaction_id` 기준으로 그 전표 전체를 다시 읽으므로, 분개 순서와 무관하게 검증됩니다.
- 커밋이 실패하면 같은 트랜잭션의 잔액 캐시 갱신과 전표 헤더까지 모두 롤백됩니다. "분개는 들어갔는데 잔액은 안 바뀌었다" 같은 부분 상태가 남지 않습니다.
- 대량 적재(`COPY`)를 할 때는 `SET CONSTRAINTS ledger_txn_balanced DEFERRED`를 명시하거나, 적재 후 검증 쿼리로 대체합니다.

### 2.3 잔액 캐시와 CHECK 제약

`account_balances`는 조회 속도와 **비음수 잔액 강제**를 위해 둡니다. 핵심은 `CHECK` 제약이 다른 테이블을 볼 수 없으므로, 계정의 `normal_balance`와 `allow_negative`를 이 테이블에도 불변 컬럼으로 복제한다는 점입니다.

```sql
-- 4. 잔액 투영(캐시). 원본은 ledger_entries다
CREATE TABLE account_balances (
  account_id           BIGINT  PRIMARY KEY REFERENCES ledger_accounts (id),
  currency             CHAR(3) NOT NULL,
  normal_side          CHAR(1) NOT NULL CHECK (normal_side IN ('D', 'C')),
  allow_negative       BOOLEAN NOT NULL DEFAULT false,
  posted_debit_minor   BIGINT  NOT NULL DEFAULT 0 CHECK (posted_debit_minor  >= 0),
  posted_credit_minor  BIGINT  NOT NULL DEFAULT 0 CHECK (posted_credit_minor >= 0),
  pending_debit_minor  BIGINT  NOT NULL DEFAULT 0 CHECK (pending_debit_minor >= 0),
  pending_credit_minor BIGINT  NOT NULL DEFAULT 0 CHECK (pending_credit_minor >= 0),
  balance_minor BIGINT GENERATED ALWAYS AS (
    CASE WHEN normal_side = 'D'
         THEN posted_debit_minor  - posted_credit_minor
         ELSE posted_credit_minor - posted_debit_minor END) STORED,
  available_minor BIGINT GENERATED ALWAYS AS (
    CASE WHEN normal_side = 'D'
         THEN posted_debit_minor  - posted_credit_minor - pending_credit_minor
         ELSE posted_credit_minor - posted_debit_minor - pending_debit_minor END) STORED,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (allow_negative OR available_minor >= 0)
) WITH (fillfactor = 70);
```

- 고객 지갑처럼 **음수가 될 수 없는 계정**은 `allow_negative = false`로 두고, `CHECK (allow_negative OR available_minor >= 0)`이 `UPDATE` 순간에 음수를 거부합니다. 애플리케이션 검사와 DB 제약이 이중으로 걸리는 구조입니다.
- **가용 잔액(available)** 은 정상 잔액에서 대기 중(pending) 금액을 뺀 값입니다. 대변 정상 계정(부채)은 대기 출금(pending debit)을 빼고, 차변 정상 계정(자산)은 대기 입금(pending credit)을 뺍니다.
- 계정 설정(`normal_side`, `allow_negative`)은 불변입니다. 바꿔야 하면 새 계정을 만듭니다. 그래야 잔액 캐시와 계정 정의가 어긋나지 않습니다.
- `fillfactor = 70`은 한 행이 자주 갱신될 때 같은 페이지 안에서 HOT 업데이트가 더 잘 일어나게 합니다([PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/)).
- 주기적으로 분개 합계와 캐시를 대조합니다.

```sql
-- 드리프트 검사: 캐시와 분개 합계가 다른 계정을 찾는다
SELECT b.account_id,
       b.posted_debit_minor  AS cached_debit,
       COALESCE(sum(e.amount_minor) FILTER (WHERE e.amount_minor > 0), 0)  AS entry_debit,
       b.posted_credit_minor AS cached_credit,
       COALESCE(-sum(e.amount_minor) FILTER (WHERE e.amount_minor < 0), 0) AS entry_credit
  FROM account_balances b
  LEFT JOIN ledger_entries e ON e.account_id = b.account_id
 GROUP BY b.account_id
HAVING b.posted_debit_minor  <> COALESCE(sum(e.amount_minor) FILTER (WHERE e.amount_minor > 0), 0)
    OR b.posted_credit_minor <> COALESCE(-sum(e.amount_minor) FILTER (WHERE e.amount_minor < 0), 0);
```

### 2.4 스냅샷 함정 — `id` 순서는 커밋 순서가 아니다

"지난 스냅샷 이후 `id > :last_id`인 분개만 읽어 잔액을 집계"하는 배치가 흔히 있습니다. 기준으로 삼는 시각이 `ledger_transactions.id`나 `ledger_entries.id`면 **영구 누락**이 생깁니다.

트랜잭션 A가 id 100을 받고 아직 커밋하지 않은 상태에서 트랜잭션 B가 id 101을 받아 먼저 커밋합니다. 배치가 `max(id) = 101`까지 읽고 커밋되면, 그 뒤에 A가 커밋되어 id 100이 나타나도 "101 다음"만 읽는 배치는 100을 영원히 보지 못합니다. 시퀀스/IDENTITY 값은 **명세 순서**일 뿐이고 **커밋 순서**가 아닙니다.

해결 방법은 경계를 id가 아니라 시간이나 스냅샷으로 잡는 것입니다.

- **마감된 회계 기간의 `effective_at` 컷오프를 쓴다**: 기간이 마감됐다는 것은 그 기간의 전표가 더 이상 늦게 커밋되지 않는다는 뜻입니다(마감 절차로 보장). 그러면 `effective_at < :period_end`로 안전하게 집계할 수 있습니다.
- **열린 상태를 다룰 때는 `pg_snapshot_xmin(pg_current_snapshot())`보다 오래된 트랜잭션이 없을 때까지 기다린다**: 기준 스냅샷 시점에 진행 중이던 트랜잭션이 모두 끝난 뒤 집계하면, 그보다 낮은 id가 뒤늦게 커밋되어 빠지는 일이 없습니다.
- **락을 잡은 `account_balances`를 기준으로 삼는다**: 실시간 가용 잔액은 분개 집계가 아니라, 해당 계정 행을 잠근 상태의 캐시가 답이어야 합니다(3장).

### 2.5 핫 계정과 서브계정 샤딩

모든 결제가 거치는 수수료 수익 계정이나 카드사 정산 계정은 `account_balances` 한 행에 락과 갱신이 몰립니다. 사용자 지갑은 사용자마다 계정이 나뉘어 경합이 적지만, 수수료 계정은 초당 수천 건의 갱신이 몰립니다.

- **캐시를 생략한다**: 핫 계정은 `account_balances`를 두지 않고 필요할 때 `ledger_entries`를 `effective_at` 파티션으로 나눠 집계합니다. 원금과 수수료 합계는 실시간 가용 잔액이 필요 없는 경우가 많습니다.
- **서브계정으로 샤딩한다**: `platform_fee_0 .. platform_fee_15`처럼 계정을 나누고, 전표마다 `hash(transaction_id) % 16`으로 하나를 고릅니다. 각 계정은 진짜 계정이고 분개는 여전히 zero-sum을 지킵니다. 보고 시에는 서브계정 16개를 합산합니다. 계정 수가 늘어나는 만큼 계정과목 표가 길어지지만, 핫 행 하나가 락 대기열의 병목이 되는 일을 막습니다.
- **배치로 묶어 쓴다**: 수수료 정산처럼 실시간성이 필요 없는 항목은 건별 전표 대신 일정 시간·건수 단위로 집계해 하나의 전표로 씁니다. 이 경우 정산 파일 대사는 건별이 아니라 배치 합산 매칭(5.3절)으로 설계해야 합니다.

```mermaid
flowchart TD
  T["ledger_transactions 1건: idempotency_key UNIQUE"] --> E1["ledger_entries: 고객 예치금 차변 +10,000"]
  T --> E2["ledger_entries: 판매자 정산 대기금 대변 -9,700"]
  T --> E3["ledger_entries: 수수료 수익 대변 -300"]
  E1 --> Z["통화별 합계 = 0, 분개 수 >= 2 (커밋 시 DEFERRABLE 트리거 검증)"]
  E2 --> Z
  E3 --> Z
  Z --> B["account_balances 갱신: 정렬된 순서로 잠근 계정 행만"]
  B --> R["정정은 UPDATE가 아니라 reverses_id를 가리키는 역분개 전표 추가"]
```

## 3. 동시성과 락 순서

### 3.1 Lost Update — 읽고, 검사하고, 쓰는 사이

```sql
-- 이렇게 하면 안 된다
SELECT available_minor FROM account_balances WHERE account_id = 42;
-- (애플리케이션에서 9,800원 <= 10,000원 검사)
UPDATE account_balances
   SET posted_debit_minor = posted_debit_minor + 9800
 WHERE account_id = 42;
```

두 요청이 동시에 `available_minor = 10,000`을 읽고 각각 9,800을 통과시키면, 마지막 UPDATE가 이겨서 20,000이 차감됩니다. 잔액 컬럼이 음수가 되거나 `CHECK`에 걸려 두 번째가 실패하더라도, 이미 첫 번째가 커밋된 뒤라 실패가 늦습니다.

두 가지 방법이 있습니다.

- **조건부 UPDATE**: `UPDATE account_balances SET ... WHERE account_id = 42 AND available_minor >= 9800 RETURNING ...`으로 한 문장에서 검사와 쓰기를 원자화합니다. 단순 차감에는 가장 짧고 빠릅니다.
- **행 잠금 후 처리**: `SELECT ... FOR NO KEY UPDATE`로 계정 행을 잠그고 잔액·한도·상태를 검사한 뒤 분개를 씁니다. 여러 계정·여러 불변식을 다루거나 pending 전환(=, void)을 다룰 때는 이 방식이 필요합니다.

### 3.2 `FOR UPDATE`가 아니라 `FOR NO KEY UPDATE`인 이유

PostgreSQL의 행 잠금 모드는 다섯 가지(`FOR KEY SHARE`, `FOR SHARE`, `FOR NO KEY UPDATE`, `FOR UPDATE`)입니다. `ledger_entries`가 `ledger_accounts`를 외래키로 참조하면, PostgreSQL은 INSERT 시 부모 행에 **`FOR KEY SHARE`** 잠금을 겁니다.

`FOR UPDATE`는 `FOR KEY SHARE`와 **충돌**합니다. 즉 계정 행을 `FOR UPDATE`로 잠그는 동안, 같은 계정을 참조하는 다른 트랜잭션의 분개 INSERT가 전부 대기합니다. 반면 `FOR NO KEY UPDATE`는 `FOR KEY SHARE`와 충돌하지 않습니다. 키 값을 바꾸지 않는 일반 갱신이므로 외래키 참조를 막을 이유가 없기 때문입니다.

| 잠금 모드 | 다른 `FOR NO KEY UPDATE`와 충돌 | `FOR KEY SHARE`와 충돌 | 용도 |
|---|---|---|---|
| `FOR KEY SHARE` | 아니오 | 아니오 | 외래키 검사 |
| `FOR NO KEY UPDATE` | 예 | **아니오** | 잔액·상태 갱신, 이 글의 기본 |
| `FOR UPDATE` | 예 | 예 | 행 삭제·키 변경. 이 스키마에는 불필요 |

정리하면 계정 행은 `FOR NO KEY UPDATE`로 잠그고, 전표·분개 INSERT는 FK 검사로만 부모를 `FOR KEY SHARE` 잡게 둡니다. 락 대기열이 불필요하게 길어지는 것을 막습니다.

### 3.3 락 순서 — ID 오름차순으로 한 행씩

A→B 이체와 B→A 이체가 동시에 들어오면, A가 계좌 A를 잠그고 B가 계좌 B를 잠근 뒤 서로를 기다리는 교착(`40P01`)이 생깁니다. 해결은 단순합니다. **잠금 대상 계정 ID를 정렬해서 그 순서대로 잠급니다.** 두 트랜잭션 모두 ID가 작은 계좌를 먼저 잠그므로 순환이 생기지 않습니다.

```sql
-- 호출자가 정렬한 순서대로 한 행씩 잠근다. 여러 행을 한 문장으로 잠글 때도
-- ORDER BY가 실제 스캔 순서까지 보장되는지 EXPLAIN으로 확인한다
SELECT id, allow_negative
  FROM ledger_accounts
 WHERE id = $1
   FOR NO KEY UPDATE;
```

여러 계정을 한 문장으로 잠그는 `WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE`는 계획에 따라 정렬 전에 행을 잠글 수도 있어, 일괄 잠금을 쓰려면 실행 계획에서 `Sort` 아래가 아니라 `Sort` 위에서 `LockRows`가 실행되는지 확인하는 것이 안전합니다. 계좌가 2~3개인 일반 이체라면 한 행씩 잠그는 쪽이 예측 가능하고 호출 횟수 부담도 적습니다. 계좌가 많으면 중복을 제거하고 정렬하는 것을 애플리케이션에서 강제합니다.

### 3.4 격리 수준 — READ COMMITTED + 명시적 락 vs SERIALIZABLE

- **READ COMMITTED(기본)**: `SELECT ... FOR UPDATE`/`FOR NO KEY UPDATE`가 대기한 뒤에는 갱신된 최신 행을 다시 읽습니다. 그래서 "잠금 → 최신 잔액 검사 → 쓰기"를 명시적으로 하면 Lost Update를 막습니다. 다만 잠금 없이 여러 문장을 읽고 판단하는 로직은 여전히 경합에 취약합니다.
- **SERIALIZABLE**: 직렬화 이상을 감지하면 `40001`(serialization_failure)로 트랜잭션을 **통째로** 롤백합니다. 애플리케이션이 전체 트랜잭션을 재시도해야 하고, 재시도 없는 `SERIALIZABLE`은 장애를 만듭니다. 계좌 여러 개의 잔액·한도·상태를 한 번에 판단하는 복잡한 불변식이 아니면, `READ COMMITTED` + 정렬된 행 잠금 + 제약이 이해하기 쉽고 느리지 않습니다.

### 3.5 데드락·타임아웃 안전망

정렬 잠금으로 교착을 거의 없앨 수 있지만, 다른 경로(운영자 보정, 일괄 정산, 스키마 변경)와 섞이면 교착은 여전히 납니다.

- **교착(`40P01`)과 직렬화 실패(`40001`)는 전체 트랜잭션을 롤백하고 재시도**합니다. 재시도는 트랜잭션 바깥에서 돌아야 하므로 `@Transactional` 안에서 잡고 다시 호출하는 구조(자기 호출 프록시 우회)는 피해야 합니다. [Spring @Transactional 실무 함정](/posts/spring-transactional-pitfalls/)에서 다룬 `TransactionTemplate` 패턴을 씁니다.
- **`lock_timeout`을 짧게**(예: `SET LOCAL lock_timeout = '2s'`) 두고, 타임아웃(`55P03`)도 재시도 대상으로 넣습니다. `statement_timeout`·`idle_in_transaction_session_timeout`은 긴 잠금 대기열을 끊는 안전망입니다.
- **재시도는 지터 백오프**로 합니다. 같은 시각에 몰린 재시도가 다시 교착을 만들지 않게 합니다.
- **재시도가 중복 반영으로 이어지지 않게** `idempotency_key`가 최종 방어선입니다. 재시도가 이미 커밋된 첫 시도를 다시 쓸 때는 `DuplicateKeyException`을 잡아 기존 전표 ID를 돌려줍니다.

```mermaid
sequenceDiagram
  participant S as LedgerPostingService
  participant DB as PostgreSQL
  S->>DB: BEGIN (READ COMMITTED)
  S->>DB: SET LOCAL lock_timeout = 2s
  S->>S: 계정 ID 중복 제거 후 오름차순 정렬 (예: 10, 20)
  S->>DB: SELECT id FROM ledger_accounts WHERE id = 10 FOR NO KEY UPDATE
  DB-->>S: 계좌 10 잠금
  S->>DB: SELECT id FROM ledger_accounts WHERE id = 20 FOR NO KEY UPDATE
  DB-->>S: 계좌 20 잠금 (먼저 잠근 10 순서와 항상 같음)
  S->>DB: SELECT id FROM ledger_transactions WHERE idempotency_key = ?
  DB-->>S: 없음이면 다음 단계, 있으면 기존 ID로 반환
  S->>DB: INSERT INTO ledger_transactions ... RETURNING id
  S->>DB: UPDATE account_balances SET posted_debit_minor = ... WHERE account_id = 10
  S->>DB: UPDATE account_balances SET posted_credit_minor = ... WHERE account_id = 20
  S->>DB: INSERT INTO ledger_entries 차변 10000 그리고 대변 10000
  S->>DB: COMMIT (DEFERRABLE 트리거가 합계 0 검증)
  DB-->>S: COMMIT 성공
  Note over S,DB: 40P01 데드락이나 40001 직렬화 실패면 전체 롤백 후 지터 백오프로 재시도
```

### 3.6 pending 전환(승인·캡처)과 외부 호출 경계

카드 승인 후 캡처처럼 "먼저 예약하고 나중에 확정"하는 결제는 두 단계로 나눕니다.

1. **pending 전표**: 승인 시점에 고객 가용 잔액이 줄도록 대기 금액(`pending_debit_minor`)을 잡습니다. 전표 상태는 `pending`.
2. **post/void 전표**: 캡처되면 pending 금액을 posted 잔액으로 옮기고(`pending_debit_minor` 감소, `posted_debit_minor` 증가), 취소·만료면 pending만 풉니다. `reverses_id`가 아니라 별도 전표·상태 전이로 기록합니다.

외부 결제사·카드사 호출은 DB 잠금을 잡은 채 하지 않습니다. "승인 API 호출 → 응답 저장 → 원장 쓰기" 순서로 끊고, 결제사 타임아웃으로 응답을 못 받은 경우를 대비해 **멱등성 키를 결제사 요청에도 붙입니다**. 외부 호출과 내부 상태의 원자성은 원장 트랜잭션 안에서 결제사 API를 부르는 대신, [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)의 outbox와 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)의 재시도 규칙으로 맞춥니다. 여러 서비스(주문·결제·정산)에 걸친 보상 흐름은 [Saga 패턴과 분산 트랜잭션 실무 설계](/posts/saga-pattern-distributed-transaction-design/)의 보상 전표와 같은 철학입니다.

## 4. 금액 정밀도와 다중 통화

### 4.1 `float`/`double`은 절대 금지

IEEE 754 부동소수점은 10진 소수를 정확히 표현하지 못합니다. `0.1 + 0.2`가 `0.3`이 아니고, `BigDecimal.valueOf(0.1)`처럼 십진 문자열을 거치지 않으면 `0.10000000000000000555…`가 그대로 들어옵니다. JSON 파서가 숫자를 `double`로 읽으면 그 순간 정밀도가 깨집니다. 금액은 API 경계·DB·메시지 어디에서도 `float`/`double`로 다루지 않습니다.

### 4.2 `long` 최소 단위 + `BIGINT`가 기본값이다

대부분의 원장은 **통화의 최소 단위 정수(minor unit)**를 `long`과 `BIGINT`로 저장합니다. 원화·엔화는 소수 자릿수가 0이라 1원이 최소 단위이고, 달러·유로는 2자리, 쿠웨이트 디나르·바레인 디나르는 3자리입니다(ISO 4217).

| 통화 예 | 소수 자릿수 | 1.00을 저장하는 값 |
|---|---:|---:|
| KRW, JPY | 0 | 1 |
| USD, EUR | 2 | 100 |
| KWD, BHD | 3 | 1,000 |

- **범위**: `BIGINT`는 약 ±9.22×10^18입니다. 원화 9,223조 원까지 표현합니다. 더하기·빼기·곱하기는 `Math.addExact` / `subtractExact` / `multiplyExact`로 넘침을 예외로 바꿉니다. `long` 곱셈에서 조용히 넘치는 사고를 막습니다.
- **통화는 항상 금액과 함께 다닌다**: `(amount_minor, currency)` 쌍을 값 객체로 묶고, 다른 통화끼리 더하면 예외를 던집니다. DB에서도 2.1절의 복합 FK로 강제합니다.
- **최소 단위 정수의 한계**: 이자는 `10,000 × 3.5% × 30/365 = 28.767…원`처럼 중간에 소수가 나옵니다. 환율·세율·할인 배분도 마찬가지입니다. 이 계산은 `BigDecimal`로 하고, **원장에 기록하는 순간에만** 최소 단위로 반올림합니다.

### 4.3 `BigDecimal`과 `DECIMAL(p, s)` — 반올림을 한 곳에서만

- `BigDecimal`은 십진수를 정확히 표현하지만, `divide`처럼 순환소수가 되는 연산은 `ArithmeticException`을 던집니다. `MathContext`나 `scale`·`RoundingMode`를 명시합니다.
- **반올림 정책을 코드 한 곳에서 정한다**: 금융에서는 `RoundingMode.HALF_EVEN`(은행가 반올림)을 기본으로 씁니다. `HALF_UP`과 계산서 한 장 차이로 정산 파일이 어긋나므로, 정책을 문서화하고 버전을 붙입니다.
- **중간 계산은 정밀하게, 포스팅 경계에서만 확정한다**: 원장에 쓰는 값은 `setScale(scale, HALF_EVEN).movePointRight(scale).longValueExact()`로 변환합니다. `longValueExact()`는 소수점이 남거나 범위를 넘으면 예외를 던져 조용한 잘림을 막습니다.
- **`BigDecimal.equals`는 scale을 비교한다**: `new BigDecimal("1.0").equals(new BigDecimal("1.00"))`은 `false`입니다. 비교는 `compareTo`로 합니다.
- **배분(할인·수수료 분담)은 합계를 보존한다**: 100원을 3건에 비례 배분할 때 33.33씩 반올림하면 합계가 99원이 됩니다. 각 몫을 내림한 뒤 나머지를 최대 잔여(largest remainder) 방식으로 나눠 합계가 정확히 100원이 되게 합니다.

```java
public record Money(long minor, Currency currency) {

    public Money {
        Objects.requireNonNull(currency, "currency");
    }

    public Money plus(Money other) {
        requireSameCurrency(other);
        return new Money(Math.addExact(minor, other.minor), currency);   // 넘치면 ArithmeticException
    }

    public Money minus(Money other) {
        requireSameCurrency(other);
        return new Money(Math.subtractExact(minor, other.minor), currency);
    }

    public BigDecimal toDecimal() {
        return BigDecimal.valueOf(minor, currency.getDefaultFractionDigits());
    }

    /** BigDecimal을 최소 단위로 확정하는 유일한 경계. 반올림은 여기서 HALF_EVEN으로만 한다. */
    public static Money fromDecimal(BigDecimal amount, Currency currency) {
        int scale = currency.getDefaultFractionDigits();   // KRW 0, USD 2, KWD 3
        long minor = amount.setScale(scale, RoundingMode.HALF_EVEN)
                           .movePointRight(scale)
                           .longValueExact();               // 소수점이 남거나 범위 초과면 예외
        return new Money(minor, currency);
    }

    private void requireSameCurrency(Money other) {
        if (!currency.equals(other.currency)) {
            throw new IllegalArgumentException(
                    "currency mismatch: " + currency + " vs " + other.currency);
        }
    }
}
```

`java.util.Currency.getDefaultFractionDigits()`는 ISO 4217의 소수 자릿수를 돌려줍니다(KRW·JPY 0, USD·EUR 2, KWD·BHD 3). 특수 통화(예: CLF 4자리)까지 다뤄야 하면 이 값도 명시적 표로 관리합니다.

### 4.4 JSON과 API 경계

- **Jackson의 `DeserializationFeature.ACCEPT_FLOAT_AS_INT`는 기본 활성**입니다. `{"amountMinor": 100.9}`가 조용히 100이 됩니다. 반드시 비활성화하고, 금액 필드는 정수만 받습니다.

```java
JsonMapper mapper = JsonMapper.builder()
        .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT)
        .build();
```

- 응답은 `{"amountMinor": 10000, "currency": "KRW"}`처럼 정수+통화 코드로 보내거나, 10진 문자열 `"100.00"`으로 보냅니다. 브라우저 JavaScript의 `Number`는 `double`이므로 큰 금액은 문자열로 주고받는 편이 안전합니다.
- 입력 검증은 경계에서 합니다. 금액은 0이면 안 되고(분개 라인), 통화 코드는 3자리 대문자, 계정 통화와 일치해야 합니다. 검증 실패 응답은 [Spring Boot 예외 처리와 RFC 9457 Problem Details 실무 설계](/posts/spring-boot-error-handling-problem-details/)의 `ProblemDetail` 형식으로 `type`·`detail`을 주면 클라이언트가 분기하기 쉽습니다.

### 4.5 Spring Boot 포스팅 서비스

원장 쓰기는 다음 순서를 한 트랜잭션 안에서 수행합니다.

1. 계정 ID를 중복 제거하고 **오름차순 정렬**한다.
2. 이미 같은 `idempotency_key`가 있으면 기존 전표 ID를 돌려준다.
3. 정렬된 순서로 계정 행을 하나씩 `FOR NO KEY UPDATE`로 잠근다.
4. `ledger_transactions`를 INSERT하고, 분개를 INSERT하고, `account_balances`를 갱신한다.
5. 커밋한다. 이때 deferred 제약 트리거가 차대 합계와 분개 개수를 검증한다.

```java
@Service
public class LedgerPostingService {

    private static final int MAX_ATTEMPTS = 4;

    private final JdbcClient jdbc;
    private final TransactionTemplate tx;

    public long post(PostingCommand command) {
        List<Long> accountIds = command.legs().stream()
                .map(PostingLeg::accountId)
                .distinct()
                .sorted()                        // 데드락 방지: 항상 오름차순
                .toList();

        for (int attempt = 1; ; attempt++) {
            try {
                // 시도마다 새 트랜잭션을 연다. 재시도는 실패한 트랜잭션 바깥에서 돈다
                return tx.execute(status -> postOnce(command, accountIds));
            } catch (ConcurrencyFailureException e) {
                // 40P01 데드락, 40001 직렬화 실패, 55P03 lock_timeout
                if (attempt >= MAX_ATTEMPTS) {
                    throw e;
                }
                sleepWithJitter(attempt);    // 20ms, 40ms, 80ms + 0~50% 지터
            } catch (DuplicateKeyException e) {
                // 동시에 같은 idempotency_key가 들어온 경우: 먼저 커밋한 전표를 돌려준다
                return findTransactionId(command.idempotencyKey())
                        .orElseThrow(() -> e);
            }
        }
    }

    private long postOnce(PostingCommand command, List<Long> sortedAccountIds) {
        var existing = jdbc.sql("""
                SELECT id FROM ledger_transactions WHERE idempotency_key = ?
                """)
                .param(command.idempotencyKey())
                .query(Long.class)
                .optional();
        if (existing.isPresent()) {
            return existing.get();
        }

        for (Long accountId : sortedAccountIds) {
            jdbc.sql("""
                    SELECT id FROM ledger_accounts
                     WHERE id = ? FOR NO KEY UPDATE
                    """)
                .param(accountId)
                .query(Long.class)
                .single();
        }

        long txnId = jdbc.sql("""
                INSERT INTO ledger_transactions
                    (idempotency_key, status, effective_at, posted_at)
                VALUES (?, 'posted', ?, now())
                RETURNING id
                """)
                .param(command.idempotencyKey())
                .param(command.effectiveAt())
                .query(Long.class)
                .single();

        for (PostingLeg leg : command.legs()) {
            jdbc.sql("""
                    INSERT INTO ledger_entries
                        (transaction_id, account_id, currency, amount_minor)
                    VALUES (?, ?, ?, ?)
                    """)
                .param(txnId)
                .param(leg.accountId())
                .param(command.currency().getCurrencyCode())
                .param(leg.amountMinor())
                .update();

            if (leg.amountMinor() > 0) {
                jdbc.sql("""
                        UPDATE account_balances
                           SET posted_debit_minor = posted_debit_minor + ?,
                               updated_at = now()
                         WHERE account_id = ?
                        """)
                    .param(leg.amountMinor())
                    .param(leg.accountId())
                    .update();
            } else {
                jdbc.sql("""
                        UPDATE account_balances
                           SET posted_credit_minor = posted_credit_minor + ?,
                               updated_at = now()
                         WHERE account_id = ?
                        """)
                    .param(-leg.amountMinor())
                    .param(leg.accountId())
                    .update();
            }
        }
        return txnId;
    }

    private Optional<Long> findTransactionId(String idempotencyKey) {
        return jdbc.sql("SELECT id FROM ledger_transactions WHERE idempotency_key = ?")
                .param(idempotencyKey)
                .query(Long.class)
                .optional();
    }

    private void sleepWithJitter(int attempt) {
        long base = 20L << (attempt - 1);              // 20, 40, 80ms
        long jitter = ThreadLocalRandom.current().nextLong(base / 2 + 1);
        try {
            Thread.sleep(base + jitter);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted while retrying ledger post", e);
        }
    }
}
```

- **`ConcurrencyFailureException`은 Spring의 데이터 접근 예외 번역이 `40P01`·`40001`·`55P03`을 묶어 주는 상위 타입**입니다. 정확히 어떤 SQLSTATE를 재시도할지는 예외의 원인 `SQLException.getSQLState()`를 로그로 남겨 확인합니다.
- **멱등성 조회는 최종 판정이 아니다.** 두 요청이 동시에 "없음"을 보고 둘 다 INSERT를 시도하면 하나가 `DuplicateKeyException`을 받습니다. 그때 이미 커밋된 전표를 찾아 반환합니다.
- **잔액 `CHECK` 위반은 재시도 대상이 아니다.** 잔액 부족(`23514`)은 요청 자체가 거절되어야 하는 비즈니스 오류입니다. 재시도 루프에서 잡지 않고 그대로 올려 보내 도메인 예외로 변환합니다.
- **`@Transactional` 자기 호출을 피한다.** 같은 빈의 메서드를 `@Transactional`로 부르면 프록시를 타지 않습니다. `TransactionTemplate`을 쓰면 재시도 루프와 트랜잭션 경계가 코드에 그대로 드러납니다.
- **잔액 캐시가 필요 없는 핫 계정**은 `account_balances` UPDATE를 생략하고 2.5절의 샤딩·집계 전략을 씁니다.

## 5. 3자 대사 파이프라인

### 5.1 내부 원장, PSP 정산 파일, 은행 입금

결제 대사는 세 출처를 맞춥니다.

- **내부 원장**: `ledger_transactions`/`ledger_entries`의 전표. 건별 결제 금액과 수수료 분개가 있습니다.
- **PSP 정산 파일**: 카드사·PG가 보내는 정산 명세. 건별 캡처·환불·수수료와 배치 지급(payout) 합계가 있습니다.
- **은행 입금 내역**: PSP가 실제로 우리 계좌에 넣은 돈. 보통 여러 건을 합친 순액(net) 한 줄입니다.

세 출처가 다른 이유는 정상입니다. PSP는 건별 수수료를 떼고 환불·차지백·예치금(reserve)을 상계해서 순액을 송금합니다. 그래서 내부 원장의 10건과 PSP 정산 파일의 10건, 그리고 은행 입금 1건이 **금액은 다르지만 설명 가능**해야 합니다. 대사는 "금액이 같은지"가 아니라 "차이가 **어디서 왔는지** 설명되는지"를 검증하는 일입니다.

### 5.2 적재와 정규화 — 원본 보관, 멱등 재적재

```sql
-- PSP 정산 파일에서 정규화한 한 줄
CREATE TABLE settlement_records (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider     TEXT        NOT NULL,              -- card_acquirer, pg_a, pg_b
  file_id      TEXT        NOT NULL,
  external_ref TEXT        NOT NULL,              -- PSP 거래 ID
  kind         TEXT        NOT NULL
               CHECK (kind IN ('capture', 'refund', 'fee', 'payout', 'chargeback')),
  amount_minor BIGINT      NOT NULL,
  currency     CHAR(3)     NOT NULL,
  settled_at   TIMESTAMPTZ NOT NULL,
  raw_hash     BYTEA       NOT NULL,
  UNIQUE (provider, file_id, external_ref, kind)
);

-- 은행 입금 내역
CREATE TABLE bank_lines (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bank_account TEXT        NOT NULL,
  bank_ref     TEXT        NOT NULL,
  amount_minor BIGINT      NOT NULL,
  currency     CHAR(3)     NOT NULL,
  credited_at  TIMESTAMPTZ NOT NULL,
  UNIQUE (bank_account, bank_ref)
);

-- 대사 결과 한 건
CREATE TABLE reconciliation_cases (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_date     DATE        NOT NULL,
  internal_txn_id   BIGINT      REFERENCES ledger_transactions (id),
  psp_record_id     BIGINT      REFERENCES settlement_records (id),
  bank_line_id      BIGINT      REFERENCES bank_lines (id),
  match_status      TEXT        NOT NULL
                    CHECK (match_status IN ('MATCHED', 'MATCHED_TOLERANCE', 'PENDING', 'EXCEPTION')),
  exception_type    TEXT        CHECK (exception_type IN (
                      'AMOUNT_MISMATCH', 'TIMING_GAP', 'MISSING_PSP_RECORD',
                      'MISSING_BANK_CREDIT', 'FX_VARIANCE', 'DUPLICATE', 'UNKNOWN_TRANSACTION')),
  match_delta_minor BIGINT      NOT NULL DEFAULT 0,   -- 내부 금액 - 외부 금액, 부호 유지
  rule_id           TEXT,
  rule_version      TEXT,
  resolved_at       TIMESTAMPTZ,
  CHECK (match_status <> 'MATCHED' OR match_delta_minor = 0),
  CHECK (match_status <> 'MATCHED_TOLERANCE' OR (rule_id IS NOT NULL AND rule_version IS NOT NULL)),
  CHECK (match_status <> 'EXCEPTION' OR exception_type IS NOT NULL)
);
```

- **파일 단위 멱등성**: 같은 `file_id`를 다시 올려도 `UNIQUE` 제약과 파일 해시로 중복 적재를 막습니다. 원본 파일과 `raw_hash`는 보관하되 행 해시·파일 해시는 재처리 판단에 씁니다.
- **`match_delta_minor`는 부호 있는 정수**이고 **0이 아니면 반드시 사유가 있어야 합니다**. `AMOUNT_MISMATCH`인데 delta가 0이거나, `MATCHED`인데 delta가 0이 아닌 행이 있으면 대사 로직의 버그입니다. 조용히 통과시키는 코드를 금지하는 것이 대사 시스템의 핵심 규칙입니다.
- **허용 오차 규칙은 행에 버전을 박는다**: "환율 반올림 1원 이내 허용" 같은 규칙이 통과하면 `rule_id`·`rule_version`을 케이스에 남겨, 나중에 규칙이 바뀌어도 과거 판정을 재현할 수 있게 합니다.
- **금액은 대사 통화 기준으로 비교한다**: 원 거래 통화와 정산 통화가 다르면 두 금액을 모두 보관하고(5.5절), 비교는 같은 통화끼리 합니다.

### 5.3 단계별 매칭 — 1:1, 합산, 허용 오차, 수동

1. **1:1 정확 일치**: PSP `external_ref`와 내부 전표 참조 ID, 금액, 통화가 모두 같으면 `MATCHED`. 가장 많고 가장 빠른 경로입니다.
2. **1:N / N:1 배치 합산**: PSP 배치 지급 1건이 내부 결제 N건의 합(마이너스 수수료·환불)과 같으면 매칭합니다. 내부 원장에서 **원금·수수료·환불·예치금을 분해**해 PSP payout 줄의 구성 항목과 하나하나 맞춘 다음, 합계를 다시 확인합니다. 합계만 같다고 통과시키면 수수료 분개가 빠진 것을 못 잡습니다.
3. **허용 오차 규칙**: 반올림·환율·수수료 차이로 delta가 있지만 규칙 범위 안이면 `MATCHED_TOLERANCE`로 기록합니다. 위반이면 다음 단계.
4. **수동 검토**: 위 세 단계에서 설명되지 않으면 `EXCEPTION`/`BREAK`로 큐에 넘기고 담당자가 확인합니다. 수동 해결도 `resolved_at`과 사유를 남깁니다.

```mermaid
flowchart TD
  A["PSP 정산 파일 수신 (CSV)"] --> N["공급자별 어댑터로 공통 스키마 정규화"]
  B["은행 입금 내역 수신"] --> N
  C["내부 원장: posted 전표와 분개"] --> M1["1단계: 1:1 정확 일치 (참조 ID, 금액, 통화)"]
  N --> M1
  M1 -->|"일치"| OK["MATCHED, match_delta_minor = 0"]
  M1 -->|"합산으로 설명 가능"| M2["2단계: 1:N / N:1 배치 합산 (원금, 수수료, 환불, 예치금 분해)"]
  M2 -->|"일치"| OK
  M2 -->|"허용 오차 내"| M3["3단계: 허용 오차 규칙 적용 (rule_id, rule_version 기록)"]
  M3 -->|"충족"| TOL["MATCHED_TOLERANCE, delta와 규칙 기록"]
  M3 -->|"미충족"| M4["4단계: 수동 검토 큐"]
  M1 -->|"미일치"| W{"정산 시차 창(T+1~T+3 영업일) 안인가?"}
  M2 -->|"미일치"| W
  W -->|"예"| P["PENDING 또는 TIMING_GAP"]
  W -->|"아니오"| X["EXCEPTION 또는 BREAK 승격"]
  P -->|"다음 영업일 재대사"| M1
  M4 --> X
```

예를 들어 10,000원 결제 10건, 건당 수수료 300원이면 PSP payout은 `100,000 − 3,000 = 97,000원`, 은행 입금은 97,000원 한 줄입니다. 내부 원장의 결제 전표 10건(각 고객 예치금 차변 10,000, 판매자 대기금 대변 9,700, 수수료 수익 대변 300)과 PSP 파일의 capture 10줄·fee 10줄·payout 1줄, 은행 줄 1건을 합산 매칭으로 연결합니다. 이때 내부 대기금 9,700 × 10 = 97,000원이 payout·은행 줄과 일치하는지가 판정 기준입니다.

### 5.4 정산 시차(T+1~T+3) — 창 안은 정상, 창 밖은 예외

- 결제는 오늘, PSP 정산 파일은 T+1, 은행 입금은 T+2~T+3 영업일에 도착하는 것이 정상입니다. 그래서 **예상 정산일(`expected_settle_date`)을 먼저 계산**하고, 그 날짜 전에는 미일치를 예외로 올리지 않습니다.
- 창 안의 미일치는 `PENDING` 또는 `TIMING_GAP`으로 두고 매일 재대사합니다. 창을 넘기면 `EXCEPTION`/`BREAK`로 승격하고 대시보드에 연령(aging)을 표시합니다.
- 영업일 계산에는 공급자·시장별 **휴일 캘린더**와 컷오프 시각이 필요합니다. 토요일 결제가 월요일에 정산되고, 연휴 전 컷오프 이후 결제는 하루 더 밀립니다.
- 정산 시차와 실제 오류를 구분하지 않으면 대시보드가 노이즈로 가득 차고, 진짜 누락(`MISSING_BANK_CREDIT`)이 묻힙니다.

### 5.5 환전(FX) 건

거래 통화와 정산 통화가 다르면 **두 금액을 모두 저장**합니다.

- 원 거래 통화 금액(예: USD 100.00)과 정산 통화 금액(예: KRW 137,500)을 각각 컬럼으로 둡니다. 어느 한쪽만 저장하고 환율로 역산하면 나중에 환율이 바뀌었을 때 숫자가 재현되지 않습니다.
- **은행 대사는 정산 통화 기준**으로 수행합니다. 은행 계좌에 원화가 들어오므로 원화 입금 줄과 원화 정산 금액을 맞춥니다.
- 적용 환율과 출처(PSP 고시 환율, 자체 환율, 기준 시각)를 함께 저장합니다. 환율 차이로 생긴 델타는 `FX_VARIANCE` 예외이거나 허용 오차 규칙 대상이고, 손익은 환차손·환차익 계정에 분개합니다.
- 표시 통화와 정산 통화가 같은데 수수료만 다른 통화로 청구되면 각 통화별로 분개를 만들고, 통화별 zero-sum을 지킵니다(2.2절).

### 5.6 예외 유형 7종

| 예외 유형 | 정의 | 흔한 원인 | 처리 |
|---|---|---|---|
| `AMOUNT_MISMATCH` | 같은 거래인데 금액이 다름 | 수수료 계산·반올림 차이, 부분 캡처 | delta 기록, 규칙 위반이면 수동 검토 |
| `TIMING_GAP` | 시차 창 안에서 아직 안 온 항목 | T+1~T+3 정상 지연, 휴일 | `PENDING` 유지, 매일 재대사 |
| `MISSING_PSP_RECORD` | 내부엔 있는데 PSP 파일에 없음 | PSP 누락, 배치 미수신, 참조 ID 불일치 | PSP 문의, 원인 자료 첨부 |
| `MISSING_BANK_CREDIT` | PSP 정산엔 있는데 은행 입금이 없음 | 송금 지연, 계좌 오류, PSP 보류 | 은행·PSP 확인, 창 초과 시 승격 |
| `FX_VARIANCE` | 환율 차이로 정산 금액이 다름 | 환율 기준 시각 차이, 고시 환율 차이 | 허용 오차 규칙과 환차손익 분개 |
| `DUPLICATE` | 같은 거래가 두 번 나타남 | 파일 재수신, 재시도 중복 기록 | 중복 적재 방지, 멱등 키 확인 |
| `UNKNOWN_TRANSACTION` | 외부엔 있는데 내부 전표가 없음 | 원장 누락, 다른 서비스에서 기록 | 원장 역추적, 필요 시 보정 전표 |

예외마다 **소유자(누가 처리하는가)**와 **SLA**를 정합니다. `TIMING_GAP`은 시스템이 자동으로 닫고, `MISSING_*`는 PSP·은행 대외 확인이 필요하며, `AMOUNT_MISMATCH`는 대부분 개발팀이 계산 로직을 봐야 합니다.

### 5.7 운영 — 매일 정해진 시각에, 결과는 남기고

- 대사는 [Spring Batch 대용량 배치 실무 설계](/posts/spring-batch-large-scale-design/) 같은 배치 잡으로 매일 돌립니다. 입력 파일별로 잡 실행 ID를 남겨 어느 파일이 어느 판정을 만들었는지 추적합니다.
- **알림 기준**: `EXCEPTION` 건수, 미해결 연령, delta 합계(금액 기준), `MISSING_BANK_CREDIT` 건수. 건수만 보지 말고 금액 합계도 봅니다.
- **원장 무결성 점검도 같은 배치에 넣습니다**: 통화별 zero-sum 위반(제약이 있으면 0이어야 함), 잔액 캐시 드리프트(2.3절 쿼리), 역분개 중복.
- 운영자 수동 전표는 별도 계정과목·사유 코드를 붙이고 감사 로그를 남깁니다. 수동 전표도 같은 zero-sum 트리거와 잠금 규칙을 통과해야 합니다.

## 6. TigerBeetle 0.18 비교와 도입 체크리스트

### 6.1 TigerBeetle은 무엇을 대신해 주는가

TigerBeetle은 **금융 거래 원장만을 위해 만든 OLTP 데이터베이스**입니다. 테이블은 사실상 `Account`와 `Transfer` 두 개이고, SQL 대신 전용 클라이언트 API로 계좌를 만들고 이체를 제출합니다.

- **엄격한 직렬성(strict serializability)**: 모든 이체를 단일 코어에서 하나씩 실행한 것처럼 순서를 정합니다. 격리 수준 선택이 없습니다.
- **append-only 불변 로그**: 이체는 수정·삭제하지 않습니다. 정정은 역방향 이체(또는 `void_pending_transfer`)로 합니다.
- **end-to-end 멱등성**: 클라이언트가 만든 128비트 `id`가 각 이체의 유일 키이고, 같은 `id`는 한 번만 처리됩니다. 재시도 루프가 있어도 중복 반영이 없습니다.
- **두 단계 pending 이체**: `flags.pending`으로 예약하고 `flags.post_pending_transfer`로 확정, `flags.void_pending_transfer`로 해제합니다. `AMOUNT_MAX`(2^128−1)를 넣으면 예약 금액 전액을 확정하고, 더 작은 금액을 넣으면 부분 확정 후 나머지를 복원합니다. `timeout`으로 만료를 걸 수 있습니다.
- **연결 이체(linked transfers)**: `flags.linked`를 붙인 이벤트 체인은 모두 성공하거나 모두 실패합니다(실패한 첫 이벤트만 고유 오류, 나머지는 `linked_event_failed`). 마지막 이벤트에는 `linked`를 붙이면 `linked_event_chain_open` 오류입니다. 복식부기의 "차변과 대변이 함께 기록된다"를 API 차원에서 보장하는 장치입니다.
- **계정별 카운터**: 계정에 `debits_pending`·`debits_posted`·`credits_pending`·`credits_posted`가 있습니다. 잔액은 정상 방향에 따라 `debits_posted − credits_posted`(자산·비용) 또는 그 반대(부채·자본·수익)로 계산합니다.
- **`ledger` 필드**: 계정을 자산 종류별로 묶는 32비트 식별자입니다. 같은 `ledger`의 계정끼리만 이체할 수 있어서, 통화별로 ledger 번호를 나누는 식으로 다중 통화를 모델링합니다.
- **VSR 합의와 HLC 타임스탬프**: 시스템 시계 동기화에 의존하지 않고 리더가 타임스탬프를 붙입니다.

제약도 분명합니다. TigerBeetle에는 SQL 조인·임의 조회가 없습니다. 읽기는 `lookup_accounts`, `lookup_transfers`, `get_account_transfers`, `get_account_balances`, `query_transfers` 같은 제한 API이고, 분석·리포팅용 데이터는 CDC로 내보내 별도 저장소에 쌓아야 합니다. 그래서 실무에서는 "원장은 TigerBeetle, 메타데이터·조회·리포팅은 PostgreSQL"인 하이브리드가 자주 나옵니다.

### 6.2 릴리스 0.18.2까지 — 운영자가 봐야 할 변경

2026년 12월 기준 CHANGELOG의 최신은 **0.18.2(2026-12-18)**입니다. GitHub Releases 페이지의 게시물은 글 작성 시점에 **0.18.1(2026-12-10 게시, CHANGELOG 상 2026-12-07)**까지 올라와 있으니, 배포 파이프라인은 CHANGELOG와 Releases를 둘 다 확인해야 합니다.

- **0.18.2 (2026-12-18)**: 핫 LSM 경로를 인라인해 스택 복사·할당을 제거 — 벤치마크 **+6.6%**, 코드 크기 +8KB(+0.23%). `repair_sync_timeout`을 **1초**로 줄여 복제본 따라잡기 가속. macOS `setsockopt`의 처리되지 않던 `EINVAL` 수정. 클라이언트 라이브러리를 **PIC(position-independent code)**로 컴파일해 공유 라이브러리에 링크 가능. 문서 개선.
- **0.18.1 (2026-12-07)**: Linux 클라이언트의 **epoll 등록 버그** 수정(OS 최대 TCP 버퍼가 작으면 0.18.0 클라이언트가 끊길 수 있었음). 같은 `expires_at`을 공유하는 다수 이체가 만료 시각 전에 만료되는 버그 수정. 손상된 AOF 파일 머지 버그 수정. Python 클라이언트 배치 인코딩 성능 개선. 지원 하한: **클라이언트 0.16.4 이상, 업그레이드 가능한 레플리카 0.17.7 이상**.
- **0.18.0 (2026-11-27)**: **Rust 클라이언트 공개**와 `*_reusable` API(`create_transfers_reusable` 등, 요청·응답 버퍼를 재사용해 암묵적 할당 제거). Linux 클라이언트가 **io_uring에서 epoll로 전환** — Docker·containerd 기본 seccomp가 `io_uring` 시스템 호출을 막는 환경 대응. `expire_pending_transfers` 메트릭 추가. **import + CDC + pending 만료**를 함께 쓰면 CDC가 일부 이벤트를 놓칠 수 있던 버그 수정(업그레이드 후 CDC를 처음부터 재생하면 누락분 복구, `imported_event_timestamp_must_not_regress` 등). 업그레이드 가능한 레플리카 하한은 0.17.6.
- **0.17.9 (2026-07, CHANGELOG 07-03·GitHub 게시 07-06)**: LSM Forest의 unique keys 변경을 롤백(#3810, 호환성 문제 #3802).
- **0.17.0 (2026-04-10, GitHub 게시 04-13)**: `create_accounts`·`create_transfers`가 새 객체의 생성 타임스탬프를 반환해 추가 왕복 없이 전역 순서를 알 수 있게 됨.

버전 호환 규칙도 기억해야 합니다. **클라이언트는 같은 릴리스 이상의 레플리카와만 호환**되고, 새 릴리스의 "Oldest supported client version" 하한을 따릅니다. 클라이언트를 먼저 올리면 구 레플리카와 통하지 않으므로, 레플리카를 먼저 올리고 클라이언트를 올리는 순서가 기본입니다. 운영 클러스터는 보통 6개 레플리카로 배포합니다.

### 6.3 PostgreSQL 원장 vs TigerBeetle

| 항목 | PostgreSQL 원장 | TigerBeetle 0.18.x |
|---|---|---|
| 데이터 모델 | 임의 테이블·조인·뷰 | `Account`와 `Transfer` 두 객체 |
| 격리 | READ COMMITTED / REPEATABLE READ / SERIALIZABLE 선택 | 엄격 직렬성 하나(단일 코어 순서) |
| 동시성 제어 | 행 잠금, 락 순서, 제약, 재시도 | 내부 직렬화, 애플리케이션 락 불필요 |
| 멱등성 | `idempotency_key UNIQUE` | 128비트 `id` + 최대 1회 처리 |
| 금액 | `BIGINT` 최소 단위 / `NUMERIC` | 128비트 부호 없는 정수(u128) |
| 다중 통화 | 통화 컬럼 + 복합 FK | `ledger` 필드로 자산 분리 |
| 예약·확정 | `pending` 상태와 대기 금액 컬럼 | `flags.pending` / `post` / `void` / `timeout` |
| 연결 원자성 | 한 트랜잭션 | `flags.linked` 이벤트 체인 |
| 조회·리포팅 | SQL 자유 | 제한 API, CDC 내보내기 |
| 운영 | 익숙한 RDBMS, 백업·복구 도구 | 전용 바이너리·클러스터, VSR 합의 |
| 적합한 규모 | 대부분의 서비스 | 핫 계정 경합이 극단적인 대규모 OLTP |

### 6.4 선택 기준 — 대부분은 PostgreSQL로 시작한다

```mermaid
flowchart TD
  A["원장 요구사항을 정리한다: 거래량, 핫 계정, 조회 패턴, 팀 운영 역량"] --> B{"초당 수천~수만 건 이상 쓰기가 단일 핫 계정에 몰리는가?"}
  B -->|"아니오"| C["PostgreSQL 원장: 4테이블 + 제약 + 정렬 락 + 멱등성 키로 충분"]
  B -->|"예"| D{"복잡한 SQL 조회와 메타데이터를 같은 곳에서 다뤄야 하는가?"}
  D -->|"예"| E["하이브리드: OLTP 원장은 TigerBeetle, 메타데이터와 리포팅은 PostgreSQL (CDC 동기화)"]
  D -->|"아니오"| F["TigerBeetle 단독 도입 검토, 리포팅용 CDC 파이프라인은 별도 설계"]
  C --> G["어느 쪽이든 대사 파이프라인과 역분개 규칙을 먼저 갖춘다"]
  E --> G
  F --> G
```

- **PostgreSQL로 시작하라**: 대부분의 커머스·SaaS는 초당 수백~수천 건 수준이고, 잔액·정산·리포팅을 SQL 한 곳에서 다루는 이점이 큽니다. 잔액 캐시를 계정별로 나누고 핫 계정만 샤딩하면 충분합니다(2.5절). 이 글의 스키마·제약·락 순서·재시도가 그 출발점입니다.
- **TigerBeetle을 검토할 때**: 초당 수천~수만 건 이상이 소수 핫 계정에 몰리고, 엄격 직렬성과 불변 원장을 전용 OLTP 엔진으로 보장받고 싶을 때입니다. 애플리케이션이 잠금 순서와 격리 수준을 직접 다루지 않아도 되고, 128비트 id 멱등성과 pending 이체가 기본 제공됩니다.
- **하이브리드**: 원장의 쓰기 경로는 TigerBeetle로 두고, 주문·상품·계정 메타데이터·리포팅은 PostgreSQL에 둡니다. 이때 두 저장소의 정합성은 CDC나 outbox로 맞추고([Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)), 대사는 "TigerBeetle 원장 ↔ PSP 정산 ↔ 은행 입금"으로 같습니다.
- **분산 락으로 대신하지 말 것**: 원장의 직렬화는 [분산 락 실무 설계](/posts/distributed-lock-design/)의 Redis 락이나 [MySQL InnoDB 락과 데드락 실무](/posts/mysql-innodb-locks-and-deadlocks/)의 갭 락으로 해결할 문제가 아니라, 제약과 행 잠금 순서, 또는 전용 원장 엔진으로 푸는 문제입니다.

### 6.5 도입·전환 체크리스트

**모델·정책**

- [ ] 계정과목표(chart of accounts)와 계정별 `category`·`normal_balance`·`currency`·`allow_negative`를 문서화했다.
- [ ] 통화별 소수 자릿수와 반올림 정책(`HALF_EVEN` 등)에 버전을 붙이고, 포스팅 경계 한 곳에서만 반올림한다.
- [ ] 정정은 역분개로만 하고, 역분개 전표는 원 전표당 한 번만 허용한다.
- [ ] 회계 기간 마감(`effective_at` 컷오프)과 마감 후 정정 절차를 정했다.

**스키마·제약**

- [ ] 통화 일치를 복합 외래키로 강제했다(`ledger_accounts (id, currency)`).
- [ ] 전표당 분개 2개 이상, 통화별 합계 0을 커밋 시점 DEFERRABLE 트리거로 강제했다.
- [ ] `idempotency_key` 유니크와 역분개 부분 유니크 인덱스가 있다.
- [ ] 음수 불가 계정은 잔액 캐시의 `CHECK` 제약으로 막고, 핫 계정은 캐시 생략 또는 서브계정 샤딩을 결정했다.
- [ ] 잔액 캐시 드리프트 검사와 주기적 재구축 절차가 있다.

**동시성·운영**

- [ ] 계정 행은 항상 ID 오름차순으로, `FOR NO KEY UPDATE`로 잠근다.
- [ ] `40P01`·`40001`·`55P03`만 트랜잭션 바깥에서 지터 백오프로 재시도하고, 잔액 부족 같은 비즈니스 오류는 재시도하지 않는다.
- [ ] `lock_timeout`·`statement_timeout`·`idle_in_transaction_session_timeout`을 설정했다.
- [ ] 외부 결제사 호출은 DB 잠금 밖에서 하고, outbox·멱등성 키로 재시도 안전성을 확보했다.
- [ ] 교착·재시도·락 대기·대사 예외를 모니터링하고 알림 기준을 정했다.

**대사·전환**

- [ ] 3자(내부 원장·PSP 정산 파일·은행 입금) 적재가 파일 단위로 멱등하고, `match_delta_minor`에 부호와 사유가 남는다.
- [ ] 1:1 → 합산 → 허용 오차(규칙 버전 기록) → 수동 검토 순서와 시차 창(T+n 영업일)을 구현했다.
- [ ] FX 건은 거래 통화·정산 통화 금액과 환율을 모두 저장하고 정산 통화 기준으로 은행과 대사한다.
- [ ] TigerBeetle 전환이면: 클라이언트·레플리카 버전 호환표, 6 레플리카 배포, 128비트 id 생성기(유일성 보장), pending 만료, CDC 내보내기 경로를 확인했다.
- [ ] 전환은 기존 원장과 병행 기록(shadow ledger) → 기간 마감 경계에서 컷오버 → 과거 기간 대사 재현 순으로 한다. 전환 기간에도 대사 배치를 양쪽에서 돌려 합계가 같은지 확인한다.

### 6.6 마무리

복식부기 원장의 핵심은 "차변과 대변이 같다"는 한 줄이고, 결제 정산의 핵심은 "차이가 어디서 왔는지 설명된다"는 한 줄입니다. PostgreSQL에서는 이를 4개 테이블, 복합 외래키, 커밋 시점 zero-sum 트리거, `FOR NO KEY UPDATE` 정렬 잠금, `BIGINT` 최소 단위와 `BigDecimal` 경계 반올림, 3자 대사 파이프라인으로 구현합니다. 거래량과 핫 계정 경합이 PostgreSQL의 한계를 넘기 시작하면, TigerBeetle 0.18.x의 엄격 직렬성·pending 이체·연결 이체·128비트 id 멱등성을 검토하되, 대사 파이프라인과 역분개 규칙은 어느 쪽이든 먼저 갖춰야 합니다.
