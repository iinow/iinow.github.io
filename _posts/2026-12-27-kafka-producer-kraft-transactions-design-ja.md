---
layout: post
title: "Kafka Producer・KRaft・トランザクション設計：acks=all・べき等性・KIP-890・Spring Kafka 4.2"
summary: "Kafka 4.4 Producerのacks=all・べき等性・バッチ・圧縮の既定値からISRの耐久条件、KRaft 4.xの変更点、KIP-890トランザクションとSpring Kafka 4.2まで整理します。"
image: /img/og/kafka-producer-kraft-transactions-design-ja.png
image_alt: "Kafka Producer・KRaft・トランザクション設計：acks=all・べき等性・KIP-890・Spring Kafka 4.2"
category: 開発
lang: ja
ref: kafka-producer-kraft-transactions-design
permalink: /ja/posts/kafka-producer-kraft-transactions-design/
---

<dl class="facts">
  <div><dt>Kafka</dt><dd>4.4.0</dd></div>
  <div><dt>Spring Kafka</dt><dd>4.2.1</dd></div>
  <div><dt>トランザクション</dt><dd class="long">KIP-890</dd></div>
  <div><dt>既定の acks</dt><dd class="long">acks=all</dd></div>
</dl>

`kafkaTemplate.send()`の一行の後ろには、パーティショナー、バッチバッファ、Senderスレッド、リーダーとISRフォロワー、さらにトランザクションが関わればトランザクションコーディネーターが並んでいます。Kafka 4.xで、この並びの既定値がいくつか変わりました。Javaクライアントは3.0から`acks=all`と`enable.idempotence=true`が既定で、4.0では`linger.ms`の既定値が0から5msに上がり（KIP-1030）、トランザクションプロトコルもKIP-890のサーバー側防御が既定で有効になりました。ZooKeeperモードは4.0で削除され、4.4はKRaftのみをサポートします。

既定値が良くなったからといって「そのまま使えばexactly-once」になるわけではありません。`min.insync.replicas`は依然として1が既定なので、`acks=all`だけではリーダーが1台生きていれば成功を返し、べき等プロデューサーはプロデューサーセッション1つ・パーティション1つの重複しか防ぎません。アプリケーションのリトライやDB書き込みまでは責任を持ちません。本稿の基準バージョンは**Apache Kafka 4.4.0**（2026-10-22、25 KIPs・963 commits）、**4.3.2**（2026-10-23）、**Spring for Apache Kafka 4.2.1**（2026-12-17タグ、12-24 Maven Central公開、`kafka-clients` 4.4.0・Spring Framework 7.1）、**Spring Boot 4.2.1**です。

1章でプロデューサーの送信経路と4.4.0の既定値、2章で`acks=all`・`min.insync.replicas`・ISRが作る耐久条件、3章でバッチ・圧縮・パーティショニングのトレードオフ、4章でKRaft 4.xの運用変更点、5章でKIP-890トランザクションとSpring Kafka 4.2の設定、6章でメトリクス・障害対応・チェックリスト12項目を扱います。コンシューマー側のリトライは[KafkaコンシューマーのリトライとDLQの実務設計](/ja/posts/kafka-consumer-retry-dlq-design/)、スキーマ互換性は[Kafka Schema Registryとイベントスキーマ進化](/ja/posts/kafka-schema-registry-evolution-design/)、DBとの原子性は[Transactional Outbox パターン](/ja/posts/transactional-outbox-pattern/)と[CDC・DebeziumとPostgreSQL論理レプリケーション](/ja/posts/cdc-debezium-postgresql-production-design/)、リトライ設計は[APIの冪等キー実務設計](/ja/posts/idempotency-key-design/)、キュー自体の選択は[メッセージキュー実践設計](/ja/posts/message-queue-kafka-rabbitmq-sqs-design/)にまとめてあります。

## 1. プロデューサーの送信経路と既定値 — 何が既定で保証され、何が保証されないか

### 1.1 `send()`からレスポンスまで

プロデューサーは、`send()`が返す`Future<RecordMetadata>`が完了するまでに長い経路を通ります。呼び出しスレッドはシリアライズとパーティション選択までを行い、実際の送信は別のSenderスレッドがバッチ単位で担当します。

```mermaid
flowchart TB
  APP["send()<br/>KafkaTemplate · KafkaProducer"] --> SER["シリアライズ<br/>key · value Serializer"]
  SER --> PART["パーティション決定<br/>キーがあればハッシュ<br/>なければstickyバッチ"]
  PART --> ACC["RecordAccumulator<br/>パーティション別バッチバッファ · buffer.memory 32MiB"]
  ACC -->|"batch.size到達<br/>またはlinger.ms 5ms"| SND["Senderスレッド<br/>パーティション別ProduceRequest"]
  SND --> LDR["リーダーブローカー<br/>ログへappend"]
  LDR --> ISR["ISRフォロワーの複製<br/>replica.lag.time.max.ms 30秒"]
  ISR -->|"acks=all"| CB["レスポンス · RecordMetadata<br/>オフセット返却 · コールバック"]
  LDR -->|"acks=0 · acks=1"| CB
```

三つの段階がそれぞれ別のタイムアウトと既定値を持ちます。呼び出しスレッドはメタデータ待ちやバッファ待ちで`max.block.ms`（60秒）までブロックし、Senderスレッドはリクエストごとに`request.timeout.ms`（30秒）を持ち、`send()`呼び出しから成功・失敗報告までの上限が`delivery.timeout.ms`（120秒）です。ドキュメントは`delivery.timeout.ms`が`request.timeout.ms`と`linger.ms`の合計以上でなければならないと明記しています。120秒、30秒、5msの既定値には余裕がありますが、`request.timeout.ms`を60秒に上げたり`linger.ms`を大きくしたりするなら、この不等式から確認します。

### 1.2 Javaクライアント4.4.0の既定値

| 設定 | 既定値 | 意味と注意点 |
|---|---|---|
| `acks` | `all` | リーダーがISR全体の確認を待ちます。3.0から既定 |
| `enable.idempotence` | `true` | PIDとシーケンス番号でリトライ中の重複を防ぎます。3.0から既定 |
| `max.in.flight.requests.per.connection` | `5` | ブローカーはプロデューサーごとに最大5バッチを記憶するため、5を超えると順序保証が崩れ得ます |
| `retries` | `2147483647` | 実質無制限。ドキュメントは`delivery.timeout.ms`でリトライ上限を管理するよう勧めます |
| `delivery.timeout.ms` | `120000`（2分） | `send()`から成功・失敗報告までの全体上限 |
| `request.timeout.ms` | `30000`（30秒） | リクエスト1つの応答待ち時間 |
| `max.block.ms` | `60000`（1分） | `send()`・`partitionsFor()`・トランザクションメソッドのブロック上限 |
| `linger.ms` | `5` | 4.0（KIP-1030）で0から5に変更 |
| `batch.size` | `16384` | パーティション別バッチ上限（バイト） |
| `buffer.memory` | `33554432`（32MiB） | バッチバッファ全体。不足すると`max.block.ms`までブロックします |
| `compression.type` | `none` | ブローカー・トピック側の既定は`producer`（プロデューサーのコーデックを維持） |
| `max.request.size` | `1048576`（1MiB） | リクエスト1つの上限。トピックの`max.message.bytes`（既定1048588）と併せて見ます |
| `partitioner.adaptive.partitioning.enable` | `true` | 遅いパーティションを避けてバッチを送ります。均等配分が必要なら`false` |
| `metadata.max.age.ms` / `metadata.max.idle.ms` | `300000`（5分） | メタデータ更新と、アイドルトピックのメタデータ期限切れ |
| `retry.backoff.ms` / `retry.backoff.max.ms` | `100` / `1000` | リトライバックオフの開始値と上限（±20%ジッター） |
| `connections.max.idle.ms` | `540000`（9分） | アイドル接続の整理 |
| `transactional.id` | `null` | 指定するとべき等性が暗黙に有効化されます。既定ではトランザクションにブローカー3台以上が必要 |

