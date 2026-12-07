---
layout: post
title: "タイムアウトとコネクションプール実務設計：連鎖障害を防ぐ階層設計とHikariCPサイジング"
summary: "遅いクエリ1本がTomcatのワーカー200個を占有すれば、以降のリクエストは504になります。LBからPostgreSQLまでの階層タイムアウトの予算設計と、HikariCPのプールサイジングをまとめました。"
image: /img/og/timeout-and-connection-pool-design-ja.png
image_alt: "タイムアウトとコネクションプール実務設計：連鎖障害を防ぐ階層設計とHikariCPサイジング"
category: 開発
lang: ja
ref: timeout-and-connection-pool-design
permalink: /ja/posts/timeout-and-connection-pool-design/
---

<dl class="facts">
  <div><dt>Tomcat ワーカー</dt><dd>200<small>個</small></dd></div>
  <div><dt>HikariCP connectionTimeout</dt><dd>30<small>秒</small></dd></div>
  <div><dt>pgJDBC socketTimeout</dt><dd>0<small> 無制限</small></dd></div>
  <div><dt>推奨プールサイズ</dt><dd>≈ 2×<small>物理コア</small></dd></div>
</dl>

## 「タイムアウトは設定したのに、なぜ504が出るのか」

金曜の午後、注文APIのp99が300ミリ秒から12秒に跳ね上がりました。ダッシュボードには`504 Gateway Timeout`が積み上がり、アプリケーションログには何も出ていません。原因はインデックスが1本足りない検索クエリでした。そのクエリは10秒かかり、その10秒のあいだ、コネクションを握ったTomcatのワーカーは他の仕事ができませんでした。

よくある対処は`RestClient`にread timeoutを設定することです。しかしその検索は外部HTTP呼び出しではなく、DBクエリでした。**タイムアウトは「どのクライアントに付けるか」ではなく、「どの層に置くか」の問題です。** 1つのリクエストはLB、プロキシ、Tomcat、コントローラ、HTTPクライアント、コネクションプール、JDBCドライバ、そしてPostgreSQLを順に通過します。どこか1層が無制限に待つなら、その層がボトルネックになり、上の層のタイムアウトはすべて意味を失います。

この記事では、その層を上から順に降りてデフォルト値の罠を確認し、外側から内側へ縮んでいく時間予算を組み立て、最後にHikariCPのプールサイズを数字で計算します。

まず全体像です。各枠の数値は、この記事を通して使う例の予算です。

```mermaid
flowchart TB
  LB["外部LB / APIゲートウェイ<br/>30秒 — 最後の安全網"]
  LB --> NG["Nginx / Ingress<br/>proxy_read_timeout デフォルト60秒"]
  NG --> TM["組み込みTomcat<br/>ワーカー200個 · connection-timeout 60秒<br/>リクエスト行の待ち時間であり、コントローラの制限ではない"]
  TM --> CT["コントローラ<br/>このリクエストの予算 5秒"]
  CT --> HTTP["RestClient<br/>connect 500ms · read 1500ms<br/>リトライ1回"]
  CT --> HK["HikariCP<br/>connectionTimeout 2秒"]
  HK --> PG["pgJDBC → PostgreSQL<br/>socketTimeout 5秒 · statement_timeout 1秒<br/>lock_timeout 300ms · transaction_timeout 3秒"]
```

原則は2行に尽きます。

- **内側は外側より必ず短くする。** 内側が長いと外側が先にあきらめ、内側は誰も待っていない処理を続けます。
- **待ち時間はどこかに溜まる。** スレッド、コネクション、キューのどれかが必ず埋まり、埋まった場所が次のリクエストを止めます。

## 1. 何も設定しないときのデフォルト値

Spring Bootのプロジェクトを新規に作り、何も設定しなければ、以下の値がそのまま効きます。問題は、そのかなりが「無制限」か「予算より長い」ことです。

