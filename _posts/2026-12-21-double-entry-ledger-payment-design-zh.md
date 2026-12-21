---
layout: post
title: "支付与余额系统实战设计：PostgreSQL、并发控制、金额类型、三方核对与 TigerBeetle 0.18"
summary: "复式记账账本的表结构与 zero-sum 约束、FOR NO KEY UPDATE 锁顺序、BIGINT 与 BigDecimal 金额精度、三方核对流水线，以及 TigerBeetle 0.18.2 对比。"
image: /img/og/double-entry-ledger-payment-design-zh.png
image_alt: "支付与余额系统实战设计：PostgreSQL、并发控制、金额类型、三方核对与 TigerBeetle 0.18"
category: 开发
lang: zh
ref: double-entry-ledger-payment-design
permalink: /zh/posts/double-entry-ledger-payment-design/
---

<dl class="facts">
  <div><dt>TigerBeetle</dt><dd>0.18.2</dd></div>
  <div><dt>金额单位</dt><dd>BIGINT</dd></div>
  <div><dt>核对</dt><dd>三方</dd></div>
  <div><dt>精度</dt><dd>0.00</dd></div>
</dl>

支付事故大多不是“算错了”，而是出在 **建模、并发、精度、结算时点** 中的某一处。两个请求同时读出同一个余额并各自扣减，余额就变成负数；每一步分别四舍五入，合计就差了一分钱；卡组织的结算文件和银行入账能对上，可内部账本偏偏少了一条手续费分录，于是核对连续几天挂着。这类问题很难被单元测试抓住，往往要等生产环境收到第一份结算文件后才暴露。

本文以 2026 年 12 月的 **PostgreSQL 19**（2026-11-19）、**TigerBeetle 0.18.2**（2026-12-18）、**Java 25 与 Spring Boot 4.2** 为基准，分六个部分整理把复式记账账本和支付核对设计到真正能跑起来的做法。

1. 复式记账原理与不可变性 —— 借贷、五类账户、冲正分录
2. PostgreSQL 表结构与约束 —— 四张表、强制币种一致的外键、提交时 zero-sum 触发器、快照陷阱
3. 并发与锁顺序 —— 丢失更新、`FOR NO KEY UPDATE`、死锁重试、热点账户
4. 金额精度与多币种 —— `long` 最小单位、`BigDecimal`、ISO 4217、Spring Boot 代码
5. 三方核对流水线 —— 内部账本、PSP 结算文件、银行入账、时间窗、七类异常
6. TigerBeetle 0.18 对比与落地清单 —— 与 PostgreSQL 的取舍标准、迁移顺序

账本本身对请求去重的做法，直接以 [API 幂等键实战设计](/zh/posts/idempotency-key-design/) 中的 `Idempotency-Key` 与 PostgreSQL 唯一约束为前提。把外部支付机构调用和账本写入拆开的方法，可结合 [Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/) 与 [Saga 模式与分布式事务实战设计](/zh/posts/saga-pattern-distributed-transaction-design/) 阅读。

## 1. 复式记账原理与不可变性

### 1.1 从单个余额字段起步，会在哪里崩掉

最简单的钱包表只有一列 `balance BIGINT`。一开始能跑。崩掉的地方有三处。

- **解释不了**：余额差了一分钱时，看不出是哪笔交易造成的。虽然有历史，但没有借贷配对，就无法还原是哪一条腿缺失。
- **只写一半**：扣款成功了却没写手续费分录，或者记了退款却没冲销原交易，这类“只写了一条腿”的情况很容易出现。单式记账从结构上挡不住这种遗漏。
- **直接暴露在并发下**：在 `SELECT`、检查、`UPDATE` 之间插进另一个请求，余额就会变负（第 3 章）。而所有请求都更新同一个余额字段的结构，在热点账户争用下同样不堪一击。

复式记账从 **模型层面** 把这三件事一起挡住。每笔交易至少记录两行（分录），借方合计永远等于贷方合计。少写一行，合计对不上，事务本身就提交失败。

### 1.2 借贷、五类账户与正常余额

会计的五类账户及其正常余额如下。

| 类别 | 含义 | 正常余额 | 增加方向 | 例子 |
|---|---|---|---|---|
| 资产（asset） | 公司拥有的 | 借方（D） | 借方 | 待收 PG 结算款、银行存款 |
| 负债（liability） | 公司应偿还的 | 贷方（C） | 贷方 | 客户预存款、商户待结算款 |
| 权益（equity） | 所有者份额 | 贷方（C） | 贷方 | 实收资本、留存收益 |
| 收入（revenue） | 赚到的 | 贷方（C） | 贷方 | 平台手续费收入 |
| 费用（expense） | 花掉的 | 借方（D） | 借方 | 支付手续费、汇兑损失 |

因此会计恒等式是 `资产 = 负债 + 权益`，把收入和费用也算进来就是 **借方合计 = 贷方合计**。本文的表结构给分录行的 `amount_minor` 带上符号：**借方为正，贷方为负**。这样“一张凭证合计为零”的不变量就变成一行表达式 `SUM(amount_minor) = 0`。

例如，客户预存款 10,000 韩元的一笔支付，商户结算 9,700，手续费 300，记成这样。

| 账户 | 类别 | 借方（+） | 贷方（−） |
|---|---|---:|---:|
| 客户预存款 | 负债 | 10,000 | |
| 商户待结算款 | 负债 | | 9,700 |
| 平台手续费收入 | 收入 | | 300 |
| **合计** | | **10,000** | **10,000** |

对负债账户记借方会减少负债（扣减客户预存款）；记贷方会增加负债（应付给商户的钱）。与正常余额方向相反的记账并不奇怪，正是记录余额减少的正常方式。

### 1.3 账本、凭证、分录

把术语分成三层。

- **账本（ledger）**：收录会计科目表（chart of accounts）和全部分录的账簿。
- **凭证（journal entry / transaction）**：一个经济事项。`ledger_transactions` 的一行，带上幂等键、归属时间、状态和冲正目标。
- **分录（entry / line）**：凭证下的借、贷行。`ledger_entries` 的一行，有账户、币种和带符号金额。

这种拆分之所以重要，是因为它带来了 **凭证级的原子性与可解释性**。结算文件里看到的一笔交易对应内部一张凭证，把凭证展开就能直接看到这个金额是怎么来的（本金、手续费、退款）。

### 1.4 不可变性（append-only）与冲正分录

账本里的分录 **写一次就不再改**。既不做 `UPDATE` 也不做 `DELETE`。运维人员说“把刚才那笔改成 100”，也不是去改原分录，而是追加一条符号相反的新凭证。这就是 **冲正（reversal）**。

