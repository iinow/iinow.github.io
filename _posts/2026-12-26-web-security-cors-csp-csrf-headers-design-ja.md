---
layout: post
title: "Webセキュリティヘッダー設計：CORS、CSP、CSRF、COOP・COEP、Spring Security 7まで"
summary: "Spring Security 7.2.1の既定ヘッダー7種から、CORS許可リスト、CSPのnonce・strict-dynamic、Fetch MetadataとCSRFトークン、SameSite・CHIPSクッキー、COOP・COEP・CORP分離、Nginx設定まで整理します。"
image: /img/og/web-security-cors-csp-csrf-headers-design-ja.png
image_alt: "Webセキュリティヘッダー設計：CORS、CSP、CSRF、COOP・COEP、Spring Security 7まで"
category: 開発
lang: ja
ref: web-security-cors-csp-csrf-headers-design
permalink: /ja/posts/web-security-cors-csp-csrf-headers-design/
---

<dl class="facts">
  <div><dt>基準バージョン</dt><dd>7.2.1</dd></div>
  <div><dt>既定ヘッダー</dt><dd>7種</dd></div>
  <div><dt>CSRF 防御</dt><dd class="long">2段階</dd></div>
  <div><dt>CSP 導入</dt><dd class="long">段階的</dd></div>
</dl>

セキュリティヘッダーは設定リストをコピーして貼るものではありません。`Content-Security-Policy` の一行はページ内でどのスクリプトを実行できるかを決め、`Access-Control-Allow-Origin` の一行は別オリジンのスクリプトが応答を読めるかを決め、`Strict-Transport-Security` の一行はユーザーのブラウザに対して今後数か月は HTTPS だけで通信すると約束します。三つとも**ブラウザ側が強制する契約**であり、サーバーがどれだけ厳密に検証しても、ヘッダーが抜けていればその保護は人の手に委ねられます。

基準は **Spring Security 7.2.1**（2026-12-18）、Spring Boot 4.2.1、Spring Framework 7.1.1 です。7.2.0 は Spring Boot 4.2.0 と同時に 2026-11-20 に出ているので、今回のパッチは一か月後のおもにセキュリティ・ドキュメント修正です。Spring Security は `@EnableWebSecurity` のデフォルトコンストラクタを使うとヘッダー7種を自動で付けます。一方 CSP はアプリのスクリプト構成を知らないと決められないため**既定では付けません**。CSRF は unsafe メソッドに対して既定で有効です。この差を分からず「既定値が何とかしてくれるだろう」と流すと、肝心の CSP とクロスオリジン方針が空のまま本番に出てしまいます。

この記事は 1 章でヘッダー全体の地図と既定値、2 章 CORS と落とし穴、3 章 CSP Level 3・`strict-dynamic`・Trusted Types、4 章 Fetch Metadata と CSRF トークンの二重防御、5 章 クッキー（`SameSite`・CHIPS）と COOP・COEP・CORP の分離、6 章 Spring Security 7・Nginx の実務設定とチェックリストの順に進みます。トークンの保存場所は [JWT 認証と Refresh Token Rotation](/ja/posts/jwt-refresh-token-design/)、ログイン処理の CSRF は [OAuth 2.0・OIDC と BFF](/ja/posts/oauth2-oidc-pkce-bff-design/)、フィッシング対策は [Passkeys・WebAuthn](/ja/posts/passkeys-webauthn-spring-security-design/)、キャッシュ方針は [HTTP キャッシュと CDN](/ja/posts/http-caching-cdn-design/)、TLS 終端は [TLS 1.3・mTLS と cert-manager](/ja/posts/tls-mtls-cert-manager-production-design/) にまとめてあるので、重なる部分はそちらを参照してください。

1. ブラウザのセキュリティモデルと既定ヘッダーの全体像 — 脅威→ヘッダーの地図、Spring Security の既定7種、ヘッダーの所有権、重複と継承の落とし穴
2. CORS の実務と落とし穴 — 単純リクエスト・プリフライト、完全一致の許可リスト、`Vary: Origin`、`PreFlightRequestHandler`
3. CSP Level 3 — `default-src` の隙間、`nonce`＋`strict-dynamic`、Report-Only での段階導入、Trusted Types
4. CSRF 防御 — Fetch Metadata 4ヘッダー、Origin 検証、同期トークン・署名付きダブルサブミット、Spring Security 7 の設定
5. クッキーとクロスオリジン分離 — `SameSite`、`__Host-`、CHIPS `Partitioned`、COOP・COEP・CORP
6. Spring Security 7・Nginx の実務設定とチェックリスト12項目

## 1. ブラウザのセキュリティモデルと既定ヘッダーの全体像

### 1.1 ヘッダーはブラウザ側が強制するルール

サーバーはすべてのリクエストを検証しなければなりませんが、検証だけで防げない攻撃があります。ユーザーのブラウザが**ユーザーのセッションで**攻撃者の望むリクエストを送ったり（CSRF）、別オリジンのスクリプトが応答を読んだり（CORS）、ページに注入されたスクリプトがクッキーを奪ったり（XSS）、他人のページに自分の画面を埋め込まれたり（クリックジャッキング）する問題です。セキュリティヘッダーは、そうした脅威のうち**ブラウザが代わりに執行できる部分**を宣言する手段です。

応答ヘッダーは「何を制限するか」で分かれます。

- **実行の制限**: `Content-Security-Policy`（スクリプト・スタイル・画像・接続先）、`require-trusted-types-for`（DOM 注入 sink）
- **読み取りの制限**: `Access-Control-Allow-*` 系（CORS）、`Cross-Origin-Resource-Policy`（別オリジンからの no-cors 読み込みを遮断）
- **埋め込みとウィンドウ参照の制限**: `X-Frame-Options`・`frame-ancestors`、`Cross-Origin-Opener-Policy`、`Cross-Origin-Embedder-Policy`
- **資格情報の送信制限**: `Set-Cookie` の `SameSite`・`Secure`・`__Host-`・`Partitioned`
- **転送の保護**: `Strict-Transport-Security`
- **解釈と漏洩の制限**: `X-Content-Type-Options: nosniff`（MIME スニッフィング）、`Referrer-Policy`、`Permissions-Policy`（カメラ・位置情報・決済などの機能制限）

### 1.2 脅威からヘッダーへ — 全体の地図

```mermaid
flowchart TB
  subgraph S1["スクリプト実行"]
    A1["XSS・DOM インジェクション"] --> B1["CSP nonce・strict-dynamic<br/>Trusted Types"]
  end
  subgraph S2["リクエスト偽造"]
    A2["CSRF"] --> B2["SameSite・Fetch Metadata<br/>CSRF トークン"]
  end
  subgraph S3["オリジン境界"]
    A3["iframe・ウィンドウ参照<br/>クロスオリジン読み取り"] --> B3["frame-ancestors・COOP・CORP<br/>CORS 許可リスト"]
  end
  S1 --> Z["転送と応答: HTTPS・HSTS・nosniff<br/>Referrer-Policy・Permissions-Policy"]
  S2 --> Z
  S3 --> Z
```

左の三つの固まりが別々の章になっているのには理由があります。XSS は**ページ内でコードが動く問題**なので CSP が主役、CSRF は**クッキーが自動で付いてくるリクエスト**の問題なので `SameSite` と Fetch Metadata・トークンが主役、オリジン境界は**ページが他のページ・ウィンドウ・サーバーとどう関わるか**の問題なので COOP・COEP・CORP と CORS が担います。下の行の四つは、どの攻撃にも一段ずつ足される共通の防御です。

### 1.3 Spring Security 7 が既定で付けるヘッダー7種

