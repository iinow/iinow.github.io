---
layout: post
title: "OpenTelemetry分散トレーシング：SpringBoot4、Kafka伝播とTailSampling設計"
summary: "障害が起きた日に限ってtraceが無い。Spring Bootの既定サンプリング10%、@Asyncを越えた瞬間に消えるtraceId、Kafkaトピックで新しく始まるtrace。W3C traceparentがどこで切れるのか、Spring Boot 4.0の新しいOTelスターターで何が自動で何が自動でないのか、ヘッドサンプリングの代わりにCollectorで末尾を切る設計までをコードと設定で整理します。"
image: /img/og/opentelemetry-distributed-tracing-design-ja.png
image_alt: "OpenTelemetry分散トレーシング：SpringBoot4、Kafka伝播とTailSampling設計"
category: 開発
lang: ja
ref: opentelemetry-distributed-tracing-design
permalink: /ja/posts/opentelemetry-distributed-tracing-design/
---

<dl class="facts">
  <div><dt>既定サンプリング</dt><dd>10<small>%</small></dd></div>
  <div><dt>traceparent</dt><dd>55<small>文字</small></dd></div>
  <div><dt>Kafka伝播</dt><dd>既定は無効</dd></div>
  <div><dt>tail決定待ち</dt><dd>30<small>秒</small></dd></div>
</dl>

## 「traceが必要な日に限って無い」

障害対応の最中にトレースバックエンドを開きます。直近30分、アラートが鳴ったサービス。結果は二つのうちどちらかです。何も出ないか、出てはいるが**成功したリクエストだけ**が出ます。

一つ目はサンプリングです。Spring Bootの `management.tracing.sampling.probability` の既定値は `0.1` で、リクエスト10件のうち1件しか保存されません。二つ目は算数の問題です。エラー率1%のシステムで10%サンプリングをすると、1,000件のうち保存される100件に入るエラーは平均1件です。しかもそれが、いま追いかけている注文である保証はありません。**比率サンプリングは、エラーを成功と同じ割合で捨てます。**

さらに二つ重なります。`@Async` に処理を渡した瞬間にログからtraceIdが消え、Kafkaトピックを越えるとコンシューマがまったく新しいtraceを始めます。どれも設定一行で直る問題ですが、その一行が既定で無効(伝播)だったり、逆に有効(10%サンプリング)だったりするために起きます。

この記事は、W3C Trace Contextが実際に何を運ぶのかから始め、Spring Boot 4.0の新しいOTelスターターで何が自動で何が自動でないのか、スレッドとトピックの境界でコンテキストをどう掴むのか、そしてヘッドサンプリングの代わりにCollectorで末尾を切る構成までを扱います。公式ドキュメントと挙動が食い違う箇所は、ソースとissueで確認して書きました。

シリーズの続きです。ここでの診断順序は[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)で始めた障害追跡の延長にあり、spanを失わない終了順序は[Graceful Shutdownの実務設計](/ja/posts/graceful-shutdown-design/)、送信時点をリクエストから切り離す構造は[Transactional Outboxパターン](/ja/posts/transactional-outbox-pattern/)、リトライとDLTでtraceが切れる話は[KafkaコンシューマのリトライとDLQの実務設計](/ja/posts/kafka-consumer-retry-dlq-design/)にあります。

## 1. traceはリクエストではなく契約である

分散トレーシングが動くのは、サービス同士が信頼し合っているからではなく、**ヘッダ一行に書かれた規約を全員が守っている**からです。その規約がW3C Trace Contextで、実際に飛ぶ文字列は `traceparent` 一行です。

```
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
tracestate:  rojo=1,congo=2
```

`traceparent` はハイフンで区切られた4フィールドで、versionが `00` のとき**ちょうど55文字**です。固定長であることが重要で、32桁のtrace-idが16桁に縮んだ瞬間、別のシステムはそのリクエストを別のtraceとして扱います。

| フィールド | 長さ | 例 | 意味 |
|---|---|---|---|
| version | 2 hex | `00` | 現在は `00`。`ff` は禁止 |
| trace-id | 32 hex | `4bf92f35…e4736` | 16バイト。全区間で**不変**。all-zeroは禁止 |
| parent-id | 16 hex | `00f067aa0ba902b7` | 8バイト。**呼び出した側のspan id** |
| trace-flags | 2 hex | `01` | bit0 = sampled。残り6ビットは予約 |