- 冲正凭证通过 `reverses_id` 指向原凭证，分录金额取原凭证符号的相反数。
- 每张原凭证只允许冲正一次（部分唯一索引），防止把同一个错误冲正两遍又回到原状的事故。
- 如果本身不是纠错而是另一笔真实交易，就先冲正，再用正确金额新记一张凭证。
- 已结账会计期间内的凭证不去动它：`effective_at` 把它归在那个期间。更正记在当前期间，同时用 `reverses_id` 指向旧凭证。

有了这些规则，账本就成了 **可重放的日志**。把任意时点的分录再折一遍都能还原余额，更正历史也原样留在审计记录里。

### 1.5 余额是投影

查询显示的余额是把 `ledger_entries` 按账户折叠出来的结果。为了性能，可以把它缓存进 `account_balances` 表，但 **源头永远是分录**。缓存和分录对不上，错的是缓存，必须定期拿分录合计去比对、抓出漂移（2.4 节）。忘了这个区分，就会有人想“直接改余额表”，那一刻账本的不可变性就没了。

## 2. PostgreSQL 表结构与约束

### 2.1 四张表

从 `ledger_accounts`、`ledger_transactions`、`ledger_entries`、`account_balances` 四张表开始。

```sql
-- 1. 会计科目。category 和 normal_balance 互相矛盾的话，账户本身就是错的
CREATE TABLE ledger_accounts (
  id             BIGINT      PRIMARY KEY,
  code           TEXT        NOT NULL UNIQUE,     -- 例如 user_wallet, merchant_payable, platform_fee
  name           TEXT        NOT NULL,
  category       TEXT        NOT NULL
                 CHECK (category IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  normal_balance CHAR(1)     NOT NULL CHECK (normal_balance IN ('D', 'C')),
  currency       CHAR(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  allow_negative BOOLEAN     NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, currency),                          -- 复合外键的引用目标
  CHECK ((category IN ('asset', 'expense')) = (normal_balance = 'D'))
);

-- 2. 凭证头
CREATE TABLE ledger_transactions (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  idempotency_key TEXT        NOT NULL UNIQUE,    -- 重发的请求只入账一次
  status          TEXT        NOT NULL DEFAULT 'posted'
                  CHECK (status IN ('pending', 'posted', 'voided')),
  effective_at    TIMESTAMPTZ NOT NULL,           -- 归属哪个会计期间
  posted_at       TIMESTAMPTZ,
  reverses_id     BIGINT      REFERENCES ledger_transactions (id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (reverses_id IS NULL OR reverses_id <> id),
  CHECK ((status = 'posted') = (posted_at IS NOT NULL))
);

-- 每张原凭证只能冲正一次
CREATE UNIQUE INDEX ledger_transactions_one_reversal
    ON ledger_transactions (reverses_id)
 WHERE reverses_id IS NOT NULL;

-- 3. 分录行。amount_minor 借方为 +，贷方为 -
CREATE TABLE ledger_entries (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transaction_id BIGINT      NOT NULL REFERENCES ledger_transactions (id),
  account_id     BIGINT      NOT NULL,
  currency       CHAR(3)     NOT NULL,
  amount_minor   BIGINT      NOT NULL CHECK (amount_minor <> 0),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- 分录币种与账户币种不一致时，数据库直接拒绝
  FOREIGN KEY (account_id, currency) REFERENCES ledger_accounts (id, currency)
);

CREATE INDEX ledger_entries_transaction_idx ON ledger_entries (transaction_id);
CREATE INDEX ledger_entries_account_idx     ON ledger_entries (account_id, id);
```

设计要点有四个。

- **用外键强制币种一致。** `ledger_accounts.id` 本来就是主键，单独引用也可以，但特意加了 `UNIQUE (id, currency)`，让 `ledger_entries (account_id, currency)` 以复合外键引用它。这样给 KRW 账户记 USD 分录的 bug 由数据库拦截，而不是靠应用层。永远不要建不带币种字段的金额字段。
- **幂等性的最终裁决是凭证的唯一约束。** 应用层那句“已经有了吗”的查询，在并发下两个请求可能同时通过。`idempotency_key UNIQUE` 让第二次 INSERT 失败，保证只入账一次（[API 幂等键实战设计](/zh/posts/idempotency-key-design/)）。
- **冲正只许一次，用部分唯一索引。** `WHERE reverses_id IS NOT NULL` 的部分索引把普通凭证（NULL）排除在约束之外。
- **状态与时间保持一致。** `posted` 的凭证必须有 `posted_at`，`pending`、`voided` 必须没有。一行 `CHECK` 就能挡住。

### 2.2 提交时 zero-sum 校验 —— DEFERRABLE 约束触发器

“一张凭证的分录合计为零且至少两条”理应由数据库来守。麻烦在于应用是 **一行一行** INSERT 分录的：插入第一条时合计还不为零，立即执行的检查触发器必然失败。

PostgreSQL 的 `CREATE CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED` 把触发器推迟到 **提交时点**。提交时一张凭证的全部分录都可见，就能校验合计与条数。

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

  -- 按币种各自合计为零。一张凭证混用 KRW 和 USD 时分别检查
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

- 约束触发器必须是 `AFTER ... FOR EACH ROW`。一张凭证有 N 条分录，提交时会执行 N 次，但检查是幂等的，结果一样。
- 它按 `NEW.transaction_id` 重新读取整张凭证，所以与分录顺序无关。
- 提交失败时，同一事务里的余额缓存更新和凭证头也一起回滚。不会残留“分录写了但余额没变”这类半截状态。
- 批量导入（`COPY`）时，显式执行 `SET CONSTRAINTS ledger_txn_balanced DEFERRED`，或者换成导入后的校验查询。

### 2.3 余额缓存与 CHECK 约束

`account_balances` 是为读取速度和 **强制非负余额** 而设的。关键在于 `CHECK` 约束看不了别的表，所以要把账户的 `normal_balance` 和 `allow_negative` 也作为不可变列复制到这张表里。

```sql
-- 4. 余额投影（缓存）。源头是 ledger_entries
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

- 客户钱包这类 **不能为负的账户** 设 `allow_negative = false`，由 `CHECK (allow_negative OR available_minor >= 0)` 在 `UPDATE` 的瞬间拒绝负值。应用检查和数据库约束双重兜底。
- **可用余额（available）** 是正常余额减去待处理（pending）金额。贷方正常账户（负债）减待处理借方（pending debit），借方正常账户（资产）减待处理贷方（pending credit）。
- 账户配置（`normal_side`、`allow_negative`）不可变。要改就新建账户，否则余额缓存和账户定义会错位。
- `fillfactor = 70` 让频繁更新的行更容易在同一页面里做 HOT 更新（[PostgreSQL 索引实战设计](/zh/posts/postgresql-index-design/)）。
- 定期拿分录合计和缓存做比对。

```sql
-- 漂移检查：找出缓存与分录合计不一致的账户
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

