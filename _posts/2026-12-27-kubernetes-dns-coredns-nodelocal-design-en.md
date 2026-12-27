---
layout: post
title: "Kubernetes DNS & CoreDNS in Production: ndots:5, conntrack Races, NodeLocal DNSCache, and JVM TTL"
summary: "Kubernetes DNS in depth: ndots:5 query amplification, the conntrack UDP race, glibc vs musl, a CoreDNS 1.15 Corefile, NodeLocal DNSCache 1.27, and JVM TTLs."
image: /img/og/kubernetes-dns-coredns-nodelocal-design-en.png
image_alt: "Kubernetes DNS & CoreDNS in Production: ndots:5, conntrack Races, NodeLocal DNSCache, and JVM TTL"
category: Dev
lang: en
ref: kubernetes-dns-coredns-nodelocal-design
permalink: /en/posts/kubernetes-dns-coredns-nodelocal-design/
---

<dl class="facts">
  <div><dt>CoreDNS</dt><dd>1.15.0</dd></div>
  <div><dt>NodeLocal DNS</dt><dd class="long">1.27.1</dd></div>
  <div><dt>Default ndots</dt><dd>5</dd></div>
  <div><dt>JVM TTL</dt><dd class="long">30<small>s</small></dd></div>
</dl>

A single outbound API call from a Kubernetes Pod passes through five layers: the resolver inside the container, the node's conntrack, CoreDNS, the upstream DNS server, and finally the JVM's address cache and HTTP connection pool. If any one layer disagrees with the others, the symptoms look the same: "it occasionally stalls for five seconds", "traffic still goes to old Pods after a rolling update", "we switched to Alpine and now we get `EAI_AGAIN` at peak". Those incidents last anywhere from a few seconds to tens of minutes. When all five layers agree, DNS becomes boring infrastructure.

The baseline for this article is **CoreDNS 1.15.0** (2026-10-21), **Kubernetes 1.38** (2026-12-16, whose addon manifests pin `coredns:v1.15.0` and `k8s-dns-node-cache:1.27.1`), the **NodeLocal DNSCache 1.27.1** image, and **OpenJDK 25/26** (the default you get after JDK 24 removed the Security Manager). CoreDNS 1.15.0 ships DNS-over-QUIC upstreams (`quic://`), opt-in JSON query logs via `-log-format=json`, SERVFAIL caching when an upstream fails without a response, and security fixes built on Go 1.27.3. NodeLocal DNSCache has moved to the `kubernetes-sigs/node-local-dns` repository and now has tags up to `1.27.2`, but the newest image promoted to the registry is still `1.27.1` (Section 5).

The article walks through: Section 1, how kubelet builds `/etc/resolv.conf` and how `ndots:5` multiplies queries; Section 2, the conntrack UDP race and the Linux kernel changes that fixed it; Section 3, the difference between glibc and Alpine's musl; Section 4, a production Corefile and metrics for CoreDNS 1.15; Section 5, how NodeLocal DNSCache works and where its releases are; Section 6, JVM DNS caching, keep-alive traps, and a 12-point checklist. For termination ordering see [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/), for timeouts and pools see [Timeouts and Connection Pools](/en/posts/timeout-and-connection-pool-design/), for gRPC's DNS-based load balancing see [gRPC in Production](/en/posts/grpc-production-design/), and for locking down DNS egress see [Kubernetes NetworkPolicy and Cilium](/en/posts/kubernetes-networkpolicy-cilium-ebpf-design/).

1. Pod DNS lookup path and the `ndots:5` explosion — what kubelet writes, search-domain amplification, how to cut it
2. The conntrack UDP race and Linux kernel changes — one 5-tuple, 4.7, 4.19, 5.6, 5.10, and the counters
3. glibc vs Alpine musl — resolver options, search fallback, search length limits, TCP fallback
4. Designing a production Corefile for CoreDNS 1.15 — what changed, `forward`, `cache`, `kubernetes`, metrics
5. NodeLocal DNSCache architecture and release status — NOTRACK, `kube-dns-upstream`, 1.27.x tags and promotion
6. JVM DNS caching and keep-alive traps, plus a 12-point production checklist

## 1. Pod DNS lookup path and the `ndots:5` explosion

### 1.1 The `/etc/resolv.conf` kubelet writes for every Pod

A Pod with the default `dnsPolicy: ClusterFirst` (the default when you omit it) gets a file like this from kubelet:

```
nameserver 10.96.0.10
search default.svc.cluster.local svc.cluster.local cluster.local
options ndots:5
```

- `nameserver` is the ClusterIP of the Service named `kube-dns`. It is kubelet's `--cluster-dns` value, not the IP of a CoreDNS Pod.
- `search` lists `<pod namespace>.svc.<cluster-domain>`, `svc.<cluster-domain>`, and `<cluster-domain>`, followed by any search domains from the node's `/etc/resolv.conf`.
- `options ndots:5` comes from kubelet's `defaultDNSOptions`. Five is simply the cluster default.

The merge rules for `dnsPolicy` and `dnsConfig` are visible in kubelet's `appendDNSConfig` and `mergeDNSOptions`.

| Field | How it is merged | Limit |
|---|---|---|
| `dnsConfig.nameservers` | **Appended after** the policy's list (duplicates removed) | At most 3; extras are dropped |
| `dnsConfig.searches` | **Appended after** the base list (duplicates removed) | At most 32 entries and 2,048 characters total. Entries longer than 253 characters are dropped; if the total exceeds 2,048 characters, entries are trimmed **from the end** |
| `dnsConfig.options` | Overwritten by name — the Pod's value wins | `ndots: "2"` replaces the node's `ndots:5` |

When the search list exceeds the limits, kubelet logs a warning and records a Warning event `DNSConfigForming` ("Search Line limits were exceeded, some search paths have been omitted…") on the Pod. Note that the host search domains appended at the end are the first to be cut. Also, `ndots` in `dnsConfig.options` must be a string, not a number.

| `dnsPolicy` | nameserver | search | When to use |
|---|---|---|---|
| `ClusterFirst` (default) | kube-dns ClusterIP only | Cluster search domains + node search domains | Normal Pods |
| `ClusterFirstWithHostNet` | Same | Same | Pods with `hostNetwork: true` |
| `Default` | Node's resolv.conf | Node's resolv.conf | When you need the node resolver as-is |
| `None` | `dnsConfig` only | `dnsConfig` only | When you must control the search list order (Section 1.4) |

### 1.2 How `ndots:5` turns one call into eight queries

In `resolv.conf(5)`, `ndots:n` means: if a name has fewer than n dots, **try it with each search domain appended first**; if it has n or more dots, try it as an absolute name first. The default is 1, but Kubernetes raises it to 5 so that short service names like `order-service` or `order-service.default` reach `order-service.default.svc.cluster.local` in a few tries.

The cost shows up on external names. `api.example.com` has two dots, fewer than five. While sending A and AAAA together, the Pod resolver tries:

