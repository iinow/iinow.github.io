---
layout: post
title: "Kubernetes オートスケーリング実践設計 — HPA・KEDA・Karpenter・VPA の組み合わせと注意点"
summary: "Kubernetes オートスケーリングの実践設計。HPA v2 の behavior と 1.37 の tolerance・scale-to-zero、KEDA 2.21 のイベント駆動とセキュリティ修正、Karpenter 1.15 のノード管理、VPA 1.8 の In-Place・衝突回避まで解説します。"
image: /img/og/k8s-autoscaling-hpa-keda-karpenter-design-ja.png
image_alt: "Kubernetes オートスケーリング実践設計 — HPA・KEDA・Karpenter・VPA の組み合わせと注意点"
category: 開発
lang: ja
ref: k8s-autoscaling-hpa-keda-karpenter-design
permalink: /ja/posts/k8s-autoscaling-hpa-keda-karpenter-design/
---

<dl class="facts">
  <div><dt>Kubernetes</dt><dd>v1.37</dd></div>
  <div><dt>KEDA</dt><dd>v2.21.2</dd></div>
  <div><dt>Karpenter</dt><dd>v1.15.3</dd></div>
  <div><dt>VPA</dt><dd>v1.8.1</dd></div>
</dl>

## オートスケーリングは 1 つのコンポーネントを有効にする作業ではない

Kubernetes クラスターを運用していると、負荷が高まったときに必ず 3 か所でボトルネックが生まれます。1 つ目は Pod の数が足りないこと、2 つ目は Pod を載せるノードが足りないこと、3 つ目は Pod に設定した CPU・メモリのリクエストが実際の使用量とずれていることです。HPA だけを有効にすると 1 つ目の壁は越えられますが、2 つ目と 3 つ目でまた止まります。KEDA を足せばイベントに応じて 0 まで縮められますが、パーティション数とノード容量という天井はそのまま残ります。オートスケーリングは「何を増やすか」を分けて設計する作業であり、オートスケーラーを 1 つインストールする作業ではありません。

2026 年 12 月時点で、この 4 つの部品はどれも最近のバージョンを出しています。

- **Kubernetes v1.37**（2026-08-26）— HPA のメトリクスごとの `tolerance` フィールドが GA になり（`HPAConfigurableTolerance`、v1.33 でアルファ導入）、`minReplicas: 0` によるスケールツーゼロ（`HPAScaleToZero`）がベータになり既定で有効になりました。
- **KEDA v2.21.2**（2026-12-16）— セキュリティ修正 3 件を含むセキュリティリリースです。同じ 2.21 系の v2.21.0（2026-09-23）が深刻度 Critical の CVE-2026-77524 を修正しています。
- **Karpenter v1.15.3**（2026-12-15）— v1.15 系の最新パッチです（1.15.0 は 2026-10-10）。
- **VPA v1.8.1**（2026-10-21）— 1.8.0（2026-09-23）に続くパッチで、Kubernetes 1.36〜1.38 に対応します。

本稿はバージョン紹介ではなく、稼働中のクラスターですぐ手を入れる 6 つの論点を扱います。

1. 4 つのオートスケーラーの役割分担と全体ループ
2. HPA v2 — `behavior` の既定値、1.37 の `tolerance`、`minReplicas: 0`、フラッピング防止
3. KEDA 2.21 — `ScaledObject` と `ScaledJob`、Kafka・Prometheus トリガー、2.21.0〜2.21.2 のセキュリティ上の注意
4. Karpenter 1.15 — `NodePool`、`Balanced` 統合ポリシー、Disruption Budget、Graceful Shutdown
5. VPA 1.8 — 5 つの `updateMode`、In-Place Resize、HPA との衝突を避ける組み合わせ
6. 実務のトラブルシューティングとチェックリスト

Probe とリソース制限、OOMKilled・CPU スロットリングの基礎は [Kubernetes Probe とリソース制限の実践設計](/ja/posts/k8s-probes-and-resources-design/)で、デプロイ中に 502 を防ぐ終了順序は [Graceful Shutdown 実践設計](/ja/posts/graceful-shutdown-design/)で先に読むとよいでしょう。この記事はその上で「何個を、いつ、どの信号を見て増やすか」を扱います。

## 1. 4 つのオートスケーラーの役割分担と全体ループ

### 1.1 調整する軸がそれぞれ違う

名前が似ていて紛らわしいですが、4 つのツールは異なるオブジェクトを調整します。

- **HPA（HorizontalPodAutoscaler）** — Deployment や StatefulSet などのワークロードの `replicas` を調整します。コア API（`autoscaling/v2`）に含まれるため追加インストールは不要です。CPU・メモリなどのリソースメトリクスや、カスタム・外部メトリクスを見てレプリカ数を増減します。
- **KEDA** — イベントソース（Kafka の lag、メッセージキューの長さ、Prometheus のクエリ結果など）を読み、0↔1 の切り替えを自分で処理し、1↔N は内部で作った HPA に任せます。HPA では扱えない「Pod が 0 個のときにも存在する信号」を外部メトリクスとして引き出すのが本質的な役割です。
- **Karpenter** — Pod ではなく**ノード**を調整します。スケジュールできない Pod を見て必要なノードをプロビジョニングし、余ったノードを統合（consolidation）・ドリフト・期限切れ・修復で整理します。
- **VPA（VerticalPodAutoscaler）** — Pod の `requests`・`limits` を調整します。個数を増やす代わりに、「Pod 1 個にどれだけ与えるか」を過去の使用量から再計算します。

### 1.2 一覧比較

| 項目 | HPA | KEDA | Karpenter | VPA |
|---|---|---|---|---|
| 調整対象 | ワークロードの `replicas` | ワークロードの `replicas` と Job | ノード（`NodeClaim`） | コンテナの `requests`・`limits` |
| 入力信号 | CPU・メモリ、カスタム・外部メトリクス | 60 種類以上のスケーラー（Kafka・Prometheus・キューなど） | スケジュールできない Pod、ノードの価格・容量 | 過去の CPU・メモリ使用量、OOM イベント |
| 方向・範囲 | 1↔N（1.37 から限定的に 0↔N） | 0↔1 は KEDA、1↔N は HPA | ノード数の増減・置き換え | requests・limits の引き上げ・引き下げ |
| 適用タイミング | 15 秒の同期周期、安定化ウィンドウ | `pollingInterval` 既定 30 秒、`cooldownPeriod` 既定 300 秒 | プロビジョニングは数十秒〜数分 | 推奨は常時、適用はモード次第 |
| 主な制約 | リクエストがないと utilization が未定義 | パーティション数・`maxReplicaCount` の天井 | NodePool `limits`、インスタンスの可用性、PDB | 同じリソースメトリクスでの HPA 併用は不可 |
| 典型的な失敗 | フラッピング、スケールアップの遅れ、メモリの誤解 | パーティション数で停止、0 から起きない | Pending の放置、PDB による統合の阻害 | 推奨変更による Pod 再作成、HPA との追いかけ合い |

### 1.3 全体ループ

```mermaid
flowchart TD
  T["トラフィック・イベントソース (HTTP、Kafka、キュー)"] --> K["KEDA (外部メトリクス・0↔1 の有効化)"]
  T --> MS["メトリクスサーバー (CPU・メモリ使用量)"]
  K --> H["HPA (1↔N・behavior)"]
  MS --> H
  H --> R["Deployment の replicas 変更"]
  R --> PP["Pod 増加 → 容量不足なら Pending"]
  PP --> KP["Karpenter (NodePool・NodeClass)"]
  KP --> N["ノードのプロビジョニング・統合"]
  N --> MS
  V["VPA の推奨 (requests を調整)"] --> R
  V -.->|"同じ CPU メトリクスは不可"| H
```

- **上半分（Pod 数）** — KEDA がイベント信号を外部メトリクスとして公開し 0↔1 を担当すると、1↔N は HPA が `behavior` の規則に従って決めます。
- **下半分（ノード）** — HPA が増やした Pod が既存ノードに収まらなければ Pending になり、Karpenter が NodePool の要件に合うノードを立ち上げます。負荷が引けば HPA がレプリカを減らし、空のノードや過小利用のノードを Karpenter が片付けます。
- **右側（requests）** — VPA が調整した requests は Pod スペックを変え、その瞬間に HPA が見る utilization の分母が変わります。ですから VPA の点線は HPA と交わらないように引いてあります。

