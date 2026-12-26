---
layout: post
title: "Kotlinコルーチン実務設計：構造的並行性、例外とキャンセル、SpringBoot4・VirtualThreads"
summary: "kotlinx.coroutines 1.11.0・Kotlin 2.4.21・Spring Boot 4.2 を基準に、構造的並行性、例外とキャンセルの落とし穴、Dispatcher、Flowのバックプレッシャー、仮想スレッドとの比較、runTestまで整理します。"
image: /img/og/kotlin-coroutines-spring-boot-4-design-ja.png
image_alt: "Kotlinコルーチン実務設計：構造的並行性、例外とキャンセル、SpringBoot4・VirtualThreads"
category: 開発
lang: ja
ref: kotlin-coroutines-spring-boot-4-design
permalink: /ja/posts/kotlin-coroutines-spring-boot-4-design/
---

<dl class="facts">
  <div><dt>最新GA</dt><dd class="long">1.11.0 <small>05-08</small></dd></div>
  <div><dt>Kotlin基準</dt><dd class="long">2.4.21 <small>Boot 4.2</small></dd></div>
  <div><dt>次のリリース</dt><dd class="long">1.12.0 <small>rc01</small></dd></div>
  <div><dt>仮想スレッド比較</dt><dd class="long">MVC + VT</dd></div>
</dl>

`suspend fun`を一つ付ければブロッキング処理が非同期になるという期待は、最初の障害で崩れます。コルーチンはスレッドをなくしません。処理が止まる地点で**協調的にスレッドを譲る**モデルであり、譲ったコルーチンを再開させることも、キャンセルされたコルーチンを実際に止めることも、コードが協力して初めて動きます。だから構文より先に決めるべきは、**このコルーチンの寿命を誰が持つのか**、失敗したとき**例外がどこまで流れるのか**です。

基準は次のとおりです。Spring Boot 4.2.0が管理するkotlinx.coroutinesは**1.11.0**（2026-05-08 GA）、Kotlinは**2.4.21**、Spring Frameworkは**7.1.0**です。2026-12-18には**1.12.0-rc01**が公開され、`nonCancellable`の導入、`await`から`consume`への改名、`limitedParallelism`の飢餓バグ修正など、長く残っていた課題に手を付けました。本稿は1.11.0を基準に書き、1.12.0-rc01で変わる点はその都度示します。

第1章で構造的並行性の骨組み、第2章でキャンセルと例外、第3章でDispatcher、第4章でFlowとバックプレッシャー、第5章でSpring Boot 4.2との統合と仮想スレッド比較、第6章でテスト・可観測性・チェックリストの順に進みます。スレッドモデルそのものを先に比べたい場合は[Spring Boot 4 の仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/)、タイムアウト予算は[タイムアウトとコネクションプール実務設計](/ja/posts/timeout-and-connection-pool-design/)にまとめてあるので、ここではコルーチン側の選択肢と境界に絞ります。

1. 実行モデルと構造的並行性 — `CoroutineScope`、`Job`と`SupervisorJob`、`coroutineScope`と`supervisorScope`
2. キャンセルと例外伝播の落とし穴 — `CancellationException`を飲み込むコード、`CoroutineExceptionHandler`、`nonCancellable`
3. Dispatcherの選択とブロッキングの隔離 — `Default`・`IO`・`limitedParallelism()`、タイムアウト
4. Flow・Channel・バックプレッシャー — coldとhot、`buffer`・`conflate`・`collectLatest`、`flatMapMerge`
5. Spring Boot 4.2・Framework 7.1との統合と仮想スレッド — WebFluxコルーチン、コンテキスト伝播、MVC + VTとの比較
6. テスト・可観測性・実務チェックリスト — `runTest`、`DebugProbes`、OpenTelemetry

## 1. 実行モデルと構造的並行性

### 1.1 コルーチンが変えるものと変えないもの

`suspend fun`はコンパイラが**ステートマシン**に変換し、中断地点で呼び出し元に実際のスレッドを返します。中断地点（`delay`、`await`、`withContext`など）に達すると、そのスレッドは別のコルーチンを実行します。これが、スレッド8本で数千のコルーチンが交代しながら動く理由です。

変わらないものもはっきりしています。

- `Thread.sleep`、JDBC、ブロッキングHTTPクライアントは**今もスレッドをつかんだまま**です。コルーチン内で呼んでも譲りません。
- コルーチンのスタックは小さく、ほぼありません。ライブラリAPIがディスパッチャに結び付いていれば、ブロッキング呼び出し一つで`Default`プールの並列度を丸ごと、つまりCPUコア数分だけ食いつぶせます。
- コルーチンの利点は速度ではなく**寿命と失敗のルール**です。親子ツリー、キャンセル伝播、例外伝播、構造的な待ち合わせがコードで強制されます。

### 1.2 Scope・Job・親子関係

`coroutineScope { }`の中で`launch`や`async`を呼ぶと、新しいコルーチンは**子**になります。親は子がすべて終わるまで戻りません。子の一つが例外で失敗すると兄弟の子がキャンセルされ、例外は親へ上がります。呼び出し元がキャンセルされれば子全体が一緒にキャンセルされます。この三文が構造的並行性のすべてです。

```kotlin
suspend fun loadDashboard(userId: String): Dashboard = coroutineScope {
    val profile = async { profileClient.fetch(userId) }
    val orders = async { orderClient.recent(userId) }
    Dashboard(profile.await(), orders.await())
}
```

`coroutineScope`と`supervisorScope`の違いは**失敗を兄弟に広げるか**です。ダッシュボードでおすすめの取得が失敗してもプロフィールと注文は見せたいなら、隔離します。

```kotlin
suspend fun <T> Deferred<T>.awaitOrNull(): T? = try {
    await()
} catch (e: CancellationException) {
    throw e
} catch (e: Exception) {
    null
}

suspend fun enrich(userId: String): Enriched = supervisorScope {
    val profile = async { profileClient.fetch(userId) }
    val recommendations = async { recommendClient.fetch(userId) }
    Enriched(profile.await(), recommendations.awaitOrNull())
}
```

注意点は`catch (e: Exception)`の中で`CancellationException`を投げ直すことです。このパターンが第2章の主題になります。

| 手段 | 子の失敗が兄弟に | 呼び出し元へ | 使う場所 |
|---|---|---|---|
| `coroutineScope { }` | 伝播 — 兄弟をキャンセル | 例外を投げ直す | 一つのリクエストの並列処理 |
| `supervisorScope { }` | 隔離 — 兄弟は継続 | 失敗した子の`await()`で | 一部が失敗しても残りを生かすとき |
| `SupervisorJob()`を持つ長寿命`CoroutineScope` | 隔離 | 直接は届かない（`CoroutineExceptionHandler`） | サービス・コンポーネントが持つスコープ |
| ビルダーに`Job()`を直接渡す | 構造そのものが切れる | 呼び出し元は知らない | 使わない |

### 1.3 構造を壊す四つのアンチパターン

**① `GlobalScope`** — 親がないので、呼び出し元がキャンセルされてもリクエストが終わっても動き続けます。キャンセルする手段も、失敗を受け取る方法もありません。Spring Frameworkのドキュメントのコントローラ例にも`/deferred`で`GlobalScope.async`を使うものがありますが、そのまま写さないでください。

**② ビルダーに`Job()`を直接渡す** — `launch(Job()) { ... }`や`async(Job() + Dispatchers.IO) { ... }`は、親のJobを新しいJobに差し替えます。親は待たず、キャンセルせず、失敗も受け取れません。kotlinx.coroutines **1.11.0**は、ビルダーに`Job`を渡す書き方をdeprecatedとして示すlint関数を追加しました（#4435）。コンパイルエラーではなくlint警告なので、IDEや静的解析を有効にしておく必要があります。

