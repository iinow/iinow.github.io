---
layout: post
title: "Transactional Outbox パターンの実務設計 — 二重書き込みから SKIP LOCKED ポーリング・Debezium CDC・パーティション整理まで"
summary: "注文はコミットされたのにイベントだけ消える二重書き込み問題を、DB 一箇所にだけ書くことで消す Transactional Outbox を、PostgreSQL のパーティションテーブル・部分インデックス・FOR UPDATE SKIP LOCKED によるポーリングリレー・Debezium 3.7.1.Final の EventRouter による CDC の二通りで設計します。同一アグリゲートの順序保証、ポイズンメッセージと DLQ、少なくとも 1 回の配信とコンシューマ側の冪等性、レプリケーションスロットの WAL 滞留とパーティション DROP による整理まで、運用目線でまとめました。"
image: /img/og/transactional-outbox-pattern-ja.png
image_alt: "Transactional Outbox パターンの実務設計 — 二重書き込みから SKIP LOCKED ポーリング・Debezium CDC・パーティション整理まで"
category: 開発
lang: ja
ref: transactional-outbox-pattern
permalink: /ja/posts/transactional-outbox-pattern/
---

<dl class="facts">
  <div><dt>ポーリング</dt><dd>200<small>件</small></dd></div>
  <div><dt>配信保証</dt><dd>少なくとも1回<small> at-least-once</small></dd></div>
  <div><dt>CDC 基準版</dt><dd>3.7.1<small>.Final</small></dd></div>
  <div><dt>整理</dt><dd>DROP<small> PARTITION</small></dd></div>
</dl>

## 二つのストアに一度に書こうとしたとき

注文 API を一つ考えます。注文を `orders` テーブルに入れ、同じ出来事が起きたことを Kafka にイベントとして流す必要があります。

```java
orderRepository.save(order);              // 1. DB にコミット
kafkaTemplate.send("order-created", ev);  // 2. ブローカーへ発行
```

この二行の間には必ず隙間があります。どちらが失敗するかで、違う種類の嘘が生まれます。

- **1 は成功、2 は失敗**: 注文はあるのにイベントがありません。在庫・配送・決済のサービスは、ログを漁って手で送り直すまでこの注文を知りません。
- **2 は成功、1 は失敗**: 存在しない注文の「作成されました」イベントが世に出ます。コンシューマは注文を引けずに失敗するか、さらに悪ければ自分で注文を作り始めます。

三つ目もあります。**両方成功して応答だけ失われた場合**です。クライアントが再試行するとイベントが二つ出ます。

これが二重書き込み（Dual Write）問題です。解決策として分散トランザクション（2PC）を思い浮かべますが、ブローカーが XA に対応していても、2PC はコミットの間ずっと参加者を掴み、コーディネータが落ちれば参加者はロックされたまま残ります。決済を数件処理するために入れるものではありません。

答えは発想を変えることです。**二箇所に書くのをやめ、一箇所だけに書きます。** 業務データと「このイベントを送る必要がある」という事実を **同じローカルトランザクション**に入れ、ブローカーへの発行はコミット後に別プロセスが担います。原子性は DB が保証し、発行の失敗は再試行で吸収します。

```mermaid
flowchart LR
  subgraph DW["二重書き込み · 二つのストア"]
    A1["DB へコミット成功"] --> A2["ブローカーへ発行"]
    A2 -. "発行失敗" .-> A3["イベント喪失<br/>注文だけ残る"]
    A4["ブローカーへ発行成功"] --> A5["DB へコミット"]
    A5 -. "コミット失敗" .-> A6["幽霊イベント<br/>注文は無い"]
  end
  subgraph OB["Outbox · 一つのストア"]
    B1["業務データの変更"] --> B2["同じトランザクションで outbox INSERT"]
    B2 --> B3["コミット（原子的）"]
    B3 --> B4["リレーがコミット後に発行"]
    B4 --> B5["少なくとも1回の配信 + 再試行"]
  end
```

この記事ではその「別プロセス」を二通りに設計します。アプリ内で動く **ポーリングリレー** と、WAL を読む **Debezium CDC** です。テーブルの形からして違い、順序保証の得かたも違います。最後にどちらを選ぶかを整理します。

