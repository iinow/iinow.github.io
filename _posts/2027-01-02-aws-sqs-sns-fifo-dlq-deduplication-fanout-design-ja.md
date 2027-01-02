---
layout: post
title: "AWS SQSとSNSの実務設計：Fair Queue、1MiBペイロード、FIFO高スループット、DLQ・ファンアウトまで"
summary: "SQSのFair Queue、1MiBペイロード、FIFO高スループットと重複排除、DLQリドライブ、SNSのファンアウト・フィルター・料金まで公式ドキュメントで整理します。"
image: /img/og/aws-sqs-sns-fifo-dlq-deduplication-fanout-design-ja.png
image_alt: "AWS SQSとSNSの実務設計：Fair Queue、1MiBペイロード、FIFO高スループット、DLQ・ファンアウトまで"
category: 開発
lang: ja
ref: aws-sqs-sns-fifo-dlq-deduplication-fanout-design
permalink: /ja/posts/aws-sqs-sns-fifo-dlq-deduplication-fanout-design/
---

<dl class="facts">
  <div><dt>最大ペイロード</dt><dd>1<small>MiB</small></dd></div>
  <div><dt>重複排除窓</dt><dd>5<small>分</small></dd></div>
  <div><dt>Fair リクエスト</dt><dd>$0.10</dd></div>
  <div><dt>ソウル FIFO 上限</dt><dd class="long">2,400<small>TPS</small></dd></div>
</dl>

メッセージキューの障害の多くは、処理量が足りないことではなく **デフォルト値と前提が食い違っている状態** から始まります。FIFO キューを作ったのにソウルリージョンの高スループット上限が 2,400 TPS で詰まる。共有の Standard キューで 1 テナントだけが暴走し、ほかのテナントの dwell time が跳ね上がる。DLQ を付けたのに保持期間が元のキューより短く、調査する前にメッセージが消える。256 KiB を超えるペイロードを S3 に逃がそうとクライアントライブラリを入れようとして、2025 年以降は既定の上限が 1 MiB に上がっていることを知らない、といった具合です。

2025 年から 2026 年にかけて、Amazon SQS と SNS はかなり変わりました。SQS には **Fair Queue**(2025-07-21)と **1 MiB ペイロード**(2025-08-04)が入り、SNS には **FIFO 高スループットモード**(2025-01-21)、**Standard トピックの Fair Queue 連携**(2025-07-31)、**新しいフィルター演算子 3 種**(2025-07-31)、**1 MiB ペイロードのオプトイン**(2026-09-18)が加わりました。その間に SNS Message Data Protection は新規顧客向けに終了し(2026-04-30)、EventBridge も 1 MiB のイベントに対応しました(2026-01-29)。

