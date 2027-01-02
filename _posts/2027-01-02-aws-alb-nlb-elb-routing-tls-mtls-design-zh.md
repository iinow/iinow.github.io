---
layout: post
title: "AWS ALB与NLB实战设计：路由算法、IdleTimeout、源IP保留、QUIC、mTLS与LCU预留"
summary: "从ALB、NLB与GWLB选型，到路由算法与ATW、IdleTimeout与502、源IP保留与PROXY Protocol v2、QUIC与mTLS，再到LCU计费与预留，按官方文档逐一整理。"
image: /img/og/aws-alb-nlb-elb-routing-tls-mtls-design-zh.png
image_alt: "AWS ALB与NLB实战设计：路由算法、IdleTimeout、源IP保留、QUIC、mTLS与LCU预留"
category: 开发
lang: zh
ref: aws-alb-nlb-elb-routing-tls-mtls-design
permalink: /zh/posts/aws-alb-nlb-elb-routing-tls-mtls-design/
---

<dl class="facts">
  <div><dt>ALB Idle 默认</dt><dd>60<small>秒</small></dd></div>
  <div><dt>NLB TCP Idle</dt><dd>350<small>秒</small></dd></div>
  <div><dt>ALB LCU 单价</dt><dd class="long">$0.008</dd></div>
  <div><dt>NLB 预留下限</dt><dd class="long">2,750<small>LCU/AZ</small></dd></div>
</dl>

大多数负载均衡故障并不是“负载均衡器挂了”，而是**一组互相冲突的默认值**。应用层的 keep-alive 是 20 秒，而 ALB 的 idle timeout 是 60 秒；TCP 目标组用了默认值，于是源 IP 保留是关闭的；有人开了 Target Optimizer，又顺手把算法改成 weighted random，结果报错。记住几个属性名可以避免这些坑，但要在设计时主动推翻默认值，就得知道**这些默认值为什么是这样**。

从 2025 年末到 2026 年，Elastic Load Balancing 变化不小。ALB 新增了 **Target Optimizer**（2025-11-20）、**JWT 访问令牌校验**（2025 年 11 月，文档历史 11-21）、**Transforms**（2025-10-15）和 **CNSA 2.0 策略**（文档历史 2026-11-17）；NLB 新增了 **QUIC 与 TCP_QUIC 透传**（2025-11-13）、**加权目标组**（2025-11-19）、**源 IP 版本监听器规则**（2026-07-10）、**mTLS**（2026-11-19）、**Service-managed EIP 查询**（2026-12-08）以及 **QUIC Connection ID 加密**（文档历史 2026-12-10）。

本文按实战设计顺序整理，内容核对自 2026 年 12 月末至 2027 年 1 月初的官方文档（`docs.aws.amazon.com/elasticloadbalancing/`）、价格页面、AWS 价格清单文件（2026-12-10）、What's New 与文档历史。除特别说明外，美元价格经价格清单确认在 `us-east-1` 与首尔（`ap-northeast-2`）相同，两个区域通用。

1. ALB、NLB、GWLB 选型 — 层级、目标类型、健康检查、fail-open
2. ALB 路由算法 — Round robin、Least outstanding、Weighted random、ATW、Target Optimizer
3. 超时、Keep-alive 与 Draining — 间歇性 502 的真相与参数对齐
4. NLB 源 IP 保留、PROXY Protocol v2、Cross-zone、Idle Timeout
5. 2025–2026 年新功能与 mTLS — ALB 的 passthrough 与 verify、NLB 的 verify 与身份过滤器
6. 计费与 LCU 预留、排障、12 项检查清单

## 1. ALB、NLB、GWLB 选型 — 层级、目标类型、健康检查

### 1.1 三类负载均衡的分岔口

Elastic Load Balancing 的现役世代有 Application（ALB）、Network（NLB）、Gateway（GWLB）三类，Classic（CLB）是上一代。选择标准与其看层级，不如看**你根据什么做分发**。要按 HTTP 请求里的路径、主机、请求头、JWT 分流，用 ALB；要把 TCP、UDP、QUIC 连接原样转发并需要固定 IP，用 NLB；要让流量经过防火墙或 DPI 设备检查，用 GWLB。

| 维度 | ALB | NLB | GWLB |
|---|---|---|---|
| 层级 | L7 | L4 | L3 网关 + L4 |
| 监听器协议 | HTTP、HTTPS、gRPC | TCP、UDP、TLS、QUIC、TCP_QUIC | IP（GENEVE 6081） |
| 目标类型 | instance、ip、lambda | instance、ip、alb | instance、ip |
| 接入方式 | VIP | VIP（每个 AZ 一个 IP） | 路由表条目 |
| 健康检查 | HTTP、HTTPS、gRPC | TCP、HTTP、HTTPS | TCP、HTTP、HTTPS |
| 是否终结流量（代理） | 是 | 是（取决于监听器） | 否 |
| PrivateLink | 否 | 是（TCP、TLS） | 是（GWLBE） |
| 目标异常时 | 剔除 unhealthy；全部异常则 fail-open | 相同（空目标组也 fail-open） | 已有流保持，新流改路由 |

三类负载均衡都靠部署在负载均衡所在区域和可用区的节点接收流量，而不是目标子网。所以“一个 AZ 挂了就损失一半流量”并不是负载均衡器的功能问题，而是通过**各 AZ 的容量分布与 cross-zone 设置**来解决（见 4.3 节）。

```mermaid
flowchart TB
  A["客户端流量"] --> B{"按 HTTP 或 gRPC 分发?"}
  B -->|"是"| ALB["ALB — L7，VIP"]
  B -->|"否"| C{"原样转发 TCP、UDP、QUIC?"}
  C -->|"是"| NLB["NLB — L4，固定 IP"]
  C -->|"否"| GW["GWLB — L3 网关"]
  ALB --> D["路径、主机、请求头、JWT"]
  NLB --> E["TLS 卸载、客户端 IP、mTLS"]
```

### 1.2 目标类型与协议组合

目标类型在创建目标组时确定，之后**不能修改**。ALB 与 NLB 都有 `instance` 和 `ip`，ALB 多一个 `lambda`，NLB 多一个 `alb`，各自约束不同。

