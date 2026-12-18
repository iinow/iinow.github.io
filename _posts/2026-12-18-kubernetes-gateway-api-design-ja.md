---
layout: post
title: "Kubernetes Gateway API実務設計：Ingress-NGINX終了からHTTPRoute・カナリア・TLS・Envoy Gatewayまで"
summary: "Ingress-NGINX終了を機にGateway APIへ移行する実務設計。3層の役割分離、v1.4〜v1.7のStandard昇格機能、カナリア・タイムアウト・リトライ・TLS、移行の5つの罠、Envoy Gatewayのポリシーまで整理します。"
image: /img/og/kubernetes-gateway-api-design-ja.png
image_alt: "Kubernetes Gateway API実務設計：Ingress-NGINX終了からHTTPRoute・カナリア・TLS・Envoy Gatewayまで"
category: 開発
lang: ja
ref: kubernetes-gateway-api-design
permalink: /ja/posts/kubernetes-gateway-api-design/
---

<dl class="facts">
  <div><dt>Ingress-NGINX</dt><dd>2026.03</dd></div>
  <div><dt>Gateway API</dt><dd>v1.7</dd></div>
  <div><dt>Retry</dt><dd>v1.7</dd></div>
  <div><dt>ReferenceGrant</dt><dd>v1</dd></div>
</dl>

## 「2026年3月、Ingress-NGINXはセキュリティパッチを止めます」

クラスタを開くと、十中八九 `ingress-nginx` のPodが動いています。Kubernetes初期からIngressの事実上の標準であり、多くのマネージドKubernetesプラットフォームがこのコントローラをアドオンとして提供してきました。

2025年11月12日、Kubernetes SIG NetworkとSecurity Response CommitteeはIngress NGINXの終了を公式に発表しました。

> Best-effort maintenance will continue until March 2026. Afterward, there will be no further releases, no bugfixes, and no updates to resolve any security vulnerabilities that may be discovered.

要点は、**すでにデプロイ済みのIngress-NGINXはそのまま動き続ける**ことです。Helmチャートもコンテナイメージも残ります。だから終了の日に何かが起きるわけではなく、自分で確認しないまま気づかず通り過ぎてしまいます。2026年1月29日、Steering CommitteeとSecurity Response Committeeは再び共同声明を出し、Datadogの調査を引いて「クラウドネイティブ環境のおよそ50%がこのツールに依存している」「準備できる時間はあと2か月」と明言しました。

自分のクラスタが該当するかは、コマンド一行で確認できます。

```bash
kubectl get pods --all-namespaces \
  --selector app.kubernetes.io/name=ingress-nginx
```

名前の似ている**F5のNGINX Ingress**は別プロジェクトです。Kubernetesコミュニティが終了させるのは**Ingress-NGINX**だけで、両者はデータプレーンにNGINXを使う以外は無関係です。クラウドベンダーが別途のサポート期間を設けることもあります — たとえばAKSのApplication Routingアドオンは2026年11月まで重大なセキュリティパッチのみをサポートすると表明しています。ただしそれはベンダー側が寿命を少し延ばすだけで、オープンソースプロジェクトがセキュリティパッチを止める事実そのものは変わりません。

この記事はその先の設計です。Gateway APIがなぜIngressの後継と呼ばれるのか（3層の役割分離）、v1.4からv1.7までに何がStandardへ昇格したのか、HTTPRouteでカナリア・タイムアウト・リトライ・TLSをどう使うのか、Ingress-NGINXから移すときに必ず踏む5つの罠とIngress2Gateway 1.0、最後に実装の比較とEnvoy Gatewayの拡張ポリシーまで整理します。無停止の終了順序は[Graceful Shutdown実務設計](/ja/posts/graceful-shutdown-design/)、Podの状態確認は[Kubernetes Probeとリソース制限](/ja/posts/k8s-probes-and-resources-design/)へ続きます。

## 1. なぜ今 Gateway API なのか — Ingress-NGINX終了と3層の役割分離

### 1.1 2026年3月、メンテナンスが終わる

告知の内容は明確です。2026年3月まではベストエフォートのメンテナンスが続き、それ以降は新リリースもバグ修正もセキュリティ脆弱性への対応もありません。GitHubリポジトリは読み取り専用として残り、デプロイ済みの環境やHelmチャート・イメージは引き続き使えます。Ingress-NGINXを置き換えるはずだった後継コントローラInGateも、十分に成熟しないまま一緒に終了します。

メンテナンスが崩れた理由として告知は二つを挙げます。一つは長年にわたり1〜2人が仕事の後や週末にメンテナンスしてきた人手の問題、もう一つは柔軟さが生んだ技術的負債です。

