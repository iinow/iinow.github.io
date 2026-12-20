---
layout: post
title: "メッセージキュー実践設計 — Kafka・RabbitMQ・AWS SQS の選び方と順序・リトライ・DLQ"
summary: "Kafka 4.4 の Share Group、RabbitMQ 4.4 の Quorum Queue と遅延パターン、AWS SQS の FIFO・可視性タイムアウト・部分バッチ失敗まで。3 つのキュー選定と配信保証・順序・DLQ 設計を整理します。"
image: /img/og/message-queue-kafka-rabbitmq-sqs-design-ja.png
image_alt: "メッセージキュー実践設計 — Kafka・RabbitMQ・AWS SQS の選び方と順序・リトライ・DLQ"
category: 開発
lang: ja
ref: message-queue-kafka-rabbitmq-sqs-design
permalink: /ja/posts/message-queue-kafka-rabbitmq-sqs-design/
---

<dl class="facts">
  <div><dt>Kafka</dt><dd>4.4.0</dd></div>
  <div><dt>RabbitMQ</dt><dd>4.4.2</dd></div>
  <div><dt>SQS 上限</dt><dd>12<small>時間</small></dd></div>
  <div><dt>Share Group</dt><dd>KIP-932</dd></div>
</dl>

## メッセージキューは「どれを選ぶか」より「何を保証するか」が先

「Kafka と RabbitMQ のどちらが良いですか」という質問に良い答えはありません。両者は同じ問題を解く道具ではありません。Kafka は **イベントログ**を長く保持し、複数のコンシューマーグループがそれぞれの位置（offset）から読み直せる仕組みです。RabbitMQ は **ブローカーがルーティングしたメッセージをコンシューマーが処理して ACK するキュー**を中心に置き、AWS SQS はそのキューを **マネージド API** として提供します。3 つとも「非同期に仕事を渡す」という見た目は同じでも、配信保証・順序・再処理・遅延の設計方法は異なります。

実務での障害は「キューを選び間違えた」ことより、**保証を勘違いした**ことから起きます。「キューだから 1 回しか来ない」「順番に来る」「ACK 前に落ちたら戻ってくる」「DLQ に入れれば終わり」という前提が実際の挙動と食い違うと、二重決済・順序の逆転・無限リトライ・キュー滞留が発生します。

2026 年 12 月時点での 3 製品の最新基準は次のとおりです。

- **Apache Kafka 4.4.0**（2026-10-22）— 4.0 で ZooKeeper が削除され KRaft 専用になり、新しいコンシューマーグループプロトコル **KIP-848** が GA になりました。**KIP-932 Queues for Kafka（Share Group）** は 4.2（2026-02-17）で本番利用可能となり、4.4.0 では **KIP-1191 Share Group DLQ** が追加されました。
- **RabbitMQ 4.4.2**（2026-12-14）— 4.0 でクラシックキューのミラーリングが、4.3.0 で CQv1 ストレージが削除されました。標準構成は Raft ベースの **Quorum Queue** で、4.3 の delayed retry・consumer timeout に続き、4.4 で **Delayed Messages**・**Deferred Messages**・**AZ 対応メンバー配置**が入りました。
- **Amazon SQS** — Standard と FIFO の 2 種類、High Throughput FIFO モード、Lambda の部分バッチ応答（`ReportBatchItemFailures`）、可視性タイムアウト最大 12 時間という明確な境界があります。

この記事は次の 6 章で、運用でそのまま触るポイントを整理します。

1. ログ vs ブローカー vs マネージドキュー — アーキテクチャと選定基準
2. Apache Kafka 4.4 — イベントストリーミングと KIP-932 Share Group
3. RabbitMQ 4.4 — Quorum Queue と 3 つのメッセージ遅延パターン
4. AWS SQS — Standard・FIFO、可視性タイムアウトと部分バッチ失敗
5. 配信保証、冪等性、順序、DLQ の設計パターン
6. 実務のトラブルシューティングと選定チェックリスト

Kafka コンシューマーのリトライ・DLQ の実装詳細は [Kafka コンシューマーのリトライと DLQ 実践設計](/ja/posts/kafka-consumer-retry-dlq-design/) で、DB トランザクションと一緒にイベントを送り出す方法は [Transactional Outbox パターン実践設計](/ja/posts/transactional-outbox-pattern/) で詳しく扱っています。

## 1. ログ vs ブローカー vs マネージドキュー — アーキテクチャと選定基準

### 1.1 3 製品の主要比較

| 項目 | Apache Kafka 4.4 | RabbitMQ 4.4 | Amazon SQS |
|---|---|---|---|
| 中心モデル | パーティション化された追記専用ログ | ブローカーのルーティングとキュー | マネージド分散キュー（Pull API） |
| メッセージの寿命 | 保持期間・サイズまで残る（再生可能） | ACK すると消える（Streams は別） | 削除すると消える（再生不可） |
| 消費単位 | コンシューマーグループのパーティション別 offset、Share Group はレコード単位ロック | キューとコンシューマーのプリフェッチ、メッセージ単位 ACK | メッセージ単位の ReceiptHandle と可視性タイムアウト |
| 順序 | パーティション（キー）内で保証 | 単一キューは FIFO、再配信で崩れることがある | Standard はベストエフォート、FIFO は MessageGroupId 内で保証 |
| 配信保証 | 既定は at-least-once（トランザクションで EOS を選択可） | at-least-once（手動 ACK 基準） | Standard は at-least-once、FIFO はグループ内の順序を保証 |
| 遅延・予約 | 標準では持たない（別トピックとスケジューラーを組合せ） | 4.3 delayed retry、4.4 delayed・deferred messages | `DelaySeconds` 最大 15 分、可視性タイムアウト |
| ルーティング | トピック購読、キーのハッシュによるパーティション | exchange（direct・topic・fanout・headers） | キュー単位、ルーティングなし |
| 運用負荷 | ブローカー・KRaft・パーティション・リバランス | Erlang クラスター・キュー・ポリシー | AWS が管理。IAM・クォータ・DLQ の設定 |
| 向く用途 | イベントストリーミング、ログ収集、再生・分析パイプライン | 作業分配、複雑なルーティング、予約・順序制御 | AWS ネイティブの非同期処理、サーバーレス連携 |

