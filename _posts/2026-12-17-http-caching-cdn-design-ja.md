---
layout: post
title: "HTTPキャッシュとCDN実務設計：Cache-Control、ETag、VaryからNginx・CloudFront・Springまで"
summary: "no-cacheとno-storeの違い、ETag・Varyのキャッシュキー、Nginxのスタンピード対策4点セット、CloudFrontの罠、SpringのCacheControlとShallowEtagまで実務目線で整理します。"
image: /img/og/http-caching-cdn-design-ja.png
image_alt: "HTTPキャッシュとCDN実務設計：Cache-Control、ETag、VaryからNginx・CloudFront・Springまで"
category: 開発
lang: ja
ref: http-caching-cdn-design
permalink: /ja/posts/http-caching-cdn-design/
---

<dl class="facts">
  <div><dt>条件付き再検証</dt><dd>304</dd></div>
  <div><dt>SWRの例</dt><dd>600s</dd></div>
  <div><dt>gzip応答のETag</dt><dd>Weak</dd></div>
  <div><dt>Nginx stale</dt><dd>updating</dd></div>
</dl>

## 「CDNを入れたら他人のカートが見えてしまった」

運用で一度は見かける光景です。応答を速くしたくて CDN を前に置き、API の応答に `Cache-Control: public, max-age=60` を付けました。ログイン中のユーザーごとに違う応答がエッジにキャッシュされ、数秒後に別のユーザーが同じ URL を開くと、前の人のカートがそのまま降りてきた――。本文はユーザーごとなのにキャッシュキーにはユーザーを分ける値がなく、クッキーをオリジンへ転送する設定だったため `Set-Cookie` まで一緒にキャッシュされていました。

HTTP キャッシュは「長くキャッシュすれば速い」ではなく、**誰が、何を、いつまで再利用してよいかをヘッダで契約する仕事**です。この契約は四つの層でそれぞれ違う形で読まれます。

1. **ブラウザ** — `Cache-Control`、`ETag`、`Last-Modified`、`Vary`
2. **CDN・リバースプロキシ** — 同じヘッダに加えてキャッシュキー（パス・クエリ・指定ヘッダ・クッキー）と TTL ポリシー
3. **オリジン（Spring）** — 応答ヘッダを作り、条件付きリクエストに `304`・`412` で答える
4. **アプリケーションキャッシュ** — Redis などのストアは [Redisキャッシュ実務設計](/ja/posts/redis-cache-design/) で扱いました

この記事は 1〜3 を軸に、`Cache-Control` ディレクティブの正確な意味、`ETag`・`Vary` で作る検証子とキャッシュキー、Nginx・CloudFront の実務設定と罠、Spring Boot での実装まで整理します。基準文書は **RFC 9111（HTTP Caching、2022-06）**、**RFC 5861（stale 拡張）**、**RFC 8246（immutable）** です。

## 1. Cache-Control の解剖 — RFC 9111・5861・8246

### 1.1 保存と再利用は別物：`no-cache` と `no-store`

最も多い誤読が `no-cache` です。名前から「キャッシュ禁止」と読んでしまいますが、RFC 9111 の `no-cache` は **保存は許すが、再利用の前に毎回オリジンへ再検証せよ**という意味です。応答はキャッシュに残り、リクエストのたびに `If-None-Match` で問い合わせます。内容が同じなら `304 Not Modified` で本文なしに終わり、変わっていれば `200` で新しく受け取ります。

**保存そのものを禁止するディレクティブが `no-store`** です。プライベートキャッシュでも共有キャッシュでも、応答をディスクやメモリに残してはいけません。トークンを含む応答、決済情報、個人化されたアカウント画面のように「キャッシュに残るだけでも事故」の応答に使います。

`no-cache` にはフィールド名を付ける形もあります。

```http
Cache-Control: no-cache="Set-Cookie"
```

RFC 9111 のフィールド名形式で、**指定したフィールドだけ**再利用前に再検証せよという意味です。CloudFront のドキュメントも、クッキーをオリジンへ転送しつつ `Set-Cookie` をキャッシュしたくない場合にまさにこのヘッダを勧めています。

### 1.2 ディレクティブ一覧

