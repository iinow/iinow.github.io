---
layout: post
title: "AWS EBS与EFS实战设计：gp3/io2、Adaptive Volumes（gp3a/io2a）、TRIM与EFS Archive"
summary: "整理gp3与io2的扩展、Adaptive Volumes（gp3a/io2a）、TRIM、Multi-AZ、首尔与弗吉尼亚的EBS·EFS实际单价，以及EFS Archive与Elastic Throughput。"
image: /img/og/aws-ebs-efs-gp3-io2-snapshots-cost-design-zh.png
image_alt: "AWS EBS与EFS实战设计：gp3/io2、Adaptive Volumes（gp3a/io2a）、TRIM与EFS Archive"
category: 开发
lang: zh
ref: aws-ebs-efs-gp3-io2-snapshots-cost-design
permalink: /zh/posts/aws-ebs-efs-gp3-io2-snapshots-cost-design/
---

<dl class="facts">
  <div><dt>gp3最大容量</dt><dd>64<small>TiB</small></dd></div>
  <div><dt>gp3最大IOPS</dt><dd class="long">80,000</dd></div>
  <div><dt>TRIM处理单位</dt><dd>512<small>KiB</small></dd></div>
  <div><dt>首尔 gp3 单价</dt><dd class="long">$0.0912</dd></div>
</dl>

EBS成本漏掉的地方，大多不是性能，而是 **你预配的容量和保留的快照**。预配1 TiB却只用了300 GiB的卷、连已删除数据也原样带进去的快照、30天后仍未降级到IA的EFS文件——每个月都照常计费。反过来，性能配错会出故障，而为了优化搬移卷，又可能在凌晨丢掉恢复窗口。

2025年到2026年，Amazon EBS与EFS变化不小。EBS引入了 **gp3上限扩大**（2025-09-26，64 TiB·80,000 IOPS·2,000 MiB/s）、**io2 Block Express全面适用**、**Elastic Volumes 24小时内4次**、**Volume Clones**、**Recycle Bin支持卷**；2026-11-30同一天发布了 **Adaptive Volumes（gp3a·io2a）**、**所有卷类型的TRIM** 和 **Multi-AZ volumes**。EFS则有 **每个文件系统10,000个访问点**（2025-02-10）、**包括首尔在内的11个区域Elastic Throughput读取60 GiB/s**（2025-05-02），以及 **2026年12月起新文件系统自动加密**。

本文依据2026年12月底至2027年1月初的官方文档（`docs.aws.amazon.com/ebs/`、`efs/`、Amazon EC2 API Reference、What's New）和AWS Price List文件（`AmazonEC2` us-east-1与ap-northeast-2，2026-12-01生效；`AmazonEFS`，2026-12-10发布）核对，按实战设计顺序整理。美元金额为首尔（`ap-northeast-2`）与弗吉尼亚（`us-east-1`）的按需单价，按30天=720小时计算，GiB、MiB、GiB/s按1024进制。

1. EBS vs EFS vs S3 —— 什么数据放哪里
2. EBS卷类型与2025~2026年更新 —— gp3·io2·Adaptive Volumes·TRIM
3. 无停机运维 —— Elastic Volumes、Multi-AZ、Volume Clones、Recycle Bin
4. 价格 —— 首尔与弗吉尼亚的实际单价与计算示例
5. 快照·初始化·Multi-Attach —— FSR、Provisioned Rate、DLM
6. EFS实战设计 —— 存储类、Lifecycle、吞吐模式、挂载
7. 实战代码·监控·故障排查·12项检查清单

## 1. EBS vs EFS vs S3 —— 什么数据放哪里

### 1.1 三种存储一览

| 项目 | EBS · EFS · S3 |
|---|---|
| 访问方式 | EBS是挂到EC2的 **块设备**（NVMe，文件系统自己管），EFS是 **NFSv4.1共享文件**（POSIX权限·锁），S3是 **对象**（HTTP API，无目录） |
| 范围 | EBS位于单个AZ（2026-11-30起可选Multi-AZ两个AZ），EFS Regional跨多个AZ，S3在区域内3个以上AZ自动复制 |
| 并发连接 | EBS为1台实例（io1·io2·io2a可用Multi-Attach在同一AZ挂16台），EFS可数千客户端，S3几乎无上限 |
| 容量 | EBS用Elastic Volumes扩容，EFS自动增减到PB级，S3几乎无上限 |
| 持久性 | EBS gp3·gp3a 99.8~99.9%，io2·io2a 99.999%，Multi-AZ gp3 99.9999%·io2 99.99999999%，EFS与S3 11个9 |
| 延迟 | EBS gp3个位数ms，io2·io2a 16 KiB I/O平均低于500μs，EFS Standard约1ms（读）·2.7ms（写），IA·Archive数十ms，S3数十ms |
| 计费维度 | EBS：预配GiB（Adaptive按实际用量）+ IOPS·吞吐 + 快照；EFS：存储GB + 传输GB + IA·Archive访问；S3：存储GB + 请求 + 传输 |
| 典型用途 | EBS用于数据库·启动卷·容器PVC；EFS用于多实例共享的上传文件·ML数据集·主目录；S3用于静态文件·备份·数据湖·镜像 |

本质差别在于 **能同时写入的主体数量** 和 **数据所在AZ的数量**。单台实例独占的文件系统且要求低延迟就用块存储（EBS）；多台实例需要看到同一棵目录树就用POSIX共享文件（EFS）；按key而非路径读写就用对象存储（S3）。

### 1.2 选择流程

```mermaid
flowchart TB
  Q1{"需要共享文件?"}
  Q1 -- "是" --> Q2{"对象存储够用?"}
  Q2 -- "是" --> S3["S3 + 生命周期"]
  Q2 -- "否" --> EFS["EFS Regional + Elastic"]
  Q1 -- "否" --> Q3{"块设备?"}
  Q3 -- "是" --> Q4{"对延迟敏感?"}
  Q4 -- "是" --> IO2["io2a · io2"]
  Q4 -- "否" --> Q5{"未用超过250GiB?"}
  Q5 -- "是" --> GP3A["gp3a"]
  Q5 -- "否" --> GP3["gp3"]
  Q3 -- "否" --> S3B["S3 或 EFS"]
```

### 1.3 AZ边界决定成本与可用性