## 1. テーブル設計 — パーティションと部分インデックス

Outbox テーブルは **キュー**です。毎秒数百件が入り、保持期間を過ぎたものは丸ごと消える必要があります。PostgreSQL でこの二つを同時に満たす構造がパーティションテーブルです。

```sql
CREATE TABLE outbox (
    id             uuid        NOT NULL,
    aggregate_type text        NOT NULL,   -- order, payment, shipment
    aggregate_id   text        NOT NULL,   -- 順序の単位
    event_type     text        NOT NULL,   -- OrderCreated, OrderCancelled
    payload        jsonb       NOT NULL,
    headers        jsonb       NOT NULL DEFAULT '{}'::jsonb,
    created_at     timestamptz NOT NULL DEFAULT now(),
    available_at   timestamptz NOT NULL DEFAULT now(),   -- バックオフ後の再試行時刻
    attempts       smallint    NOT NULL DEFAULT 0,
    locked_until   timestamptz,                          -- リレーが持つリース
    delivered_at   timestamptz,
    last_error     text,
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

-- 週単位のパーティション。古いものは DROP で丸ごと消す
CREATE TABLE outbox_2026w48 PARTITION OF outbox
    FOR VALUES FROM ('2026-11-23') TO ('2026-11-30');

-- 未配信の行だけを持つ部分インデックス
CREATE INDEX outbox_pending_idx ON outbox (created_at)
    WHERE delivered_at IS NULL;

-- 同一アグリゲートの順序を守るための検索用
CREATE INDEX outbox_aggregate_idx ON outbox (aggregate_id, created_at)
    WHERE delivered_at IS NULL;
```

設計で押さえる点は五つです。

**`PRIMARY KEY` に `created_at` が入る理由。** PostgreSQL はパーティションテーブルの一意制約にパーティションキーの包含を要求します。`PRIMARY KEY (id)` だけでは `there is no unique constraint matching given keys for referenced table` で失敗します。よって PK は `(id, created_at)` で、リレーも行を指すときに両方を使います。`id` は UUID v7 のような時刻順の値にするとインデックスの局所性が良くなります。

**部分インデックスが性能の核。** Outbox の行はほとんどが「配信済み」です。全体インデックスはその死んだ行まで抱えて大きくなり、バッチ検索はその中の生きた 0.01% を探し回ります。`WHERE delivered_at IS NULL` をインデックス定義に入れると、サイズは **現在の滞留量**に比例します。定常状態では数 MB に収まり、障害で詰まり始めたときにだけ大きくなります。

**`DELETE` ではなく `DROP TABLE`。** 配信済みの行を `DELETE` で消すと死んだタプルが溜まり、`VACUUM` が追いかけることになります。毎秒数百件なら vacuum は永遠に追いつきません。パーティションを `DROP` すればファイルが消えるだけで、タプル整理は不要です。保持期間（例えば7日）を過ぎたパーティションを落とすジョブ一本で整理は終わります。

**`locked_until` はリース。** バッチを掴んだリレーが発行中に落ちると、その行は永久に掴まれたまま残ります。`locked_until` を過ぎた行は別のリレーが取り直せるようにします。

**`available_at` はバックオフ。** 失敗した行を即座に取り直すと、ポイズンメッセージ一つがバッチ全体を失敗させ続けます。次の試行時刻を行に書き、それまでは飛ばします。

> パーティションを使うということは、**検索クエリに `created_at` の条件が必要**ということでもあります。パーティションプルーニングが効かないと、毎回すべてのパーティションを走査します。バッチ検索には `delivered_at IS NULL AND created_at >= now() - interval '7 days'` のように範囲を明示してください。

## 2. リレー 1 — ポーリングと `FOR UPDATE SKIP LOCKED`

最も手数が少ない方式です。アプリ内にスケジューラを一つ置き、短いトランザクションでバッチを掴んで発行します。

鍵は **`SKIP LOCKED`** です。単なる `FOR UPDATE` だと、二台目のリレーは一台目がロックした行で **待機**します。200件のバッチを処理している間、他のインスタンスは何もできず、台数を増やすほど待ち時間が増えるだけです。`SKIP LOCKED` はロックされた行を飛ばして次の行から取ります。この一語で、複数のリレーが競合せずに同じテーブルを分け合う構造が完成します。

