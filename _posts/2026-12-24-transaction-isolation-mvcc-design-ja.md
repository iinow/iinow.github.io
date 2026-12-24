---
layout: post
title: "トランザクション分離レベルと MVCC の実務設計 — Lost Update・Write Skew から PostgreSQL SSI、MySQL InnoDB まで"
summary: "PostgreSQL・MySQL InnoDB の分離レベルの実際の違い、Lost Update・Write Skew の再現、SSI と SIReadLock、subxid 64 件の罠、MySQL の読み取り、Spring の 40001 再試行までまとめます。"
image: /img/og/transaction-isolation-mvcc-design-ja.png
image_alt: "トランザクション分離レベルと MVCC の実務設計 — Lost Update・Write Skew から PostgreSQL SSI、MySQL InnoDB まで"
category: 開発
lang: ja
ref: transaction-isolation-mvcc-design
permalink: /ja/posts/transaction-isolation-mvcc-design/
---

<dl class="facts">
  <div><dt>PG 既定</dt><dd class="long">RC</dd></div>
  <div><dt>MySQL 既定</dt><dd class="long">RR</dd></div>
  <div><dt>subxid キャッシュ</dt><dd class="long">64</dd></div>
  <div><dt>再試行コード</dt><dd class="long">40001</dd></div>
</dl>

「トランザクション分離レベルを上げれば安全だ」という言葉は半分だけ正しいです。PostgreSQL の既定 `READ COMMITTED` と MySQL InnoDB の既定 `REPEATABLE READ` は名前が同じレベルの場合も内部の動作が異なり、`REPEATABLE READ` を使っても **Write Skew** のような直列化異常は防げません。逆に `SERIALIZABLE` を有効にすると安全になる代わりに、アプリケーションが `40001`（`serialization_failure`）を受け取り **トランザクション全体をやり直す**構造を用意しなければなりません。

2026 年 12 月時点の基準文書は三つです。分離レベルの定義と SSI 動作は **PostgreSQL 19 公式文書 13.2 Transaction Isolation** と **13.5 Serialization Failure Handling**、MVCC 内部とサブトランザクションは **67.3 Subtransactions**、InnoDB の分離レベルと読み取り方式は **MySQL 8.4 Reference Manual 17.7.2** です。これらの文書の文をそのまま写すと、移行で予想外の罠に当たります。たとえば MySQL `REPEATABLE READ` では `SELECT COUNT(*)` が 0 件だったのに、その直後の `DELETE` が別トランザクションがコミットした複数行を削除します。PostgreSQL `SERIALIZABLE` はブロッキングなしで隠れた述語ロック（`SIReadLock`）を残し、`SAVEPOINT` を繰り返すとバックエンドあたり 64 個を超えた `subxid` が `pg_subtrans` のディスク参照につながります。

この記事では、本番に載せる前に決めるべき設計を六つに分けて扱います。

1. SQL 標準の 4 段階と PostgreSQL・InnoDB の実際の実装差
2. Dirty Read・Non-Repeatable Read・Phantom・Lost Update・Write Skew と防御策の選択
3. PostgreSQL MVCC 内部（スナップショット・Hint Bit・subxid 64 件）と SSI（`SIReadLock`）
4. MySQL InnoDB の Consistent Read と Current Read、Gap Lock、SERIALIZABLE
5. 分離レベルの選択戦略と Spring `@Transactional` + `40001` 再試行パターン
6. 運用の診断・監視・障害対応とチェックリスト 12 項目

## 1. SQL 標準と実際のエンジンの違い

### 1.1 標準は 4 段階、エンジンの実装は異なる

SQL 標準は、四つの分離レベルを異常現象の許容可否で定義します。PostgreSQL 文書 13.2 は異常現象を四つに整理します。**Dirty Read** はまだコミットされていない別トランザクションの書き込みを読むこと、**Non-Repeatable Read** は再読した値が別トランザクションのコミットで変わっていること、**Phantom Read** は同じ条件のクエリ結果集合が変わること、**Serialization Anomaly** はコミットされたトランザクション群の結果がどの直列実行順序でも説明できないことです。

PostgreSQL は要求としては標準の 4 レベルをすべて受け付けますが、内部的には **3 段階**しか実装していません。`READ UNCOMMITTED` を要求しても `READ COMMITTED` と同じに動作します。MVCC 構造への唯一合理的な対応付けだからです。また PostgreSQL の `REPEATABLE READ` は Dirty Read・Non-Repeatable Read だけでなく **Phantom Read も許しません**。標準は最低保証だけを定めるため、より強い保証は許されます。代わりに `REPEATABLE READ` で Serialization Anomaly は起こり得ます。

MySQL InnoDB は標準の 4 段階をすべて提供し、既定値は **`REPEATABLE READ`** です。`READ COMMITTED` では文ごとに新しいスナップショットを読み、ギャップロック（Gap Lock）が無効になり、行ベースのバイナリログだけがサポートされます（`binlog_format=MIXED` ならサーバーが自動で ROW に切り替えます）。`SERIALIZABLE` は `REPEATABLE READ` に近いものの、`autocommit` が無効なら通常の `SELECT` を暗黙に `SELECT ... FOR SHARE` に変え、読み取りまでロックします。

| 分離レベル | PostgreSQL の動作 | MySQL InnoDB の動作 |
|---|---|---|
| READ UNCOMMITTED | RC として動作（Dirty Read 不可） | Dirty Read 可能 · ほかは RC と同じ |
| READ COMMITTED | 既定値 · 文ごとに新しいスナップショット | 文ごとに新しいスナップショット · ギャップロック無効 |
| REPEATABLE READ | スナップショット固定 · Phantom 不可 · 異常は可能 | 既定値 · 初回読み取りのスナップショット · ロック読み取りは最新 |
| SERIALIZABLE | SSI · 非ブロッキング · `40001` で中断 | 通常 SELECT を `FOR SHARE` でロック · ブロック／デッドロック |

共通の注意点があります。PostgreSQL 文書はシーケンスの値がトランザクションと無関係に即座に見え、ロールバックされないと明記しています。シーケンスは識別子の発行用であって「ロールバック可能なカウンター」ではありません。[分散 ID 生成の実務設計](/ja/posts/distributed-id-uuidv7-tsid-snowflake-design/)で扱った UUIDv7・TSID のように衝突しない ID を作るためだけに使い、業務カウンターは通常の行とロックで扱います。

### 1.2 MVCC の核心 — 読み取りは止めず、書き込みは新しいバージョンを作る

