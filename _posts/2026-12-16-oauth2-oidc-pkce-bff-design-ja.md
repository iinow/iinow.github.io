---
layout: post
title: "OAuth 2.0とOIDCの実務設計：PKCE、state・nonce・iss対策、BFFパターンとSpring Security 7まで"
summary: "ソーシャルログインを入れた翌日に「他人の注文が見える」という問い合わせが来ました。OAuth 2.1が変えた既定値、コードが漏れてもトークンにさせないPKCE、攻撃別の防御4層、RFC 10017のBFFとCSRFの罠、Spring Security 7の既定値までを整理します。"
image: /img/og/oauth2-oidc-pkce-bff-design-ja.png
image_alt: "OAuth 2.0とOIDCの実務設計：PKCE、state・nonce・iss対策、BFFパターンとSpring Security 7まで"
category: 開発
lang: ja
ref: oauth2-oidc-pkce-bff-design
permalink: /ja/posts/oauth2-oidc-pkce-bff-design/
---

<dl class="facts">
  <div><dt>PKCE</dt><dd>S256</dd></div>
  <div><dt>verifier</dt><dd class="long">43~128</dd></div>
  <div><dt>防御</dt><dd>4<small>層</small></dd></div>
  <div><dt>Cookie</dt><dd class="long">__Host-</dd></div>
</dl>

## 「私のアカウントに他人の注文が見えます」

Googleログインを入れた翌日、サポートに問い合わせが届きました。「ログインしたら他の人の注文履歴が見えます」。セッションは正常で、トークンも正常で、ログにもエラーはありませんでした。利用者は**攻撃者のアカウントでログインした状態**になっていたのです。

原因は`state`パラメータでした。コールバックで`code`だけを取り出してトークンに交換し、`state`は送りも検証もしていませんでした。攻撃者は自分のブラウザでログインを開始して得た`code`を被害者に踏ませ、被害者のブラウザがそのコードを交換して攻撃者のアカウントでログインしました。被害者が注文すれば攻撃者のアカウントに積み上がります。OWASPが言う**ログインCSRF**で、OAuth 2.0の初期実装では今でも最も多い欠陥です。

同じ週に三つ、さらにありました。

1. **Implicit Grantで受け取ったアクセストークンがブラウザの履歴に残っていました。** `response_type=token`は2026年時点で既に標準から削除されたフローです。
2. **リダイレクトURIの検証が前方一致でした。** `https://app.example.com/callback.evil.com`が通っていました。
3. **BFFのプロキシがクライアントの渡したURLをそのまま呼んでいました。** 社内アドレスを入れるとそのまま応答が返ってきました。

三つとも「OAuthを入れた」ではなく「OAuthを入れたように見せた」に近いものです。この記事では**2026年の基準線**から整理し直します。

1. **OAuth 2.1とRFC 9700・RFC 10017が変えた既定値**（1章）
2. **Authorization Code + PKCE**（2章）
3. **4つの攻撃と4層の防御 — PKCE・state・nonce・iss**（3章）
4. **ブラウザアプリの構造：SPAのトークン保管かBFFか**（4章）
5. **BFFのCookieとCSRFの罠**（5章）
6. **Spring Boot 4.0 + Spring Security 7.0の実務**（6章）
7. **ソーシャルログインとアカウント連携の罠**（7章）
8. **運用チェックリスト**（8章）

## 1. OAuth 2.1とRFC 9700・RFC 10017が変えた既定値

2026年12月時点の最新ドラフトは`draft-ietf-oauth-v2-1-18`です。このドラフトは実務で積み上がった慣行を取り込み、**OAuth 2.0で「できたこと」の相当部分を「してはいけないこと」に**変えました。根拠になった文書が二つあります。

- **RFC 9700 — OAuth 2.0 Security Best Current Practice。** OAuth 2.0の仕様自体はそのままに、セキュリティ上の必須・推奨事項をBCPとしてまとめたものです。ImplicitとROPCの削除、リダイレクトURIの完全一致、PKCEの必須化はここから来ています。
- **RFC 10017 — OAuth 2.0 for Browser-Based Applications**（2026年8月、BCP 212）。ブラウザで動くアプリがトークンをどう扱うべきかを初めて標準文書として整理し、**BFF（Backend for Frontend）を標準アーキテクチャとして明記**しました。