### 1.4 つなぎ目で生まれる遅延と制約

1. **スケールアップは即座には起きない。** HPA は 15 秒ごとに判断し、新しい Pod はスケジュール・イメージ取得・起動・Probe 通過を経てからトラフィックを受けます。ノードも新しく立ち上げる必要があれば、Karpenter のプロビジョニングで数十秒から数分がさらに加わります。遅延に敏感なサービスは `minReplicas` に余裕を持たせるか、予備ノードや一時停止用の Pod（pause pod）でヘッドルームを確保します。イメージが大きく起動が遅いとその遅延はそのまま膨らむので、イメージを小さくする方法は [Spring Boot Docker イメージ最適化実践設計](/ja/posts/spring-boot-docker-image-optimization/)を参照してください。
2. **HPA だけでは CPU・メモリで 0 まで縮められない。** Pod が 0 個になると CPU・メモリのメトリクスを出す主体がいなくなるためです。v1.37 の `minReplicas: 0` も Object・External メトリクスがあるときだけ動作します。ここが KEDA の主戦場です。
3. **VPA の推奨はノードサイズに左右される。** VPA がどれだけ大きな requests を推奨しても、最大インスタンスの allocatable を超えれば Pod は Pending になります。`maxAllowed` で上限を掛け、Karpenter NodePool のインスタンス制約と合わせて見る必要があります。
4. **Karpenter の統合（consolidation）は Pod を立ち上げ直す。** コストを下げる代わりに Pod を追い出すので、PDB と終了猶予が支えになっていないと、統合が止まるか可用性が揺らぎます。

## 2. HPA v2 の実践設定 — behavior、tolerance、scale-to-zero

### 2.1 計算式と既定の動作

HPA コントローラーは基本的に、現在のメトリクス値と目標値の比率から望ましいレプリカ数を計算します。

`desiredReplicas = ceil(currentReplicas × currentMetricValue / desiredMetricValue)`

例えば目標が `100m` で現在の平均使用量が `200m` なら比率は 2.0 でレプリカを 2 倍にし、`50m` なら 0.5 で半分にします。ただし比率が 1.0 に十分近い場合（既定の許容誤差 10%、つまり 0.9〜1.1）は何もしません。この許容誤差をクラスター全体の既定値として変えるのが kube-controller-manager の `--horizontal-pod-autoscaler-tolerance` フラグです。

実務で見落としやすい細かい動作もあります。

- **同期周期** — `--horizontal-pod-autoscaler-sync-period` は既定 15 秒で、そのたびにメトリクスを読んで判断します。
- **下げるときの安定化** — 別途指定しなければ、`--horizontal-pod-autoscaler-downscale-stabilization` の既定 5 分間の推奨値のうち**最も高い値**を使います。一瞬の負荷低下ですぐ縮まないという意味です（`behavior.scaleDown.stabilizationWindowSeconds` を指定すればそちらが優先されます）。
- **起動中の Pod とメトリクス欠落** — CPU メトリクスでは、まだ Ready でない Pod をスケールアップ計算で 0% 消費として保守的に扱います。関連フラグは `--horizontal-pod-autoscaler-initial-readiness-delay`（既定 30 秒）と `--horizontal-pod-autoscaler-cpu-initialization-period`（既定 5 分）です。JVM のように起動中に CPU を多く使うアプリは、`startupProbe` でこの区間を覆わないと起動と同時に HPA が過剰に増やします。
- **メトリクスが複数あるとき** — 各メトリクスから計算した desiredReplicas のうち**最も大きい値**を選びます。あるメトリクスが取得できず、他のメトリクスが縮小を提案している場合は縮小をスキップし、拡大の提案はそのまま採用します。
- **リクエストがなければ utilization は定義されない。** Pod（Pod レベルの requests がなければ通常・サイドカーコンテナの合計）にそのリソースのリクエストがなければ、そのメトリクスは無視され、CPU だけの HPA なら何も起きません。`kubectl describe hpa` に `unknown` や `FailedGetResourceMetric` が見えたら、まず requests を確認します。

### 2.2 behavior の既定値 — 15 秒か 60 秒か

`autoscaling/v2` の `behavior` を空にすると、コントローラーは次の既定値を使います。

| 方向 | `stabilizationWindowSeconds` | 既定の `policies` | 既定の `selectPolicy` |
|---|---|---|---|
| `scaleUp` | 0（安定化なし） | 15 秒あたり最大 4 個**または** 15 秒あたり最大 100% の大きい方 | `Max` |
| `scaleDown` | 300 | 15 秒あたり 100%（minReplicas まで縮小可能） | `Max` |

ここにドキュメント間の不一致があります。Kubernetes API リファレンスの `HorizontalPodAutoscalerBehavior` の説明には scaleUp の既定値が「60 秒あたり 4 個、または 60 秒あたり 2 倍」と書かれていますが、同じページの `HPAScalingRules` の説明は「15 秒のウィンドウで 4 個または 2 倍」であり、コンセプトドキュメントの既定 behavior の例とコントローラーの既定値も `periodSeconds: 15` です。実際の挙動を計算するときは **15 秒**を基準にします。

以下は運用でよく使う形です。

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: order-api
  namespace: prod
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: order-api
  minReplicas: 3
  maxReplicas: 40
  metrics:
  - type: Resource
    resource:
      name: cpu
      target:
        type: Utilization
        averageUtilization: 60
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 0
      tolerance: 0.05          # 5% — v1.37 で GA
      selectPolicy: Max
      policies:
      - type: Percent
        value: 100
        periodSeconds: 15
      - type: Pods
        value: 4
        periodSeconds: 15
    scaleDown:
      stabilizationWindowSeconds: 300
      tolerance: 0.1           # 10%
      selectPolicy: Max
      policies:
      - type: Percent
        value: 100
        periodSeconds: 15
```

- `selectPolicy: Max` はポリシーのうち**最も大きく変更できる**ものを選びます。`Min` ならより保守的な方が適用され、`Disabled` はその方向のスケーリングを止めます。
- `policies` は 2 つでなくても構いません。「15 秒に 4 個ずつだけ」のように絶対量で抑えたいなら `Pods` ポリシー 1 つで足ります。急増時に 4 個ずつでは物足りなければ `Percent` を並べて `Max` にします。
- `stabilizationWindowSeconds` は最大 3600 秒、`periodSeconds` は最大 1800 秒まで指定できます。

### 2.3 Kubernetes v1.37 — メトリクスごとの tolerance が GA

v1.37（2026-08-26）で KEP-4951 の `HPAConfigurableTolerance` が GA になりました。v1.33 でアルファに入った機能なので、1.33〜1.36 のクラスターではフィーチャーゲートを有効にする必要がありましたが、今は固定されて無効化・オプトアウトはできません（ゲートを明示しても Kubernetes は無視し、エラーも出しません）。

- `spec.behavior.scaleUp.tolerance` と `scaleDown.tolerance` に方向別の許容誤差を指定できます。型は `Quantity` で、`0.05` は 5%、`0.1` は 10% を意味し、0 以上である必要があります。
- 指定しなければクラスター全体の既定値 10%（`--horizontal-pod-autoscaler-tolerance`）が使われます。
- 例えばメモリの目標を 100Mi にして scaleUp tolerance を 5%（0.05）にすると、使用量が 105Mi を超えたときだけスケールアップします。

用途は明確です。遅延に敏感なサービスは `scaleUp.tolerance` を 0.02〜0.05 に締めて負荷上昇に素早く反応させ、`scaleDown.tolerance` は 0.1〜0.2 に緩めて小さな揺れでは動かないようにします。メトリクス自体がノイズの多いワークロードは両方を広げてフラッピングを抑えます。ただし許容誤差は結局「目標からどれだけ外れたら動くか」なので、0 にするとわずかな変動でも毎周期スケーリングが起こり得ます。

### 2.4 minReplicas: 0 — HPA だけで 0 まで

v1.37 で `HPAScaleToZero` がベータになり既定で有効になりました（v1.16 からアルファ）。HPA に `minReplicas: 0` を指定できるようになりましたが、条件があります。

- **Object または External メトリクスが少なくとも 1 つ必要です。** API サーバーは、リソースメトリクス（CPU・メモリ）だけを持つ HPA への `minReplicas: 0` を拒否します。Pod が 0 個なら CPU・メモリを測る Pod も存在しないからです。
- **`ScaledToZero` コンディション**で、HPA が 0 に縮めたのか、運用者が手動で 0 で止めたのかを区別します。HPA が 1 個以上から 0 に縮めると `ScaledToZero=True` を記録し、その後もメトリクスを評価し続けます。再び上げると `ScaledToZero=False`（`NotScaledToZero`）に変わります。`ScaledToZero=True` がないままレプリカが 0 の場合は手動の一時停止とみなし、HPA は起こしません。
- **HTTP サービスにはバッファが必要です。** Kubernetes の Service は Ready な Pod がない間リクエストをためておかないので、キューや待ち行列のあるコンシューマー、バッチ、GPU 処理のように「仕事が積まれれば後で処理できる」ワークロードが適しています。HTTP API なら手前にキューやバッファの層を置くか、`minReplicas` を 1 以上に保ちます。
- **コールドスタートのコスト** — メトリクスが届いてから Pod を立ち上げて起動するので、1 個まで起きるまでの時間がそのまま追加の遅延になります。HPA の既定の `scaleDown` 安定化 5 分もそのまま適用されます。

外部メトリクスを使う HPA の例です。Prometheus Adapter などのアダプターが External Metrics API（`external.metrics.k8s.io`）で `queue_consumer_lag` を公開していると仮定します。

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: queue-worker
  namespace: prod
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: queue-worker
  minReplicas: 0
  maxReplicas: 10
  metrics:
  - type: External
    external:
      metric:
        name: queue_consumer_lag
        selector:
          matchLabels:
            name: worker_tasks
      target:
        type: Value
        value: "30"
```

