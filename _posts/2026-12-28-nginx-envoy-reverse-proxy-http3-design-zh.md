---
layout: post
title: "Nginx与Envoy反向代理实战设计：keepalive默认值变更、502断连、HTTP/3 0-RTT与XFF信任边界"
summary: "以nginx 1.30.9和Envoy 1.40.2为基准，梳理1.29.7的keepalive默认值变更与502 idle-close竞态、HTTP/3与0-RTT 425设计、XFF信任边界，以及Spring Boot 4.2的forwarded头配置。"
image: /img/og/nginx-envoy-reverse-proxy-http3-design-zh.png
image_alt: "Nginx与Envoy反向代理实战设计：keepalive默认值变更、502断连、HTTP/3 0-RTT与XFF信任边界"
category: 开发
lang: zh
ref: nginx-envoy-reverse-proxy-http3-design
permalink: /zh/posts/nginx-envoy-reverse-proxy-http3-design/
---

<dl class="facts">
  <div><dt>nginx stable</dt><dd>1.30.9</dd></div>
  <div><dt>Envoy</dt><dd>1.40.2</dd></div>
  <div><dt>keepalive 默认</dt><dd class="long">32 local</dd></div>
  <div><dt>ssl_early_data</dt><dd class="long">默认 off</dd></div>
</dl>

反向代理是最经常“在这里”出故障的一层。应用代码看起来没问题，可502一天出现好几次；日志里的客户端 IP 全是负载均衡器的地址；开了 HTTP/3，浏览器却悄悄退回 HTTP/2；把 X-Forwarded-For（XFF）照单全收，结果限流被绕过。这些情况反复发生。

2026年，这一层的默认值变化很大。nginx **1.29.7**（2026-03-24）默认开启上游 keepalive，把 `proxy_http_version` 的默认值提到 1.1；其上的 1.29.8（OpenSSL 4.0 兼容、`max_headers`）和 **1.30.0 stable**（2026-04-14）成了2026年的新基准。Envoy 也在 1.38.0（2026-04-23）加入了 `detect_degraded_hosts` 和 `upstream_rq_active_overflow`，并让 CPU 监控支持 cgroup v2；10月又针对 eMudhra 中间 CA 被攻陷发布了 distroless 补丁版本。把旧博客里“如何开启上游 keepalive”的片段原样贴进去，现在反而可能造成意料之外的行为（连接跨 location 共享）。

基准版本是 **nginx 1.30.9** stable（2026-12-09）/ **1.31.11** mainline（2026-12-09）、**Envoy 1.40.2**（2026-10-27），示例应用基于 **Spring Boot 4.2.1** 的 Tomcat 11 与 Spring Framework 7.1。第1章梳理2026年的发布年表与安全补丁，第2章讲 keepalive 默认值变更与502 idle-close 竞态，第3章讲 HTTP/3（QUIC）与0-RTT、425 Too Early，第4章讲 XFF 信任边界与 Spring Boot 4.2 的 forwarded 头配置，第5章做 nginx 与 Envoy 的运维比较，第6章给出按症状的排查方法与12项检查清单。

相关文章：[Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)、[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)、[熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)、[Kubernetes Gateway API 设计](/zh/posts/kubernetes-gateway-api-design/)、[SSE 与 WebSocket 实时架构设计](/zh/posts/sse-vs-websocket-realtime-design/)、[Web 安全头（CORS、CSP、CSRF）设计](/zh/posts/web-security-cors-csp-csrf-headers-design/)、[TLS、mTLS 与 cert-manager 生产设计](/zh/posts/tls-mtls-cert-manager-production-design/)、[HTTP 缓存与 CDN 设计](/zh/posts/http-caching-cdn-design/)、[负载测试（k6、Gatling）设计](/zh/posts/load-testing-k6-gatling-design/)。

## 1. 反向代理实战全景与2026年基准版本

### 1.1 代理真正会出问题的五个位置

反向代理的问题大多可以归结为“在哪一段、谁先关闭了连接”。请求经过下面的路径，每一段都有各自的默认超时和请求头规则。

```mermaid
flowchart TD
  A["客户端<br/>浏览器 · 移动应用"] --> B["边缘 LB<br/>L4 · L7"]
  B --> C["nginx<br/>TLS 终止 · HTTP/3 · realip<br/>upstream keepalive 池"]
  C --> D["Envoy<br/>重试 · 熔断器<br/>异常点检测"]
  D --> E["Spring Boot<br/>Tomcat · forwarded 头"]
  E --> F["PostgreSQL"]
```

| 链路 | 典型症状 | 常见原因 |
|---|---|---|
| 客户端 ↔ nginx | 499、间歇性断连 | 客户端或 LB 超时短于代理，`keepalive_timeout` 不一致 |
| nginx ↔ 上游 | 502、504 | idle-close 竞态、上游池或超时配置错误、TIME_WAIT 端口耗尽 |
| Envoy ↔ 上游 | 503（过载）、零星 503 | 熔断器阈值超限、异常主机未被摘除 |
| HTTP/3 链路 | 始终只用 HTTP/2 | UDP 443 被挡、缺 `Alt-Svc`、`reuseport` 重复 |
| IP 信任边界 | 日志和限流全是代理 IP | 未配置 realip 或 forwarded 头，或信任了全部网段 |

### 1.2 nginx 1.29.6 ～ 1.31.11 的发布与安全补丁

nginx 在2026年从 mainline 1.29.x 走到 stable 1.30.x，再回到 mainline 1.31.x。改变默认值的变更和安全修复每隔一两个月就集中出现，所以先看年表比较稳妥。

