---
layout: post
title: "Nginx・Envoyリバースプロキシの実務設計：keepalive既定変更、502対策、HTTP/3・0-RTT、XFF信頼境界"
summary: "nginx 1.30.9・Envoy 1.40.2を基準に、1.29.7のupstream keepalive既定変更と502 idle-close競合、HTTP/3・0-RTTと425 Too Early、XFF信頼境界、Spring Boot 4.2のforwardedヘッダ設定まで整理します。"
image: /img/og/nginx-envoy-reverse-proxy-http3-design-ja.png
image_alt: "Nginx・Envoyリバースプロキシの実務設計：keepalive既定変更、502対策、HTTP/3・0-RTT、XFF信頼境界"
category: 開発
lang: ja
ref: nginx-envoy-reverse-proxy-http3-design
permalink: /ja/posts/nginx-envoy-reverse-proxy-http3-design/
---

<dl class="facts">
  <div><dt>nginx stable</dt><dd>1.30.9</dd></div>
  <div><dt>Envoy</dt><dd>1.40.2</dd></div>
  <div><dt>keepalive 既定</dt><dd class="long">32 local</dd></div>
  <div><dt>ssl_early_data</dt><dd class="long">既定 off</dd></div>
</dl>

リバースプロキシは、障害が最もよく「ここで」起きる層です。アプリケーションのコードは正常なのに502が1日に何度も記録され、ログのクライアントIPはすべてロードバランサのアドレスになり、HTTP/3を有効にしたのにブラウザは黙ってHTTP/2に戻り、X-Forwarded-For（XFF）をそのまま信じたらレート制限が回避される、ということが繰り返されます。

2026年、この層の既定値が大きく変わりました。nginx **1.29.7**（2026-03-24）はupstream keepaliveを既定で有効にし、`proxy_http_version`の既定値を1.1に上げ、その上に立つ1.29.8（OpenSSL 4.0対応・`max_headers`）、**1.30.0 stable**（2026-04-14）が2026年の新しい基準になりました。Envoyも1.38.0（2026-04-23）で`detect_degraded_hosts`と`upstream_rq_active_overflow`を入れ、CPUモニタのcgroup v2をサポートし、10月にはeMudhra中間CAの侵害に対応したdistrolessパッチリリースを出しました。昔のブログにある「upstream keepaliveを有効にする方法」をそのまま貼ると、今ではかえって意図しない動作（ロケーションをまたいだ接続共有）を作りかねません。

基準バージョンは**nginx 1.30.9** stable（2026-12-09）/ **1.31.11** mainline（2026-12-09）、**Envoy 1.40.2**（2026-10-27）、サンプルアプリケーションは**Spring Boot 4.2.1**のTomcat 11・Spring Framework 7.1です。第1章で2026年のリリース年表とセキュリティ修正、第2章でkeepalive既定値の変更と502 idle-close競合、第3章でHTTP/3（QUIC）と0-RTT・425 Too Early、第4章でXFFの信頼境界とSpring Boot 4.2のforwardedヘッダ設定、第5章でnginxとEnvoyの運用比較、第6章で症状別トラブルシューティングとチェックリスト12項目を扱います。

関連記事として[Graceful Shutdownの実務設計](/ja/posts/graceful-shutdown-design/)、[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)、[サーキットブレーカーとリトライの実務設計](/ja/posts/circuit-breaker-and-retry-design/)、[Kubernetes Gateway APIの設計](/ja/posts/kubernetes-gateway-api-design/)、[SSE vs WebSocketのリアルタイム設計](/ja/posts/sse-vs-websocket-realtime-design/)、[Webセキュリティヘッダ（CORS・CSP・CSRF）の設計](/ja/posts/web-security-cors-csp-csrf-headers-design/)、[TLS・mTLS・cert-managerの運用設計](/ja/posts/tls-mtls-cert-manager-production-design/)、[HTTPキャッシュとCDNの設計](/ja/posts/http-caching-cdn-design/)、[負荷テスト（k6・Gatling）の設計](/ja/posts/load-testing-k6-gatling-design/)を置いています。

## 1. リバースプロキシ実務の全体像と2026年の基準バージョン

### 1.1 プロキシが実際に壊れる5つの地点

リバースプロキシの問題は「どの区間で、どちらが先に接続を閉じたか」に整理できるものがほとんどです。リクエストは下の経路を通り、区間ごとに既定のタイムアウトとヘッダ規則が異なります。

```mermaid
flowchart TD
  A["クライアント<br/>ブラウザ · モバイルアプリ"] --> B["エッジLB<br/>L4 · L7"]
  B --> C["nginx<br/>TLS終端 · HTTP/3 · realip<br/>upstream keepaliveプール"]
  C --> D["Envoy<br/>リトライ<br/>サーキットブレーカー<br/>アウトライア検出"]
  D --> E["Spring Boot<br/>Tomcat · forwardedヘッダ"]
  E --> F["PostgreSQL"]
```

| 区間 | 代表的な症状 | よくある原因 |
|---|---|---|
| クライアント ↔ nginx | 499、断続的な切断 | クライアント・LBのタイムアウトがプロキシより短い、`keepalive_timeout`の不一致 |
| nginx ↔ upstream | 502、504 | idle-close競合、upstreamプール・タイムアウトの設定ミス、TIME_WAITのポート枯渇 |
| Envoy ↔ upstream | 503（オーバーロード）、散発的な503 | サーキットブレーカーの上限超過、異常ホストが隔離されない |
| HTTP/3区間 | HTTP/2でしか動かない | UDP 443の遮断、`Alt-Svc`の欠落、`reuseport`の重複 |
| IP信頼境界 | ログ・レート制限がすべてプロキシIP | realip・forwardedヘッダ未設定、または全帯域を信頼 |

### 1.2 nginx 1.29.6 ～ 1.31.11 のリリースとセキュリティ修正

nginxは2026年にmainline 1.29.x → 1.30.x stable、そして再び1.31.x mainlineへと進みました。既定値を変えた変更とセキュリティ修正が1〜2か月おきに集中しているので、まず年表を確認するのが安全です。

