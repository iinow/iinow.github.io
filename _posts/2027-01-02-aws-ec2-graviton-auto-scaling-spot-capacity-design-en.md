---
layout: post
title: "AWS EC2 & Auto Scaling in Practice: Graviton4/5, Spot & Mixed Instances, Warm Pools, ReplaceRootVolume, IMDSv2 & Capacity Reservations"
summary: "Graviton4/5 Seoul pricing and break-even, warm pools, ReplaceRootVolume, Spot interruptions, interruptible capacity reservations, and IMDSv2 enforcement."
image: /img/og/aws-ec2-graviton-auto-scaling-spot-capacity-design-en.png
image_alt: "AWS EC2 & Auto Scaling in Practice: Graviton4/5, Spot & Mixed Instances, Warm Pools, ReplaceRootVolume, IMDSv2 & Capacity Reservations"
category: Dev
lang: en
ref: aws-ec2-graviton-auto-scaling-spot-capacity-design
permalink: /en/posts/aws-ec2-graviton-auto-scaling-spot-capacity-design/
---

<dl class="facts">
  <div><dt>Graviton5 uplift</dt><dd>+25<small>%</small></dd></div>
  <div><dt>Seoul m9g.large</dt><dd class="long">$0.1203</dd></div>
  <div><dt>48xl EBS</dt><dd>72<small>Gbps</small></dd></div>
  <div><dt>Spot warning</dt><dd>2<small>min</small></dd></div>
</dl>

A Graviton generation change and Auto Scaling's new features change **both the cost math and the deployment procedure**. Graviton5 M9g costs 9% more per hour than M8g but claims up to 25% more performance; warm pools now work with mixed instances policies, yet Spot and instance weighting are still off the table. ReplaceRootVolume swaps the OS without terminating the instance, but it cannot be used with ELB or a warm pool, and an Interruptible Capacity Reservation lets you share spare capacity at the price of guaranteed termination two minutes after reclamation starts.

Amazon EC2 and EC2 Auto Scaling changed quite a bit through 2025 and 2026. Graviton5 (`M9g`, `C9g`, `R9g`, `T9g`) went general in 2026, while Graviton4 expanded into local NVMe (`8gd`), 600 Gbps networking (`8gn`), EBS-optimized (`8gb`), and storage-optimized (`I8ge`) families. Auto Scaling added **warm pools for mixed instances policies** (2025-11-04), the **`ReplaceRootVolume` strategy for instance refresh** and **instance lifecycle policies** (2025-11-20), **forced cancellation of instance refresh** (2025-09-24), **reservations-then-balanced AZ distribution** (2026-06-30), and **Distribution Segments** (2026-08). EC2 added **Interruptible Capacity Reservations** (2025-11-24) and keeps pushing **account- and organization-level IMDSv2 defaults and enforcement** (since 2024-03-25).