| ディレクティブ | 出典 | 意味 | よくある誤読・罠 |
|---|---|---|---|
| `no-store` | RFC 9111 | 応答を保存しない | `no-cache` と混ぜると「毎回再検証」が消える |
| `no-cache` | RFC 9111 | 保存可、再利用前に毎回再検証 | 「キャッシュ禁止」ではない |
| `no-cache="Set-Cookie"` | RFC 9111 | 指定フィールドだけ再利用前に再検証 | CDN のクッキー漏洩を防ぐ |
| `private` | RFC 9111 | 単一ユーザー（ブラウザ）のみ保存 | 保存禁止ではない。共有キャッシュだけ除外 |
| `public` | RFC 9111 | 共有キャッシュに保存可 | ユーザーごとの応答に付け事故になる |
| `max-age=N` | RFC 9111 | N 秒間フレッシュに保つ | リクエスト側の指示にも使う（`max-age=0`） |
| `s-maxage=N` | RFC 9111 | **共有キャッシュ専用** TTL、`max-age` より優先 | `proxy-revalidate` の意味を含む |
| `must-revalidate` | RFC 9111 | 期限切れ後、検証失敗なら stale を禁止 | オリジン不通なら `504` |
| `immutable` | RFC 8246 | フレッシュな期間は再検証を省略 | ハッシュ付きファイル名の静的アセットだけに |
| `stale-while-revalidate=N` | RFC 5861 | 期限切れ後 N 秒間 stale を即返し、バックグラウンドで検証 | 窓の中にリクエストが来て初めて動く |
| `stale-if-error=N` | RFC 5861 | オリジン障害時に N 秒まで stale を返す | エラー応答をキャッシュするのとは別 |

`public` と `private` は「保存できるか」ではなく **誰が保存してよいか**を決めます。`private` はブラウザにはキャッシュされてよいが CDN・プロキシのような共有キャッシュには残すなという意味です。逆に `public` は共有キャッシュに保存してよいという宣言なので、ユーザーごとの応答に付けると第 1 節の光景になります。

`s-maxage` は共有キャッシュが見る TTL です。ブラウザは `max-age`、CDN は `s-maxage` を優先します。たとえば `Cache-Control: max-age=0, s-maxage=600` は「ブラウザは毎回検証、CDN は 10 分そのまま配信」という意味で、API の応答によく使う組み合わせです。RFC 9111 は `s-maxage` に `proxy-revalidate` の意味も含めています。

`must-revalidate` は期限切れ後の安全装置です。フレッシュな間は通常どおりキャッシュを使いますが、期限切れ後にオリジンへ届かなければキャッシュは **stale を返さず `504 Gateway Timeout`** を出さなければなりません。障害中に古い残高や在庫を出してはならない応答に使います。`stale-if-error` とは逆向きの指示なので、同じ応答に併記するときは注意が必要です。

### 1.3 RFC 5861 — 期限切れ直後の緩衝地帯

`max-age` が過ぎると、普通のキャッシュは次のリクエストをオリジンまで送って待ちます。その間にオリジンが少し遅い、あるいは落ちていると、ユーザーはその待ち時間やエラーをそのまま見ます。RFC 5861 は期限切れ直後のこの区間を二つのディレクティブで埋めます。

- **`stale-while-revalidate=N`** — 応答が期限切れになってから N 秒以内にリクエストが来たら、キャッシュは **stale を即座に返し、同時に非同期で再検証**します。最初のリクエストも待ちません。ただしこの窓は期限切れの瞬間に自動で先回り更新されるのではなく、窓の中に実際のリクエストが入って初めて再検証が始まります。
- **`stale-if-error=N`** — オリジンが `500`・`502`・`503`・`504` を返すか接続が失敗したら、期限切れ後 N 秒までは保存済みの stale で代わりに答えます。

どちらも RFC 5861 は **Informational** で標準トラックではありませんが、ブラウザ・CDN・Nginx・Spring が広く対応しています。たとえば `max-age=60, stale-while-revalidate=600, stale-if-error=86400` は「60 秒はフレッシュ、その後 10 分は stale を即返して裏で更新、オリジン障害時は 1 日まで stale」という意味です。