メトリクスがアダプター経由で実際に見えるかを先に確認しておきます。

```bash
kubectl get --raw \
  '/apis/external.metrics.k8s.io/v1beta1/namespaces/prod/queue_consumer_lag?labelSelector=name%3Dworker_tasks'
```

これが返らなければ、HPA を作っても 0 から起き上がれません。アダプターが応答しないと `ScalingActive=False`（`FailedGetExternalMetric` など）になり、そのときはメトリクスの経路を先に直すか、手動でレプリカを上げる必要があります。

### 2.5 フラッピング防止の組み合わせ

フラッピングとは「増やして減らして」を繰り返し、コストと可用性の両方を壊す現象です。止める仕掛けは 4 つあり、それぞれ役割が違います。

1. **`stabilizationWindowSeconds`** — 直近のウィンドウ内の推奨からどれを使うかを決めます。縮小側はウィンドウ内の最大値を使うので、少しの間空いてもすぐには縮みません。
2. **`tolerance`** — 目標からの偏差が許容範囲内なら一切動きません。1.37 から方向別に変えられます。
3. **`policies`** — 1 周期で変えられる量の上限を決めます。急増に素早く対応したいなら上限を確認し、安定を優先するなら締めます。
4. **計測そのものをきれいにする** — `startupProbe`・`readinessProbe` を適切に置き、起動中に CPU を使うランタイム（JVM など）のウォームアップを `cpu-initialization-period` や Probe で覆います。サイドカーがある Pod なら `type: ContainerResource` でメインコンテナだけを見るのも手です。

反対に scaleUp に大きな安定化ウィンドウを掛けると、負荷急増への反応が遅れます。既定値 0 を保ち、増やした Pod が Ready になるまでの時間を `minReadySeconds`・Probe・`stabilizationWindowSeconds` で調整する方が安全です。

## 3. KEDA v2.21 のイベント駆動スケーリング

### 3.1 KEDA が HPA の上に載せるもの

KEDA は大きく operator と metrics server（metrics adapter）の 2 コンポーネントで動きます。`ScaledObject` を作ると、KEDA は対象の HPA オブジェクト（`keda-hpa-<名前>`）を作り、スケーラーが読んだメトリクスを外部メトリクス API として公開します。役割分担は次のとおりです。

- **0↔1（有効化）** — KEDA がスケーラーの `IsActive` の結果を見て直接処理します。`activationThreshold` を超えたときだけ 0 から 1 に上げます（既定 0 なら値が 1 以上のとき有効）。有効化の値は常に 0 より大きく、有効化しきい値はスケーリングしきい値より優先されます。
- **1↔N（スケーリング）** — KEDA が作った HPA が処理します。`threshold` が目標値で、`advanced.horizontalPodAutoscalerConfig.behavior` に 2 章の `behavior` フィールドをそのまま指定できます。
- **`minReplicaCount` が 1 以上なら**スケーラーは常に有効とみなされ、`activationThreshold` は無視されます。HPA がすべて処理します。

主な既定値は `pollingInterval` 30 秒、`cooldownPeriod` 300 秒、`minReplicaCount` 0、`maxReplicaCount` 100 です。`cooldownPeriod` は最後に有効と判定してから **0 まで下げる**までの待ち時間で、1↔N は HPA の担当です。`pollingInterval` は 0 個のときに KEDA がポーリングする周期であり、HPA が再取得してキャッシュにない値を KEDA が読む周期でもあります。外部 API 呼び出しが多いスケーラーなら `useCachedMetrics` が役立ちますが、CPU・メモリ・cron スケーラーには対応しません。

メンテナンス中は `autoscaling.keda.sh/paused`、`paused-replicas`、`paused-scale-in`、`paused-scale-out`、`force-activation` などのアノテーションで一時停止や方向の制限ができ、点検やデプロイ中に誤って 0 まで落ちるのを防げます。複数スケーラーの値を数式でまとめたいときは `advanced.scalingModifiers.formula` を使います。

### 3.2 ScaledObject と ScaledJob

| 項目 | `ScaledObject` | `ScaledJob` |
|---|---|---|
| 対象 | Deployment・StatefulSet・`/scale` サブリソースを持つ CR | 処理のたびに Kubernetes の `Job` を作成 |
| Pod の寿命 | 長く動き続けるコンシューマー | 1 つの Job が 1 イベント（または 1 仕事）を最後まで処理して終了 |
| スケーリング方式 | KEDA の 0↔1 と HPA の 1↔N | 待ち行列の長さ・イベント数だけ Job を作成、最大 `maxReplicaCount` |
| 向いている仕事 | 常時稼働の HTTP・コンシューマー、Kafka コンシューマーグループ | 時間のかかる仕事、バッチ・エクスポート、単発の実行 |
| 主な設定 | `minReplicaCount`、`maxReplicaCount`、`cooldownPeriod`、`advanced` | `jobTargetRef`、`maxReplicaCount`、`scalingStrategy`、`successfulJobsHistoryLimit`、`failedJobsHistoryLimit` |

`ScaledJob` の例です。完了・失敗 Job の履歴は既定でそれぞれ 100 個なので、Job オブジェクトがたまりすぎないよう減らしておくとよいでしょう。

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledJob
metadata:
  name: report-export
  namespace: prod
spec:
  jobTargetRef:
    backoffLimit: 3
    template:
      spec:
        restartPolicy: Never
        containers:
        - name: export
          image: registry.example.com/report-export:1.4.2
  pollingInterval: 30
  maxReplicaCount: 20
  successfulJobsHistoryLimit: 3
  failedJobsHistoryLimit: 5
  scalingStrategy:
    strategy: accurate
  triggers:
  - type: prometheus
    metadata:
      serverAddress: http://prometheus.monitoring.svc:9090
      query: sum(report_export_queue_depth)
      threshold: "1"