### 2.4 快照陷阱 —— `id` 顺序不是提交顺序

常见做法是“只读上次快照之后 `id > :last_id` 的分录来折余额”。如果边界取的是 `ledger_transactions.id` 或 `ledger_entries.id` 代表的时间，就会产生 **永久遗漏**。

事务 A 拿到 id 100、还没提交，事务 B 拿到 id 101 先提交了。批处理读到 `max(id) = 101` 并提交。之后 A 提交，id 100 才出现，可只读“101 之后”的批处理永远看不到 100。序列 / IDENTITY 的值是 **分配顺序**，不是 **提交顺序**。

解决办法是把边界从 id 换成时间或快照。

- **用已结账会计期间的 `effective_at` 截止点**：期间结账意味着该期间的凭证不会再迟到提交（由结账流程保证）。这样 `effective_at < :period_end` 可以安全折叠。
- **处理开放状态时，等到比 `pg_snapshot_xmin(pg_current_snapshot())` 更早的事务都不存在**：基准快照时正在进行的事务全部结束后再折叠，就不会有更低 id 迟到提交而漏掉。
- **以加锁的 `account_balances` 为准**：实时可用余额不该靠折叠分录，而应由持有该账户行锁的缓存来回答（第 3 章）。

### 2.5 热点账户与子账户分片

所有支付都要经过的手续费收入账户、卡组织结算账户，会让 `account_balances` 一行的锁和更新全挤在一起。用户钱包按用户拆开，争用小，可手续费账户每秒会聚集成千次更新。

- **省掉缓存**：热点账户不放 `account_balances`，需要时按 `effective_at` 分区折叠 `ledger_entries`。本金和手续费合计往往并不需要实时可用余额。
- **拆成子账户分片**：拆成 `platform_fee_0 .. platform_fee_15`，每张凭证按 `hash(transaction_id) % 16` 选一个。每个都是真实账户，分录照样满足 zero-sum，报表时把 16 个子账户加总。科目表会变长，但单个热点行不再成为锁等待的瓶颈。
- **批量合并写入**：手续费结算这类不要求实时的项目，不按笔开凭证，而是按固定时间或条数汇总成一张凭证。这时对结算文件的核对就得按批次汇总匹配，而不是逐笔（5.3 节）。

```mermaid
flowchart TD
  T["ledger_transactions 一行: idempotency_key UNIQUE"] --> E1["ledger_entries: 客户预存款 借方 +10,000"]
  T --> E2["ledger_entries: 商户待结算款 贷方 -9,700"]
  T --> E3["ledger_entries: 手续费收入 贷方 -300"]
  E1 --> Z["按币种合计 = 0，分录数 >= 2（提交时 DEFERRABLE 触发器校验）"]
  E2 --> Z
  E3 --> Z
  Z --> B["更新 account_balances: 只改按排序顺序加锁的账户行"]
  B --> R["更正不做 UPDATE，而是追加指向 reverses_id 的冲正凭证"]
```

## 3. 并发与锁顺序

### 3.1 丢失更新 —— 读、检查、写之间

```sql
-- 不要这样写
SELECT available_minor FROM account_balances WHERE account_id = 42;
-- （应用里检查 9,800 <= 10,000）
UPDATE account_balances
   SET posted_debit_minor = posted_debit_minor + 9800
 WHERE account_id = 42;
```

两个请求同时读到 `available_minor = 10,000`，各自通过 9,800 的检查，最后一次 UPDATE 获胜，结果扣掉 20,000。哪怕余额变负触发了 `CHECK` 让第二个请求失败，那也是在第一个已经提交之后才失败。

有两条路。

- **条件 UPDATE**：`UPDATE account_balances SET ... WHERE account_id = 42 AND available_minor >= 9800 RETURNING ...`，一句话把检查和写入原子化。简单扣款用这条最短最快。
- **先锁行再处理**：用 `SELECT ... FOR NO KEY UPDATE` 锁住账户行，再检查余额、限额、状态，然后写分录。要处理多个账户、多个不变量，或者 pending 的转换（post、void）时，就需要这种方式。

### 3.2 为什么 `FOR UPDATE` 不行，要用 `FOR NO KEY UPDATE`

PostgreSQL 的行锁模式有四种（`FOR KEY SHARE`、`FOR SHARE`、`FOR NO KEY UPDATE`、`FOR UPDATE`）。当 `ledger_entries` 通过外键引用 `ledger_accounts` 时，PostgreSQL 在 INSERT 时会对父行加 **`FOR KEY SHARE`** 锁。

`FOR UPDATE` 与 `FOR KEY SHARE` **冲突**。也就是说，你拿 `FOR UPDATE` 锁住账户行期间，其他事务插入引用该账户的分录全都要等。而 `FOR NO KEY UPDATE` 与 `FOR KEY SHARE` 不冲突：它是不改键值的普通更新，没有理由去阻塞外键引用。

| 锁模式 | 与另一个 `FOR NO KEY UPDATE` 冲突 | 与 `FOR KEY SHARE` 冲突 | 用途 |
|---|---|---|---|
| `FOR KEY SHARE` | 否 | 否 | 外键检查 |
| `FOR NO KEY UPDATE` | 是 | **否** | 余额与状态更新，本文的默认 |
| `FOR UPDATE` | 是 | 是 | 删除行、改键值，本结构用不到 |

一句话：账户行用 `FOR NO KEY UPDATE` 锁，分录 INSERT 只通过外键检查对父行拿 `FOR KEY SHARE`。这样不会让锁等待队列被无谓拉长。

### 3.3 锁顺序 —— 按 id 升序逐行加锁

A→B 转账和 B→A 转账同时到达时，A 锁住账户 A，B 锁住账户 B，彼此等待，形成死锁（`40P01`）。解法很简单：**把要锁的账户 id 排序，按这个顺序锁。** 两个事务都先锁较小的 id，就不会形成环。

```sql
-- 按调用方排好的顺序逐行加锁。一条语句锁多行时，
-- 还要用 EXPLAIN 确认 ORDER BY 是否真的决定了加锁顺序
SELECT id, allow_negative
  FROM ledger_accounts
 WHERE id = $1
   FOR NO KEY UPDATE;
```