| 版本 | 日期 | 主要变更 |
|---|---|---|
| 1.29.4 | 2025-12-09 | 支持向上游发起 HTTP/2（`proxy_http_version 2`）、ECH（`ssl_ech_file`） |
| 1.29.6 | 2026-03-10 | 会话粘性 `sticky` 指令，`server` 的 `route`、`drain` 参数 |
| 1.29.7 | 2026-03-24 | **keepalive 默认开启（`keepalive 32 local`）**，`proxy_http_version` 默认 **1.1**，`Connection` 代理头默认不再发送。新增 `local` 参数与 `multipath` |
| 1.29.8 | 2026-04-07 | `max_headers` 指令、OpenSSL 4.0 兼容、103 Early Hints 修复 |
| 1.30.0 | 2026-04-14 | 1.30.x stable 开始（合并 1.29.x 功能） |
| 1.30.6 | 2026-10-14 | `alias`、字符串表达式、HTTP/3、TLS 会话票据等安全修复 |
| 1.30.7 | 2026-11-18 | `try_files`+`alias`（CVE-2026-125283）、HTTP/2 与 HTTP/3（worker_connections）、resolver、stream SNI 等大量修复 |
| 1.30.8 | 2026-11-23 | 修复 `ssl_early_data` 导致 CPU 耗尽（CVE-2026-132779） |
| 1.30.9 | 2026-12-09 | **当前 stable**。修复下面6项 |
| 1.31.11 | 2026-12-09 | **当前 mainline**。与 1.30.9 相同的6项修复 |

1.30.9 与 1.31.11（2026-12-09）关闭的6项直接涉及 HTTP/3 和 TLS 1.3 keepalive。

| CVE | 内容 | 涉及功能 |
|---|---|---|
| CVE-2026-137663 | 丢弃请求体时创建子请求可能触发 use-after-free | `subrequest` |
| CVE-2026-141128 | TLS 1.3 连接带着未完成的写操作切换到 keepalive 状态时发生段错误 | TLS 1.3 keepalive |
| CVE-2026-141132 | 使用 `underscores_in_headers` 并代理到 FastCGI、SCGI、uwsgi 时缓冲区溢出 | `underscores_in_headers` |
| CVE-2026-141133 | 基于变量的 `root`/`alias` 含有空字符时通过 `$document_root` 泄露内存 | `root` · `alias` |
| CVE-2026-141135 | HTTP/3 配合 OCSP stapling 或 `ssl_ocsp` 时的 use-after-free | HTTP/3 |
| CVE-2026-141138 | `ngx_http_mp4_module` 缓冲区溢出 | mp4 |

再加上 1.30.8（2026-11-23）修复的 **CVE-2026-132779**（使用 `ssl_early_data` 时客户端可造成过高 CPU 占用），只要服务开了 0-RTT 或 HTTP/3，升级到 1.30.9 以上几乎是必须的。

### 1.3 Envoy 1.37 ～ 1.40.2 的发布

Envoy 大约每月发布一个次版本，并对前三个次版本一起打补丁。2026年对反向代理运维者有意义的变更如下。

| 版本 | 日期 | 主要变更 |
|---|---|---|
| 1.38.0 | 2026-04-23 | **`detect_degraded_hosts`**（被动降级检测，`x-envoy-degraded`）、拆分 **`upstream_rq_active_overflow`** 计数器、CPU 监控支持 **cgroup v2**（自动检测）、EDS 批量更新时合并负载均衡器重建 |
| 1.40.2 | 2026-10-27 | `distroless` 镜像的 `ca-certificates` 升级到补丁版（`20250419+deb13u1`），不再信任被攻陷的 eMudhra 中间 CA |
| 1.39.6 / 1.38.9 / 1.37.11 | 2026-10-26 ～ 10-27 | 将同一 eMudhra 修复回移到各次版本（1.39.6 为 Debian 13 `20250419+deb13u1`，1.38.9 为 Debian 12 `20250419~deb12u2`） |

1.40.1、1.39.5、1.38.8、1.37.10 只修复了 Ubuntu 基础镜像的 CA 包，distroless 镜像仍带着旧的证书包。Issue #48723 指出了这一点，一天之内 1.40.2、1.39.6、1.38.9、1.37.11 就发布了。如果使用 `distroless` 并把 `trusted_ca` 指向镜像自带证书包（`/etc/ssl/certs/ca-certificates.crt`）——远程 JWKS、OIDC、`BackendTLSPolicy` 等场景——就必须使用这些版本或更高版本。

## 2. 上游 keepalive 默认值变更与502 idle-close竞态

### 2.1 1.29.7 改动的三个默认值

1.29.7 之前，nginx 以 HTTP/1.0 访问上游，要用 keepalive 必须手写三行。从 1.29.7 起这三行成了默认值。

| 项目 | 1.29.6 及以前 | 1.29.7 及以后 |
|---|---|---|
| `upstream` keepalive | 关闭（没有指令就不缓存） | 默认为 **`keepalive 32 local`** |
| `proxy_http_version` | `1.0` | **`1.1`** |
| `Connection` 代理头 | 发送 `close` | **不发送** |
| location 间共享 | 写了 `keepalive N` 就共享 | 不写指令时按 location 分开（`local`），写 `keepalive N` 则共享 |

```nginx
# 1.29.6 及以前常用的配置（在 1.30.x 上前两行是重复的）
upstream app {
    server 10.0.2.11:8080;
    keepalive 32;
}

server {
    location / {
        proxy_pass http://app;
        proxy_http_version 1.1;          # 1.29.7 起的默认值
        proxy_set_header Connection "";  # 1.29.7 起的默认行为
    }
}
```

自己写 `keepalive` 的那一刻，就整体替换了默认值（`32 local`）。如果想禁止跨 location 共享，一定要一并写上 `local`。

| `upstream` 配置 | 每个 worker 的空闲连接上限 | 跨 location 共享 |
|---|---|---|
| 无指令（默认） | 32 | 不共享（`local`） |
| `keepalive 64;` | 64 | **共享** |
| `keepalive 64 local;` | 64 | 不共享 |
| `keepalive 0;` | 无 | — |

