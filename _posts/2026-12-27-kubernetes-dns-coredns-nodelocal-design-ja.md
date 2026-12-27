---
layout: post
title: "Kubernetes DNSとCoreDNSの実務設計：ndots:5、conntrackレース、NodeLocal DNSCache、JVMキャッシュまで"
summary: "Kubernetes DNSの調査経路とndots:5の増幅、conntrack UDPレース、glibcとmuslの差、CoreDNS 1.15の本番Corefile、NodeLocal DNSCache 1.27、JVMのDNSキャッシュまで実務目線で整理します。"
image: /img/og/kubernetes-dns-coredns-nodelocal-design-ja.png
image_alt: "Kubernetes DNSとCoreDNSの実務設計：ndots:5、conntrackレース、NodeLocal DNSCache、JVMキャッシュまで"
category: 開発
lang: ja
ref: kubernetes-dns-coredns-nodelocal-design
permalink: /ja/posts/kubernetes-dns-coredns-nodelocal-design/
---

<dl class="facts">
  <div><dt>CoreDNS</dt><dd>1.15.0</dd></div>
  <div><dt>NodeLocal DNS</dt><dd class="long">1.27.1</dd></div>
  <div><dt>既定の ndots</dt><dd>5</dd></div>
  <div><dt>JVM TTL 既定</dt><dd class="long">30<small>s</small></dd></div>
</dl>

Kubernetesで外部APIを1回呼ぶと、Pod内の名前解決ライブラリ、ノードのconntrack、CoreDNS、上位DNS、そしてJVMのアドレスキャッシュとHTTPコネクションプールまで、五つの層を通ります。どれか一つが噛み合わないだけで症状は似たものになります。「たまに5秒止まる」「ローリングアップデート後も古いPodに届く」「Alpineにしたらピーク時に`EAI_AGAIN`が出る」。こうした障害は数秒から数十分続きます。逆に五つの層が揃っていれば、DNSはただのインフラになります。

この記事の基準バージョンは**CoreDNS 1.15.0**（2026-10-21）、**Kubernetes 1.38**（2026-12-16、アドオンのマニフェストが`coredns:v1.15.0`と`k8s-dns-node-cache:1.27.1`を固定）、**NodeLocal DNSCache 1.27.1**イメージ、**OpenJDK 25/26**（JDK 24でSecurity Managerが廃止された後の既定値）です。CoreDNS 1.15.0にはDNS-over-QUICのアップストリーム（`quic://`）、`-log-format=json`による構造化クエリログ、アップストリーム無応答時のSERVFAILキャッシュなど運用を変える変更と、Go 1.27.3によるセキュリティ修正が入っています。NodeLocal DNSCacheはリポジトリが`kubernetes-sigs/node-local-dns`に移り、タグは`1.27.2`まで進みましたが、レジストリにプロモートされたイメージはまだ`1.27.1`です（5章）。

本稿は、1章でPodの`/etc/resolv.conf`と`ndots:5`がクエリをどう増やすか、2章でconntrack UDPレースとLinuxカーネルの修正、3章でglibcとAlpine muslの違い、4章でCoreDNS 1.15の本番Corefileとメトリクス、5章でNodeLocal DNSCacheの仕組みとリリース状況、6章でJVMのDNSキャッシュ・Keep-Aliveの落とし穴とチェックリスト12項目を扱います。終了順序は[Graceful Shutdownの実務設計](/ja/posts/graceful-shutdown-design/)、タイムアウトとプールは[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)、gRPCのDNSベース負荷分散は[gRPCの本番設計](/ja/posts/grpc-production-design/)、DNS egressを絞るネットワークポリシーは[Kubernetes NetworkPolicyとCilium](/ja/posts/kubernetes-networkpolicy-cilium-ebpf-design/)にまとめています。

1. PodのDNS調査経路と`ndots:5`の増幅 — kubeletが作るresolv.conf、検索ドメインの増幅、減らし方
2. conntrack UDPレースとLinuxカーネルの変化 — 同じ5-tuple、4.7・4.19・5.6・5.10、診断カウンタ
3. glibcとAlpine musl — リゾルバのオプション、検索パスのフォールバック、search長の上限、TCPフォールバック
4. CoreDNS v1.15の本番Corefile設計 — 1.15の変更点、`forward`・`cache`・`kubernetes`、メトリクス
5. NodeLocal DNSCacheのアーキテクチャと移管状況 — NOTRACK、`kube-dns-upstream`、1.27.xタグとイメージのプロモーション
6. JVMのDNSキャッシュ・Keep-Aliveの落とし穴と実務チェックリスト12項目

## 1. PodのDNS調査経路と`ndots:5`の増幅

### 1.1 kubeletがPodごとに作る`/etc/resolv.conf`

既定の`dnsPolicy: ClusterFirst`（未指定時の既定）のPodには、kubeletが次のようなファイルを作ります。

```
nameserver 10.96.0.10
search default.svc.cluster.local svc.cluster.local cluster.local
options ndots:5
```

- `nameserver`は`kube-dns`という名前のServiceのClusterIPです。kubeletの`--cluster-dns`の値であり、CoreDNSのPod IPではありません。
- `search`は`<Podのネームスペース>.svc.<cluster-domain>`、`svc.<cluster-domain>`、`<cluster-domain>`の順に、ノードの`/etc/resolv.conf`にある検索ドメインを後ろに付けたリストです。
- `options ndots:5`はkubeletのコードの`defaultDNSOptions`です。クラスタDNSの既定値が5になっています。

`dnsPolicy`と`dnsConfig`のマージ規則は、kubeletの`appendDNSConfig`と`mergeDNSOptions`にそのまま表れています。

| 項目 | マージの仕方 | 上限 |
|---|---|---|
| `dnsConfig.nameservers` | 基本のリストの**後ろに追加**（重複除去） | 最大3個、超過分は切り捨て |
| `dnsConfig.searches` | 基本の検索リストの**後ろに追加**（重複除去） | 最大32個、合計2,048文字。253文字を超える項目は除外し、合計が2,048文字を超えると**末尾から**切り捨て |
| `dnsConfig.options` | 名前単位で上書き — Podの値が勝つ | `ndots: "2"`を渡すとノード既定の`ndots:5`を置き換え |

検索リストが上限を超えると、kubeletは警告ログを出し、PodにWarningイベント`DNSConfigForming`（「Search Line limits were exceeded, some search paths have been omitted…」）を付けます。末尾に追加されるホスト側の検索ドメインから切られる点を覚えておきましょう。`dnsConfig.options`の`ndots`は数値ではなく文字列で指定します。

| `dnsPolicy` | nameserver | search | 使いどころ |
|---|---|---|---|
| `ClusterFirst`（既定） | kube-dns ClusterIPのみ | クラスタ検索ドメイン＋ノード検索ドメイン | 通常のPod |
| `ClusterFirstWithHostNet` | 同上 | 同上 | `hostNetwork: true`のPod |
| `Default` | ノードのresolv.conf | ノードのresolv.conf | ノードのリゾルバをそのまま使う場合 |
| `None` | `dnsConfig`のみ | `dnsConfig`のみ | 検索リストの順序を自分で決める場合（1.4節） |

### 1.2 `ndots:5`が1回の呼び出しを8回のクエリにする

`resolv.conf(5)`の`ndots:n`は「名前にドットがn個より少なければ**検索ドメインを付けて先に**試し、n個以上ならそのまま絶対名として先に試す」という意味です。既定は1ですが、Kubernetesは5に上げます。短いサービス名`order-service`や`order-service.default`が数回のクエリで`order-service.default.svc.cluster.local`に届くようにするためです。

その代償は外部名に出ます。`api.example.com`はドットが2個で5より少ないため、PodのリゾルバはAとAAAAを同時に送りながら、次の順に名前を試します。

| 順 | 問い合わせ名（A・AAAAそれぞれ） | 応答する側 | 結果 |
|---|---|---|---|
| 1 | `api.example.com.default.svc.cluster.local` | CoreDNS `kubernetes`プラグイン（権威応答） | NXDOMAIN |
| 2 | `api.example.com.svc.cluster.local` | CoreDNS `kubernetes`プラグイン（権威応答） | NXDOMAIN |
| 3 | `api.example.com.cluster.local` | CoreDNS `kubernetes`プラグイン（権威応答） | NXDOMAIN |
| 4 | `api.example.com.` | CoreDNS `forward` → 上位DNS | 実際の応答 |