### 1.3 既定値が変わった地点とクライアントによる差

近年に既定値が動いた箇所を押さえておくと、既存コードを読むときに戸惑いません。

- **`enable.idempotence=true`・`acks=all`**：Kafka 3.0からJavaクライアントの既定値です。2.xから移行したコードに`acks=1`や`retries=0`が残っていると、べき等性は黙って無効になります。ドキュメントのとおり、**衝突する設定があって`enable.idempotence`を明示していなければべき等性は無効化**され、明示的に`true`を入れたのに衝突する場合は`ConfigException`で起動が失敗します。
- **`linger.ms` 0→5**：Kafka 4.0のKIP-1030です。ドキュメントは「バッチが大きくなり効率が上がり、遅延は同等か下がる」と説明しますが、遅延に敏感なサービスは`linger.ms=0`を明示して3.xと同じ挙動にします。
- **Java以外のクライアント**：librdkafkaベースのクライアント（`confluent-kafka` 2.x、Go、Node.js `node-rdkafka`など）は`enable.idempotence=false`、`max.in.flight.requests.per.connection=1000000`、`batch.size=1000000`、`delivery.timeout.ms=300000`（5分）が既定です。`acks`は`all`が既定ですが`max.in.flight`が1,000,000なのでリトライで順序が崩れ得るため、`enable.idempotence=true`を**明示**する必要があります。なおConfluentのPython Client 4.4 Preview（Rustコア）は、Javaクライアントのプロパティ名と既定値（`enable.idempotence=true`、`batch.size=16384`、`max.in.flight.requests.per.connection=5`）に合わせるとドキュメントに書かれています。またlibrdkafkaの`isolation.level`既定値は`read_committed`、Javaクライアントは`read_uncommitted`なので、言語を混ぜるとコンシューマーの既定値からして違います（5.3節）。

### 1.4 べき等プロデューサーが保証する範囲

| 保証 | 範囲 | 範囲外 |
|---|---|---|
| ブローカーへの重複書き込み | 同一プロデューサーセッション（PID）・同一パーティションでリトライが生む重複と順序の入れ替わりをシーケンス番号で除去 | アプリが自ら`send()`を呼び直すこと、コンシューマーリバランス後の再処理 |
| 順序 | `max.in.flight.requests.per.connection ≤ 5`のときパーティション内の順序を維持 | キーが違えば別パーティションなので全体順序はない |
| トランザクション | `transactional.id`で複数パーティションと`__consumer_offsets`までを1トランザクションとしてコミット・ロールバック | DB書き込み、HTTP呼び出し、メール送信 |

要するに、べき等プロデューサーは「同じセッションのリトライ」を消す仕組みで、exactly-once処理はこれにトランザクションとべき等な副作用（またはOutbox）が加わって初めて成立します。この境界は5.5節で再び扱います。

## 2. `acks=all`・`min.insync.replicas`・ISR — 耐久性の実際の条件

### 2.1 `acks`の三つの値

| 値 | リーダーの挙動 | 損失の可能性 | 使う場面 |
|---|---|---|---|
| `0` | 応答を待たずソケットバッファに書いて終わり | ブローカー障害・ネットワーク断で損失。オフセットは常に-1 | ログ・メトリクスなど損失を許容するデータ |
| `1` | リーダーのログに書いただけで応答 | 応答直後にリーダーが落ち、フォロワーが複製できなければ損失 | 遅延に敏感で損失を許容できるケース |
| `all`（= `-1`） | ISR全体が確認してから応答 | ISRに1台でも生きていれば損失なし | 既定。注文・決済などすべての業務データ |

`acks=all`は「全レプリカ」ではなく「現在のISR全体」の確認を待ちます。3レプリカのうち1台がすでにISRから外れていれば、残り2台が確認した時点で成功です。ここに`min.insync.replicas`が次の条件を加えます。

### 2.2 `min.insync.replicas`の既定1という罠

`min.insync.replicas`は`acks=all`のときに成功に必要な最小ISR数で、**トピック・ブローカーの既定値は1**です。3レプリカのトピックでフォロワー2台が抜けてISRがリーダー1台だけになっても、`min.insync.replicas=1`なら`acks=all`の書き込みはそのまま成功します。そのリーダーが落ちれば、その間の書き込みは失われます。運用標準は3レプリカ + `min.insync.replicas=2` + `acks=all`の組み合わせです。Kafkaの公式ドキュメントも、この組み合わせを「過半数のレプリカが書き込みを保持して初めてプロデューサーが成功を報告し、コンシューマーに見える」と説明しています。

`min.insync.replicas`が守るものは二つです。第一に書き込み成功の条件。第二に、`acks`の設定にかかわらず**コンシューマーに見える前にISR全体への複製と`min.insync.replicas`条件の充足が必要**だという点です。またKafka 4.xでEligible Leader Replicas（ELR）を有効にするとこの設定の意味が変わるとドキュメントに明記されているので、ELRを使うクラスターは別途ドキュメントを確認します。

ISRはリーダーが判断します。フォロワーが`replica.lag.time.max.ms`（既定30000ms、30秒）の間にfetchを送らない、あるいはリーダーのLEOに追いつかないとISRから外れます。`replica.fetch.wait.max.ms`（既定500ms）はこれより十分短くないと、低トラフィックのトピックでISRが不必要に揺れます。

### 2.3 二つの失敗：`NotEnoughReplicas`と`NotEnoughReplicasAfterAppend`

`acks=all` + `min.insync.replicas=2`でISRが1台に縮むと、プロデューサーはリトライの末に例外を受けます。ドキュメントは`NotEnoughReplicas`と`NotEnoughReplicasAfterAppend`を区別しています。

```mermaid
flowchart TB
  W["acks=all ProduceRequestが到着"] --> ISR{"現在のISR数 ≥<br/>min.insync.replicas?"}
  ISR -->|"いいえ"| E1["NotEnoughReplicas<br/>記録前に拒否 · リトライ後TimeoutException"]
  ISR -->|"はい"| AP["リーダーがappendしISR複製を待機"]
  AP --> OK{"複製完了前にISRが<br/>基準を下回った?"}
  OK -->|"いいえ"| S["成功レスポンス · RecordMetadata"]
  OK -->|"はい"| E2["NotEnoughReplicas<br/>AfterAppend<br/>レコードが残っている可能性"]
```

`NotEnoughReplicasAfterAppend`は、リーダーがレコードをappendした後、応答する前にISRが基準を下回ったケースです。プロデューサーから見れば失敗ですが、レコードはリーダーのログに残っていて後からコミットされる可能性があります。そのため、リトライしたり「失敗＝記録されていない」を前提に別経路を取ったりすると重複が生まれます。どちらの例外もリトライ可能な一時的エラーなので、`retries`（既定2147483647）と`delivery.timeout.ms`（120秒）の範囲でリトライし、最終的に`TimeoutException`になります。リトライの余地を増やすために`retries`を下げる理由はなく、`delivery.timeout.ms`とISRの回復速度を見ます。

