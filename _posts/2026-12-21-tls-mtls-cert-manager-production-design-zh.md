---
layout: post
title: "TLS 1.3、mTLS 与 cert-manager 实战设计：45 天有效期、ARI 更新、Spring Boot 热加载与 CoreDNS"
summary: "证书有效期正缩短到 100 天与 47 天。本文整理 ACME 配置文件与 ARI 续期、cert-manager 1.22 运维与安全补丁、TLS 1.3 与 mTLS 根 CA 轮换、Spring Boot 热加载，以及 CoreDNS 与 ECH 的排查要点。"
image: /img/og/tls-mtls-cert-manager-production-design-zh.png
image_alt: "TLS 1.3、mTLS 与 cert-manager 实战设计：45 天有效期、ARI 更新、Spring Boot 热加载与 CoreDNS"
category: 开发
lang: zh
ref: tls-mtls-cert-manager-production-design
permalink: /zh/posts/tls-mtls-cert-manager-production-design/
---

<dl class="facts">
  <div><dt>tlsserver</dt><dd>45<small>天</small></dd></div>
  <div><dt>shortlived</dt><dd>160<small>h</small></dd></div>
  <div><dt>cert-manager</dt><dd>v1.22.0</dd></div>
  <div><dt>CoreDNS</dt><dd>ndots:5</dd></div>
</dl>

TLS 证书运维正经历多年来最大的变化。CA/Browser Forum 的 Baseline Requirements 正在分阶段缩短公信证书的最长有效期，Let's Encrypt 则把默认配置文件从 90 天缩短到 64 天（2027-02-10），再缩短到 45 天（2028-02-16）。`tlsserver` 配置文件已经签发 45 天证书，`shortlived` 配置文件签发 160 小时（约 6.8 天）证书。“到期前 30 天用 cron 续期”的脚本已经不再正确；给 45 天证书配 60 天周期，下次续期时证书早已过期。

有效期变短，意味着证书经过的每一个环节都要跟着改变：ACME 客户端的续期时机、在 Kubernetes 里负责签发与存储的 cert-manager 版本和补丁、保护服务间通信的 TLS 1.3 与 mTLS 的 CA 轮换、应用的无中断热加载，甚至取证书时要用的 DNS 查询。

本文以 2026 年 12 月的 **cert-manager v1.22.0**（2026-12-17）、**Let's Encrypt 配置文件文档**（2026-12-15 更新）、**Java 25 与 Spring Boot 4.2.1**（2026-12-18）为基准，分六个部分整理。

1. 证书有效期缩短 —— BR 时间表、Let's Encrypt 的 45 天与 6 天配置文件、运维影响
2. ACME 配置文件与 ARI 自动续期 —— RFC 9773、cert-manager 的续期时间计算、IP 与 short-lived 证书设计
3. cert-manager v1.22、v1.21、v1.20 —— 升级检查、安全补丁、资源链与可观测性
4. TLS 1.3 与 mTLS —— NGINX 与 Envoy 配置、证书用途与身份、根 CA 四步无中断轮换
5. Spring Boot `SslBundles` —— `reload-on-update`、出站连接池陷阱、Principal 映射与授权
6. CoreDNS 与 ECH —— `ndots:5`、负缓存、TTL、Encrypted Client Hello 排查与清单

把 TLS 挂到 Kubernetes Gateway API 监听器上的方法见 [Kubernetes Gateway API 实战设计](/zh/posts/kubernetes-gateway-api-design/)；证书更换与重新部署期间不丢连接的优雅退出流程见 [Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)。把 mTLS 证书确认的身份与用户认证衔接起来，可结合 [OAuth 2.0 与 OIDC 实战设计](/zh/posts/oauth2-oidc-pkce-bff-design/) 一起阅读。

## 1. 证书有效期缩短 —— 从 200 天到 100 天与 47 天

### 1.1 CA/Browser Forum 时间表与 Let's Encrypt 路线

Baseline Requirements 已经把公信证书的最长有效期从 398 天降到 200 天（2026-03-15 起生效），之后还要再降两次。按 Let's Encrypt 配置文件文档，最长期限将于 **2027-03-15 起为 100 天**，**2029-03-15 起为 47 天**。域名验证复用（Authorization Reuse）期限也会从 200 天缩到 100 天（2027-03-15），再缩到 10 天（2029-03-15）。

Let's Encrypt 会把这一时间表略早地落到自己的默认配置文件上。根据 2025-12-02 与 2026-10-07 的公告，时间表如下。

| 时间 | BR 最长有效期 | Let's Encrypt 默认（`classic`） | 备注 |
|---|---|---|---|
| 现在（2026-12） | 200 天 | 90 天，验证复用 30 天 | 可选的 `tlsserver` 自 2026-05-13 起为 45 天 |
| 2027-02-10 | 200 天 | **64 天**，验证复用 10 天 | 最后一张 90 天证书于 2027-05-11 到期 |
| 2027-03-15 | **100 天** | 64 天 | BR 阶段生效 |
| 2028-02-16 | 100 天 | **45 天**，验证复用 7 小时 | 与 `tlsserver` 相同 |
| 2029-03-15 | **47 天** | 45 天 | BR 阶段生效 |

- `shortlived` 配置文件（160 小时）于 2026-01-15 正式可用，属可选。Let's Encrypt 表示目前没有把它设为默认的计划。
- 续期不是费用问题而是限流问题。Let's Encrypt 2026-02-24 的公告明确说明 **现有证书的续期豁免 New Orders 限流**；只有新增域名的签发才计入 New Orders per Account（每 3 小时 300 次）。有效期减半并不会让正常的续期撞上限流。
- 90 天时代的“到期前 30 天续期”或 60、80、83 天固定周期已经不安全。Let's Encrypt 建议在 **有效期约 2/3 时续期**，或者使用 ARI。

### 1.2 Let's Encrypt 配置文件对比

依据 2026-12-15 更新的配置文件文档与 ACME 目录（`meta.profiles`）。当前生产目录公布 `classic`、`tlsserver`、`shortlived` 三种。

| 属性 | `classic`（默认） | `tlsserver` | `shortlived` |
|---|---|---|---|
| 有效期 | 90 天（2027-02-10 起 64 天，2028-02-16 起 45 天） | **45 天** | **160 小时（约 6.8 天）** |
| Pending Authorization 有效期 | 7 天 | 1 小时 | 1 小时 |
| Authorization 复用 | 30 天（2027 年 10 天，2028 年 7 小时） | 7 小时 | 7 小时 |
| Order 有效期 | 7 天 | 8 小时 | 8 小时 |
| Common Name | 有 | 无 | 无 |
| Key Encipherment KU | 仅 RSA | 无 | 无 |
| Subject Key ID | 有 | 无 | 无 |
| 吊销信息 | CRL | CRL | CRL（Short-Lived 按 BR 无需吊销信息，目前仍包含 URL） |
| 最大名称数 | 100 | 25 | 25 |
| 标识符 | DNS | DNS | DNS、**IP** |

可以这样理解。

1. **`tlsserver` 是“更小、更自动化”的服务器证书**。去掉 CN、Key Encipherment 和 SKI 让证书更小，也提前跟上行业走向 47 天上限的方向。为了免去 CAA 复查把复用缩短到 7 小时，因此前提是自动化能在一小时内完成验证。
2. **只有完全信任自动化时才选 `shortlived`**。7 小时复用、8 小时 Order、160 小时有效期，意味着一天要续好几次，监控一坏几天内就会过期。换来的是不必依赖吊销列表，证书也最小。
3. `tlsclient` 配置文件已于 2026-07-08 停用。如果之前用 Let's Encrypt 申请公信客户端证书，需要换其他 CA 或私有 CA。Kubernetes 内部 mTLS 由 cert-manager 的 CA Issuer、Vault 或 SPIFFE 签发，而不是公信 CA（第 4 章）。

