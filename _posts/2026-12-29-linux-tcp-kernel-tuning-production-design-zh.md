---
layout: post
title: "Linux TCP与内核网络调优实战：somaxconn、TIME_WAIT、BBR、conntrack与K8s sysctl"
summary: "以Linux 7.4与Kubernetes 1.38为基准，整理SYN/Accept队列与somaxconn、TIME_WAIT与CLOSE_WAIT、BBRv1、nf_conntrack、安全与不安全sysctl以及DefaultPodSysctls的实战调优。"
image: /img/og/linux-tcp-kernel-tuning-production-design-zh.png
image_alt: "Linux TCP与内核网络调优实战：somaxconn、TIME_WAIT、BBR、conntrack与K8s sysctl"
category: 开发
lang: zh
ref: linux-tcp-kernel-tuning-production-design
permalink: /zh/posts/linux-tcp-kernel-tuning-production-design/
---

<dl class="facts">
  <div><dt>Linux</dt><dd class="long">7.4</dd></div>
  <div><dt>somaxconn</dt><dd class="long">4096</dd></div>
  <div><dt>conntrack 上限</dt><dd class="long">1,048,576</dd></div>
  <div><dt>检查清单</dt><dd class="long">12<small>项</small></dd></div>
</dl>

“网络慢”的故障单里，有一半不是把某个内核参数调大或调小就能解决的。生产环境中真正遇到的根因大致分四类：**接收连接的两个队列**（SYN 队列与 Accept 队列）、**关闭一侧的状态与临时端口**（`TIME_WAIT` 与 `CLOSE_WAIT`）、**防火墙的连接跟踪表**（`nf_conntrack`），以及**如何把值放进容器**（Kubernetes sysctl）。这四者彼此纠缠：只调大 `somaxconn`，应用的 `listen()` backlog 会拖后腿；想缩小 `TIME_WAIT` 去改 `tcp_fin_timeout`，什么都不会发生；开启 BBR，也并不等于用上了 BBRv3。

本文以 **Linux 主线 7.4**（2026-12-20）、稳定版 7.3.11（2026-12-23）、长期支持版 6.18.71（2026-12-23）以及 **Kubernetes v1.38.0**（2026-12-16）为基准，将内核文档（`ip-sysctl`、`nf_conntrack-sysctl`）与内核、Kubernetes、客户端源码和官方文档相互对照，按生产中的顺序整理六件事。

1. 接收连接的两个队列 — SYN 队列、Accept 队列、`somaxconn` 与应用 backlog
2. `TIME_WAIT` 与 `CLOSE_WAIT`、`tcp_tw_reuse`、临时端口耗尽
3. 拥塞控制 — CUBIC 与 BBR，以及 BBRv3 的现状
4. 套接字缓冲区 — 用 BDP 计算，以及过大缓冲区的陷阱
5. `nf_conntrack` 耗尽与 kube-proxy、DNS、eBPF
6. Kubernetes 的 safe 与 unsafe sysctl — `somaxconn` 为何仍是 unsafe，以及 1.38 的 `DefaultPodSysctls`

## 1. 接收连接的两个队列 — SYN 队列、Accept 队列与 `somaxconn`

### 1.1 三次握手经过的两个队列

TCP 服务器接收连接时，内核使用两个队列。客户端的 SYN 到达后，内核在 **SYN 队列**（request queue）中创建一个 `SYN_RECV` 状态的请求套接字并回送 SYN-ACK。客户端的 ACK 返回后，该套接字被移入 **Accept 队列**（已完成连接的 incoming queue），一直等到应用程序调用 `accept()`。

SYN 队列的上限由 `net.ipv4.tcp_max_syn_backlog` 控制，内核文档明确称其为**每个监听器的上限**（per-listener）。最小值为 128，随机器内存增长，一个 `SYN_RECV` 请求套接字约占 **304 字节**。SYN 队列满时，如果 `tcp_syncookies`（默认 **1**）开启，内核会退回到在 SYN-ACK 中携带 Cookie，而不保存请求套接字。文档强调，syncookies 不是用来承受合法连接洪峰的：它会让 TCP 扩展失效，可能让某些服务（如 SMTP 中继）变得更糟。

Accept 队列的实际上限是**应用程序传给 `listen()` 的 backlog 与 `net.core.somaxconn` 中的较小值**。`listen(2)` 的 man 手册说明，backlog 大于 `somaxconn` 时会被悄然截断。`somaxconn` 自 **Linux 5.4 起默认 4096**，此前是 128。

```mermaid
flowchart TB
  A["客户端 SYN 到达"] --> B{"SYN 队列有空位?<br/>tcp_max_syn_backlog"}
  B -->|"有"| C["登记 SYN_RECV<br/>约 304 字节"]
  B -->|"已满"| D["tcp_syncookies=1 时<br/>SYN-ACK 携带 Cookie"]
  C --> E["发送 SYN-ACK"]
  D --> E
  E --> F["客户端 ACK 到达"]
  F --> G{"Accept 队列有空位?<br/>min(应用 backlog, somaxconn)"}
  G -->|"有"| H["进入 ESTABLISHED<br/>等待 accept()"]
  G -->|"已满"| I{"tcp_abort_on_overflow"}
  I -->|"0 (默认)"| J["丢弃 ACK · 客户端重试<br/>ListenOverflows 增长"]
  I -->|"1"| K["立即以 RST 拒绝<br/>ListenDrops 增长"]
  H --> L["应用调用 accept()"]
  L --> M["recv · send 处理"]
```