### 2.4 `unclean.leader.election.enable`とKRaft

ISRにいないフォロワーをリーダーに上げて書き込みを再開させる設定が`unclean.leader.election.enable`で、既定値は`false`です。`false`なら過半数がいないときパーティションは読み書きを止めます（可用性の喪失）。`true`なら可用性は戻りますが、ISR外のレプリカにしかなかったデータは失われます。注文・決済データでは`false`を維持するのが安全です。

KRaftの注意点がドキュメントにあります。**KRaftモードでこの設定を動的に有効にすると**、不潔リーダー選出スレッドが周期（既定5分）で動くまで待つ必要があり、すぐ選出したい場合は`kafka-leader-election.sh`の`unclean`オプションを実行します。ZooKeeper時代のように即時反映されると仮定すると、障害対応中に時間を失います。

関連する既定値も併せて見ます。`producer.id.expiration.ms`は既定86400000（1日）で、ドキュメントは「`delivery.timeout.ms`以上に設定するとリトライ中の期限切れとそれによる重複を防ぐ助けになる」と書きます。プロデューサーが長く何も書かずにリトライする稀な経路が疑わしいときは、この値も確認します。

### 2.5 トピック作成と確認

運用では`min.insync.replicas`をトピックごとに明示します。Kafka 4.3からは`num.partitions`と`default.replication.factor`の適用経路が整理されました（KIP-1211）が、どちらも既定は1なので、トピック作成時に-1（自動）でない限り明示するのが良い習慣です。

```bash
bin/kafka-topics.sh --bootstrap-server localhost:9092 --create --topic orders.incoming \
  --partitions 12 --replication-factor 3 \
  --config min.insync.replicas=2 --config compression.type=producer

bin/kafka-configs.sh --bootstrap-server localhost:9092 --entity-type topics \
  --entity-name orders.incoming --alter --add-config min.insync.replicas=2
```

既存トピックの設定は`kafka-topics.sh --describe`や`kafka-configs.sh --describe`で確認します。`min.insync.replicas`は動的に変更できるので、トピックの既定を2に上げ、例外のトピックだけ下げる運用が管理しやすいです。

## 3. バッチ・圧縮・パーティショニング — スループットと遅延のトレードオフ

### 3.1 `linger.ms`・`batch.size`・`delivery.timeout.ms`の予算

`linger.ms`と`batch.size`は「どこまで溜めてから1回で送るか」を決めます。バッチが`batch.size`に達すれば`linger.ms`を待たずにすぐ出て行き、足りなければ`linger.ms`まで待ちます。4.0で`linger.ms`の既定が5msになったことで、設定なしでも小さなバッチがある程度まとまります。遅延予算が厳しいときは`linger.ms=0`にして、`batch.size`を大きくする代わりに毎秒のリクエスト数とブローカー負荷を併せて見ます。

呼び出しスレッドがブロックする場所は二つです。第一に、`buffer.memory`（32MiB）が一杯になってSenderが空けるのを待つ間。第二に、メタデータがないとき待つ間です。どちらも`max.block.ms`（60秒）で束ねられ、超えると`BufferExhaustedException`や`TimeoutException`が起きます。プロデューサーのインスタンスを多く立てる場合やレコードが大きい場合は、`buffer.memory`を増やすか`batch.size`を大きくしてリクエスト数を減らします。

`flush()`は残ったバッチを即座に外へ出しますが、共有プロデューサーを使う別スレッドの遅延を増やします。リクエストごとにすぐ確認が必要なら`send()`の`Future.get(timeout)`を使い、スレッドごとにプロデューサーが必要ならSpring Kafkaでは`producerPerThread`を見ます（5.4節）。

### 3.2 圧縮コーデック

`compression.type`は**バッチ単位**に適用されます。バッチが小さいと圧縮率も下がります。プロデューサーの既定は`none`、トピックの既定は`producer`で、プロデューサーが選んだコーデックをそのまま保持します。ブローカー・トピック側で別の値に強制するとブローカーが再圧縮するため、往復のコストがかかります。

| コーデック | 既定レベル | 特徴 | 向く場面 |
|---|---|---|---|
| `none` | — | CPUゼロ、ネットワーク・ディスク最大 | 私設ネットワークで容量に余裕があり遅延だけが重要な場合 |
| `gzip` | `compression.gzip.level` `-1`（既定レベル） | 互換性が良く遅い。圧縮率は中〜高 | 他のツールがgzipしか受け付けない場合 |
| `snappy` | — | 速いが圧縮率は低い | レガシー互換 |
| `lz4` | `compression.lz4.level` `9`（1〜17） | 速度と圧縮率のバランス | 遅延に敏感な高スループット |
| `zstd` | `compression.zstd.level` `3`（-131072〜22） | 圧縮率と速度のバランスが良く、3.x以降は事実上の既定選択 | JSONイベントストリーム、コスト削減 |

`zstd`の既定レベルは`3`で、負の範囲（-131072〜22）は速度優先のレベル割り当てに使われます。`lz4`の既定が`9`（許容1〜17）である点も覚えておきます。JSONイベントのように繰り返しが多いペイロードは、バッチ単位の`zstd`だけでも保存・転送量が大きく減り、圧縮率はプロデューサーメトリクス`compression-rate-avg`（圧縮後／圧縮前）で確認します。

### 3.3 パーティショナー

| 選択 | 挙動 | 注意点 |
|---|---|---|
| 既定（キーあり） | `murmur2`ハッシュでパーティション選択 | 同じキー＝同じパーティション＝パーティション内順序を維持。キーが偏ればパーティションも偏る |
| 既定（キーなし） | stickyバッチ：1つのパーティションに`batch.size`バイト溜まるまで送り続け、次へ移る | 全体順序はない。ラウンドロビンよりバッチが大きく、ブローカー負荷が分散する |
| `RoundRobinPartitioner` | キーに関係なく順番に1件ずつ | 既知の偏り問題（KAFKA-9965）。新しいコードには既定のstickyを勧める |
| `partitioner.ignore.keys=true` | キーがあってもハッシュを使わない | 同じキーの順序保証が消える |
| `partitioner.rack.aware=true` + `client.rack` | 同じラックのリーダーを持つパーティションへstickyバッチ | ラック間トラフィックを削減。キーありのレコードはハッシュ経路 |

`partitioner.adaptive.partitioning.enable`は既定`true`で、応答が遅いブローカーのパーティションへは少なめに送るよう調整します。パーティション間の均等配分が契約条件なら、この値を`false`にして遅いブローカーの影響を受け入れます。

パーティション数は後から増やせますが、キーとパーティションの対応が変わります。パーティション数を変えると同じキーが別パーティションに行き順序が切れるので、キーベースのトピックは最初に余裕をもってパーティション数を決めます。

### 3.4 ワークロード別の設定例

```properties
# Kafka 4.4.0 Javaクライアント — 既定値から変えるものだけ
bootstrap.servers=kafka-1:9092,kafka-2:9092,kafka-3:9092
acks=all
enable.idempotence=true
linger.ms=20
batch.size=32768
compression.type=zstd
delivery.timeout.ms=120000
request.timeout.ms=30000
max.block.ms=60000
buffer.memory=67108864
max.in.flight.requests.per.connection=5
```

