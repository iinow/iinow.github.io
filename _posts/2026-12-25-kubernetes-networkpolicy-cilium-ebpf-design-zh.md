---
layout: post
title: "Kubernetes NetworkPolicy 与 Cilium eBPF 实战设计：默认拒绝、ClusterNetworkPolicy、DNS/L7 与 Hubble"
summary: "以 Cilium 1.20.6 为基准，梳理方向级默认拒绝与 DNS egress、ClusterNetworkPolicy 分层评估、toFQDNs 与 L7 陷阱，以及 Hubble 丢包诊断。"
image: /img/og/kubernetes-networkpolicy-cilium-ebpf-design-zh.png
image_alt: "Kubernetes NetworkPolicy 与 Cilium eBPF 实战设计：默认拒绝、ClusterNetworkPolicy、DNS/L7 与 Hubble"
category: 开发
lang: zh
ref: kubernetes-networkpolicy-cilium-ebpf-design
permalink: /zh/posts/kubernetes-networkpolicy-cilium-ebpf-design/
---

<dl class="facts">
  <div><dt>Cilium</dt><dd>1.20.6</dd></div>
  <div><dt>CNP API</dt><dd class="long">v1beta1</dd></div>
  <div><dt>策略层</dt><dd class="long">L3·L4·L7</dd></div>
  <div><dt>Hubble 指标</dt><dd>:9965</dd></div>
</dl>

NetworkPolicy 不是 YAML 一应用就结束的配置。你刚给命名空间加上默认拒绝，发往 CoreDNS 的 53 端口查询就停了，所有 Pod 的名字解析随之瘫痪；再把 egress 收紧，外部 API、对象存储、监控抓取器接二连三断掉。策略本身只是一个简单的允许列表，但如果不清楚**哪个 CNI 如何执行、默认拒绝何时生效、被拒的包在哪里能看到**，每次上线都会变成一次事故。

截至 2026 年 12 月，Cilium 最新稳定版是 `v1.20.6`（2026-12-17），而 `v1.20.0`（2026-07-29 GA）开始正式支持 Kubernetes 的集群级策略 API——**ClusterNetworkPolicy（KCNP）**。同一时间线里，上游 `network-policy-api` 发布了 `v0.3.1`（2026-11-19），把 `ClusterNetworkPolicy` 升格为 `v1beta1`。换句话说，现在正处于“只写命名空间 NetworkPolicy 的时代”和“平台团队用 `Admin`、`Baseline` tier 声明集群护栏的时代”之间的转折点。

本文以 **Cilium 1.20.6、`policy.networking.k8s.io/v1beta1`（network-policy-api v0.3.1）** 为基准，分六章梳理把 NetworkPolicy 推上生产之前需要定下来的设计。

1. 基于 eBPF 的网络与 Cilium 1.20 现状——identity、netkit、策略格式对比
2. 分层评估模型——`ClusterNetworkPolicy` 的 `Admin` → `NetworkPolicy` → `Baseline` 与 `Accept`、`Deny`、`Pass`
3. 方向级默认拒绝实战——DNS、kubelet 探针、命名空间隔离 YAML
4. `toFQDNs` 与 L7 DNS/HTTP 策略设计——五个陷阱、信任边界、性能权衡
5. Hubble 可观测性与丢包原因诊断——`hubble observe`、指标、`POLICY_DENIED` 与 conntrack
6. 渐进上线策略与 12 项生产检查清单

## 1. 基于 eBPF 的网络与 Cilium 1.20 现状

### 1.1 策略在哪里执行——eBPF 与 identity

Kubernetes 的 NetworkPolicy 对象本身没有执行引擎。API 服务器只负责保存 YAML，真正放行或丢弃包的 CNI。Cilium 把策略编译成挂在每个端点（Pod）网络设备上的 eBPF 程序，以及**按端点划分的 BPF 策略映射**。包到来时，先在 ipcache 里查出对端 IP 的**安全 identity**（由标签算出的数字），再用这个 identity、方向、协议、端口在策略映射里做一次查找，决定放行还是拒绝。它不是线性遍历 iptables 链，而是查一次映射，Pod 数量增长也不会让策略判定成本陡增。

identity 不只挂在 Pod 标签上，还挂在 `host`（本节点）、`remote-node`（其他节点）、`world`（集群外）、`cluster`、`health`、`init`、`kube-apiserver` 等保留 identity 上。1.20 新增了指向整个网格的 `cluster-mesh` 实体，让跨集群策略写得更短。服务负载均衡同样在 eBPF 里完成，`kubeProxyReplacement=true` 可以取代 kube-proxy，使用套接字级负载均衡和 Maglev（包括 `service.cilium.io/weight` 权重注解）。

策略格式有四种：标准 `NetworkPolicy`（L3/L4）、Kubernetes `ClusterNetworkPolicy`（集群级，L3/L4）、扩展 CRD `CiliumNetworkPolicy`（L3–L7）以及没有命名空间的 `CiliumClusterwideNetworkPolicy`。它们可以共存，但一旦没人能追溯哪条规则放行了哪份流量，就会出现意料之外的放行。没有 Hubble 观测时不要混用多种格式，这是原则。

### 1.2 Cilium 1.20 与 1.20.6 中与运维相关的变化

