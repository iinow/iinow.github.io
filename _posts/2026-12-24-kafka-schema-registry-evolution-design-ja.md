---
layout: post
title: "Kafka Schema Registryとイベントスキーマ進化の実務設計 — Avro・Protobuf互換性、Subject戦略、Spring Kafka"
summary: "Schema Registry 8.4.1とApicurio 3.4.1を基準に、Wire Format、7種類の互換性モード、Avro・Protobuf・JSON Schemaの進化ルール、Subject戦略、Spring Kafka設定、Data Contractsの移行ルールまで整理します。"
image: /img/og/kafka-schema-registry-evolution-design-ja.png
image_alt: "Kafka Schema Registryとイベントスキーマ進化の実務設計 — Avro・Protobuf互換性、Subject戦略、Spring Kafka"
category: 開発
lang: ja
ref: kafka-schema-registry-evolution-design
permalink: /ja/posts/kafka-schema-registry-evolution-design/
---

<dl class="facts">
  <div><dt>Confluent SR</dt><dd class="long">8.4.1</dd></div>
  <div><dt>Apicurio</dt><dd class="long">3.4.1</dd></div>
  <div><dt>既定の互換性</dt><dd class="long">BACKWARD</dd></div>
  <div><dt>Wire ヘッダ</dt><dd class="long">5<small>B</small></dd></div>
</dl>

イベントをKafkaでやり取りした瞬間、スキーマはコードの中の型ではなく、プロデューサーとコンシューマーの間の契約になります。その契約を管理しないと、フィールド名を1つ変えたデプロイがコンシューマー全体を止めてしまいます。デシリアライザーが例外を投げるレコードはオフセットを進めないためパーティションは永久に詰まり、古いメッセージと新しいメッセージが混在したトピックはリプレイのたびに違う形で読まれます。Schema RegistryはスキーマにバージョンとグローバルIDを付けて保存し、新しいバージョンが既存のコンシューマーと互換かどうかを登録時に検査し、シリアライザーとデシリアライザーがそのIDでスキーマを引けるようにする仕組みです。

2026年12月第4週時点のバージョンは次のとおりです。Confluent Platformは`8.4.1`（2026-11、Kafka 4.4ベース）が最新GAで、Schema Registryを含む8.4には**Logical Types**（SQL型でスキーマを書くとAvro・Protobuf・JSON Schemaに変換）、新しい**`LOGICAL`互換性ポリシー**、インラインのデータ品質ルール、**明示的なtopic-subject association**が入りました。GitHubには次のライン`8.5.0`の開発ビルド（`v8.5.0-933`、2026-12-24）が上がっています。オープンソースのApicurio Registryは`3.4.1`（2026-12-14、Operator権限昇格のCVE-2026-133354修正）が最新で、3.4.0（2026-12-10）でGitOpsストレージが実験段階を卒業し正式機能になりました。

本記事は**Confluent Schema Registry 8.4.1、Apicurio Registry 3.4.1、Spring Boot 4.2.0 / Spring Kafka 4.2.x**を基準に、スキーマ進化を本番に載せる前に決めておく設計を六つの観点で整理します。

1. なぜスキーマレジストリーが必要か — Wire Formatとアーキテクチャ、ConfluentとApicurioの比較
2. 互換性モード7種とフォーマット別の進化ルール — Avro・Protobuf・JSON Schema、`LOGICAL`ポリシー、デプロイ順序
3. Subject戦略と複数イベントのトピック — `AssociatedNameStrategy`からSchema References、ksqlDB・Flinkのトレードオフ
4. Spring Boot 4 / Spring Kafkaの実践設定 — 事前登録、`use.latest.version`の組み合わせ、`ErrorHandlingDeserializer`とDLT
5. 破壊的変更の扱い方 — Data ContractsのDomain・Migration RulesとInter-topic移行
6. 本番の障害対応とチェックリスト12項目

## 1. なぜスキーマレジストリーが必要か — Wire Formatとアーキテクチャ

### 1.1 スキーマをレジストリーの外で管理すると

Kafkaブローカーはメッセージの値をそのままバイト列として保存します。プロデューサーがAvroでシリアライズしたかJSON文字列を入れたかに関係なく、ブローカーは関与せず、コンシューマーが同じ規則で読んで初めてデータに意味が生まれます。ここでスキーマをコード・Wiki・リリースノートにしか置いていないと、三つのものが壊れます。

- **互換性の検証がない。**`customerId`を`customer_id`に変えてデプロイしても、登録の段階で止めてくれる場所がありません。コンシューマーは新しいメッセージでフィールドを見つけられないか（既定値がなければ例外）、古いメッセージで新しいフィールドを読めません。
- **メッセージごとにスキーマを載せるか、誰も分からなくなる。**スキーマをペイロードに入れるとメッセージが肥大化し、入れなければコンシューマーはどのバージョンで読むべきか分かりません。スキーマ進化の原則（AvroのSchema Resolution、Protobufのフィールド番号）は「書いたスキーマ」と「読むスキーマ」を知って初めて成り立ちます。
- **履歴と所有者がない。**あるトピックがどんなスキーマを経たか、誰が変えたか、古いメッセージをどのスキーマで読むかが分かりません。障害時にはログを追って推測するしかありません。

Schema Registryは三つを提供します。**subject**という名前でスキーマのバージョン履歴を管理し、各バージョンにグローバルに一意な**schema ID**を振り、新しいバージョンの登録時にsubjectの**互換性ルール**を検査します。メッセージにはスキーマ全体ではなく5バイト（またはID1つ）だけが入り、コンシューマーはそのIDでレジストリーからスキーマを取得してデシリアライズします。メッセージブローカーとキューの選び方の全体像は[メッセージキュー比較 — Kafka・RabbitMQ・SQS実務設計](/ja/posts/message-queue-kafka-rabbitmq-sqs-design/)で続けて読めます。

### 1.2 Wire Format — マジックバイト`0x00`と4バイトのSchema ID

Confluentシリアライザーの既定ワイヤフォーマットは5バイトのプレフィックスで始まります。

