---
layout: post
title: "Kubernetesスケジューリングと高可用性配置の実務設計：Affinity・Topology Spread・PDB・Descheduler"
summary: "Kubernetes 1.38 を基準に、kube-scheduler の配置手順、Taints と Node Affinity、Topology Spread、PDB と EvictionRequest API、プリエンプション、Descheduler v0.37 までを整理します。"
image: /img/og/kubernetes-scheduling-affinity-pdb-descheduler-design-ja.png
image_alt: "Kubernetesスケジューリングと高可用性配置の実務設計：Affinity・Topology Spread・PDB・Descheduler"
category: 開発
lang: ja
ref: kubernetes-scheduling-affinity-pdb-descheduler-design
permalink: /ja/posts/kubernetes-scheduling-affinity-pdb-descheduler-design/
---

<dl class="facts">
  <div><dt>Kubernetes</dt><dd class="long">v1.38</dd></div>
  <div><dt>Descheduler</dt><dd class="long">v0.37.0</dd></div>
  <div><dt>PDB API</dt><dd class="long">policy/v1</dd></div>
  <div><dt>チェックリスト</dt><dd class="long">12<small>項目</small></dd></div>
</dl>

Pod がどのノードに乗るかは、スケジューラーの一瞬の判断に見えます。ところがフェイルオーバー、ノード保守、オートスケールまで含めると、仕事は二つに分かれます。**最初に置く仕事**（kube-scheduler）と、**すでに置かれたものを均し直す仕事**（Descheduler）、さらに**下ろす間の可用性を守る仕事**（PodDisruptionBudget と eviction）です。一つずつ覚えると簡単なのに、組み合わせると互いを壊す場面がよく起きます。anti-affinity で 1 ノード 1 Pod に絞ったら PDB の `maxUnavailable: 0` で drain の排水口が詰まり、Topology Spread で整えた均衡はノードを 1 台足した瞬間に崩れ、1.38 で変わった `labelSelector: {}` の扱いのせいでクラスター既定の制約の意味が変わる、という具合です。

基準バージョンは **Kubernetes v1.38**（2026-12-16 リリース、コードネーム "The Lotus of the Heart"、改善 69 件 — Stable 12・Beta 28・Alpha 29）と **Descheduler v0.37.0**（2026-10-04、Helm チャート 0.37.0）です。v1.38 はスケジューリング領域で `EvictionRequest` API（KEP-4563、`lifecycle.k8s.io/v1alpha1`）を Alpha として入れ、Workload-Aware Scheduling（WAS）のコアを Beta に上げ、Pod レベルのリソース（`PodLevelResources`）を Stable にしました。公式ドキュメントとリリースノートを突き合わせて、実務の順に 7 つを整理します。

1. kube-scheduler が Pod を置く順序 — Filter・Score・Bind と `percentageOfNodesToScore`
2. Taints・Tolerations と Node Affinity — 「どこに置いてよいか」
3. Pod Anti-Affinity と Topology Spread Constraints — 「どれだけ均等に置くか」
4. PodDisruptionBudget と EvictionRequest API — 「下ろす間の可用性をどう守るか」
5. PriorityClass とプリエンプション、そして 1.38 の Workload-Aware Scheduling
6. Descheduler v0.37.0 — 作った配置を均し直す
7. ワークロード別レシピ、症状別ランブック、チェックリスト 12 項目

## 1. kube-scheduler が Pod を置く順序

### 1.1 Filter → Score → Bind、そしてキュー

kube-scheduler は `nodeName` が空の Pod を監視し、一つずつ取り出して **Filter（配置可能なノードを探す）**、**Score（点を付ける）**、**Bind** の順に処理します。Filter はハード制約です。リソースが足りないノード、Pod が許容しない taint があるノード、required node affinity・required pod anti-affinity・`DoNotSchedule` のトポロジー制約に反するノードを落とします。残るノードがなければ Pod は **Pending** のままで `FailedScheduling` イベントが記録されます。このとき PostFilter 段階で **プリエンプション** が試されます。複数のノードが残れば、Score が preferred の規則・リソースの偏り・分散のしやすさといったソフト制約を点に足し、同点ならランダムに一つ選びます。

Pod は一つのキューで `spec.priority` 順に並びます。`PriorityClass` を使わなければ優先度は 0 です（5 章）。スケジューラープロファイルのプラグインは `QueueSort → PreFilter → Filter → PostFilter → PreScore → Score → Reserve → Permit → PreBind → Bind → PostBind` の拡張点に入り込み、この記事の制約はどれも別の段階で評価されます。

```mermaid
flowchart TB
  A["Pod 作成<br/>spec.nodeName が空"] --> B["スケジューリングキュー<br/>優先度順に並ぶ"]
  B --> C["Filter<br/>Taint · NodeAffinity<br/>ResourceFit · PodAffinity<br/>TopologySpread"]
  C -->|"配置可能なノードなし"| D["PostFilter<br/>既定の<br/>プリエンプションを試行"]
  D -->|"プリエンプト不可"| E["Pending<br/>FailedScheduling イベント"]
  D -->|"低優先度 Pod を退避"| C
  C -->|"配置可能なノード N 台"| F["Score<br/>重みの合算 · 分散スコア"]
  F --> G["Bind<br/>Pod.spec.nodeName<br/>を記録"]
  G --> H["kubelet がコンテナーを起動"]
```

大規模クラスターでは Score の段階そのものがボトルネックになります。`percentageOfNodesToScore`（既定 0 = 自動）は 100 ノードで 50%、5,000 ノードで 10% になるよう線形に減り、下限は 5% です。配置可能なノードが 100 台未満ならどうせ全台を調べます。手で低くすると「どのノードでもよい」前提では速くなりますが、分散やアフィニティーの点が大切なクラスターでは良いノードを逃します。1.35 から Beta（既定で有効）の **Opportunistic Batching** は、似た制約の Pod が続けて来たときに Filter・Score の結果を再利用し、次の Pod が同じノードに合わなければ rescoring してキャッシュを捨てる方式で繰り返し計算を減らします。

### 1.2 配置を決める制約の層を一望する

| 層 | 主に使うフィールド | 強制力 | 評価される時点 | 再評価されるか |
|---|---|---|---|---|
| Taint・Toleration | ノードの `taints`、Pod の `tolerations` | `NoSchedule` ハード、`PreferNoSchedule` ソフト、`NoExecute` は実行中を退避 | Filter・Score、kubelet | `NoExecute` のみ監視継続 |
| Node Affinity | `nodeSelector`、`affinity.nodeAffinity` | required（ハード）/ preferred（重み 1〜100） | Filter・Score | ラベルが変わっても見ない |
| Pod Affinity・Anti-Affinity | `affinity.podAffinity`・`podAntiAffinity` | required / preferred | Filter・Score | 見ない |
| Topology Spread | `topologySpreadConstraints` | `DoNotSchedule`（既定）/ `ScheduleAnyway` | Filter・Score | 見ない |
| 優先度・プリエンプション | `priorityClassName`、`preemptionPolicy` | キューの順序、PostFilter の退避（PDB は best effort） | キュー・PostFilter | Pending の Pod ごと |
| PodDisruptionBudget | `policy/v1 PodDisruptionBudget` | eviction API だけを制限 | Pod を退避する時点 | 退避のたび |
| EvictionRequest | `spec.evictionResponders`、`lifecycle.k8s.io/v1alpha1` | 1.38 Alpha、既定で無効 | 退避を調整する時点 | 調整中 |

「見ない」が多いことがこの記事の要点です。スケジューラーは**Pod が作られた瞬間のクラスター状態**しか見ません。ノードのラベルが変わり、ノードが増え、障害から戻ったノードに Pod が固まっても、スケジューラーは何もしません。その空白を埋めるのが 6 章の Descheduler、下ろす間の予算を決めるのが 4 章の PDB です。

### 1.3 よく使う診断コマンド

```bash
# なぜ Pending なのか — Events の FailedScheduling が Filter 失敗の理由をそのまま語る
kubectl describe pod payments-api-7d9c8f6b5-4xk2p | sed -n '/Events/,$p'

# スケジューリング失敗イベントだけ集める
kubectl get events -A --field-selector reason=FailedScheduling \
  --sort-by=.lastTimestamp | tail -20

# トポロジードメインとラベルを確認
kubectl get nodes -L topology.kubernetes.io/zone,topology.kubernetes.io/region,kubernetes.io/hostname

# フィールドの既定値をその場で確認
kubectl explain pod.spec.topologySpreadConstraints
```