両エンジンとも MVCC（多版同時実行制御）を使います。行をその場で書き換えるのではなく新しいバージョンを作り、各バージョンに **いつ誰が作ったか、いつ消したか**（PostgreSQL は `xmin`/`xmax` のトランザクション ID、InnoDB は `DB_TRX_ID` と undo ログ）を残します。`SELECT` は自分のスナップショット時点で見えるバージョンを選び、その間に別トランザクションが同じ行を更新しても読み取りを止めません。この利点の代償は二つです。

- **古いバージョンの掃除**：`VACUUM` が必要です。[PostgreSQL VACUUM と Autovacuum の実務チューニング](/ja/posts/postgresql-vacuum-autovacuum-tuning/)で扱った `xmin` horizon と dead tuple の掃除が遅れると、bloat と wraparound が来ます。InnoDB では undo ログと purge スレッドが同じ役割です。
- **スナップショットの錯覚**：「トランザクション中は同じデータを見る」は **読み取り** についての約束で、そのスナップショットが直列実行可能性を保証するわけではありません。その隙間を埋めるのがロック、原子的な UPDATE、制約、そして PostgreSQL の SSI です。

## 2. 核心の異常現象と再現

### 2.1 五つの異常現象

分離レベルを選ぶとき実際に問題になるのは五つです。前三つは標準用語で、後ろ二つはスナップショット分離（PostgreSQL `REPEATABLE READ`、MySQL InnoDB の既定値）でも起こる現象です。

| 異常現象 | 内容 | 主に起きる場所 | 代表的な防御 |
|---|---|---|---|
| Dirty Read | コミット前の値を読む | `READ UNCOMMITTED`（InnoDB） | 分離レベルの引き下げ禁止 |
| Non-Repeatable Read | 同じ行を再読すると値が違う | `READ COMMITTED` | スナップショット分離、単文化 |
| Phantom Read | 同じ条件の結果集合が変わる | `READ COMMITTED`（InnoDB） | スナップショット、Next-Key Lock、Materialize |
| Lost Update | 二つの更新の片方が上書きされる | 読んで更新して書くアプリケーションコード | 原子的な UPDATE、行ロック、楽観的バージョン |
| Write Skew | 別の行を更新したのに条件が一緒に壊れる | スナップショット分離全般 | SERIALIZABLE、交差行ロック、制約 |

### 2.2 Non-Repeatable Read と Phantom — スナップショットの範囲

PostgreSQL `READ COMMITTED` の `SELECT` は **クエリが始まった時点**のスナップショットでデータベースを見ます。二つの `SELECT` の間に別トランザクションがコミットすれば結果が変わります。一方 `REPEATABLE READ` は **トランザクションの最初の非トランザクション制御文の開始時点**のスナップショットを使います。同じトランザクション内の連続 `SELECT` は同じデータを見ます。

MySQL InnoDB `REPEATABLE READ` の基準点は少し異なります。一貫した読み取り（Consistent Nonlocking Read）は **トランザクションの最初のそのような `SELECT`** が作ったスナップショットを使います。`BEGIN` ではなく最初の `SELECT` の時点です。`START TRANSACTION WITH CONSISTENT SNAPSHOT` を使えば開始時点でスナップショットを固定します。`READ COMMITTED` は一貫した読み取りごとに自分のスナップショットを新しく設定します。

Phantom Read は InnoDB `REPEATABLE READ` でもロック読み取りと DML には現れません。一意インデックスの等値条件でない範囲検索は **Next-Key Lock**（レコードロック＋ギャップロック）で範囲をロックし、別セッションの挿入を防ぐからです。逆に `READ COMMITTED` はギャップロックを外部キー・重複キー検査にしか使わないため、範囲検索中に別セッションが割り込んで phantom が生じ得ます。ロック構造そのものは [MySQL InnoDB ロックとデッドロックの実務](/ja/posts/mysql-innodb-locks-and-deadlocks/)で詳しく扱いました。

### 2.3 Lost Update — 読んで計算して上書き

最も多い事故は、アプリケーションで読んで計算し、絶対値で上書きするコードです。

```sql
-- Transaction A                           -- Transaction B
SELECT balance FROM accounts WHERE id = 1;  -- 100,000
                                           SELECT balance FROM accounts WHERE id = 1; -- 100,000
UPDATE accounts SET balance = 90000
  WHERE id = 1;
                                           UPDATE accounts SET balance = 80000
                                             WHERE id = 1;  -- A's withdrawal disappears
COMMIT;
                                           COMMIT;
```

二つのエンジンの反応は違います。**PostgreSQL `REPEATABLE READ`** で A が先にコミットすると、B の `UPDATE` は自分の開始時に存在しなかった新しいバージョンに会うため、`could not serialize access due to concurrent update`（`40001`）で **B をロールバック**します。同じ `REPEATABLE READ` でも **MySQL InnoDB** は `UPDATE` が最新のコミット済みバージョンを現在読み取り（Current Read）で読んでロックし、80,000 で上書きするので B も成功します。つまり MySQL のスナップショット分離は Lost Update を静かに許します。

防御は分離レベルに頼らず、**書き込みそのものを原子的に**します。

```sql
-- 1. Atomic UPDATE: condition and change in one statement (simplest, strongest)
UPDATE accounts
SET balance = balance - :amount
WHERE id = :id AND balance >= :amount;
-- Zero affected rows means insufficient balance

-- 2. Lock the row, then compute: serializes even across transactions
SELECT balance FROM accounts WHERE id = :id FOR UPDATE;
-- validate, then UPDATE

-- 3. Optimistic version: zero rows on conflict → retry or respond 409
UPDATE accounts
SET balance = :new_balance, version = version + 1
WHERE id = :id AND version = :expected_version;
```

複式簿記や口座振替のように二行以上の合計（借方＝貸方）を守る必要があれば、原子的な UPDATE 一つで済みません。そのときはトランザクション設計と冪等性・整合性検証を一緒に見る必要があり、[複式簿記の元帳と決済の実務設計](/ja/posts/double-entry-ledger-payment-design/)と [API 冪等性キーの実務設計](/ja/posts/idempotency-key-design/)が続く記事です。MySQL なら `UPDATE ... WHERE balance >= :amount` が現在読み取りで行をロックするので、原子的な UPDATE 自体は安全です。

### 2.4 Write Skew — 別の行を更新したのに条件が壊れる

Write Skew は、二つのトランザクションが **重なる行集合を読み、別の行を書き、それぞれ自分が書いた行だけを確認して** 問題ないと判断する場合です。PostgreSQL 文書 13.2.3 の古典例（合計を読んで別の分類に挿入）と同じ構造で、当直システムでよく起きます。「当直は最低 2 名」というルールの下、医師 A と B が同時に自分の当直を外す状況です。

