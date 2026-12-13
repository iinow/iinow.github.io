---
layout: post
title: "Webhook実務設計：HMAC署名検証と生ボディ保持、リトライ、SSRF対策まで"
summary: "Webhookは受ける側と送る側の両方に設計が要ります。HMAC署名検証とwhsecの罠、サーブレットで生ボディを保つ方法、リプレイと重複の防ぎ方、ジッター付きリトライ、SSRF遮断までを整理しました。"
image: /img/og/webhook-design-ja.png
image_alt: "Webhook実務設計：HMAC署名検証と生ボディ保持、リトライ、SSRF対策まで"
category: 開発
lang: ja
ref: webhook-design
permalink: /ja/posts/webhook-design/
---

<dl class="facts">
  <div><dt>署名</dt><dd>HMAC-SHA256</dd></div>
  <div><dt>署名対象</dt><dd>id.timestamp.body</dd></div>
  <div><dt>許容誤差</dt><dd>5<small>分</small></dd></div>
  <div><dt>再送</dt><dd>3<small>日(Stripe)</small></dd></div>
  <div><dt>本文上限</dt><dd>1<small>MB</small></dd></div>
</dl>

## 「決済は成功したのに、注文が3回できた」

Webhookを繋いだあと本番で出会う症状は、たいていこの四つです。

1. **署名検証がローカルでは通るのに、本番でだけ100%失敗します。** コードもシークレットも同じです。
2. **同じイベントが2回、3回と処理されます。** ポイントが3回加算され、メールが3通出ます。
3. **受信エンドポイントが3秒かかったら、提供元が再送を続けます。** 再送が重なって重複がさらに増えます。
4. **顧客が登録したコールバックURLへ、うちのワーカーがリクエストを送ります。** そのURLは`169.254.169.254`を指していました。

四つとも「WebhookをHTTPリクエスト1本」と捉えるところから来ます。Webhookは認証されていない外部入力で、少なくとも1回は必ず再送され、多くの場合うちのサーバーが他人のサーバーへリクエストを出す唯一の経路です。この記事は受ける側(consumer)と送る側(producer)に分けて、実際に壊れる箇所と防御を整理します。

## 1. Webhookは二つの契約である

| | 受ける側 (consumer) | 送る側 (producer) |
|---|---|---|
| 守るもの | 本物の提供元が送ったか、2回処理しないか | 必ず届けるか、安全な宛先にだけ送るか |
| 主な手段 | HMAC署名検証、タイムスタンプの許容誤差、冪等キー | Outbox、指数バックオフ再送、SSRF遮断 |
| 代表的な事故 | 偽造イベントで残高を操作、二重加算 | イベント消失、内部ネットワークへの到達(SSRF) |
| 応答の意味 | `2xx` = 受付確定、それ以外 = もう一度送れ | `2xx`だけ成功、`3xx`は失敗とみなす |

```mermaid
flowchart TB
  A["ドメインイベント発生"] --> B["同じトランザクションでoutboxに保存"]
  B --> C["ワーカーが取り出して署名しPOST"]
  C --> D["顧客エンドポイント"]
  D --> E["署名とタイムスタンプを検証"]
  E --> F["冪等性を確認して2xx応答"]
  F --> G["キューから非同期処理"]
  C -->|"失敗"| H["指数バックオフ + ジッター"]
  H --> C
```

要点は**イベントを作るトランザクションと送信を分けること**、そして**受ける側の`2xx`を「処理完了」ではなく「受付完了」と定義すること**です。この二文が、以下のほぼすべての設計を決めます。

## 2. 受ける側 ①：署名検証

### 2.1 標準ができた — Standard Webhooks

Webhookの署名は提供元ごとにばらばらでしたが、いまは**Standard Webhooks**スペックが事実上の標準です。OpenAI・Anthropic・xAI・Googleなどのサービスが採用し、Svixなどのツールも同じ形式を使います。