还有一点：`keepalive N` 里的 N 是**每个 worker 进程的空闲连接上限**，不是并发连接限制。8个 worker 理论上可保留256条空闲连接。要结合上游应用的连接上限一起来定（Tomcat `maxConnections` 默认8192，PostgreSQL `max_connections` 等）。

### 2.2 502 出现的瞬间：idle-close 竞态

最常见的502原因是“关闭空闲连接的一方与复用该连接的一方之间的竞态”。当 nginx 上游池的空闲超时（`upstream` 内的 `keepalive_timeout`，默认 **60秒**）等于或大于应用服务器的空闲 keep-alive 超时时，应用刚发完 FIN 的那一刻，nginx 正好取出这条连接写入新请求。

```mermaid
sequenceDiagram
  participant C as 客户端
  participant N as nginx
  participant A as Tomcat
  C->>N: GET /orders
  N->>A: 转发请求
  A-->>N: 200 OK 响应
  N-->>C: 200 OK 响应
  Note over N,A: 两个超时可能在同一下时刻到期
  A->>N: 发送 FIN
  N->>A: 在同一连接上写入新请求
  A-->>N: RST 或无响应头
  N-->>C: 502 Bad Gateway
```

此时 nginx 错误日志里留下的是这句话。

```text
upstream prematurely closed connection while reading response header from upstream
```

核心规则只有一条：**让代理先关闭。** 空闲连接在没有请求时关闭不会产生任何错误，但在请求刚搭上去的瞬间被关闭就会变成502。

| 位置 | 指令或属性 | 默认值 | 说明 |
|---|---|---|---|
| nginx 上游池 | `keepalive_timeout`（`upstream` 内） | **60s** | 关闭空闲池连接的时间 |
| nginx 上游池 | `keepalive_requests` | 1000 | 一条连接最多处理的请求数（1.19.10 起为 1000） |
| nginx 上游池 | `keepalive_time` | 1h | 连接最大寿命 |
| nginx 客户端侧 | `keepalive_timeout`（`http`、`server`） | 75s | 名字相同但属于另一层 |
| Tomcat 连接器 | `keepAliveTimeout` | 未指定时取 `connectionTimeout` | Spring Boot `server.tomcat.connection-timeout` 默认 60 秒 |
| Tomcat 连接器 | `connectionTimeout` | Spring Boot 60秒（server.xml 为 20 秒） | 等待建立连接和读取请求行，不是等待响应 |

如果保持 Spring Boot 默认值（60秒），正好与 nginx 默认值60秒相同，竞态窗口最宽。要么把应用侧空闲超时提高到65～75秒（`server.tomcat.keep-alive-timeout: 70s`），要么把 nginx `upstream` 的 `keepalive_timeout` 降到30秒，制造出差距。余量至少留5～10秒。

另外，频繁创建短连接会让 Linux 把已关闭的套接字在 **TIME_WAIT 60秒**（`TCP_TIMEWAIT_LEN`）内保留。开启 keepalive 后连接数减少，这个问题也会缓解，但流量突增或连接池过小时仍会出现临时端口耗尽（`Cannot assign requested address`）。用 `ss -tan state time-wait '( dport = :8080 )' | wc -l` 查看数量，并用 `net.ipv4.ip_local_port_range`（默认32768～60999）和 `ip_local_reserved_ports` 避开上游端口。

### 2.3 nginx 重试配置：proxy_next_upstream

竞态仍然存在时，避免调用方看到502的安全网就是重试。nginx 默认在 `error timeout` 时切换到下一台上游服务器。`error` 包含“读取响应头时连接断开”的情况，所以 idle-close 竞态用默认值就已经在重试范围内。

| 指令 | 默认值 | 行为 |
|---|---|---|
| `proxy_next_upstream` | `error timeout` | 连接、发送、读取响应头失败或超时时切到下一台。`invalid_header`、`denied` 不写进指令也算失败 |
| `non_idempotent` | 无（1.9.13 起） | POST、LOCK、PATCH 在已发往服务器后不再重试 |
| `proxy_next_upstream_tries` | 0（不限） | 尝试次数上限（含第一次） |
| `proxy_next_upstream_timeout` | 0（不限） | 重试可用的总时长 |

把 `tries` 和 `timeout` 留在默认（不限）时，一旦所有服务器都变慢，就会出现按 `proxy_read_timeout` 乘以服务器台数去等待的最坏延迟。实战中两者都要写明。

```nginx
upstream app {
    server 10.0.2.11:8080;
    server 10.0.2.12:8080;

    keepalive 64 local;
    keepalive_timeout 30s;    # 短于应用空闲超时（70秒）
}

location /api/ {
    proxy_pass http://app;

    proxy_connect_timeout 2s;
    proxy_send_timeout    10s;
    proxy_read_timeout    30s;

    proxy_next_upstream error timeout http_502 http_503;
    proxy_next_upstream_tries 2;
    proxy_next_upstream_timeout 10s;
}
```

`non_idempotent` 保持关闭是默认做法，只有服务器具备幂等键或去重能力时才开启。已经发出的 POST 在另一台服务器上被处理两次，后果比502更糟。这一判断标准与[熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)中的重试规则相同。

### 2.4 Envoy 的应对：重试、熔断器、降级主机

Envoy 把重试放在路由策略里，把过载保护放在集群设置里。对应 nginx `max_fails` 的被动异常主机摘除，**只有显式写入 `outlier_detection` 才会开启**。哪怕只写一个空块（`outlier_detection: {}`），也会按默认值工作。