| 層 | 設定 | デフォルト | この記事の推奨開始値 | 超えたときの症状 |
|---|---|---|---|---|
| 外部LB / API GW | 応答タイムアウト | 製品により30〜60秒 | 30秒（最終安全網） | 504。ユーザーは既に離脱 |
| Nginx / Ingress | `proxy_read_timeout` | 60秒 | LBより長くしない | 504。アプリログは空 |
| 組み込みTomcat | `server.tomcat.threads.max` | 200 | リトルの法則で算出 | ワーカー枯渇、キュー待ち |
| 組み込みTomcat | `server.tomcat.connection-timeout` | 60秒（コネクタ既定） | 20秒 | 遅いクライアントが接続を占有 |
| Spring MVC（同期） | リクエスト処理タイムアウト | なし | サービス層の予算で管理 | スレッドが永久にブロック |
| Spring HTTPクライアント | `spring.http.clients.read-timeout` | 未設定 → ライブラリ既定（多くは無制限） | 1.5秒 | 応答を無限に待つ |
| HikariCP | `connectionTimeout` | 30秒 | 2秒 | プール待ち30秒。その間にLBは504 |
| HikariCP | `leakDetectionThreshold` | 0（無効） | 5000ms | 返却されないコネクションが静かに溜まる |
| pgJDBC | `socketTimeout` | 0（無制限） | 5秒 | ゾンビクエリにソケットが固定 |
| pgJDBC | `connectTimeout` | 10秒 | 2秒 | 通信断で10秒ブロック |
| PostgreSQL | `statement_timeout` | 0（無効） | 1秒 | 遅いクエリがサーバで動き続ける |
| PostgreSQL | `lock_timeout` | 0（無効） | 300ms | ロック待ちがstatement_timeoutまで続く |
| PostgreSQL | `idle_in_transaction_session_timeout` | 0（無効） | 30〜60秒 | トランザクションを開いたまま放置 |
| PostgreSQL | `transaction_timeout`（17+） | 0（無効） | statement_timeoutより長く | トランザクションが無限に伸びる |

ぞっとするのはDB側の行です。**タイムアウトがすべて0**です。PostgreSQLは何も打ち切りません。クライアントが先にあきらめても、サーバはそのクエリを実行し続け、CPUとI/Oを握ったまま次のリクエストを遅くします。タイムアウトを設定していないシステムは「失敗しない」のではなく、**遅くなりながらコストを払い続けます。**

### 1.1 Tomcatのconnection-timeoutはコントローラのタイムアウトではない

最も誤解されている設定です。`server.tomcat.connection-timeout`は、**TCP接続を確立したあと、リクエスト行（`GET /orders HTTP/1.1`）が届くまで**の待ち時間です。コントローラがいつまでに終わるべきかとは無関係です。

さらに、広く流布している数字の誤りがあります。「組み込みTomcatの既定は20秒」と書かれた説明をよく見ますが、正確にはこうです。

- Tomcatコネクタの`connectionTimeout`既定値は**60秒（60000ms）**です。
- Tomcat配布物の`server.xml`がこの値を**20秒に設定**しています。そのため単体Tomcatでは20秒に感じられます。
- Spring Bootの`server.tomcat.connection-timeout`は**既定値が空**です。組み込みTomcatは配布物の`server.xml`を読まないので、結果としてコネクタ既定の**60秒**が効きます。

つまり何も設定していないSpring Bootアプリは、遅いクライアント1本を60秒間つなぎ止められます。明示したほうが安全です。

```yaml
server:
  tomcat:
    connection-timeout: 20s   # リクエスト行の受信待ち。コントローラの実行時間とは無関係
```

もっと重要なのは、この値が**リクエスト処理時間を制限しない**ことです。コントローラがタイムアウトなしのDB呼び出しで止まれば、ワーカーは占有されたままです。ワーカーが200個なら最初の200件は待つだけ、201件目からTomcatの`accept-count`（既定100）のキューに溢れます。そこも埋まればOSのバックログに回り、それを超えると接続が拒否されます。

リトルの法則で見ると実感がわきます。

```text
同時処理数 = ワーカー数 ÷ リクエスト処理時間
200 ワーカー ÷ 0.2秒 = 1,000 rps   （正常）
200 ワーカー ÷ 10秒  =    20 rps   （遅いクエリが1本混ざった状態）
```

同じサーバがクエリ1本で1,000 rpsから20 rpsに落ちます。ここでワーカーを400個に増やすと、400件が同時にDBへ押し寄せ、プール待ちが伸び、DBはさらに遅くなります。**ワーカーを増やすのはボトルネックを移動させることで、消すことではありません。**