名前4個×A・AAAAで**クエリ8個**、うち前の3個の名前（クエリ6個）は`cluster.local`が権威ゾーンなのでNXDOMAINが保証されます。`s3.ap-northeast-2.amazonaws.com`（ドット3個）や`api.stripe.com`（ドット2個）も同じく検索パスを先に通ります。`dnsConfig.searches`に検索ドメインを30個入れると名前31個×2＝クエリ62個（理論上限の32個なら66個）まで増えます。ドットが5個以上の名前（`a.b.c.d.e.example.com`）だけがすぐ絶対クエリになります。

誤解しやすいのは、このNXDOMAIN 6個がすべてCoreDNSの`kubernetes`プラグインの権威応答でクラスタ内に閉じる点です。**上位DNSには出ていかない**ので、外部DNS事業者の課金やパブリックリゾルバのレート制限は増えません。コストはCoreDNSのQPSとPodの名前解決レイテンシに返ってきます。Podが外部名を毎秒数千回引くワークロードなら、この増幅がCoreDNSのレプリカ数とCPUを決めます。

### 1.3 調査経路の全体像

```mermaid
flowchart TB
  APP["アプリケーション<br/>getaddrinfo()"] --> RES["/etc/resolv.conf<br/>ndots:5 · search 3件"]
  RES -->|"ドット5個未満"| SRCH["検索ドメインを展開<br/>ns.svc.cluster.local → svc → cluster.local"]
  SRCH -->|"NXDOMAIN"| NEXT["次の候補を試す"]
  NEXT --> SRCH
  SRCH -->|"名前が確定"| DNS["kube-dns ClusterIP<br/>10.96.0.10:53"]
  RES -->|"ドット5個以上またはFQDN"| DNS
  DNS --> KP["kube-proxy DNAT<br/>CoreDNS Podを選択"]
  KP --> CD["CoreDNS 1.15.0"]
  CD -->|"cluster.local · in-addr.arpa"| K8S["kubernetesプラグイン<br/>Service · EndpointSlice · Pod"]
  CD -->|"その他のドメイン"| FWD["forward /. etc/resolv.conf"]
  FWD --> UP["ノードの上位DNS"]
  UP --> EXT["外部の権威サーバー"]
```

### 1.4 減らす方法 — FQDN、`ndots`、検索リスト

| 方法 | やり方 | 利点と注意点 |
|---|---|---|
| 末尾ドット付きFQDN | `api.example.com.`のように最後の`.`を残す | 検索パスを一切たどらず最も確実。ただしHTTPの`Host`・TLS SNIは元の名前のまま、設定層が末尾ドットを消すと無効 |
| `ndots`を下げる | Pod仕様の`dnsConfig.options`に`ndots: "2"` | コード変更なしでkubeletが既定の5を上書き。ドット0〜1個の名前（`api`など）は依然として検索し、glibcは絶対クエリがNXDOMAINなら検索パスへフォールバックするがmuslはしない |
| 検索リストの先頭に`.` | K8s 1.34でGAのKEP-4427（RelaxedDNSSearchValidation）で`searches`に`.`を許可。基本リストの後ろに追加されるため`dnsPolicy: None`で明示 | 外部名を必ず絶対クエリで先に送る。nameserver・searchesを自分で書く必要があり、サービスの短い名前は後の候補に回る |
| `autopath @kubernetes` | CoreDNSプラグイン、`pods verified`が必要 | クライアントが繰り返す検索をサーバーが代行。NodeLocal DNSCacheと併用すると送信元IPがnode-local-dnsになり動かない（4.5節）。Pod IP再利用時のネームスペース誤判定、Windows Pod非対応、最終応答がNXDOMAINなら効果なし |
| NodeLocal DNSCache | 5章 | Pod→DNSホップからDNAT・conntrackを除去しノードキャッシュを置く。`ndots:5`の増幅そのものは減らさない |

`ndots`を下げる例です。

```yaml
spec:
  dnsPolicy: ClusterFirst
  dnsConfig:
    options:
      - name: ndots
        value: "2"
```

`ndots: "2"`は`order-service.default`（ドット1個）や`order-service`（ドット0個）には影響しません。どちらも2未満なので検索パスを先に試し、最初の候補で当たります。一方`api.example.com`（ドット2個）は2以上なので絶対クエリが先に出て、NXDOMAINでないため検索パスをやり直しません。`ndots: "1"`まで下げると`order-service.default`（ドット1個）も絶対名として先に出て失敗するので、`service.namespace`の省略名を使うチームでは2が安全な下限です。外部呼び出しが多いPodはこの一行とFQDNを併用し、さらに3章のmuslの制約が重ならないことを確認しましょう。イメージ選択の基準は[Spring Boot Dockerイメージ最適化](/ja/posts/spring-boot-docker-image-optimization/)にあります。

## 2. conntrack UDPレースとLinuxカーネルの変化

### 2.1 同じ5-tupleの二つのクエリが別々のCoreDNSへ行く

名前を1つ解決するとき、glibcもmuslもAとAAAAのクエリを**同時に**送ります。glibcは2.9から既定で並列です（`single-request`が無効にします）。そして二つのクエリは**同じUDPソケット**を使います。つまり送信元IP・送信元ポート・宛先（ClusterIP）・宛先ポート53・UDPがすべて同じです。

kube-proxyのiptablesモードはClusterIP:53宛ての通信を確率分散ルール（`-m statistic --mode random --probability …`）でCoreDNSエンドポイントの一つにDNATします。conntrackにまだ確定していない二つのパケットは、それぞれ独立にこのルールを通るので、AクエリはCoreDNS Pod Aへ、AAAAクエリはCoreDNS Pod Bへ行くことがあります。すると二つのconntrackエントリは元方向のタプルが同じで、応答方向のタプルだけが異なります。

順序で描くとこうなります。

```mermaid
sequenceDiagram
    participant Pod as Podリゾルバ
    participant KP as kube-proxy DNAT
    participant CT as nf_conntrack
    participant A as CoreDNS Pod A
    participant B as CoreDNS Pod B
    Pod->>KP: Aクエリ api.example.com 同じソケット同じ5-tuple
    KP->>CT: 未確定エントリ1を作成しDNATでAへ
    Pod->>KP: AAAAクエリ 同じソケット同じ5-tuple
    KP->>CT: 未確定エントリ2を作成しDNATでBへ
    CT-->>CT: エントリ1のconfirmが成功
    CT-->>CT: エントリ2のconfirmが衝突し5.6未満ではドロップ
    A-->>Pod: A応答が到着
    Pod->>Pod: AAAA応答を待ち5秒タイムアウト後に再送
    Note over CT: 5.6以上はclash_resolveで吸収し応答方向のみ1秒保持
```

conntrackは最初のパケットが`NF_IP_PRI_CONNTRACK`（-200）を通るときに未確定のエントリを作り、-100でDNATを適用し、最後のフック`__nf_conntrack_confirm()`で初めてテーブルに入れます。二つのパケットがほぼ同時にこの確定点に到達すると、片方が衝突を見て`nf_ct_resolve_clash()`を呼びます。ドロップされるとクライアントは`timeout`（glibcの既定5秒）を待ってから再送します。長く「KubernetesのDNSが5秒止まる」として知られた現象の正体がこのレースでした。

### 2.2 カーネルはいつから衝突を解決したか

| カーネル | 変更 | 効果 |
|---|---|---|
| 4.7 | NATのない同一タプルの衝突を既存エントリにマージ | DNATのない経路 |
| 4.19 | DNAT結果まで同じ衝突をマージ | 二つのパケットが同じCoreDNSに行った場合 |
| 5.6 | `6a757c07e51f` "netfilter: conntrack: allow insertion of clashing entries" | 元方向だけ衝突し応答方向が一意なら、敗者を**応答方向のみ**に挿入し`IPS_FIXED_TIMEOUT \| IPS_NAT_CLASH`を付けて**1秒**で失効。`conntrack -L`には見えず、`drop`もしない |
| 5.10 | 衝突解決専用カウンタ`clash_resolve`を分離 | `insert_failed`は解決できず実際にドロップした場合のみ増加 |

ディストリビューションのカーネルはこの修正をバックポートしているので、`uname -r`だけで判断せず、下のカウンタを直接読むべきです。なおTCPは`allow_clash`を使わず、このマージの対象になりません。

### 2.3 5.6以上ならレースは終わりか — それでも残る二つ

カーネル5.6以上でドロップは消えますが、NodeLocal DNSCacheが依然として価値を持つ理由が二つ残ります。