## 2. Taints・Tolerations と Node Affinity — 「どこに置いてよいか」

### 2.1 taint effect の 3 種類と toleration の一致規則

**Taint** はノードが「来るな」と示す印で、**Toleration** は Pod が「それなら耐えられる」と宣言するものです。Toleration は置いてよいと許すだけで、配置を保証しません。ノードに付ける形式は `key=value:Effect` です。

```bash
# GPU ノードに taint を付ける — この toleration を持たない Pod は乗らない
kubectl taint nodes gpu-pool-01 dedicated=gpu:NoSchedule

# 同じ taint を外す（末尾に '-'）
kubectl taint nodes gpu-pool-01 dedicated=gpu:NoSchedule-
```

| Effect | 新規 Pod | 実行中の Pod | tolerationSeconds |
|---|---|---|---|
| `NoSchedule` | 一致する toleration がなければスケジュールしない | そのまま | 意味なし |
| `PreferNoSchedule` | ソフトに避ける | そのまま | 意味なし |
| `NoExecute` | 一致する toleration がなければスケジュールしない | なければ即時退避、あれば指定秒後に退避 | この effect でのみ有効 |

一致の規則はドキュメントのとおりです。キーと effect が同じで、`operator: Equal`（既定）なら値も同じ、`operator: Exists` なら値を書きません。特殊な場合が二つあります。**キーが空なら `operator` は必ず `Exists`**（すべてのキー・値に一致、effect は依然として一致が必要）で、**effect が空ならそのキーのすべての effect に一致**します。ノードに taint が複数あれば、それぞれについて toleration を差し引いたうえで、残ったものに `NoSchedule` が一つでもあればスケジュールせず、なければ `PreferNoSchedule` を避け、`NoExecute` があれば実行中の Pod を退避させます。

```yaml
spec:
  tolerations:
    - key: "dedicated"
      operator: "Equal"
      value: "gpu"
      effect: "NoSchedule"
    # taint に effect が付いているなら、値なしの Exists も使える
    # - key: "node.kubernetes.io/not-ready"
    #   operator: "Exists"
    #   effect: "NoExecute"
    #   tolerationSeconds: 600
```

見落としやすい罠が一つあります。Pod に `spec.nodeName` を直接書くと**スケジューラーを丸ごと迂回**するので、`NoSchedule` taint のあるノードにもそのままバインドされます。ただしそのノードに `NoExecute` taint があり toleration がなければ、kubelet は他の Pod と同じように退避させます。

1.35 で Alpha に入った `TaintTolerationComparisonOperators` ゲートを有効にすると、`operator: Gt`/`Lt` で数値の taint 値を比較できます。たとえば SLA レベル `950` の taint を `Gt 900` の toleration で一致させる形です。両方の値が有効な符号付き 64 ビット整数である必要があり（先頭に 0 が付く `0550` などは不可）、ノードの taint 値は登録時に検証されないので、数値でなければ一致しません。

### 2.2 組み込み taint と taint による退避

ノードコントローラーはノードの状態に応じて組み込み taint を自動で付けます。`node.kubernetes.io/not-ready`（Ready=False）、`unreachable`、`memory-pressure`、`disk-pressure`、`pid-pressure`、`network-unavailable`、`unschedulable`、そして外部クラウドプロバイダーで初期化前のノードに付く `node.cloudprovider.kubernetes.io/uninitialized` です。**スケジューラーはノードコンディションではなく taint を見ます。** DiskPressure がオンになればコントロールプレーンが `disk-pressure` taint を付け、新規 Pod はそこへ行きません。逆に `memory-pressure` toleration は BestEffort ではない Pod に自動で付くので、Burstable・Guaranteed の Pod はメモリ圧迫中でも耐えます。

**taint による退避**は 1.18 から Stable です。`not-ready` と `unreachable` には既定で `NoExecute` effect が付き、Kubernetes は所有者が明示していない Pod に、この 2 つ用の toleration を **`tolerationSeconds=300`** で自動的に付けます。ノード障害後 5 分間 Pod が結びついたままなのはこのためです。DaemonSet の Pod はこの 2 つの taint に対して `tolerationSeconds` のない `NoExecute` toleration で作られるため退避されません。1.29 からは退避ロジックがノードコントローラーから分かれた `taint-eviction-controller` が担い、`--controllers=-taint-eviction-controller` で無効にできます。ノードが一斉に切れると退避が流入するため、コントロールプレーンは taint を付ける速度を制限します。

実務でよく使うのは **専用ノード** の型です。`dedicated=team-a:NoSchedule` taint で他チームの Pod を止め、同じ名前のラベルと node affinity を併せて掛けます。taint だけなら許可されるだけで他チームも混ざり、affinity だけなら他の Pod が同じノードに相乗りします。隔離の境界はネットワーク側でも閉じる必要があり、[Kubernetes NetworkPolicy と Cilium の実務設計](/ja/posts/kubernetes-networkpolicy-cilium-ebpf-design/) で扱っています。

### 2.3 Node Affinity — required、preferred、operator と重み

Node Affinity は `nodeSelector` より表現力の高い、ノードラベルに基づく制約です。型は二つで、名前がそのまま意味です。

- `requiredDuringSchedulingIgnoredDuringExecution` — 規則を満たすノードがなければ Pod は立ちません。
- `preferredDuringSchedulingIgnoredDuringExecution` — 満たすノードに**重み（1〜100）**の点を足しますが、なければ他の適格ノードに乗ります。

後ろの `IgnoredDuringExecution` は「スケジュール後にノードラベルが変わっても追い出さない」という意味です。ここが運用で事故を起こします。2.2 節のとおり退避は taint だけが担うので、ラベルの変化で required affinity が崩れた Pod はそのまま残ります。この隙間を埋めるのが Descheduler の `RemovePodsViolatingNodeAffinity` です（6 章）。

| 項目 | required | preferred |
|---|---|---|
| 評価段階 | Filter | Score |
| 満たすノードがない場合 | Pending | 可能な別ノードに配置 |
| 重み | なし | 1〜100、規則ごとに合算 |
| ラベル変更後 | Pod は維持（無視） | Pod は維持（無視） |

演算子は `In`、`NotIn`、`Exists`、`DoesNotExist`、`Gt`、`Lt` です。`NotIn` と `DoesNotExist` でノード anti-affinity に近いことができます。組み合わせの規則は次のとおりです。

- `nodeSelector` と `nodeAffinity` を両方書けば**両方**を満たす必要があります。
- `nodeSelectorTerms` が複数なら **OR**（一つでも満たす）。
- 一つの term 内の `matchExpressions` が複数なら **AND**（すべて満たす）。

```yaml
spec:
  affinity:
    nodeAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
        nodeSelectorTerms:
          - matchExpressions:
              - key: topology.kubernetes.io/zone
                operator: In
                values: ["ap-northeast-2a", "ap-northeast-2c"]
              - key: kubernetes.io/arch
                operator: In
                values: ["amd64"]
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 50
          preference:
            matchExpressions:
              - key: node.kubernetes.io/instance-type
                operator: In
                values: ["m7g.large"]
        - weight: 10
          preference:
            matchExpressions:
              - key: workload-tier
                operator: In
                values: ["general"]
```

セキュリティでもう一つ。隔離のためにラベルを使うなら、kubelet が勝手に変えられないキーを選びます。`NodeRestriction` アドミッションプラグインは、kubelet が `node-restriction.kubernetes.io/` 接頭辞のラベルを作成・変更するのを防ぎます。たとえば `example.com.node-restriction.kubernetes.io/pci-dss=true` で PCI 対象ノードを示し、node affinity だけでそこに乗るようにします。

マルチスケジューラーを使うなら、プロファイルごとの `NodeAffinity` プラグインの `addedAffinity`（Beta 1.20）で、そのプロファイルのすべての Pod に規則を足せます。ユーザーの目に見えない制約になるので、プロファイル名とラベルが明確に対応するようにします。DaemonSet はカスタムプロファイルを使いません。

## 3. Pod 配置の均衡 — Pod Anti-Affinity と Topology Spread Constraints

### 3.1 Pod affinity・anti-affinity の動きと限界

**Inter-pod affinity** はノードラベルではなく**すでに動いている Pod のラベル**を基準に、「X（ノード・ラック・ゾーンなどのトポロジードメイン）に、Y を満たす Pod がいるなら、この Pod はそこにあるべき／あってはならない」と表現します。`topologyKey` がドメインを決め、`labelSelector` と `namespaces`（既定は自分の namespace）で相手の Pod を選びます。`namespaceSelector`（1.24 Stable）で namespace のラベルを選べ、空の `namespaceSelector: {}` は**すべての namespace** を意味します。`matchLabelKeys`・`mismatchLabelKeys` は 1.33 から Stable で、入ってくる Pod のラベル値を `labelSelector` に AND で足します。Deployment でよく使う `pod-template-hash` をキーにして、**ローリング更新中の新しいリビジョンの Pod 同士だけ**で affinity を計算する型が代表です。