### 1.2 モデルの違い — Pull ログ、Push/ACK キュー、マネージド Pull

**Kafka は「ログ」です。** プロデューサーがレコードをパーティションの末尾に追記し、コンシューマーは自分の offset から読みます。ブローカーはコンシューマーグループごとの offset だけを管理し、個々のメッセージの ACK は追いません。そのため同じトピックを複数のコンシューマーグループがそれぞれ最初から読み直せ、保持期間内ならいつでも再生できます。代わりに **パーティション数が並列度の上限**で、1 つのパーティション内では遅いレコード 1 つが後ろを詰まらせます。

**RabbitMQ は「ブローカーが押し出すキュー」です。** プロデューサーは exchange に発行し、exchange はバインディング規則でキューへルーティングします。キュー内のメッセージはプリフェッチ上限の範囲でコンシューマーに配信され、コンシューマーが `basic.ack` して初めてキューから消えます。ACK せずに接続が切れたりタイムアウトしたりすると再配信されます。メッセージはキューに留まっている間だけ存在するので、「昨日のメッセージをもう一度読む」用途には向きません（それは Streams か Kafka の役目です）。このモデルは **exchange・バインディング・優先度・TTL・DLX・遅延**という細かな制御と、コンシューマーごとのプリフェッチによる自然なバックプレッシャーに強みがあります。

**Amazon SQS は「マネージド Pull キュー」です。** コンシューマーが `ReceiveMessage` で取り出すと、その瞬間から **可視性タイムアウト**の間だけ他のコンシューマーに見えなくなります。処理を終えて `DeleteMessage` を呼んで初めてメッセージが消え、タイムアウト内に消せなかったりクラッシュしたりすると自動的に見えるようになります。つまり「可視性タイムアウトが ACK のリース」です。コンシューマーが取りに行く構造なので、ブローカー主導の push バックプレッシャーはなく、ポーリングや Lambda のイベントソースマッピングで引き出します。

### 1.3 選定フロー

```mermaid
flowchart TD
  A["後からメッセージを読み直したり再生したりする必要があるか?"] -->|"はい"| B["複数のコンシューマーが独立して読むイベントストリームか?"]
  B -->|"はい"| K["Apache Kafka"]
  B -->|"いいえ、作業キューである"| C["複雑なルーティング・遅延・優先度・予約が必要か?"]
  A -->|"いいえ"| C
  C -->|"はい"| R["RabbitMQ Quorum Queue"]
  C -->|"いいえ"| D["AWS マネージドと運用負荷の最小化が優先か?"]
  D -->|"はい"| S["Amazon SQS"]
  D -->|"いいえ"| R
```

実務でよくある失敗は **Kafka を作業キューのように使うこと** と **SQS をイベントストアのように使うこと** です。Kafka トピックにメッセージを入れて「1 回だけ処理」を期待すると、コンシューマーグループの offset コミットのタイミング次第で重複が出て、遅いメッセージ 1 つがパーティション全体を詰まらせます。逆に SQS に「再処理できる必要があるイベント」を入れると、削除や保持切れのメッセージは戻せません。2026 年の Kafka は KIP-932 Share Group で **レコード単位の並列処理**というキューに近いモデルを提供しますが、パーティション・保持・offset というログモデルの上に載っている点は変わらないので、ログとしての性質を理解して使う必要があります。

もう 1 つ、どの製品を選んでも残る問題が **デュアルライト** です。DB のコミットとメッセージの発行を 1 つのトランザクションにできないなら、発行責任を outbox パターンで切り離す必要があります（詳しくは [Transactional Outbox](/ja/posts/transactional-outbox-pattern/)）。リトライの嵐や障害伝播には、[サーキットブレーカーとリトライの実践設計](/ja/posts/circuit-breaker-and-retry-design/) の原則をそのままキューコンシューマーに適用します。

## 2. Apache Kafka 4.4 — イベントストリーミングと KIP-932 Share Group

### 2.1 Kafka 4.4.0 の基準

Apache Kafka 4.4.0 は 2026-10-22 にリリースされました（4.3.0 以降 25 の KIP、963 コミット）。最新のサポートラインは 4.4 / 4.3.2 / 4.2.2 です。

| 項目 | 内容 |
|---|---|
| 4.4.0 リリース | 2026-10-22、25 KIP |
| 4.3.2 リリース | 2026-10-23、tiered storage のサイズ保持とタイムインデックス切り詰めによるデータ損失バグ 2 件を修正 |
| ZooKeeper | 4.0 で削除、KRaft 専用 |
| Java 要件 | ブローカー・Connect は Java 17 以上、クライアントは Java 11 以上、Java 25 対応 |
| 新しいコンシューマーグループプロトコル | KIP-848、4.0 で GA。ブローカーが割り当てを計算し、増分・協調的にリバランス |
| Share Group | KIP-932、4.2 で本番利用可能。4.4.0 で KIP-1191 DLQ を追加 |

### 2.2 従来の Consumer Group のパーティション単位の限界

従来の Kafka Consumer Group では、並列度は **パーティション数** で固定されます。12 パーティションに 20 コンシューマーを付けても 8 つは遊びます。逆にパーティションが 12 個あっても、レコードが特定のキー（巨大な顧客 ID など）に偏れば 1 パーティションだけが熱くなり他は遊びます。パーティション内は offset 順に処理するので、1 つのレコードがリトライで長く掴まれると後ろのレコードも同じコンシューマーで待ちます。チームはキーの変更、パーティション追加、リトライトピックや DLT での回避で対処してきました（[Kafka コンシューマーのリトライと DLQ 実践設計](/ja/posts/kafka-consumer-retry-dlq-design/)）。

