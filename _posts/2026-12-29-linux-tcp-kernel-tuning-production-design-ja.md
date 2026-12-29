---
layout: post
title: "Linux TCPとカーネルネットワーク最適化：somaxconn・TIME_WAIT・BBR・conntrack・K8s sysctlまで"
summary: "Linux 7.4とKubernetes 1.38を基準に、SYN・Acceptキューとsomaxconn、TIME_WAIT・CLOSE_WAIT、BBRv1、nf_conntrack、安全・危険なsysctl、DefaultPodSysctlsまで実務チューニングを解説します。"
image: /img/og/linux-tcp-kernel-tuning-production-design-ja.png
image_alt: "Linux TCPとカーネルネットワーク最適化：somaxconn・TIME_WAIT・BBR・conntrack・K8s sysctlまで"
category: 開発
lang: ja
ref: linux-tcp-kernel-tuning-production-design
permalink: /ja/posts/linux-tcp-kernel-tuning-production-design/
---

<dl class="facts">
  <div><dt>Linux</dt><dd class="long">7.4</dd></div>
  <div><dt>somaxconn</dt><dd class="long">4096</dd></div>
  <div><dt>conntrack 上限</dt><dd class="long">1,048,576</dd></div>
  <div><dt>チェックリスト</dt><dd class="long">12<small>項目</small></dd></div>
</dl>

「ネットワークが遅い」という障害チケットの半分は、カーネルパラメータをひとつ上げ下げすれば終わる話ではありません。現場で実際に出会う原因は大きく四つに分かれます。**接続を受け付ける二つのキュー**（SYNキューとAcceptキュー）、**閉じる側の状態と一時ポート**（`TIME_WAIT`・`CLOSE_WAIT`）、**ファイアウォールの接続追跡テーブル**（`nf_conntrack`）、そして**その値をコンテナに入れる方法**（Kubernetes sysctl）です。四つは互いに絡んでいて、`somaxconn`だけを上げてもアプリの`listen()` backlogが足を引っ張り、`TIME_WAIT`を減らそうと`tcp_fin_timeout`を触っても何も起きず、BBRを有効にしてもBBRv3にはなりません。

基準は**Linuxメインライン7.4**（2026-12-20）、安定版7.3.11（2026-12-23）、長期サポート6.18.71（2026-12-23）、そして**Kubernetes v1.38.0**（2026-12-16）です。この記事はカーネルドキュメント（`ip-sysctl`・`nf_conntrack-sysctl`）とカーネル・Kubernetes・クライアントのソース、公式ドキュメントを突き合わせ、次の六つを実務の順に整理します。

1. 接続を受け付ける二つのキュー — SYNキュー、Acceptキュー、`somaxconn`とアプリのbacklog
2. `TIME_WAIT`と`CLOSE_WAIT`、`tcp_tw_reuse`、一時ポートの枯渇
3. 輻輳制御 — CUBICとBBR、そしてBBRv3の現在地
4. ソケットバッファ — BDPでの計算と、過剰なバッファの罠
5. `nf_conntrack`の枯渇とkube-proxy・DNS・eBPF
6. Kubernetesのsafe・unsafe sysctl — `somaxconn`がまだunsafeな理由と1.38の`DefaultPodSysctls`

## 1. 接続を受け付ける二つのキュー — SYNキュー、Acceptキュー、`somaxconn`

### 1.1 3ウェイハンドシェイクが通る二つのキュー

TCPサーバーが接続を受け付けるとき、カーネルは二つのキューを使います。クライアントのSYNが届くと、カーネルは**SYNキュー**（request queue）に`SYN_RECV`状態のリクエストソケットを作り、SYN-ACKを返します。クライアントのACKが戻ると、そのソケットは**Acceptキュー**（incoming queue、完了した接続のキュー）に移り、アプリケーションが`accept()`を呼ぶまで待ちます。

SYNキューの上限は`net.ipv4.tcp_max_syn_backlog`で、カーネルドキュメントはこれを**リスナーごとの上限**（per-listener）と明記しています。最小は128でマシンのメモリに比例して増え、`SYN_RECV`リクエストソケット一つがおよそ**304バイト**を使います。SYNキューが満杯になると、`tcp_syncookies`（既定**1**）が有効なら、カーネルはリクエストソケットを保存せず、SYN-ACKにクッキーを載せるフォールバックに切り替えます。ただしドキュメントは、syncookiesを「正当な接続バーストに耐えるために使う機能ではない」と釘を刺しています。TCP拡張を使えなくなり、一部のサービス（SMTPリレーなど）がかえって悪化しうるからです。

Acceptキューの実効上限は、**アプリケーションが`listen()`に渡したbacklogと`net.core.somaxconn`の小さいほう**です。`listen(2)`のmanページは「backlogが`somaxconn`より大きければ黙ってその値に切り詰められる」と書いています。`somaxconn`の既定値は**Linux 5.4から4096**、それ以前は128でした。

```mermaid
flowchart TB
  A["クライアントのSYNが到着"] --> B{"SYNキューに空き?"}
  B -->|"あり"| C["SYN_RECVを登録<br/>約304バイト"]
  B -->|"満杯"| D["tcp_syncookies=1なら<br/>SYN-ACKにクッキー"]
  C --> E["SYN-ACKを送信"]
  D --> E
  E --> F["クライアントのACKが到着"]
  F --> G{"Acceptキューに空き?<br/>min(アプリbacklog, somaxconn)"}
  G -->|"あり"| H["ESTABLISHEDへ移動<br/>accept()待ち"]
  G -->|"満杯"| I{"tcp_abort_on_overflow"}
  I -->|"0 (既定)"| J["ACKを破棄 · クライアント再送<br/>ListenOverflows増加"]
  I -->|"1"| K["RSTで即座に拒否<br/>ListenDrops増加"]
  H --> L["アプリがaccept()"]
  L --> M["recv · sendを処理"]
```