覚えるべき動きは三つです。

- **required** は Filter、**preferred**（重み 1〜100）は Score で評価されます。
- すでに動いている Pod の preferred 規則は、新しい Pod のスケジュールでは**無視**されます。
- required anti-affinity は `LimitPodHardAntiAffinityTopology` アドミッションプラグインが `topologyKey` を `kubernetes.io/hostname` に制限します。

公式ドキュメントの警告ははっきりしています。**「Inter-pod affinity と anti-affinity はかなりの計算を要し、大規模クラスターのスケジューリングを大きく遅くしうる。数百ノード以上のクラスターでは使用を勧めない。」** さらに required anti-affinity は、**すべてのノードに `topologyKey` ラベルが一貫して付いている**必要があります。ラベルのないノードが混ざると意図しない配置になります。

```yaml
# 昔よく書いた「同じアプリは 1 ゾーンに 1 個」— ソフトな anti-affinity
spec:
  affinity:
    podAntiAffinity:
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 100
          podAffinityTerm:
            labelSelector:
              matchExpressions:
                - key: app.kubernetes.io/name
                  operator: In
                  values: ["payments-api"]
            topologyKey: topology.kubernetes.io/zone
```

自分自身への affinity を掛けていて、クラスターに一致する他の Pod がいない最初の 1 個は、自分の規則を満たし他の一致 Pod がなければ配置が許されます。すべての Pod が自分自身に affinity を掛けた場合のデッドロックを防ぐ規則です。

### 3.2 Topology Spread Constraints — maxSkew の計算

`spec.topologySpreadConstraints` は「ドメイン間の Pod 数の差を `maxSkew` 以内に保つ」という宣言的な制約です。anti-affinity が「1 ドメインに 1 個」のように数を絞るのに対し、topology spread は**比率と均衡**を扱います。だからノードが 3 台でも 30 台でも、レプリカが 2 個でも 15 個でも同じ規則が働きます。

| フィールド | 既定値 | 意味と注意 |
|---|---|---|
| `maxSkew` | 必須、1 以上 | `DoNotSchedule` では対象ドメインと全体最小値の許容差、`ScheduleAnyway` では skew を減らすドメインに高い点 |
| `minDomains` | 1 のように振る舞う | 適格ドメインがこれより少なければ全体最小値を 0 とみなす。`DoNotSchedule` でのみ使用可、1.30 から GA（ゲートの既定有効は 1.28 から） |
| `topologyKey` | 必須 | 同じラベル値のノードが 1 ドメイン |
| `whenUnsatisfiable` | `DoNotSchedule` | 違反ならスケジュールしないか、`ScheduleAnyway` で点で誘導するか |
| `labelSelector` | 事実上必須 | 同じ namespace で一致する Pod を数える。空の `{}` は namespace 全体の Pod に一致 |
| `matchLabelKeys` | なし | 入ってくる Pod のラベル値を `labelSelector` に併合。`labelSelector` なしの単独使用は不可、同じキーが両方にあれば拒否 |
| `nodeAffinityPolicy` | `Honor` | Pod の `nodeSelector`・`nodeAffinity` を満たすノードだけを計算に含める |
| `nodeTaintsPolicy` | `Ignore` | `Honor` なら taint のないノードと、Pod が toleration を持つ tainted ノードだけを含める |

ここで**実務者が最もよく引っかかる罠が、`nodeAffinityPolicy` と `nodeTaintsPolicy` の既定値が逆**だという点です。node affinity は既定で尊重（`Honor`）しますが、node taint は既定で無視（`Ignore`）します。そのため GPU ノードのように `NoSchedule` taint が付いたノードのゾーンまで「適格ドメイン」に数えられ、そのゾーンの Pod 数が 0 として扱われ、残りのゾーンに Pod が寄る計算になります。taint で露出を制御するクラスターなら、たいてい `nodeTaintsPolicy: Honor` を明示すべきです。両フィールドとも 1.26 Beta、1.33 GA（`NodeInclusionPolicyInPodTopologySpread`）です。

計算はこうです。全体最小値は「一致する Pod が最も少ない適格ドメインの数」で、適格ドメインの数が `minDomains` より少なければ 0 です。対象ドメインに置いた後の数から全体最小値を引いた値が skew で、これが `maxSkew` 以下でなければなりません。公式の例を縮めると、4 ノード・2 ゾーン（zoneA に node1・node2、zoneB に node3・node4）で `foo: bar` の Pod が node1・node2・node3 に 1 個ずつ（ゾーン別 2・1）、`maxSkew: 1`、`topologyKey: zone`、`DoNotSchedule` なら、新しい Pod は zoneB にしか置けません。zoneA に置けば 3・1 になり skew が 2 になるからです。

```mermaid
flowchart TB
  A["topologySpreadConstraints<br/>を評価"] --> B["適格ドメインを集める<br/>topologyKey ラベルを<br/>持つノード<br/>nodeAffinityPolicy ·<br/>nodeTaintsPolicy を適用"]
  B --> C{"適格ドメインが<br/>minDomains より少ない"}
  C -->|"はい"| D["全体最小値 = 0"]
  C -->|"いいえ"| E["全体最小値 =<br/>一致 Pod が最も少ない数"]
  D --> F["配置後の対象ドメインの数<br/>− 全体最小値 = skew"]
  E --> F
  F --> G{"skew ≤ maxSkew か"}
  G -->|"はい"| H["DoNotSchedule なら<br/>候補維持<br/>ScheduleAnyway なら<br/>点を加算"]
  G -->|"いいえ"| I["DoNotSchedule なら<br/>候補除外<br/>ScheduleAnyway なら<br/>点だけ下げる"]
```

制約を複数掛けると **AND で結合**されます。同じ `(topologyKey, whenUnsatisfiable)` の組は一つだけです。たとえば zone の制約と hostname の制約を併せれば、「各ゾーンに均等、かつ各ノードにも均等」を同時に満たすノードだけが残ります。

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: payments-api
spec:
  replicas: 6
  selector:
    matchLabels:
      app.kubernetes.io/name: payments-api
  template:
    metadata:
      labels:
        app.kubernetes.io/name: payments-api
    spec:
      topologySpreadConstraints:
        - maxSkew: 1
          minDomains: 3
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: DoNotSchedule
          labelSelector:
            matchLabels:
              app.kubernetes.io/name: payments-api
          matchLabelKeys:
            - pod-template-hash
          nodeAffinityPolicy: Honor
          nodeTaintsPolicy: Honor
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway
          labelSelector:
            matchLabels:
              app.kubernetes.io/name: payments-api
          matchLabelKeys:
            - pod-template-hash
      containers:
        - name: api
          image: registry.example.com/payments-api:1.42.0
          ports:
            - containerPort: 8080