- **EBS困在一个AZ里。** 卷位于单个AZ，要搬到别的AZ得用快照（存于区域）或Volume Clone（仅同一AZ）。2026-11-30的Multi-AZ volumes在同一区域的两个AZ间同步复制，用 `FailoverVolumes` API切换，但只支持gp3·io2，价格是2倍。
- **EFS Regional跨AZ复制**，每个AZ一个挂载目标。One Zone只在单个AZ，AZ丢失可能丢数据；在首尔只能在 `apne2-az1`、`apne2-az2`、`apne2-az3` 创建。
- **S3以区域为单位**，自动吸收AZ故障；跨区域复制（CRR）可应对区域级故障。

## 2. EBS卷类型与2025~2026年更新

### 2.1 卷类型一览

| 卷类型 | 规格与用途 |
|---|---|
| `gp3` | 1 GiB~64 TiB，含3,000 IOPS·125 MiB/s，最高80,000 IOPS（500 IOPS/GiB，160 GiB以上）·2,000 MiB/s（8,000 IOPS以上·16 GiB以上），个位数ms，99.8~99.9%，可作启动卷 |
| `gp3a` | 与gp3相同性能·持久性，**按实际用量计费**，无免费基线性能（最低预配1,000 IOPS·125 MiB/s），TRIM默认开启，不支持Multi-AZ |
| `io2` | Block Express，4 GiB~64 TiB，最高256,000 IOPS（1,000:1，256 GiB以上）·4,000 MiB/s（每IOPS 0.256 MiB/s，16,000 IOPS以上），16 KiB I/O平均低于500μs，99.999%，Multi-Attach |
| `io2a` | 与io2相同架构·性能·持久性，按实际用量计费，最低100 IOPS，TRIM默认开启，Multi-Attach，不支持Multi-AZ |
| `io1` | 上一代预配IOPS（最高64,000 IOPS·1,000 MiB/s，16 TiB），建议无停机切换到io2 |
| `gp2` | 3 IOPS/GiB，最高16,000 IOPS，突发积分，每GiB比gp3贵20% |
| `st1`·`sc1` | HDD，125 GiB~16 TiB，最高500·250 IOPS与500·250 MiB/s，不可作启动卷，适合顺序大吞吐 |
| `standard` | 磁性上一代，1 GiB~1 TiB |

### 2.2 2025~2026变更时间线

| 日期 | 变更与实际意义 |
|---|---|
| 2025-02-10 EFS | 每个文件系统访问点1,000 → **10,000**（可申请提高） |
| 2025-04-30 EBS | 所有新建与已有 `io2` 卷进入Block Express架构：256,000 IOPS·4,000 MiB/s·64 TiB |
| 2025-05-02 EFS | Elastic Throughput最大读取20 → **60 GiB/s**（首尔、孟买、悉尼、伦敦），写入5 GiB/s |
| 2025-05-06 EBS | **Provisioned Rate for Volume Initialization** GA：指定100~300 MiB/s加速快照恢复 |
| 2025-07-16 EBS | 卷初始化状态可见：`describe-volume-status` 的进度与预计完成时间 |
| 2025-07-22 EBS | io2 Block Express扩展到除中国外的所有商业与GovCloud区域 |
| 2025-09-26 EBS | **gp3上限扩大**：16 → 64 TiB，16,000 → 80,000 IOPS，1,000 → 2,000 MiB/s |
| 2025-10-14 EBS | **Volume Clones** GA：同一AZ即时时间点复制，支持EBS CSI驱动 |
| 2025-11-20 EBS | **Recycle Bin支持EBS卷**：删除的卷保留1~7天并可即时恢复 |
| 2026-01-15 EBS | **Elastic Volumes滚动24小时最多4次**；前一次完成后可立即开始下一次 |
| 2026-11-30 EBS | **Adaptive Volumes（gp3a·io2a）**、**所有卷类型TRIM**、**Multi-AZ volumes** 同日发布 |
| 2026-12-14 EFS | 新文件系统 **自动加密**，即使 `Encrypted=false` 也加密创建 |

### 2.3 gp3大扩容与io2 Block Express

**gp3（2025-09-26）。** 最大容量从16 TiB到64 TiB（4倍），IOPS从16,000到80,000（5倍），吞吐从1,000到2,000 MiB/s（2倍）。这些上限相互关联。

- IOPS上限是 **每GiB 500 IOPS**，达到80,000 IOPS需要至少160 GiB（500 × 160 = 80,000）。
- 吞吐上限是 **每预配IOPS 0.25 MiB/s**，达到2,000 MiB/s需要至少8,000 IOPS和16 GiB。
- 基线3,000 IOPS·125 MiB/s包含在存储价格内，超出部分才按IOPS·吞吐计费。
- 唯独Outposts上的gp3保持16 TiB·16,000 IOPS·1,000 MiB/s上限。
- 实际收益：在难以用RAID合并多卷的容器环境里，现在一个gp3卷就能匹配64 TiB io2测试卷的容量。

**io2 Block Express。** 自2025-04-30起，已有io2卷也全部进入Block Express架构，2025-07-22扩展到所有商业与GovCloud区域。它通过SRD（Scalable Reliable Datagram）与Nitro实例通信，支持4 GiB~64 TiB、最高256,000 IOPS（1,000 IOPS/GiB，256 GiB以上）、最高4,000 MiB/s（每IOPS 0.256 MiB/s，16,000 IOPS以上）。设计指标是 **16 KiB I/O平均延迟低于500μs**、99.999%持久性（AFR不高于0.001%），超过800μs的离群I/O比gp3少10倍以上。io1可用 `ModifyVolume` 无停机切换，相同存储价格下IOPS·吞吐最高4倍。

### 2.4 Adaptive Volumes —— gp3a·io2a，按用掉的数据而不是预配容量

2026-11-30推出的 **Amazon EBS Adaptive Volumes** 改变了计费基准。卷大小仍要指定（OS·文件系统看到的最大容量），但账单基于 **实际存储的数据量**。实际用量可在CloudWatch指标 **`VolumeConsumedBytes`** 查看，删除数据并经OS TRIM回收后，账单随之下降。