```mermaid
flowchart TD
  A["リクエスト到着"] --> B{"キャッシュに<br/>応答があるか"}
  B -->|"ない"| O["オリジンへ要求<br/>MISS"]
  B -->|"ある"| C{"フレッシュか<br/>Age < max-age"}
  C -->|"はい"| H["キャッシュから即応答<br/>HIT"]
  C -->|"いいえ"| D{"stale-while-revalidate<br/>の窓の中か"}
  D -->|"はい"| S["stale を即返却<br/>バックグラウンドで再検証"]
  D -->|"いいえ"| E["条件付きリクエストで再検証"]
  E -->|"304"| F["保存済みを再利用<br/>Age をリセット"]
  E -->|"200"| G["新しい応答に置換"]
  E -->|"オリジン障害"| I{"stale-if-error<br/>の窓の中か"}
  I -->|"はい"| J["stale で応答"]
  I -->|"いいえ・must-revalidate"| K["504 Gateway Timeout"]
```

## 2. 条件付きリクエストと ETag / Last-Modified

### 2.1 304 は「変わっていない」という短い返事

キャッシュした応答が期限切れになったとき、オリジンに「今持っている版はまだ有効か」と尋ねるリクエストが **条件付きリクエスト** です。検証子は二つあります。

- **`ETag`** — 表現（representation）の版を示す印。リクエストでは `If-None-Match` で送ります。
- **`Last-Modified`** — 最終更新時刻。リクエストでは `If-Modified-Since` で送ります。

両方が応答にあれば **`ETag` が優先** です。RFC 9110 はリクエストに `If-None-Match` があれば `If-Modified-Since` を無視するよう定めています。時刻は秒単位で、同じ秒に二度書き換わったファイルを区別できませんが、`ETag` は内容や版をそのまま反映できます。

同じ仕組みが安全でないメソッドでは **書き込み競合の検査** になります。

| リクエストヘッダ | メソッド | 条件不一致の応答 | 用途 |
|---|---|---|---|
| `If-None-Match` | GET・HEAD | `304 Not Modified` | キャッシュの再検証 |
| `If-None-Match` | PUT・PATCH | `412 Precondition Failed` | 「存在しないときだけ作成」など |
| `If-Match` | PUT・PATCH・DELETE | `412 Precondition Failed` | 楽観的同時実行制御 |
| `If-Unmodified-Since` | PUT・PATCH・DELETE | `412 Precondition Failed` | 時刻ベースの同時実行制御 |
| `If-Range` | GET（範囲） | 不一致なら `200` 全体応答 | レジューム範囲の検証 |

`If-Match` に「まだこの版であるときだけ更新せよ」と書いておけば、二人目の書き手は `412` を受け取り、最新版を読み直して再試行します。JPA の `@Version` と同じ役割を HTTP 層で果たすわけです。

```mermaid
sequenceDiagram
    participant C as クライアント
    participant CDN as CDNキャッシュ
    participant O as オリジン
    C->>CDN: GET /books/7 (If-None-Match: v7)
    CDN->>O: 条件付きGET (If-None-Match: v7)
    O-->>CDN: 304 Not Modified (ETag: v7, Cache-Control: max-age=60)
    CDN-->>C: 304 Not Modified (本文なし)
    Note over C,CDN: 内容が変わっていればオリジンは200と新しいETag v8を返す
```

### 2.2 Strong ETag と Weak ETag — 圧縮が生む不一致

`ETag` には二種類あります。

- **Strong** — `"v7"` のように引用符だけの値。バイト単位で完全に同じ表現を意味します。
- **Weak** — `W/"v7"` のように `W/` が付いた値。意味は同じでもバイトまで同じとは限りません。

比較規則が違います。`If-None-Match`（キャッシュ再検証）は **Weak 比較** を許しますが、`If-Match` と `If-Range` は **Strong 比較だけ** を一致とみなします（RFC 9110）。バイトの正確さが要る範囲リクエストで weak ETag を使うと、`If-Range` が決して一致せず毎回全体をダウンロードすることになります。

実務で Strong ETag が壊れる代表的な場所が **gzip・Brotli 圧縮** です。オリジンが Strong な `"abc123"` を送り、中間プロキシや Nginx が応答を gzip で再圧縮すると、同じ URL でもクライアントが受け取るバイトは全く違います。ですから圧縮する側は ETag を **Weak に格下げ**（`W/"abc123"`）するか、エンコーディングごとに別の値（`"abc123-gzip"`）を付けます。RFC 9110 もコンテンツコーディングが違えば別の表現とみなし、検証子が変わるべきだとしています。

症状はこう出ます。