| Step | Query name (A and AAAA each) | Answered by | Result |
|---|---|---|---|
| 1 | `api.example.com.default.svc.cluster.local` | CoreDNS `kubernetes` plugin (authoritative) | NXDOMAIN |
| 2 | `api.example.com.svc.cluster.local` | CoreDNS `kubernetes` plugin (authoritative) | NXDOMAIN |
| 3 | `api.example.com.cluster.local` | CoreDNS `kubernetes` plugin (authoritative) | NXDOMAIN |
| 4 | `api.example.com.` | CoreDNS `forward` → upstream DNS | Real answer |

That is **eight queries** (four names × A and AAAA), and the first three names (six queries) are guaranteed NXDOMAIN because `cluster.local` is authoritative. `s3.ap-northeast-2.amazonaws.com` (three dots) and `api.stripe.com` (two dots) walk the search path too. Fill `dnsConfig.searches` with 30 domains and you reach 31 names × 2 = 62 queries (66 at the theoretical 32-domain limit). Only names with five or more dots, like `a.b.c.d.e.example.com`, go straight to an absolute query.

One easy misunderstanding: those six NXDOMAINs never leave the cluster, because the `kubernetes` plugin answers them authoritatively. **They do not hit your upstream DNS**, so provider bills and public resolver rate limits do not grow. The cost is CoreDNS QPS and the Pod's resolution latency. If Pods look up external names thousands of times per second, this amplification decides how many CoreDNS replicas and how much CPU you need.

### 1.3 The full lookup path

```mermaid
flowchart TB
  APP["Application<br/>getaddrinfo()"] --> RES["/etc/resolv.conf<br/>ndots:5 · 3 search domains"]
  RES -->|"fewer than 5 dots"| SRCH["Expand search domains<br/>ns.svc.cluster.local → svc → cluster.local"]
  SRCH -->|"NXDOMAIN"| NEXT["Try the next candidate"]
  NEXT --> SRCH
  SRCH -->|"name matched"| DNS["kube-dns ClusterIP<br/>10.96.0.10:53"]
  RES -->|"5+ dots or FQDN"| DNS
  DNS --> KP["kube-proxy DNAT<br/>picks a CoreDNS Pod"]
  KP --> CD["CoreDNS 1.15.0"]
  CD -->|"cluster.local · in-addr.arpa"| K8S["kubernetes plugin<br/>Service · EndpointSlice · Pod"]
  CD -->|"other domains"| FWD["forward /. etc/resolv.conf"]
  FWD --> UP["Node upstream DNS"]
  UP --> EXT["External authoritative server"]
```

### 1.4 Cutting it down — FQDNs, `ndots`, search lists

| Approach | How | Benefits and caveats |
|---|---|---|
| Trailing-dot FQDN | Keep the final `.`: `api.example.com.` | Skips the search list entirely, so it is the most reliable. HTTP `Host` and TLS SNI must still use the bare name, and a config layer that strips the dot defeats it |
| Lower `ndots` | `dnsConfig.options` with `ndots: "2"` | No code change; kubelet overwrites the default 5. Names with 0–1 dot (like `api`) still search. glibc falls back to the search list on an NXDOMAIN absolute query; musl does not |
| `.` as the first search entry | KEP-4427 (RelaxedDNSSearchValidation), GA in K8s 1.34, allows `.` in `searches`. Because entries are appended, use `dnsPolicy: None` and spell out the list | External names always go absolute first. You must specify nameserver and search list yourself, and short service names move to later candidates |
| `autopath @kubernetes` | CoreDNS plugin, requires `pods verified` | The server performs the search the client would repeat. It does not work alongside NodeLocal DNSCache because the source IP becomes node-local-dns (Section 4.5); misreads the namespace when a Pod IP is reused, has no Windows Pod support, and gains nothing when the final answer is NXDOMAIN |
| NodeLocal DNSCache | Section 5 | Removes DNAT and conntrack from the Pod→DNS hop and adds a per-node cache. It does not reduce the `ndots:5` amplification itself |

A `dnsConfig` example:

```yaml
spec:
  dnsPolicy: ClusterFirst
  dnsConfig:
    options:
      - name: ndots
        value: "2"
```

`ndots: "2"` leaves cluster names alone. `order-service.default` (one dot) and `order-service` (zero dots) are both below 2, so they still search and match on the first candidate. `api.example.com` (two dots) is at or above 2, so the absolute query goes first and, since it does not return NXDOMAIN, the search list is never retried. Dropping to `ndots: "1"` makes `order-service.default` go absolute first and fail, so 2 is the usual safe floor for teams that use `service.namespace` shorthands. Teams that call external APIs heavily should pair this line with FQDNs and check that musl's limits from Section 3 do not stack on top — the image choices are in [Spring Boot Docker Image Optimization](/en/posts/spring-boot-docker-image-optimization/).

## 2. The conntrack UDP race and Linux kernel changes

### 2.1 Two queries with the same 5-tuple, sent to different CoreDNS Pods

When resolving one name, both glibc and musl send the A and AAAA queries **at the same time**. glibc has done so by default since 2.9 (the `single-request` option disables it), and both queries share **one UDP socket**. That means the source IP, source port, destination (ClusterIP), destination port 53, and protocol are all identical.

kube-proxy's iptables mode DNATs traffic to ClusterIP:53 across the CoreDNS endpoints with a random rule (`-m statistic --mode random --probability …`). The two packets are not yet confirmed in conntrack, so each evaluates the rule independently: the A query can land on CoreDNS Pod A and the AAAA query on CoreDNS Pod B. The two conntrack entries then share the original tuple and differ only in the reply tuple.

The sequence looks like this.

```mermaid
sequenceDiagram
    participant Pod as Pod resolver
    participant KP as kube-proxy DNAT
    participant CT as nf_conntrack
    participant A as CoreDNS Pod A
    participant B as CoreDNS Pod B
    Pod->>KP: A query api.example.com (same socket, same 5-tuple)
    KP->>CT: unconfirmed entry 1, then DNAT to A
    Pod->>KP: AAAA query (same socket, same 5-tuple)
    KP->>CT: unconfirmed entry 2, then DNAT to B
    CT-->>CT: entry 1 confirms first
    CT-->>CT: entry 2 clashes on confirm, dropped before 5.6
    A-->>Pod: A answer arrives
    Pod->>Pod: wait for AAAA, retry after the 5s timeout
    Note over CT: 5.6+ absorbs the clash via clash_resolve, reply direction only for 1s
```

conntrack creates an unconfirmed entry when the first packet passes `NF_IP_PRI_CONNTRACK` (-200), applies DNAT at -100, and only inserts the entry into the table at the last hook, `__nf_conntrack_confirm()`. When both packets reach that point almost simultaneously, one sees a clash and calls `nf_ct_resolve_clash()`. If it drops the packet, the client waits out `timeout` (five seconds by default in glibc) and retries. That was the real cause behind the long-familiar "Kubernetes DNS stalls for five seconds" reports.

### 2.2 Since when the kernel resolves the clash