| | SYNキュー (request queue) | Acceptキュー (incoming queue) |
|---|---|---|
| 制御する値 | `net.ipv4.tcp_max_syn_backlog` | `min(listen backlog, net.core.somaxconn)` |
| 既定値 | メモリ比例、最小128、リスナーごと | `somaxconn` 4096 (Linux 5.4+)、以前は128 |
| ソケット状態 | `SYN_RECV` | `ESTABLISHED`、`accept()`待ち |
| メモリ | リクエストソケット約304バイト | ソケットバッファ |
| 満杯のとき | `tcp_syncookies=1`ならクッキーへ、0なら破棄 | 既定(`tcp_abort_on_overflow=0`)はACK破棄後に再送、1ならRST |
| 主に見るカウンタ | `TcpExtTCPReqQFullDrop`、`TcpExtSyncookiesSent` | `TcpExtListenOverflows`、`TcpExtListenDrops` |

### 1.2 カーネルの上限だけ上げても効かない理由 — アプリの`listen()` backlog

`somaxconn`を65535にしてもアプリが既定のままであれば、Acceptキューはアプリの値で止まります。逆にアプリのbacklogを大きくしても`somaxconn`が小さければ黙って切り詰められます。**小さいほうが採用されるので、両方を見る必要があります。** 主なサーバーとランタイムの既定値は次のとおりです。

| サーバー・ランタイム | backlog設定 | 既定値 |
|---|---|---|
| Nginx | `listen ... backlog=` | Linux 511 (その他は -1) |
| Tomcat 11 | `acceptCount` (`server.tomcat.accept-count`) | 100 |
| Spring Boot · Tomcat | `maxConnections` (`server.tomcat.max-connections`) | 8192 |
| Netty 4.x | `ChannelOption.SO_BACKLOG` | `NetUtil.SOMAXCONN` — `/proc/sys/net/core/somaxconn`を読む(5.4+で4096) |
| Java `ServerSocket` | コンストラクタの`backlog` | 50 (JDKが1未満を50にする) |
| Go `net.Listen` | 自動 | `/proc/sys/net/core/somaxconn`を読む(失敗時は`syscall.SOMAXCONN` 128) |

Nettyは「200」と言われがちですが、Linuxでは`NetUtil.SOMAXCONN`が`/proc/sys/net/core/somaxconn`を直接読んでその値を使います。カーネルの`somaxconn`を上げればNettyサーバーのbacklogも一緒に上がります。一方でTomcatは`acceptCount` 100がそのまま上限になりやすいので、高同時接続のサービスならSpring Bootの設定でも一緒に上げます。

```properties
# Spring Boot — Tomcat
server.tomcat.threads.max=200
server.tomcat.max-connections=16384
server.tomcat.accept-count=4096
```

```nginx
server {
    # ひとつのlistenのbacklogはカーネルのsomaxconnと合わせて効く
    listen 8080 backlog=8192;
}
```

```bash
# カーネル側（例：/etc/sysctl.d/90-network.conf）
net.core.somaxconn = 8192
net.ipv4.tcp_max_syn_backlog = 8192
```

Acceptキューに空きがあっても、`accept()`が追いつかなければキューはすぐ埋まります。`max-connections`だけを上げてスレッドやイベントループが遅いと、積まれる速さが捌く速さを上回ります。接続の収容量は、結局`accept()`の処理量とキューがひと組です。

### 1.3 診断 — `ss -lnt`の`Recv-Q`/`Send-Q`と`nstat`

`ss -lnt`で、LISTEN状態の**`Recv-Q`はAcceptキューに積まれ、まだ`accept()`されていない接続数、`Send-Q`はそのソケットに効いている最大backlog**です。`Recv-Q`が一瞬`Send-Q`に届くのは正常なバーストかもしれませんが、近くに留まり続けるならAcceptキューのオーバーフローを疑います。

```bash
# リスナーごとのキュー状態 — Recv-Q(待機接続) / Send-Q(最大backlog)
ss -lnt sport = :8080
ss -lnt | head

# AcceptキューのオーバーフローとSYNキューのオーバーフロー
nstat -az | grep -E 'ListenOverflows|ListenDrops|TCPReqQFull|Syncookies'

# 関連するカーネル値
sysctl net.core.somaxconn net.ipv4.tcp_max_syn_backlog \
       net.ipv4.tcp_syncookies net.ipv4.tcp_abort_on_overflow
```

`tcp_abort_on_overflow`の既定値は`0`(false)です。カーネルドキュメントは「バーストによるオーバーフローならこの状態で回復する」とし、「デーモンをこれ以上速くチューニングできないと確信したときだけ有効にせよ、クライアントに害を及ぼす」と警告します。`1`にすると、キューが満杯になった瞬間にRSTが飛び、クライアントは再試行なしで失敗します。障害対応中の応急処置として入れるのは避けましょう。

## 2. `TIME_WAIT`と`CLOSE_WAIT`、一時ポートの枯渇

### 2.1 `TIME_WAIT`は正常 — 2MSL 60秒で固定

接続を**先に閉じた側（active closer）**は、最後のACKを送ったあと**2MSL**のあいだ`TIME_WAIT`に留まります。Linuxでは`TCP_TIMEWAIT_LEN`が**60秒**に固定されているので、`TIME_WAIT`は常に先に閉じた側に60秒残ります。最後のACKが失われて相手のFINが再送されたときにACKを送り直すため、また遅延した重複セグメントが新しい接続に混ざらないようにするための正常な動作です。

`net.ipv4.tcp_fin_timeout`（既定60秒）を`TIME_WAIT`を減らす値と誤解する例が多く見られますが、これは**アプリの参照が切れた孤立ソケットの`FIN_WAIT_2`タイムアウト**です。`TIME_WAIT`の長さは変えません。サーバーが`Connection: close`で応答したり、サーバー側からアイドル接続を先に切ったりすればそのサーバーポートに`TIME_WAIT`が積まれ、クライアント（や別サービスへのアウトバウンド接続）が先に切れば一時ポート範囲に`TIME_WAIT`が積まれます。