1. **conntrackテーブルの容量。** 応答を受け取ったUDP DNSエントリも`nf_conntrack_udp_timeout`（既定30秒）の間テーブルに残ります。双方向の通信が検知されたストリームは`nf_conntrack_udp_timeout_stream`（既定120秒）を使います。毎秒多くのクエリを出すノードでは、テーブルが「直近30秒分のクエリ」で埋まり、`nf_conntrack_max`に近づくと`early_drop`と挿入失敗が始まります。ノードあたり数万件のDNSエントリがconntrackを占める計算です。
2. **DNATと衝突解決の処理そのもの。** すべてのクエリでconntrackエントリを作り、NATルールを評価し、衝突すれば1秒だけ生きる隠れたエントリをもう一つ作ります。NodeLocal DNSCacheのドキュメントの「conntrackレースを減らし、UDP DNSエントリがテーブルを埋めるのを防ぐ」という文は、まさにこの二つを指しています。

### 2.4 診断 — `conntrack -S`と`/proc/net/stat/nf_conntrack`

conntrack-toolsがあればCPU別の統計をすぐ見られます。

```bash
sudo conntrack -S
# cpu=0  found=... insert_failed=0 drop=0 early_drop=0 error=0 search_restart=0 clash_resolve=0
# cpu=1  ...
sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max
sysctl net.netfilter.nf_conntrack_udp_timeout net.netfilter.nf_conntrack_udp_timeout_stream
```

ツールがなければ`/proc/net/stat/nf_conntrack`の1行目が列名です。5.10以上には`clashres`列があります。

```bash
head -1 /proc/net/stat/nf_conntrack
# entries  clashres  found  new  invalid  ignore  delete  chainlength  insert  insert_failed  drop  early_drop  icmp_error ...
```

| カウンタ | 5.10以上の意味 | 5.10未満の意味 |
|---|---|---|
| `clash_resolve`（`clashres`） | マージや応答方向のみの挿入で**解決した**衝突の数 | なし |
| `insert_failed` | 解決できずパケットを**ドロップ**した場合のみ増加 | マージで解決した衝突も含めて増加 |
| `drop` | conntrackが捨てたパケット | 同じ |
| `early_drop` | テーブルが満杯で古いエントリを追い出した回数 | 同じ |

`clash_resolve`が増え続け`insert_failed`が平坦なら、カーネルがレースを解決しています。5.10以上でも`insert_failed`がDNSタイムアウトと一緒に増えるなら、上位障害、`nf_conntrack_max`不足、パケット損失など別の原因を見ます。`dmesg -T | grep -i conntrack`で「table full」も確認しましょう。

### 2.5 リゾルバのオプションはいつ使うか

glibcにはこのレースを避けるオプションがあります。

- `options single-request`：Aの応答を待ってからAAAAを送ります。往復1回分遅くなりますが、同じ5-tupleの衝突が消えます。
- `options single-request-reopen`：2回目のクエリの前にソケットを閉じて新しく開き、別の送信元ポートで送ります。5-tupleが変わります。
- `options use-vc`：DNSをTCPだけで送ります。ハンドシェイクが順序を強制します。

カーネル5.6以上（またはバックポート済み）では、これらのオプションはドロップ防止のためには不要で、むしろ遅延とクエリ数を増やします。本当に役立つのは5.6未満のカーネルや、AとAAAAを交互に落とす中間装置のある環境です。逆に**Alpineのmuslはこの三つを一切読みません**。次の章で扱います。

## 3. glibcとAlpine musl — リゾルバの落とし穴

### 3.1 同じresolv.conf、違うリゾルバ

Pod内で名前を解決する主体は言語・ランタイムによって異なります。JVM（`InetAddress`）、Python、Nodeの`dns.lookup`、ほとんどのCプログラムはlibcの`getaddrinfo()`を使います。静的リンクされたGoバイナリはlibcを通らず`/etc/resolv.conf`を自分で読みます。gRPC C-coreやNodeの`dns.resolve`はc-aresを使います。ですから「どのリゾルバがこのPodのDNSを処理しているか」を先に確かめる必要があり、ベースイメージがAlpineならlibcがmuslである点がすぐ問題になります。

### 3.2 glibcの既定値とオプション

- 既定値：`ndots` 1（上限15で黙って切られる）、`timeout` 5秒（RES_TIMEOUT、上限30）、`attempts` 2（RES_DFLRETRY、上限5）。
- 検索リストの長さ：glibc 2.25以前は6ドメイン・256文字の制限がありましたが、2.26から制限はありません。ただしglibc 2.28には255文字を超える検索パスで`abort()`する既知の問題があり、kubeletは253文字（`DNS1123SubdomainMaxLength`）を超える項目を捨てます。
- A・AAAAの並列問い合わせは2.9から既定です。前述の`single-request`、`single-request-reopen`（2.9+）、`use-vc`（2.14+）が制御します。
- `no-aaaa`（2.36+）はAAAAクエリをAクエリに変えてIPv6のない環境でクエリ数を減らす診断用オプションです。EDNS0・DNSSEC検証と互換性がないので本番の既定値にはしないでください。
- 候補名がSERVFAILやタイムアウトしても、glibcは次の候補名や次のnameserverを試し続けます。

### 3.3 musl（Alpine）— 何が違うか

| 項目 | glibc（Debian・Ubuntu・Distroless） | musl（Alpine） |
|---|---|---|
| 読むオプション | `ndots`、`timeout`、`attempts`、`single-request`、`single-request-reopen`、`use-vc`、`rotate`、`no-aaaa`、`edns0`など | **`ndots`、`timeout`、`attempts`のみ**。他は無視 |
| A・AAAAクエリ | 2.9から並列、同じソケット。直列にするオプションあり | 同じソケットで並列。直列にするオプションなし |
| ドットが`ndots`以上の名前 | 絶対名を先に問い合わせ、失敗すれば検索パスへ**フォールバック** | 絶対名のみ。**フォールバックしない** |
| NXDOMAIN以外の失敗 | 記録して次の候補・サーバーへ進む | 最初のタイムアウト・SERVFAILで即`EAI_AGAIN` |
| 検索リストの長さ | 2.26から無制限（2.28の255文字バグに注意） | **256文字を超える`search`行は丸ごと無視** |
| DNS over TCP | 対応 | **musl 1.2.4（Alpine 3.18）から**。以前のイメージは512バイト超の応答で失敗 |
| EDNS0 | `edns0`オプション | 非対応（クエリにEDNS0を載せないため、大きな応答はTCビット→TCPフォールバック頼り） |
| nameserverが複数 | 上から順に試す | 最大3個に**並行して**問い合わせ、最初の応答を採用 |
| DNSSEC ADビット | `trust-ad`オプション（既定オフ） | 常にオン |

AlpineのPodでよく見る障害は三つです。

1. **長い`search`行が丸ごと無視される。** 既定の三つのドメイン（`default.svc.cluster.local svc.cluster.local cluster.local`）は約55文字で余裕があります。しかし`dnsConfig.searches`で社内ドメインをいくつか足して256文字を超えると、muslは`search`行を捨て、`order-service`のような短い名前をNXDOMAINにします。kubeletの上限2,048文字とは無関係のmusl固有の上限です。
2. **NXDOMAIN以外の失敗で止まる。** UDPクエリがconntrackレース（2章）やドロップで消えると、muslは`single-request*`のような回避策もなくすぐ`EAI_AGAIN`を返します。最初の名前が失敗するだけで検索全体が終わるので、他のリゾルバより障害に弱くなります。
3. **古いAlpineイメージで大きな応答が失敗する。** musl 1.2.4（Alpine 3.18）未満はDNS over TCPのフォールバックがなく、Headless ServiceのPod IPが多いときやTXT・SRV応答が512バイトを超えるとき、切り詰められた応答をそのまま失敗とします。`ldd --version`でmuslのバージョンを確認してください。

```
$ ldd --version | head -1
musl libc (x86_64) 1.2.4
$ cat /etc/alpine-release
3.18.12
```

### 3.4 診断コマンド

```bash
# Podが実際に受け取ったresolv.confとsearch行の長さ
kubectl exec deploy/api -- cat /etc/resolv.conf
kubectl exec deploy/api -- sh -c 'awk "/^search /{print length(\$0)}" /etc/resolv.conf'
# 同じ名前をOSリゾルバで直接引く
kubectl exec deploy/api -- getent hosts api.example.com
# libcの確認（Alpineならmusl）
kubectl exec deploy/api -- ldd --version
# kubeletが検索リストを切ったか
kubectl get events --field-selector reason=DNSConfigForming
```