| バージョン | 日付 | 主な変更 |
|---|---|---|
| 1.29.4 | 2025-12-09 | upstreamへのHTTP/2対応（`proxy_http_version 2`）、ECH（`ssl_ech_file`） |
| 1.29.6 | 2026-03-10 | セッションアフィニティの`sticky`ディレクティブ、`server`の`route`・`drain`パラメータ |
| 1.29.7 | 2026-03-24 | **keepaliveが既定で有効（`keepalive 32 local`）**、`proxy_http_version`の既定が**1.1**、`Connection`プロキシヘッダを既定で送信しない。`local`パラメータ・`multipath`を追加 |
| 1.29.8 | 2026-04-07 | `max_headers`ディレクティブ、OpenSSL 4.0対応、103 Early Hintsの修正 |
| 1.30.0 | 2026-04-14 | 1.30.x stableの開始（1.29.xの機能を統合） |
| 1.30.6 | 2026-10-14 | `alias`・文字列式・HTTP/3・TLSセッションチケットなどのセキュリティ修正 |
| 1.30.7 | 2026-11-18 | `try_files`+`alias`（CVE-2026-125283）、HTTP/2・HTTP/3（worker_connections）、resolver、stream SNIなど多数修正 |
| 1.30.8 | 2026-11-23 | `ssl_early_data`のCPU消費（CVE-2026-132779）を修正 |
| 1.30.9 | 2026-12-09 | **現在のstable**。以下の6件を修正 |
| 1.31.11 | 2026-12-09 | **現在のmainline**。1.30.9と同じ6件を修正 |

1.30.9・1.31.11（2026-12-09）が閉じた6件は、HTTP/3とTLS 1.3 keepaliveに直接関わります。

| CVE | 内容 | 該当機能 |
|---|---|---|
| CVE-2026-137663 | リクエストボディを破棄中にサブリクエストが生成されるとuse-after-free | `subrequest` |
| CVE-2026-141128 | 保留中の書き込みを抱えたままTLS 1.3接続がkeepalive状態に移るとsegmentation fault | TLS 1.3 keepalive |
| CVE-2026-141132 | `underscores_in_headers`使用時にFastCGI・SCGI・uwsgiへプロキシするとバッファオーバーフロー | `underscores_in_headers` |
| CVE-2026-141133 | 変数ベースの`root`/`alias`にnull文字が入ると`$document_root`からメモリが漏れる | `root` · `alias` |
| CVE-2026-141135 | HTTP/3でOCSP staplingまたは`ssl_ocsp`使用中のuse-after-free | HTTP/3 |
| CVE-2026-141138 | `ngx_http_mp4_module`のバッファオーバーフロー | mp4 |

さらに1.30.8（2026-11-23）が閉じた**CVE-2026-132779**（`ssl_early_data`使用時にクライアントが過度なCPU消費を引き起こせる）を合わせると、0-RTTやHTTP/3を有効にしているサービスなら1.30.9以上への更新が事実上必須です。

### 1.3 Envoy 1.37 ～ 1.40.2 のリリース

Envoyは月に1回ほどマイナーが出て、直前の3マイナーをまとめてパッチします。2026年にリバースプロキシ運用者にとって意味があった変更だけを抜き出すと次のとおりです。

| バージョン | 日付 | 主な変更 |
|---|---|---|
| 1.38.0 | 2026-04-23 | **`detect_degraded_hosts`**（パッシブなdegraded検出、`x-envoy-degraded`）、**`upstream_rq_active_overflow`**カウンタの分離、CPUモニタの**cgroup v2**対応（自動検出）、EDSバッチ更新時のロードバランサ再構築のマージ |
| 1.40.2 | 2026-10-27 | `distroless`イメージの`ca-certificates`をパッチ版（`20250419+deb13u1`）に上げ、侵害されたeMudhra中間CAをもう信頼しないようにした |
| 1.39.6 / 1.38.9 / 1.37.11 | 2026-10-26 ～ 10-27 | 同じeMudhra修正を各マイナーにバックポート（1.39.6はDebian 13の`20250419+deb13u1`、1.38.9はDebian 12の`20250419~deb12u2`） |

1.40.1・1.39.5・1.38.8・1.37.10はUbuntuベースのイメージだけCAバンドルを修正し、distrolessイメージには古いバンドルが残っていました。イシュー#48723がこれを指摘し、翌日には1.40.2・1.39.6・1.38.9・1.37.11が出ています。`distroless`イメージを使い、`trusted_ca`をイメージのバンドル（`/etc/ssl/certs/ca-certificates.crt`）に向けている設定（リモートJWKS、OIDC、`BackendTLSPolicy`など）なら、必ずこのバージョン以上が必要です。

## 2. upstream keepaliveの既定変更と502 idle-close競合

### 2.1 1.29.7が変えた3つの既定値

1.29.7より前のnginxはupstreamへHTTP/1.0で出ており、keepaliveを使うには3行を手で書く必要がありました。1.29.7からはその3行が既定値です。

| 項目 | 1.29.6以前 | 1.29.7以降 |
|---|---|---|
| `upstream`のkeepalive | 無効（ディレクティブがなければキャッシュしない） | **`keepalive 32 local`**が既定 |
| `proxy_http_version` | `1.0` | **`1.1`** |
| `Connection`プロキシヘッダ | `close`を送信 | **送信しない** |
| ロケーション間の共有 | `keepalive N`を書くと共有 | ディレクティブなしならロケーションごとに分離（`local`）、`keepalive N`を書くと共有 |

```nginx
# 1.29.6以前によく書いていた設定（1.30.xでは最初の2行が重複）
upstream app {
    server 10.0.2.11:8080;
    keepalive 32;
}

server {
    location / {
        proxy_pass http://app;
        proxy_http_version 1.1;          # 1.29.7以降の既定値
        proxy_set_header Connection "";  # 1.29.7以降の既定動作
    }
}
```

`keepalive`を自分で書いた瞬間に既定値（`32 local`）をまるごと置き換えます。ロケーション間の共有を止めたいなら`local`を必ず併記します。

| `upstream`の設定 | ワーカーあたりのアイドル接続上限 | ロケーション間の共有 |
|---|---|---|
| ディレクティブなし（既定） | 32 | しない（`local`） |
| `keepalive 64;` | 64 | **する** |
| `keepalive 64 local;` | 64 | しない |
| `keepalive 0;` | なし | — |

