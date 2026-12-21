---
layout: post
title: "GraphQL 実践設計 — DataLoader、クエリ複雑度制限、Persisted Queries、Spring for GraphQL 2.1 まで"
summary: "GraphQL 導入の判断基準から DataLoader の N+1 対策、graphql-java 26 の複雑度制限、APQ・PQL の safelisting、Spring for GraphQL 2.1 のセキュリティ修正までを実務目線で整理します。"
image: /img/og/graphql-production-design-ja.png
image_alt: "GraphQL 実践設計 — DataLoader、クエリ複雑度制限、Persisted Queries、Spring for GraphQL 2.1 まで"
category: 開発
lang: ja
ref: graphql-production-design
permalink: /ja/posts/graphql-production-design/
---

<dl class="facts">
  <div><dt>Spring GraphQL</dt><dd>v2.1.1</dd></div>
  <div><dt>GraphQL Java</dt><dd>26.2</dd></div>
  <div><dt>既定 maxDepth</dt><dd>100</dd></div>
  <div><dt>Safelist</dt><dd>PQL</dd></div>
</dl>

GraphQL はエンドポイントを一つに減らしてくれますが、その代わりに**クエリの形に対する責任をサーバーからクライアントへ移します**。REST では `/orders` 一回のコストをサーバーが決めていましたが、GraphQL では一回のリクエストのコストがクライアントの選んだフィールド・深さ・エイリアス・バッチによって変わります。だから実務で GraphQL が破綻する場所は、たいてい文法ではなく運用です——リストフィールドのたびに N+1 が起き、循環クエリやエイリアス 100 個が DB を食い潰し、スキーマ探索と任意のドキュメント実行が開いたままで、古い Spring for GraphQL がセキュリティ修正を当てないまま残っている、という形です。

この記事は 2026 年 12 月時点の基準線である **Spring for GraphQL 2.1.1**（2026-12-17、Spring Boot 4.2.1 が管理）、**GraphQL Java 26.2**（2026-11-13）、**java-dataloader 6.0.0**、**Apollo Router v2.19.2**（2026-12-03、ゲートウェイを置く場合）を軸に、GraphQL の運用設計を六つの部分に整理します。

1. REST と何が違うのか、いつ導入するのか
2. N+1 問題と DataLoader — バッチ戦略、リクエストスコープ、キャッシュ汚染
3. クエリ複雑度制限と DoS 防御 — graphql-java 26 の既定値からコストベース制限まで
4. Persisted Queries — APQ と登録型 PQL（Trusted Documents）、段階的な safelisting
5. Spring for GraphQL 2.1 の実務構成 — トランスポート、セキュリティ修正 3 件、例外処理とフィールド認可
6. 可観測性、部分失敗、運用チェックリスト

REST との境界は [REST API バージョニングと後方互換性の実務設計](/ja/posts/api-versioning-backward-compatibility-design/)と [HTTP キャッシュと CDN 実務設計](/ja/posts/http-caching-cdn-design/)、レート制限は [API レート制限の実務設計](/ja/posts/api-rate-limiting-design/)と重なります。データ層の N+1 は [JPA N+1 問題とフェッチ戦略の実務設計](/ja/posts/jpa-n-plus-one-and-fetch-strategy/)と併せて読むと理解しやすいです。

## 1. GraphQL 実務が REST と違う点と導入基準

### 1.1 単一エンドポイントが変えるもの

- GraphQL はスキーマで型の契約を定め、`POST /graphql` 一つで query・mutation・subscription を受けます。オーバーフェッチ（不要なフィールドまで受け取る）とアンダーフェッチ（画面ごとに何度も呼ぶ）を減らし、クライアントが必要なフィールドだけを選べます。
- ただしその柔軟さは、そのまま**リクエストのコストがクライアント入力である**ことを意味します。REST ではエンドポイントごとにコスト・キャッシュキー・権限が固定されていました。GraphQL では同じ URL、同じ 200 レスポンスの中でコストが桁違いに変わります。
- GraphQL over HTTP 仕様では、`application/graphql-response+json` を要求すればパース・検証失敗に 4xx を使えますが、実行中のフィールドエラーは `200 OK` と `errors[]` で返ります。HTTP ステータスコードだけを見る監視ではエラーを見逃します。

| 領域 | REST | GraphQL | 実務での対応 |
|---|---|---|---|
| キャッシュ | URL・メソッド単位、CDN・ETag がそのまま使える | POST 単一 URL なので通常の HTTP キャッシュが効かない | GET・QUERY 許可、ハッシュだけのリクエストと CDN、Router `response_cache` |
| レート制限 | エンドポイント別のリクエスト数 | リクエストごとのコストが可変 | 深さ・フィールド数・複雑度制限 + コストベースの予算 |
| 可観測性 | パス別のレイテンシ・エラー率 | オペレーション名・フィールドパスがクライアント依存 | operation name・field path を span に、メトリクスのカーディナリティに注意 |
| セキュリティ | パス別認可、IDOR はパスパラメータ | 全フィールドが同じ URL を通る | フィールド・リゾルバ単位の認可、introspection・safelist |
| 進化 | バージョン URI・ヘッダ、Deprecation | スキーマにフィールド追加・`@deprecated` | 削除前の利用量計測、後方互換ルール |

### 1.2 導入が効く場合と効きにくい場合

- **向いている場所**: Web・モバイル・パートナーなどクライアントが複数で画面ごとに必要なデータの組み合わせが違うとき、複数サービスを束ねる BFF、スキーマからクライアントコードを生成する組織、社内の複数チームが同じドメイングラフを共有するとき（Federation）。
- **効果が小さい場所**: 単一クライアントの単純な CRUD、静的な CDN キャッシュが要の公開参照 API、ファイルアップロード・ダウンロードが中心の API。こうした場合は REST のほうが単純で、キャッシュ・監視・料金体系もそのまま使えます。
- **gRPC との比較**: サービス間の内部通信は依然として gRPC が速く契約も硬いです。GraphQL は**クライアントがフィールドを選ぶ境界**（BFF・ゲートウェイ）に向いています。内部通信をそのままにしてクライアントの選択性を真似るためだけに GraphQL を挟むと、複雑さだけが増しがちです。

### 1.3 選択のフロー

```mermaid
flowchart TD
  A["クライアントが複数で画面ごとに必要なデータが違うか?"] -->|"はい、Web・アプリ・パートナー"| B["GraphQL を検討: スキーマ契約とフィールド選択"]
  A -->|"いいえ、単一クライアントの単純 CRUD"| C["REST または gRPC を維持"]
  B --> D["結合・集計が中心のリゾルバが多いか?"]
  D -->|"いいえ、エンティティ中心の参照"| E["DataLoader で N+1 を抑え 3 章・4 章の制限を設計"]
  D -->|"はい"| F["REST・gRPC バックエンド + 薄い BFF の組み合わせを検討"]
  E --> G["Spring for GraphQL 2.1 または Apollo Router で実装"]
  F --> G
```