| 版本 | 日期 | 与运维相关的变化 |
|---|---|---|
| `v1.20.0` | 2026-07-29 GA | 正式支持 KCNP（`Admin`、`Baseline` tier）、`bpf.datapathMode=auto`（内核支持时用 netkit，默认仍是 veth）、IPv6 egress 策略拒绝时返回 ICMPv6 Destination Unreachable（IPv4 自 1.19 起）、`cluster-mesh` 策略实体、基于 Gateway API v1.6.1、Kubernetes v1.36、Envoy v1.37.x |
| `v1.20.6` | 2026-12-17 | FQDN 子系统性能修复（大量主机名映射到少数 IP 时出现 stall）、区分 `TRACE_REASON_ENCRYPTED`、收紧 `/var/run/cilium` 读取权限、校验策略端口范围（避免 Envoy NACK）、Hubble 流日志 exporter 不再残留旧 L7 字段、修复 netkit 残留的 `lxc*`/`tmp*` 链接 |

1.20.0 还包含一项修复：KCNP 的 `matchExpressions` 在选择端点时被忽略（`In` 选不中任何端点，`NotIn` 全选）。KCNP 刚落地，实战中要**固定补丁版本并同步跟踪已知问题**。

1.20 与策略直接相关的其他变化：

- **BPF 策略映射编码优化**：为 `remote-node`、`world` 使用语义通配 identity，降低大集群的策略映射压力。
- **策略拒绝响应**（`--policy-deny-response=icmp`，实验性）：egress 被拒时不再静默丢弃，而是返回 ICMP Destination Unreachable，让应用立即失败而不是等超时。只适用于 IPv4/IPv6 的 egress Pod 流量，且需要策略放行 ICMP ingress，错误才能送到。
- **ConfigMap 漂移检测**：用指标报告代理尚未应用的配置项，让“需要重启”变得可见。
- **ztunnel identity 管理**：可用内部 CA 或 SPIRE 签发的身份加密 Pod 间流量（包括同节点 Pod 之间）。
- **升级注意**：`CiliumNetworkPolicy` 中 `.spec.ingress[].toPorts[].rules` 的 `kafka`、`l7`、`l7proto` 字段必须在升级前移除；`spec` 和 `specs` 都为空的 `CiliumNetworkPolicy`/`CiliumClusterwideNetworkPolicy` 现在会在 admission 被拒绝。旧版 Mutual Auth 已弃用。

### 1.3 netkit 与取代 kube-proxy

1.20 的 `bpf.datapathMode=auto` 会在内核 6.8 及以上且启用 eBPF host-routing 的节点自动选择 **netkit**（L3 模式），否则回退到 veth。默认值仍是 `veth`。有两点要注意：

- netkit **必须启用 eBPF host-routing**，且与 `bpf.tproxy=true` 不兼容。`auto` 遇到 tproxy 时即使内核支持也会退回 veth；显式 netkit 搭配 tproxy 则代理启动失败。
- 在已有 veth Pod 的集群上切到 `auto` 并检测到 netkit 时，CNI 无法替换已创建 Pod 的设备，**代理会报错停止**。需要先 drain 并替换节点，或用 per-node 配置只对新加入的节点开启。查看 `cilium status` 的 Device Mode（configured/operational）可确认状态。

### 1.4 策略格式对比

| 项目 | NetworkPolicy | ClusterNetworkPolicy | CiliumNetworkPolicy · CCNP |
|---|---|---|---|
| 范围 | 命名空间 | 集群 | 命名空间 / 集群（CCNP） |
| 层级 | 无 | `Admin`、`Baseline` | 无 |
| 动作 | 允许列表 | `Accept`、`Deny`、`Pass` | 允许 + `ingressDeny`、`egressDeny` |
| 默认拒绝 | 按所选方向自动生效 | 无（无隐式隔离） | 按所选方向自动生效（`enableDefaultDeny`） |
| L7 | 无 | 无 | HTTP、DNS |
| 对端 | Pod、命名空间、CIDR | Pod、命名空间（入站）；+ 节点、CIDR、域名（出站） | Pod、CIDR、实体、FQDN |
| 版本 | `networking.k8s.io/v1` | `policy.networking.k8s.io/v1beta1` | `cilium.io/v2` |

三种格式都按标签选择对端，都针对**目的 Pod**而不是 Service 的 ClusterIP 做判定。区别在于“谁有权写规则”（命名空间所有者还是平台团队）、“能否显式拒绝”、“能否看到 L7”。

## 2. 分层评估模型——ClusterNetworkPolicy 与 Accept、Deny、Pass

### 2.1 从 AdminNetworkPolicy 到 ClusterNetworkPolicy

命名空间所有者写的 `NetworkPolicy` 无法表达平台团队必须兜底的护栏：封禁云元数据服务（`169.254.169.254`）、禁止租户间通信、始终放行监控抓取。最早的答案是 `v1alpha1` 的 `AdminNetworkPolicy` 和 `BaselineAdminNetworkPolicy`，最新的 `v1alpha1` 仍在 `v0.1.7` 维护。

上游把两者合并成**单个 CRD 加 `tier` 字段**。`v0.2.0`（2026-04-21）引入 `v1alpha2` 的 `ClusterNetworkPolicy`，把 `Allow` 改名为 `Accept`、`ports` 改为 `protocols`，并把规则与对端上限从 100 降到 25。`v0.3.0`（2026-11-06）将其升为 `v1beta1`，成为 **storage version**，`v1alpha2` 为兼容继续提供（两者 schema 相同，不需要转换 webhook）。`v0.3.1`（2026-11-19）移除了 `cnp` 短名——`kubectl get cnp` 不再生效，要用 `kubectl get clusternetworkpolicy`。

### 2.2 评估顺序与优先级

连接依次经过三层。

