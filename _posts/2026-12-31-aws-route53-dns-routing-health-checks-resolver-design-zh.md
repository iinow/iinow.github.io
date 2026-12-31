---
layout: post
title: "AWS Route 53实战设计：Alias与CNAME、路由策略、高可用、ARC与Resolver"
summary: "Route 53 实战指南：Alias 与 CNAME 的计费、2026 年 AZ affinity 与路由策略、健康检查与 ARC、VPC Resolver 与私有托管区、DNS Firewall 与高级托管区，均对照官方文档整理。"
image: /img/og/aws-route53-dns-routing-health-checks-resolver-design-zh.png
image_alt: "AWS Route 53实战设计：Alias与CNAME、路由策略、高可用、ARC与Resolver"
category: 开发
lang: zh
ref: aws-route53-dns-routing-health-checks-resolver-design
permalink: /zh/posts/aws-route53-dns-routing-health-checks-resolver-design/
---

<dl class="facts">
  <div><dt>标准查询每百万次</dt><dd>$0.40</dd></div>
  <div><dt>Alias 查询</dt><dd>免费</dd></div>
  <div><dt>AWS 健康检查</dt><dd class="long">50<small>个免费</small></dd></div>
  <div><dt>AZ affinity 每百万次</dt><dd>$2.40</dd></div>
</dl>

乍一看，Route 53 只是“买一个域名、挂一条 A 记录”的地方。可一旦进入生产，问题就会接连冒出来：apex 不允许 CNAME，怎么把 ALB 挂上去？只建了一条 A 记录，为什么每百万次查询的费用几乎翻倍？加权路由里 weight 设为 0，流量真的会走开吗？健康检查全部失败时，Route 53 会什么都不返回吗？为什么本地 DNS 找不到私有托管区？而且从 2025 年底到 2026 年底，这个服务新增的东西相当多。

2025 年 11 月 26 日，**Accelerated Recovery** 上线，即使 `us-east-1` 受损也能继续修改公网 DNS 记录。2026 年 3 月 9 日，在 30 个区域提供 anycast DNS 的 **Route 53 Global Resolver** 正式可用（GA）。4 月 14 日，Resolver 入站端点的 **DNS64** 与出站端点的 **IPv6 互联网转发**开放。2026 年 11 月，先是 **Record set protection**（11 月 12 日），然后是 **DNS Firewall Automated Allowlists** 与 **Infoblox 合作伙伴规则预览**（11 月 17 日），11 月 20 日 **Advanced Hosted Zones、Change Guardrails、Public DNS fallback 与 AZ-affinity 路由** 一起到来。

本文基于 2026 年 12 月的官方文档（`docs.aws.amazon.com/Route53/`、价格页、What's New），梳理实践中按顺序遇到的决策。美元金额除非另有说明，均为美国东部（弗吉尼亚北部，`us-east-1`）价格。

1. 记录与托管区 —— Alias vs CNAME、TTL 与计费、SOA 与负缓存、DNSSEC
2. 路由策略 —— 九种策略对比、Weighted 与 Failover 的坑、2026 年 AZ-affinity
3. 健康检查、故障切换与 ARC —— 18% 规则、fail-open、私有端点健康检查
4. VPC Resolver 与私有托管区 —— 端点、Profiles、Global Resolver
5. 安全与治理 —— DNS Firewall、Change Guardrails、托管区分级、Record set protection、Accelerated Recovery
6. 客户端 DNS 缓存、故障排查与 12 项检查清单

## 1. 记录与托管区 —— Alias vs CNAME、TTL、SOA 与 DNSSEC

### 1.1 Alias 与 CNAME 不是同一种“别名”

两者都指向另一个名字，但约束和计费正好相反。把官方对比文档按实践口径压缩如下。

| 项目 | Alias 记录 | CNAME 记录 |
|---|---|---|
| 可指向 | AWS 资源（ELB、CloudFront、API Gateway、S3 网站端点、VPC 端点、App Runner、AppSync、OpenSearch、Lightsail、Global Accelerator、VPC Lattice），或同一托管区内的其他记录（NS、SOA 除外） | 任意 DNS 名称 |
| 区域 apex（`example.com`） | 可以。但 apex 上的 Alias 不能指向同区的 **CNAME 记录** | 不允许 |
| 记录类型 | AWS 资源目标为 A 或 AAAA；同区记录目标为 NS、SOA 以外的任意类型 | CNAME |
| TTL | 不可设置。AWS 资源目标沿用目标默认值（ALB 为 60 秒）；同区目标沿用目标记录的 TTL | 自行指定 |
| 查询计费 | 指向下面 11 种 AWS 服务的 A/AAAA Alias 免费；指向同区非 Alias 记录按标准计费 | 每次查询都计费；指向 Route 53 区名时按两次查询计费 |
| 值刷新 | Route 53 自动跟踪 AWS 资源的 IP 变化 | 只返回目标名称 |

Alias 是 Route 53 的扩展，不是 DNS 标准。查询到来时，Route 53 当场返回目标的**当前**地址，所以 ELB 或 CloudFront 的 IP 变化不用改记录。同样地，TTL 不能设置，跟随目标。指向同区另一条记录的 Alias 则继承那条记录的类型与 TTL，除 NS、SOA 外任何类型都可以。

价格页列出的 11 种免费 Alias 目标是：Elastic Load Balancing、CloudFront、Elastic Beanstalk、API Gateway、VPC 端点、S3 网站端点、App Runner、AppSync、OpenSearch、Lightsail、Global Accelerator。2025 年 6 月 25 日又加入了 **VPC Lattice 服务域名**（限带自定义域名的 Lattice 服务，`Evaluate target health` 建议选 No）。

```mermaid
flowchart TB
  Q["客户端 DNS 查询"] --> P{"记录类型"}
  P -->|"Alias"| D["直接返回 AWS 资源 IP"]
  P -->|"同区 Alias"| S["沿用目标记录 TTL 与值"]
  P -->|"CNAME"| C1["再次查询目标名称"]
  C1 --> C2["第二次查询计费"]
  D --> F["ELB 与 CloudFront"]
  S --> F
```

### 1.2 计费与 TTL 的坑 —— 只建 A，AAAA 照样计费

查询单价随路由策略变化。公有托管区的标准查询每百万次 `$0.40`（月超 10 亿次为 `$0.20`），Latency-based `$0.60`（`$0.30`），Geolocation 与 Geoproximity `$0.70`（`$0.35`），IP-based `$0.80`（`$0.40`），AZ affinity `$2.40`（无阶梯价）。即便用了 Alias，以下三种情况仍要计费：

- **Alias 链在同区的非 Alias 记录处结束**：按标准查询计费。Alias → Alias → ELB，最后落在一个 AWS 资源上，整条链都免费。
- **名字匹配但类型不匹配**：按标准计费。只建了 A 记录、浏览器来查 AAAA，这一次就收费。现代浏览器会同时发 A 和 AAAA，所以即使用不到 IPv6，**把 AAAA Alias 一起建上**在费用和延迟上都划算。
- **不存在的名字（NXDOMAIN）与没有对应类型的名字（NODATA）**：同样按标准查询计费。否定应答也要花钱。

