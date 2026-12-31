---
layout: post
title: "AWS ECS Fargate实战：任务配置、原生Blue/Green、ALB连接排空与Managed Instances"
summary: "以2026年12月AWS官方文档整理ECS Fargate实战设计：Managed Instances与Express Mode、任务配置与计费、原生Blue/Green与Canary、ALB连接排空与SIGTERM、自动扩缩容。"
image: /img/og/aws-ecs-fargate-architecture-deployment-scaling-design-zh.png
image_alt: "AWS ECS Fargate实战：任务配置、原生Blue/Green、ALB连接排空与Managed Instances"
category: 开发
lang: zh
ref: aws-ecs-fargate-architecture-deployment-scaling-design
permalink: /zh/posts/aws-ecs-fargate-architecture-deployment-scaling-design/
---

<dl class="facts">
  <div><dt>任务CPU</dt><dd class="long">0.25–32<small>vCPU</small></dd></div>
  <div><dt>默认临时存储</dt><dd class="long">20<small>GiB</small></dd></div>
  <div><dt>stopTimeout上限</dt><dd class="long">120<small>秒</small></dd></div>
  <div><dt>Spot最大折扣</dt><dd class="long">70<small>%</small></dd></div>
</dl>

ECS Fargate是“不管理服务器也能运行容器”的执行环境。不需要选择实例，只要在任务上写明vCPU和内存，AWS就会启动，按秒计费用多少付多少。上手很简单，但进入生产后，绝大多数问题都出在**设置的边界**上：任务该配多大、部署时的502怎么消除、Fargate Spot给出两分钟终止警告时应用该做什么——每一项都是在和散落在文档各处的默认值与超时时间较劲。

从2025年底到2026年，ECS周围的条件变了不少。**2025年9月30日**推出了把EC2实例能力与Fargate运维便利结合起来的**Amazon ECS Managed Instances**；**2025年11月21日**推出了只需镜像和几个角色就能生成ALB和HTTPS URL的**Amazon ECS Express Mode**。部署方面，2025年7月17日加入了**无需CodeDeploy的原生Blue/Green**，10月30日加入**Canary和Linear**，2025年5月5日加入**一键回滚（`StopServiceDeployment`）**，2026年7月1日又加入了**阈值可配置的Deployment Circuit Breaker**。

本文以2026年12月的AWS官方文档（`docs.aws.amazon.com/AmazonECS/latest/developerguide/`、API参考、Fargate与ECS定价页）为准，按实际工作顺序梳理：计算选项选择、任务配置与计费、零停机部署、ALB连接排空与SIGTERM、自动扩缩容、可观测性与排障。除特别说明外，美元价格均以美国东部（弗吉尼亚北部，us-east-1）为准。

1. 计算选项选择 — Fargate、ECS Managed Instances、EC2，以及Express Mode
2. Fargate任务配置、存储与计费 — CPU与内存组合、20 GiB、Graviton、Savings Plans与Spot
3. 零停机部署 — 原生Blue/Green、Canary、Linear、生命周期钩子、Circuit Breaker
4. ALB Connection Draining与Graceful Shutdown — 消除502的停止顺序
5. 自动扩缩容与Capacity Provider Strategy — base与weight、Target Tracking
6. 可观测性与调试、按症状排障、12项检查清单

## 1. 计算选项选择 — Fargate、ECS Managed Instances、EC2，以及Express Mode

### 1.1 三种计算选项与2025—2026年的变化

ECS的计算就是“容器实际运行在哪里”。一共有三种选择。**Fargate**是AWS托管的无服务器计算，只需指定任务级vCPU和内存。**ECS Managed Instances**于2025年9月30日发布，把EC2实例放在客户账户里，而配置、打补丁、扩缩容由AWS负责。**自管EC2**是传统方式：自己选实例类型和数量，运维Auto Scaling组和capacity provider。

| 项目 | Fargate | ECS Managed Instances | EC2（自管） |
|---|---|---|---|
| 抽象单位 | 任务（vCPU与GiB） | 任务需求 → EC2实例 | EC2实例 |
| 计费 | vCPU、内存、额外存储，按秒（最低1分钟） | EC2价格＋按实例类型的管理费 | EC2价格 |
| 实例选择 | 无 | AWS自动选成本最优的类型，可指定类型或属性 | 自己选择 |
| 补丁 | AWS | AWS，默认14天周期（因连接排空实际寿命可能更长），可用EC2事件窗口指定维护时间 | 自己维护AMI与补丁流水线 |
| GPU与网络优化 | 不支持 | 支持 | 支持 |
| Spot | Fargate Spot（最高70%折扣） | EC2 Spot（最高90%折扣，`capacityOptionType`）＋管理费 | EC2 Spot |
| 承诺折扣 | Compute Savings Plans（vCPU与内存） | EC2部分自动应用RI与Savings Plans，管理费另计 | RI与Savings Plans |
| 适用场景 | 简单Web服务、流量波动、小团队 | GPU、特殊实例、持续高负载，既享受EC2折扣又减轻运维负担 | 精细控制，自己动手做成本优化 |

Managed Instances是“托管，但EC2在你自己的账户里”。实例在自己的账户中可见，可以继续使用EC2的购买选项（On-Demand、RI、Compute Savings Plans、Spot、Capacity Reservations）。代价是**按实例收取管理费**。ECS定价页的俄勒冈（us-west-2）示例中，`c6a.2xlarge` $0.306/h 对应管理费 $0.037/h，`c6a.4xlarge` $0.612/h 对应 $0.073/h，约为**按需EC2价格的12%左右**。管理费与EC2购买选项无关，所以即使RI或Savings Plans降低了EC2费用，管理费也不会减少。

Managed Instances发布时不支持Spot，**2025年12月18日**加入了EC2 Spot（最高90%折扣）。创建capacity provider时把`capacityOptionType`设为`ON_DEMAND`（默认）或`SPOT`。Spot同样收取管理费，而且已有capacity provider的购买模式无法修改，需要新建。补丁默认从**14天周期**开始（由于实例连接排空，实例实际寿命更长），可以用EC2事件窗口安排维护时间。2026年11月加入了**cross-instance与Spot consolidation**，把多个利用率不高的实例上的任务整合到更少的实例上，即使在实例类型较少时也能进一步降本。

### 1.2 ECS Express Mode — 三个输入直达HTTPS服务

**Amazon ECS Express Mode**是2025年11月21日发布的ECS功能（不是独立产品），一次性创建Fargate Web服务所需的周边基础设施。输入有三项：