導入を決めたら、まず三つを決めます。① リゾルバがデータをどうまとめて読むか（2 章）、② 一つのリクエストがどこまで大きくなりうるか（3 章）、③ どのドキュメントだけを実行させるか（4 章）。5 章はその三つを Spring で実装する方法です。

### 1.4 本番準備という観点のトレードオフ

- **オーバーフェッチ削減 vs N+1・複雑度攻撃**: フィールド選択の自由は、データ層の呼び出し回数とクエリコストを掛け合わせます。柔軟さを得るのと同じだけ、バッチと制限も買う必要があります。
- **型安全なスキーマ vs 進化のルール**: フィールド削除や型変更は破壊的変更です。`@deprecated(reason: ...)` と利用量の計測なしにフィールドを消しません。バージョン管理の原則は [REST API バージョニングと後方互換性の実務設計](/ja/posts/api-versioning-backward-compatibility-design/)の考え方をそのままスキーマに当てはめます。
- **単一エンドポイント vs 細かいトラフィック制御**: WAF・料金プラン・キャッシュがパス単位なら、GraphQL のパスは一つしかありません。だから制御の単位をオペレーションとコストへ移す必要があります。

## 2. N+1 問題と DataLoader の実務設計

### 2.1 GraphQL で N+1 が生まれる形

```graphql
query RecentBooks {
  books(first: 20) {
    id
    title
    author { id name }
  }
}
```

- `books` リゾルバが 1 回、`Book.author` リゾルバが本ごとに 1 回 → **1 + 20 クエリ**です。`author.books` のようにもう一段深く入れば 1 + 20 + 20×N になります。リストの入れ子は掛け算で膨らみます。
- GraphQL Java の `DataLoader` は同じ tick に入った `load(key)` をまとめ、1 回のバッチ呼び出しでバッチ関数に渡します。`load` は `CompletableFuture`（Spring の `Mono` バッチ関数なら `Mono`）を返し、エンジンが決めた dispatch の時点でバッチ関数が呼ばれます。
- DataLoader はリクエスト内でキーごとに結果をキャッシュします。同じリクエストで同じ Author ID を 20 回ロードしてもバッチ関数は 1 回しか見ません。リクエストが終われば DataLoader とキャッシュは破棄されます（Spring がリクエストごとに `DataLoaderRegistry` へ登録します）。

### 2.2 Spring for GraphQL の配線 — `@BatchMapping` と `BatchLoaderRegistry`

- `@BatchMapping` 一つで、親のリストを受け取り `Map<親, 子>` を返せば終わりです。内部で `BatchLoaderRegistry` への登録と DataFetcher の結び付けを透過的に行います。キーになる `Book` は `equals`/`hashCode` が必要で、Java の record なら自動で用意されます。
- 引数やコンテキストでフィルタするなど、より細かい制御が必要なら `BatchLoaderRegistry` を直接使います。

```java
@Controller
public class BookController {

    private final BookRepository books;
    private final AuthorRepository authors;

    @QueryMapping
    public List<Book> books(@Argument int first) {
        return books.findRecent(Math.min(first, 50));
    }

    @BatchMapping
    public Mono<Map<Book, Author>> author(List<Book> list) {
        return Mono.fromCallable(() -> {
            Set<Long> ids = list.stream().map(Book::authorId).collect(Collectors.toSet());
            Map<Long, Author> byId = authors.findAllById(ids).stream()
                    .collect(Collectors.toMap(Author::id, Function.identity()));
            return list.stream().collect(Collectors.toMap(
                    Function.identity(), book -> byId.get(book.authorId())));
        }).subscribeOn(Schedulers.boundedElastic());
    }
}
```

```java
@Configuration
public class BatchConfig {

    public BatchConfig(BatchLoaderRegistry registry, AuthorRepository authors) {
        registry.forTypePair(Long.class, Author.class)
                .withName("authorById")
                .withOptions(options -> options.setMaxBatchSize(500))
                .registerMappedBatchLoader((ids, env) -> Mono.fromSupplier(() -> {
                    Map<Long, Author> byId = new HashMap<>();
                    authors.findAllById(ids).forEach(a -> byId.put(a.id(), a));
                    return byId;
                }));
    }
}
```

- `forTypePair(Long.class, Author.class)` を使うと DataLoader 名は値の型の完全修飾クラス名になり、`@SchemaMapping` は名前なしで `DataLoader<Long, Author>` の引数型だけで見つけられます。`withName("authorById")` で名前を変えたら、`@SchemaMapping` 側の DataLoader 引数名も `authorById` でなければ見つかりません。
- `withOptions` で `DataLoaderOptions.Builder` を受け取り、`setMaxBatchSize`・`setCachingEnabled` などのオプションを渡します。バッチサイズの上限は `IN (...)` のパラメータ数と DB の制限を守るための仕組みです（例: 500）。
- `registerMappedBatchLoader` は `Set<K>` を受け取り `Mono<Map<K, V>>` を返します。欠けているキーはマップに無くて構いません。入力順と同じ順の `List<V>` を返す `registerBatchLoader` との違いです。
- `BatchLoaderRegistry` を使うと `GraphQLContext` へのアクセスとコンテキスト伝播（Spring Security を含む）が保証されます。`DataLoaderRegistry` に直接登録するとその利点を受けられません。
- バッチ関数の中で JPA リポジトリを呼ぶと `IN` クエリが 1 回出ます。ただし [JPA N+1 問題とフェッチ戦略の実務設計](/ja/posts/jpa-n-plus-one-and-fetch-strategy/)で見たフェッチ戦略をここで再計算する必要があります。`findAllById` がエンティティを読み込んだあと、その遅延関連をもう一度触ると N+1 は一層下へ移るだけです。ローダーのクエリは必要な関連を `JOIN FETCH` するか、DTO プロジェクションで切り離します。

### 2.3 DataLoader 5.0 → 6.0 で変わったこと

- GraphQL Java 25.0（2025-11-10）が **DataLoader 5.0.0** を入れました。`DataLoaderOptions` の可変な `set` メソッドが無くなりビルダーだけが残り（コンパイルエラーで気付きます）、DataLoader に名前が付き、カウンタが `LongAdder` になりました。
- **java-dataloader 6.0.0**（2025-11-05）は内部の同期を CAS に変えました。`CacheMap.putIfAbsentAtomically` が原子的にスレッドセーフであるという契約が生まれました。既定の実装は `ConcurrentHashMap` なので通常の利用には影響せず、独自の `CacheMap` を使うコードだけ直せば済みます。
- Spring for GraphQL 2.1.1 → GraphQL Java 26.2 → java-dataloader 6.0.0、Spring for GraphQL 2.0.8 → GraphQL Java 25.2 → java-dataloader 6.0.0 です。どちらの世代も DataLoader 5.0 以降の API を使います。

### 2.4 ディスパッチ戦略 — PER_LEVEL、CHAINED、EXHAUSTED