`@EnableWebSecurity` を使うと `HeadersConfigurer` が次のヘッダーを既定で書きます。値をそのまま暗記するのではなく、アプリに合わせて変えるところだけ変えます。

| ヘッダー | Spring Security 7 の既定値 | 備考 |
|---|---|---|
| `Cache-Control` | `no-cache, no-store, max-age=0, must-revalidate` | 認証済み応答をキャッシュさせない。静的リソースはアプリ側で上書き |
| `Pragma` | `no-cache` | HTTP/1.0 互換 |
| `Expires` | `0` | 上と併用 |
| `X-Content-Type-Options` | `nosniff` | MIME スニッフィング遮断 |
| `Strict-Transport-Security` | `max-age=31536000 ; includeSubDomains` | **HTTPS（セキュア）リクエストのみ** |
| `X-Frame-Options` | `DENY` | クリックジャッキング遮断 |
| `X-XSS-Protection` | `0` | レガシーな XSS 監査機能をむしろ切る |

注目すべき点が三つあります。第一に、`X-XSS-Protection: 0` は「保護を切った」のではなく、ブラウザ内蔵の XSS 監査機能が**むしろ脆弱性を作るため**現代のブラウザではそれを切るという意味です。第二に、HSTS はリクエストがセキュアな接続と判定されたときだけ付きます。TLS を Nginx や ALB で終端するなら、アプリが `X-Forwarded-Proto: https` を信頼するよう `server.forward-headers-strategy=framework` などを設定しておかないと、HSTS が静かに消えます。第三に、CSP・Referrer-Policy・Permissions-Policy・COOP・COEP・CORP は**既定値がない**ので、クリックジャッキングを `frame-ancestors` で補うなら自分で有効にします。

### 1.4 どのヘッダーを誰が所有するか

よくある障害は「アプリと Nginx が同じヘッダーを違う値で送る」ものです。ヘッダーごとに**所有者を一か所だけ**決めるのが運用の基本です。

| ヘッダー | 所有者 | 理由 |
|---|---|---|
| `Content-Security-Policy` | アプリ（Spring） | リクエストごとに変わる nonce を、同じリクエストの HTML と一緒に作る必要がある |
| CORS 系 | アプリ（Spring Security） | パス・メソッド・許可オリジンを API 定義と一緒に管理 |
| `Set-Cookie` 属性 | アプリ | セッションクッキーの発行箇所 |
| `Cache-Control`（認証済み） | アプリ | 応答の性質を知っている場所 |
| `Strict-Transport-Security` | エッジ（Nginx/CDN） | TLS 終端。全応答に `always` で |
| `X-Content-Type-Options`・`Referrer-Policy`・`Permissions-Policy` | エッジ（静的・エラーも含む） | 全応答に一律で |
| `X-Frame-Options`・`Cross-Origin-*` | アプリかエッジのどちらか一方 | 値が食い違うとブラウザは厳しい方を採る |

### 1.5 ヘッダーは重なると合成される — 重複と継承の落とし穴

- **CSP は二つのヘッダーが来ると積集合**になります。Nginx と Spring が別々の方針を送ると両方を満たす必要があり、nonce のない方針が一つでも混ざればインラインスクリプトはすべて遮断されます。CSP は一か所からだけ送ります。
- **Nginx の `add_header` は継承されません。** 現在のブロック（`server`・`location`）に `add_header` が一つでもあると、上位ブロックの `add_header` はすべて無視されます。共通スニペットを一つの階層でのみ `include` する形で管理します。
- **エラー応答には `add_header ... always`** を付けないと 4xx・5xx にヘッダーが出ません。`always` がないと 502 のような応答で HSTS・nosniff が抜けます。
- **リバースプロキシの後ろ**でアプリの `X-Frame-Options` とエッジの値が違うと（`DENY` と `SAMEORIGIN`）、ブラウザごとに解釈が割れます。`proxy_hide_header` で片方を消し、片方だけ残します。

## 2. CORS の実務と落とし穴

### 2.1 CORS が守るもの、守らないもの

CORS（Cross-Origin Resource Sharing）は、別オリジンのスクリプトが応答を読めるかをサーバーがヘッダーで伝える仕組みです。OWASP CORS Security Cheat Sheet の最初の一文が核心です — **CORS はアクセス制御ではありません。** ブラウザがスクリプトの応答読み取りだけを止めるのであって、サーバー側から見れば CORS ヘッダーがなくてもクロスオリジンのリクエストは**すでに処理された後**です。

そこから二つの帰結があります。

1. CORS は CSRF を防げません。`<form method="post">` や `fetch` の単純リクエストはプリフライトなしで送られ、サーバーがそのまま処理します。攻撃者のスクリプトが応答を読めないだけです。
2. サーバーは「CORS はない」前提で、リクエストごとに認証・認可を行う必要があります。`Origin` ヘッダーはブラウザのスクリプトが変えられない禁止ヘッダーですが、ブラウザ以外のクライアントは好きな値を送れます。

### 2.2 単純リクエストとプリフライトリクエスト

```mermaid
flowchart TD
  A["ブラウザのリクエスト<br/>Origin ヘッダー付き"] --> Q1{"単純リクエストか<br/>メソッド・ヘッダー・Content-Type"}
  Q1 -->|"はい: GET・form POST"| P1["プリフライトなしで送信<br/>サーバーが先に処理"]
  Q1 -->|"いいえ"| O1["OPTIONS プリフライト<br/>本リクエストは保留"]
  O1 --> Q2{"Origin が許可リストに<br/>完全一致するか"}
  Q2 -->|"いいえ"| X["Access-Control-Allow-* なし<br/>ブラウザが遮断"]
  Q2 -->|"はい"| E["Allow-Origin に Origin を返す<br/>Vary: Origin・Max-Age"]
  E --> P1
  P1 --> Q3{"認証情報を含むか"}
  Q3 -->|"はい"| R1["Allow-Credentials: true<br/>ワイルドカード不可"]
  Q3 -->|"いいえ"| R2["公開データなら * も可"]
  R1 --> S["サーバーは CORS と無関係に<br/>認証・認可を行う"]
  R2 --> S
```

単純リクエストは、メソッドが `GET`・`HEAD`・`POST` で、ヘッダーが CORS セーフリスト（例: `Accept`・`Content-Language`・`Content-Type` が `application/x-www-form-urlencoded`・`multipart/form-data`・`text/plain` のとき）に収まり、応答を読むことを通じて副作用を引き出さないものです。プリフライトは `OPTIONS` で先に許可を尋ね、許可されれば本リクエストを送ります。プリフライトの結果は `Access-Control-Max-Age` の分だけキャッシュされます。

### 2.3 Origin 検証 — 完全一致がすべて

CORS の脆弱性の多くは `Origin` 検証の一行から生まれます。OWASP の勧告をルールにすると次のとおりです。

- **固定の許可リストと完全一致**（scheme + host + port）で比較し、一致したときだけその値を `Access-Control-Allow-Origin` に返します。
- **検証なしにリクエストの `Origin` を反射しない。** `Access-Control-Allow-Credentials: true` と重なると、どのサイトでも認証済みの応答を読めてしまいます。
- **接頭辞・接尾辞・緩い正規表現は禁止。** `example.com` で終わるかを見ると `attackerexample.com` が、始まるかを見ると `example.com.attacker.net` が通ります。正規表現を使うならドットをエスケープし、両端を固定します。
- **`null` を許可しない。** サンドボックス iframe、`data:`・`file:` 文書は `Origin: null` を送り、誰でもそのような文書を作れます。
- **HTTPS のオリジンだけ許可。** `http://` のオリジンを許すと、そのオリジンにコンテンツを注入できるネットワーク攻撃者が応答を読めます。
- **サブドメイン全体の信頼は避ける。** 許可したオリジンの XSS 一つがそのまま応答読み取りの権限になります。必要なオリジンだけ個別に並べます。

