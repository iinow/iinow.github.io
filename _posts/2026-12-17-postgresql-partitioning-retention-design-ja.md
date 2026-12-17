---
layout: post
title: "PostgreSQL パーティショニングとデータ保持の実務設計：RANGE・PruningからDETACH CONCURRENTLY、pg_partmanまで"
summary: "数億件のログをDELETEではなくRANGEパーティションで保持する実務設計。PK・UNIQUE制約の制限、Pruningが静かに壊れる条件、ATTACH・DETACH CONCURRENTLYのロックレベル、DEFAULTパーティションの罠、pg_partman 5.xの保持設定まで整理します。"
image: /img/og/postgresql-partitioning-retention-design-ja.png
image_alt: "PostgreSQL パーティショニングとデータ保持の実務設計：RANGE・PruningからDETACH CONCURRENTLY、pg_partmanまで"
category: 開発
lang: ja
ref: postgresql-partitioning-retention-design
permalink: /ja/posts/postgresql-partitioning-retention-design/
---

<dl class="facts">
  <div><dt>パーティション</dt><dd>RANGE</dd></div>
  <div><dt>Pruning</dt><dd>on</dd></div>
  <div><dt>ATTACHロック</dt><dd>SUE</dd></div>
  <div><dt>pg_partman</dt><dd>5.x</dd></div>
</dl>

## 「午前3時に始めたDELETEが朝食の時間まで走っていました」

イベントログのテーブルは8億件、1.4TBでした。保持ポリシーはコード1行です。

```sql
DELETE FROM event_log WHERE created_at < now() - interval '90 days';
```

毎日03:00のバッチで実行していましたが、ある日から2時間40分かかるようになりました。削除は終わったのにディスクは減りません。`DELETE`は行を削除済みとして印を付け、ページを再利用可能にするだけで、OSに領域を返さないからです。その間にautovacuumは追いつかず、テーブルとインデックスは肥大し、ディスク使用率は92%まで上がりました。

慌てて`VACUUM FULL`を実行して事態は悪くなりました。テーブル全体を書き換える間`ACCESS EXCLUSIVE`ロックが取られ、参照も更新も同時に止まったのです。[PostgreSQL 19のREPACK](/ja/posts/postgresql-19/)のようなオンライン書き換えを検討する前に、**削除の仕組みそのものを変えるべきだ**という結論に至りました。

本稿はその後の設計です。ログ・イベント・Outboxのように「増えるだけで古いものから捨てる」テーブルで、パーティションがなぜ`DELETE`を置き換えるのか、そして実際に導入すると必ず出会う4つの罠——**PK・UNIQUE制約**、**Pruningが静かに効かなくなる条件**、**パーティション追加・分離のロックレベル**、**DEFAULTパーティションの両刃の剣**——をPostgreSQL 18のドキュメントに沿って整理します。保持対象になりやすいOutboxの実装は[Transactional Outboxパターン](/ja/posts/transactional-outbox-pattern/)、各パーティション内のインデックス設計は[PostgreSQLインデックス実務設計](/ja/posts/postgresql-index-design/)、DDL全体の安全性は[無停止スキーママイグレーション](/ja/posts/zero-downtime-schema-migration/)で続きます。

## 1. DELETEは行を消し、パーティショニングはテーブルを消す

### 1.1 DELETEが効き続けない理由

MVCCでは`DELETE`が行の新しいバージョンを書き、古いバージョンをdead tupleとして残します。8億件のうち3,000万件を消せばdead tupleが3,000万個生まれ、領域を再利用するには`VACUUM`がそのページを走査する必要があります。問題は3つ重なります。