| 項目 | OAuth 2.0（RFC 6749） | 2026年の基準（2.1 / RFC 9700） |
|---|---|---|
| Implicit Grant（`response_type=token`） | 許可 | **削除**（RFC 9700 §2.1.2） |
| ROPC（`grant_type=password`） | 許可 | **削除**（RFC 9700 §2.4） |
| PKCE | public clientの任意 | **全クライアントで必須**、`S256`のみ |
| `code_challenge_method=plain` | 許可 | **明示的に禁止** |
| `redirect_uri`の照合 | 登録値と「比較」 | **完全な文字列一致**（RFC 9700 §4.1.3） |
| トークン要求の`redirect_uri` | 必須 | **削除**（認可要求のみ） |
| クエリ文字列のBearerトークン（`?access_token=`） | 許可 | **禁止**（`Authorization`ヘッダのみ） |
| リフレッシュトークンのローテーション | 任意 | public clientでは**必須**（RFC 9700 §4.14.2） |

### 1.1 Implicitが消えた理由は「トークンを隠せないから」

Implicitはリダイレクト応答の`#`フラグメントにアクセストークンを載せて返します。フラグメントはサーバーに送られないので安全に見えますが、ブラウザの中では完全に露出します。履歴に残り、`window.location`を読むあらゆるスクリプトから見え、拡張機能・画面録画・ブラウザ同期の記録にも残ります。アクセストークンをブラウザのJavaScriptが必ず読まなければならない構造なら、フローではなく**構造のほうを変える**のが答えです（4章のBFF）。

現在はフラグメントでトークンを受け取る代わりに**Authorization Code + PKCE**を使います。コードは一度しか使えず、コードだけではトークンになりません。

### 1.2 `redirect_uri`は「完全に同じ」ときだけ通る

文字列比較の罠は部分一致です。RFC 9700 §4.1.3は、登録済みURIと要求URIが**完全に一致**しなければならないと定めています。パスの前方一致、ワイルドカード、サブドメインの許容は、いずれもオープンリダイレクトにつながります。

| 登録値 | 要求値 | 結果 |
|---|---|---|
| `https://app.example.com/callback` | `https://app.example.com/callback` | 通過 |
| `https://app.example.com/callback` | `https://app.example.com/callback/../evil` | **拒否**（完全一致ではない） |
| `https://app.example.com/callback` | `https://app.example.com/callback.evil.com` | **拒否**（前方一致だと通ってしまう） |
| `https://app.example.com/callback` | `https://app.example.com/callback?x=1` | 拒否（クエリも文字列の一部） |
| `https://app.example.com` | `https://app.example.com/anything` | 拒否（`/`まで明記する） |

運用でもう一つよく踏む罠があります。**プロキシやロードバランサの背後で、アプリが自分のアドレスを`http`と認識する**ケースです。認可サーバーには`https://...`を登録したのに、アプリが`http://...`で`redirect_uri`を作れば完全一致で落ちます。6章で扱います。

### 1.3 トークン要求から`redirect_uri`が消えた

OAuth 2.0ではトークンエンドポイントにも`redirect_uri`を送る必要がありました。2.1はこのパラメータをトークン要求から**削除**しました。認可要求で既に検証しており、二重に送ると認可サーバーの実装ごとに要求が分かれてクライアントが壊れるからです。古いライブラリが送り続けている場合、無視するサーバーもあれば400を返すサーバーもあります。結合テストで一度確認しておいてください。

## 2. Authorization Code + PKCE

PKCE（Proof Key for Code Exchange、RFC 7636）を一文で言えばこうです。**認可要求では秘密値のハッシュだけを送り、トークン要求で元の値を送って、コードと同じクライアントを結びつける。**

```mermaid
sequenceDiagram
  autonumber
  participant B as ブラウザ
  participant C as クライアントまたはBFF
  participant AS as 認可サーバー
  Note over C: code_verifier 32バイトの乱数を生成<br/>code_challenge = BASE64URL(SHA256(verifier))<br/>stateとnonceをセッションに保存
  B->>C: ログイン開始
  C-->>B: 302 認可要求<br/>client_id、redirect_uri、state、nonce、code_challenge
  B->>AS: 認可要求
  AS-->>B: ログインと同意の画面
  B->>AS: ユーザー認証
  AS-->>B: 302 コールバック<br/>code、state、iss
  B->>C: コールバック処理
  C->>C: stateをセッションの値と比較
  C->>C: issをメタデータのissuerと文字列比較
  C->>AS: トークン要求<br/>codeとcode_verifierとクライアント認証
  AS->>AS: 保存したchallengeとSHA256(verifier)を比較
  AS-->>C: access_token、id_token、refresh_token
  C->>C: id_tokenを検証<br/>署名、iss、aud、exp、nonce
  C-->>B: __Host-セッションCookieのみ発行
```

### 2.1 `code_verifier`は43〜128文字、32バイトの乱数から作る

仕様のルールは単純です。

- `code_verifier`は`[A-Za-z0-9-._~]`の43〜128文字
- `code_challenge = BASE64URL(SHA256(ASCII(code_verifier)))`
- `code_challenge_method`は`S256`（2.1では`plain`を禁止）

