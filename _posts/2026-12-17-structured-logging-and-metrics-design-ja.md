---
layout: post
title: "構造化ロギングとメトリクス実務設計：JSONログ・PIIマスク・AsyncAppender・カーディナリティ"
summary: "Spring Boot 4のECS構造化ログとフィールド調整、PIIマスクの3層、AsyncAppenderのドロップ既定値とMDC伝播、Prometheusの高カーディナリティ対策・ヒストグラム・Exemplarまで実務目線で整理します。"
image: /img/og/structured-logging-and-metrics-design-ja.png
image_alt: "構造化ロギングとメトリクス実務設計：JSONログ・PIIマスク・AsyncAppender・カーディナリティ"
category: 開発
lang: ja
ref: structured-logging-and-metrics-design
permalink: /ja/posts/structured-logging-and-metrics-design/
---

<dl class="facts">
  <div><dt>出力形式</dt><dd>ECS</dd></div>
  <div><dt>キュー</dt><dd>256</dd></div>
  <div><dt>ドロップ閾値</dt><dd>20%</dd></div>
  <div><dt>flush 上限</dt><dd>1s</dd></div>
</dl>

## 「注文番号でログが見つかりません」

午前2時、決済APIのp99が4秒を超えたというアラートが来ました。オンコール担当が最初に書いたのはこの一言です。

> 注文番号 `A8F2-1043` で検索したのに0件です。そもそもログが出ていないのでしょうか。

ログは出ていました。ただしこの形で。

```text
2026-12-17 02:11:07.421  INFO 7712 --- [http-nio-8080-exec-4] c.e.order.PaymentService : payment approved orderId=A8F2-1043 amount=12900
```

人には十分読めます。ところがログ基盤で `orderId:A8F2-1043` を検索すると0件です。`orderId` はフィールドではなくメッセージ文字列の一部だからです。同じ夜、さらに二つが露わになりました。

1. **カード番号が平文で残っていました。** 決済失敗のログがPGのレスポンス本文を丸ごと出しており、その中にPAN 16桁がありました。障害対応中に画面を共有して初めて見えました。
2. **数日後、メトリクスがPrometheusを止めました。** 「注文ごとの遅延を見たい」という要望で `orderId` をTimerのタグに入れたところ、シリーズ数が1日で200万を超え、スクレイプがタイムアウトし始めました。ログより先にメトリクスが落ちました。

三つの事故の原因は一つに集約されます。**ログとメトリクスを「書くもの」としてだけ設計し、「後から探す・集計するもの」として設計していなかった**ことです。本記事はその四つの地点 — 形式（構造化）、内容（マスク）、経路（非同期）、集計（カーディナリティ）— をSpring Boot 4、Micrometer、Logbackを前提に整理します。

トレースとの接続は[OpenTelemetry分散トレーシング実務設計](/ja/posts/opentelemetry-distributed-tracing-design/)、非同期境界のコンテキスト伝播は[Spring Boot 4 仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/)、終了時のログ欠損は[Graceful Shutdown実務設計](/ja/posts/graceful-shutdown-design/)、アラートの基準になるProbeは[Kubernetes Probeとリソース制限](/ja/posts/k8s-probes-and-resources-design/)、エラー応答に載せるトレースIDは[RFC 9457 Problem Details](/ja/posts/spring-boot-error-handling-problem-details/)と合わせて読むとつながります。

## 1. 構造化ロギング — プロパティ3行で終わる部分

### 1.1 Boot 4のネイティブ対応

Spring Boot 4は構造化ロギングをフレームワーク機能として取り込みました。追加のエンコーダライブラリなしで、プロパティだけでJSON出力になります。

```properties
spring.application.name=order-service
logging.structured.format.console=ecs
logging.structured.format.file=ecs
```

組み込みの形式は3つです。

| 形式 | id | 特徴 |
|---|---|---|
| Elastic Common Schema | `ecs` | フィールド名とネストがECS 8.11準拠。Elastic・OpenSearchへの投入に向く |
| Logstash | `logstash` | `@timestamp`・`@version`・`logger_name`・`level_value` などのフラットキー。古いパイプラインと互換 |
| Graylog GELF | `gelf` | `short_message`・`_process_pid` のようなアンダースコア接頭キー。Graylog向け |

`ecs` にすると1行がこう変わります。

