---
layout: post
title: "Spring Modulith 2.2実務設計：モジュール境界検証、EPR、Flyway・Outboxまで"
summary: "Spring Modulith 2.2のリスナートランザクション内での完了処理、ABANDONEDとAbandonPolicy、Event Publication Registryの運用、モジュール別FlywayとOutbox外部化、Scenarioテストまでを実務目線で整理します。"
image: /img/og/spring-modulith-modular-monolith-design-ja.png
image_alt: "Spring Modulith 2.2実務設計：モジュール境界検証、EPR、Flyway・Outboxまで"
category: 開発
lang: ja
ref: spring-modulith-modular-monolith-design
permalink: /ja/posts/spring-modulith-modular-monolith-design/
---

<dl class="facts">
  <div><dt>最新版</dt><dd class="long">2.2.0 <small>11-19</small></dd></div>
  <div><dt>完了の既定</dt><dd class="long">in-listener</dd></div>
  <div><dt>新ステータス</dt><dd class="long">ABANDONED</dd></div>
  <div><dt>モジュール別 Flyway</dt><dd class="long">専用履歴表</dd></div>
</dl>

マイクロサービスを分割する理由はたいていチームとデプロイ単位で、その代償としてトランザクションが複数サービスにまたがり、イベント配送の保証を自前で作ることになります。逆に**モジュラーモノリス**はデプロイを一つに保ち、境界をコードの中で強制します。問題は「コードの中で強制」が宣言だけでは成立しないことです。パッケージの参照を一つ誤れば、境界は誰も読まないドキュメントの上のルールに成り下がります。

Spring Modulithはこの境界を**検証可能な構造**に変えます。モジュール間の呼び出しは公開APIかイベントに限り、内部パッケージへの参照はArchUnitのルールで止め、モジュール間のイベント配送はEvent Publication Registry（EPR）が同じトランザクションに記録して欠落を防ぎます。**2.2.0**は2026-11-19にGAとなり（同日に2.1.3と2.0.10のパッチもリリース）、Spring Boot **4.2.0**とSpring Framework **7.1**を基準にビルドされています。今回のリリースの中心は派手な新機能ではなく**既定動作の整合性**です。イベントの完了処理がリスナーのトランザクション内に入り、「リスナーはコミットしたのに完了印だけが失敗する」隙間をなくし、再送しても直らない失敗を`ABANDONED`として区別するようになりました。

本稿は2.2を新規に採用する、あるいは2.1から上げるバックエンドチーム向けに、境界設計 → 強制手段 → イベント保存の運用 → モジュール別マイグレーション → 外部化とOutbox → テスト・運用チェックリストの順で整理します。Outboxパターン自体のSQL設計は[Transactional Outboxパターンの実務設計](/ja/posts/transactional-outbox-pattern/)で扱っているので、ここでは**Spring Modulithが代わりに用意してくれる部分と、自分で補う必要がある部分**を切り分けることに集中します。

1. モジュラーモノリスの条件 — 2.0 → 2.2の変化を俯瞰する
2. モジュール境界の設計 — パッケージ規約、`NamedInterface`、`allowedDependencies`
3. 境界の強制 — `verify()`、起動時検証、ドキュメント生成、観測
4. イベントでつなぐ — Event Publication Registryの実務と2.2の完了時点・`AbandonPolicy`
5. モジュール別Flywayマイグレーションとイベント外部化・Outbox
6. テスト戦略・運用・障害対応・チェックリスト12項目

## 1. モジュラーモノリスの条件 — 2.0 → 2.2の変化を俯瞰する

### 1.1 何を強制するのか

Spring Modulithが強制するのは次の三つです。

- **構造** — アプリケーションモジュールの依存グラフに循環がなく、他モジュールの内部パッケージを参照せず、宣言した相手にだけ依存する。
- **接続** — モジュール間の緩やかな結合はドメインイベントで行い、業務コミットとイベント配送の隙間はEPRテーブルが埋める。
- **ライフサイクル** — スキーママイグレーション、初期化順序、テストのブートストラップがモジュールの依存順に従う。

この三つのどれかを手作業で維持すると、プロジェクトが大きくなるほどずれていきます。2.xの各リリースも同じ三つの軸に沿って進化してきました。

### 1.2 2.0 → 2.1 → 2.2

| バージョン（日付） | 基準 | 主な変化 |
|---|---|---|
| **2.0.0**（2025-11-21） | Spring Boot 4.0 / Framework 7 | イベント発行ライフサイクルの刷新（`PUBLISHED`・`PROCESSING`・`FAILED`・`RESUBMITTED`、試行回数）、モジュール別Flywayマイグレーション、起動時の構造検証、Jackson 3でのイベント直列化 |
| **2.1.0**（2026-06-11） | Spring Boot 4.1 | イベント外部化の**outboxモード**（Namastack・JobRunr）、`@ModuleSlicing`でBootスライステストと統合、`PublishedEvents`・`Scenario`が全スレッドのイベントを検知、`registry-trigger-annotation`、JDBCスキーマ生成が既定で有効 |
| **2.2.0**（2026-11-19） | Spring Boot 4.2 / Framework 7.1 | 完了処理が**リスナーのトランザクション内**で既定に（`in-listener`）、`ABANDONED`と`AbandonPolicy`、`module :: **`の依存宣言、型単位の`NamedInterface`登録、`EventResult.notToArrive()`、`Moments`の秒・時単位、テストでの`Moments`スケジューリング自動無効化 |

2.2の機能リストは短い一方、**アップグレードで動作が静かに変わる項目**が四つあります。公式リリースノートとArconiaのOpenRewrite移行ドキュメントを突き合わせると次のとおりです。

- `spring.modulith.events.completion`の既定値が`in-listener`になった。従来の動作（リスナーのコミット後に別トランザクションで完了）に戻すには`in-interceptor`を明示する。
- `spring.modulith.events.staleness`配下のタイムアウトを**0にしたままだと起動に失敗**する。プロパティを省けばその状態は監視対象から外れる。
- 外部化イベントのルーティング先・キーのSpELは、マッピング後のペイロードではなく**元のイベント**に対して評価される。
- `Moments`を使うテストではスケジューリングが自動で止まり、時間イベントは`TimeMachine`で時刻を進めたときだけ発行される。

あわせて、2.1で非推奨になった`IncompleteEventPublications`が`FailedEventPublications`に置き換わり、独自ブローカー連携で使われていた`DelegatingEventExternalizer`は削除されました。2.2.1マイルストーンにはクローズ済みのイシューが2件ありますが、2026-12-26時点でMaven Centralの最新GAは**2.2.0**です。

### 1.3 ビルド基準と依存バージョン

| 項目 | 2.2.0の基準バージョン |
|---|---|
| Spring Boot | `4.2.0`（2026-11-19、パッチ`4.2.1`は2026-12-18） |
| Spring Framework | `7.1` |
| ArchUnit | `1.5.1` |
| Micrometer Tracing | `1.8.0` |
| Namastack Outbox | `1.10.1` |
| JobRunr | `9.0.4` |
| Java | 25 LTS推奨（Boot 4.2の最低要件はJava 17） |

