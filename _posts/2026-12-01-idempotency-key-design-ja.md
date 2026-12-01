---
layout: post
title: "API の冪等キー実務設計 — IETF ドラフト、PostgreSQL のロック、リトライ方針"
summary: "タイムアウト1回が二重決済になるのを防ぐ Idempotency-Key を、IETF ドラフト draft-ietf-httpapi-idempotency-key-header-09(2026年11月21日)の構文・指紋・エラーコード(400・409・422)に合わせて設計します。PostgreSQL の一意制約と ON CONFLICT で同時リクエストを1文で処理するテーブル・SQL・Spring Boot のコード、同じトランザクションに入れるか別コミットにするかの判断基準、4xx・5xx を保存するか、リース期限と引き継ぎ、Redis を前段に置くときの落とし穴、Stripe・Adyen と比較した保存期間、リトライのたびに新しい UUID を作ってしまうクライアント側の不具合までまとめました。"
image: /img/og/idempotency-key-design-ja.png
image_alt: "API の冪等キー実務設計 — IETF ドラフト、PostgreSQL のロック、リトライ方針"
category: 開発
lang: ja
ref: idempotency-key-design
permalink: /ja/posts/idempotency-key-design/
---

<dl class="facts">
  <div><dt>ドラフト</dt><dd>-09<small> 2026.11.21</small></dd></div>
  <div><dt>同時リクエスト</dt><dd>409<small> Conflict</small></dd></div>
  <div><dt>キー再利用</dt><dd>422<small> Unprocessable</small></dd></div>
  <div><dt>要点</dt><dd>一意制約<small> がロック</small></dd></div>
</dl>

## タイムアウト1回が生む2つの事実

`POST /orders` で注文を作る API を考えます。クライアントがリクエストを送り、30秒待っても応答がありません。このときクライアントが知っていることは **「わからない」** の一言だけです。

- サーバーがリクエストを受け取っていないかもしれない → もう一度送るべき。
- 注文を作ってコミットまで終え、応答だけが失われたかもしれない → もう一度送ると注文が2つになる。