### 1.2 Spring HTTPクライアントは4.0で名前が変わった

外部APIを呼ぶ側も既定は無制限です。JDKの`HttpClient`はread timeoutを指定しなければ応答を無限に待ち、Apache HttpClientのsocket timeout既定値も0（無制限）です。Spring Bootは値を強制しません。

Spring Boot 4.0ではグローバル設定の名前が整理されました。

| バージョン | グローバル設定 |
|---|---|
| 3.4〜3.5 | `spring.http.client.connect-timeout`、`spring.http.client.read-timeout` |
| 4.0以降 | `spring.http.clients.connect-timeout`、`spring.http.clients.read-timeout` |

4.0で旧名は非推奨になり、`spring.http.clients.*`が後継です。サービスグループ単位で変えたい場合は、HTTP Serviceインターフェース向けの`spring.http.serviceclient.<グループ>.connect-timeout`で上書きできます。

```yaml
spring:
  http:
    clients:
      connect-timeout: 500ms
      read-timeout: 1500ms
```

コードで自前のクライアントを作る場合は`HttpClientSettings`を渡します（Spring Boot 3.5から）。

```java
import java.time.Duration;
import org.springframework.boot.http.client.ClientHttpRequestFactoryBuilder;
import org.springframework.boot.http.client.HttpClientSettings;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.client.RestClient;

@Configuration
class HttpClientConfig {

    @Bean
    RestClient inventoryClient(RestClient.Builder builder) {
        return builder
                .baseUrl("https://inventory.internal")
                .requestFactory(ClientHttpRequestFactoryBuilder.detect()
                        .build(HttpClientSettings.defaults()
                                .withTimeouts(Duration.ofMillis(500), Duration.ofMillis(1500))))
                .build();
    }
}
```

`ClientHttpRequestFactoryBuilder.detect()`はクラスパス上の実装を次の順に選びます。Apache HttpClient → Jetty → Reactor Netty → JDK `HttpClient` → `SimpleClientHttpRequestFactory`。どれが選ばれても`HttpClientSettings`の意味は同じです。ライブラリを替えたらタイムアウトが効かなくなった、という事故を避けるため、起動ログで実際に選ばれたfactoryを一度確認しておくと安心です。

### 1.3 HikariCPの30秒は予算ではなく警告音

HikariCPの`connectionTimeout`の既定値は**30秒**です（最小250ms）。プールからコネクションを借りるまでの待ち時間です。

問題は、この30秒が外部LBのタイムアウトと同じ値になりがちなことです。遅いクエリでプールが枯渇すると、こうなります。

1. リクエストが来てコネクションを要求する。
2. 空きがなく30秒待つ。
3. 30秒後に`SQLTransientConnectionException`が発生する。
4. しかしそのリクエストのクライアントは30秒時点で504を受け取り、既に去っている。

つまり**誰も見ない計算を30秒続け、そのあいだワーカーを占有し続けます。** `connectionTimeout`は「いつあきらめるか」ではなく「どれだけ早くあきらめるか」と読み替えるべきです。実務では2〜3秒が無難です。リクエスト予算が5秒なら、4秒待ってコネクションを得ても残り1秒では何もできません。

関連する既定値も確認します。以下の表は公式ドキュメントと`HikariConfig`のソースに基づきます。

| 設定 | デフォルト | 注意点 |
|---|---|---|
| `maximumPoolSize` | 10 | インスタンス数 × この値がDBの`max_connections`を超えないこと |
| `minimumIdle` | `maximumPoolSize`と同じ | 既定は固定サイズのプール |
| `connectionTimeout` | 30秒（最小250ms） | 250ms未満は無視され30秒に戻る |
| `validationTimeout` | 5秒 | `connectionTimeout`より必ず短く |
| `idleTimeout` | 10分（最小10秒） | `minimumIdle < maximumPoolSize`のときだけ動く |
| `maxLifetime` | 30分（最小30秒） | DBやファイアウォールのidle切断より数秒短く |
| `keepaliveTime` | 2分（最小30秒） | `maxLifetime`より短く。遊休コネクションを定期検証 |
| `leakDetectionThreshold` | 0（無効） | 2000ms以上。返却されないコネクションのスタックトレースをWARNで記録 |

