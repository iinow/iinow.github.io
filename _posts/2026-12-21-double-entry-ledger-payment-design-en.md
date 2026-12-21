---
layout: post
title: "Double-Entry Ledger and Payment Reconciliation in Practice — PostgreSQL, Lock Ordering, Money Precision, and TigerBeetle 0.18"
summary: "Double-entry ledger schema, zero-sum triggers, FOR NO KEY UPDATE lock ordering, BIGINT and BigDecimal money, three-way reconciliation, and TigerBeetle 0.18.2."
image: /img/og/double-entry-ledger-payment-design-en.png
image_alt: "Double-Entry Ledger and Payment Reconciliation in Practice — PostgreSQL, Lock Ordering, Money Precision, and TigerBeetle 0.18"
category: Dev
lang: en
ref: double-entry-ledger-payment-design
permalink: /en/posts/double-entry-ledger-payment-design/
---

<dl class="facts">
  <div><dt>TigerBeetle</dt><dd>0.18.2</dd></div>
  <div><dt>Money unit</dt><dd>BIGINT</dd></div>
  <div><dt>Reconcile</dt><dd>3-Way</dd></div>
  <div><dt>Precision</dt><dd>0.00</dd></div>
</dl>

Payment incidents rarely come from "a calculation was wrong". They come from **modeling, concurrency, precision, or settlement timing**. Two requests read the same balance at once and each deducts it, leaving a negative balance. Rounding is applied separately at each step and the total is off by one cent. The card network's settlement file and the bank credit agree, but a fee entry is missing from the internal ledger, so the reconciliation stays open for days. Unit tests seldom catch these; they surface after the first settlement file arrives in production.

This article uses **PostgreSQL 19** (2026-11-19), **TigerBeetle 0.18.2** (2026-12-18), and **Java 25 / Spring Boot 4.2** as of December 2026 to lay out how to design a double-entry ledger and payment reconciliation to the point where it actually runs, in six parts.

1. Double-entry principles and immutability — debits and credits, five account classes, reversals
2. A PostgreSQL schema and constraints — four tables, currency-matching FKs, a commit-time zero-sum trigger, snapshot traps
3. Concurrency and lock ordering — lost updates, `FOR NO KEY UPDATE`, deadlock retries, hot accounts
4. Money precision and multi-currency — `long` minor units, `BigDecimal`, ISO 4217, Spring Boot code
5. A three-way reconciliation pipeline — internal ledger, PSP settlement file, bank credit, timing windows, seven exception types
6. TigerBeetle 0.18 compared and an adoption checklist — when to pick it over PostgreSQL, and how to migrate

Deduplicating the requests themselves builds on the `Idempotency-Key` and PostgreSQL unique constraints covered in [API Idempotency Key Design in Practice](/en/posts/idempotency-key-design/). For keeping external payment provider calls out of the ledger transaction, see [Transactional Outbox Pattern in Practice](/en/posts/transactional-outbox-pattern/) and [Saga Pattern and Distributed Transactions in Practice](/en/posts/saga-pattern-distributed-transaction-design/).

## 1. Double-Entry Principles and Immutability

### 1.1 Where a single balance column breaks down

The simplest wallet table has one column, `balance BIGINT`. It works at first. It breaks in three places.

- **It cannot explain itself**: when a balance is off by one cent, you cannot tell which transaction caused it. You have history, but without debit/credit pairs you cannot reconstruct which leg is missing.
- **Half a transaction gets written**: a withdrawal succeeds but the fee entry is missing, or a refund is recorded without offsetting the original transaction. Single-entry bookkeeping cannot structurally prevent a missing leg.
- **It is exposed to concurrency**: if another request slips between `SELECT`, check, and `UPDATE`, the balance goes negative (section 3). A single balance column that every request updates is also exactly where hot-account contention concentrates.

Double-entry bookkeeping prevents all three **at the model level**. Every transaction is recorded as at least two lines (entries), and total debits always equal total credits. If one line is missing, the totals do not balance and the commit itself fails.

### 1.2 Debits, credits, five account classes, normal balance

The five account classes and their normal balances are as follows.

| Class | Meaning | Normal balance | Side that increases it | Example |
|---|---|---|---|---|
| Asset | What the company owns | Debit (D) | Debit | Funds awaiting PG settlement, bank deposits |
| Liability | What the company owes | Credit (C) | Credit | Customer deposits, merchant payable |
| Equity | Owners' stake | Credit (C) | Credit | Paid-in capital, retained earnings |
| Revenue | What the company earns | Credit (C) | Credit | Platform fee revenue |
| Expense | What the company spends | Debit (D) | Debit | Payment fees, FX losses |

So the accounting equation is `assets = liabilities + equity`, and including revenue and expense it becomes **total debits = total credits**. The schema in this article signs the `amount_minor` of each entry line: **debits are positive, credits are negative**. The invariant "one journal entry sums to zero" then becomes a single expression, `SUM(amount_minor) = 0`.

For example, a 10,000 KRW payment from a customer deposit with a 9,700 KRW merchant settlement and a 300 KRW fee is recorded like this.

| Account | Class | Debit (+) | Credit (−) |
|---|---|---:|---:|
| Customer deposit | Liability | 10,000 | |
| Merchant payable | Liability | | 9,700 |
| Platform fee revenue | Revenue | | 300 |
| **Total** | | **10,000** | **10,000** |

A debit to a liability account reduces the liability (drawing down the customer deposit). A credit to a liability increases it (the amount owed to the merchant). Posting against the normal balance is not an anomaly; it is the normal way to record a decrease.

### 1.3 Ledger, transaction, entry

Split the vocabulary into three layers.

- **Ledger**: the book holding the chart of accounts and all entries.
- **Transaction (journal entry)**: one economic event. One row in `ledger_transactions`, carrying the idempotency key, effective time, status, and reversal target.
- **Entry (line)**: a debit or credit line under the transaction. A row in `ledger_entries`, with account, currency, and signed amount.

This separation matters because it gives **atomicity and explainability per transaction**. One transaction in a settlement file maps to one internal transaction, and unfolding it shows exactly why that amount exists (principal, fee, refund).

### 1.4 Immutability (append-only) and reversals

Once an entry is written, it is **never changed**. No `UPDATE`, no `DELETE`. When an operator asks "please change that entry to 100", you do not edit the original entry; you add a new transaction with lines of the opposite sign. This is a **reversal**.

