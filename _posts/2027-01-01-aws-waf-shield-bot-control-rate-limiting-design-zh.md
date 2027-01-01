---
layout: post
title: "AWS WAF与Shield实战设计：2027年2月新定价、限速规则、Bot与AI安全、Anti-DDoS解析"
summary: "2027年2月1日AWS WAF新定价与2,500 WCU、限速规则、Bot·API·AI Security、Anti-DDoS规则组、Shield Advanced与日志脱敏设计的官方文档整理。"
image: /img/og/aws-waf-shield-bot-control-rate-limiting-design-zh.png
image_alt: "AWS WAF与Shield实战设计：2027年2月新定价、限速规则、Bot与AI安全、Anti-DDoS解析"
category: 开发
lang: zh
ref: aws-waf-shield-bot-control-rate-limiting-design
permalink: /zh/posts/aws-waf-shield-bot-control-rate-limiting-design/
---

<dl class="facts">
  <div><dt>资源(月)</dt><dd>$7.30</dd></div>
  <div><dt>基础 100万</dt><dd>$0.60</dd></div>
  <div><dt>高级 100万</dt><dd>$5.60</dd></div>
  <div><dt>包含WCU</dt><dd>2,500</dd></div>
</dl>

AWS WAF 的名字听起来像防火墙，但在生产环境里真正要回答的不是规则列表，而是两个问题：这个请求在哪条规则结束，以及这个请求要花多少钱。同一个请求，如果被前面的规则拦下，费用可能为零或者不加收高级费用；而高级规则组放在后面还是前面，月账单能差出好几倍。

2026 年 11 月 23 日，AWS 发布了 **AWS WAF simplified pricing**。自 2027 年 2 月 1 日用量起生效的新模型取消了 web ACL、规则、规则组、容量、请求体检查、CAPTCHA 和 Challenge 的费用，改为按三个维度计费：**受保护资源、基础请求、高级请求**。同一天，**API Security** 和 **AI Security** 托管规则组以及 API Gateway 的 **API Portal** 正式发布（GA）。更早的 2025 年 6 月，**Anti-DDoS 托管规则组（Anti-DDoS AMR）** 上线；2026 年 6 月 15 日新增向 AI 机器人返回 402 的 **AI traffic monetization**；AWS Shield Advanced 自 2026 年 7 月 27 日起自动部署 Anti-DDoS AMR，原有 L7 自动缓解将于 **2027 年 1 月 29 日** 停止。

本文依据 2026 年 12 月下旬至 2027 年 1 月初的官方文档（`docs.aws.amazon.com/waf/`、定价页、What's New、Security Blog），按实战设计顺序整理。新定价在所有区域相同，旧定价与 Shield Advanced 各区域不同，因此除特别说明外美元金额按美国东部（弗吉尼亚北部，`us-east-1`）计算。

1. 2027 年 2 月定价调整——三维计费、计算示例与陷阱
2. Protection pack（web ACL）与 WCU——评估顺序、容量预算、请求体检查上限
3. Rate-Based 规则——聚合键、评估窗口、与 Bot Control 的差异
4. 托管规则——Bot Control、Fraud Control、API Security、AI Security
5. AWS Shield 与 Anti-DDoS AMR——买什么、什么免费
6. 日志、数据保护、可观测性、故障排查与 12 项检查清单

## 1. 2027 年 2 月 1 日定价调整——三维计费与计算陷阱

### 1.1 三个计费维度

自 2027 年 2 月 1 日用量起，月账单是三项之和。2027 年 2 月的账单是新定价下的第一张账单，客户无需更改任何设置。

| 计费维度 | 单价与基准 |
|---|---|
| 受保护资源 | 每个资源每小时 `$0.01`（按小时折算，730 小时约 `$7.30`/月） |
| 基础请求 | AWS WAF 检查的每 100 万请求 `$0.60`（与拦截、放行、CAPTCHA 等结果无关） |
| 高级请求 | 高级规则组检查的每 100 万请求 `$5.00`（在基础费之上，合计 `$5.60`） |

**受保护资源** 是与 web ACL 关联的每一个资源：CloudFront 分配、Application Load Balancer、API Gateway REST API 阶段、AppSync GraphQL API、Cognito 用户池、App Runner 服务、Verified Access 实例、Amplify 应用；CloudFront SaaS Manager 的多租户分配以及按租户覆盖的 WebACL 也各算一个独立资源。**一个 web ACL 关联 10 个资源就是 10 个受保护资源**，资源只在与 web ACL 关联的时间内计费。

基础费用包含以下内容：

- web ACL、规则、规则组不限量（含自定义规则、rate-based 规则、IP set、正则模式 set）
- 所有非高级 AWS Managed Rules 规则组——Core rule set、IP reputation、Known bad inputs、**Bot Control common 级别**
- **Anti-DDoS 托管规则组** 的 L7 DDoS 防护
- CAPTCHA 与 Challenge 操作
- 受保护资源类型所支持的最大请求体检查
- 每个 web ACL 最多 **2,500 WCU**
- 每 100 万请求 500 MB 的 CloudWatch Logs（标为 Standard·Infrequent Access）与 Vended Logs 摄取

高级请求费只适用于五个规则组：**Bot Control targeted 级别、Fraud Control ATP、Fraud Control ACFP、API Security、AI Security**。没有订阅费；只要至少一个高级规则组检查了请求就加收 `$5.00`。**无论多少个高级规则组检查同一请求，高级费每个请求只收一次。** Bot Control targeted、API Security、AI Security 全部检查的请求也只收 `$5.60`。

反过来，被前面的规则放行或拦截、或被 scope-down 语句排除的请求，不会被高级规则组检查，因而不收高级费。例如被自定义规则先拦下的请求只需支付 `$0.60`。因此官方文档建议把高级规则组放在其他规则之后，并把范围收窄到登录、注册、`/api/*`、`/v1/chat/*` 等路径。

另一个例外是 **被 DDoS 防护托管规则组拦截的请求**：这类请求不作为 AWS WAF 请求计费，因此建议把 Anti-DDoS 规则组放在规则栈最前面。但 Count 模式下不会拦截，该豁免不适用。

### 1.2 与 2027 年 1 月 31 日前定价的对比

旧定价适用于 2027 年 1 月 31 日前的用量。对照新模型取消的项目就很容易理清。

| 项目 | 截至 2027 年 1 月 31 日（旧） |
|---|---|
| Web ACL | `$5.00`/月（按小时折算） |
| 规则、规则组、托管规则组 | 各 `$1.00`/月（按小时折算） |
| 请求 | 每 100 万 `$0.60` + 超出基础 1,500 WCU 后每 500 WCU 加 `$0.20` + 超出默认请求体上限每 16KB 加 `$0.30` |
| CAPTCHA、Challenge | CAPTCHA 每 1,000 次尝试 `$0.40`；Challenge 每 100 万响应 `$0.40` |
| Bot Control Common | 每个 web ACL `$10.00`/月 + 每 100 万 `$1.00`（前 1,000 万免费） |
| Bot Control Targeted | 每个 web ACL `$10.00`/月 + 每 100 万 `$10.00`（前 100 万免费，含 Common） |
| Fraud Control ATP、ACFP | 每个规则组每个 web ACL `$10.00`/月 + 前 200 万每 100 万 `$1,000`，接下来 300 万 `$700`、1,000 万 `$400`、1,500 万 `$200`、1,000 万 `$50` |
| API 与 AI Security | 每 100 万 `$5.00`（无订阅费，在基础费之上） |
| AWS Marketplace 托管规则组 | 卖家另行收费 |

