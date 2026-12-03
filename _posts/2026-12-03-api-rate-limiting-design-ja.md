---
layout: post
title: "APIレート制限の実務設計 — Token Bucket・Sliding Window・GCRAとRedis Lua"
summary: "毎秒10件という一行を本当に守らせるための5つのアルゴリズム（Fixed Window、Sliding Window Log・Counter、Token Bucket、GCRA）を、メモリ・境界バースト・再試行時刻の算出という観点で比較し、読み取り・判定・書き込みをRedis Luaで原子的にまとめたToken BucketとGCRAのスクリプトを書きます。続いてdraft-ietf-httpapi-ratelimit-headers-12のRateLimit-Policy・RateLimit・RateLimit-Partitionヘッダーと429応答の設計、Exponential Backoff + Full Jitterのクライアント、Fail-open/Fail-closedの運用基準とキー階層の設計まで整理しました。"
image: /img/og/api-rate-limiting-design-ja.png
image_alt: "APIレート制限の実務設計 — Token Bucket・Sliding Window・GCRAとRedis Lua"
category: 開発
lang: ja
ref: api-rate-limiting-design
permalink: /ja/posts/api-rate-limiting-design/
---

<dl class="facts">
  <div><dt>アルゴリズム</dt><dd>5<small>種</small></dd></div>
  <div><dt>GCRAの状態</dt><dd>O(1)<small> · TAT 1つ</small></dd></div>
  <div><dt>標準ドラフト</dt><dd>-12<small> 2026-11-20</small></dd></div>
  <div><dt>判定の往復</dt><dd>1<small>回 EVALSHA</small></dd></div>
</dl>

## 「毎秒10件」と書いた瞬間に消えるもの

API ドキュメントに `10 requests/second` と書くのは簡単です。その一行を実際に守らせるのは別の仕事です。サーバーが3台あれば3台がそれぞれ数えて実際には毎秒30件が流れ、ゲートウェイが二重なら二度数えて正常な利用者が先に止まります。上限を超えたときに429を返せばクライアントは再試行し、その再試行がまた上限を超えて再試行を呼びます。

実務で実際に壊れるのは次の4点です。

- **どこで数えるか** — プロセスローカルのカウンターはインスタンス数だけ上限が増えます。上限は共有ストア（通常はRedis）で数える必要があります。
- **何を数えるか** — リクエスト数だけを数えると、`GET /items/1` と3秒かかるレポート生成が同じ1件になります。エンドポイントごとにコストを変えるべきです。
- **どう数えるか** — 読み取り、判定、書き込みの間に別のリクエストが割り込むと、上限を超えて通してしまいます。
- **超えたとき何を伝えるか** — `429` だけでは、いつ戻ればよいかわかりません。だから再試行の嵐が来ます。

本稿はこの4つを順に扱います。まずアルゴリズム5つを「何を状態として持ち、何を保証するか」で比較し、そのうちToken BucketとGCRAをRedis Luaで実装します。次に標準ドラフトが定める応答ヘッダーと429の設計、最後に障害時に何を優先するか（Fail-open/Fail-closed）とキー設計をまとめます。

## 1. アルゴリズム5つ — 何を保存し、何を保証するか

1つの上限を実装する方法はいくつもあり、違いはほぼすべて **「何を状態として持つか」** に由来します。

### 1.1 Fixed Window — カウンター1つ

最も単純です。ウィンドウごとにキーを作り `INCR` します。

```text
rl:{user:42}:202612030930  →  INCR、最初のリクエストで EXPIRE 60
```

メモリは O(1)、Redis コマンドも1回です。問題は **ウィンドウ境界** です。100件/60秒のポリシーでウィンドウが毎分0秒に開くなら、11:59:30 に100件、12:00:30 に100件を送れます。60秒の間に200件が通ります。ドキュメントに書いた上限の2倍です。

### 1.2 Sliding Window Log — 時刻を全部保存

リクエストごとに時刻を `ZSET` に入れ、ウィンドウの外に出たものを消してから数えます。

```text
ZREMRANGEBYSCORE rl:{user:42}:log 0 (now-60000)
ZCARD              rl:{user:42}:log
ZADD               rl:{user:42}:log now now
```

正確で、境界バーストもありません。代わりにメモリが O(N) です。上限が1000件/分ならキー1つに1000メンバーが入り、アクティブ利用者が10万人なら1億個になります。**上限が小さく正確さが要る場所**（OTP送信5件/10分、ログイン失敗5件/15分）にだけ使うのが正解です。

