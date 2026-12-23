---
layout: post
title: "Temporal と Durable Execution 実践設計 — 決定性、Saga 復旧、Worker Versioning、Spring Boot 4 まで"
summary: "Temporal Server v1.33・Java SDK 1.42 を基準に、決定性と Replay、Activity の再試行と Saga 補償、Worker Versioning とパッチング、Continue-As-New、Spring Boot 4 連携、リプレイテストまでを整理します。"
image: /img/og/temporal-durable-execution-spring-boot-design-ja.png
image_alt: "Temporal と Durable Execution 実践設計 — 決定性、Saga 復旧、Worker Versioning、Spring Boot 4 まで"
category: 開発
lang: ja
ref: temporal-durable-execution-spring-boot-design
permalink: /ja/posts/temporal-durable-execution-spring-boot-design/
---

<dl class="facts">
  <div><dt>サーバー</dt><dd class="long">v1.33.0</dd></div>
  <div><dt>Java SDK</dt><dd class="long">v1.42.0</dd></div>
  <div><dt>バージョニング</dt><dd class="long">PINNED</dd></div>
  <div><dt>スターター</dt><dd class="long">Boot 4</dd></div>
</dl>

Temporal は、Workflow のコードを普通の Java メソッドのように書かせながら、その実行過程を **Event History** という追記専用のログに記録し、障害のあとも続きから実行できるようにする Durable Execution プラットフォームです。要点は単純です。外部 API、DB、LLM のような非決定的な処理は **Activity** に追い出し、**Workflow** には何をどの順番で行うかだけを書きます。Worker が落ちると、別の Worker が Event History を最初から再実行（Replay）して状態を復元し、記録済みの地点の先から実際の処理を続けます。だからこそ、同じ入力に対して同じ Command を出すという **決定性** がこの仕組みの中心にあります。

2026 年 12 月時点の最新安定版は Temporal Server `v1.33.0`（2026-12-17）、Temporal Java SDK `v1.42.0`（2026-12-08）です。Worker Versioning は 2026 年 3 月 30 日に GA になり、Upgrade on Continue-As-New は同日に Public Preview に入りました。Java SDK 1.42 には Spring AI 連携モジュールを BOM から外す Breaking Change があり、`temporal-spring-boot-starter` は Spring Boot 2.x・3.x・4.x をすべてサポートします。

この記事では、本番投入の前に決めておくべき設計を六つの観点で扱います。

1. Durable Execution の仕組みと Temporal Server 1.33 / Java SDK 1.42 の変化
2. 決定性のルールと Replay の仕組み、`Workflow.getVersion()` によるパッチング
3. Activity のタイムアウト・再試行と Saga 補償パターン
4. Worker Versioning（GA）とデプロイ戦略、バージョニングの判断ガイド
5. 長時間実行 Workflow — Event History の上限、Continue-As-New、Signal/Update/Query、Upgrade on Continue-As-New
6. Spring Boot 4 連携、`WorkflowReplayer` テスト、運用チェックリスト

## 1. Durable Execution の原理と 2026 年 12 月のリリース状況

### 1.1 Event History を再実行して状態を復元する

Temporal は Workflow 実行の状態をほかのどこかに保存しません。Workflow コードのローカル変数が状態であり、その状態を生んだコマンドと結果が Event History に順番に積まれます。Worker が Workflow Task を受け取ると、SDK は Event History 全体を最初から再生してコードを再実行し、記録済みの Activity の結果・タイマー満了・Signal をそのまま注入してローカル変数を復元します。記録を最後まで追いついてから、ようやく新しいイベントに対応するコードを実行し、そこで生まれた Command をサーバーに返します。

Java SDK の Workflow コードは、Workflow 実行ごとに一つのグローバルロックで守られた単一スレッド上で動きます。そのため `synchronized` や `ConcurrentHashMap` のような同期なしに順序が保証されます。代わりに `Thread.sleep()` や `CompletableFuture` ではなく `Workflow.sleep()` と `Async.function()` を使い、現在時刻や乱数も `Workflow` が提供する API を使います。

```mermaid
flowchart TD
  C["クライアント<br/>Workflow を開始"] --> S["Temporal Server<br/>Event History に<br/>コマンドを記録"]
  S --> T["Task Queue"]
  T --> W["Worker<br/>Event History を Replay"]
  W -->|"新しい Command"| S
  W -->|"Activity Task"| A["Activity Worker<br/>HTTP · DB · LLM 呼び出し"]
  A -->|"結果 · 失敗 · 再試行"| S
  W -->|"完了"| R["最終結果"]
```

### 1.2 Temporal Server v1.33.0 — Visibility スキーマとレガシーの整理

v1.33.0 は 2026 年 12 月 17 日にリリースされました。アップグレード前に **Visibility スキーマを先に更新する** 必要があります。MySQL・PostgreSQL の Visibility スキーマは `v1.15`、Elasticsearch のマッピングは `v15` で、この更新が組み込み検索属性 `TemporalPriorityKey` と `TemporalFairnessKey` を追加します。

| 構成要素 | バージョン | 日付 | この記事でのポイント |
|---|---|---|---|
| Temporal Server | `v1.33.0` | 2026-12-17 | Visibility スキーマ v1.15・ES マッピング v15 を先に更新 |
| Temporal Server パッチ | `v1.32.4` | 2026-12-18 | 1.32 系の内部 Frontend HTTP TLS・Go/x-net のセキュリティ修正 |
| Temporal Java SDK | `v1.42.0` | 2026-12-08 | Spring AI を BOM から削除、Spring Boot が `ActivityClient`・`NexusClient` を自動構成 |
| Worker Versioning | GA | 2026-03-30 | Upgrade on Continue-As-New は Public Preview |
| `temporal-spring-boot-starter` | `1.42.0` | 2026-12-08 | Spring Boot 2.x・3.x・4.x をサポート |

v1.33 で運用に影響する変化は次のとおりです。

