---
layout: post
title: "フィーチャーフラグと段階的デリバリー実践設計 — OpenFeature、Argo Rollouts、カナリア、運用管理まで"
summary: "フィーチャーフラグと段階的デリバリーの実践設計。4種のトグル分類、OpenFeature 1.23.0のフックとOTel観測性、Argo Rollouts v1.11.0のカナリア・ブルーグリーン、Expand-Contract、フラグの負債管理まで。"
image: /img/og/feature-flags-progressive-delivery-design-ja.png
image_alt: "フィーチャーフラグと段階的デリバリー実践設計 — OpenFeature、Argo Rollouts、カナリア、運用管理まで"
category: 開発
lang: ja
ref: feature-flags-progressive-delivery-design
permalink: /ja/posts/feature-flags-progressive-delivery-design/
---

<dl class="facts">
  <div><dt>トグル種別</dt><dd>4<small>種</small></dd></div>
  <div><dt>OpenFeature</dt><dd>1.23.0</dd></div>
  <div><dt>Rollouts</dt><dd>v1.11.0</dd></div>
  <div><dt>スキーマ</dt><dd>Expand</dd></div>
</dl>

## デプロイは済んだが、機能はまだオフのまま

新しい機能を作っても、デプロイとリリースを同じ日に縛る必要はありません。コードはすでに本番環境に載っているけれどフラグがオフなのでユーザーには見えず、準備ができたらフラグをオンにするだけです。**フィーチャーフラグ**は、こうして**デプロイ（Deployment）とリリース（Release）を分ける**最も単純な手段です。

問題はフラグをオンにした後から始まります。リリースが終わったフラグがコードのあちこちに残って分岐を倍にし、カナリアデプロイが新バージョンにトラフィックの5%だけを流したところでエラーが出て戻そうにも、DBスキーマはすでに変わっていて旧バージョンが読めない、という状況が生まれます。逆にロールアウトの仕組みは整っていても、何を見て止めるかを決めていなければ、結局は人が深夜にメトリクスを見ながら承認するだけになります。

この記事では、OpenFeature Java SDK 1.23.0、Argo Rollouts v1.11.0とGateway APIトラフィックプラグイン v0.18.0、Spring Boot 4.2を前提に、次を整理します。

1. Hodgson／Fowlerのトグル4種と、寿命・動的性に応じて保存先と片付け方を分ける方法
2. OpenFeatureのベンダー中立なAPI・Provider・フック、Spec 1.4.10の保証とOpenTelemetry観測性
3. Argo Rolloutsのカナリア・ブルーグリーン、Gateway APIプラグイン v0.18.0、AnalysisTemplateによる自動ロールバック
4. ロールバックを壊さないDBスキーマ互換性とExpand-Contract
5. フラグの技術的負債をメタデータとCI検出でガバナンスする方法

ゼロダウンタイムデプロイの終了処理とヘルスチェックは[Graceful Shutdown 実践設計](/ja/posts/graceful-shutdown-design/)、[Kubernetes Probeとリソース制限の実践設計](/ja/posts/k8s-probes-and-resources-design/)で先に扱いました。ここではバージョン間のトラフィック分割と機能の公開に集中します。

## 1. デプロイとリリースの分離、そしてトグル4種

### 1.1 デプロイ（Deployment）とリリース（Release）は違う

**デプロイ**は新しいアーティファクトが実行環境に載って動くことで、**リリース**はユーザーが新しい機能を使い始めることです。従来のデプロイはこの二つを一つに束ね、機能コード・スキーマ変更・設定変更をまとめて本番に出していました。だから一行のミスで全体を戻す必要がありました。

フィーチャーフラグはこの二つを分けます。未完成の機能もトランクにマージしてデプロイでき（潜在コード）、リリースの時期はプロダクトと運用の判断で決められます。障害が起きたらコードを再デプロイせず、フラグをオフにするだけで数秒のうちに機能を止められます。段階的デリバリー（Progressive Delivery）は、そこにトラフィック比率を段階的に上げながらメトリクスを見て止める・戻す自動化を重ねたものです。

### 1.2 Pete Hodgsonの4つのトグル

フィーチャーフラグをすべて同じように扱うと必ず問題が起きます。Pete Hodgsonはmartinfowler.comの記事 *Feature Toggles (aka Feature Flags)*（2017）で、トグルを**寿命（longevity）**と**動的性（dynamism）**の二軸で4種類に分類しました。

| 種別 | 寿命 | 動的性 | 典型的な用途 |
|---|---|---|---|
| Release Toggle | ふつう数日〜1〜2週間、製品フラグはより長い場合も | 静的（オン／オフ） | 未完成機能をトランクにマージ、リリース時期の調整 |
| Experiment Toggle | 統計的有意性が得られるまで（数時間〜数週間） | リクエストごとに変わる（一貫したバケット） | A/Bテスト、UI文言・購入フローの実験 |
| Ops Toggle | 多くは短期だが、一部のキルスイッチは数年に及ぶ | 運用者が即座に再設定 | 負荷遮断、高コスト機能の無効化、障害緩和 |
| Permission Toggle | 数年単位まで | リクエストごとに変わる（ユーザー・プラン・テナント） | 有料機能、社内アルファ・ベータ、特定顧客向け |