| 戦略 | dispatch の時点 | 強み | 注意点 |
|---|---|---|---|
| `PER_LEVEL`（既定） | 実行の深さ一段分の DataFetcher がすべて終わったらその段の DataLoader を dispatch | 予測しやすく段ごとのバッチが明確。25.0 でリファクタリングと性能改善 | 深いと dispatch が何度も起きる |
| `CHAINED` | 段単位は保ちつつ、バッチローダーの中から呼んだ別の DataLoader を自動で dispatch | ローダーの中でローダーを呼ぶコードが止まらない | 実験的 API、既定オフ。すべての DataLoader を `DataFetchingEnvironment.getLoader()` 経由で取る必要がある |
| `EXHAUSTED` | エンジンが暇なとき（実行中の DataFetcher・バッチローダーが無いとき）に dispatch。JS の DataLoader 方式 | 一度に最も多くまとめる | 実験的 API、既定オフ。レイテンシとメモリの挙動が変わる |

- 実験的な二つはリクエストごとに `GraphQLContext` のフラグ（`__GJ_enable_data_loader_chaining`、`__GJ_enable_data_loader_exhausted_dispatching`）で有効にします。便利な API もあります。

```java
GraphQL.unusualConfiguration(executionInput)
        .dataloaderConfig()
        .enableDataLoaderChaining(true);   // または enableDataLoaderExhaustedDispatching(true)
```

- どちらも `@ExperimentalApi` で、全体の既定値ではなくリクエスト単位の設定です。実務の基準は**既定の PER_LEVEL から始める**ことです。DataLoader の中で別の DataLoader を呼ぶ経路（book → author → organization など）があるなら CHAINED を試します。CHAINED はチェーンの自動 dispatch であって、バッチの大きさを無制限にする戦略ではありません。EXHAUSTED はレイテンシの分布を測ってから決めます。

### 2.5 リクエストスコープ・キャッシュ汚染・メモリ

- DataLoader をシングルトンにしてはいけません。Spring の `BatchLoaderRegistry` はリクエストごとに `DataLoaderRegistry` へ登録し、リクエストが終わると破棄します。自分で作って `static` に置くとリクエスト間でキャッシュが混ざり、別の利用者のデータが出ます。
- **キーに権限・テナントを反映します。** 同じ Author ID でもテナントや権限によって結果が変わるなら、キーを `(tenantId, authorId)` にするか、バッチ結果をフィルタしてキャッシュキーをリクエスト範囲に保ちます。
- キャッシュはリクエストの寿命の間だけですが、一つのリクエストが巨大なリストを読めばその分メモリを使います。リストフィールドのページサイズを上限で切り（3.3 節）、`setMaxBatchSize` で一度のバッチのキー数を制限します。
- `setCachingEnabled(false)` は、同じキーをあえて何度もバッチ関数に渡したい場合にだけ検討します。ほとんどの読み取りでは有効のままのほうが重複 I/O を防げます。例外結果をキャッシュするか（`setCachingExceptionsEnabled`）も方針として決めます。

### 2.6 `@defer`・サブスクリプション・非同期と dispatch

- GraphQL Java 25.0 で `@defer` ブロック内の DataLoader が動くようになり（#3980）、26.0 で複数の `@defer` フラグメントによる dispatch の問題（#4270）と incremental 実行の開始時点（#4174）が改善されました。25.0 はサブスクリプションでの DataLoader dispatch（#3988）も追加しています。
- `@defer` を使うと、初回レスポンスと遅延したフラグメントが同じリクエストの DataLoader キャッシュを共有します。遅延フラグメントで既にキャッシュされたキーを読んでも追加クエリは出ません。
- Spring for GraphQL 2.1.1 は、SSE サブスクリプションの complete イベントの失敗時に静かにキャンセルする問題（#1576）と、WebFlux の `GraphQlWebSocketHandler` が unsolicited PONG 制御フレームでセッションを閉じる問題（#1575）を修正しました。リアルタイムサブスクリプションは [SSE と WebSocket の実務設計](/ja/posts/sse-vs-websocket-realtime-design/)と合わせて見ます。
- 2.0.4 では DataLoader が null を返したときに observation が閉じない問題（#1448）も直りました。DataLoader のメトリクスを信用するには、この修正が入ったバージョンが必要です（6.1 節）。

```mermaid
sequenceDiagram
  participant C as クライアント
  participant E as GraphQL Java エンジン
  participant R as BookController
  participant DL as Author DataLoader
  participant DB as PostgreSQL
  C->>E: query books first 20 with author
  E->>R: books(20)
  R->>DB: SELECT id, title, author_id FROM book ORDER BY id DESC LIMIT 20
  DB-->>R: Book 20 件
  E->>R: author(List Book) BatchMapping
  R->>DL: authorId を 20 個 load
  DL->>DB: SELECT * FROM author WHERE id IN 20 ids
  DB-->>DL: Author 20 件
  DL-->>E: Book ごとに Author を対応付け
  E-->>C: data 20 件と author を含む
  Note over DL: 同じリクエスト内でキーごとにキャッシュし、終わったら破棄
```

## 3. クエリ複雑度制限と DoS 防御

### 3.1 GraphQL 特有の攻撃面

- **深さ（depth）**: `friends { friends { friends ... } }` のように循環関係を掘り下げるクエリ。
- **幅・エイリアス（alias）**: 深さは浅いのに `friends1: friends...` から `friends100: ...` までエイリアス 100 個で下流呼び出しを 100 倍にするクエリ。
- **バッチ（batching）**: 一つの HTTP リクエストにドキュメントの配列 `[...]` で複数オペレーションを送る方式。リクエスト数ベースのレート制限をすり抜け、パスワード・OTP・トークンのような機密フィールドへの総当たりの経路になります。
- **大きなページ**: `first: 99999999` のような引数。スキーマの型検証だけでは大きさを止められません。
- **introspection・GraphiQL**: スキーマ全体・deprecated フィールド・内部フィールドを覗く足がかり。打ち間違いフィールドへの提案（「Did you mean …」）も手がかりになります。
- **高コストなフィールド**: 集計・検索・外部呼び出しのリゾルバ。同じ深さ・個数でもコストが違います。

### 3.2 graphql-java 26.0 の標準内蔵 — `QueryComplexityLimits`

- 26.0（2026-04-23）の破壊的変更: `QueryComplexityLimits` が**標準の検証で既定から適用**されます。既定値は `maxDepth=100`、`maxFieldsCount=100,000` です。超えると `ValidationErrorType.MaxQueryDepthExceeded` / `MaxQueryFieldsExceeded` の検証エラーになります（内部的には検証器が `QueryComplexityLimitsExceeded` を ValidationError に変換します）。
- これは `ExecutableNormalizedOperation`（ENO）ベースの複雑度計算の軽量な代替です。深さとフィールド数だけを見て、リゾルバの重みやリスト結果のサイズは推定しません。
- フィールド数は**フラグメントの展開位置ごとに**数えます。同じフィールド名でもエイリアスが違えば別々に数えます。`@skip`/`@include` に関係なくすべての選択を数えます。つまりエイリアス攻撃はフィールド数制限が第一の防波堤です。
- リクエストごとの設定は `GraphQLContext` に `QueryComplexityLimits.KEY` で入れます。