**③ サービス内でその場限りの`CoroutineScope(Dispatchers.IO)`を作る** — スコープを作った瞬間、誰がキャンセルするのか誰も知らない孤児になります。コンポーネントにスコープを注入し（Springなら`CoroutineScope`ビーンを登録）、寿命をアプリケーション終了に結び付けます。

**④ リクエスト処理経路での`runBlocking`** — イベントループやプールのスレッドをつかんで待ちます。テストと`main`だけで使い、`suspend`関数の中では使いません。`runBlocking`のスコープ内で子が失敗したとき、キャンセル伝播と待ち合わせが同期コードのようには動かない点も落とし穴です。

### 1.4 全体構造

```mermaid
flowchart TB
  S["@RestControllerのsuspend関数<br/>リクエストスコープ"] --> CS["coroutineScope<br/>子をすべて待つ"]
  CS --> A1["async: プロフィール取得<br/>withContext IO"]
  CS --> A2["async: 注文履歴<br/>withContext IO"]
  CS --> A3["async: おすすめ<br/>Defaultディスパッチャ"]
  A1 --> J["親Job<br/>子が終われば完了"]
  A2 --> J
  A3 --> J
  J --> R["レスポンス組立後に返却"]
  A2 -.->|"例外"| X["兄弟をキャンセル<br/>親へ例外を伝播"]
  X --> EH["CoroutineExceptionHandler<br/>ルートスコープでのみ呼ばれる"]
```

### 1.5 先に決める五つのこと

1. リクエスト・処理の寿命を誰が持つか — `coroutineScope`、`supervisorScope`、長寿命スコープのどれか（1・2章）
2. キャンセルとタイムアウトを協調的に受け入れるか — `CancellationException`を投げ直しているか（2章）
3. ブロッキング処理をどのディスパッチャで隔離し、並列数をいくつに絞るか（3章）
4. ストリームをcoldな`Flow`に置くか、hotな`StateFlow`・`SharedFlow`で共有するか、バックプレッシャーをどこに置くか（4章）
5. Spring MVC + 仮想スレッドとWebFlux + コルーチンのどちらを基準ランタイムにするか（5章）

## 2. キャンセルと例外伝播の落とし穴

### 2.1 協調的キャンセル

`Job.cancel()`はコルーチンを即座に殺しません。状態を「キャンセルしてほしい」に変えるだけです。コルーチンは次の中断地点で初めて`CancellationException`を受け取ります。その間に長いループやブロッキング呼び出しがあれば、その間キャンセルは無視されます。

```kotlin
suspend fun processAll(items: List<Item>) = coroutineScope {
    for (item in items) {
        ensureActive()          // キャンセル済みならCancellationExceptionを投げる
        process(item)           // 中断のない重い処理でも次の項目の前に止まる
    }
}
```

- `ensureActive()` — キャンセル済みなら即座に`CancellationException`を投げます。`isActive`は真偽値で確認するだけです。
- `yield()` — 現在のスレッドを他のコルーチンに譲り、キャンセルも確認します。
- ブロッキング呼び出し中なら`runInterruptible`で包み、`Thread.interrupt()`が届くようにします。JDBCはドライバ次第で割り込みを無視するので、ソケットタイムアウトと`withTimeout`を併用します。
- クリーンアップブロック（`finally`）もキャンセル状態で実行されます。その中の中断関数はすぐキャンセルされるため、2.4節の`nonCancellable`が必要になります。

### 2.2 CancellationExceptionを飲み込むコード

最も多く、最も遅れて見つかるバグです。

```kotlin
// 悪い例: キャンセルが飲み込まれる
suspend fun load(id: String): User? = runCatching {
    api.fetch(id)
}.getOrNull()
```

`runCatching`は`Throwable`全体を捕まえます。呼び出し元がタイムアウトしたりリクエストがキャンセルされて`CancellationException`が投げられても、`null`に変わって正常に返ります。呼び出し元は処理が終わったと思って次へ進み、キャンセルされたはずのコルーチンは動き続けてDB接続とCPUをつかみます。`catch (e: Exception)`も同じです。`CancellationException`は`Exception`のサブタイプだからです。

```kotlin
// 正しい例: キャンセルは投げ直し、業務例外だけ処理する
suspend fun load(id: String): User? = try {
    api.fetch(id)
} catch (e: CancellationException) {
    throw e
} catch (e: IOException) {
    null
}
```

- `withTimeout`が投げる`TimeoutCancellationException`も`CancellationException`のサブタイプです。タイムアウトだけ捕まえたいなら`catch (e: TimeoutCancellationException)`で個別に捕まえ、他のキャンセルはそのまま通します。
- `finally`の中で例外を投げると元の例外を上書きします。クリーンアップの失敗はログに残し、元の例外を生かします。
- `Flow.catch { }`演算子は協調的キャンセルの伝播ではなく、上流の例外を扱います。`collect`ブロック内の`try/catch`も同じルールです。
- Springの`@Transactional`プロキシも既定のロールバックは`RuntimeException`と`Error`だけです。`CancellationException`がコルーチン境界の外へ漏れるとトランザクション処理が崩れることがあります。トランザクション境界は`withContext`・`coroutineScope`の内側に置き、キャンセルはそのまま通します。トランザクションの落とし穴は[Spring @Transactional実務設計](/ja/posts/spring-transactional-pitfalls/)にまとめました。

### 2.3 launchとasync、CoroutineExceptionHandlerの範囲

| ビルダー | 例外が兄弟・親へ | 呼び出し元が受け取る方法 | ハンドラ |
|---|---|---|---|
| `launch` | 即伝播 — 兄弟をキャンセル | 受け取れない（`Job`のみ返す） | ルートコルーチンの`CoroutineExceptionHandler` |
| `async` | 親へ伝播 — 兄弟をキャンセル | `Deferred.await()`で投げ直す | `await`するとハンドラを通らない |
| `withContext` | そのまま呼び出し元へ | `try/catch` | なし |
| `coroutineScope` | 子の失敗で兄弟をキャンセルし、呼び出し元へ | `try/catch` | 子のハンドラは無視 |
| `supervisorScope` | 隔離 — 兄弟は継続 | 失敗した子の`await()` | ルートの子ならハンドラ |

`CoroutineExceptionHandler`は名前ほど「すべての例外を捕まえる」仕組みではありません。

- **ルートコルーチンのコンテキストにあるときだけ**呼ばれます。例外を親へ渡す子コルーチンのコンテキストに入れても無視されます。だから`CoroutineScope(SupervisorJob() + handler)`や最上位の`launch`に付けます。
- `CancellationException`は捕まえません。正常なキャンセルはエラーではないからです。
- `async`は例外を`Deferred`にしまい、`await()`で呼び出し元に投げるので、呼び出し元が処理する構造ではハンドラを通りません。`supervisorScope`の中で`async`を作って`await`を忘れると、例外は静かに消えます。
- JVMでは捕まえられなかった例外が最終的にスレッドの`UncaughtExceptionHandler`へ行きます。全体ログ・アラートはそこに付け、コルーチンごとの文脈は`CoroutineName`とMDCで残します。

```kotlin
val handler = CoroutineExceptionHandler { _, e ->
    log.error("処理されなかったコルーチン例外", e)
}

// アプリケーション寿命のスコープ: ルートの子の例外がハンドラへ届く
@Bean(destroyMethod = "cancel")
fun applicationScope(): CoroutineScope =
    CoroutineScope(SupervisorJob() + Dispatchers.Default + handler)
```