| Kernel | Change | Effect |
|---|---|---|
| 4.7 | Merges a same-tuple clash when no NAT is involved | Paths without DNAT |
| 4.19 | Merges clashes whose DNAT result is also identical | Both packets went to the same CoreDNS Pod |
| 5.6 | `6a757c07e51f` "netfilter: conntrack: allow insertion of clashing entries" | When only the original direction clashes and the reply direction is unique, the loser is inserted in the **reply direction only**, tagged `IPS_FIXED_TIMEOUT \| IPS_NAT_CLASH`, and expires after **one second**. Hidden from `conntrack -L`; no `drop` |
| 5.10 | Dedicated `clash_resolve` counter | `insert_failed` now increments only when a clash cannot be resolved and the packet is actually dropped |

Distribution kernels backport these changes, so `uname -r` alone is not proof — read the counters below. Note that TCP does not set `allow_clash` and is not merged this way.

### 2.3 If you run 5.6 or newer, is the race over? Two things remain

The kernel drop is gone on 5.6+, yet NodeLocal DNSCache still has two reasons to exist.

1. **Conntrack table capacity.** Even a UDP DNS entry that received an answer stays in the table for `nf_conntrack_udp_timeout` (default 30 seconds). Flows with traffic in both directions use `nf_conntrack_udp_timeout_stream` (default 120 seconds). On a node sending many queries per second, the table fills with "the last 30 seconds of queries"; as it approaches `nf_conntrack_max`, `early_drop` and insert failures begin. Tens of thousands of DNS entries per busy node is a real conntrack tax.
2. **The DNAT and clash-resolution work itself.** Every query still creates a conntrack entry, evaluates the NAT rules, and on a clash creates one extra hidden entry that lives for a second. The NodeLocal DNSCache documentation's claim that it "helps reduce conntrack races and avoids UDP DNS entries filling up the conntrack table" points at exactly these two things.

### 2.4 Diagnosing with `conntrack -S` and `/proc/net/stat/nf_conntrack`

With conntrack-tools installed you get per-CPU statistics directly.

```bash
sudo conntrack -S
# cpu=0  found=... insert_failed=0 drop=0 early_drop=0 error=0 search_restart=0 clash_resolve=0
# cpu=1  ...
sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max
sysctl net.netfilter.nf_conntrack_udp_timeout net.netfilter.nf_conntrack_udp_timeout_stream
```

Without the tools, the first line of `/proc/net/stat/nf_conntrack` is the column header. Kernel 5.10 and newer include a `clashres` column.

```bash
head -1 /proc/net/stat/nf_conntrack
# entries  clashres  found  new  invalid  ignore  delete  chainlength  insert  insert_failed  drop  early_drop  icmp_error ...
```

| Counter | Meaning on 5.10+ | Meaning before 5.10 |
|---|---|---|
| `clash_resolve` (`clashres`) | Clashes **resolved** by merge or reply-only insertion | Does not exist |
| `insert_failed` | Increments only when a clash cannot be resolved and the packet is **dropped** | Also counted clashes that were merged without a drop |
| `drop` | Packets dropped by conntrack | Same |
| `early_drop` | Times an older entry was evicted because the table was full | Same |

If `clash_resolve` climbs steadily while `insert_failed` stays flat, the kernel is resolving the race for you. If `insert_failed` rises alongside DNS timeouts even on 5.10+, look elsewhere for the cause: upstream failure, a full `nf_conntrack_max`, or packet loss. Also check `dmesg -T | grep -i conntrack` for "table full" messages.

### 2.5 When resolver options still make sense

glibc offers options to avoid the race:

- `options single-request`: waits for the A answer before sending AAAA. Costs one round trip, eliminates the same-5-tuple clash.
- `options single-request-reopen`: closes the socket and opens a new one before the second query, so the source port differs.
- `options use-vc`: sends DNS only over TCP; the handshake serializes the flow.

On kernel 5.6 or newer (or a backport), these options are no longer needed to prevent drops and mostly add latency and queries. Their real use is older kernels, or middleboxes that drop A or AAAA alternately. Conversely, **Alpine's musl ignores all three options**, which is the next section.

## 3. glibc vs Alpine musl — resolver traps

### 3.1 Same resolv.conf, different resolver

The component that resolves names inside a Pod depends on the language and runtime. The JVM (`InetAddress`), Python, Node's `dns.lookup`, and most C programs call libc's `getaddrinfo()`. A statically linked Go binary bypasses libc and reads `/etc/resolv.conf` itself. gRPC C-core and Node's `dns.resolve` use c-ares. So the first question is "which resolver handles this Pod's DNS?", and when the base image is Alpine, the answer involves musl instead of glibc.

### 3.2 glibc defaults and options

- Defaults: `ndots` 1 (silently capped at 15), `timeout` 5 seconds (RES_TIMEOUT, capped at 30), `attempts` 2 (RES_DFLRETRY, capped at 5).
- Search list length: glibc 2.25 and earlier limited it to six domains and 256 characters; since 2.26 there is no limit. glibc 2.28 is known to `abort()` on search paths longer than 255 characters, which is why kubelet drops entries above 253 characters (`DNS1123SubdomainMaxLength`).
- Parallel A and AAAA lookups have been the default since 2.9, controlled by `single-request`, `single-request-reopen` (2.9+), and `use-vc` (2.14+).
- `no-aaaa` (2.36+) turns AAAA queries into A queries, a diagnostic option for IPv6-less environments. It is incompatible with EDNS0 and DNSSEC validation, so do not make it a production default.
- When a candidate name returns SERVFAIL or times out, glibc still tries the next candidate and the next nameserver.

### 3.3 musl (Alpine) — what is different

| Aspect | glibc (Debian, Ubuntu, Distroless) | musl (Alpine) |
|---|---|---|
| Options read | `ndots`, `timeout`, `attempts`, `single-request`, `single-request-reopen`, `use-vc`, `rotate`, `no-aaaa`, `edns0`, and more | **Only `ndots`, `timeout`, `attempts`**; the rest are ignored |
| A and AAAA queries | Parallel since 2.9 on one socket, with sequential options available | Parallel on one socket; no sequential option |
| Name with `ndots` or more dots | Absolute query first, then **falls back** to the search list | Absolute query only, **no fallback** |
| Failure other than NXDOMAIN | Records it and continues to the next candidate or server | Returns `EAI_AGAIN` immediately on the first timeout or SERVFAIL |
| Search list length | Unlimited since 2.26 (mind the 2.28 255-character bug) | **A `search` line longer than 256 characters is ignored entirely** |
| DNS over TCP | Supported | **Only from musl 1.2.4 (Alpine 3.18)**. Older images fail on responses over 512 bytes |
| EDNS0 | `edns0` option | Unsupported (queries carry no EDNS0; large answers rely on the TC bit and TCP fallback) |
| Multiple nameservers | Tried in order | Up to 3 are queried **in parallel**, first response wins |
| DNSSEC AD bit | `trust-ad` option (off by default) | Always set |

Three common Alpine failures:

1. **A long `search` line is discarded.** The default three domains (`default.svc.cluster.local svc.cluster.local cluster.local`) are about 55 characters, leaving room. But add a few corporate domains through `dnsConfig.searches` and the line passes 256 characters — musl then throws the whole `search` line away and returns NXDOMAIN for short names like `order-service`. This is a musl-only limit unrelated to kubelet's 2,048-character cap.
2. **It stops on any non-NXDOMAIN failure.** If one UDP query disappears to the conntrack race (Section 2) or packet loss, musl has no `single-request*` fallback and immediately returns `EAI_AGAIN`. A single failed candidate ends the whole search, making Alpine more fragile than glibc here.
3. **Old Alpine images fail on large answers.** Before musl 1.2.4 (Alpine 3.18) there is no DNS-over-TCP fallback, so a Headless Service with many Pod IPs or a TXT/SRV answer over 512 bytes is truncated and treated as a failure. Check `ldd --version` in the container.

```
$ ldd --version | head -1
musl libc (x86_64) 1.2.4
$ cat /etc/alpine-release
3.18.12
```

### 3.4 Diagnostic commands

```bash
# The resolv.conf the Pod actually received, and the search line length
kubectl exec deploy/api -- cat /etc/resolv.conf
kubectl exec deploy/api -- sh -c 'awk "/^search /{print length(\$0)}" /etc/resolv.conf'
# Resolve the same name through the OS resolver
kubectl exec deploy/api -- getent hosts api.example.com
# Which libc (musl on Alpine)
kubectl exec deploy/api -- ldd --version
# Did kubelet truncate the search list
kubectl get events --field-selector reason=DNSConfigForming
```

If `getent hosts` works but the application fails, the application is probably using its own resolver — Go's pure-Go resolver, c-ares, or Netty's TTL-aware resolver. Pairing CoreDNS query logs (`log . { class denial error }`, or `-log-format=json` in 1.15) with the query names and RCODEs shows exactly where it stops.

### 3.5 Choosing a base image

If you call external domains heavily on Alpine, apply three things together: trailing-dot FQDNs or `ndots: "2"`, keep the `search` line under 256 characters, and enable NodeLocal DNSCache where you can (Section 5). If changing code or configuration is hard on a legacy service, moving to a glibc-based Debian slim, Distroless, or Chainguard image is faster. Image size, layering, and AOT cache choices are tabulated in [Spring Boot Docker Image Optimization](/en/posts/spring-boot-docker-image-optimization/).

## 4. Designing a production Corefile for CoreDNS 1.15

### 4.1 Reading the default Corefile

The default Corefile installed by Kubernetes (and pinned by the addon manifest) is:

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

- `errors` logs errors; `health` serves `:8080/health`; `ready` serves `:8181/ready`. `lameduck 5s` marks the server unhealthy and waits five seconds before shutdown.
- `kubernetes cluster.local in-addr.arpa ip6.arpa` answers authoritatively for cluster records (Services, EndpointSlices, Pods). `pods insecure` is the kube-dns compatibility mode that returns an A record for any IP embedded in the query name without verifying it; combined with wildcard TLS certificates it is abusable, so `pods disabled` is preferable when you do not use Pod records. `ttl 30` caps response TTL (0–3600, default 5). `fallthrough in-addr.arpa ip6.arpa` passes those reverse zones to the next plugin (`forward`) when this plugin has no answer.
- `prometheus :9153` exposes `/metrics`. `cache 30` caches answers for up to 30 seconds (a shorter record TTL wins). `forward . /etc/resolv.conf` sends out-of-cluster names to the node's upstream.
- `loop` probes for a forwarding loop at startup with a random HINFO query and halts the process if it sees the query more than twice. `reload` picks up Corefile changes every 30 seconds (±15s jitter) without dropping queries, and `loadbalance` shuffles A, AAAA, and MX records.

The order in the Corefile is not the execution order. That is fixed by CoreDNS's `plugin.cfg`; for the request path it is `errors` → `log` → `loadbalance` → (`rewrite`, `autopath`) → `cache` → `hosts` → `kubernetes` → `forward` → response. Because `cache` wraps both `kubernetes` and `forward`, answers from both are cached.

```mermaid
flowchart TB
  Q["DNS query :53"] --> ERR["errors · log"]
  ERR --> LB["loadbalance"]
  LB --> CACHE{"cache hit?"}
  CACHE -->|"yes"| ANS["Return response"]
  CACHE -->|"no"| K8S{"kubernetes zone?<br/>cluster.local · in-addr.arpa"}
  K8S -->|"yes"| KANS["Service · EndpointSlice lookup<br/>else NXDOMAIN, fallthrough"]
  KANS --> ANS
  K8S -->|"no"| FWD["forward /. etc/resolv.conf"]
  FWD --> UP["Upstream DNS"]
  UP --> ANS
```

### 4.2 Baseline versions — CoreDNS 1.15.0 and Kubernetes 1.38