### 2.2 `CLOSE_WAIT`はソケットリークのバグ

先にFINを**受け取った側（passive closer）**は、カーネルがACKを返し、ソケットを`CLOSE_WAIT`に置きます。ここから`CLOSED`へ進むには**アプリケーションが`close()`を呼ぶ**必要があります。アプリが閉じなければソケットはそのまま残り、この状態は**sysctlでは絶対に解決できません。** `tcp_fin_timeout`は`FIN_WAIT_2`用で、`CLOSE_WAIT`には触りません。

原因はたいていコードです。HTTPクライアントのレスポンスボディやストリームを閉じていない、JDBCコネクションをプールに返していない、Nettyの`Channel`や`ByteBuf`を閉じていない、gRPCストリームをキャンセルしていない、といったものです。

```bash
# CLOSE_WAITのソケットと所有プロセス
ss -tanp state close-wait | head -20
ss -tanp state close-wait | wc -l

# TIME_WAITの数
ss -tan state time-wait | wc -l

# プロセスごとのソケット数が増えていないか
ls /proc/<pid>/fd | wc -l
```

`CLOSE_WAIT`はコネクションプールや正常終了の設計につながります。終了順序は[Graceful Shutdownの実務設計](/ja/posts/graceful-shutdown-design/)、プールのサイズとタイムアウトの予算は[タイムアウトとコネクションプールの設計](/ja/posts/timeout-and-connection-pool-design/)で詳しく扱っています。

```mermaid
flowchart TB
  A["先にFINを送る側<br/>active closer"] --> B["FIN_WAIT_1 → FIN_WAIT_2<br/>→ TIME_WAIT"]
  B --> C["2MSL = 60秒で固定<br/>TCP_TIMEWAIT_LEN"]
  C --> D["正常動作 · 再利用は<br/>tcp_tw_reuse(既定2)"]
  E["先にFINを受け取る側<br/>passive closer"] --> F["CLOSE_WAIT"]
  F --> G{"アプリがclose()を呼んだ?"}
  G -->|"はい"| H["LAST_ACK → CLOSED"]
  G -->|"いいえ"| I["ソケットリーク · FD枯渇<br/>sysctlでは解決不可"]
  I --> J["ss -tanp state close-wait<br/>コードでレスポンス · 資源を閉じる"]
```

### 2.3 `tcp_tw_reuse`と関連sysctlの本当の意味

| sysctl | 既定値 | 実際の意味 |
|---|---|---|
| `net.ipv4.tcp_tw_reuse` | **2** (loopbackのみ) | `0`無効、`1`全体、`2`loopbackのみ。タイムスタンプがあるアウトバウンド（active open）で`TIME_WAIT`ソケットを再利用。**サーバーのインバウンド接続には効かない** |
| `net.ipv4.tcp_tw_reuse_delay` | 1000 ms | `TIME_WAIT`再利用までの遅延。実際のしきい値は`[N, N+1]` msの範囲 |
| `net.ipv4.tcp_fin_timeout` | 60秒 | 孤立した`FIN_WAIT_2`のタイムアウト。`TIME_WAIT`の長さとは無関係 |
| `net.ipv4.tcp_tw_recycle` | **削除済み**（Linux 4.12） | NAT背後のクライアントのタイムスタンプ問題でカーネルから削除。4.12以上には存在しない |
| `net.ipv4.tcp_max_tw_buckets` | メモリ比例 | `TIME_WAIT`ソケット全体の上限。DoS対策なので下げない |
| `net.ipv4.ip_local_port_range` | `32768 60999`（28,232個） | アウトバウンドの一時ポート範囲 |

`tcp_tw_reuse`の既定が2である点は見落としやすいところです。loopbackの中でしか動かないので、**別ホストへ出るアウトバウンド接続が一時ポート枯渇で詰まっているクライアント**なら`1`に上げると効果があります。逆にインバウンドを受けるサーバーでは、`tcp_tw_reuse`を`1`にしてもサーバーの`TIME_WAIT`はそのまま残ります。`tcp_tw_recycle`は4.12で削除されたので、古いブログを見て設定しないでください。

### 2.4 一時ポートの枯渇 — `EADDRNOTAVAIL`

アウトバウンド接続は`ip_local_port_range`の一時ポートを使います。既定の範囲は`32768–60999`で**28,232個**、同じ宛先`IP:ポート`に対して`TIME_WAIT` 60秒を耐えながら作れる新規接続は`28,232 ÷ 60 ≈ 470 conn/s`程度です。これを超えると`connect()`が**`EADDRNOTAVAIL`**（`Cannot assign requested address`）で失敗します。

順番は次のように考えます。

1. **コネクションプール・HTTP keep-alive・HTTP/2マルチプレクシング**で新規接続そのものを減らします。たいていの答えはここにあります。
2. プールでも足りない場合にだけ`net.ipv4.ip_local_port_range`を広げます。例：`10240 65535`。`ip_unprivileged_port_start`（既定1024）以上である必要があり、`ip_local_reserved_ports`とも重ねません（どちらもsafe sysctlです）。
3. 本当にアウトバウンドのクライアントで、同じ宛先への接続が集中しているときに限り`net.ipv4.tcp_tw_reuse = 1`を検討します。

## 3. 輻輳制御 — CUBICとBBR、そしてBBRv3の現在地

### 3.1 まず事実確認 — BBRv3はまだメインラインにない

「BBRv3がメインラインに入った」という記事は今も見かけますが、2026-12-20時点で**Linuxメインライン7.4の`net/ipv4/tcp_bbr.c`は今もBBRv1**です。このファイルに`BBR_VERSION`はなく、`struct bbr`のフィールドと状態（`PROBE_BW`・`PROBE_RTT`）、`bbr_pacing_gain[]`、`bbr_cwnd_gain`はBBRv1のコードで、BBRv2/v3のロス・ECN反応用フィールド（`inflight_hi`、ECN alphaなど）やv3の定数は入っていません。