```sql
WITH batch AS (
    SELECT id, created_at
      FROM outbox
     WHERE delivered_at IS NULL
       AND available_at <= now()
       AND (locked_until IS NULL OR locked_until < now())
       AND created_at >= now() - interval '7 days'
     ORDER BY created_at
     LIMIT 200
       FOR UPDATE SKIP LOCKED
)
UPDATE outbox o
   SET locked_until = now() + interval '60 seconds',
       attempts     = o.attempts + 1
  FROM batch b
 WHERE o.id = b.id AND o.created_at = b.created_at
RETURNING o.id, o.created_at, o.aggregate_type, o.aggregate_id,
          o.event_type, o.payload, o.headers, o.attempts;
```

一文で「確保・リース付与・試行回数の加算」を終えます。これがコミットされると行のロックは解け、他のリレーは `locked_until` のおかげでその行を飛ばします。

発行とマーキングはトランザクションの外で行います。**トランザクション内で発行してはいけません** — ブローカーにイベントが出た後に DB がロールバックすると、幽霊イベントが生まれます。消したかった問題がそのまま戻ってきます。

```java
@Component
public class OutboxPoller {

    private static final int BATCH = 200;
    private static final int MAX_ATTEMPTS = 10;

    private final JdbcClient jdbc;
    private final KafkaTemplate<String, String> kafka;

    @Scheduled(fixedDelayString = "${outbox.poll-interval:500}")
    public void poll() {
        var rows = jdbc.sql("""
                WITH batch AS (
                    SELECT id, created_at
                      FROM outbox
                     WHERE delivered_at IS NULL
                       AND available_at <= now()
                       AND (locked_until IS NULL OR locked_until < now())
                       AND created_at >= now() - interval '7 days'
                     ORDER BY aggregate_id, created_at
                     LIMIT :limit
                       FOR UPDATE SKIP LOCKED
                )
                UPDATE outbox o
                   SET locked_until = now() + interval '60 seconds',
                       attempts     = o.attempts + 1
                  FROM batch b
                 WHERE o.id = b.id AND o.created_at = b.created_at
                RETURNING o.id, o.created_at, o.aggregate_type, o.aggregate_id,
                          o.event_type, o.payload::text AS payload, o.headers::text AS headers,
                          o.attempts
                """)
            .param("limit", BATCH)
            .query(OutboxRow.class)
            .list();

        String currentAggregate = null;
        for (OutboxRow row : rows) {
            // 同じアグリゲートの前のイベントが失敗したら、後ろは出さない
            if (row.aggregateId().equals(currentAggregate)) break;

            try {
                var record = new ProducerRecord<>(
                        "outbox.event." + row.aggregateType(),
                        row.aggregateId(),                       // パーティションキー = 順序の単位
                        row.payload());
                record.headers().add("id", row.id().toString().getBytes(StandardCharsets.UTF_8));
                record.headers().add("type", row.eventType().getBytes(StandardCharsets.UTF_8));
                kafka.send(record).get(5, TimeUnit.SECONDS);      // acks=all の確認まで待つ

                jdbc.sql("UPDATE outbox SET delivered_at = now(), last_error = NULL " +
                         "WHERE id = :id AND created_at = :createdAt")
                    .param("id", row.id()).param("createdAt", row.createdAt())
                    .update();
            } catch (Exception e) {
                backoffOrPark(row, e);
                currentAggregate = row.aggregateId();             // このアグリゲートはここで止める
            }
        }
    }

    private void backoffOrPark(OutboxRow row, Exception e) {
        if (row.attempts() >= MAX_ATTEMPTS) {
            jdbc.sql("""
                    UPDATE outbox
                       SET delivered_at = NULL, locked_until = NULL,
                           last_error = :err, available_at = 'infinity'
                     WHERE id = :id AND created_at = :createdAt
                    """)
                .param("err", abbreviate(e)).param("id", row.id()).param("createdAt", row.createdAt())
                .update();
            return;
        }
        jdbc.sql("""
                UPDATE outbox
                   SET locked_until = NULL,
                       available_at = now() + (interval '1 second' * power(2, attempts))
                                      + (random() * interval '1 second'),
                       last_error = :err
                 WHERE id = :id AND created_at = :createdAt
                """)
            .param("err", abbreviate(e)).param("id", row.id()).param("createdAt", row.createdAt())
            .update();
    }
}
```