| バイト | 領域 | 内容 |
|---|---|---|
| 0 | マジックバイト | フォーマットバージョン。現在は常に`0x00` |
| 1〜4 | Schema ID | レジストリーが振った符号なし4バイト整数、ビッグエンディアン |
| 5〜 | ペイロード | Avroバイナリ、Protobuf、JSON Schemaなどフォーマット別の本体 |

例えばschema IDが10なら、メッセージ先頭5バイトは`00 00 00 00 0A`です。Protobufはさらにschema IDと本体の間に**メッセージインデックス一覧**（1つのスキーマファイル内のどのメッセージかを示すvarint列）を挟みます。コンシューマーは先頭バイトが`0x00`か確認し、次の4バイトでIDを読んで`GET /schemas/ids/{id}`でスキーマを取得し（キャッシュ）、デシリアライズします。

最近はプレフィックスを使わない**ヘッダー方式**もあります。Confluent Cloudと最新クライアント（Java `8.1.1`以降、Python・Go・.NET `2.13.0`以降、JavaScript `1.8.0`以降）で`value.schema.id.serializer`を`HeaderSchemaIdSerializer`にすると、ペイロードはそのままに`__value_schema_id`ヘッダーへ`0x01`と16バイトのスキーマGUIDを書きます。デシリアライザー（既定の`DualSchemaIdDeserializer`）はヘッダーを先に見て、なければプレフィックスにフォールバックするので、**コンシューマーを先に上げ、プロデューサーを後に変える**ことで無停止移行できます。既存の5バイト形式を完全に置き換えるものではなく、レガシーなコンシューマーが多いトピックに段階的に導入する選択肢です。

### 1.3 シリアライズとデシリアライズの流れ

```mermaid
sequenceDiagram
  participant P as Producer
  participant SR as Schema Registry
  participant K as Kafka Broker
  participant C as Consumer
  P->>SR: スキーマ登録リクエスト
  SR-->>P: 互換性検査通過、schema ID を返す
  P->>P: 0x00 + 4バイトID + ペイロードでシリアライズ
  P->>K: メッセージ送信
  K-->>C: メッセージ配信
  C->>C: マジックバイト確認、ID 抽出
  C->>SR: GET /schemas/ids/id
  SR-->>C: スキーマ返却
  C->>C: スキーマでデシリアライズ
```

ここで重要な性質が二つあります。第一に、**schema IDはsubjectではなくグローバル**です。同じスキーマ内容を2つのsubjectに登録すると同じIDを共有します。第二に、**スキーマ参照はキャッシュされる**ことです。一度受け取ったスキーマはクライアントのメモリに残るため、レジストリーが一時的に落ちてもキャッシュ済みのスキーマでメッセージはやり取りできます。逆に、新バージョンの登録、キャッシュにないIDの照会、新しいプロデューサー・コンシューマーの起動にはレジストリーが必要です。レジストリーをKafkaと同じクラスターに置いても、可用性・タイムアウト・キャッシュTTLを別に設計する必要がある理由はここにあります。

### 1.4 Confluent Schema Registry vs Apicurio Registry

| 項目 | Confluent Schema Registry 8.4.1 | Apicurio Registry 3.4.1 |
|---|---|---|
| ライセンス | Confluent Community License。基本機能は無料、RBAC・Schema Linking・ブローカーSchema ID Validation・Data ContractsはEnterprise | Apache 2.0 |
| 保存単位 | subject（`<topic>-value`など） | artifact（group + artifactId）、ccompat APIではsubjectとして公開 |
| API | 独自REST（`/subjects`、`/schemas/ids/{id}`、`/config`） | v3ネイティブAPI + Confluent互換API `/apis/ccompat/v7`・`/v8`を正式サポート |
| 既定のワイヤフォーマット | `0x00` + 4バイトschema ID + ペイロード | ペイロード`0x00` + 4バイトcontentId（`apicurio.registry.headers.enabled`は既定false）。AvroはConfluent互換だが、Protobufは既定がtype referenceのため、`send-type-ref=false`と`send-indexes=true`が必要 |
| 既定の互換性 | `BACKWARD`、登録時に常に強制 | ccompatの互換性チェックエンドポイントは既定`BACKWARD`。登録時は`PUT /config`でルールを明示するまで強制しない |
| 最近の変化 | 8.4: Logical Types、`LOGICAL`ポリシー、インラインのデータ品質ルール、明示的topic-subject association | 3.4.0: GitOpsストレージ正式化、compatibility groupの実適用（以前は無視）、JSON Schema 2019-09・2020-12の検査 |

Apicurioの**GitOpsストレージ**（3.4.0で実験解除）は、データをGitリポジトリーの`*.registry.yaml`ファイルとして宣言し、サイドカーがローカルクローンを更新するとレジストリーが定期的に検知し、非アクティブなインメモリDBへ読み込んで検証した後にblue-greenで原子的に切り替えます。データはGitからレジストリーへの一方向だけで流れ、変更系APIは`409`で拒否されます。スキーマ変更をPRレビューとCIに載せ、外部DBを運用したくないチームに向いています。ただしデータ形式`v0`は非推奨で`v1`が現行、検索インデックスや一部APIの同等性にはまだ制限が残っています。

### 1.5 ブローカー検証とクライアントシリアライズの役割

スキーマの強制は二つの地点で起き、どちらももう片方を置き換えません。

- **クライアントのシリアライズ時:** シリアライザーがスキーマを登録・照会し、登録時にレジストリーが互換性を検査します。Data Contractsのデータ品質ルールもここで実行されます。
- **ブローカーのSchema ID Validation:** Confluent Server（Enterprise、30日間トライアルあり）でトピックごとに`confluent.value.schema.validation=true` / `confluent.key.schema.validation=true`を有効にすると、ブローカーがワイヤフォーマットからschema IDを読み、そのトピックのsubject戦略に合う有効なsubjectの下にそのIDがあるか確認します。**ペイロードの中身は検査しません。**nullのキーや値（tombstone）は通過し、バッチ内の1件でも不正ならバッチ全体を破棄します。最大schema IDとの差を許す`confluent.missing.id.query.range`（既定`200`）があり、既定の戦略は`AssociatedNameStrategy`（紐付けがなければ`TopicNameStrategy`）です。