> What were once considered helpful options have sometimes come to be considered serious security flaws, such as the ability to add arbitrary NGINX configuration directives via the “snippets” annotations. Yesterday's flexibility has become today's insurmountable technical debt.

`configuration-snippet`のようにNGINXの設定をそのまま差し込むアノテーションは強力でしたが、今ではセキュリティ上の欠陥と分類されています。告知の勧告は明確です。Ingressを使い続けるなら別のコントローラへ、そうでなければ**「Ingressの現代的な後継」であるGateway APIへ**移行せよ、というものです。

### 1.2 ひとつのIngressに載ったアノテーション vs 3層の役割分離

Ingress APIは単純です。その代わりに実装側は、その単純さをねじ曲げて独自機能を**アノテーション・ConfigMap・CRD**へ押し込んできました。rewrite、regex、タイムアウト、本文サイズ、CORSがすべて `nginx.ingress.kubernetes.io/...` のような文字列キーになり、ひとつのキーがホスト全体に副作用を及ぼすこともありました（4.1節の罠です）。

Gateway APIはこの問題を**役割を分けること**で解決します。

- **`GatewayClass`** — インフラ提供者の持ち物です。どのコントローラ（データプレーン）がこのクラスを扱うかを定義します。Ingressの `ingressClassName` に相当しますが、クラスタ管理者が一度宣言すれば終わるクラスタスコープのリソースです。
- **`Gateway`** — クラスタ運用者（プラットフォームチーム）の持ち物です。リスナー（ポート・プロトコル・ホスト名）、TLS証明書、外部アドレス、どのネームスペースのルートを付けられるか（`allowedRoutes`）を決めます。
- **Routeリソース** — アプリケーション開発者の持ち物です。`HTTPRoute`・`GRPCRoute`・`TLSRoute`（v1.5でv1）、`TCPRoute`・`UDPRoute`（v1.6でv1）がパス・ヘッダのマッチング、フィルタ、バックエンドの重みを持ちます。

```mermaid
flowchart TD
  GC["GatewayClass<br/>インフラ提供者 · コントローラ"] --> GW["Gateway<br/>プラットフォーム · リスナー · TLS · アドレス"]
  GW --> HR["HTTPRoute<br/>アプリ · パス · ヘッダ一致"]
  GW --> GR["GRPCRoute<br/>gRPCルーティング"]
  GW --> TR["TLSRoute<br/>SNIパススルー"]
  HR --> SVC["Service<br/>アプリのネームスペース"]
  GR --> SVC
  TR --> SVC
  RG["ReferenceGrant<br/>ネームスペース間の許可"] -.-> HR
  RG -.-> GW
```

ネームスペースをまたぐ参照は **`ReferenceGrant`** で明示的に許可します。たとえば `app-ns` の `HTTPRoute` が `backend-ns` のServiceを指すには、**参照される側（`backend-ns`）のネームスペースに** ReferenceGrantを置きます。誰が（どのネームスペースのどの種類が）自分のリソースを参照してよいかを、リソースの所有者が決める構造です。

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: ReferenceGrant
metadata:
  name: allow-app-routes
  namespace: backend-ns        # 参照されるServiceのネームスペース
spec:
  from:
  - group: gateway.networking.k8s.io
    kind: HTTPRoute
    namespace: app-ns
  to:
  - group: ""
    kind: Service
    name: orders-api
