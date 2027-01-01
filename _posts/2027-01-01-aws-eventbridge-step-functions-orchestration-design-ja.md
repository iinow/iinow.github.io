---
layout: post
title: "AWS EventBridgeとStep Functionsの実務設計：2026年新カスタムバス、Pipes・Scheduler、JSONataとTestStateまで"
summary: "2026年末の公式ドキュメントで整理するEventBridge新Custom Event BusとClassic、Pipes・Scheduler、Step FunctionsのStandardとExpress、Distributed Map、JSONata、TestStateの実務設計です。"
image: /img/og/aws-eventbridge-step-functions-orchestration-design-ja.png
image_alt: "AWS EventBridgeとStep Functionsの実務設計：2026年新カスタムバス、Pipes・Scheduler、JSONataとTestStateまで"
category: 開発
lang: ja
ref: aws-eventbridge-step-functions-orchestration-design
permalink: /ja/posts/aws-eventbridge-step-functions-orchestration-design/
---

<dl class="facts">
  <div><dt>新バス保持</dt><dd>365<small>日</small></dd></div>
  <div><dt>Classic再試行</dt><dd>185<small>回</small></dd></div>
  <div><dt>100万遷移</dt><dd>$25</dd></div>
  <div><dt>Pipes 100万</dt><dd>$0.40</dd></div>
</dl>

2026年9月24日、Amazon EventBridgeに久しぶりに大きな変化がありました。従来のカスタムバスの隣に**enhanced Custom event bus**（以下、新Custom Event Bus）が追加され、既存のバスは`Custom event bus - classic`に改名されました。新バスはAWS RAMで複数アカウントに共有でき、イベントを1〜365日保持し、同じ`EventGroupId`の中で順序を保証し、発行時に重複を排除します。CLIが`aws events`と`aws eventsv2`に分かれたことも、移行でよく引っかかる点です。

同じ時期、Step Functions側にも日々の設計を変える機能が積み重なりました。JSONataとワークフロー変数（2024年11月公開）は状態間のデータ受け渡しを単純にし、2025年11月20日に強化された**TestState API**は、デプロイせずに状態とエラー処理を単体テストできるようにしました。PipesとSchedulerは2026年5月にSDK APIアクション619個を追加し、「接着コードとcron Lambdaを減らす」方向へ広がりました。

この記事は2026年12月末〜2027年1月初旬の公式ドキュメント（EventBridgeユーザーガイド・料金ページ・What's New、Step Functions開発者ガイド・料金ページ、Schedulerユーザーガイド）を突き合わせ、実務で順番に出会う六つの判断を整理します。ドル金額は特に断りがなければ米国東部（バージニア北部、`us-east-1`）基準です。新バスはソウルではまだ提供されていないため、CLIの例は東京（`ap-northeast-1`）を使います。

1. 四種類のバスと2026年9月の新Custom Event Bus — 料金・クォータ・提供リージョン
2. 新バスの実践パターン — PutRawEvents、フィルター、FIFO、重複排除、JSONata変換、DLQ
3. Classicバスの上限とArchive & Replay、クロスアカウント直接ターゲット
4. PipesとScheduler — いつ使い、どこで課金されるか
5. Step Functions — StandardとExpress、Distributed Map、Saga、JSONata・変数、TestState
6. アンチパターン・診断コマンド・トラブルシューティング12行・チェックリスト12項目

## 1. 四種類のバスと2026年9月の新Custom Event Bus

### 1.1 四つのバスを見分ける基準

EventBridgeのイベントバスは今四種類あります。名前が似ている「Custom event bus」と「Custom event bus - classic」が最大の落とし穴なので、コンソール名・CLI・ルーティング単位から整理します。

| バス | ルーティング単位と特徴 |
|---|---|
| 新Custom Event Bus | Subscriber 1つ → ターゲット1つ。組織共用のイベント基盤。AWS RAM共有、1〜365日保持、FIFO、重複排除。CLI `aws eventsv2`、コンソール名`Custom Event Bus` |
| Custom Event Bus - Classic | Rule → 最大5ターゲット。2019年からのカスタムバス。ArchiveとReplay、クロスアカウント直接ターゲット。CLI `aws events` |
| Defaultバス | Rule。全アカウントに存在。AWSサービスの状態変更（管理）イベントを受信。取り込みは無料 |
| Partnerバス | Rule。SaaSパートナーのイベントを受信 |

新バスは2026年9月24日に発表され、既存API（`aws events`）はそのまま残っています。二つのバスは同じアカウント・リージョンで並行運用できます。新バスはIAM名前空間（`events:`）とサービスプリンシパル（`events.amazonaws.com`）をそのまま使いますが、リソースARNは`event-busv2/...`の形で、バスと購読者のARNの末尾にEventBridgeが生成した識別子が付きます。**名前ではなくARN全体を保存**してください。

### 1.2 新バスが変えたもの — Classicとの違い

| 機能 | 新Custom Event Bus | Custom Event Bus - Classic |
|---|---|---|
| クロスアカウント | AWS RAMでバスを共有。消費アカウントが自分の購読者を作成 | バスポリシーで許可するか、別アカウントのバスへ転送 |
| 保持 | バスに内蔵。1〜365日（省略時は1日） | なし。保持にはArchiveを作成 |
| 順序 | 購読者単位、イベントグループ（`EventGroupId`）内でFIFO | なし |
| リプレイ | 購読者の開始位置（starting position）で過去イベントを再配信 | ArchiveからReplay |
| 発行API | `PutEvents`（JSON）、`PutRawEvents`（JSON・Avro・Protobuf・生バイト） | `PutEvents`（JSON）のみ |
| 重複排除 | 発行時。内容ベースまたは`DeduplicationId`、5分窓 | なし |
| ルーティング単位 | 購読者1つにフィルター・変換・ターゲット1つ | ルール1つに最大5ターゲット |
| フィルター | スコープ`DATA`・`METADATA`・`SYSTEM_METADATA`、ワイルドカード非対応 | イベントパターン（限定的なワイルドカード対応） |
| 課金 | 転送データ量（GB） | イベント数（64KBチャンク） |

新バスには**イベントソース（Event source）**リソースもあります。AWSサービス、SaaSパートナー、HTTPSでイベントを送る外部システム（Webhook event source）からバスへイベントを取り込みます。外部Webhookを受ける際の署名検証と再送設計は[Webhookの実務設計](/ja/posts/webhook-design/)で扱いました。

```mermaid
flowchart TD
  Q1{"AWSイベントを受ける?"} -->|"はい"| DEF["Defaultバス + ルール"]
  Q1 -->|"いいえ、SaaSパートナー"| PART["Partnerバス + ルール"]
  Q1 -->|"いいえ、自社アプリ"| Q2{"共有・順序・保持が必要?"}
  Q2 -->|"はい、対応リージョン"| NEW["新Custom Event Bus<br/>aws eventsv2"]
  Q2 -->|"いいえ、またはソウル"| CLS["Custom Event Bus - Classic<br/>aws events"]
  NEW --> SUB["Subscriber → 1ターゲット"]
  CLS --> RULE["Rule → 最大5ターゲット"]
```

### 1.3 提供リージョン — ソウルはまだ含まれない

新バスは開始時点で**14リージョン**のみの提供です。米国（バージニア北部・オハイオ・オレゴン）、欧州（アイルランド・フランクフルト・ストックホルム・スペイン）、アジア太平洋（東京・シンガポール・シドニー・マレーシア・タイ・ムンバイ・香港）です。**ソウル（`ap-northeast-2`）は含まれていません。** 2027年1月時点でソウルに新しいイベント基盤を作るなら、Classicバスか別リージョンの新バスを選ぶ必要があります。最新の対応状況はEventBridgeの機能別リージョン表で確認してください。

### 1.4 新バスの料金 — イベント数ではなくデータ量

新バスはイベント件数ではなく**転送データ量**で課金されます。各イベントは1KB単位に**切り上げ**られるため、300バイトのイベントも1KBとして計算されます。