| | SYN 队列 (request queue) | Accept 队列 (incoming queue) |
|---|---|---|
| 控制项 | `net.ipv4.tcp_max_syn_backlog` | `min(listen backlog, net.core.somaxconn)` |
| 默认值 | 与内存成比例，最小 128，每监听器 | `somaxconn` 4096 (Linux 5.4+)，此前为 128 |
| 套接字状态 | `SYN_RECV` | `ESTABLISHED`，等待 `accept()` |
| 内存 | 每请求套接字约 304 字节 | 套接字缓冲区 |
| 满时行为 | `tcp_syncookies=1` 时回落 Cookie，0 时丢弃 | 默认(`tcp_abort_on_overflow=0`)丢弃 ACK 后重试，1 时发 RST |
| 主要计数 | `TcpExtTCPReqQFullDrop`、`TcpExtSyncookiesSent` | `TcpExtListenOverflows`、`TcpExtListenDrops` |

### 1.2 只调高内核上限为什么没用 — 应用的 `listen()` backlog

把 `somaxconn` 调到 65535 而应用保留默认值，Accept 队列仍会停在应用的值上。反之，应用 backlog 很大而 `somaxconn` 很小，也会被悄然截断。**采用较小者，所以两边都要看。** 常见服务器与运行时的默认值如下。

| 服务器 / 运行时 | backlog 设置 | 默认值 |
|---|---|---|
| Nginx | `listen ... backlog=` | Linux 511（其他平台 -1） |
| Tomcat 11 | `acceptCount` (`server.tomcat.accept-count`) | 100 |
| Spring Boot · Tomcat | `maxConnections` (`server.tomcat.max-connections`) | 8192 |
| Netty 4.x | `ChannelOption.SO_BACKLOG` | `NetUtil.SOMAXCONN` — 读取 `/proc/sys/net/core/somaxconn`（5.4+ 为 4096） |
| Java `ServerSocket` | 构造参数 `backlog` | 50（JDK 把小于 1 的值变成 50） |
| Go `net.Listen` | 自动 | 读取 `/proc/sys/net/core/somaxconn`（失败时用 `syscall.SOMAXCONN` 128） |

Netty 常被说成默认 200，但在 Linux 上 `NetUtil.SOMAXCONN` 会直接读取 `/proc/sys/net/core/somaxconn` 并使用该值。调大内核 `somaxconn`，Netty 服务器的 backlog 也会随之变大。相反，Tomcat 很容易被 `acceptCount` 100 卡住，所以高并发服务需要在 Spring Boot 配置里一起调高。

```properties
# Spring Boot — Tomcat
server.tomcat.threads.max=200
server.tomcat.max-connections=16384
server.tomcat.accept-count=4096
```

```nginx
server {
    # 单个 listen 的 backlog 也会与内核 somaxconn 共同生效
    listen 8080 backlog=8192;
}
```

```bash
# 内核侧（例如 /etc/sysctl.d/90-network.conf）
net.core.somaxconn = 8192
net.ipv4.tcp_max_syn_backlog = 8192
```

即使 Accept 队列还有空位，如果 `accept()` 跟不上，队列很快也会灌满。只调大 `max-connections` 而线程或事件循环很慢，连接积压的速度就会超过排空的速度。连接容量最终是 `accept()` 的吞吐量与队列这两件事的组合。

### 1.3 诊断 — `ss -lnt` 的 `Recv-Q`/`Send-Q` 与 `nstat`

在 `ss -lnt` 中，LISTEN 状态的**`Recv-Q` 是已经进入 Accept 队列、尚未被 `accept()` 的连接数，`Send-Q` 是该套接字实际生效的最大 backlog**。`Recv-Q` 瞬时触到 `Send-Q` 可能是正常突发，但若长期贴近，就应怀疑 Accept 队列溢出。

```bash
# 每个监听器的队列状态 — Recv-Q（等待连接）/ Send-Q（最大 backlog）
ss -lnt sport = :8080
ss -lnt | head

# Accept 队列溢出与 SYN 队列溢出计数
nstat -az | grep -E 'ListenOverflows|ListenDrops|TCPReqQFull|Syncookies'

# 相关内核值
sysctl net.core.somaxconn net.ipv4.tcp_max_syn_backlog \
       net.ipv4.tcp_syncookies net.ipv4.tcp_abort_on_overflow
```

`tcp_abort_on_overflow` 默认是 `0`（false）。内核文档写道，因突发导致的溢出在此状态下可以恢复，并警告“只有确信监听守护进程无法调得更快时才开启，否则会伤害客户端”。设为 `1` 后，队列一满就发 RST，客户端会立即失败且不重试。故障处理中不要把它当作救急开关。

## 2. `TIME_WAIT` 与 `CLOSE_WAIT`，以及临时端口耗尽

### 2.1 `TIME_WAIT` 是正常状态 — 固定为 2MSL 60 秒

**先关闭连接的一方（active closer）**在发出最后一个 ACK 后会在 `TIME_WAIT` 状态停留 **2MSL**。Linux 中 `TCP_TIMEWAIT_LEN` 固定为 **60 秒**，所以 `TIME_WAIT` 总是留在先关闭的一方 60 秒。它的作用是：最后一个 ACK 丢失、对端重传 FIN 时能再次回 ACK，并防止延迟的重复报文混入新连接。这是正常行为。

`net.ipv4.tcp_fin_timeout`（默认 60 秒）常被误当作缩短 `TIME_WAIT` 的参数，实际上它是**应用程序已放弃引用的孤儿套接字的 `FIN_WAIT_2` 超时**，不会改变 `TIME_WAIT` 的时长。如果服务器主动关闭（如响应用 `Connection: close`，或服务器端空闲超时），`TIME_WAIT` 会堆积在该服务器端口；如果是客户端（或服务发起的出站连接）先关闭，`TIME_WAIT` 会堆积在临时端口范围。