```

仕様は「ネームスペースをまたぐGatewayとルートの接続を除き、すべてのクロスネームスペース参照にはReferenceGrantが必要」と定めています。許可がなければ実装は参照を拒否しなければならず、Grantが削除されればすでに許したアクセスも取り消す必要があります。GatewayやHTTPRouteが別ネームスペースのSecret（証明書）やServiceを指す場合も同じです。ReferenceGrantはv1.5で `v1` に昇格し、`apiVersion: gateway.networking.k8s.io/v1` で使います。

## 2. Gateway API v1.4〜v1.7 — Standardチャネルで何が変わったか

Gateway APIは二つのチャネルで配布されます。**Standard**はGAチャネルで、ここに載ったAPIは後方互換を壊す変更をしないという約束に従います。**Experimental**は `v1alpha2` のようなバージョンで、より頻繁に変わります。v1.4以降の1年ほどでStandardに載ったものが、実務の選択肢を大きく変えました。

### 2.1 バージョン別の昇格タイムライン

| バージョン | 時期 | Standard昇格 |
|---|---|---|
| v1.4 | 2025-10-06 | `BackendTLSPolicy`, `supportedFeatures`, Route rule `name` |
| v1.5 | 2026-02-27 | `TLSRoute` v1, `ListenerSet`, CORSフィルタ, `ReferenceGrant` v1 |
| v1.6 | 2026-06-29 | `TCPRoute`·`UDPRoute` v1, 実験APIグループの分離 |
| v1.7 | 2026-10-29 | HTTPRoute `retry` (`codes`·`attempts`·`backoff`) |

古い記事にある `apiVersion: gateway.networking.k8s.io/v1beta1` は古い仕様です。v1に上がったリソースは `v1` を使います。また、実装より先にCRDを上げるとコントローラが知らないリソースを黙って無視することがあるので、アップグレード前に双方のバージョンを揃え、`GatewayClass.status.supportedFeatures` で実際の対応を確認します。

### 2.2 v1.4 — GatewayからバックエンドまでのTLS、BackendTLSPolicy

v1.4（2025-10-06）の最大の変化は **`BackendTLSPolicy`** がStandardに上がったことです。それまでGateway APIには、Gatewayからバックエンドまでの区間を暗号化する標準APIがありませんでした。

- 対象は `targetRefs` で指すServiceで、**Serviceと同じネームスペース**に置く必要があります（ネームスペース境界を越えた信頼共有を防ぐ意図です）。
- `validation.hostname` はGatewayがバックエンドへ接続するときの**SNI**として使われ、既定では証明書の検証にも使われます。
- `subjectAltNames` を指定すると `hostname` はSNIとしてだけ使われ、検証はSANリストに対して行われます。SANは最大**5個**、Hostname・URI型が使えます。`hostname` の値自体も検証対象にするには、SANに併記する必要があります。
- CAは `caCertificateRefs`（v1.4で最大8個、v1.6で16個に拡大）または `wellKnownCACertificates: System` のどちらかで指定します。

同じリリースで **`GatewayClass.status.supportedFeatures`** もStandardになりました。実装がどの機能に対応するかをステータスに宣言すると、conformanceテストがその一覧に合わせて走ります。「この実装は `HTTPRouteRetryCodes` に対応しているか？」といった問いは、ドキュメントではなくクラスタのステータスで確認できます。

```bash
kubectl get gatewayclass <名前> \
  -o jsonpath='{.status.supportedFeatures}'
```

三つ目はルートルールの**`name`**フィールドです（v1.4で `HTTPRouteRule`・`HTTPRouteMatch` に追加、v1.7からStandardチャネルで名前の一意性検証）。ステータスメッセージ・ログ・ポリシーの `sectionName` が特定のルールを指せるので、ルールが複数あるルートでは名前を付けておくと運用が楽になります。

### 2.3 v1.5 — ReferenceGrant v1、TLSRoute v1、ListenerSet、CORS

v1.5（2026-02-27）は、実験段階の機能をまとめてGAに上げたリリースです。Standardへ昇格した6つは、`ListenerSet`、`TLSRoute`、HTTPRoute CORSフィルタ、クライアント証明書検証、Gateway TLS発信の証明書選択、`ReferenceGrant` です。

- **`TLSRoute` v1** — クライアントがTLSハンドシェイクで送る**SNI**を見て、バックエンドへ流します。リスナーのTLSモードは `Passthrough` と `Terminate` の二つです。Passthroughでは暗号化されたバイトストリームをそのまま流すため、Gatewayは秘密鍵も平文も見えません。相互に証明書を直接検証するmTLSや、証明書をGatewayに置けない環境に向いています。TLSRouteのCEL検証にはKubernetes 1.31以上が必要です。
- **`ListenerSet`** — Gatewayに付けるリスナーの束です。Gateway一つに64個までというリスナー上限を超えられ、リスナーの所有権をアプリチームに分けられます。ただし親Gatewayが `allowedListeners` で許可する必要があり、**既定値は不許可**です。Gatewayに付けたReferenceGrantは子のListenerSetに継承されません。
- **HTTPRoute CORSフィルタ** — `allowOrigins`（ワイルドカード `*` や `https://*.bar.com` のような準指定が可能）、`allowMethods`、`allowHeaders`、`exposeHeaders`、`allowCredentials`、`maxAge` をルートルールのフィルタとして宣言します。Ingress時代に `enable-cors` アノテーションを別ツールで真似ていた手間が消えます。
- **クライアント証明書検証（GEP-91）** と **Gateway TLS発信の証明書選択（GEP-3155）** もStandardになりました。

アップグレード時のつまずきもあります。v1.5のStandard CRDをv1.4以前のExperimentalの上にインストールすると、既存のExperimental `TLSRoute`（`v1alpha2`）が使えなくなります。またv1.5は **`safe-upgrades.gateway.networking.k8s.io`** というValidatingAdmissionPolicyを一緒に配布し、① Standard CRDの上へのExperimental CRDのインストール、② v1.5以上を入れた後のv1.5未満へのダウングレード、の二つを防ぎます。意図的に行うならこのVAPを先に削除せよ、とリリースノートが案内しています。

