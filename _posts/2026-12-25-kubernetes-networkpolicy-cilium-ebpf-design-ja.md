---
layout: post
title: "Kubernetes NetworkPolicyとCilium eBPFの実務設計 — デフォルト拒否、ClusterNetworkPolicy、DNS・L7、Hubbleまで"
summary: "Cilium 1.20.6基準で、方向別デフォルト拒否とDNS egress、ClusterNetworkPolicyの階層評価、toFQDNsとL7の罠、Hubbleによるドロップ診断まで整理します。"
image: /img/og/kubernetes-networkpolicy-cilium-ebpf-design-ja.png
image_alt: "Kubernetes NetworkPolicyとCilium eBPFの実務設計 — デフォルト拒否、ClusterNetworkPolicy、DNS・L7、Hubbleまで"
category: 開発
lang: ja
ref: kubernetes-networkpolicy-cilium-ebpf-design
permalink: /ja/posts/kubernetes-networkpolicy-cilium-ebpf-design/
---

<dl class="facts">
  <div><dt>Cilium</dt><dd>1.20.6</dd></div>
  <div><dt>CNP API</dt><dd class="long">v1beta1</dd></div>
  <div><dt>ポリシー層</dt><dd class="long">L3・L4・L7</dd></div>
  <div><dt>Hubbleメトリクス</dt><dd>:9965</dd></div>
</dl>

NetworkPolicyはYAMLを適用した瞬間に終わる設定ではありません。ネームスペースにデフォルト拒否をかけた瞬間、CoreDNSへの53番クエリが止まって全Podの名前解決が止まり、egressまで狭めれば外部API・オブジェクトストレージ・監視スクレイパーが次々と切れます。ポリシー自体は単純な許可リストですが、**どのCNIがどう適用し、デフォルト拒否がいつ有効になり、拒否されたパケットをどこで見られるのか**を知らないと、デプロイのたびに障害を作ってしまいます。

2026年12月時点のCiliumの最新安定版は`v1.20.6`（2026-12-17）で、`v1.20.0`（2026-07-29 GA）からKubernetesのクラスタ単位ポリシーAPIである**ClusterNetworkPolicy（KCNP）**を公式にサポートし始めました。同じ流れでアップストリームの`network-policy-api`は`v0.3.1`（2026-11-19）を出し、`ClusterNetworkPolicy`を`v1beta1`に昇格させました。つまり今は「ネームスペースのNetworkPolicyだけを使っていた時代」と「プラットフォームチームが`Admin`・`Baseline` tierでクラスタガードレールを宣言する時代」の転換点にあります。

この記事は**Cilium 1.20.6、`policy.networking.k8s.io/v1beta1`（network-policy-api v0.3.1）**を基準に、NetworkPolicyを本番に載せる前に決めるべき設計を六つの章に整理します。

1. eBPFベースのネットワーキングとCilium 1.20の現状 — identity、netkit、ポリシー形式の比較
2. 階層評価モデル — `ClusterNetworkPolicy`の`Admin` → `NetworkPolicy` → `Baseline`と`Accept`・`Deny`・`Pass`
3. 方向別デフォルト拒否の実務設計 — DNS、kubeletプローブ、ネームスペース分離YAML
4. `toFQDNs`とL7 DNS・HTTPポリシー設計 — 五つの罠、信頼境界、性能トレードオフ
5. Hubbleによる観測とドロップ原因の診断 — `hubble observe`、メトリクス、`POLICY_DENIED`対conntrack
6. 段階的導入戦略と本番チェックリスト12項目

## 1. eBPFベースのネットワーキングとCilium 1.20の現状

### 1.1 ポリシーが適用される場所 — eBPFとidentity

KubernetesのNetworkPolicyオブジェクトには適用エンジンがありません。APIサーバーはYAMLを保存するだけで、実際にパケットを通したり捨てたりするのはCNIです。Ciliumはポリシーを各エンドポイント（Pod）のネットワークデバイスに付けたeBPFプログラムと**エンドポイント別BPFポリシーマップ**にコンパイルします。パケットが届くと、まずipcacheで相手IPの**セキュリティidentity**（ラベルから計算した数値）を引き、そのidentity・方向・プロトコル・ポートでポリシーマップを一回参照して許可/拒否を決めます。iptablesチェーンを線形にたどる方式ではなくマップ参照一回なので、Podが増えてもポリシー判定のコストが急増しません。

identityはPodラベルだけでなく、`host`（ローカルノード）、`remote-node`（他ノード）、`world`（クラスタ外）、`cluster`、`health`、`init`、`kube-apiserver`などの予約identityにも付きます。1.20ではメッシュ全体を指す`cluster-mesh`エンティティが加わり、複数クラスタにまたがるポリシーをより短く書けるようになりました。サービスロードバランスもeBPFで処理するため、`kubeProxyReplacement=true`でkube-proxyを置き換えられ、そのときソケットレベルのロードバランスとMaglev（重み`service.cilium.io/weight`を含む）を使います。

ポリシー形式は四つです。標準の`NetworkPolicy`（L3・L4）、Kubernetesの`ClusterNetworkPolicy`（クラスタ単位、L3・L4）、拡張CRDの`CiliumNetworkPolicy`（L3–L7）、そしてネームスペースを持たない`CiliumClusterwideNetworkPolicy`です。同時に使えますが、どのルールがどのトラフィックを許可しているか人が追えなくなると、意図しない許可が生まれます。観測（Hubble）なしに複数の形式を混ぜないのが原則です。

### 1.2 Cilium 1.20と1.20.6で運用に関わる変化

| バージョン | 日付 | 運用に関わる変化 |
|---|---|---|
| `v1.20.0` | 2026-07-29 GA | KCNP公式サポート（`Admin`・`Baseline` tier）、`bpf.datapathMode=auto`（対応カーネルならnetkit、既定はveth）、IPv6 egressポリシー拒否時のICMPv6 Destination Unreachable（IPv4は1.19）、`cluster-mesh`ポリシーエンティティ、Gateway API v1.6.1・Kubernetes v1.36・Envoy v1.37.xベース |
| `v1.20.6` | 2026-12-17 | FQDNサブシステムの性能修正（多数のホスト名が少数のIPにマップされるときのstall）、`TRACE_REASON_ENCRYPTED`の区別、`/var/run/cilium`の読み取り権限縮小、ポリシーのポート範囲検証（Envoy NACK防止）、Hubbleフローログexporterの古いL7フィールド残留修正、netkitの残存`lxc*`/`tmp*`リンク修正 |