`minimumIdle`が`maximumPoolSize`と同じという点は見落とされがちです。HikariCPの既定は「10個を維持して必要なら増やすプール」ではなく、**「10個固定のプール」**です。`idleTimeout`をどれだけ短くしても、2つの値が同じなら遊休コネクションは減りません。

`maxLifetime`はDB側の切断時間とセットで見ます。クラウドLBのidle切断（たとえば350秒）、MySQLの`wait_timeout`、PostgreSQL手前のPgBouncerが先にコネクションを切ると、プールは死んだコネクションを抱えたまま最初のクエリで失敗します。`maxLifetime`をその時間より数秒短くすれば、プールが先に差し替えます。

### 1.4 pgJDBCのsocketTimeout 0が最も危険

JDBCドライバはプールの下、データベースのすぐ上にいます。ここで無制限の待ちが入ると、上のタイムアウトはすべて飾りになります。

| pgJDBCのプロパティ | デフォルト | 意味 |
|---|---|---|
| `connectTimeout` | 10秒 | ソケット接続確立の制限 |
| `socketTimeout` | **0（無制限）** | ソケット読み取りの制限。通信断やゾンビクエリで永久に待つ |
| `cancelSignalTimeout` | 10秒 | キャンセル要求自体の接続・読み取り制限 |
| `loginTimeout` | 0（無制限） | `DriverManager`レベルの接続待ち |

`socketTimeout`が0だと、サーバが応答を返さないかぎりアプリは待ち続けます。典型例はファイアウォールが通知なしに接続を落とす場合（TCPハーフオープン）です。リクエストは送信済み、応答は永久に来ず、ソケットも閉じません。その状態でワーカーとコネクションが同時に拘束されます。**本番で`socketTimeout`を未設定のままにするのは、選択ではなく事故の予約です。**

`socketTimeout`は秒単位です。URLパラメータで入れるのが最も確実です。

```text
jdbc:postgresql://db.internal:5432/app
  ?connectTimeout=2
  &socketTimeout=5
  &tcpKeepAlive=true
  &ApplicationName=order-api
```

`ApplicationName`を入れておくと、`pg_stat_activity`でどのアプリがどのクエリを握っているかがすぐ分かります。障害時にこの1行が調査時間を大きく縮めます。

## 2. PostgreSQL側のタイムアウトはすべて無効である

サーバ設定も既定はすべて無効です。意味がそれぞれ違うので、1つずつ見ます。

| 設定 | デフォルト | いつ切るか |
|---|---|---|
| `statement_timeout` | 0 | 1つの文がサーバに届いてから完了するまでの時間 |
| `lock_timeout` | 0 | ロック取得の待ち時間。試行ごとに適用 |
| `idle_in_transaction_session_timeout` | 0 | トランザクションは開いているがクエリを送っていない時間 |
| `transaction_timeout`（PG 17+） | 0 | 暗黙の単文トランザクションを含む、トランザクション全体の長さ |

`transaction_timeout`には文書化された罠があります。**この値が`statement_timeout`や`idle_in_transaction_session_timeout`以下だと、長いほうが無視されます。** トランザクションを500ms、statementを2秒にすると、実際には500msで切られます。階層を組むときは順序を守る必要があります。

推奨する順序はこうです。

```text
lock_timeout (300ms)  <  statement_timeout (1s)  <  transaction_timeout (3s)  <  socketTimeout (5s)
```

`socketTimeout`を最も外側に置くのは、内側のタイムアウトが先に発火してほしいからです。そうすればサーバが正常にエラーを返し、コネクションは再利用できる状態で残ります。ソケットが先に切れると、そのコネクションは捨てるしかありません。

設定できる場所は3つあり、目的が異なります。

```sql
-- 1) サーバ全体: すべてのセッションに適用。分析やバッチも切れるので慎重に
ALTER SYSTEM SET statement_timeout = '5s';

-- 2) ロール単位: アプリ用アカウントにだけ適用。最も無難な既定
ALTER ROLE order_app SET statement_timeout = '1s';
ALTER ROLE order_app SET lock_timeout = '300ms';
ALTER ROLE order_app SET idle_in_transaction_session_timeout = '30s';
```

3つめはトランザクション単位で、これが最も正確です。