| 項目 | 単価（us-east-1） | 補足 |
|---|---|---|
| 新バスingress | 月間最初の5TB `$0.18`/GB | 5〜25TB `$0.12`、25〜125TB `$0.08`、125TB超 `$0.05` |
| 新バスegress | `$0.05`/GB | 購読者ごとに課金。失敗時の再試行も再課金 |
| 新バス保持 | 最初の24時間は含む、超過分`$0.08`/GB-月 | 最大365日。延長保持の費用はバス所有者が負担 |
| イベント評価 | `$0.15`/100万イベント | 内容ベースの重複排除、JSONata変換。64KBチャンクで計量。設定時のみ |
| Classicカスタム・パートナーイベント | `$1.00`/100万 | 64KBチャンクごとに1イベント |
| Classic管理イベント | 取り込み無料 | 別アカウントのサービスへ配信すると`$1.00`/100万 |
| Classicクロスアカウント配信 | `$1.00`/100万 | 同一アカウント内サービスへの配信は無料 |
| Archive処理・保持 | `$0.10`/GB・`$0.023`/GB-月 | リプレイはカスタムイベント料金（`$1.00`/100万） |
| Pipes | `$0.40`/100万リクエスト | 64KBチャンクごとに1リクエスト。フィルター通過分のみ |
| Scheduler | 月1,400万回まで無料、超過`$1.00`/100万 | 無料枠は全リージョン合算（GovCloudを除く） |
| API destinations | `$0.20`/100万 | パブリック・プライベート（PrivateLink）とも同じ |

公式の例が理解の助けになります。2KBのイベント100万件を購読者2つへ配信すると、ingress 2GB、egress 4GBなので`(2GB × $0.18) + (4GB × $0.05) = $0.56`です。もっと大きい例では、毎秒1,000件（月25.92億件、2KB）、購読者2つ（1つはJSONata変換）、7日保持、失敗率1%・既定5回再試行として、ingress `$922`、egress `$518`、再試行egress `$26`、イベント評価`$778`、保持`$83`で月およそ**`$2,327`**になります。イベント評価（内容ベースの重複排除`$0.15`/100万＋JSONata変換`$0.15`/100万）が大きくなる構造なので、**重複排除は内容ベースではなく`DeduplicationId`を使い、変換は本当に必要な購読者にだけ付ける**ことが費用設計の要です。

### 1.5 新バスのクォータと固定上限

| 項目 | 既定値・上限 |
|---|---|
| アカウント・リージョンごとの保有バス | 5個（調整可）。共有されたバスは含まない |
| アカウント・リージョンごとのイベントソース | 200個（調整可） |
| バスごとの購読者 | 10,000個（調整可）。共有先全アカウントの合計 |
| バスごとの毎秒イベント | 500,000（固定）。全ソース・全アカウント合計 |
| イベントグループごとの毎秒取り込み | 1,500（固定）。イベント数＋合計KBで計算 |
| リソースポリシーサイズ | 20,480バイト（調整可） |
| 保持期間 | 1〜365日（省略時は1日） |
| 購読者の再試行 | 0〜185回（既定5）、最大イベント年齢60〜86,400秒（既定300） |
| バッチ | 1〜500件、ウィンドウ0〜300秒（既定0） |
| ターゲット呼び出しタイムアウト | 1〜30秒（既定30）。Lambda・Step Functions・API Gateway |
| 発行リクエスト | 1〜100エントリ、合計1MB（超過時はリクエスト全体を拒否） |
| 重複排除ウィンドウ | 300秒（固定） |
| JSONata式の長さ | 変換式8,192文字、ユニバーサルターゲットの`Input` 262,144文字 |
| フィルター | 最大3個（スコープごとに1個）、合計4,096バイト、`$or`の組み合わせ1,000 |
| 運用上限 | 購読者のフィルター変更は24時間に24回、バス全体で同時実行できる作成・削除は1件、過去位置からのリプレイ購読者は1バスあたり5個 |

最後の行が実務でよく引っかかります。`CreateSubscriber`と`DeleteSubscriber`はバス全体で同時に1つしか進まないため、2回目の呼び出しは`ConcurrentModificationException`になります。IaCで複数の購読者を一括作成するときは、順次作成と再試行が必要です。過去位置からリプレイする購読者は1バスあたり同時5個までで、6個目は`LimitExceededException`になります。

毎秒1,500の式も読み違えないようにしてください。**イベント数＋イベントサイズ（KB）**の合計なので、2KBのイベントなら1グループで毎秒およそ500件が上限です。顧客IDのように細かく割った`EventGroupId`なら問題ありませんが、「全体の順序」のために1グループへ集中させるとすぐ上限に達します。

### 1.6 バスを作成して購読者を付ける

新バスは作成直後`CREATING`状態で、`DescribeEventBus`が`ACTIVE`を返してから発行と購読者作成を行います。作成時に保持期間とKMSキーを指定できます。

```bash
BUS_ARN=$(aws eventsv2 create-event-bus \
  --name orders-bus \
  --storage-configuration RetentionPeriodInDays=7 \
  --region ap-northeast-1 \
  --query EventBusArn --output text)

aws eventsv2 wait event-bus-active \
  --event-bus-arn "$BUS_ARN" --region ap-northeast-1
```

購読者はフィルター・変換・ターゲット1つをまとめたリソースです。下の例は金額500以上の注文だけをSQS FIFOキューへ送り、24時間・185回再試行した後の失敗をDLQへ送るFIFO購読者です。キューの`MessageGroupId`と`MessageDeduplicationId`は、イベントのシステムメタデータからJSONata式で埋めます。

{% raw %}
```bash
aws eventsv2 create-subscriber \
  --name orders-to-fifo \
  --event-bus-arn "$BUS_ARN" \
  --type FIFO \
  --filter-configuration '{
    "Filters": [
      { "Scope": "DATA", "Pattern": "{\"detail\":{\"total\":[{\"numeric\":[\">=\",500]}]}}" }
    ]
  }' \
  --invoke-configuration '{
    "TargetArn": "arn:aws:sqs:ap-northeast-1:111122223333:orders.fifo",
    "RoleArn": "arn:aws:iam::111122223333:role/EventBusDeliveryRole",
    "SqsParameters": {
      "MessageGroupId": "{% $events.SystemMetadata.EventGroupId %}",
      "MessageDeduplicationId": "{% $events.SystemMetadata.DeduplicationId %}"
    }
  }' \
  --retry-policy '{"MaxRetryAttempts":185,"MaxEventAgeInSeconds":86400}' \
  --on-failure-configuration '{"Arn":"arn:aws:sqs:ap-northeast-1:111122223333:orders-dlq"}'
```
{% endraw %}

> 上のコードブロックはJekyllのLiquidがJSONataの区切り文字を先に解釈しないようrawブロックで囲んでいます。ページには元の式がそのまま表示されます。

## 2. 新バスの実践パターン — 発行、フィルター、順序、重複排除、変換

### 2.1 PutEventsとPutRawEvents — ペイロードの形がフィルターと変換を決める

新バスには発行APIが二つあります。どちらを選ぶかで**購読者のフィルターと変換式の書き方が恒久的に決まる**ので、最初の購読者を書く前に決めます。

| 項目 | PutEvents | PutRawEvents |
|---|---|---|
| ペイロード欄 | `Detail`（JSON文字列） | `Data`（任意形式のバイト） |
| エントリの必須項目 | `Source`・`DetailType` | `Data`・`SystemMetadata.ContentType` |
| コンテンツタイプ | EventBridgeが`application/eventbridge+json`を設定 | `application/json`・`avro`・`protobuf`・`octet-stream`を自分で指定 |
| 独自メタデータ | なし | `Metadata`マップ（最大100キー） |
| 順序・重複の入力 | `SystemMetadata.EventGroupId`・`DeduplicationId` | 同じ |
| 使いどころ | JSONで、Classicと同じ封筒が欲しいとき | 元のバイト列をそのまま届けたい、CloudEvents・バイナリ形式を使うとき |

`PutEvents`は`PutRawEvents`の上の利便APIです。EventBridgeが`Source`・`DetailType`・`Detail`からJSON封筒を作り、`application/eventbridge+json`で保存するので、購読者から見えるフィールドは`Data.detail`の下に入ります。`PutRawEvents`で構造化モードのCloudEventを送ると、封筒全体が`Data`になり、フィルターは最上位の`type`・`source`や`data`内のフィールドをそのまま読みます。

{% raw %}
```bash
ENCODED=$(base64 < cloudevent.json | tr -d '\n')

aws eventsv2 put-raw-events \
  --event-bus-arn "$BUS_ARN" \
  --entries "[{
    \"Data\": \"$ENCODED\",
    \"Metadata\": {\"tenant\": \"acme\"},
    \"SystemMetadata\": {
      \"ContentType\": \"application/json\",
      \"EventGroupId\": \"order-42\",
      \"DeduplicationId\": \"evt-001\"
    }
  }]" \
  --region ap-northeast-1
```
{% endraw %}

