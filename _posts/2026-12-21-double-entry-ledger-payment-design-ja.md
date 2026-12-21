---
layout: post
title: "決済システムとレジャーの実践設計 — PostgreSQL、ロック順序、金額型、照合、TigerBeetle 0.18 まで"
summary: "複式簿記レジャーのスキーマと zero-sum 制約、FOR NO KEY UPDATE のロック順序、BIGINT・BigDecimal の金額精度、三者照合、TigerBeetle 0.18.2 との比較まで実務基準で整理します。"
image: /img/og/double-entry-ledger-payment-design-ja.png
image_alt: "決済システムとレジャーの実践設計 — PostgreSQL、ロック順序、金額型、照合、TigerBeetle 0.18 まで"
category: 開発
lang: ja
ref: double-entry-ledger-payment-design
permalink: /ja/posts/double-entry-ledger-payment-design/
---

<dl class="facts">
  <div><dt>TigerBeetle</dt><dd>0.18.2</dd></div>
  <div><dt>金額単位</dt><dd>BIGINT</dd></div>
  <div><dt>照合</dt><dd>3者</dd></div>
  <div><dt>精度</dt><dd>0.00</dd></div>
</dl>

決済の事故は、たいてい「計算を間違えた」ではなく **モデル・並行性・精度・精算タイミング** のどこかで起きます。二つのリクエストが同じ残高を同時に読み取ってそれぞれ差し引いた結果、残高がマイナスになる。丸めを段階ごとに別々に適用した結果、合計が 1 円ずれる。カード会社の精算ファイルと銀行入金は一致しているのに、内部レジャーの手数料仕訳だけが欠けていて、照合が何日も開いたままになる。こうした問題は単体テストではなかなか捕まえられず、本番で最初の精算ファイルを受け取ってから表面化します。

この記事は 2026 年 12 月時点の **PostgreSQL 19**（2026-11-19）、**TigerBeetle 0.18.2**（2026-12-18）、**Java 25・Spring Boot 4.2** を軸に、複式簿記レジャーと決済照合を実際に動く水準まで設計する方法を六つの部分に分けて整理します。

1. 複式簿記の原理と不変性 — 借方・貸方、五つの勘定区分、逆仕訳
2. PostgreSQL のスキーマと制約 — 4 テーブル、通貨一致の外部キー、コミット時の zero-sum トリガー、スナップショットの罠
3. 並行性とロック順序 — Lost Update、`FOR NO KEY UPDATE`、デッドロックの再試行、ホット勘定
4. 金額精度と多通貨 — `long` 最小単位、`BigDecimal`、ISO 4217、Spring Boot のコード
5. 三者照合パイプライン — 内部レジャー・PSP 精算ファイル・銀行入金、タイミング窓、7 種の例外
6. TigerBeetle 0.18 との比較と導入チェックリスト — PostgreSQL との選択基準、移行手順

レジャーへ届くリクエスト自体の重複防止は、[API 冪等キーの実践設計](/ja/posts/idempotency-key-design/) で扱った `Idempotency-Key` と PostgreSQL のユニーク制約をそのまま前提にします。外部の決済事業者呼び出しとレジャー書き込みを一つのトランザクションにまとめない方法は、[Transactional Outbox パターンの実践設計](/ja/posts/transactional-outbox-pattern/) と [Saga パターンと分散トランザクションの実践設計](/ja/posts/saga-pattern-distributed-transaction-design/) を合わせて読むとよいでしょう。

## 1. 複式簿記の原理と不変性

### 1.1 残高カラム一つで始めるとどこで壊れるか

最も単純なウォレットテーブルは `balance BIGINT` 一列です。最初はうまく動きます。壊れるのは次の三か所です。

- **説明できない**: 残高が 1 円ずれたとき、「どの取引でずれたか」が分かりません。履歴はあっても借方・貸方の対がないため、どちらの脚が抜けたかを再構成できません。
- **一部だけ書かれる**: 出金は成功したのに手数料の仕訳が抜ける、返金は記録したのに元取引の相殺が抜ける、といった形で「片方の脚」だけが残りやすくなります。単式簿記はこの欠落を構造的に防げません。
- **並行性にそのままさらされる**: `SELECT` → 検査 → `UPDATE` の間に別のリクエストが割り込むと残高がマイナスになります（第 3 章）。すべてのリクエストが一つの残高カラムを更新する構造は、ホット勘定の競合にもそのまま弱いままです。

複式簿記はこの三つを **モデルの水準で** 防ぎます。すべての取引は少なくとも二行（仕訳）で記録され、借方合計と貸方合計は常に等しくなります。どちらかの行が抜けると合計が合わず、コミット自体が失敗します。

### 1.2 借方・貸方、五つの勘定区分、正常残高

会計の五つの勘定区分と正常残高（normal balance）は次のとおりです。

| 区分 | 意味 | 正常残高 | 増える側 | 例 |
|---|---|---|---|---|
| 資産（asset） | 会社が持つもの | 借方（D） | 借方 | PG 入金待ち資金、銀行預金 |
| 負債（liability） | 会社が返すもの | 貸方（C） | 貸方 | 顧客預り金、加盟店精算待ち金 |
| 資本（equity） | 所有者の取り分 | 貸方（C） | 貸方 | 資本金、利益剰余金 |
| 収益（revenue） | 稼いだもの | 貸方（C） | 貸方 | プラットフォーム手数料収益 |
| 費用（expense） | 使ったもの | 借方（D） | 借方 | 決済手数料、為替差損 |

したがって会計等式は `資産 = 負債 + 資本` で、収益・費用まで広げると **借方合計 = 貸方合計** になります。この記事のスキーマは仕訳行の `amount_minor` に符号を付けます。**借方（デビット）は正、貸方（クレジット）は負** です。すると「一つの伝票の合計は 0」という不変条件が `SUM(amount_minor) = 0` という一つの式で表せます。

例えば、顧客預り金 10,000 円で 9,700 円を加盟店へ精算し、300 円の手数料が付く決済を記録すると次のようになります。

| 勘定 | 区分 | 借方（+） | 貸方（−） |
|---|---|---:|---:|
| 顧客預り金 | 負債 | 10,000 | |
| 加盟店精算待ち金 | 負債 | | 9,700 |
| プラットフォーム手数料収益 | 収益 | | 300 |
| **合計** | | **10,000** | **10,000** |

負債勘定に借方仕訳が来ると負債が減ります（顧客預り金の取り崩し）。負債勘定に貸方仕訳が来ると増えます（加盟店に払う金額）。正常残高と逆方向の仕訳は異常ではなく、残高が減る正常な記録です。

### 1.3 レジャー、伝票、仕訳

用語を三層に分けます。

- **レジャー（ledger）**: 勘定科目表（chart of accounts）と仕訳全体を収める帳簿。
- **伝票（journal entry / transaction）**: 一つの経済的事象。`ledger_transactions` の一行。冪等キー、帰属時刻、状態、逆仕訳の対象が付きます。
- **仕訳（entry / line）**: 伝票の下の借方・貸方行。`ledger_entries` の行。勘定、通貨、符号付き金額を持ちます。

この分割が重要なのは、**伝票単位で原子性と説明可能性** が生まれるからです。精算ファイルで見た一取引が内部の一伝票に対応し、伝票を開けばその金額がなぜ出たか（元金・手数料・返金）がそのまま見えます。

### 1.4 不変性（append-only）と逆仕訳