```

この例の `matchLabelKeys: [pod-template-hash]` は、ローリング更新中の新旧リビジョンを別々に数えます。ドキュメントは `matchLabelKeys` を**Pod 上で直接書き換えうるラベルと併用しないよう**警告します。Pod のラベルを直接書き換えても、kube-apiserver が既に併合した `labelSelector` には反映されないからです。1.34 からこの併合は明示的になり（`MatchLabelKeysInPodTopologySpreadSelectorMerge`、Beta、既定で有効）、旧動作が必要なら kube-apiserver でゲートを切ります。

もう一つ 1.38 の変更があります。以前は `labelSelector: {}`（空セレクター）が**黙って無視**され制約が何もしませんでしたが、PR #141340（2026-09-01 マージ）以降は**namespace 全体の Pod に一致**します。クラスター既定の制約は空の `labelSelector` で書かれるので、アドオンやオペレーターが空セレクターで制約を作っていた場合、1.38 で突然すべての Pod を数え始めます。

### 3.3 知らないとデバッグできない暗黙のルール

- 一致候補になるのは**同じ namespace の Pod だけ**です。
- スケジューラーは制約にある**すべての `topologyKey` を持つノード**だけを見ます。一つでも欠けるノードは迂回され、そこにある Pod は skew の計算から外れます。
- 入ってくる Pod のラベルが自分の制約の `labelSelector` と合わなければ**ゴースト Pod** になります。自分を数えないので、同じドメインに複数積んでも skew が変わりません。
- **Pod が消えたときに制約が満たされ続ける保証はありません。** スケールダウンで均衡が崩れ得て、ドキュメントは Descheduler で戻すよう案内しています。
- オートスケールするクラスターでは、ノードプールが 0 台に縮んだドメインは**ノードが 1 台できるまでドメインとして認識されません。** トポロジー制約を理解するオートスケーラー（Karpenter 系）と併用します。オートスケール自体は [Kubernetes オートスケーリングの実務設計](/ja/posts/k8s-autoscaling-hpa-keda-karpenter-design/) で扱いました。
- tainted ノード上の Pod が一致してしまう既知の課題（#80921）があり、上の `nodeTaintsPolicy: Honor` が緩和します。

### 3.4 Pod Anti-Affinity と Topology Spread Constraints の比較

| 項目 | podAntiAffinity | topologySpreadConstraints |
|---|---|---|
| 問い | 「この Pod と同じドメインにいるな」 | 「ドメイン間の Pod 数の差を maxSkew 以内に」 |
| 制御するもの | 特定の Pod・グループとの距離 | ドメインごとの数の均衡 |
| 強制力 | required（ハード）/ preferred（重み） | `DoNotSchedule`（既定）/ `ScheduleAnyway` |
| 空ドメインの規則 | なし | `minDomains`（1.30 GA） |
| ノード affinity・taint の反映 | 組み込みなし | `nodeAffinityPolicy: Honor`、`nodeTaintsPolicy`（既定 Ignore） |
| ローリング更新の切り分け | `matchLabelKeys`（1.33 Stable） | `matchLabelKeys`（1.27 Beta、1.34 で併合変更） |
| 性能 | 数百ノードを超えると非推奨 | 大規模に向く |
| レプリカ数の変化 | 数え方の規則はよく適応 | 比率計算なのでよく適応 |
| 縮小・ノード変化後の再均衡 | 不可 | 不可（Descheduler が必要） |
| 代表的な用途 | データベース・キャッシュとの同居回避、1 ノード 1 Pod の保証 | Web API・マイクロサービスのゾーン・ノード分散とコスト均衡 |

最近の設計では **Web ワークロードは topology spread を既定**にし、「このサービスと同じノードに置いてはならない」ような特定の関係だけ anti-affinity（多くは preferred）に残すのが普通です。ただし「1 ノードに同じアプリの Pod が絶対 2 個あってはならない」のような強い保証は、`topologyKey: kubernetes.io/hostname` の `DoNotSchedule` spread でも書けます。ノードラベルが一貫するなら、spread のほうが性能と比率への適応の面で有利です。

### 3.5 クラスター既定の制約と大規模クラスター

クラスター水準の既定制約を設定しなければ、kube-scheduler は 1.24 から Stable の組み込み既定値を適用します。`kubernetes.io/hostname` に `maxSkew: 3`、`topology.kubernetes.io/zone` に `maxSkew: 5`、どちらも `ScheduleAnyway` です。この既定値は「ノードとゾーンのラベルが両方あるクラスター」を前提とするので、そうでなければ自分の制約を定義したほうが安全です。`PodTopologySpread` プラグインは制約のトポロジーキーを持たないノードに点を付けないからです。

既定値を変える・消すには、スケジューラープロファイルの `PodTopologySpread` プラグイン設定を使います。`defaultConstraints` が当たるのは、**自分の制約がなく**、Service・ReplicaSet・StatefulSet・ReplicationController に属する Pod だけで、既定制約の `labelSelector` は空にしてコントローラーがセレクターを計算します。組み込み既定値を消すには `defaultingType: List` に `defaultConstraints: []` を渡します。

```yaml
apiVersion: kubescheduler.config.k8s.io/v1
kind: KubeSchedulerConfiguration
profiles:
  - schedulerName: default-scheduler
    pluginConfig:
      - name: PodTopologySpread
        args:
          defaultingType: List
          defaultConstraints:
            - maxSkew: 2
              topologyKey: topology.kubernetes.io/zone
              whenUnsatisfiable: ScheduleAnyway
```

大規模クラスターでは**ノードラベルの一貫性**が計算の前提です。`zone` ラベルのないノードに Pod が増えればその Pod は計算から外れ、そのノードは永久に候補から迂回されます。また `PodTopologySpread` フィルターは候補ノードごとにドメインごとの一致 Pod を数えるので、Pod が多いほど費用が増えます。Pod のラベルを細かくしすぎてセレクターが広がらないよう（`app.kubernetes.io/name` の水準で止め、インスタンス別ラベルは入れない）、必要な制約だけを残すのがよいでしょう。

## 4. 下ろす瞬間の可用性 — PodDisruptionBudget と EvictionRequest API

### 4.1 自発的・非自発的障害、そして Eviction API

障害は二種類です。**非自発的障害**（involuntary disruption）はハードウェア故障、カーネルパニック、VM 消失、ネットワーク分断、ノードのリソース不足による退避など避けられないものです。**自発的障害**（voluntary disruption）はノード drain、アップグレード、オートスケーラーのノード縮小、Pod テンプレート変更によるロールアウトなど、人や自動化が起こすものです。PDB は**自発的障害だけ**を制限します。

PDB は Deployment の削除、Pod の直接削除、ローリング更新を止めません。ドキュメントは「Deployment や Pod を削除することは PodDisruptionBudgets を迂回する」と明記しています。ローリング更新はワークロードの `maxUnavailable`・`maxSurge` が制御します。PDB が効く唯一の場所は **Eviction API**（`pods/<name>/eviction` サブリソース）で、`kubectl drain` はこれを使って全 Pod が退避するかタイムアウトするまで再試行します。非自発的障害も PDB は止められませんが、予算の計算には数えられます。

Eviction API の応答は三つです。`200 OK` なら退避が許され、Pod に deletionTimestamp が付き `terminationGracePeriodSeconds` だけ猶予して終了します。`429 Too Many Requests` は PDB のせいで**今は**許されないという意味で、後で再試行します（クライアントのレート制限で 429 が来ることもあります）。`500 Internal Server Error` は**複数の PDB が同じ Pod に一致して設定に阻まれ**退避が拒否された状態です。PDB がない Pod は常に 200 です。

`kubectl drain` 1 回の流れをシーケンスにするとこうなります。

```mermaid
sequenceDiagram
  participant O as 運用者 · kubectl drain
  participant A as kube-apiserver
  participant P as PodDisruptionBudget
  participant K as ReplicaSet · StatefulSet
  O->>A: pods/db-0/eviction POST
  A->>P: 予算確認 · disruptionsAllowed
  alt 予算が残る
    A-->>O: 200 OK · deletionTimestamp 付与
    A-->>K: Pod 終了を検知
    K->>A: 代替 Pod の作成を要求
  else 予算を使い切った
    A-->>O: 429 Too Many Requests
    O->>O: 再試行 · タイムアウトまで待つ
  else PDB が重複一致
    A-->>O: 500 Internal Server Error
  end
```

### 4.2 minAvailable と maxUnavailable — パーセントで壊れるのはどちらか

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: payments-api-pdb
  namespace: payments
spec:
  maxUnavailable: 1
  unhealthyPodEvictionPolicy: AlwaysAllow
  selector:
    matchLabels:
      app.kubernetes.io/name: payments-api
```

| フィールド | 意味 | 向く場面 | 注意 |
|---|---|---|---|
| `minAvailable` | 退避後も**残っているべき**数・比率 | クォーラムのある Stateful（5 台中 3 台など） | レプリカが減ると比率の解釈が変わる |
| `maxUnavailable` | 退避後に**下りてよい**数・比率 | レプリカ数が変わる Deployment | API がレプリカ数を導けるワークロードでのみ使用可 |

二つは**同時に使えません**。パーセントの**切り上げ**が実務の罠です。Pod が 7 個で `minAvailable: 50%` なら 3.5 → **4 個**が残る必要があります。`maxUnavailable` をパーセントにすると**退避してよい数**を切り上げるので、7 個で `maxUnavailable: 30%` は 2.1 → 3 個を許し、書いた比率を超えます。もっと危ないのはレプリカ 1 個のときです。`maxUnavailable: 30%` は 0.3 → 1 個を許し、**可用性 100% 消失**を認めてしまいます。ドキュメントもこの挙動を明記しています。レプリカが少ないなら整数のほうが安全です。

カスタムコントローラーや `scale` サブリソースのない素の Pod には、**整数の `minAvailable` だけ**が使えます。全体のレプリカ数が導けないので、パーセントと `maxUnavailable` は意味を持ちません。レプリカ数が変わる Deployment にはドキュメントは `maxUnavailable` を勧めています。

