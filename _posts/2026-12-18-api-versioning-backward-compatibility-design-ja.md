---
layout: post
title: "REST APIバージョニングと後方互換性の実務設計：URI・ヘッダ戦略、RFC 9745 Deprecation、Spring Boot 4まで"
summary: "REST APIバージョニングと後方互換性の実務設計。破壊的変更の判定、Expand-Contract、URI・ヘッダ・クエリ・メディアタイプの4戦略、Spring Framework 7のネイティブ対応、RFC 9745 DeprecationとRFC 8594 Sunsetの運用まで。"
image: /img/og/api-versioning-backward-compatibility-design-ja.png
image_alt: "REST APIバージョニングと後方互換性の実務設計：URI・ヘッダ戦略、RFC 9745 Deprecation、Spring Boot 4まで"
category: 開発
lang: ja
ref: api-versioning-backward-compatibility-design
permalink: /ja/posts/api-versioning-backward-compatibility-design/
---

<dl class="facts">
  <div><dt>Deprecation RFC</dt><dd>9745</dd></div>
  <div><dt>Sunset RFC</dt><dd>8594</dd></div>
  <div><dt>Spring Framework</dt><dd>7.0</dd></div>
  <div><dt>未対応バージョン</dt><dd>400</dd></div>
</dl>

## 「v1のレスポンスでフィールド名を1つ変えただけでアプリが落ちた」

金曜の夜のデプロイでした。`GET /api/orders/{id}` のレスポンスで `totalAmount` を `amount` に短縮し、`status` の値を `PAID` から小文字の `paid` に変え、`POST /api/orders` には通貨を表す必須フィールド `currency` を新しく足しました。同じ日に一緒にデプロイしたWebフロントエンドには何の問題もありませんでした。

週末のあいだに、3か所で障害が起きました。

- **モバイルアプリ 1.4.2** — アプリストアの審査とユーザーの更新には2週間かかるので、すでに配信済みのビルドがそのままでした。`totalAmount` がないため、注文履歴画面の合計が0円と表示されました。
- **パートナー企業の精算バッチ** — 毎晩 `status == "PAID"` で絞っていた一覧が空になりました。サーバーは200を返し、クライアントだけが静かに壊れました。
- **社内の別チームのクライアント** — `currency` を送っていないため、注文作成が400で弾かれ始めました。

どれも「サーバーのバグ」ではなく **契約を壊す変更**でした。そして原因は1つに集約されます。レスポンススキーマを変えるのは簡単なのに、その変更が **すでに外に出ているコード** にどう影響するか確かめる手順と、変更を伝える手段（バージョンと廃止情報）がなかったのです。

この記事ではその地点を整理します。① 何が壊れる変更で何が安全な変更か（そしてOpenAPI diffでは捕まえられないもの）、② URI・ヘッダ・クエリ・メディアタイプという4つのバージョニング戦略の実際のトレードオフ、③ Spring Framework 7 / Spring Boot 4に入ったネイティブのAPIバージョニング、④ RFC 9745 `Deprecation`・RFC 8594 `Sunset` ヘッダでバージョンを終わらせるライフサイクルまでです。レスポンスキャッシュとの関係は [HTTPキャッシュとCDNの実務設計](/ja/posts/http-caching-cdn-design/)、エラー応答の形式は [Spring Bootの例外処理とRFC 9457 Problem Details](/ja/posts/spring-boot-error-handling-problem-details/) につながります。

## 1. 後方互換性の基準 — 何が壊れる変更か

### 1.1 後方互換性とは「加算的な変更」であること

後方互換性の定義は単純です。**新しいサーバーが既存クライアントのリクエストをそのまま受け取り、既存クライアントが期待するレスポンスをそのまま返す。** ここで大事なのは、「既存クライアントが何を期待するか」はスキーマではなく **クライアントのコード** にあるという点です。

GitHub REST APIのドキュメントは、この境界をbreaking changeとadditive changeに分けて明記しています。breakingには、操作の削除、パラメータやレスポンスフィールドの削除・改名、新しい必須パラメータの追加、任意パラメータを必須に変更、型の変更、enum値の削除、既存パラメータへの新しい検証ルール追加、認証・認可要件の変更が入ります。反対に、操作の追加、任意パラメータの追加、任意リクエストヘッダの追加、レスポンスフィールドやヘッダの追加、enum値の追加は、すべての対応バージョンに共通で入るadditive変更です。

