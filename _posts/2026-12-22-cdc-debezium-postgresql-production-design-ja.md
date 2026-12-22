---
layout: post
title: "CDC・Debezium 3.8 と PostgreSQL 論理レプリケーション実践設計 — WAL 増大防止・フェイルオーバー・Outbox"
summary: "Debezium 3.8.0.Final と PostgreSQL 15〜19 を基準に、論理デコーディングの仕組み、WAL 増大の三重防御、フェイルオーバースロットと pg_upgrade、Outbox EventRouter の実践設定と落とし穴を整理します。"
image: /img/og/cdc-debezium-postgresql-production-design-ja.png
image_alt: "CDC・Debezium 3.8 と PostgreSQL 論理レプリケーション実践設計 — WAL 増大防止・フェイルオーバー・Outbox"
category: 開発
lang: ja
ref: cdc-debezium-postgresql-production-design
permalink: /ja/posts/cdc-debezium-postgresql-production-design/
---

<dl class="facts">
  <div><dt>Debezium</dt><dd class="long">3.8.0</dd></div>
  <div><dt>対応バージョン</dt><dd class="long">PG 15–19</dd></div>
  <div><dt>アイドル上限</dt><dd class="long">PG 18+</dd></div>
  <div><dt>出力プラグイン</dt><dd class="long">pgoutput</dd></div>
</dl>

CDC（Change Data Capture）は、データベースがすでに書いているログを読み取り、変更イベントとして流し出す仕組みです。PostgreSQL では WAL（Write-Ahead Log）を**論理デコーディング（logical decoding）**で解きほぐし、その結果を Kafka などのブローカーへ送ります。Debezium の PostgreSQL コネクターはこの層の上で動き、**2026 年 12 月 17 日に Debezium 3.8.0.Final** が GA になりました。PostgreSQL 19 と SQL Server 2025 をサポートし、PostgreSQL コネクターにはシャットダウン中にレプリケーションストリームを掃き出すオプションと `pgoutput` の文字列デコーディング最適化が入りました。

運用で CDC を難しくするのは「変更を捕らえて Kafka へ送る」本体よりも、**その周りの失敗モード**です。スロットを作った後にコネクターが止まると WAL が無限に積み上がってプライマリのディスクが埋まり、逆にスロットが無効化されれば再スナップショットが必要になります。プライマリを切り替えれば論理スロットは消え、古い outbox テーブルを再スナップショットすればすでに送ったイベントがまた流れます。この記事は **Debezium 3.8.0.Final と PostgreSQL 15〜19** を前提に、CDC を本番に載せる前に決めておくべきことをコードと SQL で整理します。

1. CDC アーキテクチャと論理レプリケーションの原理 — WAL、スロット、パブリケーション、スナップショット
2. Debezium 3.8.0.Final の主な変更と PostgreSQL 15〜19 の互換性
3. WAL 増大の原因と三重防御 — `max_slot_wal_keep_size`・`idle_replication_slot_timeout`・`heartbeat.action.query`
4. Failover Slots と無停止に近い `pg_upgrade`、スナップショット戦略
5. Outbox EventRouter SMT の実践設定とよくある落とし穴
6. 運用モニタリング SQL、障害対応ランブック、デプロイ前チェックリスト

## 1. CDC アーキテクチャと論理レプリケーションの原理

### 1.1 WAL を読む CDC の三つの部品

PostgreSQL の変更はすべて、テーブルページを上書きする前に **WAL** へ先に書かれます。論理デコーディングはこの物理ログを読み、「どのテーブルのどの行がどう変わったか」という論理メッセージへ変換する機能で、三つの部品が必要です。

- **出力プラグイン（output plugin）**: WAL レコードを消費者が読める形式に変えます。PostgreSQL が標準で備えるのが `pgoutput` で、PostgreSQL 自身の論理レプリケーションもこれを使います。Debezium は `pgoutput` とコミュニティ管理の `decoderbufs` に対応しており、`plugin.name` の**既定値は `decoderbufs`** なので、`pgoutput` を使うときは必ず明示します。
- **レプリケーションスロット（replication slot）**: デコーディングの開始位置と未消費の WAL 位置を覚える永続オブジェクトです。スロットが生きている間、PostgreSQL はその位置より前の WAL と、デコーディングに必要なシステムカタログの行を消しません。スロット名はクラスター全体で一意で、同時に一つの消費者だけが読み出せます。
- **パブリケーション（publication）**: `pgoutput` に「どのテーブルの変更を流すか」を伝えるオブジェクトです。`CREATE PUBLICATION cdc_pub FOR TABLE public.orders, public.order_items;` のようにテーブルを列挙するか、`FOR ALL TABLES` で全体を含めます。パブリケーションが `FOR ALL TABLES` なのにコネクターの `table.include.list` が小さいと、スロットは依然として全テーブルの変更をデコードします。フィルターをコネクター任せにせず、パブリケーションにも反映するのが安全です。

ここに `REPLICA IDENTITY` も関わります。`UPDATE` と `DELETE` イベントの `before` は主キー、または `REPLICA IDENTITY` で指定した列から作られます。主キーのないテーブルは `REPLICA IDENTITY FULL` を使うか、CDC の対象から外すのが無難です。主キーのないテーブルへの `FULL` は WAL を大きく膨らませます。

```mermaid
flowchart TD
  A["アプリのトランザクション<br/>INSERT · UPDATE · DELETE"] --> B["PostgreSQL WAL<br/>wal_level = logical"]
  B --> C["論理デコーディング pgoutput<br/>パブリケーションで絞り込み"]
  C --> D["レプリケーションスロット<br/>restart_lsn<br/>confirmed_flush_lsn"]
  D --> E["Debezium コネクター<br/>スナップショット · オフセット<br/>スキーマ履歴"]
  E --> F["Kafka トピック<br/>topic.prefix.schema.table"]
  F --> G["ダウンストリーム消費者<br/>インボックスで重複排除"]
```

### 1.2 スロットが覚える二つの LSN と、少なくとも一度の配信

`pg_replication_slots` で最初に見るべき列は二つの LSN です。

| 列 | 意味 | 運用での読み方 |
|---|---|---|
| `restart_lsn` | このスロットのために PostgreSQL が**まだ消せない最も古い WAL** の位置 | `pg_current_wal_lsn()` との差が、スロットが抱えている WAL の量 |
| `confirmed_flush_lsn` | 消費者が**ここまで受け取ったと確認した**位置 | `restart_lsn` と離れていれば、デコーディング・再送が進行中か `restart_lsn` の整理が遅れている |
| `active` / `inactive_since` | いまストリーミング中か、いつからアイドルか | `active=false` が長く続けば、コネクターの障害・停止、または放置されたスロット |
| `wal_status` | `reserved`、`extended`、`unreserved`、`lost` | `unreserved` は次のチェックポイントで WAL が消える可能性の警告、`lost` は使用不可 |
| `safe_wal_size` | `lost` にならずにまだ書ける WAL のバイト数 | `max_slot_wal_keep_size` が `-1` か、スロットが `lost` なら `NULL` |