```json
{"@timestamp":"2026-12-17T02:11:07.421138Z","log":{"level":"INFO","logger":"com.example.order.PaymentService"},"process":{"pid":7712,"thread":{"name":"http-nio-8080-exec-4"}},"service":{"name":"order-service"},"message":"payment approved","orderId":"A8F2-1043","ecs":{"version":"8.11"}}
```

なお `logstash-logback-encoder` をすでに使っている場合はバージョンを見てください。**9.0系はJackson 3（`tools.jackson.core`）を要求**し、8.x以下はJackson 2が前提です。Spring Boot 4はJackson 3なので、8.xのままだとエンコーダ初期化でクラス衝突が起きます。Boot 4の組み込み形式で足りるなら、依存自体を外すほうが簡単です。

### 1.2 フィールドになるもの、ならないもの

ECS出力でJSONフィールドになる入力は二つだけです。

- **MDC** — `MDC.put("orderId", id)`。キーと値の組がすべて最上位フィールドになります。
- **SLF4JのFluent API** — `log.atInfo().addKeyValue("orderId", id).log("payment approved")`。

```java
try (var ignored = MDC.putCloseable("orderId", orderId)) {
    log.atInfo()
       .addKeyValue("amount", amount)
       .addKeyValue("pg", "toss")
       .log("payment approved");
}
```

逆に、**メッセージ文字列に書いた `orderId=...` は構造化されません。** フォーマッタはメッセージを文字列として受け取るため、`log.info("payment approved orderId=" + id)` は `message` フィールドの中に残ります。第1章の最初の事故がまさにこれです。形式をJSONに変えても呼び出し側がそのままだと、検索は相変わらず効きません。**構造化ロギングのコストはプロパティではなく、呼び出し側を直す作業にあります。**

そのため移行は普通、二段階で行います。まず形式を有効にしてパイプラインがJSONを受け取れるようにし、次に「検索する値」の一覧（注文番号・会員識別子・リクエストID・テナント・状態遷移）を決め、その値だけをMDCやFluent APIへ移します。すべてのログを直そうとすると終わりませんが、検索一覧を決めれば概ね30〜50箇所に絞れます。

### 1.3 MDCの値はすべてString — 型の衝突

二つ目の罠は型です。MDCは `Map<String, String>` なので値は常に文字列です。ECSには数値であるべきフィールドがあり、その名前をMDCキーにすると仕様から外れます。

- `url.port` はECSでは `long` です。MDC経由では `"url.port":"8080"` となり、Elastic側のマッピングと衝突します。
- `http.response.status_code` や `source.port` など数値フィールドでも同じことが起きます。

これは既知の未解決issueです（spring-boot #49270、`ECS structured logging logs some ECS fields with incorrect types`、2026年12月時点でopen）。実務的な対応は三つです。

1. **ECSの予約フィールド名をMDCキーに使わない。** `url.port` ではなく `app.server.port` のように自前の名前空間を使います。最も安く安全です。
2. **`logging.structured.ecs.service.*` のような公式プロパティでだけECSフィールドを埋める。** 数値フィールドを手で作る場面が減ります。
3. どうしてもECSフィールドをそのまま使うなら、`StructuredLogFormatter`（Logbackなら `ILoggingEvent` ジェネリクス）や `JsonWriterStructuredLogFormatter` を拡張して数値型で直列化します。

### 1.4 フィールド調整 — exclude / rename / add

投入先が期待する名前が違うとき、XMLを触らずプロパティで調整します。

| プロパティ | 役割 | 例 |
|---|---|---|
| `logging.structured.json.include` / `exclude` | 特定パスの出し入れ | `exclude=log.level` |
| `logging.structured.json.rename` | メンバー名の変更 | `rename.process.id=procid` |
| `logging.structured.json.add` | 固定フィールドの追加 | `add.corpname=mycorp` |

```properties
logging.structured.json.exclude=log.level
logging.structured.json.rename.process.id=procid
logging.structured.json.add.corpname=mycorp
logging.structured.ecs.service.name=order-service
logging.structured.ecs.service.version=4.2.0
logging.structured.ecs.service.environment=production
logging.structured.ecs.service.node-name=order-7d9f
```

`ecs.service.name` は未指定なら `spring.application.name`、`version` は `spring.application.version` を使います。より複雑な変換が必要なら `StructuredLoggingJsonMembersCustomizer` を実装し、`logging.structured.json.customizer` で登録します。