- **Visibility クエリ**: Datetime の位置に相対時刻を書けます。`NOW() - '1h30m'` のように書き、単位は大文字小文字を区別し `ns`・`us`（または `µs`）・`ms`・`s`・`m`・`h`・`d` を組み合わせられます。レガシーの Visibility クエリ変換器は削除されたので、`system.visibilityEnableUnifiedQueryConverter` の上書きは消します。`system.visibilityAllowList` の既定値も `false` になり、Elasticsearch でリストを保存する検索属性には `KeywordList` を使います。
- **レガシー Worker Versioning の整理**: 旧 Build ID Compatibility・Versioning Rules API は v1.33 まで opt-in で残りますが、v1.34 で削除される予定です。`deprecated_worker_versioning_poll` 指標で残っているレガシーポーラーを見つけ、準備ができたら `frontend.blockOldVersioningPollers` で拒否できます。
- **Poller オートスケーリングの既定値**: `matching.useSignalsV2ForPollerScaling` が `false` → `true`、`pollerScalingTaskAddToDispatchRatio` が `1.2` → `1.05`、`pollerScalingWaitTime` が `1s` → `5s`、`enablePollerScalingDecisionMetrics` が `false` → `true` に変わりました。自動登録は引き続き `frontend.pollerAutoscalingAutoEnroll` で opt-in です。
- **Classic matcher の削除**: `matching.useNewMatcher`・`matching.autoEnableV2`・`matching.syncMatchWaitDuration`・`matching.minTaskThrottlingBurstSize` の上書きは削除が必要で、公平性は `matching.enableFairness` で設定します。
- **Nexus**: Standalone Nexus Operation が Public Preview として開かれ（`nexusoperation.enableStandalone` は既定で有効）、Workflow がスケジュールした Nexus Operation を CHASM バックエンドで動かすと同時実行上限が 30 から 2,000 に上がります（`nexusoperation.enableChasmWorkflowOperations` と Namespace ごとのロールアウト割合で opt-in）。
- **その他**: 内部 Frontend HTTP ポートが internode TLS の設定に従うようになりました（同じ修正が v1.32.4 にもバックポート）。PostgreSQL の Unix ソケットで `connectAddr: '@'` を使う場合は `connectAttributes.host` にソケットディレクトリを書きます。次の 1.34 から `temporalio/admin-tools` イメージの CLI は dev サーバーなしでビルドされ、`temporal server start-dev` は動かなくなります。

### 1.3 Java SDK v1.42.0 — アップグレード前に確認する Breaking Change

Java SDK `v1.42.0` は 2026 年 12 月 8 日にリリースされました。目立つのは Spring AI モジュールの分離とインターセプターのシグネチャ変更です。

- **Spring AI 連携の分離**: `io.temporal:temporal-spring-ai` は 1.41.0・1.41.1 の relocation POM を経て 1.42.0 の SDK BOM から削除されました。独立モジュール `io.temporal:spring-ai` をバージョン明示で宣言する必要があります。この独立版は Java 17 以上、Spring AI 2、Spring Boot 4.2 以上、Temporal Java SDK 1.40.0 以上を要求します。Spring AI 1 / Spring Boot 3 のアプリケーションは移行まで `io.temporal:temporal-spring-ai:1.40.x` を固定します。旧モジュールで作られた Spring AI Workflow History は新モジュールと replay 互換ではないため、既存の実行を終わらせるか、別の Worker Deployment Version に分けます。
- **`WorkflowOutboundCallsInterceptor` のシグネチャ変更**: `getVersion(..., GetVersionOptions)`、`upsertTypedSearchAttributes(..., UpsertSearchAttributesOptions)`、`upsertMemo(Map, UpsertMemoOptions)` のメソッドが追加されました。直接実装しているクラスは新メソッドの追加が必要で、`WorkflowOutboundCallsInterceptorBase` を継承すると安全です。
- **実験的 `@TemporalOperation` ハンドラー**: 受け取る引数が `(TemporalNexusClient, input)` だけになりました。`TemporalOperationStartContext` と `TemporalOperationCancelContext` は削除され、リクエスト ID やキャンセルトークンは `Nexus.getOperationContext().getInfo()` から読みます。
- **Prometheus RPC 指標**: `worker_commands` ラベルが加わってシリーズの同一性が変わります。ラベルセットを厳密に固定したクエリやアラートは見直しが必要です。
- **追加されたもの**: Spring Boot が root・non-root Namespace 用の `ActivityClient` を自動構成し、root と設定済みの non-root Namespace ごとに `NexusClient` のシングルトン Bean（Namespace 別 DataConverter と `TemporalOptionsCustomizer<NexusClientOptions.Builder>` を含む）を提供します。root クライアントには `NexusClientInterceptor` Bean が自動登録されます。実験的 Event Groups（`Workflow.newEventGroup`、`EventGroup.run`、`addEventGroups`）も入りました。
- **依存関係**: gRPC Java が 1.76.0 → 1.86.0 に上がりました。同梱の BoringSSL は TLS 1.3 でハイブリッド耐量子鍵交換 `X25519MLKEM768` を優先しますが、耐量子証明書認証を追加したわけではありません。Cloud API バインディングは v0.27.0 です。
- **修正**: 内部 worker-command ワーカーの指標は既定で除外され（`TEMPORAL_ENABLE_WORKER_COMMAND_METRICS=true` で含める）、クライアント要求指標には常に `update_name` タグが付いて Prometheus のタグ衝突が解消され、Spring Boot の `TemporalOptionsCustomizer` Bean は注入リストと同じ順序（`Ordered`・`@Order`）で適用されます。

{: .note}
Spring Boot 4 サポートは 1.42 で新しく入ったのではなく、2026 年 3 月 26 日の PR #2787 で入りました。Spring 4 で変わった metrics・tracing 自動構成クラス名を直した程度で、コード変更はありませんでした。1.42 時点で Boot 2.x・3.x・4.x をすべてサポートします。

## 2. 決定性と Replay — ルール、違反時の症状、パッチング

### 2.1 Replay が状態を復元する仕組み

Workflow Task が Worker に届くと、SDK は Event History 全体を最初から再生します。そのときコードが出す Command が、記録されたイベントと順番まで一致しなければなりません。違えば `NonDeterministicError` になり、Workflow Task は失敗して再試行されます。コードを変えていないのに非決定性エラーが出る代表例は、Workflow の中で `System.currentTimeMillis()` や `new Random()` を読んだり、`HashMap` の走査順に依存したりするケースです。同じ入力でも実行のたびに Command の順序が変わり得るからです。

```mermaid
flowchart TD
  A["Workflow Task 到着<br/>Event History 全体"] --> B["最初からコードを再実行<br/>記録済みの結果で状態を復元"]
  B --> C{"生成した Command と<br/>記録済み Event が<br/>順番どおり一致するか"}
  C -->|"一致"| D["最新 Event まで再生して<br/>新しいコードを実行"]
  C -->|"不一致"| E["NonDeterministicError<br/>Workflow Task 失敗 · 再試行"]
```