```sql
BEGIN;
SET LOCAL lock_timeout = '300ms';
SET LOCAL statement_timeout = '1s';
SET LOCAL idle_in_transaction_session_timeout = '30s';
-- このトランザクション内の文だけが上の設定で実行される
SELECT ...
COMMIT;   -- コミットと同時に設定は消える
```

`SET LOCAL`はトランザクション終了時に自動で戻ります。コネクションプールのように接続を使い回す環境で`SET`を使うと、その設定が**次のリクエストのコネクションに残ります。** `SET LOCAL`を使う理由はそこです。

Springでは同じトランザクションが保証される場所で実行します。

```java
@Service
class OrderQueryService {

    private final JdbcTemplate jdbc;

    OrderQueryService(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public List<Order> recentOrders(long userId) {
        // 同じコネクションで実行されるので、SET LOCALはこのトランザクションにだけ効く
        jdbc.execute("SET LOCAL lock_timeout = '300ms'");
        jdbc.execute("SET LOCAL statement_timeout = '1s'");
        jdbc.execute("SET LOCAL idle_in_transaction_session_timeout = '30s'");

        return jdbc.query("SELECT ... FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 50",
                rowMapper, userId);
    }
}
```

`@Transactional(timeout = 1)`も手段ですが意味が違います。SpringのトランザクションタイムアウトはJDBCの`Statement.setQueryTimeout`として渡され、pgJDBCはそれをタイマーとキャンセル要求（`cancelSignalTimeout`を使用）で実装します。サーバに`statement_timeout`を置くのと違い、キャンセル要求がネットワークで詰まると効果が落ちます。両者は代替ではなく補完です。

## 3. 予算は外から内へ削っていく

ここから数字を決めます。順序が重要で、**外側から内側へ降りながら残りの予算を配ります。**

まず全体の上限です。LBの30秒は「ユーザーが待ってくれる時間」ではなく「最後の安全網」です。実際の予算はずっと短くします。SLOがp99 300msなら、あきらめる判断は3〜5秒で十分です。

```text
LB 30秒 ────────────────────────────────── (最終安全網、触らない)
  リクエスト予算 5秒 ───────────────────── (コントローラはこの中で終わる)
    DB処理 1.5秒 ─────────────            (statement_timeout 1秒＋余裕)
      ロック待ち 300ms ──
    外部呼び出し 4.2秒 ─────────────────  (connect 500ms + read 1500ms) × 2回 + バックオフ200ms
```

外部呼び出しでは、リトライが予算をどう食べるかを見ます。

```text
試行1: connect 0.5秒 + read 1.5秒 = 2.0秒
バックオフ: 0.2秒
試行2: connect 0.5秒 + read 1.5秒 = 2.0秒
────────────────────────────────────
最悪 4.2秒
```

リトライを3回にすると最悪6.4秒となり、5秒の予算を超えます。するとLBが先に切り、アプリは切られたリクエストを処理し続けます。**リトライ回数は予算から逆算します。** リトライが必要なら個々のタイムアウトを縮めるか、リトライ全体にデッドラインを掛け、残り時間がなければ試行しません。

```java
// 残り時間を渡す形。時間がなければリトライしない
Instant deadline = Instant.now().plusMillis(4200);

for (int attempt = 1; attempt <= 2; attempt++) {
    Duration remaining = Duration.between(Instant.now(), deadline);
    if (remaining.isNegative() || remaining.isZero()) {
        throw new DeadlineExceededException("inventory call budget exhausted");
    }
    try {
        return callInventory(remaining);   // 残り時間をread timeoutとして使う
    } catch (ResourceAccessException e) {
        if (attempt == 2) throw e;
        sleep(jitter(200));
    }
}
```

要点は**リトライ全体が1つのデッドラインを共有する**ことです。試行ごとに新しいタイムアウトを与えると、リトライは予算を守る装置ではなく、予算を膨らませる装置になります。

予算を1つの設定ファイルにまとめておくと、層の順序が崩れたときにレビューで気づけます。

