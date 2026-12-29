---
layout: post
title: "Linux TCP and Kernel Network Tuning in Production: somaxconn, TIME_WAIT, BBR, conntrack, and K8s sysctls"
summary: "Linux TCP and kernel network tuning in production on Linux 7.4 and Kubernetes 1.38: somaxconn, TIME_WAIT, BBRv1, nf_conntrack, sysctls, DefaultPodSysctls."
image: /img/og/linux-tcp-kernel-tuning-production-design-en.png
image_alt: "Linux TCP and Kernel Network Tuning in Production: somaxconn, TIME_WAIT, BBR, conntrack, and K8s sysctls"
category: Dev
lang: en
ref: linux-tcp-kernel-tuning-production-design
permalink: /en/posts/linux-tcp-kernel-tuning-production-design/
---

<dl class="facts">
  <div><dt>Linux</dt><dd class="long">7.4</dd></div>
  <div><dt>somaxconn</dt><dd class="long">4096</dd></div>
  <div><dt>conntrack cap</dt><dd class="long">1,048,576</dd></div>
  <div><dt>Checklist</dt><dd class="long">12<small>items</small></dd></div>
</dl>

Half of the "the network is slow" tickets are not solved by turning one kernel parameter up or down. What you actually meet in production falls into four groups: **the two queues that accept connections** (the SYN queue and the accept queue), **the state of the closing side and the ephemeral ports** (`TIME_WAIT` and `CLOSE_WAIT`), **the firewall's connection tracking table** (`nf_conntrack`), and **how that value reaches a container** (Kubernetes sysctls). The four are tangled together. Raise only `somaxconn` and the application's `listen()` backlog holds you back; touch `tcp_fin_timeout` to shrink `TIME_WAIT` and nothing happens; enable BBR and you still are not running BBRv3.

This article uses **Linux mainline 7.4** (2026-12-20), stable 7.3.11 (2026-12-23), longterm 6.18.71 (2026-12-23), and **Kubernetes v1.38.0** (2026-12-16) as its baseline. Checking the kernel documentation (`ip-sysctl`, `nf_conntrack-sysctl`), the kernel and Kubernetes sources, and client sources against each other, it covers six things in the order you meet them in production.

1. The two queues that accept connections — the SYN queue, the accept queue, `somaxconn`, and the application backlog
2. `TIME_WAIT` vs `CLOSE_WAIT`, `tcp_tw_reuse`, and ephemeral port exhaustion
3. Congestion control — CUBIC vs BBR, and where BBRv3 actually stands
4. Socket buffers — BDP math and the trap of oversized buffers
5. `nf_conntrack` exhaustion, kube-proxy, DNS, and eBPF
6. Kubernetes safe and unsafe sysctls — why `somaxconn` is still unsafe, and 1.38's `DefaultPodSysctls`

## 1. The two queues that accept connections — SYN queue, accept queue, and `somaxconn`

### 1.1 Two queues behind the 3-way handshake

When a TCP server accepts a connection, the kernel uses two queues. A client SYN creates a `SYN_RECV` request socket in the **SYN queue** (request queue) and the kernel sends a SYN-ACK. When the client's ACK returns, the socket moves to the **accept queue** (incoming queue of completed connections) and waits there until the application calls `accept()`.

The SYN queue limit is `net.ipv4.tcp_max_syn_backlog`, and the kernel documentation calls it a **per-listener limit**. Its minimum is 128 and it scales with machine memory; one `SYN_RECV` request socket uses about **304 bytes**. When the SYN queue is full and `tcp_syncookies` (default **1**) is on, the kernel falls back to carrying a cookie in the SYN-ACK instead of storing a request socket. The docs are firm that syncookies are no way to stand up to legitimate connection bursts: they prevent TCP extensions from being used and can make some services (SMTP relaying, for example) worse.

The effective accept queue limit is **the smaller of the backlog the application passed to `listen()` and `net.core.somaxconn`**. The `listen(2)` man page says a backlog larger than `somaxconn` is silently capped to it. `somaxconn` defaults to **4096 since Linux 5.4**; before that it was 128.

```mermaid
flowchart TB
  A["Client SYN arrives"] --> B{"Room in SYN queue?<br/>tcp_max_syn_backlog"}
  B -->|"yes"| C["SYN_RECV entry<br/>about 304 bytes"]
  B -->|"full"| D["tcp_syncookies=1:<br/>SYN-ACK carries a cookie"]
  C --> E["Send SYN-ACK"]
  D --> E
  E --> F["Client ACK arrives"]
  F --> G{"Room in accept queue?<br/>min(app backlog, somaxconn)"}
  G -->|"yes"| H["Move to ESTABLISHED<br/>waiting for accept()"]
  G -->|"full"| I{"tcp_abort_on_overflow"}
  I -->|"0 (default)"| J["Drop ACK, client retries<br/>ListenOverflows rises"]
  I -->|"1"| K["Reject at once with RST<br/>ListenDrops rises"]
  H --> L["App calls accept()"]
  L --> M["recv and send"]
```