決定性のルールは「同じ入力に同じ Workflow API 呼び出しを同じ順番で」です。非決定的な Java API は次のように置き換えます。

| 用途 | 使ってはいけないもの | Workflow API |
|---|---|---|
| 現在時刻 | `System.currentTimeMillis()`、`Instant.now()` | `Workflow.currentTimeMillis()`、`Workflow.now()` |
| 乱数 | `new Random()`、`Math.random()` | `Workflow.newRandom()` |
| UUID | `UUID.randomUUID()` | `Workflow.randomUUID()` |
| 待機 | `Thread.sleep()` | `Workflow.sleep(Duration)` |
| 非同期 | `CompletableFuture`、自作スレッド | `Async.function()`、`Promise` |
| 外部呼び出し | HTTP、DB、LLM 呼び出し | Activity |
| ログ | `System.out` | `Workflow.getLogger(...)` |
| コレクション走査 | `HashMap`・`HashSet` の順序に依存 | `LinkedHashMap`、`TreeMap`、リスト |

`Workflow.randomUUID()` は replay では同じ値を再現しますが、Workflow Reset の地点より後に呼ばれたものは新しい値になる、と 1.42 の Javadoc に明記されています。ログ文言の変更や、`Workflow.getInfo()` のように Command を生まない API の追加・削除は安全です。逆に、次の API は Command を生むため、バージョニングなしで順序を変えたり追加・削除したりすると非決定性を招きます。

- Timer の開始とキャンセル
- Activity のスケジュールとキャンセル（Local Activity を含む）
- Child Workflow の開始とキャンセル
- 外部 Workflow への Signal 送信とキャンセル
- Nexus Operation のスケジュールとキャンセル
- Workflow の終了（完了、失敗、キャンセル、Continue-As-New）
- `Workflow.getVersion()` のようなパッチング呼び出し
- Search Attribute・Memo のアップサート
- `SideEffect` と `MutableSideEffect`

| 変更 | 安全か | 補足 |
|---|---|---|
| Activity の引数、タイムアウト、RetryPolicy | 可 | 完了済み・予約済みの Activity には遡及せず、新しいスケジュールにだけ適用 |
| Activity Type・ID | 不可 | 新しい Activity とみなされ Command がずれる |
| Timer の期間 | 可 | 0 への変更は SDK によって安全でないためパッチング推奨 |
| 外部 Workflow へ送る Signal の引数 | 可 | |
| Command を生まない API の追加・削除 | 可 | 例: `Workflow.getInfo()` |
| Command の順序変更・追加・削除 | 不可 | パッチングまたは Worker Versioning が必要 |

### 2.2 パッチング — `Workflow.getVersion()` の 3 段階

デプロイでコードを変える必要があるのに、まだ終わっていない実行がある場合は、新旧の経路を `Workflow.getVersion()` で分けます。

```java
// ステップ 1: 新しい経路と既存の経路を両方残します。
int version = Workflow.getVersion("fraud-check-added", Workflow.DEFAULT_VERSION, 1);
if (version >= 1) {
    activities.checkFraud(order);
}
activities.processPayment(order);
```

初回実行の Workflow にはマーカーがないので `maxSupported` の `1` が選ばれ、Event History にマーカーが記録されます。以後の replay ではマーカーがあれば記録済みの値が返り、マーカーのない既存 History は `Workflow.DEFAULT_VERSION`（`-1`）を受け取って旧経路を通ります。

古い実行がすべて終わって保持期間が過ぎたら、旧分岐を消して `minSupported` を上げます。マーカーに当たったら失敗するよう最低バージョンを残す段階です。

```java
// ステップ 2: 旧経路を削除し、minSupported を 1 に上げます。
Workflow.getVersion("fraud-check-added", 1, 1);
activities.checkFraud(order);
activities.processPayment(order);
```

マーカーを記録した実行まで消えたら、`getVersion` 呼び出し自体を消します（ステップ 3）。この順番を守れば、デプロイ中のワークフローがどの Worker で実行されても History とコードが一致します。Temporal に不慣れなうちは、パッチングは Worker Versioning を使えないときの次善策と位置づけるのがよいでしょう。

パッチが残っている実行を探すには `TemporalChangeVersion` 検索属性を使います。Java SDK 1.30.0 から `WorkflowImplementationOptions.setEnableUpsertVersionSearchAttributes(true)` で、`getVersion` 呼び出しごとに `"<Change ID>-<Version>"` 項目が自動でアップサートされます。一度有効にすると、このオプションを知らない SDK バージョンには戻せません。自動アップサートを使わない場合は `Workflow.upsertTypedSearchAttributes(...)` で自分で記録します。

```bash
temporal workflow list --query \
  'TemporalChangeVersion = "fraud-check-added-1" AND ExecutionStatus = "Running"'
```

{: .note}
Java SDK にはまだ実験的ですが `WorkerOptions.Builder.setPreferredVersionProvider` もあります。ライブ実行で新しい `getVersion` 分岐をまだ有効にしないかを選べ、replay は History に従います。`null` を返すと `maxSupported` が選ばれ、範囲外の値を返すと Workflow Task が失敗するので、`VersionPreference.of(version).clampToSupportedRange()` を使い、Workflow スレッド上で動くコードなので軽く保ちます。

## 3. Activity のタイムアウト・再試行と Saga 補償

### 3.1 Activity のタイムアウト 4 種

Activity に設定できるタイムアウトは四つあり、測る区間と再試行時の挙動が異なります。

| オプション | 測る区間 | 再試行時 | 用途 |
|---|---|---|---|
| `ScheduleToCloseTimeout` | スケジュールから最終完了まで、すべての試行とバックオフを含む | 予算を使い切ると `ActivityTaskTimedOut` | 業務上のデッドライン |
| `StartToCloseTimeout` | Worker が 1 回の試行を始めた瞬間から完了まで | 試行ごとに適用 | Activity 1 回の最大実行時間 |
| `ScheduleToStartTimeout` | スケジュールから Worker が取り出すまで | 設計上、再試行しない | キューの滞留検知、早い失敗 |
| `HeartbeatTimeout` | 最後の heartbeat から次の heartbeat または完了まで | 再試行を起こす | 長時間処理の生存確認、キャンセル伝達 |