- **ALB 的 `ip` 目标**只能来自目标组所在 VPC 的子网、`10.0.0.0/8`、`100.64.0.0/10`、`172.16.0.0/12`、`192.168.0.0/16`，**公网 IP 不可用**。对等连接 VPC（同区域或跨区域）以及通过 Direct Connect、Site-to-Site VPN 连接的本地资源都可以按 IP 注册。但同一 VPC 内另一个 ALB 的 IP 不能注册（对等连接 VPC 可以），对等连接 VPC 中的实例也不能按实例 ID 注册。
- **ALB 协议版本**默认为 HTTP/1.1，可提升到 HTTP/2 或 gRPC。两者都要求 HTTPS 监听器和 `forward` 动作。gRPC 健康检查路径必须是 `/package.service/method` 形式（默认 `/AWS.ALB/healthcheck`），默认成功码为 12。到 HTTP/2 目标的每条客户端连接最多 128 条流。
- **NLB 的 `alb` 目标**用于注册一个 ALB，即 NLB 提供固定 IP 与 PrivateLink、ALB 负责 L7 路由的组合。该目标组的属性固定为默认值。
- **NLB 监听器与目标组的组合**由表格限定：TCP 监听器 → TCP、TCP_UDP、TCP_QUIC（instance/ip）或 `alb`；TLS 监听器 → TCP 或 TLS；UDP → UDP 或 TCP_UDP；QUIC → QUIC 或 TCP_QUIC；TCP_QUIC → TCP_QUIC。QUIC 与 TCP_QUIC 目标组不支持 IPv6 目标组。

### 1.3 健康检查默认值与 fail-open

ALB 和 NLB 都一样：新注册的目标只要**通过一次**健康检查就变为 healthy（与配置的阈值无关），连续失败达到阈值就被剔除。当所有启用的 AZ 都 unhealthy 时，负载均衡器会 **fail-open**，把所有流量发给所有目标。NLB 的空目标组也会 fail-open。

| 设置 | ALB 默认 | NLB 默认 |
|---|---|---|
| 协议 | HTTP | TCP |
| 间隔 | 30 秒（Lambda 35 秒），5–300 秒 | 30 秒，5–300 秒 |
| 超时 | 5 秒（Lambda 30 秒），2–120 秒 | HTTP 6 秒，TCP、HTTPS 10 秒 |
| 健康阈值 | 5（2–10） | 5（2–10） |
| 不健康阈值 | 2（2–10） | 2（2–10） |
| 成功码 | 200（gRPC 12），200–499 | 200–399 |
| 路径 | `/`（gRPC `/AWS.ALB/healthcheck`） | `/` |

ALB 健康检查**不支持 WebSocket**。NLB 的 HTTPS 健康检查无论监听器安全策略如何，始终使用 `ELBSecurityPolicy-TLS13-1-0-2021-06`；HTTP/HTTPS 健康检查的 Host 头是负载均衡节点的 IP 和监听端口，而不是目标 IP。ALB 可以把健康检查日志写入 S3，排查间歇性 unhealthy 的原因码最方便。

“只要有一个健康目标就算 healthy”的默认行为可以用**目标组健康**设置改变。当健康目标低于数量或百分比阈值时，可以选择 DNS failover（把该 AZ 的负载均衡 IP 从 DNS 中移除）和 routing failover（把流量发给该 AZ 的全部目标，包括不健康的）。同时设置数量和百分比时，任一越界即触发；DNS failover 阈值必须大于等于 routing failover 阈值。DNS failover 会影响该负载均衡下的所有目标组，且客户端 DNS 缓存 TTL 为 60 秒，期间旧 IP 仍可能被使用。

## 2. ALB 路由算法 — Round robin、ATW、Target Optimizer

### 2.1 三种算法与限制

ALB 每个目标组同一时间只有一种生效算法，可以随时更改。选择取决于请求开销是否一致、目标规格是否一致，以及是否要让异常目标自动减流。

| 算法 | 行为 | 适用 | 不能同时使用 |
|---|---|---|---|
| `round_robin`（默认） | 按顺序均匀分发到健康目标 | 请求复杂度与目标性能相近 | 启用 Target Optimizer 后只能用这个 |
| `least_outstanding_requests` | 选正在处理的请求最少的目标 | 请求复杂度或目标性能差异大 | slow start |
| `weighted_random` | 按权重随机分发 | 想使用 ATW anomaly mitigation | slow start、sticky sessions |

几条细则在实战中经常卡人：

- 启用 **sticky sessions** 后，算法只用于首次选择目标，同一客户端的后续请求都去同一目标。
- **least outstanding requests** 会把 ALB 从 HTTP/2 转成 HTTP/1.1 发往目标的一个请求计为多个请求。WebSocket 用该算法选定目标后，所有消息都走这条连接。
- 只有 **weighted random** 才能开启 **ATW anomaly mitigation**，且不能与 sticky sessions 或 slow start 同时使用。
- **启用 Target Optimizer 后**，算法只能是 round robin。

```bash
aws elbv2 modify-target-group-attributes \
  --target-group-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:targetgroup/api/73e2d6bc24d8a067 \
  --attributes "Key=load_balancing.algorithm.type,Value=weighted_random" \
               "Key=load_balancing.algorithm.anomaly_mitigation,Value=on"
```

### 2.2 Automatic Target Weights（ATW）— 异常检测与缓解

ATW 由**异常检测**和**异常缓解**两部分组成。

- **检测始终开启且无法关闭。** 它监控目标的 HTTP 5xx 响应和连接失败，与同组其他目标比较错误比例，显著偏高的标记为 `anomalous`，其余为 `normal`。
- **检测至少需要 3 个健康目标**，且不支持 Lambda 目标。
- **检测独立于健康检查。** 一个目标可以全部通过健康检查却因错误率高被标为 anomalous，这不会改变其健康状态。
- **缓解只能在 `weighted_random` 下开启。** 开启后**每 5 秒**把异常目标的流量压到维持缓解所需的最低限度；恢复正常的目标会逐步回升到与其他目标持平。
- API 属性 `load_balancing.algorithm.anomaly_mitigation` 默认为 `off`。控制台说明写的是首次选择 weighted random 时会以开启状态呈现，因此 IaC 中务必显式写值。

状态可通过 `describe-target-health --include AnomalyDetection` 或控制台的目标页查看。

### 2.3 Target Optimizer — 用 pull 模型强制并发上限

2025 年 11 月 20 日推出的 Target Optimizer 把 ALB 从**推送（push）改成拉取（pull）**：不再是负载均衡器猜测，而是目标主动来要工作。它能精确限制每个目标的并发请求数，最适合**低并发、高成本**的目标，比如一次只能处理一两个请求的 LLM 推理或 GPU 工作负载。

流程分三步：目标上运行一个位于 ALB 与应用之间的内联代理（agent），实时统计在途请求；当数量低于配置上限时，向某个 ALB 节点发出“可以再来一个请求”的信号。ALB 只向发出信号的目标发送请求，从而消除多个独立 ALB 节点造成的热点和过载。