### 1.3 对运维的影响

有效期变成 45 天后，“更新证书”变成了“持续轮换证书”。需要马上检查以下几点。

- **去掉写死的续期间隔**：在 cron、包装脚本和 runbook 里搜索 83、80、60 这类数字，改成 ARI 或有效期的 2/3。客户端不支持 ARI 时，要像 `renewBeforePercentage` 那样按 **实际签发有效期** 计算（2.2 节）。
- **自动化重载与重启**：续期成功只是一半。nginx、Envoy、Spring Boot 必须真正加载到新证书（第 4、5 章）。
- **告警**：离 `status.notAfter` 的剩余时间不足有效期的 1/3，或过了续期时间仍不是 `Ready` 时告警。人工巡检跟不上 6 天证书。
- **重新审视吊销机制**：Let's Encrypt 于 2025-05-07 从证书中移除 OCSP URL，并于 2025-08-06 关闭 OCSP 响应器。期待用 `ssl_stapling` 做 OCSP、或申请 OCSP Must-Staple 的配置都会失败。剩下的是 CRL 和短有效期。nginx **只在重新读取配置时加载** `ssl_crl` 文件，所以 CRL 与信任包的更新也要纳入重载流程。

## 2. ACME 配置文件与 ARI 自动续期、IP 与 Short-lived 证书

### 2.1 选择配置文件与 ARI 续期流程

ACME 客户端读取目录对象的 `meta.profiles`，确认服务器提供的配置文件后，在 Order 中带上 `profile`（IETF `draft-aaron-acme-profiles`）。撰写时 Let's Encrypt 目录公布 `classic`、`tlsserver`、`shortlived`，并同时提供 `renewalInfo` 端点。

各客户端的指定方式不同。

- **cert-manager（v1.18.0 及以上）**：在 `Issuer`/`ClusterIssuer` 的 `spec.acme.profile` 写配置文件名称（例如 `profile: tlsserver`）。服务器不支持配置文件或不认识该名称时，`CertificateRequest` 会报错。不写则使用服务器默认（`classic`）。
- **certbot**：`--preferred-profile tlsserver` 或 `--preferred-profile shortlived`。
- 不指定配置文件就跟随服务器默认，所以现在的 `classic` 配置必须靠 ARI 或按有效期计算的续期来跟上 2027-02-10（64 天）和 2028-02-16（45 天）的变化。

ARI（ACME Renewal Information）即 RFC 9773（2025-06，Proposed Standard），是 CA 返回“建议何时续期”窗口（`suggestedWindow`）的扩展。它让 CA 在大量吊销或密钥轮换时提前续期以分散流量，也让客户端不必写死有效期。

```mermaid
sequenceDiagram
  participant C as ACME client
  participant S as ACME server
  participant D as Deployment
  C->>S: newOrder (profile tlsserver)
  S-->>C: authorization + challenge
  C->>S: challenge response (http-01 or dns-01)
  S-->>C: authorization valid
  C->>S: finalize order (CSR)
  S-->>C: certificate (45 days)
  C->>S: GET renewalInfo/AKI.serial
  S-->>C: suggestedWindow + Retry-After
  Note over C: pick uniform random time in window
  C->>S: newOrder with replaces old cert
  S-->>C: renewed certificate
  C->>D: write PEM files or Secret
  D->>D: hot reload or rolling restart
```

ARI 的细节对减少故障很重要。

- `renewalInfo` 标识符是证书 **Authority Key Identifier（AKI）的 base64url + `.` + Serial Number 的 DER 的 base64url**（去掉末尾 `=`）。
- 建议算法在响应的 `suggestedWindow.start`/`end` 之间 **均匀随机选一个时间** 去续期。已经过去就立即尝试，否则按 `Retry-After` 再查。
- 客户端应在签发后立刻查一次 ARI，在证书过期或被替换后不应再查。新证书请求里用 `replaces` 指明被替换的证书。
- `explanationURL` 指向说明页面，例如吊销原因。放进告警会很有用。
- CA 不支持 ARI 或没有响应时，回退到原来的 `renewBefore` 计算。

### 2.2 cert-manager 的续期时间计算与 ARI 支持

cert-manager 按证书的 **实际有效期** 计算续期时间。即使 `spec.duration` 写 90 天（2160h），只要 Let's Encrypt 签发 45 天证书，就按实际的 45 天计算。

- 默认在 **有效期的 2/3 处**（剩 1/3）续期；`renewBefore` 留空即在 1/3 前续期。
- `spec.renewBefore` 是绝对时长（最少 5 分钟，且必须短于 `spec.duration`），`spec.renewBeforePercentage` 是实际有效期的百分比（1–99）。CA 有效期变动的时期，使用 **`renewBeforePercentage: 33`** 这样的相对值更安全。写一个比有效期还长的 `renewBefore: 720h` 会陷入续期循环。
- v1.21 增加了 `spec.renewal.policy`（`RenewBefore` 或 `Disabled`）和 `spec.renewal.windows`（5 段 cron、`timezone`、`windowDuration`）。可以把续期限定在业务时间或维护窗口内；如果计算出的续期时间与到期之间没有有效窗口，会在 status 里报错，但仍会在 `desiredRenewalTime` 续期。
- v1.22 的 webhook 会把 `renewBeforePercentage` 与有效 `renewBefore` 对照，**有效 `renewBefore` 不足 5 分钟会拒绝**，`windowDuration <= 0` 也会拒绝。

ARI 支持仍是 alpha。

- 从 v1.21.0 起，RFC 9773 支持位于 `ACMEUseARI` 特性门（alpha，默认关闭）之后。v1.22.0 源码中仍是 `ACMEUseARI: {Default: false, PreRelease: Alpha}`。
- v1.22.0 为 ACME Issuer 增加 `renewalInformationSource` 字段，默认 `ARI`，按 Issuer 关闭用 `None`（门关闭时不查询 ARI）。
- `status.acme.ari` 记录 `suggestedWindow`、`explanationURL`、`lastChecked`、`nextCheck`、`lastError`、`certID`。`certID` 是 v1.22.0 新增，用来防止上一张证书的旧 ARI 窗口反复触发重签到撞上限流。
- 打开门后，ARI 窗口优先于 `renewBefore`/`renewBeforePercentage`，`renewal.windows` 再套在其上。v1.21.4 与 v1.22.0 还修复了更换 Issuer 后仍使用旧 Issuer ARI 信息的问题，以及被替换证书属于另一账户、服务器以 `unauthorized` 拒绝时去掉 `replaces` 重试的修正。
- ARI 仍是 alpha，生产建议不开门，先用 `renewBeforePercentage`，在预发环境验证。

### 2.3 IP 证书与 6 天（160 小时）证书设计

Let's Encrypt 自 2026-01-15 起正式提供短有效期证书与 **IP 地址证书**。规则与普通 DNS 证书不同。

- IP 地址证书 **必须使用 `shortlived` 配置文件（160 小时）**，支持 IPv4 与 IPv6。
- 验证 **只支持 `http-01` 或 `tls-alpn-01`**。IP 地址不能用 DNS-01，所以 80/443 端口必须能从外部到达该 IP，重定向、防火墙与 NAT 每次续期都要成立。
- Certbot 在 5.3.0 增加 `--ip-address`（standalone、manual），在 5.4.0 支持 webroot。nginx/apache 安装插件尚不支持 IP 证书，因此需要 **用 `--deploy-hook` 让服务器重新读取文件**。
- 对不足 10 天的证书，Certbot 的默认规则是 **剩余有效期一半时续期**。160 小时约在 80 小时处，一年续期 45 次以上。
- IP 字面量没有 SNI（RFC 6066）。客户端用 IP 访问时不发 SNI，服务器返回 **默认（default）证书**。安装多张 IP 证书时要确认哪张是默认证书。
- IP 变了证书也得变。动态 IP 或自动伸缩环境更适合 DNS 名称证书。