重要な性質が一つあります。**スロットの現在位置はチェックポイントでしかディスクに記録されません。** そのためサーバーがクラッシュするとスロットは直前のチェックポイント位置に戻り得て、その間の変更が再送されます。さらに Kafka Connect のオフセットコミットと WAL ストリーミングの間のずれが加わるので、Debezium の CDC は**少なくとも一度（at-least-once）**の配信です。重複は正常であり、消費者がイベントの `id` や業務キーで冪等処理を行う必要があります。消費側のインボックスパターンとリトライ・DLQ 設計は [Transactional Outbox パターン実践設計](/ja/posts/transactional-outbox-pattern/) と [Kafka コンシューマーのリトライと DLQ 実践設計](/ja/posts/kafka-consumer-retry-dlq-design/) で扱いました。

### 1.3 本番前に決める PostgreSQL の設定と権限

`wal_level` はサーバー起動時にしか変わらず（再起動が必要）、センダー数とスロット数は余裕を持たせます。**PostgreSQL 19 には例外**があります。`wal_level=replica` でも論理スロットが一つ存在すれば、サーバーは `effective_wal_level` を自動的に `logical` へ上げ、最後の論理スロットが削除・無効化されると `replica` へ戻します。そのときスタンバイに同期された論理スロットが無効化されることがあるため、スタンバイを運用するクラスターならプライマリに `wal_level=logical` を明示するほうが安全です。

```sql
-- postgresql.conf（wal_level の変更は再起動が必要、他は reload で反映）
wal_level = logical
max_wal_senders = 20          -- スタンバイ + コネクター + 再接続の余裕
max_replication_slots = 20    -- 物理スロット + 論理スロット + 入れ替えの余裕
max_slot_wal_keep_size = '20GB'      -- スロットが保持できる WAL の上限（超過で無効化）
idle_replication_slot_timeout = '3d' -- PostgreSQL 18+、アイドルスロットの時間上限（超過で無効化）
```

```sql
-- 専用のレプリケーションロール：アプリケーションアカウントと分ける
CREATE ROLE debezium LOGIN PASSWORD :'debezium_password';
ALTER ROLE debezium WITH REPLICATION;
GRANT USAGE ON SCHEMA public TO debezium;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO debezium;
GRANT EXECUTE ON FUNCTION pg_logical_emit_message(boolean, text, text) TO debezium;

-- パブリケーションは事前に作る（コネクターに superuser を要求しないため）
CREATE PUBLICATION cdc_pub FOR TABLE public.orders, public.order_items, public.outbox;
```

`pg_logical_emit_message` は既定で `PUBLIC` に実行権限がありますが、権限を剥がすハードニングをしたクラスターでは上の `GRANT EXECUTE` が必要です。コネクターにパブリケーションを作らせると `pgoutput` では `CREATE` 権限か superuser が必要になるので、本番ではパブリケーションを事前に作り、`publication.autocreate.mode=disabled` で設定ミスを起動時に気づかせるほうが良いでしょう。

### 1.4 スナップショットと WAL ストリーミングの境界

コネクターは初回起動時に `REPEATABLE READ` 水準の一貫した時点でテーブルを読み、**スナップショット**イベント（`op=r`）を出して、その時点の LSN から WAL ストリーミングを継ぎ足します。スナップショットが途中で失敗するとオフセットに完了が記録されないため、再起動時にスナップショットを最初からやり直します。大きなテーブルでは、スナップショットが最後まで終わるか、その間に WAL がどれだけ積み上がるか（1.2 の LSN の差）を必ず見ておきます。スナップショットモードの選択と落とし穴は 4.3 で整理します。

## 2. Debezium 3.8.0.Final の主な変更と PostgreSQL 15〜19 の互換性

### 2.1 基準線：3.8.0.Final（2026-12-17）

2026 年 12 月 22 日時点で確認した Debezium 3.8 のテストマトリクスは次のとおりです。

| 構成要素 | 3.8.0.Final の基準 | メモ |
|---|---|---|
| Java | 17+（コネクター）、21+（Server・Operator・Outbox・Quarkus 拡張） | AI 判定 SMT などの一部機能は 21+ |
| Kafka Connect | 3.1 以上 | |
| PostgreSQL | **15, 16, 17, 18, 19** | PostgreSQL 14 は 2026-11-12 の上流 EOL でマトリクスから除外（dbz#3178） |
| 出力プラグイン | `pgoutput`、`decoderbufs` | `pgoutput` は PostgreSQL 内蔵 |
| PostgreSQL JDBC | `42.7.15` | セキュリティリリース |

今回のリリースのもう一つの柱は Elasticsearch シンクコネクターの新設、JDBC シンクの共通シンクフレームワーク既定化、Oracle トランザクションバッファーの再実装などです。この記事の関心である PostgreSQL コネクターとその周辺に絞ると次のようになります。

### 2.2 PostgreSQL コネクターの主な変更

| 変更 | 既定値・条件 | 運用への影響 |
|---|---|---|
| `database.shutdown.drain.timeout.ms` | `0`（無効） | サーバーが fast shutdown で通常接続を切っても、コネクターは残りのレプリケーションストリームを制限時間まで読み、最後に処理したコミット LSN を確認します（dbz#2951）。PG 17+ の `pg_upgrade` が論理スロットを移すには全変更が確認済みである必要があるため、無停止に近づけたいなら有効にします |
| `pgoutput` 文字列デコーディング最適化 | 常に | 長さ接頭辞の文字列で 1.4〜2 倍、null 終端文字列で最大 4.6 倍の処理量向上、GC 負荷も減少（dbz#2710） |
| `include.schema.comments` | `false` | 有効にするとスナップショットやスキーマ再読込時に読んだ列コメントをイベントスキーマの文書として流します（dbz#2534） |
| スロット・オフセット不一致の警告 | 常に | 起動時にスロットと保存オフセットがずれていれば警告し、WAL を待つ間も定期的に `offset.mismatch.strategy` の見直しを促す警告を残します（dbz#1337） |
| `text[]`・`varchar[]` の既定値 | 修正 | `DEFAULT '{}'` のような配列の既定値がスキーマに反映されます（dbz#1269） |
| `ENUM` 配列の `NULL` 要素 | スキーマ変更 | `ARRAY['plain', NULL]` が保持されます。要素スキーマが required から optional に変わるため、Avro・Schema Registry で新しいスキーマバージョンが生まれます（dbz#2771） |
| `VARBIT(1)` のマッピング | スキーマ変更 | boolean ではなく `io.debezium.data.Bits`（BYTES）で出力されます。`BIT(1)` は従来どおり boolean です（dbz#2772） |
| PostgreSQL 19 対応 | — | `pgoutput`・`decoderbufs` の両方で PostgreSQL 19 をテストし、`quay.io/debezium/postgres:19` イメージも提供されます（dbz#2228） |