`getent hosts`は通るのにアプリケーションが失敗するなら、そのアプリはlibcではなく独自のリゾルバ（Goのpure-Goリゾルバ、c-ares、NettyのTTL対応リゾルバなど）を使っている可能性が高いです。CoreDNSのクエリログ（`log . { class denial error }`、1.15の`-log-format=json`）で問い合わせ名とRCODEを並べて見ると、どこで止まるかがすぐ分かります。

### 3.5 ベースイメージの選択

外部ドメインを多く呼びながらAlpineを使うなら、末尾ドット付きFQDNまたは`ndots: "2"`、`search`行を256文字未満に保つこと、可能ならNodeLocal DNSCache（5章）の三つを一緒に適用します。コードや設定を変えにくいレガシーサービスなら、glibcベースのDebian slim・Distroless・Chainguardイメージに移るほうが速いです。イメージサイズ・レイヤー・AOTキャッシュの選び方は[Spring Boot Dockerイメージ最適化](/ja/posts/spring-boot-docker-image-optimization/)に表でまとめています。

## 4. CoreDNS v1.15の本番Corefile設計

### 4.1 既定のCorefileを読む

Kubernetesがインストールする既定のCorefileは次のとおりです（Kubernetesドキュメント準拠、アドオンのマニフェストも同じ形）。

```
.:53 {
    errors
    health {
        lameduck 5s
    }
    ready
    kubernetes cluster.local in-addr.arpa ip6.arpa {
        pods insecure
        fallthrough in-addr.arpa ip6.arpa
        ttl 30
    }
    prometheus :9153
    forward . /etc/resolv.conf
    cache 30
    loop
    reload
    loadbalance
}
```

- `errors`はエラーをログに、`health`は`:8080/health`を、`ready`は`:8181/ready`を開きます。`lameduck 5s`は終了直前にunhealthyとして5秒待ってから落ちるという意味です。
- `kubernetes cluster.local in-addr.arpa ip6.arpa`はクラスタゾーンの権威応答（Service・EndpointSlice・Podレコード）を担当します。`pods insecure`はkube-dns互換モードで、問い合わせ名に埋め込まれたIPを検証せずそのままAレコードとして返します。ワイルドカードTLS証明書と組み合わさると悪用されうるので、Podレコードを使わないなら`pods disabled`を推奨します。`ttl 30`は応答TTLの上限（0〜3600、既定5）です。`fallthrough in-addr.arpa ip6.arpa`は該当する逆引きゾーンがなければ次のプラグイン（`forward`）に渡します。
- `prometheus :9153`は`/metrics`を開きます。`cache 30`は応答を最大30秒キャッシュします（レコードTTLが短ければそのTTL）。`forward . /etc/resolv.conf`はクラスタ外の名前をノードの上位DNSへ渡します。
- `loop`は起動時にランダムなHINFOクエリで転送ループを検出し、同じクエリを2回より多く見るとプロセスを止めます。`reload`はCorefileの変更を30秒（±15秒ジッター）ごとに検出して無停止で再適用し、`loadbalance`はA・AAAA・MXレコードの順序をランダムにします。

Corefileに書く順番は実行順ではありません。実行順はCoreDNSの`plugin.cfg`で固定され、リクエスト経路では`errors` → `log` → `loadbalance` →（`rewrite`・`autopath`）→ `cache` → `hosts` → `kubernetes` → `forward` → 応答です。`cache`が`kubernetes`と`forward`の**外側**を包むので、両方の応答がキャッシュされます。

```mermaid
flowchart TB
  Q["DNSクエリ :53"] --> ERR["errors · log"]
  ERR --> LB["loadbalance"]
  LB --> CACHE{"cacheヒット?"}
  CACHE -->|"はい"| ANS["応答を返す"]
  CACHE -->|"いいえ"| K8S{"kubernetesゾーン?<br/>cluster.local · in-addr.arpa"}
  K8S -->|"はい"| KANS["Service · EndpointSlice検索<br/>なければNXDOMAIN、fallthrough"]
  KANS --> ANS
  K8S -->|"いいえ"| FWD["forward /. etc/resolv.conf"]
  FWD --> UP["上位DNS"]
  UP --> ANS
```

### 4.2 基準バージョン — CoreDNS 1.15.0とKubernetes 1.38

| 構成要素 | バージョン | 日付 | この記事での要点 |
|---|---|---|---|
| Kubernetes | `1.38` | `2026-12-16` | アドオンのマニフェストが`coredns:v1.15.0`と`k8s-dns-node-cache:1.27.1`を固定 |
| CoreDNS | `1.15.0` | `2026-10-21` | Go 1.27.3。DoQアップストリーム、JSONログ、SERVFAILキャッシュ、stale・panic修正、CVE 7件 |
| 前のCoreDNS | `1.14.7` | `2026-08-19` | Go 1.26.6。`az-pinned`トポロジー対応Headless Service（#8388）、staleの`prefer_positive`（#8378）、ACME DNS-01（#8310）、HTTP/2転送 |
| NodeLocalイメージ | `1.27.1` | `2026-09-24` | 1.27.2タグ（09-30）はまだレジストリにプロモート前（5.4節） |

CoreDNS 1.15.0のリリースノートで本稿に直結する変更は次のとおりです。

- **DNS-over-QUICアップストリーム** — `forward`に`quic://`を追加（#8474）。RFC 9250フレーミング、クエリごとに双方向ストリーム1本、接続再利用。AXFR・IXFRは`NOTIMP`で拒否。
- **構造化クエリログ** — `-log-format=json`でプロセス全体をJSONログに（#8553）。クエリレコードに`client_ip`、`qname`、`qtype`、`rcode`、バイト数、`duration_seconds`が型付きフィールドで入ります。既定はテキストのままです。
- **アップストリーム無応答時のSERVFAILキャッシュ** — `forward`が応答なしでタイムアウトするとキャッシュに何も残らず、同じクエリのたびに上位のタイムアウトを繰り返していた問題を、既存の`servfail` TTLの範囲でSERVFAILをキャッシュするよう修正（#8629）。
- **cache・staleの安定化** — prefetchのnilポインタpanic（#8512）、質問セクションのない応答はキャッシュしない（#8467）、キャッシュ応答にAAフラグを付けない（#8419）、時間ベースのstale更新を修正（#8587）、`serve_stale verify`に`VERIFY_TIMEOUT`を追加（#8579）。
- **autopath・転送の修正** — autopathの検索パス走査中のnilポインタpanic（#8517）、`forward`のアップストリームホスト名を絶対FQDNとして扱い検索ドメイン解決を防止（#8563）、上位UDPソケットに`IP_RECVERR`を設定（#8628）、DoT接続確立の再試行を制限（#8543）。
- **kubernetesプラグイン** — 複数IPを持つPodの対応（#8635）、メトリクス文書から存在しない`type`ラベルを削除（#8650）。
- **セキュリティ** — Go 1.27.3でビルドされ、CVE-2026-56865・56864・33818・97032・78659・97031・111943などを含みます。

クラスタごとにCoreDNSのバージョンが違うことが多いので、まず`coredns_build_info{goversion=…}`で実バージョンを確認し、これらの修正のために1.15.0以上へ上げることを勧めます。

### 4.3 `forward`プラグイン — アップストリーム選択とヘルスチェック

`forward FROM TO...`の`TO`は最大15個で、スキームなしならUDP、`tls://`はDoT、`https://`はDoH、`quic://`（1.15+）はDoQです。`/etc/resolv.conf`のようなファイルを渡すとそのnameserverを読みます。

| オプション | 既定 | 説明 |
|---|---|---|
| `policy` | `random` | `random`・`round_robin`・`sequential` |
| `health_check` | `0.5s` | エラー後にこの間隔で`. IN NS`を問い合わせ（ネットワークエラー以外は正常扱い）。`max_fails`（既定2）回失敗でダウン |
| `max_concurrent` | なし | 上位への同時クエリ上限。超えると`REFUSED`を返す（同時クエリ1件あたり約2KB） |
| `read_timeout` | `2s` | アップストリーム1件あたりの応答待ち時間 |
| `expire` | `10s` | アイドル接続の失効 |
| `prefer_udp` | オフ | クライアントがTCPでも上位はUDPを先に試す（TCならTCP再試行）。`force_tcp`が優先 |
| `next`、`failover` | なし | 特定のRCODEで次のプラグイン・次の上位へ。`NOERROR`は`failover`に使えない |
| `failfast_all_unhealthy_upstreams` | オフ | 全アップストリームが不健康ならすぐ`SERVFAIL` |