`StartToCloseTimeout` と `ScheduleToCloseTimeout` のどちらかは必ず設定します。どちらもないと Activity をスケジュールできません。`ScheduleToStartTimeout` は Worker がいない・忙しいときにキューで待った時間を測るもので、満了しても再試行しません。Heartbeat は `Activity.getExecutionContext().heartbeat(details)` で送り、再試行された試行は `getHeartbeatDetails(...)` で直前の進捗を引き継げます。キャンセルも Heartbeat に乗って Activity に届くため、Heartbeat を送らない Activity はキャンセルに素早く反応できません。

```java
private final PaymentActivities payments = Workflow.newActivityStub(
    PaymentActivities.class,
    ActivityOptions.newBuilder()
        .setStartToCloseTimeout(Duration.ofSeconds(30))
        .setScheduleToCloseTimeout(Duration.ofMinutes(10))
        .setScheduleToStartTimeout(Duration.ofSeconds(30))
        .setHeartbeatTimeout(Duration.ofSeconds(15))
        .setRetryOptions(RetryOptions.newBuilder()
            .setInitialInterval(Duration.ofSeconds(1))
            .setBackoffCoefficient(2.0)
            .setMaximumInterval(Duration.ofSeconds(30))
            .setMaximumAttempts(5)
            .setDoNotRetry("INVALID_CARD")
            .build())
        .build());
```

### 3.2 再試行の既定値とデッドライン予算

Activity は RetryPolicy を指定しなくても既定のポリシーで再試行されます。既定値は指数バックオフ（係数 2.0）、初期間隔 1 秒、最大間隔 100 秒、最大試行 0（無制限）、再試行しないエラー種別なしです。Workflow 実行そのものは既定では再試行しません。Workflow Task は Workflow Execution Timeout（既定は無制限）まで最大 10 分間隔の指数バックオフで再試行されます。同じ入力で何度実行してもよい Activity は再試行が安全ですが、外部決済やメール送信のように一度成功しているかもしれない処理は、再試行を付ける前に必ず冪等にします（[API 冪等キー実践設計](/ja/posts/idempotency-key-design/) 参照）。

- **再試行しないエラー**: `RetryOptions.Builder.setDoNotRetry("ERROR_TYPE")` で種別を指定するか、Activity の中で `ApplicationFailure.newNonRetryableFailure(message, type)` を投げます。カード拒否のように再試行しても無駄なエラーで再試行予算を使い切らないようにします。
- **次回再試行までの遅延を指定**: `ApplicationFailure.newFailureWithCauseAndDelay(message, type, cause, delay)` は RetryPolicy が計算した間隔を上書きします。`Activity.getExecutionContext().getInfo().getAttempt()` で試行回数を読み、試行ごとに遅延を変えられます。
- **予算の計算**: 最悪の遅延は `最大試行 × StartToCloseTimeout + バックオフ合計` です。5 回 × 30 秒 + (1+2+4+8) 秒 = 165 秒なので、`ScheduleToCloseTimeout` を 10 分にすれば余裕があります。逆にこの合計が `ScheduleToCloseTimeout` や上位のデッドラインを超えると、再試行の途中で Activity が最終タイムアウトし、Workflow が失敗します。
- **キューの滞留**: `ScheduleToStartTimeout` は Worker 不足やポーラーの詰まりを早くあぶり出します。HTTP・DB のタイムアウト予算と合わせて見るには [タイムアウトとコネクションプールの実践設計](/ja/posts/timeout-and-connection-pool-design/) を、再試行の嵐を防ぐサーキットブレーカーとバックオフは [サーキットブレーカーと再試行の実践設計](/ja/posts/circuit-breaker-and-retry-design/) を参照してください。

### 3.3 Saga 補償 — `io.temporal.workflow.Saga`

複数段階の業務で途中が失敗したら、それまでの処理を戻す必要があります。Temporal の `Saga` は、この補償動作を登録しておき、失敗時に逆順で実行する Workflow コードのヘルパーです。サーバーに「SAGA」という機能があるわけではなく、補償呼び出しも Activity として Event History に記録され、それぞれの RetryPolicy で再試行されます。だから補償 Activity も冪等である必要があり、補償対象を実際に実行したかが不確かな場合（タイムアウトのあと成功していたかもしれない場合）にも耐えられるようにします。

```java
public class OrderSagaWorkflowImpl implements OrderSagaWorkflow {
    private final OrderActivities activities = Workflow.newActivityStub(
        OrderActivities.class,
        ActivityOptions.newBuilder()
            .setStartToCloseTimeout(Duration.ofSeconds(30))
            .setRetryOptions(RetryOptions.newBuilder()
                .setInitialInterval(Duration.ofSeconds(1))
                .setMaximumAttempts(3)
                .setDoNotRetry("COMPENSATION_NOT_NEEDED")
                .build())
            .build());

    @Override
    public String placeOrder(Order order) {
        Saga saga = new Saga(new Saga.Options.Builder()
            .setParallelCompensation(true)
            .setContinueWithError(true)
            .build());
        try {
            String reservationId = Workflow.randomUUID().toString();
            saga.addCompensation(activities::releaseStock, reservationId, order);
            activities.reserveStock(reservationId, order);

            String paymentId = Workflow.randomUUID().toString();
            saga.addCompensation(activities::voidPayment, paymentId, order);
            activities.authorizePayment(paymentId, order);

            activities.ship(order);
            return "placed";
        } catch (ActivityFailure e) {
            Workflow.newDetachedCancellationScope(() -> saga.compensate()).run();
            throw e;
        }
    }
}
```

補償の登録は実際の呼び出しの **直前** に行います。呼び出しがタイムアウトで失敗してもサーバー側ではすでに成功していることがあり、呼び出しのあとに登録するとそのケースを補償できません。逆に先に登録しておくと、まだ実行していない段階まで補償が呼ばれることがあるので、補償 Activity は「消す対象がなければ成功で終わる」ように寛容に作ります。`catch` で `Workflow.newDetachedCancellationScope(...)` に包むのは、Workflow 自体がキャンセルされても補償が途切れないようにするためです。

| オプション | 既定値 | 挙動 |
|---|---|---|
| `parallelCompensation` | `false` | 順次補償は登録の逆順に実行。`true` ならすべて並行に実行し、失敗は `CompensationException` に抑制例外として集約 |
| `continueWithError` | `false` | 順次補償で 1 つが失敗しても次へ進むか。`true` のときだけ意味があり、並行補償は常にすべて実行 |