Spring Boot 4.2はFlyway 12.11とHibernate 7.4.15も引き上げます。モジュール別FlywayやJDBC EPRを使うなら、この組み合わせを基準線にするとよいでしょう。

### 1.4 全体の流れを一枚で

```mermaid
flowchart TB
  S["注文サービス @Transactional"] --> P["注文を保存し OrderCompleted を発行"]
  P --> R["EPR: リスナーごとに event_publication 行を insert<br/>PUBLISHED、同じトランザクション"]
  R --> C["元のトランザクションがコミット"]
  C --> L["@ApplicationModuleListener 実行<br/>PROCESSING"]
  L --> T["リスナーのトランザクション<br/>在庫・決済の後続処理"]
  T --> D{"completion 設定"}
  D -->|"既定 in-listener"| M["コミット直前に COMPLETED<br/>同じトランザクション"]
  D -->|"in-interceptor"| I["リスナーのコミット後<br/>別トランザクションで COMPLETED"]
  M --> X["任意: outbox 外部化"]
  I --> X
  X --> B["Kafka・AMQP ブローカー"]
  L -.->|"例外"| F["FAILED"]
  F -.->|"AbandonPolicy"| A["ABANDONED"]
```

### 1.5 先に決める五つのこと

1. モジュールを何で切り、何を公開API・`NamedInterface`にするか（2章）
2. 境界をいつ強制するか — テストだけか、起動時にも行うか（3章）
3. EPRをJDBCで持つか、完了モード（`update`/`delete`/`archive`）をどうするか、`ABANDONED`方針を置くか（4章）
4. マイグレーションファイルの所有権をモジュールごとに分けるか、外部向けイベントをどのOutboxで送るか（5章）
5. `Scenario`による統合テストでどこまで検証するか（6章）

## 2. モジュール境界の設計 — パッケージ規約、`NamedInterface`、`allowedDependencies`

### 2.1 パッケージ規約の三段階

Spring Modulithのモジュール検出は、`@SpringBootApplication`があるパッケージの**直下のサブパッケージ**を一つのモジュールと見なします。複雑さに応じて三段階に分かれます。

- **単純モジュール** — サブパッケージを持たなければ、モジュールパッケージの`public`型すべてがAPIで、`package-private`型は他のパッケージからコンパイル自体できません。
- **高度なモジュール** — モジュールパッケージの下にサブパッケージを置くと、モジュールの**ベースパッケージだけがAPI**になります。`internal`など他のサブパッケージは他モジュールから参照できません。
- **入れ子モジュール** — サブパッケージに`@ApplicationModule`を付けると、それ自体が別モジュールになります。入れ子モジュールは親の内部まで参照できますが、兄弟モジュールや外部モジュールは親が公開した型しか使えません。

既存コードを段階的に移す途中なら、`@ApplicationModule(type = Type.OPEN)`で内部参照を許可できます。ただし公式ドキュメントも「完全にモジュール化されたアプリケーションでオープンモジュールを使うのは、パッケージ構造がまだ不十分という合図」と記しています。

### 2.2 配置の例

```text
src/main/java/com/acme/shop
├─ ShopApplication.java
├─ order
│  ├─ OrderManagement.java          ← API（Spring Bean）
│  ├─ OrderCompleted.java           ← 公開イベント
│  ├─ OrderRepository.java
│  └─ internal
│     └─ OrderPricing.java          ← 他モジュールから参照不可
├─ inventory
│  ├─ InventoryManagement.java
│  └─ internal
│     └─ StockLedger.java
├─ payment
│  ├─ PaymentManagement.java
│  ├─ spi
│  │  ├─ package-info.java          ← @NamedInterface("spi")
│  │  └─ PaymentGateway.java
│  └─ internal
│     └─ PgPaymentGateway.java
├─ shared
│  └─ Money.java
└─ ShopApplicationTests.java
```

### 2.3 `package-info.java`で依存を宣言する

```java
// com/acme/shop/order/package-info.java
@org.springframework.modulith.ApplicationModule(
    displayName = "注文",
    allowedDependencies = { "inventory :: **", "payment :: spi", "shared" }
)
package com.acme.shop.order;
```

```java
// com/acme/shop/payment/spi/package-info.java
@org.springframework.modulith.NamedInterface("spi")
package com.acme.shop.payment.spi;
```

モジュールが`allowedDependencies`を**一つでも宣言すると**、宣言した相手以外への依存は検証で拒否されます。宣言のないモジュールには既定ルール（公開APIのみ）が適用されます。モジュールが増えるほど一つずつ明記しておくほうが、依存追加がレビューで見えやすくなります。

### 2.4 公開範囲と依存の文法

| 宣言 | 参照できる範囲 | 備考 |
|---|---|---|
| （宣言なし） | 他モジュールのベースパッケージと各`NamedInterface`パッケージ | 既定ルール |
| `"order"` | `order`のベースパッケージのみ | 内部パッケージは拒否 |
| `"order :: spi"` | `order`の`spi`という名前インターフェースのみ | ベースパッケージの`OrderManagement`は拒否 |
| `"order :: *"` | `order`の**明示された**`NamedInterface`すべて | ベースパッケージは含まない |
| `"order :: **"` | ベースパッケージ＋すべての`NamedInterface` | **2.2新規**（GH-1924）。`{"order", "order :: *"}`と同等 |
| `internal`などのサブパッケージ | 常に拒否 | オープンモジュールと入れ子モジュールの親は例外 |
| `@Modulithic(sharedModules = "shared")` | `shared`をすべてのモジュールテストと検証で共有 | 共有モジュールが自分自身を許可先に挙げていた不具合は2.2で修正（GH-1927） |

`:: *`がベースパッケージを含まない点は最も間違えやすいところです。「このモジュールが公開しているものは全部使ってよい」という意味にしたいなら、2.2の`:: **`を使うか`{"order", "order :: *"}`と書き下します。

### 2.5 `NamedInterface`を型単位で登録する（2.2）

パッケージ単位の`@NamedInterface`に加え、2.2からは**型の集合**に名前インターフェースをプログラマティックに付けられます（GH-1839）。`NamedInterface.of(name, Classes, Predicate)`と`NamedInterfaces.of(List)`が公開APIになり、`ApplicationModuleDetectionStrategy`の`detectNamedInterfaces(...)`で使えます。

```java
public class ShopNamedInterfaces implements ApplicationModuleDetectionStrategy {

  @Override
  public Stream<JavaPackage> getModuleBasePackages(JavaPackage root) {
    return ApplicationModuleDetectionStrategy.directSubPackage().getModuleBasePackages(root);
  }

  @Override
  public NamedInterfaces detectNamedInterfaces(JavaPackage basePackage,
      ApplicationModuleInformation information) {
    var spi = NamedInterface.of("spi", basePackage,
        javaClass -> javaClass.getSimpleName().endsWith("Gateway"));

    return NamedInterfaces.of(List.of(spi));
  }
}
```