- **Admin tier**：集群管理员设置的安全规则，任何策略（包括命名空间策略）都无法覆盖。一旦 `Accept` 或 `Deny` 给出最终决定，评估结束。
- **NetworkPolicy tier**：标准 `NetworkPolicy`（在 Cilium 中还包含 `CiliumNetworkPolicy`、`CiliumClusterwideNetworkPolicy`）在这里评估。标准 `NetworkPolicy` 对它在该方向选中的 Pod **总是做出最终决定**；没有被任何 `NetworkPolicy` 选中的 Pod 才会落到 `Baseline`。
- **Baseline tier**：可被命名空间 `NetworkPolicy` 覆盖的集群默认值，用来翻转整个集群的默认姿态。

```mermaid
flowchart TB
  S["连接 · 按方向评估"] --> A["Admin tier<br/>ClusterNetworkPolicy<br/>priority 小者优先 · 规则顺序"]
  A -->|"Accept 或 Deny"| F1["最终决定"]
  A -->|"Pass 或无匹配"| N["NetworkPolicy tier<br/>NetworkPolicy · CiliumNetworkPolicy"]
  N -->|"标准 NetworkPolicy<br/>选中该方向"| F2["最终决定"]
  N -->|"没有策略<br/>选中该 Pod"| B["Baseline tier<br/>ClusterNetworkPolicy<br/>priority 小者优先 · 规则顺序"]
  B -->|"Accept 或 Deny"| F3["最终决定"]
  B -->|"无匹配"| F4["默认允许<br/>（所有 Pod 可互通）"]
```

同一层内 **priority 越小越先**（0–1000），同一策略内**写在上面规则优先**。同一 tier 中两条策略 priority 相同且都匹配同一连接时，结果未定义，因此范围越广的策略越要分配唯一 priority。一条策略最多 25 条 ingress 和 25 条 egress 规则。

有一个重要性质：**ClusterNetworkPolicy 只评估显式写出的规则，不会制造隐式隔离（implicit deny）。** `NetworkPolicy` 一旦选中 Pod 就把该方向变成默认拒绝，而 CNP 的 `Deny` 只丢弃匹配该规则流量。任何层都没有允许或拒绝的连接默认放行（除非该 Pod 被标准 `NetworkPolicy` 选中，此时以该层的最终决定为准）。

### 2.3 Admin tier——没人能覆盖的护栏

最常见的两类护栏是封禁元数据服务和始终放行监控。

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

`subject.namespaces: {}` 选中所有命名空间的 Pod（hostNetwork Pod 不在 subject 范围内）。priority 为 10 的这条 `Deny` 即使命名空间策略想 `Accept` 也无视。`to.networks` 瞄准的是集群外实体，但**集群内部流量同样会与规则比对**，所以拒绝 `0.0.0.0/0` 会连 IPv4 Pod 互通一起挡住。要用这种宽规则，就在前面放一条把 Pod 流量 `Pass` 的规则。

下面这条 Admin 策略始终放行监控抓取，并把 Pod 间流量交给命名空间策略决定。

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

`Accept` 同时允许对方回包和相关 ICMP，目的端的 ingress 规则仍然另行生效。`Pass` 跳过当前 tier 剩余规则，进入下一层。Admin tier 的 `Pass` 是“这份流量交给命名空间所有者决定”的声明；由于策略内规则顺序就是优先级，具体的例外放上面，宽泛的委派放下面。

### 2.4 Baseline tier——翻转集群默认姿态

Baseline tier 的典型用途是默认拒绝委派之外的 Pod 互通。官方用户故事（Story 5）的例子也是 ingress `Deny`。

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

要准确理解它的行为。`v1beta1` 的 ingress 对端只能选 `namespaces` 和 `pods`（CIDR 对端只存在于 egress），所以这条策略的 ingress 拦截作用于**来自 Pod 的流量**。egress 一侧覆盖到 CIDR，同时挡住 Pod 互通和出公网。并且只要命名空间所有者给该 Pod 建了任何 `NetworkPolicy`，该 Pod 就在 `NetworkPolicy` tier 得到最终决定，Baseline 对它不再生效。结果就是白名单体系：没有写 `NetworkPolicy` 的 Pod 彼此不能通信，需要通信的团队用自己的 `NetworkPolicy` 放行。

由于 `v1beta1` 的 ingress 对端不支持 CIDR，“阻断所有从集群外进入的流量”无法用单条 Baseline CNP 表达。这类边界要与 Cilium 的 `CiliumClusterwideNetworkPolicy` 的 `fromEntities: [world]` 等格式或网关层策略一起设计。

### 2.5 在 Cilium 1.20 打开 KCNP 及其陷阱

Cilium 1.20 的 KCNP 是**可选开启**。打开 agent 开关 `--enable-k8s-cluster-network-policy`（Helm `k8sClusterNetworkPolicy.enabled=true`），并自行安装 CRD。`v0.3.1` 的 CRD 同时提供 `v1alpha2` 和 `v1beta1` 且 schema 相同，可以和 Cilium 1.20（文档描述的是 `v1alpha2` 实现）配合使用。（按 1.21 开发文档，`k8sClusterNetworkPolicy.enabled` 和 CRD 安装将默认启用。）

- **要完整符合规范就设 `policyCIDRMatchMode=pods,nodes`**：KCNP API 要求 CIDR 规则也匹配 Pod 和节点 IP。Cilium 默认的 `ipBlock` 不匹配集群内部 IP，因此需要 Helm `policyCIDRMatchMode={pods,nodes}`（Beta）。开启 `pods` 后，每个被 CIDR 规则匹配的 Pod 会多出一个 identity，要同时关注 identity 压力。
- **Admin tier 高于 `CiliumClusterwideNetworkPolicy`**：如果集群护栏原本写在 `CiliumClusterwideNetworkPolicy`，迁到 KCNP `Admin` 前一定先确认优先级关系。
- **同步跟踪已知问题**：1.20.0–1.20.1 有一条回归（#48444）：在 `policyEnforcementMode=always` 下，没有被任何 ingress 策略选中的 Pod，其 kubelet 探针（`reserved:host`）被拒绝；1.20.5 及以上有一个未关闭的问题（#50859）：Admin tier 的 `Pass` 规则遇到新建 identity 时，会在 BPF 策略映射里生成最高优先级的 `Deny` 条目。引入 KCNP 前务必用真实流量验证。