- 容器镜像
- 任务执行角色（execution role：拉取ECR、写CloudWatch Logs、读Secrets Manager）
- 基础设施角色（infrastructure role：允许ECS创建ALB、目标组、安全组和自动扩缩容）

调用一次`create-express-gateway-service`，就会创建`default`集群（若不存在）、任务定义、Fargate服务、带HTTPS（443）监听器的ALB、最小权限安全组、Application Auto Scaling目标追踪策略，以及`https://<服务>.ecs.<region>.on.aws`形式的AWS提供URL。Express Mode本身不额外收费，只对创建出的资源（Fargate、ALB、CloudWatch、数据传输）计费。

| Express Mode默认值 | 值 | 说明 |
|---|---|---|
| 任务大小 | 文档页为1 vCPU、2 GiB；API参考为256 CPU、512 MiB | 两处文档不一致，最好显式传`--cpu`和`--memory` |
| 架构与OS | `X86_64`、Linux、`FARGATE` | 可选`ARM64` |
| 自动扩缩容 | 目标CPU 60%，最少1个、最多20个任务 | 指标：`AVERAGE_CPU`、`AVERAGE_MEMORY`、`REQUEST_COUNT_PER_TARGET` |
| 健康检查路径 | `/ping` | 用`--health-check-path`修改 |
| ALB共享 | 最多25个服务 | 通过基于主机头的监听器规则分摊ALB费用 |
| 更新部署 | Canary 5% → 3分钟烘焙 → 100% | 若ALB 4xx+5xx比例在3分钟内2个数据点超过1%则自动回滚 |

Express Mode服务就是普通的ECS服务。可以在控制台打开任务定义添加sidecar、调整资源上限，或用`update-service`修改canary设置。不过，如果要自己打磨流量分配、安全组和自动扩缩容，从一开始就用标准ECS服务更容易追踪。Express Mode适合原型、内部工具，以及“马上要ALB和HTTPS”的服务。

```bash
aws ecs create-express-gateway-service \
  --service-name orders-web \
  --execution-role-arn arn:aws:iam::111122223333:role/ecsTaskExecutionRole \
  --infrastructure-role-arn arn:aws:iam::111122223333:role/ecsInfrastructureRole \
  --primary-container '{"image":"111122223333.dkr.ecr.ap-northeast-2.amazonaws.com/orders-web:1.0.0","containerPort":8080}' \
  --cpu 1024 --memory 2048 --cpu-architecture ARM64 \
  --health-check-path /actuator/health/readiness \
  --scaling-target '{"minTaskCount":2,"maxTaskCount":10,"autoScalingMetric":"AVERAGE_CPU","autoScalingTargetValue":60}'
```

如果使用自己的任务定义，容器名必须是`Main`且只有一个TCP端口映射；传入`taskDefinitionArn`时，不能再同时指定`primaryContainer`、`cpu`、`memory`等。

### 1.3 怎么选计算选项

```mermaid
flowchart TB
  A["ECS工作负载"] --> B{"需要GPU、特殊实例<br/>或固定性能？"}
  B -->|"是"| C["ECS Managed Instances<br/>EC2价格＋管理费"]
  B -->|"否"| D{"持续高负载且已有<br/>RI或Savings Plans？"}
  D -->|"是"| E["Managed Instances或EC2<br/>比较折扣与运维负担"]
  D -->|"否"| F{"需要尽快有ALB、HTTPS<br/>和自动扩缩容？"}
  F -->|"是"| G["Express Mode<br/>Fargate · 无额外费用"]
  F -->|"否"| H["标准Fargate服务<br/>自行设计任务大小与部署策略"]
```

判断很简单。流量间歇或难以预测、团队小、没有运维人力，就选Fargate。24小时几乎稳定运行、已有RI或Savings Plans折扣，或者需要GPU、网络优化实例，Managed Instances就是Fargate之后的选择。需要实例级调优（内核参数、主机卷、daemon），则自己管理EC2。网络路径（VPC、NAT、PrivateLink）方面，Fargate和Managed Instances都使用相同的`awsvpc`模型，[VPC、NAT与PrivateLink设计](/zh/posts/aws-vpc-nat-gateway-privatelink-networking-design/)可以直接套用。拆分任务角色与执行角色的IAM设计见[IAM最小权限设计](/zh/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)。

## 2. Fargate任务配置、存储与计费 — CPU与内存组合、20 GiB、Graviton、Savings Plans与Spot

### 2.1 任务CPU与内存组合及平台版本

Fargate用任务定义中的**任务级**`cpu`和`memory`确定大小。容器级`cpu`是在容器之间分配任务CPU的值，支持的组合是固定的。

| CPU | 内存 | OS |
|---|---|---|
| 256（0.25 vCPU） | 512 MiB、1 GB、2 GB | Linux |
| 512（0.5 vCPU） | 1–4 GB，1 GB递增 | Linux |
| 1024（1 vCPU） | 2–8 GB，1 GB递增 | Linux、Windows |
| 2048（2 vCPU） | 4–16 GB，1 GB递增 | Linux、Windows |
| 4096（4 vCPU） | 8–30 GB，1 GB递增 | Linux、Windows |
| 8192（8 vCPU） | 16–60 GB，4 GB递增 | Linux，平台1.4.0+ |
| 16384（16 vCPU） | 32–120 GB，8 GB递增 | Linux，平台1.4.0+ |
| 32768（32 vCPU） | 60 GB、120 GB、244 GB | Linux，平台1.4.0+ |

Linux平台的`LATEST`是**1.4.0**，1.3.0已于2026年6月15日弃用。8 vCPU及以上、超过20 GiB的临时存储、SOCI镜像懒加载都需要1.4.0及以上。Windows容器最少1 vCPU，最多4 vCPU（30 GB）。Fargate不支持的参数也很明确——`privileged`、`gpu`、`ipcMode`、`links`、`extraHosts`、`dnsServers`、`dnsSearchDomains`、`dockerSecurityOptions`、`maxSwap`、`swappiness`、`placementConstraints`、`disableNetworking`都不能用，网络模式始终是`awsvpc`。`volumes`只支持bind mount，不能用`dockerVolumeConfiguration`。