```text
webhook-id: msg_2KWPBgLlAfxdpx2AI54pPJ85f4W
webhook-timestamp: 1674087231
webhook-signature: v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4= v2a,kG9XaxZj...
```

- `webhook-id` — イベント1件に付く一意なID。**再送されても変わりません。**
- `webhook-timestamp` — 今回の**試行**のUnix秒。**再送されると新しく打たれます。**
- `webhook-signature` — 空白区切りの署名リスト。シークレットを入れ替えるときに、旧キーと新キーの署名を同時に送るためです。各項目は`v1,`のような接頭辞と値です。

署名対象は、ヘッダーと本文を繋げた文字列です。

```text
署名対象 (対称鍵): msg_id.timestamp.payload
署名対象 (非対称): endpoint_id.msg_id.timestamp.payload
署名値: base64(HMAC-SHA256(key, 署名対象))
```

Stripeは形式が違います。ヘッダー名は`Stripe-Signature`、`t=`と`v1=`がカンマ区切りで、署名対象は`t.payload`、値は**hex**です。

```text
Stripe-Signature: t=1674087231,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd
署名対象: 1674087231.{"id":"evt_...","type":"payment_intent.succeeded",...}
```

整理するとこうです。

| | Standard Webhooks / Svix | Stripe |
|---|---|---|
| IDヘッダー | `webhook-id`(または`svix-id`) | 本文の`event.id` |
| 時刻 | `webhook-timestamp`(秒) | `Stripe-Signature`の`t=`(秒) |
| 署名 | `webhook-signature: v1,<base64>` | `Stripe-Signature: t=...,v1=<hex>` |
| 署名対象 | `id.timestamp.body` | `t.body` |
| キー | `whsec_`を外してbase64デコードしたバイト列 | `whsec_...`文字列そのまま |

### 2.2 罠：`whsec_`の意味がエコシステムごとに違う

ここで一度大きく転びます。どちらもシークレットは`whsec_`で始まるのに、**キーとして使う値が違います。**

- **Standard Webhooks / Svix** — スペックが「`whsec_`の後ろのbase64部分をデコードした値をキーにせよ」と明記しています。`whsec_MfKQ9r8G...`から接頭辞を外し、base64デコードした**バイト列**がHMACキーです。SvixのNode.js例も`Buffer.from(secret.split('_')[1], "base64")`です。
- **Stripe** — シークレット文字列(`whsec_`を含む)をそのままキーにします。デコードしません。

接頭辞が同じなので、片方の実装をコピーすると署名が絶対に一致せず、エラーは「署名不一致」としか出ません。新しい提供元を繋ぐときは、**キーをどう解釈するか**を先にドキュメントで確認します。

### 2.3 検証の順序と定数時間比較

検証は次の順で行います。順序を変えると意味が変わります。

1. 必須ヘッダーの有無 (なければ`400`/`401`)
2. タイムスタンプが許容範囲内か (リプレイ遮断)
3. 生の本文バイト列でHMACを計算
4. **定数時間比較**で署名一致を確認
5. 一致したときだけJSONをパース

```java
private static final long TOLERANCE_SECONDS = 300;

boolean verify(String id, String timestamp, String signatureHeader,
               byte[] body, byte[] keyBytes) throws GeneralSecurityException {
    long ts = Long.parseLong(timestamp);
    long now = Instant.now().getEpochSecond();
    if (Math.abs(now - ts) > TOLERANCE_SECONDS) {
        return false;                       // 古すぎる、または未来 → リプレイを疑う
    }

    Mac mac = Mac.getInstance("HmacSHA256");
    mac.init(new SecretKeySpec(keyBytes, "HmacSHA256"));
    mac.update(id.getBytes(StandardCharsets.UTF_8));
    mac.update((byte) '.');
    mac.update(timestamp.getBytes(StandardCharsets.UTF_8));
    mac.update((byte) '.');
    byte[] expected = mac.doFinal(body);

    for (String part : signatureHeader.split(" ")) {
        if (!part.startsWith("v1,")) continue;          // 未知のバージョンは飛ばす
        byte[] given = Base64.getDecoder().decode(part.substring(3));
        if (given.length == expected.length && MessageDigest.isEqual(expected, given)) {
            return true;
        }
    }
    return false;
}
```