## 3. 方向级默认拒绝实战

### 3.1 默认拒绝按方向开启

默认拒绝是一个**副作用**，不是策略。照 Cilium 文档的原话：

- 只要有规则选中端点且该规则包含 ingress 段，端点对 ingress 进入默认拒绝。
- 如果有 egress 段，端点对 egress 进入默认拒绝。

两个方向互相独立。只挂一条 ingress 规则，Pod 仍可随意出站；只挂一条 egress 规则，入站流量照常通过。标准 `NetworkPolicy` 省略 `policyTypes` 时会从规则推断：只要有一条 egress 规则，就推断为同时影响 Ingress 和 Egress。所以才会出现“本来只想收紧 egress，结果 ingress 也被封住”。`policyTypes` 一定要写明。

Cilium 的 `CiliumNetworkPolicy`、`CiliumClusterwideNetworkPolicy` 提供 `enableDefaultDeny: {ingress: false, egress: false}` 关闭这个副作用，适合先把 DNS 可见性或审计策略铺到全集群。但这个字段**对 L7 规则不生效**：不包含 L7 允许的 HTTP、DNS 规则即使关了默认拒绝也照样丢流量。

### 3.2 DNS egress——最先坏掉的地方

egress 默认拒绝的第一个牺牲品是名字解析。CoreDNS 通常以 `k8s-app: kube-dns` 跑在 `kube-system`，必须**同时放行 UDP 53 和 TCP 53**——应答变大时 DNS 会回退到 TCP。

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

`kubernetes.io/metadata.name` 是 Kubernetes 给每个命名空间自动加的标签，可以直接按命名空间名固定。同一个 `to` 项里同时写 `namespaceSelector` 和 `podSelector` 是 AND（拆成两项就是 OR，会放开所有命名空间）。

如果用 **NodeLocal DNSCache**，情况不同。Pod 的 DNS 查询发往节点本地地址（例如 `169.254.20.10`），由 hostNetwork 的 DaemonSet 应答，而不是 `kube-dns` Service。只写 `namespaceSelector` 规则放行不了，需要用 `ipBlock` 放行节点网段，或者在 Cilium 中另加 `toEntities: [host]`、`remote-node` 规则。

### 3.3 kubelet 探针与 host、remote-node——常见误解

常听到“一开 ingress 默认拒绝，kubelet 探针就被挡，Pod 进 CrashLoopBackOff”。在 Cilium 中这**默认并不成立**。Cilium 文档明确写着：“为了让 kubelet 对每个 Pod 执行健康检查，默认情况下 Cilium 总是允许来自本地主机的所有 ingress 流量进入每个 Pod”——agent 设置 `allow-localhost=auto` 在 Kubernetes 上解析为始终允许。来自 `reserved:host` identity 的本地探针会无视默认拒绝通过。

但探针仍可能丢失：

- **改成 `allow-localhost=policy` 的集群**：本地主机不再例外，需要允许 `fromEntities: [host]` 的策略。
- **`policyEnforcementMode=always` 加 1.20 早期版本**：没有任何 ingress 策略选中 Pod 时探针被拒的回归 #48444。如果全局用 `always`，探针失败时先怀疑它。
- **来自其他节点或 hostNetwork Pod 的流量**：Prometheus、node-exporter、网关控制器跑在 hostNetwork 时，来源是节点（`reserved:host` 或 `reserved:remote-node`）而不是 Pod。标准 `NetworkPolicy` 的 `podSelector`、`namespaceSelector` 选不中 hostNetwork Pod；Cilium 策略里用 `fromEntities: [host, remote-node]` 处理。

### 3.4 命名空间隔离示例

先把 `shop` 命名空间设为双向默认拒绝，再只打开需要的流量。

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

没有规则但写明 `policyTypes: [Ingress, Egress]`，`shop` 里所有 Pod 双向默认拒绝。再叠加上一节的 `allow-dns-egress`，DNS 就还活着。NetworkPolicy 是按**多条策略的并集**形成允许列表的，所以 `default-deny-all` 和 `allow-dns-egress` 并存不会把 DNS 再挡回去。

下面是一条只允许 `storefront` 访问 `orders-api` 8080 端口的 ingress 规则，以及一条只允许 `orders-api` 出访 `data` 命名空间 PostgreSQL 5432 的 egress 规则。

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

`orders-api-ingress` 的 `from` 里的 `podSelector` 只选同一命名空间（`shop`）的 Pod。要放行其他命名空间，就并排加上 `namespaceSelector`。端口 `8080` 是**目的 Pod 的容器端口**：即使 Service 接收 `80` 再转发到 `8080`，NetworkPolicy 里也要写 `8080`。

### 3.5 常踩的坑

| 坑 | 症状 | 处理 |
|---|---|---|
| egress 默认拒绝后漏了 CoreDNS 53 | 所有名字解析失败（`no such host`） | 放行到 `kube-dns` 的 UDP、TCP 53；用了 NodeLocal DNSCache 也放行其地址 |
| 填了 Service 端口 | 部分连接被拒，或开错了端口 | 填目的 Pod 的容器端口 |
| `ipBlock` 匹配不到 Pod IP | 集群内部流量放行不生效 | Cilium 默认不匹配内部 IP，用 `policyCIDRMatchMode` 或 Pod 选择器 |
| 省略 `policyTypes` | 挂了 egress 策略，ingress 也被关 | 显式写 `policyTypes` |
| hostNetwork Pod 选不中 | 网关、抓取器被丢 | 用 `host`、`remote-node` 实体或节点 CIDR |
| CNI 不支持策略 | 策略应用了流量照样通 | 先确认 CNI 是否实现 NetworkPolicy |