CNAME 每次查询都计费，而且指向 Route 53 托管区名称的 CNAME 按**两次查询**计费：Route 53 先返回 CNAME 名称，解析器再查一次那个名称。指向其他 DNS 服务商的名称时，Route 53 这边只算一次。同理，把 apex 指向 `www` 用 Alias 而不是 CNAME，apex 只产生一次查询；`www` 如果也是 Alias，那一次也免费。

TTL 上最常踩的三个坑：

- 带健康检查的记录 TTL 应设为 **60 秒或更短**，文档这样建议，因为故障发现时间是 `TTL + (interval × threshold)`。
- 同名同类型的 Weighted 记录，**所有记录的 TTL 必须相同**。如果混用 ELB Alias（60 秒），非 Alias 记录也要设成 60 秒，权重才会按预期生效。
- 控制台和 API 禁止在 Alias 上指定 TTL，所以在 CloudFormation 或 Terraform 里同时写 `ttl` 会部署失败。

### 1.3 SOA 与负缓存 —— 刚建的记录为什么返回 NXDOMAIN

Route 53 创建公有托管区时会自动生成 NS 记录和 SOA 记录。默认大致如下：

```text
ns-2048.awsdns-64.net. hostmaster.example.com. 1 7200 900 1209600 86400
```

最后一项（MINIMUM，86400 秒）与 SOA 记录自身 TTL（默认 **900 秒**）中**较小**的那个就是负缓存时间，默认 15 分钟。也就是说，误删记录后 1 分钟重建，期间查过它的解析器仍会在最多 15 分钟内返回 NXDOMAIN。反过来也一样：如果你在创建记录**之前**就有人查过这个名字，记录建好后解析器还要再等 15 分钟。

- 流水线里不要删除再重建记录，用 `UPSERT` 只改值。
- 服务上线前不要先查名字，应先把记录建好。
- 缩短负 TTL 能让拼写错误和删除更快恢复，但反复查询不存在名字的流量会让查询费用上升。

### 1.4 DNSSEC —— 签名只限公有区，验证在 VPC 级

DNSSEC 签名**只支持公有托管区**。私有托管区不能创建 KSK，也不能启用签名；VPC 内的签名验证要单独开启**VPC 级 DNSSEC validation**。

- **密钥**：每个 KSK 基于你在 AWS KMS 中的**非对称客户托管密钥**（密钥规格 `ECC_NIST_P256`，用途 sign and verify，必须位于 `us-east-1`），密钥策略要授予 `dnssec-route53.amazonaws.com` 的 `DescribeKey`、`GetPublicKey`、`Sign` 权限。ZSK 由 Route 53 管理。每个区最多两个 KSK。
- **TTL 上限**：启用签名后，区内记录 TTL 被限制在 **一周**。填更大的 TTL 不会报错，但 Route 53 会按一周执行。
- **信任链**：启用签名后，必须在父区（或域名注册商）添加 **DS 记录**，验证解析器才会校验签名。若注册商是 Route 53，在控制台填写密钥类型、算法（ECDSAP256SHA256，类型 13）、摘要（SHA-256，类型 2）和公钥。文档建议先把握手区最大 TTL 降到 1 小时，并把 DS TTL 设为 5 分钟（300 秒）。
- **运维告警**：给 `DNSSECInternalFailure` 和 `DNSSECKeySigningKeysNeedingAction` 设 CloudWatch 告警。签名相关的错误可能让整个区无法解析。
- **VPC 验证**：开启 VPC 的 DNSSEC validation 后，VPC Resolver 会校验公网签名名称，签名错误时返回 `SERVFAIL`。开关需要几分钟生效，并可能影响公网记录的解析，建议先在测试 VPC 验证。VPC Resolver 会忽略 DO（EDNS）位与 CD 位，不返回 DNSSEC 记录，也不设置 AD 位。

```bash
# 创建 KSK → 启用签名 → 查看 DS 记录材料（us-east-1）
aws route53 create-key-signing-key \
  --hosted-zone-id Z1D633PJN98FT9 \
  --key-management-service-arn arn:aws:kms:us-east-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab \
  --name prod-ksk-2026 --status ACTIVE --caller-reference prod-ksk-2026-12

aws route53 enable-hosted-zone-dnssec --hosted-zone-id Z1D633PJN98FT9
aws route53 get-dnssec --hosted-zone-id Z1D633PJN98FT9 --query 'KeySigningKeys[].Dnskey'

# 为 VPC 开启验证
aws route53resolver update-resolver-dnssec-config --resource-id vpc-0abc1234 --validation ENABLE
```

## 2. 路由策略 —— 九种策略、Weighted 与 Failover、AZ-affinity

### 2.1 九种策略一览

截至 2026 年 11 月，Route 53 支持九种路由策略。下表同时给出是否支持私有托管区（按文档）以及单价。

| 策略 | 如何选应答 | PHZ | 每百万查询 | 典型用途 |
|---|---|---|---|---|
| Simple | 一条记录（可含多个值） | 支持 | $0.40 | 单端点、轮询 IP |
| Weighted | 按权重之和随机 | 支持 | $0.40 | 金丝雀、蓝绿 |
| Latency-based | 延迟最低的区域 | 支持 | $0.60 | 多区域双活 |
| Failover | PRIMARY / SECONDARY | 支持 | $0.40 | 主备容灾 |
| Geolocation | 用户所在国家或大洲 | 支持 | $0.70 | 合规、区域内容 |
| Geoproximity | 资源位置加 bias | 支持 | $0.70 | 调节区域间流量比例 |
| Multivalue answer | 最多 8 条健康记录随机 | 支持 | $0.40 | 简单的客户端分散 |
| IP-based | 客户端 IP 所属 CIDR | 不支持 | $0.80 | 按 ISP、内网分流 |
| AZ-affinity（2026-11-20） | 查询来源的 AZ、Zone Group、区域 | 支持 | $2.40 | 固定到同一 AZ 资源 |

IP-based 每账号可建 5 个 CIDR 集合，每个集合 1,000 个块；存储 1,000 个 CIDR 块以内免费，超出每个块每月 `$0.0015`。AZ affinity 没有阶梯价，公有区和私有区都按查询计费（仅商业区域）。

同名同类型可创建的记录数随策略不同：Weighted、Latency、Geolocation、Multivalue、IP-based 为 100 条，Geoproximity 为 30 条；单个记录集最多包含 400 个值。

### 2.2 Weighted 与 Failover 常见错误

**Weighted** 以权重之和为分母决定比例。常见模式和坑如下：

- **weight 0** 会把记录移出应答候选。它的健康检查仍在运行，可以观察它何时恢复健康，调高权重即可立即回归，非常适合部署期间摘流。
- 同名同类型的 Weighted 记录 **TTL 必须全部相同**。指向 ELB 的 Alias 把 TTL 固定在 60 秒，因此同组的非 Alias 记录也要设成 60 秒；文档指出 TTL 不同会让权重比例偏离预期。
- 没有健康检查的 Weighted 记录会被 Route 53 视为**永远健康**。权重最大的记录漏配健康检查，故障时就不会被绕开。

