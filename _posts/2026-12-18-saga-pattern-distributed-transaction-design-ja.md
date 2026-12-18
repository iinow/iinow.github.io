---
layout: post
title: "Sagaパターンと分散トランザクション実務設計：ChoreographyとOrchestration、ロールバック、Temporalまで"
summary: "Sagaの実務設計。2PCの限界とACD、ChoreographyとOrchestrationの選択、補償トランザクション3原則、分離性欠如への6つの対策、Temporal Java SDK 1.42.0とSpring Boot 4.2実装まで。"
image: /img/og/saga-pattern-distributed-transaction-design-ja.png
image_alt: "Sagaパターンと分散トランザクション実務設計：ChoreographyとOrchestration、ロールバック、Temporalまで"
category: 開発
lang: ja
ref: saga-pattern-distributed-transaction-design
permalink: /ja/posts/saga-pattern-distributed-transaction-design/
---

<dl class="facts">
  <div><dt>原典</dt><dd>1987</dd></div>
  <div><dt>分離性</dt><dd>ACD</dd></div>
  <div><dt>対策</dt><dd>6つ</dd></div>
  <div><dt>SDK</dt><dd>1.42.0</dd></div>
</dl>

## 注文1件が4つのサービスにまたがるとき

注文サービスが注文を作り、在庫サービスが在庫を予約し、決済サービスがカードを承認し、配送サービスが配送を作ります。前の3つはコミットできたのに、最後の配送作成が失敗したらどうなるでしょうか。注文は残り、在庫は減り、カード代金は引かれ、荷物は出ません。1つのサービスの中で完結するなら `@Transactional` 1つで済む話です。トランザクションがサービスの境界を越えた瞬間、データベースが代わりに保証してくれていた原子性と分離性は、アプリケーションの責務になります。`@Transactional` 自体の落とし穴は [Spring @Transactional 実務の落とし穴](/ja/posts/spring-transactional-pitfalls/) に別途まとめました。

分散トランザクションを扱う道は大きく2つです。全員が同意するまでロックを握って一緒にコミットする **2PC（XA）** と、各ステップをローカルトランザクションでコミットし、失敗したら前の結果を意味的に取り消す **Saga** です。1987年の論文から始まったSagaが2026年にTemporalやSpring Boot 4.2と一緒に語られるのは、2PCでは届かない領域がそれだけ広がったからです。

この記事では、なぜ2PCではなくSagaを選ぶのか（そして、いつSagaを使うべきでないのか）、ChoreographyとOrchestrationを何で分けるのか、補償トランザクションと3種類のトランザクション分類、分離性の欠如（ACD）が生む異常と6つの対策、最後にTemporal Java SDK 1.42.0とSpring Boot 4.2で注文Sagaを実装する方法まで整理します。

## 1. なぜ2PC（XA）ではなくSagaなのか

### 1.1 2PC（XA）が破綻する3つのポイント

2PC（Two-Phase Commit）はPrepareとCommitの2段階に分かれます。コーディネータ（トランザクションマネージャ）が全参加者にPrepareを送り、全員が「可能」と返したらCommitを送ります。データベースの中ではよく機能しますが、サービスの境界を越えた瞬間に3つの壁に当たります。

- **コーディネータの単一障害点とブロッキング** — Prepareの後、Commitの直前にコーディネータが止まると、参加者は取得したロックを抱えたまま「in-doubt」状態で待ち続けます。2PCは代表的なブロッキングプロトコルで、準備済みトランザクションはコーディネータが復旧するまで解けません。1つの参加者でも応答しなければ、全体がコミットもロールバックもできなくなります。
- **ロックの長期占有と可用性の結合** — PrepareからCommitまで行ロックが保持されます。決済承認のように外部APIを待つ区間が入るとロック時間はそのまま伸び、参加サービスの1つが落ちるだけで進行中の全トランザクションが止まります。Chris Richardsonはこれを2PCの「tight runtime coupling」と呼びます。ACIDの単純さを得る代わりに、全参加者が同時に生きていることがコミットの前提になる構造です。
- **異種リソースはXAに対応しない** — XAは `XAResource` を実装したリソースマネージャ（JDBCドライバ、JMSブローカなど）を前提とします。Kafka、Redis、MongoDBといったNoSQLストアやメッセージブローカの多くは、XAトランザクションの参加者を提供しません。注文DB・在庫DB・Kafkaトピック・S3をまたぐ昨今の流れでは、2PCで覆える範囲そのものが狭いのです。

もちろん2PCが消えたわけではありません。境界が小さくリソースが同系統なら（同じデータベース製品の2リソース、XA対応のメッセージブローカとDBなど）今でも有効な選択です。問題は、**サービスとストレージが実際に分かれる境界**で2PCを既定値にすることです。

### 1.2 モジュラーモノリスならSagaを使わない

Sagaをあらゆる分散フローの正解のように紹介する記事は多いですが、原作者側の助言はむしろ逆に近いです。Chris Richardsonは2023年の連載「How modular can your monolith go?」の第6回（2023-11-13）で、モジュラーモノリスのトランザクション管理を3つに分けています。

1. **命令1つ = ACIDトランザクション1つ** — 最も単純で、データベースが原子性と分離性を保証します。
2. **ドメインごとにトランザクション1つ** — 複数ドメインにまたがる命令をSagaで実装します。複雑さが大きく上がります。
3. **命令1つに複数トランザクション** — 結局は前の2つと同じ問題に戻ります。