```java
QueryComplexityLimits limits = QueryComplexityLimits.newLimits()
        .maxDepth(10)
        .maxFieldsCount(2_000)
        .build();

ExecutionInput input = ExecutionInput.newExecutionInput()
        .query(query)
        .graphQLContext(ctx -> ctx.put(QueryComplexityLimits.KEY, limits))
        .build();
```

- 一つのリクエストだけ無効にするなら `QueryComplexityLimits.NONE` を入れます。JVM 全体の既定値を変える `QueryComplexityLimits.setDefaultLimits(...)` はテストでのみ使い、運用で全体を無効にしません。
- Spring for GraphQL では `WebGraphQlInterceptor` でリクエストごとに入れます。

```java
@Bean
WebGraphQlInterceptor complexityLimits() {
    QueryComplexityLimits limits = QueryComplexityLimits.newLimits()
            .maxDepth(10)
            .maxFieldsCount(2_000)
            .build();
    return (request, chain) -> {
        request.configureExecutionInput((input, builder) -> builder
                .graphQLContext(ctx -> ctx.put(QueryComplexityLimits.KEY, limits))
                .build());
        return chain.next(request);
    };
}
```

- 既定の 100/100,000 は安全網であって目標値ではありません。スキーマが 10〜15 ホップより浅ければ `maxDepth` を 10 前後に下げ、一つの画面で合理的に要求できるフィールド数（数百〜数千）に合わせて `maxFieldsCount` を決めます。低すぎれば正常な画面が拒否され、高すぎれば既定値と変わりません。スキーマ変更時はテストで固定します。
- `MaxQueryDepthInstrumentation`・`MaxQueryComplexityInstrumentation`（`graphql.analysis`）は今も残っています。前者は深さ、後者は型・フィールドの重みに基づく複雑度を見ます。26.0 の標準検証以降は、通常は `QueryComplexityLimits` で深さ・フィールド数を抑え、重み付きコストが必要なときだけ `MaxQueryComplexityInstrumentation` や独自の計算器を足します。

### 3.3 制限の外側の防御 — introspection、ページサイズ、タイムアウト

- **introspection**: `spring.graphql.schema.introspection.enabled=false` は内部的に `Introspection.enabledJvmWide(false)` を呼びます。GraphQL Java の JVM 全体設定なので、リクエストやロールごとに戻すことはできません。内部 API なら切り、公開 API なら運用ツール用の経路だけ認証の後ろに置く形で分けます。GraphiQL は `spring.graphql.graphiql.enabled` が既定 false、スキーマプリンタは `spring.graphql.schema.printer.enabled` が既定 false なので、運用で有効にしません。
- **ページサイズ**: リストフィールドは connection でも `first`/`limit` でも上限を強制します。リゾルバで `Math.min(first, 50)` のように切り、引数の検証（Bean Validation）でも止めます。OWASP の言う amount limiting です。
- **タイムアウト・リソース**: アプリケーションレベルのタイムアウトと HTTP タイムアウト、レスポンスサイズの上限を併せて置きます。OWASP はタイムアウトがクエリのリソース消費の後にしか効かないことがあると警告しているので、深さ・個数制限が先です。
- **バッチ攻撃**: 一つの HTTP リクエストで複数オペレーションを許可するなら、リクエスト当たりのオペレーション数を制限し、機密フィールド（ログイン・OTP・トークン発行）はバッチで止めるか、オブジェクト単位のレート制限をかけます。

### 3.4 コストベース制限とレート制限の組み合わせ

- OWASP と graphql.org は、フィールド・型にコストの重みを付け、リクエストのコストを推定して、最大コストを超えたら拒否し、通ったリクエストのコストをクライアントの予算から差し引く query cost analysis を挙げています。これを [API レート制限の実務設計](/ja/posts/api-rate-limiting-design/)のトークンバケット・GCRAと組み合わせれば、「毎分 N リクエスト」ではなく「毎分コスト C」になります。GraphQL ではリクエスト数よりコストが単位として合います。
- Apollo Router をゲートウェイに置くなら、`limits` 設定（`max_depth`、`max_height`、`max_aliases`、`max_root_fields`）が同じ役割を果たします。ただし v2.19.2（2026-12-03）のセキュリティ修正 7 件の一つは、`max_root_fields` がフラグメントを通して選んだルートフィールドを数えず、ルートフィールドを無制限に選べた問題（GHSA-f2gm-xj4w-cvcv）でした。制限は修正されたバージョンでしか実際には効きません。

### 3.5 OWASP GraphQL Cheat Sheet チェックリスト

| 項目 | 内容 | この記事では |
|---|---|---|
| 深さ制限 | 再帰・循環クエリの防御。リストの入れ子にはより低い別枠の制限を推奨 | 3.2 `QueryComplexityLimits.maxDepth` |
| 個数制限 | `first: 99999999` のような要求を止める、ページネーション | 3.3 ページ上限 |
| 幅・エイリアス・バッチ制限 | エイリアス 100 個、バッチ攻撃、総当たりのすり抜け | 3.2 フィールド数、3.3 バッチ |
| コスト分析 | フィールドの重み、最大コスト、予算の差し引き | 3.4 |
| レート制限 | IP・利用者単位 + ビジネスロジック層 | 3.4 |
| タイムアウト | アプリケーション・インフラ層 | 3.3 |
| 入力検証 | カスタムスカラー・enum、allowlist | 3.3 |
| 認可 | フィールド・リゾルバのアクセス制御、`node`/`nodes` の IDOR | 5.6 |
| 安全な既定値 | introspection・GraphiQL の制限、過度なエラーを出さない | 3.3、6.2 |

## 4. Persisted Queries — APQ と登録型 PQL（Trusted Documents）

### 4.1 二つの問題を分けて考える

- **帯域・レイテンシ**: 長いクエリドキュメントを毎回送り、パース・検証する。ハッシュだけを送れば減らせます。
- **safelisting**: 本番では「承認したドキュメントだけ」を実行させ、悪意のある深さ・エイリアスのクエリをそもそも止めます。
- APQ（Automatic Persisted Queries）は前者、PQL（Persisted Query List）・Trusted Documents は後者を解決します。APQ はクライアントが実行時に任意のドキュメントを登録できるので、**safelisting にはなりません**。

### 4.2 APQ プロトコルと実務の落とし穴