補償が終わったら、元の例外（`ActivityFailure`）を投げ直して Workflow を失敗させる必要があります。そうして呼び出し元が失敗を知ります。その失敗を受けて別途記録したり通知を送ったりするのは Workflow の外側の仕事です。Saga パターン自体の設計や別のアプローチ（Outbox・補償の代わりに再試行）は [Saga パターンの実践設計](/ja/posts/saga-pattern-distributed-transaction-design/) と [Transactional Outbox パターン](/ja/posts/transactional-outbox-pattern/) で詳しく扱っています。メッセージキューによる再試行・DLQ との違いは [Kafka コンシューマー再試行と DLQ の実践設計](/ja/posts/kafka-consumer-retry-dlq-design/) と比べてみてください。

## 4. Worker Versioning（GA）とバージョニングの判断ガイド

### 4.1 なぜデプロイのバージョンを分けるのか

パッチングはコードの中で分岐を管理する方法です。一方 Worker Versioning は **デプロイ自体をバージョン単位に分け**、古い Workflow は古い Worker で、新しい Workflow は新しい Worker で実行します。Temporal のドキュメントは「バージョン付きの Worker デプロイを運用できるなら、パッチングより Worker Versioning を既定の推奨とする」と書いています。Worker Versioning は 2026 年 3 月 30 日に GA になり、旧来の実験的な Build ID Compatibility・Versioning Rules API は v1.33 まで opt-in で残り、v1.34 で削除される予定です。

### 4.2 Deployment・Version・Ramping と PINNED / AUTO_UPGRADE

| 用語 | 意味 |
|---|---|
| Worker Deployment | サービス・デプロイの単位。名前（`deployment-name`）でバージョンをまとめる |
| Worker Deployment Version | Deployment 名 + Build ID。同じビルドの Worker 群 |
| Current Version | 新しい Workflow と Auto-Upgrade Workflow が既定で行くバージョン |
| Ramping Version | 新しい Workflow の `0〜100%` を送るバージョン。残りは Current へ |
| Target Version | 各 Workflow が次に移るバージョン（Current または Ramping）。Workflow ID で決まる |
| `PINNED` | 開始した Worker Deployment Version に完了まで固定。パッチング不要。rainbow デプロイと併用 |
| `AUTO_UPGRADE` | 新しいバージョンが Current・Ramping になると Workflow Task の境界で自動移動。replay-safe をパッチングで維持する必要あり |

バージョニングを有効にするには、Worker にバージョンを付け、Workflow Type ごとに挙動を宣言します。

```java
WorkerOptions options = WorkerOptions.newBuilder()
    .setDeploymentOptions(WorkerDeploymentOptions.newBuilder()
        .setVersion(new WorkerDeploymentVersion("orders-worker", System.getenv("BUILD_ID")))
        .setUseVersioning(true)
        .build())
    .build();

Worker worker = factory.newWorker("orders-tq", options);
worker.registerWorkflowImplementationTypes(OrderEntityWorkflowImpl.class);
```

```java
public class OrderEntityWorkflowImpl implements OrderEntityWorkflow {
    @Override
    @WorkflowVersioningBehavior(VersioningBehavior.PINNED)
    public String run(OrderEntityInput input) { /* ... */ }
}
```

`@WorkflowVersioningBehavior` はインターフェースではなく **実装メソッド** に付けます。すべての Workflow にまとめて適用するには `WorkerOptions.Builder.setDefaultVersioningBehavior(...)` を使います。Workflow に挙動を宣言したのに Worker がバージョニングを有効にしていない場合、サーバーは Workflow Task を失敗させずに拒否して再試行させます。ロールアウトは CLI で行います。

```bash
temporal worker deployment describe --name "orders-worker"

# 新しいビルドを 5% だけ流します。
temporal worker deployment set-ramping-version \
  --deployment-name "orders-worker" --build-id "$BUILD_ID" --percentage 5

# 問題なければ Current に昇格します。
temporal worker deployment set-current-version \
  --deployment-name "orders-worker" --build-id "$BUILD_ID"

# PINNED Workflow を 1 件だけ修正ビルドへ移します。
temporal workflow update-options --workflow-id "$WF_ID" \
  --versioning-override-behavior pinned \
  --versioning-override-deployment-name "orders-worker" \
  --versioning-override-build-id "$FIXED_BUILD_ID"
```

`update-options` には `--query` も付けられ、たとえば `TemporalWorkerDeploymentVersion='orders-worker:1.42.0'` の実行だけを選んで移せます。バグのあるビルドから Reset と移動を一度に行うには `temporal workflow reset with-workflow-update-options` があります。逆に、PINNED で長く抱え込まれた Workflow を AUTO_UPGRADE に変えるには `--versioning-override-behavior auto_upgrade` を付けます。このとき Workflow は Target Version へ移るので、移り先のコードがパッチ済みである必要があります。

```mermaid
flowchart TD
  A["新しいビルドをデプロイ<br/>Build ID = 1.43"] --> B["Ramping 5%<br/>新規 Workflow のみ 5%"]
  B --> C{"エラー率・遅延は正常か"}
  C -->|"いいえ"| D["Ramping 解除<br/>以前のビルドへ即時戻し"]
  C -->|"はい"| E["Current に昇格<br/>AUTO_UPGRADE は新ビルドへ移動"]
  E --> F["旧ビルド Worker を維持<br/>PINNED Workflow 完了まで"]
  F --> G["Drain 完了後に<br/>旧ビルドを終了"]
```

### 4.3 どのバージョニング挙動を選ぶか

ドキュメントの判断ガイドは Workflow の寿命と Continue-As-New の有無で分かれます。

| Workflow の寿命 | Continue-As-New | 推奨挙動 | パッチング |
|---|---|---|---|
| 短い（次のデプロイ前に完了） | 無関係 | `PINNED` | 不要 |
| 中（複数のデプロイにまたがる） | なし | `AUTO_UPGRADE` | 必要 |
| 長い（週〜年） | あり | `PINNED` + Upgrade on Continue-As-New | 不要 |
| 長い（週〜年） | なし | `AUTO_UPGRADE` + パッチング | 必要 |

運用でぶつかる制約を先に知っておきましょう。