CloudEventの中身は例えば`{"specversion":"1.0","id":"evt-001","source":"/shop/orders","type":"com.shop.order.placed","time":"2027-01-01T04:00:00Z","data":{"orderId":"order-42","total":820}}`です。CloudEventsの配列を1エントリとして送ると、ルーティング・フィルター・課金がイベント1件として処理されるので、複数イベントは必ずエントリを分けて送ります。

両APIは1リクエストあたり1〜100エントリを受け付け、**エントリごとの結果**（`SuccessCode`または`ErrorCode`）を順に返します。HTTP 200だけを見て済ませると部分失敗を見落とします。`SuccessCode`は`PUBLISHED`か`DEDUPLICATED`で、後者は重複として抑制されたという意味でエラーではありません。例外が一つあり、リクエスト合計が1MBを超えると`InvalidInputException`で**リクエスト全体が拒否**され、1件も発行されません。サイズはデコード後で数える（`Data`と独自`Metadata`のキー・値を含む）ので、回線上で1MB未満の圧縮バッチでも超えることがあります。

### 2.2 フィルター — 三つのスコープ、AND結合、ワイルドカードなし

購読者の`FilterConfiguration`はフィルターのリストを持ち、各フィルターは`Pattern`（EventBridgeイベントパターンのJSON文字列）と`Scope`1つでできています。スコープごとに最大1個、すべてのフィルターは**AND**で結合されます。`FilterConfiguration`を省略するとバスの全イベントを受け取ります。

| スコープ | 検査対象 | 制約 |
|---|---|---|
| `DATA` | イベントデータ。`PutEvents`なら`detail`下の封筒、`PutRawEvents`なら送ったペイロード | ワイルドカードを除く全パターン演算子 |
| `METADATA` | 発行者が`PutRawEvents`の`Metadata`に入れたキーと値 | 完全一致のみ。値は完全一致の配列。`prefix`・`numeric`・`exists`・`$or`は不可 |
| `SYSTEM_METADATA` | EventBridgeが設定したフィールド | ワイルドカードを除く全演算子 |

システムメタデータのフィルターは`ContentType`・`DeduplicationId`・`EventGroupId`・`aws:EventId`・`aws:IngestionTime`・`aws:DeliveryType`を読めます。`aws:DeliveryType`はリアルタイム配信なら`LIVE`、保持履歴から読むなら`REPLAY`なので、リプレイ中の冪等分岐に使えます。

Classicとの違いが一つあります。**新バスの購読者フィルターはワイルドカードマッチをサポートしません。** Classicで`{"source":[{"prefix":"com.shop."}]}`のようなパターンを使っていたチームは、`source`・`detail-type`の値を明示するか、`DATA`フィルターの`prefix`文字列演算子（ワイルドカードではない）に変える必要があります。`METADATA`フィルターは`PutEvents`イベントにメタデータがないため、絶対に一致しません。

### 2.3 順序（FIFO）と重複排除 — 発行時と配信時は別物

順序は**購読者の属性**で、重複排除は**発行時**に起きます。設定する場所も保証する範囲も違います。

購読者の`Type`は`UNORDERED`（既定、並列配信でスループット最大）か`FIFO`です。FIFO購読者は発行時に`SystemMetadata.EventGroupId`で指定したグループの中で発行順に配信します。イベントグループは**発行したアカウントに属する**概念なので、同じ共有バスへ2アカウントが同じ`EventGroupId`で発行しても別のグループになり、互いの順序は保証されず、グループのスループット上限も共有しません。

FIFO購読者の罠は失敗時に現れます。公式ドキュメントによれば、**FIFO購読者では、失敗した配信がそのグループだけでなくすべてのイベントグループを塞ぎます**。1回のターゲット呼び出しが複数グループのイベントを運ぶことがあり、その呼び出しが失敗するとEventBridgeは含まれる全イベントを再試行し、その間購読者はバスから次のイベントを読みません。「グループが違えば他は流れ続ける」という説明は公式ドキュメントと異なります。したがってFIFO購読者には`RetryPolicy`とDLQを必ず併設し、ターゲットがLambdaなら`InvocationType`を`REQUEST_RESPONSE`にします。`EVENT`（非同期呼び出し）はLambdaの非同期キューへ渡す瞬間までしか順序が保たれません。

重複排除は二通りです。リクエストに`DeduplicationConfiguration: {"DeduplicationType":"CONTENT_BASED"}`を付けると、EventBridgeが各エントリの内容をハッシュし、受け入れ済みのハッシュを抑制します。あるいは`SystemMetadata.DeduplicationId`に生産者が既に持つ冪等キーを入れます。どちらも**5分（300秒）**の窓で、範囲はアカウント、`EventGroupId`があればグループ単位です。抑制されたエントリは`SuccessCode: DEDUPLICATED`で成功として返ります。

内容ベースの重複排除には二つの注意があります。第一に、**`Data`と独自`Metadata`の両方が同じ**ときだけ重複と見なされます。`Metadata`にレコードごとに違うオフセットやタイムスタンプを入れると全エントリが一意になり、何も抑制されません。第二に、内容ベースの重複排除は**イベント評価として別課金**されます（`$0.15`/100万）。生産者にキーがあるなら`DeduplicationId`の方が安く正確です。5分の窓は消費者側の冪等性の代わりになりません。再試行・リプレイ・購読者の移行では同じイベントが再び届くので、消費者側の冪等キー設計は[API冪等キーの実務設計](/ja/posts/idempotency-key-design/)を参照してください。

```mermaid
sequenceDiagram
  participant P as 注文サービス
  participant B as 新バス
  participant S as FIFOサブスクライバー
  participant L as 決済Lambda
  participant D as DLQ
  P->>B: PutEvents EventGroupId order-42 と DeduplicationId
  B-->>P: PUBLISHED または DEDUPLICATED
  B->>S: DATAフィルター一致イベント
  S->>S: JSONata変換後にグループ順で配信
  S->>L: REQUEST_RESPONSE 呼び出し
  L-->>S: Lambda TooManyRequestsException
  S->>L: 既定5回 300秒以内で再試行
  L-->>S: 再試行上限に到達
  S->>D: OnFailureConfiguration SQS キュー
  D-->>S: 失敗理由を errorMessage に記録
```

### 2.4 JSONata変換 — 変換エラーは配信失敗になる

購読者の`Transformer.Type`は`RAW`（既定、ペイロードのみ）、`WITH_METADATA`（イベント全体）、`JSONATA`のいずれかです。JSONata変換は`JsonataConfiguration.Expression`に式を書き、イベント全体は`$events`で参照します。式は最大8,192文字です。

重要な挙動は、**構文チェックは購読者作成時、評価は配信時**という点です。構文エラーは作成時に弾かれますが、実行時に例外を投げたり値を生み出せなかったりすると、そのイベントの**配信が失敗**し、再試行とDLQの経路へ進みます。実際のイベントで試してから依存してください。変換もイベント評価として課金されるので、変換が本当に必要な購読者にだけ付けます。

### 2.5 購読者の再試行とDLQ — 既定値がClassicと違う

移行で最も危険な差は再試行の既定値です。Classicのルールターゲットは既定で**24時間・185回**再試行しますが、新バスの購読者は既定で**300秒・5回**です。公式の移行ドキュメントも、消費者が障害中に丸一日の再試行を期待するなら購読者ごとに`MaxEventAgeInSeconds: 86400`・`MaxRetryAttempts: 185`を設定しDLQを付けるよう警告しています。既定のままだと、5分を超えて失敗したイベントは遅れて配信されるのではなく、DLQへ行き、DLQがなければ失われます。

`OnFailureConfiguration.Arn`で指定するDLQは**Amazon SQS標準キュー**のみ対応です。デッドレターレコードの`errorMessage`は1,024文字で切り詰められるので、原因文字列の全体は期待できません。上限は`MaxRetryAttempts` 0〜185、`MaxEventAgeInSeconds` 60〜86,400秒で、`RetryStrategy`の既定は`ALL`です。

### 2.6 Classicから新バスへの移行マッピング