Googleのv3コードは`github.com/google/bbr`の`v3`ブランチとリリースタグにあります。確認したブランチは次のとおりです。

- `v3` — 最新コミット`90210de`、2025-03-18
- `bbr-v3-2026-09-16-01` — コミット`6748597`、2026-09-16、Linux 7.1-rc5ベースのリリースブランチ
- `bbr-v3-upstream-prep-2024-02-19-01` — 2024年のアップストリーム準備ブランチ、**未マージ**

IETF CCWGの`draft-ietf-ccwg-bbr-06`（2026-07、IETF 126で発表）はBBRv3を文書化しつつ「メインラインLinuxへ上げるパッチシリーズを準備中」と書いており、ステータスはExperimental文書です。まとめると、**ディストロのカーネルで`bbr`を有効にするとそれはBBRv1**で、BBRv3は別カーネルのビルド（`google/bbr`）やQUIC実装（ChromeのquicheのQUIC BBRv3、Meta MVFSTのbbr2系）で使うコードです。

| | CUBIC | BBRv1 | BBRv3 |
|---|---|---|---|
| 輻輳の判断 | パケットロス（cwnd減少） | モデルベース — 配信レートと最小RTTからBDPを推定 | モデルベース＋ロス・ECN反応 |
| 位置 | メインライン、大部分のディストロの既定 | メインライン（`tcp_bbr`、`CONFIG_TCP_CONG_BBR`） | out-of-tree（`google/bbr` v3） |
| キュー | バッファが深いとbufferbloat | BDPを境にinflightを制限 | 同じ思想にロス対応を強化 |
| ロスへの反応 | ロスを輻輳と見て減らす | ほとんど使わない | 限定的に反応 |

### 3.2 BBRv1を有効にする

```bash
# 1) ペーシング用のqdisc。カーネル内蔵の既定はpfifo_fast、ディストロは通常fq_codelに変えている
sysctl -w net.core.default_qdisc=fq

# 2) 新規接続の輻輳制御（モジュール: tcp_bbr）
sysctl -w net.ipv4.tcp_congestion_control=bbr

# 3) 確認
sysctl net.ipv4.tcp_available_congestion_control
sysctl net.ipv4.tcp_congestion_control
tc qdisc show dev eth0
ss -tin | grep -m1 -o 'bbr[^ ]*' | head
```

永続化は`/etc/sysctl.d/90-bbr.conf`に二行を書きます。

```ini
net.core.default_qdisc=fq
net.ipv4.tcp_congestion_control=bbr
```

カーネルドキュメントは`net.core.default_qdisc`の内蔵既定が`pfifo_fast`であると記し、設定なしでよく動く`fq_codel`や`fq`のようなqdiscを使うよう案内しています。BBRはペーシングレートで送信間隔を空けるので`fq`が推奨です。また、`tcp_congestion_control`は**新規接続にだけ**効きます。ドキュメントによればpassive（acceptされた）接続はリスナーソケットの輻輳制御を継承するので、すでに開いている接続は再接続するまでCUBICのままです。

### 3.3 BBRが有利な場面、CUBICが良い場面

- **BBRが有利**: RTTが大きい、またはロスがある経路（リージョン間、無線・モバイル）、バッファが深い区間でキュー遅延を下げたいとき。CUBICはロスするとcwndを大きく減らすので、浅いバッファやランダムロスでスループットが落ちます。
- **CUBICを維持してよい**: 同じデータセンター内の短いRTT・浅いバッファ、CUBICフローが大半を占める共有ボトルネック。BBRv1はロスをほとんど輻輳信号として使わないので、CUBICフローとキューを共有すると自分の取り分より多く取ることがあります。トラフィックが混ざる網では片方に寄せすぎず、トラフィックを分けてA/Bで検証します。
- BBRv1は最小RTTを測り直すため、**10秒ごとに200ms以上`PROBE_RTT`**へ入り、inflightを4パケットまで落とします。カーネルソースのコメントはこのコストをおよそ2%のスループット損失と見ています。レイテンシに敏感な短い接続が多いと、この動きが目立つことがあります。

`ss -ti`で`cwnd`・`rtt`・再送指標を見て前後を比べ、負荷テストツール（[負荷テストの実務設計](/ja/posts/load-testing-k6-gatling-design/)）で同じ条件のスループットとテールレイテンシを測るのが確実です。メトリクスの収集は[構造化ログとメトリクス設計](/ja/posts/structured-logging-and-metrics-design/)につながります。

### 3.4 ソケットバッファ — BDPで計算し、過剰なバッファに注意

バッファサイズは**BDP（Bandwidth-Delay Product）= 帯域 × RTT**が基準です。

- 1 Gbps × 50 ms = **6.25 MB**
- 10 Gbps × 20 ms = **25 MB**

一つのフローがBDP相当をinflightに保つには、片方向のバッファが最低1×BDP、ペーシングとバーストを考えて2×BDP程度が必要です。

| sysctl | 既定値 | 備考 |
|---|---|---|
| `net.ipv4.tcp_rmem` | `4096` / `131072` / **131072–32MB**（RAM比例） | 受信オートチューニングのmin・default・max |
| `net.ipv4.tcp_wmem` | `4096` / `16384` / **64KB–4MB**（RAM比例） | 送信オートチューニングのmin・default・max |
| `net.core.rmem_max`・`wmem_max` | **212992**（6.17まで）→ **4194304**（6.18+） | `SO_RCVBUF`・`SO_SNDBUF`の上限。コミット`a6d4f25888b8`（2025-08-19）が6.18で4 MiBに引き上げ |
| `net.core.rmem_default`・`wmem_default` | 212992 | 6.18でもそのまま |
| `net.ipv4.tcp_moderate_rcvbuf` | 1 | 受信バッファのオートチューニング。`SO_RCVBUF`を直接指定するとそのソケットは自動調整が切れる |
| `net.ipv4.tcp_notsent_lowat` | `UINT_MAX`（0xFFFFFFFF） | 未送信バイトの上限。遅延の抑制に |
| `net.ipv4.tcp_slow_start_after_idle` | 1 | アイドル後にcwndを再び絞る（RFC 2861） |

