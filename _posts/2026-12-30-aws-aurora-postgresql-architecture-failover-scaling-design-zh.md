---
layout: post
title: "AWS Aurora PostgreSQL实战：存储架构、Serverless 0 ACU、主备切换、Blue/Green与DSQL"
summary: "按2026年12月AWS官方文档梳理Aurora PostgreSQL：6副本存储与仲裁、Serverless 0 ACU自动暂停、主备切换与RDS Proxy、JDBC Wrapper、Blue/Green、Limitless与DSQL。"
image: /img/og/aws-aurora-postgresql-architecture-failover-scaling-design-zh.png
image_alt: "AWS Aurora PostgreSQL实战：存储架构、Serverless 0 ACU、主备切换、Blue/Green与DSQL"
category: 开发
lang: zh
ref: aws-aurora-postgresql-architecture-failover-scaling-design
permalink: /zh/posts/aws-aurora-postgresql-architecture-failover-scaling-design/
---

<dl class="facts">
  <div><dt>存储副本</dt><dd>6<small>副本</small></dd></div>
  <div><dt>auto-pause 下限</dt><dd>0<small>ACU</small></dd></div>
  <div><dt>主备切换(通常)</dt><dd>30<small>秒</small></dd></div>
  <div><dt>只读副本上限</dt><dd>15<small>个</small></dd></div>
</dl>

Aurora PostgreSQL与其说是“托管的 PostgreSQL”，不如说是**把存储和计算拆开重做的数据库**。Writer不把数据页写到共享磁盘，只把 redo 日志记录发送到存储层；存储节点把 10 GiB 的段保持为跨 3 个可用区的 6 个副本，并用仲裁（写 4/6、读 3/6）维持一致性。最多 15 个 Reader 共享同一个卷，所以加副本不需要复制表；Writer 故障时其中一台在 30 秒左右被晋升。不理解这个结构，成本（Standard 与 I/O-Optimized）、Serverless 的 0 ACU 暂停、主备切换时的 DNS 和连接池问题，看起来就像一堆互不相关的配置。

2026 年也有不少变化。**2026 年 4 月** Aurora Serverless v2 更名为 **Aurora serverless**，新的平台版本和引擎版本把容量范围扩到 **0~384 ACU**（旧版本为 0~256 ACU）。Aurora PostgreSQL 的 18 大版本在 2026 年 6 月随 18.3 到来，12 月 23 日发布了 18.7。**Aurora DSQL** 自 2025 年 5 月 GA 以来，2026 年陆续加入了 PL/pgSQL（11 月）、触发器（12 月 17 日）、每库 1,000 个 schema、PITR（最长 35 天）和 3 区域对等集群（12 月 17 日）——“不支持触发器、不支持扩展”的旧说法，对触发器已经不再成立。

本文以 2026 年 12 月 30 日的 AWS 官方文档（`docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/`、`docs.aws.amazon.com/aurora-dsql/`、Aurora 定价页和 AWS 价格文件）为准，按实务顺序整理存储架构、成本、Serverless、主备切换、Blue/Green 和写扩展（Limitless、DSQL）。美元价格除特别说明外均为美国东部（弗吉尼亚北部，us-east-1）。

1. 分离式存储 —— 10 GiB 段、6 副本、4/6 与 3/6 仲裁、自动修复
2. 成本 —— Aurora Standard 与 I/O-Optimized、盈亏平衡与切换规则
3. Aurora serverless —— 0 ACU auto-pause、0~384 ACU、阻碍暂停的条件
4. 高可用与主备切换 —— 优先级 tier、CNAME 与 DNS、RDS Proxy、Advanced JDBC Wrapper
5. Blue/Green 部署 —— 逻辑复制的暂存环境、switchover、PostgreSQL 限制
6. 写扩展 —— Global Database、Limitless、DSQL，故障排查与 12 项清单

## 1. 分离式存储 —— 10 GiB 段、6 副本、4/6 与 3/6 仲裁、自动修复

### 1.1 日志式存储与仲裁

Aurora 的**集群卷（cluster volume）**是 SSD 上的一个虚拟卷，但数据实际分布在同一个区域的**跨越 3 个可用区的 6 个存储节点**上。文档写道：“当数据写入主实例时，Aurora 会跨可用区同步复制到 6 个存储节点。”关键一点是，这种复制**与 DB 实例数量无关**——无论有多少 Writer 和 Reader，数据始终是 6 个副本，加 Reader 也不会复制数据。

Aurora 存储是**日志式（log-structured）**的。普通 PostgreSQL 会把页写盘、另行保留 WAL；而 Aurora 的 DB 实例**只向存储层发送 redo 日志记录**，由存储节点从日志生成数据页。因此 Writer 上没有页 I/O，也没有检查点 I/O。用文档的话说，这“消除了 I/O 冻结，并把备份期间的延迟尖峰降到最低”。

卷被切成 **10 GiB 的段**，每个段的 6 个副本组成一个保护组。2017 年 AWS 数据库博客的解释是：6 个副本中 3 个是同时保存数据页和日志的 full 段，3 个是只保存日志的 tail 段（每个可用区各 1 个 full、1 个 tail）。单个 10 GiB 段在 **10 Gbps 链路上约 10 秒**就能修复，平均修复时间短，双重故障概率因此大幅下降。

一致性靠仲裁。写入会发往全部 6 个副本，**4 个确认即提交**（写仲裁 4/6）；读取只需任意 **3 个**（3/6）。结果如下。

| 要素 | 取值 | 保证 · 含义 |
|---|---|---|
| 段 | 10 GiB | 独立保护组的单位，故障与修复也以段为单位 |
| 复制 | 6 副本 · 3 AZ（每 AZ 2 个） | 整个可用区故障仍可写入（AZ+1 持久性） |
| 写仲裁 | 4/6 | 丢失 2 个副本仍保持写可用 |
| 读仲裁 | 3/6 | 丢失 3 个副本仍可读，也是重建仲裁的依据 |
| 自动修复 | 自动扫描与修复 | 持续检查块和磁盘错误，从其他副本重建 |
| 卷上限 | 256 TiB（按版本） | PG 17.5+、16.9+、15.13+ 为 256 TiB，更早版本为 128 TiB |