1.20.0には、KCNPの`matchExpressions`がエンドポイント選択で無視される問題（`In`が何も選ばず`NotIn`が全部選ぶ）の修正も含まれました。KCNPは入ったばかりの機能なので、実務では**パッチバージョンを固定し、既知の不具合も一緒に追う**ことが大切です。

1.20でポリシーと直結するそのほかの変化です。

- **BPFポリシーマップの符号化最適化**: `remote-node`・`world`に意味的なワイルドカードidentityを使って、大規模クラスタのポリシーマップ負担を減らしました。
- **ポリシー拒否応答**（`--policy-deny-response=icmp`、実験的）: egress拒否時に黙って捨てる代わりにICMP Destination Unreachableを返し、アプリケーションがタイムアウトではなく即座に失敗を受け取ります。IPv4・IPv6のegress Podトラフィックにのみ適用され、応答を受け取るにはICMPのingressがポリシーで許可されている必要があります。
- **ConfigMapドリフト検知**: ConfigMap変更後に再起動が必要なエージェントをメトリクスで示します。
- **ztunnel identity管理**: 内部CAまたはSPIRE発行のIDでPod間トラフィック（同一ノードのPod間を含む）を暗号化できます。
- **アップグレード時の注意**: `.spec.ingress[].toPorts[].rules`の`kafka`・`l7`・`l7proto`を使うポリシーは削除が必要で、`spec`も`specs`も空の`CiliumNetworkPolicy`・`CiliumClusterwideNetworkPolicy`はadmissionで拒否されるようになりました。レガシーMutual Authはdeprecatedです。

### 1.3 netkitとkube-proxyの置き換え

1.20の`bpf.datapathMode=auto`は、カーネル6.8以上とeBPF host-routingが揃ったノードで**netkit**（L3モード）を自動選択し、なければvethにフォールバックします。既定値は依然`veth`です。注意点があります。

- netkitは**eBPF host-routingが必須**で、`bpf.tproxy=true`とは互換性がありません。`auto`でtproxyが有効ならnetkitが使えてもvethに落ち、netkitを明示したままtproxyを有効にするとエージェントが起動しません。
- 既存veth Podがあるクラスタで`auto`に切り替え、netkitが検知される場合、CNIが作成済みPodのデバイスを差し替えられないため**エージェントがエラーで止まります**。ノードをdrainして入れ替えるか、新しく参加するノードだけper-node設定で有効にします。状態は`cilium status`のDevice Mode（configured/operational）で確認します。

### 1.4 ポリシー形式の比較

| 項目 | NetworkPolicy | ClusterNetworkPolicy | CiliumNetworkPolicy・CCNP |
|---|---|---|---|
| 範囲 | ネームスペース | クラスタ | ネームスペース / クラスタ（CCNP） |
| 階層 | なし | `Admin`・`Baseline` | なし |
| 動作 | 許可リスト | `Accept`・`Deny`・`Pass` | 許可 + `ingressDeny`・`egressDeny` |
| デフォルト拒否 | 選ばれた方向で自動 | なし（暗黙の分離なし） | 選ばれた方向で自動（`enableDefaultDeny`） |
| L7 | なし | なし | HTTP・DNS |
| ピア | Pod・ネームスペース・CIDR | Pod・ネームスペース（受信）、+ノード・CIDR・ドメイン（送信） | Pod・CIDR・エンティティ・FQDN |
| バージョン | `networking.k8s.io/v1` | `policy.networking.k8s.io/v1beta1` | `cilium.io/v2` |

三つともラベルでピアを選び、ServiceのClusterIPではなく**宛先Pod**に対して判定します。違うのは「誰がルールを書けるか」（ネームスペースの持ち主かプラットフォームチームか）、「拒否を明示できるか」、「L7まで見られるか」です。

## 2. 階層評価モデル — ClusterNetworkPolicyとAccept・Deny・Pass

### 2.1 AdminNetworkPolicyからClusterNetworkPolicyへ

ネームスペース所有者が書く`NetworkPolicy`だけでは、プラットフォームチームが保証すべきガードレール — クラウドのメタデータサービス（`169.254.169.254`）の遮断、テナント間通信の禁止、監視スクレイプの常時許可 — を表現できません。最初に登場したのが`v1alpha1`の`AdminNetworkPolicy`と`BaselineAdminNetworkPolicy`で、最新の`v1alpha1`は`v0.1.7`として保守が続いています。

アップストリームはこの二つを**単一CRD + `tier`フィールド**に統合しました。`v0.2.0`（2026-04-21）で`v1alpha2`の`ClusterNetworkPolicy`が導入され、`Allow`が`Accept`に、`ports`フィールドが`protocols`に変わり、ルール・ピアの上限は100から25に減りました。`v0.3.0`（2026-11-06）で`v1beta1`に昇格して**storage version**となり、`v1alpha2`は互換のため提供が続きます（スキーマが同一なので変換Webhookは不要）。`v0.3.1`（2026-11-19）は`cnp`短縮名を削除しました — `kubectl get cnp`は効かず、`kubectl get clusternetworkpolicy`を使います。

### 2.2 評価順序と優先度

接続は三つの階層を順に通ります。

- **Admin tier**: クラスタ管理者が設定するセキュリティルールで、ネームスペースポリシーを含む他のどのポリシーでも上書きできません。`Accept`か`Deny`で最終決定が出ると評価が終わります。
- **NetworkPolicy tier**: 標準の`NetworkPolicy`（Cilium実装では`CiliumNetworkPolicy`・`CiliumClusterwideNetworkPolicy`も）がここで評価されます。標準`NetworkPolicy`はその方向で自分が選んだPodに対して**常に最終決定**を下し、どの`NetworkPolicy`にも選ばれないPodだけが`Baseline`に落ちます。
- **Baseline tier**: ネームスペースの`NetworkPolicy`が上書きできるクラスタ既定値です。クラスタ全体の既定姿勢を反転させるときに使います。

```mermaid
flowchart TB
  S["接続・方向ごとの評価"] --> A["Admin tier<br/>ClusterNetworkPolicy<br/>priority が小さい順・規則順"]
  A -->|"Accept または Deny"| F1["最終決定"]
  A -->|"Pass または不一致"| N["NetworkPolicy tier<br/>NetworkPolicy・CiliumNetworkPolicy"]
  N -->|"標準 NetworkPolicy が<br/>この方向を選択"| F2["最終決定"]
  N -->|"どのポリシーも<br/>選択しない"| B["Baseline tier<br/>ClusterNetworkPolicy<br/>priority が小さい順・規則順"]
  B -->|"Accept または Deny"| F3["最終決定"]
  B -->|"不一致"| F4["デフォルト許可<br/>（全 Pod 通信可能）"]
```