一条语句锁多个账户的 `WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE`，在有些执行计划下会在排序之前就加锁。要依赖批量加锁，就得在执行计划里确认 `LockRows` 在 `Sort` 之上而不是之下。普通转账只涉及两三个账户，逐行加锁更可预测，调用次数开销也小。账户多时，在应用里强制去重并排序。

### 3.4 隔离级别 —— 显式锁的 READ COMMITTED 还是 SERIALIZABLE

- **READ COMMITTED（默认）**：`SELECT ... FOR UPDATE`/`FOR NO KEY UPDATE` 等待过后会重新读取最新的行。所以显式做“加锁、检查最新余额、写入”能挡住丢失更新。但不加锁、读好几条语句再判断的逻辑照样怕并发。
- **SERIALIZABLE**：检测到序列化异常就用 `40001`（serialization_failure）把整个事务回滚。应用必须重试整个事务，没有重试的 `SERIALIZABLE` 只会制造故障。除非要一次性判断多个账户的余额、限额、状态这类复杂不变量，否则 `READ COMMITTED` + 排序行锁 + 约束更好懂，也不慢。

### 3.5 死锁与超时兜底

排序加锁几乎能消除死锁，但混入别的路径（运维调整、批量结算、改表）时照样会出现。

- **死锁（`40P01`）和序列化失败（`40001`）要回滚整个事务后重试**。重试必须跑在事务外面，所以要避开在 `@Transactional` 里捕获再调用的写法（自调用绕过代理）。用 [Spring @Transactional 实战陷阱](/zh/posts/spring-transactional-pitfalls/) 里讲的 `TransactionTemplate` 模式。
- **`lock_timeout` 设短一些**（例如 `SET LOCAL lock_timeout = '2s'`），把超时（`55P03`）也放进重试集合。`statement_timeout`、`idle_in_transaction_session_timeout` 是截断长锁等待队列的安全网。
- **重试要带抖动退避**，别让同一瞬间挤在一起的重试又撞出死锁。
- **`idempotency_key` 是防止重试重复入账的最后一道防线**。重试重新提交已经提交过的第一次尝试时，捕获 `DuplicateKeyException` 返回已有的凭证 id。

```mermaid
sequenceDiagram
  participant S as LedgerPostingService
  participant DB as PostgreSQL
  S->>DB: BEGIN (READ COMMITTED)
  S->>DB: SET LOCAL lock_timeout = 2s
  S->>S: 账户 ID 去重后按升序排序（例如 10, 20）
  S->>DB: SELECT id FROM ledger_accounts WHERE id = 10 FOR NO KEY UPDATE
  DB-->>S: 锁住账户 10
  S->>DB: SELECT id FROM ledger_accounts WHERE id = 20 FOR NO KEY UPDATE
  DB-->>S: 锁住账户 20（与先锁 10 的顺序始终一致）
  S->>DB: SELECT id FROM ledger_transactions WHERE idempotency_key = ?
  DB-->>S: 不存在则继续，存在则返回已有 ID
  S->>DB: INSERT INTO ledger_transactions ... RETURNING id
  S->>DB: UPDATE account_balances SET posted_debit_minor = ... WHERE account_id = 10
  S->>DB: UPDATE account_balances SET posted_credit_minor = ... WHERE account_id = 20
  S->>DB: INSERT INTO ledger_entries 借方 10000 以及 贷方 10000
  S->>DB: COMMIT (DEFERRABLE 触发器校验合计 0)
  DB-->>S: COMMIT 成功
  Note over S,DB: 遇 40P01 死锁或 40001 序列化失败则整体回滚，抖动退避后重试
```

### 3.6 pending 转换（授权、请款）与外部调用边界

先预授权后请款的卡支付拆成两步。

1. **pending 凭证**：授权时占住待处理金额（`pending_debit_minor`），让客户可用余额立即下降。凭证状态为 `pending`。
2. **post/void 凭证**：请款时把待处理金额转入已入账余额（`pending_debit_minor` 减少、`posted_debit_minor` 增加）；取消或过期时只释放待处理部分。记成单独凭证和状态转换，不用 `reverses_id`。

外部支付机构、卡组织的调用绝不能在拿着数据库锁的时候做。拆成“调授权 API、存响应、写账本”三步，并且为了应对机构超时无响应，**给机构请求也带上幂等键**。不去在账本事务里调外部 API，而是用 [Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/) 的 outbox 和 [API 幂等键实战设计](/zh/posts/idempotency-key-design/) 的重试规则来对齐外部调用和内部状态。跨订单、支付、结算多个服务的补偿流程，与 [Saga 模式与分布式事务实战设计](/zh/posts/saga-pattern-distributed-transaction-design/) 中的补偿凭证是同一个思路。

## 4. 金额精度与多币种

### 4.1 绝不使用 `float`/`double`

IEEE 754 浮点数无法精确表示十进制小数。`0.1 + 0.2` 不等于 `0.3`，不经过十进制字符串的话，进来的就是 `0.10000000000000000555…`。JSON 解析器一旦把数字读成 `double`，精度当场就毁了。金额在 API 边界、数据库、消息里任何一处都不能碰 `float`/`double`。

### 4.2 `long` 最小单位 + `BIGINT` 是默认做法

大多数账本把 **币种的最小单位整数** 存进 `long` 和 `BIGINT`。韩元、日元小数位为 0，1 元就是最小单位；美元、欧元 2 位；科威特第纳尔、巴林第纳尔 3 位（ISO 4217）。

| 币种示例 | 小数位 | 1.00 存成的值 |
|---|---:|---:|
| KRW, JPY | 0 | 1 |
| USD, EUR | 2 | 100 |
| KWD, BHD | 3 | 1,000 |

- **范围**：`BIGINT` 约 ±9.22×10^18，韩元能表示约 9,223 万亿。加减乘用 `Math.addExact` / `subtractExact` / `multiplyExact`，把溢出变成异常，挡住 `long` 乘法悄悄溢出的 bug。
- **币种永远和金额一起走**：把 `(amount_minor, currency)` 封装成值对象，跨币种相加就抛异常。数据库里也用 2.1 节的复合外键强制。
- **最小单位整数的局限**：利息如 `10,000 × 3.5% × 30/365 = 28.767…` 中间会出现小数，汇率、税率、折扣分摊也一样。这类计算用 `BigDecimal`，**只在写入账本的那一刻** 舍入到最小单位。

### 4.3 `BigDecimal` 与 `DECIMAL(p, s)` —— 舍入只在一处