Reader 也共享这个卷，所以 Reader 的复制延迟不是磁盘重放延迟，而是 **Reader 页缓存落后 Writer 多少**。CloudWatch 的 `ReplicaLag`（Aurora PostgreSQL）与 `AuroraReplicaLag` 展示它，SQL 里用 `aurora_replica_status()` 函数查看。

```sql
SELECT server_id,
       CASE WHEN session_id = 'MASTER_SESSION_ID' THEN 'writer' ELSE 'reader' END AS role,
       replica_lag_in_msec AS lag_ms,
       cur_replay_latency_in_usec
FROM aurora_replica_status()
ORDER BY replica_lag_in_msec NULLS FIRST;
```

### 1.2 卷容量与只读副本

卷上限随引擎版本变化。**Aurora PostgreSQL 17.5、16.9、15.13 及以上**最高 **256 TiB**，更早版本为 128 TiB（2025 年 6 月 30 日从 128 TiB 翻倍）。PostgreSQL 单表上限为 32 TiB，大表要配合分区。卷会随数据自动增长，`DROP TABLE` 或 `TRUNCATE` 删除数据后分配空间也会回收（旧版本一旦增长就不会缩小）。剩余空间看 `AuroraVolumeBytesLeftTotal`，用量看 `VolumeBytesUsed`。

读扩展最多到 **15 个 Aurora Replica（Reader）**。Reader 读同一个卷，所以几分钟内就能挂上、无需复制表，同时也是故障晋升目标。应用只通过**集群端点**（始终指向当前 Writer）和**Reader 端点**（在 Reader 间负载均衡）连接，实例端点只用于诊断。如果 Reader 规格不同，可以用**自定义端点**把一组实例圈起来。

### 1.3 架构一图看清

```mermaid
flowchart TB
  C["应用"] --> E["集群端点<br/>指向Writer的CNAME"]
  E --> W["Writer实例"]
  W -->|"只发送redo日志"| Q["6个存储节点<br/>3 AZ × 2副本"]
  Q -->|"写4/6 · 读3/6"| P["10 GiB段<br/>自动修复"]
  E -.->|"CNAME切换"| R["最多15个Reader<br/>按优先级tier晋升"]
  R --> Q
```

### 1.4 与 RDS Multi-AZ 和自建 Patroni 的比较

| 项目 | Aurora PostgreSQL | RDS for PostgreSQL · 自建 |
|---|---|---|
| 存储复制 | 跨 3 AZ 的 6 副本与仲裁，与实例数无关 | Multi-AZ：1 个同步备库（或 2 个可读备库）。自建：流复制 + Patroni |
| 主备切换 | 晋升 Reader，通常 30 秒左右、不到 60 秒 | Multi-AZ 通常 60~120 秒（2 个可读备库不到 35 秒）。自建需自行设计 DCS 与选主 |
| 读扩展 | 最多 15 个，共享同一卷 | 最多 15 个只读副本（独立存储、复制延迟）。自建备库承担读有限 |
| 容量 | 最高 256 TiB（按版本） | RDS 基于 EBS；自建直接管理磁盘 |
| 运维负担 | AWS 托管（补丁、备份、恢复） | 自建的备份、切换和 switchover 都要自己扛 |

自建高可用（Patroni 5.0、etcd、PgBouncer、HAProxy）的设计见[PostgreSQL 高可用与自动故障转移设计](/zh/posts/postgresql-ha-patroni-replication-failover-design/)。迁移到 Aurora 后，流复制、仲裁成员关系和晋升脚本由 AWS 代管，但反过来说，**DNS 切换、连接池和重试仍是应用自己的事**（第 4 节）。

## 2. 成本 —— Aurora Standard 与 I/O-Optimized、盈亏平衡与切换规则

### 2.1 两种集群存储配置

Aurora 按集群选择 **Aurora Standard** 或 **Aurora I/O-Optimized**。区别在于：是按 I/O 请求单独付费，还是实例和存储单价稍高但 I/O 免费。

| 项目 | Aurora Standard | Aurora I/O-Optimized |
|---|---|---|
| 存储（us-east-1） | $0.10 / GB-月 | $0.225 / GB-月 |
| I/O 请求 | $0.20 / 百万次 | 免费 |
| 预置实例 | 基础单价 | 约高 30%（db.r7g.xlarge $0.553 → $0.719/小时） |
| Aurora serverless | $0.12 / ACU-小时 | $0.16 / ACU-小时 |
| 适合负载 | I/O 占比小 | I/O 费用占 Aurora 总费用 **25% 以上**，最多省 40% |
| 切换规则 | 到 I/O-Optimized **每 30 天一次** | 回 Standard **随时** |
| 切换停机 | NVMe 实例（Optimized Reads 等）需重启；Serverless 与 non-NVMe 无停机 | 相同 |

文档给的判断很简单——**I/O 支出超过 Aurora 总支出 25% 时 I/O-Optimized 更划算**，低于则 Standard 更划算。配置作用于整个集群，且有 30 天限制，所以要先算账。上次切换后一个月内再切会返回 `StorageTypeNotAvailableFault`，下次可切换时间看 `IOOptimizedNextAllowedModificationTime`。

### 2.2 us-east-1 单价（2026 年 12 月）

| 规格 · 容量 | Aurora Standard | Aurora I/O-Optimized |
|---|---|---|
| db.t4g.medium | $0.073 / 小时 | $0.095 / 小时 |
| db.r7g.large | $0.276 / 小时 | $0.359 / 小时 |
| db.r7g.xlarge | $0.553 / 小时 | $0.719 / 小时 |
| db.r7g.2xlarge | $1.106 / 小时 | $1.437 / 小时 |
| Aurora serverless 1 ACU | $0.12 / 小时 | $0.16 / 小时 |

存储只按一份逻辑副本计费（文档：“跨 3 AZ 的 6 个副本，只付一份的钱”）。自动备份在最新卷大小（`VolumeBytesUsed`）以内免费，保留期（1~35 天）内的快照也免费；其余手动快照和超出保留期的备份按 GB-月计费。

### 2.3 盈亏平衡计算与 CLI 切换

假设 1 个 Writer、1 个 Reader（2 台 `db.r7g.xlarge`）和 1,000 GB 卷。切换到 I/O-Optimized 首先每月会多出这些费用：

- 实例差：2 ×（$0.719 − $0.553）= $0.332/小时 × 730 小时 ≈ **$242**
- 存储差：1,000 GB ×（$0.225 − $0.10）= **$125**
- 合计增加：约 **$367/月** → 除以 Standard 的 $0.20/百万次，盈亏平衡约 **18.4 亿次 I/O/月**。

