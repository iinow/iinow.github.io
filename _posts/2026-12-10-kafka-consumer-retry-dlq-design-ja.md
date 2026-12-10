---
layout: post
title: "KafkaコンシューマーのリトライとDLQの実務設計：Poison Pill・順序保証・KIP-848リバランス"
summary: "リトライを入れたら5分おきにリバランスが走り、DLTには誰も読めないバイト列が溜まっていく。デシリアライズ失敗がErrorHandlerに届かない理由、ブロッキングとノンブロッキングのトレードオフ、Spring for Apache Kafka 4.xで静かに変わった既定値、そしてKafka 4.0に上げてもKIP-848が有効にならない理由をコードと設定で整理します。"
image: /img/og/kafka-consumer-retry-dlq-design-ja.png
image_alt: "KafkaコンシューマーのリトライとDLQの実務設計：Poison Pill・順序保証・KIP-848リバランス"
category: 開発
lang: ja
ref: kafka-consumer-retry-dlq-design
permalink: /ja/posts/kafka-consumer-retry-dlq-design/
---

<dl class="facts">
  <div><dt>既定のリトライ</dt><dd>10<small>回（0ms間隔）</small></dd></div>
  <div><dt>max.poll.interval.ms</dt><dd>300000<small>5分</small></dd></div>
  <div><dt>@RetryableTopic</dt><dd>3<small>回試行</small></dd></div>
  <div><dt>group.protocol</dt><dd>classic<small>クライアント既定</small></dd></div>
</dl>

## 「リトライを入れたら5分おきにリバランスが走る」

注文イベントのコンシューマーが、ときどき失敗します。在庫サービスが一瞬タイムアウトを返す場合です。そこでリトライを入れました。

```java
factory.setCommonErrorHandler(new DefaultErrorHandler(
        new DeadLetterPublishingRecoverer(kafkaTemplate),
        new ExponentialBackOff(1000, 2.0)));   // 1秒、2秒、4秒、8秒 …
```

デプロイの翌日、コンシューマーのログに5分おきにこれが出ました。

```
Membership in group order-consumer has been lost, re-joining
```

原因は二つ重なっていました。バックオフが伸びるにつれて1レコードに留まる時間が `max.poll.interval.ms`（既定300,000ms＝5分）を超え、その間 `poll()` が一度も呼ばれていませんでした。ブローカーはそのコンシューマーを死んだと判断してグループから外します。パーティションは別のインスタンスへ移り、移った先でも同じレコードに同じ時間を使い、また追い出されます。リトライが長引くほど**リバランスが頻繁に回る**構造です。

DLTもきれいではありませんでした。そこに積まれたレコードの値はJSONではなく、30バイトのバイナリでした。リプレイしようとして開いても、人間には読めません。

この記事はその二つを含め、Kafkaコンシューマーのリトライを実務で入れるときに繰り返し出会う論点を整理します。

前の記事の続きです。リトライ方針そのもの（回数・間隔・ジッター）の計算は[サーキットブレーカーとリトライの実務設計](/ja/posts/circuit-breaker-and-retry-design/)、DLTで失敗を先送りしたあとの重複処理のルールは[API冪等キーの実務設計](/ja/posts/idempotency-key-design/)、失敗を失わずに追い出す構造は[Transactional Outboxパターン](/ja/posts/transactional-outbox-pattern/)で扱いました。

## 1. 失敗は二か所で起きる

リトライを設計する前に、失敗がどこで起きたかを分ける必要があります。Kafkaコンシューマーで例外は二つの地点から出て、それぞれ別の扉から出ていきます。

**一つ目は `poll()` の内側。** レコードのバイト列をオブジェクトに変える処理は、`poll()` が戻る前に終わります。ここで失敗するとリスナーは呼ばれず、`ErrorHandler` も呼ばれません。例外が `poll()` を突き抜けてコンテナのスレッドで飛ぶからです。

**二つ目はリスナーの内側。** オブジェクトは正常にできたが、処理ロジックが失敗した場合。この例外はリスナー → コンテナ → `ErrorHandler` と渡り、設定したリトライ・DLTの経路を通ります。

この区別が重要なのは、一つ目の場合、**リトライ設定が一度も実行されない**からです。ブロッキングもノンブロッキングも、致命的例外の分類も、すべてリスナーの後ろにあります。

```mermaid
flowchart TB
  P["poll()"] --> D{"バイト列をオブジェクトにできたか"}
  D -->|"失敗"| E["リスナーは呼ばれない<br/>例外が poll() の外へ"]
  E --> F["リトライ設定をすべて迂回"]
  D -->|"成功"| L["リスナー実行"]
  L --> T{"例外の分類"}
  T -->|"致命的6種"| F2["Recovererへ直行<br/>リトライなし"]
  T -->|"一時的な障害"| S{"リトライ方式"}
  S -->|"Blocking"| B["同じパーティションで seek<br/>スレッドが待つ"]
  S -->|"Non-Blocking"| N["-retry トピックへ転送<br/>オフセットはコミット"]
  B --> R{"試行回数は残っているか"}
  N --> R
  R -->|"残りあり"| L
  R -->|"使い切り"| F2
  F2 --> DL["DLTへ発行"]
```