打开文件数上限默认为**65535**（soft与hard），可以通过`ulimits`的`nofile`提高到**1048576**。HTTP服务器并发连接多时，先查这里。容器镜像要像[Spring Boot Docker镜像优化](/zh/posts/spring-boot-docker-image-optimization/)那样精简层数和体积；在1.4.0上把SOCI索引上传到同一个ECR仓库，Fargate就能不等整个镜像下载完先启动容器（仅限ECR私有仓库、gzip或未压缩镜像，不支持zstd，推荐SOCI Index Manifest v2）。

### 2.2 20 GiB临时存储及其上限

平台1.4.0及以上的Linux Fargate任务默认获得**20 GiB**临时（bind mount）存储。可以通过任务定义的`ephemeralStorage.sizeInGiB`提高到**21–200 GiB**，只对超过20 GiB的部分按GB-小时计费。

- **容器镜像也算在内。** 下载的压缩镜像和解压后的镜像都占用这块空间，所以实际可用容量是配额减去镜像大小。
- 2020年5月28日之后启动的任务（1.4.0+）使用**AES-256**加密，可用AWS自有密钥或客户管理的KMS密钥。
- 2022年11月18日之后的任务，用量会通过Task Metadata Endpoint v4和Container Insights以`ephemeralStorage`指标上报。
- Fargate预留的空间不计费、也不出现在指标中，但在`df`里能看到。
- 需要持久存储时，挂载同一ECS任务的**EBS卷**（块存储）或**EFS**（共享文件系统）。临时存储会在任务停止时消失。

Windows容器不支持扩展临时存储。

### 2.3 Fargate计费结构 — 按秒计费与Graviton省20%

Fargate按**请求的vCPU、内存、OS、架构、额外存储**五个维度计费。计费从**容器镜像开始下载到任务终止**按秒向上取整，Linux最低1分钟，Windows最低5分钟。也就是应用启动前的镜像pull时间也要付费，短批处理任务也按1分钟收。

| 项目（us-east-1，2026年12月） | Linux/X86 | Linux/ARM（Graviton） | 说明 |
|---|---|---|---|
| vCPU | $0.04048 / vCPU-小时 | $0.03238 / vCPU-小时 | ARM便宜约20% |
| 内存 | $0.004445 / GB-小时 | $0.00356 / GB-小时 | ARM便宜约20% |
| Windows CPU | $0.0915 / vCPU-小时 | — | Windows仅X86 |
| Windows OS许可 | $0.046 / vCPU-小时 | — | 与CPU分开计 |
| Windows内存 | $0.01 / GB-小时 | — | — |
| 额外临时存储 | $0.00011088 / GB-小时 | 相同 | 仅超过20 GiB部分 |

一个1 vCPU、2 GB的服务整月（730小时）运行，Linux/X86约为`(0.04048 + 2×0.004445) × 730 ≈ $36.04`，ARM约为`(0.03238 + 2×0.00356) × 730 ≈ $28.84`。升到4 vCPU、8 GB后，X86约$144.15，ARM约$115.36。切换到ARM只需在任务定义里改`cpuArchitecture: ARM64`和arm64镜像；带本地库或JNI的Java镜像需要按arm64重新构建依赖。

另外，给任务分配**公网IPv4地址**会增加按小时计费，CloudWatch Logs、数据传输、ALB等费用也另算。私有子网＋NAT，或ECR、S3的Interface/Gateway端点组合，往往比公网IP更便宜。

### 2.4 Savings Plans与Fargate Spot

降低Fargate成本有两种手段，可以叠加。

| 手段 | 折扣 | 适用范围 | 注意点 |
|---|---|---|---|
| Compute Savings Plans（1年） | 约17–26% | EC2、Lambda、Fargate的vCPU与内存，不限区域和实例族 | 每小时美元承诺，用不完就是损失 |
| Compute Savings Plans（3年） | 最高约52% | 同上 | ECS定价页写52%，Fargate定价页写“最高50%” |
| Fargate Spot | 最高70% | Linux/X86与ARM，**仅限Amazon ECS** | 提前2分钟终止警告，容量不足时任务等待、重试。Spot用量不适用Savings Plans |

Savings Plans**只对Fargate的vCPU和内存费用生效**，Windows OS许可费不打折。Fargate Spot折扣适用于整个任务成本。因此常见做法是“基础容量用Savings Plans，突发增长的容量用Fargate Spot”。不过Spot容量不足时Fargate不会自动改用按需：服务会不断重试启动任务，只有一个任务的服务在此期间会完全停摆。混用Spot时，要同时保留有余量的按需`base`（见5.1节）。

### 2.5 如何确定任务大小 — JVM与sidecar

Fargate选型的依据不是“CPU使用率”，而是**峰值内存与延迟**。内存是硬上限，超了会被OOM Kill，任务变成`STOPPED`（exit code 137）；CPU在任务上限内按容器请求比例分配。

- Java 21+默认容器感知（`UseContainerSupport`），用`-XX:MaxRAMPercentage=70~75`设置堆，其余留给元空间、线程栈和直接缓冲区。写死`-Xmx`会导致每次改任务大小都要重建镜像。
- sidecar（日志路由器、Envoy代理、OTel采集器）的CPU和内存也从同一个任务里出。仅FireLens的Fluent Bit sidecar就建议预留128–256 MiB。
- 0.25、0.5 vCPU的任务跑JVM太小。Spring Boot服务从1 vCPU、2 GiB起步，再根据Container Insights的`MemoryUtilization`峰值往下调。
- 收集Container Insights（6.2节）中按任务的`MemoryUtilization`、`CpuUtilization`约两周，把p95控制在任务大小的70%以内，是实用的目标。

## 3. 零停机部署 — 原生Blue/Green、Canary、Linear、生命周期钩子、Circuit Breaker

### 3.1 四种部署策略

ECS服务的部署控制器有`ECS`（默认）和`EXTERNAL`（CodeDeploy）。2025—2026年新增的原生策略都在`ECS`控制器下通过`deploymentConfiguration.strategy`选择。

| 策略 | 流量切换 | 回滚 | 部署期资源 | 适用场景 |
|---|---|---|---|---|
| `ROLLING`（默认） | 启动新任务，逐个替换旧任务 | 重新启动失败任务或请求`ROLLBACK` | 最多`maximumPercent`（默认200%） | 大多数普通服务，简单 |
| `BLUE_GREEN` | Blue与Green同时运行再切换，可用测试监听器验证 | 烘焙时间内立即切回Blue | 两倍（瞬时最高200%） | 零停机与即时回滚，切换前用测试流量验证 |
| `CANARY` | 先放一小部分（默认5%）到Green，烘焙后切100% | 告警或钩子失败自动回滚 | 两倍 | 先让少数用户看到，降低风险 |
| `LINEAR` | 按相同比例（默认10%）分多步切到100% | 各步烘焙期间失败即回滚 | 两倍 | 负载均匀的服务逐步切换 |