彼の結論は明確です。「a modular monolith, an operation that spans multiple domains should be implemented as a single ACID transaction」であり、Saga・Transactional Outbox・Idempotent Receiver といったパターンの複雑さとオーバーヘッドを避けるべきだと言います。記事の最後の一文は「Life's too short. Keep things simple as possible. Solve actual business problems.」です。同じ記事で、どうしても結果整合性を選ぶなら、補償トランザクションが不要な構造 — 最初のステップがビジネスルール違反で失敗し得る最後のピボットになり、残りは再試行だけで済む形 — を組めと勧めています。

つまり判断基準は **データが実際にどこにあるか** です。単一DBを複数モジュールが共有しているなら、ローカルACIDトランザクションのほうが単純で安全です。サービスのDBが分かれている、あるいは決済代行会社・物流会社・メッセージブローカなど別システムの状態も一緒に変える必要があるなら、そこでSagaを取り出します。モノリスでも `@Transactional` の伝播やロールバックの規則を誤るとデータはずれますが、その話は [Spring @Transactional 実務の落とし穴](/ja/posts/spring-transactional-pitfalls/) にまとめました。

### 1.3 Sagaの原典 — 1987年、ACD

Sagaは Hector Garcia-Molina と Kenneth Salem が1987年のSIGMOD Record論文「Sagas」で提案した概念です。当時の問題は **Long Lived Transaction（LLT）** でした。銀行の月次明細作成や保険請求処理のように長くかかるトランザクションがロックを長く握ると、短いトランザクションが次々と詰まります。彼らは長いトランザクションを細かく分割し、**途中に別のトランザクションが割り込めるように** し、部分実行を取り消す **補償トランザクション（compensating transaction）** を各ステップに添えました。

- Sagaはローカルトランザクションの列 `T1, T2, …, Tn` と、各ステップに対応する補償 `C1, …, Cn-1` からなります。
- 保証される結果は2つのどちらかです。すべて成功した `T1 … Tn`、または途中の `j` で止まり `T1 … Tj, Cj … C1` で戻した結果です。
- 補償は **意味的な取り消し** です。航空券予約をキャンセルし、カード承認を取り消し、予約数量を戻します。途中で別のトランザクションが割り込んでいる可能性があるので、データベースを過去の状態にバイト単位で復元するわけではありません。
- したがってSagaは **ACD** です。原子性（全部か補償か）、一貫性、永続性は残りますが、**分離性（Isolation）はありません**。別のトランザクションが別のSagaの中間コミットを見ることができます。

```mermaid
sequenceDiagram
  participant O as 注文サービス
  participant I as 在庫サービス
  participant P as 決済サービス
  O->>I: 在庫を予約
  I-->>O: 予約ID
  O->>P: 決済を承認
  P-->>O: 限度超過で失敗
  Note over O,P: ピボット失敗 · 補償開始
  O->>I: 予約を解放
  I-->>O: 解放完了
  Note over O,I: コミット済みを意味的に取り消す
```

この図では、在庫サービスが「予約済み」を先にコミットしました。決済が拒否されたので、補償トランザクションが予約を解放します。解放されるまでの間、他のユーザーはその在庫が予約済みに見える中間状態を目にします。その時間を短くし、安全に扱うことが設計の本題です。

## 2. Choreography vs Orchestration — 次のステップを誰が決めるか

Sagaの実行方式は大きく2つあります。ドメインイベントが次のサービスを起こす **Choreography** と、中央のオーケストレータがコマンドを送る **Orchestration** です。違いは「フローの知識がコードのどこにあるか」です。

### 2.1 Choreography — イベントでつながるフロー

Choreographyでは、各サービスが自分のローカルトランザクションを終えたら **ドメインイベント** を発行します。次のサービスはそのイベントを購読して反応し、失敗すれば補償イベントを発行します。中央で順序を指揮するコンポーネントはありません。

たとえば `OrderCreated` → 在庫サービスが `StockReserved` → 決済サービスが `PaymentAuthorized` → 配送サービスが `ShipmentCreated` を出す、という具合です。決済が `PaymentDeclined` を出すと、在庫サービスがそれを見て予約を解放します。

長所は結合度です。各サービスは隣のサービスのAPIを知らなくても、イベント契約だけで済みます。参加者が2〜3個でフローが単純ならコードも短くなります。しかし参加者が増えると問題が顔を出します。

- **全体の流れを誰も知らない** — 「この注文はどこまで進んだ?」の答えが、複数サービスの購読リストとハンドラコードに散らばります。新しい開発者はイベント定義を全部たどらないとフローを描けません。
- **循環依存とタイムアウト管理** — サービスAのイベントがBを起こし、BがまたAの別イベントを待つ循環が生まれやすくなります。「在庫は押さえたが決済の応答が30分ない」といった状況に気づいて補償を始める監督者がいないため、別途タイムアウトスケジューラやウォッチドッグを作る羽目になります。
- **補償の順序が散らばる** — どの時点でどの補償が実行済みかを知るには、複数サービスの状態を組み合わせる必要があります。部分失敗が重なると「重複補償」や「漏れた補償」が起きやすくなります。
- **イベント基盤の宿題を引き受ける** — DB更新とイベント発行が分裂しないよう [Transactional Outbox パターン](/ja/posts/transactional-outbox-pattern/) が必要で、重複配信に耐える冪等コンシューマ、再試行とDLQの設計も各サービスが個別に背負います（[Kafkaコンシューマの再試行とDLQ実務設計](/ja/posts/kafka-consumer-retry-dlq-design/)）。