```sql
-- PostgreSQL REPEATABLE READ (MySQL InnoDB REPEATABLE READ also lets this through)
-- Transaction A                           -- Transaction B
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
COMMIT;  -- succeeds
                                           COMMIT;  -- succeeds → zero doctors on call
```

```mermaid
sequenceDiagram
  participant A as 医師 A のトランザクション
  participant B as 医師 B のトランザクション
  participant DB as on_call テーブル
  A->>DB: SELECT count(*) WHERE on_call = true
  DB-->>A: 2 名
  B->>DB: SELECT count(*) WHERE on_call = true
  DB-->>B: 2 名
  A->>DB: UPDATE on_call SET on_call = false WHERE id = A
  B->>DB: UPDATE on_call SET on_call = false WHERE id = B
  A->>DB: COMMIT 成功
  B->>DB: COMMIT 成功
  Note over A,B: 当直 0 名 · 不変条件違反
```

二つのトランザクションが書く行は別なので行ロックは衝突せず、読み取りはスナップショットなので相手のコミットが見えません。PostgreSQL 文書 13.2.2 はこの区間をこう警告します。`REPEATABLE READ` の一貫したビューは「同時トランザクションのどの直列実行とも一致しないことがあり」、このレベルで業務ルールを強制するトランザクションは **明示的なロックなしでは正しく動かない見込みが高い** ということです。

防御手段は四つです。

1. **交差する行を先にロックする**：`SELECT ... FROM on_call WHERE on_call = true FOR UPDATE`。両トランザクションが同じ行にロックをかけるので片方が待ち、コミットの後に相手が変わった値を見ます。PostgreSQL RR では待機後に `40001`、MySQL RR ではロックが解放されると最新の行を再読して条件を再評価します。条件が **存在しない行** についてのもの（例：「その時間帯に予約がないこと」）なら、ギャップロックか上位の行（スケジュール・スロット行）を作ってロックします。
2. **PostgreSQL `SERIALIZABLE`（SSI）**：ロックなしで読み書きの依存を追跡し、危険な組み合わせを `40001` で中断します。
3. **制約・一意性で不変条件をデータに埋め込む**：合計が 0 以上なら `CHECK`、重複がなければ一意制約、項目ごとのロック・カウンター行を置きます。
4. **直列化ポイント（advisory lock・分散ロック）**：同じ不変条件に触れる処理同士を同じキーでロックします。[分散ロックの実務設計](/ja/posts/distributed-lock-design/)の `pg_advisory_xact_lock`・Redis ロックは DB を越える区間をまとめるときに便利ですが、DB 内の不変条件にはトランザクション内のロックのほうが安いです。

### 2.5 どの防御を選ぶか

```mermaid
flowchart TB
  Q0["同時実行の問題がある?"] --> Q1{"同じ行を<br/>読んで更新する?"}
  Q1 -->|"はい"| A1["原子的な UPDATE<br/>行ロック · 楽観的バージョン"]
  Q1 -->|"いいえ"| Q2{"複数行の合計・件数の<br/>不変条件を守る?"}
  Q2 -->|"はい · Write Skew"| Q3{"交差する行を<br/>先にロックできる?"}
  Q3 -->|"はい"| A2["SELECT FOR UPDATE<br/>ロック順序を統一"]
  Q3 -->|"いいえ"| A3["PostgreSQL SERIALIZABLE<br/>制約 · 直列化ポイント"]
  Q2 -->|"いいえ · 一貫性"| A4["REPEATABLE READ<br/>読み取り専用"]
```

判断基準は単純です。**同じ行** の更新ならロックや原子的な文が最も安く、**複数行にまたがる不変条件** なら SSI や制約・直列化ポイントが必要です。「分離レベルを一つ上げれば全部解決する」というアプローチは、MySQL ではブロッキングとデッドロックを招き、PostgreSQL では今回扱う `40001` 再試行を忘れさせます。

## 3. PostgreSQL MVCC 内部と SSI

### 3.1 スナップショットとタプルヘッダ — `xmin`、`xmax`、Hint Bit

PostgreSQL のすべての行バージョンはヒープタプルヘッダに `xmin`（このバージョンを作ったトランザクション ID）と `xmax`（このバージョンを削除・更新したトランザクション ID、なければ 0）を持ちます。`UPDATE` はその場の修正ではなく **新しいタプルバージョン** を作り、古いバージョンの `xmax` に自分の xid を書きます。`DELETE` は `xmax` だけを書きます。

スナップショットは `xmin`（この時点で実行中の最も古い xid）、`xmax`（まだ発行されていない最初の xid）、`xip`（実行中の xid の一覧）で構成されます。バックエンドは共有メモリの `ProcArray` から実行中のトランザクションを読んでスナップショットを作り、`xmax` の上限を `latestCompletedXid + 1` にします。あるバージョンが見えるかどうかは、このスナップショットとタプルの `xmin`/`xmax` を比べて決まります。

ここで性能に直結するのが **Hint Bit** です。タプルの作成・削除トランザクションがコミットしたかを知るには `pg_xact`（CLOG）を見る必要があり、読み取りのたびにそのコストを払います。PostgreSQL は一度確認した結果をタプルヘッダの 4 ビットに残します。`HEAP_XMIN_COMMITTED`・`HEAP_XMIN_INVALID`・`HEAP_XMAX_COMMITTED`・`HEAP_XMAX_INVALID` です。以降の読み取りはこのビットだけを見れば済みます。Hint Bit を立てるのはページを変更することなので、WAL とバッファの dirty を発生させます。読み取り専用レプリカでも最初の読み取りが Hint Bit を立てるためにページ変更が必要になり、`hot_standby` の衝突が起きる理由がここにあります。

MVCC の残り半分は掃除です。どのスナップショットからも見えない時点が過ぎてから `VACUUM` が dead tuple とインデックスを整理します。長いトランザクションが `xmin` horizon を握ると掃除が遅れます。だから `idle_in_transaction_session_timeout` と短いトランザクションが分離レベルと同じくらい重要です（詳しいチューニングは [PostgreSQL VACUUM と Autovacuum の実務チューニング](/ja/posts/postgresql-vacuum-autovacuum-tuning/)）。

### 3.2 サブトランザクションと subxid 64 件の罠

PostgreSQL 文書 67.3 はサブトランザクションをこう説明します。`SAVEPOINT` で明示的に開始でき、**PL/pgSQL の `EXCEPTION` 句** や PL/Python・PL/Tcl もサブトランザクションを作ります。サブトランザクションに実際のトランザクション ID が付くと `subxid` と呼ばれ、書き込みを試みた瞬間に付与され、親トランザクションにも xid が付きます。親子関係は `pg_subtrans` ディレクトリに記録されます。

