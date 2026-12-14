---
layout: post
title: "Spring Bootテスト実務戦略：Testcontainers、コンテキストキャッシュ、@MockitoBean、非同期検証まで"
summary: "テストが遅く、たまに落ちる原因はコードではなくコンテキストとコンテナの寿命です。Spring Boot 4.0の変更点、32個のLRUキャッシュ、@MockitoBeanの罠、Testcontainersの生存期間、@Transactionalロールバックの限界を整理します。"
image: /img/og/spring-boot-testing-strategy-ja.png
image_alt: "Spring Bootテスト実務戦略：Testcontainers、コンテキストキャッシュ、@MockitoBean、非同期検証まで"
category: 開発
lang: ja
ref: spring-boot-testing-strategy
permalink: /ja/posts/spring-boot-testing-strategy/
---

<dl class="facts">
  <div><dt>キャッシュ</dt><dd>32</dd></div>
  <div><dt>コンテナ</dt><dd class="long">Spring の Bean</dd></div>
  <div><dt>モック</dt><dd class="long">@MockitoBean</dd></div>
  <div><dt>非同期待ち</dt><dd class="long">Awaitility</dd></div>
</dl>

## 「テストは4分、でもコードは変えていない」

1行だけ直したとします。CIのログには `Started OrderApiIT in 18.4 seconds` が6回並んでいます。アプリケーションコンテキストを6回起動したということです。別の日には同じコミットが通り、翌日には `Connection refused` で落ちます。原因は、2つ前のテストクラスで止まったPostgreSQLコンテナです。

テストコード自体は正しいのです。**間違っているのは寿命（lifecycle）です。** SpringのコンテキストキャッシュはJVMが終わるまで生き、TestcontainersのJUnit拡張はクラスが終わるとコンテナを止めます。この2つの寿命がずれた瞬間、静かに遅くなり、ときどき壊れます。

この記事では、Spring Boot 4.0を前提に、実務で実際に詰まる6か所を整理します。

1. **単体テストで `@Mock` が埋まらない。** 4.0で `MockitoTestExecutionListener` が削除されました。
2. **同じ設定なのにコンテキストが何度も起動する。** キャッシュキーにフィールド名とコンテナ設定が入ります。
3. **`@MockBean` がコンパイルできない。** 4.0で削除され、代替は罠を隠しています。
4. **最初のテストクラスだけ通る。** 静的 `@Container` とコンテキストキャッシュが出会う地点です。
5. **`@Transactional` なのにデータが残る。** ロールバックは同じスレッドのトランザクションにしか届きません。
6. **`Thread.sleep(3000)` がCIでだけ壊れる。** 非同期の検証は時間ではなく条件を待つべきです。

## 1. テストピラミッドと Spring Boot 4.0 の変更点

### 1.1 単体テストはフレームワークの外で動かす

最も速いテストはSpringを起動しません。`@ExtendWith(MockitoExtension.class)` だけで、コンテキストもコンテナもポートも要りません。

```java
@ExtendWith(MockitoExtension.class)
class PricingServiceTest {

    @Mock
    DiscountPolicy discountPolicy;

    @Captor
    ArgumentCaptor<Money> amountCaptor;

    @Test
    void appliesMemberDiscount() {
        given(discountPolicy.discountFor(any())).willReturn(Money.of(1_000));
        var service = new PricingService(discountPolicy);

        var price = service.price(Money.of(10_000), MemberGrade.GOLD);

        assertThat(price).isEqualTo(Money.of(9_000));
        verify(discountPolicy).discountFor(amountCaptor.capture());
    }
}
```

**4.0で変わるのはここです。** 3.4でdeprecatedだった `MockitoTestExecutionListener` が4.0で削除されました。このリスナーは、`@SpringBootTest` の中で `@Mock`・`@Captor` フィールドを静かに埋めてくれる仕組みでした。そのため3.xで通っていたテストが、4.0では `@Captor` が `null` になる形で壊れます。マイグレーションガイドの表現はこうです。

