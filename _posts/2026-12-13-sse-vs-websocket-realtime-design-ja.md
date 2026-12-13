---
layout: post
title: "SSEとWebSocketの実務設計：リアルタイム通知・LLMストリーミングからNginxバッファリング、ALBタイムアウト、SpringSseEmitterまで"
summary: "リアルタイム通知とLLMストリーミングはほとんどSSEで足ります。ブラウザの6接続制限、Nginxのバッファリング、ALBの60秒アイドルタイムアウト、SpringSseEmitterのIOException規則まで、実際に落ちる箇所を整理しました。"
image: /img/og/sse-vs-websocket-realtime-design-ja.png
image_alt: "SSEとWebSocketの実務設計：リアルタイム通知・LLMストリーミングからNginxバッファリング、ALBタイムアウト、SpringSseEmitterまで"
category: 開発
lang: ja
ref: sse-vs-websocket-realtime-design
permalink: /ja/posts/sse-vs-websocket-realtime-design/
---

<dl class="facts">
  <div><dt>既定の選択</dt><dd>SSE</dd></div>
  <div><dt>ブラウザ上限</dt><dd>6<small>HTTP/1.1</small></dd></div>
  <div><dt>ALBアイドル</dt><dd>60<small>秒</small></dd></div>
  <div><dt>Nginxバッファ</dt><dd>on<small>既定</small></dd></div>
  <div><dt>ハートビート</dt><dd>15〜30<small>秒</small></dd></div>
</dl>

## 「ローカルでは動くのに、本番だけ60秒ごとに切れる」

通知機能を付けて、ローカルでは問題なく動くことを確認しました。ところが本番に出すと、症状は四つに分かれました。

1. **ちょうど60秒ごとに再接続のログが出ます。** 利用者は「通知が少し遅い」と言うだけです。
2. **LLMの応答がトークン単位で流れず、終わってから一塊で表示されます。** ストリーミングは有効なのに、体感は変わりません。
3. **タブをいくつか開くと、そのサイトの通常のAPIリクエストまで止まります。** 再読み込みすると一時的に直ります。
4. **サーバのログに`IOException`が溜まり、その後emitterが片付きません。** 再デプロイのとき、接続が残って終了が遅れます。

四つの原因はそれぞれ別で、コード一行では直りません。ブラウザ、プロキシとロードバランサ、サーバが、それぞれ違う約束を破っているからです。この記事はSSEを既定として選び、その上で実際に壊れる箇所を層の順に整理します。

## 1. まずプロトコルを選ぶ

### 1.1 一枚の比較表

| 項目 | SSE | WebSocket |
|---|---|---|
| 転送 | HTTPレスポンス(`text/event-stream`)一つを流し続ける | HTTPで始まりTCP接続をアップグレード(`101`) |
| 方向 | サーバからクライアントへの単方向 | 双方向 |
| 再接続 | `EventSource`が自動。`retry:`と`Last-Event-ID`に対応 | 自分で実装(バックオフ・再購読・状態復旧) |
| メッセージ形式 | UTF-8テキスト。行単位(`data:`、`event:`、`id:`) | テキストとバイナリのフレーム |
| プロキシ通過 | 通常のHTTPレスポンスなのでほぼそのまま通る(バッファリングを切るだけ) | アップグレードを遮断するプロキシやLBでは失敗 |
| 認証 | クッキー(`withCredentials`)またはURLパラメータ。ヘッダは不可 | ハンドシェイク要求にヘッダとクッキーを使える |
| ブラウザAPI | `EventSource`、`fetch`ストリーム | `WebSocket` |
| サーバ費用 | 接続あたりHTTPリクエスト一つ(非同期処理) | 接続あたりソケットとセッション状態 |
| 向く用途 | 通知、フィード、進捗、LLMトークン、デプロイ状況 | チャット、共同編集、ゲーム、双方向の低遅延 |

### 1.2 通知・フィード・LLMにはSSEが既定になる

リアルタイムのトラフィックの多くは、サーバが送るだけです。通知、タイムラインの更新、ジョブの進捗、LLMのトークンは、どれも「クライアントが一度頼み、サーバが何度も返す」形です。この形にはSSEが合います。

