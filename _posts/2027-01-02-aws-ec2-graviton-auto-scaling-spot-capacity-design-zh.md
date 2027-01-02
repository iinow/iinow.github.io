---
layout: post
title: "AWS EC2与Auto Scaling实战设计：Graviton4/5、Spot混合实例、预热池、IMDSv2与容量预留"
summary: "整理Graviton4/5首尔单价与盈亏平衡、混合实例策略、预热池、ReplaceRootVolume、Spot中断处理、可中断容量预留与IMDSv2强制，均依据官方文档。"
image: /img/og/aws-ec2-graviton-auto-scaling-spot-capacity-design-zh.png
image_alt: "AWS EC2与Auto Scaling实战设计：Graviton4/5、Spot混合实例、预热池、IMDSv2与容量预留"
category: 开发
lang: zh
ref: aws-ec2-graviton-auto-scaling-spot-capacity-design
permalink: /zh/posts/aws-ec2-graviton-auto-scaling-spot-capacity-design/
---

<dl class="facts">
  <div><dt>Graviton5提升</dt><dd>+25<small>%</small></dd></div>
  <div><dt>首尔 m9g.large</dt><dd class="long">$0.1203</dd></div>
  <div><dt>48xlarge EBS</dt><dd>72<small>Gbps</small></dd></div>
  <div><dt>Spot通知</dt><dd>2<small>分钟</small></dd></div>
</dl>

Graviton的代际更替和Auto Scaling的新功能，会**同时改变成本计算和部署流程**。Graviton5 M9g的小时单价比M8g高9%，却宣称最高25%的性能；预热池如今也能用于混合实例策略，但Spot和实例权重仍然不行。ReplaceRootVolume可以在不终止实例的情况下更换操作系统，但不能与ELB或预热池同时使用；可中断容量预留允许共享闲置预留容量，代价是收回通知两分钟后必然终止。

从2025年到2026年，Amazon EC2与EC2 Auto Scaling变化很大。Graviton5（`M9g`、`C9g`、`R9g`、`T9g`）在2026年正式上市，Graviton4则扩展出本地NVMe（`8gd`）、600 Gbps网络（`8gn`）、EBS优化（`8gb`）和存储优化（`I8ge`）系列。Auto Scaling加入了**混合实例策略的预热池**（2025-11-04）、**Instance Refresh的`ReplaceRootVolume`策略**与**实例生命周期策略**（2025-11-20）、**Instance Refresh强制取消**（2025-09-24）、**reservations-then-balanced可用区分发**（2026-06-30）以及**Distribution Segments**（2026-08）。EC2则推出了**可中断容量预留**（2025-11-24），并持续推进**账户级与组织级IMDSv2默认值与强制**（2024-03-25起）。

本文依据2026年12月底至2027年1月初的官方文档（`docs.aws.amazon.com/ec2/`、`autoscaling/`、`savingsplans/`、AWS News Blog、What's New、EC2 Instance Types Guide）和AWS Price List（`AmazonEC2` ap-northeast-2与us-east-1，2026-12-29发布）整理，按实际设计顺序展开。美元金额为首尔（`ap-northeast-2`）和弗吉尼亚（`us-east-1`）按需Linux/Shared每小时单价；区域可用性则对照同一价目表的实例供应清单和按区域的实例类型文档。

1. Graviton4与Graviton5的选择 — 规格、首尔可用性、单价与盈亏平衡
2. Auto Scaling设计 — 混合实例策略、部署与更新策略、预热池、预留优先分发
3. Spot Instances运维 — 容量池、中断信号、计费、Capacity Rebalancing
4. 容量预留 — ODCR、Capacity Blocks、可中断容量预留
5. 安全 — IMDSv2默认值与强制、Organizations声明性策略、安全迁移
6. 实战代码 — CLI与JSON示例及运维命令
7. 监控、故障排查与12项检查清单

## 1. Graviton4与Graviton5的选择 — 规格、首尔可用性、单价与盈亏平衡

### 1.1 Graviton4与Graviton5一览

| 代际 | 内容 |
|---|---|
| Graviton4（2024年起） | AWS自研Arm CPU，计算性能比Graviton3最高提升30%（Web 30%、数据库40%、大型Java 45%）。`R8g`于2024-07-09、`C8g`与`M8g`于2024-09-25正式上市。最高192 vCPU、1.5 TiB（`R8g`），最高50 Gbps网络与40 Gbps EBS。`8gd`带最多11.4 TB本地NVMe，`C8gn`、`R8gn`、`M8gn`达600 Gbps，`R8gb`、`C8gb`、`M8gb`为150~300 Gbps EBS优化，`I8g`、`I8ge`采用第三代Nitro SSD（最高45 TB和120 TB） |
| Graviton5（2025~2026年） | 192核、L3缓存扩大5倍、核间延迟最高降低33%、DDR5-8800内存、PCIe Gen6、第六代Nitro System与**Nitro Isolation Engine**（以形式化验证保证隔离）。相比Graviton4，计算最高提升25%、Web 35%、ML推理35%、数据库30%。网络平均提升15%、EBS平均提升20%（48xlarge为100 Gbps网络、72 Gbps EBS）。`M9g`/`M9gd` 2026-06-09上市，`C9g`/`C9gd` 2026-06-30，`R9g`/`R9gd` 2026-08-31，突发型`T9g` 2026-11-20 |

用AWS的原话说：“随着AI从回答问题转向执行代码、使用工具、评估结果并编排多步任务，CPU计算需求正在快速增长。”从实战看，**5倍L3缓存、DDR5-8800和更宽的网络/EBS带宽**会直接作用于Java、Go、容器服务器、缓存和中型数据库。

### 1.2 Graviton5 — M9g、C9g、R9g、T9g与新特性