### 2.3 KIP-932 Queues for Kafka — Share Group

Share Group は同じトピックを **パーティションではなくレコード単位で分担** します。12 パーティションに Share Consumer を 20 個付けても遊ばずに済みます。主な仕組みは次のとおりです。

- **レコード単位のロック（acquisition lock）**：`poll` で受け取ったレコードは、一定時間他のコンシューマーに見えません。既定は 30 秒（ブローカー設定 `group.share.record.lock.duration.ms`、クライアントは `share.record.lock.duration.ms` で要求し、ブローカーの min/max に収められる）。
- **明示的な ACK 3 種**：処理結果に応じて `ACCEPT`（成功、アーカイブ）、`RELEASE`（一時エラー、再配信対象）、`REJECT`（恒久エラー、再配信しない）を返します。既定は `share.acknowledgement.mode=implicit` で、レコードごとに制御するには `explicit` にして次の poll までに全レコードを ACK する必要があります。
- **配信回数上限**：ロック期限切れや RELEASE のレコードは Available に戻り、配信回数（delivery count）が増えます。既定は `group.share.delivery.count.limit=5`（最小 2、最大 10）で、超えると Archive され配信されなくなります。この値は近似値で、正確な再配信回数を保証するものではありません。
- **SPSO（Share Partition Start Offset）**：パーティションごとに未完了の最小 offset を指し、レコードが完了すると進みます。したがって Share Group は **キーの順序を保証しません**。同じキーのイベント順序が必要なら、従来どおりキーによるパーティション設計の Consumer Group を使います。
- **4.2 で本番利用可能**：4.0 EA → 4.1 プレビューを経て 4.2（2026-02-17）で本番利用可能になりました。4.2 ではロック更新 **RENEW**（KIP-1222）、取得モード `ShareAcquireMode` の `batch_optimized`／`record_limit`（KIP-1206）、Share Group の lag メトリクス（KIP-1226）が入りました。

| 項目 | Consumer Group | Share Group（4.2 以降） |
|---|---|---|
| 処理単位 | パーティション単位の割り当て | レコード単位のロック |
| 並列度の上限 | パーティション数 | パーティション数と無関係にレコード単位 |
| 順序保証 | パーティション内の offset 順 | なし（同時処理、完了順は無関係） |
| 再配信 | offset コミット前の障害や `seek` | ロック期限切れ・RELEASE で自動再配信 |
| Poison Pill 対応 | リトライトピック・DLT（Spring Kafka など） | REJECT、配信上限、4.4 の DLQ |
| 向く用途 | イベントソーシング、順序のあるストリーム処理、CDC | 大量の作業キュー、遅い処理が混在する仕事、パーティション偏りの緩和 |

### 2.4 KIP-1191 — Share Group の DLQ（Kafka 4.4.0）

4.4.0 の Share Group DLQ は、**拒否（REJECT）されたレコードや最大配信回数を超えたレコード** を専用の DLQ トピックへ移します。

- クラスター機能 `share.version` を **2 にアップグレード** すると DLQ が有効になります。
- Share Group の動的設定 `errors.deadletterqueue.topic.name` に DLQ トピック名を指定します（既定 `""`、無効）。
- DLQ トピック名はクラスターの動的設定 `errors.deadletterqueue.topic.name.prefix`（既定 `dlq.`）で始まる必要があります。
- DLQ トピックを自分で作った場合は、そのトピックの動的設定 `errors.deadletterqueue.group.enable` を `true` にします。クラスター設定 `errors.deadletterqueue.auto.create.topics.enable`（既定 `false`）を有効にすると自動作成されます。
- DLQ レコードには既定で、グループ・トピック・パーティション・offset・配信回数といった **元のメタデータのみ** が入ります。元のレコード本体も複製するには `errors.deadletterqueue.copy.record.enable` を `true` にします。

明示的 ACK を使う Java クライアントの例です。

```java
Properties props = new Properties();
props.put("bootstrap.servers", "broker1:9092,broker2:9092");
props.put("group.id", "order-work-share");
props.put("share.acknowledgement.mode", "explicit");
props.put("key.deserializer", "org.apache.kafka.common.serialization.StringDeserializer");
props.put("value.deserializer", "org.apache.kafka.common.serialization.StringDeserializer");

try (KafkaShareConsumer<String, String> consumer =
         new KafkaShareConsumer<>(props, new StringDeserializer(), new StringDeserializer())) {
    consumer.subscribe(List.of("orders.work"));
    while (true) {
        ConsumerRecords<String, String> records = consumer.poll(Duration.ofSeconds(1));
        for (ConsumerRecord<String, String> record : records) {
            try {
                process(record);                                  // 冪等に実装する
                consumer.acknowledge(record, AcknowledgeType.ACCEPT);
            } catch (TransientException e) {
                consumer.acknowledge(record, AcknowledgeType.RELEASE); // 後で再配信
            } catch (PermanentException e) {
                consumer.acknowledge(record, AcknowledgeType.REJECT);  // DLQ 対象
            }
        }
        consumer.commitAsync();
    }
}
```

Share Group の確認には `kafka-share-groups.sh` を使います。

```bash
kafka-share-groups.sh --bootstrap-server broker1:9092 --describe --group order-work-share
```

### 2.5 KIP-848 と Spring 設定例

KIP-848 はブローカーがメンバーの割り当てを計算し、クライアントは増分更新だけを受け取る新しいコンシューマーグループプロトコルです。Kafka 4.0（2025-03-18）で GA になり、従来の classic プロトコルに比べてリバランスがずっと静かです。ただしクライアントの既定は依然として `classic` なので、明示的に有効化します。