1. **VACUUMは再利用可能にするだけで、ファイルサイズは減りません。** テーブルとインデックスのファイルはそのまま残り、ディスク使用量は右肩上がりになります。
2. **領域を実際に返すには書き換えが要ります。** `VACUUM FULL`（またはPostgreSQL 19の`REPACK`）はテーブル全体を書き換える間、強いロックを長く保持します。保持ポリシーのために毎晩そのコストは払えません。
3. **インデックスも一緒に肥大します。** 削除した行を指すエントリが残ってスキャンが重くなり、いずれ[インデックスの再作成](/ja/posts/postgresql-index-design/)が必要になります。

パーティショニングは削除の単位が違います。期限切れのパーティションを`DROP TABLE`で外せば、数億件が行を1つも触らずに消えます。ドキュメントの表現そのままです。

> This can very quickly delete millions of records because it doesn't have to individually delete every record. Note however that the above command requires taking an ACCESS EXCLUSIVE lock on the parent table.

注目すべきは速度ではなく**ロックの性質**です。行を消す`DELETE`は軽いロックを長く保持し、パーティションを外すコマンドは強いロックを非常に短く保持します。後者は4章の`DETACH PARTITION CONCURRENTLY`でロックレベル自体を下げられます。

```mermaid
flowchart TD
  A["90日を超えたデータの整理"] --> B{"何を消すか"}
  B -->|"行単位のDELETE"| C["dead tupleが蓄積"]
  C --> D["VACUUMは再利用のみ<br/>ファイルサイズは同じ"]
  D --> E["肥大化とインデックス拡大"]
  E --> F["VACUUM FULL・REPACK<br/>強いロックと全体書き換え"]
  B -->|"パーティション単位"| G["DROP TABLE<br/>またはDETACH"]
  G --> H["メタデータ操作<br/>行には触れない"]
  H --> I["領域を即時解放<br/>VACUUM負荷なし"]
```

### 1.2 パーティションは多ければ良いわけではない

最初の誘惑は細かく分割することです。しかしパーティションごとにプランナはプランノードを作り、そのパーティションに触れる**すべてのセッションがメタデータをローカルメモリに読み込みます**。ドキュメントはプランナが「a few thousand partitions」までは比較的うまく扱えるとしつつ、Pruning後に残るパーティションが多いほど計画時間とメモリが増え、セッションごとのメモリ消費が時間とともに大きくなり得ると警告しています。

ロックも同じです。実行の初期化段階でPruningされたパーティションも、実行開始時点ではロックが取られ、ロックはパーティションごとに1つ消費されます。

> The default, 64, has historically proven sufficient, but you might need to raise this value if you have queries that touch many different tables in a single transaction, e.g. query of a parent table with many children.

実務では**日次で90〜180個、月次で24〜36個**程度が無難です。日次で3年分なら1,000個を超えるため、保持期間が長いなら間隔を月に広げるほうが安全です。「パーティションを増やせば速くなる」はPruningが効いている間だけ成り立ちます。

## 2. パーティションキーとPK・UNIQUE——グローバル一意インデックスは無い

### 2.1 すべての一意制約にパーティションキーが必要

移行時に最初にぶつかる壁です。PostgreSQLはパーティションをまたぐ**グローバル一意インデックス**をサポートしません。各パーティションのインデックスはそのパーティション内の一意性しか保証できないため、構造としてパーティション間の重複を防げません。ドキュメントの規定はこうです。

> To create a unique or primary key constraint on a partitioned table, the partition keys must not include any expressions or function calls and the constraint's columns must include all of the partition key columns.

既存の`PRIMARY KEY (id)`や`UNIQUE (event_id)`はそのままでは使えません。選択肢は3つです。

| 変更前 | 変更後 | 代償 |
|---|---|---|
| `PRIMARY KEY (id)` | `PRIMARY KEY (created_at, id)` | `id`単独の検索はPruning不可 |
| `UNIQUE (event_id)` | `UNIQUE (created_at, event_id)` | 同じ`event_id`が別パーティションに重複し得る |
| `id`に時刻を内蔵 | UUIDv7・TSIDを`id`に | 生成器と保存サイズの変更が必要 |