レジャーの仕訳は **一度書いたら直しません**。`UPDATE` も `DELETE` も行いません。運用者が「さっきの金額を 100 円に直してください」と言っても、元の仕訳を書き換える代わりに符号を反転した仕訳を新しい伝票として追加します。これが **逆仕訳（reversal）** です。

- 逆仕訳伝票は `reverses_id` で元伝票を指し、仕訳金額は元伝票の符号を反転します。
- 元伝票あたりの逆仕訳は一度だけ許可します（部分ユニークインデックス）。同じ間違いを二度反転して元に戻す事故を防ぎます。
- 訂正ではなく「もともとそういう取引」だった場合は、逆仕訳したうえで正しい金額の伝票を新しく書きます。
- 会計期間が締められた伝票には手を触れません。`effective_at` がその期間にあるからです。訂正は当期に記録しつつ、`reverses_id` で過去の伝票を指します。

この規則のおかげで、レジャーは **再生可能なログ** になります。どの時点の仕訳を畳み直しても残高が復元でき、訂正履歴も監査にそのまま残ります。

### 1.5 残高は投影（projection）である

表示用の残高は `ledger_entries` を勘定ごとに畳んだ結果です。性能のためにこの結果を `account_balances` テーブルにキャッシュしてよいのですが、**原本はあくまで仕訳** です。キャッシュが仕訳とずれたらキャッシュが誤りであり、定期的に仕訳合計と突き合わせてドリフトを捕まえる必要があります（2.4 節）。この区別を忘れると「残高テーブルを直接直す」誘惑が生まれ、その瞬間にレジャーの不変性が壊れます。

## 2. PostgreSQL のスキーマと制約

### 2.1 四つのテーブル

`ledger_accounts`、`ledger_transactions`、`ledger_entries`、`account_balances` の四つで始めます。

```sql
-- 1. 勘定科目。category と normal_balance が食い違うなら勘定自体が誤り
CREATE TABLE ledger_accounts (
  id             BIGINT      PRIMARY KEY,
  code           TEXT        NOT NULL UNIQUE,     -- 例: user_wallet, merchant_payable, platform_fee
  name           TEXT        NOT NULL,
  category       TEXT        NOT NULL
                 CHECK (category IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  normal_balance CHAR(1)     NOT NULL CHECK (normal_balance IN ('D', 'C')),
  currency       CHAR(3)     NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  allow_negative BOOLEAN     NOT NULL DEFAULT false,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (id, currency),                          -- 複合外部キーの対象
  CHECK ((category IN ('asset', 'expense')) = (normal_balance = 'D'))
);

-- 2. 伝票ヘッダー
CREATE TABLE ledger_transactions (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  idempotency_key TEXT        NOT NULL UNIQUE,    -- 再送されたリクエストは一度だけ反映する
  status          TEXT        NOT NULL DEFAULT 'posted'
                  CHECK (status IN ('pending', 'posted', 'voided')),
  effective_at    TIMESTAMPTZ NOT NULL,           -- どの会計期間に属するか
  posted_at       TIMESTAMPTZ,
  reverses_id     BIGINT      REFERENCES ledger_transactions (id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (reverses_id IS NULL OR reverses_id <> id),
  CHECK ((status = 'posted') = (posted_at IS NOT NULL))
);

-- 元伝票あたりの逆仕訳は一度だけ
CREATE UNIQUE INDEX ledger_transactions_one_reversal
    ON ledger_transactions (reverses_id)
 WHERE reverses_id IS NOT NULL;

-- 3. 仕訳行。amount_minor は借方 + 貸方 -
CREATE TABLE ledger_entries (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  transaction_id BIGINT      NOT NULL REFERENCES ledger_transactions (id),
  account_id     BIGINT      NOT NULL,
  currency       CHAR(3)     NOT NULL,
  amount_minor   BIGINT      NOT NULL CHECK (amount_minor <> 0),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- 仕訳の通貨が勘定の通貨と違えば DB が拒否する
  FOREIGN KEY (account_id, currency) REFERENCES ledger_accounts (id, currency)
);

CREATE INDEX ledger_entries_transaction_idx ON ledger_entries (transaction_id);
CREATE INDEX ledger_entries_account_idx     ON ledger_entries (account_id, id);
```

設計のポイントは四つです。

- **通貨一致を外部キーで強制する。** `ledger_accounts.id` はすでに主キーなので単独でも参照できますが、あえて `UNIQUE (id, currency)` を作り、`ledger_entries (account_id, currency)` から複合外部キーで参照します。これで KRW 勘定に USD の仕訳が入るバグを、アプリケーションではなく DB が防ぎます。通貨カラムのない金額カラムは作りません。
- **冪等性の最終判定は伝票のユニーク制約。** アプリケーションの「もうあるか？」の検索は、競合下で二つのリクエストが同時に通ります。`idempotency_key UNIQUE` が二つ目の INSERT を失敗させ、一度だけ反映させます（[API 冪等キーの実践設計](/ja/posts/idempotency-key-design/)）。
- **逆仕訳は部分ユニークインデックスで一度だけ。** `WHERE reverses_id IS NOT NULL` の部分インデックスなので、通常の伝票（NULL）は制約の対象外です。
- **状態と時刻の整合性。** `posted` の伝票は `posted_at` が必ずあり、`pending`・`voided` にはありません。`CHECK` 一行で防げます。

### 2.2 コミット時の zero-sum 検証 — DEFERRABLE 制約トリガー

「一伝票の仕訳合計は 0 で、仕訳は最低二つ」は DB が守るべき不変条件です。問題は、アプリケーションが仕訳を **一行ずつ** INSERT することです。最初の行を入れた瞬間は合計が 0 でないため、即時チェックのトリガーは必ず失敗します。

PostgreSQL の `CREATE CONSTRAINT TRIGGER ... DEFERRABLE INITIALLY DEFERRED` はトリガーを **コミット時点** へ遅らせます。コミット時には伝票のすべての仕訳が見えるので、合計と件数を検証できます。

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

  -- 通貨ごとに合計 0 でなければならない。一伝票に KRW と USD が混ざればそれぞれ検査する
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

- 制約トリガーは `AFTER ... FOR EACH ROW` でなければなりません。仕訳が N 個ある伝票ならコミット時に N 回実行されますが、検査は冪等なので結果は同じです。
- `NEW.transaction_id` で伝票全体を読み直すので、仕訳の順番に関係なく検証されます。
- コミットが失敗すれば、同じトランザクションの残高キャッシュ更新も伝票ヘッダーもすべてロールバックされます。「仕訳は入ったが残高が変わっていない」といった中途半端な状態は残りません。
- 大量ロード（`COPY`）では `SET CONSTRAINTS ledger_txn_balanced DEFERRED` を明示するか、ロード後の検証クエリに置き換えます。

### 2.3 残高キャッシュと CHECK 制約

`account_balances` は読み取り速度と **非負残高の強制** のために置きます。要点は、`CHECK` 制約は他のテーブルを見られないため、勘定の `normal_balance` と `allow_negative` をこのテーブルにも不変カラムとして複製することです。