```yaml
# application.yml（Spring Kafka 4.x + kafka-clients 4.4.0）
spring:
  kafka:
    bootstrap-servers: broker1:9092,broker2:9092
    consumer:
      group-id: order-consumer
      enable-auto-commit: false
      auto-offset-reset: earliest
      properties:
        group.protocol: consumer          # KIP-848 の新プロトコル
    listener:
      ack-mode: record
      concurrency: 6
```

- `group.protocol=consumer` のグループは `group.consumer.session.timeout.ms`（既定 45000）、`group.consumer.heartbeat.interval.ms`（既定 5000）、`group.consumer.assignors` で動作します。
- Share Group と通常のコンシューマーグループは同じトピックを購読できますが、同じグループ ID を混在させることはできません。作業キューにするトピックは Share Group 専用のグループに分けます。
- 順序が重要なイベント（注文状態遷移など）は Share Group ではなく、キーによるパーティション設計と Consumer Group で処理します。
- リバランスやリトライの落とし穴は [Kafka コンシューマーのリトライと DLQ 実践設計](/ja/posts/kafka-consumer-retry-dlq-design/)、トレース伝播は [OpenTelemetry 分散トレーシング実践設計](/ja/posts/opentelemetry-distributed-tracing-design/) を参照してください。

## 3. RabbitMQ 4.4 — Quorum Queue と 3 つのメッセージ遅延パターン

### 3.1 4.x 以降の標準構成 — Quorum Queue

RabbitMQ 4.x はクラシックキューの古い高可用機能を整理しました。

- **クラシックキューのミラーリングは 4.0 で削除** されました。複製による高可用性が必要なら Quorum Queue を使います。
- **CQv1 ストレージは 4.3.0 で削除** されました。`x-queue-mode` にどの値を設定しても、`x-queue-version` を `1` にしてもキュー宣言が失敗します。4.2 で CQv2 に移行した既存のクラシックキューはそのまま動きます。
- 4.3.0 から `transient_nonexcl_queues`（非永続・非排他クラシックキュー）は既定で無効です。
- **4.4.x の最小 Erlang/OTP は 27.0** で、4.4 は Erlang 28・29 に対応します（Erlang 29 ではポスト量子 TLS 1.3 のグループ `x25519mlkem768` が既定の優先になります）。

**Quorum Queue は Raft 合意に基づく複製キュー** です。既定グループは 3 メンバーで、過半数（2 つ）が生きている必要があります。リーダーが受け取ったメッセージは過半数へ複製されてから確定されるため、ノード 1 台が落ちてもキューは生き残り、メッセージを失わずにリーダーが交代します。欠点は Raft の複製・fsync コストでクラシックキューより遅延が大きく、メンバー数分のストレージを使うことです。

### 3.2 Quorum Queue を使う場面・避ける場面

| 区分 | 基準 |
|---|---|
| 適する | 耐久性が要る作業キュー、順序・優先度・遅延が要る業務メッセージ、DLX で Poison Pill を隔離 |
| メンバー数 | 既定 3。5 ノードで 5 メンバーは書き込み遅延とコストが大きすぎるため通常は 3 |
| キュー数 | 5,000 を大きく超える Quorum Queue は推奨されない（メンバー・Raft 状態のオーバーヘッド） |
| 適さない | 一時的な超低遅延処理、500 万件以上の滞留を常時抱える用途、大規模ファンアウト |
| 代替 | 上記は Streams、パーティションと保持が必要なら Kafka |

4.3 から Quorum Queue は **delivery-limit**（既定 20）を超えた再配信メッセージを DLX へ送るか削除でき、**consumer timeout** で ACK せず長く掴まれたメッセージを回収できます。4.4.0 からは既存キューにも `delivery-limit` ポリシーの変更が反映され、ポリシーを削除すると既定の 20 に戻ります。負の値は「無制限」です。

### 3.3 3 つの遅延パターン — Delayed Message vs Delayed Retry vs Deferred Message

RabbitMQ 4.4 の Quorum Queue は遅延を 3 つの別の意味で扱います。名前は似ていますが目的が違います。

| パターン | 導入 | 指定方法 | 動作 | 解く問題 |
|---|---|---|---|---|
| Delayed Message（発行遅延） | 4.4 | `x-opt-delivery-time`（Unix ms） | 発行時に即ルーティング・複製されるが、指定時刻までコンシューマーに配信されない | 「15 分後に処理」、予約実行、クールダウン |
| Delayed Retry（再配信遅延） | 4.3 | `x-delayed-retry-type`、`-min`、`-max`、または再配信の `x-opt-delivery-time` | 拒否・nack・返却されたメッセージをキュー内で遅延状態に置き、線形バックオフ後に再配信 | 一時的な失敗のリトライ（下流障害・レート制限） |
| Deferred Message（保留・再整列） | 4.4 | AMQP 1.0 の `modified` outcome に `x-opt-deferral-token` と `x-opt-delivery-time` | 前提が整うまでトークン付きで保留し、整ったらトークンで即取り出す | 順序逆転の再整列（Resequencer）、依存処理待ち |

