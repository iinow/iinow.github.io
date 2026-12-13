---
layout: post
title: "Spring @Transactional実務設計：ロールバックルール、接続プールのデッドロック、Replicaルーティング"
summary: "チェック例外はコミットされ、内側の例外を外で握りつぶしても全体が静かにロールバックされ、REQUIRES_NEWは1スレッドに接続を2本持たせます。プロキシ、ロールバック規則、プールの計算、Replicaルーティング、AFTER_COMMIT、OSIVをソースで確認しました。"
image: /img/og/spring-transactional-pitfalls-ja.png
image_alt: "Spring @Transactional実務設計：ロールバックルール、接続プールのデッドロック、Replicaルーティング"
category: 開発
lang: ja
ref: spring-transactional-pitfalls
permalink: /ja/posts/spring-transactional-pitfalls/
---

<dl class="facts">
  <div><dt>既定プロキシ</dt><dd>CGLIB</dd></div>
  <div><dt>チェック例外</dt><dd>コミット</dd></div>
  <div><dt>REQUIRES_NEW</dt><dd>2<small>接続</small></dd></div>
  <div><dt>プール式</dt><dd>N×(C−1)+1</dd></div>
  <div><dt>OSIV既定</dt><dd>on</dd></div>
</dl>

## 「コミットは成功したのに注文が消えた」

火曜日の夜に監査ログを追加しました。水曜日の朝、経理担当者から連絡が来ました。「昨夜の注文12件が帳簿にありません」。アプリケーションログには、役に立つ行がひとつだけありました。

```
org.springframework.transaction.UnexpectedRollbackException:
  Transaction silently rolled back because it has been marked as rollback-only
```

その上には、私たちのコードが `try-catch` で静かに握りつぶした `OutOfStockException` がありました。在庫切れで失敗した注文は失敗するのが正しく、監査ログは残るはずでした。実際には**注文も監査ログも1件も残らず**、コントローラは200を返していました。

`@Transactional` は覚えやすく、だからこそ実務で最もよく誤用されるアノテーションです。この記事では、本番で実際に壊れる6か所を整理します。

1. **同じクラス内で `this.method()` として呼んだメソッドの `@Transactional` が何もしなかった。**
2. **内側で発生した例外を外側で握りつぶしたのに、コミット時に `UnexpectedRollbackException` が発生し、保存したものがすべて消えた。**
3. **`REQUIRES_NEW` の監査ログを付けた後、トラフィックが増えると `Connection is not available, request timed out after 30000ms` が出始めた。**
4. **`readOnly = true` を付けたのに replica へ行かず、primary だけを使っていた。**
5. **`AFTER_COMMIT` リスナーで保存した通知履歴が静かに消えた。**
6. **何も設定していないのに OSIV が有効で、外部APIを呼んでいる間ずっと接続を握っていた。**

6つとも「アノテーションを付ければトランザクションになる」というモデルが間違っていることから生じます。トランザクションは**プロキシを通った呼び出し**にだけ付き、**既定のロールバック対象は非チェック例外だけ**で、**境界を越えるたびに接続という有限な資源を1本多く掴みます**。この記事はその3つの文をコードとソースで確認します。

## 1. `@Transactional` はメソッドではなく呼び出し経路に付く

### 1.1 プロキシが入り込む地点

`@Transactional` は、アノテーションを読んで何かをしてくれる魔法ではありません。Spring はその Bean を**プロキシで包み**、プロキシのメソッドが呼ばれたときに `TransactionInterceptor` がトランザクションを開始し、元のオブジェクト（target）のメソッドを呼び、結果に応じてコミットまたはロールバックします。つまりトランザクションが付くのは**プロキシを通った呼び出し**です。

```mermaid
flowchart TB
  C["OrderController"] --> P["OrderService プロキシ"]
  P --> I["TransactionInterceptor"]
  I --> T["トランザクション開始"]
  T --> M["target.placeOrder()"]
  M --> S["this.saveHistory()<br/>プロキシを通らない"]
  S --> X["@Transactional 無視<br/>外側のTxに参加するだけ"]
  M --> H["historyService.save()<br/>別のBean"]
  H --> P2["HistoryService プロキシ"]
  P2 --> I2["REQUIRES_NEW 実行"]
```

プロキシの作り方は2種類あり、Spring Boot の既定値が実務では重要です。