| 目的 | 変える値 | 理由 |
|---|---|---|
| 低遅延（注文・決済API） | `linger.ms=0`、`batch.size=16384`、`compression.type=lz4` | バッチ待ちをなくし、リクエスト1つの小さな遅延を削ります。呼び出しスレッドでは`send()`だけして、結果は非同期コールバックか`Future`で受けます |
| 高スループット（ログ・イベント） | `linger.ms=20〜50`、`batch.size=65536〜262144`、`buffer.memory=64〜128MiB`、`compression.type=zstd` | リクエスト数を減らしてブローカーのCPU・ネットワークを節約します |
| 耐久最優先 | `acks=all` + トピック`min.insync.replicas=2`・RF 3、`delivery.timeout.ms`は維持 | 2章の組み合わせ。`retries`は既定（無制限）のまま |
| トランザクション | 固有の`transactional.id`、`transaction.timeout.ms=60000` | 5章を参照。`max.block.ms`の範囲でコーディネーターを待ちます |

## 4. KRaft 4.xの運用変更点 — 4.0から4.4まで

### 4.1 リリース年表

| バージョン | 日付 | 本稿に関わる変更 |
|---|---|---|
| 4.0.0 | 2025-03-18 | ZooKeeper削除（KRaft専用）、KIP-890トランザクションプロトコルv2が既定で有効、`linger.ms` 5（KIP-1030） |
| 4.1.0 | 2025-09-02 | Share groups（KIP-932）プレビュー、静的クォーラムから動的クォーラムへの移行をサポート |
| 4.2.0 | 2026-02-17 | Share groups GA（KIP-932）、RENEW ackタイプやshareコンシューマーメトリクスなど |
| 4.2.1 | 2026-05-30 | Share group経路のデッドロック修正（KAFKA-20505） |
| 4.2.2 | 2026-09-29 | 4.2系パッチ（33件） |
| 4.3.0 | 2026-05-22 | KIP-1211（`num.partitions`・`default.replication.factor`の適用を一貫化）、KIP-1219（KRaft Fetchのバイト上限）、KIP-1235（`remote.log.metadata.topic.min.isr`） |
| 4.3.1 | 2026-06-25 | Streams RocksDBネイティブメモリリーク修正（KAFKA-20616） |
| 4.3.2 | 2026-10-23 | 階層型ストレージのデータ損失修正2件（KAFKA-20732、KAFKA-20979）、CVEパッチ |
| 4.4.0 | 2026-10-22 | 25 KIPs・963 commits。`bootstrap.resolve.timeout.ms`、`TxnOffsetCommit` v6、コントローラー登録解除、`broker.id` deprecatedなど |

### 4.2 4.4.0の運用に関わる変更

| KIP | 内容 | 運用上の意味 |
|---|---|---|
| KIP-1232 | `broker.id` deprecated | `node.id`を使います。5.0で削除予定で、階層型ストレージのプラグインにも`node.id`が渡されます |
| KIP-1170 | `kafka-storage`でフォーマットしたディレクトリの前方互換を廃止 | ブローカーはディレクトリをフォーマットしたツールと**同じか新しいバージョン**である必要があります。`--release-version`には関係しません |
| KIP-909 | `bootstrap.resolve.timeout.ms`（既定0） | 0は従来の同期解決、正の値は非同期解決です。コンストラクターは即時に返り、失敗は後から`BootstrapResolutionException`として現れます。Streams・Connectは未対応で、この機能はevolving段階です |
| KIP-1319 | `TxnOffsetCommit` v6 | トピック名の代わりにトピックID、`GenerationId`→`GenerationIdOrMemberEpoch`、`GROUP_ID_NOT_FOUND`・`STALE_MEMBER_EPOCH`・`UNKNOWN_TOPIC_ID`のような細分化されたエラーコード |
| KIP-1312 | コントローラー登録解除 | `kafka-cluster.sh unregister-controller`、`kafka-metadata-quorum.sh remove-controller --unregister`。エラーコード`CONTROLLER_ID_NOT_REGISTERED`（136）、メタデータ4.4-IV2が必要 |
| KIP-1220 | `kafka-cluster.sh api-versions` | `--bootstrap-server`と`--bootstrap-controller`の両方を受け付けます。`kafka-broker-api-versions.sh`はdeprecatedで、次のメジャーで削除されます |
| KIP-1241 | 階層型ストレージのアップロード遅延 | `remote.copy.lag.bytes`（既定-1、`local.retention.bytes`から算出）と`remote.copy.lag.ms`（既定0＝即時アップロード可）で重複アップロードを減らします |
| KIP-1191 | Share groupsのDLQ | 機能を`share.version=2`に上げたあと、`errors.deadletterqueue.topic.name`など`errors.deadletterqueue.*`を設定します。既定のDLQ接頭辞は`dlq.` |
| KIP-1242 | 誤ルーティングされた接続の検出 | クライアントがクラスター・ノード情報を送ります。`metadata.cluster.check.enable`は既定`true`、ブローカーが4.4未満なら検査しません |
| KIP-1291 | `/proc/self/io`の7項目をJMXで公開 | `linux-disk-rchar`・`-wchar`・`-syscr`・`-syscw`・`-cancelled-write-bytes`が加わり、ページキャッシュのヒット率や書き込み増幅を計算できます |
| KIP-892 | Kafka Streamsのトランザクショナル・ステートストア | `enable.transactional.statestores`は既定`false`。有効にするとエラー時にストアを丸ごと空にせず、未コミットの書き込みだけを戻します |

アップグレードノートにはこのほか、プロトコルメッセージのデコード上限（配列・コレクション1,000,000要素、タグフィールド10,000個を超えると割り当て前に拒否）、OAUTHBEARER JWT検証のfail-fast（JWKS URLがあるのに`sasl.oauthbearer.expected.audience`・`expected.issuer`がないと起動に失敗し、回避には`sasl.oauthbearer.allow.unverified.audience`・`issuer`を`true`にする）、ACLホストパターンのCIDR表記（KIP-1276、4.4-IV1）があります。OAUTHBEARERを使うクラスターは4.4へ上げる前にこの2つの設定を先に確認します。

### 4.3 動的コントローラークォーラムとツールの変更

Kafka 4.xはKRaftのみなので、コントローラークォーラムがそのままクラスターの可用性の限界です。クォーラムの構成は二つあります。

- **静的クォーラム**（`kraft.version=0`）：すべてのブローカー・コントローラーの設定に、`controller.quorum.voters`としてコントローラー全体のホスト・ポートを書きます。コントローラーを追加・削除するには全ノードの設定を変えます。
- **動的クォーラム**（`kraft.version=1`）：投票者の集合がメタデータログとスナップショットに保存され、ノードは`controller.quorum.bootstrap.servers`でリーダーを見つけます。`bootstrap.servers`のように「一部だけ書けばよい」リストです。Kafka 4.1で静的クォーラムから動的クォーラムへの移行が可能になり、その際は`controller.quorum.voters`を外して`controller.quorum.bootstrap.servers`を全ノードに入れます。4.4ではKIP-1312により、登録解除したコントローラーをメタデータから削除できます。

新しいクラスターをフォーマットするとき、`controller.quorum.voters`がなく`--standalone`、`--initial-controllers`、`--no-initial-controllers`のいずれかを使うと、動的クォーラムとしてフォーマットされます。`kraft.version`は`kafka-features.sh --bootstrap-controller ... describe`の`FinalizedVersionLevel`で確認します。0なら静的、1以上なら動的です。

```bash
# 4.4へのアップグレードを確定（ローリング再起動が終わったあと）
bin/kafka-features.sh --bootstrap-server localhost:9092 upgrade --release-version 4.4
# 動的クォーラムへ移行するならkraft.versionだけを上げる
bin/kafka-features.sh --bootstrap-server localhost:9092 upgrade --feature kraft.version=1
```