原生Blue/Green于2025年7月17日推出，**无需CodeDeploy**，在ECS服务内部完成，不额外收费。支持ALB、NLB、ECS Service Connect、VPC Lattice。滚动更新的节奏由`minHealthyPercent`（默认100%）和`maximumPercent`（默认200%）控制。默认`minimumHealthyPercent=100`意味着“新任务健康之前不停旧任务”，因此零停机，但短暂用到200%容量。为了省钱改成`maximumPercent=100`、`minimumHealthyPercent=50`，部署期间就会出现容量只剩一半的窗口。

### 3.2 原生Blue/Green — 六个阶段与生命周期钩子

Blue/Green把服务修订保持为不可变，单独启动Green修订。流量由ALB（或NLB、Service Connect、Lattice）切换，ECS按以下六个阶段推进。

1. **Preparation** — 在Blue旁边创建并准备Green环境。
2. **Deployment** — 用Green修订启动新任务（Blue仍承担100%流量）。
3. **Testing** — 用测试监听器或测试流量验证Green。
4. **Traffic shift** — 以Canary、Linear或All-at-once方式把生产流量切到Green。
5. **Monitoring（烘焙）** — 烘焙时间内Blue和Green并存，观察指标、告警和钩子；有问题就回滚到Blue。
6. **Completion** — 清理Blue任务。

```mermaid
flowchart TB
  A["PRE_SCALE_UP<br/>钩子 · 验证"] --> B["SCALE_UP<br/>启动Green任务<br/>健康检查"]
  B --> C["POST_SCALE_UP<br/>钩子"]
  C --> D["TEST_TRAFFIC_SHIFT<br/>用测试监听器验证"]
  D --> E["PRE/PRODUCTION_TRAFFIC_SHIFT<br/>Blue切到Green"]
  E --> F["BAKE_TIME<br/>Blue与Green并存"]
  F -->|"告警或钩子失败"| G["回滚<br/>保留Blue"]
  F -->|"正常"| H["CLEAN_UP<br/>停止Blue"]
```

每个阶段都可以挂**生命周期钩子**。钩子分两种：**Lambda钩子**调用指定Lambda执行冒烟测试、查指标、发审批请求等验证代码，失败则把部署判为失败并回滚；**暂停钩子**暂停部署，等人工调用`ContinueServiceDeployment`。

| 生命周期阶段 | 含义 | 钩子 |
|---|---|---|
| `RECONCILE_SERVICE` | 有多个活跃修订时，在新部署前整理 | 可 |
| `PRE_SCALE_UP` | Green启动前，Blue承担100%流量 | 可 |
| `SCALE_UP` | 启动Green任务 | 不可 |
| `POST_SCALE_UP` | Green已启动，流量仍在Blue | 可 |
| `TEST_TRAFFIC_SHIFT` | 把测试流量切到Green | 仅Lambda |
| `POST_TEST_TRAFFIC_SHIFT` | 测试流量切换完成 | 可 |
| `PRE_PRODUCTION_TRAFFIC_SHIFT` | 每次生产切换之前（Canary、Linear每一步都触发） | 可 |
| `PRODUCTION_TRAFFIC_SHIFT` | 生产流量切换 | 仅Lambda |
| `POST_PRODUCTION_TRAFFIC_SHIFT` | 生产流量切换完成 | 可 |
| `BAKE_TIME` | Blue与Green并存 | 不可 |
| `CLEAN_UP` | Blue清理完成 | 不可 |

时限也要清楚：每个阶段最长**24小时**，暂停钩子最长**20,160分钟（14天）**，整个部署最长**30天**。用CloudFormation部署还会多出整体36小时限制。使用NLB的Blue/Green会在`TEST_TRAFFIC_SHIFT`和`PRODUCTION_TRAFFIC_SHIFT`各多出**10分钟**。Blue/Green部署期间两个修订同时运行，Fargate费用会短暂翻倍，Blue修订要到`CLEAN_UP`才清理。

### 3.3 Canary与Linear — 2025年10月30日加入

2025年10月30日ECS内置**Canary**和**Linear**之后，过去要CodeDeploy做的流量拆分可以只用ECS完成。配置放在`deploymentConfiguration`的`canaryConfiguration`与`linearConfiguration`里。

| 项目 | Canary | Linear |
|---|---|---|
| 比例 | `canaryPercent`（0.1–100，步长0.1，默认**5.0**） | `stepPercent`（3.0–100，步长0.1，默认**10.0**） |
| 等待 | `canaryBakeTimeInMinutes`（0–1440分钟，默认**10分钟**） | `stepBakeTimeInMinutes`（0–1440分钟，默认**6分钟**），到达100%后不适用 |
| 切换方式 | 先切该比例，再一次切到100% | 以相同比例反复切换直至100% |
| 钩子调用 | `PRODUCTION_TRAFFIC_SHIFT`、`PRE_PRODUCTION_TRAFFIC_SHIFT`每次切换都触发 | 相同 |
| Express Mode默认 | 5%，3分钟烘焙 | — |

```bash
aws ecs update-service --cluster prod --service orders-api \
  --task-definition orders-api:42 \
  --deployment-configuration '{
    "strategy":"CANARY",
    "canaryConfiguration":{"canaryPercent":5.0,"canaryBakeTimeInMinutes":10},
    "alarms":{"alarmNames":["orders-api-5xx","orders-api-p99-latency"],"rollback":true}
  }'
```

Canary是“先让5%看一会儿，没问题再全量”，降低让用户先踩雷的风险。Linear是“10% → 20% → … → 100%”均匀分担负载，适合峰值大、各任务吞吐不同的服务。两者都要求`deploymentController`为`ECS`，回滚靠告警、钩子或`StopServiceDeployment`。

### 3.4 Deployment Circuit Breaker — 2026年7月1日起可调阈值

Deployment Circuit Breaker在新任务无法达到健康状态时把部署标为`FAILED`（开启回滚时回到上一次成功部署）。判定分两个阶段：**阶段一**看新任务是否进入`RUNNING`；**阶段二**看`RUNNING`的任务是否通过ELB健康检查、Cloud Map服务健康检查和容器健康检查。