**Failover** 由 `PRIMARY` 与 `SECONDARY` 两条记录组成，四条规则即可说清：

- 主健康 → 只返回主，不看备的状态。
- 主不健康、备健康 → 返回备。
- **两者都不健康 → 返回主**（fail-open）。
- 备没有健康检查时，只要主不健康就无条件返回备。

Failover 的 Alias 必须把 `EvaluateTargetHealth` 设为 `true`。不建议把健康检查**直接**挂在 Alias 上；如果既挂了又设 `EvaluateTargetHealth` 为 Yes，**两者都要为真**才会应答。Alias 指向同区的非 Alias 记录（例如一组 Weighted 记录）时，那些记录也需要健康检查。

`EvaluateTargetHealth` 真正带来运维收益的对象是 ELB 以及带负载均衡的 Elastic Beanstalk。对于按高可用设计的服务——S3、VPC 接口端点、API Gateway、Global Accelerator、OpenSearch、VPC Lattice——它没有实际作用，需要故障切换时应另配 Route 53 健康检查。

```hcl
# 公有托管区 + apex Alias + Weighted 记录 + 健康检查
resource "aws_route53_zone" "main" {
  name    = "example.com"
  comment = "prod public zone"
}

# apex -> ALB。Alias 不写 ttl（沿用目标默认值 60 秒）
resource "aws_route53_record" "apex" {
  zone_id = aws_route53_zone.main.zone_id
  name    = "example.com"
  type    = "A"

  alias {
    name                   = aws_lb.app.dns_name
    zone_id                = aws_lb.app.zone_id
    evaluate_target_health = true
  }
}

resource "aws_route53_health_check" "blue" {
  fqdn              = "blue.example.com"
  port              = 443
  type              = "HTTPS"
  resource_path     = "/healthz"
  failure_threshold = 3      # 默认 3，范围 1-10
  request_interval  = 30     # 选 10 会产生 fast interval 费用
  search_string     = "ok"   # 字符串匹配功能费用
}

resource "aws_route53_record" "app_blue" {
  zone_id         = aws_route53_zone.main.zone_id
  name            = "app.example.com"
  type            = "A"
  ttl             = 60
  records         = [aws_eip.blue.public_ip]
  set_identifier  = "blue"
  health_check_id = aws_route53_health_check.blue.id

  weighted_routing_policy {
    weight = 100
  }
}

# 私有托管区 —— 关联 VPC
resource "aws_route53_zone" "internal" {
  name = "internal.example.com"
  vpc {
    vpc_id = aws_vpc.app.id
  }
}
```

### 2.3 AZ-affinity —— 2026 年 11 月 20 日新增的路由

AZ-affinity 把**从 VPC 内发出的查询**路由到同一可用区（AZ）的资源。目的有两个：留在同一 AZ 内通信以降低延迟，并避免跨 AZ 数据传输费用。过去用 Latency-based 或 Geoproximity 能得到相近效果，但无法精确固定 AZ。

它按从最具体到最宽泛的五个层级依次尝试：

1. **Availability Zone** —— 查询来源的 AZ。写 **AZ ID**（`use1-az1`），而不是 AZ 名称（`us-east-1a`），因为 AZ 名称在不同账号可能对应不同 AZ。
2. **Zone Group** —— 该 AZ 所属的组（`us-east-1-zg-1`）。
3. **Region** —— 区域代码（`us-east-1`）。
4. **Partition** —— 分区名称（`aws`）。AWS 内部查询的最后兜底。
5. **Global** —— 其余所有查询，例如互联网查询（`global`）。

没有记录的层级会跳过。查询来自哪个 AZ 由 VPC Resolver 告诉 Route 53，公有区和私有区都适用。反过来，不经过 VPC Resolver 的查询（互联网查询、直接发给名称服务器的查询）**只匹配 Global 记录**。没有 Global 记录时，Route 53 返回 NOERROR 但无应答，即 **NODATA**，所以务必建一条 Global 记录。

```mermaid
flowchart TB
  Q["VPC Resolver 查询"] --> L1{"AZ 记录健康?"}
  L1 -->|"是"| A1["同一 AZ 资源"]
  L1 -->|"否"| L2{"Zone Group 健康?"}
  L2 -->|"是"| A2["Zone Group 资源"]
  L2 -->|"否"| L3{"Region 健康?"}
  L3 -->|"是"| A3["Region 资源"]
  L3 -->|"否"| L4{"Partition 健康?"}
  L4 -->|"是"| A4["Partition 资源"]
  L4 -->|"否"| A5["Global 记录"]
```

运维上要记住的约束：

- **务必挂健康检查。** 没有健康检查的 AZ-affinity 记录被视为永远健康，该 AZ 挂了也不会回退到上级。所有匹配记录都不健康时，会直接返回最具体的那条。
- 同名同类型不能混用 AZ-affinity 与非 AZ-affinity 记录，而且每条记录都要 `SetIdentifier`（不能在同一记录里再写权重等其他路由元素）。
- Local Zones、Wavelength Zones、Outposts 不是支持的位置类型。位置 ID 用小写。
- **它不是访问控制。** 它只决定返回哪条记录，并不限制谁能拿到记录。
- Traffic Flow 策略不支持。控制台的 DNS 检查工具与 `TestDNSAnswer` API 也不支持，要在各 AZ 的 EC2 上向 **VPC Resolver** 发 `dig` 来验证。

```bash
# 查看 AZ ID 与 Zone Group
aws ec2 describe-availability-zones --region us-east-1 \
  --filters Name=zone-type,Values=availability-zone \
  --query "AvailabilityZones[].[ZoneId,GroupName]" --output text

# AZ-affinity 记录（必须有 SetIdentifier，使用 AZAffinity 块）
aws route53 change-resource-record-sets \
  --hosted-zone-id Z1D633PJN98FT9 \
  --change-batch '{
    "Changes": [{
      "Action": "UPSERT",
      "ResourceRecordSet": {
        "Name": "api.example.com",
        "Type": "A",
        "SetIdentifier": "use1-az1",
        "TTL": 30,
        "ResourceRecords": [{"Value": "10.0.1.10"}],
        "HealthCheckId": "hc-use1-az1",
        "AZAffinity": {"LocationType": "AvailabilityZone", "LocationId": "use1-az1"}
      }
    }]
  }'
```

### 2.4 这样收窄选择

- 单端点（或一条记录里放多个 IP）→ **Simple**。
- 多区域双活 → **Latency-based**，每条记录都挂健康检查（区域 Alias 设 `EvaluateTargetHealth = Yes`）。
- 控制发布比例、金丝雀 → **Weighted**，配合 weight 0 摘流以便快速回滚。
- 主备容灾 → **Failover**，再用 **ARC routing control** 单独保留一条手动切换路径。
- 想让流量留在同一 AZ → **AZ-affinity**。但它的 `$2.40` 是标准价的 6 倍，只有在省下的跨 AZ 传输费超过溢价时才用。
- 数据驻留或内容限制 → **Geolocation**；按 ISP 或内网拆分 → **IP-based**（不支持私有托管区）。

## 3. 健康检查、故障切换与 ARC

### 3.1 五种健康检查