### 2.4 認証情報を含むリクエスト — ワイルドカード禁止と `Vary: Origin`

`Access-Control-Allow-Credentials: true` は、クロスオリジンのスクリプトがクッキー・TLS クライアント証明書・HTTP 認証を伴うリクエストの**応答を読める**ようにします。この状態では `Access-Control-Allow-Origin: *` がブラウザに拒否されるので、サーバーはオリジンを名前で指定する必要があり、それを楽にするためにリクエストの `Origin` をそのまま反射するのが最も多い高リスクの誤りです。

- 認証情報は**それが要るエンドポイントとオリジンにだけ**有効にし、公開 API は分けます。
- `Access-Control-Allow-Origin: *` は認証情報のない本当に公開なデータなら問題ありませんが、ユーザーのネットワーク位置で応答が変わるエンドポイントには使えません。
- `Access-Control-Allow-Origin` がリクエストの `Origin` によって変わるなら **`Vary: Origin` を必ず**付けます。ないと中間キャッシュが A オリジン用の CORS ヘッダーを B オリジンに配るキャッシュ汚染が起きます。
- ブラウザのスクリプトが既定で読める応答ヘッダーは数個だけなので、`X-Total-Count` のようなヘッダーは `Access-Control-Expose-Headers` に書かないと見えません。

### 2.5 プリフライトを認可と取り違えない

プリフライト（`OPTIONS`）は**認可の手順ではありません。** セッションやクライアント証明書を要求せずに応答し、プリフライトで何かの動作を実行してはいけません。認可は実際のリクエストで行います。ただしすべてのブラウザが同じように振る舞うわけではありません。Chromium 系はプリフライトに TLS クライアント証明書を付けて送り（Chromium イシュー 40089326）、Firefox は `network.cors_preflight.allow_client_cert` を有効にするとそうなります。mTLS を使う API ならプリフライト処理を別に点検します。

キャッシュ長にもブラウザの上限があります。`Access-Control-Max-Age` は Chromium で最大2時間（7,200秒）、Firefox で最大24時間（86,400秒）に切り詰められ、ヘッダーがなければ5秒です。方針を変えたのにプリフライト応答が古い値のままならブラウザキャッシュが原因です。値は方針の変更が反映される程度に短くします。

内部サービスも例外ではありません。`localhost` や社内ネットワークのサービスが `Access-Control-Allow-Origin: *` で答えると、攻撃者のサイトがユーザーのブラウザにそのサービスへリクエストさせ、応答を読めます。Local Network Access のような提案もありますが、それに頼らず、内部サービスにも認証を付け CORS ヘッダーをばらまきません。

### 2.6 Spring Security 7 の CORS 設定

Spring Security の自動設定は、コンテキストに `UrlBasedCorsConfigurationSource` のビーンがあるときだけ CORS を付けます。`CorsConfigurer` が選ぶ優先順位は **`CorsFilter` ビーン → `CorsConfigurationSource` ビーン → Spring MVC の CORS 設定**の順です。ビーンが二つ以上あるとどれを使うか決められず自動設定しませんから、フィルターチェーンごとに `.cors(...)` で明示します。

```java
@Configuration
@EnableWebSecurity
public class CorsSecurityConfig {

  @Bean
  SecurityFilterChain apiChain(HttpSecurity http) throws Exception {
    http
      .securityMatcher("/api/**")
      .authorizeHttpRequests(auth -> auth
        .requestMatchers("/api/public/**").permitAll()
        .anyRequest().authenticated())
      .cors(cors -> cors.configurationSource(apiCorsSource()))
      .csrf(csrf -> csrf.disable()); // Bearer トークンだけのステートレス API の場合のみ
    return http.build();
  }

  UrlBasedCorsConfigurationSource apiCorsSource() {
    CorsConfiguration configuration = new CorsConfiguration();
    configuration.setAllowedOrigins(List.of(
        "https://app.example.com",
        "https://admin.example.com"));
    configuration.setAllowedMethods(List.of("GET", "POST", "PUT", "PATCH", "DELETE"));
    configuration.setAllowedHeaders(List.of("Authorization", "Content-Type", "X-CSRF-TOKEN"));
    configuration.setExposedHeaders(List.of("X-Total-Count"));
    configuration.setAllowCredentials(true);
    configuration.setMaxAge(1800L); // 秒。Chromium の上限は 7,200 秒

    UrlBasedCorsConfigurationSource source = new UrlBasedCorsConfigurationSource();
    source.registerCorsConfiguration("/api/**", configuration);
    return source;
  }
}
```

Spring Framework 7 と Spring Security は、プリフライトを `CorsFilter` の外で扱う **`PreFlightRequestHandler` / `PreFlightRequestFilter`** も用意しています。`CorsConfigurer` があるチェーンで `PreFlightRequestHandler` を選ぶと、`CorsFilter` より前に `PreFlightRequestFilter` が登録されます。ハンドラーは `.cors(cors -> cors.preFlightRequestHandler(handler))` で直接渡すか、cors が有効でそのチェーンに `CorsConfigurationSource`・`CorsFilter` がないときに `PreFlightRequestHandler` ビーンとして登録します。**同じ `CorsConfigurer` に `configurationSource` と `preFlightRequestHandler` を両方設定すると起動時にエラー**になります。

もう一点。`allowedOrigins` は完全一致だけを受け付けます。認証情報を有効にした状態でどうしてもパターンが必要なら `allowedOriginPatterns` がありますが、パターンは許可オリジンを広げる門なので `allowedOrigins` と同じくらい狭く保ちます。

### 2.7 CORS の落とし穴一覧

| 落とし穴 | 結果 | 対策 |
|---|---|---|
| `Origin` を検証なしに反射＋`Allow-Credentials: true` | どのサイトでも認証済み応答を読める | 固定の許可リストと完全一致 |
| 接尾辞・正規表現の緩い照合 | `attackerexample.com` が通過 | ドットをエスケープし両端を固定 |
| `Origin: null` を許可 | サンドボックス iframe の悪用 | `null` を拒否 |
| `Vary: Origin` の欠落 | キャッシュが別オリジンに CORS ヘッダーを配る | 動的 ACAO なら常に付ける |
| プリフライトでセッション・証明書を要求 | preflight 401・403、ブラウザの CORS エラー | プリフライトは無認証で通す |
| `Max-Age` が長すぎる | 方針変更が反映されない | 短く（数分〜30分） |
| 社内サービスの `*` 許可 | ブラウザ経由で内部 API の応答が漏洩 | 認証必須、許可リスト |
| CORS を CSRF 対策と取り違える | form POST がそのまま処理される | 4 章の CSRF 対策を適用 |

## 3. CSP Level 3・strict-dynamic・Trusted Types

### 3.1 ポリシーの文法と既定値 — `default-src` はすべてを覆わない

CSP はディレクティブごとに許可する出所を並べるポリシーです。`default-src` はフェッチ系ディレクティブのフォールバックですが**全部ではありません**。`frame-ancestors`・`base-uri`・`form-action`・`sandbox`・`report-to` は `default-src` で代替されないので、自分で書く必要があります。

```http
Content-Security-Policy: default-src 'self';
  script-src 'self' 'nonce-{nonce}' 'strict-dynamic';
  style-src 'self';
  img-src 'self' data:;
  connect-src 'self' https://api.example.com;
  object-src 'none'; base-uri 'none'; form-action 'self';
  frame-ancestors 'none'; upgrade-insecure-requests;
  report-uri /csp-report; report-to csp-endpoint
```