> The `MockitoTestExecutionListener` deprecated in Spring Boot 3.4 has been removed in this release. This might catch a few users out since the listener was only indirectly used and so deprecation warnings were easy to miss.
> If you find your `@Mock` or `@Captor` annotated fields aren't working as expected, you should use `MockitoExtension` from Mockito itself.

つまり `@SpringBootTest` に `@Mock` を載せる書き方は、`@ExtendWith(MockitoExtension.class)` を明示する必要があります。逆に `@MockitoBean` はSpringが直接処理するので `MockitoExtension` とは無関係です。混同しやすいので表にします。

| 使うもの | 誰が埋めるか | 4.0での扱い |
|---|---|---|
| `@Mock`、`@Captor`、`@InjectMocks` | Mockitoの `MockitoExtension` | `@ExtendWith(MockitoExtension.class)` が必須 |
| `@MockitoBean`、`@MockitoSpyBean` | Spring TestContext（bean override） | これまで通り動作 |

### 1.2 スライスと統合テストの境界

`@WebMvcTest` と `@DataJpaTest` はアプリケーションの一部だけを起動します。コントローラのシリアライズ・検証・例外マッピングは `@WebMvcTest`、クエリとマッピングは `@DataJpaTest` で足りる場合が多いです。

```java
@WebMvcTest(OrderController.class)
class OrderControllerTest {

    @Autowired MockMvc mockMvc;

    @MockitoBean OrderService orderService;

    @Test
    void rejectsBlankRecipient() throws Exception {
        mockMvc.perform(post("/api/orders")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"itemId":"A-100","recipient":"  "}
                                """))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_RECIPIENT"));
    }
}
```

`@DataJpaTest` はデフォルトで `@Transactional` で、各テストの終わりにロールバックします。組み込みDBに差し替えるのもデフォルトです（javadoc: 「They also use an embedded in-memory database (replacing any explicit or usually auto-configured DataSource)」）。便利なデフォルトですが、5節の罠も一緒に連れてきます。

そしてよくある誤解が1つあります。「`@SpringBootTest` ならMockMvcも `TestRestTemplate` も使えるのでは」——**4.0からは違います。**

> Using the `@SpringBootTest` annotation will no longer provide any MockMVC support. If you want to use MockMVC in your tests you should now add an `@AutoConfigureMockMvc` annotation to the test class.

`WebTestClient`・`TestRestTemplate` も同じように外れました。4.0では `@AutoConfigureWebTestClient`、`@AutoConfigureTestRestTemplate`、そして新しい `RestTestClient` 用の `@AutoConfigureRestTestClient` を自分で付けます。`TestRestTemplate` はパッケージも `org.springframework.boot.resttestclient.TestRestTemplate` に移り、`spring-boot-resttestclient` 依存が別途必要です。アップグレード後の「注入するBeanがない」エラーの半分はこの変更です。

### 1.3 モジュール化が変えたテスト依存とパッケージ

Spring Boot 4.0は `spring-boot-autoconfigure` に集まっていた自動構成を技術ごとのモジュールに分割し、`spring-boot-test-autoconfigure` も同じように分割しました。そのため**すべてのスターターに対応する `-test` スターター**ができました。

```groovy
dependencies {
    implementation 'org.springframework.boot:spring-boot-starter-webmvc'
    implementation 'org.springframework.boot:spring-boot-starter-data-jpa'

    testImplementation 'org.springframework.boot:spring-boot-starter-test'
    testImplementation 'org.springframework.boot:spring-boot-starter-webmvc-test'
    testImplementation 'org.springframework.boot:spring-boot-starter-data-jpa-test'
    testImplementation 'org.springframework.boot:spring-boot-testcontainers'
    testImplementation 'org.testcontainers:testcontainers-postgresql'
}
```

パッケージも動きました。3.xで慣れたimportは4.0ではコンパイルできません。

| アノテーション | 3.xのパッケージ | 4.0のパッケージ |
|---|---|---|
| `@WebMvcTest`、`@AutoConfigureMockMvc` | `org.springframework.boot.test.autoconfigure.web.servlet` | `org.springframework.boot.webmvc.test.autoconfigure` |
| `@DataJpaTest` | `org.springframework.boot.test.autoconfigure.orm.jpa` | `org.springframework.boot.data.jpa.test.autoconfigure` |