したがってChoreographyは **参加2〜3個、短く単純なフロー、イベント中心の組織** に合います。それを超えると、フローを一目で見せてくれる場所が必要になります。

### 2.2 Orchestration — 中央のオーケストレータがコマンドで指揮する

Orchestrationでは、**オーケストレータ（process manager）** がSagaの状態を持ち、各サービスにコマンドを送って結果を受け取ります。「在庫を予約せよ」、返事が来たら「決済を承認せよ」、失敗したら「予約を解放せよ」をオーケストレータが順番に決めます。

- **フローの可視性** — 分岐・順序・タイムアウト・補償の規則が1か所にあり、読みやすく直しやすいです。今どの段階で何を待っているかという問いにも1か所で答えられます。
- **補償順序の制御** — どこまで成功したかをオーケストレータが正確に知っているので、補償も逆順に漏れなく指示できます。分岐や並列ステップが混ざっても管理しやすいです。
- **タイムアウト・再試行方針の一本化** — 各呼び出しに期限を置き、失敗の種類に応じて再試行するか補償するかをオーケストレータが決めます。サーキットブレーカーや再試行そのものの設計は [サーキットブレーカーとリトライの実務設計](/ja/posts/circuit-breaker-and-retry-design/) を参照してください。
- **注意点** — オーケストレータがフローだけでなくドメインルールまで抱えると「すべてを知る神サービス」になります。オーケストレータは **フローと状態** だけを担い、在庫や決済のビジネスルールは各サービスに残します。また、オーケストレータ自身が落ちてもSagaが続くよう状態を永続化する必要がありますが、これを状態テーブルとタイマーポーラで自前実装すると、ワークフローエンジンを半分作り直すことになります。そこでDurable Executionエンジン（Temporalなど）の出番です（第5章）。

### 2.3 比較と選択基準

| 観点 | Choreography | Orchestration |
|---|---|---|
| 結合度 | 低い — イベント契約だけ共有 | オーケストレータと参加者の間に結合 |
| フローの可視性 | 購読グラフに分散 | 1か所で見える |
| 向く規模 | 参加2〜3個の単純なフロー | 参加4個以上、分岐・並列・長期フロー |
| タイムアウト・補償制御 | サービスごとのウォッチドッグが必要 | オーケストレータが中央制御 |
| 障害追跡・デバッグ | イベントログをつなぐ必要 | Sagaの状態と履歴が1か所に残る |
| フロー変更 | 関連サービスを複数修正 | 主にオーケストレータを修正 |
| 代表的な実装 | Kafka、SNS/SQS、イベントストア | Temporal、AWS Step Functions、状態機械 |

```mermaid
flowchart TD
  Q["フローが複数サービスのDBを<br/>更新するか?"] -->|"いいえ · 単一DB"| L["ローカルACIDトランザクション"]
  Q -->|"はい"| A{"参加サービスが2〜3個で<br/>イベント購読で足りるか?"}
  A -->|"はい"| C["Choreography<br/>ドメインイベント · Outbox"]
  A -->|"いいえ · 4個以上"| B{"長期実行 · タイマー ·<br/>補償順序の制御が必要か?"}
  B -->|"はい"| T["Orchestration + Durable Execution<br/>Temporal · Step Functions"]
  B -->|"いいえ"| O["軽量オーケストレータ<br/>状態機械 + Outbox"]
```

## 3. 補償トランザクションと3段階のトランザクション分類

### 3.1 Compensatable → Pivot → Retriable

Chris Richardsonは *Microservices Patterns* で、Sagaのステップを **ピボット（pivot）** を基準に3種類へ分けています。この分類がSaga設計の骨格になります。

| 種類 | 意味 | 失敗したら | 例 |
|---|---|---|---|
| Compensatable | ピボットより前のステップ。コミットを戻す補償が必須 | 後続ステップの失敗で補償を実行 | 注文作成（`PENDING`）、在庫予約 |
| Pivot | ビジネスルール違反で失敗し得る **最後** のステップ。Go/No-Goの境界 | 前のcompensatableステップを補償 | 決済承認（与信枠の確保） |
| Retriable | ピボットより後のステップ。必ず成功し、一時的な技術障害だけを再試行 | 補償なし。成功まで再試行（forward recovery） | 注文承認、配送依頼、通知送信 |

ピボットは **補償が不要な境界** です。決済承認が成功した後の配送依頼の一時的な失敗は「ビジネス失敗」ではなく「技術失敗」なので、決済を戻すのではなく配送依頼を再試行します。逆に決済承認が失敗すれば、それまでのcompensatableステップを後ろから補償します。設計では「最も危険なビジネス検証をどの段階に置くか」を先に決め、その前後にステップを並べると補償範囲が自然に決まります。

### 3.2 Backward Recovery vs Forward Recovery

1987年の論文は、部分実行を扱う2つの方法を区別しています。

- **Backward recovery（後方復旧）** — 失敗した `Tj+1` より前のコミットを `Cj, Cj-1, …, C1` の順で補償します。一般的な「ロールバック」です。
- **Forward recovery（前方復旧）** — セーブポイントまで戻して再実行するか、失敗したステップを成功するまで再試行して最後まで進めます。ピボット後のRetriableステップが前方復旧です。