改变的不只是价目表，还有设计习惯。以前多建一个 web ACL 每月 `$5`，多加一条规则每月 `$1`，WCU 超过 1,500 还有请求加价。现在 **资源数量决定成本**，规则、容量、请求体大小都不再影响请求单价；取而代之的是到达高级规则的流量占比。

### 1.3 计算示例与陷阱

以下与官方定价页示例一致（每月 730 小时）。

| 场景 | 月费用 |
|---|---|
| 1 台 ALB，每月 2,000 万请求，1 个 web ACL | `$7.30 + $12.00 = $19.30` |
| 50 台 ALB 共用一个 web ACL，每月 200 万请求 | `$7.30 × 50 + $1.20 = $366.20` |
| 3 个 web ACL（各 1 个资源）3,500 万请求，Bot Control targeted 检查全部 | `$21.90 + $21.00 + $175.00 = $217.90` |
| 相同流量，前置规则处理 80%，targeted 只检查 20% | `$21.90 + $21.00 + $35.00 = $77.90` |
| 每月 4,000 万请求，仅登录（ATP）与注册（ACFP）页面 320 万请求走高级检查 | `$7.30 + $24.00 + $16.00 = $47.30` |
| 每月 5,000 万请求，仅基础费（无高级） | `$7.30 + $30.00 = $37.30` |

常见的估算偏差：

- **不数资源就会估错。** 50 台 ALB 放在一个 web ACL 里，受保护资源仍是 50 个。反之，把 CloudFront 放在前面并让源站 ALB 只接受 CloudFront 流量，web ACL 只关联 CloudFront 就能减少资源数。Shield Advanced 文档也说明，CloudFront 后面的 ELB 只接收 CloudFront 流量时，只需保护 CloudFront。
- **高级费只对检查过的请求收取。** Bot Control targeted 挂在全部流量上，所有请求都是 `$5.60`；只把需要 targeted 的 20% 送过去，就降到 `$77.90` 左右。
- **scope-down 同时削减成本和准确度。** API Security 也会把 scope-down 之外的流量排除在基线学习之外，因此文档强调要把范围设为所有需要保护的端点，而不是抽样。
- **WCU 和请求体大小不再影响单价。** 2,500 WCU 以内包含，超出可通过 Service Quotas 申请扩容，单价不变；把请求体上限提到 64KB 也不加收请求费。
- **500 MB 日志是“每 100 万请求”。** 如果日志量更大，CloudWatch Logs、S3、Firehose 的目的地费用另计。2027 年 2 月以前，日志费用与 WAF 费用完全分开。
- **Marketplace 托管规则组与 AI traffic monetization 另算。** Marketplace 规则加收卖家费用；AI traffic monetization 不另收费但只在与 CloudFront 关联的 web ACL 上生效。

### 1.4 Shield Advanced 与 CloudFront 固定费率方案不变

容易与此次调价混淆的两块是 Shield Advanced 和 CloudFront。

- **Shield Advanced 客户的价格和权益不变。** 受 Shield 保护的资源继续包含每个 web ACL 最多 1,500 WCU、DDoS 防护托管规则组以及每月最多 **500 亿** AWS WAF 请求（按付款人账号组织合计）。只有高级请求另收：Common Bot 收订阅费加每 100 万 `$1.00`，Targeted Bot 收订阅费加 `$10.00`，AI 与 API Security 每 100 万 `$5.00`。
- **CloudFront 固定费率方案** 以固定月费包含 AWS WAF。如果要用固定套餐保护多个低流量 CloudFront 分配，定价页建议对比固定费率方案。各方案的 WAF 规则数和 Web ACL 限制见 CloudFront 实战设计一文。
- **AI traffic monetization** 对 AWS WAF 客户免费，但只在与 CloudFront 关联的 web ACL 上、且开启 Bot Control（Common 或 Targeted）时生效。

```mermaid
flowchart TB
  T["月3,500万请求"] --> R{"高级规则检查比例"}
  R -->|"100%"| X["全部检查 $217.90"]
  R -->|"20%"| Y["20%检查 $77.90"]
  X --> Z["用前置规则降低比例"]
  Y --> Z
```

### 1.5 计费清点命令

调整前要做的是数清账号里有多少 web ACL、关联了多少资源、高级规则放在哪里。多账号应在组织层面执行。

```bash
# 按区域列出 web ACL（CloudFront 的 global web ACL 在 us-east-1 查询）
aws wafv2 list-web-acls --scope REGIONAL --region ap-northeast-2 \
  --query 'WebACLs[].[Name,ARN]' --output table

# 与 web ACL 关联的资源数 -> 受保护资源费（每小时 $0.01）
aws wafv2 list-resources-for-web-acl \
  --web-acl-arn arn:aws:wafv2:ap-northeast-2:111122223333:regional/webacl/prod-edge/EXAMPLE1 \
  --query 'ResourceArns' --output json

# 查看 web ACL 的 WCU 与规则组成
aws wafv2 get-web-acl --name prod-edge --scope REGIONAL \
  --id EXAMPLE1 --region ap-northeast-2 \
  --query 'WebACL.{Capacity:Capacity, Rules:Rules[].{Name:Name,Priority:Priority,Statement:Statement.ManagedRuleGroupStatement.Name}}'
```

CloudFront 的 global web ACL 用 `--scope CLOUDFRONT --region us-east-1` 查询。Shield Advanced 的每月 `$3,000`、数据传输出站费、一年承诺以及 Business·Enterprise Support 要求放在第 5 章。

## 2. Protection pack（web ACL）与 WCU——评估顺序、容量预算、请求体检查

### 2.1 规则按优先级依次执行，在终止操作处停止

官方文档把 web ACL 称为 **protection pack（web ACL）**。这不只是改名，“保护包”的视角与新定价模型一致。web ACL 内的规则和规则组按 **优先级数字从小到大** 评估。

- 出现 `Block`、`Allow`、`CAPTCHA`、`Challenge` 等终止操作后，该请求的评估结束；`Count` 只记录并继续。
- 托管规则组中的某条规则给出终止操作时，该组剩余规则和 web ACL 后面的规则都不会评估。在规则组里被覆盖为 Count 的规则会记为“匹配但放行”并继续。
- 前面规则添加的 **标签** 可供后面的规则匹配。Bot Control 会添加 `awswaf:managed:aws:bot-control:bot:category:...` 等标签，后面的标签匹配规则或 rate-based 规则的 `LabelNamespace` 键都可以使用。
- 没有匹配任何规则的请求会执行 web ACL 的 **默认操作**（Allow 或 Block）。

生产环境推荐的顺序是：① 必需的 Allow 规则（放行 IP、健康检查路径）；② **Anti-DDoS 规则组**；③ 自定义 IP 拦截和放行；④ rate-based 规则；⑤ Core rule set、Known bad inputs、IP reputation 等基础规则；⑥ Bot Control、Fraud Control、API Security、AI Security 等高级规则（按路径 scope-down）。Anti-DDoS 放最上面是为了让它观察尽可能多的流量建立基线；高级规则放后面是为了成本。

```mermaid
flowchart TB
  REQ["客户端请求"] --> ALLOW["允许IP与路径规则"]
  ALLOW -->|"Allow"| ORG["转发到源站"]
  ALLOW --> ADD["Anti-DDoS规则组"]
  ADD -->|"Block"| B403["403 拦截"]
  ADD --> RB["Rate-Based规则"]
  RB -->|"超限"| B429["429 拦截"]
  RB --> BASE["Core与IP信誉规则"]
  BASE --> PREM["Bot·API·AI规则"]
  PREM --> ORG
  PREM -->|"Block"| B403
```

### 2.2 WCU 预算——5,000 是上限，2,500 是包含容量