### 1.3 Sliding Window Counter — 2つのカウンターの加重平均

Fixed Window のメモリと Sliding Window Log の正確さの間です。カウンターを2つだけ持ち、前のウィンドウの残量を経過割合で減らして足します。

```text
estimated = prev_count * (1 - elapsed_ratio) + curr_count
```

現在のウィンドウが15秒進んでいれば、前のウィンドウは75%だけ残っていると見なします。前のウィンドウのリクエストが均等に分布していたと仮定する近似で、実際はそうではありませんが、実務で問題になるほどの誤差ではありません。Fixed Window の2倍バーストはほぼ消えます。メモリは O(1) です。

Redis Cluster では2つのキーが同じスロットにある必要があるため、ハッシュタグが **必須** です。

```text
{rl:user:42}:cur , {rl:user:42}:prev
```

### 1.4 Token Bucket — バーストを意図的に許す

バケットにトークンを入れておき、リクエストごとに取り出します。トークンは一定速度で補充され、バケットの大きさまでしか溜まりません。

- `capacity` — 瞬間的に許す最大幅（burst）
- `refill` — 毎秒の補充量（平均処理率）

この方式の利点は、**「平均は守るが、瞬間的な集中は大目に見る」** というポリシーをそのまま表現できることです。モバイルアプリが画面を開くときにリクエストを20件まとめて送るのは正常な利用で、それを止めると利用者はアプリが遅いと感じます。Token Bucket は平均100/分を守りながら、最大100件までは即座に通せます。

状態はハッシュ1つに `tokens` と `last_refill`。O(1) です。

### 1.5 GCRA — タイマーのない Leaky Bucket

GCRA（Generic Cell Rate Algorithm）は ATM 時代のアルゴリズムで、現在はAPIゲートウェイで最もすっきりした選択肢です。Leaky Bucket と同じ結果になりながら、バックグラウンドのティックもタイマーもなく、**スカラー1つ** で動きます。

その値が `TAT`（Theoretical Arrival Time）です。「このクライアントが次に到着してよい理論上の時刻」と読めば十分です。

```text
T    = w / q                 放出間隔      (60秒 / 100件 = 600ms)
tau  = (burst - 1) * T       バースト許容幅 (99 * 600ms = 59.4秒)

tat  = max(tat, now)         アイドル後はウィンドウが空
allow_at = tat - tau

now >= allow_at  →  通過、tat = tat + T * cost
now <  allow_at  →  拒否、retry_after = allow_at - now
```

`tat - tau` が「いま通してよい最も早い時刻」です。通すと `tat` が `T` だけ進むので、連続リクエストは `T` 間隔でしか通りません。`tau` の余裕があるぶん、最大 `burst` 件まではまとめて通ります。境界バーストはありません。ウィンドウが固定ではなく、`tat` がリクエストに合わせて流れるからです。

GCRA が実務で特に良いのは、**拒否時に `retry_after` がそのまま出る** 点です。`allow_at - now` が待ち時間そのものです。Token Bucket で同じ値を出すには `(cost - tokens) / refill` を計算し、Sliding Window Counter では「重みがいつ0になるか」を解く必要があります。

### 1.6 比較表

| アルゴリズム | 状態 | メモリ | 境界バースト | 瞬間バースト | 再試行時刻 | 向く場所 |
|---|---|---|---|---|---|---|
| Fixed Window | カウンター1つ | O(1) | 最大2倍 | ウィンドウ末尾に集中 | 次のウィンドウ開始 | 内部バッチ、単純なクォータ |
| Sliding Window Log | 時刻の ZSET | O(N)/キー | なし（正確） | なし | 最古の要素が外れるとき | OTP・ログイン、小さな上限 |
| Sliding Window Counter | カウンター2つ | O(1) | ほぼなし（近似） | 少し | 重みが尽きるとき | 公開API全般 |
| Token Bucket | tokens, ts | O(1) | なし | capacity まで | トークン補充時 | バーストを許すAPI、SDK |
| GCRA | TAT 1つ | O(1) | なし | burst まで | `allow_at - now` | ゲートウェイ・エッジ |