もう1点、`keepalive N`のNは**ワーカープロセスあたりのアイドル接続上限**であって同時接続の制限ではありません。ワーカーが8個なら理論上256本のアイドル接続を保持できます。upstreamアプリの接続上限（Tomcatの`maxConnections`既定8192、PostgreSQLの`max_connections`など）と合わせて決めます。

### 2.2 502が起きる瞬間：idle-close競合

最も多い502の原因は「アイドル接続を閉じる側と再利用する側の競合」です。nginxのupstreamプールのアイドルタイムアウト（`upstream`内の`keepalive_timeout`、既定**60秒**）とアプリケーションサーバーのアイドルkeep-aliveタイムアウトが同じか、アプリ側が短いと、アプリがFINを送ったまさにその瞬間にnginxがその接続を取り出して新しいリクエストを書き込みます。

```mermaid
sequenceDiagram
  participant C as クライアント
  participant N as nginx
  participant A as Tomcat
  C->>N: GET /orders
  N->>A: リクエスト転送
  A-->>N: 200 OK 応答
  N-->>C: 200 OK 応答
  Note over N,A: 二つのタイムアウトが同時に満了しうる
  A->>N: FIN 送信
  N->>A: 同じ接続に新しいリクエストを書き込み
  A-->>N: RST または応答ヘッダなし
  N-->>C: 502 Bad Gateway
```

このときnginxのエラーログに残るのが次の文言です。

```text
upstream prematurely closed connection while reading response header from upstream
```

解決の核となるルールは1つ、**プロキシのほうが先に閉じる**ことです。アイドル接続はリクエストが乗っていないときに閉じれば何のエラーにもなりませんが、リクエストが乗った瞬間に閉じられると502になります。

| 位置 | ディレクティブ・属性 | 既定値 | メモ |
|---|---|---|---|
| nginx upstreamプール | `keepalive_timeout`（`upstream`内） | **60s** | アイドルなプール接続を閉じる時間 |
| nginx upstreamプール | `keepalive_requests` | 1000 | 1本の接続で処理する最大リクエスト数（1.19.10から1000） |
| nginx upstreamプール | `keepalive_time` | 1h | 接続の最大寿命 |
| nginxクライアント側 | `keepalive_timeout`（`http`・`server`） | 75s | 名前は同じだが別の層 |
| Tomcatコネクタ | `keepAliveTimeout` | 未指定なら`connectionTimeout` | Spring Bootの`server.tomcat.connection-timeout`は既定60秒 |
| Tomcatコネクタ | `connectionTimeout` | Spring Boot 60秒（server.xmlは20秒） | 接続確立とリクエスト行の読み取り待ちで、応答待ちではない |

Spring Bootの既定値（60秒）のままだとnginxの既定値60秒と完全に一致し、競合の窓が最も広くなります。アプリ側のアイドルタイムアウトを65～75秒に上げる（`server.tomcat.keep-alive-timeout: 70s`）か、nginx `upstream`の`keepalive_timeout`を30秒に下げるかして差を作ります。余裕は最低5～10秒とります。

もう1つ、短命な接続を頻繁に作るとLinuxは閉じたソケットを**TIME_WAIT 60秒**（`TCP_TIMEWAIT_LEN`）のあいだ保持します。keepaliveが有効なら接続数が減ってこの問題も緩和されますが、トラフィックが急増したりプールが小さかったりすると一時ポートの枯渇（`Cannot assign requested address`）が起きます。`ss -tan state time-wait '( dport = :8080 )' | wc -l`で数を確認し、`net.ipv4.ip_local_port_range`（既定32768～60999）と`ip_local_reserved_ports`でupstreamのポートを避けます。

### 2.3 nginxのリトライ設定：proxy_next_upstream

競合が残っているときに呼び出し側へ502を見せないための安全網がリトライです。nginxは既定で`error timeout`で次のサーバーへ渡します。`error`には「応答ヘッダを読んでいる途中で接続が切れた」場合が含まれるので、idle-close競合は既定値だけでもリトライ対象です。

| ディレクティブ | 既定値 | 動作 |
|---|---|---|
| `proxy_next_upstream` | `error timeout` | 接続・送信・応答ヘッダ読み取りの失敗やタイムアウトで次のサーバーへ。`invalid_header`・`denied`は書かなくても失敗として数える |
| `non_idempotent` | なし（1.9.13以降） | POST・LOCK・PATCHはサーバーへ送った後はリトライしない |
| `proxy_next_upstream_tries` | 0（無制限） | 試行回数の上限（初回を含む） |
| `proxy_next_upstream_timeout` | 0（無制限） | リトライに使う合計時間 |

`tries`と`timeout`を既定（無制限）にしておくと、全サーバーが遅くなったときに`proxy_read_timeout`をサーバー台数分だけ待つ最悪の遅延が生まれます。実務では両方とも明示します。

```nginx
upstream app {
    server 10.0.2.11:8080;
    server 10.0.2.12:8080;

    keepalive 64 local;
    keepalive_timeout 30s;    # アプリのアイドルタイムアウト（70秒）より短く
}

location /api/ {
    proxy_pass http://app;

    proxy_connect_timeout 2s;
    proxy_send_timeout    10s;
    proxy_read_timeout    30s;

    proxy_next_upstream error timeout http_502 http_503;
    proxy_next_upstream_tries 2;
    proxy_next_upstream_timeout 10s;
}
```

`non_idempotent`は既定のままにし、有効にするのはサーバーに冪等性キーや重複排除がある場合だけです。すでに送ったPOSTが別のサーバーで二重に処理されるのは502より悪い結果を残します。この判断基準は[サーキットブレーカーとリトライの実務設計](/ja/posts/circuit-breaker-and-retry-design/)のリトライ規則と同じです。

### 2.4 Envoyの対応：リトライ、サーキットブレーカー、degradedホスト

Envoyはリトライをルートポリシーに、過負荷防御をクラスタ設定に分けています。nginxの`max_fails`に当たるパッシブな異常ホスト隔離は、`outlier_detection`を**明示的に書いたときだけ**有効になります。空ブロック（`outlier_detection: {}`）だけでも既定値で動作します。