見落としやすい変化が`rmem_max`・`wmem_max`です。6.17までは既定が212992バイトで、`setsockopt(SO_RCVBUF)`で1MBを要求しても切り詰められていましたが、6.18から既定が4MiBになりました。一方で`tcp_rmem`・`tcp_wmem`のmaxはオートチューニングの上限で、`SO_RCVBUF`・`SO_SNDBUF`を直接指定するときは`rmem_max`・`wmem_max`が上限です。

バッファをむやみに大きくすると**bufferbloat**が起きます。キューが長くなり、スループットはそのままでレイテンシだけが跳ね上がります。オートチューニングは切らずに、`tcp_rmem[2]`・`tcp_wmem[2]`を2×BDP程度に合わせ、qdiscは`fq_codel`か`fq`を使います。確認は`ss -tim`（メモリ使用量）と`ss -tin`（rtt・cwnd）です。

## 4. `nf_conntrack`の枯渇とkube-proxy

### 4.1 conntrackが覚えているもの — 方向ごとに二行

netfilterの接続追跡は各接続をテーブルに記録し、カーネルドキュメントによれば**元の方向と応答方向の二回**保存します。既定設定でテーブルが満杯になると、平均ハッシュチェーン長が2になるという意味です。テーブルが満杯になるとカーネルは`nf_conntrack: table full, dropping packet`を記録してパケットを破棄し、その前に`early_drop`で古い項目を押し出そうとします。

- `net.netfilter.nf_conntrack_buckets`の既定値 = **全メモリ ÷ 16384**、最小1024・最大262144
- `net.netfilter.nf_conntrack_max`の既定値 = **`nf_conntrack_buckets`と同じ**（カーネルドキュメント）
- `nf_conntrack_expect_max`の既定値 = `nf_conntrack_buckets / 64`

| conntrack状態 | 既定タイムアウト |
|---|---|
| TCP `ESTABLISHED` | 432000秒（5日） |
| TCP `TIME_WAIT` | 120秒 |
| TCP `CLOSE_WAIT` | 60秒 |
| TCP `FIN_WAIT` | 120秒 |
| TCP `SYN_RECV` | 60秒 |
| UDP（未応答）/ UDP stream | 30秒 / 120秒 |
| ICMP / generic | 30秒 / 600秒 |

### 4.2 kube-proxyが計算する`nf_conntrack_max`

Kubernetesのkube-proxyは起動時に`conntrack`設定から`nf_conntrack_max`を計算して引き上げます。既定は`maxPerCore: 32768`、`min: 131072`です。

```mermaid
flowchart TB
  A["kube-proxyが起動"] --> B["ノードのonline CPU数<br/>sysfs基準"]
  B --> C["scaled = maxPerCore × CPU<br/>既定 32768 × CPU"]
  C --> D{"scaled > 1,048,576 ?"}
  D -->|"はい"| E["scaled = 1,048,576<br/>PR #137002 · v1.36"]
  D -->|"いいえ"| F["scaledのまま"]
  E --> G["max = max(min, scaled)<br/>minの既定は131072"]
  F --> G
  G --> H{"現在のnf_conntrack_maxより<br/>大きい?"}
  H -->|"はい"| I["nf_conntrack_maxを設定"]
  H -->|"いいえ"| J["そのまま"]
  I --> K{"hashsize < max / 4 ?"}
  K -->|"はい"| L["hashsize = max / 4"]
  K -->|"いいえ"| M["維持"]
  L --> N["適用完了"]
  M --> N
  J --> N
```

実務で重要な点が五つあります。

1. **上限1,048,576はv1.36から。** PR #137002（2026-03-17マージ）は、高コアのノード（512コアなら32768 × 512 = 16,777,216）でメモリが過剰に確保されるのを防ぐため、`maxPerCore × CPU`の計算値にだけ上限をかけました。このPRは**v1.36.0**のリリースノートに入っています。
2. **上限は自動計算値にだけ効く。** `min`を明示的に1,048,576より大きく指定すればそちらが勝ちます。ただし`maxPerCore: 0`なら一切触らず、`min`も無視します。
3. **ハッシュサイズの自動調整。** `hashsize`が`max / 4`より小さければ、kube-proxyは`hashsize`を`max / 4`に上げます。
4. **CPU数はsysfsのノードonline CPU基準。** `runtime.NumCPU()`はstatic CPUポリシーのcpusetに従って実際より少なく数えることがあるので、kube-proxyは`cpuset.NumCPU()`（sysfs）を使います。
5. **下げることはしない。** 現在の`nf_conntrack_max`がkube-proxyの望む値より大きければ、そのまま残します（v1.36.8の#142199回帰修正）。

タイムアウトも一緒に触ります。kube-proxyの既定はTCP `ESTABLISHED`が**24時間**、TCP `CLOSE_WAIT`が**1時間**です。`CLOSE_WAIT`をカーネル既定の60秒ではなく1時間にするのは、SNATされた接続で`CLOSE_WAIT`項目が先に期限切れになると、ローカルのFINが正しく変換されず相手に届かない問題（#32551）があるためです。

```yaml
apiVersion: kubeproxy.config.k8s.io/v1alpha1
kind: KubeProxyConfiguration
conntrack:
  maxPerCore: 32768
  min: 131072
  tcpEstablishedTimeout: 24h
  tcpCloseWaitTimeout: 1h
```

### 4.3 UDP DNSの圧迫とNodeLocal DNSCache

conntrackはTCPだけの問題ではありません。PodのDNSクエリ一つがUDP conntrack項目一つ（30秒、streamに見えれば120秒）を作るので、クエリの多いクラスターではCoreDNSへ向かうUDPトラフィックがテーブルを埋めます。NodeLocal DNSCacheはPodからローカルDNSキャッシュまでの区間に`NOTRACK`をかけてこの項目を作らず、DNSの負荷をノード内で吸収します。DNSクエリの経路・`ndots:5`・UDP conntrackレースは[Kubernetes DNSとCoreDNSの実務設計](/ja/posts/kubernetes-dns-coredns-nodelocal-design/)で詳しく扱いました。