WCU（web ACL capacity units）衡量规则和规则组运行所需的资源。每个账号每区域的默认配额为 100 个 web ACL、100 个规则组、100 个 IP set、10 个正则模式 set；每个 web ACL 每秒请求数默认 100,000（CloudFront 由 CloudFront 限制）。**web ACL 与单个规则组的 WCU 上限固定为 5,000**，不能提高。

| 规则或规则组 | WCU |
|---|---|
| Core rule set（`AWSManagedRulesCommonRuleSet`） | 700 |
| Known bad inputs（`AWSManagedRulesKnownBadInputsRuleSet`） | 200 |
| Admin protection | 100 |
| Amazon IP reputation list | 25 |
| Anonymous IP list | 50 |
| Bot Control（`AWSManagedRulesBotControlRuleSet`） | 50 |
| Fraud Control ATP / ACFP | 各&nbsp;50 |
| Anti-DDoS（`AWSManagedRulesAntiDDoSRuleSet`） | 50 |
| API Security（`AWSManagedRulesAPISecurityRuleSet`） | 500 |
| AI Security（`AWSManagedRulesAISecurityRuleSet`） | 400 |
| Rate-Based 规则 | 2+30/键 |

例如 Core 700 + Known bad inputs 200 + IP reputation 25 + Anonymous IP 50 + Bot Control 50 + Anti-DDoS 50 + 两条 rate-based（各 2 个自定义键，62 × 2）+ ATP 50 + API Security 500 + AI Security 400，合计约 2,150 WCU，在包含的 2,500 之内；再加上自定义规则和正则匹配很快会超过 2,500。新定价下超出 2,500 可以通过 Service Quotas 增额，请求单价不变，但 5,000 的硬上限仍在。

做预算时有两点要记住。**自定义规则组的容量在创建时确定，之后不能修改**，所以要为后续要加的规则留出余量。规则组在 web ACL 中占用的 WCU 不是组内规则之和，而是 **创建时指定的容量值**。规则清单的 WCU 可以用 `CheckCapacity` API 预先计算。

```bash
aws wafv2 check-capacity --scope REGIONAL --region ap-northeast-2 \
  --rules file://waf-rules.json --cli-binary-format raw-in-base64-out
```

### 2.3 请求体检查上限——默认 8KB·16KB，最大 64KB

WAF 看不到整个请求，宿主服务转给 WAF 的数据量有上限。

| 资源 | 默认 → 最大 |
|---|---|
| AppSync | 8&nbsp;KB（固定） |
| Application Load Balancer | 8&nbsp;→&nbsp;64&nbsp;KB |
| CloudFront、API Gateway REST、Cognito、App Runner、Verified Access、AgentCore Gateway、ELB for Envoy | 16&nbsp;→&nbsp;64&nbsp;KB |
| 请求头 / Cookie | 8&nbsp;KB·200&nbsp;个 |

- **提升档位**：ALB 为 8·16·32·48·64 KB，CloudFront 等为 16·32·48·64 KB。请求头与 Cookie 上限 8 KB·200 个，指定单个请求头时不受此限制，检查完整值。
- **gRPC 流量忽略请求体检查规则。** 即便在 CloudFront 或 ALB 的 web ACL 上开启了请求体规则，gRPC 请求也不会应用，其他规则照常生效。
- **超限处理** 按规则语句选择 `Continue`（只检查上限内内容并继续）、`Match`（视为匹配）、`No match`（视为不匹配）。控制台必须选择，API 与 CLI 默认为 `Continue`。在 Block 规则上使用 `Match` 会拦截超限请求。
- ALB 的 HTTP/2 目标组新增了 **WAF HTTP/2 流量检查时机** 设置，默认 `Inspect immediately`；对标准请求-响应应用，推荐 `Inspect after sufficient data`；对双向流式应用（客户端在发完请求前就等响应）应保持 `Inspect immediately`。

```hcl
resource "aws_wafv2_web_acl" "edge" {
  name  = "prod-edge"
  scope = "CLOUDFRONT"

  default_action { allow {} }

  # 将请求体检查上限提高到 64KB（2027-02 起不再加收请求费）
  association_config {
    request_body {
      cloudfront {
        default_size_inspection_limit = "KB_64"
      }
      api_gateway {
        default_size_inspection_limit = "KB_64"
      }
      alb {
        default_size_inspection_limit = "KB_64"
      }
    }
  }

  rule {
    name     = "anti-ddos"
    priority = 10
    override_action { none {} }
    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesAntiDDoSRuleSet"
        vendor_name = "AWS"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "anti-ddos"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "aws-core"
    priority = 50
    override_action { none {} }
    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesCommonRuleSet"
        vendor_name = "AWS"
        rule_action_override {
          name = "SizeRestrictions_BODY" # 允许超过 8KB 的上传
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "aws-core"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "login-rate"
    priority = 100
    action {
      block {
        custom_response {
          response_code = 429
          custom_response_body_key = "too-many"
          response_header {
            name  = "Retry-After"
            value = "60"
          }
        }
      }
    }
    statement {
      rate_based_statement {
        limit              = 30
        evaluation_window_sec = 300
        aggregate_key_type = "CUSTOM_KEYS"
        custom_key {
          forwarded_ip { }
        }
        custom_key {
          uri_path { }
        }
        scope_down_statement {
          byte_match_statement {
            search_string         = "/api/login"
            positional_constraint = "EXACTLY"
            field_to_match { uri_path {} }
            text_transformation {
              priority = 0
              type     = "NONE"
            }
          }
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "login-rate"
      sampled_requests_enabled   = true
    }
  }

  custom_response_body {
    key          = "too-many"
    content      = "{\"error\":\"too_many_requests\"}"
    content_type = "APPLICATION_JSON"
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "prod-edge"
    sampled_requests_enabled   = true
  }
}
```

`rule_action_override` 不带 `action_to_use` 时会覆盖为 Count。像上例那样把 Core rule set 的 `SizeRestrictions_BODY`（拦截超过 8KB 的请求体）改成 Count，配合把请求体上限提到 64KB，大 JSON 和文件上传就能正常通过。

### 2.4 其他容易踩到的配额

- 字符串匹配与正则模式 200 字符；每条规则语句 10 个文本转换；每个 IP set 10,000 个 CIDR
- 单个自定义响应体定义 4KB；每个 web ACL 或规则组自定义响应体合计 50KB；每条响应 10 个自定义请求头
- 每个 web ACL 按资源类型各 100 个关联（ALB、API Gateway REST、Cognito、AppSync、App Runner、Verified Access、Amplify、AgentCore Gateway、ELB for Envoy）
- 每个账号每区域 100 个 web ACL、100 个规则组；在组织内频繁调用 `ListResourcesForWebACL` 会撞上组织配额（每区域每秒 6~12 次）

## 3. Rate-Based 规则——聚合键、评估窗口、与 Bot Control 的差异

### 3.1 上限与行为

Rate-Based 规则关注的是同一聚合实例的请求是否超过速率。

| 项目 | 值 |
|---|---|
| 每个 web ACL / 每个规则组最多 | 10 / 4 |
| 最小限值 | 10（最大 20 亿） |
| 每条规则可限速的唯一 IP | 10,000 |
| 评估窗口（`EvaluationWindowSec`） | 60·120·300（默认）·600 秒 |
| 计算频率 | 约每 10 秒 |
| 聚合类型（`AggregateKeyType`） | `IP`、`FORWARDED_IP`、`CONSTANT`、`CUSTOM_KEYS` |
| 自定义聚合键 | 最多 5 个，每个键在基础 2 WCU 上 +30 WCU |
| 操作 | Block、Count、CAPTCHA、Challenge（不能用 Allow） |