- **价格结构。** 实际用量单价从与gp3·io2相同的每GiB单价起步，卷的实际用量 **超过500 GiB后自动适用更低单价**。首尔：gp3a $0.0912 → 超过500 GiB部分 $0.0684，io2a $0.1278 → 超过部分 $0.1026。AWS公告称相比gp3最高省50%、相比io2最高省25%，超过500 GiB的单价最多低28%（因区域而异，首尔的降幅约为25%和20%）。
- **gp3a没有基线性能。** gp3免费的3,000 IOPS·125 MiB/s不再包含，从最低 **1,000 IOPS·125 MiB/s** 起另行计费。io2a最低100 IOPS，性能与持久性同io2（99.999%，低于500μs）。
- **TRIM默认开启**，因为按实际用量计费时TRIM直接降低账单。
- **可用性与限制。** AWS公告说“大部分区域”，而用户指南写的是 **所有商业区域与GovCloud**（不含UAE、巴林、德国欧洲主权云、中国）。不支持Outposts·Local Zones·Wavelength，**也不能配置为Multi-AZ**。预配容量仍占用区域配额（首尔：gp3a 50 TiB，io2a 20 TiB，均可申请提高）。
- **迁移。** 用Elastic Volumes无停机完成 `gp3 → gp3a`、`io2 → io2a`。迁移后的卷会自动开启 `TrimOnAttach`，但TRIM需先detach/reattach一次才生效。
- **可预测性。** AWS称Adaptive Volumes让卷初始化、Elastic Volumes修改、快照创建等数据服务操作的耗时与搬移数据量成正比，更可预测；io2a比gp3a更快。

官方选择指南很简单。

| 条件 | 选择 |
|---|---|
| 预配容量小于250 GiB（启动卷等） | `gp3` |
| 预配容量超过1.5 TiB | `gp3a` |
| 未使用空间通常超过250 GiB | `gp3a` |
| 其他 | `gp3` |
| Provisioned IOPS工作负载 | 用 `io2a` 而不是 `io2` |

```mermaid
flowchart TB
  A["卷类型检查"] --> B{"低延迟·高IOPS?"}
  B -- "是" --> C["io2a · io2"]
  B -- "否" --> D{"超过1.5TiB?"}
  D -- "是" --> E["gp3a"]
  D -- "否" --> F{"未用超过250GiB?"}
  F -- "是" --> E
  F -- "否" --> G["gp3"]
  C --> H["用Elastic Volumes切换"]
  E --> H
  G --> H
```

“未用250 GiB”这个门槛来自计算。gp3a没有基线性能，要单独买3,000 IOPS·125 MiB/s，首尔每月 $17.10 + $5.70 = $22.80，正好等于约250 GiB的gp3存储（$0.0912 × 250 = $22.80），所以未用空间超过250 GiB时gp3a才划算。预配超过1.5 TiB后，凭借超过500 GiB的低价，即使装满gp3a也更便宜（1,500 GiB装满：gp3a为 $45.60 + 1,000 × $0.0684 = $68.40 + $22.80 = $136.80，与gp3的 $136.80 相等，再大则gp3a胜出）。

### 2.5 TRIM —— 把删除的块排除在快照和账单之外

自2026-11-30起，EBS在所有卷类型上支持TRIM。OS删除文件并发送NVMe deallocate（TRIM）后，EBS在之后创建的快照中排除这些块，Adaptive Volumes的实际用量也随之减少。已有快照不变。

- 默认 **仅gp3a·io2a开启**，`gp2`·`gp3`·`io1`·`io2`·`st1`·`sc1`·`standard` 关闭。通过卷属性 `TrimOnAttach` 在创建或修改时开关，实际连接生效的值用只读的 `TrimState` 查看。已挂载卷要先 `ModifyVolume` 改属性，再 **detach/reattach** 才生效。
- 处理单位为 **512 KiB**。未对齐的TRIM会把部分块视为已修改，计入下一个快照。
- 仅支持挂在 **Nitro实例** 上的卷。Local Zones·Wavelength·Outposts、中东（UAE·巴林）、德国欧洲主权云、中国区域、**Multi-AZ卷**、`trn2`·`trn2u`·`p6e-gb300` 实例均不支持。
- TRIM和写入一样 **消耗预配IOPS·吞吐**。官方文档建议用 `fstrim.timer` 这类 **定期TRIM**，安排在低负载时段和定期快照之前，而不是用 `discard` 挂载选项在每次删除时发送连续TRIM。
- 收益最大的是压缩页面或drop临时表的数据库；相反，预先分配文件空间的数据库删除行后不释放空间，没有效果。
- 可通过三种方式确认：新快照大小变化、`VolumeConsumedBytes` 下降、EBS详细性能统计中的 `trim_ops`。

## 3. 无停机运维 —— Elastic Volumes·Multi-AZ·Volume Clones·Recycle Bin

### 3.1 Elastic Volumes —— 滚动24小时内4次

自2026-01-15起，卷在 **滚动24小时内最多可修改4次**，前一次达到 `completed` 后可立即开始下一次（旧版6小时冷却已取消）。条件是卷处于 `in-use` 或 `available` 且此前修改全部完成。超过上限会返回 `VolumeModificationRateExceeded`，错误信息中给出下次可操作时间。

- 扩容在进入 `optimizing` 状态（通常几秒）时生效，性能要等 `completed` 才完全到位。1 TiB卷可能需要最多6小时，未完成初始化的卷更久。
- 从修改开始即按新配置计费，已提交的修改无法取消。
- 实务原则是“一次改到目标规格”。一点一点多次调整会很快耗尽4次限额。像夜间批处理和白天高峰这样的重复模式，现在可以按时间表升配再降配（AWS博客示例每月省约30%）。

### 3.2 Multi-AZ volumes —— 同一区域两个AZ同步复制

2026-11-30的Multi-AZ volumes用一个卷ID把数据 **同步复制** 到活动AZ与备用AZ。写入在两个副本都保存后才确认给应用，因此 **RPO为0**。可以提前在备用AZ挂载实例，但故障切换前不能读写或挂载文件系统。