クライアント側でこれに耐える姿勢が **Tolerant Reader**（寛容な読み手）です。自分のフィールドだけ読み、知らないフィールドは無視し、知らないenum値が来ても落ちずに既定の分岐で処理します。サーバーの **加算的な変更** とクライアントの **寛容な読み方** がかみ合って初めて、バージョンを減らせます。同じ理由で、gRPCがフィールド番号と `reserved` で互換性ルールを強制していることと比べると面白いです — [gRPCの実務設計](/ja/posts/grpc-production-design/) でまとめたとおり、Protobufはスキーマで互換性をコンパイル時に捕まえますが、JSONベースのREST APIにはそうした強制装置がなく、人と自動化が代わりに見る必要があります。

### 1.2 壊れる変更と安全な変更

実務で判断が分かれる変更を表にするとこうなります。

| 変更 | 判定 | 理由 |
|---|---|---|
| リクエストに任意フィールドを追加 | 安全 | 送らないクライアントは既定値でそのまま動く |
| レスポンスにフィールドを追加 | 条件付きで安全 | クライアントが未知のフィールドを無視する必要がある |
| 新しいエンドポイントを追加 | 安全 | 既存のパスと動作に影響しない |
| enumの入力値を追加 | 安全 | 既存の値の意味は変わらない |
| enumの出力値を追加 | 条件付き | 未知の値を処理できないクライアントは壊れる |
| 必須リクエストフィールドを追加 | 壊れる | 以前に通っていたリクエストが400になる |
| フィールドの削除・改名・型変更 | 壊れる | デシリアライズ失敗、または値の意味が変わる |
| メソッド・パス・ステータスコードの変更 | 壊れる | ルーティングや分岐がずれる |
| 検証の厳格化（範囲縮小・パターン） | 壊れる | 以前は有効だったリクエストが拒否される |
| レスポンス構造の入れ子変更 | 壊れる | 下のパスが解決できなくなる |
| 認証・権限要件の強化 | 壊れる | 以前は通っていた呼び出しが401・403になる |

### 1.3 「条件付き」が本当に条件付きである理由

表で条件付きとした項目は、サーバー側だけでは判定できません。クライアントの実装を知る必要があります。

**レスポンスの新フィールドとJackson 3。** Spring Boot 4はJackson 3を既定で使い、Jackson 3では `FAIL_ON_UNKNOWN_PROPERTIES` が既定で無効なので、知らないレスポンスフィールドは無視されます。そのため、両側がBoot 4なら新フィールドの追加はおおむね安全です。ただしBoot 4の `spring.jackson.use-jackson2-defaults=true` でこの機能が再び有効になる問題があり（spring-boot #49951）、4.0.5以降で修正されました。ほかのスタックは既定値がまちまちです — 多くの動的言語クライアントは未知のフィールドを無視しますが、厳格なスキーマ検証（例：「追加フィールド禁止」モード）を有効にしたクライアントは、その瞬間から400や例外を出します。

**enumの出力値の追加。** 入力enumに値を足すのは安全ですが、出力enumに新しい値を足すのは、その値を知っているクライアントに限って安全です。`switch (status) { case PAID -> ...; case ... }` に既定の分岐がなければ、その値が出た瞬間にエラーです。

**数値とnullの罠。** 32ビット整数だった `id` を64ビットのJSON numberに変えると、JavaScriptクライアントでは `2^53 - 1` を超える値が静かに丸められます。以前は常に値があったフィールドを、これからときどき `null` で送ったり省略したりすると、nullチェックを書いていなかったクライアントが落ちます。フィールドの型を文字列 `"1000"` から数値 `1000` に変えるのも壊れる変更です。

**スキーマの外の動作変更。** OpenAPI diffツールはスキーマの変化を捕まえますが、**並び順の変更、既定のページサイズ、丸め規則、タイムゾーン（UTC→KST）、エラーコード文字列、冪等性の意味** の変更は捕まえません。こうした変更はドキュメントとリリースノート、契約テストが唯一の防御線です。[API冪等性キーの実務設計](/ja/posts/idempotency-key-design/) で扱ったリトライの意味が変わることもここに入ります。

### 1.4 Expand-Contract — 互換性を保ちながら変える4段階

壊れる変更を「一度に」できないなら、変更を複数のデプロイに分けて、**しばらく2つの形を共存** させます。[ゼロダウンタイムのスキーママイグレーション](/ja/posts/zero-downtime-schema-migration/) でカラム名を変えるときに使うExpand-Contractと同じパターンです。

```mermaid
flowchart TD
  S1["1. Expand — 新フィールド・新エンドポイントを追加<br/>既存の応答はそのまま"] --> S2["2. Dual Write — 読み書きとも<br/>2つの形を一緒に記録"]
  S2 --> S3["3. Migrate — クライアントを移行<br/>旧バージョンの呼び出しが0であることを確認"]
  S3 --> S4["4. Contract — 旧フィールド・エンドポイントを削除<br/>Deprecationの猶予期間の後"]
```