- **M9g与M9gd（2026-06-09上市，博客06-10）**。2025-12-04在re:Invent上先以预览发布。规格从medium（1 vCPU、4 GiB）到48xlarge（192 vCPU、768 GiB）及metal-48xl。48xlarge的网络为100 Gbps、EBS为72 Gbps，是8g的两倍。M9gd可挂最多3×3,800 GB本地NVMe（约11.4 TB），存储性能与IOPS比M8gd最高提升30%。
- **C9g与C9gd（2026-06-30上市）**。相比C8g每vCPU最高提升25%，包处理性能最高3倍，DDR5-8800、L3缓存5倍。48xlarge与metal-48xl为192 vCPU、384 GiB、100 Gbps网络、72 Gbps EBS。
- **R9g与R9gd（2026-08-31上市）**。192 vCPU、1,536 GiB，相比R8g每vCPU最高提升25%，DDR5-5600升至8800 MT/s。首尔区域暂未提供。
- **T9g（2026-11-20上市）**。基于Graviton5的低价突发型，共nano、micro、small、medium四种规格（均为2 vCPU、最高4 GiB）。相比T4g性价比最高提升45%，计算最高2.3倍、网络1.5倍、EBS带宽2.8倍，CPU积分（Standard与Unlimited）方式与T4g相同。micro与small属于免费套餐，但首尔区域暂未提供。
- **Instance Bandwidth Configuration（IBC）**。可在最多25%范围内调整EBS与VPC带宽分配。`ebs-1`把EBS基准带宽提高25%，VPC按相同绝对量减少；`vpc-1`相反。**两者总和不变**，PPS与EBS IOPS数值也不变。支持M8g、M9g、M8gd、M9gd、C8g、C9g、R8g、R9g、R8gd、R9gd、M8i、C8i等，可在启动时指定，或在`Stopped`状态用`modify-instance-network-performance-options`修改。不额外收费。
- **本地NVMe详细性能统计**。Nitro实例的NVMe实例存储免费提供11种1秒粒度统计（累计计数器、队列长度、按I/O大小的延迟直方图）。自2025-09-16起，所有商用与中国区域带本地NVMe的Nitro实例默认提供，Graviton5本地NVMe同样支持。可用`nvme-cli`（`sudo nvme amzn stats --details /dev/nvme1n1`）或CloudWatch代理读取，统计不会跨实例停止/重启保留。
- **Nitro Isolation Engine**。M9g、C9g、R9g、T9g采用的第六代Nitro新保证，AWS称其通过形式化验证在数学上保证实例之间以及与AWS运营者之间的隔离。

### 1.3 2025~2026年实例时间线

| 日期 | 变更与意义 |
|---|---|
| `2025-04-21` | `C8gd`、`M8gd`、`R8gd`上市。Graviton4加最多11.4 TB本地NVMe（6×1,900 GB），12种规格，50 Gbps网络、40 Gbps EBS，IBC ±25% |
| `2025-06-30` | `C8gn`上市。第六代Nitro卡，最高600 Gbps网络与60 Gbps EBS，192 vCPU、384 GiB |
| `2025-08-29` | `I8ge`上市。第三代Nitro SSD，最高120 TB（16×7,500 GB）、300 Gbps、1,536 GiB，计算比Im4gn最高提升60% |
| `2025-09-15` | `R8gn`上市。网络优化内存系列，最高600 Gbps、1,536 GiB |
| `2025-09-16` | 所有Nitro实例本地NVMe免费提供1秒粒度详细性能统计 |
| `2025-09-23` | `R8gb`上市。EBS优化，最高150 Gbps EBS与200 Gbps网络（发布时为24xlarge） |
| `2025-12-04` | `M9g`预览（re:Invent），Graviton5首次亮相 |
| `2025-12-10` | `C8gb`上市。EBS优化，最高150 Gbps，24xlarge |
| `2025-12-17` | `M8gn`与`M8gb`上市。第六代Nitro卡，`M8gn`最高600 Gbps，`M8gb`为EBS优化 |
| `2026-02-25` | `M8gn`与`M8gb`裸金属（`metal-24xl`、`metal-48xl`） |
| `2026-02-26` | `I8g.metal-48xl`上市。45 TB NVMe、100 Gbps、60 Gbps EBS |
| `2026-04-14` | 提升`C8gn`、`M8gn`、`R8gn` 48xlarge与metal-48xl的EBS性能 |
| `2026-06-09` | `M9g`与`M9gd`上市（博客06-10）。Graviton5，192 vCPU、768 GiB、100 Gbps网络、72 Gbps EBS |
| `2026-06-30` | `C9g`与`C9gd`上市。相比C8g每vCPU最高提升25% |
| `2026-08-31` | `R9g`与`R9gd`上市。192 vCPU、1,536 GiB |
| `2026-10-09` | `C9g`、`C9gd`新增首尔、新加坡、马来西亚等区域 |
| `2026-11-20` | `T9g`上市。Graviton5突发型，相比T4g性价比最高提升45% |
| `2026-11-25` | `M9g`、`M9gd`新增首尔、北加州、加拿大、圣保罗等区域 |

### 1.4 首尔区域现在能买到什么

下面是2026-12-29发布的价目表（`ap-northeast-2`）与按区域实例类型文档的对照。价目表中没有某个实例类型，就说明该区域不销售。

| 系列 | 首尔（`ap-northeast-2`） | 备注 |
|---|---|---|
| `M9g`、`M9gd` | 有（2026-11-25） | Graviton5通用型。`m9g.large` $0.12028/h |
| `C9g`、`C9gd` | 有（2026-10-09） | Graviton5计算型。`c9g.xlarge` $0.19568/h |
| `R9g`、`R9gd` | 无 | 依据价目表与区域列表。仅弗吉尼亚、俄亥俄、俄勒冈、法兰克福 |
| `T9g` | 无 | 东京、新加坡、悉尼、马来西亚等12个区域 |
| `M8g`、`C8g`、`C8gd`、`R8g`、`R8gd` | 有 | Graviton4。首尔没有`M8gd` |
| `C8gn` | 有 | Graviton4网络型600 Gbps |
| `M8gn`、`M8gb`、`C8gb`、`R8gb`、`R8gn` | 无 | 主要集中在弗吉尼亚与俄勒冈 |
| `I8g`、`I8ge` | 有 | 含`I8g.metal-48xl`。存储优化型 |

在首尔使用Graviton5，就在**M9g、M9gd、C9g、C9gd中选择**。如果确实需要R9g，只能换区域，或者继续使用首尔已有的R8g。

```mermaid
flowchart TB
  Q0{"仅支持x86的二进制?"}
  Q0 -- "是" --> X86["M7i · C7i · M8i"]
  Q0 -- "否" --> Q1{"首尔有吗?"}
  Q1 -- "有" --> Q2{"Graviton5收益超9%?"}
  Q2 -- "是" --> G5["M9g · C9g"]
  Q2 -- "否" --> G4["M8g · C8g · R8g"]
  Q1 -- "无 (R9g · T9g)" --> Q3{"可以换区域?"}
  Q3 -- "可以" --> OTHER["该区域的Graviton5"]
  Q3 -- "不可以" --> G4B["R8g · M8g"]
```