### 1.5 スタックトレースはコストである

例外が出るとスタックトレース全体がJSON文字列として入ります。100フレームの例外が毎秒数十件出ると、保存コストとパーサの負荷が本文より大きくなります。Boot 4はこれをプロパティで調整できます。

| プロパティ | 値 | 用途 |
|---|---|---|
| `logging.structured.json.stacktrace.root` | `first` / `last` | 原因を先頭に置くか（Java既定は `last`） |
| `logging.structured.json.stacktrace.max-length` | 文字数 | 1フィールドの最大長 |
| `logging.structured.json.stacktrace.max-throwable-depth` | フレーム数 | 共通・抑制フレームを含む上限 |
| `logging.structured.json.stacktrace.include-common-frames` | `true` / `false` | `java.base` などの共通フレームを残すか |
| `logging.structured.json.stacktrace.include-hashes` | `true` / `false` | スタックトレースのハッシュフィールドを追加 |

実務で効くのは `include-hashes` です。同じコード経路の同じ例外はハッシュが一致するので、ハッシュで束ねて「今回のデプロイ後に増えた例外グループ」を数えられます。全文比較よりはるかに安く、ダッシュボードでグループ別件数を出せます。ただしハッシュだけでは原文を追えないため、**原文はサンプリングした経路（ファイルや低保存期間のバケット）に置き、集計はハッシュで**行う構成が安全です。プリンタ自体を差し替えるには `StackTracePrinter` を実装して `logging.structured.json.stacktrace.printer` に指定し、ログ基盤の既定出力に戻すなら `logging-system` を入れます。

### 1.6 独自のlogback-spring.xmlで黙って無視されるもの

`logback-spring.xml` でappenderを自分で定義すると、Bootの既定構成を**置き換え**ます。このとき `<encoder>` を従来の `PatternLayout` のままにすると、`logging.structured.format.*` は何の効果も持ちません。エラーも出ません。構造化出力を保つにはエンコーダを差し替え、システムプロパティを渡します。

```xml
<appender name="CONSOLE" class="ch.qos.logback.core.ConsoleAppender">
  <encoder class="org.springframework.boot.logging.logback.StructuredLogEncoder">
    <format>${CONSOLE_LOG_STRUCTURED_FORMAT}</format>
    <charset>${CONSOLE_LOG_CHARSET}</charset>
  </encoder>
</appender>
```

`CONSOLE_LOG_STRUCTURED_FORMAT`・`FILE_LOG_STRUCTURED_FORMAT` は、Bootが `logging.structured.format.console`・`file` から移すシステムプロパティです。独自構成でこれを渡さないと形式が空になり、JSONではなく空行が出ることがあります。AsyncAppenderを挟むときも同じエンコーダを子appenderに付けます。

### 1.7 無停止でログレベルを変える

「このパッケージだけ5分間DEBUG」はデプロイなしで行う必要があります。Actuatorの `loggers` エンドポイントがその役目です。

```bash
curl -X POST http://localhost:8080/actuator/loggers/com.example.order \
  -H 'Content-Type: application/json' \
  -d '{"configuredLevel":"DEBUG"}'
```

複数のロガーをまとめて上下させるには `logging.group` を使います。`web`・`sql` グループはBootが定義済みです。

```properties
logging.group.payment=com.example.order.payment,com.example.pg.client
logging.level.payment=debug
```

注意点は二つ。第一に、このエンドポイントは**ログレベルを変える権限**なので外部に公開しません（社内網・認証必須）。第二に、DEBUGを有効にするとその経路のログ量が数十倍になり、第3章のAsyncAppenderドロップが始まります。レベルを上げるときはキューとドロップ指標を同時に見ます。

```mermaid
flowchart TD
  A["ログ呼び出し<br/>MDC・Fluent API"] --> B["StructuredLogFormatter<br/>ecs・logstash・gelf"]
  B --> C["stdoutに1行JSON"]
  C --> D["収集基盤<br/>Fluent Bit・Vector・OTel Collector"]
  D --> E["パースとマスク再検証"]
  E --> F["保存・検索"]
  A -.->|"メッセージ文字列のキー=値"| G["messageフィールドに残り<br/>検索フィールドにならない"]
```

## 2. PIIとシークレット — マスクはどこに置くか

### 2.1 正規表現マスクだけでは漏れる理由