1. **Expand** — 新しいフィールド `amount` を足し、既存の `totalAmount` も返し続けます。リクエストに新しいフィールドが来れば受け取り、なくても動くようにします。
2. **Dual Write** — 新しい書き込み経路が来たら両方を記録するか、片方から導出して2つの値が同じ意味を保つようにします。バックフィルが必要なら、バッチか読み取り時の変換で埋めます。
3. **Migrate** — クライアントを新しいフィールドへ移します。サーバーが両方の形を出しているので、クライアントのデプロイ順は自由になります。呼び出し量の指標で、旧バージョンの利用がほぼ0になったか確認します。
4. **Contract** — 十分な猶予期間の後に旧フィールドを削除します。このときようやくbreaking変更が完成しますが、残っているクライアントがいないので誰も壊れません。

**自動検証の2つ。** 1つ目は、CIでOpenAPIスペック2つを比べてbreaking変更を示すことです。ブログの [オンラインOpenAPI Diffツール](/ja/online/openapi-diff/) にスペックを2つ貼り付けると、エンドポイントごとにbreakingか安全な変更かを示してくれるので、PRの段階で「この変更はv1を壊す」を機械的にふるい落とせます。2つ目は、消費者主導の契約テスト（Consumer-Driven Contract Test、例：Pact）で、クライアントが実際に期待するフィールドとステータスコードを契約として固定することです。[Spring Bootテストの実務戦略](/ja/posts/spring-boot-testing-strategy/) で見たとおり、こうしたテストはコンテキストを共有して軽く組むのが肝心です。

## 2. 4つのバージョニング戦略

APIバージョニングに「最善の方法」はありません。Springチームも機能を紹介するときに、「Roy Fieldingはバージョニングを勧めない」という立場まで一緒に触れています。結局のところ、**バージョンをどこに載せ、それがキャッシュ・ルーティング・ログ・開発者体験にどんなコストを残すか** で選ぶ問題です。

### 2.1 URIパス — `/api/v1/orders`

最もよくある方式です。バージョンがURLの一部なので、ブラウザのアドレスバー、ログ、CDNのキャッシュキー、APIゲートウェイのルーティング規則がどれも自然にバージョンごとに分かれます。`/api/v1/*` を旧サービスへ、`/api/v2/*` を新サービスへ送るゲートウェイルーティングも自然です（[Kubernetes Gateway APIの実務設計](/ja/posts/kubernetes-gateway-api-design/) のパスマッチングがその例です）。

- 長所：分かりやすく、テストやデバッグが簡単で、キャッシュ・ルーティング・監視が無料でバージョンを区別してくれます。
- 短所：「URIはリソースの不変な識別子」というRESTの原則に反し、パスがバージョンごとに重複し、バージョンが増えるたびにドキュメントの構造が増えます。バージョンをパスに入れると、同じリソースが別々のURIを持つことになり、リンク・ブックマーク・権限規則もバージョンごとに管理する必要があります。

### 2.2 リクエストヘッダ — `API-Version: 1.0`

URIをきれいに保ち、バージョンをヘッダに分けます。Spring Framework 7のドキュメントの既定の例も `API-Version` ヘッダです。ゲートウェイやサービスメッシュから一括で注入しやすい方式です。

- 長所：パスはリソースだけを指し、同じエンドポイントにバージョン別のハンドラを並べられます。
- 短所：ブラウザのアドレスバーやcurlで気軽に試すのは面倒です。**キャッシュでは最も危険です。** 同じURLにバージョンごとに違う応答が生まれるので、`Vary: API-Version` を必ず付け、CDNやプロキシがそのヘッダをキャッシュキーに含めるよう設定する必要があります。忘れると、v2クライアントがv1のキャッシュを受け取ります（[HTTPキャッシュとCDNの実務設計](/ja/posts/http-caching-cdn-design/) の `Vary` の節）。ブラウザではカスタムのリクエストヘッダがCORSプリフライトを起こすため、`Access-Control-Allow-Headers` に `API-Version` を入れる必要があります。

### 2.3 クエリパラメータ — `?version=1.0`

アドレスにそのまま見えるので、試すのも共有するのも一番簡単です。人が直接呼ぶ管理APIや社内ツールに向いています。

- 長所：ブラウザやcurlですぐ試せて、ログにもバージョンがそのまま残ります。
- 短所：キャッシュキーがクエリ文字列を含むので、バージョンごとにキャッシュが分かれ、無関係なパラメータと混ざります。任意パラメータなので「送らないときは何バージョンか」が曖昧になり、ルーティング規則が手前の機器設定とコードに散らばります。

### 2.4 メディアタイプパラメータ — `Accept: application/json;version=1.0`