ポイントは三つです。

- **比較は`MessageDigest.isEqual`で行います。** JDKの実装は長さと全バイトを最後まで比較します(ソースに`time-constant comparison`のコメントがあります)。`Arrays.equals`や`String.equals`は最初の不一致で戻るため、応答時間から署名を1バイトずつ絞り込む経路になります。Node.jsは`crypto.timingSafeEqual`(長さが違うと例外を投げるので先に長さを比較)、Pythonは`hmac.compare_digest`を使います。
- **知らない署名項目は飛ばします。** `v2a`が混ざったり、キー入れ替え中に項目が二つになったりします。どれか一つ一致すれば通すのが正解です。
- **タイムスタンプは試行時刻です。** 再送のたびに新しく打たれるので、保存済みイベントの時刻と比べてはいけません。

### 2.4 罠：許容誤差`0`は「厳格」ではなく「オフ」

Stripeのドキュメントが「よくある間違い」として挙げている項目です。ライブラリに許容誤差として`0`を渡すと、**タイムスタンプ検証が完全に切れます。** stripe-nodeのソースも`tolerance > 0 && timestampAge > tolerance`で判定するので、`0`なら検査を飛ばします。「厳しくするつもりで0を入れた」が、まったく逆の結果になります。

もう一つ、Stripeライブラリの検査は**片方向**です。`現在 − t > 許容値`のときだけ拒否するので、サーバーの時計が進んでいると(未来の時刻)通ります。NTPで時計を合わせることが前提で、自分で実装するなら`Math.abs`で両方向を見るほうが安全です。

値は**5分(300秒)**が既定です。短くするとリプレイ可能な窓が縮みますが、再送が集中したり時計がずれたりすると正常なイベントを捨てます。5分が妥協点で、さらに縮めるなら時計同期から確認します。

## 3. 受ける側 ②：生ボディ — サーブレットで一度きりのストリーム

### 3.1 なぜ本番でだけ失敗するのか

署名は**ネットワークから受け取ったバイト列そのまま**で計算しなければなりません。ところがフレームワークは本文をこっそり変えます。

- ゲートウェイやプロキシが本文を再シリアライズしたり空白を詰めたりします。
- フレームワークが`Content-Encoding: gzip`を解いてから渡します。
- コントローラーがDTOにパースしたあと`objectMapper.writeValueAsString()`で再シリアライズして検証します。キーの順序、空白、`1.0`と`1`、ユニコードエスケープのどれか一つが違うだけで、HMACの値は完全に変わります。

Standard Webhooksのスペックも、この失敗モードを名指しで警告しています。「本文をJSONにパースしてから再シリアライズするのが非常によくある原因」だと。開発環境では同じプロセスが作って同じプロセスがパースするのでたまたま一致し、本番ではゲートウェイを一つ挟んだところでずれます。

### 3.2 サーブレットの`getInputStream()`は一度読むと終わり

`HttpServletRequest.getInputStream()`は消費型のストリームです。最後まで読むと二度目は読めません。ところが署名検証は**パースの前に**必要で、パースはSpringが`@RequestBody`で行います。順序が衝突します。

よく使われる回避策が`ContentCachingRequestWrapper`ですが、このクラスは目的が違います。Springのドキュメントにこうあります。

> このクラスは**内容を読んでいる間だけ**キャッシュし、それ以外では内容を読みません。つまりリクエスト本文が消費されていなければキャッシュされず、`getContentAsByteArray()`で取得できません。