| 类型 | 如何监测 | 关键规则 |
|---|---|---|
| 公有端点 | 从互联网向 IP 或域名发 HTTP、HTTPS、TCP | 间隔 30 秒（默认）或 10 秒（fast），连续失败 `failure_threshold`（默认 3，范围 1–10） |
| 计算型（calculated） | 最多 255 个其他健康检查 | AND / OR / “y 个中 x 个” |
| CloudWatch 告警 | 告警的数据流 | 仅标准分辨率，不支持指标数学、M-of-N，仅同账号，不等 `ALARM` 状态即判定 |
| 私有端点 | 从 VPC 内的健康检查源访问私有 IP 或域名 | 源需要 3 个 AZ 的 3 个子网（北加州为 2 个），每源 200 个检查，每账号 5 个源 |
| ARC routing control | routing control 的 on/off 状态 | `RECOVERY_CONTROL` 类型，不支持 failure threshold |

公有端点不是“有一个检查器能到就算健康”。只有全球健康检查器中**超过 18%** 报告健康，Route 53 才认为它健康。这个值是为了避免某个区域的检查器因网络分区失败而把整个端点判为不健康。单个检查器的标准如下：

- HTTP/HTTPS：4 秒内建立 TCP 连接，连接后 2 秒内返回 2xx 或 3xx。HTTPS **不校验证书**（过期或自签也通过）。
- TCP：10 秒内连接成功。
- 字符串匹配：字符串必须出现在响应体的**前 5,120 字节**内。响应头要符合 RFC 7230，总长度不超过 16,384 字节。
- 新建的健康检查在积累足够数据前被视为健康（开启状态反转选项时则视为不健康）。

私有端点健康检查是 2026 年 11 月新增的类型。你在 VPC 内创建**健康检查源**，由它向私有 IP 或域名发请求。这样内部 ALB、EC2 或本地端点（经 Direct Connect、VPN）的状态就能驱动 DNS 故障切换，而不向互联网暴露任何东西。

### 3.2 费用 —— AWS 端点健康检查 50 个免费

- 位于同一账号或链接到该账号的 **AWS 端点健康检查最多 50 个免费**。计算型和 CloudWatch 告警型按 AWS 端点健康检查计费。ELB 与 S3 网站端点的健康检查由 AWS 自动创建，免费。
- 超过 50 个后，基础健康检查为 AWS 端点每月 `$0.50`，非 AWS 端点每月 `$0.75`。
- 可选功能**按功能**收费，每月 `$1.00`（非 AWS 为 `$2.00`）：HTTPS、字符串匹配、fast interval（10 秒）、延迟测量。
- 私有端点健康检查按**健康检查源的每个 AZ 每小时 `$0.125`（至少 3 个 AZ）** 计费，另加基础健康检查每月 `$0.50`、可选功能每月 `$1.00`。一个源跨 3 个 AZ 就是每小时 `$0.375`，光源费用每月约 `$274`。
- 默认配额：活跃健康检查 200 个、健康检查源 5 个、每源健康检查 200 个。

### 3.3 fail-open —— 全部不健康就全部当作健康

文档里最重要的两句话是“**没有健康检查的记录永远健康**”和“**都不健康时，所有记录都健康**”。

- 同名同类型组里，没有健康检查的记录永远是应答候选。Alias 设 `EvaluateTargetHealth = No` 且没有健康检查时，目标挂了也仍视为健康。
- 组内所有记录都不健康时，Route 53 无从选择，于是**把全部记录恢复为健康**，按策略（权重等）应答。Failover 返回主记录；Multivalue 返回最多 8 条不健康记录。
- fail-open 是为了防止健康检查配置错误或过载时把正常端点也拖垮。另一面是：真的全部宕机时 Route 53 仍然会应答，客户端会看到连接拒绝或 503。因此应用要返回正确的状态码，TTL 和连接超时要短。

故障切换时间近似为：

```text
failover ≈ TTL + (request_interval × failure_threshold)
例：TTL 60 秒 + 10 秒 × 3 次 = 90 秒（30 秒间隔则为 60 + 90 = 150 秒）
```

还要加上解析器缓存、客户端缓存（JVM 30 秒等）以及已打开的 TCP 连接寿命。

```mermaid
sequenceDiagram
  participant HC as Route 53 健康检查器
  participant EP as 应用端点
  participant DNS as Route 53 DNS
  participant C as 客户端
  HC->>EP: 每 30 秒 HTTPS /healthz
  EP-->>HC: 503 响应
  HC->>HC: 连续 3 次失败 → unhealthy
  C->>DNS: app.example.com A 查询
  DNS-->>C: 返回 SECONDARY 记录
  Note over HC,DNS: 健康检查器 18% 以下即 unhealthy，TTL 60 秒后传播
```

### 3.4 ARC routing control —— 手动故障切换开关

与健康检查自动切换不同，有时需要人通过 API 说“现在就切”。**Amazon Application Recovery Controller（ARC）的 routing control** 就是那个开关。

- routing control 是 **on/off 开关**，与 Route 53 的特殊健康检查（`RECOVERY_CONTROL` 类型）绑定。把它接到 Failover 记录的 `HealthCheckId`，切到 Off 的瞬间 DNS 就转向下一条记录。
- **数据面**是每个客户自建集群，由**五个区域的独立端点**组成。状态变更传播到五者中的多数，平均 5 秒、最长 15 秒达成一致。五者中至少有三个始终可达，集群为单租户。
- **控制面**（创建集群、控制面板、routing control）是 `us-west-2` 的 Recovery Control Configuration API，并不高可用。故障期间只通过数据面的 Recovery Cluster API/CLI 改状态。
- **safety rules** 防止误操作：Assertion rule 在违反“这组里至少一个保持 On”之类的条件时拒绝变更（避免全部 Off 的 fail-open）；Gating rule 让一组 routing control 只有在上层开关为 On 时才能改。

同一服务里的 **readiness check** 已对新客户停止开放（2026 年 4 月 30 日）。老客户可以继续用，新设计应转向 AWS 推荐的 **ARC Region switch**（含计划评估）。还要记住，readiness check 监控的是备用区的配置一致性——容量、配额、路由——既不是应用健康状态，也不是故障切换触发器。

## 4. VPC Resolver、私有托管区与 Global Resolver

### 4.1 VPC Resolver（.2）与私有托管区

每个 VPC 都有一个 VPC Resolver，位于 VPC CIDR 的 **+2 地址**（每个 AZ 一个）。实例把查询发到这里，VPC Resolver 回答三类问题：（1）VPC 内的 EC2 名称；（2）与 VPC 关联的私有托管区记录；（3）对公网域名的递归查询。

- **私有托管区（PHZ）** 让命名空间及其记录只对关联的 VPC 可见。一个区最多关联 300 个 VPC（再多建议用 Route 53 Profiles），关联其他账号的 VPC 需要所属账号创建 authorization（配额 1,000）。
- 出现重叠的 PHZ（`example.com` 与 `accounting.example.com`）时，对该名称有权限的、**更具体**的区来应答。
- **转发规则优先于 PHZ。** 如果同一域名有 Resolver forwarding rule，查询会从该规则出去，所以 PHZ “不回答”时先查 VPC 上的规则。
- **PHZ 对整个域名拥有权限。** PHZ 里只有 `www.example.com`、公网 DNS 里有 `partner.example.com` 时，VPC 内查询后者会得到 NXDOMAIN。2026 年 11 月 20 日新增的 **Public DNS fallback** 正是为此。

