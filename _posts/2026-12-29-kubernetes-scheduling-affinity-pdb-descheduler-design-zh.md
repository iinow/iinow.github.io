---
layout: post
title: "Kubernetes调度与高可用编排实战设计：Affinity、Topology Spread、PDB与Descheduler"
summary: "以 Kubernetes 1.38 为基准，梳理 kube-scheduler 调度流程、Taints 与 Node Affinity、Topology Spread、PDB 与 EvictionRequest API、抢占以及 Descheduler v0.37 的高可用编排设计。"
image: /img/og/kubernetes-scheduling-affinity-pdb-descheduler-design-zh.png
image_alt: "Kubernetes调度与高可用编排实战设计：Affinity、Topology Spread、PDB与Descheduler"
category: 开发
lang: zh
ref: kubernetes-scheduling-affinity-pdb-descheduler-design
permalink: /zh/posts/kubernetes-scheduling-affinity-pdb-descheduler-design/
---

<dl class="facts">
  <div><dt>Kubernetes</dt><dd class="long">v1.38</dd></div>
  <div><dt>Descheduler</dt><dd class="long">v0.37.0</dd></div>
  <div><dt>PDB API</dt><dd class="long">policy/v1</dd></div>
  <div><dt>检查清单</dt><dd class="long">12<small>项</small></dd></div>
</dl>

Pod 落在哪个节点上，看上去像是调度器一瞬间的决定，但把故障转移、节点维护和自动伸缩都算进来，工作其实分成两条线：**第一次把 Pod 放上去**（kube-scheduler）和**把已经放好的 Pod 重新摆匀**（Descheduler），再加上**在把 Pod 撤下来的过程中守住可用性**（PodDisruptionBudget 与 eviction）。分开学每一样都不难，合在一起却经常互相拆台。比如 anti-affinity 把每个节点限制成一个 Pod，结果 PDB 的 `maxUnavailable: 0` 把 drain 的排水口堵死；Topology Spread 刚调匀的分布，加一台节点立刻失衡；1.38 改变了 `labelSelector: {}` 的处理方式，集群默认约束的含义也跟着变了。

本文以 **Kubernetes v1.38**（2026-12-16 发布，代号 “The Lotus of the Heart”，69 项改进 — Stable 12、Beta 28、Alpha 29）和 **Descheduler v0.37.0**（2026-10-04，Helm chart 0.37.0）为基准。v1.38 在调度领域把 `EvictionRequest` API（KEP-4563，`lifecycle.k8s.io/v1alpha1`）以 Alpha 引入，把 Workload-Aware Scheduling（WAS）核心提升到 Beta，并让 Pod 级资源（`PodLevelResources`）转为 Stable。对照官方文档与发布说明，按实战顺序整理为七个部分：

1. kube-scheduler 放置 Pod 的顺序 — Filter、Score、Bind 与 `percentageOfNodesToScore`
2. Taints、Tolerations 与 Node Affinity — “能放在哪里”
3. Pod Anti-Affinity 与 Topology Spread Constraints — “放得多均匀”
4. PodDisruptionBudget 与 EvictionRequest API — “撤下来的过程中如何守住可用性”
5. PriorityClass 与抢占，以及 1.38 的 Workload-Aware Scheduling
6. Descheduler v0.37.0 — 把摆好的位置重新调匀
7. 工作负载组合表、按症状的排障手册、12 项检查清单

## 1. kube-scheduler 放置 Pod 的顺序

### 1.1 Filter → Score → Bind，以及队列

kube-scheduler 监视 `nodeName` 为空的 Pod，逐个取出，依次执行 **Filter（找出可调度节点）**、**Score（打分）**、**Bind**。Filter 是硬约束：资源不够的节点、带有 Pod 无法容忍的 taint 的节点、违反 required node affinity、required pod anti-affinity 或 `DoNotSchedule` 拓扑约束的节点都会被剔除。没有节点剩下时，Pod 停在 **Pending**，并记录 `FailedScheduling` 事件；此时 PostFilter 阶段会尝试 **抢占**。若剩下多个节点，Score 把 preferred 规则、资源均衡、分布打分等软约束相加，同分时随机选一个。

Pod 在一个队列中按 `spec.priority` 排序；不用 `PriorityClass` 时优先级为 0（见第 5 章）。调度器配置中的插件接入 `QueueSort → PreFilter → Filter → PostFilter → PreScore → Score → Reserve → Permit → PreBind → Bind → PostBind` 这些扩展点，本文的每条约束都在不同位置被评估。

```mermaid
flowchart TB
  A["创建 Pod<br/>spec.nodeName 为空"] --> B["调度队列<br/>按优先级排序"]
  B --> C["Filter<br/>Taint · NodeAffinity<br/>ResourceFit · PodAffinity<br/>TopologySpread"]
  C -->|"没有可用节点"| D["PostFilter<br/>尝试默认抢占"]
  D -->|"无法抢占"| E["Pending<br/>FailedScheduling 事件"]
  D -->|"驱逐低优先级 Pod"| C
  C -->|"可用节点 N 个"| F["Score<br/>权重累加 · 分布得分"]
  F --> G["Bind<br/>写入 Pod.spec.nodeName"]
  G --> H["kubelet 启动容器"]
```

在大规模集群里，Score 阶段本身就是瓶颈。`percentageOfNodesToScore`（默认 0 表示自动）按线性公式在 100 个节点时取 50%、5,000 个节点时取 10%，下限 5%；可用节点不足 100 个时反正会全部检查。手动调低只在“放在哪都行”的前提下有用，在分布与亲和度得分重要的集群里，它会丢掉更合适的节点。1.35 起为 Beta（默认开启）的 **Opportunistic Batching** 会在约束相近的 Pod 连续到来时复用 Filter 与 Score 结果，下一个 Pod 不再适合同一节点时重新打分并清空缓存，从而减少重复计算。

### 1.2 决定放置的约束层次一览

| 层次 | 主要字段 | 强制力 | 评估时机 | 之后还会重评吗 |
|---|---|---|---|---|
| Taint / Toleration | 节点 `taints`、Pod `tolerations` | `NoSchedule` 硬，`PreferNoSchedule` 软，`NoExecute` 驱逐运行中的 Pod | Filter、Score、kubelet | 只有 `NoExecute` 持续监视 |
| Node Affinity | `nodeSelector`、`affinity.nodeAffinity` | required（硬）/ preferred（权重 1–100） | Filter、Score | 标签变化也不再检查 |
| Pod Affinity / Anti-Affinity | `affinity.podAffinity`、`podAntiAffinity` | required / preferred | Filter、Score | 不再检查 |
| Topology Spread | `topologySpreadConstraints` | `DoNotSchedule`（默认）/ `ScheduleAnyway` | Filter、Score | 不再检查 |
| 优先级与抢占 | `priorityClassName`、`preemptionPolicy` | 队列顺序、PostFilter 驱逐（PDB 为尽力而为） | 队列、PostFilter | 每个 Pending Pod 到来时 |
| PodDisruptionBudget | `policy/v1 PodDisruptionBudget` | 只限制 eviction API | 驱逐 Pod 时 | 每次驱逐 |
| EvictionRequest | `spec.evictionResponders`、`lifecycle.k8s.io/v1alpha1` | 1.38 Alpha，默认关闭 | 协调驱逐时 | 协调期间 |

表里这么多“不再检查”正是本文的重点。调度器**只在 Pod 创建的那一刻**看到集群状态。节点标签变了、节点加了、故障恢复的节点被 Pod 挤满，调度器都不会动。填补这个空白的是第 6 章的 Descheduler，决定撤离预算的是第 4 章的 PDB。