実務ではこの区別が **エラーの性質** につながります。タイムアウト、一時的な5xx、ワーカークラッシュは技術失敗なので再試行に回し、与信枠超過や在庫切れのようなビジネス失敗は再試行しても結果が変わらないので補償を始めます。Temporalではこの区別がコードに表れます。Activityの既定のRetryOptionsは **最大試行が無制限**（`maximumAttempts = 0`）、初期間隔1秒、バックオフ係数2.0、最大間隔100秒なので、技術失敗は自動的に再試行され続けます。ところがビジネス失敗まで普通の例外で投げると、Activityは永遠に再試行し、Sagaは補償の段階へ進めません。だからビジネス失敗は再試行不可の例外として区別します。

```java
throw ApplicationFailure.newNonRetryableFailure(
    "与信枠を超過しました", "INSUFFICIENT_CREDIT");
```

### 3.3 補償トランザクションの3原則

補償トランザクションが本番で機能するには3つを守ります。1つでも欠けると「補償したのに、今度は逆方向にデータがずれる」ことが起きます。

#### ① 冪等性 — 2回実行されても、一度も実行されていなくても安全に

補償は少なくとも1回は重複実行され得ますし、一度も実行されていない前段に対して呼ばれることもあります。TemporalのActivityは、ワーカーが結果を報告する前に落ちると再実行されるat-least-onceの意味論を持ち、補償登録をforward呼び出しの **直前** に置けば「呼び出し自体がタイムアウトして成否が分からない」場合にも補償が呼ばれます。したがって補償は「今の状態はどうか」を確かめてから、それに合わせて動く必要があります。

```sql
-- 補償: 予約が残っているときだけ解放し、なければ静かに成功で終える
UPDATE inventory_reservation
   SET status = 'RELEASED', released_at = now()
 WHERE order_id = :orderId
   AND status = 'RESERVED';
-- 影響行数が0なら、すでに解放済みか最初から予約されていない → no-op
```

呼び出し側は補償ごとに固有キー（注文ID、予約ID、リクエストID）を渡して重複リクエストをふるい落とします。冪等キーの全体設計 — ヘッダ標準、保存・ロック・期限切れ — は [API冪等キー実務設計](/ja/posts/idempotency-key-design/) で扱っています。

#### ② Outboxの原子性 — 状態保存とメッセージ発行を分けない

「ローカルトランザクションをコミットして、その後にイベントを発行する」コードは、コミット直後にプロセスが落ちればイベントが消え、発行直後に落ちれば重複発行になります。Sagaの次のステップ（あるいは補償）はイベントでつながるので、この二重書き込みはそのまま「漏れた補償」になります。状態変更とoutbox行の挿入を **同じローカルトランザクション** に入れ、別のリレー（ポーリングまたはDebezium CDC）がoutboxを読んで発行する [Transactional Outbox パターン](/ja/posts/transactional-outbox-pattern/) が基本です。オーケストレータも同じです — オーケストレータの状態遷移と次のコマンド発行が同じ原子単位にないと、障害後の再開でフローが途切れます。

#### ③ 補償そのものの失敗に備える

補償も普通のリモート呼び出しです。返金APIが落ちているかもしれないし、在庫DBがロックされているかもしれません。だから補償には次を一緒に設計します。

- **再試行予算とバックオフ** — 補償Activityにもforwardと同じ種類のRetryOptions（間隔・回数・期限）を置きます。
- **使い切ったときの経路** — 再試行を使い切っても失敗したら、DLQ・アラート・手動対応キューに送り、注文を `COMPENSATION_PENDING` のような状態にして運用者が見られるようにします。Kafka基盤なら [Kafkaコンシューマの再試行とDLQ実務設計](/ja/posts/kafka-consumer-retry-dlq-design/) のDLT・再処理ルールをそのまま使います。
- **一部の補償が失敗しても残りを続ける** — Temporalの `Saga.Options` では `continueWithError(true)` により、順次補償の途中で1つ失敗しても次の補償へ進みます。失敗した補償は記録し、元のビジネス失敗をそのまま報告します。
- **Sagaの履歴が真実** — どの補償をいつ登録し、どこまで実行したかが残っている必要があります。Temporalではワークフロー履歴がその役割を果たし、自前で作るならsaga logテーブルが要ります。

## 4. 分離性欠如（ACD）の異常と6つの実務対策

### 4.1 何が起きるか — Dirty Read・Lost Update・Non-repeatable Read

Sagaは分離性を提供しないので、他のSagaや問い合わせが中間状態を見られます。おなじみの3つの異常がSaga単位で現れます。

- **Dirty Read** — Saga Aが在庫を「予約済み」とコミットしたが、決済失敗ですぐ補償する予定です。その間にSaga Bが在庫を読み、「すでに予約済み」と判断して注文を拒否します。Bはまもなく消える中間結果を読んだのです。
- **Lost Update** — 注文作成Sagaが `PENDING` の注文を作った直後に注文キャンセルが届きます。キャンセルSagaはまだ `PENDING` の注文をキャンセルできずに通り過ぎ、その後で作成Sagaが注文を `APPROVED` に変えます。ユーザーはキャンセルしたつもりなのに注文は生きており、与信枠は確保されたままです。
- **Non-repeatable Read** — 同じSagaの中で在庫を2回読んだら、その間に別のSagaが数量を変えて値が変わります。「読んだときは残り1個だったのに、承認直前に在庫切れ」といった状況です。