This guide works from official documentation (`docs.aws.amazon.com/ec2/`, `autoscaling/`, `savingsplans/`, the AWS News Blog, What's New, and the EC2 Instance Types Guide) and the AWS Price List (`AmazonEC2` ap-northeast-2 and us-east-1, published 2026-12-29), verified in late December 2026 and early January 2027. Dollar amounts are On-Demand Linux/Shared hourly rates in Seoul (`ap-northeast-2`) and N. Virginia (`us-east-1`); regional availability was cross-checked against the same price list's instance offerings and the instance types by Region documentation.

1. Choosing between Graviton4 and Graviton5 — specs, Seoul availability, pricing, and break-even
2. Auto Scaling design — mixed instances policies, deployment and refresh strategies, warm pools, reservation-first distribution
3. Running Spot Instances — pools, interruption signals, billing, Capacity Rebalancing
4. Capacity Reservations — ODCRs, Capacity Blocks, Interruptible Capacity Reservations
5. Security — IMDSv2 defaults and enforcement, Organizations declarative policies, safe migration
6. Working code — CLI and JSON examples and operational commands
7. Monitoring, troubleshooting, and a 12-item checklist

## 1. Choosing between Graviton4 and Graviton5 — specs, Seoul availability, pricing, and break-even

### 1.1 Graviton4 and Graviton5 at a glance

| Generation | What it is |
|---|---|
| Graviton4 (2024–) | AWS's Arm-based custom CPU with up to 30% better compute than Graviton3 (30% web, 40% database, 45% large Java). `R8g` GA 2024-07-09, `C8g` and `M8g` GA 2024-09-25. Up to 192 vCPUs and 1.5 TiB (`R8g`), up to 50 Gbps network and 40 Gbps EBS. `8gd` adds local NVMe up to 11.4 TB, `C8gn`/`R8gn`/`M8gn` reach 600 Gbps, `R8gb`/`C8gb`/`M8gb` are EBS-optimized at 150–300 Gbps, and `I8g`/`I8ge` use 3rd-gen Nitro SSDs (up to 45 TB and 120 TB) |
| Graviton5 (2025–2026) | 192 cores, 5x larger L3 cache, up to 33% lower inter-core latency, DDR5-8800 memory, PCIe Gen6, 6th-gen Nitro System with the **Nitro Isolation Engine** (formally verified isolation). Up to 25% better compute, 35% faster web, 35% faster ML inference, and 30% faster databases than Graviton4. Network bandwidth up 15% and EBS up 20% on average (100 Gbps network and 72 Gbps EBS at 48xlarge). `M9g`/`M9gd` GA 2026-06-09, `C9g`/`C9gd` 2026-06-30, `R9g`/`R9gd` 2026-08-31, burstable `T9g` 2026-11-20 |

In AWS's own framing, "as AI shifts from answering questions to taking actions, running code, using tools, evaluating results, and orchestrating multi-step tasks, the demand for CPU compute is growing rapidly." In practice, **5x L3 cache, DDR5-8800, and wider network/EBS pipes** directly benefit Java, Go, and container servers, caches, and midsize databases.

### 1.2 Graviton5 — M9g, C9g, R9g, T9g, and the new features

- **M9g and M9gd (GA 2026-06-09, blog 06-10).** First previewed at re:Invent on 2025-12-04. Sizes run from medium (1 vCPU, 4 GiB) to 48xlarge (192 vCPUs, 768 GiB) plus metal-48xl. At 48xlarge, network is 100 Gbps and EBS is 72 Gbps, twice the 8g generation. M9gd attaches up to 3 × 3,800 GB of local NVMe (about 11.4 TB) and delivers up to 30% higher storage performance and IOPS than M8gd.
- **C9g and C9gd (GA 2026-06-30).** Up to 25% higher performance per vCPU than C8g, up to 3x packet-processing performance, DDR5-8800, and 5x L3 cache. The 48xlarge and metal-48xl have 192 vCPUs, 384 GiB, 100 Gbps network, and 72 Gbps EBS.
- **R9g and R9gd (GA 2026-08-31).** 192 vCPUs and 1,536 GiB, up to 25% better compute per vCPU than R8g, and DDR5-5600 → 8800 MT/s. Not available in Seoul yet.
- **T9g (GA 2026-11-20).** Low-cost burstable instances on Graviton5 in four sizes (nano, micro, small, medium; all 2 vCPUs, up to 4 GiB). Up to 45% better price-performance than T4g, up to 2.3x compute, 1.5x network, and 2.8x EBS bandwidth, with the same Standard and Unlimited CPU credit model. Micro and small are Free Tier eligible, but Seoul is not among the launch Regions.
- **Instance Bandwidth Configuration (IBC).** Adjusts the EBS/VPC bandwidth split by up to 25%. `ebs-1` raises the baseline EBS bandwidth by 25% and reduces VPC by the same absolute amount; `vpc-1` does the reverse. **The combined total does not change**, and neither do PPS or EBS IOPS ratings. Supported on M8g, M9g, M8gd, M9gd, C8g, C9g, R8g, R9g, R8gd, R9gd, M8i, C8i, and more. Set it at launch or change it on a `Stopped` instance with `modify-instance-network-performance-options`. No extra charge.
- **Detailed NVMe performance statistics.** Nitro instance store volumes expose 11 high-resolution statistics (cumulative counters, queue length, latency histograms by I/O size) at up to 1-second granularity for free. Since 2025-09-16 these are available by default on all Nitro instances with local NVMe in commercial and China Regions, including Graviton5 local NVMe. Read them with `nvme-cli` (`sudo nvme amzn stats --details /dev/nvme1n1`) or the CloudWatch agent; counters do not persist across stop/start.
- **Nitro Isolation Engine.** AWS's new 6th-gen Nitro assurance on M9g, C9g, R9g, and T9g, using formal verification to mathematically guarantee isolation between instances and from AWS operators.

### 1.3 Instance timeline, 2025–2026

| Date | Change and meaning |
|---|---|
| `2025-04-21` | `C8gd`, `M8gd`, `R8gd` GA. Graviton4 with up to 11.4 TB local NVMe (6 × 1,900 GB), 12 sizes, 50 Gbps network, 40 Gbps EBS, IBC ±25% |
| `2025-06-30` | `C8gn` GA. 6th-gen Nitro card, up to 600 Gbps network and 60 Gbps EBS, 192 vCPUs, 384 GiB |
| `2025-08-29` | `I8ge` GA. 3rd-gen Nitro SSD, up to 120 TB (16 × 7,500 GB), 300 Gbps, 1,536 GiB, up to 60% more compute than Im4gn |
| `2025-09-15` | `R8gn` GA. Network-optimized memory family, up to 600 Gbps and 1,536 GiB |
| `2025-09-16` | Detailed 1-second performance statistics for local NVMe on all Nitro instances, at no charge |
| `2025-09-23` | `R8gb` GA. EBS-optimized, up to 150 Gbps EBS and 200 Gbps network (24xlarge at launch) |
| `2025-12-04` | `M9g` preview at re:Invent — Graviton5's first appearance |
| `2025-12-10` | `C8gb` GA. EBS-optimized, up to 150 Gbps, 24xlarge |
| `2025-12-17` | `M8gn` and `M8gb` GA. 6th-gen Nitro card, `M8gn` up to 600 Gbps, `M8gb` EBS-optimized |
| `2026-02-25` | Bare metal for `M8gn` and `M8gb` (`metal-24xl`, `metal-48xl`) |
| `2026-02-26` | `I8g.metal-48xl` GA. 45 TB NVMe, 100 Gbps network, 60 Gbps EBS |
| `2026-04-14` | Higher EBS performance for `C8gn`, `M8gn`, `R8gn` at 48xlarge and metal-48xl |
| `2026-06-09` | `M9g` and `M9gd` GA (blog 06-10). Graviton5, 192 vCPUs, 768 GiB, 100 Gbps network, 72 Gbps EBS |
| `2026-06-30` | `C9g` and `C9gd` GA. Up to 25% higher performance per vCPU than C8g |
| `2026-08-31` | `R9g` and `R9gd` GA. 192 vCPUs, 1,536 GiB |
| `2026-10-09` | `C9g` and `C9gd` added in Seoul, Singapore, and Malaysia |
| `2026-11-20` | `T9g` GA. Graviton5 burstable, up to 45% better price-performance than T4g |
| `2026-11-25` | `M9g` and `M9gd` added in Seoul, N. California, Canada, São Paulo, and more |

### 1.4 What you can buy in Seoul today

This is the 2026-12-29 price list (`ap-northeast-2`) cross-checked against the instance-types-by-Region documentation. If a type is absent from the price list, the Region does not sell it.

| Family | Seoul (`ap-northeast-2`) | Notes |
|---|---|---|
| `M9g`, `M9gd` | Yes (2026-11-25) | Graviton5 general purpose. `m9g.large` $0.12028/h |
| `C9g`, `C9gd` | Yes (2026-10-09) | Graviton5 compute. `c9g.xlarge` $0.19568/h |
| `R9g`, `R9gd` | No | Per price list and Region list. N. Virginia, Ohio, Oregon, Frankfurt only |
| `T9g` | No | Tokyo, Singapore, Sydney, Malaysia and 8 more Regions |
| `M8g`, `C8g`, `C8gd`, `R8g`, `R8gd` | Yes | Graviton4. `M8gd` is not in Seoul |
| `C8gn` | Yes | Graviton4 network-optimized, 600 Gbps |
| `M8gn`, `M8gb`, `C8gb`, `R8gb`, `R8gn` | No | Mostly N. Virginia and Oregon |
| `I8g`, `I8ge` | Yes | Includes `I8g.metal-48xl`. Storage optimized |

For Graviton5 in Seoul, pick among **M9g, M9gd, C9g, and C9gd**. If you truly need R9g, you either move Regions or stay on R8g, which Seoul does offer.

```mermaid
flowchart TB
  Q0{"x86-only binary?"}
  Q0 -- "Yes" --> X86["M7i · C7i · M8i"]
  Q0 -- "No" --> Q1{"Available in Seoul?"}
  Q1 -- "Yes" --> Q2{"Graviton5 gain over 9%?"}
  Q2 -- "Yes" --> G5["M9g · C9g"]
  Q2 -- "No" --> G4["M8g · C8g · R8g"]
  Q1 -- "No (R9g · T9g)" --> Q3{"Another Region OK?"}
  Q3 -- "Yes" --> OTHER["Graviton5 there"]
  Q3 -- "No" --> G4B["R8g · M8g"]
```

### 1.5 Pricing and break-even — Graviton5 costs 9% more

On-Demand Linux/Shared hourly rates in Seoul and N. Virginia (2026-12-29 price list).

| Instance | vCPU | Seoul | N. Virginia |
| --- | --- | --- | --- |
| `m8g.large` | 2 | $0.11034 | $0.08976 |
| `m9g.large` | 2 | $0.12028 | $0.09784 |
| `c8g.xlarge` | 4 | $0.17952 | $0.15952 |
| `c9g.xlarge` | 4 | $0.19568 | $0.17388 |
| `r8g.xlarge` | 4 | $0.28424 | $0.23564 |
| `r9g.xlarge` | 4 | — | $0.25684 |
| `m8g.48xlarge` | 192 | $10.59264 | $8.61696 |
| `m9g.48xlarge` | 192 | $11.54688 | $9.39264 |
| `m7g.xlarge` | 4 | $0.20060 | $0.16320 |
| `m7i.xlarge` | 4 | $0.24780 | $0.20160 |
| `m8i.xlarge` | 4 | $0.26018 | $0.21168 |
| `i8g.2xlarge` | 8 | $0.80520 | $0.68640 |
| `c8gn.4xlarge` | 16 | $1.07090 | $0.94800 |

In Seoul, the hourly cost per vCPU is $0.05517 for `m8g.large`, $0.06014 for `m9g.large`, $0.04488 for `c8g.xlarge`, $0.04892 for `c9g.xlarge`, and $0.07106 for `r8g.xlarge`.

- **The generation premium is exactly 9%.** `m9g.large ÷ m8g.large` = 0.12028 ÷ 0.11034 ≈ 1.090, and in N. Virginia 0.09784 ÷ 0.08976 ≈ 1.090. `c9g.xlarge ÷ c8g.xlarge` = 0.19568 ÷ 0.17952 ≈ 1.090, and `r9g.xlarge ÷ r8g.xlarge` (N. Virginia) = 0.12842 ÷ 0.11782 ≈ 1.090 — the same ratio everywhere. Graviton5's "up to 25%" only pays off if you clear the **9% price increase**.
- **Break-even math.** A 25% throughput gain gives 1.25 ÷ 1.09 ≈ 1.147, about 15% lower cost per unit of work. A 15% gain gives 1.15 ÷ 1.09 ≈ 1.055 (5.5% better); at 10% it is 1.10 ÷ 1.09 ≈ 1.009, essentially a wash. Because "up to 25%" carries benchmark conditions, measure a representative workload for at least a 9% gain before switching.
- **Across generations.** Graviton4 costs about 10% more per vCPU than Graviton3 (`m8g.large` 0.05517 vs `m7g.xlarge` 0.05015) while claiming up to 30% better performance, so up to about 18% better price-performance (1.30 ÷ 1.10). For a 4-vCPU xlarge in Seoul, `m8g.xlarge` is $0.22068, `m8i.xlarge` $0.26018, and `m7i.xlarge` $0.24780 — **M8g is over 15% cheaper per hour than Intel M8i** (0.26018 ÷ 0.22068 ≈ 1.179).
- **The Region premium is bigger.** For Graviton, Seoul is about 23% more expensive than N. Virginia (0.11034 ÷ 0.08976 ≈ 1.229). Choosing a Region (+23%) moves cost more than choosing a generation (+9%), so workloads without data-locality or latency requirements should look at the Region first.
- **Discount tools.** Per the AWS Decision Guide (updated 2026-06-22) and the Savings Plans documentation: Compute Savings Plans up to 66%, EC2 Instance Savings Plans up to 72% (a specific family in a Region), Database Savings Plans up to 35%, SageMaker AI Savings Plans up to 64%. Spot is up to 90% off, and **Savings Plans do not apply to Spot usage**. Savings Plans and Regional RI discounts do apply to Capacity Reservations (first to instances using them, then to unused reservations). When commitments overlap, they apply in the order RI → EC2 Instance SP → Compute SP. Commitments cannot be cancelled mid-term.

## 2. Auto Scaling design — mixed instances policies, deployment and refresh strategies, warm pools, reservation-first distribution

### 2.1 Mixed Instances Policy core fields

| Field | Default and meaning |
|---|---|
| `LaunchTemplate.Overrides` | The instance type list with `WeightedCapacity` (weights) or `InstanceRequirements` (attribute-based: vCPU and memory ranges). Attribute-based selection automatically includes newly released types |
| `OnDemandBaseCapacity` | Default 0. The **minimum amount filled with On-Demand first** as the group grows. If you use weighted units, express it in the same unit |
| `OnDemandPercentageAboveBaseCapacity` | Default 100 (0–100). The On-Demand share of capacity above the base. 20 means 20% On-Demand and 80% Spot for the remainder |
| `OnDemandAllocationStrategy` | `prioritized` (default without InstanceRequirements; follows Overrides order) or `lowest-price` (default with InstanceRequirements) |
| `SpotAllocationStrategy` | **Default `lowest-price` (not recommended).** Recommended: `price-capacity-optimized`; also `capacity-optimized`, `capacity-optimized-prioritized`, `lowest-price` |
| `SpotInstancePools` | Only valid with `lowest-price`. 1–20, default 2 |
| `SpotMaxPrice` | None by default (the On-Demand price acts as the cap). Setting it increases interruptions and is discouraged. Remove with an empty string `""` |
| `CapacityRebalance` | Top-level group property. `true` proactively replaces instances that receive a rebalance recommendation |
| `DistributionSegments` | Priority order across reservation types (ODCR → Capacity Block → Interruptible CR → On-Demand). Spot is not supported yet |

Changing an allocation strategy **does not retroactively affect running instances**; it applies to the next launches.

### 2.2 The four Spot allocation strategies

| Strategy | Use it for |
|---|---|
| `price-capacity-optimized` | **Recommended.** Looks at both price and real-time capacity to pick pools that are least likely to be interrupted and have the lowest possible price. The default choice for new groups |
| `capacity-optimized` | Picks the pool with the most available capacity from real-time data. For workloads with a high cost of interruption |
| `capacity-optimized-prioritized` | Capacity first, then your Overrides order on a best-effort basis. Not valid with `InstanceRequirements` |
| `lowest-price` | The lowest-priced `SpotInstancePools` pools per AZ. Highest interruption risk, not recommended, CLI only |

Note that Spot Instances launched with AMD SEV-SNP enabled carry an extra charge equal to 10% of the On-Demand hourly rate, but **price-based allocation strategies do not include that fee** in their calculation.

### 2.3 Designing the On-Demand/Spot mix

Capacity is split as "base plus a percentage of the rest." With `OnDemandBaseCapacity=2`, `OnDemandPercentageAboveBaseCapacity=30`, and a desired capacity of 20, the first 2 instances are On-Demand, and of the remaining 18, 30% are On-Demand and 70% Spot. Typically you put steady-state capacity in the On-Demand base and absorb spikes on Spot.

```json
"InstancesDistribution": {
  "OnDemandBaseCapacity": 2,
  "OnDemandPercentageAboveBaseCapacity": 30,
  "OnDemandAllocationStrategy": "prioritized",
  "SpotAllocationStrategy": "price-capacity-optimized"
}
```

The moment you mix in Spot, **interruption handling must be designed with it** (section 3). Spread across at least 10 instance types and, where possible, use `InstanceRequirements` (for example, 4 vCPUs and 16 GiB, arm64) so new types join the candidate pool automatically.

### 2.4 Auto Scaling change timeline, 2025–2026

| Date | Change and meaning |
|---|---|
| `2025-09-24` | **Forced cancellation of instance refresh.** Set `WaitForTransitioningInstances=false` on `CancelInstanceRefresh` (CLI `--no-wait-for-transitioning-instances`) to flip the status to `Cancelled` immediately without waiting for in-flight launches or terminations. All Regions including GovCloud |
| `2025-11-04` | **Warm pools for mixed instances policies.** Groups with multiple On-Demand instance types (manual list or attribute-based) can add a warm pool. All public and GovCloud Regions |
| `2025-11-20` | **Instance refresh `ReplaceRootVolume` strategy.** Replaces only the root EBS volume from a new AMI without stopping or terminating the instance. Launched in N. Virginia, Oregon, Ireland, and Singapore |
| `2025-11-20` | **Instance lifecycle policy.** When a termination lifecycle hook is abandoned or times out, the instance moves to `Retained` and waits for manual action. Same four launch Regions |
| `2025-11-20` | **`ImageId` in overrides.** Overrides of a mixed instances policy can specify an AMI; `AutoScalingServiceRolePolicy` gained `ec2:CreateReplaceRootVolumeTask` and dropped `events:DescribeRule` |
| `2026-06-30` | **reservations-then-balanced AZ distribution.** Fills Capacity Reservations first, then spreads remaining capacity evenly across AZs. All commercial Regions, no extra charge |
| `2026-08-13` | `InstanceIds` on `TerminateInstanceInAutoScalingGroup` — terminate multiple instances in one call and return the Activity list |
| `2026-08-25` | **Distribution Segments.** Consume ODCRs, Capacity Blocks, interruptible CRs, and On-Demand in a priority order |

### 2.5 Two instance refresh strategies — Rolling vs ReplaceRootVolume

| Strategy | What it does and its limits |
|---|---|
| `Rolling` (default) | Terminates old instances and launches new ones in batches. With `MinHealthyPercentage=100` it launches new instances before terminating old ones. Works with ELB-attached groups, but faces launch failures (`ICE`) when capacity is short |
| `ReplaceRootVolume` | Swaps **only the root EBS volume** of a running instance for one built from a new AMI. Keeps network interfaces and IPs, non-root EBS volumes, instance store data, security groups, and IAM roles. The original root volume is deleted after a successful swap; if replacement fails, the instance is marked for termination and replaced by a new one |

Requirements and limitations for `ReplaceRootVolume`:

- The group must use a **mixed instances policy**, **every override must specify an `ImageId`**, and the AMI must have a **single root volume**.
- All instances must match the group's launch template configuration, and the refresh's desired configuration must include a mixed instances policy with `ImageId` overrides.
- The launch template version must be **explicit** — not `$Latest` or `$Default`.
- You cannot start it if the group contains an instance type that is not in the mixed instances policy, and during the refresh you can only attach types present in the desired configuration.
- **You cannot start it on a group with a warm pool**, nor add a warm pool to a group with an active `ReplaceRootVolume` refresh.
- As the documentation puts it, **"Root volume replacement doesn't support Elastic Load Balancing."** It also does not support multi-volume AMIs.
- The application keeps running on the original instance until the swap, at which point the **instance reboots** (the docs' own hook example: "gracefully shut down your application before the root volume is replaced and the instance is rebooted"). It is not zero-downtime, so pair it with a maintenance window or lifecycle hooks.

The lifecycle states are `ReplacingRootVolume` → `ReplacingRootVolume:Wait` (with a termination hook) → `ReplacingRootVolume:Proceed` → `RootVolumeReplaced`. If a launch hook exists, the instance then pauses at `Pending:Wait`; the hook notification's `Action` field is `ReplaceRootVolume`. Auto Scaling health-checks instances after the swap and terminates/replaces any that fail.

```mermaid
flowchart TB
  Q1{"Behind an ELB?"}
  Q1 -- "Yes" --> R["Rolling"]
  Q1 -- "No" --> Q2{"OS or AMI only?"}
  Q2 -- "Yes" --> Q3{"Warm pool present?"}
  Q3 -- "Yes" --> R
  Q3 -- "No" --> RRV["ReplaceRootVolume"]
  Q2 -- "No · replace instance" --> R
```

```json
{
  "AutoScalingGroupName": "web-asg",
  "Strategy": "ReplaceRootVolume",
  "DesiredConfiguration": {
    "MixedInstancesPolicy": {
      "LaunchTemplate": {
        "LaunchTemplateSpecification": { "LaunchTemplateId": "lt-0123456789abcdef0", "Version": "3" },
        "Overrides": [
          { "InstanceType": "m8g.xlarge", "ImageId": "ami-0123456789abcdef0" },
          { "InstanceType": "m7g.xlarge", "ImageId": "ami-0123456789abcdef1" }
        ]
      }
    }
  },
  "Preferences": { "InstanceWarmup": 60, "MinHealthyPercentage": 90, "AutoRollback": true }
}
```

```bash
aws autoscaling start-instance-refresh --cli-input-json file://rrv-refresh.json
```

### 2.6 Refresh defaults and the instance maintenance policy

CLI/SDK defaults, with console differences noted.

| Setting | Default |
|---|---|
| `AutoRollback` | `false` (disabled) |
| `BakeTime` | 0 seconds |
| `Checkpoints`, `CheckpointDelay` | Disabled, default delay 3600 s (1 hour) |
| `InstanceWarmup` | The group's default instance warmup, otherwise the health check grace period |
| `MaxHealthyPercentage` | From the instance maintenance policy, otherwise 100 (null) |
| `MinHealthyPercentage` | From the policy, otherwise 90 |
| `SkipMatching` | CLI `false` (console enabled) |
| `ScaleInProtectedInstances` | CLI `Wait` (console `Ignore`) |
| `StandbyInstances` | CLI `Wait` (console `Ignore`) |

`Wait` waits one hour and then fails the refresh if the instances are still not released. An instance maintenance policy needs **both** `MinHealthyPercentage` (0–100) and `MaxHealthyPercentage` (100–200), and their difference cannot exceed 100 (set both to -1 to clear). Without a policy, the default behavior is terminate-and-launch for health check failures, instance refresh, and maximum instance lifetime, and launch-before-terminate for rebalancing. **Forced Spot interruptions ignore the minimum healthy threshold**, so even 100% cannot prevent a Spot reclaim.

### 2.7 Warm pools — faster scale-out at a cost and with constraints

A warm pool keeps pre-initialized instances beside the group and hands them out on scale-out (a warm start). Instances taken from the pool count toward desired capacity.

- **State.** `Stopped` (default; you pay only for volumes and Elastic IPs), `Running`, or `Hibernated` (needs `HibernationOptions`). The root device must be EBS; instance-store roots cannot be stopped or hibernated.
- **Size.** By default `max capacity − desired capacity`; with `MaxGroupPreparedCapacity` it becomes that value − desired capacity. `MinSize` defaults to 0. Setting both equal fixes the pool size. If desired exceeds `MaxGroupPreparedCapacity`, the pool is 0.
- **Reuse.** Only with `ReuseOnScaleIn=true` do scaled-in instances return to the pool (the default is terminate).
- **Hooks.** On entering the pool, Auto Scaling stops or hibernates instances without waiting for user data to finish, so a **launch lifecycle hook** is needed to hold them until initialization completes. Without one, instances not yet ready can enter service.
- **With mixed instances.** Auto Scaling first warm-starts using the instance types present in the pool, and if that fails, cold-starts from all types in the mixed instances policy.
- **Limits.** Groups with instance weighting cannot use warm pools, and **Spot Instances are not supported** (On-Demand only). AZ capacity shortages or an exhausted pool cause a cold start; a pool instance that fails to initialize is treated as a failed launch and terminated. In ECS clusters the agent may register early, so configure the agent configuration variable. Warm pools do not work with Distribution Segments, and instance maintenance policy healthy percentages apply **separately** to the group and the warm pool.

### 2.8 Reservation targeting — reservations-then-balanced and Distribution Segments

Auto Scaling consumes reservations through `CapacityReservationSpecification`. The preference is `default` (use the launch template / open reservations), `capacity-reservations-only` (fail launch without a reservation), `capacity-reservations-first` (reservation first, then On-Demand), or `none` (never use reservations). The target is an individual CR ID, a **Capacity Reservation Resource Group ARN**, open (no target), or from the launch template — and only **one CR ID or one group ARN** may be specified.

- **reservations-then-balanced (2026-06-30).** Set via `AvailabilityZoneDistribution.CapacityDistributionStrategy`. It fills the group's Capacity Reservations first and then distributes remaining capacity evenly across AZs. It supports **ODCRs, Capacity Blocks, and Interruptible CRs** and costs nothing extra in all commercial Regions. You must specify the target by CR group ARN or CR ID. On scale-in, Auto Scaling removes instances outside reservations first, then reserved instances starting with the AZ that has the most reserved instances. Because reservation utilization takes priority over even AZ distribution, AWS recommends it for cost-sensitive GPU, HPC, and ML workloads.
- **Distribution Segments (2026-08).** List `TargetCapacityTypes` in priority order under `InstancesDistribution.DistributionSegments`: `on-demand-capacity-reservation`, `capacity-block`, `interruptible-capacity-reservation`, `on-demand`. Only **one segment per group** is supported; if included, `on-demand` must be **last** — omit it and launches fail when reservations run out. Spot is not a valid target type. Only the `default` reservation preference and the `prioritized` On-Demand strategy are allowed, and warm pools do not work with it. Scale-in terminates in **reverse priority order** (On-Demand → Interruptible → Capacity Block → ODCR).

```json
"InstancesDistribution": {
  "DistributionSegments": [
    {
      "TargetCapacityTypes": [
        "on-demand-capacity-reservation",
        "capacity-block",
        "interruptible-capacity-reservation",
        "on-demand"
      ]
    }
  ]
}
```

## 3. Running Spot Instances — pools, interruption signals, billing, Capacity Rebalancing

### 3.1 Spot pools and pricing

A **Spot capacity pool is the set of unused capacity with the same instance type in the same Availability Zone**. Each pool has its own price, set by EC2 and adjusted gradually based on long-term supply and demand rather than by bidding. EC2 reclaims capacity when needed, and discounts reach **up to 90%** versus On-Demand. You can see current prices, but future interruption rates are not guaranteed.

The Spot best-practices guide emphasizes flexibility:

- **Instance type and AZ flexibility.** A good rule of thumb is at least **10 instance types** per workload and all AZs. If the workload scales vertically, include larger sizes; if it only scales horizontally, older generations are also candidates.
- **Attribute-based instance type selection.** Describe vCPU and memory requirements and let EC2 Auto Scaling pick types, so newly released types join automatically.
- **Spot placement score.** You can query a success likelihood score (1–10) per Region or AZ, but it is only a point-in-time recommendation.
- **Poor fits.** Do not use Spot for inflexible, stateful, fault-intolerant, or tightly coupled workloads. Failing over to On-Demand on interruption is also discouraged: it can drive up interruptions for other Spot instances and make On-Demand of the same type and AZ harder to get.

### 3.2 Interruption signals and behavior

- **Two-minute interruption notice.** Two minutes before EC2 stops or terminates a Spot Instance, it emits an EventBridge event (`detail-type`: `EC2 Spot Instance Interruption Warning`, `detail.instance-action`: `hibernate`, `stop`, or `terminate`) and writes instance metadata (`/latest/meta-data/spot/instance-action`). AWS recommends checking every 5 seconds, and notices are best effort. With hibernation, the notice arrives but there is no two-minute warning because hibernation begins immediately.
- **Rebalance recommendation.** A signal that interruption risk is elevated; it may arrive before the two-minute notice or at the same time. It appears as the EventBridge event `EC2 Instance Rebalance Recommendation` and metadata `/latest/meta-data/events/recommendations/rebalance` (`noticeTime`). Only Spot Instances launched after 2020-11-05 support it.
- **Three interruption behaviors.** `terminate` (default), `stop` (persistent request with no launch group; EC2 restarts it when capacity returns in the same AZ and type; while stopped you pay only for preserved EBS), and `hibernate` (hibernation prerequisites; `HibernationOptions.Configured=true` forces `hibernate`).
- **Auto Scaling.** When Spot is terminated, Auto Scaling keeps requesting Spot to hold desired capacity. Without a maximum price, the On-Demand price acts as the cap.

```mermaid
sequenceDiagram
  participant Spot as EC2 Spot
  participant EB as EventBridge
  participant App as Instance
  participant ASG as Auto Scaling
  Spot->>ASG: Rebalance recommendation
  ASG->>ASG: Launch replacement first
  Spot->>EB: Interruption Warning
  EB->>App: Two-minute notice
  App->>App: Checkpoint and drain
  Spot->>App: Stop or terminate after 2 min
  ASG->>ASG: Replace if capacity drops
```

### 3.3 Billing on interruption

| Situation | Billing |
|---|---|
| EC2 interrupts within the first hour (Windows/Linux, excluding SUSE) | **No charge** |
| EC2 interrupts after the first hour (Windows/Linux) | Charged for seconds used |
| You stop or terminate | Charged for seconds used (SUSE has separate full-hour rules) |
| A stopped Spot Instance | Only the preserved EBS volumes |
| Savings Plans | Do not apply to Spot usage |

For SUSE, if EC2 interrupts the instance, the first hour is free and later hours are charged for full hours used plus no charge for the interrupted partial hour.

### 3.4 Receiving interruption signals through EventBridge and metadata

```bash
aws events put-rule --name spot-interruption-warning \
  --event-pattern '{"source":["aws.ec2"],"detail-type":["EC2 Spot Instance Interruption Warning"]}'
```

Inside the instance, check the same signal in metadata; a 404 means no notice yet.

```bash
TOKEN=$(curl -s -X PUT "http://169.254.169.254/latest/api/token" \
  -H "X-aws-ec2-metadata-token-ttl-seconds: 60")
curl -s -H "X-aws-ec2-metadata-token: $TOKEN" \
  http://169.254.169.254/latest/meta-data/spot/instance-action
```

Your Spot shutdown handling (Lambda, Systems Manager, container lifecycle hook) must finish **within two minutes**. With Capacity Rebalancing, the replacement is already launching, so on notice the old instance only needs to checkpoint and drain.

### 3.5 Capacity Rebalancing

Setting `CapacityRebalance=true` on a mixed instances group makes Auto Scaling **proactively replace** Spot Instances that receive a rebalance recommendation.

- It waits until the new Spot Instance passes its health check before terminating the old one. To allow replacement near maximum capacity, **Auto Scaling can temporarily exceed the group's maximum size by up to 10% of desired capacity**.
- It only launches a new instance if it offers **the same or better availability**; otherwise it waits and re-assesses.
- Enabling it does not raise the Spot interruption rate itself, but proactive replacement means more instances may be replaced.
- Instances protected from scale-in are not replaced on rebalance (protection does not stop a Spot interruption).
- Available in all commercial Regions except Middle East (UAE). Pair it with `price-capacity-optimized` so replacements are also low-risk.

## 4. Capacity Reservations — ODCRs, Capacity Blocks, Interruptible CRs

### 4.1 On-Demand Capacity Reservation (ODCR) basics

A Capacity Reservation holds capacity in a specific AZ for as long as you want. Its attributes are **Availability Zone, instance type, platform (OS), and tenancy**, and only matching instances run in it.

- **Open vs targeted.** Open automatically matches new and existing instances with matching attributes. Targeted accepts only instances that explicitly target the reservation. Future-dated reservations can only be targeted at creation; you can switch to open after they become active.
- **Billing.** You are charged the **equivalent On-Demand rate** whether you use it or not; when a matching instance runs, you pay only for the instance. Billing is per-second with a 60-second minimum. Example: of 20 reserved instances with 15 running, you pay for 15 active and 5 unused.
- **Discounts.** Savings Plans and Regional RI discounts apply to reservations (first to instance usage). Zonal RIs do not.
- **Capacity Reservation Resource Groups.** You can launch via a group ARN; a single instance launch can target only one reservation type, so use EC2 Fleet or an Auto Scaling group to span multiple reservation types.

### 4.2 Interruptible Capacity Reservations (2025-11-24)

This feature lets you temporarily lend unused ODCR capacity to other teams or accounts and reclaim it whenever you need. There is no extra charge.

- **Creating (owner).** The source ODCR must be `active`, have no end date, and have unused capacity. There is **one interruptible allocation per source reservation**, up to **1,000 instances** at a time. Creating it moves that allocation from the source into a new interruptible reservation, with the link between them retained.
- **Reclaiming.** When the owner reduces the allocation, EC2 reclaims available instances first, then running ones. Running consumer instances receive a **two-minute EventBridge warning**, then shut down and terminate, and the capacity returns to the source reservation for immediate use. Reclamation can take a few minutes depending on instance type and shutdown time. Track it in the source reservation's `interruptibleCapacityAllocation` (`instance-count`, `target-instance-count`, `status` from `updating` to `active`).
- **Consumer.** Interruptible reservations are targeted by default, so **launches must target them explicitly**. They **cannot be added to capacity reservation groups**, and on reclamation consumer instances are **terminated with no fallback to On-Demand or Spot**. Use them only for interruptible, checkpointable workloads. They can be shared with other accounts, OUs, or the organization via AWS RAM.
- **Not directly editable.** You cannot modify or cancel an interruptible reservation directly; changes go through the source reservation's allocation. The owner can only view, launch, tag, share, and assign billing. Reducing the allocation to zero cancels the reservation by default; `zero-size-preference retain` keeps it active at zero instances for later reuse.

**Billing split.** The source reservation is billed for `total − allocated` and the interruptible reservation for `allocated`, as a separate reservation. The owner keeps paying for unused allocated capacity, and the consumer pays On-Demand rates for the instances it actually runs. If 30 of 60 instances run for 4 hours, the consumer pays 30 × 4 = 120 instance-hours and the owner pays for the remaining unused portion.

**Observability.** Two EventBridge events: `EC2 Capacity Reservation Instance Interruption Warning` for consumer instances two minutes ahead (`instance-id`, `instance-action: terminate`, `instance-termination-time`, `azId`), and `EC2 Interruptible Capacity Reservation Allocation Reclamation Completed` for the owner. CloudTrail records `InterruptibleCapacityReservationCreated`, `...AllocationUpdated`, `...Cancelled`, `CapacityReservationModified`, and `InterruptibleCapacityReservationInstancesTerminated`.

```bash
# Owner: lend 10 unused instances as an interruptible reservation
aws ec2 create-interruptible-capacity-reservation-allocation \
  --capacity-reservation-id cr-1234567890abcdef0 --instance-count 10

# Owner: grow the allocation to 80 (or reclaim back down to it)
aws ec2 update-interruptible-capacity-reservation-allocation \
  --capacity-reservation-id cr-1234567890abcdef0 --target-instance-count 80

# Consumer: target the reservation like any Capacity Reservation
aws ec2 run-instances --image-id ami-0123456789abcdef0 --instance-type r7i.4xlarge \
  --capacity-reservation-specification '{"CapacityReservationPreference":"capacity-reservations-only","CapacityReservationTarget":{"CapacityReservationIds":["cr-0interruptible123"]}}'
```

### 4.3 Capacity Blocks for ML

A block reservation for accelerator training: reserve a start time up to **8 weeks ahead**. Durations are **1–14 days** or multiples of 7 days up to **182 days**; up to 64 instances per block and 256 instances across blocks. Searches accept up to 10 instance types, and the API returns up to 6 offerings (10 in the console), ranked by earliest start. **All blocks end at 11:30 UTC**, and the price is charged upfront and does not change afterward. Auto Scaling consumes them through the `capacity-block` type in Distribution Segments.

### 4.4 Which reservation to pick

```mermaid
flowchart TB
  Q1{"Can it be interrupted?"}
  Q1 -- "Yes" --> Q2{"GPU training block?"}
  Q2 -- "Yes" --> CB["Capacity Block"]
  Q2 -- "No" --> Q3{"Spare ODCR to lend?"}
  Q3 -- "Yes" --> ICR["Interruptible CR"]
  Q3 -- "No" --> SPOT["Spot<br/>price-capacity-optimized"]
  Q1 -- "No" --> Q4{"Need guaranteed capacity?"}
  Q4 -- "Yes" --> ODCR["ODCR Targeted"]
  Q4 -- "No" --> OD["On-Demand + Savings Plans"]
```

## 5. Security — IMDSv2 defaults, enforcement, and safe migration

### 5.1 How IMDSv2 works

IMDSv2 is session-oriented. You send `PUT http://169.254.169.254/latest/api/token` with `X-aws-ec2-metadata-token-ttl-seconds` (1–21,600 seconds, up to 6 hours) to get a token, then include `X-aws-ec2-metadata-token` on every `GET`. A missing or expired token returns `401 Unauthorized`. Tokens are instance-specific and cannot be used elsewhere. Only `GET` and `HEAD` are allowed, and a `PUT` with an `X-Forwarded-For` header is rejected. The default hop limit is 1, so containers need 2. Nitro instances in IPv6 dual-stack subnets can also use `fd00:ec2::254`.

### 5.2 Three layers — defaults, enforcement, and organization policy

| Mechanism | What it does |
|---|---|
| Account/Region default (2024-03-25) | New instances start with `HttpTokens=required` and hop limit 2. **Existing instances are not changed**, and launches can override it. Configured per Region |
| Account/Region enforcement (`HttpTokensEnforced=enabled`) | **Launch fails** unless the resolved setting is `required`. It does not change existing instances' IMDS version, but blocks re-enabling IMDSv1 on instances where it is disabled |
| Organizations declarative policy | Applies `http_tokens`, `http_put_response_hop_limit`, `http_endpoint`, `instance_metadata_tags`, and `http_tokens_enforced` under `ec2_attributes.instance_metadata_defaults` across accounts and Regions. While in effect, accounts cannot change it directly and `ManagedBy` reads `declarative-policy` |
| AMI attribute (`imds-support=v2.0`) | Launches instances from that AMI as IMDSv2-only with hop limit 2 |
| Launch template / launch options | Highest precedence. Setting `optional` here conflicts with enforcement and fails the launch |

Precedence is **instance (launch template) → account → AMI**, evaluated per option, and enforcement is checked last against the result. Even if the account default is `required`, a launch parameter of `optional` wins — and then fails when enforcement is on. If no value is specified, the account default applies and the launch succeeds.

### 5.3 Safe migration steps

1. **Audit.** Find instances not using IMDSv2 and measure IMDSv1 calls. If the account default is already `required`, the CloudWatch metric **`MetadataNoTokenRejected`** shows rejected IMDSv1 attempts per instance.
2. **Turn on the default.** Set the account/Region default to `required`. New instances become IMDSv2-only (hop 2); existing ones stay as they are.
3. **Migrate existing instances.** Use `modify-instance-metadata-options --http-tokens required` per instance, or a new launch template plus an instance refresh for Auto Scaling groups.
4. **Enforce.** Once the rejected metric is zero, set `http_tokens_enforced=enabled`. For an organization, roll it out with a declarative policy. Block `ModifyInstanceMetadataDefaults` and `ModifyInstanceMetadataOptions` with IAM so it cannot be reversed.

```bash
# Account/Region default and enforcement
aws ec2 modify-instance-metadata-defaults --region ap-northeast-2 \
  --http-tokens required --http-tokens-enforced enabled
aws ec2 get-instance-metadata-defaults --region ap-northeast-2
```

```json
{
  "ec2_attributes": {
    "instance_metadata_defaults": {
      "http_tokens": { "@@assign": "required" },
      "http_put_response_hop_limit": { "@@assign": "2" },
      "http_endpoint": { "@@assign": "enabled" },
      "http_tokens_enforced": { "@@assign": "enabled" }
    }
  }
}
```

```bash
TOKEN=$(curl -X PUT "http://169.254.169.254/latest/api/token" \
  -H "X-aws-ec2-metadata-token-ttl-seconds: 21600")
curl -H "X-aws-ec2-metadata-token: $TOKEN" \
  http://169.254.169.254/latest/meta-data/instance-id
```

In IAM, use the condition keys `ec2:MetadataHttpTokens`, `ec2:MetadataHttpPutResponseHopLimit`, and `ec2:MetadataHttpEndpoint` to stop launch templates from requesting `optional` (see [IAM least privilege, policy evaluation, and STS](/en/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)).

## 6. Working code — CLI and JSON examples and operational commands

### 6.1 Create an Auto Scaling group with a mixed instances policy

```json
{
  "AutoScalingGroupName": "web-asg",
  "MinSize": 3,
  "MaxSize": 30,
  "DesiredCapacity": 6,
  "VPCZoneIdentifier": "subnet-0aaa1111,subnet-0bbb2222,subnet-0ccc3333",
  "CapacityRebalance": true,
  "AvailabilityZoneDistribution": { "CapacityDistributionStrategy": "balanced-best-effort" },
  "MixedInstancesPolicy": {
    "InstancesDistribution": {
      "OnDemandBaseCapacity": 2,
      "OnDemandPercentageAboveBaseCapacity": 30,
      "OnDemandAllocationStrategy": "prioritized",
      "SpotAllocationStrategy": "price-capacity-optimized"
    },
    "LaunchTemplate": {
      "LaunchTemplateSpecification": { "LaunchTemplateName": "web-arm64", "Version": "5" },
      "Overrides": [
        { "InstanceType": "m8g.xlarge" },
        { "InstanceType": "m7g.xlarge" },
        { "InstanceType": "c8g.xlarge" },
        { "InstanceType": "r8g.xlarge" },
        { "InstanceType": "m9g.xlarge" },
        { "InstanceType": "c9g.xlarge" }
      ]
    }
  }
}
```

```bash
aws autoscaling create-auto-scaling-group --cli-input-json file://web-asg.json
```

### 6.2 Warm pool and lifecycle hook

```bash
aws autoscaling put-lifecycle-hook \
  --lifecycle-hook-name warm-init \
  --auto-scaling-group-name web-asg \
  --lifecycle-transition autoscaling:EC2_INSTANCE_LAUNCHING \
  --heartbeat-timeout 600 --default-result ABANDON

aws autoscaling put-warm-pool \
  --auto-scaling-group-name web-asg \
  --pool-state Stopped \
  --min-size 1 \
  --max-group-prepared-capacity 20 \
  --instance-reuse-policy ReuseOnScaleIn=true
```

Warm pools only work on On-Demand mixed instances groups without weights, and never with Spot. When the initialization script finishes, call `complete-lifecycle-action` to move the instance into the pool.

### 6.3 Instance lifecycle policy — retain on termination hook failure

```json
{ "RetentionTriggers": { "TerminateHookAbandon": "retain" } }
```

```bash
aws autoscaling put-lifecycle-hook \
  --lifecycle-hook-name graceful-drain \
  --auto-scaling-group-name web-asg \
  --lifecycle-transition autoscaling:EC2_INSTANCE_TERMINATING \
  --heartbeat-timeout 300 --default-result ABANDON

aws autoscaling update-auto-scaling-group --auto-scaling-group-name web-asg \
  --instance-lifecycle-policy file://lifecycle-policy.json
```

A `Retained` instance is outside desired capacity, so Auto Scaling launches a replacement first, and the instance and volume charges continue. It is also skipped by instance refresh and maximum instance lifetime calculations. When you are done, terminate it with `terminate-instance-in-auto-scaling-group`; this invokes the termination hook **again**, so you must complete it with `CONTINUE` for the instance to actually terminate.

### 6.4 Instance refresh operations

```bash
# Progress
aws autoscaling describe-instance-refreshes --auto-scaling-group-name web-asg \
  --query 'InstanceRefreshes[0].[Status,PercentageComplete]' --output text

# A normal cancel waits for in-flight launches and terminations
aws autoscaling cancel-instance-refresh --auto-scaling-group-name web-asg

# Emergency roll forward: cancel immediately (in-flight work continues in background)
aws autoscaling cancel-instance-refresh --auto-scaling-group-name web-asg \
  --no-wait-for-transitioning-instances

# Cancel does not roll back; use the rollback API
aws autoscaling rollback-instance-refresh --auto-scaling-group-name web-asg

# Reservations-first distribution
aws autoscaling update-auto-scaling-group --auto-scaling-group-name web-asg \
  --availability-zone-distribution '{"CapacityDistributionStrategy":"reservations-then-balanced"}' \
  --capacity-reservation-specification '{"CapacityReservationPreference":"capacity-reservations-first","CapacityReservationTarget":{"CapacityReservationResourceGroupArns":["arn:aws:resource-groups:ap-northeast-2:123456789012:group/cr-web"]}}'
```

## 7. Monitoring, troubleshooting, and a 12-item checklist

### 7.1 Metrics and commands

| Target | Metric or command |
|---|---|
| Group state | `GroupDesiredCapacity`, `GroupInServiceInstances`, `GroupPendingInstances`, `GroupTerminatingInstances`, `describe-scaling-activities` |
| Refresh | `Status` and `PercentageComplete` from `describe-instance-refreshes`, instance refresh EventBridge events |
| Spot | `EC2 Spot Instance Interruption Warning` and `EC2 Instance Rebalance Recommendation` events, metadata `spot/instance-action`, `get-spot-placement-scores` |
| Reservations | `interruptibleCapacityAllocation` from `describe-capacity-reservations`, reclamation completion events, CloudTrail |
| IMDS | `MetadataNoTokenRejected` (rejected IMDSv1 calls), `MetadataOptions` from `describe-instances` |
| Instance store | 1-second `nvme amzn stats`, CloudWatch custom metrics |

### 7.2 Troubleshooting by symptom

| Symptom | Cause and fix |
|---|---|
| `r9g` or `t9g` launch fails in Seoul | Not offered there per the 2026-12-29 price list and Region list. Use M9g/C9g or another Region; confirm with `describe-instance-type-offerings` |
| `Exec format error` on Graviton | x86 binary. Build for arm64, use multi-arch container images, and check Java/Go/Rust cross-compilation |
| M9g costs more without saving | The unit price is +9%; you need more than 9% throughput gain. Measure a representative workload |
| Warm pool creation rejected | Mixed policy uses Spot, weighting, or Distribution Segments. Use On-Demand only, without weights |
| Warm pool instances serve traffic before init | Missing launch lifecycle hook; Auto Scaling stops/hibernates before user data finishes |
| `ReplaceRootVolume` refresh will not start | A warm pool exists, `$Latest`/`$Default` version, an override lacks `ImageId`, multi-volume AMI, or ELB attached |
| Service drops during root volume swap | The instance reboots at the swap. Use a maintenance window and termination hooks for graceful shutdown and restart |
| `cancel-instance-refresh` stays `Cancelling` | By default it waits for in-flight launches/terminations. Use `--no-wait-for-transitioning-instances` |
| Old config remains after cancel | Cancel does not roll back. Use `rollback-instance-refresh`, AutoRollback, and CloudWatch alarms |
| Spot interruption rate suddenly high | `lowest-price`, too few pools, or `SpotMaxPrice`. Use `price-capacity-optimized`, 10+ types across all AZs, and remove max price |
| No replacement after a Spot termination | Not enough pools for desired capacity. Widen with attribute-based selection; check Capacity Rebalancing and rebalance handling |
| Instance disappeared after hook timeout | No instance lifecycle policy. Set `TerminateHookAbandon: retain` and termination hook `default-result ABANDON` |
| Retained instance charges keep accruing | `Retained` instances are outside desired capacity and billed as normal EC2. Terminate manually after action |
| Interruptible CR consumer instance dies without explanation | Reclamation terminates with no fallback. Checkpoint and drain within the two-minute notice |
| ODCR cost is high regardless of usage | Unused reservations are billed at On-Demand rates. Check whether an open reservation is absorbing other instances; switch to targeted or cancel |
| IMDSv1 calls return 401 | IMDSv2 is `required`. Move code to token requests; containers need hop limit 2 |
| Launch fails after enforcing IMDSv2 | Launch template or AMI says `optional`. Set `HttpTokens=required` or lift enforcement briefly |
| Terminating a retained instance hits the hook again | `TerminateInstanceInAutoScalingGroup` re-invokes the termination hook. Complete it with `CONTINUE` |

### 7.3 12-item production checklist

1. Are you ready for Graviton5? Confirm the Seoul families (M9g, M9gd, C9g, C9gd), R9g/T9g absence, the +9% unit price and +9% break-even throughput, and arm64 builds and images.
2. Did you compute break-even and Region premiums from real prices? Seoul Graviton is about 23% above N. Virginia, and M8g is about 15% cheaper than Intel M8i.
3. Does the mixed instances policy include at least 10 instance types across all AZs? If possible, use `InstanceRequirements` so new types join automatically.
4. Do `OnDemandBaseCapacity` and `OnDemandPercentageAboveBaseCapacity` match steady traffic and Savings Plans coverage?
5. Is `SpotAllocationStrategy` set to `price-capacity-optimized`, `SpotMaxPrice` removed, and `CapacityRebalance` enabled?
6. Does Spot interruption handling finish within two minutes? Check EventBridge, metadata `spot/instance-action`, checkpointing, draining, and hook timeouts.
7. Are commitments used only for the steady base? Understand Compute SP (up to 66%), EC2 Instance SP (up to 72%), the RI → SP order, that Spot is excluded, and that ODCRs receive discounts.
8. Is a warm pool actually needed (long boot)? Confirm it excludes Spot, weighting, and Distribution Segments; add lifecycle hooks; account for stopped-state billing.
9. Does instance refresh have AutoRollback, CloudWatch alarms, BakeTime, and checkpoints? Understand `MinHealthyPercentage` 100 and the instance maintenance policy.
10. Is `ReplaceRootVolume` used only where there is no ELB, with a mixed policy, `ImageId` overrides, an explicit launch template version, and no warm pool? Is reboot time in your maintenance window?
11. Are reservations targeted vs open chosen deliberately, with `reservations-then-balanced` or Distribution Segments priority confirmed? Are Interruptible CRs used only for interruptible work assuming no fallback?
12. Did IMDSv2 follow default → check `MetadataNoTokenRejected` → enforce? Have you covered Organizations declarative policy, hop limit 2 for containers, IAM blocking `ModifyInstanceMetadataDefaults`, and separate migration of existing instances?

### 7.4 Wrapping up

EC2 design converges on **"how much does the same work cost, and how long will it hold up"**. Graviton5 costs 9% more per hour, so use it only where throughput gains more than 9% and keep Graviton4 elsewhere; if you need R9g or T9g, check the Region first. Run Spot with `price-capacity-optimized`, Capacity Rebalancing, and handling that finishes inside two minutes. For long boots, choose only the option whose constraints fit: a warm pool (On-Demand only) or `ReplaceRootVolume` (no ELB). For guaranteed capacity, use ODCRs with `reservations-then-balanced`, lend spare reservations as Interruptible CRs, and lock IMDSv2 down with account defaults, enforcement, and organization policy.

For related reading: the load balancer in front of the group in [ALB, NLB, ELB routing, TLS and mTLS](/en/posts/aws-alb-nlb-elb-routing-tls-mtls-design/), per-instance storage and snapshot costs in [EBS and EFS: gp3, io2, and snapshots](/en/posts/aws-ebs-efs-gp3-io2-snapshots-cost-design/), containers in [ECS Fargate architecture, deployment, and scaling](/en/posts/aws-ecs-fargate-architecture-deployment-scaling-design/), Kubernetes nodes in [EKS Auto Mode, Pod Identity, and Access Entries](/en/posts/aws-eks-auto-mode-pod-identity-access-entries-design/), metrics and alarms in [CloudWatch Logs, Metrics, and Alarms](/en/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/), least privilege in [IAM least privilege, policy evaluation, and STS](/en/posts/aws-iam-least-privilege-policy-evaluation-sts-design/), network paths in [VPC, NAT Gateway, and PrivateLink](/en/posts/aws-vpc-nat-gateway-privatelink-networking-design/), and serverless in [Lambda cold starts, concurrency, and RDS Proxy](/en/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/).