### 4.4 eBPF（kube-proxy replacement）との違い

CiliumのようにeBPFでkube-proxyを置き換えると、ServiceのDNATと接続追跡を`cilium_ct_*`のようなBPFマップに記録し、Serviceトラフィックは`nf_conntrack`テーブルを通りません。ノードの`nf_conntrack`枯渇がServiceトラフィックのボトルネックにならなくなるのです。ただしホストのファイアウォールや他のnetfilterルールが残っていれば、そちらは依然としてconntrackを使います。Ciliumのデータパスとポリシー設計は[Kubernetes NetworkPolicyとCiliumの実務設計](/ja/posts/kubernetes-networkpolicy-cilium-ebpf-design/)に続きます。

### 4.5 監視 — node_exporterとコマンド

Prometheusのnode_exporterのconntrackコレクタは`node_nf_conntrack_entries`、`node_nf_conntrack_entries_limit`、状態別の`node_nf_conntrack_stat_found`、`_invalid`、`_ignore`、`_insert`、`_insert_failed`、`_drop`、`_early_drop`、`_search_restart`を出力します。

```bash
conntrack -C                       # 現在の項目数
conntrack -S                       # early_drop · insert_failed · drop などの統計
sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max \
       net.netfilter.nf_conntrack_buckets
dmesg -T | grep -i nf_conntrack    # table full のメッセージ
```

アラートは`entries / limit`が80%を超えたときや、`early_drop`・`insert_failed`が増えたときに設定するとよいでしょう。`search_restart`が高いままなら、ハッシュチェーンが長く検索が遅くなっているサインです。

## 5. Kubernetesのsafe・unsafe sysctl — `somaxconn`がまだunsafeな理由と1.38の`DefaultPodSysctls`

### 5.1 safeの基準と1.38までのsafe一覧

Kubernetesドキュメントの定義はこうです。**safe sysctl**は名前空間化（namespaced）されていて、一つのPodに設定しても他のPodに影響せず、ノードの健康を害さず、Podのリソース上限の外でCPUやメモリを得られないものでなければなりません。ほとんどのnamespaced sysctlはこの基準を満たしません。

| safe sysctl | 導入 | カーネル条件 |
|---|---|---|
| `kernel.shm_rmid_forced` | 最初から | — |
| `net.ipv4.ip_local_port_range` | 最初から | — |
| `net.ipv4.tcp_syncookies` | 最初から | 4.5以下はnamespacedでない |
| `net.ipv4.ping_group_range` | 1.18 | — |
| `net.ipv4.ip_unprivileged_port_start` | 1.22 | — |
| `net.ipv4.ip_local_reserved_ports` | 1.27 | 3.16+ |
| `net.ipv4.tcp_keepalive_time`・`_intvl`・`_probes` | 1.29 | 4.5+ |
| `net.ipv4.tcp_fin_timeout` | 1.29 | 4.6+ |
| `net.ipv4.tcp_rmem`・`tcp_wmem` | **1.32** | 4.15+ |
| `net.ipv4.tcp_slow_start_after_idle`・`tcp_notsent_lowat` | **1.37** | 4.15+ / 4.6+ |

例外が二つあります。`net.*` sysctlは**`hostNetwork: true`のPodでは許可されません**。また`tcp_syncookies`はカーネル4.5以下ではnamespacedではありません。この一覧の外はunsafeで既定は無効、ノードごとにkubeletの`--allowed-unsafe-sysctls='net.core.somaxconn'`のように許可する必要があります。許可されていないノードでは、そのPodはスケジュールされるものの起動に失敗します。ドキュメントはunsafe sysctlを使うノードにtaintを付け、tolerationで該当Podだけを寄せることを勧めています。名前空間を持たないノードレベルのsysctl（例：`net.netfilter.*`）は、特権DaemonSetやノードの起動設定で入れます。

### 5.2 なぜ`net.core.somaxconn`はまだunsafeなのか

`net.core.somaxconn`はnamespacedですが、まだsafe一覧にありません（Issue `kubernetes/kubernetes#134194`、2025-09-22作成、2026-09-17更新、**open**）。最初の懸念は「カーネルメモリ枯渇の通り道になりうる」でした。cgroup v2がすべてのカーネルメモリをPodのmemcgに計上するならsafeにできる、という議論が進みましたが、2026-09-15に共有された実験がその前提を崩しました。

- 環境：Ubuntu 24.04、Linux 6.8.0-53、Kubernetes 1.35.0、cgroup v2
- Podのメモリ上限512 MiB、そのPodのnetnsで`somaxconn`と`listen()` backlogを65535に設定
- 別ノードからTCP 256本を確立し、1接続あたり64 KiB（合計16 MiB）を送信
- `accept()`を遅らせた状態（待機256本、受信キューのデータ16 MiB）：コンテナの`memory.current` 8.49 MiB、`memory.stat`の`sock`は**0**
- その後`accept()`だけしてデータを読まない状態：`memory.current` 33.82 MiB、`sock`は**25 MiB**

データはすでにサーバーの受信キューにあったのに、**`accept()`を呼ぶまでPodのmemcgに計上されていませんでした。** アップストリームのLinux v7.2の仕組みも同じです。`sk_clone()`が新しいソケットの`sk_memcg`を`NULL`のままにし（「`sk->sk_memcg`は`accept()`時に埋められる」）、`__inet_accept()`が`mem_cgroup_sk_alloc()`と`__sk_charge()`でようやくソケットをmemcgに結び付けて既存のメモリ使用量を計上します。したがって2026-09-17時点では、**cgroup v2だけではsafeを正当化できない**という結論で、`somaxconn`は依然として`--allowed-unsafe-sysctls`が必要です。値をPodに入れたいなら、5.3の`DefaultPodSysctls`が現実的な回避策です。