- 再検証は `W/"abc123"` とオリジンの `"abc123"` の Weak 比較で通り `304` が出る。普段のキャッシュはうまく動く。
- `If-Range` でファイルの続きを受けると Strong 比較が失敗し、毎回 `200` で全体を再取得する。
- オリジンと CDN がそれぞれ別の ETag を作ると（オリジンは内容ハッシュ、CDN は独自変換）、検証が毎回ずれて `200` の全応答が増える。

静的アセットは ETag に頼るより **内容ハッシュのファイル名 + `immutable`** で版を URL に埋めるほうが単純で、API の JSON は圧縮を通っても一貫した Weak ETag を使うか、オリジンだけで ETag を作るように統一するのが安全です。

## 3. Vary とキャッシュキー設計 — キャッシュポイズニングを防ぐ

### 3.1 `Vary` は「同じ URL、違う応答」を分ける規則

キャッシュは通常 URL で保存先を探します。ところが同じ URL でもリクエストヘッダによって応答が変わることがあります。このとき応答の **`Vary` ヘッダに指定されたリクエストヘッダの値をキャッシュキーに加えて** 応答を別々に保存せよと RFC 9111 §4.1 が定めています。

- `Vary: Accept-Encoding` — gzip と br の応答を分ける。
- `Vary: Origin` — CORS 応答がオリジンごとに違うとき。
- `Vary: *` — どのリクエストにも一致しない。**常にキャッシュミス** 扱いでキャッシュが無意味になります。
- `Vary: User-Agent` — UA 文字列はブラウザ・版・OS ごとに数千通りあり、キーが爆発してヒット率が崩れます。

確認が必要なものだけを入れ、それ以外は外します。`Accept-Encoding` は CDN が圧縮を自前で扱う場合が多いのでキーから外し、圧縮ポリシー側で扱うこともあります。

### 3.2 キャッシュポイズニング — キーにない入力が応答を変えるとき

キャッシュポイズニングは **キャッシュキーに入らないリクエスト値が応答内容を変えるとき** に生じます。攻撃者がその値を操作して自分の応答をキャッシュに仕込み、後から来る正常なユーザーにその応答がそのまま返ります。

代表例が CORS です。サーバーが `Origin` リクエストヘッダをそのまま返す場合を考えます。

```http
GET /api/me
Origin: https://evil.example
```

応答が `Access-Control-Allow-Origin: https://evil.example` で、`Vary: Origin` がないと、CDN はこの応答を URL だけで保存します。次に正常なオリジンから届いたリクエストが同じキャッシュに当たり、自分のオリジンではない `evil.example` を許可するヘッダを受け取ります。逆に `Vary: Origin` があればオリジンごとにキーが分かれ安全です。CloudFront のように `Vary` ではなく **キャッシュポリシーのヘッダ一覧** がキーを決める CDN では、ポリシーに `Origin` ヘッダを含めて初めて同じ効果になります。

同じ理屈で、`X-Forwarded-Host`・`X-Forwarded-Proto`・`Accept-Language`・`Cookie` のように応答へ影響するヘッダはキーに入れるか、応答がそのヘッダに頼らないよう固定します。

### 3.3 認証応答とクッキーをキャッシュしない

RFC 9111 §3.5 は `Authorization` ヘッダ付きのリクエストについて、共有キャッシュが保存応答を再利用してはならないとし、応答に `must-revalidate`・`public`・`s-maxage` がある場合だけ例外を認めます。つまり「Authorization 付きリクエストは既定では共有キャッシュに残らない」が基本です。ところが CDN の設定で `Authorization` をキャッシュキーに入れずオリジンへ転送すると、CloudFront のドキュメントが警告するように **認証済みユーザーと匿名ユーザーに同じキャッシュ応答が届く** ことがあります。`Authorization` をキーに入れるか、認証が必要なパスはキャッシュを切るほうが安全です。

クッキーも同じです。CloudFront はキャッシュポリシーがクッキーをオリジンへ転送する設定になっていると、**オリジンが返した `Set-Cookie` まで応答と一緒にキャッシュし、以後のキャッシュヒットで全ユーザーにそのヘッダを送ります**。冒頭のカートの事故はまさにこの経路です。対処は三つのうちのどれかです。

1. ユーザーごとの応答は `Cache-Control: private, no-store` でそもそもキャッシュしない。
2. クッキーをオリジンへ転送する必要があるなら、応答に `Cache-Control: no-cache="Set-Cookie"` を付ける。
3. 静的・公開の応答パスではクッキー転送を切る。