```mermaid
flowchart TB
  subgraph FIXED["固定ウィンドウ · 100件/分 · 毎分0秒にリセット"]
    F1["11:59:30 に100件"] --> F2["12:00:00 にウィンドウリセット"]
    F2 --> F3["12:00:30 に100件"]
    F3 --> F4["60秒で200件が通過<br/>ドキュメントの上限の2倍"]
  end
  subgraph SLIDE["スライディングカウンター · 加重平均"]
    S1["前のウィンドウ 100 × 残り割合 0.5"] --> S2["+ 現在のウィンドウ 0"]
    S2 --> S3["推定 50件"]
    S3 --> S4["追加は50件だけ<br/>境界をまたいでも100件"]
  end
  subgraph GCRA_D["GCRA · T=600ms · バースト100"]
    G1["tat = 最後に通した時刻 + 600ms"] --> G2["now が tat - 59.4秒以上なら通過"]
    G2 --> G3["まとめて送っても101件目で拒否<br/>retry_after が即座に出る"]
  end
```

## 2. Redisで原子的に — TOCTOUをLuaで閉じる

アルゴリズムが決まったら、次の問題は **同時実行** です。アプリケーションでこう書くと間違います。

```java
Long count = redis.opsForValue().get(key);   // 読む
if (count == null || count < limit) {        // 判断する
    redis.opsForValue().increment(key);      // 書く
    return true;
}
return false;
```

3つの段階の間に別のリクエストが割り込みます。上限が100で残り99のとき、50件が同時に来ると50件すべてが `99` を読み、50件すべてが通ります。これが TOCTOU（Time-of-check to time-of-use）の競合状態です。負荷が高いほど、つまり上限が最も必要な瞬間に、ちょうど多く漏れます。

Redis はコマンド1つが原子的ですが、**複数のコマンドをまとめてはくれません**。`WATCH`/`MULTI` でもできますが、再試行ループを自分で書く必要があり、条件が増えるほどコードが汚くなります。Lua スクリプトが正解です。スクリプト全体が1つのコマンドのように実行され、その間に別のクライアントのコマンドは割り込みません。

### 2.1 Token Bucket の Lua

```lua
-- KEYS[1] : バケットキー (例 {rl:user:42}:tb)
-- ARGV[1] : capacity  バースト上限 (例 100)
-- ARGV[2] : refill    毎秒の補充量 (例 100/60 = 1.6667)
-- ARGV[3] : cost      このリクエストのコスト (1、一括取得なら 10)
-- 返り値   : { allowed, remaining, retry_after_ms }

local capacity = tonumber(ARGV[1])
local refill   = tonumber(ARGV[2])
local cost     = tonumber(ARGV[3])

-- アプリサーバーの時計ではなく Redis の時計。スクリプト実行中は同じ値。
local t   = redis.call('TIME')
local now = tonumber(t[1]) + tonumber(t[2]) / 1000000

local b = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(b[1])
local ts     = tonumber(b[2])

if tokens == nil or ts == nil or ts > now then
  tokens = capacity          -- 初めて見るキー、または時計が戻った場合
  ts = now
end

tokens = math.min(capacity, tokens + (now - ts) * refill)

local allowed = 0
if tokens >= cost then
  tokens  = tokens - cost
  allowed = 1
end

-- バケットが満杯ならもう見るものがない。そこまでキーを生かす。
local ttl_ms = math.ceil((capacity - tokens) / refill * 1000) + 1000
redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], ttl_ms)

local retry_after_ms = 0
if allowed == 0 then
  retry_after_ms = math.ceil((cost - tokens) / refill * 1000)
end

return { allowed, math.floor(tokens), retry_after_ms }
```

いくつか補足します。

- **時計**: `redis.call('TIME')` はスクリプト実行中ずっと同じ値を返します。決定的な実行のためです。アプリの `System.currentTimeMillis()` を渡すと、サーバー間の時計誤差のぶんトークンが多く／少なく湧きます。3台が1秒ずつずれていれば、その1秒間に2倍の速度で補充されます。
- **浮動小数**: トークンを小数で持つと Redis は `%.17g` で直列化します。精度が気になるならミリトークン単位の整数（`tokens * 1000`）で保存しても構いません。
- **TTL**: 付けないとキーが永久に残ります。バケットが満杯になるまでの時間 + 1秒にすれば、それ以降はキーがなくても `capacity` から始まり結果は同じです。
- **時計の逆行**: `ts > now` なら `capacity` で初期化します。NTP 補正で時計が戻ったとき、負の経過時間が入るのを防ぎます。