### 2.4 v1.6〜v1.7 — リトライがStandardへ

v1.6（2026-06-29）はL4へ範囲を広げました。`TCPRoute` と `UDPRoute` が `v1` としてGAになり、これから出る実験リソースは `gateway.networking.k8s.io` グループ内でバージョンだけ変える形ではなく、**`gateway.networking.x-k8s.io` グループと `X` 接頭辞**（`XBackend`、`XMesh`）に分かれます。`BackendTLSPolicy` のCA参照の上限も8個から16個に増えました。

v1.7（2026-10-29）で、ようやく**HTTPRouteの `retry` がStandard**になりました。フィールドは `codes`、`attempts`、`backoff` の三つです。

- `codes` — リトライするHTTPステータスコード。`500`、`502`、`503`、`504` は常に対応し、それ以外は実装の対応に依存します。
- `attempts` — **初回リクエストの後**の最大リトライ回数です。既定値は1、`2` なら最大で合計3回リクエストします。v1.6で一時的に最小値1に絞られましたが、v1.7で再び0を許可するよう下がり、`0` ならそのルールのリトライを無効にします。
- `backoff` — リトライ間隔の**基準値**です（`100ms`、`1s`）。実際の曲線とジッタは実装が決め、即座にリトライする実装はこのフィールドに対応すると名乗れません。仕様は指数バックオフとジッタを一般的な実装として紹介しています。

リトライすべき接続エラーの範囲も仕様が分けています。接続そのものが確立しなかった場合（接続タイムアウト・接続拒否・TLSハンドシェイク失敗）や、バックエンドが**処理前に**拒否した場合（HTTP/2 `REFUSED_STREAM`、gRPC `UNAVAILABLE`）はリトライを推奨し、リクエストがすでに処理されたかもしれない失敗（送信後の接続リセットなど）は既定でリトライすべきでないとしています — 非冪等リクエストには安全でないためです。この挙動はconformance機能 `HTTPRouteRetryCodes`・`HTTPRouteRetryConnectionError` に分かれており、実装の `supportedFeatures` で確認できます。

## 3. 実践HTTPRouteパターン — カナリア、タイムアウト・リトライ、TLS

### 3.1 weightでカナリア、ヘッダで事前検証

トラフィック分割は `backendRefs` の `weight` で行います。重みは比率ではなく**比例値**で、省略時は1、バックエンドが一つだけならweightにかかわらず100%を受け取ります。ヘッダ一致のルールをもう一つ置けば、「まずテストトラフィックだけを新バージョンへ、次に重みを上げる」カナリアの手順をそのまま表現できます。一致が具体的なほど優先度が高いので、`x-canary: true` のリクエストはweightルールよりヘッダルールに先に当たります。

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: orders-canary
  namespace: app-ns
spec:
  parentRefs:
  - name: prod-gateway
    sectionName: https
  hostnames:
  - orders.example.com
  rules:
  - name: canary-header
    matches:
    - headers:
      - name: x-canary
        value: "true"
    backendRefs:
    - name: orders-v2
      port: 8080
  - name: weighted-split
    matches:
    - path:
        type: PathPrefix
        value: /v1/orders
    filters:
    - type: RequestMirror
      requestMirror:
        backendRef:
          name: orders-v2-shadow
          port: 8080
    backendRefs:
    - name: orders-v1
      port: 8080
      weight: 90
    - name: orders-v2
      port: 8080
      weight: 10
```

`RequestMirror` フィルタは同じリクエストを複製して別のバックエンドへ送り、応答は無視します。v1.2からは `percent`（整数）や `fraction` で一部の割合だけミラーでき、新バージョンに本番トラフィックの一部だけを流してエラー率や遅延を比べるのに向いています。ミラーリングはあくまで副次効果でクライアント応答の遅延には影響しませんが、複製されたリクエストがバックエンドの書き込みを二重に起こさないよう、`GET` のような読み取り専用パスにだけ付けるのが安全です。

### 3.2 timeoutsとretry — 予算はリクエスト全体に、試行は短く

`timeouts` はv1.2からStandardです。`request` はクライアントのリクエストに応答するまでの全体時間、`backendRequest` はGatewayからバックエンドへの**個々の試行**の時間です。`backendRequest` は `request` より大きくできず、`0s` はそのタイムアウトを無効にする意味です。

```yaml
    timeouts:
      request: 2s
      backendRequest: 500ms
    retry:
      codes: [503, 504]
      attempts: 2
      backoff: 100ms