`forward . /etc/resolv.conf`をそのまま使うクラスタでよくある落とし穴があります。ノードの`/etc/resolv.conf`がsystemd-resolvedの`127.0.0.53`を指していると、CoreDNSはそこへ問い合わせ、それが自分自身に戻ってきます。`loop`プラグインが起動時にこれを検出してプロセスを止め、CoreDNSのPodは`CrashLoopBackOff`に陥ります。`forward . 10.x.x.x`のように実際の上位IPを書くか、kubeletの`--resolv-conf`をループバックのないファイルに指定します。

5章のNodeLocal DNSCacheがクラスタドメインのクエリをTCP（`force_tcp`）でCoreDNSに渡すと、CoreDNSが受け取るクエリはTCPです。`forward`に`prefer_udp`を書いておくと、CoreDNSの上位クエリはUDPで出て、応答が大きいときだけTCPに再試行します。

### 4.4 `cache`プラグイン — TTL、`serve_stale`、`servfail`

`cache 30`の30は「最大30秒」です。レコードTTLが10秒なら10秒しかキャッシュせず、`cache 600`でも30秒のレコードを600秒に延ばしません。最小キャッシュ時間は既定5秒（`success`・`denial`の`MINTTL`）です。既定の容量はキャッシュ種別ごとに256シャード×39件＝9,984件（最小1,024件）で、満杯になるとTTLに関係なくランダムに追い出します。

| ディレクティブ | 役割 | 推奨 |
|---|---|---|
| `cache 30` | 全応答のTTL上限 | 既定維持。レコードTTLが短ければそちらが優先 |
| `success 9984 30` / `denial 9984 5` | 成功応答／NXDOMAIN・NODATAキャッシュの容量と上限 | 既定値 |
| `prefetch 2 10s 10%` | 人気の名前（TTLの10%以下で10秒間隔2回以上）を期限前に先読み | QPSの高い名前 |
| `serve_stale 1h immediate` | 上位障害中に期限切れの応答をTTL 0で返し、裏で更新 | CoreDNSの手前の障害を隔離。`verify 100ms`で検証待ち時間を制限 |
| `servfail 5s` | SERVFAILをキャッシュする時間（既定5秒、最大5分、0で無効） | 既定維持。1.15から上位無応答で作られたSERVFAILもキャッシュ |
| `disable success\|denial [ZONES]` | 特定ゾーンのキャッシュを無効化 | デバッグ用 |
| `keepttl` | 残りTTLではなく元のTTLを返す | 権威サーバーでない限り非推奨（下流が古い応答を使う） |

`serve_stale`は「CoreDNSが上位に届かないとき」のための仕組みで、削除されたPodのIPを返し続けろという意味ではありません。TTL 0で返すので、クライアントは次のクエリでまた尋ね、更新が成功するまで期限切れの応答がTTL 0で続きます。JVMのようにアドレスを別にキャッシュするクライアントのTTL設定（6章）と併せて見ます。

### 4.5 本番Corefileの例

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: coredns
  namespace: kube-system
data:
  Corefile: |
    .:53 {
        errors
        health {
            lameduck 5s
        }
        ready
        kubernetes cluster.local in-addr.arpa ip6.arpa {
            pods disabled
            fallthrough in-addr.arpa ip6.arpa
            ttl 30
        }
        prometheus :9153
        forward . /etc/resolv.conf {
            prefer_udp
            max_concurrent 1000
        }
        cache 30 {
            success 9984 30
            denial 9984 5
            prefetch 2 10s 10%
            serve_stale 1h immediate
            servfail 5s
        }
        loop
        reload
        loadbalance
    }
    corp.internal:53 {
        errors
        cache 30
        forward . 10.0.0.53 10.0.1.53
    }
```

- `pods disabled`はPod IPベースのAレコード（`1-2-3-4.ns.pod.cluster.local`）を配信しないという意味です。kube-dns互換やSSL証明書の用途で必要なら`pods insecure`（互換）か`pods verified`（Podキャッシュを保持、メモリ増）を使います。
- `ready`を使うなら、DeploymentのreadinessProbeを`httpGet: /ready`（8181）、livenessProbeを`/health`（8080）に向けます。`lameduck 5s`と終了順序は[Graceful Shutdownの実務設計](/ja/posts/graceful-shutdown-design/)と一緒に設計します。
- `corp.internal:53`のような別サーバーブロックを置けば、そのゾーンだけ社内DNSへ渡せます。
- クエリログが要るときは`log . { class error }`から始めます。`class denial`を有効にすると`ndots:5`の増幅でNXDOMAINログが数倍に膨らみます。1.15では起動引数`-log-format=json`でフィールド化されたログを出せます。
- `autopath @kubernetes`はリクエスト元PodのIPから検索パスを作るので`pods verified`が必要で、CoreDNSがクライアントIPを見る必要があります。NodeLocal DNSCacheを有効にするとCoreDNSに見える送信元IPがnode-local-dnsのPodになるためautopathは動きません（通常はNodeLocalを選びます）。Pod IPがすぐ別ネームスペースのPodに再利用されるタイミングでは誤った検索パスを作ることがあり、Windows Podも非対応です。

### 4.6 可観測性 — どのメトリクスを見るか

| メトリクス | ラベル | 見方 |
|---|---|---|
| `coredns_dns_requests_total` | `server` `zone` `view` `proto` `family` `type` | QPS、A・AAAAの比、UDP・TCPの比 |
| `coredns_dns_responses_total` | `rcode` `plugin`（＋上の共通） | NXDOMAIN比率（`ndots`増幅）、SERVFAIL、REFUSED（`max_concurrent`） |
| `coredns_dns_request_duration_seconds` | `server` `zone` `view` | p95・p99レイテンシ（1.15で文書の`type`ラベル削除、#8650） |
| `coredns_cache_hits_total`、`coredns_cache_requests_total` | `type` `zones` | ヒット率＝`hits_total / requests_total`。`coredns_cache_misses_total`は非推奨 |
| `coredns_cache_entries` | `type` | 9,984の上限への接近 |
| `coredns_cache_served_stale_total` | `zones` | 上位障害中のstale応答数 |
| `coredns_proxy_healthcheck_failures_total` | `proxy_name` `to` `rcode` | アップストリーム別ヘルス失敗。`coredns_forward_healthcheck_failures_total`は非推奨 |
| `coredns_proxy_request_duration_seconds` | `proxy_name` `to` `rcode` | アップストリーム別レイテンシ |
| `coredns_forward_healthcheck_broken_total` | — | 全アップストリーム不健康（ランダム送信） |
| `coredns_kubernetes_dns_programming_duration_seconds` | `service_kind` | Service作成→DNS反映のSLI |
| `coredns_build_info` | `version` `revision` `goversion` | クラスタ間のCoreDNSバージョン乖離 |

```promql
# rcodeの分布
sum by (rcode) (rate(coredns_dns_responses_total[5m]))
# キャッシュヒット率
sum(rate(coredns_cache_hits_total[5m]))
  / sum(rate(coredns_cache_requests_total[5m]))
# アップストリーム別p95レイテンシ
histogram_quantile(0.95,
  sum by (le, to) (rate(coredns_proxy_request_duration_seconds_bucket{proxy_name="forward"}[5m])))