32バイトをCSPRNGで取り出してbase64urlにすると、パディングなしでちょうど43文字になります。推奨長の下限はここから来ています。

```java
byte[] bytes = new byte[32];
new SecureRandom().nextBytes(bytes);
String verifier = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes); // 43文字
String challenge = Base64.getUrlEncoder().withoutPadding().encodeToString(
    MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII)));
```

Spring Securityを使えばこのコードを自分で書く必要はほとんどありません。6章で見るとおり、**Spring Security 7.0はすべての`authorization_code`クライアントでPKCEを既定で有効にします。**

### 2.2 PKCEが防げること、防げないこと

PKCEはコード窃取を「コードを無価値にする」ことで防ぎます。攻撃者が`code`を横取りしても`code_verifier`を知らなければトークン要求は失敗します。

ただし万能ではありません。

- **セッションに結びつける役割はありません。** 攻撃者が自分の`code`と自分の`verifier`を被害者のブラウザに注入すれば（コードインジェクション）、PKCE検証は通ってしまいます。それを止めるのが`nonce`です。
- **認可サーバーが実際に検証する必要があります。** 古い認可サーバーは`code_challenge`を受け取って無視することがあります。連携時に「challengeなしでコードを交換すると失敗するか」を一度確認してください。

### 2.3 実務の罠を三つ

1. **認可要求のたびに新しい`verifier`。** 使い回すと、一度漏れたverifierが以後のすべてのフローで有効になります。
2. **セッション（または署名付きCookie）に結びつけて保存。** `localStorage`に置くとXSSの前でPKCEの利点が消えます。サーバーセッションか`__Host-`Cookieに入れ、コールバックで一度使ったら消します。
3. **失敗を握りつぶさない。** `code_verifier`の不一致は400 `invalid_grant`で返ります。これを「ログイン失敗」に丸めると、設定ミスを何か月も見つけられません。

## 3. 4つの攻撃と4層の防御 — PKCE・state・nonce・iss

4つのパラメータは似ていますが、**防ぐ攻撃が違い、検証する主体と時点も違います。** ここを区別しないと「PKCEを入れたから`state`は要らない」という判断が出てきます。

| 攻撃 | 狙うもの | 防御 | 検証主体・時点 |
|---|---|---|---|
| **Authorization Code Interception** | リダイレクトの`code`を奪って交換 | **PKCE**（`S256`） | 認可サーバー・発行前 |
| **Authorization Code Injection** | 攻撃者の`code`を被害者セッションに注入 | **PKCE**（ASで先に遮断）+ **`nonce`**（クライアントで事後検証） | AS・クライアント（ID Token受領後） |
| **Login CSRF** | 被害者を攻撃者アカウントでログインさせ入力物を奪う | **`state`**をセッションに束縛 | クライアント・交換前のコールバック |
| **Mix-up Attack** | 複数の認可サーバー環境で別のASへコードを送る | **`iss`**（RFC 9207） | クライアント・コールバック時 |

```mermaid
flowchart TB
  A["攻撃者が狙うもの"] --> B{"何を盗むか"}
  B -->|"リダイレクトのcode"| C["PKCE<br/>verifierなしでは交換失敗"]
  B -->|"攻撃者自身のcode"| D["セッションに束縛したstate<br/>とnonceの事後検証"]
  B -->|"利用者のログイン状態"| E["stateのトランザクション束縛<br/>ログインCSRFを遮断"]
  B -->|"複数AS間のcode"| F["RFC 9207 iss<br/>メタデータissuerと比較"]
  C --> G["認可サーバーが先に遮断"]
  D --> H["クライアントがID Tokenのnonceを確認"]
  E --> I["コールバックで不一致なら400"]
  F --> J["issを文字列比較してから交換"]
```

### 3.1 `state` — ログインCSRFの唯一の防御

`state`は**認可要求とコールバックを同じトランザクションに結びつける値**です。ルールは三つ。

- 要求ごとに新しい乱数（128ビット以上）を作り、利用者セッション（または署名付きCookie）に保存します。
- コールバックで**コードを交換する前に**比較します。交換後に比較しては遅いです。
- 比較は定数時間で行い、失敗したら400で終わらせます。「無視して続行」があれば`state`がないのと同じです。

`state`に**平文の機微情報を入れないでください。** 戻り先（`returnTo=/orders/42`）程度は構いませんが、そのパスもサーバー側で許可リスト検証をしないとオープンリダイレクトになります。`scope`も同様です。クライアントが`scope`を改ざんして権限を広げようとする試み（`scope`改ざん）は認可サーバーが防ぐべきですが、クライアントも受け取ったトークンの`scope`を確認すべきです。

### 3.2 `nonce` — OIDCのみ、そして事後検証