3つ目が実務では最もすっきりします。PostgreSQL 18には`uuidv7()`が組み込まれ、引数で時刻をずらせます（`uuidv7(interval '1 day')`）。値から時刻を取り出す`uuid_extract_timestamp()`もあるので、「この行がどのパーティションに属するか」を`id`だけで説明できます。生成と解読は[UUID v7ツール](/ja/online/uuid-v7/)で確認できます。

```sql
CREATE TABLE event_log (
    id          uuid        NOT NULL DEFAULT uuidv7(),
    created_at  timestamptz NOT NULL DEFAULT now(),
    tenant_id   bigint      NOT NULL,
    kind        text        NOT NULL,
    payload     jsonb       NOT NULL,
    PRIMARY KEY (created_at, id)          -- パーティションキーをPKに含める
) PARTITION BY RANGE (created_at);

CREATE TABLE event_log_2026_12_17
    PARTITION OF event_log
    FOR VALUES FROM ('2026-12-17 00:00+09') TO ('2026-12-18 00:00+09');
```

### 2.2 インデックスは親に作って継承させる——ただしCONCURRENTLYは不可

親テーブルに作ったインデックスは既存の全パーティションに自動適用され、今後追加されるパーティションにも自動で作られます。個別パーティションにだけ別のインデックスや別の`TABLESPACE`を持たせることも可能です。

問題は**パーティションテーブルでは`CREATE INDEX CONCURRENTLY`が使えない**ことです。稼働中の大きなテーブルにそのまま実行すると長いロックが取られます。ドキュメントが示す回避手順は3段階です。

```sql
-- 1) 親にはINVALID状態のインデックスだけを作る（パーティションには適用されない）
CREATE INDEX CONCURRENTLY ON ONLY event_log (tenant_id, created_at DESC);

-- 2) 各パーティションにCONCURRENTLYで作る
CREATE INDEX CONCURRENTLY event_log_2026_12_17_tenant_idx
    ON event_log_2026_12_17 (tenant_id, created_at DESC);

-- 3) 親インデックスに接続する（全パーティション分そろうと自動でVALID）
ALTER INDEX event_log_tenant_id_created_at_idx
    ATTACH PARTITION event_log_2026_12_17_tenant_idx;
```

`UNIQUE`・`PRIMARY KEY`制約も同じ方法で作れます（制約が暗黙に作るインデックスを`ALTER INDEX ... ATTACH PARTITION`で接続します）。

### 2.3 パーティションキーを関数で包まない

制約の都合で`date_trunc('day', created_at)`のような式をパーティションキーにしたくなります。一意制約・PKは**パーティションキーに式や関数呼び出しがあると作れません**。さらにPruningにも不利です。pg_partman 5.5.1の変更履歴には、UUIDv7のパーティションで時間エンコーダ関数が`VOLATILE`だったためにPruningが阻害され、全子テーブルをスキャンしていた問題が`IMMUTABLE`・`PARALLEL SAFE`で修正された、という項目があります。パーティションキーは**元の列のまま、型も1つに固定**するのが原則です。

## 3. Pruningが見るのはインデックスではなく境界

### 3.1 制約だけで除外する

`enable_partition_pruning`の既定値は`on`です。重要なのは、これがインデックスではなくパーティション境界（制約）だけを見て動く点です。

> Note that partition pruning is driven only by the constraints defined implicitly by the partition keys, not by the presence of indexes. Therefore it isn't necessary to define indexes on the key columns.

つまり`created_at`にインデックスが無くても、`WHERE created_at >= ...`の条件があれば必要なパーティションだけが残ります。逆にインデックスがどれだけ良くても、**条件がパーティション境界と噛み合わなければ全パーティションを走査します。**

Pruningは3つの時点で起こり、確認方法が異なります。