### 1.3 常用诊断命令

```bash
# 为什么 Pending —— Events 中的 FailedScheduling 直接说明 Filter 失败原因
kubectl describe pod payments-api-7d9c8f6b5-4xk2p | sed -n '/Events/,$p'

# 只看调度失败事件
kubectl get events -A --field-selector reason=FailedScheduling \
  --sort-by=.lastTimestamp | tail -20

# 查看拓扑域与节点标签
kubectl get nodes -L topology.kubernetes.io/zone,topology.kubernetes.io/region,kubernetes.io/hostname

# 现场查看字段默认值
kubectl explain pod.spec.topologySpreadConstraints
```

## 2. Taints、Tolerations 与 Node Affinity — “能放在哪里”

### 2.1 三种 taint effect 与 toleration 匹配规则

**Taint** 是节点贴出的“别来”标记，**Toleration** 是 Pod 声明“我能忍”。Toleration 只表示允许，并不保证调度成功。节点上的写法是 `key=value:Effect`。

```bash
# 给 GPU 节点打 taint —— 没有该 toleration 的 Pod 不会落在这里
kubectl taint nodes gpu-pool-01 dedicated=gpu:NoSchedule

# 去掉同一个 taint（末尾加 '-'）
kubectl taint nodes gpu-pool-01 dedicated=gpu:NoSchedule-
```

| Effect | 新 Pod | 已在运行的 Pod | tolerationSeconds |
|---|---|---|---|
| `NoSchedule` | 没有匹配 toleration 就不调度 | 保持不动 | 无意义 |
| `PreferNoSchedule` | 软性避开 | 保持不动 | 无意义 |
| `NoExecute` | 没有匹配 toleration 就不调度 | 没有则立即驱逐，有则在指定秒数后驱逐 | 仅在此 effect 有效 |

匹配规则照文档原文：键与 effect 相同，`operator: Equal`（默认）时值也相同，`operator: Exists` 时不写值。有两个特例：**键为空时 `operator` 必须是 `Exists`**（匹配所有键值，但 effect 仍须匹配）；**effect 为空时匹配该键的所有 effect**。节点上有多个 taint 时，逐个用 toleration 过滤，剩下的 taint 中只要有一个 `NoSchedule` 就不调度，没有 `NoSchedule` 但有 `PreferNoSchedule` 就尽量避开，有 `NoExecute` 就驱逐已有 Pod。

```yaml
spec:
  tolerations:
    - key: "dedicated"
      operator: "Equal"
      value: "gpu"
      effect: "NoSchedule"
    # 若 taint 带 effect，也可用不带值的 Exists
    # - key: "node.kubernetes.io/not-ready"
    #   operator: "Exists"
    #   effect: "NoExecute"
    #   tolerationSeconds: 600
```

这里有个常被忽略的坑：直接在 Pod 上写 `spec.nodeName` 会**完全绕过调度器**，带着 `NoSchedule` taint 的节点也会被绑定。不过，若该节点有 `NoExecute` taint 而 Pod 没有对应 toleration，kubelet 仍会像对待其他 Pod 一样把它驱逐。

1.35 引入 Alpha 的 `TaintTolerationComparisonOperators` 特性门控开启后，可用 `operator: Gt` 或 `Lt` 比较数值型 taint。例如节点 taint 为 SLA 等级 `950`，Pod 用 `Gt 900` 匹配。两侧都必须是有效的带符号 64 位整数（`0550` 这类前导零不允许），节点 taint 值在注册时不做校验，非数值就永远匹配不上。

### 2.2 内置 taint 与基于 taint 的驱逐

节点控制器会根据节点状态自动打上内置 taint：`node.kubernetes.io/not-ready`（Ready=False）、`unreachable`、`memory-pressure`、`disk-pressure`、`pid-pressure`、`network-unavailable`、`unschedulable`，以及外部云提供商尚未初始化节点时的 `node.cloudprovider.kubernetes.io/uninitialized`。**调度器看的是 taint，不是节点 Condition。** DiskPressure 变为 True 时控制面会打上 `disk-pressure` taint，新 Pod 就不去该节点。反过来，`memory-pressure` 的 toleration 会自动加到所有非 BestEffort 的 Pod 上，所以 Burstable 与 Guaranteed Pod 在内存压力下仍能停留。

**基于 taint 的驱逐**自 1.18 起为 Stable。`not-ready` 和 `unreachable` 默认带 `NoExecute` effect，Kubernetes 会给未显式声明的 Pod 自动补上这两个 taint 的 toleration，**`tolerationSeconds=300`**。这就是节点故障后 Pod 会继续绑定 5 分钟的原因。DaemonSet 的 Pod 对这两个 taint 带的是没有 `tolerationSeconds` 的 `NoExecute` toleration，因此不会被驱逐。1.29 起驱逐逻辑从节点控制器拆到独立的 `taint-eviction-controller`（可用 `--controllers=-taint-eviction-controller` 关闭），控制面还会限制添加 taint 的速率，避免大面积断连时一次性倾泻大量驱逐。

实战中常用的模式是**专用节点**：用 `dedicated=team-a:NoSchedule` taint 挡住其他团队，再给该团队的 Pod 加同名标签与 node affinity。只有 taint 只是被允许，其他 Pod 仍会混进来；只有 affinity 则挡不住别人。隔离边界在网络侧也要收口，见 [Kubernetes NetworkPolicy 与 Cilium 实战设计](/zh/posts/kubernetes-networkpolicy-cilium-ebpf-design/)。

### 2.3 Node Affinity — required、preferred、operator 与权重

Node Affinity 是比 `nodeSelector` 表达力更强的节点标签约束。两种类型正如其名：

- `requiredDuringSchedulingIgnoredDuringExecution` — 没有满足规则的节点，Pod 就起不来。
- `preferredDuringSchedulingIgnoredDuringExecution` — 给满足的节点加**权重（1–100）**分，没有满足的也能落在其他可用节点上。

后面的 `IgnoredDuringExecution` 意思是“调度之后即使节点标签变了也不驱逐”。正是这里出事故：驱逐只由 taint 负责（2.2 节），因标签变化而违反 required affinity 的 Pod 会原样留在节点上。补上这个缺口的是 Descheduler 的 `RemovePodsViolatingNodeAffinity`（第 6 章）。

| 项目 | required | preferred |
|---|---|---|
| 评估阶段 | Filter | Score |
| 没有满足的节点 | Pending | 调度到其他可用节点 |
| 权重 | 无 | 每条规则 1–100，累加 |
| 节点标签变化后 | Pod 保留（忽略） | Pod 保留（忽略） |

运算符有 `In`、`NotIn`、`Exists`、`DoesNotExist`、`Gt`、`Lt`。`NotIn` 与 `DoesNotExist` 可以实现类似节点反亲和的效果。组合规则：

- 同时写 `nodeSelector` 与 `nodeAffinity` 时，**两者都要满足**。
- 多个 `nodeSelectorTerms` 之间是 **OR**（满足其一）。
- 同一 term 内多个 `matchExpressions` 之间是 **AND**（全部满足）。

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

安全上还有一点：若用标签做隔离，要选 kubelet 自己改不了的键。`NodeRestriction` 准入插件禁止 kubelet 创建或修改带 `node-restriction.kubernetes.io/` 前缀的标签。例如用 `example.com.node-restriction.kubernetes.io/pci-dss=true` 标记 PCI 范围节点，只允许通过 node affinity 进入。