容易忽略的行为：

- **不能嵌套 rate-based 语句**于 `NotStatement`、`OrStatement` 等其他语句内，只能直接放在 web ACL 或规则组中。
- **缺少任一聚合键组成的请求会被排除在评估之外。** 比如用请求头键但没有该请求头、用 Forwarded IP 但没有指定请求头的请求不计数，规则也不适用。`ForwardedIPConfig` 的 `FallbackBehavior`（`MATCH`/`NO_MATCH`）决定“请求头存在但读不出 IP”时的处理；请求头本身不存在时规则完全不适用。
- **修改设置会重置计数。** 修改在用规则的限值、聚合键、评估窗口会让限速最多暂停约一分钟，安排变更时考虑进去。
- **生效延迟通常 30~50 秒**，最长可达几分钟（文档对比表），另加约 10 秒的计算周期。
- **CAPTCHA 与 Challenge 对持有效令牌的请求放行。** 即使正在限速，带有效未过期令牌的请求也像 Count 一样继续评估，因此浏览器用户可以继续使用而只挡机器人。
- **只按 IP 或 Forwarded IP 聚合时**，可以通过 `GetRateBasedStatementManagedKeys` 查看当前被限速的 IP 列表；自定义键组合不能使用该 API。

### 3.2 聚合键类型

`CUSTOM_KEYS` 可选以下键。IP 或 Forwarded IP 作为自定义键时必须至少再搭配一个其他键（单独按 IP 用 `IP`·`FORWARDED_IP` 聚合类型）。

| 键 | 聚合单位 |
|---|---|
| `IP` / `ForwardedIP` | 源 IP / 指定请求头中的第一个 IP |
| `Header` / `Cookie` | 指定请求头或 Cookie 的值 |
| `QueryArgument` / `QueryString` | 指定查询参数的值 / 整个查询字符串 |
| `UriPath` / `HTTPMethod` | URI 路径 / HTTP 方法 |
| `JA3Fingerprint`、`JA4Fingerprint` | TLS 指纹 |
| `LabelNamespace` | 前面规则添加的标签名（按命名空间） |
| `ASN` | 源或转发 IP 的自治系统号 |
| `CONSTANT`（聚合类型） | 把匹配 scope-down 的所有请求聚为一个实例 |

`JA3Fingerprint`·`JA4Fingerprint` 用于归并不断更换源 IP 的分布式机器人，`ASN` 用于归并某云厂商的地址段。`LabelNamespace` 可结合 Bot Control 标签，写出“只对带未验证机器人标签的请求按会话限速”这类规则。

### 3.3 CUSTOM_KEYS 示例——登录路径按 IP+路径限速

```json
{
  "Name": "login-rate",
  "Priority": 100,
  "Action": { "Block": {} },
  "Statement": {
    "RateBasedStatement": {
      "Limit": 30,
      "EvaluationWindowSec": 300,
      "AggregateKeyType": "CUSTOM_KEYS",
      "CustomKeys": [
        { "ForwardedIP": {} },
        { "UriPath": {} }
      ],
      "ForwardedIPConfig": {
        "HeaderName": "X-Forwarded-For",
        "FallbackBehavior": "NO_MATCH"
      },
      "ScopeDownStatement": {
        "ByteMatchStatement": {
          "SearchString": "/api/login",
          "FieldToMatch": { "UriPath": {} },
          "TextTransformations": [{ "Priority": 0, "Type": "NONE" }],
          "PositionalConstraint": "EXACTLY"
        }
      }
    }
  }
}
```

`ForwardedIPConfig` 用于 ALB·CloudFront 之后的场景，通过前置代理写入的 `X-Forwarded-For` 按真实客户端 IP 聚合。一定要确认代理会覆盖该请求头，否则客户端可以伪造。CloudFront 通过 `CloudFront-Viewer-Address` 请求头提供客户端 IP。

### 3.4 实战模式

- **登录与注册：IP+路径，范围收窄。** 每个 IP 5 分钟 30 次左右，超限返回 `429` 和 `Retry-After`。更换 IP 针对账号的攻击交给 Fraud Control ATP。
- **搜索与列表 API：按 API 密钥或路径参数。** `Header`（`x-api-key`）+ `UriPath` 可以把共享同一 NAT 出口的多个客户端区分开。
- **先用 Count，用标签和日志观察。** 按正常流量的 P99 设限，在 Count 模式下打标签看 CloudWatch 指标，再升级为 Block。
- **一条 IP 规则挡不住僵尸网络。** 按 IP 限速每条规则最多 10,000 个 IP，分布式攻击交给 Bot Control targeted 的基于令牌的限速或 Anti-DDoS AMR。

### 3.5 Rate-Based 与 Bot Control targeted 对比

根据文档对比表精简如下：

| 项目 | Rate-Based 规则 · Bot Control targeted |
|---|---|
| 基线 | Rate-Based 无历史基线；Bot Control 用最近 5 分钟的动态阈值 |
| 缓解延迟 | Rate-Based 通常 30~50 秒（最长数分钟）；Bot Control 通常不到 10 秒 |
| 目标 | Rate-Based 可配置（IP、请求头、路径等）；Bot Control 为 IP 与客户端会话 |
| 低流量检测 | Rate-Based 最低 10 个请求；Bot Control 适合慢速爬虫等模式 |
| 阈值可调 | Rate-Based 可以；Bot Control 不可以 |
| 默认操作 | Rate-Based 控制台默认 Block（API 必须指定）；Bot Control 无令牌 Challenge、单会话高量 CAPTCHA |
| 分布式攻击 | Rate-Based 每条规则 10,000 个 IP 上限；Bot Control IP 与令牌合计 50,000 |
| 计费 | Rate-Based 包含在基础请求费中；Bot Control targeted 收高级请求费 |

## 4. 托管规则——Bot Control、Fraud Control、API Security、AI Security

### 4.1 规则组选择表

| 规则组 | WCU 与计费 |
|---|---|
| Core rule set、Known bad inputs、Admin protection | 700·200·100，包含在基础费中 |
| Amazon IP reputation、Anonymous IP list | 25·50，包含在基础费中 |
| Bot Control Common | 50，包含在基础费中 |
| Bot Control Targeted | 50，高级请求 `$5.00`/100 万 |
| Fraud Control ATP、ACFP | 各 50，高级请求 `$5.00`/100 万 |
| Anti-DDoS | 50，包含在基础费中（但拦截的请求不计请求费） |
| API Security | 500，高级请求 `$5.00`/100 万 |
| AI Security | 400，高级请求 `$5.00`/100 万 + Bedrock Guardrails 调用费 |

### 4.2 Bot Control——Common 与 Targeted

Bot Control 有两个级别。**Common** 通过静态请求分析识别自我声明的机器人——爬取框架、搜索引擎、自动化浏览器——打标签并拦截无法验证的；**Targeted** 包含 Common，并增加 `TGT_` 前缀规则：浏览器盘问、指纹、行为启发式以及机器学习（`TGT_ML_`）。