| 项目 | 内容 |
|---|---|
| 开启时机 | **仅在创建目标组时**。target control port 创建后不可修改 |
| 目标类型 | instance、ip（含 Pod sidecar）。不支持 Lambda |
| 路由算法 | **只能是 round robin** |
| Agent 镜像 | `public.ecr.aws/aws-elb/target-optimizer/target-control-agent:latest` |
| 并发上限 | `TARGET_CONTROL_MAX_CONCURRENCY` 0–1,000，默认 **1** |
| 健康检查 | 把健康检查端口设为与 `TARGET_CONTROL_DATA_ADDRESS` 相同，agent 异常时健康检查也会失败 |
| 费用 | 启用 Target Optimizer 的目标组**消耗更多 LCU** |

```bash
# 1) 在目标上运行 agent（应用监听 8080，接收 ALB 流量用 80）
docker run -d --name target-optimizer-agent --restart unless-stopped --network host \
  -e TARGET_CONTROL_DATA_ADDRESS=0.0.0.0:80 \
  -e TARGET_CONTROL_CONTROL_ADDRESS=0.0.0.0:3000 \
  -e TARGET_CONTROL_DESTINATION_ADDRESS=127.0.0.1:8080 \
  -e TARGET_CONTROL_MAX_CONCURRENCY=2 \
  public.ecr.aws/aws-elb/target-optimizer/target-control-agent:latest

# 2) 指定目标控制端口创建目标组（之后不可修改）
aws elbv2 create-target-group \
  --name llm-inference-tg --protocol HTTP --port 80 \
  --target-type ip --vpc-id vpc-1234567890abcdef0 \
  --health-check-port 80 --target-control-port 3000
```

Agent 用 Rust 编写，发布 `TargetControlRequestCount`、`TargetControlRequestRejectCount`、`TargetControlActiveChannelCount`、`TargetControlChannelErrorCount`、`TargetControlWorkQueueLength` 等指标。修改环境变量需要重启 agent。

```mermaid
flowchart TB
  R["请求到达"] --> ALG{"目标组算法"}
  ALG -->|"round_robin"| RR["按顺序均匀分发"]
  ALG -->|"least_outstanding_requests"| LOR["在途请求最少的目标"]
  ALG -->|"weighted_random"| WR["按权重随机"]
  WR --> ATW{"Anomaly mitigation"}
  ATW -->|"on"| MIT["每 5 秒压缩异常目标"]
  ATW -->|"off"| PLAIN["仅按权重"]
  RR --> TO["Target Optimizer：pull"]
```

## 3. 超时、Keep-alive 与 Draining — 间歇性 502 的真相

### 3.1 ALB idle timeout 与 HTTP/2 PING 的坑

`idle_timeout.timeout_seconds` 是 ALB 在客户端连接或目标连接上没有数据往来时保持连接的时间，默认 **60 秒**，范围 **1–4,000 秒**。上传等长耗时操作要在每个空闲周期内至少发送 1 字节，或调大超时。

最容易被忽略的一点：**ALB 不支持 HTTP/2 PING 帧**，PING 不会重置空闲计时器。只靠 PING 维持长连接的 gRPC 或 HTTP/2 客户端，可能在 60 秒后被 ALB 断开。

### 3.2 后端 keep-alive 短于 ALB 就会 502

官方文档建议应用程序的 idle timeout **大于**负载均衡器。应用如果不正常地关闭 TCP 连接，ALB 可能在收到关闭包之前就往该连接发请求，客户端于是收到 **HTTP 502 Bad Gateway**。间歇性 502、尤其是空闲一段时间后的第一个请求出现 502，首先要怀疑这种竞态。

Tomcat 系 Spring Boot 默认不设置 `server.tomcat.keep-alive-timeout`（使用 `connectionTimeout`），`server.tomcat.max-keep-alive-requests` 默认是 **100**。配合 60 秒的 ALB idle timeout，需要把应用 keep-alive 设得更长，并把请求数上限设为无限制（-1）或较大值。

| 组件 | 默认 | ALB idle 60 秒时建议 |
|---|---|---|
| ALB `idle_timeout.timeout_seconds` | 60 秒 | 保持，或调到 120 秒 |
| Tomcat `server.tomcat.keep-alive-timeout` | `connectionTimeout`（20 秒） | `75s`（大于 ALB） |
| Tomcat `server.tomcat.max-keep-alive-requests` | 100 | `-1` 或 1,000 |
| Nginx `keepalive_timeout` | 75 秒 | 保持，配合 upstream `keepalive` 调整 |

```yaml
# application.yml — 长于 ALB 的 idle timeout 60 秒
server:
  tomcat:
    keep-alive-timeout: 75s
    max-keep-alive-requests: -1
  shutdown: graceful
spring:
  lifecycle:
    timeout-per-shutdown-phase: 25s
```

```mermaid
sequenceDiagram
  participant C as 客户端
  participant A as ALB
  participant T as 后端
  C->>A: 请求（keep-alive）
  A->>T: HTTP/1.1 请求
  Note over A: 空闲计时 60 秒
  Note over T: keep-alive 20 秒，连接关闭
  A->>T: 发送下一个请求
  T-->>A: RST 或 FIN
  A-->>C: 502 Bad Gateway
```

### 3.3 客户端 keep-alive — `client_keep_alive.seconds`

ALB 与**客户端**之间持久连接的最长保持时间由 `client_keep_alive.seconds` 控制，默认 **3,600 秒（1 小时）**，范围 **60–604,800 秒（7 天）**，不能关闭。到期后 ALB 会再接收一个请求，然后优雅关闭连接：HTTP/1.x 发送 `Connection: close` 响应头，HTTP/2 发送 `GOAWAY` 帧。

关键点是这个计时器**从连接建立时开始，期间无论有无流量都不会重置**。因此建连一小时后，下一个请求会重新建连；修改数值也只对新连接生效。在用 zonal shift 或 zonal autoshift 把流量移出受损 AZ 时，已有连接的客户端会继续向受损 AZ 发请求直到重连，所以**调低这个值**能缩短恢复窗口。切换到 `dualstack-without-public-ipv4` 时 ALB 也会等待活跃连接结束，同样可以通过调低它来加快切换。

### 3.4 Deregistration delay 与 draining

`deregistration_delay.timeout_seconds` 是目标注销后保持 `draining` 状态的时间，默认 **300 秒**，范围 **0–3,600 秒**，到期后变为 `unused`。