| 功能 | 字段 | 默认值 | 说明 |
|---|---|---|---|
| 熔断器 | `circuit_breakers.thresholds` | 1024 连接、1024 等待、1024 请求、3 重试 | 超限时立即返回503并带 `x-envoy-overloaded: true` |
| 异常点检测 | `outlier_detection` | 没有该块则不生效 | `consecutive_5xx` 5、`interval` 10s、`base_ejection_time` 30s、`max_ejection_percent` 10%、`max_ejection_time` 300s |
| 降级主机 | `detect_degraded_hosts`（1.38） | `false` | 上游返回 `x-envoy-degraded` 时只降低 LB 权重，不摘除 |
| 过载计数 | `upstream_rq_active_overflow`（1.38） | — | 因超过 `max_requests` 被拒绝的请求，此前混在 `upstream_rq_pending_overflow` 中 |

HTTP/2 上游一条连接承载多个流，`max_connections`（1024）几乎起不到并发上限的作用。要限制并发请求，需要按目标并发调低 `max_requests`，从 1.38 起这部分拒绝单独计入 `upstream_rq_active_overflow`。把 `envoy.reloadable_features.skip_pending_overflow_count_on_active_rq` 设为 `false`，可同时累加到 `upstream_rq_pending_overflow` 以兼容旧看板。

```yaml
clusters:
  - name: app
    type: STRICT_DNS
    connect_timeout: 1s
    circuit_breakers:
      thresholds:
        - priority: DEFAULT
          max_connections: 512
          max_pending_requests: 512
          max_requests: 2048     # HTTP/2 多路复用时这个值才是并发上限
          max_retries: 8
    outlier_detection:
      consecutive_5xx: 5
      interval: 10s
      base_ejection_time: 30s
      max_ejection_percent: 30
      detect_degraded_hosts: true
    typed_extension_protocol_options:
      envoy.extensions.upstreams.http.v3.HttpProtocolOptions:
        "@type": type.googleapis.com/envoy.extensions.upstreams.http.v3.HttpProtocolOptions
        explicit_http_config:
          http_protocol_options: {}
    # 路由侧重试策略
    # retry_policy:
    #   retry_on: reset
    #   num_retries: 1
    #   per_try_timeout: 10s
```

路由的 `retry_policy` 默认是 `5xx`，要明确包含连接断开（`reset`）就写 `retry_on: reset`。`retry_on` 一次只能选一个值，多个条件用逗号串起来，如 `5xx,reset,connect-failure`。`per_try_timeout` 是单次尝试的上限而不是总上限，要和路由的 `timeout`（总时长）一起设计。Envoy 的重试与熔断器数值必须在超时预算之内，这一原则与[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)相同。

### 2.5 上游应用侧的确认

代理默认值变了，并不意味着应用侧没事可做。Tomcat 单独有 `keepAliveTimeout`，不指定时使用 `connectionTimeout`。Spring Boot 的 `server.tomcat.connection-timeout` 默认60秒，所以把 `server.tomcat.keep-alive-timeout` 提到70秒，消除与 nginx（30秒）的大小关系倒置，会更稳妥。

```yaml
server:
  tomcat:
    keep-alive-timeout: 70s
    max-connections: 8192
    threads:
      max: 200
```

Tomcat 的 `maxKeepAliveRequests`（默认100）是一条连接可处理请求数的上限。如果它小于 nginx 侧的 `keepalive_requests`（默认1000），Tomcat 会先关连接，竞态就又回来了，所以两边要拉齐或把 Tomcat 调大。graceful 停机时，这些空闲连接如何在[Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)中的 drain 预算内结束，也需要一并检查。

## 3. HTTP/3（QUIC）与0-RTT 设计

### 3.1 最小配置与 reuseport 规则

HTTP/3 跑在 UDP 443 的 QUIC 上。nginx 里把 TCP 监听（`ssl`）和 UDP 监听（`quic`）并排放在同一个 `server` 块中。

```nginx
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    listen 443 quic reuseport;      # 每个 addr:port 只能写一次
    listen [::]:443 quic reuseport;
    http2 on;

    server_name api.example.com;

    ssl_certificate     /etc/nginx/tls/fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;   # H3 运行在 TLS 1.3 之上

    add_header Alt-Svc 'h3=":443"; ma=86400' always;

    location / {
        proxy_pass http://app;
    }
}
```

最容易踩的坑是 `reuseport`。`listen ... reuseport` 在**整个 nginx 配置中对同一个 addr:port 组合只允许出现一次**。有多个虚拟主机时，只在一个块里保留 `reuseport`，其余写 `listen 443 quic;`。全部写上会在配置检查时报 `duplicate listen options for 0.0.0.0:443`。

`Alt-Svc` 一定要带 `always`。没有它，404、502 这类错误响应就不会带该头，浏览器看到之后可能不再尝试 HTTP/3。`ma=86400` 表示公告一天；回滚时改成 `ma=0`。

要使用 0-RTT（TLS 1.3 early data），构建所用的 OpenSSL 至少要是 3.5.1。QUIC 0-RTT 在 OpenSSL 3.5 系列上受支持，较旧的 OpenSSL 或 LibreSSL 构建无法使用 early data。先用 `nginx -V` 确认二进制是用哪个 SSL 库编译的。

### 3.2 quic_retry、quic_gso 与防火墙

QUIC 提供了几种在握手完成前验证源地址的手段。

| 指令 | 默认值 | 为什么用 | 注意 |
|---|---|---|---|
| `quic_retry` | off | 对新连接用 Retry 包验证源地址，缓解基于伪造的放大攻击 | 多一次握手往返 |
| `quic_gso` | off | 在 Linux 4.18+ 上用 UDP 分段卸载降低 CPU | 确认内核与网卡支持 |
| `quic_host_key` | 每次重启或 reload 随机 | 让 Retry 令牌与 stateless reset 密钥跨 reload 保持稳定 | 文件权限 |
| `ssl_early_data` | off | 允许 0-RTT | 重放风险，见 3.3 节 |

只在服务器上开端口还不行。**必须在防火墙和安全组中放行 UDP 443**，公网 UDP 端口很容易被用于扫描和放大，所以至少要做基本的限速。