落とし穴が一つあります。**トピックに設定したsubject戦略はクライアントに伝播しません。**ブローカー検証用の`confluent.value.subject.name.strategy`とプロデューサー・コンシューマーの`value.subject.name.strategy`を別に揃える必要があり、ブローカーはassociationの結果を`confluent.association.cache.ttl.sec`（既定300秒）だけキャッシュするので、後からassociationを変えても最大5分で反映されます。ブローカー検証を有効にしなくても、デシリアライズ例外でパーティションが詰まらないよう`ErrorHandlingDeserializer`とDLTを用意する話は[Kafkaコンシューマー再試行とDLQの実務設計](/ja/posts/kafka-consumer-retry-dlq-design/)で扱っています。

## 2. 互換性モード7種とフォーマット別の進化ルール

### 2.1 互換性モード7種

互換性モードは「新しいスキーマが読めるデータの範囲」を定めます。Confluent Schema Registryの既定は**`BACKWARD`**で、`BACKWARD_TRANSITIVE`ではありません。

| モード | 新しいスキーマが読めるデータ | 通る代表的な変更 | クライアントのデプロイ順序 |
|---|---|---|---|
| `BACKWARD` | 直前のバージョンが書いたデータ | フィールド削除、既定値付きフィールド追加 | コンシューマー先 |
| `BACKWARD_TRANSITIVE` | 全過去バージョンが書いたデータ | 上記を全履歴に対して | コンシューマー先 |
| `FORWARD` | 直前のバージョンのスキーマが新しいデータを読む | フィールド追加、既定値のあったフィールド削除 | プロデューサー先 |
| `FORWARD_TRANSITIVE` | 全過去バージョンのスキーマが新しいデータを読む | 上記を全履歴に対して | プロデューサー先 |
| `FULL` | 双方向（直前バージョン基準） | 既定値付きの任意フィールド追加・削除 | どちらでも |
| `FULL_TRANSITIVE` | 双方向（全過去バージョン基準） | 上記を全履歴に対して | どちらでも |
| `NONE` | 検査なし | すべて | 制約なし |

Confluentのドキュメントが既定を`BACKWARD`にしている理由は、**コンシューマーをトピックの先頭まで巻き戻して読み直せる**必要があるからです。`FORWARD`は「これから起きるすべての変更」を先読みする必要があり、実際にProtobufでは新しいメッセージ型の追加がforward-compatibleではないため、ドキュメントはProtobufに`BACKWARD_TRANSITIVE`を勧めています。Kafka Streamsは`BACKWARD`のみ対応です。

`*_TRANSITIVE`はいつ使うか。コンシューマーがリプレイする、複数コンシューマーが異なるバージョンで遅れている、一度に複数バージョンを飛ばすデプロイがあり得るなら、直前バージョンだけを比べるモードでは足りません。新しいスキーマが「直前とは互換だが3つ前のデータは読めない」事態が起きるからです。一方、全履歴と比べると些細なフィールド削除も積み重なって進化が詰まるので、履歴が短くリプレイのないトピックは`BACKWARD`でも十分です。

### 2.2 Avroの進化ルール

| 許可される変更 | BW | FW | Full |
|---|---|---|---|
| 任意（optional）フィールドの追加 | ✔ | ✔ | ✔ |
| 任意フィールドの削除 | ✔ | ✔ | ✔ |
| 必須（required）フィールドの追加 | | ✔ | |
| 必須フィールドの削除 | ✔ | | |
| union分岐の追加 | ✔ | | |
| union分岐の削除 | | ✔ | |
| スカラー型の拡張（int→long→float→double、string↔bytes） | ✔ | | |
| スカラー型の縮小 | | ✔ | |

Avroはreaderスキーマとwriterスキーマを突き合わせてフィールドを解決します（Schema Resolution）。**ここでの「任意フィールド」は既定値があるかnullを許す型のフィールド**です。フィールドを追加するときは既定値を与えるか、unionの先頭分岐と`default`を一致させます。

```json
{
  "name": "couponCode",
  "type": ["null", "string"],
  "default": null
}
```

`["null", "string"]`で`default`が`null`ならnullが先頭分岐なので有効ですが、`["string", "null"]`に`"default": null`を与えるとAvroは「既定値が先頭分岐と一致しない」とスキーマを拒否します。既定値なしの必須フィールドを追加すると、新しいスキーマは古いデータを読めないので**Backward不可、Forwardのみ可**です。逆に必須フィールドを削除すると、古いデータにだけある値を新しいスキーマが無視できるのでBackwardは通りますが、古いコンシューマーは新しいデータでそのフィールドを見つけられずForwardは通りません。

名前も契約の一部です。Avroのネームスペースやレコード名の変更は完全に別のスキーマとして扱われ、`specific.avro.reader=true`で生成クラスを使うコンシューマーではクラスの対応も壊れます。名前を変えるならAvroの`aliases`を揃え、再生成したクラスのパッケージも一緒にデプロイする計画を立てます。

### 2.3 Protobufの進化ルール

| 許可される変更 | BW | FW | Full |
|---|---|---|---|
| 任意フィールドの追加（`optional`など） | ✔ | ✔ | ✔ |
| 任意フィールドの削除 | ✔ | ✔ | ✔ |
| 必須フィールドの追加 | | | |
| 必須フィールドの削除 | ✔ | | |
| oneof分岐の追加 | ✔ | | |
| oneof分岐の削除 | | ✔ | |
| スカラー型の拡張 | ✔ | ✔ | ✔ |
| スカラー型の縮小 | ✔ | ✔ | ✔ |

Protobufの同一性はフィールド名ではなく**フィールド番号**です。名前の変更はワイヤに影響しませんが、番号を変えたり削除した番号を再利用したりすると、古いデータが別のフィールドとして解釈されます。削除したフィールドは番号と名前を`reserved`にしておくのがProtobuf公式ガイドの推奨です。Confluent Schema Registryはtransitive検査ができるため削除時の`reserved`を要求しませんが、他のツールが同じスキーマを見たりtransitiveモードを使わなかったりするなら`reserved`が安全装置になります。