もっとも誤解されるのが `parent-id` です。名前はparentですが、実際には「自分を呼んだspanのid」です。A → B → Cと進むときtrace-idはそのままで、BがCへ送る `parent-id` は**B自身のspan id**になります。木構造がヘッダに畳まれているわけです。

`trace-flags` のbit0がサンプリング判定です。`01` なら保存、`00` なら破棄。残りは予約なので触ってはいけません。したがって `00`/`01` の文字列ではなく **`flags & 0x01`** で判定します。

`tracestate` はベンダー固有の不透明なキーと値の組です。`rojo=1,congo=2` のようにカンマで連結し、最大32個、キーは小文字です。このフィールドは**途中の伝播者が書き換えてよい唯一の場所**で、だからこそサンプリング判定や確率のしきい値のような「次のホップに伝えたい判断」が載ります。OpenTelemetryも一貫確率サンプリングの情報を `tracestate` に載せる方向に進んでおり、Collectorのtail samplingにも `tracestate` を読み書きする機能があります。

```mermaid
sequenceDiagram
    participant C as クライアント
    participant G as gateway
    participant O as order-service
    participant S as inventory-service
    C->>G: traceparent 00-4bf9…-00f067aa0ba902b7-01
    Note over G: trace_id 4bf9… を維持し、自分のspan_idを発行
    G->>O: traceparent 00-4bf9…-7d3e9a1c4b2f8065-01
    O->>O: 業務span、DB span
    O->>S: traceparent 00-4bf9…-9b1d2f3a4c5e6d70-01
    Note over O,S: trace_idは不変、変わるのはparent_idだけ
    S-->>O: レスポンス
    Note over C,S: 1リクエスト=1 trace_id、木はparent_idで復元される
```

### 1.1 B3との違いと移行

B3はZipkinの形式で、Spring Cloud Sleuthを使っていたサービスはほぼB3です。決定的な違いは三つあります。

| | W3C | B3 single | B3 multi |
|---|---|---|---|
| ヘッダ | `traceparent` + `tracestate` | `b3` 一つ | `X-B3-*` 五点セット |
| trace-idの桁 | 32 hex 固定 | 16または32 hex | 同左 |
| サンプリング | trace-flags bit0 | `b3` の3番目 | `X-B3-Sampled` |
| デバッグ | 相当なし | `d` | `X-B3-Flags: 1` |
| 標準 | W3C Recommendation | 事実上の標準 | 事実上の標準 |

Spring Bootはすでにハイブリッドです。既定は `consume=[w3c, b3, b3-multi]`、`produce=[w3c]` で、**B3で来るリクエストはもう読めます**。問題は逆方向です。B3しか読まない古いサービスにW3Cだけを送ると、そこでtraceが切れます。移行期は両方出します。

```yaml
management:
  tracing:
    propagation:
      produce: w3c,b3      # 既定は w3c のみ
      consume: w3c,b3,b3-multi
```

注意点が一つ。B3のtrace-idは64ビットで16桁のことがあり、W3Cは32桁固定です。変換すると先頭が0で埋まります。同じtraceなのに、ログでは `791aa50f3059ad66`、バックエンドでは `0000000000000000791aa50f3059ad66` と見えます。移行中にtrace_idの文字列で結合してはいけません。業務キー(注文番号、リクエストid)を併せて残してください。この落とし穴はMicrometerのissue #417でもそのまま確認できます。

## 2. Spring Boot 4.0：スターターがやること、やらないこと

Spring Boot 4.0(2025-11-20 GA)で `spring-boot-starter-opentelemetry` が登場しました。このスターター一つに `micrometer-tracing-bridge-otel`(Observation → OTel APIのアダプタ)、OTel SDK、OTLP span exporter、`micrometer-registry-otlp` が入ります。start.spring.ioで「OpenTelemetry」を選ぶとこれが付きます。

先に結論です。**traceはendpointを設定しないと出ません。metricは設定しなくても出ます。ログはendpointを設定してもappenderを付けないと出ません。** この非対称が4.0でもっとも混乱する部分です。

