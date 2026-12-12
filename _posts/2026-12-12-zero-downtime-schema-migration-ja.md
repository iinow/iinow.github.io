---
layout: post
title: "無停止スキーママイグレーション実務設計：ALTER TABLEロックの罠とExpand-Contract、PG18・MySQL8.4対応"
summary: "3秒のALTER TABLEがサービス全体を止めます。ロック待ち行列の構造、PG18のNOT NULL NOT VALID、MySQL8.4 INSTANTの64回上限、FlywayでCONCURRENTLYが止まる理由、Expand-Contractの4段階をSQLで整理します。"
image: /img/og/zero-downtime-schema-migration-ja.png
image_alt: "無停止スキーママイグレーション実務設計：ALTER TABLEロックの罠とExpand-Contract、PG18・MySQL8.4対応"
category: 開発
lang: ja
ref: zero-downtime-schema-migration
permalink: /ja/posts/zero-downtime-schema-migration/
---

<dl class="facts">
  <div><dt>PG ロック待ち</dt><dd>2<small>秒</small></dd></div>
  <div><dt>MySQL 8.4 INSTANT</dt><dd>64<small>回</small></dd></div>
  <div><dt>PG 18 NOT NULL</dt><dd>NOT VALID</dd></div>
  <div><dt>Expand-Contract</dt><dd>4<small>段階</small></dd></div>
</dl>

## 「カラムを1つ足しただけなのに、3分間500が返った」

注文テーブルにチャネルカラムを1つ追加するデプロイでした。マイグレーションファイルには1行だけが入っていました。

```sql
ALTER TABLE orders ADD COLUMN channel varchar(32);
```

空のテーブルならミリ秒です。本番ではこの文がロックを取るまで48秒待ち、その48秒のあいだに届いたリクエストが全部同じ列に並びました。APMのp99は48秒、コネクションプールは枯れ、ヘルスチェックがタイムアウトしてPodが再起動しました。DDL自体は2秒で成功しています。障害を作ったのはDDLではなく、**DDLが立っていた待ち行列**でした。

この記事では、その待ち行列がどう生まれるのか、PostgreSQLとMySQL 8.4でどのDDLが安全でどれが静かにテーブルを書き直すのか、そしてコードのデプロイとスキーマ変更をどう分けるのかを整理します。タイムアウトの予算そのものは[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)で扱っているので、ここではロックとDDLに絞ります。

## 1. 短いALTER TABLEがサービス全体を止める理由

### 1.1 PostgreSQL — ACCESS EXCLUSIVEは後ろに列を作る

PostgreSQLのテーブルロックはモードごとに衝突関係が違います。`ALTER TABLE`のほとんどの形式は**`ACCESS EXCLUSIVE`**を要求し、このモードは`ACCESS SHARE`を含むすべてのモードと衝突します。普通の`SELECT`が取るのが`ACCESS SHARE`です。

ここまでは「SELECTが5秒かかればALTERは5秒待つ」で終わります。実際の被害はその次に起きます。PostgreSQLは待機中のロック要求を飛ばして後ろの要求を先に処理しません（飢餓を防ぐため）。そのため`ALTER TABLE`がロック待ちに入った瞬間、**そのあとに到着した`SELECT`・`INSERT`・`UPDATE`まで`ALTER TABLE`の後ろに並びます。**

```mermaid
sequenceDiagram
    participant L as 長いSELECT
    participant A as ALTER TABLE
    participant Q as 後続のリクエスト
    L->>L: 分析クエリが48秒実行、ACCESS SHAREを保持
    A->>A: ACCESS EXCLUSIVEを要求、待ち行列に入る
    Q->>Q: SELECTもINSERTもAの後ろで待機
    Note over L: コミット、ロック解放
    A->>A: ロック取得、DDLを2秒実行
    Note over Q: ここでようやく処理再開
```

実際の停止時間は「DDL 2秒」ではなく「ロック待ち48秒＋DDL 2秒」で、そのあいだに届いたリクエストは全部その時間を待ちます。プールが30本なら31本目からは接続待ちでタイムアウトします。ロック待ち1つがコネクション枯渇に化ける道筋です。

ロックを長く持つ犯人も3種類あります。

- **長いクエリ。** レポート用の集計、バッチ参照、インデックスのない条件でのフルスキャン。文が終わるまで`ACCESS SHARE`を保持します。
- **`idle in transaction`。** `BEGIN`して`SELECT`を1回だけ実行し、アプリが別の作業をしている状態です。ロックはトランザクションが終わるまで残りますが、セッションは`Sleep`に見えるので気づきません。
- **プールに返らなかったトランザクション。** `@Transactional`の中で外部APIを呼ぶ、例外経路でロールバックが漏れる、といったコードです。