| | SYN queue (request queue) | Accept queue (incoming queue) |
|---|---|---|
| Controlled by | `net.ipv4.tcp_max_syn_backlog` | `min(listen backlog, net.core.somaxconn)` |
| Default | memory-proportional, min 128, per listener | `somaxconn` 4096 (Linux 5.4+), 128 before |
| Socket state | `SYN_RECV` | `ESTABLISHED`, waiting for `accept()` |
| Memory | about 304 bytes per request socket | socket buffers |
| When full | `tcp_syncookies=1` falls back to cookies, 0 drops | default (`tcp_abort_on_overflow=0`) drops the ACK and the client retries; 1 sends RST |
| Counters to watch | `TcpExtTCPReqQFullDrop`, `TcpExtSyncookiesSent` | `TcpExtListenOverflows`, `TcpExtListenDrops` |

### 1.2 Why raising the kernel limit alone does nothing — the app's `listen()` backlog

Set `somaxconn` to 65535 while the application keeps its default and the accept queue still stops at the application's value. Push the app backlog high while `somaxconn` is small and it is silently capped. **The smaller value wins, so check both.** Defaults for common servers and runtimes look like this.

| Server / runtime | Backlog setting | Default |
|---|---|---|
| Nginx | `listen ... backlog=` | 511 on Linux (-1 on other platforms) |
| Tomcat 11 | `acceptCount` (`server.tomcat.accept-count`) | 100 |
| Spring Boot / Tomcat | `maxConnections` (`server.tomcat.max-connections`) | 8192 |
| Netty 4.x | `ChannelOption.SO_BACKLOG` | `NetUtil.SOMAXCONN` — reads `/proc/sys/net/core/somaxconn` (4096 on 5.4+) |
| Java `ServerSocket` | constructor `backlog` | 50 (the JDK turns anything below 1 into 50) |
| Go `net.Listen` | automatic | reads `/proc/sys/net/core/somaxconn` (falls back to `syscall.SOMAXCONN` 128) |

Netty is often quoted as defaulting to 200, but on Linux `NetUtil.SOMAXCONN` reads `/proc/sys/net/core/somaxconn` and uses that value. Raise the kernel `somaxconn` and a Netty server's backlog grows with it. Tomcat, by contrast, tends to stay capped at `acceptCount` 100, so for high-concurrency services you have to raise it in the Spring Boot configuration as well.

```properties
# Spring Boot — Tomcat
server.tomcat.threads.max=200
server.tomcat.max-connections=16384
server.tomcat.accept-count=4096
```

```nginx
server {
    # the backlog of one listen is capped by kernel somaxconn as well
    listen 8080 backlog=8192;
}
```

```bash
# kernel side (for example /etc/sysctl.d/90-network.conf)
net.core.somaxconn = 8192
net.ipv4.tcp_max_syn_backlog = 8192
```

Even with accept queue room, the queue fills quickly if `accept()` cannot keep up. Raise `max-connections` while threads and event loops are slow and connections pile up faster than they drain. Connection capacity is the throughput of `accept()` plus the queue, as one set.

### 1.3 Diagnosis — `Recv-Q`/`Send-Q` in `ss -lnt`, and `nstat`

In `ss -lnt`, for a LISTEN socket **`Recv-Q` is the number of connections sitting in the accept queue that the application has not accepted yet, and `Send-Q` is the maximum backlog in effect on that socket**. A `Recv-Q` that touches `Send-Q` briefly can be a normal burst, but one that stays near it suggests accept queue overflow.

```bash
# per-listener queue state — Recv-Q (waiting connections) / Send-Q (max backlog)
ss -lnt sport = :8080
ss -lnt | head

# accept queue and SYN queue overflow counters
nstat -az | grep -E 'ListenOverflows|ListenDrops|TCPReqQFull|Syncookies'

# relevant kernel values
sysctl net.core.somaxconn net.ipv4.tcp_max_syn_backlog \
       net.ipv4.tcp_syncookies net.ipv4.tcp_abort_on_overflow
```

`tcp_abort_on_overflow` defaults to `0` (false). The kernel documentation says a connection recovers from a burst overflow in this state, and warns to enable it "only if you are really sure that listening daemon cannot be tuned to accept connections faster" because it can harm clients. Setting it to `1` sends an RST the moment the queue is full, so clients fail immediately with no retry. Do not flip it on as an emergency measure.

## 2. `TIME_WAIT` and `CLOSE_WAIT`, and ephemeral port exhaustion

### 2.1 `TIME_WAIT` is normal — fixed at 2MSL, 60 seconds

The side that closes first (the **active closer**) stays in `TIME_WAIT` for **2MSL** after sending its last ACK. On Linux `TCP_TIMEWAIT_LEN` is fixed at **60 seconds**, so `TIME_WAIT` always stays 60 seconds on the side that closed first. It exists so the final ACK can be resent if it is lost and the peer retransmits its FIN, and so delayed duplicate segments cannot leak into a new connection. It is normal.

`net.ipv4.tcp_fin_timeout` (default 60 seconds) is often mistaken for a `TIME_WAIT` knob. It is the **orphaned `FIN_WAIT_2` timeout** once the application has dropped its reference to the socket. It does not change the `TIME_WAIT` duration. If a server initiates the close (a `Connection: close` response, an idle timeout on the server side), `TIME_WAIT` piles up on that server port; if the client, or an outbound connection from a service, closes first, `TIME_WAIT` piles up in the ephemeral port range.

### 2.2 `CLOSE_WAIT` is a socket leak bug