- A reversal transaction points to the original via `reverses_id`, and its entry amounts flip the sign of the original.
- Each original transaction can be reversed only once (partial unique index). This blocks the accident of reversing the same mistake twice and restoring the original by flip-flop.
- If the correction is not a reversal but a genuinely different transaction, reverse and then post a new transaction with the right amounts.
- A transaction in a closed accounting period is not touched; `effective_at` places it in that period. Corrections are posted in the current period while pointing at the old transaction via `reverses_id`.

With these rules the ledger becomes a **replayable log**. Folding entries as of any point restores the balance, and the correction history stays in the audit trail.

### 1.5 A balance is a projection

A balance you read is the result of folding `ledger_entries` per account. For performance you may cache that result in `account_balances`, but **the source of truth is always the entries**. If the cache disagrees with the entries, the cache is wrong, and a periodic check must compare the two to catch drift (section 2.4). Forget this distinction and someone will be tempted to "fix the balance table" directly, and at that moment the ledger's immutability is gone.

## 2. A PostgreSQL Schema and Constraints

### 2.1 The four tables

Start with `ledger_accounts`, `ledger_transactions`, `ledger_entries`, and `account_balances`.

```sql
-- 1. Chart of accounts. category and normal_balance must agree or the account itself is wrong
CREATE TABLE ledger_accounts (
  id             BIGINT      PRIMARY KEY,
  code           TEXT        NOT NULL UNIQUE,     -- e.g. user_wallet, merchant_payable, platform_fee
  name           TEXT        NOT NULL,
  category       TEXT        NOT NULL
                 CHECK (category IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  normal_balance CHAR(1)     NOT NULL CHECK (normal_balance IN ('D', 'C')),
  currency       CHAR(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  allow_negative BOOLEAN     NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, currency),                          -- target of the composite foreign key
  CHECK ((category IN ('asset', 'expense')) = (normal_balance = 'D'))
);

-- 2. Transaction header
CREATE TABLE ledger_transactions (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  idempotency_key TEXT        NOT NULL UNIQUE,    -- a retried request is applied once
  status          TEXT        NOT NULL DEFAULT 'posted'
                  CHECK (status IN ('pending', 'posted', 'voided')),
  effective_at    TIMESTAMPTZ NOT NULL,           -- which accounting period it belongs to
  posted_at       TIMESTAMPTZ,
  reverses_id     BIGINT      REFERENCES ledger_transactions (id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (reverses_id IS NULL OR reverses_id <> id),
  CHECK ((status = 'posted') = (posted_at IS NOT NULL))
);

-- One reversal per original transaction
CREATE UNIQUE INDEX ledger_transactions_one_reversal
    ON ledger_transactions (reverses_id)
 WHERE reverses_id IS NOT NULL;

-- 3. Entry lines. amount_minor is positive for debit, negative for credit
CREATE TABLE ledger_entries (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transaction_id BIGINT      NOT NULL REFERENCES ledger_transactions (id),
  account_id     BIGINT      NOT NULL,
  currency       CHAR(3)     NOT NULL,
  amount_minor   BIGINT      NOT NULL CHECK (amount_minor <> 0),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- the database rejects an entry whose currency differs from its account's currency
  FOREIGN KEY (account_id, currency) REFERENCES ledger_accounts (id, currency)
);

CREATE INDEX ledger_entries_transaction_idx ON ledger_entries (transaction_id);
CREATE INDEX ledger_entries_account_idx     ON ledger_entries (account_id, id);
```

There are four design points.

- **Currency matching is enforced by a foreign key.** `ledger_accounts.id` is already a primary key and could be referenced alone, but we deliberately add `UNIQUE (id, currency)` and reference it from `ledger_entries (account_id, currency)` as a composite foreign key. A USD entry landing on a KRW account becomes a database error instead of an application bug. Never create an amount column without a currency column.
- **The unique constraint on the transaction is the final arbiter of idempotency.** An application "does it exist?" read can let two racing requests both pass. `idempotency_key UNIQUE` makes the second INSERT fail, so the operation is applied once ([API Idempotency Key Design in Practice](/en/posts/idempotency-key-design/)).
- **Reversals only once, via a partial unique index.** The `WHERE reverses_id IS NOT NULL` index leaves ordinary transactions (NULL) out of the constraint.
- **Status and timestamps stay consistent.** A `posted` transaction must have `posted_at`; `pending` and `voided` must not. One `CHECK` line enforces it.

### 2.2 Commit-time zero-sum validation — a DEFERRABLE constraint trigger

"The entries of one transaction sum to zero and there are at least two of them" is an invariant the database should enforce. The trouble is that an application INSERTs entries **one line at a time**. After the first line the sum is not zero, so an immediate trigger always fails.

PostgreSQL's `CREATE CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED` postpones the trigger to **commit time**. At commit all entries of the transaction are visible, so the sum and the count can be checked.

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

  -- Each currency must sum to zero. If one transaction mixes KRW and USD, check each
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

- A constraint trigger must be `AFTER ... FOR EACH ROW`. For a transaction with N entries it fires N times at commit, but the check is idempotent so the result is the same.
- It re-reads the whole transaction by `NEW.transaction_id`, so it validates regardless of entry order.
- If the commit fails, the balance cache updates and the transaction header in the same transaction roll back with it. There is no partial state such as "entries written but the balance unchanged".
- For bulk loads (`COPY`), either state `SET CONSTRAINTS ledger_txn_balanced DEFERRED` explicitly or replace the trigger with a post-load verification query.

### 2.3 The balance cache and CHECK constraints

`account_balances` exists for read speed and for **enforcing non-negative balances**. The key point is that a `CHECK` constraint cannot look at another table, so the account's `normal_balance` and `allow_negative` are duplicated into this table as immutable columns.

```sql
-- 4. Balance projection (cache). The source of truth is ledger_entries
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

- A **non-negative account** such as a customer wallet sets `allow_negative = false`, and `CHECK (allow_negative OR available_minor >= 0)` rejects a negative value at the moment of `UPDATE`. The application check and the database constraint guard it twice.
- **Available balance** is the normal balance minus pending amounts. A credit-normal account (liability) subtracts pending debits; a debit-normal account (asset) subtracts pending credits.
- Account settings (`normal_side`, `allow_negative`) are immutable. To change them, create a new account. Otherwise the balance cache and the account definition drift apart.
- `fillfactor = 70` lets a frequently updated row get HOT updates within the same page more easily ([PostgreSQL Index Design in Practice](/en/posts/postgresql-index-design/)).
- Periodically compare the folded entries against the cache.

```sql
-- Drift check: find accounts whose cache differs from the folded entries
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