`nonce`はOIDCのパラメータです。認可要求に入れると、認可サーバーが**ID Tokenの`nonce`クレームにそのまま返して**くれます。クライアントはID Tokenを受け取ったあと署名を検証し、`nonce`が自分のセッション値と一致するか確認します。

PKCEとの違いが重要です。**PKCEは認可サーバーがトークンを発行する前に止め、`nonce`はクライアントがトークンを受け取ったあとに止めます。** そのため、コードインジェクションのように「正しく発行されたトークンが別のセッションに入ってくる」攻撃には`nonce`の事後検証が必要です。`nonce`は一度使ったら捨てます。

`nonce`は`openid`スコープがあるときだけ意味を持ちます。純粋なOAuth 2.0（`openid`なし）にはID Tokenがないので`nonce`もありません。その場合のコードインジェクション対策はPKCEとセッション束縛に依存します。

### 3.3 `iss` — 複数の認可サーバーでのmix-up

Mix-up攻撃は**認可サーバーが二つ以上**あるときに成立します。たとえば社内IdPと外部IdPを併用するアプリで、攻撃者が被害者のフローを自分のIdP側に混ぜ、コードを別のASへ届けさせます。

RFC 9207は認可応答に**`iss`パラメータ**を入れることを定義しました。クライアントはメタデータの`issuer`値と**単純な文字列比較**で確認すれば済みます。対応しているかはメタデータの`authorization_response_iss_parameter_supported: true`で分かります。

```json
{
  "issuer": "https://idp.example.com",
  "authorization_endpoint": "https://idp.example.com/oauth2/authorize",
  "token_endpoint": "https://idp.example.com/oauth2/token",
  "authorization_response_iss_parameter_supported": true
}
```

対応していない認可サーバーだけを使うなら`iss`検証は省けますが、**その事実を設定に残してください。** 後からIdPをもう一つ足す瞬間が危険です。

## 4. ブラウザアプリの構造 — SPAのトークン保管かBFFか

ここからは「どのパラメータを検証するか」ではなく**トークンをどこに置くか**の問題です。RFC 10017がこの議論を整理しました。

### 4.1 RFC 10017がBFFに与えた三つの責務

BFFはフロントエンドの一部としてサーバーで動くコンポーネントです。標準文書が挙げる責務は三つ（§6.1）。

1. **Confidential Clientとして認可サーバーと通信する。** クライアント資格情報はサーバーが持ち、ブラウザはフローを開始するだけです。
2. **アクセス・リフレッシュトークンをCookieセッションに結びつけて保管し、ブラウザに露出しない。**
3. **リソースサーバーへの要求をプロキシし、セッションCookieを外してアクセストークンを付けて転送する。**

XSSが起きてもトークンがない、という点が核心です。攻撃者は依然として利用者のブラウザからBFFへ要求を送れますが、`HttpOnly`Cookieは読めないため「クライアントハイジャック」が「セッションハイジャック」に拡大しません。

```mermaid
flowchart TB
  A["ブラウザSPA<br/>トークンなし"] -->|"fetch /api/orders<br/>と__Host-セッションCookie"| B["BFF<br/>Confidential Client"]
  B --> C{"セッションは有効か"}
  C -->|"いいえ"| D["401とログイン開始"]
  C -->|"はい"| E["セッションCookieを除去<br/>Authorization Bearerを付与"]
  E --> F{"アウトバウンド許可リスト<br/>ホスト・パス・メソッド"}
  F -->|"不一致"| G["403で拒否"]
  F -->|"一致"| H["リソースサーバー"]
  H -->|"200"| B
  B -->|"応答本文のみ"| A
  C -->|"トークン失効"| I["refresh_tokenで再発行<br/>失敗ならセッション破棄"]
  I --> E
```

### 4.2 三つの保管場所の比較

| | `localStorage` | メモリ + Cookie | BFF |
|---|---|---|---|
| XSS発生時のトークン | 即座に奪取 | タブが生きている間は露出 | **トークン自体がない** |
| 再読み込みの維持 | 容易 | 難しい（再ログイン・静かな更新） | 容易 |
| CSRFの露出 | なし（Cookie未使用） | あり | **あり — 設計で防ぐ** |
| 複数タブ・複数端末 | 容易 | 難しい | 容易 |
| バックエンド費用 | なし | なし | プロキシ層が一つ増える |
| リソースサーバーのCORS | 必要 | 必要 | **不要**（同一オリジン） |

最後の行が実務でBFFを選ぶ理由でもあります。BFFを置けばブラウザは自オリジンの`/api/*`だけを呼び、リソースサーバーはCORSを開かずに済みます。代わりに**プロキシが攻撃面**になり（5章）、CSRF防御を自分で設計しなければなりません。

### 4.3 BFFが不要な場合