- **インフラがそのまま使える。** 新しいプロトコルではなく、HTTPレスポンス一つです。既存の認証・ログ・WAF・可観測性がほぼそのまま当てはまります。
- **再接続がすでにある。** 切れればブラウザが自分でつなぎ直し、最後に受け取った`id`を`Last-Event-ID`ヘッダで送ります。WebSocketでこれを自作すると、バックオフ・重複排除・状態復旧をすべて抱え込むことになります。
- **デバッグが楽。** `curl -N`でそのまま読めます。WebSocketはフレームを覗く専用の道具が要ります。

### 1.3 WebSocketでなければならない場合

逆に、次はSSEで耐えると費用が大きくなります。

- **毎秒何度も往復する。** 入力中の表示、カーソル共有、ゲーム入力のような遅延に敏感な双方向のトラフィックです。SSEだと往復のたびにHTTPリクエストを新しく作ることになります。
- **バイナリを送る。** SSEはUTF-8テキストだけです。音声や画像の断片をBase64で膨らませず、WebSocketを使います。
- **サーバが大量に押し出し、クライアントも話し続ける。** 共同編集がその代表です。

### 1.4 半分ずつ混ぜる形

LLMチャットのように「プロンプトは大きく(POST)、応答はストリーム」という場合がよくあります。`EventSource`はGETしかできないので、二つに分けます。

- **POSTでプロンプトを送り、応答本文を`fetch`と`ReadableStream`で読む。** SSE形式のパーサだけ自分で持ち込めば済みます。ヘッダも載せられます。
- **セッションを先に作り(POST)、そのセッションのイベントストリームを`EventSource`で開く(GET)。** 再接続をブラウザに任せたいときに選びます。

```mermaid
flowchart TB
  S["サーバが送るデータが中心か?"] -->|"はい"| Q["クライアントも頻繁に送るか?"]
  S -->|"いいえ"| W["WebSocket"]
  Q -->|"いいえ"| SSE["SSE"]
  Q -->|"はい"| Q2["フレームが毎秒数回以上か?"]
  Q2 -->|"はい"| W
  Q2 -->|"いいえ"| MIX["POST + SSEストリーム"]
  SSE --> P["プロキシのバッファリングとアイドルタイムアウトを確認"]
  MIX --> P
  W --> P
```

## 2. 先に詰まるのはブラウザ — 6接続とEventSourceの罠

### 2.1 ドメインあたり6本、それが全部

HTTP/1.1では、ブラウザは**ブラウザ全体で見てドメインあたり6本**の接続しか保ちません。タブごとに数えるのではなく、ブラウザのプロセス全体で数えます。SSEはその接続を一本、タブが閉じるまで握り続けます。

ですから同じサイトをタブ6枚で開くとSSEが接続6本を使い切り、その瞬間からそのドメインへの通常の`fetch`や画像リクエストが待ち行列に積まれます。利用者には「サイトが固まった」と見えます。MDNもこの上限を警告として載せており、ChromeとFirefoxはこの問題を「Won't fix」として閉じています。

### 2.2 HTTP/2ではストリームに変わる

HTTP/2では一つの接続に複数のストリームを多重化するので、6本の壁は消えます。同時ストリーム数は`SETTINGS_MAX_CONCURRENT_STREAMS`で交渉され、既定はたいてい100です(MDNも「defaults to 100」と書いています)。

ただし一つは変わりません。**タブごとに`EventSource`を作れば、ストリームもタブの数だけ増えます。** 利用者がタブを30枚開けばストリーム30本で、サーバはその分の接続とメモリを払います。HTTP/2は「6本の壁」を消しますが、「タブ数かけるストリーム数」は消しません。

### 2.3 接続を一つに共有する三つの方法

- **SharedWorker** — ワーカー一つが`EventSource`を一つ開き、すべてのタブが`MessagePort`でイベントを受けます。最後のタブが閉じるまで接続は残ります。
- **BroadcastChannel** — 上の構成で、タブ間の配信だけを担います。リーダーのタブだけが接続を開き、残りは受け取るだけです。
- **Web Locks** — `navigator.locks.request`でリーダーを選び、リーダーのタブだけが接続を持ちます。閉じれば次のタブが引き継ぎます。

