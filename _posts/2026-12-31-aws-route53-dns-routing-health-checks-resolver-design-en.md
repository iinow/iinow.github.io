---
layout: post
title: "AWS Route 53 in Production — Alias vs CNAME, Routing Policies, Health Checks, ARC, and Resolver"
summary: "Route 53 design guide: alias vs CNAME, routing policies and 2026 AZ-affinity, health checks, ARC, Resolver, DNS Firewall and hosted zone tiers (official docs)."
image: /img/og/aws-route53-dns-routing-health-checks-resolver-design-en.png
image_alt: "AWS Route 53 in Production — Alias vs CNAME, Routing Policies, Health Checks, ARC, and Resolver"
category: Dev
lang: en
ref: aws-route53-dns-routing-health-checks-resolver-design
permalink: /en/posts/aws-route53-dns-routing-health-checks-resolver-design/
---

<dl class="facts">
  <div><dt>Standard per 1M</dt><dd>$0.40</dd></div>
  <div><dt>Alias queries</dt><dd>Free</dd></div>
  <div><dt>AWS health checks</dt><dd>50<small>free</small></dd></div>
  <div><dt>AZ affinity per 1M</dt><dd>$2.40</dd></div>
</dl>

At first glance Route 53 is "the place where you buy a domain and attach one A record". Once you run it in production, the questions pile up quickly. How do you point an apex at an ALB when CNAME is not allowed there? Why does the bill come out almost double after you created only an A record? If a weighted record has weight 0, does traffic really stop? When every health check fails, does Route 53 answer nothing? Why can on-premises DNS not find your private hosted zone? And between late 2025 and late 2026 a surprising amount was added to this service.

On November 26, 2025 **Accelerated Recovery** arrived, letting you keep changing public DNS records even while `us-east-1` is impaired. On March 9, 2026 **Route 53 Global Resolver** reached general availability with anycast DNS in 30 Regions. On April 14 **DNS64** on inbound Resolver endpoints and **IPv6 forwarding** on outbound endpoints opened up. November 2026 brought **Record set protection** (Nov 12), **DNS Firewall Automated Allowlists** and the **Infoblox partner rule preview** (Nov 17), and on November 20 **Advanced Hosted Zones, Change Guardrails, Public DNS fallback and AZ-affinity routing** all landed together.

