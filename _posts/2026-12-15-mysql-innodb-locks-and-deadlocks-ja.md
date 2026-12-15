---
layout: post
title: "MySQL・InnoDBロックとデッドロック：GapLock、Next-KeyLock、分離レベルとperformance_schema解析"
summary: "デッドロックもロック待ちも、SQLの意味ではなくインデックスと分離レベルが決めます。MySQL 8.4を基準に、ギャップロック・ネクストキーロック・インサートインテンションが押さえる範囲、READ COMMITTEDとの違い、実務のデッドロック3パターン、performance_schemaでの診断クエリを整理します。"
image: /img/og/mysql-innodb-locks-and-deadlocks-ja.png
image_alt: "MySQL・InnoDBロックとデッドロック：GapLock、Next-KeyLock、分離レベルとperformance_schema解析"
category: 開発
lang: ja
ref: mysql-innodb-locks-and-deadlocks
permalink: /ja/posts/mysql-innodb-locks-and-deadlocks/
---

<dl class="facts">
  <div><dt>既定の分離</dt><dd class="long">REPEATABLE READ</dd></div>
  <div><dt>ロック待ち</dt><dd>50<small>秒</small></dd></div>
  <div><dt>デッドロック検知</dt><dd>ON</dd></div>
  <div><dt>キューの確保</dt><dd class="long">SKIP LOCKED</dd></div>
</dl>

## 「在庫は残っているのに、注文が止まった」

午前2時、キャンセル用のワーカー8台が同じ注文テーブルに触れ、ログには `Deadlock found when trying to get lock; try restarting transaction`（1213）が1秒に数件ずつ並びました。リトライは3回入れてあったのに、同じ秒にまた落ちました。2台のワーカーが**同じ2行を逆の順番で**押さえていたためで、リトライ回数を増やしても同じ場所でまた出会うだけです。

別の日はデッドロックではなく待ちでした。管理画面の一括キャンセルAPIが50秒待った末に `Lock wait timeout exceeded`（1205）で504を返し、その間にコネクションプールは枯れていました。原因は `WHERE order_no = ?` にインデックスがなく、1件をキャンセルするはずの `UPDATE` がテーブル全体を走査して、すべての行とギャップをロックしていたことでした。

どちらもSQL文そのものは間違っていません。**InnoDBのロック範囲は、文が何を意味するかではなく、その文がどのインデックスをどんな形で走査したか、そして分離レベルが何かで決まります。** この記事ではMySQL 8.4を基準に、その分岐点を6つに分けて整理します。

1. **インテンションロック・レコードロック・ギャップロック・ネクストキーロック・インサートインテンションロックが、それぞれ何を押さえるのか。** この区別がないとデッドロックのログは読めません。
2. **同じ `UPDATE` が、ある日は1行だけ、ある日はテーブル全体をロックします。** インデックスと条件の形が範囲を決めます。
3. **`REPEATABLE READ` と `READ COMMITTED` は、ギャップロックとスナップショットで分かれます。** 分離レベルを変えると、待ちとデッドロックの形も変わります。
4. **実務のデッドロックは3つの形で繰り返されます。** 逆順、Sロックの昇格、ギャップロックとインサートインテンションです。
5. **待ちは待たない形にできます**（`NOWAIT`・`SKIP LOCKED`）。**そしてタイムアウトは文だけをロールバックします。**
6. **`performance_schema.data_locks`・`data_lock_waits` で「誰が誰を止めているか」を直接見られます。**

## 1. ロックの階層 — 何が何を押さえるのか

InnoDBのロックは1種類ではありません。同じ1行をめぐっても、テーブル水準の目印（インテンションロック）、レコードそのもの、レコードの前のギャップ、そして挿入直前の意思が、それぞれ別のオブジェクトとして取られます。`SHOW ENGINE INNODB STATUS` の `LOCK WAIT` の節や `data_locks` の `LOCK_MODE` を読むには、まずこの4つを区別する必要があります。

### 1.1 インテンションロックは「行を押さえる」という目印

InnoDBは行ロックとテーブルロックを併用するために、多重粒度（multiple granularity）ロックを使います。行を押さえる前に、テーブルへインテンションロックを取ります。

- `SELECT ... FOR SHARE` はテーブルに `IS`、行に `S` を取ります。
- `SELECT ... FOR UPDATE` はテーブルに `IX`、行に `X` を取ります。

| 保持 \ 要求 | `X` | `IX` | `S` | `IS` |
|---|---|---|---|---|
| `X` | 競合 | 競合 | 競合 | 競合 |
| `IX` | 競合 | 互換 | 競合 | 互換 |
| `S` | 競合 | 競合 | 互換 | 互換 |
| `IS` | 競合 | 互換 | 互換 | 互換 |