| 時点 | いつ | `EXPLAIN`での見え方 |
|---|---|---|
| 計画時 | 定数リテラルの条件 | 除外されたパーティションがプランに無い |
| 実行初期化 | `PREPARE`や実行時に決まるパラメータ | `Subplans Removed: N` |
| 実行中 | 結合の内部パラメータなど | `(never executed)`、`loops` |

実行初期化段階には罠があります。

> It's important to note that any partitions removed by the partition pruning done at this stage are still locked at the beginning of execution.

`PREPARE`したクエリが200個のうち2個しか読まなくても、実行開始時点で200個分のロックを取ります。パーティションを増やすほど計画時間以外のコストも増える理由です。

### 3.2 Pruningが静かに壊れる条件

Pruningが効かなくてもエラーは出ません。ただ遅くなるだけです。代表的な3つです。

**① パーティションキーを関数で包んだ条件**

```sql
-- Pruning不可：境界と比較できない
WHERE date_trunc('day', created_at) = DATE '2026-12-17'
WHERE created_at::date = DATE '2026-12-17'

-- Pruning可：半開区間の範囲条件
WHERE created_at >= TIMESTAMPTZ '2026-12-17 00:00+09'
  AND created_at <  TIMESTAMPTZ '2026-12-18 00:00+09'
```

`created_at`を包んだ瞬間、プランナは境界との関係を証明できません。式インデックスを作ってもインデックススキャンになるだけで、パーティションはすべて残ります。アプリケーションコードで日付比較をこの形で書いている箇所を数えれば、影響範囲が分かります。

**② `timestamptz`と`timestamp`を混ぜる**

パーティションキーが`timestamptz`なのに条件に`timestamp`リテラルを使うと、値はセッションの`TimeZone`に依存します。プランナが条件の位置を不変式として証明できないと、Pruningは弱まるか消えます。境界定義（`FOR VALUES FROM ... TO ...`）と検索条件の型を**どちらかに統一**し、境界はUTCオフセットを明示して書くのが安全です。

**③ パーティションキー無しの検索経路**

`WHERE tenant_id = ?`だけの検索や`id`単独の検索はPruningの対象外です。パーティションごとにインデックスを引き、結果を結合します。機能は正常ですが、パーティションが100個ならインデックス探索が100回です。この経路が中心なら、パーティションキーの軸を変えるか、直近パーティションだけを見るビューや集計テーブルを検討します。

```mermaid
flowchart TD
  Q["検索条件の到着"] --> P{"パーティションキーとの<br/>境界比較か"}
  P -->|"関数・キャスト・型不一致"| S["全パーティション走査<br/>エラーなく遅くなる"]
  P -->|"半開区間の範囲"| T{"計画時に値が<br/>分かるか"}
  T -->|"定数リテラル"| U["計画時Pruning<br/>除外分はプランに無い"]
  T -->|"パラメータ・サブクエリ"| V["初期化時Pruning<br/>Subplans Removedを確認"]
  V --> W["除外された分も<br/>実行開始時にロック"]
  T -->|"結合の内側の値"| X["実行時Pruning<br/>never executedを確認"]
```

## 4. 無停止でパーティションを付け外しする

### 4.1 コマンドごとにロックレベルが違う

保持運用は「毎日新しいパーティションを追加し、古いものを外す」の繰り返しです。同じ目的でも親テーブルに取るロックが異なります。

| 操作 | 親テーブルのロック | 備考 |
|---|---|---|
| `CREATE TABLE ... PARTITION OF` | `ACCESS EXCLUSIVE` | 参照も更新も待つ |
| `ATTACH PARTITION` | `SHARE UPDATE EXCLUSIVE` | `CREATE TABLE ... LIKE`で先に作る |
| `DROP TABLE`（パーティション） | `ACCESS EXCLUSIVE` | 最速だが一瞬遮断 |
| `DETACH PARTITION` | `ACCESS EXCLUSIVE` | データを残して分離 |
| `DETACH ... CONCURRENTLY` | `SHARE UPDATE EXCLUSIVE` | 内部トランザクション2つ、条件あり |

