---
layout: post
title: "サーキットブレーカーとリトライの実務設計：Resilience4jの状態遷移とAspect順序、リトライストーム対策"
summary: "3層に重ねたリトライは障害を27倍のトラフィックに変えます。Resilience4j 2.4.0の既定値とAspect順序が失敗をどう数えるか、デッドラインとバックオフでリトライストームを防ぐ設計をまとめます。"
image: /img/og/circuit-breaker-and-retry-design-ja.png
image_alt: "サーキットブレーカーとリトライの実務設計：Resilience4jの状態遷移とAspect順序、リトライストーム対策"
category: 開発
lang: ja
ref: circuit-breaker-and-retry-design
permalink: /ja/posts/circuit-breaker-and-retry-design/
---

<dl class="facts">
  <div><dt>failureRateThreshold</dt><dd>50<small>%</small></dd></div>
  <div><dt>minimumNumberOfCalls</dt><dd>100<small>件</small></dd></div>
  <div><dt>maxAttempts</dt><dd>3<small>回</small></dd></div>
  <div><dt>waitDuration</dt><dd>500<small>ms 固定</small></dd></div>
</dl>

## 「リトライを足したら障害が大きくなった」

在庫サービスが遅くなり始めました。いつもは200msで返っていた呼び出しが2秒、5秒とかかります。クライアント側のチームは一時的な失敗に耐えるようリトライを3回入れていました。ゲートウェイにもリトライが3回あり、私たちのサービスから在庫APIを呼ぶ部分にもリトライが3回ありました。

在庫サービスが少し止まって戻ってきたとき、そのサービスが受け取ったリクエストは平常時の**27倍**でした（3 × 3 × 3）。サービスはまた落ち、私たちは自分たちにDDoSを仕掛けていたわけです。

よくある処方は「リトライを1回に減らす」です。それも答えの一部ですが、リトライを消すと一時的なネットワークの揺らぎがそのままユーザーのエラーになります。必要なのは**いつ再試行し、いつ諦め、いつそもそも呼ばないか**を決める設計です。

この記事ではその3つをResilience4j 2.4.0を基準に整理します。状態マシンの既定値が失敗をどう数えるか、SpringのAspect順序がその計算をどう変えるか、そしてリトライストームを防ぐデッドライン・バックオフ・例外の分類をコードと一緒に見ていきます。

以前の記事の続きです。階層ごとのタイムアウト予算は[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)で、リトライを安全にする鍵は[APIの冪等性キー実務設計](/ja/posts/idempotency-key-design/)で扱っています。

## 1. 状態マシン — 3つのドア

サーキットブレーカーは名前のとおり、失敗が続くと**呼び出しそのものを切る**仕組みです。重要なのは、遮断が「エラーを返すこと」ではなく「エラーを出さずに即座に戻すこと」だという点です。死んだサービスにリクエストを送らないので、そのサービスが回復する時間ができ、こちらのスレッドも占有されません。

```mermaid
stateDiagram-v2
    [*] --> CLOSED
    CLOSED --> OPEN: 失敗率または低速呼び出し率がしきい値を超過
    OPEN --> HALF_OPEN: waitDurationInOpenState 経過後の最初の呼び出し
    HALF_OPEN --> CLOSED: 許可された試行呼び出しがすべて成功
    HALF_OPEN --> OPEN: 試行呼び出しが1つでも失敗または低速
    CLOSED --> DISABLED: 設定による強制解除
    DISABLED --> CLOSED
```

- **CLOSED**: すべての呼び出しを通し、結果をスライディングウィンドウに記録します。
- **OPEN**: 呼び出しを通さず、即座に `CallNotPermittedException` を投げます。ネットワークを使わないため、応答時間はマイクロ秒単位です。
- **HALF_OPEN**: `permittedNumberOfCallsInHalfOpenState`（既定10）だけ試行を許可し、結果を見て閉じるか開き直すかを決めます。
- `DISABLED`・`FORCED_OPEN`・`METRICS_ONLY` は運用中の手動制御用です。