テスト実行環境の基本も変わりました。4.0はJUnit Jupiter **6.0.1** を管理します（JUnit 6のGAは2025年9月）。JUnit 5から6への移行はdeprecated APIの整理が中心なので、多くはそのままコンパイルできます。`@SpringBootTest` がすでに `@ExtendWith(SpringExtension.class)` をメタアノテーションとして持つ点も変わりません（公式ドキュメント: 「If you are using JUnit 6, there is no need to add the equivalent `@ExtendWith(SpringExtension.class)`」）。同時に上がったのはMockito 5.20.0、AssertJ 3.27.6、Awaitility 4.3.0です。

```mermaid
flowchart TB
  Q["何を検証するか"] --> U{"フレームワーク不要の<br/>計算・分岐だけか"}
  U -->|"はい"| UNIT["単体テスト<br/>MockitoExtension"]
  U -->|"いいえ"| W{"HTTP境界<br/>シリアライズ・検証か"}
  W -->|"はい"| MVC["@WebMvcTest<br/>コントローラのスライス"]
  W -->|"いいえ"| D{"DB機能<br/>JSONB・ロック・索引か"}
  D -->|"いいえ"| JPA["@DataJpaTest<br/>組み込みまたはコンテナ"]
  D -->|"はい"| IT["@SpringBootTest<br/>+ Testcontainers"]
```

## 2. TestContextキャッシュ — キーと32個のLRU

### 2.1 キーが同じときだけ再利用する

Springはテストクラスごとにコンテキストを作りません。`MergedContextConfiguration` をキーにして `static` キャッシュを引き、あればそのまま使います。公式ドキュメントが挙げるキーの構成要素は次のとおりです。

- `locations`、`classes`、`contextInitializerClasses`（`@ContextConfiguration`）
- `contextCustomizers` — **`@DynamicPropertySource` メソッド、`@MockitoBean`・`@MockitoSpyBean`・`@TestBean` などのbean override**、そしてSpring Bootのテスト支援の各種機能
- `contextLoader`、`parent`
- `activeProfiles`
- `propertySourceDescriptors`、`propertySourceProperties`（`@TestPropertySource`）
- `resourceBasePath`（`@WebAppConfiguration`）

実務で効くのは3行目です。**モック設定がキャッシュキーに入ります。** 「同じ `@SpringBootTest` なのにコンテキストが2回起動する」の答えは、たいてい `@MockitoBean` のフィールド名が違うか、`@DynamicPropertySource` が毎回違う値を入れているかです。ログに `could not find cached context` が出たらキーが分かれています。

### 2.2 32個を超えるとLRUで追い出される

キャッシュの大きさはデフォルトで**32個**で、超えると最も使われていないコンテキストを閉じて追い出します。

> The size of the context cache is bounded with a default maximum size of 32. Whenever the maximum size is reached, a least recently used (LRU) eviction policy is used to evict and close stale contexts.

小さなサービスでは32個に届くことはまれですが、言語・プロファイル・モックの組み合わせが増えるモノレポではすぐ届きます。そこからは前に使ったコンテキストが再ロードされ、全体の時間が段階的に伸びます。数を確認する方法は2つです。

```properties
# ヒット・ミスと現在のサイズをDEBUGで見る
logging.level.org.springframework.test.context.cache=DEBUG
```

```shell
# 足りなければ増やす（デフォルト32）
./gradlew test -Dspring.test.context.cache.maxSize=64
```

数を増やすのは症状の緩和です。根本はキーを揃えることです。テストごとにプロファイルを変える、クラスごとに `@MockitoBean` のフィールド名を変える、といった習慣を先に整理してください。