- **切换。** 一次 `FailoverVolumes` API调用把备用副本提升为活动。99%的情况下设计为10秒以内完成，且没有自动故障切换。
- **持久性。** gp3 Multi-AZ为99.9999%（6个9），io2 Multi-AZ为99.99999999%（10个9）。
- **支持范围。** 仅gp3·io2，启动卷与数据卷均可，每实例最多挂64个。Multi-AZ **只能在创建时指定**，不能通过 `ModifyVolume` 从单AZ转换（需从快照新建）。快照与AMI不保留Multi-AZ配置。
- **不支持。** Multi-Attach、Fast Snapshot Restore、Volume Clone、Spot Instances、Auto Scaling组、根卷替换、卷复制（Copy volume）、EC2托管实例、NVMe预留、TRIM。美国西部（加利福尼亚）、巴林、UAE、GovCloud、中国区域没有该功能。
- **延迟与价格。** 读取延迟与单AZ接近，但写入会增加AZ间往返。gp3·io2的存储·IOPS·吞吐价格都是2倍（首尔 gp3 $0.1824/GiB、IOPS $0.0114、吞吐 $0.0912）。
- **权限。** 用 `ec2:MultiAzConfigurationType` 条件键（`multi-az-1`）控制创建·挂载·修改·快照·切换，`ec2:AvailabilityZone`·`ec2:AvailabilityZoneId` 同时包含两个AZ，按AZ限定的策略需要复查。

### 3.3 Volume Clones —— 同一AZ即时时间点复制

2025-10-14推出的Volume Clones用 **一次API调用** 即时复制同一AZ的卷。副本几秒内即可挂载使用，数据在后台复制。

- **条件。** 同账户·同AZ、**仅加密源卷**、副本容量不小于源卷；类型·容量·IOPS·吞吐可调整。支持所有卷类型，EBS CSI驱动也用它复制EKS的PVC。
- **一致性。** 与快照相同的 **crash-consistent** 复制。需要应用一致性时应先暂停I/O（PostgreSQL `pg_start_backup()`、XFS `xfs_freeze`）。
- **性能。** 初始化完成前，副本性能取3,000 IOPS·125 MiB/s、源卷预配性能、副本预配性能三者中的 **最低值**。复制期间源卷性能不受影响。
- **价格。** 按源数据每GiB一次性收费（首尔 $0.000912/GiB，弗吉尼亚 $0.0008/GiB）加副本的标准卷费用。
- **不能替代备份。** 应对AZ·区域故障仍靠快照；Volume Clones用于测试·开发环境。卷复制不支持FSR与Provisioned Rate for Volume Initialization。

### 3.4 Recycle Bin —— 删除的卷可在1~7天内找回

自2025-11-20起Recycle Bin支持EBS卷。误删的卷无需从快照恢复即可直接找回，最后一次快照到删除之间的数据不会丢失。

- 卷保留期为 **1~7天**（快照·AMI为1~365天）。每区域最多250条规则，每条规则50个标签对，区域级规则最多5对排除标签。
- 恢复的卷保留标签·权限·加密设置，**无需等待即可获得完整性能**。
- 没有额外费用，但保留期间的卷·快照按正常价格计费。
- 规则可以锁定，锁定后需等解锁延迟（7~30天）才能修改或删除。
- 归档快照命中规则时也会保留在Recycle Bin，并按归档价格计费。

## 4. 价格 —— 首尔与弗吉尼亚的实际单价

下表来自AWS Price List文件（EC2 2026-12-01生效，EFS 2026-12-10发布）。美元为USD按需单价，按30天计算。

### 4.1 EBS单价

| 项目 | 首尔（ap-northeast-2）/ 弗吉尼亚（us-east-1） |
|---|---|
| gp3存储 | $0.0912 / $0.08 每GiB-月 |
| gp3 IOPS（超出3,000部分） | $0.0057 / $0.005 每IOPS-月 |
| gp3吞吐（超出125 MiB/s部分） | $0.0456 / $0.04 每MiBps-月 |
| gp3a实际用量 | 500 GiB以内 $0.0912 / $0.08，超出 $0.0684 / $0.06 每GiB-月 |
| gp3a IOPS·吞吐 | 与gp3相同（$0.0057、$0.0456 / $0.005、$0.04） |
| io2存储 | $0.1278 / $0.125 每GiB-月 |
| io2 IOPS | $0.0666 / $0.065，32,001~64,000 $0.0466 / $0.0455，超过64,000 $0.0326 / $0.0319 每IOPS-月 |
| io2a实际用量 | 500 GiB以内 $0.1278 / $0.125，超出 $0.1026 / $0.09 每GiB-月 |
| io2a IOPS | 与io2相同 |
| gp2 / st1 / sc1 | $0.114 / $0.10，$0.051 / $0.045，$0.0174 / $0.015 每GiB-月 |
| 快照 Standard / Archive | $0.05 / $0.05，$0.0125 / $0.0125 每GiB-月 |
| 归档恢复 / 90天前提前删除 | $0.03 / $0.03 每GB，$0.0125 / $0.0125 每GiB-月 |
| Fast Snapshot Restore | $0.855 / $0.75 每快照·AZ·小时 |
| Volume Clone（一次性） | $0.000912 / $0.0008 每GiB |
| 初始化预配速率 | 100~200 MiB/s $0.0027 / $0.0024，201~300 MiB/s $0.0041 / $0.0036 每GiB |
| Multi-AZ gp3 | $0.1824 / $0.16 每GiB-月，IOPS $0.0114 / $0.010，吞吐 $0.0912 / $0.08 |
| Multi-AZ io2 | $0.2556 / $0.25 每GiB-月，IOPS $0.1332 / $0.13（32,001~64,000 $0.0932 / $0.091，超出 $0.0653 / $0.0637） |

### 4.2 EFS单价

| 项目 | 首尔 / 弗吉尼亚 |
|---|---|
| Standard存储 | $0.33 / $0.30 每GiB-月 |
| Infrequent Access（IA） | $0.0272 / $0.025 每GiB-月（Elastic Throughput文件系统为 $0.02 / $0.016） |
| Archive | $0.01 / $0.008 每GiB-月 |
| IA读写（含分层） | $0.011 / $0.01 每GB |
| Archive读写（含分层） | $0.033 / $0.03 每GB |
| Elastic Throughput 读 / 写 | 读 $0.03 / $0.03，写 $0.07 / $0.06 每GB |
| Provisioned Throughput | $6.60 / $6.00 每MiBps-月 |
| One Zone / One Zone IA | $0.176 / $0.16，$0.0145 / $0.0133 每GiB-月 |

### 4.3 计算示例（首尔）