つまりフィルターで`getContentAsByteArray()`を呼んでも、まだ誰も読んでいないので**空の配列**です。コントローラーが読んだあとに使うロギングフィルター向けのクラスです。フィルターで先に署名を検証するなら、生のバイト列を自分でバッファし、読み切ったあとも再び読めるストリームを返すラッパーが必要です。

```java
public class CachedBodyRequestWrapper extends HttpServletRequestWrapper {
    private final byte[] body;

    public CachedBodyRequestWrapper(HttpServletRequest request, int maxBytes) throws IOException {
        super(request);
        byte[] raw = request.getInputStream().readNBytes(maxBytes + 1);
        if (raw.length > maxBytes) {
            throw new PayloadTooLargeException();     // 上限超過は413
        }
        this.body = raw;
    }

    public byte[] getBody() {
        return body;
    }

    @Override
    public ServletInputStream getInputStream() {
        ByteArrayInputStream in = new ByteArrayInputStream(body);
        return new ServletInputStream() {
            @Override public int read() { return in.read(); }
            @Override public int read(byte[] b, int off, int len) { return in.read(b, off, len); }
            @Override public boolean isFinished() { return in.available() == 0; }
            @Override public boolean isReady() { return true; }
            @Override public void setReadListener(ReadListener listener) {
                throw new UnsupportedOperationException();
            }
        };
    }

    @Override
    public BufferedReader getReader() {
        return new BufferedReader(new InputStreamReader(getInputStream(), StandardCharsets.UTF_8));
    }
}
```

フィルターはこうなります。`OncePerRequestFilter`を使い、Webhookのパスだけに絞ります。

```java
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
public class WebhookSignatureFilter extends OncePerRequestFilter {

    private static final int MAX_BODY_BYTES = 1024 * 1024;   // 1MB

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                                    FilterChain chain) throws ServletException, IOException {
        if (!request.getRequestURI().startsWith("/webhooks/")) {
            chain.doFilter(request, response);
            return;
        }

        CachedBodyRequestWrapper cached;
        try {
            cached = new CachedBodyRequestWrapper(request, MAX_BODY_BYTES);
        } catch (PayloadTooLargeException e) {
            response.sendError(HttpServletResponse.SC_REQUEST_ENTITY_TOO_LARGE);
            return;
        }

        boolean ok = verifier.verify(
                request.getHeader("webhook-id"),
                request.getHeader("webhook-timestamp"),
                request.getHeader("webhook-signature"),
                cached.getBody(),
                secretProvider.keyFor(request.getRequestURI()));

        if (!ok) {
            response.sendError(HttpServletResponse.SC_UNAUTHORIZED);
            return;                        // 本文はパースすらしない
        }
        chain.doFilter(cached, response);  // @RequestBodyはラッパーのストリームから読む
    }
}
```

### 3.3 もっと簡単な道：コントローラーで`byte[]`を受ける

フィルターは必須ではありません。引数を`byte[]`にすると、Springが`ByteArrayHttpMessageConverter`で**生のバイト列をそのまま**渡します。そこで検証し、終わってから自分でデシリアライズします。

```java
@PostMapping(path = "/webhooks/billing", consumes = MediaType.APPLICATION_JSON_VALUE)
public ResponseEntity<Void> receive(@RequestHeader("webhook-id") String id,
                                    @RequestHeader("webhook-timestamp") String ts,
                                    @RequestHeader("webhook-signature") String sig,
                                    @RequestBody byte[] body) {
    if (!verifier.verify(id, ts, sig, body, secretProvider.key())) {
        return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
    }
    BillingEvent event = objectMapper.readValue(body, BillingEvent.class);
    inbox.saveAndAck(id, event);          // 受付だけして処理は非同期へ
    return ResponseEntity.ok().build();
}
```

最初はこちらが安全です。ラッパーとフィルターは「Webhookのパス全体に署名検証を強制したい」という要求が出てから導入するほうがよいです。ラッパーを使うと本文がヒープにもう一つ残り、バイト配列のコピー費用もかかります。