| Classic | 新Custom Event Bus |
|---|---|
| ルール＋ターゲット1つ | 購読者1つ |
| ルール1つにターゲット5つ | 同じバスに購読者5つ |
| ルールのイベントパターン | スコープ`DATA`のフィルター（ワイルドカードなし） |
| Input transformer | `Transformer.Type: JSONATA` |
| ターゲットDLQ | 購読者の`OnFailureConfiguration` |
| ターゲット再試行ポリシー（24時間・185回） | `RetryPolicy`（既定5回・300秒、明示設定が必要） |
| ArchiveとReplay | バス保持期間＋購読者の開始位置 |
| バス所有者が消費者ごとにルールを書く | 消費アカウントが自分の購読者を作る |
| `events:PutEvents` | `PutEvents`＋非JSON用の`PutRawEvents` |

## 3. Classicバスの上限、Archive & Replay、クロスアカウントターゲット

### 3.1 今も効くClassicバスの上限

新バスがソウルになく、既存の多くはClassicにあるので、Classicの上限は実務の基準であり続けます。

| 項目 | 値 |
|---|---|
| バスごとのルール数 | 300個（af-south-1・eu-south-1のみ100個）。調整可 |
| ルールごとのターゲット | 5個（固定） |
| ワイルドカードを含むルール | バスごとに30個（固定） |
| アカウント・リージョンごとのバス | 100個 |
| イベントパターンのサイズ | 2,048文字 |
| `PutEvents`の毎秒上限（ソウル） | 600 TPS（us-east-1・us-west-2は10,000 TPS） |
| Invocationの毎秒上限（ソウル） | 1,100/s（us-east-1・us-west-2は18,750/s） |
| ターゲット失敗時の再試行 | 既定24時間・185回、指数バックオフとジッター |
| ターゲットDLQ | SQSキュー。`DeadLetterConfig`で指定 |

ソウルの`PutEvents`上限600 TPSは大きなリージョンより低く、負荷試験でよく露見します。上限に達すると呼び出しがスロットルされて遅れるので、毎秒の発行量を設計する前にリージョン別の表を確認します。

### 3.2 Archive & Replay — 順序は保証されない

Classicバスはイベントを保持しないので、過去の再処理には**Archive**を別に作ります。アーカイブはイベントパターンで対象を絞れ、保持期間を決めなければ事実上無期限に保存します。アーカイブ1つに接続できる元バスは1つで、作成後に元バスは変更できません。

リプレイはアカウント・リージョンあたり同時**10個**までです。リプレイはイベントの**発生時刻**を基準に**1分間隔**で処理し、アーカイブへ届いた元の到着順を保証しません。20分の区間をリプレイすると、最初の1分のイベントをすべて処理してから次の分へ進む形です。また、バスに届いたイベントがアーカイブに入るまで遅延があるため、AWSは**少なくとも10分待ってからリプレイ**するよう勧めています。終わったばかりの障害区間をすぐリプレイすると、最後の数件が静かに欠けることがあります。

リプレイされたイベントには`replay-name`メタデータが付きます。EventBridgeはアーカイブに`replay-name`のないイベントだけを入れる管理ルールを自動で作るので、リプレイが再びアーカイブへ流れ込むことはありません。リプレイの記録は90日後に削除され、リプレイしてもアーカイブのイベントは消えません。リプレイはカスタムイベントの発行料金で課金されます。

### 3.3 クロスアカウント直接ターゲットとIPv6

2025年1月21日から、Classicバスのルールは別アカウントのSQS・Lambda・Kinesis Data Streams・SNS・API Gatewayを、中間バスやLambdaなしで**直接**ターゲットにできます。条件は両側の信頼です。元アカウントのルールターゲットに配信用のIAM実行ロールが必要で、先方のリソースにはそのロールを許可するリソースベースポリシーが必要です。リソースポリシーをサポートするターゲットのみ可能です。

2025年7月31日から、EventBridge全サービス（バス、Pipes、Scheduler、Schemas）にIPv6デュアルスタックエンドポイント（`events.region.api.aws`など）が追加されました。ただしグローバルエンドポイントはデュアルスタック非対応で、SDKをデュアルスタックに設定すると`PutEvents`が存在しないアドレスへ出てエラーになるという注意がドキュメントにあります。有効化の前に確認してください。

## 4. PipesとScheduler — 接着コードとcron Lambdaを減らす

### 4.1 EventBridge Pipes — 1対1のポイントツーポイント

Pipesは単一ソースから単一ターゲットへのパイプラインに、任意の**フィルター → エンリッチ → 変換**を付けるリソースです。ソースはDynamoDB Streams、Kinesis、Amazon MQ、Amazon MSK、SQS、セルフマネージドApache Kafka（Confluent Cloud、CloudKarafka、Redpandaを含む）です。複数の消費者へファンアウトするならバス、決まった時刻に呼ぶならSchedulerを使います。

| ソース | パイプ1本の既定最大同時実行 |
|---|---|
| SQS | 1,250 |
| DynamoDB Streams・Kinesis | `ParallelizationFactor`（1〜10）× シャード数 |
| Apache Kafka・MSK | パーティション数（最大1,000） |
| Amazon MQ | 5 |

パイプ1回の実行はエンリッチとターゲット処理を含めて**最大5分**で、延ばせません。バッチサイズはソースとターゲットの小さい方に従います。例えばKinesisソースは最大10,000レコードですが、SQSターゲットは1バッチ最大10件なので、KinesisからSQSのパイプは10が上限です。CloudWatch Logsターゲット10,000、EventBridgeバスターゲット10、Firehose・Kinesisターゲット500、SNS・SQSターゲット10、LambdaとStep Functionsは顧客定義です。

SQS・Kinesis・DynamoDBソースは**部分バッチ失敗**に対応し、バッチの一部だけが失敗すると残りだけを再処理します。DLQはソースによって違います。SQSソースはパイプではなく**ソースキュー**のDLQ（redrive policy）へ送り、`maxReceiveCount`は5以上を勧めます。ストリームソースはパイプにDLQを付けられ、送り先はSQS標準キューかSNSトピックで、FIFO DLQは非対応です。MSKとセルフマネージドKafkaソースはパイプDLQに対応しません。SQSソースの可視性タイムアウトは、パイプのエンリッチとターゲット実行時間の合計の**6倍以上**にすると再試行の余裕ができます。

クォータはアカウント・リージョンごとの同時パイプ実行1,000個（us-east-1・us-west-2・eu-west-1は3,000個）、パイプ1,000本です。料金はフィルター通過後のリクエスト100万件あたり`$0.40`で、64KBチャンクを1リクエストと数えます。フィルターで落ちたレコードは課金されません（SQSソースではフィルターで除外されたメッセージがキューから削除されます）。

```bash
aws pipes create-pipe \
  --name orders-sqs-to-sfn \
  --role-arn arn:aws:iam::111122223333:role/PipesExecutionRole \
  --source arn:aws:sqs:ap-northeast-2:111122223333:orders-queue \
  --source-parameters '{"SqsQueueParameters":{"BatchSize":10,"MaximumBatchingWindowInSeconds":20}}' \
  --filter-criteria '{"Filters":[{"Pattern":"{\"type\":[\"OrderPlaced\"]}"}]}' \
  --target arn:aws:states:ap-northeast-2:111122223333:stateMachine:order-workflow \
  --target-parameters '{"StepFunctionStateMachineParameters":{"InvocationType":"REQUEST_RESPONSE"}}'
```

### 4.2 EventBridge Scheduler — cron、タイムゾーン、柔軟な時間窓

Schedulerは2022年11月10日に別サービスとして始まり、イベントバスを通さず**ターゲットAPIを直接呼び出します**。Classicバスのスケジュールルールはレガシーと文書化され、時間ベースの呼び出しにはSchedulerが推奨されています。2025年7月16日からGovCloudを含む**すべてのAWSリージョン**で使え、2026年5月12日には13サービスの**SDK APIアクション619個**が追加され、Lambda Managed Instancesの`PutFunctionScalingConfig`のようなアクションもスケジュールで直接呼べるようになりました（合計270超のサービス、6,000超のAPIアクション）。

主な機能は次のとおりです。