```mermaid
sequenceDiagram
  participant C as 注文作成Saga
  participant O as 注文DB
  participant X as 注文キャンセルSaga
  C->>O: INSERT 注文 PENDING
  X->>O: SELECT 注文状態
  O-->>X: PENDING · キャンセル不可
  X->>O: キャンセルを断念
  C->>O: UPDATE 注文 APPROVED
  Note over C,X: キャンセルが消えたLost Update
```

### 4.2 6つの対策（Countermeasures）

*Microservices Patterns* は、この異常を減らすためのアプリケーション水準の設計技法をまとめています。データベースの分離性を模倣するものと、ビジネス上のリスクを下げるものに分かれます。

| 対策 | やること | 主に対処する異常 | 実装例 |
|---|---|---|---|
| Semantic Lock | 処理中のデータに「保留中」の印を付ける | Dirty Read、Lost Update、Non-repeatable Read | `status = 'PENDING'` / `APPROVAL_PENDING` |
| Commutative Updates | 順序が変わっても同じ結果になるよう演算を設計 | Lost Update | `reserved = reserved + :delta` |
| Pessimistic View | 危険な段階の順序を変えてリスクの露出を減らす | Dirty Readの事業的影響 | 危険な段階を後ろ/前へ再配置 |
| Reread Value | 上書き直前に読み直し、変化の有無を確認 | Lost Update、Dirty Read | 楽観ロック `WHERE version = :v` |
| Version File | リクエストに版・順序を記録し、後から整列して実行 | 順序逆転による誤り | リクエストログを保存し順に処理 |
| By Value | リスクに応じて仕組みを選ぶ | コストとリスクの均衡 | 高額取引は2PC/強い分離、低額はSaga |

#### Semantic Lock — 状態フラグで見えないロックを作る

最も広く使われる対策です。Sagaがデータを触っている間、その行に `PENDING`、`APPROVAL_PENDING`、`RESERVED` のような状態を付けます。他のSagaや問い合わせはこの状態を見て「まだ確定していない」と判断し、待つか拒否します。補償が終われば `REJECTED`・`CANCELLED` にし、成功すれば `APPROVED` にします。

重要な違いは、このロックが **データベースのロックではなくアプリケーションの状態** だという点です。トランザクションが終わればDBロックは消えますが、`PENDING` フラグは残り、次のトランザクションからも見えます。ただしSagaが障害で途中停止するとフラグが永遠に `PENDING` のまま残り得るので、期限切れ・整理の規則（タイムアウト後の再確認、運用者による解除）も一緒に必要です。DBロック・条件付きUPDATE・リース（lease）を使う一般的な分散ロック設計は [分散ロック実務設計](/ja/posts/distributed-lock-design/) にまとめました。

#### Commutative Updates — 順序に依存しない演算にする

残高を「10,000円に設定する」のではなく「2,000円引く」「2,000円戻す」のような **加減算の演算** にすれば、順序が変わっても結果は同じです。在庫予約も `reserved = reserved + 1` と `reserved = reserved - 1` が打ち消し合うので、補償が別の予約を上書きしません。反対に「現在値を読んで新しい値で上書きする」は他のSagaのコミットを消し得るため、Lost Updateに弱いです。

#### Pessimistic View — 危険な段階を再配置する

ビジネス上のリスクを下げる対策です。たとえば与信枠を増やす段階の結果がすぐ別の注文承認に使われ得るなら、その段階をSagaの後ろに置き、前の段階が補償される可能性が消えてから見えるようにします。Richardsonの例は「与信の復元を早くコミットしすぎたせいで別のSagaがそれを見て注文を承認したが、元のキャンセルが失敗して与信が再び減る」状況です。段階の順序を変えて、こうしたDirty Readの事業的損害を減らします。

#### Reread Value — 上書き直前に確かめ直す

更新の直前にその行を読み直し、その間に変わっていないかを確認します。楽観ロック（`@Version`、`WHERE version = :expected`）や条件付きUPDATE（`WHERE status = 'PENDING'`）で実装します。先ほどのキャンセル例なら、「注文を `APPROVED` に変えるUPDATE」に `status = 'PENDING'` 条件を付け、キャンセルが先に変えていれば影響行数0で検知して補償を始めます。

#### Version File — 順序を記録し、後で整列する

順序が入れ替わったリクエストを受け取ったとき、前のリクエストがまだ届いていなければ捨てるべきでしょうか。Version Fileは各リクエストに版（通し番号）を付けて保存し、前のリクエストが届いた時点で順番に実行します。順序に敏感な非可換の演算（「キャンセル」が「作成」より先に届く場合など）を扱う方法ですが、遅延が増え複雑になるため、必要な箇所にだけ使います。

#### By Value — リスクに応じて選ぶ

すべてのSagaに同じ対策を適用する代わりに、取引金額やリスクに応じて別の仕組みを選びます。高額注文は2PCや強い分離、少額注文はSagaで処理する、という具合です。ただしRichardsonは第2版（MEAP）では、この選択肢を現代のマイクロサービスには勧めない方向で紹介しています。運用の複雑さが2倍になるからです。表には載せましたが、基本は「Semantic Lock + 冪等な補償 + 条件付きUPDATE」の組み合わせに置き、By Valueは費用差が本当に大きいときだけ検討するのが無難です。