## 2. Poison Pill — デシリアライズ失敗はErrorHandlerに届かない

実務で最も多い事故です。誰かがスキーマの違うメッセージをトピックに流します。プロデューサーのバグかもしれないし、別チームが同じトピックに書いたのかもしれないし、Avroスキーマが進化している途中なのかもしれません。

普通の `JacksonJsonDeserializer` をそのまま使うと、こうなります。

1. `poll()` がそのレコードを取る。
2. デシリアライザーが `SerializationException` を投げる。
3. `KafkaConsumer` がそれを `RecordDeserializationException` で包み、`poll()` の外へ投げる。
4. **オフセットは進まない。** 次の `poll()` が同じレコードをまた取る。
5. 2番に戻る。

コンテナは死にません。ログだけが繰り返し出ます。こちらのほうが厄介です。そのパーティションはそのオフセットに留まり続け、後ろに積まれた正常なメッセージは一件も処理されません。コンシューマーラグは右肩上がりで、アラートがなければ翌日に気づきます。

### 2.1 ErrorHandlingDeserializerで例外をデータに変える

解決策はデシリアライザーを一層包むことです。`ErrorHandlingDeserializer` は委譲先が失敗しても**例外を投げず**、`null` の値と、原因・元のバイト列をヘッダーに入れたレコードを正常に返します。

```yaml
spring:
  kafka:
    consumer:
      bootstrap-servers: localhost:9092
      key-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      value-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      properties:
        "[spring.deserializer.key.delegate.class]": org.apache.kafka.common.serialization.StringDeserializer
        "[spring.deserializer.value.delegate.class]": org.springframework.kafka.support.serializer.JacksonJsonDeserializer
        "[spring.json.value.default.type]": com.example.order.OrderEvent
        "[spring.json.trusted.packages]": com.example
```

これで `poll()` は成功します。レコードリスナーであれば、コンテナがそのヘッダーを見て**リスナーを呼ばずに** `ErrorHandler` へ渡します。`DeserializationException` は致命的例外に分類されるので、リトライせずにRecoverer（＝DLT）へ送られます。同じレコードに留まっていたパーティションも次のオフセットへ進みます。

ここで一つ覚えておく必要があります。**`null` の値がリスナーに届く場合がある**ということです。バッチリスナーがそれです。

### 2.2 元のバイト列をDLTへ送るにはシリアライザーを分ける

`DeadLetterPublishingRecoverer` は失敗したレコードをほぼそのまま発行します。デシリアライズに失敗したレコードなら `value()` は `byte[]` です。ところがDLT用の `KafkaTemplate` に通常のJSONシリアライザーだけを登録していると、その `byte[]` をJSONにしようとして壊れるか例外になります。

そのため、DLT・retryトピックへ発行するテンプレートは**型ごとにシリアライザーを選ぶ**構造でなければなりません。

```java
@Bean
ProducerFactory<String, Object> dlqProducerFactory(KafkaProperties props) {
    return new DefaultKafkaProducerFactory<>(
            props.buildProducerProperties(),
            new StringSerializer(),
            new DelegatingByTypeSerializer(Map.of(
                    byte[].class, new ByteArraySerializer(),          // デシリアライズ失敗の生バイト列
                    OrderEvent.class, new JacksonJsonSerializer<>()    // 通常のオブジェクト
            ), true));
}

@Bean
KafkaTemplate<String, Object> dlqKafkaTemplate(ProducerFactory<String, Object> pf) {
    return new KafkaTemplate<>(pf);
}
```

`DelegatingByTypeSerializer` の第2引数（`true`）は、一致する型がないときに `instanceof` で判定するという意味です。正確なクラスだけを登録すると、サブタイプやプロキシで一致しません。

テンプレートの値の型は必ず `Object` にします。`KafkaTemplate<String, OrderEvent>` と宣言すると `byte[]` を入れる場所がありません。そしてDLTレコードの値は `byte[]` なので、DLTを読むコンシューマーは `ByteArrayDeserializer` で読み、アプリケーション側で判断します。JSONで読もうとすると、DLTの中で同じデシリアライズ失敗を再做ります。

### 2.3 YAMLではドットを含むキーを括弧で囲む

委譲クラスを指定するキー（`spring.deserializer.value.delegate.class`）には**ドットが入っています。** YAMLにそのまま書くと、Springは `spring` → `deserializer` → `value` … とネストしたマップを作ろうとし、最後の `class` がリスト要素として解釈されて `Cannot bind property` エラーになります。