```sql
-- 4. 残高投影（キャッシュ）。原本は ledger_entries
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

- 顧客ウォレットのように **マイナスになれない勘定** は `allow_negative = false` にし、`CHECK (allow_negative OR available_minor >= 0)` が `UPDATE` の瞬間に負の値を拒否します。アプリケーションの検査と DB 制約で二重に守ります。
- **利用可能残高（available）** は正常残高から保留中（pending）金額を引いた値です。貸方正常の勘定（負債）は保留出金（pending debit）を引き、借方正常の勘定（資産）は保留入金（pending credit）を引きます。
- 勘定設定（`normal_side`、`allow_negative`）は不変です。変えるときは新しい勘定を作ります。そうしないと残高キャッシュと勘定定義がずれます。
- `fillfactor = 70` は一つの行が頻繁に更新されるとき、同じページ内で HOT 更新が起きやすくします（[PostgreSQL インデックスの実践設計](/ja/posts/postgresql-index-design/)）。
- 定期的に仕訳合計とキャッシュを突き合わせます。

```sql
-- ドリフト検査: キャッシュと仕訳合計が異なる勘定を探す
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

### 2.4 スナップショットの罠 — `id` の順序はコミット順ではない

「前回のスナップショット以降 `id > :last_id` の仕訳だけを読んで残高を集計する」バッチがよくあります。基準が `ledger_transactions.id` や `ledger_entries.id` の時刻だと、**恒久的な欠落** が起きます。

トランザクション A が id 100 を受け取りまだコミットしていない間に、トランザクション B が id 101 を受け取って先にコミットします。バッチは `max(id) = 101` まで読んでコミットします。その後に A がコミットして id 100 が現れても、「101 より後」だけを読むバッチは 100 を永遠に見ません。シーケンス／IDENTITY の値は **割り当て順** であって **コミット順** ではありません。

境界を id ではなく時間やスナップショットで取ります。

- **締め切られた会計期間の `effective_at` カットオフを使う**: 期間が締め切られたとは、その期間の伝票がこれ以上遅れてコミットされないという意味です（締め処理で保証）。ならば `effective_at < :period_end` で安全に集計できます。
- **開いた状態は `pg_snapshot_xmin(pg_current_snapshot())` より古いトランザクションがなくなるまで待つ**: 基準スナップショット時点で進行中だったトランザクションがすべて終わってから集計すれば、より低い id が遅れてコミットして抜けることはありません。
- **ロックを取った `account_balances` を基準にする**: リアルタイムの利用可能残高は仕訳集計ではなく、その勘定行をロックした状態のキャッシュが答えるべきです（第 3 章）。

### 2.5 ホット勘定とサブ勘定シャーディング

すべての決済が通る手数料収益勘定やカード会社の精算勘定は、`account_balances` の一行にロックと更新が集中します。顧客ウォレットは顧客ごとに勘定が分かれ競合が少ないものの、手数料勘定には毎秒数千件の更新が集まります。

- **キャッシュを省く**: ホット勘定は `account_balances` を持たず、必要になったら `effective_at` でパーティションした `ledger_entries` を集計します。元金と手数料の合計は、リアルタイムの利用可能残高を必要としないことが多いのです。
- **サブ勘定でシャーディングする**: `platform_fee_0 .. platform_fee_15` のように勘定を分け、伝票ごとに `hash(transaction_id) % 16` で一つを選びます。各勘定は本物の勘定で、仕訳は依然として zero-sum を守ります。報告時はサブ勘定 16 個を合算します。勘定科目表は長くなりますが、一つのホット行がロック待ちのボトルネックになるのを防げます。
- **バッチにまとめて書く**: 手数料精算のようにリアルタイム性が不要な項目は、一件ごとの伝票ではなく、一定時間・件数ごとに集計して一伝票にします。その場合、精算ファイルとの照合は件ごとではなくバッチ合算のマッチング（5.3 節）として設計します。

```mermaid
flowchart TD
  T["ledger_transactions 1行: idempotency_key UNIQUE"] --> E1["ledger_entries: 顧客預り金 借方 +10,000"]
  T --> E2["ledger_entries: 加盟店精算待ち金 貸方 -9,700"]
  T --> E3["ledger_entries: 手数料収益 貸方 -300"]
  E1 --> Z["通貨別合計 = 0、仕訳数 >= 2（コミット時に DEFERRABLE トリガーが検証）"]
  E2 --> Z
  E3 --> Z
  Z --> B["account_balances 更新: ソート順でロックした勘定行だけ"]
  B --> R["訂正は UPDATE ではなく reverses_id を指す逆仕訳伝票の追加"]
```

## 3. 並行性とロック順序

### 3.1 Lost Update — 読み、検査し、書くの間

```sql
-- こうしてはいけない
SELECT available_minor FROM account_balances WHERE account_id = 42;
-- （アプリケーションで 9,800 <= 10,000 を検査）
UPDATE account_balances
   SET posted_debit_minor = posted_debit_minor + 9800
 WHERE account_id = 42;
```

二つのリクエストが同時に `available_minor = 10,000` を読み、それぞれ 9,800 の検査を通ると、最後の UPDATE が勝って 20,000 が差し引かれます。残高カラムが負になって `CHECK` で二つ目が失敗したとしても、失敗するのは一つ目がすでにコミットした後です。

方法は二つあります。

- **条件付き UPDATE**: `UPDATE account_balances SET ... WHERE account_id = 42 AND available_minor >= 9800 RETURNING ...` で検査と書き込みを一文で原子化します。単純な差し引きには最も短く速い方法です。
- **行をロックしてから処理**: `SELECT ... FOR NO KEY UPDATE` で勘定行をロックし、残高・上限・状態を検査してから仕訳を書きます。複数の勘定・複数の不変条件や、pending の遷移（post、void）を扱うときはこの方法が必要です。

### 3.2 `FOR UPDATE` ではなく `FOR NO KEY UPDATE` を使う理由

PostgreSQL の行ロックモードは四つ（`FOR KEY SHARE`、`FOR SHARE`、`FOR NO KEY UPDATE`、`FOR UPDATE`）です。`ledger_entries` が外部キーで `ledger_accounts` を参照すると、PostgreSQL は INSERT 時に親行へ **`FOR KEY SHARE`** ロックを取ります。

`FOR UPDATE` は `FOR KEY SHARE` と **衝突** します。つまり勘定行を `FOR UPDATE` でロックしている間、その勘定を参照する他のトランザクションの仕訳 INSERT がすべて待ちます。一方 `FOR NO KEY UPDATE` は `FOR KEY SHARE` と衝突しません。キー値を変えない通常の更新なので、外部キー参照を止める理由がないからです。

| ロックモード | 他の `FOR NO KEY UPDATE` と衝突 | `FOR KEY SHARE` と衝突 | 用途 |
|---|---|---|---|
| `FOR KEY SHARE` | いいえ | いいえ | 外部キー検査 |
| `FOR NO KEY UPDATE` | はい | **いいえ** | 残高・状態の更新。この記事の基本 |
| `FOR UPDATE` | はい | はい | 行の削除・キー変更。このスキーマでは不要 |

まとめると、勘定行は `FOR NO KEY UPDATE` でロックし、伝票・仕訳の INSERT は外部キー検査による親への `FOR KEY SHARE` だけに任せます。ロック待ちの列が不必要に長くなるのを防ぎます。

### 3.3 ロック順序 — ID 昇順で一行ずつ

A→B の振込と B→A の振込が同時に来ると、A が勘定 A を、B が勘定 B をロックして互いを待つデッドロック（`40P01`）が起きます。解決は単純です。**ロック対象の勘定 ID を並べ替え、その順でロックします。** どちらのトランザクションも小さい ID を先にロックするので循環が生じません。

```sql
-- 呼び出し側がソートした順で一行ずつロックする。複数行を一文でロックするときも
-- ORDER BY が実際のスキャン順まで保証するかを EXPLAIN で確認する
SELECT id, allow_negative
  FROM ledger_accounts
 WHERE id = $1
   FOR NO KEY UPDATE;
```