```mermaid
flowchart TB
  T["テストクラス"] --> K["キャッシュキー<br/>MergedContextConfiguration"]
  K --> K1["classes・locations"]
  K --> K2["activeProfiles・@TestPropertySource"]
  K --> K3["contextCustomizers<br/>@DynamicPropertySource<br/>@MockitoBean・@ServiceConnection"]
  K1 --> H{"同じキーが<br/>キャッシュにあるか"}
  K2 --> H
  K3 --> H
  H -->|"ある"| HIT["コンテキストを再利用"]
  H -->|"ない"| MISS["新規ロード"]
  MISS --> PUT["キャッシュに保存"]
  PUT --> LRU{"32個を超えたか"}
  LRU -->|"はい"| EV["LRUを追い出してclose"]
  LRU -->|"いいえ"| NEXT["次のテスト"]
  HIT --> NEXT
  EV --> NEXT
```

### 2.3 `@DirtiesContext` は並列実行と併用しない

`@DirtiesContext` は「このコンテキストは汚れたので閉じて作り直せ」という指示です。単独なら正確な道具ですが、並列実行では危険です。あるスレッドがキャッシュからコンテキストを外して閉じている間に、別のスレッドが同じコンテキストを使っている可能性があります。公式ドキュメントもこの組み合わせを勧めず、症状まで書いています。

> Do not run tests in parallel if the tests: Use Spring Framework's `@DirtiesContext` support. Use Spring Framework's `@MockitoBean` or `@MockitoSpyBean` support.
> If parallel test execution fails with an exception stating that the `ApplicationContext` for the current test is no longer active, this typically means that the `ApplicationContext` was removed from the `ContextCache` in a different thread.

つまり並列実行で `@DirtiesContext` やbean overrideを使うと、失敗はコードではなくキャッシュの競合から出ます。並列化するなら、まずこの2つを外し、状態を変えるテスト（DB・ブローカー・ファイル）を別の実行グループに分けます。

### 2.4 フォークがキャッシュを消す

キャッシュは `static` 変数です。JVMが変われば消えます。ドキュメントの表現では「if tests run in separate processes, the static cache is cleared between each test execution, which effectively disables the caching mechanism.」

- Maven Surefireの `forkMode=always`／`pertest` はクラスごとにJVMを起動するので、キャッシュは毎回空です。
- Gradleの `forkEvery` も同じ効果です。メモリリーク対策で入れた値が、テスト時間を2倍にすることがあります。

```groovy
test {
    // デフォルト（0）は1つのJVMで全部実行する。値を入れるとその分キャッシュが初期化される。
    // forkEvery = 200
    maxParallelForks = 2
}
```

## 3. `@MockBean` はもう無い — `@MockitoBean` と `@MockitoSpyBean`

### 3.1 静かに無視される場所

3.4でdeprecated、4.0で削除されました。代替はSpring Frameworkのアノテーションです。

```java
import org.springframework.test.context.bean.override.mockito.MockitoBean;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
```

移行はほとんど機械的ですが、1か所だけ音もなく失敗します。**`@Configuration`・`@TestConfiguration` クラスの中の `@MockitoBean` は処理されません。** コンパイルも通り、起動もでき、警告も出ません。本物のBeanが注入されます。

```java
@TestConfiguration
class SharedMocks {
    @MockitoBean PaymentClient paymentClient;   // 無視される
}
```

`@MockBean` の頃は `@TestConfiguration` が `@Component` のメタアノテーションだったため、この形が通用しました。新しいアノテーションは「テストクラスに紐づく宣言」だけを扱います。公式ドキュメントが許可する場所は、テストクラス（または親クラス）の非staticフィールド、`@Nested` の外側クラスのフィールド、コンストラクタ引数、テストクラスの型レベルです。共有したいなら設定クラスではなく**メタアノテーション**にします。

```java
@Target(ElementType.TYPE)
@Retention(RetentionPolicy.RUNTIME)
@MockitoBean(types = {PaymentClient.class, NotificationSender.class})
public @interface SharedMocks {
}
```

### 3.2 フィールド名がキャッシュキーになる

同じBeanを複数のテストクラスでモックするとき、フィールド名が違えばコンテキストが分かれます。ドキュメントが直接警告しています。

> Qualifiers, including the name of a field, are used to determine if a separate `ApplicationContext` needs to be created. If you are using this feature to mock or spy the same bean in several test classes, make sure to name the fields consistently to avoid creating unnecessary contexts.