- **式**：`at()`（一回限り）、`rate()`、`cron()`。IANAタイムゾーン（`Asia/Seoul`など）と夏時間に対応。タイムゾーンを省くとUTCです。
- **柔軟な時間窓**：`OFF`は定刻に呼び出し、`FLEXIBLE`は指定した窓（例：15分）の中で分散呼び出しして信頼性を高めます。この値は明示必須です。
- **配信保証**：最低1回（at-least-once）。再試行の既定は24時間・185回（範囲60〜86,400秒、0〜185回）で、DLQはAmazon SQS**標準キュー**です。デッドレターレコードには、どの上限に当たったか（`EXHAUSTED_RETRY_CONDITION`：`MaximumRetryAttempts`または`MaximumEventAgeInSeconds`）が入ります。
- **後片付け**：一回限りのスケジュールと終了日のある繰り返しスケジュールは、`ActionAfterCompletion: DELETE`で最後の実行後に自動削除できます。`at()`スケジュールは実行後もアカウントに残り、スケジュールのクォータを占めます。
- **入力**：ターゲット`Input`は最大256KBで、`<aws.scheduler.scheduled-time>`・`<aws.scheduler.execution-id>`・`<aws.scheduler.attempt-number>`などのコンテキスト属性を入れられます。
- **構成**：スケジュールグループはアカウントあたり500個までで、タグで費用と所有者を分けます。ターゲットはテンプレートターゲット（SQS、Lambda、Step Functionsなど）とユニバーサルターゲット（`arn:aws:scheduler:::aws-sdk:サービス:APIアクション`）です。
- **クォータ**：リージョンあたりスケジュール10,000,000個（調整可）、`CreateSchedule`のレートはソウル250 TPS（主要10リージョン5,000 TPS）、呼び出しスロットルはソウル500 TPS（主要リージョン1,000 TPS）、スケジュール1本あたりの読み書き10 TPS。
- **料金**：月1,400万回まで無料、超過分`$1.00`/100万。無料枠は全リージョン合算で繰り越されません。

```bash
aws scheduler create-schedule \
  --name reopen-check-2027q1 \
  --schedule-expression 'at(2027-01-02T09:00:00)' \
  --schedule-expression-timezone 'Asia/Seoul' \
  --flexible-time-window '{"Mode":"OFF"}' \
  --action-after-completion DELETE \
  --target '{
    "Arn": "arn:aws:lambda:ap-northeast-2:111122223333:function:send-report",
    "RoleArn": "arn:aws:iam::111122223333:role/SchedulerRole",
    "Input": "{\"job\":\"report\",\"scheduledTime\":\"<aws.scheduler.scheduled-time>\"}",
    "RetryPolicy": {"MaximumRetryAttempts": 10, "MaximumEventAgeInSeconds": 3600},
    "DeadLetterConfig": {"Arn": "arn:aws:sqs:ap-northeast-2:111122223333:scheduler-dlq"}
  }'
```

Schedulerもat-least-onceなので、同じスケジュールが2回ターゲットを呼ぶことがあります。ターゲットの処理はスケジュール名と予定時刻をキーに冪等にしてください。逆に「正確に1回」が必要ならSchedulerではなく、Step Functions Standardか消費者の冪等設計を使います。

### 4.3 バス・Pipes・Scheduler・Step Functionsの選択

| ツール | 使う場面 |
|---|---|
| EventBridgeバス | 複数の消費者が同じイベントを購読（ファンアウト）、種類ごとのフィルターと変換、消費者の分離 |
| EventBridge Pipes | 単一ソースから単一ターゲット。キューやストリームから取り出し、フィルター・エンリッチ・変換する接着コードをなくす |
| EventBridge Scheduler | 決まった時刻・周期・タイムゾーンのAPI呼び出し。cron Lambdaをなくす |
| Step Functions | 複数ステップ、分岐、長期待機（最大1年）、補償（Saga）、大量並列、監査可能な履歴 |

```mermaid
flowchart TD
  Q0["要件"] --> Q1{"決まった時刻にAPI呼び出し?"}
  Q1 -->|"はい"| SCH["EventBridge Scheduler"]
  Q1 -->|"いいえ"| Q2{"単一→単一の接着?"}
  Q2 -->|"はい"| PIPES["EventBridge Pipes"]
  Q2 -->|"いいえ"| Q3{"複数ステップ・分岐・補償?"}
  Q3 -->|"はい、5分超または正確に1回"| SFN["Step Functions Standard"]
  Q3 -->|"はい、5分以内で大量"| SFNE["Step Functions Express"]
  Q3 -->|"いいえ、多数の消費者へ配信"| BUS["EventBridge バス"]
```

## 5. Step Functions — ワークフロータイプからJSONata・TestStateまで

### 5.1 StandardとExpress — タイプは作成後に変えられない

Step Functionsのステートマシンは作成時に`Standard`（既定）か`Express`を選び、**作成後は変更できません**。最初の設計で実行時間・実行保証・課金を一緒に見る必要があります。

| 項目 | Standard | Express |
|---|---|---|
| 最大実行時間 | 1年 | 5分 |
| 実行保証 | 正確に1回 | 非同期：最低1回、同期：最大1回 |
| 実行履歴 | Step Functions APIとコンソールで90日保持 | Step Functionsは保存しない。CloudWatch Logsを有効化 |
| 実行履歴サイズ | 25,000イベント | 5分以内で実質無制限 |
| `.sync`・`.waitForTaskToken` | 対応 | 非対応 |
| Distributed Map | 対応 | 非対応 |
| Activities | 対応 | 非対応 |
| 開始の冪等性 | 同じ実行名なら自動で冪等応答 | 管理なし。同じ名前でも同時実行 |
| 課金 | 状態遷移数 | リクエスト数＋実行時間×メモリ |

正確に1回が必要な決済やクラスタ起動のような非冪等処理はStandardが正解です。IoTデータ変換・ストリーム処理・モバイルバックエンドのような短く大量な処理はExpressが向きます。なお、コンソールで同期Expressを実行すると`StartSyncExecution`リクエストが**60秒で失効**するので、5分の同期Expressを試すにはSDKかCLIを使います。

### 5.2 料金と実際の計算

| 区分 | 単価（us-east-1） | 補足 |
|---|---|---|
| Standard状態遷移 | `$0.000025` | 月4,000遷移は無料（恒久）。再試行・Distributed Mapの子起動も1遷移 |
| Expressリクエスト | `$1.00`/100万 | コンソールのテストもリクエストに数える |
| Express時間（最初の1,000 GB時間） | `$0.06000`/GB時間 | ＝`$0.00001667`/GB秒 |
| Express時間（次の4,000 GB時間） | `$0.03000`/GB時間 | それ以上は`$0.01642`/GB時間 |
| 課金単位 | 時間は100ms切り上げ、メモリは64MBチャンク | メモリ推定：50MB＋定義サイズ＋（データサイズ×Map・Parallelステップ数） |

公式の2例が感覚をつかませます。定義10KB・Mapなしならメモリは64MBで課金され、100万回を平均30秒実行するとリクエスト`$1.00`＋時間`$31.26`＝**`$32.26`**です。Distributed Mapの例では、S3オブジェクト100万個をExpress子実行（30秒・64MB）で処理し、Standardの親が1,000,005回の状態遷移を行います。Standard遷移`$24.90`（無料4,000を除く）＋Expressリクエスト`$1.00`＋Express時間520.83 GB時間×`$0.06`＝`$31.25`で、合計**`$57.15`**です。「Express子実行100万件が`$57.15`」ではなく、**親のStandard遷移が大部分（`$24.90`）を占める**のがポイントです。子実行が多いDistributed Mapでは子の起動も親の遷移として課金されるので、`ItemBatcher`で子を減らすと遷移費用も同時に下がります。

### 5.3 サービスクォータ

| 項目 | 値 |
|---|---|
| ステートマシン定義サイズ | 1MB（固定） |
| APIリクエストサイズ | 1MB |
| タスク・状態・実行の入出力 | 256KiB |
| 実行履歴 | 25,000イベント（超過で実行失敗） |
| Standardの同時オープン実行 | アカウント・リージョンごとに1,000,000 |
| Standard状態遷移トークンバケット | us-east-1・us-west-2・eu-west-1は5,000/s、その他リージョン（ソウル含む）は800/s。調整可 |
| Express状態遷移 | 上限なし |
| リドライブ可能期間 | 完了後14日 |
| 公開バージョン・エイリアス | ステートマシンごとに1,000個・100個 |
| Distributed MapのオープンMap Run | 1,000個。リドライブ1,000回 |