実務ではSharedWorkerとBroadcastChannelの組み合わせが一番単純です。ただしワーカーでは`localStorage`が使えないので、トークンの受け渡しはクッキーに寄せたほうがすっきりします。

### 2.4 EventSourceにできない三つのこと

1. **独自のリクエストヘッダを載せられない。** コンストラクタが受け取るのは`url`と`withCredentials`だけです。`Authorization: Bearer ...`を付ける方法がありません。
2. **GETしかできない。** 本文を載せられません。
3. **バイナリを送れない。** UTF-8のテキストストリームです。

一つ目の回避策は三つあり、勧める順があります。

- **クッキーと`withCredentials: true`** — 最も標準的です。`HttpOnly; Secure; SameSite=Lax`のクッキーを使い、CORSでは`Access-Control-Allow-Credentials`と正確なオリジンが必要です。
- **`fetch`と`ReadableStream`で直接読む** — ヘッダ・POST・中断(`AbortController`)がすべて使えます。代わりに再接続・`Last-Event-ID`・バックオフを自分で作ります。
- **`@microsoft/fetch-event-source`** — 上の自前実装を包んだライブラリです。POST・ヘッダ・再試行の方針に対応します。

トークンをクエリ文字列に入れる方式(`?token=...`)は、アクセスログ・リファラ・ブラウザ履歴に残るので使いません。

### 2.5 再接続の約束: retry、Last-Event-ID、204

`EventSource`の再接続は次の規則で回ります。

- 切れると**再接続時間**だけ待って、またつなぎます。この値は実装定義(数秒程度)で、サーバが`retry: 3000`を送ればその値に変わります。
- つなぎ直すとき、最後に受け取った`id`を**`Last-Event-ID`ヘッダ**で送ります。サーバがこのヘッダを読んで、取りこぼしたイベントを送り直す形です。
- 応答が**`200`でない、または`Content-Type`が`text/event-stream`でない**場合は接続失敗として扱います。再接続をやめさせる標準の合図が**`204 No Content`**です。「送るものがもうない」ではなく「つなぎ直すな」という意味です。

```text
HTTP/1.1 200 OK
Content-Type: text/event-stream
Cache-Control: no-cache, no-transform
X-Accel-Buffering: no
Connection: keep-alive

retry: 3000
id: 1041
event: notification
data: {"type":"comment","postId":42}

: ping
```

`id:`はイベントごとに単調増加でなければ、送り直しに意味がありません。`:`で始まる行はコメントで、ブラウザは無視しますが、接続が生きている合図として使います。この一行が、次の節で扱うアイドルタイムアウトの鍵です。

```mermaid
flowchart TB
  C["EventSourceで接続"] --> OK{"200かつtext/event-streamか?"}
  OK -->|"いいえ"| STOP["接続失敗・再接続が止まる"]
  OK -->|"はい"| R["イベント受信 (idを記憶)"]
  R --> D{"接続が切れたか?"}
  D -->|"いいえ"| R
  D -->|"はい"| W["retry間隔だけ待つ"]
  W --> H["Last-Event-IDヘッダで再接続"]
  H --> OK
  R --> N["204応答"]
  N --> STOP
```

## 3. プロキシとロードバランサで死ぬ四つの地点

ここからはコードではなく設定の問題です。そして多くの場合、既定値が原因です。

### 3.1 Nginx — 既定がバッファリングon

Nginxの`proxy_buffering`は**既定で`on`**です。上流の応答を`proxy_buffer_size`(4k/8k)と`proxy_buffers`(8個)のバッファに溜めてからクライアントへ渡します。普通の応答には利点ですが、イベントストリームには正確に逆に働きます。トークン10個がバッファに溜まって同時に届き、最後には応答が終わるまで何も見えないこともあります。

切る方法は二つです。

```nginx
# 方法A: ロケーション単位で切る
location /api/notifications {
    proxy_pass http://app;
    proxy_buffering off;
    proxy_cache off;
    gzip off;
    proxy_read_timeout 3600s;
    add_header Cache-Control "no-cache, no-transform" always;
}
```

```java
// 方法B: アプリケーションが応答ヘッダで知らせる
response.setHeader("X-Accel-Buffering", "no");
```