```nft
table inet edge {
  set quic_src {
    type ipv4_addr
    flags dynamic, timeout
    timeout 10m
  }

  chain input {
    type filter hook input priority filter; policy accept;

    ct state established,related accept

    # QUIC 禁止 IP 分片（RFC 9000 第14节）。丢弃分片包。
    udp dport 443 ip frag-off & 0x3fff != 0 drop

    # 每个源 IP 每秒最多记住 20 个包，超过全局上限的丢弃。
    udp dport 443 limit rate over 400/second burst 800 packets drop
    udp dport 443 add @quic_src { ip saddr limit rate 20/second burst 40 packets } accept

    udp dport 443 drop
  }
}
```

还要确认 TLS 终止点前面的 L4 负载均衡器支持 UDP。很多 L4 设备只收 TCP 443，UDP 需要单独的监听器和健康检查。

### 3.3 0-RTT 重放风险与 425 Too Early

0-RTT early data 在握手完成前就发送请求，从而降低延迟，但攻击者可以复制同样的数据再重放一次。RFC 8470 定义了 HTTP 层处理这种风险的方法。代理会给在 early data 中到达的请求加上 `Early-Data: 1` 再转发；服务器若无法安全处理就返回 **425 Too Early**。浏览器收到 425 后会在不带 0-RTT 的新连接上自动重试。

nginx 中 0-RTT 默认 `ssl_early_data off`。开启时，下面这样**只放行幂等方法**，并把是否为 early data 通过 `Early-Data` 头传给应用。

```nginx
map $request_method $early_unsafe {
    default 1;
    GET     0;
    HEAD    0;
    OPTIONS 0;
}

map "$ssl_early_data:$early_unsafe" $reject_early {
    "1:1"   1;
    default 0;
}

server {
    listen 443 ssl;
    listen 443 quic reuseport;
    http2 on;
    ssl_early_data on;

    location / {
        if ($reject_early) {
            return 425;
        }
        # 非 early data 时 $ssl_early_data 为空，该头会被省略
        proxy_set_header Early-Data $ssl_early_data;
        proxy_pass http://app;
    }
}
```

```java
@Component
class EarlyDataGuard extends OncePerRequestFilter {
    private static final Set<String> SAFE = Set.of("GET", "HEAD", "OPTIONS");

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        if ("1".equals(req.getHeader("Early-Data")) && !SAFE.contains(req.getMethod())) {
            res.setStatus(HttpStatus.TOO_EARLY.value()); // 425
            return;
        }
        chain.doFilter(req, res);
    }
}
```

OpenSSL 自带的重放防护与会话恢复冲突，因此 nginx 把它关掉了。真要启用可以用 `ssl_conf_command Options AntiReplay;`，但通常像上面这样在应用层拦截更可预测。支付、下单这类绝不能重放的路径，干脆在该 `location` 里 `ssl_early_data off;` 或返回 425 更安全。认证、CSRF、幂等键的基础可继续阅读[Web 安全头（CORS、CSP、CSRF）设计](/zh/posts/web-security-cors-csp-csrf-headers-design/)与[Webhook 实战设计](/zh/posts/webhook-design/)。

### 3.4 Alt-Svc 上线顺序

HTTP/3 不是“打开就马上用”的协议，而是浏览器先用 TCP 发第一个请求，看到 `Alt-Svc` 后从后续请求才转到 QUIC。因此上线顺序很重要。

```mermaid
flowchart TD
  S["当前运行<br/>HTTP/1.1 · HTTP/2"] --> T["整理 TCP 监听<br/>listen 443 ssl · http2 on"]
  T --> U["放行 UDP 443<br/>防火墙 · 安全组"]
  U --> Q["添加 QUIC 监听<br/>listen 443 quic reuseport<br/>quic_retry on"]
  Q --> H["下发 Alt-Svc<br/>ma=86400"]
  H --> M{"客户端是否<br/>使用 HTTP/3?"}
  M -->|"是"| OK["用日志 $http3 确认 h3"]
  M -->|"否"| F["检查 UDP 拦截 · TLS 中间设备"]
  OK --> R["0-RTT 单独一步<br/>ssl_early_data on"]
```

用日志确认：在 `log_format` 里加上 `$http3`（是 h3 时为 `h3`，否则为空），在 `curl --http3 -sI https://api.example.com/` 的响应里查看 `alt-svc` 和 `HTTP/3 200`。再用 `ss -ulnp 'sport = :443'` 确认 UDP 监听按 worker 数量都起来了。刚加上 `reuseport` 之后，为避免旧 UDP 套接字残留，用 restart 而不是 reload 来生效并确认更可靠。

### 3.5 HTTP/3 相关安全补丁

HTTP/3 的攻击面仍在被积极治理。仅2026年就有：1.31.6 中 OpenSSL 3.5.0 及以下的 HTTP/3 堆溢出（CVE-2026-90439）；1.31.7 中未知帧的一部分被当作请求体，可能绕过 `client_max_body_size` 或向代理请求注入数据（CVE-2026-95101）；1.31.2 中构造的 QUIC 会话触发 use-after-free（CVE-2026-42530）；1.31.0 中连接迁移导致地址伪造（CVE-2026-40460）；以及 1.30.9 中 OCSP stapling 的 use-after-free（CVE-2026-141135）。如果开启了 HTTP/3，请保持在 1.30.9 或 1.31.11 以上，并在每个版本发布时查看 nginx changelog。

## 4. X-Forwarded-For 与客户端 IP 信任边界

### 4.1 头部链路与伪造

经过多层代理时，XFF 头里的地址以逗号相连。标准含义是左边为“最先声明的客户端”，右边为“最近的代理”。问题在于客户端可以自行伪造这个头。左边的值可能没人验证过，所以必须**从右向左遍历，跳过信任的代理，取第一个非信任地址**作为客户端。