| Component | Version | Date | Why it matters here |
|---|---|---|---|
| Kubernetes | `1.38` | `2026-12-16` | Addon manifests pin `coredns:v1.15.0` and `k8s-dns-node-cache:1.27.1` |
| CoreDNS | `1.15.0` | `2026-10-21` | Go 1.27.3. DoQ upstreams, JSON logs, SERVFAIL caching, stale and panic fixes, seven CVEs |
| Previous CoreDNS | `1.14.7` | `2026-08-19` | Go 1.26.6. `az-pinned` topology-aware headless Services (#8388), stale `prefer_positive` (#8378), ACME DNS-01 (#8310), HTTP/2 forwarding |
| NodeLocal image | `1.27.1` | `2026-09-24` | Tag 1.27.2 (09-30) is not yet promoted to the registry (Section 5.4) |

The CoreDNS 1.15.0 release notes touch this article in these places:

- **DNS-over-QUIC upstreams** — `quic://` in `forward` (#8474). RFC 9250 framing, one bidirectional stream per query, connection reuse. AXFR and IXFR are refused with `NOTIMP`.
- **Structured query logging** — `-log-format=json` switches the process to JSON logs (#8553). Query records carry typed fields `client_ip`, `qname`, `qtype`, `rcode`, byte sizes, and `duration_seconds`. Text remains the default.
- **SERVFAIL caching when an upstream fails without a response** — when `forward` times out, there used to be no response for the cache to store, so every retry paid the full forward timeout. 1.15 now caches a SERVFAIL for the existing `servfail` TTL (#8629).
- **cache and stale fixes** — nil-pointer panic in prefetch (#8512), responses with no question are not cached (#8467), cached answers no longer carry the AA flag (#8419), timed stale refresh fixed (#8587), `VERIFY_TIMEOUT` added to `serve_stale verify` (#8579).
- **autopath and forwarding fixes** — nil-pointer panic in autopath search-path walking (#8517), `forward` treats upstream hostnames as absolute FQDNs so search domains are not applied (#8563), `IP_RECVERR` on upstream UDP sockets (#8628), bounded DoT connection setup for retries (#8543).
- **kubernetes plugin** — Pods with multiple IPs (#8635), nonexistent `type` label removed from the metrics documentation (#8650).
- **Security** — built with Go 1.27.3, covering CVE-2026-56865, 56864, 33818, 97032, 78659, 97031, and 111943 among others.

Clusters often run different CoreDNS versions, so check `coredns_build_info{goversion=…}` first and upgrade to 1.15.0 or later for these security fixes.

### 4.3 The `forward` plugin — upstream selection and health checks

In `forward FROM TO...`, `TO` accepts up to 15 endpoints. With no scheme it is UDP; `tls://` is DoT, `https://` is DoH, and `quic://` (1.15+) is DoQ. A file like `/etc/resolv.conf` tells it to read the nameservers from that file.

| Option | Default | Meaning |
|---|---|---|
| `policy` | `random` | `random`, `round_robin`, or `sequential` |
| `health_check` | `0.5s` | After an error, health-checks with `. IN NS` at this interval (any non-network error counts as healthy). `max_fails` (default 2) failures mark the upstream down |
| `max_concurrent` | none | Caps concurrent upstream queries; excess queries get `REFUSED` (about 2 KB per concurrent query) |
| `read_timeout` | `2s` | Per-query wait on each upstream |
| `expire` | `10s` | Idle connection expiry |
| `prefer_udp` | off | Even when the client used TCP, try UDP upstream first (retry TCP on TC). `force_tcp` takes precedence |
| `next`, `failover` | none | Hand over to the next plugin or upstream on specific RCODEs. `NOERROR` is not allowed in `failover` |
| `failfast_all_unhealthy_upstreams` | off | Return `SERVFAIL` immediately when every upstream is unhealthy |

A common trap with plain `forward . /etc/resolv.conf`: if the node's `/etc/resolv.conf` points to systemd-resolved's `127.0.0.53`, CoreDNS sends its queries there and they come back to itself. The `loop` plugin detects this at startup, halts the process, and the CoreDNS Pod enters `CrashLoopBackOff`. Point `forward` at real upstream IPs (`forward . 10.x.x.x`) or give kubelet a `--resolv-conf` file without loopback addresses.

With NodeLocal DNSCache (Section 5), cluster-domain queries arrive at CoreDNS over TCP (`force_tcp`). Adding `prefer_udp` to `forward` keeps CoreDNS's own upstream queries on UDP and only falls back to TCP for truncated answers.

### 4.4 The `cache` plugin — TTL, `serve_stale`, `servfail`

The 30 in `cache 30` is a **maximum**. A record with a 10-second TTL is cached for 10 seconds; `cache 600` would not stretch that record to 600 seconds. Minimum cache duration is 5 seconds by default (the `MINTTL` of `success` and `denial`). Default capacity is 256 shards × 39 = 9,984 entries per cache type (minimum 1,024); when full, entries are evicted randomly regardless of TTL.

| Directive | What it does | Recommendation |
|---|---|---|
| `cache 30` | Caps every answer TTL at 30s | Keep the default; a shorter record TTL wins |
| `success 9984 30` / `denial 9984 5` | Size and cap for positive / NXDOMAIN·NODATA caches | Defaults |
| `prefetch 2 10s 10%` | Refreshes popular names (2 queries 10s apart, with 10% of TTL left) before expiry | Popular names under high QPS |
| `serve_stale 1h immediate` | During an upstream outage, answers with an expired entry at TTL 0 and refreshes in the background | Fault isolation. `verify 100ms` bounds how long a verify waits |
| `servfail 5s` | How long SERVFAIL is cached (default 5s, max 5 min, 0 disables) | Keep the default. Since 1.15 this includes SERVFAIL built from an upstream timeout |
| `disable success\|denial [ZONES]` | Disables caching for zones | Debugging |
| `keepttl` | Returns the original TTL instead of the remaining one | Not recommended unless authoritative: downstreams will use stale answers |

`serve_stale` is for "CoreDNS cannot reach its upstream", not for "keep handing out a deleted Pod IP". Answers have TTL 0, so clients ask again and get the expired entry again until the refresh succeeds. Pair it with the client-side TTL settings in Section 6.

### 4.5 A production Corefile example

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

- `pods disabled` means Pod-IP A records (`1-2-3-4.ns.pod.cluster.local`) are not served. Use `pods insecure` for kube-dns compatibility, or `pods verified` (which keeps a Pod watch and uses more memory) only when needed.
- With `ready`, point the Deployment's readinessProbe at `httpGet: /ready` (8181) and livenessProbe at `/health` (8080). Plan `lameduck 5s` together with [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/).
- A separate server block such as `corp.internal:53` sends only that zone to internal DNS servers.
- If you want query logs, start with `log . { class error }`. Adding `class denial` multiplies log volume through the `ndots:5` amplification. In 1.15, the `-log-format=json` argument produces structured fields.
- `autopath @kubernetes` builds the search path from the requesting Pod's IP, so it needs `pods verified` and a visible client IP. With NodeLocal DNSCache on, the source IP CoreDNS sees is the node-local-dns Pod and autopath stops working (most clusters use NodeLocal instead). If a Pod IP is immediately reassigned to another namespace, it can derive the wrong search path, and Windows Pods are unsupported.

### 4.6 Observability — which metrics matter

| Metric | Labels | How to use it |
|---|---|---|
| `coredns_dns_requests_total` | `server` `zone` `view` `proto` `family` `type` | QPS, A/AAAA mix, UDP/TCP mix |
| `coredns_dns_responses_total` | `rcode` `plugin` (+ common above) | NXDOMAIN share (`ndots` amplification), SERVFAIL, REFUSED (`max_concurrent`) |
| `coredns_dns_request_duration_seconds` | `server` `zone` `view` | p95/p99 latency (1.15 removed the documented `type` label, #8650) |
| `coredns_cache_hits_total`, `coredns_cache_requests_total` | `type` `zones` | Hit ratio = `hits_total / requests_total`. `coredns_cache_misses_total` is deprecated |
| `coredns_cache_entries` | `type` | Proximity to the 9,984 cap |
| `coredns_cache_served_stale_total` | `zones` | Stale answers served during upstream outages |
| `coredns_proxy_healthcheck_failures_total` | `proxy_name` `to` `rcode` | Per-upstream health failures. `coredns_forward_healthcheck_failures_total` is deprecated |
| `coredns_proxy_request_duration_seconds` | `proxy_name` `to` `rcode` | Per-upstream latency |
| `coredns_forward_healthcheck_broken_total` | — | All upstreams unhealthy (random spraying) |
| `coredns_kubernetes_dns_programming_duration_seconds` | `service_kind` | Service creation → DNS visible SLI |
| `coredns_build_info` | `version` `revision` `goversion` | CoreDNS version drift across clusters |

```promql
# RCODE mix
sum by (rcode) (rate(coredns_dns_responses_total[5m]))
# Cache hit ratio
sum(rate(coredns_cache_hits_total[5m]))
  / sum(rate(coredns_cache_requests_total[5m]))
# Per-upstream p95 latency
histogram_quantile(0.95,
  sum by (le, to) (rate(coredns_proxy_request_duration_seconds_bucket{proxy_name="forward"}[5m])))
```

When NXDOMAIN jumps, check which names repeat in the logs and whether a new deployment is calling external domains by short name. `coredns_kubernetes_dns_programming_duration_seconds` is the DNS programming SLI defined by Kubernetes SIG Scalability and works as an alert on Service and EndpointSlice propagation. Pipelines and SLO alerting are covered in [Structured Logging and Metrics](/en/posts/structured-logging-and-metrics-design/) and [SLOs and Burn-Rate Alerts](/en/posts/slo-alerting-burn-rate-alertmanager-design/).

## 5. NodeLocal DNSCache architecture and release status

### 5.1 Design — NOTRACK skips DNAT and the same node answers

NodeLocal DNSCache (KEP-1024, stable since v1.18) runs a DNS cache agent as a DaemonSet on every node so that a Pod's query is answered locally rather than crossing to a CoreDNS Pod on another node. The mechanism is unusual.

1. The DaemonSet runs with `hostNetwork: true` and `priorityClassName: system-node-critical`. It creates a dummy interface named `nodelocaldns` on the node with a link-local IP (usually `169.254.20.10`; recommended ranges are `169.254.0.0/16` or IPv6 `fd00::/8`). When kube-proxy runs in iptables mode, the dummy interface **also carries the kube-dns ClusterIP**.
2. node-cache adds `NOTRACK` rules in the iptables `raw` table PREROUTING/OUTPUT for packets to or from the local IP on port 53, plus `ACCEPT` rules in the filter table INPUT/OUTPUT. A NOTRACKed packet is not tracked by conntrack, and without conntrack NAT (DNAT) does not apply. So the packet **skips kube-proxy's ClusterIP DNAT** and keeps its original destination.
3. Because the ClusterIP is on the dummy interface, the kernel treats it as a local address, and node-local-dns, listening on ClusterIP:53, receives the packet. Pods keep their existing `--cluster-dns` (the ClusterIP). When kube-proxy runs in IPVS mode, IPVS owns the ClusterIP and it cannot be placed on the dummy interface, so node-local-dns listens only on the link-local IP and kubelet's `--cluster-dns` must change to that IP.
4. On a cache miss, cluster-domain queries go over **`force_tcp`** to the ClusterIP of a second Service, **`kube-dns-upstream`**, which selects the same CoreDNS Pods. That ClusterIP is DNATed normally by kube-proxy to a real CoreDNS Pod, and because it is TCP the conntrack entry is removed when the connection closes.
5. Non-cluster names (the `.` block) go straight to the node's upstreams (`__PILLAR__UPSTREAM__SERVERS__`), bypassing CoreDNS.

```mermaid
flowchart TB
  POD["Pod<br/>resolv.conf: kube-dns ClusterIP"] --> RAW["raw PREROUTING<br/>NOTRACK · NAT skipped"]
  RAW --> NL["node-local-dns DaemonSet<br/>169.254.20.10 · ClusterIP:53"]
  NL -->|"cache hit"| POD
  NL -->|"cluster.local miss<br/>force_tcp"| UPSVC["kube-dns-upstream Service<br/>kube-proxy DNAT"]
  UPSVC --> CD["CoreDNS 1.15.0<br/>kubernetes plugin"]
  NL -->|"external names<br/>direct to node upstream"| UP["Node upstream DNS"]
```

The consequences:

| Aspect | Default (ClusterIP → CoreDNS) | NodeLocal DNSCache |
|---|---|---|
| Pod→DNS hop | After DNAT, possibly a CoreDNS Pod on another node | node-local-dns on the same node |
| conntrack | A UDP entry per Pod kept 30 seconds; clash-resolution cost | Pod→cache hop is NOTRACK (no entry). Cache→CoreDNS is TCP |
| Caching | CoreDNS cache up to 30s | Per-node cache (success 30s, denial 5s) + CoreDNS cache |
| External queries | CoreDNS → upstream | node-local-dns → node upstream (bypasses CoreDNS) |
| API watch | CoreDNS watches Services and EndpointSlices | node-local-dns has no `kubernetes` plugin and **does not watch the API** (memory independent of cluster size) |
| `autopath` | Works | Does not work (client IP appears as node-local-dns) |
| Observability | CoreDNS metrics | Per-node `:9253` metrics (external queries disappear from CoreDNS metrics) |
| Operational complexity | Low | DaemonSet, dummy interface, iptables, per-node upgrades |

Memory depends on the per-node cache. The default 9,984 entries take roughly 30 MB when full, plus goroutine memory for concurrent queries (`max_concurrent`). If a low memory limit causes `OOMKilled`, the container's iptables rules are left behind until it restarts, and DNS on that node stalls briefly. It is safer to run without a limit to measure peak usage, then use the VerticalPodAutoscaler recommender's suggestion.

### 5.2 The real manifest and installation

The Corefile used by Kubernetes 1.38's `nodelocaldns.yaml` looks like this (placeholders are substituted at install time):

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

The node-cache container starts with these arguments:

```
args: ["-localip", "__PILLAR__LOCAL__DNS__,__PILLAR__DNS__SERVER__", "-conf", "/etc/Corefile", "-upstreamsvc", "kube-dns-upstream"]
image: registry.k8s.io/dns/k8s-dns-node-cache:1.27.1
```

The install procedure is exactly the one in the docs; the substitution differs by kube-proxy mode.

```bash
coredns=$(kubectl get svc kube-dns -n kube-system -o jsonpath='{.spec.clusterIP}')
localdns=169.254.20.10

# kube-proxy iptables mode: keep the ClusterIP
sed -i "s/__PILLAR__LOCAL__DNS__/$localdns/g; s/__PILLAR__DNS__DOMAIN__/cluster.local/g; s/__PILLAR__DNS__SERVER__/$coredns/g" nodelocaldns.yaml

# kube-proxy IPVS mode: drop the ClusterIP binding and set kubelet --cluster-dns=$localdns
# sed -i "s/__PILLAR__LOCAL__DNS__/$localdns/g; s/__PILLAR__DNS__DOMAIN__/cluster.local/g; s/,__PILLAR__DNS__SERVER__//g; s/__PILLAR__CLUSTER__DNS__/$coredns/g" nodelocaldns.yaml

kubectl apply -f nodelocaldns.yaml
```

To verify:

```bash
kubectl -n kube-system get ds node-local-dns
kubectl -n kube-system rollout status ds/node-local-dns
# On a node: dummy interface and NOTRACK rules
ip addr show nodelocaldns
iptables -t raw -S PREROUTING | grep 169.254.20.10
# Query the local IP directly from a temporary Pod
kubectl run tmp-dns --rm -it --restart=Never --image=busybox:1.36 -- \
  nslookup kubernetes.default.svc.cluster.local 169.254.20.10
```

If NetworkPolicies restrict DNS egress, note this: in iptables mode the Pod's destination IP is still the kube-dns ClusterIP, so existing rules match. In IPVS mode or with an eBPF kube-proxy replacement (Cilium, for example) where `--cluster-dns` becomes the link-local IP, you must allow port 53 to that link-local IP. Cilium's DNS proxy and L7 policy interactions are covered in [Kubernetes NetworkPolicy and Cilium (eBPF)](/en/posts/kubernetes-networkpolicy-cilium-ebpf-design/).

### 5.3 Pros and cons — when to enable it

- Signals to turn it on: high DNS QPS per node; CoreDNS CPU and replicas keep growing; conntrack `early_drop` or table utilization is high; DNS p99 tail latency correlates with cross-node hops; most nodes are Linux (not Windows).
- Check before enabling: you are not using `autopath` (they cannot coexist); dashboards and alerts do not rely on CoreDNS metrics alone to see external queries (those bypass CoreDNS); per-node metric scraping (`:9253`) is in place; you have the node privileges (NET_ADMIN) for iptables management.
- Upgrades replace the DaemonSet image. The manifest sets `rollingUpdate.maxUnavailable` to 10%, so nodes restart one at a time and DNS can blip briefly on each node. The graceful teardown order for iptables rules was fixed in 1.26.8 (below).

### 5.4 Release status — tag 1.27.2, promotion 1.27.1

Version status at the end of 2026 is slightly confusing. Checking the repositories and tags directly gives this:

| Version | Date | Note |
|---|---|---|
| `1.26.8` | `2026-01-07` | Last tag in the `kubernetes/dns` repository. Includes #690 (merged 2025-12-04), which reordered graceful teardown so iptables rules are removed before the dummy interface |
| `1.27.0` | `2026-09-23` | First tag in the `kubernetes-sigs/node-local-dns` repository (created 2026-04-13) |
| `1.27.1` | `2026-09-24` | **Newest image promoted to the registry.** Kubernetes 1.38's addon manifest pins this tag |
| `1.27.2` | `2026-09-30` | Tag exists, but `registry.k8s.io/dns/k8s-dns-node-cache:1.27.2` is not promoted yet |

- The new repository has no GitHub Release objects at all, so check tags and the promotion list in `registry.k8s.io/images/k8s-staging-dns/images.yaml` in the `kubernetes/k8s.io` repository.
- Issue #67 (2026-12-15, open) asks for the 1.27.2 image to be built and promoted. It notes that the promotion list stops at 1.27.1 and that Trivy reports 15 findings (14 HIGH, 1 CRITICAL) on the 1.27.1 image (Debian 12.12). Issue #68 (2026-12-16) reports 11 critical findings on 1.27.1. These are base-image package scanner results.
- Issue #45 (2026-08-27) says the two High CVEs in 1.26.8 are already fixed on `master`: CVE-2026-33186 (gRPC-Go authorization bypass, CVSS 9.1; image has grpc v1.77.0, fixed in 1.79.3, master on 1.83.0) and CVE-2025-68121 (crypto/tls session resumption bug; Go 1.25.5 → 1.25.7). The DNS cache does not actually use either path, but scanners flag them, forcing exceptions or local builds.
- Issue #33 "Cutting new versions" (2026-07-03, updated 12-17) notes 29 commits on `master` since 1.26.8 with no new release after the migration. Dual-stack support (#40) and others remain open.

The practical conclusion: use **1.27.1** now and track #67. If compliance requires 1.27.2, either build an image from the `1.27.2` tag into your own registry, or pin the tag once it is promoted. Changing the manifest to 1.27.2 before the image exists produces `ImagePullBackOff`.

## 6. JVM DNS caching and keep-alive traps, plus a 12-point production checklist

### 6.1 The JVM caches DNS in two places

On the JVM (OpenJDK 25/26), name resolution results stay in two layers.

1. **The `InetAddress` address cache** — shared across the JVM. Every path that uses `InetAddress` (HttpClient, RestClient, JDBC drivers, gRPC-java) sees the same cache. It **does not read DNS record TTLs**: a CoreDNS `ttl 30` or a NodeLocal 30-second cache has no effect on how long the JVM keeps the name; the security property decides.
2. **HTTP connection pool keep-alive** — a TCP connection, once opened, is reused from the pool. It is bound to the IP it dialed, so lowering the DNS cache TTL does nothing until a new connection is opened.

| Security property | Default | Meaning |
|---|---|---|
| `networkaddress.cache.ttl` | `30s` | Successful lookup cache. -1 caches forever, 0 disables |
| `networkaddress.cache.negative.ttl` | `10s` | Failed lookup cache. 0 disables |
| `networkaddress.cache.stale.ttl` | `0` (unused) | How long to keep a name whose refresh failed after TTL expiry. If larger than `cache.ttl`, `cache.ttl` becomes the refresh interval |

In OpenJDK source, `InetAddressCachePolicy.DEFAULT_POSITIVE` is 30, and `$JAVA_HOME/conf/security/java.security` ships `networkaddress.cache.negative.ttl=10` uncommented. A common misconception: on JDK 23 and earlier, `networkaddress.cache.ttl` was effectively forever (-1) when a Security Manager was installed, and 30 seconds when none was. JDK 24 removed the Security Manager (JEP 486, JDK-8338412) and settled the default at **30 seconds**. "The JVM caches DNS forever by default" comes from old JDKs with a Security Manager. In either case, set it explicitly rather than relying on defaults.

### 6.2 Where and how to set it — `-D` does not work

These three are **security properties**, not system properties. Neither `-Dnetworkaddress.cache.ttl=5` nor `System.setProperty(...)` has any effect. The policy is latched as soon as any thread touches `InetAddress`, so even `Security.setProperty()` in `main` must run before any network or JMX code.

1. **The `java.security` file (most reliable)** — uncomment and set the value in `$JAVA_HOME/conf/security/java.security` (Java 11+). In a container image, patch it in the Dockerfile and verify with grep:

```dockerfile
RUN sed -i 's/^#*networkaddress.cache.ttl=.*/networkaddress.cache.ttl=15/' "$JAVA_HOME/conf/security/java.security" \
 && grep -q '^networkaddress.cache.ttl=15' "$JAVA_HOME/conf/security/java.security"
```

   If you cannot modify the image, put `networkaddress.cache.ttl=15` in a small file and pass `-Djava.security.properties=/app/java.security`. It appends to the master file, and its value wins for the same key (`==` replaces the master file entirely).
2. **`Security.setProperty()` (code)** — call it before anything touches the network, JMX, or DNS. For Spring Boot, the first line of `main`:

```java
public static void main(String[] args) {
    Security.setProperty("networkaddress.cache.ttl", "15");
    Security.setProperty("networkaddress.cache.negative.ttl", "5");
    SpringApplication.run(Application.class, args);
}
```

3. **JDK-internal property fallback (last resort)** — only when the security property is unset do `sun.net.inetaddr.ttl` and `sun.net.inetaddr.negative.ttl` system properties apply. `-Dsun.net.inetaddr.ttl=15` works, but it is internal JDK API and the AWS SDK docs themselves recommend options 1 and 2. In the container, log `Security.getProperty("networkaddress.cache.ttl")` at startup and check `grep networkaddress $JAVA_HOME/conf/security/java.security` so nobody has to guess later.

### 6.3 What values to use

Start from the Kubernetes TTLs: the `kubernetes` plugin's `ttl 30`, NodeLocal cache success 30s / denial 5s, and typically 60s for cloud load balancer domains. The JVM cache should not outlive them.

| Situation | `cache.ttl` | Why |
|---|---|---|
| Clients of Headless Services or Pod IPs that change often | 5–15s | See new addresses quickly after rollouts and scale-in |
| Normal HTTP APIs and internal services | 15–30s | Pin the 30s default explicitly; balances QPS and freshness |
| Cloud endpoints such as AWS SDK | 5s (vendor recommendation) | Pick up ALB/NLB IP rotation |
| DB proxies and failover endpoints | 5–15s + connection max lifetime | New connections must reach the new endpoint (with HikariCP `maxLifetime`, default 30 min) |

- Avoid `0` (no cache): every new connection causes a libc lookup, and on high-connection-rate services CoreDNS QPS multiplies.
- The default `negative.ttl` of 10s adds ten seconds to "the service is scaling from zero or just deployed and DNS does not exist yet". If fast recovery matters, lower it to 2–5s.
- A `stale.ttl` of 60–300s lets the JVM keep an old address during a brief CoreDNS failure instead of throwing `UnknownHostException`. If Pod IPs are reused often, stale addresses are riskier; keep it short or leave the default (0).

### 6.4 Keep-alive connections ignore TTL — Spring Boot #19376

Spring Boot issue #19376 reported an app that kept connecting to the old IP of an Aurora DB endpoint after failover. A maintainer's response: if opening a fresh connection fixes the problem, it is not a DNS cache issue — a kept-alive connection is not being closed and keeps sending to the old IP. Indeed, lowering DNS TTL does not help while the connection pool stays open; the new IP is only used by new connections. And if you force new connections, the JVM `InetAddress` cache becomes the next bottleneck. Both layers need attention.

| Client | DNS path | Connection lifetime settings |
|---|---|---|
| JDK `HttpClient` | `InetAddress` cache | keep-alive by default; old setups used `Connection: close` as a workaround, not recommended |
| Apache HttpClient 5 (RestClient) | `SystemDefaultDnsResolver` → `InetAddress` cache | `ConnectionConfig.custom().setTimeToLive(...).setIdleTimeout(...)` wired through `PoolingHttpClientConnectionManagerBuilder.setDefaultConnectionConfig(...)` |
| Reactor Netty (WebClient) | `InetAddress` by default; Netty `DnsAddressResolverGroup` is TTL-aware | `ConnectionProvider.builder().maxIdleTime(...).maxLifeTime(...).evictInBackground(...)` |
| gRPC-java | gRPC DNS resolver, periodic refresh | channel keepalive, `MAX_CONNECTION_AGE`, `MAX_CONNECTION_IDLE` |
| JDBC (HikariCP) | driver uses `InetAddress` | `maximumPoolSize`, `maxLifetime` (default 30 min) |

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

The connection max lifetime (`maxLifeTime`, `setTimeToLive`) forces a new connection, and the new connection performs a new DNS lookup. Set it a little longer than the record TTL (30s) plus the JVM TTL (15s), and evict idle connections actively (`evictInBackground`, `evictIdleConnections`) so traffic moves to new Pods after a rolling update. Timeout and pool sizing numbers live in [Timeouts and Connection Pools](/en/posts/timeout-and-connection-pool-design/).

### 6.5 Checking and diagnosing

```bash
# java.security inside the image
kubectl exec deploy/api -- sh -c 'grep -E "^networkaddress" "$JAVA_HOME/conf/security/java.security"'
# What the JVM actually read (startup log or jcmd)
jcmd <pid> VM.system_properties | grep -i inetaddr
# Resolve the same name through the OS resolver in the Pod
kubectl exec deploy/api -- getent hosts api.example.com
# Old connections still alive
ss -tnp | grep <service port>
```

If `getent` resolves anew but the application fails or sticks to an old IP, look at `Security.getProperty("networkaddress.cache.ttl")` and the connection pool state. If even new connections go to the old IP, the JVM setting was probably passed with `-D` and silently ignored.

### 6.6 Twelve-point production checklist

1. **Read the Pod's `/etc/resolv.conf`.** Record `ndots:5` and the `search` list and length; if kubelet cut the list, look for the `DNSConfigForming` warning event.
2. **Use trailing-dot FQDNs or `dnsConfig.options ndots: "2"` for external calls.** If you rely on `service.namespace` shorthands, do not drop to `ndots: "1"`.
3. **Check the `dnsConfig.searches` count (32) and total length (2,048 characters).** Putting `.` first in the search list uses K8s 1.34+ with `dnsPolicy: None`.
4. **On Alpine/musl, remember the 256-character `search` limit and that `single-request*` and `use-vc` are ignored.** Use musl 1.2.4 (Alpine 3.18) or newer and verify with `ldd --version`.
5. **Upgrade CoreDNS to 1.15.0 or later** and keep a loopback resolver (`127.0.0.53`) out of the node's `/etc/resolv.conf` to avoid `CrashLoopBackOff` from the `loop` plugin.
6. **Include `ready`, `health lameduck 5s`, `cache` (with `serve_stale`, `prefetch`, `servfail`), `forward` (`prefer_udp`, `max_concurrent`), `loadbalance`, `loop`, and `reload`** in the Corefile; set `pods disabled` unless Pod records are needed.
7. **Wire CoreDNS metrics into dashboards and alerts:** RCODE mix, cache hit ratio (`hits_total / requests_total`), upstream health failures (`coredns_proxy_healthcheck_failures_total`), upstream p95, and `coredns_build_info` version drift.
8. **Monitor conntrack counters on nodes.** On kernel 5.10+, read `clash_resolve` separately from `insert_failed`; also watch `nf_conntrack_count/max` and `early_drop`.
9. **Deploy NodeLocal DNSCache 1.27.1 on nodes with high DNS QPS** and set memory limits after measuring. Know that `OOMKilled` leaves iptables rules behind and briefly breaks DNS.
10. **Do not combine NodeLocal DNSCache with `autopath`;** apply the manifest and `--cluster-dns` matching the kube-proxy mode (iptables or IPVS). Make sure egress NetworkPolicies do not block port 53 to the link-local IP.
11. **Set the JVM `networkaddress.cache.ttl` (default 30s) explicitly** in `java.security` or via `Security.setProperty()` at startup, knowing that `-D` and `System.setProperty()` do nothing. Tune `negative.ttl` (default 10s) for the workload.
12. **Align HTTP connection pool max lifetime and idle eviction with the DNS TTL,** and verify after rolling updates and scaling events that traffic actually moves to new Pods.

Kubernetes DNS does not end at one Corefile line. The Pod's `resolv.conf` and query count, the node kernel's conntrack, the container libc, the CoreDNS plugins and cache, and the JVM cache and connection pool outside them all share assumptions. Work through these twelve points once and the next incident narrows down to "which layer disagreed" in about five minutes.