| プロパティ | 既定値 | メモ |
|---|---|---|
| `management.opentelemetry.tracing.export.otlp.endpoint` | なし | **完全なURL**。`/v1/traces` を含む。無ければtraceを送らない |
| `…tracing.export.otlp.transport` | `http` | http/protobuf。`grpc` も可。HTTP/JSONはSDK非対応 |
| `…tracing.export.otlp.compression` | `none` | `gzip` を推奨 |
| `…tracing.export.otlp.connect-timeout` / `timeout` | 10s / 10s | |
| `…tracing.export.schedule-delay` | 5s | バッチ間隔 |
| `…tracing.export.max-batch-size` / `max-queue-size` | 512 / 2048 | **キューが溢れるとspanは捨てられる** |
| `…tracing.export.timeout` | 30s | 1回の送信の上限 |
| `…tracing.export.include-unsampled` | false | 非サンプリングspanも送るか |
| `management.tracing.sampling.probability` | `0.1` | ヘッドサンプリング比率 |
| `management.opentelemetry.tracing.sampler` | `parent-based-trace-id-ratio` | **4.1から**。4.0には無い |
| `management.otlp.metrics.export.url` | null → `localhost:4318/v1/metrics` | メトリクスは別プロパティ |

### 2.1 落とし穴1 — メトリクスは設定しなくても出ていく

スターターに `micrometer-registry-otlp` が入るため `OtlpMeterRegistry` が自動構成されます。`management.otlp.metrics.export.url` の既定はnullで、nullならMicrometerの `OtlpConfig.url` の既定 `http://localhost:4318/v1/metrics` が使われます。結果として、**何も設定しなくても5秒ごとにlocalhost:4318へPOSTします。**

これは4.0で新しく生まれた挙動ではなく、Micrometerの古い既定値です。3.xでは `micrometer-registry-otlp` を自分で入れる必要があったので表に出ませんでしたが、4.0ではスターターが入れるので表に出ます。Prometheusで取得するだけのアプリを4.0に上げると、ログに `Failed to publish metrics to OTLP receiver` が静かに溜まり始めます。リクエスト処理は正常なので、誰も気づきません。

```yaml
management:
  otlp:
    metrics:
      export:
        enabled: false     # OTLPメトリクスが不要なら明示的に切る
```

### 2.2 落とし穴2 — ログは土台だけでappenderが無い

4.0はOTLPログexporterを自動構成し、`management.opentelemetry.logging.export.otlp.endpoint` も用意します。しかし**Logback/Log4j2にappenderを差し込みません。** 公式ブログが明記しています。土台はあるのにログを流し込む人がいない状態で、endpointだけ設定して「なぜログが来ないのか」となります。

必要なのは三つです。appenderの依存関係、`logback-spring.xml`、そして `OpenTelemetry` インスタンスをappenderに渡すBeanです。

```xml
<!-- src/main/resources/logback-spring.xml -->
<configuration>
    <include resource="org/springframework/boot/logging/logback/base.xml"/>

    <appender name="OTEL"
              class="io.opentelemetry.instrumentation.logback.appender.v1_0.OpenTelemetryAppender"/>

    <root level="INFO">
        <appender-ref ref="CONSOLE"/>
        <appender-ref ref="OTEL"/>
    </root>
</configuration>
```

```java
@Component
class InstallOpenTelemetryAppender implements InitializingBean {

    private final OpenTelemetry openTelemetry;

    InstallOpenTelemetryAppender(OpenTelemetry openTelemetry) {
        this.openTelemetry = openTelemetry;
    }

    @Override
    public void afterPropertiesSet() {
        OpenTelemetryAppender.install(this.openTelemetry);
    }
}
```

依存関係は `io.opentelemetry.instrumentation:opentelemetry-logback-appender-1.0` です。2026年12月時点で安定版が無く `-alpha` が付きます。アルファですが、OTLPログを出す公式の道はこれだけです。

### 2.3 落とし穴3 — service.nameが `unknown_service:java` になる

OTelリソースにサービス名が無いと、SDKが `unknown_service:java` で埋めます。バックエンドでは全サービスが同じ名前になり、ダッシュボードもアラートも意味を失います。`spring.application.name` が自動で `service.name` になると仮定せず、明示してください。

```yaml
management:
  opentelemetry:
    resource-attributes:
      service.name: order-service
      deployment.environment.name: prod
      service.version: ${build.version:local}
```

`OTEL_RESOURCE_ATTRIBUTES` と `OTEL_SERVICE_NAME` もマージされ、設定プロパティが優先されます。パイプラインが既に `service.version` を注入しているならその値を使ってください。

### 2.4 プロパティ名はリリースごとに動いた

この分野は名前がリリースごとに変わるので、3.x向けの記事をそのままなぞると静かに何も送りません。