`SHARE UPDATE EXCLUSIVE`は`SELECT`・`INSERT`・`UPDATE`・`DELETE`と互換です。このロックを使う経路はサービストラフィックを止めません。

### 4.2 新しいパーティションは「別に作ってから付ける」

`CREATE TABLE ... PARTITION OF`は親に`ACCESS EXCLUSIVE`を取ります。短くても保持バッチの時間帯にサービスが止まっては困るので、ドキュメントが勧める順序を使います。

```sql
BEGIN;

-- 1) 親の定義を複製して独立したテーブルを作る（親に影響なし）
CREATE TABLE event_log_2026_12_18
    (LIKE event_log INCLUDING DEFAULTS INCLUDING CONSTRAINTS);

-- 2) 境界と同じCHECK制約を先に付ける → ATTACH時の全走査を省略
ALTER TABLE event_log_2026_12_18
    ADD CONSTRAINT event_log_2026_12_18_bound
    CHECK (created_at >= TIMESTAMPTZ '2026-12-18 00:00+09'
       AND created_at <  TIMESTAMPTZ '2026-12-19 00:00+09');

-- 3) 親に付ける：SHARE UPDATE EXCLUSIVEのみ
ALTER TABLE event_log
    ATTACH PARTITION event_log_2026_12_18
    FOR VALUES FROM ('2026-12-18 00:00+09') TO ('2026-12-19 00:00+09');

-- 4) 重複したCHECK制約は片付ける
ALTER TABLE event_log_2026_12_18 DROP CONSTRAINT event_log_2026_12_18_bound;

COMMIT;
```

要点は**`CHECK`制約で「このテーブルの全行が境界内にある」ことを事前に証明する**ことです。これがあると`ATTACH`は検証のための全走査を飛ばします。制約が無い場合、`ATTACH`は対象テーブルに`ACCESS EXCLUSIVE`を取りながら全件を走査します。先にデータを入れるなら2と3の間で投入します。

### 4.3 期限切れは`DETACH PARTITION CONCURRENTLY`で外す

`DROP TABLE`と通常の`DETACH PARTITION`は親に`ACCESS EXCLUSIVE`を取ります。PostgreSQL 14以降の`DETACH PARTITION ... CONCURRENTLY`は内部で**2つのトランザクション**を使います。

> During the first transaction, a SHARE UPDATE EXCLUSIVE lock is taken on both parent table and partition, and the partition is marked as undergoing detach; at that point, the transaction is committed and all other transactions using the partitioned table are waited for. Once all those transactions have completed, the second transaction acquires SHARE UPDATE EXCLUSIVE on the partitioned table and ACCESS EXCLUSIVE on the partition, and the detach process completes.

制約も知っておきます。**トランザクションブロック内では実行できず**、中断した場合は`FINALIZE`で完了させる必要があり、1つのパーティションテーブルで**同時に1つのパーティションだけ**がdetach待ちになれます。

```mermaid
sequenceDiagram
    participant OP as 運用バッチ
    participant P as 親テーブル
    participant C as 期限切れパーティション
    participant APP as アプリケーション
    OP->>P: ALTER TABLE DETACH PARTITION CONCURRENTLY
    Note over P,C: 1つ目のトランザクション・SHARE UPDATE EXCLUSIVE<br/>detach中として印を付ける
    APP->>P: SELECTとINSERTは継続可能
    Note over P: 既存トランザクションの終了を待つ
    Note over P,C: 2つ目のトランザクション・親はSUE・子はAEL
    OP->>C: 境界と同じCHECK制約が自動で付く
    Note over OP,C: バックアップ・COPYの後にDROP TABLE
```

### 4.4 DEFAULTパーティションは両刃の剣

`DEFAULT`パーティションは境界外の行を受け止め、「INSERTが失敗する障害」を防ぎます。pg_partmanも既定で作成します。ただし運用では3つの代償があります。