文書の核心の一文はこれです。**「各バックエンドは最大 64 個の開いた subxid を共有メモリにキャッシュし、それ以降は `pg_subtrans` の subxid エントリを追加参照するためストレージ I/O のオーバーヘッドが大きく増える。」** トランザクションが抱える（ロールバック・解放していない）サブトランザクションが増えるほど、トランザクション管理のオーバーヘッドが増えます。

実務ではこの罠は三か所に現れます。

- **PL/pgSQL `BEGIN ... EXCEPTION ... END` ブロックをループ内で繰り返す**：繰り返すたびにサブトランザクションが生まれます。大量ロード・バックフィルで「行ごとに例外処理」を入れると、一つのトランザクションに数千のサブトランザクションが開き得ます。可能なら集合単位で処理するか、バッチに分けます。
- **`SAVEPOINT` を張って `RELEASE SAVEPOINT` をしない**：ネストした `REQUIRED` の中で `NESTED` 伝播（Spring `PROPAGATION_NESTED`）を使ったり、ドライバや ORM が自動で張る savepoint を解放しなかったりすると、開いた数が積み上がります。Spring の `@Transactional` 既定 `REQUIRED` は savepoint を使わず同じトランザクションに参加します。伝播の動きは [Spring @Transactional の実務的な罠](/ja/posts/spring-transactional-pitfalls/)にまとめてあります。
- **サブトランザクションの xid 消費とスナップショット費用**：subxid も xid 空間を使い、スナップショットの実行中一覧の管理コストを増やします。一つのトランザクションを長く引きすぎず、エラー処理はブロックの外に出して短くロールバック・再試行するほうがよいです。

### 3.3 Serializable Snapshot Isolation（SSI）

PostgreSQL の `SERIALIZABLE` は 9.1 から **SSI（Serializable Snapshot Isolation）** です。文書 13.2.3 は「`REPEATABLE READ` と正確に同じように動くが、同時実行されたトランザクション群の結果をどの直列実行とも一致させられなくする条件を監視する」と説明します。この監視は `REPEATABLE READ` にある以上の **ブロッキングを作らない** が監視コストがあり、直列化異常を起こす条件を検知すると `40001` を出します。

SSI の道具は **述語ロック（predicate lock）** です。PostgreSQL は実際にアクセスしたデータに基づいてロックを残し、`pg_locks` ビューで `mode = 'SIReadLock'` として見えます。このロックは別トランザクションを止めないのでデッドロックの原因になりません。代わりに読み書きの依存を記録します。T1 があるデータを読み、T2 がそのデータを後に書くと `T1 --rw--> T2` の辺ができます。rw 辺が二つつながる **危険な構造（dangerous structure）** `T1 --rw--> T2 --rw--> T3` で T3 が先にコミットすると、SSI は直列順序がないと判断し、関係するトランザクションを `40001` で中断します。

```mermaid
flowchart TD
  T1["T1 · SELECT count = 2<br/>スナップショット読み取り"] --> R1["rw 辺 ①<br/>T2 が T1 の読んだ行を UPDATE"]
  T2["T2 · SELECT count = 2<br/>スナップショット読み取り"] --> R2["rw 辺 ②<br/>T1 が T2 の読んだ行を UPDATE"]
  R1 --> D["rw 辺が二つつながる<br/>危険な構造 · ピボットは T1 か T2"]
  R2 --> D
  D --> E["ピボットが先にコミットすると<br/>相手の COMMIT が 40001"]
```

#### 3.3.1 `SIReadLock` の昇格とパラメータ

述語ロックは最初はできるだけ細かく取られますが、メモリを無限に使えないので粗い単位へ **昇格（promotion）** されます。タプルロック複数 → ページロック → リレーション全体のロックの順です。既定値は PostgreSQL 19 文書 19.12 Lock Management で確認します。

| パラメータ | 既定値 | 意味 |
|---|---|---|
| `max_pred_locks_per_transaction` | 64 | 共有述語ロックテーブルのプロセスあたりオブジェクト数 |
| `max_pred_locks_per_page` | 2 | 1 ページで述語ロックできる行数、超えるとページへ昇格 |
| `max_pred_locks_per_relation` | -2 | 負なら `max_pred_locks_per_transaction / 2` = 32、超えるとリレーションへ昇格 |

この値が小さく昇格が頻発すると **偽陽性の `40001`** が増えます。特に文書は **「Sequential Scan は常にリレーション単位の述語ロックを必要とする」** と明記しています。小さな条件の `SELECT` がフルスキャンで走るとテーブル全体に述語ロックがかかり、少し重なる同時書き込みがすべて直列化衝突に見えます。だから SSI を使うテーブルでは [PostgreSQL インデックスの実務設計](/ja/posts/postgresql-index-design/)のようにインデックススキャンを誘導し、必要なら `max_pred_locks_per_transaction`・`max_pred_locks_per_relation`・`max_pred_locks_per_page` を上げます。`random_page_cost` を下げてインデックススキャンを選好させるのも文書が勧める方法です。

`pg_locks` で確認する方法は簡単です。

```sql
-- Current predicate locks (SIReadLock) and their targets
SELECT pid, locktype, mode, relation::regclass AS rel, page, tuple, granted
FROM pg_locks
WHERE mode = 'SIReadLock';

-- Snapshots and xmin held by older serializable transactions
SELECT pid, state, now() - xact_start AS xact_age,
       backend_xid, backend_xmin, left(query, 60) AS query
FROM pg_stat_activity
WHERE xact_start IS NOT NULL
ORDER BY xact_start
LIMIT 20;
```

#### 3.3.2 SSI の細かいルールと 23505 例外

- **読み取り専用トランザクション**：文書は可能な限り `READ ONLY` と宣言するよう勧めます。読み取り専用トランザクションは多くの場合、開始時点で衝突し得ないと判断して述語ロックをまったく取らないか、コミット前に解放します。`SERIALIZABLE READ ONLY DEFERRABLE` は安全なスナップショットを得られるまで **待つ** 唯一のケースです（Serializable なのにブロッキング）。SSI でブロッキングが起きるのはここだけです。
- **SIReadLock はコミット後も残る**：文書は「SIRead ロックは重なる読み書きトランザクションが終わるまでコミット後も保持する必要があることが多い」と説明します。そのため古いトランザクションが述語ロックテーブルを握ります。
- **一意制約違反（`23505`）の例外**：文書は「キーが存在しないことを明示的に確認してから挿入しても、重なる Serializable トランザクションとの衝突で一意制約違反が起き得る」と明記します。これは直列化失敗の一種ですが、サーバーが読み書きのつながりを見えないため `40001` ではなく `23505` として報告されます。また SSI だからといって `SELECT ... FOR UPDATE` や明示ロックがすべて不要になるわけではありません。文書は不要になった明示ロックは外すよう勧めつつ、`FOR UPDATE` が必要なアプリケーションロジックは残します。