### 3.4 本文サイズ上限はサーブレットに既定では存在しない

サーブレットスタックにはJSON本文のサイズ上限が**既定ではありません。** Tomcatの`maxPostSize`(既定2MiB)は`application/x-www-form-urlencoded`と`multipart/form-data`のパラメータにだけ適用され、JSON本文には効きません。放置すると数GBの本文が入ってヒープを押し出します。

- ラッパーで`maxBytes + 1`だけ読み、超えたら`413`で切ります(上のコード)。
- `Content-Length`を先に見て、上限を超えるなら読まずに拒否します。
- 応答を早く切ると、Tomcatは本文を`maxSwallowSize`(既定2MiB)だけ飲み込んで接続を閉じます。それより大きい本文は接続が切れ、クライアントはタイムアウトと見ます。

WebFluxなら`spring.codec.max-in-memory-size`(既定256KB)が先に効きます。知らずに置くと300KBのWebhookが`DataBufferLimitException`で失敗します。Webhookのパスだけ広げ、ほかのAPIは既定のままにするのが無難です。

## 4. 受ける側 ③：リプレイ、重複、そして順序

### 4.1 リプレイはタイムスタンプ一つで防げる

署名が合っていても、そのリクエストが**たった今**届いたかは別問題です。攻撃者が正常なリクエストを1本捕まえておき、数時間後にそのまま送れば署名は有効なままです。だから署名対象にタイムスタンプを入れ、受信時刻と比べます。

```mermaid
flowchart TB
  R["POST /webhooks/billing"] --> L{"Content-Lengthは上限内?"}
  L -->|"いいえ"| E1["413で終了"]
  L -->|"はい"| B["生バイトをバッファ"]
  B --> S{"署名ヘッダー3種あり?"}
  S -->|"なし"| E2["400で終了"]
  S -->|"あり"| T{"abs(now - timestamp) ≤ 300秒?"}
  T -->|"いいえ"| E3["401で終了・リプレイ疑い"]
  T -->|"はい"| H{"HMAC一致? (定数時間)"}
  H -->|"いいえ"| E4["401で終了"]
  H -->|"はい"| D{"webhook-idの処理履歴?"}
  D -->|"あり"| OK1["200・重複は無視"]
  D -->|"なし"| P["inboxに保存"]
  P --> OK2["200応答"]
  OK2 --> Q["非同期処理"]
```

許容誤差を広げると、リプレイ可能な窓がその分だけ開きます。1日にすれば、1日ぶんのリプレイ攻撃を許すのと同じです。

### 4.2 `webhook-id`で重複を防ぐ

at-least-once配信では同じイベントが2回以上届きます。提供元の再送、こちらのタイムアウト、ロードバランサーのリトライが原因です。処理は**イベントID単位で冪等**でなければなりません。

- **短い窓** — Redisに`SET webhook:<id> 1 NX EX 600`で5〜10分残します。スペックも「Redisに5分保存」を勧めています。即時の再送が集中するときの重複を防ぎます。
- **長い窓** — Stripeは失敗したイベントを**3日**まで指数バックオフで再送します。5分のキャッシュでは3日後の再送は防げません。結局、処理結果を残すテーブルに**イベントIDの一意制約**を置くのが最終防衛線になります。この形は[API冪等キーの実務設計](/ja/posts/idempotency-key-design/)で扱ったものと同じです。

```sql
CREATE TABLE webhook_inbox (
    event_id     text        PRIMARY KEY,      -- webhook-id原文
    received_at  timestamptz NOT NULL DEFAULT now(),
    payload      jsonb       NOT NULL,
    processed_at timestamptz
);
-- INSERT ... ON CONFLICT (event_id) DO NOTHING → 0行なら受信済み
```

### 4.3 `2xx`は「受付」で、処理はその後

提供元は`2xx`を受け取ると再送を止めます。だから重い処理を応答前にやると、応答が遅いほど再送が重なります。定石は**検証 → 保存 → `2xx` → 非同期処理**です。