```yaml
# 誤り — ネストしたキーに分解される
spring.deserializer.value.delegate.class: org.springframework.kafka.support.serializer.JacksonJsonDeserializer

# 正しい
properties:
  "[spring.deserializer.value.delegate.class]": org.springframework.kafka.support.serializer.JacksonJsonDeserializer
```

`.properties` では括弧は不要です。同じ値を二つの形式で行き来していると、この罠にはまります。このキーがバインドされないと委譲クラスが `null` になり、`ErrorHandlingDeserializer` はすべてのレコードを失敗として扱います。症状は「全メッセージがDLTに飛ぶ」です。

## 3. ブロッキングリトライ — 順序を守る代わりにパーティションを止める

リスナー内の例外を扱う既定の道具は `DefaultErrorHandler` です。設定がなければ `FixedBackOff(0L, 9)` で動きます。**合計10回試行、間隔0ms**。つまり即座に9回叩き直し、それでもだめならRecoverer（既定ではERRORログ）へ渡します。

仕組みはこうです。コンテナはエラーハンドラーを呼ぶ前に**失敗レコードの手前までのオフセットをコミット**します。ハンドラーは失敗したオフセットへseekし、同じレコード（とその後ろ）が次の `poll()` で降りてきます。リスナーから見ると「同じレコードがまた来た」です。

利点は明白です。**パーティション内の順序が保たれます。** 3番のレコードをリトライしている間、4番・5番は処理されません。同じ注文の作成 → 決済 → 出荷イベントが一つのパーティションに順番に入っているなら、この性質は欠かせません。

代償は遅延です。リトライしている間、そのコンシューマーのスレッドはそのパーティション（正確にはそのコンテナに割り当てられた全パーティション）を握ったままです。そして失敗した1件が後ろのすべてを止めます。**Head-of-Line Blocking** です。

### 3.1 バックオフの合計が max.poll.interval.ms を超えるとリバランスが来る

コンシューマーは `max.poll.interval.ms`（既定300,000ms）以内に `poll()` を呼び直す必要があります。ブロッキングリトライはその間 `poll()` をしません。既定の `FixedBackOff(0L, 9)` は間隔0なので問題ありませんが、指数バックオフを入れた瞬間に計算が変わります。

| バックオフ | 試行 | 最大の累積待ち |
|---|---|---|
| `FixedBackOff(1000, 9)` | 10回 | 約9秒 |
| `ExponentialBackOff(1000, 2.0)`（maxInterval 既定30秒） | 10回 | 約2分30秒 |
| `ExponentialBackOff(2000, 2.0)`（同じ上限） | 15回 | 約5分30秒 → リバランス |

5分を超えるとブローカーはこのコンシューマーをグループから外します。外れる → 再割り当て → また同じレコードで5分 → また外れる。インスタンスが複数あれば、割り当てられた側が同じことを繰り返し、ログには `Membership in group ... has been lost` とリバランスが並びます。リトライ中のオフセットはコミットされていないので失われはしませんが、その間**グループ全体の処理量はほぼゼロ**です。

### 3.2 コンテナをpauseすればセッションを維持できる

`ContainerPausingBackOffHandler` は、バックオフの間スレッドを眠らせる代わりに**コンテナをpause**し、バックオフが終わればresumeします。pause中もコンテナは空の `poll()` を回し続けるので、`max.poll.interval.ms` は守られます。ハートビートも正常です。

```java
@Bean
DefaultErrorHandler errorHandler(KafkaTemplate<String, Object> dlqKafkaTemplate,
                                 ListenerContainerRegistry registry,
                                 TaskScheduler scheduler) {
    var handler = new DefaultErrorHandler(
            new DeadLetterPublishingRecoverer(dlqKafkaTemplate),
            new ExponentialBackOff(2000, 2.0));         // maxInterval 既定30秒
    handler.setBackOffHandler(new ContainerPausingBackOffHandler(
            new ListenerContainerPauseService(registry, scheduler)));
    return handler;
}
```

`TaskScheduler` はpauseを解除するスケジューラーです。Spring Bootには既定のものがありますが、他の用途でスケジューリングを使っていないなら、明示的にBeanにしたほうが確実です。

ここで見落としやすい罠があります。**`DefaultErrorHandler` の試行回数はもっぱら `BackOff` が決めます。** 既定の `FixedBackOff(0L, 9)` が10回なのはそれが理由で、代わりに `ExponentialBackOff` を渡せばそのオブジェクトの上限がそのままリトライ上限になります。`ExponentialBackOff` は最大経過時間（`maxElapsedTime`）を決めないと事実上無限にリトライします（`FixedBackOff.UNLIMITED_ATTEMPTS` と同じ状態）。指数バックオフを使うなら最大経過時間を併せて決め、回数で切りたいなら `FixedBackOff(2000, 9)` のように明示してください。無限リトライはそれ自体がパーティション停止であり、コンテナを止めるまでDLTにも行きません。

注意点がもう二つあります。