```

`scalingStrategy.strategy` は `default`、`accurate`、`eager`、`custom` のいずれかです。実行中の Job も数えて増やしすぎないようにするなら `accurate` が無難です。

### 3.3 Kafka トリガー — lag で増やすがパーティション数を忘れない

Kafka は KEDA で最もよく使われるトリガーです。主要なパラメーターは次のとおりです。

- `bootstrapServers`、`consumerGroup`、`topic` — `topic` を省略するとコンシューマーグループが購読する全トピックの lag 合計を見ます。
- `lagThreshold` — 全パーティションの lag 合計がこの値を超えるとスケーリングを始めます（既定 10）。
- `activationLagThreshold` — 0↔1 の有効化基準（既定 0）。`lagThreshold` より小さくして、lag が少し出たら先に 1 個を起こしてから増やすのが一般的です。
- `offsetResetPolicy` — 新しいコンシューマーの開始位置。既定は `latest` です。
- `allowIdleConsumers` — 既定 `false`。**false の間はレプリカ数がトピックのパーティション数を超えません。** パーティションより多いコンシューマーはどのみち遊んでしまうからです。`topic` を省略すると、コンシューマーグループの全トピックのパーティション数合計が上限になります。
- `limitToPartitionsWithLag` — `true` なら lag が 0 より大きいパーティション数を超えません（`topic` 必須、`allowIdleConsumers` とは併用不可）。
- `ensureEvenDistributionOfPartitions` — パーティションがコンシューマーに均等に分かれるようレプリカ数をそろえます。
- `fullMetadata` — 既定 `true`。大きなクラスターでメモリを減らすなら `false` にし、`topic` を必ず指定します。
- `partitionLimitation`、`sasl`、`tls`、`version` など。

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: order-consumer
  namespace: prod
spec:
  scaleTargetRef:
    name: order-consumer
  minReplicaCount: 0
  maxReplicaCount: 24
  pollingInterval: 15
  cooldownPeriod: 300
  triggers:
  - type: kafka
    metadata:
      bootstrapServers: kafka.prod.svc:9093
      consumerGroup: order-consumer
      topic: order.events
      lagThreshold: "1000"
      activationLagThreshold: "1"
      offsetResetPolicy: latest
      sasl: scram_sha512
      tls: enable
    authenticationRef:
      name: kafka-auth
---
apiVersion: keda.sh/v1alpha1
kind: TriggerAuthentication
metadata:
  name: kafka-auth
  namespace: prod
spec:
  secretTargetRef:
  - parameter: username
    name: kafka-credentials
    key: username
  - parameter: password
    name: kafka-credentials
    key: password
  - parameter: ca
    name: kafka-credentials
    key: ca
```

1 つ罠があります。コンシューマーグループが一度も offset をコミットしておらず `minReplicaCount` が 0 の場合、lag が 0 に見えて 0 まで縮んだ後、トピックを自動検出できず起き上がれないことがあります。対策は `minReplicaCount` を 1 以上にするか、`topic` を明示したトリガーをもう 1 つ足すことです。また、`maxReplicaCount` をパーティション数より大きくしても `allowIdleConsumers: true` でなければパーティション数で止まります。この挙動は 6 章で改めて扱います。

### 3.4 Prometheus トリガー — クエリは単一ベクターであること

Prometheus トリガーは任意の PromQL クエリの結果 1 つでスケーリングします。`query` は**要素が 1 つのベクターまたはスカラー**を返す必要があり、`threshold` が目標値、`activationThreshold` が有効化基準です。`ignoreNullValues` の既定は `true` で結果が空なら無視しますが、Prometheus のターゲットが消えたことをエラーとして検知したいなら `false` にします。認証は `authModes`（`bearer`、`basic`、`tls`、`custom` など）と `TriggerAuthentication` で付けます。

```yaml
apiVersion: keda.sh/v1alpha1
kind: TriggerAuthentication
metadata:
  name: prom-auth
  namespace: prod
spec:
  secretTargetRef:
  - parameter: bearerToken
    name: prom-token
    key: token
---
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: invoice-renderer
  namespace: prod
spec:
  scaleTargetRef:
    name: invoice-renderer
  minReplicaCount: 1
  maxReplicaCount: 30
  pollingInterval: 30
  cooldownPeriod: 180
  triggers:
  - type: prometheus
    metadata:
      serverAddress: http://prometheus.monitoring.svc:9090
      query: sum(pending_invoice_jobs{namespace="prod"})
      threshold: "50"
      activationThreshold: "1"
      ignoreNullValues: "false"
      authModes: bearer
    authenticationRef:
      name: prom-auth
```

2026-12-14 に報告された不具合（#8482）も押さえておく価値があります。2.21.1 までの Prometheus スケーラーはサンプル値を `val.(string)` の型アサーションで取り出していましたが、互換サーバーが値を JSON の数値で返すとパニックし、スケールループに復旧処理がないため **keda-operator 全体が終了**していました。修正（#8485、2.21 ブランチへのチェリーピック #8494）は v2.21.2（2026-12-16）に入ったので、Prometheus トリガーを使うなら 2.21.2 以上に上げます。スケーラーがエラー状態のときに備えて `fallback`（`failureThreshold`、`replicas`）を設定しておくと、メトリクス元の障害中でも最低限の容量を保てます（CPU・メモリトリガーは対象外、`ScaledObject` のみ）。

### 3.5 TriggerAuthentication と ClusterTriggerAuthentication

- `TriggerAuthentication` は `ScaledObject` と**同じネームスペース**に置く必要があります。シークレット・Pod Identity・Vault などの認証情報をスケーリングリソースから切り離し、必要なら別チームが管理できます。
- `ClusterTriggerAuthentication` はクラスタースコープのリソースで、複数ネームスペースの `ScaledObject` が共有します。`authenticationRef` で `kind: ClusterTriggerAuthentication` を指定します。

2.21.2 ではこの区別が動作に影響します。マルチテナント向けのハードニングオプション `KEDA_RESTRICT_SECRET_ACCESS=true`（Helm の `permissions.operator.restrict.secret`）を有効にしたクラスターでは、Secret の参照が **`ClusterTriggerAuthentication` または KEDA ネームスペースにある `TriggerAuthentication`** に対してのみ行われるようになりました。別ネームスペースの `TriggerAuthentication` が Secret を参照している場合は動かなくなるので、`ClusterTriggerAuthentication` に移す必要があります。このオプションを有効にしていないクラスターは影響を受けません。

### 3.6 2.21.0〜2.21.2 のセキュリティ修正 — なぜ上げるべきか

KEDA の operator はテナントが作った CRD（`ScaledObject`、`TriggerAuthentication`）を読んで処理します。そのため、セキュリティ勧告の多くは「ScaledObject を作れるユーザーが operator の権限を悪用できるか」という形になります。最近のパッチは次の 4 件を直しています。

| バージョン | 勧告 | 内容 | アップグレードでの変更 |
|---|---|---|---|
| 2.21.0 | CVE-2026-77524（GHSA-637c-6jxx-4rwm、Critical） | ネームスペース管理者が `TriggerAuthentication` を使って operator の ServiceAccount トークン（クラスター全体の Secret 読み取り権限）を攻撃者の URL に送らせられた | `operator.serviceAccountTokens.mode: enforce-audience` が既定に。Vault の Kubernetes 認証と `boundServiceAccountToken` を使うすべての認証（Metrics API・Prometheus・Loki・Datadog Cluster Agent など）に audience のマッピングが必要 |
| 2.21.2 | GHSA-g2j2-cwr8-7p65（High） | MySQL スケーラーの `connectionString` に `allowAllFiles=true` があると operator Pod の任意ファイルを読めた（1.2.0〜2.21.1 が影響） | `allowAllFiles=true` を含む接続文字列は拒否される（`connectionString must not set 'allowAllFiles'`）。無効化するオプションはない |
| 2.21.2 | GHSA-cq2x-jhr2-mfr4（High） | `KEDA_RESTRICT_SECRET_ACCESS=true` で、別ネームスペースの `TriggerAuthentication` が KEDA ネームスペースの Secret を読めた（2.13.0〜2.21.1） | 3.5 節の動作変更 |
| 2.21.2 | GHSA-3873-j865-m24m（Moderate） | operator と metrics server 間の gRPC mTLS が、システム CA ストア内のどの CA が発行した証明書も信頼していた（2.10.0〜2.21.1） | `ca.crt` に `tls.crt` を発行した CA が含まれている必要がある。両コンポーネントに `KEDA_SERVICE_TRUST_SYSTEM_CA_POOL=true` を設定すれば旧挙動に戻せるが推奨されない |