Experiment Toggleは、同じユーザーが常に同じコードパスを通る**一貫したコホート割り当て**が必要です。ふつうは `userId` のような安定したキーをハッシュしてバケットに分けます（OpenFeatureではこのキーが `targetingKey` です）。実験が回っている間は設定を固定するのが原則です。途中で比率を変えるとサンプルが混ざり、統計が無効になります。

Permission Toggleは無作為なコホートではなく、特定のユーザー集合に機能を開放する方式です。Hodgsonは社内スタッフに先にオンにすることを「シャンパン・ブランチ（Champagne Brunch）」と呼び、無作為なカナリアリリースと区別しました。有料プランの機能のように、数年単位で残るPermission Toggleもあります。

### 1.3 寿命と動的性が違えば、保存先と片付け方も変わる

二軸の分かれ目が実践設計の要です。

- **寿命の長いOps・Permission Toggle** — DB、設定管理システム、権限システムなど長く残る保存先に置きます。運用者がデプロイなしで即座に変えられる必要があるので（キルスイッチは「手動で管理するサーキットブレーカー」です）、デプロイマニフェストにだけ埋め込んではいけません。寿命が長いとは片付ける予定がないという意味ではなく、所有者・変更履歴・監査が必要という意味です。
- **寿命の短いRelease Toggle** — CI/CDとコード整理の対象です。コードに数日だけいて消えるのが正常で、100%ロールアウトが終わったらフラグ分岐と旧コードパスを一緒に削除します。
- **Experiment Toggle** — 実験期間中はルーティング設定を固定しつつ、リクエストごとに動的にバケットを計算します。実験プラットフォームが所有し、結果が出たら終わりです。

```mermaid
flowchart TD
  Q["新機能をフラグの後ろに置く"] --> L{"数日〜2週間で<br/>コードごと消す予定か？"}
  L -->|"はい · リリース用"| REL["Release Toggle<br/>静的オン／オフ · CI/CDで整理"]
  L -->|"いいえ"| E{"メトリクスでA/Bの結果を<br/>測る予定か？"}
  E -->|"はい"| EXP["Experiment Toggle<br/>targetingKeyをハッシュ · 実験期間は維持"]
  E -->|"いいえ"| P{"ユーザー・プラン・テナント別の<br/>権限か？"}
  P -->|"はい"| PERM["Permission Toggle<br/>DB・権限システム · 寿命は長い"]
  P -->|"いいえ"| OPS["Ops Toggle<br/>キルスイッチ・負荷遮断 · 設定管理"]
```

分類せずに一つの置き場へ全部のフラグを入れると、古いReleaseフラグを片付けられなくなったり、逆にキルスイッチをコードのデプロイでオン／オフしなければならなくなったりします。フラグを追加する前に、この決定木を通すのがおすすめです。

## 2. OpenFeature 1.23.0 — ベンダー中立なAPIとSpring Boot統合

### 2.1 なぜベンダーSDKではなくOpenFeatureか

ベンダーSDKをコードに直接入れると、フラグ管理ツールを替えるときにコード全体がついてきます。CNCFの**OpenFeature**は、フラグ評価APIとSDK、Providerインターフェースを標準として定義し、この結びつきを断ちます。アプリケーションはOpenFeatureの `Client` だけを見て、実際の評価は `Provider` が担います。フラグ管理ツールを替えるときはProviderだけを差し替えます。

執筆時点のJava向け依存関係は次のとおりです。

```groovy
implementation 'dev.openfeature:sdk:1.23.0'                              // 2026-09-28
implementation 'dev.openfeature.contrib.providers:flagd:0.15.0'        // 2026-10-15
```

OpenFeature SDKはAPI（グローバルシングルトン）・Client・Providerの3層に分かれています。評価コンテキストはグローバル（Global）→クライアント（Client）→呼び出し（Invocation）の順にマージされ、後から来た値が前の値を上書きします。

### 2.2 基本の使い方 — API、Provider、Client、EvaluationContext

Spring Bootでは `OpenFeatureAPI` シングルトンと `Client` をビーンとして登録します。起動時に `setProviderAndWait(...)` でProviderが準備完了かエラー状態になるまで待ちます。`setProvider(...)` だけだと、起動直後の最初のリクエストがまだ初期化されていないProviderに当たる可能性があります。

```java
@Configuration
public class FeatureFlagConfig {

    @Bean
    public OpenFeatureAPI openFeatureAPI() {
        OpenFeatureAPI api = OpenFeatureAPI.getInstance();
        api.setProviderAndWait(new FlagdProvider());   // 準備完了まで待機
        return api;
    }

    @Bean
    public Client featureClient(OpenFeatureAPI api) {
        Client client = api.getClient("checkout-service");
        // クライアントコンテキスト — すべての評価に基準としてマージされる
        client.setEvaluationContext(new ImmutableContext(
            Map.of("region", new Value("kr"))));
        return client;
    }
}
```

機能コードでは呼び出し単位のコンテキストを付けて評価します。

```java
EvaluationContext ctx = new ImmutableContext(userId, Map.of(
    "plan", new Value(plan),
    "tenant", new Value(tenantId)));

// 値だけが必要なとき
boolean enabled = client.getBooleanValue("checkout.new-flow", false, ctx);

// 理由・エラーコードまで見るとき
FlagEvaluationDetails<Boolean> details =
    client.getBooleanDetails("checkout.new-flow", false, ctx);
// details.getValue(), details.getReason(), details.getErrorCode(), details.getVariant()
```