- **精度は `pollTimeout` に左右されます。** コンテナが `poll()` で待つ時間（既定5秒）だけ実際のバックオフが伸びることがあります。秒単位で合わせたい設計なら、この値も一緒に見てください。
- **pauseはパーティション単位ではなくコンテナ単位です。** 同じコンテナの他のパーティションも止まります。パーティション一つだけ止めたいなら、`ListenerContainerPauseService.pausePartition(...)` を使う別のバックオフハンドラーが必要です。

それでもバックオフが分単位になる、あるいは1パーティションの失敗が他のメッセージを長く止めるのが嫌なら、答えはノンブロッキングリトライです。

## 4. ノンブロッキングリトライ — 順序を捨てて処理量を得る

`@RetryableTopic` は失敗したレコードを**別のトピックへ転送し**、メインパーティションのオフセットをコミットします。メインのコンシューマーはすぐ次のレコードへ進みます。

```java
@RetryableTopic(
        attempts = "4",
        backOff = @BackOff(delay = 1000, multiplier = 2.0, maxDelay = 10_000),
        dltTopicSuffix = "-dlt")
@KafkaListener(topics = "order-events", groupId = "order-consumer")
public void onOrderEvent(OrderEvent event) {
    inventoryService.reserve(event);
}

@DltHandler
public void onDeadLetter(OrderEvent event,
                         @Header(KafkaHeaders.DLT_EXCEPTION_CAUSE_FQCN) String cause,
                         @Header(KafkaHeaders.DLT_ORIGINAL_OFFSET) long originalOffset) {
    deadLetterRepository.save(event, cause, originalOffset);
}
```

経路は単純ではありません。フレームワークがリスナーの代わりに失敗を受け取り、次の宛先トピックへ発行します。そのトピックのコンシューマーは**ヘッダーに書かれた時刻までパーティションをpause**し、時刻が来たらresumeします。

```mermaid
sequenceDiagram
    participant M as メインコンシューマー
    participant T as order-events-retry-1000
    participant D as order-events-dlt
    M->>T: 処理失敗 → attempts=1, backoff-timestamp=now+1s
    Note over M: 失敗レコードのオフセットをコミット（次へ進む）
    T->>T: 予定時刻までパーティションをpause
    T->>T: resume して再処理（attempt 1）
    T->>T: また失敗 → attempts=2, now+2s
    T->>T: resume して再処理（attempt 2）
    T->>D: 試行を使い切り → DLTへ発行
    Note over D: DltHandler または既定のログ用コンシューマー
```

遅延は `retry_topic-backoff-timestamp` ヘッダーで伝わります。リトライ用コンシューマーはその時刻までそのパーティションを読まないので、スレッドが眠るのではなく**メッセージがトピックで待つ**構造です。だからバックオフが10分でも `max.poll.interval.ms` とは無関係で、他のレコードは流れ続けます。

### 4.1 既定値は思ったより短い

`@RetryableTopic` の既定は `attempts = "3"`、`backOff = @BackOff`（固定1000ms）です。**初回1回＋リトライ2回**で、待ち時間の合計は2秒です。一瞬のタイムアウトを吸収するには足りないことが多いので、明示的に増やしてください。

トピック名もバージョンで変わります。Spring for Apache Kafka **4.1から**、同じ間隔のリトライは**1つのトピックを再利用**するのが既定です（`sameIntervalTopicReuseStrategy = SINGLE_TOPIC`）。既定設定なら `order-events-retry` と `order-events-dlt` の二つだけができます。

指数バックオフにすると間隔ごとにトピックが分かれます（`-retry-1000`、`-retry-2000`、`-retry-4000` …）。間隔ごとに別トピックにしたいなら `sameIntervalTopicReuseStrategy = MULTIPLE_TOPICS` を指定します。どちらでも既定の発行先は**元と同じパーティション番号**なので、retry・dltトピックのパーティション数は元トピックに合わせておくのが安全です（少ないと警告が出て、プロデューサーがパーティションを選びます）。

### 4.2 ノンブロッキングが壊すもの

- **順序。** パーティション0の3番がリトライトピックにある間に、4番・5番がメイントピックで先に処理されます。リトライが成功すれば3番は5番より後に反映されます。同じキーのイベント順序が重要ならこの方式は使えません。（同じパーティションに順番どおり入っていても順序が崩れます。ここがブロッキングとの本質的な違いです。）
- **バッチリスナー。** `@RetryableTopic` はバッチリスナーと併用できません。バッチでDLTが必要なら `DefaultErrorHandler` ＋ `DeadLetterPublishingRecoverer` に `BatchListenerFailedException` を投げる組み合わせです。
- **コンテナトランザクション。** `@RetryableTopic` はコンテナトランザクションと組み合わせられません。
- **グループID。** `groupId` を明示しないと、リトライトピックのコンシューマーが同じグループにまとまり、リトライトピックのリバランスがメイントピックまで揺らします。`groupId` は必ず指定し、リトライ側はそこから派生した別グループにしてください。
- **テンプレート。** `kafkaTemplate` を指定しないと、`defaultRetryTopicKafkaTemplate` という名前のBeanを探します。なければアプリケーションが起動しません。前述の `DelegatingByTypeSerializer` 構成がここでも必要です。