也就是说，月请求超过 10 亿次时值得认真测算 I/O-Optimized；1 亿次量级则 Standard 便宜得多。实际决策应看 Cost Explorer 的 RDS 费用明细中“I/O 请求”那一行的占比，算好切换前后金额，再考虑 30 天限制一次决定。

```bash
# Aurora Standard -> I/O-Optimized（每 30 天一次）
aws rds modify-db-cluster \
  --db-cluster-identifier prod-orders \
  --storage-type aurora-iopt1 \
  --apply-immediately

# I/O-Optimized -> Aurora Standard（随时）
aws rds modify-db-cluster \
  --db-cluster-identifier prod-orders \
  --storage-type aurora \
  --apply-immediately
```

## 3. Aurora serverless —— 0 ACU auto-pause、0~384 ACU、阻碍暂停的条件

### 3.1 名称与容量范围

**Aurora Serverless v2 于 2026 年 4 月更名为“Aurora serverless”。** `ServerlessV2ScalingConfiguration` 等 API 名称保持不变，旧 Serverless v1 是已废弃的另一产品。容量单位是 **ACU（Aurora Capacity Unit）**，**1 ACU ≈ 2 GiB 内存**加上相应 CPU 和网络。扩缩以 **0.5 ACU 步长**进行，最新平台与引擎版本为 **0~384 ACU**，更早版本为 0~256 ACU（最早的自动扩缩版本是 0.5~128 ACU）。

| 容量范围（ACU） | Aurora PostgreSQL 最低版本 | Aurora MySQL 最低版本 |
|---|---|---|
| 0.5–128 | 13.6+ · 14.3+ · 15.2+ · 16.1+ | 3.02.0+ |
| 0.5–256 | 13.13+ · 14.10+ · 15.5+ · 16.1+ | 3.06.0+ |
| 0–256（含 0 ACU） | 13.15+ · 14.12+ · 15.7+ · 16.3+ · 17.4+ · 18.3+ | 3.08.0+ |
| 0–384（含 0 ACU） | 14.23+ · 15.18+ · 16.14+ · 17.10+ · 18.4+ | 3.14.0+ · 8.4.10+ |

范围由引擎版本和**平台版本**中较低的一方决定。平台版本为 1（0–128）、2（0–256）、3（0–256，比 2 快最多 30%）、4（0–384，比 3 快最多 30%）；平台版本 4 在包括首尔在内的 26 个区域可用。用 `ServerlessV2PlatformVersion` 查看集群所在平台版本。2026 年的 AWS 文档还介绍 serverless 的缩容“最快提升到原来的 15 倍”，容量越大，每次调整的幅度越大。

要注意，**集群内的 Writer 和每个 Reader 各有自己的 ACU**。总容量是 `实例数 × ACU`，计费是当时实际消耗的 ACU-小时之和。用 `ServerlessDatabaseCapacity` 和 `ACUUtilization` 查看各实例容量。

### 3.2 0 ACU auto-pause —— 何时暂停、需要多久

把最小容量设为 **0 ACU**，集群就启用 **auto-pause**。一段时间没有用户连接后实例自动暂停，下一次连接到来时自动恢复。暂停期间**实例费用为 0**（存储和备份仍计费），`ServerlessV2Usage` 为 0。实例状态仍是“available”，`CPUUtilization` 与 `ACUUtilization` 报告为 0。

- **空闲计时器**：`ServerlessV2ScalingConfiguration` 的 `SecondsUntilAutoPause`。**最小 300 秒（5 分钟），最大 86,400 秒（24 小时）**，不指定则为 **300 秒**。
- **恢复时间**：通常**约 15 秒**，所以官方建议把 `connectTimeout`、`sslResponseTimeout` 等客户端超时设到 15 秒以上。
- **暂停超过 24 小时**：Aurora 可能让实例进入更深睡眠，恢复需要 **30 秒或更久**（近似重启）。经常隔天以上空闲的环境要把连接超时设到 30 秒以上。
- **凭据错误的连接也会唤醒实例。** 恢复完成前如果涌入大量连接，部分可能失败，因此要加重试（例如 3 次）。
- **暂停期间**：Data API 请求、修改参数组、修改集群、回溯、引擎升级都会唤醒实例。创建或删除快照不会（克隆会唤醒源 Writer）。`pg_cron` 等引擎定时任务如果在暂停期间到点，会被**直接跳过**而不会排队。

```bash
# 新集群：0~32 ACU，空闲 10 分钟后暂停
aws rds create-db-cluster \
  --db-cluster-identifier dev-orders \
  --engine aurora-postgresql \
  --engine-version 18.7 \
  --serverless-v2-scaling-configuration MinCapacity=0,MaxCapacity=32,SecondsUntilAutoPause=600

# 已有集群：0~64 ACU，空闲 1 小时后暂停
aws rds modify-db-cluster \
  --db-cluster-identifier dev-orders \
  --serverless-v2-scaling-configuration MinCapacity=0,MaxCapacity=64,SecondsUntilAutoPause=3600
```

把最小容量改成 0.5 或以上就关闭 auto-pause，`SecondsUntilAutoPause` 属性也会消失。重新设为 0 时需要重新指定空闲时间。

### 3.3 无法 auto-pause 的条件

文档提醒：与不兼容的功能一起使用时**不会报错**，只是不会暂停。如果集群迟迟降不到 0 ACU，先看这些。

| 条件 | 原因 · 结果 |
|---|---|
| 最小容量 ≥ 0.5 ACU | auto-pause 已关闭 |
| 有用户连接打开 | 补丁和升级期间也不暂停。Aurora 内部健康检查连接不算活动 |
| 关联 **RDS Proxy** | 代理会与集群内每个实例保持连接，集群永远醒着 |
| **Global Database** | 主区域的 Writer（以及 tier 0、1 的 Reader）持续活动；辅助区域的实例根本不自动暂停 |
| 开启 PostgreSQL **逻辑复制** | 复制连接健康检查让 Writer 和 tier 0、1 的 Reader 保持唤醒；tier 2~15 的 Reader 可单独暂停 |
| Redshift **zero-ETL** 集成 | Writer 和 tier 0、1 的 Reader 保持唤醒 |
| 启用 **Babelfish** | T-SQL 端口上的连接和活动也会唤醒实例 |
| 维护与升级 | 期间唤醒，完成后至少 20 分钟内不会再次暂停 |