すべてのサービスにBFFが必要なわけではありません。

- **トークンをサーバーだけで使う伝統的なWebアプリ**（セッションCookie + サーバーサイドレンダリング）は既にその構造です。
- **有効期間が非常に短く範囲の狭い公開API呼び出し**はブラウザから直接呼んでも構いません。ただしその場合もPKCEと正確なリダイレクトURIは必須です。
- **モバイルアプリ**はブラウザではなくOSの安全な保管領域を使います。RFC 8252（ネイティブアプリ）の領域で、この記事の範囲外です。

判断基準は一つです。**そのトークンが漏れたら何ができるか。** 決済・個人情報・管理者機能が関わるならBFFを既定にし、静的コンテンツの閲覧程度ならSPAからの直接呼び出しも選択肢になります。

## 5. BFFのCookieとCSRFの罠

BFFはトークンをブラウザから消した代わりに**セッションCookie**をブラウザに置きます。そのCookieがすなわち認証なので、Cookieの安全性が認証の安全性になります。

### 5.1 Cookie属性（§6.1.3.2）

| 属性 | 値 | 理由 |
|---|---|---|
| `Secure` | **MUST** | 平文HTTP送信を遮断 |
| `HttpOnly` | **MUST** | JavaScriptから読めなくする |
| `SameSite` | `Strict`（SHOULD） | クロスサイト要求に送らない |
| `Path` | `/`（SHOULD） | パスごとの抜けを防ぐ |
| `Domain` | **設定しない**（SHOULD NOT） | サブドメインと共有しない |
| 名前の接頭辞 | `__Host-`を推奨 | サブドメインが上書きできない |
| クライアントサイドセッション | **暗号化**を推奨 | トークンがCookieに平文で残らない |

`Domain`を空にし`__Host-`接頭辞を使うと、Cookieはそのホストだけに結びつきます。サブドメインが一つ破られても（`foo.example.com`のXSS）、セッションCookieを上書きしたり読んだりできません。サーバーサイドセッションではなく**トークンをCookieに入れるクライアントサイドセッション**を選ぶなら、Cookie暗号化は選択肢ではなく既定にしてください。

### 5.2 `SameSite=Strict`が破られる条件

`SameSite`は「サイト」を**eTLD+1**（登録可能ドメイン）で判断します。`example.com`と`app.example.com`は同じサイトです。したがって**同じeTLD+1の中に別のアプリがあると**、`Strict`Cookieがそのアプリの要求に付いて出ていきます。

- `marketing.example.com`にXSSがあれば、`app.example.com`のBFFへCookie付きのPOSTを送れます。
- 顧客ごとにサブドメインを配るSaaSでは、この危険が常態になります。
- 社内Wikiやブログを同じドメインに置く構成も同じ問題を作ります。

RFC 10017 §6.1.3.3が**`Strict`だけで済ませず、CSRF防御を別に実装**するよう求めている理由です。

### 5.3 CORSだけを信じるとbodyless POSTが通る

CORSをCSRF防御に使う発想はもっともらしく見えます。クロスオリジン要求はpreflightを通り、サーバーが承認しなければブラウザが止めます。問題は**preflightが省略される要求**です。

- メソッドが`GET`・`HEAD`・`POST`
- ヘッダがCORS-safelisted（`Accept`や一部の`Content-Type`値など）
- `Content-Type`が`application/x-www-form-urlencoded`・`multipart/form-data`・`text/plain`

この条件を満たすとブラウザは**要求をそのまま送り**、応答をスクリプトに渡さないだけです。サーバー側ではすでに実行されています。たとえば`POST /api/logout`や`POST /api/orders/42/cancel`が本文なしで動くなら、攻撃者は`<form>`一つでそれを送れます。

対策は二つを併用します。

1. **カスタム要求ヘッダを強制する。** `X-Requested-With: XMLHttpRequest`のようなヘッダを全要求に要求すれば、それを付けるクロスオリジン要求は**必ずpreflight**を起こします。BFFはこのヘッダがない要求を拒否しなければなりません（名前は自由ですが、検査は必須）。
2. **CSRFトークンを併用する。** Spring Securityの`CookieCsrfTokenRepository`のように発行・検証します。フォームベースのフローが混在するならこちらが確実です。

```java
http
  .csrf(csrf -> csrf
      .csrfTokenRepository(CookieCsrfTokenRepository.withHttpOnlyFalse())
      .ignoringRequestMatchers("/actuator/**"))
  .authorizeHttpRequests(a -> a
      .requestMatchers("/api/**").authenticated()
      .anyRequest().permitAll());
```

`withHttpOnlyFalse()`を使うのは、SPAがトークンCookieを読んでヘッダに戻す必要があるからです。そのCookieにはセッションではなく**CSRFトークンだけ**が入るべきです。