### 1.5 单价与盈亏平衡 — Graviton5贵9%

首尔与弗吉尼亚按需Linux/Shared每小时单价（2026-12-29价目表）。

| 实例 | vCPU | 首尔 | 弗吉尼亚 |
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

首尔每vCPU小时单价为：`m8g.large` $0.05517、`m9g.large` $0.06014、`c8g.xlarge` $0.04488、`c9g.xlarge` $0.04892、`r8g.xlarge` $0.07106。

- **代际溢价正好是9%。** `m9g.large ÷ m8g.large` = 0.12028 ÷ 0.11034 ≈ 1.090，弗吉尼亚0.09784 ÷ 0.08976 ≈ 1.090；`c9g.xlarge ÷ c8g.xlarge` = 0.19568 ÷ 0.17952 ≈ 1.090；`r9g.xlarge ÷ r8g.xlarge`（弗吉尼亚）= 0.12842 ÷ 0.11782 ≈ 1.090，完全一致。Graviton5的“最高25%”必须**跨过9%的涨价**才有收益。
- **盈亏平衡计算。** 吞吐量提升25%，1.25 ÷ 1.09 ≈ 1.147，单位工作成本降低约15%；提升15%时为1.15 ÷ 1.09 ≈ 1.055（收益5.5%）；提升10%时1.10 ÷ 1.09 ≈ 1.009，基本打平。“最高25%”带有基准测试条件，切换前应先用代表性负载确认至少9%的收益。
- **跨代对比。** Graviton4每vCPU单价比Graviton3高约10%（`m8g.large` 0.05517 对 `m7g.xlarge` 0.05015），性能最高提升30%，因此性价比最高提升约18%（1.30 ÷ 1.10）。在首尔同为4 vCPU的xlarge，`m8g.xlarge` $0.22068、`m8i.xlarge` $0.26018、`m7i.xlarge` $0.24780，**M8g每小时比Intel M8i便宜15%以上**（0.26018 ÷ 0.22068 ≈ 1.179）。
- **区域溢价更大。** 对Graviton来说，首尔比弗吉尼亚贵约23%（0.11034 ÷ 0.08976 ≈ 1.229）。同一负载，换区域（+23%）比换代际（+9%）对成本影响更大，没有数据驻留或时延要求的任务应先看区域。
- **折扣工具。** 依据AWS Decision Guide（2026-06-22更新）与Savings Plans文档：Compute Savings Plans最高66%，EC2 Instance Savings Plans最高72%（指定区域与系列承诺），Database Savings Plans最高35%，SageMaker AI Savings Plans最高64%。Spot最高可省90%，且**Savings Plans不适用于Spot用量**。Savings Plans与Regional RI折扣也适用于容量预留（先抵用已运行的实例，再抵未使用预留）；多个承诺叠加时按RI → EC2 Instance SP → Compute SP顺序抵扣。承诺期中不可取消。

## 2. Auto Scaling设计 — 混合实例策略、部署与更新策略、预热池、预留优先分发

### 2.1 混合实例策略核心字段

| 字段 | 默认值与含义 |
|---|---|
| `LaunchTemplate.Overrides` | 实例类型列表与`WeightedCapacity`（权重），或`InstanceRequirements`（基于属性：vCPU、内存范围等）。基于属性会自动纳入新发布的类型 |
| `OnDemandBaseCapacity` | 默认0。扩容时**先用按需实例满足的最小数量**。使用权重单位时需用同一单位填写 |
| `OnDemandPercentageAboveBaseCapacity` | 默认100（0~100）。基准之上部分中按需实例的比例。20表示超出部分20%按需、80% Spot |
| `OnDemandAllocationStrategy` | `prioritized`（非属性选择时的默认值，按Overrides顺序）或`lowest-price`（属性选择时的默认值） |
| `SpotAllocationStrategy` | **默认`lowest-price`（不推荐）**。推荐`price-capacity-optimized`，另有`capacity-optimized`、`capacity-optimized-prioritized`、`lowest-price` |
| `SpotInstancePools` | 仅在`lowest-price`时有效。1~20，默认2 |
| `SpotMaxPrice` | 默认不设（按需价格为上限）。设置会增加中断，不建议。清除时用空字符串`""` |
| `CapacityRebalance` | 组顶层的属性。`true`时主动替换收到Rebalance Recommendation的高风险实例 |
| `DistributionSegments` | 预留类型优先级（ODCR→Capacity Block→可中断CR→按需）。暂不支持Spot |

修改分配策略**不会追溯影响正在运行的实例**，从下一次启动开始生效。

### 2.2 Spot四种分配策略

| 策略 | 适用场景 |
|---|---|
| `price-capacity-optimized` | **推荐。** 同时看价格与实时容量，选择中断可能性最低且价格较低的容量池。新组的默认选择 |
| `capacity-optimized` | 依据实时容量数据选择最充裕的池。适合中断代价高（检查点昂贵）的负载 |
| `capacity-optimized-prioritized` | 容量优先，并尽力按Overrides顺序体现优先级。不能与`InstanceRequirements`同时使用 |
| `lowest-price` | 按可用区选择最便宜的`SpotInstancePools`个池。中断风险最高，不推荐，仅CLI可用 |

注意：启用AMD SEV-SNP的Spot实例需额外支付按需小时费的10%，但**以价格为输入的分配策略不会把这笔费用计入计算**。

### 2.3 按需与Spot比例设计

容量按“基准 + 其余比例”划分。`OnDemandBaseCapacity=2`、`OnDemandPercentageAboveBaseCapacity=30`、期望容量20时，先有2台按需，剩余18台的30%按需、70% Spot。通常把稳定流量放在按需基准，把突发峰值交给Spot。

```json
"InstancesDistribution": {
  "OnDemandBaseCapacity": 2,
  "OnDemandPercentageAboveBaseCapacity": 30,
  "OnDemandAllocationStrategy": "prioritized",
  "SpotAllocationStrategy": "price-capacity-optimized"
}
```