### 3.4 围绕 auto-pause 设计高可用

auto-pause 面向开发测试、内部工具和空闲时段长的 agent 类负载，SLO 要求宽松。要在生产使用，靠 Reader 的**故障转移优先级（failover priority）**：

- Writer 与**优先级 0、1** 的 Reader **一起暂停、一起恢复**。既要 Multi-AZ 快速切换、又要在空闲时双双降到 0 ACU，就用这个组合。
- **优先级 2~15** 的 Reader 可以独立暂停。保持 Writer 与 tier 0、1 常醒，只让不常用的 Reader 降到 0 ACU。
- 连接 Reader 端点时，Aurora 会唤醒被选中的已暂停 Reader，并且**先唤醒 Writer**（没有 Writer 就没有 Reader）。
- 暂停期间发生切换时，Aurora 可能唤醒实例并直接将其晋升为 Writer。
- 使用 IAM 认证或 Secrets Manager 轮换凭据时，要把 15~30 秒的恢复时间计入令牌和连接超时预算。

### 3.5 成本直觉

按 us-east-1 Standard 的 $0.12/ACU-小时、每月 730 小时计算，平均 **4 ACU** 为 $350.40，**2 ACU** 为 $175.20，**0.5 ACU** 为 $43.80。作为参考，同区域预置 `db.r7g.large`（2 vCPU、16 GiB）为 $0.276 × 730 ≈ $201/月，`db.r7g.xlarge`（4 vCPU、32 GiB）约 $404/月。流量起伏大、夜间完全空闲的负载靠 0 ACU 暂停省下很多；负载平稳时，预置实例或 I/O-Optimized 可能更便宜。

## 4. 高可用与主备切换 —— 优先级 tier、CNAME 与 DNS、RDS Proxy、Advanced JDBC Wrapper

### 4.1 主备切换如何发生、要多久

Writer 出问题时，Aurora 会**把 Reader 晋升为新 Writer**（有 Reader 时），或者**在同一可用区恢复一个新实例**（没有 Reader 时）。

- Reader 晋升：“服务通常**不到 60 秒**、经常**不到 30 秒**”恢复。中断期间读写以异常失败，应用必须重试。
- 单实例恢复：在同一可用区恢复主机，**通常不到 10 分钟**，比晋升慢得多。
- 集群端点是指向当前 Writer 的 **CNAME**，切换时随之改变。Reader 端点在晋升后短时间内可能指向新 Writer。
- 文档建议**至少在一个不同可用区放一个 Reader**。

**晋升顺序由故障转移优先级（promotion tier）0~15 决定**，数字越小优先级越高。同一优先级有多个 Reader 时，**规格最大**的晋升；规格也相同则任选其一。优先级随时可改，改优先级不会触发切换。一个容易忽略的细节：**切换尝试连续失败 5 次后，Aurora 不再考虑优先级 tier。** 常见做法是 tier 0 放大规格 Reader，tier 1 放另一个可用区的 Reader。

### 4.2 切换时间线

```mermaid
sequenceDiagram
  participant App as 应用
  participant EP as 集群端点
  participant W as Writer
  participant R as 晋升目标Reader
  App->>EP: 连接（解析CNAME）
  EP->>W: 连接
  W-->>App: 故障断开
  Note over W,R: RDS按优先级tier选择Reader
  R->>R: 晋升为新Writer
  Note over EP: CNAME切到新Writer
  App->>EP: 重试连接
  EP->>R: 连接新Writer
  R-->>App: 正常响应（通常30秒左右）
```

### 4.3 应用要准备的事 —— DNS、TCP、重试

切换时间的一半不在数据库，而在**客户端还攥着旧地址**。AWS 的“Fast failover with Aurora PostgreSQL”文档建议：

- **JVM DNS 缓存**：Java 会缓存 DNS 结果。把 `networkaddress.cache.ttl` 设为 **1 秒**、失败查询的 `networkaddress.cache.negative.ttl` 设为 **3 秒**，否则 CNAME 变了 JVM 还连旧 IP。
- **TCP keepalive**：用 `tcp_keepalives_idle=1`、`tcp_keepalives_interval=1`、`tcp_keepalives_count=5` 这类激进设置，几秒内发现死连接。JDBC URL 里打开 `tcpKeepAlive=true`。
- **短连接超时**：`loginTimeout=2`、`connectTimeout=2`、`cancelSignalTimeout=2`、`socketTimeout=60`，不让某一个主机拖住整个尝试。但 Serverless 集群要考虑 auto-pause 的恢复（约 15 秒），这些值要放长。
- **多主机 URL**：pgJDBC 支持主机列表和 `targetServerType=primary`，例如 `jdbc:postgresql://cluster:5432,cluster-ro:5432/db?targetServerType=primary&loginTimeout=2&connectTimeout=2&socketTimeout=60&tcpKeepAlive=true`，会同时尝试两个端点找到新 Writer。
- **重试与幂等**：切换时正在执行的事务会失败；对提交结果不确定的情况，用请求 ID 做幂等。
- **Cluster Cache Management（CCM）**：Aurora PostgreSQL 用 `apg_ccm_enabled=1` 让 **tier 0 Reader 的缓冲缓存与 Writer 同步**，减轻晋升后冷缓存带来的性能下降。把一台与 Writer **相同规格**的 Reader 放在 tier 0，且**不要给它业务负载**。Global Database 的辅助集群不支持。

```java
public final class AuroraDnsDefaults {
  static {
    // 缩短 JVM DNS 缓存，让切换后尽快找到新 Writer
    java.security.Security.setProperty("networkaddress.cache.ttl", "1");
    java.security.Security.setProperty("networkaddress.cache.negative.ttl", "3");
  }
  private AuroraDnsDefaults() {}
}
```

### 4.4 RDS Proxy 与 AWS Advanced JDBC Wrapper

在应用侧吸收切换有三种方式。

| 方式 | 缩短了什么 | 注意点 |
|---|---|---|
| 只用集群端点 | CNAME 自动切换 | 自己实现 DNS TTL、JVM 缓存、短超时和重试，通常 30~60 秒 |
| **RDS Proxy** | 绕过 DNS 缓存并**保留应用连接**，把切换时间**缩短最多 66%** | 因为它保持连接，Serverless **auto-pause 会失效**；有 pinning 和空闲超时陷阱，按 DB vCPU 计费 |
| **Advanced JDBC Wrapper** | 后台维护拓扑，`failover2` 插件重连新 Writer | 需加 wrapper JAR、改 JDBC URL；需要拓扑查询的 IAM 权限 |