自動コミットの`SELECT`は文が終わればロックを離すので、短いクエリは問題ではありません。問題は**トランザクション境界**です。

### 1.2 MySQL — MDLも同じ構造で、待ち時間の既定は1年

InnoDBのメタデータロック（MDL）も原理は同じです。トランザクション内の`SELECT`・`UPDATE`はそのテーブルに共有MDLを取り、**コミットまで保持**します。`ALTER TABLE`は排他MDLが必要で、取れるまで待つあいだ後続のリクエストが排他要求の後ろに並びます。MySQLは待機中の排他要求を優先するので、単純な`SELECT`までその後ろで止まります。

さらにMySQL固有の罠があります。`lock_wait_timeout`の既定は**31,536,000秒、つまり1年**です。事実上無限です。妨げているトランザクションが30分開いていれば`ALTER TABLE`も30分待ち、その30分のあいだそのテーブルを使うすべてのリクエストが止まります。`SHOW PROCESSLIST`ではこう見えます。

```
| Id  | Command | Time | State                          | Info                     |
| 488 | Sleep   |   31 |                                | NULL                     |  <- 原因
| 489 | Query   |   29 | Waiting for table metadata lock | ALTER TABLE demo.orders … |
| 490 | Query   |   27 | Waiting for table metadata lock | SELECT … FROM demo.orders |
```

`Sleep`の488番が犯人です。トランザクションを開いたまま何もしていないセッションです。

### 1.3 対策はタイムアウトとリトライ

DDLの実行時間を縮めることより、**ロックが取れなければ早く諦めてあとでやり直す**ことのほうがはるかに重要です。待っているあいだは何もせず、後ろのトラフィックだけを塞いでいるからです。

PostgreSQLでは2つのタイムアウトを併用します。

```sql
SET LOCAL lock_timeout = '2s';        -- ロック取得の待ち上限
SET LOCAL statement_timeout = '30s';  -- 文の実行上限（スキャン・リライト）
ALTER TABLE orders ADD COLUMN channel varchar(32);
```

役割が違います。`lock_timeout`がなければ待ち続け、`statement_timeout`がなければロックを取ったあとのリライトがそのまま走ります。リライトが必要なDDLでは`statement_timeout`のほうが危険なので、ロックは短く取り、実行時間は別に判断します。

失敗したらリトライします。`lock_timeout`の超過はSQLSTATE `55P03`（`lock_not_available`）で返ります。

```sql
CREATE OR REPLACE PROCEDURE ddl_with_retry(stmt text, attempts int DEFAULT 5)
LANGUAGE plpgsql AS $$
BEGIN
  FOR i IN 1..attempts LOOP
    BEGIN
      PERFORM set_config('lock_timeout', '2s', true);
      PERFORM set_config('statement_timeout', '30s', true);
      EXECUTE stmt;
      RETURN;
    EXCEPTION WHEN lock_not_available OR query_canceled THEN
      PERFORM pg_sleep(2 * i + random());   -- リトライが重ならないようにジッタを入れる
      RAISE NOTICE 'attempt % failed, retrying', i;
    END;
  END LOOP;
  RAISE EXCEPTION 'could not acquire lock after % attempts: %', attempts, stmt;
END $$;
```

`set_config(..., true)`は`SET LOCAL`と同じで、例外ブロックの中ではこの形が確実です。リトライ間隔にジッタを入れるのは、複数インスタンスが同じ瞬間に同じDDLを再試行するとまた一緒に失敗するからです。

MySQLはセッション変数1つで済みます。

```sql
SET SESSION lock_wait_timeout = 2;
ALTER TABLE orders ADD COLUMN channel VARCHAR(32), ALGORITHM=INSTANT;
```

MySQLにはPostgreSQLの`statement_timeout`に相当するDDL実行上限がありません（`max_execution_time`は`SELECT`にだけ効きます）。実行時間が心配な変更は`pt-kill`のようなツールやクライアント側のタイムアウトで別に管理します。

最後に原因を消します。PostgreSQLではアイドルトランザクションをサーバーに片付けさせられます。

```sql
ALTER ROLE app SET idle_in_transaction_session_timeout = '30s';
```

すでにロックを握っているセッションを探すクエリです。