### 2.4 The snapshot trap — `id` order is not commit order

A common batch job "reads only entries with `id > :last_id` since the last snapshot and folds the balance". If the boundary is the time represented by `ledger_transactions.id` or `ledger_entries.id`, you get a **permanent gap**.

Transaction A gets id 100 and has not committed yet. Transaction B gets id 101 and commits first. The batch reads up to `max(id) = 101` and commits. Then A commits and id 100 appears, but a batch that only reads "after 101" never sees 100. Sequence/IDENTITY values are **assignment order**, not **commit order**.

The fix is to take the boundary from time or a snapshot rather than an id.

- **Use the `effective_at` cutoff of a closed accounting period**: a closed period means no transaction for that period will commit late (guaranteed by the closing procedure). Then `effective_at < :period_end` is a safe fold boundary.
- **For an open state, wait until no transaction older than `pg_snapshot_xmin(pg_current_snapshot())` remains**: once every transaction in progress at the reference snapshot has finished, folding cannot miss a lower id that committed late.
- **Use the locked `account_balances` row as the reference**: a real-time available balance should come from the cache while holding that account row's lock, not from folding entries (section 3).

### 2.5 Hot accounts and sub-account sharding

A fee revenue account that every payment passes through, or a card-network settlement account, concentrates locks and updates on one `account_balances` row. Customer wallets are split per user and see little contention, but a fee account takes thousands of updates per second.

- **Drop the cache**: for a hot account, do not keep an `account_balances` row; fold `ledger_entries` partitioned by `effective_at` when needed. Principal and fee totals often do not need a real-time available balance.
- **Shard into sub-accounts**: split into `platform_fee_0 .. platform_fee_15` and choose one per transaction via `hash(transaction_id) % 16`. Each is a real account and each transaction still sums to zero. Reports sum the 16 sub-accounts. The chart of accounts grows, but one hot row stops being the bottleneck for the lock queue.
- **Aggregate into batches**: items that do not need real time, like fee settlement, can be aggregated per time window or count into one transaction instead of one per item. Then reconciliation against settlement files must match on batch totals rather than per item (section 5.3).

```mermaid
flowchart TD
  T["ledger_transactions row: idempotency_key UNIQUE"] --> E1["ledger_entries: customer deposit debit +10,000"]
  T --> E2["ledger_entries: merchant payable credit -9,700"]
  T --> E3["ledger_entries: fee revenue credit -300"]
  E1 --> Z["sum per currency = 0, entries >= 2 (DEFERRABLE trigger checks at commit)"]
  E2 --> Z
  E3 --> Z
  Z --> B["account_balances update: only accounts locked in sorted order"]
  B --> R["corrections are never UPDATE; add a reversal transaction pointing to reverses_id"]
```

## 3. Concurrency and Lock Ordering

### 3.1 Lost update — between reading, checking, and writing

```sql
-- Do not do this
SELECT available_minor FROM account_balances WHERE account_id = 42;
-- (application checks 9,800 <= 10,000)
UPDATE account_balances
   SET posted_debit_minor = posted_debit_minor + 9800
 WHERE account_id = 42;
```

If two requests both read `available_minor = 10,000` and both pass the 9,800 check, the last UPDATE wins and 20,000 is deducted. Even if the balance column going negative trips the `CHECK` and fails the second request, it fails only after the first has already committed.

There are two ways out.

- **Conditional UPDATE**: `UPDATE account_balances SET ... WHERE account_id = 42 AND available_minor >= 9800 RETURNING ...` makes check and write atomic in one statement. It is the shortest and fastest for a simple deduction.
- **Lock the row, then process**: `SELECT ... FOR NO KEY UPDATE` locks the account row, then you check balance, limits, and state, then write the entries. This is required when you handle several accounts, several invariants, or pending transitions (post, void).

### 3.2 Why `FOR NO KEY UPDATE`, not `FOR UPDATE`

PostgreSQL has four row lock modes (`FOR KEY SHARE`, `FOR SHARE`, `FOR NO KEY UPDATE`, `FOR UPDATE`). When `ledger_entries` references `ledger_accounts` by foreign key, PostgreSQL takes a **`FOR KEY SHARE`** lock on the parent row on INSERT.

`FOR UPDATE` **conflicts** with `FOR KEY SHARE`. While you hold a `FOR UPDATE` lock on an account row, every other transaction inserting an entry that references that account waits. `FOR NO KEY UPDATE`, by contrast, does not conflict with `FOR KEY SHARE`: it is an ordinary update that does not change key values, so there is no reason to block foreign-key references.

| Lock mode | Conflicts with another `FOR NO KEY UPDATE` | Conflicts with `FOR KEY SHARE` | Use |
|---|---|---|---|
| `FOR KEY SHARE` | No | No | Foreign key checks |
| `FOR NO KEY UPDATE` | Yes | **No** | Balance and state updates; the default here |
| `FOR UPDATE` | Yes | Yes | Row deletion or key changes; not needed in this schema |

In short: lock account rows with `FOR NO KEY UPDATE`, and let entry INSERTs take only `FOR KEY SHARE` on the parent through FK checks. This keeps the lock queue from growing needlessly.

### 3.3 Lock ordering — ascending id, one row at a time

When an A→B transfer and a B→A transfer arrive together, A locks account A, B locks account B, and each waits for the other: a deadlock (`40P01`). The fix is simple. **Sort the account ids to lock and lock them in that order.** Both transactions lock the smaller id first, so no cycle forms.

```sql
-- Lock one row at a time in the order the caller sorted. When locking several rows in
-- one statement, verify with EXPLAIN that ORDER BY also controls the actual lock order
SELECT id, allow_negative
  FROM ledger_accounts
 WHERE id = $1
   FOR NO KEY UPDATE;
```

A single statement locking several accounts, `WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE`, may lock rows before sorting depending on the plan. To rely on bulk locking, check the plan to confirm `LockRows` runs above `Sort`, not below it. For an ordinary transfer touching two or three accounts, locking one row at a time is predictable and cheap. With many accounts, enforce deduplication and sorting in the application.