### 4.3 排水口を詰まらせる設定 — そして対処

| 設定 | 結果 | 対処 |
|---|---|---|
| `maxUnavailable: 0`、`minAvailable: 100%`（またはレプリカ数） | Pod が 1 個でもある限り drain が**永遠に終わらない** | 合意済みの保守なら PDB を消すか EvictionRequest を使う |
| 同じ Pod に PDB が 2 個一致 | eviction API が退避を拒否（500） | セレクターを重ねない。移行中の短い重複だけ許容され、継続的な運用形態は非対応 |
| 既定の `unhealthyPodEvictionPolicy: IfHealthyBudget` + CrashLoopBackOff の Pod | Running だが Ready でない Pod が、予算を使い切った状態で退避できず drain が止まる | `AlwaysAllow` を明示する |
| 非自発的障害・直接削除 | PDB では防げない | ワークロードの二重化とトポロジー分散で備える |

**`unhealthyPodEvictionPolicy`** は 1.31 から Stable でゲートが外れました。値は `IfHealthyBudget`（既定）と `AlwaysAllow` です。状態が `Pending`・`Succeeded`・`Failed` の Pod はポリシーと無関係に常に退避対象で、ポリシーが分けるのは **Running だがまだ Ready でない Pod** です。`IfHealthyBudget` では、アプリがすでに予算を使い切っている（`currentHealthy < desiredHealthy`）ときにその Pod を退避できません。CrashLoopBackOff の Pod が残っていれば drain はそこで止まります。`AlwaysAllow` は予算と関係なく退避し、その代わり「動いているが壊れた Pod がその場で回復する機会」を手放します。disruptions ドキュメントも drain ドキュメントも **`AlwaysAllow` を勧めています**。健康かどうかは Pod の `Ready` コンディションが `True` かで決まり、`kubectl get pdb` の `ALLOWED DISRUPTIONS` が 0 でなければコントローラーが Pod を数えている証拠です。詳細は `kubectl get pdb <name> -o yaml` の `currentHealthy`・`desiredHealthy`・`disruptionsAllowed`・`expectedPods` で見ます。

クォーラム型のワークロードなら、クォーラムを `minAvailable` にそのまま書くのが読みやすい形です。5 台の etcd・ZooKeeper なら 3 台生きている必要があり、`minAvailable: 3`（ドキュメントは 5 台中 3 の例）か `maxUnavailable: 1` です。レプリカ数が増減するなら `maxUnavailable: 1` が維持しやすい選択です。ステートフルなワークロードのストレージ・ロールアウト制約は [Kubernetes ストレージ・PVC・StatefulSet の実務設計](/ja/posts/kubernetes-storage-pvc-statefulset-csi-design/) に続きます。

### 4.4 EvictionRequest API — 1.38 の Alpha

`kubectl drain` が使う API-initiated eviction はアプリケーションを知らないので、ただ終了させます。しかしデータ移行、チェックポイント、「代替 Pod を先に立ててから元の Pod を下ろす」といった作業はアプリケーションやオペレーターにしかできません。Kubernetes 1.38 はその調整を API にした **`EvictionRequest` API**（KEP-4563）を `EvictionRequestAPI` ゲートの裏の Alpha として入れました。

- API グループは **`lifecycle.k8s.io/v1alpha1`** で、`EvictionRequest` と `Eviction` の 2 種です。`policy/v1` の `Eviction`（API-initiated eviction）とは別物です。
- Pod に **`.spec.evictionResponders`**（最大 10 個、作成時のみ設定で以後不変）を置きます。各 responder は名前と優先度を持ち、**高い優先度から順に**実行されます。データベースのオペレーターなら 15000、ReplicaSet コントローラーのような低水準コントローラーは 10000、既定の responder `imperative-eviction.k8s.io/evictor` は **100** です。
- requester（ノード保守ツールなど）は Pod の名前と **UID** を指定して `EvictionRequest` を作り（`spec.requester: node-maintenance.example.com/drainer`、`spec.intent: Eviction`）、`TargetEvicted`・`Failed` コンディションを見てから要求を消します。`.spec.intent` を変えるか要求を削除すれば取り下げられます。
- `evictionrequest-controller` が要求を検証し、Pod ごとに最大 1 個の `Eviction` を作るか再利用し、参加者の名前をラベル（`名前: requester|responder|requester-responder`）で付けて互いを見つけられるようにします。アクティブな responder は `heartbeatTime` を更新し、**20 分更新がなければ `Interrupted`** とみなして次の優先度に渡します。
- カスタム responder が Pod を終了しなければ、既定の responder が API-initiated eviction にフォールバックし、このとき **PodDisruptionBudget を尊重**します。`.spec.evictionResponders` は PodGroup（`.spec.schedulingGroup`）に属する Pod には使えません。

```yaml
# Pod にオペレーターを responder として登録
apiVersion: v1
kind: Pod
metadata:
  name: db-0
spec:
  evictionResponders:
    - name: database.example.com/operator
      priority: 15000
  containers:
    - name: db
      image: registry.example.com/postgres:19
---
# requester は EvictionRequest で退避を要求する
apiVersion: lifecycle.k8s.io/v1alpha1
kind: EvictionRequest
metadata:
  name: drain-db-54qh7
spec:
  requester: node-maintenance.example.com/drainer
  intent: Eviction
  target:
    pod:
      name: db-0
      uid: 6a2e7f0c-3c55-4f43-9d0b-1f2a5c8e7b11
```

大切な但し書きがあります。**1.38 の `kubectl drain` は依然として既存の API-initiated eviction を使い、EvictionRequest の responder を尊重しません。** ドキュメントに `kubectl drain uses API-initiated eviction and does not respect the responders of the EvictionRequest API` と明記されています。EvictionRequest を自分で作るツール（保守プラットフォーム、改造した descheduler、オペレーター）があり、かつ Pod が responder を登録していなければ、フォールバック responder が PDB を見て退避するだけです。単一レプリカのアプリを無停止で動かすといった、PDB では表せない用途を狙った機能なので、今は設計の方向を読み、導入時期を決める段階が妥当です。

| 方式 | 誰が起動するか | Pod ごとのカスタム処理 | PDB | 成熟度 |
|---|---|---|---|---|
| API-initiated eviction（`kubectl drain`、descheduler） | ツール・運用者 | なし（終了させる） | 尊重 | 長年の標準 |
| PodDisruptionBudget | 何も起動しない | なし | 基準そのもの | 1.21 Stable |
| EvictionRequest API | requester（ツール） | responder チェーン、20 分ハートビート | フォールバック responder が尊重 | 1.38 Alpha、既定で無効 |

## 5. 優先度とプリエンプション — PriorityClass、preemptionPolicy、そして 1.38 の Workload-Aware Scheduling

### 5.1 PriorityClass の値域と予約クラス

`PriorityClass` は namespace に属さないオブジェクトで、名前と 32 ビット整数の `value` を対応させます。値が大きいほど優先度が高くなります。範囲は **`-2147483648` から `1000000000`** で、名前は DNS サブドメインでなければならず、`system-` 接頭辞は使えません。その上は組み込みクラス用に予約されています。

| クラス | 値 | 用途 |
|---|---|---|
| `system-cluster-critical` | `2000000000` | クラスター全体に重要なアドオン |
| `system-node-critical` | `2000001000` | ノード単位で重要なコンポーネント |
| ユーザークラス | `-2147483648` 〜 `1000000000` | ワークロード別の優先度 |