### 2.4 クリーンアップ — `withContext(NonCancellable)`から`nonCancellable`へ

`finally`の中でコネクションを閉じたり一時ファイルを消したりする中断関数を呼ぶと、すでにキャンセルされたコルーチンなので最初の中断地点で`CancellationException`になります。長くの間、答えは`withContext(NonCancellable)`でした。

```kotlin
// 1.11.0以前
try {
    stream.writeTo(file)
} finally {
    withContext(NonCancellable) {
        stream.close()
    }
}
```

`NonCancellable`は`Job`を実装したオブジェクトで、`withContext`以外の用途に使うと構造的並行性が壊れます。`withContext(NonCancellable + Dispatchers.IO)`のように他の要素を混ぜると、ブロック終了後に元のディスパッチャへ戻る地点で**prompt cancellation**により`CancellationException`が発生し、元の例外を覆い隠します。そのため公式ドキュメントは、`NonCancellable`だけを`withContext`に渡し、内側でもう一度`withContext(Dispatchers.IO)`を使うよう案内しています。

**1.12.0-rc01**はこの落とし穴を消す**`nonCancellable { }`**関数を追加しました（#4768）。

```kotlin
// 1.12.0-rc01以降
try {
    stream.writeTo(file)
} finally {
    nonCancellable {
        withContext(Dispatchers.IO) { stream.close() }
    }
}
```

`nonCancellable`は`coroutineScope`のようにブロックを`CoroutineScope`で受け取り、呼び出し元のキャンセルと無関係に最後まで実行します。ブロック内で`launch`した子も待ちます。一方で**prompt cancellationの保証はありません。**ブロック終了直後に呼び出し元がキャンセルされたかを確かめてくれないので、クリーンアップの後にも処理を続けるなら`ensureActive()`を一度呼びます。

- 1.12.0-rc01で`NonCancellable`オブジェクトはdeprecated警告（WARNING）になり、1.13でERROR、1.14でHIDDENの予定です。`nonCancellable`は実験的マークなしで公開されました。
- まだ1.11.0のプロジェクトなら`withContext(NonCancellable)`のままで構いませんが、他のコンテキスト要素を混ぜないルールだけ守ります。

### 2.5 Kotlin 2.4.20 — `StackTraceRecoverable`

コルーチンのスタックトレース復旧は、あるコルーチンで起きた例外を別のコルーチンが投げ直すとき、発生元と投げ直した場所の両方を示すために例外のコピーを作る機能です。これまではコンストラクタがメッセージ・原因・両方・なしのいずれかを取る例外にしか自動で働きませんでした。エラーコードのように**必須引数がほかにある例外**はコピーを作れず、スタックから文脈が抜けていました。

**Kotlin 2.4.20**（2026-09-07）は標準ライブラリに`StackTraceRecoverable`インターフェースを追加し、ライブラリが`kotlinx.coroutines`に依存せずにコピーの作り方を定義できるようにしました（KT-86595）。

```kotlin
@OptIn(ExperimentalStdlibCoroutineSupportApi::class)
class PaymentDeclinedException private constructor(
    val code: Int,
    cause: Throwable?,
) : IllegalStateException("決済拒否コード $code", cause),
    StackTraceRecoverable {

    constructor(code: Int) : this(code, null)

    override fun copyForStackTraceRecovery(): PaymentDeclinedException =
        PaymentDeclinedException(code, this)
}
```

- `copyForStackTraceRecovery()`で新しいインスタンスを返します。コピーを作りたくないなら`null`を返します。
- `@OptIn(ExperimentalStdlibCoroutineSupportApi::class)`が必要です。インターフェースは全ターゲットにありますが、`kotlinx.coroutines`が使うのはJVMだけです。
- **1.12.0-rc01**はクラスパスからクラスが消えたときにスタックトレース復旧がクラッシュする問題（#4677）も直しました。
- 同じ2.4.20で、JVM 21+ターゲットの`when`の`invokedynamic`コンパイルがStable・既定有効になりました（KT-78079）。コルーチンとは直接関係ありませんが、Boot 4.2が管理するKotlin 2.4.21のバイトコードが変わる部分です。

### 2.6 キャンセルと例外が流れる道

```mermaid
flowchart TB
  P["親コルーチン<br/>coroutineScope"] --> C1["子A: launch"]
  P --> C2["子B: async"]
  C1 -.->|"RuntimeException"| PX["親へ例外を伝播"]
  C2 -.->|"IOException"| F["Deferredに例外を保持"]
  F -->|"await呼び出し"| PX
  PX --> CC["兄弟A・Bをキャンセル<br/>CancellationException"]
  CC --> CE["finallyのクリーンアップ<br/>nonCancellableで包む"]
  PX --> H{"ルートコルーチンか"}
  H -->|"はい"| EH["CoroutineExceptionHandler<br/>またはスレッド既定ハンドラ"]
  H -->|"いいえ"| UP["祖先のJobへ伝播"]
```

## 3. Dispatcherの選択とブロッキングの隔離

### 3.1 Default・IO・Unconfined

| ディスパッチャ | スレッド | 既定の大きさ | 使う場所 |
|---|---|---|---|
| `Dispatchers.Default` | 共有プール（`DefaultDispatcher-worker-N`） | `max(2, CPUコア数)` | CPU演算、中断関数API |
| `Dispatchers.IO` | `Default`と同じプール | 並列上限`max(64, コア数)`、`kotlinx.coroutines.io.parallelism`で変更 | JDBC、ファイル、ブロッキングHTTP |
| `Dispatchers.Main` | UIスレッド | 1 | Android・JavaFXのUI更新 |
| `Dispatchers.Unconfined` | 中断を再開したスレッドのまま | なし | テスト・特殊用途。業務コードの既定にしない |

知っておきたい実装の詳細が三つあります。

- `Default`と`IO`は**同じスレッドプール**を共有します。`Default`から`withContext(Dispatchers.IO)`へ移るときは、実際のスレッド切り替えなしで同じスレッドのまま続行しようとします。
- `IO`の上限は厳密なスレッド数ではなく、**同時に実行中のブロッキング処理の数**の上限です。起動・終了中のスレッドが一時的に超えることはあります。
- `IO.limitedParallelism(n)`で作ったビューは`IO`の上限に縛られません（elasticity）。概念上は無制限プールの上のビューで、平常時はスレッドを共有します。そのため`IO`（64）と別ビュー`limitedParallelism(100)`を並べると、ピークでは`64 + 100`件が同時に動けます。

### 3.2 limitedParallelism — 名前付きの専用ビュー

外部APIやDBが同時に受け付ける数が決まっているなら、その数字をコードに出します。

```kotlin
private val dbDispatcher = Dispatchers.IO.limitedParallelism(16, "db")
private val paymentDispatcher = Dispatchers.IO.limitedParallelism(4, "payment-gateway")
```

- 第二引数`name`は1.9.0から対応しています（#4023）。スレッドダンプやDebugProbesで、どのビューなのかが名前で見えます。
- `limitedParallelism(1)`はアクセスを直列化します。共有状態を守る**ロックではなく実行順序の保証**なので、その中から同じビューへ入り直す入れ子の呼び出しがあると永遠に待ちます。
- `Default.limitedParallelism(n)`で作ったビューが満杯になると`Default`全体が飢える問題がありました（#4802）。**1.12.0-rc01**がワーカーの再ディスパッチを公平性リクエストに変えて修正しています（#4804）。合わせて直した`IO`・`Default`の進行停止バグ（#4743、#4528、#4751）も同じリリースです。`Default`の上に忙しいlimitedビューを載せているなら、1.12 GAを待って移るほうが安全です。

