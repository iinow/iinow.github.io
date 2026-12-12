---
layout: post
title: "JWT認証とRefreshTokenRotationの実務設計：保存先・再利用検知・即時失効とSpringSecurity7"
summary: "RefreshTokenをlocalStorageに置くとXSS一度でセッション全体が渡ります。__Host-クッキーによる隔離、RFC9700の回転と再利用検知、Redisでの即時失効、JWKSの無停止鍵ローテーション、SpringSecurity7の検証器の罠まで整理します。"
image: /img/og/jwt-refresh-token-design-ja.png
image_alt: "JWT認証とRefreshTokenRotationの実務設計：保存先・再利用検知・即時失効とSpringSecurity7"
category: 開発
lang: ja
ref: jwt-refresh-token-design
permalink: /ja/posts/jwt-refresh-token-design/
---

<dl class="facts">
  <div><dt>アクセストークン</dt><dd>10<small>分</small></dd></div>
  <div><dt>リフレッシュトークン</dt><dd>14<small>日</small></dd></div>
  <div><dt>clockSkew 既定</dt><dd>60<small>秒</small></dd></div>
  <div><dt>RFC 9700</dt><dd>2025.01</dd></div>
</dl>

## 「ログアウトしたのに、そのトークンは30日間生きていた」

ログアウト機能をリリースしたチームがありました。ボタンは正しく動きました。押すと画面はすぐにログインページへ戻り、再読み込みしても入れません。

しかしそのログアウトが消したのは**そのブラウザの画面と保存領域だけ**でした。すでに発行済みのアクセストークンは`exp`まで有効で、リフレッシュトークンは30日の寿命をそのまま享受していました。トークンが漏れた経路があるなら、ログアウトは何も止めていません。

JWTを使うシステムで実際に事故が起きる地点は、署名検証ではありません。ほとんどは次の三つです。

1. **どこに保存したか** — XSS一行でアクセス・リフレッシュの両方が渡る構造か
2. **回転と再利用を見ているか** — 盗まれたリフレッシュトークンが静かに使い続けられていないか
3. **切れるか** — ログアウト・パスワード変更・端末紛失の瞬間に、発行済みトークンを殺せるか

この記事はその三つを順に扱います。続いて無停止の鍵ローテーション（JWKSと`kid`）、そしてSpring Security 7で公式ドキュメントの例をそのまま使うと検証器が静かに抜け落ちる罠まで整理します。キャッシュ無効化は[Redisキャッシュの実務設計](/ja/posts/redis-cache-design/)、重複リクエストは[API冪等キーの実務設計](/ja/posts/idempotency-key-design/)、再発行エンドポイントの保護は[API Rate Limitingの実務設計](/ja/posts/api-rate-limiting-design/)で詳しく扱っています。

## 1. 保存先が攻撃面を決める

### 1.1 localStorageはセッションを丸ごと預ける選択

最もよくある実装はこれです。

```javascript
// よくある実装
localStorage.setItem('accessToken', accessToken);
localStorage.setItem('refreshToken', refreshToken);
```

`localStorage`と`sessionStorage`は同一オリジンの**すべてのJavaScriptから読めます**。つまりXSSの脆弱性が一つでもあれば、

- 攻撃者は`localStorage.getItem('refreshToken')`の一行で14日分の鍵を得ます。
- アクセストークンは10分で切れますが、リフレッシュトークンがあれば14日間、10分のトークンを無限に発行し直せます。
- タブを閉じても、ブラウザを再起動しても残ります。

よくある反論が「CSPを張っている」です。CSPは優れた防御ですが、保存先の選択ミスを相殺する装置ではありません。**XSSが一度でも成立すればセッションが渡る構造**を先に消し、CSPはその上に載せる層と考えるのが順序です。

### 1.2 クッキーに移すとCSRFが生まれる

リフレッシュトークンをクッキーに入れれば、JavaScriptからは読めなくなります。代わりにブラウザが**自動で**クッキーを付けるため、別サイトがユーザーのブラウザにリクエストを送らせるCSRFが開きます。

つまりクッキーへの移行は「XSSの持ち出しを止める代わりにCSRFを管理する」交換です。管理は属性の組み合わせで行います。

```http
Set-Cookie: __Host-rt=8f3c...; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=1209600
```

- `HttpOnly` — `document.cookie`から見えません。持ち出しを防ぎます。
- `Secure` — HTTPSでのみ送信されます。
- `SameSite=Lax` — クロスサイトの`POST`には付きません。`Strict`ではなく`Lax`にするのは、外部リンクから来たときもログイン状態を保つためです。
- `__Host-`接頭辞 — `Secure`、`Path=/`、`Domain`なし、HTTPSでの設定という四条件をすべて満たさないとブラウザが受け取りません。サブドメインによる**cookie tossing**を防ぐ実効的な仕掛けです。
- `Max-Age` — ブラウザがクッキーを捨てる時期。サーバー側のリフレッシュトークン失効とは別なので、両方を管理します。