**Public DNS fallback** 是 `ADVANCED` 级私有托管区上的开关。PHZ 里不存在该名称时，不返回 NXDOMAIN，而是改为再查公网 DNS。但以下名称不会产生 NXDOMAIN，因此不会回退：

- 区域 apex（`example.com`）—— SOA、NS 总是存在，看起来就是存在的名称；VPC 需要的 apex A、MX 等记录也要在 PHZ 里建。
- 通配符记录匹配的名称（`*.example.com`）。
- 用 NS 委派的子域名 —— 返回的是转介，需要 VPC Resolver delegation rule。

修改设置一般 60 秒内传播，但已缓存的 NXDOMAIN 按默认 SOA 最多还能留 15 分钟。转发规则覆盖同一域名时回退不生效；DNS Firewall 规则对回退查询同样适用。

### 4.2 Resolver 端点 —— 混合 DNS 的标准通道

要与本地或其他 VPC 的 DNS 交换私有名称，就创建 **Resolver 端点**。每个端点 IP 对应一个 ENI，ENI **至少 2 个（最多 20 个）**，建议分布在不同 AZ。

| 类型 | 作用 | 备注 |
|---|---|---|
| Inbound 端点 | 本地 DNS 转发到此，由 VPC Resolver 回答 PHZ 与公网名称 | Do53、DoH、DoH-FIPS（仅入站），IPv4、IPv6、双栈 |
| Outbound 端点 | VPC Resolver 按条件转发规则把查询发往本地 DNS | Do53、DoH；DoH 目标服务器需要公有 CA 证书 |
| Inbound delegation 端点 | 本地取得 Route 53 PHZ 某子域名的权威（2025-06-24） | 仅 Do53 |

- **价格**：每个 ENI 每小时 `$0.125`（每端点至少 2 个 ENI，约每月 `$180`），经过端点的查询每百万次 `$0.40`（月超 10 亿次为 `$0.20`）。VPC 内本地解析的查询免费。
- **不要把查询转发到 VPC CIDR 的 +2 地址。** 本地或其他 VPC 的 DNS 直接向 VPC 的 +2 地址查私有名称不受支持，结果可能不稳定。必须使用 Inbound 端点。
- Inbound 端点**只接受递归查询**。本地服务器若发权威查询会解析失败。
- 安全组必须允许 TCP/UDP 53。安全组开启连接跟踪时，入站 ENI 单 IP 的处理能力可能降到 **1,500 QPS** 左右；文档建议使用 untracked connections 配置。
- **DNS64 与 IPv6**：2026 年 4 月 14 日起，Inbound 端点可启用 DNS64，为只有 IPv4 的名称合成带 `64:ff9b::/96` 前缀的 AAAA 记录，让纯 IPv6 本地客户端经 NAT64 访问 IPv4 服务。同日，Outbound 端点可以通过互联网网关向**公网 IPv6 名称服务器**转发（默认关闭，需用 egress-only IGW、安全组、NACL 保护）。
- 启用了 Outposts Local Network Interface 的子网与 Resolver 端点不兼容。

```bash
# Inbound 端点（位于不同 AZ 的两个子网）
aws route53resolver create-resolver-endpoint \
  --name inbound-hybrid --direction INBOUND \
  --ip-addresses '[{"SubnetId":"subnet-aaa","Ip":"10.0.1.10"},{"SubnetId":"subnet-bbb","Ip":"10.0.2.10"}]' \
  --security-group-ids sg-0123456789abcdef0

# 条件转发规则 —— 把 corp.example.com 发往本地 DNS
aws route53resolver create-resolver-rule \
  --creator-request-id corp-rule-2026-12 \
  --rule-type FORWARD --domain-name corp.example.com \
  --resolver-endpoint-id rslvr-out-0123456789abcdef0 \
  --target-ips '[{"Ip":"10.10.0.53","Port":53}]'
```

```mermaid
flowchart TB
  OP["本地 DNS"] --> IE["Inbound 端点"]
  IE --> R["VPC Resolver .2"]
  VPC["VPC 工作负载"] --> R
  R --> PHZ["Private Hosted Zone"]
  R --> FW["DNS Firewall 规则组"]
  FW --> PUB["公网 DNS 递归查询"]
  R --> OE["Outbound 端点"]
  OE --> CORP["本地权威服务器"]
```

### 4.3 Route 53 Profiles —— 2026 年 11 月 9 日起每 VPC 两个 Profile

VPC 多了以后，逐个 VPC 关联私有托管区、Resolver 规则、DNS Firewall 规则组、接口 VPC 端点、查询日志配置就成了瓶颈。**Route 53 Profiles** 把这套组合打包，一次应用到多个 VPC 和账号（可用 RAM 共享）。Profile 本身也带一些设置——Resolver 规则的反向 DNS 查询、DNS Firewall failure mode、DNSSEC validation。

从 2026 年 11 月 9 日起，**一个 VPC 最多可关联两个 Profile**。团队分工不同时（安全团队管 Firewall，网络团队管 PHZ 与转发规则），各自维护自己的 Profile 并用最小权限 IAM 管理，VPC 侧只排优先级。

- 优先级范围 **100–9900**，数字**越小**优先级越高。只有一个关联时可以省略，默认 100；此前创建的关联也是 100。
- **Resolver 规则与 PHZ**：按优先级顺序，**第一个**拥有匹配查询名称的规则或 PHZ 的 Profile 胜出。之后的 Profile **不再评估**，即使有更具体的匹配。胜出的 Profile 再与 VPC 本地设置比较：更具体的名称胜出，同等具体时 VPC 本地设置胜出。
- **DNS Firewall**：直接关联到 VPC 的规则组，与拥有匹配规则的优先级最高 Profile 的规则组一起评估。规则组优先级决定顺序，同优先级时 VPC 直接关联的规则组胜出。
- **查询日志**：关联的所有 Profile 的日志配置都会收到日志（与优先级无关）。
- Profile 级设置（反向查询、Firewall failure mode、DNSSEC 验证）取设置该项的优先级最高 Profile。
- **价格**：按账号、区域每小时 `$0.75`（账号所有 Profile 合计 100 个 VPC 关联以内），超出部分每个关联每小时 `$0.0014`。Profile 所属账号要为 RAM 使用方的关联付费。

### 4.4 Global Resolver —— 2026 年 3 月 9 日 GA，30 个区域 anycast

**Route 53 Global Resolver** 是位于 VPC 之外（分支、数据中心、远程）的解析器，客户端连到公网 anycast IP，同时解析公网域名和 Route 53 私有托管区。它在 2025 年 12 月于 11 个区域预览后，于 **2026 年 3 月 9 日在 30 个区域**（含首尔）GA，接收入站 IPv4 与 IPv6 查询流量。