使用多个调度器时，可以用各 profile 的 `NodeAffinity` 插件 `addedAffinity`（Beta 1.20）给该 profile 的所有 Pod 追加规则。它用户看不见，所以标签要与 profile 名称明确对应。DaemonSet 不使用自定义 profile。

## 3. 平衡 Pod 放置 — Pod Anti-Affinity 与 Topology Spread Constraints

### 3.1 Pod affinity / anti-affinity 的行为与边界

**Inter-pod affinity** 不是按节点标签，而是按**已经运行的 Pod 的标签**表达“如果 X（节点、机架、可用区等拓扑域）里已有满足 Y 的 Pod，那么这个 Pod 应该在／不应该在那里”。`topologyKey` 决定域，`labelSelector` 与 `namespaces`（默认自己的命名空间）挑选对方 Pod。`namespaceSelector`（1.24 Stable）按命名空间标签选择，空的 `namespaceSelector: {}` 表示**所有命名空间**。`matchLabelKeys`、`mismatchLabelKeys` 自 1.33 起为 Stable，会把新来 Pod 的标签值以 AND 方式并入 `labelSelector`。Deployment 上常见把 `pod-template-hash` 放进去，让滚动更新中**只在新旧同一修订的 Pod 之间**计算亲和。

要记住三条行为：

- **required** 在 Filter 评估，**preferred**（权重 1–100）在 Score 评估。
- 已经在运行的 Pod 的 preferred 规则在调度新 Pod 时**被忽略**。
- required anti-affinity 的 `topologyKey` 会被 `LimitPodHardAntiAffinityTopology` 准入插件限制为 `kubernetes.io/hostname`。

官方文档的警告非常直白：**“Inter-pod affinity 与 anti-affinity 需要大量处理，会显著拖慢大规模集群的调度。不建议在数百节点以上的集群中使用。”** 此外，required anti-affinity 要求**所有节点都一致带有 `topologyKey` 标签**，有节点缺失就会产生意外放置。

```yaml
# 过去常见的“同一应用每个可用区一个”——软性 anti-affinity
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

如果 Pod 对自身声明了亲和，而集群中还没有其他匹配的 Pod，且它满足自身规则，则允许调度——这是为了避免所有 Pod 都对自身声明亲和时死锁。

### 3.2 Topology Spread Constraints — maxSkew 的计算

`spec.topologySpreadConstraints` 是声明式规则：让各域之间的 Pod 数量差保持在 `maxSkew` 以内。anti-affinity 管的是“每个域一个”这类数量上限，topology spread 管的是**比例与均衡**，所以 3 个节点或 30 个节点、2 个副本或 15 个副本都用同一条规则。

| 字段 | 默认值 | 含义与注意 |
|---|---|---|
| `maxSkew` | 必填，≥ 1 | `DoNotSchedule` 下为目标域与全局最小值的最大允许差；`ScheduleAnyway` 下给能降低 skew 的域更高分 |
| `minDomains` | 行为等同 1 | 合规域数量小于此值时全局最小值按 0 计。仅可用于 `DoNotSchedule`；1.30 起 GA（门控自 1.28 默认开启） |
| `topologyKey` | 必填 | 具有相同标签值的节点构成一个域 |
| `whenUnsatisfiable` | `DoNotSchedule` | 违反时不调度，或 `ScheduleAnyway` 先调度再用得分引导 |
| `labelSelector` | 实际上必填 | 统计同一命名空间中匹配的 Pod。空的 `{}` 匹配命名空间内所有 Pod |
| `matchLabelKeys` | 无 | 把新来 Pod 的标签值并入 `labelSelector`。不能脱离 `labelSelector` 单独使用，同一键不能同时出现在两者中 |
| `nodeAffinityPolicy` | `Honor` | 只把满足 Pod 的 `nodeSelector`、`nodeAffinity` 的节点计入 |
| `nodeTaintsPolicy` | `Ignore` | `Honor` 时只计入无 taint 的节点以及 Pod 有对应 toleration 的 tainted 节点 |

这里**最常踩的坑是 `nodeAffinityPolicy` 与 `nodeTaintsPolicy` 的默认值正好相反**。node affinity 默认尊重（`Honor`），node taint 默认忽略（`Ignore`）。于是在用 `NoSchedule` taint 划分节点的集群里（比如 GPU 节点），带 taint 的节点所在的可用区仍被当成合规域，Pod 数记为 0，把工作负载往其他可用区推。只要集群靠 taint 控制暴露，基本都应显式写上 `nodeTaintsPolicy: Honor`。两个字段 1.26 Beta、1.33 GA（`NodeInclusionPolicyInPodTopologySpread`）。

计算方式：全局最小值为合规域中匹配 Pod 数的最小值；合规域数量少于 `minDomains` 时取 0。把 Pod 放到目标域后的数量减去全局最小值就是 skew，必须不大于 `maxSkew`。文档里的例子简化如下：4 节点、2 个可用区（zoneA：node1、node2；zoneB：node3、node4），`foo: bar` 的 Pod 分别在 node1、node2、node3 上（每区 2 和 1），`maxSkew: 1`、`topologyKey: zone`、`DoNotSchedule`，新 Pod 只能落在 zoneB；放进 zoneA 会变成 3 和 1，skew 为 2。

```mermaid
flowchart TB
  A["评估<br/>topologySpreadConstraints"] --> B["收集合规域<br/>带 topologyKey 标签的节点<br/>应用 nodeAffinityPolicy<br/>· nodeTaintsPolicy"]
  B --> C{"合规域数量<br/>少于 minDomains"}
  C -->|"是"| D["全局最小值 = 0"]
  C -->|"否"| E["全局最小值 =<br/>匹配 Pod 数最少的域"]
  D --> F["放置后目标域的数量<br/>− 全局最小值 = skew"]
  E --> F
  F --> G{"skew ≤ maxSkew"}
  G -->|"是"| H["DoNotSchedule 保留候选<br/>ScheduleAnyway 加分"]
  G -->|"否"| I["DoNotSchedule 剔除候选<br/>ScheduleAnyway 只降分"]