Beta1 では、**無効化されたスロットを無限に再試行しつつタスクが `RUNNING` のまま残る問題**も修正されました。3.7 以前でスロットが `lost` なのにコネクター画面が緑だったなら、3.8 では失敗として表面化します。モニタリングでスロットの状態を直接見ることの重要性は変わりません。

### 2.3 アップグレード前に確認すること — JDBC ドライバーと下流の契約

- **JDBC 42.7.15**: `sslmode` を設定せずにドライバーの `ssl` プロパティへ不正な値を渡すと、ドライバーがこれを拒否します。コネクターや JDBC シンクにドライバープロパティを直接渡しているなら `sslmode` を明示してください。
- **PostgreSQL 14**: サポートマトリクスから外れました。14 を使っているなら、15〜19 へのアップグレードと Debezium 3.8 への更新を同じ計画に載せます。
- **スキーマ契約**: `ENUM` 配列の要素スキーマ（optional への移行）と `VARBIT(1)`（BOOLEAN→BYTES）は下流のデシリアライズを壊し得ます。Schema Registry の互換性ルールと消費者コードを先に点検します。
- **JDBC シンク**: レガシーモードが削除され、`buffer.mode` の既定値 `deduplication`（同じキーの最新イベントだけを書く）で挙動が変わりました。全イベントを書くなら `buffer.mode=passthrough` を指定します。
- **Debezium Server**: Kafka シンクの `wait.message.delivery.timeout.ms` の既定値が `0` になり、プロデューサーの `delivery.timeout.ms` に委ねます。30 秒を前提にしていたなら明示的に設定します。

### 2.4 基準のコネクター設定

Kafka Connect REST で登録する基準の設定です。`plugin.name` を省くと既定値 `decoderbufs` が使われるので、`pgoutput` の明示が最初のチェックポイントです。

```json
{
  "name": "commerce-cdc",
  "config": {
    "connector.class": "io.debezium.connector.postgresql.PostgresConnector",
    "tasks.max": "1",
    "database.hostname": "pg-primary.internal",
    "database.port": "5432",
    "database.user": "debezium",
    "database.password": "${file:/opt/kafka/secrets/pg.properties:debezium_password}",
    "database.dbname": "commerce",
    "topic.prefix": "commerce",
    "plugin.name": "pgoutput",
    "slot.name": "debezium_commerce",
    "slot.drop.on.stop": "false",
    "publication.name": "cdc_pub",
    "publication.autocreate.mode": "disabled",
    "table.include.list": "public.orders,public.order_items,public.outbox",
    "schema.history.internal.kafka.bootstrap.servers": "kafka-1:9092,kafka-2:9092",
    "schema.history.internal.kafka.topic": "schema-changes.commerce",
    "heartbeat.interval.ms": "10000",
    "heartbeat.action.query": "SELECT pg_logical_emit_message(false, 'heartbeat', now()::varchar)",
    "status.update.interval.ms": "10000",
    "database.shutdown.drain.timeout.ms": "120000",
    "provide.transaction.metadata": "false"
  }
}
```

`tasks.max` は PostgreSQL コネクターでは 1 です。`topic.prefix` は後から変えてはいけない値で、スキーマ履歴トピック（`schema.history.internal.kafka.topic`）は圧縮（compact）トピックである必要があります。`slot.drop.on.stop` の既定値は `false` で、Debezium のドキュメントもこのオプションをテスト専用としています。

## 3. WAL 増大の原因と三重防御

### 3.1 スロットが WAL を抱え込む典型的な場面

WAL はクラスター全体で一つ、スロットは**データベース単位**です。この非対称がほとんどの事故を生みます。

- **同じインスタンスの別データベースが忙しいとき**: CDC 対象のデータベースが静かなら、スロットは何も受け取れず `confirmed_flush_lsn` が止まります。その間に別データベースが生んだ WAL もこのスロットが抱えます。
- **対象テーブルには変更がなく、それ以外のテーブルが忙しいとき**: パブリケーションが `FOR ALL TABLES` のまま、あるいはコネクターが全テーブルの変更をデコードして `table.include.list` で絞る構成だと、コネクターがイベントをほとんど出さず、オフセットコミットと LSN 確認がまれになります。
- **コネクターが停止・失敗・削除されたとき**: 既定の `slot.drop.on.stop=false` でスロットが残ります。コネクターを消してスロットも消さなければ、WAL は永遠に積み上がります。
- **検証用のスロットが放置されたとき**: テスト用チャートや別ツールが作ったスロットが残っている場合です。まず `pg_replication_slots` を見るべき理由です。
- **長いスナップショット**: スナップショット中はストリーミングが開始 LSN に留まります。

症状は `pg_wal` ディレクトリの増加、`pg_replication_slots.wal_status` が `extended`→`unreserved` へ下がる警告、そして最終的にはディスク不足です。`unreserved` になると次のチェックポイントで WAL が消され、スロットは `lost` になります。

### 3.2 第一の防御 — 低トラフィックでもスロットを前進させる：`heartbeat.action.query`

最初にやるべきは、スロットが前進する理由を作ることです。`heartbeat.interval.ms` だけを有効にすると Debezium は**コネクター側のハートビートレコード**（既定トピック `__debezium-heartbeat.<topic.prefix>`）を出しますが、**PostgreSQL に WAL レコードは作りません**。新しい変更がなければ確認すべき新しい LSN もなく、スロットは止まったままです。そこで `heartbeat.action.query` を併せて設定し、定期的に実際の変更を WAL へ書きます。二つの方法があります。

**方法 A — テーブルを使わないメッセージ（PostgreSQL 14+、`pgoutput` 専用）**

```json
"heartbeat.interval.ms": "10000",
"heartbeat.action.query": "SELECT pg_logical_emit_message(false, 'heartbeat', now()::varchar)"
```

`pg_logical_emit_message` は論理デコーディングのメッセージを WAL へ直接書きます。Debezium はこれを `op: "m"` のメッセージイベントとして読み、既定では `<topic.prefix>.message` トピックへ出します。テーブルも権限もパブリケーション登録も不要で、`message.prefix.include.list`／`message.prefix.exclude.list` で他のメッセージ接頭辞と一緒に絞れます。

**方法 B — ハートビートテーブルを更新する**