- `getBooleanValue(key, defaultValue, ctx)` のように、型ごとのメソッドには必ず既定値を渡します。既定値は「値を取れなかったときの安全な動作」です。
- `ImmutableContext(targetingKey, attributes)` の第1引数は `targetingKey` です。ユーザーごとに一貫したバケット・ターゲティングの基準になるので、リクエストごとに変わる値（セッションID・トレースID）ではなく安定したユーザーIDを入れます。
- 値だけなら `getBooleanValue`、観測やデバッグには `getBooleanDetails` が返す `FlagEvaluationDetails` の `reason`・`errorCode`・`variant` を使います。

### 2.3 Spec Requirement 1.4.10 — 評価は例外を投げない

OpenFeature仕様の最も重要な保証は**Requirement 1.4.10**です。

> クライアントのメソッド・関数・操作は例外を投げたり、その他の非正常終了をしてはならない（MUST NOT）。フラグ評価の呼び出しは、異常実行（ネットワーク障害、未処理のエラーなど）の際に常に `default value` を返さなければならない。

だからフラグ評価のコードに try/catch は要りません。Providerがまだ準備できていなくても、ネットワークが切れていても例外は飛び出さず、既定値が返ります。何が悪かったかは `FlagEvaluationDetails` の `errorCode` と `reason` に残ります。

| Error Code | 意味 | よくある原因 |
|---|---|---|
| `PROVIDER_NOT_READY` | 初期化前に評価した | 起動直後の評価、Providerとの接続断 |
| `FLAG_NOT_FOUND` | フラグキーが存在しない | 誤字、フラグ削除後に旧コードが参照、環境不一致 |
| `TYPE_MISMATCH` | フラグの型と要求した型が違う | 文字列フラグを真偽値で要求 |
| `TARGETING_KEY_MISSING` | Providerが要求するtargetingKeyがない | 呼び出しコンテキストにユーザーIDがない |
| `INVALID_CONTEXT` / `PARSE_ERROR` | コンテキストやフラグ定義が規則に合わない | 属性型の誤り、壊れた設定ファイル |
| `PROVIDER_FATAL` / `GENERAL` | 復旧不能なエラー・その他のエラー | 認証情報の誤り、原因不明の失敗 |

`reason` は値がどのように決まったかを表します。

| Reason | 意味 |
|---|---|
| `STATIC` | 動的評価なしの固定値 |
| `DEFAULT` | 動的評価の結果がなく既定値に落ちた |
| `TARGETING_MATCH` | ルールやユーザーターゲティングに一致して選ばれた |
| `SPLIT` | 疑似乱数割り当て（比率バケット）の結果 |
| `CACHED` | キャッシュから読んだ |
| `DISABLED` | 管理システムでフラグが無効化されている |
| `STALE` | 最新でない可能性がある値 |
| `ERROR` | エラーにより既定値が返された |

ここで実務上の判断が一つあります。**既定値を何にするかはトグル種別によって変えるべきです。** Release Toggleの既定値は以前の動作（新機能なら `false`）が安全です。一方、Opsキルスイッチはフラグシステムの障害で機能が止まるほうが大きな障害になり得るので、既定値を通常動作（例：`true`）にする fail-open 設計が合います。Permission Toggleは既定値 `false` で権限を狭く保ちます。

仕様はまた、クライアントの評価メソッドでログを書かないよう勧告しています（Requirement 1.4.11）。評価はリクエストごとに走るホットパスで、フラグが定義される前にデプロイされたコードなら `FLAG_NOT_FOUND` のログが毎秒数千行積まれます。ロギングとメトリクスはフックに移します。

### 2.4 フックのライフサイクルとメトリクス記録

フックは評価段階に処理を挟み込むミドルウェアです。4段階あります。

- `before` — 評価の直前。`Optional<EvaluationContext>` を返して評価コンテキストを補強できます。
- `after` — 評価が成功した直後。`FlagEvaluationDetails` を受け取ります。
- `error` — 評価が失敗したとき。例外を受け取ります。
- `finally` — 成功・失敗に関係なく必ず実行。評価結果の `FlagEvaluationDetails` を受け取ります。Javaでは `finally` が予約語なので **`finallyAfter`** という名前を使います（仕様の条件4.3.9.1）。

フックはグローバル（`api.addHooks`）、クライアント（`client.addHooks`）、呼び出し単位（`FlagEvaluationOptions.builder().hook(...)`）で登録できます。`before`・`after` で例外が出ると `error` フックが走り、最終的に既定値が返ります。

```java
public class FlagMetricsHook implements Hook<Object> {

    private final MeterRegistry meterRegistry;

    @Override
    public Optional<EvaluationContext> before(HookContext<Object> ctx, Map<String, Object> hints) {
        return Optional.empty();
    }

    @Override
    public void after(HookContext<Object> ctx, FlagEvaluationDetails<Object> details,
                      Map<String, Object> hints) {
        // 成功評価用の処理 — メトリクスは finallyAfter で一度だけ記録する
    }

    @Override
    public void error(HookContext<Object> ctx, Exception error, Map<String, Object> hints) {
        // エラーのロギング・通知
    }

    @Override
    public void finallyAfter(HookContext<Object> ctx, FlagEvaluationDetails<Object> details,
                             Map<String, Object> hints) {
        meterRegistry.counter("feature_flag.evaluations",
                "flag", ctx.getFlagKey(),
                "variant", String.valueOf(details.getVariant()),
                "reason", String.valueOf(details.getReason()),
                "error", details.getErrorCode() == null ? "none" : details.getErrorCode().name()
        ).increment();
    }
}
```

