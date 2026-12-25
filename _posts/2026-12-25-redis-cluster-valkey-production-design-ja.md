---
layout: post
title: "Redis Cluster・Valkey運用設計 — Sentinel比較、16384スロット、CoWメモリ、Lettuce設定まで"
summary: "Redis 8.12.2・Valkey 9.2.2を基準に、SentinelとClusterの選択、16,384スロットとリシャーディング、非同期レプリケーションの書き込み損失、fork CoWメモリとforkless、Lettuce 7.8設定まで整理します。"
image: /img/og/redis-cluster-valkey-production-design-ja.png
image_alt: "Redis Cluster・Valkey運用設計 — Sentinel比較、16384スロット、CoWメモリ、Lettuce設定まで"
category: 開発
lang: ja
ref: redis-cluster-valkey-production-design
permalink: /ja/posts/redis-cluster-valkey-production-design/
---

<dl class="facts">
  <div><dt>Redis</dt><dd class="long">8.12.2</dd></div>
  <div><dt>Valkey</dt><dd class="long">9.2.2</dd></div>
  <div><dt>ハッシュスロット</dt><dd class="long">16,384</dd></div>
  <div><dt>node-timeout</dt><dd class="long">15,000<small>ms</small></dd></div>
</dl>

キャッシュ、セッション、分散ロック、レートリミッターが1つのRedisインスタンスに集まると、二つの壁にぶつかります。メモリと書き込み処理量が1ノードに閉じ込められ、そのノードが落ちた瞬間にサービス全体が止まります。選択肢はふつう三つです。Sentinelでマスター1台を守るか、Redis Cluster（またはValkey Cluster）で16,384個のハッシュスロットを複数マスターに分けてデータと負荷を割るか、データが1ノードに収まるうちは単一インスタンスで粘るかです。

Clusterを選んだ瞬間に運用の性質が変わります。複数キーコマンドとLuaスクリプトは同じスロット内でしか動かず、クライアントは`MOVED`・`ASK`リダイレクトを追ってトポロジーを更新しなければならず、書き込みは非同期レプリケーションで伝わる間にフェイルオーバーが起きれば失われます。さらにBGSAVEやAOF書き直しのたびに`fork()`が作る子プロセスがCopy-on-Writeでメモリを最大2倍まで膨らませるので、`maxmemory`だけ合わせておくとコンテナはOOMKilledで落ちます。

2026年12月時点のRedis Open Sourceの最新は`8.12.2`（2026-12-08、SECURITY）、Valkeyは`9.2.2`（2026-12-09、SECURITY）です。両プロジェクトは12月の第1・第2週にセキュリティリリースを相次いで出し、とくに**Sentinelのhelloメッセージ経由の設定インジェクション**は双方に含まれています。Valkey 9.2には`fork()`なしでRDB保存と全体同期を行う**forkless operations**が、Redis 8.4にはスロットの原子的移行（`CLUSTER MIGRATION`）が入り、リシャーディングとメモリ運用のやり方も少しずつ変わってきています。

この記事は**Redis Open Source 8.12.2、Valkey 9.2.2、Spring Boot 4.2.1 / Spring Data Redis 4.2.1 / Lettuce 7.8.0**を基準に、Clusterを本番に載せる前に決めておくべき設計を六つの章に整理します。

1. RedisとValkeyの現状、Standalone・Sentinel・Clusterの選び方
2. 16,384ハッシュスロット — Hash Tag、`CROSSSLOT`、`MOVED`・`ASK`、無停止リシャーディング
3. 書き込みの安全性とSplit-Brain — `cluster-node-timeout`、`cluster-require-full-coverage`、`min-replicas-to-write`
4. CoWメモリとLinuxチューニング、Valkey 9.2 Forkless、Hot Key・Big Key
5. Spring Boot 4.2・Lettuce 7.8の実務設定 — トポロジー更新、`SocketOptions`、ウォームアップ、`ReadFrom`
6. 障害対応とチェックリスト12項目

## 1. RedisとValkey、Standalone・Sentinel・Clusterの選択

### 1.1 2026年12月時点のバージョンとセキュリティパッチ

Redis Open Sourceは2026年に8.2 → 8.4 → 8.6 → 8.8 → 8.10 → 8.12とマイナーラインを増やし、いまは六つのライン（8.2・8.4・8.6・8.8・8.10・8.12）が並行してパッチされています。`8.12.0`は2026-11-22、`8.6.0`は2026-02-10に公開されました。直近のパッチは次のとおりです。

| 日付 | バージョン | 修正内容 |
|---|---|---|
| 2026-12-08 | `8.12.2`（SECURITY） | `SCRIPT DEBUG`のI/Oが実行中クライアントではなくグローバル接続に結び付き、ACLユーザー間のアクセスとuse-after-freeが可能だった問題、Sentinel helloのrun ID・アドレスが引用符なしで`sentinel.conf`に書かれ設定インジェクションにつながり得た問題、ACLユーザーの削除・認証取り消し後も`MULTI`/`EXEC`にキューされていた・ブロック解除されたコマンドが`default`ユーザーで実行された問題、Vector Setsで深くネストしたJSONでサーバーが落ちる問題 |
| 2026-12-08 | `8.10.5`・`8.8.6`・`8.6.10`・`8.4.10`・`8.2.13`（SECURITY） | 上記のACL削除・取り消し後の権限問題 |
| 2026-12-04 | `8.12.1`・`8.10.4`・`8.8.5`・`8.6.9`・`8.4.9`・`8.2.12`（HIGH） | `#16307` TLS有効時に接続が1,024を超えると、イベントループの範囲外読み取りでTLSハンドシェイクが止まる問題。`8.10.4`は`key-memory-histograms`・`cluster-slot-stats-enabled`有効時に同じキーで`ZRANGESTORE`を呼ぶとuse-after-freeになる`#16153`も含む |
| 2026-10-26 | `8.4.8`など | クラスターモードで4GB超の`PUBLISH`/`SPUBLISH`をクラスターバスで伝播するときのヒープバッファオーバーフロー |

ValkeyはBSD-3-ClauseライセンスのもとLinux Foundationで開発されており、`9.2.0`が2026-11-18、`9.2.1`が11-26、`9.2.2`が2026-12-09に公開されました。`9.2.2`（SECURITY）はCVE-2026-125939から125947までの八件を修正しました。スクリプトデバッガーのuse-after-freeとヒープオーバーフロー、`RESTORE`が重複した期限付きフィールドを持つハッシュを読み込むときのuse-after-free、4GiB超の引数で起きる`FUNCTION RESTORE`の引数分割器のバッファオーバーフロー、**Sentinel helloがマスターのパスワードを漏らし監視対象を攻撃者のアドレスに書き換える問題とhelloホスト名の改行による設定インジェクション**、`HSETEX`のフィールド数整数オーバーフロー、`CLUSTER REPLICATE NO ONE`後のLua状態のuse-after-freeなどです。同日に`9.1.5`・`9.0.9`・`8.1.13`・`8.0.14`・`7.2.17`も公開されています。

両プロジェクトが同じ週にSentinel helloの設定インジェクションを修正したことは実務上重要です。Sentinelを使っているなら、Clusterに移るかどうかの前に、まず**このパッチを最優先で**当ててください。

### 1.2 Redis 8.6とValkey 9.2で運用に効く変化