ログ基盤に正規表現マスクを入れる構成はよくあります。悪くはありませんが、それだけでは三箇所から漏れます。

1. **表記の揺れ。** `1234-5678-9012-3456`、`1234 5678 9012 3456`、`1234567890123456` をすべて拾うにはパターンが増え、全角文字やURLエンコードで入ってくると一つずつ抜けます。
2. **スタックトレースと例外メッセージ。** メッセージだけマスクして `throwable` 文字列をそのままにすると、PGのレスポンス本文が例外メッセージに載った瞬間にカード番号が戻ります。`%ex` や構造化出力の例外フィールドも同じマスク経路を通す必要があります。
3. **コストとReDoS。** すべての行に複雑な正規表現を回すと収集基盤のCPUが先に落ち、バックトラックの大きいパターンは入力一つでパイプラインを止められます。

### 2.2 根本原則 — ログになる前に隠す

方向は一つです。**マスクはパイプラインではなく、値を作るところで。** Spring Boot側のissueでも同じ答えが出ています。ログバックエンドで正規表現で消すより、そもそも `toString()` が機微な値を出さないようにする、という方向です。

```java
public record CardNumber(String value) {

    @Override
    public String toString() {
        return "CardNumber(**** **** **** " + value.substring(value.length() - 4) + ")";
    }
}
```

こうしておけば、誰かが誤って `log.info("card={}", card)` と書いても原文は出ません。生の文字列を持ち回る構造では、呼び出し箇所が一つ間違うだけで漏れます。値オブジェクトにできない外部ライブラリのレスポンスなら、ログ直前にマスク済み表現へ変換するアダプタを置き、**元のオブジェクトをログ引数に渡さない**という規約をレビューに入れます。

### 2.3 二層目 — フォーマッタ段のマスク

値オブジェクトを直せない領域（フレームワークのログ、外部クライアントのログ）が残ります。ここに防衛線をもう一本置きます。

| 対象 | パターン例 | 処理 |
|---|---|---|
| JWT・Bearerトークン | `Bearer\s+[A-Za-z0-9._-]{20,}`、`eyJ[A-Za-z0-9._-]{10,}` | 先頭8文字だけ残してマスク |
| Authorization・APIキーのヘッダ | `(?i)authorization\s*[:=]\s*\S+` / `(?i)x-api-key\s*[:=]\s*\S+` | 値全体をマスク |
| URLの資格情報 | `://[^:/\s]+:[^@/\s]+@` | パスワード部分だけマスク |
| カード番号（PAN） | 区切り付き13〜19桁、Luhn通過 | 中央をマスク |
| 住民登録番号（韓国） | `\d{6}-?[1-4]\d{6}` | 後半をマスク |
| DB接続文字列 | `(?i)password=[^;&\s]+` / `(?i)pwd=[^;&\s]+` | 値をマスク |

実装箇所は二つです。Logbackの `MessageConverter` を継承して `convert()` でマスクする方法（パターンレイアウトと構造化エンコーダの両方に効きます）と、`StructuredLoggingJsonMembersCustomizer` でJSONメンバー段階で消す方法です。前者はメッセージ文字列まで、後者はフィールド段階まで覆います。**両方を入れ、「スタックトレースもマスクされる」ことをテストで確認**するのが要点です。カード番号を含む例外をわざと投げるテストを一つ置けば、この防衛線が静かに切れるのを防げます。

### 2.4 コンテナではファイルをtailしない

Kubernetesでログをファイルに書き、サイドカーがtailする構成は管理対象が一つ増えます。ローテーション、inodeの入れ替わり、Pod終了時の欠損をそれぞれ扱う必要があり、アプリがノードのディスクを埋める事故も起きます。標準は**stdoutに1行JSON**です。ノード上の収集基盤（Fluent Bit・Vector・OTel Collector）が読んでパイプラインへ送り、マスクの再検証もそのパイプラインで行います。

ここで順序が重要です。**アプリケーションでマスクしてから出し、収集基盤でもう一度検証**します。収集側のルールだけを信じると、そのルールが変わる日に原文がストレージに残り、アプリだけを信じるとフレームワークが出すログが抜けます。パイプラインの最後に「PANパターン・JWTパターンが0件か」を数えるカウンタを置けば、マスクが破れた瞬間をアラートで捕まえられます。