```

多条约束之间是 **AND**。同一个 `(topologyKey, whenUnsatisfiable)` 组合只能写一条。例如同时写可用区约束和主机名约束，只剩同时满足“按可用区均匀”和“按节点均匀”的节点。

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

这个例子中的 `matchLabelKeys: [pod-template-hash]` 让滚动更新中的新旧修订分开计数。文档警告**不要把 `matchLabelKeys` 用在可能被直接修改的 Pod 标签上**，因为直接改 Pod 标签时，kube-apiserver 不会更新已经合并好的 `labelSelector`。从 1.34 起这个合并变为显式行为（`MatchLabelKeysInPodTopologySpreadSelectorMerge`，Beta，默认开启），需要旧行为就在 kube-apiserver 关闭该门控。

1.38 还有一个变化。以前 `labelSelector: {}`（空选择器）会被**悄悄忽略**、约束什么也不做；PR #141340（2026-09-01 合并）之后它**匹配命名空间中的全部 Pod**。集群默认约束就是用空 `labelSelector` 写的，所以如果有插件或 Operator 曾用空选择器创建约束，升级到 1.38 后会突然开始统计所有 Pod。

### 3.3 必须知道的隐含规则

- 只有**同一命名空间**的 Pod 才是匹配候选。
- 调度器只考虑带有约束里**所有 `topologyKey`** 的节点；缺少任何一个键的节点会被绕过，其上的 Pod 也不计入 skew。
- 新来 Pod 的标签若与自身约束的 `labelSelector` 不匹配，就成了**幽灵 Pod**：它不统计自己，因此同一域上可以堆积多个而 skew 不变。
- **Pod 被删除时不保证约束仍被满足。** 缩容可能打破均衡，文档建议用 Descheduler 重新调匀。
- 自动伸缩集群中，节点池缩到 0 的域**在出现至少一个节点之前不会被识别为域**。要配合理解拓扑约束的自动伸缩器（Karpenter 一类）。自动伸缩本身见 [Kubernetes 自动伸缩实战设计](/zh/posts/k8s-autoscaling-hpa-keda-karpenter-design/)。
- 存在 tainted 节点上的 Pod 仍被匹配的已知问题（#80921），上面的 `nodeTaintsPolicy: Honor` 可以缓解。

### 3.4 Pod Anti-Affinity 与 Topology Spread Constraints 对比

| 项目 | podAntiAffinity | topologySpreadConstraints |
|---|---|---|
| 提出的问题 | “不要和这个 Pod 在同一个域” | “让域间 Pod 数量差不超过 maxSkew” |
| 控制什么 | 与特定 Pod 或组的距离 | 各域数量的均衡 |
| 强制力 | required（硬）/ preferred（权重） | `DoNotSchedule`（默认）/ `ScheduleAnyway` |
| 空域规则 | 无 | `minDomains`（1.30 GA） |
| 是否考虑节点 affinity 与 taint | 无内置处理 | `nodeAffinityPolicy: Honor`、`nodeTaintsPolicy`（默认 Ignore） |
| 滚动更新隔离 | `matchLabelKeys`（1.33 Stable） | `matchLabelKeys`（1.27 Beta，1.34 合并方式变化） |
| 性能 | 超过数百节点不建议 | 适合大规模 |
| 副本数变化 | 数量规则适应良好 | 比例计算，适应良好 |
| 缩容或节点变化后重平衡 | 不行 | 不行（需要 Descheduler） |
| 典型用途 | 避开数据库、缓存等特定服务；保证每节点一个 | Web API、微服务的可用区与节点分散、成本均衡 |

当下新设计一般把 **topology spread 作为 Web 工作负载的默认选择**，只把“不能和这个服务同节点”这类特定关系留给 anti-affinity（通常是 preferred）。不过像“同一应用的 Pod 绝不能在一个节点上放两个”这种强保证，也可以用 `topologyKey: kubernetes.io/hostname` 的 `DoNotSchedule` spread 表达；只要节点标签一致，spread 在性能和比例适应上更好。

### 3.5 集群默认约束与大规模集群

如果没有配置集群级默认约束，kube-scheduler 会应用自 1.24 起 Stable 的内置默认值：`kubernetes.io/hostname` 上 `maxSkew: 3`，`topology.kubernetes.io/zone` 上 `maxSkew: 5`，都是 `ScheduleAnyway`。它们假定每个节点同时带这两个标签，否则不如自定义；因为 `PodTopologySpread` 插件不会给缺少约束中拓扑键的节点打分。

要修改或关闭默认值，就配置调度器 profile 里的 `PodTopologySpread` 插件。`defaultConstraints` 只作用于**自身没有约束**、且属于 Service、ReplicaSet、StatefulSet 或 ReplicationController 的 Pod；默认约束的 `labelSelector` 必须留空，选择器由控制器计算。关闭内置默认值的方法是把 `defaultingType` 设为 `List` 并给 `defaultConstraints: []`。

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

在大规模集群中，**节点标签必须一致**，否则计算就会出错：落在没有 `zone` 标签的节点上的 Pod 会被排除在计算之外，而那台节点也永远被绕过。另外，`PodTopologySpread` 过滤要为每个候选节点统计各域匹配 Pod 数，Pod 越多代价越大。选择器不要过宽（停在 `app.kubernetes.io/name` 这一层，别加实例级标签），只保留真正需要的约束。

## 4. 撤下瞬间的可用性 — PodDisruptionBudget 与 EvictionRequest API

### 4.1 自愿中断、非自愿中断与 Eviction API

中断分两类。**非自愿中断**（involuntary disruption）是硬件故障、内核崩溃、虚拟机消失、网络分区、节点资源不足导致的驱逐等无法避免的情况。**自愿中断**（voluntary disruption）是节点 drain、升级、自动伸缩器缩节点、修改 Pod 模板触发的滚动更新等人或自动化造成的情况。PDB 只限制**自愿中断**。

PDB 不会阻止删除 Deployment、直接删除 Pod 或滚动更新——文档明确写着“删除 Deployment 或 Pod 会绕过 PodDisruptionBudgets”。滚动更新由工作负载的 `maxUnavailable` 和 `maxSurge` 管。PDB 唯一起作用的地方是 **Eviction API**（`pods/<name>/eviction` 子资源），`kubectl drain` 用它反复重试，直到所有 Pod 被驱逐或超时。非自愿中断挡不住，但会消耗预算。

Eviction API 有三种响应。`200 OK` 表示允许驱逐：Pod 打上 deletionTimestamp，经过 `terminationGracePeriodSeconds` 后终止。`429 Too Many Requests` 表示因为 PDB **现在**不允许，稍后重试即可（客户端限流也会返回 429）。`500 Internal Server Error` 表示**多个 PDB 同时匹配同一个 Pod**，驱逐被拒。没有 PDB 的 Pod 总是返回 200。

一次 `kubectl drain` 的时序如下。

```mermaid
sequenceDiagram
  participant O as 运维 · kubectl drain
  participant A as kube-apiserver
  participant P as PodDisruptionBudget
  participant K as ReplicaSet · StatefulSet
  O->>A: POST pods/db-0/eviction
  A->>P: 检查预算 · disruptionsAllowed
  alt 预算尚有余额
    A-->>O: 200 OK · 写入 deletionTimestamp
    A-->>K: 感知 Pod 终止
    K->>A: 请求创建替代 Pod
  else 预算已用尽
    A-->>O: 429 Too Many Requests
    O->>O: 重试 · 等到超时
  else PDB 重复匹配
    A-->>O: 500 Internal Server Error
  end