- **Redis 8.6（8.6.0、2026-02-10）**: Stream `XADD`の冪等性（`IDMP`/`IDMPAUTO`、既定値`stream-idmp-duration`・`stream-idmp-maxsize`）、新しい追い出しポリシー`volatile-lrm`・`allkeys-lrm`（least recently modified）、ホットキー検出コマンド`HOTKEYS`、TLS証明書のCNをACLユーザー名に自動対応付ける`tls-auth-clients-user`（既定`off`）、スロット別リソース統計を有効にする`cluster-slot-stats-enabled`（`cpu`・`net`・`mem`、`mem`は起動時のみ）、データ型別メモリヒストグラム`key-memory-histograms`、ディスクレスレプリケーションでRDB圧縮を無効にする`#14575`、`repl-diskless-load`の`flushdb`オプション（`#14596`）。`8.6.7`（2026-09-17）では、クラスターバスポートが認証なしで開いていると警告する`cluster-bus-port-protected-mode`（既定`no`、`yes`なら`tls-cluster`なしでは起動を拒否）が追加されました。
- **Redis 8.4.0**: スロットの原子的移行`CLUSTER MIGRATION`（`IMPORT`・`STATUS`・`CANCEL`）。Redis 8.2.0にはスロット別統計コマンド`CLUSTER SLOT-STATS`が入りました。
- **Valkey 9.0**: 原子的スロット移行`CLUSTER MIGRATESLOTS`・`CLUSTER GETSLOTMIGRATIONS`・`CLUSTER CANCELSLOTMIGRATIONS`。
- **Valkey 9.2（9.2.0、2026-11-18）**: forkless saveとforkless full sync、サーバー側ホットキー検出（`hotkeys-top-k`と`HOTKEYS GET`/`RESET`）、RDB圧縮`rdbcompression lz4`・Zstd、レプリケーションストリームのLZ4圧縮（`repl-compression`、レプリカごとに交渉）、遅れたレプリカを切らずに書き込みを遅らせる`repl-throttling-enabled`、管理用接続を予約する`priority-subnets`・`maxclients-reserved`、自動フェイルオーバーでレプリカの優先度を決める`cluster-replica-priority`、一度もデータを受け取っていないレプリカのフェイルオーバーを防ぐ`cluster-replica-no-failover if-empty`、クラスターバスのインバウンドパケットの16MB上限（Pub/Sub・モジュールメッセージを除く）、`nodes.conf`をバックグラウンドスレッドで保存する`cluster-config-save-behavior`のbest-effortモード。

### 1.3 Standalone・Sentinel・Clusterの比較

| 項目 | Standalone | Sentinel | Cluster |
|---|---|---|---|
| シャーディング・拡張 | なし（単一ノード） | なし（マスター1台） | 16,384スロットを複数マスターに分割 |
| フェイルオーバー | なし | Sentinelのクォーラム投票でレプリカ昇格 | マスターの過半数投票でレプリカ昇格 |
| 最小構成 | 1台 | マスター1 + レプリカ1 + Sentinel 3（奇数） | マスター3 + レプリカ3を推奨 |
| クライアント | 通常接続 | Sentinelにマスターのアドレスを聞く | クラスター対応（`MOVED`・`ASK`、トポロジー更新） |
| 複数キー・Lua | 制限なし | 制限なし | 同一スロットのみ（Hash Tag）、DB 0のみ（`SELECT`不可） |
| 運用負荷 | 低い | 中 | 高い（リシャーディング・スロット統計・ノード交換） |
| Spring Boot設定 | `spring.data.redis.host` | `spring.data.redis.sentinel.master`・`nodes` | `spring.data.redis.cluster.nodes` |
| 向く場面 | 開発・小規模・単一ノードに収まるデータ | 読み取り拡張とHA、データが1ノードに収まる | 大きなデータ・高い書き込み処理量・HA |

### 1.4 Sentinelの動作と限界

Sentinelはマスター、レプリカ、他のSentinelを監視し、`down-after-milliseconds`（既定30,000ms）の間応答のないノードを主観的障害（SDOWN）とします。`quorum`以上のSentinelが同意すると客観的障害（ODOWN）へ上がり、Sentinel同士の過半数投票でフェイルオーバーを実行するリーダーを選び、`replica-priority`などを見てレプリカ1台をマスターに昇格させ、`+switch-master`のPub/Subイベントで知らせます。アプリケーションは`spring.data.redis.sentinel.master`と`spring.data.redis.sentinel.nodes`を設定すれば、LettuceがSentinelに聞いてマスターのアドレスを探し、フェイルオーバー後は新しいアドレスへ付きます。

限界ははっきりしています。**書き込みとデータサイズはマスター1台に閉じ込められ、シャーディングはありません。** SentinelはプロキシではないのでクライアントがSentinelを理解する必要があり、非同期レプリケーションなのでフェイルオーバーの瞬間にマスターが確認した書き込みは失われ得ます。データが単一ノードのメモリに収まり、目標が読み取り拡張と可用性なら、SentinelはClusterより単純で障害範囲も小さいです。Spring BootはSentinelなしで`spring.data.redis.masterreplica.nodes`によりマスターとレプリカを直接指定する方法も用意しています。

### 1.5 Clusterの基本構造

Clusterノードは二つのTCPポートを開きます。クライアント用のデータポート（例: 6379）と、データポートに10000を足した**クラスターバスポート**（例: 16379、`cluster-port`で変更可）です。バスはノード間の障害検出・設定伝播・フェイルオーバー投票・スロット移行を運ぶので、各ノードで両方のポートが全ノードとクライアントから届く必要があります。NATでアドレスやポートが変わる環境（一般的なDockerポートマッピング）はサポートされず、ホストネットワークモードが必要です。

最小構成はマスター3台で、本番では**マスター3 + レプリカ3の6ノード**を推奨します。フェイルオーバーにはマスターの過半数票が要るので、マスターが2台だけだと1台落ちた時点で過半数がなく自動フェイルオーバーは不可能です。各ノードは`nodes.conf`（`cluster-config-file`）にクラスター状態を保存し、このファイルは手で編集しません。クライアントは`CLUSTER SHARDS`でスロットとノードの対応を受け取ってキャッシュします（`CLUSTER SLOTS`は非推奨）。ノードが広告するアドレスは`cluster-preferred-endpoint-type`に従い、既定は`ip`です。レプリカから読むにはクライアントが`READONLY`を送る必要があり、その代償は遅れたデータを読む可能性です。Clusterはデータベース0のみをサポートし`SELECT`は許可されません。

### 1.6 構成の選び方

```mermaid
flowchart TB
  Q["データと書き込み処理量が<br/>1ノードに収まるか？"]
  Q -->|"はい"| HA{"高可用性が必要か？"}
  Q -->|"いいえ"| C{"シャーディングが必要か？"}
  HA -->|"いいえ"| S["Standalone<br/>最も単純 · SPOF"]
  HA -->|"はい"| SE["Sentinel<br/>マスター1 + レプリカ<br/>+ 監視3台"]
  C -->|"いいえ"| SE
  C -->|"はい"| CL["Redis/Valkey Cluster<br/>16,384スロット<br/>マスター3台以上"]
  CL --> CL1["クラスター対応<br/>クライアント<br/>MOVED·ASK<br/>同一スロット複数キー"]
```

## 2. 16,384ハッシュスロットと無停止リシャーディング

### 2.1 ハッシュスロットの計算

Clusterは一貫性ハッシュではなく、キーを**ハッシュスロット**に対応付けます。スロットは16,384個で、計算式は単純です。

```
HASH_SLOT = CRC16(key) mod 16384
```

