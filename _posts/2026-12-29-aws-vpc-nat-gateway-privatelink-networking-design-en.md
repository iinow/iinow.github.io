---
layout: post
title: "AWS VPC Networking and Cost Optimization in Practice — Regional NAT Gateway, PrivateLink, Transit Gateway, and EKS IP Exhaustion"
summary: "From a $550 bill for one 10 TB S3 read: Regional NAT Gateway, gateway vs interface endpoints, TGW and VPC Lattice choices, and EKS IP exhaustion defenses."
image: /img/og/aws-vpc-nat-gateway-privatelink-networking-design-en.png
image_alt: "AWS VPC Networking and Cost Optimization in Practice — Regional NAT Gateway, PrivateLink, Transit Gateway, and EKS IP Exhaustion"
category: Dev
lang: en
ref: aws-vpc-nat-gateway-privatelink-networking-design
permalink: /en/posts/aws-vpc-nat-gateway-privatelink-networking-design/
---

<dl class="facts">
  <div><dt>Bill</dt><dd>$550</dd></div>
  <div><dt>Gateway EP</dt><dd>$0</dd></div>
  <div><dt>RNAT expand</dt><dd class="long">60 min</dd></div>
  <div><dt>IPs per AZ</dt><dd class="long">32</dd></div>
</dl>

VPC networking costs never look like an outage. Every request succeeds, latency is normal, and no alarm fires. Then a few days later Cost Explorer shows a usage type you have never seen before. A case published on the AWS Public Sector Blog on 2026-12-22 captures the pattern well. A large workload migrated from on premises to AWS paid **about $550 in networking charges for a single job that read 10 TB from S3**. No application code changed, no job definition changed; only **one route table association and the availability zone of the NAT gateway** were fixed.

Starting from that bill, this post walks through VPC cost paths and connectivity design in the order you meet them in practice. It is based on official documentation, pricing pages, and the Regional NAT Gateway documentation as of December 2026. Unless noted, prices are for US East (N. Virginia, us-east-1); check the regional pricing page for other regions.

1. $550 for one 10 TB S3 read — what was billed, and why nobody noticed
2. Regional NAT Gateway vs zonal NAT Gateway — what automatic expansion does and does not cover
3. Gateway endpoint vs interface endpoint — PrivateLink pricing, quotas, and the private DNS split pattern
4. Choosing how VPCs connect — Peering, Transit Gateway, VPC Lattice, Cloud WAN
5. EKS subnet design and IP exhaustion defenses — custom networking, prefix delegation, IPv6
6. Cost and routing checks, a troubleshooting table, and a 12-item checklist

## 1. $550 for one 10 TB S3 read — what was billed, and why nobody noticed

### 1.1 The bill has two lines

The charges in that case are simple. A team adopting Amazon S3 Files (a shared file system that exposes S3 data over NFS) read 10 TB from S3 in one job, and that traffic produced two charges.

| Usage type | Cost | Data | Root cause |
|---|---|---|---|
| `NatGateway-Bytes` | $450 | 10 TB | S3 traffic went through a NAT gateway ($0.045/GB) instead of a gateway endpoint |
| `DataTransfer-Regional-Bytes` | $100 | 10 TB | The NAT gateway was in a different AZ from the compute ($0.01/GB) |
| Total | ~$550 | 10 TB | Two misconfigurations stacked on the same 10 TB |

The arithmetic is plain. 10 TB is 10,240 GB, so NAT processing alone was `10,240 × $0.045 ≈ $460` and cross-AZ transfer was `10,240 × $0.01 ≈ $102`. After both issues were fixed, the same 10 TB job ran with near-zero networking charges, leaving only standard S3 GET request charges.

What matters is that **the second line sits on top of the first**. If S3 traffic leaks to the NAT gateway (mistake one) and that traffic also crosses into a NAT gateway in another AZ (mistake two), $0.01 is added on top of $0.045 per GB. One missing association gets billed twice.

### 1.2 New subnets do not inherit gateway endpoint associations

The cause is more specific. The team ran out of IP addresses in its original private subnets, so it added a **secondary CIDR (RFC 6598, `100.64.0.0/10`)** to the VPC, created new subnets, and moved workloads there. Everything worked and S3 was still reachable. The problem was that the new subnets' route table had **no prefix list route (`pl-xxxxxxxx`) to the S3 gateway endpoint**.

A gateway endpoint is not a VPC-wide setting. It only applies to subnets whose **route tables are associated with the endpoint**. New subnets receive fresh route tables or get associated with an existing table; if that table has no prefix list route, S3-bound traffic silently follows the default route (`0.0.0.0/0`) to the NAT gateway.