### 5.4 動的プロキシはそれ自体がSSRFになる

BFFの三つ目の責務が「リソースサーバーへのプロキシ」ですが、これを**クライアントが渡したURLで行うと**BFFがそのままSSRFの道具になります。

- `GET /api/proxy?url=http://169.254.169.254/latest/meta-data/` — クラウドのメタデータ
- `GET /api/proxy?url=http://localhost:8080/actuator/env` — 内部の管理エンドポイント
- `GET /api/proxy?url=http://10.0.0.5:5432` — 内部ネットワークのスキャン

RFC 10017も「アウトバウンド要求を厳しく統制し、転送前に宛先ホストを検証せよ」と要求しています。実装ルールは次のとおりです。

1. **クライアントはパスだけを渡す。** ベースURLはサーバー設定から来ます（`/api/orders/**` → `https://orders.internal`）。
2. **ルート単位の許可リスト**を置き、ホスト・パス接頭辞・メソッドをまとめて検証します。
3. **リダイレクトを追わない。** 3xxはそのまま502で返します。追うと許可リストが無意味になります。
4. **要求からCookieを除去し、許可したヘッダだけを転送する。** クライアントの`Cookie`がリソースサーバーに漏れるとセッション固定になります。
5. **応答ヘッダも検査する。** `Set-Cookie`をそのまま流すと、リソースサーバーのCookieがBFFのオリジンに植えられます。

```java
record Route(String baseUrl, List<String> pathPrefixes, Set<HttpMethod> methods) {}

String resolve(Route route, String path, HttpMethod method) {
    if (!route.methods().contains(method)) throw new ForbiddenException();
    if (route.pathPrefixes().stream().noneMatch(path::startsWith)) throw new ForbiddenException();
    if (path.contains("..") || path.contains("//")) throw new ForbiddenException();
    return route.baseUrl() + path;   // ホストは絶対にクライアント入力から取らない
}
```

## 6. Spring Boot 4.0 + Spring Security 7.0の実務

### 6.1 スターターの名前が変わった

Spring Boot 4.0でOAuth2クライアントのスターターが改名されました。

| Boot 3.x | Boot 4.0 |
|---|---|
| `spring-boot-starter-oauth2-client` | **`spring-boot-starter-security-oauth2-client`** |
| `spring-boot-starter-oauth2-resource-server` | `spring-boot-starter-security-oauth2-resource-server` |

新しいスターターは`spring-boot-starter-security`と`spring-boot-security-oauth2-client`を含みます。依存関係をそのままにしてBootだけ上げると、「クラスがない」ではなく**自動設定が静かに落ちたままアプリが起動します。** アップグレードのチェックリストに入れてください。

### 6.2 `requireProofKey`の既定値が`true`になった

Spring Security 7.0の変更のうち、この記事で最も実務的な項目です（イシュー`#17507`）。**すべての`authorization_code`クライアントで`ClientRegistration.ClientSettings.requireProofKey`の既定値が`true`**になりました。Confidential Clientも例外ではありません。

意味はこうです。

- 何も設定しなくても**PKCE（`S256`）が自動で付きます。**
- PKCEに対応していない古い認可サーバーに繋ぐと**ログインが即座に壊れます。** 認可サーバーが`code_challenge`を無視するか、トークン要求の`code_verifier`を拒否するからです。
- その場合は次のように**コードで**切ります。`application.yaml`に対応する単純なプロパティはありません。

```java
ClientRegistration legacy = ClientRegistration.withRegistrationId("legacy-idp")
    .clientId(props.clientId())
    .clientSecret(props.clientSecret())
    .authorizationGrantType(AuthorizationGrantType.AUTHORIZATION_CODE)
    .redirectUri("{baseUrl}/login/oauth2/code/{registrationId}")
    .authorizationUri("https://legacy.example.com/oauth/authorize")
    .tokenUri("https://legacy.example.com/oauth/token")
    .clientSettings(ClientRegistration.ClientSettings.builder()
        .requireProofKey(false)      // 古い認可サーバー用の逃げ道
        .build())
    .build();
```

`requireProofKey(false)`は**一時的な措置**としてだけ使ってください。その認可サーバーを置き換える計画をチケットに残し、できれば`S256`対応を依頼するほうがよいです。OAuth 2.1の基準では、PKCEなしの`authorization_code`はもはや安全なフローではありません。

### 6.3 `nonce`はスコープに`openid`があると自動で付く

`DefaultOAuth2AuthorizationRequestResolver`は、**要求スコープに`openid`が含まれていると**`nonce`を自動生成して認可要求に入れ、そのハッシュをセッションに保存します。コールバックではID Tokenの`nonce`クレームをその値と比較します。

したがって二点を確認します。