| 応答の種類 | Cache-Control | 検証子 | キャッシュキー・Vary | 共有キャッシュ |
|---|---|---|---|---|
| 静的アセット（ハッシュ付きファイル名） | `max-age=31536000, public, immutable` | 不要 | URL | 保存 |
| HTML 文書 | `no-cache` または `max-age=0, must-revalidate` | `ETag` | URL | 保存して毎回検証 |
| 公開 API | `max-age=0, s-maxage=600, stale-while-revalidate=600` | `ETag` | URL + `Origin` | 保存 |
| ユーザー別 API | `private, no-store` | — | — | 保存禁止 |
| CORS 応答 | 上記ポリシーに加えて | `ETag` | ポリシーに `Origin` を含める | オリジンごとに分離 |

## 4. Nginx と CloudFront の実務設定と罠

### 4.1 Nginx — `proxy_cache_lock` だけでは期限切れの瞬間に抜ける

Nginx のリバースプロキシキャッシュで最もよく使う組み合わせは次の四行です。

```nginx
proxy_cache_path /var/cache/nginx levels=1:2 keys_zone=api_cache:100m
                 max_size=10g inactive=60m use_temp_path=off;

server {
    location /api/ {
        proxy_cache api_cache;
        proxy_cache_key "$scheme$proxy_host$request_uri$http_origin";
        proxy_cache_valid 200 301 302 10m;
        proxy_cache_valid 404 1m;

        proxy_cache_lock on;                 # 新しいキャッシュ要素は1リクエストだけ（既定の待ち 5s）
        proxy_cache_use_stale updating error timeout http_500 http_502 http_503 http_504;
        proxy_cache_background_update on;    # stale を先に返し、更新はバックグラウンドで
        proxy_cache_revalidate on;           # 期限切れ項目は If-None-Match / If-Modified-Since で

        add_header X-Cache-Status $upstream_cache_status always;
        proxy_pass http://app;
    }
}
```

各ディレクティブの正確な動きは次のとおりです。

- **`proxy_cache_lock on`** — 同じキャッシュキーで **新しいキャッシュ要素を埋めるとき** だけ、同時に一つのリクエストをオリジンへ送り、残りは応答がキャッシュに現れるまで待ちます。待ちの上限は `proxy_cache_lock_timeout`（既定 5 秒）で、過ぎるとリクエストをオリジンへ送りますが **その応答はキャッシュしません**（1.7.8 から）。オリジンが 5 秒を超えると待っていたリクエストも一斉に上流へ出るので、遅いオリジンでは timeout と `proxy_cache_lock_age`（既定 5 秒）も見る必要があります。
- **罠** — `proxy_cache_lock` は「新しいキャッシュ要素を作る」場合にしか効きません。**既にあった項目が期限切れになって詰め直す場合には働きません**（Nginx 開発者の Maxim Dounin が nginx のチケットで確認）。ですから `lock on` だけを付けていると、障害やデプロイで TTL が一斉に切れる瞬間、待っていたリクエストが全部オリジンへ殺到する **期限切れスタンピード** がそのまま起きます。
- **`proxy_cache_use_stale updating`** — その項目を誰かが更新中なら、他のリクエストへ stale をすぐ返します。`error timeout http_50x` を一緒に書けば、オリジンのエラーやタイムアウト時にも stale で答えます。
- **`proxy_cache_background_update on`** — 更新をバックグラウンドのサブリクエストで行い、**最初のリクエストにも stale をすぐ** 返します。これを有効にするには `use_stale updating` が必要です（ドキュメントに明記）。
- **`proxy_cache_revalidate on`** — 期限切れ項目を更新するとき `If-Modified-Since`・`If-None-Match` を付けて送り、変わっていなければ `304` だけ受け取って帯域を節約します。

四つを全部有効にして初めて「最初のリクエストも待たない + オリジンへの同時要求は 1 本 + 304 再検証」になります。Nginx 1.11.10 からは応答ヘッダの `stale-while-revalidate`・`stale-if-error` も直接解釈しますが、**ディレクティブで有効にした設定がヘッダより優先** されるので、両方を混ぜると意図しないほうが勝ちます。`$upstream_cache_status` で `HIT`・`MISS`・`EXPIRED`・`STALE`・`UPDATING`・`REVALIDATED` を指標として出しておくと、どの組み合わせが実際に動いているか確かめられます。