`oneof`には追加の規則があります。oneofからフィールドを削除するのはbackward-incompatibleで、既存フィールドをoneofの中へ移すのも、新しいoneofへ単一のフィールドを移す場合でなければbackward-incompatibleです。proto3の`optional`は明示的な存在（presence）を表すので「任意フィールド」に当たり、追加も削除もFull互換です。なお他の実装の中にはProtobufで`FORWARD`・`FORWARD_TRANSITIVE`を検証しないものもあるため、Confluentの表だけを覚えるより「Protobufは`BACKWARD_TRANSITIVE`」を既定にするほうが安全です。

### 2.4 JSON Schemaの進化ルールとポリシー

JSON Schemaはポリシー（`compatibilityPolicy`: 既定`STRICT`、または`LENIENT`）とコンテンツモデル（`additionalProperties`が`true`または省略で開いたモデル、`false`で閉じたモデル）の組み合わせで規則が変わります。

| 許可される変更 | LENIENT | STRICT + open | STRICT + closed |
|---|---|---|---|
| 任意フィールドの追加 | BW・FW・Full | FW | BW |
| 任意フィールドの削除 | BW・FW・Full | BW | FW |
| 必須フィールドの追加 | FW | FW | 不可 |
| 必須フィールドの削除 | BW | BW | 不可 |
| union/oneof分岐の追加 | BW | BW | BW |
| union/oneof分岐の削除 | FW | FW | FW |
| スカラー型の拡張 | BW | BW | BW |
| スカラー型の縮小 | FW | FW | FW |

理由はコンテンツモデルの非対称性です。**開いたモデル**はプロデューサーが知らないプロパティを送れるので任意フィールドの追加はForwardのみ、**閉じたモデル**は定義にないプロパティを拒否するので任意フィールドの追加はBackwardのみになります。そのためJSON SchemaはAvroやProtobufのように任意フィールドの追加・削除を同時にFullにするのが難しいのです。`LENIENT`ポリシーは「プロデューサーは閉じたモデルとして、コンシューマーは開いたモデルとして振る舞う」という頑健性の原則（Robustness Principle）を前提に任意フィールドの追加・削除をFullとして許しますが、union分岐の追加は依然としてFullではありません。

Confluent Platform 8.4では第三のポリシー**`LOGICAL`**が追加されました。JSON Schemaでは`STRICT`の規則を適用し、Avro・Protobuf・JSON Schemaのすべてに、FlinkやIcebergがスキーマをSQL型へマッピングするときにデータを壊す変更を追加で止める検査を加えます（例: Avro `long`→`double`、`FULL`でのProtobuf `int32`→`int64`拡張を拒否、JSON Schema `integer`→`number`、self-referencing型を拒否）。`LOGICAL`は`FORWARD`・`FORWARD_TRANSITIVE`と常に衝突し（最初の登録以降、すべての新バージョンを拒否）、`NONE`と組み合わせるとエラーコード`42203`で拒否されます。全体で有効にする前に`GET /config/{subject}?defaultToGlobal=true`で継承しているsubjectを確認し、各subjectの`compatibilityPolicy`を今継承しているポリシーで明示しておく必要があります。互換性ポリシーと合わせてAPIバージョン管理の原則は[APIバージョニングと後方互換性の実務設計](/ja/posts/api-versioning-backward-compatibility-design/)と[gRPCの実務設計](/ja/posts/grpc-production-design/)で同じ文脈として続きます。

### 2.5 互換性モード別のデプロイ順序

```mermaid
flowchart TB
  subgraph BW["BACKWARD · 新スキーマが古いデータを読む"]
    direction TB
    A1["1. CIで新スキーマを登録"] --> A2["2. コンシューマーを<br/>新スキーマで配備"] --> A3["3. プロデューサーを<br/>新スキーマで配備"]
  end
  subgraph FW["FORWARD · 古いスキーマが新しいデータを読む"]
    direction TB
    C1["1. CIで新スキーマを登録"] --> C2["2. プロデューサーを<br/>新スキーマで配備"] --> C3["3. コンシューマーを<br/>新スキーマで配備"]
  end
  subgraph FULL["FULL · 双方向に互換"]
    direction TB
    D1["1. CIで新スキーマを登録"] --> D2["2. プロデューサー・コンシューマー<br/>どちらから配備しても可"]
  end
```

順序を間違えると、スキーマは互換なのに障害になります。`BACKWARD`でプロデューサーを先に上げると、古いスキーマのコンシューマーが新しいデータを読むことになり、`BACKWARD`はその方向を保証しません。逆に`FORWARD`でコンシューマーを先に上げると、新しいスキーマのコンシューマーが古いデータを読めないことがあります。モードの変更は`PUT /config`（全体）または`PUT /config/{subject}`で行い、REST呼び出しは設定ファイルの全体値を上書きします。

## 3. Subject戦略と複数イベントのトピック

### 3.1 SubjectとスキーマID

**subject**は互換性検査とバージョン履歴の単位です。新しいスキーマを登録するとsubject内でバージョンが1つ上がり、新しいschema IDを受け取ります。設定はsubject単位で上書きできるので、全体は`BACKWARD`のまま特定トピックだけ`FULL_TRANSITIVE`で運用できます。トピック名とsubject名をどう結びつけるかを決めるのが**Subject Name Strategy**です。

### 3.2 4種類のSubject Name Strategy

| 戦略 | subject名 | 互換性検査の範囲 | 特徴 |
|---|---|---|---|
| `AssociatedNameStrategy` | トピックに明示的に紐付けたsubject。なければfallback（既定`TopicNameStrategy`） | 紐付いたsubject | Javaクライアント8.3.0以降の既定。紐付けがsubject削除を防ぐ |
| `TopicNameStrategy` | `<topic>-key`、`<topic>-value` | トピック全体（全レコード型） | 既定のfallback。トピックあたりスキーマ1つを前提 |
| `RecordNameStrategy` | 正規化されたレコード名（FQN） | 同じレコード名の全トピック | トピックに複数イベント型、トピック間の隔離なし |
| `TopicRecordNameStrategy` | `<topic>-<正規化されたレコード名>` | トピック内のレコード型ごと | トピックに複数イベント型、トピックごとに独立進化 |