メトリクスのタグに `targetingKey`（ユーザーID）を入れるとカーディナリティが爆発します。タグはフラグキー・バリアント・理由・エラーコードのように値の種類が少ないものだけにします。高カーディナリティ管理の基準は[構造化ロギングとメトリクスの実践設計](/ja/posts/structured-logging-and-metrics-design/)で扱いました。フックは評価のホットパスで走るので、同期I/Oや遅い処理を入れません。

### 2.5 OpenTelemetry観測性 — 属性名はSDKごとに違う

OpenFeature仕様の付録Dは、評価結果をOpenTelemetryの `feature_flag.evaluation` イベントにマッピングします。セマンティックコンベンションの主な属性は次のとおりです。

| 属性 | 要求レベル | 値 |
|---|---|---|
| `feature_flag.key` | Required | フラグキー |
| `feature_flag.result.variant` | Conditionally Required | バリアント名（例：`on`、`treatment`） |
| `feature_flag.result.value` | Conditionally Required | 評価値 — バリアントがない場合のみ必須 |
| `feature_flag.result.reason` | Recommended | `targeting_match` のような小文字スネークケースの理由 |
| `feature_flag.provider.name` | Recommended | Provider名 |
| `feature_flag.context.id` | Recommended | 評価コンテキストID（通常はtargetingKey） |
| `error.type` | Conditionally Required | `provider_not_ready` のようなエラーコード |
| `error.message` | Conditionally Required | エラーの説明 |

`feature_flag.result.variant` があるときは `value` より優先されます。値そのものが大きく、あるいは機密情報であり得るからです。

注意点があります。OpenFeature仕様のイシュー **#373**（2026-04）は、SDKやフックによって出力する属性名が食い違っていると指摘しています。たとえばJavaフックは付録Dの `feature_flag.result.variant`・`feature_flag.provider.name` ではなく、以前の名前である `feature_flag.variant`・`feature_flag.provider_name` を出力し、一部の属性を落とすことがあります。ダッシュボードを属性名にそのまま結びつける前に、実際にどの属性が出ているか確認し、必要なら2.4節のカスタムフック `finallyAfter` で標準名のOpenTelemetryスパンイベントやMicrometerメトリクスを自分で記録するほうが安全です。

```mermaid
sequenceDiagram
  participant A as アプリケーション
  participant C as OpenFeature Client
  participant H as Hook
  participant P as Provider flagd
  participant O as OTel 記録
  A->>C: getBooleanDetails(key, defaultValue, ctx)
  C->>H: before
  H-->>C: Optional EvaluationContext
  C->>P: resolve(key, mergedCtx)
  alt 正常評価
    P-->>C: value, variant, reason
    C->>H: after
  else エラー
    P-->>C: errorCode, errorMessage
    C->>H: error
  end
  C->>H: finallyAfter
  H->>O: feature_flag.evaluation イベントを記録
  C-->>A: FlagEvaluationDetails · エラー時は defaultValue
```

評価とトレースをつなぐ方法は[OpenTelemetry分散トレーシングの実践設計](/ja/posts/opentelemetry-distributed-tracing-design/)のコンテキスト伝播の節と合わせて読むとよいです。

## 3. Argo Rollouts v1.11.0 — カナリア・ブルーグリーンと自動ロールバック

### 3.1 カナリアとブルーグリーン、どちらを選ぶか

Argo RolloutsはKubernetesの `Deployment` に代わる `Rollout` リソースで、カナリアとブルーグリーンの2戦略を提供します。どちらも新しいReplicaSetを作って旧バージョンと共存させますが、トラフィックの分け方とロールバックの性質が違います。

| 項目 | Canary | Blue-Green |
|---|---|---|
| トラフィック配分 | `setWeight` で比率を段階的に上げる | `activeService` のセレクターを新バージョンへ一気に切り替える |
| バージョン共存 | 旧・新が同時にリクエストを処理 | 新は `previewService` で待機、昇格前は本番トラフィックなし |
| リソース | 基本カナリアは比率の分だけ、トラフィックルーター使用時はstableが100%維持で最大2倍 | activeとpreviewが並び、約2倍 |
| ロールバック | Abortでトラフィックを即座に100% stableへ戻す | `activeService` を旧ReplicaSetへ戻す |
| 既定値 | `maxSurge` 25% · `maxUnavailable` 25% | `autoPromotionEnabled` true · `scaleDownDelaySeconds` 30秒 |
| 向いている場合 | 互換性のあるAPI、段階的な公開と観察 | スキーマを先行変更して一括切替、previewでの事前検証 |

Blue-Greenは二つのバージョンが本番トラフィックを同時に受ける時間を減らせますが、切替が一度に起きるので互換性の問題があれば全リクエストに影響します。公式ドキュメントはALB Ingressと組み合わせたBlue-Greenはダウンタイムの可能性があるためサポートしないと明記しています。また、サービスのセレクターを変えると各ノードのiptablesが更新されるまで伝播遅延があるので、コントローラーは旧ポッドをすぐ落とさず `scaleDownDelaySeconds`（既定30秒）だけ待ちます。

### 3.2 trafficRoutingの有無でポッド数の計算が変わる

カナリアで最も多い誤解が、`setWeight` を実際のトラフィック比率だと思うことです。