- `object-src 'none'` はプラグイン・`<object>`・`<embed>` の経路を閉じます。`default-src 'none'` を使いにくいアプリでも、最低限このディレクティブを有効にするのが CSP の出発点でした。
- `base-uri 'none'` は `<base>` の注入で相対パスのスクリプトを別ドメインへ向ける攻撃を防ぎます。
- `frame-ancestors 'none'` は `X-Frame-Options: DENY` の現代的の代替であり補強です。古いブラウザへの互換のため両方を送ります。
- `upgrade-insecure-requests` はページ内の `http://` リソースを HTTPS に書き換えて要求します。

CSP Level 3 の仕様（W3C TR、2026-12-08）と MDN の文書（2026-12-21 更新）では、表記はもはや「ホストのリストを並べる」モデルではありません。`nonce`・`hash`・`strict-dynamic` が入ると**ホストの出所リストは無視され**、信頼の土台が「ポリシーに値が固定されたスクリプトから始まった実行」へ移ります。

### 3.2 `nonce` と `strict-dynamic`

`'nonce-<値>'` は、リクエストごとにサーバーが作る乱数（最低128ビット）を `<script nonce="...">` とポリシーの両方に同じ値で入れる方式です。値がリクエストごとに変わるので、攻撃者がスクリプトに nonce を推測して入れることはできません。

`'strict-dynamic'` はここに**伝播の規則**を加えます。

- `script-src` に `nonce` か `hash` が一つでもあれば、そのポリシーのホストの出所（`https://cdn.example.com`、`'self'`）と `'unsafe-inline'` は**無視**されます。古いブラウザ互換のために残した `'self'` は新しいブラウザでは何の役にも立ちません。
- nonce の付いた（または hash が合う）スクリプトは、**パーサー挿入でないスクリプト**（`document.createElement('script')` で作り、`src` を入れて DOM に付けたスクリプト）を自由に読み込め、そのスクリプトがさらに読み込むスクリプトにも信頼が伝播します。
- 逆に `document.write('<script src=...>')` のようにパーサーが作るスクリプトは nonce がなければ遮断されます。動的にローダーを差し込むレガシーなスクリプトが最初に引っかかる場所です。
- インラインのイベントハンドラー（`onclick="..."`）は nonce では許可されません。`addEventListener` へ移すことが前提です。

たとえば Next.js・Webpack のようにブートストラップスクリプトがチャンクを動的に読み込む SPA では、「ブートストラップの `<script>` 一つだけに nonce を付け、あとは `strict-dynamic` に追わせる」形が定番です。

### 3.3 Report-Only から始める段階導入

CSP を一度に有効にすると必ずページが壊れます。`Content-Security-Policy-Report-Only` は違反を**遮断せず報告だけ**するので、まず現在のページがどのディレクティブに引っかかるかを集めます。

```mermaid
flowchart TD
  A["インラインスクリプト・eval・<br/>イベントハンドラーを棚卸し"] --> B["Report-Only + Reporting-Endpoints<br/>違反レポートを収集"]
  B --> C{"全ページの整理が完了?"}
  C -->|"いいえ: 修正して再収集"| B
  C -->|"はい"| D["リクエストごとに nonce 発行<br/>strict-dynamic へ移行"]
  D --> E["ポリシー適用: default-src 'self'<br/>object-src 'none'・base-uri 'none'"]
  E --> F["Trusted Types を有効化<br/>require-trusted-types-for 'script'"]
```

レポートは二つの経路で届きます。新しいブラウザは `Reporting-Endpoints: csp-endpoint="/csp-report"` と `report-to csp-endpoint` を使い、本文は `type: "csp-violation"` のオブジェクトの**配列**です。`report-uri` は旧形式（`{"csp-report": {...}}`）を送る古いブラウザ用です。MDN によれば、両方のディレクティブが同じポリシーにあると `report-to` をサポートするブラウザは `report-uri` を**無視**するので、両方書いておき収集側が両形式を受け取るようにします。レポートのエンドポイントは本文サイズを制限し（例: 64KB）、ユーザーが入れた URL をそのままログに残さないようマスクします。

Report-Only の期間はレポートを `directive`・`blocked-uri`・`document-uri` ごとに集計し、0件になるか残った違反が「許可してもよい外部スクリプト」だけになったら、ポリシーを適用（enforce）に切り替えます。その後も `report-to` は残して回帰を拾います。

### 3.4 Trusted Types — DOM sink を締める

CSP が「スクリプトをどこから読み込むか」を扱うなら、XSS の半分は**すでに動いているコードが `innerHTML` に文字列を入れる** DOM ベースの注入から来ます。Trusted Types は、文字列を渡すと危ない DOM 注入箇所（sink）に**型の付いた値だけ**を受け取るよう締めます。

```http
Content-Security-Policy: require-trusted-types-for 'script'; trusted-types default dompurify
```

```javascript
// 許可した名前のポリシーだけ作れる。サニタイズしていない文字列は sink に届かない。
const policy = trustedTypes.createPolicy('dompurify', {
  createHTML: (input) => DOMPurify.sanitize(input, { RETURN_TRUSTED_TYPE: true }),
});

container.innerHTML = policy.createHTML(userInput); // 通る
container.innerHTML = userInput;                     // TypeError、遮断
```

- `trusted-types` ディレクティブで作れるポリシー名を制限し、ライブラリ自身が作る名前（`default` など）も列挙します。
- ブラウザ内蔵のサニタイザー（`Element.setHTML()` など）を通る経路もあります。どちらにせよ、**文字列を整える場所を一か所に集める**のが目的です。
- 既存のライブラリが `innerHTML` に直接文字列を入れているなら、まず Report-Only（`require-trusted-types-for 'script'`＋`Content-Security-Policy-Report-Only`）でどの sink が当たるかを見ます。

### 3.5 Spring・Nginx で CSP を付ける

静的なポリシーなら Spring Security の DSL で足ります。

```java
http.headers(headers -> headers
    .contentSecurityPolicy(csp -> csp
        .policyDirectives("default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        .reportOnly())); // 段階導入の間は Report-Only
```

nonce はリクエストごとに変わるので、`policyDirectives` の固定文字列では扱えません。nonce フィルターを一つ置き、Spring Security の CSP ヘッダーと**重ならないよう**片方だけを使うのが単純です。

```java
public final class CspNonceFilter extends OncePerRequestFilter {

  private static final SecureRandom RANDOM = new SecureRandom();

  @Override
  protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
      FilterChain chain) throws ServletException, IOException {
    byte[] bytes = new byte[16];
    RANDOM.nextBytes(bytes);
    String nonce = Base64.getEncoder().encodeToString(bytes);

    request.setAttribute("cspNonce", nonce); // テンプレートで <script nonce="${cspNonce}">
    response.setHeader("Content-Security-Policy",
        "default-src 'self'; script-src 'self' 'nonce-" + nonce + "' 'strict-dynamic'; "
        + "style-src 'self'; object-src 'none'; base-uri 'none'; "
        + "frame-ancestors 'none'; report-to csp-endpoint; report-uri /csp-report");
    response.setHeader("Reporting-Endpoints", "csp-endpoint=\"/csp-report\"");
    chain.doFilter(request, response);
  }
}
```

フィルターの登録は `http.addFilterBefore(new CspNonceFilter(), HeaderWriterFilter.class)` のようにセキュリティフィルターチェーンのヘッダー書き込みより前に置き、このアプリでは `headers.contentSecurityPolicy(...)` を切ります（または nonce フィルターが作ったヘッダーだけを書くよう設定します）。Nginx から CSP を `add_header` で重ねて送らないでください。二つのポリシーが来ると積集合になり、nonce ポリシーが無効になります。