| | JDK動的プロキシ | CGLIB |
|---|---|---|
| 作り方 | インターフェースを実装 | クラスを継承（バイトコード生成） |
| 注入型 | インターフェースで注入する必要 | 具象クラスで注入できる |
| できないこと | インターフェースにないメソッド | `final` クラス、`final`・`private` メソッド |
| Boot の既定 | `spring.aop.proxy-target-class=false` のときだけ | **既定** |

Spring Boot 4.0 の `TransactionAutoConfiguration` はこう分岐します。

```java
@EnableTransactionManagement(proxyTargetClass = false)
@ConditionalOnBooleanProperty(name = "spring.aop.proxy-target-class", havingValue = false)
static class JdkDynamicAutoProxyConfiguration { }

@EnableTransactionManagement(proxyTargetClass = true)
@ConditionalOnBooleanProperty(name = "spring.aop.proxy-target-class", matchIfMissing = true)
static class CglibAutoProxyConfiguration { }
```

`matchIfMissing = true` が要点です。**何も設定しなければ CGLIB** なので、インターフェースを実装したサービスもクラスプロキシで包まれます。CGLIB は継承でプロキシを作るため、`final` メソッドには介入できません。`final` メソッドに `@Transactional` を付けても、**例外も警告もなく**トランザクションは付きません。Kotlin ではクラスが既定で `final` なので、`kotlin-spring`（all-open）プラグインがなければ同じことがクラス単位で起こります。

### 1.2 自己呼び出し：静かに何も起きない

最も多い形です。

```java
@Service
public class OrderService {

    private final OrderRepository orderRepository;
    private final HistoryRepository historyRepository;

    @Transactional
    public void placeOrder(OrderCommand command) {
        Order order = orderRepository.save(Order.from(command));
        saveHistory(order);          // this.saveHistory(order) と同じ
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void saveHistory(Order order) {
        historyRepository.save(History.of(order));
    }
}
```

`placeOrder` はプロキシを通るのでトランザクションが開きます。しかし `placeOrder` の内側で `this` は**プロキシではなく元のオブジェクト**です。したがって `saveHistory` の呼び出しはインターセプタを通らず、`REQUIRES_NEW` は実行されず、その保存は外側のトランザクションにそのまま参加します。外側がロールバックすれば、「ロールバックしても残すべき監査ログ」も一緒に消えます。

外側のメソッドに `@Transactional` がなければもっと静かです。トランザクションがまったくないので各保存が自分のコミットとして出ていき、途中で失敗すると**前半だけ保存された状態**が残ります。

### 1.3 直す3つの方法

**第一に、構造を分けます。** 実務ではほぼ常にこれが正解です。

```java
@Service
@RequiredArgsConstructor
public class OrderService {

    private final OrderRepository orderRepository;
    private final OrderHistoryService historyService;   // 別のBean

    @Transactional
    public void placeOrder(OrderCommand command) {
        Order order = orderRepository.save(Order.from(command));
        historyService.save(order);   // プロキシを通る
    }
}
```

**第二に、境界をコードで書きます。** トランザクションが必要な呼び出しが1〜2か所だけのとき、あるいはトランザクション内の外部API呼び出しを外に出したいときに有効です。Boot は `TransactionTemplate` Bean を自動構成します。

```java
@Service
@RequiredArgsConstructor
public class OrderService {

    private final TransactionTemplate txTemplate;
    private final OrderRepository orderRepository;

    public void placeOrder(OrderCommand command) {
        txTemplate.executeWithoutResult(status -> {
            orderRepository.save(Order.from(command));
        });
        // ここからはトランザクションの外：外部API、通知送信
    }
}
```

**第三に、プロキシを自分自身に注入します。** `@Lazy OrderService self` や `AopContext.currentProxy()` を使う方法ですが、勧めません。`AopContext` は `exposeProxy = true` が必要で、スレッドに紐づいた状態に依存し、非同期やテストで静かに壊れます。構造を分けるコストより、この仕組みを理解して維持するコストのほうが大きいです。

### 1.4 付いているか確認する方法

自己呼び出しは目で見つけにくいので、テストで確認するほうが速いです。

```java
@Test
void placeOrder_は実際のトランザクション内で動く() {
    orderService.placeOrder(command);
    // サービス内部に一時的にこの1行を入れて確認する
    // assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isTrue();
}
```

`TransactionSynchronizationManager.isActualTransactionActive()` が `false` なら、その時点でトランザクションはありません。`REQUIRES_NEW` が本当に新しいトランザクションを開いたかは、`isCurrentTransactionReadOnly()` やプールのアクティブ接続数（1リクエストで2本）で確認できます。

## 2. 既定のロールバック対象は非チェック例外だけ