设计取舍如下。

- **有公网 DNS 名称时，`tlsserver`（45 天）是默认选择**，等于提前经历 2027 年的 64 天和 2028 年的 45 天。
- **`shortlived` 只在监控和重试很强时使用**。6 天证书的续期任务悄悄停掉，一周内就会出故障。先准备好续期失败告警、`notAfter` 面板和部署钩子成功校验。
- **IP 证书只用于无法使用 DNS 名称的公网端点**（解析器、强制门户、anycast VIP 等）。内部 IP 间通信用私有 CA 签发的短有效期证书灵活得多。

## 3. cert-manager v1.22、v1.21、v1.20 的运维与安全补丁

### 3.1 发布现状

截至 2026-12-17，最新为 `v1.22.0` 与 `v1.21.4`，1.20 线为 `v1.20.5`。GitHub 发布日期与要点如下。

| 版本 | 发布日期 | 要点 |
|---|---|---|
| `v1.22.0` | 2026-12-17 | ECDSA 默认曲线 P-384、ECDSA/Ed25519 不再请求 `key encipherment`、ML-DSA alpha、ARI `renewalInformationSource` 与 `certID`、校验更严格 |
| `v1.21.4` | 2026-12-17 | 从 v1.22 回滚时接受 P-384 密钥、ARI 修复、`net/http` CVE-2026-97054 |
| `v1.21.3` | 2026-10-23 | 移除对被攻破的 eMudhra CA 的信任 |
| `v1.21.0` | 2026-07-08 | ARI alpha（`ACMEUseARI`）、续期策略与窗口、Helm RBAC 与指标值变更 |
| `v1.20.5` | 2026-10-28 | 移除 eMudhra（Debian 13 基础镜像）、Go 1.26.10、5 个 HTTP/2 问题 |
| `v1.20.3` | 2026-06-25 | 修复 `GHSA-8rvj-mm4h-c258`（HIGH） |
| `v1.20.0` | 2026-03-10 | Gateway API `ListenerSet` alpha（`XListenerSets`）、Azure Private DNS、NetworkPolicy Helm 选项 |

### 3.2 升级到 v1.22.0 前要确认的事

v1.22.0 更可能因 **默认值与校验收紧** 而不是新功能破坏现有配置。发布说明的“Major Themes”就是检查清单。

- **ECDSA 默认曲线从 P-256 改为 P-384**（#9685）。受影响的是只写了 `spec.privateKey.algorithm: ECDSA`、没写 `size` 的 Certificate。已保存的 P-256 密钥即使没有 `size` 也会保持 `Ready`，**不会重新签发**，从下一次签发起才用 P-384。要保留 P-256 就显式写 `size: 256`。从 v1.22 回滚需要 **v1.21.4 及以上**，它接受 P-384 密钥。
- **ECDSA 与 Ed25519 证书不再请求 `key encipherment`**（#9599）。`spec.usages` 留空时只请求 `digital signature`。这符合 RFC 8813（非 RSA 密钥的 KU）与 RFC 8410（Ed25519），但会检查 CSR 密钥用途的外部 Issuer（使用 cert-manager 库 `CertificateTemplate()` 的 issuer-lib 系 Issuer 等，cert-manager/issuer-lib#572）在更新前会拒绝该请求，届时需要显式设置 `spec.usages`。Ingress 与 Gateway shim 创建的证书因为 shim 会填 `spec.usages` 而不受影响。已有证书在下次续期时应用新默认值。
- **校验更严格**：拒绝重复的 `dnsNames`/`ipAddresses`（#9322）；有效 `renewBefore` 不足 5 分钟（#9129）；`nameConstraints` 中无效 CIDR、`windowDuration <= 0`（#9184、#9109）；`acmeDNS` 与其他 DNS-01 provider 同时指定（#9623）；PEM 块标签错误即使内容有效也拒绝（#9156）；`spec.literalSubject` 按 RFC 4514 更严格解析（go-ldap 升级，#9127）。最后一项可能让 **已有证书续期失败**，升级前先检查用到 `literalSubject` 的 Certificate。
- **ML-DSA（抗量子）私钥 alpha**：位于 `MLDSAPrivateKeys` 门（默认关闭）之后，仅支持 SelfSigned 与 CA Issuer（#9469）。
- **ACME ARI**：`renewalInformationSource` 默认 `ARI`，可用 `None` 按 Issuer 关闭；新增 `status.acme.ari.certID`。`ACMEUseARI` 仍是 alpha、默认关闭。
- **按 DNS-01 solver 的 `nameservers` 字段**：可覆盖全局 `--dns01-recursive-nameservers`，接受普通 DNS（`<ip>:<port>`）与 DoH（`https://...`）（#8766），对分裂视图 DNS 很有用。
- **通配符 CNAME**：`cnameStrategy: Follow` 不再跟随由 `*.example.com` 这类通配符记录合成的 CNAME（#8639）。如果用通配符做委派，要在 `_acme-challenge.<domain>` 单独建 CNAME。
- **HTTP-01 solver 日志格式**：控制器使用 JSON 等非默认格式时会向 solver Pod 传 `--logging-format`，如果把 `--acme-http01-solver-image` 固定在 v1.22 之前的镜像上会 **crash-loop**（#9428）。
- 支持 finalize 响应缺少 `Location` 的 ACME 服务器（Pebble v2.9.0 及以上）（#9430、#9463）；实验性的外部 Vault Issuer Helm 选项 `externalIssuers.vault`（默认 false，未达生产就绪）；ServerSideApply 相关修正（#8793、#9268）；`kubectl get certificate -o wide` 增加 EXPIRATION 列（#9080）；新增 `certmanager_build_info` 指标（#9552）。

### 3.3 v1.21 与 v1.20 的功能及 Helm 变更

**v1.21.0** 有三项破坏性的 Helm 变更。

- 移除默认 `tokenrequest` Role/RoleBinding：用 `serviceAccountRef.name` 指向控制器 ServiceAccount 的配置，需要自建 Role 或改用专用 ServiceAccount。
- 移除 Helm 值 `prometheus.servicemonitor.targetPort`、`prometheus.servicemonitor.path`、`prometheus.podmonitor.path`，并把控制器指标端口名从 `tcp-prometheus-servicemonitor` 改为 `http-metrics`。schema 是 `additionalProperties: false`，残留键会让升级失败。
- 缩减 `cert-manager-edit` 聚合 ClusterRole 的 Challenge/Order 权限（3.4 节）。

v1.21.0 有已知缺陷，要用 **v1.21.1 及以上**：`spec.renewal.policy: Disabled` 时控制器 panic（#9031）、ACME DNS-01 solver Secret 晚于 Issuer 创建时卡在 `InvalidSolver`（#9036）、没有 cert-manager 标签的 Secret 事件刷屏日志（#8994）都在 v1.21.1 修复。

**v1.20.0** 的实用功能如下。