パッケージを動かさずに「Gateway系のインターフェースだけを外部に開く」といったルールを立てられます。検出戦略を変える場合は`spring.modulith.detection-strategy`への登録とプロダクションソースへの配置も合わせないと、実行時検証や観測が同じモデルを使いません（公式ドキュメントの注意書き）。

### 2.6 依存の向きを描く

```mermaid
flowchart TB
  subgraph ORDER["order モジュール"]
    O["OrderManagement<br/>allowedDependencies を宣言"]
  end
  subgraph PAYMENT["payment モジュール"]
    PS["payment.spi<br/>@NamedInterface spi"]
    PI["payment.internal<br/>外部参照は禁止"]
  end
  I["inventory モジュール<br/>ベースパッケージが API"]
  SH["shared モジュール<br/>@Modulithic sharedModules"]
  O -->|":: ** で公開 API と全 NamedInterface を許可"| I
  O -->|":: spi を許可"| PS
  O -.->|"検証で拒否される参照"| PI
  I --> SH
```

### 2.7 ドメインイベントも境界の一部

モジュール間の結合をイベントで減らすとき、守るべき規約が二つあります。

- **イベントは発行モジュールの公開パッケージに置く。** `order.internal`にあるイベント型を他モジュールのリスナーが参照すれば境界違反です。
- **発行と購読の向きは一方向に保つ。** `order`が`OrderCompleted`を出し、`inventory`が受け取ります。`inventory`が再び`order`のBeanを呼ばないよう、届いたイベントで行う処理は自分のモジュール内で完結させます。

2.2では親型に付いた`@DomainEvent`が検出されなかった不具合（GH-1118）や、公開されていない型を参照したときの違反メッセージの曖昧さ（GH-1778）が直っています。モジュールキャンバスにイベントが載らないときは継承関係を確認してみてください。

## 3. 境界の強制 — `verify()`、起動時検証、ドキュメント生成、観測

### 3.1 `ApplicationModules.verify()`が検査すること

```java
ApplicationModules modules = ApplicationModules.of(ShopApplication.class);
modules.verify();
```

検査項目は三つです。

1. **モジュール単位の循環なし** — 依存グラフがDAGであること。
2. **内部パッケージへの参照禁止** — 他モジュールのinternalパッケージ型への参照を拒否。
3. **宣言した依存のみ許可** — `allowedDependencies`を宣言したモジュールは、それ以外への参照を拒否。

クラスパスにjMoleculesのArchUnit統合があれば、DDD・アーキテクチャの検査も自動で一緒に走ります。特定の違反だけ無視したい場合は`verify()`ではなく`detectViolations()`で受け取り、フィルタしてから`throwIfPresent()`を呼びます。

```java
ApplicationModules.of(ShopApplication.class)
    .detectViolations()
    .filter(violation -> !violation.getDescription().contains("legacy"))
    .throwIfPresent();
```

既定の検証を止めたりルールを足したりするには`VerificationOptions`を渡します。

```java
var options = VerificationOptions.defaults()
    .withAdditionalVerifications(JMoleculesArchitectureRules.ensureHexagonal(VerificationDepth.STRICT));

ApplicationModules.of(ShopApplication.class).verify(options);
```

### 3.2 テストで構造を固定する

最初に足すべきテストは、1ファイルだけのモジュール構造テストです。これがないと、他のルールは誰も読まないドキュメントになります。

```java
class ModularityTests {

  static final ApplicationModules modules = ApplicationModules.of(ShopApplication.class);

  @Test
  void verifiesModuleStructure() {
    modules.verify();
  }

  @Test
  void writesDocumentation() {
    new Documenter(modules)
        .writeModulesAsPlantUml()
        .writeIndividualModulesAsPlantUml()
        .writeModuleCanvases();
  }
}
```

テストスコープに`spring-modulith-starter-test`を入れると、`spring-modulith-core`・`spring-modulith-test`・`spring-modulith-docs`がまとめて入ります。

### 3.3 起動時にも検証する（2.0+）

テストを素通りして出たパッケージが境界を破っているなら、運用で知るより起動時に知るほうがましです。クラスパスに`spring-modulith-runtime`があり、`spring.modulith.runtime.verification-enabled=true`なら、`RuntimeApplicationModuleVerifier`が起動時に構造を検証し、違反があればコンテキストを中断します。

```yaml
spring:
  modulith:
    runtime:
      verification-enabled: true
```

同じランタイムモジュールが`ApplicationModuleInitializer`ビーンをモジュール依存順に実行し、`ApplicationModules`ビーンを公開します。初期化処理の順番を`@Order`で手調整する必要がなくなります。

### 3.4 ドキュメントの自動生成 — C4・UML・Module Canvas

`Documenter`は三種類の成果物を、既定ではビルドディレクトリ内の`spring-modulith-docs`に書き出します。

- **コンポーネント図** — `writeModulesAsPlantUml()`は全モジュールの関係をC4スタイル（既定）で、`writeIndividualModulesAsPlantUml()`はモジュールごとの部分グラフをPlantUMLで出力します。従来のUMLスタイルにするなら`DiagramOptions.defaults().withStyle(DiagramStyle.UML)`。
- **Application Module Canvas** — `writeModuleCanvases()`は、公開Springコンポーネント、集約ルート、発行・購読イベント、設定プロパティをモジュールごとのAsciidoc表にします。設計レビューの資料にそのまま使えます。
- **統合ドキュメント** — `writeDocumentation()`または`writeAggregatingDocument()`が、すべての図とキャンバスをリンクした`all-docs.adoc`を作ります。

キャンバスに発行イベントを載せるには、イベント型にjMoleculesの`@DomainEvent`（または`DomainEvent`実装）が必要で、設定プロパティの説明は`spring-boot-configuration-processor`のメタデータから取ります。モジュールの説明は`package-info.java`のJavadocから取られます（2.0）。2.2では、生成されるPlantUMLの関係順が実行ごとに変わっていた問題（GH-1991）と、AOTビルドで初期化順の情報が失われる問題（GH-1864）が修正されました。

### 3.5 実行時の観測 — ActuatorとMicrometer

`spring-modulith-starter-insight`（runtimeスコープ）を入れると、Actuatorと観測サポートが一度に付きます。

- **`/actuator/modulith`** — モジュールごとの`basePackage`、`displayName`、`dependencies[].target`、`dependencies[].types`（`DEFAULT`、`USES_COMPONENT`、`EVENT_LISTENER`）をJSONで返します。運用中でも「このモジュールはイベントだけで依存しているのか、Bean注入で依存しているのか」が分かります。
- **観測スパン** — モジュール公開APIのBean呼び出しとイベントリスナー実行にMicrometerスパンが付き、`module.identifier`・`module.name`・`module.method`・`module.invocation-type`（`bean`または`event listener`）がタグになります。
- **メトリクス** — `module.events.published`（全イベント）と`module.events.published.$moduleIdentifier.$simpleEventTypeName`（個別イベント）のカウンタを登録します。個別イベントにドメインタグを足すには`ModulithEventMetricsCustomizer`をBean登録します。