見落としやすい既定値があります。`automaticTransitionFromOpenToHalfOpenEnabled` の既定は **false** です。OPENからHALF_OPENへの遷移にバックグラウンドスレッドは使われず、**次の呼び出しが来たとき**に経過時間を確認して遷移します。トラフィックが止まる深夜にはOPENのまま長く留まるということですが、これは意図された動作です（呼び出しがなければ試すこともありません）。

`FORCED_OPEN` は外部APIのメンテナンス中に便利です。逆に `METRICS_ONLY` は統計だけ取り遮断しないので、新しいサーキットブレーカーを導入するときに**遮断なしで数日観測する**のに使います。このモードで回してからしきい値を決めるほうが安全です。

## 2. 既定値が失敗の大きさを決める

`CircuitBreakerConfig` を何も変えずに使うと、次の値が適用されます。v2.4.0のソース基準です。

| 設定 | 既定値 | よくある誤解 |
|---|---|---|
| `failureRateThreshold` | 50% | 半分が失敗しないと開かない。多くのAPIには緩すぎる |
| `slowCallRateThreshold` | **100%** | 100%がしきい値では、低速呼び出しの検知は実質オフ |
| `slowCallDurationThreshold` | 60秒 | 予算が1〜2秒のAPIには意味がない |
| `slidingWindowType` | `COUNT_BASED` | 直近100件基準。時間基準ではない |
| `slidingWindowSize` | 100 | トラフィックが少ないとこの窓が数時間になる |
| `minimumNumberOfCalls` | 100 | この標本に達するまでサーキットは**決して**開かない |
| `permittedNumberOfCallsInHalfOpenState` | 10 | 回復判定に10件使う |
| `waitDurationInOpenState` | 60秒 | 開いてから1分待つ |
| `maxWaitDurationInHalfOpenState` | 0秒 | 0は上限なし。HALF_OPENに無限に留まれる |
| `automaticTransitionFromOpenToHalfOpenEnabled` | false | 遷移は次の呼び出しが起こす |
| `ignoreExceptions` | なし | すべての例外が失敗として数えられる |

### 2.1 `minimumNumberOfCalls = 100` — サーキットが開かない理由

いちばんよく踏む罠です。標本が `minimumNumberOfCalls` より少ない間、失敗率は **-1** を返し、状態マシンはそれを「しきい値未満」として扱います。

```java
// CircuitBreakerMetrics.getFailureRate()
int bufferedCalls = snapshot.getTotalNumberOfCalls();
if (bufferedCalls == 0 || bufferedCalls < minimumNumberOfCalls) {
    return -1.0f;   // → BELOW_MINIMUM_CALLS_THRESHOLD、サーキットは閉じたまま
}
```

1分に5件しかない社内APIなら、100件に達するまで20分かかります。その20分間、相手が完全に落ちていてもサーキットはCLOSEDで、すべてのリクエストはタイムアウトまで待ちます。**サーキットブレーカーを入れたのに何も起きないなら、まずこの値です。**

トラフィックが少ないAPIでは `minimumNumberOfCalls` を10〜20に下げ、`slidingWindowSize` も一緒に縮めます。守るべき関係は `minimumNumberOfCalls ≤ slidingWindowSize` です。

### 2.2 `slowCallRateThreshold = 100%` — 低速検知は切れている

この値が100ということは「すべての呼び出しが遅い」ときだけ低速呼び出しのしきい値を超える、という意味です。実際にはその前に失敗率が上がるか、何も起きません。既定の `slowCallDurationThreshold` 60秒も、ほとんどのAPI予算よりはるかに長い値です。

遅延による障害は失敗率では捉えにくいものです。3秒かかっても応答が返れば「成功」として数えられるからです。しかしその3秒が積み上がるとスレッドが枯渇し、そのあとで失敗が始まります。**遅い呼び出しは失敗の予告編なので、失敗率より先に捕まえるべきです。**

```yaml
resilience4j:
  circuitbreaker:
    instances:
      inventory:
        failure-rate-threshold: 50
        slow-call-rate-threshold: 50
        slow-call-duration-threshold: 1s      # read timeout と同じ桁に
        sliding-window-type: COUNT_BASED
        sliding-window-size: 30
        minimum-number-of-calls: 15
        permitted-number-of-calls-in-half-open-state: 5
        wait-duration-in-open-state: 10s
        max-wait-duration-in-half-open-state: 30s
        register-health-indicator: true
```