### 2.2 `CLOSE_WAIT` 是套接字泄漏的 Bug

**先收到 FIN 的一方（passive closer）**由内核回 ACK，套接字进入 `CLOSE_WAIT`。要从这里走到 `CLOSED`，**必须由应用程序调用 `close()`**。应用不关闭，套接字就一直留着，而这种状态**任何 sysctl 都解决不了**。`tcp_fin_timeout` 只针对 `FIN_WAIT_2`，不会碰 `CLOSE_WAIT`。

根因通常是代码：HTTP 客户端没有关闭响应体或流、JDBC 连接没有归还连接池、Netty 的 `Channel` 或 `ByteBuf` 没有关闭、gRPC 流没有取消。

```bash
# CLOSE_WAIT 套接字及所属进程
ss -tanp state close-wait | head -20
ss -tanp state close-wait | wc -l

# TIME_WAIT 数量
ss -tan state time-wait | wc -l

# 某进程的套接字数是否在增长
ls /proc/<pid>/fd | wc -l
```

`CLOSE_WAIT` 回到连接池与优雅关闭设计。关闭顺序见[优雅关闭实战设计](/zh/posts/graceful-shutdown-design/)，池大小与超时预算见[超时与连接池设计](/zh/posts/timeout-and-connection-pool-design/)。

```mermaid
flowchart TB
  A["先发送 FIN 的一方<br/>active closer"] --> B["FIN_WAIT_1 → FIN_WAIT_2<br/>→ TIME_WAIT"]
  B --> C["2MSL = 60 秒固定<br/>TCP_TIMEWAIT_LEN"]
  C --> D["正常行为 · 复用靠<br/>tcp_tw_reuse（默认 2）"]
  E["先收到 FIN 的一方<br/>passive closer"] --> F["CLOSE_WAIT"]
  F --> G{"应用调用了 close()?"}
  G -->|"是"| H["LAST_ACK → CLOSED"]
  G -->|"否"| I["套接字泄漏 · FD 耗尽<br/>sysctl 无法解决"]
  I --> J["ss -tanp state close-wait<br/>在代码里关闭响应与资源"]
```

### 2.3 `tcp_tw_reuse` 及相关 sysctl 的真实含义

| sysctl | 默认值 | 实际含义 |
|---|---|---|
| `net.ipv4.tcp_tw_reuse` | **2**（仅 loopback） | `0` 关闭，`1` 全局，`2` 仅 loopback。在有 TCP 时间戳时，为出站（active open）连接复用 `TIME_WAIT` 套接字。**对服务器入站连接无效** |
| `net.ipv4.tcp_tw_reuse_delay` | 1000 ms | 允许复用前的延迟。实际阈值在 `[N, N+1]` ms 范围 |
| `net.ipv4.tcp_fin_timeout` | 60 秒 | 孤儿 `FIN_WAIT_2` 超时，与 `TIME_WAIT` 时长无关 |
| `net.ipv4.tcp_tw_recycle` | **已移除**（Linux 4.12） | 因 NAT 后客户端的时间戳问题从内核删除。4.12 以上不存在 |
| `net.ipv4.tcp_max_tw_buckets` | 与内存成比例 | 全局 `TIME_WAIT` 套接字上限。用于 DoS 防护，不要调低 |
| `net.ipv4.ip_local_port_range` | `32768 60999`（28,232 个） | 出站临时端口范围 |

`tcp_tw_reuse` 默认为 2 很容易被忽略。它只对 loopback 生效，所以**连接其他主机、因临时端口耗尽而被卡住的出站客户端**把它设为 `1` 会有帮助。反过来，接收入站流量的服务器把 `tcp_tw_reuse` 设为 `1`，服务器上的 `TIME_WAIT` 也不会减少。`tcp_tw_recycle` 已在 4.12 移除，不要照着旧博客去设置。

### 2.4 临时端口耗尽 — `EADDRNOTAVAIL`

出站连接使用 `ip_local_port_range` 中的临时端口。默认 `32768–60999` 共 **28,232 个**，面向同一远端 `IP:端口`、在 60 秒 `TIME_WAIT` 之下可持续的新建速率约为 `28,232 ÷ 60 ≈ 470 连接/秒`。超过之后 `connect()` 会以 **`EADDRNOTAVAIL`**（`Cannot assign requested address`）失败。

处理顺序如下。

1. 用**连接池、HTTP keep-alive、HTTP/2 多路复用**减少新建连接本身。多数情况下答案就在这里。
2. 只有连接池仍不够时，才扩大 `net.ipv4.ip_local_port_range`，例如 `10240 65535`。下限必须不低于 `ip_unprivileged_port_start`（默认 1024），且不要与 `ip_local_reserved_ports` 重叠（两者都是 safe sysctl）。
3. 只有确实是出站客户端且同一远端连接集中时，才考虑 `net.ipv4.tcp_tw_reuse = 1`。

## 3. 拥塞控制 — CUBIC 与 BBR，以及 BBRv3 的现状

### 3.1 先做事实核查 — BBRv3 仍未进入主线

仍然能看到“BBRv3 已合入主线”的文章，但截至 2026-12-20，**Linux 主线 7.4 的 `net/ipv4/tcp_bbr.c` 仍是 BBRv1**。该文件没有 `BBR_VERSION`；`struct bbr` 的字段与状态（`PROBE_BW`、`PROBE_RTT`）、`bbr_pacing_gain[]`、`bbr_cwnd_gain` 都是 BBRv1 代码，不包含 BBRv2/v3 的丢包与 ECN 响应字段（`inflight_hi`、ECN alpha 等）或 v3 常量。