2.21.0 でのその他の変更もあります。Temporal スケーラーの非推奨だった `buildId`、`selectAllActive`、`selectUnversioned` 設定が削除され、これらを含む `ScaledObject`・`ScaledJob` はメタデータのパースに失敗します（バージョン付きワーカーは `workerDeploymentName`・`workerDeploymentBuildId` へ移行し、バージョンなしワーカーは設定を削除します）。Azure Pipelines スケーラーは割り当て済みの未完了 Job を既定で含むようになり（`scaleOnInFlight: true`）、Liiklus スケーラーは上流の保守停止により非推奨になりました。

CVE-2026-77524 の移行は Helm の値で整理できます。`enforce-audience` モードでは `permissions.operator.restrict.serviceAccountTokenCreationRoles` に `name`・`namespace`・`audience` をそろえた項目を追加し、特定の ServiceAccount にだけトークン発行を許可します。`audience` は Kubernetes API サーバーが受け付けない値（例: `vault`、`metrics-api`）を選びます。トークンの受け手側もその audience を受け入れるよう設定が必要です。`TriggerAuthentication`／`ClusterTriggerAuthentication` が audience を直接選ぶことはできません。さらに、マルチテナントのクラスターでは `ScaledObject`・`ScaledJob`・`TriggerAuthentication` を作れる RBAC を信頼できるユーザーに絞ることが、これらの勧告に共通する前提条件です。

## 4. Karpenter v1.15 のノードプロビジョニングと Disruption

### 4.1 NodePool と NodeClass

Karpenter は `karpenter.sh/v1` の `NodePool` とクラウド事業者ごとの NodeClass（AWS なら `karpenter.k8s.aws/v1` の `EC2NodeClass`）で設定します。`v1beta1` API は Karpenter 1.1.0 で削除されたので、アップグレード前に移行が必要です。NodePool がノードのテンプレート（要件・taint・寿命）とポリシー（上限・disruption）を決め、NodeClass がサブネット・セキュリティグループ・AMI・IAM ロールといった実際のインフラの詳細を決めます。

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: general
spec:
  template:
    spec:
      nodeClassRef:
        group: karpenter.k8s.aws
        kind: EC2NodeClass
        name: general
      requirements:
      - key: karpenter.k8s.aws/instance-category
        operator: In
        values: ["c", "m", "r"]
      - key: karpenter.k8s.aws/instance-generation
        operator: Gte
        values: ["6"]
      - key: kubernetes.io/arch
        operator: In
        values: ["arm64", "amd64"]
      - key: karpenter.sh/capacity-type
        operator: In
        values: ["spot", "on-demand"]
      - key: topology.kubernetes.io/zone
        operator: In
        values: ["ap-northeast-2a", "ap-northeast-2b", "ap-northeast-2c"]
      expireAfter: 720h
      terminationGracePeriod: 2h
  limits:
    cpu: "200"
    memory: 800Gi
  disruption:
    consolidationPolicy: Balanced
    consolidateAfter: 1m
    budgets:
    - nodes: "10%"
    - nodes: "0"
      schedule: "0 0 * * mon-fri"
      duration: 9h
      reasons: ["Underutilized"]
---
apiVersion: karpenter.k8s.aws/v1
kind: EC2NodeClass
metadata:
  name: general
spec:
  role: KarpenterNodeRole-prod
  amiSelectorTerms:
  - alias: al2023@latest
  subnetSelectorTerms:
  - tags:
      karpenter.sh/discovery: prod
  securityGroupSelectorTerms:
  - tags:
      karpenter.sh/discovery: prod
  kubelet:
    kubeReserved:
      cpu: 200m
      memory: 100Mi
    systemReserved:
      cpu: 100m
      memory: 100Mi
```

- `requirements` はインスタンスカテゴリ・世代・アーキテクチャ・キャパシティタイプ・AZ を制限します。アルファの `minValues` を使うと、スケジューラーに複数のインスタンスファミリーを考慮させる最小数を強制できます。
- `limits` は NodePool 全体の上限（cpu・memory・nodes）です。ここに当たると Karpenter はノードを作りません。
- `expireAfter` の既定値は `720h`（30 日）で、`Never` にできます。`terminationGracePeriod` はドレインに許す最大時間で、既存の NodePool で値を変えると NodeClaim のドリフトが起きます。
- `weight`（大きいほど優先）、`replicas`（固定ノード数を保つ静的 NodePool）、`startupTaints`（初期化用の taint）などもあります。
- EC2NodeClass では `subnetSelectorTerms` と `securityGroupSelectorTerms` が必須で、ノードの IAM 資格情報として `role` か `instanceProfile` のどちらかが必要です。`alias: al2023@latest` のような alias 項目は他の term と混在できません。NodeClass が `Ready` になるまでノードは 1 台も立ち上がらないので、条件（`ValidationSucceeded` など）を確認します。

### 4.2 統合（Consolidation）ポリシー 3 種

同じ `consolidationPolicy` の値でも、コスト削減と Pod 中断のバランスの取り方が違います。

| ポリシー | 考慮するノード | 選ぶとき |
|---|---|---|
| `WhenEmpty` | disruption コストが 0 の Pod（DaemonSet、ユーザーによる上書き、cheap と印を付けた Pod）だけが残る「空」ノード | 最も保守的。実質的な Pod を追い出さずに空ノードだけ片付ける |
| `Balanced` | コスト削減が実行中 Pod の中断コストより大きいノード | `WhenEmptyOrUnderutilized` の節約の大部分を得つつ、わずかな統合による churn を減らしたいとき |
| `WhenEmptyOrUnderutilized`（既定） | コストを下げられるすべてのノード | 最小コストを求め、それに伴う Pod 中断を受け入れるとき |

`Balanced` は各統合操作をスコアで評価します。

`score = (savings / nodepool_total_cost) / (disruption_cost / nodepool_total_disruption_cost)`

操作は `score >= 1/k` のとき承認され、既定の `k = 2` ではしきい値は 0.5 です。Pod にはそれぞれ基本 1.0 の disruption コストが付き、`pod.spec.priority` が高い Pod や disruption コストのアノテーションが付いた Pod は重みが増して、そのノードが統合対象から外れやすくなります。Karpenter v1.15 では `karpenter.sh/disruption-cost` アノテーションでこれを調整し、従来の `controller.kubernetes.io/pod-deletion-cost` は非推奨になりました（アルファの `PodDeletionCostManagement` ゲートが無効の間だけフォールバック）。承認された操作は Node・NodeClaim（単一ノード）または NodePool（複数ノード）に `ConsolidationApproved` イベントを残し、`karpenter_consolidation_score`・`karpenter_consolidation_moves_total` メトリクスとデバッグログでスコアを確認できます。

ここでよくある誤解が 1 つあります。`Balanced` は **v1.15 で初めて登場したのではなく、v1.14.0**（2026-07-11、#2962）で導入され、v1.15 でもそのまま提供されています。v1.15.3（2026-12-15）は統合候補の並び順を disruption cost 基準に戻した修正（#3459 のバックポート）を含むパッチです。

`consolidateAfter` は Pod の追加・削除からそのノードを統合候補と見なすまでの待ち時間です。既定値は `0s` で、`Never` にすると統合を切れます（1.14 からは宛先ノードにも適用）。短すぎると落ち着いていないワークロードをすぐまとめようとして churn が増えるので、`Balanced` と併せて 1〜5 分程度を置く方が安定します。

v1.15 で見逃せない変化もあります。Node Auto Repair が従来の強制削除から**自発的な disruption 方法**に変わり、Disruption Budget の `Unhealthy` 理由で制限され、20% のしきい値を超えると対象 NodePool の修復を止めます（v1.1.0 アルファ、`NodeRepair` ゲート）。再起動（`RebootForRepair` AWS ゲート、アルファ）や、容量制約のある NodePool 向けの terminate-first ドリフト・修復（`TerminateFirstDrift`、`TerminateFirstRepair` ゲート）もアルファで追加されました。

### 4.3 Disruption Budget の計算式

`disruption.budgets` を省略すると、Karpenter は `nodes: 10%` の予算を 1 つ既定で持ちます。予算は Drift・Consolidation・Node Auto Repair のような自発的な disruption にだけ適用され、**強制方式である期限切れ（Expiration）や中断（Interruption）は止められません。**

- `reasons` には `Drifted`、`Underutilized`、`Empty`、`Unhealthy` の中から指定します。空ならすべての理由に適用されます。同じ理由に当たる予算が複数あれば**最も小さい値**が使われます。
- ノード数の基準は「初期化が終わったノード」から、Karpenter がいま削除・再起動しているノードと NotReady のノードを引いた値です（初期化中やすでに終了中のインスタンスはそもそも数えません）。
- パーセント予算の式は `allowed_disruptions = roundup(total × percentage) - total_deleting - total_notready` です。`Unhealthy` の理由だけは、修復の対象である NotReady ノードを引かない（`- total_notready` を省略）点が違います。
- 例として、ノード 10 台のうち 2 台が NotReady で `10%` の予算なら、修復は `roundup(10 × 0.1) - 0 = 1` 台まで許され、他の理由の disruption はありません。切り上げなので、ノードのある NodePool では 0 でない割合なら最低 1 台は許されます。
- `schedule` は UTC の cron（タイムゾーン非対応、`@daily` などのマクロあり）で、`duration` は `10h5m` のように分と時間を組み合わせて書けます。両方を一緒に指定する必要があります。

### 4.4 Graceful Shutdown と PDB

Karpenter はノードと NodeClaim にファイナライザーを付け、削除が要求されると Termination Controller が次の順に片付けます。

1. `karpenter.sh/disrupted:NoSchedule` taint を付け、新しい Pod がスケジュールされないようにします。
2. Kubernetes の Eviction API で Pod を追い出します。このとき **PDB を尊重**し、静的 Pod・taint を許容する Pod・成功／失敗の Pod は飛ばします。ノードが完全にドレインされるまで待ちます。
3. ドレイン対象の Pod の `VolumeAttachment` が削除されたことを確認します。
4. クラウド上で NodeClaim を終了します。
5. ノードのファイナライザーを外してノードオブジェクトを削除します。

`terminationGracePeriod`（NodePool の `spec.template.spec`）を設定すると、ドレイン開始からその時間が過ぎた時点で残りの Pod を強制削除し、インスタンスを終了します。この値があると、PDB や `karpenter.sh/do-not-disrupt` アノテーションで止まった Pod があっても Drift はノードをドリフトさせられ、期限に合わせて Pod を先に削除します。逆に Pod の `terminationGracePeriodSeconds` がノード側より大きいと、ノードに合わせて早めに削除されることがあります。終了予算を考えるときは、[Graceful Shutdown 実践設計](/ja/posts/graceful-shutdown-design/)の計算をそのままノード層に持ち上げて当てはめるとよいでしょう。

PDB が厳しすぎると統合が止まります。たとえば `minAvailable: 100%` や `maxUnavailable: 0`、レプリカ 1 個の Deployment に PDB が掛かっていると、Pod を 1 つも追い出せません。Karpenter は統合が止まったノードに `Unconsolidatable` イベントを残します（`pdb default/inflate-pdb prevents pod evictions`、`can't replace with a lower-priced node` など）。これが見えたら PDB を疑います。逆に統合が頻繁すぎてアプリケーションエラーが出るなら、`karpenter.sh/do-not-disrupt` アノテーションや `consolidateAfter` の調整を考えます。好みの anti-affinity やトポロジースプレッドも統合を制限し得ます。