ここで `slowCallDurationThreshold` は**呼び出し1回の全体所要時間**で測られます。リトライが外側にあると、3回の試行を含めた時間が1回として測られるため、1秒のread timeoutで3回試行なら3秒以上が「遅い呼び出し」になります。この値はリトライ回数も考えて決めます。

### 2.3 `COUNT_BASED` と `TIME_BASED`

| | `COUNT_BASED` | `TIME_BASED` |
|---|---|---|
| 窓の単位 | 直近N件 | 直近N秒 |
| トラフィックが増えると | 窓が短くなる（反応が速い） | 窓の長さは一定 |
| トラフィックが減ると | 窓が長くなる（反応が鈍い） | 標本が足りなくなることがある |
| 向いている場面 | トラフィックが安定したAPI | バーストが大きいAPI |

トラフィックが安定していれば `COUNT_BASED` のほうが解釈しやすいです。ただし深夜のようにトラフィックが急減する時間帯は標本が足りず、サーキットが鈍くなります。そういう環境なら `TIME_BASED` にして `slidingWindowSize` を秒として読みます（例：60）。

v2.4.0ではスライディングウィンドウの同期戦略も追加されました。既定は `SYNCHRONIZED` で、`LOCK_FREE` を選ぶとロックなしでCASにより集計します。ただし `TIME_BASED` + `LOCK_FREE` で `slidingWindowSize` が2未満の設定は検証で拒否されます。Springの設定プロパティとしては公開されていないため、必要なら `CircuitBreakerConfig.custom()` やカスタマイザで指定します。

## 3. Resilience4j 2.4.0 — バージョンとスレッド

この記事の基準バージョンは **2.4.0**（2026年3月14日リリース）です。最新の安定版で、Spring Boot 4 / Spring Cloud 5 に対応する `resilience4j-spring-boot4` モジュールを含みます。2.3.0（2025年1月3日）では2点が変わりました。

- **`Synchronized` → `ReentrantLock`**: 仮想スレッドで `synchronized` ブロックに入ったスレッドがキャリアスレッドを占有し続ける pinning 問題を避けます。
- **ロックフリーなスライディングウィンドウ**: 内部集計をCASベースで行う実装が追加されました。

Java 21以降で仮想スレッドを有効にしているなら、この変化は体感できます。サーキットブレーカーとリトライはすべてのリクエストが通る場所なので、そこでpinningが起きると仮想スレッドの利点がその地点で消えます。

```gradle
dependencies {
    implementation platform("io.github.resilience4j:resilience4j-bom:2.4.0")
    implementation "io.github.resilience4j:resilience4j-spring-boot4"
    implementation "org.springframework.boot:spring-boot-starter-aop"
    implementation "org.springframework.boot:spring-boot-starter-actuator"
}
```

BOMを使えば `resilience4j-circuitbreaker`・`retry`・`micrometer` のバージョンがずれません。AOPスターターがないと `@CircuitBreaker`・`@Retry` は静かに無視されます（Beanが登録されないだけで、エラーにはなりません）。

## 4. Aspect順序 — 同じ失敗を何回数えるか

ここがこの記事の核心です。`@Retry` と `@CircuitBreaker` を同じメソッドに付けるとAOPプロキシが2つでき、**どちらが外側か**で失敗の数え方が変わります。既定の順序は次のとおりです。

```mermaid
flowchart TB
  R["Retry Aspect<br/>retryAspectOrder = LOWEST_PRECEDENCE - 5"]
  C["CircuitBreaker Aspect<br/>- 4"]
  L["RateLimiter Aspect<br/>- 3"]
  T["TimeLimiter Aspect<br/>- 2"]
  B["Bulkhead Aspect<br/>- 1"]
  F["実際のメソッド呼び出し"]
  R --> C --> L --> T --> B --> F
```

Springでは `Ordered` の値が**小さいほど外側**です。2.4.0の既定値は次のとおりです。