从2026年7月1日起，可以设置失败计数方式和阈值。

| 设置 | 值 | 含义 |
|---|---|---|
| `resetOnHealthyTask` | `true`（默认） | consecutive模式：任务healthy后失败计数归零 |
| | `false` | cumulative模式：即使中途有healthy任务，失败也累计 |
| `thresholdConfiguration.type` | `BOUNDED_PERCENT`（默认） | `value% × desiredCount`，结果限制在**3–200**之间 |
| | `UNBOUNDED_PERCENT` | 无上下限的比例（值1–100），适合大服务 |
| | `COUNT` | 与期望任务数无关的固定失败次数 |
| `value` | 默认50 | 比例类型为百分比，`COUNT`为次数 |

也就是说默认值（`BOUNDED_PERCENT` 50、consecutive）即使期望任务数为1，也要**失败3次**才触发。开发和预发想更快回滚，可降到`COUNT` 2＋cumulative；启动不稳定的应用则保持默认或更高。

```bash
aws ecs create-service --cluster prod --service-name orders-api --desired-count 4 \
  --deployment-configuration \
    "deploymentCircuitBreaker={enable=true,rollback=true,resetOnHealthyTask=false,thresholdConfiguration={type=COUNT,value=3}}" \
  --task-definition orders-api:42 --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[subnet-aaa,subnet-bbb],securityGroups=[sg-ccc],assignPublicIp=DISABLED}"
```

手动回滚使用**2025年5月5日**加入的`StopServiceDeployment`（`stop-service-deployment --stop-type ROLLBACK`）。对告警和熔断都没抓到的失败（比如只返回错数据的bug），点一下控制台的“Roll back”就能回到最后一个达到steady state的修订。即使服务没开回滚选项也能用，状态依次为`ROLLBACK_REQUESTED → ROLLBACK_IN_PROGRESS → ROLLBACK_SUCCESSFUL`。健康检查与启动延迟的基本思路与[Kubernetes Probe与资源设计](/zh/posts/k8s-probes-and-resources-design/)一致。

## 4. ALB Connection Draining与Graceful Shutdown — 消除502的停止顺序

### 4.1 任务停止的顺序

Fargate任务的生命周期是`RUNNING → DEACTIVATING → STOPPING → STOPPED`。服务停止任务时，ECS先在**DEACTIVATING**阶段把任务从ALB目标组注销（deregister），等目标从`draining`变为`unused`。排空结束后进入**STOPPING**，向容器发送`STOPSIGNAL`（默认`SIGTERM`），等待`stopTimeout`后再发送`SIGKILL`。

```mermaid
sequenceDiagram
  participant ECS as ECS服务
  participant TG as ALB目标组
  participant App as 容器
  ECS->>TG: 请求注销目标
  Note over TG: draining状态 · 新请求转到其他任务
  TG-->>App: 已有连接和处理中请求继续
  TG-->>ECS: 达到unused（deregistration delay到期）
  ECS->>App: 发送SIGTERM
  App-->>App: 优雅停止 · 最长stopTimeout
  ECS->>App: 未退出则发送SIGKILL
  Note over ECS: STOPPED
```

关键点是**排空先于SIGTERM**。应用收到SIGTERM时，ALB已经不再给它发新请求。如果部署时仍然出现502，通常是以下三种之一：目标变成`unused`之前应用就死了（排空太短）；任务收到SIGTERM后丢掉处理中的请求就退出；或者新任务在还没通过健康检查（或刚通过就失败）时就接到了流量。

### 4.2 两个计时器 — deregistration delay与stopTimeout

| 参数 | 位置 | 默认 | 范围 | 说明 |
|---|---|---|---|---|
| `deregistration_delay.timeout_seconds` | ALB目标组 | **300秒** | 0–3600秒 | 没有处理中请求或活动连接时注销会立即完成，但状态显示仍会在超时前为`draining` |
| `stopTimeout` | 容器定义 | **30秒** | 2–120秒（Fargate） | 从`SIGTERM`到`SIGKILL`。Linux平台1.3.0+ |
| `healthCheckGracePeriodSeconds` | ECS服务 | 0 | — | 忽略新任务健康检查失败的启动宽限期 |
| 健康检查间隔、超时、阈值 | ALB目标组 | 30秒、5秒、5次（healthy）、2次（unhealthy） | 目标组设置 | JVM首次响应超过5秒就会累积失败 |
| `idle_timeout.timeout_seconds` | ALB | 60秒 | 1–4000秒 | ALB关闭空闲keep-alive连接的时间 |

两个计时器按顺序生效。最坏情况下停一个任务需要**排空（deregistration delay）＋stopTimeout**；排空会等处理中的请求结束，所以排空完成时应用里几乎没有剩余请求。可以把`stopTimeout`看成“排空后剩下的收尾工作（处理SIGTERM、关闭连接池、刷日志）”的时间。

实际设置按服务特性分成几类：

- **普通API**（p99为1–2秒）：排空30–60秒，`stopTimeout`30秒，应用优雅超时20–25秒。默认300秒只会拖慢部署，应当缩短。
- **长请求、上传、流式响应**（数分钟到数十分钟）：排空长于最长请求（例如600秒）。这种情况下不能用Fargate Spot（见4.3节）。
- **只有快速响应的内部API**：排空可以短（10–30秒）；但要避免AWS文档提醒的5秒这类值，长请求会变成5xx。

### 4.3 Fargate Spot的两分钟警告 — SIGTERM就是关停信号

Fargate Spot任务被回收时，**提前2分钟的终止警告**会以EventBridge任务状态变更事件送达，同时向任务容器发送`SIGTERM`。这个`SIGTERM`不是“排空之后”才来，而是**伴随警告立刻**到达。而且文档仍提示Fargate Spot任务从目标组注销直到`STOPPED`都不一定有保证。所以不能期待按需任务那样的顺序。

1. **把排空设得短于120秒** — 把目标组的`deregistration_delay.timeout_seconds`设为60–90秒。注销与终止都必须在2分钟内完成。
2. **在SIGTERM处理器里保证注销** — 让应用的SIGTERM处理器调用一次`DeregisterTargets`，或用EventBridge任务状态变更（`StopCode=TerminationNotice`）触发Lambda注销。然后等待排空时间再关闭服务器。
3. **`stopTimeout`不超过120秒** — 这是Fargate的上限，从警告时刻算起也要落在2分钟内。
4. **在`base`里保留按需最小数量** — 只用Spot的服务在容量不足时可能一个任务都起不来（见5.1节）。