`globalDefault: true` のクラスは**一つだけ**存在でき、なければ `priorityClassName` が空の Pod の優先度は 0 です。後から `globalDefault` を変えても既存 Pod の優先度は変わりません。`priorityClassName` が存在しなければアドミッションで Pod が拒否されます。信頼できないユーザーがいるクラスターでは、`ResourceQuota` で高い優先度クラスの使用を制限すべきです（ドキュメントの警告のとおりです）。クラスを消しても既存 Pod は残りますが、新しい Pod は作れなくなります。

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: platform-critical
value: 1000000
globalDefault: false
description: "プラットフォーム共通アドオン（イングレスコントローラー、メトリクス収集器）用"
---
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: batch-nonpreempting
value: 500000
preemptionPolicy: Never
globalDefault: false
description: "キューでは先に並ぶが他の Pod を退避しないバッチ・ML 作業用"
```

### 5.2 プリエンプションはどう起き、どこで失敗するか

優先度の高い Pod P が配置可能なノードを見つけられないと、PostFilter のプリエンプションが「あるノードで P より低い優先度の Pod をいくつか外せば P が入るか」を調べます。可能なノードが見つかれば低優先度の Pod を退避し、P の `status.nominatedNodeName` にそのノードを記録します。退避された Pod は**猶予時間（既定 30 秒）**の間終了し、その間にスケジューラーは他の Pod もスケジュールし続けます。そのためプリエンプションと実際の配置には差が生じ、その間にさらに高い優先度の Pod が現れればそのノードを取られ、P の `nominatedNodeName` は消えます。

プリエンプションの限界は四つ覚えておけば十分です。

- **PDB は best effort** です。スケジューラーは PDB 違反のない被害者を探しますが、なければ PDB を破ってでもプリエンプトします。
- **低優先度の Pod との inter-pod affinity があると、そのノードではプリエンプトしません。** 被害者を消すと P の affinity も満たせなくなるからです。ドキュメントは「inter-pod affinity は同等かより高い優先度の Pod にだけ掛けるのが推奨の解決策」と書いています。
- **ノード間のプリエンプション（cross-node preemption）は行いません。** 別ノードの Pod を消さなければ P が入らない場合（ゾーン単位の anti-affinity など）は、そのノードを候補にしません。
- **QoS はプリエンプションに入りません。** 優先度と QoS は直交する概念で、kubelet のノード圧迫退避だけが、要求量に対する使用量と優先度で被害者を決めます。要求量を守っている低優先度の Pod は退避対象になりません。

**非プリエンプト PriorityClass**（`preemptionPolicy: Never`、1.24 Stable）は、低優先度の Pod より**先に**キューでスケジュールを試みますが、他の Pod を退避しません。容量が自然に空けばそのとき入ります。待っている間も通常どおりバックオフし、より高い優先度の Pod にプリエンプトされることはあります。「先に入るが他の仕事は中断しない」という要件をデータサイエンスやバッチ作業に表すときに使います。

リソース要求・Probe・正常終了の順序については [Kubernetes Probe とリソース制限の実務設計](/ja/posts/k8s-probes-and-resources-design/)、[Graceful Shutdown の実務設計](/ja/posts/graceful-shutdown-design/) を参照してください。

### 5.3 1.38 の変化 — WAS コア Beta とプリエンプション費用

AI/ML の学習のように複数の Pod が**一緒に**立ち、**近く**にいる必要があるワークロードが増え、Kubernetes はスケジューラーにワークロード単位の概念を足してきました。Workload-Aware Scheduling（WAS）は 1.35 から段階的に入り、1.38 で **コア全体が Beta** になりました。ただしすべて**オプトイン**で、関連するフィーチャーゲートは既定で無効です。

| 領域 | KEP | 1.38 の状態 | ゲート |
|---|---|---|---|
| Gang scheduling、Workload・PodGroup API | KEP-4671 | Beta 維持 | `GenericWorkload` |
| Workload-aware preemption | KEP-5710 | Beta 維持 | `GenericWorkload` |
| Topology-aware scheduling | KEP-5732 | Alpha → **Beta** | `TopologyAwareWorkloadScheduling` |
| CompositePodGroup API | KEP-6012 | Alpha → **Beta**（`v1beta1`） | `CompositePodGroup` |
| コントローラー統合 API | KEP-6089 | Alpha → **Beta**（`scheduling.k8s.io/v1`） | 独自ゲートなし |
| Job コントローラー統合 | KEP-5547 | Alpha → **Beta**（`spec.scheduling`） | `WorkloadWithJob` |
| Deployment コントローラー統合 | KEP-6276 | **Alpha 新規** | `WorkloadWithDeployment` |

GA は v1.39 に延期されました。今回の焦点は新しい概念より**信頼性**です。`kube-apiserver` と `kube-scheduler` がワークロードの全階層で同じ一貫性規則を強制し、スケジューリング失敗をユーザーが最初に見るオブジェクトに報告し、**プリエンプションがより安い被害者を選ぶ**ようになりました。以前は将来の被害者をすべて外したシミュレーションでどのノードも同じく空に見え、高価な被害者のいるノードに Pod が散らばりました。今は `DefaultPreemption` がノードをプリエンプション費用順に並べます。PDB 違反が少ないノード、より低い優先度の被害者、同じ優先度なら数の少ないほう、個別 Pod → PodGroup（`all`）→ CompositePodGroup → 大きなグループの順に後ろへ下がります。このために `DefaultPreemption` が `Reserve` 拡張点を実装します。

トポロジー認識スケジューリング（TAS）には `percentageOfPlacementsToScore` が加わりました。候補配置が 500 個なら値 30 で 150 個見つけた時点で止めて、その中で点を付けます。未設定か 0 なら問題の大きさに合わせ、生成された配置のノードが少ないときは 100% から、5,000 ノードのとき 10% まで線形に下がり、下限は 5% です。最低一つの配置可能な候補は必ず探そうとします。

1.38 にはスケジューリングと連動する変化もあります。**インプレース Pod リサイズのプリエンプション**（`InPlacePodVerticalScalingSchedulerPreemption`）が Alpha（1.37）から **Beta（既定で有効）** に上がり、ノード容量不足で `Deferred` になったインプレースリサイズ要求のために、スケジューラーが低優先度の Pod を退避できます。特定ノードでこの退避だけを止めるにはノードの `spec.podPreemptionPolicy.disableResizePreemption` に最大 20 個のラベルキーを書きます。**DRA プリエンプション**（`DRAPreemption`）は Alpha で新設され、**`DRAPartitionableDevices`** は Stable になってゲートがロックされます。**`PodLevelResources`** も Stable になりました。

今すぐ普通の Web サービスに使う機能ではありません。ただ ML プラットフォームやバッチ系を設計するなら、「gang scheduling がない」という理由で外部スケジューラーを載せる前に、1.38 の WAS Beta と 1.39 の GA 計画を確認したほうがよいでしょう。

## 6. 作った配置を均し直す — Descheduler v0.37.0

### 6.1 なぜスケジューラーだけでは足りないか

kube-scheduler は **Pod が作られる時点でしか**ノードを選びません。だから次の場面で配置がずれます。

- ノードを足したのに既存の Pod がそのまま残り、新しいノードが空いている。
- オートスケーラーがクラスターを縮めてまた増やし、トポロジードメインの比率が崩れた。
- ノード障害中に別のノードへ重複 Pod ができ、障害ノードが戻ってもそのまま。
- ノードラベルが変わり、required node affinity や anti-affinity が成り立たなくなった。
- 長時間動く Pod が古いリビジョンのまま残っている。

Descheduler はこうした Pod を **eviction サブリソースで退避**し、既定のスケジューラーに置き直させます。自分ではスケジュールしません。基準は **v0.37.0**（2026-10-04、Helm チャート 0.37.0）で、直前の v0.36.0 は 2026-05-20、v0.35.0 は 2026-02-19 です。互換表では v0.37 が Kubernetes v1.37 に対してテストされており、一般原則は「最新 3 マイナーまでテスト」です。ポリシー API は **`descheduler/v1alpha2`** で、`profiles` の下に `deschedule` プラグインと `balance` プラグインが分かれます。`deschedule` は Pod を一つずつ順に見て判断し、`balance` はグループ全体を見て均衡を取り戻すのに必要な最小限だけを退避します。

```mermaid
flowchart TB
  A["CronJob · --leader-elect<br/>で同時に 1 個だけ実行"] --> B["DeschedulerPolicy<br/>deschedule · balance<br/>プラグイン"]
  B --> C["DefaultEvictor フィルター<br/>nodeFit · podProtections<br/>priorityThreshold"]
  C --> D["プラグインが候補を選ぶ<br/>LowNodeUtilization<br/>TopologySpread · Duplicates"]
  D --> E{"別のノードに置けるか<br/>nodeFit<br/>topologyBalanceNodeFit"}
  E -->|"いいえ"| F["退避を見送る"]
  E -->|"はい"| G["eviction サブリソースを呼ぶ<br/>PDB を尊重<br/>429 なら飛ばす"]
  G --> H["kube-scheduler が<br/>新しいノードに再配置"]