- **动态限速。** 使用令牌的 targeted 规则根据最近 5 分钟流量设定阈值，通常在 10 秒内生效。默认动作是无令牌时 `Challenge`，单会话高量时 `CAPTCHA`。
- **标签。** 机器人名称（`bot:name:googlebot`）、类别（`bot:category:search_engine`）、运营方（`bot:organization:openai`、`bot:vendor:openai`）、验证状态（`bot:verified`、`bot:unverified`）、Web Bot Auth 结果（`web_bot_auth:verified|failed|expired|unknown_bot`）、AI 机器人意图（`bot:intent:train_ai|search|ai_assistant|content_optimization`，4.1 版本起）、令牌来源不一致（`token_provenance:ip_category_mismatch:...`）等。
- **区分 AI 代理。** 意图标签可区分训练采集（`train_ai`）、搜索索引（`search`）、代用户抓取的助手与浏览器代理（`ai_assistant`）、内容优化机器人（`content_optimization`），可以放行搜索爬虫而对训练爬虫收费或拦截。
- **AI traffic monetization** 建立在这些标签之上。在开启 Bot Control 的 CloudFront web ACL 上使用 `MONETIZE` 操作，会对没有支付授权的 AI 代理返回 HTTP `402 Payment Required` 和 x402 格式的价格清单（USDC，Base·Solana 等网络）。人类浏览器无法完成该流程，所以必须与机器人标签组合使用。

Targeted 要付高级费，但能抓住隐藏身份的机器人和慢速爬虫；Common 包含在基础费中。新定价下先从 Common 开始看日志，再按路径缩小 Targeted 的范围。

### 4.3 Fraud Control ATP 与 ACFP——登录与注册

- **ATP（Account Takeover Prevention）** 配置登录路径以及用户名、密码字段位置来检查登录请求，与泄露凭据库比对，并按 IP 和客户端会话聚合可疑登录。在 CloudFront 上还会异步检查登录响应（不增加延迟，HTTP/3 除外），可按失败率临时拦截会话或 IP。**不能用于 Cognito 用户池。**
- **ACFP（Account Creation Fraud Prevention）** 针对注册和创建账号端点，利用令牌采集的浏览器与交互信息、按 IP·会话·电话号码·地址聚合，以及泄露凭据比对来阻止虚假注册。
- 两者都是 50 WCU 并支持 scope-down。高级请求费 `$5.00`/100 万适用，因此务必收窄到登录与注册路径。

### 4.4 API Security——JWT 结构与行为基线

2026 年 11 月 23 日正式发布的 `AWSManagedRulesAPISecurityRuleSet`（500 WCU）针对藏在“正常” API 调用里的攻击：**对象级授权绕过（BOLA）、凭据填充与令牌篡改、API 侦察与枚举**。

- **确定性规则（单请求，无需学习）** 检查 `Authorization` 请求头中 JWT 的结构问题：`alg: none`、空签名、令牌中内嵌密钥或证书链、远程密钥 URL（`jku`）、`kid` 注入等。它 **不验证签名本身**——签名验证仍由应用完成。令牌只从 `Authorization` 请求头读取，不看 Cookie、请求体或加密令牌。
- **行为检测** 将客户端活动与按受保护资源学习的基线比较，发现 BOLA、枚举、基于 `Authorization` 请求头的凭据填充、路径与参数模糊测试。基线需要约一天的正常流量，并在 1~2 周内逐步准确；基线至少每 12 小时刷新（高流量资源更快），约两周以前的流量会退出基线。
- **置信度。** 行为发现需要多类独立证据一致。High 默认 Block，Medium 与 Low 默认 Count。**High 置信度要求能在 IP 之外识别客户端**（AWS WAF 用源 IP 加 `Authorization` 请求头哈希识别客户端）。未认证客户端只能按 IP 识别，因此无论多可疑都只能到 Medium，默认不会被拦截。
- **行为者标签。** 一旦某个身份在任一端点触发检测，`awswaf:managed:aws:api-security:<stage>:actor_identity:<tier>` 标签会在约 5 分钟的滑动窗口内跟随该客户端之后的请求。`APISecurityActorIdentityHigh` 规则会在整个 web ACL 上拦截带 High 行为者标签的请求。
- **标签格式。** 行为发现为 `awswaf:managed:aws:api-security:<stage>:<finding>:<confidence>`；确定性规则为 `<stage>:<check>[:<location>]`。stage 为 `attack`、`recon`、`warning`；`attack:alg_none:jwt_header` 这类单请求检查没有 confidence。
- **支持资源。** 仅 CloudFront、ALB、API Gateway REST API；仅 REST，不支持 WebSocket 或流模式。**Firewall Manager 的 AWS WAF 策略不支持。**
- **API Portal。** API Gateway 的新功能（2026-11-23 GA，32 个区域）根据流量日志和配置自动清点 CloudFront·ALB·API Gateway 后面的 API，分类僵尸与影子 API，识别 AI 端点（LLM·MCP·A2A），并把 WAF 检测事件汇总到各 API 详情页。

运营顺序：行为检测先放在 Count，等基线积累（约一天），查看结果后只把 High 调到 Block。用 scope-down 收窄时，要指定所有需要保护的端点，而不是抽样。

### 4.5 AI Security——LLM·MCP·A2A 与 Bedrock Guardrails

`AWSManagedRulesAISecurityRuleSet`（400 WCU，版本 1.0）识别 LLM 推理、MCP、A2A 流量，拦截协议违规；开启配置后用 Amazon Bedrock Guardrails 检查内容。

**第一层——流量识别。** 请求被打上 `traffic:recognized_llm`、`traffic:recognized_mcp`、`traffic:recognized_a2a`、`traffic:not_recognized` 标签。LLM 识别覆盖 OpenAI（`chat_completions`、`responses`、`completions`、`images_edits`、`images_generations`、`audio_speech` 等）、Anthropic（`messages`、`complete`）、Google Gemini、Ollama 的推理调用；嵌入、图像变体、音频转写等只识别不检查。**Amazon Bedrock 自己的运行时 API（`Converse`、`InvokeModel`）不被识别**，因为这些本由 Bedrock Guardrails 保护，应直接挂 guardrail。

**第二层——协议检查。** MCP 识别 `2025-06-18`、`2025-11-25`、`2026-07-28` 版本（不识别 2024-11-05、2025-03-26）；A2A 只识别 1.0 版本。分两个级别。

| 级别 | 默认动作与示例 |
|---|---|
| Baseline | **Block**。MCP 根不是 JSON 对象、`Mcp-Method` 请求头与正文 `method` 不一致、协议版本不一致、A2A `role` 值错误等 |
| Strict | **Count**。`jsonrpc` 不是 `2.0`、缺少 `method`·`Mcp-Method`·`Mcp-Name`、`tools/call` 缺少名称、A2A 缺少必填字段或 task id 等 |

**第三层——内容检查（可选）。** 规则组必须配置 `ManagedRuleGroupConfigs`，其中 `AWSManagedRulesAISecurityRuleSet.BedrockGuardrails` 恰好选择三个成员之一：`Disable`（关闭内容检查，协议检查继续）、`ProtectRequestOnly`（仅请求）、`ProtectRequestAndResponse`（请求与响应）。提供 IAM 角色，AWS WAF 用该角色调用 Bedrock 的 `InvokeGuardrailChecks` API；无需创建 guardrail 资源，检查项与类别固定不可改。