Because this is not an outage but a **degraded path with a price tag**, detection is late. Unlike a misconfigured security group, the connection is not blocked; it succeeds over the expensive route. You have to prevent this in the infrastructure code that creates subnets and route tables, as discussed in [Terraform and OpenTofu in production](/en/posts/terraform-opentofu-iac-production-design/).

There are three free gateway endpoints as of 2026. All three work the same way, and each needs its own endpoint and its own route table associations.

| Service | Endpoint service name | Purpose |
|---|---|---|
| Amazon S3 | `com.amazonaws.<region>.s3` | Routes S3 API (GET, PUT, LIST) traffic privately |
| Amazon DynamoDB | `com.amazonaws.<region>.dynamodb` | Routes DynamoDB API traffic |
| Amazon S3 Express One Zone | `com.amazonaws.<region>.s3express` | Routes traffic to S3 Express One Zone directory buckets |

```mermaid
flowchart TB
  A["Compute in a private subnet"] --> B{"Is the destination<br/>S3 or DynamoDB?"}
  B -->|"No"| C["Through NAT gateway<br/>processing $0.045/GB"]
  B -->|"Yes"| D{"Is the subnet route table<br/>associated with a gateway endpoint?"}
  D -->|"No"| C
  D -->|"Yes"| E["Through gateway endpoint<br/>additional cost $0"]
  C --> F{"Is the NAT gateway<br/>in the same AZ?"}
  F -->|"Another AZ"| G["DataTransfer-Regional<br/>+$0.01/GB"]
  F -->|"Same AZ"| H["Internet outbound<br/>$0.09/GB"]
  G --> H
  E --> I["S3 GET request charges only"]
```

### 1.3 Compare AZ IDs, not AZ names

The second mistake was the NAT gateway sitting in the wrong AZ. AWS charges **$0.01/GB in each direction for data transfer across AZ boundaries**. Two subnets in the same AZ incur no cross-AZ charge even if their CIDRs or route tables differ. What costs money is crossing the AZ boundary, not crossing a subnet. There is one exception: **AWS does not charge cross-AZ data transfer to an interface endpoint.** Even so, production endpoints are usually deployed in every AZ where workloads run to avoid depending on another AZ.

There is a well-known trap here. **AZ names such as `us-east-1a` can map to different physical locations in different accounts.** The same physical AZ may be `us-east-1a` in one account and `us-east-1c` in another. To enforce "same AZ" in infrastructure code, compare **AZ IDs (`use1-az1` and so on)**, not AZ names.

| Resource | What goes in each AZ | If it is missing in an AZ |
|---|---|---|
| NAT gateway | One per AZ; each subnet routes to its own AZ's NAT | Internet-bound traffic crosses AZs ($0.01/GB) plus NAT processing ($0.045/GB) |
| File system mount targets (S3 Files, EFS, FSx) | One in each AZ where compute mounts | NFS traffic crosses AZs ($0.01/GB each direction) |

### 1.4 Commands to see which path traffic actually takes

```bash
# Does the subnet route table have an S3 prefix list route?
aws ec2 describe-route-tables \
  --filters Name=association.subnet-id,Values=subnet-0abc1234 \
  --query 'RouteTables[].Routes[].{prefix:DestinationPrefixListId, gw:GatewayId, nat:NatGatewayId}'

# Which route tables are associated with the VPC's gateway endpoints?
aws ec2 describe-vpc-endpoints \
  --filters Name=vpc-id,Values=vpc-0abc1234 Name=vpc-endpoint-type,Values=Gateway \
  --query 'VpcEndpoints[].{svc:ServiceName, rts:RouteTableIds}'

# Cost check — split by usage type in Cost Explorer
#   NatGateway-Bytes / DataTransfer-Regional-Bytes / DataTransfer-Out-Bytes
```

Splitting by usage type in Cost Explorer is the quickest check. If `NatGateway-Bytes` grows with the same slope as your S3 usage, S3 traffic is riding the NAT gateway.

## 2. Regional NAT Gateway vs zonal NAT Gateway

### 2.1 What automatic expansion changes

Announced on 2025-11-19, the **Regional NAT Gateway** removes the repetitive work of creating a NAT gateway per AZ, editing routes, and managing public subnets. You create a single VPC-level resource, and it detects the AZs that have workload ENIs, expands automatically into them, and contracts from AZs with no active workloads. Mistakes like the cross-AZ NAT traffic in section 1.1 become structurally less likely.

| Item | Zonal NAT gateway | Regional NAT gateway |
|---|---|---|
| Placement and prerequisite | One AZ, hosted in a public subnet | VPC-level, no public subnet needed |
| AZ expansion | Create per AZ and edit subnet and public routes | Automatic expand and contract on ENI detection (automatic mode) |
| Route tables | Managed by you | Dedicated route table created automatically (with internet gateway route) |
| IPs per AZ | 8 | 32 |
| Time to cover a new AZ | Immediate on creation | 15–20 minutes on average, up to 60 minutes |
| Private NAT | Supported | Not supported (use zonal) |
| Pricing | Hourly + $0.045/GB | Hourly per active AZ + $0.045/GB |

