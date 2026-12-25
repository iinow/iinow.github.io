---
layout: post
title: "Kubernetes NetworkPolicy and Cilium eBPF in Production — Default Deny, ClusterNetworkPolicy, DNS/L7, and Hubble"
summary: "Cilium 1.20.6 in practice: per-direction default deny, DNS egress, ClusterNetworkPolicy tiers, toFQDNs and L7 pitfalls, and Hubble drop diagnosis."
image: /img/og/kubernetes-networkpolicy-cilium-ebpf-design-en.png
image_alt: "Kubernetes NetworkPolicy and Cilium eBPF in Production — Default Deny, ClusterNetworkPolicy, DNS/L7, and Hubble"
category: Dev
lang: en
ref: kubernetes-networkpolicy-cilium-ebpf-design
permalink: /en/posts/kubernetes-networkpolicy-cilium-ebpf-design/
---

<dl class="facts">
  <div><dt>Cilium</dt><dd>1.20.6</dd></div>
  <div><dt>CNP API</dt><dd class="long">v1beta1</dd></div>
  <div><dt>Layers</dt><dd class="long">L3·L4·L7</dd></div>
  <div><dt>Hubble metrics</dt><dd>:9965</dd></div>
</dl>

A NetworkPolicy is not finished the moment the YAML is applied. The instant you put a namespace into default deny, DNS queries to CoreDNS on port 53 stop and name resolution dies for every pod; narrow egress as well and external APIs, object storage, and monitoring scrapers drop one after another. The policy itself is a simple allowlist, but without knowing **which CNI enforces it, when default deny turns on, and where denied packets show up**, every rollout turns into an incident.

As of December 2026, the latest stable Cilium is `v1.20.6` (2026-12-17), and `v1.20.0` (GA 2026-07-29) began officially supporting the Kubernetes cluster-scoped policy API, **ClusterNetworkPolicy (KCNP)**. Upstream `network-policy-api` released `v0.3.1` (2026-11-19) and graduated `ClusterNetworkPolicy` to `v1beta1`. In other words, we are at the turning point between "namespaced NetworkPolicy only" and "platform teams declaring cluster guardrails in `Admin` and `Baseline` tiers".

This article is based on **Cilium 1.20.6 and `policy.networking.k8s.io/v1beta1` (network-policy-api v0.3.1)** and lays out the design decisions to settle before putting NetworkPolicy into production in six parts.

1. eBPF networking and where Cilium 1.20 stands — identity, netkit, and a comparison of policy formats
2. The tiered evaluation model — `Admin` → `NetworkPolicy` → `Baseline` and `Accept`, `Deny`, `Pass` in `ClusterNetworkPolicy`
3. Per-direction default deny in practice — DNS, kubelet probes, and namespace isolation YAML
4. `toFQDNs` and L7 DNS/HTTP policy design — five pitfalls, the trust boundary, and performance trade-offs
5. Hubble observability and drop diagnosis — `hubble observe`, metrics, `POLICY_DENIED` vs conntrack
6. A gradual rollout strategy and a 12-item production checklist

## 1. eBPF Networking and Where Cilium 1.20 Stands

### 1.1 Where policy is enforced — eBPF and identity

The Kubernetes NetworkPolicy object has no enforcement engine. The API server only stores the YAML; the CNI is what actually allows or drops packets. Cilium compiles policy into eBPF programs attached to each endpoint's (pod's) network device and a **per-endpoint BPF policy map**. When a packet arrives, the agent first looks up the peer IP in the ipcache to get its **security identity** (a number computed from labels), then makes a single lookup in the policy map keyed by identity, direction, protocol, and port to decide allow or drop. It is not a linear walk over iptables chains but a single map lookup, so the cost of a policy verdict does not explode as pods multiply.

Identities attach not only to pod labels but to reserved identities such as `host` (local node), `remote-node` (other nodes), `world` (outside the cluster), `cluster`, `health`, `init`, and `kube-apiserver`. In 1.20, the `cluster-mesh` entity was added so a policy can select every endpoint across a mesh more concisely. Service load balancing also runs in eBPF, so `kubeProxyReplacement=true` replaces kube-proxy, using socket-level load balancing and Maglev (including the `service.cilium.io/weight` annotation).

There are four policy formats: the standard `NetworkPolicy` (L3/L4), Kubernetes `ClusterNetworkPolicy` (cluster-scoped, L3/L4), the extended CRD `CiliumNetworkPolicy` (L3–L7), and `CiliumClusterwideNetworkPolicy` (the same spec without a namespace). They can coexist, but once nobody can trace which rule allows which traffic, unintended allows appear. The rule of thumb is not to mix formats without Hubble observability in place.

### 1.2 What matters operationally in Cilium 1.20 and 1.20.6