`@MockitoBean OrderService orderService;` と `@MockitoBean OrderService service;` は別のキーです。「モックのフィールドはBean名と同じにする」というチーム規則があればこの問題は消えます。同型の候補が複数あるときは `@Qualifier` を付けるか、`@MockitoBean("ps1")` のように名前を指定します。

### 3.3 `REPLACE` と `WRAP` — プロキシを残すか

2つのアノテーションはBeanの差し替え方が違います。

| | 戦略 | AOPプロキシ | 使う場面 |
|---|---|---|---|
| `@MockitoBean` | `REPLACE_OR_CREATE`、`enforceOverride = true` で `REPLACE` | なし（迂回） | 協力オブジェクトを完全に偽物に |
| `@MockitoSpyBean` | `WRAP` | 維持（プロキシがスパイを包む） | 実動作を残して一部だけ差し替え |

`enforceOverride = true` の結果はドキュメントにこうあります。「Because this strategy replaces the bean directly, bypassing the container's normal bean post-processing, the resulting mock is a bare object: it is never wrapped in a Spring AOP proxy, even if the original bean would have been — for example, due to `@Transactional`, `@Cacheable`, or `@Retryable`.」

この差が問題になる瞬間ははっきりしています。`@Transactional` が付いたサービスに `@MockitoSpyBean` を付けて `verify()` するなら、Springが作ったプロキシではなく、プロキシの**内側**のスパイを検証しなければなりません。逆に `enforceOverride = true` でモックすると、トランザクション・キャッシュ・リトライが全部消えます。「モックしたらトランザクションが効かなくなった」はたいていこれです。

Spring Framework 7では差し替えの対象が広がりました。以前はシングルトンBeanだけが対象で、prototypeやscopedのBeanは `IllegalStateException` になっていましたが、7からは差し替えられます。ただしそのBean定義は `singleton` に変わります。scoped proxy（`@Scope(proxyMode = TARGET_CLASS)`）への `@MockitoSpyBean` は今も例外です。

## 4. Testcontainers — コンテナをSpringのBeanにする

### 4.1 クラスが終わればコンテナは止まる

`@Testcontainers` と静的 `@Container` は最もよく使われる形です。問題は寿命です。TestcontainersのJUnit拡張は**テストクラスが終わるとコンテナを停止**します。Springはそのコンテキストをキャッシュに残し、次のクラスに再利用します。結果は「最初のクラスは通る、2つ目から `Connection refused`」です。Spring Bootのドキュメントがこの罠を明示しています。

> When using the JUnit extension, container instances are stopped after the test class has run (for static fields) or after each test method (for non-static fields). This can cause issues when used with Spring Boot tests, as Spring's TestContext Framework may cache the `ApplicationContext` beyond that point and reuse it for another test class or method with the same configuration. If the cached application context contains beans that depend on a container that has already been stopped, later tests or bean destruction callbacks may fail.

```mermaid
sequenceDiagram
  participant A as テストクラスA
  participant E as Testcontainers拡張
  participant C as コンテキストキャッシュ
  participant B as テストクラスB
  A->>E: 静的Containerフィールドを開始
  A->>C: コンテキストをロード（URL = コンテナのポート）
  A->>E: クラス終了、コンテナをstop
  Note over C: キャッシュにはコンテキストが残る
  B->>C: 同じ設定で照会、再利用
  B->>C: コネクション取得を試みる
  C-->>B: Connection refused
```

### 4.2 解決策1 — コンテナをBeanとして登録する

推奨されるのは、コンテナをSpringのBeanにして寿命をコンテキストに結びつける方法です。コンテナは他のすべてのBeanより先に起動し、他のすべてのBeanが破棄されたあとに停止します（ドキュメント: 「Container beans are created and started before all other beans. Container beans are stopped after the destruction of all other beans.」）。