### 4.4 アップグレード手順とKRaft CLI

```mermaid
flowchart TB
  M["アップグレード計画"] --> ZK{"ZooKeeperモード?"}
  ZK -->|"はい"| MIG["KRaftへ移行<br/>3.9.xを経由"]
  ZK -->|"いいえ"| VER["現在のフィーチャーバージョンを確認<br/>kafka-features.sh describe"]
  MIG --> VER
  VER --> ROLL["ブローカーを1台ずつローリング再起動<br/>4.4.0バイナリに差し替え"]
  ROLL --> FMT["アップグレードを確定<br/>kafka-features.sh upgrade<br/>--release-version 4.4"]
  FMT --> KRAFT{"kraft.version ≥ 1?"}
  KRAFT -->|"いいえ"| DYN["動的クォーラムへ移行<br/>controller.quorum.<br/>bootstrap.servers"]
  KRAFT -->|"はい"| DONE["完了<br/>4.4機能 · メタデータバージョンを使用"]
  DYN --> DONE
```

4.4.0のアップグレードノートの条件をそのまま挙げると次のとおりです。4.4はKRaftモードのみをサポートし、ZooKeeperクラスターは先にKRaftへ移行する必要があります。ソフトウェア・メタデータバージョンは3.3.x以上が必要で、3.3.x未満のKRaftクラスターは3.9.xを経由します。ブローカーを1台ずつ上げて動作を確認し、`kafka-features.sh upgrade --release-version 4.4`で確定します。このバージョンはメタデータの変更があるため（`IBP_4_4_IV2`）、**メタデータのダウングレードはサポートされません**。

| 作業 | コマンド |
|---|---|
| フィーチャー・メタデータバージョンの確認 | `bin/kafka-features.sh --bootstrap-controller localhost:9093 describe` |
| クォーラムの状態・リーダー・ハイウォーターマーク | `bin/kafka-metadata-quorum.sh --bootstrap-server localhost:9092 describe --status` |
| ブローカー・コントローラーのAPIバージョン（4.4+） | `bin/kafka-cluster.sh api-versions --bootstrap-server localhost:9092` |
| コントローラーの登録解除（4.4+） | `bin/kafka-cluster.sh unregister-controller` |
| アップグレードの確定 | `bin/kafka-features.sh --bootstrap-server localhost:9092 upgrade --release-version 4.4` |

4.3.2で直った2件も運用では覚えておく価値があります。`KAFKA-20732`は、リーダー選出直後に`highestOffsetInRemoteStorage`が-1のままの間にサイズベースの保持がローカル・リモート両方から保持期間内のデータを消していた問題、`KAFKA-20979`はブローカー再起動を挟んで時間インデックスが切り詰められ、時間ベースの保持が消してはいけないセグメントを消していた問題です。階層型ストレージを使い`retention.bytes`をトピック上限近くに置いているなら、4.3.2・4.4.0以降へ上げます。

## 5. トランザクション・EOS・KIP-890とSpring Kafka 4.2

### 5.1 トランザクションの経路と既定値

トランザクショナル・プロデューサーは`transactional.id`で識別されます。同じ`transactional.id`を使うプロデューサーが新しく始まると、コーディネーターが前のインスタンスをフェンスするので、ゾンビインスタンスが遅れて送ったレコードは`ProducerFencedException`で拒否されます。`transactional.id`を指定すると`enable.idempotence`が暗黙に有効になり、既定ではブローカー3台以上が必要です（`transaction.state.log.replication.factor`の既定は3）。

| 項目 | 既定値 | メモ |
|---|---|---|
| `transaction.timeout.ms` | `60000`（1分） | 最初のパーティションがトランザクションに加わった時点から計算。コーディネーターはこの時間が過ぎるとトランザクションを強制中断します |
| `transaction.max.timeout.ms` | `900000`（15分） | ブローカー設定。クライアント要求が大きいと`InvalidTxnTimeoutException` |
| `transactional.id.expiration.ms` | `604800000`（7日） | トランザクション状態の更新がないとき`transactional.id`を期限切れにします。進行中のトランザクションは期限切れになりません。読み取り専用設定 |
| `transaction.remove.expired.transaction.cleanup.interval.ms` | `3600000`（1時間） | 期限切れトランザクションの掃除周期 |
| `transaction.state.log.num.partitions` | `50` | `__transaction_state`のパーティション数。デプロイ後に変更しません |
| `transaction.state.log.replication.factor` | `3` | クラスターがこの値より小さいと内部トピックの作成が失敗します |
| `transaction.state.log.min.isr` | `2` | ブローカー既定値。開発用`config/server.properties`は1に下げています |
| `transaction.two.phase.commit.enable` | `false` | プロデューサー設定。`true`ならブローカーはこのクライアントのトランザクションを期限切れにしません |

`transactional.id.expiration.ms`の既定値が**7日**という点はよく間違えられます。1日なのは`producer.id.expiration.ms`（プロデューサーIDの期限切れ）の既定値で、トランザクションIDの期限切れは7日です。Spring Kafkaの`maxAge`を選ぶときの基準になるのがこの7日です（5.4節）。

```mermaid
sequenceDiagram
  participant P as Producer
  participant TC as Transaction Coordinator
  participant L as Partition Leader
  participant C as read_committed Consumer
  P->>TC: InitProducerId(transactional.id)
  TC-->>P: producerId · epoch
  P->>P: beginTransaction()
  P->>L: Produce(epoch · records)
  L->>TC: 最初のProduceでパーティションを暗黙に追加
  TC-->>L: 追加完了
  L-->>P: acks=all応答
  P->>TC: TxnOffsetCommit(コンシューマーオフセット)
  TC-->>P: オフセットコミットを予約
  P->>TC: EndTxn(commit)
  TC->>L: WriteTxnMarkers(commit marker)
  TC-->>P: 次のepochを付与
  L-->>C: LSOが前進しレコードが可視に
```

トランザクションマーカーは各パーティションのログに実際に記録されるコントロールレコードです。オフセットを1つ消費しますが、コンシューマーには配信されません。そのためトランザクションを使うパーティションはオフセットが連続せず、オフセット差でレコード数を数えると数が合いません。`__consumer_offsets`も同じログなので、この注意点はそのまま当てはまります。

### 5.2 KIP-890サーバー側防御 — epoch増加と暗黙のパーティション追加

Kafka 4.0から**Transactions Server-Side Defense（KIP-890）**がサーバーで既定有効になります。旧プロトコルの二つの穴をサーバーがふさぎます。

- **トランザクションごとのepoch増加**：コミット・アボートマーカーを書くたびにプロデューサーepochを上げます。トランザクションを`(producerId, epoch)`で一意に識別するので、ネットワーク遅延で遅れて届いた前のトランザクションのレコードや`EndTxn`が次のトランザクションに混ざりません。古いepochのパケットはフェンスされます。
- **暗黙のパーティション追加**：新しいクライアントは`AddPartitionsToTxn`を明示的に送りません。トランザクションの最初の`Produce`がパーティションを暗黙に追加します。パーティション追加前に書いてトランザクションを宙ぶらりんにする（hanging transaction）バグっぽいクライアントをなくします。