```

`retry` と併用するときのルールが重要です。**`request` が設定されていれば、初回リクエストとすべてのリトライがその時間内に終わらなければなりません。** 残っているリトライは取り消され、Gatewayはタイムアウトエラーを返します。`backendRequest` は試行ごとに適用され、500ms以内に応答がなければその試行を打ち切って次の試行を送ります。

数字を計算してみると、この組み合わせは500ms × 3回（初回1 + リトライ2）= 1.5sにバックオフ2回200msを加えて1.7s、`request` 2sにちょうど収まります。公式ガイドの例（`request: 2s`、`backendRequest: 500ms`、`attempts: 3`）は計算上500ms × 4回 = 2.0sとなり、バックオフが入る余地がありません。リトライを入れるときは**「試行回数 × backendRequest + バックオフ合計 < request」**を自分で計算して決めるのが良いです。

非冪等リクエスト（冪等キーのない `POST`）では `retry` に慎重であるべきです。仕様はリクエストが処理されたかもしれない失敗を既定でリトライしないよう求めますが、接続エラーのリトライや実装設定によっては重複リクエストが生じ得ます。決済・注文の経路なら、Gatewayのリトライに頼らず、[冪等キー](/ja/posts/idempotency-key-design/)や[サーキットブレーカーとリトライ実務設計](/ja/posts/circuit-breaker-and-retry-design/)の原則をアプリケーション側にも置くのが安全です。階層別の予算設計は[タイムアウトとコネクションプール実務設計](/ja/posts/timeout-and-connection-pool-design/)と併せてどうぞ。

### 3.3 TLSの3モデル — Terminate、Passthrough、Re-encryption

Gateway APIにおけるTLSは三つのモデルに整理されます。

```mermaid
flowchart TD
  C["クライアントのTLS接続"] --> Q{"Gatewayが<br/>復号するか?"}
  Q -->|"はい · 証明書はGateway"| T["Terminate<br/>エッジ終端"]
  Q -->|"いいえ · SNIのみ"| P["TLSRoute Passthrough<br/>エンドツーエンド暗号化"]
  T --> B{"バックエンドまで<br/>再暗号化するか?"}
  B -->|"いいえ"| H["HTTPでバックエンド通信"]
  B -->|"はい · BackendTLSPolicy"| R["Re-encryption<br/>終端後に再暗号化"]
```

**Edge Terminate** は最も一般的な方式です。Gatewayのリスナーが `mode: Terminate` で証明書を持って復号し、HTTPでバックエンドへ渡します。

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: prod-gateway
  namespace: infra
spec:
  gatewayClassName: envoy-gateway
  listeners:
  - name: https
    protocol: HTTPS
    port: 443
    hostname: orders.example.com
    tls:
      mode: Terminate
      certificateRefs:
      - kind: Secret
        name: orders-tls
    allowedRoutes:
      namespaces:
        from: Selector
        selector:
          matchLabels:
            gateway-access: "true"
```

**End-to-End Passthrough** はGatewayが証明書を持たず、SNIだけを見て `TLSRoute` で流します。リスナーに `mode: Passthrough` を置き、`TLSRoute` を付けます。

**Re-encryption** は両者を混ぜます。Gatewayで一度復号（`Terminate`）した後、バックエンド区間を再び暗号化します。そこで区間の設定を担うのが2.2節の `BackendTLSPolicy` です。

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: BackendTLSPolicy
metadata:
  name: orders-upstream-tls
  namespace: app-ns             # Serviceと同じネームスペース
spec:
  targetRefs:
  - group: ""
    kind: Service
    name: orders-api
  validation:
    hostname: orders-api.app-ns.svc.cluster.local
    wellKnownCACertificates: System