### 4.4 Spring Boot 4与容器 — 让SIGTERM传到应用

EC2也一样，但在容器里首先要确认**SIGTERM能否传到Java进程**。

- **exec形式ENTRYPOINT**：写成`ENTRYPOINT ["java","-jar","/app/app.jar"]`这样的JSON数组。shell形式（`ENTRYPOINT java -jar ...`）会让`/bin/sh -c`成为PID 1，可能不把SIGTERM转给子进程。`STOPSIGNAL SIGTERM`（默认值）保持原样即可。
- **Spring Boot设置**：开启`server.shutdown: graceful`和`spring.lifecycle.timeout-per-shutdown-phase: 25s`。这个值必须短于`stopTimeout`（例如30秒），否则会被SIGKILL切断。
- **Tomcat keep-alive与ALB idle timeout**：Tomcat的keep-alive比ALB的`idle_timeout`（默认60秒）短时，ALB想复用的连接已被Tomcat先关闭，就会出现间歇性502。把`server.tomcat.keep-alive-timeout: 65s`设得比ALB长，或者缩短ALB idle timeout。
- **启动宽限**：JVM启动要30–60秒时，把`healthCheckGracePeriodSeconds`设得比它长，健康检查用readiness路径（`/actuator/health/readiness`）。ALB健康检查需要连续`healthyThreshold`次成功才算正常，所以宽限期要覆盖“启动＋健康检查通过”。

```yaml
server:
  shutdown: graceful
  tomcat:
    keep-alive-timeout: 65s
spring:
  lifecycle:
    timeout-per-shutdown-phase: 25s
management:
  endpoint:
    health:
      probes:
        enabled: true
  endpoints:
    web:
      exposure:
        include: health,info,prometheus
```

| 502出现的时机 | 要检查什么 | 处理 |
|---|---|---|
| 只在部署时的旧任务上 | 排空比请求短，没有处理SIGTERM | 延长排空，开启graceful shutdown |
| 新任务刚启动后 | 健康检查路径、宽限期、健康阈值 | 调整`healthCheckGracePeriodSeconds`、`healthyThreshold` |
| 平时间歇出现 | keep-alive超时不匹配，应用提前关闭连接 | Tomcat keep-alive > ALB idle timeout |
| 只有一个目标持续失败 | 容器只监听`127.0.0.1`，端口映射错误 | 绑定`0.0.0.0`，检查目标组端口 |
| 部署时只影响一部分 | `maximumPercent`、`minimumHealthyPercent`导致容量不足 | 保持`minHealthyPercent`100、`maximumPercent`200 |

## 5. 自动扩缩容与Capacity Provider Strategy — base与weight、Target Tracking

### 5.1 Capacity Provider Strategy — base与weight

Fargate集群默认有`FARGATE`和`FARGATE_SPOT`两个capacity provider。服务上的**capacity provider strategy**为每个provider设置`base`和`weight`。

| 字段 | 含义 | 默认 |
|---|---|---|
| `capacityProvider` | `FARGATE`、`FARGATE_SPOT`或Managed Instances的capacity provider ARN | — |
| `base` | 该provider**至少**始终保留的任务数，先填满 | 0 |
| `weight` | 填完`base`后剩余任务在provider之间按权重分配 | 0 |

例如`desiredCount=10`，设置`FARGATE base=2 weight=1`和`FARGATE_SPOT weight=3`，2个任务一定是按需，剩下8个按1:3分成按需2个、Spot 6个。带`base`的provider始终保有这个数量，所以即使Spot为空，核心容量也在。

```json
[
  { "capacityProvider": "FARGATE", "base": 2, "weight": 1 },
  { "capacityProvider": "FARGATE_SPOT", "weight": 3 }
]
```

```bash
aws ecs create-service --cluster prod --service-name orders-api \
  --task-definition orders-api:42 --desired-count 10 \
  --capacity-provider-strategy \
    capacityProvider=FARGATE,base=2,weight=1 capacityProvider=FARGATE_SPOT,weight=3 \
  --network-configuration "awsvpcConfiguration={subnets=[subnet-aaa,subnet-bbb],securityGroups=[sg-ccc]}"
```

在Terraform中重复`aws_ecs_service`的`capacity_provider_strategy`块。

```hcl
resource "aws_ecs_service" "orders" {
  name            = "orders-api"
  cluster         = aws_ecs_cluster.prod.id
  task_definition = aws_ecs_task_definition.orders.arn
  desired_count   = 10

  capacity_provider_strategy {
    capacity_provider = "FARGATE"
    base              = 2
    weight            = 1
  }
  capacity_provider_strategy {
    capacity_provider = "FARGATE_SPOT"
    weight            = 3
  }
}
```

三点注意。① `launchType`和`capacityProviderStrategy`**不能同时**指定。② `base`优先于`weight`，只有`base`而`weight=0`的provider不会接收超额任务。③ 配置集群级默认策略（`defaultCapacityProviderStrategy`）可以免去每个服务重复设置；混用Managed Instances时，要先把该capacity provider关联到集群再写进策略。

### 5.2 Service Auto Scaling — Target Tracking

ECS服务的自动扩缩容由**Application Auto Scaling**完成。扩缩对象是`ecs:service:DesiredCount`，先注册最小、最大任务数，再挂Target Tracking策略。

| 指标 | PredefinedMetricType | 适用场景 | 注意点 |
|---|---|---|---|
| 服务平均CPU | `ECSServiceAverageCPUUtilization` | CPU是瓶颈的普通服务 | 看不到内存瓶颈 |
| 服务平均内存 | `ECSServiceAverageMemoryUtilization` | GC或缓存使内存占用高的JVM | 负载下降后内存不一定回落 |
| 每个目标的请求数 | `ALBRequestCountPerTarget` | IO等待为主、CPU较低的服务 | `ResourceLabel`要准确写成`app/<ALB>/<目标组>` |

```mermaid
flowchart TB
  A["每分钟采集CloudWatch指标<br/>CPU · 内存 · 请求数"] --> B{"超过目标值？"}
  B -->|"是"| C["扩容<br/>增加任务 · 无冷却"]
  B -->|"否"| D{"低于目标10%以上？"}
  D -->|"是 · 缩容冷却已过"| E["缩容<br/>默认冷却300秒"]
  D -->|"否"| F["保持"]
```

