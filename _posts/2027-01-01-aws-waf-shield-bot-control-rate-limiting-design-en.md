---
layout: post
title: "AWS WAF and Shield in Production — Feb 2027 Simplified Pricing, Rate-Based Rules, Bot/AI Security, and Anti-DDoS"
summary: "AWS WAF and Shield in production: Feb 2027 simplified pricing, WCU and body limits, rate-based rules, Bot/API/AI Security, Anti-DDoS, and logging design."
image: /img/og/aws-waf-shield-bot-control-rate-limiting-design-en.png
image_alt: "AWS WAF and Shield in Production — Feb 2027 Simplified Pricing, Rate-Based Rules, Bot/AI Security, and Anti-DDoS"
category: Dev
lang: en
ref: aws-waf-shield-bot-control-rate-limiting-design
permalink: /en/posts/aws-waf-shield-bot-control-rate-limiting-design/
---

<dl class="facts">
  <div><dt>Resource / mo</dt><dd>$7.30</dd></div>
  <div><dt>Base / 1M</dt><dd>$0.60</dd></div>
  <div><dt>Premium / 1M</dt><dd>$5.60</dd></div>
  <div><dt>Included WCUs</dt><dd>2,500</dd></div>
</dl>

AWS WAF looks like a firewall by name, but in production you end up dealing with two questions that are not about a rule list. Where does this request stop, and what does it cost? The same request can cost nothing or skip the premium fee when an earlier rule stops it, and moving a premium rule group to the front instead of the back can multiply the monthly bill.

On November 23, 2026, AWS announced **AWS WAF simplified pricing**. The new model, effective for usage from February 1, 2027, removes charges for web ACLs, rules, rule groups, capacity, body inspection, CAPTCHA, and Challenge, and bills three dimensions instead: **protected resources, base requests, and premium requests**. On the same day, the **API Security** and **AI Security** managed rule groups and the API Gateway **API Portal** reached general availability. Earlier, in June 2025, the **Anti-DDoS managed rule group (Anti-DDoS AMR)** launched; on June 15, 2026, **AI traffic monetization** arrived, returning HTTP 402 to AI bots; and AWS Shield Advanced has been rolling out Anti-DDoS AMR since July 27, 2026, with its legacy L7 automatic mitigation scheduled to end on **January 29, 2027**.