### 2.2 GCRA の Lua

```lua
-- KEYS[1] : GCRA キー (例 {rl:user:42}:gcra)
-- ARGV[1] : emission  放出間隔 T (マイクロ秒、例 600000)
-- ARGV[2] : tau       バースト許容幅 (マイクロ秒、例 99 * 600000)
-- ARGV[3] : cost      このリクエストのコスト
-- 返り値   : { allowed, remaining, retry_after_ms, window_ms }

local emission = tonumber(ARGV[1])
local tau      = tonumber(ARGV[2])
local cost     = tonumber(ARGV[3])

local t   = redis.call('TIME')
local now = tonumber(t[1]) * 1000000 + tonumber(t[2])

local tat = tonumber(redis.call('GET', KEYS[1]))
if tat == nil or tat < now then
  tat = now                    -- 初回、またはアイドルでウィンドウが空
end

local allow_at = tat - tau

if now < allow_at then
  -- 拒否。いつ来ればよいかがそのまま出る。
  return { 0, 0, math.ceil((allow_at - now) / 1000), 0 }
end

local new_tat = tat + emission * cost
local ttl_ms  = math.ceil((new_tat - now) / 1000) + math.ceil(tau / 1000) + 1000
redis.call('SET', KEYS[1], string.format('%.0f', new_tat), 'PX', ttl_ms)

-- いま残っている枠: allow_at から now まで、T 間隔で通せる数
local next_allow = new_tat - tau
local remaining  = math.floor((now - next_allow) / emission) + 1
local window_ms  = math.ceil((next_allow + remaining * emission - now) / 1000)

return { 1, remaining, 0, window_ms }
```

`remaining` は「いま即座に通せる残り件数」です。`window_ms` は「それを使い切ったあと次の1件が開く時刻」なので、応答ヘッダーの有効ウィンドウ（`w`）にそのまま使えます。

コマンドは `GET` と `SET` の2回だけです。Sliding Window Log がリクエストごとに `ZADD`+`ZREMRANGEBYSCORE`+`ZCARD` の3回とメンバーの蓄積を要するのに対し、GCRA はキー1つに数値1つです。エッジで毎秒数万件が流れる場所では、この差がそのまま効きます。

```mermaid
flowchart LR
  A["リクエスト到着"] --> B["tat = max(tat, now)"]
  B --> C["allow_at = tat - tau"]
  C --> D{"now >= allow_at ?"}
  D -->|"はい · 通過"| E["tat = tat + T × cost"]
  E --> F["remaining = いま通せる残り件数"]
  D -->|"いいえ · 拒否"| G["retry_after = allow_at - now"]
  F --> H["429 + Retry-After + RateLimit ヘッダー"]
  G --> H
```

### 2.3 EVALSHA と NOSCRIPT

毎回スクリプト全体を送ると本文がトラフィックを食います。`SCRIPT LOAD` で載せて `EVALSHA` でハッシュだけ送ります。Redis が再起動したり `SCRIPT FLUSH` が走るとハッシュが消え、`NOSCRIPT` エラーになります。そのとき `SCRIPT LOAD` して1回だけ再試行する処理が必要です。Spring Data Redis の `DefaultRedisScript` はこれを既定でやってくれます（`EVALSHA` → `NOSCRIPT` → `EVAL`）。自前のクライアントなら必ず入れてください。

### 2.4 Redis Cluster では

- スクリプトが複数のキーを触るなら、**すべてのキーが同じスロット** にある必要があります。`{rl:user:42}:gcra` のように中括弧のハッシュタグを付けると `rl:user:42` がスロットを決めます。付けなければ `CROSSSLOT` エラーです。
- GCRA はキー1つなので問題ありませんが、Sliding Window Counter は `{rl:user:42}:cur` / `{rl:user:42}:prev` と揃えます。
- スクリプト内で `KEYS[1]..':prev'` のようにキーを新しく作ると、クラスタはそのキーのスロットを知りません。タグが同じなら動きますが、可能なら2つのキーを `KEYS` で渡してください。
- 人気の利用者1人が毎秒10万件を送ると、そのスロットが熱くなります。利用者単位の上限と合わせて全体の上限（トークンバケットを複数スロットに分け置く形）を用意するのが安全です。