| 機能 | フィールド | 既定値 | メモ |
|---|---|---|---|
| サーキットブレーカー | `circuit_breakers.thresholds` | 1024接続・1024待機・1024リクエスト・3リトライ | 超過時は即座に503と`x-envoy-overloaded: true` |
| 異常ホスト隔離 | `outlier_detection` | ブロックがなければ無効 | `consecutive_5xx` 5、`interval` 10s、`base_ejection_time` 30s、`max_ejection_percent` 10%、`max_ejection_time` 300s |
| degradedホスト | `detect_degraded_hosts`（1.38） | `false` | upstreamが`x-envoy-degraded`ヘッダで応答すると隔離せずLBの重みだけ下げる |
| オーバーフローカウンタ | `upstream_rq_active_overflow`（1.38） | — | `max_requests`超過で拒否されたリクエスト。以前は`upstream_rq_pending_overflow`と混在 |

HTTP/2のupstreamでは1本の接続に複数ストリームが載るので、`max_connections`（1024）は同時性の上限としてほとんど働きません。同時リクエストを制限するには`max_requests`を目標同時性に合わせて下げ、その超過分は1.38から`upstream_rq_active_overflow`として別に数えます。`envoy.reloadable_features.skip_pending_overflow_count_on_active_rq`を`false`にすると、既存ダッシュボードとの互換のため`upstream_rq_pending_overflow`にも同時に集計されます。

```yaml
clusters:
  - name: app
    type: STRICT_DNS
    connect_timeout: 1s
    circuit_breakers:
      thresholds:
        - priority: DEFAULT
          max_connections: 512
          max_pending_requests: 512
          max_requests: 2048     # HTTP/2多重化ではこの値が同時性の上限
          max_retries: 8
    outlier_detection:
      consecutive_5xx: 5
      interval: 10s
      base_ejection_time: 30s
      max_ejection_percent: 30
      detect_degraded_hosts: true
    typed_extension_protocol_options:
      envoy.extensions.upstreams.http.v3.HttpProtocolOptions:
        "@type": type.googleapis.com/envoy.extensions.upstreams.http.v3.HttpProtocolOptions
        explicit_http_config:
          http_protocol_options: {}
    # ルート側のリトライポリシー
    # retry_policy:
    #   retry_on: reset
    #   num_retries: 1
    #   per_try_timeout: 10s
```

ルートの`retry_policy`は既定が`5xx`で、接続切断（`reset`）を明示するには`retry_on: reset`と書きます。`retry_on`は1つしか選べないので、複数条件なら`5xx,reset,connect-failure`のように並べます。`per_try_timeout`は1回の試行の上限で全体の上限ではないため、ルートの`timeout`（全体）と合わせて設計します。Envoyのリトライとサーキットブレーカーの値はタイムアウトの予算の中で決めるという原則は[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)と同じです。

### 2.5 upstreamアプリ側の確認

プロキシの既定値が変わったからといってアプリ側の仕事がなくなるわけではありません。Tomcatはアイドルkeep-aliveタイムアウトを`keepAliveTimeout`で別に持ち、指定しなければ`connectionTimeout`を使います。Spring Bootの`server.tomcat.connection-timeout`の既定値は60秒なので、`server.tomcat.keep-alive-timeout`を70秒に上げてnginx（30秒）との逆転をなくすのが安全です。

```yaml
server:
  tomcat:
    keep-alive-timeout: 70s
    max-connections: 8192
    threads:
      max: 200
```

Tomcatの`maxKeepAliveRequests`（既定100）は1本の接続で処理するリクエスト数の上限です。nginx側の`keepalive_requests`（既定1000）より小さいとTomcatが先に接続を閉じて再び競合が起きるので、両方を合わせるかTomcatを増やします。graceful終了時には、このアイドル接続が[Graceful Shutdownの実務設計](/ja/posts/graceful-shutdown-design/)で扱ったdrain予算の中でどう片付くかまで合わせて見ます。

## 3. HTTP/3（QUIC）と0-RTT設計

### 3.1 最小構成とreuseportのルール

HTTP/3はUDP 443のQUIC上を走ります。nginxではTCPリスナー（`ssl`）とUDPリスナー（`quic`）を同じ`server`ブロックに並べて置きます。

```nginx
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    listen 443 quic reuseport;      # このaddr:portで1回だけ
    listen [::]:443 quic reuseport;
    http2 on;

    server_name api.example.com;

    ssl_certificate     /etc/nginx/tls/fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;   # H3はTLS 1.3の上で動く

    add_header Alt-Svc 'h3=":443"; ma=86400' always;

    location / {
        proxy_pass http://app;
    }
}
```

よく引っかかる罠が`reuseport`です。`listen ... reuseport`は**同じaddr:portの組み合わせに対してnginx全体で1回だけ**許されます。仮想ホストが複数あるなら1つのブロックにだけ`reuseport`を付け、残りは`listen 443 quic;`にします。すべてに付けると設定テストで`duplicate listen options for 0.0.0.0:443`エラーになります。

`Alt-Svc`には必ず`always`を付けます。これがないと404や502のようなエラー応答でヘッダが抜け、ブラウザはその応答以降HTTP/3を試さなくなることがあります。`ma=86400`は1日広告するという意味で、ロールバック時は`ma=0`に下げます。

0-RTT（TLS 1.3 early data）まで使うにはビルドがOpenSSL 3.5.1以上である必要があります。QUICの0-RTTはOpenSSL 3.5系でサポートされ、古いOpenSSLやLibreSSLのビルドではearly dataは動きません。`nginx -V`でどのSSLライブラリでビルドされたかを先に確認します。

### 3.2 quic_retry・quic_gsoとファイアウォール

QUICにはハンドシェイク前に送信元アドレスを検証する道具がいくつかあります。

| ディレクティブ | 既定値 | 使う理由 | 注意 |
|---|---|---|---|
| `quic_retry` | off | 新規接続でRetryパケットにより送信元アドレスを検証し、スプーフィングによる増幅攻撃を緩和 | ハンドシェイクの往復が1回増える |
| `quic_gso` | off | Linux 4.18+のUDPセグメンテーションオフロードでCPUを削減 | カーネル・NICの対応確認 |
| `quic_host_key` | 再起動・reloadごとにランダム | Retryトークン・stateless resetキーをreloadをまたいで維持 | ファイル権限 |
| `ssl_early_data` | off | 0-RTTを許可 | 再送の危険、3.3節参照 |

サーバーがポートを開いているだけではHTTP/3になりません。**ファイアウォール・セキュリティグループでUDP 443を開ける**必要があり、公開されたUDPポートはスキャンや増幅に使われやすいので、最低限のレート制限をかけます。