複数勘定を一文でロックする `WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE` は、実行計画によってはソート前にロックすることがあります。一括ロックに頼るなら、`LockRows` が `Sort` の下ではなく上で実行されていることを実行計画で確認するのが安全です。勘定が二、三個の通常の振込なら、一行ずつロックするほうが予測しやすく呼び出し回数の負担も小さいです。勘定が多いときは重複の除去とソートをアプリケーションで強制します。

### 3.4 分離レベル — 明示ロック付き READ COMMITTED か SERIALIZABLE か

- **READ COMMITTED（既定）**: `SELECT ... FOR UPDATE`/`FOR NO KEY UPDATE` が待った後は、更新後の最新行を読み直します。だから「ロック → 最新残高の検査 → 書き込み」を明示的に行えば Lost Update を防げます。ただしロックなしで複数の文を読んで判断するロジックは依然として競合に弱いです。
- **SERIALIZABLE**: 直列化異常を検出すると `40001`（serialization_failure）でトランザクションを **丸ごと** ロールバックします。アプリケーションがトランザクション全体を再試行する必要があり、再試行なしの `SERIALIZABLE` は障害を生みます。複数勘定の残高・上限・状態を一括で判断する複雑な不変条件でなければ、`READ COMMITTED` + ソート済み行ロック + 制約のほうが理解しやすく遅くもありません。

### 3.5 デッドロック・タイムアウトの安全網

ソート順ロックでデッドロックはほとんどなくなりますが、別の経路（運用者の修正、一括精算、スキーマ変更）が混ざればやはり起きます。

- **デッドロック（`40P01`）と直列化失敗（`40001`）はトランザクション全体をロールバックして再試行** します。再試行はトランザクションの外で回す必要があるので、`@Transactional` の中で捕まえて再呼び出しする構造（自己呼び出しのプロキシ回避）は避けます。[Spring @Transactional の実践的な落とし穴](/ja/posts/spring-transactional-pitfalls/) で扱った `TransactionTemplate` パターンを使います。
- **`lock_timeout` を短く**（例: `SET LOCAL lock_timeout = '2s'`）し、タイムアウト（`55P03`）も再試行対象にします。`statement_timeout`・`idle_in_transaction_session_timeout` は長いロック待ちの列を断つ安全網です。
- **再試行はジッター付きバックオフ** にします。同じ瞬間に集まった再試行がまたデッドロックを作らないようにします。
- **再試行が二重反映にならないよう** `idempotency_key` が最終防御線です。再試行がすでにコミット済みの最初の試行を書き直すときは `DuplicateKeyException` を捕まえて既存の伝票 ID を返します。

```mermaid
sequenceDiagram
  participant S as LedgerPostingService
  participant DB as PostgreSQL
  S->>DB: BEGIN (READ COMMITTED)
  S->>DB: SET LOCAL lock_timeout = 2s
  S->>S: 勘定 ID の重複を除き昇順にソート（例 10, 20）
  S->>DB: SELECT id FROM ledger_accounts WHERE id = 10 FOR NO KEY UPDATE
  DB-->>S: 勘定 10 をロック
  S->>DB: SELECT id FROM ledger_accounts WHERE id = 20 FOR NO KEY UPDATE
  DB-->>S: 勘定 20 をロック（先にロックした 10 の順序と同じ）
  S->>DB: SELECT id FROM ledger_transactions WHERE idempotency_key = ?
  DB-->>S: なければ次へ、あれば既存 ID を返す
  S->>DB: INSERT INTO ledger_transactions ... RETURNING id
  S->>DB: UPDATE account_balances SET posted_debit_minor = ... WHERE account_id = 10
  S->>DB: UPDATE account_balances SET posted_credit_minor = ... WHERE account_id = 20
  S->>DB: INSERT INTO ledger_entries 借方 10000 そして 貸方 10000
  S->>DB: COMMIT (DEFERRABLE トリガーが合計 0 を検証)
  DB-->>S: COMMIT 成功
  Note over S,DB: 40P01 デッドロックや 40001 直列化失敗なら全体をロールバックしジッター付きバックオフで再試行
```

### 3.6 pending 遷移（与信・キャプチャ）と外部呼び出しの境界

カード与信後にキャプチャするように「先に予約して後で確定」する決済は二段階に分けます。

1. **pending 伝票**: 与信時点で顧客の利用可能残高が減るように、保留金額（`pending_debit_minor`）を押さえます。伝票の状態は `pending`。
2. **post/void 伝票**: キャプチャされたら pending 金額を posted 残高へ移し（`pending_debit_minor` 減、`posted_debit_minor` 増）、キャンセル・期限切れなら pending だけを解放します。`reverses_id` ではなく、別の伝票と状態遷移として記録します。

外部の決済事業者・カード会社の呼び出しを、DB ロックを取ったまま行いません。「与信 API 呼び出し → 応答の保存 → レジャー書き込み」と区切り、事業者タイムアウトで応答が得られない場合に備えて **冪等キーを事業者リクエストにも付けます**。レジャーのトランザクション内で事業者 API を呼ぶ代わりに、[Transactional Outbox パターンの実践設計](/ja/posts/transactional-outbox-pattern/) の outbox と [API 冪等キーの実践設計](/ja/posts/idempotency-key-design/) の再試行規則で外部呼び出しと内部状態を揃えます。注文・決済・精算の複数サービスにまたがる補償フローは、[Saga パターンと分散トランザクションの実践設計](/ja/posts/saga-pattern-distributed-transaction-design/) の補償伝票と同じ考え方です。

## 4. 金額精度と多通貨

### 4.1 `float`/`double` は絶対に使わない

IEEE 754 の浮動小数点は 10 進小数を正確に表現できません。`0.1 + 0.2` は `0.3` ではなく、10 進文字列を経由しなければ `0.10000000000000000555…` がそのまま入ります。JSON パーサが数値を `double` として読んだ瞬間に精度が壊れます。金額は API 境界・DB・メッセージのどこでも `float`/`double` で扱いません。

### 4.2 `long` 最小単位 + `BIGINT` が基本

ほとんどのレジャーは **通貨の最小単位の整数** を `long` と `BIGINT` で保存します。ウォン・円は小数 0 桁なので 1 ウォンが最小単位、ドル・ユーロは 2 桁、クウェート・ディナールやバーレーン・ディナールは 3 桁です（ISO 4217）。

| 通貨例 | 小数桁 | 1.00 を保存する値 |
|---|---:|---:|
| KRW, JPY | 0 | 1 |
| USD, EUR | 2 | 100 |
| KWD, BHD | 3 | 1,000 |

- **範囲**: `BIGINT` は約 ±9.22×10^18 です。ウォンで 9,223 兆円まで表せます。加算・減算・乗算は `Math.addExact` / `subtractExact` / `multiplyExact` で桁あふれを例外にします。`long` の乗算で静かにあふれる事故を防ぎます。
- **通貨は常に金額と一緒に運ぶ**: `(amount_minor, currency)` 組を値オブジェクトにまとめ、異なる通貨を足すと例外を投げます。DB でも 2.1 節の複合 FK で強制します。
- **最小単位整数の限界**: 利息は `10,000 × 3.5% × 30/365 = 28.767…円` のように途中で小数が出ます。為替レート・税率・割引配分も同じです。この計算は `BigDecimal` で行い、**レジャーに記録する瞬間にだけ** 最小単位へ丸めます。

### 4.3 `BigDecimal` と `DECIMAL(p, s)` — 丸めは一か所だけで