2.1で観測サポートがAPI（`spring-modulith-observability-api`）とコア（`spring-modulith-observability-core`）に分かれ、2.2ではモジュールAPIで宣言されつつ公開されていない型に実装されたメソッドが観測から漏れる問題（GH-1712）や、ジェネリック型処理のバグ（GH-1748）が直りました。分散トレーシングの配線自体はSpring Boot 4.2のOpenTelemetryサポートに載せます。

### 3.6 手段ごとの役割

| 手段 | 実行タイミング | 失敗するとき | 主な設定・API |
|---|---|---|---|
| `ApplicationModules.verify()` | 単体・構造テスト | CI | `spring-modulith-starter-test` |
| 起動時検証 | デプロイ直後 | コンテキスト起動時 | `spring.modulith.runtime.verification-enabled=true` |
| `Documenter` | ドキュメントビルド | テスト（任意） | `spring-modulith-docs` |
| Actuator | 運用中 | なし（参照のみ） | `/actuator/modulith` |
| 観測スパン・メトリクス | 運用中 | なし | `spring-modulith-starter-insight` |

## 4. イベントでつなぐ — Event Publication Registryの実務と2.2の完了時点・`AbandonPolicy`

### 4.1 `@ApplicationModuleListener`とEPR

モジュール間の後続処理は`@ApplicationModuleListener`から始まります。このアノテーションは`@Async`＋`@TransactionalEventListener`＋`@Transactional(propagation = REQUIRES_NEW)`の組み合わせを短く書くためのものです。

```java
@Component
@RequiredArgsConstructor
class InventoryManagement {

  private final StockRepository stock;

  @ApplicationModuleListener
  void on(OrderCompleted event) {
    event.lines().forEach(line -> stock.decrease(line.sku(), line.quantity()));
  }
}
```

発行側は`ApplicationEventPublisher`にイベントを渡すだけです。

```java
@Service
@RequiredArgsConstructor
class OrderManagement {

  private final OrderRepository orders;
  private final ApplicationEventPublisher events;

  @Transactional
  public void complete(OrderId id) {
    var order = orders.findById(id).orElseThrow();
    order.complete();
    events.publishEvent(new OrderCompleted(order.getId(), order.lines()));
  }
}
```

EPRは発行時に、**そのイベントを受け取るトランザクションリスナーごとに**`event_publication`の行を元の業務トランザクション内でINSERTします。リスナーが3つなら行も3つです。リスナーが失敗すれば行が残って再送対象になり、成功すれば完了として記録されます。既定の検出対象は`@TransactionalEventListener`（AFTER_COMMIT）のメタアノテーションが付いたリスナーすべてで、`spring.modulith.events.registry-trigger-annotation`を指定すると、そのアノテーションが付いたリスナーだけをEPR対象に絞れます（2.1.2+、GH-1630）。たとえば`@ApplicationModuleListener`だけにすれば、キャッシュ更新やログだけを担う通常の`@TransactionalEventListener`は直列化の対象から外れます。

### 4.2 六つの発行ステータス

ライフサイクルは2.0で導入され、2.2で`ABANDONED`が加わりました。各行はステータスに加えて、**完了試行回数**（`completionAttempts`、`PROCESSING`へ移るときに加算）と**最終再送日時**（`lastResubmissionDate`）を記録します。

```mermaid
stateDiagram-v2
  state "PUBLISHED 発行を保存し待機" as PUBLISHED
  state "PROCESSING リスナー実行中" as PROCESSING
  state "COMPLETED 完了" as COMPLETED
  state "FAILED 失敗" as FAILED
  state "RESUBMITTED 再送待ち" as RESUBMITTED
  state "ABANDONED 再送を断念" as ABANDONED
  [*] --> PUBLISHED: 発行トランザクションがコミット
  PUBLISHED --> PROCESSING: リスナーが取得し completion_attempts を加算
  PROCESSING --> COMPLETED: リスナーのコミット直前、in-listener
  PROCESSING --> FAILED: リスナーが例外を送出
  PROCESSING --> FAILED: Staleness Monitor が検知
  PUBLISHED --> FAILED: Staleness Monitor が検知
  FAILED --> RESUBMITTED: FailedEventPublications.resubmit
  RESUBMITTED --> PROCESSING: 再実行
  FAILED --> ABANDONED: AbandonPolicy が ABANDON
  COMPLETED --> [*]: purge または archive
  ABANDONED --> [*]: purge
```

| ステータス | 意味 | 遷移 |
|---|---|---|
| `PUBLISHED` | 発行トランザクションがコミットし処理待ち | リスナー取得で`PROCESSING` |
| `PROCESSING` | リスナーが取得し実行中。試行回数を加算 | 成功で`COMPLETED`、例外で`FAILED` |
| `COMPLETED` | リスナー成功。完了日時を記録（削除モードでは行を削除） | 後にpurge |
| `FAILED` | リスナーの例外、またはStaleness Monitorが停滞行を失敗として記録 | 再送で`RESUBMITTED`、方針により`ABANDONED` |
| `RESUBMITTED` | 失敗行を再び待機列に戻した | 再実行で`PROCESSING` |
| `ABANDONED` | 再送しても無駄と方針が判断し恒久的に断念（2.2） | purgeのみ |

### 4.3 2.2の完了時点 — `in-listener`と`in-interceptor`

従来はリスナーのトランザクションがコミットした**後**に、別トランザクションで完了印を書いていました。その間にプロセスが落ちると、リスナーの処理は反映済みなのに発行行は未完了のまま残り、再送でリスナーが二重に走る隙間が生まれます。2.2は完了印をリスナートランザクションの`TransactionSynchronization`に移し、コミット直前に一緒に反映します（GH-1961）。

| 項目 | `in-listener`（2.2既定） | `in-interceptor`（2.1以前の動作） |
|---|---|---|
| 完了記録の時点 | リスナートランザクションのコミット直前 | リスナートランザクション終了後、別トランザクション |
| 原子性 | リスナーの変更と完了が一緒にコミット・ロールバック | リスナーのコミットと完了記録が分離 |
| 完了記録が失敗したとき | リスナーの処理までロールバック | リスナーの処理は残り、行は未完了のまま再実行へ |
| 非同期リスナー（`CompletableFuture`） | トランザクション内で完了を待ち、成功時のみ同期を登録。失敗したfutureはトランザクション失敗 | 待たない |
| トランザクションなし・読み取り専用 | インターセプタ方式にフォールバック | インターセプタ方式 |
| 設定 | `spring.modulith.events.completion: in-listener` | `spring.modulith.events.completion: in-interceptor` |

