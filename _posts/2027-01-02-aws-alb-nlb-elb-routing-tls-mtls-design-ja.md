---
layout: post
title: "AWS ALBとNLB実務設計：ルーティング、IdleTimeout、ClientIP保持、QUIC・mTLS・LCU予約まで"
summary: "ALB・NLB・GWLBの選択から、ルーティングとATW、IdleTimeoutと502、ClientIP保持とPROXY Protocol v2、QUIC・mTLS、LCU料金と予約まで公式ドキュメントで整理します。"
image: /img/og/aws-alb-nlb-elb-routing-tls-mtls-design-ja.png
image_alt: "AWS ALBとNLB実務設計：ルーティング、IdleTimeout、ClientIP保持、QUIC・mTLS・LCU予約まで"
category: 開発
lang: ja
ref: aws-alb-nlb-elb-routing-tls-mtls-design
permalink: /ja/posts/aws-alb-nlb-elb-routing-tls-mtls-design/
---

<dl class="facts">
  <div><dt>ALBのIdle既定値</dt><dd>60<small>秒</small></dd></div>
  <div><dt>NLBのTCP Idle</dt><dd>350<small>秒</small></dd></div>
  <div><dt>ALBのLCU単価</dt><dd class="long">$0.008</dd></div>
  <div><dt>NLB予約の最小</dt><dd class="long">2,750<small>LCU/AZ</small></dd></div>
</dl>

ロードバランサーの障害の多くは「ロードバランサーが落ちた」ことではなく、**既定値どうしが食い違っている状態**から始まります。アプリケーションのkeep-aliveは20秒なのにALBのidle timeoutは60秒、TCPターゲットグループは既定値のままClient IP保持がオフ、Target Optimizerを有効にしたままweighted randomに切り替えてエラー、といった具合です。設定名をいくつか覚えれば防げますが、設計で既定値をひっくり返すには、**その既定値がなぜそうなっているのか**まで知っている必要があります。

2025年末から2026年にかけて、Elastic Load Balancingはかなり変わりました。ALBには**Target Optimizer**（2025-11-20）、**JWTアクセストークン検証**（2025年11月、ドキュメント履歴は11-21）、**Transforms**（2025-10-15）、**CNSA 2.0ポリシー**（ドキュメント履歴2026-11-17）が入り、NLBには**QUIC・TCP_QUICパススルー**（2025-11-13）、**加重ターゲットグループ**（2025-11-19）、**送信元IPバージョンのリスナールール**（2026-07-10）、**mTLS**（2026-11-19）、**Service-managed EIPの参照**（2026-12-08）、**QUIC Connection IDの暗号化**（ドキュメント履歴2026-12-10）が追加されました。

本記事は2026年12月末〜2027年1月初旬の公式ドキュメント（`docs.aws.amazon.com/elasticloadbalancing/`）、料金ページ、AWSプライスリストファイル（2026-12-10）、What's New、ドキュメント履歴を確認し、実務の設計順に整理します。ドル金額は特に断りがなければ、`us-east-1`とソウル（`ap-northeast-2`）が同じであることをプライスリストで確認しているため、両リージョンに共通です。

1. ALB・NLB・GWLBの選択 — レイヤー、ターゲットタイプ、ヘルスチェック、fail-open
2. ALBのルーティングアルゴリズム — Round robin、Least outstanding、Weighted random、ATW、Target Optimizer
3. タイムアウト・Keep-alive・Draining — 断続的な502の正体と設定のすり合わせ
4. NLBのClient IP保持、PROXY Protocol v2、Cross-zone、Idle Timeout
5. 2025〜2026年の新機能とmTLS — ALBのpassthrough・verify、NLBのverifyとIDフィルター
6. 料金・LCU予約、トラブルシューティング、チェックリスト12項目

## 1. ALB・NLB・GWLBの選択 — レイヤー、ターゲットタイプ、ヘルスチェック

### 1.1 3種類のロードバランサーの分かれ道

Elastic Load Balancingの現行世代はApplication（ALB）、Network（NLB）、Gateway（GWLB）の3種類で、Classic（CLB）は前世代です。選択の基準はレイヤーより**何を見て分岐するか**です。HTTPリクエスト内のパス・ホスト・ヘッダー・JWTで振り分けるならALB、TCP・UDP・QUICの接続をそのまま渡して固定IPが必要ならNLB、トラフィックをファイアウォールやDPIアプライアンスで検査するならGWLBです。

| 基準 | ALB | NLB | GWLB |
|---|---|---|---|
| レイヤー | L7 | L4 | L3ゲートウェイ＋L4 |
| リスナープロトコル | HTTP、HTTPS、gRPC | TCP、UDP、TLS、QUIC、TCP_QUIC | IP（GENEVE 6081） |
| ターゲットタイプ | instance、ip、lambda | instance、ip、alb | instance、ip |
| 到達方法 | VIP | VIP（AZごとにIP 1つ） | ルートテーブルエントリ |
| ヘルスチェック | HTTP、HTTPS、gRPC | TCP、HTTP、HTTPS | TCP、HTTP、HTTPS |
| フロー終端（プロキシ） | あり | あり（リスナー次第） | なし |
| PrivateLink | なし | あり（TCP、TLS） | あり（GWLBE） |
| ターゲット異常時 | unhealthyを除外、全滅ならfail-open | 同左（空のターゲットグループもfail-open） | 既存フローは維持、新規フローのみ再ルーティング |

3種類とも、ターゲットのサブネットではなくロードバランサーを作ったリージョン・AZに配置されたノードがトラフィックを受けます。ですから「1つのAZが落ちて半分止まる」問題はロードバランサーの機能ではなく、**AZごとの容量配置とcross-zone設定**で扱います（4.3節）。

```mermaid
flowchart TB
  A["クライアントのトラフィック"] --> B{"HTTP・gRPCで振り分ける?"}
  B -->|"はい"| ALB["ALB — L7、VIP"]
  B -->|"いいえ"| C{"TCP・UDP・QUICそのまま?"}
  C -->|"はい"| NLB["NLB — L4、固定IP"]
  C -->|"いいえ"| GW["GWLB — L3ゲートウェイ"]
  ALB --> D["パス・ホスト・ヘッダー"]
  NLB --> E["TLS終端・Client IP・mTLS"]
```

### 1.2 ターゲットタイプとプロトコルの組み合わせ

ターゲットタイプはターゲットグループ作成後に**変更できません**。ALBとNLBは`instance`と`ip`、ALBだけ`lambda`、NLBだけ`alb`があり、それぞれ制約が異なります。