## 5. Temporal Java SDK 1.42.0 + Spring Boot 4.2 実践Orchestration

### 5.1 自前オーケストレータ vs Temporal vs Step Functions

オーケストレータを自分で作ると、状態テーブル、再試行、タイマー（「決済応答が5分なければ補償」）、重複コマンド防止、障害後の再開をすべて手で書くことになります。それをまともに作れば、それはもうワークフローエンジンです。Temporalは **ワークフローコードとイベント履歴** でこの問題に向き合います。ワークフローをJavaコードで書くと、Temporalサーバがその実行過程を履歴に記録し、ワーカーが落ちれば履歴を再生（replay）してちょうど同じ地点から続けます。外部世界との通信はActivityに分離し、再試行・タイムアウト・冪等性の対象にします。

| 観点 | Kafka + Outboxを自前構築 | Temporal | AWS Step Functions |
|---|---|---|---|
| 運用負担 | 状態テーブル・タイマー・再試行まで自作運用 | サーバ（セルフホスト）またはTemporal Cloud | マネージドサービス |
| フロー表現 | 状態機械 + コンシューマコード | Javaワークフローコード | JSON状態機械（ASL） |
| テスト | 統合テスト中心 | インメモリテストサーバでワークフロー単体テスト | 状態機械の実行・モック統合 |
| 長期実行・タイマー | 自前のポーラを実装 | `Workflow.sleep`、タイマー・シグナル | Wait状態・コールバックパターン |
| ビジネスロジック | サービスとオーケストレータに分散 | Javaサービスのコードと同じ言語 | Lambda・SDK統合 |
| 依存先 | Kafkaエコシステム | TemporalサーバとSDK | AWSエコシステム |

### 5.2 依存関係とSpring Boot 4.2の設定

Temporal Java SDKの最新版は **1.42.0**（2026-12-08リリース、Maven Central公開2026-12-10）で、Spring Boot統合スターター `io.temporal:temporal-spring-boot-starter` も同じ1.42.0を出しています。TemporalのドキュメントはSpring Boot 2.x・3.x・4.xをサポートすると明記しており、Spring Boot 4.2でもそのまま使えます。1.42.0のリリースノートで押さえておきたい変更は次のとおりです。

- `io.temporal:temporal-spring-ai` がSDK BOM（`io.temporal:temporal-bom:1.42.0`）から外れました。1.41.0・1.41.1のrelocation POMを経て分離されたもので、単独の統合を使うときは `io.temporal:spring-ai` に明示的なバージョンを書きます。Spring AI 1 / Spring Boot 3のアプリは `io.temporal:temporal-spring-ai:1.40.x` に留まります。
- gRPC Javaが1.76.0から1.86.0に上がりました。
- Spring Bootの自動構成がルート・非ルート名前空間向けの `ActivityClient`・`NexusClient` ビーンを提供します。

```groovy
dependencies {
    implementation(platform("io.temporal:temporal-bom:1.42.0"))
    implementation("io.temporal:temporal-spring-boot-starter")
}
```

`application.yml` では接続先・名前空間・ワーカー・自動探索パッケージを指定します。`@WorkflowImpl(taskQueues = "order-saga")` が付いた実装と `@ActivityImpl(workers = "order-saga")` が付いたビーンをパッケージスキャンで見つけ、ワーカーに登録します。

```yaml
spring:
  temporal:
    connection:
      target: ${TEMPORAL_ADDRESS:127.0.0.1:7233}
      namespace: ${TEMPORAL_NAMESPACE:default}
    workers:
      - task-queue: order-saga
        capacity:
          max-concurrent-activity-task-pollers: 8
    workers-auto-discovery:
      packages:
        - com.example.ordersaga
```

テストはインメモリのJavaテストサーバに差し替えられます。この設定を有効にすると、`TestWorkflowEnvironment` ビーンが接続設定に代わります。

```yaml
# src/test/resources/application.yml
spring:
  temporal:
    test-server:
      enabled: true
```

### 5.3 注文Sagaワークフロー — 補償登録と分離スコープ

以下は注文作成SagaをTemporal Java SDKで書いたコードです。在庫予約 → 決済承認 → 配送作成の順で、各段階の直前に補償を登録します。

```java
public interface OrderSagaWorkflow {
    String placeOrder(OrderRequest request);
}
```