一旦混入Spot，就必须**同步设计中断处理**（第3节）。实例类型至少覆盖10种以上，尽量用`InstanceRequirements`（如4 vCPU、16 GiB、arm64）自动扩大候选范围，更容易找到Spot容量池。

### 2.4 2025~2026年Auto Scaling变更时间线

| 日期 | 变更与意义 |
|---|---|
| `2025-09-24` | **Instance Refresh强制取消。** 在`CancelInstanceRefresh`中设置`WaitForTransitioningInstances=false`（CLI `--no-wait-for-transitioning-instances`），不必等待进行中的启动与终止即可立即变为`Cancelled`。所有区域含GovCloud |
| `2025-11-04` | **混合实例策略的预热池。** 使用多个按需实例类型（手动列表或属性选择）的组可以添加预热池。所有公有云与GovCloud区域 |
| `2025-11-20` | **Instance Refresh的`ReplaceRootVolume`策略。** 不停止、不终止实例，只用新AMI替换根EBS卷。首发区域为弗吉尼亚、俄勒冈、爱尔兰、新加坡 |
| `2025-11-20` | **实例生命周期策略。** 终止生命周期挂钩被`ABANDON`或超时时，把实例留在`Retained`状态等待人工处理。首发同样为4个区域 |
| `2025-11-20` | **Overrides支持`ImageId`。** 混合实例策略的Overrides可指定AMI；`AutoScalingServiceRolePolicy`加入`ec2:CreateReplaceRootVolumeTask`并移除`events:DescribeRule` |
| `2026-06-30` | **reservations-then-balanced可用区分发。** 先填充容量预留，再把剩余容量均匀分到各可用区。所有商用区域，不额外收费 |
| `2026-08-13` | `TerminateInstanceInAutoScalingGroup`新增`InstanceIds`，可一次终止多个实例并返回Activity列表 |
| `2026-08-25` | **Distribution Segments。** 按优先级顺序消费ODCR、Capacity Block、可中断CR与按需容量 |

### 2.5 Instance Refresh两种策略 — Rolling与ReplaceRootVolume

| 策略 | 做法与限制 |
|---|---|
| `Rolling`（默认） | 分批终止旧实例并启动新实例。`MinHealthyPercentage=100`时先启动新实例再终止旧实例。适用于挂载ELB的组，但容量不足会遇到启动失败（`ICE`） |
| `ReplaceRootVolume` | 只把运行中实例的**根EBS卷**替换为基于新AMI的卷。保留网络接口与IP、非根EBS卷、实例存储数据、安全组与IAM角色。原根卷在成功后自动删除；替换失败的实例会被标记终止并由新实例取代 |

`ReplaceRootVolume`的要求与限制：

- 组必须使用**混合实例策略**，**所有Override都要有`ImageId`**，AMI只能有**单个根卷**。
- 所有实例都要与组的启动模板配置一致，且刷新目标的desired configuration必须包含带`ImageId` Overrides的混合实例策略。
- 启动模板版本必须是**显式版本**，不能用`$Latest`或`$Default`。
- 组内若有混合策略里没有的实例类型则无法开始；刷新期间也只能附加desired configuration中存在的类型。
- **有预热池的组不能开始**，也不能给正在执行该刷新的组添加预热池。
- 如文档原文**Root volume replacement doesn't support Elastic Load Balancing**，**挂载ELB的组不能用**。也不支持多卷AMI。
- 应用在原实例上继续运行，到交换根卷时会**重启**（文档挂钩示例：“在根卷被替换、实例重启之前优雅关闭应用”）。这不是零停机，需要配合维护窗口或生命周期挂钩。

实例状态依次为`ReplacingRootVolume` → `ReplacingRootVolume:Wait`（有终止挂钩时）→ `ReplacingRootVolume:Proceed` → `RootVolumeReplaced`。替换后若有启动挂钩，实例停在`Pending:Wait`，挂钩通知的`Action`字段为`ReplaceRootVolume`。替换后Auto Scaling执行健康检查，失败则终止并替换实例。