`IX` 同士、`IS` 同士、`IX` と `IS` が互換であることが要点です。だから別々のトランザクションが同じテーブルの別の行を自由にロックできます。マニュアルの表現はこうです。

> Intention locks do not block anything except full table requests (for example, `LOCK TABLES ... WRITE`). The main purpose of intention locks is to show that someone is locking a row, or going to lock a row in the table.

実務でこれが効くのは、`LOCK TABLES ... WRITE` を使うバッチや、`mysqldump`・`pt-online-schema-change` のようなツールがテーブルロックを取る瞬間です。開いているトランザクションが `IX` を持っていると、その要求は待ちます。

ここでよく混同されるのが、**DDLの待ちはInnoDBロックではなくメタデータロック（MDL）** だという点です。`ALTER TABLE` が待つのは `lock_wait_timeout`（既定値31536000秒、実質無期限）で決まり、`innodb_lock_wait_timeout` とは別の変数です。この境界は[無停止スキーママイグレーションの実務](/ja/posts/zero-downtime-schema-migration/)で詳しく扱っています。

### 1.2 レコードロックは行ではなくインデックスレコードに付く

レコードロックは名前と違い、「行」ではなく**インデックスレコード**に付きます。マニュアルも「Record locks always lock index records, even if a table is defined with no indexes」と明記しています。インデックスが1つもないテーブルなら、InnoDBが隠しのクラスタードインデックス（`GEN_CLUST_INDEX`、6バイトのrow id）を作り、それでロックします。

ここから実務的な結論が2つ出ます。

- **主キーがないと「同じ行」を特定できません。** 値がすべて同じ2行でも隠しrow idが違い、別のレコードです。レプリケーションや後片付けの処理で「同じ値だから同じロック」と仮定すると食い違います。
- **セカンダリインデックスの列を変える `UPDATE` は2か所に触れます。** 新しいエントリを入れ、古いエントリをdelete-markします。ロックは `WHERE` が使ったインデックスとクラスタードインデックスの両方に及びます（2.4節）。

### 1.3 ギャップロックは挿入だけを妨げる

ギャップロックはインデックスレコードの間、先頭レコードの前、最後のレコードの後に付きます。たとえば `SELECT c1 FROM t WHERE c1 BETWEEN 10 AND 20 FOR UPDATE;` は、その範囲の隙間に他のトランザクションが15を入れるのを妨げます。

> Gap locks in `InnoDB` are “purely inhibitive”, which means that their only purpose is to prevent other transactions from inserting to the gap. Gap locks can co-exist. A gap lock taken by one transaction does not prevent another transaction from taking a gap lock on the same gap. There is no difference between shared and exclusive gap locks. They do not conflict with each other, and they perform the same function.

この一節がデッドロックの半分を説明します。**同じギャップに2つのトランザクションが同時にギャップロックを取れます。** どちらも「挿入禁止」の目印にすぎず、`S`・`X` の区別が意味を持たないからです。そして両方がそのギャップへ挿入しようとした瞬間、互いの目印に引っかかります（4.3節）。

### 1.4 ネクストキーロック = レコードロック + 前方のギャップロック

ネクストキーロックは、インデックスレコードへのレコードロックと、そのレコードの**前方**のギャップへのギャップロックの組み合わせです。インデックスに10、11、13、20があれば、区間はこう分かれます。

```none
(-∞, 10]
(10, 11]
(11, 13]
(13, 20]
(20, +∞)
```

最後の区間は、インデックスの最大値より大きい仮想レコードであるsupremumを押さえます。supremumは実レコードではないので、結果として最後の値より後ろのギャップだけを押さえます。既定の分離レベルである `REPEATABLE READ` では、InnoDBは検索とインデックススキャンにこのネクストキーロックを使い、ファントム行を防ぎます。

### 1.5 インサートインテンションロック — 挿入直前の意思

インサートインテンションロックは、`INSERT` が行を入れる前に取るギャップロックの一種です。目的は、同じギャップへ挿入するトランザクション同士が**同じ位置でなければ**待たないようにすることです。インデックスに4と7があるとき、一方が5を、他方が6を入れると、それぞれインサートインテンションロックを取りますが互いに妨げません。

逆に、そのギャップにすでにギャップロック（またはネクストキーロック）があると、インサートインテンションロックは待ちます。「挿入禁止」の目印に「挿入したい」と並ぶわけです。この非対称が4.3節のデッドロックのもう半分です。

```mermaid
flowchart TB
  IDX["インデックスレコード 10 · 11 · 13 · 20"] --> NK["Next-Key Lock<br/>レコード + 前方のギャップ"]
  NK --> I1["(-∞, 10]"]
  NK --> I2["(10, 11]"]
  NK --> I3["(11, 13]"]
  NK --> I4["(13, 20]"]
  NK --> I5["(20, +∞)<br/>supremum"]
  IDX --> II["Insert Intention Lock<br/>挿入直前、ギャップのみ"]
  II --> J1["4と7の間に5を挿入"]
  II --> J2["同じギャップの6挿入とは<br/>互いに妨げない"]
  GAP["同じギャップのギャップロック"] --> J3["あればインサートインテンションは待つ"]
  J1 --> J3
```