ソウル地域のStandard状態遷移の補充が800/sというのは、大規模オーケストレーションで最初に当たる壁です。新規アカウントは状態遷移のクォータが低く始まり、利用に応じて自動的に上がることもドキュメントに書かれています。

### 5.4 Distributed Map — 10,000並列の子実行と失敗許容しきい値

Map状態には2つのモードがあります。Inline Mapは親実行の中で反復し、最大40同時実行で、親の25,000履歴と256KiB入力上限を共有します。Distributed Mapは反復ごとに**別の子実行**を起動し、最大**10,000**並列で回せます。入力はS3から直接読めます（CSV・JSONなど、入力ファイル最大10GB）。1つのMap Runが子をディスパッチする速度はExpress 1,000 TPS、Standard 100 TPSです。

| 項目 | Inline Map · Distributed Map |
|---|---|
| 同時反復 | Inline 最大40 · Distributed 最大10,000 |
| 入力 | Inline JSON配列 · Distributed JSON配列またはS3オブジェクト |
| 実行履歴 | Inline 親と共有 · Distributed 子ごとに別履歴 |
| 子の課金 | Inline なし · Distributed 子の起動ごとに親1回 |
| 失敗許容 | Inline なし（全体失敗） · Distributed `ToleratedFailurePercentage`・`Count` |
| バッチ | Inline なし · Distributed `ItemBatcher`（最大256KiB） |

`MaxConcurrency`を省くか0にすると、Step Functionsは10,000並列を制限なく走らせます。下流がLambdaならアカウントの同時実行（既定1,000）と関数の予約同時実行を超えてスロットルが積み上がります。Lambda側の同時実行計算とSQSバッチは[AWS Lambdaの実務設計](/ja/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)にまとめました。失敗が許容しきい値を超えるとMap Runは`States.ExceedToleratedFailureThreshold`で失敗しますが、しきい値を越えた直後も開始済みの子がしばらく続くことがあります。Expressの子は最低1回実行なので、子の処理は冪等にします。

```json
{
  "Type": "Map",
  "Label": "ChargeOrders",
  "ItemReader": {
    "Resource": "arn:aws:states:::s3:getObject",
    "ReaderConfig": {"InputType": "CSV", "HeaderRow": true},
    "Parameters": {"Bucket": "orders-import", "Key": "2027-01-01/orders.csv"}
  },
  "ItemBatcher": {"MaxItemsPerBatch": 100},
  "ItemSelector": {"order": "$$.Map.Item.Value", "index": "$$.Map.Item.Index"},
  "MaxConcurrency": 200,
  "ToleratedFailurePercentage": 1,
  "ItemProcessor": {
    "ProcessorConfig": {"Mode": "DISTRIBUTED", "ExecutionType": "EXPRESS"},
    "StartAt": "Charge",
    "States": {
      "Charge": {
        "Type": "Task",
        "Resource": "arn:aws:states:::lambda:invoke",
        "Parameters": {"FunctionName": "charge-order", "Payload.$": "$"},
        "End": true
      }
    }
  },
  "End": true
}
```

この例はJSONPathのステートマシン基準です。JSONataのステートマシンでは`Parameters`の代わりに`Arguments`を使い、`Payload.$`ではなく`Payload`に`$states.input`を式として渡します。同じワークフローの中で状態ごとに`QueryLanguage`を分けられますが、1つの状態でJSONPath系とJSONata系のフィールドを混ぜると定義が拒否されます。

### 5.5 エラー処理とSaga — 再試行するものと補償するものを分ける

Step Functionsのエラー処理は`Retry`と`Catch`の2軸です。`Retry`は一時的なエラー（スロットル、タイムアウト、サービス例外）に指数バックオフと**フルジッター**（`JitterStrategy: FULL`）を付け、`Catch`は再試行が尽きたときや業務エラーのときに補償・代替の経路へ送ります。

- `States.ALL`は`ErrorEquals`配列に**単独で**、最後のリトライヤー・キャッチャーにだけ書けます。`States.Runtime`と`States.DataLimitExceeded`は終端エラーで、`States.ALL`でも捕まえられません。
- 再試行1回も状態遷移1回として課金されます。`MaxAttempts`を大きくして`MaxDelaySeconds`を置かないと、失敗が長引き費用と遅延が一緒に膨らみます。`JitterStrategy`の既定は`NONE`なので、明示しないとジッターは付きません。
- Lambdaの非同期失敗は`Lambda.Unknown`や`Sandbox.Timedout`で届くことがあるため、`Lambda.TooManyRequestsException`・`Lambda.ServiceException`・`States.TaskFailed`を併せて捕まえると安全です。

注文Sagaを例にすると、ステップは「在庫確保 → 決済承認」で、決済が失敗すると「在庫解放」の補償状態へ進みます。補償APIは複数回呼ばれても安全なように（例えば`orderId`単位で解放）冪等にします。Sagaの状態保存とイベント発行を1トランザクションにまとめる方法は[Sagaパターンの実務設計](/ja/posts/saga-pattern-distributed-transaction-design/)と[Transactional Outbox](/ja/posts/transactional-outbox-pattern/)で扱いました。イベントを多数の消費者へ流して結果整合性を検証する全体像は[イベントソーシングとCQRS](/ja/posts/event-sourcing-cqrs-production-design/)、キューを使った再試行とDLQの比較は[メッセージキューの比較](/ja/posts/message-queue-kafka-rabbitmq-sqs-design/)にあります。

```mermaid
flowchart TD
  A["API Gateway 注文リクエスト"] --> B["Standard：注文検証"]
  B --> C["在庫確保 Task"]
  C --> D["決済承認 Task"]
  D -->|"成功"| F["Distributed Map：<br/>Express 子実行100万"]
  D -->|"失敗"| E["Catch：在庫解放"]
  F --> G["精算・通知 Task"]
  E --> H["失敗レスポンス + DLQ"]
```

### 5.6 JSONataとワークフロー変数

2024年11月に公開されたJSONataとワークフロー変数は、状態間のデータ受け渡しを変えました。JSONPathの状態は`InputPath`・`Parameters`・`ResultSelector`・`ResultPath`・`OutputPath`の5フィールドを使いましたが、JSONataの状態は**`Arguments`と`Output`の2フィールド**に縮み、JSONata式は波括弧とパーセント記号で囲んだ文字列で書きます。Step Functionsの実装はJSONata 2.0.6に基づき、`$eval`だけが使えず`$parse`を使います。

| 項目 | JSONPath | JSONata |
|---|---|---|
| I/Oフィールド | `InputPath`・`Parameters`・`ResultSelector`・`ResultPath`・`OutputPath` | `Arguments`・`Output` |
| キー表記 | `Payload.$`のような接尾辞 | 式の中で`$states.input.x` |
| 導入 | トップレベルまたは状態ごとの`QueryLanguage`。既定は`JSONPath` | 状態ごとに段階移行できる |
| 混在 | JSONataフィールドをJSONPath状態に書くと無効 | JSONPathフィールドをJSONata状態に書くと無効 |
| 変換タイミング | 呼び出し前`Arguments`、呼び出し後`Output` | 同じ。`Assign`と`Output`は並列評価 |

変数は`Assign`にJSONオブジェクトで宣言し、`$`接頭辞で参照します。`Pass`・`Task`・`Map`・`Parallel`・`Choice`・`Wait`が対応し、`Succeed`・`Fail`にはトップレベルの`Assign`がありません。`Choice`ルール内と`Catch`内にも`Assign`を置けます。変数の一部への代入（`x.y`や`x[2]`）はできません。

実務で間違えやすい規則が四つあります。

1. **式はすべて状態に入った時点の値で先に評価し、代入は後**です。同じ`Assign`で`x`に`$a`を、`nextX`に既存の`$x`を入れると、`nextX`には古い`$x`が入り、新しい`x`は**次の状態**から見えます。1状態の`Assign`と`Output`は並列に処理されるので、その状態の代入結果が`Output`へ自動的に反映されることはありません。
2. **サイズ上限**：変数1つ256KiB、1つの`Assign`の合計256KiB、実行全体の変数合計10MiBです。256KiBを超えるデータはS3に置き、キーだけを渡します。
3. **スコープ**：`Parallel`の分岐と`Map`の反復は独自のスコープを持ち、外側の変数は読めますが、兄弟の分岐や反復の変数は読めません。外側で代入された名前と**同じ名前を内側で代入できません**。Map・Parallelが終わると内部変数は消えるので、結果は`Output`で返します。`Catch`の`Assign`は例外的に外側スコープへ書きます。
4. **Distributed Mapの例外**：Distributed Mapは外側スコープの変数を読めません。`ItemSelector`で外側の値を子の入力へ渡し、内側で外側と同じ変数名を使うと「すでに親スコープで定義済み」というエラーになります。