### 5.3 Kubernetes 1.38の`DefaultPodSysctls`（Beta、既定で有効）

v1.38のドキュメントには**「Setting Sysctls for All Pods — Beta since Kubernetes v1.38; enabled by default」**の節が新しく入りました（KEP-5996、1.37でAlpha、1.38でBeta、フィーチャーゲート`DefaultPodSysctls`の既定は`true`）。ノード管理者がKubeletConfigurationの`defaultPodSysctls`マップに値を書くと、kubeletがすべてのPod（静的Podを含む）のサンドボックスを作るときにそのsysctlを適用します。

- 対象：`kernel.shm*`、`kernel.msg*`、`kernel.sem`、`kernel.domainname`、`fs.mqueue.*`、`net.*`、`user.*`など**namespaced sysctl全体** — safeもunsafeも区別しません。
- ノード管理者がkubeletに直接設定するので、**`allowedUnsafeSysctls`に入れる必要はありません。**
- Podの`spec.securityContext.sysctls`が**キー単位で優先**します。Podがあるキーを上書きすればそのキーだけが勝ち、残りの既定値はそのまま適用されます。
- ホストの名前空間を共有すると、その系統はスキップされます。`hostNetwork: true`なら`net.*`と`kernel.domainname`、`hostIPC: true`ならIPC系、`hostUsers: true`または未設定なら`user.*`が外れます。
- 変更は**新しく作るPodにだけ**適用されます。既存のPodは作り直さないと反映されません。
- 検証：namespacedでない、名前が不正、キーが重複、のいずれかがあればkubeletが起動しません。そのカーネルでnamespacedでない`net.*`を書くとサンドボックス作成が失敗（`FailedCreatePodSandBox`）し、Podは永遠に再試行します。

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
featureGates:
  DefaultPodSysctls: true
defaultPodSysctls:
  net.core.somaxconn: "8192"
  net.ipv4.tcp_rmem: "4096 131072 16777216"
  net.ipv4.tcp_wmem: "4096 65536 16777216"
  net.ipv4.tcp_slow_start_after_idle: "0"
```

この設定はノードの全Podに一括で効くので、ノードグループ全体を高性能ネットワーキング向けに使う場合に向いています。Podごとに違う値が必要ならPodの`securityContext.sysctls`で上書きします。Podスペックに`somaxconn`を直接書く必要があるなら、そのときは依然としてノードのkubeletに`--allowed-unsafe-sysctls=net.core.somaxconn`が必要です。

```mermaid
flowchart TB
  A["Podでsysctlを設定"] --> B{"namespacedなnet.*か<br/>hostNetworkではないか"}
  B -->|"いいえ"| C["ノードレベルの設定<br/>DaemonSet · 起動設定"]
  B -->|"はい"| D{"safe一覧にあるか"}
  D -->|"はい"| E["securityContext.sysctls<br/>そのまま許可"]
  D -->|"いいえ"| F{"1.38+で<br/>DefaultPodSysctlsを使うか"}
  F -->|"はい"| G["KubeletConfiguration<br/>defaultPodSysctlsに書く<br/>allowedUnsafeSysctls不要"]
  F -->|"いいえ"| H["kubelet --allowed-unsafe-sysctls<br/>ノードごとに許可"]
  H --> I["許可のないノードでは<br/>Podの起動に失敗"]