## 2. 同じSQL、違うロック — インデックスが範囲を決める

`SELECT ... FOR UPDATE` と `UPDATE` は「条件に合う行をロックする」と理解しがちです。しかしInnoDBが実際にロックするのは**走査したインデックスレコードすべて**です。だから同じ文が、インデックスによって1行だけを押さえることも、テーブル全体を押さえることもあります。

### 2.1 ユニークインデックスの等値条件 — レコードロック1つ

ユニークインデックスで1つの行を探す文は、そのレコードだけをロックし、前方のギャップはロックしません。

```sql
-- idが主キー（ユニーク）なのでレコードロックのみ。前方のギャップは無関係。
SELECT * FROM child WHERE id = 100 FOR UPDATE;
```

注意すべき例外が2つあります。1つは、**複合ユニークインデックスの一部の列だけを条件にするとギャップロックが発生します。** マニュアルも「This does not include the case that the search condition includes only some columns of a multiple-column unique index; in that case, gap locking does occur」と書いています。`UNIQUE (tenant_id, order_no)` で `WHERE order_no = ?` だけを使うマルチテナントのスキーマが典型です。

もう1つは、**探す値が存在しないとギャップロックが付きます。** 行がないのでレコードをロックできず、「その値が入る場所」をロックします。

```sql
-- user_id = 42 がなければ、42が入るギャップをロック。以後の INSERT 42 は待つ。
DELETE FROM coupons WHERE user_id = 42;
```

### 2.2 非ユニークインデックス・範囲条件 — ネクストキーロック

非ユニークインデックスや範囲条件は、走査した区間全体をネクストキーロックで押さえます。

```sql
SELECT * FROM orders
 WHERE created_at BETWEEN '2026-12-01' AND '2026-12-07'
 FOR UPDATE;
```

このトランザクションが終わるまで、`created_at = '2026-12-03 10:00'` の新しい注文の `INSERT` は待ちます。値が実在するかどうかに関係なく、その区間の隙間がすべてロックされるからです。

### 2.3 インデックスがなければテーブルがロックされる

`WHERE` に使った列にインデックスがないと、InnoDBはクラスタードインデックスを端から端まで走査し、出会ったレコードとギャップをすべてロックします。最後にはsupremumまで押さえます。

```sql
-- order_no にインデックスがなければ、1件のキャンセルでテーブル全体がロックされる
UPDATE orders SET status = 'CANCELED' WHERE order_no = 'A-100';
```

このとき `performance_schema.data_locks` には次のような行が現れます。

```none
INDEX_NAME: PRIMARY
LOCK_TYPE:  RECORD
LOCK_MODE:  X
LOCK_STATUS: GRANTED
LOCK_DATA:  supremum pseudo-record
```

`LOCK_MODE` が `X` だけ（カンマなし）なのはネクストキーロックです。そして `LOCK_DATA: supremum pseudo-record` は「最後の値より後ろから無限まで押さえた」という意味で、開いた範囲条件やフルスキャンでよく出ます。

小さなテーブルではもう一段の注意が要ります。**インデックスがあってもオプティマイザがフルスキャンを選べば全部ロックされます。** 行が数件しかないテーブルでは、インデックス探索よりスキャンのほうが安いと判断するからです。ロック範囲を確認するときは、まず `EXPLAIN` の `type` が `ALL` でないかを見てください。

ネストしたサブクエリも罠です。外側の文のロック読み取りは、内側のサブクエリのテーブルをロックしません。

```sql
-- t2 はロックされない
SELECT * FROM t1 WHERE c1 = (SELECT c1 FROM t2) FOR UPDATE;
-- ロックするにはサブクエリにも付ける
SELECT * FROM t1 WHERE c1 = (SELECT c1 FROM t2 FOR UPDATE) FOR UPDATE;
```

### 2.4 セカンダリインデックスで押さえると主キーのレコードも押さえる

`UPDATE` がセカンダリインデックスを使うと、ロックはセカンダリインデックスのエントリとクラスタードインデックスのレコードの**両方**に及びます。同じ値の行が多いほど範囲は広がります。実際の `data_locks` の出力はこうなります。

```none
INDEX_NAME: CountryCode   LOCK_MODE: X            LOCK_DATA: 'LUX', 2452
INDEX_NAME: PRIMARY       LOCK_MODE: X,REC_NOT_GAP LOCK_DATA: 2452
INDEX_NAME: CountryCode   LOCK_MODE: X,GAP         LOCK_DATA: 'LVA', 2434
```