コンテンツネゴシエーションにバージョンを載せる、RESTの原則に最も忠実な方式です。`application/vnd.example.v1+json` のようなベンダーメディアタイプも同じ系統です。Spring Framework 7は `useMediaTypeParameter(MediaType.APPLICATION_JSON, "version")` で対応しています。

- 長所：同じURLで表現形式とバージョンを一緒に交渉でき、`Vary: Accept` にすでに含まれるヘッダなのでキャッシュ規則とも合います。
- 短所：設定とデバッグが最も複雑で、ブラウザ・監視ツール・ゲートウェイがメディアタイプパラメータを正しく表示したりルーティングに使えなかったりすることが多いです。`Accept` ヘッダを送るクライアントライブラリごとに既定値が違い、誤動作することもあります。

### 2.5 一覧比較

| 戦略 | 長所 | 短所 |
|---|---|---|
| パス `/api/v1/orders` | キャッシュ・ルーティング・ログが自然に分かれる | URIの不変性に反する、パスとドキュメントの重複 |
| ヘッダ `API-Version: 1.0` | URIがきれい、手前で一括注入しやすい | ブラウザ・curlで試しにくい、`Vary` 漏れでキャッシュ事故、CORSプリフライト |
| クエリ `?version=1.0` | 試す・共有するのが一番簡単、ログにバージョンが出る | キャッシュキーの汚染、任意パラメータの混乱、ルーティング規則の分散 |
| メディアタイプ `application/json;version=1.0` | コンテンツネゴシエーションに忠実、`Vary: Accept` と整合 | 設定・デバッグが複雑、ツールの対応が弱い |

### 2.6 バージョンの形式 — SemVerと日付ベース

戦略と同じくらい大事なのは、**バージョンにどんな数字（または日付）を付けるか** です。

- **セマンティックバージョニング** — `1.0`、`1.2.3`。ふつうはmajorだけを公開し、minorは互換性のある追加に使います。Springの既定のパーサー `SemanticApiVersionParser` はmajor・minor・patchを整数として解析し、ない部分は0で埋めます。そのため `1` と `1.0` は同じバージョンとして比較されます。パッチバージョンはふつうAPI契約には出しません。
- **日付ベース** — GitHub REST APIは `X-GitHub-Api-Version: 2026-03-10` のようにバージョンをリリース日で付け、ヘッダを送らない場合は既定のバージョン（`2022-11-28`）を使います。新しいバージョンが出たら前のバージョンを最低24か月さらにサポートし、サポートが終わったバージョンを要求すると `410 Gone` を返します。Stripeも `Stripe-Version` ヘッダに `2026-12-16.endive` のような日付ベースのバージョンを使っています。変更が頻繁で小さい組織なら、日付のほうが「いつ変わったか」を追いやすいです。ただし日付文字列は既定のパーサーが順序比較できないので、カスタムパーサーが必要です。

### 2.7 戦略の選び方

```mermaid
flowchart TD
  Q1{"組織の外に<br/>消費者がいるAPIか?"} -->|"はい · 公開API"| A["URIパスバージョニング<br/>/api/v1/orders"]
  Q1 -->|"いいえ · 内部サービス"| Q2{"CDN・プロキシのキャッシュを<br/>バージョンごとに分けるか?"}
  Q2 -->|"はい"| B["URIパス、または<br/>Vary: API-Version"]
  Q2 -->|"いいえ"| Q3{"Acceptのネゴシエーションを<br/>すでに使っているか?"}
  Q3 -->|"はい"| C["メディアタイプパラメータ<br/>application/json;version=1.0"]
  Q3 -->|"いいえ"| D["リクエストヘッダ<br/>API-Version: 1.0"]
```

どの戦略を選んでも、**1つだけ選んで全レイヤーで一貫して** 使うのが大切です。バージョニングを「必要になるたびに場当たり的に」付けると、1つのAPIの中に `/v1`、ヘッダ、クエリが混在します。

## 3. Spring Framework 7 / Spring Boot 4のネイティブAPIバージョニング

2025年11月13日にGAされたSpring Framework 7.0と、11月20日のSpring Boot 4.0が、APIバージョニングをフレームワークの機能として取り込みました。それまでは `@RequestMapping` に `/v1` を手で付けるか、インターセプタを自分で書くのが普通でしたが、いまは **バージョンの解決・解析・検証・マッピング・廃止の案内** が1つの戦略 `ApiVersionStrategy` にまとまっています。この機能はMVCとWebFlux、`RestClient`・`WebClient`・HTTP Interfaceクライアント、テストクライアントにまで入っています。

### 3.1 有効化 — プロパティか設定クラスのどちらか一方

Bootプロパティで有効にするにはこうします。