- **トラフィックルーターなし（基本カナリア）** — コントローラーはポッド数比で重みを近似します。公式の例ではreplicas 10、`setWeight: 10` で新バージョン1個・旧バージョン9個になります。`setWeight: 41` なら41%に近い4:6に計算します。1%・5%のような細かい比率をポッド数で合わせるには数十個のポッドが必要で、だからトラフィックルーターを組み合わせます。
- `maxSurge` と `maxUnavailable`（既定はそれぞれ25%）は、この**基本カナリア**のポッド数計算にだけ使われます。`trafficRouting` を設定すると、stable ReplicaSetは更新中も100%のスケールを維持し、代わりに `setCanaryScale` でカナリアのポッド数を別に制御します。`setCanaryScale` はトラフィックルーターがあるときだけ使え、`replicas`、`weight`、`matchTrafficWeight` の3形態があります。
- `setCanaryScale` と `setWeight` を誤って混ぜると、トラフィックがポッド容量を超えます。たとえばreplicas 10で `setCanaryScale.weight: 10`（1ポッド）の後に `setWeight: 90` を置くと、トラフィックの90%が1ポッドに集中します。`matchTrafficWeight: true` で元の動作に戻します。
- `dynamicStableScale: true`（v1.1+）を有効にすると、トラフィックがカナリアに移る分だけstableを減らしてリソースを節約できます。代わりにAbort時にstableを再度スケールアップする必要があり、復旧が遅くなります。

### 3.3 Gateway APIプラグイン v0.18.0 — 1%単位の重みとヘッダールーティング

Kubernetes Gateway APIは `HTTPRoute` のような標準リソースでトラフィック配分を表現します（[Kubernetes Gateway APIの実践設計](/ja/posts/kubernetes-gateway-api-design/)で扱いました）。Argo RolloutsのGateway APIトラフィックルータープラグインは `HTTPRoute` の `backendRefs` の重みを直接編集し、`setWeight` をそのまま反映します。プラグイン名は `argoproj-labs/gatewayAPI` で、`trafficRouting.plugins` の下に `httpRoute` と任意で `namespace` を指定します。

**v0.17.0**（2026-09-01）と **v0.18.0**（2026-11-18）に、実務に影響する変化がありました。

- **v0.17.0 — すべてのRouteタイプでpingPong** — `HTTPRoute`、`GRPCRoute`、`TCPRoute`、`TLSRoute` のすべてで `pingPong` 戦略をサポートします。長く続く接続（WebSocket・gRPCストリーム）を新バージョンへ移すとき、旧・新ポッドを交互にルーティングしてダウンタイムなしで更新する方式です（Argo Rollouts v1.10.0+が必要）。
- **v0.17.0 — `maxTrafficWeight` > 100** — 細かいカナリアのため、100を超える重みを使えるようになりました。ただし、すでに `maxTrafficWeight` を設定しているRolloutは解釈が変わります。`maxTrafficWeight: 1000` で `setWeight: 10` は10%ではなく**1%**です。アップグレード前に `setWeight` の値を見直します。
- **v0.18.0 — `setHeaderRoute` のprefixをエスケープ・アンカー** — Gateway APIにはヘッダーのprefixマッチ型がないため、プラグインは `RegularExpression` に変換します。以前は `<prefix>.*` をそのまま作っていましたが、今は `^<prefix>.*` でアンカーを掛け、prefix内の正規表現文字をエスケープします。Traefikのように非アンカー検索をする実装で `canary` が `not-canary` にもマッチしていた問題や、`prefix: v1.0` が `v1x0` にもマッチしていた問題が直りました。
- **v0.18.0 — ヘッダールートが元のルート設定を継承** — ヘッダー用のルートが元の `HTTPRoute` のタイムアウト・リトライ・フィルターを引き継ぎます。複数ポートを持つstable Serviceでは、Experimentのバックエンドポートもルートのポートに合わせられます。

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: checkout
spec:
  replicas: 10
  selector:
    matchLabels:
      app: checkout
  template:
    metadata:
      labels:
        app: checkout
    spec:
      containers:
        - name: checkout
          image: registry.example.com/checkout:2.4.0
          ports:
            - containerPort: 8080
  strategy:
    canary:
      stableService: checkout-stable
      canaryService: checkout-canary
      trafficRouting:
        plugins:
          argoproj-labs/gatewayAPI:
            httpRoute: checkout-route
            # namespace: checkout        # 省略時はRolloutと同じネームスペース
      analysis:
        templates:
          - templateName: checkout-canary
        args:
          - name: service
            value: checkout-stable
      steps:
        - setWeight: 5
        - pause: { duration: 2m }
        - setWeight: 25
        - pause: { duration: 5m }
        - setWeight: 50
        - pause: { duration: 5m }
        - setWeight: 100
```

```mermaid
flowchart TD
  U["Rolloutが新revisionを検知"] --> S["canary ReplicaSetを作成<br/>stableService · canaryServiceを接続"]
  S --> W1["setWeight 5<br/>pause 2m"]
  W1 --> A1{"AnalysisRun<br/>エラー率・p99は正常か？"}
  A1 -->|"失敗 · failureLimit超過"| AB["Abort<br/>トラフィック100% stable · canary縮小"]
  A1 -->|"通過"| W2["setWeight 25 → 50<br/>pause 5m"]
  W2 --> A2{"AnalysisRunは正常か？"}
  A2 -->|"失敗"| AB
  A2 -->|"通過"| W3["setWeight 100<br/>stable縮小"]