### 3.3 withContextの切り替えコスト

`withContext`は毎回別のスレッドへ飛ばす演算ではありません。

- **同じディスパッチャ**なら`isDispatchNeeded()`がfalseを返す高速経路で、ディスパッチなしにブロックを実行します。
- `Default` ↔ `IO`は同じプールなので、同じスレッドのまま続行する場合が多いです。
- ユーザー定義のディスパッチャや`limitedParallelism`ビューへの切り替えには、実際のディスパッチコストがかかります。

だからルールは二つです。小さな関数一つずつを`withContext(Dispatchers.IO)`で包まず、**ブロッキング区間全体を一度包みます。**そして`withContext`は**prompt cancellation**を守ります。ブロックが成功しても、元のディスパッチャへ戻る地点でキャンセルが検知されれば`CancellationException`を投げます。ブロックの結果よりキャンセルが勝つという意味です。

### 3.4 JDBC・ブロッキングI/Oの隔離

JPA・JDBC・MyBatisは宣言を見れば同期です。コルーチン内で呼べば呼び出したスレッドをつかみます。WebFluxのリクエスト処理スレッド（イベントループ）でそのまま呼べば、そのスレッドが塞がり、他のリクエストまで止まります。

```kotlin
@Repository
class OrderRepository(private val jdbc: JdbcClient) {

    suspend fun find(id: Long): Order? = withContext(dbDispatcher) {
        jdbc.sql("select * from orders where id = ?")
            .param(id)
            .query(OrderRow::class.java)
            .optional()
            .orElse(null)
    }
}
```

- 隔離の場所は**リポジトリやクライアントアダプターの境界一か所**に置きます。コントローラやサービスまで`withContext`が広がると、ディスパッチャが業務コードの関心事になります。
- `runInterruptible { ... }`はブロッキング呼び出し中にキャンセルが来ると`Thread.interrupt()`で起こそうとします。ソケットreadのように割り込みに反応する呼び出しに向き、割り込みを無視するドライバには効きません。
- コネクションプールが許す同時クエリ数が`dbDispatcher`の並列数より小さければ、ボトルネックはコルーチンではなく**HikariCPの待ち行列**になります。プールサイズとタイムアウトを一緒に見ます（5.7節）。
- JDK 21+では仮想スレッド実行器（`Executors.newVirtualThreadPerTaskExecutor().asCoroutineDispatcher()`）を専用ディスパッチャとして使えます。ブロッキング呼び出しの多いクライアントに有効ですが、ピン留め（pinning）やプール設定といった仮想スレッドの制約がそのまま付いてきます。

### 3.5 1.11.0 — CoroutineDispatcherをコンテキストキーにするのが非推奨に

1.10以前は`coroutineContext[CoroutineDispatcher]`で現在のディスパッチャを取り出していました。**1.11.0**は`CoroutineDispatcher`をコルーチンコンテキストのキーにすることを非推奨とし、`ContinuationInterceptor`を使うよう案内します（#4333）。

```kotlin
// 1.10以前
val dispatcher = coroutineContext[CoroutineDispatcher] ?: Dispatchers.Default

// 1.11.0以降
val dispatcher =
    coroutineContext[ContinuationInterceptor] as? CoroutineDispatcher ?: Dispatchers.Default
```

ディスパッチャをキーにしていたユーティリティ関数やインターセプターがあれば検索して置き換えます。1.11.0の小さな追加としては`CompletableDeferred.asDeferred`（読み取り専用の`Deferred`ビュー、#4408）と、`StateFlow`を返す`StateFlow.onSubscription`のオーバーロード（#4275）があります。

### 3.6 タイムアウト — `withTimeout`と`withTimeoutOrNull`

```kotlin
val user = withTimeout(300.milliseconds) { userClient.fetch(id) }
val cached = withTimeoutOrNull(50.milliseconds) { cache.get(id) }   // なければnull
```

- `withTimeout`は時間切れで`TimeoutCancellationException`を投げます。この例外は`CancellationException`のサブタイプなので、2.2節のルールがそのまま当てはまります。`catch (e: Exception)`で捕まえると、タイムアウトが正常な流れのように見え、キャンセル伝播も切れます。
- `withTimeoutOrNull`はタイムアウトを`null`に変えます。「なくてもよい補助的な取得」にだけ使い、必須の依存には`withTimeout`で失敗を見せます。
- `withTimeout`は**協調的**です。ブロッキング呼び出しは止めません。タイムアウトの中にJDBCを入れるなら`runInterruptible`やソケットタイムアウトを併用します。
- 入れ子にするときは外側の予算が内側より大きい必要があります。例えばリクエスト全体が5秒なら、内側の呼び出しは1〜2秒にし、残り時間だけ待つようにします。階層ごとの予算と`statement_timeout`は[タイムアウトとコネクションプール実務設計](/ja/posts/timeout-and-connection-pool-design/)にあります。
- コルーチンのタイムアウトをリトライと一緒に使うときは、試行回数と全体予算を別々に持ちます。リトライストームは[サーキットブレーカーとリトライの実務設計](/ja/posts/circuit-breaker-and-retry-design/)を参照してください。

### 3.7 Dispatcherの選択

```mermaid
flowchart TD
  Q["この処理はスレッドをつかんで待つか"] -->|"いいえ: CPU演算・suspend API"| D["Dispatchers.Default"]
  Q -->|"はい: JDBC・ファイル・ブロッキングHTTP"| IO["Dispatchers.IO<br/>上限 max(64, コア数)"]
  D --> DQ{"直列化が必要か"}
  DQ -->|"はい"| D1["Default.limitedParallelism(1)"]
  DQ -->|"いいえ"| D2["共有Defaultプール"]
  IO --> IQ{"外部の上限に合わせて<br/>同時数を絞るか"}
  IQ -->|"はい"| I1["IO.limitedParallelism(n, 名前)"]
  IQ -->|"いいえ"| I2["共有IOビュー"]
  I1 --> T["withTimeout・withTimeoutOrNullで上限"]
  I2 --> T
```

## 4. Flow・Channel・バックプレッシャー

### 4.1 coldなFlowとhotなStateFlow・SharedFlow

| 種類 | 生産の時点 | 値の保持 | 主な用途 |
|---|---|---|---|
| `Flow` | 収集のたびに新しく実行（cold） | なし | 取得パイプライン、ストリーミング応答 |
| `StateFlow` | 常に生きている（hot） | 最新値1つ、同じ値はまとめる | UI・リクエスト状態、キャッシュのスナップショット |
| `SharedFlow` | 常に生きている（hot） | `replay`・`extraBufferCapacity`で設定 | イベントのブロードキャスト |
| `Channel` | 作成時からバッファを持つ | `capacity`（既定はrendezvous） | 処理の分配（fan-out）、単一消費者（actor） |

- `Flow`は**収集する側が生産の速さを決めます。**`emit`は消費者が処理するまで中断するので、自然なバックプレッシャーが生まれます。
- `StateFlow`は現在値が常にあり、`.value`で読めます。同じ値（`equals`）は再び流さず、新しい収集者には最新値をすぐ届けます。
- `SharedFlow`の既定バッファは0です。複数の収集者へ欠落なく届けるには`extraBufferCapacity`を設定するか、遅い収集者を捨てる方針（`onBufferOverflow`）を決めます。
- `Channel`は`send`と`receive`が揃うまで止まるrendezvousが既定です。`capacity`でバッファを決め、コルーチン間の作業キューとして使います。

### 4.2 buffer・conflate・collectLatest

素の`Flow`は生産者と消費者が一列に順番に動きます。消費が遅ければ生産も遅くなります。その間に緩衝を置くのが`buffer`、`conflate`、`collectLatest`です。