```sql
CREATE TABLE public.debezium_heartbeat (
    id         int PRIMARY KEY,
    updated_at timestamptz NOT NULL
);
INSERT INTO public.debezium_heartbeat (id, updated_at) VALUES (1, now())
ON CONFLICT (id) DO NOTHING;
ALTER PUBLICATION cdc_pub ADD TABLE public.debezium_heartbeat;
GRANT SELECT, INSERT, UPDATE ON public.debezium_heartbeat TO debezium;
```

```json
"heartbeat.interval.ms": "10000",
"heartbeat.action.query": "INSERT INTO public.debezium_heartbeat (id, updated_at) VALUES (1, now()) ON CONFLICT (id) DO UPDATE SET updated_at = excluded.updated_at"
```

ハートビートテーブルは**必ずパブリケーションに含めます**。パブリケーションにないと WAL レコードは生まれてもコネクターが消費できず、スロットは前進しません。テーブルができるとその変更も Kafka トピックへ流れるので、`table.include.list` に入れて消費者に無視させるか、別のフィルターで整理します。どちらの方法でも間隔は 10〜30 秒で十分で、`message.prefix.exclude.list=heartbeat` や SMT の predicate で下流のトピックをきれいに保てます。

あわせて `lsn.flush.mode` も知っておきます。既定の `connector` は変更イベントを処理するたびに LSN を確認します。`connector_and_driver` は変更イベントがなくても JDBC ドライバーの keep-alive がサーバー報告の LSN を確認し、監視対象外の WAL 活動（`CHECKPOINT`、`VACUUM`、`pg_switch_wal()`）にもスロットが追随します。ただしスロットが保存オフセットより先行し得るので、`offset.mismatch.strategy` を `trust_slot` か `trust_greater_lsn` に合わせます。`heartbeat.interval.ms=0` かつ `provide.transaction.metadata=false` なら、コネクターが内部的にハートビート間隔を 10 分（600000ms）に設定します。

### 3.3 第二・第三の防御 — 時間上限とサイズ上限

ハートビートは予防で、事故が起きたときに**プライマリを守る**のが二つの上限です。PostgreSQL 18 からはサイズと時間の両方の上限を掛けられます。

| | サイズ上限 `max_slot_wal_keep_size` | 時間上限 `idle_replication_slot_timeout` |
|---|---|---|
| 導入バージョン | PostgreSQL 13+ | **PostgreSQL 18+** |
| 既定値 | `-1`（無制限） | `0`（無効） |
| 単位 | 指定がなければ MB | 指定がなければ秒 |
| 測る対象 | `restart_lsn` が現在の LSN よりどれだけ遅れているか | `pg_replication_slots.inactive_since` からどれだけアイドルだったか |
| 無効化の時機 | チェックポイント | チェックポイント（手動 `CHECKPOINT` で即時に誘導可能） |
| `invalidation_reason` | `wal_removed` | `idle_timeout` |
| 除外対象 | — | WAL を予約していないスロット、スタンバイで `synced=true` のスロット |

サイズ上限は**ディスクを守り CDC を捨てる**選択です。上限を超えると次のチェックポイントでスロットが無効化され、WAL は消されます。プライマリは助かりますが、コネクターは再スナップショットが必要です。上限はディスクの余裕から WAL アーカイブとスタンバイの必要量を引いた値より小さく取り、それより先に警告が鳴るよう監視を付けます。`max_slot_wal_keep_size` を設定すると、`pg_replication_slots.safe_wal_size` に残りの余裕が表示されます。

時間上限は、**低トラフィックのデータベースでサイズ上限が遅れて効く問題**を捕まえます。トラフィックの少ないデータベースのスロットは、WAL を少ししか抱えずに長く止まっていられますが、その間 `catalog_xmin` が固定されてカタログやテーブルの bloat、ひどい場合はトランザクション ID のラップアラウンド防御線まで押し上げます（[PostgreSQL VACUUM と Autovacuum 実践チューニング](/ja/posts/postgresql-vacuum-autovacuum-tuning/) 参照）。時間上限はそうしたスロットを `idle_timeout` で片付けます。無効化されたスロットは消えずに `pg_replication_slots` に残るので、自分で `pg_drop_replication_slot()` を実行して消します。サーバーログには `invalidating obsolete replication slot` が残ります。

時間上限には微妙な罠があります。**`inactive_since` はサーバー再起動時に現在時刻へリセットされます。** 放置されたスロットがあっても、再起動を一度はさむと猶予期間を最初からもらえます。また値は `postgresql.conf` で変えて reload で反映され（コンテキストは `sighup`）、チェックポイントでしか検査しないので `checkpoint_timeout` 分だけ遅れて掛かることがあります。動いているコネクターを一時停止し、3 日後に再開したらスロットがすでに無効化されていた、ということも起こり得ます。

```mermaid
flowchart TD
  A["スロットが抱える WAL が増加<br/>pg_replication_slots を確認"] --> B{"heartbeat.action.query で<br/>低トラフィック DB に WAL を作るか"}
  B -->|"はい"| C["スロットが前進し続ける<br/>catalog_xmin の固定を解消"]
  B -->|"いいえ"| D{"PG 18+ かつ<br/>idle_replication_slot_timeout を設定したか"}
  D -->|"はい"| E["猶予時間の後に idle_timeout<br/>スロット無効化 · 再スナップショット"]
  D -->|"いいえ"| F{"max_slot_wal_keep_size を<br/>設定したか"}
  F -->|"はい"| G["上限超過で wal_removed<br/>スロット無効化 · プライマリ保護"]
  F -->|"いいえ"| H["pg_wal がディスクを埋める<br/>プライマリ障害"]
  C --> I["監視：safe_wal_size · inactive_since<br/>再スナップショット手順を準備"]
  E --> I
  G --> I
```

### 3.4 三層を一つの設定にまとめる

```ini
# postgresql.conf — ALTER SYSTEM + pg_reload_conf() で反映（ただし wal_level は再起動）
wal_level = logical
max_slot_wal_keep_size = '20GB'
idle_replication_slot_timeout = '3d'   # PostgreSQL 18+
checkpoint_timeout = '5min'            # 無効化チェックの間隔 — 短いほど早く効く
```

```properties
# コネクター — スロットが前進する理由を作り、シャットダウン時に掃き出す
heartbeat.interval.ms=10000
heartbeat.action.query=SELECT pg_logical_emit_message(false, 'heartbeat', now()::varchar)
message.prefix.exclude.list=heartbeat
status.update.interval.ms=10000
offset.flush.interval.ms=60000
database.shutdown.drain.timeout.ms=120000
```