**AWS Advanced JDBC Wrapper** 最新为 **4.8.0**（2026 年 12 月 8 日），底层用 pgJDBC 42.7.15。不指定 `wrapperPlugins` 时，**Failover Plugin v2（`failover2`）** 默认启用。v2 不是每条连接各自监控，而是由**独立线程的拓扑监控**确认新 Writer 后唤醒等待的连接，并在找到新 Writer 后的 30 秒内加快刷新。

| 参数 | 默认值 · 行为 |
|---|---|
| `wrapperPlugins` | `failover2`（未指定时的默认） |
| `failoverMode` | `strict-writer` —— 跟随 Writer 连新 Writer；只读端点下为 `reader-or-writer` |
| `failoverTimeoutMs` | `300000`（5 分钟）—— 切换后重连的最长时间 |
| `clusterTopologyRefreshRateMs` | `30000` —— 平时的拓扑刷新间隔 |
| `clusterTopologyHighRefreshRateMs` | `100` —— 发现新 Writer 后 30 秒内的快速刷新间隔 |
| `failoverReaderHostSelectorStrategy` | `random` —— 故障转移到 Reader 时的选择策略（2.4.0+） |
| `clusterInstanceHostPattern` | 用 CNAME 或自定义域名连接时必填，否则无法拼出实例主机名 |

RDS Proxy 的 pinning、空闲超时和 `SELECT 1` 陷阱见[AWS Lambda 实战设计：RDS Proxy 连接池](/zh/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)，分层超时设计见[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)。

### 4.5 Spring 与 HikariCP 配置示例

```java
@Configuration
class AuroraDataSourceConfig {

  @Bean
  DataSource dataSource() {
    HikariConfig config = new HikariConfig();
    config.setJdbcUrl(
        "jdbc:aws-wrapper:postgresql://prod-orders.cluster-xxxx.ap-northeast-2.rds.amazonaws.com:5432/orders"
            + "?wrapperPlugins=failover2"
            + "&failoverMode=strict-writer"
            + "&failoverTimeoutMs=300000"
            + "&clusterTopologyRefreshRateMs=30000"
            + "&connectTimeout=5&socketTimeout=60&tcpKeepAlive=true");
    config.setUsername("orders_app");
    config.setPassword(System.getenv("DB_PASSWORD"));  // 生产使用 Secrets Manager 或 IAM 认证
    config.setMaximumPoolSize(20);
    config.setConnectionTimeout(5_000);   // 用 5 秒替代默认 30 秒：快速丢弃死连接
    config.setValidationTimeout(2_000);
    config.setMaxLifetime(1_800_000);     // 30 分钟：定期重建池内连接
    config.setKeepaliveTime(300_000);     // 5 分钟：提前发现断开的连接
    return new HikariDataSource(config);
  }
}
```

HikariCP 的 `connectionTimeout` 是调用方借用连接的等待时间，设短一点可以让切换中的请求快速失败、进入重试循环。`maxLifetime` 保持较短（20~30 分钟），避免端点变化后残留旧连接，`keepaliveTime` 要小于它。但使用 **Serverless auto-pause** 的集群要把 `connectionTimeout` 设为大于恢复时间（15 秒，空闲一天以上为 30 秒），否则实例还在唤醒，调用方就放弃了。

## 5. Blue/Green 部署 —— 逻辑复制的暂存环境、switchover、PostgreSQL 限制

### 5.1 Blue/Green 做什么

**Aurora Blue/Green Deployments** 把生产环境（Blue）复制到独立的同步暂存环境（Green），可以在 Green 上预演大版本、小版本引擎升级或参数组变更。Aurora 通过**克隆生产卷**创建 Green，Green 卷只保存自身的增量变更；Aurora PostgreSQL 用**逻辑复制**保持同步。准备好后用 **switchover** 把 Green 晋升为生产，停机时间**通常不到 1 分钟**。Blue/Green 支持 Aurora MySQL、Aurora PostgreSQL 和 Aurora Global Database。

### 5.2 switchover 步骤与超时

switchover 不等于在 Green 上手动点 “Promote”——那会中断复制，部署进入 `Invalid configuration`。正式的 switchover 顺序如下：

1. **护栏检查** —— Green 的复制健康、延迟（相对超时的允许范围）、是否有写入、Kerberos；Blue 的外部复制、长事务写入和长 DDL、不支持的 PostgreSQL 变更（DDL、大对象）
2. 两个环境**停止新写入**
3. 两个环境**断开连接并拒绝新连接**
4. 等待 Green 复制追上
5. **交换名字** —— Green 的集群、实例、端点接管 Blue 的名字，Blue 加上 `-old1` 之类的后缀
6. 两个环境允许连接
7. 新生产环境允许写入

- **超时**：`--switchover-timeout` 为 **30~3,600 秒**，默认 **300 秒（5 分钟）**。超时或中途停止时**两个环境都不做任何改动，自动回滚**。
- 切换后 Blue 变为**只读**，直到删除 Blue/Green 部署。要回滚需要新建部署，不能把 Blue 晋升回来。
- **PITR 历史重置。** Green 保留自己的资源 ID，新生产集群的可恢复时间只能从 **Green 创建时刻**开始。要回到切换前，需按恢复窗口保留 `-old1` 的 Blue 集群（保留期间继续计费）。
- 使用 RDS Proxy 时，代理会感知切换并自动路由到 Green；switchover 期间 Blue 转为只读时，Aurora PostgreSQL 返回 `AdminShutdown: terminating connection due to administrator command`，应用需要重试。

```bash
# 创建 Blue/Green 部署（Green 用 18.7 和新参数组）
aws rds create-blue-green-deployment \
  --blue-green-deployment-name orders-pg18-upgrade \
  --source arn:aws:rds:ap-northeast-2:123456789012:cluster:prod-orders \
  --target-engine-version 18.7 \
  --target-db-cluster-parameter-group-name prod-orders-pg18

# switchover（超时 600 秒，默认 300 秒）
aws rds switchover-blue-green-deployment \
  --blue-green-deployment-identifier bgd-xxxx \
  --switchover-timeout 600
```