```sql
BEGIN ISOLATION LEVEL SERIALIZABLE;

SELECT count(*) FROM on_call WHERE on_call = true;  -- 2

UPDATE on_call SET on_call = false WHERE id = 'A';

COMMIT;
-- If the competing transaction committed first
-- ERROR: could not serialize access due to read/write dependencies among transactions
-- SQLSTATE 40001 · Detail: Reason code: Canceled on identification as a pivot, during commit attempt.
-- Hint: The transaction might succeed if retried.
```

## 4. MySQL InnoDB の分離レベルと読み取りの罠

### 4.1 Consistent Read と Current Read

MySQL 8.4 文書 17.7.2.3 の要点は、InnoDB の `READ COMMITTED`・`REPEATABLE READ` では通常の `SELECT` が **ロックなしの一貫読み取り（Consistent Nonlocking Read）** であり、`UPDATE`・`DELETE`・ロック読み取り（`SELECT ... FOR UPDATE`、`SELECT ... FOR SHARE`）は **最新のコミット状態を読む現在読み取り（Current Read）** だということです。同じトランザクション内でも通常の `SELECT` と `UPDATE` が別々の時点のデータを見ます。

文書は「一貫した読み取りとロック文を一つの `REPEATABLE READ` トランザクションで混ぜることは勧めない」と書いています。代表的な再現例がこれです。

```sql
-- REPEATABLE READ (InnoDB default)
SELECT COUNT(c1) FROM t1 WHERE c1 = 'xyz';  -- 0 rows: not in the snapshot
DELETE FROM t1 WHERE c1 = 'xyz';            -- deletes rows another transaction just committed!
```

通常の `SELECT` は最初の読み取り時点のスナップショットを見せて 0 件ですが、`DELETE` は最新のコミットバージョンを読んで条件に合う行を見つけます。削除・更新した結果はそのトランザクションにすぐ見えるようになります。この罠は `SELECT` で存在を確認してから `DELETE`・`UPDATE` するコードで、「確認したのと違う行が変わる」形で現れます。

### 4.2 ロック読み取りとギャップロック — `REPEATABLE READ` vs `READ COMMITTED`

InnoDB `REPEATABLE READ` ではロック読み取り・`UPDATE`・`DELETE` のロックが検索条件で変わります。

- **一意インデックス＋一意等値条件**：見つけたインデックスレコード一つだけをロックし、前のギャップはロックしません。
- **その他の条件（範囲、非一意インデックス、インデックスなし）**：スキャンしたインデックス範囲にギャップロック・Next-Key Lock をかけ、別セッションの挿入を防ぎます。これが `REPEATABLE READ` でロック読み取り基準の Phantom が防がれる理由です。
- **インデックスがまったくない**：フルスキャンしたすべてのレコードをロックします。

`READ COMMITTED` は文ごとに新しいスナップショットを使い、**ギャップロックを無効にします**。外部キー制約と重複キーの検査にだけギャップロックを使います。その結果 phantom は起こり得ますが、ロック競合とデッドロックが減ります。文書が整理した違いを表にまとめます。

| 項目 | REPEATABLE READ（既定） | READ COMMITTED |
|---|---|---|
| 一貫読み取りスナップショット | 最初の一貫読み取り時点で固定 | 文ごとに新しいスナップショット |
| ギャップロック | 範囲検索・非一意で使用 | 外部キー・重複キー検査以外は無効 |
| Phantom | ロック読み取り基準で防止 | 発生し得る |
| `UPDATE` 対象外の行 | スキャンした行のロックを保持 | 条件に合う行だけロックし残りはすぐ解放 |
| すでにロックされた行への `UPDATE` | 待機 | semi-consistent read の後に必要ならロック |
| バイナリログ | STATEMENT 可 | ROW 必須（`MIXED` は自動で ROW） |

`semi-consistent read` は `READ COMMITTED` の `UPDATE` ですでにロックされた行に会ったとき、ロックを待たずに最新のコミットバージョンを先に読んで `WHERE` 条件を評価する動作です。条件に合えばその時ロックを取得し、合わなければ解放します。ロック待ちの減少に役立ちますが、「すでにロックされた行」にだけ適用される点を覚えておきます。

### 4.3 InnoDB `SERIALIZABLE` は SSI ではない

MySQL 文書 17.7.2.1 は `SERIALIZABLE` を「`REPEATABLE READ` に似るが、`autocommit` が無効ならすべての通常 `SELECT` を暗黙に `SELECT ... FOR SHARE` に変える」と説明します。`autocommit` が有効なら `SELECT` 自身がトランザクションで読み取り専用と分かるため、一貫読み取りとして直列化でき、ロックしません。

これは PostgreSQL SSI と **決定的に異なるアプローチ** です。InnoDB は読み取りまで共有ロックをかけてブロッキングで直列化し、PostgreSQL は読み取りを止めずに依存を追跡して `40001` で中断します。

- **実装**：PostgreSQL は SSI（スナップショット＋述語ロック追跡）、InnoDB は通常 `SELECT` を `FOR SHARE` でロック。
- **読み取りブロッキング**：PostgreSQL はなし（`READ ONLY DEFERRABLE` のみ例外）、InnoDB は読む行に S ロック。
- **失敗の形**：PostgreSQL は `40001` serialization_failure、InnoDB はロック待ちタイムアウト `1205`・デッドロック `1213`。
- **再試行設計**：PostgreSQL は `40001`・`40P01` が必須、InnoDB はタイムアウト・デッドロック再試行とロック順序設計が中心。読み取りが多いワークロードではロック競合のため不利です。

MySQL は `SERIALIZABLE` を XA トランザクションや同時実行・デッドロック問題の診断で使う特別なレベルとして紹介しています。一般的なサービスで MySQL に Write Skew 防御が必要なら、`SERIALIZABLE` より **交差する行の `SELECT ... FOR UPDATE` のロック順序統一** や **制約・カウンター行** が現実的です。

### 4.4 ロック読み取りで Write Skew を防ぐ

MySQL InnoDB `REPEATABLE READ` で当直の例を防ぐには、`SELECT` をロック読み取りに変えます。