注意点があります。`2xx`を先に返すと、その後の処理が失敗しても提供元は送り直しません。だから「応答前の保存」が必須です。保存せずキューに入れるだけで`200`を返すと、プロセスが落ちた瞬間にイベントが消えます。保存はDB(または耐久性のあるキュー)にし、処理失敗はこちらのリトライとDLQで扱います。

### 4.4 失敗応答をどう返すか

- **`5xx`** — 「いまは処理できない、もう一度送れ」。一時障害向けです。
- **`4xx`** — 「このリクエストは直すべき」。ただしStripeを含むほとんどの提供元は`4xx`でも再送を続けます。`400`を返すとバグを隠して再送だけが積み上がります。署名失敗は`401`で残しつつ、アラートを張って原因を見ます。
- **重複** — `200`で返します。`409`を返すと提供元は失敗と見て再送を続けます。

### 4.5 順序は保証されない

再送と並列処理のため、`payment.succeeded`が`payment.created`より先に届くことがあります。解決は三つのうち一つです。

- イベントに単調増加のシーケンスかバージョンを入れ、**低いバージョンは無視**します。
- イベント本文を信じず、**現在の状態をAPIで引き直して**判断します(最も確実です)。
- 状態遷移を条件付きUPDATEにし、すでに過ぎた遷移は0行更新で流します。

## 5. 送る側 ①：Outboxとリトライ

### 5.1 イベント発生のトランザクションからHTTPを撃たない

```java
@Transactional
public void pay(Order order) {
    orderRepository.save(order.markPaid());
    outbox.save(WebhookEvent.of("order.paid", order));   // 同じトランザクション
                                                 // ここでHTTP呼び出しは禁止
}
```

トランザクション内で外部HTTPを呼ぶと二つが壊れます。コミット前に外へ知らせることになり(ロールバックすると嘘のイベントが残ります)、外部の遅延がDBコネクションを握ります。Outboxに保存しておき、別のワーカーが取り出して送ります。ポーリング・`SKIP LOCKED`・CDCの選択は[Transactional Outboxパターンの実務設計](/ja/posts/transactional-outbox-pattern/)に整理しました。

### 5.2 再送ポリシー

- **成功は`2xx`だけ。** `3xx`は失敗とみなします(Stripeもリダイレクトを失敗として扱います)。自動リダイレクト追跡はSSRF防御を迂回する近道でもあります。
- **指数バックオフ + ジッター。** `sleep = random(0, min(cap, base × 2^attempt))`のような上限付きFull Jitterを使います。固定間隔だと、失敗したエンドポイントが同じ秒に集中してまた倒れます。
- **期間を決める。** Stripeは本番で3日、サンドボックスで数時間のうちに3回再送します。こちらが提供元なら「何日間、何回」をドキュメントに書き、そのとおりに守ります。
- **タイムアウトは短く。** 接続5秒・読み取り10秒程度にして、試行全体にデッドラインを置きます。階層ごとのタイムアウト設計は[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)を参照してください。
- **エンドポイント単位で隔離する。** 顧客Aのコールバックが30秒かかるせいで顧客Bへの送信が遅れてはいけません。エンドポイントごとの同時実行上限(バルクヘッド)とサーキットブレーカーを置きます([サーキットブレーカーとリトライの実務設計](/ja/posts/circuit-breaker-and-retry-design/))。
- **諦めたあと。** 再送を使い切ったイベントはDLQに残し、エンドポイントを無効化して顧客に知らせます。黙って捨てると、顧客はイベントが来ていないことにも気づけません。

### 5.3 署名は送るときに計算する

```java
byte[] payload = objectMapper.writeValueAsBytes(event);   // このバイト列をそのまま送る
String id = event.webhookId();                            // イベントごとに固定
String ts = String.valueOf(Instant.now().getEpochSecond()); // 試行ごとに新しく
String msg = id + "." + ts + ".";
byte[] sig = hmacSha256(keyBytes, concat(msg.getBytes(UTF_8), payload));
```