- **ALBの`ip`ターゲット**は、ターゲットグループVPCのサブネット、`10.0.0.0/8`、`100.64.0.0/10`、`172.16.0.0/12`、`192.168.0.0/16`からのみ登録でき、**パブリックIPは不可**です。ピアリングVPC（同一・別リージョン）、Direct Connect・Site-to-Site VPN越しのオンプレミス資源もIPで登録できます。ただし同じVPC内の別ALBのIPは登録できず（ピアリングVPCなら可）、ピアリングVPCのインスタンスはインスタンスIDでは登録できません。
- **ALBのプロトコルバージョン**は既定のHTTP/1.1からHTTP/2・gRPCに上げられます。どちらもHTTPSリスナーと`forward`アクションのみで、gRPCのヘルスチェックパスは`/package.service/method`形式、既定は`/AWS.ALB/healthcheck`、既定の成功コードは12です。HTTP/2ターゲットへの接続はクライアント接続あたり最大128ストリームです。
- **NLBの`alb`ターゲット**はALBを1つ登録するもので、NLBが固定IPとPrivateLinkを担い、ALBがL7ルーティングを担う構成です。このときターゲットグループ属性は既定値に固定されます。
- **NLBのリスナーとターゲットグループの組み合わせ**は表で決まっています。TCPリスナー→TCP・TCP_UDP・TCP_QUIC（instance/ip）または`alb`、TLSリスナー→TCP・TLS、UDP→UDP・TCP_UDP、QUIC→QUIC・TCP_QUIC、TCP_QUIC→TCP_QUICのみです。QUIC・TCP_QUICのターゲットグループはIPv6ターゲットグループをサポートしません。

### 1.3 ヘルスチェックの既定値とfail-open

ALB・NLBとも、登録されたターゲットは**ヘルスチェックを1回通れば**しきい値に関係なくhealthyになり、連続失敗が設定回数を超えると切り離されます。そして有効な全AZでunhealthyになると**fail-open**して全ターゲットへ再び流します。NLBは空のターゲットグループもfail-openです。

| 項目 | ALBの既定値 | NLBの既定値 |
|---|---|---|
| プロトコル | HTTP | TCP |
| 間隔 | 30秒（Lambda 35秒）、5〜300秒 | 30秒、5〜300秒 |
| タイムアウト | 5秒（Lambda 30秒）、2〜120秒 | HTTP 6秒、TCP・HTTPS 10秒 |
| 正常しきい値 | 5回（2〜10） | 5回（2〜10） |
| 異常しきい値 | 2回（2〜10） | 2回（2〜10） |
| 成功コード | 200（gRPC 12）、200〜499 | 200〜399 |
| パス | `/`（gRPC `/AWS.ALB/healthcheck`） | `/` |

ALBのヘルスチェックは**WebSocketをサポートしません**。NLBのHTTPSヘルスチェックはリスナーのセキュリティポリシーに関係なく常に`ELBSecurityPolicy-TLS13-1-0-2021-06`を使い、HTTP・HTTPSヘルスチェックのHostヘッダーにはターゲットのIPではなくロードバランサーノードのIPとリスナーポートが入ります。ALBはヘルスチェックログをS3に残せるので、断続的なunhealthyの理由コードを追うのに便利です。

「正常ターゲットが1つでもあればhealthy」という既定動作は**ターゲットグループヘルス**で変えられます。正常ターゲットが件数または割合のしきい値を下回ったとき、そのAZのロードバランサーIPをDNSから外すDNS failoverと、そのAZの全ターゲット（異常含む）へ流すrouting failoverを指定できます。件数と割合の両方を指定するとどちらか一方の超過で発動し、DNS failoverのしきい値はrouting failover以上である必要があります。DNS failoverはロードバランサー全体のターゲットグループに影響し、クライアントのDNSキャッシュ（TTL 60秒）の間は古いIPが残ります。

## 2. ALBのルーティングアルゴリズム — Round robin、ATW、Target Optimizer

### 2.1 3つのアルゴリズムと制約

ALBはターゲットグループ単位で有効なアルゴリズムを1つだけ持ち、いつでも変更できます。判断材料は「リクエストの重さが均一か」「ターゲット性能が均一か」「異常ターゲットのトラフィックを自動で減らしたいか」です。

| アルゴリズム | 動作 | 向くケース | 併用できないもの |
|---|---|---|---|
| `round_robin`（既定） | healthyなターゲットへ順番に均等配分 | リクエストの複雑さとターゲット性能が同程度 | Target Optimizer有効時はこれのみ |
| `least_outstanding_requests` | 処理中リクエストが最少のターゲットを選択 | リクエストの重さやターゲット性能がばらばら | slow start |
| `weighted_random` | 重み付きの無作為配分 | ATW anomaly mitigationを使いたいとき | slow start、sticky sessions |

実務で引っかかる細則がいくつかあります。

- **sticky sessionsを有効にすると**、アルゴリズムは最初のターゲット選択にだけ使われ、以降は同じクライアントを同じターゲットへ送ります。
- **least outstanding requests**は、ALBがHTTP/2で受けたリクエストをHTTP/1.1ターゲットへ送るとき複数のHTTP/1.1リクエストに変換して数えます。WebSocketはこのアルゴリズムでターゲットを選び、接続が決まると全メッセージをその接続で送ります。
- **weighted random**でのみ**ATW anomaly mitigation**を有効にできます。sticky sessionsやslow startとは併用できません。
- **Target Optimizerを有効にすると**、アルゴリズムはround robinのみです。

```bash
aws elbv2 modify-target-group-attributes \
  --target-group-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:targetgroup/api/73e2d6bc24d8a067 \
  --attributes "Key=load_balancing.algorithm.type,Value=weighted_random" \
               "Key=load_balancing.algorithm.anomaly_mitigation,Value=on"
```

### 2.2 Automatic Target Weights（ATW）— 異常検知と緩和

ATWは**異常検知（anomaly detection）**と**異常緩和（anomaly mitigation）**の2つに分かれます。

- **検知は常に有効で無効にできません。** ターゲットのHTTP 5xx応答と接続失敗を監視し、同じグループ内の他ターゲットとエラー割合を比べて、有意に高いターゲットを`anomalous`、それ以外を`normal`とします。
- **検知にはhealthyターゲットが最低3台**必要で、Lambdaターゲットではサポートされません。
- **検知はヘルスチェックとは独立**です。ヘルスチェックは通るのに5xxが多いターゲットが`anomalous`になり得て、それでもターゲットの状態はunhealthyに変わりません。
- **緩和は`weighted_random`でのみ**有効にできます。有効にすると**5秒ごと**に異常ターゲットへのトラフィックを必要最小限まで減らし、正常に戻ったターゲットは他のターゲットと同水準になるまで徐々に増やします。
- API属性`load_balancing.algorithm.anomaly_mitigation`の既定値は`off`です。コンソールの説明には、weighted randomを最初に選ぶとanomaly mitigationがオンの状態で提示されると書かれているため、IaCでは値を明示するのが安全です。

状態は`describe-target-health --include AnomalyDetection`やコンソールのTargetsタブで確認できます。

### 2.3 Target Optimizer — pullモデルで同時実行数の上限を強制

2025年11月20日にリリースされたTarget Optimizerは、ALBがリクエストを押し込む（push）代わりに**ターゲットが取りに来る（pull）モデル**です。ターゲットごとに同時処理できるリクエスト数の上限を正確に守る機能で、1インスタンスで1〜2件の同時リクエストしか処理できないLLM推論・GPUワークロードのような**低同時実行・高コスト**なターゲットで価値が大きくなります。