- `BigDecimal` は 10 進数を正確に表しますが、`divide` のように循環小数になる演算は `ArithmeticException` を投げます。`MathContext` か `scale`・`RoundingMode` を明示します。
- **丸め方針をコードの一か所で決める**: 金融では `RoundingMode.HALF_EVEN`（銀行丸め）を基本にします。`HALF_UP` との一枚分の差で精算ファイルが合わなくなるので、方針を文書化してバージョンを付けます。
- **中間計算は高精度で、確定はポスティング境界だけ**: レジャーに書く値は `setScale(scale, HALF_EVEN).movePointRight(scale).longValueExact()` で変換します。`longValueExact()` は小数が残るか範囲を超えると例外を投げ、静かな切り捨てを防ぎます。
- **`BigDecimal.equals` は scale を比較する**: `new BigDecimal("1.0").equals(new BigDecimal("1.00"))` は `false` です。比較は `compareTo` で行います。
- **配分（割引・手数料の按分）は合計を保存する**: 100 円を 3 件に比例配分すると、33.33 ずつ丸めて合計が 99 円になります。各取り分を切り捨てた後、剰余を最大剰余方式で配って合計がちょうど 100 円になるようにします。

```java
public record Money(long minor, Currency currency) {

    public Money {
        Objects.requireNonNull(currency, "currency");
    }

    public Money plus(Money other) {
        requireSameCurrency(other);
        return new Money(Math.addExact(minor, other.minor), currency);   // 桁あふれは例外
    }

    public Money minus(Money other) {
        requireSameCurrency(other);
        return new Money(Math.subtractExact(minor, other.minor), currency);
    }

    public BigDecimal toDecimal() {
        return BigDecimal.valueOf(minor, currency.getDefaultFractionDigits());
    }

    /** BigDecimal を最小単位へ確定する唯一の境界。丸めはここで HALF_EVEN に限る */
    public static Money fromDecimal(BigDecimal amount, Currency currency) {
        int scale = currency.getDefaultFractionDigits();   // KRW 0, USD 2, KWD 3
        long minor = amount.setScale(scale, RoundingMode.HALF_EVEN)
                           .movePointRight(scale)
                           .longValueExact();               // 小数が残るか範囲超過なら例外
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

`java.util.Currency.getDefaultFractionDigits()` は ISO 4217 の小数桁を返します（KRW・JPY 0、USD・EUR 2、KWD・BHD 3）。特殊な通貨（例: CLF の 4 桁）まで扱うなら、この値も明示的な表で管理します。

### 4.4 JSON と API 境界

- **Jackson の `DeserializationFeature.ACCEPT_FLOAT_AS_INT` は既定で有効** です。`{"amountMinor": 100.9}` が静かに 100 になります。必ず無効にし、金額フィールドは整数だけを受け付けます。

```java
JsonMapper mapper = JsonMapper.builder()
        .disable(DeserializationFeature.ACCEPT_FLOAT_AS_INT)
        .build();
```

- 応答は `{"amountMinor": 10000, "currency": "KRW"}` のように整数と通貨コードで送るか、10 進文字列 `"100.00"` で送ります。ブラウザの JavaScript の `Number` は `double` なので、大きい金額は文字列でやり取りしたほうが安全です。
- 入力検証は境界で行います。金額は 0 ではいけません（仕訳行）。通貨コードは 3 文字の大文字、勘定の通貨と一致する必要があります。検証失敗の応答は [Spring Boot の例外処理と RFC 9457 Problem Details の実践設計](/ja/posts/spring-boot-error-handling-problem-details/) の `ProblemDetail` 形式で `type`・`detail` を返すと、クライアントが分岐しやすくなります。

### 4.5 Spring Boot のポスティングサービス

レジャー書き込みは次の順序を一つのトランザクションで実行します。

1. 勘定 ID を重複除去し **昇順にソート** する。
2. 同じ `idempotency_key` があれば既存の伝票 ID を返す。
3. ソート順に勘定行を一行ずつ `FOR NO KEY UPDATE` でロックする。
4. `ledger_transactions` を INSERT し、仕訳を INSERT し、`account_balances` を更新する。
5. コミットする。このとき deferred 制約トリガーが貸借合計と仕訳件数を検証する。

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
                .sorted()                        // デッドロック防止: 常に昇順
                .toList();

        for (int attempt = 1; ; attempt++) {
            try {
                // 試行ごとに新しいトランザクションを開く。再試行は失敗したものの外で回る
                return tx.execute(status -> postOnce(command, accountIds));
            } catch (ConcurrencyFailureException e) {
                // 40P01 デッドロック、40001 直列化失敗、55P03 lock_timeout
                if (attempt >= MAX_ATTEMPTS) {
                    throw e;
                }
                sleepWithJitter(attempt);    // 20ms, 40ms, 80ms + 0〜50% のジッター
            } catch (DuplicateKeyException e) {
                // 同じ idempotency_key が同時に来た場合: 先にコミットした伝票を返す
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

- **`ConcurrencyFailureException` は Spring のデータアクセス例外変換が `40P01`・`40001`・`55P03` をまとめて扱う親型** です。実際にどの SQLSTATE を再試行しているかは、原因の `SQLException.getSQLState()` をログに出して確認します。
- **冪等性の検索は最終判定ではありません。** 二つのリクエストが同時に「なし」を見て両方 INSERT すれば、一方が `DuplicateKeyException` を受けます。そのときはコミット済みの伝票を探して返します。
- **残高 `CHECK` 違反は再試行対象ではありません。** 残高不足（`23514`）はリクエスト自体を拒否すべきビジネスエラーです。再試行ループで捕まえず、そのまま上げてドメイン例外に変換します。
- **`@Transactional` の自己呼び出しを避ける。** 同じビーンのメソッドを呼んでもプロキシを通りません。`TransactionTemplate` を使えば、再試行ループとトランザクション境界がコードにそのまま現れます。
- **残高キャッシュが不要なホット勘定** は `account_balances` の UPDATE を省き、2.5 節のシャーディング・集計戦略を使います。

## 5. 三者照合パイプライン

### 5.1 内部レジャー、PSP 精算ファイル、銀行入金

決済照合は三つの出所を突き合わせます。

- **内部レジャー**: `ledger_transactions`/`ledger_entries` の伝票。件ごとの決済金額と手数料仕訳があります。
- **PSP 精算ファイル**: カード会社・PG が送る精算明細。件ごとのキャプチャ・返金・手数料と、バッチ支払（payout）の合計があります。
- **銀行入金内訳**: PSP が実際に口座へ入れたお金。ふつうは複数件を合算した純額（net）の一行です。

三つの出所が異なるのは正常です。PSP は件ごとの手数料を差し引き、返金・チャージバック・予備金（reserve）を相殺して純額を送金します。つまり内部レジャーの 10 件、PSP 精算ファイルの 10 件、銀行入金 1 件が **金額は違うが説明できる** 必要があります。照合は「金額が等しいか」ではなく、「差が **どこから来たか** で説明できるか」を検証する作業です。

### 5.2 取り込みと正規化 — 原本を残し、再取り込みを冪等に

```sql
-- PSP 精算ファイルから正規化した一行
CREATE TABLE settlement_records (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provider     TEXT        NOT NULL,              -- card_acquirer, pg_a, pg_b
  file_id      TEXT        NOT NULL,
  external_ref TEXT        NOT NULL,              -- PSP 取引 ID
  kind         TEXT        NOT NULL
               CHECK (kind IN ('capture', 'refund', 'fee', 'payout', 'chargeback')),
  amount_minor BIGINT      NOT NULL,
  currency     CHAR(3)     NOT NULL,
  settled_at   TIMESTAMPTZ NOT NULL,
  raw_hash     BYTEA       NOT NULL,
  UNIQUE (provider, file_id, external_ref, kind)
);