- **シリアライズしたバイト列と送るバイト列が同じであること。** 送信直前に一度だけシリアライズし、その配列をそのまま使います。
- **`id`は再送でも固定、`ts`は試行ごとに新しく。** 受ける側が「古い再送」を拒否せず「古いリプレイ」を拒否できる組み合わせです。
- **シークレットはエンドポイントごとに別。** 一つを複数の顧客で共有すると、一箇所が破られたときに全部を偽造できます。
- **入れ替え期間は署名を二つ送る。** ヘッダーが空白区切りのリストである理由です。

## 6. 送る側 ②：SSRF — 最も致命的な穴

顧客がコールバックURLを入力し、うちのワーカーがそのURLへリクエストを送る瞬間、うちのサーバーは**攻撃者が指定したアドレスに接続する代理人**になります。これがSSRFです。

### 6.1 遮断すべきアドレス

| 帯域 | 例 | 理由 |
|---|---|---|
| ループバック | `127.0.0.1/8`, `::1` | 同一ホストの管理ポート |
| プライベート | `10/8`, `172.16/12`, `192.168/16`, `fc00::/7` | 内部サービス |
| リンクローカル | `169.254.0.0/16`, `fe80::/10` | クラウドメタデータ(`169.254.169.254`) |
| 予約など | `0.0.0.0/8`, `100.64/10`, `ff00::/8` | 意味のない宛先・マルチキャスト |
| IPv4マップIPv6 | `::ffff:127.0.0.1` | 上のリストの回避 |

`169.254.169.254`はAWS・GCP・Azureのインスタンスメタデータです。ロールが付いたインスタンスでは、そこへのリクエストが一時認証情報を返します。AWSはIMDSv2でトークンを要求してリスクを下げましたが、ロール権限のあるサーバーでは今も有効な攻撃です。GCPの`metadata.google.internal`のように**ホスト名**で到達する経路も一緒に塞ぎます。

数値表記も見ます。`http://2130706433/`(10進)、`http://0x7f000001/`(16進)、`http://0177.0.0.1/`(8進)は、パーサーによっては`127.0.0.1`と解釈されます。URLの文字列ではなく、**最終的に解決されたIP**で判断します。

### 6.2 罠：検証時のDNSと接続時のDNSは違う(リバインディング)

```
1) 検証: customer.com → 203.0.113.10 (公開IP) → 通過
2) 攻撃者: TTL 0〜1秒でDNSの応答を10.0.0.5に変える
3) HTTPクライアント: customer.comを再解決 → 10.0.0.5へ接続
```

検証と実際の接続の間に時間があり、その間にDNSを二度引くと検証が無意味になります(TOCTOU)。防御は**解決したIPにソケットを固定**することです。接続時にDNSを引き直させません。

- **OkHttp(Java)** — `Dns`インターフェースを実装し、検証したアドレスをそのまま返します。TLS検証とSNIは元のホスト名で行われます。
- **Go** — `net.Dialer.Control`で接続直前のアドレスを受け取り、プライベートIPなら`syscall.EACCES`で切ります。解決済みのIPが渡るので再解決の窓がありません。
- **Node.js(undici)** — `new Agent({ connect: { lookup } })`に検証する`lookup`を入れます。
- **curl** — `CURLOPT_RESOLVE`(CLIは`--resolve`)で`ホスト:443:IP`を固定します。

JVM標準の`HttpClient`にはDNS解決を差し替える公式のフックがありません。そのためJavaではOkHttpやApache HttpClient 5のようにリゾルバを注入できるクライアントを使うか、次のイグレスプロキシで迂回するのが現実的です。

### 6.3 より確実な道：イグレスプロキシ