- 如果注销中的目标没有在途请求也没有活跃连接，ALB 会**立即**完成注销，但控制台在超时到期前仍显示 `draining`。
- 如果目标在 draining 结束前关闭连接，客户端会收到 **500 级错误**。要把 Spring Boot 的 `server.shutdown=graceful` 和关闭超时调到 draining 窗口以内。
- **`deregistration_delay.connection_termination.enabled` 是 NLB 专用属性**。新的 UDP、TCP_UDP 目标组默认为 `true`，其他 NLB 目标组默认为 `false`。ALB 没有这个属性。

```bash
# ALB idle timeout 与客户端 keepalive
aws elbv2 modify-load-balancer-attributes \
  --load-balancer-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:loadbalancer/app/api/50dc6c495c0c9188 \
  --attributes "Key=idle_timeout.timeout_seconds,Value=120" \
               "Key=client_keep_alive.seconds,Value=300"

# 缩短目标组 draining（例如 60 秒）
aws elbv2 modify-target-group-attributes \
  --target-group-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:targetgroup/api/73e2d6bc24d8a067 \
  --attributes "Key=deregistration_delay.timeout_seconds,Value=60"
```

## 4. NLB — 源 IP 保留、PROXY Protocol v2、Cross-zone、Idle Timeout

### 4.1 源 IP 保留的默认值随协议而变

NLB 后面的目标看到的是客户端 IP 还是 NLB 节点的私有 IP，由 `preserve_client_ip.enabled` 决定，**默认值按目标类型和协议不同**。这张表记错，就会出现“NLB 后面看不到客户端 IP”。

| 目标组类型 | 源 IP 保留默认与可否更改 |
|---|---|
| `instance`（任意协议） | 开启 · 只能关闭 |
| `ip` + UDP、TCP_UDP、QUIC、TCP_QUIC | 开启 · 不能关闭 |
| `ip` + TCP 或 TLS | **关闭** · 可以开启 |

开启保留时，目标收到的地址取决于目标的 IP 族：IPv4 实例和 IPv4 IP 目标在 IPv4 请求中收到客户端 IPv4，在 IPv6 请求中收到负载均衡器的 IPv4；IPv6 IP 目标在 IPv6 请求中收到客户端 IPv6，在 IPv4 请求中收到负载均衡器的 IPv6。

以下情况无法保留：

- 经由 **Transit Gateway** 到达的目标。
- 通过 **Gateway Load Balancer 端点**检查流量的架构。
- **PrivateLink 入站**流量（源始终是 NLB 私有 IP）。
- 从 **IPv6 转 IPv4** 的流量。
- 目标组包含**另一个 NLB 的网卡（PrivateLink ENI）**时，不仅不支持，还会断通信。
- C1、CC1、CC2、CG1、CG2、CR1、G1、G2、HI1、HS1、M1、M2、M3、T1 等实例类型不支持（建议按 IP 注册并关闭保留）。
- 在内部 NLB 上开启保留后，**NAT 回环（hairpinning）**不可用。目标需要访问自己前面的 NLB 时，要么关闭保留，要么用 PROXY Protocol v2 读取客户端 IP。
- 变更只对**新的 TCP 连接**生效，且开启要求目标与 NLB 同 VPC 或同区域的以对等连接 VPC。
- 关闭保留时，每个 NLB 客户端 IP 与目标（IP:port）组合的上限约为**同时 55,000 个连接（或每分钟约 55,000 个）**，超过会出现端口分配错误。

```bash
# 在 IP 目标 + TCP 目标组上开启源 IP 保留
aws elbv2 modify-target-group-attributes \
  --target-group-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:targetgroup/tcp-ip-tg/9f1c0b2e8a7d6543 \
  --attributes "Key=preserve_client_ip.enabled,Value=true"
```

### 4.2 PROXY Protocol v2 — 健康检查也会带请求头

当同 VPC、对等连接条件不满足，或要避开 NAT 回环时，用 **PROXY Protocol v2**（`proxy_protocol_v2.enabled`）传递客户端信息。v2 是二进制编码；TCP 监听器只在 TCP 数据前**追加**请求头，不会丢弃或覆盖已有数据（包括客户端或上游代理已经写入的 PROXY 头），所以可能出现多个头。

- **TLS 监听器**不支持带有客户端或其他代理所发 PROXY Protocol 头的入站连接。
- **QUIC 流量**不支持 PROXY Protocol v2。
- **健康检查连接同样带请求头**，但不含客户端连接信息。无法解析的目标会以 `HTTP 400 Bad request` 健康检查失败，因此要么拆分健康检查端口，要么让解析器兼容。
- PrivateLink（VPC 端点服务）消费者流量的源显示为 NLB 私有 IP，需要消费者 IP 时开启 PROXY Protocol v2 从请求头读取；此时头里以 TLV 形式附带端点 ID（`PP2_TYPE_AWS` 0xEA，子类型 `PP2_SUBTYPE_AWS_VPCE_ID` 0x01）。

```bash
aws elbv2 modify-target-group-attributes \
  --target-group-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:targetgroup/tcp-ip-tg/9f1c0b2e8a7d6543 \
  --attributes "Key=proxy_protocol_v2.enabled,Value=true"
```

### 4.3 Cross-zone load balancing — NLB 默认关闭

ALB 在负载均衡器层面**始终开启且不能关闭**（可在目标组层面例外关闭）；NLB 恰好相反，**默认关闭**。在 NLB 上开启后，**跨 AZ 数据传输会产生 EC2 数据传输费用**。

| 项目 | ALB | NLB |
|---|---|---|
| 负载均衡器层面默认 | 始终开启（不能关闭） | 关闭（可开启） |
| 目标组层面 | 默认跟随负载均衡器设置，可关闭 | 默认跟随，instance/ip 组可覆盖 |
| `alb` 目标组 | — | 始终继承负载均衡器设置（不可覆盖） |
| 关闭时的注意点 | 空 AZ 触发 503，且不支持 sticky 与 Lambda | 空 AZ 视为不健康，需自行保证各 AZ 容量 |

在 NLB 上关闭 cross-zone 运行时，必须**为每个 AZ 准备同等容量的目标**。某个 AZ 为空就会被视为不健康并从 DNS 中移除。开启后单个 AZ 整体故障可由其余 AZ 分担，但要接受跨 AZ 传输费用和跨 AZ 负载。