### 3.6 CSP の落とし穴一覧

| 落とし穴 | 症状 | 対策 |
|---|---|---|
| `'self'` だけ残す | 動的ローダーが呼ぶチャンクが遮断 | nonce ＋ `strict-dynamic` |
| インライン `onclick` | 違反レポートだけが増える | `addEventListener` へ移行 |
| `frame-ancestors` の欠落 | `default-src` が覆わない | ディレクティブを明示 |
| `style-src` に nonce と `'unsafe-inline'` | `unsafe-inline` が無視されインラインスタイルが遮断 | スタイルを整理するか hash を使う |
| `document.write` ローダー | パーサー挿入スクリプトが遮断 | DOM API ベースのローダーへ |
| `report-uri` だけ使用 | 新しいブラウザで報告が抜ける・形式の混線 | `report-to` と `report-uri` を併用 |
| Nginx とアプリの二重 CSP | 積集合で遮断 | 所有者を一つに |
| `eval`・`new Function` | 遮断 | ビルド・ライブラリ設定を点検 |

## 4. CSRF 防御：Fetch Metadata とトークンの二段構え

### 4.1 CSRF はなぜまだ生きているか — `SameSite` が防ぎ切れない理由

CSRF は、ユーザーがログインしているサイトに対して、**攻撃者のサイトがユーザーのブラウザで状態変更リクエストを送る**攻撃です。ブラウザはクッキーを自動で付けるので、サーバーが「このリクエストが本当にユーザーの意思か」を証明できなければ、リクエストは正当に見えます。

`SameSite=Lax` は助けになりますが万能ではありません。

- 同じサイト（兄弟サブドメイン）からのリクエストは `SameSite` では止まりません。`auth.example.com` と `app.example.com` は same-site です。
- トップレベルの GET ナビゲーションは `Lax` でもクッキーが付きます。状態を変える GET が一つでもあればそのまま抜けます。
- 属性を**指定していない**クッキーは新しいブラウザでは既定で `Lax` として扱われますが、Chromium 系は `Set-Cookie` 直後の**2分間**、トップレベルのクロスサイト POST にもクッキーを送る「Lax-allowing-unsafe」の例外があります。ログイン直後2分以内の CSRF はすり抜けます。

だから OWASP は、トークン（Fetch Metadata を含む）を第一の層、`SameSite`・Origin 検証・カスタムヘッダーを多層防御に置く**多層戦略**を勧めています。

### 4.2 Fetch Metadata の4ヘッダーとサーバー方針

Fetch Metadata はブラウザがリクエストごとに付ける**禁止リクエストヘッダー**（スクリプトは変えられない）の組です。

| ヘッダー | 値 | 意味 |
|---|---|---|
| `Sec-Fetch-Site` | `same-origin` / `same-site` / `cross-site` / `none` | 要求元と対象の関係。`none` はアドレスバー入力のようなユーザー直接の要求 |
| `Sec-Fetch-Mode` | `navigate` / `cors` / `no-cors` / `same-origin` | リクエストの種類 |
| `Sec-Fetch-Dest` | `document` / `script` / `image` / `empty` など | 取得しようとするリソースの種類 |
| `Sec-Fetch-User` | `?1` | ユーザーの操作（クリックなど）で始まったか |

- 2023年3月以降、主要ブラウザはすべて対応しています（MDN Baseline "Widely available"、Can I use で世界の使用率 96.9%）。
- **潜在的に信頼できる URL（HTTPS・WSS・`localhost`）へのリクエストにのみ**付きます。社内の HTTP 区間や HTTP の開発サーバーにはそもそも届きません。
- 中間プロキシやゲートウェイがヘッダーを消すことがあるため、**ヘッダーがないときのフォールバック**を必ず置きます。

サーバー方針はこうします。

1. **unsafe メソッド（`POST`・`PUT`・`PATCH`・`DELETE`）＋ `Sec-Fetch-Site: cross-site` → 403。** 攻撃者はブラウザでないクライアントでヘッダーを偽装できますが、そのクライアントにはユーザーのクッキーがないので意味がありません。
2. **`same-site` は兄弟サブドメインを信頼するかで保守的に。** 信頼する兄弟ドメインがなければ cross-site と同様に 403 で止め、あれば `Origin` がそのリストにあるか確認します。
3. **`same-origin`・`none` は通過**させつつ、CSRF トークンの検証はそのまま残します（多層防御）。もしステートレスな状態変更 API で認証が `Authorization: Bearer` だけなら CSRF 自体が成立しないので、Fetch Metadata フィルターも要りません。
4. **GET を含む安全なメソッドのトップレベルナビゲーションは許可**し、状態を変える GET は作りません。
5. **ヘッダーのないリクエスト**は `Origin`（または `Referer`）検証と CSRF トークンにフォールバックします。

### 4.3 `Origin`・`Referer` の検証

`Sec-Fetch-Site` がないときのフォールバックであり補強です。unsafe メソッドの `Origin` ヘッダーを許可オリジンのリストと完全に比較します。`Origin` がなければ `Referer` のオリジン部分を比べますが、`Referer` はポリシーで空になり得るので**なければ拒否（fail-closed）**が基本です。`Origin: null` も拒否します。`Origin` 検証はブラウザ外のクライアントには効かないので、クッキーベースのブラウザ要求に対する防御としてのみ見ます。

### 4.4 トークン — 同期トークンと署名付きダブルサブミット

- **同期トークンパターン**: サーバーがセッションにトークンを保存し、ページのフォームの hidden フィールドや `X-CSRF-TOKEN` ヘッダーで受け取って比較します。セッション単位で発行し、ログイン時に新しくします。トークンを GET の URL・Referer・ログに載せません。
- **署名付きダブルサブミットクッキー**: サーバー状態を持ちにくい場合は、トークンにセッション依存の値（セッション ID・JWT の `jti` など）を結び付けて HMAC-SHA-256 で署名した値をクッキーとリクエストのヘッダー／パラメーターの両方に送り、サーバーは**クッキーの値とリクエストの値を両方**検証します。OWASP は署名のない素朴なダブルサブミットを「推奨しない」に下げました — サブドメインや HTTP クッキー注入で偽造できるからです。
- クッキーには `Secure` と `__Host-` 接頭辞を付け、**クッキーの値だけでは認めません。** 必ずヘッダーかフォームのパラメーターで届いた値と突き合わせます。

Spring Security の既定はこうです。

- unsafe メソッドは既定で保護されます（`CsrfFilter`）。既定のリポジトリは `HttpSessionCsrfTokenRepository` で、クッキーベースの SPA なら `CookieCsrfTokenRepository.withHttpOnlyFalse()` がクッキー名 `XSRF-TOKEN`、ヘッダー `X-XSRF-TOKEN`、パラメーター `_csrf` を使います。
- `CsrfToken` は既定で**遅延読み込み**され、unsafe メソッドではなくトークンも描画しないリクエストではセッションを読みません。
- トークンのマスキングは既定で **`XorCsrfTokenRequestAttributeHandler`** が担当します。リクエストごとに乱数を混ぜ（値がリクエストごとに変わる）、応答サイズに基づく BREACH 攻撃を防ぎます。クライアントが送ったヘッダー `X-CSRF-TOKEN` / `X-XSRF-TOKEN` またはパラメーター `_csrf` の値をデコードし、保存されたトークンと比較します。
- BREACH 対策を切るには `CsrfTokenRequestAttributeHandler` を使いますが、既定値をわざわざ切る理由はありません。
- SPA でクッキーリポジトリを使うときは注意点が一つ。JS はクッキーの**平文トークン**しか見えず、マスクされた値は見えません。応答に出すときは Xor ハンドラー、リクエストから解釈するときは平文ハンドラーを使うカスタム `CsrfTokenRequestHandler` が必要です。