- Gateway API **`ListenerSet` alpha** 支持（`XListenerSets` 门，#8394），用于在 Gateway 的 TLS 监听器之外追加监听器。
- **Azure Private DNS**：`spec.acme.dns01.azureDNS.zoneType: AzurePrivateZone`（默认 `AzurePublicZone`，实验性，#8494）。
- 为所有容器启用 **NetworkPolicy** 的 Helm 选项（#8370）、`extraContainers` 任意边车（#8355）、`startupapicheck` 的 `imagePullSecrets`（#8186）。
- Gateway API 与 ACME 不再要求 `parentRefs`、`OtherNames` 升为 beta、PEM 解码大小上限（#7642）、HTTP-01 的 IPv6 Host 头修复（#8424）、因 DNS 响应顺序缓存导致控制器 panic 的修复（MODERATE，#8469）。

### 3.4 必须应用的安全补丁

| 补丁 | 影响版本 | 修复版本 | 内容 |
|---|---|---|---|
| [`GHSA-8rvj-mm4h-c258`](https://github.com/cert-manager/cert-manager/security/advisories/GHSA-8rvj-mm4h-c258)（HIGH） | v1.20.3、v1.21.0 之前 | **v1.20.3**、v1.19.6、v1.21.0 | `cert-manager-edit` 聚合 ClusterRole 允许创建 ACME `Challenge` 以及创建、patch、update `Order`。命名空间用户直接创建一个引用 `ClusterIssuer` 的 `Challenge`，就能让 cert-manager 按攻击者选择的 solver 配置读取 `ClusterIssuer` 命名空间的凭据，从而绕过 `dnsZones`、`dnsNames`、`matchLabels` 选择器；在 `acme-dns` 场景下 DNS 凭据可能泄露到攻击者端点。Challenge 的 `patch`/`update` 为了清理卡住的 finalizer 保留，若有工具直接创建 Challenge/Order 需显式授权。 |
| eMudhra CA 被攻破（CVE-2026-111943） | v1.20.5、v1.21.3 之前 | **v1.20.5**、**v1.21.3** | 信任了被攻破中间 CA 下的 **“emSign ECC Root CA - G3”**。v1.20.5、v1.21.3 换到 Debian 13 基础镜像，去掉 G3 与 “AAA Certificate Services”，Go 1.26.10 的 `crypto/x509` 拒绝经过被攻破中间 CA 的链。trust-manager **v0.26.0**（替换默认 CA 包；旧 chart 需把 `defaultPackageImage.tag` 设到 `20250419-deb13u1.0` 及以上）、approver-policy v0.29.0、istio-csr v0.19.1、csi-driver v0.16.1、csi-driver-spiffe v0.15.1、google-cas-issuer v0.14.0、openshift-routes v0.12.0、cmctl v2.6.2 一并发布。用了 `useDefaultCAs: true` 的 `Bundle` 要同时升级 trust-manager 与默认 CA 包。 |
| HTTP/2 与依赖 CVE | v1.20.4 及以下 | **v1.20.5** | `golang.org/x/net` v0.60.0（CVE-2026-78669、78659、78660、78663、97032，5 个 HTTP/2 问题）、`x/crypto` v0.57.0（CVE-2026-56855、78662）、`go-jose` v4.1.6（CVE-2026-116587）、OTel exporter 1.45.0 |
| `net/http` CVE-2026-97054 | v1.21.3 及以下 | **v1.21.4** | Go 标准库 `net/http`（GO-2026-6859）。以 Go 模块导入 cert-manager v1.21 的项目需要 Go 1.27。 |

### 3.5 cert-manager → Secret → 工作负载的链路

cert-manager 最终产出的是一个 `kubernetes.io/tls` Secret。谁以什么方式取用它，决定了无中断轮换的一半。

```mermaid
flowchart TD
  ISS["Issuer / ClusterIssuer<br/>ACME · CA · Vault"] --> CR["CertificateRequest"]
  CR --> ORD["Order"]
  ORD --> CH["Challenge<br/>HTTP-01 / DNS-01"]
  CH --> SOL["solver Pod 或 DNS 记录"]
  CR --> ARI["renewalInfo (RFC 9773)<br/>ACMEUseARI alpha"]
  CR --> SEC["Secret<br/>tls.crt · tls.key · ca.crt"]
  SEC --> SHIM["Ingress / Gateway / ListenerSet shim"]
  SEC --> SB["Spring Boot PEM 包<br/>reload-on-update"]
  SEC --> ENV["Envoy SDS 或 watched_directory"]
  SEC --> NGN["NGINX + 重载器"]
  CA["trust-manager Bundle"] --> TM["ConfigMap / Secret<br/>ca.crt"]
  TM --> SB
  TM --> ENV
```

- **Ingress、Gateway、ListenerSet shim** 从引用 TLS Secret 的资源创建 Certificate，ingress-nginx 等控制器监听 Secret 变化并重载。
- **以文件挂载的应用**（Spring Boot、Envoy、NGINX）在 Secret 更新后要自己重读文件，第 5 章讨论。
- **信任包（CA 证书）** 不走同一个 Secret，而由 trust-manager 的 `Bundle` 分发。`Bundle` 是集群作用域，来源是 trust-manager 命名空间的 Secret/ConfigMap、`inLine`、`useDefaultCAs`，目标是所有命名空间的 ConfigMap（默认）或显式启用的 Secret。

### 3.6 可观测性与告警

- v1.19 新增的 `certmanager_certificate_challenge_status` 可观察 Challenge 阶段（#7736）。
- v1.19 移除了 ACME 客户端指标上的 `path` 标签，换成 **`action`** 标签（#8109），涉及 `certmanager_http_acme_client_request_count` 与 `certmanager_http_acme_client_request_duration_seconds`。使用 `path` 的面板和告警会变空白，升级前先改成 `action`。没有动作值的请求记为 `unnamed_action`。
- v1.19 中 `CAInjectorMerging` 特性升为 beta 并默认开启（#8017），`ca-injector` 合并而非覆盖已有 `ca.crt`。
- v1.19.0 在升级后会出现不必要的重签，应使用 **v1.19.1 及以上**（#8158）。
- v1.22 的 `certmanager_build_info`（#9552）可一眼看出控制器、webhook、cainjector 的版本。

告警看三点：① `Certificate` 的 `Ready` 不是 `True` 的时长；② 过了 `status.renewalTime` 而 `status.notAfter` 没有变化；③ 离 `status.notAfter` 不足有效期的 1/3。开启 ARI 门后也看 `status.acme.ari.lastError`。

## 4. TLS 1.3、mTLS 与根 CA 无中断轮换手册

### 4.1 TLS 1.3 实操配置

TLS 1.3 把握手缩到 1-RTT，只用三种 AEAD 密码套件：`TLS_AES_128_GCM_SHA256`、`TLS_AES_256_GCM_SHA384`、`TLS_CHACHA20_POLY1305_SHA256`，另有面向受限环境的 `TLS_AES_128_CCM_SHA256`。密钥交换有 X25519、P-256、P-384 等；最新浏览器与 OpenSSL 3.5 及以上会提供混合抗量子密钥交换（X25519MLKEM768），同样只在 TLS 1.3 中协商。

要注意 **NGINX 的 `ssl_ciphers` 与 Envoy 的 `cipher_suites` 对 TLS 1.3 不生效**，两者都只管 TLS 1.2 及以下。

- **NGINX**：`ssl_protocols TLSv1.2 TLSv1.3;`（1.23.4 起默认包含 TLSv1.3）。要指定 TLS 1.3 套件，用传递 OpenSSL 命令的 `ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256;`。TLS 1.2 的 `ssl_ciphers` 只保留 ECDHE + AEAD。
- **会话恢复**：TLS 1.3 的恢复基于会话票据（PSK）。`ssl_session_tickets off` 关闭票据、也就关闭恢复（延迟略增，但省去票据密钥管理）。要保留就配 `ssl_session_ticket_key` 轮换密钥，并用 `ssl_session_cache shared:SSL:10m`。
- **0-RTT 早期数据**：`ssl_early_data on` 有重放风险。开启后要看 `$ssl_early_data`，对非幂等请求返回 `425 Too Early`。
- **用 CRL 与短有效期替代 OCSP stapling**：如 1.3 节所述，Let's Encrypt 证书没有 OCSP URL，`ssl_stapling` 只对其他 CA 的证书有意义。客户端证书吊销用 `ssl_crl`，而 nginx **只在读取配置时加载**该文件。
- **Envoy**：用 `tls_params.tls_minimum_protocol_version: TLSv1_3` 抬高下限。忘了 `alpn_protocols: ["h2", "http/1.1"]` 就协商不到 HTTP/2。证书用 SDS（`tls_certificate_sds_secret_configs`）交付可不中断握手地替换；用文件则给 `DataSource` 加 `watched_directory` 以感知变化。

### 4.2 引入 mTLS：证书用途、身份与授权

mTLS 在服务器证书之外，用 **客户端证书** 确认对端身份。动手前先定三件事。

1. **由谁签发**：Kubernetes 内部通信不用公信 CA，而用私有 CA。用 cert-manager 的 CA 类型 `ClusterIssuer`（`spec.ca.secretName` 指向含根/中间 CA `tls.crt`、`tls.key` 的 Secret）创建中间 CA，再给工作负载 `Certificate` 签名。用服务网格（Istio）时，控制平面自动签发并轮换工作负载证书（默认 TTL 24 小时，可用 `proxyMetadata.SECRET_TTL` 调整，最长 90 天）。SPIFFE/SPIRE 起同样作用。
2. **用途（Extended Key Usage、Key Usage）**：服务器证书用 `server auth`，客户端证书用 `client auth` 与 `digital signature`。从 cert-manager v1.22 起，ECDSA 与 Ed25519 即使 `spec.usages` 为空也不再带 `key encipherment`，符合 RFC 8813 与 RFC 8410。RSA 客户端证书只有在对方仍用 TLS 1.2 RSA 密钥交换时才需要 `key encipherment`。
3. **从哪里读身份**：CN 已是旧习。用 **SAN URI**（例如 `spiffe://prod.example.com/ns/payments/sa/ledger`）或 SAN DNS 名作为身份，应用除了验证证书链，还要检查 **允许的 SAN URI 与 EKU**。NGINX 有 `$ssl_client_s_dn`、`$ssl_client_verify`，Envoy 可用校验结果与 `match_typed_subject_alt_names` 固定 SAN。

**认证不等于授权**。mTLS 只告诉你“这条连接来自 payments/ledger”，它能做什么是另一套策略。用 Spring Security 的 `hasAuthority`、OPA 或 RBAC 做资源与方法级授权（5.4 节）。

分阶段推进，从“请求但不强制”开始。

- NGINX：用 `ssl_verify_client optional;` 加 `ssl_client_certificate` 请求并校验客户端证书，在应用或 location 里拒绝 `$ssl_client_verify != SUCCESS`，之后再升到 `ssl_verify_client on;`。
- Istio：`PeerAuthentication` 保持 `PERMISSIVE`（默认），按工作负载或命名空间升到 `STRICT`（`portLevelMtls` 可给特定端口例外）。出站默认有 Auto mTLS，要显式指定就用 `DestinationRule` 的 `trafficPolicy.tls.mode: ISTIO_MUTUAL`。
- 升到 `STRICT` 后，非 mesh 客户端或没有证书的定时任务会立即被切断。先让指标与日志里的非 mTLS 请求归零，再升级。

### 4.3 NGINX 与 Envoy 配置示例

**NGINX** —— TLS 1.3、mTLS（过渡期 `optional`）与上游 TLS 校验合在一起的例子。

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name api.example.com;

    ssl_certificate     /etc/tls/server/tls.crt;
    ssl_certificate_key /etc/tls/server/tls.key;

    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-RSA-CHACHA20-POLY1305;
    ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256;
    ssl_prefer_server_ciphers off;
    ssl_session_tickets off;
    ssl_session_cache shared:SSL:10m;

    # 过渡期：请求客户端证书但缺失也放行。之后切到 on
    ssl_client_certificate /etc/tls/clients/ca-bundle.crt;
    ssl_verify_client optional;
    ssl_verify_depth 3;
    ssl_crl /etc/tls/clients/ca.crl;

    location /internal/ {
        if ($ssl_client_verify != SUCCESS) { return 401; }
        proxy_pass https://ledger:8443;
        proxy_ssl_verify on;
        proxy_ssl_trusted_certificate /etc/tls/upstream/ca.crt;
        proxy_ssl_name ledger.internal;
        proxy_ssl_server_name on;
    }
}
```

nginx **不会自己重读 `ssl_certificate`、`ssl_crl`、`ssl_client_certificate` 文件**。如果把 cert-manager 的 Secret 以卷挂载，文件变化后必须执行 `nginx -s reload`。ingress-nginx 等控制器会监听 Secret 并重载；自己起的 nginx 需要重载器（如 stakater/reloader 这类代理或边车）或自己的监听脚本。

**Envoy** —— 下游（Downstream）用 TLS 1.3 且强制客户端证书，上游（Upstream）通过 SDS 获取工作负载证书。

```yaml
static_resources:
  listeners:
  - name: ingress
    filter_chains:
    - transport_socket:
        name: envoy.transport_sockets.tls
        typed_config:
          "@type": type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.DownstreamTlsContext
          require_client_certificate: true
          common_tls_context:
            tls_params:
              tls_minimum_protocol_version: TLSv1_3
              tls_maximum_protocol_version: TLSv1_3
            alpn_protocols: ["h2", "http/1.1"]
            tls_certificate_sds_secret_configs:
            - name: server-cert
              sds_config:
                resource_api_version: V3
                api_config_source:
                  api_type: GRPC
                  transport_api_version: V3
                  grpc_services:
                  - envoy_grpc:
                      cluster_name: sds_server
            validation_context:
              trusted_ca:
                filename: /etc/tls/clients/ca.crt
                watched_directory:
                  path: /etc/tls/clients
              match_typed_subject_alt_names:
              - san_type: URI
                matcher:
                  exact: "spiffe://prod.example.com/ns/payments/sa/ledger"
  clusters:
  - name: ledger
    transport_socket:
      name: envoy.transport_sockets.tls
      typed_config:
        "@type": type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.UpstreamTlsContext
        common_tls_context:
          tls_params:
            tls_minimum_protocol_version: TLSv1_3
          alpn_protocols: ["h2"]
          tls_certificate_sds_secret_configs:
          - name: client-cert
            sds_config:
              path: /etc/envoy/sds.yaml
          validation_context:
            trusted_ca:
              filename: /etc/tls/upstream/ca.crt
            watched_directory:
              path: /etc/tls/upstream