- `BigDecimal` 能精确表示十进制数，但 `divide` 这类会产生循环小数的运算会抛 `ArithmeticException`。要显式给出 `MathContext` 或 `scale` 和 `RoundingMode`。
- **舍入策略在代码里只定一处**：金融业务常用 `RoundingMode.HALF_EVEN`（银行家舍入）。和 `HALF_UP` 差一张发票，结算文件就对不上，所以策略要写进文档并打上版本。
- **中间计算高精度，只在入账边界定稿**：写进账本的值用 `setScale(scale, HALF_EVEN).movePointRight(scale).longValueExact()` 转换。`longValueExact()` 遇到剩余小数或超出范围会抛异常，挡住悄悄截断。
- **`BigDecimal.equals` 会比较 scale**：`new BigDecimal("1.0").equals(new BigDecimal("1.00"))` 是 `false`。比较用 `compareTo`。
- **分摊（折扣、手续费）必须保住合计**：100 元按比例分给 3 笔，各自舍成 33.33 合计只剩 99。先各自向下取整，余数按最大余数法分配，让合计正好是 100。

```java
public record Money(long minor, Currency currency) {

    public Money {
        Objects.requireNonNull(currency, "currency");
    }

    public Money plus(Money other) {
        requireSameCurrency(other);
        return new Money(Math.addExact(minor, other.minor), currency);   // 溢出则抛异常
    }

    public Money minus(Money other) {
        requireSameCurrency(other);
        return new Money(Math.subtractExact(minor, other.minor), currency);
    }

    public BigDecimal toDecimal() {
        return BigDecimal.valueOf(minor, currency.getDefaultFractionDigits());
    }

    /** 把 BigDecimal 定稿为最小单位的唯一边界。舍入只在这里用 HALF_EVEN */
    public static Money fromDecimal(BigDecimal amount, Currency currency) {
        int scale = currency.getDefaultFractionDigits();   // KRW 0, USD 2, KWD 3
        long minor = amount.setScale(scale, RoundingMode.HALF_EVEN)
                           .movePointRight(scale)
                           .longValueExact();               // 有余下小数或超出范围就抛异常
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

`java.util.Currency.getDefaultFractionDigits()` 返回 ISO 4217 的小数位（KRW、JPY 为 0，USD、EUR 为 2，KWD、BHD 为 3）。如果要处理特殊币种（例如 CLF 的 4 位），也要用显式表来管理这个值。

### 4.4 JSON 与 API 边界

- **Jackson 的 `DeserializationFeature.ACCEPT_FLOAT_AS_INT` 默认开启**，`{"amountMinor": 100.9}` 会悄悄变成 100。必须关掉，金额字段只收整数。

```java
JsonMapper mapper = JsonMapper.builder()
        .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT)
        .build();
```

- 响应以整数加币种代码发送，如 `{"amountMinor": 10000, "currency": "KRW"}`，或者用十进制字符串 `"100.00"`。浏览器 JavaScript 的 `Number` 是 `double`，大金额用字符串传递更安全。
- 在边界做输入校验：分录金额不能为 0，币种代码是三位大写字母，且必须和账户币种一致。校验失败的响应采用 [Spring Boot 异常处理与 RFC 9457 Problem Details 实战设计](/zh/posts/spring-boot-error-handling-problem-details/) 的 `ProblemDetail` 格式，给出 `type` 和 `detail`，客户端好分流。

### 4.5 Spring Boot 入账服务

账本写入在一个事务里按如下顺序完成。

1. 账户 ID 去重并 **按升序排序**。
2. 如果已有相同 `idempotency_key`，返回已有凭证 ID。
3. 按排序顺序逐行用 `FOR NO KEY UPDATE` 锁住账户行。
4. INSERT `ledger_transactions`、INSERT 分录、更新 `account_balances`。
5. 提交。此时 deferred 约束触发器校验借贷合计和分录条数。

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
                .sorted()                        // 防死锁：永远升序
                .toList();

        for (int attempt = 1; ; attempt++) {
            try {
                // 每次尝试开一个新事务。重试在失败的事务外面跑
                return tx.execute(status -> postOnce(command, accountIds));
            } catch (ConcurrencyFailureException e) {
                // 40P01 死锁、40001 序列化失败、55P03 lock_timeout
                if (attempt >= MAX_ATTEMPTS) {
                    throw e;
                }
                sleepWithJitter(attempt);    // 20ms, 40ms, 80ms + 0~50% 抖动
            } catch (DuplicateKeyException e) {
                // 相同 idempotency_key 并发到达：返回先提交的那张凭证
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

- **`ConcurrencyFailureException` 是 Spring 数据访问异常翻译把 `40P01`、`40001`、`55P03` 归在一起的父类型**。实际重试了哪些 SQLSTATE，要把原因里的 `SQLException.getSQLState()` 打进日志来确认。
- **幂等查询不是最终裁决。** 两个请求同时看到“不存在”都去 INSERT，其中一个会收到 `DuplicateKeyException`。这时去查已经提交的凭证并返回。
- **余额 `CHECK` 违反不可重试。** 余额不足（`23514`）是应当拒绝请求的业务错误，不要放进重试循环，直接往上抛转成领域异常。
- **避免 `@Transactional` 自调用。** 同一个 bean 内部调方法不走代理。用 `TransactionTemplate`，重试循环和事务边界在代码里一目了然。
- **不需要余额缓存的热点账户** 跳过 `account_balances` 的 UPDATE，改用 2.5 节的分片和折叠方案。

## 5. 三方核对流水线

### 5.1 内部账本、PSP 结算文件、银行入账

支付核对要把三个来源对上。

- **内部账本**：`ledger_transactions`/`ledger_entries` 的凭证，有逐笔支付金额和手续费分录。
- **PSP 结算文件**：卡组织、PG 发来的结算明细，有逐笔请款、退款、手续费，以及批次付款（payout）合计。
- **银行入账明细**：PSP 实际打进我们账户的钱，通常是把许多笔合并后的净额（net）一行。

三个来源对不上很正常。PSP 扣掉逐笔手续费，抵消退款、拒付、保证金（reserve），再汇出净额。所以内部账本的 10 笔、PSP 结算文件的 10 笔、银行入账 1 笔必须 **金额不同但讲得通**。核对不是验“金额是否相等”，而是验“差额能不能 **由它从哪里来** 解释清楚”。

### 5.2 导入与规范化 —— 保留原始、幂等重导

```sql
-- PSP 结算文件规范化后的一行
CREATE TABLE settlement_records (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider     TEXT        NOT NULL,              -- card_acquirer, pg_a, pg_b
  file_id      TEXT        NOT NULL,
  external_ref TEXT        NOT NULL,              -- PSP 交易 ID
  kind         TEXT        NOT NULL
               CHECK (kind IN ('capture', 'refund', 'fee', 'payout', 'chargeback')),
  amount_minor BIGINT      NOT NULL,
  currency     CHAR(3)     NOT NULL,
  settled_at   TIMESTAMPTZ NOT NULL,
  raw_hash     BYTEA       NOT NULL,
  UNIQUE (provider, file_id, external_ref, kind)
);