階層の中では**priorityが小さいほど先**（0〜1000）、一つのポリシーの中では**上に書いた規則が先**です。同じtierで二つのポリシーのpriorityが同じで両方とも接続に一致すると、どちらが適用されるかは定義されません。広く一致するポリシーほどpriorityを固有にします。一つのポリシーにingress規則25個、egress規則25個まで置けます。

重要な性質が一つあります。**ClusterNetworkPolicyは明示した規則だけを評価し、暗黙の分離（implicit deny）を作りません。** `NetworkPolicy`は選ばれた瞬間にその方向をデフォルト拒否に変えますが、CNPの`Deny`はその規則に一致するトラフィックだけを捨てます。どの階層でも許可・拒否が決まらない接続はデフォルト許可です（ただし、そのPodを標準`NetworkPolicy`が選択していれば、そのtierで最終拒否になります）。

### 2.3 Admin tier — 誰も上書きできないガードレール

最も多い二つのガードレールが、メタデータサービスの遮断と監視の許可です。

```yaml
apiVersion: policy.networking.k8s.io/v1beta1
kind: ClusterNetworkPolicy
metadata:
  name: admin-deny-cloud-metadata
spec:
  tier: Admin
  priority: 10
  subject:
    namespaces: {}
  egress:
    - name: deny-imds
      action: Deny
      to:
        - networks: ["169.254.169.254/32"]
```

`subject.namespaces: {}`は全ネームスペースのPodを選びます（hostNetwork Podはsubjectに含まれません）。優先度10のこの`Deny`は、ネームスペースポリシーが`Accept`で開こうとしても無視します。`to.networks`はクラスタ外の実体を狙うものですが、**クラスタ内部のトラフィックも同じ規則で検査**されるので、`0.0.0.0/0`をDenyするとPod間のIPv4通信まで止まります。そうした広い規則を使うなら、前にPodトラフィックを`Pass`する規則を置きます。

次は、監視スクレイプを常時許可し、Pod間トラフィックはネームスペースポリシーに委ねるAdminポリシーです。

```yaml
apiVersion: policy.networking.k8s.io/v1beta1
kind: ClusterNetworkPolicy
metadata:
  name: admin-scrape-and-delegate
spec:
  tier: Admin
  priority: 20
  subject:
    namespaces: {}
  ingress:
    - name: accept-monitoring-scrape
      action: Accept
      from:
        - namespaces:
            matchLabels:
              kubernetes.io/metadata.name: monitoring
      protocols:
        - tcp:
            destinationPort:
              number: 9090
    - name: pass-pod-to-pod
      action: Pass
      from:
        - pods:
            namespaceSelector: {}
```

`Accept`は相手の応答と関連ICMPのやり取りまで含み、宛先のingress規則は別途適用されます。`Pass`は現在のtierの残りの規則を飛ばし、次のtierに渡します。Admin tierの`Pass`は「このトラフィックはネームスペース所有者に任せる」という宣言で、ポリシー内の規則順が優先順位なので、具体的な例外を上に、広い委譲を下に置きます。

### 2.4 Baseline tier — クラスタの既定姿勢を反転する

Baseline tierの代表的な用途は、委譲されたもの以外のPod間通信を既定で拒否することです。公式のユーザーストーリー（Story 5）の例もingressを`Deny`する形です。

```yaml
apiVersion: policy.networking.k8s.io/v1beta1
kind: ClusterNetworkPolicy
metadata:
  name: baseline-default-deny
spec:
  tier: Baseline
  priority: 1000
  subject:
    namespaces: {}
  ingress:
    - name: deny-all-ingress
      action: Deny
      from:
        - namespaces: {}
  egress:
    - name: deny-all-egress
      action: Deny
      to:
        - namespaces: {}
        - networks: ["0.0.0.0/0", "::/0"]
```

動きを正確に理解する必要があります。`v1beta1`のingressピアは`namespaces`・`pods`しか選べない（CIDRピアはegressにだけあります）ため、このポリシーのingress遮断は**Podから来るトラフィック**に適用されます。egress側はCIDRまで覆って、外部への通信とPod間通信の両方を止めます。そしてネームスペース所有者がそのPod向けの`NetworkPolicy`を一つでも作れば、そのPodは`NetworkPolicy` tierで最終決定を受けるので、BaselineはそのPodに効かなくなります。つまり「NetworkPolicyを書いていないPod同士は通信できず、通信が必要なチームは自分のNetworkPolicyで許可する」というホワイトリスト体系になります。

ただし`v1beta1`のingressピアはCIDR非対応なので、「クラスタ外から入る全トラフィックを遮断」までBaseline CNP一つでは表現できません。その境界はCiliumの`CiliumClusterwideNetworkPolicy`の`fromEntities: [world]`のような形式や、ゲートウェイ層のポリシーと合わせて設計します。

### 2.5 Cilium 1.20でKCNPを有効にし、罠を避ける

Cilium 1.20でKCNPは**オプトイン**です。エージェントフラグ`--enable-k8s-cluster-network-policy`（Helm `k8sClusterNetworkPolicy.enabled=true`）を有効にし、CRDも自分でインストールします。`v0.3.1`のCRDは`v1alpha2`と`v1beta1`を同時に提供しスキーマが同一なので、Cilium 1.20（ドキュメント上は`v1alpha2`実装）と組み合わせても互換です。（1.21の開発ドキュメントでは`k8sClusterNetworkPolicy.enabled`とCRDインストールが既定で有効になる予定です。）

- **完全な準拠が必要なら`policyCIDRMatchMode=pods,nodes`**: KCNP APIはCIDR規則がPod・ノードのIPにも一致することを要求します。Ciliumの既定`ipBlock`はクラスタ内部IPに一致しないので、Helm `policyCIDRMatchMode={pods,nodes}`（Beta）を付けます。ただし`pods`を有効にするとCIDR規則に一致するPodごとにidentityが一つ増えるため、identityの圧迫も見ます。
- **Admin tierは`CiliumClusterwideNetworkPolicy`より上**: クラスタガードレールを`CiliumClusterwideNetworkPolicy`で書いていたなら、KCNP `Admin`に移す前に優先関係を必ず確認します。
- **既知の不具合も見る**: 1.20.0〜1.20.1には、`policyEnforcementMode=always`でどのingressポリシーにも選ばれていないPodのkubeletプローブ（`reserved:host`）が拒否される回帰が報告され（#48444）、1.20.5以降にはAdmin tierの`Pass`規則と新しく作られたidentityが組になるとBPFポリシーマップに最大優先度の`Deny`項目ができる問題がオープンです（#50859）。KCNPは導入前に実際のトラフィックで必ず検証します。