```mermaid
flowchart TB
  Q1{"挂在ELB后面?"}
  Q1 -- "是" --> R["Rolling"]
  Q1 -- "否" --> Q2{"只换OS或AMI?"}
  Q2 -- "是" --> Q3{"预热池存在?"}
  Q3 -- "是" --> R
  Q3 -- "否" --> RRV["ReplaceRootVolume"]
  Q2 -- "否 · 换实例" --> R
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

### 2.6 刷新默认值与实例维护策略

以下为CLI/SDK默认值，与控制台不同的已注明。

| 设置 | 默认值 |
|---|---|
| `AutoRollback` | `false`（关闭） |
| `BakeTime` | 0秒 |
| `Checkpoints`、`CheckpointDelay` | 关闭，默认延迟3600秒（1小时） |
| `InstanceWarmup` | 组的默认实例预热，否则为健康检查宽限期 |
| `MaxHealthyPercentage` | 实例维护策略值，否则100（null） |
| `MinHealthyPercentage` | 策略值，否则90 |
| `SkipMatching` | CLI `false`（控制台开启） |
| `ScaleInProtectedInstances` | CLI `Wait`（控制台`Ignore`） |
| `StandbyInstances` | CLI `Wait`（控制台`Ignore`） |

`Wait`会等1小时，仍未解除则刷新失败。实例维护策略必须**同时**指定`MinHealthyPercentage`（0~100）与`MaxHealthyPercentage`（100~200），差值不能超过100（都设-1则清除）。没有策略时，健康检查失败、实例刷新、最大实例寿命的默认行为是“先终止后启动”，再平衡是“先启动后终止”。**Spot强制中断会忽略策略的最小健康阈值**，即使设为100%也挡不住Spot收回。

### 2.7 预热池 — 用成本与约束换更快的扩容

预热池在组旁保留已预初始化的实例，扩容时直接取出（热启动）。取出的实例计入期望容量。

- **状态。** `Stopped`（默认，只收卷与Elastic IP费用）、`Running`、`Hibernated`（需要`HibernationOptions`）。根设备必须是EBS，实例存储根卷不能停止或休眠。
- **大小。** 默认`最大容量 − 期望容量`；指定`MaxGroupPreparedCapacity`后为其值−期望容量。`MinSize`默认0。两者相等时池大小固定。期望容量超过`MaxGroupPreparedCapacity`时池为0。
- **复用。** 只有`ReuseOnScaleIn=true`时，缩容的实例才会回到池中（默认终止）。
- **挂钩。** 实例进入池时，Auto Scaling不会等用户数据执行完就停止或休眠，因此需要**启动生命周期挂钩**等到初始化完成。没有挂钩时，尚未就绪的实例可能进入服务。
- **混合实例下。** 先用池中已有的实例类型热启动；失败再用混合实例策略的全部类型冷启动。
- **限制。** 带权重的混合实例组不能用预热池，**也不支持Spot实例**（仅按需）。可用区容量不足或池耗尽会发生冷启动；池中初始化失败的实例按启动失败处理并终止。ECS集群中代理可能提前注册，需要单独配置代理配置变量。预热池不能与Distribution Segments同用；实例维护策略的健康百分比对组与预热池**分别**生效。

### 2.8 预留容量定向 — reservations-then-balanced与Distribution Segments

Auto Scaling通过`CapacityReservationSpecification`消费预留。偏好值有`default`（沿用启动模板或开放预留）、`capacity-reservations-only`（无预留则启动失败）、`capacity-reservations-first`（优先预留，否则按需）、`none`（不用预留）。目标可以是单个CR ID、**Capacity Reservation Resource Group ARN**、开放（不指定目标）或取自启动模板，且**只能指定一个CR ID或一个组ARN**。

- **reservations-then-balanced（2026-06-30）。** 通过`AvailabilityZoneDistribution.CapacityDistributionStrategy`设置。先填满组关联的Capacity Reservation，再把剩余容量均匀分到各可用区。支持**ODCR、Capacity Blocks与可中断CR**，所有商用区域不额外收费。使用该策略必须用CR组ARN或CR ID指定目标。缩容时先移除预留外的实例，仍不够时从**预留实例最多的可用区**开始移除。因为预留利用率优先于可用区均衡，文档称其适合GPU、HPC、ML等对成本敏感的工作负载。
- **Distribution Segments（2026-08）。** 在`InstancesDistribution.DistributionSegments`中按优先级列出`TargetCapacityTypes`：`on-demand-capacity-reservation`、`capacity-block`、`interruptible-capacity-reservation`、`on-demand`。每组**只支持一个段**；包含`on-demand`时必须放**最后**，省略则预留不足时启动失败。Spot不是目标类型。预留偏好只支持`default`，按需分配策略只支持`prioritized`，也不能与预热池同用。缩容按优先级的**逆序**终止（按需 → 可中断 → Capacity Block → ODCR）。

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

## 3. Spot Instances运维 — 容量池、中断信号、计费、Capacity Rebalancing

### 3.1 Spot容量池与价格

**Spot容量池是实例类型与可用区相同的闲置容量集合。** 每个池价格不同，Spot价格并非竞价，而是EC2依据长期供需逐步调整。EC2在需要时收回容量，相比按需最高可省**90%**。可以看到当前价格，但未来的中断率没有保证。

Spot最佳实践文档强调灵活性：

- **实例类型与可用区灵活。** 单一负载尽量包含**至少10种**实例类型并使用全部可用区，这是良好经验法则。能纵向扩展就纳入更大规格，只能横向扩展则旧代际也可作候选。
- **基于属性的实例类型选择。** 只定义vCPU、内存等属性，让EC2 Auto Scaling选择匹配类型，新发布的类型也会自动加入。
- **Spot placement score。** 可预先查询各区域/可用区的成功可能性评分（1~10），但只是当时点的建议。
- **不适合的负载。** 不灵活、有状态、不耐故障、节点间耦合强的任务不要用Spot；也不建议中断时回退到按需——这可能推高其他Spot的中断，并使同类型同可用区的按需实例更难获得。

### 3.2 中断信号与行为

- **两分钟中断通知。** Spot实例停止或终止前2分钟，通过EventBridge事件（`detail-type`: `EC2 Spot Instance Interruption Warning`，`detail.instance-action`: `hibernate`、`stop`、`terminate`）与实例元数据（`/latest/meta-data/spot/instance-action`）发出通知。建议每5秒检查一次，通知为尽力而为，不保证提前送达。休眠（hibernate）行为虽会收到通知，但没有两分钟警告，休眠处理立即开始。
- **Rebalance Recommendation。** 表示中断风险升高的信号，可能早于两分钟通知，也可能同时到达。以EventBridge事件`EC2 Instance Rebalance Recommendation`和元数据`/latest/meta-data/events/recommendations/rebalance`（`noticeTime`）呈现，仅适用于2020-11-05之后启动的Spot实例。
- **三种中断行为。** `terminate`（默认）、`stop`（persistent请求且无启动组；同一可用区同类型有容量时EC2自动恢复，停止期间只收保留的EBS费用）、`hibernate`（需满足休眠前提；`HibernationOptions.Configured=true`时自动为`hibernate`）。
- **Auto Scaling。** Spot被终止后，Auto Scaling会持续请求新的Spot以维持期望容量。不设最高价格时，按需价格作为上限。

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

### 3.3 中断计费

| 情况 | 计费 |
|---|---|
| EC2在第一个小时内中断（Windows/Linux，不含SUSE） | **免费** |
| EC2在第一个小时后中断（Windows/Linux） | 按使用秒数计费 |
| 用户停止或终止 | 按使用秒数计费（SUSE另有首小时整小时等规则） |
| 已停止的Spot实例 | 仅保留的EBS卷费用 |
| Savings Plans | 不适用于Spot用量 |

SUSE规则不同：若EC2中断，第一小时免费，之后收取已使用整小时费用，被中断的部分小时不收费。

### 3.4 通过EventBridge与元数据接收中断信号

```bash
aws events put-rule --name spot-interruption-warning \
  --event-pattern '{"source":["aws.ec2"],"detail-type":["EC2 Spot Instance Interruption Warning"]}'
```

在实例内可从元数据读取同一信号，返回404表示尚无通知。

```bash
TOKEN=$(curl -s -X PUT "http://169.254.169.254/latest/api/token" \
  -H "X-aws-ec2-metadata-token-ttl-seconds: 60")
curl -s -H "X-aws-ec2-metadata-token: $TOKEN" \
  http://169.254.169.254/latest/meta-data/spot/instance-action