## 5. どちらを選ぶか

| | Blocking（`DefaultErrorHandler`） | Non-Blocking（`@RetryableTopic`） |
|---|---|---|
| リトライの場所 | 同じパーティション、同じコンシューマー | 別トピック（`-retry`） |
| パーティション内の順序 | **保たれる** | 崩れる |
| 失敗中の他のレコード | 同じコンテナのパーティションは待つ | 処理が続く |
| オフセット | 失敗レコードの手前までコミット | 失敗レコードも即コミット |
| 長い遅延（分単位） | `max.poll.interval.ms` の制約 | 制約なし |
| 遅延の精度 | `pollTimeout` の影響 | `pollTimeout` の影響 |
| バッチリスナー | 対応 | 非対応 |
| トランザクション | `DefaultAfterRollbackProcessor` | 非対応 |
| DLT | Recovererが発行 | `-dlt` トピック＋`@DltHandler` |
| 設定の手間 | エラーハンドラーのBean一つ | アノテーション＋トピック自動作成 |

選び方は単純です。

- **順序が契約ならブロッキング。** 最大バックオフを `max.poll.interval.ms` の内側に収め、長くなりそうなら `ContainerPausingBackOffHandler` を付けます。バックオフの上限を30秒〜1分にすればほとんど解決します。
- **順序が契約でなく、失敗が多いならノンブロッキング。** 決済通知、検索インデックスの更新、外部API連携のように「遅くても一度」でよい処理が該当します。
- **両方必要ならトピックを分けます。** 順序が重要なイベントとそうでないイベントを同じトピックに混ぜると、どちらも中途半端になります。

## 6. 設定しても静かに通り過ぎるもの

### 6.1 致命的例外6種はリトライしない

`DefaultErrorHandler` は次の例外を**リトライ不可（fatal）**に分類し、最初の失敗でRecovererへ送ります。

`DeserializationException`、`MessageConversionException`、`ConversionException`、`MethodArgumentResolutionException`、`NoSuchMethodException`、`ClassCastException`

リトライしても結果が変わらない例外なので妥当です。ただ `ClassCastException` がここに入っていることはよく忘れられます。リスナーの引数型を誤って生じた `ClassCastException` はリトライなしでDLTへ行きます。DLTを調べたら原因がデプロイ済みコードの型不一致だった、というのはこのパターンです。

逆に自前の「恒久的な失敗」をリトライから外したいなら、登録します。

```java
handler.addNotRetryableExceptions(OrderAlreadyCancelledException.class);
```

### 6.2 Errorを継承した例外はエラーハンドラーを丸ごと迂回する

`DefaultErrorHandler` は `RuntimeException` 系だけを扱います。`Error` を継承した例外（自作の `AssertionError` 系を含む）はエラーハンドラーに届かず、**コンシューマーを即座に終了**させます。コネクションを閉じ、リトライも復旧もありません。

さらに悪いことに、この状態は「アプリケーションは生きているが、そのコンシューマーだけが死んでいる」形になります。ヘルスチェックは通り、ラグだけが静かに伸びます。例外クラスを作るときは `extends Error` になっていないか、`extends RuntimeException` かを確認してください。

### 6.3 DLTのパーティション数が元トピックより少ないとき

`DeadLetterPublishingRecoverer` の既定の宛先は `<元トピック>-dlt`、**元と同じパーティション番号**です。DLTが3パーティションで元が12なら、9つは存在しません。

Spring for Apache Kafka 2.7からは発行前にそのパーティションの存在を確認し、なければ**WARNを出してプロデューサーに選ばせる**ようになりました（`verifyPartition`、既定で有効）。だから最近は失敗しません。代わりにDLT内で元パーティションとの対応が崩れ、レコードごとに警告が出ます。1対1で対応させたいならDLTも同じパーティション数にし、番号を合わせる必要がないならリゾルバーを明示します。

```java
new DeadLetterPublishingRecoverer(template,
        (record, ex) -> new TopicPartition(record.topic() + "-dlt", -1));   // -1 = プロデューサーが選ぶ
```

リトライトピックも同じ問題を持ちます。こちらは `DeadLetterPublishingRecovererFactory.setPartitionResolver((cr, nextTopic) -> null)` で解決します。

なお、DLTの既定サフィックスは3.3で `.DLT` → `-dlt` に変わりました。3.2以前から上げてくるアプリケーションは、設定を触らなくても**別のトピックに書き始めます。**

### 6.4 バッチリスナーでは何も自動ではない

バッチリスナーは1件失敗してもバッチ全体が一度にリスナーへ届きます。そのためフレームワークには「何番目が失敗したか」を知る手段がありません。自分で伝えます。