## 3. 方向別デフォルト拒否の実務設計

### 3.1 方向ごとに有効になるデフォルト拒否

デフォルト拒否はポリシーではなく**副作用**です。Ciliumドキュメントの表現をそのまま移すとこうなります。

- ある規則がエンドポイントを選択し、その規則にingressセクションがあれば、エンドポイントはingressについてデフォルト拒否になります。
- egressセクションがあれば、egressについてデフォルト拒否になります。

二つの方向は独立です。ingress規則一つだけではPodは外へ自由に出られ、egress規則一つだけでは入ってくるトラフィックはそのまま通ります。標準`NetworkPolicy`で`policyTypes`を省略すると規則の内容から推論され、egress規則が一つでもあればingressとegressの両方に影響すると推論されます。そこで「egressだけ狭めるつもりがingressまで塞がった」が起きます。`policyTypes`は常に明記します。

Ciliumの`CiliumNetworkPolicy`・`CiliumClusterwideNetworkPolicy`にはこの副作用を切る`enableDefaultDeny: {ingress: false, egress: false}`があります。DNS可視性や監査用のポリシーをクラスタ全体に先に敷くときに便利です。ただ**L7規則にはこのフィールドは効きません** — L7の許可を含まないHTTP・DNS規則は、デフォルト拒否を切っていてもトラフィックを落とします。

### 3.2 DNS egress — 最初に壊れる場所

egressデフォルト拒否で最初に失うのが名前解決です。CoreDNSはたいてい`kube-system`ネームスペースの`k8s-app: kube-dns` Podで動き、**UDP 53とTCP 53の両方**を許可する必要があります。応答が大きくなるとDNSはTCPに切り替わります。

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-dns-egress
  namespace: shop
spec:
  podSelector: {}
  policyTypes: [Egress]
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system
          podSelector:
            matchLabels:
              k8s-app: kube-dns
      ports:
        - protocol: UDP
          port: 53
        - protocol: TCP
          port: 53
```

`kubernetes.io/metadata.name`はKubernetesが全ネームスペースに付けるラベルなので、ネームスペース名で直接固定できます。一つの`to`項目に`namespaceSelector`と`podSelector`を並べるとAND条件です（別項目に分けるとORになり、全ネームスペースが開きます）。

**NodeLocal DNSCache**を使うクラスタでは話が変わります。PodのDNSクエリは`kube-dns` Serviceではなくノードローカルのアドレス（例: `169.254.20.10`）へ行き、hostNetworkで動くDaemonSetが応答します。`namespaceSelector`の規則だけでは許可されないので、ノードCIDRを`ipBlock`で許可するか、Ciliumなら`toEntities: [host]`・`remote-node`の規則を別に置きます。

### 3.3 kubeletプローブとhost・remote-node — よくある誤解

「ingressデフォルト拒否をかけるとkubeletプローブが通らなくなりCrashLoopBackOffになる」という話が広く流れています。Ciliumでは**既定では事実ではありません**。Ciliumドキュメントは「kubeletが各Podにヘルスチェックを実行できるよう、既定でローカルホストから各Podへのすべてのingressトラフィックを常に許可する」と明記しています（エージェント設定`allow-localhost=auto`はKubernetesで「常に許可」と解釈されます）。`reserved:host` identityからのローカルプローブはデフォルト拒否と無関係に通ります。

それでもプローブを失う場合はあります。

- **`allow-localhost=policy`に変えたクラスタ**: ローカルホストも例外でなくなり、`fromEntities: [host]`を許可するポリシーが必要です。
- **`policyEnforcementMode=always` + 1.20初期バージョン**: どのingressポリシーにも選ばれていないPodのプローブが拒否される回帰が#48444でオープンです。全体を`always`で運用しているなら、プローブ失敗を疑います。
- **別ノードやhostNetwork Podから来るトラフィック**: PrometheusをhostNetwork Podで動かしたり、node-exporter・ゲートウェイコントローラをhostNetworkにしたりすると、送信元はPodではなくノード（`reserved:host`または`reserved:remote-node`）です。標準`NetworkPolicy`の`podSelector`・`namespaceSelector`ではhostNetwork Podを選べず、Ciliumポリシーでは`fromEntities: [host, remote-node]`で扱います。

### 3.4 ネームスペース分離の例

`shop`ネームスペースを双方向デフォルト拒否で始めて、必要なフローだけを開ける例です。

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny-all
  namespace: shop
spec:
  podSelector: {}
  policyTypes: [Ingress, Egress]
```

規則なしで`policyTypes: [Ingress, Egress]`を付けると、`shop`の全Podが双方向デフォルト拒否になります。ここに前節の`allow-dns-egress`を併せて適用すればDNSは生き残ります。NetworkPolicyは**複数ポリシーの和集合**で許可リストを作るので、`default-deny-all`と`allow-dns-egress`が同居してもDNSが再び止まることはありません。

次は、`storefront`から`orders-api`の8080ポートへ入るものだけを許可するingress規則と、`orders-api`から`data`ネームスペースのPostgreSQL 5432へ出るものだけを許可するegress規則です。

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: orders-api-ingress
  namespace: shop
spec:
  podSelector:
    matchLabels:
      app: orders-api
  policyTypes: [Ingress]
  ingress:
    - from:
        - podSelector:
            matchLabels:
              app: storefront
      ports:
        - protocol: TCP
          port: 8080
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: orders-api-egress
  namespace: shop
spec:
  podSelector:
    matchLabels:
      app: orders-api
  policyTypes: [Egress]
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: data
          podSelector:
            matchLabels:
              app: postgres
      ports:
        - protocol: TCP
          port: 5432