```

### 4.2 minAvailable 与 maxUnavailable — 百分比会在哪里出问题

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

| 字段 | 含义 | 适合 | 注意 |
|---|---|---|---|
| `minAvailable` | 驱逐后**必须保留**的数量／比例 | 有法定人数的 Stateful 工作负载（如 5 台保 3） | 副本减少时比例的含义会变 |
| `maxUnavailable` | 驱逐后**可以下线**的数量／比例 | 副本数会变化的 Deployment | 只能用于 API 能推导副本数的工作负载 |

两者**不能同时使用**。百分比的**向上取整**是实战中的坑：7 个 Pod 设 `minAvailable: 50%`，3.5 向上取整为 **4** 个必须保留；而 `maxUnavailable` 用百分比时，向上取整的是**允许被驱逐的数量**，所以 7 个 Pod 的 `maxUnavailable: 30%` 是 2.1 → 3 个，会超过设定比例。更危险的是单副本：`maxUnavailable: 30%` 把 0.3 向上取整为 1，等于允许**可用性 100% 消失**。文档明确写着这一点。副本数少时，整数比百分比更安全。

对没有 `scale` 子资源的自定义控制器或裸 Pod，只能使用**整数 `minAvailable`**：拿不到总副本数，百分比和 `maxUnavailable` 都无从谈起。文档建议副本数会变化的 Deployment 使用 `maxUnavailable`。

### 4.3 堵住排水口的配置 — 以及解决办法

| 配置 | 结果 | 处理 |
|---|---|---|
| `maxUnavailable: 0`、`minAvailable: 100%`（或等于副本数） | 只要还有一个 Pod，drain 就**永远结束不了** | 约定好的维护直接删 PDB，或改用 EvictionRequest |
| 同一 Pod 被两个 PDB 匹配 | eviction API 拒绝驱逐（500） | 选择器不要重叠。只允许迁移期间短暂重叠，不作为长期形态 |
| 默认 `unhealthyPodEvictionPolicy: IfHealthyBudget` 加 CrashLoopBackOff 的 Pod | Running 但未 Ready 的 Pod 在预算已耗尽时无法驱逐，drain 卡住 | 显式设置 `AlwaysAllow` |
| 非自愿故障、直接删除 | PDB 无法阻止 | 用副本冗余与拓扑分散来兜底 |

**`unhealthyPodEvictionPolicy`** 自 1.31 起为 Stable，门控已移除。取值是 `IfHealthyBudget`（默认）与 `AlwaysAllow`。处于 `Pending`、`Succeeded`、`Failed` 的 Pod 无论策略如何都是候选；策略区分的是 **Running 但尚未 Ready 的 Pod**。`IfHealthyBudget` 下，应用已经用尽预算（`currentHealthy < desiredHealthy`）时就不能驱逐这类 Pod，于是卡在 CrashLoopBackOff 的 Pod 会堵住 drain。`AlwaysAllow` 则不受预算限制地驱逐它们，代价是放弃“让运行中却出错的 Pod 原地恢复”的机会。中断文档与 drain 文档都**推荐 `AlwaysAllow`**。是否健康看 Pod 的 `Ready` Condition 是否为 `True`；`kubectl get pdb` 的 `ALLOWED DISRUPTIONS` 不为 0 说明控制器已经统计了 Pod。详细状态在 `kubectl get pdb <name> -o yaml` 的 `currentHealthy`、`desiredHealthy`、`disruptionsAllowed`、`expectedPods`。

对法定人数型工作负载，把法定人数直接写进 `minAvailable` 最好读：5 台 etcd 或 ZooKeeper 需要 3 台存活，就写 `minAvailable: 3`（文档示例为 5 台保 3），或者 `maxUnavailable: 1`。副本数会增减时，`maxUnavailable: 1` 更好维护。有状态工作负载的存储与发布约束见 [Kubernetes 存储、PVC 与 StatefulSet 实战设计](/zh/posts/kubernetes-storage-pvc-statefulset-csi-design/)。

### 4.4 EvictionRequest API — 1.38 的 Alpha

`kubectl drain` 用的 API-initiated eviction 不理解应用，只会直接终止。但数据迁移、检查点、先起替代 Pod 再下掉原 Pod，这些只有应用或 Operator 能做。Kubernetes 1.38 把这种协调做成了 API：**`EvictionRequest` API**（KEP-4563），放在 `EvictionRequestAPI` 门控之后的 Alpha。

- API 组是 **`lifecycle.k8s.io/v1alpha1`**，包含 `EvictionRequest` 和 `Eviction` 两种资源，与 `policy/v1` 里 POST 到子资源的 `Eviction` 不是一回事。
- Pod 上增加 **`.spec.evictionResponders`**（最多 10 个，仅创建时设置，之后不可变）。每个 responder 有名称与优先级，**按优先级从高到低依次**执行。例如数据库 Operator 用 15000，ReplicaSet 控制器这类低层控制器用 10000，默认 responder `imperative-eviction.k8s.io/evictor` 为 **100**。
- requester（如节点维护工具）指定 Pod 名称与 **UID** 创建 `EvictionRequest`（`spec.requester: node-maintenance.example.com/drainer`、`spec.intent: Eviction`），观察 `TargetEvicted`、`Failed` 条件后删除请求；也可以通过修改 `.spec.intent` 或删除请求撤回。
- `evictionrequest-controller` 校验请求，为每个 Pod 创建或复用至多一个 `Eviction`，并把参与者名称作为标签（`名称: requester|responder|requester-responder`）贴到 Eviction 上便于查找。活跃 responder 定期刷新 `heartbeatTime`；**20 分钟没有更新即判为 `Interrupted`**，交给下一优先级。
- 若自定义 responder 没有终止 Pod，默认 responder 回退到 API-initiated eviction，并**遵守 PodDisruptionBudget**。归属于 PodGroup（`.spec.schedulingGroup`）的 Pod 不能使用 `.spec.evictionResponders`。

```yaml
# 在 Pod 上注册 Operator 作为 responder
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
# requester 通过 EvictionRequest 请求驱逐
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

一个重要限制：**1.38 的 `kubectl drain` 仍然使用既有的 API-initiated eviction，不遵循 EvictionRequest 的 responder。** 文档原文是 `kubectl drain uses API-initiated eviction and does not respect the responders of the EvictionRequest API`。如果没有自己创建 EvictionRequest 的工具（维护平台、改造的 descheduler、Operator），且 Pod 也没注册 responder，就只是回退 responder 看着 PDB 驱逐。它面向 PDB 表达不了的场景，例如单副本应用的无停机迁移，所以现阶段适合读设计方向、决定引入时机。

| 方式 | 谁触发 | Pod 级自定义处理 | PDB | 成熟度 |
|---|---|---|---|---|
| API-initiated eviction（`kubectl drain`、descheduler） | 工具与运维 | 无（直接终止） | 遵守 | 长期标准 |
| PodDisruptionBudget | 不触发任何动作 | 无 | 规则本身 | 1.21 Stable |
| EvictionRequest API | requester（工具） | responder 链，20 分钟心跳 | 回退 responder 遵守 | 1.38 Alpha，默认关闭 |

## 5. 优先级与抢占 — PriorityClass、preemptionPolicy 与 1.38 的 Workload-Aware Scheduling

### 5.1 PriorityClass 的取值范围与保留类

`PriorityClass` 是不属于命名空间的对象，把名称映射到一个 32 位整数 `value`，值越大越优先。范围是 **`-2147483648` 到 `1000000000`**，名称必须是 DNS 子域名，不能以 `system-` 开头。

| 类 | 值 | 用途 |
|---|---|---|
| `system-cluster-critical` | `2000000000` | 集群级关键插件 |
| `system-node-critical` | `2000001000` | 节点级关键组件 |
| 用户类 | `-2147483648` ～ `1000000000` | 工作负载优先级 |