- **协议**：Do53、DoH、DoT。客户端必须用 IP 白名单或令牌（可过期、可吊销）认证。每次部署会分配两个客户专用的公网 anycast IPv4 地址，路由到最近的已选区域。
- **DNS 视图**：可按客户端分组决定应用哪些 PHZ 与哪些过滤规则。
- **过滤**：与 DNS Firewall 相同的能力（托管列表、自定义列表、DGA、DNS 隧道、Dictionary DGA）。**Dictionary DGA** 检测随 GA 一起到来。
- **私有连接**：2026 年 11 月 17 日加入基于 Cloud WAN 的私有连接（Direct Connect、VPN），12 月 1 日加入 Cloud WAN **core network endpoint**（每个 global resolver 一个，需要 core network 策略版本 `2026.10`）。
- **观测**：2026 年 10 月 1 日起，可用 CloudWatch 指标筛选、Contributor Insights、Logs Insights 分析查询日志。
- **价格**：区域小时费加查询费两部分。前两个区域含过滤每小时 `$5.00`（不含 `$4.50`），每增加一个区域每小时 `$1.50`（`$0.75`），每次部署每月超过 10 亿次查询后每百万次 `$1.50`。新客户有 30 天免费试用（含过滤的两个区域，最多 10 亿次查询）。

## 5. 安全与治理 —— DNS Firewall、Change Guardrails、分级与 Accelerated Recovery

### 5.1 Resolver DNS Firewall

DNS Firewall 按域名检查 VPC Resolver 发出的查询。规则组可直接关联到 VPC，也可通过 Profiles、Firewall Manager、RAM 分发；规则按优先级数字从小到大评估，命中第一条即停止。动作为 `ALLOW`、`BLOCK`、`ALERT`，`BLOCK` 的应答可选 NXDOMAIN、NODATA 或指定应答。域名列表规则还可对特定查询类型（如 MX）放行。

| 层级 | 价格 | 内容 |
|---|---|---|
| Foundational | 每百万查询 `$0.60`（月超 10 亿次为 `$0.40`），自定义域名列表每个域名每月 `$0.0005` | 托管域名列表免费，命中列表的查询计费 |
| Advanced | 含一条及以上 Advanced 规则的规则组，每个 VPC 关联**每小时 `$0.16`** | DGA、DNS 隧道、Dictionary DGA（2025-11-17），置信度 High/Medium/Low |
| Automated Allowlists | 含在 Advanced 费用中（不另收费） | 2026 年 11 月 16 日。按 1 小时到 7 天的观察窗口生成 VPC 实际访问过的域名白名单，并标记新出现的域名 |
| 合作伙伴规则（Infoblox） | 预览期间 Infoblox 订阅免费，仍按 DNS Firewall Advanced 计费 | 2026 年 11 月 17 日预览。在 Marketplace 订阅后加到规则组 |

- Advanced 规则没有 `ALLOW` 动作。例外域名要单独建自定义列表，把 `ALLOW` 规则放在更高优先级。
- **Network Firewall resolved IP validation**（2026 年 10 月 21 日）：验证连接目标 IP 是否由 VPC Resolver 返回。它堵住了用 CNAME 或直接 IP 绕过域名过滤的路，并把域名过滤扩展到 SFTP、SSH 等协议。
- **DNS Firewall 只看域名。** 不会解析成 IP 去封，也不过滤 HTTPS、SSH、TLS、FTP。跟随 CNAME 的查询同样计费。
- 失败模式（在 VPC Resolver 设置，或通过 Profiles 的 **DNS Firewall failure mode** 批量设置）决定规则组无法评估时是放行还是拒绝（Fail open/closed）。

### 5.2 Change Guardrails 与托管区分级（2026-11-20）

2026 年 11 月 20 日一起到来的治理功能，是让 Route 53 自己拦住“一次误删让域名下线”的事故。一个托管区同一时间只能拥有 **STANDARD** 或 **ADVANCED** 一个级别。

| 功能 | 默认 | 说明（级别） |
|---|---|---|
| NS 格式检查 | ON* | STANDARD 与 ADVANCED。拒绝看着像 Route 53 名称服务器但并不是的 NS 值 |
| 委派权限检查 | ON* | STANDARD 与 ADVANCED。拒绝委派给无权限的 Route 53 名称服务器（公有区） |
| 名称服务器遮挡检查 | OFF | STANDARD 与 ADVANCED。拒绝被委派遮挡的记录，或遮挡记录的委派 |
| Alias 目标检查 | OFF | 仅 ADVANCED。拒绝删除被 Alias 指向的记录 |
| 活跃记录检查 | OFF | 仅 ADVANCED。拒绝删除仍在接收查询的记录 |
| 活跃委派检查 | OFF | 仅 ADVANCED。拒绝删除解析器仍在使用的委派 |
| Public DNS fallback | OFF | 仅 ADVANCED。解析 PHZ 中不存在的名称时回退公网 DNS |
| Change History | ON* | 仅 ADVANCED。谁在何时改了什么，保留 365 天 |
| Accelerated Recovery | OFF | STANDARD 与 ADVANCED。`us-east-1` 故障时 60 分钟内恢复 DNS 修改 |

护栏在 API 与 CLI 中的标识符是 `NS_FORMAT_CHECK`、`NS_DELEGATION_AUTHORITY_CHECK`、`NS_OCCLUSION_CHECK`（以上含于 STANDARD）以及 `ALIAS_TARGET_CHECK`、`ACTIVE_RECORD_CHECK`、`ACTIVE_DELEGATION_CHECK`（仅 ADVANCED）。`ON*` 表示始终开启，不能关闭。

- **分级价格**：Standard 每月 `$0.50`（前 25 个，之后每个 `$0.10`），Advanced 再加**每月 `$5.00`**（按小时折算）。每个区含 10,000 条记录，超出每条每月 `$0.0015`。12 小时内删除的测试区免月费（查询费照收）。
- **降级陷阱**：从 ADVANCED 退回 STANDARD 之前，必须先关闭 `ALIAS_TARGET_CHECK`、`ACTIVE_RECORD_CHECK`、`ACTIVE_DELEGATION_CHECK` 和 Public DNS fallback，尤其后者不关请求会失败。Change History 会关闭，再次升到 ADVANCED 也不会恢复旧历史。
- 关联了任何 CloudFront 固定费率套餐的托管区不能改分级。
- Change History 通过 `ListHostedZoneChangeBatches`、`GetHostedZoneChangeBatch`、`ListResourceRecordSetChanges` API 和控制台查看。
- Change Guardrail 对控制台、API、CLI、SDK、CloudFormation 全部生效，只要一条被拦，就以 `InvalidChangeBatch` **拒绝整个批次**，错误信息会指出记录、护栏和修复方法。

### 5.3 Record set protection —— 记录级锁（2026-11-12）

与护栏不同，**Record set protection** 是“这个名称和类型谁也别想改”的静态锁。