1. **新しいパーティションを付けるときDEFAULTを走査します。** 新しい範囲に入るべき行がDEFAULTに無いか確認する必要があり、DEFAULTに`ACCESS EXCLUSIVE`を取りながら全走査します。実際に行があれば`ATTACH`はエラーで失敗します。重なりが無いことを示す`CHECK`制約を先に付ければ走査を省略できます。
2. **`DETACH PARTITION ... CONCURRENTLY`自体が許されません。** ドキュメントに明記された制限です。`DEFAULT`がある構成では4.3の無停止分離が使えず、`ACCESS EXCLUSIVE`を取る通常の`DETACH`に戻るしかありません。
3. **DEFAULTに行が溜まると性能が崩れます。** 境界外データが増えるほどPruningは実質無力になり、パーティション追加のコストも膨らみます。

したがって実務の原則はこうです。**無停止分離が必要なら`DEFAULT`無しで運用し、`premake`を十分に取って境界外INSERTを構造的に起こさない。** どうしても`DEFAULT`を置くなら、`check_default()`のような監視で「DEFAULTが0行か」を毎日確認します。

## 5. pg_partman 5.x——自動化とアーカイブ

### 5.1 5.xは宣言的パーティショニング専用

`pg_partman`はパーティション作成と保持を自動化する拡張です。2026-12時点の最新は**5.5.1**、最小PostgreSQLは**14**です。5.xで重要な変更は2つです。

- **トリガーベースのパーティショニングを廃止。** すべて組み込みの宣言的パーティショニングで行います。`type`は宣言的方式の種類を指し、現在は**range**と（整数間隔が1のときの）**list**をサポートします。
- **関数名の変更。** `create_parent()`は5.4.0で`create_partition()`に置き換わりました（旧名は互換のため残存）。

```sql
SELECT partman.create_partition(
    p_parent_table          := 'public.event_log',
    p_control               := 'created_at',
    p_interval              := '1 day',
    p_premake               := 14,          -- 既定4（現在を含め最低5個を維持）
    p_default_table         := false,       -- 無停止DETACH CONCURRENTLYを使うなら
    p_automatic_maintenance := 'on'
);
```

`p_premake`は「現在のパーティションより何個先まで作っておくか」です。既定の4では日次で4日分の余裕しかないため、週末や連休を越えるには14以上が安全です。`run_maintenance()`を定期実行すれば、新しいパーティションの作成と保持ポリシーの適用がまとめて行われます。実行主体は`pg_cron`か、同梱のバックグラウンドワーカー（`pg_partman_bgw`）です。

> 5.5.0でバックグラウンドワーカーの既定ロールが`partman_maintainer`に変わりました。このロールが無い、または権限が足りないとワーカーは静かに失敗するため、アップグレード後は`pg_partman_bgw.role`と権限を先に確認します。

### 5.2 保持（retention）設定の3つの注意点

`retention`は`part_config`テーブル（または関数引数）にintervalで指定します。

```sql
UPDATE partman.part_config
   SET retention             = '90 days',
       retention_keep_table  = true,   -- 既定：DROPではなく分離
       automatic_maintenance = 'on'
 WHERE parent_table = 'public.event_log';
```

- **単位を必ず書きます。** 単位の無い数値は秒として解釈されるため、`90`と書くと90秒になり、ほぼ全パーティションが対象になります。
- **既定はDROPではなく分離です。** `retention_keep_table`の既定が`true`なので、テーブルはdetachされるだけで残ります。実際に破棄するなら`false`にするか、分離後に`DROP TABLE`を実行します。
- **別スキーマへ移せます。** `retention_schema`を指定すると削除の代わりにそのスキーマへ移動します。指定時は`retention_keep_table`は無視されます。