```nft
table inet edge {
  set quic_src {
    type ipv4_addr
    flags dynamic, timeout
    timeout 10m
  }

  chain input {
    type filter hook input priority filter; policy accept;

    ct state established,related accept

    # QUICはIP断片化を禁じる（RFC 9000 14節）。断片パケットは捨てる。
    udp dport 443 ip frag-off & 0x3fff != 0 drop

    # IPごとに毎秒20個までアドレスを記憶し、全体の上限超過分は捨てる。
    udp dport 443 limit rate over 400/second burst 800 packets drop
    udp dport 443 add @quic_src { ip saddr limit rate 20/second burst 40 packets } accept

    udp dport 443 drop
  }
}
```

TLS終端の前段にあるL4ロードバランサがUDPに対応しているかも確認します。多くのL4機器はTCP 443だけを受け、UDPは別のリスナーとヘルスチェックで扱います。

### 3.3 0-RTTの再送リスクと425 Too Early

0-RTT early dataはハンドシェイク完了前にリクエストを送って遅延を減らしますが、同じデータを攻撃者がコピーして再送できます。RFC 8470はこの危険をHTTP層で扱う方法を定めています。プロキシはearly dataで届いたリクエストに`Early-Data: 1`を付けて渡し、サーバーは安全に処理できないなら**425 Too Early**を返します。ブラウザは425を受けると、0-RTTではない新しい接続で自動的に再試行します。

nginxで0-RTTの既定は`ssl_early_data off`です。有効にするときは下のように**冪等メソッドだけを通し**、元がearly dataかどうかを`Early-Data`ヘッダでアプリへ渡します。

```nginx
map $request_method $early_unsafe {
    default 1;
    GET     0;
    HEAD    0;
    OPTIONS 0;
}

map "$ssl_early_data:$early_unsafe" $reject_early {
    "1:1"   1;
    default 0;
}

server {
    listen 443 ssl;
    listen 443 quic reuseport;
    http2 on;
    ssl_early_data on;

    location / {
        if ($reject_early) {
            return 425;
        }
        # early dataでなければ$ssl_early_dataが空なのでヘッダは省略される
        proxy_set_header Early-Data $ssl_early_data;
        proxy_pass http://app;
    }
}
```

```java
@Component
class EarlyDataGuard extends OncePerRequestFilter {
    private static final Set<String> SAFE = Set.of("GET", "HEAD", "OPTIONS");

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        if ("1".equals(req.getHeader("Early-Data")) && !SAFE.contains(req.getMethod())) {
            res.setStatus(HttpStatus.TOO_EARLY.value()); // 425
            return;
        }
        chain.doFilter(req, res);
    }
}
```

OpenSSLの再送防止はセッション再開と衝突するためnginxでは無効にしています。あえて有効にするなら`ssl_conf_command Options AntiReplay;`を使いますが、通常は上のようにアプリケーション層で弾くほうが予測しやすいです。決済・注文のように再送されては困る経路は、むしろその`location`で`ssl_early_data off;`にするか425を返すのが安全です。認証・CSRF・冪等性キーの基本は[Webセキュリティヘッダ（CORS・CSP・CSRF）の設計](/ja/posts/web-security-cors-csp-csrf-headers-design/)と[Webhookの実務設計](/ja/posts/webhook-design/)から続きます。

### 3.4 Alt-Svcのロールアウト順序

HTTP/3は「有効にすればすぐ使われる」プロトコルではなく、ブラウザが最初のリクエストをTCPで送り、`Alt-Svc`を見て次のリクエストからQUICに移る方式です。だからこそ導入の順序が重要になります。

```mermaid
flowchart TD
  S["現行運用<br/>HTTP/1.1 · HTTP/2"] --> T["TCPリスナー整理<br/>listen 443 ssl · http2 on"]
  T --> U["UDP 443を開放<br/>FW · SG の許可"]
  U --> Q["QUICリスナー追加<br/>listen 443 quic reuseport<br/>quic_retry on"]
  Q --> H["Alt-Svc配信<br/>ma=86400"]
  H --> M{"クライアントは<br/>HTTP/3を使うか?"}
  M -->|"はい"| OK["ログの$http3でh3を確認"]
  M -->|"いいえ"| F["UDP遮断 ·<br/>TLS中間装置を点検"]
  OK --> R["0-RTTは別段階<br/>ssl_early_data on"]
```

確認はログで行います。`log_format`に`$http3`（h3なら`h3`、HTTP/3でなければ空）を入れ、`curl --http3 -sI https://api.example.com/`の応答で`alt-svc`と`HTTP/3 200`を確認します。`ss -ulnp 'sport = :443'`でUDPリスナーがワーカー数だけ立っているかも見ます。`reuseport`を新しく付けた直後なら、古いUDPソケットが残らないようreloadよりrestartで反映して確認するほうが確実です。

### 3.5 HTTP/3関連のセキュリティ修正

HTTP/3はまだ攻撃面が活発に整理されている途中です。2026年だけでも、1.31.6のOpenSSL 3.5.0以下でのHTTP/3ヒープオーバーフロー（CVE-2026-90439）、1.31.7で未知のフレームの一部がリクエストボディとして扱われ`client_max_body_size`を回避したりプロキシリクエストにデータを注入できた問題（CVE-2026-95101）、1.31.2の特殊なQUICセッションでのuse-after-free（CVE-2026-42530）、1.31.0のコネクションマイグレーションでのアドレススプーフィング（CVE-2026-40460）、1.30.9のOCSP stapling use-after-free（CVE-2026-141135）がありました。HTTP/3を有効にしているなら1.30.9・1.31.11以上を維持し、nginx changelogをリリースごとに確認します。

## 4. X-Forwarded-ForとクライアントIPの信頼境界

### 4.1 ヘッダチェーンと偽装

プロキシが複数段あるとXFFヘッダにはアドレスがカンマで連なります。標準では左が「最初に申告したクライアント」、右が「最も近いプロキシ」です。問題はクライアントがヘッダを自分で偽装できることです。左側の値は誰も検証していない可能性があるので、**右から左へ辿り、信頼するプロキシを飛ばして最初に出会う非信頼アドレス**をクライアントとします。