```mermaid
flowchart TD
  C["客户端<br/>可伪造 XFF"] --> E["边缘 LB<br/>删除客户端 XFF<br/>只记录自己观测的值"]
  E --> N["nginx<br/>set_real_ip_from 边缘 CIDR<br/>real_ip_recursive on"]
  N --> V["Envoy<br/>xff_trusted_cidrs 或<br/>xff_num_trusted_hops"]
  V --> A["Spring Boot 4.2<br/>forwarded.strategy<br/>web-server<br/>收窄 internal-proxies"]
  A --> L["审计日志 · 限流<br/>基于 $remote_addr"]
```

### 4.2 nginx 的 realip 模块

在 nginx 中改写 `$remote_addr` 的是 `ngx_http_realip_module`。该模块不在默认构建里，要看 `nginx -V` 的 configure 参数是否包含 `--with-http_realip_module`（大多数发行版包都包含）。

| 指令 | 默认值 | 含义 |
|---|---|---|
| `set_real_ip_from` | 无 | 只有来自这些地址或 CIDR 的请求才信任该头。支持主机名（1.13.1）与 `unix:` |
| `real_ip_header` | `X-Real-IP` | 取客户端地址的头。可为 `X-Forwarded-For`、`proxy_protocol` 或任意头名 |
| `real_ip_recursive` | `off` | `on` 时跳过信任条目寻找最后一个非信任地址；`off` 时取头里最后一个地址 |

```nginx
# 只列出信任的前置代理。绝不要写 0.0.0.0/0。
set_real_ip_from 10.0.0.0/8;
set_real_ip_from 172.16.0.0/12;
real_ip_header X-Forwarded-For;
real_ip_recursive on;

log_format edge '$realip_remote_addr > $remote_addr "$request" $status';
access_log /var/log/nginx/edge.log edge;
```

`$realip_remote_addr` 是 realip 改写之前的真实 TCP 对端地址。日志里两者并列保留，就能区分“谁发来了这个头”和“我们当成谁”。如果 L4 负载均衡器用 PROXY protocol v2 传递源地址，就使用 `listen 443 ssl proxy_protocol;` 与 `real_ip_header proxy_protocol;`，并把 LB 地址写进 `set_real_ip_from`。

最危险的组合是把信任列表写成 `0.0.0.0/0` 再加上 `real_ip_recursive on`。所有地址都被信任时，nginx 会一路回溯，最终把客户端自己写在最左边的值当成客户端。`allow`/`deny`、限流、审计日志就全部按攻击者挑选的 IP 运行了。

### 4.3 Envoy 的原始 IP 检测

Envoy 通过 HTTP Connection Manager（HCM）的选项决定客户端地址，默认值偏保守：`use_remote_address` 默认 `false`（假定下游是代理），`xff_num_trusted_hops` 默认 `0`。

| 选项 | 默认值 | 用途 | 注意 |
|---|---|---|---|
| `use_remote_address` | `false` | 边缘代理设为 `true`，把下游 TCP 地址视为客户端 | 内部代理保持 `false` |
| `xff_num_trusted_hops` | `0` | 信任右侧前几跳代理写入的 XFF | CDN 地址变化大时不够用 |
| `original_ip_detection_extensions` 中的 `xff_trusted_cidrs` | — | 按 CIDR 判断信任代理：下游落在信任 CIDR 内则从右取第一个非信任地址 | 与 `use_remote_address`、`xff_num_trusted_hops` **不能同时使用** |

```yaml
http_connection_manager:
  stat_prefix: edge
  # 方案 A：信任下游地址，只信任前置 LB 的一跳
  use_remote_address: true
  xff_num_trusted_hops: 1

  # 方案 B：按 CIDR 信任 CDN 与 LB（与方案 A 的两个字段互斥）
  # original_ip_detection_extensions:
  #   - name: envoy.http.original_ip_detection.xff
  #     typed_config:
  #       "@type": type.googleapis.com/envoy.extensions.http.original_ip_detection.xff.v3.XffConfig
  #       xff_trusted_cidrs:
  #         cidrs:
  #           - address_prefix: 10.0.0.0
  #             prefix_len: 8
```

从 1.33.0 起，Envoy 查找原始 IP 时不再自动跳过私有网段。“不信任的私有 IP”也会原样作为客户端返回，所以想跳过私有网段就必须自己写进 `xff_trusted_cidrs`。同一版本起，不设置 `internal_address_config` 时任何地址都不算内部地址。如果策略依赖内外网判定（`x-envoy-internal`、外部请求头清理），需要一并复查。

### 4.4 Spring Boot 4.2 与 Tomcat RemoteIpValve

应用侧在2026年也改了配置名。Spring Boot 4.2.0（2026-11-20）把 forwarded 头相关属性收拢到 `server.request.header.forwarded` 之下。

| 属性 | 取值 | 含义 |
|---|---|---|
| `server.request.header.forwarded.strategy` | `web-server`（原 `native`）、`framework`、`none` | 由谁处理这些头。`server.forward-headers-strategy` 在4.2中已弃用（计划4.4移除），**两者同时存在会启动失败** |
| `server.request.header.forwarded.naming` | 默认 `X-Forwarded-*`，`rfc-7239` 为 `Forwarded` | 从 Framework 7.1 起，MVC 与 WebFlux 过滤器也必须二选一 |
| `server.request.header.forwarded.use-prefix` | 默认 `false` | 忽略 `X-Forwarded-Prefix`，要使用则设为 `true` |
| `server.tomcat.remoteip.internal-proxies` | Tomcat 默认覆盖私有、回环、链路本地、CGNAT、ULA 全部 | 信任其头的代理地址。收窄到实际代理 CIDR |

```yaml
server:
  request:
    header:
      forwarded:
        strategy: web-server
        naming: x-forwarded      # 默认值。rfc-7239 不被 Tomcat 支持
        use-prefix: false
  tomcat:
    remoteip:
      internal-proxies: "10.0.2.0/24,10.0.3.0/24"
```