- **检查项与默认动作。** 提示攻击（越狱、提示注入、系统提示泄露）High 默认 **Block**；内容过滤（暴力、仇恨、性、不当行为、侮辱）仅用于 LLM·A2A 请求；敏感信息（密码、AWS 密钥、邮箱、卡号等 9 类）仅用于响应，默认 Count。
- **分数档位。** Bedrock 分数分为 High（0.8 及以上）、Medium（0.6 及以上）、Low（大于 0）、无发现（0）。响应的敏感信息最多返回 1,000 个实体，超出时加 `response:guardrails:sensitive_information:truncated` 标签。
- **响应检查注意。** `ProtectRequestAndResponse` 下响应检查路径若出现内部错误，客户端会收到错误响应而不是应用响应，且无法用规则覆盖放行。响应阶段的 Block 返回 403 并忽略自定义响应；响应阶段标签只出现在 CloudWatch 指标中，不会进入自定义规则与日志。
- **区域。** 仅在弗吉尼亚北部、俄亥俄、俄勒冈、伦敦、斯德哥尔摩、东京、悉尼以及 CloudFront 可用（Bedrock 提供 `InvokeGuardrailChecks` 的区域）。CloudFront web ACL 会把内容发往最近的受支持区域，无法选择。首尔区域 web ACL 不能添加。
- **费用与失败。** 除 `$5.00`/100 万的高级请求费外，AWS WAF 用你的角色调用 Bedrock 产生的费用和配额计入你的账号。调用失败加 `guardrails:call_failed`（`access_denied`、`throttling`、`service_unavailable`），没有可检查内容时加 `guardrails:not_assessed`，默认 Count（放行）。要拦截可把 `Guardrails_CallFailed` 覆盖为 Block。
- **角色策略。** 允许 `bedrock:InvokeGuardrailChecks`（Resource `*`），信任 `wafv2.amazonaws.com` 并加 `aws:SourceAccount`·`aws:SourceArn` 条件；调用方需要 `iam:PassRole`，跨账号角色会被 `Cross-account pass role is not allowed` 拒绝。
- **资源与上限。** 仅 CloudFront、ALB、API Gateway REST；只检查请求体上限内的内容（ALB 默认 8KB，CloudFront·API Gateway 默认 16KB，最高 64KB）。Firewall Manager 不支持。

```json
{
  "Name": "AI-Security",
  "Priority": 200,
  "Statement": {
    "ManagedRuleGroupStatement": {
      "VendorName": "AWS",
      "Name": "AWSManagedRulesAISecurityRuleSet",
      "ManagedRuleGroupConfigs": [
        {
          "AWSManagedRulesAISecurityRuleSet": {
            "BedrockGuardrails": {
              "ProtectRequestAndResponse": {
                "RoleArn": "arn:aws:iam::111122223333:role/AWSWAFAISecurityRole"
              }
            }
          }
        }
      ],
      "ScopeDownStatement": {
        "ByteMatchStatement": {
          "SearchString": "/v1/chat/",
          "FieldToMatch": { "UriPath": {} },
          "TextTransformations": [{ "Priority": 0, "Type": "NONE" }],
          "PositionalConstraint": "STARTS_WITH"
        }
      }
    }
  },
  "OverrideAction": { "None": {} }
}
```

```mermaid
sequenceDiagram
  participant C as 客户端
  participant W as AWS WAF
  participant B as Bedrock Guardrails
  participant O as LLM·MCP源站
  C->>W: POST /v1/chat/completions
  W->>W: 流量识别与协议检查
  W->>B: 调用 InvokeGuardrailChecks
  B-->>W: 返回分数 (0~1)
  W-->>C: 403拦截或放行
  W->>O: 仅转发通过的请求
  O-->>W: 响应
  W->>B: 检查响应 (可选)
```

### 4.6 托管规则先 Count，并固定版本

文档反复强调的流程是“先测试调优再上生产”。

- 先把整个规则组设为 Count（或把规则操作用覆盖设为 Count），观察日志、指标与采样请求。
- 只覆盖误报的规则，用 scope-down 缩小路径。
- 托管规则组可以 **固定版本**（static version）。AWS 发布新规则后，在升级版本之前行为不变，因此可以按发布节奏验证规则变更；代价是对新 CVE 和机器人变化的响应变慢，所以要定好验证周期。
- 高级规则（API Security、AI Security、Bot Control targeted）都是 1.0 版本的新功能，行为检测和误报特征可能变化，Count 观察期要留足。

## 5. AWS Shield 与 Anti-DDoS AMR——买什么、什么免费

### 5.1 Shield Standard 与 Shield Advanced

| 项目 | Shield Standard · Shield Advanced |
|---|---|
| 费用 | Standard 免费（自动启用） · Advanced 每个付款人账号每月 `$3,000` + 数据传输出站费 |
| 承诺与支持 | Standard 无 · Advanced 一年承诺，需要 Business·Enterprise Support |
| 防护层 | Standard L3/L4 网络与传输层 DDoS · Advanced L3/L4/L7、自动缓解、详细事件可见性 |
| 保护资源 | Standard 所有 AWS 资源 · Advanced EC2、ELB、CloudFront、Global Accelerator、Route 53 托管区 |
| 响应团队 | Standard 无 · Advanced Shield Response Team（SRT）7×24 |
| 成本保护 | Standard 无 · Advanced DDoS 成本保护 |
| 包含 WAF | Standard 无 · Advanced 每个受保护 web ACL 1,500 WCU、Anti-DDoS MRG、每月最多 500 亿 WAF 请求 |

Shield Advanced 按付款人账号每月收一次 `$3,000`，另收数据传输出站费（区域内 `$0.050`/GB，CloudFront `$0.025`/GB）。订阅每年自动续费，可在续费日前 30 天到 5 天之间提出取消。Shield Advanced 不包含 AWS Shield network security director。

### 5.2 Shield Advanced 包含的 WAF 用量

- 包含额度为 **整个组织按付款人 ID 每月 500 亿请求**，超出部分每 100 万 `$0.15`。被 Shield Advanced 检测为 DDoS 的请求不计入 500 亿。
- 包含每个 web ACL 最多 1,500 WCU 的 web ACL、规则和请求费用；超过 1,500 WCU 仍按旧的加价，例如每超出 500 WCU 每 100 万加 `$0.20`（600 亿请求、2,000 WCU 即 `$3,000 + $12,000 = $15,000`）。
- 高级规则不包含：Common Bot 收订阅费加每 100 万 `$1.00`；Targeted Bot 收订阅费加 `$10.00`；AI 与 API Security 每 100 万 `$5.00`。

### 5.3 Anti-DDoS 托管规则组

2025 年 6 月上线的 `AWSManagedRulesAntiDDoSRuleSet`（50 WCU）把 L7 DDoS 缓解做成了托管规则组，占用从 Shield Advanced 旧自动缓解的 150 WCU 降到 50 WCU。

- **软缓解——Challenge。** 攻击期间 `ChallengeAllDuringEvent`（默认 Challenge）与 `ChallengeDDoSRequests` 发送无感浏览器挑战。只有把前一条 `ChallengeAllDuringEvent` 覆盖为 Count 时，`ChallengeDDoSRequests` 才会被评估。
- **硬缓解——Block。** `DDoSRequests` 拦截达到所设 Block 敏感度的请求：Low 只匹配 High 可疑标签，Medium 匹配 Medium 与 High，High 三个全匹配。Block 与 Challenge 敏感度分别设置。
- **Challenge 排除 URI。** Challenge 只能由期待 HTML 的客户端处理。正则是匹配 **主机 + 规范化路径**（不含协议与查询），因此 `^/api/` 这类锚定路径开头的模式不会匹配；Challenge 标签只加在 `GET` 请求上。
- **不要用 scope-down。** 它会扭曲流量基线、削弱事件检测。文档建议放在允许规则（Allow）之后、其他所有规则之前。
- **标签。** 事件期间所有请求都有 `awswaf:managed:aws:anti-ddos:event-detected`；疑似参与攻击的还会带 `ddos-request` 以及 `low-suspicion-ddos-request`·`medium-suspicion-ddos-request`·`high-suspicion-ddos-request`。可以用标签匹配规则自行处理。
- **计费。** Shield Advanced 客户按组织合计每月 500 亿以内包含。**只有处于 Block 或 Challenge 模式时**，被拦截的 DDoS 请求才从 AWS WAF 请求费、Anti-DDoS 请求费、Shield Advanced 请求费中排除；停在 Count 模式既没有保护也没有费用减免。
- **2027 年 2 月起**，被 DDoS 防护托管规则组拦截的请求根本不计为 AWS WAF 请求。