```yaml
server:
  tomcat:
    threads:
      max: 200
      min-spare: 20
    accept-count: 100
    connection-timeout: 20s

spring:
  http:
    clients:
      connect-timeout: 500ms
      read-timeout: 1500ms
  datasource:
    url: jdbc:postgresql://db.internal:5432/app?connectTimeout=2&socketTimeout=5&tcpKeepAlive=true&ApplicationName=order-api
    hikari:
      maximum-pool-size: 10
      minimum-idle: 10          # 既定と同じ。固定プール
      connection-timeout: 2s    # 既定30秒 → 2秒
      validation-timeout: 1s    # connectionTimeoutより短く
      idle-timeout: 10m
      max-lifetime: 28m         # DB・LBのidle切断より短く
      keepalive-time: 2m
      leak-detection-threshold: 5s
```

`leak-detection-threshold`を有効にすると、借りたまま返していないコードのスタックトレースがWARNで出ます。オーバーヘッドは小さいものの、5秒のしきい値は正当に長いバッチ処理も引っかけます。バッチ用のDataSourceを分けるか、そちらでは値を上げてください。

## 4. プールサイズは勘ではなく計算で決める

次はプールです。よくある間違いは「トラフィックが増えたのでプールを増やす」です。コネクションは無料の資源ではありません。1本ごとにDBサーバ側のプロセス（またはバックエンドスロット）であり、メモリとコンテキストスイッチのコストを払います。

### 4.1 公式

PostgreSQL wikiの古典的な式は今も出発点になります。

```text
connections = (物理コア数 × 2) + effective_spindle_count
```

- **物理コア数**です。ハイパースレッディングで見える論理コアではありません。4コア8スレッドなら4です。
- **effective_spindle_count**は同時に処理できるディスク数です。SSD1台なら1、RAIDならその本数。NVMeやキャッシュヒット率が高い環境では0〜1と見たほうがよいです。
- この式は**DBサーバ基準**です。アプリサーバがDBよりずっと大きいなら、小さいほうであるDBのコア数で計算します。

4コアのDBにSSDなら`(4 × 2) + 1 = 9`で、10本あれば十分です。ところが多くのシステムには50〜100本が設定されています。それが悪い理由は単純です。

- コネクション100本が同時にクエリを送れば、4コアのDBは25倍の競合になります。コンテキストスイッチとロック競合が増え、スループットはむしろ下がります。
- アプリ側には「同時に100件処理できる」という錯覚が生まれます。実際の処理量はコアが決めます。
- 障害時の復旧が遅くなります。100本すべてが同じ遅いクエリを握っていれば、正常なクエリには居場所がありません。

HikariCPのドキュメントの表現が正確です。**「小さなプールに、コネクションを待つスレッドが満ちている状態」** が目標です。コネクションは待合室ではなく作業台です。作業台が4台なら100人の作業員が並ぶのが正常で、その列が短いことがスループットになります。

### 4.2 インスタンス数を掛ける

KubernetesでPod 10個、それぞれ`maximumPoolSize=20`なら、DBには最大**200本**が接続します。PostgreSQLの`max_connections`が100なら既に超過し、新しい接続は`FATAL: sorry, too many clients already`で失敗します。

```text
配備インスタンス数 × maximumPoolSize  <  max_connections − 管理用の余裕
```

ローリングアップデートを忘れてはいけません。`maxSurge: 25%`で10個が一時的に12個になるなら、12 × 10 = 120で計算します。余裕はマイグレーション・監視・運用者の接続用に10〜20%残します。

プールを増やすよりインスタンスを増やすほうが良い場合も多いです。同じ20本でPod 2個が10本ずつ使えば、障害の隔離もでき、ローリングデプロイもできます。

### 4.3 Pool-locking — 1リクエストがコネクションを2本持つとき

プールが小さいと、まれにデッドロックが起きます。コネクションを握ったスレッドが**もう1本**を必要とする構造です。たとえば外側のトランザクションを開いたまま`REQUIRES_NEW`で新しいトランザクションを始める場合や、トランザクション内から別の`DataSource`でバッチを呼ぶ場合です。

HikariCPのドキュメントは最小サイズの式を示しています。

```text
pool_size = Tn × (Cm − 1) + 1

Tn = 最大同時スレッド数
Cm = 1スレッドが同時に持つ最大コネクション数
```

スレッド200、コネクション2本なら`200 × 1 + 1 = 201`です。現実的なプールサイズではありません。この計算が201になるなら、答えは「201に増やせ」ではなく、**「1リクエストが2本持つ構造を直せ」**です。多くはトランザクション境界の誤りか、既存トランザクション内での別コネクション利用です。