```sql
SELECT pid, state, wait_event_type, wait_event,
       now() - xact_start AS xact_age, left(query, 60) AS query
FROM pg_stat_activity
WHERE backend_type = 'client backend'
ORDER BY xact_start NULLS LAST
LIMIT 10;
```

MySQLでは`sys.schema_table_lock_waits`（誰が誰を妨げているか）と`information_schema.innodb_trx`（長く開いたトランザクション）を見ます。

## 2. PostgreSQLの無停止DDL実務パターン

### 2.1 カラム追加 — 既定値が決める

PostgreSQL 11から、`ADD COLUMN`に**非ボラタイル**な既定値を与えるとテーブルを書き直しません。既定値は文の実行時に一度だけ評価されてカタログ（`pg_attribute.attmissingval`）に保存され、既存行を読むときにその値が供給されます。

```sql
-- リライトなし：定数、now()のようなstable関数
ALTER TABLE orders ADD COLUMN channel varchar(32) NOT NULL DEFAULT 'web';
ALTER TABLE orders ADD COLUMN imported_at timestamptz NOT NULL DEFAULT now();
```

`NOT NULL`を同じ文で付けられる点が重要です。既定値がNULLでなく、既存行がすべてその値を読むので、スキャンもリライトも要りません。

逆に**ボラタイル**な既定値は全体リライトです。

```sql
-- テーブルとインデックスを全体リライト。そのあいだACCESS EXCLUSIVEを保持
ALTER TABLE orders ADD COLUMN public_id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE orders ADD COLUMN touched_at timestamptz NOT NULL DEFAULT clock_timestamp();
```

行ごとに違う値が必要な場合です。リライトは3つの代償を伴います。

- リライトが終わるまで`ACCESS EXCLUSIVE`を保持します。読み取りも止まります。
- ディスクを最大2倍使います。
- **リライト系の`ALTER TABLE`はMVCC安全ではありません。** リライト以前にスナップショットを取ったトランザクションには、そのテーブルが空に見えます。長いトランザクションがある状態でリライトすると、そのトランザクションが突然0件を読みます。

行ごとに値が違う必要があるなら、1文で済ませず3段階に分けます。① NULL許容でカラム追加 → ② バッチでバックフィル → ③ 2.2節の`NOT NULL`手順です。

速い経路でも`ACCESS EXCLUSIVE`を**短く**取ります。短いからと無視すると1.1節の待ち行列に並び、そのときはミリ秒のDDLが分単位の停止として現れます。`lock_timeout`は必ず付けてください。

### 2.2 NOT NULL — PG 12〜17とPG 18以降で違う

既存カラムへの`NOT NULL`付与はもともと危険でした。`ALTER COLUMN ... SET NOT NULL`はすべての行にNULLがないことを証明する必要があり、証明は全体スキャンで、スキャンのあいだずっと`ACCESS EXCLUSIVE`です。

**PG 12〜17の回避策**は`CHECK`制約を証人に立てることです。

```sql
SET lock_timeout = '2s';
ALTER TABLE orders ADD CONSTRAINT orders_channel_nn CHECK (channel IS NOT NULL) NOT VALID;
-- この文はスキャンしない。新しく入るNULLはすでに拒否される。

-- バックフィル（2.1節のバッチ方式）
UPDATE orders SET channel = 'web' WHERE channel IS NULL;

ALTER TABLE orders VALIDATE CONSTRAINT orders_channel_nn;   -- スキャン、SHARE UPDATE EXCLUSIVE

SET lock_timeout = '2s';
ALTER TABLE orders ALTER COLUMN channel SET NOT NULL;        -- 有効なCHECKのおかげでスキャン省略
ALTER TABLE orders DROP CONSTRAINT orders_channel_nn;
```

各段階のロックはこう違います。

| 文 | ロック | スキャン |
|---|---|---|
| `ADD CONSTRAINT ... CHECK ... NOT VALID` | `ACCESS EXCLUSIVE`、ごく短く | なし |
| `VALIDATE CONSTRAINT` | `SHARE UPDATE EXCLUSIVE` | あり、DMLは許可 |
| `SET NOT NULL`（有効なCHECKがある） | `ACCESS EXCLUSIVE`、ごく短く | なし |
| `DROP CONSTRAINT` | `ACCESS EXCLUSIVE`、ごく短く | なし |

注意点が3つあります。

- **4・5段階を1つの`ALTER TABLE`にまとめないでください。** `SET NOT NULL`と`DROP CONSTRAINT`を同じコマンドに入れると、マニュアルが明記しているとおり「同じコマンドでCHECKが削除される」ためスキャンが戻ります。
- **CHECK式は正確に`col IS NOT NULL`でなければなりません。** `CHECK (channel <> '')`のような式はNULLの不在を証明できません。
- **`VALIDATE CONSTRAINT`は`SHARE UPDATE EXCLUSIVE`だけを取ります。** DMLと衝突しないので、長いスキャンが走っても読み書きは続きます。