```

まとめると、**パスルーティングが必要ならTerminate（必要ならBackendTLSPolicyも）**、**エンドツーエンドの暗号化を保つ必要がある、またはGatewayに鍵を置けないならPassthrough** です。社内CAやスタンプ証明書を使うサービスメッシュと連携する場合は、TLS終端点とロードバランシング層を一緒に見る必要があり、そのあたりは[gRPC実務設計](/ja/posts/grpc-production-design/)で扱っています。

## 4. Ingress-NGINX移行の5つの罠とIngress2Gateway 1.0

### 4.1 5つの罠 — 変換表が合っていても挙動が違う

IngressからHTTPRouteへ移すとき、最も危険なのはYAMLが間違っていることではなく、**同じYAMLが違う動きをすること**です。Kubernetes公式ブログ「Before You Migrate: Five Surprising Ingress-NGINX Behaviors You Need to Know」（2026-02-27）がまとめた5つを順に挙げます。

**① 正規表現はプレフィックス一致かつ大文字小文字を無視**

Ingress-NGINXの正規表現マッチングは既定で**プレフィックス一致かつ大文字小文字を区別しません**。`use-regex: "true"` とともに `/[A-Z]{3}` のようなパターンを入れると、`/uuid` や `/uuid/other` のように3文字で始まるすべてのパスが一致します。一方、Istio・Envoy Gateway・KgatewayのようなEnvoy系実装の `RegularExpression` は**文字列全体の大文字小文字を区別する**一致です。同じパターンをそのまま移すと `/uuid` は一致せず404になります。挙動を保つには `(?i)/[a-z]{3}.*` のように明示します。

**② `use-regex: "true"` は同じホストのすべてのパスに伝播する**

どれか一つのIngressに `use-regex: "true"` が付くと、そのホストを使う**すべてのIngressのすべてのパス**が正規表現として扱われます。`Exact` と書いた `/Header`（打ち間違い）も大文字小文字を無視するプレフィックス正規表現になり、`/headers` のリクエストが一致してしまいます。Gateway APIは `Exact`・`Prefix` を正規表現として黙って解釈しないので、そのまま移すと `/headers` が404になります。意図的に保つなら `RegularExpression` と `(?i)/Header` に変えるか、打ち間違いを直して `Exact` の `/headers` にするのが良いです。

**③ `rewrite-target` は暗黙に正規表現を有効にする**

`nginx.ingress.kubernetes.io/rewrite-target` を持つIngressがホストに一つでもあると、`use-regex` を書いていなくても**そのホスト全体が正規表現として**扱われます。Gateway APIの `URLRewrite` フィルタはそうした暗黙の変換をしないため、Ingress-NGINXで偶然一致していた打ち間違いのパスがHTTPRouteでは404になります。

**④ 末尾スラッシュなしのリクエストは自動で301リダイレクトされる**

`/my-path/` を `Exact` にしたIngressに `/my-path` で来ると、Ingress-NGINXは404ではなく301で `/my-path/` へ送ります。適合する（conformant）Gateway API実装は、このようなリダイレクトを**黙って作りません**。クライアントがこの301に依存しているなら、HTTPRouteに `RequestRedirect` フィルタで明示する必要があります。

```yaml
  rules:
  - matches:
    - path:
        type: Exact
        value: /my-path
    filters:
    - type: RequestRedirect
      requestRedirect:
        statusCode: 301
        path:
          type: ReplaceFullPath
          replaceFullPath: /my-path/
  - matches:
    - path:
        type: Exact
        value: /my-path/
    backendRefs:
    - name: my-service
      port: 8000
```

**⑤ URL正規化は実装ごとに違う**

Ingress-NGINXはマッチングの前に**URLを正規化**します。`.` セグメントの除去、`..` で前のセグメントを消す処理、連続スラッシュ（`//`）の結合です（RFC 3986 §6.2）。Gateway APIはURL正規化を標準として定めておらず、Istio・Envoy Gateway・Kgatewayは `.`・`..` を既定で正規化しますが、細部は実装ごとに異なります。`//` の結合のように既定値が分かれる項目は実装のドキュメントを確認し、`..`・`//`・`.` を含む実際のリクエストでテストすべきです。

5つに共通するのは、**エラーを出さずに黙って違う動きをする**ことです。移行の前に、同じ `curl` 一覧をIngress-NGINXと新しいGatewayの両方に投げ、ステータスコードと `Location` ヘッダを比べる手順が欠かせません。

### 4.2 Ingress2Gateway 1.0 — 変換は自動、判断は手動

前の罠を一つずつ手で向き合わなくて済むようにSIG Networkが作った変換ツールが **Ingress2Gateway** です。2026年3月20日に公開された1.0はIngress-NGINX対応を大きく広げました。1.0以前は3つだけ変換していましたが、1.0はCORS・バックエンドTLS・正規表現・パスrewriteなど**30を超えるアノテーション**を変換します。各アノテーションの組み合わせについて、実際のIngress-NGINXコントローラと複数のGateway APIコントローラを起動し、ルーティング・リダイレクト・rewriteの挙動が同じかを比べるコントローラレベルの統合テストも含みます。

```bash
ingress2gateway print --providers=ingress-nginx --all-namespaces > gwapi.yaml
# 実装の拡張まで一緒に出力するなら
ingress2gateway print --providers=ingress-nginx --namespace my-api \
  --emitter envoy-gateway > gwapi.yaml
```

ツールの本当の価値は変換結果より**警告ログ**にあります。`configuration-snippet` は対応していないとWARNを出し、`proxy-body-size` は標準Gateway APIに対応フィールドがないと知らせます。`proxy-read-timeout`・`proxy-send-timeout` には `timeouts.request` へのベストエフォート変換をしたという警告が付きます。正規表現のパスは `(?i)/users/(\d+).*` のようにIngress-NGINXの大文字小文字を無視するプレフィックス意味論を保ったパターンで出てきて、「大文字小文字を区別しない正規表現を使っているので変えたい場合がある」というINFOメッセージが添えられます。公式ブログは、多くの組織は `(?i)` と末尾の `.*` を外して厳密な大文字小文字区別の一致に変えた方が良いと勧めています。URL正規化はGateway APIが標準で対応しないという警告も出ます。