本記事は 2026 年 12 月末〜2027 年 1 月初旬の公式ドキュメント(`docs.aws.amazon.com/sqs/`、`sns/`、AWS General Reference、料金ページ、AWS プライスリストファイル SQS 2026-12-10・SNS 2026-12-15、What's New)を確認し、実務設計の順番で整理します。ドル金額はソウル(`ap-northeast-2`)と `us-east-1` をプライスリストで直接比較し、ドキュメント間で数値が違う箇所は両方を併記しました。

1. 2025〜2026 年の変化と選択基準 — SQS Standard・FIFO・Fair Queue、SNS Standard・FIFO
2. SQS Fair Queue — ノイジーネイバーの検知、静かなテナントの優先、SNS Standard トピック連携
3. FIFO 高スループット・重複排除・パーティショニング — リージョン別 TPS、5 分の重複排除窓、SNS FIFO
4. 1 MiB ペイロード — SQS・SNS・EventBridge で条件が異なる、チャンク課金
5. Visibility Timeout、DLQ、リドライブ、Lambda イベントソースマッピング
6. SNS ファンアウト・フィルターポリシー・料金・トラブルシューティング・チェックリスト 12 項目

## 1. 2025〜2026 年の変化と選択基準

### 1.1 2025〜2026 年の変更タイムライン

| 日付・サービス | 変更と実務上の意味 |
|---|---|
| 2025-01-21 SNS | FIFO トピックの高スループットモード `FifoThroughputScope=MessageGroup`。既定はグループ当たり 300 MPS、トピック当たり 3,000 MPS(または 20 MB/s) |
| 2025-07-17 SNS | クロスリージョン配信の拡大。オプトインリージョン間の SQS・Lambda 配信、既定リージョン→オプトインリージョンの Lambda 配信を追加 |
| 2025-07-21 SQS | Fair Queue の提供開始。Standard キューのメッセージに `MessageGroupId` を付けると、ノイジーネイバーを検知して静かなテナントを優先 |
| 2025-07-31 SNS | Standard トピックの `MessageGroupId` が購読済み SQS Standard キューの Fair Queue を有効化。同日、フィルター演算子 wildcard・anything-but wildcard・anything-but prefix を追加 |
| 2025-08-04 SQS | 最大メッセージサイズを 256 KiB から 1 MiB に拡大。Standard・FIFO とも、Lambda イベントソースマッピング(ESM)も 1 MiB 対応 |
| 2026-01-29 EventBridge | イベントバスの最大ペイロードを 256 KB から 1 MB に拡大 |
| 2026-04-30 SNS | Message Data Protection が新規顧客向けに終了。既存ポリシーは継続し、代替は Lambda + Amazon Bedrock Guardrails |
| 2026-09-18 SNS | トピック属性 `MaximumMessageSize` のオプトインで最大 1 MiB。256 KiB を超えると購読プロトコルと購読数に制限 |

### 1.2 何を選ぶか

| 選択肢 | 特徴と使う場面 |
|---|---|
| SQS Standard | 順序保証なし、ほぼ無制限の処理量。処理の分散とバッファリングの基本形 |
| SQS Standard + Fair Queue | Standard キューに `MessageGroupId` を付けてテナントごとの dwell time を守る。順序保証はなし |
| SQS FIFO | メッセージグループ単位の厳密な順序と 5 分の重複排除。既定は API 操作当たり 300 TPS、高スループットモードで拡張 |
| SNS Standard トピック | 1 つのイベントを複数の SQS・Lambda・HTTP・SMS にファンアウト。購読ごとのフィルターと DLQ |
| SNS FIFO トピック | SQS キューにのみ配信(FIFO・Standard キューとも購読可)。順序と重複排除。メール・SMS・HTTP の直接購読は不可 |

最初に問うのは 3 つです。**順序が必要か**(FIFO)、**複数テナントが 1 つのキューを共有するか**(Fair Queue)、**1 つのイベントを複数の消費者へ送るか**(SNS ファンアウト)。3 つとも「いいえ」なら、SQS Standard の単一キューが最も単純で安価です。

```mermaid
flowchart TB
  A["メッセージ配信の設計"] --> B{"順序保証が必要か"}
  B -->|"はい"| C{"1グループの処理量が大きいか"}
  C -->|"はい"| D["SQS FIFO + 高スループット"]
  C -->|"いいえ"| E["SQS FIFO 標準モード"]
  B -->|"いいえ"| F{"テナントごとの公平性"}
  F -->|"はい"| G["SQS Standard + Fair Queue"]
  F -->|"いいえ"| H{"複数購読者へ配信するか"}
  H -->|"はい"| I["SNS トピック + フィルター"]
  H -->|"いいえ"| J["SQS Standard 単一キュー"]
```

## 2. SQS Fair Queue — in-flight の偏りからノイジーネイバーを検知する

### 2.1 仕組み

Fair Queue は、複数テナントが共有する Standard キューで 1 テナントがキューを詰まらせ、ほかのテナントの **dwell time**(キュー到着から処理完了までの滞在時間)を伸ばす問題を自動的に緩和します。プロデューサーがテナント識別子を `MessageGroupId` に載せて送ると、SQS は処理中の **in-flight 状態の分布** を監視してノイジーネイバーを判定し、ほかのテナントのメッセージ配信を優先します。

- **有効にするのは `MessageGroupId` だけです。** すべての SQS Standard キューで、`MessageGroupId` があるメッセージに自動適用され、コンシューマー側のコード変更・API レイテンシへの影響・スループット制限はありません。`MessageGroupId` がないメッセージはそれぞれ別テナントとして扱われるため、公平性を効かせたいなら全メッセージにテナント ID(顧客 ID、クライアント ID、リクエスト種別)を付けることが推奨されます。
- **検知は 2 つの指標で行います。** ① 同時性の占有率(concurrency share):そのテナントの in-flight メッセージがキュー全体の **10% を超え、かつ自分のメッセージが 30 件以上** あるとき。② 処理時間の占有率(processing time share):メッセージ数は少なくても処理が長く、直近のコンシューマー処理時間の **10% を超える** とき。どちらか一方でノイジーと判定され、分散システムのためしきい値は近似値です。
- **配信順だけを変えます。** ノイジーテナントのメッセージを破棄したりスロットルしたりはしません。静かなテナントのメッセージが待っている間はそちらを先に配信し、ない場合はノイジーテナントのメッセージも通常どおり配信します。ノイジーが複数なら in-flight が最も少ないテナントから順に配信します。
- **解除条件** は、そのテナントのバックログが消費し尽くされたとき、または **5 分間連続して in-flight がなかったとき** です。
- **テナントごとの消費レート制限はありません。** テナント数の上限もなく、スループットも Standard キュー同様ほぼ無制限です。つまり「公平性」は保証された取り分を配るのではなく、静かなテナントの遅延を守る方向に働きます。
- **同時性が低すぎると検知が弱まります。** 同時性占有率がしきい値を下回ると処理時間占有率だけで検知されるため、コンシューマーの同時処理量を十分に確保する必要があります。Lambda ESM なら関数の同時実行数とバッチサイズが in-flight 数を決めるので、両方を合わせて見ます。

```mermaid
flowchart TB
  P["テナントIDを付与"] --> Q["SQS Standard キュー"]
  Q --> D{"ノイジー検知"}
  D -->|"10%超・30件以上"| N["ノイズグループ判定"]
  D -->|"処理時間10%超"| N
  D -->|"該当なし"| R["静かグループを優先"]
  N --> R
  R --> C["コンシューマー変更なし"]
```

### 2.2 SNS Standard トピックからの Fair Queue

2025-07-31 以降、SNS Standard トピックへの発行時にも `MessageGroupId` を指定できます。グループ ID は **購読された SQS Standard キューにのみ転送** されて Fair Queue を有効にし、ほかのエンドポイント種別(HTTP、メール、Lambda など)には使われず送られません。値の検証は FIFO トピックと同じです(最大 128 文字、英数字と指定の記号)。SNS Standard トピックは順序を保証しないため、ここでの `MessageGroupId` は順序キーではなく公平性の識別子として扱います。

### 2.3 監視と課金

Fair Queue は通常のキューメトリクスに加えて **静かなグループ基準のメトリクス** を出力します。ノイジーテナントのせいでキュー全体の数値が悪化しても、quiet グループのメトリクスは静かなテナントが影響を受けていないかを見せてくれます。

| メトリクス | 意味 |
|---|---|
| `ApproximateNumberOfNoisyGroups` | ノイジーと判定されたメッセージグループ数 |
| `ApproximateNumberOfMessagesVisibleInQuietGroups` | ノイジーグループを除いた可視メッセージ数(本来のバックログ) |
| `ApproximateNumberOfMessagesNotVisibleInQuietGroups` | ノイジーグループを除いた in-flight メッセージ数 |
| `ApproximateNumberOfMessagesDelayedInQuietGroups` | ノイジーグループを除いた遅延メッセージ数 |
| `ApproximateAgeOfOldestMessageInQuietGroups` | ノイジーグループを除いた最古メッセージの経過時間 |

特定テナントが原因か調べるには、CloudWatch Contributor Insights で上位 N の寄与者を見るほうが、高カーディナリティなメトリクス費用を抑えられます。

課金は **Standard リクエスト料金に Fair Queue リクエスト料金を加える二重課金** です。送信・受信・削除・可視性変更のリクエストに `MessageGroupId` があるメッセージが少なくとも 1 件含まれると、Fair Queue 料金(`$0.10`/100 万リクエスト、ソウル・バージニアとも同じ)が加算され、ほかの API は Standard 料金のみです。つまりテナント ID を付けた瞬間、そのキューの主要 API コストは 25% 上がります(`$0.40 → $0.50`/100 万)。

```bash
aws sqs send-message \
  --queue-url https://sqs.ap-northeast-2.amazonaws.com/123456789012/events-queue \
  --message-body '{"eventId":"evt-1042","tenantId":"tenant-42"}' \
  --message-group-id tenant-42
```

```java
SqsClient sqs = SqsClient.builder().region(Region.AP_NORTHEAST_2).build();

// Standard キュー + Fair Queue: MessageGroupId = テナント ID(順序保証なし)
sqs.sendMessage(SendMessageRequest.builder()
    .queueUrl(queueUrl)
    .messageBody(body)
    .messageGroupId("tenant-" + tenantId)
    .build());

// FIFO: グループ ID + 重複排除 ID
sqs.sendMessage(SendMessageRequest.builder()
    .queueUrl(fifoQueueUrl)
    .messageBody(body)
    .messageGroupId("order-" + orderId)
    .messageDeduplicationId(eventId)
    .build());
```

## 3. FIFO 高スループット・重複排除・パーティショニング

### 3.1 標準モードと高スループットモード

FIFO キューは標準モードで **API 操作(SendMessage・ReceiveMessage・DeleteMessage)当たり 300 TPS**、10 件バッチなら 3,000 メッセージ/秒です。高スループットモードはキューの属性を 2 つ変えて有効にします。

- `DeduplicationScope=messageGroup` — 重複排除の範囲をキュー全体からメッセージグループ単位へ。
- `FifoThroughputLimit=perMessageGroupId` — スループット上限をキュー単位ではなくメッセージグループ ID 単位へ。

コンソールでは「Enable high throughput FIFO」を 1 つ選ぶと両方設定されます。どちらかを変えると通常スループットに戻り、重複排除は指定した範囲で動きます。SQS は FIFO のデータを内部の **パーティション** に保存し、`MessageGroupId` をハッシュして格納先を決めます。パーティション当たりバッチ 3,000 メッセージ/秒(非バッチ 300 TPS)で、パーティションの上限に近づくとリージョンクォータまで自動で増え、利用率が低いと減ります。グループ ID を多様に分けるほど並列性が上がります。

| リージョン群 | 非バッチ TPS | バッチメッセージ/秒 |
|---|---|---|
| バージニア・オレゴン・アイルランド | 70,000 | 700,000 |
| オハイオ・フランクフルト | 19,000(General Reference は 18,000) | 190,000(General Reference は 180,000) |
| ムンバイ・シンガポール・シドニー・東京・スペイン | 9,000 | 90,000 |
| ロンドン・サンパウロ | 4,500 | 45,000 |
| そのほかの全リージョン(ソウルを含む) | 2,400 | 24,000 |

同じ表が公式ドキュメント 2 か所で異なります。SQS メッセージクォータ(Developer Guide)はオハイオ・フランクフルトを 19,000 TPS・190,000 MPS、スペインを 9,000 グループに入れ、AWS General Reference のサービスコータ表は 18,000・180,000 でスペインを含めていません。**ソウル(`ap-northeast-2`)は両ドキュメントとも「そのほかのリージョン」で 2,400 TPS・24,000 MPS** です。ソウルで高スループット FIFO を使うなら、この上限とメッセージグループ数をまず計算する必要があります。

バッチ API では同じ `MessageGroupId` をまとめるのがよく、削除は 1 回の `ReceiveMessage`(`MaxNumberOfMessages=10`)で受け取ったレシートハンドルを `DeleteMessageBatch` にまとめるとパーティションを活かせます。FIFO キューの in-flight 上限はキュー当たり **120,000 件** で、上限に達してもエラーにはならず処理に影響することがあるため、AWS Support で増設を申請します。

### 3.2 重複排除 — 5 分間の窓

| 項目 | 内容 |
|---|---|
| 重複排除窓 | 5 分。この間に同じ `MessageDeduplicationId` で再送してもキューには追加されない |
| 明示 ID | `MessageDeduplicationId` を送ればその値が基準。再試行でも同じ ID を使えば順序を崩さず重複も生じない |
| 内容ベース | `ContentBasedDeduplication=true` ならメッセージ **本文** の SHA-256 ハッシュを使用。メッセージ属性はハッシュに含まれない |
| 高スループット範囲 | `DeduplicationScope=messageGroup` ならグループごとに 5 分の窓、既定はキュー全体で 1 つの窓 |
| SNS FIFO | 発行時の重複排除 ID は必須で、購読 SQS FIFO キューにそのまま渡る。内容ベースも属性を除き、明示 ID があれば明示 ID が優先 |
| フィルター併用 | SNS FIFO トピックにメッセージフィルターを付けると、最大 1 回(at-most-once)の配信になる |

FIFO の「ちょうど 1 回」処理は条件付きです。同じグループのメッセージは前のメッセージが削除されるか可視性タイムアウトが切れるまで次が見えず、順序はグループ内だけで守られます。プロデューサーが 5 分以内に同じ重複排除 ID で再試行しても重複は生じませんが、コンシューマーが削除する前に可視性時間が切れると再度受け取るので、べき等性は依然としてアプリケーションの責任です。SNS FIFO の exactly-once も、購読 SQS FIFO キューの存在・権限、可視性時間内の削除、フィルターなし、ネットワーク断なしの 4 条件がそろったときだけ成り立ちます。

### 3.3 SNS FIFO の高スループットと配信ルール

SNS FIFO トピックの既定は `FifoThroughputScope=Topic` で、重複排除はトピック全体、スループットは **トピック当たり 3,000 MPS または 20 MB/s の先に掛かるほう** です。`MessageGroup` にすると重複排除がグループ単位になり、スループットはリージョンのアカウントクォータまで上がります。この値は一度変えると `Topic` に戻せないため、作成時に設定するのが推奨されます。

- **リージョン別の発行上限(アカウント当たり)**:バージニア 30,000 MPS、オレゴン・アイルランド 9,000 MPS、オハイオ・北カリフォルニア・ムンバイ・**ソウル**・シンガポール・シドニー・東京・フランクフルトは Standard 1,500 MPS・FIFO 3,000 MPS、そのほかのリージョンは Standard 300・FIFO 3,000 MPS です。
- **グループ当たりの上限は 300 MPS** です。高スループットモードでも 1 つのメッセージグループは 300 MPS を超えないので、処理量を上げるにはグループ ID を増やします。
- **急増時は一時的にスロットル** されることがあり、トピックの拡張中は重複排除窓の長さほど続く場合があります。だからこそ `MessageGroup` はトピック作成時に有効にするのがよいのです。
- **購読キューも上げてください。** 高スループットの SNS FIFO トピックに SQS FIFO キューを購読している場合、そのキューでも高スループットモードを有効にすることが推奨されます。
- **配信先**:SNS FIFO トピックは SQS FIFO キュー(順序・重複排除を維持)と SQS Standard キュー(順序非保証、重複あり)に配信できます。メール・SMS・モバイルプッシュ・HTTP(S) などの顧客管理エンドポイントは購読自体がエラーになり、Lambda は SQS キューを経由する必要があります。
- **クロスリージョン FIFO** はリージョン間の遅延のため、同じグループ内のスループットが下がることがあります。

```bash
aws sqs create-queue --queue-name orders.fifo \
  --attributes '{
    "FifoQueue":"true",
    "ContentBasedDeduplication":"false",
    "DeduplicationScope":"messageGroup",
    "FifoThroughputLimit":"perMessageGroupId",
    "VisibilityTimeout":"60",
    "MessageRetentionPeriod":"345600",
    "ReceiveMessageWaitTimeSeconds":"20"
  }'

aws sns create-topic --name order-events.fifo \
  --attributes FifoTopic=true,FifoThroughputScope=MessageGroup
```

## 4. 1 MiB ペイロード — サービスごとに条件が違う

### 4.1 上限の比較

| サービス | 最大サイズと条件 |
|---|---|
| SQS | 既定・最大 **1 MiB**(1,048,576 バイト、属性を含む)。2025-08-04 以降。それより大きい場合は Extended Client の S3 ポインタで 2 GB(Java・Python、同期クライアントのみ) |
| SNS | 既定は 256 KiB。`MaximumMessageSize` を 1,024〜1,048,576 に上げて初めて 1 MiB。256 KiB 超では SQS・Firehose・Lambda 購読のみ、トピック当たり購読 100 件以下 |
| EventBridge | 1 MiB(2026-01-29、一部の新しいリージョンを除く) |
| Lambda | 非同期呼び出しは 1 MiB(SQS ESM を含む)。同期呼び出しは 6 MB で、SQS バッチイベント全体もこの 6 MB を超えられない |

### 4.2 SQS 1 MiB — 既定値が上がった

SQS は Standard・FIFO とも最大メッセージサイズが **1 MiB** で、`MaximumMessageSize` も 1,024〜1,048,576 バイトの範囲で設定できます。サイズ制限には本文だけでなく、メッセージ属性の名前・型・値も含まれます。1〜10 件のバッチでは **合計ペイロードも 1 MiB 以下** でなければならず、Lambda ESM も 1 MiB のペイロードをそのまま受け取ります。AWS General Reference の SQS クォータ表にはまだ `Message Size 256 KB` と書かれた箇所がありますが、Developer Guide のメッセージクォータ・`SendMessage` API・料金ページがすべて 1 MiB を前提にしているため、更新が遅れているページと見られます。

- **料金の罠**:SQS リクエストはペイロードの **64 KB チャンクごとに 1 リクエスト** として課金されます。1 MiB のメッセージ 1 件は **16 リクエスト**、200 KB なら 4 リクエストです。256 KiB 時代に 4 リクエストだったメッセージが 1 MiB になると 16 倍になるので、大きいペイロードをそのまま送る前に費用を計算します。
- **もっと大きいメッセージ**:SQS Extended Client Library(Java・Python)は本文を S3 に置き参照だけを SQS に送り、最大 2 GB を扱えます。このライブラリは同期クライアントでしか動きません。
- 1 MiB の上限は設定で有効にするものではなく、新規・既存キューに自動で適用されます。以前に `MaximumMessageSize` を 256 KiB と明示したキューだけ値を上げ直します。

```bash
aws sqs set-queue-attributes \
  --queue-url https://sqs.ap-northeast-2.amazonaws.com/123456789012/orders-queue \
  --attributes MaximumMessageSize=1048576
```

### 4.3 SNS 1 MiB — オプトインとその代償

SNS の既定上限は今も **256 KiB**(262,144 バイト)です。トピック属性 `MaximumMessageSize` を 1,024〜1,048,576 バイトに上げて初めて 1 MiB を受け付けます。2026-09-18 に全リージョンへ入り、256 KiB を超えるには次の条件を **トピックが満たす** 必要があります。1 つでも破ると `InvalidParameter` になります。

| 条件 | 256 KiB 超の場合 |
|---|---|
| 購読プロトコル | Amazon SQS、Amazon Data Firehose、AWS Lambda のみ。HTTP(S)・メール・SMS・モバイルプッシュは不可 |
| 購読数 | トピック当たり **100 件以下**。既存トピックを上げる場合も、すでに 100 件以下で未対応の購読が 1 つもないこと |
| サイズ検証 | 本文 + メッセージ属性の合計を `MaximumMessageSize` と比較。超えると `InvalidParameter` |
| `PublishBatch` | バッチ内の **全メッセージの合計** をトピックの `MaximumMessageSize` と比較。1 MiB メッセージを複数まとめることはできない |
| SQS 購読 | 購読先 SQS キューの `MaximumMessageSize` は適用されず、**トピックの `MaximumMessageSize`** が実効上限 |
| Firehose 購読 | レコード上限が 1,000 KiB(1,024,000 バイト)で SNS メタデータを含むため、Firehose があるならトピック上限をそれより低く |
| Lambda 購読 | 非同期呼び出し上限は 1 MiB。追加設定なし |

- **料金の罠**:SNS Standard トピックは発行データの **64 KB チャンクごとに 1 リクエスト** なので、1 MiB の発行は 16 リクエストです。一方 FIFO トピックは 1 KB〜最大 1 MiB を **メッセージ 1 件(最低 1 KB)** として数え、別に GB 当たりのペイロード料金が付きます。
- **もっと大きいメッセージ**:SNS Extended Client Library(Java)は S3 ポインタで最大 2 GB を扱え、Standard・FIFO 両トピックに対応します。

```bash
aws sns set-topic-attributes \
  --topic-arn arn:aws:sns:ap-northeast-2:123456789012:order-events \
  --attribute-name MaximumMessageSize \
  --attribute-value 1048576
```

### 4.4 インライン vs クレームチェック — 1 MiB になったからといって全部載せない

| 方式 | 使う場面と費用 |
|---|---|
| インライン(≤1 MiB) | 単純でコンシューマー側の変更が不要。64 KB チャンクごとのリクエスト課金、コンシューマーのメモリと処理時間が増える |
| S3 ポインタ(Extended Client、2 GB) | 1 MiB 超、複数の消費者が同じデータを再利用、監査・追跡が必要。S3 の保存・リクエスト料金は別、同期クライアントのみ |
| 圧縮(gzip など) | 1 MiB により多く入れられるが、CPU オーバーヘッドと圧縮率の予測が必要 |
| データ分割 | 小さなイベントに分けて順序を自前で管理。複雑さが最も大きい |

1 MiB が既定になっても、**複数の消費者が同じ大きなデータを読む場合** や監査・再現が重要な場合はクレームチェック(S3 ポインタ)のほうが優れています。大きなペイロードをインラインに移すと Lambda のメモリと実行時間も増えるため、負荷テストをやり直してください。

## 5. Visibility Timeout、DLQ、リドライブ、Lambda ESM

### 5.1 可視性タイムアウトとロングポーリング

| 項目 | 既定値・範囲・注意 |
|---|---|
| 可視性タイムアウト | 既定 30 秒、0〜12 時間。`ChangeMessageVisibility` で延長・短縮、0 なら即座にほかの消費者へ見える |
| ハートビート | 処理が長い作業は定期的に延長。12 時間の上限は超えられない |
| ロングポーリング | `WaitTimeSeconds` 1〜20 秒。キューの既定は `ReceiveMessageWaitTimeSeconds`、0 ならショートポーリング |
| メッセージ保持 | 既定 4 日、60 秒〜14 日 |
| 遅延配信 | `DelaySeconds` 0〜15 分 |
| バッチ | リクエスト当たり最大 10 件、合計 1 MiB |
| Standard in-flight | 約 120,000 件。上限ではショートポーリングが `OverLimit` エラー、ロングポーリングはエラーを返さず新メッセージを返さない |
| FIFO in-flight | キュー当たり 120,000 件(エラーなし、処理に影響、増設は Support 依頼)。グループの並列性は `ApproximateNumberOfGroupsWithInflightMessages` で確認 |

ショートポーリングはサーバの一部だけを標本にして、メッセージがなくてもすぐ空応答を返します。ロングポーリングは全サーバを照会し、メッセージが来るまで最大 20 秒待ちます。空応答もリクエストとして課金されるので、コンシューマーが暇な時間が長いサービスは `ReceiveMessageWaitTimeSeconds=20` を既定のように設定します。処理したくないメッセージを `ChangeMessageVisibility` で 0 にしてすぐ戻すのも、再試行の遅延を減らす方法です。

### 5.2 DLQ とリドライブポリシー

| 項目 | 内容 |
|---|---|
| アカウント・リージョン・種類 | DLQ は元キューと同じアカウント・リージョン、同じ種類であること。FIFO の元キューは FIFO DLQ のみ |
| `maxReceiveCount` | 1〜1,000。その回数受け取って削除しないと DLQ に移動 |
| Standard の並べ替え | `maxReceiveCount > 3` なら 3 回以上受け取って未削除のメッセージをキューの後ろに移動。`ApproximateAgeOfOldestMessage` はしきい値を超えない次のメッセージの経過時間になる |
| 保持の罠(Standard) | DLQ に移っても **元の enqueue タイムスタンプを維持**。DLQ の保持期間が元キューより短いと先に期限切れになる |
| 保持の罠(FIFO) | DLQ に移るときに **enqueue タイムスタンプを初期化** |
| 順序 | 順序が重要な FIFO には DLQ を使わないよう公式ドキュメントが警告(順序が崩れ得る) |
| `RedriveAllowPolicy` | DLQ に付けるポリシー。`allowAll`(既定)、`byQueue`(元キューの ARN 最大 10 件)、`denyAll` |
| DLQ アラーム | 自動移動は `NumberOfMessagesSent` に現れない。`ApproximateNumberOfMessagesVisible` でアラーム |
| 保持期間の推奨 | DLQ の保持を元キューより長く、できれば 14 日 |

### 5.3 DLQ リドライブ — メッセージを戻す API

| API | 役割 |
|---|---|
| `StartMessageMoveTask` | DLQ から対象キューへの非同期移動を開始。既定の対象は元キュー、同じ種類なら別のキューも可 |
| `ListMessageMoveTasks` | その DLQ の直近のタスク最大 10 件を取得 |
| `CancelMessageMoveTask` | `RUNNING` 状態のタスクを取消。すでに移したメッセージは残る |
| 必要な権限 | DLQ に Receive・Delete・GetQueueAttributes・Start(取消は Cancel)、対象キューに SendMessage、SSE なら KMS Decrypt・GenerateDataKey |

リドライブは最大 **36 時間**、アカウント当たり同時に **100 タスク** までで、コンソールで指定するカスタム速度の上限は **500 メッセージ/秒** です。移動中のフィルタリングや修正は未対応です。リドライブしたメッセージは **新しいメッセージ** として扱われ、保持期間が初期化され新しい `messageId`・`enqueueTime` が付きます。FIFO キューから FIFO DLQ へ移したときは重複排除 ID が元メッセージ ID に置き換わり、同じ重複排除 ID を使っていた独立メッセージ 2 件が DLQ で 1 件にまとまらないようにします。リドライブされたメッセージは新しいプロデューサーのメッセージと到着順に混ざるため、順序に依存する消費者は速度を落として徐々に上げ、べき等性を確認します。

```bash
aws sqs start-message-move-task \
  --source-arn arn:aws:sqs:ap-northeast-2:123456789012:orders-dlq.fifo \
  --destination-arn arn:aws:sqs:ap-northeast-2:123456789012:orders.fifo \
  --max-number-of-messages-per-second 50

aws sqs list-message-move-tasks \
  --source-arn arn:aws:sqs:ap-northeast-2:123456789012:orders-dlq.fifo
```

### 5.4 Lambda ESM と SQS

| 設定 | 推奨・制限 |
|---|---|
| 可視性タイムアウト | 関数タイムアウトの **最低 6 倍**。バッチウィンドウが 0 より大きければ `6 × タイムアウト + バッチウィンドウ` |
| 関数タイムアウト | キューの可視性タイムアウト以下であること(ESM 作成・更新時に検証、関数タイムアウトだけ変えたときは検証しない) |
| `maxReceiveCount` | 最低 5 を推奨 |
| バッチサイズ | Standard は最大 10,000、FIFO は 10(プロビジョンドモードは 10,000)。10 件超ならバッチウィンドウ 1 秒以上 |
| バッチウィンドウ | 0〜300 秒。FIFO はプロビジョンドモードのみ |
| 部分バッチ失敗 | `ReportBatchItemFailures` で失敗した項目だけ再試行。なければバッチ全体が再び見える |
| プロビジョンドモード | 最小ポーラー 2〜200(既定 2)、最大 2〜10,000(既定 200)。ポーラー当たり 1 MB/s・同時呼び出し 10・ポーリング 10/s、最大 100,000 同時呼び出し。追加料金 |
| 既定の拡張 | 5 バッチで開始し、毎分 300 ずつ増えて最大 1,250 同時呼び出し。予約済み同時実行数を使うなら最低 5 |
| ペイロード | バッチイベント全体が同期呼び出しの 6 MB 上限以下 |

Lambda が SQS メッセージの処理に失敗すると、既定ではバッチ全体をキューに戻し、可視性時間が過ぎてから再び受け取ります。部分バッチ応答を使わないと成功したメッセージまで再処理されるので `ReportBatchItemFailures` を有効にし、関数タイムアウトを上げるときはキューの可視性タイムアウトを先に上げて同じメッセージを二重処理しないようにします。

### 5.5 SNS 購読の DLQ

SNS の DLQ はトピックではなく **購読** に付きます。購読と DLQ は同じアカウント・リージョンで、FIFO トピックの購読は FIFO キュー、Standard トピックの購読は Standard キューを使います。AWS 管理エンドポイント(SQS・Lambda)へのサーバーエラーは最大 100,015 回・23 日間にわたって再試行し、HTTP・SMTP・SMS・モバイルプッシュは 50 回・6 時間です。クライアントエラー(エンドポイント削除や権限変更など)は再試行しません。暗号化された SQS を DLQ にするには SNS のサービスプリンシパルに KMS 権限を与えるカスタマー管理キーポリシーが必要で、DLQ のアラームは `ApproximateNumberOfMessagesVisible` で行います。

## 6. SNS ファンアウト・フィルター・料金・運用

### 6.1 フィルターポリシーと新しい演算子

SNS の購読フィルターポリシーは JSON オブジェクトで、`FilterPolicyScope` に応じてメッセージの **属性**(`MessageAttributes`、既定)か **本文**(`MessageBody`、整形式の JSON であること)のキーを評価します。ポリシーに書いたすべてのキーが一致する必要があり(AND)、1 つのキーの中では並べた値のどれか 1 つが一致すれば十分です(OR)。ポリシーにないキーは無視されます。

| 演算子 | 例 |
|---|---|
| 完全一致 | `"eventType": ["order.created"]` |
| anything-but | `"region": [{"anything-but": ["test", "staging"]}]` |
| prefix・suffix | `"orderId": [{"prefix": "ord-"}], "file": [{"suffix": ".json"}]` |
| anything-but prefix | `"tenant": [{"anything-but": {"prefix": "test-"}}]`(2025-07-31) |
| wildcard | `"eventType": [{"wildcard": "order.*"}]`(2025-07-31) |
| anything-but wildcard | `"path": [{"anything-but": {"wildcard": "*.tmp"}}]`(2025-07-31) |
| numeric | `"amount": [{"numeric": [">=", 100, "<", 500]}]` |
| IP・大文字小文字無視・exists | CIDR アドレス、`{"equals-ignore-case": "..."}`、`{"exists": false}` |

```json
{
  "eventType": [{"wildcard": "order.*"}],
  "amount": [{"numeric": [">=", 100]}],
  "tenant": [{"anything-but": {"prefix": "test-"}}]
}
```

フィルターポリシーはトピック当たり 200 件、アカウント当たり 10,000 件までで、追加・変更が完全に反映されるまで最大 **15 分** かかります。属性ベースのフィルタリングは無料ですが、本文ベースは購読ごとにスキャンしたアウトバウンドデータの GB 当たりで課金され、**一致したメッセージも除外されたメッセージも** 計算対象で、メッセージ当たり最低 1 KB が付きます。

| 設定 | 動作と注意 |
|---|---|
| `FilterPolicyScope=MessageAttributes` | 既定。メッセージ属性だけを評価、無料 |
| `FilterPolicyScope=MessageBody` | JSON 本文を評価。GB 当たりのスキャン料金、メッセージ当たり最低 1 KB |
| `RawMessageDelivery=true` | SQS・Firehose は SNS のエンベロープを外して本文だけ配信。HTTP は `x-amz-sns-rawdelivery: true` ヘッダで属性は送らない |
| Raw + SQS 属性 | 生配信を有効にした SQS 購読は属性最大 100 件。超えると破棄されクライアントエラー扱い |
| Raw + FIFO | シーケンス番号など SNS メタデータが消える |
| SNS FIFO + フィルター | フィルターを付けると at-most-once になり、exactly-once の条件から外れる |

### 6.2 ファンアウト構成とクロスリージョン配信

最も一般的なファンアウトは、SNS トピック 1 つに SQS キューを複数購読させ、購読ごとにフィルターポリシー・生配信・DLQ を分ける構成です。発行側はトピックだけを知ればよく、消費者のバッファ・再試行・バックログをキュー単位で分離できます。FIFO トピックなら購読キューも FIFO にして順序と重複排除を保ちます。

```mermaid
sequenceDiagram
  participant P as Producer
  participant T as SNS Topic
  participant Q1 as Billing Queue
  participant Q2 as Search Queue
  participant D as Billing DLQ
  P->>T: Publish eventType, amount, tenant
  T->>T: Evaluate each subscription filter
  T->>Q1: Match - deliver with raw body
  Note over Q2: No match - no delivery
  Q1->>Q1: Consumer retries until maxReceiveCount
  Q1->>D: Move after maxReceiveCount
  D-->>Q1: StartMessageMoveTask redrive
```

SNS のクロスリージョン配信は SQS キューと Lambda 関数にのみ対応します。既定で有効なリージョン同士なら `sns.amazonaws.com`、**オプトインリージョン** が関わると購読リソースポリシーのサービスプリンシパルを `sns.<リージョン>.amazonaws.com` に変える必要があります。オプトインリージョンは 2019-03-20 以降にできたリージョン(香港、ジャカルタ、バーレーン、ミラノ、ケープタウンなど)で、ソウルは既定で有効なリージョンです。2025-07-17 の拡大でオプトイン同士の SQS・Lambda 配信と、既定リージョン→オプトインリージョンの Lambda 配信が加わりました。別アカウントでも購読は可能ですが、確認手続きとキューポリシーが必要です。

```hcl
resource "aws_sqs_queue" "orders_dlq" {
  name                      = "orders-dlq.fifo"
  fifo_queue                = true
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "orders" {
  name                        = "orders.fifo"
  fifo_queue                  = true
  content_based_deduplication = false
  deduplication_scope         = "messageGroup"
  fifo_throughput_limit       = "perMessageGroupId"
  visibility_timeout_seconds  = 60
  receive_wait_time_seconds   = 20
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.orders_dlq.arn
    maxReceiveCount     = 5
  })
}

resource "aws_sqs_queue_redrive_allow_policy" "orders_dlq" {
  queue_url = aws_sqs_queue.orders_dlq.url
  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [aws_sqs_queue.orders.arn]
  })
}
```

### 6.3 料金 — ソウルとバージニアを直接比較

SQS プライスリスト(2026-12-10)基準です。Tier1 は月 1,000 億リクエストまでで、無料枠として月 100 万リクエストが全リージョン合算で差し引かれます。

| 項目 | ソウル・us-east-1 |
|---|---|
| Standard リクエスト Tier1 | `$0.40`/100 万(両リージョン同じ) |
| Standard リクエスト Tier2・Tier3 | ソウル `$0.35`・`$0.32`、バージニア `$0.30`・`$0.24` |
| FIFO リクエスト Tier1 | `$0.50`/100 万(両リージョン同じ) |
| FIFO リクエスト Tier2・Tier3 | ソウル `$0.47`・`$0.43`、バージニア `$0.40`・`$0.35` |
| Fair Queue リクエスト | `$0.10`/100 万(両リージョン同じ)。Standard 料金に加算 |
| ペイロードチャンク | 64 KB ごとに 1 リクエスト。1 MiB = 16 リクエスト |
| 課金の区分 | FIFO キューの送信・受信・削除・可視性変更だけ FIFO 料金、そのほかの API は Standard 料金 |

SNS プライスリスト(2026-12-15)基準です。Standard と FIFO で構造が異なり、ソウルは FIFO の複数項目がバージニアより 2 割ほど高くなります。

| 項目 | ソウル・us-east-1 |
|---|---|
| Standard 発行リクエスト | `$0.50`/100 万(月 100 万無料、両リージョン同じ) |
| Standard 本文ベースフィルター | ソウル `$0.11`/GB、バージニア `$0.09`/GB。一致・不一致とも対象、メッセージ当たり最低 1 KB。属性フィルターは無料 |
| FIFO 発行リクエスト | ソウル `$0.36`/100 万、バージニア `$0.30`/100 万 |
| FIFO イングレスペイロード | ソウル `$0.0204`/GB、バージニア `$0.017`/GB |
| FIFO 購読者メッセージ | ソウル `$0.012`/100 万、バージニア `$0.010`/100 万(発行数 × 購読数) |
| FIFO イグレス | ソウル `$0.0012`/GB、バージニア `$0.001`/GB |
| FIFO フィルタースキャン | ソウル `$0.11`/GB、バージニア `$0.09`/GB |
| FIFO アーカイブ | 保存 ソウル `$0.025`/GB-月・バージニア `$0.023`、処理 ソウル `$0.13`/GB・バージニア `$0.10` |
| 配信・チャンク | SQS・Lambda への配信料金はなし。SNS から出るデータ転送はインターネットデータ転送料金。Standard 発行は 64 KB ごとに 1 リクエスト(1 MiB = 16 リクエスト)、FIFO は 1 KB〜1 MiB をメッセージ 1 件(最低 1 KB)で計算 |

簡単な計算をいくつか示します。

- **Standard キュー月 2,000 万件、20 KB**:1 件 1 リクエストなので 2,000 万 − 無料 100 万 = 1,900 万 × `$0.40`/100 万 = **`$7.60`**。同じトラフィックに Fair Queue を付けると 2,000 万 × `$0.10`/100 万 = `$2.00` が加わり **`$9.60`** です。
- **同じ 2,000 万件を FIFO で**:(2,000 万 − 100 万) × `$0.50`/100 万 = **`$9.50`**。Standard より高いですが、順序と重複排除が付いた価格です。
- **1 MiB メッセージ 100 万件(Standard)**:1 件 16 リクエスト → 1,600 万 − 100 万 = 1,500 万 × `$0.40`/100 万 = **`$6.00`**。20 KB の例($7.60)よりデータは多いのにリクエスト数が少なく安くなる場合があります。
- **SNS FIFO 100 万発行、10 KB、FIFO 購読キュー 3 本**:発行 `$0.36` + イングレス約 10 GB × `$0.0204` = `$0.204` + 購読者メッセージ 300 万 × `$0.012`/100 万 = `$0.036` + イグレス約 30 GB × `$0.0012` = `$0.036` → **約 `$0.64`/月** です。

### 6.4 セキュリティと終了した機能

- **SQS 暗号化**:SSE-SQS(SQS 管理キー)または SSE-KMS。SSE キューのすべてのリクエストは HTTPS と SigV4 が必要で、匿名リクエストは拒否されます。SSE-KMS のデータキー再利用期間は既定 300 秒(60〜86,400 秒)で、KMS 呼び出し料金は別です。
- **DLQ へ移すときの暗号化状態**:暗号化された元キューから暗号化されていない DLQ へ移してもメッセージは暗号化されたままで、逆方向は暗号化されないままです。DLQ にも SSE を有効にするのが安全です。
- **SNS FIFO 暗号化**:SNS FIFO も KMS キーによる SSE に対応します。
- **Message Data Protection**:2026-04-30 以降、新規顧客は使えません。既存ポリシーは動き続けますが機能改善はなく保守更新のみです。公式の代替はインバウンド SNS → Lambda(Amazon Bedrock Guardrails で LOG・BLOCK・REDACT)→ アウトバウンド SNS の構成です。
- **FIFO API リクエスト**:SNS API のうち `CreateTopic`・`SetTopicAttributes` などは Standard 料金で、FIFO トピックへの `Publish`・`PublishBatch` だけが FIFO 料金です。

### 6.5 症状別トラブルシューティング

| 症状 | 原因と対処 |
|---|---|
| 特定のテナントだけ遅い | Standard キューに `MessageGroupId` がなく Fair Queue が無効。全メッセージにテナント ID を付け、`QuietGroups` メトリクスを確認 |
| 公平性が効いているように見えない | in-flight が少なく同時性占有率が発火しない。コンシューマーの同時実行数とバッチを増やし、処理時間占有率も確認 |
| FIFO が 300 TPS で止まる | 標準モード。`DeduplicationScope=messageGroup`・`FifoThroughputLimit=perMessageGroupId` を有効にし、ソウルは 2,400 TPS・24,000 MPS の上限とグループ数を確認 |
| 特定のグループだけ詰まる | 1 グループにトラフィックが集中しパーティション 1 つだけを使っている。注文 ID などでグループを細かく分けて分散 |
| 同じメッセージが繰り返し処理される | 可視性時間が処理時間より短い、または部分バッチ失敗が未実装。ハートビートと `ChangeMessageVisibility`、Lambda なら 6×タイムアウトと `ReportBatchItemFailures` |
| 重複メッセージがたまる | 内容ベースのハッシュは本文だけを見る(属性除外)。安定した `MessageDeduplicationId` を送り、5 分の窓を確認 |
| SNS 1 MiB の設定が拒否される | 購読が 100 件超、または HTTP・メール購読が残っている。SQS・Firehose・Lambda だけにして 100 件以下へ |
| SNS の `PublishBatch` だけ失敗する | バッチ内の全メッセージ合計が `MaximumMessageSize` を超えている。メッセージを分けて発行 |
| SQS 1 MiB にしたらリクエスト料が 16 倍 | 64 KB チャンクごとに 1 リクエスト。よく読む大きなペイロードは S3 ポインタや圧縮を検討 |
| DLQ は空なのにメッセージが消えた | Standard は元の enqueue 時刻が維持され、DLQ の保持が元キューより短いと先に期限切れ。DLQ の保持を 14 日に |
| DLQ リドライブ後に順序が崩れた | リドライブは保持期間と messageId を初期化し新メッセージと混ざる。速度上限で徐々に、消費者のべき等性を確認 |
| ロングポーリングで `OverLimit` | Standard キューの in-flight 約 120,000 件に接近。削除の遅れ・漏れを確認しキューを分割 |
| 3 回受け取ったメッセージが後ろに回る | Standard キューの `maxReceiveCount > 3` による並べ替え。可視性時間と DLQ しきい値を調整 |
| フィルターを変えたのに 15 分古い規則が効く | フィルターポリシーの反映は最大 15 分。属性フィルターは無料、本文フィルターは GB 課金 |
| SNS FIFO にメールや Lambda の直接購読が失敗する | FIFO トピックは SQS 購読のみ可能。Lambda は SQS キューを経由 |
| FIFO に DLQ を付けたら順序が崩れた | 公式ドキュメントも順序重視の FIFO の DLQ を警告。DLQ 再処理の順序とグループ ID を別に設計 |

### 6.6 実務チェックリスト 12 項目

1. 順序・重複排除が必要かで FIFO を選び、そうでなければ共有 Standard キューに Fair Queue が必要か(テナント共有・dwell time)を判断したか。どれも違えば Standard キュー 1 本が答えです。
2. Standard キューの全メッセージにテナントの `MessageGroupId` を付けたか。Fair Queue は順序を保証せず、リクエスト料 `$0.10`/100 万が加算されることを予算に入れたか。
3. Fair Queue の `ApproximateNumberOfNoisyGroups`・`...InQuietGroups` メトリクスで静かなテナントのバックログと経過時間を監視しているか。
4. FIFO 高スループットは 2 つの属性を両方有効にしたか。ソウルは 2,400 TPS・24,000 MPS で、メッセージグループ数が並列性を決めることを反映したか。
5. 重複排除は 5 分の窓で、内容ベースのハッシュは属性を見ないことを理解し、再試行でも安定した `MessageDeduplicationId` を使っているか。
6. SNS FIFO は `FifoThroughputScope=MessageGroup` を作成時に設定したか(戻せない)。購読 SQS FIFO キューも高スループットにしたか。
7. SQS 1 MiB は既定、SNS 1 MiB は `MaximumMessageSize` のオプトインで、256 KiB 超では SQS・Firehose・Lambda・100 購読の制限が付くことを確認したか。Firehose があるなら上限を 1,000 KiB 未満にしたか。
8. 64 KB チャンク課金(1 MiB = 16 リクエスト)、バッチ全体 1 MiB、SNS `PublishBatch` の合計検証まで料金・上限を計算したか。
9. 可視性タイムアウトを実際の処理時間に合わせ、ハートビートで延長しているか。最大 12 時間を超えていないか。
10. ロングポーリング 20 秒を既定で有効にしたか。Standard の in-flight 約 120,000 件の `OverLimit`・無応答の挙動と、FIFO のグループ単位並列性を理解しているか。
11. DLQ は元キューと同じ種類・リージョンで保持期間が元キューより長いか。Standard は元タイムスタンプ維持・FIFO は初期化、リドライブは 36 時間・100 タスク・500 msg/s・フィルター不可・新メッセージ扱いを把握しているか。
12. Lambda ESM は 6×タイムアウト(+バッチウィンドウ)の可視性、`ReportBatchItemFailures`、`maxReceiveCount ≥ 5`、プロビジョンドモードの料金まで合わせたか。SNS 購読 DLQ とフィルター反映 15 分も運用手順に入れたか。

### 6.7 まとめ

SQS と SNS の設計は結局 **3 つの問いと既定値** に収束します。順序が必要なら FIFO(ソウルの高スループットは 2,400 TPS、グループ当たり重複排除 5 分)、テナント共有キューの遅延を守るなら Standard キューに `MessageGroupId`(Fair Queue、100 万リクエスト当たり `$0.10` 追加)、複数の消費者へ分けるなら SNS トピックと購読フィルター(本文フィルターは GB 課金)です。そこに 1 MiB ペイロードが SQS では既定、SNS ではオプトインと 100 購読制限として入り、DLQ は保持期間・タイムスタンプ・リドライブの規則を知らないと静かにメッセージを失ったり順序を崩したりします。

関連記事として、ブローカーを一望したいなら [メッセージキューの実務設計](/ja/posts/message-queue-kafka-rabbitmq-sqs-design/)、コンシューマー再試行と DLQ のパターンは [Kafka コンシューマーの再試行と DLQ](/ja/posts/kafka-consumer-retry-dlq-design/)、二重書き込みをなくす発行パターンは [Transactional Outbox](/ja/posts/transactional-outbox-pattern/)、再試行の重複を防ぐキー設計は [API べき等性キー](/ja/posts/idempotency-key-design/)、イベントバス・オーケストレーションとの比較は [EventBridge・Step Functions](/ja/posts/aws-eventbridge-step-functions-orchestration-design/)、Lambda の同時実行とタイムアウトは [Lambda コールドスタートと同時実行](/ja/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)、DLQ のアラームとメトリクスは [CloudWatch Logs・メトリクス・アラーム](/ja/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/)、後段のロードバランサーとヘルスチェックは [ALB・NLB の実務設計](/ja/posts/aws-alb-nlb-elb-routing-tls-mtls-design/) から続きます。