Nginxは`X-Accel-Buffering: yes|no`という応答ヘッダを読んでバッファリングを切り替えます(`proxy_ignore_headers`でこのヘッダを無視させている場合は効きません)。アプリケーション側から送る方法は、プロキシの設定を知らないサービスでも通り、多段のプロキシでも同じ合図が使えるので、実務ではBを基本、Aを保険にします。

なお2026年6月に「Buffering breaks event streams」(`nginx/nginx#1505`)が起票され、メンテナはバグではないと答えました。要点はこうです。**`Content-Type: text/event-stream`はデータ形式であって配送方式ではないので、Nginxはそれだけではバッファリングを切らない。** `proxy_buffering off`にするか`X-Accel-Buffering: no`を送る、というのが公式の答えでした。

### 3.2 Nginx — read timeoutとHTTPバージョン

- **`proxy_read_timeout`の既定は60秒** — このタイムアウトは応答全体ではなく、**二回の読み取りの間**にかかります。つまり60秒間、上流が1バイトも送らなければ接続を閉じます。イベントの少ない通知チャネルは、ハートビートがなければここで切れます。SSEのロケーションでは1時間以上に伸ばすか、60秒より短い間隔でハートビートを送ります。
- **`proxy_http_version`** — 1.29.7(2026-03-24)から既定が**1.1**になりました。それ以前は既定が1.0で、keep-aliveもチャンク転送もありません。古いNginxを使う環境なら`proxy_http_version 1.1;`と`proxy_set_header Connection "";`を明示します。
- **`gzip`** — 既定は無効ですが、有効にして`gzip_types`に`text/event-stream`を入れていると、圧縮バッファがまた遅延を作ります。SSEのロケーションでは`gzip off`が安全です。
- **`Cache-Control: no-cache, no-transform`** — 途中のキャッシュに応答を保存させず、`no-transform`はプロキシが内容を書き換えたり圧縮したりするのを止めます。CDNを挟む構成では特に必要です。

### 3.3 ALB — 60秒のアイドルタイムアウト、そしてPINGは効かない

AWS ALBの接続アイドルタイムアウト(`idle_timeout.timeout_seconds`)は**既定60秒**で、設定範囲は**1〜4,000秒**です。「データが行き来しないまま」60秒経つとALBが接続を閉じます。だから本番だけ、ちょうど60秒ごとに再接続が記録されるのです。

ここに定番の誤解があります。**ALBはHTTP/2のPINGフレームに対応しておらず、PINGはアイドルタイムアウトをリセットしません。** AWSの文書に明記された一文です。ブラウザやクライアントライブラリが送るkeepalive PINGに頼ってはいけません。**L7のデータ**を送る必要があり、SSEではコメント一行がその役を果たします。

```java
// 15〜30秒ごとにコメントイベント。ブラウザは無視するが、プロキシとLBはデータとして数える。
@Scheduled(fixedRate = 20_000)
public void heartbeat() {
    for (SseEmitter emitter : emitters.values()) {
        try {
            emitter.send(SseEmitter.event().comment("ping"));
        } catch (IOException e) {
            // 片付けは次の節の規則どおりに
        }
    }
}
```

間隔の規則は「アイドルタイムアウトより十分短く」です。ALBが60秒なら20〜30秒、間にNATやファイアウォールがあればそちらのアイドル時間(多くは300秒、短いと60秒)も見ます。15秒より頻繁に送るとモバイルでは電池と通信量が増えるので、20秒前後が無難です。

### 3.4 デプロイ中はドレインの意味が違う

ALBターゲットグループの`deregistration_delay.timeout_seconds`の既定は**300秒**です。ただしこのドレインは「新しいリクエストを送らない」という意味で、**開いているSSE接続を閉じてはくれません。** Podが終了を始めてもALBは既存のストリームをそのまま残し、クライアントは古いPodにつながったままです。

ですから終了の順序は自分で作ります。Springのgraceful shutdownが始まったら、有効なemitterをすべて`complete()`で閉じ、クライアントは`EventSource`が自動で再接続して新しいPodに付きます。この順序を抜くと、終了がタイムアウトまで伸びるか、強制終了でストリームが切れます。終了の予算は[Graceful Shutdownの実務設計](/ja/posts/graceful-shutdown-design/)で、LBとアプリケーションのタイムアウトの順序は[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)にまとめてあります。