Google 的 v3 代码位于 `github.com/google/bbr` 的 `v3` 分支与发布标签。查到的分支如下：

- `v3` — 最新提交 `90210de`，2025-03-18
- `bbr-v3-2026-09-16-01` — 提交 `6748597`，2026-09-16，基于 Linux 7.1-rc5 的发布分支
- `bbr-v3-upstream-prep-2024-02-19-01` — 2024 年的上游准备分支，**未合并**

IETF CCWG 的 `draft-ietf-ccwg-bbr-06`（2026-07，IETF 126 宣讲）记录了 BBRv3，并写明“正在准备提交上游主线 Linux 的补丁系列”，状态为 Experimental。简而言之：**在发行版内核上启用 `bbr` 得到的是 BBRv1**；BBRv3 需要通过单独的内核构建（`google/bbr`）或 QUIC 实现（Chrome quiche 的 QUIC BBRv3、Meta MVFST 的 bbr2 系代码）来使用。

| | CUBIC | BBRv1 | BBRv3 |
|---|---|---|---|
| 拥塞判断 | 基于丢包（减少 cwnd） | 基于模型 — 用交付速率与最小 RTT 估计 BDP | 模型 + 丢包与 ECN 响应 |
| 位置 | 主线，多数发行版默认 | 主线（`tcp_bbr`、`CONFIG_TCP_CONG_BBR`） | out-of-tree（`google/bbr` v3） |
| 队列 | 缓冲较深时出现 bufferbloat | 围绕 BDP 限制 inflight | 同一思路，增强丢包响应 |
| 对丢包的反应 | 视为拥塞并退让 | 几乎不使用 | 有限度地响应 |

### 3.2 启用 BBRv1

```bash
# 1) 用于 pacing 的 qdisc。内核内建默认是 pfifo_fast，发行版通常改为 fq_codel
sysctl -w net.core.default_qdisc=fq

# 2) 新连接的拥塞控制（模块：tcp_bbr）
sysctl -w net.ipv4.tcp_congestion_control=bbr

# 3) 验证
sysctl net.ipv4.tcp_available_congestion_control
sysctl net.ipv4.tcp_congestion_control
tc qdisc show dev eth0
ss -tin | grep -m1 -o 'bbr[^ ]*' | head
```

持久化写入 `/etc/sysctl.d/90-bbr.conf`。

```ini
net.core.default_qdisc=fq
net.ipv4.tcp_congestion_control=bbr
```

内核文档指出 `net.core.default_qdisc` 的内建默认值是 `pfifo_fast`，建议使用无需配置即可工作的 `fq_codel` 或 `fq`。BBR 依靠 pacing 拉开发送间隔，因此推荐 `fq`。另外，`tcp_congestion_control` 只对**新连接**生效。文档说明 passive（被 accept 的）连接继承监听套接字的拥塞控制，所以已经建立的连接在重连之前仍是 CUBIC。

### 3.3 BBR 占优与 CUBIC 占优的场景

- **适合 BBR**：RTT 较大或有丢包的路径（跨地域、无线与移动网络），以及缓冲较深、希望降低排队时延的链路。CUBIC 遇丢包会大幅降低 cwnd，在浅缓冲与随机丢包上吞吐会下降。
- **可以保留 CUBIC**：同数据中心内的短 RTT、浅缓冲链路，以及以 CUBIC 流为主的共享瓶颈。BBRv1 几乎不把丢包当拥塞信号，与 CUBIC 流共用队列时可能占到超过自身份额。流量混杂时不要一味压向一种算法，应拆分流量做 A/B 验证。
- BBRv1 为了重新测量最小 RTT，**每 10 秒进入至少 200 ms 的 `PROBE_RTT`**，把 inflight 降到 4 个包。内核源码注释估计这带来约 2% 的吞吐损失。短连接、对时延敏感的业务较多时，这一行为可能会被察觉。

用 `ss -ti` 对比前后的 `cwnd`、`rtt` 与重传指标，并用负载测试工具（[负载测试实战设计](/zh/posts/load-testing-k6-gatling-design/)）在同等条件下测吞吐与尾延迟。指标采集见[结构化日志与指标设计](/zh/posts/structured-logging-and-metrics-design/)。

### 3.4 套接字缓冲区 — 用 BDP 计算，警惕过大缓冲区

缓冲区大小以 **BDP（Bandwidth-Delay Product）= 带宽 × RTT** 为基准。

- 1 Gbps × 50 ms = **6.25 MB**
- 10 Gbps × 20 ms = **25 MB**

单条流要把完整 BDP 保持在途，单向缓冲至少需要 1×BDP；考虑 pacing 与突发，约 2×BDP。

| sysctl | 默认值 | 说明 |
|---|---|---|
| `net.ipv4.tcp_rmem` | `4096` / `131072` / **131072–32MB**（随内存） | 接收自动调优的 min、default、max |
| `net.ipv4.tcp_wmem` | `4096` / `16384` / **64KB–4MB**（随内存） | 发送自动调优的 min、default、max |
| `net.core.rmem_max`·`wmem_max` | **212992**（至 6.17）→ **4194304**（6.18+） | `SO_RCVBUF` / `SO_SNDBUF` 的上限。提交 `a6d4f25888b8`（2025-08-19）在 6.18 提升到 4 MiB |
| `net.core.rmem_default`·`wmem_default` | 212992 | 6.18 中保持不变 |
| `net.ipv4.tcp_moderate_rcvbuf` | 1 | 接收缓冲自动调优。直接设置 `SO_RCVBUF` 会关闭该套接字的自动调优 |
| `net.ipv4.tcp_notsent_lowat` | `UINT_MAX`（0xFFFFFFFF） | 未发送字节上限，用于抑制时延 |
| `net.ipv4.tcp_slow_start_after_idle` | 1 | 空闲后重新收缩 cwnd（RFC 2861） |