注意点が二つあります。第一に、`__Host-`は`Path=/`を強制するため「`/auth/refresh`にだけ送る」ようには狭められません。クッキーの`Path`はセキュリティ境界ではなく送信範囲のヒントなので、狭めるより`__Host-`でホストに固定する利得が大きいです。第二に、`SameSite`未指定時に`Lax`を既定とするブラウザは、**クッキーを設定してから2分以内のクロスサイト`POST`にはクッキーを付けます**（Lax-allowing-unsafe）。再発行レスポンス直後の2分はCSRFの窓が残るということで、再発行エンドポイントには`Origin`検証を別途置くのが安全です。

```java
// 再発行エンドポイントでOriginを直接確認する
@Component
class RefreshOriginFilter extends OncePerRequestFilter {

    private final Set<String> allowed = Set.of("https://app.example.com");

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        if ("POST".equals(req.getMethod()) && "/auth/refresh".equals(req.getRequestURI())) {
            String origin = req.getHeader("Origin");
            if (origin != null && !allowed.contains(origin)) {
                res.sendError(HttpServletResponse.SC_FORBIDDEN);
                return;
            }
        }
        chain.doFilter(req, res);
    }
}
```

ブラウザが付ける`Sec-Fetch-Site: cross-site`も同じ判断に使えます。ただし`Sec-Fetch-*`はブラウザが送る値で、ブラウザ以外のクライアント（モバイルアプリ、サービス間呼び出し）にはありません。**ブラウザ用の経路とAPIクライアント用の経路を分け**、ブラウザ経路にだけクッキーと`Origin`検証を適用する構成がすっきりします。

### 1.3 三つの組み合わせ

| | アクセス: メモリ<br>リフレッシュ: `localStorage` | アクセス: メモリ<br>リフレッシュ: `__Host-`クッキー | BFF<br>（トークンはサーバー側） |
|---|---|---|---|
| XSSによるリフレッシュ持ち出し | 可能 | 不可（読み取り基準） | 不可 |
| XSSによるリクエスト偽造 | 可能 | 可能 | 可能 |
| CSRF | なし | `SameSite`と`Origin`検証が必要 | セッションクッキーと同じ |
| 再読み込み後のログイン維持 | 再発行呼び出し | 再発行呼び出し（クッキー自動） | セッション維持 |
| 複数タブの同時更新 | タブごとに別 | クッキー共有で競合 | サーバーセッション |
| モバイルアプリ・サービス間 | そのまま使える | 不適 | 不適 |
| 実装コスト | 低 | 中 | 高 |

推奨は二つ目です。アクセストークンは**メモリ（変数）だけ**に置き、ページを開き直したらリフレッシュクッキーで静かに再発行します。XSSが起きればメモリ上のアクセストークンは盗めますが、**寿命は10分で切れ、更新手段はHttpOnlyクッキーにありJavaScriptで複製できません。** XSS自体をなくすのはCSP・出力エスケープ・依存関係管理の仕事で、トークン設計はXSSが起きたときの**被害の大きさと期間**を縮める層です。

> `HttpOnly`は「読み取り」を止めるだけで「使用」は止めません。XSSが動いているページは依然として`/auth/refresh`を呼び、新しいアクセストークンを受け取れます。ブラウザからトークンを完全に見えなくするにはBFFへ移す必要があり、そのときCSRF防御はセッションクッキーと同じ水準に戻ります。

## 2. リフレッシュトークンの回転と再利用検知

### 2.1 RFC 9700が変えた基準線

2025年1月の[RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html)（OAuth 2.0セキュリティの現行ベストプラクティス）がこの話題の基準を変えました。