Target Tracking扩起来激进、缩起来保守。指标超过目标会立即按需增加；缩容时如果“减掉一个任务就会重新超过目标”就不减，只有指标持续**低于目标10%以上**才缩。ECS服务的冷却默认值**扩容和缩容都是300秒**；挂多个策略时，**任一策略要求扩容就扩容，所有策略都满足才缩容**。

```bash
aws application-autoscaling register-scalable-target \
  --service-namespace ecs --resource-id service/prod/orders-api \
  --scalable-dimension ecs:service:DesiredCount \
  --min-capacity 4 --max-capacity 40

aws application-autoscaling put-scaling-policy \
  --policy-name orders-api-cpu --policy-type TargetTrackingScaling \
  --service-namespace ecs --resource-id service/prod/orders-api \
  --scalable-dimension ecs:service:DesiredCount \
  --target-tracking-scaling-policy-configuration '{
    "TargetValue": 60.0,
    "PredefinedMetricSpecification": {
      "PredefinedMetricType": "ECSServiceAverageCPUUtilization"
    },
    "ScaleOutCooldown": 60,
    "ScaleInCooldown": 300
  }'

aws application-autoscaling put-scaling-policy \
  --policy-name orders-api-alb --policy-type TargetTrackingScaling \
  --service-namespace ecs --resource-id service/prod/orders-api \
  --scalable-dimension ecs:service:DesiredCount \
  --target-tracking-scaling-policy-configuration '{
    "TargetValue": 800.0,
    "PredefinedMetricSpecification": {
      "PredefinedMetricType": "ALBRequestCountPerTarget",
      "ResourceLabel": "app/orders-alb/1234567890abcdef/targetgroup/orders-tg/abcdef1234567890"
    },
    "ScaleOutCooldown": 60,
    "ScaleInCooldown": 300
  }'
```

几点实务建议：

- ECS每分钟发布一次指标，新任务启动（Fargate拉起＋JVM＋健康检查）通常需要30–90秒。流量突然涌入时Target Tracking可能来不及反应。峰值时间固定的话，用**Scheduled Scaling**提前扩容。
- CPU目标50–60%比较稳妥。任务配得太大导致CPU利用率偏低时，改用`ALBRequestCountPerTarget`以延迟或请求量为基准更准确。
- 需要保护刚缩容后的任务，或不让正在跑长任务的任务被缩掉，可以使用`UpdateTaskProtection`。用`expiresInMinutes`延长，结束后设`ProtectionEnabled=false`解除。
- 保持`MinimumHealthyPercent`默认100%，即使缩容与部署重叠也会保留旧任务。

### 5.3 扩缩容与部署、Spot的相互作用

扩缩容与部署共用同一个`desiredCount`，彼此影响。`BOUNDED_PERCENT`熔断器在部署过程中按**最新desiredCount**重新计算阈值（所以扩容期间可容忍的失败数变大），`maximumPercent`是运行中与等待中任务数的上限。Fargate Spot占比高的服务扩容时会要求更多Spot容量，因此要在`base`里留出按需余量，并把`maxCapacity`设得略高于能拿到的Spot容量。容量不足时ECS会把任务保持在`PENDING`并重试，这期间CloudWatch的`CPUUtilization`可能看起来偏低。

## 6. 可观测性与调试、按症状排障、12项检查清单

### 6.1 日志 — awslogs与FireLens

Fargate支持`awslogs`、`splunk`、`awsfirelens`三种日志驱动。最简单的是`awslogs`（CloudWatch Logs）；需要命名规则、字段加工或路由到多个目的地时用**FireLens**（Fluent Bit sidecar）。

```json
{
  "containerDefinitions": [
    {
      "name": "app",
      "image": "111122223333.dkr.ecr.ap-northeast-2.amazonaws.com/orders-api:42",
      "essential": true,
      "portMappings": [{ "containerPort": 8080 }],
      "stopTimeout": 30,
      "logConfiguration": {
        "logDriver": "awsfirelens",
        "options": {
          "Name": "cloudwatch",
          "region": "ap-northeast-2",
          "log_group_name": "/ecs/orders-api",
          "log_stream_prefix": "app/",
          "auto_create_group": "true"
        }
      }
    },
    {
      "name": "log_router",
      "image": "public.ecr.aws/aws-observability/aws-for-fluent-bit:stable",
      "essential": true,
      "firelensConfiguration": { "type": "fluentbit" },
      "memoryReservation": 128
    }
  ]
}
```

用`awslogs`时必须指定`awslogs-group`、`awslogs-region`、`awslogs-stream-prefix`，并确认任务执行角色有`logs:CreateLogStream`和`logs:PutLogEvents`。日志缺失时先查执行角色权限和日志组所在区域。

### 6.2 Container Insights与服务指标

开启**CloudWatch Container Insights**后，集群、服务、任务级的CPU、内存、网络、存储指标和日志会汇总到仪表盘。Fargate按任务发出`CpuUtilization`、`MemoryUtilization`、`NetworkRxBytes`、`NetworkTxBytes`、`StorageReadBytes`、`StorageWriteBytes`，2022年11月18日之后的任务还会上报临时存储的预留与使用量。需要更细的容器级指标，可考虑enhanced observability选项（额外收费）。

用于自动扩缩容的ECS服务指标（`CPUUtilization`、`MemoryUtilization`）单独每分钟发布一次。不开Container Insights也会出现，所以如果只需要自动扩缩容，不必开启整套Container Insights。

### 6.3 ECS Exec — 不用SSH进入容器

**ECS Exec**通过AWS Systems Manager（SSM）会话连接到运行中的容器。不需要给任务开SSH或堡垒机，会话输入输出还可以保存到S3或CloudWatch Logs。需要三个条件：

1. 在服务或任务上开启`enableExecuteCommand`（`aws ecs update-service --enable-execute-command`）。它不会应用到已运行的任务，需要用`--force-new-deployment`启动新任务。
2. 给任务角色授予`ssmmessages:CreateControlChannel`、`ssmmessages:CreateDataChannel`、`ssmmessages:OpenControlChannel`、`ssmmessages:OpenDataChannel`。
3. 本地安装Session Manager插件。

```bash
aws ecs execute-command --cluster prod --task 0a1b2c3d4e5f \
  --container app --interactive --command "/bin/sh"
```

ECS Exec主要用于Fargate Linux任务，生产环境建议用CloudTrail和会话日志留下谁在什么时候连过。

### 6.4 Task Metadata Endpoint v4 — 容器如何读取自身信息