もう1点。**pg_partmanの保持処理は`DETACH PARTITION CONCURRENTLY`を使いません。** 拡張のドキュメントにそのオプションが無いため、保持バッチが動く瞬間に親へ`ACCESS EXCLUSIVE`が取られます。無停止が必須なら`automatic_maintenance = 'off'`にして、期限切れパーティションの分離だけを自分で`DETACH ... CONCURRENTLY`で実行するほうが安全です。

### 5.3 分離したパーティションは「捨てる前に保存する」

`retention_keep_table = true`の本当の目的はアーカイブです。分離されたテーブルは普通のテーブルなので、`COPY`、`pg_dump`、オブジェクトストレージへの書き出しツールをそのまま使えます。

```mermaid
flowchart TD
  A["run_maintenance()"] --> B{"新しいパーティションが<br/>必要か"}
  B -->|"必要"| C["先に作成<br/>premakeを維持"]
  B -->|"不要"| D{"保持期間を超えた<br/>パーティションがあるか"}
  D -->|"無い"| E["終了"]
  D -->|"ある"| F["DETACH<br/>retention_keep_table"]
  F --> G["COPY・pg_dump<br/>Parquet・S3へ"]
  G --> H["確認後にDROP TABLE"]
  F --> I["DEFAULTの監視<br/>check_default()"]
```

書き出しが終わってから`DROP TABLE`すれば、その時点でサービスからの参照は無いのでロックは問題になりません。逆に「分離と同時に削除」を望むなら`retention_keep_table = false`になり、その瞬間の`ACCESS EXCLUSIVE`を受け入れることになります。**保持期間を過ぎたデータを本当に捨ててよいか**は技術ではなくポリシーの問題なので、削除前にもう一度確認する段を置くのが良いでしょう。

## 6. 導入前チェックリスト

- **削除の単位** — 行単位の`DELETE`をパーティション単位の`DROP`・`DETACH`に変える。領域返却とVACUUM負荷が同時に消える。
- **制約** — すべての`PRIMARY KEY`・`UNIQUE`にパーティションキーを入れる。`id`に時刻を内蔵するUUIDv7・TSIDが最もすっきりする。
- **パーティション数** — プランナは数千個まで耐えるが、セッションメモリとロックは数に比例する。日次・月次で100〜300個を目標にする。
- **Pruning** — 条件は半開区間で書き、パーティションキーを関数で包まない。`timestamptz`と`timestamp`を混ぜない。
- **追加** — `CREATE TABLE ... PARTITION OF`ではなく`LIKE`＋`CHECK`＋`ATTACH PARTITION`で`SHARE UPDATE EXCLUSIVE`に抑える。
- **分離** — `DETACH PARTITION ... CONCURRENTLY`はトランザクションブロック外で、`DEFAULT`パーティションが無いときだけ動作する。
- **DEFAULT** — 障害防止と無停止分離は両立しにくい。`premake`を十分に取り、`DEFAULT`無しを既定として検討する。
- **自動化** — pg_partman 5.xの`create_partition()`・`run_maintenance()`・`retention`を使うが、単位の無い数値が秒になる点と、保持処理が`CONCURRENTLY`ではない点を覚えておく。

パーティショニングは「大きなテーブルを分割する作業」ではなく、**データの寿命をスキーマ構造として表すこと**です。保持ポリシーを1行の`DELETE`にしている間は、毎晩同じコストを払い続けます。パーティション境界を一度きちんと設計すれば、そのコストは`DROP TABLE`1行になります。あわせて読みたい記事：[PostgreSQL VACUUM・autovacuumチューニング](/ja/posts/postgresql-vacuum-autovacuum-tuning/)、[PostgreSQLインデックス実務設計](/ja/posts/postgresql-index-design/)、[無停止スキーママイグレーション](/ja/posts/zero-downtime-schema-migration/)、[Transactional Outboxパターン](/ja/posts/transactional-outbox-pattern/)、[PostgreSQL 19](/ja/posts/postgresql-19/)。