**EBS gp3 vs gp3a —— 1,000 GiB卷，3,000 IOPS·125 MiB/s。**

| 场景 | 月费用 |
|---|---|
| gp3 1,000 GiB（含基线性能） | 1,000 × $0.0912 = **$91.20** |
| gp3a 预配1,000 GiB，实际用量300 GiB | 300 × $0.0912 = $27.36 + 3,000 × $0.0057 = $17.10 + 125 × $0.0456 = $5.70 → **$50.16** |
| gp3a，实际用量800 GiB | 500 × $0.0912 = $45.60 + 300 × $0.0684 = $20.52 + $22.80 → **$88.92** |
| gp3a，实际用量1,000 GiB（装满） | $45.60 + 500 × $0.0684 = $34.20 + $22.80 → $102.60（此容量下gp3更便宜） |

对于1,000 GiB的卷，实际用量低于约 **830 GiB** 时gp3a比gp3便宜。1,500 GiB装满时gp3a为 $45.60 + 1,000 × $0.0684 = $68.40 + $22.80 = $136.80，与gp3（$136.80）相等，再大则即使装满gp3a也更便宜——这正是官方指南“超过1.5 TiB → gp3a”的由来。

**EBS io2 vs io2a —— 1,000 GiB，10,000 IOPS。**

| 场景 | 月费用 |
|---|---|
| io2 | 1,000 × $0.1278 = $127.80 + 10,000 × $0.0666 = $666.00 → **$793.80** |
| io2a，实际用量400 GiB | 400 × $0.1278 = $51.12 + $666.00 → **$717.12** |
| io2a，实际用量800 GiB | 500 × $0.1278 = $63.90 + 300 × $0.1026 = $30.78 + $666.00 → **$760.68** |

io2a与io2单价相同且只按实际用量计费，所以只要不超过预配容量，就不会比io2贵。

**EFS —— 1,000 GiB，首尔。**

| 场景 | 月费用（访问·分层另计） |
|---|---|
| 全部Standard | 1,000 × $0.33 = **$330.00** |
| Standard 100 + IA 800 + Archive 100 | $33.00 + 800 × $0.0272 = $21.76 + 100 × $0.01 = $1.00 → **$55.76** |

另加一次性分层费用（800 GiB转入IA：$0.011 × 800 = $8.80，100 GiB转入Archive：$0.033 × 100 = $3.30）和实际读取费用。比全部放Standard便宜约83%，但把常读数据降到IA会产生 $0.011/GB 的读取费，30天规则要与实际访问模式匹配。

### 4.4 从单价得出的判断

- **gp3a的盈亏平衡是“未用空间250 GiB”。** 预配越大、使用率越低越划算；1.5 TiB以下且接近满载时gp3更优。
- **io2永远是io2a的候选。** 同等性能·持久性·基础单价，按实际用量计费，AWS也建议用io2a替代io2。
- **FSR按开启时长计费。** 弗吉尼亚 $0.75/小时、首尔 $0.855/小时，一个快照在一个AZ开一个月就是 $540 / $615.60。批量启动结束后要关闭。
- **快照Archive面向90天以上保留。** $0.05 → $0.0125 省75%，但取回要 $0.03/GB 且最长72小时，90天前删除还要补剩余天数。只用于月度·季度·年度快照，每日增量快照留在Standard（归档总是完整快照，更大）。
- **Multi-AZ价格翻倍。** 只用于AZ故障时必须RPO为0和10秒切换的工作负载，否则跨AZ复制或快照恢复已足够。

## 5. 快照·初始化·Multi-Attach

### 5.1 快照的运作与成本

EBS快照是存放在S3的 **增量** 备份。第一份快照是全部块，之后只存储变化的块。删除快照只删除该快照独有的块，所以成本接近实际变化量而不是“卷大小 × 快照数”。开启TRIM的卷，已删除的块不会进入新快照。

- **保留策略用DLM（Data Lifecycle Manager）** 管理。有快照生命周期策略（保留期、转入归档层、跨区域复制、启用FSR）、AMI生命周期策略和事件驱动策略，2026年还增加了Multi-AZ卷的快照策略。
- **归档快照的限制** 要记住。归档快照总是 **完整快照**，比增量快照大。恢复到Standard之前不能用于创建卷·共享·复制，恢复最长72小时。最短保留90天，**临时恢复（temporary restore）** 期间Standard副本与Archive原件 **双重计费**。
- 用 `RestoreSnapshotTier` 恢复到Standard，之后按Standard价格（$0.05/GiB-月）计费。

### 5.2 新卷为什么慢 —— 四种初始化策略

从快照创建的卷在所有块从S3下载完成前性能会波动。空卷创建后立即满性能，快照恢复则不然。

| 方法 | 特点与适用场景 |
|---|---|
| 默认（lazy） | 首次访问时按需下载块，延迟抖动、完成时间难预测。对性能不敏感的小量恢复 |
| Fast Snapshot Restore（FSR） | 预先启用快照·AZ组合。16 TiB以下，最高64,000 IOPS·1,000 MiB/s即时满性能。每区域5个（可申请提高），按开启时长计费。频繁批量启动的AMI·DR |
| Provisioned Rate for Volume Initialization（PRVI） | 创建时指定100~300 MiB/s，按 **快照数据量** 一次性计费（首尔 100~200 MiB/s $0.0027/GiB，201~300 $0.0041/GiB）。区域合计5,000 MiB/s上限。可预测的批量启动、超过16 TiB、一次性恢复 |
| Volume Clone | 同一AZ即时可用，后台复制。测试·开发环境 |

PRVI把100 GiB快照数据指定为300 MiB/s，约341秒（100 GiB / 300 MiB/s）完成，费用 $0.41。同样的恢复若用FSR，需要提前在各AZ启用快照，所以 **一次性恢复用PRVI，反复批量创建用FSR** 才合适。若快照已启用FSR又指定了PRVI速率，以PRVI为准。PRVI按快照数据量计费，失败请求不收费，但创建后删除卷仍会计费。平均速率在99%的时间内保持在指定值的10%以内。

### 5.3 查看初始化状态