AZ expansion is not free. **You are billed hourly for each active AZ, and the $0.045/GB processing and $0.09/GB internet outbound rates stay the same.** In other words, a Regional NAT Gateway does not lower the steady-state unit price; it prevents operational mistakes such as a missing AZ or a missing route. Across three AZs for one hour it costs `$0.045 × 3 = $0.135` per hour. Partial hours are billed as full hours, and when the gateway removes support from an AZ after workloads leave, billing for that AZ stops automatically.

### 2.2 Automatic and manual mode, and the 60-minute gap

A Regional NAT Gateway runs in one of two modes.

- **Automatic mode (recommended)** — AWS manages both IP addresses and AZ expansion. When an ENI appears, it expands into that AZ and allocates and associates an EIP automatically. To use your own addresses, define a public IPv4 allocation strategy with Amazon VPC IPAM policies.
- **Manual mode** — you manage EIP allocation and association per AZ and control expansion and contraction yourself. EIP association is only available in manual mode. If a workload runs in an AZ where the gateway is not enabled in this mode, internet-bound traffic is **randomly routed to one of the enabled AZs**, incurring cross-AZ charges.

Automatic mode still has a gap. After an ENI appears in a new AZ, expansion takes **15–20 minutes on average and up to 60 minutes**. Until it completes, internet-bound traffic from that resource is processed across zones by the gateway in one of the existing AZs. Workloads that scale nodes into a new AZ all at once may see a short burst of cross-AZ charges. If a deploy must land immediately, you can pre-enable the AZ in manual mode.

```mermaid
flowchart TB
  A["Create Regional NAT gateway<br/>in automatic mode"] --> B["Dedicated route table created<br/>with an IGW route"]
  B --> C["Private subnet route<br/>0.0.0.0/0 → RNAT ID"]
  C --> D["ENI created in a new AZ"]
  D --> E["Detected and auto-expanded<br/>15–20 min avg · 60 min max"]
  E --> F["Before completion, an<br/>existing AZ handles traffic"]
  E --> G["Up to 32 IPs per AZ<br/>55,000 connections per IP"]
  G --> H{"Over 40,000 connections<br/>to one destination?"}
  H -->|"Yes"| I["Adds an IP (about 5 min)"]
  H -->|"No"| J["Below 20,000 for 1 hour<br/>then an IP is removed"]
  J --> K["AZs with no ENIs contract<br/>and billing stops"]
```

Port exhaustion protection also changed. Each IP supports **55,000 concurrent connections to a unique destination (destination IP, port, and protocol combination)**, and the gateway scales up to 32 IPs per AZ. When concurrent connections to one destination exceed about **40,000**, it adds an IP within about **5 minutes**; when they fall below **20,000** for about **1 hour**, it removes one. Compare that with 8 IPs per AZ on a zonal NAT gateway: the default ceiling is four times higher.

### 2.3 Creating one — CLI and Terraform

```bash
# Regional NAT gateway in automatic mode (public)
aws ec2 create-nat-gateway \
  --vpc-id vpc-0abc1234 \
  --availability-mode regional \
  --connectivity-type public \
  --tag-specifications 'ResourceType=natgateway,Tags=[{Key=Name,Value=rnat-prod}]'

# State and the automatically created route table
aws ec2 describe-nat-gateways --nat-gateway-ids nat-0abc1234 \
  --query 'NatGateways[0].{state:State, mode:AvailabilityMode, routeTable:RouteTableId}'
```

The Terraform AWS provider (6.75.0 as of 2026-12-03) supports `availability_mode` and the `availability_zone_address` block. **Omitting `availability_zone_address` gives automatic mode**; specifying it gives manual mode, where you must supply EIPs per AZ.

```hcl
# Automatic mode: omit availability_zone_address and AWS manages AZs and EIPs
resource "aws_nat_gateway" "regional" {
  vpc_id            = aws_vpc.main.id
  availability_mode = "regional"
  connectivity_type = "public"
}

# Private subnet routes point at the same RNAT ID regardless of AZ
resource "aws_route" "private_default" {
  route_table_id         = aws_route_table.private.id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.regional.id
}
```

The Regional NAT Gateway route table also accepts **AWS Transit Gateway as a valid route**. On the other hand, **private NAT is not supported**, so if you need to attach overlapping CIDR networks through a private NAT, use a zonal NAT gateway. It is also not supported in constrained Availability Zones.