This post walks through the decisions you meet in order, checked against the official documentation (`docs.aws.amazon.com/Route53/`, the pricing page and What's New) as of December 2026. Dollar amounts are US East (N. Virginia, `us-east-1`) unless stated otherwise.

1. Records and hosted zones — alias vs CNAME, TTL and billing, SOA and negative caching, DNSSEC
2. Routing policies — nine policies compared, weighted/failover pitfalls, 2026 AZ-affinity
3. Health checks, failover and ARC — the 18% rule, fail-open, private endpoint health checks
4. VPC Resolver and private hosted zones — endpoints, Profiles, Global Resolver
5. Security and governance — DNS Firewall, Change Guardrails, hosted zone tiers, record set protection, Accelerated Recovery
6. Client-side DNS caching, troubleshooting and a 12-item checklist

## 1. Records and hosted zones — alias vs CNAME, TTL, SOA and DNSSEC

### 1.1 Alias and CNAME are not the same kind of "alias"

Both point at another name, but their constraints and pricing are opposites. The official comparison, cut down to production terms:

| Item | Alias record | CNAME record |
|---|---|---|
| Can point at | AWS resources (ELB, CloudFront, API Gateway, S3 website endpoint, VPC endpoint, App Runner, AppSync, OpenSearch, Lightsail, Global Accelerator, VPC Lattice) or another record in the same hosted zone (not NS or SOA) | Any DNS name |
| Zone apex (`example.com`) | Allowed. Except an alias at the apex cannot point at a **CNAME record** in the same zone | Not allowed |
| Record type | A or AAAA for AWS resource targets; any type except NS/SOA for same-zone record targets | CNAME |
| TTL | Not settable. AWS resource targets use the target's default (60 s for an ALB); same-zone targets use the target record's TTL | You set it |
| Query billing | A/AAAA aliases to the 11 AWS services below are free; an alias to a non-alias record in the same zone is billed as standard | Billed on every lookup; two queries when pointing at a Route 53 zone name |
| Value refresh | Route 53 tracks the AWS resource's IP changes automatically | Returns only the target name |

An alias is a Route 53 extension, not a DNS standard. When a query arrives, Route 53 returns the **current** address of the target on the spot, so an ELB or CloudFront IP change needs no record edit. For the same reason you cannot set its TTL — it follows the target. An alias to another record in the same zone inherits that record's type and TTL, and can be any type except NS and SOA.

The free alias targets listed on the pricing page are these eleven: Elastic Load Balancing, CloudFront, Elastic Beanstalk, API Gateway, VPC endpoints, S3 website endpoints, App Runner, AppSync, OpenSearch, Lightsail and Global Accelerator. On June 25, 2025 **VPC Lattice service domains** were added (for a Lattice service with a custom domain; `Evaluate target health` is recommended as No).

```mermaid
flowchart TB
  Q["Client A and AAAA lookup"] --> P{"Record type"}
  P -->|"Alias"| D["Answer with AWS resource IP"]
  P -->|"Same-zone Alias"| S["Use target record TTL·value"]
  P -->|"CNAME"| C1["Look up target name again"]
  C1 --> C2["Second query billed"]
  D --> F["ELB and CloudFront"]
  S --> F
```

### 1.2 Billing and TTL pitfalls — create A only and AAAA still bills

Query prices depend on the routing policy. A public hosted zone charges `$0.40` per million standard queries (`$0.20` above one billion a month), latency-based `$0.60` (`$0.30`), geolocation and geoproximity `$0.70` (`$0.35`), IP-based `$0.80` (`$0.40`), and AZ affinity `$2.40` with no volume tier. An alias is still billed in three cases:

- **An alias chain that ends at a non-alias record in the same zone** is billed at standard rates. Alias → alias → ELB, ending at an AWS resource, is free across the chain.
- **The name matches but the type does not** is billed as standard. If you created only an A record and a browser sends AAAA, that query is charged. Modern browsers send both, so even if you do not use IPv6, **creating the AAAA alias too** pays off in both billing and latency.
- **A missing name (NXDOMAIN) and a missing type (NODATA)** are billed as standard queries too. Negative answers cost money.

CNAME is billed on every lookup, and a CNAME pointing at a Route 53 hosted zone name is billed as **two queries**: Route 53 answers with the CNAME name and the resolver then looks that name up again. Pointing at another DNS provider's name is one query from Route 53's side. For the same reason, pointing the apex at `www` with an alias instead of a CNAME bills only the apex query, and if `www` is also an alias it becomes free too.

Three TTL pitfalls show up most:

- Records used with health checks should have a TTL of **60 seconds or less**; the docs recommend it because detection time is `TTL + (interval × threshold)`.
- Weighted records with the same name and type must all share the **same TTL**. If you mix an ELB alias (60 s), set the non-alias records to 60 s as well so the weights behave as intended.
- Since the console and API refuse a TTL on an alias, adding `ttl` in CloudFormation or Terraform fails the deploy.

### 1.3 SOA and negative caching — when a brand-new record returns NXDOMAIN

Route 53 creates an NS record and an SOA record with every public hosted zone. The default looks roughly like this:

```text
ns-2048.awsdns-64.net. hostmaster.example.com. 1 7200 900 1209600 86400
```

The smaller of the last value (MINIMUM, 86,400 s) and the SOA record's own TTL (default **900 s**) is the negative caching time — 15 minutes by default. If you delete a record by mistake and recreate it a minute later, resolvers that looked it up in between will keep answering NXDOMAIN for up to 15 minutes. The reverse also bites: if someone queried the name **before** you created the record, that resolver waits another 15 minutes after the record exists.

- Do not delete and recreate records in a pipeline; change the value with `UPSERT`.
- Create records before traffic can query the name.
- Shortening the negative TTL speeds recovery from typos and deletions, but raises query charges for traffic that keeps asking for non-existent names.

### 1.4 DNSSEC — signing on public zones, validation per VPC

DNSSEC signing is **public hosted zones only**. A private hosted zone cannot have a KSK or signing, and validation inside a VPC is a separate **VPC-level DNSSEC validation** setting.

- **Keys**: each KSK is based on an asymmetric **AWS KMS customer managed key** (`ECC_NIST_P256`, key usage sign and verify, must be in `us-east-1`) whose key policy grants `dnssec-route53.amazonaws.com` the `DescribeKey`, `GetPublicKey` and `Sign` actions. Route 53 manages the ZSK. Up to two KSKs per zone.
- **TTL cap**: enabling signing limits record TTLs in the zone to **one week**. A larger TTL is accepted without error but Route 53 enforces one week.
- **Chain of trust**: after enabling signing you add a **DS record** at the parent zone or registrar. With Route 53 as registrar, enter the key type, algorithm (ECDSAP256SHA256, type 13), digest (SHA-256, type 2) and public key in the console. The docs recommend lowering the zone's maximum TTL to one hour first and setting the DS TTL to 5 minutes (300 s).
- **Alarms**: put CloudWatch alarms on `DNSSECInternalFailure` and `DNSSECKeySigningKeysNeedingAction`. A signing error can make the whole zone unresolvable.
- **VPC validation**: enabling DNSSEC validation on a VPC makes VPC Resolver check public signed names and return `SERVFAIL` when a signature is wrong. Enabling or disabling takes minutes and can affect resolution of public records, so try a test VPC first. VPC Resolver ignores the DO (EDNS) and CD bits, does not return DNSSEC records and does not set the AD bit.

```bash
# Create a KSK, enable signing, inspect the DS material (us-east-1)
aws route53 create-key-signing-key \
  --hosted-zone-id Z1D633PJN98FT9 \
  --key-management-service-arn arn:aws:kms:us-east-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab \
  --name prod-ksk-2026 --status ACTIVE --caller-reference prod-ksk-2026-12

aws route53 enable-hosted-zone-dnssec --hosted-zone-id Z1D633PJN98FT9
aws route53 get-dnssec --hosted-zone-id Z1D633PJN98FT9 --query 'KeySigningKeys[].Dnskey'

# Turn on validation for a VPC
aws route53resolver update-resolver-dnssec-config --resource-id vpc-0abc1234 --validation ENABLE
```

## 2. Routing policies — nine policies, weighted/failover, AZ-affinity

### 2.1 The nine policies at a glance

As of November 2026 Route 53 offers nine routing policies. Here they are with private hosted zone support (per the docs) and unit price.

| Policy | How it picks an answer | PHZ | Per 1M queries | Typical use |
|---|---|---|---|---|
| Simple | One record (may hold several values) | Yes | $0.40 | Single endpoint, round-robin IPs |
| Weighted | Random, proportional to weights | Yes | $0.40 | Canary, blue/green |
| Latency-based | Region with the lowest latency | Yes | $0.60 | Multi-Region active-active |
| Failover | PRIMARY / SECONDARY | Yes | $0.40 | Active-passive DR |
| Geolocation | User's country or continent | Yes | $0.70 | Regulation, regional content |
| Geoproximity | Resource location plus bias | Yes | $0.70 | Shifting traffic between Regions |
| Multivalue answer | Up to 8 healthy records at random | Yes | $0.40 | Simple client-side spread |
| IP-based | Client IP matched to CIDR | No | $0.80 | Per-ISP, per-network answers |
| AZ-affinity (2026-11-20) | AZ, Zone Group or Region the query came from | Yes | $2.40 | Pin to same-AZ resources |

IP-based allows 5 CIDR collections per account and 1,000 blocks per collection; storing up to 1,000 CIDR blocks is free, and each block above that costs `$0.0015` per month. AZ affinity has no volume tier and is charged per query on both public and private hosted zones (commercial Regions only).

The number of records you can create with the same name and type differs by policy: 100 for weighted, latency, geolocation, multivalue and IP-based; 30 for geoproximity. A single record set can hold up to 400 values.

### 2.2 What people get wrong with weighted and failover

**Weighted** divides by the sum of weights. The patterns and traps:

- **Weight 0** removes a record from the answer pool. Its health check keeps running, so you can watch it turn healthy, and raising the weight brings it straight back — handy for deploy drains.
- Weighted records with the same name and type must have the **same TTL**. An alias to an ELB pins TTL at 60 s, so set the non-alias records in that group to 60 s as well; the docs note that differing TTLs skew the intended weight ratio.
- A weighted record without a health check is **always healthy** to Route 53. Forget a health check on your heaviest record and failover will not route around it.

**Failover** pairs a `PRIMARY` and a `SECONDARY` record. Four rules cover it:

- Primary healthy → only the primary, regardless of the secondary.
- Primary unhealthy and secondary healthy → the secondary.
- **Both unhealthy → the primary** (fail-open).
- If the secondary has no health check, it is returned whenever the primary is unhealthy — whatever the secondary's own state.

A failover alias must set `EvaluateTargetHealth` to `true`. Associating a health check **directly** with an alias is discouraged; if you do and also set `EvaluateTargetHealth` to Yes, **both** must evaluate true. When an alias points at non-alias records in the same zone (for example a group of weighted records), those records need health checks too.

`EvaluateTargetHealth` gives real operational benefit for ELB and for Elastic Beanstalk environments with a load balancer. For services designed for high availability — S3, VPC interface endpoints, API Gateway, Global Accelerator, OpenSearch, VPC Lattice — it adds nothing, so use a Route 53 health check for failover instead.

```hcl
# Public zone, apex alias, weighted records and health checks
resource "aws_route53_zone" "main" {
  name    = "example.com"
  comment = "prod public zone"
}

# apex -> ALB. No ttl on an alias (target default is 60 s)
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
  failure_threshold = 3      # default 3, range 1-10
  request_interval  = 30     # 10 costs the fast interval feature
  search_string     = "ok"   # string matching feature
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

# Private hosted zone associated with a VPC
resource "aws_route53_zone" "internal" {
  name = "internal.example.com"
  vpc {
    vpc_id = aws_vpc.app.id
  }
}
```

### 2.3 AZ-affinity — the routing policy added on November 20, 2026

AZ-affinity routes **queries coming from inside a VPC** to a resource in the same Availability Zone. The goal is twofold — keep traffic inside one AZ for lower latency, and avoid cross-AZ data transfer charges. Latency-based and geoproximity routing worked around the problem before, but could not pin an AZ.

It tries locations from most specific to least specific, five levels:

1. **Availability Zone** — the AZ the query came from. Specify the **AZ ID** (`use1-az1`), not the AZ name (`us-east-1a`), because an AZ name can map to a different AZ in each account.
2. **Zone Group** — the group the AZ belongs to (`us-east-1-zg-1`).
3. **Region** — the Region code (`us-east-1`).
4. **Partition** — the partition name (`aws`). The last fallback for AWS-internal queries.
5. **Global** — everything else, such as internet queries (`global`).

Levels with no record are skipped. VPC Resolver tells Route 53 which AZ a query came from, for both public and private hosted zones. Queries that do not pass through VPC Resolver — internet queries, or queries sent directly to the name servers — match only the **Global** record. Without a Global record, Route 53 returns NOERROR with no answers, i.e. **NODATA**, so always create one.

```mermaid
flowchart TB
  Q["VPC Resolver query"] --> L1{"AZ record healthy?"}
  L1 -->|"yes"| A1["Same AZ resource"]
  L1 -->|"no"| L2{"Zone Group healthy?"}
  L2 -->|"yes"| A2["Zone Group resource"]
  L2 -->|"no"| L3{"Region healthy?"}
  L3 -->|"yes"| A3["Region resource"]
  L3 -->|"no"| L4{"Partition healthy?"}
  L4 -->|"yes"| A4["Partition resource"]
  L4 -->|"no"| A5["Global record"]
```

Operational constraints to remember:

- **Attach health checks.** An AZ-affinity record with no health check is always healthy, so a dead AZ never falls back to a less specific level. If all matching records are unhealthy, Route 53 returns the most specific one anyway.
- You cannot mix AZ-affinity records with non-AZ-affinity records of the same name and type, and every record needs a `SetIdentifier` (no other routing element such as weight in the same record).
- Local Zones, Wavelength Zones and Outposts are not supported location types. Location IDs are lowercase.
- **It is not an access control.** It chooses which record to return; it does not restrict who can receive a record.
- Traffic Flow policies do not support it. The console DNS check tool and the `TestDNSAnswer` API do not support it either; test with `dig` from EC2 in each AZ against **VPC Resolver**.

```bash
# Find AZ IDs and Zone Groups
aws ec2 describe-availability-zones --region us-east-1 \
  --filters Name=zone-type,Values=availability-zone \
  --query "AvailabilityZones[].[ZoneId,GroupName]" --output text

# AZ-affinity record (SetIdentifier required, AZAffinity block)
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

### 2.4 Narrowing the choice

- One endpoint (or several IPs in one record) → **Simple**.
- Multi-Region active-active → **Latency-based** with a health check on every record (`EvaluateTargetHealth = Yes` on Region aliases).
- Controlled rollout → **Weighted**, with weight-0 drains for quick rollbacks.
- Active-passive DR → **Failover**, plus **ARC routing controls** as a separate manual path.
- Keep traffic inside an AZ → **AZ-affinity**. Its `$2.40` per million is six times the standard rate, so use it only where saved cross-AZ transfer exceeds the premium.
- Data residency or content rules → **Geolocation**; per-ISP or per-network splits → **IP-based** (no private hosted zones).

## 3. Health checks, failover and ARC

### 3.1 Five kinds of health check

| Type | How it watches | Key rules |
|---|---|---|
| Public endpoint | HTTP, HTTPS or TCP to an IP or domain over the internet | 30 s interval (default) or 10 s fast; `failure_threshold` default 3, range 1–10 |
| Calculated | Up to 255 other health checks | AND / OR / "x of y" |
| CloudWatch alarm | The alarm's data stream | Standard resolution only, no metric math, no M-of-N, same account; judges from the stream without waiting for `ALARM` |
| Private endpoint | From a health check source in your VPC to a private IP or domain | Source uses 3 subnets in 3 AZs (2 in N. California); 200 checks per source; 5 sources per account |
| ARC routing control | On/off state of a routing control | `RECOVERY_CONTROL` type, no failure threshold |

A public endpoint is not "healthy if any checker can reach it". Route 53 considers it healthy only when **more than 18%** of health checkers report healthy. The value exists so that a network partition isolating some checker Regions does not mark the whole endpoint unhealthy. Per-checker rules:

- HTTP/HTTPS: TCP connect within 4 s, then a 2xx or 3xx response within 2 s. HTTPS does **not** validate certificates (expired or self-signed still passes).
- TCP: connect within 10 s.
- String matching: the string must appear in the **first 5,120 bytes** of the body. Headers must follow RFC 7230 and stay within 16,384 bytes.
- A brand-new health check is treated as healthy until enough data arrives (unhealthy if the invert option is on).

Private endpoint health checks were added in November 2026. You create a **health check source** inside a VPC and it sends requests to private IPs or domains. That lets internal ALBs, EC2 or on-premises endpoints (over Direct Connect or VPN) drive DNS failover without exposing anything to the internet.

### 3.2 Cost — 50 AWS endpoint checks are free

- Up to **50 health checks on AWS endpoints** that are in or linked to the same account are free. Calculated and CloudWatch-alarm health checks bill as AWS endpoint checks. ELB and S3 website endpoint checks are created automatically by AWS and cost nothing.
- Beyond 50: `$0.50` per month per AWS endpoint, `$0.75` per non-AWS endpoint.
- Each optional feature is **billed per feature**: `$1.00` per month (`$2.00` for non-AWS) for HTTPS, string matching, fast interval (10 s) and latency measurement.
- Private endpoint health checks cost **`$0.125` per hour per AZ association (minimum three AZs)** for the source, plus `$0.50` per health check per month and `$1.00` per optional feature. One source across three AZs is `$0.375` per hour — roughly `$274` a month before any checks.
- Default quotas: 200 active health checks, 5 health check sources, 200 health checks per source.

### 3.3 Fail-open — when all are down, all are treated as up

The two most important sentences in the docs are "**a record without a health check is always healthy**" and "**if no record is healthy, all records are healthy**".

- In a group with the same name and type, any record lacking a health check is always a candidate. An alias with `EvaluateTargetHealth = No` and no health check stays healthy even when its target is dead.
- If every record in the group is unhealthy, Route 53 has no basis to choose, so it **treats all of them as healthy** and answers by the policy (weights and so on). Failover returns the primary; multivalue returns up to eight unhealthy records.
- Fail-open exists to prevent cascading failures when health checks are misconfigured or under load. The flip side: when everything really is down, Route 53 still answers, so clients see connection refused or 503. That makes apps that return proper status codes and short TTLs/connection timeouts important.

Failover time is roughly:

```text
failover ≈ TTL + (request_interval × failure_threshold)
e.g. TTL 60 s + 10 s × 3 = 90 s (with 30 s interval: 60 + 90 = 150 s)
```

Add resolver caches, client caches (JVM 30 s, etc.) and the lifetime of already-open TCP connections on top.

```mermaid
sequenceDiagram
  participant HC as Route 53 health checker
  participant EP as App endpoint
  participant DNS as Route 53 DNS
  participant C as Client
  HC->>EP: HTTPS /healthz every 30s
  EP-->>HC: 503 response
  HC->>HC: 3 failures in a row → unhealthy
  C->>DNS: app.example.com A lookup
  DNS-->>C: SECONDARY record returned
  Note over HC,DNS: Unhealthy if 18% or fewer checkers are healthy · TTL 60s to propagate
```

### 3.4 ARC routing control — the manual failover switch

Sometimes a person has to say "switch now" through an API, separate from automatic health check failover. In **Amazon Application Recovery Controller (ARC)**, a **routing control** is that switch.

- A routing control is an **on/off switch** tied to a special Route 53 health check (`RECOVERY_CONTROL` type). Wire it into a failover record's `HealthCheckId`, and flipping it Off moves DNS to the next record.
- The **data plane** is a per-customer cluster of endpoints in **five Regions**. State changes propagate to a quorum of the five and are consistent within 5 seconds on average, 15 seconds at most. At least three of the five endpoints are always reachable, and each cluster is single-tenant.
- The **control plane** (creating clusters, control panels, routing controls) is the Recovery Control Configuration API in `us-west-2` and is not highly available. During an event you change state only through the data plane's Recovery Cluster API/CLI.
- **Safety rules** prevent accidents: an assertion rule rejects a change that breaks a criterion such as "at least one of these routing controls stays On" (blocking a fail-open), and a gating rule makes a set of routing controls changeable only when a top-level switch is On.

The **readiness check** feature on the same service is no longer open to new customers (April 30, 2026). Existing customers can keep using it; new designs should move to **ARC Region switch** (which includes plan evaluation), as AWS recommends. Remember readiness check monitors configuration parity of the standby — capacity, quotas, routing — and is not application health or a failover trigger.

## 4. VPC Resolver, Private Hosted Zone and Global Resolver

### 4.1 VPC Resolver (.2) and private hosted zones

Every VPC has a VPC Resolver at the **+2 address** of the VPC CIDR (one per AZ). Instances send queries there, and VPC Resolver answers (1) EC2 names inside the VPC, (2) records in private hosted zones associated with the VPC, and (3) recursive lookups for public domains.

- A **private hosted zone (PHZ)** makes a namespace and its records visible only to associated VPCs. Up to 300 VPCs can be associated with one zone (AWS recommends Route 53 Profiles beyond that), and associating a VPC in another account needs an authorization from the owning account (quota 1,000).
- With overlapping PHZs (`example.com` and `accounting.example.com`), the **more specific** zone authoritative for the name answers.
- **A forwarding rule beats a PHZ.** If a Resolver forwarding rule covers the same domain, queries leave through the rule, so a PHZ that "doesn't answer" may actually be overridden by a rule on the VPC.
- **A PHZ is authoritative for the entire domain.** If the PHZ holds only `www.example.com` while public DNS holds `partner.example.com`, the latter returns NXDOMAIN inside the VPC. The fix, added November 20, 2026, is **Public DNS fallback**.

**Public DNS fallback** is a setting on an `ADVANCED` tier private hosted zone. When a name does not exist in the PHZ, Route 53 retries the query against public DNS instead of returning NXDOMAIN. Names that do not produce NXDOMAIN never fall back:

- the zone apex (`example.com`) — SOA and NS always exist, so create any apex A or MX records you need for the VPC in the PHZ as well;
- names matched by a wildcard record (`*.example.com`);
- names in subdomains delegated with NS records (those get a referral) — use a VPC Resolver delegation rule.

Changes generally propagate within 60 seconds, but an already-cached NXDOMAIN lingers up to 15 minutes by the default SOA. A forwarding rule covering the same domain wins over fallback, and DNS Firewall rules still apply to fallback queries.

### 4.2 Resolver endpoints — the standard path for hybrid DNS

To exchange private names with on-premises or another VPC's DNS, create **Resolver endpoints**. Each endpoint IP is backed by an ENI; use **at least two (up to 20)**, in different AZs for high availability.

| Kind | What it does | Notes |
|---|---|---|
| Inbound endpoint | On-premises DNS forwards here; VPC Resolver answers PHZ and public names | Do53, DoH, DoH-FIPS (inbound only); IPv4, IPv6, dual-stack |
| Outbound endpoint | VPC Resolver sends queries to on-premises DNS per conditional forwarding rules | Do53, DoH; target DoH servers need a publicly trusted CA certificate |
| Inbound delegation endpoint | On-premises takes authority for a subdomain of a Route 53 PHZ (2025-06-24) | Do53 only |

- **Pricing**: `$0.125` per ENI per hour (two ENIs ≈ `$180` a month per endpoint), plus `$0.40` per million queries through an endpoint (`$0.20` above one billion a month). Queries resolved locally inside the VPC are free.
- **Do not forward to the VPC CIDR +2 address.** Pointing on-premises or another VPC's DNS directly at a VPC's +2 address is unsupported and can be unstable. Use an inbound endpoint.
- An inbound endpoint accepts **recursive queries only**. Authoritative queries from an on-premises server fail.
- Security groups must allow TCP and UDP 53. Connection tracking on the security group can cut inbound throughput to as low as **1,500 QPS per ENI IP**; the docs recommend untracked connections.
- **DNS64 and IPv6**: since April 14, 2026 an inbound endpoint can enable DNS64, synthesizing AAAA records with the `64:ff9b::/96` prefix for IPv4-only names so IPv6-only on-premises clients reach IPv4 services through NAT64. The same day, outbound endpoints gained **IPv6 internet access** to forward to public IPv6 name servers through an internet gateway (off by default; protect with an egress-only IGW, security groups and NACLs).
- Subnets with Outposts Local Network Interface enabled are incompatible with Resolver endpoints.

```bash
# Inbound endpoint (two subnets in different AZs)
aws route53resolver create-resolver-endpoint \
  --name inbound-hybrid --direction INBOUND \
  --ip-addresses '[{"SubnetId":"subnet-aaa","Ip":"10.0.1.10"},{"SubnetId":"subnet-bbb","Ip":"10.0.2.10"}]' \
  --security-group-ids sg-0123456789abcdef0

# Conditional forwarding rule — corp.example.com to on-premises DNS
aws route53resolver create-resolver-rule \
  --creator-request-id corp-rule-2026-12 \
  --rule-type FORWARD --domain-name corp.example.com \
  --resolver-endpoint-id rslvr-out-0123456789abcdef0 \
  --target-ips '[{"Ip":"10.10.0.53","Port":53}]'
```

```mermaid
flowchart TB
  OP["On-premises DNS"] --> IE["Inbound endpoint"]
  IE --> R["VPC Resolver .2"]
  VPC["VPC workloads"] --> R
  R --> PHZ["Private Hosted Zone"]
  R --> FW["DNS Firewall rule group"]
  FW --> PUB["Public DNS recursion"]
  R --> OE["Outbound endpoint"]
  OE --> CORP["On-premises authoritative"]
```

### 4.3 Route 53 Profiles — two Profiles per VPC since November 9, 2026

As VPCs multiply, attaching private hosted zones, Resolver rules, DNS Firewall rule groups, interface VPC endpoints and query logging configs to each VPC becomes the bottleneck. **Route 53 Profiles** bundle this set and apply it across many VPCs and accounts (shared with RAM). Some settings live on the Profile itself — reverse DNS lookup for Resolver rules, DNS Firewall failure mode, and DNSSEC validation.

Since November 9, 2026 a VPC can be associated with **up to two Profiles**. When teams differ (security owns Firewall rule groups, network owns PHZs and forwarding rules) each keeps its own Profile under least-privilege IAM, and the VPC orders them by priority.

- Priority runs **100–9900**, and a **lower** number wins. A single association can omit it and gets 100; associations created earlier are 100 too.
- **Resolver rules and PHZs**: the first Profile, in priority order, that has a rule or PHZ matching the query name wins. Remaining Profiles are **not evaluated**, even if one has a more specific match. That winner is then compared with local VPC settings — the more specific name wins, and local VPC wins on a tie.
- **DNS Firewall**: rule groups associated directly with the VPC are evaluated together with those in the highest-priority Profile that has a matching rule. Rule group priority decides order, and a direct VPC rule group beats a Profile rule group of the same priority.
- **Query logging**: every associated Profile's logging configuration receives logs, regardless of priority.
- Profile-level settings (reverse lookup, Firewall failure mode, DNSSEC validation) come from the highest-priority Profile that sets them.
- **Price**: `$0.75` per hour per account per Region for up to 100 Profile-VPC associations across all Profiles the account owns, then `$0.0014` per association per hour. The Profile owner pays for RAM recipients' associations too.

### 4.4 Global Resolver — GA on March 9, 2026, anycast in 30 Regions

**Route 53 Global Resolver** is a resolver outside your VPCs (branch offices, data centers, remote clients) that reaches public anycast IPs and resolves both public domains and Route 53 private hosted zones. After a preview in 11 Regions in December 2025 it reached **GA on March 9, 2026 in 30 Regions** (Seoul included), accepting IPv4 and IPv6 query traffic.

- **Protocols**: Do53, DoH and DoT. Clients authenticate with IP allowlists or tokens (expirable and revocable). Each deployment gets two customer-specific public anycast IPv4 addresses routed to the closest selected Region.
- **DNS views**: choose which PHZs and which filtering rules apply per client group.
- **Filtering**: the same capabilities as DNS Firewall (managed lists, custom lists, DGA, DNS tunneling, Dictionary DGA). **Dictionary DGA** detection arrived with GA.
- **Private connectivity**: Cloud WAN private connections (Direct Connect, VPN) arrived on November 17, 2026, and a Cloud WAN **core network endpoint** on December 1 (one per global resolver; core network policy version `2026.10` required).
- **Observability**: since October 1, 2026, CloudWatch metric filters, Contributor Insights and Logs Insights analyze Global Resolver query logs.
- **Price**: two parts. The first two Regions cost `$5.00` an hour with filtering (`$4.50` without); each extra Region `$1.50` (`$0.75`); `$1.50` per million queries beyond one billion per deployment per month. New customers get a 30-day free trial (two Regions with filtering, up to one billion queries).

## 5. Security and governance — DNS Firewall, Change Guardrails, tiers, Accelerated Recovery

### 5.1 Resolver DNS Firewall

DNS Firewall inspects queries leaving VPC Resolver by domain name. Associate a rule group with a VPC directly, or deploy it with Profiles, Firewall Manager or RAM; rules are evaluated from the lowest priority number and stop at the first match. Actions are `ALLOW`, `BLOCK` and `ALERT`; a `BLOCK` response can be NXDOMAIN, NODATA or a custom answer. Domain-list rules can also allow specific query types (for example MX).

| Tier | Price | What it adds |
|---|---|---|
| Foundational | `$0.60` per million queries (`$0.40` above one billion a month); custom domain list `$0.0005` per domain per month | Managed lists are free; queries inspected against a list are billed |
| Advanced | **`$0.16` per hour per VPC association** for each rule group holding one or more Advanced rules | DGA, DNS tunneling, Dictionary DGA (2025-11-17), confidence High/Medium/Low |
| Automated Allowlists | Included in Advanced (no extra cost) | 2026-11-16: builds an allowlist from observed queries over a 1-hour to 7-day lookback and flags new domains |
| Partner rules (Infoblox) | Infoblox subscription free during preview; Advanced pricing applies | Preview 2026-11-17: subscribe in Marketplace and add rules to a rule group |

- Advanced rules have **no `ALLOW` action**. Exceptions go in a custom domain list with an `ALLOW` rule at a higher priority.
- **Network Firewall resolved IP validation** (October 21, 2026) checks that a connection's destination IP was returned by VPC Resolver. It closes the gap of CNAME or direct-IP bypass and extends domain filtering to protocols such as SFTP and SSH.
- **DNS Firewall only sees domain names.** It does not resolve to block IPs and does not filter HTTPS, SSH, TLS or FTP. Queries following a CNAME are billed too.
- The failure mode — whether to fail open or closed when the rule group cannot be evaluated — is set on VPC Resolver or, in bulk, on the Profiles DNS Firewall failure mode.

### 5.2 Change Guardrails and hosted zone tiers (2026-11-20)

The governance features that arrived together on November 20, 2026 are Route 53 protecting you by itself from the "one accidental delete takes the domain offline" class of outage. A hosted zone has exactly one tier at a time, **STANDARD** or **ADVANCED**.

| Feature | What it does (tier, default) |
|---|---|
| NS format check | STANDARD and ADVANCED, always on. Rejects an NS value that looks like a Route 53 name server but is not |
| Delegation authority check | STANDARD and ADVANCED, always on. Rejects an NS delegation to Route 53 name servers not authoritative for it (public) |
| NS occlusion check | STANDARD and ADVANCED, off by default. Rejects a record hidden by a delegation, or a delegation hiding records |
| Alias target check | ADVANCED only, off by default. Rejects deleting a record an alias points at |
| Active record check | ADVANCED only, off by default. Rejects deleting a record still receiving queries |
| Active delegation check | ADVANCED only, off by default. Rejects deleting a delegation resolvers still use |
| Public DNS fallback | ADVANCED only, off by default. Resolves names missing from a PHZ via public DNS |
| Change History | ADVANCED only, always on. Who changed what, when — kept 365 days |
| Accelerated Recovery | STANDARD and ADVANCED, off by default. Resume DNS changes within 60 minutes during a `us-east-1` outage |

The guardrail identifiers used in the API and CLI are `NS_FORMAT_CHECK`, `NS_DELEGATION_AUTHORITY_CHECK`, `NS_OCCLUSION_CHECK` (included in STANDARD) and `ALIAS_TARGET_CHECK`, `ACTIVE_RECORD_CHECK`, `ACTIVE_DELEGATION_CHECK` (ADVANCED only).

- **Tier price**: Standard is `$0.50` a month (first 25, then `$0.10` each); Advanced adds **`$5.00` a month**, prorated hourly. A zone includes 10,000 records; beyond that `$0.0015` per record per month. A test zone deleted within 12 hours is not charged the monthly fee (queries still bill).
- **Downgrade trap**: before returning from ADVANCED to STANDARD you must turn off `ALIAS_TARGET_CHECK`, `ACTIVE_RECORD_CHECK`, `ACTIVE_DELEGATION_CHECK` and Public DNS fallback; otherwise the request fails. Change History is turned off and old history is not restored if you upgrade again.
- A hosted zone associated with any CloudFront flat-rate pricing plan cannot change tier.
- Change History is read through `ListHostedZoneChangeBatches`, `GetHostedZoneChangeBatch` and `ListResourceRecordSetChanges` (and the console).
- Change Guardrails apply to the console, API, CLI, SDKs and CloudFormation. If any guardrail rejects, the entire request fails with `InvalidChangeBatch`; the message names the record, the guardrail and how to fix it.

### 5.3 Record set protection — per-record locks (2026-11-12)

Separate from guardrails, **Record set protection** is a static lock that says "nobody changes this name and type".

- Protection is per **name + type** in a hosted zone. A protection on `www.example.com` A covers all three weighted A records regardless of set identifier; you cannot protect only some.
- **Even a principal with `route53:*`** is rejected (`InvalidChangeBatch`, HTTP 400) for `CREATE`, `UPDATE`, `DELETE` or `UPSERT` on a protected record. An UPSERT that changes nothing (identical values) passes.
- You can protect a name and type that **has no record yet**; the name is reserved and cannot be created until the protection is deleted.
- Only a principal with `route53:DeleteResourceRecordSetProtections` can remove a protection — grant it to a few administrators and consider denying it to everyone else with an SCP. Up to 100 protections per request; quota 10,000 per zone.
- A hosted zone with protections cannot be deleted, and CloudFormation, CLI or SDK changes fail the same way. Each protection takes a comment of up to 256 characters, and that comment appears verbatim in the rejection message.

```bash
# Protect the apex A and MX records — the comment shows up in rejection messages
aws route53 create-resource-record-set-protections \
  --hosted-zone-id Z1D633PJN98FT9 \
  --protections '[{"RecordName":"example.com","RecordType":"A","Comment":"Production apex. DNS team approval required."},{"RecordName":"example.com","RecordType":"MX"}]'
```

### 5.4 Accelerated Recovery — change records even during a `us-east-1` outage

Route 53's DNS query data plane is globally distributed and carries a 100% availability SLA, but the **control plane that creates and changes records lives only in `us-east-1`**. The October 2025 `us-east-1` event showed the gap: queries kept resolving while record changes were blocked. **Accelerated Recovery**, added November 26, 2025, replicates a public hosted zone to `us-west-2` and **fails the control plane over within 60 minutes** when `us-east-1` stays impaired.

- **Public hosted zones only**, at no extra cost; included in the STANDARD tier.
- **Turn it on beforehand.** It cannot be enabled after a failover starts; enabling can take hours depending on zone size, with a few minutes at the end when changes are rejected.
- Changes accepted in `us-east-1` but not yet replicated become **stranded changes**: `GetChange` returns `PENDING`, then `NoSuchChange` after failover. Resubmit them. CloudFormation waits for `INSYNC`, so the same action is retried.
- During failover you cannot create or delete hosted zones or turn DNSSEC signing on or off, PrivateLink links do not work, and CloudFront flat-rate plans are unsupported. A zone with Accelerated Recovery enabled cannot be deleted until it is turned off.
- After recovery, Route 53 fails back to `us-east-1` automatically and no stranded changes occur in that direction.

### 5.5 Observability — query logs and CloudWatch

- **Public DNS query logs** go per hosted zone to CloudWatch Logs (the log group must be in **`us-east-1`**). Route 53 charges nothing for the logs; CloudWatch charges apply. Cached resolver queries never reach the logs, so you may see one query in several thousand. There is one log stream per edge location (`hosted-zone-id/edge`).
- **VPC Resolver query logs** go to CloudWatch Logs, S3 or Firehose. No Route 53 charge, only the destination's. This is the side that shows which client looked up which name.
- **CloudWatch metrics**: health check status (`HealthCheckStatus`), hosted zone query counts, and the DNSSEC alarms (`DNSSECInternalFailure`, `DNSSECKeySigningKeysNeedingAction`). Since October 1, 2026, Global Resolver and DNS Firewall also offer CloudWatch metric filters, Contributor Insights and an Analytics console tab.

### 5.6 What changed in 2025–2026

| Date | Change | What it means in practice |
|---|---|---|
| 2025-06-25 | VPC Lattice service domain alias | Point a Lattice custom domain even at the apex |
| 2025-11-21 | Dual-stack Route 53 API endpoint `route53.global.api.aws` | IPv6 and dual-stack clients call the API |
| 2025-11-26 | Accelerated Recovery | 60-minute RTO for record changes during a `us-east-1` outage |
| 2026-03-09 | Global Resolver GA (30 Regions) | Anycast DNS plus filtering for branch and remote clients |
| 2026-04-14 | Inbound DNS64, outbound IPv6 internet forwarding | IPv6-only hybrid clients |
| 2026-04-30 | ARC readiness check closed to new customers | New designs use ARC Region switch |
| 2026-10-01 | Global Resolver and DNS Firewall CloudWatch analytics | Alarms on blocked queries, Contributor Insights |
| 2026-10-21 | Network Firewall resolved IP validation | Domain filtering extended to IP, SFTP and SSH |
| 2026-11-09 | Up to two Route 53 Profiles per VPC | Split Profiles per team, priority 100–9900 |
| 2026-11-12 | Record set protection | Static lock per name and type |
| 2026-11-17 | Automated Allowlists, Infoblox preview, Global Resolver over Cloud WAN | Generated allowlists, partner threat feed, private connectivity |
| 2026-11-19 | Private endpoint health checks (SDK release) | Internal endpoint health drives DNS failover with no public exposure |
| 2026-11-20 | Advanced Hosted Zones, Change Guardrails, Public DNS fallback, AZ-affinity | Three governance features and AZ-pinned routing |
| 2026-12-01 | Global Resolver Cloud WAN core network endpoint | Cloud WAN segments as access sources |

## 6. Client DNS caching, troubleshooting and checklist

### 6.1 The TTL chain — shortening the record TTL is not enough

When failover is not "fast", the reason is usually outside DNS. One lookup passes through these caches in order:

1. **Route 53 record TTL** — 60 seconds or less on records with health checks.
2. **Resolver cache** — ISP or VPC Resolver caches for the TTL; negative answers up to 15 minutes by SOA.
3. **OS and client cache** — glibc does not cache by default, but systemd-resolved, nscd and container DNS do.
4. **JVM cache** — `networkaddress.cache.ttl` defaults to **30 seconds**, `networkaddress.cache.negative.ttl` to **10**. In containers this stacks with `ndots:5` and search-domain queries, so also check NodeLocal DNSCache and ndots in [Kubernetes DNS and CoreDNS](/en/posts/kubernetes-dns-coredns-nodelocal-design/).
5. **Connection pools** — HTTP/2 and keep-alive connections stay open past the DNS TTL. Design load balancer drain timeouts and idle connection eviction together with the TTL.

The most common JVM mistake is passing the cache TTL as a **`-D` system property**. `networkaddress.cache.ttl` is a security property: set it in the `java.security` file or with `Security.setProperty`, not with `-Dnetworkaddress.cache.ttl=5` or `System.setProperty`.

```java
@Configuration
public class DnsCacheConfig {

  static {
    // Must run before the first InetAddress lookup. InetAddressCachePolicy
    // reads this security property when the class initializes.
    Security.setProperty("networkaddress.cache.ttl", "5");
    Security.setProperty("networkaddress.cache.negative.ttl", "1");
  }
}
```

If baking `java.security` into the image is awkward, ship a small file and pass it on the command line.

```text
# /etc/app/dns.security
networkaddress.cache.ttl=5
networkaddress.cache.negative.ttl=1
```

```bash
# Override matching keys from the default java.security
java -Djava.security.properties=/etc/app/dns.security -jar app.jar
```

With Spring Boot 4, shortening the `HttpClient` connection pool lifetime and connect/read timeouts (for example connect 1–2 s, read 2–3 s) so a connection to a dead endpoint fails fast and reconnects to another address usually beats pushing DNS TTL down. Failover and JVM cache angles also come up in the [Aurora PostgreSQL failover article](/en/posts/aws-aurora-postgresql-architecture-failover-scaling-design/).

### 6.2 Diagnostic commands

```bash
# Query the authoritative name server directly to bypass caches
dig +norec @ns-2048.awsdns-64.net www.example.com A

# Compare with the default resolver and its TTL
dig www.example.com A

# Current health check status and recent observations
aws route53 get-health-check-status --health-check-id abc12345-6789-4abc-9def-0123456789ab

# Confirm VPC Resolver query logging associations
aws route53resolver list-resolver-query-log-config-associations --vpc-id vpc-0abc1234
```

The `TestDNSAnswer` API and the console DNS check tool do not support AZ-affinity records. To test AZ-affinity, run `dig` from EC2 in each AZ against **VPC Resolver** (the default DNS server).

### 6.3 Troubleshooting by symptom

| Symptom | Usual cause | Fix |
|---|---|---|
| A brand-new record returns NXDOMAIN | Negative caching (SOA default 900 s) or wrong NS | Check authoritative NS with `dig @ns-…`; use UPSERT instead of delete/recreate; create records early |
| Query bill is about double | A exists, AAAA alias missing (browsers send both) | Create A and AAAA aliases together |
| Traffic does not move during an outage | Records without health checks are always healthy / alias `EvaluateTargetHealth = No` | Health check every record, Yes on aliases, and on same-zone target records |
| Answers still come when everything is down | Fail-open (all unhealthy → all healthy) | Expected. Return 503 from the app and keep TTLs/connections short |
| Delete or change fails with `InvalidChangeBatch` | Record set protection or Change Guardrail | Read the protection comment or guardrail in the message; `DeleteResourceRecordSetProtections` if intended |
| Other changes in the same batch also fail | Guardrails and protections reject the whole batch | Split the failing change into its own batch |
| Public name missing from the PHZ returns NXDOMAIN in the VPC | PHZ is authoritative for the whole domain | ADVANCED tier + Public DNS fallback, or duplicate the record (apex and wildcards never fall back) |
| On-premises cannot resolve the PHZ | No inbound endpoint, forwarding to the +2 address, authoritative-only queries | Use an inbound endpoint, recursive queries only, allow TCP/UDP 53 in SG and NACLs |
| Forwarding rule seems ignored | Custom DNS server in the DHCP options (queries never reach .2), or assuming PHZ beats rules | Use AmazonProvidedDNS; the most specific rule wins per domain; a rule overrides the PHZ |
| Resolver endpoint throughput is low | Security group connection tracking, one AZ, few ENIs | Untracked connections, spread across AZs, add ENIs |
| Cannot change records during a `us-east-1` outage | Route 53 control plane is in `us-east-1` | Enable Accelerated Recovery in advance; use ARC routing controls for manual switch |
| SERVFAIL after enabling DNSSEC | DS mismatch at the parent, disabled KMS key or missing permissions | Check `get-dnssec` and the KMS key; watch `DNSSECKeySigningKeysNeedingAction` |
| Health check unhealthy while the app is fine | Security group blocks checkers, wrong Host or path, string beyond 5,120 bytes | Fix path/Host/string; allow checker IPs |
| TTL lowered to 5 s but clients still hit the old IP | JVM 30 s cache, connection pool, client cache | Set `networkaddress.cache.ttl` via `java.security` or `Security.setProperty`; shorten connection lifetime |

### 6.4 A 12-item production checklist

1. Did you create both **A and AAAA** aliases at the apex and `www` (billing and IPv6)?
2. Is the TTL **60 seconds or less** on records with health checks, and identical across weighted records?
3. Does every record have a health check, and is `EvaluateTargetHealth = Yes` on aliases (ELB family)?
4. Did you document failover time as `TTL + (interval × threshold)`, including resolver, JVM and connection caches?
5. Do you understand fail-open and the 18% rule, and does your app answer 503 when everything is down?
6. For active-passive DR, did you build a manual path with **ARC routing controls plus a safety rule**?
7. Do you know the `us-east-1` control plane dependency and enable **Accelerated Recovery** (public zones) or ARC?
8. Do you know a PHZ is authoritative for the whole domain, and enable **ADVANCED + Public DNS fallback** or duplicate records when needed?
9. Does hybrid DNS use **inbound/outbound endpoints (2+ AZs)**, with no forwarding to the VPC +2 address and no authoritative queries? DoH, DNS64 and IPv6 forwarding checked?
10. Did you turn on **DNS Firewall** (Foundational, plus Advanced and Automated Allowlists if needed) from ALERT before BLOCK?
11. Do **Change Guardrails, record set protection and Change History** protect against accidental deletes, with `DeleteResourceRecordSetProtections` minimized?
12. Are query logs (public zones in `us-east-1` CloudWatch Logs, VPC via Resolver query logs) and health check/DNSSEC alarms in CloudWatch?

### 6.5 Wrapping up

What makes Route 53 hard is not the features but the defaults — a record without a health check is always healthy, all-down means all-up (fail-open), a PHZ is authoritative for the whole domain, the control plane lives only in `us-east-1`, and the JVM caches lookups for 30 seconds. Once those five defaults are clear, the 2026 additions — AZ-affinity, Change Guardrails, Public DNS fallback, record set protection, Accelerated Recovery — fall naturally into place.

Upstream of DNS, see [CloudFront in production](/en/posts/aws-cloudfront-caching-oac-edge-functions-design/) for CDN and origin security, [API Gateway in production](/en/posts/aws-api-gateway-http-rest-authorizer-throttling-design/) for custom domains, [AWS VPC networking](/en/posts/aws-vpc-nat-gateway-privatelink-networking-design/) for the VPC, NAT and PrivateLink where Resolver endpoints live, and [AWS IAM least privilege](/en/posts/aws-iam-least-privilege-policy-evaluation-sts-design/) for narrowing the permissions around record protection.