The side that receives a FIN first (the **passive closer**) has the kernel send an ACK and leaves the socket in `CLOSE_WAIT`. Getting from there to `CLOSED` requires **the application to call `close()`**. If the application never does, the socket stays put, and **no sysctl can fix this state.** `tcp_fin_timeout` is for `FIN_WAIT_2` and does not touch `CLOSE_WAIT`.

The cause is usually code: an HTTP client response body or stream was not closed, a JDBC connection was not returned to the pool, a Netty `Channel` or `ByteBuf` was not closed, or a gRPC stream was not cancelled.

```bash
# CLOSE_WAIT sockets and the owning process
ss -tanp state close-wait | head -20
ss -tanp state close-wait | wc -l

# TIME_WAIT count
ss -tan state time-wait | wc -l

# is the socket count for a process growing?
ls /proc/<pid>/fd | wc -l
```

`CLOSE_WAIT` ties back to connection pools and shutdown design. Shutdown order is covered in [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/), and pool sizing and timeout budgets in [Timeouts and Connection Pools](/en/posts/timeout-and-connection-pool-design/).

```mermaid
flowchart TB
  A["Sends FIN first<br/>active closer"] --> B["FIN_WAIT_1 → FIN_WAIT_2<br/>→ TIME_WAIT"]
  B --> C["2MSL = 60 seconds fixed<br/>TCP_TIMEWAIT_LEN"]
  C --> D["Normal behavior; reuse via<br/>tcp_tw_reuse (default 2)"]
  E["Receives FIN first<br/>passive closer"] --> F["CLOSE_WAIT"]
  F --> G{"Did the app call close()?"}
  G -->|"yes"| H["LAST_ACK → CLOSED"]
  G -->|"no"| I["Socket leak, FD exhaustion<br/>sysctl cannot fix it"]
  I --> J["ss -tanp state close-wait<br/>close responses and resources in code"]
```

### 2.3 What `tcp_tw_reuse` and friends actually mean

| sysctl | Default | What it really does |
|---|---|---|
| `net.ipv4.tcp_tw_reuse` | **2** (loopback only) | `0` off, `1` global, `2` loopback traffic only. Reuses a `TIME_WAIT` socket for a new outbound (active open) connection when timestamps are present. **No effect on inbound server connections** |
| `net.ipv4.tcp_tw_reuse_delay` | 1000 ms | Delay before a `TIME_WAIT` socket can be reused. The actual threshold is in the `[N, N+1]` ms range |
| `net.ipv4.tcp_fin_timeout` | 60 s | Orphaned `FIN_WAIT_2` timeout. Unrelated to `TIME_WAIT` duration |
| `net.ipv4.tcp_tw_recycle` | **removed** (Linux 4.12) | Deleted from the kernel over NAT timestamp problems. It does not exist on 4.12+ |
| `net.ipv4.tcp_max_tw_buckets` | memory-proportional | Global cap on `TIME_WAIT` sockets. A DoS guard; do not lower it |
| `net.ipv4.ip_local_port_range` | `32768 60999` (28,232 ports) | Outbound ephemeral port range |

The default of 2 for `tcp_tw_reuse` is easy to miss. It works only on loopback, so an **outbound client stuck on ephemeral port exhaustion while connecting to another host** can benefit from setting it to `1`. For a server accepting inbound traffic, setting `tcp_tw_reuse = 1` leaves the server's `TIME_WAIT` exactly where it was. `tcp_tw_recycle` was removed in 4.12 — do not set it because an old blog told you to.

### 2.4 Ephemeral port exhaustion — `EADDRNOTAVAIL`

Outbound connections take ephemeral ports from `ip_local_port_range`. The default `32768–60999` is **28,232 ports**, so against one remote `IP:port` the sustainable rate across a 60-second `TIME_WAIT` is about `28,232 ÷ 60 ≈ 470 connections/s`. Past that, `connect()` fails with **`EADDRNOTAVAIL`** ("Cannot assign requested address").

Work through the steps in order.

1. **Reduce new connections** with pooling, HTTP keep-alive, and HTTP/2 multiplexing. That is the answer most of the time.
2. Only when the pool is still not enough, widen `net.ipv4.ip_local_port_range`, for example `10240 65535`. It must stay at or above `ip_unprivileged_port_start` (default 1024) and must not overlap `ip_local_reserved_ports` (both are safe sysctls).
3. Consider `net.ipv4.tcp_tw_reuse = 1` only for a true outbound client whose connections to the same remote pile up.

## 3. Congestion control — CUBIC vs BBR, and where BBRv3 stands

### 3.1 Fact check first — BBRv3 is not in mainline yet

You still see posts saying BBRv3 was merged into mainline, but as of 2026-12-20 **Linux mainline 7.4's `net/ipv4/tcp_bbr.c` is still BBRv1**. The file has no `BBR_VERSION`; `struct bbr` fields and states (`PROBE_BW`, `PROBE_RTT`), `bbr_pacing_gain[]`, and `bbr_cwnd_gain` are BBRv1 code, and the loss and ECN response fields of BBRv2/v3 (`inflight_hi`, ECN alpha, and so on) are absent.

Google's v3 code lives on the `v3` branch and release tags of `github.com/google/bbr`. The branches checked are:

- `v3` — latest commit `90210de`, 2025-03-18
- `bbr-v3-2026-09-16-01` — commit `6748597`, 2026-09-16, a release branch based on Linux 7.1-rc5
- `bbr-v3-upstream-prep-2024-02-19-01` — an upstream-preparation branch from 2024, **not merged**

The IETF CCWG draft `draft-ietf-ccwg-bbr-06` (July 2026, presented at IETF 126) documents BBRv3 and says a patch series for upstream mainline Linux is being prepared; it is an Experimental document. The short version: **enabling `bbr` on a distro kernel gives you BBRv1**, and BBRv3 is code you get from a separate kernel build (`google/bbr`) or QUIC stacks (QUIC BBRv3 in Chrome's quiche, the bbr2-based code in Meta's MVFST).

| | CUBIC | BBRv1 | BBRv3 |
|---|---|---|---|
| Congestion signal | Packet loss (reduce cwnd) | Model-based — estimates BDP from delivery rate and min RTT | Model-based plus loss and ECN response |
| Location | Mainline; default on most distros | Mainline (`tcp_bbr`, `CONFIG_TCP_CONG_BBR`) | Out-of-tree (`google/bbr` v3) |
| Queue behavior | Bufferbloat when buffers are deep | Bounds inflight around the BDP | Same philosophy with stronger loss response |
| Reaction to loss | Treats loss as congestion and backs off | Barely uses loss | Reacts in a bounded way |

### 3.2 Enabling BBRv1

```bash
# 1) pacing qdisc. Built-in kernel default is pfifo_fast; distros usually change it to fq_codel
sysctl -w net.core.default_qdisc=fq

# 2) congestion control for new connections (module: tcp_bbr)
sysctl -w net.ipv4.tcp_congestion_control=bbr

# 3) verify
sysctl net.ipv4.tcp_available_congestion_control
sysctl net.ipv4.tcp_congestion_control
tc qdisc show dev eth0
ss -tin | grep -m1 -o 'bbr[^ ]*' | head
```

To persist it, put both lines in `/etc/sysctl.d/90-bbr.conf`.

```ini
net.core.default_qdisc=fq
net.ipv4.tcp_congestion_control=bbr
```

The kernel documentation notes that the built-in default for `net.core.default_qdisc` is `pfifo_fast` and recommends a qdisc that works without configuration, such as `fq_codel` or `fq`. BBR spaces packets by pacing rate, so `fq` is the recommended choice. Also, `tcp_congestion_control` applies to **new connections only**. The docs say passive (accepted) connections inherit the listener's congestion control, so connections already open stay on CUBIC until they reconnect.

### 3.3 Where BBR wins and where CUBIC wins

- **Good for BBR**: high-RTT or lossy paths (cross-region, wireless and mobile), and deep buffers where you want lower queueing delay. CUBIC cuts cwnd sharply on loss, so throughput suffers on shallow buffers and random loss.
- **Worth keeping CUBIC**: short-RTT, shallow-buffer links inside a data center, and shared bottlenecks dominated by CUBIC flows. BBRv1 barely uses loss as a congestion signal, so when it shares a queue with CUBIC flows it can take more than its share. Where traffic mixes, split the traffic and validate with an A/B instead of forcing one algorithm everywhere.
- To re-measure min RTT, BBRv1 enters **`PROBE_RTT` for at least 200 ms every 10 seconds**, dropping inflight to 4 packets. The kernel source comment puts the throughput cost at roughly 2%. With many short latency-sensitive connections, that can be noticeable.

Compare before and after with `ss -ti` (`cwnd`, `rtt`, retransmit counters), and measure throughput and tail latency under identical conditions with a load-testing tool ([Load Testing in Practice](/en/posts/load-testing-k6-gatling-design/)). Metric collection is covered in [Structured Logging and Metrics](/en/posts/structured-logging-and-metrics-design/).

### 3.4 Socket buffers — size by BDP, and beware of over-buffering

Buffer size is grounded in **BDP (Bandwidth-Delay Product) = bandwidth × RTT**.

- 1 Gbps × 50 ms = **6.25 MB**
- 10 Gbps × 20 ms = **25 MB**

For one flow to keep a full BDP in flight, one-way buffers need at least 1×BDP; accounting for pacing and bursts, about 2×BDP.

| sysctl | Default | Notes |
|---|---|---|
| `net.ipv4.tcp_rmem` | `4096` / `131072` / **131072–32MB** (by RAM) | min, default, max for receive autotuning |
| `net.ipv4.tcp_wmem` | `4096` / `16384` / **64KB–4MB** (by RAM) | min, default, max for send autotuning |
| `net.core.rmem_max`·`wmem_max` | **212992** (through 6.17) → **4194304** (6.18+) | cap for `SO_RCVBUF` / `SO_SNDBUF`. Commit `a6d4f25888b8` (2025-08-19) raised it to 4 MiB in 6.18 |
| `net.core.rmem_default`·`wmem_default` | 212992 | unchanged in 6.18 |
| `net.ipv4.tcp_moderate_rcvbuf` | 1 | receive buffer autotuning. Setting `SO_RCVBUF` disables autotuning on that socket |
| `net.ipv4.tcp_notsent_lowat` | `UINT_MAX` (0xFFFFFFFF) | cap on unsent bytes; limits latency |
| `net.ipv4.tcp_slow_start_after_idle` | 1 | shrinks cwnd again after an idle period (RFC 2861) |