```

### 3.4 AnalysisTemplate — 何を見て止めるかを決める

`AnalysisTemplate` はPrometheusなどのメトリクスを定期的に問い合わせて成功・失敗を判定するテンプレートで、Rolloutが更新するときにインスタンス化したものが `AnalysisRun` です。判定結果は `Successful`、`Failed`、`Inconclusive` で終わり、Rolloutを続行・Abort・一時停止させます。分析方式は二つあります。

- **バックグラウンド分析** — `strategy.canary.analysis` に付け、カナリア手順が進む間に並行して実行します。`startingStep` で開始手順を遅らせられます。
- **インライン分析** — `steps` の中に `analysis` ステップとして入れ、そのステップで止まって結果が出るまで待ちます。
- Blue-Greenでは `prePromotionAnalysis` と `postPromotionAnalysis` で昇格の前後を検査します。

エラー率とp99レイテンシを1分間隔で見て、連続失敗が `failureLimit` を超えたらAbortする例です。

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AnalysisTemplate
metadata:
  name: checkout-canary
spec:
  args:
    - name: service
  metrics:
    - name: error-rate
      interval: 1m
      successCondition: result[0] < 0.005
      failureLimit: 2
      provider:
        prometheus:
          address: http://prometheus.monitoring:9090
          query: |
            sum(rate(http_server_requests_seconds_count{service="{{args.service}}",status=~"5.."}[2m]))
            /
            clamp_min(sum(rate(http_server_requests_seconds_count{service="{{args.service}}"}[2m])), 0.000001)
    - name: p99-latency
      interval: 1m
      successCondition: result[0] < 0.3
      failureLimit: 2
      provider:
        prometheus:
          address: http://prometheus.monitoring:9090
          query: |
            histogram_quantile(0.99,
              sum by (le) (rate(http_server_requests_seconds_bucket{service="{{args.service}}"}[2m])))
```

設計で覚えておく点があります。

- **サンプルが少ないと5%カナリアのエラー率は誤検知・見逃しになります。** 20リクエスト中1件が500でも5%です。最小リクエスト量の条件を併せて置くか（例：`and sum(rate(...)) > 1`）、エラー件数の絶対値やしきい値の緩和を選びます。上のクエリの `clamp_min` は、トラフィックがないときに0除算で `NaN` になるのを防ぐためのものです。
- `failureLimit` は「何回失敗したら止めるか」です。一時的なノイズに耐えるには2〜3にしつつ、致命的なエラーは別のメトリクス条件で早く捕まえます。
- AbortされるとRolloutはトラフィックをstableへ戻し、カナリアを縮小します。

**Argo Rollouts v1.11.0**（2026-12-09）の変更点のうち、運用に影響するものをまとめます。

- **BREAKING — Web metric providerの空ボディ・非JSONの扱い** — 以前は応答が空だったりJSONでなかったりすると条件を無視して常に `Successful` にしていました。v1.11.0からはそうした応答でも `successCondition`・`failureCondition` を評価します。この動作に依存していた `AnalysisTemplate` は更新が必要です。
- **BREAKING — ダッシュボードの127.0.0.1バインド** — `kubectl argo rollouts dashboard` と同梱のダッシュボードDeploymentは既定で `127.0.0.1` にだけバインドします。Serviceで公開するには `--address 0.0.0.0` を明示します。
- **メトリクスProviderの拡張** — Prometheusのbasic認証とGoogle Managed Prometheus認証、New RelicのメトリクスごとのaccountId上書きが追加されました。
- **重み・Abort関連の修正** — `maxTrafficWeight` 1未満の拒否（#4924）、大きな `maxTrafficWeight` のint32オーバーフロー防止（#4923）、Abort時にcanaryを縮小する前にトラフィックをstableへ先に移す修正（#4900）、Blue-Greenへ切り替えるときにcanaryの重みを消す修正（#4223）が入りました。

（`AnalysisTemplate` の中で別の `AnalysisTemplate` を参照する合成は2024年のv1.7で入った機能で、v1.11.0の変更点ではありません。）

## 4. ロールバックが壊れる本当の理由 — DBスキーマ互換性とExpand-Contract

### 4.1 カナリア5%が全体障害になる瞬間

カナリアでもブルーグリーンでも、更新の間は **NバージョンとN+1バージョンが同じDBを同時に見ています。** フラグをオフにして新機能を隠しても、旧バージョンと新バージョンは同じテーブル・カラム・キャッシュのシリアライズ形式を共有します。ここで新バージョンが旧バージョンと互換性のない変更をしていれば、Abortしても旧バージョンが読み書きできません。

代表的なケースです。

- カラムを即座に削除したり名前を変えたりする — 旧コードのSELECT・INSERTが失敗します。
- 既定値なしで `NOT NULL` 制約をすぐ付ける — 旧コードがそのカラムを省いてINSERTして失敗します。
- 型・長さの変更、enum値の変更 — 旧コードのパーサーが壊れます。
- Redis・JSONのシリアライズスキーマ変更 — 旧ポッドと新ポッドが互いのキャッシュを読めません。
- イベントスキーマに必須フィールドを追加 — 旧コンシューマーがデシリアライズに失敗します。

だから段階的デリバリーは、アプリケーションのデプロイ戦略である前に**スキーマ互換性の戦略**です。[ゼロダウンタイムのスキーママイグレーション実践](/ja/posts/zero-downtime-schema-migration/)で扱ったロック安全なDDLとExpand-Contractの4段階を、デプロイ順序に結びつける必要があります。