全体の流れはこうなります。

```mermaid
sequenceDiagram
  autonumber
  participant R as リレーインスタンス
  participant P as PostgreSQL
  participant K as Kafka
  R->>P: バッチ確保（FOR UPDATE SKIP LOCKED）
  P-->>R: 200件 + locked_until 60秒、コミット
  loop バッチの各イベント
    R->>K: produce（key は aggregate_id）
    K-->>R: acks all の確認
    R->>P: UPDATE outbox SET delivered_at = now()
  end
  Note over R,P: ack とマーキングの間に落ちると次の周期で同じイベントがまた出る
  Note over R,K: だから Outbox は少なくとも1回の配信になる
```

順序を逆にして「先にマーキング、後で発行」にすると、反対の不具合になります。発行前に落ちると **イベントが永久に消えます**。Outbox が防ぎたかった失敗そのものです。だから順序は必ず **発行・確認・マーキング** で、その代償が重複です。重複はコンシューマで消せます（後述）が、喪失は消せません。

### 同一アグリゲートの順序

`ORDER BY aggregate_id, created_at` と `break` の組み合わせが、順序を守る最も安い方法です。バッチがアグリゲートごとに整列しているので、あるアグリゲートのイベントが失敗した瞬間、その後ろは今回送らず次の周期に回します。失敗したイベントがバックオフで待つ間に、後ろのイベントが追い越すことはありません。

ここに罠があります。**`created_at` はトランザクション開始時刻（`now()`）**だという点です。トランザクション A が 10:00:00 に始まり 10:00:05 にコミット、B が 10:00:01 に始まり 10:00:02 にコミットすると、B のイベントが DB には先に反映されたのに `created_at` は A のほうが早い。同じアグリゲートを二つのトランザクションが同時に触ると、ポーリングは順序を **逆に** 出すことがあります。

現実的な対処は三つです。

1. **アグリゲート単位の直列化**: 同じ注文への変更を一度に一トランザクションで処理します（悲観ロック、またはキーで分けたキュー）。順序問題を根源から消します。
2. **バージョンフィールド**: `payload` に `aggregate_version` を入れ、コンシューマが「今より古いイベント」を捨てます。順序が入れ替わっても最終状態は正しくなります。
3. **バケット分割**: `hashtext(aggregate_id) % N = worker_idx` でアグリゲートを N 台のリレーに固定します。各インスタンスが自分のバケットだけを処理するので、同じアグリゲートが二台から同時に出ることはありません。台数を変えるときにバケットの再配置が必要なのが代償です。

```sql
-- 3台中1番が担当するアグリゲートだけを選ぶ
AND hashtext(aggregate_id) % 3 = 1
```

## 3. ポイズンメッセージと DLQ

失敗は二種類に分けます。**一時的な失敗**（ブローカーのリーダー選出、タイムアウト）は再試行で解けます。**恒久的な失敗**（ブローカーの `max.message.bytes` を超えるレコード、シリアライズ誤り）は何度試しても同じ結果です。この区別がないと、ポイズンメッセージ一つがリレーを永久に掴みます。

- `attempts` を行に持ち、試行ごとに増やします。
- 失敗時は `available_at` を指数バックオフで先に送ります（上のコードでは `2^attempts` 秒 + ジッター）。
- 上限（例えば10回）を超えたら **`available_at = 'infinity'`** で隔離し、アラートを上げます。通常のバッチ検索からは永久に外れ、原因を直した人が `available_at = now()` に戻せば再び流れます。

別の DLQ テーブルを置くチームも多いです。利点は隔離されたメッセージを一覧で見て一件ずつ再投入できること、欠点はテーブルが二つになりトランザクション境界が一つ増えることです。まずは **同じテーブルの `available_at = 'infinity'`** で始め、手動再処理が日常になったらテーブルを分ける順序をおすすめします。

メッセージの一生は状態図一つにまとまります。