### 2.1 チェック例外はコミットされる

Spring の既定のロールバック規則は `DefaultTransactionAttribute.rollbackOn` にそのまま書かれています。ロールバック対象は **`RuntimeException` と `Error`** だけです。チェック例外（`Exception`、`IOException`、自作の `BusinessException extends Exception`）は**コミット**されます。

| 投げた例外 | 既定の動作 | よくある誤解 |
|---|---|---|
| `RuntimeException` の派生 | ロールバック | — |
| `Error` の派生 | ロールバック | — |
| チェック `Exception` の派生 | **コミット** | 「例外ならロールバック」 |
| `rollbackFor = Exception.class` | ロールバック | — |
| `noRollbackFor = DuplicateKeyException.class` | コミット | 「常にロールバック」 |

この規則が特に危険なのは**非対称性**のためです。`@Repository` から出る `DataAccessException` は非チェック例外なのでロールバックされます。その結果、「DBが落ちればロールバックされるのに、自作の検証例外では前半が保存されたままコミットされる」という状況になります。

```java
@Transactional
public void approve(Long requestId) throws ApprovalException {
    Approval approval = approvals.findById(requestId).orElseThrow();
    approval.approve();
    pointService.grant(approval);            // ここまでDBに反映
    if (approval.needsReview()) {
        throw new ApprovalException("要確認");   // チェック例外 → コミット！
    }
}
```

`approve()` の状態変化と付与したポイントがそのままコミットされ、呼び出し側は「失敗した」という例外を受け取ります。次のリトライでポイントがもう一度付与されます。

対応は2つです。例外を非チェックにする（`class ApprovalException extends RuntimeException`）か、そのメソッドだけに規則を付けます。

```java
@Transactional(rollbackFor = ApprovalException.class)
public void approve(Long requestId) throws ApprovalException { ... }
```

### 2.2 全体で切り替えるスイッチ（6.2+）

Spring Framework 6.2 から、`@EnableTransactionManagement` にグローバルなロールバック方針が付きました。`RollbackOn` enum の javadoc はこう書いています。

> Indicate the rollback behavior for rule-based transactions without custom rollback rules: default is rollback on unchecked exception, this can be switched to rollback on any exception (including checked).

```java
@Configuration
@EnableTransactionManagement(rollbackOn = RollbackOn.ALL_EXCEPTIONS)
class TransactionConfig { }
```

Boot の自動構成は `AbstractTransactionManagementConfiguration` Bean が既にあれば退くので、自分で宣言したこの設定が優先されます。ただし**グローバルスイッチ**である点をはっきり見る必要があります。`rollbackFor`/`noRollbackFor` が付いたメソッドはその規則が優先されますが、規則のないすべてのメソッドの動作が変わります。「失敗してもコミットして痕跡を残す」ことに依存したコードがあれば、それは静かにロールバックへ変わります。稼働中のサービスに入れるスイッチではなく、新規サービスやテストで差分を確認してから入れるスイッチです。

### 2.3 `UnexpectedRollbackException` の正体

`PROPAGATION_REQUIRED`（既定値）では、内側のメソッドは**新しいトランザクションを開かず、既存のトランザクションに参加**します。参加したトランザクションで非チェック例外が出ると、インターセプタはロールバックを実行する代わりに、**現在のトランザクションを rollback-only としてマーク**します。物理トランザクションの所有者は外側だからです。

そのとき外側が例外を `try-catch` で握りつぶして正常に返すと、外側のインターセプタはコミットを試みます。トランザクションマネージャはその時点で rollback-only の印を見て、**コミットをロールバックに変えたうえで** `UnexpectedRollbackException` を投げます。

```mermaid
sequenceDiagram
  participant C as クライアント
  participant O as OrderFacade
  participant S as StockService
  participant T as TransactionManager
  C->>O: placeOrder()
  O->>T: BEGIN (REQUIRED)
  O->>S: deduct()
  S->>T: 既存トランザクションに参加
  S-->>S: OutOfStockException
  S->>T: setRollbackOnly()
  S-->>O: 例外が伝播
  O->>O: try-catch で握りつぶす
  O->>T: COMMIT を試みる
  T-->>O: UnexpectedRollbackException
```

```java
@Transactional
public void placeOrder(OrderCommand command) {
    orderRepository.save(Order.from(command));
    try {
        stockService.deduct(command.sku(), command.qty());   // 内側で RuntimeException
    } catch (OutOfStockException e) {
        log.warn("在庫不足、注文は維持: {}", command.orderId());   // ここで終わったと思った
    }
}
```