- 按托管区内的**名称 + 类型**设置。例如加在 `www.example.com` A 上，会保护 set identifier 不同的三条 Weighted 记录；不能只保护其中一部分。
- **即使拥有 `route53:*` 权限**，对受保护记录的 `CREATE`、`UPDATE`、`DELETE`、`UPSERT` 也会被拒绝（`InvalidChangeBatch`，HTTP 400）。不改任何值的 UPSERT 可以通过。
- 可以加在**还没有记录的名称和类型**上，该名称被保留，直到删除保护前都不能创建。
- 只有具备 `route53:DeleteResourceRecordSetProtections` 权限的主体才能解除保护——文档建议只授予少数管理员，并用 SCP 拒绝其他人。每次请求最多 100 条，每区配额 10,000 条。
- 带有保护的托管区不能删除，CloudFormation、CLI、SDK 修改同样报错。每项保护可写最多 256 字符的注释，拒绝消息会原样带上。

```bash
# 保护 apex 的 A 与 MX 记录 —— 注释会原样出现在拒绝消息里
aws route53 create-resource-record-set-protections \
  --hosted-zone-id Z1D633PJN98FT9 \
  --protections '[{"RecordName":"example.com","RecordType":"A","Comment":"Production apex. DNS team approval required."},{"RecordName":"example.com","RecordType":"MX"}]'
```

### 5.4 Accelerated Recovery —— `us-east-1` 故障时也能改记录

Route 53 的 DNS 查询数据面分布全球，提供 100% 可用性 SLA，但**创建和修改记录的控制面只在 `us-east-1`**。2025 年 10 月的 `us-east-1` 事件就是例子：查询正常，记录修改被卡住。2025 年 11 月 26 日新增的 **Accelerated Recovery** 把公有托管区复制到 `us-west-2`，当 `us-east-1` 长时间受损时在 **60 分钟内**把控制面切换到俄勒冈。

- **仅限公有托管区**，不额外收费，包含在 STANDARD 级中。
- **必须提前开启。** 故障开始后不能再开；开启耗时取决于区的大小，可能数小时，最后会有几分钟拒绝修改。
- 切换前 `us-east-1` 已接受但未复制的修改会成为 **stranded change**：`GetChange` 先返回 `PENDING`，切换完成后变为 `NoSuchChange`，需要重新提交。CloudFormation 会等到 `INSYNC`，所以同一操作会被重试。
- 切换期间不能创建或删除托管区、开关 DNSSEC 签名，PrivateLink 链接失效，CloudFront 固定费率套餐不支持。开启 Accelerated Recovery 的区不能删除，必须先关闭。
- 恢复后会自动切回 `us-east-1`，这个方向不会产生 stranded change。

### 5.5 观测 —— 查询日志与 CloudWatch

- **公有 DNS 查询日志**：按托管区发到 CloudWatch Logs（日志组必须在 **`us-east-1`**）。Route 53 不收日志费，只收 CloudWatch 费用。解析器缓存的查询不会进日志，可能几千次里才有一条。每个边缘位置一个日志流（`hosted-zone-id/edge`）。
- **VPC Resolver 查询日志**：发到 CloudWatch Logs、S3 或 Firehose。Route 53 不收费，只收目标服务费用。想看哪个客户端查了哪个名称，就开这个。
- **CloudWatch 指标**：健康检查状态（`HealthCheckStatus`）、托管区查询量、DNSSEC 告警（`DNSSECInternalFailure`、`DNSSECKeySigningKeysNeedingAction`）。2026 年 10 月 1 日起，Global Resolver 与 DNS Firewall 也提供 CloudWatch 指标筛选、Contributor Insights 和控制台 Analytics 标签页。

### 5.6 2025–2026 年变更时间线

| 日期 | 变更 | 实践意义 |
|---|---|---|
| 2025-06-25 | VPC Lattice 服务域名 Alias | Lattice 自定义域名在 apex 也能用 Alias 挂 |
| 2025-11-21 | Route 53 API 双栈端点 `route53.global.api.aws` | IPv6、双栈客户端可调 API |
| 2025-11-26 | Accelerated Recovery | `us-east-1` 故障时 60 分钟 RTO 修改记录 |
| 2026-03-09 | Global Resolver GA（30 个区域） | 分支与远程客户端用的 anycast DNS 加过滤 |
| 2026-04-14 | Inbound DNS64、Outbound IPv6 互联网转发 | 纯 IPv6 混合客户端 |
| 2026-04-30 | ARC readiness check 对新客户关闭 | 新设计改用 ARC Region switch |
| 2026-10-01 | Global Resolver、DNS Firewall 的 CloudWatch 分析 | 拦截查询告警、Contributor Insights |
| 2026-10-21 | Network Firewall resolved IP validation | 域名过滤扩展到 IP、SFTP、SSH |
| 2026-11-09 | 每 VPC 最多两个 Route 53 Profile | 按团队拆分 Profile，优先级 100–9900 |
| 2026-11-12 | Record set protection | 名称与类型级静态锁 |
| 2026-11-17 | Automated Allowlists、Infoblox 预览、Global Resolver over Cloud WAN | 自动白名单、合作伙伴威胁情报、私有连接 |
| 2026-11-19 | 私有端点健康检查（SDK 发布） | 不暴露公网也能让内部端点状态驱动 DNS 故障切换 |
| 2026-11-20 | Advanced Hosted Zones、Change Guardrails、Public DNS fallback、AZ-affinity | 三项治理功能与 AZ 固定路由 |
| 2026-12-01 | Global Resolver Cloud WAN core network endpoint | Cloud WAN 网段作为访问源 |

## 6. 客户端 DNS 缓存、故障排查与检查清单

### 6.1 TTL 链条 —— 只把记录 TTL 改短不够

故障切换“不够快”，原因大多在 DNS 之外。一次查询会依次经过这些缓存：

1. **Route 53 记录 TTL** —— 带健康检查的记录不超过 60 秒。
2. **解析器缓存** —— ISP 或 VPC Resolver 缓存 TTL 这么久；否定应答按 SOA 最多 15 分钟。
3. **操作系统与客户端缓存** —— glibc 默认不缓存，但 systemd-resolved、nscd、容器 DNS 会缓存。
4. **JVM 缓存** —— `networkaddress.cache.ttl` 默认 **30 秒**，`networkaddress.cache.negative.ttl` 默认 **10 秒**。容器里还会和 `ndots:5` 及搜索域查询叠加，所以也请看[Kubernetes DNS 与 CoreDNS](/zh/posts/kubernetes-dns-coredns-nodelocal-design/)里的 NodeLocal DNSCache 与 ndots 设置。
5. **连接池** —— DNS TTL 过期后，已打开的 HTTP/2、keep-alive 连接依然活着。负载均衡器的摘流超时与客户端空闲连接回收要和 TTL 一起设计。

JVM 上最常见的错误是把缓存 TTL 当作 **`-D` 系统属性**传入。`networkaddress.cache.ttl` 是安全属性，要用 `java.security` 文件或 `Security.setProperty` 设置，而不是 `-Dnetworkaddress.cache.ttl=5` 或 `System.setProperty`。

```java
@Configuration
public class DnsCacheConfig {

  static {
    // 必须在第一次 InetAddress 查询之前执行。InetAddressCachePolicy
    // 在类初始化时读取这个安全属性。
    Security.setProperty("networkaddress.cache.ttl", "5");
    Security.setProperty("networkaddress.cache.negative.ttl", "1");
  }
}
```

