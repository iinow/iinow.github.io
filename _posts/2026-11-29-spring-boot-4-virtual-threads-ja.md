---
layout: post
title: "Spring Boot 4 の仮想スレッド — 1行で有効にする前に確認したいこと"
summary: "spring.threads.virtual.enabled=true の1行で、Tomcat のリクエスト処理から @Async、@Scheduled まで仮想スレッドに切り替わります。ただしスレッドが安くなった瞬間、ボトルネックは HikariCP のコネクションとダウンストリームへ移ります。Java 25 で解消したピン止めと残っているピン止め、コネクションプールのサイズ、Semaphore での同時実行制限、JFR でのピン止め探しまでをコードと表でまとめました。"
image: /img/og/spring-boot-4-virtual-threads-ja.png
image_alt: "Spring Boot 4 の仮想スレッド — 1行で有効にする前に確認したいこと"
category: 開発
lang: ja
ref: spring-boot-4-virtual-threads
permalink: /ja/posts/spring-boot-4-virtual-threads/
---

<dl class="facts">
  <div><dt>Spring Boot</dt><dd>4.2.0</dd></div>
  <div><dt>Java</dt><dd>25<small> LTS</small></dd></div>
  <div><dt>設定</dt><dd>1<small>行</small></dd></div>
  <div><dt>キャリア</dt><dd>CPU<small> コア数</small></dd></div>
</dl>

## 1行で有効になる

```yaml
spring:
  threads:
    virtual:
      enabled: true
```

これだけです。Java 21 以上で動作し、公式ドキュメントは **Java 24 以上を強く推奨**しています。理由は後述のピン止めの節で説明します。Spring Boot 4.2.0 は Java 17 から 25 までをサポートしているので、すでに Java 25 に上げてあれば残る作業はこの1行だけです。

```mermaid
sequenceDiagram
  participant C as クライアント
  participant T as Tomcat (コネクタ)
  participant V as 仮想スレッド (リクエストごとに1本)
  participant P as キャリア (プラットフォームスレッド)
  participant D as DB・外部 API
  C->>T: HTTP リクエスト
  T->>V: 新しい仮想スレッドに処理を渡す
  V->>P: マウントして実行
  V->>D: クエリ (I/O 待ち)
  Note over V,P: 待つ間 V は P から外れ、<br/>P は別のリクエストを実行する
  D-->>V: レスポンス
  V->>P: 再マウントして続きを実行
  V-->>C: HTTP レスポンス
```

要点は中央の注記です。**I/O を待つ間、OS スレッドを占有しません。** プラットフォームスレッド 200 本で耐えていたサーバーが、同じハードウェアで数千の同時リクエストを抱えられるようになる理由がここにあります。

## 何が変わるのか

このプロパティが変えるのは **Spring Boot 自身が作るスレッド**です。4.2 のリファレンスに沿って整理すると次のとおりです。

| 対象 | 有効化前 | 有効化後 |
|---|---|---|
| Tomcat のリクエスト処理 | `http-nio-8080-exec-N` プール (既定で最大 200) | リクエストごとに仮想スレッド |
| `@Async` の `applicationTaskExecutor` | `ThreadPoolTaskExecutor` | 仮想スレッドを使う `SimpleAsyncTaskExecutor` |
| `@Scheduled` の `taskScheduler` | `ThreadPoolTaskScheduler` | `SimpleAsyncTaskScheduler` |
| MVC の非同期リクエスト、GraphQL の `Callable`、WebSocket チャンネル、JPA ブートストラップ | 同じ実行器 | 同じ仮想スレッド実行器 |

```mermaid
flowchart LR
  A["spring.threads.virtual.enabled=true"] --> B["Tomcat のリクエストスレッド"]
  A --> C["applicationTaskExecutor<br/>@Async・MVC 非同期・JPA"]
  A --> D["taskScheduler<br/>@Scheduled"]
  E["自分で作った ExecutorService"] -.->|"そのまま"| F["プラットフォームスレッド"]
  G["ライブラリ内部のプール"] -.->|"そのまま"| F
```

点線の2本が落とし穴です。**自分で `@Bean` にした `ThreadPoolTaskExecutor` や、ライブラリ内部のプールは変わりません。** 「有効にしたのにスレッドダンプに `pool-1-thread-3` が残っている」というときは、たいていこれが原因です。