流れは3段階です。ターゲット上でエージェントがALBとアプリケーションの間のインラインプロキシとして動き、処理中のリクエスト数が上限を下回ると、ALBノードに「次のリクエストをくれ」と合図します。ALBは合図を受けたターゲットにだけリクエストを送ります。ノードが互いに独立していたことで起きていたホットスポットや過剰割り当てが減ります。

| 項目 | 内容 |
|---|---|
| 有効にできる時点 | **ターゲットグループ作成時のみ**。target control portは作成後変更不可 |
| ターゲットタイプ | instance、ip（ポッドのサイドカー含む）。Lambdaは不可 |
| ルーティング | **round robinのみ** |
| エージェント | `public.ecr.aws/aws-elb/target-optimizer/target-control-agent:latest` |
| 同時実行の上限 | `TARGET_CONTROL_MAX_CONCURRENCY` 0〜1,000、既定は**1** |
| ヘルスチェック | ヘルスチェックポートを`TARGET_CONTROL_DATA_ADDRESS`のポートと同じにすると、エージェント異常時にヘルスチェックも失敗する |
| 料金 | Target Optimizerを有効にしたターゲットグループのトラフィックは通常より**LCUを多く使う** |

```bash
# 1) ターゲットでエージェントを実行（アプリは8080、ALBからのトラフィックは80で受ける）
docker run -d --name target-optimizer-agent --restart unless-stopped --network host \
  -e TARGET_CONTROL_DATA_ADDRESS=0.0.0.0:80 \
  -e TARGET_CONTROL_CONTROL_ADDRESS=0.0.0.0:3000 \
  -e TARGET_CONTROL_DESTINATION_ADDRESS=127.0.0.1:8080 \
  -e TARGET_CONTROL_MAX_CONCURRENCY=2 \
  public.ecr.aws/aws-elb/target-optimizer/target-control-agent:latest

# 2) ターゲット制御ポートを指定してターゲットグループを作成（後から変更不可）
aws elbv2 create-target-group \
  --name llm-inference-tg --protocol HTTP --port 80 \
  --target-type ip --vpc-id vpc-1234567890abcdef0 \
  --health-check-port 80 --target-control-port 3000
```

エージェントはRust製で、`TargetControlRequestCount`、`TargetControlRequestRejectCount`、`TargetControlActiveChannelCount`、`TargetControlChannelErrorCount`、`TargetControlWorkQueueLength`などのメトリクスを出します。環境変数を変えるにはエージェントを再起動する必要があります。

```mermaid
flowchart TB
  R["リクエスト到着"] --> ALG{"アルゴリズム選択"}
  ALG -->|"round_robin"| RR["順番に均等配分"]
  ALG -->|"least_outstanding_requests"| LOR["処理中リクエストが最少の台"]
  ALG -->|"weighted_random"| WR["重み付き無作為"]
  WR --> ATW{"Anomaly mitigation"}
  ATW -->|"on"| MIT["5秒ごとに異常を縮小"]
  ATW -->|"off"| PLAIN["重みのみ反映"]
  RR --> TO["Target Optimizer：pull"]
```

## 3. タイムアウト・Keep-alive・Draining — 断続的な502の正体

### 3.1 ALBのidle timeoutとHTTP/2 PINGの落とし穴

`idle_timeout.timeout_seconds`は、ALBがクライアント接続やターゲット接続をデータのやり取りなしで保持する時間で、既定は**60秒**、範囲は**1〜4,000秒**です。アップロードなど時間のかかる処理では、各待機期間ごとに最低1バイトを送るか、タイムアウトを伸ばします。

見落としやすい落とし穴は、**ALBがHTTP/2 PINGフレームをサポートしない**ことです。PINGが往来してもidleタイマーは更新されません。PINGだけで接続を保つgRPC・HTTP/2クライアントの長時間ストリームは、60秒後にALBが切断する可能性があります。

### 3.2 バックエンドのkeep-aliveがALBより短いと502になる

ドキュメントは「アプリケーションのidle timeoutをロードバランサーより大きくせよ」と勧めています。アプリケーションがTCP接続を正常に閉じないと、ALBが切断パケットを受け取る前にその接続へリクエストを送ってしまい、クライアントは**HTTP 502 Bad Gateway**を受け取ります。断続的な502、とくに静かな時間の後の最初のリクエストで起きる502は、この競合をまず疑います。

TomcatベースのSpring Bootでは、`server.tomcat.keep-alive-timeout`が未設定（`connectionTimeout`を使用）で、`server.tomcat.max-keep-alive-requests`の既定は**100**です。ALBの60秒に合わせるには、アプリのkeep-aliveをそれより長くし、リクエスト数の上限も無制限（-1）か大きな値に上げます。

| 構成要素 | 既定値 | ALB idle 60秒での推奨 |
|---|---|---|
| ALB `idle_timeout.timeout_seconds` | 60秒 | 維持、または120秒 |
| Tomcat `server.tomcat.keep-alive-timeout` | `connectionTimeout`（20秒） | `75s`（ALBより大きく） |
| Tomcat `server.tomcat.max-keep-alive-requests` | 100 | `-1`または1,000 |
| Nginx `keepalive_timeout` | 75秒 | 維持、upstream `keepalive`とあわせて調整 |

```yaml
# application.yml — ALBのidle timeout 60秒より長く
server:
  tomcat:
    keep-alive-timeout: 75s
    max-keep-alive-requests: -1
  shutdown: graceful
spring:
  lifecycle:
    timeout-per-shutdown-phase: 25s
```

```mermaid
sequenceDiagram
  participant C as クライアント
  participant A as ALB
  participant T as バックエンド
  C->>A: リクエスト（keep-alive）
  A->>T: HTTP/1.1 リクエスト
  Note over A: idle 60秒を計測
  Note over T: keep-alive 20秒で接続終了
  A->>T: 次のリクエストを送信
  T-->>A: RST または FIN
  A-->>C: 502 Bad Gateway
```

### 3.3 クライアントのkeep-alive — `client_keep_alive.seconds`

ALBが**クライアントとの**持続接続を保持する最大時間は`client_keep_alive.seconds`で決まります。既定は**3,600秒（1時間）**、範囲は**60〜604,800秒（7日）**で、無効にはできません。時間が過ぎるとALBはリクエストをもう1回受けてから、HTTP/1.xでは`Connection: close`ヘッダー、HTTP/2では`GOAWAY`フレームで正常に閉じます。

重要なのは、このタイマーが**接続が最初に確立したときに始まり、通信があってもなくてもリセットされない**点です。そのため、接続から1時間経つと次のリクエストで再接続が起き、値を変えても新しい接続にしか適用されません。zonal shift・zonal autoshiftでトラフィックを別AZへ逃がすとき、既存接続を持つクライアントは再接続するまで影響を受けたAZへリクエストを続けるので、**この値を下げて**接続寿命を短くする方が復旧が速くなります。`dualstack-without-public-ipv4`へIPアドレスタイプを切り替えるときも、ALBがアクティブな接続の終了を待つため、同じ理由で値を下げると切り替えが早まります。

### 3.4 Deregistration delayとドレイニング