-- 银行入账明细
CREATE TABLE bank_lines (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bank_account TEXT        NOT NULL,
  bank_ref     TEXT        NOT NULL,
  amount_minor BIGINT      NOT NULL,
  currency     CHAR(3)     NOT NULL,
  credited_at  TIMESTAMPTZ NOT NULL,
  UNIQUE (bank_account, bank_ref)
);

-- 一条核对结果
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
  match_delta_minor BIGINT      NOT NULL DEFAULT 0,   -- 内部金额 - 外部金额，保留符号
  rule_id           TEXT,
  rule_version      TEXT,
  resolved_at       TIMESTAMPTZ,
  CHECK (match_status <> 'MATCHED' OR match_delta_minor = 0),
  CHECK (match_status <> 'MATCHED_TOLERANCE' OR (rule_id IS NOT NULL AND rule_version IS NOT NULL)),
  CHECK (match_status <> 'EXCEPTION' OR exception_type IS NOT NULL)
);
```

- **文件级幂等**：同一 `file_id` 重传，`UNIQUE` 约束和文件哈希挡住重复导入。保留原始文件和 `raw_hash`，行哈希和文件哈希用来判断是否重新处理。
- **`match_delta_minor` 是带符号整数，非零就必须有理由。** `AMOUNT_MISMATCH` 却是 delta 0，或者 `MATCHED` 却 delta 非零，都是核对逻辑的 bug。禁止悄悄放行是对账系统的核心规则。
- **容差规则把版本刻在行上**：像“汇率舍入 1 元以内允许”这样的规则通过时，把 `rule_id`、`rule_version` 留在案件上，规则以后变了也能重现过去的判定。
- **按核对币种比较金额**：原交易币种和结算币种不同时保存两个金额（5.5 节），同币种之间比较。

### 5.3 分级匹配 —— 1:1、汇总、容差、人工

1. **1:1 精确匹配**：PSP 的 `external_ref`、内部凭证引用 ID、金额、币种全部一致就是 `MATCHED`，量最大、最快。
2. **1:N / N:1 批次汇总**：PSP 一笔批次付款等于内部 N 笔的合计（扣掉手续费、退款）就匹配。在内部账本里 **拆开本金、手续费、退款、保证金**，逐项和 PSP payout 行的构成项对齐，最后再确认合计。只看合计通过，就会漏掉缺失的手续费分录。
3. **容差规则**：舍入、汇率、手续费差异造成 delta 但在规则范围内，就记 `MATCHED_TOLERANCE`；超出就进入下一级。
4. **人工复核**：前三级解释不了，就作为 `EXCEPTION`/`BREAK` 进队列交人工确认。人工解决也要留 `resolved_at` 和原因。

```mermaid
flowchart TD
  A["收到 PSP 结算文件 (CSV)"] --> N["用各机构适配器规范化为统一结构"]
  B["收到银行入账明细"] --> N
  C["内部账本: posted 凭证与分录"] --> M1["第 1 级: 1:1 精确匹配（引用 ID、金额、币种）"]
  N --> M1
  M1 -->|"匹配"| OK["MATCHED, match_delta_minor = 0"]
  M1 -->|"可通过汇总解释"| M2["第 2 级: 1:N / N:1 批次汇总（拆开本金、手续费、退款、保证金）"]
  M2 -->|"匹配"| OK
  M2 -->|"在容差内"| M3["第 3 级: 应用容差规则（记录 rule_id, rule_version）"]
  M3 -->|"满足"| TOL["MATCHED_TOLERANCE, 记录 delta 与规则"]
  M3 -->|"不满足"| M4["第 4 级: 人工复核队列"]
  M1 -->|"未匹配"| W{"在结算时间窗（T+1 至 T+3 个工作日）内吗?"}
  M2 -->|"未匹配"| W
  W -->|"是"| P["PENDING 或 TIMING_GAP"]
  W -->|"否"| X["升级为 EXCEPTION 或 BREAK"]
  P -->|"下个工作日重新核对"| M1
  M4 --> X