NLB 还有**可用区 DNS 亲和（`dns_record.client_routing_policy`）**：`availability_zone_affinity`（100%）、`partial_availability_zone_affinity`（85%）、`any_availability_zone`（0%，默认），仅对通过 Route 53 Resolver 解析 NLB 域名的客户端生效。开启亲和后客户端会连到本 AZ 的 NLB IP，配合关闭 cross-zone 很自然，但各 AZ 负载会不均衡，需要**按 AZ 独立扩缩容**。不均衡过大时关闭亲和，会在 DNS TTL（60 秒）内重新均匀分布。

### 4.4 NLB 的 Idle Timeout — TCP 350 秒、TLS 固定 350 秒、UDP 固定 120 秒

NLB 也有空闲计时器，数值与 ALB 不同。

| 范围 | 默认与可调范围 |
|---|---|
| TCP 监听器 | **350 秒** · 60–6,000 秒（`tcp.idle_timeout.seconds`） |
| TLS 监听器 | 350 秒 · **不可调** |
| UDP 流 | 120 秒 · **不可调** |
| QUIC | — · 无单独公开值 |

- 超过 TCP idle timeout 后，客户端的下一个数据包会收到 **TCP RST**。任一侧的 TCP keepalive 会重置计时器。
- 如果把它调到**大于 350 秒**，目标 EC2 网卡的连接跟踪超时（`TcpEstablishedTimeout`）必须不小于 NLB 的 idle timeout。Nitro V6 及以上实例默认 350 秒，只调大 NLB 会让目标网卡先丢弃状态，数据包被静默丢弃；用 `ModifyNetworkInterfaceAttribute` 调整。
- TLS 监听器上，任一侧发送 TCP keepalive 时，NLB 会**每 20 秒**向两侧生成 keepalive（不可修改）。
- UDP 虽无连接，NLB 仍维护流状态；超过 120 秒后同样的包会被当作新流，可能发往其他目标。
- EC2 实例必须在**30 秒内**响应新请求才能建立回程路径。
- 出现端口分配错误又无法加目标时，可加**辅助 IPv4**。`secondary_ips.auto_assigned.per_subnet` 为 0–7，**只能增不能减**，且在删除 NLB 之前无法释放；子网必须有空闲 IPv4。

## 5. 2025–2026 年新功能与 mTLS

### 5.1 时间线

依据官方文档历史与 What's New 核对，日期以文档历史为准，What's New 发帖日期相差几天的在括号中注明。

| 日期·服务 | 功能与实战意义 |
|---|---|
| 2025-02-13 · NLB | 已有 NLB 可停用可用区 |
| 2025-02-28 · ALB | HTTP 响应头修改扩展到**所有响应码**（原先仅 2xx、3xx） |
| 2025-07-29 · NLB | 网卡增加辅助 IPv4，缓解端口分配错误 |
| 2025-10-15 · ALB | **Transforms** — `host-header-rewrite`、`url-rewrite` 正则改写 |
| 2025-11-13 · NLB | **QUIC、TCP_QUIC 透传**（RFC 9000，仅 QUIC v1，按 UDP LCU 计量） |
| 2025-11-19 · NLB | **加权目标组** — 默认动作最多 5 个，权重 0–999 |
| 2025-11-20 · ALB | **Target Optimizer** — agent 拉取模型强制并发上限 |
| 2025-11-21 · ALB | **JWT 访问令牌校验**动作（What's New 11-12，仅 RS256） |
| 2026-07-10 · NLB | **监听器规则** — 双栈 NLB 按源 IP 版本分流 |
| 2026-08-04 · ALB、NLB | 符合 RFC 9151（CNSA 1.0）的 TLS 策略 |
| 2026-09-24 · NLB | Zonal shift 扩展到 cross-zone + 不健康连接终止、UDP、ALB 目标 |
| 2026-11-17 · ALB | **CNSA 2.0 策略**（ML-KEM-1024，What's New 11-20） |
| 2026-11-19 · NLB | **mTLS** — TLS 监听器 verify 模式与 client certificate identity filters |
| 2026-11-19 · ALB | 通过 `x-amzn-tls-kx` 头暴露客户端密钥交换组 |
| 2026-12-08 · NLB | 在账户中查看 Service-managed EIP（`ServiceManaged=nlb`） |
| 2026-12-10 · NLB | **QUIC Connection ID 加密**（Secrets Manager，What's New 12-11） |

只挑与日常直接相关的细节：

- **ALB Transforms**：每条规则最多一个 `host-header-rewrite` 和一个 `url-rewrite`，不能用于默认规则。没有匹配时原样转发；匹配了但改写失败会返回 **HTTP 500**。正则不支持前后瞻、反向引用、Unicode 字符类；URL 改写只改路径和查询串，不能改协议和端口。
- **ALB JWT 校验**：在 HTTPS 监听器上作为路由前动作 `jwt-validation`，校验 JWKS 端点、issuer 和最多 10 条附加声明。签名**仅支持 RS256**，JWKS 响应不超过 150KB、10 个键；`iss` 与 `exp` 必填，`nbf`、`iat` 存在时也校验。
- **NLB QUIC**：监听器为 `QUIC` 或 `TCP_QUIC`，工作在透传模式。没有版本协商，**仅支持 QUIC v1**；借助 Connection ID 在客户端切换网络时保持会话粘性。计费落在现有 UDP LCU 额度内。
- **NLB QUIC Connection ID 加密**：目标用 AES-128-ECB 加密 Connection ID 中的服务器 ID 和 nonce，避免外部推断后端结构。仅在创建目标组时开启（`--quic-cid-encryption-enabled`，仅 IPv4）。ELB 在您的账户中创建 Secrets Manager 密钥并每 7 天自动轮换；最多同时使用 6 个密钥槽，轮换 6 次（约 6 周）后旧槽停用，使用该密钥的连接会被断开。密钥值含 `slotIndex`、`keyMaterial`（base64 的 16 字节）、`versionId`，目标应读取 `AWSCURRENT`。会产生 Secrets Manager 请求费用。
- **NLB 加权目标组**：默认动作最多挂 5 个目标组，权重 0–999。只对新建连接生效；需要目标组粘性时还要在监听器端开启（TLS 监听器不支持）。
- **NLB 监听器规则**：仅双栈 NLB 可用，条件只有 `source-ip` 的 `IpAddressType`（ipv4/ipv6），与 ALB 基于 CIDR 的 `source-ip` 不同。每个 NLB 100 条规则，每个动作 5 个目标组。
- **Service-managed EIP**：互联网型 NLB 不指定 EIP 时，ELB 会分配 EIP 并标记 `ServiceManaged` 为 `nlb`。不能修改、解除或释放，也不计入 EIP 配额。已有 NLB 的旧 IP 不会出现在账户中，新增子网后只出现该子网的 IP。
- **CNSA 2.0**：`ELBSecurityPolicy-TLS13-1-3-CNSA2-INTEROP1-FIPS-PQ-2026-07`（仅 TLS 1.3）与 `...-1-2-CNSA2-INTEROP2-...`（TLS 1.3、1.2）。不做混合，采用**纯 ML-KEM-1024 + secp384r1 回退**；监听器选用后，到后端的连接也会使用 CNSA 2.0 后端专用策略。文档建议不要一步到位，先迁到 RFC 9151 interop 策略验证客户端兼容性。