CRC16はXMODEM（ZMODEM、CRC-16/ACORN）の変種です。多項式`0x1021`、初期値`0x0000`、入出力の反転なし、XOR定数`0x0000`で、`"123456789"`の出力は`0x31C3`です。16ビットのうち14ビットだけを使い、16384で割った余りをスロットにします。`CLUSTER KEYSLOT user:1000`でキーのスロットをすぐ確認できます。スロットの所有はマスターだけで、レプリカは自分のマスターのスロットを読み取りの代わりに提供するだけです。

### 2.2 Hash Tagで同じスロットにまとめる

キーに`{...}`のパターンがあると、括弧の中の文字列だけをハッシュします。ルールは正確には次のとおりです。キーに`{`があり、その**右側に`}`があり**、最初の`{`と最初の`}`の間に**1文字以上**あるときだけ、その間の文字列をハッシュします。それ以外はキー全体をハッシュします。

| キー | ハッシュされる部分 | 補足 |
|---|---|---|
| `user:{1000}:profile` | `1000` | `user:{1000}:account`と同じスロット |
| `{user1000}.following` | `user1000` | `{user1000}.followers`と同じスロット |
| `foo{}{bar}` | キー全体`foo{}{bar}` | 最初の`{`と`}`の間が空なのでタグにならない |
| `foo{` + `{bar` + `}}zap` | `{bar` | 最初の`{`から最初の`}`まで |

これで`MSET {user:1000}.name Angela {user:1000}.surname White`のように複数キーコマンドを1スロットに集められます。逆に**ハッシュタグを粗く取りすぎるとホットスロットになります。** `{orders}:...`のように全注文キーを1つのタグにまとめると、16,384分の1のスロットに全トラフィックが集まり、1台のマスターだけが熱を持ちます。タグは`{user:1000}`のようにカーディナリティの十分な値を使い、同じスロットに置く必要のあるキーの組（例: レートリミッターのカウンターとメタキー）にだけ使います。

### 2.3 CROSSSLOT — 複数キーコマンドが壊れる場所

Clusterでは複数キーコマンド、トランザクション、Luaスクリプトのすべてのキーが同じスロットにある必要があります。`MGET`・`MSET`、`SUNION`・`SINTER`、`ZUNIONSTORE`、`PFMERGE`、`RENAME`・`COPY`、`EVAL`/`EVALSHA`、`MULTI`/`EXEC`が別スロットのキーに触れると、サーバーは`-CROSSSLOT Keys in request don't hash to the same slot`で拒否します。Valkey 9.2の条件付き`EXEC`（`IFEQ`/`IFNE`/`NX`/`XX`）のように複数キーを扱う新しいコマンドも同じ制約を受けます。

解決策は三つです。① キーに共通のHash Tagを付けて1スロットにまとめる。② 複数キーコマンドをキーごとのコマンドに分けてクライアントで組み立てる。③ Luaスクリプトを使うなら、スクリプトが触る全キーに同じタグを付ける。[APIレート制限の実務設計](/ja/posts/api-rate-limiting-design/)でToken Bucketのカウンターとメタキーにハッシュタグを付ける理由、[分散ロックの実務設計](/ja/posts/distributed-lock-design/)でロックキーは単一キーなので制約がない話につながります。

### 2.4 MOVED vs ASK、そしてTRYAGAIN

| リダイレクト | 届くとき | クライアントの動作 |
|---|---|---|
| `MOVED <slot> <host:port>` | スロットの所有権が別ノードへ恒久的に移った（フェイルオーバー・リシャード完了） | スロットとノードの対応を更新し、ターゲットへコマンドを再送 |
| `ASK <slot> <host:port>` | スロット移行中で、このキーはすでにターゲットにある | 対応は変えず、ターゲットへ`ASKING`を送ってからコマンドを一度だけ再送 |
| `-TRYAGAIN` | 移行中、複数キーコマンドのキーがソースとターゲットに分かれている・まだない | 少し待ってからリトライ（バックオフ） |

`ASKING`は**直後の1コマンドだけ**に効きます。リシャーディング中は、キーがソースに残っていればソースが通常どおり処理し、すでに移ったキーや存在しないキーは`ASK`でターゲットを指します。`ASK`を`MOVED`と同じく対応更新の合図と取り違えるクライアントは、リシャード中ずっと対応を揺らし続けます。Lettuceのようなクラスター対応クライアントはこの区別を内部で扱い、`ClusterClientOptions`の`maxRedirects`（既定5）までリダイレクトを追います。

### 2.5 従来のリシャーディングと原子的スロット移行

**従来方式（`CLUSTER SETSLOT`）**は、スロットをソースに`MIGRATING`、ターゲットに`IMPORTING`と印を付け、キーを1つずつ`MIGRATE`で移し、最後に全マスターへ`NODE`を伝播します。

```bash
# ソースA(7000)のスロット866をターゲットB(7001)へ移す準備
redis-cli -p 7000 CLUSTER SETSLOT 866 MIGRATING <B-node-id>
redis-cli -p 7001 CLUSTER SETSLOT 866 IMPORTING <A-node-id>

# キー一覧を取得してバッチでMIGRATE（実務ではredis-cli --cluster reshardが代行）
redis-cli -p 7000 CLUSTER GETKEYSINSLOT 866 100
redis-cli -p 7000 MIGRATE 127.0.0.1 7001 "" 0 5000 KEYS k1 k2 k3

# 移動が終わったら全マスターに所有権を知らせる
redis-cli -p 7000 CLUSTER SETSLOT 866 NODE <B-node-id>
redis-cli -p 7001 CLUSTER SETSLOT 866 NODE <B-node-id>
```

実務では`redis-cli --cluster reshard 127.0.0.1:7000 --cluster-from <id> --cluster-to <id> --cluster-slots 1000 --cluster-yes`、`--cluster rebalance`、`--cluster check`を使います。この方式は移行中にスロットがソースとターゲットにまたがるため、`ASK`と`TRYAGAIN`が発生し、複数キーコマンドが一時的に失敗することがあります。

**原子的スロット移行**はこの期間をなくします。Redis 8.4はターゲットで`CLUSTER MIGRATION IMPORT <start> <end>`で開始し、`CLUSTER MIGRATION STATUS`・`CANCEL`で扱います。Valkey 9.0はソースへ`CLUSTER MIGRATESLOTS SLOTSRANGE <start> <end> NODE <target-id>`を送り、`CLUSTER GETSLOTMIGRATIONS`で進捗を見ます。内部的には移行専用の接続でスナップショットを送り、その間の変更を追いつき、残りの差が閾値以下になると**書き込みを一瞬止めて**スロットの所有権を渡します。Redisではこの停止が`cluster-slot-migration-write-pause-timeout`（既定10,000ms）内に終わる必要があり、移行の分岐点は`cluster-slot-migration-handoff-max-lag-bytes`（既定1mb）が決めます。Valkeyは移行中のスロットをターゲットの`KEYS`・`SCAN`・`DBSIZE`・`FLUSHDB`から隠し、移行中に`FLUSHDB`/`FLUSHALL`が実行されると移行を失敗させます。

どちらの方式も**スナップショットを取るときに`fork()`を使います。** Valkey 9.2でforklessを有効にしていても、スロットを受け取っているターゲットノードは移行が終わるまで`fork()`にフォールバックします（`forkless_fallbacks_slot_import`）。