```

例如 10 笔 10,000 韩元的支付，每笔手续费 300，PSP payout 是 `100,000 − 3,000 = 97,000` 韩元，银行入账是 97,000 的一行。把内部账本的 10 张支付凭证（每张：客户预存款借方 10,000、商户待结算款贷方 9,700、手续费收入贷方 300）、PSP 文件的 10 行 capture、10 行 fee、1 行 payout，以及 1 条银行行，通过汇总匹配连起来。判定标准是内部待结算款 9,700 × 10 = 97,000 是否与 payout、银行行一致。

### 5.4 结算时滞（T+1 至 T+3）—— 窗内正常，窗外异常

- 今天支付、T+1 到 PSP 结算文件、T+2 至 T+3 个工作日到银行入账，这是正常的。所以 **先算预计结算日（`expected_settle_date`）**，在那天之前不把未匹配当异常。
- 窗内的未匹配保持 `PENDING` 或 `TIMING_GAP`，每天重新核对。过了窗口升级为 `EXCEPTION`/`BREAK`，在仪表盘上显示账龄（aging）。
- 算工作日需要各机构、各市场的 **节假日日历** 和截止时间。周六支付周一到账，节前截止时间之后的支付要多顺延一天。
- 不把结算时滞和真正错误分开，仪表盘就会被噪音淹没，真正的遗漏（`MISSING_BANK_CREDIT`）被埋掉。

### 5.5 换汇（FX）交易

交易币种和结算币种不同时，**两个金额都要保存**。

- 原交易币种金额（如 USD 100.00）和结算币种金额（如 KRW 137,500）各占一列。只存一边再用汇率倒推，汇率一变数字就无法重现。
- **银行核对以结算币种为准**。银行账户进的是韩元，就拿韩元入账行去对韩元结算金额。
- 一起保存适用汇率及其来源（PSP 公布汇率、自有汇率、基准时刻）。汇率差产生的 delta 归入 `FX_VARIANCE` 异常或容差规则，损益记进汇兑损失、汇兑收益账户。
- 展示币种和结算币种相同、但手续费用另一币种计费时，按币种分别做分录，并守住分币种的 zero-sum（2.2 节）。

### 5.6 七类异常

| 异常类型 | 定义 | 常见原因 | 处理 |
|---|---|---|---|
| `AMOUNT_MISMATCH` | 同一笔交易金额不同 | 手续费计算、舍入差异、部分请款 | 记录 delta，违反规则转人工 |
| `TIMING_GAP` | 在时间窗内还没到 | T+1 至 T+3 正常延迟、节假日 | 保持 `PENDING`，每天重新核对 |
| `MISSING_PSP_RECORD` | 内部有，PSP 文件没有 | PSP 遗漏、批次未收到、引用 ID 不一致 | 联系 PSP，附上证据 |
| `MISSING_BANK_CREDIT` | PSP 已结算，银行没入账 | 汇款延迟、账号错误、PSP 暂扣 | 联系银行与 PSP，超窗升级 |
| `FX_VARIANCE` | 汇率差异导致结算金额不同 | 汇率基准时刻不同、公布汇率差异 | 容差规则与汇兑损益分录 |
| `DUPLICATE` | 同一笔交易出现两次 | 文件重发、重试中重复记录 | 防止重复导入，检查幂等键 |
| `UNKNOWN_TRANSACTION` | 外部有，内部没有凭证 | 账本遗漏、别的服务记录 | 回溯账本，必要时补记调整凭证 |

每类异常都要定 **负责人（谁处理）** 和 **SLA**。`TIMING_GAP` 由系统自动关闭，`MISSING_*` 需要向 PSP、银行对外确认，`AMOUNT_MISMATCH` 多数是研发去看计算逻辑。

### 5.7 运维 —— 每天固定时间跑，留下结果

- 核对用 [Spring Batch 大规模批处理实战设计](/zh/posts/spring-batch-large-scale-design/) 这类批处理作业每天跑。按输入文件留作业执行 ID，能追溯到哪个文件产生了哪个判定。
- **告警口径**：`EXCEPTION` 数量、未解决账龄、delta 合计（按金额）、`MISSING_BANK_CREDIT` 数量。不能只看数量，也要看金额合计。
- **账本完整性检查也放进同一批**：分币种 zero-sum 违反（有约束时应当为 0）、余额缓存漂移（2.3 节的查询）、重复冲正。
- 运维手工凭证要带专用科目和原因代码并写审计日志。手工凭证同样必须通过 zero-sum 触发器和加锁规则。

## 6. TigerBeetle 0.18 对比与落地清单

### 6.1 TigerBeetle 替你做了什么

TigerBeetle 是 **只为金融交易账本打造的 OLTP 数据库**。表实际上只有 `Account` 和 `Transfer` 两个，没有 SQL，用专用客户端 API 创建账户、提交转账。

- **严格可串行化（strict serializability）**：所有转账像在单核上逐条执行一样排序，没有隔离级别可选。
- **append-only 不可变日志**：转账不修改不删除，修正是反向转账（或 `void_pending_transfer`）。
- **端到端幂等**：客户端生成的 128 位 `id` 是每笔转账的唯一键，同一个 `id` 只处理一次。有重试循环也不会重复入账。
- **两阶段 pending 转账**：`flags.pending` 预占，`flags.post_pending_transfer` 确认，`flags.void_pending_transfer` 释放。传 `AMOUNT_MAX`（2^128−1）就确认预占全额，传更小的金额则部分确认并还原剩余部分。可以设 `timeout` 过期。
- **链接转账（linked transfers）**：带 `flags.linked` 的事件链要么全部成功要么全部失败（第一个失败的事件拿具体错误，其余为 `linked_event_failed`）。最后一个事件再带 `linked` 会得到 `linked_event_chain_open` 错误。它在 API 层保证了复式记账“借贷一起记”。
- **账户计数器**：账户上有 `debits_pending`、`debits_posted`、`credits_pending`、`credits_posted`。余额按正常方向算：`debits_posted − credits_posted`（资产、费用）或其相反（负债、权益、收入）。
- **`ledger` 字段**：按资产种类分组账户的 32 位标识。只有同一 `ledger` 的账户之间才能转账，所以多币种就按币种分配 ledger 编号来建模。
- **VSR 共识与 HLC 时间戳**：不依赖系统时钟同步，由 leader 打时间戳。

限制也很清楚。TigerBeetle 没有 SQL 连接和任意查询。读只有 `lookup_accounts`、`lookup_transfers`、`get_account_transfers`、`get_account_balances`、`query_transfers` 这些受限 API，分析和报表用的数据要经 CDC 导到别的存储。所以实战里常见“账本用 TigerBeetle，元数据、查询、报表用 PostgreSQL”的混合方案。

### 6.2 到 0.18.2 为止 —— 运维要看的变化

截至 2026 年 12 月，CHANGELOG 最新是 **0.18.2（2026-12-18）**。GitHub Releases 页面在写稿时只发布到 **0.18.1（2026-12-10 发布，CHANGELOG 记为 2026-12-07）**，所以发布流水线要同时看 CHANGELOG 和 Releases。

- **0.18.2（2026-12-18）**：内联热点 LSM 路径，消除栈复制和分配 —— 基准 **+6.6%**，代码体积仅 +8KB（+0.23%）。`repair_sync_timeout` 缩短到 **1 秒** 加快副本追赶。修复 macOS 上 `setsockopt` 未处理的 `EINVAL`。客户端库以 **PIC（位置无关代码）** 编译，可链接进共享库。文档改进。
- **0.18.1（2026-12-07）**：修复 Linux 客户端 **epoll 注册 bug**（OS 最大 TCP 缓冲较小时 0.18.0 客户端可能断连）。修复共享同一 `expires_at` 的多笔转账在该时刻前过期的问题。修复损坏 AOF 文件合并的 bug。改进 Python 客户端批量编码。支持下限：**客户端 0.16.4 以上，可升级副本 0.17.7 以上**。
- **0.18.0（2026-11-27）**：发布 **Rust 客户端** 与 `*_reusable` API（如 `create_transfers_reusable`，复用请求与响应缓冲，去掉隐式分配）。Linux 客户端从 **io_uring 切换到 epoll**，应对 Docker、containerd 默认 seccomp 屏蔽 `io_uring` 系统调用。新增 `expire_pending_transfers` 指标。修复 **import + CDC + pending 过期** 同时使用时 CDC 可能漏事件的 bug（升级后从头重放 CDC 可补回遗漏，`imported_event_timestamp_must_not_regress` 等）。可升级副本下限为 0.17.6。
- **0.17.9（2026 年 7 月，CHANGELOG 07-03、GitHub 发布 07-06）**：回滚 LSM Forest 的 unique keys 改动（#3810，兼容性问题 #3802）。
- **0.17.0（2026-04-10，GitHub 发布 04-13）**：`create_accounts`、`create_transfers` 返回新对象的创建时间戳，不用多一次往返就能拿到全局顺序。

版本兼容规则也要记住。**客户端只能和同版本或更新的副本互通**，并遵守新版本的“Oldest supported client version”下限。先升客户端会连不上旧副本，所以默认顺序是先升副本再升客户端。生产集群通常部署 6 个副本。

### 6.3 PostgreSQL 账本 vs TigerBeetle

| 项目 | PostgreSQL 账本 | TigerBeetle 0.18.x |
|---|---|---|
| 数据模型 | 任意表、连接、视图 | `Account` 和 `Transfer` 两个对象 |
| 隔离 | 可选 READ COMMITTED / REPEATABLE READ / SERIALIZABLE | 只有严格可串行化（单核顺序） |
| 并发控制 | 行锁、锁顺序、约束、重试 | 内部串行化，应用无需加锁 |
| 幂等 | `idempotency_key UNIQUE` | 128 位 `id` + 至多处理一次 |
| 金额 | `BIGINT` 最小单位 / `NUMERIC` | 128 位无符号整数（u128） |
| 多币种 | 币种列 + 复合外键 | `ledger` 字段区分资产 |
| 预占与确认 | `pending` 状态与待处理金额列 | `flags.pending` / `post` / `void` / `timeout` |
| 链接原子性 | 一个事务 | `flags.linked` 事件链 |
| 查询与报表 | SQL 自由 | 受限 API，CDC 导出 |
| 运维 | 熟悉的 RDBMS，备份恢复工具齐全 | 专用二进制与集群，VSR 共识 |
| 适用规模 | 大多数服务 | 热点账户争用极端的超大规模 OLTP |

### 6.4 取舍标准 —— 大多数从 PostgreSQL 开始

```mermaid
flowchart TD
  A["梳理账本需求：交易量、热点账户、查询模式、团队运维能力"] --> B{"每秒数千至数万次以上写入集中在单个热点账户吗?"}
  B -->|"否"| C["PostgreSQL 账本：4 张表 + 约束 + 排序锁 + 幂等键足够"]
  B -->|"是"| D{"复杂的 SQL 查询和元数据需要在同一处处理吗?"}
  D -->|"是"| E["混合：OLTP 账本用 TigerBeetle，元数据与报表用 PostgreSQL（CDC 同步）"]
  D -->|"否"| F["考虑单独采用 TigerBeetle，报表用 CDC 管道另行设计"]
  C --> G["无论哪种，先把核对流水线和冲正规则建好"]
  E --> G
  F --> G