| プロパティ | 既定値 | 既定の順序での位置 |
|---|---|---|
| `resilience4j.retry.retryAspectOrder` | `Ordered.LOWEST_PRECEDENCE - 5` | 最も外側 |
| `resilience4j.circuitbreaker.circuitBreakerAspectOrder` | `- 4` | 2番目 |
| `resilience4j.ratelimiter.rateLimiterAspectOrder` | `- 3` | 3番目 |
| `resilience4j.timelimiter.timeLimiterAspectOrder` | `- 2` | 4番目 |
| `resilience4j.bulkhead.bulkheadAspectOrder` | `- 1` | 最も内側 |

つまり既定では**RetryがCircuitBreakerを包みます。** 3回の試行がすべて失敗すると、サーキットブレーカーは失敗を**3件**として記録します。逆にCircuitBreakerが外側なら、リトライのまとまり全体が**1件**になります。

### 4.1 なぜ既定は「Retryが外側」なのか

この順序は不注意ではなく、メンテナの意図です。Resilience4jのメンテナ RobWin は issue #2383 でこう答えています。

> 「システムが利用不能なのにサーキットブレーカーがまだ閉じているなら、私はすべてのリクエストを失敗として数えたい。3回以上のリトライを1つの失敗として数えるのではなく。それがリトライストームを防ぐだろう。」

意味はこうです。下流が落ちているのにこちらのサーキットがまだCLOSEDなら、**早く開くことが最優先**です。3回のリトライを1件に潰すと失敗率が3分の1に見えてサーキットが開くのが遅れ、その間リトライのトラフィックが出続けます。試行ごとに数えれば失敗率が3倍に上がり、より早く開きます。

この既定動作はドキュメントにも明記されています（#2387、#2444）。その代償として、**Actuatorの指標で `kind="failed"` の値が実際のユーザー失敗数より大きく出ます。** ダッシュボードで失敗率を読む人はこれを知っておく必要があります。

### 4.2 逆にしたいとき

「一時的な揺らぎはリトライで吸収し、**リトライまで全部失敗したときだけ**1件の論理的な失敗として数えたい」なら、順序を入れ替えます。

```yaml
resilience4j:
  circuitbreaker:
    circuitBreakerAspectOrder: 1
  retry:
    retryAspectOrder: 2
```

絶対値は重要ではなく、**相対順序だけ**が重要です。CircuitBreakerの値がRetryより小さければ外側になります。このとき逆の現象が起きます。下流が落ちてもサーキットが開くのが遅れ、その分リトライのトラフィックが多く出ます。だからこの選択をするときは次も一緒に合わせます。

- `failureRateThreshold` を下げる（例：30%）。
- `minimumNumberOfCalls` を小さくして早く判定する。
- リトライは**1層だけで**行う（4.5参照）。

### 4.3 コードで順序を制御する

アノテーションではなくデコレータを自分で組み立てると、順序がコードに現れます。外側に置くものが先に包みます。

```java
Supplier<Invoice> call = () -> billingClient.charge(orderId);

// 既定と同じ順序：Retryが外側 → サーキットは試行ごとに失敗を数える
Supplier<Invoice> retryOutside = Retry.decorateSupplier(
        retry, CircuitBreaker.decorateSupplier(circuitBreaker, call));

// 逆順：CircuitBreakerが外側 → リトライのまとまりが1件
Supplier<Invoice> circuitBreakerOutside = CircuitBreaker.decorateSupplier(
        circuitBreaker, Retry.decorateSupplier(retry, call));
```

この方法の利点は、順序がレビューで見えることです。`application.yml` の数字2つはレビューで流されがちです。

注意点もあります。同じクラスの中で `this.other()` と呼ぶとプロキシを通らないため、アノテーションは**静かに無視**されます。サーキットブレーカーが効いていない気がしたら、まずここを確認します。

## 5. リトライストームを防ぐ5つのルール

`RetryConfig` の既定は `maxAttempts = 3`（最初の呼び出しを含む）、`waitDuration = 500ms` 固定、そして**すべての例外がリトライ対象**です。この3つが重なると嵐ができます。

```mermaid
flowchart TB
  U["ユーザー・外部クライアント<br/>リトライ3回"] --> G["APIゲートウェイ<br/>リトライ3回"]
  G --> S["自サービスA<br/>HTTPクライアントのリトライ3回"]
  S --> H["下流サービスB<br/>処理能力超過"]
  H --> X["応答遅延と5xx"]
  X --> S
  X --> G
  X --> U
  N["増幅：3 × 3 × 3 = 27倍<br/>インスタンス数まで掛かる"] -.-> H
```