`in-listener`では**完了印の書き込みが失敗するとリスナーの処理もロールバック**されます。ほとんどは望ましい挙動ですが、完了記録がリスナートランザクションのロックや分離レベルに影響を受けるという意味でもあります。リスナーが同じイベント行を長くロックする構造なら、[トランザクション分離レベルとMVCCの実務](/ja/posts/transaction-isolation-mvcc-design/)と同じようにロック時間を点検してください。逆に「完了印の失敗でリスナーの業務を巻き戻したくない」という要件があれば`in-interceptor`に戻します。

### 4.4 `ABANDONED`と`AbandonPolicy`（2.2）

デシリアライズが永久にできないペイロードや、恒久的なエラーを返す下流システムなど、**再送しても直らない失敗**があります。2.2はそのような発行を`FAILED`と別の`ABANDONED`として扱い、再送やStaleness Monitorの対象から外します。

```java
public interface AbandonPolicy {
  Decision shouldAbandon(EventPublication publication);   // ABANDON, RETAIN, DEFAULT
}
```

- `AbandonPolicy`のBeanを複数登録すると`@Order`/`Ordered`の順に問い合わせ、最初に`ABANDON`か`RETAIN`を返した方針が勝ちます。
- すべてが`DEFAULT`か方針が未登録なら**フレームワーク既定**が使われます。`spring.modulith.events.resubmission.abandon-after-attempts`（既定`-1`）が試行回数の上限で、`-1`のときは既定の方針が無効になり2.1と同じ動作になります。
- 方針は**リスナーが例外を投げたその瞬間**の失敗にだけ適用されます。既に`FAILED`で保存された過去の行に遡って適用はしません。遡って適用したい場合は`FailedEventPublications.applyAbandonPolicy()`をコードから明示的に呼びます。
- `ABANDONED`行は`CompletedEventPublications`と対になる`AbandonedEventPublications`ビーンで参照・削除します。完了モード（`update`/`delete`/`archive`）は`ABANDONED`にも同じ方式で適用されます。

```java
@Component
class PoisonMessageAbandonPolicy implements AbandonPolicy {

  @Override
  public Decision shouldAbandon(EventPublication publication) {
    var attempts = publication.getCompletionAttempts();
    if (publication.getEventType().startsWith("com.acme.shop.order.") && attempts >= 5) {
      return Decision.ABANDON;
    }
    if (attempts >= 10) {
      return Decision.ABANDON;
    }
    return Decision.DEFAULT;
  }
}
```

リトライとDLQの切り分け基準は[KafkaコンシューマーのリトライとDLQの実務設計](/ja/posts/kafka-consumer-retry-dlq-design/)の考え方がほぼそのまま使えます。違いは、ブローカーのDLTの代わりにDBの一行を`ABANDONED`に変え、そのステータスで参照・アラートする点です。

### 4.5 Staleness Monitor

アプリが落ちたりリスナーが停止したりすると、`PUBLISHED`・`PROCESSING`・`RESUBMITTED`に取り残された行が生まれます。設定した時間を過ぎるとスケジュールタスクがその行を`FAILED`に変え、再送対象へ戻します。

```yaml
spring:
  modulith:
    events:
      staleness:
        check-interval: 1m      # 既定1分
        published: 10m
        processing: 5m
        resubmitted: 10m
```

- 三つの状態のタイムアウトは既定ですべて`Duration.ZERO`で、**すべて0ならモニタ自体が登録されません**。
- 2.2から**0のままのタイムアウトがあると起動に失敗**します。止めたい状態はプロパティ自体を省きます。
- 2.2で直った関連バグ：0のタイムアウトを即時期限切れと扱っていた問題（GH-1917）、再試行中の行を早すぎる段階でstaleにしていた問題（GH-1836）、JDBC・JPAリポジトリが再送の最小経過時間を無視していた問題（GH-1908）、完了済みの行を再送として奪い再び失敗にしていた問題（GH-1925）。
- 設定キーの綴り`check-intervall`（2.1.0）が2.2で`check-interval`に修正されました（GH-1757）。

### 4.6 再送と掃除

```java
@Component
@RequiredArgsConstructor
class EventMaintenance {

  private final FailedEventPublications failed;
  private final CompletedEventPublications completed;
  private final AbandonedEventPublications abandoned;

  // 失敗した行だけ、1分以上経過したものから100件ずつ
  @Scheduled(fixedDelayString = "PT1M")
  void resubmitFailed() {
    failed.resubmit(ResubmissionOptions.defaults()
        .withBatchSize(100)
        .withMinAge(Duration.ofMinutes(1)));
  }

  @Scheduled(cron = "0 30 4 * * *")
  void purge() {
    completed.deletePublicationsOlderThan(Duration.ofDays(7));
    abandoned.deletePublicationsOlderThan(Duration.ofDays(30));
  }
}
```

- `FailedEventPublications.resubmit(ResubmissionOptions)`は`FAILED`だけを、`IncompleteEventPublications`（2.2で非推奨）は未完了すべてを対象にします。2.2へ上げるなら前者に寄せるほうが安全です。
- `ResubmissionOptions`はバッチサイズ、最大同時実行数、最小経過時間、イベント型や試行回数によるフィルタを指定できます。再送は行を`RESUBMITTED`に変え、最終再送日時を更新します。
- `spring.modulith.events.republish-outstanding-events-on-restart`（既定`false`）は起動時に未完了行を再発行しますが、複数インスタンスが動いていると他インスタンスが処理中の行を奪う恐れがあり、公式ドキュメントも多インスタンス構成では勧めていません。再送は一つのバッチノードで回すか、[分散スケジューラの実務設計](/ja/posts/distributed-scheduler-design/)のようにロックで包みます。

### 4.7 保存先 — JDBCとJPA

| 項目 | `spring-modulith-starter-jdbc` | `spring-modulith-starter-jpa` |
|---|---|---|
| 仕組み | JPAプロバイダを通さずJDBCで書き込む | JPAエンティティで永続化する |
| PostgreSQLスキーマ | ドキュメントの`TEXT`・`TIMESTAMPTZ`スキーマと一致 | HibernateがDDLを作ると`serialized_event`が`varchar(255)`になる事例（GH-1057） |
| スキーマ生成 | `spring.modulith.events.jdbc.schema-initialization.enabled`（2.1から既定`true`） | `spring.jpa.hibernate.ddl-auto`に依存 |
| 推奨 | **JPAアプリでも推奨** | 1トランザクションにイベントが多くJPAバッチが効く場合 |
| その他 | `use-legacy-structure`（既定`false`）で2.0以前の列構成を選べる | JPAマッピングの整合性問題で非推奨化が検討されている（GH-1543） |

メンテナーは複数のイシューで「JPA構成でもJDBC実装を使うように」と答えています。イベント発行の管理にJPAがもたらす利点は大きくなく、スキーマをHibernateに作らせるとベンダー固有の`TEXT`型を表現できません。JPAアプリであってもEPRはJDBCにしてスキーマはFlywayに任せる構成が最も予測しやすいでしょう。