```mermaid
flowchart TD
  A["値の生成<br/>値オブジェクトのtoStringでマスク"] --> B["ログ呼び出し<br/>原文を引数に渡さない"]
  B --> C["フォーマッタ・コンバータ<br/>正規表現の2次マスク"]
  C --> D["スタックトレース・例外フィールド<br/>同じマスク経路"]
  D --> E["収集パイプライン<br/>パターン再検証"]
  E --> F["保存・照会"]
  E -.->|"0件でなければ"| G["アラート"]
```

## 3. AsyncAppender — 非同期で得るものと静かに失うもの

### 3.1 なぜ有効にするのか、何を失うのか

ログI/Oは要求スレッドで起きます。ディスクが遅い、あるいは収集基盤への経路が詰まると、ログを書く瞬間に要求が止まります。`AsyncAppender` はイベントをキューに積み、ワーカースレッドに書かせることで、この遅延を要求経路から外します。代わりに**損失を前提とした**appenderです。

| 属性 | 既定値 | 意味 |
|---|---|---|
| `queueSize` | **256** | `BlockingQueue` の容量（イベント数） |
| `discardingThreshold` | キューの **20%**（256なら51） | 残量がこれを下回ると `TRACE`・`DEBUG`・`INFO` を捨て、`WARN`・`ERROR` だけ残す。`0` なら全量保持 |
| `neverBlock` | **false** | キューが満杯ならアプリケーションスレッドがブロック。`true` ならメッセージを捨ててブロックしない |
| `includeCallerData` | **false** | クラス・メソッド・行番号の抽出（スタックウォーク）をしない |
| `maxFlushTime` | **1000ms** | 終了時のフラッシュ待ち上限。`0` なら全量フラッシュまで待つ |

`neverBlock=false` の挙動を正確に理解する必要があります。キューが満杯になると、アプリケーションスレッドは**空きができるまで止まります。** つまり負荷が高いとき、非同期ロギングは「疑似同期」に戻ります。これは設計された動作で、ログを失わない代わりに遅延を受け入れる側です。

### 3.2 損失が問題になるログ

問題は `discardingThreshold` が**レベルだけを見て**捨てる点です。決済の状態遷移、権限変更、削除要求といった監査ログが `INFO` なら、トラフィックが集中した瞬間にまさにそのログが先に消えます。障害時に監査ログがない、という最悪の組み合わせです。

対応は二方向です。

- **監査ログを別appenderに分ける。** 同じイベントをドロップするAsyncAppenderに入れず、同期appender（別ファイルまたは別トピック）へ送ります。遅くなる可能性があるので、監査対象は最小限に絞ります。
- **監査ログ専用のロガーに `discardingThreshold=0` のappenderを付ける。** レベルを上げるのは意味を歪めるので、ロガー分離のほうが筋が良いです。

どちらを選んでも**ドロップを観測**します。Logbackはドロップ件数を既定では出さないので、`Appender` を包んで閾値到達とドロップをカウンタに上げるか、キュー残量をゲージとして出します。「なぜログがないのか」を後から追うより、ドロップカウンタが0でない瞬間を知るほうがはるかに安く済みます。

### 3.3 キューサイズは処理量ではなくバーストで決める

256は小さいです。アプリケーションスレッドが200本あるサービスで毎秒数千件が瞬間的に出れば、キューはミリ秒で埋まります。キューの大きさは `ログ発生率 × ワーカーが詰まりうる時間` で見積もります。例えば毎秒2,000件、収集基盤の遅延が200msなら最低400枠です。余裕を2倍に取って800〜1,000にする構成が一般的です。

キューを増やすとヒープを使います。イベント一つがメッセージ・MDC・例外を抱えるので、10,000枠のキューは数十MBを確保しえます。ヒープ圧迫がOOMへ向かう経路は[JVMメモリとGC実務チューニング](/ja/posts/jvm-gc-memory-tuning-design/)に整理しました。**キューサイズとヒープ予算は同時に決める**必要があります。

### 3.4 MDCとTraceIdはスレッドを越えない

`AsyncAppender` 自体はMDCを複製します（イベント生成時点のMDCスナップショットを持ちます）。問題はその手前、**アプリケーションがスレッドを渡す地点**です。

- `@Async` に渡した処理は新しいスレッドで動き、そのスレッドのMDCは空です。
- 仮想スレッドは要求ごとに作られるので、`ThreadLocal` ベースのMDCは自動では付いてきません。
- Reactorのチェーンはスケジューラスレッドを移りながらコンテキストを失います。

