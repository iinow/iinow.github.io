---
layout: post
title: "Kubernetes Scheduling & HA Placement: Affinity, Topology Spread, PDB, and Descheduler"
summary: "A Kubernetes 1.38 HA pod placement guide: scheduler flow, taints and node affinity, topology spread, PDBs, EvictionRequest, preemption, and Descheduler v0.37."
image: /img/og/kubernetes-scheduling-affinity-pdb-descheduler-design-en.png
image_alt: "Kubernetes Scheduling & HA Placement: Affinity, Topology Spread, PDB, and Descheduler"
category: Dev
lang: en
ref: kubernetes-scheduling-affinity-pdb-descheduler-design
permalink: /en/posts/kubernetes-scheduling-affinity-pdb-descheduler-design/
---

<dl class="facts">
  <div><dt>Kubernetes</dt><dd class="long">v1.38</dd></div>
  <div><dt>Descheduler</dt><dd class="long">v0.37.0</dd></div>
  <div><dt>PDB API</dt><dd class="long">policy/v1</dd></div>
  <div><dt>Checklist</dt><dd class="long">12<small>items</small></dd></div>
</dl>

Which node a Pod lands on looks like a single decision made by the scheduler, but once failover, node maintenance, and autoscaling are in play the work splits in two: **placing a Pod for the first time** (kube-scheduler) and **re-spreading Pods that are already placed** (Descheduler), plus **protecting availability while Pods are taken down** (PodDisruptionBudgets and eviction). Each one is simple on its own, yet the combinations break each other surprisingly often. Anti-affinity pins one Pod per node, then a PDB with `maxUnavailable: 0` clogs the drain path. Topology spread produces a clean balance that collapses the moment a node is added. And in 1.38 the changed handling of `labelSelector: {}` can quietly change what a cluster-default spread constraint means.

This article uses **Kubernetes v1.38** (released 2026-12-16, codename "The Lotus of the Heart", 69 enhancements — 12 Stable, 28 Beta, 29 Alpha) and **Descheduler v0.37.0** (2026-10-04, Helm chart 0.37.0) as its baseline. v1.38 put the `EvictionRequest` API (KEP-4563, `lifecycle.k8s.io/v1alpha1`) into Alpha, graduated the Workload-Aware Scheduling (WAS) core to Beta, and finished Pod-level resources (`PodLevelResources`) as Stable. Checking the official docs and release notes against each other, here are seven parts in the order you meet them in production:

1. How kube-scheduler places a Pod — Filter, Score, Bind, and `percentageOfNodesToScore`
2. Taints, tolerations, and node affinity — "where may this Pod go?"
3. Pod anti-affinity vs topology spread constraints — "how evenly should it be spread?"
4. PodDisruptionBudget and the EvictionRequest API — "how do we keep availability while taking Pods down?"
5. PriorityClass and preemption, plus 1.38's Workload-Aware Scheduling
6. Descheduler v0.37.0 — re-balancing what was already placed
7. Workload recipes, a symptom-driven runbook, and a 12-item checklist

## 1. How kube-scheduler places a Pod

### 1.1 Filter → Score → Bind, and the queue

kube-scheduler watches Pods with an empty `nodeName`, pulls them one at a time, and runs **Filter** (find feasible nodes), **Score**, and **Bind**. Filter is hard: it drops nodes without enough resources, nodes with taints the Pod does not tolerate, and nodes that violate required node affinity, required pod anti-affinity, or a `DoNotSchedule` topology constraint. If no node survives, the Pod stays **Pending** and a `FailedScheduling` event is recorded. At that point the PostFilter stage attempts **preemption**. When several nodes survive, Score adds up soft rules — preferred affinity, resource balance, spreading — and a tie is broken at random.

Pods sort in a single queue by `spec.priority`; without a `PriorityClass` the priority is 0 (chapter 5). Scheduler plugins hook into the extension points `QueueSort → PreFilter → Filter → PostFilter → PreScore → Score → Reserve → Permit → PreBind → Bind → PostBind`, and every constraint in this article is evaluated at a different point in that chain.

```mermaid
flowchart TB
  A["Pod created<br/>spec.nodeName empty"] --> B["Scheduling queue<br/>ordered by priority"]
  B --> C["Filter<br/>Taint · NodeAffinity<br/>ResourceFit · PodAffinity<br/>TopologySpread"]
  C -->|"no feasible node"| D["PostFilter<br/>try default preemption"]
  D -->|"cannot preempt"| E["Pending<br/>FailedScheduling event"]
  D -->|"evict lower-priority Pod"| C
  C -->|"N feasible nodes"| F["Score<br/>weights · spread score"]
  F --> G["Bind<br/>write Pod.spec.nodeName"]
  G --> H["kubelet starts containers"]
```

In large clusters the Score stage itself becomes the bottleneck. `percentageOfNodesToScore` (default 0 = automatic) scales linearly to 50% at 100 nodes and 10% at 5,000 nodes, with a floor of 5%. With fewer than 100 feasible nodes it checks them all anyway. Lowering it by hand helps only when any node really is fine; in a cluster where spread and affinity scores matter it throws the good node away. **Opportunistic Batching**, Beta and on by default since 1.35, reuses Filter and Score results across Pods with similar constraints, rescoring the previously chosen node and flushing the cache when the next Pod no longer fits.

### 1.2 The constraint layers that decide placement

| Layer | Main fields | Strength | Evaluated at | Re-evaluated later? |
|---|---|---|---|---|
| Taint / toleration | node `taints`, Pod `tolerations` | `NoSchedule` hard, `PreferNoSchedule` soft, `NoExecute` evicts running Pods | Filter, Score, kubelet | Only `NoExecute` stays watched |
| Node affinity | `nodeSelector`, `affinity.nodeAffinity` | required (hard) / preferred (weight 1–100) | Filter, Score | No, even if labels change |
| Pod affinity / anti-affinity | `affinity.podAffinity`, `podAntiAffinity` | required / preferred | Filter, Score | No |
| Topology spread | `topologySpreadConstraints` | `DoNotSchedule` (default) / `ScheduleAnyway` | Filter, Score | No |
| Priority & preemption | `priorityClassName`, `preemptionPolicy` | queue order, PostFilter eviction (PDB best effort) | Queue, PostFilter | On every pending Pod |
| PodDisruptionBudget | `policy/v1 PodDisruptionBudget` | limits the eviction API only | When a Pod is evicted | On every eviction |
| EvictionRequest | `spec.evictionResponders`, `lifecycle.k8s.io/v1alpha1` | 1.38 Alpha, off by default | When an eviction is coordinated | While coordination runs |

The many "No" answers are the point of this article. The scheduler sees **the cluster only at the moment a Pod is created**. If node labels change, nodes get added, or Pods pile onto a node that just came back from failure, the scheduler does nothing. Descheduler (chapter 6) fills that gap; PodDisruptionBudget (chapter 4) sets the budget while something goes down.