容易忽略的变化是 `rmem_max` 与 `wmem_max`。6.17 及以前默认是 212992 字节，`setsockopt(SO_RCVBUF)` 请求 1 MB 会被截断；从 6.18 起默认变为 4 MiB。另一方面，`tcp_rmem` 与 `tcp_wmem` 的 max 是自动调优的上限，而直接指定 `SO_RCVBUF` / `SO_SNDBUF` 时以 `rmem_max` / `wmem_max` 为上限。

盲目扩大缓冲区会产生 **bufferbloat**：队列变长，吞吐不变，时延却飙升。不要关闭自动调优，把 `tcp_rmem[2]`、`tcp_wmem[2]` 设在 2×BDP 左右，qdisc 用 `fq_codel` 或 `fq`。用 `ss -tim`（内存占用）和 `ss -tin`（rtt、cwnd）检查。

## 4. `nf_conntrack` 耗尽与 kube-proxy

### 4.1 conntrack 记录了什么 — 每个流占两条

netfilter 连接跟踪会记录每条连接；根据内核文档，它**为每个流保存两份，原方向与应答方向各一份**。在默认配置下，表满时平均哈希链长约等于 2。表满后内核会打印 `nf_conntrack: table full, dropping packet` 并丢弃报文，在此之前会通过 `early_drop` 尝试驱逐较旧的条目。

- `net.netfilter.nf_conntrack_buckets` 默认 = **总内存 ÷ 16384**，下限 1024、上限 262144
- `net.netfilter.nf_conntrack_max` 默认 = **与 `nf_conntrack_buckets` 相同**（内核文档）
- `nf_conntrack_expect_max` 默认 = `nf_conntrack_buckets / 64`

| conntrack 状态 | 默认超时 |
|---|---|
| TCP `ESTABLISHED` | 432000 秒（5 天） |
| TCP `TIME_WAIT` | 120 秒 |
| TCP `CLOSE_WAIT` | 60 秒 |
| TCP `FIN_WAIT` | 120 秒 |
| TCP `SYN_RECV` | 60 秒 |
| UDP（未应答）/ UDP stream | 30 秒 / 120 秒 |
| ICMP / generic | 30 秒 / 600 秒 |

### 4.2 kube-proxy 如何计算 `nf_conntrack_max`

Kubernetes 的 kube-proxy 在启动时根据 `conntrack` 配置计算并调高 `nf_conntrack_max`。默认值是 `maxPerCore: 32768`、`min: 131072`。

```mermaid
flowchart TB
  A["kube-proxy 启动"] --> B["节点 online CPU 数<br/>以 sysfs 为准"]
  B --> C["scaled = maxPerCore × CPU<br/>默认 32768 × CPU"]
  C --> D{"scaled > 1,048,576 ?"}
  D -->|"是"| E["scaled = 1,048,576<br/>PR #137002 · v1.36"]
  D -->|"否"| F["保持 scaled"]
  E --> G["max = max(min, scaled)<br/>min 默认 131072"]
  F --> G
  G --> H{"大于当前<br/>nf_conntrack_max?"}
  H -->|"是"| I["设置 nf_conntrack_max"]
  H -->|"否"| J["保持不变"]
  I --> K{"hashsize < max / 4 ?"}
  K -->|"是"| L["hashsize = max / 4"]
  K -->|"否"| M["维持"]
  L --> N["应用完成"]
  M --> N
  J --> N
```

实践中有五点需要注意。

1. **上限 1,048,576 自 v1.36 起。** PR #137002（2026-03-17 合并）为防止高核节点（512 核会有 32768 × 512 = 16,777,216）占用过多内存，只对 `maxPerCore × CPU` 的计算值设上限。该 PR 出现在 **v1.36.0** 的发布说明中。
2. **上限只作用于自动计算值。** 显式把 `min` 设得大于 1,048,576 仍然生效。但 `maxPerCore: 0` 时完全不改，也忽略 `min`。
3. **自动调整哈希大小。** 如果 `hashsize` 小于 `max / 4`，kube-proxy 会把它提高到 `max / 4`。
4. **CPU 数取 sysfs 的节点 online CPU。** `runtime.NumCPU()` 会遵循 static CPU 策略的 cpuset 而低估，kube-proxy 改用 `cpuset.NumCPU()`（sysfs）。
5. **只升不降。** 当前 `nf_conntrack_max` 高于 kube-proxy 期望值时保持不变（v1.36.8 的 #142199 回归修复）。

kube-proxy 也会调整超时。默认 TCP `ESTABLISHED` 为 **24 小时**，TCP `CLOSE_WAIT` 为 **1 小时**。`CLOSE_WAIT` 不用内核默认的 60 秒而用 1 小时，是因为被 SNAT 的连接若 `CLOSE_WAIT` 条目先过期，本地 FIN 可能无法正确转换而到不了对端（issue #32551）。

```yaml
apiVersion: kubeproxy.config.k8s.io/v1alpha1
kind: KubeProxyConfiguration
conntrack:
  maxPerCore: 32768
  min: 131072
  tcpEstablishedTimeout: 24h
  tcpCloseWaitTimeout: 1h
```

### 4.3 UDP DNS 压力与 NodeLocal DNSCache