-- 銀行入金内訳
CREATE TABLE bank_lines (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bank_account TEXT        NOT NULL,
  bank_ref     TEXT        NOT NULL,
  amount_minor BIGINT      NOT NULL,
  currency     CHAR(3)     NOT NULL,
  credited_at  TIMESTAMPTZ NOT NULL,
  UNIQUE (bank_account, bank_ref)
);

-- 照合結果の一件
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
  match_delta_minor BIGINT      NOT NULL DEFAULT 0,   -- 内部金額 - 外部金額、符号を保持
  rule_id           TEXT,
  rule_version      TEXT,
  resolved_at       TIMESTAMPTZ,
  CHECK (match_status <> 'MATCHED' OR match_delta_minor = 0),
  CHECK (match_status <> 'MATCHED_TOLERANCE' OR (rule_id IS NOT NULL AND rule_version IS NOT NULL)),
  CHECK (match_status <> 'EXCEPTION' OR exception_type IS NOT NULL)
);
```

- **ファイル単位の冪等性**: 同じ `file_id` を再アップロードしても `UNIQUE` 制約とファイルハッシュが重複取り込みを防ぎます。原本ファイルと `raw_hash` は保管し、行ハッシュ・ファイルハッシュは再処理の判断に使います。
- **`match_delta_minor` は符号付き整数で、0 でないなら必ず理由が要ります。** `AMOUNT_MISMATCH` なのに delta が 0、または `MATCHED` なのに delta が 0 でない行があれば照合ロジックのバグです。静かに通すコードを禁じることが照合システムの中核ルールです。
- **許容誤差ルールは行にバージョンを刻む**: 「為替の丸め 1 円以内を許容」のようなルールが通ったら、`rule_id`・`rule_version` をケースに残し、後でルールが変わっても過去の判定を再現できるようにします。
- **金額は照合通貨で比較する**: 元取引通貨と精算通貨が違うなら両方の金額を保存し（5.5 節）、同じ通貨同士で比較します。

### 5.3 段階的マッチング — 1:1、合算、許容誤差、手動

1. **1:1 完全一致**: PSP の `external_ref` と内部伝票の参照 ID、金額、通貨がすべて一致すれば `MATCHED`。最も多く、最も速い経路です。
2. **1:N / N:1 バッチ合算**: PSP のバッチ支払 1 件が内部決済 N 件の合計（手数料・返金を引いたもの）と一致すればマッチします。内部レジャーで **元金・手数料・返金・予備金を分解** し、PSP payout 行の構成項目と一つずつ突き合わせ、最後に合計を再確認します。合計だけで通すと手数料仕訳の欠落を見逃します。
3. **許容誤差ルール**: 丸め・為替・手数料差で delta があるがルールの範囲内なら `MATCHED_TOLERANCE` として記録します。外れれば次の段階へ。
4. **手動レビュー**: 最初の三段階で説明できなければ `EXCEPTION`/`BREAK` としてキューへ渡し、担当者が確認します。手動解決も `resolved_at` と理由を残します。

```mermaid
flowchart TD
  A["PSP 精算ファイル受信 (CSV)"] --> N["事業者別アダプタで共通スキーマに正規化"]
  B["銀行入金内訳の受信"] --> N
  C["内部レジャー: posted 伝票と仕訳"] --> M1["段階 1: 1:1 完全一致（参照 ID、金額、通貨）"]
  N --> M1
  M1 -->|"一致"| OK["MATCHED, match_delta_minor = 0"]
  M1 -->|"合算で説明可能"| M2["段階 2: 1:N / N:1 バッチ合算（元金、手数料、返金、予備金を分解）"]
  M2 -->|"一致"| OK
  M2 -->|"許容誤差内"| M3["段階 3: 許容誤差ルール適用（rule_id, rule_version を記録）"]
  M3 -->|"充足"| TOL["MATCHED_TOLERANCE, delta とルールを記録"]
  M3 -->|"未充足"| M4["段階 4: 手動レビューキュー"]
  M1 -->|"不一致"| W{"精算タイミング窓（T+1〜T+3 営業日）の中か?"}
  M2 -->|"不一致"| W
  W -->|"はい"| P["PENDING または TIMING_GAP"]
  W -->|"いいえ"| X["EXCEPTION または BREAK へ昇格"]
  P -->|"翌営業日に再照合"| M1
  M4 --> X