```

### 6.2 プラグインの地図

| プラグイン | 分類 | すること | 主なパラメーター |
|---|---|---|---|
| `LowNodeUtilization` | balance | 過負荷ノードから余裕のあるノードへ Pod を移す | `thresholds`、`targetThresholds`、`useDeviationThresholds`、`numberOfNodes`、`evictionLimits.node`、`metricsUtilization` |
| `HighNodeUtilization` | balance | 低使用ノードの Pod を退避して少ないノードに詰める（MostAllocated スコアと併用） | `thresholds` |
| `RemoveDuplicates` | balance | 同じコントローラー（RS・RC・STS・Job）の Pod が 1 ノードに 2 個以上あれば退避 | `excludeOwnerKinds` |
| `RemovePodsViolatingTopologySpreadConstraint` | balance | `maxSkew` を超えるドメインから最小限の Pod を退避 | `constraints`、`topologyBalanceNodeFit` |
| `RemovePodsViolatingInterPodAntiAffinity` | deschedule | anti-affinity に反する Pod を退避 | `namespaces`、`labelSelector` |
| `RemovePodsViolatingNodeAffinity` | deschedule | ラベル変化で node affinity が崩れた Pod を退避 | `nodeAffinityType` |
| `RemovePodsViolatingNodeTaints` | deschedule | toleration が合わない `NoSchedule` taint 違反を退避 | `excludedTaints`、`includedTaints`、`includePreferNoSchedule` |
| `RemovePodsHavingTooManyRestarts` | deschedule | 再起動の多い Pod を別ノードへ移す | `podRestartThreshold`、`includingInitContainers`、`states` |
| `PodLifeTime` | deschedule | 古い Pod や特定の状態・コンディションの Pod を退避 | `maxPodLifeTimeSeconds`、`states`、`conditions`、`ownerKinds`、`exitCodes` |
| `RemoveFailedPods` | deschedule | 失敗状態の Pod を理由・終了コードで選んで退避 | `reasons`、`exitCodes`、`minPodLifetimeSeconds`、`excludeOwnerKinds` |

`LowNodeUtilization` は既定で**リクエスト**基準です。kube-scheduler と同じ基準で計算でき、結果が予測しやすいからです。`thresholds` は「この比率より低ければ低使用」、`targetThresholds` は「この比率より高ければ過負荷」で、間は適正とみなして触りません。リソース種別（`cpu`・`memory`・`pods`、拡張リソース）を `thresholds` と `targetThresholds` に**同じ種類で**書く必要があり、省略した基本リソースは 100% とみなされます。`useDeviationThresholds: true` なら基準が平均使用量からの偏差になります（平均から `thresholds` を引いた値より低ければ低使用、`targetThresholds` を足した値より高ければ過負荷）。実際の使用量で判断するには `metricsUtilization.source` を `KubernetesMetrics` か `Prometheus` にし、最上位の `metricsProviders` も設定します（Prometheus のクエリはノードごとの 0〜1 の実数ベクトルを返す必要があります）。この場合、サイクルごとに過負荷ノードから最大 1 個の Pod だけ退避します。

`RemovePodsViolatingTopologySpreadConstraint` は `minDomains` を**サポートしません**。`constraints` を書かなければ `DoNotSchedule` の制約だけを見ます。`topologyBalanceNodeFit` は既定 `true` で、均衡を取る段階で Pod が別のノードに実際に置けるか（`nodeFit` と同じフィルター）を確認します。このプラグインの `labelSelector` は均衡の計算ではなく**退避してよいかの判断にだけ**適用されます。

`RemovePodsViolatingNodeTaints` は名前と違い `NoSchedule` taint 違反を扱い、`includedTaints`/`excludedTaints`（キーまたは `key=value`）で範囲を絞ります。`includePreferNoSchedule` を有効にするとソフト taint も見ます。

### 6.3 DefaultEvictor — 安全装置と v0.37 の podProtections

すべてのプラグインの前に `DefaultEvictor` がフィルターと退避直前のフィルターとして付きます。安全装置は既定で有効で、v0.37 のドキュメントは従来のブールフラグが **`podProtections` に置き換わり非推奨**になったと書いています。

| 設定 | 既定値 | 意味 |
|---|---|---|
| `nodeFit` | `false` | **有効にすべき。** 別のノードに置けるときだけ退避する |
| `minReplicas` | `0` | 所有者のレプリカがこの値より少なければ退避しない |
| `minPodAge` | `0` | この期間内に作られた Pod は触らない |
| `priorityThreshold` | なし | この優先度より低い Pod だけ退避する |
| `labelSelector`・`namespaceLabelSelector` | なし | 対象 Pod・namespace を制限 |
| `noEvictionPolicy` | `Preferred` | `descheduler.alpha.kubernetes.io/prefer-no-eviction` 注釈を尊重（`Mandatory` なら除外） |
| `podProtections.defaultDisabled` | 空 | 既定の保護を外す：`PodsWithLocalStorage`、`DaemonSetPods`、`SystemCriticalPods`、`FailedBarePods` |
| `podProtections.extraEnabled` | 空 | 保護を追加：`PodsWithPVC`、`PodsWithoutPDB`、`PodsWithResourceClaims` |

上位の設定もあります。`maxNoOfPodsToEvictPerNode`・`maxNoOfPodsToEvictPerNamespace`・`maxNoOfPodsToEvictTotal` で 1 サイクルの上限を掛け、`gracePeriodSeconds`（0 なら即時削除、未設定なら Pod の既定猶予）、`metricsProviders` を決めます。`maxNoOfPodsToEvictTotal` は導入初期のロックに向いています。v0.37 の Helm チャートには PDB をオプトインで作る値、`schedulerName`・`runtimeClassName`・`hostUsers` のオプトイン値、`revisionHistoryLimit` の設定が加わりました。今回のリリースでは ClusterRole から不要な `pods delete` 権限が外れ（#1888）、バックグラウンド退避のメトリクス欠落が直り（#1880）、Go `x/crypto`（CVE-2026-56855）・gRPC・cel-go のセキュリティ更新が入っています。

退避の規則で覚えておくことです。**system-critical Pod**（`system-cluster-critical`・`system-node-critical`）、DaemonSet の Pod、ローカルストレージの Pod、`DeletionTimestamp` がすでにある Pod は既定で退避しません。コントローラーのない単独 Pod（静的・ミラーポッド含む）は作り直されないので退避しません。`descheduler.alpha.kubernetes.io/evict` 注釈の付いた Pod は Descheduler 内部の保護チェックを通過して候補になりますが、**eviction サブリソースの PDB 保護はそのまま効きます**。結局のところ API-initiated eviction なので、PDB に反する退避は飛ばされます。なぜ退避されなかったかログで見るには `--v=4` 以上で動かします。

### 6.4 運用例 — CronJob とポリシー

Descheduler は 1 回動いて終わる **CronJob**、またはリーダー選出付きの **Deployment**（`--leader-elect`、Helm `leaderElection.enabled=true`）で運用します。

```yaml
apiVersion: descheduler/v1alpha2
kind: DeschedulerPolicy
maxNoOfPodsToEvictPerNode: 2
maxNoOfPodsToEvictTotal: 20
profiles:
  - name: default
    pluginConfig:
      - name: DefaultEvictor
        args:
          nodeFit: true
          priorityThreshold:
            value: 10000
          minPodAge: 5m
          podProtections:
            extraEnabled:
              - PodsWithoutPDB
      - name: LowNodeUtilization
        args:
          thresholds:
            cpu: 20
            memory: 20
          targetThresholds:
            cpu: 70
            memory: 70
          evictionLimits:
            node: 2
      - name: RemovePodsViolatingTopologySpreadConstraint
        args:
          constraints:
            - DoNotSchedule
          topologyBalanceNodeFit: true
      - name: RemoveDuplicates
        args:
          excludeOwnerKinds: ["ReplicaSet"]
    plugins:
      deschedule:
        enabled:
          - RemovePodsViolatingNodeTaints
      balance:
        enabled:
          - LowNodeUtilization
          - RemovePodsViolatingTopologySpreadConstraint
          - RemoveDuplicates
```

このポリシーは `priorityThreshold: 10000` で高優先度とシステム Pod を外し、`minPodAge: 5m` で作りたての Pod を守り、`PodsWithoutPDB` で PDB のない Pod に触りません。`LowNodeUtilization` は CPU・メモリ 20% 未満のノードを低使用、70% 超を過負荷とみなし、ノードあたり最大 2 個だけ退避します。残り二つの balance プラグインは `DoNotSchedule` の制約と重複を整理します。導入初期は `deschedule` だけを上限付き（例：`maxNoOfPodsToEvictTotal: 5`）で有効にし、`--v=4` のログと `pods_evicted_total`・`loop_duration_seconds`・`strategy_duration_seconds`（既定 `https://localhost:10258/metrics`）を見ながら balance プラグインを一つずつ増やすのが安全です。