### 4.5 Disruption 方法の一覧

| 方法 | トリガー | 予算の理由 | 性格 |
|---|---|---|---|
| Consolidation | 統合ポリシー | `Underutilized`、`Empty` | 自発的（予算・PDB を遵守） |
| Drift | NodePool・NodeClass の変更 | `Drifted` | 自発的。`weight`・`limits`・`disruption.*` などの行動フィールドはドリフトの原因にならない |
| Node Auto Repair | ノードの状態条件（例: Ready=False が 30 分） | `Unhealthy` | 自発的（v1.15、20% の遮断器） |
| Expiration | `expireAfter`（既定 720h） | 適用なし | 強制。即座にドレイン開始 |
| Interruption | スポット中断予告、メンテナンスイベント | 適用なし | 強制に近い。早めにドレインし代替ノードを準備 |

### 4.6 Disruption の判断フロー

```mermaid
flowchart TD
  A["Disruption のきっかけ (Drift・Consolidation・Repair)"] --> B["候補ノードの選定 (追い出せない Pod を確認)"]
  B --> C{"NodePool Disruption Budget に余裕がある?"}
  C -->|"いいえ"| W["DisruptionBlocked・待機"]
  C -->|"はい"| D["スケジューリングのシミュレーション・代替ノードを先に起動"]
  D --> E["karpenter.sh/disrupted:NoSchedule<br/>taint"]
  E --> F["Eviction API で Pod を追い出す (PDB 遵守)"]
  F --> G["ボリュームの付け替えを整理し NodeClaim を終了"]
  G --> H["ノードを削除しファイナライザーを外す"]
```

## 5. VPA v1.8 と In-Place Resize

### 5.1 VPA の構成と推奨

VPA は CRD（`autoscaling.k8s.io/v1`）としてインストールするコンポーネントで、3 つの部分からなります。

- **recommender** — 過去の使用量と OOM イベントを分析し、target・lower bound・upper bound の 3 つの推奨を `.status.recommendation` に記録します。
- **updater** — 実行中 Pod の requests と推奨が大きく違えば、`updateMode` に従って Pod を追い出すか、その場で変更します。
- **admission controller** — 新しい Pod が作られるときに推奨の target 値を requests に埋めるミューテーティングウェブフックです。

Metrics Server（`metrics.k8s.io`）が必要で、PDB を尊重します。VPA 1.8 系は Kubernetes 1.36〜1.38 に対応します。v1.8.1（2026-10-21）は InPlace で数日前の `lastState` OOM を新しい OOM と誤認する不具合（#10385）と、DaemonSet のレプリカ数を `DesiredNumberScheduled` で数えるよう直したもの（#10373）を修正しました。v1.8.0（2026-09-23）は admission リクエストのサイズを 5MB に制限して 413 を返す保護（#9690）、`controlledResources` の値検証（#9951）、チェックポイントの読み込み修正（#10045）を入れています。

### 5.2 5 つの updateMode（＋非推奨の Auto）

| モード | 推奨を適用する時点 | Pod の中断 | 特徴 |
|---|---|---|---|
| `Off` | 適用しない | なし | 推奨を `.status` に記録するだけ。手動反映・ドライラン向け |
| `Initial` | Pod 作成時のみ | なし | 実行中の Pod は変えない |
| `Recreate`（既定） | Pod を追い出して再作成 | あり | PDB を尊重。最も古い方式 |
| `InPlaceOrRecreate` | まずその場で更新、不可なら追い出し | その場優先 | VPA 1.6.0 で GA。K8s 1.33 以上の `InPlacePodVerticalScaling` が必要 |
| `InPlace` | その場での更新のみ試みる | なし（追い出さない） | VPA 1.7.0 アルファ。VPA の `InPlace` フィーチャーゲートが必要 |
| `Auto`（非推奨） | — | あり | VPA 1.4.0 から非推奨、現在は `Recreate` の別名 |

注意点があります。API ドキュメントと `types.go` では、`updateMode` を省略したときの既定値は **`Recreate`** です（"The default is 'Recreate'"）。推奨だけ受け取りたいなら `updateMode: Off` を必ず明示します。`VerticalPodAutoscaler` オブジェクトをただ作るだけだと、updater が Pod を追い出すことがあります。

### 5.3 In-Place 更新と再作成へのフォールバック

`InPlaceOrRecreate` はコンテナのリソースをその場で変える機能をまず試し、だめなら追い出しにフォールバックします。更新を試みる条件は次のとおりです。

- コンテナの requests が推奨の下限・上限の外にあるとき
- 急な OOM が起きたとき
- 12 時間以上動いている Pod で推奨が 10% 以上変わったとき