`database.shutdown.drain.timeout.ms` は `offset.flush.interval.ms`（既定 60 秒）と `status.update.interval.ms`（既定 10 秒）の合計より長く取るのが Debezium ドキュメントの推奨です。既定の 60 秒 + 10 秒に残りの変更を処理する時間を足して 120 秒にしました。`lsn.flush.mode=manual` のときはこのオプションは無視されます。

三層の役割はこうです。**ハートビート**はスロットを止めないようにし、**時間上限**は止まったスロットが古い `catalog_xmin` を抱え込まないようにし、**サイズ上限**はその間の WAL がディスクを越えないようにします。サイズ上限だけでは低トラフィック DB の bloat を見逃し、時間上限だけでは書き込みの急増を見逃します。両方を設定することが要点です。

## 4. Failover Slots と無停止に近い `pg_upgrade`、スナップショット戦略

### 4.1 プライマリを切り替えるとスロットが消える — Failover Slots（PostgreSQL 17+）

論理スロットはもともとプライマリにしかありませんでした。スタンバイを昇格するとスロットがなく、コネクターが続ける位置も消えるため、再スナップショットするか間の変更を失うことになります。PostgreSQL 17 の**フェイルオーバースロット（failover slots）**は、`failover=true` で作った論理スロットをスタンバイへ定期的に同期し、昇格後も同じ LSN から続けられるようにします。

設定はプライマリ・スタンバイ・コネクターの三か所に分かれます。

- **コネクター**: `slot.failover=true`（Debezium 3.0.5+、PostgreSQL 17+ のプライマリに接続しているときだけ実際に効く）。コネクターがスロットを自動生成するので、既存のスロットがあるなら作り直しが必要です。
- **スタンバイ（`postgresql.conf`）**: `primary_slot_name` で物理スロットを使い、`hot_standby_feedback=on`、`sync_replication_slots=on`、さらに `primary_conninfo` に **`dbname=` を含めます**。`dbname` はスロット同期にだけ使われます。
- **プライマリ（`postgresql.conf`）**: `synchronized_standby_slots='standby_a'`（スタンバイの物理スロット名）。論理 WAL センダーはスタンバイが WAL を受け取ったと確認するまで待つため、消費者がスタンバイより先行して昇格直後にデータが欠けるのを防ぎます。

```sql
-- プライマリ：スロットが failover=true か確認
SELECT slot_name, failover, synced, active, wal_status
FROM pg_replication_slots
WHERE slot_name = 'debezium_commerce';

-- スタンバイ：昇格前にフェイルオーバー準備ができているか確認する式
SELECT slot_name, (synced AND NOT temporary AND invalidation_reason IS NULL) AS failover_ready
FROM pg_replication_slots
WHERE slot_name = 'debezium_commerce';

-- 手動同期が必要なとき（自動 slotsync が推奨、手動はテスト・デバッグ用）
SELECT pg_sync_replication_slots();
```

```mermaid
sequenceDiagram
  participant P as プライマリ (PG 17+)
  participant S as スタンバイ
  participant D as Debezium コネクター
  D->>P: slot.failover=true の論理スロットでストリーミング
  Note over S: primary_slot_name · sync_replication_slots=on<br/>hot_standby_feedback=on · dbname を含む
  P->>S: WAL ストリーミング（物理スロット standby_a）
  S->>S: slotsync ワーカーが failover スロットを同期
  Note over P: synchronized_standby_slots=standby_a<br/>消費者はスタンバイより先行できない
  Note over P: プライマリ障害
  S->>S: 昇格（synced=true · 一時スロットではない）
  D->>S: コネクターの database.hostname を新プライマリへ変更
  S-->>D: 同じ LSN からストリーミング再開
```

昇格後の対応は Debezium ドキュメントの手順に従います。**スロットは削除も再作成もしないでください。** コネクターを一時停止してスロットが無傷か確認し、接続先ホストを新プライマリへ変えて再開します。スタンバイに同期されたスロットは、昇格前に永続化（`synced=true`・`temporary=false`）されていたものだけが使え、昇格時点で一時スロットだったものは消えます。昇格前の `failover_ready` 確認を習慣にしましょう。

PostgreSQL 19 ではこの同期が扱いやすくなりました。`pg_sync_replication_slots()` が、スタンバイにまだ WAL が足りず永続化できなかったスロットを自ら再試行し、`pg_stat_replication_slots.slotsync_skip_count`・`slotsync_last_skip` と `pg_replication_slots.slotsync_skip_reason`（`wal_not_flushed`、`wal_or_rows_removed`、`no_consistent_snapshot`、`slot_invalidated`）でスキップされた理由を SQL で見られます。スロット同期が静かに遅れている状況を、ログではなくビューで確認できるという意味です。

### 4.2 `pg_upgrade` と論理スロットの保持

`pg_upgrade` は**旧クラスターが 17.0 以上のときだけ**論理スロットを新クラスターへ移します。それより前のバージョンのスロットは静かに無視されます。移行条件は PostgreSQL ドキュメントに明記されています。

- 新クラスターの `wal_level` が `replica` または `logical` であること。
- 新クラスターの `max_replication_slots` が旧クラスターのスロット数以上であること。
- 旧クラスターのスロットが使う出力プラグインが新実行ファイルディレクトリにあり、`output_plugin_libraries` に含まれること。
- **旧クラスターがすべてのトランザクションと論理デコーディングメッセージを購読者へ配信（確認）済みであること。** スロットが追いついていない WAL が残っていると失敗します。
- すべてのスロットが使用可能（`conflicting=false`、無効化されていない）であること。
- 新クラスターに永続的な論理スロットがないこと（一時スロットのみ許容）。

手順に整理すると次のとおりです。

1. **事前点検**：旧クラスターが 17.0 以上か、すべてのスロットが無効化されていないか（`conflicting=false`）、`output_plugin_libraries` が正しいかを確認します。
2. **drain の準備**：コネクターで `database.shutdown.drain.timeout.ms` を有効にし、全スロットが WAL に追いつくまで待ちます。
3. **コネクターを正常停止**：Kafka Connect がオフセットをコミットするよう正常停止します。スロットは残します（`slot.drop.on.stop` は使いません）。
4. **`pg_upgrade` を実行**：`--link` または `--copy` でアップグレードし、新クラスターを起動します。
5. **確認と再開**：新クラスターで `pg_replication_slots` のスロットと LSN を確認してからコネクターを再開します。ホストが変わったら接続情報を再登録します。