```java
@KafkaListener(id = "batch-deser", topics = "orders", containerFactory = "batchFactory")
public void listen(List<ConsumerRecord<String, OrderEvent>> records) {
    for (int i = 0; i < records.size(); i++) {
        var record = records.get(i);
        if (record.value() == null) {                 // ErrorHandlingDeserializer が残した印
            throw new BatchListenerFailedException("Deserialization", record);
        }
        try {
            process(record.value());
        } catch (Exception e) {
            throw new BatchListenerFailedException("Processing", e, i);
        }
    }
}
```

`BatchListenerFailedException` を投げると、コンテナは**そのインデックスの手前までコミット**し、失敗レコードからリトライします。リトライを使い切ると**失敗した1件だけ**をDLTへ送り、残りは処理を続けます。ただの例外を投げるとバッチ全体がリトライ対象になります。

`null` チェックを忘れるとどうなるか。`value()` が `null` のレコードがそのまま `process(null)` に入り `NullPointerException` が発生し、原因は `DeserializationException` ではなくNPEとして記録されます。DLTを調査するときに本当の原因を見失います。

## 7. Spring for Apache Kafka 4.xで変わったこと

バージョンごとに整理します。各バージョンのGA日とKafkaクライアントのバージョンも添えます。

### 7.1 4.0 — Spring Retryが消えた（2025-11-18、kafka-clients 4.1.1）

最大の変化は依存関係です。**Spring Retryへの依存が削除**され、Spring Framework 7のコア `BackOff`（`org.springframework.util.backoff`）に統合されました。これはソース互換性が壊れる変更です。

```java
// 3.x
@RetryableTopic(attempts = "5", backoff = @Backoff(delay = 2000, multiplier = 2))
// 4.x
@RetryableTopic(attempts = "5", backOff = @BackOff(delay = 2000, multiplier = 2))
```

- アノテーション名が `@Backoff` → `@BackOff` になり、`@RetryableTopic` の属性も `backoff` → `backOff` になりました。大文字一文字の違いです。
- 文字列属性が `Duration` 形式（`"2s"`、`"500ms"`）を受け取り、SpELとプロパティプレースホルダーをサポートします（`delayString = "${order.retry.delay}"`）。
- `RetryTopicConfigurationBuilder.uniformRandomBackoff()` は非推奨になり、ジッターに置き換わりました。
- `BinaryExceptionClassifier` → `ExceptionMatcher`。
- `RetryingDeserializer` の `RecoveryCallback` は `RetryException`（例外＋試行回数）を受け取ります。
- Jackson 3（`tools.jackson`）対応が入りました。`JsonSerializer`/`JsonDeserializer` は `JacksonJsonSerializer`/`JacksonJsonDeserializer` に置き換わり、Jackson 2系は非推奨です。

`spring-kafka` が `spring-retry` を持ってこなくなるので、アプリケーションが `RetryTemplate` を直接使っていた場合もFramework 7のAPIへ移す必要があります。

### 7.2 4.1 — 同じ間隔はトピック一つ（2026-06-09、kafka-clients 4.2.1）

`@RetryableTopic` は3.2からすでに `SINGLE_TOPIC` が既定でしたが、`RetryTopicConfigurationBuilder`（プログラミング方式）は `MULTIPLE_TOPICS` でした。4.1から両方の既定が `SINGLE_TOPIC` に統一されました。

運用ではこれが**トピック名の変更**として現れます。ビルダーで固定間隔2秒・5回試行を構成していたなら、3.xでは `-retry-0`、`-retry-1` …（固定間隔では遅延値ではなくインデックスが付きます）だったものが、4.1からは `-retry` 一つになります。アップグレード時は既存のretryトピックに残ったメッセージを空にしてから上げてください。そうしないと新しいコードが古いトピックを購読せず、中のメッセージが静かに放置されます。

このリリースには非同期（suspend）リスナーのリトライ修正も入っています。4.1.0-M2/RC1で `suspend @KafkaListener` ＋ `DefaultErrorHandler` の組み合わせが、リトライを使い切ったあとも同じレコードを**無限に再配信**し、`DeadLetterPublishingRecoverer` があればサイクルごとにDLTのコピーを作っていました（spring-kafka #4465）。4.1.0 GAで修正されています。

### 7.3 4.2 — 復旧失敗を止める取っ手（2026-11-19、kafka-clients 4.4.0）

実務で最もありがたい追加は `DefaultErrorHandler` の `maxRecoveryFailures` です。Recovererが失敗し続けるとき（DLTトピックがない、権限がないなど）、レコードを無限に再配信せず、n回目の失敗でERRORログを残して進みます。既定は「上限なし」なので、必要なら自分で有効にします。

```java
handler.setMaxRecoveryFailures(3);
```

ほかに、バッチリスナーの復旧にもDLTパーティションの存在チェックが適用され、`awaitAsyncResultsOnStop` で終了時に進行中の非同期リスナーの結果を待ってからオフセットをコミットできるようになりました。