3行の読み方はこうです。

- 1行目：セカンダリインデックス `CountryCode` の `'LUX'` エントリにネクストキーロック（前方のギャップを含む）。
- 2行目：そのエントリが指すクラスタードインデックスのレコード（主キー2452）にレコードロックのみ（`REC_NOT_GAP`）。
- 3行目：次の値 `'LVA'` の前方ギャップにギャップロック。同じセカンダリ値の行が複数あれば、この範囲がその分広がります。

「セカンダリインデックスで狭く押さえた」と思っていたのに、主キーのレコードロックのせいで他のトランザクションがその1行に触れない、という状況はここから生まれます。

## 3. `REPEATABLE READ` と `READ COMMITTED`

MySQLの既定の分離レベルは `REPEATABLE READ` です。そして2つの水準の違いは、実務では「読み取りの一貫性」よりも**ギャップロックを使うかどうか**で大きく分かれます。

### 3.1 既定の `REPEATABLE READ` — スナップショットとロック読み取りは別の世界を見る

`REPEATABLE READ` では、ロックしない `SELECT` はトランザクションの最初の読み取り時点で作られたスナップショットを読み続けます。一方 `FOR UPDATE`・`FOR SHARE`・`UPDATE`・`DELETE` は**最新の状態**を見てロックします。この2つを1つのトランザクションで混ぜると判断が食い違います。

```sql
START TRANSACTION;
SELECT balance FROM account WHERE id = 1;                 -- スナップショット: 100
UPDATE account SET balance = balance - 100 WHERE id = 1;  -- 最新値で計算
COMMIT;
```

スナップショットで100を読み「引き出せる」と判断しても、その間に別のトランザクションが引き出していれば、`UPDATE` は最新値（0）から100を引こうとして条件に合わないか負になります。マニュアルがこの組み合わせを勧めない理由です。

> It is not recommended to mix locking statements (`UPDATE`, `INSERT`, `DELETE`, or `SELECT ... FOR ...`) with non-locking `SELECT` statements in a single `REPEATABLE READ` transaction, because typically in such cases you want `SERIALIZABLE`.

実務のルールにすると簡単です。**ロック読み取りで判断するトランザクションでは、最初から `FOR UPDATE` で読み、同じトランザクションの中でロックしない `SELECT` で同じデータを判断し直さない。**

### 3.2 `READ COMMITTED` — ギャップロックを切り、合わない行のロックはすぐ解く

`READ COMMITTED` では、一貫した読み取りが文ごとに新しいスナップショットを作ります。ロック側はもっと大きく変わります。

- ロック読み取り・`UPDATE`・`DELETE` は**ギャップロックを使いません。** ギャップロックは外部キー制約の検査と重複キーの検査にだけ残ります。
- `UPDATE`・`DELETE` は `WHERE` に合わない行のレコードロックを、条件評価の直後に**すぐ解放**します。
- すでにロックされている行を `UPDATE` するときは、semi-consistent read で最新のコミット版を読み、条件に合うか判断します。
- バイナリログはROW形式のみ対応です（8.4の既定はROW）。

違いは1つの例で分かります。インデックスのないテーブル `t` に `(1,2),(2,3),(3,2),(4,3),(5,2)` があり、セッションAが `UPDATE t SET b = 5 WHERE b = 3` を実行するとします。

```none
# REPEATABLE READ: 条件に合わない行もコミットまで保持する
x-lock(1,2); retain
x-lock(2,3); update(2,3) to (2,5); retain
x-lock(3,2); retain
x-lock(4,3); update(4,3) to (4,5); retain
x-lock(5,2); retain

# READ COMMITTED: 条件に合わない行はすぐ解放する
x-lock(1,2); unlock(1,2)
x-lock(2,3); update(2,3) to (2,5); retain
x-lock(3,2); unlock(3,2)
x-lock(4,3); update(4,3) to (4,5); retain
x-lock(5,2); unlock(5,2)
```

`REPEATABLE READ` では2つ目のセッションの `UPDATE` が最初の行で止まり、`READ COMMITTED` では semi-consistent read で最新値を確認しながら進みます。

### 3.3 並べて比較

| | `REPEATABLE READ` | `READ COMMITTED` |
|---|---|---|
| ロックしない `SELECT` | 最初の読み取り時点のスナップショット | 文ごとに新しいスナップショット |
| ロック読み取り・`UPDATE` | ネクストキーロック（ギャップ含む） | レコードロック（ギャップはFK・重複キーのみ） |
| ファントム行 | 防止 | 発生しうる |
| 条件に合わない行のロック | コミットまで保持 | `WHERE` 評価後に即解放 |
| デッドロック確率 | 相対的に高い | 下がるが0ではない |
| バイナリログ形式 | ROW・MIXED | ROWのみ |
| `LOCK_DATA` の supremum | よく出る | まれ |