```

例えば 10,000 円の決済 10 件、一件あたり手数料 300 円なら、PSP payout は `100,000 − 3,000 = 97,000 円`、銀行入金は 97,000 円の一行です。内部レジャーの決済伝票 10 件（それぞれ顧客預り金 借方 10,000、加盟店待ち金 貸方 9,700、手数料収益 貸方 300）と、PSP ファイルの capture 10 行・fee 10 行・payout 1 行、銀行行 1 件を合算マッチングで結びます。このとき内部の待ち金 9,700 × 10 = 97,000 円が payout と銀行行に一致するかが判定基準です。

### 5.4 精算タイミング（T+1〜T+3）— 窓の内は正常、外は例外

- 決済は今日、PSP 精算ファイルは T+1、銀行入金は T+2〜T+3 営業日に届くのが正常です。だから **予定精算日（`expected_settle_date`）を先に計算** し、その日より前に不一致を例外にしません。
- 窓の中の不一致は `PENDING` または `TIMING_GAP` として毎日再照合します。窓を過ぎたら `EXCEPTION`/`BREAK` へ昇格し、ダッシュボードに経過日数（aging）を表示します。
- 営業日の計算には事業者・市場ごとの **休日カレンダー** と締め時刻が必要です。土曜の決済は月曜に精算され、連休前の締め以後の決済は一日ずれます。
- 精算タイミングと実際のエラーを分けないと、ダッシュボードがノイズで埋まり、本当の欠落（`MISSING_BANK_CREDIT`）が埋もれます。

### 5.5 為替（FX）取引

取引通貨と精算通貨が違うなら **両方の金額を保存** します。

- 元取引通貨の金額（例: USD 100.00）と精算通貨の金額（例: KRW 137,500）をそれぞれのカラムに持ちます。一方だけを保存してレートで逆算すると、後でレートが変わったとき数字を再現できません。
- **銀行照合は精算通貨基準** で行います。銀行口座にはウォンが入るので、ウォンの入金行とウォンの精算金額を合わせます。
- 適用レートと出所（PSP 公表レート、自社レート、基準時刻）も一緒に保存します。レート差で生じたデルタは `FX_VARIANCE` 例外または許容誤差ルールの対象で、損益は為替差損・為替差益勘定に仕訳します。
- 表示通貨と精算通貨は同じなのに手数料だけ別通貨で請求される場合は、通貨ごとに仕訳を作り、通貨別の zero-sum を守ります（2.2 節）。

### 5.6 例外 7 種

| 例外種別 | 定義 | よくある原因 | 対応 |
|---|---|---|---|
| `AMOUNT_MISMATCH` | 同じ取引なのに金額が違う | 手数料計算・丸め差、部分キャプチャ | delta を記録、ルール違反なら手動レビュー |
| `TIMING_GAP` | タイミング窓の中でまだ来ていない | T+1〜T+3 の正常な遅延、休日 | `PENDING` を維持、毎日再照合 |
| `MISSING_PSP_RECORD` | 内部にはあるが PSP ファイルにない | PSP の漏れ、バッチ未受信、参照 ID 不一致 | PSP へ確認、資料を添付 |
| `MISSING_BANK_CREDIT` | PSP 精算にはあるが銀行入金がない | 送金遅延、口座違い、PSP の保留 | 銀行・PSP へ確認、窓超過で昇格 |
| `FX_VARIANCE` | レート差で精算金額が違う | レート基準時刻のずれ、公表レート差 | 許容誤差ルールと為替差損益の仕訳 |
| `DUPLICATE` | 同じ取引が二度現れる | ファイル再受信、再試行中の重複記録 | 重複取り込み防止、冪等キー確認 |
| `UNKNOWN_TRANSACTION` | 外部にはあるが内部伝票がない | レジャーの欠落、別サービスでの記録 | レジャーを遡及、必要なら修正伝票 |

例外ごとに **オーナー（誰が処理するか）** と **SLA** を決めます。`TIMING_GAP` は自動で閉じ、`MISSING_*` は PSP・銀行への対外確認が必要、`AMOUNT_MISMATCH` はたいてい開発チームが計算ロジックを見ます。

### 5.7 運用 — 毎日決まった時刻に、結果を残す

- 照合は [Spring Batch 大規模バッチの実践設計](/ja/posts/spring-batch-large-scale-design/) のようなバッチジョブで毎日回します。入力ファイルごとにジョブ実行 ID を残し、どのファイルがどの判定を生んだかを追えるようにします。
- **通知基準**: `EXCEPTION` 件数、未解決の経過日数、delta 合計（金額基準）、`MISSING_BANK_CREDIT` 件数。件数だけでなく金額合計も見ます。
- **レジャーの整合性検査も同じバッチに入れます**: 通貨別 zero-sum 違反（制約があれば 0 のはず）、残高キャッシュのドリフト（2.3 節のクエリ）、逆仕訳の重複。
- 運用者の手動伝票は専用の勘定科目・理由コードを付け、監査ログを残します。手動伝票も同じ zero-sum トリガーとロック規則を通す必要があります。

## 6. TigerBeetle 0.18 との比較と導入チェックリスト

### 6.1 TigerBeetle は何を肩代わりするか

TigerBeetle は **金融取引レジャーのためだけに作られた OLTP データベース** です。テーブルは事実上 `Account` と `Transfer` の二つで、SQL の代わりに専用クライアント API で勘定を作り、振込を提出します。

- **厳密な直列化可能性（strict serializability）**: すべての振込を単一コアで一つずつ実行したかのように順序付けます。分離レベルの選択はありません。
- **append-only の不変ログ**: 振込は修正・削除しません。訂正は逆方向の振込（または `void_pending_transfer`）です。
- **エンドツーエンドの冪等性**: クライアントが作る 128 ビットの `id` が各振込の一意キーで、同じ `id` は一度だけ処理されます。再試行ループがあっても二重反映は起きません。
- **二段階の pending 振込**: `flags.pending` で予約し、`flags.post_pending_transfer` で確定、`flags.void_pending_transfer` で解除します。`AMOUNT_MAX`（2^128−1）を渡すと予約金額全額を確定し、より小さい金額なら一部確定して残りを復元します。`timeout` で満了を設定できます。
- **連結振込（linked transfers）**: `flags.linked` を付けたイベント列はすべて成功するかすべて失敗します（最初に失敗したイベントだけ固有のエラー、残りは `linked_event_failed`）。最後のイベントに `linked` を付けると `linked_event_chain_open` エラーです。複式簿記の「借方と貸方が一緒に記録される」を API の水準で保証する仕組みです。
- **勘定ごとのカウンタ**: 勘定に `debits_pending`・`debits_posted`・`credits_pending`・`credits_posted` があります。残高は正常方向に応じて `debits_posted − credits_posted`（資産・費用）またはその逆（負債・資本・収益）で計算します。
- **`ledger` フィールド**: 勘定を資産の種類ごとにまとめる 32 ビット識別子です。同じ `ledger` の勘定同士しか振込できないので、通貨ごとに ledger 番号を分ける形で多通貨をモデル化します。
- **VSR 合意と HLC タイムスタンプ**: システム時計の同期に依存せず、リーダーがタイムスタンプを付けます。

制約もはっきりしています。TigerBeetle には SQL の結合や任意の検索がありません。読み取りは `lookup_accounts`、`lookup_transfers`、`get_account_transfers`、`get_account_balances`、`query_transfers` などの限られた API で、分析・レポーティング用のデータは CDC で別の保存先へ出します。したがって実務では「レジャーは TigerBeetle、メタデータ・検索・レポーティングは PostgreSQL」というハイブリッドがよく出てきます。

### 6.2 0.18.2 までのリリース — 運用者が見るべき変更

2026 年 12 月時点の CHANGELOG の最新は **0.18.2（2026-12-18）** です。GitHub Releases ページの掲載は執筆時点で **0.18.1（2026-12-10 掲載、CHANGELOG 上は 2026-12-07）** までなので、デプロイパイプラインは CHANGELOG と Releases の両方を確認する必要があります。

- **0.18.2（2026-12-18）**: ホットな LSM パスをインライン化しスタックのコピーと割り当てを除去 — ベンチマーク **+6.6%**、コードサイズ +8KB（+0.23%）。`repair_sync_timeout` を **1 秒** に短縮しレプリカの追いつきを高速化。macOS の `setsockopt` で処理されていなかった `EINVAL` を修正。クライアントライブラリを **PIC（位置独立コード）** でコンパイルし共有ライブラリへリンク可能に。ドキュメント改善。
- **0.18.1（2026-12-07）**: Linux クライアントの **epoll 登録バグ** を修正（OS の最大 TCP バッファが小さいと 0.18.0 クライアントが切断されうる）。同じ `expires_at` を共有する複数の振込が満了時刻前に満了するバグを修正。壊れた AOF ファイルのマージバグを修正。Python クライアントのバッチエンコードを改善。対応下限: **クライアント 0.16.4 以上、アップグレード可能なレプリカ 0.17.7 以上**。
- **0.18.0（2026-11-27）**: **Rust クライアントを公開**、`*_reusable` API（`create_transfers_reusable` など、リクエスト・応答バッファを再利用して暗黙の割り当てを除去）。Linux クライアントが **io_uring から epoll へ移行** — Docker・containerd の既定 seccomp が `io_uring` システムコールを遮断する環境への対応。`expire_pending_transfers` メトリクスを追加。**import + CDC + pending 満了** を併用すると CDC が一部のイベントを取りこぼすバグを修正（アップグレード後に CDC を最初から再生すれば取りこぼしを回復、`imported_event_timestamp_must_not_regress` など）。アップグレード可能なレプリカの下限は 0.17.6。
- **0.17.9（2026-07、CHANGELOG 07-03・GitHub 掲載 07-06）**: LSM Forest の unique keys 変更をロールバック（#3810、互換性問題 #3802）。
- **0.17.0（2026-04-10、GitHub 掲載 04-13）**: `create_accounts`・`create_transfers` が新しいオブジェクトの生成タイムスタンプを返し、追加の往復なしでグローバル順序を知れるようになった。

バージョン互換の規則も覚えておきます。**クライアントは同じリリース以上のレプリカとしか互換がなく**、新リリースの「Oldest supported client version」下限に従います。クライアントを先に上げると古いレプリカと通じないので、レプリカを先に上げてからクライアントを上げる順序が基本です。本番クラスタはふつう 6 レプリカで構成します。

### 6.3 PostgreSQL レジャー vs TigerBeetle

| 項目 | PostgreSQL レジャー | TigerBeetle 0.18.x |
|---|---|---|
| データモデル | 任意のテーブル・結合・ビュー | `Account` と `Transfer` の二つ |
| 分離 | READ COMMITTED / REPEATABLE READ / SERIALIZABLE を選択 | 厳密な直列化可能性のみ（単一コア順序） |
| 並行制御 | 行ロック、ロック順序、制約、再試行 | 内部で直列化、アプリケーションのロック不要 |
| 冪等性 | `idempotency_key UNIQUE` | 128 ビット `id` + 最大 1 回処理 |
| 金額 | `BIGINT` 最小単位 / `NUMERIC` | 128 ビット符号なし整数（u128） |
| 多通貨 | 通貨カラム + 複合 FK | `ledger` フィールドで資産を分離 |
| 予約・確定 | `pending` 状態と保留金額カラム | `flags.pending` / `post` / `void` / `timeout` |
| 連結の原子性 | 一つのトランザクション | `flags.linked` イベント列 |
| 検索・レポーティング | SQL 自由 | 限られた API、CDC でエクスポート |
| 運用 | 慣れた RDBMS、バックアップ・復元ツール | 専用バイナリとクラスタ、VSR 合意 |
| 適する規模 | ほとんどのサービス | ホット勘定の競合が極端な大規模 OLTP |

### 6.4 選択基準 — ほとんどは PostgreSQL で始める

```mermaid
flowchart TD
  A["レジャー要件を整理する: 取引量、ホット勘定、検索パターン、チームの運用力"] --> B{"毎秒数千〜数万件以上の書き込みが単一のホット勘定に集中するか?"}
  B -->|"いいえ"| C["PostgreSQL レジャー: 4 テーブル + 制約 + ソートロック + 冪等キーで十分"]
  B -->|"はい"| D{"複雑な SQL 検索とメタデータを同じ場所で扱う必要があるか?"}
  D -->|"はい"| E["ハイブリッド: OLTP レジャーは TigerBeetle、メタデータとレポーティングは PostgreSQL（CDC 同期）"]
  D -->|"いいえ"| F["TigerBeetle 単独導入を検討、レポーティング用の CDC パイプラインは別設計"]
  C --> G["どちらでも、先に照合パイプラインと逆仕訳ルールを整える"]
  E --> G
  F --> G