- **ローリングデプロイと非互換**: Worker Versioning はしばらく二つ以上のバージョンが同時にポーリングしている必要があります。ポッドを順番に置き換えるローリングデプロイはその条件を満たしません。ブルーグリーンは二つのバージョン、PINNED を使う rainbow デプロイは二つ以上のバージョンを同時に立ち上げます。旧バージョンの Worker は、PINNED Workflow がすべて終わって drain するまで下ろしません。Worker 終了時のリソース整理は [Graceful Shutdown の実践設計](/ja/posts/graceful-shutdown-design/) と合わせて読むとよいでしょう。
- **キューブロッキング**: Ramping 中に Current か Ramping の片方が落ちたり容量不足になったりすると、もう一方のバージョンへ行くべき新規 Workflow・AUTO_UPGRADE Workflow が Task Queue で詰まることがあります。両方のバージョンに余裕を持たせます。
- **PINNED の落とし穴**: PINNED Workflow が数か月生き続けると、旧ビルドの drain が終わりません。長く生きる Workflow は Continue-As-New の境界でアップグレードするパターン（5.4 節）をあわせて設計します。
- **子 Workflow**: AUTO_UPGRADE の親が作った Child Workflow は、別指定がなければ AUTO_UPGRADE です。
- **既定の挙動**: 導入初期は全 Workflow Type にアノテーションを付けるまで `DefaultVersioningBehavior` を AUTO_UPGRADE にしておくことが多く、付け終わったら既定値を外して Type ごとに明示します。
- **上限**: Worker Deployment・バージョン・Task Queue の数にはサーバー側の上限があるので、有効にする前にドキュメントを確認します。

## 5. 長時間実行 Workflow — Continue-As-New、Signal/Update/Query、Upgrade on Continue-As-New

### 5.1 Event History の上限と Replay コスト

Workflow 実行時間そのものに上限はありません。代わりに Event History が膨らみ続けます。Temporal は 10,240 イベントを超えると警告をログに出し、次の場合に Workflow 実行を終了させます。

- イベントが 51,200 を超えたとき
- Update が 2,000 を超えたとき
- Signal が 10,000 を超えたとき

上限に近づくと replay する量が増え、Worker が Workflow Task を処理する時間も長くなります。スティッキーキャッシュから追い出されたり Worker が再起動したりすると、長い History を最初から再生し直します。ですから長く生きる Workflow は、状態を整理しながら新しい History に乗り換える設計が必要です。

### 5.2 Continue-As-New — チェックポイントと新しい Run

Continue-As-New は現在の Run を成功で閉じ、同じ Workflow ID・新しい Run ID・空の Event History を持つ新しい Run を始めます。現在の状態は Workflow の入力として渡します。入力オブジェクトに `Optional<State>` フィールドを置き、最初の呼び出し元は `Optional.empty()`、Continue-As-New で渡す側は `Optional.of(state)` を入れる形が一般的です。

```java
public class OrderEntityWorkflowImpl implements OrderEntityWorkflow {
    private final Deque<String> inbox = new ArrayDeque<>();
    private OrderState state = OrderState.initial();
    private boolean testContinueAsNew;

    @Override
    public String run(OrderEntityInput input) {
        input.state().ifPresent(s -> state = s);
        testContinueAsNew = input.testContinueAsNew();
        while (true) {
            Workflow.await(() -> !inbox.isEmpty() || shouldContinueAsNew());
            while (!inbox.isEmpty()) {
                state = apply(state, inbox.removeFirst());
            }
            if (shouldContinueAsNew()) {
                Workflow.continueAsNew(new OrderEntityInput(Optional.of(state), testContinueAsNew));
            }
        }
    }

    private boolean shouldContinueAsNew() {
        if (Workflow.getInfo().isContinueAsNewSuggested()) {
            return true;
        }
        // テスト専用の近道です。本番ではサーバーの知らせを信頼します。
        return testContinueAsNew && Workflow.getInfo().getHistoryLength() > 2_000;
    }

    @SignalMethod
    public void submit(String command) {
        inbox.addLast(command);
    }
}
```

`Workflow.getInfo().isContinueAsNewSuggested()` が、サーバーが知らせる Continue-As-New の時期です。実験的 API の `getSuggestContinueAsNewReasons()` で理由（イベント数、History サイズなど）を見られます。Signal・Update ハンドラーの **中で** `continueAsNew` を呼ばず、メインの Workflow ループに戻ってハンドラーを処理してから呼びます。未処理の Signal は新しい Run に引き継がれず、Update の完了（`WorkflowExecutionUpdateCompleted`）が失われるおそれがあるからです。Update を Continue-As-New をまたいでちょうど一度処理するには、`Workflow.getCurrentUpdateInfo()` の Update ID で重複を除きます。テストでは `testContinueAsNew` のようなフラグで History 長のしきい値を下げ、素早く検証します。周期的に回る長時間実行 Workflow の設計は [分散スケジューラーの実践設計](/ja/posts/distributed-scheduler-design/) とあわせてどうぞ。

### 5.3 Signal・Query・Update

Workflow と外部がやり取りする方法は三つです。

| 方式 | 向き | 戻り値 | Event History | 特徴 |
|---|---|---|---|---|
| Signal | 非同期・片方向 | なし | `WorkflowExecutionSignaled` | 再送と順序は送る側の責任。10,000 の上限 |
| Query | 同期読み取り | 値 | 記録なし | 状態変更禁止。閉じた Workflow にも可 |
| Update | 同期の要求・応答 | 値または例外 | `UpdateAccepted`・`UpdateCompleted` | validator で記録前に拒否可。2,000 の上限 |

```java
@UpdateMethod
public int addItem(AddItemCommand command) {
    state = state.withItem(command.itemId());
    return state.items().size();
}

@UpdateValidatorMethod(updateName = "addItem")
public void validateAddItem(AddItemCommand command) {
    if (state.items().contains(command.itemId())) {
        throw new IllegalArgumentException("duplicate item: " + command.itemId());
    }
}

@QueryMethod
public OrderStatus status() {
    return state.status();
}
```

Update validator は同じ引数を受け取り、`void` を返し、状態を変えられません。validator が例外を投げると、Update は History に `WorkflowExecutionUpdateAccepted` を残す前に拒否されます。Update ハンドラーで `ApplicationFailure` を投げると Update は失敗で終わり、それ以外の例外は Workflow Task を失敗させて再試行されます。ハンドラーはブロッキングしてもよく、Activity 呼び出しや `Workflow.sleep()` も使えます。Update はある Workflow から別の Workflow へ直接送れず、別の Workflow へ送るには Activity からクライアントを通じて送ります。クライアントは型付きスタブの `@UpdateMethod` を呼んで完了まで待つか、`client.startUpdate(...)` で受理までだけ待って結果を後から `WorkflowUpdateHandle` で受け取ります。