conntrack 不只是 TCP 的问题。每个 Pod DNS 查询都会产生一条 UDP conntrack 条目（30 秒，若被视为 stream 则 120 秒），因此在查询量大的集群里，发往 CoreDNS 的 UDP 流量会填满表。NodeLocal DNSCache 在 Pod 到本地 DNS 缓存的这一段启用 `NOTRACK`，不产生这些条目，并把 DNS 负载吸收在节点内。DNS 查询路径、`ndots:5` 与 UDP conntrack 竞态详见 [Kubernetes DNS 与 CoreDNS 实战设计](/zh/posts/kubernetes-dns-coredns-nodelocal-design/)。

### 4.4 与 eBPF（kube-proxy replacement）的区别

像 Cilium 这样用 eBPF 替代 kube-proxy 时，Service DNAT 与连接跟踪记录在 `cilium_ct_*` 等 BPF map 中，Service 流量不经过 `nf_conntrack` 表。节点的 `nf_conntrack` 耗尽不再是 Service 流量的瓶颈。但如果仍保留主机防火墙或其他 netfilter 规则，那部分仍然使用 conntrack。Cilium 的数据面与策略设计见 [Kubernetes NetworkPolicy 与 Cilium 实战设计](/zh/posts/kubernetes-networkpolicy-cilium-ebpf-design/)。

### 4.5 观测 — node_exporter 与命令

Prometheus node_exporter 的 conntrack 收集器输出 `node_nf_conntrack_entries`、`node_nf_conntrack_entries_limit`，以及按状态的 `node_nf_conntrack_stat_found`、`_invalid`、`_ignore`、`_insert`、`_insert_failed`、`_drop`、`_early_drop`、`_search_restart`。

```bash
conntrack -C                       # 当前条目数
conntrack -S                       # early_drop · insert_failed · drop 等统计
sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max \
       net.netfilter.nf_conntrack_buckets
dmesg -T | grep -i nf_conntrack    # table full 消息
```

告警建议设在 `entries / limit` 超过 80%，或 `early_drop`、`insert_failed` 增长时。`search_restart` 持续偏高说明哈希链过长、查找变慢。

## 5. Kubernetes 的 safe 与 unsafe sysctl — `somaxconn` 为何仍是 unsafe，以及 1.38 的 `DefaultPodSysctls`

### 5.1 safe 的标准与截至 1.38 的 safe 列表

Kubernetes 文档的定义是：**safe sysctl** 必须是 namespaced 的，给一个 Pod 设置不会影响节点上的其他 Pod，不会损害节点健康，也不能在 Pod 资源上限之外获取 CPU 或内存。大多数 namespaced sysctl 并不满足这个标准。

| safe sysctl | 引入 | 内核要求 |
|---|---|---|
| `kernel.shm_rmid_forced` | 最初 | — |
| `net.ipv4.ip_local_port_range` | 最初 | — |
| `net.ipv4.tcp_syncookies` | 最初 | 4.5 及以下非 namespaced |
| `net.ipv4.ping_group_range` | 1.18 | — |
| `net.ipv4.ip_unprivileged_port_start` | 1.22 | — |
| `net.ipv4.ip_local_reserved_ports` | 1.27 | 3.16+ |
| `net.ipv4.tcp_keepalive_time`·`_intvl`·`_probes` | 1.29 | 4.5+ |
| `net.ipv4.tcp_fin_timeout` | 1.29 | 4.6+ |
| `net.ipv4.tcp_rmem`·`tcp_wmem` | **1.32** | 4.15+ |
| `net.ipv4.tcp_slow_start_after_idle`·`tcp_notsent_lowat` | **1.37** | 4.15+ / 4.6+ |

有两个例外：`net.*` sysctl **不允许用于 `hostNetwork: true` 的 Pod**；`tcp_syncookies` 在 4.5 及以下内核不是 namespaced。列表之外的都是 unsafe，默认关闭，需要在节点上通过 kubelet `--allowed-unsafe-sysctls='net.core.somaxconn'` 放行。在未放行的节点上，该类 Pod 会被调度但启动失败。文档建议给使用 unsafe sysctl 的节点打 taint，再用 toleration 只让需要的 Pod 落上去。没有命名空间的节点级 sysctl（如 `net.netfilter.*`）则通过特权 DaemonSet 或节点启动配置写入。

### 5.2 为什么 `net.core.somaxconn` 仍是 unsafe

`net.core.somaxconn` 是 namespaced 的，但还不在 safe 列表中（issue `kubernetes/kubernetes#134194`，2025-09-22 创建，2026-09-17 更新，**仍为 open**）。最初的担忧是它可能成为内核内存耗尽的通道。讨论一度倾向“cgroup v2 会把所有内核内存计入 Pod 的 memcg，因此可以视为 safe”，但 2026-09-15 分享的实验推翻了这一前提。

- 环境：Ubuntu 24.04、Linux 6.8.0-53、Kubernetes 1.35.0、cgroup v2
- Pod 内存上限 512 MiB，在该 Pod 的 netns 中把 `somaxconn` 和 `listen()` backlog 设为 65535
- 从另一节点建立 256 条 TCP 连接，每条发送 64 KiB（合计 16 MiB）
- 延迟 `accept()` 时（256 条待处理连接，接收队列 16 MiB）：容器 `memory.current` 8.49 MiB，`memory.stat` 的 `sock` 为 **0**
- 只调用 `accept()` 而不读取数据时：`memory.current` 33.82 MiB，`sock` **25 MiB**

数据明明已经在服务器的接收队列里，**在调用 `accept()` 之前却没有计入 Pod 的 memcg**。上游 Linux v7.2 的机制相同：`sk_clone()` 把新套接字的 `sk_memcg` 留为 `NULL`（“`sk->sk_memcg` 在 `accept()` 时填入”），`__inet_accept()` 才调用 `mem_cgroup_sk_alloc()` 与 `__sk_charge()` 把套接字绑定到 memcg 并计入已有内存。因此截至 2026-09-17 的结论是，**仅凭 cgroup v2 无法证明它可以 safe**，`somaxconn` 仍需 `--allowed-unsafe-sysctls`。想把值放进 Pod，1.38 的 `DefaultPodSysctls` 是现实可行的替代方案。