- **Delayed Message** はプラグインなしで Quorum Queue 上で動きます。ルーティングと複製は即時で、confirm も複製完了時点で返りますが、消費可能時刻だけが未来に延びます。遅延中のメッセージも **キュー長の上限に数えられます**。AMQP 1.0 はメッセージアノテーション `x-opt-delivery-time`（timestamp または整数）、AMQP 0-9-1 は `long` ヘッダーで指定します。従来の `rabbitmq_delayed_message_exchange` プラグインのように exchange を変える必要はありません。
- **Delayed Retry** は 4.3 の機能です。遅延は `min(delayed-retry-min × delivery_count, delayed-retry-max)` の線形バックオフで決まります。`x-delayed-retry-type` は `disabled`（既定）、`all`、`failed`、`returned` のいずれかです。注意点として、4.3 から `delivery-limit` は `delivery-count`（失敗した配信試行）を数えるため、AMQP 0-9-1 の `basic.nack(requeue=true)` や consumer timeout による返却は上限に数えられず、**回数制限なしに無限再配信** され得ます。リトライ回数を制限したい場合は、失敗として数えられる返却（`basic.reject`、AMQP 1.0 `modified` の `delivery_failed=true`）を使うか、DLX と TTL によるリトライキューを組み合わせます。
- **Deferred Message** は「今は処理できないが捨てられない」メッセージのための 4.4 機能です。AMQP 1.0 のコンシューマーが `modified` outcome で確定しつつ、`message-annotations` に `x-opt-deferral-token`（最大 256 UTF-8 バイトの文字列）と `x-opt-delivery-time`（期限）を入れます。その後、同じキューのどのコンシューマーでも `flow` performative に `rabbitmq:deferral-tokens` リンクプロパティでトークンを載せて送ると、そのメッセージがバックログより **先に** 配信されます。期限までに誰も取り出さなければ保留が解け、再び全コンシューマーに見えるようになります。RabbitMQ AMQP 1.0 Java クライアント 1.7.0 以上では `context.defer("order-42", Duration.ofHours(1))` と `consumer.claimDeferred("order-42")` が使えます。接続復旧後は未完了の claim を再送する必要があります。

```mermaid
sequenceDiagram
  participant P as Publisher
  participant Q as Quorum Queue
  participant C1 as Consumer A
  participant C2 as Consumer B
  P->>Q: メッセージ発行、x-opt-delivery-time を 15 分後に指定
  Q->>C1: 配信
  Note over C1: 先行注文がまだ完了していない
  C1->>Q: modified で確定、deferral-token order-42 と期限を記録
  Q->>C2: 他のメッセージを配信継続
  C1->>Q: flow 要求に deferral-tokens order-42 を指定
  Q-->>C1: 保留メッセージをバックログより先に配信
  C1->>Q: accepted で確定
  Note over Q: 期限まで未取得なら全コンシューマーへ再公開
```

AMQP 1.0 Java クライアントで発行遅延と保留を使う例です。

```java
// 発行遅延：15 分後に配信
Message delayed = publisher.message(body)
    .annotation("x-opt-delivery-time", Instant.now().plus(Duration.ofMinutes(15)).toEpochMilli())
    .build();
publisher.publish(delayed, ctx -> { /* confirm 処理 */ });

// 保留：前提が整わなければ 1 時間の期限で保留し、整ったら即取得
context.defer("order-42", Duration.ofHours(1));
// 先行注文の完了後
consumer.claimDeferred("order-42");
```

### 3.4 AZ 対応メンバー配置（RabbitMQ 4.4.0）

既定の Quorum Queue のメンバー配置は可用性ゾーン（AZ）を考慮しません。3 つの AZ にノードが分散していても、メンバー 3 つが 1 つの AZ に固まることがあり、その AZ が落ちるとキュー全体が停止します。4.4 はノードタグで AZ を宣言し、メンバーを AZ ごとに均等に配置します。

```conf
# rabbitmq.conf — 全ノードで同じキー、値だけノードの AZ にする
node_tags.az = az1
quorum_queue.member_placement_tag = az
```

```bash
# ポリシーで特定のキューだけに適用することもできる（優先順位：ポリシー > キュー引数 > 設定ファイル）
rabbitmqctl set_policy qq-az-aware "^orders\." \
  '{"member-placement-tag":"az","delivery-limit":10,"delayed-retry-type":"failed","delayed-retry-min":5000,"delayed-retry-max":60000}' \
  --apply-to queues
```

- 指定方法は 3 つです：`rabbitmq.conf` の `quorum_queue.member_placement_tag`、ポリシー／オペレーターポリシーの `member-placement-tag`、キュー引数 `x-member-placement-tag`。優先順位はポリシー > キュー引数 > 設定ファイルです。
- 7 ノード（az1 が 3 台、az2 が 2 台、az3 が 2 台）のクラスターなら、3 メンバーのキューは各 AZ に 1 つずつ配置されます。タグを持つノードが 1 台もなければ警告を出して既定の配置にフォールバックします。タグのないノードは別グループとして扱われます。
- AZ 対応配置では、キューを宣言したクライアントが接続するノードがメンバーになるとは限りません。`queue-leader-locator` はそのままリーダー選択に使われます。`rabbitmq-queues quorum_status` の出力に AZ 列が追加されます。
- 4.4.0 では他に、ネイティブ STOMP（STOMP が AMQP 0-9-1 上に載らなくなる）、AMQP 1.0 Connection Uniqueness（「sole connection」の排他所有、`rabbitmqctl sole_connection_status`）、サーバー命名キューの接頭辞 `x-name-prefix` も追加されました。

## 4. AWS SQS — Standard・FIFO、可視性タイムアウトと部分バッチ失敗

### 4.1 Standard vs FIFO vs High Throughput FIFO

| 項目 | Standard | FIFO | High Throughput FIFO |
|---|---|---|---|
| 順序 | ベストエフォート（保証なし） | MessageGroupId 内で厳密な順序 | MessageGroupId 内で厳密な順序 |
| スループット | ほぼ無制限（自動スケール） | 既定はパーティション当たり 300 TPS（API 操作別）。バッチで毎秒 3,000 メッセージ | リージョンクォータ（例：us-east-1 70,000 TPS、東京 9,000 TPS）。バッチで最大 10 倍 |
| 重複排除 | なし（at-least-once） | 5 分間の重複排除 ID、既定はキュー単位 | 重複排除スコープ `Message group`、スループット上限 `Per message group ID` |
| in-flight 上限 | — | 120,000 | 120,000 |
| 遅延配信 | `DelaySeconds` 最大 15 分 | `DelaySeconds` 最大 15 分（グループ順序に影響） | 最大 15 分 |
| 向く用途 | 大量並列処理、通知 | 順序が重要な注文・在庫イベント | 順序を保ちながら大量処理 |