この流れで Debezium 3.8 の `database.shutdown.drain.timeout.ms` が働きます。サーバーが fast shutdown で通常接続を切っても、コネクターは制限時間までレプリケーションストリームを読み、残りの変更と最後に処理したコミット LSN を確認します。時間は `offset.flush.interval.ms`（60 秒）+ `status.update.interval.ms`（10 秒）+ 残りの変更を処理する時間より長く取ります。ただし**スロットを消すオプション（`slot.drop.on.stop`）はアップグレードに使いません。** Debezium ドキュメントがテスト専用と明記しているオプションです。PostgreSQL 19 では `pg_upgrade` の「スロットが追いついたか」の検査がデータベースごとに最も遅れたスロット一つだけを見るよう最適化され、スロットの多いクラスターで点検時間が短くなりました。アップグレード前のバックアップ・PITR の取り方は [PostgreSQL バックアップ・PITR・DR 設計](/ja/posts/postgresql-backup-pitr-dr-design/)、PostgreSQL 19 全体の変化は [PostgreSQL 19](/ja/posts/postgresql-19/) で続けて読めます。

### 4.3 スナップショット戦略 — `snapshot.mode` と増分スナップショットのシグナル

`snapshot.mode` はコネクターがいつテーブル全体を読むかを決めます。既定値を読み違えると、再起動のたびに同じ行がトピックへまた積まれます。

| `snapshot.mode` | いつスナップショットを取るか | 使う場面 |
|---|---|---|
| `initial`（既定） | オフセットがないときに一度 | 初回導入。以降の再起動は保存済み LSN からストリーミング |
| `initial_only` | 一度取ってストリーミングせず終了 | 初期ロード専用（例：Debezium Engine） |
| `no_data` | スナップショットなし。オフセットがなければスロット作成時点からストリーミング | 関心のあるデータがすべて WAL に残っていると確信できるときだけ。新テーブルの過去データは取れない |
| `when_needed` | オフセットがない、または保存 LSN がサーバーにない | スロットが無効化された後や LSN を失った後の復旧用 |
| `always` | 起動のたびに全体スナップショット | **本番の既定にしてはいけない。** 再起動のたびに過去の行が `op=r` でまた流れる |

`always` の罠は重複だけではありません。再起動のたびに大きなテーブルを読み直し、その間ストリーミングが遅れ、outbox テーブルがスナップショットに含まれればすでに配信したイベントがまた流れます（5.3）。新テーブルの過去データが必要なときは `always` ではなく**増分スナップショットのシグナル**を使います。

```sql
-- シグナルテーブル：id, type, data の 3 列が基本形
CREATE TABLE public.debezium_signal (
    id   varchar(42) PRIMARY KEY,
    type varchar(32) NOT NULL,
    data varchar(2048)
);

-- ストリーミングを止めずに orders の過去データを読み直す
INSERT INTO public.debezium_signal (id, type, data)
VALUES ('backfill-orders-20261222', 'execute-snapshot',
        '{"data-collections": ["public.orders"], "type": "incremental"}');
```

シグナルテーブルはパブリケーションに含め、コネクターに `signal.data.collection=public.debezium_signal` を設定します（既定チャネルは `signal.enabled.channels=source`）。3.8 では `signal.data.collection` を設定検証の段階で確認し、存在・形式・列フィルター適用後に列が 3 つ以上あるかを起動時に知らせます（dbz#2633）。ただし `signal.data.collection.validation.enabled` は既定 `false` なので、検証を強制したいなら `true` にします。シグナルテーブルも通常のテーブルとして変更イベントを作るため、`table.include.list` に入れないか、入れても消費者や SMT が無視するようにします。

## 5. Outbox EventRouter SMT の実践設定とよくある落とし穴

### 5.1 EventRouter の役割と既定の列

**Transactional Outbox パターン**は、業務データと配信するイベントを同じデータベーストランザクションで書き、その outbox テーブルを CDC で流すことで「DB はコミットしたのにイベントが出ていない」間隙をなくします。Debezium の `io.debezium.transforms.outbox.EventRouter` SMT は、outbox の 1 行を Kafka メッセージ 1 通へ変えます。既定のテーブル形状とオプションは次のとおりです。

| outbox 列（既定） | SMT オプション | 役割 |
|---|---|---|
| `id` | `table.field.event.id` | イベント識別子をメッセージヘッダー `id` に入れる。消費者の重複排除キー |
| `aggregateid` | `table.field.event.key` | メッセージの**キー**になる。同じキーは同じパーティションへ行き順序が保たれる |
| `aggregatetype` | `route.by.field` | トピック名の断片になる |
| `type` | `table.fields.additional.placement` でヘッダー・エンベロープへ追加 | イベント種別（例：`OrderCreated`） |
| `payload` | `table.field.event.payload` | メッセージの値。既定は JSON 文字列、拡張オプションを有効にすると JSON オブジェクト |

トピック名は `route.topic.replacement` の既定値 `outbox.event.${routedByValue}` で、`${routedByValue}` が `aggregatetype` の値に置き換わります。`aggregatetype` が `order` なら `outbox.event.order` トピックへ行きます。`table.expand.json.payload=true` はエスケープされた JSON 文字列を本物の JSON に展開し、併せて `value.converter` を `JsonConverter` にし、`value.converter.schemas.enable=false` を推奨します。

### 5.2 実践設定 — predicate で outbox だけに適用する

コネクターは outbox 以外のテーブル、ハートビート、論理メッセージイベントも同じ SMT パイプラインへ流します。EventRouter を全体に有効にすると outbox 形状でないレコードまで変換しようとしてエラーになったり、静かに消えたりします。必ず **predicate で outbox トピックだけに適用**します。

```properties
# outbox テーブルにだけ EventRouter を適用する
transforms=outbox
transforms.outbox.type=io.debezium.transforms.outbox.EventRouter
transforms.outbox.predicate=isOutbox
transforms.outbox.route.by.field=aggregatetype
transforms.outbox.route.topic.replacement=outbox.event.${routedByValue}
transforms.outbox.table.field.event.id=id
transforms.outbox.table.field.event.key=aggregateid
transforms.outbox.table.field.event.payload=payload
transforms.outbox.table.expand.json.payload=true
transforms.outbox.table.fields.additional.placement=type:header:eventType,occurred_at:header:occurredAt,traceparent:header:traceparent
transforms.outbox.table.op.invalid.behavior=fatal
transforms.outbox.table.field.additional.missing=fatal

predicates=isOutbox
predicates.isOutbox.type=io.debezium.transforms.predicates.TopicNameMatches
predicates.isOutbox.pattern=.*\.outbox

value.converter=org.apache.kafka.connect.json.JsonConverter
value.converter.schemas.enable=false
```