Shield Advanced 的切换时间线在 2026 年 9 月 14 日公告中做过调整。

| 日期 | 内容 |
|---|---|
| 2025 年 6 月 | Anti-DDoS 托管规则组发布 |
| 2026 年 6 月 15 日 | AI traffic monetization 发布（需 CloudFront 与 Bot Control） |
| 2026 年 7 月 27 日~8 月 7 日 | 向符合条件的 Shield Advanced web ACL 以 Count 模式部署，提供免费指标与标签 |
| 2026 年 7 月 27 日~10 月 24 日 | 免费评估期（自动登记的 web ACL 免收费用） |
| 2026 年 10 月 25 日 | 自动升级开始（从原定 10 月 1 日推迟），敏感度设 Low、Challenge 关闭 |
| 2026 年 7 月 27 日~2027 年 1 月 28 日 | 引导迁移期 |
| 2027 年 1 月 29 日 | Shield Advanced L7 自动缓解结束（原定 2026 年 12 月 31 日推迟） |
| 2026 年 11 月 23 日 | WAF 定价调整公告，API Security、AI Security、API Portal GA |
| 2027 年 2 月 1 日 | 新 WAF 定价生效 |

```mermaid
flowchart TB
  A["公网L7工作负载"] --> B{"已订阅Shield Advanced"}
  B -->|"否"| C["Shield Standard 免费"]
  C --> D["手动添加Anti-DDoS"]
  B -->|"是"| E["自动包含Anti-DDoS"]
  E --> F["检查敏感度与Challenge设置"]
  D --> F
  F --> G["先Count观察后转Block"]
```

### 5.4 怎么选

- 偶尔有 L3/L4 攻击、不需要成本保护或专职响应团队 → **Shield Standard + WAF Anti-DDoS AMR**。
- 流量大到每月 WAF 请求费接近 `$3,000`，或需要 DDoS 成本保护、SRT、事件可见性 → **Shield Advanced**。它每月包含 500 亿 WAF 请求，仅 WAF 请求费每月就超过 `$3,000`（50 亿请求 × `$0.60`）的规模在成本上可能划算，但要把一年承诺与 Support 费用一起算。
- 即使使用 Shield Advanced，高级规则（Bot Control targeted、Fraud Control、API Security、AI Security）仍单独计费，scope-down 照常适用。

## 6. 日志、数据保护、可观测性、故障排查与检查清单

### 6.1 日志目的地与设置

web ACL 日志发送到 CloudWatch Logs 日志组、S3 桶或 Firehose 传输流之一。目的地名称必须以 **`aws-waf-logs-`** 开头，每个 web ACL 只能关联一个。

- **区域。** 日志组必须与 web ACL 同账号同区域；CloudFront 的 global web ACL 需在 **`us-east-1`** 创建。日志流名称为 `区域_web-acl名称_编号`。
- **权限。** 开启日志后，AWS WAF 会创建 CloudWatch Logs 资源策略、S3 桶策略或 Firehose 服务关联角色。
- **费用。** 收取目的地服务费用（CloudWatch Vended Logs 投递、S3、Firehose）。2027 年 2 月 1 日起，每 100 万请求 500MB 的日志摄取包含在 WAF 费用内。
- **可见性。** 同时提供 CloudWatch 指标（`AllowedRequests`、`BlockedRequests`、`CountedRequests`、CAPTCHA·Challenge 相关指标）与标签指标；控制台的采样请求和 Logging insights 标签页可查看最近请求。Shield Advanced 还提供 `DDoSAttackRequests` 指标和流量概览面板。

### 6.2 字段脱敏、日志过滤、数据保护

让密码、API 密钥、令牌不留在 WAF 日志里的方法有三种，范围不同。

| 手段 | 范围与限制 |
|---|---|
| 字段脱敏（`RedactedFields`） | 仅 `UriPath`、`QueryString`、`SingleHeader`、`Method`；值显示为 `REDACTED`，规则匹配详情与 rate-based 自定义键值也一并脱敏；**不能脱敏请求体**；不影响请求采样和 Security Lake |
| 日志过滤（`LoggingFilter`） | 按标签和规则操作（`ALLOW`·`BLOCK`·`COUNT`·`CAPTCHA`·`CHALLENGE`·`MONETIZE`·`EXCLUDED_AS_COUNT`）保留或丢弃日志；多个过滤器自上而下评估，默认行为为 KEEP 或 DROP |
| 数据保护（`DataProtectionConfig`） | web ACL 级别时作用于日志、采样、Security Lake、面板等所有输出，也可只用于日志；`SUBSTITUTION`（`REDACTED`）或 `HASH`（账号编号加内容前 64 字节的 SHA-256 再 Base64）；作用于请求头、Cookie、查询参数、请求体等指定字段 |

数据保护的哈希在同一账号内相同值无论来自请求头、Cookie 还是查询字符串都会得到同一哈希，便于追踪，但文档提示不要把它当作加密或令牌化使用。用日志过滤只保留 `BLOCK` 可大幅降低日志成本，也可以只保留带标签的请求（例如已验证机器人）。

```bash
aws wafv2 put-logging-configuration --logging-configuration '{
  "ResourceArn": "arn:aws:wafv2:ap-northeast-2:111122223333:regional/webacl/prod-edge/EXAMPLE1",
  "LogDestinationConfigs": [
    "arn:aws:logs:ap-northeast-2:111122223333:log-group:aws-waf-logs-prod-edge"
  ],
  "RedactedFields": [
    { "SingleHeader": { "Name": "cookie" } },
    { "SingleHeader": { "Name": "authorization" } },
    { "QueryString": {} }
  ],
  "LoggingFilter": {
    "Filters": [
      {
        "Behavior": "KEEP",
        "Requirement": "MEETS_ANY",
        "Conditions": [
          { "ActionCondition": { "Action": "BLOCK" } },
          { "ActionCondition": { "Action": "CAPTCHA" } },
          { "ActionCondition": { "Action": "CHALLENGE" } }
        ]
      }
    ],
    "DefaultBehavior": "DROP"
  }
}'
```

上面把 `DefaultBehavior` 设为 `DROP`，只保留拦截与挑战的请求。要分析全部请求，改为 `KEEP` 或去掉过滤。数据保护写在 web ACL 主体的 `DataProtectionConfig` 中，包含 `Field`、`Action`（`SUBSTITUTION` 或 `HASH`）、`ExcludeRuleMatchDetails`、`ExcludeRateBasedDetails`。

### 6.3 用 Logs Insights 查看

WAF 日志字段很多，直接用 Logs Insights 统计更快。常用查询有三个。

```sql
-- 1) 最近 1 小时拦截最多的规则
fields @timestamp, terminatingRuleId, httpRequest.clientIp, httpRequest.uri, labels
| filter action = "BLOCK"
| stats count() as blocked by terminatingRuleId
| sort blocked desc
| limit 20

-- 2) 托管与高级规则打标签的请求占比（检查误报）
fields @timestamp, terminatingRuleId, action, labels
| filter array_length(labels) > 0
| stats count() as hits by terminatingRuleId, action
| sort hits desc

-- 3) 被 rate-based 规则限速的客户端 IP
fields @timestamp, terminatingRuleId, rateBasedRuleList, httpRequest.clientIp, httpRequest.uri
| filter terminatingRuleId = "login-rate"
| stats count() as hits by httpRequest.clientIp
| sort hits desc
| limit 50
```