```mermaid
sequenceDiagram
  participant C as クライアント
  participant G as APIゲートウェイ
  participant S as Luaスクリプト
  participant R as Redis

  C->>G: POST /orders Idempotency-Key 付き
  G->>S: EVALSHA gcra 1 key 600000 59400000 1
  Note over S: 読み取り・判定・書き込みが1コマンドで終わる
  S->>R: GET tat
  R-->>S: 1764720000000000
  S->>R: SET tat PX 61000
  S-->>G: 1, 42, 0, 600
  G-->>C: 201 Created + RateLimit api a=42 w=1 c=1
  Note over C,G: しばらくして枠を使い切る
  C->>G: POST /orders
  G->>S: EVALSHA gcra 1 ...
  S-->>G: 0, 0, 240, 0
  G-->>C: 429 + Retry-After 1 + RateLimit api a=0 w=1
```

## 3. 上限を超えたことをどう伝えるか

429 を返すだけでは足りません。クライアントは **いつ戻ればよいか**、**あとどれだけ残っているか**、**次も同じ上限か** を知って初めて自分から速度を落とします。これをAPIごとにばらばらに定義したらSDKは作れません。だから IETF HTTPAPI ワーキンググループがヘッダーのドラフトを作っています。

現在の版は **`draft-ietf-httpapi-ratelimit-headers-12`、2026-11-20 発行** です。3つの応答ヘッダーフィールドを定義しています。

### 3.1 RateLimit-Policy — サーバーが決めたポリシー

```http
RateLimit-Policy: burst;q=100;w=60,"daily";q=1000;w=86400
```

- `q` — 割当量（必須）。単位は既定でリクエスト数です。
- `qu` — 割当量の単位。`requests`（既定）、`content-bytes`、`concurrent-requests` のいずれかです。同時実行数の制限は `qu="concurrent-requests"` で表現します。
- `w` — ウィンドウの長さ（秒）。整数秒のみで、秒未満は扱いません。
- `pk` — パーティションキー（バイト列）。何で割って数えるかです。
- ポリシー識別子はトークンか文字列で、大文字小文字を区別しません。`daily`、`DAILY`、`"daily"` は同じポリシーです。

### 3.2 RateLimit — いまこの時点の状態

```http
RateLimit: default;a=50;w=30
```

- `a` — **available**、残りの割当量（必須）。ドラフト11/12で従来の `r`（remaining）が `a` に変わりました。
- `w` — **effective window**、その残量を「この秒数の間は超えない」と言える時間。従来の `t`（reset）が `w` に変わりました。
- `pk` — このリクエストが属するパーティションキー。
- `c` — **cost**、このリクエストが実際に使ったコスト。`c` があればクライアントは連続する応答の `a` の差分を計算せずに、あと何件送れるかを知れます。同時リクエストが多いとその差分は信用できません。

`w` が絶対時刻ではなく **相対秒** なのは意図的です。絶対時刻はクライアントとサーバーの時計同期を前提にしますが、それはよく壊れます。さらに絶対時刻で渡すと全員がその時刻に正確に押し寄せます（thundering herd）。相対秒はその両方を避けます。

どちらのフィールドも **trailer セクションに入れてはいけません**（MUST NOT）。受け取る側は trailer で来た値を無視しなければなりません（MUST）。サーバーは通常、応答ヘッダーを作る時点で判定を終えており、trailer は中間プロキシに落とされやすいからです。

### 3.3 RateLimit-Partition — この -12 版で新しく入ったフィールド

```http
RateLimit-Partition: "api";user_id;method
```

クォータをどの軸で分けるかを名前で伝えます。`user_id`、`client_id`、`method` が初期登録された次元です。このフィールドがあれば、汎用の HTTP クライアントでもAPI固有のドキュメントなしに「次のリクエストがどのパーティションに入るか」を計算し、事前に速度を調整できます。`method=GET` のように値を固定すると、そのポリシーが GET にだけ適用されるという意味になります。

サーバーは実際のパーティションキーを `RateLimit` の `pk` にバイト列で入れます。`user_id=alice`、`method=GET` なら、次元を辞書順に並べて `GET` + `0x1F` + `alice` を連結し、Structured Fields のバイト列として符号化します。

```http
RateLimit: "api";a=99;w=60;pk=:R0VUH2FsaWNl:
```

### 3.4 429 応答と Problem Details