```sql
-- 2.2の現行スキーマ（PostgreSQL）
CREATE TABLE IF NOT EXISTS event_publication
(
  id                     UUID NOT NULL,
  listener_id            TEXT NOT NULL,
  event_type             TEXT NOT NULL,
  serialized_event       TEXT NOT NULL,
  publication_date       TIMESTAMP WITH TIME ZONE NOT NULL,
  completion_date        TIMESTAMP WITH TIME ZONE,
  status                 TEXT,
  completion_attempts    INT,
  last_resubmission_date TIMESTAMP WITH TIME ZONE,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS event_publication_serialized_event_hash_idx
  ON event_publication USING hash(serialized_event);
CREATE INDEX IF NOT EXISTS event_publication_by_completion_date_idx
  ON event_publication (completion_date);
```

`spring.modulith.events.jdbc.schema-initialization.enabled=false`にしてこのDDLをFlywayマイグレーションに置きます。`archive`モードなら`event_publication_archive`も同じ方法で管理します。無停止デプロイで`CREATE INDEX`をどう付けるかは[無停止スキーママイグレーションの実務](/ja/posts/zero-downtime-schema-migration/)を参照してください。

### 4.8 完了モードの三種類

| `completion-mode` | 完了時の処理 | `CompletedEventPublications` | 運用 |
|---|---|---|---|
| `update`（既定） | `completion_date`とステータスを記録 | 参照可能 | 完了行がたまり続けるのでpurgeが必須 |
| `delete` | 行を削除 | 参照不可 | 掃除の負担なし、履歴は失う |
| `archive` | `event_publication_archive`へ複製して元を削除 | 参照可能 | 履歴とテーブルサイズを両立 |

`ABANDONED`も同じ完了モードに従うため、`delete`なら断念した行も消えます。監査目的なら`archive`から始めるのが無難です。

### 4.9 2.2の実務向け設定例

```yaml
spring:
  modulith:
    events:
      completion: in-listener            # 2.2の既定値
      completion-mode: archive
      registry-trigger-annotation: org.springframework.modulith.events.ApplicationModuleListener
      resubmission:
        abandon-after-attempts: 10
      staleness:
        check-interval: 1m
        processing: 5m
        published: 10m
        resubmitted: 10m
      jdbc:
        schema-initialization:
          enabled: false                 # スキーマはFlywayが所有
    runtime:
      verification-enabled: true
      flyway-enabled: true
```

### 4.10 EPRはat-least-onceである

EPRが保証するのは**少なくとも一度**の配送です。`in-listener`で隙間は縮まりましたが、再送やプロセスのクラッシュ、`in-interceptor`へのフォールバックでは同じイベントが再実行され得ます。リスナーは冪等である必要があります。

- 業務テーブルに`UNIQUE (aggregate_id, event_id)`のようなインボックスキーを置き、重複は無視する。
- キーなしで増減するロジックなら、イベントIDを条件にした条件付きUPDATEを使う。
- リスナーが外部APIを呼ぶなら、そのリクエストにも冪等キーを添える。

この組み合わせは[Transactional Outboxパターンの実務設計](/ja/posts/transactional-outbox-pattern/)のインボックス節と、[Spring `@Transactional`の落とし穴](/ja/posts/spring-transactional-pitfalls/)のロールバック・プロキシの注意点を並べて読むと全体像がつかめます。

## 5. モジュール別Flywayマイグレーションとイベント外部化・Outbox

### 5.1 モジュールが自分のテーブルのマイグレーションを所有する（2.0+）

モジュールごとにスキーマを持つと、「テーブルは`order`モジュールが作る」という所有権が生まれます。`spring.modulith.runtime.flyway-enabled=true`を有効にすると、Spring ModulithがFlywayの設定を調整します。

| 場所 | 扱い |
|---|---|
| `classpath:db/migration`（既定の場所） | ルートフォルダが`db/migration/__root`に変わり、既定の履歴表（`flyway_schema_history`）を使う |
| `classpath:db/migration/$moduleIdentifier` | 履歴表`flyway_schema_history_$moduleIdentifier`、baseline version 0、baseline-on-migrate |
| ワイルドカードで終わるlocation | カスタマイズされない |
| モジュールの依存順 | 依存先モジュールのマイグレーションが先に実行される |
| テスト | ルートのマイグレーションと、そのテストに含まれるモジュールの分だけ実行 |

バージョン番号は事実上**モジュール単位**になります。`order`の`V1__create_orders.sql`と`inventory`の`V1__create_stock.sql`は衝突しません。代わりに、全体の順序を前提にした番号（例：「リリース7回目」）は使いません。

```text
src/main/resources/db/migration
├─ __root
│  └─ V1__extensions.sql            ← 全環境共通（拡張・共通スキーマ）
├─ order
│  ├─ V1__orders.sql
│  └─ V2__orders_add_currency.sql
├─ inventory
│  └─ V1__stock.sql
└─ payment
   └─ V1__payments.sql
```

実行対象をさらに絞りたい場合は`org.springframework.modulith.runtime.flyway.MigrationFilter`のBeanを登録します。2.1でマイグレーションファイルを持たないモジュールに対するFlyway実行を省く最適化が入り（GH-1684）、2.2ではテストで`__root`のマイグレーションが実行されなかった不具合（GH-1750）が修正されました。

注意点が一つ。モジュール別Flywayは**実行順序**を依存グラフに合わせますが、運用中のDDLのロックリスクまでは消してくれません。`ALTER TABLE`は依然として[無停止スキーママイグレーションの実務](/ja/posts/zero-downtime-schema-migration/)のexpand-contractで扱います。モジュール間の外部キーを張らずID参照にするのも、このタイミングで決める設計です。

### 5.2 イベント外部化の三ステップ

他モジュールではなく**外部システム**へ送るイベントは`@Externalized`で選びます。動作は三つのステップです。

1. **選択** — 既定では、Spring Bootの自動設定パッケージ内にあり`@Externalized`（Spring ModulithまたはjMolecules）が付いたイベント型です。プログラム方式の`EventExternalizationConfiguration.externalizing().select(...)`で型やパッケージ基準の選択もできます。
2. **マッピング（任意）** — 元のイベントを外部向けペイロードに置き換えたり、ヘッダーを足したりします。KafkaとAMQPはヘッダー追加に対応します。
3. **ルーティング** — `@Externalized("customer-created::#{#this.getLastname()}")`のように`$target::$key`形式を使い、どちらもSpELです。指定しなければアプリケーション基準の相対型名（`sample.SampleEvent`）が対象になります。

```java
@Externalized("shop.orders.order-completed::#{#this.orderId()}")
public record OrderCompleted(OrderId orderId, List<OrderLine> lines, Instant completedAt) {}
```

複数スレッドが同時にブローカーへ送ると、後から出たイベントが先のものを追い越すことがあります。順序が大事なら`spring.modulith.events.externalization.serialize-externalization=true`（2.0+）で一度に一つだけ送ります。

### 5.3 既定の外部化とOutboxモード