### 2.4 When to keep zonal NAT gateways

- When you need private NAT — for example, tunneling overlapping VPC or on-premises CIDRs through a private NAT to Transit Gateway.
- When a partner firewall allowlist must stay fixed — automatic mode adds EIPs up to 32 as connections grow, so the allowlist moves. Pin EIPs in manual mode or use a zonal NAT gateway.
- When you need per-AZ EIP control or operate in constrained AZs.

## 3. Gateway Endpoint vs Interface Endpoint — PrivateLink

### 3.1 How the two differ

| Item | Gateway endpoint | Interface endpoint (AWS PrivateLink) |
|---|---|---|
| Targets | S3, DynamoDB, S3 Express One Zone | Most AWS services and your own or partner services |
| Cost | $0 additional | Hourly per AZ + data processing |
| Mechanism | Prefix list route in route tables | Endpoint ENI in chosen subnets, reached via DNS |
| Outside the VPC | No — cannot be used from VPN, Direct Connect, peering, or Transit Gateway | Yes — on premises, other VPCs and Regions, service exposure |
| DNS | Not needed (routing handles it) | Private DNS resolves the public endpoint name to private IPs |
| Bandwidth and MTU | Follows VPC routing | Starts at 10 Gbps per AZ per endpoint, scales to 100 Gbps; MTU 8,500 bytes |

An interface endpoint creates **an ENI in every subnet you specify and consumes one subnet IP per ENI**. In IP-tight EKS environments, remember that endpoint count × AZ count comes out of your subnet space first.

### 3.2 PrivateLink data processing pricing

Interface endpoints carry an hourly per-AZ charge, and data processing is tiered by the **combined monthly volume across all interface endpoints in a Region**.

| Monthly volume per Region | Data processing per GB |
|---|---|
| First 1 PB | $0.01 |
| Next 4 PB | $0.006 |
| Over 5 PB | $0.004 |

These tiers have applied since July 2021 and were designed for workloads that read high-volume services such as S3 and Kinesis through interface endpoints. That does not make an interface endpoint cheaper than a gateway endpoint for S3. A gateway endpoint is $0 regardless of volume, so **S3 traffic from inside the VPC is always cheapest through the gateway endpoint**.

### 3.3 S3: run both, and split private DNS

To reach S3 privately from on premises you need an interface endpoint. But if you enable private DNS on it, **all S3 traffic inside the VPC also goes through the paid interface endpoint**, losing the free gateway path. The combination AWS documents is the answer.

- Applications inside the VPC use the **gateway endpoint** (free).
- On-premises applications use the **interface endpoint**, reached through an inbound Resolver endpoint.

The setting that enables this is **"Private DNS only for inbound Resolver endpoint"** (`PrivateDnsOnlyForInboundResolverEndpoint`). Turn it on in the interface endpoint's private DNS options, and in-VPC traffic keeps using the gateway endpoint while only on-premises traffic uses the interface endpoint.

Two cautions.

1. This option can only be configured for services that offer both gateway and interface endpoints — in practice, an **S3 interface endpoint**.
2. **A gateway endpoint for the same service must already exist in the VPC.** Without one, creation fails with `InvalidParameter: To set PrivateDnsOnlyForInboundResolverEndpoint to true, the VPC ... must have a Gateway endpoint for the service.`