High Throughput FIFO はコンソール／API で 3 つのオプションを同時に有効にします。`DeduplicationScope=messageGroup`、`FifoThroughputLimit=perMessageGroupId` です。このときスループット上限はキュー全体ではなく **MessageGroupId ごと** にかかるので、グループ ID をどれだけ細かく分けるかが処理量を決めます。バッチを使う場合は同じ `MessageGroupId` のメッセージを 1 バッチにまとめ、`ReceiveMessage` は `MaxNumberOfMessages=10` で受け取り、その receipt handle で `DeleteMessageBatch`・`ChangeMessageVisibilityBatch` をまとめるのが推奨です。なお Standard キューでも `MessageGroupId` を指定するとフェアキュー（fair queues）として動作します。

### 4.2 Visibility Timeout — 既定 30 秒、上限 12 時間

SQS の可視性タイムアウトは「このメッセージを処理中なので他のコンシューマーに見せないでほしい」というリースです。

- 既定は **30 秒** で、キュー単位で変えるか、`ChangeMessageVisibility` でメッセージ単位に変えられます。
- **最初に受信した時点から最大 12 時間（43,200 秒）** です。`ChangeMessageVisibility` で延長し続けても、この 12 時間の上限はリセットされません。残り時間より大きな値を要求するとエラーになります。12 時間で終わらない処理は複数ステップに分けるか、Step Functions などの別のオーケストレーションに任せます。
- タイムアウトが切れるとメッセージは再び見えるようになり、**以前の ReceiptHandle は無効** になります。期限切れ後にその handle で `DeleteMessage` や `ChangeMessageVisibility` を呼ぶと失敗することがあります。
- `ChangeMessageVisibility` で変えた値はメッセージに永続化されません。削除しなかったメッセージを次に受信したときは、キューの元のタイムアウトが適用されます。
- **FIFO** では同じ `MessageGroupId` のメッセージが in-flight の間、後ろのメッセージは見えません。前のメッセージが削除されるかタイムアウトで再び見えるようになってから次が出ます。あるメッセージが 12 時間を使い切ると、そのグループ全体がその間ブロックされます。
- 処理をやめて別のコンシューマーに渡したいときは、`ChangeMessageVisibility` に `0` を指定すると即座に見えるようになります。

### 4.3 ハートビートで可視性を延長する

処理時間がばらつく場合は、最初から長いタイムアウトを取るより、**処理中に定期的に延長** する方が障害時の再配信を早くできます。AWS のドキュメントは、可視性タイムアウトを処理時間に合わせ、長引く可能性があるならハートビートで延長することを勧めています。

```mermaid
sequenceDiagram
  participant W as ワーカー Lambda
  participant Q as SQS FIFO
  participant H as ハートビートループ
  W->>Q: ReceiveMessage 最大 10 件
  Q-->>W: メッセージバッチと ReceiptHandle を返す
  Note over Q: 可視性タイムアウト開始、例 30 秒
  loop 処理中 20 秒ごと
    H->>Q: ChangeMessageVisibility で延長
    Q-->>H: 更新、初回受信基準の 12 時間上限
  end
  alt 正常完了
    W->>Q: DeleteMessageBatch
  else ワーカーがクラッシュ
    Note over Q: 延長が止まりタイムアウト切れ
    Q->>W: 別のコンシューマーへ再配信、重複処理の可能性
  end
```

- **タイムアウトは処理の最大時間より長く** します。処理に 40 秒かかるのに可視性タイムアウトが 30 秒だと、別のコンシューマーが同じメッセージをもう一度受け取り **同時に 2 回処理** します。
- 反面 12 時間を超えて取ることはできず、長く取るとワーカーが落ちたときの再配信がその分遅れます。ハートビート延長は両方のリスクを下げます。
- Lambda のイベントソースマッピングでは、関数タイムアウトを可視性タイムアウトより短くするのが基本です。Lambda は自分のタイムアウトの範囲で処理し切る必要があります。

### 4.4 Lambda の部分バッチ応答とスノーボール防止

Lambda が SQS から最大 10 件を受けて処理するとき、既定の動作は **バッチ内の 1 件が失敗すると成功分まで含めて全部また見える** ことです。すでに処理済みのメッセージを再処理しないために、イベントソースマッピングで `ReportBatchItemFailures` を有効にし、関数は失敗したメッセージ ID だけを返します。

```java
// FunctionResponseTypes = ["ReportBatchItemFailures"] を設定したイベントソースマッピング
public Map<String, Object> handle(SQSEvent event) {
    List<Map<String, String>> failures = new ArrayList<>();
    for (SQSEvent.SQSMessage msg : event.getRecords()) {
        try {
            process(msg);                       // 冪等キーで重複処理を防ぐ
        } catch (Exception e) {
            failures.add(Map.of("itemIdentifier", msg.getMessageId()));
            // FIFO：最初の失敗以降は処理せず、未処理分もすべて失敗として返す
            if (isFifo) {
                for (SQSEvent.SQSMessage rest : remainingAfter(event, msg)) {
                    failures.add(Map.of("itemIdentifier", rest.getMessageId()));
                }
                break;
            }
        }
    }
    return Map.of("batchItemFailures", failures);
}
```

- 応答形式は `{"batchItemFailures":[{"itemIdentifier":"id2"},{"itemIdentifier":"id4"}]}` です。ここに入れたメッセージだけが可視性タイムアウト後に再び見えます。
- **FIFO では最初の失敗で処理を止め、失敗メッセージとまだ処理していない後続メッセージをすべて `batchItemFailures` に返す必要があります**。後続を先に成功させると順序が崩れます。
- `ReportBatchItemFailures` を有効にして応答を返すと、Lambda は **バックオフを適用しません**。例外を投げたときやタイムアウトしたときだけバックオフします。なので「想定内の項目失敗は応答で返し、想定外の全体失敗だけ例外にする」ように分けます。
- **スノーボール（snowball）アンチパターン**：失敗メッセージが再配信され続けるのに DLQ やリトライ上限がないと、そのメッセージが毎回新しいバッチの先頭に混ざり、後ろの正常なメッセージまで一緒に再処理させます。失敗 1 つが雪だるまのようにバッチ全体を巻き込む構造です。キューに **DLQ と `maxReceiveCount`（リドライブポリシー）** を必ず置き、上限に達した失敗メッセージは隔離します。再試行の間に遅延を入れたいなら、失敗項目の可視性タイムアウトを短く調整するか、バックオフを自分で設計します。