```sql
START TRANSACTION;
SELECT count(*) FROM on_call WHERE on_call = true FOR UPDATE;  -- S locks on both rows
UPDATE on_call SET on_call = false WHERE id = 'A';
COMMIT;
```

二つのトランザクションが同じ二行にロックを取ろうとするので片方が待ちます。先にコミットした側が行を変えると、二つ目はロック解放後に最新のコミットバージョンを読んで `count = 1` を見て自ら中断できます。ただし `SELECT ... FOR UPDATE` は **ギャップロックも含む** ため、範囲条件とインデックス設計によってはデッドロックが生じます。ロック取得順序を統一し、可能なら `ON DUPLICATE KEY UPDATE` や `FOR UPDATE SKIP LOCKED`（作業キュー）を検討します。[MySQL InnoDB ロックとデッドロックの実務](/ja/posts/mysql-innodb-locks-and-deadlocks/)の `performance_schema.data_locks`・`data_lock_waits` 分析もあわせて見てください。

## 5. 分離レベルの選択戦略と Spring @Transactional + 40001 再試行

### 5.1 業務パターン別の選択ガイド

分離レベルは全体の既定値で決め、**不変条件の単位で例外** を設けるのが実務的です。ほとんどの OLTP は `READ COMMITTED` か `REPEATABLE READ` で足り、書き込み競合のある特定のトランザクションだけをロック・SSI・制約で強く守ります。

| 業務パターン | 推奨方式 | 代償・注意 |
|---|---|---|
| 単一行の残高・在庫の減算 | 原子的な UPDATE または `FOR UPDATE` | ロック待ち · 条件未達時は影響行 0 を確認 |
| 読んで検証して書く（同じ行） | 楽観的バージョン（`WHERE version = :v`） | 衝突時は再試行・409 応答 |
| 複数行の合計・件数の不変条件（Write Skew） | PG: `SERIALIZABLE`＋再試行 / MySQL: 交差行ロック・制約 | `40001` 再試行、デッドロック |
| 長い一覧を同じ時点で一貫して読む | PG: `REPEATABLE READ` / MySQL: `REPEATABLE READ` 初回読み取り | 長いスナップショット → VACUUM・purge 遅延 |
| 大量分析・レポート | 読み取りレプリカ＋`READ ONLY` トランザクション | レプリケーション遅延 |
| サービスをまたぐトランザクション | ローカルトランザクション＋Outbox/Saga | 結果整合性 |

一つの原則は分離レベルと無関係です。**トランザクションを短く保つ** ことです。PostgreSQL は `idle_in_transaction_session_timeout`・`statement_timeout`・`lock_timeout` を、MySQL は `innodb_lock_wait_timeout`・`wait_timeout` をトランザクションの長さに合わせて設定します。トランザクション内で外部 HTTP 呼び出しをすると、分離レベルがどれだけ高くてもロック待ちだけが伸びます。[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)の階層別タイムアウト予算もあわせて適用してください。

### 5.2 Spring `@Transactional` の分離レベルの適用ルール

Spring の `@Transactional(isolation = ...)` の既定値は `Isolation.DEFAULT` です。JDBC ドライバーに何も指定せず **データベースの既定値** に従うので、同じコードが PostgreSQL（`READ COMMITTED`）と MySQL（`REPEATABLE READ`）で違う動きをすることがあります。

- **新しいトランザクションを始めるときだけ適用されます**：`REQUIRED`（既定値）で進行中のトランザクションに参加すると、そのトランザクションの分離レベルを引き継ぎます。変えるには `REQUIRES_NEW` で新しいトランザクションを始めます。
- **`REQUIRES_NEW` の副作用**：外側のトランザクションのコネクションと合わせて二つを握り、外側がロールバックしても内側はコミットされます。コネクションプールの枯渇と整合性を一緒に見ます。
- **プロキシ境界**：同じクラス内の呼び出し（self-invocation）や `private` メソッドはプロキシを通らないため、分離レベル・伝播が無視されます。詳しい罠は [Spring @Transactional の実務的な罠](/ja/posts/spring-transactional-pitfalls/)にあります。
- **MySQL と PostgreSQL の混用**：テストを H2 や別 DB で回すと分離レベルの動作差を見落とします。PostgreSQL の `40001` 動作は MySQL のテストでは再現しません。

```java
// Declare the SERIALIZABLE transaction with a template; wrap it with retry outside.
private final TransactionTemplate serializableTx;

public SerializableTxTemplate(PlatformTransactionManager txManager) {
    this.serializableTx = new TransactionTemplate(txManager);
    this.serializableTx.setIsolationLevel(TransactionDefinition.ISOLATION_SERIALIZABLE);
    this.serializableTx.setTimeout(5); // seconds · bound the lock wait
}

public Boolean takeOffCall(UUID doctorId) {
    return retry.execute(ctx ->
        serializableTx.execute(status -> {
            long onCall = jdbc.queryForObject(
                "SELECT count(*) FROM on_call WHERE on_call = true", Long.class);
            if (onCall <= 1) {
                return false; // invariant violation → stop in logic before commit
            }
            jdbc.update("UPDATE on_call SET on_call = false WHERE id = ?", doctorId);
            return true;
        })
    );
}
```

### 5.3 `40001` 再試行パターン — 境界、例外翻訳、バックオフ

PostgreSQL 文書 13.5 は直列化失敗の処理原則を明確にしています。

- `REPEATABLE READ` と `SERIALIZABLE` のどちらも直列化エラーを出し得て、SQLSTATE は常に **`40001`** です。デッドロック **`40P01`** も再試行するのがよいです。
- **トランザクション全体を最初から再試行** します。どの SQL を発行するかを決めるロジックと値の選択まで含めます。PostgreSQL が自動再試行を提供しない理由がこれです。
- 一意キー違反 `23505`・排除制約違反 `23P01` は直列化失敗の一種として出ることがありますが、永続的なエラーでもあり得るので無条件に再試行せず、業務の文脈で判断します。
- 競合が激しいと一度で成功せず、何度も試す必要があります。

#### 5.3.1 例外はどの型で上がるか

Spring Framework 6.2（Boot 4 の基準）は、`JpaTransactionManager` + `HibernateJpaDialect` がコミット・ロールバック時の Hibernate 例外を可能な限り `DataAccessException` のサブタイプに翻訳します。以前は JPA のコミットが拒否されると `JpaSystemException: Unable to commit against JDBC Connection` や `TransactionSystemException` として上がり、`CannotAcquireLockException` で捕まえられない問題がありました（spring-framework #31274）。6.0.3 から SQL 状態 `40001` は `CannotAcquireLockException`（共通の上位型 `PessimisticLockingFailureException`）に分類され、`CannotSerializeTransactionException` は一貫しない JDBC の意味のため deprecated です。