### 4.5 Fetch Metadata とトークンを重ねたフィルターの流れ

```mermaid
flowchart TD
  A["状態変更リクエスト<br/>POST・PUT・PATCH・DELETE"] --> B{"Sec-Fetch-Site<br/>ヘッダーあり?"}
  B -->|"なし: 除去・旧ブラウザ"| O{"Origin または Referer が<br/>許可オリジンに一致?"}
  B -->|"cross-site"| X["403 で拒否"]
  B -->|"same-site"| S{"兄弟サブドメインが<br/>信頼リストにあるか"}
  B -->|"same-origin・none"| T{"CSRF トークン<br/>一致?"}
  S -->|"いいえ"| X
  S -->|"はい"| T
  O -->|"いいえ・なし"| X
  O -->|"はい"| T
  T -->|"いいえ"| X
  T -->|"はい"| OK["コントローラーへ進む"]
```

### 4.6 Spring Security 7 の CSRF 設定と Fetch Metadata フィルター

Spring Security には Fetch Metadata を扱う内蔵フィルターがないので、`CsrfFilter` の前に小さなフィルターを一つ置きます。**トークン検証（`CsrfFilter`）は切らずにそのままにします。**

```java
public final class FetchMetadataFilter extends OncePerRequestFilter {

  private static final Set<String> SAFE_METHODS = Set.of("GET", "HEAD", "OPTIONS", "TRACE");

  private final Set<String> trustedOrigins; // 信頼する兄弟サブドメインを含む許可オリジン

  public FetchMetadataFilter(Set<String> trustedOrigins) {
    this.trustedOrigins = trustedOrigins;
  }

  @Override
  protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
      FilterChain chain) throws ServletException, IOException {
    if (SAFE_METHODS.contains(request.getMethod()) || isAllowed(request)) {
      chain.doFilter(request, response);
      return;
    }
    response.sendError(HttpStatus.FORBIDDEN.value(), "cross-site request blocked");
  }

  private boolean isAllowed(HttpServletRequest request) {
    String site = request.getHeader("Sec-Fetch-Site");
    if (site == null) {
      return originMatches(request);          // 古いブラウザ・プロキシ除去時のフォールバック
    }
    return switch (site) {
      case "same-origin", "none" -> true;     // トークン検証は CsrfFilter が続けて行う
      case "same-site" -> originMatches(request);
      default -> false;                       // cross-site
    };
  }

  private boolean originMatches(HttpServletRequest request) {
    String origin = request.getHeader("Origin");
    if (origin == null) {
      String referer = request.getHeader("Referer");
      return referer != null && trustedOrigins.stream().anyMatch(referer::startsWith);
    }
    return trustedOrigins.contains(origin);
  }
}
```

`Referer` を `startsWith` で比べると `https://app.example.com.evil.com` が通ってしまうので、実際のコードでは `URI.create(referer)` でオリジン（`scheme://host:port`）だけを取り出して完全比較します。`same-origin`・`none` を通した後は `CsrfFilter` がトークンを確認し、`same-site` は `Origin` が信頼リストにあるときだけ通して同じくトークンを確認します。

```java
@Bean
SecurityFilterChain webChain(HttpSecurity http) throws Exception {
  http
    .authorizeHttpRequests(auth -> auth.anyRequest().authenticated())
    .csrf(csrf -> csrf
        .csrfTokenRepository(CookieCsrfTokenRepository.withHttpOnlyFalse())
        .csrfTokenRequestHandler(new SpaCsrfTokenRequestHandler()))
    .addFilterBefore(new FetchMetadataFilter(Set.of(
        "https://app.example.com", "https://auth.example.com")), CsrfFilter.class)
    .headers(headers -> headers.frameOptions(frame -> frame.sameOrigin()));
  return http.build();
}

/** 応答として書き出すときは Xor、ヘッダーで受け取るときは平文で解釈する。 */
final class SpaCsrfTokenRequestHandler implements CsrfTokenRequestHandler {

  private final CsrfTokenRequestHandler plain = new CsrfTokenRequestAttributeHandler();
  private final CsrfTokenRequestHandler xor = new XorCsrfTokenRequestAttributeHandler();

  @Override
  public void handle(HttpServletRequest request, HttpServletResponse response,
      Supplier<CsrfToken> csrfToken) {
    this.xor.handle(request, response, csrfToken);
    csrfToken.get(); // 遅延トークンを今読み込んでクッキーに書き出す
  }

  @Override
  public String resolveCsrfTokenValue(HttpServletRequest request, CsrfToken csrfToken) {
    String headerValue = request.getHeader(csrfToken.getHeaderName());
    return (StringUtils.hasText(headerValue) ? this.plain : this.xor)
        .resolveCsrfTokenValue(request, csrfToken);
  }
}
```

### 4.7 CSRF の落とし穴一覧

| 落とし穴 | 結果 | 対策 |
|---|---|---|
| 状態を変える GET | `SameSite=Lax`・CSRF トークンを回避 | 状態変更は unsafe メソッドだけ |
| SPA 全体で `csrf().disable()` | クッキーセッション認証が CSRF に露出 | Bearer のステートレス API のみ解除 |
| `SameSite` 未指定 | Chromium の2分間 Lax-allowing-unsafe | 常に明示的に指定 |
| JS が `XSRF-TOKEN` クッキーをヘッダーに写すのに Xor ハンドラー | トークン不一致で 403 | `SpaCsrfTokenRequestHandler` |
| 兄弟サブドメインを same-site としてすべて許可 | サブドメイン XSS→CSRF | `Origin` 許可リスト＋トークン |
| プロキシが `Sec-Fetch-*` を除去 | ヘッダーなしで方針が効かない | `Origin`＋トークンのフォールバック |
| ログインフォームの CSRF 未保護 | ログイン CSRF（セッション固定） | `login` リクエストにもトークン |
| CSRF トークンを URL に含める | Referer・ログへ漏洩 | ヘッダー・hidden フィールドのみ |

## 5. クッキー（SameSite・CHIPS）・COOP・COEP・CORP の分離

### 5.1 クッキー属性の一覧

| 属性 | 値 | 規則 |
|---|---|---|
| `Secure` | — | HTTPS でのみ送信。`SameSite=None` なら必須 |
| `HttpOnly` | — | JS の `document.cookie` から見えない。セッション・CSRF クッキーの既定 |
| `SameSite` | `Strict` / `Lax` / `None` | `None` は `Secure` 必須。常に明示 |
| `Path` | `/` | `__Host-` 接頭辞なら必ず `/` |
| `Domain` | 省略 | 指定すると全サブドメインで共有。セッションクッキーでは**省略** |
| `Max-Age` / `Expires` | 秒 / 日付 | セッションクッキーは省略 |
| `Partitioned` | — | CHIPS。ホスト＋トップレベルサイトの二重キー。`Secure` 必須 |
| 接頭辞 | `__Host-` | `Secure` ＋ `Path=/` ＋ `Domain` なし。最も強い範囲制限 |
| 接頭辞 | `__Secure-` | `Secure` 必須 |

`Domain` を省略するとホスト限定（host-only）クッキーになり、サブドメインに同じ名前のクッキーを植えても混ざりません。だからセッションクッキーは `__Host-session=...; Path=/; Secure; HttpOnly; SameSite=Lax` のように `Domain` なしで書くのが基本です。Spring Boot では `server.servlet.session.cookie.secure=true`、`http-only=true`、`same-site=lax`（または `strict`）を明示します。既定値に任せると `SameSite` が空になり、ブラウザ既定の動作（Chromium の2分例外を含む）に依存してしまいます。