`deregistration_delay.timeout_seconds`はターゲットの登録解除後、`draining`状態を維持する時間です。既定は**300秒**、範囲は**0〜3,600秒**で、過ぎると`unused`になります。

- 処理中のリクエストもアクティブ接続もなければ、ALBは**即座に**登録解除を完了しますが、画面ではタイムアウトが切れるまで`draining`と表示されます。
- ターゲットがドレイニング終了前に接続を切ると、クライアントは**500番台のエラー**を受け取ります。Spring Bootの`server.shutdown=graceful`とシャットダウンタイムアウトがドレイニング時間内に収まるよう合わせます。
- **`deregistration_delay.connection_termination.enabled`はNLB専用**の属性です。新しいUDP・TCP_UDPターゲットグループは既定`true`、それ以外のNLBターゲットグループは既定`false`です。ALBにはこの属性がありません。

```bash
# ALBのidle timeoutとクライアントkeepalive
aws elbv2 modify-load-balancer-attributes \
  --load-balancer-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:loadbalancer/app/api/50dc6c495c0c9188 \
  --attributes "Key=idle_timeout.timeout_seconds,Value=120" \
               "Key=client_keep_alive.seconds,Value=300"

# ターゲットグループのドレイニング短縮（例：60秒）
aws elbv2 modify-target-group-attributes \
  --target-group-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:targetgroup/api/73e2d6bc24d8a067 \
  --attributes "Key=deregistration_delay.timeout_seconds,Value=60"
```

## 4. NLB — Client IP保持、PROXY Protocol v2、Cross-zone、Idle Timeout

### 4.1 Client IP保持の既定値はプロトコルで変わる

NLBのターゲットが見る送信元IPがクライアントIPかNLBノードのプライベートIPかは`preserve_client_ip.enabled`で決まり、**既定値がターゲットタイプとプロトコルで異なります**。この表を誤解していると「NLBの後ろでクライアントIPが見えない」問題が起きます。

| ターゲットグループ種別 | Client IP保持の既定値と変更 |
|---|---|
| `instance`（全プロトコル） | 有効 · 無効にすることのみ可 |
| `ip`＋UDP・TCP_UDP・QUIC・TCP_QUIC | 有効 · 無効にできない |
| `ip`＋TCP・TLS | **無効** · 有効にできる |

保持が有効なとき、ターゲットが受け取るアドレスはターゲットのIPファミリーで変わります。IPv4インスタンスとIPv4 IPターゲットはIPv4リクエストではクライアントIPv4を受けますが、IPv6リクエストではロードバランサーのIPv4になります。IPv6 IPターゲットはIPv6リクエストでクライアントIPv6、IPv4リクエストでロードバランサーのIPv6を受けます。

保持できない条件もはっきりしています。

- **Transit Gateway経由**のターゲットではサポートしません。
- **GWLBエンドポイント**でトラフィックを検査する構成ではサポートしません。
- **PrivateLinkのインバウンド**トラフィックには効きません（常にNLBのプライベートIP）。
- **IPv6→IPv4変換**のトラフィックには効きません。
- ターゲットグループに**別のNLBのネットワークインターフェース（PrivateLink ENI）**があるとサポートせず、通信が途切れます。
- C1、CC1、CC2、CG1、CG2、CR1、G1、G2、HI1、HS1、M1、M2、M3、T1などのインスタンスタイプは保持をサポートしません（IPターゲット＋保持オフを推奨）。
- 内部NLBで保持を有効にすると**NAT loopback（hairpinning）**ができません。ターゲットが自分の前のNLBへ接続する構成なら、保持を切るかPROXY Protocol v2でクライアントIPを読みます。
- 設定変更は**新しいTCP接続にのみ**適用され、有効にするにはターゲットがNLBと同じVPCまたは同一リージョンのピアリングVPCにある必要があります。
- 保持が無効だと、NLBのクライアントIPとターゲット（IP:port）の組み合わせあたり**同時約55,000接続（または毎分約55,000接続）**が上限で、超えるとポート割り当てエラーが発生します。

```bash
# IPターゲット＋TCPグループでClient IP保持を有効に
aws elbv2 modify-target-group-attributes \
  --target-group-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:targetgroup/tcp-ip-tg/9f1c0b2e8a7d6543 \
  --attributes "Key=preserve_client_ip.enabled,Value=true"
```

### 4.2 PROXY Protocol v2 — ヘルスチェックにもヘッダーが付く

同一VPC・ピアリングVPCの条件を満たせない、またはNAT loopbackを避けたいときは、**PROXY Protocol v2**（`proxy_protocol_v2.enabled`）でクライアント情報を渡します。v2はバイナリエンコーディングで、TCPリスナーではTCPデータの前にヘッダーを**付加するだけ**です。クライアントや前段機器が既に付けたPROXYヘッダーを消したり上書きしたりしないため、ヘッダーが複数になることがあります。

- **TLSリスナー**は、クライアントや他プロキシが送ったPROXY Protocolヘッダー付きのインバウンド接続をサポートしません。
- **QUICトラフィック**はPROXY Protocol v2をサポートしません。
- **ヘルスチェック接続にもヘッダーが含まれます**。ただしクライアント接続情報は入りません。パースできないターゲットはヘルスチェックが`HTTP 400 Bad request`で失敗することがあるため、ヘルスチェックポートを分けるかパーサーを合わせます。
- PrivateLink（VPCエンドポイントサービス）のコンシューマートラフィックでは送信元がNLBのプライベートIPに見えるため、コンシューマーIPが必要ならPROXY Protocol v2を有効にしてヘッダーから読みます。このときエンドポイントIDがTLV（`PP2_TYPE_AWS` 0xEA、サブタイプ`PP2_SUBTYPE_AWS_VPCE_ID` 0x01）で追加されます。

```bash
aws elbv2 modify-target-group-attributes \
  --target-group-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:targetgroup/tcp-ip-tg/9f1c0b2e8a7d6543 \
  --attributes "Key=proxy_protocol_v2.enabled,Value=true"
```

### 4.3 Cross-zone load balancing — NLBは既定オフ

ALBはロードバランサーレベルでcross-zoneが**常に有効で無効にできません**（ターゲットグループ単位で例外的に無効化可）。NLBは逆に**既定がオフ**です。NLBで有効にすると、**AZ間のデータ転送にEC2のデータ転送料金**がかかります。

| 項目 | ALB | NLB |
|---|---|---|
| ロードバランサーレベルの既定 | 常に有効（無効可） | オフ（有効可） |
| ターゲットグループの設定 | 既定はロードバランサー設定に従う、無効化可 | 既定は従う、instance・ipグループで上書き可 |
| `alb`ターゲットグループ | — | 常にロードバランサー設定を継承（上書き不可） |
| オフのときの注意 | 空のAZで503、sticky・Lambda不可 | 空のAZはunhealthy扱い、AZごとの容量確保が必要 |

NLBでcross-zoneをオフのまま運用するなら、**すべてのAZに同じ水準のターゲット容量**を自分で確保します。1つのAZが空ならそのAZはunhealthyとして扱われDNSから外れます。オンにすれば1つのAZが丸ごと落ちても残りのAZがトラフィックを分け合えますが、AZ間の転送料金とAZをまたぐ負荷を受け入れます。