## 4. toFQDNs 与 L7 DNS/HTTP 策略设计

### 4.1 什么时候需要 L7 策略

L3/L4 策略只谈“哪个 IP 的哪个端口”。真实需求更具体：“这个 Pod 只能访问 `api.stripe.com:443`”、“主机对了也只能 `GET /public`”、“DNS 只能查我们核验过的域名”。`toFQDNs` 和 L7 DNS/HTTP 规则来满足这类需求。

有一个前提：L7 策略要经过节点本地的 **Envoy** 代理（内嵌在 agent 里或独立 DaemonSet）和 **DNS Proxy**。挂上 L7 策略的流量依赖 agent 可用性，还要付代理开销。所以不要把全部流量抬到 L7，只用在敏感流上。

### 4.2 DNS Proxy 与 toFQDNs 的工作方式

`toFQDNs` 规则不直接写 IP 列表，而是用域名构造 L3 允许。学出这个名字对应哪个 IP 的是 **DNS Proxy**。agent 里的 DNS Proxy 拦截 Pod 的 egress DNS 查询，从应答里读取 IP，按 TTL 缓存，并把匹配 `toFQDNs` 选择器的 IP 以 `fqdn:<名字>` identity 注册进 ipcache；随后这些 IP 的 L3 允许规则（可选带 L4/L7）进入策略映射。

```mermaid
sequenceDiagram
  participant P as Pod payments-api
  participant D as DNS Proxy (cilium-agent)
  participant K as CoreDNS kube-dns
  participant E as Envoy (cilium-agent)
  participant S as api.stripe.com
  P->>D: DNS 查询 api.stripe.com 53/UDP
  D->>D: 检查 rules.dns matchName
  D->>K: 转发被允许的查询
  K-->>D: 应答 IP 198.51.100.7 TTL 60
  D->>D: 写入 fqdn 缓存，把 IP 注册为 fqdn identity
  D-->>P: 返回应答
  P->>E: HTTPS 443 连接 198.51.100.7
  E->>E: 匹配 toFQDNs 并评估 L4·L7 规则
  E-->>S: 放行连接
  S-->>P: 响应
```

图中两条规则必须**分开存在**。DNS Proxy 看到应答才能学到 IP，有学到的 IP 才能知道 `toFQDNs` 该放行什么。文档说得很直白：“如果没有覆盖该端点的 L7 DNS 规则，`toFQDNs` 规则什么都不做。”

### 4.3 正确的 YAML 与错误的 YAML

正确示例：只对 `kube-dns` 拦截 DNS 查询，只放行要核验的名字，再用另一条 egress 规则只放行 443/TCP。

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

错误示例是只用 L4 放行 53、没有 `rules.dns`。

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

乍看 DNS 能通，443 也由 `toFQDNs` 开着。但没有 L7 DNS 规则，DNS Proxy 看不到应答，学不到 IP。名字解析成功，接下来的 TCP 连接却被策略挡住，表现为超时（`curl` exit 28）或连接被拒。单看症状像是“DNS 正常但出不去”，很难找到原因。

另一种错误形态是把 `toFQDNs` 和其他 L3 对端混在同一条 egress 规则里。`toFQDNs` 规则不能同时包含 `toEndpoints`、`toCIDRs` 等 L3 对端，所以 DNS 放行和 FQDN 放行必须拆成两条 egress 项。

### 4.4 L7 HTTP 策略——拒绝不是丢包

HTTP 规则通过 `rules.http` 挂在 L4 规则上，可匹配 `method`、`path`、`host`、`headers`。`method`、`path`、`host` 是扩展 POSIX 正则；路径必须以 `/` 开头，正则不是隐式全匹配，以 `$` 固定结尾更稳妥。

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

L7 规则与 L3/L4 有一个决定性的不同：**违反时不会丢包，而是返回应用协议层的拒绝应答**——HTTP 返回 `403`，DNS 返回 `REFUSED`。所以 Hubble 里可能看到 `http-request DROPPED`，客户端收到的却是 HTTP 403，而且它不会计入丢包指标（`hubble_drop_total`）。用丢包告警去找 L7 拒绝永远找不到。

还有一个陷阱：同一端口在策略里同时存在 L4 规则和 L7 规则时，**L7 规则会失效**。给上面的例子再加一条不带 `rules.http` 的 8080/TCP 规则，瞬间所有请求都会通过，不再返回 403。要做 L7 的端口只保留 L7 规则。另外，L7 指标（HTTP 等）只对开启 L7 可见性的 Pod 发出。

### 4.5 五个陷阱

| 陷阱 | 症状 | 解决 |
|---|---|---|
| 没有 `rules.dns` 只用 `toFQDNs` | DNS 成功，后续连接超时 | 加 L7 DNS 规则，让 Proxy 看到应答 |
| 同一 egress 规则混用 `toFQDNs` 与 `toEndpoints`、`toCIDRs` | 策略没有按预期生效 | 拆成独立的 egress 项 |
| 同一端口 L4 规则与 L7 规则共存 | L7 被忽略，全部放行 | 只保留 L7 规则 |
| DNS `matchPattern: "*"` | 缓存所有应答、identity 激增、agent 负载升高 | 优先 `matchName`，确有必要再用模式 |
| `*.example.com` 不含 apex、未放行搜索域 | `example.com` 查询被拒、`svc.cluster.local.` 解析失败、musl 镜像报错 | 同时写 `matchName`、显式放行 `*.*.svc.cluster.local.`、调整 `ndots`/`nameError` |