| Version | Date | Operationally relevant changes |
|---|---|---|
| `v1.20.0` | 2026-07-29 GA | Official KCNP support (`Admin` and `Baseline` tiers), `bpf.datapathMode=auto` (netkit on supported kernels, default stays veth), ICMPv6 Destination Unreachable on policy-denied IPv6 egress (IPv4 arrived in 1.19), the `cluster-mesh` policy entity, Gateway API v1.6.1, Kubernetes v1.36, Envoy v1.37.x |
| `v1.20.6` | 2026-12-17 | FQDN subsystem performance fix (stalls when many hostnames map to a single or few IPs), `TRACE_REASON_ENCRYPTED` distinction, reduced read permissions on `/var/run/cilium`, policy port-range validation (avoids Envoy NACKs), Hubble flow exporter no longer keeps stale L7 fields, netkit leftover `lxc*`/`tmp*` link fix |

The 1.20.0 release also fixed an issue where KCNP `matchExpressions` were ignored when selecting endpoints (`In` selected nothing and `NotIn` selected everything). KCNP is brand new, so in production it pays to **pin a patch release and track the known issues** alongside it.

Other 1.20 changes that touch policy:

- **Optimized BPF policy map encoding**: semantic wildcard identities for `remote-node` and `world` reduce policy-map pressure in large clusters.
- **Policy deny response** (`--policy-deny-response=icmp`, experimental): instead of silently dropping denied egress, Cilium returns ICMP Destination Unreachable so applications fail fast instead of timing out. It covers IPv4 and IPv6 egress pod traffic only, and ICMP ingress must be allowed for the error to arrive.
- **ConfigMap drift detection**: a metric reports how many config keys the agent has not yet applied, making a needed restart visible.
- **ztunnel identity management**: pod-to-pod traffic (including pods on the same node) can be encrypted with identities from an internal CA or SPIRE.
- **Upgrade cautions**: remove `kafka`, `l7`, and `l7proto` under `.spec.ingress[].toPorts[].rules` before upgrading, and empty `CiliumNetworkPolicy`/`CiliumClusterwideNetworkPolicy` objects (neither `spec` nor `specs`) are now rejected at admission. Legacy Mutual Auth is deprecated.

### 1.3 netkit and replacing kube-proxy

In 1.20, `bpf.datapathMode=auto` picks **netkit** (L3 mode) on nodes with kernel 6.8 or newer and eBPF host-routing, and falls back to veth otherwise. The default remains `veth`. Two cautions:

- netkit **requires eBPF host-routing** and is incompatible with `bpf.tproxy=true`. With `auto` and tproxy enabled, Cilium reverts to veth even where netkit is supported; with netkit set explicitly and tproxy on, the agent fails to start.
- On a cluster with existing veth pods, switching to `auto` where netkit is detected **makes the agent error out**, because the CNI cannot swap the device of an already created pod. Drain and replace nodes, or enable netkit only on newly joining nodes via per-node configuration. `cilium status` shows Device Mode (configured/operational).

### 1.4 Comparing policy formats

| Item | NetworkPolicy | ClusterNetworkPolicy | CiliumNetworkPolicy · CCNP |
|---|---|---|---|
| Scope | Namespace | Cluster | Namespace / cluster (CCNP) |
| Tiers | None | `Admin`, `Baseline` | None |
| Actions | Allowlist | `Accept`, `Deny`, `Pass` | Allow + `ingressDeny`, `egressDeny` |
| Default deny | Auto for selected direction | None (no implicit isolation) | Auto for selected direction (`enableDefaultDeny`) |
| L7 | No | No | HTTP, DNS |
| Peers | Pods, namespaces, CIDR | Pods, namespaces (ingress); + nodes, CIDR, domains (egress) | Pods, CIDR, entities, FQDNs |
| Version | `networking.k8s.io/v1` | `policy.networking.k8s.io/v1beta1` | `cilium.io/v2` |

All three select peers by label and evaluate against the **destination pod**, not the Service ClusterIP. What differs is who writes the rules (namespace owner or platform team), whether denial can be stated explicitly, and whether L7 is visible.

## 2. The Tiered Evaluation Model — ClusterNetworkPolicy with Accept, Deny, and Pass

### 2.1 From AdminNetworkPolicy to ClusterNetworkPolicy

Namespaced `NetworkPolicy`, written by namespace owners, cannot express the guardrails a platform team must guarantee: blocking the cloud metadata service (`169.254.169.254`), forbidding cross-tenant traffic, always allowing monitoring scrapes. The first answer was the `v1alpha1` pair `AdminNetworkPolicy` and `BaselineAdminNetworkPolicy`; the latest `v1alpha1` line stays maintained at `v0.1.7`.

Upstream merged the two into **a single CRD with a `tier` field**. `v0.2.0` (2026-04-21) introduced `v1alpha2` `ClusterNetworkPolicy`, renaming `Allow` to `Accept` and `ports` to `protocols`, and cut the per-rule and per-peer limits from 100 to 25. `v0.3.0` (2026-11-06) graduated it to `v1beta1`, now the **storage version**, while `v1alpha2` stays served for compatibility (identical schemas, so no conversion webhook). `v0.3.1` (2026-11-19) removed the `cnp` short name — `kubectl get cnp` no longer works; use `kubectl get clusternetworkpolicy`.

### 2.2 Evaluation order and priority

A connection walks through three tiers in order.