### 5.1 固定500msは同期したリトライ

すべてのインスタンスが同じ瞬間に失敗すると、500ms後に**同時に**戻ってきます。倒れかけのサービスに規則的な波が打ち続ける形です。指数バックオフにジッタを混ぜると波が散ります。

```yaml
resilience4j:
  retry:
    instances:
      inventory:
        max-attempts: 3
        wait-duration: 300ms
        enable-exponential-backoff: true
        exponential-backoff-multiplier: 2.0
        exponential-max-wait-duration: 2s
        enable-randomized-wait: true
        randomized-wait-factor: 0.5
        ignore-exceptions:
          - com.example.order.BusinessException
          - org.springframework.web.client.HttpClientErrorException
```

待ち時間は300ms → 600ms → 1.2秒と伸び、`randomizedWaitFactor: 0.5` で各値を±50%の範囲で揺らします。上限（`exponentialMaxWaitDuration`）は、リトライがリクエスト予算を超えないようにする装置です。

`randomizedWaitFactor` は0以上1以下でなければならず、それ以外の値は `IllegalArgumentException` でアプリケーションが起動しません。`exponentialBackoffMultiplier` を省略すると既定は1.5です。

### 5.2 成功しない例外をリトライしている

既定はすべての例外をリトライします。しかし `400 Bad Request` や残高不足のようなビジネス例外は、何度送っても結果は同じです。そのリトライは

- ユーザーの応答をその分だけ遅らせ、
- サーキットブレーカーの失敗率を膨らませて**正常な呼び出しまで遮断**させます。

`ignore-exceptions` に4xx系とビジネス例外を入れます。`retry-exceptions` と `ignore-exceptions` に同じ型を重ねて書くと、どちらが勝つかがバージョンの設定次第になるので、片方だけに書くのが安全です。

### 5.3 非冪等な書き込みはリトライしない

決済や注文作成のような `POST` にとって、リトライは重複リクエストです。ネットワークのタイムアウトは「失敗」ではなく**「結果不明」**です。サーバーは決済を終えていて、応答だけが失われたかもしれません。

リトライするなら[冪等性キー](/ja/posts/idempotency-key-design/)を付けて、サーバーが同じリクエストを1回だけ処理するようにします。キーなしのリトライは賭けです。

### 5.4 デッドラインの中でだけリトライする

リトライは無料ではありません。試行の数だけタイムアウトが、間隔の数だけバックオフが加わります。リクエスト予算が5秒の例で計算します。

```text
1回の試行 = connect 500ms + read 1500ms = 2.0秒
3回の試行 = 2.0 × 3 = 6.0秒
バックオフ合計 = 300ms + 600ms = 0.9秒
最悪の応答時間 = 6.9秒   ← 予算5秒をすでに超えている
```

この計算が予算を超えると、ユーザーはすでに504を受け取って去ったあとに3回目の試行を始めることになります。選択肢は2つです。`read-timeout` を800msに下げて総額を予算内に入れるか、`max-attempts` を2に減らすか。順序は常に**外側の予算 → 内側のタイムアウト → 試行回数**です。

### 5.5 リトライは1層だけで

いちばん効果の大きいルールです。リトライは**呼び出しを所有する層の1か所**だけで行います。ゲートウェイがリトライするならサービスはせず、サービスがするならクライアントはしません。複数の層がそれぞれリトライすると掛け算になります。

ゲートウェイやサービスメッシュのようにポリシーを集中管理できる層があれば、リトライはそこに任せ、アプリケーションは冪等性とサーキットブレーカーに集中するほうが単純です。gRPCのようにリトライ予算（`maxTokens`・`tokenRatio`）で「全リクエストに対するリトライの割合」を制限する方式も同じ考え方です — リトライが失敗を増幅しないよう上限を置くこと。

## 6. フォールバック — 「遮断」と「失敗」を区別する

`fallbackMethod` は例外を別の応答に変える仕組みです。ここでいちばん重要な区別は、**遮断された呼び出し**（`CallNotPermittedException`）と**失敗した呼び出し**です。ユーザーにとって意味が違います。