Spring Boot 4.1からは `spring.task.execution.propagate-context=true` で `@Async` 実行器の境界のコンテキスト伝播を有効にできます。それ以前、あるいはより細かく制御するなら、Micrometer Context Propagationの `ContextPropagatingTaskDecorator` を実行器に付けます。

```java
@Bean
TaskDecorator loggingContextDecorator() {
    return new ContextPropagatingTaskDecorator();
}
```

これが抜けると非同期処理のログに `traceId`・`tenantId` がなく、「どの要求が出したログか」を永遠に知ることができません。トレース側の伝播規則は[OpenTelemetry分散トレーシング実務設計](/ja/posts/opentelemetry-distributed-tracing-design/)に、仮想スレッドの落とし穴は[Spring Boot 4 仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/)に整理しています。

### 3.5 終了時に最後のログが消える場所

`maxFlushTime` は終了時のフラッシュ待ち上限です。1,000msを超えて処理されなかったイベントは捨てられます。そして終了中には**最も重要なログが出ます** — 終了理由、処理中だった要求、コネクション解放の失敗。これが失われると次の障害分析が最初からやり直しになります。

終了予算の中で順序を合わせる必要があります。SIGTERM → トラフィック遮断 → 進行中の要求完了 → ロガーコンテキスト停止（フラッシュ）→ プロセス終了。Kubernetesは `terminationGracePeriodSeconds` が切れるとSIGKILLを送るので、フラッシュ時間が予算内に収まらなければなりません。順序と予算の計算は[Graceful Shutdown実務設計](/ja/posts/graceful-shutdown-design/)を参照してください。

```mermaid
flowchart TD
  A["アプリケーションスレッド"] --> B{"キュー残量が20%超?"}
  B -->|"はい"| C["キューに積む"]
  B -->|"いいえ"| D{"レベルがWARNかERROR?"}
  D -->|"はい"| C
  D -->|"いいえ"| E["TRACE・DEBUG・INFOをドロップ"]
  C --> F["ワーカースレッドが取り出す"]
  F --> G["コンソール・ファイルappender"]
  C --> H{"キューが満杯?"}
  H -->|"neverBlock=false"| I["アプリケーションスレッドがブロック"]
  H -->|"neverBlock=true"| E
```

## 4. メトリクス — タグ一つが数百万シリーズになる場所

### 4.1 タグは次元ではなく時系列

メトリクス名とタグの組み合わせ一つが時系列一つです。`http.server.requests` に `uri=/orders/A8F2-1043` を入れると注文ごとにシリーズが一つ増えます。1日10万注文なら10万シリーズ、照会APIまで含めれば数百万です。すると三つが順に崩れます。

1. **JVMヒープ** — MicrometerレジストリがMeterオブジェクトを保持するので、アプリのヒープが先に増えます。
2. **スクレイプ** — 応答本文が大きくなりタイムアウトが発生し、メトリクスが丸ごと欠ける区間が出ます。
3. **PrometheusのTSDB** — ヘッドブロックのメモリとカーディナリティ上限に触れ、無関係なアラートまで揺れます。

冒頭の三つ目の事故はこの順で進みました。

### 4.2 防御は3段階 — 正規化、検出、上限

| 段階 | 手段 | 役割 |
|---|---|---|
| ① 正規化 | テンプレートURI、カテゴリ化 | `/orders/{id}`、`outcome=CLIENT_ERROR`、`status=4xx` のように値集合を閉じる |
| ② 検出 | `HighCardinalityTagsDetector` | 同名のMeter数が閾値を超えたら通知 |
| ③ 上限 | `MeterFilter.ignoreTags`、`maximumAllowableTags` | タグ自体を捨てるか個数を制限 |

`HighCardinalityTagsDetector` は「同名のMeter数」を数える方式なので、タグが無限に増える状況を早く捕まえます。

```java
registry.config().withHighCardinalityTagsDetector(r ->
    new HighCardinalityTagsDetector.Builder(r)
        .threshold(1000)
        .delay(Duration.ofMinutes(5))
        .highCardinalityMeterInfoConsumer(info ->
            log.warn("high cardinality meter name={} count={}", info.getName(), info.getCount()))
        .build());
```