下の例はJSONataと変数で書いた注文Sagaのステートマシンです。`Catch`に`ResultPath`を書いていない点に注目してください。JSONataの状態では`ResultPath`が無効で、エラー情報は`$states.errorOutput`から読みます。

{% raw %}
```json
{
  "QueryLanguage": "JSONata",
  "StartAt": "Init",
  "States": {
    "Init": {
      "Type": "Pass",
      "Assign": {
        "orderId": "{% $states.input.orderId %}",
        "itemCount": "{% $count($states.input.items) %}"
      },
      "Output": {
        "orderId": "{% $orderId %}",
        "items": "{% $states.input.items %}"
      },
      "Next": "CheckAmount"
    },
    "CheckAmount": {
      "Type": "Choice",
      "Choices": [
        { "Condition": "{% $states.input.total >= 500 %}", "Next": "ReserveStock" }
      ],
      "Default": "ReserveStock"
    },
    "ReserveStock": {
      "Type": "Task",
      "Resource": "arn:aws:states:::lambda:invoke",
      "Arguments": {
        "FunctionName": "reserve-stock",
        "Payload": {
          "orderId": "{% $orderId %}",
          "items": "{% $states.input.items %}"
        }
      },
      "Assign": {
        "reservationId": "{% $states.result.Payload.reservationId %}"
      },
      "Output": "{% $states.result.Payload %}",
      "Retry": [
        {
          "ErrorEquals": ["Lambda.TooManyRequestsException", "Lambda.ServiceException"],
          "IntervalSeconds": 1,
          "MaxAttempts": 4,
          "BackoffRate": 2,
          "MaxDelaySeconds": 30,
          "JitterStrategy": "FULL"
        }
      ],
      "Catch": [
        { "ErrorEquals": ["States.ALL"], "Next": "ReleaseStock" }
      ],
      "Next": "ChargePayment"
    },
    "ChargePayment": {
      "Type": "Task",
      "Resource": "arn:aws:states:::lambda:invoke",
      "Arguments": {
        "FunctionName": "charge-payment",
        "Payload": {
          "orderId": "{% $orderId %}",
          "reservationId": "{% $reservationId %}",
          "idempotencyKey": "{% $orderId & '-pay' %}"
        }
      },
      "Output": "{% $states.result.Payload %}",
      "Catch": [
        { "ErrorEquals": ["States.ALL"], "Next": "ReleaseStock" }
      ],
      "End": true
    },
    "ReleaseStock": {
      "Type": "Task",
      "Resource": "arn:aws:states:::lambda:invoke",
      "Arguments": {
        "FunctionName": "release-stock",
        "Payload": {
          "orderId": "{% $orderId %}",
          "reservationId": "{% $reservationId %}",
          "reason": "{% $states.errorOutput.Cause %}"
        }
      },
      "Output": {
        "status": "COMPENSATED",
        "orderId": "{% $orderId %}"
      },
      "End": true
    }
  }
}
```
{% endraw %}

### 5.7 TestState API — デプロイせずに状態を単体テストする

2025年11月20日に強化されたTestState APIは、ステートマシンをデプロイせずに状態定義1つ（または全体定義の中の指定状態）を実行し、結果を検証します。AWS CLIとSDKで全リージョンから使え、Jest・pytest・JUnitなど任意のテストフレームワークからHTTPで呼べるので、CI/CDに組み込みやすい機能です。

| オプション | 意味 |
|---|---|
| `mock.result` / `mock.errorOutput` | 成功結果またはエラーをモック。1回の呼び出しに両方入れると検証エラー |
| `fieldValidationMode` | モック応答をAWS APIモデルと照合：`STRICT`（既定）・`PRESENT`・`NONE` |
| `roleArn` | モックを指定すれば任意。IAM権限なしで状態ロジックを試せる |
| `stateName` | 全体定義の中の特定状態をテスト。`definition`は完成したステートマシンである必要 |
| `inspectionLevel` | `INFO`（既定、最終出力）・`DEBUG`（入出力処理を含む）・`TRACE`（HTTPタスクの要求と応答を含む） |
| `stateConfiguration.retrierRetryCount` | そのRetryがすでに何回再試行したか |
| `stateConfiguration.errorCausedByState` | Map・Parallelでモックエラーを起こした子状態の名前 |
| `stateConfiguration.mapIterationFailureCount` | Map反復のうち失敗した件数 |
| `stateConfiguration.mapItemReaderData` | Distributed Mapの`ItemReader`が読んだデータ |
| `variables` | テスト状態に先に与える変数の値 |

モックは`Task`・`Map`・`Parallel`状態にしか付けられず、`Map`・`Parallel`・`Activity`・`.sync`・`.waitForTaskToken`を試すにはモックが**必須**です。モック応答の契約検証はHTTP Task、API Gateway、EKS Call、EKS RunJobの統合には対応しません。応答の`status`は成功・`RETRIABLE`・`CAUGHT_ERROR`などで、`inspectionData.errorDetails`がどのRetryが効いたか（`retryIndex`）、バックオフ秒数（`retryBackoffIntervalSeconds`）、どのCatchが捕まえたか（`catchIndex`）を返します。`nextState`で次の状態も直接検証できます。

{% raw %}
```bash
aws stepfunctions test-state \
  --definition '{
    "Type": "Task",
    "Resource": "arn:aws:states:::lambda:invoke",
    "Arguments": {"FunctionName": "charge-payment", "Payload": {"orderId": "{% $orderId %}"}},
    "Retry": [{"ErrorEquals": ["Lambda.TooManyRequestsException"], "IntervalSeconds": 2, "MaxAttempts": 3, "BackoffRate": 2}],
    "End": true
  }' \
  --input '{"orderId": "order-42"}' \
  --variables '{"orderId": "order-42"}' \
  --state-configuration '{"retrierRetryCount": 1}' \
  --mock '{"errorOutput": {"error": "Lambda.TooManyRequestsException", "cause": "Rate exceeded"}}' \
  --inspection-level DEBUG
```
{% endraw %}

この呼び出しは`status: RETRIABLE`、`retryIndex: 0`、`retryBackoffIntervalSeconds: 4`（2秒×2^1）を返します。同じテストをpytestで書くと次のようになります。

{% raw %}
```python
import json
import boto3

sfn = boto3.client("stepfunctions", region_name="ap-northeast-2")
DEFN = json.load(open("statemachine/order.asl.json"))

def test_payment_throttling_backoff():
    res = sfn.test_state(
        definition=json.dumps(DEFN["States"]["ChargePayment"]),
        input=json.dumps({"orderId": "order-42"}),
        variables=json.dumps({"orderId": "order-42", "reservationId": "rsv-7"}),
        stateConfiguration={"retrierRetryCount": 1},
        mock={"errorOutput": {"error": "Lambda.TooManyRequestsException", "cause": "Rate exceeded"}},
        inspectionLevel="DEBUG",
    )
    assert res["status"] == "RETRIABLE"
    details = res["inspectionData"]["errorDetails"]
    assert details["retryIndex"] == 0
    assert details["retryBackoffIntervalSeconds"] == 4
```
{% endraw %}

TestStateは定義の構文ではなく、エラー処理の実際の経路を検証する道具です。`retrierRetryCount`を0から3まで回して、各再試行のバックオフと、尽きた後の`nextState`が補償状態かをCIで確認しておけば、`Catch`の順序や`JitterStrategy`を変えたときの回帰をデプロイ前に捕まえられます。イベントの境界（バス・Pipes・Scheduler・API Gateway）は[Amazon API Gatewayの実務設計](/ja/posts/aws-api-gateway-http-rest-authorizer-throttling-design/)とあわせて読むとつながります。

## 6. アンチパターン・診断コマンド・トラブルシューティング・チェックリスト

### 6.1 2026年によく見るアンチパターン