切り替え自体は一度に行いません。Gateway APIのユーザーガイドは、Ingress-NGINXを消さずに**Gatewayを並べて起動して別々の外部IPを受け取り**、検証が済んだホストから重み付きDNSでトラフィックを移すよう勧めています。

```mermaid
flowchart TD
  A["Ingressの棚卸し<br/>アノテーション全数調査"] --> B["ingress2gateway print<br/>--providers=ingress-nginx"]
  B --> C["警告を確認<br/>未対応のアノテーション"]
  C --> D["HTTPRouteを調整<br/>regex · rewrite · redirect"]
  D --> E["並行デプロイ<br/>Ingress · Gateway別LB IP"]
  E --> F["重み付きDNSで<br/>段階的に切り替え"]
  F --> G["差分確認後に<br/>Ingressを撤去"]
```

## 5. 主な実装の比較とEnvoy Gatewayの拡張ポリシー

### 5.1 4つの実装をひと目で

Gateway APIはAPIにすぎず、データプレーンは実装が決めます。実務でよく比べられる4つは次のとおりです。

- **Envoy Gateway** — Envoy Proxyベースです。`BackendTrafficPolicy`・`SecurityPolicy` といった独自CRDで、レート制限・サーキットブレーカー・リトライ・JWT/OIDCを**宣言的に**扱います。ポリシーAPIが最もきめ細かい実装とされます。
- **Cilium Gateway** — Cilium CNIの中に入っているeBPFベースの実装です。カーネルでL3/L4/L7をまとめて処理して高性能で、ネットワークポリシーと組み合わせやすいです。ただし **`kubeProxyReplacement=true`**（と `l7Proxy=true`）が前提で、HTTPのレート制限は未対応なので（Issue #33500）別の手段が必要です。
- **NGINX Gateway Fabric** — NGINX（F5）が提供する公式のGateway API実装です。NGINXの運用経験があるチームには親しみやすい一方、Ingress-NGINXとは別プロジェクトなのでアノテーションはそのまま通りません。
- **Istio Gateway** — EnvoyベースですがIstioのコントロールプレーンと結合し、自動mTLS・トラフィック管理・サービスメッシュを一緒に使えます。メッシュなしでゲートウェイとしてだけ使うこともできます。

### 5.2 Envoy Gatewayの拡張ポリシー — targetRefs・targetSelectorsとmergeType

ポリシーが必要なとき、まず目に入る実装がEnvoy Gatewayです。ポリシーCRDの設計がGateway APIのattached policyパターンをよく踏襲しています。

- **`BackendTrafficPolicy`** — `rateLimit`（`local`/`global`ルール）、`circuitBreaker`（`maxConnections`・`maxPendingRequests`・`maxParallelRequests`・`maxParallelRetries` の既定値1024、`retryBudget`）、リトライなどをルート・ゲートウェイ・バックエンドに付けます。
- **`SecurityPolicy`** — JWT/OIDC認証、外部認証（ext-authz）、クライアントIPの許可・拒否、CORSなどを担います。TCPRoute・UDPRouteにはリクエストがないため、IPベースの認証だけが適用されます。
- **対象指定** — `targetRefs`（直接参照）と `targetSelectors`（ラベル選択）の二方式があり、**どちらかに一致すれば適用**されます。対象は `Gateway`、`ListenerSet`、`HTTPRoute`、`GRPCRoute`、`TCPRoute`、`UDPRoute`、`TLSRoute` です。ポリシーと対象は**同じネームスペース**に置く必要があります。
- **ポリシー統合（`mergeType`）** — `StrategicMerge`（戦略的マージ）または `JSONMerge`（RFC 7396）。プラットフォームチームがGatewayレベルに既定値を置き、アプリチームがルートレベルに自分の値を足す階層を作れます。`mergeType` は**ルートのような子リソースの対象にだけ**設定でき、`Gateway`・`ListenerSet` の対象には付けられません。空にすると統合は行われず、最も具体的なポリシー一つだけが適用されます。同じ機能が両方にある場合は子が優先します。またGatewayのリスナーとListenerSetのリスナーは兄弟スコープなので、ListenerSet経由で付いたルートポリシーはGatewayリスナーのポリシーとは統合されません。