### 5.4 Upgrade on Continue-As-New — 境界で新しいバージョンへ

PINNED Workflow はもともと Continue-As-New をしても開始したバージョンに留まります。Public Preview 機能の Upgrade on Continue-As-New は、この境界で新しいバージョンへ乗り換えられるようにします。各 Run は依然として一つのバージョンに固定されパッチングは不要で、サーバーが Target Version の変化を知らせてくると、Workflow は Continue-As-New のときに新しい Run の最初の挙動を AUTO_UPGRADE に指定します。

```java
if (Workflow.getInfo().isContinueAsNewSuggested()
        || Workflow.getInfo().isTargetWorkerDeploymentVersionChanged()) {
    ContinueAsNewOptions options = ContinueAsNewOptions.newBuilder()
        .setInitialVersioningBehavior(InitialVersioningBehavior.AUTO_UPGRADE)
        .build();
    Workflow.newContinueAsNewStub(OrderEntityWorkflow.class, options)
        .run(new OrderEntityInput(Optional.of(state), testContinueAsNew));
    throw new IllegalStateException("unreachable");
}
```

`isTargetWorkerDeploymentVersionChanged()` は Java SDK 1.34.0（PR #2811）で入った実験的 API で、`InitialVersioningBehavior.AUTO_UPGRADE` は `io.temporal.common` パッケージにあります。新しい Run の最初の Workflow Task だけが AUTO_UPGRADE で始まり、その後は Workflow Type に付いた PINNED 挙動を再びたどります。つまり境界ごとに一度だけ新しいバージョンへ渡ります。

```mermaid
sequenceDiagram
  participant C as クライアント
  participant S as Temporal Server
  participant W1 as Worker v1 PINNED
  participant W2 as Worker v2
  C->>S: startWorkflow(OrderEntity)
  S->>W1: Workflow Task run 1
  W1-->>S: コマンドと待機状態
  Note over S: Current Version を v2 へ昇格
  S->>W1: 次の Workflow Task
  W1->>W1: isTargetWorkerDeploymentVersionChanged = true
  W1->>S: ContinueAsNew + AUTO_UPGRADE で状態を渡す
  S->>W2: 新 Run の最初の Workflow Task
  W2-->>S: v2 のコードで続行
```

制約もはっきりしています。Target Version の変化は Workflow が次の Workflow Task を実行するときにしか更新されないので、眠っている Workflow は Signal で起こして確認します。タイマーで忙しくポーリングせず、Update 受理・Activity 開始・Child Workflow 開始のような自然な境界で確認します。また、前のバージョンが渡した入力を新しいバージョンのコードが受け取れる必要があり、入力オブジェクトの互換性は自分で保ちます。非互換なら新しい Run の最初の Workflow Task で失敗します。AUTO_UPGRADE Workflow には意味がないので PINNED にだけ使います。

## 6. Spring Boot 4 連携、リプレイテスト、運用チェックリスト

### 6.1 依存関係と設定

`temporal-spring-boot-starter` は Spring Boot 2.x・3.x・4.x をサポートします。Spring Boot 4 では web スターター名が `spring-boot-starter-webmvc` に変わりました。

```gradle
dependencies {
    implementation 'org.springframework.boot:spring-boot-starter-webmvc'
    implementation 'io.temporal:temporal-spring-boot-starter:1.42.0'
    testImplementation 'io.temporal:temporal-testing:1.42.0'
}
```

Spring AI エージェントを Temporal Workflow で包む場合は、1.42 から `io.temporal:spring-ai` を別に宣言します。このモジュールは SDK とバージョンが独立しており、Spring AI 2.1 以上、Spring Boot 4.2 以上、Java 17 以上が必要です。Spring AI 1 / Spring Boot 3 なら `io.temporal:temporal-spring-ai:1.40.x` を固定します。Spring AI 自体の構成とツール呼び出しは [Spring AI ガイド](/ja/posts/spring-ai-guide/) と [MCP 2026 ステートレス転送と Spring AI セキュリティ設計](/ja/posts/mcp-2026-stateless-spring-ai-security-design/) でさらに扱っています。

```yaml
spring:
  temporal:
    connection:
      target: localhost:7233
    namespace: default
    start-workers: true
    workers-auto-discovery:
      workflow-packages:
        - com.example.orders.temporal
    workers:
      - task-queue: orders-tq
        name: orders-worker
    workflow-cache:
      max-instances: 1000
      max-threads: 8
```

Workflow・Activity の実装は Bean として登録しアノテーションを付けると自動検出されます。`@WorkflowImpl(taskQueues = "orders-tq")` と `@ActivityImpl(taskQueues = "orders-tq")` の `taskQueues` は Task Queue 名（名前を付けない Worker は Task Queue 名が名前になります）を受け取り、`workers` 属性で Worker 名を指定することもできます。Activity の実装クラスは `@Component` で Bean にします。

```java
@Component
@ActivityImpl(taskQueues = "orders-tq")
public class OrderActivitiesImpl implements OrderActivities {
    @Override
    public void reserveStock(String reservationId, Order order) { /* ... */ }
}

@WorkflowImpl(taskQueues = "orders-tq")
public class OrderEntityWorkflowImpl implements OrderEntityWorkflow {
    @Override
    @WorkflowVersioningBehavior(VersioningBehavior.PINNED)
    public String run(OrderEntityInput input) { /* ... */ }
}
```

Spring Boot で Worker Versioning を有効にするには、Worker 設定に `deployment-properties` を付けます。

```yaml
    workers:
      - task-queue: orders-tq
        name: orders-worker
        deployment-properties:
          deployment-name: orders-worker
          build-id: ${BUILD_ID}
          use-versioning: true
          default-versioning-behavior: pinned
```

オプションを細かく変えたいときは `TemporalOptionsCustomizer<WorkflowServiceStubsOptions.Builder>` のようなカスタマイザー Bean を使います。1.42 から root・non-root Namespace の `ActivityClient` と `NexusClient` Bean が自動構成され、`TemporalOptionsCustomizer<NexusClientOptions.Builder>` で調整できます。クライアントコードは注入された `WorkflowClient` からスタブを作って開始します。