```http
HTTP/1.1 429 Too Many Requests
Content-Type: application/problem+json
Cache-Control: no-store
Retry-After: 1
RateLimit-Policy: "api";q=100;w=60
RateLimit: "api";a=0;w=1;c=1

{
  "type": "https://iana.org/assignments/http-problem-types#quota-exceeded",
  "title": "Too Many Requests",
  "status": 429,
  "violated-policies": ["api"]
}
```

- `Retry-After` は秒（`1`）でも HTTP-date でも構いません。秒のほうが時計誤差に強いです。
- `RateLimit` と `Retry-After` が同時にあれば **`Retry-After` が優先** です。ドラフトがそう定めています。私たちのサーバーは GCRA の `retry_after` をそのまま入れます。
- `429` には `Cache-Control: no-store` を付けてください。キャッシュされた429が別の利用者に返ると、不当なブロックになります。ドラフトも、キャッシュから来た応答の `RateLimit` ヘッダーは無視するよう定めています（値が古いため）。
- `violated-policies` は RFC 9457 Problem Details の拡張メンバーで、どのポリシーに掛かったかを伝えます。複数ウィンドウ（`burst` と `daily`）を運用していると、どちらに掛かったかが重要になります。

### 3.5 サーバー側の実装 — Spring Boot のフィルター

GCRA スクリプトを包むフィルターです。ポリシーはパスごとに決め、Redis が落ちたときの挙動はポリシーごとに変えます（4章）。

```java
@Component
@RequiredArgsConstructor
public class RateLimitFilter extends OncePerRequestFilter {

    private final StringRedisTemplate redis;
    private final RateLimitProperties props;
    private final LocalBucket local;          // Redis 障害時のインメモリ fallback

    private final DefaultRedisScript<List> gcra =
            DefaultRedisScript.of(new ClassPathResource("ratelimit/gcra.lua"), List.class);

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res,
                                    FilterChain chain) throws ServletException, IOException {

        RateLimitProperties.Policy p = props.policyFor(req);
        String partition = p.partitionKey(req);            // "u:42", "ip:1.2.3.4"
        Decision d = check(partition, p, p.cost(req));

        res.setHeader("RateLimit-Policy", p.policyHeader());        // "api";q=100;w=60
        res.setHeader("RateLimit", p.limitHeader(d, p.cost(req)));  // "api";a=42;w=1;c=1

        if (!d.allowed()) {
            res.setStatus(429);
            res.setHeader("Retry-After", Long.toString(d.retryAfterSeconds()));
            res.setHeader("Cache-Control", "no-store");
            res.setContentType("application/problem+json");
            res.getWriter().write("""
                {"type":"https://iana.org/assignments/http-problem-types#quota-exceeded",
                 "title":"Too Many Requests","status":429,
                 "violated-policies":["%s"]}
                """.formatted(p.name()));
            return;
        }
        chain.doFilter(req, res);
    }

    private Decision check(String partition, RateLimitProperties.Policy p, int cost) {
        String key = "{rl:" + partition + "}:" + p.name();   // ハッシュタグで同じスロット
        try {
            List<?> out = redis.execute(gcra, List.of(key),
                    String.valueOf(p.emissionMicros()),
                    String.valueOf(p.tauMicros()),
                    String.valueOf(cost));
            return Decision.of((Long) out.get(0), (Long) out.get(1),
                    (Long) out.get(2), (Long) out.get(3));
        } catch (RedisSystemException | QueryTimeoutException e) {
            return p.failClosed() ? Decision.closed() : local.tryAcquire(partition, p, cost);
        }
    }
}
```

ポリシーはこう表します。`q=100, w=60, burst=100` なら `T=600000µs`、`tau=59400000µs` です。

```java
public record Policy(String name, long q, long w, long burst) {
    long emissionMicros() { return w * 1_000_000 / q; }
    long tauMicros()      { return (burst - 1) * emissionMicros(); }
    String policyHeader() { return "\"" + name + "\";q=" + q + ";w=" + w; }
    String limitHeader(Decision d, int cost) {
        String w2 = d.allowed()
                ? Long.toString(Math.max(1, d.windowMs() / 1000))
                : Long.toString(Math.max(1, d.retryAfterMs() / 1000));
        return "\"" + name + "\";a=" + d.remaining() + ";w=" + w2 + ";c=" + cost;
    }
}
```