```

`orders-api-ingress`の`from`にある`podSelector`は同じネームスペース（`shop`）のPodだけを選びます。別ネームスペースからの通信を許可するには`namespaceSelector`を並べます。ポート`8080`は**宛先Podのコンテナポート**です。Serviceが`80`を受けて`8080`へ転送していても、NetworkPolicyには`8080`と書きます。

### 3.5 よく踏む罠

| 罠 | 症状 | 対応 |
|---|---|---|
| egressデフォルト拒否後にCoreDNS 53を漏らす | すべての名前解決が失敗（`no such host`） | `kube-dns`へUDP・TCP 53を許可、NodeLocal DNSCacheならそのアドレスも |
| Serviceポートを書く | 一部の接続が拒否、または違うポートが開く | 宛先Podのコンテナポートで書く |
| `ipBlock`がPod IPに一致しない | クラスタ内部の通信許可が効かない | Ciliumの既定は内部IPに不一致。`policyCIDRMatchMode`かPodセレクタ |
| `policyTypes`を省略 | egressポリシーをかけたのにingressも塞がる | `policyTypes`を明記する |
| hostNetwork Podが選ばれない | ゲートウェイ・スクレイパーがドロップ | `entities`（`host`・`remote-node`）かノードCIDR |
| CNIがポリシー非対応 | ポリシーを当てても通る | まずCNIのNetworkPolicy対応を確認する |

## 4. toFQDNsとL7 DNS・HTTPポリシー設計

### 4.1 L7ポリシーが必要な場面

L3・L4ポリシーは「どのIPのどのポートへ」しか語りません。実務の要件はもっと具体的です。「このPodは`api.stripe.com:443`にだけ出る」「ホストが合っていても`GET /public`だけ許可する」「DNSは検証したドメインだけ問い合わせさせる」。`toFQDNs`とL7 DNS・HTTP規則がこの要件を受ける形です。

前提が一つあります。L7ポリシーはノードローカルの**Envoy**プロキシ（エージェント内蔵またはDaemonSet）と**DNS Proxy**を通ります。L7ポリシーが付いたトラフィックはエージェントの可用性に依存し、プロキシを通るコストもかかります。だから全トラフィックをL7に上げず、機密性の高いフローだけに使います。

### 4.2 DNS ProxyとtoFQDNsの動き

`toFQDNs`規則はIPリストを直接書かずにドメイン名でL3許可を作ります。その名前がどのIPかを学ぶのが**DNS Proxy**です。エージェントのDNS ProxyがPodのegress DNSクエリを傍受し、応答からIPを読み、TTLを守ってキャッシュし、`toFQDNs`セレクタに一致するIPを`fqdn:<名前>` identityとしてipcacheに登録します。そしてそのIPへのL3許可規則（必要ならL4/L7付き）がポリシーマップに入ります。

```mermaid
sequenceDiagram
  participant P as Pod payments-api
  participant D as DNS Proxy (cilium-agent)
  participant K as CoreDNS kube-dns
  participant E as Envoy (cilium-agent)
  participant S as api.stripe.com
  P->>D: DNS クエリ api.stripe.com 53/UDP
  D->>D: rules.dns matchName を検査
  D->>K: 許可されたクエリを転送
  K-->>D: 応答 IP 198.51.100.7 TTL 60
  D->>D: fqdn キャッシュ、IP を fqdn identity として ipcache に登録
  D-->>P: 応答を返却
  P->>E: HTTPS 443 で 198.51.100.7 へ接続
  E->>E: toFQDNs 一致と L4・L7 規則を評価
  E-->>S: 許可された接続
  S-->>P: 応答
```

この図で二つの規則は**別々に**必要です。DNS Proxyが応答を見て初めてIPを学び、学んだIPがあって初めて`toFQDNs`は何を許可するか分かります。ドキュメントは「`toFQDNs`規則はエンドポイントを覆うL7 DNS規則がなければ何もしない」と明言しています。

### 4.3 正しいYAMLと間違ったYAML

正しい例です。DNSクエリを`kube-dns`にだけ傍受し、確認する名前だけを通したうえで、別のegress規則で443/TCPだけを許可します。

```yaml
apiVersion: cilium.io/v2
kind: CiliumNetworkPolicy
metadata:
  name: payments-egress
  namespace: payments
spec:
  endpointSelector:
    matchLabels:
      app: payments-api
  egress:
    - toEndpoints:
        - matchLabels:
            k8s:io.kubernetes.pod.namespace: kube-system
            k8s:k8s-app: kube-dns
      toPorts:
        - ports:
            - port: "53"
              protocol: UDP
            - port: "53"
              protocol: TCP
          rules:
            dns:
              - matchName: "api.stripe.com"
              - matchPattern: "*.stripe.com"
    - toFQDNs:
        - matchName: "api.stripe.com"
        - matchPattern: "*.stripe.com"
      toPorts:
        - ports:
            - port: "443"
              protocol: TCP
```

間違った例は、`rules.dns`なしでL4の53番だけを許可する形です。

```yaml
  egress:
    - toEndpoints:
        - matchLabels:
            k8s:io.kubernetes.pod.namespace: kube-system
            k8s:k8s-app: kube-dns
      toPorts:
        - ports:
            - port: "53"
              protocol: UDP
    - toFQDNs:
        - matchName: "api.stripe.com"
```

一見するとDNSは通り、443も`toFQDNs`で開いているように見えます。しかしL7 DNS規則がないのでDNS Proxyが応答を見ず、IPを学べません。名前解決は成功し、その次のTCP接続がポリシーに止められてタイムアウト（`curl` exit 28）か接続拒否になります。症状だけ見ると「DNSは効くのに外へ出られない」に見えるので原因を探しにくいのです。

もう一つの間違った形は、`toFQDNs`と他のL3ピアを一つのegress規則に混ぜることです。`toFQDNs`規則には`toEndpoints`・`toCIDRs`のような他のL3ピアを同居できないので、DNS許可とFQDN許可は必ず別のegress項目にします。

### 4.4 L7 HTTPポリシー — 拒否はパケットドロップではない

HTTP規則はL4規則に`rules.http`で付きます。`method`・`path`・`host`・`headers`が使え、`method`・`path`・`host`は拡張POSIX正規表現です。パスは`/`で始まる必要があり、正規表現は暗黙の全体一致ではないので`$`で終端を固定するのが安全です。

```yaml
apiVersion: cilium.io/v2
kind: CiliumNetworkPolicy
metadata:
  name: orders-http
  namespace: shop
spec:
  endpointSelector:
    matchLabels:
      app: orders-api
  ingress:
    - fromEndpoints:
        - matchLabels:
            k8s:io.kubernetes.pod.namespace: shop
            app: storefront
      toPorts:
        - ports:
            - port: "8080"
              protocol: TCP
          rules:
            http:
              - method: "GET"
                path: "/api/v1/orders/[0-9]+$"
              - method: "POST"
                path: "/api/v1/orders$"