## スレッドが安くなるとボトルネックが移る

仮想スレッドは無料ではなく **安い** だけです。受け付ける側が安くなったので、今度はその後ろで行列ができます。

```mermaid
flowchart LR
  R["同時リクエスト 5,000"] --> T["Tomcat<br/>仮想スレッド 5,000"]
  T --> H["HikariCP<br/>コネクション 10"]
  H --> DB[("PostgreSQL")]
  T --> A["外部 API<br/>毎秒 50 件の制限"]
```

| リソース | 既定値 | 設定場所 |
|---|---|---|
| Tomcat が受け付ける接続数 | `max-connections` 8,192 / `accept-count` 100 | `server.tomcat.*` |
| JDBC コネクション | HikariCP `maximumPoolSize` 10、`connectionTimeout` 30秒 | `spring.datasource.hikari.*` |
| HTTP クライアントの接続 | ライブラリごとに異なる | 各クライアントの設定 |
| ダウンストリームの処理能力 | 相手サービスが決めた上限 | 相手側 |

この表でいちばん小さい数字が **実際の同時実行の上限** です。HikariCP の既定が 10 なら、仮想スレッドが 5,000 本あっても DB に同時に入るクエリは 10 本です。残りの 4,990 本はコネクションを待って park します。メモリは耐えますが、応答時間は待ち時間の分だけ伸びます。

ここでよくある誤りが「同時 5,000 ならプールも 500 にしよう」です。HikariCP のドキュメントが長年示している答えは逆です。

- コネクションごとに DB サーバーのメモリ、ロック競合、コンテキストスイッチのコストがかかります。**小さめのプールを飽和させ、残りを待たせる** ほうがスループットは高くなります。
- 出発点は `コア数 × 2 + 有効ディスク数` 程度で、実測で詰めます。4 コアなら 10 前後です。
- 増やすとしても **DB が耐えられる分だけ** です。アプリケーション都合で増やすと DB が先に落ちます。

## 待ち時間を短くする3つの方法

### 1. コネクション待ちの上限を短くする

```yaml
spring:
  datasource:
    hikari:
      maximum-pool-size: 10        # DB が耐えられる数
      connection-timeout: 3000     # 30秒ではなく3秒で失敗
      leak-detection-threshold: 20000
```

30 秒待ってから失敗すると、利用者は 30 秒を捨てたうえで 500 を受け取ります。しかもその 30 秒間、仮想スレッドと Tomcat の接続は掴まれたままです。**早く失敗し、失敗を見える形にする** ほうがましです。

### 2. 同時実行はスレッドプールではなく Semaphore で制限する

仮想スレッドはプールしません。同時に走る数を制限したいときは、保護したいリソースの直前 に `Semaphore` を置きます。

```java
@Component
public class ReportClient {

    private final Semaphore permits = new Semaphore(20);   // 外部 API が耐えられる同時呼び出し数
    private final RestClient restClient;

    public ReportClient(RestClient.Builder builder) {
        this.restClient = builder.baseUrl("https://reports.example.com").build();
    }

    public Report fetch(long id) {
        if (!permits.tryAcquire(Duration.ofMillis(500))) {
            throw new ReportBusyException(id);              // 待たせずに拒否する
        }
        try {
            return restClient.get().uri("/reports/{id}", id).retrieve().body(Report.class);
        } finally {
            permits.release();
        }
    }
}
```

`tryAcquire` に時間を渡すのが要点です。`acquire()` で無制限に待つと、プールを外した場所に **終わりのないキュー** を作ったのと同じになります。HikariCP のようにすでにセマフォの役割を果たすプールの前に、もう一段セマフォを重ねないようにします。

`@Async` 側には Boot の設定があります。

```yaml
spring:
  task:
    execution:
      simple:
        concurrency-limit: 32     # 仮想スレッド実行器の同時実行上限
```

### 3. 外部呼び出しすべてにタイムアウトを付ける

```yaml
spring:
  http:
    clients:
      connect-timeout: 1s
      read-timeout: 3s
```

タイムアウトがないと、遅いダウンストリームがセマフォの許可とコネクションを握り続けます。仮想スレッドはその待ちを **安く** するだけで、なくしはしません。

## ピン止め: Java 24 で synchronized の問題は終わった