```java
@TestConfiguration(proxyBeanMethods = false)
class Containers {

    @Bean
    @ServiceConnection
    PostgreSQLContainer postgres() {
        return new PostgreSQLContainer("postgres:18-alpine");
    }

    @Bean
    @ServiceConnection(name = "redis")
    GenericContainer<?> redis() {
        return new GenericContainer<>("redis:8-alpine").withExposedPorts(6379);
    }
}
```

`GenericContainer` には `name` が必要です。`@Bean` メソッドでは、イメージ名を取るためにメソッドを呼びません（ドキュメント: 「Spring Boot won't call the bean method to get the Docker image name, because this would cause eager initialization issues」）。型のあるコンテナは戻り値の型でサービスを判別できますが、`GenericContainer` は名前がないとどの `ConnectionDetails` を作るか分かりません。Redisは公式モジュールがないためこの形になります。`withExposedPorts(6379)` も忘れないでください。

静的フィールドをインターフェースにまとめるチームなら、`@ImportTestcontainers` で同じ効果が得られます。

```java
@SpringBootTest
@ImportTestcontainers(PostgresContainers.class)
class OrderRepositoryIT { /* ... */ }
```

### 4.3 解決策2 — シングルトンコンテナ

コンテナをBeanにしたくないなら、JUnit拡張を使わない手があります。`static` ブロックで一度だけ起動し、`@Container`・`@Testcontainers` は付けません。コンテナはJVM終了時にRyukが片付けます。

```java
abstract class IntegrationTestBase {

    static final PostgreSQLContainer POSTGRES =
            new PostgreSQLContainer("postgres:18-alpine");

    static {
        POSTGRES.start();
    }

    @DynamicPropertySource
    static void props(DynamicPropertyRegistry registry) {
        registry.add("spring.datasource.url", POSTGRES::getJdbcUrl);
        registry.add("spring.datasource.username", POSTGRES::getUsername);
        registry.add("spring.datasource.password", POSTGRES::getPassword);
    }
}
```

このパターンでも `@DynamicPropertySource` の代わりに静的フィールドへアノテーションを付けば `@ServiceConnection` を使えます。ただしポートがコンテキストのロード時に固定されるため、複数のコンテキストを並列に起動する構成では4.2のBean方式が安全です。

### 4.4 Testcontainers 2.xの座標とパッケージ

Boot 4.0はTestcontainers **2.0.2** を管理します（4.2.0は2.0.5）。1.xから上げると、まずビルドが壊れます。

| 1.x | 2.x |
|---|---|
| `org.testcontainers:postgresql` | `org.testcontainers:testcontainers-postgresql` |
| `org.testcontainers:junit-jupiter` | `org.testcontainers:testcontainers-junit-jupiter` |
| `org.testcontainers.containers.PostgreSQLContainer` | `org.testcontainers.postgresql.PostgreSQLContainer` |

2.0のリリースノートが挙げる変更は3つです。すべてのモジュールに `testcontainers-` 接頭辞が付き、コンテナクラスがモジュールごとのパッケージへ移り、JUnit 4対応が削除されました。さらに自己参照ジェネリクスが消え、`PostgreSQLContainer<T>` ではなく `PostgreSQLContainer` と書きます。importだけ直してもコンパイルできない理由がこれです。

### 4.5 `withReuse` はローカル専用

コンテナの起動が遅いのでreuseを有効にしたくなります。公式ドキュメントは実験的機能だと明言します。「Reusable Containers is still an experimental feature and the behavior can change. Those containers won't stop after all tests are finished.」そしてCIには使うなと書いています（「Reusable containers are not suited for CI usage」）。有効にするには `~/.testcontainers.properties` に `testcontainers.reuse.enable=true` を入れ、`withReuse(true)` を付けます。データが残ってテスト同士が干渉し、Ryukも片付けません。ローカルの `bootTestRun` で開発するときだけ使い、自動テストには使わないのがよいです。

## 5. H2と `@Transactional` が隠すもの

### 5.1 `MODE=PostgreSQL` は名前だけ似ている

ローカルはH2、本番はPostgreSQLという構成は今もあります。`MODE=PostgreSQL` は文法をいくつか真似るだけで、動作は違います。