```

L7規則はL3・L4と決定的に違います。**違反してもパケットを捨てず、アプリケーションプロトコルに合った拒否応答を返します** — HTTPは`403`、DNSは`REFUSED`です。したがってHubbleに`http-request DROPPED`のように見えてもクライアントはHTTP 403を受け取り、パケットドロップのメトリクス（`hubble_drop_total`）には表れません。L7拒否をドロップのアラートで探しても永遠に見つかりません。

注意すべき罠もあります。同じL4規則（同じポート）がポリシー内にL4規則とL7規則として併存すると、**L7規則が無効**になります。上の例に`rules.http`のない8080/TCP規則を一つ足すと、その瞬間403の代わりにすべてのリクエストが通ります。L7をかけたいポートにはL7規則だけを置きます。また、L7メトリクス（HTTPなど）はL7可視性を有効にしたPodでのみ出ます。

### 4.5 五つの罠

| 罠 | 症状 | 解決 |
|---|---|---|
| `rules.dns`なしで`toFQDNs`だけ使う | DNSは成功、続く接続がタイムアウト | L7 DNS規則でProxyが応答を見るようにする |
| 同じegress規則に`toFQDNs`と`toEndpoints`・`toCIDRs`を混在 | ポリシーが意図どおり効かない | L3ピアを分けて別のegress項目にする |
| 同じポートにL4規則とL7規則が併存 | L7が無視され全部通る | L7規則だけを残す |
| DNS `matchPattern: "*"` | 全応答をキャッシュ・identity増加・エージェント負荷 | `matchName`を優先し、パターンは必要なときだけ |
| `*.example.com`がapexを含まず・検索ドメイン未許可 | `example.com`のクエリ拒否、`svc.cluster.local.`の解決失敗、muslイメージのエラー | `matchName`を併記、`*.*.svc.cluster.local.`を明示、`ndots`・`nameError`を調整 |

ワイルドカードと検索パスは別に説明する価値があります。`*.github.com`は`sub.github.com`に一致しますが`github.com`には一致しません（apexには`matchName`を併記）。`toFQDNs.matchPattern`には連鎖サブドメインを覆う`**.cilium.io`接頭辞が別にあります。KubernetesでL7 DNSポリシーを使うと、`service.namespace.svc.cluster.local.`形式のクエリを`*.*.svc.cluster.local.`のように**明示的に**許可する必要があり、`/etc/resolv.conf`の検索リストに頼って短い名前で引くクライアントは、完成したFQDNまで許可しなければなりません。Alpine/musl系イメージはDNS `REFUSED`を一般の失敗と扱って検索リストの探索を止めるので、エージェントオプション`--tofqdns-dns-reject-response-code=nameError`で`NXDOMAIN`を返すか、Podの`dnsConfig`の`ndots`を調整します。

### 4.6 信頼境界と性能トレードオフ

- **DNS傍受はクラスタDNSだけに**: CiliumドキュメントはL7 DNSポリシーを使うとき、クエリを`kube-dns`のようなクラスタDNSにだけ傍受するよう強く勧めています。他のリゾルバまで傍受すると、信頼度の低いDNSサーバーが`toFQDNs`の学習するIPを揺さぶれるようになり、DNSベースポリシーの信頼境界そのものが広がります。
- **ノード内Podが学習結果を共有**: 一つのエージェントが管理する全Podの応答で見たIPがポリシーに使われるので、同じノードの別Podが問い合わせた名前のIPも許可されます。TTLが切れるとキャッシュから消え、新しいIPは再び問い合わせを経ないと許可されません。IP回転の多いCDN・クラウドサービスは断続的な失敗として現れます。
- **一つのIPに複数の名前**: CDNのように複数ドメインが同じIPを使うと、そのIPは複数の`toFQDNs`セレクタのラベルを受け取り、許可範囲はIPに従います。名前単位の分離を保証したい相手には、FQDNポリシーだけでは足りません。
- **identityの増加**: `toFQDNs`に一致するIPの組み合わせごとにidentityが一つ生まれます。`identity_label_sources{type="fqdn"}`と`fqdn_selectors`で数を監視します。1.20.6のFQDNサブシステム性能修正は「多数のホスト名が少数のIPにマップされる」場合のstallを直したものです。
- **プロキシ経由のコスト**: L7ポリシーはEnvoyを通るので遅延・CPUが増え、エージェントが再起動するとそのL7トラフィックが影響を受けます。L7が必要なフローだけを狭くかけます。

デバッグはエージェントで`cilium-dbg fqdn cache list`（学習した名前・TTL・IP）と`cilium-dbg ip list | grep <IP>`（`fqdn:<名前>` identity）を確認します。

## 5. Hubbleによる観測とドロップ原因の診断

### 5.1 Hubbleの構造とobserveコマンド

各ノードの`cilium-agent`にHubbleが内蔵されローカルフローを観測し、**Hubble Relay**が全ノードのエージェントをまとめてクラスタ全体のフローを見せます。Hubble UIと`hubble observe` CLIはRelay経由で全体を見るか、特定エージェントの中でそのノードのフローだけを見ます。ポリシーを書く前にHubble（Relay・UI・メトリクス）を先に有効にする理由はここにあります — ポリシーが止めたトラフィックの根拠はHubbleフローだけです。

```bash
hubble observe --namespace shop --verdict DROPPED --since 1m
```

出力はこのような形です。

```
Oct 31 15:02:11.419: shop/storefront:51234 <> shop/orders-api-7c9d8b6f5-x2k4p:8080 Policy denied DROPPED (TCP Flags: SYN)
```

同じフローをJSONで見ると原因コードとポリシー名を一緒に読めます。

```bash
hubble observe --namespace shop --verdict DROPPED --since 1m -o json | \
  jq '{src: .source.pod_name, dst: .destination.pod_name, verdict, reason: .drop_reason_desc}'
```
```json
{"src":"storefront","dst":"orders-api-7c9d8b6f5-x2k4p","verdict":"DROPPED","reason":"POLICY_DENIED"}
```

`policy-verdict:none INGRESS DENIED`行は「どの規則もこのフローを許可しなかった」という意味で、続く`Policy denied DROPPED`行が実際のドロップです。ポリシー監査モードではドロップの代わりに`AUDITED`判定が残り、1.20からは監査判定にも責任ポリシー名が付きます（`--print-policy-names`）。

### 5.2 どのノードのエージェントを見るか

ポリシー違反は**ポリシーが適用されるノード**で観測されます。ingressポリシーは宛先Podがいるノードのエージェントが判定し、egressポリシーは送信元Podがいるノードのエージェントが判定します。だから一つのノードのエージェント内で`hubble observe`を実行すると、反対側のノードでドロップされたフローは見えません。Relayを使えば全ノードが合わさりますが、特定のノードを直接見るときは正しいPodを選びます。

```mermaid
flowchart TB
  C["送信元 Pod<br/>ノード A"]
  D["宛先 Pod<br/>ノード B"]
  C --> E1{"ノード A cilium-agent<br/>egress ポリシー許可?"}
  E1 -->|"拒否"| X1["ノード A で DROPPED<br/>drop_reason_desc POLICY_DENIED"]
  E1 -->|"許可"| T["ノード間転送"]
  T --> E2{"ノード B cilium-agent<br/>ingress ポリシー許可?"}
  E2 -->|"拒否"| X2["ノード B で DROPPED<br/>drop_reason_desc POLICY_DENIED"]
  E2 -->|"許可"| OK["FORWARDED<br/>宛先へ配信"]