```

用 SDS（Secret Discovery Service）交付时，证书变化后 Envoy 不中断握手即可收到新密钥。用文件时 **没有 `watched_directory` 就会一直用旧证书直到重载配置**。`validation_context` 与 `validation_context_sds_secret_config` 不能同时设置，要合并需用 `combined_validation_context`（动态值覆盖单值字段，重复字段追加，布尔字段取 OR）。

### 4.4 根 CA 四步无中断轮换

内部 PKI 通常有三层：**工作负载（leaf）证书**（小时到天，Istio 24 小时，公信证书 45 天）、**中间 CA**（数月到数年）、**根 CA**（数年到十年）。leaf 与中间 CA 的轮换，只要服务器在链里带上中间 CA 就基本透明，因为客户端只需信任根。难的是 **根 CA**：根在每个客户端的信任库里，所以只能“先让所有人信任新根”，之后才能“移除旧根”。

```mermaid
flowchart TD
  S1["1. 部署双信任包<br/>旧根 + 新根"] --> G1{"每个信任库都有<br/>新根了吗?"}
  G1 -- "否" --> S1
  G1 -- "是" --> S2["2. 切换到新根签发的中间 CA<br/>开始签发新 leaf"]
  S2 --> G2{"旧根证书链<br/>已经归零?"}
  G2 -- "否：等待 leaf 最长有效期" --> S2
  G2 -- "是" --> S3["3. 部署去掉旧根的信任包"]
  S3 --> G3{"握手错误为 0，<br/>宽限期已过?"}
  G3 -- "否" --> S3
  G3 -- "是" --> S4["4. 销毁旧根密钥<br/>删除回滚包"]