```properties
spring.mvc.apiversion.use.header=API-Version
spring.mvc.apiversion.supported=1.2,1.3,2.0
```

WebFluxなら `spring.webflux.apiversion.*` に同じ名前があります。主なプロパティは次のとおりです。

| プロパティ | 役割 |
|---|---|
| `spring.mvc.apiversion.use.header` | リクエストヘッダからバージョンを解決 |
| `spring.mvc.apiversion.use.path-segment` | パスのN番目のセグメントから解決 |
| `spring.mvc.apiversion.use.query-parameter` | クエリパラメータから解決 |
| `spring.mvc.apiversion.use.media-type-parameter` | `Accept`/`Content-Type` のパラメータから解決 |
| `spring.mvc.apiversion.supported` | 対応バージョンの一覧 |
| `spring.mvc.apiversion.default` | バージョンがないときの既定バージョン |
| `spring.mvc.apiversion.required` | バージョンのないリクエストを拒否するか |
| `spring.mvc.apiversion.detect-supported` | マッピングに宣言したバージョンを自動で対応に含めるか（既定 `true`） |

同じことをJava設定で行うなら `WebMvcConfigurer.configureApiVersioning(ApiVersionConfigurer)` をオーバーライドします。

```java
@Configuration
public class WebConfig implements WebMvcConfigurer {

    @Override
    public void configureApiVersioning(ApiVersionConfigurer configurer) {
        configurer.useRequestHeader("API-Version")
                  .addSupportedVersions("1.2", "1.3", "2.0");
    }
}
```

注意点は **プロパティと `configureApiVersioning` を同時に置かない** ことです。公式ドキュメントもどちらか一方だけを使うよう案内しています。

### 3.2 マッピング — `version` 属性と基準バージョン（baseline）

バージョニングを有効にすると、`@RequestMapping` 系のアノテーションに `version` 属性ができました。

```java
@RestController
@RequestMapping("/orders")
public class OrderController {

    @GetMapping(path = "/{id}", version = "1.2+")
    OrderResponse getOrder(@PathVariable Long id) {
        // 1.2以上のすべての対応バージョンに応える基準バージョンのマッピング
        ...
    }

    @GetMapping(path = "/{id}", version = "2.0")
    OrderResponseV2 getOrderV2(@PathVariable Long id) {
        // 2.0で応答構造が変わったエンドポイントだけ別メソッドに分ける
        ...
    }
}
```

肝は `"1.2+"` という **基準バージョン（baseline）** の表記です。対応バージョンが `1.2`、`1.3`、`2.0` のとき、`version = "1.2+"` のメソッドは、変わっていないエンドポイントについて1.2と1.3の両方を処理します。新しいバージョンが出るたびにすべてのコントローラメソッドを複製する必要はなく、実際に挙動が変わったエンドポイントにだけ `version = "2.0"` のメソッドを足せば済みます。2.0で変わったメソッドがないエンドポイントは、`1.2+` のメソッド1つで生き続けます。

ヘッダ・クエリ・メディアタイプ戦略はこの `version` 属性だけでマッピングが完結しますが、**パスセグメント戦略** はパスにバージョンの席を作る必要があります。

```java
@RestController
@RequestMapping("/api/{version}/orders")
public class OrderController { /* @GetMapping("/{id}") ... */ }
```

```java
configurer.usePathSegment(1)   // /api/{version}/orders → インデックス1
          .addSupportedVersions("1.2", "2.0");
```

パスセグメントのリゾルバは `null` を返せない設計なので、ほかのリゾルバに譲りません。つまりパスバージョニングを有効にすると、ほかの戦略と混ぜて動くことはありません。

### 3.3 パーサーと検証 — 400が出る地点

既定のパーサーは `SemanticApiVersionParser` です。`v` 接頭辞の付いた `v2.0` のような表記も受け付け、`1` と `1.0` を同じバージョンとして扱います。日付ベースのバージョンを使うなら `ApiVersionParser` を差し替えます。このインタフェースは関数型なので、ラムダ1つで済みます。

```java
configurer.setVersionParser(version -> LocalDate.parse(version));
```

検証は2つの例外として現れます。

- **未対応バージョン** — `InvalidApiVersionException` → 400。例：対応一覧が `1.0, 2.0` なのに `3.0` を要求した。
- **バージョン欠落** — `MissingApiVersionException` → 400。バージョンが必須の設定でヘッダがないとき。

ルールを1つだけ覚えれば迷いません。**バージョニングを有効にするとバージョンは既定で必須** になり、`defaultVersion` を指定すると自動で任意になります。逆に `required=false` だけを設定して既定バージョンを置かないと、リクエストにバージョンがないとき **最も新しいバージョン** が使われます。古いクライアントがヘッダを送らない状態でこれを開けておくと、ある日最新の挙動に切り替わってしまいます。