**PG 18（2025年9月）からはこの回避策が不要になりました。** `NOT NULL`が名前を持つ本物の制約になり、`NOT VALID`を付けられます。

```sql
SET lock_timeout = '2s';
ALTER TABLE orders ADD CONSTRAINT orders_channel_nn NOT NULL channel NOT VALID;

-- バックフィル後
ALTER TABLE orders VALIDATE CONSTRAINT orders_channel_nn;   -- 本物のNOT NULLになる
```

`CHECK`を作って消す足場が消えます。`pg_constraint`に`contype = 'n'`で記録され、`\d+`でも別に表示されます。

よく間違える文法です。

```sql
-- 文法エラー。NOT VALIDは名前付き制約の属性なのでADD CONSTRAINTにだけ付く
ALTER TABLE orders ALTER COLUMN channel SET NOT NULL NOT VALID;
```

そして、すでに`NOT VALID`のnot-null制約があるカラムに`SET NOT NULL`を実行すると、その制約を検証します。2つの文法は互いを理解します。

PG 18以前の方式にはカタログに痕跡が残ります。`CHECK`を検証しても、カラムは依然として「nullable」と記録されます。検証済みのCHECKがあるかどうかだけが違います。その後のリライトや仮想カラムの計算がカタログのNULL許容フラグを読む経路があり、「制約はあるのにカタログはnullable」という状態が想定と違う動きを生むことがあります。PG 18以降なら本物の`NOT NULL`制約を作るほうが安全です。

```mermaid
flowchart TB
  S["既存カラムをNOT NULLに"] --> V{"PostgreSQLのバージョン"}
  V -->|"18以降"| A["ADD CONSTRAINT 名前 NOT NULL 列 NOT VALID<br/>短いACCESS EXCLUSIVE"]
  A --> B["VALIDATE CONSTRAINT<br/>SHARE UPDATE EXCLUSIVE"]
  B --> G["本物のNOT NULL制約"]
  V -->|"12〜17"| C["CHECK 列 IS NOT NULL NOT VALID<br/>短いACCESS EXCLUSIVE"]
  C --> D["バッチでバックフィル"]
  D --> E["VALIDATE CONSTRAINT"]
  E --> F["SET NOT NULL、次にDROP CONSTRAINT<br/>2つのコマンドに分ける"]
  F --> H["カラム属性はNOT NULL<br/>カタログはnullableのまま"]
```

### 2.3 インデックス — CONCURRENTLYの代償

`CREATE INDEX`は`SHARE`ロックを取り、`SHARE`は`INSERT`・`UPDATE`・`DELETE`と衝突するので、作成中は書き込みが止まります。`CREATE INDEX CONCURRENTLY`は`SHARE UPDATE EXCLUSIVE`だけを取り、DMLを許可します。

代償があります。

- テーブルを2回スキャンします。1回は構築、もう1回はそのあいだにコミットされた行の検証です。
- 開始時点で開いていたトランザクションが終わるのを待ちます。そのトランザクションが長生きすると`CONCURRENTLY`も一緒に待ちます。ここには`lock_timeout`が効きません。
- トランザクションブロックの中では実行できません。
- 失敗すると**`INVALID`インデックスが残ります。** プランナは使いませんが、`INSERT`・`UPDATE`のたびに維持コストを払います。

`INVALID`インデックスはこう見つけて片付けます。

```sql
SELECT c.relname, pg_size_pretty(pg_relation_size(c.oid)) AS size
FROM pg_index i
JOIN pg_class c ON c.oid = i.indexrelid
WHERE NOT i.indisvalid;

DROP INDEX CONCURRENTLY IF EXISTS orders_channel_idx;
```

`UNIQUE`インデックスの`CONCURRENTLY`作成が失敗した場合、原因はたいてい重複値です。重複を片付けずにやり直すとまた失敗し、そのたびに`INVALID`インデックスが1つずつ増えます。

`DROP INDEX CONCURRENTLY`にも制約があります。一度に1つだけ、`CASCADE`不可、そして**`UNIQUE`・`PRIMARY KEY`制約を支えるインデックスはこの方法で消せません。** それは`ALTER TABLE ... DROP CONSTRAINT`で消します。パーティションテーブルのインデックスも`CONCURRENTLY`では削除できません。