### 4.2 CloudFront — TTL ポリシーとキャッシュキーがヘッダを上書きする

CloudFront はオリジンの `Cache-Control` を読んで TTL を決めますが、**キャッシュポリシーの TTL 設定がオリジンヘッダを上書きできます**。公式ドキュメントの警告がそのまま罠です。

> **Minimum TTL が 0 より大きいと**、オリジンヘッダに `Cache-Control: no-cache`・`no-store`・`private` があっても、CloudFront は最低その時間だけ応答をキャッシュします。

「オリジンで `no-store` にしたから大丈夫」と思っていたのに、キャッシュポリシーの Min TTL が 1 秒でもあればその応答はエッジに残ります。逆に Min・Default・Max TTL がすべて 0 なら CloudFront のキャッシュは無効です。

`Vary` 周りの挙動も誤読しやすいところです。

- オリジンが `Vary: *` を返し **Minimum TTL が 0** のとき、CloudFront はオブジェクトをキャッシュしつつ、毎回オリジンへ確認のリクエストを送ります。このとき **`If-None-Match`・`If-Modified-Since` のような条件付きヘッダを付けない** ので、オリジンは毎回全体の応答を返します。実質キャッシュなしと同じです。
- **クッキーをオリジンへ転送（全部または allowlist）すると、条件付きリクエスト（`If-Modified-Since`・`If-None-Match`）がサポートされません。** クッキーごとに応答が同じでも `304` の再検証ができず、キーだけ増えて帯域は減りません。
- すべてのヘッダを転送（`*`）すると Min TTL を 0 に強制されるので、実質キャッシュは切れます。キャッシュポリシーには **本当に必要なヘッダだけ** を入れてください。

**Origin Shield** はリージョンのエッジキャッシュとオリジンの間に中央のキャッシュ層を一つ置く機能です。リージョンごとに同じオブジェクトをオリジンへ別々に問い合わせていた同時ミスを一か所でまとめ（リクエストの collapsing）、オリジン負荷を下げます。世界中から同じ URL が頻繁に要求され、オリジンが TTL ごとに同じ内容を作り直すサービスなら効果は大きいですが、追加費用がかかるのでヒット率とオリジン費用を見て有効にします。

```mermaid
flowchart TD
  V["ビューアリクエスト"] --> E1["エッジロケーション<br/>キャッシュキーとTTLを確認"]
  E1 -->|"HIT"| V
  E1 -->|"MISS"| R["リージョンエッジキャッシュ"]
  R -->|"HIT"| E1
  R -->|"MISS"| S["Origin Shield<br/>中央キャッシュ層"]
  S -->|"HIT"| R
  S -->|"MISS · 条件付きGET"| O["オリジン<br/>304 / 200"]
  O --> S
```

**無効化かハッシュファイル名か。** CloudFront はパス単位の無効化（`/index.html`、`/api/*`）に対応しますが、反映まで時間がかかり、ワイルドカードのパスは別途料金がかかります。デプロイのたびに無効化を打つ代わりに、**静的ファイル名に内容ハッシュを埋め**（`app.9f2c1a.js`）、HTML だけ短くキャッシュすれば、新しいデプロイは新しい URL を作るだけで無効化が要りません。本当に無効化が必要なのはハッシュを付けられない `index.html` や設定ファイルなど、名前が固定された少数だけです。

## 5. Spring Boot / Spring MVC の実務

### 5.1 コントローラー — `CacheControl` ビルダーと `eTag()` の自動 304

Spring は `Cache-Control` ヘッダを文字列で貼らず **`CacheControl` ビルダー** で作ります。`staleWhileRevalidate`・`staleIfError` は Framework 5.2、`immutable` は 6.0.5 からあります。

```java
CacheControl cc = CacheControl.maxAge(5, TimeUnit.MINUTES)   // max-age=300
        .sMaxAge(1, TimeUnit.HOURS)                          // s-maxage=3600
        .staleWhileRevalidate(10, TimeUnit.MINUTES)          // 600
        .staleIfError(1, TimeUnit.DAYS)
        .cachePublic();
// Cache-Control: max-age=300, s-maxage=3600,
//                stale-while-revalidate=600, stale-if-error=86400, public
```