```

- **先从 PostgreSQL 开始**：大多数电商和 SaaS 每秒几百到几千笔，余额、结算、报表都在一个 SQL 库里处理优势很大。余额缓存按账户拆开，只给热点账户分片通常就够了（2.5 节）。本文的表结构、约束、锁顺序和重试就是起点。
- **考虑 TigerBeetle 的时机**：每秒数千至数万次以上写入集中在少数热点账户，并且想用专用 OLTP 引擎保证严格可串行化和不可变账本。应用不用自己管锁顺序和隔离级别，128 位 id 幂等和 pending 转账开箱即用。
- **混合**：账本写路径放 TigerBeetle，订单、商品、账户元数据和报表放 PostgreSQL。两个存储的一致性用 CDC 或 outbox 对齐（[Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)），核对仍是“TigerBeetle 账本 ↔ PSP 结算 ↔ 银行入账”。
- **别用分布式锁代替**：账本的串行化不是 [分布式锁实战设计](/zh/posts/distributed-lock-design/) 的 Redis 锁或 [MySQL InnoDB 锁与死锁实战](/zh/posts/mysql-innodb-locks-and-deadlocks/) 的间隙锁能解决的问题，而是靠约束与行锁顺序，或者专用账本引擎来解决。

### 6.5 落地与迁移清单

**模型与策略**

- [ ] 文档化了会计科目表和每个账户的 `category`、`normal_balance`、`currency`、`allow_negative`。
- [ ] 给各币种小数位和舍入策略（`HALF_EVEN` 等）打了版本，舍入只在入账边界一处进行。
- [ ] 更正只做冲正，且每张原凭证只允许一次冲正凭证。
- [ ] 定了会计期间结账（`effective_at` 截止点）和结账后的更正流程。

**表结构与约束**

- [ ] 用复合外键强制币种一致（`ledger_accounts (id, currency)`）。
- [ ] 用提交时 DEFERRABLE 触发器强制每张凭证至少两条分录、按币种合计为零。
- [ ] 有 `idempotency_key` 唯一约束和冲正的部分唯一索引。
- [ ] 不可为负的账户由余额缓存的 `CHECK` 约束拦截；热点账户已决定省缓存或子账户分片。
- [ ] 有余额缓存漂移检查和定期重建流程。

**并发与运维**

- [ ] 账户行始终按 id 升序、用 `FOR NO KEY UPDATE` 加锁。
- [ ] 只对 `40P01`、`40001`、`55P03` 在事务外做抖动退避重试，余额不足这类业务错误不重试。
- [ ] 设置了 `lock_timeout`、`statement_timeout`、`idle_in_transaction_session_timeout`。
- [ ] 外部支付机构调用在数据库锁之外进行，用 outbox 与幂等键保证重试安全。
- [ ] 监控死锁、重试、锁等待、核对异常，并定了告警口径。

**核对与迁移**

- [ ] 三方（内部账本、PSP 结算文件、银行入账）导入按文件幂等，`match_delta_minor` 保留符号和原因。
- [ ] 实现了 1:1 → 汇总 → 容差（记录规则版本）→ 人工复核的顺序和时间窗（T+n 个工作日）。
- [ ] FX 交易同时保存交易币种、结算币种金额和汇率，并以结算币种和银行核对。
- [ ] 若迁往 TigerBeetle：确认了客户端与副本版本兼容表、6 副本部署、128 位 id 生成器（保证唯一）、pending 过期、CDC 导出路径。
- [ ] 迁移按与旧账本并行记账（shadow ledger）→ 在期间结账边界切换 → 重现历史期间核对的顺序进行。过渡期两边都跑核对批处理，确认合计一致。

### 6.6 结语

复式记账账本的核心是一句话“借贷相等”，支付核对的核心是一句话“差额能由来源解释”。在 PostgreSQL 里，它由四张表、复合外键、提交时 zero-sum 触发器、`FOR NO KEY UPDATE` 排序锁、`BIGINT` 最小单位与 `BigDecimal` 边界舍入、以及三方核对流水线实现。当交易量和热点账户争用开始超出 PostgreSQL 的边界，就考虑 TigerBeetle 0.18.x 的严格可串行化、pending 转账、链接转账与 128 位 id 幂等性 —— 但无论选哪边，核对流水线和冲正规则都要先建好。