`web-server` 会启用 Tomcat 的 `RemoteIpValve`。只有 `request.getRemoteAddr()` 匹配 `internal-proxies` 时，这个 valve 才读取 XFF。Tomcat 11 的默认值为 `10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`169.254.0.0/16`、`100.64.0.0/10`、`127.0.0.0/8`、`::1/128`、`fe80::/10`、`fc00::/7`，信任整个私有空间。同一 VPC 的其他服务或节点 IP 直接访问应用，也会被当成通过 valve 信任的请求，所以要收窄到只剩代理网段。

Tomcat 既不支持 `rfc-7239`，也不支持 `use-prefix`。因此把 `strategy: web-server` 与 `naming: rfc-7239`（或 `use-prefix: true`）写在一起，Spring Boot 会在启动时失败。确实需要这种组合时，就退回 `framework` 策略（`ForwardedHeaderFilter`）。但 `framework` 没有信任代理列表，**会无条件信任这些头**。这样做的前提是：应用端口只允许代理访问，并且边缘层要删掉客户端带来的 `Forwarded` 与 `X-Forwarded-*` 后再写入自己的值。

总之，信任边界不是一处而是三处（边缘 LB、nginx 或 Envoy、应用），都要收紧。基本做法是：入口删除头，每一层只信任紧邻的上一跳，应用只保留代理 CIDR。

## 5. Nginx 与 Envoy：选型与运维比较

### 5.1 架构差异

nginx 由 master 进程管理 worker，每个 worker 用事件循环分担连接。单个配置文件就是事实来源，通过 `nginx -s reload` 拉起新 worker 生效。Envoy 是接收 xDS API 的数据平面，静态 YAML 与 xDS（EDS、CDS、RDS）都能接收。过滤器组装成 L4/L7 管道，可观测性（统计、分布式追踪）、过载管理（overload manager）和异常点检测都在核心里。

| 视角 | nginx 1.30 | Envoy 1.40 |
|---|---|---|
| 配置模型 | 文件、`reload` | 文件或 xDS、动态更新 |
| 健康检查 | 商用 `health_check`（开源版没有），免费版用被动 `max_fails` | 主动健康检查＋被动 `outlier_detection` |
| 重试 | `proxy_next_upstream`（按服务器） | 路由 `retry_policy`（条件、次数、单次超时、预算） |
| 熔断器 | 无。连接与请求上限靠 `limit_conn`、`limit_req` | 内置集群级 `circuit_breakers.thresholds` |
| 过载 | `limit_req`、`limit_conn` | overload manager（CPU、内存监控触发 503 或降级） |
| 可观测性 | 访问日志、`stub_status`、Prometheus exporter | 内置统计、分布式追踪、指标过滤器 |
| 协议 | HTTP/1.1、2、3（QUIC）、gRPC、上游 HTTP/2 | HTTP/1.1、2、3、gRPC、上游 H2/H3 |
| 配置校验 | `nginx -t` | xDS 校验＋`--mode validate` |
| K8s 集成 | Ingress NGINX、NGINX Gateway Fabric | Envoy Gateway、Istio、控制平面生态 |

### 5.2 如何选择

“一台静态代理做 TLS 终止、静态文件和简单路由”时，nginx 的配置负担更小。“多租户路由、端点频繁变化（EDS）、要在代理层标准化熔断器、异常点检测和追踪”时，Envoy 与 xDS 系更合适。两者并用（边缘 nginx 加内部 Envoy，或通过 Gateway API 选择实现）也很常见。

```mermaid
flowchart TD
  A["代理需求"] --> B{"端点是否<br/>经常变化?"}
  B -->|"是 · 需要 xDS"| E["Envoy 系<br/>Envoy Gateway · Istio"]
  B -->|"否"| C{"是否需要在代理内<br/>内置熔断器与<br/>异常点检测?"}
  C -->|"是"| E
  C -->|"否"| D{"优先 TLS 终止 · 静态文件<br/>与简单配置?"}
  D -->|"是"| N["nginx 1.30<br/>Ingress NGINX · NGF"]
  D -->|"否"| E