- **§2.2.2** — パブリッククライアントのリフレッシュトークンは**送信者制約（sender-constrained）**であるか、**リフレッシュトークン回転**を使わなければなりません（MUST）。送信者制約はmTLS（[RFC 8705](https://www.rfc-editor.org/rfc/rfc8705.html)）やDPoP（[RFC 9449](https://www.rfc-editor.org/rfc/rfc9449.html)）で実装します。
- **§4.14.2** — 回転では、再発行のたびに新しいリフレッシュトークンを発行して以前のものを無効化しつつ、**関係情報を保持**します。盗まれたトークンが攻撃者と正規クライアントの両方で使われれば、どちらかが無効化済みトークンを提示し、サーバーは漏えいを知ります。このとき**どちらが提示したかは判別できない**ため、有効なリフレッシュトークンを失効させ、正規クライアントは再認可を得ます。

「どちらか判別できない」という一文が設計の出発点です。回転は、**正規ユーザーのログアウトを前提に**安全性を買います。

### 2.2 何を残すか — トークンファミリー

回転に必要なのは「今有効なトークン」一つではなく**系譜（ファミリー）**です。最初のログインから始まり、回転のたびに子が増え、失効済みトークンが再び現れたら系譜ごと切ります。

```sql
CREATE TABLE refresh_token (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  family_id       uuid        NOT NULL,               -- ログイン単位
  user_id         bigint      NOT NULL,
  token_hash      bytea       NOT NULL,               -- 原文トークンのSHA-256
  parent_id       bigint      REFERENCES refresh_token (id),
  replaced_by     bigint      REFERENCES refresh_token (id),
  issued_at       timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,               -- 絶対寿命（ファミリーで固定）
  idle_expires_at timestamptz NOT NULL,               -- アイドル失効
  revoked_at      timestamptz,
  revoked_reason  text
);

CREATE UNIQUE INDEX refresh_token_hash_uk ON refresh_token (token_hash);
CREATE INDEX refresh_token_family_idx ON refresh_token (family_id, issued_at DESC);
CREATE INDEX refresh_token_expiry_idx ON refresh_token (expires_at);
```

設計判断をいくつか挙げます。

- **原文トークンは保存しません。** DBが漏れると保存値がそのままセッションになるためです。トークンは256ビットの乱数で作り、`SHA-256`ハッシュだけを保存します。照合は`token_hash`の一意インデックス一発なので、ハッシュ計算は問題になりません。
- **`expires_at`は回転で延ばしません。** 回転のたびに`now() + 14日`へ引き直すと、使い続けるユーザーのセッションは永遠に生き続けます。回転時は`LEAST(now() + interval '14 days', family_expires_at)`のように**ファミリーの絶対寿命**を上限にします。
- **`idle_expires_at`を別に持ちます。** 誰も使わないセッションは絶対寿命より前に切るほうが安全です。使用時に更新しますが、更新自体が書き込み負荷になるので1時間単位に丸めて十分です。

### 2.3 再発行トランザクション

要点は**「提示されたトークンをロックし、状態を見て、回転か系譜失効かを一つのトランザクションで決める」**ことです。読み取りと書き込みの間に隙間があると、同時リクエスト二つが同じ古いトークンからそれぞれ新しいトークンを受け取ります。

```sql
BEGIN;

-- 1) 提示されたトークンの行をロックする。行がなければ即失敗（推測攻撃）。
SELECT id, family_id, user_id, replaced_by, revoked_at, expires_at, idle_expires_at
  FROM refresh_token
 WHERE token_hash = $1
   FOR UPDATE;

-- 2a) 回転済みのトークンが再び来た → 再利用検知。系譜ごと切る。
UPDATE refresh_token
   SET revoked_at = now(), revoked_reason = 'reuse_detected'
 WHERE family_id = $2
   AND revoked_at IS NULL;

-- 2b) 正常な回転 — 新しいトークンを作り、以前のトークンを即時失効する。
INSERT INTO refresh_token (family_id, user_id, token_hash, parent_id, expires_at, idle_expires_at)
VALUES ($2, $3, $4, $1, LEAST(now() + interval '14 days', $6), now() + interval '7 days')
RETURNING id;

UPDATE refresh_token
   SET replaced_by = $5, revoked_at = now(), revoked_reason = 'rotated'
 WHERE id = $1;

COMMIT;
```

応答は常に`200 OK`ではなく、失敗理由を区別して返します。

| 状況 | 応答 | クライアントの対応 |
|---|---|---|
| トークンなし | `400 invalid_grant` | 再ログイン |
| 期限切れ（絶対・アイドル） | `400 invalid_grant` | 再ログイン |
| 失効済み（回転済み） | `400 invalid_grant` | 再ログイン、系譜も失効済み |
| 系譜が失効済み | `400 invalid_grant` | 再ログイン |
| 正常 | `200` + 新しいアクセス／リフレッシュ | リフレッシュを差し替え |

再利用検知のときに**ユーザーの全セッションを切らない**ことが重要です。系譜単位で切ればノートPCのセッションは生き、紛失したスマートフォンだけが死にます。全体を切るのはパスワード変更のような出来事の役割で、それは3章で扱います。

```mermaid
sequenceDiagram
  participant C as クライアント
  participant S as 認可サーバー
  participant A as 攻撃者
  C->>S: POST /token grant_type=refresh_token, RT1
  S->>S: RT1を失効しRT2を発行、replaced_byを記録
  S-->>C: RT2
  Note over A: RT1を盗んで保持している
  A->>S: POST /token grant_type=refresh_token, RT1
  S->>S: 失効済みトークンの提示を検知
  S->>S: ファミリー全体を失効
  S-->>A: invalid_grant
  C->>S: POST /token grant_type=refresh_token, RT2
  S-->>C: invalid_grant、再ログインが必要
```

### 2.4 同時リクエストと応答消失 — 三つの競合ポリシー

回転を有効にすると、すぐ次の問題が来ます。**正規ユーザーが失効済みトークンを提示する**場合です。

- 二つのタブが同じリフレッシュクッキーを共有します。両方が期限切れを検知して同時に再発行を呼びます。片方が勝ち、もう片方は失効したばかりのトークンを出します。
- モバイルで再発行の応答が失われます。サーバーは回転をコミット済みなのに、クライアントは古いトークンを持っています。次の呼び出しは再利用に見えます。

ポリシーを決めないと「正規ユーザーが頻繁にログアウトされる」障害として戻ってきます。実務で選ぶのは三つです。

| ポリシー | 失効済みトークンの提示 | 応答消失 | 複数タブ | セキュリティ |
|---|---|---|---|---|
| `strict` | 即座にファミリー全体を失効 | 再ログイン | 再ログイン | 最も強い |
| `refuse` | 猶予内なら`invalid_grant`のみ、ファミリー維持 | 再ログイン（猶予超過時） | クライアントのロックで解決 | 強い |
| `reuse-window` | 猶予内なら**再発行を許可** | 自動復旧 | 自動復旧 | 猶予分だけ弱い |

- **`strict`** — 実装が最も単純で最も強い。複数タブのあるWebアプリでは正規ログアウトが増えます。同時再発行が少ないモバイルアプリに向きます。
- **`refuse`** — 「直前のトークンでN秒以内」なら系譜に触れず`invalid_grant`だけ返します。クライアントがロックで再発行を直列化すれば競合自体が消えるので、Webではこの組み合わせが現実的です。応答消失は復旧しないため再ログインを受け入れます。
- **`reuse-window`** — 猶予内なら以前のトークンでも新しいトークンを発行します。UXが最も良く応答消失に強い半面、**盗難直後に攻撃者が猶予内で使えば検知されません。** 5秒でも60秒でも、その分は静かに通過します。

どれを選んでも**判断をコードに残し**、ログに`rotation_policy`・`family_id`・`elapsed_ms`を出してください。「ログアウトが多い」という報告が来たとき、ポリシーを変えるのかクライアントのロックを直すのかを判断する根拠になります。

### 2.5 クライアント側で競合を減らす

サーバーが`strict`・`refuse`なら、クライアントが再発行を**一度だけ**行うようにするのが正解に近いです。

```javascript
// タブ間で再発行を一つにまとめる
async function refreshOnce() {
  if (navigator.locks) {
    return navigator.locks.request('token-refresh', async () => {
      const cached = sessionStorage.getItem('refreshedAt');
      if (cached && Date.now() - Number(cached) < 1000) return;   // 直前に別タブが更新
      const res = await fetch('/auth/refresh', { method: 'POST', credentials: 'include' });
      if (res.ok) sessionStorage.setItem('refreshedAt', String(Date.now()));
    });
  }
  // Web Locksがない環境: メモリ内single-flight
  return inFlight ??= doRefresh().finally(() => { inFlight = null; });
}
```

`navigator.locks`（Web Locks API）は同一オリジンのタブ間でロックを共有します。対応していないブラウザでも、タブ単位のsingle-flightで同一タブ内の重複呼び出しは防げます。サーバーが`refuse`ならこれで十分で、`strict`ならロック失敗後の再ログイン導線をUXとして受け入れる必要があります。

### 2.6 回転が防げないもの

回転が検知するのは**一度きりの漏えい**です。次の状況は防げません。

- 攻撃者がXSSでページを掌握し、**発行されるたびに新しいトークンを盗み続ける**場合。正規クライアントと同じに見えるので再利用は起きません。
- **アクセストークンだけ**が漏れた場合。回転の対象外です。
- ユーザーが期限までログアウトしない場合。

だから回転だけでは終わりません。**絶対寿命**（例: 14日）と**アイドル失効**（例: 7日未使用）、そして3章の**強制失効**を併せて置きます。回転は「盗んだ鍵を再度使えば気づく」、絶対寿命は「気づかれなくても永遠には使えない」です。

## 3. 即時失効 — ステートレスJWTの空所を埋める

### 3.1 寿命を短くするだけでは足りない

アクセストークンを10分にすれば漏えい時の最大被害期間は10分になります。しかし次の要求は10分待ってくれません。

- ログアウト — この端末で即時
- パスワード変更 — **すべての端末**で即時
- 権限降格・退職 — 次のリクエストから遮断
- 端末紛失 — そのセッションだけ即時

JWTは署名検証だけでは「まだ許可されているか」を答えられません。そこで**検証経路に小さな状態照会を一つ入れる**ことで解決します。方法は二つあり、目的が違います。

### 3.2 方法A — `jti`ブロックリスト

アクセストークンに`jti`（一意ID）を入れ、失効時にだけRedisへ印を付けます。TTLを**そのトークンの残り寿命**にすれば、保存量はトークン寿命以上に増えません。

```java
@Component
class JtiRevocationStore {

    private final StringRedisTemplate redis;

    JtiRevocationStore(StringRedisTemplate redis) {
        this.redis = redis;
    }

    /** トークン一つだけを殺す。TTLでキーが消えるので後片付けは要らない。 */
    void revoke(String jti, Instant expiresAt) {
        Duration ttl = Duration.between(Instant.now(), expiresAt);
        if (ttl.isNegative() || ttl.isZero()) {
            return;   // すでに期限切れのトークンは印を付けても意味がない
        }
        redis.opsForValue().set("rev:jti:" + jti, "1", ttl);
    }

    boolean isRevoked(String jti) {
        return Boolean.TRUE.equals(redis.hasKey("rev:jti:" + jti));
    }
}
```

検証器として組み込みます。

```java
class RevokedJtiValidator implements OAuth2TokenValidator<Jwt> {

    private final JtiRevocationStore store;

    RevokedJtiValidator(JtiRevocationStore store) {
        this.store = store;
    }

    @Override
    public OAuth2TokenValidatorResult validate(Jwt jwt) {
        if (jwt.getId() == null) {
            return failure("jtiクレームがありません");   // 失効できないトークンは受け取らない
        }
        if (store.isRevoked(jwt.getId())) {
            return failure("失効済みのトークンです");
        }
        return OAuth2TokenValidatorResult.success();
    }

    private static OAuth2TokenValidatorResult failure(String reason) {
        return OAuth2TokenValidatorResult.failure(
                new OAuth2Error(OAuth2ErrorCodes.INVALID_TOKEN, reason, null));
    }
}
```

注意点は**すべてのリクエストがRedisをもう一度見る**ことです。この構造は「完全なステートレス」を捨てて即時遮断を得ます。次を併せて決めてください。

- Redis障害時の方針。**fail-open**（確認できなければ通す）は可用性を、**fail-closed**（照会失敗なら拒否）は安全性を選びます。管理・決済の経路はfail-closed、一般の参照はfail-openのように経路で分ける構成も可能です。
- Redisの遅延がそのままAPI遅延になるので、タイムアウトを短く（数十ms）し、負荷の高い経路には短TTLのローカルキャッシュを前に置きます。そのTTLが「失効が反映されるまでの最大時間」になります。

### 3.3 方法B — ユーザー単位の`token_version` / `revoked_before`

「このユーザーのすべてのトークンを今から無効化」は、トークンごとの印より**ユーザーに基準値一つ**を置くほうがはるかに軽いです。

```sql
ALTER TABLE app_user ADD COLUMN token_version bigint NOT NULL DEFAULT 0;

-- パスワード変更・全端末ログアウト・権限降格
UPDATE app_user SET token_version = token_version + 1 WHERE id = $1;
```

発行時に`ver`クレームへ現在値を入れ、検証ではキャッシュした値と比較します。

```java
class TokenVersionValidator implements OAuth2TokenValidator<Jwt> {

    private final UserTokenVersionCache versions;   // Caffeine(L1) + Redis(L2)

    @Override
    public OAuth2TokenValidatorResult validate(Jwt jwt) {
        Long issued = jwt.getClaim("ver");
        Long current = versions.currentVersion(jwt.getSubject());
        if (issued == null || current == null || issued < current) {
            return failure("トークンのバージョンが古い");
        }
        return OAuth2TokenValidatorResult.success();
    }
}
```

バージョンをキャッシュすれば照会はユーザーあたり一度に減りますが、**キャッシュが残る間は失効の反映が遅れます**。そこでバージョンを上げた側がRedis Pub/Subで無効化メッセージを送り、各インスタンスがL1を消す構成を併せて置きます（[Redisキャッシュの実務設計](/ja/posts/redis-cache-design/)の無効化パターンと同じです）。

タイムスタンプ方式（`revoked_before`）では`iat`の精度を見る必要があります。JWTの`iat`は**秒単位**なので、同じ秒に発行されたトークンは`iat < revoked_before`に掛からず残ります。1秒の猶予として受け入れるか、その1秒が問題になる経路（管理者権限の剥奪）には`jti`ブロックリストを併用してください。また`iat`のないトークンはこの方式で止められないため、**`iat`必須**で発行するのがよいです。

**リフレッシュトークン側でも同じ検査が必要です。** アクセストークンだけ止めると再発行経路から新しいアクセストークンが出ます。再発行トランザクションで`token_version`も確認するか、そのユーザーの有効な系譜をすべて失効させます。

```mermaid
flowchart TB
  E["ログアウト・パスワード変更・権限降格・端末紛失"] --> Q{"何を切るか"}
  Q -->|"この端末のセッションだけ"| A1["該当のリフレッシュトークンを失効<br/>系譜は維持"]
  A1 --> A2["残ったアクセストークンは<br/>jtiブロックリストで遮断"]
  Q -->|"ユーザー全体"| B1["token_versionを増やす<br/>またはrevoked_beforeを更新"]
  B1 --> B2["Redisに新しい値を記録"]
  B2 --> B3["Pub/Subで各インスタンスへ通知"]
  B3 --> B4["L1キャッシュを消し<br/>次のリクエストから新しい値と比較"]
```

### 3.4 二つの方法の比較

| | `jti`ブロックリスト | `token_version` / `revoked_before` |
|---|---|---|
| 失効範囲 | トークン一つ | ユーザー全体 |
| 保存量 | 失効トークン数 × 残りTTL | ユーザーあたり値一つ |
| 照会コスト | リクエストごとに1回（キャッシュ可） | ユーザーあたり1回（キャッシュが効く） |
| 反映遅延 | 即時 | キャッシュTTL分 |
| 向く出来事 | ログアウト、端末紛失、不審セッション | パスワード変更、全端末ログアウト、権限降格 |
| 弱点 | Redis依存、リクエストごとの照会 | 秒単位の`iat`、キャッシュ伝播 |

実務の組み合わせは**短いアクセストークン（10分）+ RTR + `token_version`**で、端末単位の遮断が必要な経路にだけ`jti`を足します。さらに再発行エンドポイントにRate Limitingを載せれば、「盗んだトークンで大量再発行」がコストを払うことになります（[API Rate Limitingの実務設計](/ja/posts/api-rate-limiting-design/)）。

## 4. 署名アルゴリズムと無停止の鍵ローテーション

### 4.1 HS256は一つのサービスで完結するときだけ楽

| | HS256 | RS256 | ES256 | EdDSA(Ed25519) |
|---|---|---|---|---|
| 鍵の種類 | 対称（秘密） | 非対称（RSA） | 非対称（EC P-256） | 非対称（Ed25519） |
| 検証者に渡すもの | **同じ秘密鍵** | 公開鍵 | 公開鍵 | 公開鍵 |
| 署名サイズ | 小 | 256バイト | 64バイト | 64バイト |
| 検証速度 | 最速 | 遅め | 速い | 速い |
| 鍵ローテーション | 全サービス同時 | `kid`で段階的 | 段階的 | 段階的 |
| 検証者がトークンを偽造できるか | **できる** | できない | できない | できない |

検証サービスが一つだけで、そのサービスが発行もするならHS256は合理的です。問題は検証者が二つ以上になる瞬間です。秘密鍵を渡したすべてのサービスが**トークンを作れる**ようになり、鍵を変えるには全サービスを同時に再デプロイする必要があります。検証者が増える瞬間に`RS256`・`ES256`・`EdDSA`へ移し、公開鍵は`/.well-known/jwks.json`で配布します。

### 4.2 `kid`と三段階の無停止ローテーション

JWTヘッダの`kid`は「このトークンがどの鍵で署名されたか」を指します。検証者はJWKSからその`kid`の公開鍵を選んで検証します。この構造のおかげで、鍵を**同時に置き換えずに**段階的に移せます。

```mermaid
flowchart TB
  K1["1段階・新しい公開鍵をJWKSに追加<br/>署名はまだ旧鍵"] --> K2["検証サーバーがJWKSを読み直すまで待つ<br/>キャッシュ寿命と余裕"]
  K2 --> K3["2段階・発行サーバーを新しいkidへ切り替え"]
  K3 --> K4["3段階・旧鍵を削除<br/>既存アクセストークンの最大寿命とclockSkew経過後"]
  K4 --> K5["旧kidのトークンが<br/>もう届かないことを確認"]
```

順序を逆にすると、その間に発行されたトークンが検証されません。3段階の待ち時間は**「発行済みトークンがすべて失効するまで」**なので、`アクセストークンの最大寿命 + clockSkew`です。リフレッシュトークンは署名検証の対象ではなく保存領域の照会で扱うため（2章）、ここには影響しません。

### 4.3 SpringでのJWKS再取得 — キャッシュとレート制限

`NimbusJwtDecoder.withJwkSetUri(...)`はNimbusの`JWKSource`でJWKSを取得しキャッシュします。未知の`kid`が来るとJWKSを取り直します。Spring Security 7.0.xのソースではこの部分は次のように構成されています。

```java
JWKSourceBuilder.create(new SpringJWKSource<>(this.restOperations, this.cache, jwkSetUri))
        .refreshAheadCache(false)
        .rateLimited(false)          // Nimbusの再取得制限を切る
        .cache(this.cache instanceof NoOpCache)
        .build();
```

運用で問題になるのは三つです。

1. **再取得にレート制限がありません。** 任意の`kid`を持つトークンを送り続ければ、毎回JWKSエンドポイントを叩きます。検証側で`kid`の形式を検査するか、ゲートウェイで認証経路のリクエスト数を制限してください。
2. **再取得は`ReentrantLock`で直列化されます。** 一つのスレッドがJWKSを取っている間、他は待ちます。JWKS取得の既定タイムアウトは**connect 30秒・read 30秒**なので、発行サーバーが遅くなると検証スレッドがその分だけ塞がります。タイムアウト予算は[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)の階層設計をそのまま当てはめてください。
3. **キャッシュをインスタンス間で共有しないと**、インスタンス数だけJWKSを取得します。`cache(Cache)`でSpring Cacheを渡せば共有できます。

> 鍵ローテーションを自動化するときは、1段階（新しい公開鍵の配布）を**先に**行い、十分待ってから2段階（署名切り替え）を行ってください。デプロイスクリプトが二段階を一つのコミットに入れると、JWKSキャッシュが残る検証サーバーで新しいトークンが`kid`不一致で拒否される窓ができます。

## 5. Spring Security 7の実務的な罠

### 5.1 スターター名が変わった

Spring Boot 4.0.0（2025-11-20 GA）でリソースサーバーのスターター名が変わりました。従来の`spring-boot-starter-oauth2-resource-server`のPOMには「deprecated in favor of `spring-boot-starter-security-oauth2-resource-server`」とあります。

```xml
<dependency>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-security-oauth2-resource-server</artifactId>
</dependency>
```

旧名も動きますが、新規プロジェクトは新名で始めるのがよいです。

### 5.2 `clockSkew`の既定60秒 — そしてドキュメント例の罠

`JwtTimestampValidator`の既定の許容誤差は**60秒**です（`DEFAULT_MAX_CLOCK_SKEW = Duration.of(60, ChronoUnit.SECONDS)`）。サーバー間の時計のずれがこれを超えると、正常なトークンが`Jwt expired at ...`で拒否されます。ところがこの値を変えようと公式ドキュメントの例をそのまま使うと、別のものが一緒に消えます。

```java
// ドキュメントに載っている例（そのまま使うと危険）
@Bean
JwtDecoder jwtDecoder() {
    NimbusJwtDecoder jwtDecoder = (NimbusJwtDecoder) JwtDecoders.fromIssuerLocation(issuerUri);

    OAuth2TokenValidator<Jwt> withClockSkew = new DelegatingOAuth2TokenValidator<>(
            new JwtTimestampValidator(Duration.ofSeconds(60)),
            new JwtIssuerValidator(issuerUri));

    jwtDecoder.setJwtValidator(withClockSkew);   // 既定の検証器を丸ごと上書きする
    return jwtDecoder;
}
```

`setJwtValidator(...)`は**上書き**です。Bootの自動構成が入れる`JwtValidators.createDefaultWithIssuer(...)`には`X509CertificateThumbprintValidator`、`JwtTypeValidator`、`JwtTimestampValidator`が含まれますが、上のコードはそのうちタイムスタンプと発行者だけを残し、他を消します。さらに`JwtDecoders.fromIssuerLocation(...)`でデコーダーを作り直すため、`spring.security.oauth2.resourceserver.jwt.jwk-set-uri`と`jws-algorithms`の設定も一緒に無視されます。

この問題は[spring-security#18230](https://github.com/spring-projects/spring-security/issues/18230)（「Setting clock-skew according to documentation disables security features」、2025-11-27登録、2026-12時点でopen）として報告されています。Boot 4.0には`clock-skew`プロパティがなく（プロパティクラスに該当フィールドがありません）、現時点ではコードで扱う必要があります。安全な方法は**既定の検証器を保ったまま一覧に足す**ことです。

```java
@Bean
JwtDecoder jwtDecoder(OAuth2ResourceServerProperties props) {
    var jwt = props.getJwt();

    NimbusJwtDecoder decoder = NimbusJwtDecoder
            .withJwkSetUri(jwt.getJwkSetUri())
            .jwsAlgorithms(algs -> algs.add(SignatureAlgorithm.ES256))
            .build();

    List<OAuth2TokenValidator<Jwt>> validators = new ArrayList<>();
    validators.add(new JwtTimestampValidator(Duration.ofSeconds(30)));   // 変えるのはこの値だけ
    validators.add(new JwtIssuerValidator(jwt.getIssuerUri()));
    validators.add(new JwtClaimValidator<List<String>>(JwtClaimNames.AUD,
            aud -> aud != null && aud.contains("my-api")));

    decoder.setJwtValidator(JwtValidators.createDefaultWithValidators(validators));
    return decoder;
}
```

`createDefaultWithValidators(...)`（6.3から）は、渡した一覧にない既定の検証器（`X509CertificateThumbprintValidator`、`JwtTimestampValidator`、`JwtTypeValidator`）を**先頭に補って**入れます。一覧に入れた`JwtTimestampValidator`だけが自分の設定を使い、他の既定検証はそのまま残ります。

### 5.3 `exp`がないトークンが通る

Spring Security 7.0の`JwtTimestampValidator`には`allowEmptyExpiryClaim`が追加され、**既定値が`true`**です。`exp`のないトークンはタイムスタンプ検証をそのまま通過します。`nbf`も同様（`allowEmptyNotBeforeClaim`の既定が`true`）です。

```java
var timestamp = new JwtTimestampValidator(Duration.ofSeconds(30));
timestamp.setAllowEmptyExpiryClaim(false);   // expのないトークンは拒否
timestamp.setAllowEmptyNotBeforeClaim(false);
```

発行サーバーを自分で運用するなら常に`exp`を入れますが、外部IdPや他チームが発行したトークンを受け取る立場なら、この既定値を知っておく必要があります。「期限のないトークン」は失効設計全体を無効にします。

### 5.4 `typ: at+jwt`のトークンが既定の検証器で拒否される

RFC 9068（JWTプロファイル）に従うアクセストークンはヘッダに`typ: at+jwt`を持ちます。ところが`createDefaultWithIssuer(...)`・`createDefaultWithValidators(...)`が入れる`JwtTypeValidator.jwt()`は**`JWT`またはヘッダなし**だけを許可します。つまりRFC 9068のトークンは既定構成で`typ`検証に掛かります。

`JwtValidators.createAtJwtValidator()`が正解に見えますが、このビルダーは`client_id`検証を**必須**にします（`client_id must be validated`）。リソースサーバーには合わない要求です。この不一致は[spring-security#19115](https://github.com/spring-projects/spring-security/issues/19115)（2026-04-20登録、open）で報告され、ドキュメントの`.validateTypes(false)`は実際のAPI（`validateType`、単数）と異なり、`withIssuerLocation`の経路には存在しません。

現実的な回避は`withJwkSetUri`ビルダーで型検証を切り、許可する型を自分で指定することです。

```java
NimbusJwtDecoder decoder = NimbusJwtDecoder
        .withJwkSetUri(jwkSetUri)
        .validateType(false)                       // ビルダーの既定の型検証を切る
        .build();

decoder.setJwtValidator(JwtValidators.createDefaultWithValidators(List.of(
        new JwtTypeValidator("at+jwt", "application/at+jwt"),
        new JwtTimestampValidator(Duration.ofSeconds(30)),
        new JwtIssuerValidator(issuerUri))));
```

### 5.5 アルゴリズムの既定は`RS256`一つ

Boot 4の`OAuth2ResourceServerProperties.Jwt#jwsAlgorithms`の既定値は`["RS256"]`です。`ES256`や`EdDSA`で署名したトークンを受けるには明示が必要です。そして`alg`ヘッダをそのまま信じてはいけません。

- 検証に使うアルゴリズムを**明示的な許可リスト**で固定します（Bootは`jws-algorithms`、コードは`jwsAlgorithms(...)`）。
- `alg: none`はどの経路でも許可しません。
- HS256とRS256を同じエンドポイントで同時に受けません。公開鍵をHMACの共有鍵と誤認させる**鍵混同攻撃**の通り道になります。

### 5.6 `aud`を確認しないと他サービスのトークンが通る

同じ発行サーバーを使うサービスが二つ以上あると、Aサービス向けのトークンがBサービスでも有効です。`aud`検証は選択肢ではなく**信頼境界**です。Bootは`audiences`プロパティで、コードは`JwtClaimValidator`や`JwtAudienceValidator`で確認します。

## 6. チェックリストとアンチパターン

### 6.1 アンチパターン

| アンチパターン | 何が危険か | 対応 |
|---|---|---|
| リフレッシュトークンを`localStorage`に | XSS一度で14日分の鍵が漏れる | `__Host-`と`HttpOnly`クッキー、アクセスはメモリ |
| アクセストークンの寿命24時間以上 | 漏えい時に一日中有効、切る手段がない | 5〜15分、必要なら`jti`／バージョン検証 |
| 回転せず同じリフレッシュトークンを使う | 漏れても永遠に静か | RTRとファミリー失効 |
| 回転するが系譜を残さない | 再利用を検知できない | `family_id`・`replaced_by`を保持 |
| `reuse-window`を長く取る | 盗難直後の再利用を見逃す | 猶予は秒単位、ログで観測 |
| ログアウト＝クライアント保存領域の削除 | サーバーのトークンは生きている | ファミリー失効と`jti`／バージョン無効化 |
| パスワード変更後も既存トークンが有効 | 攻撃者がアクセスを続ける | `token_version`を増やしリフレッシュも検査 |
| HS256の秘密鍵を複数サービスへ配布 | 検証者がトークンを偽造できる | 非対称鍵とJWKS |
| 鍵ローテーションで旧鍵を即削除 | 発行中のトークンが検証失敗 | 三段階（配布→切替→削除） |
| `alg`ヘッダを信頼 | `none`・鍵混同攻撃 | 許可アルゴリズムを固定 |
| ペイロードに機密情報 | 署名は完全性であり暗号化ではない | 最小クレーム、必要ならJWE |
| 変動の多い権限をトークンに詰める | 権限剥奪が期限まで効かない | トークンは最小権限、詳細は照会 |
| `aud`未検証 | 他サービスのトークンでアクセス | `audiences`を明示 |
| 再発行エンドポイントが無制限 | 盗んだトークンで大量試行 | Rate Limitingと失敗ログ |
| `exp`のないトークンを許可 | 期限・失効設計が無意味 | `allowEmptyExpiryClaim=false` |

### 6.2 リリース前チェックリスト

- [ ] リフレッシュトークンがJavaScriptから読めない（`HttpOnly`）、HTTPSでのみ往復する
- [ ] クッキー名が`__Host-`で`Domain`がない
- [ ] 再発行エンドポイントに`SameSite`と`Origin`検証がある
- [ ] 回転が有効で、失効済みトークンの提示でファミリーが失効する
- [ ] 絶対寿命とアイドル失効がファミリー単位で固定されている
- [ ] ログアウト・パスワード変更がサーバー状態を変える（保存領域の削除だけではない）
- [ ] リフレッシュトークンの原文がDBにない（ハッシュのみ）
- [ ] `aud`・`iss`・`exp`をすべて検証し、`exp`のないトークンを拒否する
- [ ] 許可アルゴリズムが明示され、`alg: none`が不可能
- [ ] 鍵ローテーション手順に「新しい公開鍵を先に、署名切替はその次」がある
- [ ] JWKS取得のタイムアウトと失敗時の動作が決まっている
- [ ] 再発行失敗・再利用検知がログとメトリクスで見える

### 6.3 まとめ

JWT認証で難しいのは署名検証のコードではなく、**「このトークンを今すぐ切れるか」**です。保存先を決めるときにXSSとCSRFのどちらをどう管理するかを決め、回転を有効にするときに正規ユーザーがログアウトされる条件を決め、失効手段を検証経路に一つ入れておけば、ほとんどの事故シナリオは**被害期間の短い出来事**で終わります。

トークン寿命を短くすることはそれ自体が答えではなく、リスクを**観測できる時間窓**に縮める作業です。その窓の中で何が起きたか見えるよう、ログとメトリクスを付けておいてください。次に扱うサービス間認証も、結局は同じ問いから始まります。