This post walks through the design decisions in the order you meet them, checked against the official docs (`docs.aws.amazon.com/waf/`, the pricing page, What's New, and the Security Blog) as of late December 2026 and early January 2027. The new pricing is the same in every Region; the old pricing and Shield Advanced were not, so dollar figures are for US East (N. Virginia, `us-east-1`) unless stated otherwise.

1. The February 2027 pricing change — three dimensions, worked examples, traps
2. Protection packs (web ACLs) and WCUs — evaluation order, capacity budget, body limits
3. Rate-based rules — aggregate keys, evaluation windows, and how they differ from Bot Control
4. Managed rules — Bot Control, Fraud Control, API Security, AI Security
5. AWS Shield and Anti-DDoS AMR — what you buy and what comes free
6. Logging, data protection, observability, troubleshooting, and a 12-item checklist

## 1. The February 1, 2027 pricing change — three dimensions and billing traps

### 1.1 The three fees

For usage from February 1, 2027, the monthly bill is the sum of three items. Your February 2027 bill is the first under the new model, and there is nothing to turn on or migrate.

| Fee | Rate and basis |
|---|---|
| Protected resource | `$0.01` per resource per hour, prorated (about `$7.30` per month at 730 hours) |
| Base request | `$0.60` per 1 million requests AWS WAF inspects, regardless of the action taken |
| Premium request | `$5.00` per 1 million requests a premium rule group inspects, on top of the base fee (`$5.60` total) |

A **protected resource** is any resource associated with a web ACL: a CloudFront distribution, Application Load Balancer, API Gateway REST API stage, AppSync GraphQL API, Cognito user pool, App Runner service, Verified Access instance, or Amplify app. Each CloudFront SaaS Manager multi-tenant distribution and each tenant-overridden WebACL also counts as a separate protected resource. **One web ACL associated with 10 resources counts as 10 protected resources**, and a resource is charged only for the hours it is associated with a web ACL.

Base protection includes all of the following:

- Unlimited web ACLs, rules, and rule groups, including custom rules, rate-based rules, IP sets, and regex pattern sets
- All non-premium AWS Managed Rules rule groups — Core rule set, IP reputation, Known bad inputs, and **Bot Control common level**
- Layer 7 DDoS protection with the **Anti-DDoS managed rule group**
- CAPTCHA and Challenge actions
- Request body inspection at every size the protected resource type supports
- Up to **2,500 WCUs** per web ACL
- 500 MB of CloudWatch Logs (listed as Standard and Infrequent Access) and Vended Logs ingestion per 1 million requests

The premium request fee applies to only five rule groups: **Bot Control targeted level, Fraud Control ATP, Fraud Control ACFP, API Security, and AI Security**. There is no subscription fee, and the `$5.00` applies when at least one premium rule group inspects a request. **The premium fee is charged once per request, no matter how many premium rule groups inspect it.** A request inspected by Bot Control targeted, API Security, and AI Security together still costs `$5.60`.

Conversely, requests that an earlier rule allows or blocks, or that a scope-down statement excludes, are not inspected by the premium rule group and pay no premium fee. A request blocked by a custom rule before it reaches Bot Control costs `$0.60`, not `$5.60`. That is why the docs recommend placing premium rule groups after your other rules and scoping them to the paths they protect, such as login, registration, `/api/*`, or `/v1/chat/*`.

There is one more exclusion: **requests blocked by the DDoS protection managed rule group are not charged as AWS WAF requests**. That is why AWS recommends putting the Anti-DDoS rule group at the top of the rule stack. In Count mode it blocks nothing, so the exclusion does not apply.

### 1.2 Compared with pricing through January 31, 2027

The old pricing applies to usage through January 31, 2027. Comparing the line items that disappear makes the change easy to see.

| Item | Through January 31, 2027 (old) |
|---|---|
| Web ACL | `$5.00` per month, prorated hourly |
| Rule, rule group, managed rule group | `$1.00` per month each, prorated hourly |
| Request | `$0.60` per million, plus `$0.20` per million for each 500 WCUs over 1,500, plus `$0.30` per million for each extra 16 KB over the default body limit |
| CAPTCHA, Challenge | `$0.40` per 1,000 CAPTCHA attempts; `$0.40` per million Challenge responses |
| Bot Control Common | `$10.00` per month per web ACL, plus `$1.00` per million (first 10 million free) |
| Bot Control Targeted | `$10.00` per month per web ACL, plus `$10.00` per million (first 1 million free; includes Common) |
| Fraud Control ATP, ACFP | `$10.00` per month per web ACL per rule group, plus `$1,000` per million for the first 2 million, then `$700` for the next 3 million, `$400` for the next 10 million, `$200` for the next 15 million, `$50` for the next 10 million |
| API and AI Security | `$5.00` per million on top of base (no subscription) |
| AWS Marketplace managed rule groups | Seller's separate fees |

It is not only the price list that changes; your habits do too. Before, one more web ACL cost `$5` a month, one more rule `$1`, and going past 1,500 WCUs added a per-request surcharge. Now **the number of resources drives the bill**, and rules, capacity, and body size do not change the request rate. Instead, the share of traffic that reaches premium rules is the cost.

### 1.3 Worked examples and traps

These use the official pricing page examples (730-hour month).

| Scenario | Monthly cost |
|---|---|
| One ALB, 20 million requests a month, one web ACL | `$7.30 + $12.00 = $19.30` |
| One web ACL shared by 50 ALBs, 2 million requests a month | `$7.30 × 50 + $1.20 = $366.20` |
| Three web ACLs (one resource each), 35 million requests, Bot Control targeted inspects all | `$21.90 + $21.00 + $175.00 = $217.90` |
| Same traffic, earlier rules handle 80% and targeted inspects 20% | `$21.90 + $21.00 + $35.00 = $77.90` |
| 40 million requests, premium inspects only 3.2 million to login (ATP) and registration (ACFP) | `$7.30 + $24.00 + $16.00 = $47.30` |
| 50 million requests, base fee only (no premium) | `$7.30 + $30.00 = $37.30` |

Here are the places people get the estimate wrong.

- **Not counting resources throws off the estimate.** Ten ALBs behind one web ACL are still 10 protected resources. If CloudFront sits in front and the origin ALB only accepts traffic from CloudFront, associating the web ACL with CloudFront alone reduces the resource count. The Shield Advanced docs make the same point: when an ELB behind CloudFront receives only CloudFront traffic, you only need to protect CloudFront.
- **The premium fee applies only to inspected requests.** Bot Control targeted on all traffic puts every request at `$5.60`. Sending only the 20% that still needs targeted inspection lands around `$77.90`.
- **Scope-down trims both cost and accuracy.** API Security excludes traffic outside its scope-down from baseline learning too, so the docs stress scoping to every endpoint you want to protect rather than sampling them.
- **WCUs and body size no longer change the price.** Up to 2,500 WCUs are included; above that you request a Service Quotas increase and the per-request price stays the same. Raising the body limit to 64 KB adds no request fee.
- **The 500 MB of logs is "per 1 million requests".** Logging more than that still incurs CloudWatch Logs, S3, or Firehose destination charges. Before February 2027, log charges were separate from WAF charges entirely.
- **Marketplace managed rule groups and AI traffic monetization are outside this.** Marketplace rules add the seller's own fees, and AI traffic monetization costs nothing extra but works only on web ACLs associated with CloudFront.

### 1.4 Shield Advanced and CloudFront flat-rate plans stay put

Two areas are easy to confuse with the pricing change.

- **Shield Advanced customers keep their pricing and entitlements.** For Shield-protected resources, up to 1,500 WCUs per web ACL and up to **50 billion AWS WAF requests per month** (across the payer ID organization) stay included, as does the DDoS protection managed rule group. Only premium requests are added: Common Bots carries a subscription fee plus `$1.00` per million; Targeted Bots a subscription fee plus `$10.00` per million; AI and API Security `$5.00` per million.
- **CloudFront flat-rate pricing plans** include AWS WAF at a fixed monthly price. If you protect many CloudFront distributions with modest traffic, compare a flat-rate plan, the pricing page suggests. The CloudFront post covers the plans' WAF rule counts and Web ACL constraints.
- **AI traffic monetization** is available to AWS WAF customers at no additional charge. It works only on web ACLs associated with CloudFront and requires Bot Control (Common or Targeted) to be enabled.

```mermaid
flowchart TB
  T["35M requests/mo"] --> R{"Premium share"}
  R -->|"100%"| X["All inspected: $217.90"]
  R -->|"20%"| Y["20% inspected: $77.90"]
  X --> Z["Trim share with earlier rules"]
  Y --> Z
```

### 1.5 Billing inventory commands

Before the change, count how many web ACLs you have, how many resources are attached, and where premium rules sit. Run this across accounts if you have more than one.

```bash
# Web ACLs per Region (CloudFront global web ACLs are listed in us-east-1)
aws wafv2 list-web-acls --scope REGIONAL --region us-east-1 \
  --query 'WebACLs[].[Name,ARN]' --output table

# Resources associated with a web ACL -> protected resource fee ($0.01/hour each)
aws wafv2 list-resources-for-web-acl \
  --web-acl-arn arn:aws:wafv2:us-east-1:111122223333:regional/webacl/prod-edge/EXAMPLE1 \
  --query 'ResourceArns' --output json

# Inspect WCU and rule composition
aws wafv2 get-web-acl --name prod-edge --scope REGIONAL \
  --id EXAMPLE1 --region us-east-1 \
  --query 'WebACL.{Capacity:Capacity, Rules:Rules[].{Name:Name,Priority:Priority,Statement:Statement.ManagedRuleGroupStatement.Name}}'
```

For CloudFront global web ACLs use `--scope CLOUDFRONT --region us-east-1`. Shield Advanced's `$3,000` monthly fee, data transfer out charges, one-year commitment, and Business or Enterprise Support requirement come up in section 5.

## 2. Protection packs (web ACLs) and WCUs — evaluation order, capacity budget, body limits

### 2.1 Rules run in priority order and stop at a terminating action

The official docs now call a web ACL a **protection pack (web ACL)**. That is not just a rename; the "protection bundle" view matches the new pricing model. Rules and rule groups inside a web ACL are evaluated from the **lowest priority number**.

- A terminating action (`Block`, `Allow`, `CAPTCHA`, `Challenge`) ends evaluation for the request. `Count` records the match and moves on.
- When a rule inside a managed rule group takes a terminating action, the rest of that group and the rules after it in the web ACL are not evaluated. A rule overridden to Count in a rule group is recorded as matched but continues.
- **Labels** added by earlier rules are visible to later rules. Bot Control adds labels such as `awswaf:managed:aws:bot-control:bot:category:...`, which a later label match rule or the `LabelNamespace` key of a rate-based rule can use.
- Requests that match no rule receive the web ACL's **default action** (Allow or Block).

The recommended production order is: (1) essential Allow rules (allowlisted IPs, health-check paths); (2) the **Anti-DDoS rule group**; (3) custom IP block and allow rules; (4) rate-based rules; (5) baseline rules such as Core rule set, Known bad inputs, and IP reputation; (6) premium rules — Bot Control, Fraud Control, API Security, AI Security — scoped down by path. Anti-DDoS goes at the top so it observes as much traffic as possible for its baseline; premium rules go at the back for cost.

```mermaid
flowchart TB
  REQ["Client request"] --> ALLOW["Allow IP and path rules"]
  ALLOW -->|"Allow"| ORG["Origin"]
  ALLOW --> ADD["Anti-DDoS group"]
  ADD -->|"Block"| B403["403 blocked"]
  ADD --> RB["Rate-based rules"]
  RB -->|"Over limit"| B429["429 blocked"]
  RB --> BASE["Core and IP reputation"]
  BASE --> PREM["Bot, API, AI rules"]
  PREM --> ORG
  PREM -->|"Block"| B403
```

### 2.2 WCU budget — 5,000 is the limit, 2,500 is included

WCUs (web ACL capacity units) measure the operating resources a rule or rule group consumes. Default quotas per account per Region include 100 web ACLs, 100 rule groups, 100 IP sets, and 10 regex pattern sets; requests per second per web ACL default to 100,000 (CloudFront sets its own limit). **The WCU ceiling of 5,000 per web ACL or rule group is fixed** and cannot be raised.

| Rule or rule group | WCUs |
|---|---|
| Core rule set (`AWSManagedRulesCommonRuleSet`) | 700 |
| Known bad inputs (`AWSManagedRulesKnownBadInputsRuleSet`) | 200 |
| Admin protection | 100 |
| Amazon IP reputation list | 25 |
| Anonymous IP list | 50 |
| Bot Control (`AWSManagedRulesBotControlRuleSet`) | 50 |
| Fraud Control ATP / ACFP | 50&nbsp;each |
| Anti-DDoS (`AWSManagedRulesAntiDDoSRuleSet`) | 50 |
| API Security (`AWSManagedRulesAPISecurityRuleSet`) | 500 |
| AI Security (`AWSManagedRulesAISecurityRuleSet`) | 400 |
| Rate-based rule | 2+30/key |

For example, Core 700 + Known bad inputs 200 + IP reputation 25 + Anonymous IP 50 + Bot Control 50 + Anti-DDoS 50 + two rate-based rules (two custom keys each, 62 × 2) + ATP 50 + API Security 500 + AI Security 400 comes to about 2,150 WCUs. That fits in the 2,500 included, but custom rules and regex matching push it past 2,500 quickly. Under the new pricing you can request a Service Quotas increase beyond 2,500 without paying a higher request rate, but the 5,000 hard ceiling remains.

Two quirks matter when budgeting. **A rule group's capacity is set at creation and cannot be changed**, so leave headroom for rules you plan to add. And the WCUs a rule group uses in a web ACL are **the fixed capacity you assigned at creation**, not the sum of its rules. Use the `CheckCapacity` API to estimate a rule list before you build it.

```bash
aws wafv2 check-capacity --scope REGIONAL --region us-east-1 \
  --rules file://waf-rules.json --cli-binary-format raw-in-base64-out
```

### 2.3 Body inspection limits — 8 KB or 16 KB default, 64 KB max

AWS WAF does not see the whole request. The host service forwards only up to a limit.

| Resource | Default → maximum |
|---|---|
| AppSync | 8&nbsp;KB&nbsp;(fixed) |
| Application Load Balancer | 8&nbsp;→&nbsp;64&nbsp;KB |
| CloudFront, API Gateway REST, Cognito, App Runner, Verified Access, AgentCore Gateway, ELB for Envoy | 16&nbsp;→&nbsp;64&nbsp;KB |
| Headers / cookies | 8&nbsp;KB,&nbsp;200&nbsp;items |

- **Step sizes**: ALB offers 8, 16, 32, 48, and 64 KB; the other types offer 16, 32, 48, and 64 KB. Headers and cookies are capped at 8 KB and 200 items, and a single-header match inspects the full header value without those limits.
- **gRPC traffic ignores request body inspection rules.** Even with body rules enabled on a CloudFront or ALB web ACL, gRPC requests skip them; all other rules still apply.
- **Oversize handling** is chosen per rule statement: `Continue` (inspect what fits and continue), `Match` (treat as matching), or `No match` (treat as not matching). The console requires a choice; the API and CLI default to `Continue`. Using `Match` on a Block rule blocks oversize requests.
- ALB HTTP/2 target groups have a **WAF HTTP/2 traffic inspection behavior** setting. `Inspect immediately` is the default; for standard request-response apps, `Inspect after sufficient data` is recommended. Keep `Inspect immediately` for bidirectional streaming where clients expect a response before finishing the request.

```hcl
resource "aws_wafv2_web_acl" "edge" {
  name  = "prod-edge"
  scope = "CLOUDFRONT"

  default_action { allow {} }

  # Raise body inspection to 64KB (no extra request fee from Feb 2027)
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
          name = "SizeRestrictions_BODY" # allow uploads above 8KB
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

A `rule_action_override` without `action_to_use` overrides the rule to Count. Overriding Core rule set's `SizeRestrictions_BODY` (which blocks bodies over 8 KB) to Count, as above, lets large JSON payloads and uploads through once the body limit is raised to 64 KB.

### 2.4 Other quotas that bite

- 200 characters per string match or regex pattern; 10 text transformations per rule statement; 10,000 CIDRs per IP set
- 4 KB per custom response body definition; 50 KB combined custom response bodies per web ACL or rule group; 10 custom headers per response
- Up to 100 associations per resource type per web ACL (ALB, API Gateway REST, Cognito, AppSync, App Runner, Verified Access, Amplify, AgentCore Gateway, ELB for Envoy)
- 100 web ACLs and 100 rule groups per account per Region. Calling `ListResourcesForWebACL` heavily across an organization hits the organization quota (6 to 12 calls per second per Region)

## 3. Rate-based rules — aggregate keys, evaluation windows, and how they differ from Bot Control

### 3.1 Limits and behavior

A rate-based rule asks whether requests for the same aggregation instance arrive faster than the limit.

| Item | Value |
|---|---|
| Max rules per web ACL / per rule group | 10 / 4 |
| Minimum limit | 10 (maximum 2,000,000,000) |
| Unique IPs rate limited per rule | 10,000 |
| Evaluation window (`EvaluationWindowSec`) | 60, 120, 300 (default), 600 seconds |
| Check cadence | About every 10 seconds |
| Aggregate key type (`AggregateKeyType`) | `IP`, `FORWARDED_IP`, `CONSTANT`, `CUSTOM_KEYS` |
| Custom aggregate keys | Up to 5, +30 WCUs per key on top of 2 WCUs base |
| Actions | Block, Count, CAPTCHA, Challenge (Allow is not allowed) |

Behaviors that are easy to miss:

- **You cannot nest a rate-based statement** inside another statement such as `NotStatement` or `OrStatement`. Put it directly in the web ACL or a rule group.
- **Requests missing any component of an aggregate key are omitted** from evaluation and handling. A request without the header or cookie you keyed on is not counted and the rule does not apply. `ForwardedIPConfig`'s `FallbackBehavior` (`MATCH`/`NO_MATCH`) decides what happens when the header is present but holds no valid IP; if the header is absent, the rule does not apply at all.
- **Changing rule settings resets the counts.** Changing the limit, keys, or window on a rule in use can pause rate limiting for up to a minute, so plan deployments around it.
- **Mitigation lag is usually 30 to 50 seconds**, up to several minutes per the docs' comparison, on top of the ~10-second check cadence.
- **CAPTCHA and Challenge let requests with a valid token through.** Even while rate limiting is active, a request with a valid unexpired token is treated like Count and continues evaluation. That is what lets browsers keep working while bots are blocked.
- **IP-only or forwarded-IP-only rules** can list the IPs currently being rate limited through `GetRateBasedStatementManagedKeys`. The API is not available for custom key combinations.

### 3.2 Aggregate keys

`CUSTOM_KEYS` accepts the following keys. If you specify `IP` or `ForwardedIP` as a custom key, you must pair it with at least one other key (for IP alone, use the `IP` or `FORWARDED_IP` aggregate type).

| Key | Aggregates by |
|---|---|
| `IP` / `ForwardedIP` | Source IP / first IP in the specified header |
| `Header` / `Cookie` | Value of the named header or cookie |
| `QueryArgument` / `QueryString` | Value of the named query argument / the whole query string |
| `UriPath` / `HTTPMethod` | URI path / HTTP method |
| `JA3Fingerprint`, `JA4Fingerprint` | TLS fingerprint |
| `LabelNamespace` | Label names added by earlier rules, by namespace |
| `ASN` | Autonomous system number of the source or forwarded IP |
| `CONSTANT` (aggregate type) | All requests matching the scope-down as one instance |

Use `JA3Fingerprint` and `JA4Fingerprint` to group distributed bots that rotate source IPs, and `ASN` to group a cloud provider's ranges. `LabelNamespace` combines with Bot Control labels, letting you write rules such as "rate limit only requests labeled as unverified bots, per session".

### 3.3 CUSTOM_KEYS example — limit the login path by IP and path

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

Use `ForwardedIPConfig` behind ALB or CloudFront so you aggregate on the real client IP from `X-Forwarded-For`. Make sure the front proxy overwrites that header; otherwise clients can spoof it. CloudFront exposes the client IP in the `CloudFront-Viewer-Address` header.

### 3.4 Patterns that work

- **Login and registration: narrow, IP plus path.** Around 30 requests per 5 minutes per IP, returning `429` with `Retry-After`. Account-targeted attacks that rotate IPs belong to Fraud Control ATP.
- **Search and list APIs: key on an API key or path argument.** `Header` (`x-api-key`) plus `UriPath` separates clients behind a shared corporate NAT.
- **Count first, watch labels and logs.** Set a limit from the P99 of normal traffic, run in Count with labels to CloudWatch metrics, then move to Block.
- **One IP rule does not stop a botnet.** IP-based rate limiting tops out at 10,000 IPs per rule, so hand distributed attacks to Bot Control targeted's token-based limits or Anti-DDoS AMR.

### 3.5 Rate-based rules vs Bot Control targeted

Condensed from the docs' comparison table:

| Item | Rate-based rule · Bot Control targeted |
|---|---|
| Baseline | Rate-based: none. Bot Control: dynamic threshold from the last five minutes |
| Mitigation lag | Rate-based: usually 30-50 seconds, up to minutes. Bot Control: usually under 10 seconds |
| Targets | Rate-based: configurable (IP, header, path). Bot Control: IP addresses and client sessions |
| Low-volume detection | Rate-based: as low as 10 requests. Bot Control: suited to slow scrapers and client patterns |
| Threshold tuning | Rate-based: yes. Bot Control: no |
| Default action | Rate-based: Block in the console (API requires a choice). Bot Control: Challenge for token absent, CAPTCHA for high-volume sessions |
| Distributed attacks | Rate-based: 10,000 IPs per rule. Bot Control: 50,000 total across IPs and tokens |
| Pricing | Rate-based: included in the base request fee. Bot Control targeted: premium request fee |

## 4. Managed rules — Bot Control, Fraud Control, API Security, AI Security

### 4.1 Which rule group to pick

| Rule group | WCUs and pricing |
|---|---|
| Core rule set, Known bad inputs, Admin protection | 700, 200, 100; included in base |
| Amazon IP reputation, Anonymous IP list | 25, 50; included in base |
| Bot Control Common | 50; included in base |
| Bot Control Targeted | 50; premium request `$5.00` per million |
| Fraud Control ATP, ACFP | 50 each; premium request `$5.00` per million |
| Anti-DDoS | 50; included in base (but blocked requests are not charged as requests) |
| API Security | 500; premium request `$5.00` per million |
| AI Security | 400; premium request `$5.00` per million plus Bedrock Guardrails calls |

### 4.2 Bot Control — Common and Targeted

Bot Control comes at two levels. **Common** uses static request analysis to detect self-identifying bots — scraping frameworks, search engines, automated browsers — labels them, and blocks the ones it cannot verify. **Targeted** includes Common and adds `TGT_` rules: browser interrogation, fingerprinting, behavior heuristics, and machine learning (`TGT_ML_`).

- **Dynamic rate limiting.** Targeted rules that use tokens set a threshold from the last five minutes of traffic and usually act in under 10 seconds. The default action is `Challenge` when the token is absent and `CAPTCHA` for high volume from one client session.
- **Labels.** Bot name (`bot:name:googlebot`), category (`bot:category:search_engine`), organization (`bot:organization:openai`, `bot:vendor:openai`), verification (`bot:verified`, `bot:unverified`), Web Bot Auth results (`web_bot_auth:verified|failed|expired|unknown_bot`), AI bot intent (`bot:intent:train_ai|search|ai_assistant|content_optimization`, version 4.1 and later), and token provenance (`token_provenance:ip_category_mismatch:...`).
- **Separating AI agents.** Intent labels distinguish training crawlers (`train_ai`), search indexers (`search`), assistants and browser agents fetching for a user (`ai_assistant`), and content optimization bots (`content_optimization`). You can allow search crawlers while charging or blocking training crawlers.
- **AI traffic monetization** sits on top of these labels. On a CloudFront web ACL with Bot Control enabled, the `MONETIZE` action returns HTTP `402 Payment Required` with an x402 price manifest (USDC, networks such as Base and Solana) to AI agents without a payment authorization. Human browsers cannot complete that flow, so always combine it with bot labels.

Targeted costs premium fees but catches bots that hide and slow scrapers; Common is inside the base fee. Under the new pricing, start with Common, read the logs, and scope Targeted down by path.

### 4.3 Fraud Control ATP and ACFP — login and registration

- **ATP (Account Takeover Prevention)** takes your login path and the username and password field names, checks credentials against a stolen credential database, and aggregates suspicious logins by IP and client session. On CloudFront it also inspects login responses asynchronously (no added latency, not for HTTP/3) and can block sessions or IPs with too many failures. **It cannot be used with Cognito user pools.**
- **ACFP (Account Creation Fraud Prevention)** targets registration and account creation endpoints, using token-gathered browser and interaction signals, aggregation by IP, session, phone number, and address, and compromised-credential checks to stop fake signups.
- Both are 50 WCUs and support scope-down. Premium request fees (`$5.00` per million) apply, so scope them to login and registration paths.

### 4.4 API Security — JWT structure and behavioral baselines

`AWSManagedRulesAPISecurityRuleSet` (500 WCUs), generally available November 23, 2026, targets API abuse that hides inside legitimate-looking calls: **broken object level authorization (BOLA), authentication attacks such as tampered tokens and credential stuffing, and API reconnaissance and enumeration**.

- **Deterministic rules (single request, no learning)** examine the JWT in the `Authorization` header for `alg: none`, empty signatures, keys or certificate chains embedded in the token, remote key URLs (`jku`), and `kid` injection. They do **not verify signatures**; that stays with your application. Tokens are read only from the `Authorization` header; cookies, bodies, and encrypted tokens are not inspected.
- **Behavioral detections** score a client's activity against a baseline learned per protected resource to find BOLA, enumeration, credential stuffing from the `Authorization` header, and route or parameter fuzzing. A baseline needs about a day of typical traffic and sharpens over one to two weeks. It refreshes at least every 12 hours (sooner on high-traffic resources), and traffic older than about two weeks drops out.
- **Confidence.** Behavioral findings require several independent kinds of evidence. High blocks by default; Medium and Low count. **High confidence requires identifying the caller beyond the IP address** (AWS WAF uses the source IP plus a hash of the `Authorization` header). A client that does not authenticate is identified by IP alone, so its findings never reach High and are never blocked by default.
- **Actor labels.** When an identity trips a detection on any endpoint, an `awswaf:managed:aws:api-security:<stage>:actor_identity:<tier>` label follows that client's later requests for about five minutes (sliding). The `APISecurityActorIdentityHigh` rule blocks every request carrying a high-confidence actor label across the web ACL.
- **Label shapes.** `awswaf:managed:aws:api-security:<stage>:<finding>:<confidence>` for behavioral findings, `<stage>:<check>[:<location>]` for deterministic ones. Stages are `attack`, `recon`, and `warning`; single-request checks such as `attack:alg_none:jwt_header` carry no confidence.
- **Supported resources.** CloudFront, ALB, and API Gateway REST APIs only. REST only — no WebSockets or stream mode. **Not supported in AWS Firewall Manager AWS WAF policies.**
- **API Portal.** The new API Gateway feature (GA November 23, 2026, 32 Regions) inventories APIs behind CloudFront, ALB, and API Gateway from traffic logs and configuration, classifies zombie and shadow APIs, identifies AI endpoints (LLM, MCP, A2A), and consolidates AWS WAF detections on each API's detail page.

Operate it this way: leave behavioral detections in Count until the baseline builds (about a day), review findings, then enforce High only. Scope down to every endpoint you want to protect, not a sample.

### 4.5 AI Security — LLM, MCP, A2A, and Bedrock Guardrails

`AWSManagedRulesAISecurityRuleSet` (400 WCUs, version 1.0) recognizes LLM inference, MCP, and A2A traffic, blocks protocol violations, and, when enabled, assesses content with Amazon Bedrock Guardrails.

**Layer 1 — traffic recognition.** Requests are labeled `traffic:recognized_llm`, `traffic:recognized_mcp`, `traffic:recognized_a2a`, or `traffic:not_recognized`. LLM recognition covers OpenAI (`chat_completions`, `responses`, `completions`, `images_edits`, `images_generations`, `audio_speech`, and more), Anthropic (`messages`, `complete`), Google Gemini, and Ollama inference calls. Embeddings, image variations, and audio transcriptions are recognized but not assessed. **Amazon Bedrock's own runtime APIs (`Converse`, `InvokeModel`) are not recognized**, because Bedrock Guardrails protects them natively; attach a guardrail to those calls directly.

**Layer 2 — protocol compliance.** MCP is recognized at `2025-06-18`, `2025-11-25`, and `2026-07-28` (2024-11-05 and 2025-03-26 are not); A2A only at version 1.0. There are two levels.

| Level | Default action and examples |
|---|---|
| Baseline | **Block.** MCP root is not a JSON object, `Mcp-Method` header disagrees with the body `method`, protocol version mismatch, invalid A2A `role` |
| Strict | **Count.** `jsonrpc` is not `2.0`, missing `method`, `Mcp-Method`, or `Mcp-Name`, a `tools/call` with no name, A2A missing required fields or task id |

**Layer 3 — content assessment (optional).** The rule group requires `ManagedRuleGroupConfigs` with `AWSManagedRulesAISecurityRuleSet.BedrockGuardrails` — exactly one of three members: `Disable` (protocol checks only), `ProtectRequestOnly` (requests), or `ProtectRequestAndResponse` (requests and responses). You supply an IAM role; AWS WAF assumes it to call Bedrock's `InvokeGuardrailChecks` API. There is no guardrail resource to create, and the checks and categories are fixed.

- **Checks and defaults.** Prompt attacks (jailbreak, prompt injection, prompt leakage) at High **block**; content filter (violence, hate, sexual, misconduct, insults) applies to LLM and A2A requests only; sensitive information (passwords, AWS keys, emails, card numbers, nine entity types) applies to responses only, and defaults to Count.
- **Score tiers.** Bedrock scores map to High (0.8 and above), Medium (0.6 and above), Low (above 0), and no finding (0). Sensitive-information results return at most 1,000 entities; beyond that the `response:guardrails:sensitive_information:truncated` label is added.
- **Response inspection caveat.** With `ProtectRequestAndResponse`, an internal error in the response inspection path returns an error response to the client instead of your application's response; rule overrides cannot let responses through. A response-phase Block returns 403 and ignores custom responses, and response-phase labels appear only in CloudWatch metrics, not in your rules or logs.
- **Regions.** Available in US East (N. Virginia), US East (Ohio), US West (Oregon), London, Stockholm, Tokyo, Sydney, and on CloudFront — the Regions where Bedrock offers `InvokeGuardrailChecks`. CloudFront web ACLs send content to the closest supported Region and you cannot choose which. You cannot add it to a Seoul Region web ACL.
- **Cost and failures.** Beyond the `$5.00` per million premium fee, Bedrock charges and quotas apply to your account through your role. Failures add `guardrails:call_failed` (`access_denied`, `throttling`, `service_unavailable`) and count by default; `guardrails:not_assessed` means nothing was sent for assessment. Override `Guardrails_CallFailed` to Block to fail closed.
- **IAM role.** Allow `bedrock:InvokeGuardrailChecks` on `*`; trust `wafv2.amazonaws.com` with `aws:SourceAccount` and `aws:SourceArn` conditions. Callers need `iam:PassRole`, and a role in another account is rejected with `Cross-account pass role is not allowed`.
- **Resources and limits.** CloudFront, ALB, and API Gateway REST only. It assesses the body up to the body inspection limit (8 KB default on ALB, 16 KB on CloudFront and API Gateway, up to 64 KB). Not supported in Firewall Manager.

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
  participant C as Client
  participant W as AWS WAF
  participant B as Bedrock Guardrails
  participant O as LLM/MCP origin
  C->>W: POST /v1/chat/completions
  W->>W: Recognize traffic, check protocol
  W->>B: InvokeGuardrailChecks
  B-->>W: Score (0 to 1)
  W-->>C: 403 block or pass
  W->>O: Forward allowed request
  O-->>W: Response
  W->>B: Inspect response (optional)
```

### 4.6 Start managed rules in Count and pin versions

The docs repeat one procedure: test and tune before production.

- Put the rule group in Count (or override rules to Count) and watch logs, metrics, and sampled requests.
- Override only the rules that misfire and use scope-down to narrow paths.
- Pin a managed rule group to a **static version**. When AWS ships new rules, behavior stays put until you move the version, so you can validate rule changes on your release schedule. New CVEs and bot shifts then wait for your validation cadence, so set a review cadence.
- Premium rules (API Security, AI Security, Bot Control targeted) are fresh releases, so their behavioral detections and false-positive profile may change. Give them a generous Count period.

## 5. AWS Shield and Anti-DDoS AMR — what you buy and what comes free

### 5.1 Shield Standard vs Shield Advanced

| Item | Shield Standard · Shield Advanced |
|---|---|
| Price | Standard free, automatic · Advanced `$3,000` per month per payer account plus data transfer out |
| Commitment and support | Standard none · Advanced one-year commitment; Business or Enterprise Support required |
| Scope | Standard L3/L4 network and transport DDoS · Advanced L3/L4/L7, automatic mitigation, detailed event visibility |
| Protected resources | Standard all AWS resources · Advanced EC2, ELB, CloudFront, Global Accelerator, Route 53 hosted zones |
| Response team | Standard none · Advanced Shield Response Team (SRT), 24/7 |
| Cost protection | Standard none · Advanced DDoS cost protection |
| Included WAF | Standard none · Advanced 1,500 WCUs per protected web ACL, the Anti-DDoS MRG, and up to 50 billion WAF requests per month |

Shield Advanced bills `$3,000` once per payer account per month, plus data transfer out usage (`$0.050` per GB regional, `$0.025` per GB for CloudFront). The subscription renews annually; you can cancel between 30 days and 5 days before the renewal date. Shield Advanced does not include AWS Shield network security director.

### 5.2 The AWS WAF usage included with Shield Advanced

- The included allowance is **50 billion requests per month per payer ID** across the organization; beyond that, requests cost `$0.15` per million. Requests Shield Advanced detects as DDoS do not count toward the 50 billion.
- Included is web ACL, rule, and request pricing for web ACLs up to 1,500 WCUs. Past 1,500 WCUs, the old surcharges apply, such as `$0.20` per million for each extra 500 WCUs (60 billion requests at 2,000 WCUs is `$3,000 + $12,000 = $15,000`).
- Premium rules are not included. Common Bot adds subscription and `$1.00` per million; Targeted Bot subscription and `$10.00`; AI and API Security `$5.00`.

### 5.3 The Anti-DDoS managed rule group

`AWSManagedRulesAntiDDoSRuleSet` (50 WCUs), launched in June 2025, moves L7 DDoS mitigation into a managed rule group. It dropped from the 150 WCUs that Shield Advanced's legacy automatic mitigation consumed to 50 WCUs.

- **Soft mitigation — Challenge.** During an event, `ChallengeAllDuringEvent` (Challenge by default) and `ChallengeDDoSRequests` send silent browser challenges. `ChallengeDDoSRequests` is evaluated only if you override `ChallengeAllDuringEvent` to Count.
- **Hard mitigation — Block.** `DDoSRequests` blocks requests at or above the configured block sensitivity: Low matches only high-suspicion labels, Medium matches medium and high, High matches all three. Block and challenge sensitivity are set independently.
- **Exempt URI regex.** Only clients expecting HTML can handle a Challenge. The regex matches **host plus normalized path** (no scheme or query), so an anchored pattern like `^/api/` never matches; and challenge labels apply only to `GET` requests.
- **Do not use scope-down.** It skews the traffic baseline and weakens event detection. Put the rule group after your Allow rules and before everything else.
- **Labels.** During an event every request gets `awswaf:managed:aws:anti-ddos:event-detected`; suspected participants get `ddos-request` plus `low-suspicion-ddos-request`, `medium-suspicion-ddos-request`, or `high-suspicion-ddos-request`. You can match these in your own rules.
- **Billing.** Shield Advanced includes the rule group up to 50 billion requests per month across the organization. **Blocked DDoS requests drop out of AWS WAF request fees, Anti-DDoS request fees, and Shield Advanced request charges only in Block or Challenge mode.** Leaving it in Count costs you the protection and the billing relief.
- **From February 2027**, requests blocked by the DDoS protection managed rule group are not billed as AWS WAF requests at all.

The Shield Advanced transition dates were revised on September 14, 2026.

| Date | What happens |
|---|---|
| June 2025 | Anti-DDoS managed rule group launched |
| June 15, 2026 | AI traffic monetization launched (CloudFront, Bot Control required) |
| July 27 – August 7, 2026 | Count-mode rollout to eligible Shield Advanced web ACLs with free metrics and labels |
| July 27 – October 24, 2026 | Free evaluation period (auto-enrolled web ACLs exempt from charges) |
| October 25, 2026 | Auto-upgrade starts (moved from October 1). Sensitivity set to Low, challenge disabled |
| July 27, 2026 – January 28, 2027 | Guided migration window |
| January 29, 2027 | Shield Advanced L7 automatic mitigation ends (moved from December 31, 2026) |
| November 23, 2026 | WAF pricing announcement; API Security, AI Security, API Portal GA |
| February 1, 2027 | New WAF pricing effective |

```mermaid
flowchart TB
  A["Public L7 workload"] --> B{"Shield Advanced?"}
  B -->|"No"| C["Shield Standard free"]
  C --> D["Add Anti-DDoS manually"]
  B -->|"Yes"| E["Anti-DDoS included"]
  E --> F["Review sensitivity, challenge"]
  D --> F
  F --> G["Count first, then Block"]
```

### 5.4 How to choose

- Occasional L3/L4 attacks, no need for cost protection or a response team → **Shield Standard plus the WAF Anti-DDoS AMR**.
- Traffic high enough that monthly WAF request fees approach `$3,000`, or you need DDoS cost protection, SRT, and event visibility → **Shield Advanced**. It includes 50 billion WAF requests a month; at 5 billion requests a month the base fee alone is `$3,000`, so above that Shield Advanced can win on cost. Factor in the one-year commitment and Support charges.
- Even with Shield Advanced, premium rules (Bot Control targeted, Fraud Control, API Security, AI Security) bill separately, so keep scope-down in place.

## 6. Logging, data protection, observability, troubleshooting, and a checklist

### 6.1 Logging destinations and setup

Web ACL logs go to a CloudWatch Logs log group, an S3 bucket, or a Firehose delivery stream. The destination name must start with **`aws-waf-logs-`**, and you can associate one destination per web ACL.

- **Region.** The log group must be in the same account and Region as the web ACL. For CloudFront global web ACLs, that is **`us-east-1`**. Log stream names follow `Region_web-acl-name_number`.
- **Permissions.** Enabling logging makes AWS WAF create a resource policy on the log group, a bucket policy on S3, or a service-linked role for Firehose.
- **Pricing.** You pay the destination service (CloudWatch Vended Logs delivery, S3, Firehose). From February 1, 2027, 500 MB of logging per million requests is included in AWS WAF pricing.
- **Visibility.** CloudWatch metrics (`AllowedRequests`, `BlockedRequests`, `CountedRequests`, CAPTCHA and Challenge metrics) and label metrics come alongside logs; sampled requests and the Logging insights tab show recent traffic in the console. Shield Advanced adds the `DDoSAttackRequests` metric and traffic overview dashboards.

### 6.2 Field masking, log filters, and data protection

There are three ways to keep passwords, API keys, and tokens out of WAF logs, and they cover different things.

| Mechanism | Scope and limits |
|---|---|
| Field redaction (`RedactedFields`) | Only `UriPath`, `QueryString`, `SingleHeader`, and `Method`. Values appear as `REDACTED`, including rule match details and rate-based custom key values. **Request bodies cannot be redacted**, and sampling and Security Lake are unaffected |
| Log filtering (`LoggingFilter`) | Keep or drop log records by label and by rule action (`ALLOW`, `BLOCK`, `COUNT`, `CAPTCHA`, `CHALLENGE`, `MONETIZE`, `EXCLUDED_AS_COUNT`). Filters are evaluated top-down; default behavior is KEEP or DROP |
| Data protection (`DataProtectionConfig`) | At the web ACL level it applies to all outputs — logs, sampling, Security Lake, dashboards — or configure it for logging only. `SUBSTITUTION` (`REDACTED`) or `HASH` (SHA-256 of the account number plus the first 64 bytes, Base64). Applies to headers, cookies, query arguments, body, and more |

Hashing produces the same hash for the same value within an account regardless of whether it came from a header, cookie, or query string, which helps tracking but is not encryption or tokenization, the docs warn. Filtering to `BLOCK` only cuts log costs sharply, and you can also keep only requests carrying a label, such as verified bot traffic.

```bash
aws wafv2 put-logging-configuration --logging-configuration '{
  "ResourceArn": "arn:aws:wafv2:us-east-1:111122223333:regional/webacl/prod-edge/EXAMPLE1",
  "LogDestinationConfigs": [
    "arn:aws:logs:us-east-1:111122223333:log-group:aws-waf-logs-prod-edge"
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

This keeps only blocked and challenged requests by setting `DefaultBehavior` to `DROP`. To log everything, set it to `KEEP` or drop the filter. Data protection goes in the web ACL's `DataProtectionConfig` with `Field`, `Action` (`SUBSTITUTION` or `HASH`), `ExcludeRuleMatchDetails`, and `ExcludeRateBasedDetails`.

### 6.3 Seeing through Logs Insights

WAF logs are wide, so counting with Logs Insights is faster. Three queries cover most triage.

```sql
-- 1) Top blocking rules in the last hour
fields @timestamp, terminatingRuleId, httpRequest.clientIp, httpRequest.uri, labels
| filter action = "BLOCK"
| stats count() as blocked by terminatingRuleId
| sort blocked desc
| limit 20