コントローラーで `ResponseEntity` に `cacheControl` と `eTag` を一緒に載せると、**`HttpEntityMethodProcessor` が GET・HEAD 応答で `If-None-Match` を自動で比べて `304` に変えてくれます**。同じ仕組みが条件付きの書き込みでは `412` を返します。

```java
@GetMapping("/books/{id}")
public ResponseEntity<Book> showBook(@PathVariable Long id) {
    Book book = bookService.find(id);
    return ResponseEntity.ok()
            .cacheControl(CacheControl.maxAge(30, TimeUnit.DAYS).cachePublic())
            .eTag(book.version())          // String または long の版
            .body(book);
}

@PutMapping("/books/{id}")
public ResponseEntity<Void> updateBook(@PathVariable Long id,
                                       @RequestBody Book body,
                                       ServletWebRequest request) {
    Book current = bookService.find(id);
    if (request.checkNotModified(current.version())) {
        return null;                       // If-Match 不一致 → 412 Precondition Failed
    }
    String next = bookService.update(id, body);
    return ResponseEntity.noContent().eTag(next).build();
}
```

注意点があります。`ResponseEntity.eTag()` の自動検査は **GET・HEAD だけで** 動きます。`PUT`・`PATCH`・`DELETE` で `If-Match`・`If-Unmodified-Since` を検査して `412` を返すには、コントローラーの中で **`ServletWebRequest.checkNotModified(etag, lastModified)`** を直接呼ぶ必要があります。このメソッドは安全なメソッドには `304`、安全でないメソッドには `412` を設定して `true` を返します。また `eTag()` の自動経路は本文を作り終えてから比べるので、本文の生成が高い API なら `checkNotModified` を前段に置いて計算自体を省くほうが適しています。

### 5.2 静的リソース — ハッシュ URL + 1 年の `immutable`

静的リソースは `WebMvcConfigurer.addResourceHandlers` で `VersionResourceResolver` とキャッシュポリシーを一緒に設定します。

```java
@Configuration
class WebConfig implements WebMvcConfigurer {

    @Override
    public void addResourceHandlers(ResourceHandlerRegistry registry) {
        registry.addResourceHandler("/assets/**")
                .addResourceLocations("classpath:/static/assets/")
                .setCacheControl(CacheControl.maxAge(365, TimeUnit.DAYS)
                        .cachePublic()
                        .immutable())
                .resourceChain(true)
                .addResolver(new VersionResourceResolver()
                        .addContentVersionStrategy("/**"));
    }
}
```

`ContentVersionStrategy` はファイル内容の MD5 ハッシュを URL に付けます（`app-3f9a1c.js`）。内容が変われば URL が変わるのでブラウザは新しいファイルを受け取り、既存の URL は 1 年 `immutable` で再検証なしに使います。同じ設定はプロパティでも書けます。

```properties
spring.web.resources.chain.strategy.content.enabled=true
spring.web.resources.chain.strategy.content.paths=/**
spring.web.resources.cache.cachecontrol.max-age=365d
spring.web.resources.cache.cachecontrol.cache-public=true
spring.web.resources.cache.cachecontrol.immutable=true
```

`immutable` の効果は再読み込み（F5）で現れます。RFC 8246 より前はブラウザが再読み込みのたびにキャッシュ済みアセットへ条件付きリクエストを送っていましたが、`immutable` があればフレッシュな期間はそれさえ省きます。ただし **ハッシュ付きファイルにだけ** 使ってください。`index.html` や `favicon.ico` のように名前が固定のファイルに `immutable` を付けると、新しいデプロイがユーザーに届かなくなります。HTML は `Cache-Control: no-cache`（または短い `max-age`）+ `ETag` にして毎回再検証させます。

### 5.3 `ShallowEtagHeaderFilter` — 帯域は節約するが CPU は節約しない

コントローラーごとに ETag を計算するのが面倒なら `ShallowEtagHeaderFilter` を登録できます。このフィルターは応答本文をバッファに集め、**その MD5 ハッシュで ETag を作り**、`If-None-Match` と同じなら `304` に変えて本文を送りません。

```java
@Bean
FilterRegistrationBean<ShallowEtagHeaderFilter> shallowEtag() {
    var registration = new FilterRegistrationBean<>(new ShallowEtagHeaderFilter());
    registration.setDispatcherTypes(DispatcherType.REQUEST, DispatcherType.ASYNC);
    return registration;
}
```

覚えておくべき限界が四つあります。