通配符与搜索路径值得单独说明。`*.github.com` 匹配 `sub.github.com`，但不匹配 `github.com`（apex 要另写 `matchName`）。`toFQDNs.matchPattern` 另有 `**.cilium.io` 前缀覆盖多级子域名。在 Kubernetes 使用 L7 DNS 策略时，`service.namespace.svc.cluster.local.` 形式的查询必须像 `*.*.svc.cluster.local.` 那样**显式**放行；依赖 `/etc/resolv.conf` 搜索列表用短名字查询的客户端，要放行补全后的 FQDN。Alpine/musl 系镜像把 DNS `REFUSED` 当作一般失败并停止搜索列表遍历，所以要么设置 agent 选项 `--tofqdns-dns-reject-response-code=nameError` 让它返回 `NXDOMAIN`，要么调整 Pod `dnsConfig` 的 `ndots`。

### 4.6 信任边界与性能权衡

- **只拦截集群 DNS**：Cilium 文档强烈建议使用 L7 DNS 策略时只拦截发往 `kube-dns` 等集群 DNS 的查询。拦截到其他解析器会扩大信任边界，让可信度更低的 DNS 服务器能影响 `toFQDNs` 学到的 IP。
- **同节点 Pod 共享学习结果**：一个 agent 管理的所有 Pod 的应答里看到的 IP 都会进入策略，同一节点上另一个 Pod 查到的名字对应的 IP 也会被放行。TTL 过期后缓存被清除，新 IP 要再经查询才能放行。IP 轮换频繁的 CDN、云服务会表现为间歇性失败。
- **一个 IP 多个名字**：CDN 场景下多个域名共用 IP，该 IP 可能被打上多个 `toFQDNs` 选择器的标签，放行范围跟着 IP 走。需要按名字隔离的场景，单靠 FQDN 策略不够。
- **identity 增长**：匹配 `toFQDNs` 的 IP 组合每多一种就多一个 identity。用 `identity_label_sources{type="fqdn"}` 和 `fqdn_selectors` 监控数量。1.20.6 的 FQDN 性能修复正是针对“大量主机名映射到少数 IP”时的 stall。
- **代理开销**：L7 策略经过 Envoy，增加延迟与 CPU，agent 重启还会影响这些 L7 流量。只对确实需要的流开 L7。

调试时在 agent 上用 `cilium-dbg fqdn cache list` 查看学到的名字、TTL、IP，用 `cilium-dbg ip list | grep <IP>` 查看 `fqdn:<名字>` identity。

## 5. Hubble 可观测性与丢包原因诊断

### 5.1 Hubble 的结构与 observe 命令

每个节点的 `cilium-agent` 内置 Hubble 观测本地流量，**Hubble Relay** 汇总所有节点 agent 展示全集群流量。Hubble UI 和 `hubble observe` CLI 通过 Relay 看全局，或在某个 agent 内只看该节点流量。这就是为什么在写策略之前先开 Hubble（Relay、UI、指标）——证明策略拦了什么，只有 Hubble 流记录。

```bash
hubble observe --namespace shop --verdict DROPPED --since 1m
```

输出大致如下。

```
Oct 31 15:02:11.419: shop/storefront:51234 <> shop/orders-api-7c9d8b6f5-x2k4p:8080 Policy denied DROPPED (TCP Flags: SYN)
```

用 JSON 看同一条流，可以同时读到原因代码和策略名。

```bash
hubble observe --namespace shop --verdict DROPPED --since 1m -o json | \
  jq '{src: .source.pod_name, dst: .destination.pod_name, verdict, reason: .drop_reason_desc}'
```
```json
{"src":"storefront","dst":"orders-api-7c9d8b6f5-x2k4p","verdict":"DROPPED","reason":"POLICY_DENIED"}
```

`policy-verdict:none INGRESS DENIED` 这一行表示“没有任何规则放行这条流”，紧接着的 `Policy denied DROPPED` 才是实际丢弃。在策略审计模式下不会丢包，判定为 `AUDITED`；从 1.20 起审计判定也会带上责任策略名（`--print-policy-names`）。

### 5.2 看哪个节点的 agent

策略违规是在**执行策略的节点**上观察到的。ingress 策略由目的 Pod 所在节点的 agent 判定，egress 策略由源 Pod 所在节点的 agent 判定。所以在单个节点的 agent 里运行 `hubble observe`，看不到在对端节点被丢的流。Relay 会合并所有节点，但直接看某个节点时要选对 Pod。

```mermaid
flowchart TB
  C["源 Pod<br/>节点 A"]
  D["目的 Pod<br/>节点 B"]
  C --> E1{"节点 A cilium-agent<br/>egress 策略放行?"}
  E1 -->|"拒绝"| X1["节点 A 上 DROPPED<br/>drop_reason_desc POLICY_DENIED"]
  E1 -->|"放行"| T["节点间转发"]
  T --> E2{"节点 B cilium-agent<br/>ingress 策略放行?"}
  E2 -->|"拒绝"| X2["节点 B 上 DROPPED<br/>drop_reason_desc POLICY_DENIED"]
  E2 -->|"放行"| OK["FORWARDED<br/>送达目的 Pod"]
```

```bash
# Pod 在哪个节点
kubectl -n shop get pod -o wide
# 找到该节点上的 Cilium Pod 直接执行
kubectl -n kube-system get pod -l k8s-app=cilium -o wide
kubectl -n kube-system exec <cilium-pod-on-node> -c cilium-agent -- \
  hubble observe --verdict DROPPED --since 5m
```