```mermaid
sequenceDiagram
  participant C as クライアント
  participant A as ソースノードA
  participant B as ターゲットノードB
  C->>A: GET user:{1000}:profile
  A-->>C: ASK 866 10.0.0.12:6379
  C->>B: ASKING
  C->>B: GET user:{1000}:profile
  B-->>C: 値を返す
  A->>A: 残りのキーをMIGRATE完了
  A-->>C: 以降のリクエストにMOVED 866 10.0.0.12:6379
```

### 2.6 リシャード運用の手順と注意点

- **大きなキーを先に分割する。** `MIGRATE`はキー1つを直列化して移すので、数十MBのハッシュやリストがあるとソースのイベントループが止まり、原子的移行では書き込み停止時間が伸びます。
- **低トラフィック時に、スロットを分けて**移します。`redis-cli --cluster reshard`には`--cluster-pipeline`（既定10）があり、同時に移すキーの量を調整できます。
- **移行中のメモリ**を見ます。ターゲットのレプリケーションバッファとソースのクラスターリンク送信バッファが膨らみます。`cluster-link-sendbuf-limit`は既定`0`（無制限）なので、必要なら上限を設けます。
- **進捗と状態の確認**は`CLUSTER INFO`（`cluster_state:ok`、`cluster_slots_assigned:16384`、`cluster_size`）、`CLUSTER SHARDS`、`CLUSTER NODES`、`redis-cli --cluster check`で行います。スロット別負荷は`CLUSTER SLOT-STATS ORDERBY CPU DESC LIMIT 10`のように見ます。既定では`key-count`だけが記録され、Redis 8.6で`cluster-slot-stats-enabled "cpu net"`（または`mem`、`mem`は起動時のみ）を有効にするとCPU・ネットワーク・メモリ統計が溜まります。

## 3. 書き込みの安全性とSplit-Brain

### 3.1 非同期レプリケーションが残す書き込み損失の窓

Redis Clusterは強い一貫性を保証しません。公式ドキュメントの表現どおり「特定の条件下では、クライアントに確認した書き込みが失われる可能性があります」。マスターがクライアントへ`OK`を返してからレプリカへ伝播するので、伝播前にマスターが落ちてレプリカが昇格すれば、確認済みの書き込みは消えます。マスターが完全に消えた場合より、**分断中のマスターにつながったクライアントがそのマスターへ書いた書き込み**の窓が大きくなります。過半数側でレプリカが昇格すると、分断中に少数派のマスターが受けた書き込みはすべて失われます。だから少数派のマスターは`cluster-node-timeout`が過ぎると書き込み自体を拒否します。

### 3.2 過半数分断と少数派分断

ノードが`cluster-node-timeout`の間マスターの過半数と通信できないと障害状態に入り、レプリカは同じ時間だけ自分のマスターが応答しない（Fail）と投票を求め、マスターの過半数の同意を得て昇格します。昇格はタイムアウトのあと通常1〜2秒で終わります。覚えておくべき点は二つです。

- **過半数側も無料ではありません。** 昇格前の窓で確認した書き込みは失われ得ますし、昇格が終わるまでそのスロットは応答しません。
- **戻ってきた旧マスターはデータを捨てます。** 「最後のフェイルオーバーが勝つ」原則なので、旧マスターは新マスターのレプリカとして付き直し、全体同期を受けて自分のデータを消します。復旧前に古いルーティング表で旧マスターへ書いていたクライアントがいれば、その書き込みも消えます。

### 3.3 クラスターのタイムアウトと安全設定

| 設定 | 既定値 | 意味と注意点 |
|---|---|---|
| `cluster-node-timeout` | `15000` ms | この時間応答がなければ障害とみなす。短すぎるとGC一時停止やネットワークの揺らぎでもフェイルオーバーが起きる。アプリのp99.9遅延とGC最大停止時間より上に取る |
| `cluster-replica-validity-factor` | `10` | レプリカが`node-timeout × factor + repl-ping-replica-period`（既定10秒）より長く切れていたらフェイルオーバーを試みない。`0`は常に試す |
| `cluster-migration-barrier` | `1` | レプリカのいないマスターへ余剰レプリカが移るとき、元のマスターに残る最小レプリカ数 |
| `cluster-allow-replica-migration` | `yes` | 余剰レプリカの自動移行を許可 |
| `cluster-require-full-coverage` | `yes` | スロットの一部が提供不能ならクラスター全体がリクエストを拒否。3.4参照 |
| `cluster-allow-reads-when-down` | `no` | 障害状態（`cluster_state:fail`）のノードが読み取りだけ提供するか。有効にすると不整合な読み取りが起き得る |
| `cluster-replica-no-failover` | `no` | `yes`ならレプリカは自動フェイルオーバーに参加しない。Valkey 9.2は`if-empty`（一度も同期していないレプリカを拒否）も対応 |
| `min-replicas-to-write`・`min-replicas-max-lag` | `0`・`10`秒 | オンラインのレプリカがN台未満か遅延がM秒を超えるとマスターが書き込みを拒否。`0`で無効 |
| `repl-backlog-size` | `1mb` | レプリカが一時的に切れても部分再同期できるバッファ。4.4で算出 |
| `cluster-bus-port-protected-mode` | `no` | Redis 8.6.7+。`yes`なら`tls-cluster`でバスが認証されていないノードは起動しない |

### 3.4 cluster-require-full-coverageと可用性

既定の`yes`では、Clusterは**16,384スロットすべてを提供できるときだけ**正常（`cluster_state:ok`）です。マスターが落ちてレプリカがない、または有効性条件を満たせずフェイルオーバーできないと、覆われないスロットのせいでクラスター全体が`CLUSTERDOWN`でリクエストを拒否します。残りのデータは無事なのに全体障害になるわけです。`no`にすると覆われたスロットだけを正常に提供し、残りは`CLUSTERDOWN Hash slot not served`で拒否します。可用性は上がりますが、`SCAN`・`KEYS`は一部ノードしか見えず、欠けたスロットのキーを使うコマンドは失敗します。マスターが1〜2台で自動フェイルオーバー自体が不可能な構成でもない限り、既定の`yes`を維持するほうが一貫します。

### 3.5 min-replicas-to-writeとWAIT・WAITAOFの限界

`min-replicas-to-write 1`、`min-replicas-max-lag 10`のようにすると、マスターは少なくとも1台のレプリカが10秒以内の遅延で付いている間だけ書き込みを受けます。しかしドキュメントが明言するとおり、この設定は**書き込み損失の窓を狭める装置であり、強い一貫性の保証ではありません。** レプリカが実際に保存を受け取ったという意味ではないからです。

コマンド単位で同期を待つなら`WAIT numreplicas timeout`（N台のレプリカが受け取るまで待つ）や`WAITAOF numlocal numreplicas timeout`（ローカルAOFとレプリカAOFのfsyncを待つ、Redis 7.0+）を使います。どちらもそのコマンドの待ちにすぎず、複雑な障害でより遅れたレプリカが過半数投票で昇格する可能性自体は残ります。一貫性がお金や在庫のように取り返しのつかないものなら、Redisに頼らず[分散ロックの実務設計](/ja/posts/distributed-lock-design/)のFencing Tokenのようにストアの条件付きUPDATEや一意制約で最終判定を置き、Redisはその手前のキャッシュ・速度層にします。

### 3.6 フェイルオーバー・Split-Brain・空データセットでの再起動