**`AssociatedNameStrategy`**はConfluent Platform 8.4の**明示的なtopic-subject association**を使う戦略です。トピック設定`confluent.value.association` / `confluent.key.association`でsubjectを直接紐付けると、新しいトピックが既存subjectのスキーマを再利用でき、トピックがそのsubjectを使っている間はsubjectの削除が防がれます。対応クライアント（Java Confluentシリアライザー8.3.0以降、パッチ版8.0.4・8.1.2・8.2.2、`kafka-clients` 4.1.0以降、Python/Go 2.14.0以降、Node.js 1.9.0以降、.NET 2.14.0以降）ではこれが既定で、紐付けがなければ`subject.name.strategy.fallback.type`に従い`TOPIC`（既定）・`RECORD`・`TOPIC_RECORD`・`NONE`へフォールバックします。落とし穴は**古いクライアント**です。Java 8.3.0未満はassociationを読まずトピック名からsubjectを作るため、紐付けたsubject `Customer`ではなく`customer-signups-value`を新たに登録し、同じスキーマのsubjectが2つに分裂します。

`TopicNameStrategy`は最も単純で、ksqlDBが唯一対応する戦略です。`RecordNameStrategy`はレコード型の違うイベントを1つのトピックに集められますが「このトピックにはこの型だけ」という制約が消えてイベント型が無限に増え得るうえ、同じレコード名なら全トピックが同じバージョン履歴を共有します。`TopicRecordNameStrategy`はその制約をトピックの中へ狭め、トピックごとに違うバージョンを許します。Replicatorでトピック名を変えて複製するときに既存subjectを再利用できるのは`RecordNameStrategy`だけという差もあります。

### 3.3 戦略選択の構造

```mermaid
flowchart TB
  V["value.subject.name.strategy"] --> T["TopicNameStrategy<br/>subject = topic-value"]
  V --> R["RecordNameStrategy<br/>subject =<br/>com.shop.OrderCreated"]
  V --> TR["TopicRecordNameStrategy<br/>subject =<br/>orders-com.shop.OrderCreated"]
  T --> T1["トピックあたりスキーマ1つ<br/>ksqlDB・既定パイプライン"]
  R --> R1["レコード名で全トピック共通<br/>トピックに複数イベント型"]
  TR --> TR1["トピック内で型ごとに検査<br/>トピックごとに別バージョン可"]
```

### 3.4 複数イベントのトピックとSchema References

`OrderCreated`と`OrderShipped`のように複数イベントを1つのトピックへ載せる設計は、イベントソーシングやドメインイベントストリームでよくあります（[イベントソーシングとCQRSの実務設計](/ja/posts/event-sourcing-cqrs-production-design/)）。選択肢は三つです。

1. **`RecordNameStrategy` / `TopicRecordNameStrategy`** — イベント型ごとに独立して進化。トピックと型の制約が消えるのでどんな型でもトピックに入り得て、下流ツールがsubject名を知っている必要があります。
2. **Schema References + ラッパー** — 共通のラッパーレコードがイベントレコードを参照（unionまたはoneof）し、`TopicNameStrategy`1つでトピックとスキーマの制約を保ちます。Schema ReferencesはConfluent Platform 5.5.0以降とConfluent CloudでAvro・Protobuf（`import`）・JSON Schema（`$ref`）のすべてに対応します。イベント型が有限でksqlDBやFlinkが読むならこの方法が安全です。ただしAvro・JSON Schemaシリアライザーではトップレベルのunion・oneofで自動登録ができないため、`auto.register.schemas=false`と`use.latest.version=true`が必要です。
3. **トピックあたり単一イベント** — 最も単純でツール互換性が高い方式です。

**ksqlDB**は`TopicNameStrategy`のみを使い、トピック内の複数スキーマに対応しません。**Flink SQL**はSchema References + `TopicNameStrategy`を最も推奨し、`RecordNameStrategy`・`TopicRecordNameStrategy`のトピックは最初は`VARBINARY`テーブルとして推論されるので、`ALTER TABLE ... SET ('value.format'='avro-registry', 'value.avro-registry.subject-names'='com.example.OrderEvent;com.example.ShipmentEvent')`のようにsubject名の一覧を明示します。各項目は登録済みsubject名とスキーマ内の正規化レコード名の両方に正確に一致する必要があり、`TopicRecordNameStrategy`ならトピック名の接頭辞も付けます。

### 3.5 どの戦略を選ぶか

基本は`TopicNameStrategy`です。8.3.0以降のクライアントと8.4レジストリーでは既定が`AssociatedNameStrategy`ですが、associationのないトピックでは`TopicNameStrategy`へフォールバックするので動作は同じです。明示的なassociationを足せばsubject削除の保護と再利用が得られるので、新しいトピックにはassociationを作ることを勧めます。1つのトピックに複数のイベント型を載せるなら、まずksqlDB・Flink互換が必要かを確認してreferences + ラッパーを優先し、不要なら`TopicRecordNameStrategy`を使います。

## 4. Spring Boot 4 / Spring Kafkaの実践設定と落とし穴

### 4.1 バージョンと依存関係

2026年12月時点の最新ラインはSpring Boot `4.2.0`（2026-11-19）、Spring for Apache Kafka `4.2.0`（2026-11-19、`kafka-clients` 4.4.0、Spring Framework 7.1）とパッチ`4.2.1`です。**ConfluentシリアライザーはSpring Bootに含まれません。**`io.confluent:kafka-avro-serializer`（または`kafka-protobuf-serializer`、`kafka-json-schema-serializer`）を別の依存関係として追加し、レジストリー8.4.xとバージョンを揃えます。Spring BootのKafka自動設定は`spring.kafka.properties`（共通）と`spring.kafka.producer.properties` / `spring.kafka.consumer.properties`をそのままKafkaクライアントへ渡すので、Confluentのプロパティもその下に置きます。

### 4.2 application.ymlの例