`w` を GCRA の `window_ms` で埋めるのは偶然ではありません。「残り `a` 件はいま使えて、次の1件は `w` 秒後」という定義と正確に一致します。ドラフトの「その時間の中では `a` を超えない」と同じ意味です。

### 3.6 クライアント側 — Full Jitter

```java
HttpResponse<String> callWithRetry(HttpRequest request, HttpClient client) throws Exception {
    for (int attempt = 0; attempt <= 5; attempt++) {
        HttpResponse<String> res = client.send(request, HttpResponse.BodyHandlers.ofString());

        boolean retryable = res.statusCode() == 429 || res.statusCode() == 503;
        if (!retryable) return res;
        if (attempt == 5) throw new RetryExhausted(res);

        long waitMs = retryAfter(res).orElseGet(() -> {
            long cap = Math.min(20_000, 200L << attempt);          // 200ms → 20s
            return ThreadLocalRandom.current().nextLong(cap + 1);   // full jitter
        });
        Thread.sleep(waitMs);
    }
    throw new IllegalStateException();
}
```

- **指数バックオフだけでは不十分** です。全員が同じ間隔で待ち、同じ瞬間に戻ってきます。`full jitter`（`random(0, cap)`）が待ち時間を散らします。一定のリズムが欲しいなら `decorrelated jitter` も良い選択です。
- **`Retry-After` があればそれを優先** します。サーバーが1秒と言ったら、時計のずれを考えて1.4秒ほど待つほうが安全です。
- **再試行は冪等でなければなりません**。429 のあとの再試行は「一度も処理されていない」保証がありません。ゲートウェイは通常、上限超過のリクエストを処理前に止めますが、応答が失われた場合まで考えると `Idempotency-Key` が要ります。先の記事 [API冪等キーの実務設計](/ja/posts/idempotency-key-design/) で扱ったとおり、同じキーで再試行すればサーバーは最初の応答を返します。2つの設計はセットで初めて完成します。
- **`a` が0でも失敗する保証はありません**。ドラフトが明記しています。`a` はヒントであって SLA ではありません。逆に `a` が正でも次のリクエストが成功する保証もありません。

## 4. 運用 — 何を優先するか

### 4.1 Redis が落ちたとき

上限の判定を Redis に依存すると、Redis の障害がそのまま API の障害になります。選択肢は2つだけです。

- **Fail-open** — 数えられないなら通します。可用性を守り、上限は諦めます。代わりにプロセスローカルのバケット（Caffeine に利用者ごとの Token Bucket を置くなど）で一時的に受け止めます。インスタンス数だけ上限は増えますが、何も数えないよりましです。
- **Fail-closed** — 数えられないなら止めます。`503` と `Retry-After` を返します。セキュリティが絡む経路はこちらであるべきです。

正解は経路ごとに違います。**決済・OTP・ログイン・パスワード再設定は Fail-closed、一般の参照・検索・フィードは Fail-open** が実務の基準です。認証失敗のエンドポイントを Fail-open にすると、Redis が落ちた瞬間に無制限の総当たり攻撃が可能になります。

### 4.2 キー階層

上限は1つでは足りません。同じリクエストが複数のポリシーを同時に通る必要があります。

| 階層 | キー | 目的 | 例 |
|---|---|---|---|
| エッジ | IP、IP/24、IPv6 /64 | 匿名の大量アクセス・スキャン遮断 | 300/分 |
| 認証 | APIキー、OAuthクライアント | パートナーのクォータ | 1,000/分 |
| 利用者 | user id | 公平な配分 | 100/分 |
| エンドポイント | user id + path | コストの反映 | レポート 10/分 |
| テナント | tenant id | 全体の上限 | 50,000/分 |

- **IPは人ではありません**。社内 NAT 1つに数百人がいることがあり、IPv6 は /64 単位で割り当てられます。IP の上限は「匿名トラフィックの保護」にだけ使い、認証済みの利用者はユーザーIDで数えてください。`X-Forwarded-For` は最後のホップを使うか、信頼するプロキシの一覧を固定します。先頭の値をそのまま信じると、ヘッダー1行で回避されます。
- **コストを変えてください**。`c` パラメーターを使えば、同じエンドポイントでもリクエストごとにコストを変えられます。一覧取得 `c=1`、一括エクスポート `c=50`。これがないと、重い1件が軽い100件と同じ扱いになります。
- **複数のウィンドウを重ねてください**。`burst;q=20;w=1` と `daily;q=10000;w=86400` を同時に。短いウィンドウだけでは一日中少しずつ送るスクレイパーを止められず、長いウィンドウだけでは瞬間的な集中でサーバーが落ちます。