```yaml
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: BackendTrafficPolicy
metadata:
  name: orders-route-policy
  namespace: app-ns
spec:
  targetRefs:
  - group: gateway.networking.k8s.io
    kind: HTTPRoute
    name: orders-canary
  mergeType: StrategicMerge
  rateLimit:
    local:
      rules:
      - limit:
          requests: 100
          unit: Second
  circuitBreaker:
    maxConnections: 1024
    maxPendingRequests: 1024
    maxParallelRequests: 1024
```

`rateLimit` の設計は[API Rate Limiting実務設計](/ja/posts/api-rate-limiting-design/)の原則を、`circuitBreaker` とリトライは[サーキットブレーカーとリトライ実務設計](/ja/posts/circuit-breaker-and-retry-design/)の原則を宣言的に移したものです。ただしこれらはGateway API標準ではなく実装の拡張なので、実装を変えればポリシーCRDも書き直すことになります。共通部分（ルーティング・重み・タイムアウト・リトライ）は標準リソースに置き、差が出る部分だけを拡張CRDに置くのが可搬性を保つ方法です。

### 5.3 選び方

```mermaid
flowchart TD
  Q["Gateway API実装の選択"] --> A{"サービスメッシュを<br/>すでに使っているか?"}
  A -->|"はい · Istio"| I["Istio Gateway<br/>自動mTLS · メッシュ統合"]
  A -->|"いいえ"| B{"レート制限・JWTなどの<br/>ポリシーCRDが必要か?"}
  B -->|"はい"| E["Envoy Gateway<br/>BackendTrafficPolicy · SecurityPolicy"]
  B -->|"いいえ"| C{"Cilium CNIの<br/>eBPF層を使うか?"}
  C -->|"はい"| CI["Cilium Gateway<br/>kubeProxyReplacementが前提"]
  C -->|"いいえ"| N["NGINX Gateway Fabric<br/>NGINX運用経験を活用"]
```

## 6. まとめ — 導入前のチェックリスト

- **棚卸し** — `kubectl get pods -A -l app.kubernetes.io/name=ingress-nginx` で利用有無を確認し、ホスト・パスごとのアノテーション（`use-regex`、`rewrite-target`、`configuration-snippet`、`proxy-*`）を全数調査する。
- **役割分離** — `GatewayClass`（インフラ）、`Gateway`（プラットフォーム）、`HTTPRoute`・`GRPCRoute`・`TLSRoute`（アプリ）にリソースを分け、クロスネームスペース参照は `ReferenceGrant`（v1）で許可する。
- **バージョン** — v1.5以上なら `ReferenceGrant`・`TLSRoute` `v1`・`ListenerSet` が使え、`retry` はv1.7からStandard。CRDを上げる前に実装のリリースノートと `GatewayClass.status.supportedFeatures` を確認する。
- **罠のテスト** — regex（プレフィックス・大文字小文字）、`use-regex` の伝播、`rewrite-target` の暗黙正規表現、末尾スラッシュの301、URL正規化の5つを、同じ `curl` 一覧で2つのコントローラに投げて比べる。
- **ツール** — `ingress2gateway print` で移すが、警告ログをすべて読む。並行デプロイ（別LB IP）の後、重み付きDNSでホスト単位に段階移行する。
- **TLS** — パスルーティングが必要ならTerminate、エンドツーエンド暗号化や鍵をGatewayに置けない場合はTLSRoute Passthrough、内部再暗号化は同じネームスペースの `BackendTLSPolicy` で行う。
- **タイムアウト・リトライ** — `backendRequest ≤ request`、リトライ全体が `request` 内に収まるよう計算し、非冪等リクエストは冪等キーと一緒に設計する。
- **実装** — ポリシーCRDが必要ならEnvoy Gateway、eBPF性能・CNI統合ならCilium Gateway、メッシュ統合ならIstio、NGINX経験ならNGINX Gateway Fabricを検討する。

Ingress-NGINXの終了は「コントローラを一つ替えること」ではなく、**ネットワーク設定の所有権を役割ごとに分ける移行**です。Ingress時代には一つのリソースにアノテーションとして載っていたリダイレクト・正規表現・タイムアウト・TLSが、Gateway APIではそれぞれ自分の居場所を持つフィールドになります。その居場所を一度きちんと決めておけば、次に実装を替えるときにも移すべきものは標準リソースだけで済みます。あわせて読みたい記事：[Graceful Shutdown実務設計](/ja/posts/graceful-shutdown-design/)、[Kubernetes Probeとリソース制限実務設計](/ja/posts/k8s-probes-and-resources-design/)、[サーキットブレーカーとリトライ実務設計](/ja/posts/circuit-breaker-and-retry-design/)、[API Rate Limiting実務設計](/ja/posts/api-rate-limiting-design/)、[gRPC実務設計](/ja/posts/grpc-production-design/)。