```

Spot终止处理（Lambda、Systems Manager、容器生命周期挂钩）必须在**两分钟内完成**。启用Capacity Rebalancing后替代实例已提前启动，收到通知时只需在旧实例上做检查点与排空。

### 3.5 Capacity Rebalancing

在混合实例策略中设置`CapacityRebalance=true`后，Auto Scaling会对收到Rebalance Recommendation的Spot实例**主动替换**。

- 新Spot实例通过健康检查后才终止旧实例。为了在接近最大容量时也能替换，**最多可超出组最大容量期望容量的10%**。
- 只有新实例具有**相同或更好的可用性**时才启动；风险更高时会等待并重新评估。
- 启用它本身不会提高Spot中断率，但主动替换会让被替换的实例数量增加。
- 受缩容保护的实例不会被再平衡替换（保护也挡不住Spot中断）。
- 除中东（UAE）外所有商用区域可用。与`price-capacity-optimized`搭配比`lowest-price`更能保证替代实例的风险也低。

## 4. 容量预留 — ODCR、Capacity Blocks、可中断CR

### 4.1 On-Demand Capacity Reservation（ODCR）基础

容量预留是在指定可用区按所需时长锁定容量的功能。属性有**可用区、实例类型、平台（OS）、租户**四项，只有匹配的实例才能在其中运行。

- **Open与Targeted。** Open会自动匹配属性相符的新旧实例；Targeted只接受显式指定该预留的实例。未来日期的预留创建时只能为Targeted，激活后可改为Open。
- **计费。** 无论是否使用，都按**等价按需费率**计费；属性匹配的实例运行时只付实例费用。按秒计费，最低60秒。例如预留20台、用15台，则支付15台加5台未使用的费用。
- **折扣。** Savings Plans与Regional RI折扣适用于容量预留（优先用于运行中的实例），Zonal RI不适用。
- **Capacity Reservation Resource Group。** 用组ARN统一管理时，单次启动实例不能跨多个预留类型，需使用EC2 Fleet或Auto Scaling组。

### 4.2 可中断容量预留（Interruptible Capacity Reservation，2025-11-24）

把闲置ODCR临时借给其他团队或账户，需要时随时收回。不额外收费。

- **创建（拥有者）。** 源ODCR必须处于`active`、无结束日期且有闲置容量；**每个源预留只能有一个可中断分配**，一次最多**1,000台**。创建后分配到的新可中断预留从源中划出，二者关联保留。
- **收回。** 拥有者减少分配时，EC2先收回空闲实例，再收回运行中的实例。运行中的消费方实例会收到**EventBridge两分钟通知**，通知结束后被终止，容量回到源预留并可立即使用。收回耗时取决于实例类型与关机时间，可能几分钟；可在源预留的`interruptibleCapacityAllocation`查看`instance-count`、`target-instance-count`、`status`（`updating` → `active`）。
- **消费方。** 可中断预留默认是Targeted，**启动时必须显式指定**。**不能加入Capacity Reservation Group**；拥有者收回时**没有按需或Spot回退，直接终止**。因此只用于可中断、可检查点的工作负载。可通过AWS RAM共享给账户、OU或组织。
- **不可直接修改。** 可中断预留不能直接修改或取消，只能通过源预留的分配调整。拥有者只能查看、启动、打标签、共享与分配账单。把分配降到0默认会取消预留；设为`zero-size-preference retain`则保留0台状态，日后可再次分配。

**计费拆分。** 源预留按`总量 − 分配量`计费，可中断预留按`分配量`作为独立预留计费。拥有者继续承担分配中未使用的部分，消费方按按需费率支付实际运行的实例。示例：60台中用30台4小时，消费方支付30 × 4 = 120实例小时，拥有者承担剩余未使用部分。

**可观测性。** 有两类EventBridge事件：消费实例提前2分钟收到`EC2 Capacity Reservation Instance Interruption Warning`（含`instance-id`、`instance-action: terminate`、`instance-termination-time`、`azId`），拥有者在收回完成时收到`EC2 Interruptible Capacity Reservation Allocation Reclamation Completed`。CloudTrail记录`InterruptibleCapacityReservationCreated`、`...AllocationUpdated`、`...Cancelled`、`CapacityReservationModified`、`InterruptibleCapacityReservationInstancesTerminated`。

```bash
# 拥有者：把10台闲置实例作为可中断预留借出
aws ec2 create-interruptible-capacity-reservation-allocation \
  --capacity-reservation-id cr-1234567890abcdef0 --instance-count 10

# 拥有者：调整到80台（收回或追加分配）
aws ec2 update-interruptible-capacity-reservation-allocation \
  --capacity-reservation-id cr-1234567890abcdef0 --target-instance-count 80

# 消费方：像普通容量预留一样指定目标
aws ec2 run-instances --image-id ami-0123456789abcdef0 --instance-type r7i.4xlarge \
  --capacity-reservation-specification '{"CapacityReservationPreference":"capacity-reservations-only","CapacityReservationTarget":{"CapacityReservationIds":["cr-0interruptible123"]}}'
```

### 4.3 Capacity Blocks for ML

面向GPU与加速卡训练的块预留，开始时间最多可提前**8周**预订。时长可以是**1~14天**，或7天的倍数、最长**182天**；每块最多64台，多块合计最多256台。搜索可指定最多10种实例类型，API返回最多6个（控制台10个）按最早开始时间排序的方案。**所有块均在11:30 UTC结束**，价格在预订时预付且之后不变。Auto Scaling通过Distribution Segments中的`capacity-block`类型消费。

### 4.4 如何选择预留

```mermaid
flowchart TB
  Q1{"允许中断?"}
  Q1 -- "是" --> Q2{"GPU训练预留?"}
  Q2 -- "是" --> CB["Capacity Block"]
  Q2 -- "否" --> Q3{"有可借出的ODCR?"}
  Q3 -- "是" --> ICR["Interruptible CR"]
  Q3 -- "否" --> SPOT["Spot<br/>price-capacity-optimized"]
  Q1 -- "否" --> Q4{"需要容量保障?"}
  Q4 -- "是" --> ODCR["ODCR Targeted"]
  Q4 -- "否" --> OD["On-Demand + Savings Plans"]