```kotlin
// 生産者は16件先まで進み、消費者は順番に処理
priceFeed.flowOn(Dispatchers.IO)
    .buffer(16)
    .collect { price -> update(price) }

// 中間値は捨てて最新値だけ処理 — UI・ダッシュボード
priceFeed.conflate().collect { price -> render(price) }

// 新しい値で前の処理ブロックをキャンセル — 検索・オートコンプリート
queryChanges.collectLatest { query -> search(query) }
```

| 演算子 | すること | 注意点 |
|---|---|---|
| `buffer(n)` | 生産者と消費者の間に容量nのチャネルを置く | 順序は維持、メモリにn件 |
| `conflate()` | バッファ容量1・`DROP_OLDEST` — 最新値だけ消費 | 中間値の欠落を許容できる場面だけ |
| `collectLatest { }` | 新しい値で前のブロックをキャンセル | ブロック内に後始末（`finally`）を書く |
| `flowOn(ディスパッチャ)` | **上流**の演算子・生産者のコンテキストを変える | 下流の`collect`は収集側のディスパッチャのまま |
| `channelFlow { }` | 複数のコルーチンから`send`で同時生産 | 子コルーチンを構造的に待つ |
| `buffer(n, BufferOverflow.DROP_OLDEST)` | バッファが満杯なら最も古い値を捨てる | 既定は`SUSPEND` |

`flowOn`の位置が重要です。`flowOn`は**自分より上**にだけ適用され、収集する側には適用されません。だから`collect`の中でブロッキング呼び出しをしても、`flowOn(Dispatchers.IO)`がそのブロックを移してはくれません。収集ブロックのブロッキングは`collect`を`withContext`で包むか、`flowOn`をパイプラインの先頭に置きます。

### 4.3 flatMapMerge・flatMapLatest

一つのイベントが複数の非同期取得へ広がるときに使います。

```kotlin
suspend fun enrichAll(ids: List<Long>): List<Detail> =
    ids.asFlow()
        .flatMapMerge(concurrency = 8) { id ->
            flow { emit(detailClient.fetch(id)) }.flowOn(dbDispatcher)
        }
        .toList()
```

- `flatMapMerge(concurrency)`は内部`Flow`を最大concurrency件まで並列に走らせ、結果を到着順に流します。N+1取得をコルーチンに変えるときの既定の選択です。
- `flatMapLatest`は新しい値が来たら前の内部`Flow`をキャンセルします。検索語が変わったら前の取得を捨てるパターンです。
- `flatMapConcat`は内部`Flow`を一つずつ順番に流します。順序がそのまま意味になる場合にだけ使います。
- **1.12.0-rc01**は`flatMapMerge`が上流を原子的に開始しない問題（#4815）と、`merge`・`flatMapMerge`の後に`buffer`を付けたときにバッファが融合しない問題（#4795）を直しました。

### 4.4 1.11.0・1.12.0-rc01の変更点

| バージョン | 変更 | 実務への影響 |
|---|---|---|
| 1.11.0 | `SharedFlow.asFlow()`を追加（#4530） | hotストリームを`Flow`型として渡し、収集者がhotの意味論を意識しないようにする。`replay`やバッファの挙動はそのまま |
| 1.11.0 | `Flow`を`Map`に集める終端演算子 — `associate`、`associateBy`、`associateWith`、`groupBy`（#1541） | `toList().toMap()`の回避策が不要になる |
| 1.11.0 | `Nothing`を返す`StateFlow.collectLatest`のオーバーロード（#4454） | `collectLatest`の後の到達不能コードをコンパイラが教えてくれる |
| 1.11.0 | `SharedFlow`の購読者と発行者が同時にキャンセルされると状態が壊れるバグ（#4583）、`flowOn`の`ThreadContextElement`更新の不具合（#4403） | アップグレード推奨 |
| 1.12.0-rc01 | `flow`のemitが単純な経路で約20%高速化（#4767） | ホットパスのパイプラインで体感しやすい |
| 1.12.0-rc01 | emit時のスレッドコンテキスト要素の復元漏れ（#4754）、バッファなし`SharedFlow`の散発的な取りこぼし（#4759） | コンテキスト・イベント消失の修正 |
| 1.12.0-rc01 | ソースをキャンセルしていた`await`オーバーロードを`consume`へ改名（#4329）、`mayInterruptIfRunning`を追加（#4814） | `kotlinx-coroutines-jdk8`（Future）・`kotlinx-coroutines-guava`の`await()`を使っていたコードは`consume()`へ。`Deferred.await()`はそのまま |

`consume`への改名は、二種類の`await`を区別するためです。`Deferred.await()`は複数の購読者が個別に待ってもソースをキャンセルしませんが、`kotlinx-coroutines-jdk8`・`guava`の`Future.await()`は、待っていたコルーチンがキャンセルされると`Future`自体をキャンセルしていました。名前が同じなので`future.await()`と`future.asDeferred().await()`の挙動が違うのが混乱の元でした。いまはソースをキャンセルする側が`consume()`で、`Future.consume()`は`mayInterruptIfRunning`でキャンセル時に`cancel(true)`を呼ぶかを選びます。

もう一つ、**1.12.0-rc01**の`kotlinx-coroutines-slf4j`は`MDCContext`に`plus`関数を追加しました（#4600）。コンテキストにMDCマップを結合するコードが短くなります。

### 4.5 状態・イベントストリームの実務パターン

サービスがhotストリームを持ち、複数の消費者へ分け合うとき、最もよく使う形が`stateIn`と`shareIn`です。

```kotlin
class PriceService(
    private val client: PriceClient,
    scope: CoroutineScope,
) {
    private val refresh = MutableSharedFlow<Unit>(extraBufferCapacity = 1)

    val prices: StateFlow<Map<String, Price>> = refresh
        .flatMapLatest { flow { emit(client.fetchAll()) }.flowOn(Dispatchers.IO) }
        .catch { e -> log.warn("相場の更新に失敗", e); emit(emptyMap()) }
        .stateIn(scope, SharingStarted.WhileSubscribed(5_000), emptyMap())

    fun refresh() { refresh.tryEmit(Unit) }
}
```

- `stateIn`の第三引数は初期値です。購読者がいないときに上流をどうするかは`SharingStarted`が決めます。`WhileSubscribed(5_000)`は最後の購読者が離れてから5秒間は上流を保ち、画面回転や短い再購読のたびに取り直さないようにします。
- `shareIn`は初期値のない`SharedFlow`を作ります。イベントのブロードキャストに使い、`replay`とバッファ方針を明示します。
- `tryEmit`はバッファがなければ失敗します。欠落を許さない信号なら`capacity = 0`にして、`MutableSharedFlow`の`suspend`な`emit`を呼びます。
- `stateIn`に渡したスコープが消えればストリームも終わります。リクエストスコープを渡すとリクエスト終了とともに終わるので、通常はアプリケーション寿命のスコープを注入します。
- リアルタイムストリームをHTTPで出す選択肢（SSE・WebSocket）は[SSEとWebSocketの実務設計](/ja/posts/sse-vs-websocket-realtime-design/)で比較しました。

## 5. Spring Boot 4.2・Framework 7.1との統合と仮想スレッド

### 5.1 基準

| 項目 | Spring Boot 4.2.0基準 | 備考 |
|---|---|---|
| Spring Framework | `7.1.0` | パッチ`7.1.1` |
| Kotlin | `2.4.21` | BOM管理。最小基準は2.2（`apiVersion`・`languageVersion=2.2`） |
| kotlinx.coroutines | `1.11.0` | BOM管理。1.12.0はまだrc01 |
| `io.micrometer:context-propagation` | `1.2.1` | コルーチンの自動コンテキスト伝播に必要 |
| `org.jspecify:jspecify` | `1.0.1` | Kotlinのnull-safetyへ自動変換 |
| パッチリリース | `4.2.1`（2026-12-18） | 4.2.0は2026-11-19 |