開発者は「在庫引当だけ失敗して注文は残る」と考えていましたが、実際には**注文も残らず**、例外メッセージも `OutOfStockException` ではなく `Transaction silently rolled back because it has been marked as rollback-only` です。原因追跡が難しい理由がここにあります。インターセプタは `Participating transaction failed - marking existing transaction as rollback-only` を DEBUG で残すので、そのロガーを DEBUG にしておくと原因に早く届きます。

正しい処理戦略は4つです。

1. **例外をそのまま上げる。** 最も多い正解です。部分失敗を握りつぶしたいなら `try-catch` をトランザクションの**外**（コントローラ、`@RestControllerAdvice`）へ移します。
2. **失敗すべき処理を別トランザクションに分ける。** `stockService.deduct` に `REQUIRES_NEW` を付ければ、その失敗は自分のトランザクションで終わり、外側は影響を受けません。代わりに3節のコストを払います。
3. **明示的にロールバックをマークする。** 「このトランザクションはコミットしてはいけない」をコードに残すときに使います。

   ```java
   TransactionAspectSupport.currentTransactionStatus().setRollbackOnly();
   ```
4. **コミットしたいなら `noRollbackFor` を使う。** 「例外は投げるが、ここまでの変更は残す」という意味を明示的に書く方法です。

`@Transactional` の中で `catch (Exception e) { log.error(...); }` だけして抜けるコードは、それ自体では何もロールバックしないことを覚えておくべきです。ロールバックは**例外がプロキシの外へ出たとき**に起きます。

## 3. `REQUIRES_NEW`：1スレッドが接続を2本持つ

### 3.1 一時停止（suspend）の意味

`REQUIRES_NEW` は「既存トランザクションに参加せず、新しく開始する」です。そのためにトランザクションマネージャは既存トランザクションを**一時停止**します。スレッドに紐づいたリソース（EntityManager、コネクションホルダー）を外しておき、新しいトランザクションが終わったら戻します。

ここで重要なのは**接続が返却されない**ことです。一時停止は「このスレッドがいま使っていない」という印にすぎず、物理接続は外側のトランザクションが終わるまでそのまま占有されます。したがって `REQUIRES_NEW` の区間では、1つのスレッドが**物理接続を2本**同時に掴みます。

```java
@Service
@RequiredArgsConstructor
public class AuditService {

    private final AuditRepository auditRepository;

    @Transactional(propagation = Propagation.REQUIRES_NEW, timeout = 3)
    public void recordDenied(String actor, String reason) {
        auditRepository.save(AuditLog.denied(actor, reason));
    }
}
```

### 3.2 プール枯渇は算数である

HikariCP の wiki の「Pool-locking」の節は、この状況の式をそのまま書いています。

> The calculation of pool size in order to avoid deadlock is a fairly simple resource allocation formula: **pool size = Tn x (Cm - 1) + 1**. Where Tn is the maximum number of threads, and Cm is the maximum number of simultaneous connections held by a single thread.

`REQUIRES_NEW` を使うリクエストは `Cm = 2` です。リクエストスレッドが200本（Tomcat の既定 `max-threads`）なら、デッドロックを絶対に避けるプールサイズは `200 × (2 − 1) + 1 = 201` です。現実的なプールサイズ（10〜20）では、**プールが埋まった瞬間にすべてのスレッドが2本目の接続を待って止まります。**

小さな例で確認します。プール10本、同時リクエスト10本、どのリクエストも `REQUIRES_NEW` を1回呼ぶとします。

| 時点 | アクティブ接続 | 待機スレッド | 状態 |
|---|---|---|---|
| リクエスト5本 | 10（外側5＋内側5） | 0 | 正常 |
| リクエスト10本 | 10（外側10） | 10 | 内側の接続待ち |
| `connectionTimeout` 経過後 | 10 | 10 | 全員 `SQLTransientConnectionException` |

10本のスレッドがそれぞれ外側の接続を掴んだまま2本目を待ち、その接続を返す人がいません。30秒（Hikari の既定 `connectionTimeout`）後に全員失敗します。

```
java.sql.SQLTransientConnectionException: HikariPool-1 - Connection is not available,
request timed out after 30000ms.
```

この失敗は**トラフィックが少し増えた瞬間に突然**現れます。負荷試験で20 TPSまで平気だったものが30 TPSで崩れる形なので、原因をコードではなくインフラで探してしまいがちです。

### 3.3 同じ行に触れればロックでも出会う