- Apollo APQ v1: クライアントは `extensions.persistedQuery = {"version": 1, "sha256Hash": "<64 hex>"}` を付けます。初めて送るクエリはドキュメント全体とハッシュを一緒に送り、ルーターはハッシュを検証してキャッシュに保存します。以降はハッシュだけを送り、キャッシュからドキュメントを引きます。
- キャッシュミス: ハッシュだけの初回リクエストは正常に `PERSISTED_QUERY_NOT_FOUND` エラーを返し、クライアントがドキュメント全体とハッシュを再送します。ハッシュ不一致は `PERSISTED_QUERY_HASH_MISMATCH`、APQ 無効は `PERSISTED_QUERY_NOT_SUPPORTED` です。
- Apollo Router はクライアント向け APQ キャッシュを既定で有効にします。メモリ LRU の既定上限は 512 件（`apq.router.cache.in_memory.limit`）で、複数インスタンスなら分散 Redis キャッシュで共有できます。サブグラフへの APQ は既定で無効です。
- **ハッシュ長検証の罠**: v2.16.1（2026-07-21）より前の APQ は、クライアントが送った `sha256Hash` を長さ確認なしに `hex::decode` していたため、メガバイト長の hex 文字列で CPU・メモリを消費させられました。今は長さがちょうど 64 文字でなければデコード前に拒否し、通常の `PERSISTED_QUERY_NOT_FOUND` として処理します。同じ修正は v2.10.5 にもバックポートされました。古い Router を使っているならすぐ上げます。
- APQ は応答結果のキャッシュではなく**ドキュメントのキャッシュ**です。応答キャッシュは別物です（HTTP キャッシュ・Router `response_cache`）。

### 4.3 登録型 PQL — ビルド時登録、safelisting、キャッシュのウォームアップ

- PQL（Persisted Query List）は、クライアントのビルド時にオペレーション一覧（ドキュメント + ID）を作ってサーバー（GraphOS）に登録し、クライアントは ID（通常はハッシュ）でオペレーションを送る方式です。graphql.org はこれを trusted documents と呼び、GraphQL over HTTP 仕様の一部として標準化が進んでいると説明しています。
- ビルド時の登録なので**許可リスト（safelist）**になります。未承認のオペレーションは `PERSISTED_QUERY_NOT_IN_LIST`、ID が必須なのに自由なドキュメントを送ると `PERSISTED_QUERY_ID_REQUIRED` です。
- Router はクエリプランのキャッシュをウォームアップできます（`experimental_prewarm_query_plan_cache.on_reload`）。デプロイ直後の最初の利用者のレイテンシを下げるのに使います。
- 公開 API（第三者のクライアント）には safelisting を使えません。graphql.org も trusted documents は first-party クライアント向けと明言しています。公開 API なら 3 章の制限と認可で守ります。

### 4.4 四段階のセキュリティ水準と段階的導入

| 段階 | 設定 | 動作 | 次へ進む条件 |
|---|---|---|---|
| Allow operation IDs | `persisted_queries.enabled: true` | ID があれば使い、自由なドキュメントもそのまま許可。APQ と併用可 | クライアントが PQL の配布を開始 |
| Audit mode | `+ log_unknown: true` | 未登録オペレーションを WARN ログに残す | ログから未登録オペレーションが消える |
| Safelisting | `safelist.enabled: true`、`apq.enabled: false` | 登録済みオペレーションのみ、ID またはドキュメント文字列を許可 | 全クライアントが ID 送信の準備完了 |
| Safelisting with IDs only | `+ safelist.require_id: true` | ドキュメント文字列を拒否し ID のみ許可 | — |

```yaml
persisted_queries:
  enabled: true
  log_unknown: true
  safelist:
    enabled: true
    require_id: false
apq:
  enabled: false # safelisting と APQ は併用できない
```

- safelisting を有効にするときは**APQ を必ず切ります**。APQ がクライアントの実行時登録の通り道だからです。この組み合わせを忘れると safelist は無力になります。
- 各段階の必要バージョンは Router v1.32.0 以上です（それ以前の名前は `preview_persisted_queries`）。`log_unknown` は safelisting 中も有効にしておくと拒否されたオペレーションが見えます。個別リクエストは Rhai スクリプトやコプロセッサで safelist 強制の例外にできます（内部のデバッグ要求など）。
- どの段階でも、クライアントとオペレーションを一緒に配布するパイプラインが先です。クライアントが新しいオペレーションを使うのに PQL の登録が漏れると、safelisting 段階ではその要求が拒否されます。

### 4.5 HTTP GET・QUERY、CDN キャッシュとの組み合わせ

- APQ は通常 POST ボディにハッシュを載せます。HTTP GET で送ればクエリ文字列に `extensions`（ハッシュ）だけが載り、URL が短くていつも同じになるので CDN・中間キャッシュに有利です。Spring for GraphQL 2.1 も HTTP GET をサポートしますが既定は無効で、`spring.graphql.http.methods` で有効にします（5.3 節）。GET は変数に機密情報があるとログ・ブラウザ履歴・Referer に残る点を先に確認します。
- CDN キャッシュの無効化は [HTTP キャッシュと CDN 実務設計](/ja/posts/http-caching-cdn-design/)の `Cache-Control`・`ETag`・`Vary` のルールに従います。Apollo Router v2.18.0（2026-09-30）は `response_cache.cdn_invalidation` で `Cache-Tag` 応答ヘッダーを出し、CDN のタグベースのパージに使えるようにしました（既定オフ、`max_bytes` 既定 16,384）。同じバージョンは `@defer` の遅延フェッチを `is_deferred` テレメトリセレクタで分け、JWT 認証エラーを `RedactedError` でぼかすオプションも加えました（許可アルゴリズム・issuer・audience の露出を防ぐ）。
- Router v2.19.0（2026-10-22）はコネクタの応答キャッシュに `Cache-Control` の意味論と `cache_key_headers` の明示を要求します。ヘッダーの一覧を漏らすと別の利用者の応答が混ざりうると文書に書かれています。

### 4.6 Spring for GraphQL 側の実装

- Spring for GraphQL は APQ プロトコルのハンドラーを内蔵していません。パース・検証のコストは GraphQL Java の `PreparsedDocumentProvider` で下げます。Spring の文書は `ApolloPersistedQuerySupport` を例に挙げています（`GraphQlSource.Builder#configureGraphQl` で `graphQLBuilder.preparsedDocumentProvider(...)`）。
- ゲートウェイを置けるなら、APQ・PQL・safelisting・コスト制限を Apollo Router に任せ、Spring サービスはフィールド認可とデータロードに集中する分担がすっきりします。ゲートウェイが無ければ `WebGraphQlInterceptor` で `extensions` の `persistedQuery` を読み、ハッシュ→ドキュメントのマップを検証し、許可リスト外ならエラーを返す形で自作します。どちらでも、**未登録のドキュメントを実行しない経路**をテストで残します。

```mermaid
sequenceDiagram
  participant C as クライアント
  participant R as Apollo Router
  participant S as サブグラフ
  C->>R: APQ ハッシュだけのリクエスト version 1 sha256Hash
  R-->>C: PERSISTED_QUERY_NOT_FOUND
  C->>R: クエリ全体と sha256Hash を再送
  R->>R: ハッシュ一致を検証してキャッシュに保存
  R->>S: 検証済みクエリプランを実行
  S-->>R: 結果
  R-->>C: data と errors
  C->>R: 次のリクエストはハッシュだけ送信
  R->>S: キャッシュからドキュメントを引いて実行
  S-->>R: 結果
  R-->>C: 応答
  Note over R: safelist モードでは登録 ID 以外の要求を PERSISTED_QUERY_NOT_IN_LIST で拒否
```