### 4.2 Expand-Contractの4段階

| 段階 | やること | その時点の互換性 |
|---|---|---|
| 1. Expand | 新しいカラム（nullable）またはテーブルを追加 | 旧コードは新カラムを無視して正常 |
| 2. Dual Write + Backfill | 新コードが旧・新構造に両方書き、既存データを埋める | 旧コードは旧カラムだけ読んでも正常 |
| 3. Switch Read | 読み取りを新カラムへ切り替え — フラグの後ろで | 新コードが旧コードより先にデプロイ・検証される |
| 4. Contract | 旧コードがすべて消えた後に旧カラム・制約を削除 | 旧バージョンがないので安全 |

```mermaid
flowchart TD
  E1["1. Expand<br/>新カラムをnullableで追加 · 二重書きの準備"] --> E2["2. Dual Write + Backfill<br/>旧・新コードがどちらも読める状態"]
  E2 --> E3["3. Switch Read<br/>新カラムの読み取りへ切替 · フラグの後ろで"]
  E3 --> E4["4. Contract<br/>旧コード削除後に旧カラムをDROP"]
  E4 --> C["フラグ整理 · 期限到来"]
  E2 -.->|"ロールバック"| E1
  E3 -.->|"ロールバック · フラグoff"| E2
```

要点は**ContractをSwitch Readと同じリリースでやらないこと**です。Switch Readはフラグ一つで戻せますが、DROPしたカラムは戻せません。旧カラムの削除は、旧バージョンのポッドがすべて終了してロールバック期間が過ぎた後の別リリースで行います。ExpandからContractまでの期間はロールバック期間より長く取ります。

### 4.3 フラグをオフにしてもデータは戻らない

フラグをオフにして新しいコードパスを止めても、**すでに実行された副作用**は消えません。新コードが新カラムに書いた値、発行済みのイベント、変えたキャッシュと検索インデックス、外部の決済・通知はそのまま残ります。だからフラグごとにロールバック手順を事前に決めておきます。

- ロールバック時、新コードが書いたデータを旧コードが無視できるか（上のExpand状態）を確認します。
- 外部へ出たリクエストは冪等性キーで再試行・重複を防ぎ（[API冪等性キーの実践設計](/ja/posts/idempotency-key-design/)）、イベントはOutboxや補償パスで整理します（[Transactional Outboxパターン実践設計](/ja/posts/transactional-outbox-pattern/)）。
- キャッシュやシリアライズスキーマが変わったなら、ロールバック時にTTL満了や明示的な無効化が必要です（[Redisキャッシュ実践設計](/ja/posts/redis-cache-design/)）。
- 「フラグをオフにすれば元通り」という文はコードパスにだけ当てはまります。データには別の戻し方の設計が必要です。

## 5. フラグの技術的負債ガバナンス

### 5.1 フラグはただではない — 枝ではなく負債だ

フラグ一つは `if/else` 一つではありません。評価箇所ごとに分岐ができ、旧パスと新パスを一緒にテストする必要があり、ネストしたフラグがN個あれば組み合わせは2^Nに増えます。リリースが終わったフラグを残すと、新コードは旧パスを維持し続け、テストは実際には使わない組み合わせまで扱うことになります。

古いコードとフラグを放置した代価は実際の事故として残っています。2012年8月1日、**Knight Capital** は注文ルーターSMARSに新しいコードをデプロイしましたが、8台あるサーバーのうち1台にコピーできませんでした。新コードは以前「Power Peg」機能を有効化していたフラグを再利用していましたが、コピーされなかったそのサーバーには2003年から使っていないPower Pegのコードがそのまま残っていました。結果として45分間で212件の注文が400万件を超える約定に膨れ上がり、3億9,700万株を取引し、SECは損失を4億6,000万ドル以上と集計しました（事故直後の報道は4億4,000万ドル）。使わないコードと再利用したフラグ、不完全なデプロイ確認が重なった事故です。フラグの整理は見た目の問題ではなくリスク管理です。

### 5.2 メタデータを強制する — 所有者・期限・チケット

フラグを作るときは次のメタデータを必ず残します。flagdなどのOpenFeature Providerのフラグ定義metadata、コード横の定数・コメント、フラグ管理ツールの属性として置けます。

| 項目 | 例 | 必要な理由 |
|---|---|---|
| 所有者 | `checkout-team` | 放置されたときに誰に聞くかが決まる |
| 種別 | `release` / `experiment` / `ops` / `permission` | 保存先と片付け方を決める |
| 期限 | `2027-01-15` | 100%ロールアウト後の整理期限を前もって約束する |
| 追跡イシュー | `CHECKOUT-1234` | 整理PRとイシューを結ぶ |
| 既定値 | `false` | フラグシステム障害時の動作を文書化する |
| 整理計画 | `2月リリースで旧パス削除` | 期限前に作業を予約する |

CIのリントで新しいフラグにメタデータがなければビルドを失敗させ、Release Toggleは `expires_at` が30日以内かを検査します。Permission・Ops Toggleは期限の代わりに年1回のレビュー予定とランブックを要求します。

### 5.3 100%ロールアウト後N日 — 検出と自動整理PR

整理するフラグを人の記憶で探すに任せると、誰も見つけません。評価テレメトリとフラグ定義ファイルをCIに読ませます。