### 5.3 Aurora PostgreSQL 的限制

Blue/Green 的复制是 PostgreSQL 逻辑复制，**在 Blue 上改 schema 就会破坏同步**。文档称其为 `Replication degraded`，此时必须**删除部署和 Green 数据库后重建**。

| 限制 | 行为 · 应对 |
|---|---|
| DDL（`CREATE TABLE`、`CREATE SCHEMA` 等） | 不会复制到 Green → `Replication degraded`，阻止切换。部署期间禁止 DDL |
| DCL（`GRANT`、`REVOKE` 等） | 同样阻止 |
| 大对象 | 只复制开始时已有的对象；之后创建或修改会进入 `Replication degraded` |
| 序列 `NEXTVAL` | 不同步；切换时会把 Green 的序列对齐 Blue，几十万个可能超时 → 调大超时 |
| 物化视图 | Green 上不自动刷新；切换后手动 `REFRESH`。旧版本（低于 13.20、14.17、15.12、16.8、17.4）会把 Blue 的刷新视为 DDL 并阻止 |
| 无主键的表 | 无法复制 `UPDATE` 和 `DELETE`。加主键或 `REPLICA IDENTITY FULL`（性能下降） |
| 应用线程 | Green 的逻辑应用是**单线程**；写入量大的负载可能延迟或失败 |
| Unlogged 表 | 只有 `rds.logically_replicate_unlogged_tables=1` 时才复制；创建后不要改这个参数 |
| 扩展 | `pg_partman`、`pglogical`、`pgactive` 在 Blue 禁用；`pg_cron` 在 Green 禁用；`apg_plan_mgmt` 基线捕获在 Green 设为 `off` |
| 分区 | 现有分区会复制，但**不支持新建分区** |
| 自管逻辑复制 | Blue 不能是外部逻辑复制的发布端或订阅端 |
| 通用 | 不能停止/启动；不支持用 Secrets Manager 管理主密码；Auto Scaling 策略不会复制 |

### 5.4 不同变更用什么工具

```mermaid
flowchart TB
  A["生产变更"] --> B{"变更什么？"}
  B -->|"大版本 · 参数组"| C["Blue/Green部署"]
  B -->|"Schema DDL"| D["Expand-Contract<br/>在线迁移"]
  C --> E{"部署期间有DDL ·<br/>大对象修改吗？"}
  E -->|"没有"| F["同步Green · 验证<br/>低峰期switchover"]
  E -->|"有"| G["移除阻碍后重建<br/>或改用其他方案"]
  F --> H["切换通常不到1分钟<br/>失败自动回滚"]
```

大版本升级这类**难以回滚的变更**用 Blue/Green；加列、换索引这类**可以在线分步完成**的变更用 Expand-Contract。后者见[无停机 Schema 迁移实战](/zh/posts/zero-downtime-schema-migration/)，升级前的备份与 PITR 规划见[PostgreSQL 备份、PITR 与灾备](/zh/posts/postgresql-backup-pitr-dr-design/)。Aurora PostgreSQL 也提供原地大版本升级，但升级期间会阻塞写入，也不像 Blue/Green 那样能提前预演。

## 6. 写扩展 —— Global Database、Limitless、DSQL，故障排查与 12 项清单

### 6.1 三种选择

Aurora 基础集群由**一个 Writer** 承担写入。需要更多写入或跨区域时，有三种选择。

| 选择 | 解决什么 · 限制 |
|---|---|
| **Aurora Global Database** | 跨区域复制、灾备和本地读。最多 **10 个辅助区域**，每个辅助最多 16 个 Reader。写入只在主区域（或用 write forwarding） |
| **Aurora PostgreSQL Limitless Database** | 在单区域内用**分片**突破写入与存储上限。DB 分片组（router 和 shard），16~6144 ACU。仅 PostgreSQL 16.4、16.6 |
| **Aurora DSQL** | 无服务器、分布式、Active-Active SQL。独立产品（PostgreSQL 16 兼容线协议）。OCC、每事务 3,000 行、不支持扩展（extension） |

### 6.2 Global Database —— 跨区域复制与 write forwarding

- **结构**：一个主区域 DB 集群加**最多 10 个辅助区域**集群。复制发生在**存储层**而不是数据库引擎，延迟通常**不到 1 秒**，对主集群性能影响很小。
- **读扩展**：每个辅助集群最多放 **16 个** Reader（比单集群的 15 个多一个）。辅助区域用 Aurora serverless Reader 会更灵活。
- **Global writer 端点**：始终指向主集群 Writer，switchover 或 failover 后自动切到新的主区域。
- **switchover（计划切换）**：旧称“managed planned failover”，先等待两边同步，所以 **RPO 为 0**。Aurora PostgreSQL 16.8、15.12、14.17、13.20 及以上读写恢复通常**不到 30 秒**。需要相同的大版本和小版本（补丁级别按兼容表）。
- **failover（计划外故障）**：RPO 以**秒**计，实际数据损失等于复制延迟。Aurora PostgreSQL 可用 `rds.global_db_rpo` 参数设置并跟踪 RPO 上限，但收紧该值会影响主 Writer 的事务处理。主从小版本不同也能做受管切换，切换后其余集群会对齐到新主版本。
- **write forwarding**：把辅助集群收到的写语句转发到主区域。**默认关闭**，按辅助集群开启（无停机）。Aurora PostgreSQL 16 及以上所有小版本、15.4+、14.9+ 支持。写操作走辅助集群的 **Reader 端点**；需要读己之写的场景还有 local write forwarding。用 `GlobalWriteForwardingStatus` 是否为 `enabled` 确认。
- **监控**：`aurora_global_db_instance_status()` 的 `visibility_lag_in_msec` 和 CloudWatch 的 `AuroraGlobalDBReplicationLag` 观察跨区域延迟。

```bash
# 在辅助集群（例如东京）开启 write forwarding
aws rds modify-db-cluster \
  --db-cluster-identifier orders-tokyo \
  --enable-global-write-forwarding
```

### 6.3 Limitless Database —— DB 分片组与分片

**Aurora PostgreSQL Limitless Database** 是 2024 年 10 月 31 日 GA 的水平扩展（分片）能力。它不用普通集群的 Writer 和 Reader，而是在 **DB 分片组（DB shard group）** 容器里放 **router** 和 **shard**。