フォールバックの条件も明記されています。その場での更新が不可能（ノード資源不足など）、更新が 5 分を超えて延期された、進行中の更新が 1 時間を超えた、QoS クラスが変わる、`resizePolicy: PreferNoRestart` のコンテナのメモリ limit を下げる必要がある、のいずれかです。ほかの制約もあります。

- Pod 内の**すべてのコンテナがまとめて**変わります（部分更新なし）。
- その場での更新は Pod の QoS クラスが変わる場合は失敗します。
- 既定では、その場での更新にも PDB（追い出しの余裕、最小レプリカ）の確認を行います。すべてのコンテナが CPU・メモリとも `NotRequired`、または resizePolicy 未指定で再起動が不要な場合に限り、`--in-place-skip-disruption-budget`（既定 `false`）で飛ばせます。
- `InPlace` モード（アルファ）は追い出しを一切せず、不可能だった更新を記録して、推奨がより低くなったときだけ再試行します。記録はメモリにあるため、updater が再起動すると一度は再試行します。
- 指標には `vpa_updater_in_place_updated_pods_total`、`vpa_updater_failed_in_place_update_attempts_total` などがあります。

土台となる Kubernetes の In-Place Pod Resize は 1.35 で GA になり（Pod レベルのリソースと Pod レベル in-place は 1.36 ベータ）、VPA 1.8 は最小 1.33 以上のクラスターでこのフィーチャーゲートを前提とします。その場での更新中は Pod が `PodResizePending`（Infeasible／Deferred）を経ることがあるので、Pod の条件とイベントを一緒に見る習慣が必要です。

### 5.4 VPA の設定例

```yaml
apiVersion: autoscaling.k8s.io/v1
kind: VerticalPodAutoscaler
metadata:
  name: order-api-vpa
  namespace: prod
spec:
  targetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: order-api
  updatePolicy:
    updateMode: InPlaceOrRecreate
  resourcePolicy:
    containerPolicies:
    - containerName: "*"
      controlledResources: ["memory"]
      controlledValues: RequestsAndLimits
      minAllowed:
        memory: 256Mi
      maxAllowed:
        memory: 2Gi
```

- `controlledResources` を省略すると CPU・メモリの両方を管理します。`["memory"]` のように一部だけにできます。v1.8.0 から不正な値には警告が出ます。
- `controlledValues` は `RequestsAndLimits`（既定、元の request:limit 比率を維持）または `RequestsOnly`（requests のみ）です。
- `minAllowed`・`maxAllowed` で推奨の範囲を縛ります。VPA の推奨が最大ノードの allocatable を超えると Pod は Pending になるので、上限を現実的に取り、Karpenter NodePool のインスタンス制限と一緒に見ます。クラスター全体の上限は recommender の `--container-recommendation-max-allowed-cpu`・`--container-recommendation-max-allowed-memory` フラグでも掛けられます。
- 特定のコンテナだけ外すには、`containerPolicies` にそのコンテナと `mode: "Off"` を置きます。

### 5.5 HPA との衝突 — 同じリソースメトリクスに同時に掛けない

VPA 公式ドキュメントの既知の制限は明確です。**VPA は同じリソースメトリクス（CPU またはメモリ）で HPA と併用してはいけません。** ただし、別のリソースメトリクス（VPA はメモリ、HPA は CPU）や、HPA がカスタム・外部メトリクスを使う場合なら併用できます。

理由は計算式にあります。HPA の utilization は `usage / request` です。VPA が CPU の request を上げると、同じ使用量でも utilization が下がって HPA が縮小を判断し、縮小で Pod あたりの使用量がまた上がると HPA が増やします。VPA が分母を、HPA が分子を動かし、同じ CPU をめぐって互いを追いかけるのです。

```mermaid
sequenceDiagram
  participant M as メトリクスサーバー
  participant H as HPA
  participant V as VPA
  participant P as Pod
  P->>M: CPU 使用量を報告
  M->>H: 平均 utilization 65% (目標 60%)
  H->>P: replicas を増加
  V->>P: CPU request を引き上げ (in-place または再作成)
  P->>M: 同じ使用量で request が増加
  M->>H: utilization が 40% に低下
  H->>P: replicas を縮小
  Note over H,V: request が分母で使用量が分子なので、同じ CPU を互いに押し合う
```

現実的な組み合わせは 3 つです。

| パターン | VPA | HPA | 使う場面 |
|---|---|---|---|
| A. 推奨だけ受け取る | `updateMode: Off` | CPU utilization | 導入初期、四半期ごとの right-sizing。推奨を見て手動で requests を直す |
| B. リソースを分ける | `controlledResources: ["memory"]`、`InPlaceOrRecreate` 推奨 | CPU utilization | メモリ使用量が変動しやすい API サービス |
| C. 軸を分ける | CPU・メモリ | KEDA・カスタム・外部メトリクス（キュー長、RPS） | イベント駆動・キューコンシューマー |

- **パターン B** は VPA がメモリだけを触るので、HPA の CPU utilization の分母（CPU request）を変えません。ただし `Recreate` だとメモリ推奨が変わるたびに Pod が再作成されるので、`InPlaceOrRecreate` で再起動なしに変える方が良いです。
- **パターン C** は HPA の目標が CPU・メモリの比率と無関係なので、VPA が CPU・メモリ両方を管理しても衝突しません。
- HPA を `averageUtilization` ではなく平均使用量（`averageValue`）にすると request の変化に鈍感になりますが、request が目標使用量より低くなるとスロットリングで増設の信号が遅れるおそれがあると issue トラッカーで指摘されています。公式ドキュメントが勧める方向はあくまでメトリクスの分離です。
- パターン B・C でも、VPA と HPA が同じ Deployment を指しているか、`kubectl describe vpa`・`hpa` のイベントに `FailedGetResourceMetric` がないかを定期的に確認します。

## 6. 実務のトラブルシューティングとチェックリスト

### 6.1 Pod が Pending なのにノードが増えない

HPA がレプリカを増やしたのに Pod が `Pending` のまま、ノードも生まれないときは Karpenter 側を見ます。

1. **NodePool の要件と Pod の要件が重なっているか** — Pod の `nodeSelector`・affinity・toleration が NodePool の `requirements`・taint と合わないと、Karpenter はその NodePool でノードを作りません。`kubectl get nodepool` の状態と `kubectl describe pod` のイベントを見ます。
2. **`limits`（cpu・memory・nodes）に当たっていないか** — NodePool ステータスの `nodes` と `resources` を確認します。
3. **NodeClass が Ready か** — サブネット・セキュリティグループ・AMI のセレクターが空だったり検証に失敗したりしていると、ノードは 1 台も立ち上がりません。`kubectl get ec2nodeclass <名前> -o jsonpath='{.status.conditions}'` で `SubnetsReady`・`SecurityGroupsReady`・`AMIsReady`・`ValidationSucceeded` を見ます。
4. **インスタンスの可用性** — スポット容量不足やインスタンスタイプの制限なら、Karpenter のログと NodeClaim のイベントに `InsufficientCapacity` 系のメッセージが残ります。`kubectl get nodeclaims` でどの NodeClaim が失敗したかを見ます。
5. **リクエスト自体が大きすぎないか** — Pod 1 個の CPU・メモリのリクエストが NodePool の許す最大インスタンスの allocatable を超えると、永遠に Pending になります。VPA の `maxAllowed` か requests を下げます。

### 6.2 Kafka コンシューマーがパーティション数で止まる

KEDA の Kafka トリガーは既定で、レプリカ数をトピックのパーティション数（`topic` を省略するとコンシューマーグループ全体のトピックのパーティション数合計）に制限します。パーティションより多いコンシューマーは遊んでしまうからです。lag が積まれても Pod がパーティション数を超えないときは次を確認します。