```

### 5.3 配置生效：reload 与 xDS

nginx reload 会拉起读取新配置的 worker，旧 worker 在连接结束后退出。配置写错时，只要旧 worker 还活着服务就能维持，但如果不设 `worker_shutdown_timeout`，长连接（SSE、WebSocket、大文件上传）会攥着旧 worker 并占用内存。[SSE 与 WebSocket 实时架构设计](/zh/posts/sse-vs-websocket-realtime-design/)中讨论的流式路径尤其长寿。

Envoy 通过 xDS 热更新端点与集群。EDS 批量更新时反复重建负载均衡器的开销，在 1.38.0 中通过合并重建（coalesced rebuild）得到了缓解。在 Envoy 的 `overload_manager` 中配置 `cpu_utilization`（CONTAINER 模式）或 `cgroup_memory` 监控并挂上 `stop_accepting_requests`，CPU 打满时就能用 503 快速施加背压。1.38.0 的 cgroup v2 支持是自动检测的，v1 与 v2 主机混用也能跑，这在实战中意义不小。

### 5.4 与 Kubernetes Gateway API 的衔接

在 Kubernetes 上使用代理，从 Ingress 转向 Gateway API 已成定势。HTTPRoute 的 `timeouts`、`retry`、`backendRefs` 等策略，由 nginx 实现（NGINX Gateway Fabric）与 Envoy 系实现（Envoy Gateway）各自解释，同一份 YAML 行为也不一定相同。Gateway API 的资源关系与实现选择已在[Kubernetes Gateway API 设计](/zh/posts/kubernetes-gateway-api-design/)中讨论，这里只列代理侧需要确认的点：实现的默认重试是否包含 `reset`、异常点检测是否默认关闭、HTTP/3 是否通过 Gateway 监听器的 `protocol` 配置开启。

## 6. 运维检查清单与故障排查

### 6.1 按症状处理

| 症状 | 原因 | 处理 |
|---|---|---|
| 502，日志出现 `upstream prematurely closed connection ...` | idle-close 竞态 | 把 nginx `upstream` 的 `keepalive_timeout` 降到 30 秒等，应用空闲超时提到 65～75 秒。保留 `error timeout` 重试 |
| 504，日志出现 `upstream timed out ... while reading response header` | 超过 `proxy_read_timeout`（60秒） | 只对该 location 调大，并保持短于应用与客户端超时 |
| 502，日志出现 `no live upstreams` | 所有服务器都达到 `max_fails` | 调整 `fail_timeout`、引入健康检查、限制重试次数 |
| 499 | 客户端先断开 | 对齐客户端、LB 与代理的超时 |
| `worker_connections are not enough` | 文件描述符不足 | 提高 `worker_rlimit_nofile` 与 `worker_connections` |
| HTTP/3 未生效 | UDP 443 被挡、缺 `Alt-Svc`、`reuseport` 重复 | `ss -ulnp`、`curl --http3 -sI`、`nginx -t` |
| `duplicate listen options for 0.0.0.0:443` | 多个块都写了 `reuseport` | 只保留一个块，其余写 `listen 443 quic;` |
| 反复出现 425 | 0-RTT 中拒绝非幂等请求 | 这是正常行为，重试会在非 0-RTT 连接上发出 |
| 日志与限流全是代理 IP | 未配 realip 或 forwarded，`set_real_ip_from` 不匹配 | 对比 `$realip_remote_addr` 与 `$remote_addr`，检查 `internal-proxies` |
| `ssl_early_data` 导致 CPU 飙升 | CVE-2026-132779 | 升级到 1.30.8 或 1.31.10 以上 |
| Envoy 503＋`x-envoy-overloaded: true` | 超过熔断器阈值 | 检查 `max_requests`（H2）与 `max_connections`，观察 `upstream_rq_active_overflow` |
| Envoy 503（UF/UH） | 上游连接失败或健康检查失败 | 配置异常点检测与 `detect_degraded_hosts`，检查上游状态 |

### 6.2 诊断命令

| 目的 | 命令 |
|---|---|
| TIME_WAIT 数量 | `ss -tan state time-wait \| wc -l` |
| 按上游统计 TIME_WAIT | `ss -tan state time-wait '( dport = :8080 )' \| wc -l` |
| UDP 监听检查 | `ss -ulnp 'sport = :443'` |
| nginx 构建选项 | `nginx -V`（`--with-http_realip_module`、`--with-http_v3_module`、OpenSSL 版本） |
| 输出并校验全部配置 | `nginx -T` / `nginx -t` |
| 查看 Alt-Svc 响应 | `curl -sI https://api.example.com/ \| grep -i alt-svc` |
| 检查 HTTP/3 协商 | `curl --http3 -sI https://api.example.com/` |
| Envoy 集群统计 | `curl -s localhost:9901/stats \| grep 'cluster.app.'` |
| Envoy 过载计数 | 在 `counters` 中查看 `upstream_rq_active_overflow` 与 `upstream_rq_pending_overflow` |

### 6.3 实战检查清单 12 项

1. 把 nginx 升到 **1.30.9**（stable）或更高。使用 HTTP/3、0-RTT 时 1.31.11 也可以。
2. Envoy 用 **1.40.2** 或更高；用 distroless 的话，在 1.40.2、1.39.6、1.38.9、1.37.11 中选与自己发布线对应的补丁。
3. 理解 `upstream` `keepalive` 的默认值（32 local），自己写时把 `local` 与数量一起写。
4. 让代理上游 `keepalive_timeout`（30秒）短于应用空闲 keep-alive（65～75秒）。
5. 明确写出 `proxy_next_upstream_tries` 与 `proxy_next_upstream_timeout`，只在服务端具备幂等性时才开启 `non_idempotent`。
6. 显式开启 Envoy `outlier_detection`，HTTP/2 上游用 `max_requests` 限制并发。
7. HTTP/3 按一整套上线：放行 UDP 443、防火墙限速、`reuseport` 只写一次、`Alt-Svc ... always`。
8. `ssl_early_data` 保持默认 `off`；开启时与应用一起设计 `Early-Data` 头与 425 响应。
9. `set_real_ip_from` 只列实际前置代理 CIDR，禁止 `0.0.0.0/0`。
10. Spring Boot 4.2 用 `server.request.header.forwarded.strategy: web-server` 并收窄 `server.tomcat.remoteip.internal-proxies`。
11. 记住 `framework` 策略是无条件信任，在边缘删除并重写 `Forwarded` 与 `X-Forwarded-*`。
12. 日志同时记录 `$realip_remote_addr` 与 `$remote_addr`，把 502、425、过载指标放进看板。

## 总结

2026年运维反向代理的要点，是跟进已经变化的默认值，并设计好连接关闭的先后顺序。从 nginx 1.29.7 起上游 keepalive 是默认值，`proxy_http_version` 也是 1.1。生产环境在这个默认值之上要**让代理先关闭**（keepalive_timeout 30秒 < 应用 65～75秒），用 `tries` 与 `timeout` 约束重试，Envoy 则显式配置 `outlier_detection` 与 `circuit_breakers`。HTTP/3 按 UDP 443、`reuseport` 一次、`Alt-Svc always` 的顺序推进，0-RTT 只放行幂等请求并用 425 拦下其余。最后在边缘、代理、应用三处收紧 XFF 信任边界，让日志和限流看到真正的客户端。以 **nginx 1.30.9**、**Envoy 1.40.2**、**Spring Boot 4.2.1** 为基准，这六章的默认值就能全部对上。