- **`scope`に`openid`を入れたか。** `profile email`だけだとOIDCではなくOAuth 2.0として動き、`nonce`もID Token検証も行われません。
- **`OidcUserService`と`DefaultOAuth2UserService`を区別したか。** `openid`スコープがあれば`OidcUserService`がID Tokenを検証し、なければ`DefaultOAuth2UserService`が`userinfo`エンドポイントを呼びます。取り出す属性名が異なります（`sub`と`id`）。

```yaml
spring:
  security:
    oauth2:
      client:
        registration:
          google:
            client-id: ${GOOGLE_CLIENT_ID}
            client-secret: ${GOOGLE_CLIENT_SECRET}
            scope: openid, profile, email
            redirect-uri: "{baseUrl}/login/oauth2/code/{registrationId}"
        provider:
          google:
            issuer-uri: https://accounts.google.com
server:
  forward-headers-strategy: framework
```

### 6.4 プロキシの背後で`redirect_uri`がずれるとき

ロードバランサやイングレスの背後で、アプリが`http://internal-host:8080`を自分のアドレスと認識すると、`{baseUrl}`がその値で埋まり`redirect_uri`が登録値と変わります。完全一致検証では即`redirect_uri_mismatch`です。

```mermaid
flowchart TB
  A["GET /oauth2/authorization/google"] --> B["OAuth2AuthorizationRequestRedirectFilter"]
  B --> C["DefaultOAuth2AuthorizationRequestResolver<br/>openidスコープならnonceを生成し保存"]
  C --> D["code_challengeを自動生成<br/>requireProofKeyの既定はtrue"]
  D --> E["302 認可サーバー<br/>redirect_uriはbaseUrl基準"]
  E --> F["GET /login/oauth2/code/google<br/>codeとstateを受信"]
  F --> G{"stateがセッション値と一致するか"}
  G -->|"不一致"| H["OAuth2AuthorizationRequestNotFound<br/>400"]
  G -->|"一致"| I["トークン交換<br/>code_verifierを添付"]
  I --> J{"スコープにopenidがあるか"}
  J -->|"はい"| K["OidcUserService<br/>署名・iss・aud・exp・nonceを検証"]
  J -->|"いいえ"| L["DefaultOAuth2UserService<br/>userinfoを呼ぶ"]
  K --> M["SecurityContextとセッションに保存"]
  L --> M
```

解決は二行です。`server.forward-headers-strategy=framework`でプロキシヘッダを信頼し、プロキシが実際に`X-Forwarded-Proto`と`X-Forwarded-Host`を渡すようにしてください。ヘッダを渡さなければ設定を変えても変わりません。多段プロキシなら`server.tomcat.remoteip.internal-proxies`も確認します。ヘッダを誰でも偽造できる区間があると、逆にオープンリダイレクトになります。

## 7. ソーシャルログインとアカウント連携の罠

トークンが安全でも、**アカウントを誤って統合すると**セキュリティ事故になります。

### 7.1 メールで自動統合しない

「Googleから来たメールが既存アカウントと同じだから統合しよう」は便利に見えて危険です。

- 認可サーバーがメールを**検証していない可能性があります。** 一部のIdPは登録直後の未検証アドレスを`email`クレームに入れます。
- 利用者がメールアドレスを変更できるIdPもあります。検証なしで統合すると**アカウント乗っ取り**になります。
- 企業テナントでドメインメールを再割り当てすると、元社員のアカウントが新入社員のアカウントに繋がります。

自動統合するなら最低二点を確認します。

1. **`email_verified: true`**（またはIdPごとの同等クレーム）が明示されているか。
2. **既存アカウントのメールも検証済み**か。片方だけ検証済みなら統合しないでください。

未検証のメールなら統合せず、**「このメールは既に登録されています。そのアカウントでログインしてから連携してください」**と案内するほうが安全です。

### 7.2 `(provider, provider_user_id)`のユニークキーで設計する

連携の基準はメールではなく、**認可サーバーが発行する不変の識別子**です（`sub`またはprovider別のuser id）。

```sql
CREATE TABLE user_identities (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id          bigint NOT NULL REFERENCES users (id),
  provider         text    NOT NULL,           -- google, kakao, github ...
  provider_user_id text    NOT NULL,           -- sub / id
  email            text,
  email_verified   boolean NOT NULL DEFAULT false,
  linked_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_user_identities_provider_user UNIQUE (provider, provider_user_id)
);

CREATE INDEX ix_user_identities_user ON user_identities (user_id);
```

この設計の利点は三つです。

- 一人の利用者に複数のproviderを付けられます（1:N）。
- 同じproviderで同じ人が二重登録できません（ユニーク制約）。
- メールは**表示と検索のため**の項目になり、統合判断の根拠ではなくなります。

### 7.3 よくある状況