An easy-to-miss change is `rmem_max` and `wmem_max`. Through 6.17 the default was 212992 bytes, so `setsockopt(SO_RCVBUF)` asking for 1 MB was capped; from 6.18 the default is 4 MiB. Meanwhile the max of `tcp_rmem` and `tcp_wmem` is the cap for autotuning, while a direct `SO_RCVBUF` / `SO_SNDBUF` request is capped by `rmem_max` / `wmem_max`.

Blindly enlarging buffers causes **bufferbloat**: queues grow long, throughput stays flat, and latency climbs. Leave autotuning on, size `tcp_rmem[2]` and `tcp_wmem[2]` around 2×BDP, and use `fq_codel` or `fq` as the qdisc. Check with `ss -tim` (memory use) and `ss -tin` (rtt, cwnd).

## 4. `nf_conntrack` exhaustion and kube-proxy

### 4.1 What conntrack remembers — two entries per flow

netfilter connection tracking records every connection, and per the kernel docs it stores each flow **twice, once for the original direction and once for the reply**. With the defaults that means a full table has an average hash chain length of 2. When the table is full the kernel logs `nf_conntrack: table full, dropping packet` and drops the packet; before that, `early_drop` tries to evict older entries.

- `net.netfilter.nf_conntrack_buckets` default = **total memory ÷ 16384**, clamped to 1024–262144
- `net.netfilter.nf_conntrack_max` default = **the same as `nf_conntrack_buckets`** (kernel docs)
- `nf_conntrack_expect_max` default = `nf_conntrack_buckets / 64`

| conntrack state | Default timeout |
|---|---|
| TCP `ESTABLISHED` | 432000 s (5 days) |
| TCP `TIME_WAIT` | 120 s |
| TCP `CLOSE_WAIT` | 60 s |
| TCP `FIN_WAIT` | 120 s |
| TCP `SYN_RECV` | 60 s |
| UDP (unreplied) / UDP stream | 30 s / 120 s |
| ICMP / generic | 30 s / 600 s |

### 4.2 How kube-proxy computes `nf_conntrack_max`

Kubernetes kube-proxy computes and raises `nf_conntrack_max` at startup from its `conntrack` settings. Defaults are `maxPerCore: 32768` and `min: 131072`.

```mermaid
flowchart TB
  A["kube-proxy starts"] --> B["Node online CPUs<br/>from sysfs"]
  B --> C["scaled = maxPerCore × CPUs<br/>default 32768 × CPUs"]
  C --> D{"scaled > 1,048,576 ?"}
  D -->|"yes"| E["scaled = 1,048,576<br/>PR #137002 · v1.36"]
  D -->|"no"| F["scaled unchanged"]
  E --> G["max = max(min, scaled)<br/>min default 131072"]
  F --> G
  G --> H{"Larger than current<br/>nf_conntrack_max?"}
  H -->|"yes"| I["Set nf_conntrack_max"]
  H -->|"no"| J["Leave as is"]
  I --> K{"hashsize < max / 4 ?"}
  K -->|"yes"| L["hashsize = max / 4"]
  K -->|"no"| M["Keep"]
  L --> N["Applied"]
  M --> N
  J --> N
```

Five details matter in practice.