```java
@Service
public class BillingService {

    @CircuitBreaker(name = "billing", fallbackMethod = "chargeFallback")
    @Retry(name = "billing")
    public Invoice charge(String orderId, Money amount) {
        return billingClient.charge(orderId, amount);
    }

    // サーキットが開いて呼び出し自体が遮断された場合：「今はできない」を正直に伝える
    private Invoice chargeFallback(String orderId, Money amount,
                                   CallNotPermittedException e) {
        log.warn("billing circuit open, order={}", orderId);
        return Invoice.pending(orderId);   // 受付待ちとして返す
    }

    // 実際の呼び出しが失敗した場合：リトライまで終えたあとの失敗
    private Invoice chargeFallback(String orderId, Money amount, Exception e) {
        log.error("billing failed, order={}", orderId, e);
        throw new BillingUnavailableException(orderId, e);
    }
}
```

フォールバックメソッドの規則はソースで確認できます。

- 元のメソッドと**同じ名前・同じ戻り値の型**、同じ引数に**最後の `Throwable` のサブタイプ1つ**を加えた形であること。
- 候補が複数あると、投げられた例外の**最も近い親クラス**を持つものが選ばれます（上の例では `CallNotPermittedException` が1つ目、それ以外が2つ目）。
- 名前を間違えると例外にならず、**WARNログだけが出てフォールバックなしに元の例外が伝播**します。`No fallback method match found` のログを一度は見るのはこのためです。

もうひとつ罠があります。`@Retry` と `@CircuitBreaker` の**両方**に `fallbackMethod` を指定すると、内側（既定順序ではCircuitBreaker）のフォールバックが先に動きます。すると外側のRetryはその呼び出しを**成功**と見なします。リトライすべき失敗がフォールバックに吸収されて消えるのです。フォールバックは**最も外側のAspect 1つだけ**に指定します。

### 6.1 Bulkhead・TimeLimiterとの組み合わせ

サーキットブレーカーは「死んだ依存先」を、Bulkheadは「自分の資源」を守ります。役割が違います。

| 仕組み | 既定値 | 防ぐもの | 使う場面 |
|---|---|---|---|
| CircuitBreaker | 失敗率50%・標本100 | 死んだ下流への呼び出し | リモート依存があるなら常に |
| Bulkhead（セマフォ） | 同時25・待ち0 | 1つの依存先がスレッドを占領する | 遅い依存先の隣 |
| TimeLimiter | — | 応答のない呼び出しが残り続ける | 非同期（`CompletionStage`）呼び出し |

`@TimeLimiter` は**戻り値が `CompletionStage` でないと動きません**。同期メソッドに付けると `CompletionStage expected.` の例外になります。同期呼び出しの時間を制限するならHTTPクライアントのread timeoutを使ってください。そちらのほうが正確で、スレッドも使いません。

`Bulkhead` の既定 `maxWaitDuration` は **0** です。空きがなければ待たずに即座に拒否します。この既定はたいてい正解です — 待たせるとその分スレッドが積み上がりますから。

## 7. 何を見るか — 指標とログ

サーキットブレーカーは「設定して忘れる」ものではありません。開いたり閉じたりするのを見て、しきい値が妥当か判断します。Micrometer基準の指標名は次のとおりです。

| 指標 | 型 | タグ | 読み方 |
|---|---|---|---|
| `resilience4j.circuitbreaker.state` | Gauge | `name`, `state` | `state="open"` が1の系列があれば開いている |
| `resilience4j.circuitbreaker.calls` | Timer | `name`, `kind` | `kind` = successful・failed・ignored・not_permitted |
| `resilience4j.circuitbreaker.not.permitted.calls` | Counter | `name` | 遮断された呼び出し。サーキットが実際に働いた量 |
| `resilience4j.circuitbreaker.buffered.calls` | Gauge | `name`, `kind` | 窓に溜まった標本数 |
| `resilience4j.circuitbreaker.slow.calls` | Gauge | `name`, `kind` | 低速呼び出し数 |
| `resilience4j.circuitbreaker.failure.rate` | Gauge | `name` | 標本不足なら -1 |
| `resilience4j.retry.calls` | Counter | `name`, `kind` | 成功・失敗 × リトライ有無の4種類 |