`kubectl exec ds/cilium -- hubble observe` 会任选一个 DaemonSet Pod 运行，需要指定节点排查时不要用它。

### 5.3 区分丢包原因

不是所有丢包都是策略造成的。先读 `drop_reason_desc`，再决定看哪里。

| `drop_reason_desc`（monitor 文案） | 含义 | 看哪里 |
|---|---|---|
| `POLICY_DENIED`（`Policy denied`，133） | 策略未放行的流 | 该方向选中的策略、选择器、端口 |
| `POLICY_DENY`（`Policy denied by denylist`，181） | `ingressDeny`、`egressDeny` 显式规则 | deny 规则与优先级 |
| `UNSUPPORTED_L3_PROTOCOL`（`Unsupported L3 protocol`，139） | IPv4 专用集群里的 IPv6 等未支持 L3 | 不是策略，是流量或 IP 模式 |
| `INVALID_SOURCE_IP`（`Invalid source ip`，132） | 伪造或异常源 IP | 路由、多宿主，与策略无关 |
| `CT_MAP_INSERTION_FAILED`（`CT: Map insertion failed`，155） | conntrack 映射耗尽 | `--conntrack-gc-interval`、`bpf-ct-global-*-max` |
| `STALE_OR_UNROUTABLE_IP`（`Stale or unroutable IP`，151） | 已删除 Pod 的旧 IP 等 | 端点清理、ipcache |

`CT: Map insertion failed` 是与策略无关的资源耗尽。`cilium-dbg monitor --type drop` 看到这条文案说明 conntrack 表快满了：调低 `--conntrack-gc-interval`，或增大 `bpf-ct-global-tcp-max`、`bpf-ct-global-any-max`（动态 GC 间隔 `0` 是默认值）。

### 5.4 用指标追踪丢包——9965 端口

Hubble 指标以 Prometheus 格式暴露在每个 agent 的 `:9965/metrics`（Helm `hubble.metrics.enabled`）。`drop` 指标默认只有 `reason`、`protocol` 两个标签，看不出“谁被拒了”。需要加 context 选项才出现源、目的标签。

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

`sourceContext=pod` 会加上 `namespace/pod` 格式的 `source`、`destination` 标签（也可以是 `namespace`、`workload`、`dns`、`ip` 等）。按 Pod 打标签会让时间序列快速膨胀，大集群先从 `namespace` 开始，需要时再细化。开启动态 exporter（`hubble.metrics.dynamic.enabled=true`）可以不重启 agent 就调整指标配置。

常用 PromQL：

```promql
# 按原因统计丢包速率
sum by (reason) (rate(hubble_drop_total[5m]))

# shop 命名空间中被策略拒绝、按目的统计的速率
sum by (destination) (
  rate(hubble_drop_total{reason="POLICY_DENIED", source=~"shop/.*"}[5m])
)

# 发往 world 的流的拒绝
sum by (verdict) (rate(hubble_flows_to_world_total[5m]))
```

`hubble_flows_processed_total` 是带 `protocol`、`type`、`subtype`、`verdict` 标签的已处理流数量；`hubble_flows_to_world_total` 统计目的 identity 含 `reserved:world` 的非回包流量。后者默认只计入原因是 `Policy denied` 的丢包，加 `any-drop` 选项则统计所有丢包。L7 类指标只对开启 L7 可见性的 Pod 发出。

丢包陡增通常紧跟在上线之后、与错误预算消耗同时出现，所以把它放到 [SLO 与 Alerting 实战设计：错误预算、Multi-Burn-Rate、Prometheus 3.17 与 Alertmanager](/zh/posts/slo-alerting-burn-rate-alertmanager-design/) 里那套燃烧率告警的同一块看板上。

### 5.5 策略调试顺序

1. `cilium-dbg endpoint list` 查看 Pod 的端点 ID 与策略生效状态。
2. `cilium-dbg endpoint get <id>` 查看挂在该端点上的规则标签，再用 `cilium-dbg policy get <标签>` 查看策略原文。
3. `hubble observe --pod <ns>/<pod> --verdict DROPPED --since 5m -o json` 查看 `drop_reason_desc` 与源、目的 identity。
4. FQDN 策略用 `cilium-dbg fqdn cache list` 和 `cilium-dbg ip list | grep <IP>` 确认是否学到。
5. Hubble 未开启时，在正确的节点上用 `cilium-dbg monitor --type drop` 代替。

## 6. 渐进上线与检查清单

### 6.1 五个阶段

```mermaid
flowchart TB
  S0["0. 先做观测<br/>Hubble Relay · UI<br/>drop 指标"]
  S1["1. Egress 默认拒绝<br/>放行 CoreDNS 53<br/>审计模式验证"]
  S2["2. 双向默认拒绝<br/>补充显式放行规则"]
  S3["3. 仅敏感流用 L7<br/>DNS · toFQDNs<br/>HTTP 方法与路径"]
  S4["4. 集群护栏<br/>Admin · Baseline CNP"]
  S0 --> S1 --> S2 --> S3 --> S4
```

- **阶段 0——观测**：写策略之前先开 Hubble 和 `drop`、`flow` 指标。不清楚当前流量就加默认拒绝，只会制造事故。
- **阶段 1——先从 egress 开始**：egress 默认拒绝的爆炸半径比 ingress 小。先在一个命名空间启用 egress 默认拒绝加 DNS 放行，在审计模式或 Hubble 里确认没有意外丢包后再强制。
- **阶段 2——扩到双向**：加入 ingress 默认拒绝，把服务间调用迁进显式放行规则。让策略像 [GitOps 与 Argo CD 实战设计：ApplicationSet、Sync Wave、Secret 管理与安全加固](/zh/posts/gitops-argocd-production-design/) 那样走代码评审，新依赖才不会漏规则。
- **阶段 3——L7 只用于敏感流**：只对需要按名字、方法、路径收窄的流（外部支付、内部敏感 API）使用 `rules.dns`、`toFQDNs`、`rules.http`。
- **阶段 4——集群护栏**：打开 KCNP（1.20 为可选），在 Admin tier 放元数据封禁、监控放行和委派 `Pass`，在 Baseline tier 放默认拒绝。前提是命名空间策略已经整理好，否则 Baseline 会切断没人预料到的流量。