自2025-07-16起可用 `describe-volume-status` 查看初始化进度。`InitializationStatusDetails` 给出类型（`default`·`provisioned-rate`·`volume-copy`）、进度0~100、状态（`initializing`·`completed`），PRVI还显示 `EstimatedTimeToCompleteInSeconds`。信息最多滞后5分钟，FSR卷创建后立即显示100%。初始化完成后5分钟内发出EventBridge事件，可据此或按 `initialization-state=completed` 来启动应用。

```mermaid
sequenceDiagram
  participant App as 应用
  participant API as EC2 API
  participant Vol as 新卷
  App->>API: CreateVolume(rate 300)
  API->>Vol: 创建·active
  App->>API: describe-volume-status
  API-->>App: initializing 40%·剩余90秒
  Vol->>Vol: 从S3下载块
  API-->>App: completed + EventBridge
  App->>Vol: 挂载并接入流量
```

### 5.4 Multi-Attach —— 多台实例共用一个卷

Multi-Attach把一个卷同时挂到 **同一AZ最多16台Nitro实例**。仅支持 `io1`·`io2`·`io2a`（Windows仅 `io2`·`io2a`），无额外费用。

- 所有实例都有读写权限，所以 **不能用XFS·EXT4这类普通文件系统**。应使用为多服务器并发写入设计的集群文件系统（GFS2、OCFS2等），并用NVMe预留（`nvme resv-*`）做I/O隔离（fencing）。隔离与写入顺序由应用负责。
- 不能作启动卷，实例启动时无法开启（需先建卷再启用），每台实例的块设备映射只挂一次。
- CloudWatch指标是所有已挂实例的汇总，看不到单实例性能。
- TRIM命令也遵循与写入相同的顺序与隔离规则，每个挂载各有自己的 `TrimState`。
- 最后一台实例的delete-on-termination设置决定卷是否删除，所有实例保持一致更安全。
- Multi-Attach卷之间只能在 `io1`·`io2`·`io2a` 之间修改类型，不能改成其他类型。

## 6. EFS实战设计

### 6.1 文件系统类型与存储类

EFS是基于NFSv4.1（及v4.0）的共享文件存储，不支持Windows实例。

- **Regional**（推荐）跨AZ复制，可用性SLA 99.99%，持久性11个9。**One Zone** 只在单个AZ，AZ丢失可能丢数据，SLA为99.9%，且One Zone文件系统由AWS Backup自动备份。首尔可在 `apne2-az1·2·3` 创建One Zone。
- **存储类** 有Standard、Infrequent Access（IA）、Archive三种。新数据总是先写入Standard，Lifecycle Management按最后访问时间降到IA·Archive。

| 类别 | 延迟·最低计费·特点 |
|---|---|
| Standard | 首字节低于1ms（读约1ms、写约2.7ms），无最低计费。活跃数据、SSD延迟 |
| Infrequent Access | 首字节数十ms，每文件最低128 KiB计费。每季度访问几次，读写按GB计费 |
| Archive | 首字节数十ms，每文件128 KiB·最短保留90天。每年访问几次，**仅限Elastic Throughput** |

- **Lifecycle默认值** 是“30天未访问 → IA”“90天未访问 → Archive”，“转回Standard”默认 **关闭**。如果有些文件会再次读取，要开启Intelligent-Tiering的“首次访问时转Standard”策略；否则文件留在IA·Archive并持续产生读取费。
- 使用Archive策略的文件系统 **不能切到Bursting·Provisioned吞吐模式**（固定Elastic）。Archive是按文件的层级，不是文件系统设置。
- **访问会重置计时器**，元数据（名称·所有者·目录结构）始终在Standard。对IA·Archive文件的写入先写到Standard，24小时后才能再降级。转换以文件为单位、适用于整个文件系统。
- **128 KiB最低计费** 是陷阱。小文件成千上万时，即使降到IA·Archive，账单也可能高于表面GB数，还要加上分层（写入）与读取费。以小文件为主的数据集最好不要转入IA。

### 6.2 吞吐模式 —— Elastic·Provisioned·Bursting

| 模式 | 特点与适用场景 |
|---|---|
| Elastic（默认·推荐） | 随活动自动伸缩，只按传输GB计费（首尔读 $0.03、写 $0.07），无突发积分。难以预测或平均:峰值不超过5% |
| Provisioned | 保证指定MiB/s（$6.60/MiBps-月），只对超出Standard存储基线吞吐的部分计费。平均:峰值5%以上的稳定高负载 |
| Bursting | Standard存储每GiB 50 KiB/s基线，有积分时可突发到每TiB 100 MiB/s（最低100 MiB/s），无积分时每TiB 50 MiB/s（最低1 MiB/s）。无吞吐费 |

- **文件系统上限（Elastic，Regional）。** 包括首尔在内的11个区域（俄亥俄、弗吉尼亚、俄勒冈、孟买、首尔、新加坡、悉尼、东京、法兰克福、爱尔兰、伦敦）为读 **60 GiB/s**、写 **5 GiB/s**，其他区域读20 GiB/s、写1 GiB/s。Provisioned为读3~10 GiB/s·写1~3.33 GiB/s，Bursting为读3~5 GiB/s·写1~3 GiB/s。
- **单客户端上限。** Elastic用 `amazon-efs-utils` 2.0以上或EFS CSI驱动挂载时读写合计1,500 MiB/s，其他为500 MiB/s。Provisioned·Bursting为500 MiB/s。大节点上要确认 `amazon-efs-utils` 版本。
- **IOPS。** Elastic Regional默认频繁读取数据读250,000、不频繁读取数据读90,000、写50,000，可申请提高最多10倍。Provisioned读55,000·写25,000，Bursting与One Zone读35,000·写7,000。每个NFS请求按实际大小与4 KiB中较大者计入吞吐。
- **性能模式。** General Purpose为默认且延迟最低。Max I/O是上一代模式，延迟更高，且不能与One Zone·Elastic同用，官方文档也推荐General Purpose。

### 6.3 挂载·访问点·安全