CloudWatch 告警挂在 `BlockedRequests` 激增、某规则 `CountedRequests` 激增、`DDoSAttackRequests`（Shield Advanced）以及 `guardrails:call_failed` 等标签指标上。

### 6.4 按症状排查

| 症状 | 原因与处理 |
|---|---|
| 正常请求被 403 拦截 | 查看采样请求的 `terminatingRuleId`·`ruleMatchDetails`；托管规则则覆盖为 Count，并通过 scope-down 或标签匹配加例外 |
| 规则没生效 | 检查规则优先级、web ACL 默认操作、托管规则是否固定版本；也看前面的 Allow 规则是否已终止评估 |
| Rate-Based 规则不触发 | 缺少聚合键组成的请求不评估（缺请求头、Cookie、查询参数）；代理后用 `FORWARDED_IP` 并检查请求头；改设置后最多 1 分钟重置计数，生效延迟 30~50 秒 |
| 分布式机器人绕过 IP 上限 | 按 IP 限速每条规则最多 10,000 个 IP；改用 `JA4Fingerprint`·`ASN` 键或 Bot Control targeted 的令牌限速 |
| 大 JSON 或文件上传报 413·403 | 检查 Core rule set 的 `SizeRestrictions_BODY`（拦截超过 8KB）和请求体上限（ALB 8KB、CloudFront 16KB 默认）；用 `association_config` 提到 64KB 并只覆盖该规则 |
| 请求体内的攻击字符串通过了 | 超出请求体上限的部分不检查；AppSync 固定 8KB，gRPC 直接忽略请求体规则；检查超限处理是 `Continue` 还是 `No match` |
| API 客户端卡在 CAPTCHA·Challenge | Challenge 面向浏览器，JSON API 会得到 403；API 用 Rate-Based 与 API Security，Challenge·CAPTCHA 只用于 HTML 路径 |
| 开 Bot Control 后支付·Webhook·合作方集成失败 | 非浏览器客户端或已验证机器人命中 targeted 规则；查看 `bot:verified`·`bot:category` 标签和 WBA 结果，用 scope-down 分出例外路径 |
| ATP 没挡住登录攻击 | 登录路径、用户名字段、密码字段配置缺失；Cognito 用户池不支持；响应检查只支持 CloudFront；在 Count 日志中查看 `awswaf:managed:aws:atp:` 标签 |
| API Security 没有行为检测 | 基线学习需约一天；只按 IP 识别的客户端到不了 High；令牌只检查 `Authorization` 请求头；检查 scope-down 是否过窄、是否在 Count 模式 |
| AI Security 抓不到请求 | 看 `traffic:` 标签是否为未识别流量（Bedrock `Converse`·`InvokeModel`、MCP 2024-11-05·2025-03-26、A2A 0.3）；内容检查需要 `ManagedRuleGroupConfigs` 和 IAM 角色，首尔等未支持区域和 Firewall Manager 不能用 |
| AI Security 检查了却放行 | 默认只有 High 提示攻击 Block，其余 Count；`guardrails:call_failed` 检查角色的 `bedrock:InvokeGuardrailChecks`、信任策略和 Bedrock 配额，`guardrails:not_assessed` 检查请求体是否为可读文本及是否超限 |
| Shield Advanced 切换后拦截变松 | 2026 年 10 月 25 日自动升级以敏感度 Low、Challenge 关闭切换；按应用调整 Block 与 Challenge 敏感度和排除 URI 正则，不要停在 Count |
| 日志看不到 | 检查目的地的 `aws-waf-logs-` 前缀、与 web ACL 同区域（CloudFront 为 `us-east-1`）、资源策略与服务关联角色、`LoggingFilter` 的 `DefaultBehavior` |
| WCU 超限报错 | web ACL 与规则组上限 5,000；规则组容量创建后不可变，用 `CheckCapacity` 预估；超过 2,500 申请 Service Quotas 增额 |
| 费用比预期高 | 先查受保护资源数（每个关联 `$7.30`）、高级规则检查的流量占比、Anti-DDoS 是否在 Count 模式 |

### 6.5 实战检查清单 12 项

1. 数过受保护资源了吗——每个关联每月 `$7.30`，去掉不必要的关联（如 CloudFront 后面的源站）了吗。
2. 高级规则（Bot targeted、ATP、ACFP、API Security、AI Security）放在其他规则 **之后** 并设置了按路径的 scope-down 吗。
3. Anti-DDoS 规则组放在 Allow 规则之后、其他规则之前，并以 Block·Challenge 而不是 Count 运行吗。
4. 算过 web ACL 的 WCU 预算（包含 2,500，上限 5,000）并为规则组容量留了余量吗。
5. 按上传与 JSON 大小调整了请求体检查上限（ALB 8KB、CloudFront·API Gateway 16KB，最高 64KB）吗；gRPC 与 AppSync 的上限也确认了吗。
6. Rate-Based 规则的限值与评估窗口按正常流量 P99 设定，代理后正确配置 `FORWARDED_IP`·`FallbackBehavior` 了吗。
7. 超过 IP 上限（10,000）的分布式攻击是否由 Bot Control targeted、Anti-DDoS 或 JA4 指纹兜住。
8. 所有托管规则都先用 Count 验证、再把需要的规则升到 Block 了吗；定了版本固定与复查周期吗。
9. 对 API Security，了解基线学习（约一天）与 High 置信度条件（IP + `Authorization` 哈希），并已记录它只检查 `Authorization` 请求头吗。
10. 对 AI Security，确认了支持区域、资源、请求体上限；IAM 角色（`bedrock:InvokeGuardrailChecks`、`wafv2.amazonaws.com` 信任、`aws:SourceArn`）；`Disable`/`ProtectRequestOnly`/`ProtectRequestAndResponse` 的选择；以及 Bedrock 费用与配额吗。
11. 日志目的地（`aws-waf-logs-`）、区域、字段脱敏与数据保护（请求体不能脱敏）、日志过滤、CloudWatch 告警（`BlockedRequests`、`DDoSAttackRequests`、`guardrails:call_failed`）都齐了吗。
12. 把 Shield Standard 与 Advanced 连费用、承诺、Support 一起比较后选择了吗；用 Shield Advanced 的话，确认了 1 月 29 日 L7 自动缓解结束以及每月 500 亿请求·1,500 WCU 的包含额度吗。

### 6.6 结语

让 AWS WAF 难的不是规则语法，而是 **“在哪里结束”和“花多少钱”由同一个顺序决定**。2027 年 2 月的定价调整反而把这种关系变简单了——规则、WCU、请求体大小退出请求单价，只剩下受保护资源数量和到达高级规则的流量占比。因此设计的中心也从“要开多少规则”转向“让请求经过哪些规则”。

前端的 CDN 与源站保护见 [CloudFront 实战设计](/zh/posts/aws-cloudfront-caching-oac-edge-functions-design/)，API 网关的授权与限流见 [API Gateway 实战设计](/zh/posts/aws-api-gateway-http-rest-authorizer-throttling-design/)，应用层限流实现见 [API Rate Limiting 实战设计](/zh/posts/api-rate-limiting-design/)，JWT 验证见 [JWT 认证与 Refresh Token Rotation](/zh/posts/jwt-refresh-token-design/)，DNS 层的 DDoS 与健康检查见 [Route 53 实战设计](/zh/posts/aws-route53-dns-routing-health-checks-resolver-design/)，日志、指标与告警见 [CloudWatch 实战设计](/zh/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/)，源站 VPC 隔离见 [AWS VPC 网络设计](/zh/posts/aws-vpc-nat-gateway-privatelink-networking-design/)，AI Security 角色的最小权限见 [AWS IAM 最小权限设计](/zh/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)。