接続だけの問題ではありません。`REQUIRES_NEW` の内側が、外側のトランザクションがすでに更新した行に触れると、内側は**外側が握っている行ロック**を待ちます。外側は内側の終了を待ち、内側は外側の終了を待ちます。同じスレッドの2本の接続が互いを待つ構造です。

PostgreSQL の `lock_timeout` の既定値は `0`（無限待機）で、`statement_timeout` も既定 `0` です。そのためこの状態は早く失敗せず、接続を2本握ったまま**永遠に**ぶら下がります。DB のデッドロック検出が2セッションの循環を捕まえることもありますが、片方が `SELECT ... FOR UPDATE` ではなく単純な `UPDATE` 待ちなら捕まらず、`lock_timeout` まで耐え続けます。

### 3.4 いつ `REQUIRES_NEW` が正当か

正当な場所は狭く、はっきりしています。

- **親がロールバックしても残すべき短い書き込み。** 監査ログ、アクセス拒否の記録、失敗履歴。
- **親のロックに触れない別テーブル。** 3.3 のデッドロックを避ける条件です。
- **時間の短い処理。** `timeout` を必ず付け、最悪の待ち時間を切ります。

```java
@Transactional(propagation = Propagation.REQUIRES_NEW, timeout = 3)
public void recordDenied(String actor, String reason) { ... }
```

逆に、**リクエスト経路の途中で外部API呼び出しや大量バッチを `REQUIRES_NEW` で包む**のは避けるべきです。その瞬間、1リクエストが接続を2本握り、2本目を取る時間に外部APIのタイムアウトがそのまま入ってきます。

通知やイベント発行のように「親のコミット後に確実に処理する」ことが目的なら、`REQUIRES_NEW` より **Outbox パターン**が優れています。同じトランザクション内で outbox テーブルに書くだけで、別のワーカーがコミット済みの行だけを読んで発行します。接続を余分に掴まず、消失もありません。実装の詳細は [Transactional Outbox パターン](/ja/posts/transactional-outbox-pattern/) と [タイムアウトとコネクションプール設計](/ja/posts/timeout-and-connection-pool-design/) にまとめてあります。

## 4. `readOnly = true` は3つのヒントを同時に動かす

### 4.1 JPA：flush を止める

`@Transactional(readOnly = true)` を付けると、Spring の `HibernateJpaDialect` がセッションの flush モードを変えます。ソースには理由まで書かれています。

```java
protected FlushMode prepareFlushMode(Session session, boolean readOnly) {
    FlushMode flushMode = session.getHibernateFlushMode();
    if (readOnly) {
        // We should suppress flushing for a read-only transaction.
        if (!flushMode.equals(FlushMode.MANUAL)) {
            session.setHibernateFlushMode(FlushMode.MANUAL);
            return flushMode;
        }
    }
    ...
}
```

`FlushMode.MANUAL` になると、コミット直前の自動 flush がなくなります。トランザクション専用の EntityManager なら `session.setDefaultReadOnly(true)` も一緒に掛かり、ロードしたエンティティが読み取り専用になってダーティチェックの対象から外れます。参照だけのサービスに `readOnly = true` を付けろというのは性能の話でありながら、**誤って flush が出るのを防ぐ安全装置**でもあります。

### 4.2 JDBC：ドライバがトランザクションを `READ ONLY` で始める

`@Transactional` の readOnly は JDBC の `Connection.setReadOnly(true)` にも渡されます。PostgreSQL ドライバ（pgjdbc）は `readOnlyMode` の既定値が `transaction` なので、**`autoCommit = false` かつ readOnly が true なら `BEGIN READ ONLY` を送ります。** そのトランザクションでの書き込みはサーバーに拒否されます。

```
ERROR: cannot execute INSERT in a read-only transaction
```

重要なのは**タイミング**です。ドライバはトランザクションを開始するとき（`BEGIN`）にこのフラグを読みます。したがって readOnly がトランザクション開始後に適用されると、ドライバはすでに通常の `BEGIN` を送っており、サーバー側のトランザクションは読み取り専用ではありません。「readOnly を付けたのに replica にも行かず、読み取り専用でもない」というよくある経路です。

### 4.3 ルーティング：接続をいつ取るかがすべて

Replica ルーティングの核心の問いはひとつです。**「このトランザクションが読み取り専用かどうかを知っている時点で接続を取るか。」**