### 1.3 Commands you will actually run

```bash
# Why is it Pending? The Events FailedScheduling message spells out the Filter failure
kubectl describe pod payments-api-7d9c8f6b5-4xk2p | sed -n '/Events/,$p'

# Collect only scheduling failure events
kubectl get events -A --field-selector reason=FailedScheduling \
  --sort-by=.lastTimestamp | tail -20

# Check topology domains and node labels
kubectl get nodes -L topology.kubernetes.io/zone,topology.kubernetes.io/region,kubernetes.io/hostname

# Read the field defaults from the docs on the spot
kubectl explain pod.spec.topologySpreadConstraints
```

## 2. Taints, Tolerations, and Node Affinity — "Where may this Pod go?"

### 2.1 Three taint effects and the toleration matching rules

A **taint** is a node saying "keep off", and a **toleration** is a Pod saying "I can put up with that". A toleration only permits scheduling; it does not guarantee it. The syntax on a node is `key=value:Effect`.

```bash
# Taint a GPU node — Pods without the toleration will not land here
kubectl taint nodes gpu-pool-01 dedicated=gpu:NoSchedule

# Remove the same taint (trailing dash)
kubectl taint nodes gpu-pool-01 dedicated=gpu:NoSchedule-
```

| Effect | New Pods | Running Pods | tolerationSeconds |
|---|---|---|---|
| `NoSchedule` | Not scheduled without a matching toleration | Left alone | Irrelevant |
| `PreferNoSchedule` | Avoided softly | Left alone | Irrelevant |
| `NoExecute` | Not scheduled without a matching toleration | Evicted immediately without one; evicted after `tolerationSeconds` with one | Honoured only for this effect |

Matching follows the doc to the letter: keys and effects must be equal; `operator: Equal` (the default) also requires equal values; `operator: Exists` takes no value. There are two special cases. **An empty key requires `Exists`** and matches every key and value (the effect still has to match). **An empty effect matches every effect for that key.** With several taints on a node, the tolerations filter them out one by one: any surviving `NoSchedule` blocks scheduling, a surviving `PreferNoSchedule` makes the node avoidable, and a surviving `NoExecute` evicts Pods that are already running.

```yaml
spec:
  tolerations:
    - key: "dedicated"
      operator: "Equal"
      value: "gpu"
      effect: "NoSchedule"
    # If the taint carries the effect, a value-less Exists toleration also works:
    # - key: "node.kubernetes.io/not-ready"
    #   operator: "Exists"
    #   effect: "NoExecute"
    #   tolerationSeconds: 600
```

One trap here: setting `spec.nodeName` directly **bypasses the scheduler entirely**, so the Pod binds to a node even when it carries a `NoSchedule` taint. If that node also has a `NoExecute` taint and the Pod does not tolerate it, kubelet will still evict the Pod just as it does for any other.

With the `TaintTolerationComparisonOperators` gate (Alpha since 1.35) you can compare numeric taint values with `operator: Gt` or `Lt`. For example, a node tainted with SLA level `950` matches a toleration of `Gt 900`. Both values must be valid signed 64-bit integers (leading zeros such as `0550` are rejected), and taint values are not validated when a node registers, so a non-numeric value simply never matches.

### 2.2 Built-in taints and taint-based eviction

The node controller attaches built-in taints automatically: `node.kubernetes.io/not-ready` (Ready=False), `unreachable`, `memory-pressure`, `disk-pressure`, `pid-pressure`, `network-unavailable`, `unschedulable`, and `node.cloudprovider.kubernetes.io/uninitialized` on nodes an external cloud provider has not initialised yet. **The scheduler reads taints, not node conditions.** When DiskPressure becomes true the control plane adds the `disk-pressure` taint and new Pods stay away. Conversely, a `memory-pressure` toleration is added automatically to every non-BestEffort Pod, so Burstable and Guaranteed Pods keep running under memory pressure.

**Taint-based eviction** has been Stable since 1.18. `not-ready` and `unreachable` get the `NoExecute` effect by default, and Kubernetes automatically adds a toleration for both to any Pod whose owner did not set one, with **`tolerationSeconds=300`**. That is why Pods stay bound for five minutes after a node goes down. DaemonSet Pods are created with `NoExecute` tolerations for those two taints with no `tolerationSeconds`, so they are never evicted for them. Since 1.29 the eviction logic lives in a separate `taint-eviction-controller` (disable it with `--controllers=-taint-eviction-controller`), and the control plane rate-limits how fast it adds taints so a mass disconnection does not release a flood of evictions at once.

A common production pattern is **dedicated nodes**: block other teams with a `dedicated=team-a:NoSchedule` taint, then add the matching label and node affinity to the team's Pods. A taint alone only permits, and affinity alone lets other Pods share the node. Isolation boundaries also need closing on the network side, as in [Kubernetes NetworkPolicy and Cilium in practice](/en/posts/kubernetes-networkpolicy-cilium-ebpf-design/).

### 2.3 Node affinity — required, preferred, operators, and weights

Node affinity is label-based node selection with more expressive power than `nodeSelector`. The two types read exactly as their names suggest:

- `requiredDuringSchedulingIgnoredDuringExecution` — no matching node means the Pod stays Pending.
- `preferredDuringSchedulingIgnoredDuringExecution` — adds **weight (1–100)** to matching nodes, but the Pod lands elsewhere if none match.

The `IgnoredDuringExecution` suffix means "do not evict once scheduled, even if labels change later". That is where production accidents come from: eviction is handled by taints only (2.2), so a Pod whose required affinity stops being true simply stays where it is. Descheduler's `RemovePodsViolatingNodeAffinity` closes that gap (chapter 6).

| Aspect | required | preferred |
|---|---|---|
| Stage | Filter | Score |
| No matching node | Pending | Scheduled elsewhere |
| Weight | None | 1–100 per rule, summed |
| Node labels change later | Pod stays (ignored) | Pod stays (ignored) |

The operators are `In`, `NotIn`, `Exists`, `DoesNotExist`, `Gt`, and `Lt`. `NotIn` and `DoesNotExist` give you node anti-affinity without taints. The combination rules:

- `nodeSelector` and `nodeAffinity` both apply — **both** must be satisfied.
- Multiple `nodeSelectorTerms` are **OR**ed.
- Multiple `matchExpressions` inside one term are **AND**ed.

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

One security note: if you use labels for isolation, pick keys the kubelet cannot modify itself. The `NodeRestriction` admission plugin stops kubelet from creating or modifying labels with the `node-restriction.kubernetes.io/` prefix. Mark PCI-scoped nodes with something like `example.com.node-restriction.kubernetes.io/pci-dss=true` and let node affinity be the only way onto them.