Helm で入れるなら Descheduler 自身の Pod も安定して立っている必要があります。`nodeFit: true` は Descheduler 自身も候補にしうるので、その namespace や Pod をラベルセレクターまたは PDB で外し、配置自体は上の PDB・node affinity の規則に従わせます。HA モードなしで 2 レプリカ以上にすると同じ Pod を同時に退避しようとするので、必ず `--leader-elect` を有効にします。

## 7. ワークロード別レシピ、症状別ランブック、チェックリスト 12 項目

### 7.1 ワークロード別のおすすめ構成

| ワークロード | 配置制御 | 可用性制御 | 優先度 | Descheduler |
|---|---|---|---|---|
| ステートレス Web API | zone・hostname の topology spread（`DoNotSchedule`/`ScheduleAnyway`）、`nodeTaintsPolicy: Honor` | `maxUnavailable: 1` PDB + `AlwaysAllow`、Readiness Probe、`maxSurge`/`maxUnavailable` | 既定（0）または低いユーザークラス | 穏やかな `LowNodeUtilization`、`RemovePodsViolatingTopologySpreadConstraint` |
| クォーラム型 Stateful（etcd・ZooKeeper・Patroni） | zone anti-affinity か zone spread、PVC のノード制約（PV の zone affinity） | `minAvailable: クォーラム`（または `maxUnavailable: 1`）、`AlwaysAllow` | 高めのユーザークラス | `RemovePodsViolatingTopologySpreadConstraint`、`PodLifeTime` は慎重に |
| 単一レプリカのデータベース・オペレーター | 専用ノードの taint + affinity、ローカルストレージ制約 | `maxUnavailable: 0` PDB（保守時に手動削除）または 1.38 EvictionRequest の responder | 高 | ラベルで除外 |
| バッチ・ML 学習 Job | gang scheduling（WAS Beta、オプトイン）、zone・ラックのトポロジー制約 | PDB なし（Job が代替 Pod を作る） | `preemptionPolicy: Never` のクラス | `PodLifeTime`、`RemoveFailedPods` |
| システムアドオン（CoreDNS・CNI・イングレス） | 専用ノードの taint + affinity、hostname spread | `maxUnavailable: 1` PDB、`system-cluster-critical` | 予約クラス | `priorityThreshold` で除外 |

### 7.2 症状別ランブック

| 症状 | 最初に見る | よくある原因 | 対処 |
|---|---|---|---|
| Pod が `Pending`、`FailedScheduling: 0/12 nodes are available` | `kubectl describe pod` のイベントにある Filter の理由 | taint 未許容、required node affinity 不一致、requests 不足、`DoNotSchedule` spread 違反 | toleration・nodeAffinity・spread を見直し、`minDomains`・`nodeTaintsPolicy` を確認 |
| `drain` が長く止まる | `kubectl get pdb -A`、`kubectl get pods -o wide` | `maxUnavailable: 0`、`AlwaysAllow` 未設定で CrashLoopBackOff の Pod が予算を塞ぐ、PDB 重複（500） | PDB を調整、`AlwaysAllow`、重なったセレクターを整理 |
| eviction API が `429` | PDB の `disruptionsAllowed` | 予算切れ（正常動作）、代替 Pod が Ready にならない | 代替 Pod の状態を確認、最後の手段は Pod を直接削除（所有者と合意） |
| 1 ノードは空き、別ノードは過負荷 | `kubectl top nodes`、`kubectl get pods -o wide` | スケジューラーは作成時しか見ず、オートスケール・障害復旧後に再均衡しない | Descheduler `LowNodeUtilization`、`nodeFit: true` |
| ローリング更新中に skew が崩れる | Descheduler `--v=4` ログ、Pod ラベル | `matchLabelKeys` なしでリビジョンが混ざる、ラベルの直接修正 | `matchLabelKeys: [pod-template-hash]` を追加、Pod ラベルは直接直さない |
| 1 ノードに同じアプリの Pod が 2 個 | anti-affinity・spread 設定 | topologyKey ラベルの欠落、`ScheduleAnyway`、ゴースト Pod | ラベルの一貫性、`DoNotSchedule` に変更、セレクターが Pod 自身に一致するか確認 |
| Pod が別ノードに移らない | ノードラベル・taint の変更履歴 | `IgnoredDuringExecution` の性質 | `RemovePodsViolatingNodeAffinity`・`RemovePodsViolatingNodeTaints` |
| 1.38 アップグレード後に分散が変わった | クラスター既定制約・空セレクターの使用箇所 | `labelSelector: {}` が namespace 全体と一致するように（PR #141340） | 空セレクターの制約を点検し、明示的なセレクターへ |

### 7.3 実務チェックリスト 12 項目

- [ ] ワークロードごとに**配置の意図**を一文で書く —「3 ゾーンに均等、ノードに 1 個、GPU ノード除外」。制約はその文を写したものだけ残す。
- [ ] taint で区切るノードプールがあるなら、topology spread に `nodeTaintsPolicy: Honor` を明示する（既定は `Ignore`）。node affinity は既定 `Honor` で非対称だとチームに共有する。
- [ ] spread 制約を書いたら、**Pod のラベルが自分の `labelSelector` と一致**するか確認する（ゴースト Pod 防止）。`matchLabelKeys` は `pod-template-hash` のような不変ラベルにだけ使い、Pod ラベルは直接書き換えない。
- [ ] `maxSkew`・`minDomains` を計算してみる。適格ドメインが `minDomains` より少ないとき全体最小値が 0 になる意味を理解し、クラスター既定制約（hostname 3・zone 5、`ScheduleAnyway`）を消すか変えるか決める。
- [ ] `DoNotSchedule` で強制する制約と `ScheduleAnyway` で誘導する制約を分ける。同じ `(topologyKey, whenUnsatisfiable)` の組は一つだけ。
- [ ] ノードラベルの一貫性と保護を点検する。隔離用ラベルは `node-restriction.kubernetes.io/` 接頭辞 + `NodeRestriction` アドミッションで kubelet が変えられないようにする。
- [ ] すべてのレプリカ付きワークロードに **PDB** があるか、セレクターがワークロードと正確に一致し重ならないかを確認する。パーセントより整数を優先し、単一レプリカに `maxUnavailable: 30%` は使わない。
- [ ] すべての PDB に `unhealthyPodEvictionPolicy: AlwaysAllow` を明示する（1.31 Stable）。`maxUnavailable: 0`・`minAvailable: 100%` の PDB は保守時にどう扱うか（削除ルール、EvictionRequest）を文書化する。
- [ ] PriorityClass は少数に絞り、`globalDefault` は慎重に使う。ユーザー値域と予約クラス二つを覚え、信頼できないユーザーがいるなら `ResourceQuota` で高い優先度を止める。バッチ・ML には `preemptionPolicy: Never` を検討する。
- [ ] 非プリエンプト Pod と PDB の関係をチームに説明する — プリエンプションは PDB を best effort でしか守らず、低優先度 Pod との inter-pod affinity やノード間ではプリエンプトしない。
- [ ] Descheduler を入れるなら CronJob + `nodeFit: true` + `maxNoOfPodsToEvictTotal` 上限 + `priorityThreshold` + `PodsWithoutPDB` 保護から始め、`--v=4` ログと `pods_evicted_total`・`loop_duration_seconds` を見ながらプラグインを増やす。Deployment なら `--leader-elect` を有効にする。
- [ ] 1.38 アップグレードの前後で空の `labelSelector: {}` を使う制約、`EvictionRequestAPI`・WAS ゲート（既定で無効）、`kubectl drain` が responder を尊重しない点を確認する。

---

配置設計は結局「Pod がどこにいるべきか」を 3 層に分けて書く仕事です。**入ってよい場所**は taint と node affinity、**どれだけ均等に置くか**は topology spread と anti-affinity、**抜けるときに何を守るか**は PDB と eviction ポリシーで決まります。スケジューラーはその規則を作成時点にしか当てないので、ノードが増え減り障害から戻る間の均衡を取り戻すのは Descheduler の仕事です。そして 1.38 の EvictionRequest と WAS Beta は、「Pod を下ろして移すこと」と「複数の Pod を一つの単位で置くこと」を API に引き上げる進行中の作業です。本稿と関連する話題は [分散スケジューラーの実務設計](/ja/posts/distributed-scheduler-design/)、[Kubernetes オートスケーリングの実務設計](/ja/posts/k8s-autoscaling-hpa-keda-karpenter-design/)、[Kubernetes シークレット管理の実務設計](/ja/posts/kubernetes-secrets-eso-vault-rotation-design/) に続きます。