- **サーバーの費用は減りません。** 応答（ビューのレンダリング・シリアライズ）は毎回最後まで作り、本文だけ送らないだけです。フィルターの javadoc も 「saves bandwidth, not server performance」と明記しています。
- **`no-store` の応答は除外** されます（2xx・GET・未コミット応答が対象）。`If-Match`・`If-Unmodified-Since` と安全でないメソッドはこのフィルターの範囲外なので `ServletWebRequest.checkNotModified` を使います。
- **非同期リクエスト** は `DispatcherType.ASYNC` までフィルターがマッピングされていないと、最後の非同期ディスパッチで ETag を作れません。Spring Boot で `FilterRegistrationBean` に登録すると既定は `REQUEST` だけなので、上の例のように `ASYNC` を入れます。
- **ストリーミング応答**（SSE・ファイルダウンロード）は本文全体をバッファに溜めてはいけないので、応答を書く前に `ShallowEtagHeaderFilter.disableContentCaching(request)` を呼んで回避します。

### 5.4 デプロイと無効化の戦略

```mermaid
flowchart TD
  A["新バージョンのデプロイ"] --> B{"ファイル名が<br/>変わるか"}
  B -->|"ハッシュ付きのJS・CSS・画像"| C["新しいURLを生成<br/>max-age 1年 immutable"]
  B -->|"固定名<br/>index.html・設定ファイル"| D{"キャッシュポリシー"}
  D -->|"no-cache + ETag"| E["毎回条件付きリクエスト<br/>変われば200、同じなら304"]
  D -->|"長いTTL"| F["パス無効化が必要<br/>反映遅延・費用"]
  C --> G["無効化なしで即時反映"]
  E --> G
```

静的アセットは 5.2 のように名前を変えて無効化なしにデプロイし、HTML は `no-cache` + `ETag`、API は `s-maxage` + `stale-while-revalidate` + `ETag` を基本にします。エラー応答はキャッシュしてはいけないので、[RFC 9457 Problem Details のエラー応答](/ja/posts/spring-boot-error-handling-problem-details/) には `Cache-Control: no-store` を付けるのが安全です。リアルタイムプッシュのようにキャッシュ自体が成り立たない経路は [SSE と WebSocket の実務設計](/ja/posts/sse-vs-websocket-realtime-design/) のバッファリング・タイムアウト設定と合わせて見てください。トラフィック制限ヘッダと併用する方法は [API Rate Limiting の実務設計](/ja/posts/api-rate-limiting-design/) にまとめてあります。ログイン後の BFF クッキーのようにキャッシュとクッキーがぶつかる設計は [OAuth 2.0・OIDC PKCE と BFF](/ja/posts/oauth2-oidc-pkce-bff-design/) へ続きます。

## 6. まとめ — 層ごとのチェックリスト

- **ディレクティブ** — `no-cache` は「毎回再検証」、保存禁止は `no-store` だけ。`public` はユーザーごとの応答に付けない。
- **期限切れ後** — `stale-while-revalidate`・`stale-if-error` で期限切れ直後のスパイクと障害を吸収する。安全優先なら `must-revalidate`。
- **検証子** — 応答に `ETag` を付け、圧縮を通れば Weak ETag になることを受け入れる。`If-Match`・`If-Range` が要るなら Strong を保つ。
- **キャッシュキー** — 応答を変えるヘッダだけを `Vary` または CDN キャッシュポリシーに入れる。`Vary: *`・`Vary: User-Agent` は禁止。
- **認証・クッキー** — `Authorization` がキーにないなら認証応答を共有キャッシュに置かない。クッキー転送時は `Set-Cookie` のキャッシュを止める（`no-cache="Set-Cookie"` またはクッキー転送オフ）。
- **Nginx** — `proxy_cache_lock on` + `proxy_cache_use_stale updating` + `proxy_cache_background_update on` + `proxy_cache_revalidate on` の四つを一緒に有効にする。
- **CloudFront** — Min TTL > 0 なら `no-store` もキャッシュされる。クッキー転送時は条件付きリクエストが無効。Origin Shield で同時ミスをまとめ、ハッシュファイル名で無効化をなくす。
- **Spring** — `ResponseEntity.cacheControl(...).eTag(...)` で 304 を自動化し、条件付きの書き込みは `ServletWebRequest.checkNotModified` で 412 を返す。静的リソースは `VersionResourceResolver` + `immutable`。