Spring Modulithの標準の外部化は、**非同期の`@ApplicationModuleListener`一つ**がブローカーへ送る構造です。単純ですが、公式ドキュメント自身が「実際のOutbox実装に期待される重要な機能が欠けている」と記しています。2.1から`spring.modulith.events.externalization.mode=outbox`でNamastack OutboxやJobRunrに委譲できます。

| 項目 | `module-listener`（既定） | Namastack Outbox | JobRunr Outbox |
|---|---|---|---|
| 有効化 | 既定 | `spring-modulith-starter-namastack`＋`mode=outbox` | `spring-modulith-starter-jobrunr`＋`mode=outbox` |
| 保存 | EPRテーブル（`event_publication`） | 独自のoutbox保存先（リレーショナルDB） | JobRunrストレージ（既定はSQL） |
| 順序保証 | `serialize-externalization=true`のみ | キー単位の順序 | ジョブスケジューラのキュー |
| 再試行 | EPRの再送API | Outboxポーラーの再試行 | JobRunrの再試行 |
| トランザクション参加 | EPRが同じトランザクションに記録 | 業務トランザクションにoutbox行を記録 | DataSourceプロキシでSpringトランザクションに参加（GH-1655） |
| 同梱バージョン | 内蔵 | Namastack Outbox `1.10.1` | JobRunr `9.0.4` |
| 制約 | 細かい順序・バックオフ方針なし | リレーショナルDBのみ | JobRunrストレージの運用が必要 |

`mode=outbox`でも、選択（`@Externalized`）と外部向けマッピングはEPRがそのまま担当し、実際の配送だけをOutboxに移します。外部化が終わると`EventExternalized`イベントが発行されるので（2.1、GH-1642）、集計やログを付けられます。RabbitMQへ送るならoutboxモードではpublisher confirmが必須（2.1、GH-1727）で、配送はブロッキングで動きます（GH-1687）。

### 5.4 外部化経路の選択

```mermaid
flowchart TB
  E["@Externalized なドメインイベントを発行"] --> M{"externalization.mode"}
  M -->|"module-listener 既定"| ML["@ApplicationModuleListener が<br/>コミット後にブローカーへ送信"]
  M -->|"outbox 2.1+"| OX["Namastack Outbox<br/>または JobRunr 9"]
  OX --> OT["同じトランザクションに outbox 行を保存<br/>業務コミットと一緒に確定"]
  OT --> OD["ポーラーが非同期に配送<br/>キー順序の維持と再試行"]
  ML --> B["Kafka・AMQP ブローカー"]
  OD --> B
  ML -.->|"失敗時は EPR が再送"| RS["FailedEventPublications"]
  OD -.->|"再試行を使い切る"| DL["失敗記録とアラート"]
```

### 5.5 2.2で直った外部化のバグ

外部化を本番で使っているなら、アップグレードだけで直る修正がいくつかあります。

- ルーティングSpELをマッピング後のペイロードではなく**元のイベント**に対して評価するよう修正（GH-1896）。5.2の例のように元のイベント基準で式を書きます。
- Namastack Outboxにマッピング値ではなく元のドメインイベントを保存（GH-1895）、Namastackのルーティングキー解決の不具合を修正（GH-1861）。
- `ApplicationListener.forPayload(...)`で作ったリスナーと組み合わせたときの`ClassCastException`（GH-1783）。
- クラスパスにJackson 2があるときのRabbit設定の競合（GH-1776）。
- `registry-trigger-annotation`で除外したリスナーでも非直列化イベントが落ちていた問題（GH-1903）。
- MongoDBストレージのarchive完了モード（GH-1412）とStaleness Monitorの`FAILED`記録（GH-1855）。

## 6. テスト戦略・運用・障害対応・チェックリスト12項目

### 6.1 `@ApplicationModuleTest`でモジュール単位にブートストラップ

`@ApplicationModuleTest`は`@SpringBootTest`と同じように全レイヤーを起こしつつ、**テストが属するモジュールとその依存だけ**を起動します。

- `STANDALONE`（既定） — 現在のモジュールのみ
- `DIRECT_DEPENDENCIES` — 直接依存のモジュールまで
- `ALL_DEPENDENCIES` — 依存ツリー全体

他モジュールのBean（求心依存）があると起動に失敗しますが、モジュールを広げるより`@MockitoBean`で切り離すほうがよいでしょう。Bean注入の依存が多いこと自体が、イベントに置き換えるべき結合の合図です。

2.1からはBootのスライステストとも組み合わさります。`@ModuleSlicing`を`@DataJpaTest`などに付けると、横（レイヤー）と縦（モジュール）を同時に切れます。

```java
@ModuleSlicing
@DataJpaTest
class OrderRepositoryTests {
  @Autowired OrderRepository orders;
  // …
}
```

なおBoot 4ではテストアノテーションのパッケージが移っています（`org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest`）。Boot 4.2で`@Nested`クラス上の`@ApplicationModuleTest`が正しく解決されなかった問題も2.2 RCで修正されました（GH-1890）。

### 6.2 `Scenario` APIと`notToArrive()`

`Scenario`は「刺激 → 期待結果」を一本の流れで書くAPIです。`publish()`か`stimulate()`で始め、`andWaitForEventOfType(...)`、`matching(...)`、`toArriveAndVerify(...)`で締めます。刺激は新しいトランザクションのコールバック内で実行されるため`@Transactional`テストのロールバックに巻き込まれません。DBの変更は`andCleanup(...)`などで自分で片付けます。

```java
@ApplicationModuleTest
class InventoryIntegrationTests {

  @Test
  void completedOrderDecreasesStock(Scenario scenario) {
    scenario.publish(new OrderCompleted(orderId, List.of(new OrderLine("SKU-1", 2))))
        .andWaitForEventOfType(StockDecreased.class)
        .matching(event -> event.sku().equals("SKU-1"))
        .toArriveAndVerify(event -> assertThat(event.remaining()).isEqualTo(8));
  }

  @Test
  void cancelledOrderDoesNotDecreaseStock(Scenario scenario) {
    scenario.publish(new OrderCancelled(orderId))
        .andWaitAtMost(Duration.ofSeconds(1))
        .forEventOfType(StockDecreased.class)
        .notToArrive();
  }
}
```

`notToArrive()`は2.2の新機能です（GH-1357）。イベントが来ないことは待って初めて示せるので、**設定した待ち時間を丸ごと使い切ってから成功**します。既定の待ち時間のままだとテストが遅くなるので`andWaitAtMost`で短くします。刺激の戻り値も検証するなら`notToArriveAndVerify(result -> ...)`です。

`PublishedEvents`・`AssertablePublishedEvents`をパラメータで受け取り、`ofType(...).matching(...)`で検証することもできます。2.1から両APIとも**全スレッドで発行されたイベント**を既定で見ます（`spring.modulith.test.thread-bound-published-events=false`）。非同期リスナーが出したイベントも拾われるため、正確な件数をアサートしていたテストは一度見直してください。