| バージョン | 変化 |
|---|---|
| 3.x | スターター無し。`management.otlp.tracing.endpoint` に完全なURL |
| 4.0 (2025-11-20) | スターター登場。`management.opentelemetry.tracing.export.otlp.endpoint` へ移動 |
| 4.1 (2026-06) | `management.opentelemetry.tracing.sampler`、`spring.task.execution.propagate-context`、`OTEL_*` 環境変数のマッピング |
| 4.2 (2026-11) | 共通 `management.opentelemetry.otlp.endpoint`(パス自動付与)、`management.observations.conventions=open-telemetry`、MDCキー変更 |

4.0の設定変更一覧では `management.otlp.tracing.*` は `management.opentelemetry.tracing.export.otlp.*` に**置き換え**られたと整理されています。アップグレードで古いキーを残したなら、そのキーが実際にバインドされるか一度確認してください。効かない場合、exporterはエラーも出さず既定の `localhost:4318` へ送り続けます。traceが止まっているのではなく**別の場所へ行っている**状態なので、発見が遅れます。

## 3. コンテキストが切れるのは四箇所

「トレーシングが動かない」はほぼこの四つのどれかで、それぞれ理由が違うため、症状から見る場所を決めておくと診断が速くなります。

1. **HTTPアウトバウンド** — クライアントがヘッダにコンテキストを載せられていない
2. **スレッド境界** — `@Async`、executor、仮想スレッドでThreadLocalが失われる
3. **トピック境界** — Kafka observationが無効で、コンシューマが新しいtraceを始める
4. **プロセス終了** — 最後のバッチがflushされる前にJVMが落ちる

```mermaid
flowchart TB
  A["リクエスト到着"] --> B{"traceparent ヘッダはあるか"}
  B -->|"無い"| B1["新しいtraceの根を生成"]
  B -->|"ある"| C{"trace-flags の bit0 は1か"}
  C -->|"いいえ 00"| C1["ここでも破棄<br/>parent-based サンプラー"]
  C -->|"はい 01"| D["同じ trace_id で継続"]
  B1 --> D
  D --> E{"スレッドを越えるか"}
  E -->|"越える"| F{"propagate-context か TaskDecorator があるか"}
  F -->|"無い"| F1["新しい根span<br/>MDCにtraceIdが無い"]
  F -->|"ある"| G["投入時スナップショットを復元"]
  E -->|"越えない"| G
  G --> H{"Kafka を越えるか"}
  H -->|"越える"| I{"observationEnabled か"}
  I -->|"false が既定"| I1["コンシューマで新しいtrace"]
  I -->|"true"| J["レコードヘッダで継続"]
  H -->|"越えない"| J
  J --> K["次のホップ、同じ trace_id"]
  I1 --> L["業務キーでしか連結できない"]
```

### 3.1 HTTPアウトバウンド — `new` してはいけない

Spring Bootは `RestTemplateBuilder`、`RestClient.Builder`、`WebClient.Builder` に観測の土台を差し込みます。したがってルールは一つです。**クライアントを自分で `new` せず、ビルダーを注入して作る。**

```java
// コンテキストが載らない
var client = new RestClient("https://payment.example.com");

// コンテキストが載る
@Service
class PaymentClient {
    private final RestClient client;

    PaymentClient(RestClient.Builder builder) {
        this.client = builder.baseUrl("https://payment.example.com").build();
    }
}
```

`new` で作ったクライアントにはObservationRegistryが無いので `traceparent` が出ず、相手サービスは新しいtraceを始めます。症状は微妙です。**こちら側のtraceには決済呼び出しのspanが正常に見え、決済サービスのtraceだけが別に存在します。** trace_idが違うので一つに繋げられません。

`WebClient.builder()` で自分で組み立てても同じです。ビルダーを注入すればBootがregistryと伝播設定を入れます。ビルダーの無いサードパーティSDKは、Micrometerの `Observation` で包み、伝播を自分で付けます。

### 3.2 trace_idをレスポンスに載せる

分散トレーシングの実務的な価値は、ダッシュボードよりも**問い合わせ対応**で出ます。利用者が「決済でエラーが出た」と言ったとき、レスポンスヘッダにtrace_idがあれば30秒でそのリクエストのログを全部集められます。