### 4.4 仮想スレッドを有効にするとプールがそのまま現れる

`spring.threads.virtual.enabled: true`を有効にすると、Tomcatのワーカー上限が消えます。リクエストごとに仮想スレッドが生まれ、ブロック中はキャリアスレッドを解放します。「スレッド枯渇」は解決したように見えます。

しかしDBのコネクションは10本のままです。変わるのは**待つ主体**です。プラットフォームスレッド200個が詰まる代わりに、数千の仮想スレッドがコネクションを待ちます。待ち行列は無限に伸び、各リクエストの待ち時間が増え、メモリ使用量も増えます。障害の形が「スループット0」から「全リクエストが3秒後にタイムアウト」に変わるだけです。

そのため仮想スレッドを有効にするときは、プールの手前に**明示的なバックプレッシャー**を置きます。セマフォで同時DB処理数を制限し、待ち時間にもタイムアウトを掛けて早く失敗させます。

```java
private final Semaphore dbPermits = new Semaphore(10);

public List<Order> find(long userId) throws InterruptedException {
    if (!dbPermits.tryAcquire(500, TimeUnit.MILLISECONDS)) {
        throw new DbBusyException("db permits exhausted");
    }
    try {
        return orderRepository.findRecent(userId);
    } finally {
        dbPermits.release();
    }
}
```

仮想スレッドの話は[Spring Boot 4の仮想スレッド記事](/ja/posts/spring-boot-4-virtual-threads/)で詳しく扱いました。結論は同じです。**仮想スレッドはスレッドの問題を解くのであって、コネクションという実際の資源の問題は解きません。**

## 5. 枯渇と連鎖障害はこう広がる

タイムアウトがない場合とある場合の違いを図で見ると明確です。まず、どこにもタイムアウトがない場合です。

```mermaid
flowchart TB
  A["遅いクエリ1本<br/>インデックス欠落 · 10秒"] --> B["コネクションを握ったワーカーが10秒ブロック<br/>statement_timeoutなし"]
  B --> C["空きワーカーが減少<br/>200 → 50 → 10"]
  C --> D["accept-count 100のキューが飽和<br/>新しい接続はOSバックログで待機"]
  D --> E["LBの30秒を超える<br/>504 Gateway Timeout"]
  E --> F["クライアントとゲートウェイがリトライ<br/>流入負荷が2〜3倍"]
  F --> G["プール待ちが深刻化<br/>connectionTimeoutの30秒まで"]
  G --> B
```

1行の遅いクエリがサービス全体を止めます。注目すべきは、**どの層も「失敗」していない**ことです。すべて「待っている」だけです。だからログに例外がなく、ダッシュボードには504だけが映ります。

次に、同じ状況でタイムアウトが設定されている場合です。

```mermaid
flowchart TB
  A["遅いクエリ1本<br/>statement_timeout 1秒に到達"] --> B["PostgreSQLがクエリを中断<br/>SQLSTATE 57014 query_canceled"]
  B --> C["pgJDBCが例外で返す<br/>コネクションはプールへ戻る"]
  C --> D["ワーカーを即座に返却<br/>待機中のリクエストなし"]
  D --> E["呼び出し元は1秒以内に5xxまたはフォールバック"]
  E --> F["失敗は1リクエストに閉じる<br/>残り199件は正常に処理"]
```

同じ障害なのに結果が違います。前者はp99が12秒になり、後者はp99が1.1秒でエラー率が0.1%で止まります。**タイムアウトは障害をなくすのではなく、障害の大きさを決めます。**

もう1点。`statement_timeout`で切られるとトランザクションはaborted状態になります。同じトランザクションで次の文を実行すると`current transaction is aborted`になります。例外を握りつぶして続行せず、ロールバックしてリトライ可否を判断してください。リトライは冪等な処理だけにし、基準は[冪等性キーの記事](/ja/posts/idempotency-key-design/)にまとめています。

## 6. 何を見るか — 観測指標

タイムアウトを設定したら、それが実際に発火するかを見ます。Micrometer基準で、次の4つでほとんどの状況が説明できます。