- **shard** 保存一部分数据的 Aurora PostgreSQL 实例；**router** 接收客户端连接、解析 SQL、把命令分发到 shard、汇总结果并管理**分布式事务**。客户端只连集群端点（默认数据库为 `postgres_limitless`）。
- **容量**：最小 **16 ACU**，最大 **16~6144 ACU**（更高需联系 AWS）。最大容量决定初始 router 与 shard 数量——16~400 ACU 为 2 router + 2 shard，2301~6144 ACU 为 8 router + 16 shard（共 24 节点）。创建后修改最大容量不改变节点数；**拆分 shard 和添加 router** 通过 SQL 函数完成（不支持合并）。
- **限制**：每集群 1 个 DB 分片组，每区域最多 5 个。**仅支持 Aurora I/O-Optimized**。必须启用 Enhanced Monitoring、Performance Insights（保留至少 31 天）和 CloudWatch Logs 导出。不支持 RDS Proxy、Global Database、Blue/Green、Secrets Manager、AWS Backup、Data API 等。
- **表类型**：默认的 **standard**（存在一个 shard，不分片）、**sharded**（按 shard key 哈希分布，主键和唯一键必须包含 shard key）、**reference**（每个 shard 一份完整副本，适合国家、代码等小型基准数据），以及用相同 shard key 显式绑定的 **collocated** 表。shard key **不能 UPDATE**，要改只能删除重建。隔离级别不支持 serializable，只有 repeatable read、read committed、read uncommitted。

```sql
-- 查看分片组构成（router 与 shard）
SELECT * FROM rds_aurora.limitless_subclusters;

-- 按 tenant_id 哈希分片的订单表（主键包含 shard key）
BEGIN;
SET LOCAL rds_aurora.limitless_create_table_mode = 'sharded';
SET LOCAL rds_aurora.limitless_create_table_shard_key = '{"tenant_id"}';
CREATE TABLE orders (
  tenant_id bigint      NOT NULL,
  order_id  bigint      NOT NULL,
  total     numeric(12,2) NOT NULL,
  PRIMARY KEY (tenant_id, order_id)
);
COMMIT;

-- 与 orders 使用同一个 shard key 做 collocation，让连接在单 shard 内完成
BEGIN;
SET LOCAL rds_aurora.limitless_create_table_mode = 'sharded';
SET LOCAL rds_aurora.limitless_create_table_shard_key = '{"tenant_id"}';
SET LOCAL rds_aurora.limitless_create_table_collocate_with = 'orders';
CREATE TABLE order_items (
  tenant_id bigint NOT NULL,
  order_id  bigint NOT NULL,
  sku       text   NOT NULL,
  qty       int    NOT NULL,
  PRIMARY KEY (tenant_id, order_id, sku)
);
COMMIT;

-- 复制到每个 shard 的 reference 表
BEGIN;
SET LOCAL rds_aurora.limitless_create_table_mode = 'reference';
CREATE TABLE countries (code char(2) PRIMARY KEY, name text NOT NULL);
COMMIT;
```

```bash
# 创建 DB 分片组（最大 1,000 ACU → 4 router、6 shard）
aws rds create-db-shard-group \
  --db-shard-group-identifier prod-orders-shard \
  --db-cluster-identifier prod-orders-limitless \
  --max-acu 1000 \
  --min-acu 16
```

选 shard key 和设计索引是一个道理——连接和事务不带 shard key，router 就要在 shard 之间来回搬数据，查询会变慢。B-Tree 列顺序和覆盖索引的原则整理在[PostgreSQL 索引实战设计](/zh/posts/postgresql-index-design/)。

### 6.4 Aurora DSQL —— 无服务器 Active-Active SQL

**Aurora DSQL** 是与 Aurora 集群分开的**无服务器分布式 SQL 服务**，使用 PostgreSQL 16 兼容线协议（v3.0+），psql、pgJDBC、Hibernate 等现有客户端都能连。2025 年 5 月 27 日 GA，**首尔区域自 2025 年 7 月 3 日**可用。截至 2026 年 12 月快速变化的部分整理如下。

| 项目 | 2026 年 12 月现状 |
|---|---|
| 可用性 SLA | 单区域 **99.99%**，多区域 **99.999%** |
| 存储 | 每集群最高 **256 TiB**（2025 年 11 月 19 日由 128 TiB 翻倍） |
| 并发 | **乐观并发控制（OCC）**，隔离级别固定为 **Repeatable Read**。冲突时返回序列化错误而不是等锁 → **需要重试** |
| 事务上限 | 每事务最多修改 **3,000 行**（`INSERT`、`UPDATE`、`DELETE`），DDL 仅一条，DDL 与 DML 必须分属不同事务 |
| 连接 · schema | 连接 **1 小时**后超时。只有一个默认库 `postgres`，UTF-8、**C 排序规则**、UTC。每库最多 1,000 个 schema（2026 年 12 月 16 日，之前为 10） |
| SQL 能力 | PL/pgSQL（2026 年 11 月 19 日）、**触发器**（12 月 17 日）、SAVEPOINT（12 月 16 日）、部分索引（9 月）、支持外键。**不支持扩展（extension）**，不支持临时表和 `SERIAL`（用 `IDENTITY` 或序列） |
| 运维能力 | PITR 最长 **35 天**（2026 年 12 月 10 日，默认关闭）、CDC→Kinesis GA（2026 年 7 月）、审计日志（11 月 18 日）、3 区域对等集群（12 月 17 日，无 witness） |
| 性能 | 2026 年 11 月 19 日存储层升级带来**写入吞吐最高 +50%**，主键单调递增（时间戳、UUIDv7、ULID）的表收益更大 |
| 计费 | us-east-1 **$8/百万 DPU**，存储 $0.33/GB-月（首尔 $10/百万 DPU）。每月 10 万 DPU + 1 GB 免费。空闲时缩到 0 |

DSQL 的计费单位 **DPU** 是 `ComputeDPU + ReadDPU + WriteDPU`（另加多区域写 `MultiRegionWriteDPU`、CDC `StreamDPU`、审计 `AuditDPU`）之和。写按 `max(字节, 1,024) × 0.00004883`，读按 `max(字节, 2,048) × 0.00000183105` 计算，回滚失败的事务也计费。主键用随机 UUID 能减少热点分区，OCC 冲突和成本一起下降；2026 年 11 月的改进之后，时间顺序主键的写入吞吐也大幅提升。