仮想スレッドがキャリアから外れられない状態をピン止め (pinned) と呼びます。Java 21 では `synchronized` ブロックの中で I/O を待つと必ずピン止めされ、そのため「仮想スレッドを使うなら `synchronized` をすべて `ReentrantLock` に変えろ」という助言が出回りました。**JDK 24 の JEP 491 がこの原因をなくしました。** Java 25 はその修正をそのまま受け継いでいます。

| JDK | `synchronized` 内でのブロッキング | `Object.wait()` | ネイティブ (JNI・FFM) フレーム |
|---|---|---|---|
| 21 (LTS) | ピン止め | ピン止め | ピン止め |
| 22・23 | ピン止め | ピン止め | ピン止め |
| 24 | **ピン止めなし** | **ピン止めなし** | ピン止め |
| 25 (LTS) | **ピン止めなし** | **ピン止めなし** | ピン止め |

```mermaid
flowchart LR
  A["ブロッキング発生"] --> B{"どこでブロックするか"}
  B -->|"synchronized・Object.wait"| C["JDK 24+ では<br/>キャリアを解放"]
  B -->|"ネイティブコード内"| D["依然ピン止め<br/>JFR で確認"]
  B -->|"クラス初期化 static"| D
```

つまり Java 25 に上げてあるなら、**`synchronized` を機械的に書き換える作業はしないほうがよい** です。実績のある同期コードに手を入れ、`finally` のない `ReentrantLock` のようなバグを作るほうが危険です。ライブラリ (JPA 実装、JDBC ドライバ、キャッシュクライアント) 内の `synchronized` も同様に気にする必要はありません。

残るピン止めは限られています。

- **ネイティブフレーム**: JNI や FFM で入った C コードが Java にコールバックし、その中でブロックする場合
- **クラス初期化**: `static { }` の中でブロックする場合

どちらもアプリケーションコードよりライブラリから出てきます。疑わしければ JFR で見ます。`-Djdk.tracePinnedThreads` は JDK 24 で削除されたので、古い記事のそのオプションは何もしません。

```bash
# 60 秒間記録
jcmd <pid> JFR.start name=pinning settings=profile duration=60s filename=pinning.jfr

# ピン止めイベントだけを見る (既定のしきい値 20ms)
jfr print --events jdk.VirtualThreadPinned pinning.jfr
```

イベントが出ればスタックにネイティブフレームやクラス初期化が見えます。キャリア数は既定で CPU コア数で、`jdk.virtualThreadScheduler.parallelism` で調整できますが、**先にピン止めをなくす** のが順序です。

## MDC と ThreadLocal

1 つのリクエストが仮想スレッド 1 本を最後まで使うので、リクエストスコープの `ThreadLocal` はこれまで通り動きます。Logback の MDC も `ThreadLocal` なので、リクエストログに traceId がそのまま出ます。

変わるのは **「スレッドに紐づけて再利用する」習慣** です。

```java
// 問題なし: リクエスト内だけで使う値
MDC.put("traceId", traceId);

// 危険: スレッドごとに高価な資源をキャッシュしていたコード
private static final ThreadLocal<ByteBuffer> BUFFER =
    ThreadLocal.withInitial(() -> ByteBuffer.allocateDirect(1024 * 1024));
```

2 つ目はプラットフォームスレッド 200 本なら 200MB でしたが、仮想スレッドは **タスクごとに新しいスレッド** なので、リクエスト数だけバッファが生まれます。JEP 444 が警告しているまさにその点です。こうしたキャッシュはプールや通常のキャッシュへ移します。

`@Async` に渡った瞬間、MDC は自動では引き継がれません。実行器に `TaskDecorator` を付けます。

```java
@Bean
AsyncTaskExecutor applicationTaskExecutor(SimpleAsyncTaskExecutorBuilder builder) {
    return builder.taskDecorator(runnable -> {
        Map<String, String> context = MDC.getCopyOfContextMap();
        return () -> {
            if (context != null) MDC.setContextMap(context);
            try {
                runnable.run();
            } finally {
                MDC.clear();
            }
        };
    }).build();
}
```

値を渡すより良い方法も出ています。**JDK 25 で `ScopedValue`(JEP 506) が正式になりました。** 不変の値をスコープに束ね、ブロックを抜けると自動で消えます。ただし **構造化並行性 (Structured Concurrency) は JDK 25 でもまだプレビュー (JEP 505)** なので、使うには `--enable-preview` が必要です。