`READ COMMITTED` は万能ではありません。ファントム行が起こりうるので、「検索結果の件数によって別の行を入れる」ようなロジックはこの水準では安全ではありません。そしてデッドロックは減るだけで消えません。マニュアルの表現が正確です。

> This greatly reduces the probability of deadlocks, but they can still happen.

### 3.4 どちらを選ぶか

- **キュー・作業の確保、大量バッチ `UPDATE`、短いトランザクションが多いサービス**なら、`READ COMMITTED` が待ちとデッドロックを減らす助けになります。
- **1つのトランザクションで何度も読み、その間の一貫性が業務ルール**なら、`REPEATABLE READ` を保ち、代わりにロック読み取りで一貫して読んでください。
- **Group Replication の multi-primary** なら、マニュアルは `READ COMMITTED` を勧めます。

> For a group in multi-primary mode, unless you rely on `REPEATABLE READ` semantics in your applications, we recommend using the `READ COMMITTED` isolation level with Group Replication. `InnoDB` does not use gap locks in `READ COMMITTED`, which aligns the local conflict detection within `InnoDB` with the distributed conflict detection performed by Group Replication.

理由も同じ文書にあります。Group Replicationの認証（certification）はギャップロックの情報を見られないため、`REPEATABLE READ` のギャップロックで局所的に防いだ衝突を、グループ全体としては検知できません。

```mermaid
flowchart TB
  S["分離レベルの選択"] --> RR["REPEATABLE READ<br/>既定値"]
  S --> RC["READ COMMITTED"]
  RR --> RR1["最初の読み取りでスナップショット<br/>ロックしない SELECT はロックなし"]
  RR --> RR2["ロック読み取り・UPDATE・DELETE<br/>Next-Key Lock"]
  RR2 --> RR3["ギャップまで押さえ<br/>ファントムを防ぐ"]
  RC --> RC1["文ごとに新しいスナップショット"]
  RC --> RC2["ギャップロック無効<br/>FK・重複キー検査のみ"]
  RC2 --> RC3["ファントムは起こりうる<br/>待ち・デッドロックは減少"]
  RR3 --> Q{"同じトランザクションで<br/>反復読み取りの一貫性が必要か"}
  RC3 --> Q
  Q -->|"必要"| KEEP["REPEATABLE READ を維持"]
  Q -->|"不要"| SWITCH["READ COMMITTED を検討"]
```

## 4. 実務のデッドロック3パターン

デッドロックは「複数のトランザクションが、互いの持つロックを待っている状態」です。InnoDBはデッドロックを検知すると、**挿入・更新・削除した行が少ないトランザクション**を犠牲者に選んでロールバックします。つまりアプリケーションはいつでも1213を受け取りうるので、リトライは選択ではなく前提です。問題は、リトライしても同じ場所でまた落ちる構造のほうです。

### 4.1 パターン① — 逆の順番で行を押さえる

最もよくある形です。口座振替でA→BとB→Aが同時に来ると、2つのトランザクションが互いのロックを待ちます。

```sql
-- セッションA: 口座1 → 口座2
START TRANSACTION;
UPDATE account SET balance = balance - 100 WHERE id = 1;
UPDATE account SET balance = balance + 100 WHERE id = 2;

-- セッションB: 口座2 → 口座1
START TRANSACTION;
UPDATE account SET balance = balance + 100 WHERE id = 2;
UPDATE account SET balance = balance - 100 WHERE id = 1;
```

解決は順番を固定することです。2つの口座IDを並べ替えて小さいほうから押さえれば、2つのトランザクションが同じ順番で並ぶのでデッドロックになりません。

```java
// 常に小さいIDから押さえる
long first = Math.min(fromId, toId);
long second = Math.max(fromId, toId);
accountRepository.lockById(first);   // SELECT ... FOR UPDATE
accountRepository.lockById(second);
```

`WHERE id IN (1, 2)` のように1文にまとめるだけでは順番は保証されません。ロック順はインデックスの走査順に従うので、アプリケーションで並べ替えて2回押さえるか、複数行を1文で更新する形（`UPDATE ... SET balance = balance + CASE ... END WHERE id IN (...)`）に変えるほうが確実です。どちらでも、**「このテーブルは常にこの順番で押さえる」という規約**をコードではなく文書とレビュー規則に残さないと再発します。

### 4.2 パターン② — `FOR SHARE` で読んでから `UPDATE` する

`FOR SHARE` はSロックなので、複数のトランザクションが同じ行に同時に取れます。問題はその次です。両方がその行を更新しようとすると、各自SロックをXに昇格する必要があり、互いのSロックで待ちます。