### 3.4 Isolation levels — READ COMMITTED with explicit locks vs SERIALIZABLE

- **READ COMMITTED (default)**: after waiting, `SELECT ... FOR UPDATE`/`FOR NO KEY UPDATE` re-reads the latest updated row. So an explicit "lock, check the latest balance, write" prevents lost updates. Logic that reads several statements and decides without locking is still exposed to races.
- **SERIALIZABLE**: detects serialization anomalies and rolls the **whole** transaction back with `40001` (serialization_failure). The application must retry the entire transaction; `SERIALIZABLE` without retry creates outages. Unless you have a complex invariant over several accounts' balances, limits, and states at once, `READ COMMITTED` + sorted row locks + constraints is easier to reason about and is not slow.

### 3.5 Deadlock and timeout safety nets

Sorted locking eliminates most deadlocks, but mixed paths (operator adjustments, batch settlement, schema changes) still produce them.

- **Deadlock (`40P01`) and serialization failure (`40001`) require rolling back the whole transaction and retrying.** Retries must run outside the transaction, so avoid catching inside `@Transactional` and re-calling through self-invocation whose proxy is bypassed. Use the `TransactionTemplate` pattern from [Spring @Transactional Pitfalls in Practice](/en/posts/spring-transactional-pitfalls/).
- **Set a short `lock_timeout`** (for example `SET LOCAL lock_timeout = '2s'`) and include timeout (`55P03`) in the retry set. `statement_timeout` and `idle_in_transaction_session_timeout` are safety nets that break long lock queues.
- **Retry with jittered backoff** so that retries bunched at the same instant do not create another deadlock.
- **`idempotency_key` is the final defense** against a retry being applied twice. When a retry re-submits an attempt that already committed, catch `DuplicateKeyException` and return the existing transaction id.

```mermaid
sequenceDiagram
  participant S as LedgerPostingService
  participant DB as PostgreSQL
  S->>DB: BEGIN (READ COMMITTED)
  S->>DB: SET LOCAL lock_timeout = 2s
  S->>S: dedupe account ids and sort ascending (example 10, 20)
  S->>DB: SELECT id FROM ledger_accounts WHERE id = 10 FOR NO KEY UPDATE
  DB-->>S: lock account 10
  S->>DB: SELECT id FROM ledger_accounts WHERE id = 20 FOR NO KEY UPDATE
  DB-->>S: lock account 20 (always the same order as 10 first)
  S->>DB: SELECT id FROM ledger_transactions WHERE idempotency_key = ?
  DB-->>S: if absent continue, if present return the existing id
  S->>DB: INSERT INTO ledger_transactions ... RETURNING id
  S->>DB: UPDATE account_balances SET posted_debit_minor = ... WHERE account_id = 10
  S->>DB: UPDATE account_balances SET posted_credit_minor = ... WHERE account_id = 20
  S->>DB: INSERT INTO ledger_entries debit 10000 and credit 10000
  S->>DB: COMMIT (DEFERRABLE trigger verifies sum 0)
  DB-->>S: COMMIT succeeded
  Note over S,DB: on 40P01 deadlock or 40001 serialization failure roll back all and retry with jittered backoff
```

### 3.6 Pending transitions (authorize, capture) and the external call boundary

Card payments that "reserve first and confirm later" are split into two steps.

1. **Pending transaction**: at authorization, reserve the amount as a pending debit (`pending_debit_minor`) so the customer's available balance drops. Status is `pending`.
2. **Post/void transaction**: on capture, move the pending amount into the posted balance (`pending_debit_minor` down, `posted_debit_minor` up); on cancel or expiry, release only the pending amount. Record it as a separate transaction and state transition, not as `reverses_id`.

Never call an external payment provider or card network while holding a database lock. Break the flow into "call the authorization API, store the response, write the ledger", and put an **idempotency key on the provider request as well** to handle timeouts with no response. Instead of calling the provider inside the ledger transaction, align external calls and internal state with the outbox in [Transactional Outbox Pattern in Practice](/en/posts/transactional-outbox-pattern/) and the retry rules in [API Idempotency Key Design in Practice](/en/posts/idempotency-key-design/). Compensation flows across order, payment, and settlement services follow the same philosophy as the compensation entries in [Saga Pattern and Distributed Transactions in Practice](/en/posts/saga-pattern-distributed-transaction-design/).

## 4. Money Precision and Multi-Currency

### 4.1 Never use `float`/`double`

IEEE 754 binary floating point cannot represent decimal fractions exactly. `0.1 + 0.2` is not `0.3`, and unless a decimal string is used, `0.10000000000000000555…` is what gets parsed. When a JSON parser reads a number as a `double`, precision is gone at that moment. Money must never touch `float`/`double` at the API boundary, the database, or in messages.

### 4.2 `long` minor units + `BIGINT` is the default

Most ledgers store **the integer minor unit of the currency** in a `long` and a `BIGINT`. KRW and JPY have 0 decimal places so one won is the minor unit; USD and EUR have 2; Kuwaiti dinar and Bahraini dinar have 3 (ISO 4217).

| Currency example | Decimal places | Stored value for 1.00 |
|---|---:|---:|
| KRW, JPY | 0 | 1 |
| USD, EUR | 2 | 100 |
| KWD, BHD | 3 | 1,000 |

- **Range**: `BIGINT` is roughly ±9.22×10^18 — 9,223 trillion KRW. Use `Math.addExact` / `subtractExact` / `multiplyExact` so overflow becomes an exception instead of a silent wrap.
- **Currency always travels with the amount**: wrap `(amount_minor, currency)` in a value object that throws when adding different currencies. The database enforces the same thing through the composite FK in section 2.1.
- **Limits of integer minor units**: interest like `10,000 × 3.5% × 30/365 = 28.767…` produces fractions mid-calculation, as do FX rates, tax rates, and discount allocation. Do that arithmetic in `BigDecimal`, and round to the minor unit **only at the moment of posting to the ledger**.

### 4.3 `BigDecimal` and `DECIMAL(p, s)` — round in one place only