```yaml
spring:
  kafka:
    bootstrap-servers: kafka:9092
    properties:
      schema.registry.url: http://schema-registry:8081
    producer:
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: io.confluent.kafka.serializers.KafkaAvroSerializer
      properties:
        auto.register.schemas: false
        use.latest.version: true
        latest.compatibility.strict: true
    consumer:
      group-id: order-events
      auto-offset-reset: earliest
      key-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      value-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      properties:
        spring.deserializer.key.delegate.class: org.apache.kafka.common.serialization.StringDeserializer
        spring.deserializer.value.delegate.class: io.confluent.kafka.serializers.KafkaAvroDeserializer
        specific.avro.reader: true
```

### 4.3 `auto.register.schemas`・`use.latest.version`・`latest.compatibility.strict`の組み合わせ

この3つは一緒に考えます。Confluentのドキュメントの動作表を本番目線で整理すると次のとおりです。

| `auto.register.schemas` | `use.latest.version` | `latest.compatibility.strict` | 動作 |
|---|---|---|---|
| `true`（既定） | 任意 | 任意 | オブジェクトからスキーマを導いて登録を試みる。他の2つを上書き — 開発用 |
| `false` | `true` | `false` | subjectの最新バージョンをそのまま使ってシリアライズ。互換性検査なし |
| `false` | `true` | `true`（既定） | 最新バージョンがオブジェクトのスキーマとbackward互換か検査し、失敗すれば例外 |
| `false` | `false`（既定） | 任意 | オブジェクト由来のスキーマで既存IDを照会。クライアントのスキーマが登録済みと微妙に違うと`Schema not found` |

本番の推奨は**CI/CDでの事前登録 + `auto.register.schemas=false`**です。プロデューサーが実行時に新しいスキーマを登録できないようにすると、互換性検査の失敗はビルドパイプラインで起きてリリースが止まります。このとき`use.latest.version=true`にすると、シリアライザーはオブジェクトのスキーマではなくsubjectの最新登録版を使います。`latest.compatibility.strict`を`false`に下げるのは、ドキュメントが挙げる特別な場合（Protobufの`google.protobuf.Timestamp`がクライアントで`.google.protobuf.Timestamp`と先頭に点が付いて別物になる微妙な差、Schema Referencesの組み合わせ）に限り、理由をコメントやADRに残します。

### 4.4 CI/CDでの互換性検査と事前登録

デプロイ前に互換性だけ検査し、登録は別ステップにすると失敗が分かりやすくなります。

```bash
# 登録せずに互換性だけ検査する
curl -sS -X POST \
  -H "Content-Type: application/vnd.schemaregistry.v1+json" \
  --data '{"schemaType":"AVRO","schema":"..."}' \
  'http://schema-registry:8081/compatibility/subjects/orders-value/versions/latest?verbose=true'
```

応答の`is_compatible`が`false`なら`messages`に違反理由が入ります。Confluent Schema Registry Mavenプラグインの`schema-registry:test-compatibility`ゴールと`schema-registry:register`ゴールで同じ検査をビルドに組み込むこともできます。通過後に`POST /subjects/{subject}/versions`で登録します。プロデューサーアプリには登録権限を与えず、CIだけが登録するのが要点です。検査対象のバージョンもモードに合わせます。`.../versions/latest`は最新1件のみ、`.../versions`は全履歴（transitive）を検査します。

### 4.5 デシリアライズの落とし穴とDLT

- **`specific.avro.reader=true`** — 既定は`false`で`GenericRecord`が返ります。`@KafkaListener`の引数を生成クラスで受けると`ClassCastException`になります。Protobufは`specific.protobuf.value.type`（JSON Schemaは具象型）を指定します。
- **`ErrorHandlingDeserializer`** — 失敗したレコードを`null`の値と`springDeserializerExceptionValue`ヘッダーに変えて`poll`を続行させます。レコードリスナーはこのヘッダーを見てリスナーメソッドを呼ばず、エラーハンドラーへ渡します。バッチリスナーでは失敗レコードがリスト内に`null`の値で入るので自分で確認します。
- **DLTとバイトペイロード** — `DefaultErrorHandler`と`DeadLetterPublishingRecoverer`で`<topic>.DLT`（Spring Kafka 3.3以降の既定接尾辞は`-dlt`）へ送るとき、デシリアライズ失敗レコードの値は`byte[]`です。DLTプロデューサーの値シリアライザーが元のバイトを通すように`DelegatingByTypeSerializer`などを使わないと、DLTへの書き込み自体が失敗します。詳しい構成は[Kafkaコンシューマー再試行とDLQの実務設計](/ja/posts/kafka-consumer-retry-dlq-design/)にまとめてあります。
- **スキーマIDの削除** — デシリアライザーは`use.latest.version=true`でもメッセージに埋め込まれたschema IDを先に照会します。ドキュメントが明記するようにそのIDが削除されていれば`Schema not found`でデシリアライズが失敗します。保持中のトピックのsubject・スキーマをハード削除しないでください。
- **レジストリー障害** — スキーマはクライアントにキャッシュされるのでキャッシュ済みの照会は持ちこたえます。新しいプロデューサー・コンシューマーの起動、新バージョンの登録、`latest.cache.ttl.sec`切れ後の再照会はレジストリーを待ちます。レジストリーの遅延が起動を止めないよう、タイムアウトと再試行を別に確認します。

### 4.6 Spring Kafka 4.2で押さえる変化

DLT・再試行と直接関わるものとして、`DefaultErrorHandler`・`DefaultAfterRollbackProcessor`に`maxRecoveryFailures`が追加され、recovererが例外を投げ続けるとき（例: DLTトピックが使えない）に無限の再配信を止められます。停止時に非同期結果を`shutdownTimeout`まで待ってオフセットをコミットする`awaitAsyncResultsOnStop`コンテナー属性も追加されました。またバッチ・非バッチリスナーの観測メトリクスのタグが低カーディナリティの共通タグになり、既存のPrometheusダッシュボードや記録ルールのタグを調整する必要があるかもしれません。

## 5. 破壊的変更の扱い方 — Data Contracts vs Inter-topic移行

### 5.1 互換性モードでは吸収できない変更

フィールド名の変更、意味が変わった型変更、イベントの分割・統合のように、互換性ルールでは通せない変更があります。ここではメジャーバージョンを上げて、**旧・新コンシューマーに同じトピックを同時に読ませる**か、**トピック自体を新しく作る**かの二択になります。