```

## 5. 安全 — IMDSv2默认值、强制与安全迁移

### 5.1 IMDSv2如何工作

IMDSv2采用会话令牌。向`PUT http://169.254.169.254/latest/api/token`发送`X-aws-ec2-metadata-token-ttl-seconds`（1~21,600秒，最长6小时）获取令牌，之后每个`GET`都带上`X-aws-ec2-metadata-token`。没有令牌或令牌过期返回`401 Unauthorized`。令牌因实例而异，不能跨实例使用。只允许`GET`与`HEAD`，带`X-Forwarded-For`的`PUT`会被拒绝。默认hop limit为1，容器内需设为2。IPv6双栈子网中的Nitro实例也可通过`fd00:ec2::254`访问。

### 5.2 三层机制 — 默认值、强制与组织策略

| 机制 | 作用 |
|---|---|
| 账户/区域默认值（2024-03-25） | 新实例以`HttpTokens=required`、hop limit 2启动。**不影响现有实例**，启动时可覆盖。按区域分别设置 |
| 账户/区域强制（`HttpTokensEnforced=enabled`） | 优先级解析结果不是`required`时**启动失败**。不改变现有实例的IMDS版本，但阻止在已禁用IMDSv1的实例上重新开启 |
| Organizations声明性策略 | 通过`ec2_attributes.instance_metadata_defaults`的`http_tokens`、`http_put_response_hop_limit`、`http_endpoint`、`instance_metadata_tags`、`http_tokens_enforced`统一下发到账户与区域。生效期间账户不能直接修改，`ManagedBy`显示为`declarative-policy` |
| AMI属性（`imds-support=v2.0`） | 用该AMI启动的实例为仅IMDSv2且hop limit 2 |
| 启动模板/启动选项 | 优先级最高。在此指定`optional`会与强制冲突并导致启动失败 |

优先级为**实例（启动模板）→ 账户 → AMI**，每个选项单独判定；强制设置最后检查判定结果。即使账户默认为`required`，启动参数为`optional`仍会覆盖并胜出——开启强制后就会失败。未指定值时按账户默认执行并成功。

### 5.3 安全迁移步骤

1. **摸底。** 找出未使用IMDSv2的实例并统计IMDSv1调用量。若账户默认已设为`required`，CloudWatch指标**`MetadataNoTokenRejected`**会按实例显示被拒绝的IMDSv1调用次数。
2. **开启默认值。** 将账户/区域默认设为`required`，新实例即成为仅IMDSv2（hop 2），现有实例不变。
3. **迁移现有实例。** 单个实例用`modify-instance-metadata-options --http-tokens required`，Auto Scaling用新启动模板加Instance Refresh替换。
4. **开启强制。** 拒绝指标归零后设置`http_tokens_enforced=enabled`。组织级用声明性策略一次下发。用IAM禁止`ModifyInstanceMetadataDefaults`与`ModifyInstanceMetadataOptions`以防被改回。

```bash
# 账户/区域默认值与强制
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

在IAM中可用条件键`ec2:MetadataHttpTokens`、`ec2:MetadataHttpPutResponseHopLimit`、`ec2:MetadataHttpEndpoint`阻止启动模板使用`optional`（参见[IAM最小权限、策略评估与STS](/zh/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)）。

## 6. 实战代码 — CLI与JSON示例及运维命令

### 6.1 用混合实例策略创建Auto Scaling组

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

### 6.2 预热池与生命周期挂钩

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

预热池只能用于没有Spot、没有权重的按需混合实例组。初始化脚本完成后用`complete-lifecycle-action`把实例放入池中。

### 6.3 实例生命周期策略 — 终止挂钩失败时保留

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

`Retained`状态实例不计入期望容量，因此Auto Scaling会先启动替代实例，而实例与卷费用照常产生。它也不在Instance Refresh与最大实例寿命的计算范围内。处理完后用`terminate-instance-in-auto-scaling-group`终止，此时终止挂钩会**再次**被调用，必须以`CONTINUE`完成才会真正终止。

### 6.4 Instance Refresh运维命令

```bash
# 进度
aws autoscaling describe-instance-refreshes --auto-scaling-group-name web-asg \
  --query 'InstanceRefreshes[0].[Status,PercentageComplete]' --output text

# 普通取消会等待进行中的启动与终止
aws autoscaling cancel-instance-refresh --auto-scaling-group-name web-asg

# 紧急推进：不等待立即取消（进行中的操作继续在后台执行）
aws autoscaling cancel-instance-refresh --auto-scaling-group-name web-asg \
  --no-wait-for-transitioning-instances

# 取消不会回滚；需要回滚请用回滚API
aws autoscaling rollback-instance-refresh --auto-scaling-group-name web-asg

# 预留优先分发示例
aws autoscaling update-auto-scaling-group --auto-scaling-group-name web-asg \
  --availability-zone-distribution '{"CapacityDistributionStrategy":"reservations-then-balanced"}' \
  --capacity-reservation-specification '{"CapacityReservationPreference":"capacity-reservations-first","CapacityReservationTarget":{"CapacityReservationResourceGroupArns":["arn:aws:resource-groups:ap-northeast-2:123456789012:group/cr-web"]}}'