### 4.7 Router v2.19.2 のセキュリティ修正 7 件（2026-12-03）

| GHSA | 問題 | 影響と対応 |
|---|---|---|
| GHSA-f2gm-xj4w-cvcv | `limits.max_root_fields` がインライン・名前付きフラグメントで選んだルートフィールドを数えない | フラグメントでルートフィールドを無制限に選択可能。2.19.2 |
| GHSA-fwm7-w7w6-x4wm | `@interfaceObject` フィールドの `@requires`・`@fromContext` の推移的アクセス制御を検査しない | スーパーグラフの再構成が必要。Router だけ上げても解決しない |
| GHSA-273f-mp67-f4rw | `@requiresScopes`・`@policy` の値が文字列リストのリストでないと無視される | 要件が満たされたことになる回避。2.19.2 と再構成 |
| GHSA-jgwr-x8v6-6q65 | ユニオンメンバーを名前付きフラグメントで選ぶと認可フィルタが抜ける | 未許可フィールドを選択可能。2.19.2 |
| GHSA-h49w-hrj5-v553 | `@defer` 内の `@skip`・`@include` でクエリプランナーがパニック | 特定オペレーションがパニック。2.19.2 |
| GHSA-2f9q-v356-mm6g | クエリ重複排除が Rhai・コプロセッサのフックより前に判定される | フックが変えた要求まで同一扱い。2.19.2 |
| GHSA-j3fq-jx5v-cfv3 | コネクタの文字列メソッドがバイト単位で計算される | 非 ASCII 文字列の結果が変わる挙動変更。2.19.2 |

- この履歴は「ゲートウェイのセキュリティは Router のバージョンに紐づく」ことを示しています。safelist・コスト制限・認可フィルタの多くが Router 側の機能なので、[認可（Authorization）実践設計](/ja/posts/authorization-rbac-abac-rebac-design/)で見た多層防御を Router のバージョン管理と一緒に置きます。

## 5. Spring for GraphQL 2.1 の実務構成

### 5.1 基準線とバージョンマトリクス

- 2026 年 12 月中旬時点: Spring Boot **4.2.1**（2026-12-18）が Spring for GraphQL **2.1.1**、GraphQL Java **26.2**、java-dataloader **6.0.0**、Spring Framework **7.1.1**、Spring Security **7.2.1** を管理します（Maven POM で確認）。Boot 4.2.0（2026-11-19）は Spring for GraphQL 2.1.0 / GraphQL Java 26.1 です。
- Boot 4.0.x〜4.1.x 系（4.1.4・4.0.11、2026-12-18）は Spring for GraphQL **2.0.8**（2026-12-17）と GraphQL Java **25.2** を管理します。2.0.8 も 2.1.1 と同じ二つのバグ修正（#1587・#1588、#1576・#1575）をバックポートしています。
- 世代の区切り: Spring for GraphQL 2.1.x = Boot 4.2.x / GraphQL Java 26.0+、2.0.x = Boot 4.0〜4.1 / GraphQL Java 25.0+、1.4.x = Boot 3.5 / GraphQL Java 24.0+。
- 2.1.1 の実質的な効用: SSE サブスクリプションの終了イベント失敗時の静かなキャンセル（#1576）、WebFlux WebSocket の unsolicited PONG 処理（#1575）、GraphQL Java 26.2 の Guava 33.8.0 への更新（CVE-2026-102554 に対するスキャナー対応。GraphQL Java 自身の要求処理には影響なし）。

### 5.2 セキュリティ修正 3 件 — 2.0.4（2026-06-10）が塞いだもの

| CVE | 欠陥 | 脆弱になる条件 | 修正 |
|---|---|---|---|
| CVE-2026-41699（HIGH） | paginated（Connection）クエリ処理の Unsafe Deserialization。条件が揃うと遠隔コード実行 | Connection フィールドの公開 + クラスパスに逆シリアル化の悪用可能なクラス | 2.0.4 / 1.4.6 |
| CVE-2026-41700（HIGH） | Cross-Site WebSocket Hijacking | WebSocket トランスポート有効 + クッキーセッション認証 + WebSocket レベルの Origin 検証未設定 | 2.0.4 / 1.4.6 |
| CVE-2026-41856（HIGH） | `@Controller` データフェッチャーの型階層でメソッドアノテーション検出が漏れる | Spring Security + `@EnableMethodSecurity` + `@Controller` の型階層。認可アノテーションが実行時に無視されうる | 2.0.4 / 1.4.6 |

- 影響範囲は 2.0.0〜2.0.3、1.4.0〜1.4.5、1.2.0〜1.3.8 です。2.0.4 以上（現在は 2.1.1・2.0.8）で解決します。ページネーションとフィールド認可を併用するサービスなら特に先に上げます。CVE-2026-41856 は、[認可実践設計](/ja/posts/authorization-rbac-abac-rebac-design/)で見た `@PreAuthorize` の保護が GraphQL コントローラー層で外れうる事例でした。

### 5.3 トランスポート 2.1 — HTTP GET・QUERY、オペレーション種別制限、OPTIONS

- 2.1.0-M1（2026-09-24）の新機能: HTTP GET（#1450）、HTTP QUERY（RFC 10008、#1505）、トランスポート別の許可オペレーション種別制限（#1506・#1507）、WebSocket セッション当たりの最大サブスクリプション数（#1502）、設定時の未対応 HTTP メソッド拒否（#1526）。2.1.0（2026-11-19）は GraphiQL 6.0.1 と HTTP OPTIONS 対応（#1552）を追加しました。
- Boot の設定:

```yaml
spring:
  graphql:
    http:
      path: /graphql
      methods: [POST, QUERY]   # 既定は POST。GET を足すなら GET を含める
      sse:
        methods: [POST]
        timeout: 60s
    websocket:
      path: /graphql-ws        # 未設定なら WebSocket エンドポイントは無効
      connection-init-timeout: 10s
      keep-alive: 30s
```

- HTTP GET の規則: クエリ文字列の `query`・`operationName` は普通のパラメータ、`variables`・`extensions` はそれぞれ JSON 文字列です。空の `variables`・`extensions` は無いのと同じ扱いです。**GET で mutation を送ると 405 と `Allow` ヘッダー**、QUERY で mutation を送ると 422（Unprocessable Content）で `Allow` ヘッダーは付きません。
- 注意: GET は `Content-Type` ヘッダーの無い CORS simple request になりえ、Spring Security の `CsrfFilter` も GET を安全メソッドと見て CSRF トークンを要求しません。逆に QUERY は safe メソッドではないので CORS プリフライトと CSRF トークンを要求します。POST で CSRF を切っていたアプリが QUERY に移るとトークンが必要になります。
- トランスポート別のオペレーション種別制限は、許可する種別を `ExecutionGraphQlRequest` に載せ、実行直前のカスタム `Instrumentation` が検査します。許可されない種別は `OperationNotSupported` エラータイプとして拒否され、HTTP ステータスに反映されます。「HTTP POST は query・mutation まで、subscription は SSE・WebSocket だけ」が原則です。
- `spring.graphql.http.methods`（既定 POST）と `spring.graphql.http.sse.methods`（既定 POST）は Boot 4.2.0 で追加されました。