古いクライアントはどうなるのか。KIP-890は3段階で設計されました。第1段がトランザクション状態レコードのflexibleフィールドとKIP-360のプロデューサーID作業、第2段がepoch増加と暗黙のパーティション追加（4.0以降のクライアント）、第3段が古いクライアント向けの検証です。古いクライアントのProduceを受けたリーダーは、トランザクションが進行中かをコーディネーターに`AddPartitionsToTxn`の`verifyOnly`モードで確認してから記録します。このリクエストバージョンはサーバー内部専用で`CLUSTER`権限が必要であり、クライアントが直接使うことはできません。

プロトコルの有効化は`transaction.version`フィーチャーフラグで行います。Kafka 4.0からサーバーで自動的に有効で、明示的に有効にするには`transaction.version=2`に上げます。4.0以上のプロデューサークライアントはサーバーで有効なら新プロトコルを使い、クライアントを再起動しなくても次の接続（または再接続）時に動的に上がります。ただしトランザクションの途中では上がらず、次のトランザクションから適用されます。ダウングレードも安全で同じように動きます。

性能特性も変わります。以前はクライアントが`AddPartitionsToTxn`を送りサーバーが検証する2回の呼び出しでしたが、新プロトコルはサーバーが1回追加するだけです。一方`endTransaction`が非同期なので、クライアントがマーカー記録前に次のトランザクションのパーティション追加を始めると、サーバーは`CONCURRENT_TRANSACTIONS`を受けます。サーバーはこのエラーを`add.partitions.to.txn.retry.backoff.ms`（既定20ms）から`add.partitions.to.txn.retry.backoff.max.ms`（既定100ms）までリトライしてからクライアントに返します。どちらも読み取り専用のブローカー設定で、トランザクション全体の遅延は増えず、一部のProduce遅延に移る構造です。古いクライアントの検証経路は`kafka.server:type=AddPartitionsToTxnManager`の`VerificationFailureRate`・`VerificationTimeMs`で観測します。

Kafka 4.4.0のKIP-1319は、この流れのオフセットコミットAPIである`TxnOffsetCommit`をv6に上げます。トピック名がトピックIDになり、`GenerationId`は`GenerationIdOrMemberEpoch`に改名され、`ILLEGAL_GENERATION`にまとめられていたエラーが`GROUP_ID_NOT_FOUND`、`STALE_MEMBER_EPOCH`、`UNKNOWN_TOPIC_ID`のように分かれます。トランザクショナル・プロデューサーがコンシューマーグループのオフセットをコミットするread-process-writeの経路で、原因を切り分けやすくなります。

### 5.3 コンシューマーの`isolation.level`とLSO

トランザクショナル・プロデューサーがコミットしたレコードだけを見るには、コンシューマーの`isolation.level`を`read_committed`にします。**Javaコンシューマーの既定値は`read_uncommitted`**なので、同じトピックを読む既定のコンシューマーはアボートされたトランザクションのレコードまで受け取ります。

- `read_committed`の`poll()`は**LSO（Last Stable Offset）**までしか返しません。LSOは開いている最初のトランザクションのオフセットより1つ小さい値（進行中のトランザクションがなければハイウォーターマーク）で、進行中トランザクションの後ろにあるレコードもそのトランザクションが終わるまで保留されます。進行中のトランザクションがあるとハイウォーターマークまでは読めません。
- `read_committed`の`seekToEnd()`もハイウォーターマークではなく**LSO**を返します。トランザクションが開いている間、「末尾まで追いつく」位置はLSOで止まります。
- 長く開いたトランザクション1つが、そのパーティションの`read_committed`コンシューマー全体を止めます。`transaction.timeout.ms`（既定60秒）と`transaction.max.timeout.ms`（既定15分）が上限ですが、ゾンビプロデューサー、コーディネーター障害、マーカーのファンアウト遅延があればLSOは長く固定され得ます。LSOの固定は「コンシューマーが遅い」と誤診しやすい障害です。
- `read_uncommitted`（既定）で読むコンシューマーはLSOを無視し、アボートされたレコードも受け取ります。同じトピックを読む消費者の1つでも`read_uncommitted`なら、その消費者にとってトランザクションの原子性は消えます。

言語別の既定値の差もあります。librdkafka系のコンシューマーは`isolation.level`の既定値が`read_committed`です（Confluent Python Client 2.x・4.4 Previewのドキュメント）。「Javaコンシューマーは既定が`read_uncommitted`で危険」という話はJavaクライアントの話なので、コンシューマーを混ぜて使うチームはクライアントごとの既定値を確認します。

### 5.4 Spring Kafka 4.2のトランザクション設定

Spring for Apache Kafka 4.2.0（2026-11-19）は`kafka-clients` 4.4.0とSpring Framework 7.1を基準とし、4.2.1（タグ2026-12-17、Maven Central公開12-24）は`ExceptionMatcher`の指数的な原因チェーン探索（CVE-2026-59498）を線形に直し、1日を超えるretry topicのバックオフが飛ばされるバグを修正しました。プロデューサー・トランザクション側での関連変更は、4.2.0の「`InvalidPidMappingException`のあとにべき等な非トランザクション・プロデューサーを再作成」（#4907）です。

トランザクションを有効にする最短の方法は`spring.kafka.producer.transaction-id-prefix`を指定することです。Spring Bootはこのプロパティを見ると`KafkaTransactionManager`ビーンを自動構成し、リスナーコンテナーに結び付けます。

| 設定・挙動 | 値・ルール | 注意点 |
|---|---|---|
| `spring.kafka.producer.transaction-id-prefix` | インスタンスごとに固有の値 | `transactional.id`は`prefix + n`（nは0から）。インスタンス間で重なると互いをフェンスします |
| `spring.kafka.template.allow-non-transactional` | 既定`false`（4.1で追加） | トランザクションテンプレートをトランザクション外で呼ぶと既定では`IllegalStateException`。`true`なら非トランザクション・プロデューサーで送ります |
| `DefaultKafkaProducerFactory.maxAge` | `transactional.id.expiration.ms`（既定7日）より短く | 2.5.8以降。アイドルのトランザクション・プロデューサーが期限切れの後に`ProducerFencedException`（リバランスなしで）が出るのを防ぎます |
| `setProducerPerThread(true)` | 既定`false` | 2.3以降。スレッドごとにプロデューサーを置くなら、スレッド終了時に`closeThreadBoundProducer()`を自分で呼ぶ必要があります。`destroy()`・`reset()`は閉じません |
| `TransactionIdSuffixStrategy` | `DefaultTransactionIdSuffixStrategy(maxCache)` | 3.2以降。範囲を使い切ると`NoProducerAvailableException`。`KafkaTransactionManager`と`ConcurrentMessageListenerContainer`を使うなら`maxCache ≥ concurrency` |
| `KafkaTemplate.executeInTransaction` | コールバックが正常終了すればコミット、例外ならロールバック | すでにトランザクションが進行中ならそれを使わず、新しいネストしたトランザクションを作ります |
| コンテナートランザクション + Non-blocking retry | 併用不可 | リスナーが例外を投げるとコンテナートランザクションはコミットされ、レコードはretry topicへ行きます |
| `KafkaTransactionManager`の同期 | 既定でオフ | `DataSourceTransactionManager`と併用するとき両方で同期を有効にしません |
| `ChainedKafkaTransactionManager` | 2.7からdeprecated | コンテナーに`KafkaTransactionManager`を置き、リスナーメソッドに`@Transactional`を付ける方式に置き換えます |