- **JSONB**: H2は `JSONB` という型名を自前のJSON型に割り当てます。`@>`、`->>`、`jsonb_path_ops` のような演算子・索引クラスはありません。
- **部分索引**: `CREATE INDEX ... WHERE` は未対応です。「有効な注文は顧客ごとに1つ」といった制約が本番にだけ存在することになります（h2databaseのissue #2054は2019年からopenのままです）。
- **ロック・分離**: `FOR UPDATE` 系の待機の意味や分離レベルはPostgreSQLと同じではなく、キューや奪取のロジックを検証できません。
- **マイグレーション**: PostgreSQL向けのFlywayスクリプトはH2で動かず、テストはHibernateが作ったスキーマで走ります。実際のマイグレーションは検証されません。

`MODE=PostgreSQL` は単体に近い `@DataJpaTest` なら十分なことがあります。しかしJSONB・部分索引・`SKIP LOCKED`・分離レベルが主題のテストなら、H2で通っても何も保証しません。4節のコンテナを使ってください。

### 5.2 `@Transactional` のロールバックが届かない場所

テストに `@Transactional` を付ければ最後にロールバックされるので便利です。しかしそのトランザクションは**テストスレッドのトランザクション**です。Spring Bootのドキュメントが正確に書いています。

> If your test is `@Transactional`, it rolls back the transaction at the end of each test method by default. However, as using this arrangement with either `RANDOM_PORT` or `DEFINED_PORT` implicitly provides a real servlet environment, the HTTP client and server run in separate threads and, thus, in separate transactions. Any transaction initiated on the server does not roll back in this case.

同じ理由で次がすべてずれます。

| 状況 | なぜずれるか | 結果 |
|---|---|---|
| `RANDOM_PORT` のHTTPリクエスト | サーバーが別スレッド・別コネクション | コミットされたデータが残る |
| `@Async`、Kafkaコンシューマ | 別スレッド | テストトランザクションの未コミットデータが見えない |
| `AFTER_COMMIT` リスナー | コミットが無いのでイベントが発火しない | リスナー検証が静かに0件 |
| `REQUIRES_NEW` | 新しいトランザクションが実際にコミット | テストのロールバックで戻せない |

さらに、`@Transactional` テストは遅延ロードとflushを隠します。テストトランザクションが開いたままなので遅延ロードは常に成功し、コミット時に落ちるはずの制約違反を見逃します。本番のopen-session-in-viewと同じ錯覚です。この話題は[Spring @Transactional実務の落とし穴](/ja/posts/spring-transactional-pitfalls/)で詳しく扱いました。

### 5.3 では何で分離するか

統合テストでトランザクションのロールバックを諦めたら、代わりにデータを消す必要があります。選択肢は3つです。

```java
// 1) 各テスト前にTRUNCATE。速くて確実。FKはCASCADEで片付ける。
@BeforeEach
void clean() {
    jdbc.execute("TRUNCATE TABLE order_item, orders RESTART IDENTITY CASCADE");
}
```

```java
// 2) @Sql。初期データと後片付けを1か所で管理したいとき。
@Sql(statements = "TRUNCATE TABLE orders RESTART IDENTITY CASCADE",
     executionPhase = Sql.ExecutionPhase.BEFORE_TEST_METHOD)
class OrderApiIT { /* ... */ }
```

3）テストクラスごとにコンテキストを分けてDBを別にする方法もあります。ただしキャッシュキーが分かれ、クラスごとにコンテキストを起動するので、本当に必要な場所だけにしてください。テーブルの順序と外部キーの依存はスキーマが変わるたびに変わるので、テーブル一覧をハードコードするより `information_schema` から読んで組み立てるほうが安全です。

## 6. 非同期・メッセージング — 時間ではなく条件を待つ

### 6.1 `Thread.sleep` がCIでだけ壊れる理由

ローカルで3秒の非同期処理が、CIでは4秒かかります。逆にほとんどの実行では0.2秒で終わるのに、毎回3秒を捨てています。もっと悪いのは「遅い代わりに通る」場合です。コンシューマがまだ処理していないのにassertが先に走って落ちるか、前のテストのデータを読んで通ります。時間を待つテストは**速くも、安定もしません。**