- **手動フェイルオーバー**はレプリカで`CLUSTER FAILOVER`を実行します。既定モードはマスターと協調してレプリカが追いつくのを待ち、書き込みを一時停止して昇格するのでデータ損失はありません。`FORCE`はマスターに届かないとき、`TAKEOVER`は他ノードの合意なしに昇格するので、より遅れたレプリカがマスターになり得て最後の手段です。
- **Split-Brain**は、マスターの過半数と切れたノードが`cluster-node-timeout`まで書き込みを受け続けて拒否する形で現れます。この時間は短くしたい一方、アプリの遅延やGCによる誤検知フェイルオーバーが起きないよう、タイムアウトを実際の遅延分布に合わせます。
- **空のデータセットで再起動**したノードが最も危険です。Kubernetesで`emptyDir`やボリュームクレームを失ったままマスターが戻ると、ノードIDとスロット所有はそのままでデータが空です。そのノードへレプリカが全体同期で付いていき、スロットのデータが消えます。`appendonly yes`と永続ボリュームを使い、データが空のマスターはクラスターに合流させる前に止めます。Valkey 9.2の`cluster-replica-no-failover if-empty`は一度も同期していないレプリカのフェイルオーバーを防ぎ、この事故を減らします。コンテナのメモリ上限とOOMKilledは[KubernetesのProbeとリソース制限の実務設計](/ja/posts/k8s-probes-and-resources-design/)につながります。
- **クラスターバスのセキュリティ**: バスは`tls-cluster yes`でなければ認証がありません。バスポートに届くホストはクラスターへの合流を試みられます。バスポートはノード間の専用網にだけ開け、Redis 8.6.7+なら`cluster-bus-port-protected-mode yes`を検討します。Valkey 9.2はインバウンドのバスパケットを16MBに制限します。

```mermaid
flowchart TB
  P["ネットワーク分断が発生"] --> M{"マスターの過半数と<br/>通信できるか？"}
  M -->|"はい · 過半数"| W["サービス継続<br/>node-timeout後に<br/>レプリカ昇格"]
  M -->|"いいえ · 少数派"| R["node-timeout経過後に<br/>書き込み拒否"]
  W --> F["昇格前の窓の書き込みは<br/>損失の可能性<br/>旧マスターは復帰時に<br/>全体同期"]
```

## 4. CoWメモリ、Linuxチューニング、Valkey 9.2 Forkless、Hot Key

### 4.1 forkとCopy-on-Write

RDB保存（`BGSAVE`）、AOF書き直し、マスターからレプリカへのディスクレス全体同期は`fork()`で子プロセスを作ります。子は親のページテーブルを複製して同じ物理メモリを共有し、親がその間に書き込みを受けてページを変えるとそのページだけを複製します（Copy-on-Write）。問題は、保存が長引き書き込みがデータ全体に広がるほどCoWが大きくなることです。極端な場合はデータの2倍（最大2×）まで膨らみます。

`maxmemory`はRedisが管理するデータ用メモリで、forkした子のCoWメモリはその計算の外です。コンテナのメモリ上限を`maxmemory`と同じにしておくと、BGSAVEが動いた瞬間にRSSが上限を超え、カーネルにOOMKilledで殺されます。`maxmemory`を下げて`maxmemory-policy`を決める話は[Redisキャッシュ実務設計](/ja/posts/redis-cache-design/)で扱ったので、ここでは**上限 = データ + CoWピーク + バッファ・断片化の余裕**で取ることが要点です。計測なしで安全に行くなら、メモリ上限をデータの2倍以上にするか、`maxmemory`を上限の半分以下にして4.3のCoW指標を監視します。

### 4.2 Linuxカーネル設定 — overcommit_memoryとTHP

| 設定 | 推奨値 | 理由 |
|---|---|---|
| `vm.overcommit_memory` | `1` | 既定の`0`（ヒューリスティック）ではCoWで必要になり得る仮想メモリを先に確保できず、`fork: Cannot allocate memory`で失敗することがある。たとえば3GBのデータセットに空きRAMが2GBしかない状態でBGSAVEが始まるとforkが拒否される。Redisは`overcommit_memory`が0だとログに警告を出す |
| Transparent Huge Pages | `never` | THPが有効だとCoWが4KBではなく2MB単位で起き、メモリがずっと速く膨らみ遅延スパイクも出る。起動スクリプトで`/sys/kernel/mm/transparent_hugepage/enabled`を`never`に固定する（最低でも`madvise`）。Redis・Valkeyは既定`disable-thp yes`でプロセス単位の無効化を試みるが、ホスト全体の設定のほうが確実 |
| swap | 無効、または`vm.swappiness`を`1`程度に | ページングは遅延を予測不能にする。`overcommit_memory=1`ならswapなしでもforkは失敗しない |
| `ulimit -n`・`net.core.somaxconn` | `maxclients`+余裕、511以上 | 既定のファイルディスクリプタ1,024に当たると接続が拒否され、`somaxconn`が小さいと接続キューが溢れる |

### 4.3 CoWの観測 — INFO persistence

CoWは予測が難しいので指標で見ます。`INFO persistence`と`INFO stats`で確認するフィールドです。

| フィールド | 意味 |
|---|---|
| `rdb_last_cow_size` | 直近のRDB保存が使ったCoWバイト数 |
| `aof_last_cow_size` | 直近のAOF書き直しが使ったCoWバイト数 |
| `current_cow_size`・`current_cow_peak` | 実行中の保存の現在CoWと最大CoW |
| `current_cow_size_age`・`current_fork_perc` | 現在のCoW計測の経過秒と進捗率 |
| `latest_fork_usec`（`INFO stats`） | 直近のforkにかかった時間（マイクロ秒） |
| `rdb_last_bgsave_status`・`aof_last_bgrewrite_status` | `ok`/`err`。`stop-writes-on-bgsave-error yes`（既定）ならRDB保存失敗時に書き込みまで拒否される |

`current_cow_peak`がノードの空きメモリに近づいたらアラートを出し、`rdb_last_bgsave_status:err`はすぐエスカレーションします。アラートは[SLOとアラート実務設計](/ja/posts/slo-alerting-burn-rate-alertmanager-design/)のバジェットアラートと並べておくのがよいです。

### 4.4 maxmemory・レプリケーションバックログ・出力バッファの算出

- **メモリ上限**: `上限 ≥ maxmemory + CoWピーク + レプリケーションバックログ + クライアント出力バッファ + 断片化（1.2〜1.5）`。コンテナならこの合計がcgroup上限に収まる必要があります。`maxmemory`超過時の挙動（既定`noeviction`、キャッシュなら`allkeys-lru`など）は用途別に決めます。
- **レプリケーションバックログ**: `repl-backlog-size`の既定は`1mb`で小さいです。**毎秒の書き込みバイト数 × 想定最大切断時間 × 余裕2倍**で取ります。例えば10MB/sで書き、レプリカが最大60秒切れ得るとすると600MB、余裕を見て1GBです。バックログが足りないと切れたレプリカは全体同期に戻り、そのとき再び`fork()`とCoWが起きます。レプリカが1台もなければ`repl-backlog-ttl`（既定3600秒）後にバックログを解放します。
- **レプリカ出力バッファ**: `client-output-buffer-limit replica 256mb 64mb 60`が既定です。64MBを60秒超でソフト上限、256MB超で即座に切断します。切れるとまた全体同期なので、遅いレプリカがあると全体同期が無限に繰り返され得ます。通常クライアントは`normal 0 0 0`で無制限なので、大きな`HGETALL`の結果を受けるクライアントがバッファを膨らませるなら、`maxmemory-clients`（既定0、例: `5%`や`1g`）で追い出しをかけます。
- **ディスクレスレプリケーション**: 既定は`repl-diskless-sync yes`、`repl-diskless-load`は既定`disabled`です。Redis 8.6はディスクレスレプリケーションでRDB圧縮を無効にし（`#14575`）、読み込み前に必ずデータセットを空にする`repl-diskless-load flushdb`を追加しました。`swapdb`モードは読み込み中も接続中クライアントに旧データを見せ続けるので、メモリ上に両方が存在し得て余裕がより必要です。