Spring Boot 4.0とFramework 7.0がKotlin 2.2を基準にし、4.1はKotlin 2.3、**4.2とFramework 7.1はKotlin 2.4を活用**します。ライブラリを作るならstdlibの基準は2.2に置き（コンパイラオプション`apiVersion`・`languageVersion=2.2`）、アプリケーションは4.2が管理する2.4.21をそのまま使えばよいです。4.2.0はKotlin 2.4.21と一緒にcoroutinesも1.11.0へ上げます。

### 5.2 Kotlin 2.4の設定 — アノテーションターゲットとJSpecify

**アノテーションターゲット。** Kotlin 2.2から既定のuse-siteターゲット規則が変わり、`@Email`のようなアノテーションがコンストラクタ引数にも適用されるようになりました。2.2〜2.3では`-Xannotation-default-target=param-property`を明示する必要がありました。**Kotlin 2.4.0**から新しい規則が既定です — `param`と`property`に適用し、`property`が該当しないときだけ`field`を使います。

```kotlin
kotlin {
    compilerOptions {
        // Kotlin 2.2・2.3で2.4と同じ動作にしたいとき。2.4.0以降は既定なので不要
        freeCompilerArgs.add("-Xannotation-default-target=param-property")
    }
}
```

この変化が業務コードで重要なのはJakarta Bean Validationのためです。以前はコンストラクタプロパティに`@field:`を付け忘れると検証が静かに切れていましたが、いまは`@param`と`@field`の両方に付き、検証が働きます。「これまで通っていた不正なリクエストが400になる」変化になり得ますので、2.2/2.3から上げるチームは境界の検証テストを先に回してください。以前の規則へ戻す一時的な逃げ道は`-Xannotation-default-target=first-only`です。

**JSpecify。** Spring Framework 7はJSpecifyアノテーションでAPIのnull可否を宣言し、Kotlin 2.1+がそれをKotlinのnull-safetyへ自動変換します。Spring・Reactor・Micrometer APIのプラットフォーム型は事実上なくなり、nullを返し得る場所は`T?`に見えます。以前のコードで`!!`としていた箇所はコンパイラが警告かエラーで知らせます。

**プラグイン。** `kotlin("plugin.spring")`は`@Configuration`・`@Component`クラスに自動で`all-open`を適用します。`kotlin("plugin.noarg")`はJPAエンティティ用のコンストラクタを作ります。どちらも残します。

### 5.3 WebFluxのコルーチンコントローラ

Spring FrameworkはWebFluxとSpring MVCのどちらでも`suspend`関数と`Flow`の戻り値をサポートします。まずWebFluxの形です。

```kotlin
@RestController
class OrderController(
    private val orders: OrderService,
    private val shipping: WebClient,
) {
    @GetMapping("/orders/{id}")
    suspend fun order(@PathVariable id: Long): OrderView = orders.find(id)

    @GetMapping("/orders/stream", produces = [MediaType.TEXT_EVENT_STREAM_VALUE])
    fun stream(): Flow<OrderEvent> = orders.watch()

    @GetMapping("/orders/{id}/preview")
    suspend fun preview(@PathVariable id: Long): Preview = coroutineScope {
        val order = async { orders.find(id) }
        val delivery = async {
            shipping.get().uri("/shipping/{id}", id)
                .retrieve().awaitBody<Delivery>()
        }
        Preview(order.await(), delivery.await())
    }
}
```

- `suspend fun`は`Mono<T>`を、`Flow<T>`は`Flux<T>`の代わりになります。戻りが空になり得るなら`T?`と書きます。
- `coRouter { }`と`CoWebFilter`はWebFluxの関数型APIです。

```kotlin
@Bean
fun orderRoutes(handler: OrderHandler) = coRouter {
    GET("/orders", handler::list)
    GET("/orders/{id}", handler::get)
}
```

- `CoWebFilter`はフィルタごとにコルーチンコンテキスト（ディスパッチャなど）をリクエストに合わせて変えられます。SpringがコルーチンをReactorに変換して扱う地点（`CoroutinesUtils#invokeSuspendingFunction`）の既定ディスパッチャは`Dispatchers.Unconfined`で、最初の中断まではリクエストスレッドで動きます。ブロッキング呼び出しをこの経路にそのまま置けばイベントループが塞がるので、3.4節のように`withContext`で隔離します。
- `Flow<T>`をSSEやJSONストリームとして出す選択肢とリバースプロキシのバッファリングは[SSEとWebSocketの実務設計](/ja/posts/sse-vs-websocket-realtime-design/)にまとめました。

### 5.4 コンテキスト伝播 — traceIdとMDC

コルーチンはスレッドを乗り換えるので、`ThreadLocal`にあるtraceId・MDC・セキュリティコンテキストは次のスレッドへ自動では付いてきません。Spring Boot 4.0・Framework 7.0はコルーチン向けの自動コンテキスト伝播を追加しました。

```yaml
spring:
  reactor:
    context-propagation: auto
```

```kotlin
implementation("io.micrometer:context-propagation")
```

この二つがあれば、`CoroutinesUtils#invokeSuspendingFunction`が`Hooks.enableAutomaticContextPropagation()`を有効にしてsuspend関数を呼び、ディスパッチャを乗り換えてもMicrometer Observation・traceId・MDCがつながります。自分で作るコルーチン（`launch`、`flow`、`withContext`）では`PropagationContextElement`が同じ役目をします。

- **MDCを自分で扱うとき** — `kotlinx-coroutines-slf4j`の`MDCContext()`は現在のスレッドのMDCをコルーチンコンテキストに載せ、ディスパッチャ切り替えのたびに復元します。

```kotlin
withContext(MDCContext(mapOf("orderId" to id.toString()))) {
    log.info("注文処理を開始")      // パターンに%X{orderId}があれば一緒に出る
}
```

- **1.12.0-rc01**は`MDCContext`に`plus`演算子を追加し（#4600）、二つのマップを合わせるコードを短くしました。
- `@Scheduled`に付けた`suspend`関数もFramework 7.0から`PropagationContextElement`で可観測性がつながります。
- スレッド名だけではどのコルーチンか分かりません。`CoroutineName("order-$id")`をコンテキストに入れ、ログのNDJSONフィールドにコルーチン名を入れておくと本番の追跡が楽になります。構造化ログの設定は[構造化ロギングとメトリクス実務設計](/ja/posts/structured-logging-and-metrics-design/)を参照してください。
- スパンがコルーチン境界を越えてどうつながるかは[OpenTelemetry分散トレーシング](/ja/posts/opentelemetry-distributed-tracing-design/)にまとめました。

### 5.5 Spring MVC + 仮想スレッド vs WebFlux + コルーチン

二つの道具は同じ問題（スレッドを少なく使いながら読みやすいコード）を別の層で解きます。基準は「すでにどちらのスタックにいるか」です。