```sql
-- セッションAとBが同じ順番で実行
START TRANSACTION;
SELECT balance FROM account WHERE id = 1 FOR SHARE;   -- 両方Sロックを取得
UPDATE account SET balance = balance - 100 WHERE id = 1;  -- 両方Xへ昇格を試みる
```

マニュアルもカウンタの例で同じことを言っています。

> Here, `FOR SHARE` is not a good solution because if two users read the counter at the same time, at least one of them ends up in deadlock when it attempts to update the counter.

解決は「読んだ値を必ず更新するなら、最初から `FOR UPDATE`」です。逆に参照だけで更新しない経路なら `FOR SHARE` でも問題ありません。判断基準は**そのトランザクションでその行を書くかどうか**の1つです。

### 4.3 パターン③ — 存在しない行のギャップロック + `INSERT`

クーポン発行のように「なければ作り、あれば更新する」コードでよく出ます。まず `DELETE` や `SELECT ... FOR UPDATE` で存在を確認し、なければ `INSERT` する構造です。

1. セッションA: `DELETE FROM coupons WHERE user_id = 42;` — 42がないので、そのギャップにギャップロック。
2. セッションB: 同じ `DELETE` — ギャップロックは共存するので**両方が取得**。
3. セッションA: `INSERT INTO coupons (user_id, ...) VALUES (42, ...);` — Bのギャップロックのためインサートインテンションが待つ。
4. セッションB: 同じ `INSERT` — Aのギャップロックのため待つ。互いを待つのでデッドロック。

```mermaid
sequenceDiagram
  participant A as セッションA
  participant T as coupons ギャップ
  participant B as セッションB
  A->>T: DELETE user_id 42 (行なし、ギャップロック)
  B->>T: DELETE user_id 42 (同じギャップ、共存)
  A->>T: INSERT user_id 42 (インサートインテンション待ち)
  B->>T: INSERT user_id 42 (インサートインテンション待ち)
  Note over A,B: 互いのギャップロックを待つ、そして1213
```

解決は先回りのロックをなくすことです。「なければ作る」ロジックは、検索・削除を先にせず `INSERT ... ON DUPLICATE KEY UPDATE` かユニーク制約+リトライにすれば、ギャップロックなしのレコードロックだけで終わります。ただし `ON DUPLICATE KEY UPDATE` にも罠があります（4.4節）。

### 4.4 `INSERT ... ON DUPLICATE KEY UPDATE` の重複キーSロック

`INSERT ... ON DUPLICATE KEY UPDATE` は重複キーに当たると、そのインデックスエントリにSロックを取ります。Sロックは共存するので、複数のセッションが同じキーで同時に入ると、両方がSロックを持ったままXへ昇格しようとしてデッドロックします。

- T1が新しい行を挿入してXロックを持ち、コミットを待っています。
- T2とT3が同じキーで `INSERT ... ON DUPLICATE KEY UPDATE` を実行します。どちらも重複キー検査でSロックを取ります（共存）。
- T2がXへの昇格を試み、T3も試みます。どちらも相手のSロックを待ちます → 1213。

対応は3つです。バッチ処理でキーを並べ替えて一方向にだけ入れる、失敗したら指数バックオフでリトライする、そして本当に必要でない場所では重複キー検査自体を減らすことです。

### 4.5 リトライは「何を再実行するか」が核心

1213（デッドロック）と1205（ロック待ちタイムアウト）はロールバック範囲が違います。1213はトランザクション全体がロールバックされ、1205は既定の設定で**その文だけ**がロールバックされます。同じリトライループを付けても結果が変わります。

```java
@Retryable(
    retryFor = {DeadlockLoserDataAccessException.class},
    maxAttempts = 3,
    backoff = @Backoff(delay = 50, multiplier = 2.0, random = true))
@Transactional
public void cancelOrder(long orderId) {
    // トランザクション全体をやり直す。中で外部APIを呼ばない。
}
```

リトライを安全にするには2つ必要です。1つは、トランザクション境界がリトライ単位の内側にあること（`@Transactional` が `@Retryable` の内側）。もう1つは、**リトライが副作用を重複させないこと**です。決済やメールのような外部呼び出しがトランザクション内にあると試行ごとにまた出ていくので、[冪等性キーの設計](/ja/posts/idempotency-key-design/)と[Spring @Transactional の実務的な罠](/ja/posts/spring-transactional-pitfalls/)で扱った境界のルールを併せて適用してください。

## 5. 待ちの制御 — `NOWAIT`、`SKIP LOCKED`、タイムアウト

ロックを避けられないなら、せめて長く待たない形にできます。

### 5.1 `NOWAIT` — 待たずに失敗する