## 5. 配信保証、冪等性、順序、DLQ の設計パターン

### 5.1 3 製品の重複・順序・Poison Pill 対応の比較

| 関心事 | Kafka 4.4 | RabbitMQ 4.4 Quorum Queue | Amazon SQS |
|---|---|---|---|
| 既定の配信保証 | at-least-once。consume-process-produce をトランザクションにすれば EOS | at-least-once（手動 ACK、再配信あり） | Standard は at-least-once。FIFO は順序保証、配信は依然 at-least-once |
| 重複が起きる場所 | offset コミット前のクラッシュ、Share Group のロック期限切れ、リトライトピック | ACK 前の接続断、consumer timeout、nack、遅延リトライ | 可視性タイムアウト切れ、部分バッチ再配信、長時間処理 |
| 順序 | パーティション内。Share Group は順序保証なし | 単一キューは基本 FIFO。4.3 から 32 段階の strict priority。再配信・優先度・遅延が混ざると全体順序は崩れ得る | Standard は保証なし。FIFO は MessageGroupId 内で保証 |
| Poison Pill | Consumer Group は標準で DLT なし → リトライトピック、Spring Kafka `DefaultErrorHandler` + `DeadLetterPublishingRecoverer`。Share Group は REJECT・配信上限・4.4 KIP-1191 DLQ | DLX と `delivery-limit`（既定 20）、`x-delayed-retry` でバックオフ | リドライブポリシー `maxReceiveCount` と DLQ、部分バッチ応答 |
| 再処理ツール | 別の replay コンシューマー（offset 指定）、DLQ トピックから再発行 | DLQ（shovel・管理 UI）から元キューへ再発行 | DLQ から元キューへ再発行（コンソール・CLI）、メッセージ移動タスク |

- **重複は正常動作の一部** と考えるのが出発点です。3 製品とも既定は at-least-once で、正確に 1 回の結果はビジネスキー単位の **冪等性** で達成します。`Idempotency-Key` ヘッダー標準、DB の一意制約、条件付き UPDATE の設計は [API 冪等キー実践設計](/ja/posts/idempotency-key-design/) で扱いました。
- **順序が必要な範囲を先に狭めます。** 「全体の順序」が本当に必要なケースは稀です。注文ごと・ユーザーごとの順序で足りるなら、その ID を Kafka のパーティションキー、SQS の MessageGroupId、RabbitMQ のルーティングキーに使い、範囲外の並列度は失いません。
- **DLQ は終着点ではなく待合室** です。DLQ に積むだけで通知・再処理ツール・原因修正の手順がなければ、見えないデータの山になるだけです。

### 5.2 共通パターン — Outbox、冪等キー、DLQ 隔離

メッセージキューを導入するなら、次の 4 つをセットで設計するのが安全です。

1. **Transactional Outbox** — 業務トランザクションと同じ DB トランザクションで outbox テーブルにイベントを書き、ポーラーや CDC がキューへ発行します。デュアルライトをなくし、「コミットしたのに発行されない」を防ぎます（[Transactional Outbox パターン実践設計](/ja/posts/transactional-outbox-pattern/)）。
2. **冪等キー** — メッセージに一意キー（イベント ID・リクエスト ID）を載せ、同じキーを 2 回処理しても結果が 1 回と同じになるようにします。DB の一意制約 `ON CONFLICT DO NOTHING`、Redis `SET NX`、状態遷移の条件付き UPDATE を組み合わせます（[API 冪等キー実践設計](/ja/posts/idempotency-key-design/)）。
3. **リトライ予算と DLQ 隔離** — 一時エラーだけ制限回数・バックオフで再試行し、恒久エラーや上限超過は元のメタデータ（トピック／キュー、パーティション／グループ ID、offset、delivery count、例外クラス名・メッセージ、trace ID）とともに DLQ へ隔離します。外部への受信側は [Webhook 実践設計](/ja/posts/webhook-design/) の署名・再送設計と同じ原則で扱います。
4. **観測と終了** — コンシューマー lag・リトライ回数・DLQ 流入量を指標として見て、デプロイ時は処理中のバッチを終え offset をコミットしてから終了します（[Graceful Shutdown 実践設計](/ja/posts/graceful-shutdown-design/)、[OpenTelemetry 分散トレーシング実践設計](/ja/posts/opentelemetry-distributed-tracing-design/)）。コンシューマー数は lag とパーティション数から調整します（[Kubernetes オートスケーリング実践設計](/ja/posts/k8s-autoscaling-hpa-keda-karpenter-design/)）。

```mermaid
flowchart TD
  A["コンシューマーがメッセージを受信"] --> B["業務ロジックを実行、冪等キーを確認"]
  B --> C{"成功?"}
  C -->|"はい"| D["ACK、offset コミット、DeleteMessage"]
  C -->|"いいえ"| E{"一時エラーでリトライ上限未満か?"}
  E -->|"はい"| F["遅延後に再配信（可視性解放、delayed retry、リトライトピック）"]
  F --> B
  E -->|"いいえ、または上限超過"| G["DLQ へ隔離（元のメタデータ、例外、trace を添付）"]
  G --> H["通知と指標を記録、原因を修正"]
  H --> I["再処理ツールで別キュー・トピックへ速度制限付きで再発行"]
  I --> A
```