インデックスの再作成は`REINDEX INDEX CONCURRENTLY`（PG 12以降）や`REINDEX TABLE CONCURRENTLY`を使います。

### 2.4 Flyway — ロックを握っているツールの中ではCONCURRENTLYが止まる

ここで詰まる人が多いところです。Flywayは9.1.0から、PostgreSQLのアドバイザリロックを**トランザクションロック**として取ります（`flyway.postgresql.transactional.lock=true`が既定）。このロックは`migrate`全体にわたって、**別のコネクションのトランザクション**で保持されます。

問題は、マイグレーションスクリプトに`executeInTransaction=false`（または同名の`.sql.conf`）を入れてもこのロックは消えないことです。2つの設定は別のコネクションに効きます。そのため`CREATE INDEX CONCURRENTLY`を置くと、すでに開いたトランザクションがある状態で始めようとして待つか止まります。Flywayのissue #3961は2024年10月に登録され、2026年12月時点でもオープンのまま、10.x・11.x・12.0.3での再現報告が続いています。

解決は2つのどちらかです。

- **`flyway.postgresql.transactional.lock=false`を設定し**、マイグレーションスクリプト側は`.sql.conf`で`executeInTransaction=false`にします。セッションロックに変わり、`CONCURRENTLY`が動きます。
- **`CONCURRENTLY`が必要なDDLをマイグレーションのパイプラインの外に出します。** 運用手順や別ジョブで実行し、マイグレーションには「インデックスがあるか」を確認する文だけ残します。

1つ目を選ぶときは環境を見てください。セッションロックはコネクションに紐づくので、PgBouncerのtransaction poolingのようにセッションが固定されない経路ではロック自体が維持されないことがあります。トランザクションロックが既定になった背景にもその問題があります。

同じ理由で、静的解析ツール（squawkの`require-concurrent-index-creation`のようなルール）を有効にすると、Flyway環境ではすぐ引っかかります。ルールが間違っているのではなく、ツール側の設定が追いつく必要があります。

### 2.5 PG 19のREPACK (CONCURRENTLY)

PostgreSQL 19が2026年11月19日に出ました。この記事のテーマに直接関わる変化が1つあります。`VACUUM FULL`と`CLUSTER`を置き換える`REPACK`で、`REPACK (CONCURRENTLY)`は**読み書きを止めずに**テーブルを書き直します。リライトが必要だった大規模テーブル作業（バックフィル後のbloat整理、インデックス順への再配置）に無停止の置き場所ができました。

新しいコマンドなので、大きなテーブルではそのまま信じず、リハーサルと監視を付けます。`max_repack_replication_slots`のような新しい変数もあわせて見ます。詳しくは[PostgreSQL 19 — REPACKからpg_plan_adviceまで](/ja/posts/postgresql-19/)にまとめてあります。

## 3. MySQL 8.4 — INSTANTが既定という意味

### 3.1 64回という上限

MySQL 8.0.12から`ADD COLUMN`の既定アルゴリズムが`INSTANT`になり、8.0.29で位置を問わない追加と`DROP COLUMN`まで広がりました。8.4では`ADD COLUMN`・`DROP COLUMN`とも`INSTANT`が既定です。データを書き直さずデータディクショナリのメタデータだけを変えるので、巨大なテーブルでも一瞬です。

そこに**静かなカウンタ**が付いています。`INSTANT`でカラムを追加・削除するたびに`INFORMATION_SCHEMA.INNODB_TABLES.TOTAL_ROW_VERSIONS`が1増え、8.0〜8.4では上限が**64回**です（9.1.0から255回）。上限に達すると`ALGORITHM=INSTANT`は`ERROR 4092`で拒否されます。

厄介なのは`ALGORITHM`を省略したときです。MySQLは指定がなければ「使える最も安いアルゴリズム」を**黙って**選びます。カウンタが満杯のテーブルに`ALTER TABLE orders ADD COLUMN memo varchar(200);`を実行すると、`INSTANT`ではなく`INPLACE`（リビルド）に落ちて実行されます。エラーも警告も出ません。マイグレーションは成功したのに、裏でテーブルリビルドが走り、レプリケーション遅延が積み上がります。

なので2つをセットで行います。アルゴリズムを必ず明示して失敗を即座に見せ、カウンタを監視します。

```sql
ALTER TABLE orders ADD COLUMN memo varchar(200), ALGORITHM=INSTANT;   -- 不可なら4092で即失敗
```