### 6.3 変更検知によるテスト実行

`spring-modulith-junit`をテストスコープに入れると、JUnit拡張が**変更されたモジュールとそれに依存するモジュールのテストだけ**を実行します。

- 検知方式：`spring.modulith.test.file-modification-detector`に`uncommitted-changes`、`reference-commit`、`default`（既定：未コミット＋追跡ブランチに未プッシュの変更）、または`FileModificationDetector`実装のクラス名。
- CIでは`spring.modulith.test.reference-commit`に最後の成功ビルドのコミットを設定します。
- 変更が一切ないときの挙動は`spring.modulith.test.on-no-changes`（既定`execute-all`、`skip-all`でスキップ）。
- IDEからの実行、ビルドファイルの変更、クラスパスリソースの変更、変更なしの場合は最適化を止めます。
- 2.2でgitサブモジュールの作業ツリーでの検知失敗（GH-1849）と、JUnit並列クラス実行時の`ConcurrentModificationException`（GH-1789）が直りました。

テストが遅くなる原因をコンテキストキャッシュやコンテナの寿命から見直す一般的な戦略は[Spring Bootテストの実務戦略](/ja/posts/spring-boot-testing-strategy/)にまとめてあります。

### 6.4 `Moments`と時間イベント

`spring-modulith-moments`を入れると、`SecondHasPassed`から`YearHasPassed`までの期間経過イベントをリスナーで受け取れます。

- `spring.modulith.moments.granularity` — `seconds`、`minutes`、`hours`（既定）、`days`。細かい値を選ぶと上位単位のイベントも一緒に発行されます（2.2で秒・時を追加、GH-1688）。
- `enable-time-machine=true`にすると`Moments`ビーンが`TimeMachine`になり、テストで時刻を進めて途中のイベントをまとめて発行できます。
- `locale`（週の境界計算）、`zone-id`（既定UTC）、`quarter-start-month`で境界を調整します。
- **2.2からテストではスケジューリングが自動で止まります**（GH-1995）。本番の周期に関係なくテストが決定的になります。本番のスケジューラに依存していたテストは`TimeMachine`へ移します。
- 2.2では`WeekHasPassed`がロケールの週の開始曜日を無視していた問題（GH-2017）と、時間移動イベントの発行順（GH-1976）が修正されました。

### 6.5 運用 — ステータスがそのままダッシュボードになる

EPRを有効にしたら、`event_publication`テーブルが運用ダッシュボードです。

```sql
-- ステータス別の滞留
SELECT status, count(*) AS rows, min(publication_date) AS oldest
FROM event_publication
GROUP BY status
ORDER BY rows DESC;

-- 再送待ち・再送中の失敗行
SELECT id, event_type, listener_id, completion_attempts,
       publication_date, last_resubmission_date
FROM event_publication
WHERE status IN ('FAILED', 'RESUBMITTED')
ORDER BY publication_date
LIMIT 50;
```

アラートの基準はチームごとに違いますが、経験上まず見るのは次の三つです。

- `status = 'FAILED'`の行がN分以上減らない → 再送バッチが動いているか、リスナーが失敗し続けていないか
- `status = 'PROCESSING'`の行が`staleness.processing`より古い → Staleness Monitorの有効化とリスナーの遅延
- `event_publication`の総行数が線形に増える → purgeが動いていない、または`archive`・`delete`への切替を検討

Actuatorの`/actuator/modulith`でモジュール依存グラフをJSONとして取り出してドキュメントやアラートと突き合わせられ、`module.events.published`でモジュール別のイベント発行量の推移も見られます。

### 6.6 症状別の対応

| 症状 | よくある原因 | 対応 |
|---|---|---|
| 起動失敗：staleness設定 | 2.2は0のタイムアウトを拒否 | 0の項目を削除し、必要な状態だけ正の値に |
| 再送しても失敗し続ける | 直列化不能なペイロード・恒久エラー | `AbandonPolicy`で`ABANDONED`にし、ログとアラートを接続 |
| 同じイベントが二度走る | at-least-once、`in-interceptor`フォールバック、クラッシュ | リスナーを冪等化（インボックスキー・条件付きUPDATE） |
| `serialized_event`の長さ超過 | JPAが作った`varchar(255)`スキーマ | JDBCスターター＋Flyway所有のスキーマ（GH-1057） |
| 完了行が無限に増える | `update`モード＋purgeなし | purgeバッチ、または`archive`・`delete` |
| コミットしたのにリスナーが動かない | `registry-trigger-annotation`の誤設定、トランザクション外での発行 | 検出対象のアノテーション確認、発行をトランザクション内へ |
| 外部ブローカーだけ失敗する | 既定外部化の再試行の限界 | `mode=outbox`＋Namastack・JobRunr、失敗行の監視 |
| 運用中に境界違反が見つかった | テストのみで起動時検証なし | `verification-enabled=true`を有効化 |

### 6.7 チェックリスト12項目

1. モジュールはトップレベルパッケージで切り、APIと`internal`を分けたか
2. `allowedDependencies`をモジュールごとに明記したか（`:: *`と`:: **`の違いを確認）
3. 構造テスト（`ApplicationModules.verify()`）がCIで回っているか
4. 本番プロファイルで`spring.modulith.runtime.verification-enabled=true`を有効にしたか
5. `Documenter`の成果物（図・キャンバス）を設計ドキュメントに紐づけたか
6. EPRはJDBCスターターで持ち、スキーマはFlywayが所有しているか
7. `completion`（2.2の既定は`in-listener`）と`completion-mode`を意識して選んだか
8. `staleness`のタイムアウトを正の値にし、アラートを付けたか
9. `AbandonPolicy`または`abandon-after-attempts`で恒久失敗を切り分けたか
10. 再送バッチを単一インスタンスまたは分散ロックで守っているか
11. すべてのリスナーが冪等か
12. イベントを外部へ送る場合、`module-listener`で足りるかOutboxモードが必要か決めたか

### 6.8 あわせて読みたい

- [Transactional Outboxパターンの実務設計](/ja/posts/transactional-outbox-pattern/) — SKIP LOCKEDポーリング・outboxテーブル・CDCとEPRの違い
- [Spring Bootテストの実務戦略](/ja/posts/spring-boot-testing-strategy/) — コンテキストキャッシュ・Testcontainers・`@MockitoBean`
- [Spring `@Transactional`の落とし穴](/ja/posts/spring-transactional-pitfalls/) — プロキシ・ロールバック・`REQUIRES_NEW`の境界
- [分散スケジューラの実務設計](/ja/posts/distributed-scheduler-design/) — 再送・purgeバッチを一つのインスタンスに束ねる方法
- [無停止スキーママイグレーションの実務](/ja/posts/zero-downtime-schema-migration/) — モジュール別Flywayの上にexpand-contractを載せる
- [KafkaコンシューマーのリトライとDLQの実務設計](/ja/posts/kafka-consumer-retry-dlq-design/) — `ABANDONED`とDLTの役割の比較