### 5.2 ALB mTLS — passthrough 与 verify

ALB 的 mTLS 有两种模式。**passthrough** 不验证客户端证书链，直接转给目标；**verify** 由 ALB 验证 X.509v3 证书，只放行通过校验的请求。

| 模式 | ALB 做什么 · 目标收到的请求头 |
|---|---|
| `passthrough` | 不验证，直接转发 · `X-Amzn-Mtls-Clientcert` — URL 编码的整条 PEM 链（叶证书到根） |
| `verify` | 校验信任存储链与 CRL · `X-Amzn-Mtls-Clientcert-Serial-Number`、`-Issuer`、`-Subject`、`-Validity`、`-Leaf` |

verify 的信任存储由 S3 中的 CA 证书包（PEM，整批上传，不支持单个上传）和可选的 CRL 组成。CRL **仅支持 PEM**，一个信任存储只能放一个 CA 包。两种模式都**不支持会话恢复**。在监听器上开启 “Advertise CA subject names” 会在 TLS `CertificateRequest` 中附上受信任 CA 的 DN 列表，方便客户端选择正确的证书。

最重要的坑是 **CRL 只是快照**。把 CRL 加入信任存储时，ALB 读取的是那个 S3 对象版本，文件更新后不会自动重新读取。已吊销的证书**在再次调用 `add-trust-store-revocations` 之前会一直通过**。AWS Private CA 在吊销后写 CRL 到 S3 最长需要 30 分钟，且输出是 DER，需要转成 PEM 再上传。每次添加都会生成新的 revocation ID，旧 ID 不能复用。因此必须设计 **CRL 自动刷新流水线，或在难以刷新时改用短生命周期客户端证书**。

其他限制与配额：

- 序列号为负的证书无法通过 CRL 吊销。
- 每账户 20 个信任存储，每个信任存储 25 张 CA 证书，证书链深度 4，每存储 500,000 条吊销记录，30 个 CRL（每个 50MB），CA 证书大小 16KB。
- **每个负载均衡器最多 2 个 mTLS verify 监听器**（不可调整）。
- 信任存储按关联的负载均衡器计费 `$0.005`/小时。启用 mTLS 后 LCU 的活跃连接维度从 **3,000 降为 1,500**；证书密钥大于 RSA 2K 或 ECDSA 256 时，新建连接维度的 LCU 计算也会变化。
- 连接日志（connection logs）会记录客户端证书信息与 TLS 结果。

```bash
# 创建信任存储并挂到监听器（verify 模式）
aws elbv2 create-trust-store --name partner-ca \
  --ca-certificates-bundle-s3-bucket my-trust-bucket \
  --ca-certificates-bundle-s3-key ca/bundle.pem

aws elbv2 add-trust-store-revocations \
  --trust-store-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:truststore/partner-ca/0f1e2d3c4b5a \
  --revocation-contents "RevocationType=CRL,S3Bucket=my-trust-bucket,S3Key=crl/revoked.pem"

aws elbv2 modify-listener \
  --listener-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:listener/app/api/50dc6c495c0c9188/8a7b6c5d4e3f2a1b \
  --mutual-authentication Mode=verify,TrustStoreArn=arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:truststore/partner-ca/0f1e2d3c4b5a
```

### 5.3 NLB mTLS — 仅 verify 与身份过滤器

2026 年 11 月 19 日推出的 NLB mTLS **仅支持 TLS 监听器的 verify 模式**。没有 ALB 那样的 passthrough，目标也拿不到客户端证书数据，所以基于证书的授权要在 NLB 用**身份过滤器（client certificate identity filters）**完成。

放行顺序是固定的：① 客户端证书能链到信任存储中的 CA，且链上每张证书都在有效期内；② 如果配置了过滤器，至少匹配一条；③ 再做 CRL 吊销检查。三项全部通过才会到达目标。

| 过滤器项 | 内容 |
|---|---|
| 字段 | `subject-cn`、`subject-ou`、`san-dns`、`san-uri`（含 SPIFFE ID） |
| 匹配 | `exact`、`prefix`，值 1–256 个可打印 ASCII 字符 |
| 组合 | OR — 匹配任意一条即放行，全不匹配则拒绝（有过滤器时 fail-closed） |
| 数量 | 每个监听器最多 100 条；未配置过滤器则所有通过链和 CRL 的证书都放行 |
| 大小写 | CN、OU、SAN.DNS 不区分；SAN.URI 仅协议和主机不区分，路径区分 |
| 失败记录 | 访问日志 `tls_verify_status` 记录 `CertificateFilterNoMatch` |

扩展密钥用法（EKU）默认也会校验：证书带 EKU 时必须包含 `clientAuth`（OID 1.3.6.1.5.5.7.3.2）；带密钥用法（KU）时必须标明 `digitalSignature` 或 `keyAgreement`；两项扩展都不存在则不做该项检查。链深度 4、链大小 16KB、叶证书主体 DN 1,024 字节为上限，同样不支持会话恢复。

两个可选设置：`IgnoreClientCertificateExpiry`（默认 `false`）允许已过期但仍能链到受信任 CA 的证书；`AdvertiseTrustStoreCaNames`（默认关闭）向客户端告知受信任的 CA DN。身份过滤器在 NLB mTLS 中**不额外收费**，mTLS 通过 NLCU 维度计费（TLS 50 个/秒、3,000 活跃 → mTLS 25 个/秒、3,000 活跃）。

```bash
# 在 NLB 的 TLS 监听器上启用 mTLS
aws elbv2 modify-listener \
  --listener-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:listener/net/edge/1a2b3c4d5e6f7a8b/9b8c7d6e5f4a3b2c \
  --mutual-authentication Mode=verify,TrustStoreArn=arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:truststore/partner-ca/0f1e2d3c4b5a \
  --ssl-policy ELBSecurityPolicy-TLS13-1-2-2021-06
```

```mermaid
flowchart TB
  C["客户端证书"] --> V{"链校验"}
  V -->|"失败"| X["TLS 握手结束"]
  V -->|"通过"| F{"身份过滤或转发头"}
  F -->|"不匹配"| X
  F -->|"匹配"| R{"CRL 查询"}
  R -->|"已吊销"| X
  R -->|"否"| OK["转发到目标"]
```