- `BigDecimal` represents decimals exactly, but an operation like `divide` that yields a repeating decimal throws `ArithmeticException`. State `MathContext` or `scale` with `RoundingMode`.
- **Decide the rounding policy in one place in the code**: finance usually uses `RoundingMode.HALF_EVEN` (banker's rounding). A one-invoice difference from `HALF_UP` makes settlement files disagree, so document the policy and version it.
- **Compute at full precision, commit at the posting boundary**: the value written to the ledger is converted with `setScale(scale, HALF_EVEN).movePointRight(scale).longValueExact()`. `longValueExact()` throws when a fraction remains or the range is exceeded, preventing silent truncation.
- **`BigDecimal.equals` compares scale**: `new BigDecimal("1.0").equals(new BigDecimal("1.00"))` is `false`. Compare with `compareTo`.
- **Allocation (discounts, fee splits) must preserve the total**: when 100 yen is split proportionally across three items, rounding each to 33.33 leaves 99. Floor each share, then distribute the remainder by the largest-remainder method so the total is exactly 100.

```java
public record Money(long minor, Currency currency) {

    public Money {
        Objects.requireNonNull(currency, "currency");
    }

    public Money plus(Money other) {
        requireSameCurrency(other);
        return new Money(Math.addExact(minor, other.minor), currency);   // overflow throws
    }

    public Money minus(Money other) {
        requireSameCurrency(other);
        return new Money(Math.subtractExact(minor, other.minor), currency);
    }

    public BigDecimal toDecimal() {
        return BigDecimal.valueOf(minor, currency.getDefaultFractionDigits());
    }

    /** The only boundary that turns a BigDecimal into minor units. Rounding is HALF_EVEN, here only. */
    public static Money fromDecimal(BigDecimal amount, Currency currency) {
        int scale = currency.getDefaultFractionDigits();   // KRW 0, USD 2, KWD 3
        long minor = amount.setScale(scale, RoundingMode.HALF_EVEN)
                           .movePointRight(scale)
                           .longValueExact();               // throws on leftover fraction or overflow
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

`java.util.Currency.getDefaultFractionDigits()` returns the ISO 4217 decimal places (KRW and JPY 0, USD and EUR 2, KWD and BHD 3). If you need special currencies (for example CLF with 4), keep that value in an explicit table too.

### 4.4 JSON and API boundaries

- **Jackson's `DeserializationFeature.ACCEPT_FLOAT_AS_INT` is enabled by default**, so `{"amountMinor": 100.9}` silently becomes 100. Disable it and accept only integers for amount fields.

```java
JsonMapper mapper = JsonMapper.builder()
        .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT)
        .build();
```

- Send responses as integer plus currency code, like `{"amountMinor": 10000, "currency": "KRW"}`, or as a decimal string `"100.00"`. A browser's JavaScript `Number` is a `double`, so passing large amounts as strings is safer.
- Validate at the boundary: an entry amount must not be zero, the currency code must be three uppercase letters, and it must match the account currency. For validation failures, using the `ProblemDetail` format from [Spring Boot Error Handling and RFC 9457 Problem Details in Practice](/en/posts/spring-boot-error-handling-problem-details/) with `type` and `detail` makes client branching easy.

### 4.5 A Spring Boot posting service

A ledger write performs the following inside one transaction.

1. Deduplicate account ids and **sort ascending**.
2. If the same `idempotency_key` exists, return the existing transaction id.
3. Lock account rows one at a time in the sorted order with `FOR NO KEY UPDATE`.
4. INSERT `ledger_transactions`, INSERT entries, and update `account_balances`.
5. Commit. The deferred constraint trigger verifies the debit/credit sum and the entry count.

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
                .sorted()                        // deadlock prevention: always ascending
                .toList();

        for (int attempt = 1; ; attempt++) {
            try {
                // Each attempt opens a fresh transaction. Retries run outside the failed one
                return tx.execute(status -> postOnce(command, accountIds));
            } catch (ConcurrencyFailureException e) {
                // 40P01 deadlock, 40001 serialization failure, 55P03 lock_timeout
                if (attempt >= MAX_ATTEMPTS) {
                    throw e;
                }
                sleepWithJitter(attempt);    // 20ms, 40ms, 80ms plus 0-50% jitter
            } catch (DuplicateKeyException e) {
                // the same idempotency_key arrived concurrently: return whichever committed first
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

- **`ConcurrencyFailureException` is the Spring data-access parent that groups `40P01`, `40001`, and `55P03`.** Log the cause `SQLException.getSQLState()` to confirm which SQLSTATEs you are actually retrying.
- **The idempotency read is not the final word.** Two requests can both see "absent" and both INSERT; one gets `DuplicateKeyException`. In that case find and return the already-committed transaction.
- **A balance `CHECK` violation is not retryable.** Insufficient funds (`23514`) is a business error that should reject the request. Do not catch it in the retry loop; let it propagate and translate it into a domain exception.
- **Avoid `@Transactional` self-invocation.** Calling a method on the same bean does not go through the proxy. `TransactionTemplate` puts the retry loop and transaction boundary in plain sight.
- **Hot accounts without a balance cache** skip the `account_balances` UPDATE and use the sharding or folding strategy from section 2.5.

## 5. A Three-Way Reconciliation Pipeline

### 5.1 Internal ledger, PSP settlement file, bank credit

Payment reconciliation matches three sources.

- **Internal ledger**: `ledger_transactions`/`ledger_entries`. Per-transaction payment amount and fee entries.
- **PSP settlement file**: the statement sent by the card network or PG. Per-item captures, refunds, and fees, plus batch payout totals.
- **Bank credits**: the money the PSP actually put into our account. Usually one line for the net amount of many items.

The three sources differing is normal. The PSP deducts per-item fees, nets refunds, chargebacks, and reserves, and transfers a net amount. So ten internal transactions, ten lines in the PSP settlement file, and one bank credit must be **different amounts that are explainable**. Reconciliation is not checking "are the amounts equal"; it verifies that "the difference is **explained by where it came from**".

### 5.2 Ingestion and normalization — keep raw, idempotent reload

```sql
-- One normalized line from a PSP settlement file
CREATE TABLE settlement_records (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider     TEXT        NOT NULL,              -- card_acquirer, pg_a, pg_b
  file_id      TEXT        NOT NULL,
  external_ref TEXT        NOT NULL,              -- PSP transaction id
  kind         TEXT        NOT NULL
               CHECK (kind IN ('capture', 'refund', 'fee', 'payout', 'chargeback')),
  amount_minor BIGINT      NOT NULL,
  currency     CHAR(3)     NOT NULL,
  settled_at   TIMESTAMPTZ NOT NULL,
  raw_hash     BYTEA       NOT NULL,
  UNIQUE (provider, file_id, external_ref, kind)
);