NLBにはさらに**AZ DNSアフィニティ（`dns_record.client_routing_policy`）**があります。`availability_zone_affinity`（100%）、`partial_availability_zone_affinity`（85%）、`any_availability_zone`（0%、既定）から選び、Route 53 ResolverでNLBのDNSを引くクライアントにだけ適用されます。AZアフィニティを使うとクライアントは近いAZのNLB IPに付くのでcross-zoneはオフが自然で、AZごとの負荷が偏るため**AZ単位の独立したスケーリング**が必要です。偏りが大きければAZアフィニティをオフにすると、DNS TTL（60秒）内に全AZへ均等に分散されます。

### 4.4 NLBのIdle Timeout — TCP 350秒、TLS 350秒固定、UDP 120秒固定

NLBにもアイドルタイマーがあり、ALBとは値が異なります。

| 区分 | 既定値・調整範囲 |
|---|---|
| TCPリスナー | **350秒** · 60〜6,000秒（`tcp.idle_timeout.seconds`） |
| TLSリスナー | 350秒 · **変更不可** |
| UDPフロー | 120秒 · **変更不可** |
| QUIC | — · 個別の公開値なし |

- TCPのidle timeoutを過ぎると、次のデータに対してクライアントは**TCP RST**を受け取ります。クライアントやターゲットのTCP keepaliveパケットはタイマーを再開します。
- **350秒より大きく**するなら、ターゲットEC2インターフェースの接続追跡タイムアウト（`TcpEstablishedTimeout`）をNLBのidle timeout以上に合わせます。Nitro V6以降の既定は350秒なので、NLBだけ伸ばすとターゲットのネットワークインターフェースが先に状態を捨て、パケットが静かに落ちます。`ModifyNetworkInterfaceAttribute`で調整します。
- TLSリスナーでは、どちらかがTCP keepaliveを送ると、NLBが**20秒ごとに**両側へkeepaliveを生成して送ります（変更不可）。
- UDPはコネクションレスですがフロー状態を保持し、120秒を過ぎると同じパケットも新しいフローとして別のターゲットへ送られることがあります。
- EC2インスタンスは新しいリクエストに**30秒以内**に応答して戻り経路を作る必要があります。
- ポート割り当てエラーが発生しターゲットを増やせないときは**セカンダリIPv4**を使います。`secondary_ips.auto_assigned.per_subnet`は0〜7で、**一度上げると下げられず**、NLBを削除するまで外せません。サブネットに空きIPv4が必要です。

## 5. 2025〜2026年の新機能とmTLS

### 5.1 タイムライン

公式ドキュメント履歴とWhat's Newで確認した直近2年の主な変更です。日付はドキュメント履歴基準で、What's Newの投稿日が数日違う項目は括弧に記しました。

| 日付・サービス | 機能と実務上の意味 |
|---|---|
| 2025-02-13 · NLB | 既存NLBでAZを無効化できるように |
| 2025-02-28 · ALB | HTTPヘッダー変更が**すべてのレスポンスコード**へ拡大（従来は2xx・3xx） |
| 2025-07-29 · NLB | ENIにセカンダリIPv4を追加しポート割り当てエラーを緩和 |
| 2025-10-15 · ALB | **Transforms** — `host-header-rewrite`、`url-rewrite`の正規表現置換 |
| 2025-11-13 · NLB | **QUIC・TCP_QUICパススルー**（RFC 9000、QUIC v1のみ、UDP LCUで計量） |
| 2025-11-19 · NLB | **加重ターゲットグループ** — 既定アクションに最大5個、重み0〜999 |
| 2025-11-20 · ALB | **Target Optimizer** — エージェントのpullモデルで同時実行数を強制 |
| 2025-11-21 · ALB | **JWTアクセストークン検証**アクション（What's New 11-12、RS256のみ） |
| 2026-07-10 · NLB | **リスナールール** — デュアルスタックNLBで送信元IPバージョンで分岐 |
| 2026-08-04 · ALB・NLB | RFC 9151（CNSA 1.0）準拠のTLSポリシー |
| 2026-09-24 · NLB | Zonal shiftをcross-zone＋unhealthy接続終了・UDP・ALBターゲットへ拡大 |
| 2026-11-17 · ALB | **CNSA 2.0ポリシー**（ML-KEM-1024、What's New 11-20） |
| 2026-11-19 · NLB | **mTLS** — TLSリスナーのverifyモードとclient certificate identity filters |
| 2026-11-19 · ALB | `x-amzn-tls-kx`ヘッダーでクライアントの鍵交換グループを公開 |
| 2026-12-08 · NLB | Service-managed EIPをアカウントで参照（`ServiceManaged=nlb`） |
| 2026-12-10 · NLB | **QUIC Connection ID暗号化**（Secrets Manager、What's New 12-11） |

実務に直結する部分だけ挙げます。

- **ALB Transforms**：ルールごとに`host-header-rewrite`と`url-rewrite`を1つずつ、既定ルールには付けられません。パターンに合わなければ元のリクエストを送り、合ったが変換に失敗すると**HTTP 500**を返します。正規表現は先読み・後読み・後方参照・Unicode文字クラスをサポートせず、URL変換はパスとクエリのみでプロトコル・ポートは変えられません。
- **ALB JWT検証**：HTTPSリスナーの事前ルーティングアクション`jwt-validation`で、JWKSエンドポイント・issuer・追加クレーム（最大10件）を検証します。署名は**RS256のみ**、JWKS応答は150KB・鍵10個以下。`iss`と`exp`は必須、`nbf`・`iat`はあれば検証します。
- **NLB QUIC**：リスナーは`QUIC`または`TCP_QUIC`のパススルーです。バージョン交渉がなく**QUIC v1のみ**、Connection IDでクライアントがネットワークを移ってもセッションの固定が保たれます。課金は既存のUDP LCUの範囲内です。
- **NLB QUIC Connection ID暗号化**：ターゲットがConnection ID内のサーバーIDとnonceをAES-128-ECBで暗号化し、外部からバックエンド構成を推測できなくします。ターゲットグループ作成時のみ有効化でき（`--quic-cid-encryption-enabled`、IPv4専用）、ELBがアカウント内にSecrets Managerシークレットを作り7日ごとに自動でローテーションします。最大6つのキースロットを同時に使い、6回のローテーション（約6週間）で古いスロットは廃止され、そのキーを使う接続は切れます。シークレットは`slotIndex`、`keyMaterial`（base64の16バイト）、`versionId`で、ターゲットは`AWSCURRENT`を読むべきです。Secrets Managerのリクエスト料金が別途かかります。
- **NLB加重ターゲットグループ**：既定アクションに最大5個、重み0〜999。新しい接続にのみ適用され、ターゲットグループのスティッキネスが必要ならリスナー側でも有効にします（TLSリスナーは非対応）。
- **NLBリスナールール**：デュアルスタックNLBのみで、条件は`source-ip`の`IpAddressType`（ipv4/ipv6）だけです。ALBのCIDRベースの`source-ip`とは異なります。NLBあたり100ルール、アクションあたり5ターゲットグループまで。
- **Service-managed EIP**：インターネット向きNLBにEIPを指定しないと、ELBがEIPを割り当て`ServiceManaged`が`nlb`になります。変更・関連付け解除・解放はできず、EIPのクォータにも数えられません。既存NLBの既存IPはアカウントに現れず、サブネットを追加するとそのサブネットのIPだけが現れます。
- **CNSA 2.0**：`ELBSecurityPolicy-TLS13-1-3-CNSA2-INTEROP1-FIPS-PQ-2026-07`（TLS 1.3のみ）と`...-1-2-CNSA2-INTEROP2-...`（TLS 1.3・1.2）です。ハイブリッドなしで**ML-KEM-1024＋secp384r1フォールバック**を使い、リスナーにこのポリシーを選ぶとバックエンド接続にもCNSA 2.0のバックエンド専用ポリシーが適用されます。いきなり移行せず、まずRFC 9151 interopポリシーでクライアント互換性を確認するよう勧められています。