```sql
SELECT NAME, TOTAL_ROW_VERSIONS, 64 - TOTAL_ROW_VERSIONS AS remaining
FROM information_schema.INNODB_TABLES
WHERE TOTAL_ROW_VERSIONS > 0
ORDER BY TOTAL_ROW_VERSIONS DESC;
```

カウンタはテーブルをリビルドすると0に戻ります。メンテナンス時間に先に片付けておけば、いざというときに`INSTANT`の経路を使えます。

```sql
-- リビルド。TOTAL_ROW_VERSIONSが0に戻る
ALTER TABLE orders ENGINE=InnoDB, ALGORITHM=INPLACE, LOCK=NONE;
OPTIMIZE TABLE orders;
```

`ERROR 4092`は2つの意味で出ます。1つは上記の行バージョン上限、もう1つは**行サイズ超過**です（カラム追加で最大行サイズを超えた）。エラー番号だけで判断せずメッセージを読んでください。`ERROR 4158`は内部表現のカラム数上限（1022個）を超えた場合です。

### 3.2 INSTANTが使えない条件

ドキュメントに整理されている例外です。

- `ROW_FORMAT=COMPRESSED`のテーブル、`FULLTEXT`インデックスがあるテーブル
- データディクショナリ表領域のテーブル、一時テーブル
- カラムの型変更 — `INPLACE`も不可、`COPY`（リビルド、DML遮断）
- `VARCHAR`の長さ拡張 — `INPLACE`、リビルドなしだがメタデータのみでもない
- `NOT NULL`への変更 — `INPLACE`＋リビルド
- 1つの`ALTER TABLE`に`INSTANT`不可の操作を混ぜること

`VARCHAR`の長さ拡張はよく行う操作なので見ておく価値があります。`INPLACE`はリビルドなしで済みますが`LOCK=NONE`まで確認し、インデックスに影響する変更なら話が変わります。

### 3.3 NOT NULLへの変更とsql_modeの罠

MySQLでNULL許容カラムを`NOT NULL`にするのは`ALGORITHM=INPLACE`＋**テーブルリビルド**です。同時DMLは許可されますが、リビルド時間とディスク、レプリケーション遅延を払います。

さらに条件が1つ付きます。`sql_mode`に`STRICT_ALL_TABLES`か`STRICT_TRANS_TABLES`が必要です。なければこの変更はオンライン経路を使えません。マネージドサービスでは`sql_mode`が空のことがあり、同じマイグレーションがある環境では静かに通り、別の環境では`LOCK=NONE`が使えず書き込みが止まる、という事故になります。

```sql
SELECT @@sql_mode;
-- STRICT_TRANS_TABLES がなければ先に合わせる
SET SESSION sql_mode = CONCAT(@@sql_mode, ',STRICT_TRANS_TABLES');
```

`NOT NULL`への変更には他の条件も明記されています。カラムにNULLがあれば失敗し、外部キーカラムでは参照整合性のため拒否されることがあります。バックフィルでNULLを先に消してから入ってください。

### 3.4 リビルドが必要なとき

リビルドが避けられずテーブルが大きいなら、`gh-ost`か`pt-online-schema-change`を使います。どちらもシャドウテーブルに新しいスキーマを作り、データを移しながら変更分を追いかけ、短い瞬間に名前を入れ替えます。

- `gh-ost`はbinlogを読んで変更分を反映します。トリガーを作らないので元テーブルの負荷が軽く、実行中のスロットルと停止が自由です。ただし`binlog_format=ROW`、`binlog_row_image=FULL`などの条件が要ります。
- `pt-online-schema-change`はトリガーを作ります。外部キーがあるテーブルでは`--alter-foreign-keys-method`を検討する必要があり、すでにトリガーがあるテーブルでは使いにくいです。

どちらも主キーがない、あるいは主キーが頻繁に変わるテーブルでは危険です。そして最後の切り替えの瞬間には短いロックが必要です。「完全無停止」ではなく「短い瞬断」を前提に計画してください。

## 4. Expand-Contractの4段階

ここまでは「1つの文をどう安全に実行するか」でした。実際のデプロイは1文で終わりません。ローリングデプロイ中は旧バージョンと新バージョンのアプリが同時に生きており、両者は違うスキーマを期待します。カラム名の変更や削除を一度に実行すると、デプロイ中の旧インスタンスが即座に壊れます。

`RENAME COLUMN`が典型です。MySQL 8.4では`INSTANT`で終わる非常に安い操作ですが、旧コードの`SELECT old_name`はその瞬間から失敗します。安いDDLが高い障害を作る例です。