-- Bank credit lines
CREATE TABLE bank_lines (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bank_account TEXT        NOT NULL,
  bank_ref     TEXT        NOT NULL,
  amount_minor BIGINT      NOT NULL,
  currency     CHAR(3)     NOT NULL,
  credited_at  TIMESTAMPTZ NOT NULL,
  UNIQUE (bank_account, bank_ref)
);

-- One reconciliation outcome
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
  match_delta_minor BIGINT      NOT NULL DEFAULT 0,   -- internal amount - external amount, signed
  rule_id           TEXT,
  rule_version      TEXT,
  resolved_at       TIMESTAMPTZ,
  CHECK (match_status <> 'MATCHED' OR match_delta_minor = 0),
  CHECK (match_status <> 'MATCHED_TOLERANCE' OR (rule_id IS NOT NULL AND rule_version IS NOT NULL)),
  CHECK (match_status <> 'EXCEPTION' OR exception_type IS NOT NULL)
);
```

- **Idempotency per file**: re-uploading the same `file_id` is blocked by the `UNIQUE` constraint and the file hash. Keep the raw file and `raw_hash`, and use row hashes and the file hash to decide reprocessing.
- **`match_delta_minor` is a signed integer, and a non-zero value must have a reason.** An `AMOUNT_MISMATCH` row with delta 0, or a `MATCHED` row with non-zero delta, is a bug in the matching logic. Forbidding silent passes is the core rule of a reconciliation system.
- **Tolerance rules are versioned on the row**: when a rule like "allow FX rounding within 1 won" passes, record `rule_id` and `rule_version` on the case so older decisions stay reproducible after the rule changes.
- **Compare in the reconciliation currency**: when transaction and settlement currencies differ, store both amounts (section 5.5) and compare like currency with like.

### 5.3 Staged matching — 1:1, aggregate, tolerance, manual

1. **1:1 exact match**: PSP `external_ref`, internal transaction reference id, amount, and currency all match → `MATCHED`. The largest and fastest path.
2. **1:N / N:1 batch aggregation**: when one PSP payout batch equals the sum of N internal payments (minus fees and refunds), match them. In the internal ledger, **decompose principal, fees, refunds, and reserves** and match each component against the PSP payout line, then verify the total again. Matching only on the total would miss a missing fee entry.
3. **Tolerance rules**: a delta from rounding, FX, or fee differences within a rule's bound becomes `MATCHED_TOLERANCE`. Out of bounds goes to the next stage.
4. **Manual review**: anything the first three stages cannot explain goes to an `EXCEPTION`/`BREAK` queue for an owner to inspect. Manual resolution also records `resolved_at` and a reason.

```mermaid
flowchart TD
  A["Receive PSP settlement file (CSV)"] --> N["Normalize to a common schema via provider adapters"]
  B["Receive bank credit lines"] --> N
  C["Internal ledger: posted transactions and entries"] --> M1["Stage 1: 1:1 exact match (reference id, amount, currency)"]
  N --> M1
  M1 -->|"match"| OK["MATCHED, match_delta_minor = 0"]
  M1 -->|"explainable by aggregation"| M2["Stage 2: 1:N / N:1 batch aggregation (split principal, fee, refund, reserve)"]
  M2 -->|"match"| OK
  M2 -->|"within tolerance"| M3["Stage 3: tolerance rule (record rule_id, rule_version)"]
  M3 -->|"satisfied"| TOL["MATCHED_TOLERANCE, record delta and rule"]
  M3 -->|"not satisfied"| M4["Stage 4: manual review queue"]
  M1 -->|"no match"| W{"Inside the settlement timing window (T+1 to T+3 business days)?"}
  M2 -->|"no match"| W
  W -->|"yes"| P["PENDING or TIMING_GAP"]
  W -->|"no"| X["Promote to EXCEPTION or BREAK"]
  P -->|"re-reconcile next business day"| M1
  M4 --> X