### 5.2 ALBのmTLS — passthroughとverify

ALBのmTLSは2モードです。**passthrough**はクライアント証明書チェーンを検証せずターゲットへ渡し、**verify**はALBがX.509v3証明書を検証して通ったリクエストだけを送ります。

| モード | ALBの動作・ターゲットが受け取るヘッダー |
|---|---|
| `passthrough` | 検証せず転送 · `X-Amzn-Mtls-Clientcert` — URLエンコードされたPEMチェーン全体（リーフ→ルート） |
| `verify` | トラストストアのチェーンとCRLを検証 · `X-Amzn-Mtls-Clientcert-Serial-Number`、`-Issuer`、`-Subject`、`-Validity`、`-Leaf` |

verifyのトラストストアはS3のCAバンドル（PEMをまとめてアップロード、個別アップロード不可）と任意のCRLで作ります。CRLは**PEMのみ**で、トラストストアに置けるCAバンドルは1つです。両モードとも**セッション再開はサポートしません**。リスナーで「Advertise CA subject names」を有効にすると、TLSの`CertificateRequest`に信頼するCAのDNを載せ、クライアントが正しい証明書を選びやすくなります。

最も重要な落とし穴は**CRLがスナップショット**であることです。トラストストアにCRLを追加すると、ALBはそのS3オブジェクトのバージョンを読み込み、S3のファイルが変わっても自動では読み直しません。失効させた証明書は、**新しいCRLを`add-trust-store-revocations`で再度追加するまで通り続けます**。AWS Private CAが失効後S3にCRLを書くまで最大30分かかり、CRLはDERで出力されるのでPEMに変換する必要があります。追加のたびに新しいrevocation IDが付き、古いIDは再利用できません。したがって**CRL更新パイプラインを自動化するか、更新が難しいなら短命のクライアント証明書を使う**設計が必要です。

その他の制約とクォータです。

- 負のシリアル番号を持つ証明書はCRLで失効できません。
- アカウントあたりトラストストア20個、トラストストアあたりCA証明書25個、チェーン深さ4、失効エントリ500,000件、CRL 30個（1ファイル50MB）、CA証明書16KB。
- **ロードバランサーあたりmTLS verifyリスナーは2つ**まで（調整不可）。
- 料金は関連付けたロードバランサーあたりトラストストア`$0.005`/時間。mTLSを使うとLCUのアクティブ接続次元が**3,000→1,500**に下がり、証明書の鍵がRSA 2K・ECDSA 256を超えると新規接続次元のLCU計算も変わります。
- コネクションログにクライアント証明書情報とTLS結果が残ります。

```bash
# トラストストア作成＋リスナーにverifyモードで関連付け
aws elbv2 create-trust-store --name partner-ca \
  --ca-certificates-bundle-s3-bucket my-trust-bucket \
  --ca-certificates-bundle-s3-key ca/bundle.pem

aws elbv2 add-trust-store-revocations \
  --trust-store-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:truststore/partner-ca/0f1e2d3c4b5a \
  --revocation-contents "RevocationType=CRL,S3Bucket=my-trust-bucket,S3Key=crl/revoked.pem"

aws elbv2 modify-listener \
  --listener-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:listener/app/api/50dc6c495c0c9188/8a7b6c5d4e3f2a1b \
  --mutual-authentication Mode=verify,TrustStoreArn=arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:truststore/partner-ca/0f1e2d3c4b5a
```

### 5.3 NLBのmTLS — verifyのみとIDフィルター

2026年11月19日にリリースされたNLBのmTLSは、**TLSリスナーのverifyモードのみ**です。ALBのようなpassthroughはなく、ターゲットはクライアント証明書データを受け取らないため、証明書による認可が必要なら**IDフィルター（client certificate identity filters）**をNLBで済ませます。

接続許可の順序は決まっています。①クライアント証明書がトラストストアのCAチェーンに連結し、チェーン内の全証明書が有効期間内か、②フィルターを設定していれば1つ以上一致するか、③CRLによる失効チェック。3つすべてを通ったときだけターゲットへ届きます。

| フィルター項目 | 内容 |
|---|---|
| フィールド | `subject-cn`、`subject-ou`、`san-dns`、`san-uri`（SPIFFE IDを含む） |
| マッチ | `exact`、`prefix`。値は1〜256文字の印字可能ASCII |
| 結合 | OR — 1つでも一致すれば許可、どれも一致しなければ拒否（フィルターがあればfail-closed） |
| 件数 | リスナーあたり最大100個。フィルターなしならチェーン・CRLを通る証明書はすべて許可 |
| 大文字小文字 | CN・OU・SAN.DNSは区別なし、SAN.URIはスキームとホストのみ区別なしでパスは区別 |
| 失敗ログ | アクセスログの`tls_verify_status`に`CertificateFilterNoMatch` |

拡張鍵用途（EKU）の検証も既定で有効です。証明書にEKUがあれば`clientAuth`（OID 1.3.6.1.5.5.7.3.2）が必要で、鍵用途（KU）があれば`digitalSignature`か`keyAgreement`が必要です。拡張がなければその検査は適用されません。チェーン深さ4、チェーンサイズ16KB、リーフのサブジェクトDN 1,024バイトが上限で、セッション再開はサポートしません。

任意設定が2つあります。`IgnoreClientCertificateExpiry`（既定`false`）を有効にすると、期限切れでも信頼チェーンに連結する証明書を許可し、`AdvertiseTrustStoreCaNames`（既定オフ）を有効にすると信頼するCAのDNをクライアントへ知らせます。IDフィルターはNLBのmTLSに**追加料金なしで含まれ**、mTLSはNLCU次元で計算されます（TLS 50件/s・3,000アクティブ→mTLS 25件/s・3,000アクティブ）。

```bash
# NLBのTLSリスナーにmTLSを適用
aws elbv2 modify-listener \
  --listener-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:listener/net/edge/1a2b3c4d5e6f7a8b/9b8c7d6e5f4a3b2c \
  --mutual-authentication Mode=verify,TrustStoreArn=arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:truststore/partner-ca/0f1e2d3c4b5a \
  --ssl-policy ELBSecurityPolicy-TLS13-1-2-2021-06
```