### 6.2 Awaitilityの基本形

Boot 4.0はAwaitility 4.3.0を管理します。条件が真になるまで短い間隔で確認し、時間を超えたら最後の失敗をそのまま見せてくれます。

```java
@Test
void shipsOrderAfterPayment() {
    orderService.place(new PlaceOrder("A-100", 2));

    await().atMost(Duration.ofSeconds(5))
           .pollInterval(Duration.ofMillis(100))
           .untilAsserted(() ->
                   assertThat(shipmentRepository.findByOrderId("A-100")).isPresent());
}
```

`untilAsserted` なら失敗メッセージに最後のAssertJの失敗が残ります。`until(() -> ...)` でbooleanだけ待つと、なぜ失敗したか分かりません。ポーリング間隔のデフォルトは100msですが、ブローカーを経由するテストなら200〜500msに広げて無駄な呼び出しを減らすのがよいです。

### 6.3 何を待つかを決める

- **状態を待つ。** 「イベントが発行された」より「出荷レコードができた」のほうが、実装を変えてもテストが生き残ります。
- **呼び出しを待つ。** 外部システムなら `Mockito.verify(timeout(5000)).send(...)` でも足ります。ただしスレッド境界を越えるかを確認してください。
- **失敗を待つ。** リトライ・DLQのテストは「いつかDLTに入る」を待ちます。[KafkaコンシューマのリトライとDLQ](/ja/posts/kafka-consumer-retry-dlq-design/)の設定（リトライ10回、`FixedBackOff(0L, 9)`）なら、それに合わせて最大待機時間を決めます。
- **タイムアウトは短く保つ。** `atMost` が30秒のテストは、失敗のたびに30秒を捨てます。正常経路が100msなら2〜5秒で十分です。

### 6.4 統合テストのチェックリスト

- [ ] コンテキストが何回ロードされたか、`org.springframework.test.context.cache` をDEBUGで確認したか。
- [ ] `@MockitoBean` のフィールド名がクラスごとに違わないか。
- [ ] `@Configuration` の中に `@MockitoBean` を置いていないか。
- [ ] 静的 `@Container` でコンテキストを共有していないか。
- [ ] `@SpringBootTest` に `@AutoConfigureMockMvc`・`@AutoConfigureRestTestClient` を付けたか。
- [ ] `@Transactional` テストで `RANDOM_PORT`・`@Async`・`AFTER_COMMIT` を検証していないか。
- [ ] H2で通るテストがPostgreSQLの機能（JSONB・部分索引・ロック）を検証していると錯覚していないか。
- [ ] 非同期の検証が `Thread.sleep` ではなく条件待ちか。
- [ ] テストデータが実行順に依存せず、並列でも通るか。

## おわりに

テスト戦略は道具の選択ではなく**寿命の設計**です。コンテキストはプロセスと同じだけ生き、コンテナはコンテキストと同じだけ生き、トランザクションはスレッドを越えません。この3文が1〜5節のほぼすべての罠を説明します。6節のAwaitilityは、その上で「いつ終わったと見なすか」をコードに書く作業です。

優先順位はこうです。まずコンテキストが要らない検証を単体テストに移し、スライスで境界を覆い、統合テストはコンテナをBeanにして少数だけ保ちます。次にCIの時間を測り、キャッシュログでコンテキストの数を数え、落ちるテストのタイムアウトを短くします。数字が動かないなら、アノテーションではなく寿命が間違っています。

あわせて[JPA N+1とフェッチ戦略](/ja/posts/jpa-n-plus-one-and-fetch-strategy/)、[Spring @Transactional実務の落とし穴](/ja/posts/spring-transactional-pitfalls/)、[Transactional Outboxパターン](/ja/posts/transactional-outbox-pattern/)、[KafkaコンシューマのリトライとDLQ](/ja/posts/kafka-consumer-retry-dlq-design/)、[Spring BootのDockerイメージ最適化](/ja/posts/spring-boot-docker-image-optimization/)を読むと、テストが検証すべき運用側の残り半分が整理できます。