セキュリティ修正もこの領域に触れています。4.1.1・4.0.7で**`DeadLetterPublishingRecovererFactory` のヘッダー検証漏れによりpoison pillループを誘発できる問題**（CVE-2026-59317）、4.1.0で**偽造された `retry_topic-attempts` ヘッダーでリトライ経路とバックオフを操作できる問題**（CVE-2026-41727）が修正されました。DLT・retryトピックを外部からメッセージを入れられる経路に置いているなら、これらのバージョンが最低ラインです。

## 8. KIP-848 — クラスターを上げても有効にならない

Kafka 4.0（2025-03-18 GA）でKIP-848、新しいコンシューマーリバランスプロトコルがGAになりました。JoinGroup/SyncGroupのstop-the-worldリバランスの代わりに、ブローカーのコーディネーターが目標割り当てを計算し、各メンバーがハートビートで少しずつ追従する方式です。

ここに最も多い誤解があります。**ブローカーを4.0に上げただけではグループは移りません。**

- ブローカー側の既定値は変わりました。`group.coordinator.rebalance.protocols` が `[classic]` → `[classic, consumer]` になり、新しいプロトコルを受け入れる準備ができた状態です。
- クライアント側の既定値はそのままです。`ConsumerConfig.DEFAULT_GROUP_PROTOCOL` は今も `classic` です。アプリケーションが明示しない限り、グループは2019年とまったく同じJoinGroup/SyncGroupをします。

有効にするのは一行です。

```yaml
spring:
  kafka:
    consumer:
      properties:
        "[group.protocol]": consumer
```

有効にしたあとに変わることを知っておく必要があります。

- **クライアント設定の三つが無視されます。** `heartbeat.interval.ms`、`session.timeout.ms`、`partition.assignment.strategy` は新プロトコルではサポートされません。ハートビートとセッションはブローカーが決め（`group.consumer.heartbeat.interval.ms` 既定5000ms、`group.consumer.session.timeout.ms` 既定45000ms）、割り当てはブローカーの `group.consumer.assignors`（既定 `uniform,range`）が行います。
- **カスタムアサイナーは動きません。** `spring.kafka.consumer.partition-assignment-strategy` を指定していても無視され、警告が出ます。変えたいなら `group.remote.assignor` でブローカー側のアサイナーを選ぶか、`group.protocol=classic` のままにするかです。
- **`onPartitionsAssigned` が複数回呼ばれます。** 増分リバランスなので、小さいパーティション集合で何度も呼ばれます。「リバランスは一度きり」と仮定した初期化（たとえばキャッシュ全体のリセット）はここで壊れます。
- **対応していないブローカーで有効にすると即座に失敗します。** `UnsupportedVersionException` とともに、`group.protocol=classic` に戻すよう促すメッセージが出ます。ブローカーを先に上げ、アプリケーションは後から上げてください。

リトライ設計と重なる点が一つあります。**KIP-848でもパーティションを長く握ったメンバーはフェンシングされます。** リバランス中に自分のパーティションを渡せなかったメンバーは `rebalance.timeout.ms`（＝ `max.poll.interval.ms`）が過ぎると `failed to transition from epoch N` で外されます。つまり3章のバックオフ予算の問題はプロトコルを変えても消えません。リバランスが頻繁でなくなるぶん、症状が出るのが遅れるだけです。

```mermaid
flowchart TB
  Q["Kafka 4.x クラスターへアップグレード"] --> B["ブローカー既定<br/>group.coordinator.rebalance.protocols = classic, consumer"]
  B --> C{"アプリケーションは<br/>group.protocol を指定したか"}
  C -->|"いいえ（既定 classic）"| K["JoinGroup / SyncGroup<br/>そのまま動作"]
  C -->|"consumer"| N["ブローカー主導の増分割り当て<br/>session・heartbeat・assignor はブローカー設定"]
  N --> L{"パーティションを時間内に渡せたか"}
  L -->|"いいえ"| F["rebalance.timeout.ms 後にフェンシング<br/>failed to transition from epoch"]
  L -->|"はい"| OK["他のパーティションは影響なし"]
  K --> OLD["停止を伴うリバランス<br/>グループ全体が一時停止"]
```

## 9. 運用 — DLTはゴミ箱ではなく作業キュー

DLTを作って何もしなければ、半年後には誰も開かないトピックになります。最初から**読み出して戻す経路**を一緒に作ってください。

### 9.1 DLTヘッダーが教えてくれること

SpringがDLTレコードに付けるヘッダーは次のとおりです。

| ヘッダー | 内容 |
|---|---|
| `kafka_dlt-original-topic` | 元のトピック |
| `kafka_dlt-original-partition` / `-offset` | 元の位置 |
| `kafka_dlt-original-timestamp` / `-timestamp-type` | 元の時刻 |
| `kafka_dlt-original-consumer-group` | 失敗したグループ |
| `kafka_dlt-exception-fqcn` / `-cause-fqcn` | 例外クラス（通常は `ListenerExecutionFailedException` と原因） |
| `kafka_dlt-exception-message` | 例外メッセージ |
| `kafka_dlt-exception-stacktrace` | スタックトレース全体 |