```mermaid
flowchart TB
  C["クライアント証明書"] --> V{"チェーン検証"}
  V -->|"失敗"| X["TLSハンドシェイク終了"]
  V -->|"通過"| F{"IDフィルター・ヘッダー転送"}
  F -->|"不一致"| X
  F -->|"一致"| R{"CRL照会"}
  R -->|"失効"| X
  R -->|"なし"| OK["ターゲットへ転送"]
```

### 5.4 ALBとNLBのどちらでmTLSするか

- **HTTPリクエストを見て認可**する必要がある、またはSubject・Issuerをヘッダーでアプリへ渡したいなら**ALB verify**です。ヘッダーが要らずチェーン検証だけならALB verifyが最も簡単です。
- **L4のTLSをそのまま保ち**（ターゲットで再終端するかTCPをそのまま受ける構成）、クライアント認証だけを前段で行うなら**NLB mTLS**です。
- クライアントが複数CAに分かれ、「特定のOU・SPIFFE IDだけ許可」のような**ID単位のポリシー**が必要ならNLBのIDフィルターがターゲットのコードを減らします。ALB verifyに同等のフィルターはないので、アプリが`X-Amzn-Mtls-*`ヘッダーを読んで判断します。
- 失効を即時反映することがセキュリティ要件なら、CRLの自動更新パイプラインを先に作るか、短命証明書で失効の必要性そのものをなくします。この判断はALB・NLBどちらにも当てはまります。

## 6. 料金・LCU予約、トラブルシューティング、チェックリスト

### 6.1 LCUとNLCU — 4次元と3次元

ALBは**LCU**の4次元（新規接続、アクティブ接続、処理バイト、ルール評価）のうち**最も大きい1つ**で課金し、NLBは**NLCU**の3次元（新規接続・フロー、アクティブ接続・フロー、処理バイト）のうち最も大きい1つで課金します。

| 次元 | ALB LCU 1個あたり | NLCU 1個あたり |
|---|---|---|
| 新規接続・フロー | 毎秒25件 | TCP 800、UDP 400、TLS 50、mTLS 25 |
| アクティブ接続・フロー | 毎分3,000件（mTLS 1,500） | TCP 100,000、UDP 50,000、TLS・mTLS 3,000 |
| 処理バイト | 毎時1GB（Lambdaターゲット0.4GB） | 毎時1GB |
| ルール評価 | 毎秒1,000回（最初の10ルール無料） | — |

- ALBのルール評価は`リクエストレート × (処理ルール数 − 10)`で、ルールが10個以下ならこの次元は無視されます。
- NLBのQUICトラフィックは既存の**UDP LCU**の範囲で計量されます。
- ALBのmTLSはアクティブ接続次元が1,500件に下がり、処理バイトにヘッダーへ挿入する証明書メタデータが含まれます。
- Target Optimizerを有効にしたターゲットグループは通常よりLCUを多く使います。

### 6.2 単価と計算例

2026年12月10日のプライスリストファイルで確認した`us-east-1`・`ap-northeast-2`の単価です（両リージョン同額）。

| 区分 | 時間あたり | 容量単位 |
|---|---|---|
| ALB | `$0.0225` | LCU-h `$0.008` |
| NLB | `$0.0225` | NLCU-h `$0.006` |
| GWLB | `$0.0125` | GLCU-h `$0.004` |
| CLB | `$0.025` | 処理GBあたり`$0.008` |
| トラストストア（mTLS） | `$0.005` | 関連付けたロードバランサーあたり |

LCU予約を使うと、予約LCU-hに同じ単価（ALB `$0.008`、NLB `$0.006`）を払い、予約を超えた使用分だけを追加で払います。新規アカウントの無料枠はCLBとALBを合わせて月750時間、ALB LCU 15個で、2025年7月15日以降の新規アカウントは最大`$200`のクレジットで受け取ります。

ドキュメントの例で感覚をつかむと、毎秒1接続（2分保持）、毎秒5リクエスト、毎秒300KB、ルール60個のALBは処理バイト次元の1.08 LCUが最大で、`1.08 × $0.008 = $0.00864/時間`、これに`$0.0225`を足して`$0.03114/時間`、30日で**`$22.42/月`**です。NLBで毎秒50本のTLS新規接続を受けると新規接続次元がちょうど1 NLCUで、`$0.0285/時間`、30日で**`$20.52/月`**です。

### 6.3 LCU予約 — 何で測り、何を先にやるか

LCU予約は、ロードバランサーが自動スケーリングで下回らない最小容量を先に確保する機能です。イベント性の急増、開始時点から高い容量が要る移行、繰り返すピークに向いています。

| 項目 | ALB | NLB |
|---|---|---|
| 測る指標 | `PeakLCUs`（毎分のSum） | `Max(ProcessedBytes)` → 2.2Mbps＝1 LCU |
| 最小予約 | 100 LCU | **2,750 LCU／AZ** |
| 既定クォータ | ロードバランサーあたり15,000 LCU | ロードバランサー・AZあたり45,000 LCU |
| リージョン予約クォータの既定 | **0** | **0** |
| 対応リージョン | 全リージョン | 9リージョン（ソウルなし） |

- **リージョンの予約LCUクォータの既定が0**なので、最初の予約にはService Quotasでリージョンクォータの増加を先に取る必要があります。この手順を飛ばすとリクエストが失敗するか、長く`pending`のままになります。
- ALBの予約はリージョン単位で確保され**AZへ均等配分**されます。AZごとにターゲットが均等にあるか先に確認します。先着順で、通常は数分、長ければ数時間かかります。前のリクエストが`provisioned`か`failed`になってから更新でき、**増やすのは回数制限なし、減らすのは1日2回**までです。
- 予約・プロビジョニングされた容量は**取り消し・終了するまで課金**が続きます。指標は課金用の`ConsumedLCUs`ではなく`PeakLCUs`で計算し、`ReservedLCUs`（毎分の予約量）、`CapacityUtilization`も併せて見ます。状態は`pending`、`provisioned`、`failed`、`rebalancing`です。
- NLBの予約はリージョンが限られます — 米国東部（バージニア・オハイオ）、オレゴン、香港、シンガポール、シドニー、東京、フランクフルト、アイルランド、ストックホルム。**ソウルはまだ対象外**です。

```bash
# ALBのLCU予約（100 LCUの例）
aws elbv2 modify-capacity-reservation \
  --load-balancer-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:loadbalancer/app/api/50dc6c495c0c9188 \
  --minimum-load-balancer-capacity CapacityUnits=100
```

### 6.4 症状別トラブルシューティング