`KafkaTransactionManager`は`PlatformTransactionManager`の実装ですがXAトランザクションは提供できません。DBトランザクションとの「同期」はコミット順を決めるベストエフォートにすぎません。ドキュメントの例のとおり、`@Transactional`（DBトランザクションマネージャー）の中で`kafkaTemplate.send()`を呼ぶと、DBトランザクションが先にコミットされKafkaトランザクションが後に続きます。Kafkaを先にコミットしたいときは、外側のメソッドをDBマネージャー、内側の`@Transactional`メソッドを`KafkaTransactionManager`にするようネストします。同期されたトランザクションのコミットが失敗した場合（主トランザクションがすでにコミットした後）、2.5.17・2.6.12・2.7.9・2.8.0からは例外を呼び出し元に投げます。以前はデバッグログだけを残して握りつぶしていました。

```yaml
spring:
  kafka:
    bootstrap-servers: kafka-1:9092,kafka-2:9092,kafka-3:9092
    producer:
      acks: all
      compression-type: zstd
      batch-size: 32KB
      transaction-id-prefix: order-producer-${HOSTNAME}-
      properties:
        linger.ms: 20
    template:
      observation-enabled: true
    consumer:
      isolation-level: read_committed
      enable-auto-commit: false
```

Spring Boot 4.2の`KafkaProperties.Producer`は`acks`・`batchSize`・`bufferMemory`・`compressionType`・`retries`・`transactionIdPrefix`・`properties`を持ちます。`enable.idempotence`・`linger.ms`のように専用フィールドがない値は`spring.kafka.producer.properties.*`で渡します。`spring.kafka.template.observation-enabled`は既定`false`なので、トレースや観測を付けるには有効にします（[OpenTelemetry分散トレーシング](/ja/posts/opentelemetry-distributed-tracing-design/)）。

```java
@Configuration
class KafkaTxConfig {

    @Bean
    ProducerFactory<String, String> producerFactory() {
        Map<String, Object> config = new HashMap<>();
        config.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, "kafka-1:9092,kafka-2:9092,kafka-3:9092");
        config.put(ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG, StringSerializer.class);
        config.put(ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG, StringSerializer.class);
        config.put(ProducerConfig.ACKS_CONFIG, "all");
        config.put(ProducerConfig.ENABLE_IDEMPOTENCE_CONFIG, true);
        config.put(ProducerConfig.COMPRESSION_TYPE_CONFIG, "zstd");

        DefaultKafkaProducerFactory<String, String> factory = new DefaultKafkaProducerFactory<>(config);
        factory.setTransactionIdPrefix("order-producer-" + instanceId + "-");
        factory.setMaxAge(Duration.ofHours(6)); // < transactional.id.expiration.ms (既定7日)
        return factory;
    }

    @Bean
    KafkaTransactionManager<String, String> kafkaTransactionManager(ProducerFactory<String, String> pf) {
        return new KafkaTransactionManager<>(pf);
    }

    @Bean
    KafkaTemplate<String, String> kafkaTemplate(ProducerFactory<String, String> pf) {
        KafkaTemplate<String, String> template = new KafkaTemplate<>(pf);
        template.setAllowNonTransactional(false);
        return template;
    }
}
```

リスナーでread-process-writeを行うときは、コンテナートランザクションが始めたトランザクションに`kafkaTemplate.send()`が自動で参加します。コンシューマーオフセットも同じトランザクションでコミットされるので、リスナーが例外を投げれば送ったレコードとオフセットが一緒にロールバックされます。

```java
@KafkaListener(topics = "orders.incoming", groupId = "order-processor")
public void process(String order) {
    kafkaTemplate.send("orders.validated", order); // コンテナートランザクションに参加
}
```

もう一つ注意点があります。上のリスナーの中でDBに書くと、KafkaトランザクションとDBトランザクションは別物です。リスナーがDBに書いてから例外を投げると、KafkaはロールバックしますがDBには書いた行が残ります。この境界が5.5節のテーマです。

### 5.5 Exactly-onceの境界 — DBはKafkaトランザクションの外

KafkaトランザクションでまとめられるのはKafkaパーティションと`__consumer_offsets`（コンシューマーオフセット）だけです。DB書き込み、HTTP呼び出し、メール送信は同じトランザクションに入れられず、KafkaとDBの間に2PC/XAはありません。ドキュメントにも`KafkaTransactionManager`はXAを提供できないと書かれています。したがって「Kafka exactly-once + DB書き込み」の組み合わせは三つの方法で解きます。

1. **Transactional Outbox**：DBトランザクションの中で業務テーブルとoutboxテーブルに一緒に書き、別のリレー（SKIP LOCKEDポーリングまたはDebezium CDC）がKafkaへ送ります。DBコミットと発行の間の二重書き込み問題をなくします（[Transactional Outbox パターン](/ja/posts/transactional-outbox-pattern/)、[CDC・DebeziumとPostgreSQL論理レプリケーション](/ja/posts/cdc-debezium-postgresql-production-design/)）。
2. **べき等コンシューマー**：Kafkaトランザクションはそのままに、DB書き込みをべき等にします。イベントIDや`(topic, partition, offset)`の一意制約、または[APIの冪等キー実務設計](/ja/posts/idempotency-key-design/)のキーベース処理を使います。
3. **クエリベースの補償**：DBを先にコミットし、Kafka発行失敗時のリトライ・補償処理を置きます。実装は単純ですが、補償漏れを監視する必要があります。

DBとKafkaを一緒に`@Transactional`でまとめて`KafkaTransactionManager`の同期を有効にする方法は、コミット順を決めるだけで原子性は与えません。コミット中に障害が起きれば、片方だけコミットされた状態が残ります。この限界を受け入れ、1〜3のどれかで設計するほうが誠実です。

## 6. 観測・障害対応・チェックリスト

### 6.1 見るべきメトリクス

| 層 | メトリクス | 何を見るか |
|---|---|---|
| プロデューサー | `record-send-rate`・`record-error-rate`・`record-retry-rate` | スループット、エラー率、リトライ率。`record-retry-rate`が`record-send-rate`に対して上がればISR・ブローカー・ネットワークを見ます |
| プロデューサー | `request-latency-avg`・`request-latency-max` | Produceの往復。30秒付近なら`request.timeout.ms`・ISRを見ます |
| プロデューサー | `batch-size-avg`・`records-per-request-avg`・`compression-rate-avg` | バッチが意図どおりまとまっているか、圧縮が効いているか |
| プロデューサー | `bufferpool-wait-ratio`・`bufferpool-wait-time-ns-total`・`record-queue-time-avg` | `buffer.memory`不足とバッチ待ち。緩やかに上がるのは`BufferExhaustedException`の前兆 |
| ブローカー | `UnderReplicatedPartitions`・`UnderMinIsrPartitionCount`・`AtMinIsrPartitionCount` | ISRの縮小。`UnderMinIsrPartitionCount > 0`なら`acks=all`プロデューサーが失敗し始めます |
| ブローカー | `OfflinePartitionsCount`・`ActiveControllerCount` | リーダーのいないパーティション、コントローラー選出状態（正常ならクラスター合計1） |
| KRaft | `kafka.server:type=raft-metrics`の`Current Leader`・`High Watermark`・`Log End Offset`・`Average Commit Latency` | クォーラムリーダーとコミット遅延。`Current Leader=-1`が続けばクォーラム喪失 |
| トランザクション | `kafka.server:type=transaction-coordinator-metrics,name=partition-load-time-avg`・`AddPartitionsToTxnManager,name=VerificationFailureRate` | トランザクション状態の読み込み時間、古いクライアント検証の失敗率 |
| コンシューマー | グループラグ、`records-lag-max`、LSOが固定されていないか | `read_committed`コンシューマーがハイウォーターマークではなくLSOで止まっていないか |