答えはスキーマ変更を4段階に分け、各段階のあいだにコードのデプロイを挟むことです。

```mermaid
flowchart TB
  E1["1. Expand<br/>新しいカラムをNULL許容で追加"] --> E2["2. Dual Write + Backfill<br/>アプリは両方に書き、既存行はバッチで埋める"]
  E2 --> E3["3. Switch Read<br/>新しいカラムから読み、旧インスタンスの終了を確認"]
  E3 --> E4["4. Contract<br/>旧カラムへの書き込みを止めてから削除"]
```

### 4.1 Expand — 新しいカラムをNULL許容で追加

```sql
-- PostgreSQL
SET lock_timeout = '2s';
ALTER TABLE orders ADD COLUMN channel varchar(32);

-- MySQL 8.4
ALTER TABLE orders ADD COLUMN channel VARCHAR(32), ALGORITHM=INSTANT;
```

この時点で旧アプリは新しいカラムの存在を知りません。`INSERT`にカラム一覧を明示していれば問題なく動き、新しいカラムにはNULLが入ります。だからこの段階では**NULL許容が必須**です。`NOT NULL`と既定値を付ける必要があるなら、その既定値が意味的に正しいか先に確認してください。`DEFAULT ''`で埋めた行は、あとから「値がない行」と区別できません。

### 4.2 Dual Write + Backfill — 両方に書き、既存行を埋める

新バージョンは読み取りを旧カラムから、書き込みを両方に行います。この段階の目的は新しいカラムを「常に最新」にすることです。

既存行はバッチで埋めます。1つのトランザクションで数百万行を更新すると、それ自体がロックとWALの爆発です。

```sql
WITH batch AS (
    SELECT id FROM orders
    WHERE channel IS NULL
    ORDER BY id
    LIMIT 1000
    FOR UPDATE SKIP LOCKED
)
UPDATE orders o
SET channel = o.legacy_channel
FROM batch
WHERE o.id = batch.id;
```

`FOR UPDATE SKIP LOCKED`は他のワーカーが掴んでいる行を飛ばします。ワーカーを複数立てても同じ行を2度触らず、アプリがその行を一瞬ロックしても待ちません。

バッチのあいだに休みを入れます。レプリケーション遅延（`Seconds_Behind_Master`）やWALの生成量を見ながら速度を調整します。バックフィルの完了はNULLの件数で確認します。

```sql
SELECT count(*) FROM orders WHERE channel IS NULL;   -- 0になるまで
```

ここでもう1つやります。**両方の値が実際に一致するか照合**します。バックフィル後にランダムなサンプルで`channel`と`legacy_channel`を比べ、デュアルライトを飛ばした経路（バッチジョブ、管理ツール、別サービスからの直接書き込み）がないか確認します。この検証を省くと、3段階目で静かにデータがずれます。

### 4.3 Switch Read — 読み取りを新しいカラムへ

新バージョンが新しいカラムを読みます。このときも**デュアルライトは維持**します。旧インスタンスがまだ生きていて、旧カラムにだけ書いている可能性があるからです。

デプロイが終わり、旧インスタンスが完全に消えたことを確認してからデュアルライトを外します。この順序を逆にすると、まだ生きている旧バージョンが書いた値が新しいカラムに反映されず、その瞬間からデータが分裂します。

### 4.4 Contract — 旧カラムを消す

コードから旧カラムへの参照をすべて外し、もう一度デプロイしてから削除します。残った参照の確認方法は言語によりますが、まずアプリのログとスロークエリログにそのカラムが出てこないかを見ます。

```sql
-- PostgreSQL：メタデータ。ただしACCESS EXCLUSIVEは短く取る
SET lock_timeout = '2s';
ALTER TABLE orders DROP COLUMN legacy_channel;

-- MySQL 8.4：INSTANT。TOTAL_ROW_VERSIONSが1増える
ALTER TABLE orders DROP COLUMN legacy_channel, ALGORITHM=INSTANT;
```

消す前に、本当に不要かもう一度見ます。バックアップ、分析パイプライン、外部レポートがそのカラムを直接読んでいることが思ったより多いです。アプリのコードを検索しただけでは見つかりません。

### 4.5 段階ごとに旧バージョンと新バージョンが見るもの

| 段階 | スキーマ | 旧アプリ | 新アプリ |
|---|---|---|---|
| 1. Expand | 新カラム追加（NULL） | 知らない。`INSERT`はカラム一覧基準 | まだ使わない |
| 2. Dual Write | そのまま | 旧カラムだけ書く | 両方に書き、読みは旧カラム |
| 3. Switch Read | そのまま | 旧カラムだけ書く（まもなく消える） | 両方に書き、読みは新カラム |
| 4. Contract | 旧カラム削除 | すでに終了 | 新カラムだけ |