```java
@Component
class TraceIdFilter extends OncePerRequestFilter {

    private final Tracer tracer;

    TraceIdFilter(Tracer tracer) {
        this.tracer = tracer;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                                    FilterChain chain) throws ServletException, IOException {
        var context = this.tracer.currentTraceContext().context();
        response.setHeader("X-Trace-Id", context != null ? context.traceId() : "-");
        chain.doFilter(request, response);
    }
}
```

フロントエンドがこのヘッダをエラー画面やコンソールに残せば、問い合わせ一行にtrace_idが付いてきます。外部に出すこと自体は一度判断してください。推測不能なランダム値なのでリスクは低いですが、公開ポリシーは決めておくほうがよいです。

## 4. スレッド境界 — `@Async` と仮想スレッド

ThreadLocalはスレッドに紐づく保管場所です。別スレッドに処理を渡すと、新しいスレッドは空のThreadLocalで始まります。tracingはThreadLocalにコンテキストを置くので、`@Async` の中ではtraceIdが消え、新しいspanは親を失います。ログパターンに `%X{traceId}` を入れてあると、その項目だけ空になります。

### 4.1 Boot 4.1の一行

Spring Boot 4.1で `spring.task.execution.propagate-context` が追加されました。既定は `false` で、有効にするとBootが自動構成したexecutorに `ContextPropagatingTaskDecorator` を付けます。

```yaml
spring:
  task:
    execution:
      propagate-context: true
```

`ContextPropagatingTaskDecorator` はSpring Framework 6.1からあるクラスで、Micrometer Context Propagationの `ContextSnapshot` により**タスク投入時点のThreadLocal状態を捕捉し**、実行スレッドに復元します。traceId、spanId、MDCが一緒に運ばれます。

有効にしたのに効かない場合が三つあります。第一に `io.micrometer:context-propagation` がクラスパスに無いと、プロパティはバインドされるがデコレータが登録されません(スターターなら入っています)。第二に、自分で登録したThreadLocalは勝手には登録されません。`ContextRegistry` に `ThreadLocalAccessor` を登録して初めてスナップショットに含まれます。第三に、executorを自分でBean宣言してBootの自動構成を切っていると、このプロパティは何もしません。

### 4.2 自前のexecutorにはデコレータを登録する

自前の `ThreadPoolTaskExecutor` や `@Async("customExecutor")` を使うなら、`TaskDecorator` のBeanを登録します。Bootが `TaskDecorator` のBeanを集めてexecutorに入れます。4.1.1からは自前のデコレータと伝播デコレータを一つにまとめる(`CompositeTaskDecorator`)ので、両方残ります。

```java
@Configuration(proxyBeanMethods = false)
class AsyncConfig {

    @Bean
    TaskDecorator contextPropagatingTaskDecorator() {
        return new ContextPropagatingTaskDecorator();
    }

    @Bean("reportExecutor")
    ThreadPoolTaskExecutor reportExecutor(TaskDecorator decorator) {
        var executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(4);
        executor.setMaxPoolSize(8);
        executor.setQueueCapacity(200);
        executor.setTaskDecorator(decorator);
        executor.setThreadNamePrefix("report-");
        return executor;
    }
}
```

### 4.3 仮想スレッドでも同じ問題が残る

`spring.threads.virtual.enabled=true` にすると、Bootはアプリケーションexecutorを仮想スレッドベースの `SimpleAsyncTaskExecutor` に変えます。**仮想スレッドはコンテキスト伝播を解決しません。** 新しい仮想スレッドも空のThreadLocalで始まります。プラットフォームスレッドを待機させるコストが消えるだけです。

幸いデコレータは仮想スレッドのexecutorにもビルダー段階で付きます(Boot 4.1の `TaskExecutorConfigurations` で `SimpleAsyncTaskExecutorBuilder` が `virtualThreads(true)` と `taskDecorator(...)` を同時に受け取ります)。そのため `propagate-context: true` は仮想スレッドでも機能します。

一つ覚えておくべきことがあります。仮想スレッドは数十万個作れるので、**リクエスト単位のスナップショット取得コスト**も比例して増えます。非常に短い処理を大量に投げる構造では、伝播がむしろボトルネックになります。スナップショットは投入時点の状態のコピーであり、長く生きるタスクは古いtraceIdを持ち歩きます。これはバグではなく設計なので、長時間の処理(スケジューラ、バッチ)には伝播を使わず、そちらで新しいtraceを始めるのが正しい選択です。

### 4.4 それでも切れる三つ