それでも防御的に **例外型と根本原因の SQLSTATE を両方** 確認するのが安全です。JDBC 直接利用では `SQLException` の SQLSTATE、JPA では根本の `SQLException` の SQLSTATE、MySQL では `errorCode` 1213（デッドロック）・1205（ロック待ちタイムアウト）まで見ます。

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
                return true; // MySQL deadlock · lock wait timeout
            }
        }
        if (t instanceof OptimisticLockingFailureException) {
            return true; // optimistic version conflict
        }
    }
    return false;
}
```

#### 5.3.2 再試行境界は `@Transactional` の外側に置く

最も多い誤りは `@Transactional` メソッドの **中で** 再試行ループを回すことです。同じトランザクションは `40001` でロールバックされすでに中断（aborted）状態なので、その中で再試行しても成功しません。再試行境界は必ずトランザクションの **外側** に置き、`@Transactional` と `@Retryable`（または Resilience4j `Retry`）を一つのメソッドに重ねず **別のビーンのメソッド** に分けます。Aspect の順序（再試行がトランザクションより外側）を明示する理由は [サーキットブレーカーと再試行の実務設計](/ja/posts/circuit-breaker-and-retry-design/)にまとめてあります。

```java
@Service
class TransferRetryService {
    private static final int MAX_ATTEMPTS = 4;
    private final TransactionTemplate tx;
    private final SecureRandom random = new SecureRandom();

    TransferRetryService(PlatformTransactionManager txManager) {
        this.tx = new TransactionTemplate(txManager);
        this.tx.setIsolationLevel(TransactionDefinition.ISOLATION_SERIALIZABLE);
        this.tx.setTimeout(5); // seconds · bound the lock wait
    }

    <T> T executeWithRetry(Supplier<T> workInsideTx) {
        for (int attempt = 1; ; attempt++) {
            try {
                return tx.execute(status -> workInsideTx.get()); // new transaction each time
            } catch (RuntimeException ex) {
                if (!isRetryable(ex) || attempt >= MAX_ATTEMPTS) {
                    throw ex;
                }
                backoff(attempt);
            }
        }
    }