`AbstractRoutingDataSource` は `getConnection()` が呼ばれたときに `determineCurrentLookupKey()` で対象を選びます。ところが `DataSourceTransactionManager` の `doBegin` は**接続を先に取得し、そのあとで** readOnly などの属性を接続に適用します。つまりキーを決める瞬間、readOnly フラグはまだ立っていません。OSIV が有効ならリクエスト開始時点で EntityManager がバインドされるので、状況はさらに悪くなります。

`LazyConnectionDataSourceProxy` がこの問題を消します。このプロキシはトランザクション開始時に接続を取らず、**最初の Statement が実行されるとき**に取ります。その時点では readOnly フラグがすでに決まっているので、ルーティングが正しく動きます。javadoc もこの効果を明記しています。

> This DataSource proxy allows to avoid fetching JDBC Connections from a pool unless actually necessary. … As a bonus, this allows for taking the transaction-synchronized read-only flag and/or isolation level into account in a routing DataSource.

6.1.2 からは、読み取り専用トランザクションで使う DataSource を別に指定できます（`setReadOnlyDataSource`）。ルーティングキーを自分で計算しなくてよいという意味です。

```mermaid
flowchart TB
  subgraph oldWay ["AbstractRoutingDataSource だけを使う場合"]
    A["トランザクション開始"] --> B["getConnection()"]
    B --> C["lookupKey を計算<br/>readOnly フラグはまだ無い"]
    C --> D["Primary 接続"]
  end
  subgraph newWay ["LazyConnectionDataSourceProxy を前に置く場合"]
    E["トランザクション開始"] --> F["接続を取らない"]
    F --> G["最初の Statement"]
    G -->|readOnly true| H["Replica"]
    G -->|readOnly false| I["Primary"]
  end
  oldWay --> newWay
```

```java
@Configuration
class DataSourceConfig {

    @Bean
    DataSource routingDataSource(@Qualifier("primary") DataSource primary,
                                 @Qualifier("replica") DataSource replica) {
        AbstractRoutingDataSource routing = new AbstractRoutingDataSource() {
            @Override
            protected Object determineCurrentLookupKey() {
                return TransactionSynchronizationManager.isCurrentTransactionReadOnly()
                        ? "replica" : "primary";
            }
        };
        routing.setDefaultTargetDataSource(primary);
        routing.setTargetDataSources(Map.of("primary", primary, "replica", replica));
        routing.afterPropertiesSet();
        return routing;
    }

    @Bean
    DataSource dataSource(DataSource routingDataSource) {
        // 接続取得を最初の Statement まで遅らせ、readOnly フラグを見えるようにする
        return new LazyConnectionDataSourceProxy(routingDataSource);
    }
}
```

ルーティングキーを自分で扱わず、6.1.2 の機能だけを使う方法もあります。

```java
@Bean
DataSource dataSource(@Qualifier("primary") DataSource primary,
                      @Qualifier("replica") DataSource replica) {
    LazyConnectionDataSourceProxy proxy = new LazyConnectionDataSourceProxy(primary);
    proxy.setReadOnlyDataSource(replica);   // 読み取り専用トランザクションだけ replica
    return proxy;
}
```

### 4.4 ルーティングを有効にした後に残る罠

- **Replica の遅延（lag）。** 書いてすぐ読む経路では、保存したばかりの値が replica にまだありません。「注文作成後に詳細を開く」のように書き込み直後の結果を見る経路は primary に固定する必要があります。トランザクション1つでは表現できないので、リクエスト単位で「このリクエストは primary のみ」というフラグを置くのが一般的です。
- **読み取り専用トランザクション内の書き込み。** アプリケーションコードが誤って `save()` を呼ぶと、replica なら `cannot execute ... in a read-only transaction` で落ちます。これは安全装置が働いたということなので、readOnly を外すのではなくコードを直します。
- **既存トランザクションとの設定差。** `validateExistingTransaction` を有効にすると、readOnly や分離レベルが既存トランザクションと食い違ったときに `IllegalTransactionStateException` で知らせます。静かに誤った接続を使うよりましです。

## 5. `@TransactionalEventListener` の `AFTER_COMMIT` はすでにコミット後

### 5.1 段階ごとに何ができるか

`@TransactionalEventListener` はトランザクション同期の段階に合わせてリスナーを実行します。既定は `AFTER_COMMIT` です。

| 段階 | 実行時点 | トランザクション状態 | その中のDB書き込み |
|---|---|---|---|
| `BEFORE_COMMIT` | コミット直前 | 生きている | 参加して一緒にコミット |
| `AFTER_COMMIT`（既定） | コミット直後 | リソースは紐づくが**もうコミット不可** | 静かに消失 |
| `AFTER_ROLLBACK` | ロールバック直後 | 終了 | 静かに消失 |
| `AFTER_COMPLETION` | 両方 | 終了 | 静かに消失 |