```

```bash
# Podがどのノードにあるか
kubectl -n shop get pod -o wide
# そのノードのCilium Pod名を探して直接実行
kubectl -n kube-system get pod -l k8s-app=cilium -o wide
kubectl -n kube-system exec <cilium-pod-on-node> -c cilium-agent -- \
  hubble observe --verdict DROPPED --since 5m
```

`kubectl exec ds/cilium -- hubble observe`はDaemonSetのPodを一つ任意に選んで実行するので、ノードを指定すべき調査には使いません。

### 5.3 ドロップ原因の見分け

ドロップが全部ポリシーのせいではありません。`drop_reason_desc`を先に読み、見る場所を決めます。

| `drop_reason_desc`（monitor文字列） | 意味 | 見る場所 |
|---|---|---|
| `POLICY_DENIED`（`Policy denied`、133） | ポリシーが許可しないフロー | その方向を選んだポリシー・セレクタ・ポート |
| `POLICY_DENY`（`Policy denied by denylist`、181） | `ingressDeny`・`egressDeny`の明示規則 | deny規則と優先度 |
| `UNSUPPORTED_L3_PROTOCOL`（`Unsupported L3 protocol`、139） | IPv4専用クラスタのIPv6など未対応L3 | ポリシーではなくトラフィック・IPモード |
| `INVALID_SOURCE_IP`（`Invalid source ip`、132） | 偽造・不正な送信元IP | ルーティング・マルチホーム（ポリシーではない） |
| `CT_MAP_INSERTION_FAILED`（`CT: Map insertion failed`、155） | conntrackマップの枯渇 | `--conntrack-gc-interval`、`bpf-ct-global-*-max` |
| `STALE_OR_UNROUTABLE_IP`（`Stale or unroutable IP`、151） | 消えたPod IPなど古い宛先 | エンドポイント整理・ipcache |

`CT: Map insertion failed`はポリシーと無関係な資源枯渇です。`cilium-dbg monitor --type drop`でこの文面が見えたらconntrackテーブルが埋まっているので、`--conntrack-gc-interval`を下げるか`bpf-ct-global-tcp-max`・`bpf-ct-global-any-max`を増やします（動的GC間隔`0`が既定）。

### 5.4 メトリクスでドロップを追う — 9965ポート

Hubbleメトリクスは各エージェントの`:9965/metrics`にPrometheus形式で出ます（Helm `hubble.metrics.enabled`）。`drop`メトリクスの既定ラベルは`reason`・`protocol`だけで「誰が拒否されたか」は分かりません。コンテキストオプションを付けて送信元・宛先ラベルを作ります。

```yaml
hubble:
  enabled: true
  relay:
    enabled: true
  ui:
    enabled: true
  metrics:
    enabled:
      - dns
      - drop:sourceContext=pod;destinationContext=pod
      - flow
      - flows-to-world
```

`sourceContext=pod`は`namespace/pod`形式の`source`・`destination`ラベルを付けます（`namespace`、`workload`、`dns`、`ip`なども可能）。Pod単位のラベルはシリーズ数をすぐ増やすので、大きなクラスタでは`namespace`から始めて必要に応じて絞ります。動的exporter（`hubble.metrics.dynamic.enabled=true`）を使えばエージェント再起動なしでメトリクス構成を変えられます。

よく使うPromQLです。

```promql
# 理由別のドロップ増加率
sum by (reason) (rate(hubble_drop_total[5m]))

# ネームスペース shop からポリシーで拒否された相手別の増加率
sum by (destination) (
  rate(hubble_drop_total{reason="POLICY_DENIED", source=~"shop/.*"}[5m])
)

# world へ向かうフローの拒否
sum by (verdict) (rate(hubble_flows_to_world_total[5m]))
```

`hubble_flows_processed_total`は`protocol`・`type`・`subtype`・`verdict`ラベルの処理フロー数で、`hubble_flows_to_world_total`は宛先identityに`reserved:world`を含むnon-replyフローを数えます。後者は既定では`Policy denied`理由のドロップだけを含み、`any-drop`オプションで全ドロップを数えます。L7系メトリクスはL7可視性を有効にしたPodでのみ出ます。

ドロップの急増はデプロイ直後のエラー予算の消費とほぼ同じタイミングで出るので、[SLOとアラート実務設計 — Error Budget、Multi-Burn-Rate、Prometheus 3.17、Alertmanager](/ja/posts/slo-alerting-burn-rate-alertmanager-design/)で扱ったバーンレートアラートと同じダッシュボードに並べます。

### 5.5 ポリシーデバッグの手順

1. `cilium-dbg endpoint list`でPodのエンドポイントIDとポリシー適用状態を確認します。
2. `cilium-dbg endpoint get <id>`でそのエンドポイントに付いた規則ラベルを、`cilium-dbg policy get <ラベル>`でポリシー原文を確認します。
3. `hubble observe --pod <ns>/<pod> --verdict DROPPED --since 5m -o json`で`drop_reason_desc`と送信元・宛先identityを見ます。
4. FQDNポリシーなら`cilium-dbg fqdn cache list`と`cilium-dbg ip list | grep <IP>`で学習を確認します。
5. Hubbleがオフなら正しいノードで`cilium-dbg monitor --type drop`に切り替えます。

## 6. 段階的導入戦略とチェックリスト

### 6.1 五つの段階

```mermaid
flowchart TB
  S0["0. 観測が先<br/>Hubble Relay・UI<br/>drop メトリクス"]
  S1["1. Egress デフォルト拒否<br/>CoreDNS 53 許可<br/>監査モードで確認"]
  S2["2. 双方向デフォルト拒否<br/>明示的な許可規則を追加"]
  S3["3. 機密フローのみ L7<br/>DNS・toFQDNs<br/>HTTP メソッド・パス"]
  S4["4. クラスタガードレール<br/>Admin・Baseline CNP"]
  S0 --> S1 --> S2 --> S3 --> S4