`globalDefault: true` 的类**只能有一个**；没有时，未设置 `priorityClassName` 的 Pod 优先级为 0。后来添加 `globalDefault` 不会改变已有 Pod 的优先级。`priorityClassName` 不存在时，准入阶段会拒绝该 Pod。存在不可信用户的集群要用 `ResourceQuota` 限制高优先级——文档就是这么警告的，否则恶意用户可以创建最高优先级的 Pod。删掉类后已有 Pod 保留，但无法再创建新的。

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: platform-critical
value: 1000000
globalDefault: false
description: "平台通用插件（Ingress 控制器、指标采集器）使用"
---
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: batch-nonpreempting
value: 500000
preemptionPolicy: Never
globalDefault: false
description: "在队列中靠前但不驱逐其他 Pod 的批处理与 ML 作业使用"
```

### 5.2 抢占如何发生，在哪里失败

高优先级 Pod P 找不到可用节点时，PostFilter 的抢占逻辑会问“在某节点移除若干低优先级 Pod 后 P 能否放下”。找到就把低优先级 Pod 驱逐，并把该节点写进 P 的 `status.nominatedNodeName`。被驱逐的 Pod 有**优雅终止期（默认 30 秒）**，期间调度器继续调度其他 Pod。因此抢占与实际放置之间存在时间差：期间来了更高优先级的 Pod，节点会被它拿走，P 的 `nominatedNodeName` 会被清空。

记住四条边界即可：

- **PDB 只是尽力而为。** 调度器优先选不违反 PDB 的受害者，若没有，仍会违反 PDB 去抢占。
- **与低优先级 Pod 的 inter-pod affinity 会阻止在该节点抢占**，因为移走受害者也会破坏 P 自己的亲和。文档建议只对同等或更高优先级的 Pod 使用 inter-pod affinity。
- **不做跨节点抢占。** 若 P 只有移走其他节点的 Pod 才能放下（例如可用区级 anti-affinity），那台节点不会被当作抢占候选。
- **QoS 不参与抢占。** 优先级与 QoS 正交；只有 kubelet 的节点压力驱逐会结合优先级与用量相对 requests 的关系挑选受害者，而且不会驱逐用量未超过 requests 的 Pod。

**非抢占 PriorityClass**（`preemptionPolicy: Never`，1.24 Stable）在队列里排在低优先级 Pod 前面尝试调度，但不驱逐别人。容量自然释放时它才进入，等待期间同样会退避，也可能被更高优先级的 Pod 抢占。它适合表达数据科学、批处理作业“先来但不打断别人”的需求。

关于 requests、Probe 与正常关闭顺序，见 [Kubernetes Probe 与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/) 和 [Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)。

### 5.3 1.38 的变化 — WAS 核心 Beta 与抢占代价

AI/ML 训练这类需要多个 Pod **一起**启动并彼此靠近的工作负载越来越多，Kubernetes 也一直在给调度器加入工作负载级的概念。Workload-Aware Scheduling（WAS）自 1.35 起分步进入，1.38 里**整个核心转为 Beta**，但全部是**可选启用**，相关特性门控默认关闭。

| 领域 | KEP | 1.38 状态 | 门控 |
|---|---|---|---|
| Gang scheduling、Workload 与 PodGroup API | KEP-4671 | 保持 Beta | `GenericWorkload` |
| Workload-aware preemption | KEP-5710 | 保持 Beta | `GenericWorkload` |
| Topology-aware scheduling | KEP-5732 | Alpha → **Beta** | `TopologyAwareWorkloadScheduling` |
| CompositePodGroup API | KEP-6012 | Alpha → **Beta**（`v1beta1`） | `CompositePodGroup` |
| 控制器集成 API | KEP-6089 | Alpha → **Beta**（`scheduling.k8s.io/v1`） | 无独立门控 |
| Job 控制器集成 | KEP-5547 | Alpha → **Beta**（`spec.scheduling`） | `WorkloadWithJob` |
| Deployment 控制器集成 | KEP-6276 | **新增 Alpha** | `WorkloadWithDeployment` |

GA 推迟到 v1.39。本次发布重点不在新概念，而在**可靠性**：`kube-apiserver` 与 `kube-scheduler` 在工作负载各层强制同样的一致性规则，调度失败上报到用户最先查看的对象上，**抢占会挑更便宜的受害者**。以前把所有未来受害者移除的模拟让每个节点看起来都一样空，PodGroup 会散落到有昂贵受害者的节点上；现在 `DefaultPreemption` 按抢占代价给节点排序：PDB 违例更少优先、受害者优先级更低优先、同一优先级下数量更少优先，类型上单个 Pod 先于 `all` 模式的 PodGroup，PodGroup 先于 CompositePodGroup，小组合先于大组合。为此 `DefaultPreemption` 实现了 `Reserve` 扩展点来记录被“判死”的受害者。

拓扑感知调度（TAS）新增 `percentageOfPlacementsToScore`。若有 500 个候选放置，取值 30 时找到 150 个可行放置就停止搜索并在其中打分。未设置或为 0 时按问题规模自适应：生成的放置包含的节点很少时从 100% 开始，节点到 5,000 个时线性降到 10%，下限 5%，并且总会尝试找到至少一个可行放置。

1.38 还有与调度相关的其他变化：**原地 Pod 扩容的抢占**（`InPlacePodVerticalScalingSchedulerPreemption`）从 Alpha（1.37）升为 **Beta（默认开启）**，因节点容量不足被标为 `Deferred` 的原地扩缩请求可以让调度器抢占低优先级 Pod；按节点关闭可用 `spec.podPreemptionPolicy.disableResizePreemption`（最多 20 个标签键）。**`DRAPreemption`** 新进 Alpha，**`DRAPartitionableDevices`** 转为 Stable（门控锁定），**`PodLevelResources`** 也转为 Stable。

这些现在还用不到普通 Web 服务上。但如果你在设计 ML 平台或批处理系统，与其因为“没有 gang scheduling”就叠一套第三方调度器，不如先看清 1.38 的 WAS Beta 和 1.39 的 GA 计划。

## 6. 把摆好的位置重新调匀 — Descheduler v0.37.0

### 6.1 为什么只有调度器不够

kube-scheduler **只在 Pod 创建的那一刻**选择节点，所以以下场景里分布会走样：

- 加了节点，已有 Pod 不动，新节点空着。
- 自动伸缩器缩了又扩，拓扑域比例被打破。
- 节点故障期间其他节点产生重复 Pod，故障节点恢复后仍留着。
- 节点标签变化，required node affinity 或 anti-affinity 不再成立。
- 长时间运行的 Pod 停在旧修订上。

Descheduler 通过 **eviction 子资源驱逐**这些 Pod，让默认调度器重新放置；它自己不负责调度。基准版本 **v0.37.0**（2026-10-04，Helm chart 0.37.0），前一个 v0.36.0 发布于 2026-05-20。兼容表里 v0.37 针对 Kubernetes v1.37 测试，一般原则是最新三个次版本。策略 API 是 **`descheduler/v1alpha2`**，`profiles` 下分 `deschedule` 与 `balance` 两类插件：`deschedule` 逐个检查 Pod，`balance` 看整组 Pod，只驱逐恢复均衡所需的最少数量。

```mermaid
flowchart TB
  A["CronJob · --leader-elect<br/>保证同时只跑一个"] --> B["DeschedulerPolicy<br/>deschedule · balance 插件"]
  B --> C["DefaultEvictor 过滤<br/>nodeFit · podProtections<br/>priorityThreshold"]
  C --> D["插件挑选候选<br/>LowNodeUtilization<br/>TopologySpread · Duplicates"]
  D --> E{"别处放得下吗<br/>nodeFit<br/>topologyBalanceNodeFit"}
  E -->|"否"| F["跳过驱逐"]
  E -->|"是"| G["调用 eviction 子资源<br/>遵守 PDB · 429 则跳过"]
  G --> H["kube-scheduler<br/>重新放置到新节点"]