- **providerごとにメールが違う。** 同じ人がGoogleでは会社のメール、GitHubでは個人のメールを使います。`users`にメールのユニーク制約を置くと二度目の登録が失敗します。
- **providerが`sub`を変える。** 原則は不変ですが、アプリを削除して再登録すると変わるIdPがあります。「ログインできない」問い合わせの原因になるので、`sub`変更時の再連携手順を文書に残してください。
- **退会後の再登録。** 退会時に`user_identities`の行を消すと同じ`sub`で再登録できます。逆に「退会後30日は再登録不可」という方針なら、行を残して状態で管理する必要があります。
- **連携の解除。** 最後のログイン手段を消すと締め出されます。解除前に残る手段が一つ以上あるか確認してください。

## 8. 運用チェックリスト

- [ ] 認可要求に**`state`**を入れ、コールバックで**コード交換の前に**比較しているか。失敗は400か。
- [ ] **PKCE（`S256`）**を全クライアントで使っているか。`plain`が残っていないか。
- [ ] `code_verifier`を要求ごとに新しく作り、セッション（または`__Host-`Cookie）に結びつけたか。
- [ ] **`openid`スコープ**を入れて`nonce`検証が実際に動いているか。ID Tokenの`nonce`を確認しているか。
- [ ] 複数の認可サーバーがあるなら**RFC 9207 `iss`**を検証しているか。未対応ならその事実が設定に残っているか。
- [ ] `redirect_uri`が**完全な文字列一致**か。前方一致・ワイルドカード比較がないか。
- [ ] プロキシの背後で`{baseUrl}`が`https`で作られるか（`forward-headers-strategy`）。
- [ ] トークンがブラウザのストレージにないか。あるなら理由と有効期限が明確か。
- [ ] BFFのCookieが`Secure`・`HttpOnly`・`SameSite=Strict`・`Path=/`・`Domain`未設定・`__Host-`接頭辞か。
- [ ] `SameSite`だけを信じず、**CSRFトークンまたはカスタムヘッダ**を検証しているか。
- [ ] 動的プロキシに**ホスト・パス・メソッドの許可リスト**があり、リダイレクトを追わないか。
- [ ] Spring Boot 4に上げたなら**スターター名**と**`requireProofKey`の既定値**を確認したか。
- [ ] リフレッシュトークンが**ローテーション**し、再利用検知時にファミリを破棄しているか。
- [ ] アカウント統合が**`email_verified`**を確認しているか。`(provider, provider_user_id)`のユニーク制約があるか。
- [ ] ログアウトが**認可サーバーのセッションまで**終わらせるか（RP-initiated logout）、BFFセッションだけ消すのかを文書化したか。

## まとめ

OAuthの事故の多くは暗号が弱いからではなく、**検証を一つ落としたから**起きます。この記事の事故もそうでした。`state`を一行送らず、`redirect_uri`を前方一致で比べ、プロキシがクライアントのURLをそのまま呼んでいました。三つともコード一行から始まります。

2026年の基準線はこう整理できます。

1. **コードはコードにすぎない。** PKCEがなければコード一つがトークンになります。
2. **PKCEは認可サーバーが止め、`nonce`はクライアントが止める。** 互いの代替にはなりません。
3. **`state`はセッションに結びついて初めて意味を持つ。** 検証しない`state`はないのと同じです。
4. **ブラウザにトークンを置かないことが最も強いXSS防御です。** RFC 10017がBFFを標準とした理由です。
5. **BFFは無料ではありません。** Cookieの安全性、CSRF、プロキシの許可リストを一緒に設計する必要があります。

ここまでできて初めて「ログインできる」ではなく「安全にログインできる」になります。その次に載せるのがリフレッシュトークンのローテーションと無効化です。この流れは[JWT認証とRefresh Token Rotationの実務設計](/ja/posts/jwt-refresh-token-design/)に続き、認証失敗の応答は[RFC 9457 Problem Details](/ja/posts/spring-boot-error-handling-problem-details/)で揃えると一貫します。BFFが外部への要求を作るなら[Webhook実務設計](/ja/posts/webhook-design/)のSSRFの節も参考になります。

関連記事：[JWT認証とRefresh Token Rotation](/ja/posts/jwt-refresh-token-design/)、[Spring Bootの例外処理とRFC 9457 Problem Details](/ja/posts/spring-boot-error-handling-problem-details/)、[Webhook実務設計](/ja/posts/webhook-design/)、[タイムアウトとコネクションプール](/ja/posts/timeout-and-connection-pool-design/)、[OpenTelemetry分散トレーシング](/ja/posts/opentelemetry-distributed-tracing-design/)、[Kubernetes Probeとリソース制限](/ja/posts/k8s-probes-and-resources-design/)。