predicate の `pattern` は変換前のレコードのトピック名（既定の `topic.prefix.schema.table`、例：`commerce.public.outbox`）にマッチします。`table.fields.additional.placement=列:位置[:別名]` の位置は `header`、`envelope`、`partition` のいずれかです。`envelope` に置いたフィールドは、メッセージの値が payload 単独ではなく `payload` と追加フィールドを包むエンベロープになるので、消費者の契約を先に決めます。`source.lsn` と `txId` は既定ではメッセージに載らないため、順序追跡やトレース伝播が必要なら `occurred_at`・`traceparent` のような**列を outbox テーブルに置き**、上のようにヘッダーへ出します。

### 5.3 よくある落とし穴 — 削除、更新、スナップショットによる再配信

```mermaid
sequenceDiagram
  participant A as 注文サービス
  participant P as PostgreSQL
  participant D as Debezium + EventRouter
  participant K as Kafka
  participant C as 消費者
  A->>P: BEGIN
  A->>P: INSERT orders
  A->>P: INSERT outbox (type OrderCreated)
  A->>P: COMMIT
  P-->>D: WAL ストリーム (public.outbox)
  D->>D: predicate を確認して EventRouter 変換
  D->>K: outbox.event.order (key は aggregateid)
  Note over K: ヘッダー id · eventType / 値は payload JSON
  K-->>C: パーティション順に配信
  C->>C: インボックスへ INSERT ON CONFLICT DO NOTHING
```

- **`DELETE` は自動で除外されます。** outbox の整理で行を消してもイベントは出ず、tombstone も既定では作りません（`route.tombstone.on.empty.payload=false`）。整理は行単位の `DELETE` よりパーティションの `DROP` が向きます。パーティション DDL は行イベントではないので CDC を通りません。
- **`UPDATE` はイベントになりません。** `table.op.invalid.behavior` の既定値 `warn` は警告だけ残して素通りし、`error` はログのみ、`fatal` はコネクターを止めます。本番では `fatal` にして、誤って outbox を更新するコードを早く表面化させるのが良いでしょう。ポーリングリレーが `published_at` を `UPDATE` する方式とは同じテーブルで併用できない、という意味でもあります。
- **スナップショット（`op=r`）は通ります。** EventRouter はスナップショットの行もイベントとして再配信します。`snapshot.mode=always`、再スナップショット、増分スナップショット、新コネクターの初回スナップショットで、古い outbox の行が残っているとすでに送ったイベントがまた流れます。再スナップショットの前に保持期間を過ぎたパーティションを `DROP` して outbox を空にするか、outbox を別コネクターに分けてスナップショット対象から外します。
- **ハートビート・メッセージイベントは predicate の外です。** `pg_logical_emit_message` が作る `op=m` メッセージ（`<topic.prefix>.message`）と `__debezium-heartbeat.<topic.prefix>` のハートビートが EventRouter へ流れないよう predicate で止めます。`message.prefix.exclude.list=heartbeat` も併用するとトピックがきれいになります。
- **消費者は依然として少なくとも一度を耐える必要があります。** メッセージヘッダーの `id` を消費者のインボックステーブルの主キーにし、`INSERT ... ON CONFLICT DO NOTHING` で同じトランザクション内に処理します。順序が大事な集計は `aggregateid` キーのパーティション順に頼り、サービス間の補償やサガが必要なら [サガパターンと分散トランザクション設計](/ja/posts/saga-pattern-distributed-transaction-design/) を併せて見てください。HTTP リトライの重複は [API 冪等性キー実践設計](/ja/posts/idempotency-key-design/) の層です。

```sql
-- パーティション化した outbox：パーティションキーは主キーに含める必要がある
CREATE TABLE public.outbox (
    id            uuid        NOT NULL,
    aggregatetype varchar(64) NOT NULL,
    aggregateid   varchar(128) NOT NULL,
    type          varchar(128) NOT NULL,
    payload       jsonb       NOT NULL,
    occurred_at   timestamptz NOT NULL,
    traceparent   text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
```

`traceparent` 列は、[OpenTelemetry 分散トレーシング実践設計](/ja/posts/opentelemetry-distributed-tracing-design/) で扱ったように outbox にすでに入れたトレースコンテキストを Kafka ヘッダーへ移す場所です。パーティションの作成と整理の周期は [PostgreSQL パーティショニングと保持期間の設計](/ja/posts/postgresql-partitioning-retention-design/) を参考にしてください。

## 6. 運用モニタリング SQL、障害対応ランブック、デプロイ前チェックリスト

### 6.1 スロットと WAL を見る SQL

ダッシュボードにはスロットごとに四つを載せます。**残りの WAL 量（`safe_wal_size`）**、**アイドル時間（`inactive_since`）**、**`wal_status`・`invalidation_reason`**、そして**コネクターの遅延（`confirmed_flush_lsn` と現在 LSN の差）**です。

```sql
-- 論理スロットの状態を一目で
SELECT
    slot_name,
    active,
    wal_status,
    safe_wal_size,
    pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn))          AS retained_wal,
    pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn))  AS unconsumed_wal,
    inactive_since,
    now() - inactive_since                                AS idle_for,
    invalidation_reason,
    failover,
    synced
FROM pg_replication_slots
WHERE slot_type = 'logical'
ORDER BY pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) DESC NULLS LAST;
```

```sql
-- pg_wal ディレクトリのサイズとファイル数
SELECT count(*) AS wal_files, pg_size_pretty(sum(size)) AS wal_total
FROM pg_ls_waldir();

-- スロットごとのデコーディング作業量（PG 14+、スピルが大きければデコーディングがメモリを超えている）
SELECT slot_name, total_txns, total_bytes, spill_txns, spill_count,
       pg_size_pretty(spill_bytes) AS spilled
FROM pg_stat_replication_slots;
```

アラートの基準はチームで違いますが、少なくとも次は通知にします。`wal_status` が `unreserved`、または `invalidation_reason` が `NULL` でなければ即時。`safe_wal_size` が閾値（例：5GB）を下回れば警告。稼働しているはずのスロットの `inactive_since` が 5 分を超えれば警告。`unconsumed_wal` が増え続ければ警告。`pg_wal` が使うディスク使用率も併せて見ます。Debezium 側では Kafka Connect のコネクター `state`（`RUNNING`/`FAILED`）とタスクの `trace` を見ます。3.8 で無効化されたスロットが `RUNNING` を装う問題は直りましたが、「RUNNING なのにイベントがない」は別のシグナルです。

### 6.2 障害対応ランブック