```mermaid
flowchart TB
  W["送信ワーカー"] --> P["イグレスプロキシ"]
  P --> V{"宛先IPは公開網か?"}
  V -->|"いいえ"| X["遮断・記録"]
  V -->|"はい"| C["公開IPへ接続"]
  C --> H{"3xx応答?"}
  H -->|"はい"| F["失敗として扱う・追跡しない"]
  H -->|"いいえ"| S{"2xx?"}
  S -->|"はい"| OK["成功"]
  S -->|"いいえ"| R["再送キュー"]
```

Stripeが公開した[Smokescreen](https://github.com/stripe/smokescreen)がこの種のプロキシです。アプリケーションはプロキシにだけ出て、プロキシが宛先IPを検査し、プライベート網なら拒否します。アプリケーションごとにクライアント別の固定コードを入れるより、ネットワーク境界で一度止めるほうが、新しい言語やライブラリが入っても漏れません。Kubernetesならアウトバウンド専用サブネットとネットワークポリシーで「インターネットはプロキシ経由のみ」を強制できます。

### 6.4 そのほかの規則

- **`https`だけを許可し、証明書を検証します。** プライベートCAや自己署名を許すと、中間者に本文を渡します。
- **リダイレクトを追わない。** 1ホップだけ許すか、追うたびに同じIP検証をやり直します。
- **応答サイズを制限する。** 無限ストリームを読むとワーカーが止まります。
- **応答本文をユーザーに返さない。** ブラインドSSRFでも内部ポートスキャンとタイミングの情報は漏れます。
- **URL検証は保存時と送信時の両方で。** 保存時だけ検査すると、DNSや設定が変わったあとに破られます。

## 7. チェックリスト

**受ける側**

- [ ] 署名を**生のバイト列**で検証している(DTOの再シリアライズ禁止)
- [ ] 定数時間比較(`MessageDigest.isEqual`・`timingSafeEqual`・`compare_digest`)である
- [ ] タイムスタンプの許容誤差が300秒で、`0`で切っていない
- [ ] `whsec_`キーをエコシステムに合わせて解釈している(base64デコードか文字列そのままか)
- [ ] `webhook-id`で重複を防ぎ、DBの一意制約まである
- [ ] 検証前に本文サイズを制限している(1MB)
- [ ] 署名失敗率をメトリクスとアラートで見ている

**送る側**

- [ ] イベントをOutboxに保存し、ワーカーが送っている
- [ ] 成功は`2xx`だけ、`3xx`は失敗
- [ ] 指数バックオフ + ジッター、期間と回数の上限がある
- [ ] エンドポイントごとの同時実行数とサーキットブレーカーで隔離している
- [ ] 署名対象は`id.timestamp.body`で、`id`は固定・`ts`は試行ごとに更新
- [ ] プライベート・ループバック・リンクローカルIPを遮断し、解決済みIPにソケットを固定している
- [ ] リダイレクトを追わない
- [ ] 再送を諦めたイベントをDLQに残して顧客に知らせる

## まとめ

Webhookは「HTTPリクエストを1本送って受ける仕事」ではなく、認証されていない入力を at-least-once で受け入れ、こちらが他人のアドレスへ出ていく唯一の経路を管理する仕事です。受ける側で実際に壊れるのは、たいてい署名アルゴリズムではなく**本文を再シリアライズしたコード**と**タイムスタンプ検証を切った設定**で、送る側で大きく損をするのは、たいてい再送不足ではなく**コールバックURLをそのまま信じたコード**です。

この二つの境界を先に立てておけば、その上に足す決済・配送・通知の連携は期待どおりに動きます。イベントを安全に積む方法は[Transactional Outboxパターンの実務設計](/ja/posts/transactional-outbox-pattern/)と[API冪等キーの実務設計](/ja/posts/idempotency-key-design/)に、再送の殺到を防ぐ設定は[サーキットブレーカーとリトライの実務設計](/ja/posts/circuit-breaker-and-retry-design/)に続けて整理してあります。