### 5.2 `SameSite` の隙間

- **`Strict`** は same-site リクエストにだけクッキーを送ります。外部リンクから来るトップレベルナビゲーションにもクッキーが付かずログイン状態が見えないので、決済・アカウント設定のような敏感な経路にだけ使うか、短時間の再入場リンクを別に用意します。
- **`Lax`** は same-site ＋ トップレベル GET ナビゲーションにクッキーを送ります。一般的な Web アプリの既定値です。
- **`None`** はクロスサイトのリクエストにも送ります。`Secure` 必須で、サードパーティのウィジェット・埋め込みでだけ使います。ブラウザの追跡制限により `SameSite=None` のクッキーがサードパーティ iframe で消えることが多いので、埋め込み用のセッションは CHIPS の `Partitioned` も併せて検討します。
- **未指定**は新しいブラウザで `Lax` として扱われますが、Chromium 系は `Set-Cookie` 後の**2分間**、トップレベルのクロスサイト POST にもクッキーを送ります。「既定が Lax だから安全」は成り立ちません。

### 5.3 CHIPS `Partitioned` クッキー

CHIPS（Cookies Having Independent Partitioned State）は、クッキーを**ホスト＋トップレベルサイト**の二重キーで保存します。`https://widget.example` が `https://shop-a.example` 内の iframe で設定したクッキーは `(widget.example, shop-a.example)` の下にだけ保存され、同じウィジェットが `https://shop-b.example` に埋め込まれると別のパーティションのクッキーを見ます。クロスサイト追跡を止めつつ、埋め込みウィジェットの状態は保つ折衷案です。

```http
Set-Cookie: widget_session=abc123; Secure; HttpOnly; SameSite=None; Path=/; Partitioned
```

- `Partitioned` は **`Secure` 必須**で、クロスサイト iframe から使うなら `SameSite=None` を併記するのが推奨されます。
- MDN では Baseline 2025年12月。トップレベル文書からも設定できますが、目的はサードパーティ埋め込みの状態維持です。
- パーティションは分かれるので、一人のユーザーがサイト A とサイト B で別々のログイン状態を持ちます。「埋め込みウィジェットで一度ログインすれば全サイトに効く」ような設計は成り立ちません。
- CSRF の観点ではクロスサイトの埋め込みでもクッキーが付き得るので、4章のトークン・Fetch Metadata の防御はそのまま維持します。

### 5.4 COOP・COEP・CORP とクロスオリジン分離

| ヘッダー | 値 | 効果 |
|---|---|---|
| `Cross-Origin-Opener-Policy` | `unsafe-none`（既定） | ウィンドウ参照を分けない |
| | `same-origin` | 同一オリジンの文書だけが同じブラウジングコンテキストグループ（BCG）を共有。`window.opener` 参照を切る |
| | `same-origin-allow-popups` | 同一オリジンは共有しつつ、`window.open()` で開いたクロスオリジンのポップアップ（`unsafe-none`）は同じ BCG を許可 |
| | `noopener-allow-popups` | 同一オリジンでも開いた文書との参照を切る |
| `Cross-Origin-Embedder-Policy` | `unsafe-none`（既定） | 制限なし |
| | `require-corp` | ページが読み込むすべてのクロスオリジンリソースに CORP か CORS が必要 |
| | `credentialless` | 資格情報なしのクロスオリジン要求として許可（条件付き） |
| `Cross-Origin-Resource-Policy` | `same-origin` / `same-site` / `cross-origin` | この応答を別オリジンの文書が `<img>`・`<script>` などで読み込めるか |

- **COOP はウィンドウ参照を切って XS-Leak（クロスオリジンのウィンドウハンドルで状態を推測する攻撃）を防ぎます。** `same-origin` は `window.open` で開いた文書との `window.opener` 参照も切ります。OAuth・決済のポップアップが `window.opener.postMessage` で結果を返す構成なら、`same-origin` ではメッセージが途切れるので **`same-origin-allow-popups`** を使います。[OAuth 2.0・OIDC と BFF](/ja/posts/oauth2-oidc-pkce-bff-design/) のリダイレクトの流れと重なる点です。
- **クロスオリジン分離（cross-origin isolated）** は `COOP: same-origin` ＋ `COEP: require-corp`（または `credentialless`）の組み合わせで有効になり、`Permissions-Policy: cross-origin-isolated=(self)` の許可リスト（既定 `self`）がその公開を制御します。この状態でだけ `SharedArrayBuffer` や高分解能の `Performance.now()`（解像度制限の解除）が使えます。[分散 ID](/ja/posts/distributed-id-uuidv7-tsid-snowflake-design/) で扱った UUID v7・TSID 生成器をブラウザで動かすのとは関係ありませんが、WASM・音声・動画エディターのように `SharedArrayBuffer` が要るツールはこの組み合わせが前提です。
- **`COEP: require-corp` はページを壊しやすい**ヘッダーです。クロスオリジンの CDN 画像・フォント・スクリプトが `Cross-Origin-Resource-Policy: cross-origin` を送るか CORS を許していなければ読み込みが遮断されます。だから必要な経路（たとえば `/editor/`）にだけ分離を有効にし、その経路が使う CDN リソースに CORP を付ける順で配備します。
- **CORP は `no-cors` の読み込み自体を止めるヘッダー**です。`same-origin` なら別オリジンの `<img>`・`<script>` がこの応答を読めません。CORS で許可された fetch には影響しません。API 応答には `same-origin`、公開 CDN アセットには `cross-origin` を明記します。

### 5.5 配備の順序と落とし穴

1. `nosniff`・`X-Frame-Options`・`Referrer-Policy`・`HSTS` → 壊れるものはないので先に。
2. CORS 許可リストの整理と `Vary: Origin` → ブラウザコンソールのエラーを監視。
3. CSP Report-Only → 違反を集計 → nonce＋`strict-dynamic` で適用。
4. `COOP: same-origin-allow-popups` → OAuth・決済ポップアップを点検。
5. `CORP` → クロスオリジン埋め込みが要る応答だけ `cross-origin`。
6. `COEP: require-corp` → 必要な経路にだけ、リソースの CORP を確認してから。

## 6. Spring Security 7・Nginx の実務設定とチェックリスト

### 6.1 一枚で見る設定例 — `SecurityFilterChain`