### 4.5 Valkey 9.2 forkless save・full sync

Valkey 9.2は`fork()`を呼ばずにプロセス内（バックグラウンドスレッド）でスナップショットを取り、RDB保存とレプリカへの全体同期を行います。CoWでメモリが最大2倍に増える代わりに、**書き込みが一瞬待ち、遅延が少し上がる**トレードオフを取りました。既定は無効です。

- `forkless-infrastructure-enabled yes` — 起動時のみ設定可能。キーごとに4バイトのメタデータを余分に使う。
- `forkless-policy prefer-forkless` — `require-fork`（既定）から実行時に変更可能。インフラフラグが有効なときだけ選べる。
- **フォールバック条件**: forklessに対応しないモジュールが1つでも読み込まれていれば（`forkless_fallbacks_module`）、ノードが原子的スロット移行でスロットを受け取っている間（`forkless_fallbacks_slot_import`）、レプリカが9.2未満・`repl-diskless-load swapdb`を使うディスクレス同期・モジュール非対応のレプリカ（`forkless_fallbacks_missing_inband_repl`）、`repl-compression`が有効（`forkless_fallbacks_compression`）、関数だけのRDB要求（`forkless_fallbacks_exclude_data`）の場合は`fork()`に戻る。
- **キャンセル**: `FLUSHDB`はforkless保存をキャンセルする（ディスクレス全体同期中は空にしたDBがキーの半分を超えるときだけ）。スロット移行の受信開始もforkless全体同期をキャンセルする。
- **クライアントへの影響**: 書き込みが一瞬待つことがあり、キーが大きいほど確率と待ち時間が増える。512バイト以下の文字列値は通常影響を受けず、読み取りは内部でデータを変える`PFCOUNT`のようなコマンドを除き待たない。そのため**大きなキーに頻繁に書き込むワークロードが最も不利**で、大きなコレクションを分割することがforklessの前提に近い。
- **依然としてforkを使うもの**: AOF書き直しと原子的スロット移行。
- **観測**: `INFO persistence`の`rdb_current_bgsave_type`（`fork`/`forkless`/`none`）、`rdb_last_bgsave_type`、`forkless_estimated_seconds_remaining`（-1なら進行なし）、`INFO debug`の`forkless_fallbacks_*`カウンター。サーバーログに各保存・全体同期の方式とフォールバック理由が出る。

```mermaid
flowchart TB
  S["BGSAVE · AOF書き直し<br/>全体同期"] --> D{"forklessが使えるか？<br/>Valkey 9.2 prefer-forkless"}
  D -->|"はい"| FL["プロセス内<br/>スナップショット<br/>書き込みは一時待機<br/>CoWなし"]
  D -->|"いいえ · フォールバック"| FK["fork() + CoW<br/>メモリ最大2倍"]
  FK --> M{"空きRAMと<br/>overcommit_memory=1？"}
  M -->|"不足"| E["fork失敗 · 保存失敗<br/>stop-writes-on-bgsave-error"]
  M -->|"十分"| O["current_cow_peakを監視"]
  FL --> O
```

### 4.6 Hot Key・Big Keyの検出と緩和

**検出ツール**

- `redis-cli --hotkeys`: LFUポリシー（`allkeys-lfu`・`volatile-lfu`）でのみ動き、それ以外ではエラーになります。`redis-cli --bigkeys`は`SCAN`で型ごとの最大キーを、`--memkeys`はキーごとのメモリを示します。
- `MEMORY USAGE <key> SAMPLES 5`、`OBJECT ENCODING <key>`、`SLOWLOG GET`、`LATENCY LATEST`で個別のキーと遅延を見ます。
- Redis 8.6の`HOTKEYS`: `HOTKEYS START METRICS 2 CPU NET COUNT 10 DURATION 60 SAMPLE 10`で追跡を始め、`HOTKEYS GET`で結果を、`HOTKEYS STOP`・`HOTKEYS RESET`でセッションを片付けます（同時に1セッションのみ）。Valkey 9.2は`hotkeys-top-k`を有効にすると`HOTKEYS GET`/`HOTKEYS RESET`で参照できます。
- スロット単位では`CLUSTER SLOT-STATS ORDERBY CPU DESC LIMIT 10`（Redis 8.6で`cluster-slot-stats-enabled "cpu net"`を有効にするとCPU・ネットワークを含む）。

**緩和**

- **ホットキーの分散**: カウンターを`hot:{0}`〜`hot:{9}`のように複数スロットへ分けて合算します。1つのハッシュタグにまとめると分散が消えるので注意します。
- **ローカルL1キャッシュ**: 読み取りに偏ったキーは[Redisキャッシュ実務設計](/ja/posts/redis-cache-design/)のCaffeine L1 + Pub/Sub無効化のようにアプリのメモリで吸収します。
- **レプリカ読み取りの分散**: 5.5の`ReadFrom.REPLICA_PREFERRED`で読み取りをレプリカへ回します。最新性が重要なら`MASTER`にします。
- **大きなキーは分割し、丸ごと読まない**: `HGETALL`・`SMEMBERS`・`LRANGE 0 -1`の代わりに`HSCAN`や範囲読み取りを使い、削除は`UNLINK`（非同期解放）と`lazyfree-lazy-user-del yes`で行います。ハッシュフィールド単位の期限（`HEXPIRE`、7.4+）を使えば巨大なハッシュ1つが丸ごと期限切れになる瞬間を避けられます。
- **出力バッファの保護**: 大きな結果を受けるクライアントは`maxmemory-clients`で上限を設けます。

## 5. Spring Boot 4.2・Lettuce 7.8の実務設定

### 5.1 バージョン基準

2026年12月時点の最新はSpring Boot `4.2.1`（2026-12-18）、Spring Data Redis `4.2.1`（2026-12-18）で、既定クライアントのLettuceは`7.8.0.RELEASE`、Jedisは`8.0.2`です（Spring Boot `4.2.0`は2026-11-20、Spring Framework 7.1・Spring Data 2026.1.0ベース）。`4.2.1`はClusterで`RENAME`がスロットをまたぐとTTLが消える問題（`#3476`・`#3481`・`#3483`）と`MIGRATE`のオプションが無視される`#3467`を修正したので、このバージョン以上を使います。`4.2.0`の変更も1つ覚えておきましょう。以前は`spring.data.redis.masterreplica.nodes`を使うと`spring.data.redis.database`が黙って無視されDB 0だけを使っていましたが、設定したDBが反映されるようになりました。Clusterは引き続きDB 0のみです。

### 5.2 application.ymlの例

```yaml
spring:
  data:
    redis:
      cluster:
        nodes: redis-0.redis:6379,redis-1.redis:6379,redis-2.redis:6379
      timeout: 2s
      connect-timeout: 2s
      client-name: order-api
      lettuce:
        read-from: replica-preferred
        shutdown-timeout: 200ms
        cluster:
          refresh:
            period: 30s
            dynamic-refresh-sources: true
        pool:
          enabled: true
          max-active: 16
          max-idle: 16
          min-idle: 4
```