- **Admin tier**: rules set by cluster administrators that no other policy, including namespaced policies, can override. Once `Accept` or `Deny` makes a final decision, evaluation stops.
- **NetworkPolicy tier**: standard `NetworkPolicy` (and, in Cilium, `CiliumNetworkPolicy` and `CiliumClusterwideNetworkPolicy`) is evaluated here. A standard `NetworkPolicy` **always makes the final decision** for the pods it selects in that direction; only pods selected by no `NetworkPolicy` fall through to `Baseline`.
- **Baseline tier**: cluster defaults that a namespaced `NetworkPolicy` can override. Used to flip the cluster's default stance.

```mermaid
flowchart TB
  S["Connection · per direction"] --> A["Admin tier<br/>ClusterNetworkPolicy<br/>low priority first<br/>first match wins"]
  A -->|"Accept or Deny"| F1["Final decision"]
  A -->|"Pass or no match"| N["NetworkPolicy tier<br/>NetworkPolicy · CiliumNetworkPolicy"]
  N -->|"Standard NetworkPolicy<br/>selects this direction"| F2["Final decision"]
  N -->|"No policy<br/>selects the pod"| B["Baseline tier<br/>ClusterNetworkPolicy<br/>low priority first<br/>first match wins"]
  B -->|"Accept or Deny"| F3["Final decision"]
  B -->|"No match"| F4["Default allow<br/>(all pods may communicate)"]
```

Inside a tier, **lower `priority` wins** (0–1000), and inside one policy **the rule written first wins**. If two policies in the same tier share a priority and both match a connection, the result is undefined, so give broad policies unique priorities. A single policy allows up to 25 ingress and 25 egress rules.