```

For example, ten 10,000 KRW payments with a 300 KRW fee each give a PSP payout of `100,000 − 3,000 = 97,000` and one bank credit line of 97,000. Link the ten internal payment transactions (each: customer deposit debit 10,000, merchant payable credit 9,700, fee revenue credit 300), ten capture lines and ten fee lines plus one payout line in the PSP file, and one bank line through aggregate matching. The test is whether internal payable 9,700 × 10 = 97,000 matches the payout and bank lines.

### 5.4 Settlement timing (T+1 to T+3) — inside the window is normal, outside is an exception

- Payment today, PSP settlement file on T+1, bank credit on T+2 to T+3 business days is normal. So **compute `expected_settle_date` first** and do not raise an exception before that date.
- Unmatched items inside the window stay `PENDING` or `TIMING_GAP` and are re-reconciled daily. Past the window they are promoted to `EXCEPTION`/`BREAK` and shown with aging on a dashboard.
- Business-day math needs a **holiday calendar** per provider and market, and cutoff times. A Saturday payment settles Monday; a payment after the pre-holiday cutoff slips a day.
- If you do not separate settlement timing from real errors, the dashboard fills with noise and genuine omissions (`MISSING_BANK_CREDIT`) get buried.

### 5.5 FX transactions

When the transaction currency differs from the settlement currency, **store both amounts**.

- Keep the original transaction amount (for example USD 100.00) and the settlement currency amount (for example KRW 137,500) in separate columns. Storing one side and deriving the other from a rate means the numbers cannot be reproduced when the rate later changes.
- **Bank reconciliation runs in the settlement currency.** The bank account receives KRW, so match the KRW credit line against the KRW settlement amount.
- Store the applied rate and its source (PSP-quoted rate, own rate, reference time). The delta from a rate difference is an `FX_VARIANCE` exception or a tolerance-rule case, and the gain or loss is posted to an FX loss or FX gain account.
- If the display and settlement currencies match but the fee is billed in another currency, create entries per currency and keep zero-sum per currency (section 2.2).

### 5.6 Seven exception types

| Exception type | Definition | Common cause | Handling |
|---|---|---|---|
| `AMOUNT_MISMATCH` | Same transaction, different amount | Fee calculation or rounding, partial capture | Record delta; manual review if a rule is violated |
| `TIMING_GAP` | Not yet arrived inside the timing window | Normal T+1 to T+3 delay, holiday | Keep `PENDING`, re-reconcile daily |
| `MISSING_PSP_RECORD` | In internal ledger, absent from PSP file | PSP omission, batch not received, reference mismatch | Contact PSP; attach evidence |
| `MISSING_BANK_CREDIT` | In PSP settlement, no bank credit | Transfer delay, wrong account, PSP hold | Check bank and PSP; promote past window |
| `FX_VARIANCE` | Settlement amount differs due to rate | Rate reference time, quoted rate difference | Tolerance rule and FX gain/loss entries |
| `DUPLICATE` | Same transaction appears twice | File re-sent, duplicate write during retry | Prevent duplicate ingestion, check idempotency key |
| `UNKNOWN_TRANSACTION` | On the external side, no internal transaction | Missing ledger write, written by another service | Trace the ledger; post an adjusting transaction if needed |

For each exception define an **owner** and an **SLA**. `TIMING_GAP` closes automatically; `MISSING_*` needs external contact with PSP or bank; `AMOUNT_MISMATCH` usually sends the engineering team to the calculation code.

### 5.7 Operations — at a fixed time daily, and keep the record

- Run reconciliation as a daily batch job, such as with [Spring Batch at Scale in Practice](/en/posts/spring-batch-large-scale-design/). Record a job execution id per input file so you can trace which file produced which decision.
- **Alert criteria**: `EXCEPTION` count, unresolved age, delta total (by amount), `MISSING_BANK_CREDIT` count. Do not watch only counts; also watch the sum of amounts.
- **Include ledger integrity checks in the same batch**: zero-sum violations per currency (must be 0 with the constraint in place), balance-cache drift (the query in section 2.3), and duplicate reversals.
- Operator manual transactions carry a dedicated account code and reason code and write an audit log. Manual transactions must pass the same zero-sum trigger and lock rules.

## 6. TigerBeetle 0.18 Compared and an Adoption Checklist

### 6.1 What TigerBeetle replaces

TigerBeetle is an **OLTP database built only for a financial transaction ledger**. There are effectively two objects, `Account` and `Transfer`, and instead of SQL you use a dedicated client API to create accounts and submit transfers.

- **Strict serializability**: it orders all transfers as if executed one by one on a single core. There is no isolation level to choose.
- **Append-only immutable log**: transfers are not modified or deleted. Corrections are reverse transfers (or `void_pending_transfer`).
- **End-to-end idempotency**: the client-generated 128-bit `id` is the unique key of each transfer, and the same `id` is processed only once. Retry loops never double-apply.
- **Two-phase pending transfers**: reserve with `flags.pending`, confirm with `flags.post_pending_transfer`, release with `flags.void_pending_transfer`. Passing `AMOUNT_MAX` (2^128−1) posts the full reserved amount; passing a smaller amount posts part and restores the remainder. A `timeout` makes it expire.
- **Linked transfers**: an event chain with `flags.linked` either all succeeds or all fails (the first failing event gets a specific error, the rest `linked_event_failed`). Setting `linked` on the last event yields `linked_event_chain_open`. This enforces "debit and credit are recorded together" at the API level.
- **Per-account counters**: accounts carry `debits_pending`, `debits_posted`, `credits_pending`, `credits_posted`. The balance is `debits_posted − credits_posted` for debit-normal accounts (asset, expense) or the reverse for credit-normal ones (liability, equity, revenue).
- **The `ledger` field**: a 32-bit identifier grouping accounts by asset kind. Only accounts on the same `ledger` can transact with each other, so you model multiple currencies by assigning a ledger number per currency.
- **VSR consensus and HLC timestamps**: it does not depend on synchronized system clocks; the leader assigns timestamps.

The limits are clear too. TigerBeetle has no SQL joins or arbitrary queries. Reads are the limited APIs such as `lookup_accounts`, `lookup_transfers`, `get_account_transfers`, `get_account_balances`, and `query_transfers`, and data for analytics and reporting must be exported via CDC into another store. So in practice a hybrid is common: "TigerBeetle for the ledger, PostgreSQL for metadata, queries, and reporting".

### 6.2 Up to 0.18.2 — what operators should notice

As of December 2026 the latest in the CHANGELOG is **0.18.2 (2026-12-18)**. At the time of writing the GitHub Releases page has published up to **0.18.1 (published 2026-12-10; CHANGELOG date 2026-12-07)**, so a deployment pipeline should check both the CHANGELOG and Releases.

- **0.18.2 (2026-12-18)**: inlined the hot LSM code path to eliminate stack copies and allocations — benchmark **+6.6%** at a code size cost of +8 KB (+0.23%). Reduced `repair_sync_timeout` to **1 second** to speed up replica catch-up. Fixed unhandled `EINVAL` from `setsockopt` on macOS. Compiled the client library as **PIC (position-independent code)** so it can link into shared libraries. Documentation improvements.
- **0.18.1 (2026-12-07)**: fixed the Linux client **epoll registration bug** (with a small OS maximum TCP buffer, 0.18.0 clients could disconnect). Fixed transfers sharing the exact same `expires_at` expiring before that time. Fixed a corrupted AOF file merge bug. Improved Python client batch encoding. Supported versions: **client 0.16.4 or newer, upgradable replica 0.17.7 or newer**.
- **0.18.0 (2026-11-27)**: **Rust client published** with `*_reusable` APIs (`create_transfers_reusable` and others; pass your own request/response buffers to remove an implicit allocation). Linux clients switched from **io_uring to epoll**, because Docker and containerd's default seccomp blocks `io_uring` syscalls. Added the `expire_pending_transfers` metric. Fixed the bug where combining **import, CDC, and pending transfer expiry** could make CDC miss some events (replaying CDC from scratch after upgrading recovers them; `imported_event_timestamp_must_not_regress`). Oldest upgradable replica is 0.17.6.
- **0.17.9 (July 2026; CHANGELOG 07-03, GitHub release 07-06)**: reverted the LSM Forest unique-keys change (#3810, compatibility issue #3802).
- **0.17.0 (2026-04-10; GitHub release 04-13)**: `create_accounts` and `create_transfers` return the creation timestamp of new objects, so the application learns the global order without an extra round trip.

Version compatibility rules matter too. **A client is compatible only with replicas of its own release or newer**, subject to the newer release's "Oldest supported client version". A newer client does not talk to an older replica, so the default order is replicas first, then clients. Production clusters usually deploy six replicas.

### 6.3 PostgreSQL ledger vs TigerBeetle

| Aspect | PostgreSQL ledger | TigerBeetle 0.18.x |
|---|---|---|
| Data model | Arbitrary tables, joins, views | Two objects: `Account` and `Transfer` |
| Isolation | Choose READ COMMITTED / REPEATABLE READ / SERIALIZABLE | Strict serializability only (single-core order) |
| Concurrency control | Row locks, lock order, constraints, retries | Internal serialization, no application locks needed |
| Idempotency | `idempotency_key UNIQUE` | 128-bit `id`, processed at most once |
| Amounts | `BIGINT` minor units / `NUMERIC` | Unsigned 128-bit integer (u128) |
| Multi-currency | Currency column plus composite FK | `ledger` field separates assets |
| Reserve and confirm | `pending` status and pending-amount columns | `flags.pending` / `post` / `void` / `timeout` |
| Linked atomicity | One transaction | `flags.linked` event chain |
| Queries and reporting | Free SQL | Limited APIs, CDC export |
| Operations | Familiar RDBMS, backup and restore tooling | Dedicated binary and cluster, VSR consensus |
| Fits at scale | Most services | Large OLTP with extreme hot-account contention |

### 6.4 Selection criteria — most teams start with PostgreSQL

```mermaid
flowchart TD
  A["Write down ledger needs: volume, hot accounts, query patterns, team operations skill"] --> B{"Do thousands to tens of thousands of writes per second hit a single hot account?"}
  B -->|"no"| C["PostgreSQL ledger: 4 tables, constraints, sorted locks, idempotency key are enough"]
  B -->|"yes"| D{"Do complex SQL queries and metadata need to live in the same place?"}
  D -->|"yes"| E["Hybrid: OLTP ledger on TigerBeetle, metadata and reporting on PostgreSQL (CDC sync)"]
  D -->|"no"| F["Consider TigerBeetle alone, with a separate CDC pipeline for reporting"]
  C --> G["Either way, build the reconciliation pipeline and reversal rules first"]
  E --> G
  F --> G