| 基準 | Spring MVC + Virtual Threads | WebFlux + Kotlin Coroutines |
|---|---|---|
| 有効にする方法 | `spring.threads.virtual.enabled=true`、JDK 21+（24+推奨） | `kotlinx-coroutines-core`・`kotlinx-coroutines-reactor`、WebFluxスターター |
| コードの書き方 | 既存の同期コードのまま。JDBC・MyBatis・JPAも可 | `suspend`・`Flow`で非同期APIを逐次構文に |
| ブロッキング呼び出し | 待っている間、仮想スレッドがキャリアを手放す | ほぼ禁止 — イベントループを塞がないよう`withContext(IO)`で隔離 |
| 同時数の制限 | プールなし — `@ConcurrencyLimit`、`Semaphore`、HikariCP | 構造的並行性と`limitedParallelism`。`@ConcurrencyLimit`も使える |
| キャンセル・タイムアウト | スレッド割り込み、クライアントタイムアウト | 構造的キャンセルと`withTimeout`、`withTimeoutOrNull` |
| ストリーミング・バックプレッシャー | `SseEmitter`、`Flux`を返す | `Flow`を返す。`buffer`・`conflate`・`collectLatest` |
| デバッグ | 見慣れたスレッドスタック | コルーチンデバッガー、`DebugProbes`、スタックトレース復旧 |
| 向く場面 | MVC+JDBCの既存サービス、Kotlinでも同期スタックを維持 | すでにWebFlux/Reactor、外部APIの複数呼び出し、ストリーミング |

- すでにWebFluxやReactorで動いているならコルーチンが正解です。仮想スレッドはWebFluxからの移行経路にはなりません。
- MVC+JDBCのサービスは仮想スレッドで十分で、Kotlinからもそのまま使えます。どちらも読みやすい逐次スタイルをくれますが、コルーチンはスコープ・ディスパッチャ・キャンセル・構造的並行性と`Flow`・`Channel`を追加でくれます。
- MVCでも`suspend`コントローラは動きますが、既定ディスパッチャは`Dispatchers.Unconfined`で、サーブレットスレッドは仮想スレッドでない限りブロッキング呼び出しにそのまま縛られます。「MVC + コルーチン」は仮想スレッドを有効にする代わりにはなりません。
- 仮想スレッドを有効にしたらボトルネックがHikariCPのコネクションや下流へ移る流れとピン留め（pinning）は[Spring Boot 4 の仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/)にまとめました。公式FAQも「すでにWebFlux・Reactorならコルーチン、MVC・JDBCなら仮想スレッド」という基準をはっきり示し、待機中のリクエストがキャリアスレッドを手放しても**DBコネクションは持ち続ける**ので、コネクションプール・タイムアウト・同時数制限が依然必要だと強調しています。

### 5.6 リクエスト処理経路の比較

```mermaid
flowchart TB
  R["HTTPリクエスト"] --> M["Spring MVC + Virtual Threads<br/>spring.threads.virtual.enabled=true"]
  R --> W["WebFlux + Coroutines<br/>suspend・Flowコントローラ"]
  M --> M1["リクエストごとに仮想スレッド<br/>JDBC・MyBatisをそのまま呼ぶ"]
  W --> W1["イベントループ + suspend<br/>WebClient・R2DBCで非同期"]
  M1 --> M2["ボトルネック: HikariCP・下流上限<br/>@ConcurrencyLimitで上限"]
  W1 --> W2["ボトルネック: イベントループを塞ぐか<br/>ブロッキングはwithContext(IO)で隔離"]
  M2 --> C["共通: タイムアウト予算・プール・リトライ・サーキットブレーカー"]
  W2 --> C
  C --> O["可観測性: traceId・MDC伝播"]
```

仮想スレッドはプールに入れないので、「仮想スレッドが同時にいくつまで動くか」の既定上限はありません。Spring Framework 7.0の`@ConcurrencyLimit`がその場所を埋めます。

```kotlin
@Configuration
@EnableResilientMethods
class ResilienceConfig

@Component
class ReportService(private val generator: ReportGenerator) {
    @ConcurrencyLimit(limitString = "4", accessTimeout = "200ms")
    fun generate(): Report = generator.generate()
}
```

- 既定のポリシーは`BLOCK`（上限に達したら待つ）で、待つ時間はFramework 7.1.1の`accessTimeout`で決めます。すぐ拒否したいなら`policy = ThrottlePolicy.REJECT`を使います（7.0.3+）。
- 上限を決めるときはCPUコア数ではなく、**守る資源**（DBコネクションプール、外部APIの毎秒上限、重いCPU演算）を基準にします。

### 5.7 コネクションプール・タイムアウト予算

| 層 | 例 | 決める場所 |
|---|---|---|
| ゲートウェイ・ALB | 10秒 | インフラ設定 |
| コルーチン全体 | `withTimeout(5.seconds)` | コントローラ・サービス入口 |
| 外部HTTP応答 | 2秒 | `responseTimeout`・`awaitBody`の周りの`withTimeout` |
| コネクション待ち | 1秒 | `spring.datasource.hikari.connection-timeout` |
| クエリ | 2秒 | `statement_timeout`・`@Transactional(timeout = ...)` |
| プールサイズ | 10〜16 | `maximum-pool-size`、実測で調整 |

一番外側の予算は常に内側より大きくなければなりません。コルーチンの`withTimeout`は**クライアントやコネクション待ちのタイムアウトより長くないと**意味がありません。逆にコネクション待ち（1秒）が全体予算（5秒）を超えないように調整します。層ごとの計算とHikariCPのサイジングは[タイムアウトとコネクションプール実務設計](/ja/posts/timeout-and-connection-pool-design/)にあります。

### 5.8 設定例

```yaml
spring:
  reactor:
    context-propagation: auto
  datasource:
    hikari:
      maximum-pool-size: 12
      connection-timeout: 1000
      leak-detection-threshold: 20000
  threads:
    virtual:
      enabled: false   # WebFlux + Coroutinesを選ぶなら有効にしない
```

MVC + 仮想スレッドを選ぶなら逆に`spring.threads.virtual.enabled: true`にして、コントローラのプールではなく`@ConcurrencyLimit`・`Semaphore`で同時数を制限します。二つを混ぜて有効にすると仮想スレッドの上にコルーチンを載せる混合ランタイムになるので、どちらを基準にするかをチームで一つに決めます。

## 6. テスト・可観測性・実務チェックリスト

### 6.1 `runTest`と仮想時間

`runTest`は`delay`を実際には待ちません。テストスケジューラの仮想時計を進めて時間を通します。

```kotlin
class RetryPolicyTest {

    @Test
    fun `リトライは仮想時間で実行される`() = runTest {
        var attempts = 0
        val result = retrying(maxAttempts = 3, delayMillis = 1_000) {
            attempts++
            if (attempts < 3) throw IOException("boom")
            "ok"
        }
        assertEquals("ok", result)
        assertEquals(2_000, currentTime)   // delay二回、実際の待ち時間は0
    }
}
```

- テスト本体は`TestScope`で動き、既定ディスパッチャは`StandardTestDispatcher`です。`advanceTimeBy(ms)`で時計を進め、`runCurrent()`で同じ時刻の作業をすべて実行し、`advanceUntilIdle()`で予約済みの処理をすべてこなします。
- `delay`が仮想時間で進むには、**テストスケジューラのディスパッチャ**で実行される必要があります。`withContext(Dispatchers.IO)`に入ったコードの実際の待ちは仮想時間では短くなりません。
- `kotlinx-coroutines-test`は**1.11.0**で一部APIの非推奨レベルが上がりました（#4604）。移行の残りがあるならこの機会に片付けます。
- JUnit・Spring Bootのテスト戦略全般は[Spring Bootテスト実務戦略](/ja/posts/spring-boot-testing-strategy/)にまとめました。

### 6.2 `backgroundScope`とStateFlowの収集

テストの中で`StateFlow`や`SharedFlow`を収集し続けるコルーチンは終わりません。`runTest`がこれを待つとテストも終わりません。そこで`backgroundScope`に載せます。