- `allowIdleConsumers: true` にすればパーティション数を超えられますが、遊んでいるコンシューマーが増えるので、処理量ではなく別の理由（Pod ごとの処理上限など）で増やしたいときだけ使います。
- `limitToPartitionsWithLag: true` は lag が 0 より大きいパーティション数を上限とし、不要な増設を抑えます。
- 本当に処理量が足りないならトピックのパーティションを増やします。ただし同じキーを使うメッセージの順序がパーティション増加の時点で分かれ得るので、[Kafka コンシューマーのリトライと DLQ 実践設計](/ja/posts/kafka-consumer-retry-dlq-design/)のパーティション・キー設計と合わせて判断します。
- `ensureEvenDistributionOfPartitions: true` でパーティションが均等に分かれるようにし、大きなクラスターでは `fullMetadata: false` でメタデータの負荷を減らします。

### 6.3 メモリベースのスケーリングの誤解

HPA のメトリクスにメモリを使うと、「Pod を増やせばメモリ使用量も分かれるはず」と考えがちです。しかし多くのワークロード（カーネル・JVM ヒープ・コネクションプール・キャッシュ）では、Pod を増やしても 1 個あたりのメモリはあまり減らず、GC や追い出しが起きるまで上限付近にとどまります。その結果、メモリの HPA は増える一方でなかなか減らず、`maxReplicas` に張り付きやすくなります。

- メモリは VPA（パターン A・B）や requests の調整に任せ、HPA には CPU・RPS・キュー長のように負荷で動くメトリクスを使う方が安全です。
- どうしてもメモリの HPA を使うなら、`scaleDown.stabilizationWindowSeconds` と `tolerance` を広めに取り、新しい Pod がキャッシュをためる間はメモリをあまり使わないウォームアップを考慮します。
- コンテナのメモリ limit が requests よりずっと大きいと、utilization が低く見えても実際には 1 つの Pod が平均より多く使っていることがあります。

### 6.4 PDB が Consolidation を止める

`kubectl describe node` に `Unconsolidatable` イベントが `pdb ... prevents pod evictions` として出ているなら、原因は PDB です。

- `minAvailable: 100%`、`maxUnavailable: 0`、レプリカ 1 個に PDB — Pod を 1 つも追い出せません。`maxUnavailable: 1` や `minAvailable: replicas - 1` のように最低 1 個は出せるようにします。
- `karpenter.sh/do-not-disrupt` アノテーションの付いた Pod は統合・ドリフトが飛ばします。本当に必要な Pod だけに付け、外すタイミングも決めます。
- 好みの anti-affinity・トポロジースプレッドのせいで、Karpenter が集めた Pod を別のノードに置き直せない場合もあります。
- 統合を完全に切るか Drift だけ許すなら、`consolidationPolicy: WhenEmpty`、`consolidateAfter: Never`、または理由別予算で `Underutilized: 0` にします。
- Karpenter の予算（`disruption.budgets`）と PDB は**両方**通らなければ Pod は動きません。片方だけ余裕を持たせても意味がありません。

### 6.5 CPU スロットリングと request 未設定

- **requests がなければ HPA は止まる。** CPU utilization は requests 基準なので、requests のない Pod は utilization が未定義になり、HPA は動きません。limit だけあって request がないコンテナは、admission で request が limit で埋められることがあるので、意図した request を明示します。
- **limit が低いと utilization が低くてもスロットリングが起きる。** utilization は request に対する使用量です。request=limit にきつく合わせておいてバーストが来ると、HPA が目標（例: 60%）に届く前に CFS クォータに当たり遅延が伸びます。`cpu.stat` の `nr_throttled`・`throttled_usec` や `container_cpu_cfs_throttled_periods_total` を併せて見ます。
- **request が低すぎると早く増え、高すぎると遅れて増える。** request を実使用量よりずっと低くすると utilization が常に高く見えて増やしすぎ、逆に高くすると負荷が集中しても utilization が目標に届かず増えません。最低でも数日分の使用量分布で、目標 utilization と request を一緒に調整します。詳細は [Kubernetes Probe とリソース制限の実践設計](/ja/posts/k8s-probes-and-resources-design/)のスロットリング・QoS の部分を参照してください。

### 6.6 診断フロー

```mermaid
flowchart TD
  A["スケーリングが期待どおりでない"] --> B{"Pod が Pending か?"}
  B -->|"はい"| C["NodePool の limits・requirements・NodeClass の状態を確認"]
  B -->|"いいえ"| D{"HPA イベントに unknown・FailedGetResourceMetric がある?"}
  D -->|"はい"| E["requests の欠落・メトリクスサーバー・アダプターを確認"]
  D -->|"いいえ"| F{"CPU スロットリングが高い?"}
  F -->|"はい"| G["limit と request の比率・CFS クォータを確認"]
  F -->|"いいえ"| H{"Kafka コンシューマーがパーティション数で止まった?"}
  H -->|"はい"| I["パーティション数・allowIdleConsumers を確認"]
  H -->|"いいえ"| J["VPA・PDB・stabilizationWindow・tolerance を確認"]
```

### 6.7 チェックリスト

**HPA**

- すべてのコンテナに requests が設定され、目標 utilization が実測負荷の 50〜70% 程度にあるか
- `behavior` の `stabilizationWindowSeconds`・`policies`・`tolerance` を明示したか（既定値を理解して使っているか）
- 起動の遅いアプリは `startupProbe`・`readinessProbe` で起動区間を覆ったか
- サイドカーがあるなら `ContainerResource` メトリクスでメインコンテナだけを見ているか
- 同じ CPU・メモリメトリクスに VPA を併用していないか

**KEDA**

- `minReplicaCount: 0` を使えるだけコールドスタートが許容されるワークロードか（HTTP にバッファはあるか）
- `activationThreshold` < `threshold` で、`pollingInterval`・`cooldownPeriod` が SLO に合っているか
- Kafka ならパーティション数・`allowIdleConsumers`・`limitToPartitionsWithLag` を確認したか
- シークレットは `TriggerAuthentication`／`ClusterTriggerAuthentication` に分離し、`ScaledObject` 作成の RBAC を制限したか
- v2.21.2 以上で、BSAT を使うなら audience のマッピングと `enforce-audience` への移行を終えたか
- `fallback.replicas` を決め、メトリクス元の障害中も最低容量を保証しているか

**Karpenter**

- ワークロードの階級ごとの NodePool が重ならないか、`weight` で優先順位が決まっているか
- `limits` と `expireAfter`・`terminationGracePeriod` が設定されているか
- `consolidationPolicy`（特に `Balanced`）と `consolidateAfter` を意識して選んだか
- `disruption.budgets` を理由別に分け、UTC のスケジュールを確認したか
- PDB が最低 1 個の追い出しを許し、`Unconsolidatable` イベントを監視しているか
- NodeClass の条件（`Ready`）を確認し、AMI 変更時は Drift の予算を小さく始めるか

**VPA**

- `updateMode` を明示したか（省略時は `Recreate` であることを覚えているか）
- 最初は `Off` で推奨を観察してから適用したか
- `minAllowed`・`maxAllowed`・`controlledResources` で範囲を制限したか
- HPA と同じリソースメトリクスを使っていないか（メモリだけ VPA、または HPA はカスタム・外部メトリクス）
- In-Place を使うなら `vpa_updater_in_place_*` メトリクスと `PodResizePending` 状態を見ているか

オートスケーリングの設定は一度決めて終わる値ではありません。トラフィックのパターン、インスタンスの価格、アプリケーションの起動時間が変われば、目標 utilization と安定化ウィンドウも変わります。HPA のイベント、KEDA のスケーラーエラー、Karpenter の `DisruptionBlocked`・`Unconsolidatable` イベント、VPA の推奨変化をダッシュボードに載せ、四半期に一度見直すのが最も確実な運用方法です。デプロイ時の段階的なトラフィック切り替えは [機能フラグと段階的デリバリーの実践設計](/ja/posts/feature-flags-progressive-delivery-design/)、ノード・Pod 間のタイムアウト予算は [タイムアウトとコネクションプールの実践設計](/ja/posts/timeout-and-connection-pool-design/)、クラスターに入るトラフィックの制御は [Kubernetes Gateway API 実践設計](/ja/posts/kubernetes-gateway-api-design/)で続けて読めます。オートスケーリングの指標を追うなら [OpenTelemetry 分散トレーシング実践設計](/ja/posts/opentelemetry-distributed-tracing-design/)と併せてどうぞ。