```mermaid
flowchart TD
  C["クライアント<br/>XFF偽装可能"] --> E["エッジLB<br/>クライアントXFFを削除し<br/>自らの観測値だけ記録"]
  E --> N["nginx<br/>set_real_ip_from エッジCIDR<br/>real_ip_recursive on"]
  N --> V["Envoy<br/>xff_trusted_cidrs または<br/>xff_num_trusted_hops"]
  V --> A["Spring Boot 4.2<br/>forwarded.strategy<br/>web-server<br/>internal-proxiesを縮小"]
  A --> L["監査ログ · レート制限<br/>$remote_addr基準"]
```

### 4.2 nginxのrealipモジュール

nginxで`$remote_addr`を書き換えるのが`ngx_http_realip_module`です。このモジュールは既定のビルドに含まれないので、`nginx -V`のconfigure引数に`--with-http_realip_module`があるか確認します（ディストリビューションのパッケージは大半が含んでいます）。

| ディレクティブ | 既定値 | 意味 |
|---|---|---|
| `set_real_ip_from` | なし | このアドレス・CIDRから来たリクエストだけヘッダを信頼する。ホスト名（1.13.1）・`unix:`も可 |
| `real_ip_header` | `X-Real-IP` | クライアントアドレスを取り出すヘッダ。`X-Forwarded-For`・`proxy_protocol`または任意のヘッダ名 |
| `real_ip_recursive` | `off` | `on`なら信頼リストを飛ばしながら最後の非信頼アドレスを探す。`off`ならヘッダの最後のアドレス |

```nginx
# 信頼する前段プロキシだけを並べる。0.0.0.0/0は絶対に使わない。
set_real_ip_from 10.0.0.0/8;
set_real_ip_from 172.16.0.0/12;
real_ip_header X-Forwarded-For;
real_ip_recursive on;

log_format edge '$realip_remote_addr > $remote_addr "$request" $status';
access_log /var/log/nginx/edge.log edge;
```

`$realip_remote_addr`はrealipが書き換える前の実際のTCPピアアドレスです。ログに2つを並べて残すと「誰がヘッダを送ったか」と「私たちが信頼したクライアントが誰か」を区別できます。L4ロードバランサがPROXY protocol v2で元のアドレスを渡すなら、`listen 443 ssl proxy_protocol;`と`real_ip_header proxy_protocol;`を使い、`set_real_ip_from`にLBのアドレスを書きます。

信頼リストを`0.0.0.0/0`にして`real_ip_recursive on`を使う組み合わせが最も危険です。すべてのアドレスが信頼対象なら、nginxはヘッダを最後まで遡り、結局クライアントが書いて送った一番左の値をクライアントとして受け入れます。`allow`/`deny`、レート制限、監査ログがすべて攻撃者が選んだIPを基準に動くようになります。

### 4.3 EnvoyのオリジナルIP検出

EnvoyはHTTP Connection Manager（HCM）のオプションでクライアントアドレスを決めます。既定値は保守的で、`use_remote_address`は既定`false`（ダウンストリームがプロキシという前提）、`xff_num_trusted_hops`は既定`0`です。

| オプション | 既定値 | 用途 | 注意 |
|---|---|---|---|
| `use_remote_address` | `false` | エッジプロキシで`true`。ダウンストリームのTCPアドレスをクライアントとする | 内部プロキシでは`false` |
| `xff_num_trusted_hops` | `0` | 前段プロキシのホップ数だけ右側のXFFを信頼 | CDNのようにアドレスが流動的だと足りない |
| `original_ip_detection_extensions`の`xff_trusted_cidrs` | — | CIDRで信頼プロキシを判定。ダウンストリームが信頼CIDRなら右から最初の非信頼アドレス | `use_remote_address`・`xff_num_trusted_hops`と**併用不可** |

```yaml
http_connection_manager:
  stat_prefix: edge
  # 方法A: ダウンストリームのアドレスを信頼し、前段LBの1ホップだけ信頼する
  use_remote_address: true
  xff_num_trusted_hops: 1

  # 方法B: CDN・LBをCIDRで信頼する（方法Aの2フィールドとは併用できない）
  # original_ip_detection_extensions:
  #   - name: envoy.http.original_ip_detection.xff
  #     typed_config:
  #       "@type": type.googleapis.com/envoy.extensions.http.original_ip_detection.xff.v3.XffConfig
  #       xff_trusted_cidrs:
  #         cidrs:
  #           - address_prefix: 10.0.0.0
  #             prefix_len: 8
```

1.33.0からEnvoyはオリジナルIPを探すときにプライベート帯域を自動では飛ばしません。「信頼しないプライベートIP」もそのままクライアントとして返すので、プライベート帯域を飛ばしたいなら`xff_trusted_cidrs`に自分で入れます。同じバージョンから`internal_address_config`を設定しなければどのアドレスも内部と見なしません。内部・外部の判定（`x-envoy-internal`、外部リクエストのヘッダ整理）に依存するポリシーがあるなら合わせて確認します。

### 4.4 Spring Boot 4.2とTomcat RemoteIpValve

アプリケーション側も2026年に設定名が変わりました。Spring Boot 4.2.0（2026-11-20）はforwardedヘッダのプロパティを`server.request.header.forwarded`の下にまとめました。

| プロパティ | 値 | 意味 |
|---|---|---|
| `server.request.header.forwarded.strategy` | `web-server`（旧`native`）、`framework`、`none` | 誰がヘッダを処理するか。`server.forward-headers-strategy`は4.2で非推奨（4.4で削除予定）で、**両方書くと起動失敗** |
| `server.request.header.forwarded.naming` | 既定は`X-Forwarded-*`、`rfc-7239`なら`Forwarded` | Framework 7.1からMVC・WebFluxフィルタもどちらかを選ぶことを強制 |
| `server.request.header.forwarded.use-prefix` | 既定`false` | `X-Forwarded-Prefix`を無視。使うなら`true` |
| `server.tomcat.remoteip.internal-proxies` | Tomcatの既定はプライベート・ループバック・リンクローカル・CGNAT・ULA全体 | ヘッダを信頼するプロキシのアドレス。実際のプロキシCIDRに絞る |