`SELECT ... FOR UPDATE NOWAIT` は、要求した行がロックされていれば待たずに即座に `ERROR 3572` を返します。ダッシュボードの更新、ヘルスチェック、キャッシュウォーマーのように「少し古い値を見せるか、すぐ失敗するほうがよい」経路に向きます。

```sql
SELECT * FROM orders WHERE id = 42 FOR UPDATE NOWAIT;
-- ERROR 3572 (HY000): 即時取得に失敗
```

失敗した文はロックを一切取らないので、先に実行した文はそのまま残り、トランザクションも開いたままです。アプリケーションではこのエラーを「他の処理が先に取った」という合図として扱い、別の仕事に移れば十分です。

### 5.2 `SKIP LOCKED` — ロックされた行を飛ばす

作業キューにはこちらが合います。複数のワーカーが同じテーブルから仕事を取るとき、ロックされた行は結果から外れるので、各自が別の行を取ります。

```sql
START TRANSACTION;
SELECT id FROM jobs
 WHERE status = 'PENDING'
 ORDER BY id
 LIMIT 100
 FOR UPDATE SKIP LOCKED;
-- この100件を処理してコミット
```

注意点が3つあります。1つは、マニュアルが明記するとおり `SKIP LOCKED` は**一貫したビューではありません**。「いま処理できる行」の一覧にすぎないので、通常のトランザクション処理には使えません。2つは、`NOWAIT` と `SKIP LOCKED` は文ベースのレプリケーションに安全でないこと。3つは、キューパターンの本質がロックではなく**トランザクションを短く保つこと**だという点です。確保したトランザクションの中で外部APIを呼ぶとロックを長く持ち、その瞬間に待ちとタイムアウトが戻ってきます。この構造は[Transactional Outbox パターン](/ja/posts/transactional-outbox-pattern/)と[分散ロックの実務設計](/ja/posts/distributed-lock-design/)で詳しく扱っています。

### 5.3 タイムアウト — 文だけがロールバックされる

`innodb_lock_wait_timeout` の既定値は50秒で、超えると `ERROR 1205` が発生します。重要なのはロールバック範囲です。

> A lock wait timeout causes `InnoDB` to roll back the current statement (the statement that was waiting for the lock and encountered the timeout). To have the entire transaction roll back, start the server with `--innodb-rollback-on-timeout` enabled.

既定の設定（`innodb_rollback_on_timeout=OFF`）で1205を捕まえて `COMMIT` すると、**先に成功した文がそのまま反映されます。** 「タイムアウトは失敗だからロールバックされるはず」と仮定したコードが部分反映を生む地点です。1205を受けたら明示的に `ROLLBACK` して最初からやり直すか、サーバー設定を有効にしてトランザクション全体がロールバックされるようにするほうが安全です。

50秒はAPIの応答時間としては長すぎます。短いトランザクションが原則のサービスなら、セッション単位で下げるほうがよいでしょう。

```sql
SET SESSION innodb_lock_wait_timeout = 3;
```

この変数はInnoDBの行ロックにだけ適用されます。接続を長く持つ問題そのものは、[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)の階層別の予算と併せて見る必要があります。

### 5.4 デッドロック検知 — 誰が死ぬか、いつ切るか

デッドロック検知は既定で有効（`innodb_deadlock_detect=ON`）で、犠牲者は挿入・更新・削除した行が少ないトランザクションです。検知にも限界があります。

> If the `LATEST DETECTED DEADLOCK` section ... includes a message stating TOO DEEP OR LONG SEARCH IN THE LOCK TABLE WAITS-FOR GRAPH, WE WILL ROLL BACK FOLLOWING TRANSACTION, this indicates that the number of transactions on the wait-for list has reached a limit of 200. ... The same error may also occur if the locking thread must look at more than 1,000,000 locks owned by transactions on the wait-for list.

つまり毎秒何千件が同じ行に殺到する環境では、検知そのものがコストです。マニュアルも、高並行のシステムでは検知を切り `innodb_lock_wait_timeout` でロールバックするほうが効率的なことがあると書いています。検知を切るとデッドロックは「タイムアウトまで待つ状態」に変わるので、そのときはタイムアウトを短く（1〜3秒）し、リトライを細かく設計します。

原因を探すときは、すべてのデッドロックをエラーログに残してください。

```sql
SET GLOBAL innodb_print_all_deadlocks = ON;  -- 既定は OFF
```

## 6. 診断 — `performance_schema` で誰が誰を止めているかを見る

`SHOW ENGINE INNODB STATUS` の `TRANSACTIONS` の節は人には読みやすいものの、プログラムで収集するには向きません。MySQL 8.0以降は `performance_schema.data_locks` と `data_lock_waits` が同じ情報をテーブルとして提供します。ロック情報はもともとサーバーが持っているものなので、収集をオン・オフする計測器も、サイズを決める変数もありません。

### 6.1 `LOCK_MODE` の読み方