```

1. **部署双信任包**：把新根证书与旧根一起放进所有信任库。在 trust-manager `Bundle` 的 `sources` 同时放旧、新根的 Secret，通过 `target` 同步到所有命名空间的 ConfigMap/Secret。各消费方路径不同：Spring Boot 用 `reload-on-update` 静默重读，Envoy 用 SDS 或 `watched_directory`，NGINX 用重载器，外部伙伴要通知并确认。用 `openssl` 指纹比对或文件哈希确认 **所有消费方都持有新根指纹** 后再进入下一步。
2. **切换中间 CA**：用新根签发新的中间 CA，并开始用它签发 leaf。原有 leaf 仍在旧根链下有效（第 1 步已让客户端同时信任新旧根），不需要吊销旧证书。
3. **等待与确认**：等待 **leaf 最长有效期 + 余量**，让旧根链的 leaf 自然到期。公信证书至少 47 天，Istio 工作负载至少 24 小时。通过握手失败率、证书校验错误、`openssl s_client` 抽样或指标确认旧根链使用量为 0。还有残留就找长连接、手工配置的服务器或定时任务。
4. **移除并废弃旧根**：部署去掉旧根的信任包，在宽限期内观察错误。之后删除旧根私钥和回滚包。删除前把移除前的信任包另行保存，以备回滚。

- `Bundle` 示例：
  ```yaml
  apiVersion: trust.cert-manager.io/v1alpha1
  kind: Bundle
  metadata:
    name: internal-root-ca
  spec:
    sources:
    - secret:
        name: root-ca-old
        key: tls.crt
    - secret:
        name: root-ca-new
        key: tls.crt
    target:
      configMap:
        key: ca.crt
      additionalFormats:
        pkcs12:
          key: ca.p12
  ```
- 使用 `useDefaultCAs: true` 的包会连同公信根一起分发。像 eMudhra 这样公信根变化时，默认 CA 包镜像也要升级（3.4 节）。
- 中间 CA 轮换时根不变，只要在链里带上中间 CA 就够，让新旧中间 CA 有一段重叠签发期，然后短期完成。工作负载 leaf 轮换的关键完全在于有没有 SDS、`reload-on-update` 这样的自动路径。

## 5. Spring Boot SslBundles 热加载与出站连接池陷阱

### 5.1 用 SslBundles 配置服务器 mTLS

Spring Boot 用 `spring.ssl.bundle.*` 定义 PEM、JKS 包，并按名称挂到内嵌服务器（Tomcat、Netty）、`RestClient`、Kafka、Redis 等。

```yaml
server:
  port: 8443
  ssl:
    bundle: web
    client-auth: need   # none | want | need
  http2:
    enabled: true

spring:
  ssl:
    bundle:
      pem:
        web:
          reload-on-update: true
          keystore:
            certificate: "file:/etc/tls/server/tls.crt"
            private-key: "file:/etc/tls/server/tls.key"
          truststore:
            certificate: "file:/etc/tls/clients/ca.crt"
        upstream:
          reload-on-update: true
          truststore:
            certificate: "file:/etc/tls/upstream/ca.crt"
```

- `keystore` 是服务器出示的证书与私钥，`truststore` 是校验客户端证书的 CA。`server.ssl.client-auth: need` 要求客户端证书，`want` 有就接收。
- 值可以是文件路径（以 `file:` 开头）、`classpath:`、`base64:`，或包含 `BEGIN`/`END` 的 PEM 文本。挂载 Kubernetes Secret 时用 `file:/etc/tls/...`；jar 内的 `classpath:` 不会轮换。
- 通过环境变量给包名时，名称会被转成小写。
- `server.ssl.client-auth` 默认为 `none`，设为 `need` 而没有 truststore 时启动校验会失败。

### 5.2 reload-on-update 与文件监听

- 开启 `spring.ssl.bundle.pem.<name>.reload-on-update: true` 后，文件监听器盯着该包的文件，变化时重新读取。**静默期（quiet period）** 是 `spring.ssl.bundle.watch.file.quiet-period`，默认 `10s`，避免在 cert-manager 或 kubelet 正写到一半时读取。
- 文档中 **支持重载的组件只有 Tomcat 与 Netty 内嵌 Web 服务器**。已打开的连接继续用旧证书，**新连接** 用新证书。
- 文件监听跟随符号链接，既能感知 certbot 的 `/etc/letsencrypt/live/...`，也能感知 Kubernetes 投影 Secret 卷的 `..data` 符号链接替换。不过要等 kubelet 把 Secret 同步到磁盘的周期，会有延迟。
- 文档化的重载 **只针对内嵌 Web 服务器**。出站客户端、Kafka、数据库连接池不会自动重建（5.3 节）。

### 5.3 出站连接的陷阱

`SslBundles.getBundle("upstream")` 返回当时的包，`createSslContext()` 用那一刻的密钥和信任库创建 `SSLContext`。于是有了这些常见陷阱。

- **把 `SSLContext` 缓存在字段里**：启动时创建一次并一直持有，包重载后出站仍使用旧信任库、旧客户端证书。
- **连接池的长连接**：JDK `HttpClient`、Apache HttpClient、Reactor Netty、HikariCP、Kafka 客户端、AWS SDK 都会保持连接。协商好的 TLS 会话在连接关闭前一直有效。服务器证书轮换时旧连接到期前都正常，但 **CA（信任库）轮换** 时需要重建客户端或清空连接池，让新连接使用新的 `SSLContext`。这和 [超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/) 里的池寿命、空闲清理是同一个问题。
- **Spring 自动构建的客户端**：`RestClientSsl.fromBundle("upstream")` 或 `HttpClientSettings.ofSslBundle(sslBundles.getBundle("upstream"))` 用构建时的包生成 `ClientHttpRequestFactory`。包之后再变，这个工厂也不会重建，所以信任库轮换要通过重启、滚动发布或重建客户端来生效。例如：

  ```java
  @Service
  public class LedgerClient {
      private final RestClient restClient;

      public LedgerClient(RestClient.Builder builder, SslBundles sslBundles) {
          HttpClientSettings settings = HttpClientSettings
              .ofSslBundle(sslBundles.getBundle("upstream"))
              .withReadTimeout(Duration.ofSeconds(2));
          ClientHttpRequestFactory factory =
              ClientHttpRequestFactoryBuilder.detect().build(settings);
          this.restClient = builder.baseUrl("https://ledger.internal:8443")
              .requestFactory(factory).build();
      }
  }
  ```

- **Kafka 与 Redis**：`spring.kafka.ssl.bundle`（Spring Boot 3.2+）与 `spring.data.redis.ssl.bundle` 在创建客户端时应用包。已有的生产者、消费者、连接不会重建 `SSLContext`，CA 轮换要用滚动重启生效。[Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/) 的退出顺序和 [Spring Boot Docker 镜像优化](/zh/posts/spring-boot-docker-image-optimization/) 的无状态滚动发布是安全网。
- **验证**：服务端用 `openssl s_client -connect host:8443 -showcerts -tls1_3 </dev/null` 看实际出示的证书和 TLS 版本；客户端用 `curl --cert client.crt --key client.key --cacert ca.crt https://host:8443/` 或 JVM 的 `-Djavax.net.debug=ssl:handshake` 看用的是哪个包。