## 有効にする前に測り、有効にした後に測る

仮想スレッドが効くのは **スレッドプールがボトルネックだったサービス** です。すでに DB コネクションや外部 API が律速なら、スループットは変わらず待ち行列だけが長くなります。だから有効化の前に 2 つを確認します。

1. 今 Tomcat のスレッドプールが頻繁に埋まっているか (同時リクエスト数とプールサイズの比較)
2. 最初に飽和するダウンストリームはどれか (プールサイズとタイムアウト)

有効化後は同じ負荷でこの表を比べます。

| 測るもの | 理由 |
|---|---|
| 同時リクエスト数 | 実際の同時処理量 |
| Hikari active / pending | コネクション待ちが増えたか |
| p99 応答時間 | 待ち行列が遅延に変わったか |
| CPU 使用率、GC | スレッド増加の代償 |
| `jdk.VirtualThreadPinned` イベント | ピン止めが処理量を削っていないか |

本当に仮想スレッドで動いているかは、処理したスレッドを返すエンドポイント 1 つで確認できます。

```java
@GetMapping("/thread")
Map<String, Object> thread() {
    Thread t = Thread.currentThread();
    return Map.of("virtual", t.isVirtual(), "name", t.getName());
}
```

```json
{"virtual": true, "name": "tomcat-handler-0"}
```

これをテストで固定しておけば、誰かが独自の `Executor` を差し込んで設定を無効にした日 にすぐ気づけます。

```java
@SpringBootTest(webEnvironment = RANDOM_PORT)
class ThreadModeTest {

    @LocalServerPort
    int port;

    @Test
    void リクエストは仮想スレッドで処理される() {
        Map<?, ?> body = RestClient.create()
            .get().uri("http://localhost:" + port + "/thread")
            .retrieve().body(Map.class);

        assertThat(body.get("virtual")).isEqualTo(true);
    }
}
```

## よく引っかかること

- **`@Scheduled` だけのアプリが起動直後に落ちる。** 仮想スレッドはデーモンスレッドで、残るスレッドがすべてデーモンだと JVM が終了します。公式が勧める解決策は `spring.main.keep-alive=true` です。
- **スレッドプールのプロパティを触り続ける。** `server.tomcat.threads.max` や `spring.task.execution.pool.*` は仮想スレッドを有効にすると **効きません。** プールがないからです。代わりに `spring.task.execution.simple.concurrency-limit` を見ます。
- **自分で作った実行器はそのまま。** `new ThreadPoolTaskExecutor()` はプラットフォームスレッドです。`Executors.newVirtualThreadPerTaskExecutor()` に替えます。
- **CPU バウンドの処理に期待する。** 暗号化、大きな JSON のシリアライズ、画像処理のような CPU を使う処理は、キャリア数 (コア数) が上限なので速くなりません。むしろキャリアを長く占有して他のリクエストを止めます。
- **Tomcat の接続上限を忘れる。** `max-connections` と `accept-count` はスレッドとは別に、今も効いています。
- **コネクションを増やして対応する。** 同時リクエストが増えたからとプールも増やすと、DB が先に倒れます。プールは DB 基準で決め、あふれた分はセマフォで拒否します。

## まとめ

```mermaid
flowchart LR
  A["Java 25 + Boot 4.2"] --> B["spring.threads.virtual.enabled=true"]
  B --> C["スレッドプール設定を整理<br/>keep-alive を確認"]
  C --> D["Hikari・HTTP タイムアウト・<br/>Semaphore で上限を固定"]
  D --> E["同じ負荷で前後比較<br/>JFR でピン止め確認"]
```

- 有効化は 1 行で足り、**Java 24 以上** なら `synchronized` のピン止めは気にしなくてよくなります。
- 効果が出るのはスレッドプールがボトルネックだったサービスです。ボトルネックは HikariCP とダウンストリームへ移るので、**そちらの上限を先に決めて** から有効にします。
- 同時実行の制限はスレッドプールではなく、`Semaphore`・短いコネクションタイムアウト・外部呼び出しのタイムアウトで作ります。
- デーモンスレッドで JVM が終了する問題、自分で作った実行器は変わらないこと、CPU バウンドには効かないことを覚えておけば、運用での驚きは減ります。