ここに**試行回数はありません。** 期待しがちですが、ありません。ブロッキングの回数は `kafka_deliveryAttempt`（コンテナの `deliveryAttemptHeader` を有効にした場合）、ノンブロッキングの回数は `retry_topic-attempts` に別々にあります。DLTにその値を残したいなら、ヘッダー関数で自分で付けます。

スタックトレースのヘッダーは数KBです。同じレコードが複数回失敗するとヘッダーは育ち続けます。`stripPreviousExceptionHeaders`（既定true）が以前の例外ヘッダーを消し、`appendOriginalHeaders` が元の情報を積みます。トピックの `max.message.bytes` とプロデューサーの `max.request.size` を一緒に見るべき理由です。

### 9.2 戻すときのルール

```mermaid
flowchart TB
  A["DLTレコード"] --> B["原因を分類<br/>cause-fqcn とメッセージ"]
  B --> C{"直せるか"}
  C -->|"コードのバグ"| D["修正をデプロイして再投入"]
  C -->|"データの誤り"| E["業務担当が元データを修正"]
  C -->|"外部システムの障害"| F["外部の復旧を確認して再投入"]
  D --> G["リプレイツール<br/>元トピックへ発行"]
  E --> G
  F --> G
  G --> H["冪等キーで重複を吸収"]
  H --> I["処理結果を記録してDLTのオフセットをコミット"]
```

リプレイで守るべきことです。

- **元のトピックへ戻します。** DLTから直接処理しないでください。元トピックに入れてこそ、通常の経路・順序・監視をそのまま通ります。
- **キーを保ちます。** キーが同じなら元と同じパーティションへ行きます。DLTでキーを失えば順序も失います。
- **冪等性を前提にします。** 失敗したレコードは実は**部分的に成功**しているかもしれません（DBはコミット済みで、応答だけ失敗した）。リプレイは少なくとも一度は再実行されると考え、業務キーや[冪等キー](/ja/posts/idempotency-key-design/)で重複を吸収します。
- **無限ループを断ちます。** DLTレコードが失敗してまたDLTへ行くのは循環です。DLTコンシューマーの失敗はDLTではなく別の保管先（オブジェクトストレージ、別トピック）へ送り、元への再投入回数をヘッダーに残して上限を設けます。
- **再投入も監査対象です。** 誰がいつどのレコードを入れ直したかを残さないと、二か月後に同じレコードが二度処理された理由を誰も説明できません。

### 9.3 指標にすべきもの

リトライは**ログではなく数字**で見ます。

- **試行回数の分布。** 1回で終わる割合が大半であるべきです。9回に固まっているなら、それは一時的な障害ではなく構造的な問題です。
- **DLT流入件数と原因別の比率。** `cause-fqcn` でまとめると大半が一、二クラスに集中します。それが次に直すバグです。
- **リトライ所要時間とコンシューマーラグの相関。** バックオフが伸びるときラグも跳ねるなら、ブロッキングリトライがパーティションを止めています。
- **リバランスの頻度。** 定期的に `Membership in group ... has been lost` が出るなら、3.1節の予算を計算し直すべきです。

## 10. まとめ — 順番に決めていく

1. **まずデシリアライザーを包みます。** `ErrorHandlingDeserializer` がないと、どんなリトライ設定もpoison pillの前で無力です。DLTテンプレートには `DelegatingByTypeSerializer` を付けます。
2. **順序が契約かを決めます。** 契約ならブロッキング、そうでなければノンブロッキング。この一つで残りの設計が決まります。
3. **ブロッキングならバックオフの合計を `max.poll.interval.ms` の内側に**収め、長くなるなら `ContainerPausingBackOffHandler` を付けます。上限のない指数バックオフはそれ自体がリバランス発生装置です。
4. **ノンブロッキングなら既定値を疑います。** `attempts = 3` は多くの場合足りず、4.1からトピック名も変わります。`groupId` とテンプレート名を明示します。
5. **DLTを読むコードを同じスプリントで作ります。** ヘッダー保全、元トピックへの再投入、冪等性、再投入履歴まで。DLTは失敗の保管庫ではなく、**まだ処理できていない作業一覧**です。
6. **クラスターのバージョンとクライアント設定を別々に見ます。** Kafka 4.xに上げたという事実はKIP-848を有効にしたという意味ではありません。そしてプロトコルを変えても `max.poll.interval.ms` の予算はそのまま適用されます。

リトライ設計で難しいのは回数と間隔を決めることではありません。**「この失敗はやり直せば直る失敗か」をコードで区別すること**です。その区別がなければ、リトライは障害を遅らせてログを増やすだけです。逆に区別ができていれば、リトライ回数は調整できる数字に過ぎません。