### 6.2 策略审计模式

Cilium 的策略审计模式不执行策略，只记录策略本会丢弃的连接。Helm `policyAuditMode=true`（agent `--policy-audit-mode=true`）作用于整个守护进程，按端点配置只作用于该端点。审计模式下 Hubble 留下 `AUDITED` 判定，用 `hubble observe --verdict AUDIT --print-policy-names` 查看。文档提醒审计模式**只审计 L3/L4 策略**，L7 规则照常生效；而且开启期间不执行任何策略，所以不是生产长期配置。只把它用在导入命名空间期间的临时窗口。

### 6.3 运维故障应对

| 症状 | 常见原因 | 应对 |
|---|---|---|
| 默认拒绝后全命名空间 DNS 失败 | 未放行 CoreDNS egress、没考虑 NodeLocal DNSCache | 放行 `kube-dns` 53 UDP/TCP，以及节点本地 DNS 地址 |
| HTTP 403 激增但丢包指标为 0 | L7 违规不是丢包 | 看 Hubble HTTP 流和 `rules.http` 正则 |
| 只有新建 Pod 连接失败 | KCNP `Pass` 与新 identity（#50859，1.20.5+） | 查补丁版本，必要时用显式 `Deny` 规则规避 |
| `CT: Map insertion failed` | conntrack 映射耗尽 | 调低 `--conntrack-gc-interval`，调高 `bpf-ct-global-*-max` |
| 开 L7 后延迟、CPU 上升 | 经 Envoy 的流量增加 | L7 只给敏感流，收窄端口与路径 |
| 探针失败导致反复重启 | `allow-localhost=policy`、`policyEnforcementMode=always` | 放行 `fromEntities: [host]`，检查全局模式 |

### 6.4 12 项生产检查清单

- [ ] 确认了集群 CNI 支持的策略格式与版本（Cilium 1.20.6；KCNP 需 `k8sClusterNetworkPolicy.enabled=true` 和 CRD `v0.3.1`）。
- [ ] 在默认拒绝之前已开启 Hubble Relay 与 `drop`、`flow` 指标。
- [ ] 命名空间默认拒绝前已放行 CoreDNS 53/UDP、TCP（用过 NodeLocal DNSCache 还要放行其地址）。
- [ ] 确认了 kubelet 本地探针的隐式放行（`allow-localhost=auto`），并检查 `policyEnforcementMode=always`、`allow-localhost=policy` 下探针不会丢。
- [ ] 用 `host`、`remote-node` 实体或 Admin `Accept` 规则处理了 hostNetwork Pod 和监控抓取器。
- [ ] 确认 NetworkPolicy 端口是目的 Pod 的容器端口，不是 Service 端口。
- [ ] 用 `policyTypes` 和 `enableDefaultDeny` 只锁住想要锁的方向。
- [ ] FQDN 策略优先用 `matchName`，`rules.dns` 只限定到集群 DNS，没有滥用通配符 `*`。
- [ ] 检查了 `toFQDNs`、L7 的陷阱（单条 egress 混用、L4 与 L7 重叠、apex 不含、musl 搜索路径）。
- [ ] 在运行手册里写明 L7 拒绝表现为 HTTP 403、DNS REFUSED，不会出现在丢包指标里。
- [ ] KCNP 区分了 `Admin`（不可覆盖的护栏）和 `Baseline`（默认姿态），每条策略给了唯一 priority。
- [ ] 把 `hubble_drop_total{reason="POLICY_DENIED"}` 陡增和 `CT: Map insertion failed` 接入了告警。

### 6.5 相关文章

- [Kubernetes存活检查与CPU内存限制实战：Liveness、Readiness、Startup与OOMKilled](/zh/posts/k8s-probes-and-resources-design/)
- [Kubernetes Gateway API实战设计：从Ingress-NGINX停用到HTTPRoute、流量切分、TLS与Envoy Gateway](/zh/posts/kubernetes-gateway-api-design/)
- [TLS 1.3、mTLS 与 cert-manager 实战设计：45 天有效期、ARI 更新、Spring Boot 热加载与 CoreDNS](/zh/posts/tls-mtls-cert-manager-production-design/)
- [GitOps 与 Argo CD 实战设计：ApplicationSet、Sync Wave、Secret 管理与安全加固](/zh/posts/gitops-argocd-production-design/)
- [SLO 与 Alerting 实战设计：错误预算、Multi-Burn-Rate、Prometheus 3.17 与 Alertmanager](/zh/posts/slo-alerting-burn-rate-alertmanager-design/)
- [结构化日志与指标实战设计：JSON日志、PII保护、AsyncAppender与高基数控制](/zh/posts/structured-logging-and-metrics-design/)

---

NetworkPolicy 的难处不在规则语法，而在“什么时候生效、在哪里能看到”。默认拒绝按方向开启，DNS 和 host 流量最先撞上，L7 拒绝以应答而非丢包的形式返回。先用 Hubble 看流量，从 egress 开始收紧，只给敏感流挂 L7，最后用 `Admin`/`Baseline` 护栏定下集群默认姿态——策略就会从事故源头变成设计工具。