対応バージョンの一覧は既定で **コントローラのマッピングから自動検出** されます。つまり新しいバージョンのマッピングをデプロイした瞬間に、そのバージョンが対応になります。先に用意した次のバージョンをまだ開けたくない場合は、`detect-supported=false` にして `supported` に明記したバージョンだけを許可します。400の応答本文をRFC 9457の `ProblemDetail` に統一するなら、`@RestControllerAdvice` でこの2つの例外を `ProblemDetail` に変換します（[RFC 9457 Problem Details](/ja/posts/spring-boot-error-handling-problem-details/)）。

### 3.4 リクエストがハンドラに届くまで

```mermaid
sequenceDiagram
  participant C as クライアント
  participant S as ApiVersionStrategy
  participant M as ハンドラマッピング
  participant H as コントローラ
  C->>S: GET /orders/42 + API-Version 1.2
  S->>S: Resolverで解決しParserで変換
  alt 未対応バージョン
    S-->>C: 400 InvalidApiVersionException
  else 対応バージョン
    S->>M: version 1.2 のマッピングを選択
    M->>H: ハンドラを呼び出し
    H-->>S: 応答
    S-->>C: Deprecation · Sunset · Link ヘッダを追加
  end
```

### 3.5 クライアントとテストからバージョンを載せる

バージョンがリクエストヘッダにあるなら、クライアント側は `ApiVersionInserter` で「どこにどう入れるか」を1回決め、呼び出しごとにバージョンの値だけを渡します。

```java
RestClient client = RestClient.builder()
        .baseUrl("http://localhost:8080")
        .apiVersionInserter(ApiVersionInserter.useHeader("API-Version"))
        .build();

OrderResponse order = client.get().uri("/orders/{id}", 42L)
        .apiVersion(1.1)
        .retrieve()
        .body(OrderResponse.class);
```

Bootプロパティでも可能です：`spring.http.client.restclient.apiversion.insert.header=API-Version`。HTTP Interfaceクライアントは `@GetExchange(url = "/{id}", version = "1.1")` のようにアノテーションへバージョンを書きます。テストでは `RestTestClient`・`WebTestClient` に同じinserterを、MockMvcには `ApiVersionInserter` と `ApiVersionStrategy` を渡します。

## 4. DeprecationとSunset — バージョンを終わらせる方法

バージョンを新しく作るより難しいのは **古いバージョンを終わらせること** です。このとき「来月なくなります」をメールで知らせるだけでは足りません。応答そのものが、ヘッダで「このバージョンは廃止予定で、ここで終わる」と機械が読める形で語る必要があります。その標準がRFC 9745（`Deprecation`、2025年3月、Standards Track）とRFC 8594（`Sunset`、2019年5月、Informational）です。

### 4.1 2つのヘッダの文法と違い

| ヘッダ | 形式 | 意味 | 例 |
|---|---|---|---|
| `Deprecation` | Structured Field Date（RFC 9651 §3.3.7）`@` + エポック秒 | 廃止開始（または予定）の時刻 | `Deprecation: @1796083200` |
| `Sunset` | HTTP-date（RFC 8594） | 応答が止まる予定の時刻 | `Sunset: Wed, 30 Jun 2027 00:00:00 GMT` |
| `Link` | `rel="deprecation"` / `rel="sunset"` | 案内・移行ドキュメントのURL | `rel="deprecation"; type="text/html"` |

- `@1796083200` は2026年12月1日 00:00 UTCです。RFC 9745は `Deprecation` を **Item Structured Field** として定義し、値はRFC 9651のDate型（`@` の後にUnix秒の整数）でなければならないと定めました。以前のドラフトの `Deprecation: true` 表記とは違います。実際にGitHub REST APIのドキュメントはまだ `Deprecation` にRFC 7231形式のHTTP-dateを使っているので（例：`Wed, 27 Nov 2019 14:34:29 GMT`）、クライアントは `true`・`@秒`・HTTP-dateのすべてを受け入れるのが安全です。
- **`Sunset` は `Deprecation` より前になりません。** RFC 9745 §4は「SunsetのタイムスタンプはDeprecationのタイムスタンプより早くてはならない（MUST NOT）」と明記しています。設定ミスでそうなった場合、クライアントの開発者がサーバーの開発者に問い合わせるべきだと書かれています。
- **廃止は動作を変えません。** RFC 9745 §5：`Deprecation` ヘッダが付いてもリソースは以前と同じように動きます。廃止情報はヒントであり、クライアントはその情報がなくても動くように作るべきです。
- `Link` ヘッダはRFC 8288の形式で、移行ドキュメントに `rel="deprecation"`、終了の案内に `rel="sunset"` を付けます。`Deprecation` ヘッダなしで `Link` だけを先に送り、廃止ポリシーを知らせるのもRFC 9745が紹介する使い方です。