```mermaid
stateDiagram-v2
  state "待機" as PENDING
  state "発行中" as CLAIMED
  state "配信済み" as DELIVERED
  state "再試行待ち" as BACKOFF
  state "隔離 (DLQ)" as DEAD
  [*] --> PENDING: 業務トランザクションと同じコミット
  PENDING --> CLAIMED: SKIP LOCKED でバッチ確保
  CLAIMED --> DELIVERED: ブローカーの確認 + delivered_at
  CLAIMED --> BACKOFF: 発行失敗
  BACKOFF --> CLAIMED: available_at に到達
  BACKOFF --> DEAD: attempts が上限超過
  DEAD --> PENDING: 原因修正後に手動で再投入
  DELIVERED --> [*]: 保持期間の経過後にパーティション DROP
```

## 4. リレー 2 — Debezium CDC の EventRouter

ポーリングは単純ですが **テーブルを走査し続ける**代償があります。トラフィックが少ないときは周期ぶん遅れ、多いときはバッチ `UPDATE` がインデックスに負荷をかけます。その負荷を DB の外へ移すのが CDC です。PostgreSQL が WAL に書いた変更を Debezium が読み、Kafka へ流します。リレーのコードも、`delivered_at` のマーキングも、`UPDATE` も要りません。

DB 側の準備は三つです。

```sql
-- 1. 論理デコードを有効化（再起動が必要）
ALTER SYSTEM SET wal_level = 'logical';
-- postgresql.conf の max_replication_slots と max_wal_senders にも余裕を

-- 2. outbox テーブルを発行対象に登録
CREATE PUBLICATION iinow_outbox_pub FOR TABLE outbox;

-- 3. Debezium ロールにレプリケーション権限と読み取り権限
ALTER ROLE debezium WITH REPLICATION;
GRANT SELECT ON outbox TO debezium;
```

Outbox テーブルは EventRouter が期待する既定のカラム名を使います。名前が違えば SMT オプションで対応できますが、最初は既定に従うほうがドキュメントとサンプルをそのまま使えて楽です。

```sql
CREATE TABLE outbox (
    id            uuid         NOT NULL,
    aggregatetype varchar(255) NOT NULL,   -- トピック名の断片
    aggregateid   varchar(255) NOT NULL,   -- メッセージキー = パーティションキー
    type          varchar(255) NOT NULL,   -- イベント種別
    payload       jsonb,
    created_at    timestamptz  NOT NULL DEFAULT now()
) PARTITION BY RANGE (created_at);
```

コネクタ設定はこうなります。

```properties
connector.class=io.debezium.connector.postgresql.PostgresConnector
plugin.name=pgoutput
slot.name=iinow_outbox
publication.name=iinow_outbox_pub
table.include.list=public.outbox

# outbox テーブルにだけ変換を適用する
transforms=outbox
transforms.outbox.type=io.debezium.transforms.outbox.EventRouter
transforms.outbox.route.by.field=aggregatetype
transforms.outbox.route.topic.replacement=outbox.event.${routedByValue}
transforms.outbox.table.expand.json.payload=true

# レプリケーションスロットが WAL を掴み続けないように
heartbeat.interval.ms=30000
heartbeat.action.query=SELECT pg_logical_emit_message(false, 'outbox_heartbeat', now()::varchar)
```

読み解くとこうです。`aggregatetype` が `order` の行は `outbox.event.order` トピックへ、`payment` は `outbox.event.payment` へ行きます（`route.topic.replacement` の `${routedByValue}` が `route.by.field` の値で置き換わります）。`aggregateid` は **Kafka のメッセージキー**になり、キーが同じなら同じパーティションに入るので同じ注文のイベント順序が保たれます。`id` はメッセージヘッダに入り、コンシューマの重複排除キーになります。`table.expand.json.payload=false`（既定）では `payload` が JSON **文字列としてエスケープ**されて出るので、コンシューマがもう一度パースする必要があります。`true` にすると本物の JSON オブジェクトが出ます。