| 症状 | 原因と対処 |
|---|---|
| アイドル後の最初のリクエストで断続的な502 | バックエンドのkeep-aliveがALBのidle timeout（60秒）より短く先に閉じる。Tomcat `keep-alive-timeout`を75秒のように大きく、`max-keep-alive-requests`も確認。HTTP/2 PINGはタイマーを更新しない |
| デプロイ・スケールイン中に5xx | ドレイニング300秒の中でターゲットが接続を切る。graceful shutdown・readiness・ドレイニング時間を合わせる |
| NLBで約5分アイドル後に切断 | TCP idle timeout 350秒。TCP keepaliveまたは`tcp.idle_timeout.seconds`（60〜6,000秒）。350秒超ならNitro V6 ENI `TcpEstablishedTimeout`も上げる |
| NLBのターゲットにプライベートIPしか見えない | `ip`＋TCP・TLSは既定で保持オフ。同一VPC・ピアリングなら`preserve_client_ip.enabled=true`、TGW・GWLB経由はPROXY Protocol v2 |
| PROXY Protocol v2を有効にしてヘルスチェックが400 | ヘルスチェックにもヘッダーが付く。パーサーがv2を扱えるか確認するか、ヘルスチェックポートを分離 |
| NLB mTLSで一部のクライアントだけ拒否 | アクセスログの`tls_verify_status`を確認。`CertificateFilterNoMatch`ならフィルター（OR）とEKU `clientAuth`を見直す。フィルターに合わない証明書は拒否 |
| ALB mTLSで失効させた証明書が通る | CRLはスナップショット。S3を変えても反映されない→`add-trust-store-revocations`を再実行。Private CAのCRL生成は最大30分、DER→PEM変換 |
| JWT検証を付けたら全部拒否 | RS256のみ、JWKSは150KB・10鍵以下、HTTPSリスナーのみ。`exp`・`iss`必須、クレーム形式（単一・配列・空白区切り）を確認 |
| Target Optimizer有効後に503 | エージェントが制御ポートに応答していない。ヘルスチェックポートを`TARGET_CONTROL_DATA_ADDRESS`と同じに、アルゴリズムはround robinか確認 |
| 特定のAZだけ503（ALB） | cross-zoneを切ったのにそのAZが空。全ターゲットグループを同じAZ集合にする |
| NLBでポート割り当てエラー | `PortAllocationErrors`を確認。ターゲット追加、またはセカンダリIPv4（`secondary_ips.auto_assigned.per_subnet` 0〜7、減らせない） |
| LCU予約が失敗・`pending`が続く | リージョン予約LCUクォータが既定0。Service Quotasで増やしてから再申請。AZごとにターゲットを均等配置 |
| NLBの予約が通らない | 対応9リージョン外（ソウルを含む）。最小2,750 LCU/AZを確認 |
| 異常なターゲットなのにトラフィックが減らない | anomaly mitigationは`weighted_random`のみ、API既定は`off`。healthyターゲット3台以上が必要 |
| 請求が想定より高い | NLB cross-zoneのAZ間転送、mTLS（アクティブ接続1,500/LCU）、Target Optimizerの追加LCU、ルール10個超を確認 |

### 6.5 実務チェックリスト12項目

1. ワークロードがL7かL4か、固定IP・PrivateLinkが必要かでALB・NLB・GWLBを選んだか。ターゲットタイプは作成後に変えられないことを反映したか。
2. ALBのidle timeout（既定60秒）より**アプリケーションのkeep-aliveを大きく**したか（Tomcat `keep-alive-timeout`・`max-keep-alive-requests`）。HTTP/2 PINGがアイドルタイマーを更新しないことをストリーミング設計に反映したか。
3. クライアントkeepalive（既定3,600秒）とzonal shift対応をあわせて考えたか。迅速なフェイルオーバーが要るなら値を下げたか。
4. ドレイニングとgraceful shutdownのタイムアウトを合わせたか。`deregistration_delay.connection_termination.enabled`がNLBにしかないことを知っているか。
5. ヘルスチェックの既定値（間隔30秒、タイムアウト5秒、正常5回、異常2回）をサービス特性に合わせたか。全ターゲットunhealthy時のfail-openを監視に反映したか。
6. リクエスト特性でルーティングを選んだか — least outstandingはHTTP/2→HTTP/1.1変換を複数リクエストとして数え、slow startを使えない。
7. ATW anomaly mitigationを使うなら`weighted_random`であること、healthyターゲット3台以上が必要なことを確認したか。
8. Target Optimizerは同時実行上限が低いワークロードにだけ、**ターゲットグループを新しく作るとき**に有効にしたか。round robinのみでLCUが増えることを料金に反映したか。
9. NLBのClient IP保持の既定値（`ip`＋TCP・TLSはオフ）を確認したか。TGW・GWLB・PrivateLink・IPv6→IPv4変換など保持できない条件ではPROXY Protocol v2を使い、ターゲットがヘルスチェックのヘッダーも処理できるか。
10. NLBのcross-zoneが既定オフであること、有効時のAZ間転送料金、オフのときAZごとに同じ容量を確保することを確認したか。NLBのidle timeout 350秒（超える場合はENI `TcpEstablishedTimeout`）とUDP 120秒固定を知っているか。
11. mTLSをALB verifyとNLB verifyのどちらで行うか決め、CRLスナップショットの更新パイプライン（または短命証明書）を設計したか。ロードバランサーあたりverifyリスナー2つ、トラストストア20個、負のシリアルは失効不可を確認したか。
12. LCU予約が必要ならリージョンクォータ（既定0）を先に上げ、`PeakLCUs`（NLBは`Max(ProcessedBytes)`）で容量を算出したか。NLB予約がソウルで使えないことと最小2,750 LCU/AZを確認したか。

### 6.6 まとめ

ロードバランサーの設計は結局**「既定値を知っているか」**に収束します。ALBはidle 60秒・ドレイニング300秒・ヘルスチェック間隔30秒、NLBはTCP idle 350秒・cross-zoneオフ・`ip` TCP/TLSのClient IP保持オフです。2025〜2026年に加わったTarget Optimizer、JWT検証、Transforms、NLBのmTLS・QUIC・加重ターゲットグループは、この既定値の上で「何を前段で終わらせるか」を選べるようにしましたが、選択ごとに併用できない組み合わせと追加料金が付きます。

接続を切ったのがALBかバックエンドかを先に切り分けると502・504・RSTの診断が速くなり、NLBでクライアントIPが見えるか・cross-zoneが有効か・予約LCUがどのリージョンで可能かまで確認すれば、障害と請求書が同時に落ち着きます。続きとしては、アプリケーションの無停止終了は[Graceful Shutdownの実務設計](/ja/posts/graceful-shutdown-design/)、VPC・NAT・PrivateLinkは[AWS VPCネットワーキング設計](/ja/posts/aws-vpc-nat-gateway-privatelink-networking-design/)、コンテナのデプロイとドレイニングは[ECS Fargate実務設計](/ja/posts/aws-ecs-fargate-architecture-deployment-scaling-design/)、前段のDDoS・ボット対策は[AWS WAFとShield実務設計](/ja/posts/aws-waf-shield-bot-control-rate-limiting-design/)、DNSルーティングとヘルスチェックは[Route 53実務設計](/ja/posts/aws-route53-dns-routing-health-checks-resolver-design/)、APIの認可とスロットリングは[API Gateway実務設計](/ja/posts/aws-api-gateway-http-rest-authorizer-throttling-design/)、長時間接続のプロトコル選択は[SSE vs WebSocket](/ja/posts/sse-vs-websocket-realtime-design/)で続きます。