### 5.3 Kubernetes 1.38 的 `DefaultPodSysctls`（Beta，默认开启）

v1.38 文档新增了 **“Setting Sysctls for All Pods — Beta since Kubernetes v1.38; enabled by default”** 一节（KEP-5996，1.37 Alpha，1.38 Beta，特性门控 `DefaultPodSysctls` 默认 `true`）。节点管理员在 KubeletConfiguration 的 `defaultPodSysctls` map 中写入值后，kubelet 会在创建节点上所有 Pod（包括静态 Pod）的沙箱时应用这些 sysctl。

- 范围：`kernel.shm*`、`kernel.msg*`、`kernel.sem`、`kernel.domainname`、`fs.mqueue.*`、`net.*`、`user.*` 等 **所有 namespaced sysctl** — 不分 safe 与 unsafe。
- 由节点管理员直接配置在 kubelet 上，**不需要加入 `allowedUnsafeSysctls`**。
- Pod 的 `spec.securityContext.sysctls` **按 key 优先**。Pod 覆盖某个 key 时只有该 key 生效，其余默认值仍然应用。
- 共享主机命名空间时会跳过对应体系：`hostNetwork: true` 跳过 `net.*` 与 `kernel.domainname`，`hostIPC: true` 跳过 IPC 系列，`hostUsers: true` 或未设置时跳过 `user.*`。
- 变更**只对新创建的 Pod 生效**，已有 Pod 需要重建才能应用。
- 校验：非 namespaced、名称非法或 key 重复都会让 kubelet 无法启动。若写入的 `net.*` 在该内核上非 namespaced，沙箱创建会失败（`FailedCreatePodSandBox`），Pod 永远重试。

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

该配置作用于节点上的所有 Pod，适合整组节点都用于高性能网络的场景。不同 Pod 需要不同值时，用 Pod 的 `securityContext.sysctls` 覆盖。如果必须把 `somaxconn` 直接写进 Pod spec，那个节点的 kubelet 仍需 `--allowed-unsafe-sysctls=net.core.somaxconn`。

```mermaid
flowchart TB
  A["为 Pod 设置 sysctl"] --> B{"是 namespaced 的 net.*?<br/>且不是 hostNetwork?"}
  B -->|"否"| C["节点级设置<br/>DaemonSet · 启动配置"]
  B -->|"是"| D{"在 safe 列表里?"}
  D -->|"是"| E["securityContext.sysctls<br/>直接允许"]
  D -->|"否"| F{"集群 1.38+ 且用了<br/>DefaultPodSysctls?"}
  F -->|"是"| G["KubeletConfiguration<br/>defaultPodSysctls<br/>无需 allowedUnsafeSysctls"]
  F -->|"否"| H["kubelet --allowed-unsafe-sysctls<br/>按节点放行"]
  H --> I["未放行的节点上<br/>Pod 启动失败"]
```

## 6. 诊断命令、`SO_REUSEPORT`、按症状排查与 12 项检查清单

### 6.1 诊断命令速查表

| 目的 | 命令 |
|---|---|
| 监听器队列状态 | `ss -lnt`（Recv-Q 等待连接，Send-Q 最大 backlog） |
| 套接字状态汇总 | `ss -s` |
| TIME_WAIT 数量 | `ss -tan state time-wait \| wc -l` |
| 查找 CLOSE_WAIT 元凶 | `ss -tanp state close-wait` |
| TCP 内部指标 | `ss -tin`（cwnd、rtt、拥塞控制） |
| 累计计数 | `nstat -az` |
| conntrack 数量与统计 | `conntrack -C`、`conntrack -S` |
| conntrack sysctl | `sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max net.netfilter.nf_conntrack_buckets` |
| 内核日志 | `dmesg -T \| grep -iE 'nf_conntrack\|listen'` |
| 拥塞控制检查 | `sysctl net.ipv4.tcp_congestion_control net.ipv4.tcp_available_congestion_control` |
| qdisc 与 pacing | `tc qdisc show dev eth0` |
| 网卡丢包 | `ethtool -S eth0 \| grep -i drop` |
| 临时端口范围 | `sysctl net.ipv4.ip_local_port_range` |
| 套接字缓冲区 | `sysctl net.ipv4.tcp_rmem net.ipv4.tcp_wmem net.core.rmem_max net.core.wmem_max` |

### 6.2 `SO_REUSEPORT` — 把监听器拆到多个套接字

启用 `SO_REUSEPORT` 后，多个套接字可以绑定同一个 `IP:端口`，内核按 4 元组哈希分配连接。每个套接字都有**自己的 Accept 队列**，因此可以按工作进程、事件循环拆分队列，也减少单个 accept 锁的竞争。Nginx 用 `listen 8080 reuseport;` 开启，Netty 用 epoll 通道的 `SO_REUSEPORT` 选项。

- 它只是拆分队列，并不能解决 `accept()` 慢的问题，`somaxconn` 与应用 backlog 仍然需要。
- 已经建立的 keep-alive 连接会留在原套接字上，重启工作进程后连接可能集中到一个套接字。
- 旧内核或环境可能不支持 `SO_REUSEPORT`，需在生产内核上确认。

### 6.3 按症状排查