```

- **PostgreSQL で始める**: ほとんどのコマース・SaaS は毎秒数百〜数千件の水準で、残高・精算・レポーティングを SQL 一か所で扱える利点が大きいです。残高キャッシュを勘定ごとに分け、ホット勘定だけシャーディングすれば十分です（2.5 節）。この記事のスキーマ・制約・ロック順序・再試行が出発点になります。
- **TigerBeetle を検討するとき**: 毎秒数千〜数万件以上の書き込みが少数のホット勘定に集中し、厳密な直列化可能性と不変レジャーを専用 OLTP エンジンで保証したいときです。アプリケーションがロック順序と分離レベルを直接扱わずに済み、128 ビット id の冪等性と pending 振込が標準で付いてきます。
- **ハイブリッド**: レジャーの書き込み経路は TigerBeetle、注文・商品・勘定メタデータ・レポーティングは PostgreSQL に置きます。二つの保存先の整合性は CDC か outbox で揃え（[Transactional Outbox パターンの実践設計](/ja/posts/transactional-outbox-pattern/)）、照合は「TigerBeetle レジャー ↔ PSP 精算 ↔ 銀行入金」で同じです。
- **分散ロックで代用しない**: レジャーの直列化は [分散ロックの実践設計](/ja/posts/distributed-lock-design/) の Redis ロックや [MySQL InnoDB のロックとデッドロック実務](/ja/posts/mysql-innodb-locks-and-deadlocks/) のギャップロックで解く問題ではなく、制約と行ロック順序、または専用レジャーエンジンで解く問題です。

### 6.5 導入・移行チェックリスト

**モデル・方針**

- [ ] 勘定科目表（chart of accounts）と、勘定ごとの `category`・`normal_balance`・`currency`・`allow_negative` を文書化した。
- [ ] 通貨ごとの小数桁と丸め方針（`HALF_EVEN` など）にバージョンを付け、丸めはポスティング境界の一か所だけで行う。
- [ ] 訂正は逆仕訳のみで、逆仕訳伝票は元伝票あたり一度だけ許可する。
- [ ] 会計期間の締め（`effective_at` カットオフ）と締め後の訂正手順を決めた。

**スキーマ・制約**

- [ ] 通貨一致を複合外部キーで強制した（`ledger_accounts (id, currency)`）。
- [ ] 伝票あたり仕訳 2 個以上、通貨別合計 0 をコミット時の DEFERRABLE トリガーで強制した。
- [ ] `idempotency_key` のユニークと、逆仕訳の部分ユニークインデックスがある。
- [ ] マイナス不可の勘定は残高キャッシュの `CHECK` 制約で防ぎ、ホット勘定はキャッシュ省略かサブ勘定シャーディングを決めた。
- [ ] 残高キャッシュのドリフト検査と定期的な再構築手順がある。

**並行性・運用**

- [ ] 勘定行は常に ID 昇順で、`FOR NO KEY UPDATE` でロックする。
- [ ] `40P01`・`40001`・`55P03` だけをトランザクション外でジッター付きバックオフ再試行し、残高不足などのビジネスエラーは再試行しない。
- [ ] `lock_timeout`・`statement_timeout`・`idle_in_transaction_session_timeout` を設定した。
- [ ] 外部決済事業者呼び出しは DB ロックの外で行い、outbox・冪等キーで再試行の安全性を確保した。
- [ ] デッドロック・再試行・ロック待ち・照合例外を監視し、通知基準を決めた。

**照合・移行**

- [ ] 三者（内部レジャー・PSP 精算ファイル・銀行入金）の取り込みがファイル単位で冪等で、`match_delta_minor` に符号と理由が残る。
- [ ] 1:1 → 合算 → 許容誤差（ルールバージョン記録）→ 手動レビューの順序と、タイミング窓（T+n 営業日）を実装した。
- [ ] FX 取引は取引通貨・精算通貨の金額とレートを両方保存し、精算通貨基準で銀行と照合する。
- [ ] TigerBeetle へ移行するなら: クライアント・レプリカのバージョン互換表、6 レプリカ構成、128 ビット id 生成器（一意性保証）、pending 満了、CDC エクスポート経路を確認した。
- [ ] 移行は既存レジャーとの並行記録（shadow ledger）→ 期間締め境界でのカットオーバー → 過去期間の照合再現の順で行う。移行期間も両側で照合バッチを回し、合計が一致するか確認する。

### 6.6 まとめ

複式簿記レジャーの核は「借方と貸方が等しい」の一行で、決済照合の核は「差がどこから来たかで説明できる」の一行です。PostgreSQL ではこれを 4 テーブル、複合外部キー、コミット時の zero-sum トリガー、`FOR NO KEY UPDATE` のソートロック、`BIGINT` 最小単位と `BigDecimal` の境界丸め、三者照合パイプラインで実装します。取引量とホット勘定の競合が PostgreSQL の限界を超え始めたら、TigerBeetle 0.18.x の厳密な直列化可能性・pending 振込・連結振込・128 ビット id 冪等性を検討しますが、照合パイプラインと逆仕訳ルールはどちらでも先に整えておくべきです。