```

### 6.2 插件地图

| 插件 | 分类 | 做什么 | 关键参数 |
|---|---|---|---|
| `LowNodeUtilization` | balance | 把 Pod 从过载节点迁到有余量的节点 | `thresholds`、`targetThresholds`、`useDeviationThresholds`、`numberOfNodes`、`evictionLimits.node`、`metricsUtilization` |
| `HighNodeUtilization` | balance | 驱逐低使用率节点上的 Pod 以压缩到更少节点（配合 MostAllocated 打分） | `thresholds` |
| `RemoveDuplicates` | balance | 同一控制器（RS、RC、STS、Job）在一个节点上超过一个 Pod 就驱逐 | `excludeOwnerKinds` |
| `RemovePodsViolatingTopologySpreadConstraint` | balance | 从超过 `maxSkew` 的域驱逐最少 Pod | `constraints`、`topologyBalanceNodeFit` |
| `RemovePodsViolatingInterPodAntiAffinity` | deschedule | 驱逐违反 anti-affinity 的 Pod | `namespaces`、`labelSelector` |
| `RemovePodsViolatingNodeAffinity` | deschedule | 驱逐因标签变化违反 node affinity 的 Pod | `nodeAffinityType` |
| `RemovePodsViolatingNodeTaints` | deschedule | 驱逐 toleration 不匹配的 `NoSchedule` taint 违例 | `excludedTaints`、`includedTaints`、`includePreferNoSchedule` |
| `RemovePodsHavingTooManyRestarts` | deschedule | 重启过多的 Pod 挪到其他节点 | `podRestartThreshold`、`includingInitContainers`、`states` |
| `PodLifeTime` | deschedule | 驱逐过旧或处于特定状态、条件的 Pod | `maxPodLifeTimeSeconds`、`states`、`conditions`、`ownerKinds`、`exitCodes` |
| `RemoveFailedPods` | deschedule | 按原因与退出码驱逐失败 Pod | `reasons`、`exitCodes`、`minPodLifetimeSeconds`、`excludeOwnerKinds` |

`LowNodeUtilization` 默认按 **requests** 计算，与 kube-scheduler 同一口径，结果可预期。`thresholds` 是“低于此比例算低使用”，`targetThresholds` 是“高于此比例算过载”，两者之间视为正常不处理。`thresholds` 与 `targetThresholds` 必须写**相同的资源类型**（`cpu`、`memory`、`pods`、扩展资源），省略的基本资源默认按 100%。`useDeviationThresholds: true` 时以均值偏差为界：低于均值减 `thresholds` 为低使用，高于均值加 `targetThresholds` 为过载。想按真实用量判断，要把 `metricsUtilization.source` 设为 `KubernetesMetrics` 或 `Prometheus`，并配置顶层 `metricsProviders`（Prometheus 查询须返回每节点 0–1 的实数向量）；这种模式下每个周期每个过载节点最多驱逐一个 Pod。

`RemovePodsViolatingTopologySpreadConstraint` **不支持 `minDomains`**。不写 `constraints` 时只看 `DoNotSchedule` 约束。`topologyBalanceNodeFit` 默认 `true`，在平衡阶段用与 `nodeFit` 相同的过滤检查 Pod 能否真的落到别处。该插件的 `labelSelector` 不用于平衡计算，**只用于判断是否可以驱逐**。

`RemovePodsViolatingNodeTaints` 名字虽如此，处理的是 `NoSchedule` taint 违例；用 `includedTaints`／`excludedTaints`（键或 `key=value`）缩小范围，`includePreferNoSchedule` 开启后也会看软 taint。

### 6.3 DefaultEvictor — 安全网与 v0.37 的 podProtections

每个插件之前都有 `DefaultEvictor` 作为 filter 与 preEvictionFilter。它的安全默认值在 v0.37 改用结构化的 **`podProtections`**，旧布尔标志已弃用。

| 设置 | 默认值 | 含义 |
|---|---|---|
| `nodeFit` | `false` | **应当开启。** 只有 Pod 能放到其他节点时才驱逐 |
| `minReplicas` | `0` | 所有者副本数低于此值不驱逐 |
| `minPodAge` | `0` | 创建时间在此之内的 Pod 不碰 |
| `priorityThreshold` | 无 | 只驱逐低于此优先级的 Pod |
| `labelSelector`、`namespaceLabelSelector` | 无 | 限定 Pod 与命名空间 |
| `noEvictionPolicy` | `Preferred` | 是否尊重 `descheduler.alpha.kubernetes.io/prefer-no-eviction` 注解（`Mandatory` 时排除） |
| `podProtections.defaultDisabled` | 空 | 关闭默认保护：`PodsWithLocalStorage`、`DaemonSetPods`、`SystemCriticalPods`、`FailedBarePods` |
| `podProtections.extraEnabled` | 空 | 追加保护：`PodsWithPVC`、`PodsWithoutPDB`、`PodsWithResourceClaims` |

还有顶层设置：`maxNoOfPodsToEvictPerNode`、`maxNoOfPodsToEvictPerNamespace`、`maxNoOfPodsToEvictTotal` 限制单个周期的上限；`gracePeriodSeconds`（0 为立即删除，未设置用 Pod 默认优雅期）；`metricsProviders`。`maxNoOfPodsToEvictTotal` 很适合初期作为安全阀。v0.37 Helm chart 增加了可选创建 PDB、`schedulerName`、`runtimeClassName`、`hostUsers` 与 `revisionHistoryLimit`；本版本还移除了 ClusterRole 中不必要的 `pods delete` 权限（#1888），修复后台驱逐指标缺失（#1880），并更新了 Go `x/crypto`（CVE-2026-56855）、gRPC 与 cel-go 的安全补丁。

驱逐规则要记住：**system-critical Pod**（`system-cluster-critical`、`system-node-critical`）、DaemonSet Pod、使用本地存储的 Pod、已有 `DeletionTimestamp` 的 Pod 默认不驱逐。无控制器的独立 Pod（含静态 Pod、镜像 Pod）不会重建，因此不驱逐。带 `descheduler.alpha.kubernetes.io/evict` 注解的 Pod 能通过 Descheduler 内部保护检查成为候选，但 **eviction 子资源的 PDB 保护仍然生效**。想知道为什么某个 Pod 没被驱逐，用 `--v=4` 以上运行看日志。

### 6.4 生产示例 — CronJob 与策略

Descheduler 通常以跑完即退出的 **CronJob** 运行，或以带选主的 **Deployment** 运行（`--leader-elect`，Helm `leaderElection.enabled=true`）。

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

这份策略用 `priorityThreshold: 10000` 排除高优先级与系统 Pod，用 `minPodAge: 5m` 保护刚创建的 Pod，用 `PodsWithoutPDB` 保护没有 PDB 的 Pod。`LowNodeUtilization` 把 CPU／内存低于 20% 的视为低使用、高于 70% 的视为过载，每节点最多驱逐两个；另外两个 balance 插件整理 `DoNotSchedule` 约束与重复 Pod。初期只开 `deschedule` 并加上限（例如 `maxNoOfPodsToEvictTotal: 5`），观察 `--v=4` 日志与 `pods_evicted_total`、`loop_duration_seconds`、`strategy_duration_seconds`（默认 `https://localhost:10258/metrics`），再逐个增加 balance 插件比较稳妥。

用 Helm 安装时，Descheduler 自身的 Pod 也要稳定。`nodeFit: true` 可能把它自己当成候选，所以用标签选择器或 PDB 将其命名空间或 Pod 排除，部署规则仍按上面的 PDB、node affinity 来处理。未开启 HA 模式却跑多个副本，可能对同一 Pod 同时驱逐，因此务必启用 `--leader-elect`。

## 7. 工作负载组合表、按症状的排障手册、12 项检查清单

### 7.1 按工作负载的推荐组合