- **访问点** 每个文件系统最多 **10,000个**（2025-02-10从1,000扩大，可申请提高）。每个访问点强制POSIX用户（UID/GID）与根目录，实现按应用隔离权限与数据。在EKS上，EFS CSI驱动为每个PVC创建访问点。
- **挂载。** 用 `amazon-efs-utils` 加 `-o tls`（传输加密）、`-o iam`（NFS客户端IAM授权）、`accesspoint=` 选项。`/etc/fstab` 加 `_netdev,nofail,noresvport,tls,iam` 以应对启动顺序与网络中断。安全组开放NFS用的TCP 2049，每个AZ放一个挂载目标。
- **IAM授权。** 可用 `elasticfilesystem:ClientMount` 等以IAM控制NFS客户端访问；配合 `-o iam`，实例配置文件就是文件访问权限。
- **加密。** 自2026年12月起 **所有新文件系统自动加密**（2026-12-14写入文档）。即使API传 `Encrypted=false` 也会加密，默认KMS密钥是AWS托管的 `aws/elasticfilesystem`，也可指定客户托管密钥。创建后无法更改加密设置，已有未加密文件系统需用复制（Replication）迁到新的加密文件系统。新文件系统的 `elasticfilesystem:Encrypted` 条件键始终评估为 `true`。

### 6.4 EFS选择流程

```mermaid
flowchart TB
  A{"平均:峰值超过5%?"}
  A -- "是" --> P["Provisioned Throughput"]
  A -- "否" --> E["Elastic Throughput"]
  E --> T{"一个AZ够用?"}
  T -- "是" --> OZ["One Zone"]
  T -- "否" --> R["Regional"]
  E --> L{"30天未访问文件多?"}
  L -- "否" --> S["保持Standard"]
  L -- "是" --> C{"小文件占多数?"}
  C -- "是" --> S2["跳过IA"]
  C -- "否" --> IA["30天IA→90天Archive"]
```

## 7. 实战代码·监控·故障排查·检查清单

### 7.1 AWS CLI —— gp3a·TRIM·初始化·归档·Recycle Bin

```bash
# 1) 创建gp3a卷：容量设大，只预配3,000 IOPS·125 MiB/s（TRIM默认开启）
aws ec2 create-volume \
  --availability-zone ap-northeast-2a \
  --size 2048 --volume-type gp3a --iops 3000 --throughput 125 \
  --trim-on-attach enabled

# 2) gp3 → gp3a无停机切换。TRIM需在完成后detach/reattach一次才生效
aws ec2 modify-volume --volume-id vol-0123456789abcdef0 \
  --volume-type gp3a --iops 3000 --throughput 125
aws ec2 describe-volumes-modifications --volume-ids vol-0123456789abcdef0

# 3) 查看TRIM属性与状态
aws ec2 describe-volumes --volume-ids vol-0123456789abcdef0 \
  --query 'Volumes[0].{type:VolumeType,trimOnAttach:TrimOnAttach,trimState:TrimState}'

# 4) 以300 MiB/s从快照创建并查看进度
aws ec2 create-volume --availability-zone ap-northeast-2a \
  --snapshot-id snap-0123456789abcdef0 --volume-type gp3 \
  --size 500 --iops 16000 --throughput 1000 \
  --volume-initialization-rate 300
aws ec2 describe-volume-status --volume-ids vol-0123456789abcdef0 \
  --query 'VolumeStatuses[0].InitializationStatusDetails'

# 5) 把旧快照转入归档层（最短90天）
aws ec2 modify-snapshot-tier --snapshot-id snap-0123456789abcdef0 --storage-tier archive

# 6) 区域级Recycle Bin规则，删除的卷保留7天
aws rbin create-rule --resource-type EBS_VOLUME \
  --retention-period RetentionPeriodValue=7,RetentionPeriodUnit=DAYS \
  --description "EBS volume 7-day recycle bin"
```

### 7.2 Linux —— fstrim与EFS挂载

```bash
# 确认NVMe是否声明discard（DISC-GRAN·DISC-MAX非0表示支持TRIM）
lsblk --discard /dev/nvme1n1

# 推荐定期TRIM；discard挂载选项在删除风暴时会争抢预配IOPS
sudo systemctl enable --now fstrim.timer
systemctl list-timers fstrim.timer

# EFS：amazon-efs-utils + TLS + IAM + 访问点
sudo mount -t efs -o tls,iam,accesspoint=fsap-0123456789abcdef0 \
  fs-0123456789abcdef0:/ /mnt/efs

# /etc/fstab
# fs-0123456789abcdef0:/ /mnt/efs efs _netdev,nofail,noresvport,tls,iam,accesspoint=fsap-0123456789abcdef0 0 0
```

### 7.3 Terraform —— EFS Lifecycle与访问点

```hcl
resource "aws_efs_file_system" "data" {
  throughput_mode = "elastic"
  encrypted       = true

  lifecycle_policy {
    transition_to_ia                    = "AFTER_30_DAYS"
    transition_to_archive               = "AFTER_90_DAYS"
    transition_to_primary_storage_class = "AFTER_1_ACCESS"
  }
}

resource "aws_efs_access_point" "app" {
  file_system_id = aws_efs_file_system.data.id

  posix_user {
    uid = 1000
    gid = 1000
  }

  root_directory {
    path = "/app"
    creation_info {
      owner_uid   = 1000
      owner_gid   = 1000
      permissions = "755"
    }
  }
}
```

### 7.4 监控指标

| 对象 | 指标与含义 |
|---|---|
| EBS性能 | `VolumeReadOps`·`VolumeWriteOps`、`VolumeQueueLength`（等待I/O）、`VolumeReadLatency`·`VolumeWriteLatency`（Nitro，1分钟）、`VolumeThroughputPercentage`·`VolumeConsumedReadWriteOps`（io1·io2·io2a） |
| EBS突发·容量 | `BurstBalance`（gp2·st1·sc1）、`VolumeConsumedBytes`（Adaptive实际用量）、详细性能统计的 `trim_ops`（TRIM流量） |
| EFS吞吐·IOPS | `MeteredIOBytes`（Elastic计费GB）、`BurstCreditBalance`（Bursting）、`PercentIOLimit`（接近IOPS上限的程度） |
| EFS容量·连接 | `StorageBytes`（按StorageClass维度的Standard·IA·Archive）、`ClientConnections`、复制时的 `TimeSinceLastSync` |

### 7.5 按症状排查