### 5.4 mTLS 选 ALB 还是 NLB

- 需要**按 HTTP 请求授权**，或应用要通过请求头拿到 Subject、Issuer，选 **ALB verify**。不需要请求头、只做链校验时，ALB verify 也最简单。
- 需要**保留 L4 TLS**（目标端再次终结 TLS 或原样接收 TCP），只在前端做客户端认证，选 **NLB mTLS**。
- 客户端分散在多个 CA 下，需要“只允许某个 OU 或 SPIFFE ID”这类**按身份授权**的策略，NLB 身份过滤器能省掉目标里的代码；ALB verify 没有等价过滤器，只能让应用读取 `X-Amzn-Mtls-*` 头判断。
- 如果吊销必须即时生效，要么先搭好 CRL 自动刷新流水线，要么用短生命周期证书让吊销不再必要。这一判断对 ALB 与 NLB 都适用。

## 6. 计费与 LCU 预留、排障、检查清单

### 6.1 LCU 与 NLCU — 四个维度与三个维度

ALB 按 **LCU** 四个维度（新建连接、活跃连接、处理字节、规则评估）中**最大的一个**计费；NLB 按 **NLCU** 三个维度（新建连接/流、活跃连接/流、处理字节）中最大的一个计费。

| 维度 | 每个 ALB LCU | 每个 NLCU |
|---|---|---|
| 新建连接/流 | 每秒 25 个 | TCP 800、UDP 400、TLS 50、mTLS 25 |
| 活跃连接/流 | 每分钟 3,000 个（mTLS 1,500） | TCP 100,000、UDP 50,000、TLS 与 mTLS 3,000 |
| 处理字节 | 每小时 1GB（Lambda 目标 0.4GB） | 每小时 1GB |
| 规则评估 | 每秒 1,000 次（前 10 条规则免费） | — |

- ALB 规则评估为 `请求速率 × (处理规则数 − 10)`，规则不超过 10 条时忽略该维度。
- NLB 的 QUIC 流量在现有 **UDP LCU** 额度内计量。
- ALB mTLS 将活跃连接维度降为 1,500，且处理字节包含插入请求头的证书元数据。
- 启用 Target Optimizer 的目标组比普通目标组消耗更多 LCU。

### 6.2 单价与计算示例

以下单价来自 2026 年 12 月 10 日价格清单文件中的 `us-east-1` 与 `ap-northeast-2`（两个区域相同）。

| 项目 | 每小时 | 容量单位 |
|---|---|---|
| ALB | `$0.0225` | LCU-h `$0.008` |
| NLB | `$0.0225` | NLCU-h `$0.006` |
| GWLB | `$0.0125` | GLCU-h `$0.004` |
| CLB | `$0.025` | 每处理 GB `$0.008` |
| 信任存储（mTLS） | `$0.005` | 每个关联的负载均衡器 |

使用 LCU 预留时，预留 LCU-h 按同样单价（ALB `$0.008`、NLB `$0.006`）计费，只有超出预留的部分另算。新账户免费额度为 CLB 与 ALB 共用每月 750 小时、ALB 15 个 LCU；2025 年 7 月 15 日之后的新账户改为最高 `$200` 的抵用金。

用文档示例找感觉：每秒 1 个新连接（保持 2 分钟）、每秒 5 个请求、每秒 300KB、60 条规则的 ALB，处理字节维度 1.08 LCU 最大，`1.08 × $0.008 = $0.00864/小时`，加上 `$0.0225` 为 `$0.03114/小时`，30 天 **`$22.42/月`**。NLB 每秒接收 50 个 TLS 新连接时，新建连接维度正好 1 NLCU，`$0.0285/小时`，30 天 **`$20.52/月`**。

### 6.3 LCU 预留 — 用什么衡量、先做什么

LCU 预留是提前锁定负载均衡器自动扩缩容不会低于的最小容量，适合一次性流量高峰、从第一秒就需要高容量的迁移，以及反复出现的峰值。

| 项目 | ALB | NLB |
|---|---|---|
| 衡量指标 | `PeakLCUs`（每分钟 Sum） | `Max(ProcessedBytes)` → 2.2Mbps = 1 LCU |
| 最小预留 | 100 LCU | **每可用区 2,750 LCU** |
| 默认配额 | 每个负载均衡器 15,000 LCU | 每个负载均衡器每 AZ 45,000 LCU |
| 区域预留配额默认值 | **0** | **0** |
| 支持区域 | 所有区域 | 9 个区域（不含首尔） |

- **区域预留 LCU 配额默认是 0**，第一次预留前必须先在 Service Quotas 申请提高区域配额；跳过这一步会导致请求失败或长时间停在 `pending`。
- ALB 预留按区域分配并**平均分布到各 AZ**，先确认每个 AZ 的目标分布均匀。请求按先到先得处理，通常几分钟，最长几小时。前一个请求变为 `provisioned` 或 `failed` 后才能更新；**增加次数不限，减少每天最多两次**。
- 预留或已开通的容量**在取消或终止之前持续计费**。要用 `PeakLCUs` 而不是计费指标 `ConsumedLCUs` 来算容量，同时关注 `ReservedLCUs`（每分钟预留量）与 `CapacityUtilization`。状态有 `pending`、`provisioned`、`failed`、`rebalancing`。
- NLB 预留仅限 9 个区域：美国东部（弗吉尼亚、俄亥俄）、俄勒冈、香港、新加坡、悉尼、东京、法兰克福、爱尔兰、斯德哥尔摩。**首尔暂不支持。**

```bash
# ALB 的 LCU 预留（100 LCU 示例）
aws elbv2 modify-capacity-reservation \
  --load-balancer-arn arn:aws:elasticloadbalancing:ap-northeast-2:123456789012:loadbalancer/app/api/50dc6c495c0c9188 \
  --minimum-load-balancer-capacity CapacityUnits=100
```

### 6.4 按症状排障