```mermaid
sequenceDiagram
  autonumber
  participant A as 注文サービス
  participant P as PostgreSQL
  participant D as Debezium コネクタ
  participant K as Kafka
  participant C as コンシューマ
  A->>P: BEGIN
  A->>P: INSERT orders
  A->>P: INSERT outbox (aggregatetype=order)
  A->>P: COMMIT
  P-->>D: WAL ストリーム（pgoutput）
  D->>D: EventRouter SMT で変換
  D->>K: outbox.event.order（key は aggregateid）
  K-->>C: パーティション順に配信
```

ここでポーリング設計と分かれるのが **整理** です。EventRouter は `DELETE` イベントを自動で除外し、`UPDATE` は既定設定では警告だけ出して無視します（`table.op.invalid.behavior`）。Outbox テーブルは **追記だけのキュー**という前提です。したがって `delivered_at` を書いて消す形とは合いません。整理はやはり **パーティション `DROP`** です。DDL は行イベントを作らないので、CDC 経路には何も流れません。

## 5. どちらを選ぶか

| | ポーリング + `SKIP LOCKED` | Debezium CDC + EventRouter |
|---|---|---|
| 遅延 | ポーリング周期（通常 200ms〜2s） | 数十〜数百 ms（WAL ストリーミング） |
| DB 負荷 | 定期的なインデックス走査 + バッチ `UPDATE` | WAL デコード + スロット保持 |
| 追加インフラ | なし（アプリ内スケジューラ） | Kafka Connect または Debezium Server、Kafka |
| 順序保証 | 自分で設計（整列・break・バケット） | WAL のコミット順 + `aggregateid` キー |
| 障害復旧 | `attempts`・バックオフ・隔離を自作 | コネクタのオフセット、再起動時の再送 |
| 整理 | `delivered_at` + パーティション `DROP` | パーティション `DROP`（`DELETE` は自動除外） |
| テーブル形状 | 自由（マーキング列を追加） | EventRouter の既定カラム名が無難 |
| 導入の難しさ | 低い | 中〜高 |
| 向く状況 | サービス1〜2個、Kafka 運用者がいない | Kafka と Connect が既にあり、コンシューマが多い |

私の判断です。**最初はポーリングで始めてください。** 100行ほどで書け、失敗モードがすべて自分のテーブルに見えます。周期による遅延が実際に問題になったとき、`UPDATE` の負荷を計測できたとき、コンシューマのチームが増えてトピック契約を中央管理する必要が出たときに CDC へ移れば十分です。テーブルをパーティションにしておけば、移行は **カラム名とマーキング列の整理** 一回で済みます。

逆方向も同じくらい妥当です。Kafka Connect が既に動いていてスロットを管理する人がいるなら、ポーリングリレーを新しく書く理由はありません。

## 6. 少なくとも 1 回の配信と、コンシューマの担当分

Outbox が保証するのは **少なくとも 1 回（at-least-once）** で、ちょうど 1 回ではありません。

- ポーリング: 発行成功と `delivered_at` の書き込みの間に落ちれば、そのイベントはまた出ます。
- CDC: コンシューマがオフセットをコミットする前に落ちれば、コネクタは同じ WAL 位置から読み直します。

だから **コンシューマが重複に耐える**必要があります。標準的な形は「処理の記録を同じトランザクションに残す」ことです。

```sql
CREATE TABLE consumed_event (
    consumer    text        NOT NULL,   -- サービス・ハンドラ名
    event_id    uuid        NOT NULL,
    consumed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (consumer, event_id)
);

-- 処理と記録を一つのトランザクションで
INSERT INTO consumed_event (consumer, event_id) VALUES ('shipping', :eventId)
ON CONFLICT (consumer, event_id) DO NOTHING;
-- 0行なら処理済みなので、コミットしてオフセットだけ進める
```

これをインボックス（Inbox）パターンと呼びます。`consumed_event` も無限に増えるので、outbox と同じく保持期間とパーティションで整理します。期間は **「そのイベントが再び来うる最大時間」** より長くします。CDC の再処理窓とブローカーの保持期間の長いほうが基準です。

HTTP リクエスト単位の重複は別の問題で、[API 冪等キーの実務設計](/ja/posts/idempotency-key-design/) で扱いました。Outbox が解くのは **コミットと発行の間の隙間**、冪等キーが解くのは **クライアントの再試行** です。同じ言葉ですが層が違います。

## 7. 運用指標 — 件数より年齢を見る