| 症状 | 原因 | 対応 |
|---|---|---|
| `wal_status=unreserved`、`safe_wal_size` が急減 | コネクターの遅延・停止、低トラフィック DB、長いスナップショット | コネクターの状態と `heartbeat.action.query` を確認。無効化が間近なら再スナップショットの計画を先に立てる |
| `invalidation_reason=wal_removed` / `idle_timeout` | サイズ・時間上限の超過 | スロットはすでに使用不可。`pg_drop_replication_slot()` で消し、コネクターを `snapshot.mode=when_needed` で再起動するかオフセットを初期化して新スナップショットを取る。間の変更は再びトピックへ流れるので消費者の重複を前提にする |
| スロットが `lost` なのにコネクターが再試行し続ける | 3.7 以前の無限再試行 | 3.8 に上げるとタスクが失敗として現れる。スロットを消して再スナップショット |
| `pg_wal` がディスクをほぼ埋める | 上限未設定・スロット放置 | 原因のスロットを `pg_replication_slots` で見つけ `pg_drop_replication_slot()`、緊急ならディスク増設。その後 `max_slot_wal_keep_size` を設定 |
| 起動時にスロット・オフセット不一致の警告 | 手動の `pg_replication_slot_advance()`、`lsn.flush.mode=connector_and_driver`、スロット再作成、オフセット喪失 | `offset.mismatch.strategy` を見直す。データ損失の検知が目的なら `trust_offset`、スロットを信頼するなら `trust_slot`／`trust_greater_lsn` |
| コネクターは `RUNNING` なのにイベントがない | パブリケーションにテーブルがない、`table.include.list` 不一致、`REPLICA IDENTITY` 問題、ハートビート未設定 | `pg_publication_tables` でパブリケーションの内容を確認し、スロットの `active`・`confirmed_flush_lsn` とコネクターログを確認 |
| ストリームが突然切れる | プライマリ障害後の昇格 | 昇格したサーバーにスロットが `synced=true`・非一時で存在するか確認。あればホストだけ変えて再開、なければ再スナップショット |
| アップグレード後にコネクターが失敗する | `pg_upgrade` がスロットを移せなかった（旧クラスター 17 未満、追いつき失敗、`output_plugin_libraries` 漏れ） | スロット状態を確認し、新スロット作成・再スナップショット。再試行前に 4.2 の条件を再確認 |

プライマリ障害の復旧順をまとめ直すとこうです。まずコネクターを止め、昇格したクラスターで `pg_replication_slots` を見て、`failover=true`、`synced=true`、`temporary=false`、`invalidation_reason IS NULL` のスロットがあるか確認します。あればコネクターの `database.hostname` を新プライマリへ変えて再開します。スロットが一時的だったなら昇格とともに消えているので、`when_needed` か増分スナップショットで追いつかせます。読み取りレプリカで負荷を分ける構成と PgBouncer のプーリングは [読み書き分離と PgBouncer 実践設計](/ja/posts/database-read-write-split-pgbouncer-design/) を参照してください。

### 6.3 デプロイ前チェックリスト

- [ ] プライマリに `wal_level=logical` を設定する。PG 19 の `effective_wal_level` 自動切替に頼らず、スタンバイがあるならプライマリを `logical` に固定する。
- [ ] `max_wal_senders`・`max_replication_slots` をスタンバイ・コネクター・入れ替えの余裕まで足して取る。
- [ ] 専用のレプリケーションロールに `REPLICATION`・`SELECT`・`pg_logical_emit_message` の実行権限を与える。パブリケーションは事前に作り、`publication.autocreate.mode=disabled` で起動する。
- [ ] `plugin.name=pgoutput` を明示する（既定値は `decoderbufs`）。
- [ ] スロットごとの `slot.name` を一意にし、`slot.drop.on.stop=false` を保つ。
- [ ] `max_slot_wal_keep_size` をディスクの余裕より小さく取り、PG 18+ では `idle_replication_slot_timeout` を決める。どちらもチェックポイントでしか無効化されず、サーバー再起動がアイドルの時計を初期化することをチームで共有する。
- [ ] `heartbeat.interval.ms` と `heartbeat.action.query` を必ず一緒に設定する。`pg_logical_emit_message`（PG 14+・pgoutput）か、パブリケーションに含めたハートビートテーブル。
- [ ] ハートビート・メッセージトピック（`__debezium-heartbeat.<topic.prefix>`、`<topic.prefix>.message`）の保持・フィルター方針を決める。
- [ ] `status.update.interval.ms` と `offset.flush.interval.ms` を確認し、`database.shutdown.drain.timeout.ms` をその合計より長く取る。`lsn.flush.mode=manual` では drain は無視される。
- [ ] `lsn.flush.mode` と `offset.mismatch.strategy` を文書化する。`connector_and_driver` を使うならスロット信頼（`trust_slot`／`trust_greater_lsn`）の前提を確認する。
- [ ] PG 17+ で `slot.failover=true`、スタンバイの `sync_replication_slots=on`・`hot_standby_feedback=on`・`primary_slot_name`・`primary_conninfo` の `dbname`、プライマリの `synchronized_standby_slots` を合わせ、昇格前に `failover_ready` で点検する。
- [ ] `pg_upgrade` 前に旧クラスター 17.0+、スロットの追いつき、`output_plugin_libraries`、無効化スロットなし、新クラスターに永続スロットなしを確認する。
- [ ] `snapshot.mode` は `initial` を既定にし、`always` を使わない。新テーブル・バックフィルはシグナルテーブルの増分スナップショットで行い、検証する。
- [ ] EventRouter に predicate（`TopicNameMatches`）を掛け、`table.expand.json.payload=true`・`JsonConverter`・`schemas.enable=false`、`table.op.invalid.behavior=fatal` を確認する。
- [ ] スナップショット再実行の前に古い outbox パーティションを消して再配信を防ぐ。`occurred_at`・`traceparent` のような追跡・整列用の列を outbox に置く。
- [ ] モニタリング：`wal_status`、`safe_wal_size`、`inactive_since`、`invalidation_reason`、`unconsumed_wal`、`pg_wal` の大きさ、コネクター・タスク状態のアラートを掛ける。
- [ ] Debezium 3.8 へ更新する前に `ENUM` 配列のスキーマ、`VARBIT(1)`→BYTES、JDBC 42.7.15 の `ssl`／`sslmode` 変更をステージングで確認する。
- [ ] 消費者は少なくとも一度の配信を前提に、ヘッダー `id` のインボックスによる重複排除を実装する。

---

CDC は PostgreSQL がすでに持つ WAL を読むだけなので導入は簡単ですが、運用は**スロットという永続的な約束をどれだけ管理できるか**で決まります。ハートビートでスロットが前進する理由を作り、時間とサイズの二つの上限でプライマリを守り、PG 17+ のフェイルオーバースロットと 3.8 の drain オプションで昇格・アップグレードを越え、outbox は predicate とスナップショットの整理で再配信を防ぐ。この四つが揃えば、Debezium 3.8 は PostgreSQL 15〜19 のどこでも予測可能なイベントパイプラインになります。残る変更の消費はインボックスと冪等性、補償の流れはサガパターンへとつなげて設計してください。