上限は**安全網であり解決策ではありません。** `maximumAllowableTags` は超えた瞬間にそのMeterを拒否するので、ダッシュボードからその指標が静かに消えます。根本解決はタグを外すか値を正規化することです。

```java
registry.config()
    .meterFilter(MeterFilter.ignoreTags("userId", "requestId", "traceId"))
    .meterFilter(MeterFilter.maximumAllowableTags(
        "http.server.requests", "uri", 100, MeterFilter.deny()));
```

正規化はHTTP計装で特に重要です。SpringのObservationは既定で**テンプレートパス**（`/orders/{id}`）を使いますが、カスタムフィルタやプロキシ経由の経路で実際のURIが入る場合があります。タグを自分で付けるコードでは `uri` に生のパスを絶対に入れず、ユーザー入力をタグ値にするのも同じ理由で禁止です。

高いカーディナリティの値が本当に必要なら、メトリクスではなく**ObservationのhighCardinalityKeyValue**で送ります。この値はメトリクスのタグにはならず、トレースとログにだけ行きます。

```java
observation.highCardinalityKeyValue("orderId", orderId);
```

### 4.3 クライアント側パーセンタイルは合算できない

p95遅延をグラフにしたくて `publishPercentiles(0.95)` を有効にする構成はよくあります。これは**各インスタンスが自分のp95を計算して送る**方式です。問題は集計です。

- Pod 10本がそれぞれのp95を送ります。Prometheusで平均すると「p95の平均」であり、全要求のp95ではありません。
- トラフィックがPodごとに違うと誤差が広がり、遅いPod一つのp95が平均に埋もれます。
- 「p95 > 500ms」でアラートを張ると、Pod一つが極端に遅くても平均が低いので鳴りません。

集計・アラート用の指標は**サーバー側で計算されるヒストグラム**を使います。

```java
Timer.builder("order.payment.duration")
     .publishPercentileHistogram()
     .serviceLevelObjectives(Duration.ofMillis(100), Duration.ofMillis(300), Duration.ofMillis(1000))
     .minimumExpectedValue(Duration.ofMillis(1))
     .maximumExpectedValue(Duration.ofSeconds(10))
     .register(registry);
```

`publishPercentileHistogram()` はMicrometerが定めたバケット集合を出します。既定の生成器は**276バケット**を作りますが、Micrometerは `minimumExpectedValue`〜`maximumExpectedValue` の範囲内のものだけを出します。タイマーの既定範囲（1ms〜1分）では**73個**になります。範囲を狭めるとバケットが減り、精度とメモリが同時に調整されます。

Prometheusではこのバケットで `histogram_quantile()` を使います。

```promql
histogram_quantile(0.95,
  sum by (le) (rate(order_payment_duration_seconds_bucket[5m])))
```

Podごとに出たバケットをまず `sum by (le)` で合算し、その後にパーセンタイルを計算するのが要点です。この順序で初めて「全体のp95」になります。SLOバケットを併せて入れると「300ms以内の割合」を別計算なしで出せます。

### 4.4 Exemplar — カーディナリティを増やさずトレースへ渡る

ヒストグラムだけでは「いつ遅かったか」は分かっても「どの要求が遅かったか」は分かりません。Exemplarは時系列の**値**にトレースIDを付ける仕組みです。ラベルではなく値に付くので、カーディナリティは増えません。

条件は三つです。

1. **OpenMetrics形式でスクレイプ**すること。Prometheusのテキスト形式にExemplarはありません。
2. トレースが有効であること（現在のspanの `trace_id`・`span_id` を読むため）。
3. Boot 4.0以降では `PrometheusExemplarsAutoConfiguration` が自動構成で入ること。

```text
order_payment_duration_seconds_bucket{le="0.3"} 41.0 # {span_id="9c1f...",trace_id="4b8e..."} 0.284 1765921
```

スクレイプ設定で `Accept: application/openmetrics-text; version=1.0.0` を送る必要があります。このヘッダがないとBootのPrometheusエンドポイントは通常テキストで応答します。対象範囲は `management.tracing.exemplars.include`（`none`・`sampled-traces`・`all`）で調整します。**Prometheusは `all` をサポートしない**ため、`all` を入れると起動時に設定例外になります。サンプリングされたトレースだけを付ける `sampled-traces` が運用の既定値です。

効果は障害対応で大きいです。Grafanaでp95のスパイクを見て、その点のExemplarをクリックすれば同じ時刻のトレースへ移動できます。タグを増やさずに「どの要求か」まで届く唯一の方法です。