```java
@WorkflowImpl(taskQueues = "order-saga")
public class OrderSagaWorkflowImpl implements OrderSagaWorkflow {

    private static final Logger log = Workflow.getLogger(OrderSagaWorkflowImpl.class);

    private final InventoryActivities inventory = Workflow.newActivityStub(
        InventoryActivities.class,
        ActivityOptions.newBuilder()
            .setStartToCloseTimeout(Duration.ofSeconds(10))
            .setRetryOptions(RetryOptions.newBuilder()
                .setInitialInterval(Duration.ofSeconds(1))
                .setBackoffCoefficient(2.0)
                .setMaximumInterval(Duration.ofSeconds(30))
                .setMaximumAttempts(5)
                .build())
            .build());

    private final PaymentActivities payment = Workflow.newActivityStub(
        PaymentActivities.class, paymentOptions());
    private final ShippingActivities shipping = Workflow.newActivityStub(
        ShippingActivities.class, paymentOptions());

    @Override
    public String placeOrder(OrderRequest req) {
        Saga saga = new Saga(new Saga.Options.Builder()
            .setParallelCompensation(false)
            .setContinueWithError(true)
            .build());

        String orderId = req.orderId();
        try {
            // 1) 補償を先に登録してからforward呼び出し — タイムアウトしても補償が残る
            String reservationId = Workflow.randomUUID().toString();
            saga.addCompensation(
                inventory::releaseReservation, orderId, reservationId);
            inventory.reserve(orderId, req.items(), reservationId);

            // 2) ピボット: 決済承認。ビジネス失敗はNonRetryableで投げる
            String paymentKey = Workflow.randomUUID().toString();
            saga.addCompensation(payment::refund, orderId, paymentKey);
            payment.authorize(orderId, req.amount(), paymentKey);

            // 3) ピボット後: retriable。一時障害はActivity再試行に任せる
            String shipmentId = Workflow.randomUUID().toString();
            saga.addCompensation(shipping::cancelShipment, orderId, shipmentId);
            shipping.createShipment(orderId, shipmentId);

            return "APPROVED";
        } catch (TemporalFailure e) {
            // ワークフローがキャンセルされても補償Activityをスケジュールできる分離スコープ
            Workflow.newDetachedCancellationScope(() -> {
                try {
                    saga.compensate();
                } catch (Saga.CompensationException ce) {
                    log.error("Compensation failed for " + orderId, ce);
                }
            }).run();
            throw e;   // 元の失敗をワークフローの結果として残す
        }
    }

    private static ActivityOptions paymentOptions() {
        return ActivityOptions.newBuilder()
            .setStartToCloseTimeout(Duration.ofSeconds(20))
            .setRetryOptions(RetryOptions.newBuilder()
                .setMaximumAttempts(5)
                .build())
            .build();
    }
}
```

コードで押さえる点は5つです。

1. **`addCompensation` はforward呼び出しの直前に登録します。** 呼び出しが成功してから登録すると、実際には実行されたのにタイムアウトで失敗応答を受け取った場合、補償が登録されないまま残ります。TemporalのSagaドキュメントの例も同じ理由で「Register compensation for Step 2 BEFORE execution」と注記しています。代わりに補償は「実行されていないかもしれない」前提で **no-op安全** に書きます（3.3節①）。
2. **`Saga.Options` の既定値を理解します。** `parallelCompensation` は既定 `false` で、補償は登録の **逆順** に1つずつ実行されます。`continueWithError` は既定 `false` で、順次補償のときにだけ意味があります。`true` にすると1つ失敗しても次の補償へ進みます。`parallelCompensation(true)` ならすべての補償が同時に走り、`continueWithError` は適用されず、失敗した例外を集めて `CompensationException` を投げます。
3. **キャンセルスコープを分離します。** ワークフローがキャンセルされるとルートキャンセルスコープがキャンセル済みになり、新しいActivityのスケジュールが `CanceledFailure` で拒否されます。`Workflow.newDetachedCancellationScope(() -> saga.compensate()).run()` で包むことで、ワークフローキャンセル後にも補償Activityが正常にスケジュールされます。`catch (TemporalFailure e)` で受ければ `ActivityFailure` と `CanceledFailure` をまとめて扱えます。
4. **識別子は `Workflow.randomUUID()` で作ります。** ワークフローコードは再生（replay）時に同じ値が出る決定的なコードでなければなりません。`UUID.randomUUID()` や `System.currentTimeMillis()` を使うと再生のたびに値が変わり履歴がずれます。ワークフローに許可されたAPI（`Workflow.randomUUID()`、`Workflow.currentTimeMillis()`、`Workflow.sleep()`）を使うか、外部呼び出し・乱数はActivityに出します。
5. **ログと再スロー。** 補償失敗は `log.error` に残し、元の例外を投げ直してワークフローが失敗した原因を保存します。Temporal UIのワークフロー履歴から、どの段階まで成功しどの補償が失敗したかをそのまま追えます。

```mermaid
flowchart TD
  S["placeOrder(orderId)"] --> A["在庫を予約<br/>補償を先に登録"]
  A --> B["決済を承認<br/>補償を先に登録"]
  B --> C["配送を作成<br/>補償を先に登録"]
  C --> OK["APPROVED"]
  A -->|"在庫なし · NonRetryable"| X["catch TemporalFailure"]
  B -->|"限度超過 · NonRetryable"| X
  C -->|"再試行後も失敗"| X
  X --> D["newDetached<br/>CancellationScope<br/>saga.compensate()"]
  D --> E["逆順補償<br/>配送取消 → 返金 → 在庫解放"]
  E --> F["元の例外をrethrow"]
```

### 5.4 WorkflowIdで重複開始を防ぐ

Temporalでは、名前空間内の `WorkflowId` ごとに **同時に実行中のワークフローが1つ** しか存在できません。注文IDをそのまま `WorkflowId` にすれば、同じ注文への重複リクエストが2つ目のSagaを始められません。ただし既定のポリシーを知っておく必要があります。

- **実行中のIDで開始** — 既定の `WorkflowIdConflictPolicy` は `FAIL` で、`WorkflowExecutionAlreadyStarted` を投げます。重複リクエストに既存のワークフローを返したいなら `UseExisting` を使います。
- **終了したIDで再開始** — 既定の `WorkflowIdReusePolicy` は `AllowDuplicate` です。つまり最初のSagaがすでに終わっていれば、同じ注文IDで2回目の実行が許されます。再送されたHTTPリクエストが終わった注文を再開始しないようにするには `REJECT_DUPLICATE` を明示します。このポリシーは保持期間（既定30日）内に残っている終了済み実行を基準に判定します。