| 指標 | 意味 | 異常のサイン |
|---|---|---|
| `hikaricp.connections.pending` | コネクションを待つスレッド数 | 0以外が続けばプール不足 |
| `hikaricp.connections.timeout` | `connectionTimeout`による失敗回数 | 1以上で即調査 |
| `tomcat.threads.busy` | 使用中のワーカー数 | `config.max`に張り付けば枯渇 |
| `hikaricp.connections.active` | 使用中のコネクション数 | `maximumPoolSize`に張り付けば飽和 |

`hikaricp.connections.pending`が0から動き始めたら、ユーザーはまだ遅いと感じていなくてもプールは飽和しています。これが早期警報になります。

ログでは次の文字列を探します。

```text
HikariPool-1 - Connection is not available, request timed out after 2000ms
```

このログが出たということは、リクエストが**コネクションを得られなかった**ということです。クエリが遅いのではなくプールが満杯で、調査の方向が変わります。

DB側はこう見ます。

```sql
-- いま長時間動いているクエリとセッション
SELECT pid, application_name, state,
       now() - query_start AS running,
       wait_event_type, wait_event,
       left(query, 120) AS query
FROM pg_stat_activity
WHERE state <> 'idle'
ORDER BY running DESC
LIMIT 20;

-- トランザクションだけ開いて遊んでいるセッション
SELECT pid, application_name, now() - state_change AS idle_for
FROM pg_stat_activity
WHERE state = 'idle in transaction'
ORDER BY idle_for DESC;

-- ロック待ちの連鎖
SELECT pid, pg_blocking_pids(pid) AS blockers, left(query, 80)
FROM pg_stat_activity
WHERE cardinality(pg_blocking_pids(pid)) > 0;
```

最後に、p99とタイムアウト値を並べて見ます。p99がタイムアウトの50%を超えていれば余裕がありません。負荷が少し増えただけでタイムアウトし、ユーザーはエラーを見ます。

## 7. 順番に適用するチェックリスト

すでに運用中のサービスに適用するなら、この順が安全です。

1. **現在の値をすべて書き出す。** `server.tomcat.*`、`spring.http.clients.*`、Hikari、JDBC URL、PostgreSQLの`SHOW ALL`。既定任せの項目を先に見つけます。
2. **最も内側から設定する。** `lock_timeout` → `statement_timeout` → `transaction_timeout` → `socketTimeout`。順序を破ると外側が無視されます。
3. **pgJDBCの`socketTimeout`を必ず指定する。** 0（無制限）のままにしません。単位は秒です。
4. **Hikariの`connectionTimeout`を2〜3秒に下げる。** リクエスト予算より短く。
5. **Spring HTTPクライアントのタイムアウトを設定する。** バージョンに合ったキー（`spring.http.clients.*`）を使い、実際に選ばれたfactoryをログで確認します。
6. **リトライに全体デッドラインを掛ける。** 試行回数 × 個別タイムアウトが予算を超えないことを計算します。
7. **プールサイズをコア数から再計算する。** `インスタンス数 × maximumPoolSize < max_connections × 0.8`を確認します。
8. **`leakDetectionThreshold`を有効にする。** 最初は5秒。バッチが混在するならDataSourceを分けます。
9. **4つの指標をダッシュボードに載せる。** `pending`、`timeout`、`busy`、`active`。
10. **負荷試験で検証する。** わざと遅いクエリを入れ、エラー率とp99がどこで止まるかを見ます。タイムアウトが機能していれば、エラー率が上がりp99は固定されます。それが正常な形です。

## まとめ

タイムアウトは性能設定ではなく、**失敗の形を決める設計**です。タイムアウトのないシステムは失敗しない代わりに、遅くなり、資源を握り、最終的に全体が止まります。逆に各層に予算があれば、遅いクエリ1本はその1リクエストを失敗させて終わります。

3文にまとめるとこうです。

- **内側のタイムアウトは外側より短く。** 忘れやすいのはDB（すべて0）とJDBCの`socketTimeout`（0）。
- **リトライはデッドラインを共有させる。** そうでなければリトライは負荷増幅器になります。
- **プールは小さく、待ちは短く。** コネクション数はコア数とDBの上限で決まり、トラフィックでは決まりません。

この3つが揃えば、次の障害は「サービス全体が12秒止まる」事件ではなく、「一部のリクエストが1秒で失敗する」アラートで済みます。