```

NXDOMAINが急に増えたら、まずどの名前が繰り返されているかをログで見て、新しくデプロイされたアプリが外部ドメインを短い名前で呼んでいないか確認します。`coredns_kubernetes_dns_programming_duration_seconds`はKubernetes SIG Scalabilityが定義したDNSプログラミング遅延のSLIで、Service・EndpointSliceの反映遅延のアラートに使えます。パイプラインとSLOアラート設計は[構造化ログとメトリクス設計](/ja/posts/structured-logging-and-metrics-design/)・[SLOとバーンレートアラート](/ja/posts/slo-alerting-burn-rate-alertmanager-design/)にまとめています。

## 5. NodeLocal DNSCacheのアーキテクチャと移管状況

### 5.1 設計 — NOTRACKでDNATを飛ばし、同じノードで答える

NodeLocal DNSCache（KEP-1024、v1.18からStable）は、ノードごとにDNSキャッシュエージェントをDaemonSetで起動し、PodのDNSクエリが別ノードのCoreDNSへ渡らず同じノードで答えを受けるようにします。動作の仕組みが少し独特です。

1. DaemonSetは`hostNetwork: true`、`priorityClassName: system-node-critical`で起動し、ノードに`nodelocaldns`というダミーインターフェースを作ってリンクローカルIP（通常`169.254.20.10`、推奨帯域は`169.254.0.0/16`またはIPv6の`fd00::/8`）を付けます。kube-proxyがiptablesモードなら、このダミーに**kube-dns ClusterIPも**付けます。
2. node-cacheはiptablesの`raw`テーブルPREROUTING/OUTPUTにローカルIPの53番ポートへ向かう（から来る）パケットを`NOTRACK`にするルールを追加し、filterテーブルINPUT/OUTPUTに`ACCEPT`を入れます。NOTRACKが付いたパケットはconntrackに追跡されず、conntrackなしではNAT（DNAT）も適用されません。そのためkube-proxyのClusterIP DNATルールを**飛ばして**、宛先がClusterIPのまま残ります。
3. ClusterIPがダミーインターフェースに付いているので、カーネルはそのアドレスをローカル宛てとみなし、ClusterIP:53で待ち受けるnode-local-dnsがパケットを受け取ります。Podは`--cluster-dns`（ClusterIP）をそのまま使います。kube-proxyがIPVSモードのときはIPVSがClusterIPを占有しダミーに付けられないので、node-local-dnsはリンクローカルIPだけを待ち受け、kubeletの`--cluster-dns`をそのIPに変える必要があります。
4. キャッシュにないとき、クラスタドメイン（`cluster.local`など）のクエリは、同じCoreDNS Podを選ぶ二つ目のService**`kube-dns-upstream`**のClusterIPへ**`force_tcp`**で渡します。このClusterIPはDNATの対象なのでkube-proxyが実際のCoreDNS Podへ送り、TCPなので接続が閉じればconntrackエントリもすぐ消えます。
5. クラスタ外の名前（`.`ブロック）はCoreDNSを通らず、ノードの上位DNS（`__PILLAR__UPSTREAM__SERVERS__`）へ直接送ります。

```mermaid
flowchart TB
  POD["Pod<br/>resolv.conf: kube-dns ClusterIP"] --> RAW["raw PREROUTING<br/>NOTRACK · NATを省略"]
  RAW --> NL["node-local-dns DaemonSet<br/>169.254.20.10 · ClusterIP:53"]
  NL -->|"キャッシュヒット"| POD
  NL -->|"cluster.localミス<br/>force_tcp"| UPSVC["kube-dns-upstream Service<br/>kube-proxy DNAT"]
  UPSVC --> CD["CoreDNS 1.15.0<br/>kubernetesプラグイン"]
  NL -->|"外部ドメイン<br/>ノード上位へ直行"| UP["ノードの上位DNS"]
```

この構造の結果をまとめます。

| 項目 | 既定（ClusterIP → CoreDNS） | NodeLocal DNSCache |
|---|---|---|
| Pod→DNSホップ | DNAT後、別ノードのCoreDNSの可能性 | 同じノードのnode-local-dns |
| conntrack | PodごとにUDPエントリを30秒保持、衝突解決の処理 | Pod→キャッシュはNOTRACK（エントリなし）。キャッシュ→CoreDNSはTCP |
| キャッシュ | CoreDNSキャッシュ最大30秒 | ノードキャッシュ（成功30秒・失敗5秒）＋CoreDNSキャッシュ |
| 外部ドメインのクエリ | CoreDNS → 上位 | node-local-dns → ノード上位（CoreDNSを迂回） |
| API watch | CoreDNSがService・EndpointSliceを監視 | node-local-dnsは`kubernetes`プラグインがなく**APIを監視しない**（メモリがクラスタ規模と無関係） |
| `autopath` | 利用可 | 利用不可（クライアントIPがnode-local-dnsに見える） |
| 可観測性 | CoreDNSメトリクス | ノード別`:9253`メトリクス（外部クエリはCoreDNSメトリクスから消える） |
| 運用の複雑さ | 低い | DaemonSet・ダミーインターフェース・iptables・ノード単位のアップグレード |

メモリはノードあたりのキャッシュサイズで決まります。既定の推奨どおり9,984件が埋まると約30MBで、同時クエリ数（`max_concurrent`）の分だけgoroutineのメモリが加わります。上限を低くしすぎて`OOMKilled`になると、コンテナが残したiptablesルールが片付かないまま再起動を待つので、その間そのノードのDNSが一瞬止まります。上限なしで起動してピークを測り、必要ならVerticalPodAutoscaler recommenderの推奨値を使うのが安全です。

### 5.2 実際のマニフェストとインストール

Kubernetes 1.38アドオンの`nodelocaldns.yaml`が使うCorefileは次のとおりです（プレースホルダーはインストール時に置換）。

```
__PILLAR__DNS__DOMAIN__:53 {
    errors
    cache {
        success 9984 30
        denial 9984 5
    }
    reload
    loop
    bind __PILLAR__LOCAL__DNS__ __PILLAR__DNS__SERVER__
    forward . __PILLAR__CLUSTER__DNS__ {
        force_tcp
    }
    prometheus :9253
    health __PILLAR__LOCAL__DNS__:8080
}
in-addr.arpa:53 { ... forward . __PILLAR__CLUSTER__DNS__ { force_tcp } ... }
ip6.arpa:53 { ... forward . __PILLAR__CLUSTER__DNS__ { force_tcp } ... }
.:53 {
    errors
    cache 30
    reload
    loop
    bind __PILLAR__LOCAL__DNS__ __PILLAR__DNS__SERVER__
    forward . __PILLAR__UPSTREAM__SERVERS__
    prometheus :9253
}
```

DaemonSetのnode-cacheコンテナはこの引数で起動します。

```
args: ["-localip", "__PILLAR__LOCAL__DNS__,__PILLAR__DNS__SERVER__", "-conf", "/etc/Corefile", "-upstreamsvc", "kube-dns-upstream"]
image: registry.k8s.io/dns/k8s-dns-node-cache:1.27.1
```

インストール手順はドキュメントどおりで、置換はkube-proxyのモードによって変わります。

```bash
coredns=$(kubectl get svc kube-dns -n kube-system -o jsonpath='{.spec.clusterIP}')
localdns=169.254.20.10

# kube-proxy iptablesモード：ClusterIPをそのまま残す
sed -i "s/__PILLAR__LOCAL__DNS__/$localdns/g; s/__PILLAR__DNS__DOMAIN__/cluster.local/g; s/__PILLAR__DNS__SERVER__/$coredns/g" nodelocaldns.yaml

# kube-proxy IPVSモード：ClusterIPバインドを外し、kubelet --cluster-dns=$localdnsへ変更
# sed -i "s/__PILLAR__LOCAL__DNS__/$localdns/g; s/__PILLAR__DNS__DOMAIN__/cluster.local/g; s/,__PILLAR__DNS__SERVER__//g; s/__PILLAR__CLUSTER__DNS__/$coredns/g" nodelocaldns.yaml

kubectl apply -f nodelocaldns.yaml
```

確認はこうします。

```bash
kubectl -n kube-system get ds node-local-dns
kubectl -n kube-system rollout status ds/node-local-dns
# ノード上：ダミーインターフェースとNOTRACKルール
ip addr show nodelocaldns
iptables -t raw -S PREROUTING | grep 169.254.20.10
# 一時PodからローカルIPへ直接問い合わせ
kubectl run tmp-dns --rm -it --restart=Never --image=busybox:1.36 -- \
  nslookup kubernetes.default.svc.cluster.local 169.254.20.10