### 5.2 Inter-topic移行

新しいトピック（`orders.v2`）を作り、旧トピックのデータを変換して埋めた後、コンシューマーを新トピックの正確な対応オフセットへ移す方式です。ブリッジの実装は二つが一般的です。

- **アプリケーションの二重書き込みまたはOutbox:** 旧・新スキーマの両方へ発行します。二重書き込みの原子性は[Transactional Outboxパターンの実務設計](/ja/posts/transactional-outbox-pattern/)のoutboxテーブルとリレーで解決します。
- **データの源泉からのCDCで新トピックへ:** データベースの変更を[CDC Debezium PostgreSQLの実務設計](/ja/posts/cdc-debezium-postgresql-production-design/)で読み、新しいトピックへ変換して書き込みます。

難しいのは切り替え点です。2つのトピックのオフセットを対応させ、コンシューマーが抜けも重複もなくちょうど同じ地点から新トピックを読むようにし、問題が起きたら同じ地点へ戻れる必要があります。完全に隔離できる代わりに運用負担と切り替えリスクが大きい方式で、どのレジストリーでも、レジストリーなしでも使えます。

### 5.3 Data ContractsのMigration RulesとDomain Rules

Confluent Schema Registryの**Data Contracts**は、7.4以降で同じトピック内の破壊的変更を宣言的に移す**Migration Rules**を提供します。要件は明確です。**Confluent EnterpriseまたはConfluent CloudのStream Governance Advancedパッケージ**でしか動かず、Communityエディションにはありません。セルフマネージドではSchema Registryのプロパティに`resource.extension.class=io.confluent.kafka.schemaregistry.rulehandler.RuleSetResourceExtension`を追加する必要があります。

手順は次のとおりです。

1. subject設定に`compatibilityGroup`を指定します。例えばスキーマの`metadata.properties`に任意のキー`application.major.version`を置き、`compatibilityGroup`をそのキーにすると、互換性検査は同じ値同士だけを比べます。
2. 新しいメジャーバージョンのスキーマを`application.major.version: "2"`のメタデータ付きで登録します。1→2が互換でなくても通ります。
3. 新しいスキーマに`migrationRules`を付けます。`UPGRADE`は新しいコンシューマーが古いメッセージを読むとき、`DOWNGRADE`は古いコンシューマーが新しいメッセージを読むとき、`UPDOWN`は両方で実行されます。バージョンが2つ以上離れていれば1→2→3のようにtransitiveに適用されます。
4. コンシューマーをグループに固定します。`use.latest.with.metadata=application.major.version=2`と`latest.cache.ttl.sec=300`を指定すると、そのグループの最新スキーマだけを見ます。

```json
{
  "ruleSet": {
    "migrationRules": [
      {
        "name": "changeSsnToSocialSecurityNumber",
        "kind": "TRANSFORM",
        "type": "JSONATA",
        "mode": "UPGRADE",
        "expr": "$merge([$sift($, function($v, $k) {$k != 'ssn'}), {'socialSecurityNumber': $.'ssn'}])"
      },
      {
        "name": "changeSocialSecurityNumberToSsn",
        "kind": "TRANSFORM",
        "type": "JSONATA",
        "mode": "DOWNGRADE",
        "expr": "$merge([$sift($, function($v, $k) {$k != 'socialSecurityNumber'}), {'ssn': $.'socialSecurityNumber'}])"
      }
    ]
  }
}
```

`io.confluent:kafka-schema-rules`依存関係を追加するとJSONata実行器が`JSONATA`タイプとして登録されます。Avro・Protobuf・JSON SchemaはすべてJSON表現を持つので、ルールはJSONのレベルでメッセージを変換します。全コンシューマーのアップグレードが終われば`DOWNGRADE`ルールは外せます。

**Domain Rules**はスキーマ自体の品質・変換ルールです。`kind`は`CONDITION`または`TRANSFORM`、`mode`はシリアライズ時の`WRITE`、デシリアライズ時の`READ`、両方の`WRITEREAD`です。`type`は共通式言語のCEL（`CEL`、フィールド単位は`CEL_FIELD`）やJSONataなどで、`onSuccess`・`onFailure`の既定は`NONE`・`ERROR`、`WRITEREAD`のように2モードのときはカンマ区切りで2つの動作を書きます（例: `"NONE,ERROR"`）。メッセージレベルのCELルールには`message`変数が渡され、機密フィールドには`confluent:tags: ["PII"]`のようなタグを付けてポリシーと結びつけます。8.4ではスキーマ本文にインラインのデータ品質ルールを埋め込め、これはクライアントが`validation.rules.execution`を設定したとき、シリアライズ時にのみ実行され、参照されたスキーマにも適用されます（通常のルールはルートスキーマのみ）。8.4では`CEL`・`CEL_FIELD`実行器にDecimal・timestamp・Variant関数も追加されました。

制限も知っておきます。ルールは一般にルートスキーマにのみ実行され（インラインルールは例外）、Confluent CloudのKafka Connectはルール実行をサポートせず、Flink SQLとksqlDBはどちらの製品でもルール実行に対応しません。非Javaクライアントは`DLQ`アクションにまだ対応せず、JavaScriptと.NETはProtobufのマイグレーションルールに対応しません。Control Centerのスキーマ画面にはメタデータやルールが表示されません。

### 5.4 同じトピック内のマイグレーションの流れ

```mermaid
sequenceDiagram
  participant P as Producer v2
  participant T as 同じトピック orders
  participant C1 as 旧コンシューマー v1
  participant C2 as 新コンシューマー v2
  P->>T: v2スキーマで書き込む
  T-->>C1: v2メッセージを配信
  C1->>C1: DOWNGRADEルールでv1へ変換
  T-->>C2: 既存のv1メッセージを配信
  C2->>C2: UPGRADEルールでv2へ変換
```

### 5.5 オープンソースと代替戦略の比較