実際の応答はこうなります。

```http
HTTP/1.1 200 OK
Content-Type: application/json
Deprecation: @1796083200
Sunset: Wed, 30 Jun 2027 00:00:00 GMT
Link: <https://api.example.com/docs/migrate-orders-v2>; rel="deprecation"; type="text/html"
Link: <https://api.example.com/docs/orders-v1-retirement>; rel="sunset"; type="text/html"
```

### 4.2 Spring Framework 7でヘッダを自動で付ける

Spring Framework 7には、この2つのRFCを実装した `StandardApiVersionDeprecationHandler` が入っています。`configureVersion("1.0")` で廃止バージョンを指定し、返ってきた `VersionSpec` に日付とリンクを付けます。

```java
@Configuration
public class WebConfig implements WebMvcConfigurer {

    @Override
    public void configureApiVersioning(ApiVersionConfigurer configurer) {
        StandardApiVersionDeprecationHandler deprecation =
                new StandardApiVersionDeprecationHandler();
        deprecation.configureVersion("1.0")
                   .setDeprecationDate(ZonedDateTime.parse("2026-12-01T00:00:00Z"))
                   .setSunsetDate(ZonedDateTime.parse("2027-06-30T00:00:00Z"))
                   .setDeprecationLink(URI.create(
                           "https://api.example.com/docs/migrate-orders-v2"))
                   .setSunsetLink(URI.create(
                           "https://api.example.com/docs/orders-v1-retirement"));

        configurer.useRequestHeader("API-Version")
                  .addSupportedVersions("1.0", "1.1", "2.0")
                  .setDeprecationHandler(deprecation);
    }
}
```

`VersionSpec` には `setRequestPredicate(...)` もあり、廃止ヘッダをすべてのリクエストではなく特定のリクエスト（例：`GET` だけ）に絞れます。プロパティ設定だけでは廃止ハンドラを付けられないので、廃止を使うアプリケーションはJava設定で `configureApiVersioning` を1か所にまとめるのがすっきりします。

### 4.3 バージョンのライフサイクルと指標

```mermaid
flowchart TD
  A["Active — すべてのクライアントが利用"] -->|"告知・変更ログ + Deprecationヘッダ"| B["Deprecated — 既存の動作は維持<br/>呼び出し量を追跡・移行を案内"]
  B -->|"Sunsetの到来"| C["Sunset — 410 Gone<br/>またはゲートウェイで遮断"]
  C --> D["Removed — supportedから削除"]
```

運用で守る順番はこうです。

1. **告知とヘッダを同じ時期に付ける。** 変更ログ、開発者ドキュメント、主要パートナーへの直接の連絡と合わせて、すべての応答に `Deprecation`・`Sunset`・`Link` を付けます。1つのエンドポイントにだけ付けると、そのエンドポイントを使わないクライアントには伝わりません。廃止ポリシーはAPIのホームドキュメントに `rel="deprecation"` のリンクで置いておけます。
2. **バージョン別の呼び出し量を指標で見る。** フィルタやインターセプタでリクエストのバージョンを読み、Micrometerのカウンタに `version` タグで残します。可能ならAPIキー・OAuthの `client_id`・`User-Agent` でクライアントを区別します。「まだv1を使っているクライアントの一覧」がないと終了時期を決められません。カーディナリティが膨らまないよう、バージョンのように値の少ない軸だけをタグにし、クライアント識別子はログやログベースの集計に回すのが安全です（[構造化ログとメトリクスの実務設計](/ja/posts/structured-logging-and-metrics-design/)）。
3. **猶予期間を置く。** GitHubは新バージョンの発表後、最低24か月を保証します。社内APIでも、モバイルアプリのように更新を強制できないクライアントがあればアプリのサポート期間より長く取ります。
4. **Sunset後は410で区別する。** 対応一覧から外すと、未対応バージョンと同じく `InvalidApiVersionException` → 400になります。「かつては有効で、いまはない」をよりはっきり伝えるなら、そのバージョンに `410 Gone` を返すかゲートウェイで遮断します。GitHubも対応が終わったバージョンに `410 Gone` を返します。400（誤ったリクエスト）と410（消えたリソース）を分けると、クライアント側のデバッグが楽になります。
5. **キャッシュをパージする。** 廃止ヘッダを付ける前にCDNやプロキシにキャッシュされた応答には、そのヘッダがありません。廃止を付けるときに該当パスのキャッシュをパージするか、TTLを短くしておかないと、クライアントがすぐには見られません。