この表が崩れる箇所が、そのまま障害の箇所です。2段階目で新バージョンが新しいカラムにだけ書くと旧バージョンが読む値が古くなり、3段階目でデュアルライトを先に切ると旧バージョンが書いた値が消えます。

## 5. 比較表とデプロイ前チェックリスト

| 操作 | PostgreSQL | MySQL 8.4 |
|---|---|---|
| カラム追加（NULL） | メタデータ。短い`ACCESS EXCLUSIVE` | `INSTANT`（明示を推奨） |
| カラム追加＋定数の既定値 | PG 11以降メタデータ、リライトなし | `INSTANT`。既定値もメタデータ |
| カラム追加＋ボラタイルな既定値 | **全体リライト** | `INSTANT`不可、`INPLACE`リビルド |
| `NOT NULL`の追加 | PG 18以降`NOT VALID`→`VALIDATE` | `INPLACE`リビルド＋`STRICT`モード |
| インデックス作成 | `CONCURRENTLY`（2回スキャン） | `INPLACE`、`LOCK=NONE` |
| インデックス削除 | `CONCURRENTLY`（制約インデックスは除く） | `INPLACE` |
| カラム削除 | メタデータ | `INSTANT`（カウンタ+1） |
| 型変更 | ほとんどがリライト | `COPY`（DML遮断）またはツール |
| カラム名変更 | メタデータ、旧コードは壊れる | `INSTANT`、旧コードは壊れる |

デプロイ前に確認する一覧です。

1. **DDLセッションに`lock_timeout`（PG）/`lock_wait_timeout`（MySQL）を設定したか。** なければこの記事の内容はすべて無意味になります。
2. **長く開いたトランザクションがないか。** `pg_stat_activity`や`innodb_trx`で確認し、あれば原因を先に片付けます。
3. **`ALGORITHM`を明示したか。** MySQLで省略は「静かに別のアルゴリズム」を意味します。
4. **`TOTAL_ROW_VERSIONS`が上限に近くないか。** 近ければメンテナンス時間にリビルドで初期化します。
5. **`CONCURRENTLY`がマイグレーションツールのロックと衝突しないか。** Flywayなら`transactional.lock`の設定を確認します。
6. **リライトが必要か。** 必要なら実行時間とディスク、レプリケーション遅延を見積もって時間枠を確保します。MVCC安全でない点も覚えておきます。
7. **スキーマ変更とコードデプロイが分かれているか。** 1回のデプロイに両方入れるとロールバックできません。
8. **バックフィルに速度制限があるか。** バッチサイズ、バッチ間の待機、レプリケーション遅延のしきい値。
9. **ロック待ちとレプリケーション遅延にアラートがあるか。** 終わったあとではなく、実行中に知る必要があります。
10. **戻す方法があるか。** `DROP COLUMN`は戻せません。その手前の段階まではコードのロールバックで復旧できるように設計します。

## 6. まとめ — DDLは「どれだけかかるか」より「何を待つか」

1. **ロックの待ち行列が本当の危険です。** 短いDDLも行列に並べばサービス全体を止めます。`lock_timeout`とリトライループは選択肢ではなく既定値です。
2. **PostgreSQLはバージョンで文法が変わります。** PG 18から`NOT NULL ... NOT VALID`で1段階減り、それ以前は検証済みの`CHECK`を証人に立てます。最後の2段階を1つの`ALTER TABLE`にまとめるとスキャンが戻ることも忘れずに。
3. **MySQLの`INSTANT`は既定であり罠です。** 64回のカウンタを知らないと、ある日静かにリビルドへ落ちます。`ALGORITHM`を明示し、カウンタを見ます。
4. **ツールがロックを握っているならツールの設定から見ます。** Flywayのトランザクションロックは`executeInTransaction=false`では外れません。`CONCURRENTLY`をパイプラインの外に出すのも良い答えです。
5. **スキーマとコードは別々にデプロイします。** Expand-Contractは遅いですが、どの段階で止めてもサービスは生きています。それが無停止の実体です。

結局、無停止マイグレーションは特別な文法の問題ではありません。**ロックをどれだけ短く持つか、そしてスキーマとコードのデプロイ順をどう分けるか**の問題です。この2つが立っていれば、あとはバージョンごとの文法差を表にしておく仕事に減ります。