```yaml
server:
  request:
    header:
      forwarded:
        strategy: web-server
        naming: x-forwarded      # 既定値。rfc-7239はTomcatが未対応
        use-prefix: false
  tomcat:
    remoteip:
      internal-proxies: "10.0.2.0/24,10.0.3.0/24"
```

`web-server`はTomcatの`RemoteIpValve`を有効にします。このバルブは`request.getRemoteAddr()`が`internal-proxies`に一致するときだけXFFを読みます。Tomcat 11の既定値は`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`100.64.0.0/10`、`127.0.0.0/8`、`::1/128`、`fe80::/10`、`fc00::/7`で、プライベート空間全体を信頼します。同じVPCの別サービスやノードIPから直接来たリクエストもバルブを通ったことになるので、プロキシ帯域だけが残るように絞ります。

Tomcatは`rfc-7239`と`use-prefix`に対応していません。そのため`strategy: web-server`と`naming: rfc-7239`（または`use-prefix: true`）を併記するとSpring Bootは起動時に失敗します。この組み合わせが必要なら`framework`戦略（`ForwardedHeaderFilter`）に下がります。ただし`framework`は信頼するプロキシのリストがなく、**ヘッダを無条件に信頼します**。そうするならアプリケーションのポートをプロキシからしか到達できないようにし、エッジで`Forwarded`・`X-Forwarded-*`をクライアントの値から消してから書き直すことが前提です。

まとめると、信頼境界は1か所ではなく3か所（エッジLB、nginx・Envoy、アプリ）すべてで締める必要があります。入口でヘッダを消し、各層は「すぐ前のホップ」だけを信じ、アプリはプロキシCIDRだけを残すのが基本形です。

## 5. Nginx vs Envoy：選択と運用比較

### 5.1 アーキテクチャの違い

nginxはマスタープロセスがワーカーを管理し、ワーカーがイベントループで接続を分け合う構造です。設定ファイル1つが真実で、`nginx -s reload`で新しいワーカーを立てて反映します。Envoyはリスナー・フィルタチェーン・クラスタ・ルートをxDS APIで受け取るデータプレーンとして設計され、静的YAMLとxDS（EDS・CDS・RDS）の両方を受けます。フィルタがL4/L7パイプラインとして組み立てられ、可観測性（統計・分散トレース）・過負荷管理（overload manager）・アウトライア検出がコアに入っています。

| 観点 | nginx 1.30 | Envoy 1.40 |
|---|---|---|
| 設定モデル | ファイル、`reload` | ファイルまたはxDS、動的更新 |
| ヘルスチェック | 商用`health_check`（OSSにはない）、無償版は`max_fails`パッシブ | アクティブヘルスチェック＋パッシブ`outlier_detection` |
| リトライ | `proxy_next_upstream`（サーバー単位） | ルート`retry_policy`（条件・回数・試行タイムアウト・予算） |
| サーキットブレーカー | なし。接続・リクエスト上限は`limit_conn`・`limit_req`で | クラスタ単位の`circuit_breakers.thresholds`を内蔵 |
| 過負荷 | `limit_req`・`limit_conn` | overload manager（CPU・メモリ監視→503・段階引き下げ） |
| 可観測性 | アクセスログ、`stub_status`、Prometheus exporter | 内蔵統計、分散トレース、メトリクスフィルタ |
| プロトコル | HTTP/1.1・2・3（QUIC）、gRPC、upstream HTTP/2 | HTTP/1.1・2・3、gRPC、upstream H2/H3 |
| 設定検証 | `nginx -t` | xDS検証＋`--mode validate` |
| K8s連携 | Ingress NGINX、NGINX Gateway Fabric | Envoy Gateway、Istio、コントロールプレーン生態系 |

### 5.2 どちらを選ぶか

「静的なプロキシ1台でTLS終端と静的ファイル、簡単なルーティング」ならnginxの設定負担が軽くなります。「マルチテナントのルーティング、頻繁に変わるエンドポイント（EDS）、サーキットブレーカー・アウトライア検出・トレースをプロキシで標準化」が必要ならEnvoyとxDS系が合います。両者を併用する構成（エッジnginx＋内部Envoy、またはGateway APIで実装を選ぶ）もよくあります。

```mermaid
flowchart TD
  A["プロキシの要件"] --> B{"エンドポイントが<br/>頻繁に変わるか?"}
  B -->|"はい · xDSが必要"| E["Envoy系<br/>Envoy Gateway · Istio"]
  B -->|"いいえ"| C{"サーキットブレーカー<br/>アウトライア検出が<br/>プロキシ内蔵で必要?"}
  C -->|"はい"| E
  C -->|"いいえ"| D{"TLS終端 · 静的ファイル<br/>簡単な設定を優先?"}
  D -->|"はい"| N["nginx 1.30<br/>Ingress NGINX · NGF"]
  D -->|"いいえ"| E