- **自己呼び出し。** 同じクラス内で `@Async` メソッドを呼ぶとプロキシを通らず同期実行になります。traceは切れませんが、非同期でもありません。
- **`CompletableFuture.supplyAsync(fn)`。** executorを渡さないと `ForkJoinPool.commonPool` を使い、デコレータがありません。必ず第2引数でexecutorを渡します。
- **`new Thread(...)`、`Executors.newFixedThreadPool(...)`、`parallelStream()`。** いずれもBootのexecutorを通りません。

## 5. Kafka — トピックを越えるとtraceが新しく始まる

もっとも多い原因で、もっとも発見が遅れます。Spring Kafkaのobservationは**既定で無効**です。`KafkaTemplate` もリスナーコンテナも同じです。

```yaml
spring:
  kafka:
    template:
      observation-enabled: true
    listener:
      observation-enabled: true
```

```java
@Bean
ConcurrentKafkaListenerContainerFactory<String, OrderEvent> orderListenerFactory(
        ConsumerFactory<String, OrderEvent> cf) {
    var factory = new ConcurrentKafkaListenerContainerFactory<String, OrderEvent>();
    factory.setConsumerFactory(cf);
    factory.getContainerProperties().setObservationEnabled(true);
    return factory;
}
```

有効にするとこう動きます。`KafkaTemplate` が送信時にobservationを開き、Micrometer Tracingが**レコードヘッダに `traceparent` を注入**します。コンシューマはヘッダからコンテキストを取り出し、同じtrace_idの子spanを作ります。送信側はsend observation、受信側はlistener observationで、この二つが繋がって初めて「HTTPリクエスト → トピック → コンシューマ → DB」が一本の線になります。

知っておくべきことが三つあります。

- **送信spanはackまでです。** Spring Kafkaはプロデューサのコールバックでobservationを閉じます。したがって `linger.ms`、`acks=all`、ブローカーの応答時間がすべてspanの長さに入ります。送信spanが急に100ms伸びたら、アプリではなくバッチ設定を先に見てください。
- **バッチリスナーはバッチ単位で一つのspanです。** レコード単位のspanが必要なら `recordObservationsInBatch` を有効にしますが、それでもその観測がリスナーメソッドに伝播するわけではありません。
- **親がサンプリングされていなければコンシューマも保存しません。** parent-basedサンプラーの正常な動作です。コンシューマに `probability=1.0` を与えても、プロデューサが `00` で送っていれば復活しません。

### 5.1 リトライとDLTではtraceが切れて当然

ここは設計判断が要ります。レコードがリトライトピックやDLTへ移るとき、その送信は**失敗した時点の別の動作**であり、失敗した処理の続きではありません。すでに終わったコンシューマspanの子にはできません。フレームワークはヘッダを複製しますが(`kafka_dlt-original-topic`、`-offset` など)、それは「どこから来たか」であって「どのtraceだったか」ではありません。

実務でのやり方は二つです。

- **リンクとして残す。** 元の `traceparent` を独自ヘッダ(`x-origin-traceparent`)に保存し、DLT処理時にspan linkとして付けます。traceは繋がりませんが、「この失敗はあのtraceから来た」をバックエンドで辿れます。
- **業務キーで探す。** trace_idは追跡の便宜で、注文番号は契約です。DLTレコードに注文番号があれば、traceが切れても復旧できます。traceに依存した復旧ツールは、traceが失われた瞬間に無力になります。

### 5.2 Outboxを使うと送信時点がリクエストから離れる

Transactional Outboxを使うと送信者は別プロセスで、元のリクエストのtraceを知りません。ここを「traceが切れた」と直そうとするのは誤った方向です。**outboxの行にtraceコンテキストを保存**し、送信時に取り出して親やリンクに使うのが正解です。

```sql
ALTER TABLE outbox ADD COLUMN trace_parent text;   -- 送信時に使うコンテキスト
```

こうしておけば「注文API → outbox → 送信 → 決済コンシューマ」が一つのtraceで繋がり、送信が遅れても元のリクエスト時点が残ります。列一つを惜しんで追跡を諦めないでください。

## 6. ヘッドで切らず、テールで切る

ここからサンプリングです。冒頭の10%の問題に正面から向き合います。

**ヘッドサンプリング**はtraceの最初のspanで決めます。SDKが `probability` で決め、その判断が `trace-flags` に乗って全区間に広がります。利点はコストが予測でき実装が単純なこと。欠点は**判断時点で何も分からない**ことです。そのリクエストが3秒かかるのか、500を返すのか、例外を投げるのか分からないまま捨てるか残すかを決めます。だからエラーも成功と同じ割合で捨てられます。