```java
OrderEntityWorkflow workflow = workflowClient.newWorkflowStub(
    OrderEntityWorkflow.class,
    WorkflowOptions.newBuilder()
        .setWorkflowId("order-" + order.id())
        .setTaskQueue("orders-tq")
        .build());
WorkflowClient.start(workflow::run, new OrderEntityInput(Optional.empty(), false));
```

Workflow ID を業務キー（`order-<id>`）に固定しておくと、同じ注文の二重開始を防ぎやすくなります。既定では同じ Workflow ID が実行中のあいだは開始が拒否されるので、再試行するクライアントが同じ ID で送り直しても安全です。閉じた Workflow を同じ ID で再開始する方針は `WorkflowIdReusePolicy` で決めます。

### 6.2 `TestWorkflowEnvironment` と `WorkflowReplayer`

テストは二層に分けるのがよいでしょう。Workflow のロジック・タイマー・再試行はインメモリのテストサーバー `TestWorkflowEnvironment` で、History の互換性は `WorkflowReplayer` で検証します。

```java
public class OrderEntityWorkflowTest {
    @RegisterExtension
    static final TestWorkflowExtension testWorkflow = TestWorkflowExtension.newBuilder()
        .setWorkflowTypes(OrderEntityWorkflowImpl.class)
        .setDoNotStart(true)
        .build();

    @Test
    void completesAfterRestock(TestWorkflowEnvironment env, Worker worker, WorkflowClient client) {
        worker.registerActivitiesImplementations(mock(OrderActivities.class,
            withSettings().withoutAnnotations()));
        env.start();
        OrderEntityWorkflow workflow = client.newWorkflowStub(OrderEntityWorkflow.class,
            WorkflowOptions.newBuilder().setTaskQueue(worker.getTaskQueue()).build());
        WorkflowClient.start(workflow::run, new OrderEntityInput(Optional.empty(), false));
        // タイマーを待たずに時間を飛ばします。
        env.sleep(Duration.ofHours(2));
        assertEquals("SHIPPED", workflow.status());
    }
}
```

`TestWorkflowEnvironment` は自動の時間スキップに対応しており、何日ものタイマーも即座に通り過ぎます。Activity を Mockito に差し替えるときは `withSettings().withoutAnnotations()` を必ず付けます。モッククラスに `@ActivityInterface` がコピーされると、Temporal がモックを実際の Activity 実装として登録しようとして壊れます。JUnit 5 は `TestWorkflowExtension`（`temporal-testing-junit5` capability）、JUnit 4 は `TestWorkflowRule`、Activity 単体のテストは `TestActivityEnvironment` を使います。Spring コンテキスト全体を立ち上げる統合テストでは `spring.temporal.test-server.enabled: true` で接続設定をインメモリのテストサーバーに向けます。Spring Boot テストのコンテキストキャッシュや `@MockitoBean` のような一般的な原則は [Spring Boot テストの実践戦略](/ja/posts/spring-boot-testing-strategy/) と同じです。

```java
class OrderWorkflowReplayTest {
    @Test
    void replaysProductionHistory() {
        WorkflowReplayer.replayWorkflowExecution(
            new File("src/test/resources/histories/order-42.json"),
            OrderEntityWorkflowImpl.class);
    }

    @Test
    void replaysBatchOfHistories() {
        List<WorkflowExecutionHistory> histories = HistoryFixtureLoader.loadAll();
        WorkflowReplayer.replayWorkflowExecutions(
            histories, true, OrderEntityWorkflowImpl.class, OrderSagaWorkflowImpl.class);
    }
}
```

`WorkflowReplayer` は JSON やサーバーから取得した History を新しいコードで再生し、非決定性をデプロイ前に捕まえます。本番から定期的に書き出した History をリポジトリに置いて CI で回せば、パッチし忘れや `getVersion` 分岐の誤りをデプロイ前に見つけられます。サーバーから History を取ってすぐ回す `replayWorkflowExecutions(histories, true, ...)` は、ステージング Namespace の実行を検査するのに便利です。

### 6.3 運用チェックリスト

- [ ] Workflow コードで `System.currentTimeMillis()`・`new Random()`・`UUID.randomUUID()`・`Thread.sleep()` を使わず、`Workflow` API だけを使っているか
- [ ] 外部 HTTP・DB・LLM 呼び出しがすべて Activity の中にあるか
- [ ] すべての Activity に `StartToCloseTimeout` か `ScheduleToCloseTimeout` があり、再試行の合計が `ScheduleToCloseTimeout`・上位デッドラインに収まるか
- [ ] Activity と補償 Activity が冪等で、再試行しないエラー種別を指定したか
- [ ] 長時間 Activity に Heartbeat と `HeartbeatTimeout` があり、キャンセルに反応するか
- [ ] 複数段階の失敗経路で Saga 補償を呼び出しの直前に登録し、補償後に元の例外を投げ直すか
- [ ] デプロイ戦略がローリングではなくブルーグリーン・レインボーで、旧ビルドの Worker を drain まで維持するか
- [ ] Workflow Type ごとに PINNED・AUTO_UPGRADE を意図的に選び、AUTO_UPGRADE の経路にパッチングがあるか
- [ ] Event History の上限（51,200 イベント、2,000 Update、10,000 Signal）と `isContinueAsNewSuggested()` を見て Continue-As-New するか
- [ ] Signal・Update ハンドラーの中で Continue-As-New を呼ばず、Update ID で重複を除くか
- [ ] Upgrade on Continue-As-New は入力の互換性を確認し、眠る Workflow を Signal で起こす運用手順があるか
- [ ] `WorkflowReplayer` のリプレイテストが CI にあり、実際の本番 History サンプルを含むか
- [ ] サーバー更新時に Visibility スキーマ（v1.15・ES v15）を先に上げ、v1.34 前にレガシー Worker Versioning ポーラーを消したか
- [ ] Java SDK 1.42 更新時に Spring AI モジュール座標と `WorkflowOutboundCallsInterceptor` 実装を見直したか
- [ ] Temporal Cloud・自前サーバーの Namespace 保持期間が再試行・リプレイテストの範囲より長いか

Temporal は「失敗したら再試行する」をフレームワークに任せる代わりに、オーケストレーションのコードに決定性というルールを求めます。決定性と Event History の上限を守り、デプロイのバージョンを分け、Saga と Continue-As-New を意識して設計すれば、Worker がいつ落ちても続く業務フローを作れます。