層ごとにタイマーがあり、内側が外側より短くなければなりません。

| 層 | 既定値 | SSEですること |
|---|---|---|
| ブラウザ`EventSource` | 実装定義(数秒) | `retry:`で調整、`Last-Event-ID`を処理 |
| Nginx`proxy_read_timeout` | 60秒 | 1時間以上、またはハートビート20秒 |
| ALB`idle_timeout` | 60秒 | ハートビート20〜30秒、必要なら120秒へ |
| Tomcat`asyncTimeout` | 30秒 | `SseEmitter`のタイムアウトを明示 |
| アプリケーションのemitter | 未設定 | セッションの寿命に合わせて明示 |

## 4. Spring SseEmitterの実務設計

### 4.1 骨格

```java
@RestController
public class NotificationStreamController {

    private final EmitterRegistry registry;

    @GetMapping(path = "/api/notifications", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter subscribe(@AuthenticationPrincipal User user,
                                @RequestHeader(value = "Last-Event-ID", required = false) String lastEventId) {
        SseEmitter emitter = new SseEmitter(Duration.ofMinutes(30).toMillis());
        registry.add(user.id(), emitter);

        emitter.onCompletion(() -> registry.remove(user.id(), emitter));
        emitter.onTimeout(() -> {
            registry.remove(user.id(), emitter);
            emitter.complete();
        });
        emitter.onError(e -> registry.remove(user.id(), emitter));

        try {
            // 最初の1バイトを送って応答ヘッダを確定させる
            emitter.send(SseEmitter.event().comment("connected"));
            registry.replay(user.id(), lastEventId, emitter);
        } catch (IOException e) {
            registry.remove(user.id(), emitter);
        }
        return emitter;
    }
}
```

要点は三つです。**コールバックを返す前に登録**し、**最初のイベント(またはコメント)をすぐ送って**応答ヘッダを確定し、**レジストリから外れる経路を三つのコールバックすべてに**置きます。一つでも抜けるとemitterがマップに残り、メモリが増えていきます。

### 4.2 タイムアウトは必ず明示する

`SseEmitter()`はタイムアウトを指定しません。そのときはMVCに設定された非同期タイムアウトを使い、それもなければ**サーブレットコンテナの既定値**を使います。Tomcatの`asyncTimeout`の既定は**30秒**です。つまり何も考えずに`new SseEmitter()`を使うと、30秒でストリームが終わります。開発ではすぐ試すので気づかず、本番で「たまに切れる」として現れます。

- リクエスト単位で`new SseEmitter(ms)`に値を渡します。
- 全体の既定を変えるなら`spring.mvc.async.request-timeout`を設定します。
- セッションの寿命(たとえばアクセストークンの30分)に合わせ、期限が来たら`event: token-expired`のようなイベントを送ってから`complete()`で正常終了します。そのまま切るとクライアントはエラーと見て再接続を繰り返します。

### 4.3 IOExceptionは記録して終わる

クライアントがタブを閉じたり、ネットワークが切れたりすると、`emitter.send()`が`IOException`を投げます。このとき**`emitter.complete()`や`emitter.completeWithError()`を自分で呼んではいけません。** Spring MVCの文書が明記しています。サーブレットコンテナが`AsyncListener`のエラー通知を作り、Spring MVCがその中で`completeWithError`を呼んで最後の`ASYNC`ディスパッチを行います。アプリケーションが先に完了させると、この流れと重なって`IllegalStateException`や二重完了のログが出ます。

```java
try {
    emitter.send(SseEmitter.event().id(id).name("notification").data(payload));
} catch (IOException e) {
    log.debug("client gone: {}", userId);   // 片付けはコンテナに任せる
    registry.remove(userId, emitter);
}
```

レジストリから外すことだけは自分でやります。コンテナは接続を片付けますが、こちらのマップはこちらで消さなければなりません。

### 4.4 仮想スレッドとピン留め