| 戦略 | レジストリー | 切り替えリスク | コスト | 向いている場合 |
|---|---|---|---|---|
| Inter-topic移行 | 何でも | 中（オフセット対応と巻き戻し） | 構築・運用の負担大 | ルール実行機能のないApicurioやオープンソース構成、トピックを完全に分けたい |
| Migration Rules | Confluent Enterprise・Cloud Advanced 7.4以降 | 低 | ライセンス | 旧・新コンシューマーが同じトピックで共存し順次切り替える |
| コンシューマーのアップキャスト | 何でも | 低 | アプリケーションコード | イベント数が少なく変換が単純。[イベントソーシングとCQRSの実務設計](/ja/posts/event-sourcing-cqrs-production-design/)のアップキャスターと同じ発想 |
| 新トピックへの並行発行（Outbox） | 何でも | 低 | トピック・ブリッジ管理 | 長期間共存させ、巻き戻しを容易にしたい |

Apicurio Registry 3.4.1には`VALIDITY`・`COMPATIBILITY`・`INTEGRITY`・`GOVERNANCE`のコンテンツルールと、3.4から実際に比較へ適用されるcompatibility groupがあります。ただしConfluentのJSONata・CELマイグレーションルール実行器のようにメッセージをバージョン間で変換する機能はないので、オープンソースで進めるならInter-topic移行かコンシューマーのアップキャストが現実的な選択です。

## 6. 本番の障害対応とチェックリスト

### 6.1 よくある障害と対応

| 症状 | よくある原因 | 対応 |
|---|---|---|
| シリアライズ時に`Schema not found` | `auto.register.schemas=false`なのにクライアント由来のスキーマが登録済みと微妙に違う（Protobufの先頭の点、参照バージョン） | `use.latest.version=true`、必要なら`latest.compatibility.strict=false`、生成ディスクリプターを揃える |
| 登録時に`409 Conflict` | 互換性違反 | `?verbose=true`で違反内容を確認し、モードや変更を見直す |
| コンシューマーのパーティションが停止し同じ例外が繰り返す | マジックバイトが壊れた、削除されたschema IDを持つpoison pill | `ErrorHandlingDeserializer` + DLT、警告アラート |
| 古いコンシューマーが新しいメッセージで失敗 | `BACKWARD`でプロデューサーを先に配備、必須フィールドを削除 | モード別の配備順序を守る、transitiveを検討 |
| 同じスキーマのsubjectが2つできる | 古いクライアントがassociationを読めない | 対応バージョン（Java 8.3.0以降など）へ更新し、重複subjectを整理 |
| リプレイが壊れる | subject・スキーマのハード削除 | 削除ポリシーを制限し、associationで削除を防ぐ |
| レジストリー障害で起動・登録が失敗 | キャッシュにないIDの照会、新バージョンの登録 | レジストリーの可用性・タイムアウト・再試行、`latest.cache.ttl.sec`を確認 |

### 6.2 実務チェックリスト12項目

- [ ] トピックごとにイベントの契約（スキーマ、所有者、互換性モード）を決め、既定の`BACKWARD`をそのまま使うか明示した。
- [ ] リプレイや複数コンシューマーの遅延があるトピックは`BACKWARD_TRANSITIVE`または`FULL_TRANSITIVE`を検討し、Protobufは`BACKWARD_TRANSITIVE`を既定にした。
- [ ] Subject戦略を決め、クライアントを`AssociatedNameStrategy`対応バージョン（Java 8.3.0以降など）に揃えた。
- [ ] 本番プロデューサーは`auto.register.schemas=false`で、スキーマ登録はCI/CDだけが行う。
- [ ] CIで`/compatibility/subjects/{subject}/versions/latest?verbose=true`やMavenの`test-compatibility`を通らないとデプロイされない。
- [ ] `use.latest.version`と`latest.compatibility.strict`の組み合わせを意図的に選び、`strict=false`の理由を文書化した。
- [ ] コンシューマーを`ErrorHandlingDeserializer`で包み、`specific.avro.reader=true`（またはProtobufの具象型）を確認し、デシリアライズ失敗はDLTへ送る。
- [ ] モード別の配備順序（Backwardはコンシューマー先、Forwardはプロデューサー先）をリリース手順に書いた。
- [ ] 保持中のメッセージが参照するsubject・schema IDを削除しないよう、削除ポリシーとassociationによる保護を決めた。
- [ ] ブローカーのSchema ID Validationを使うなら、Enterpriseライセンス、`confluent.value.schema.validation`、ブローカーとクライアントのsubject戦略の一致を確認した。
- [ ] JSON Schemaは`STRICT`・`LENIENT`ポリシーと`additionalProperties`を決め、`LOGICAL`を全体で有効にする前に継承subjectを確認した。
- [ ] 破壊的変更はInter-topic移行・Migration Rules・コンシューマーのアップキャストのいずれかで処理計画を決め、レジストリー障害・キャッシュTTL・監視を確認した。

### 6.3 関連記事

- [Kafkaコンシューマー再試行とDLQの実務設計](/ja/posts/kafka-consumer-retry-dlq-design/)
- [Transactional Outboxパターンの実務設計](/ja/posts/transactional-outbox-pattern/)
- [CDC Debezium PostgreSQLの実務設計](/ja/posts/cdc-debezium-postgresql-production-design/)
- [イベントソーシングとCQRSの実務設計](/ja/posts/event-sourcing-cqrs-production-design/)
- [メッセージキュー比較 — Kafka・RabbitMQ・SQS実務設計](/ja/posts/message-queue-kafka-rabbitmq-sqs-design/)
- [APIバージョニングと後方互換性の実務設計](/ja/posts/api-versioning-backward-compatibility-design/)
- [gRPCの実務設計](/ja/posts/grpc-production-design/)

---

スキーマ進化の要点は「スキーマをうまく書くこと」ではなく、**変えたときに何が壊れるかを登録の時点で機械に判断させること**です。Confluent Schema Registry 8.4.1でもApicurio Registry 3.4.1でも、Wire Formatとschema ID、subjectごとの互換性モード、モードに合った配備順序という原則は同じです。本番プロデューサーの自動登録を切り、CIで互換性検査を通し、クライアントを`AssociatedNameStrategy`対応バージョンに揃え、破壊的変更はMigration RulesやInter-topic移行で分離しておけば、スキーマ変更は障害ではなくリリース手順の一部になります。