```kotlin
@Test
fun `状態の変化を順番に集める`() = runTest {
    val state = MutableStateFlow(0)
    val seen = mutableListOf<Int>()

    backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) {
        state.toList(seen)
    }

    state.value = 1
    state.value = 2
    assertEquals(listOf(0, 1, 2), seen)
    cancel()   // 任意: 明示的に止めたいとき
}
```

- `backgroundScope`のコルーチンはテスト終了時にキャンセルされます。テスト本体はそれを待たないので、無限の収集に向いています。
- **1.12.0-rc01**は`backgroundScope`をキャンセルした後、**残ったコルーチンが終わるまで待たなかった問題**を直しました（#4685）。以前は遅れて終わったコルーチンの例外が、次のテストの`UncaughtExceptionsBeforeTest`として表面化することがありました。1.11.0ではテスト末尾に`backgroundScope.coroutineContext[Job]!!.cancelAndJoin()`を呼べば同じ効果があります。
- `UnconfinedTestDispatcher(testScheduler)`を使うと`StateFlow`の収集がすぐ始まり、初期値が抜ける競合を避けられます。

### 6.3 DebugProbes — 生きているコルーチンのダンプ

テストが止まる、あるいは本番でコルーチンがどこで詰まっているか分からないときは、`kotlinx-coroutines-debug`の`DebugProbes`を使います。

```kotlin
@Test
fun `止まったコルーチンを探す`() {
    DebugProbes.install()
    try {
        DebugProbes.dumpCoroutines()        // 生きているコルーチンのスタックを標準出力へ
    } finally {
        DebugProbes.uninstall()
    }
}
```

- `DebugProbes.enableCreationStackTraces`は既定でtrueなので、各コルーチンが**どこで作られたか**までダンプに出ます。JVMオプション`-Dkotlinx.coroutines.debug=on`でもインストールできます。
- `DebugProbes`はオーバーヘッドがあります。本番で常時ではなく、障害調査とテストのときだけ有効にします。
- **1.12.0-rc01**はDebugProbesを有効にする処理（#4715）とアタッチする処理（#4619）の性能を向上させました。1.10.0ではbyte-buddyのシェーディングをやめ、`AgentPremain`が`kotlinx.coroutines.debug.internal.AgentPremain`へ移りました（#4247）。
- 2.5節のスタックトレース復旧とは違います。復旧は**例外がコルーチン境界を越えるとき**にスタックを補強し、DebugProbesは**止まっているコルーチン全体**のスタックを見ます。

### 6.4 可観測性 — OpenTelemetryとコルーチン

- 5.4節の`spring.reactor.context-propagation=auto`と`context-propagation`依存があれば、`suspend`コントローラで始まったスパンが`withContext`・`async`を越えてつながります。
- 自分で作るバックグラウンド処理には、`PropagationContextElement`や`Observation.observe`を手動で付けたり、スコープ注入時にコンテキスト要素を一緒に入れたりします。
- `CoroutineName`・`MDCContext`でコルーチン単位の文脈を付け、`traceId`・`spanId`・`orderId`をログフィールドとして残します。設定は[構造化ロギングとメトリクス実務設計](/ja/posts/structured-logging-and-metrics-design/)と[OpenTelemetry分散トレーシング](/ja/posts/opentelemetry-distributed-tracing-design/)にまとめてあります。
- 終了時には実行中のコルーチンを待つ必要があります。スコープをキャンセルして子の終了を待つ順序は[GracefulShutdown実務設計](/ja/posts/graceful-shutdown-design/)を参照してください。

### 6.5 症状別の対応

| 症状 | よくある原因 | 対応 |
|---|---|---|
| リクエストのキャンセル・タイムアウト後も決済・クエリが続く | `runCatching`・`catch (Exception)`が`CancellationException`を飲む | キャンセル例外を投げ直す（2.2節） |
| 一つの失敗で無関係な処理までキャンセル | `coroutineScope`で括った、同じJobを共有 | `supervisorScope`・`SupervisorJob`で隔離 |
| 例外がどこで起きたか分からない | `async`の`await`忘れ、スタック復旧未実装 | `await`・`supervisorScope`、`StackTraceRecoverable` |
| ログにtraceIdがない | コンテキスト伝播が未設定、`MDCContext`漏れ | `spring.reactor.context-propagation=auto`と依存追加 |
| 応答が全体的に遅くなった | `Default`スレッドでのJDBC・ブロッキング呼び出し | `withContext(Dispatchers.IO)`・専用`limitedParallelism` |
| 特定のAPIだけ飢餓状態 | `limitedParallelism`ビューの中から同じビューへ入り直す | ビューを分離、入れ子を除去、1.12 GAへアップグレード |
| タイムアウト後も処理が続く | `withTimeout`は協調的でブロッキングは止まらない | `runInterruptible`・クライアントタイムアウト・`statement_timeout` |
| テストが終わらない | 実際の`delay`待ち、無限収集を`runTest`が待つ | `runTest`と仮想時間、`backgroundScope` |
| MDCの値が別リクエストのものになる | ディスパッチャ切り替えでMDCが伝播しない | `MDCContext()`・自動コンテキスト伝播 |

### 6.6 チェックリスト12項目

1. コルーチンを作るすべての場所に親スコープがあるか — `GlobalScope`・`launch(Job())`がないか
2. リクエスト経路に`runBlocking`がないか
3. 失敗を隔離する場所には`supervisorScope`・`SupervisorJob`、それ以外は`coroutineScope`か
4. `CancellationException`を飲み込む`runCatching`・`catch (Exception)`がないか
5. `finally`のクリーンアップを`withContext(NonCancellable)`または`nonCancellable`で包んでいるか
6. `async`ごとに`await`があるか、`supervisorScope`で隔離しているか
7. ルートスコープに`CoroutineExceptionHandler`とログが付いているか
8. ブロッキング呼び出しが`Dispatchers.IO`か専用`limitedParallelism`で隔離されているか
9. 外部の同時上限に合わせた`limitedParallelism(n, 名前)`を使っているか
10. 階層ごとの`withTimeout`予算が外から内へ短くなっているか
11. hotストリームを`stateIn`・`shareIn`で共有し、`SharingStarted`を選んだか
12. `runTest`・`backgroundScope`でテストし、traceId・`CoroutineName`がログに残るか

### 6.7 あわせて読みたい

- [Spring Boot 4 の仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/) — `spring.threads.virtual.enabled`が変えるものとボトルネックの移動
- [タイムアウトとコネクションプール実務設計](/ja/posts/timeout-and-connection-pool-design/) — 階層ごとのタイムアウト予算とHikariCPのサイジング
- [サーキットブレーカーとリトライの実務設計](/ja/posts/circuit-breaker-and-retry-design/) — リトライストームと失敗の伝播
- [OpenTelemetry分散トレーシング](/ja/posts/opentelemetry-distributed-tracing-design/) — 非同期境界を越えるtraceId伝播
- [構造化ロギングとメトリクス実務設計](/ja/posts/structured-logging-and-metrics-design/) — MDC・JSONログ・高カーディナリティ
- [SSEとWebSocketの実務設計](/ja/posts/sse-vs-websocket-realtime-design/) — `Flow`ストリーミングをHTTPで出す
- [Spring Bootテスト実務戦略](/ja/posts/spring-boot-testing-strategy/) — コンテキストキャッシュ・Testcontainers・非同期検証
- [Spring @Transactional実務設計](/ja/posts/spring-transactional-pitfalls/) — トランザクション境界と`REQUIRES_NEW`
- [GracefulShutdown実務設計](/ja/posts/graceful-shutdown-design/) — 終了時に実行中の処理を待つ順序