`SseEmitter`の書き込みは、以前は`synchronized`ブロックで保護されていました。JDK 21の仮想スレッドでは、`synchronized`の中でブロッキングI/Oをするとキャリアスレッドに固定(ピン留め)され、接続数だけ仮想スレッドを作っても効果が消えます。Spring Frameworkはこの部分を`ReentrantLock`に変えました(issue `#30996`、2023年)。その後`ResponseBodyEmitter`に残っていた`synchronized`も片付けられています(`#35422`からPR `#35423`、2025年9月にマージ)。

現時点の整理はこうです。

- 現在のSpring Framework(6.2.xと7.x)では、`SseEmitter`と`ResponseBodyEmitter`の書き込みが`ReentrantLock`なので、仮想スレッドでピン留めされません。
- JDK 24からは`synchronized`のピン留め自体が大きく減りました(JEP 491)が、フレームワークを上げるほうが確実です。
- 仮想スレッドの有効化と落とし穴は[Spring Boot 4の仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/)にまとめました。

### 4.5 複数インスタンスへの配信と再送

`ConcurrentHashMap<Long, Set<SseEmitter>>`は一つのインスタンスの中でしか正しくありません。3台構成なら、利用者のemitterはAにあり、イベントを作るのはBかもしれません。そこでブロードキャストが要ります。

- **Redis Pub/Sub** — チャネルに発行すると全インスタンスが受け取り、自分のローカルemitterにだけ流します。実装は軽い。ただしPub/Subは過去を保存しないので、**切れている間のイベントは再送できません。**
- **Redis Stream**(`XADD`) — 最近のイベントをIDとともに残します。再接続時に`Last-Event-ID`以降を`XRANGE`で読み足します。保持は`MAXLEN ~`で切ります。
- **Kafka** — インスタンスごとにコンシューマグループではなく全パーティションを読む必要があります(グループを分けると1台しか受け取りません)。大規模向けで、小さなサービスには過剰です。

順序の競合にも注意します。再接続したクライアントに過去を送っている間に新しいイベントが入ると、重複や逆転が起きます。実務の順序は**先にリアルタイム購読を付け、そのあとで抜けた区間を送り、IDで重複を除く**ことです。

```mermaid
flowchart TB
  E["イベント発生 (別インスタンス)"] --> X["Redis StreamにXADD"]
  X --> P["Pub/Subチャネルへ発行"]
  P --> LA["インスタンスAのローカルemitter"]
  P --> LB["インスタンスBのローカルemitter"]
  LA --> C["ブラウザのタブが受信"]
  LB --> C
  C --> R["切れて再接続"]
  R --> H["Last-Event-IDを送信"]
  H --> Q{"Streamに残っているか?"}
  Q -->|"はい"| RP["XRANGEで抜けた分を補う"]
  Q -->|"いいえ"| SN["スナップショットAPIで現在状態を取得"]
  RP --> C
  SN --> C
```

### 4.6 終了とメモリ

- **終了**: `@PreDestroy`や`SmartLifecycle.stop()`で有効なemitterを順に`complete()`します。そうすればクライアントはすぐ再接続し、別のインスタンスに付きます。graceful shutdownはSpring Boot 3.4から既定が`server.shutdown=graceful`です。
- **上限**: インスタンスあたりのemitter数と、利用者あたりの接続数に上限を置きます。一人がタブを50枚開けばストリームも50本です。利用者あたり5〜10本で古いものを閉じる方針が要ります。
- **観測**: 有効なemitter数、ハートビート失敗数、平均接続寿命を指標にします。再接続が急増したら、ALBのタイムアウトやプロキシ設定が変わった合図です。指標とトレースのつなぎ方は[OpenTelemetry分散トレーシングの実務設計](/ja/posts/opentelemetry-distributed-tracing-design/)を参照してください。

## 5. WebSocket(STOMP)を選んだあとの運用ポイント

### 5.1 スティッキーセッションか外部ブローカーか

WebSocketのセッションはインスタンスのメモリにあります。台数を増やすと、同じ利用者のリクエストが別のインスタンスに届いてセッションが見つかりません。道は二つです。