```

- **0段階 — 観測**: ポリシーを書く前にHubbleと`drop`・`flow`メトリクスを有効にします。今どのフローが流れているか分からない状態でデフォルト拒否をかけると障害だけを作ります。
- **1段階 — egressから**: ingressよりegressデフォルト拒否のほうが影響範囲が狭いです。一つのネームスペースでegressデフォルト拒否＋DNS許可を当て、監査モードやHubbleで予想外のドロップを確認してから強制に切り替えます。
- **2段階 — 双方向へ**: ingressデフォルト拒否を加え、サービス間呼び出しを明示的な許可規則に移します。新しいデプロイや依存が増えるたびに許可規則が漏れないよう、[GitOps・Argo CD 実践設計 — ApplicationSet、Sync Wave、シークレット管理とセキュリティ](/ja/posts/gitops-argocd-production-design/)のようにポリシーもコードレビューを通します。
- **3段階 — L7は機密部分だけ**: 外部決済や社内の機密APIのように、名前・メソッド・パスを狭める必要があるフローだけに`rules.dns`・`toFQDNs`・`rules.http`を使います。
- **4段階 — クラスタガードレール**: KCNPを有効にし（1.20はオプトイン）、Admin tierにメタデータ遮断・監視許可・委譲の`Pass`を、Baseline tierにデフォルト拒否を置きます。その前にネームスペースポリシーが整理されていなければ、Baselineが予想外のトラフィックを切ります。

### 6.2 ポリシー監査モード

Ciliumのポリシー監査モードは、ポリシーを強制せずにポリシーが落としたはずの接続を記録します。Helm `policyAuditMode=true`（エージェント`--policy-audit-mode=true`）はデーモン全体に、エンドポイント別設定はそのエンドポイントだけに効きます。監査モードではHubbleが`AUDITED`判定を残し、`hubble observe --verdict AUDIT --print-policy-names`で確認します。ドキュメントが注意するように監査モードは**L3・L4ポリシーだけを監査**し、L7規則はそのまま作用します。また有効な間はポリシーが強制されないので、本番に常時つけておく設定ではありません。ネームスペースをオンボーディングする間の一時的な窓として使います。

### 6.3 運用障害への対応

| 症状 | よくある原因 | 対応 |
|---|---|---|
| デフォルト拒否直後に全ネームスペースでDNS失敗 | CoreDNS egress未許可、NodeLocal DNSCache未考慮 | `kube-dns`の53 UDP・TCPを許可、ノードローカルDNSアドレスも許可 |
| HTTP 403が急増しドロップメトリクスは0 | L7規則違反はパケットドロップではない | Hubble HTTPフローと`rules.http`正規表現を確認 |
| 新しいPodだけで接続失敗 | KCNP `Pass`と新identity（#50859、1.20.5+） | パッチリリースを確認、必要なら明示`Deny`規則で回避 |
| `CT: Map insertion failed` | conntrackマップ枯渇 | `--conntrack-gc-interval`を下げる、`bpf-ct-global-*-max`を上げる |
| L7適用後に遅延・CPU上昇 | Envoy経由のトラフィック増加 | L7は機密フローだけ、ポート・パスを狭める |
| プローブ失敗で再起動を繰り返す | `allow-localhost=policy`、`policyEnforcementMode=always` | `fromEntities: [host]`を許可、全体モードを点検 |

### 6.4 本番チェックリスト12項目

- [ ] クラスタのCNIが対応するポリシー形式とバージョンを確認した（Cilium 1.20.6、KCNPは`k8sClusterNetworkPolicy.enabled=true`＋CRD `v0.3.1`）。
- [ ] Hubble Relayと`drop`・`flow`メトリクスをデフォルト拒否より先に有効にした。
- [ ] ネームスペースのデフォルト拒否前にCoreDNS 53/UDP・TCP（必要ならNodeLocal DNSCacheのアドレス）を許可した。
- [ ] kubeletローカルプローブの暗黙許可（`allow-localhost=auto`）を確認し、`policyEnforcementMode=always`・`allow-localhost=policy`でプローブが落ちないか点検した。
- [ ] hostNetwork Pod・監視スクレイパーを`host`・`remote-node`エンティティかAdmin `Accept`規則で扱った。
- [ ] NetworkPolicyのポートがServiceポートではなく宛先Podのコンテナポートであることを確認した。
- [ ] `policyTypes`と`enableDefaultDeny`で意図した方向だけを締めた。
- [ ] FQDNポリシーは`matchName`を優先し、`rules.dns`をクラスタDNSにだけ限定し、ワイルドカード`*`を乱用していない。
- [ ] `toFQDNs`・L7の罠（単一egress規則の混在、L4・L7の重複、apex除外、muslの検索パス）を点検した。
- [ ] L7拒否はHTTP 403・DNS REFUSEDで現れ、パケットドロップメトリクスには出ないことをランブックに書いた。
- [ ] KCNPは`Admin`（上書きできないガードレール）と`Baseline`（既定姿勢）の役割を分け、ポリシーごとに固有のpriorityを付けた。
- [ ] `hubble_drop_total{reason="POLICY_DENIED"}`の急増と`CT: Map insertion failed`をアラートに繋いだ。

### 6.5 関連記事

- [KubernetesのProbeとリソース制限の実務設計：Liveness・Readiness・StartupからCPUスロットリング・OOMKilled・SpringBoot4まで](/ja/posts/k8s-probes-and-resources-design/)
- [Kubernetes Gateway API実務設計：Ingress-NGINX終了からHTTPRoute・カナリア・TLS・Envoy Gatewayまで](/ja/posts/kubernetes-gateway-api-design/)
- [TLS 1.3・mTLS と cert-manager 実践設計 — 45日証明書、ARI 自動更新、Spring Boot ホットリロード、CoreDNS まで](/ja/posts/tls-mtls-cert-manager-production-design/)
- [GitOps・Argo CD 実践設計 — ApplicationSet、Sync Wave、シークレット管理とセキュリティ](/ja/posts/gitops-argocd-production-design/)
- [SLOとアラート実務設計 — Error Budget、Multi-Burn-Rate、Prometheus 3.17、Alertmanager](/ja/posts/slo-alerting-burn-rate-alertmanager-design/)
- [構造化ロギングとメトリクス実務設計：JSONログ・PIIマスク・AsyncAppender・カーディナリティ](/ja/posts/structured-logging-and-metrics-design/)

---

NetworkPolicyの難しさは規則の文法ではなく「何がいつ有効になり、どこで見えるか」にあります。デフォルト拒否は方向ごとに有効になり、DNSとhostトラフィックが最初に引っかかり、L7拒否はドロップではなく応答として戻ります。Hubbleでフローを先に見て、egressから狭め、機密フローだけにL7をかけ、最後に`Admin`・`Baseline`ガードレールでクラスタの既定姿勢を整えれば、ポリシーは障害の元ではなく設計の道具になります。