```sql
CREATE TABLE orders (
  id          uuid PRIMARY KEY,
  customer_id uuid          NOT NULL,
  total       numeric(12,2) NOT NULL,
  created_at  timestamptz   NOT NULL DEFAULT now()
);

-- DSQL 用非阻塞的异步索引创建，而不是普通 CREATE INDEX
CREATE INDEX ASYNC orders_customer_idx ON orders (customer_id);
```

### 6.5 写扩展决策

```mermaid
flowchart TB
  A["写入吞吐 · 区域需求"] --> B{"单区域Writer<br/>已到极限？"}
  B -->|"否"| C{"需要多区域读 ·<br/>灾备？"}
  B -->|"是"| D{"能接受PostgreSQL<br/>生态限制？"}
  C -->|"是"| G["Aurora Global Database<br/>最多10个辅助区域"]
  C -->|"否"| H["Aurora PostgreSQL<br/>1 Writer + 15 Reader"]
  D -->|"否"| L["Limitless Database<br/>分片组 · 哈希分片"]
  D -->|"是"| S["Aurora DSQL<br/>OCC · 3,000行"]
```

总结一下：**跨区域读和灾备**选 Global Database（有 write forwarding，但写仍要经过主区域，会增加延迟）。要突破**单区域写入上限**且保留 PostgreSQL 16 的同一生态，选 Limitless。**新服务、schema 简单**（不用扩展、临时表、`SERIAL` 也能设计），又需要多区域 Active-Active 和零维护窗口，则 DSQL 是候选。

### 6.6 按症状排查

| 症状 | 常见原因 · 处理 |
|---|---|
| 首次连接卡 15~30 秒后成功 | Serverless auto-pause 正在恢复。`connectTimeout`、`sslResponseTimeout` 设到 15 秒以上（空闲一天以上为 30 秒），并加重试 3 次 |
| Serverless 降不到 0 ACU | RDS Proxy、Global Database、逻辑复制、zero-ETL、Babelfish 或最小容量 > 0。检查 0 ACU 设置和计时器 |
| 切换后应用仍连旧 Writer | JVM DNS 缓存（`networkaddress.cache.ttl`）或 TTL 太长。设为 1 秒，启用 Wrapper 或 Proxy |
| 切换超过 1 分钟、接近 10 分钟 | 没有 Reader，正在做单实例恢复（通常不到 10 分钟），或连续 5 次失败后忽略 tier。检查跨 AZ 的 Reader |
| 切换后性能骤降 | 晋升的 Reader 缓冲缓存为空。考虑 Cluster Cache Management（`apg_ccm_enabled=1`） |
| Blue/Green 进入 `Replication degraded` | 部署期间做了 DDL、DCL 或大对象修改。删除部署和 Green 后重建 |
| switchover 超时 | 序列有几十万个或复制延迟大。调大 `--switchover-timeout` 后重试 |
| I/O 费用飙升 | 看 I/O 占比是否超过 25%，考虑 I/O-Optimized（每 30 天一次限制） |
| 卷快满了 | 卷 256 TiB、表 32 TiB 上限。看 `AuroraVolumeBytesLeftTotal`、`VolumeBytesUsed`，清理大对象 |
| Limitless 查询慢 | 连接或聚合没有 shard key。改成 collocation 或带 shard key 的连接；shard key 不能 UPDATE |
| DSQL 报序列化错误 | OCC 冲突。重试事务、用随机主键分散热点、缩短事务 |
| DSQL 报事务上限错误 | 3,000 行、1 条 DDL 的限制。分批提交，用 `CREATE INDEX ASYNC` 和 `DELETE` |

### 6.7 12 项实战清单

1. 把 Writer 和 Reader 分散到 **3 个可用区**，且在另一个可用区至少有一个 Reader。
2. 按角色设定故障转移优先级（tier 0~15），知道同级时**规格最大**的晋升、连续失败 5 次后忽略 tier。
3. 应用只用集群端点和 Reader 端点，没有硬编码实例端点。
4. 准备好了切换重连：JVM `networkaddress.cache.ttl=1`、`negative.ttl=3`、TCP keepalive、5 秒以内的 connectTimeout。
5. 用 RDS Proxy 或 Advanced JDBC Wrapper（`failover2`）吸收切换，并为失败事务准备**重试与幂等**。
6. 根据 I/O 支出占比决定 Standard 或 I/O-Optimized，并确认**每 30 天一次**的切换限制和 NVMe 实例是否重启。
7. 用 Serverless 时，确认引擎版本与平台版本能提供所需的 ACU 范围（0~256 或 0~384）。
8. 启用 auto-pause 前，检查没有 RDS Proxy、Global Database、逻辑复制、zero-ETL、Babelfish 等**阻碍暂停的功能**。
9. 在 auto-pause 环境把连接超时设得比恢复时间长（15 秒以上，空闲一天以上为 30 秒），加入重试，并接受 `pg_cron` 任务可能被跳过。
10. Serverless 最小 ACU 以工作集能留在缓冲池为准（0 ACU 只用于 SLO 宽松的环境），监控 `ServerlessDatabaseCapacity` 和 `ACUUtilization`。
11. Blue/Green 前确认 DDL、DCL、大对象、序列和 `pg_partman`/`pg_cron` 的限制；由于 **PITR 历史从 Green 创建时刻重新开始**，按恢复窗口保留 Blue。
12. 按多区域与写入需求，在 Global Database（最多 10 个辅助、switchover RPO 0）、Limitless（16~6144 ACU、shard key 包含在主键中）、DSQL（OCC、3,000 行、不支持扩展）之间连同限制一起选型。

### 6.8 结语

Aurora PostgreSQL 的运维问题，大多归到三个数字——**仲裁（4/6 与 3/6）**、**切换时间（通常 30 秒、不到 60 秒）**，以及 **ACU（0~384，0 ACU 时约 15 秒恢复）**。知道了存储是分离的，“加 Reader 为什么不用复制数据就能挂上”和“单实例故障为什么要 10 分钟”就能从同一幅图里解释清楚，I/O-Optimized、auto-pause、Blue/Green、Limitless、DSQL 的条件也都能读成“去掉哪项限制、用什么来付”。今天可以先看三个指标：`aurora_replica_status()` 的 `replica_lag_in_msec`、`ACUUtilization`，以及 Cost Explorer 里 I/O 请求的占比。