### 4.4 よく踏む罠

- **`default` バージョンが静かに「任意」にする。** `spring.mvc.apiversion.default` を入れると、バージョンのないリクエストが拒否されずにそのバージョンで処理されます。公開APIでこれを置くと、新しいクライアントも古いバージョンに留まります。バージョンは必須にし、クライアントライブラリやゲートウェイがヘッダを付けるようにしたほうがいいです。
- **`required=false` は最新バージョンを返す。** 既定バージョンなしでバージョンを任意にすると、バージョンのないリクエストが最新バージョンで処理されます。互換性を壊す変更をこの状態でデプロイすると、ヘッダなしで呼んでいたクライアントが一斉に移行します。
- **マッピングをデプロイするとそのバージョンがすぐ開く。** `detect-supported` が既定の `true` なので、次のバージョンのハンドラを先にデプロイしておくと、そのバージョンを持つクライアントがすぐアクセスできます。段階的に開くなら `detect-supported=false` と明示的な `supported` を使います。
- **パスセグメントとほかの戦略を混ぜる。** パスのリゾルバはnullを返せず、ほかのリゾルバに譲りません。パスバージョニングを有効にすると、ヘッダやクエリの解決は一緒に動かないと考えたほうがいいです。
- **マイナーバージョンにbreaking変更を入れる。** `1.1 → 1.2` にフィールド削除を入れれば、番号が上がっても契約は壊れます。セマンティックバージョニングでbreakingはmajorです。基準バージョン（`1.2+`）は「このメソッドが1.2以降をすべて処理する」という約束なので、壊れる変更は必ず新しいmajorに分けます。
- **日付ベースのバージョンを既定のパーサーに任せる。** `SemanticApiVersionParser` は日付文字列を読めません。`setVersionParser(version -> LocalDate.parse(version))` に変え、マッピングも `version = "2026-12-01"` のように同じ表記にします。

## 5. まとめ — 導入前のチェックリスト

- **契約を先に分類する** — 必須フィールドの追加、フィールドの削除・改名・型変更、検証の厳格化、ステータスコードやパスの変更はbreaking。加算的な変更は新しいバージョンなしで出す。
- **クライアントを寛容にする** — 未知のフィールドは無視し、未知のenum値は既定の分岐で扱い、nullや省略に耐える。新しいレスポンスフィールドやenumの拡張が安全かどうかは、サーバーではなくこの姿勢が決める。
- **変えるときはExpand-Contractで** — 追加 → 並行記録・バックフィル → 移行 → 削除。ゼロダウンタイムのスキーママイグレーションと同じ順番。
- **CIに契約の検査を置く** — OpenAPI diffでbreaking変更を示し（[オンラインOpenAPI Diffツール](/ja/online/openapi-diff/)）、消費者主導の契約テストで実際の期待を固定する。
- **戦略は1つだけ、キャッシュとCORSまで見る** — ヘッダバージョニングなら `Vary: API-Version` とCORSプリフライトを、パスバージョニングならドキュメントとルーティングの重複コストを一緒に設計する。
- **バージョンの数を管理する** — 有効なmajorは1〜2個に保ち、変わっていないエンドポイントは基準バージョン（`1.2+`）1つに吸収する。
- **廃止はヘッダと指標で終わらせる** — RFC 9745 `Deprecation`、RFC 8594 `Sunset`、`Link` の案内 → バージョン別の呼び出し量の確認 → 猶予後に410またはゲートウェイで遮断。

バージョン管理は「URIに `/v2` を付ける規則」ではなく、**すでに外に出ているクライアントを壊さずにAPIを変え続けるための契約管理** です。どの変更が壊れるかを先に定義し、次にバージョンをどこに載せるかを決め、最後にどう終わらせるかを決めれば、選択はずっと単純になります。Spring Framework 7はそのうちバージョンの解決・検証・廃止ヘッダをフレームワークに引き上げたので、残る判断は歴史的な経緯ではなく自分たちのAPIの消費者に合わせて選べばいいのです。

あわせて読みたい記事：[HTTPキャッシュとCDNの実務設計](/ja/posts/http-caching-cdn-design/)、[Spring Bootの例外処理とRFC 9457 Problem Details](/ja/posts/spring-boot-error-handling-problem-details/)、[ゼロダウンタイムのスキーママイグレーション](/ja/posts/zero-downtime-schema-migration/)、[gRPCの実務設計](/ja/posts/grpc-production-design/)、[API冪等性キーの実務設計](/ja/posts/idempotency-key-design/)、[構造化ログとメトリクスの実務設計](/ja/posts/structured-logging-and-metrics-design/)。