One property matters a lot: **ClusterNetworkPolicy evaluates only its explicit rules and creates no implicit deny.** A `NetworkPolicy` flips its selected direction into default deny the moment it selects a pod, but a CNP `Deny` drops only traffic matching that rule. A connection that no tier allowed or denied is allowed by default (unless a standard `NetworkPolicy` selects the pod, in which case that tier's final decision applies).

### 2.3 The Admin tier — guardrails nobody can override

The two most common guardrails are blocking the metadata service and always allowing monitoring.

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

`subject.namespaces: {}` selects pods in every namespace (host-networked pods are not part of subject selection). At priority 10 this `Deny` wins even if a namespace policy tries to `Accept` it. `to.networks` targets entities outside the cluster, but **cluster-internal traffic is checked against the rule as well**, so denying `0.0.0.0/0` would block IPv4 pod-to-pod traffic too. When you need such a broad rule, put a `Pass` rule for pod traffic above it.

Next is an Admin policy that always allows monitoring scrapes and delegates pod-to-pod traffic to namespace policies.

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

`Accept` also covers replies and related ICMP, and ingress rules at the destination still apply separately. `Pass` skips the rest of the current tier and moves on to the next. An Admin-tier `Pass` declares "let the namespace owner decide this traffic"; since rule order is priority within a policy, put specific exceptions above a broad delegation.

### 2.4 The Baseline tier — flipping the cluster's default stance

The classic use of the Baseline tier is denying pod-to-pod traffic by default except what has been delegated. The official user story (Story 5) example is an ingress `Deny`.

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

Understand exactly what happens. In `v1beta1`, ingress peers can only select `namespaces` and `pods` (network CIDR peers exist only for egress), so the ingress denial here applies to **traffic coming from pods**. The egress side covers CIDRs too, blocking both pod-to-pod and outbound traffic. And as soon as a namespace owner creates any `NetworkPolicy` for a pod, that pod gets its final decision in the `NetworkPolicy` tier, so Baseline no longer applies to it. The result is a whitelist system: pods without a `NetworkPolicy` cannot talk to each other, and teams that need connectivity allow it with their own `NetworkPolicy`.

Because `v1beta1` ingress peers do not support CIDRs, "block all traffic entering from outside the cluster" is not expressible with a single Baseline CNP. Design that boundary together with Cilium formats such as `CiliumClusterwideNetworkPolicy` with `fromEntities: [world]` or with gateway-layer policy.

### 2.5 Turning KCNP on in Cilium 1.20 and its pitfalls

In Cilium 1.20, KCNP is **opt-in**. Turn on the agent flag `--enable-k8s-cluster-network-policy` (Helm `k8sClusterNetworkPolicy.enabled=true`) and install the CRD yourself. The `v0.3.1` CRD serves `v1alpha2` and `v1beta1` with identical schemas, so it works with Cilium 1.20, whose docs describe the `v1alpha2` implementation. (Per the 1.21 development docs, `k8sClusterNetworkPolicy.enabled` and CRD installation will default to on.)

- **For full conformance set `policyCIDRMatchMode=pods,nodes`**: the KCNP API requires CIDR rules to match pod and node IPs too. Cilium's default `ipBlock` does not match intra-cluster IPs, so set Helm `policyCIDRMatchMode={pods,nodes}` (Beta). With `pods` on, every pod matched by a CIDR rule gets one more identity, so watch identity pressure as well.
- **The Admin tier sits above `CiliumClusterwideNetworkPolicy`**: if your cluster guardrails were written as `CiliumClusterwideNetworkPolicy`, verify precedence before moving them to KCNP `Admin`.
- **Track known issues**: 1.20.0–1.20.1 had a regression where kubelet probes (`reserved:host`) were denied for pods with no ingress policy under `policyEnforcementMode=always` (#48444); 1.20.5 and later have an open bug where an Admin-tier `Pass` rule combined with a newly created identity puts a maximum-precedence `Deny` entry in the BPF policy map (#50859). Validate KCNP with real traffic before relying on it.

## 3. Per-Direction Default Deny in Practice

### 3.1 Default deny switches on per direction

Default deny is a **side effect**, not a policy. In the words of the Cilium docs:

- If any rule selects an endpoint and that rule has an ingress section, the endpoint goes into default-deny mode for ingress.
- If it has an egress section, the endpoint goes into default-deny mode for egress.

The two directions are independent. With only an ingress rule, a pod can still reach anywhere outbound; with only an egress rule, inbound traffic passes untouched. In standard `NetworkPolicy`, omitting `policyTypes` infers them from the rules present: any egress rule infers both Ingress and Egress, so "I only meant to narrow egress but ingress got blocked too" happens. Always spell out `policyTypes`.

`CiliumNetworkPolicy` and `CiliumClusterwideNetworkPolicy` have `enableDefaultDeny: {ingress: false, egress: false}` to turn the side effect off — handy when rolling out DNS visibility or audit policies cluster-wide first. But **this field does not apply to L7 rules**: an HTTP or DNS rule that does not include an L7 allow-all still drops traffic even when default deny is disabled.

### 3.2 DNS egress — the first thing to break

The first casualty of egress default deny is name resolution. CoreDNS usually runs in `kube-system` with `k8s-app: kube-dns`, and you must allow **both UDP 53 and TCP 53** — when responses grow large, DNS falls back to TCP.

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

`kubernetes.io/metadata.name` is a label Kubernetes adds to every namespace, so it pins the namespace by name. Putting `namespaceSelector` and `podSelector` in the same `to` item is an AND; splitting them into separate items makes it an OR that opens every namespace.

With **NodeLocal DNSCache** the story differs. Pod DNS queries go to a node-local address (for example `169.254.20.10`) answered by a hostNetwork DaemonSet, not to the `kube-dns` Service. A `namespaceSelector` rule alone will not allow it; allow the node CIDR with `ipBlock`, or in Cilium add a `toEntities: [host]`/`remote-node` rule.

### 3.3 kubelet probes and host/remote-node — a common misconception

You often hear "an ingress default deny blocks kubelet probes and pods fall into CrashLoopBackOff". In Cilium that is **not true by default**. The Cilium docs state that "in order for kubelet to run these health checks for each pod, by default, Cilium will always allow all ingress traffic from the local host to each pod" — the agent setting `allow-localhost=auto` resolves to always-allow on Kubernetes. Local probes from the `reserved:host` identity pass regardless of default deny.

Probes can still be lost in these cases:

- **Clusters with `allow-localhost=policy`**: the local host loses its exception and you need a policy allowing `fromEntities: [host]`.
- **`policyEnforcementMode=always` on early 1.20 builds**: regression #48444 denies probes to pods with no ingress policy. If you run global `always`, suspect it when probes fail.
- **Traffic from another node or hostNetwork pods**: a Prometheus or node-exporter or gateway controller running hostNetwork originates from the node (`reserved:host` or `reserved:remote-node`), not a pod. Standard `NetworkPolicy` `podSelector` and `namespaceSelector` cannot select hostNetwork pods; in Cilium policies handle them with `fromEntities: [host, remote-node]`.

### 3.4 Namespace isolation example

Starting with the `shop` namespace in default deny both ways, then opening only the flows that are needed.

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

With no rules and `policyTypes: [Ingress, Egress]`, every pod in `shop` is in default deny both directions. Adding `allow-dns-egress` from the previous section keeps DNS alive. NetworkPolicies form an allowlist by **union** across policies, so `default-deny-all` and `allow-dns-egress` together do not block DNS again.

Next, an ingress rule allowing only `storefront` into `orders-api` on port 8080, and an egress rule allowing only `orders-api` out to PostgreSQL 5432 in the `data` namespace.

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

The `podSelector` under `from` selects pods only in the same namespace (`shop`). To allow traffic from another namespace, add a `namespaceSelector` alongside it. Port `8080` is the **container port on the destination pod**: even if the Service accepts `80` and forwards to `8080`, the NetworkPolicy must say `8080`.

### 3.5 Pitfalls you will step on

| Pitfall | Symptom | Fix |
|---|---|---|
| CoreDNS 53 missing after egress default deny | Every name lookup fails (`no such host`) | Allow UDP and TCP 53 to `kube-dns`; include the NodeLocal DNSCache address if used |
| Using the Service port | Some connections refused or the wrong port opened | Use the destination pod's container port |
| `ipBlock` not matching pod IPs | Intra-cluster traffic is never allowed | Cilium ignores internal IPs by default; use `policyCIDRMatchMode` or pod selectors |
| Omitting `policyTypes` | Egress policy also blocks ingress | Always set `policyTypes` |
| hostNetwork pods not selected | Gateway or scraper traffic dropped | Use `host`/`remote-node` entities or the node CIDR |
| CNI does not implement policy | Policy applied, traffic still passes | Check CNI NetworkPolicy support first |

## 4. Designing toFQDNs and L7 DNS/HTTP Policy

### 4.1 When L7 policy is needed

L3/L4 policy only talks about "which IP and port". Real requirements are more specific: "this pod may reach only `api.stripe.com:443`", "even for the right host, allow only `GET /public`", "DNS may query only the domains we have vetted". `toFQDNs` and L7 DNS/HTTP rules answer that.

One premise matters: L7 policy goes through a node-local **Envoy** proxy (embedded in the agent or a DaemonSet) and the **DNS Proxy**. Traffic under L7 policy depends on agent availability and pays proxy overhead. So do not lift everything to L7; apply it to sensitive flows only.

### 4.2 How the DNS Proxy and toFQDNs work

A `toFQDNs` rule builds an L3 allow by domain name rather than an IP list. The thing that learns which IP a name maps to is the **DNS Proxy**. A DNS Proxy inside the agent intercepts pod egress DNS queries, reads IPs from responses, caches them respecting TTL, registers the IPs matching a `toFQDNs` selector in the ipcache as `fqdn:<name>` identities, and the L3 allow for those IPs (optionally with L4/L7) lands in the policy map.

```mermaid
sequenceDiagram
  participant P as Pod payments-api
  participant D as DNS Proxy (cilium-agent)
  participant K as CoreDNS kube-dns
  participant E as Envoy (cilium-agent)
  participant S as api.stripe.com
  P->>D: DNS query api.stripe.com 53/UDP
  D->>D: rules.dns matchName check
  D->>K: forward allowed query
  K-->>D: answer IP 198.51.100.7 TTL 60
  D->>D: cache fqdn, register IP as fqdn identity in ipcache
  D-->>P: return answer
  P->>E: HTTPS 443 to 198.51.100.7
  E->>E: toFQDNs match plus L4/L7 rules
  E-->>S: allowed connection
  S-->>P: response
```

Notice that two rules must exist **separately**. The DNS Proxy has to see the response to learn the IP, and `toFQDNs` needs learned IPs to know what to allow. The docs are blunt: "`toFQDNs` rules do nothing if there is no L7 DNS rule covering the endpoint."

### 4.3 Correct YAML vs broken YAML

A correct policy: intercept DNS queries to `kube-dns` only, allow only the names we want, then allow 443/TCP in a separate egress rule.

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

A broken variant allows L4 port 53 without `rules.dns`.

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

At first glance DNS passes and 443 looks open via `toFQDNs`. But with no L7 DNS rule the DNS Proxy never sees the response, so no IP is learned. Name resolution succeeds, and then the TCP connection is blocked by policy, ending in a timeout (`curl` exit 28) or a refused connection. The symptom reads "DNS works but nothing can get out", which makes the cause hard to find.

Another broken shape mixes `toFQDNs` with other L3 peers in one egress rule. A `toFQDNs` rule cannot contain other L3 peers such as `toEndpoints` or `toCIDRs`, so the DNS rule and the FQDN rule must be separate egress items.

### 4.4 L7 HTTP policy — denial is not a packet drop

HTTP rules attach to an L4 rule via `rules.http`, matching `method`, `path`, `host`, and `headers`. `method`, `path`, and `host` are extended POSIX regular expressions. Paths must start with `/`, and regexes are not implicitly anchored, so ending with `$` is safer.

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

L7 rules differ from L3/L4 in a crucial way: **a violation does not drop the packet; Cilium returns an application-protocol denial** — HTTP `403` or DNS `REFUSED`. So Hubble may show `http-request DROPPED` while the client received an HTTP 403, and packet drop metrics (`hubble_drop_total`) never count it. Hunting an L7 denial through drop alerts will never find it.

There is also a trap. If the same L4 rule (same port) exists both as an L4 rule and as an L7 rule in the policy, **the L7 rule has no effect**. Adding a plain 8080/TCP rule without `rules.http` to the example above instantly lets every request through instead of returning 403. Keep only the L7 rule on ports you want L7 on. L7 metrics (HTTP and so on) are emitted only for pods with L7 visibility enabled.

### 4.5 Five pitfalls

| Pitfall | Symptom | Fix |
|---|---|---|
| `toFQDNs` without `rules.dns` | DNS succeeds, the connection times out | Add the L7 DNS rule so the Proxy sees responses |
| Mixing `toFQDNs` with `toEndpoints`/`toCIDRs` in one egress rule | Policy not applied as intended | Split L3 peers into separate egress items |
| L4 and L7 rules on the same port | L7 ignored, everything allowed | Keep only the L7 rule |
| DNS `matchPattern: "*"` | Every response cached, more identities, agent load | Prefer `matchName`; use patterns only when needed |
| `*.example.com` excludes the apex, search domains not allowed | Queries for `example.com` refused, `svc.cluster.local.` lookups fail, musl images error | Add `matchName`, allow `*.*.svc.cluster.local.`, tune `ndots`/`nameError` |

Wildcards and search paths deserve a separate note. `*.github.com` matches `sub.github.com` but not `github.com` (add `matchName` for the apex). `toFQDNs.matchPattern` has a separate `**.cilium.io` prefix for cascaded subdomains. On Kubernetes with L7 DNS policy, queries of the form `service.namespace.svc.cluster.local.` must be allowed **explicitly**, for example with `*.*.svc.cluster.local.`, and clients that rely on the `/etc/resolv.conf` search list to complete short names must have those fully qualified names allowed too. Alpine/musl images treat DNS `REFUSED` as a general failure and stop walking the search list, so either set the agent option `--tofqdns-dns-reject-response-code=nameError` to return `NXDOMAIN` or tune `ndots` in the pod `dnsConfig`.

### 4.6 Trust boundary and performance trade-offs

- **Intercept cluster DNS only**: the Cilium docs strongly recommend intercepting DNS queries only toward the cluster DNS, such as `kube-dns`. Intercepting other resolvers widens the trust boundary so less-trusted DNS servers can influence the IPs `toFQDNs` learns.
- **Pods on a node share learned results**: IPs from responses seen by every pod managed by an agent are used for policy, so an IP learned from another pod's lookup on the same node is also allowed. When the TTL expires the cache entry goes and a new IP must be learned through another query. Services with frequent IP rotation (CDNs, clouds) show up as intermittent failures.
- **Many names per IP**: with a CDN, several domains may share an IP; that IP can receive labels from multiple `toFQDNs` selectors, and the allow follows the IP. If you need name-level isolation, FQDN policy alone is not enough.
- **Identity growth**: each combination of IPs matching a `toFQDNs` selector allocates an identity. Watch `identity_label_sources{type="fqdn"}` and `fqdn_selectors`. The 1.20.6 FQDN fix addresses stalls when many hostnames map to a few IPs.
- **Proxy overhead**: L7 policy passes through Envoy, adding latency and CPU, and an agent restart affects that L7 traffic. Scope L7 narrowly to flows that need it.

For debugging, `cilium-dbg fqdn cache list` shows learned names, TTLs, and IPs, and `cilium-dbg ip list | grep <IP>` shows the `fqdn:<name>` identity.

## 5. Hubble Observability and Drop Diagnosis

### 5.1 How Hubble is structured and the observe command

Hubble is embedded in each node's `cilium-agent` to observe local flows, and **Hubble Relay** aggregates every agent to show cluster-wide flows. Hubble UI and the `hubble observe` CLI see everything through the Relay, or, inside one agent, only that node's flows. That is why Hubble (Relay, UI, metrics) comes on before any policy: Hubble flows are the only evidence of what a policy blocked.

```bash
hubble observe --namespace shop --verdict DROPPED --since 1m
```

Output looks like this.

```
Oct 31 15:02:11.419: shop/storefront:51234 <> shop/orders-api-7c9d8b6f5-x2k4p:8080 Policy denied DROPPED (TCP Flags: SYN)
```

In JSON the same flow carries the reason code and policy name.

```bash
hubble observe --namespace shop --verdict DROPPED --since 1m -o json | \
  jq '{src: .source.pod_name, dst: .destination.pod_name, verdict, reason: .drop_reason_desc}'
```
```json
{"src":"storefront","dst":"orders-api-7c9d8b6f5-x2k4p","verdict":"DROPPED","reason":"POLICY_DENIED"}
```

A `policy-verdict:none INGRESS DENIED` line means "no rule allowed this flow", and the following `Policy denied DROPPED` line is the actual drop. In policy audit mode there is no drop; the verdict is `AUDITED`, and since 1.20 audit verdicts carry the responsible policy name (`--print-policy-names`).

### 5.2 Which node's agent to query

Policy violations are observed at **the node where the policy is enforced**. An ingress policy is judged by the agent on the destination pod's node; an egress policy by the agent on the source pod's node. So running `hubble observe` inside one node's agent will not show flows dropped on the other side. The Relay merges all nodes, but when looking directly at a specific node you have to pick the right pod.

```mermaid
flowchart TB
  C["Source pod<br/>node A"]
  D["Destination pod<br/>node B"]
  C --> E1{"Node A cilium-agent<br/>egress policy allows?"}
  E1 -->|"deny"| X1["DROPPED on node A<br/>drop_reason_desc POLICY_DENIED"]
  E1 -->|"allow"| T["Forward between nodes"]
  T --> E2{"Node B cilium-agent<br/>ingress policy allows?"}
  E2 -->|"deny"| X2["DROPPED on node B<br/>drop_reason_desc POLICY_DENIED"]
  E2 -->|"allow"| OK["FORWARDED<br/>delivered to destination"]
```

```bash
# Which node the pod is on
kubectl -n shop get pod -o wide
# Find the Cilium pod on that node and exec into it
kubectl -n kube-system get pod -l k8s-app=cilium -o wide
kubectl -n kube-system exec <cilium-pod-on-node> -c cilium-agent -- \
  hubble observe --verdict DROPPED --since 5m
```

`kubectl exec ds/cilium -- hubble observe` picks an arbitrary DaemonSet pod, so do not use it when the node matters.

### 5.3 Telling drop reasons apart

Not every drop is policy. Read `drop_reason_desc` first and decide where to look.

| `drop_reason_desc` (monitor string) | Meaning | Where to look |
|---|---|---|
| `POLICY_DENIED` (`Policy denied`, 133) | Policy did not allow the flow | The policy, selectors, and port for that direction |
| `POLICY_DENY` (`Policy denied by denylist`, 181) | Explicit `ingressDeny`/`egressDeny` rule | Deny rules and priority |
| `UNSUPPORTED_L3_PROTOCOL` (`Unsupported L3 protocol`, 139) | IPv6 on an IPv4-only cluster, etc. | The traffic and IP mode, not policy |
| `INVALID_SOURCE_IP` (`Invalid source ip`, 132) | Spoofed or malformed source IP | Routing, multihoming — not policy |
| `CT_MAP_INSERTION_FAILED` (`CT: Map insertion failed`, 155) | Conntrack map exhausted | `--conntrack-gc-interval`, `bpf-ct-global-*-max` |
| `STALE_OR_UNROUTABLE_IP` (`Stale or unroutable IP`, 151) | Stale destination such as a deleted pod IP | Endpoint cleanup, ipcache |

`CT: Map insertion failed` is resource exhaustion unrelated to policy. When `cilium-dbg monitor --type drop` shows it, the conntrack table is filling: lower `--conntrack-gc-interval` or raise `bpf-ct-global-tcp-max` and `bpf-ct-global-any-max` (dynamic GC interval `0` is the default).

### 5.4 Tracking drops with metrics — port 9965

Hubble metrics are exposed in Prometheus format on each agent's `:9965/metrics` (Helm `hubble.metrics.enabled`). The `drop` metric only has the default labels `reason` and `protocol`, so it does not tell you who was denied. Context options add source and destination labels.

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

`sourceContext=pod` adds `source` and `destination` labels in `namespace/pod` form (`namespace`, `workload`, `dns`, `ip`, and others are also possible). Per-pod labels multiply series fast, so on big clusters start with `namespace` and narrow when needed. The dynamic exporter (`hubble.metrics.dynamic.enabled=true`) lets you change the metric set without restarting agents.

Useful PromQL:

```promql
# Drop rate by reason
sum by (reason) (rate(hubble_drop_total[5m]))

# Policy-denied rate by destination from the shop namespace
sum by (destination) (
  rate(hubble_drop_total{reason="POLICY_DENIED", source=~"shop/.*"}[5m])
)

# Denied flows heading to world
sum by (verdict) (rate(hubble_flows_to_world_total[5m]))
```

`hubble_flows_processed_total` counts processed flows with `protocol`, `type`, `subtype`, and `verdict` labels, and `hubble_flows_to_world_total` counts non-reply flows whose destination identity includes `reserved:world`. The latter includes dropped flows only when the reason is `Policy denied`; the `any-drop` option counts all drops. L7 family metrics appear only for pods with L7 visibility on.

A drop spike usually lines up with error budget burn right after a deploy, so put it on the same dashboard as the burn-rate alerts from [SLO & Alerting in Production — Error Budget, Multi-Burn-Rate, Prometheus 3.17, and Alertmanager](/en/posts/slo-alerting-burn-rate-alertmanager-design/).

### 5.5 Policy debugging sequence

1. `cilium-dbg endpoint list` for the pod's endpoint ID and policy enforcement state.
2. `cilium-dbg endpoint get <id>` for the rule labels applied to it, then `cilium-dbg policy get <labels>` for the policy itself.
3. `hubble observe --pod <ns>/<pod> --verdict DROPPED --since 5m -o json` for `drop_reason_desc` and source/destination identities.
4. For FQDN policy, `cilium-dbg fqdn cache list` and `cilium-dbg ip list | grep <IP>` to confirm the IP was learned.
5. If Hubble is off, fall back to `cilium-dbg monitor --type drop` on the right node.

## 6. Gradual Rollout and Checklist

### 6.1 Five stages

```mermaid
flowchart TB
  S0["0. Observability first<br/>Hubble Relay · UI<br/>drop metrics"]
  S1["1. Egress default deny<br/>allow CoreDNS 53<br/>verify in audit mode"]
  S2["2. Default deny both ways<br/>add explicit allow rules"]
  S3["3. L7 for sensitive flows only<br/>DNS · toFQDNs<br/>HTTP method and path"]
  S4["4. Cluster guardrails<br/>Admin · Baseline CNP"]
  S0 --> S1 --> S2 --> S3 --> S4
```

- **Stage 0 — observe**: turn on Hubble and `drop`/`flow` metrics before writing policy. Applying default deny without knowing current flows only creates incidents.
- **Stage 1 — egress first**: egress default deny has a smaller blast radius than ingress. In one namespace, apply egress default deny plus the DNS allow, check unexpected drops in audit mode or Hubble, then enforce.
- **Stage 2 — both directions**: add ingress default deny and move service-to-service calls into explicit allow rules. Make policy pass code review like [GitOps & Argo CD in Production — ApplicationSets, Sync Waves, Secrets, and Security Hardening](/en/posts/gitops-argocd-production-design/) so every new dependency gets its rule.
- **Stage 3 — L7 only where it matters**: use `rules.dns`, `toFQDNs`, and `rules.http` only for flows that need name, method, or path narrowing, such as external payments or sensitive internal APIs.
- **Stage 4 — cluster guardrails**: enable KCNP (opt-in in 1.20), put metadata denial, monitoring accepts, and a delegation `Pass` in the Admin tier, and a default deny in the Baseline tier. Namespace policies should be tidy first so Baseline does not cut traffic nobody expected.

### 6.2 Policy audit mode

Cilium's policy audit mode keeps enforcing nothing while logging connections policy would have dropped. Helm `policyAuditMode=true` (agent `--policy-audit-mode=true`) applies to the whole daemon; per-endpoint configuration applies to that endpoint only. In audit mode Hubble records an `AUDITED` verdict, visible with `hubble observe --verdict AUDIT --print-policy-names`. As the docs warn, audit mode **covers L3/L4 policy only** — L7 rules still act — and while it is on no policy is enforced, so it is not a production setting. Use it as a temporary window while onboarding a namespace.

### 6.3 Incident response

| Symptom | Common cause | Response |
|---|---|---|
| DNS fails namespace-wide right after default deny | CoreDNS egress not allowed, NodeLocal DNSCache missed | Allow UDP/TCP 53 to `kube-dns`, and the node-local DNS address too |
| HTTP 403 rising while drop metrics stay 0 | L7 violations are not packet drops | Check Hubble HTTP flows and `rules.http` regexes |
| Connections fail only from new pods | KCNP `Pass` and new identities (#50859, 1.20.5+) | Check for a patch release; work around with an explicit `Deny` rule if needed |
| `CT: Map insertion failed` | Conntrack map exhaustion | Lower `--conntrack-gc-interval`, raise `bpf-ct-global-*-max` |
| Latency and CPU up after L7 | More traffic through Envoy | Keep L7 to sensitive flows; narrow ports and paths |
| Restart loop from probe failures | `allow-localhost=policy`, `policyEnforcementMode=always` | Allow `fromEntities: [host]`, review the global mode |

### 6.4 A 12-item production checklist

- [ ] Confirmed the policy formats and versions the CNI supports (Cilium 1.20.6; KCNP needs `k8sClusterNetworkPolicy.enabled=true` and CRD `v0.3.1`).
- [ ] Turned on Hubble Relay and `drop`/`flow` metrics before default deny.
- [ ] Allowed CoreDNS 53/UDP and TCP (plus the NodeLocal DNSCache address if used) before namespace default deny.
- [ ] Verified the implicit kubelet probe allowance (`allow-localhost=auto`) and checked probes under `policyEnforcementMode=always` and `allow-localhost=policy`.
- [ ] Handled hostNetwork pods and monitoring scrapers with `host`/`remote-node` entities or Admin `Accept` rules.
- [ ] Confirmed NetworkPolicy ports are destination pod container ports, not Service ports.
- [ ] Used `policyTypes` and `enableDefaultDeny` so only the intended direction is locked.
- [ ] Prefer `matchName` for FQDN policy, scoped `rules.dns` to cluster DNS only, and avoided wildcard `*` overuse.
- [ ] Checked the `toFQDNs`/L7 pitfalls (mixed egress rule, L4 and L7 overlap, apex excluded, musl search path).
- [ ] Noted in the runbook that L7 denials are HTTP 403/DNS REFUSED and never appear in packet drop metrics.
- [ ] Separated KCNP `Admin` (non-overridable guardrails) from `Baseline` (default stance) and gave every policy a unique priority.
- [ ] Wired alerts for spikes in `hubble_drop_total{reason="POLICY_DENIED"}` and for `CT: Map insertion failed`.

### 6.5 Related posts

- [Kubernetes Probes & Resource Limits in Practice: Liveness, Readiness, Startup, CPU Throttling, OOMKilled & Spring Boot 4](/en/posts/k8s-probes-and-resources-design/)
- [Kubernetes Gateway API in Production: From Ingress-NGINX Retirement to HTTPRoute, Canary, TLS, and Envoy Gateway](/en/posts/kubernetes-gateway-api-design/)
- [TLS 1.3, mTLS & cert-manager in Production — 45-Day Certs, ARI Renewal, Spring Boot Hot Reload & CoreDNS](/en/posts/tls-mtls-cert-manager-production-design/)
- [GitOps & Argo CD in Production — ApplicationSets, Sync Waves, Secrets, and Security Hardening](/en/posts/gitops-argocd-production-design/)
- [SLO & Alerting in Production — Error Budget, Multi-Burn-Rate, Prometheus 3.17, and Alertmanager](/en/posts/slo-alerting-burn-rate-alertmanager-design/)
- [Structured Logging and Metrics in Practice: JSON Logs, PII Masking, AsyncAppender, and Cardinality](/en/posts/structured-logging-and-metrics-design/)

---

The hard part of NetworkPolicy is not the rule syntax but "what switches on when, and where do I see it". Default deny turns on per direction, DNS and host traffic break first, and L7 denials come back as responses rather than drops. Look at flows in Hubble first, narrow egress first, lift only sensitive flows to L7, and finish with `Admin`/`Baseline` guardrails — then policy stops being an incident source and becomes a design tool.