### 5.4 mTLS Principal 映射与授权

Tomcat 校验客户端证书后，证书链可通过 `javax.servlet.request.X509Certificate` 请求属性（Jakarta）取得，Spring Security 用 `http.x509(...)` 把它转成 `X509Authentication`。

```java
@Bean
SecurityFilterChain security(HttpSecurity http) throws Exception {
    return http
        .authorizeHttpRequests(auth -> auth
            .requestMatchers("/internal/ledger/**").hasAuthority("SCOPE_ledger.write")
            .anyRequest().denyAll())
        .x509(x -> x
            .subjectPrincipalRegex("^$") // 不用 CN；交给下面的提取器
            .x509PrincipalExtractor(new SanUriPrincipalExtractor()))
        .build();
}
```

- `subjectPrincipalRegex` 默认读 CN。CN 是旧习且可能重复，应该放一个把 **SAN URI 原样作为 principal 名** 返回的 `X509PrincipalExtractor`。
- 校验过的证书也不等于权限。建立 SAN 中服务名到 scope/role 的映射表，用 `hasAuthority` 或 OPA 检查。不要把用户认证与 [OAuth 2.0 与 OIDC 实战设计](/zh/posts/oauth2-oidc-pkce-bff-design/) 的方式混在一起。
- 证书轮换期间，新旧客户端证书都要有效。信任库为双包、服务器为 `client-auth: want` 的阶段（4.4 节第 1~2 步）两者都能通过。

## 6. CoreDNS 与 ECH 排查，以及清单

### 6.1 ndots:5 —— 外部域名为什么要查 8 次

Kubernetes 给 Pod 写的 `/etc/resolv.conf` 是这样的。

```text
nameserver 10.96.0.10
search <namespace>.svc.cluster.local svc.cluster.local cluster.local
options ndots:5
```

`ndots:5` 的意思是“点名中点数少于 5 个时，先拼接搜索域再当绝对名（FQDN）查”。外部 API `api.stripe.com` 只有两个点，所以解析器依次尝试：

1. `api.stripe.com.<namespace>.svc.cluster.local`
2. `api.stripe.com.svc.cluster.local`
3. `api.stripe.com.cluster.local`
4. `api.stripe.com.`

每个名字都查 A 和 AAAA 时，**最多发出 8 个 UDP 包**，前三个必然是 NXDOMAIN。glibc 默认 `timeout:5 attempts:2`，响应慢时延迟会涨到秒级。这些无用的查询还消耗 CoreDNS 和节点的 conntrack、UDP 端口。

三种解决方式。

- **用 `dnsConfig` 调低 `ndots`**：`options: [{name: ndots, value: "2"}]`。`api.stripe.com`（两个点）直接按 FQDN 查，两个包即可；`payments.svc`（一个点）这类内部服务名仍会先拼搜索域。降到 `ndots: 1` 时 `payments.svc` 会先按 FQDN 查而导致内部名解析失败，所以要按应用里名称的点数选 2 或 3。
- **给端点加末尾点**：把 HTTP 客户端基址写成 `https://api.stripe.com./` 可跳过搜索扩展。不过点会带进 Host/SNI，有些服务器或虚拟主机不接受，先测试再用。
- **NodeLocal DNSCache**：在每个节点的 `169.254.20.10`（链路本地，默认值）运行缓存代理，Pod 直接访问节点缓存，减少 ClusterIP DNAT 与 conntrack；其安装 chart 通常注入 `ndots: 3`。

### 6.2 负缓存与 TTL 不一致

按 RFC 2308，NXDOMAIN、NODATA 这类否定应答也会被缓存。CoreDNS `cache` 插件默认为 **正常应答最长 3600 秒，否定应答（denial）最长 1800 秒，最短 5 秒**。

```corefile
. {
    cache 300 {
        denial 9984 60 5     # 否定应答最多缓存 60 秒
        serve_stale 1h
        servfail 5s
    }
    forward . /etc/resolv.conf
}
```

- `cache 300` 是上限而不是下限，**不会延长 TTL**。上游以 30 秒 TTL 返回的记录，即使 `cache 600` 也只缓存 30 秒。反过来，`MINTTL`（默认 5）会把很短的 TTL 抬到至少 5 秒。
- `servfail` 默认缓存 5 秒（最长 5 分钟，0 关闭），`serve_stale` 在上游故障时默认最多返回 1 小时的过期条目。对故障很友好，但也是故障切换时继续返回旧地址的原因。
- `keepttl` 不递减剩余 TTL 而原样返回；文档不建议在 CoreDNS 并非权威服务器的缓存场景使用，因为下游缓存会长时间保留旧答案。

一个常见误解：**即使 CoreDNS 缓存上限大于权威服务器的 TTL，CoreDNS 也不会延长 TTL**。记录 TTL 为 60 秒就缓存 60 秒。故障切换或蓝绿切换后旧地址滞留的真正原因是另一些：

1. `keepttl`、`serve_stale` 这类 CoreDNS 选项。
2. **客户端缓存**：JVM 的 `InetAddress` 缓存默认成功 30 秒、失败 10 秒，有的镜像还把 `networkaddress.cache.ttl` 设成 `-1`。连接池的长连接会无视 DNS TTL 一直用旧 IP。
3. 托管 DNS、代理、CDN 的缓存，以及记录本身设置的 TTL。

因此权威记录的 TTL 要设成期望的切换时间（例如 30~60 秒），并让 `networkaddress.cache.ttl` 与连接池空闲时间配合，使客户端重新解析。如果 [Kubernetes Probe 与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/) 里的 `startupProbe`、`readinessProbe` 失败信息出现 `no such host`，先怀疑 DNS。

**新记录与 NXDOMAIN 缓存** 同根同源。如果在创建通配符 `*.apps.example.com` 的 DNS 记录前新 Pod 先起来、startup probe 拿到 `no such host`，CoreDNS 会把这条 NXDOMAIN 缓存最多 1800 秒。记录建好后，新 Pod 正常了，已有 Pod 或节点缓存还拿着那条 NXDOMAIN，继续失败。

- **先** 建记录，再起工作负载。GitOps 里把 DNS 资源放在比 Pod 更早的 sync wave。
- 对变化频繁的区域把 `denial` TTL 降到 60 秒以下，或用 `disable denial <zone>` 关闭否定缓存。
- 蓝绿或金丝雀这类每个修订版本换名字的部署，用全新的名字避免撞上 NXDOMAIN 缓存（[Kubernetes HPA、KEDA、Karpenter](/zh/posts/k8s-autoscaling-hpa-keda-karpenter-design/) 扩出来的 Pod 也一样）。
- 让 probe 的 `failureThreshold`、`periodSeconds` 能吸收 DNS 传播延迟，并把 DNS 失败与“服务异常”分开告警。

### 6.3 ECH（Encrypted Client Hello）陷阱

TLS 1.3 加密了握手的大部分内容，但 **SNI 是明文**。ECH 即 RFC 9849（TLS Encrypted Client Hello），用于加密 SNI、ALPN 等敏感字段。