| 工作负载 | 放置控制 | 可用性控制 | 优先级 | Descheduler |
|---|---|---|---|---|
| 无状态 Web API | zone 与 hostname 的 topology spread（`DoNotSchedule`/`ScheduleAnyway`），`nodeTaintsPolicy: Honor` | `maxUnavailable: 1` PDB 加 `AlwaysAllow`、Readiness Probe、`maxSurge`/`maxUnavailable` | 默认（0）或较低用户类 | 温和的 `LowNodeUtilization`、`RemovePodsViolatingTopologySpreadConstraint` |
| 法定人数型 Stateful（etcd、ZooKeeper、Patroni） | zone anti-affinity 或 zone spread、PVC 节点约束（PV 的 zone affinity） | `minAvailable: 法定人数`（或 `maxUnavailable: 1`）、`AlwaysAllow` | 较高的用户类 | `RemovePodsViolatingTopologySpreadConstraint`，`PodLifeTime` 慎用 |
| 单副本数据库或 Operator | 专用节点 taint 加 affinity、本地存储约束 | `maxUnavailable: 0` PDB（维护时手工删除）或 1.38 EvictionRequest responder | 高 | 用标签排除 |
| 批处理与 ML 训练 Job | gang scheduling（WAS Beta，可选）、zone 或机架拓扑约束 | 不设 PDB（Job 会建替代 Pod） | `preemptionPolicy: Never` 类 | `PodLifeTime`、`RemoveFailedPods` |
| 系统插件（CoreDNS、CNI、Ingress） | 专用节点 taint 加 affinity、hostname spread | `maxUnavailable: 1` PDB、`system-cluster-critical` | 保留类 | 用 `priorityThreshold` 排除 |

### 7.2 按症状的排障手册

| 症状 | 先看什么 | 常见原因 | 处理 |
|---|---|---|---|
| Pod `Pending`，`FailedScheduling: 0/12 nodes are available` | `kubectl describe pod` 事件中的 Filter 原因 | 未容忍 taint、required node affinity 不符、requests 不足、`DoNotSchedule` spread 违例 | 复查 toleration、nodeAffinity、spread，检查 `minDomains` 与 `nodeTaintsPolicy` |
| `drain` 长时间卡住 | `kubectl get pdb -A`、`kubectl get pods -o wide` | `maxUnavailable: 0`、未设 `AlwaysAllow` 导致 CrashLoopBackOff 的 Pod 卡住预算、PDB 重叠（500） | 调整 PDB，设置 `AlwaysAllow`，清理重叠选择器 |
| eviction API 返回 `429` | PDB 的 `disruptionsAllowed` | 预算用尽（正常），替代 Pod 尚未 Ready | 检查替代 Pod，最后手段是直接删除 Pod（与所有者协商） |
| 一个节点空闲，另一个过载 | `kubectl top nodes`、`kubectl get pods -o wide` | 调度器只看创建时刻，自动伸缩或故障恢复后不重平衡 | Descheduler `LowNodeUtilization` 加 `nodeFit: true` |
| 滚动更新期间 skew 走样 | Descheduler `--v=4` 日志、Pod 标签 | 没有 `matchLabelKeys` 导致修订混算，直接改了 Pod 标签 | 加 `matchLabelKeys: [pod-template-hash]`，不要直接改 Pod 标签 |
| 一个节点上同一应用有两个 Pod | anti-affinity 与 spread 设置 | 缺少 topologyKey 标签、`ScheduleAnyway`、幽灵 Pod | 统一标签，改为 `DoNotSchedule`，确认选择器匹配 Pod 自身 |
| Pod 不离开原节点 | 节点标签与 taint 变更记录 | `IgnoredDuringExecution` 语义 | `RemovePodsViolatingNodeAffinity`、`RemovePodsViolatingNodeTaints` |
| 升级到 1.38 后分布变了 | 集群默认约束与空选择器用法 | `labelSelector: {}` 现在匹配命名空间全部 Pod（PR #141340） | 排查空选择器约束，改为显式选择器 |

### 7.3 12 项生产检查清单

- [ ] 给每个工作负载写一句**放置意图** — “在三个可用区间均匀、每节点一个、避开 GPU 节点”。只保留能翻译这句话的约束。
- [ ] 若用 taint 划分节点池，在 topology spread 上显式写 `nodeTaintsPolicy: Honor`（默认 `Ignore`）；同时告诉团队 node affinity 默认是 `Honor`，两者并不对称。
- [ ] 写完 spread 约束，确认 **Pod 自己的标签与 `labelSelector` 匹配**（避免幽灵 Pod）。`matchLabelKeys` 只用于 `pod-template-hash` 这类不可变标签，绝不直接修改 Pod 标签。
- [ ] 算一遍 `maxSkew` 与 `minDomains`：理解合规域少于 `minDomains` 时全局最小值为 0，并决定保留还是修改内置默认（hostname 3、zone 5、`ScheduleAnyway`）。
- [ ] 区分用 `DoNotSchedule` 强制的约束和用 `ScheduleAnyway` 引导的约束。同一个 `(topologyKey, whenUnsatisfiable)` 只能有一条。
- [ ] 检查节点标签一致性与保护。隔离用标签放到 `node-restriction.kubernetes.io/` 下，让 `NodeRestriction` 阻止 kubelet 修改。
- [ ] 每个多副本工作负载都有 **PDB**，选择器与工作负载完全一致且不重叠。优先用整数而非百分比，单副本绝不用 `maxUnavailable: 30%`。
- [ ] 每个 PDB 显式设置 `unhealthyPodEvictionPolicy: AlwaysAllow`（1.31 Stable）。把 `maxUnavailable: 0` 或 `minAvailable: 100%` 的 PDB 在维护时怎么处理（删除规则、EvictionRequest）写进文档。
- [ ] PriorityClass 只定义少数几个，慎用 `globalDefault`。记住用户取值范围与两个保留类；有不可信用户时用 `ResourceQuota` 限制高优先级；批处理与 ML 作业考虑 `preemptionPolicy: Never`。
- [ ] 向团队说明非抢占 Pod 与 PDB 的关系：抢占只尽力而为地遵守 PDB，不跨节点抢占，与低优先级 Pod 的 inter-pod affinity 会阻止抢占。
- [ ] 引入 Descheduler 时从 CronJob、`nodeFit: true`、`maxNoOfPodsToEvictTotal` 上限、`priorityThreshold`、`PodsWithoutPDB` 保护开始，观察 `--v=4` 日志与 `pods_evicted_total`、`loop_duration_seconds`，再逐项加插件。用 Deployment 时启用 `--leader-elect`。
- [ ] 升级到 1.38 前后，排查使用空 `labelSelector: {}` 的约束，检查 `EvictionRequestAPI` 与 WAS 门控（默认关闭），并记住 `kubectl drain` 还不遵循 responder。

---

放置设计说到底，是把“Pod 应该在哪里”分三层写清楚。**可以去哪里**由 taint 与 node affinity 决定，**放得多均匀**由 topology spread 与 anti-affinity 决定，**离开时守住什么**由 PDB 与 eviction 策略决定。调度器只在创建时应用这些规则，所以在节点增减与故障恢复中重新找回均衡是 Descheduler 的工作；而 1.38 的 EvictionRequest 与 WAS Beta，是把“把 Pod 撤下并迁移”和“把多个 Pod 作为一个单位放置”提升为 API 的进行中工作。相关阅读：[分布式调度器实战设计](/zh/posts/distributed-scheduler-design/)、[Kubernetes 自动伸缩实战设计](/zh/posts/k8s-autoscaling-hpa-keda-karpenter-design/)、[Kubernetes Secret 管理实战设计](/zh/posts/kubernetes-secrets-eso-vault-rotation-design/)。