1. **The 1,048,576 cap arrived in v1.36.** PR #137002 (merged 2026-03-17) caps only the `maxPerCore × CPU` calculation so high-core nodes (512 cores would want 32768 × 512 = 16,777,216) do not reserve excessive memory. The PR appears in the **v1.36.0** release notes.
2. **The cap applies only to the automatic calculation.** An explicit `min` larger than 1,048,576 still wins. Setting `maxPerCore: 0` leaves the value untouched and ignores `min`.
3. **Hash size adjustment.** If `hashsize` is smaller than `max / 4`, kube-proxy raises it to `max / 4`.
4. **CPU count comes from sysfs online CPUs.** `runtime.NumCPU()` honors the process cpuset and undercounts under a static CPU policy, so kube-proxy uses `cpuset.NumCPU()` from sysfs.
5. **It never lowers the value.** If the current `nf_conntrack_max` is higher than what kube-proxy wants, it leaves it alone (the v1.36.8 regression fix #142199).

kube-proxy also touches timeouts. Its defaults are TCP `ESTABLISHED` **24 hours** and TCP `CLOSE_WAIT` **1 hour**. `CLOSE_WAIT` is one hour rather than the kernel's 60 seconds because if a SNATed connection's `CLOSE_WAIT` entry expires first, the local FIN may not be translated and never reaches the peer (issue #32551).

```yaml
apiVersion: kubeproxy.config.k8s.io/v1alpha1
kind: KubeProxyConfiguration
conntrack:
  maxPerCore: 32768
  min: 131072
  tcpEstablishedTimeout: 24h
  tcpCloseWaitTimeout: 1h
```

### 4.3 UDP DNS pressure and NodeLocal DNSCache

conntrack is not only a TCP concern. Each Pod DNS query creates one UDP conntrack entry (30 seconds, or 120 if it looks like a stream), so in query-heavy clusters the UDP traffic to CoreDNS fills the table. NodeLocal DNSCache puts `NOTRACK` on the Pod-to-local-cache hop, avoids those entries, and absorbs DNS load inside the node. The DNS query path, `ndots:5`, and the UDP conntrack race are covered in [Kubernetes DNS and CoreDNS in Practice](/en/posts/kubernetes-dns-coredns-nodelocal-design/).

### 4.4 How eBPF (kube-proxy replacement) differs

Replacing kube-proxy with eBPF, as Cilium does, records Service DNAT and connection tracking in BPF maps such as `cilium_ct_*`, and Service traffic does not pass through the `nf_conntrack` table. Node `nf_conntrack` exhaustion is no longer a bottleneck for Service traffic. If a host firewall or other netfilter rules remain, they still use conntrack. Cilium's datapath and policy design continue in [Kubernetes NetworkPolicy and Cilium in Practice](/en/posts/kubernetes-networkpolicy-cilium-ebpf-design/).

### 4.5 Observing it — node_exporter and commands

Prometheus node_exporter's conntrack collector exposes `node_nf_conntrack_entries`, `node_nf_conntrack_entries_limit`, and per-state `node_nf_conntrack_stat_found`, `_invalid`, `_ignore`, `_insert`, `_insert_failed`, `_drop`, `_early_drop`, and `_search_restart`.

```bash
conntrack -C                       # current entries
conntrack -S                       # early_drop, insert_failed, drop and more
sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max \
       net.netfilter.nf_conntrack_buckets
dmesg -T | grep -i nf_conntrack    # table full messages
```

Alert when `entries / limit` passes 80% or `early_drop` and `insert_failed` rise. A steadily high `search_restart` means hash chains are long and lookups are getting slower.

## 5. Kubernetes safe and unsafe sysctls — why `somaxconn` is still unsafe, and 1.38 `DefaultPodSysctls`

### 5.1 The safe criterion and the safe list as of 1.38

Kubernetes defines a **safe sysctl** as one that is namespaced, where setting it for one Pod cannot influence any other Pod on the node, cannot harm node health, and cannot gain CPU or memory outside the Pod’s limits. Most namespaced sysctls do not meet that bar. The table drops the `net.ipv4.` prefix (`tcp_syncookies` means `net.ipv4.tcp_syncookies`).

| Safe sysctl | Since | Kernel requirement |
|---|---|---|
| `kernel.shm_rmid_forced` | from the start | — |
| `ip_local_port_range` | from the start | — |
| `tcp_syncookies` | from the start | not namespaced on 4.5 or lower |
| `ping_group_range` | 1.18 | — |
| `ip_unprivileged_port_start` | 1.22 | — |
| `ip_local_reserved_ports` | 1.27 | 3.16+ |
| `tcp_keepalive_time`, `_intvl`, `_probes` | 1.29 | 4.5+ |
| `tcp_fin_timeout` | 1.29 | 4.6+ |
| `tcp_rmem`, `tcp_wmem` | **1.32** | 4.15+ |
| `tcp_slow_start_after_idle`, `tcp_notsent_lowat` | **1.37** | 4.15+ / 4.6+ |

Two exceptions apply. `net.*` sysctls are **not allowed on `hostNetwork: true` Pods**, and `tcp_syncookies` is not namespaced on kernels 4.5 or older. Anything outside this list is unsafe and off by default; a node must allow it through kubelet `--allowed-unsafe-sysctls='net.core.somaxconn'`. A Pod with a sysctl not allowed on its node is scheduled but fails to launch. The docs recommend tainting such nodes and using tolerations so only the right Pods land there. Node-level sysctls with no namespace (for example `net.netfilter.*`) go in through a privileged DaemonSet or node boot configuration.

### 5.2 Why `net.core.somaxconn` is still unsafe

`net.core.somaxconn` is namespaced but not yet on the safe list (issue `kubernetes/kubernetes#134194`, opened 2025-09-22, last updated 2026-09-17, **open**). The first concern was that it could be a route to kernel memory exhaustion. The discussion moved toward "if cgroup v2 charges all kernel memory to the Pod's memcg, it could be safe". An experiment shared on 2026-09-15 undermined that assumption.

- Environment: Ubuntu 24.04, Linux 6.8.0-53, Kubernetes 1.35.0, cgroup v2
- Pod memory limit 512 MiB; `somaxconn` and the `listen()` backlog set to 65535 in the Pod's netns
- 256 TCP connections from another node, 64 KiB each (16 MiB total)
- With `accept()` delayed (256 pending connections, 16 MiB in receive queues): container `memory.current` 8.49 MiB, `memory.stat` `sock` **0**
- After `accept()` only, without reading the data: `memory.current` 33.82 MiB, `sock` **25 MiB**

The data was already sitting in the server's receive queues, yet it was **not charged to the Pod memcg until `accept()` was called.** Upstream Linux v7.2 uses the same mechanism: `sk_clone()` leaves the new socket's `sk_memcg` as `NULL` ("`sk->sk_memcg` will be populated at `accept()` time"), and `__inet_accept()` calls `mem_cgroup_sk_alloc()` and `__sk_charge()` to associate the socket and charge its existing memory. So as of 2026-09-17, **cgroup v2 alone does not justify marking it safe**, and `somaxconn` still requires `--allowed-unsafe-sysctls`. To put a value into Pods without that, 1.38's `DefaultPodSysctls` is the practical route.

### 5.3 Kubernetes 1.38 `DefaultPodSysctls` (Beta, on by default)

The v1.38 docs added **"Setting Sysctls for All Pods — Beta since Kubernetes v1.38; enabled by default"** (KEP-5996; Alpha in 1.37, Beta in 1.38, feature gate `DefaultPodSysctls` default `true`). When a node administrator puts values in the KubeletConfiguration `defaultPodSysctls` map, kubelet applies those sysctls to the sandbox of every Pod on the node, static Pods included.

- Scope: **all namespaced sysctls** — `kernel.shm*`, `kernel.msg*`, `kernel.sem`, `kernel.domainname`, `fs.mqueue.*`, `net.*`, `user.*` — safe and unsafe alike.
- Because the node administrator sets them on kubelet directly, **they do not need to be in `allowedUnsafeSysctls`**.
- A Pod's `spec.securityContext.sysctls` **overrides per key**. If a Pod overrides one key, only that key wins and the remaining defaults still apply.
- Shared host namespaces skip the matching family: `net.*` and `kernel.domainname` when `hostNetwork: true`, IPC families when `hostIPC: true`, and `user.*` when `hostUsers: true` or unset.
- Changes apply **only to newly created Pods**. Existing Pods must be recreated to pick them up.
- Validation: a non-namespaced sysctl, an invalid name, or a duplicate key stops kubelet from starting. A `net.*` sysctl that is unnamespaced on that kernel makes sandbox creation fail (`FailedCreatePodSandBox`) and the Pod retries forever.

```yaml
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
featureGates:
  DefaultPodSysctls: true
defaultPodSysctls:
  net.core.somaxconn: "8192"
  net.ipv4.tcp_rmem: "4096 131072 16777216"
  net.ipv4.tcp_wmem: "4096 65536 16777216"
  net.ipv4.tcp_slow_start_after_idle: "0"
```

This applies to every Pod on the node, so it suits a whole node group dedicated to high-performance networking. Where Pods need different values, they override with `securityContext.sysctls`. If a Pod spec itself must carry `somaxconn`, the node kubelet still needs `--allowed-unsafe-sysctls=net.core.somaxconn`.

```mermaid
flowchart TB
  A["Setting a sysctl for a Pod"] --> B{"Namespaced net.*?<br/>Not hostNetwork?"}
  B -->|"no"| C["Node-level setting<br/>DaemonSet or boot config"]
  B -->|"yes"| D{"On the safe list?"}
  D -->|"yes"| E["securityContext.sysctls<br/>allowed as is"]
  D -->|"no"| F{"Cluster on 1.38+<br/>using DefaultPodSysctls?"}
  F -->|"yes"| G["KubeletConfiguration<br/>defaultPodSysctls<br/>no allowedUnsafeSysctls needed"]
  F -->|"no"| H["kubelet --allowed-unsafe-sysctls<br/>per node"]
  H --> I["On nodes without it<br/>the Pod fails to start"]
```

## 6. Diagnostic commands, `SO_REUSEPORT`, troubleshooting by symptom, and a 12-item checklist

### 6.1 Command cheat sheet

| Purpose | Command |
|---|---|
| Listener queues | `ss -lnt` (Recv-Q waiting, Send-Q max backlog) |
| Socket summary | `ss -s` |
| TIME_WAIT count | `ss -tan state time-wait \| wc -l` |
| Find the CLOSE_WAIT culprit | `ss -tanp state close-wait` |
| TCP internals | `ss -tin` (cwnd, rtt, congestion control) |
| Cumulative counters | `nstat -az` |
| conntrack count and stats | `conntrack -C`, `conntrack -S` |
| conntrack sysctls | `sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max net.netfilter.nf_conntrack_buckets` |
| Kernel log | `dmesg -T \| grep -iE 'nf_conntrack\|listen'` |
| Congestion control | `sysctl net.ipv4.tcp_congestion_control net.ipv4.tcp_available_congestion_control` |
| qdisc and pacing | `tc qdisc show dev eth0` |
| NIC drops | `ethtool -S eth0 \| grep -i drop` |
| Ephemeral port range | `sysctl net.ipv4.ip_local_port_range` |
| Socket buffers | `sysctl net.ipv4.tcp_rmem net.ipv4.tcp_wmem net.core.rmem_max net.core.wmem_max` |

### 6.2 `SO_REUSEPORT` — split the listener across sockets

With `SO_REUSEPORT`, several sockets bind the same `IP:port` and the kernel hashes the 4-tuple to pick one. Each socket gets **its own accept queue**, so worker processes and event loops can have separate queues and contend less on one accept lock. Nginx enables it with `listen 8080 reuseport;`; Netty with the `SO_REUSEPORT` option on epoll channels.

- It splits queues; it does not fix a slow `accept()`. `somaxconn` and the application backlog are still required.
- Established keep-alive connections stay on the socket they landed on, so restarting workers can leave one socket holding most connections.
- Older kernels or environments may lack `SO_REUSEPORT`; confirm on the production kernel.

### 6.3 Troubleshooting by symptom

| Symptom | Check first | Common cause | Fix |
|---|---|---|---|
| Intermittent timeouts and connection resets | `ss -lnt` Recv-Q near Send-Q, `nstat -az \| grep Listen` | Accept queue overflow — app backlog too small or `accept()` too slow | Raise both app backlog and `somaxconn`, check threads and CPU, keep `tcp_abort_on_overflow` at 0 |
| `SyncookiesSent` and `TCPReqQFull` rising | `nstat -az \| grep -E 'Syncookies\|TCPReqQFull'` | `tcp_max_syn_backlog` too small, or a SYN flood | Raise the backlog, add firewalling and rate limits |
| `CLOSE_WAIT` piling up, FD exhaustion | `ss -tanp state close-wait` | The app never calls `close()` (unclosed response body, and so on) | Fix the code — sysctl cannot help |
| Tens of thousands of `TIME_WAIT` | `ss -tan state time-wait \| wc -l` | The normal state of the active closer (server or client) | Normal. Use pooling and keep-alive; for outbound, consider `tcp_tw_reuse=1` |
| `connect()` fails with `EADDRNOTAVAIL` | `ip_local_port_range`, `ss -tan state time-wait` | Ephemeral port exhaustion | Connection pool and keep-alive, widen the port range, outbound `tcp_tw_reuse` |
| `nf_conntrack: table full` | `conntrack -C`, `conntrack -S`, `dmesg` | Table limit too small, UDP DNS flood, too many workloads per node | Raise kube-proxy `min` and `maxPerCore`, NodeLocal DNSCache, eBPF CT |
| Low throughput on long-distance or wireless paths | rtt and cwnd in `ss -ti`, `sysctl tcp_congestion_control` | CUBIC with loss and a large BDP | Consider `fq`+BBR, set `tcp_rmem` and `tcp_wmem` around 2×BDP |
| Latency climbing on its own (bufferbloat) | `tc qdisc show`, `ss -tim` | Oversized buffers, no `fq_codel` | Tune `tcp_rmem[2]`, use `fq_codel` or `fq` |
| Pod sysctl not applied | `kubectl describe pod` events | Unsafe sysctl not allowed, `hostNetwork`, unnamespaced key | Check the safe list; use 1.38 `DefaultPodSysctls` or `--allowed-unsafe-sysctls` |

### 6.4 A 12-item production checklist

- [ ] Record a `ss -lnt` baseline of `Recv-Q`/`Send-Q` per listener, and look at **app backlog and `somaxconn` together**.
- [ ] Know each server's default listen backlog — Nginx 511, Tomcat `accept-count` 100, Netty and Go read `somaxconn`, Java `ServerSocket` 50.
- [ ] Leave `tcp_abort_on_overflow` at its default 0. Absorb bursts with queue, thread, and CPU tuning.
- [ ] Keep `tcp_syncookies=1` (default) and watch SYN queue overflow through `TcpExtTCPReqQFullDrop` and `SyncookiesSent`.
- [ ] Treat `CLOSE_WAIT` as a code and connection pool problem, not a sysctl. Find the culprit with `ss -tanp state close-wait`.
- [ ] Share that `TIME_WAIT` is fixed at 2MSL 60 seconds and `tcp_fin_timeout` does not shrink it. `tcp_tw_reuse` defaults to 2 (loopback only), and `tcp_tw_recycle` was removed in 4.12.
- [ ] Size outbound ephemeral ports from QPS — 28,232 ÷ 60 s ≈ 470 connections/s per remote. Pooling, keep-alive, and HTTP/2 come first.
- [ ] Verify congestion control with `sysctl`, `ss -ti`, and `tc qdisc show`. Mainline `bbr` is BBRv1; BBRv3 is out-of-tree (`google/bbr`).
- [ ] Consider `fq`+BBR and `tcp_rmem`/`tcp_wmem` at 2×BDP, without creating bufferbloat from oversized buffers. Remember the 6.18+ change that set the `rmem_max`/`wmem_max` default to 4 MiB.
- [ ] Monitor conntrack `entries / limit`, `early_drop`, and `insert_failed`, and understand `max(min, min(maxPerCore × CPU, 1,048,576))` and `hashsize ≥ max/4`.
- [ ] Keep Pod sysctls inside the safe list (1.32 `tcp_rmem`/`tcp_wmem`, 1.37 `tcp_slow_start_after_idle`/`tcp_notsent_lowat`), and remember `somaxconn` is still unsafe (issue #134194).
- [ ] When setting node defaults with 1.38 `DefaultPodSysctls` (Beta, on by default), check namespacing, hostNetwork skipping, and that it only applies to new Pods; recreate existing Pods to pick it up.

---

Kernel network tuning is not about turning one value up: it is about **using the symptom to narrow down which queue is blocked**. When connections drop intermittently, look at the accept queue in `ss -lnt` and the application backlog. When sockets pile up, tell `CLOSE_WAIT` from `TIME_WAIT`. When packets are dropped, look at `nf_conntrack` and NIC drops. In containers, judge on 1.38 terms whether the value belongs in the Pod (safe or unsafe) or in the node kubelet's `DefaultPodSysctls`. Reverse proxy keep-alive defaults and timeouts continue in [Nginx and Envoy Reverse Proxies in Practice](/en/posts/nginx-envoy-reverse-proxy-http3-design/), and container network policy in [Kubernetes NetworkPolicy and Cilium in Practice](/en/posts/kubernetes-networkpolicy-cilium-ebpf-design/).