この曖昧さはネットワークが少し揺れるだけで生まれます。再送しなければ注文は消え、再送すれば重複します。どちらも悪いのは、HTTP の `POST` が **もともと冪等ではない** からです。RFC 9110 は `OPTIONS`・`HEAD`・`GET`・`PUT`・`DELETE` を冪等、`POST`・`PATCH` をそうでないと定めています([RFC 9110](https://www.rfc-editor.org/rfc/rfc9110))。

解決策は、サーバーが「このリクエスト、さっきのあれだ」と見分けることです。クライアントが **ユーザーの意図1つにつき1回** 生成したキーをヘッダーに載せ、サーバーはそのキーでリクエストと結果を覚えます。このヘッダーの名前と振る舞いを IETF の HTTPAPI ワーキンググループが文書にまとめており、2026年11月21日公開の **draft-ietf-httpapi-idempotency-key-header-09** が最新です。

## ドラフトが決めたこと、決めていないこと

ドラフトは14ページの WG 文書(Standards Track 志向、2027年5月25日失効)で、[本文](https://www.ietf.org/archive/id/draft-ietf-httpapi-idempotency-key-header-09.html)のうち実務で効くのは5点です。

| 項目 | ドラフトの記述 |
|---|---|
| 構文 | `Idempotency-Key` は Item Structured Header Field([RFC 9651](https://www.rfc-editor.org/rfc/rfc9651))で、値は **String** |
| 一意性 | キーは一意でなければならず、**別のペイロードに再利用してはならない**。UUID([RFC 9562](https://www.rfc-editor.org/rfc/rfc9562))を推奨 |
| 指紋 | ペイロードの指紋(fingerprint)をキーと一緒に保存し、**別リクエストへのキー再利用**を検出してよい |
| 有効期限 | リソースが期限ポリシーを定め、文書に公開すべき(RECOMMENDED) |
| エラー | キー欠落 `400`、同じキーで別ペイロード `422`、元リクエスト処理中の再送 `409` |

実務で重要なのは次の2点です。

**1つ目、値が String なので引用符が正規形です。** 構造化ヘッダーの構文では文字列を二重引用符で囲みます。

```http
Idempotency-Key: "8e03978e-40d5-43e8-bc93-6894a57f9324"
```

ドラフトの例もこの形です。ただし Stripe・Adyen などの既存 API は引用符なしの値を受け付けてきたので、**受け取るときは両方を許し、保存は引用符を外した値で** 行うのが安全です。クライアントを新しく作るなら、ドラフトどおり引用符を付けてください。

**2つ目、ドラフトは「再生された」ことを示すヘッダーを定めていません。** 元のリクエストと同じ状態コードと本文を返すところまでが要件で、それ以降はサーバーの裁量です。私は再生応答に `Idempotent-Replayed: true` を付けています。「いま初回の応答を見ているのか、キャッシュされた応答を見ているのか」がログで即座に区別できるからです。

全体の流れはこうなります。

```mermaid
sequenceDiagram
  autonumber
  participant C as "クライアント"
  participant A as "API サーバー"
  participant D as "PostgreSQL"
  participant P as "決済プロバイダ"
  C->>A: "POST /orders + Idempotency-Key"
  A->>D: "キーを確保 (INSERT ... ON CONFLICT DO NOTHING)"
  D-->>A: "1行 = このリクエストがキーを保持"
  A->>P: "オーソリ要求"
  P-->>A: "承認"
  A->>D: "state=completed、応答本文を保存"
  A-->>C: "201 Created"
  Note over C,A: "応答が失われる (クライアントのタイムアウト)"
  C->>A: "同じキーで再送"
  A->>D: "同じキーを照会"
  D-->>A: "completed + 保存済み応答"
  A-->>C: "201 Created (再生、決済は1回)"
```

ドラフトの `409` は、この図の **3行目と6行目の間** に再送が割り込んだ場合です。元のリクエストがまだ決済プロバイダの応答を待っているなら、サーバーは「同じキーで1件が処理中だ」と答えるべきです。

## PostgreSQL のテーブル1つで済ませる

冪等ストアで最も多い失敗が **「調べて、なければ挿入」** です。

```sql
-- これはだめ
SELECT ... FROM idempotency_key WHERE key = ?;  -- 行なし
INSERT INTO idempotency_key ...;                -- 2つのリクエストが同時にここへ
```

同じ瞬間に調べた2つのリクエストは、どちらも「行なし」を見て両方挿入します。この競合はアプリケーションコードでは塞げません。**一意制約だけが確実な調停者** です。

```sql
CREATE TABLE idempotency_key (
    scope                  text        NOT NULL,   -- テナント + API 資格情報
    key                    text        NOT NULL,   -- クライアントが送った値 (引用符を除去)
    fingerprint            bytea       NOT NULL,   -- method + path + 正規化した本文の SHA-256
    state                  text        NOT NULL DEFAULT 'in_progress'
                           CHECK (state IN ('in_progress', 'completed')),
    locked_at              timestamptz NOT NULL DEFAULT now(),  -- リース開始時刻
    response_status        int,
    response_content_type  text,
    response_body          bytea,
    created_at             timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (scope, key)
);

-- 期限切れ削除ジョブ用
CREATE INDEX idempotency_key_expires_at ON idempotency_key (created_at);
```

設計上の要点は4つです。

- **`PRIMARY KEY (scope, key)`**: キーだけで一意にすると、テナント A がテナント B のキーを推測して他人の応答を読めてしまいます。ドラフトの Security Considerations が勧めるのがまさにこの複合キーです。`scope` にはテナント ID と API 資格情報を入れます。
- **`fingerprint` は `bytea`**: ハッシュを hex 文字列で保存すると2倍になります。SHA-256 は32バイトです。
- **`locked_at` は監視役**: キーを持つワーカーが死ぬと、行は永遠に `in_progress` で残ります。リース時間を決め、超過した行は別のリクエストが引き継ぎます。
- **応答本文も保存**: 状態コードだけだと、再送したクライアントは `201` だけ受け取り `id` を受け取れません。`Content-Type` も一緒に保存します。

キーの確保は1文です。

```sql
INSERT INTO idempotency_key (scope, key, fingerprint)
VALUES (:scope, :key, :fp)
ON CONFLICT (scope, key) DO NOTHING;
```

**1行返れば、このリクエストがキーの持ち主です。** 0行なら先に誰かが確保しているので、既存の行を見ます。ここで PostgreSQL の挙動が効きます。同じキーの挿入がまだコミットされていない場合、2つ目の `INSERT` は推測せず **待ちます**。だから「まだ処理中」と「もう完了」が混ざりません。ただしその待ちはコネクションを掴むので、確保は短いトランザクションで終え、本処理は外で行います。

分岐は4つに整理できます。

```mermaid
flowchart TD
  S["POST / PATCH + Idempotency-Key"] --> V{"形式検証 OK?"}
  V -- "いいえ" --> E400["400 + application/problem+json"]
  V -- "はい" --> I["INSERT ... ON CONFLICT DO NOTHING"]
  I --> R{"1行挿入?"}
  R -- "はい" --> RUN["本処理を実行"]
  R -- "いいえ" --> SEL["既存行をロックして取得 (FOR UPDATE)"]
  SEL --> F{"fingerprint 一致?"}
  F -- "いいえ" --> E422["422 キーの再利用"]
  F -- "はい" --> ST{"state"}
  ST -- "completed" --> REP["保存した状態と本文を再生"]
  ST -- "in_progress / リース有効" --> E409["409 + Retry-After"]
  ST -- "in_progress / リース切れ" --> RUN
```

この順序には理由があります。**指紋の検査を状態の検査より先** に行うこと。逆にすると、別のリクエストにキーを誤用したクライアントに **他人の応答を返して** しまいます。ドラフトも、指紋が一致しない場合は元リクエストの結果を返さないよう明記しています。

### Spring Boot の実装

Spring MVC で最も手を入れずに済むのは `OncePerRequestFilter` です。`@RequestBody` のデシリアライズが終わると元のバイト列は取れないので、フィルターでリクエストを包んで指紋を計算します。

```java
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 10)
public class IdempotencyFilter extends OncePerRequestFilter {

    private static final Set<String> METHODS = Set.of("POST", "PATCH");

    private final IdempotencyStore store;

    public IdempotencyFilter(IdempotencyStore store) {
        this.store = store;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res,
                                    FilterChain chain) throws ServletException, IOException {
        String header = req.getHeader("Idempotency-Key");
        if (header == null || !METHODS.contains(req.getMethod())) {
            chain.doFilter(req, res);
            return;
        }
        String key = IdempotencyKeys.normalize(header);      // 引用符を外し、長さと文字種を検証
        if (key == null) {
            writeProblem(res, 400, "Idempotency-Key is malformed");
            return;
        }

        var request = new ContentCachingRequestWrapper(req, 1_048_576);
        byte[] body = request.getInputStream().readAllBytes();   // キャッシュされ、コントローラーも再読できる
        byte[] fp = IdempotencyKeys.fingerprint(req.getMethod(), req.getRequestURI(), body);
        String scope = IdempotencyKeys.scopeOf(req);              // テナント + 資格情報

        switch (store.claim(scope, key, fp)) {
            case IdempotencyStore.Replay r -> {
                res.setStatus(r.status());
                if (r.contentType() != null) res.setContentType(r.contentType());
                res.setHeader("Idempotent-Replayed", "true");
                res.getOutputStream().write(r.body());
            }
            case IdempotencyStore.InProgress ignored ->
                writeProblem(res, 409, "A request is outstanding for this Idempotency-Key");
            case IdempotencyStore.Mismatch ignored ->
                writeProblem(res, 422, "Idempotency-Key is already used");
            case IdempotencyStore.Proceed ignored -> {
                var response = new ContentCachingResponseWrapper(res);
                chain.doFilter(request, response);                // ここでコントローラーとサービスが動く

                byte[] out = response.getContentAsByteArray();    // 送信前に複製
                int status = response.getStatus();
                if (status < 500) {
                    store.complete(scope, key, status, response.getContentType(), out);
                } else {
                    store.release(scope, key);                    // 副作用が確実にない場合だけ
                }
                response.copyBodyToResponse();                    // クライアントへ実際に送信
            }
        }
    }
}
```

`ContentCachingRequestWrapper` に渡したキャッシュ上限に注意してください。上限を超えるとキャッシュが切り詰められ、**指紋が元の本文と一致しなくなります**。大きなアップロードを受ける API なら、フィルターの前段で `Content-Length` を見て `413` で切るか、本文ではなくフィールド単位で指紋を計算します。

保存側は短いトランザクション2つのメソッドです。

```java
@Component
public class IdempotencyStore {

    public sealed interface Claim permits Proceed, Replay, InProgress, Mismatch {}
    public record Proceed() implements Claim {}
    public record Replay(int status, String contentType, byte[] body) implements Claim {}
    public record InProgress() implements Claim {}
    public record Mismatch() implements Claim {}

    private static final Duration LEASE = Duration.ofSeconds(30);
    private final JdbcClient jdbc;
    private final TransactionTemplate tx;

    public Claim claim(String scope, String key, byte[] fp) {
        int inserted = jdbc.sql("""
                INSERT INTO idempotency_key (scope, key, fingerprint)
                VALUES (:scope, :key, :fp)
                ON CONFLICT (scope, key) DO NOTHING
                """)
            .param("scope", scope).param("key", key).param("fp", fp)
            .update();
        if (inserted == 1) return new Proceed();

        return tx.execute(t -> {
            var row = jdbc.sql("""
                    SELECT fingerprint, state, locked_at,
                           response_status, response_content_type, response_body
                      FROM idempotency_key
                     WHERE scope = :scope AND key = :key
                     FOR UPDATE
                    """)
                .param("scope", scope).param("key", key)
                .query(KeyRow.class).optional().orElse(null);

            if (row == null) return new Proceed();              // 削除ジョブと競合した場合
            if (!MessageDigest.isEqual(row.fingerprint(), fp)) return new Mismatch();
            if ("completed".equals(row.state()))
                return new Replay(row.responseStatus(), row.responseContentType(), row.responseBody());
            if (row.lockedAt().isAfter(Instant.now().minus(LEASE))) return new InProgress();

            jdbc.sql("UPDATE idempotency_key SET locked_at = now() WHERE scope = :scope AND key = :key")
                .param("scope", scope).param("key", key).update();
            return new Proceed();                               // 死んだリクエストのキーを引き継ぐ
        });
    }
}
```

`row == null` の分岐は実際にごくまれに起きます。期限切れ削除ジョブが `INSERT` と `SELECT` の間に行を消した場合です。そのときは `INSERT` から再試行してください(3回もあれば十分です)。再試行がないと、「キーが無いのに処理もできない」リクエストになります。

## 同じトランザクションか、別コミットか

ここが設計で最も意見が分かれるところです。答えは **副作用がデータベースの外にどこまで及ぶか** で決まります。

| 副作用 | 推奨 | 理由 |
|---|---|---|
| DB 書き込みのみ (注文・投稿・ポイント) | **1トランザクション**: キー確保 → 本処理 → 応答保存 → コミット | ロールバックすればキー行も消え、再送がすぐ再実行されます。「やったかどうか」が曖昧な区間がありません |
| 外部 API 呼び出し (決済・配送・通知) | **キー確保をコミット → 外部呼び出し → 応答をコミット** | 外部呼び出しはロールバックできません。途中で死んだらリース切れ後に引き継いで仕上げます |

前者なら、フィルターの `claim` をやめて、**サービスのメソッド内** で `TransactionTemplate` に3段階をまとめます。

```java
public OrderResponse create(Long tenantId, String key, CreateOrderRequest req) {
    byte[] fp = IdempotencyKeys.fingerprint("POST", "/orders", req);
    return tx.execute(t -> {
        var claim = store.claimInTx(tenantId, key, fp);   // 同じトランザクションで INSERT
        if (claim instanceof IdempotencyStore.Replay r) return r.asOrderResponse();
        if (claim instanceof IdempotencyStore.InProgress) throw new IdempotencyConflictException();
        if (claim instanceof IdempotencyStore.Mismatch) throw new IdempotencyMismatchException();

        OrderResponse created = orderService.place(tenantId, req);   // 実際の注文作成
        store.completeInTx(tenantId, key, 201, created);             // 応答も同時に保存
        return created;
    });
}
```

この形の利点は、**「注文はできたが冪等キーが残っていない」状態が存在しない** ことです。同じコミットに入るからです。逆に外部決済が挟まると、そうはいきません。

外部呼び出しが絡むなら、キーを **小さなワークフロー** として扱います。Stripe の Brandur Leach がまとめた方式と同じ系統です。行に `recovery_point` 列を持たせ `started` → `payment_authorized` → `completed` のように進行点を記録すれば、引き継いだリクエストが最初からやり直すか、承認後から続けるかを決められます。ただし引き継ぎには注意が必要です。

> リース切れはワーカーが遅かったという意味で、死んだという意味ではありません。止まっていたワーカーが後から目覚めて決済を承認し、新しい持ち主も承認すれば二重決済になります。だから **決済プロバイダにも自前の冪等キーを必ず送って** ください(ほとんどの PG が `Idempotency-Key` を受け付けます)。自分のキーが2回処理されても、請求は1回で済みます。

キーのライフサイクルは状態図1つにまとまります。

```mermaid
stateDiagram-v2
  state "実行中" as IP
  state "完了" as DONE
  [*] --> IP: キーの初回使用
  IP --> DONE: 応答を保存
  IP --> IP: リース切れ後に別リクエストが引き継ぐ
  DONE --> [*]: 保存期間の経過後に削除
```

## 5xx と 4xx を保存するか

「応答を保存する」と決めると、全部保存したくなります。しかし方針を誤ると、クライアントが **永遠に失敗する応答を再生** され続けます。

| 結果 | 保存 | 再送時 |
|---|---|---|
| 2xx | する | 保存した状態と本文をそのまま再生 |
| 4xx — リクエスト検証の失敗(400, 422) | しない | 同じキーで再送すれば再検証 |
| 4xx — ビジネス上の拒否(在庫なしなど) | 方針次第 | 保存すれば同じ答え、しなければ再試行。**同じ答えを返すほうを勧めます** |
| 429, 503 | しない | サーバーが処理していないので再送を許可 |
| 5xx | しない(またはリース切れ待ち) | 副作用の有無を確認してから再実行 |

Stripe API v1 は少し違います。**エンドポイントの実行が始まった後は 500 も保存** し、同じキーの再送にその 500 を返します。一方、検証失敗や同時リクエストの衝突のように実行が始まっていない要求は保存しません。どちらでも一貫した原則は同じです。**「実行が始まったか」で保存可否を分ける** ということです。

409 と 422 は保存しません。結果ではなく、その瞬間の事実だからです。409 は数秒で消えますし、422 はクライアントがキーを誤用したという話で、リクエストの結果ではありません。

## Redis を前段に置くとき

参照が多いと Redis を前に置きたくなります。可能ですが、**Redis を真実の源にしてはいけません**。

```bash
# よく見る形
SET idem:{tenant}:{key} "in_progress" NX PX 30000
```

この1行はアトミックで、同時リクエストをよく止めます。問題はその次です。

- **TTL が処理時間より短いと** 2つ目のリクエストが通過して二重実行になります。処理時間がばらつくなら、TTL をいくら延ばしてもいつか破られます。
- **Redis が再起動したりフェイルオーバーすると** キーが消えます。AOF/RDB の設定によっては数秒から数十秒分が失われ、その間の再送が重複になります。
- **応答本文の保存には向きません。** 再生本文まで Redis に置くと、その退避ポリシーが API の契約になってしまいます。

そこで実務では **2段構成** にします。Redis は高速な一次フィルター(同じキーの殺到を DB まで通さない)で、**最終判定は PostgreSQL の一意制約** が行います。Redis で `NX` が失敗したら 409 を返しつつ、DB の行が `completed` なら再生応答を返します。Redis が丸ごと消えても、DB が最後の防波堤として残ります。

逆に **単一インスタンス内だけ** で重複を防げばよい場合(バッチの二重起動防止など)は、Redis だけで足ります。その場合も TTL は「最大処理時間 × 3」のように余裕を取り、処理時間を計測して監視してください。

## 実際のサービスはどうしているか

| | Stripe API v1 | Stripe API v2 | Adyen | IETF draft-09 |
|---|---|---|---|---|
| ヘッダー | `Idempotency-Key` | `Idempotency-Key` | `idempotency-key` | `Idempotency-Key` (String) |
| 保存期間 | 24時間 | 30日 | 7〜14日 | サーバーが公開 |
| 対象メソッド | `POST`(`DELETE` は無効) | `POST`・`DELETE` | `POST` | `POST`・`PATCH` |
| 同じキーで再送 | 最初の応答(500 を含む)を再生 | 失敗した作業を続行し、更新された応答を返す | 最初の応答を返す | 意図に沿った応答 |
| 処理中の再送 | — | — | `409`/`422`、エラーコード 704 | `409` |
| キー再利用(別本文) | エラー | — | — | `422` |
| キー長 | 255文字 | 255文字 | 64文字 | サーバーが定める |

読み方があります。**保存期間は「再送ウィンドウ」と同じ** です。24時間は決済 API に十分で、30日はもっとゆっくり再送しうる v2 クライアントの性格を反映しています。Adyen は7〜14日で、キーを **会社アカウント単位** で一意に管理します。ドラフトの `scope` を実際に適用した例です。

Adyen の文書には実務的な一文があります。同じキーで同時に2つのリクエストが来ると、**片方は処理され、もう片方は transient error** を受け取り、その応答に `transient-error: true` ヘッダーが付いて **「同じキーで後から再送してよい」** という信号になる、というものです。409 を返すだけで「いつ再送してよいか」を伝えない API は、クライアントに推測を強います。`Retry-After` を付けるか、こうした明示的な信号を用意するほうがよいです。

## クライアント側でほとんどが崩れる

サーバーをどれだけ作り込んでも、クライアントが **再送のたびに新しい UUID を作れば** 意味がありません。これは思ったよりよくあります。再試行ループの中で `UUID.randomUUID()` を呼ぶ、モバイルアプリが送信後に落ちて再起動時に新しいキーを作る、といったケースです。

クライアントが守るべきことは3つです。

1. **キーはユーザーの意図1つにつき1つ。** 「支払う」を押した時点でキーを作り、成功応答を受け取るまでそのキーを使います。
2. **送信前に保存する。** アプリが落ちて復帰しても同じキーを使う必要があります。`localStorage` や SQLite に `(意図, キー)` を残し、成功応答で消します。
3. **再送は指数バックオフ + ジッター。** 再送の殺到はサーバーをより長く落とします。

`4xx` のうち `409` は再送してよい信号、`422` は **再送してはいけない** 信号です(キーを作り直す必要があります)。`400` はキーを送っていないのでクライアントの不具合です。

## 残る落とし穴

**指紋の正規化。** 同じリクエストなのに指紋が変わると、正常な再送が 422 で拒否されます。よくある原因は JSON オブジェクトのキー順、省略された既定値(`currency` 省略 vs `"USD"` 明示)、クライアントが毎回入れるタイムスタンプです。方法は2つです。

- **生のバイト列をハッシュ**: 実装が簡単で本文をそのまま保てます。代わりにキー順が違うだけで別リクエストになります。
- **正規化してからハッシュ**: DTO を固定のフィールド順でシリアライズし、既定値を埋めてからハッシュします。タイムスタンプのような毎回変わるフィールドは除外リストに入れます。

小さなサービスなら生ハッシュで始め、422 が実際に出始めたら正規化へ移すのが現実的です。

**指紋に何を入れるか。** ドラフトは「ペイロードの指紋」としか言いません。実務では `method + path + 本文` を入れます。path を抜くと `/orders` と `/refunds` に同じキーが使えてしまい、別種のリクエストに他人の応答が再生されます。`scope` にテナントを入れるのも同じ理由です。

**キーに個人情報を入れない。** メールアドレスや電話番号をキーにすると、ログと監視にそのまま残ります。ドラフトも UUID を勧めています。

**GET・DELETE には送らない。** すでに冪等で、ストアを浪費するだけです。

**「冪等キー = exactly once」ではありません。** 冪等キーは **クライアントの再送ウィンドウ内** の重複実行を防ぎます。内部の非同期コンシューマー(Kafka コンシューマー、バッチ)が同じイベントを2回処理する問題は別で、イベント ID による重複排除やアウトボックスパターンで解きます。冪等キーは「HTTP リクエストの再送」という狭い問題を非常によく解く道具です。

**ゲートウェイの再送も同じキーを使う必要があります。** ロードバランサーやサービスメッシュが 5xx で自動再送するとき新しいキーを作れば、アプリケーションの手前で重複が生まれます。再送ポリシーを持つ層が **元のリクエストのヘッダーをそのまま保つか** を確認してください。

## 期限と削除

キーは無限に溜まります。決済 API で毎秒100件なら1日864万行、1か月で2.6億行です。方針は2つです。

- **バッチ削除**: `DELETE FROM idempotency_key WHERE created_at < now() - interval '24 hours' LIMIT 10000;` を繰り返します。`created_at` のインデックスが必要で、`LIMIT` でロックを短く保ちます。
- **パーティション**: `created_at` で日単位にパーティションを切り、古いものを `DROP` します。大量削除のバキューム負担がなく、運用が楽です。

どちらでも **保存期間を API ドキュメントに書いて** ください。ドラフトが RECOMMENDED で求めている項目で、クライアントは「いつまで同じキーで再送できるか」を知る必要があります。

## チェックリスト

- [ ] 一意制約は `(scope, key)` か? `scope` にテナントと資格情報が入っているか?
- [ ] 「調べてから挿入」ではなく `INSERT ... ON CONFLICT` でキーを確保しているか?
- [ ] 指紋の検査を状態の検査より先に行っているか?
- [ ] `in_progress` にリース時間があり、期限切れのキーを引き継ぐ経路があるか?
- [ ] 応答の **本文** まで保存して再生しているか? `Content-Type` は?
- [ ] 5xx を保存していないか? 方針が「実行開始の有無」で一貫しているか?
- [ ] 409 に `Retry-After` や再送可能の信号を付けているか?
- [ ] 外部決済プロバイダにも別の冪等キーを送っているか?
- [ ] クライアントは再送の間もキーを保持しているか? アプリ再起動でも?
- [ ] 期限ポリシーがあり、文書に公開しているか?

冪等キーは派手な技術ではありません。テーブル1つ、一意制約1つ、そして「実行が始まったか」という問い1つでほとんどが片づきます。ただしこの3つのどれかが欠けると、静かに二重決済が生まれ、そのときにはもう遅いのです。