| 症状 | 原因与处理 |
|---|---|
| 空闲后的第一个请求间歇性 502 | 后端 keep-alive 短于 ALB idle timeout（60 秒）而先关闭。把 Tomcat `keep-alive-timeout` 调到 75 秒等更大值，并检查 `max-keep-alive-requests`。HTTP/2 PING 不会重置计时器 |
| 发布或缩容期间出现 5xx | 目标在 300 秒 draining 窗口内关闭连接。对齐 graceful shutdown、readiness 与 deregistration delay |
| NLB 约 5 分钟空闲后断连 | TCP idle timeout 350 秒。使用 TCP keepalive 或调整 `tcp.idle_timeout.seconds`（60–6,000 秒）；超过 350 秒还要提高 Nitro V6 的 ENI `TcpEstablishedTimeout` |
| NLB 目标只看到私有 IP | `ip` + TCP/TLS 默认关闭保留。同 VPC 或对等连接则设 `preserve_client_ip.enabled=true`；经 TGW 或 GWLB 则用 PROXY Protocol v2 |
| 开启 PROXY Protocol v2 后健康检查 400 | 健康检查也带请求头。确认目标解析器支持 v2，或拆分健康检查端口 |
| NLB mTLS 只拒绝部分客户端 | 查看访问日志 `tls_verify_status`。出现 `CertificateFilterNoMatch` 时检查过滤器（OR 逻辑）与 EKU `clientAuth`；不匹配任何过滤器即拒绝 |
| 已吊销的证书在 ALB mTLS 上仍可用 | CRL 是快照，只改 S3 不生效 → 重新调用 `add-trust-store-revocations`。Private CA 生成 CRL 最长 30 分钟，DER 需转 PEM |
| 加了 JWT 校验后全部被拒绝 | 仅支持 RS256，JWKS 不超过 150KB 与 10 个键，仅 HTTPS 监听器。`exp`、`iss` 必填，检查声明格式（单值、数组、空格分隔） |
| 启用 Target Optimizer 后出现 503 | agent 未在控制端口响应。把健康检查端口设为 `TARGET_CONTROL_DATA_ADDRESS` 的端口，并确认算法是 round robin |
| ALB 只有某个 AZ 报 503 | 关闭 cross-zone 后该 AZ 为空。让所有目标组使用同一组 AZ |
| NLB 端口分配错误 | 查看 `PortAllocationErrors`。增加目标或辅助 IPv4（`secondary_ips.auto_assigned.per_subnet` 0–7，不能减少） |
| LCU 预留失败或一直 `pending` | 区域预留 LCU 配额默认 0。先在 Service Quotas 提额，再均匀分布目标后重试 |
| NLB 预留申请被拒 | 不在 9 个支持区域内（含首尔），或低于每 AZ 2,750 LCU |
| 异常目标流量不减 | anomaly mitigation 仅在 `weighted_random` 下生效，API 默认 `off`，且需要至少 3 个健康目标 |
| 账单高于预期 | NLB cross-zone 跨 AZ 传输、mTLS（活跃连接 1,500/LCU）、Target Optimizer 额外 LCU、规则超过 10 条 |

### 6.5 12 项检查清单

1. 是否按 L7 还是 L4、是否需要固定 IP 或 PrivateLink 选好了 ALB、NLB、GWLB？目标类型创建后不能更改，是否已考虑到。
2. 应用 keep-alive 是否**大于 ALB idle timeout**（默认 60 秒）？是否设置了 Tomcat `keep-alive-timeout` 与 `max-keep-alive-requests`，并在流式设计中考虑了 HTTP/2 PING 不重置计时器。
3. 是否把客户端 keepalive（默认 3,600 秒）与 zonal shift 应对放在一起考虑？需要快速切换时是否调低了它。
4. draining 与 graceful shutdown 超时是否对齐？是否知道 `deregistration_delay.connection_termination.enabled` 只存在于 NLB。
5. 健康检查默认值（间隔 30 秒、超时 5 秒、正常 5 次、异常 2 次）是否按服务特性调整？监控是否反映了全部 unhealthy 时的 fail-open。
6. 是否按请求特性选择路由算法？least outstanding 会把 HTTP/2 转 HTTP/1.1 的请求分多个计数，且不能用 slow start。
7. 想用 ATW anomaly mitigation，是否在 `weighted_random` 上，并确认至少 3 个健康目标。
8. Target Optimizer 是否只用于并发上限低的负载，且只在**新建目标组**时开启？这类目标组只能用 round robin，LCU 也更高。
9. 是否确认了 NLB 源 IP 保留的默认值（`ip` + TCP/TLS 为关闭）？在 TGW、GWLB、PrivateLink、IPv6 转 IPv4 等无法保留的场景是否改用 PROXY Protocol v2，且目标能处理健康检查里的请求头。
10. 是否知道 NLB cross-zone 默认关闭、开启时的跨 AZ 传输费用，以及关闭时必须为每个 AZ 准备同等容量。是否知道 NLB idle timeout 350 秒（超过时要调 ENI `TcpEstablishedTimeout`）和 UDP 固定 120 秒。
11. 是否确定了用 ALB verify 还是 NLB verify 做 mTLS，并设计了 CRL 快照刷新流水线（或短生命周期证书）？是否核对了每负载均衡器 2 个 verify 监听器、20 个信任存储、负序列号无法吊销。
12. 需要 LCU 预留时，是否先提高了区域配额（默认 0），并用 `PeakLCUs`（NLB 用 `Max(ProcessedBytes)`）估算容量？是否知道 NLB 预留在首尔不可用、每 AZ 至少 2,750 LCU。

### 6.6 结语

负载均衡设计最终都落到**是否了解默认值**。ALB 是 idle 60 秒、draining 300 秒、健康检查间隔 30 秒；NLB 是 TCP idle 350 秒、cross-zone 关闭、`ip` TCP/TLS 的源 IP 保留关闭。2025–2026 年新增的 Target Optimizer、JWT 校验、Transforms，以及 NLB 的 mTLS、QUIC、加权目标组，让“哪些事在前端做完”有了更多选择，但每个选择都带着不能并用的组合与额外费用。

先分清楚断开连接的是 ALB 还是后端，502、504、RST 的排查就会快很多；再确认 NLB 目标能否看到客户端 IP、cross-zone 是否开启、预留 LCU 在哪个区域可用，故障与账单也会一起稳定下来。延伸阅读：[Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)、[AWS VPC 网络设计](/zh/posts/aws-vpc-nat-gateway-privatelink-networking-design/)、[ECS Fargate 实战设计](/zh/posts/aws-ecs-fargate-architecture-deployment-scaling-design/)、[AWS WAF 与 Shield 实战设计](/zh/posts/aws-waf-shield-bot-control-rate-limiting-design/)、[Route 53 实战设计](/zh/posts/aws-route53-dns-routing-health-checks-resolver-design/)、[API Gateway 实战设计](/zh/posts/aws-api-gateway-http-rest-authorizer-throttling-design/) 以及 [SSE 与 WebSocket 的取舍](/zh/posts/sse-vs-websocket-realtime-design/)。