```

- **Start with PostgreSQL**: most commerce and SaaS services run at hundreds to thousands of transactions per second, and handling balances, settlement, and reporting in one SQL store is a large advantage. Splitting balance caches per account and sharding only the hot accounts is usually enough (section 2.5). The schema, constraints, lock order, and retries in this article are the starting point.
- **Consider TigerBeetle when**: thousands to tens of thousands of writes per second or more concentrate on a few hot accounts, and you want strict serializability and an immutable ledger guaranteed by a dedicated OLTP engine. The application no longer manages lock order and isolation levels, and 128-bit id idempotency and pending transfers come built in.
- **Hybrid**: keep the ledger write path on TigerBeetle and orders, products, account metadata, and reporting on PostgreSQL. Align the two stores with CDC or an outbox ([Transactional Outbox Pattern in Practice](/en/posts/transactional-outbox-pattern/)); reconciliation is still "TigerBeetle ledger ↔ PSP settlement ↔ bank credit".
- **Do not substitute a distributed lock**: ledger serialization is not a problem for Redis locks in [Distributed Lock Design in Practice](/en/posts/distributed-lock-design/) or gap locks in [MySQL InnoDB Locks and Deadlocks in Practice](/en/posts/mysql-innodb-locks-and-deadlocks/); it is solved by constraints and row-lock order, or by a dedicated ledger engine.

### 6.5 Adoption and migration checklist

**Model and policy**

- [ ] Documented the chart of accounts and each account's `category`, `normal_balance`, `currency`, and `allow_negative`.
- [ ] Versioned the decimal places per currency and the rounding policy (`HALF_EVEN` and so on), and round in only one place at the posting boundary.
- [ ] Corrections are reversals only, and a reversal transaction is allowed once per original.
- [ ] Defined accounting period close (`effective_at` cutoff) and the post-close correction procedure.

**Schema and constraints**

- [ ] Enforced currency matching with a composite foreign key (`ledger_accounts (id, currency)`).
- [ ] Enforced at least two entries per transaction and a zero sum per currency with a commit-time DEFERRABLE trigger.
- [ ] Have `idempotency_key` unique and the partial unique index for reversals.
- [ ] Non-negative accounts are blocked by a `CHECK` on the balance cache; hot accounts use no cache or sub-account sharding.
- [ ] Have a balance-cache drift check and a periodic rebuild procedure.

**Concurrency and operations**

- [ ] Always lock account rows in ascending id order with `FOR NO KEY UPDATE`.
- [ ] Retry only `40P01`, `40001`, and `55P03` outside the transaction with jittered backoff; never retry business errors like insufficient funds.
- [ ] Configured `lock_timeout`, `statement_timeout`, and `idle_in_transaction_session_timeout`.
- [ ] External provider calls happen outside database locks, with outbox and idempotency keys for retry safety.
- [ ] Monitor deadlocks, retries, lock waits, and reconciliation exceptions, with alert thresholds.

**Reconciliation and migration**

- [ ] Three-way ingestion (internal ledger, PSP settlement file, bank credits) is idempotent per file, and `match_delta_minor` keeps sign and reason.
- [ ] Implemented the 1:1 → aggregate → tolerance (versioned rule) → manual review order and a timing window (T+n business days).
- [ ] FX cases store transaction and settlement amounts and the rate, and reconcile with the bank in settlement currency.
- [ ] For a TigerBeetle move: verified the client/replica compatibility matrix, six-replica deployment, a 128-bit id generator (uniqueness), pending expiry, and the CDC export path.
- [ ] Migrate by writing a shadow ledger alongside the existing one → cut over at a period-close boundary → reproduce historical reconciliation. Run reconciliation batches on both sides during the transition and verify the totals match.

### 6.6 Closing

The core of a double-entry ledger is one sentence: "debits equal credits". The core of payment reconciliation is one sentence: "the difference is explained by where it came from". In PostgreSQL you implement this with four tables, a composite foreign key, a commit-time zero-sum trigger, sorted `FOR NO KEY UPDATE` locks, `BIGINT` minor units with `BigDecimal` boundary rounding, and a three-way reconciliation pipeline. When volume and hot-account contention outgrow PostgreSQL, consider TigerBeetle 0.18.x for strict serializability, pending transfers, linked transfers, and 128-bit id idempotency — but the reconciliation pipeline and reversal rules come first either way.