With multiple schedulers, the `NodeAffinity` plugin's `addedAffinity` (Beta 1.20) adds rules to every Pod of a profile. Because users never see it, keep the labels clearly correlated with the profile name. DaemonSet does not use custom profiles.

## 3. Balancing Pod placement — Pod Anti-Affinity and Topology Spread Constraints

### 3.1 How pod affinity and anti-affinity behave, and where they stop

**Inter-pod affinity** expresses "this Pod should (or should not) run in X, if X already runs Pods matching Y", where X is a topology domain (`topologyKey`) and Y is a `labelSelector` over Pods, optionally with `namespaces` (defaults to the Pod's own namespace). `namespaceSelector` (Stable 1.24) selects namespaces by label; an empty `namespaceSelector: {}` means **all namespaces**. `matchLabelKeys` and `mismatchLabelKeys` have been Stable since 1.33 and AND the incoming Pod's label values into the selector. The classic pattern puts `pod-template-hash` there so a rolling update computes affinity **only among Pods of the new revision**.

Three rules to remember:

- **required** is evaluated in Filter, **preferred** (weight 1–100) in Score.
- Preferred rules on already-running Pods are **ignored** when scheduling a new Pod.
- The `LimitPodHardAntiAffinityTopology` admission controller restricts the `topologyKey` of required anti-affinity to `kubernetes.io/hostname`.

And the official warning is blunt: **"Inter-pod affinity and anti-affinity require substantial amounts of processing which can slow down scheduling in large clusters significantly. We do not recommend using them in clusters larger than several hundred nodes."** Required anti-affinity also needs **every node to carry the `topologyKey` label consistently**; nodes missing it produce unintended placements.

```yaml
# The old "one Pod per zone" habit, as soft anti-affinity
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

A Pod that expresses affinity to itself is allowed onto a node if no other Pod matches its namespace and selector and it matches its own terms — the first Pod in a self-affine series can always start, so the pattern does not deadlock.

### 3.2 Topology spread constraints — computing maxSkew

`spec.topologySpreadConstraints` is a declarative rule that keeps the difference in Pod counts between domains within `maxSkew`. Where anti-affinity caps how many Pods share a domain ("only one"), topology spread deals in **ratio and balance**, so the same rule works with 3 nodes or 30, 2 replicas or 15.

| Field | Default | Meaning and caveats |
|---|---|---|
| `maxSkew` | Required, ≥ 1 | Under `DoNotSchedule`, the maximum allowed difference between a target domain and the global minimum; under `ScheduleAnyway`, a higher score for domains that reduce skew |
| `minDomains` | Behaves as 1 | If the number of eligible domains is below this, the global minimum counts as 0. Only with `DoNotSchedule`; GA since 1.30 (gate on by default since 1.28) |
| `topologyKey` | Required | Nodes with the same label value form one domain |
| `whenUnsatisfiable` | `DoNotSchedule` | Leave Pending when violated, or `ScheduleAnyway` to schedule and steer by score |
| `labelSelector` | Required in practice | Counts matching Pods in the same namespace. An empty `{}` matches every Pod in the namespace |
| `matchLabelKeys` | None | Merges the incoming Pod's label values into `labelSelector`. Cannot be set without `labelSelector`, and the same key may not appear in both |
| `nodeAffinityPolicy` | `Honor` | Only nodes matching the Pod's `nodeSelector` and `nodeAffinity` count |
| `nodeTaintsPolicy` | `Ignore` | Under `Honor`, only untainted nodes plus tainted nodes the Pod tolerates count |

Here is **the trap that catches people most often: `nodeAffinityPolicy` and `nodeTaintsPolicy` default in opposite directions.** Node affinity is honoured by default; node taints are ignored by default. On a cluster that steers workloads with `NoSchedule` taints (GPU nodes, for example), the tainted node's zone is still counted as an eligible domain, gets a count of zero, and pulls the rest of the workload into other zones. If your cluster uses taints to control exposure, you almost certainly want `nodeTaintsPolicy: Honor`. Both fields went Beta in 1.26 and GA in 1.33 (`NodeInclusionPolicyInPodTopologySpread`).

The arithmetic: the global minimum is the smallest number of matching Pods among eligible domains, or 0 when there are fewer eligible domains than `minDomains`. The skew is the target domain's count after placement minus that global minimum, and it must be at most `maxSkew`. The doc's example, trimmed: 4 nodes in 2 zones (zoneA: node1, node2; zoneB: node3, node4) with `foo: bar` Pods on node1, node2, node3 (2 and 1 per zone), `maxSkew: 1`, `topologyKey: zone`, `DoNotSchedule`. The new Pod can only go to zoneB; placing it in zoneA gives 3 and 1, a skew of 2.

```mermaid
flowchart TB
  A["Evaluate<br/>topologySpreadConstraints"] --> B["Collect eligible domains<br/>nodes carrying topologyKey<br/>apply nodeAffinityPolicy ·<br/>nodeTaintsPolicy"]
  B --> C{"eligible domains<br/>fewer than minDomains"}
  C -->|"yes"| D["global minimum = 0"]
  C -->|"no"| E["global minimum =<br/>lowest matching Pod count"]
  D --> F["count in target domain<br/>after placement<br/>− global minimum = skew"]
  E --> F
  F --> G{"skew ≤ maxSkew"}
  G -->|"yes"| H["DoNotSchedule<br/>keeps candidate<br/>ScheduleAnyway<br/>adds score"]
  G -->|"no"| I["DoNotSchedule<br/>drops candidate<br/>ScheduleAnyway<br/>lowers score"]
```

Multiple constraints are combined with **AND**. Only one constraint is allowed per `(topologyKey, whenUnsatisfiable)` pair. A zone constraint plus a hostname constraint, for example, leaves only nodes that satisfy both "even across zones" and "even across nodes".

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

In this example `matchLabelKeys: [pod-template-hash]` counts the new revision and the old one separately during a rollout. The docs warn **not to use `matchLabelKeys` with labels someone might edit directly on a Pod**, because kube-apiserver does not reflect such an edit into the already-merged `labelSelector`. Since 1.34 that merge is explicit (`MatchLabelKeysInPodTopologySpreadSelectorMerge`, Beta, default on); disable the gate on kube-apiserver to revert to the old behaviour.

There is also a 1.38 change. Previously a topology spread constraint with an **empty `labelSelector: {}` was silently ignored** and did nothing; after PR #141340 (merged 2026-09-01) it **matches every Pod in the namespace**. Cluster default constraints are written with an empty `labelSelector`, so if an add-on or operator was creating constraints with an empty selector, it now starts counting all Pods.

### 3.3 Implicit rules you must know

- Only Pods in **the same namespace** are candidates.
- The scheduler only considers nodes that carry **all** `topologyKey`s in the constraints. Nodes missing any key are bypassed, and Pods there do not affect skew.
- A Pod whose labels do not match its own constraint's `labelSelector` becomes a **ghost Pod**: it does not count itself, so several can stack on one domain without changing the skew.
- **There is no guarantee the constraints stay satisfied when Pods are removed.** Scaling down can unbalance the spread; the docs point to Descheduler.
- In autoscaled clusters, a topology domain whose node pool has scaled to zero **is not recognised until at least one node exists there**. Pair this with an autoscaler that understands topology spread (Karpenter-style). Autoscaling itself is covered in [Kubernetes autoscaling in practice](/en/posts/k8s-autoscaling-hpa-keda-karpenter-design/).
- There is a known issue (#80921) where Pods on tainted nodes are still matched; `nodeTaintsPolicy: Honor` above mitigates it.

### 3.4 Pod anti-affinity vs topology spread constraints

| Aspect | podAntiAffinity | topologySpreadConstraints |
|---|---|---|
| Question it asks | "Do not share a domain with this Pod" | "Keep the count difference between domains within maxSkew" |
| What it controls | Distance from specific Pods or groups | Balance of counts per domain |
| Strength | required (hard) / preferred (weight) | `DoNotSchedule` (default) / `ScheduleAnyway` |
| Empty-domain rules | None | `minDomains` (GA 1.30) |
| Respects node affinity and taints | Nothing built in | `nodeAffinityPolicy: Honor`, `nodeTaintsPolicy` (default Ignore) |
| Rolling update isolation | `matchLabelKeys` (Stable 1.33) | `matchLabelKeys` (Beta 1.27, merge change 1.34) |
| Performance | Discouraged beyond a few hundred nodes | Favours large clusters |
| Replica changes | Count rules adapt well | Ratio-based, adapts well |
| Re-balance after scale-down or node change | No | No (needs Descheduler) |
| Typical use | Stay off databases/caches, one Pod of an app per node | Spread web APIs across zones and nodes, cost balance |

New designs typically make **topology spread the default for web workloads**, leaving anti-affinity (usually preferred) for specific "not on the same node as this service" relationships. Stronger guarantees like "never two Pods of this app on one node" can still be expressed as spread with `topologyKey: kubernetes.io/hostname` and `DoNotSchedule` — given consistent node labels, spread is better on performance and ratio adaptation.

### 3.5 Cluster defaults and large clusters

Without cluster-level defaults configured, kube-scheduler applies the built-in constraints that have been Stable since 1.24: `maxSkew: 3` on `kubernetes.io/hostname` and `maxSkew: 5` on `topology.kubernetes.io/zone`, both `ScheduleAnyway`. Those assume every node carries both labels; otherwise define your own, because the `PodTopologySpread` plugin does not score nodes missing the topology keys in the constraints.

To change or disable the defaults, configure the `PodTopologySpread` plugin in a scheduler profile. Default constraints apply only to Pods that belong to a Service, ReplicaSet, StatefulSet, or ReplicationController **and** declare no constraints of their own; their `labelSelector` must be empty and the controller computes the selector. To remove the built-in defaults, set `defaultingType: List` with `defaultConstraints: []`.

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

In large clusters, **node labels must be consistent** for the arithmetic to make sense: a Pod on a node without the `zone` label drops out of the calculation, and that node is bypassed as a candidate forever. The filter also counts matching Pods per domain for every candidate node, so cost grows with the number of Pods. Keep selectors narrow (stop at `app.kubernetes.io/name`; do not add per-instance labels) and keep only the constraints you need.

## 4. Availability While Pods Go Down — PodDisruptionBudget and the EvictionRequest API

### 4.1 Voluntary and involuntary disruptions, and the Eviction API

Disruptions come in two kinds. **Involuntary** ones cannot be prevented: hardware failure, kernel panic, a lost VM, a network partition, eviction under node resource pressure. **Voluntary** ones are caused by people or automation: draining a node, upgrades, a scale-down by the autoscaler, a rollout from a Pod template change. A PDB limits **voluntary disruptions only**.

A PDB does not stop deleting a Deployment, deleting a Pod, or a rolling update — the docs state plainly that "deleting deployments or pods bypasses PodDisruptionBudgets". Rollouts are governed by the workload's `maxUnavailable` and `maxSurge`. The one place a PDB acts is the **Eviction API** (`pods/<name>/eviction`), which `kubectl drain` uses; drain retries until all Pods are evicted or a timeout is reached. Involuntary disruptions cannot be blocked, yet they do count against the budget.

The Eviction API answers in three ways. `200 OK` allows the eviction: the Pod gets a deletionTimestamp and terminates after `terminationGracePeriodSeconds`. `429 Too Many Requests` means the PDB does not allow it **right now** — retry later (429 can also come from API rate limiting). `500 Internal Server Error` means eviction is refused because **several PDBs match the same Pod**. A Pod with no PDB always gets 200.

One `kubectl drain` looks like this as a sequence.

```mermaid
sequenceDiagram
  participant O as Operator · kubectl drain
  participant A as kube-apiserver
  participant P as PodDisruptionBudget
  participant K as ReplicaSet · StatefulSet
  O->>A: POST pods/db-0/eviction
  A->>P: check budget · disruptionsAllowed
  alt budget remains
    A-->>O: 200 OK · deletionTimestamp set
    A-->>K: Pod termination observed
    K->>A: request replacement Pod
  else budget exhausted
    A-->>O: 429 Too Many Requests
    O->>O: retry · wait until timeout
  else PDB overlap
    A-->>O: 500 Internal Server Error
  end
```

### 4.2 minAvailable and maxUnavailable — which one breaks with percentages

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

| Field | Meaning | Best for | Caveat |
|---|---|---|---|
| `minAvailable` | How many Pods/percent must **remain** after eviction | Stateful workloads with quorum (e.g. 3 of 5) | Percentage semantics shift as replicas shrink |
| `maxUnavailable` | How many Pods/percent may be **down** after eviction | Deployments whose replica count changes | Usable only with a workload whose replicas the API can derive |

The two are **mutually exclusive**. Percentages **round up**, which is the real-world trap. With 7 Pods and `minAvailable: 50%`, 3.5 rounds to **4** that must stay. With `maxUnavailable` as a percentage, Kubernetes rounds up the number that *may be disrupted*, so `maxUnavailable: 30%` on 7 Pods allows 2.1 → 3, more than the percentage suggests. The worse case is a single replica: `maxUnavailable: 30%` rounds 0.3 → 1 and permits **100% unavailability**. The docs spell this out. For low replica counts, integers are safer than percentages.

Custom controllers and bare Pods without a `scale` subresource can use **only an integer `minAvailable`**: without a controller there is no total replica count to take a percentage of. The docs recommend `maxUnavailable` for Deployments whose replica count varies.

### 4.3 Settings that clog the drain path — and the fixes

| Setting | Result | Fix |
|---|---|---|
| `maxUnavailable: 0`, `minAvailable: 100%` (or the replica count) | As long as a Pod exists, the drain **never completes** | Delete the PDB when maintenance is agreed, or use EvictionRequest |
| Two PDBs matching the same Pod | Eviction API refuses eviction (500) | Keep selectors disjoint. Overlap is tolerated only for a short migration window, not as steady state |
| Default `unhealthyPodEvictionPolicy: IfHealthyBudget` with a CrashLoopBackOff Pod | A Running-but-not-Ready Pod cannot be evicted while the budget is already spent, so the drain hangs | Set `AlwaysAllow` explicitly |
| Involuntary failure, direct delete | PDB cannot prevent it | Redundancy and topology spread |

**`unhealthyPodEvictionPolicy`** has been Stable since 1.31 with the gate removed. The values are `IfHealthyBudget` (default) and `AlwaysAllow`. Pods in `Pending`, `Succeeded`, or `Failed` are always candidates regardless of policy; the policy decides about **Running Pods that are not Ready yet**. Under `IfHealthyBudget` they can be evicted only when the application is not already disrupted (`currentHealthy` at least `desiredHealthy`), so a CrashLoopBackOff Pod blocks the drain. `AlwaysAllow` evicts them regardless of budget, at the cost of giving a misbehaving Pod no chance to recover in place. Both the disruptions doc and the drain doc **recommend `AlwaysAllow`**. Healthiness is the Pod's `Ready` condition being `True`; if `ALLOWED DISRUPTIONS` in `kubectl get pdb` is non-zero, the controller has seen the Pods and counted them. Detail lives in `kubectl get pdb <name> -o yaml`: `currentHealthy`, `desiredHealthy`, `disruptionsAllowed`, `expectedPods`.

For quorum workloads, writing the quorum into `minAvailable` is easiest to read: five-member etcd or ZooKeeper needs three alive, i.e. `minAvailable: 3` (the doc's example of 3 of 5) or `maxUnavailable: 1`. When replica counts change, `maxUnavailable: 1` is the more durable choice. Storage and rollout constraints for stateful workloads continue in [Kubernetes storage, PVCs, and StatefulSets](/en/posts/kubernetes-storage-pvc-statefulset-csi-design/).

### 4.4 The EvictionRequest API — new in 1.38 Alpha

API-initiated eviction, which `kubectl drain` uses, is application-agnostic: it just terminates. Only the application or its operator can do things like migrate data, checkpoint work, or start a replacement Pod first. Kubernetes 1.38 added the **`EvictionRequest` API** (KEP-4563) behind the `EvictionRequestAPI` gate in Alpha as a way to coordinate that.

- The API group is **`lifecycle.k8s.io/v1alpha1`** with two kinds, `EvictionRequest` and `Eviction` — not the `policy/v1` Eviction posted to the subresource.
- Pods carry **`.spec.evictionResponders`** (up to 10, set at creation only, immutable afterwards). Each responder has a name and a priority, and they run **highest priority first**. A database operator might use 15000, a low-level controller such as the ReplicaSet controller 10000, and the default `imperative-eviction.k8s.io/evictor` responder **100**.
- A requester (node maintenance tooling, say) creates an `EvictionRequest` naming the Pod and its **UID** (`spec.requester: node-maintenance.example.com/drainer`, `spec.intent: Eviction`), watches the `TargetEvicted` and `Failed` conditions, then deletes the request. Changing `.spec.intent` or deleting the request withdraws the intent.
- The `evictionrequest-controller` validates the request, creates or reuses at most one `Eviction` per Pod, and labels the Eviction with each participant (`<name>: requester|responder|requester-responder`) so each can find it. The active responder refreshes `heartbeatTime`; **20 minutes without a heartbeat marks it `Interrupted`** and hands over to the next priority.
- If no custom responder terminates the Pod, the default responder falls back to API-initiated eviction, which **honours PodDisruptionBudgets**. `.spec.evictionResponders` cannot be used on Pods in a PodGroup (`.spec.schedulingGroup`).

```yaml
# Register an operator as a responder on the Pod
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
# A requester asks for eviction through an EvictionRequest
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

An important caveat: **`kubectl drain` in 1.38 still uses API-initiated eviction and does not respect the responders of the EvictionRequest API.** The docs say so in as many words. Until tooling creates EvictionRequests itself (maintenance platforms, modified deschedulers, operators), and Pods actually register responders, this API is a design direction: the fallback responder simply evicts with PDB checks. It is aimed at cases PDBs cannot express, such as moving a single-replica application without downtime.

| Mechanism | Triggered by | Per-Pod custom handling | PDB | Maturity |
|---|---|---|---|---|
| API-initiated eviction (`kubectl drain`, descheduler) | tools and operators | none (terminate) | Honoured | Long-standing standard |
| PodDisruptionBudget | Does not trigger anything | none | The rule itself | Stable 1.21 |
| EvictionRequest API | a requester (tooling) | responder chain, 20-minute heartbeat | Honoured by the fallback responder | 1.38 Alpha, off by default |

## 5. Priority, Preemption, and 1.38's Workload-Aware Scheduling

### 5.1 PriorityClass ranges and reserved classes

`PriorityClass` is a non-namespaced object mapping a name to a 32-bit integer `value`; higher means more important. The range is **`-2147483648` to `1000000000`**, names must be DNS subdomains, and the `system-` prefix is reserved.

| Class | Value | Purpose |
|---|---|---|
| `system-cluster-critical` | `2000000000` | Cluster-critical add-ons |
| `system-node-critical` | `2000001000` | Node-critical components |
| User classes | `-2147483648` to `1000000000` | Workload priorities |

Only **one** class can set `globalDefault: true`; without one, a Pod with no `priorityClassName` has priority 0. Adding a `globalDefault` does not change existing Pods. A `priorityClassName` that does not exist causes admission to reject the Pod. On clusters with untrusted users, use `ResourceQuota` to limit high priorities — the docs warn that a malicious user could otherwise create Pods at the highest possible priority. Deleting a class leaves existing Pods alone but blocks new ones from using it.

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: platform-critical
value: 1000000
globalDefault: false
description: "Platform add-ons such as ingress controllers and metrics collectors"
---
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: batch-nonpreempting
value: 500000
preemptionPolicy: Never
globalDefault: false
description: "Batch and ML jobs that queue ahead without evicting other Pods"
```

### 5.2 How preemption works, and where it fails

When a high-priority Pod P finds no feasible node, the PostFilter preemption logic asks whether removing lower-priority Pods on some node would make room for P. If so, it evicts them and records the node in P's `status.nominatedNodeName`. Victims get their **graceful termination period (30 seconds by default)**, and the scheduler keeps scheduling other Pods meanwhile. That gap means P is not guaranteed to land on the nominated node: a still-higher-priority Pod can arrive and take it, and P's `nominatedNodeName` is cleared.

Four limits are enough to remember:

- **PDB is best effort.** The scheduler prefers victims that do not violate a PDB, but if none exist it preempts anyway.
- **Inter-pod affinity to lower-priority Pods blocks preemption on that node**, because the victims could not be removed without breaking P's own affinity. The docs' advice is to place inter-pod affinity only towards equal or higher priority Pods.
- **Cross-node preemption does not happen.** If P could only fit after evicting a Pod on another node (zone-wide anti-affinity, for instance), that node is not a preemption candidate.
- **QoS does not enter preemption.** Priority and QoS are orthogonal; kubelet's node-pressure eviction is the place where priority and requests relative to usage decide victims, and it never evicts Pods within their requests.

A **non-preempting PriorityClass** (`preemptionPolicy: Never`, Stable 1.24) is scheduled ahead of lower-priority Pods in the queue but never preempts. It waits, subject to normal backoff, until capacity frees up naturally, and can still be preempted by a higher-priority Pod. It expresses "go first, but do not interrupt anyone" for data-science and batch work.

For requests, probes, and the shutdown sequence that pairs with PDBs, see [Kubernetes probes and resource limits](/en/posts/k8s-probes-and-resources-design/) and [Graceful shutdown in practice](/en/posts/graceful-shutdown-design/).

### 5.3 What changed in 1.38 — WAS core Beta and preemption cost

As AI/ML training and similar workloads need Pods that start **together** and stay **close**, Kubernetes has been adding workload-level concepts to the scheduler. Workload-Aware Scheduling (WAS) has landed incrementally since 1.35, and in 1.38 the **entire core is Beta** — all of it **opt-in**, with the feature gates off by default.

| Area | KEP | 1.38 stage | Gate |
|---|---|---|---|
| Gang scheduling, Workload and PodGroup APIs | KEP-4671 | Stays Beta | `GenericWorkload` |
| Workload-aware preemption | KEP-5710 | Stays Beta | `GenericWorkload` |
| Topology-aware scheduling | KEP-5732 | Alpha → **Beta** | `TopologyAwareWorkloadScheduling` |
| CompositePodGroup API | KEP-6012 | Alpha → **Beta** (`v1beta1`) | `CompositePodGroup` |
| Controller integration APIs | KEP-6089 | Alpha → **Beta** (`scheduling.k8s.io/v1`) | none of its own |
| Job controller integration | KEP-5547 | Alpha → **Beta** (`spec.scheduling`) | `WorkloadWithJob` |
| Deployment controller integration | KEP-6276 | **New Alpha** | `WorkloadWithDeployment` |

GA has slipped to v1.39. This release is less about new concepts than reliability: `kube-apiserver` and `kube-scheduler` now enforce the same consistency rules at every level of a workload, scheduling failures surface on the objects users check first, and **preemption prefers cheaper victims**. Previously the simulated pass in which all future victims are removed made every node look equally empty, scattering a PodGroup onto nodes with expensive victims. Now `DefaultPreemption` ranks candidate nodes by preemption cost: fewer PDB violations first, lower-priority victims first, fewer of them at each priority, and in order individual Pods before PodGroups with `all` disruption mode, PodGroups before CompositePodGroups, smaller groups before larger ones. `DefaultPreemption` implements the `Reserve` extension point to track condemned victims.

Topology-aware scheduling (TAS) gained `percentageOfPlacementsToScore`. With 500 candidate placements and a value of 30, the scheduler stops after finding 150 feasible ones and scores those. When unset or 0 it adapts to the problem size: linearly down from 100% for few nodes to 10% when the generated placements contain 5,000 nodes, with a 5% floor, and it always tries to find at least one feasible placement.

Other scheduling-adjacent changes in 1.38: **preemption for in-place Pod resize** (`InPlacePodVerticalScalingSchedulerPreemption`) goes from Alpha (1.37) to **Beta, on by default**, letting the scheduler preempt lower-priority Pods for a resize left `Deferred` by insufficient node capacity; per-node opt-out is `spec.podPreemptionPolicy.disableResizePreemption` (up to 20 label keys). **`DRAPreemption`** enters Alpha, **`DRAPartitionableDevices`** becomes Stable (gate locked on), and **`PodLevelResources`** becomes Stable.

None of this is for a plain web service today. If you run an ML platform or batch system, though, check 1.38's WAS Beta and the 1.39 GA plan before you layer a third-party scheduler on top purely because "Kubernetes has no gang scheduling".

## 6. Re-balancing What Was Already Placed — Descheduler v0.37.0

### 6.1 Why the scheduler alone is not enough

kube-scheduler picks a node **only when a Pod is created**. Placement drifts in these situations:

- Nodes were added and the existing Pods stayed put, leaving the new node empty.
- The autoscaler shrank and re-grew the cluster, breaking domain ratios.
- A node failure produced duplicate Pods on other nodes, and the failed node came back.
- Node labels changed and a required node affinity or anti-affinity no longer holds.
- Long-running Pods sit on an old revision.

Descheduler **evicts such Pods through the eviction subresource** so the default scheduler places them again. It never schedules by itself. The baseline is **v0.37.0** (2026-10-04, Helm chart 0.37.0); v0.36.0 was 2026-05-20. The compatibility matrix tests v0.37 against Kubernetes v1.37, and the general rule is "tested against the three latest minor versions". The policy API is **`descheduler/v1alpha2`**, with `profiles` and two plugin categories: `deschedule` plugins look at Pods one by one in sequence, and `balance` plugins look at groups and evict the minimum needed to restore the intended spread.

```mermaid
flowchart TB
  A["CronJob · --leader-elect<br/>runs one at a time"] --> B["DeschedulerPolicy<br/>deschedule · balance plugins"]
  B --> C["DefaultEvictor filter<br/>nodeFit · podProtections<br/>priorityThreshold"]
  C --> D["plugin selects candidates<br/>LowNodeUtilization<br/>TopologySpread · Duplicates"]
  D --> E{"is there room elsewhere<br/>nodeFit<br/>topologyBalanceNodeFit"}
  E -->|"no"| F["skip eviction"]
  E -->|"yes"| G["call eviction subresource<br/>PDB respected · 429 skipped"]
  G --> H["kube-scheduler reschedules<br/>on a new node"]
```

### 6.2 Plugin map

| Plugin | Category | What it does | Key parameters |
|---|---|---|---|
| `LowNodeUtilization` | balance | Moves Pods from over-utilized nodes to under-utilized ones | `thresholds`, `targetThresholds`, `useDeviationThresholds`, `numberOfNodes`, `evictionLimits.node`, `metricsUtilization` |
| `HighNodeUtilization` | balance | Evicts from under-utilized nodes to pack onto fewer (with a MostAllocated score) | `thresholds` |
| `RemoveDuplicates` | balance | Evicts when one controller (RS, RC, STS, Job) has two or more Pods on one node | `excludeOwnerKinds` |
| `RemovePodsViolatingTopologySpreadConstraint` | balance | Evicts the minimum Pods from domains exceeding `maxSkew` | `constraints`, `topologyBalanceNodeFit` |
| `RemovePodsViolatingInterPodAntiAffinity` | deschedule | Evicts Pods violating anti-affinity | `namespaces`, `labelSelector` |
| `RemovePodsViolatingNodeAffinity` | deschedule | Evicts Pods whose node affinity broke after label changes | `nodeAffinityType` |
| `RemovePodsViolatingNodeTaints` | deschedule | Evicts Pods violating a `NoSchedule` taint without a toleration | `excludedTaints`, `includedTaints`, `includePreferNoSchedule` |
| `RemovePodsHavingTooManyRestarts` | deschedule | Moves Pods with many restarts to another node | `podRestartThreshold`, `includingInitContainers`, `states` |
| `PodLifeTime` | deschedule | Evicts old Pods or Pods in given states and conditions | `maxPodLifeTimeSeconds`, `states`, `conditions`, `ownerKinds`, `exitCodes` |
| `RemoveFailedPods` | deschedule | Evicts failed Pods by reason and exit code | `reasons`, `exitCodes`, `minPodLifetimeSeconds`, `excludeOwnerKinds` |

`LowNodeUtilization` uses **requests** by default, the same basis as kube-scheduler, so behaviour is predictable. `thresholds` means "under this ratio = under-utilized" and `targetThresholds` means "over this ratio = over-utilized"; anything in between is left alone. `thresholds` and `targetThresholds` must list **the same resource types** (`cpu`, `memory`, `pods`, extended resources), and any omitted basic resource defaults to 100%. With `useDeviationThresholds: true`, thresholds become deviations from the mean: below mean − `thresholds` is under-utilized, above mean + `targetThresholds` is over-utilized. To use real usage instead of requests, set `metricsUtilization.source` to `KubernetesMetrics` or `Prometheus` and configure top-level `metricsProviders` (the Prometheus query must return a 0–1 vector per node). In that mode, at most one Pod is evicted from each over-utilized node per cycle.

`RemovePodsViolatingTopologySpreadConstraint` does **not** support `minDomains`. Without `constraints` it only looks at `DoNotSchedule` constraints. `topologyBalanceNodeFit` defaults to `true` and applies the node-fit filter during balancing. Its `labelSelector` applies **only when deciding whether a Pod may be evicted**, not when computing balance.

`RemovePodsViolatingNodeTaints` handles `NoSchedule` taint violations, despite the name; narrow it with `includedTaints`/`excludedTaints` (key or `key=value`) and include soft taints with `includePreferNoSchedule`.

### 6.3 DefaultEvictor — safety nets and v0.37's podProtections

`DefaultEvictor` sits in front of every plugin as the filter and pre-eviction filter. Its safety defaults have switched to a structured **`podProtections`** setting in v0.37; the old boolean flags are deprecated.

| Setting | Default | Meaning |
|---|---|---|
| `nodeFit` | `false` | **Turn it on.** Evict only if the Pod fits some other node |
| `minReplicas` | `0` | Do not evict if the owner's replicas are below this |
| `minPodAge` | `0` | Leave Pods younger than this alone |
| `priorityThreshold` | none | Only evict Pods below this priority |
| `labelSelector`, `namespaceLabelSelector` | none | Restrict Pods and namespaces |
| `noEvictionPolicy` | `Preferred` | Honour `descheduler.alpha.kubernetes.io/prefer-no-eviction` (`Mandatory` excludes them) |
| `podProtections.defaultDisabled` | empty | Disable default protections: `PodsWithLocalStorage`, `DaemonSetPods`, `SystemCriticalPods`, `FailedBarePods` |
| `podProtections.extraEnabled` | empty | Add protections: `PodsWithPVC`, `PodsWithoutPDB`, `PodsWithResourceClaims` |

Top-level settings also exist: `maxNoOfPodsToEvictPerNode`, `maxNoOfPodsToEvictPerNamespace`, `maxNoOfPodsToEvictTotal` cap one cycle; `gracePeriodSeconds` (0 deletes immediately, unset uses the Pod's default); `metricsProviders`. `maxNoOfPodsToEvictTotal` is a good initial lock. The v0.37 Helm chart adds opt-in PDB creation, opt-in `schedulerName`, `runtimeClassName`, `hostUsers`, and `revisionHistoryLimit`. The release removes an unnecessary `pods delete` permission from the ClusterRole (#1888), fixes missing eviction metrics for background evictions (#1880), and bumps Go `x/crypto` (CVE-2026-56855), gRPC, and cel-go for security.

Eviction rules to know: **system-critical Pods** (`system-cluster-critical`, `system-node-critical`), DaemonSet Pods, Pods with local storage, and Pods with a non-nil `DeletionTimestamp` are not evicted by default. Standalone, static, and mirror Pods are never evicted because they would not be recreated. Pods annotated `descheduler.alpha.kubernetes.io/evict` pass Descheduler's internal checks, while **the eviction subresource still applies PDB protection**. Run with `--v=4` or higher to log why each Pod was not evictable.

### 6.4 Production example — CronJob and policy

Descheduler usually runs as a **CronJob** that fires and exits, or as a **Deployment** with leader election (`--leader-elect`, Helm `leaderElection.enabled=true`).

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

This policy sets `priorityThreshold: 10000` to leave high-priority and system Pods alone, protects freshly created Pods with `minPodAge: 5m`, and protects Pods without a PDB via `PodsWithoutPDB`. `LowNodeUtilization` treats nodes under 20% CPU/memory as under-utilized and above 70% as over-utilized, evicting at most two Pods per node. The other two balance plugins tidy `DoNotSchedule` skew and duplicates. When starting out, enable `deschedule` only with a hard cap (for example `maxNoOfPodsToEvictTotal: 5`), watch `--v=4` logs and the metrics `pods_evicted_total`, `loop_duration_seconds`, `strategy_duration_seconds` (served at `https://localhost:10258/metrics` by default), and add balance plugins one at a time.

If installed via Helm, the Descheduler Pods themselves must be stable. `nodeFit: true` can make Descheduler its own eviction candidate, so exclude its namespace or Pods with a label selector, and let the PDB, node affinity, and spread rules above govern its own placement. When running more than one replica without HA mode, two instances might evict the same Pod at once, so always enable `--leader-elect`.

## 7. Workload Recipes, Symptom Runbook, and a 12-Item Checklist

### 7.1 Recommended combinations per workload

| Workload | Placement controls | Availability controls | Priority | Descheduler |
|---|---|---|---|---|
| Stateless web API | zone and hostname topology spread (`DoNotSchedule`/`ScheduleAnyway`), `nodeTaintsPolicy: Honor` | `maxUnavailable: 1` PDB with `AlwaysAllow`, readiness probe, `maxSurge`/`maxUnavailable` | default (0) or a low user class | gentle `LowNodeUtilization`, `RemovePodsViolatingTopologySpreadConstraint` |
| Quorum Stateful (etcd, ZooKeeper, Patroni) | zone anti-affinity or zone spread, PVC node constraint (PV zone affinity) | `minAvailable: quorum` (or `maxUnavailable: 1`), `AlwaysAllow` | higher user class | `RemovePodsViolatingTopologySpreadConstraint`; use `PodLifeTime` carefully |
| Single-replica database or operator | dedicated-node taint plus affinity, local-storage constraint | `maxUnavailable: 0` PDB (delete manually for maintenance), or a 1.38 EvictionRequest responder | high | exclude by label |
| Batch and ML training Jobs | gang scheduling (WAS Beta, opt-in), zone or rack topology constraint | no PDB (the Job creates replacements) | `preemptionPolicy: Never` class | `PodLifeTime`, `RemoveFailedPods` |
| System add-ons (CoreDNS, CNI, ingress) | dedicated-node taint plus affinity, hostname spread | `maxUnavailable: 1` PDB, `system-cluster-critical` | reserved class | exclude via `priorityThreshold` |

### 7.2 Symptom-driven runbook

| Symptom | Check first | Common cause | Remedy |
|---|---|---|---|
| Pod Pending, `FailedScheduling: 0/12 nodes are available` | the Filter reasons in `kubectl describe pod` events | untolerated taint, required node affinity mismatch, insufficient requests, `DoNotSchedule` spread violation | re-check tolerations, affinity, spread settings and `minDomains`/`nodeTaintsPolicy` |
| `drain` hangs | `kubectl get pdb -A`, `kubectl get pods -o wide` | `maxUnavailable: 0`, CrashLoopBackOff Pod blocking under default policy, overlapping PDBs (500) | adjust the PDB, set `AlwaysAllow`, clean up overlapping selectors |
| Eviction API returns `429` | PDB status `disruptionsAllowed` | budget spent (normal), replacement Pod not Ready | verify replacements, and as a last resort delete the Pod directly (agree with owners) |
| One node idle while another is hot | `kubectl top nodes`, `kubectl get pods -o wide` | the scheduler only sees creation time; no rebalance after autoscaling or recovery | Descheduler `LowNodeUtilization` with `nodeFit: true` |
| Skew drifts during a rollout | Descheduler `--v=4` logs, Pod labels | revisions mixed without `matchLabelKeys`, labels edited on Pods | add `matchLabelKeys: [pod-template-hash]`; never edit Pod labels directly |
| Two Pods of one app on a node | anti-affinity and spread settings | missing topologyKey label, `ScheduleAnyway`, ghost Pods | consistent labels, switch to `DoNotSchedule`, verify selector matches the Pod itself |
| Pod will not move off a node | node label and taint history | `IgnoredDuringExecution` semantics | `RemovePodsViolatingNodeAffinity` and `RemovePodsViolatingNodeTaints` |
| Spread changed after upgrading to 1.38 | cluster default constraints, empty selectors | `labelSelector: {}` now matches all Pods in the namespace (PR #141340) | audit empty-selector constraints, replace with explicit selectors |

### 7.3 A 12-item production checklist

- [ ] Write each workload's **placement intent** in one sentence — "even across three zones, one per node, no GPU nodes". Keep only the constraints that translate that sentence.
- [ ] If taints fence off node pools, set `nodeTaintsPolicy: Honor` on the spread constraints (the default is `Ignore`). Share that node affinity defaults to `Honor` while taints do not — the asymmetry is the trap.
- [ ] After writing a spread constraint, confirm the Pod's own labels match its `labelSelector` (avoid ghost Pods). Use `matchLabelKeys` only on immutable labels such as `pod-template-hash`, and never edit Pod labels directly.
- [ ] Do the arithmetic on `maxSkew` and `minDomains`: understand that the global minimum is 0 when eligible domains are fewer than `minDomains`, and decide whether to keep or change the built-in defaults (hostname 3, zone 5, `ScheduleAnyway`).
- [ ] Separate constraints that should enforce with `DoNotSchedule` from those that should steer with `ScheduleAnyway`. Only one constraint per `(topologyKey, whenUnsatisfiable)` pair.
- [ ] Check node label consistency and protection. Isolation labels belong under `node-restriction.kubernetes.io/` so `NodeRestriction` stops kubelet from changing them.
- [ ] Give every replicated workload a **PDB** whose selector matches the workload exactly and does not overlap another. Prefer integers over percentages, and never use `maxUnavailable: 30%` on a single replica.
- [ ] Set `unhealthyPodEvictionPolicy: AlwaysAllow` on every PDB (Stable 1.31). Document how `maxUnavailable: 0` or `minAvailable: 100%` PDBs are handled during maintenance (delete rule, EvictionRequest).
- [ ] Define few PriorityClasses and use `globalDefault` carefully. Remember the user range and the two reserved classes, block high priorities with `ResourceQuota` when untrusted users exist, and consider `preemptionPolicy: Never` for batch and ML jobs.
- [ ] Explain to the team how non-preempting Pods relate to PDBs: preemption honours PDBs only as best effort, does not preempt across nodes, and is blocked by inter-pod affinity to lower-priority Pods.
- [ ] When adopting Descheduler, start with a CronJob, `nodeFit: true`, a `maxNoOfPodsToEvictTotal` cap, `priorityThreshold`, and the `PodsWithoutPDB` protection; watch `--v=4` logs and `pods_evicted_total`/`loop_duration_seconds`, adding plugins gradually. Use `--leader-elect` for a Deployment.
- [ ] Before and after upgrading to 1.38, audit constraints with empty `labelSelector: {}`, check `EvictionRequestAPI` and the WAS gates (off by default), and remember that `kubectl drain` does not follow responders yet.

---

Placement design comes down to writing "where should this Pod be" in three layers. **Where it may go** is taint and node affinity. **How evenly it should sit** is topology spread and anti-affinity. **What to protect while it leaves** is the PDB and eviction policy. The scheduler applies those rules only at creation, so re-gaining balance while nodes are added, removed, and recovered is Descheduler's job — and 1.38's EvictionRequest and WAS Beta are the in-progress work of lifting "taking a Pod down" and "placing several Pods as one unit" into APIs. Related reading: [Distributed scheduler design](/en/posts/distributed-scheduler-design/), [Kubernetes autoscaling in practice](/en/posts/k8s-autoscaling-hpa-keda-karpenter-design/), and [Kubernetes secrets management in practice](/en/posts/kubernetes-secrets-eso-vault-rotation-design/).