```

NetworkPolicyでDNS egressを制限しているクラスタでは注意が必要です。iptablesモードではPodの宛先IPが依然としてkube-dns ClusterIPなので既存のポリシーはそのまま合いますが、IPVSモードやeBPFベースのkube-proxy代替（Ciliumなど）で`--cluster-dns`がリンクローカルIPに変わる構成では、53番ポートにリンクローカルIPの許可を追加します。CiliumのDNSプロキシ・L7ポリシーとの組み合わせは[Kubernetes NetworkPolicyとCilium（eBPF）の実務設計](/ja/posts/kubernetes-networkpolicy-cilium-ebpf-design/)で扱いました。

### 5.3 長所と短所 — いつ有効にするか

- 有効にするサイン：ノードあたりのDNS QPSが高い、CoreDNSのCPU・レプリカが増え続ける、conntrackの`early_drop`やテーブル使用率が高い、DNSのp99テールレイテンシがノード間移動と相関する、大半のノードがWindows以外のLinuxである。
- 有効にする前の確認：`autopath`を使っていないか（併用不可）、CoreDNSメトリクスだけで外部クエリを監視するダッシュボード・アラートがないか（外部クエリはCoreDNSを迂回する）、ノード別のメトリクス収集（`:9253`）が整っているか、ノードのiptables管理権限（NET_ADMIN）があるか。
- アップグレードはDaemonSetのイメージ差し替えです。マニフェストの`rollingUpdate.maxUnavailable`は10%なので、ノードごとに順番に再起動し、その短い間DNSが一瞬切れることがあります。正常終了時のiptablesルール片付けの順序は1.26.8で修正されました（下記）。

### 5.4 移管状況とリリース — タグ1.27.2、プロモーションは1.27.1

2026年末時点のバージョン状況は少し分かりにくいです。リポジトリとタグを直接確認した結果は次のとおりです。

| バージョン | 日付 | 備考 |
|---|---|---|
| `1.26.8` | `2026-01-07` | `kubernetes/dns`リポジトリの最後のタグ。正常終了時にiptablesルールをダミーインターフェースより先に削除する順序を直した#690（2025-12-04マージ）を含む |
| `1.27.0` | `2026-09-23` | `kubernetes-sigs/node-local-dns`リポジトリ（2026-04-13作成）での最初のタグ |
| `1.27.1` | `2026-09-24` | **現在レジストリにプロモートされた最新イメージ。** Kubernetes 1.38のアドオンマニフェストもこのタグを固定 |
| `1.27.2` | `2026-09-30` | タグはあるが、`registry.k8s.io/dns/k8s-dns-node-cache:1.27.2`イメージはまだプロモートされていない |

- 新しいリポジトリにはGitHub Releaseオブジェクトが一つもなく、バージョン確認はタグと`kubernetes/k8s.io`リポジトリの`registry.k8s.io/images/k8s-staging-dns/images.yaml`のプロモーション一覧で行います。
- Issue #67（2026-12-15、オープン）が「1.27.2イメージをビルド・プロモートしてほしい」と依頼中で、本文によるとプロモーション一覧の最新は1.27.1、Trivyは1.27.1イメージ（Debian 12.12ベース）で15件（High 14、Critical 1）を報告しています。Issue #68（2026-12-16）は1.27.1でCritical 11件を報告しています。いずれもベースイメージのパッケージスキャナの結果です。
- Issue #45（2026-08-27）は1.26.8のHigh CVE 2件が`master`では既に修正済みと説明しています。CVE-2026-33186（gRPC-Goの認可バイパス、CVSS 9.1、イメージはgrpc v1.77.0 → 修正1.79.3、masterは1.83.0）とCVE-2025-68121（crypto/tlsのセッション再開の不具合、Go 1.25.5 → 1.25.7）です。DNSキャッシュがこの二つを直接使うわけではありませんが、スキャナが止め、例外申請や自前ビルドを強いると書かれています。
- Issue #33「Cutting new versions」（2026-07-03、12-17更新）は移管後に1.26.8以降の`master`へ29コミットが積まれたが新リリースがないと指摘しています。デュアルスタック対応（#40）などもまだオープンです。

実務上の結論は、今は**1.27.1**を使い#67のプロモーションを追うことです。セキュリティスキャンの都合で1.27.2が必須なら、タグ`1.27.2`から自前でイメージをビルドして社内レジストリに置くか、プロモーション後に同じタグを固定します。タグだけあってイメージがない状態でマニフェストを1.27.2に変えると`ImagePullBackOff`になります。

## 6. JVMのDNSキャッシュ・Keep-Aliveの落とし穴と実務チェックリスト12項目

### 6.1 JVMはDNSを二か所にキャッシュする

JVM（OpenJDK 25/26）では、名前解決の結果が二つの層に残ります。

1. **`InetAddress`アドレスキャッシュ** — JVM全体で共有します。`HttpClient`、RestClient、JDBCドライバ、gRPC-javaのように`InetAddress`を使う経路はすべて同じキャッシュを見ます。このキャッシュは**DNSレコードのTTLを読みません**。CoreDNSの`ttl 30`やNodeLocalキャッシュの30秒とは無関係に、JVMのセキュリティプロパティが決めた時間だけ保持します。
2. **HTTPコネクションプールのKeep-Alive** — 一度開いたTCPコネクションはプールに残って再利用されます。コネクションは接続時のIPに結び付くので、DNSキャッシュTTLをいくら下げても、新しい接続を張るまでは古いPod IPへ行き続けます。

| セキュリティプロパティ | 既定値 | 意味 |
|---|---|---|
| `networkaddress.cache.ttl` | `30秒` | 成功した解決のキャッシュ。-1で永久、0で無効 |
| `networkaddress.cache.negative.ttl` | `10秒` | 失敗した解決のキャッシュ。0で無効 |
| `networkaddress.cache.stale.ttl` | `0`（未使用） | TTL切れ後の再解決が失敗したとき、その名前を保持する時間。`cache.ttl`より大きければ`cache.ttl`周期で更新を試みる |

OpenJDKのコードでは`InetAddressCachePolicy.DEFAULT_POSITIVE`が30で、`$JAVA_HOME/conf/security/java.security`には`networkaddress.cache.negative.ttl=10`がコメントなしで入っています。既定値のよくある誤解があります。JDK 23以前は、Security Managerがインストールされていると`networkaddress.cache.ttl`が実質永久（-1）で、ない場合は30秒でした。JDK 24でJEP 486によりSecurity Managerが廃止され（JDK-8338412）、既定の動作は**30秒キャッシュ**に整理されました。「JVMは既定でDNSを永久キャッシュする」という話は古いJDKとSecurity Managerの環境のものです。どちらにせよ既定値に頼らず明示したほうが安全です。

### 6.2 どこにどう設定するか — `-D`は効かない

この三つはシステムプロパティではなく**セキュリティプロパティ**です。`-Dnetworkaddress.cache.ttl=5`も`System.setProperty(...)`も効きません。デーモンスレッドが一度でも`InetAddress`を使うとポリシーが固定されるので、起動直後の`Security.setProperty()`も順序が大事です。

1. **`java.security`ファイル（最も確実）** — `$JAVA_HOME/conf/security/java.security`（Java 11+）のコメントを外して値を書きます。コンテナイメージではDockerfileでパッチし、grepで検証します。

```dockerfile
RUN sed -i 's/^#*networkaddress.cache.ttl=.*/networkaddress.cache.ttl=15/' "$JAVA_HOME/conf/security/java.security" \
 && grep -q '^networkaddress.cache.ttl=15' "$JAVA_HOME/conf/security/java.security"