**テールサンプリング**はtraceが終わった後に決めます。Collectorがtrace_idごとにspanを溜めておき、`decision_wait` が過ぎたらポリシーを評価します。エラーがあれば100%、2秒を超えれば100%、残りは5%。これで**エラーを一つも捨てずに、平常時のコストを5%まで下げられます。**

| | ヘッドサンプリング(SDK) | テールサンプリング(Collector) |
|---|---|---|
| 判断時点 | ルートspanの開始 | trace終了後 |
| 判断材料 | 確率一つ | エラー有無、レイテンシ、属性、ポリシー |
| エラー保持 | サンプリング比率の分だけ | ポリシーで100%にできる |
| コスト | アプリ内で即削減 | アプリ→Collector間はそのまま |
| メモリ | 不要 | trace単位のバッファが必要 |
| ルーティング制約 | 無し | 同じtraceは同じインスタンスへ |
| 実装コスト | プロパティ一行 | Collectorトポロジの設計 |

現実的な解は**両方の併用**です。アプリのSDKは潤沢に(1.0または0.3)しておき、実際の切断はCollectorで行います。アプリで10%に切ると、Collectorは捨てられた90%を取り戻せません。逆にアプリもCollectorも100%なら保存コストが爆発します。切る場所は一箇所であるべきで、それは**情報が最も多い場所**、つまりCollectorです。

### 6.1 サンプラーの選択(4.1から)

4.0にはサンプラーのプロパティが無く、内部的に `parentBased(traceIdRatioBased)` が固定です。4.1で `management.opentelemetry.tracing.sampler` が追加されました。

| 値 | 動作 |
|---|---|
| `always-on` | 全て残す |
| `always-off` | 全て捨てる(緊急停止用) |
| `trace-id-ratio` | `probability` の比率で残す。親を無視 |
| `parent-based-always-on` | 親の判断に従い、親が無ければ残す |
| `parent-based-always-off` | 親の判断に従い、親が無ければ捨てる |
| `parent-based-trace-id-ratio`(既定) | 親の判断に従い、親が無ければ `probability` |

本番で `parent-based-trace-id-ratio` を維持する理由は一貫性です。ゲートウェイが1%と決めたのに下流が100%で保存すると**traceが断片化し**、逆なら何も残りません。だからCollectorでテールサンプリングをするときは、アプリの `probability` を1.0へ上げて「全収集」に合わせます。そうすれば親の判断がすべて `01` になり、下流も一貫して収集します。

### 6.2 Collector構成 — 二段に分ける

テールサンプリングの唯一の必須条件は、**一つのtraceの全spanが同じCollectorインスタンスに届くこと**です。複数インスタンスに散ると、各インスタンスはtraceの一部だけを見て判断します。結果は「エラーがあるのに切られたtrace」や「末尾spanの無いtrace」です。静かに変なデータが溜まり、原因究明は非常に難しくなります。

解決策は手前でtrace_idによりルーティングすることです。OTel Collector Contribの `loadbalancingexporter` は既定で `traceID` をルーティングキーに使います(ハッシュリング、DNSベース)。一段目が受け取ってtrace_idで振り分け、二段目が実際にサンプリングします。

```mermaid
flowchart TB
  A1["order-service"] --> R["1段目 Collector<br/>otlp receiver"]
  A2["payment-service"] --> R
  R --> LB["loadbalancingexporter<br/>routing_key: traceID"]
  LB --> S1["2段目 Collector A<br/>tail_sampling"]
  LB --> S2["2段目 Collector B<br/>tail_sampling"]
  S1 --> BK["trace backend"]
  S2 --> BK
  S1 --> DR["破棄されたtrace"]
```

```yaml
# 1段目: 受け取って trace_id で振り分けるだけ
receivers:
  otlp:
    protocols:
      http:
      grpc:

exporters:
  loadbalancing:
    routing_key: traceID
    protocol:
      otlp:
        tls:
          insecure: true
    resolver:
      dns:
        hostname: tail-collector-headless.observability.svc.cluster.local
        port: 4317

service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [loadbalancing]
```