Spring Boot 4.2は`KafkaMetricsAutoConfiguration`が`MicrometerProducerListener`・`MicrometerConsumerListener`で`KafkaClientMetrics`を付け、JMXメトリクスをMicrometerメーター（`kafka.producer.*`など、`spring.id`タグ）として公開します。`ProducerFactory`ビーンを自分で定義して既定の自動構成を置き換えると、このリスナーが抜けることがあるので、`DefaultKafkaProducerFactoryCustomizer`を注入して`customize(factory)`を呼ぶか、リスナーを直接付けます。

### 6.2 症状別の対応

| 症状 | よくある原因 | 対応 |
|---|---|---|
| `TimeoutException: Expiring N record(s)` | `delivery.timeout.ms`（120秒）内に確認を得られない。ISR不足・ブローカー過負荷・リーダー移動 | `UnderReplicatedPartitions`・`UnderMinIsrPartitionCount`、`request-latency`、ISR回復時間を確認。`retries`はすでに無制限 |
| `NotEnoughReplicas` | `acks=all`なのにISR < `min.insync.replicas` | フォロワー遅延（`replica.lag.time.max.ms` 30秒）の原因を探す。`unclean.leader.election.enable`を有効にして回避しない |
| `NotEnoughReplicasAfterAppend` | append後、応答前にISRが基準を下回った | レコードが残っている可能性。リトライと重複処理の設計を確認 |
| `BufferExhaustedException` / `max.block.ms`超過 | `buffer.memory`（32MiB）不足、メタデータ遅延 | `batch.size`・プロデューサー数・`buffer.memory`を調整し、ブローカーへの到達性を確認 |
| `RecordTooLargeException` | `max.request.size`（1MiB）・`max.message.bytes`（1048588）を超過 | ペイロードの分割・圧縮。必要ならトピック・プロデューサーの上限を一緒に上げる |
| `ProducerFencedException`・`InvalidProducerEpochException` | 同じ`transactional.id`を別インスタンスが使用、アイドル期限切れ（7日）後の再利用 | インスタンスごとの固有プレフィックス、`maxAge` < 7日 |
| `OutOfOrderSequenceException` | べき等プロデューサー状態の不一致（PID・シーケンスの破損） | リトライで直らない致命的エラー。プロデューサーを閉じて作り直します |
| `CONCURRENT_TRANSACTIONS`が多い | 前のトランザクションのマーカー完了遅延、`EndTxn`遅延 | 一時的なら正常。多い場合はマーカーのファンアウト・コーディネーター負荷・`transaction.timeout.ms`を確認 |
| `read_committed`コンシューマーが止まる | 長く開いたトランザクション、ゾンビプロデューサー | LSO固定を確認し、トランザクションのタイムアウト・コーディネーター状態を点検 |
| `InvalidTxnTimeoutException` | `transaction.timeout.ms` > `transaction.max.timeout.ms`（900000） | クライアントのタイムアウトをブローカー上限より下に |

### 6.3 診断コマンド

```bash
# トピックのISR・設定（min.insync.replicas, compression.type）
bin/kafka-topics.sh --bootstrap-server localhost:9092 --describe --topic orders.incoming
# コンシューマーグループのラグ
bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 --describe --group order-processor
# フィーチャーバージョン（metadata.version, transaction.version, share.version, kraft.version）
bin/kafka-features.sh --bootstrap-controller localhost:9093 describe
# KRaftクォーラムの状態
bin/kafka-metadata-quorum.sh --bootstrap-server localhost:9092 describe --status
# 4.4+：ブローカー・コントローラーのAPIバージョン
bin/kafka-cluster.sh api-versions --bootstrap-server localhost:9092
# 設定を明示してテストメッセージを送る
bin/kafka-console-producer.sh --bootstrap-server localhost:9092 \
  --topic orders.incoming --producer-property acks=all --producer-property enable.idempotence=true
```

### 6.4 チェックリスト12項目

1. **3レプリカ + `min.insync.replicas=2` + `acks=all`**を業務トピックの標準にします。既定の`min.insync.replicas=1`をそのままにしません。
2. **`unclean.leader.election.enable=false`**を確認します。KRaftで動的に有効にすると選出スレッドの周期（既定5分）を待つ必要があり、即時の選出は`kafka-leader-election.sh`の`unclean`オプションで行います。
3. **Javaクライアントの`enable.idempotence=true`・`acks=all`の既定値を信頼しつつ**、`acks`・`retries`・`max.in.flight`を上書きするコードがないか見ます。librdkafka系は`enable.idempotence=true`を明示します。
4. **`linger.ms`・`batch.size`・`compression.type`（zstdの既定レベル3）**を遅延・スループット予算で決め、`delivery.timeout.ms` ≥ `request.timeout.ms` + `linger.ms`を守ります。
5. **`buffer.memory`（32MiB）と`max.block.ms`（60秒）**を見て、`bufferpool-wait-ratio`・`record-queue-time-avg`にアラートを設定します。
6. **パーティションキーはエンティティ単位**にして同じキーが同じパーティションへ行くようにし、キーありのトピックは後からパーティション数を変えません。キーなしのイベントは既定のstickyパーティショナーを使います。
7. **4.xクラスターはKRaft状態・`metadata.version`・`kraft.version`**を確認し、4.4へのアップグレード前に`kafka-storage`フォーマットツールのバージョン（KIP-1170）とOAUTHBEARER fail-fast設定を点検します。
8. **4.4の`bootstrap.resolve.timeout.ms`は0（同期）が既定**です。非同期に変えるなら`BootstrapResolutionException`の処理とクライアント再作成の経路を実装し、Streams・Connectではまだ未対応であることを踏まえます。
9. **トランザクショナル・プロデューサーはインスタンスごとに固有の`transactional.id`（プレフィックス）**、`transaction.timeout.ms`（60秒）≤ `transaction.max.timeout.ms`（900秒）、`transactional.id.expiration.ms`（7日）を基準にプロデューサーの寿命を決めます。
10. **Spring Kafka**：`transaction-id-prefix` + `isolation-level: read_committed` + `enable-auto-commit: false`、`maxAge` < 7日、`allowNonTransactional`は必要な場所だけ。コンテナートランザクションとnon-blocking retryを混ぜません。
11. **DBと併用するときはKafkaトランザクションでDBをまとめられない**ことを前提に、Outbox・CDCまたはべき等コンシューマーを置きます。
12. **メトリクスとアラート**：プロデューサーの`record-error-rate`・`record-retry-rate`・`request-latency`・`bufferpool-wait-ratio`、ブローカーの`UnderReplicatedPartitions`・`UnderMinIsrPartitionCount`・`OfflinePartitionsCount`・`ActiveControllerCount`、KRaftの`Current Leader`、`read_committed`のLSO遅延をダッシュボードに置きます。

Kafkaのプロデューサー設定は、おおむね「既定値がすでに良い」という言葉が当てはまります。ただしそれが成り立つのは、Kafka 3.0・4.0が`acks=all`・べき等性・`linger.ms=5`・KIP-890トランザクションプロトコルを既定に変えたからで、それらの既定値が前提とする条件（`min.insync.replicas=2`、ISR、固有の`transactional.id`、DBの外のべき等性）は今も運用者が埋める必要があります。上の12項目のうち1・3・9・10・11が埋まっていれば、次の障害のときに「プロデューサーが遅い」と「Kafkaがデータを失った」を切り分けるのに時間はかからないはずです。