- 再処理（リプレイ）は必ず **別経路** で行います。DLQ のメッセージを元キューにそのまま戻すと同じ失敗を繰り返したり、通常トラフィックと混ざったりします。原因を直した後、専用の再処理キュー・トピックへ速度制限付きで流すか、Kafka なら別のコンシューマーグループで DLQ トピックを読んで再発行します。
- DLQ のメッセージには **元の位置とトレース ID** を一緒に残します。Kafka DLT の `kafka_dlt-original-topic/-partition/-offset` ヘッダーのように、「どこから来てどんな例外だったか」がないと再処理できません。
- DLQ 流入量はアラート対象です。0 件が正常で、急に増えたら下流の障害やデプロイによるスキーマ変更をまず疑います。

## 6. 実務のトラブルシューティングと選定チェックリスト

### 6.1 よくある障害 6 種

| 症状 | 原因 | 診断 | 対応 |
|---|---|---|---|
| Kafka のパーティション偏り — 特定パーティションだけ lag が増え続ける | キーの偏り（巨大顧客・特定 ID）、パーティション不足 | パーティション別の `RecordsLagMax` と offset 差を確認 | キーにサブキーやハッシュを追加、パーティション増設、キュー的性格なら KIP-932 Share Group へ移行 |
| Kafka のリバランス連発 — コンシューマーがグループを離れ続ける | `max.poll.interval.ms` 超過（既定 5 分）、バッチ過大、遅い外部呼び出し | コンシューマーログの `LeaveGroup`・`MaxPollIntervalExceeded` | `max.poll.records` を減らす、処理を分割、KIP-848 プロトコルを検討（[Kafka リトライと DLQ](/ja/posts/kafka-consumer-retry-dlq-design/)） |
| RabbitMQ のメモリアラーム・パブリッシャー停止 — キュー滞留 | コンシューマー不在・prefetch 過少・ACK 漏れ、Quorum Queue のディスク使用 | `rabbitmq-diagnostics memory_breakdown`、`rabbitmqctl list_queues name messages messages_unacknowledged consumers`、`blocked` 状態 | prefetch 調整、未 ACK の原因除去、TTL・max-length ポリシー、大量滞留は Streams を検討 |
| RabbitMQ の無限再配信 — `delivery-limit` が効かない | 4.3 から `basic.nack` の requeue と consumer timeout は `delivery-count` に数えない | `rabbitmqctl list_queues` やポリシーの `delivery-limit`、再配信パターンを確認 | 失敗の返却は `basic.reject`・`delivery_failed=true` に、DLX・遅延リトライ設計を見直す |
| SQS の重複処理 — 同じメッセージを 2 つのワーカーが同時処理 | 可視性タイムアウト < 処理時間、ハートビート未実装 | CloudWatch `ApproximateReceiveCount` が 2 以上、処理時間ログ | タイムアウトを処理時間より大きく、`ChangeMessageVisibility` のハートビート、コンシューマーの冪等性 |
| SQS のスノーボール・FIFO グループ停止 — 失敗 1 件がバッチを引きずり続ける | DLQ・`maxReceiveCount` 未設定、FIFO で最初の失敗後に止めていない | DLQ が空、同じメッセージ ID の失敗が繰り返し、そのグループ以降のメッセージが滞留 | DLQ とリドライブポリシー、部分バッチ応答では FIFO は最初の失敗で即停止し未処理分も返す |

### 6.2 選定チェックリスト

導入前に次の質問へ順に答えてみてください。前の答えが後の質問を決めることが多いです。

1. **再生が必要か？** — 保持期間内に読み直す必要があるならログモデル（Kafka）です。SQS と RabbitMQ は ACK・削除済みのメッセージを戻せません。
2. **順序が必要な範囲はどこまでか？** — 全体の順序なら単一パーティション・単一グループ・単一キューで並列度を犠牲にします。多くはエンティティ ID 単位で足ります。
3. **遅延・予約・優先度が必要か？** — RabbitMQ の exchange・優先度・4.3/4.4 の遅延機能が最も細かいです。SQS は `DelaySeconds` 15 分の上限があり、Kafka は遅延が標準機能ではありません。
4. **スループットとキー分布は？** — Kafka はパーティション数、SQS FIFO はグループ ID 数、RabbitMQ はキューとノード数が上限を作ります。
5. **運用体制とコストは？** — Kafka・RabbitMQ はクラスター運用（Erlang、Raft、KRaft、ディスク・監視）が必要で、SQS は AWS 管理です。チームが実際に運用できる製品を選びます。
6. **リトライ・DLQ・冪等性・観測は設計済みか？** — どの製品でも、コンシューマーの冪等性、DLQ と通知、リプレイ手順、トレース伝播がなければ運用で必ず問題になります。

### 6.3 導入前チェックリスト

- [ ] メッセージキー・パーティション・グループ ID のカーディナリティと偏りの可能性を確認した
- [ ] コンシューマーの冪等キーと重複処理のシナリオをテストで検証した
- [ ] リトライ回数・バックオフ・遅延・DLQ・リドライブ上限を決めた
- [ ] DLQ 監視アラートとリプレイ用のツール・手順を作った
- [ ] コンシューマー終了時に処理中バッチを終え offset をコミットすることを確認した
- [ ] 処理時間に対する可視性タイムアウト・consumer timeout・ロック時間を決め、ハートビートを入れた
- [ ] パーティション・グループ・キュー別の lag と DLQ 流入量をダッシュボードに入れた
- [ ] スキーマ変更時に旧バージョンのコンシューマーとの互換性を確認した

メッセージキューは結局、**「失敗してもやり直せて、2 回やっても大丈夫」という約束を作る仕事** です。Kafka のログと Share Group、RabbitMQ の Quorum Queue と遅延パターン、SQS の可視性タイムアウトと部分バッチ応答は、どれもその約束を違う言葉で表しているだけです。製品を選ぶ前に、本当に必要な約束を先に書き出しておけば、残りの選択はずっと楽になります。