-- 2) Share of requests where managed or premium rules added labels (false positives)
fields @timestamp, terminatingRuleId, action, labels
| filter array_length(labels) > 0
| stats count() as hits by terminatingRuleId, action
| sort hits desc

-- 3) Client IPs caught by a rate-based rule
fields @timestamp, terminatingRuleId, rateBasedRuleList, httpRequest.clientIp, httpRequest.uri
| filter terminatingRuleId = "login-rate"
| stats count() as hits by httpRequest.clientIp
| sort hits desc
| limit 50
```

Put CloudWatch alarms on spikes in `BlockedRequests`, in a rule's `CountedRequests`, on `DDoSAttackRequests` (Shield Advanced), and on label metrics such as `guardrails:call_failed`.

### 6.4 Troubleshooting by symptom

| Symptom | Cause and fix |
|---|---|
| Legitimate requests get 403 | Check the sampled request's `terminatingRuleId` and `ruleMatchDetails`. For a managed rule, override to Count and add a scope-down or label match exception |
| A rule matches nothing | Check rule priority, the default action, and whether a managed rule group is pinned. An earlier Allow rule may already have terminated evaluation |
| Rate-based rule never fires | Requests missing a key component are omitted (header, cookie, query argument). Behind a proxy, check `FORWARDED_IP` and the header. Counts reset for up to a minute after edits; mitigation lags 30-50 seconds |
| Distributed bots dodge the IP limit | IP-based limiting reaches 10,000 IPs. Switch to `JA4Fingerprint` or `ASN` keys, or Bot Control targeted's token-based limits |
| Large JSON or upload gets 413 or 403 | Check Core rule set `SizeRestrictions_BODY` (blocks over 8 KB) and the body limit (ALB 8 KB, CloudFront 16 KB default). Raise to 64 KB via `association_config` and override that rule only |
| Payload attack strings pass through | Bytes beyond the body limit are not inspected. AppSync is fixed at 8 KB and gRPC ignores body rules. Check oversize handling (`Continue` vs `No match`) |
| API clients fail at CAPTCHA or Challenge | Challenge is for browsers; JSON APIs get a 403. Protect APIs with rate-based rules and API Security, and keep Challenge and CAPTCHA for HTML paths |
| Payments, webhooks, or partner integrations break after Bot Control | Non-browser clients and verified bots hit targeted rules. Check `bot:verified` and `bot:category` labels and WBA results, and scope an exception path |
| ATP does not stop login attacks | Login path or username/password field settings are missing, Cognito user pools are unsupported, and response inspection is CloudFront-only. Check `awswaf:managed:aws:atp:` labels in Count logs |
| API Security finds no behavior | The baseline needs about a day, IP-only clients never reach High, and tokens are read only from the `Authorization` header. Check for an over-narrow scope-down and Count mode |
| AI Security does not catch a request | Check `traffic:` labels for unrecognized traffic (Bedrock `Converse` and `InvokeModel`, MCP 2024-11-05 or 2025-03-26, A2A 0.3). Content inspection needs `ManagedRuleGroupConfigs` and an IAM role; it is unavailable in Regions such as Seoul and in Firewall Manager |
| AI Security assesses but passes | By default only High prompt attacks block; everything else counts. `guardrails:call_failed` points to `bedrock:InvokeGuardrailChecks`, the trust policy, or Bedrock quota; `guardrails:not_assessed` points to a non-text or over-limit body |
| Protection felt weaker after the Shield Advanced switch | The October 25, 2026 auto-upgrade set sensitivity to Low and disabled Challenge. Tune block and challenge sensitivity and the exempt URI regex, and do not stay in Count mode |
| No logs appear | Check the `aws-waf-logs-` prefix, same Region as the web ACL (`us-east-1` for CloudFront), the resource policy or service-linked role, and the `DefaultBehavior` of `LoggingFilter` |
| WCU limit exceeded | The web ACL and rule group ceiling is 5,000. Rule group capacity is immutable after creation; run `CheckCapacity`. Request a Service Quotas increase past 2,500 |
| Bill is higher than expected | Check protected resource count (each association costs `$7.30`), the share of traffic premium rules inspect, and whether Anti-DDoS is stuck in Count mode |

### 6.5 A 12-item production checklist

1. Did you count protected resources — each association costs `$7.30` a month — and remove unnecessary ones (e.g. origins behind CloudFront)?
2. Are premium rules (Bot targeted, ATP, ACFP, API Security, AI Security) **after** your other rules with path-level scope-down statements?
3. Is the Anti-DDoS rule group right after Allow rules and ahead of everything else, running in Block or Challenge rather than Count?
4. Did you budget web ACL WCUs (2,500 included, 5,000 hard cap) and set rule group capacity with headroom?
5. Did you raise body inspection limits (ALB 8 KB, CloudFront and API Gateway 16 KB, up to 64 KB) to match uploads and JSON, and check gRPC and AppSync limits?
6. Are rate-based limits and windows set from the P99 of normal traffic, with `FORWARDED_IP` and `FallbackBehavior` correct behind proxies?
7. Can distributed attacks beyond the 10,000-IP limit be handled by Bot Control targeted, Anti-DDoS, or JA4 fingerprints?
8. Did you validate managed rules in Count before moving only the needed rules to Block, and set a version pinning and review cadence?
9. For API Security, do you understand the baseline (about a day), the High-confidence requirement (IP plus `Authorization` hash), and that only the `Authorization` header is inspected?
10. For AI Security, did you check supported Regions, resources, and body limits; the IAM role (`bedrock:InvokeGuardrailChecks`, `wafv2.amazonaws.com` trust, `aws:SourceArn`); `Disable`/`ProtectRequestOnly`/`ProtectRequestAndResponse`; and Bedrock cost and quota?
11. Do you have the logging destination (`aws-waf-logs-`), Region, field redaction and data protection (bodies cannot be redacted), log filters, and CloudWatch alarms (`BlockedRequests`, `DDoSAttackRequests`, `guardrails:call_failed`)?
12. Did you compare Shield Standard and Advanced including cost, commitment, and Support? If you use Shield Advanced, have you noted the January 29 L7 automatic mitigation sunset and the 50-billion-request and 1,500-WCU allowances?

### 6.6 Closing

What makes AWS WAF hard is not rule syntax but that **"where it stops" and "what it costs" are decided by the same order**. The February 2027 pricing change makes that relationship simpler: rules, WCUs, and body size leave the request price, leaving the number of protected resources and the share of traffic that reaches premium rules. So the center of design moves from "how many rules do we turn on" to "which rules should a request pass through".

The CDN and origin protection in front is covered in [CloudFront in production](/en/posts/aws-cloudfront-caching-oac-edge-functions-design/), API authorization and throttling in [API Gateway in production](/en/posts/aws-api-gateway-http-rest-authorizer-throttling-design/), application-level rate limiting in [API rate limiting](/en/posts/api-rate-limiting-design/), JWT validation in [JWT auth and refresh token rotation](/en/posts/jwt-refresh-token-design/), DNS-layer DDoS and health checks in [Route 53 in production](/en/posts/aws-route53-dns-routing-health-checks-resolver-design/), logs, metrics, and alarms in [CloudWatch in production](/en/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/), origin isolation in [AWS VPC networking](/en/posts/aws-vpc-nat-gateway-privatelink-networking-design/), and least privilege for the AI Security role in [AWS IAM least privilege](/en/posts/aws-iam-least-privilege-policy-evaluation-sts-design/).