```java
OrderSagaWorkflow workflow = workflowClient.newWorkflowStub(
    OrderSagaWorkflow.class,
    WorkflowOptions.newBuilder()
        .setTaskQueue("order-saga")
        .setWorkflowId("order-" + command.orderId())
        .setWorkflowIdReusePolicy(
            WorkflowIdReusePolicy.WORKFLOW_ID_REUSE_POLICY_REJECT_DUPLICATE)
        .setWorkflowIdConflictPolicy(
            WorkflowIdConflictPolicy.WORKFLOW_ID_CONFLICT_POLICY_USE_EXISTING)
        .build());

try {
    WorkflowClient.start(workflow::placeOrder, command);
} catch (WorkflowExecutionAlreadyStarted e) {
    // すでに開始済み — 409を返すか、既存の実行を調べて結果を返す
}
```

HTTP層の `Idempotency-Key` ヘッダとは役割が違います。HTTPの冪等キーは「同じリクエストの再送」をリクエスト単位でふるい落とし（[API冪等キー実務設計](/ja/posts/idempotency-key-design/)）、`WorkflowId` は「1つの注文に対するSagaインスタンス」を一意に保ちます。両方を置けば、クライアントの再送と内部の再発行のどちらにも強くなります。

### 5.5 運用で守ること

- **Task Queueの分離** — ワークフロータスクとActivityタスクを別のワーカープールに分ければ、外部APIが遅くなってもワークフローの進行（タイマー・補償判断）が詰まりません。`spring.temporal.workers` の `capacity` で同時ポーラ数を調整します。
- **ワークフローコードの変更とバージョン管理** — 実行中のワークフローの履歴は新しいコードで再生されます。段階を途中に差し込むと、既存履歴の再生途中でコマンドが変わります。`Workflow.getVersion`（パッチ）やバージョン別タスクキューで互換性を管理します。
- **ビジネス失敗はNonRetryableに** — 既定の再試行が無制限であることを忘れると、「在庫切れ」のようなビジネス失敗でActivityが永遠に再試行し、補償が始まりません。
- **補償失敗のモニタリング** — `CompensationException` や `COMPENSATION_PENDING` 状態のワークフロー数を指標にしてアラートを付けます。TemporalはMicrometerの `MeterRegistry` ビーンとOpenTelemetryを自動でつなぎます。
- **テスト** — `spring.temporal.test-server.enabled: true` でインメモリテストサーバを立ち上げ、補償が逆順に呼ばれるか、ビジネス失敗時に補償が1回ずつだけ実行されるかを単体テストで確かめます。

## 6. まとめ — 導入前のチェックリスト

- **境界を先に見る** — 単一DB・モジュラーモノリスの中ならローカルACIDトランザクションを保つ。サービスやストレージが本当に分かれたフローにだけSagaを使う。
- **2PCは既定値ではない** — コーディネータ障害・ロック占有・異種リソースのXA非対応・可用性の結合のため、KafkaやNoSQLが関わると2PCでは覆いにくい。
- **参加数で分ける** — 2〜3個の単純なイベントフローはChoreography + Outbox + 冪等コンシューマ + DLQ。4個以上・長期フロー・タイマー・補償順序の制御が必要ならOrchestration。オーケストレータを自前で作る前にTemporalのようなDurable Executionを検討する。
- **段階をピボット中心に並べる** — Compensatable → Pivot → Retriable。最も危険なビジネスルールをピボットに集め、ビジネス失敗（再試行不可）と技術失敗（再試行）を分ける。
- **補償の3原則** — 冪等で未実行にも安全、状態保存とメッセージ発行はOutboxで原子的に、補償自体の失敗は再試行・DLQ・アラートで扱う。
- **分離性の欠如を設計に書く** — Dirty Read・Lost Update・Non-repeatable Readの事例を先に書き、Semantic Lock（状態フラグ）・Commutative Updates・Reread Value（条件付きUPDATE）・再配置で対処する。
- **Temporal実務4点** — `addCompensation` はforward呼び出しの直前、補償は `newDetachedCancellationScope` の中で、識別子は `Workflow.randomUUID()`、`WorkflowId` には `REJECT_DUPLICATE`/`USE_EXISTING` を明示する。

Sagaは「分散トランザクションをただでくれるパターン」ではなく、**分離性を手放す代わりに可用性と結合の緩さを得る取引** です。何を失うか（中間状態の露出、補償コード、冪等性、観測）が分かれば、選択はずっと単純になります。ローカルトランザクションで足りるならそのままにして、本当にサービスの境界を越えるならピボットを決め、補償を冪等にし、オーケストレーションはTemporalに任せましょう。

あわせて読みたい記事: [Spring @Transactional 実務の落とし穴](/ja/posts/spring-transactional-pitfalls/)、[Transactional Outbox パターン実務設計](/ja/posts/transactional-outbox-pattern/)、[API冪等キー実務設計](/ja/posts/idempotency-key-design/)、[分散ロック実務設計](/ja/posts/distributed-lock-design/)、[Kafkaコンシューマの再試行とDLQ実務設計](/ja/posts/kafka-consumer-retry-dlq-design/)、[サーキットブレーカーとリトライの実務設計](/ja/posts/circuit-breaker-and-retry-design/)。