`data_locks.LOCK_MODE` の値は、アクセス権をそのまま書いたものです。

| `LOCK_MODE` | 意味 | よく出る場所 |
|---|---|---|
| `X,REC_NOT_GAP` | レコードそのものにだけX | ユニークインデックスの等値条件、主キーのロック |
| `X` | レコード + 前方のギャップ（ネクストキー） | 非ユニーク・範囲条件 |
| `X,GAP` | ギャップにだけX | 範囲の端、セカンダリインデックスの境界 |
| `X,INSERT_INTENTION` | ギャップに挿入しようとする意思 | `INSERT` の待ち |
| `S`、`S,REC_NOT_GAP`、`S,GAP` | 上記の共有版 | `FOR SHARE` |
| `IS`、`IX` | テーブル水準のインテンションロック | すべてのトランザクション |

`LOCK_DATA` はロックしたレコードのキー値です。主キーインデックスなら主キー値、セカンダリインデックスならセカンダリ値と主キー値が並び、supremumなら文字列 `supremum pseudo-record` になります。ページがバッファプールから追い出されていると `NULL` のこともあります。

### 6.2 誰が誰を止めているかを1回で見る

`data_lock_waits` は「要求したロック」と「それを妨げているロック」を対にしてくれます。`data_locks` と結合すれば、待ちの連鎖がそのまま見えます。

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

古い `TRX_STARTED` が上に来れば、それが犯人です。`TRX_ROWS_LOCKED` が異常に大きければ2.3節のフルスキャンを疑ってください。同じ内容は `sys.innodb_lock_waits` ビューでより短く見られますし、`sys.schema_table_lock_waits` はDDLが待っているMDLを示します。

### 6.3 `LATEST DETECTED DEADLOCK` を読む

`SHOW ENGINE INNODB STATUS` のデッドロックの節は、2つのトランザクションが何を持ち何を待ったかを順に残します。読む順番は決まっています。

1. 2つの `TRANSACTION` ブロックで `TRX HAS BEEN WAITING ... FOR THIS LOCK TO BE GRANTED` を探します。その下の `lock_mode` と `index` が待っていたロックです。
2. 各ブロックのSQLを見ます。同じテーブル・同じインデックスを違う順番で触っていれば4.1節です。
3. `WE ROLL BACK TRANSACTION (1)` で誰が犠牲になったかを確認します。リトライのログと時刻を合わせれば、同じ秒に何回やり直したかが見えます。

## まとめ

InnoDBのロックを理解するとは、ロックの種類を覚えることではなく、**「この文がどのインデックスを走査し、その結果何をロックするか」を予測すること**です。この記事の内容を3文に縮めるとこうなります。

- ロックされるのは行ではなく**インデックスレコードとその前方のギャップ**です。インデックスがなければテーブル全体がロックされます。
- ギャップロックは**挿入だけを妨げ、互いに共存します**。だから「存在しない行を先に押さえ、後で入れる」コードがデッドロックを作ります。
- デッドロックとタイムアウトは正常な現象です。**リトライ単位とトランザクション境界**を先に決め、そのうえでロック範囲を狭めてください。

優先順位はこうです。まず `innodb_print_all_deadlocks` を有効にして実際のデッドロックを集め、`data_lock_waits` で待ちの連鎖を確認し、`WHERE` のインデックスを点検し、それでも繰り返すなら分離レベルとロック順に手を入れてください。ロック待ちが長いなら、`NOWAIT`・`SKIP LOCKED`・短いタイムアウトで待たない設計を検討してください。

### チェックリスト

- [ ] `WHERE` に使った列にインデックスがあるか。`EXPLAIN` の `type` が `ALL` ではないか。
- [ ] ユニークインデックスの等値条件か、範囲・非ユニーク・複合の一部か。
- [ ] トランザクションが複数行を押さえるとき、常に同じ順番か。
- [ ] 「読んでから更新」する経路に `FOR SHARE` を使っていないか。
- [ ] 存在しない行を先に押さえ、後で挿入するコードがないか。
- [ ] 1205を捕まえた後に `COMMIT` していないか。
- [ ] リトライがトランザクション全体をやり直すか。外部呼び出しがトランザクション内にないか。
- [ ] `innodb_print_all_deadlocks` が有効か。

関連して[Spring @Transactional の実務的な罠](/ja/posts/spring-transactional-pitfalls/)、[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)、[冪等性キーの設計](/ja/posts/idempotency-key-design/)、[Transactional Outbox パターン](/ja/posts/transactional-outbox-pattern/)、[分散ロックの実務設計](/ja/posts/distributed-lock-design/)、[無停止スキーママイグレーション](/ja/posts/zero-downtime-schema-migration/)を合わせて読むと、ロックが起こす障害の残り半分が整理できます。