```yaml
# 2段目: trace単位でポリシーを評価する
processors:
  tail_sampling:
    decision_wait: 10s
    num_traces: 100000
    expected_new_traces_per_sec: 2000
    policies:
      - name: errors
        type: status_code
        status_code:
          status_codes: [ERROR]
      - name: slow
        type: latency
        latency:
          threshold_ms: 2000
      - name: baseline
        type: probabilistic
        probabilistic:
          sampling_percentage: 5

exporters:
  otlphttp:
    endpoint: http://tempo.observability.svc.cluster.local:4318

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [tail_sampling]
      exporters: [otlphttp]
```

ポリシーはORです。一つでも「残す」と言えば残ります。したがって上の構成は「エラー100%、2秒以上100%、残り5%」になります。`probabilistic` はtrace_idをハッシュするので、同じtraceはどのインスタンスでも同じ答えになります。

### 6.3 テールサンプリングの代償

無料ではありません。三つを先に計算します。

- **メモリ。** `decision_wait` の間traceを保持します。`num_traces`(既定50,000)が上限で、溢れると既定では最も古いtraceを捨てます。毎秒2,000 trace、平均20 span、spanあたり1KBなら、10秒待ちで約400MBです。Podのメモリ上限はこの値に合わせてください。
- **判断の遅延と切れた末尾。** `decision_wait` が10秒なのに12秒のリクエストがあると、最後のspanは判断後に届いて捨てられます。長いリクエストが多い系は `decision_wait` を伸ばすか、ルートspan到着後に早く決める `decision_wait_after_root_received` を併せて見ます。最近のバージョンには `sampling_strategy`(`trace-complete` / `span-ingest`)もあり、判断時点とメモリのバランスを調整できます。
- **属性名への依存。** ポリシーはspanの属性を読みます。4.2で `management.observations.conventions=open-telemetry` に変えると、`http.status_code` のような名前がOTelの安定規約に変わります。`ottl_condition` で属性名を直接書いたポリシーは、規約を変えた瞬間に静かに何も捕まえなくなります。ステータスコードは可能なら `status_code` のように**spanの状態**を見るポリシーが安全です。

## 7. 診断順序 — この順で見ればほぼ終わる

1. **trace_idはあるか。** レスポンスヘッダとログを見る。無ければ入口(フィルタ/コントローラ)でspanが始まっているか、`probability` が0でないか確認する。
2. **どこで切れたか。** traceが二つあるなら、その間のホップが原因。HTTPアウトバウンドなら `new` したクライアント、スレッドならデコレータ、トピックならobservation。
3. **親はサンプリングされたか。** `trace-flags` を見る。下流が100%なのに残らないなら親が `00`。
4. **Collectorまで届いたか。** debug exporterを一時的に付けて見る。アプリログにexporterの失敗が無いかも見る。キューが溢れるとspanは静かに捨てられる(`max-queue-size` 2048)。
5. **保存されたか。** テールポリシーで落ちたのか、判断待ちで失われたのか。「バックエンドに無い」と「収集されていない」は別問題。

## 8. まとめ — 決めるべきこと

1. **伝播形式を決める。** 新規はW3C。B3が残るなら移行期は `produce: w3c,b3` で両方出し、trace_id文字列での結合は諦める。
2. **クライアントはビルダーからだけ作る。** `new` は伝播を切るもっとも多い一行。
3. **アプリは潤沢に、切るのはCollectorで。** アプリの `probability` は1.0(または0.3以上)にし、エラーと遅延はテールで100%残す。
4. **スレッド境界に一行。** 4.1なら `spring.task.execution.propagate-context: true`、自前executorなら `ContextPropagatingTaskDecorator` のBean。仮想スレッドは代わりに解決してくれない。
5. **Kafkaはobservationを有効にする。** そしてリトライ・DLT・outboxでtraceが切れるのは欠陥ではなく構造。リンクと業務キーで繋ぐ。
6. **Collectorはアプリの近くに、trace単位でルーティング。** テールサンプリングはメモリと判断遅延を代償にエラー保持を買う。その計算をせずに導入すると「なぜtraceが切れるのか」に戻ってくる。

最後に一つ。分散トレーシングの目的はtraceをたくさん保存することではなく、**障害のあったその1リクエストを最後まで辿ること**です。その1本を残すには、エラーと遅延を基準に残す必要があり、そのためには判断を後ろへ倒します。サンプリングはコストを下げるつまみではなく、何を失うかを選ぶ決定です。エラーは失わないと先に決めれば、残りの数字はついてきます。