```java
@Configuration
@EnableWebSecurity
public class SecurityConfig {

  @Bean
  SecurityFilterChain web(HttpSecurity http) throws Exception {
    http
      .authorizeHttpRequests(auth -> auth
        .requestMatchers("/css/**", "/js/**", "/img/**").permitAll()
        .anyRequest().authenticated())
      .cors(cors -> cors.configurationSource(corsConfigurationSource()))
      .csrf(csrf -> csrf
        .csrfTokenRepository(CookieCsrfTokenRepository.withHttpOnlyFalse())
        .csrfTokenRequestHandler(new SpaCsrfTokenRequestHandler()))
      .addFilterBefore(new FetchMetadataFilter(Set.of("https://app.example.com")),
        CsrfFilter.class)
      .headers(headers -> headers
        .contentSecurityPolicy(csp -> csp
          .policyDirectives("default-src 'self'; script-src 'self'; style-src 'self'; "
              + "img-src 'self' data:; connect-src 'self'; object-src 'none'; "
              + "base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
          .reportOnly())                    // 3章の段階導入中は Report-Only
        .frameOptions(frame -> frame.sameOrigin())
        .httpStrictTransportSecurity(hsts -> hsts
          .includeSubDomains(true)
          .preload(false)
          .maxAgeInSeconds(63072000))       // 2年。preload は全サブドメインが HTTPS のときだけ
        .referrerPolicy(ref -> ref.policy(
          ReferrerPolicyHeaderWriter.ReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN))
        .permissionsPolicy(perms -> perms
          .policy("camera=(), microphone=(), geolocation=(), payment=()"))
        .crossOriginOpenerPolicy(coop -> coop.policy(
          CrossOriginOpenerPolicyHeaderWriter.CrossOriginOpenerPolicy.SAME_ORIGIN_ALLOW_POPUPS))
        .crossOriginResourcePolicy(corp -> corp.policy(
          CrossOriginResourcePolicyHeaderWriter.CrossOriginResourcePolicy.SAME_ORIGIN)));
    return http.build();
  }

  UrlBasedCorsConfigurationSource corsConfigurationSource() {
    CorsConfiguration config = new CorsConfiguration();
    config.setAllowedOrigins(List.of("https://app.example.com"));
    config.setAllowedMethods(List.of("GET", "POST", "PUT", "PATCH", "DELETE"));
    config.setAllowedHeaders(List.of("Content-Type", "X-CSRF-TOKEN"));
    config.setAllowCredentials(true);
    config.setMaxAge(1800L);
    UrlBasedCorsConfigurationSource source = new UrlBasedCorsConfigurationSource();
    source.registerCorsConfiguration("/api/**", config);
    return source;
  }
}
```

ここで `crossOriginEmbedderPolicy` はあえて入れていません。`require-corp` はクロスオリジンリソースが CORP を送らないとページを壊すので、`SharedArrayBuffer` が要る経路にだけ別設定で有効にします。

### 6.2 `application.yml` — プロキシ背後の HSTS とセッションクッキー

```yaml
server:
  forward-headers-strategy: framework   # X-Forwarded-Proto を信頼し request.isSecure() を true にする
  servlet:
    session:
      cookie:
        name: __Host-SESSION
        secure: true
        http-only: true
        same-site: lax                  # ブラウザ既定に任せず明示
        path: /
        # domain は空のまま（__Host- 接頭辞は Domain 未指定が必須）
```

`forward-headers-strategy` を忘れると、TLS をプロキシで終端した後でアプリが `request.isSecure()` を false と判定し、Spring Security の HSTS ヘッダーが出なくなり、`Secure` クッキーの設定やリダイレクト URL の生成もずれます。[TLS 1.3・mTLS と cert-manager](/ja/posts/tls-mtls-cert-manager-production-design/) のプロキシ構成と合わせて確認する部分です。

### 6.3 Nginx のヘッダー設定

```nginx
# /etc/nginx/snippets/security-headers.conf
# 注意: add_header は現在のブロックに一つでもあれば上位ブロックの値を継承しない。
add_header Strict-Transport-Security "max-age=63072000; includeSubDomains" always;
add_header X-Content-Type-Options "nosniff" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;

server {
    listen 443 ssl;
    http2 on;
    server_name api.example.com;
    server_tokens off;

    # アプリが送る同じヘッダーは隠して重複を防ぐ（エッジ所有のヘッダーのみ）
    proxy_hide_header X-Content-Type-Options;
    proxy_hide_header X-Frame-Options;

    location / {
        include /etc/nginx/snippets/security-headers.conf;
        proxy_pass http://app:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}

server {
    listen 80;
    server_name api.example.com;
    return 301 https://$host$request_uri;
}
```

- HSTS は HTTPS のサーバーブロックにだけ置きます。HTTP 応答の HSTS はブラウザが無視します。
- `always` がないと 4xx・5xx 応答でヘッダーが抜けます。
- CSP はアプリが nonce と一緒に作るので、Nginx で `add_header Content-Security-Policy` を追加しません。
- アプリのない静的サイトのときだけ Nginx が CSP を直接付けます。その場合は `default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'` 程度の静的ポリシーで十分です。
- CDN の後ろなら CDN がヘッダーを上書きしないかも確認します。[Kubernetes Gateway API](/ja/posts/kubernetes-gateway-api-design/) の HTTPRoute フィルターのように、ゲートウェイの層でもう一段ヘッダーを触る場所が挟まる場合があります。

### 6.4 配備の順序と検証コマンド

```bash
# 応答ヘッダーを一覧する（リダイレクトを追う）
curl -sSIL https://api.example.com/ | grep -iE '^(HTTP/|content-security|strict-transport|x-frame|x-content-type|referrer-policy|permissions-policy|cross-origin)'

# プリフライトが認証なしで通るか
curl -sS -i -X OPTIONS https://api.example.com/api/orders \
  -H 'Origin: https://app.example.com' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type,x-csrf-token'

# クロスサイトの状態変更リクエストが遮断されるか（ブラウザで再現）
# DevTools コンソール: fetch('https://api.example.com/api/orders', {method:'POST', credentials:'include', mode:'no-cors'})
```

- 応答に `Vary: Origin` があるか、プリフライトに `Access-Control-Allow-Origin` と `Access-Control-Allow-Credentials` が正しいオリジン値で返るかを確認します。
- CSP 違反はブラウザコンソールと `/csp-report` の収集側の両方で見ます。
- 配備後はセキュリティヘッダーの採点ツールで点数を競うより、**自社のポリシー表と応答を一行ずつ比べる**方が確実です。

### 6.5 実務チェックリスト12項目

1. 脅威モデルとヘッダーの**所有箇所**（アプリかエッジか）を決め、重複ヘッダーをなくした。
2. Spring Security の既定ヘッダー7種を保ち、静的リソースだけ `Cache-Control` を上書きする。
3. TLS プロキシの後ろで `server.forward-headers-strategy=framework` により HSTS が抜けないようにした。
4. HSTS は `max-age` 1年以上＋`includeSubDomains`、`preload` は全サブドメインが HTTPS のときだけ。
5. CORS は固定許可リストの完全一致＋`Vary: Origin`、反射・`null`・緩いパターンは禁止。
6. 認証情報付きリクエストに `*` を使わず、`allowedOriginPatterns` を使うなら `allowedOrigins` と同じくらい狭く。
7. CSP は Report-Only で違反を集めてから `nonce`＋`strict-dynamic` で適用した。
8. CSP に `object-src 'none'`・`base-uri 'none'`・`frame-ancestors 'none'` を明記した。
9. 状態変更リクエストに Fetch Metadata の遮断＋`Origin` フォールバック＋CSRF トークンを重ね、クッキーセッションなら `csrf` を切っていない。
10. クッキーは `Secure; HttpOnly; SameSite` を明示し、セッションは `__Host-` 接頭辞、クロスサイト埋め込みは `Partitioned`。
11. COOP はポップアップの流れに合わせ `same-origin-allow-popups`、COEP は必要な経路にだけ、CORP は応答ごとに指定。
12. ヘッダーの回帰チェック（curl・検査スクリプト）と CSP レポートの通知を CI・監視に入れた。

### 6.6 まとめ

セキュリティヘッダーは一度付けて終わりの設定ではなく、アプリが育つたびに一緒に見直す契約です。新しい CDN を足せば CSP の `connect-src` と CORP が付いてくる必要があり、OAuth ポップアップを入れれば COOP の値が変わり、SPA に移れば CSRF トークンハンドラーが要ります。だから順番はいつも同じです — **脅威モデル → ヘッダーの所有者 → Report-Only で観測 → 適用 → 回帰検査**。[Webhook 署名検証](/ja/posts/webhook-design/) や [HTTP キャッシュ](/ja/posts/http-caching-cdn-design/)、[エラー応答の Problem Details](/ja/posts/spring-boot-error-handling-problem-details/) のようにこの記事のヘッダーと噛み合う話題は、それぞれの記事で続けて扱っています。