    private void backoff(int attempt) {
        // Full jitter: random wait in [0, min(1s, 50ms × 2^(attempt-1)))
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

Spring Retry の `RetryTemplate.builder().exponentialBackoff(initial, multiplier, max, randomized)` や Resilience4j `RetryConfig` の `enableRandomizedWait()`・`randomizedWaitFactor`（0〜1）でも同じジッターを入れられます。**Full Jitter** は待機時間を `[0, min(cap, base × 2^attempt))` から無作為に選ぶ方式で、複数インスタンスが同じ時刻に再試行して同じ行で再び衝突する **thundering herd** を減らします。

#### 5.3.3 再試行してよい処理の条件

再試行はトランザクション全体を再実行するので、処理が **再実行に安全** でなければなりません。

- **外部の副次作用をトランザクション内でしない**：メール・決済 API・HTTP 呼び出しは再試行のたびに重複し得て、失敗したトランザクションの外部呼び出しは戻せません。副次作用はコミット後に Outbox で発行するか（[Transactional Outbox パターン](/ja/posts/transactional-outbox-pattern/)）、別の段階に分けます。
- **再実行の結果が同じであること**：乱数や現在時刻で ID を作ると再試行のたびに違う行ができます。冪等性キーや業務の一意キーで重複を防ぎます（[API 冪等性キーの実務設計](/ja/posts/idempotency-key-design/)）。サービスをまたぐ補償は [Saga パターンの実務設計](/ja/posts/saga-pattern-distributed-transaction-design/)で扱います。
- **スナップショット読み取り・長い I/O を入れない**：再試行の間隔の間にロックを握っていると他のトランザクションの衝突を招きます。`SELECT` の結果をもとに HTTP で他のサービスに問い合わせる構造は再試行コストが大きいです。必要なら [読み取りレプリカと PgBouncer ルーティング](/ja/posts/database-read-write-split-pgbouncer-design/)で重い読み取りを分けます。
- **無限の再試行を防ぐ**：上限回数を使い切ったら 503（または業務エラー 409）で返し、指標を残します。再試行が重ならないよう [サーキットブレーカー](/ja/posts/circuit-breaker-and-retry-design/)と併せて見ます。

```mermaid
sequenceDiagram
  participant C as 呼び出し元
  participant R as 再試行ラッパー
  participant T as トランザクション境界
  participant S as サービスロジック
  participant DB as PostgreSQL
  C->>R: transfer(command)
  loop 最大 4 回 · Full Jitter 待機
    R->>T: 新しいトランザクション開始
    T->>S: 業務ロジック実行
    S->>DB: SELECT · UPDATE
    DB-->>S: 結果
    S->>T: 返却
    T->>DB: COMMIT
    alt 成功
      DB-->>T: OK
      T-->>R: 返却
    else 40001 または 40P01
      DB-->>T: ERROR serialization_failure
      T-->>R: CannotAcquireLockException
      R->>R: バックオフ · ジッター後、新トランザクション
    end
  end
  R-->>C: 成功または最終失敗
```

## 6. 運用の診断・監視とチェックリスト

### 6.1 何を観察するか

分離レベルの問題はほとんど「たまにデータがおかしい」から始まり、計測なしでは再現が難しいです。最初から観察点を残しておきます。

- **古いトランザクション**：PostgreSQL は `pg_stat_activity.xact_start`・`backend_xmin`、InnoDB は `information_schema.innodb_trx` の `trx_started` を見ます。長いトランザクションは PostgreSQL の `xmin` horizon と InnoDB の purge をどちらも握ります。
- **ロック待ち・デッドロック**：PostgreSQL は `pg_locks` の `granted=false` 行と `SIReadLock`、`log_lock_waits` を、InnoDB は `performance_schema.data_lock_waits` と `SHOW ENGINE INNODB STATUS` の `LATEST DETECTED DEADLOCK` を見ます。
- **直列化失敗の頻度**：PostgreSQL はアプリケーションのログ・指標の SQLSTATE `40001`・`40P01`、InnoDB はデッドロック `1213`・タイムアウト `1205` を集計します。
- **述語ロック・undo のメモリ**：PostgreSQL は `pg_locks` の `SIReadLock` 数と `max_pred_locks_*` × `max_connections` の消費を、InnoDB は undo ログ・purge の遅れと `trx_rows_locked` を確認します。
- **サブトランザクション・savepoint の累積**：PostgreSQL は `SAVEPOINT` の解放有無と PL/pgSQL 例外ブロック数、InnoDB は savepoint 使用有無（推奨しない）を点検します。
- **トランザクション長の制限**：PostgreSQL は `idle_in_transaction_session_timeout`・`statement_timeout`・`lock_timeout`、InnoDB は `innodb_lock_wait_timeout`（既定 50 秒）を基準に設定します。

`40001` は DB が自動で指標を上げるわけではないので、**アプリケーションで再試行回数・成功率・最終失敗を Micrometer などで計測** します。再試行が急に増えたら、昇格（promotion）やフルスキャン述語ロックが原因でないかクエリプランから確認します。

### 6.2 障害対応表

| 症状 | まず見るもの | 対応 |
|---|---|---|
| `40001` の急増 | 実行プランのフルスキャン有無、`max_pred_locks_*`、同時書き込み範囲 | インデックススキャン誘導・パラメータ引き上げ、衝突範囲の縮小 |
| デッドロック `40P01`/`1213` | ロック取得順序、ギャップロック範囲、インデックス有無 | ロック順序の統一、インデックス追加、トランザクション縮小 |
| `23505` が断続発生 | 一意制約・キー生成ロジック | 直列化失敗の可能性と永続衝突を区別してから再試行 |
| 遅いクエリ・bloat 増加 | `xmin` horizon、長期トランザクション、`idle in transaction` | `idle_in_transaction_session_timeout` 設定、VACUUM 確認 |
| MySQL で確認した行と違う行が削除された | 通常 `SELECT` の直後の DML、分離レベル | `FOR UPDATE`・単文にまとめる、RC 移行を検討 |
| 再試行しても失敗し続ける | 再試行境界がトランザクションの内側か | トランザクションの外側へ再試行ラッパーを移動 |
| ロック待ちでスレッド枯渇 | コネクションプール・`lock_timeout`・トランザクション内外部呼び出し | タイムアウト予算、Outbox・非同期分離 |

### 6.3 チェックリスト 12 項目

- [ ] PostgreSQL（既定 `READ COMMITTED`）と MySQL（既定 `REPEATABLE READ`）の既定値の違いをチームが知り、`@Transactional` に `DEFAULT` を使うコードの意味を説明できる。
- [ ] 読んで計算し絶対値で上書きする Lost Update パターンがなく、原子的な UPDATE・行ロック・楽観的バージョンのいずれかで防御している。
- [ ] 複数行にまたがる不変条件（合計・件数・当直・予約）は Write Skew の可能性を検討し、ロック・SSI・制約・直列化ポイントのどれかを選んだ。
- [ ] PostgreSQL `SERIALIZABLE` を使う経路に `40001`・`40P01` の再試行があり、再試行はトランザクションの外側で新しいトランザクションとして実行する。
- [ ] 再試行回数の上限と指数バックオフ＋Full Jitter があり、最終失敗時の応答コードと指標が決まっている。
- [ ] 再試行対象の例外を型（`CannotAcquireLockException`・`PessimisticLockingFailureException`）と根本の `SQLException` の SQLSTATE（`40001`・`40P01`・MySQL `1213`/`1205`）の両方で判別する。
- [ ] トランザクション内に外部 HTTP 呼び出し・メール・決済などの副次作用がなく、あるなら Outbox・Saga に移すか冪等性キーで守る。
- [ ] MySQL `REPEATABLE READ` で通常 `SELECT` の結果を信じて `UPDATE`/`DELETE` するコードがなく、必要なら `FOR UPDATE`・単文に変えた。
- [ ] MySQL `SERIALIZABLE` と PostgreSQL SSI の違い（ブロッキング vs `40001`）を理解し、MySQL では交差行ロック・制約を優先検討した。
- [ ] PostgreSQL SSI のテーブルはインデックススキャンが誘導され、`max_pred_locks_per_transaction`（64）・`per_relation`（-2）・`per_page`（2）の昇格による 40001 増加を点検する。
- [ ] `SAVEPOINT`・PL/pgSQL `EXCEPTION` ブロック・`NESTED` 伝播で開いた subxid が 64 個を超えないよう、`RELEASE SAVEPOINT`・短いトランザクションを守る。
- [ ] `idle_in_transaction_session_timeout`・`statement_timeout`・`lock_timeout`（MySQL は `innodb_lock_wait_timeout`）とロック待ち・`40001`・デッドロックの指標を監視する。

### 6.4 あわせて読みたい記事

- InnoDB ロック・Gap Lock・デッドロック分析：[MySQL InnoDB ロックとデッドロックの実務](/ja/posts/mysql-innodb-locks-and-deadlocks/)
- スナップショットを握る `xmin` horizon と掃除：[PostgreSQL VACUUM と Autovacuum の実務チューニング](/ja/posts/postgresql-vacuum-autovacuum-tuning/)
- SSI のフルスキャン述語ロックを減らすインデックス設計：[PostgreSQL インデックスの実務設計](/ja/posts/postgresql-index-design/)
- 口座振替の借方・貸方の不変条件：[複式簿記の元帳と決済の実務設計](/ja/posts/double-entry-ledger-payment-design/)
- 伝播・プロキシ・ロールバックの罠：[Spring @Transactional の実務的な罠](/ja/posts/spring-transactional-pitfalls/)
- ロック・advisory lock・分散ロック：[分散ロックの実務設計](/ja/posts/distributed-lock-design/)
- 再実行の安全性：[API 冪等性キーの実務設計](/ja/posts/idempotency-key-design/) · [Transactional Outbox パターン](/ja/posts/transactional-outbox-pattern/) · [Saga パターンの実務設計](/ja/posts/saga-pattern-distributed-transaction-design/)
- タイムアウト・プール・読み取り分離：[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/) · [読み取りレプリカと PgBouncer ルーティング](/ja/posts/database-read-write-split-pgbouncer-design/)
- 再試行ジッターとサーキットブレーカー：[サーキットブレーカーと再試行の実務設計](/ja/posts/circuit-breaker-and-retry-design/)
- 分離レベルとつながるイベントストア：[Event Sourcing と CQRS の実務設計](/ja/posts/event-sourcing-cqrs-production-design/)

分離レベルは「どのずれを許すか」の契約であり、MVCC はそれを実装する構造です。同じ行は原子的な文で、複数行にまたがる不変条件はロック・SSI・制約で守り、`SERIALIZABLE` を選ぶならその代償である `40001` を外側で再試行する境界まで設計してこそ、同時実行の問題を予測可能な失敗に変えられます。