### 5.4 WebSocket — graphql-ws とセッション当たりのサブスクリプション上限

- Boot は `spring.graphql.websocket.path` を設定したときだけ WebSocket エンドポイントを公開します（サーブレットアプリは `spring-boot-starter-websocket` を追加、WebFlux は追加依存なし）。プロトコルは graphql-ws で、サブスクリプション以外に通常のクエリにも使えます。
- 2.1 の `maxSubscriptionsPerSession`（既定 -1、無制限）はセッション当たりの同時サブスクリプション数です。上限に達するとセッションを閉じます。Boot 4.2 の `spring.graphql.websocket.*` プロパティは `path`・`connection-init-timeout`（既定 60s）・`keep-alive` だけを公開するので、このオプションは `GraphQlWebSocketHandler` のビーンを自分で登録して有効にします（自動設定は `@ConditionalOnMissingBean` です）。

```java
@Bean
GraphQlWebSocketHandler graphQlWebSocketHandler(WebGraphQlHandler handler,
                                                HttpMessageConverter<Object> jsonConverter) {
    return GraphQlWebSocketHandler.builder(handler, jsonConverter, Duration.ofSeconds(10))
            .maxSubscriptionsPerSession(20)
            .keepAliveDuration(Duration.ofSeconds(30))
            .build();
}
```

- MVC では WebSocket メッセージのバッファサイズを Jakarta WebSocket の `ServerContainer.setDefaultMaxTextMessageBufferSize` で決めます。WebFlux は基盤サーバーの設定に従います。
- 2.1.1 の WebFlux PONG 修正（#1575）は、接続維持用の制御フレームを受け取るとセッションが閉じていたバグです。リアルタイムサブスクリプションは [SSE と WebSocket の実務設計](/ja/posts/sse-vs-websocket-realtime-design/)と併せて見ます。

### 5.5 例外処理 — マスキング、`@GraphQlExceptionHandler`、ステータスコードの境界

- 解決されない例外は既定で `ErrorType.INTERNAL_ERROR` に分類され、応答メッセージはカテゴリ名と `executionId` だけを含む不透明な文になります（実装詳細の漏洩を防ぐ）。未解決の例外は `executionId` とともに ERROR レベルでログされ、解決された例外は DEBUG レベルです。この `executionId` がクライアントの応答とサーバーログをつなぐ手がかりです。
- `@GraphQlExceptionHandler` はコントローラー内ならそのコントローラーの例外だけに、`@ControllerAdvice` なら全コントローラーに適用されます。`GraphQlErrorBuilder` を引数に受け取り、`ErrorType`（BAD_REQUEST・UNAUTHORIZED・FORBIDDEN・NOT_FOUND・INTERNAL_ERROR）とメッセージを決めて、`GraphQLError`・`Collection<GraphQLError>`・`void`・`Mono` などを返します。
- コントローラー以外の `DataFetcher` の例外は `DataFetcherExceptionResolver`（または `DataFetcherExceptionResolverAdapter`）のビーンで解決します。複数のリゾルバは順に呼ばれ、一つが解決したら止まります。
- **リクエストレベルのエラーは `DataFetcherExceptionResolver` では捕まえられません。** パース・検証エラーは実行前に出るので、`WebGraphQlInterceptor` で `ExecutionResult` を見て変換します。深さ・フィールド数制限の超過（3.2 節）もこの経路です。
- GraphQL のエラーは HTTP ステータスではなく `errors[]` で来ます。REST の RFC 9457 Problem Details とは違うので（[Spring Boot の例外処理と RFC 9457 Problem Details 実務設計](/ja/posts/spring-boot-error-handling-problem-details/)）、クライアントと監視は `errors[].extensions.classification` と `graphql.outcome` を見ます。
- GraphQL Java 26.0 は `DataFetcherExceptionHandler` が例外をエラーにマッピングした**後**の `DataFetcherResult` を観測する instrumentation フック（`onExceptionHandled`、#4206・#4207）を追加しました。例外のログやメトリクスはここに付けると、マスキング後の結果を見られます。

### 5.6 フィールドレベルの認可とコンテキスト伝播

- HTTP URL のセキュリティは `/graphql` エンドポイント全体を止めるだけで、同じ URL に来る別々のオペレーションやフィールドを区別できません。フィールド単位の認可は**データを取得するサービスのメソッドに `@PreAuthorize`・`@Secured`** を付けて行います。Spring for GraphQL のコンテキスト伝播がセキュリティコンテキストをデータ取得の層まで届けます。
- リゾルバが直接 DB を読まずサービス層を通るようにすると、認可・トランザクション・キャッシュが一か所に集まります。`@BatchMapping` も内部は DataFetcher なので同じ原則です。
- 2.0.4 より前は、型階層の `@Controller` で認可アノテーションが無視されうる問題がありました（5.2 節）。アノテーション認可を使うならバージョンを上げ、コントローラーの継承構造に `@PreAuthorize` を置くテストを残します。
- 認可モデルの選択（RBAC・ABAC・ReBAC）と PDP 呼び出しは [認可（Authorization）実践設計](/ja/posts/authorization-rbac-abac-rebac-design/)で扱った内容をそのまま使います。GraphQL は全フィールドが一つのエンドポイントを通るので、「エッジだけでなくノードでも検査する」という OWASP の勧告がより重要になります。

## 6. 可観測性・エラー処理・運用チェックリスト

### 6.1 Micrometer の観測 — 何を名前で残すか

- `GraphQlObservationInstrumentation`（`org.springframework.graphql.observation`）を登録すると、`ObservationRegistry` があるとき三種類の observation が出ます: `graphql.request`（全トランスポート共通）、`graphql.datafetcher`（自明でないデータ取得のみ。Java オブジェクトのプロパティ読み取りは除く）、`graphql.dataloader`（`@BatchMapping` と手動登録の DataLoader）。
- 共通キー: `graphql.operation.type`（query・mutation・subscription、パース失敗時は operation）、`graphql.outcome`（SUCCESS / REQUEST_ERROR / INTERNAL_ERROR）、`graphql.execution.id`（高カーディナリティ）、`graphql.operation.name`（クライアント提供、高カーディナリティ）。
- datafetcher: `graphql.error.type`、`graphql.field.name`、`graphql.outcome`、`graphql.field.path`（例 `/bookById`、高カーディナリティ）。dataloader: `graphql.error.type`、`graphql.loader.name`、`graphql.outcome`、`graphql.loader.size`（高カーディナリティ）。
- **operation name と field path はクライアントが決めます。** メトリクスのタグにするとカーディナリティが爆発します。span の属性・ログのフィールドに置き、メトリクスは operation type・outcome のような低カーディナリティのキーか許可リストに絞ります。
- トレーシングは、トランスポート（HTTP）の計測が親 observation を GraphQL コンテキストの `micrometer.observation` キーで渡す構造です。GraphQL 内側の observation がその親に付きます。Spring Boot 4 の OTel 設定・伝播・サンプリングは [OpenTelemetry 分散トレーシングの実践設計](/ja/posts/opentelemetry-distributed-tracing-design/)に従い、2.1.1 は Micrometer 1.18.1 / Tracing 1.8.1 を使います。
- 2.0.4 で DataLoader が null を返したときに observation が閉じないバグ（#1448）が直りました。DataLoader のメトリクスが実際と違うなら、まずバージョンを確認します。