| 症状 | 原因与处理 |
|---|---|
| gp3设80,000 IOPS被拒 | 卷小于160 GiB（500 IOPS/GiB）。扩容或改用io2a |
| gp3设2,000 MiB/s被拒 | IOPS低于8,000或小于16 GiB（每IOPS 0.25 MiB/s）。同时提高IOPS |
| 改为gp3a后账单没变 | 查看 `VolumeConsumedBytes`。迁移卷需detach/reattach前不适用TRIM；检查OS的 `fstrim.timer` 与数据库是否preallocate |
| 开启TRIM后快照仍很大 | 已有快照不变，只有TRIM后 **新创建的** 快照才排除；同时检查512 KiB对齐 |
| TRIM无法开启 | Xen实例、Local Zones·Wavelength·Outposts、Multi-AZ卷、中东·中国·欧洲主权云、`trn2`·`trn2u`·`p6e-gb300` 不支持 |
| 执行fstrim后服务变慢 | TRIM消耗预配IOPS·吞吐。安排在凌晨低负载定期执行，并去掉 `discard` 挂载选项 |
| Elastic Volumes返回 `VolumeModificationRateExceeded` | 滚动24小时4次上限。等到错误时间，别分多次、一次改到目标规格 |
| 转换为Multi-AZ失败 | `ModifyVolume` 不行，需从快照新建Multi-AZ卷；检查区域与IAM `ec2:MultiAzConfigurationType` |
| Multi-AZ写入延迟变大 | 增加了AZ间往返。用代表性负载压测，增加队列深度，或改为单AZ加应用层复制 |
| Multi-Attach下文件系统损坏 | XFS·EXT4不能多机同时写。使用集群文件系统与NVMe预留隔离 |
| 从快照恢复的卷最初很慢 | 正在初始化。查看 `describe-volume-status`，使用PRVI（100~300 MiB/s）或FSR |
| FSR费用超出预期 | 按快照×AZ×小时计费（首尔 $0.855/小时，每月 $615.60）。只在批量启动期间开启，结束后关闭 |
| 从归档快照创建卷失败 | 先恢复到Standard（最长72小时，$0.03/GB）。90天前删除·永久恢复要补剩余天数 |
| EFS突然变慢 | Bursting积分 `BurstCreditBalance` 耗尽 → 切Elastic；查看 `PercentIOLimit`；单客户端1,500 MiB/s需 `amazon-efs-utils` 2.0以上 |
| EFS IA比Standard更贵 | 每文件128 KiB最低计费加分层·读取GB费用。小文件不要转入IA |
| 启用Archive后改不了吞吐模式 | 含Archive的文件系统固定Elastic（不能切Bursting·Provisioned） |
| EFS挂载超时 | 安全组TCP 2049、各AZ挂载目标、DNS、使用 `-o iam` 时的IAM权限 |
| 新EFS意外被加密 | 2026年12月起新文件系统一律加密；已有未加密卷无法更改 → 用复制迁移 |

### 7.6 12项实战检查清单

1. 是否按数据形态选了存储：单实例块I/O用EBS，多实例共享目录树用EFS，按key读写的数据用S3。
2. 是否核对了gp3上限（64 TiB·80,000 IOPS·2,000 MiB/s）与条件（160 GiB、8,000 IOPS·16 GiB、Outposts例外），并评估能否用一个卷替代RAID。
3. 是否比较了卷的预配容量与实际用量（Compute Optimizer）；未用超过250 GiB或预配超过1.5 TiB选gp3a，启动卷留gp3。
4. 是否把gp3a没有免费基线性能（3,000 IOPS·125 MiB/s首尔每月 $22.80）计入预算；是否把io2列为io2a的候选。
5. 是否开启TRIM：gp3a·io2a默认，其他需 `TrimOnAttach=enabled` 加detach/reattach；OS是否开启 `fstrim.timer` 并在定期快照前执行。
6. Elastic Volumes滚动24小时4次、完成后可立即下一次是否写进运维手册；修改是否一次到目标规格。
7. Multi-AZ是否只用于需要RPO为0的地方；是否确认2倍价格、写入延迟增加、不可原地转换、不支持Multi-Attach·FSR·TRIM及支持区域。
8. 快照是否用DLM设定保留期，只把90天以上的转入Archive；是否考虑归档为完整快照、恢复72小时、$0.03/GB。
9. 是否为误删设置了Recycle Bin卷规则（1~7天），并了解保留期间照常计费。
10. 是否选好了初始化策略：一次性恢复用PRVI（100~300 MiB/s），反复批量启动用FSR，同一AZ测试用Volume Clone。
11. Multi-Attach是否只在有集群文件系统与NVMe预留隔离时使用；是否确认启动卷限制、汇总指标、delete-on-termination设置。
12. EFS是否以Regional + Elastic Throughput + Lifecycle（30天IA、90天Archive、首次访问转Standard）为默认，并落实128 KiB最低计费·小文件排除·Archive固定·默认加密（2026-12）·TLS+IAM挂载·访问点隔离。

### 7.7 结语

EBS与EFS的设计最终归结为 **“按用量付费还是按预配付费”** 与 **“什么时候需要取回数据”**。需要块I/O就用gp3（使用率低、容量大用gp3a）与io2a，用TRIM和快照策略把无用数据从账单里剔除，初始化按频率在PRVI·FSR·Clone中选。多实例要共享文件时，以EFS Regional加Elastic Throughput为默认，用Lifecycle在30天转IA、90天转Archive，同时避开小文件和常读数据的陷阱。2026-11-30同日推出的Adaptive Volumes·TRIM·Multi-AZ同时改变了“大预配、小使用”卷和AZ故障保护的做法，下一次成本检查不妨先看 `VolumeConsumedBytes` 与快照大小。

相关阅读：对象存储的生命周期与成本设计见 [S3存储类·生命周期·安全](/zh/posts/aws-s3-storage-classes-lifecycle-security-optimization/)，数据库可用性设计见 [Aurora PostgreSQL架构与故障切换](/zh/posts/aws-aurora-postgresql-architecture-failover-scaling-design/)，通往存储的网络路径见 [VPC·NAT网关·PrivateLink](/zh/posts/aws-vpc-nat-gateway-privatelink-networking-design/)，EKS上的卷见 [EKS Auto Mode·Pod Identity·Access Entries](/zh/posts/aws-eks-auto-mode-pod-identity-access-entries-design/)，可观测性见 [CloudWatch Logs·Metrics·Alarms](/zh/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/)，无服务器存储访问见 [Lambda冷启动·并发·RDS Proxy](/zh/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)。