```

### 5.3 設定反映：reload vs xDS

nginxのreloadは新しい設定を読むワーカーを立て、古いワーカーは接続が終わり次第下ろします。設定が壊れていても古いワーカーが生きている限りサービスは維持されますが、`worker_shutdown_timeout`を置かないと長寿命の接続（SSE・WebSocket・大きなアップロード）が古いワーカーを掴んでメモリを残します。[SSE vs WebSocketのリアルタイム設計](/ja/posts/sse-vs-websocket-realtime-design/)で扱ったストリーム経路は特に長く残ります。

EnvoyはxDSでエンドポイントとクラスタをホット更新します。EDSバッチ更新中にロードバランサを再構築し続けるコストは1.38.0のマージ（coalesced rebuild）で減りました。Envoyの`overload_manager`に`cpu_utilization`（CONTAINERモード）や`cgroup_memory`モニタを置き、`stop_accepting_requests`を付けておくと、CPUが飽和したときに503で素早く背圧をかけられます。1.38.0のcgroup v2対応は自動検出なので、v1とv2のホストを混在させても動く点が実務で大きいものでした。

### 5.4 Kubernetes Gateway APIとの接続

Kubernetesでプロキシを使うなら、IngressからGateway APIへ移る流れが定着しました。HTTPRouteの`timeouts`・`retry`・`backendRefs`のようなポリシーは、nginx実装（NGINX Gateway Fabric）とEnvoyベースの実装（Envoy Gateway）がそれぞれ解釈するので、同じYAMLでも動作が同じとは限りません。Gateway APIのリソース関係と実装の選択は[Kubernetes Gateway APIの設計](/ja/posts/kubernetes-gateway-api-design/)で扱ったので、ここではプロキシ側で確認する点だけ挙げます。実装のリトライ既定値が`5xx`だけか`reset`を含むか、アウトライア検出が既定で無効か、HTTP/3がGatewayリスナーの`protocol`設定で有効になるかです。

## 6. 運用チェックリストとトラブルシューティング

### 6.1 症状別の対応

| 症状 | 原因 | 対応 |
|---|---|---|
| 502、ログに`upstream prematurely closed connection ...` | idle-close競合 | nginx `upstream`の`keepalive_timeout`を30秒などに下げ、アプリのアイドルタイムアウトを65～75秒に。リトライは`error timeout`を維持 |
| 504、ログに`upstream timed out ... while reading response header` | `proxy_read_timeout`（60秒）超過 | そのlocationだけ伸ばし、アプリ・クライアントのタイムアウトより短く |
| 502、ログに`no live upstreams` | 全サーバーが`max_fails`に達した | `fail_timeout`調整、ヘルスチェック導入、リトライ回数の制限 |
| 499 | クライアントが先に切った | クライアント・LBのタイムアウトとプロキシのタイムアウトを揃える |
| `worker_connections are not enough` | fd不足 | `worker_rlimit_nofile`・`worker_connections`を上げる |
| HTTP/3が使われない | UDP 443遮断・`Alt-Svc`欠落・`reuseport`重複 | `ss -ulnp`・`curl --http3 -sI`・`nginx -t` |
| `duplicate listen options for 0.0.0.0:443` | 複数ブロックに`reuseport` | 1ブロックだけ残し、他は`listen 443 quic;` |
| 425が繰り返される | 0-RTTで非冪等リクエストを拒否 | 正常動作。再試行は0-RTTではない接続で出る |
| ログ・レート制限がすべてプロキシIP | realip・forwarded未設定、`set_real_ip_from`の不一致 | `$realip_remote_addr`と`$remote_addr`を比較、`internal-proxies`を確認 |
| `ssl_early_data`でCPUが急騰 | CVE-2026-132779 | 1.30.8・1.31.10以上へ |
| Envoy 503＋`x-envoy-overloaded: true` | サーキットブレーカー超過 | `max_requests`（H2）・`max_connections`を確認、`upstream_rq_active_overflow`を監視 |
| Envoy 503（UF/UH） | upstreamの接続失敗・ヘルスチェック失敗 | アウトライア検出・`detect_degraded_hosts`を設定、upstreamの状態を確認 |

### 6.2 診断コマンド

| 目的 | コマンド |
|---|---|
| TIME_WAITの数 | `ss -tan state time-wait \| wc -l` |
| upstreamごとのTIME_WAIT | `ss -tan state time-wait '( dport = :8080 )' \| wc -l` |
| UDPリスナーの確認 | `ss -ulnp 'sport = :443'` |
| nginxのビルドオプション | `nginx -V`（`--with-http_realip_module`、`--with-http_v3_module`、OpenSSLのバージョン） |
| 設定全体の出力・検証 | `nginx -T` / `nginx -t` |
| Alt-Svc応答の確認 | `curl -sI https://api.example.com/ \| grep -i alt-svc` |
| HTTP/3ネゴシエーションの確認 | `curl --http3 -sI https://api.example.com/` |
| Envoyクラスタ統計 | `curl -s localhost:9901/stats \| grep 'cluster.app.'` |
| Envoyオーバーフロー | `counters`で`upstream_rq_active_overflow`・`upstream_rq_pending_overflow`を確認 |

### 6.3 実務チェックリスト12項目

1. nginxを**1.30.9**（stable）以上へ上げる。HTTP/3・0-RTTを使うなら1.31.11でもよい。
2. Envoyは**1.40.2**以上、distrolessなら1.40.2・1.39.6・1.38.9・1.37.11の中から自分のリリース系列に合うパッチへ上げる。
3. `upstream`の`keepalive`は既定値（32 local）を理解し、自分で書くときは`local`と本数を併記する。
4. プロキシupstreamの`keepalive_timeout`（30秒）をアプリのアイドルkeep-alive（65～75秒）より短くする。
5. `proxy_next_upstream_tries`・`proxy_next_upstream_timeout`を明示し、`non_idempotent`は冪等性があるときだけ有効にする。
6. Envoyの`outlier_detection`を明示的に有効にし、HTTP/2 upstreamでは`max_requests`で同時性を制限する。
7. HTTP/3はUDP 443開放・ファイアウォールのレート制限・`reuseport`1回・`Alt-Svc ... always`までを一括で導入する。
8. `ssl_early_data`は既定`off`のままにし、有効にするときは`Early-Data`ヘッダと425応答をアプリと一緒に設計する。
9. `set_real_ip_from`は実際の前段プロキシCIDRだけを並べる。`0.0.0.0/0`は禁止。
10. Spring Boot 4.2では`server.request.header.forwarded.strategy: web-server`と`server.tomcat.remoteip.internal-proxies`の縮小をセットで。
11. `framework`戦略は無条件信頼だと理解し、エッジで`Forwarded`・`X-Forwarded-*`を消して書き直す。
12. ログに`$realip_remote_addr`と`$remote_addr`を並べて残し、502・425・オーバーフローの指標をダッシュボードに置く。

## まとめ

2026年のリバースプロキシ運用の要は、既定値が変わったことを追い、接続が閉じる順序を設計することです。nginx 1.29.7以降はupstream keepaliveが既定で、`proxy_http_version`も1.1です。本番はその既定の上で**プロキシが先に閉じる**ように作り（keepalive_timeout 30秒 < アプリ65～75秒）、`tries`・`timeout`でリトライを束ね、Envoyなら`outlier_detection`と`circuit_breakers`を明示します。HTTP/3はUDP 443・`reuseport`1回・`Alt-Svc always`の順で上げ、0-RTTは冪等リクエストだけを通して425で弾く設計にします。最後にXFFの信頼境界をエッジ・プロキシ・アプリの3か所で締め、ログとレート制限が本当のクライアントを見るようにします。バージョンは**nginx 1.30.9**、**Envoy 1.40.2**、**Spring Boot 4.2.1**を基準に置けば、この6章の既定値はすべて噛み合います。