### 6.2 部分失敗と Federation の境界

- GraphQL の応答は `data` と `errors` が同時に来ることがあります。non-null フィールドでエラーが起きると、その null は最も近い nullable な親まで伝播します。クライアントは `data` が部分的に欠けうる前提で画面を作ります。
- Federation（複数サブグラフ）では、一つのサブグラフの失敗が、別のサブグラフの成功した `data` と一緒に `errors[]` に現れます。Spring for GraphQL 2.0.7（2026-11-19）は Federation リクエストの既定の例外処理を改善しました（#1514）。
- ゲートウェイのエラー露出は別のポリシーです。Apollo Router はサブグラフエラーの包含設定に応じて既定で詳細を隠します。v2.18.0 の `RedactedError`（JWT 認証エラーを「Authentication failed」に統一）のように、失敗理由・アルゴリズム・issuer・audience を外に出さず、内部には `authentication.jwt.failure_code` を残すやり方が良いです。
- サービス間の追跡は [OpenTelemetry 分散トレーシングの実践設計](/ja/posts/opentelemetry-distributed-tracing-design/)のように traceparent を伝播し、GraphQL リクエスト → DataLoader バッチ → DB・サブグラフ呼び出しを一つのトレースにまとめます。DataLoader のバッチ関数はコンテキスト伝播に対応しますが、自分で作った Executor でコンテキストを失わないか確認します。
- `@GraphQlExceptionHandler` でドメイン例外を `NOT_FOUND`・`BAD_REQUEST` にマッピングし、内部の例外・スタックトレース・SQL メッセージは応答に入れません。サーバーログには `executionId`・operation name・trace ID を一緒に残して相関できるようにします。

### 6.3 メトリクスとアラート

- オペレーション別のレイテンシ（p50・p95・p99）とエラー率（`graphql.outcome`） — オペレーション名は許可リスト・上位 N 件に絞ります。
- 拒否数: `MaxQueryDepthExceeded`・`MaxQueryFieldsExceeded` の割合、Router の `MAX_ROOT_FIELDS_LIMIT` のような制限拒否、APQ ミス（`PERSISTED_QUERY_NOT_FOUND`）率、safelist 拒否（`PERSISTED_QUERY_NOT_IN_LIST`・`PERSISTED_QUERY_ID_REQUIRED`）数。
- DataLoader: バッチサイズの分布（`graphql.loader.size`）、バッチ呼び出し数に対するデータソースのクエリ数、ローダー別のエラー率。
- リソース: DB コネクションプールの待ち、バッチ関数の実行時間、応答サイズ。

### 6.4 導入前の点検フロー

```mermaid
flowchart TD
  A["リリース前点検を開始"] --> B["深さ・フィールド数の制限をスキーマに合わせて下げたか?"]
  B -->|"いいえ"| B1["WebGraphQlInterceptor でリクエストごとに QueryComplexityLimits を設定"]
  B -->|"はい"| C["すべてのリストフィールドにページサイズ上限があるか?"]
  C -->|"いいえ"| C1["リゾルバと引数検証で first・limit の上限を強制"]
  C -->|"はい"| D["N+1 の経路ごとにリクエストスコープの DataLoader があるか?"]
  D -->|"いいえ"| D1["BatchLoaderRegistry 登録とキャッシュキー・テナントを点検"]
  D -->|"はい"| E["Persisted Queries や safelisting を有効にしたか?"]
  E -->|"いいえ"| E1["監査モード log_unknown から開始"]
  E -->|"はい"| F["Spring for GraphQL 2.1.1 と GraphQL Java 26.2 以上か?"]
  F -->|"いいえ"| F1["2.0.4 セキュリティ修正 3 件を含むバージョンへ上げる"]
  F -->|"はい"| G["本番デプロイとメトリクス・アラートの接続"]
  F1 --> G
```

### 6.5 チェックリスト

- [ ] スキーマのリストフィールドごとにページサイズ上限があり、リゾルバで強制している
- [ ] `QueryComplexityLimits` をスキーマに合わせて下げ、`WebGraphQlInterceptor` でリクエストごとに設定した（既定の 100/100,000 に任せない）
- [ ] エイリアス・バッチ（一リクエストの複数オペレーション）制限と機密フィールドの保護がある
- [ ] N+1 の経路ごとに `@BatchMapping` または `BatchLoaderRegistry` があり、DataLoader はリクエストスコープである
- [ ] DataLoader のキャッシュキーに権限・テナントを反映するか、リクエスト範囲だけでキャッシュする
- [ ] 本番で introspection・GraphiQL・スキーマプリンタが無効か、認証の後ろにある
- [ ] Spring for GraphQL 2.1.1（または 2.0.8）以上、GraphQL Java 26.2（または 25.2）以上で、2.0.4 のセキュリティ修正 3 件を含む
- [ ] HTTP GET・QUERY を有効にしたなら、mutation の遮断（405・422）、CSRF、機密変数のログ露出を確認した
- [ ] 例外が `ErrorType` と `executionId` でマスキングされ、リクエストレベルのエラーはインターセプタで扱う
- [ ] フィールド・リゾルバ単位の認可（`@PreAuthorize` など）がサービス層にある
- [ ] ゲートウェイ（Apollo Router など）を使うなら、safelisting の段階・Router のパッチ版・スーパーグラフの再構成を管理する
- [ ] `graphql.request`・`graphql.outcome`・DataLoader のメトリクスでアラートを張り、operation name をメトリクスのタグに使わない

GraphQL の柔軟さは無料ではありません。フィールドを選ぶ自由をクライアントに与えた分、サーバーは**リクエストの形を制限し（3 章）、データをまとめて読み（2 章）、実行するドキュメントを絞り（4 章）、エラーとレイテンシを見えるようにする（6 章）**必要があります。Spring for GraphQL 2.1 と GraphQL Java 26 は、そのうち深さ・フィールド数の制限、トランスポートの制約、セキュリティ修正をフレームワークの中へ取り込みました。残りはスキーマ設計と運用ポリシーの仕事です。