`failure.rate` が **-1** で見えるのは「失敗率 -1%」ではなく「まだ標本が足りず計算していない」という意味です。ダッシュボードで -1 を0に丸めて表示すると、いちばん見たい状態が見えなくなります。-1のまま表示しておきます。

Prometheusでは名前が変わります。ドットはアンダースコアに、Timerは `_seconds_count` が付きます。

```text
# サーキットが開いているインスタンス
resilience4j_circuitbreaker_state{state="open"} == 1

# 直近5分で遮断された呼び出しの割合
sum by (name) (rate(resilience4j_circuitbreaker_not_permitted_calls_total[5m]))

# リトライして失敗した呼び出し — 嵐の信号
sum by (name) (rate(resilience4j_retry_calls_total{kind="failed_with_retry"}[5m]))
```

最後の指標が急に上がるなら、リトライが働いていて、同時に下流が落ちかけているということです。そのタイミングでリトライを増やすのは悪化させます。

ログは遷移イベントで残します。

```java
@Bean
ApplicationRunner circuitBreakerLogging(CircuitBreakerRegistry registry) {
    return args -> registry.getAllCircuitBreakers().forEach(cb ->
        cb.getEventPublisher().onStateTransition(event ->
            log.warn("circuit {} : {} -> {}",
                event.getCircuitBreakerName(),
                event.getStateTransition().getFromState(),
                event.getStateTransition().getToState())));
}
```

遷移ログには**その時点の失敗率と標本数**も一緒に残すと、しきい値の調整がぐっと楽になります。イベントから `getCircuitBreaker().getMetrics()` で読めます。

## 8. 導入の順序

稼働中のサービスに入れるなら、この順序が安全です。

1. **どの呼び出しに何が必要か決める。** リモート依存ごとに、サーキットブレーカー、リトライの可否（冪等性）、リクエスト予算を表に書きます。
2. **リトライする層を1つに決める。** ゲートウェイ・メッシュ・アプリケーションのどれか1か所だけリトライし、残りは切ります。
3. **Aspect順序を決める。** 既定（Retryが外側）なら指標は膨らみサーキットは早く開きます。逆にすると指標は正確ですが開くのが遅れます。決めた理由をコメントに残します。
4. **`minimumNumberOfCalls` をトラフィックに合わせる。** 1分あたりの呼び出し数×1〜2分を目安にし、100のままにしません。
5. **低速呼び出しのしきい値を入れる。** `slowCallRateThreshold` 50%、`slowCallDurationThreshold` はread timeoutの近くに。
6. **指数バックオフとジッタを入れる。** 固定500msのままにしません。
7. **`ignore-exceptions` で4xxとビジネス例外を除く。** 失敗率を汚さないように。
8. **デッドラインを計算する。** `max-attempts × (connect + read) + バックオフ ≤ リクエスト予算`。
9. **フォールバックは最も外側のAspect 1つだけに。** 遮断と失敗を別の応答にします。
10. **指標と遷移ログをダッシュボードに載せる。** `state`、`not_permitted`、`failed_with_retry`、`failure.rate`（-1を含む）。
11. **`METRICS_ONLY` など観測モードで数日回す。** 実トラフィックでしきい値が妥当か確かめてから遮断を有効にします。

## まとめ

サーキットブレーカーとリトライは「障害をなくす」道具ではなく、**障害の広がり方を決める**道具です。設定を誤ると、リトライは負荷の増幅器になり、サーキットブレーカーは開かない飾りになります。

3文でまとめます。

- **まず既定値を疑う。** `minimumNumberOfCalls` の100と `slowCallRateThreshold` の100%は、多くのサービスにとって「何もしない」設定です。
- **Aspect順序が失敗の単位を決める。** 既定はリトライ1回を失敗1件として数え、それがリトライストームを防ぐ意図的な選択です。逆にするなら理由を分かってから。
- **リトライは1層で、デッドラインの中で、冪等な呼び出しにだけ。** この3つを満たせないなら、リトライを外すほうがましです。

この3つが揃えば、下流が落ちる日に受け取るのは27倍のトラフィックではなく、「この機能だけ一時的に使えません」という案内です。