`AFTER_COMMIT` で `save()` を呼ぶと、コードは例外なく通り、参照もできます。データだけが消えます。Spring のメンテナの回答はこの現象を正確に説明しています。

> When your `@TransactionalEventListener` method is invoked after the transaction has already been committed, the transaction is still active for the current thread; however, you can no longer commit changes with that transaction.

`TransactionSynchronization.afterCompletion` の javadoc も同じことを言っています。

> The transaction will have been committed or rolled back already, but the transactional resources might still be active and accessible. As a consequence, any data access code triggered at this point will still "participate" in the original transaction, allowing to perform some cleanup (with no commit following anymore!), unless it explicitly declares that it needs to run in a separate transaction.

### 5.2 イシュー #26974 が残した結論

この動作は [spring-framework#26974](https://github.com/spring-projects/spring-framework/issues/26974) として報告されました。タイトルどおり `AFTER_COMMIT` リスナーの `save()` が「静かに捨てられる」問題で、結論は**バグではなく設計**でした。メンテナは「works as designed」として閉じ、その後、同じ内容を `TransactionPhase` の javadoc にもっと目立つように書くために再度開きました。つまりフレームワークが直してくれる問題ではなく、私たちが境界を理解すべき問題です。

### 5.3 直す方法

リスナーで本当にDBを書く必要があるなら、**明示的に新しいトランザクション**を開く必要があります。形は2つあります。

```java
@Component
@RequiredArgsConstructor
public class OrderEventListener {

    private final NotificationRepository notificationRepository;
    private final PlatformTransactionManager txManager;

    @TransactionalEventListener          // AFTER_COMMIT
    public void on(OrderPlacedEvent event) {
        TransactionTemplate template = new TransactionTemplate(txManager);
        template.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        template.executeWithoutResult(status ->
                notificationRepository.save(Notification.of(event)));
    }
}
```

`@Transactional` を付けた**別のBean**を呼ぶ方法も同じ効果です。

```java
@Component
@RequiredArgsConstructor
public class OrderEventListener {

    private final NotificationWriter writer;   // 別のBean

    @TransactionalEventListener
    public void on(OrderPlacedEvent event) {
        writer.write(event);                   // REQUIRES_NEW が実際に適用される
    }
}
```

```java
@Component
@RequiredArgsConstructor
public class NotificationWriter {

    private final NotificationRepository notificationRepository;

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void write(OrderPlacedEvent event) {
        notificationRepository.save(Notification.of(event));
    }
}
```

さらに2つを足すのがよいです。

- **冪等にする。** コミット後にリスナーが失敗すると再試行の経路がありません。後で別ワーカーに移すときのためにキーを残しておきます。
- **リクエストスレッドで長い処理をしない。** リスナーはコミットしたスレッドで同期実行されるので、ここで外部APIを呼ぶと応答時間がそのまま伸びます。`@Async` に渡せば接続の問題は減りますが、例外がどこにも報告されない失敗モードが生まれます。

「コミットした事実を確実に届ける」ことが目的なら Outbox が正解です。同じトランザクションで outbox 行を書き、別ワーカーがコミット済みの行だけを発行すれば、リスナーの失敗モード自体が消えます。[Transactional Outbox パターン](/ja/posts/transactional-outbox-pattern/) と [冪等性キーの設計](/ja/posts/idempotency-key-design/) をあわせて見るとよいです。

## 6. OSIV は Boot 4.0 でも既定で有効

### 6.1 既定値の根拠

Spring Boot 4.0 の `JpaBaseConfiguration` はこう宣言しています。

```java
@ConditionalOnBooleanProperty(name = "spring.jpa.open-in-view", matchIfMissing = true)
protected static class JpaWebConfiguration { ... }
```

`matchIfMissing = true` — **設定しなければ有効です。** そして値が `null`（つまり利用者が明示していない）なら、起動時に警告を残します。

```
spring.jpa.open-in-view is enabled by default. Therefore, database queries may be
performed during view rendering. Explicitly configure spring.jpa.open-in-view to disable this warning
```

既定値を無効にしようという提案は [spring-boot#47547](https://github.com/spring-projects/spring-boot/issues/47547) として上がり、4.0 直前という理由で見送られました。

> We discussed this today and we'd like to review the default setting of `spring.jpa.open-in-view` at some point, but we aren't ready to make any changes this close to 4.0.0-RC1. All things considered, we're going to leave things as they are for now.

### 6.2 何が問題か

OSIV は HTTP リクエストが始まるときに EntityManager を開き、リクエストが終わるときに閉じます。Hibernate は遅延取得モードで**最初の Statement で接続を掴み、EntityManager が閉じるまで返しません。** つまりトランザクションが終わった後のビューレンダリング、外部API呼び出し、ファイル処理の時間にも**接続を1本占有し続けます**。

症状は2つです。

- **プール枯渇。** 同時リクエスト200本のうち100本が応答直前に外部APIを3秒呼ぶと、その3秒間は接続100本が遊んでいます。プールが20本なら、ほとんどのリクエストが `Connection is not available` で落ちます。
- **隠れたN+1。** 遅延ロードがビューでも動くので、「なぜクエリが200回出るのか」をサービス層だけ見ても分かりません。OSIV を切るとその場で `LazyInitializationException` になり、問題が見えます。

### 6.3 切った後にやること

```yaml
spring:
  jpa:
    open-in-view: false
```

切るとトランザクション外の遅延ロードが即座に失敗します。その失敗を消す方法は「また付けること」ではなく、**必要なデータをトランザクション内で全部取ってくること**です。

```java
public interface OrderRepository extends JpaRepository<Order, Long> {

    @Query("""
            select o from Order o
            join fetch o.items i
            join fetch i.product
            where o.id = :id
            """)
    Optional<Order> findWithItemsById(Long id);
}
```

```java
@Transactional(readOnly = true)
public OrderDetailResponse get(Long id) {
    return orderRepository.findWithItemsById(id)
            .map(OrderDetailResponse::from)      // DTOに変換して境界の外へ
            .orElseThrow(() -> new OrderNotFoundException(id));
}
```

fetch join が不適切なコレクション構成なら `@EntityGraph`、`@BatchSize`、DTO プロジェクションで対応します。原則はひとつです。**トランザクション境界の外へ出るのはエンティティではなくDTO**でなければなりません。

OSIV はサーブレットMVCにだけ適用されます。バッチ・スケジューラ・メッセージコンシューマーには元々ないので、「Webでは動くがバッチで `LazyInitializationException`」になるコードは、すでに設計が誤っているコードです。

## 7. デプロイ前チェックリスト

- [ ] トランザクション境界を越える呼び出しは**別のBean**を通っているか。同一クラス内の呼び出しは `TransactionSynchronizationManager.isActualTransactionActive()` で確認する。
- [ ] `final` クラス・`final` メソッドに `@Transactional` を付けていないか（Kotlin は all-open プラグインを確認）。
- [ ] チェック例外を投げるトランザクションメソッドに `rollbackFor` があるか、例外を非チェックに変えたか。
- [ ] `@Transactional` の中で例外を握りつぶしていないか。握りつぶす必要があるなら `setRollbackOnly()` を明示したか。
- [ ] `REQUIRES_NEW` を使う経路がリクエスト経路にあるか。あるならプールサイズと同時実行数で `Tn × (Cm − 1) + 1` を計算したか。
- [ ] `REQUIRES_NEW` の内側が親のロックした行に触れていないか。
- [ ] `readOnly = true` のトランザクションが実際に replica へ行くか、接続を最初の Statement で取るか確認したか。
- [ ] 書き込み直後の読み取りが replica の遅延に当たらないか。
- [ ] `AFTER_COMMIT` リスナーのDB書き込みが `REQUIRES_NEW` または Outbox に分離されているか。
- [ ] `spring.jpa.open-in-view` を明示したか。切ったなら遅延ロードがDTO・fetch joinで解決されているか。

## まとめ

`@Transactional` の罠は、ほとんどが**境界についての誤解**から生まれます。プロキシを通らない呼び出しにトランザクションはなく、チェック例外はコミットされ、トランザクションを新しく開くたびに接続を1本余分に掴み、コミットが終わった後には書けるトランザクションがありません。この4つの文をコードとソースで確認しておけば、`UnexpectedRollbackException` も、30秒後の `Connection is not available` も、ずっと早く原因に届きます。

関連して [タイムアウトとコネクションプール設計](/ja/posts/timeout-and-connection-pool-design/)、[Transactional Outbox パターン](/ja/posts/transactional-outbox-pattern/)、[分散ロック設計](/ja/posts/distributed-lock-design/)、[仮想スレッドと Spring Boot 4](/ja/posts/spring-boot-4-virtual-threads/) をあわせて読むと、境界の設計がもう一段整理されます。