The Terraform AWS provider has a related issue. When the `dns_options` block is omitted, the provider fills this value in as **true by default**, so creating an interface endpoint without a gateway endpoint fails (#46404, opened 2026-02, still open as of the 2026-03 update). Setting the value explicitly is safer in Terraform.

```hcl
# 1) Free gateway endpoint — for S3 traffic inside the VPC
resource "aws_vpc_endpoint" "s3_gateway" {
  vpc_id            = aws_vpc.main.id
  service_name      = "com.amazonaws.ap-northeast-2.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.private.id]
}

# 2) S3 interface endpoint for on-premises traffic — keeps in-VPC traffic on the gateway
resource "aws_vpc_endpoint" "s3_interface" {
  vpc_id              = aws_vpc.main.id
  service_name        = "com.amazonaws.ap-northeast-2.s3"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = aws_subnet.private[*].id
  security_group_ids  = [aws_security_group.endpoint.id]
  private_dns_enabled = true

  dns_options {
    private_dns_only_for_inbound_resolver_endpoint = true
  }
}
```

Re-check gateway endpoint route associations **every time you add subnets**. Have the module that creates private route tables add them to `route_table_ids` automatically, and periodically compare the list with `describe-vpc-endpoints`.

### 3.4 Endpoint quotas and bandwidth

| Quota | Default |
|---|---|
| Interface + Gateway Load Balancer endpoints per VPC | 50 (adjustable) |
| Gateway endpoints per Region | 20 (adjustable), up to 255 per VPC |
| Resource endpoints per VPC | 200 (adjustable) |
| Service network endpoints per VPC | 50 (adjustable) |
| Characters per endpoint policy | 20,480 (not adjustable) |
| Endpoint bandwidth | 10 Gbps per AZ by default, scales to 100 Gbps |
| MTU | 8,500 bytes |

Endpoints **drop packets larger than 8,500 bytes and do not support Path MTU Discovery** (no ICMP Fragmentation Needed is generated). They do clamp MSS, so TCP usually works, but UDP protocols with large packets need their MTU adjusted. For reference, VPC Lattice resource and service network endpoints get **500 Gbps per AZ** in most Regions.

## 4. Choosing how VPCs connect — Peering, Transit Gateway, VPC Lattice, Cloud WAN

### 4.1 At a glance

| Item | VPC peering | Transit Gateway | VPC Lattice | AWS Cloud WAN |
|---|---|---|---|---|
| Shape | 1:1 between VPCs | Regional hub | L7 service network | Multi-Region global backbone |
| Scaling unit | One per pair | 5,000 attachments per TGW | Per service or resource | Policy and segments |
| Overlapping CIDR | Not allowed | Isolated by routing | Irrelevant | Irrelevant |
| Highlights | Non-transitive, free in same AZ | Route table isolation, PBR | IAM auth, weighted routing | Declarative policy, auto-accept |
| Bandwidth | Per pair | Up to 100 Gbps per VPC attachment per AZ | 500 Gbps per AZ on Lattice endpoints | Global |

### 4.2 VPC peering — cheapest, and gets complex fastest

Peering is 1:1 and **non-transitive**. If A peers with B and B peers with C, A cannot reach C. Overlapping CIDRs cannot be peered. Connections grow quadratically: `n × (n − 1) / 2`, so **a full mesh of 10 VPCs needs 45 peerings**. In return, peered traffic within the same AZ is free and latency is the lowest. For **a single pair with heavy data transfer** (a data lake VPC and an analytics VPC, for example) it is still a good choice.

### 4.3 Transit Gateway — the regional hub standard

Transit Gateway (TGW) attaches each VPC once to a hub and uses route tables to isolate and steer traffic. Key figures from the December 2026 documentation:

- **5,000 attachments per TGW** (adjustable); 5 TGWs per account per Region; 5 TGWs per VPC
- 20 route tables per TGW (adjustable), **20 policy tables per TGW (not adjustable)**, 200 customer-managed policy entries across a TGW
- 10,000 routes combined across all route tables on a single TGW
- **Up to 100 Gbps each direction per VPC attachment per AZ** (100 ingress and 100 egress), 7.5 million packets per second per AZ

Routing is destination-based by default, but **Policy-Based Routing (PBR)** classifies flows by **source and destination CIDR, port, and protocol** and sends them to a different route table. Policy tables pick a route table with first-match rules and add no charge. TGWs are shared across accounts and organizations with AWS RAM. A Regional NAT Gateway route table can also point at a TGW.

### 4.4 VPC Lattice — L7 service networks and TCP resources

VPC Lattice is a **service connectivity** layer, not a network layer.

- **Lattice services**: HTTP, HTTPS, and gRPC service networks. Service-to-service calls can use **IAM authentication**, weighted routing, and listener rules, and overlapping CIDRs do not matter. Default bandwidth is 10 Gbps per service per AZ.
- **VPC Resources**: expose databases, on-premises endpoints, IPs, DNS names, ARNs, or CIDR ranges. **TCP only, and unidirectional from consumer to resource.** A resource gateway is the entry point in the provider VPC, and CIDR resources are reached through a tunnel endpoint (GENEVE encapsulation). Resource configurations and service networks are shared with RAM and allow overlapping CIDRs.

### 4.5 AWS Cloud WAN

Cloud WAN ties VPCs, VPNs, and Direct Connect connections across Regions into one **declarative network policy** (core network, segments, attachment policies). The per-attachment cost is higher than TGW, but you do not repeat the same configuration Region by Region.

```mermaid
flowchart TB
  S["Need VPC-to-VPC or<br/>on-premises connectivity"] --> Q1{"Only AWS services<br/>involved?"}
  Q1 -->|"Yes"| Q2{"S3 or DynamoDB<br/>family?"}
  Q2 -->|"Yes"| G["Gateway endpoint<br/>$0 additional"]
  Q2 -->|"No"| I["Interface endpoint<br/>hourly per AZ + per GB"]
  Q1 -->|"No"| Q3{"L7 HTTP or gRPC<br/>service calls?"}
  Q3 -->|"Yes"| L["VPC Lattice<br/>IAM auth · weighted routing"]
  Q3 -->|"No"| Q4{"Only 2–3 VPCs?"}
  Q4 -->|"Yes"| P["VPC peering<br/>1:1 · non-transitive"]
  Q4 -->|"No"| Q5{"Multi-Region policy<br/>global backbone?"}
  Q5 -->|"Yes"| CW["AWS Cloud WAN"]
  Q5 -->|"No"| T["Transit Gateway<br/>regional hub · route isolation"]
```

### 4.6 How to choose, in order

1. If the traffic is **only to AWS services**, look at endpoints first. S3 and DynamoDB mean a free gateway endpoint; everything else means an interface endpoint.
2. If it is **L7 service-to-service calls** (HTTP, gRPC), look at VPC Lattice. Without the need for IAM auth and weighted routing, PrivateLink interface endpoints are enough.
3. With **two or three VPCs**, peering wins on both cost and latency, provided CIDRs do not overlap.
4. When the **number of VPCs grows and you need isolation**, use Transit Gateway. Overlapping CIDRs go through private NAT (zonal) plus TGW.
5. When **multiple Regions must share one policy**, use Cloud WAN.

## 5. EKS subnet design and IP exhaustion defenses

### 5.1 Subnet size — /19 and control plane X-ENIs

In EKS, IP exhaustion starts in the **subnet address space**, not on the nodes. The default subnets eksctl creates are `/19`, giving 8,192 addresses. AWS reserves 5 in every subnet (network address, VPC router, DNS, reserved, broadcast), so the usable count is **8,187**.

The control plane uses addresses too. EKS creates **2–4 cross-account ENIs (X-ENIs)** in the subnets you specify at cluster creation, and during a cluster upgrade it creates new X-ENIs before deleting the old ones. Per the documentation, each cluster subnet needs at least 6 IP addresses, and **at least `/28` (16 addresses) is recommended**. Keeping cluster subnets separate from worker nodes at `/28` or larger is the safe pattern. For pod resources and probes on EKS 1.38, see [Kubernetes probes and resource limits in practice](/en/posts/k8s-probes-and-resources-design/), and for DNS see [Kubernetes DNS and CoreDNS in practice](/en/posts/kubernetes-dns-coredns-nodelocal-design/).

### 5.2 Four ways the VPC CNI gets IPs

By default the VPC CNI takes **secondary IPs one at a time** from the subnet of the node's primary ENI and hands them to pods. The number of ENIs per node and IPs per ENI depends on the instance type, so even large instances end up with lower pod density than expected. There are four levers against exhaustion.

- **Prefix delegation** — `ENABLE_PREFIX_DELEGATION=true`. IPv4 clusters need VPC CNI **1.9.0 or later**, IPv6 clusters need 1.10.1 or later, and the instances must be **AWS Nitro based**. Instead of individual secondary IPs, a **`/28` prefix (16 IPs)** is attached to the ENI and each pod gets a `/32` from it. IPv6 clusters use `/80` prefixes and have prefix delegation on by default. You can toggle it while pods are running, but kubelet `maxPods` needs a node restart or recycle to update.
- **Enhanced subnet discovery** — `ENABLE_SUBNET_DISCOVERY` (VPC CNI 1.18.0+, **on by default**). Secondary ENIs are created in whichever subnet has the most free IPs among the node's subnet and subnets tagged `kubernetes.io/role/cni`. If set to `false` or if `DescribeSubnets` lacks permission, only the node's subnet is used.
- **Custom networking** — place pods in a different subnet from the node. A secondary VPC CIDR from **RFC 6598 `100.64.0.0/10`** is recommended, and an `ENIConfig` custom resource names the pod subnet and security groups. The primary ENI still handles host-network pods and SNAT, so without prefix delegation the pod count per node drops. Existing nodes must be drained and replaced to pick up the ENIConfig.
- **IPv6 / dual-stack** — the fundamental fix. IPv6 clusters use `/80` prefix delegation by default, so IPv4 exhaustion disappears.

The classic prefix delegation failure is **subnet fragmentation**. If scattered secondary IPs leave no contiguous `/28` block, the ENI cannot take a prefix and the VPC CNI logs the following error.

```text
InsufficientCidrBlocks: The specified subnet does not have enough free cidr blocks to satisfy the request
```

The fixes are a **Subnet CIDR Reservation** to set space aside for prefixes, or a new subnet dedicated to prefixes with nodes moved there. The reservation type is `prefix`, and reserved space is not reassigned to other uses when IPs are released, so contiguous blocks stay contiguous.

```mermaid
flowchart TB
  A["Pod creation request"] --> B{"IPv6 or dual-stack<br/>cluster?"}
  B -->|"Yes"| C["/80 IPv6 prefix<br/>effectively no exhaustion"]
  B -->|"No"| D{"Prefix delegation<br/>enabled?"}
  D -->|"No"| E["One secondary IP at a time<br/>capped by ENI slots"]
  D -->|"Yes"| F["/28 on a Nitro ENI<br/>16 IPs per unit"]
  F --> G{"Contiguous /28<br/>free in the subnet?"}
  G -->|"No"| H["InsufficientCidrBlocks<br/>Subnet CIDR Reservation"]
  G -->|"Yes"| I["/32 taken from the prefix<br/>assigned to the pod"]
  E --> J["If the subnet runs out<br/>Custom Networking<br/>100.64.0.0/10 secondary CIDR"]
  H --> J
  J --> K["Separate node and pod subnets<br/>set in ENIConfig"]
```

### 5.3 Configuration examples

```bash
# 1) Subnet CIDR reservation — contiguous space for prefix delegation
aws ec2 create-subnet-cidr-reservation \
  --subnet-id subnet-0abc1234 \
  --reservation-type prefix \
  --cidr 10.0.16.0/24

# 2) Prefix delegation + warm pool — pre-scale with MINIMUM, keep WARM small
kubectl set env daemonset aws-node -n kube-system \
  ENABLE_PREFIX_DELEGATION=true \
  MINIMUM_IP_TARGET=30 \
  WARM_IP_TARGET=2

# 3) Check enhanced subnet discovery (on by default in 1.18.0+)
kubectl describe ds aws-node -n kube-system | grep ENABLE_SUBNET_DISCOVERY
```

The warm pool variables trade cost against EC2 API calls. The default is `WARM_ENI_TARGET=1`, which warms **one whole ENI and all of its IPs**. Setting `WARM_IP_TARGET` makes the CNI ignore `WARM_ENI_TARGET`. The documentation's recommended combination is **`MINIMUM_IP_TARGET` sized to the expected pod count and a small `WARM_IP_TARGET`**. For 30 pods per node, `WARM_IP_TARGET=30` holds 30 + 30 = 60 IPs, while `MINIMUM_IP_TARGET=30` with `WARM_IP_TARGET=2` holds 32 — roughly half. A very low `WARM_IP_TARGET` increases EC2 API calls and can cause throttling, so pair it with `MINIMUM_IP_TARGET` in large clusters.

With custom networking, `ENIConfig` selects the subnet and security groups.

```yaml
apiVersion: crd.k8s.amazonaws.com/v1alpha1
kind: ENIConfig
metadata:
  name: pods-a
spec:
  subnet: subnet-0podsubnet
  securityGroups:
    - sg-0podsg
```

```bash
kubectl set env daemonset aws-node -n kube-system \
  AWS_VPC_K8S_CNI_CUSTOM_NETWORK_CFG=true
# Then create new nodes and drain and replace the existing ones
```

If EKS must reach on-premises networks with overlapping CIDRs, review private NAT (zonal) on the Transit Gateway side; infrastructure like this is managed with [Terraform and OpenTofu in production](/en/posts/terraform-opentofu-iac-production-design/). Pod-to-pod policy is covered in [Kubernetes NetworkPolicy and Cilium](/en/posts/kubernetes-networkpolicy-cilium-ebpf-design/).

## 6. Checks, troubleshooting, and checklist

### 6.1 Operating checks

```bash
# 1) NAT gateway mode, state, VPC
aws ec2 describe-nat-gateways \
  --query 'NatGateways[].{id:NatGatewayId, mode:AvailabilityMode, state:State, vpc:VpcId}' \
  --output table

# 2) Free IPs per subnet — watch EKS subnets for exhaustion
aws ec2 describe-subnets --filters Name=vpc-id,Values=vpc-0abc1234 \
  --query 'Subnets[].{id:SubnetId, az:AvailabilityZone, cidr:CidrBlock, free:AvailableIpAddressCount}' \
  --output table

# 3) VPC CNI prefix and IP allocation errors
kubectl logs -n kube-system -l k8s-app=aws-node --tail=200 \
  | grep -iE 'InsufficientCidrBlocks|failed to allocate|ENI'

# 4) Private DNS options on interface endpoints
aws ec2 describe-vpc-endpoints \
  --filters Name=vpc-endpoint-type,Values=Interface \
  --query 'VpcEndpoints[].{svc:ServiceName, dns:DnsOptions.PrivateDnsOnlyForInboundResolverEndpoint, pdns:PrivateDnsEnabled}'
```

To confirm the path itself is the intended one, use VPC Reachability Analyzer from the source ENI to the target (an endpoint ENI or the S3 prefix list), or inspect VPC Flow Logs for traffic heading to NAT gateway ENIs. When the problem looks like performance, read [Linux TCP and kernel network tuning](/en/posts/linux-tcp-kernel-tuning-production-design/) and [Timeouts and connection pools](/en/posts/timeout-and-connection-pool-design/) together.

### 6.2 Troubleshooting by symptom

| Symptom | Cause | Check | Fix |
|---|---|---|---|
| S3 cost spikes with no errors | New subnet route table lacks the S3 prefix list route | `describe-route-tables` | Associate the gateway endpoint with every private route table |
| Internet latency + `DataTransfer-Regional-Bytes` | NAT gateway in another AZ | Compare AZ IDs | Zonal NAT per AZ or Regional NAT in automatic mode |
| Cross-AZ charges right after a new AZ deploy | Regional NAT still expanding (up to 60 min) | AZ list in `describe-nat-gateways` | Wait for expansion, or pre-enable AZs in manual mode |
| Regional NAT does not cover a new AZ | Manual mode or a constrained AZ | `AvailabilityMode` | Switch to automatic mode or use zonal in that AZ |
| Private NAT required | Regional NAT does not support it | — | Use a zonal NAT gateway with private connectivity |
| S3 traffic billed through an interface endpoint | Private DNS enabled for everything | `DnsOptions` | Gateway endpoint + only inbound Resolver |
| Interface endpoint creation fails with `InvalidParameter` | No gateway endpoint for the service | Error message | Create the gateway endpoint first |
| On-premises cannot reach a gateway endpoint | Gateway endpoints are VPC-only | — | Interface endpoint + inbound Resolver / Direct Connect |
| Pods fail with `InsufficientCidrBlocks` | Subnet fragmentation | aws-node logs | Subnet CIDR Reservation or a dedicated subnet |
| New pods will not schedule on a node | Subnet out of free IPs | `AvailableIpAddressCount` | Enhanced subnet discovery, custom networking |
| Fewer pods than the instance allows | ENI slot limit, prefix delegation off | `maxPods` | Prefix delegation + update kubelet `maxPods` |
| EC2 API throttling during scale-out | `WARM_IP_TARGET` too low | CNI logs | Pair with `MINIMUM_IP_TARGET` |
| `kubectl exec` or log streaming fails | Cluster subnet out of IPs (X-ENIs) | Free IPs in cluster subnets | Dedicated `/28` or larger cluster subnets |

### 6.3 A 12-item checklist

1. Does every private route table — including subnets created from secondary CIDRs — have S3 and DynamoDB gateway endpoint associations? Is this enforced in code?
2. Are workloads, mount targets, and NAT gateways in the same AZ **by AZ ID**?
3. Do you run one NAT gateway per AZ, or a Regional NAT Gateway in automatic mode?
4. Is the Regional NAT expansion delay (15–20 minutes on average, up to 60 minutes) reflected in deploy plans?
5. In manual mode, do you know that traffic in an AZ without NAT is randomly routed to an enabled AZ?
6. Which parts need zonal NAT because of private NAT or a fixed EIP allowlist?
7. For S3 interface endpoints, is "Private DNS only for inbound Resolver endpoint" on, and does the gateway endpoint exist first?
8. Are interface endpoints in at least two AZs, with subnet IPs, security groups, and endpoint policies reviewed?
9. Are endpoint quotas (50 interface per VPC, 20 gateway per Region) and the 20,480-character policy limit tracked?
10. Is the VPC interconnect choice (peering, TGW, Lattice, Cloud WAN) documented against VPC count, CIDR overlap, and L7 needs?
11. Are EKS subnets `/19` or larger, with dedicated `/28` or larger cluster subnets for X-ENIs?
12. Are prefix delegation, enhanced subnet discovery, custom networking, and warm pool tuning applied — and is there an IPv6 migration plan?

### 6.4 Closing

Three conclusions from this post.

First, **S3 and DynamoDB traffic is decided by the route table.** What matters is not whether a gateway endpoint exists but whether the route table of the subnet the traffic leaves from has the prefix list route. Check again whenever you add subnets.

Second, **cost starts inside one AZ.** Cross-AZ charges begin at the AZ boundary, so place NAT gateways, mount targets, and endpoints in the same AZ as the workload and verify by AZ ID rather than AZ name. A Regional NAT Gateway structurally reduces these mistakes, but expansion takes up to 60 minutes and private NAT is not supported.

Third, **VPC connectivity and EKS IPs get easier once you narrow the options first.** AWS services mean endpoints; L7 service calls mean VPC Lattice; two or three VPCs mean peering; many VPCs mean Transit Gateway; multi-Region policy means Cloud WAN. For EKS, the realistic stack is a `/19` subnet, dedicated `/28` cluster subnets, prefix delegation with subnet CIDR reservations, custom networking, and finally IPv6.