Fargate任务里有`ECS_CONTAINER_METADATA_URI_V4`环境变量，通过这个地址（`http://169.254.170.2/v4/...`）读取任务与容器信息。可以把任务ID写进日志关联字段，也可以让应用自己查临时存储用量和资源上限。

```bash
curl -s "$ECS_CONTAINER_METADATA_URI_V4/task" | jq '{TaskARN, Family, Revision, AvailabilityZone, Limits, containers: [.Containers[] | {Name, Limits, Health}]}'
curl -s "$ECS_CONTAINER_METADATA_URI_V4/task/stats" | jq '.ephemeralStorage'
```

响应里包含`TaskARN`、`Family`、`Revision`、`DesiredStatus`、`Limits`（CPU与内存）、`Containers`（名称、镜像、健康状态、上限）、`AvailabilityZone`等。该端点只能从任务内部访问，请求集中时返回`429`，不要每个请求都调用，读一次缓存即可。

### 6.5 诊断命令

```bash
aws ecs describe-services --cluster prod --services orders-api \
  --query 'services[0].{desired:desiredCount,running:runningCount,pending:pendingCount,deployments:deployments[].{status:status,rollout:rolloutState,reason:rolloutStateReason}}'

aws ecs describe-tasks --cluster prod --tasks <task-arn> \
  --query 'tasks[0].{last:lastStatus,stop:stopCode,reason:stoppedReason,containers:containers[].{name:name,exit:exitCode,reason:reason,health:healthStatus}}'

aws elbv2 describe-target-health --target-group-arn <target-group-arn>
aws ecs list-service-deployments --cluster prod --service orders-api
aws logs tail /ecs/orders-api --follow --since 15m
```

### 6.6 按症状排障

| 症状 | 主要排查方向 | 检查与处理 |
|---|---|---|
| 任务`STOPPED`，exit code 137 | 内存OOM Kill，或`stopTimeout`后被SIGKILL | `MemoryUtilization`峰值、调整`MaxRAMPercentage`、加大任务 |
| 任务`STOPPED`，exit code 143 | 收到SIGTERM正常退出 | 核对是否与部署、缩容或Spot回收时间一致 |
| 任务`STOPPED`，exit code 1 | 应用启动失败（配置、DB、环境变量） | 看CloudWatch Logs第一条异常与`stoppedReason` |
| `ResourceInitializationError: unable to pull secrets or registry auth` | 执行角色权限不足，私有子网缺少ECR、Secrets Manager、SSM端点或NAT | 检查执行角色策略与VPC端点 |
| 任务一直是`PENDING` | Fargate Spot容量不足、子网IP耗尽、ENI上限 | 看服务事件，增加按需`base`，检查子网CIDR |
| 只在部署时出现502 | 排空、SIGTERM、健康检查宽限 | 按4.2–4.4节调计时器与graceful shutdown |
| 平时间歇性502 | keep-alive超时不匹配，应用先关连接 | Tomcat keep-alive > ALB idle timeout |
| 新任务在ALB上unhealthy | 健康检查路径或端口不匹配，超过5秒超时 | `/actuator/health/readiness`、`healthCheckGracePeriodSeconds`、超时 |
| 部署很快变成`FAILED` | 熔断阈值太低，任务启动失败 | `rolloutStateReason`，调整`thresholdConfiguration` |
| 不扩容 | 指标还未产生、300秒冷却、`ResourceLabel`错误、到达`maxCapacity` | 查CloudWatch指标、`describe-scalable-targets`与策略 |
| `No space left on device` | 镜像＋日志＋`/tmp`超过20 GiB | 提高`ephemeralStorage`（最高200 GiB）、日志轮转、EFS |
| ECS Exec `TargetNotConnected` | 运行中的任务未启用exec、任务角色权限不足 | `--force-new-deployment`后重试，检查`ssmmessages`权限 |
| 日志为空 | 日志驱动选项缺失，执行角色权限不足 | `awslogs-group`、区域、流前缀、`logs:PutLogEvents` |

### 6.7 12项实战检查清单

1. **任务大小**：让峰值内存p95落在任务大小的70%以内，JVM使用`MaxRAMPercentage`。
2. **架构**：有arm64（Graviton）镜像就切到ARM，vCPU与内存费用降低约20%。
3. **平台版本**：使用Linux `1.4.0`及以上，确认没有1.3.0残留。
4. **临时存储**：确认20 GiB能容纳镜像和日志，不够就在200 GiB以内提高`ephemeralStorage`。
5. **部署策略**：需要零停机和即时回滚用`BLUE_GREEN`，先小范围曝露用`CANARY`，逐步切换用`LINEAR`。
6. **熔断器**：开启`enable=true`、`rollback=true`，按服务特点设置`thresholdConfiguration`。
7. **告警回滚**：在部署配置的`alarms`中挂5xx和延迟告警，自动回滚失败或性能退化。
8. **排空**：按请求时长调整`deregistration_delay.timeout_seconds`（普通API 30–60秒）。
9. **SIGTERM**：容器`ENTRYPOINT`用exec形式，`stopTimeout`30秒、Spring优雅超时25秒，让应用退出时间对得上。
10. **健康检查**：readiness路径、`healthCheckGracePeriodSeconds`、`healthyThreshold`与启动时间匹配。
11. **容量策略**：用`FARGATE`的`base` 2＋`FARGATE_SPOT`的weight保证按需最小数量。
12. **可观测性**：接好Container Insights、日志驱动、扩缩容指标（CPU或请求数）与5xx告警，需要时用ECS Exec和Task Metadata v4调试。

Fargate运维中的事故大多归结为“部署太慢”和“部署时出现502”。任务大小与计费（第2–3节）定下来后很少变，部署策略与停止计时器（第3–4节）则每次服务变化都要重看。有了原生Blue/Green和Canary之后，新服务可以把验证、逐步切换和回滚都留在ECS里完成，不必再挂CodeDeploy——最稳妥的起点是以`BLUE_GREEN`或`CANARY`为默认，并先把`stopTimeout`、排空、健康检查这三个值调好。相关文章：[Graceful Shutdown设计](/zh/posts/graceful-shutdown-design/)、[Lambda与RDS Proxy连接设计](/zh/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)、[Kubernetes自动扩缩容](/zh/posts/k8s-autoscaling-hpa-keda-karpenter-design/)、[Terraform与OpenTofu IaC](/zh/posts/terraform-opentofu-iac-production-design/)。