如果不想把 `java.security` 打进镜像，可以放一个小文件，在启动参数里指定。

```text
# /etc/app/dns.security
networkaddress.cache.ttl=5
networkaddress.cache.negative.ttl=1
```

```bash
# 用该文件覆盖默认 java.security 中相同的键
java -Djava.security.properties=/etc/app/dns.security -jar app.jar
```

在 Spring Boot 4 里，把 `HttpClient` 的连接池寿命和连接、读取超时调短（例如 connect 1–2 秒、read 2–3 秒），让发往已宕端点的连接快速失败并重连到另一个地址，通常比压低 DNS TTL 更有效。故障切换与 JVM 缓存的视角在[Aurora PostgreSQL 故障切换](/zh/posts/aws-aurora-postgresql-architecture-failover-scaling-design/)里也有讨论。

### 6.2 诊断命令

```bash
# 直接问权威名称服务器，绕过缓存
dig +norec @ns-2048.awsdns-64.net www.example.com A

# 与默认解析器的应答和 TTL 对比
dig www.example.com A

# 查看健康检查当前状态与最近观测
aws route53 get-health-check-status --health-check-id abc12345-6789-4abc-9def-0123456789ab

# 确认 VPC Resolver 查询日志关联
aws route53resolver list-resolver-query-log-config-associations --vpc-id vpc-0abc1234
```

`TestDNSAnswer` API 和控制台的 DNS 检查工具不支持 AZ-affinity 记录。测试 AZ-affinity 时，要在各 AZ 的 EC2 上向 **VPC Resolver**（默认 DNS 服务器）发 `dig`。

### 6.3 按症状排查

| 症状 | 常见原因 | 解决 |
|---|---|---|
| 刚建的记录返回 NXDOMAIN | 负缓存（SOA 默认 900 秒）或 NS 写错 | 用 `dig @ns-…` 查权威 NS；不要删除重建，用 UPSERT；提前建记录 |
| 查询费用约为预期的两倍 | 只有 A，没有 AAAA Alias（浏览器两者都查） | A 与 AAAA Alias 一起创建 |
| 故障时流量不切换 | 无健康检查的记录永远健康 / Alias `EvaluateTargetHealth = No` | 每条记录都挂健康检查，Alias 设 Yes，同区目标记录也要挂 |
| 全部端点宕机仍有应答 | fail-open（全不健康即全健康） | 正常行为。应用返回 503，TTL 与连接保持短 |
| 删除或修改报 `InvalidChangeBatch` | Record set protection 或 Change Guardrail | 看消息里的保护注释或护栏；确需修改先 `DeleteResourceRecordSetProtections` |
| 同批其他变更也失败 | 护栏与保护会拒绝整个批次 | 把失败的变更拆到单独批次 |
| PHZ 里没有的公网名称在 VPC 内 NXDOMAIN | PHZ 对整个域名有权限 | ADVANCED 级 + Public DNS fallback，或复制记录（apex 和通配符不回退） |
| 本地无法解析 PHZ | 未建 Inbound 端点、直接转发到 +2 地址、发了权威查询 | 用 Inbound 端点，只发递归查询，安全组与 NACL 放行 53 |
| 转发规则不生效 | DHCP 选项指定了自定义 DNS（不到 .2），或误以为 PHZ 优先于规则 | VPC DNS 用 AmazonProvidedDNS；按域名最具体的规则胜出；规则会覆盖 PHZ |
| Resolver 端点吞吐低 | 安全组连接跟踪、单 AZ、ENI 少 | 使用 untracked connections、分散到多 AZ、增加 ENI |
| `us-east-1` 故障时改不了记录 | Route 53 控制面在 `us-east-1` | 提前开启 Accelerated Recovery；手动切换用 ARC routing control |
| 开启 DNSSEC 后 SERVFAIL | 父区 DS 不一致、KSK 所用 KMS 密钥被禁用或缺权限 | 查 `get-dnssec` 与 KMS 密钥状态；看 `DNSSECKeySigningKeysNeedingAction` 告警 |
| 健康检查不健康但应用正常 | 安全组挡住检查器、Host 或路径错、字符串在 5,120 字节之外 | 修正路径、Host、字符串；放行检查器 IP |
| TTL 调到 5 秒仍连旧 IP | JVM 30 秒缓存、连接池、客户端缓存 | 用 `java.security` 或 `Security.setProperty` 设 `networkaddress.cache.ttl`；缩短连接寿命 |

### 6.4 12 项实践检查清单

1. apex 与 `www` 是否都建了 **A 和 AAAA** Alias（费用与 IPv6）。
2. 带健康检查的记录 TTL 是否 **≤ 60 秒**，Weighted 组内 TTL 是否全部相同。
3. 每条记录是否都有健康检查，Alias 是否 `EvaluateTargetHealth = Yes`（ELB 系）。
4. 是否用 `TTL + (间隔 × 阈值)` 计算并记录故障切换时间，且把解析器、JVM、连接缓存都算进去。
5. 是否理解 fail-open 与 18% 规则，全部宕机时应用是否返回 503。
6. 若是主备容灾，是否用 **ARC routing control + safety rule** 另建了手动切换路径。
7. 是否了解 `us-east-1` 控制面依赖，并启用了 **Accelerated Recovery**（公有区）或 ARC。
8. 是否知道 PHZ 对整个域名有权限，并在需要时启用 **ADVANCED + Public DNS fallback** 或复制记录。
9. 混合 DNS 是否使用 **Inbound/Outbound 端点（≥ 2 AZ）**，没有直接转发到 VPC +2 地址、没有发权威查询；是否需要 DoH、DNS64、IPv6 转发已确认。
10. **DNS Firewall**（Foundational，必要时 Advanced、Automated Allowlists）是否从 ALERT 开始再升到 BLOCK。
11. 是否用 **Change Guardrails、Record set protection、Change History** 防止误删，并把 `DeleteResourceRecordSetProtections` 权限降到最低。
12. 查询日志（公有区在 `us-east-1` 的 CloudWatch Logs，VPC 用 Resolver 查询日志）与健康检查、DNSSEC 告警是否都接入了 CloudWatch。

### 6.5 结语

让 Route 53 变难的不是功能，而是默认值——没有健康检查的记录永远健康、全部宕机就全部当作健康（fail-open）、PHZ 对整个域名有权限、控制面只在 `us-east-1`，还有 JVM 的 30 秒缓存。弄懂这五个默认值，2026 年新增的 AZ-affinity、Change Guardrails、Public DNS fallback、Record set protection 与 Accelerated Recovery 该用在哪里，就自然清楚了。

DNS 前面的 CDN 与源站安全见[CloudFront 实战设计](/zh/posts/aws-cloudfront-caching-oac-edge-functions-design/)，API Gateway 自定义域名见[API Gateway 实战设计](/zh/posts/aws-api-gateway-http-rest-authorizer-throttling-design/)，Resolver 端点所在的 VPC、NAT 与 PrivateLink 见[AWS VPC 网络设计](/zh/posts/aws-vpc-nat-gateway-privatelink-networking-design/)，用 IAM 收窄记录保护权限见[AWS IAM 最小权限设计](/zh/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)。