```

   イメージを変えにくいなら、`networkaddress.cache.ttl=15`だけ書いたファイルを`-Djava.security.properties=/app/java.security`で渡します。基本ファイルの後ろに追加されるので、同じキーはこのファイルの値が勝ちます（`==`なら基本ファイルを丸ごと置き換え）。
2. **`Security.setProperty()`（コード）** — ネットワーク・JMX・DNSに触れるどのコードより先に呼びます。Spring Bootなら`main`の先頭です。

```java
public static void main(String[] args) {
    Security.setProperty("networkaddress.cache.ttl", "15");
    Security.setProperty("networkaddress.cache.negative.ttl", "5");
    SpringApplication.run(Application.class, args);
}
```

3. **JDK内部プロパティのフォールバック（次善）** — セキュリティプロパティが空のときだけ`sun.net.inetaddr.ttl`・`sun.net.inetaddr.negative.ttl`システムプロパティが読まれます。`-Dsun.net.inetaddr.ttl=15`と書けますがJDK内部APIで、公式ドキュメントも1・2を勧めています。コンテナ内で`grep networkaddress $JAVA_HOME/conf/security/java.security`と起動ログの`Security.getProperty("networkaddress.cache.ttl")`を残しておくと後で迷いません。

### 6.3 どんな値にするか

Kubernetes側のTTLを先に整理すると、`kubernetes`プラグインの`ttl 30`、NodeLocalキャッシュの成功30秒・失敗5秒、クラウドロードバランサーのドメインは通常60秒です。JVMキャッシュはこれより長くしないのが原則です。

| 状況 | `cache.ttl`の目安 | 理由 |
|---|---|---|
| Headless Service・Pod IPがよく変わるクライアント | 5〜15秒 | ロールアウト・スケールイン後に新しいアドレスを早く使う |
| 通常のHTTP API・内部サービス | 15〜30秒 | 既定（30秒）を明示的に固定。QPSと鮮度のバランス |
| AWS SDKなどクラウドエンドポイント | 5秒（ベンダー推奨） | ALB・NLBのIPローテーションを反映 |
| DBプロキシ・フェイルオーバーエンドポイント | 5〜15秒＋コネクション最大寿命 | 新しい接続で新しいエンドポイントへ（HikariCP `maxLifetime`既定30分と併せて） |

- `0`（キャッシュなし）は避けます。接続のたびにlibcの問い合わせが走り、接続率の高いサービスではCoreDNSのQPSがそのまま倍増します。
- `negative.ttl`の既定10秒は、「サービスが0から立ち上がった直後やデプロイ直後にまだDNSがない」失敗を10秒余計に延ばします。短い復旧が重要なら2〜5秒に下げます。
- `stale.ttl`を60〜300秒ほど有効にすると、CoreDNSが一時的に失敗しても`UnknownHostException`の代わりに古いアドレスで試し続けます。Pod IPの再利用が多いと古いIPへ行く危険が増えるので短くするか、既定（0）のままで構いません。

### 6.4 Keep-AliveコネクションはTTLを無視する — Spring Boot #19376

Spring BootのIssue #19376は「Aurora DBエンドポイントのIPがフェイルオーバーで変わったのに、アプリが古いIPへ接続し続ける」という報告でした。メンテナーは「毎回新しい接続を張るようにすると直るなら、DNSキャッシュの問題ではなく、維持されたkeep-alive接続が閉じられずに古いIPへ送り続けている」と答えています。実際、DNS TTLを下げてもコネクションプールが生きていれば新しいIPは新しい接続にしか使われません。逆に新しい接続を強制すると、JVMの`InetAddress`キャッシュが次のボトルネックになります。二つの層を同時に見る必要があります。

| クライアント | DNS経路 | コネクション寿命の設定 |
|---|---|---|
| JDK `HttpClient` | `InetAddress`キャッシュ | 既定でkeep-alive。古い環境では`Connection: close`で回避するが非推奨 |
| Apache HttpClient 5（RestClient） | `SystemDefaultDnsResolver` → `InetAddress`キャッシュ | `ConnectionConfig.custom().setTimeToLive(...).setIdleTimeout(...)`を`PoolingHttpClientConnectionManagerBuilder.setDefaultConnectionConfig(...)`に渡す |
| Reactor Netty（WebClient） | 既定は`InetAddress`。Nettyの`DnsAddressResolverGroup`はレコードTTL対応 | `ConnectionProvider.builder().maxIdleTime(...).maxLifeTime(...).evictInBackground(...)` |
| gRPC-java | gRPC DNSリゾルバ、定期再解決 | チャネルkeepalive、`MAX_CONNECTION_AGE`、`MAX_CONNECTION_IDLE` |
| JDBC（HikariCP） | ドライバが`InetAddress`を使用 | `maximumPoolSize`、`maxLifetime`（既定30分） |

```java
// Apache HttpClient 5
ConnectionConfig config = ConnectionConfig.custom()
        .setTimeToLive(TimeValue.ofMinutes(5))
        .setIdleTimeout(TimeValue.ofMinutes(1))
        .build();
PoolingHttpClientConnectionManager cm = PoolingHttpClientConnectionManagerBuilder.create()
        .setDefaultConnectionConfig(config)
        .build();

// Reactor Netty
ConnectionProvider provider = ConnectionProvider.builder("api")
        .maxConnections(200)
        .maxIdleTime(Duration.ofSeconds(30))
        .maxLifeTime(Duration.ofMinutes(5))
        .evictInBackground(Duration.ofMinutes(1))
        .build();
```

コネクションの最大寿命（`maxLifeTime`・`setTimeToLive`）は「この時間が過ぎたら新しい接続」なので、そのときにDNSも引き直されます。レコードTTL（30秒）とJVM TTL（15秒）の合計より少し長く取り、`evictInBackground`や`evictIdleConnections`でアイドル接続を積極的に片付けると、ローリングアップデート後に新しいPodへ通信が移ります。タイムアウトとプールのサイジングは[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)にまとめています。

### 6.5 確認と診断

```bash
# イメージ内のjava.securityの値
kubectl exec deploy/api -- sh -c 'grep -E "^networkaddress" "$JAVA_HOME/conf/security/java.security"'
# JVMが実際に読んだ値（起動ログまたはjcmd）
jcmd <pid> VM.system_properties | grep -i inetaddr
# 同じ名前をPod内のOSリゾルバで引く
kubectl exec deploy/api -- getent hosts api.example.com
# 残っている古い接続の確認
ss -tnp | grep <サービスポート>
```

JVMでは`getent`は新しく解決できるのに、アプリケーションが失敗したり古いIPへ行ったりするなら、`Security.getProperty("networkaddress.cache.ttl")`の値とコネクションプールの状態を見ます。逆に新しい接続も古いIPへ行くなら、JVMキャッシュ設定が`-D`でしか入っておらず無視されている可能性が高いです。

### 6.6 実務チェックリスト12項目

1. **Podの`/etc/resolv.conf`を直接確認します。** `ndots:5`・`search`リストと長さを控え、kubeletが検索リストを切っていたら`DNSConfigForming`警告イベントを見ます。
2. **外部呼び出しには末尾ドット付きFQDNまたは`dnsConfig.options ndots: "2"`**を適用します。`service.namespace`の省略名を使うチームは`ndots: "1"`に下げません。
3. **`dnsConfig.searches`の個数（32）と合計長（2,048文字）**を確認します。検索リストの先頭に`.`を置く方法はK8s 1.34以上で`dnsPolicy: None`と併用します。
4. **Alpine/muslなら256文字の`search`制限と`single-request*`・`use-vc`無視**を覚え、musl 1.2.4（Alpine 3.18）以上を使います。`ldd --version`で確認します。
5. **CoreDNSを1.15.0以上へ上げ、**ノードの`/etc/resolv.conf`が`127.0.0.53`を指さないようにします（`loop`プラグインによる`CrashLoopBackOff`の防止）。
6. **Corefileに`ready`・`health lameduck 5s`・`cache`（`serve_stale`・`prefetch`・`servfail`を明示）・`forward`（`prefer_udp`・`max_concurrent`）・`loadbalance`・`loop`・`reload`**を揃え、`pods`モードはPodレコードが不要なら`disabled`にします。
7. **CoreDNSメトリクスをダッシュボード・アラートに接続します。** RCODE分布、キャッシュヒット率（`hits_total / requests_total`）、上位ヘルス失敗（`coredns_proxy_healthcheck_failures_total`）、上位p95、`coredns_build_info`のバージョン乖離を見ます。
8. **ノードでconntrackカウンタを監視します。** カーネル5.10以上なら`clash_resolve`と`insert_failed`を区別して読み、`nf_conntrack_count/max`と`early_drop`も見ます。
9. **DNS QPSの高いノードにはNodeLocal DNSCache 1.27.1を配備し、**メモリ上限は実測してから決めます。`OOMKilled`でiptablesルールが残り一瞬DNSが止まることを知っておきます。
10. **NodeLocal DNSCacheと`autopath`を併用せず、** kube-proxyのモード（iptables/IPVS）に合ったマニフェストと`--cluster-dns`を適用します。egress NetworkPolicyがリンクローカルIP:53を遮らないか確認します。
11. **JVMの`networkaddress.cache.ttl`（既定30秒）を`java.security`ファイルまたは起動時の`Security.setProperty()`で明示**し、`-D`・`System.setProperty()`は無効であることを知っておきます。`negative.ttl`（既定10秒）はワークロードに合わせて調整します。
12. **HTTPクライアントのコネクションプールの最大寿命・アイドル失効をDNS TTLと合わせ、**ローリングアップデート・スケールイベントで新しいPodへ通信が実際に移るか確認します。

Kubernetes DNSはCorefile一行で終わる話ではありません。Podが作る`resolv.conf`とクエリ数、ノードカーネルのconntrack、コンテナのlibc、CoreDNSのプラグインとキャッシュ、その外側のJVMキャッシュとコネクションプールまで、五つの層が前提を共有しています。上の12項目を一度整理しておけば、次の障害のとき「どの層が噛み合わなかったのか」を5分で絞り込めます。