`pool`はcommons-pool2がクラスパスにあるときだけ動き、有効にしなければLettuceが1本の接続を共有（多重化）します。プールの既定値は`max-active 8`・`max-idle 8`・`max-wait -1`です。Lettuce自体はスレッドセーフに接続を共有するので、ブロッキングコマンド（`BLPOP`など）やPub/Sub接続が混ざるときだけプールを分けるのがよいです。`timeout`はコマンドタイムアウト、`connect-timeout`はTCP接続タイムアウトです。階層ごとのタイムアウト予算は[タイムアウトとコネクションプール実務設計](/ja/posts/timeout-and-connection-pool-design/)と合わせます。

### 5.3 トポロジー更新 — Lettuce 7で変わった既定値

Clusterクライアントはスロット対応が古くなると`MOVED`を受け、対応を更新するまで毎リクエストがリダイレクトをたどります。Lettuceの`ClusterTopologyRefreshOptions`には二種類の更新があります。

- **定期更新（periodic）**: 既定は無効（`DEFAULT_PERIODIC_REFRESH_ENABLED = false`）。有効にしたときの既定周期は60秒で、`spring.data.redis.lettuce.cluster.refresh.period`で決めます。
- **適応更新（adaptive）**: `MOVED_REDIRECT`・`ASK_REDIRECT`・`PERSISTENT_RECONNECTS`・`UNCOVERED_SLOT`の4つのトリガーに反応します。**Lettuce 7.0から全トリガーが既定で有効**で、レート制限の窓（`adaptiveRefreshTriggersTimeout`）の既定値は5秒です。Lettuce 6.x時代のドキュメントにある「既定で無効」と`enableAllAdaptiveRefreshTriggers()`はもう当てはまりません（このメソッドは7.0で非推奨、呼んでも効果なし）。

Spring Boot 4.2.1の自動設定が公開するのは`spring.data.redis.lettuce.cluster.refresh.period`と`dynamic-refresh-sources`（既定`true`）の2つだけです。古いBootのドキュメントや例にある`...cluster.refresh.adaptive`プロパティは4.2.1の`DataRedisProperties`にはありません。レート制限の窓やトリガーを変えるには`LettuceClientOptionsBuilderCustomizer`で`ClusterTopologyRefreshOptions`を直接設定します。`ClusterClientOptions`の既定値は`maxRedirects 5`、`validateClusterNodeMembership false`、`dynamicRefreshSources true`です。

```java
@Configuration
class RedisClusterClientConfig {

  @Bean
  LettuceClientOptionsBuilderCustomizer clusterClientOptions() {
    return builder -> {
      if (builder instanceof ClusterClientOptions.Builder cluster) {
        cluster.topologyRefreshOptions(ClusterTopologyRefreshOptions.builder()
                .enablePeriodicRefresh(Duration.ofSeconds(30))
                .adaptiveRefreshTriggersTimeout(Duration.ofSeconds(15))
                .dynamicRefreshSources(true)
                .build())
            .maxRedirects(5);
      }
      builder.socketOptions(SocketOptions.builder()
              .connectTimeout(Duration.ofSeconds(2))
              .keepAlive(KeepAliveOptions.builder()
                  .enable()
                  .idle(Duration.ofSeconds(30))
                  .interval(Duration.ofSeconds(10))
                  .count(3)
                  .build())
              .tcpUserTimeout(TcpUserTimeoutOptions.builder()
                  .enable()
                  .tcpUserTimeout(Duration.ofSeconds(30))
                  .build())
              .build())
          .timeoutOptions(TimeoutOptions.enabled(Duration.ofSeconds(5)));
    };
  }
}
```

### 5.4 SocketOptionsとタイムアウト — Bootの自動設定を上書きする罠

Lettuce `SocketOptions`の既定値は`connectTimeout 10秒`、TCP keepalive有効（idle 13秒・interval 13秒・count 3）、`tcpUserTimeout`無効（既定の継続時間はidle + interval × count = 52秒）、`tcpNoDelay true`です。`tcpUserTimeout`は、相手が死んでACKを返さないときカーネルが接続を切るまでの時間です。NATやロードバランサーの背後ではkeepaliveだけではアイドル接続が先に切られることがあるので、併せて有効にします。

罠はBootの`connect-timeout`の扱いです。Bootは`spring.data.redis.connect-timeout`があると`SocketOptions.builder().connectTimeout(...).build()`で**SocketOptionsを丸ごと差し替えます**。なので`connect-timeout`プロパティだけではkeepalive既定（true）と`tcpUserTimeout`無効がそのまま残り、逆にカスタマイザーで`SocketOptions`を作り直すなら`connectTimeout`も必ず含める必要があります。カスタマイザーはBootの設定のあとに実行されるので、最後に設定した値が勝ちます。コマンドタイムアウトは`spring.data.redis.timeout`が`commandTimeout`に入り（指定しなければLettuce既定60秒）、Bootは常に`TimeoutOptions.enabled()`を有効にします。`shutdown-timeout`の既定は100msです。

| 層 | Boot/Lettuce設定 | 既定値 | 実務の推奨 |
|---|---|---|---|
| TCP接続 | `spring.data.redis.connect-timeout` | 10秒 | 1〜3秒。LBやノード障害時に速く別経路へ |
| TCP keepalive | `SocketOptions.keepAlive` | 有効（13s/13s/3） | 維持。LBのidle timeoutより短く |
| TCP user timeout | `SocketOptions.tcpUserTimeout` | 無効 | 有効にして20〜30秒。死んだ接続をカーネルが整理 |
| コマンドタイムアウト | `spring.data.redis.timeout` | Lettuce 60秒 | 1〜2秒。上位のHTTPタイムアウトより短く |
| トポロジー更新 | `lettuce.cluster.refresh.period` | 無効 | 30秒周期 + adaptiveの既定値を維持 |
| 終了待ち | `lettuce.shutdown-timeout` | 100ms | 100〜500ms |

### 5.5 ReadFrom.REPLICA_PREFERREDと鮮度

`spring.data.redis.lettuce.read-from: replica-preferred`にすると、読み取りをまずレプリカで処理し、レプリカがなければマスターへ上がります（Bootが値を`REPLICA_PREFERRED`に正規化します）。`replica`はレプリカのみ、`any-replica`は任意のレプリカのみ、`master-preferred`はまずマスターで、マスターが使えないときだけレプリカへ、`nearest`はトポロジー探索時に測った遅延が最も低いノードを使います。書き込みコマンドは設定に関係なくマスターへ行きます。

代償は鮮度です。Lettuceはレプリカの遅延を検査しないので、マスターに書いた直後にレプリカから読むと古い値が見えます。読み取りの直後に書き込みが続く流れ、ロックやカウンターのように最新値が要る流れ、`@Transactional`内の読み取りは`MASTER`にするか、レプリカ読み取りと分けます。ノードが複数AZにまたがり読み取り比率が高いときに、読み取り遅延とマスター負荷を下げる用途が適切です。

### 5.6 接続ウォームアップと準備状態の確認

LettuceのClusterClientは最初のコマンドが来るまでトポロジーを全部は読み込みません。デプロイ直後の最初のトラフィックがトポロジー探索と接続確立を背負うとp99が跳ねます。起動直後に`RedisClusterConnection`でノード一覧を読み込んでトポロジーを埋め、各マスターに`PING`を送っておくのがよいです。