- **スティッキーセッション** — ALBターゲットグループのスティッキネスを有効にし、同じクライアントを同じターゲットへ送ります。一番早い方法ですが、再デプロイやオートスケーリングでセッションが再配分され、1台が落ちればその上のセッションが一斉に切れます。
- **外部ブローカー** — Springの`enableStompBrokerRelay`でRabbitMQやActiveMQをつなぎます。インスタンスは状態を持たず、購読情報はブローカーが管理します。運用費は増えますが拡張がきれいです。

### 5.2 ハートビート

STOMPは`heart-beat`ヘッダで両方向のハートビートを交渉します。WebSocket自体にもpingフレームがありますが、ALBがPINGでアイドルタイムアウトをリセットしない点はSSEと同じです。したがって**STOMPのハートビートをALBのアイドルタイムアウトより短く**取ります。`0,0`はハートビートを切る設定なので、既定のままにして「なぜ60秒ごとに切れるのか」を探すことのないよう、明示したほうがよいです。

### 5.3 遅いクライアントとバッファ上限

WebSocketは、一つのセッションに一つのスレッドだけが書くことを前提にしています。クライアントが遅いと、後続のメッセージがバッファに溜まり、上限を超えるとセッションを閉じます。Springの既定は次のとおりです。

| 設定 | 既定値 | 意味 |
|---|---|---|
| `sendTimeLimit` | 10秒 | 一度の送信に許される時間 |
| `sendBufferSizeLimit` | 512KB | 送れずに溜めたデータの上限 |
| `messageSizeLimit` | 64KB | 受信するSTOMPフレームの最大サイズ |
| `timeToFirstMessage` | 60秒 | 接続後、最初のSTOMPフレームまで待つ時間 |

遅いモバイルのクライアントを相手にするなら、`sendBufferSizeLimit`を上げる前に**メッセージ自体を減らすかまとめる**ほうを先に見ます。バッファを増やすとサーバのメモリが静かに増えます。

```java
@Override
public void configureWebSocketTransport(WebSocketTransportRegistration registration) {
    registration.setSendTimeLimit(15_000)
                .setSendBufferSizeLimit(1024 * 1024)
                .setMessageSizeLimit(128 * 1024);
}
```

## 6. チェックリスト

**サーバ**

- [ ] `SseEmitter`のタイムアウトを明示したか(Tomcatの既定は30秒)
- [ ] `onCompletion`・`onTimeout`・`onError`のすべてでレジストリから外すか
- [ ] `IOException`で`complete()`を自分で呼んでいないか
- [ ] ハートビートを20秒前後に送っているか
- [ ] 複数インスタンスでPub/SubかStreamで配信しているか
- [ ] 再接続時に`Last-Event-ID`で抜けた区間を補うか

**プロキシとLB**

- [ ] `proxy_buffering off`または`X-Accel-Buffering: no`
- [ ] `proxy_read_timeout`を1時間以上に
- [ ] `gzip off`、`Cache-Control: no-cache, no-transform`
- [ ] ALBの`idle_timeout`60秒に対してハートビート間隔を確認
- [ ] デプロイ時に有効なemitterを先に閉じるか

**クライアント**

- [ ] HTTP/2か、そうでなければタブあたり6本の上限を避けたか
- [ ] タブが多いならSharedWorkerで接続を共有しているか
- [ ] 認証をクッキーで処理したか(ヘッダが要るならfetchストリーム)
- [ ] `204`を「再接続停止」として扱うか

## まとめ

SSEとWebSocketの選択は好みではなく、トラフィックの形の問題です。サーバが送るだけならSSEのほうがほぼ常に安く、双方向の低遅延が必要ならWebSocketが合います。どちらを選んでも、実際の障害はプロトコルではなく層の間の既定値から来ます。バッファリングon、60秒のアイドルタイムアウト、30秒の非同期タイムアウト、そして閉じた接続を片付けないコードです。

この四つを先に合わせておけば、そのあとに足す機能は期待どおり動きます。キャッシュ無効化の通知をSSEで流す構成は[Redisキャッシュの実務設計](/ja/posts/redis-cache-design/)のPub/Subの節と、デプロイ中の接続整理は[Graceful Shutdownの実務設計](/ja/posts/graceful-shutdown-design/)と合わせて読むとつながります。