- **テレメトリによる検出** — `reason`・`variant` のメトリクスから、一定期間のすべての評価が同じvariant（例：100% `true`）になっているReleaseフラグを見つけます。「100%ロールアウト後N日経過」の一覧を作り、所有者に通知します。
- **設定ファイルのスキャン** — flagdのようにフラグ定義がファイル・Gitにあるなら、CIが定義を読み、期限切れや `defaultVariant` だけが残ったフラグを見つけます。
- **自動整理PR** — 条件を満たしたRelease・Experimentフラグについて、分岐・旧パス・フラグ定義をまとめて削除するPRをCIが自動で開きます。人はレビューとマージだけです。
- **期限切れフラグ参照のブロック** — 期限を過ぎたフラグキーを新しいコードが参照したらビルドを失敗させ、負債を増やせないようにします。
- **フラグ年齢ダッシュボード** — 全体のフラグ数、最も古いフラグの年齢、種別ごとの分布をメトリクスで見て、しきい値を超えたら通知します。Opsキルスイッチは自動削除の対象から外しつつ、所有者・ランブック・レビュー周期を文書化します。

### 5.4 テストマトリクス — 2^Nを減らす規則

- **ネストしたフラグを禁止します。** フラグAの中でフラグBを見ないようにします。機能を組み合わせる必要があれば、一つのフラグに複数variantを持たせるか、二段階のリリースに分けます。
- **重要パスは両方の状態をテストします。** 新コードパスの統合テストはフラグをオンで、既存パスはオフで少なくとも一度実行します。フラグ評価そのものはProviderをテスト用に差し替えるか評価結果を注入して単体テストに切り分けます。
- **整理前まで旧パスも契約テストの対象です。** 100%ロールアウト前は旧コードが既定の動作なので、新パスだけをテストして旧パスを壊す変更はカナリアより前の段階で止める必要があります。テスト戦略全体は[Spring Bootテスト実践戦略](/ja/posts/spring-boot-testing-strategy/)を参照してください。

## 6. まとめ — 導入前のチェックリスト

- **種別を先に決める** — Release・Experiment・Ops・Permissionのどれかに決め、寿命と動的性に合わせて保存先（CI/CDか設定管理・DBか）と片付け方を分けます。
- **OpenFeature SDKは1.23.0、flagd Providerは0.15.0基準** — 起動時に `setProviderAndWait(...)` でProviderの準備を確認し、既定値が障害時の動作として正しいか（Releaseは以前の動作、キルスイッチはfail-open）を点検します。
- **評価は例外を投げない（Spec 1.4.10）** — `getBooleanDetails` の `reason`・`errorCode` を残し、クライアント評価パスではログを書きません（1.4.11）。
- **フック `finallyAfter` でメトリクスを記録する** — タグはフラグキー・variant・reason・errorCodeだけで、targetingKeyは入れません。OTelの属性名はSDKごとに違うので（#373）、実際に出る属性を確認するか、カスタムフックで標準名を記録します。
- **Argo Rollouts v1.11.0** — 基本カナリアはポッド比の近似（`maxSurge`・`maxUnavailable` 25%）、1%単位はGateway APIプラグイン v0.18.0と `maxTrafficWeight` を使います。v0.17.0以降、`maxTrafficWeight` が100を超えると `setWeight` の解釈が変わります。
- **AnalysisTemplateは最小サンプルを含めて判定する** — エラー率・p99レイテンシと `failureLimit`、最小リクエスト量の条件を一緒に置きます。v1.11.0でWeb metric providerの空ボディ・非JSONの扱いとダッシュボードの127.0.0.1バインドが変わったので、テンプレートとデプロイ設定を確認します。
- **スキーマはExpand-ContractでN/N+1互換** — Switch ReadとContractを同じリリースにしません。フラグoffはコードパスだけを戻すので、データ・イベント・キャッシュの戻し手順を別に用意します。
- **フラグに所有者・期限・イシュー・既定値を残し** — 100%ロールアウト後N日経過したReleaseフラグはCIが整理PRを開くようにします。ネストしたフラグは禁止し、重要パスはフラグの両方の状態をテストします。

フィーチャーフラグと段階的デリバリーは「速くデプロイする技術」というより、**デプロイとリリースを分け、戻し方を設計する技術**です。フラグの寿命を決め、評価失敗時の既定値を決め、スキーマをN/N+1互換に保ち、リリースが終わったフラグを消す — この四つが揃って初めて、カナリア5%とAbortボタンは安全な装置になります。

あわせて読みたい記事：[Kubernetes Gateway APIの実践設計](/ja/posts/kubernetes-gateway-api-design/)、[Graceful Shutdown 実践設計](/ja/posts/graceful-shutdown-design/)、[Kubernetes Probeとリソース制限の実践設計](/ja/posts/k8s-probes-and-resources-design/)、[ゼロダウンタイムのスキーママイグレーション実践](/ja/posts/zero-downtime-schema-migration/)、[OpenTelemetry分散トレーシングの実践設計](/ja/posts/opentelemetry-distributed-tracing-design/)、[構造化ロギングとメトリクスの実践設計](/ja/posts/structured-logging-and-metrics-design/)、[サーキットブレーカーとリトライの実践設計](/ja/posts/circuit-breaker-and-retry-design/)、[Spring Bootテスト実践戦略](/ja/posts/spring-boot-testing-strategy/)、[API冪等性キーの実践設計](/ja/posts/idempotency-key-design/)、[Transactional Outboxパターン実践設計](/ja/posts/transactional-outbox-pattern/)。