| 症状 | 优先检查 | 常见原因 | 处理 |
|---|---|---|---|
| 间歇超时与连接重置 | `ss -lnt` 的 Recv-Q≈Send-Q、`nstat -az \| grep Listen` | Accept 队列溢出 — 应用 backlog 太小或 `accept()` 太慢 | 同时调高应用 backlog 与 `somaxconn`，检查线程与 CPU，`tcp_abort_on_overflow` 保持 0 |
| `SyncookiesSent`·`TCPReqQFull` 增长 | `nstat -az \| grep -E 'Syncookies\|TCPReqQFull'` | `tcp_max_syn_backlog` 太小，或 SYN 洪泛 | 调高 backlog，加防火墙与限速 |
| `CLOSE_WAIT` 堆积、FD 耗尽 | `ss -tanp state close-wait` | 应用未调用 `close()`（响应体未关闭等） | 修改代码 — sysctl 无法解决 |
| `TIME_WAIT` 数万条 | `ss -tan state time-wait \| wc -l` | 主动关闭方（服务器或客户端）的正常状态 | 正常。用连接池与 keep-alive，出站可考虑 `tcp_tw_reuse=1` |
| `connect()` 报 `EADDRNOTAVAIL` | `ip_local_port_range`、`ss -tan state time-wait` | 临时端口耗尽 | 连接池与 keep-alive、扩大端口范围、出站 `tcp_tw_reuse` |
| `nf_conntrack: table full` | `conntrack -C`、`conntrack -S`、`dmesg` | 表上限太小、UDP DNS 洪峰、节点负载过多 | 调高 kube-proxy 的 `min` 与 `maxPerCore`、NodeLocal DNSCache、eBPF CT |
| 长距离、无线下吞吐上不去 | `ss -ti` 的 rtt、cwnd，`sysctl tcp_congestion_control` | CUBIC + 丢包与大 BDP | 考虑 `fq`+BBR，把 `tcp_rmem`、`tcp_wmem` 调到 2×BDP |
| 时延独自飙升（bufferbloat） | `tc qdisc show`、`ss -tim` | 缓冲区过大、缺少 `fq_codel` | 调整 `tcp_rmem[2]`，使用 `fq_codel` 或 `fq` |
| Pod 的 sysctl 没生效 | `kubectl describe pod` 事件 | unsafe sysctl 未放行、`hostNetwork`、非 namespaced 的 key | 检查 safe 列表，使用 1.38 `DefaultPodSysctls` 或 `--allowed-unsafe-sysctls` |

### 6.4 实战检查清单 12 项

- [ ] 用 `ss -lnt` 记录每个监听器的 `Recv-Q`/`Send-Q` 基线，**同时看应用 backlog 与 `somaxconn`**。
- [ ] 了解各服务器的默认 listen backlog — Nginx 511、Tomcat `accept-count` 100、Netty 与 Go 读取 `somaxconn`、Java `ServerSocket` 50。
- [ ] `tcp_abort_on_overflow` 保持默认 0，用队列、线程、CPU 调优吸收突发。
- [ ] 保持 `tcp_syncookies=1`（默认），通过 `TcpExtTCPReqQFullDrop`、`SyncookiesSent` 观察 SYN 队列溢出。
- [ ] 把 `CLOSE_WAIT` 当作代码与连接池问题而不是 sysctl 问题，用 `ss -tanp state close-wait` 找出元凶进程。
- [ ] 记住 `TIME_WAIT` 固定为 2MSL 60 秒、`tcp_fin_timeout` 无法缩短；`tcp_tw_reuse` 默认 2（仅 loopback），`tcp_tw_recycle` 已在 4.12 移除。
- [ ] 按 QPS 计算出发临时端口 — 28,232 个 ÷ 60 秒 ≈ 每个远端 470 连接/秒。先做连接池、keep-alive、HTTP/2。
- [ ] 用 `sysctl`、`ss -ti`、`tc qdisc show` 验证拥塞控制。主线的 `bbr` 是 BBRv1，BBRv3 是 out-of-tree（`google/bbr`）。
- [ ] 考虑 `fq`+BBR 与 2×BDP 的 `tcp_rmem`、`tcp_wmem`，但不要因过大缓冲区造成 bufferbloat；记住 6.18+ 把 `rmem_max`、`wmem_max` 默认值改为 4 MiB。
- [ ] 监控 conntrack 的 `entries / limit`、`early_drop`、`insert_failed`，理解 `max(min, min(maxPerCore × CPU, 1,048,576))` 与 `hashsize ≥ max/4`。
- [ ] Pod sysctl 只用 safe 列表（1.32 `tcp_rmem`、`tcp_wmem`，1.37 `tcp_slow_start_after_idle`、`tcp_notsent_lowat`），并知道 `somaxconn` 仍是 unsafe（issue #134194）。
- [ ] 用 1.38 `DefaultPodSysctls`（Beta，默认开启）设置节点默认值时，确认 namespaced 条件、跳过 hostNetwork、只对新 Pod 生效，已有 Pod 需重建才能应用。

---

内核网络调优不是“把某个值调大”，而是**根据症状缩小到是哪条队列堵了**。连接间歇性断开，就看 `ss -lnt` 的 Accept 队列与应用 backlog；套接字堆积，就分清 `CLOSE_WAIT` 与 `TIME_WAIT`；报文被丢弃，就看 `nf_conntrack` 与网卡丢包。在容器里，再按 1.38 的标准判断这个值能不能放进 Pod（safe 或 unsafe），还是应该下放到节点 kubelet 的 `DefaultPodSysctls`。反向代理的连接保持默认值与超时见 [Nginx 与 Envoy 反向代理实战设计](/zh/posts/nginx-envoy-reverse-proxy-http3-design/)，容器网络策略见 [Kubernetes NetworkPolicy 与 Cilium 实战设计](/zh/posts/kubernetes-networkpolicy-cilium-ebpf-design/)。