```

## 7. 监控、故障排查与检查清单

### 7.1 指标与确认命令

| 对象 | 指标或命令 |
|---|---|
| 组状态 | `GroupDesiredCapacity`、`GroupInServiceInstances`、`GroupPendingInstances`、`GroupTerminatingInstances`、`describe-scaling-activities` |
| 刷新 | `describe-instance-refreshes`的`Status`、`PercentageComplete`，Instance Refresh EventBridge事件 |
| Spot | `EC2 Spot Instance Interruption Warning`、`EC2 Instance Rebalance Recommendation`事件，元数据`spot/instance-action`，`get-spot-placement-scores` |
| 预留 | `describe-capacity-reservations`的`interruptibleCapacityAllocation`，收回完成事件，CloudTrail |
| IMDS | `MetadataNoTokenRejected`（被拒绝的IMDSv1调用），`describe-instances`的`MetadataOptions` |
| 实例存储 | 1秒统计`nvme amzn stats`，CloudWatch自定义指标 |

### 7.2 按症状排查

| 症状 | 原因与处理 |
|---|---|
| 首尔启动`r9g`或`t9g`失败 | 依据2026-12-29价目表与区域列表尚未提供。改用M9g/C9g或换区域；用`describe-instance-type-offerings`确认 |
| Graviton上出现`Exec format error` | x86二进制。构建arm64版本、使用多架构容器镜像，检查Java/Go/Rust交叉编译 |
| 换成M9g后费用反而更高 | 单价+9%，吞吐提升必须超过9%。用代表性负载实测 |
| 创建预热池被拒 | 混合策略使用了Spot、权重或Distribution Segments。改为仅按需且无权重 |
| 预热池实例在初始化前就接流量 | 缺少启动生命周期挂钩。用户数据未完成就被停止或休眠 |
| `ReplaceRootVolume`刷新无法开始 | 存在预热池、使用`$Latest`/`$Default`版本、某个Override缺少`ImageId`、多卷AMI或挂了ELB |
| 根卷替换时服务中断 | 交换时实例会重启。用维护窗口和终止挂钩留出正常关机与重启时间 |
| `cancel-instance-refresh`长时间停留在`Cancelling` | 默认等待进行中的启动/终止。用`--no-wait-for-transitioning-instances`立即变为`Cancelled` |
| 取消后旧配置仍在 | 取消不会回滚。使用`rollback-instance-refresh`或AutoRollback与CloudWatch告警 |
| Spot中断率突然升高 | 使用了`lowest-price`、池不足或设置了`SpotMaxPrice`。改用`price-capacity-optimized`、10种以上类型与全部可用区、移除最高价 |
| Spot终止后没有替代实例 | 可用池不足以满足期望容量。用基于属性的选择扩大范围，检查Capacity Rebalancing与Rebalance Recommendation处理 |
| 终止挂钩超时后实例消失 | 未设置实例生命周期策略。配置`TerminateHookAbandon: retain`与终止挂钩`default-result ABANDON` |
| 被保留的实例费用持续产生 | `Retained`实例不在期望容量内，按普通EC2计费。处理完后手动终止 |
| 可中断CR的消费实例莫名死亡 | 拥有者收回时不回退直接终止。按两分钟通知做检查点与排空 |
| ODCR费用与使用量无关地偏高 | 未使用的预留也按按需计费。检查Open预留是否被其他实例自动占用，改为Targeted或取消 |
| IMDSv1调用返回401 | IMDSv2为`required`。把代码改为令牌方式；容器需hop limit 2 |
| 强制IMDSv2后实例启动失败 | 启动模板或AMI设为`optional`。改为`HttpTokens=required`或暂时关闭强制 |
| 终止保留实例时又遇到挂钩 | `TerminateInstanceInAutoScalingGroup`会重新调用终止挂钩。以`CONTINUE`完成 |

### 7.3 实战检查清单12项

1. 是否准备好迁往Graviton5。确认首尔可用系列（M9g、M9gd、C9g、C9gd）、R9g/T9g尚未提供、单价+9%与盈亏平衡需要+9%吞吐，以及arm64构建与镜像。
2. 是否用实际单价计算了盈亏平衡与区域溢价。首尔Graviton比弗吉尼亚贵约23%，M8g比Intel M8i便宜约15%。
3. 混合实例策略是否包含至少10种实例类型并覆盖全部可用区。尽量使用`InstanceRequirements`自动纳入新类型。
4. `OnDemandBaseCapacity`与`OnDemandPercentageAboveBaseCapacity`是否匹配稳定流量与Savings Plans承诺覆盖。
5. `SpotAllocationStrategy`是否为`price-capacity-optimized`，是否已清除`SpotMaxPrice`，是否启用`CapacityRebalance`。
6. Spot中断处理能否在两分钟内完成。检查EventBridge通知、元数据`spot/instance-action`、检查点、排空与挂钩超时。
7. 承诺是否只用于稳定基准。理解Compute SP（最高66%）、EC2 Instance SP（最高72%）、RI → SP的抵扣顺序、Spot不适用以及ODCR可享折扣。
8. 预热池是否确有必要（启动时间长）。确认不能与Spot、权重、Distribution Segments同用；添加生命周期挂钩；考虑停止状态计费。
9. Instance Refresh是否配置AutoRollback、CloudWatch告警、BakeTime与检查点。理解`MinHealthyPercentage` 100（零停机）与实例维护策略。
10. `ReplaceRootVolume`是否只在无ELB、混合策略、带`ImageId` Override、显式模板版本、无预热池时使用。重启时间是否已纳入维护窗口。
11. 容量预留是否区分Targeted与Open，并确认`reservations-then-balanced`或Distribution Segments的优先级。可中断CR是否只用于无回退前提下的可中断任务。
12. IMDSv2是否按默认值 → 检查`MetadataNoTokenRejected` → 强制的顺序推进。是否覆盖Organizations声明性策略、容器hop limit 2、用IAM禁止`ModifyInstanceMetadataDefaults`，以及现有实例需单独迁移。

### 7.4 结语

EC2设计最终归结为**“同样的工作花多少钱、能撑多久”**。Graviton5每小时贵9%，只在吞吐提升超过9%的负载上使用，其余留在Graviton4；首尔需要R9g或T9g时先看区域。Spot用`price-capacity-optimized`、Capacity Rebalancing和两分钟内完成的中断处理；启动时间长时只在条件合适时选择预热池（仅按需）或`ReplaceRootVolume`（无ELB）。需要容量保障时用ODCR与`reservations-then-balanced`，闲置预留通过可中断CR借出，IMDSv2则用账户默认值、强制与组织策略固化。

延伸阅读：组前端的负载均衡见[ALB、NLB、ELB路由·TLS·mTLS](/zh/posts/aws-alb-nlb-elb-routing-tls-mtls-design/)，实例存储与快照成本见[EBS·EFS的gp3·io2与快照](/zh/posts/aws-ebs-efs-gp3-io2-snapshots-cost-design/)，迁往容器见[ECS Fargate架构·部署·扩缩容](/zh/posts/aws-ecs-fargate-architecture-deployment-scaling-design/)，Kubernetes节点见[EKS Auto Mode·Pod Identity·Access Entries](/zh/posts/aws-eks-auto-mode-pod-identity-access-entries-design/)，指标与告警见[CloudWatch Logs·Metrics·Alarms](/zh/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/)，最小权限见[IAM最小权限·策略评估·STS](/zh/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)，网络路径见[VPC·NAT网关·PrivateLink](/zh/posts/aws-vpc-nat-gateway-privatelink-networking-design/)，无服务器见[Lambda冷启动·并发·RDS Proxy](/zh/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)。