```mermaid
flowchart TB
  R["リクエスト"] --> E["エッジ · IP基準 300/分"]
  E -->|"通過"| A["認証 · APIキー基準 1,000/分"]
  E -->|"超過"| X1["429 + Retry-After"]
  A -->|"通過"| U["利用者 · エンドポイント コスト c"]
  A -->|"超過"| X2["429 + Retry-After"]
  U -->|"通過"| P["業務ロジック"]
  U -. "Redis エラー" .-> Q{"ポリシーの種類"}
  Q -->|"参照・検索・フィード"| O["fail-open<br/>ローカルのインメモリバケット"]
  Q -->|"決済・OTP・ログイン"| C["fail-closed<br/>503 + Retry-After"]
```

### 4.3 見るべき指標

上限は静かに間違えます。次の4つはダッシュボードに置くべきです。

- **ポリシー別の429率** — 特定のポリシーだけ429が跳ねるなら、厳しすぎるかバグです。
- **Redis コマンド遅延の p99** — 判定がリクエスト経路にあるので、この遅延がそのまま利用者の遅延になります。
- **fallback の発動回数** — Fail-open に切り替わった時間。これが増えるほど、その間は上限がないという意味です。
- **拒否されたリクエストの利用者分布** — 1人で429の90%を受けているなら、上限ではなくそのクライアントのバグです。

## 5. よく踏む落とし穴

- **`INCR` と `EXPIRE` を別々に** — 間にプロセスが落ちると、TTL のないキーが永久に残ります。Lua でまとめるか、`SET NX EX` + `INCR` の形にしてください。
- **成功応答だけを数える** — 401・400 を数えないと、認証の総当たりが上限を素通りします。逆にエラーを数えると、クライアントが401を受けて再試行するたびに枠が減ります。ドラフトもこの点は実装の裁量にしています。セキュリティ経路では失敗も数えてください。
- **TTL のないカウンター** — 利用者ごとのキーが無限に増えます。`maxmemory` でレート制限のキーが追い出されると上限がリセットされます。レート制限用の Redis はキャッシュと分けるか、`volatile-*` ポリシーを使ってください。
- **`Retry-After` なしの429** — クライアントは即座に再試行します。最低1秒、GCRA の `retry_after` があればその値を返してください。
- **再試行の嵐** — バックオフに jitter がないと、429 が429を呼びます。
- **同時実行制限をリクエスト数で代用** — 3秒のリクエスト100件と1msのリクエスト100件は違います。同時実行数を制限するなら `qu="concurrent-requests"` かセマフォを別に置いてください。
- **クラスタのハッシュタグ漏れ** — `CROSSSLOT` エラー。スライディングウィンドウや複数ウィンドウでよく起きます。
- **上限の変更がデプロイでしかできない** — 障害中に上限を下げるのにリリースが要ります。ポリシーを設定ストアや Redis のハッシュに置いてホットリロードしてください。ただし `RateLimit-Policy` の値は応答間で安定しているべきなので（ドラフトの SHOULD）、激しく変わる値は `RateLimit` 側に出してください。

## まとめ

- 上限は **共有ストアで**、**境界バーストなしで**、**原子的に** 数える必要があります。この3つを満たす最も軽い組み合わせが Redis + Lua + GCRA です。
- GCRA は状態が `TAT` 1つ、コマンドが `GET`/`SET` の2回、拒否時には `retry_after` がそのまま出ます。バースト制御が必要なら Token Bucket のほうが計算は直感的ですが、状態が1つ増えます。
- 応答には `RateLimit-Policy` と `RateLimit` を入れ、`w` は絶対時刻ではなく相対秒で。`Retry-After` があればそれが優先です。
- クライアントは `Retry-After` に従い、なければ **Full Jitter** で下がり、再試行は **冪等キー** で安全にしてください。2つは一対です。
- Redis が落ちたとき何を優先するかを経路ごとに決めておいてください。決済と認証は閉じ、参照は開いたうえでローカルバケットで受け止めます。

上限は「止める機能」ではなく、**サービスが倒れないように速度を合わせる装置** です。429 を受け取ったクライアントがいつ戻ればよいかを知り、戻ってきたときに二重処理されないなら、その上限は役割を果たしています。