- **名前の罠**：コンソールの`Custom Event Bus`と`Custom Event Bus - Classic`を混同し、`aws events`で新バスを作ろうとしたり、`aws eventsv2`でClassicルールを照会したりする。CLI・ARN・コンソール名を一緒に確認する。
- **DLQなしの購読者・ターゲット**：Classicは24時間・185回の後、新購読者は**5分・5回**で諦めて失敗イベントを捨てる。DLQがないと障害後にイベントが静かに消える。
- **新購読者にClassicの再試行既定値を期待**：既定は300秒・5回。移行時は`MaxRetryAttempts: 185`、`MaxEventAgeInSeconds: 86400`を明示しDLQを付ける。
- **FIFO購読者でLambda `EVENT` 呼び出し**：順序はLambdaの非同期キューまでしか保たれない。`REQUEST_RESPONSE`を使い、関数タイムアウトを呼び出しタイムアウト（最大30秒）以内に収める。
- **FIFO購読者に再試行ポリシー・DLQがない**：1回の失敗がすべてのイベントグループを塞ぐ。再試行を使い切ったらDLQへ送り、購読者が止まらないようにする。
- **ワイルドカードフィルターを期待**：新バスの購読者フィルターはワイルドカード非対応。Classicのパターンをそのまま移すと一致しない。
- **内容ベースの重複排除＋毎回違う`Metadata`**：オフセットやタイムスタンプが入ると何も抑制されない。`DeduplicationId`を使うか、重複間で`Metadata`を揃える。
- **Distributed Mapで`MaxConcurrency`未設定**：子10,000個がLambdaの同時実行（既定1,000）を超え、スロットルとDLQが溢れる。下流の上限に合わせて明示する。
- **Expressで非冪等な決済処理**：Expressの非同期は最低1回なので決済が2回起きうる。正確に1回が必要ならStandard。
- **JSONPathとJSONataのフィールド混在**：1つの状態で混ぜると定義が拒否される。状態ごとの`QueryLanguage`で段階移行し、JSONataでは`ResultPath`を使わない。
- **再試行の請求爆弾**：再試行も状態遷移の課金。`MaxAttempts`・`MaxDelaySeconds`・`JitterStrategy`を決め、業務エラーは`MaxAttempts: 0`で止める。
- **一回限りのSchedulerスケジュールを放置**：`at()`スケジュールは実行後も残りクォータを占める。`ActionAfterCompletion: DELETE`を付ける。

### 6.2 診断コマンド

```bash
# 新バスと購読者
aws eventsv2 describe-event-bus --event-bus-arn "$BUS_ARN"
aws eventsv2 list-subscribers --event-bus-arn "$BUS_ARN"
aws eventsv2 describe-subscriber --subscriber-arn "$SUB_ARN"

# Classicのルール・ターゲット・アーカイブ
aws events list-rules --event-bus-name orders-classic
aws events list-targets-by-rule --rule orders-to-queue --event-bus-name orders-classic
aws events describe-archive --archive-name orders-archive
aws events describe-replay --replay-name orders-replay-0101

# Pipes・Scheduler
aws pipes describe-pipe --name orders-sqs-to-sfn
aws scheduler get-schedule --name reopen-check-2027q1

# Step Functionsの実行と状態テスト
aws stepfunctions describe-execution --execution-arn "$EXEC_ARN"
aws stepfunctions get-execution-history --execution-arn "$EXEC_ARN" --max-items 20
aws stepfunctions test-state --definition file://state.json --input '{"orderId":"order-42"}' --inspection-level DEBUG
```

Classicターゲットが`FailedInvocations`を上げたら、DLQに溜まった`errorCode`と`errorMessage`を先に見て、配信失敗か権限・ターゲットエラー（4xx）かを切り分けます。新バスはCloudTrailデータイベントと購読者ログ（`LogConfiguration`）で配信失敗を確認します。Step Functionsは実行履歴の`TaskFailed`・`TaskTimedOut`イベントと再試行回数で`Retry`・`Catch`の構成を検証します。

### 6.3 症状別トラブルシューティング

| 症状 | 原因 | 対処 |
|---|---|---|
| `aws eventsv2`でバスが見つからない | ソウルなど未対応リージョン、またはClassicバス | 対応リージョンを確認。Classicは`aws events` |
| 一致するはずのイベントが来ない | 新フィルターはワイルドカード非対応、スコープ違い | `DATA`パターンを明示リストや不等式で書く。`SYSTEM_METADATA`へ分離 |
| `CreateSubscriber`が`ConcurrentModificationException` | 購読者の作成・削除はバス全体で同時に1件だけ | 順次作成に変え、衝突時はバックオフ再試行 |
| 発行結果が`DEDUPLICATED`ばかり | 5分以内に同じ`DeduplicationId`または同じ内容 | 正常動作。`PUBLISHED`と`DEDUPLICATED`を分けて集計 |
| 一部の購読者にしか届かない | リクエストが1MB超で全体拒否、またはエントリごとの`ErrorCode`を無視 | バッチを小さくし、エントリごとの結果を確認 |
| Classicターゲットが再試行し続ける | 4xxの恒久エラーも24時間再試行する | ターゲットDLQ、`RetryPolicy`調整、`errorCode`で恒久・一時を分類 |
| アーカイブに最後のイベントがない | アーカイブへの反映遅延 | リプレイ前に最低10分待つ。1分単位・イベント時刻基準を意識 |
| Schedulerスケジュールが動かない | 柔軟な時間窓の未指定、実行ロールの信頼ポリシー | `FlexibleTimeWindow`を明示。`scheduler.amazonaws.com`の信頼と権限を確認 |
| Pipesがターゲットを呼べない | バッチサイズがターゲット上限超過、5分実行上限、同時実行不足 | ターゲットのバッチ上限を確認し、実行時間を短く、同時実行を増やす |
| Step Functionsが`States.DataLimitExceeded` | 状態の入出力が256KiB超 | 本文はS3に置きキーだけ渡す。変数の256KiB上限も確認 |
| Standardが`ExecutionLimitExceeded` | 同時オープン実行100万超、または履歴25,000超 | MapをDistributedへ、または実行を分割 |
| Distributed MapでLambdaがスロットル | `MaxConcurrency`未設定で10,000まで拡張 | 下流の同時実行に合わせた`MaxConcurrency`、`ItemBatcher`で子を削減 |

### 6.4 実務チェックリスト12項目

- [ ] バスの種類（新Custom・Classic・Default・Partner）とリージョン対応（ソウルかどうか）を確認した
- [ ] 完全なARNを設定・コードに保存し、改名や再作成を考慮した
- [ ] 新購読者の再試行（`MaxRetryAttempts`・`MaxEventAgeInSeconds`）とSQS DLQを明示した
- [ ] ClassicターゲットにDLQと再試行ポリシーを置き、4xxの恒久エラーを分離した
- [ ] `PutEvents`のエントリごとの`SuccessCode`・`ErrorCode`を確認し、1MBのリクエスト上限を守っている
- [ ] フィルタースコープ（`DATA`・`METADATA`・`SYSTEM_METADATA`）とワイルドカード非対応を反映した
- [ ] FIFO購読者にグループキー（`EventGroupId`）・再試行・DLQ・Lambda `REQUEST_RESPONSE`がある
- [ ] 重複排除は`DeduplicationId`優先。内容ベースなら`Metadata`を固定し費用を計算した
- [ ] JSONata変換は必要な購読者にだけ付け、式の失敗がDLQへ行くことをテストした
- [ ] Step Functionsのタイプ（Standard・Express）を実行時間・保証・課金で決め、変更不可を記録した
- [ ] Distributed Mapの`MaxConcurrency`・`ItemBatcher`・失敗許容しきい値が下流の上限に合う
- [ ] TestStateをCIに入れ、Retry・Catchの経路をデプロイ前に検証している

### 6.5 まとめ

2026年のEventBridgeとStep Functionsは「イベントを受けてLambdaを呼ぶ」段階を越え、バスが保持・順序・重複排除を備え、ワークフローがテスト可能なエラー処理と大規模並列を提供する方向へ進みました。変わった点は多く見えますが、選択の基準は単純です。**消費者が複数ならバス、1対1の接着ならPipes、時刻があるならScheduler、ステップ・補償・待機があるならStep Functions**です。その上でバスの種類・再試行の既定値・DLQ・同時実行・冪等性の五つを先に固めておけば、2027年に新リージョンや新機能が増えても設計は揺れません。