ダッシュボードに「未送信件数」を載せると判断が難しくなります。トラフィックが増えれば正常時でも1万件、静かなら障害時でも3件です。見るべきは **年齢** です。

```sql
-- 1. 最も古い未配信行の年齢（秒）。これがアラート基準
SELECT coalesce(max(extract(epoch FROM now() - created_at)), 0) AS oldest_seconds
  FROM outbox
 WHERE delivered_at IS NULL
   AND available_at <> 'infinity';

-- 2. 隔離された（ポイズン）行数
SELECT count(*) AS poisoned
  FROM outbox
 WHERE available_at = 'infinity';
```

- **`oldest_seconds`**: 60秒超で警告、300秒超で重大。「データが流れているか」への直接の答えです。件数は処理量、年齢は健康状態です。
- **`poisoned`**: 0 でなければ人が見る必要があります。1件でも即アラート。
- **`attempts` の分布**: 再試行が増えていれば、ブローカーかスキーマに問題があります。

同じ原則は CDC 側にも当てはまります。コネクタが生きているかは「メッセージが出ているか」では分かりません（静かなテーブルでは正常でも出ません）。分かるのは **レプリケーションスロットが WAL をどれだけ掴んでいるか** です。

```sql
SELECT slot_name, active, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal,
       pg_size_pretty(safe_wal_size) AS headroom,
       now() - inactive_since        AS idle_for
  FROM pg_replication_slots
 WHERE slot_name = 'iinow_outbox';
```

`wal_status` は `reserved` → `extended` → `unreserved` → `lost` と進み、`unreserved` に入ると次のチェックポイントでスロットが無効化され得ます。`lost` になればその間の変更は **読めません**。再同期が必要です。

ここで既定値を必ず確認してください。**`max_slot_wal_keep_size` の既定値は `-1`、つまり無制限です。** コネクタが止まったまま放置されると、スロットが WAL を掴み続けてディスクが埋まります。値を決めておけば（例えば `16GB`）、超えた瞬間にスロットが無効化され、**レプリケーションは止まる代わりにディスクが生き残ります**。どちらが良いかはサービス次第ですが、決めずに置くのは選択ではありません。`safe_wal_size` は `-1` のとき `NULL` で出ます。その `NULL` が「あとどれだけ余裕があるか分からない」という意味だと覚えておいてください。

PostgreSQL 18 からは **`idle_replication_slot_timeout`** でこの状況を自動整理できます。0（既定）で無効、値を与えるとその時間以上使われていないスロットを次のチェックポイントで無効化します。コネクタが長く落ちているときにディスクを守る安全装置です。

## 8. チェックリスト

- [ ] 業務データと outbox 行が **同じトランザクション**に入っているか（`@Transactional` 一つで囲まれているか）
- [ ] 発行をトランザクションの **外** で行っているか（コミット後に発行）
- [ ] `PRIMARY KEY` にパーティションキー（`created_at`）が含まれているか
- [ ] 未送信の検索が **部分インデックス** を使うか（`EXPLAIN` で確認）
- [ ] `SKIP LOCKED` を使っているか。リース（`locked_until`）の期限切れを取り戻す経路があるか
- [ ] 順序: 同じアグリゲートが二つのリレーから同時に出ないか。出うるなら `aggregate_version` でコンシューマが守るか
- [ ] 失敗にバックオフがあり、上限超過時の隔離とアラートがあるか
- [ ] コンシューマが `event_id` で重複を排除するか。その記録も整理されるか
- [ ] 保持整理が `DELETE` ではなく **パーティション `DROP`** か
- [ ] アラートが **未送信件数** ではなく **最も古い未送信行の年齢** か
- [ ] CDC ならスロットの `wal_status`・`retained_wal` の監視と `max_slot_wal_keep_size` の設定があるか

Outbox パターンは新しいインフラではなく、**テーブル一つと順序一つ** についての約束です。業務データとイベントを同じコミットに入れ、発行はコミットの後ろへ回し、重複はコンシューマが消す。この三行が守られれば、イベント喪失も幽霊イベントも消えます。どれか一つを「後でやろう」と先送りすると、その先送りした場所から静かにデータがずれ始めます。