```java
@Component
class RedisClusterWarmup implements ApplicationRunner {

  private final RedisConnectionFactory connectionFactory;

  RedisClusterWarmup(RedisConnectionFactory connectionFactory) {
    this.connectionFactory = connectionFactory;
  }

  @Override
  public void run(ApplicationArguments args) {
    RedisClusterConnection cluster = connectionFactory.getClusterConnection();
    try (cluster) {
      for (RedisClusterNode node : cluster.clusterGetNodes()) {
        if (node.isMaster()) {
          cluster.ping(node);
        }
      }
    }
  }
}
```

準備状態（readiness）はActuatorの`RedisHealthIndicator`がノードに`INFO`を送って確認します。`cluster_state:fail`や過半数喪失ならヘルスが下がり、Kubernetesがトラフィックを外してくれるのを期待できます。ただし全ノードではなく自分がつながったノード1台しか見ないので、クラスター状態は`CLUSTER INFO`の指標と合わせて見ます。

### 5.7 よくあるクライアントの罠

- **`CROSSSLOT`**: Spring Data Redisの複数キー演算、`@Cacheable`の複数キー、`RedisTemplate.execute`のパイプラインがスロットをまたぐと失敗します。タグを合わせるか、演算をキーごとに分けます。
- **`RENAME`・`COPY`のスロット移動**: 4.2.1でスロットをまたぐ`RENAME`のTTL保持が直りました。古いバージョンならスロットをまたぐ名前変更を避けます。
- **`RedisClusterConnection`でノードを直接指定**: 書き込みは自動でマスターへ向きますが、特定の`RedisClusterNode`を呼ぶとルーティングを自分で扱うことになります。
- **`database`設定**: Clusterで`spring.data.redis.database`を0以外にしてはいけません（`SELECT`不可）。
- **トポロジー更新の殺到**: 適応更新はトリガーごとにトポロジーを取り直すので、`adaptiveRefreshTriggersTimeout`を下げすぎるとクラスターが揺れたとき全クライアントが一斉に`CLUSTER SHARDS`を叩きます。

## 6. 障害対応とチェックリスト

### 6.1 よくある障害と対応

| 症状 | よくある原因 | 対応 |
|---|---|---|
| `CROSSSLOT`エラー | 複数キー・Lua・トランザクションのキーが別スロット | Hash Tagを適用、コマンドを分割、`CLUSTER KEYSLOT`で確認 |
| `MOVED`が続く | トポロジー対応が古い、適応・定期更新が無効 | `spring.data.redis.lettuce.cluster.refresh.period`を設定、カスタマイザーを確認 |
| リシャード中の`TRYAGAIN` | 複数キーコマンドが移行中スロットに当たる | 短いバックオフでリトライ、原子的移行（`CLUSTER MIGRATION`・`CLUSTER MIGRATESLOTS`）を検討 |
| `CLUSTERDOWN` | スロット未割り当て、マスターの過半数喪失、`cluster_state:fail` | `CLUSTER INFO`・`CLUSTER NODES`を確認、レプリカ昇格の有無、`cluster-require-full-coverage`を検討 |
| BGSAVE後にサーバーがOOMKilled | CoWをメモリ上限から除いて算出 | 上限 ≥ データ + CoWピーク、`vm.overcommit_memory=1`、THP `never` |
| `fork: Cannot allocate memory` | `overcommit_memory=0`、空きメモリ不足 | `vm.overcommit_memory=1`、`maxmemory`を下げる |
| レプリカが切れて全体同期を繰り返す | `client-output-buffer-limit`超過、バックログ不足、大きなキー | バッファ・`repl-backlog-size`を上げる、大きなキーを分割 |
| 再起動したノードが空データでマスター復帰 | 永続ボリューム・AOF未設定、復旧手順の不足 | PV・`appendonly yes`、空ノードを隔離して復旧、`cluster-replica-no-failover if-empty` |

### 6.2 実務チェックリスト12項目

- [ ] データサイズと書き込み処理量が1ノードに収まるか計算し、SentinelとClusterのどちらをなぜ選ぶか文書化した。
- [ ] Sentinelを使うなら12月のセキュリティパッチ（Sentinel helloの設定インジェクション）を最優先で適用した。
- [ ] マスター3台以上（本番は3+3）、両方のポート（データ・バス）をノード間に開け、NAT環境でないことを確認した。
- [ ] クラスターバスを専用網に隔離し、`tls-cluster`または`cluster-bus-port-protected-mode yes`（Redis 8.6.7+）を検討した。
- [ ] 複数キー・LuaのHash Tagを決め、タグがホットスロットにならないカーディナリティを確保した。
- [ ] `cluster-node-timeout`をアプリのp99.9遅延とGC停止時間より大きく取った。
- [ ] `cluster-require-full-coverage`・`min-replicas-to-write`・`cluster-replica-validity-factor`のトレードオフを決め、強い一貫性はストアの制約で補った。
- [ ] `vm.overcommit_memory=1`、THP `never`、swap無効（または低いswappiness）、ファイルディスクリプタ・`somaxconn`を設定した。
- [ ] メモリ上限を`maxmemory` + CoWピーク + バックログ・バッファ・断片化で算出し、`current_cow_peak`・`rdb_last_cow_size`・`rdb_last_bgsave_status`を監視する。
- [ ] `repl-backlog-size`を書き込み量 × 最大切断時間で取り、`client-output-buffer-limit`・`maxmemory-clients`を調整した。
- [ ] 大きなキーを分割し`UNLINK`・`HSCAN`・`HEXPIRE`を適用し、slot statsや`HOTKEYS`でホットキーを定期的に点検する。
- [ ] Spring Boot 4.2.1+でトポロジー更新・`SocketOptions`（keepalive・tcpUserTimeout）・タイムアウトを明示し、起動ウォームアップと空データノードの遮断手順がある。

### 6.3 関連記事

- [Redisキャッシュ実務設計：Cache-Aside整合性とスタンピード、SpringDataRedis4の罠](/ja/posts/redis-cache-design/)
- [分散ロックの実務設計 — Redis SET NX、Redisson Watchdog、Fencing Tokenまで](/ja/posts/distributed-lock-design/)
- [タイムアウトとコネクションプール実務設計：連鎖障害を防ぐ階層設計とHikariCPサイジング](/ja/posts/timeout-and-connection-pool-design/)
- [APIレート制限の実務設計 — Token Bucket・Sliding Window・GCRAとRedis Lua](/ja/posts/api-rate-limiting-design/)
- [KubernetesのProbeとリソース制限の実務設計：Liveness・Readiness・StartupからCPUスロットリング・OOMKilled・SpringBoot4まで](/ja/posts/k8s-probes-and-resources-design/)
- [SLOとアラート実務設計 — Error Budget、Multi-Burn-Rate、Prometheus 3.17、Alertmanager](/ja/posts/slo-alerting-burn-rate-alertmanager-design/)

---

Cluster運用の核心は「Redisを複数台立てること」ではなく、**スロットとレプリケーションとメモリがどこで壊れるかを知り、その地点に設定とアラートを前もって置くこと**です。Hash Tagで複数キーを1スロットに集め、`cluster-node-timeout`と`min-replicas-to-write`の限界を理解し、CoWをメモリ予算に入れ、Lettuce 7の既定値と`SocketOptions`を明示しておけば、Clusterは障害ではなく拡張の道具になります。