```mermaid
flowchart TD
  R["要求処理"] --> T["Timer record"]
  T --> P["publishPercentiles<br/>Podごとのp95・合算不可"]
  T --> H["publishPercentileHistogram<br/>バケット73個"]
  H --> Q["histogram_quantile<br/>全体のp95"]
  H --> E["Exemplar<br/>trace_id・span_id"]
  E --> X["スパイクからトレースへ移動"]
  P -.->|"p95の平均"| Y["アラートが遅れる"]
```

## 5. 何をどこに残すかを決める表

道具を全部有効にしても「何を残すか」がなければ、ログは雑音になりメトリクスは空白になります。判断基準は問いの形です。

| 問い | 置き場所 | 理由 |
|---|---|---|
| 「この注文はどう処理されたか」 | ログ（構造化フィールド） | 個別の履歴が必要。1件の照会はメトリクスでは不可能 |
| 「今のエラー率はいくつか」 | メトリクス | 集計・アラートにはタグ集合が閉じている必要がある |
| 「この要求はどこで遅かったか」 | トレース | 区間分解はspanの役割 |
| 「監査対象の変更があったか」 | ログ（分離appender） | 保存期間と完全性が異なる |
| 「このデプロイ後に新しい例外が増えたか」 | ログ（スタックハッシュ） | グルーピングはハッシュが安い |

同じ事実を三箇所すべてに残しません。**ログは事実、メトリクスは集計、トレースは経路**です。役割を混ぜると冒頭の三つの事故が戻ってきます。ログに集計をさせればカーディナリティが破綻し、メトリクスに個別事象を問えばタグが破綻し、トレースに全量保存を求めればコストが破綻します。

`application.yml` 一つにまとめるとこうなります。

```yaml
spring:
  application:
    name: order-service
  task:
    execution:
      propagate-context: true      # Boot 4.1+

logging:
  structured:
    format:
      console: ecs
      file: ecs
    ecs:
      service:
        environment: production
    json:
      stacktrace:
        root: first
        max-throwable-depth: 30
        include-common-frames: false
        include-hashes: true
  level:
    root: info
    com.example.order: info

management:
  tracing:
    sampling:
      probability: 0.1
    exemplars:
      include: sampled-traces
  endpoints:
    web:
      exposure:
        include: health,info,prometheus,loggers
```

`sampling.probability` が低いとトレースは減りますが、Exemplarもその分だけ稀になります。障害時点の標本を残すにはヘッドサンプリングだけでは足りず、テールサンプリングが必要です。その構成は[OpenTelemetry分散トレーシング実務設計](/ja/posts/opentelemetry-distributed-tracing-design/)に整理しました。

## 6. まとめ — 四層のチェックリスト

- **形式** — `logging.structured.format.console=ecs` を有効にし、検索する値だけをMDC・Fluent APIへ移す。メッセージ文字列の `キー=値` はフィールドにならない。独自の `logback-spring.xml` を使うなら `StructuredLogEncoder` と `${CONSOLE_LOG_STRUCTURED_FORMAT}` を明示する。
- **内容** — 値オブジェクトの `toString()` で先に隠し、フォーマッタ・コンバータでもう一度マスクし、スタックトレースも同じ経路を通す。コンテナはstdout＋収集基盤での再検証。マスクが破れたか数えるカウンタを置く。
- **経路** — `AsyncAppender` の既定値は損失前提（`queueSize` 256、残量20%でINFO以下をドロップ、`neverBlock` がfalseならブロック）。監査ログは分離し、キューはバーストとヒープ予算で決め、終了時フラッシュを予算内に収める。
- **集計** — タグは閉じた集合だけ。テンプレートURIとカテゴリ化で正規化し、`HighCardinalityTagsDetector` で検出し、`MeterFilter` の上限は安全網としてのみ使う。アラート・集計用のパーセンタイルはヒストグラムで出し、`sum by (le)` の後に `histogram_quantile()` を使う。個別の要求はExemplarでトレースへつなぐ。

この四層はこの順で直すのが良いです。形式がなければ他は検索できず、マスクがなければ形式を有効にした瞬間に機微情報がより検索しやすい状態になります。そして構造化ログを有効にした初日、**何が書かれているかを一度は目で追う**べきです。カード番号がそこにある確率は、思ったより高いです。