```

## 6. 診断コマンド、`SO_REUSEPORT`、症状別トラブルシューティング、チェックリスト12項目

### 6.1 診断コマンドのチートシート

| 目的 | コマンド |
|---|---|
| リスナーのキュー状態 | `ss -lnt`（Recv-Q待機接続、Send-Q最大backlog） |
| ソケット状態の要約 | `ss -s` |
| TIME_WAITの数 | `ss -tan state time-wait \| wc -l` |
| CLOSE_WAITの犯人 | `ss -tanp state close-wait` |
| TCP内部指標 | `ss -tin`（cwnd・rtt・輻輳制御） |
| 累積カウンタ | `nstat -az` |
| conntrackの数と統計 | `conntrack -C`、`conntrack -S` |
| conntrack sysctl | `sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max net.netfilter.nf_conntrack_buckets` |
| カーネルログ | `dmesg -T \| grep -iE 'nf_conntrack\|listen'` |
| 輻輳制御の確認 | `sysctl net.ipv4.tcp_congestion_control net.ipv4.tcp_available_congestion_control` |
| qdiscとペーシング | `tc qdisc show dev eth0` |
| NICのドロップ | `ethtool -S eth0 \| grep -i drop` |
| 一時ポート範囲 | `sysctl net.ipv4.ip_local_port_range` |
| ソケットバッファ | `sysctl net.ipv4.tcp_rmem net.ipv4.tcp_wmem net.core.rmem_max net.core.wmem_max` |

### 6.2 `SO_REUSEPORT` — リスナーを複数ソケットに分ける

`SO_REUSEPORT`を使うと、複数のソケットが同じ`IP:ポート`にバインドし、カーネルが4タプルのハッシュで接続を振り分けます。ソケットごとに**独自のAcceptキュー**ができるので、ワーカープロセスやイベントループごとにキューを分けられ、一つのacceptロックの競合も減ります。Nginxは`listen 8080 reuseport;`、Nettyはepollチャネルの`SO_REUSEPORT`オプションで有効にします。

- キューを分けるだけで、`accept()`が遅い問題は解決しません。`somaxconn`とアプリのbacklogはそのまま必要です。
- すでに確立したkeep-alive接続はそのソケットに残るので、ワーカーを再起動すると接続が一つのソケットに偏ることがあります。
- `SO_REUSEPORT`がない古いカーネルや環境もあるので、本番カーネルで確認します。

### 6.3 症状別トラブルシューティング

| 症状 | 最初に見るもの | よくある原因 | 対処 |
|---|---|---|---|
| 断続的なタイムアウト・接続リセット | `ss -lnt`のRecv-Q≈Send-Q、`nstat -az \| grep Listen` | Acceptキューのオーバーフロー — アプリbacklogが小さい、`accept()`が遅い | アプリbacklogと`somaxconn`の両方を上げる、スレッド・CPU確認、`tcp_abort_on_overflow`は0のまま |
| `SyncookiesSent`・`TCPReqQFull`が増加 | `nstat -az \| grep -E 'Syncookies\|TCPReqQFull'` | `tcp_max_syn_backlog`が小さい、SYNフラッド | backlogを上げる、ファイアウォール・レートリミット |
| `CLOSE_WAIT`が溜まりFD枯渇 | `ss -tanp state close-wait` | アプリが`close()`を呼ばない（レスポンスボディ未クローズなど） | コード修正 — sysctlでは直らない |
| `TIME_WAIT`が数万個 | `ss -tan state time-wait \| wc -l` | 先に閉じた側（サーバーまたはクライアント）の正常な状態 | 正常。プーリング・keep-alive、アウトバウンドなら`tcp_tw_reuse=1`を検討 |
| `connect()`が`EADDRNOTAVAIL` | `ip_local_port_range`、`ss -tan state time-wait` | 一時ポートの枯渇 | コネクションプール・keep-alive、ポート範囲を拡大、アウトバウンドの`tcp_tw_reuse` |
| `nf_conntrack: table full` | `conntrack -C`、`conntrack -S`、`dmesg` | テーブル上限が小さい、UDP DNSの集中、ノードのワークロード過多 | kube-proxyの`min`・`maxPerCore`を上げる、NodeLocal DNSCache、eBPF CT |
| 長距離・無線でスループットが出ない | `ss -ti`のrtt・cwnd、`sysctl tcp_congestion_control` | CUBIC＋ロス・大きなBDP | `fq`+BBRを検討、`tcp_rmem`・`tcp_wmem`を2×BDPに |
| レイテンシだけが跳ね上がる（bufferbloat） | `tc qdisc show`、`ss -tim` | バッファ過剰、`fq_codel`なし | `tcp_rmem[2]`を調整、`fq_codel`・`fq` |
| Podにsysctlが効かない | `kubectl describe pod`のイベント | unsafe sysctlの未許可、`hostNetwork`、unnamespacedキー | safe一覧を確認、1.38の`DefaultPodSysctls`または`--allowed-unsafe-sysctls` |

### 6.4 実務チェックリスト12項目

- [ ] `ss -lnt`でリスナーごとの`Recv-Q`/`Send-Q`の基準線を記録し、**アプリbacklogと`somaxconn`を一緒に**見る。
- [ ] サーバーごとのlisten backlog既定値を知る — Nginx 511、Tomcat `accept-count` 100、Netty・Goは`somaxconn`を読む、Java `ServerSocket` 50。
- [ ] `tcp_abort_on_overflow`は既定の0のままにする。バーストはキュー・スレッド・CPUのチューニングで吸収する。
- [ ] `tcp_syncookies=1`（既定）を維持し、SYNキューのオーバーフローは`TcpExtTCPReqQFullDrop`・`SyncookiesSent`で観察する。
- [ ] `CLOSE_WAIT`はsysctlではなくコード・コネクションプールの問題として扱う。`ss -tanp state close-wait`で犯人プロセスを探す。
- [ ] `TIME_WAIT`は2MSL 60秒で固定、`tcp_fin_timeout`では縮まないことを共有する。`tcp_tw_reuse`の既定は2（loopbackのみ）、`tcp_tw_recycle`は4.12で削除済み。
- [ ] アウトバウンドの一時ポートをQPSから計算する — 28,232個 ÷ 60秒 ≈ 宛先ごと470 conn/s。コネクションプール・keep-alive・HTTP/2が先。
- [ ] 輻輳制御は`sysctl`・`ss -ti`・`tc qdisc show`で確認する。メインラインの`bbr`はBBRv1で、BBRv3はout-of-tree（`google/bbr`）。
- [ ] `fq`+BBRと`tcp_rmem`・`tcp_wmem`の2×BDPを検討しつつ、過剰なバッファでbufferbloatを作らない。6.18+の`rmem_max`・`wmem_max`既定4 MiBの変更を覚えておく。
- [ ] conntrackは`entries / limit`、`early_drop`、`insert_failed`を監視し、`max(min, min(maxPerCore × CPU, 1,048,576))`と`hashsize ≥ max/4`を理解する。
- [ ] Pod sysctlはsafe一覧（1.32 `tcp_rmem`・`tcp_wmem`、1.37 `tcp_slow_start_after_idle`・`tcp_notsent_lowat`）の中で使い、`somaxconn`がまだunsafe（Issue #134194）であることを知っておく。
- [ ] 1.38の`DefaultPodSysctls`（Beta、既定で有効）でノードの既定値を決めるときは、namespacedかどうか・hostNetworkでスキップ・新規Podにだけ効くことを確認し、既存Podは作り直して反映する。

---

カーネルネットワークのチューニングは「ひとつの値を大きくする」ことではなく、**どのキューで何が詰まっているかを症状から絞り込む**作業です。接続が断続的に切れるなら`ss -lnt`のAcceptキューとアプリbacklogを、ソケットが溜まるなら`CLOSE_WAIT`と`TIME_WAIT`を分けて、パケットが捨てられるなら`nf_conntrack`とNICのドロップを見ます。コンテナでは、その値をPodに入れられるか（safe・unsafe）、それともノードkubeletの`DefaultPodSysctls`に下ろすべきかを1.38基準で判断すればよいのです。リバースプロキシの接続維持の既定値とタイムアウトは[Nginx・Envoyリバースプロキシの実務設計](/ja/posts/nginx-envoy-reverse-proxy-http3-design/)、コンテナのネットワークポリシーは[Kubernetes NetworkPolicyとCiliumの実務設計](/ja/posts/kubernetes-networkpolicy-cilium-ebpf-design/)に続きます。