- 结构：客户端把含真实主机名的 `ClientHelloInner` 用 HPKE 加密后放进 `ClientHelloOuter`。后者的 SNI 是公开名（`publicName`），扩展类型 **`0xfe0d`**（`encrypted_client_hello`）以明文可见。
- 配置分发：服务器在 `HTTPS` DNS 记录（RFC 9460，类型 65）的 `ech` SvcParameter 中发布 ECHConfigList。客户端通过 HTTPS 记录和 DoH/DoT/DoQ 等加密 DNS 取得配置。用明文 DNS 查时观测者照样能看到主机名，所以 ECH 必须配合加密 DNS 才有意义。
- 拒绝处理：服务器无法解密 ECH 时，用 `ClientHelloOuter` 完成握手（ECH 被拒绝），客户端按更新后的配置重试。
- 匿名集合：ECH 在同一 `publicName`、同一 IP、相同 TLS 配置的服务器之间隐藏目标，但隐藏不了目的 IP。

实际中最常遇到的不是“功能打不开”，而是 **中间设备看到 ECH 就掐断连接**。TCP/443 的 DPI 中间盒如果在 ClientHello 里看到 `0xfe0d` 扩展或 outer SNI 不在策略内，会注入 TCP RST 或返回 TLS 警告。QUIC/HTTP3 把 ClientHello 放进 UDP/443 的 QUIC Initial 包，通常能绕过这类中间盒（QUIC Initial 的密钥可由连接 ID 推导，DPI 也能解析，但 TCP 侧 DPI 通常不看 UDP）。

排查顺序如下。

1. 检查 `HTTPS` 记录与 `ech=` 值。没有就说明服务器没有公布 ECH。
2. 检查客户端是否使用加密 DNS（DoH 等）、是否协商 TLS 1.3。ECH 只支持 TLS 1.3。
3. 比较 TCP/443（**ClientHello 之后立刻被重置**）与 UDP/443（HTTP/3）是否可用。若 HTTP/3 可以，就是路径上的 DPI 或防火墙拦了 ECH。
4. 决定被阻断网络下的策略：放弃 ECH 暴露 SNI，还是优先 HTTP/3，还是引导用户换网络，这是服务决策。客户端在 ECH 被拒绝时会不带 ECH 重试，但连 RST 都收到时连重试也做不了。
5. 服务端检查 `publicName` 证书是否有效，ECHConfig 的 `config_id`、密钥轮换周期与 HTTPS 记录 TTL 是否匹配。换了密钥却让 DNS TTL 很长，客户端会用旧配置失败。

### 6.4 诊断流程

```mermaid
flowchart TD
  START["服务调用失败"] --> Q1{"DNS 查询失败?<br/>no such host"}
  Q1 -- "是" --> Q2{"外部域名且<br/>能看到搜索扩展查询?"}
  Q2 -- "是" --> R1["dnsConfig ndots:2<br/>或 FQDN 末尾点"]
  Q2 -- "否" --> Q3{"新记录但<br/>NXDOMAIN 被缓存了?"}
  Q3 -- "是" --> R2["调低 denial TTL<br/>先建记录、给 probe 余量"]
  Q3 -- "否" --> R3["检查 CoreDNS forward 与插件<br/>servfail 5 秒缓存"]
  Q1 -- "否" --> Q4{"TCP 443 在<br/>ClientHello 后立刻重置?"}
  Q4 -- "是" --> Q5{"ClientHello 带<br/>ECH 0xfe0d 扩展?"}
  Q5 -- "是" --> R4["ECH 被中间盒阻断<br/>对比 HTTP/3 UDP 443"]
  Q5 -- "否" --> R5["检查 SNI、证书<br/>防火墙策略"]
  Q4 -- "否" --> R6["TLS 握手日志<br/>证书链、告警、信任包"]
```

### 6.5 落地与运维清单

**证书有效期与 ACME**

- [ ] 去掉续期周期里写死的 60、80、83 天，改为 ARI 或有效期的约 2/3（`renewBeforePercentage: 33`）。
- [ ] 在 `spec.acme.profile` 里选定 `tlsserver` 或 `shortlived`，并与 Let's Encrypt 目录的 `meta.profiles` 对照。
- [ ] 把 2027-02-10（64 天）、2027-03-15（100 天）、2028-02-16（45 天）写进监控与 runbook 日历。
- [ ] 清理依赖 OCSP stapling、OCSP Must-Staple 的配置，转到 CRL 与短有效期体系。
- [ ] 有基于 `notAfter` 和续期时间的告警，以及续期失败告警。6 天证书的续期失败就是故障。

**cert-manager**

- [ ] 运行 v1.20.5、v1.21.4、v1.22.0 之一，不再停留在 1.21.0、1.19.0 这类 `.0` 版本。
- [ ] 检查了使用 `cert-manager-edit` 的命名空间用户，以及直接创建 Challenge/Order 的工具（`GHSA-8rvj-mm4h-c258`）。
- [ ] trust-manager 与 `useDefaultCAs` 包已包含 eMudhra 补丁（v0.26.0 及以上）。
- [ ] 升级 v1.22 前检查了 ECDSA `size`、`spec.usages`、`literalSubject`、固定 solver 镜像与已移除的 Helm 值。
- [ ] 已把 `path` → `action` 指标标签变化同步到面板与告警。
- [ ] 监视 `Ready`、`renewalTime`、`notAfter`、`status.acme.ari.lastError`。

**TLS 1.3、mTLS 与 CA 轮换**

- [ ] 设置了 TLS 1.3 下限与 ALPN（`h2`），并把 TLS 1.2 的 `ssl_ciphers` 单独配置。
- [ ] 服务器证书用 `server auth`，客户端证书用 `client auth`、`digital signature`，以 SAN URI 为身份。
- [ ] 在从 `optional`/`PERMISSIVE` 升到 `on`/`STRICT` 前，把非 mTLS 调用清零。
- [ ] 准备了根 CA 四步（双信任包 → 切换中间 CA → 等待 leaf 最长有效期并确认旧链归零 → 移除旧根）和回滚包。
- [ ] 确认了 NGINX、Envoy、Spring Boot 真正读取新证书与 CRL 的路径（重载器、SDS、`watched_directory`、`reload-on-update`）。

**Spring Boot、DNS 与 ECH**

- [ ] 设置了 `spring.ssl.bundle.pem.<name>.reload-on-update=true` 与 `quiet-period`，并用 `openssl s_client` 确认 Tomcat/Netty 使用新证书。
- [ ] 出站的 `SSLContext` 缓存、长连接池、Kafka/Redis 客户端能通过滚动发布或重建反映 CA 轮换。
- [ ] 对大量外呼的 Pod 应用了 `dnsConfig ndots` 调整或 FQDN、NodeLocal DNSCache。
- [ ] 检查了 CoreDNS 的 `denial` TTL、`serve_stale`、`keepttl` 与 JVM DNS 缓存（30 秒/10 秒）。
- [ ] 若使用 ECH，已确定 HTTPS 记录、加密 DNS、TLS 1.3、`publicName`、密钥轮换以及中间盒阻断时的策略。

方向很明确。证书会越来越短，需要人动手的事越来越少，自动化停摆到故障之间的时间也越来越短。用 cert-manager 与 Let's Encrypt 配置文件把 **签发与续期** 自动化，用 TLS 1.3、SAN URI 和分阶段 mTLS 把 **身份与授权** 分开，用 `reload-on-update`、SDS、重载器让 **交付** 不断线，再检查 DNS（`ndots:5`、负缓存）与 ECH 路径，就能在没有大改动的情况下走过从 45 天到 47 天的阶段。
