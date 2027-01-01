---
layout: post
title: "AWS CloudWatch实战设计：日志成本、Essentials、字段筛选、OTel指标、通知、S3 Tables与Omni"
summary: "依据2026年末官方文档整理CloudWatch日志类（Standard、Essentials）、Intelligent Tiering、字段索引、Logs Insights成本、OTel指标与PromQL、告警、Transaction Search、S3 Tables与Omni的实战设计指南。"
image: /img/og/aws-cloudwatch-logs-metrics-alarms-omni-design-zh.png
image_alt: "AWS CloudWatch实战设计：日志成本、Essentials、字段筛选、OTel指标、通知、S3 Tables与Omni"
category: 开发
lang: zh
ref: aws-cloudwatch-logs-metrics-alarms-omni-design
permalink: /zh/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/
---

<dl class="facts">
  <div><dt>Standard 采集</dt><dd>$0.50</dd></div>
  <div><dt>Essentials 采集</dt><dd>$0.25</dd></div>
  <div><dt>Insights 扫描</dt><dd class="long">$0.005</dd></div>
  <div><dt>OTel 指标</dt><dd>$0.50</dd></div>
</dl>

CloudWatch账单上最大的一行通常是日志采集。但从2025年末到2026年末，日志和指标的处理方式变了不少。Infrequent Access类更名为**Essentials**；2026年7月15日推出了按访问模式降低存储单价的**Intelligent Tiering**；11月9日新增可在账户范围设置保留期的**账户级保留策略**；日志的管理范围也因统一数据管理（2025年12月2日）、**S3 Tables**集成以及**S3服务器访问日志**直接投递到CloudWatch（2026年6月29日）而扩大。

指标方面，OpenTelemetry（OTLP）指标和PromQL成为新工作负载的推荐路径；告警新增了**挂钟评估窗口**（2026年7月）和**预热期**（2026年8月）。9月23日，覆盖AI智能体评估的**CloudWatch Omni**正式可用，10月19日又新增了8个区域。

本文交叉核对2026年12月末至2027年1月初的官方文档（CloudWatch用户指南、CloudWatch Logs用户指南、定价页、Price List API、What's New），梳理实践中按顺序遇到的六个决定。除特别说明外，美元金额与配额均以美国东部（弗吉尼亚北部，`us-east-1`）为准，各区域单价不同。

1. 日志类 —— Standard、Essentials、Delivery，Intelligent Tiering，账户级保留策略
2. 日志查询与成本 —— 统一数据管理、S3 Tables、字段索引、Logs Insights扫描费用
3. 指标 —— Classic、OTel（OTLP）、Metric Streams，EMF与高基数
4. 告警 —— M-of-N、缺失数据、挂钟窗口与预热、复合告警、异常检测
5. 应用可观测性 —— Transaction Search、Application Signals、CloudWatch Omni
6. 反模式、诊断命令、13行排障表、12项检查清单

## 1. 日志类 —— Standard、Essentials、Delivery与2026年成本结构

### 1.1 三个类与更名

创建日志组时选择的`logGroupClass`有三种，而且**创建后无法更改**。先确定类；日后需要新功能时，只能新建日志组并迁移生产者。

| 类 | 用途与特点 |
|---|---|
| Standard | 默认值。用于实时监控和频繁查询。支持指标筛选、订阅筛选、字段索引、Live Tail、EMF、异常检测 |
| Essentials（原 Infrequent Access） | 高性价比的集中存储。采集单价减半。主要通过Logs Insights、PPL、SQL查询，缺少实时类功能 |
| Delivery | 仅用于把Lambda日志送到S3或Amazon Data Firehose。保留期短且固定，没有Logs Insights等功能 |

更名有实践上的坑。官方文档说明**Infrequent Access类已更名为Essentials**；创建API同时接受`INFREQUENT_ACCESS`和`ESSENTIALS`，并将长期支持两者。但**从2026年12月起，`DescribeLogGroups`、`ListLogGroups`等读API在`logGroupClass`中返回`ESSENTIALS`**。功能与价格不变。如果现有代码严格比较字符串`INFREQUENT_ACCESS`，或IaC只允许该值，仅更名就可能让校验失败，最好两个值都接受。

还有一处文档矛盾：日志类页面写Delivery类日志保留**2天**，而`CreateLogGroup` API参考写**1天**。两者都确认不可更改，因此使用该类时最好在控制台确认实际保留期。

### 1.2 功能差异 —— Essentials缺了什么

Essentials并非"采集便宜、其余相同"。构建告警所需的材料大多缺失。按实践归纳官方功能表如下。

| 功能 | Standard 与 Essentials |
|---|---|
| Logs Insights QL命令 | 大多支持 · 不含`pattern`、`diff`、`filterIndex`、`unmask` |
| PPL、SQL、计划查询、导出到S3、S3 Tables、Pipelines、数据保护脱敏 | 两者都支持 |
| Facets、自然语言查询辅助、与上一时段比较 | 仅 Standard |
| 日志异常检测、Live Tail、字段索引 | 仅 Standard |
| 指标筛选、订阅筛选、Container Insights与Lambda Insights日志采集、EMF | 仅 Standard |
| `GetLogEvents`、`FilterLogEvents` | 仅 Standard。Essentials用Logs Insights查看 |

总之，Essentials是事后调查的仓库。需要实时告警、为看板提取指标、向外流式发送或Live Tail的日志必须用Standard；类不可回退，判断错一次就要新建日志组迁移。Lambda日志可一并比较[AWS Lambda实战设计](/zh/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)中讨论的投递方式（Delivery类、S3、Firehose）。

### 1.3 定价 —— 采集、存储、查询三部分

CloudWatch Logs费用分为采集、存储、查询。Standard与Essentials的差别**只在采集单价**，存储与Logs Insights扫描单价相同。

| 项目 | 单价（us-east-1） |
|---|---|
| 标准日志采集（Standard） | `$0.50`/GB |
| Essentials日志采集 | `$0.25`/GB |
| 存储（Standard层） | `$0.03`/GB-月，按压缩字节 |
| 存储（Intelligent Tiering，30天未访问） | `$0.018`/GB-月 |
| 存储（Intelligent Tiering，90天未访问） | `$0.006`/GB-月 |
| Logs Insights扫描 | `$0.005`/GB |
| Live Tail | `$0.01`/分钟，每月1,800分钟免费 |
| 数据保护（扫描并脱敏敏感数据） | `$0.12`/GB扫描 |
| 集中化额外副本（跨账户、跨区域） | `$0.05`/GB，首份免费 |

AWS示例通常假设压缩率**0.15**（30 GB压成6 GB），Omni示例也按4,000 GB × 0.15 × `$0.03`计算。免费额度为日志5 GB（采集、存储、Insights扫描合计）和每月1,800分钟Live Tail。

AWS服务代为投递的**供货日志（Vended Logs）**按量阶梯计价。2025年5月1日起Lambda日志也归入供货日志；阶梯按**付款账户、区域、月合并计算**，而非按服务分别计算，每月初重置。

| 月采集量阶梯 | Standard | Essentials |
|---|---|---|
| 前10 TB | `$0.50`/GB | `$0.25`/GB |
| 接下来20 TB | `$0.25`/GB | `$0.15`/GB |
| 接下来20 TB | `$0.10`/GB | `$0.075`/GB |
| 超过50 TB | `$0.05`/GB | `$0.05`/GB |

即使同时使用VPC Flow Logs、Route 53 Resolver查询日志（见[AWS Route 53实战设计](/zh/posts/aws-route53-dns-routing-health-checks-resolver-design/)）等多个供货日志源，也按合并量降档。AWS示例中72 TB供货日志走Standard为`$13,414.40`（投递）+ `$921.60`（30 TB压缩存储）= `$14,336`。

### 1.4 存储成本 —— Intelligent Tiering（2026年7月15日）

日志类是日志组级别的**采集**决定；存储层是账户与区域级别的**存储**优化。2026年7月15日推出的Intelligent Tiering根据访问模式在三个层之间自动移动数据。

| 存储层 | 单价 | 条件 |
|---|---|---|
| Standard（默认） | `$0.030`/GB-月 | 新采集，或最近30天内被访问 |
| Infrequent Access | `$0.018`/GB-月 | 30天未访问的数据（31至90天） |
| Archive Instant Access | `$0.006`/GB-月 | 90天未访问的数据（91天以上） |

三个层的查询延迟相同。下列操作读取数据后，该数据会回到Standard层并停留**30天**，每次访问都会重置计时。

- `StartQuery`、`CreateScheduledQuery`（Logs Insights查询、日志告警）
- `FilterLogEvents`、`GetLogEvents`读取日志
- `CreateExportTask`导出到S3

这里有个重要区别：**Infrequent Access存储层与Infrequent Access（现Essentials）日志类不是一回事**。日志类在创建时决定并影响采集单价；存储层按账户自动生效，与日志类无关。启用只需每个区域一行账户策略，没有启用或迁移费用。中东（巴林）和中东（UAE）不支持。监控方面，`AWS/Logs`的`StoredBytes`指标每天发布一次，带`StorageType`维度（`Standard`、`Infrequent_Access`、`Archival_Instant_Access`）。

```bash
aws logs put-storage-tier-policy --storage-tier INTELLIGENT_TIERING
aws logs get-storage-tier-policy
aws logs put-storage-tier-policy --storage-tier STANDARD   # 还原
```

### 1.5 保留期 —— 默认永不过期，用账户策略兜底

新日志组默认**永不过期（Never Expire）**，这是CloudWatch账单悄悄变大的最常见原因。单个日志组用`put-retention-policy`设置1天到10年（3,653天）：1、3、5、7、14、30、60、90、120、150、180、365、400、545、731、1096、1827、2192、2557、2922、3288、3653天。

2026年11月9日新增**账户级保留策略**（`PutAccountPolicy`的`RETENTION_POLICY`）。可按整个账户或日志组名称前缀划定范围，并对已有日志组追溯（`RETROACTIVE`）或仅对新日志组（`NEW_ONLY`）生效。实践要注意的规则：

- 每账户每区域最多20条策略；与其他账户策略不同，筛选条件**可以重叠**。重叠时**最长保留期胜出**，`NEVER_EXPIRE`最长。
- 最短为**30天**。可选30、60、90、120、150、180、365、400、545、731、1096、1827、2192、2557、2922、3288、3653天或`NEVER_EXPIRE`。
- 账户策略优先于日志组自身设置。对设为10年的日志组施加90天策略，超过90天的数据会被**删除**。
- 生效需**24小时**，创建前可用`dryRun`预览受影响的日志组数量。没有额外费用。

因此实践中：①在创建日志组的代码或模块里同时设保留期；②用账户策略兜底（长的例外用前缀策略）；③用AWS Config规则`cw-loggroup-retention-period-check`捕获回退，或用[EventBridge](/zh/posts/aws-eventbridge-step-functions-orchestration-design/)接收`CreateLogGroup`事件让Lambda补上保留期。

```bash
# 创建Essentials日志组并立即设置保留期
aws logs create-log-group --log-group-name /app/orders --log-group-class ESSENTIALS
aws logs put-retention-policy --log-group-name /app/orders --retention-in-days 30

# 账户级默认90天，并追溯已有日志组
aws logs put-account-policy --policy-name baseline-90d --policy-type RETENTION_POLICY \
  --policy-document '{"retentionInDays":90,"enforcementMode":"RETROACTIVE"}'

# 审计日志更长（重叠时取长者）
aws logs put-account-policy --policy-name audit-1y --policy-type RETENTION_POLICY \
  --selection-criteria 'LogGroupNamePrefix=/security' \
  --policy-document '{"retentionInDays":365,"enforcementMode":"RETROACTIVE"}'
```

### 1.6 日志类选择流程图

```mermaid
flowchart TB
  S["需要实时告警或订阅吗"] -->|"是"| ST["Standard"]
  S -->|"否"| D{"只转存到 S3 或 Firehose 吗"}
  D -->|"是"| DL["Delivery"]
  D -->|"否"| E["Essentials"]
```

## 2. 日志查询与成本 —— 统一数据管理、S3 Tables、字段索引

### 2.1 按数据源管理 —— Unified Data Management（2025年12月2日）

2025年12月2日发布的统一数据管理按**数据源名称与类型**而非日志组名称来管理日志。控制台的Log Management视图自动归类AWS服务日志（CloudTrail、VPC Flow、WAF、Route 53 Resolver等）和第三方来源（Okta、CrowdStrike、O365、GitHub等），并按数据源施加字段索引策略、管道和S3 Tables关联。查询语言也不止一种：除Logs Insights QL外，同一界面还能运行OpenSearch **PPL**和**SQL**，用Facets面板按来源、账户、区域、日志类型点选缩小范围（自然语言查询辅助仅Standard类）。

与成本直接相关的是**CloudWatch Pipelines**：全托管的采集与转换管道，可规范化为OCSF等标准格式、用Grok解析、删除或重命名字段。

- 管道由1个源、按顺序应用的处理器和接收端组成。日志管道最多**100个处理器**（发布材料为19个，当前文档为100个），并可用最多10个有序的`cloudwatch_logs`接收端做条件路由。指标管道20个处理器、1个接收端，仅走OTLP路径。
- 每账户330条日志管道（CloudWatch Logs源300条 + 其他源30条）、300条指标管道。处理器运行后事件超过512 KB则不转换，原样放行。
- **管道处理不另收费**，只收标准采集与存储费。计费时点因源而异：AWS服务源和已在CloudWatch Logs的日志按管道前的原始量；第三方源按处理后的量以供货日志单价；S3自定义源按处理后的量以自定义日志单价。即使写入多个日志组，采集也只计一次。
- 因为处理器会改写事件，**原始日志不会保留**。管道定义不使用客户KMS密钥加密，文档警告不要写入口令、API密钥等敏感信息。包括首尔在内可用。

### 2.2 S3 Tables集成与S3服务器访问日志（2026年6月29日）

**S3 Tables集成**把CloudWatch Logs数据自动投递到托管表桶`aws-cloudwatch`，以**Apache Iceberg**表存储。可用Athena、Redshift、SageMaker Unified Studio、Spark、Trino跑SQL，并与CloudWatch之外的数据关联。

- 每账户一个托管表桶。关联**数据源名称与类型**后，只投递关联之后的新事件，**不回填历史（forward-only）**。
- 除CloudWatch采集与存储费外，**没有额外存储或表维护费用**；查询按S3 Tables定价计费。压缩等维护由AWS完成。
- 保留期跟随日志组策略。删除日志组也会删除Iceberg数据，所以S3 Tables副本**不是独立归档**。
- 读权限另行授予：在S3控制台启用表桶的分析集成，再在Lake Formation为查询主体授予`SELECT`和`DESCRIBE`。
- 若使用客户托管KMS密钥，密钥策略须允许`systemtables.cloudwatch.amazonaws.com`和`maintenance.s3tables.amazonaws.com`，服务角色需要`logs:integrateWithS3Table`权限。

**S3服务器访问日志**自2026年6月29日起可作为供货日志源直接投递到CloudWatch Logs。原有的"免费投递空格分隔文本到S3桶"仍然保留。投递到CloudWatch Logs后会解析为结构化JSON，数秒内可用Logs Insights查询，并获得KMS加密、跨账户与跨区域聚合、指标筛选和告警。也可用组织范围的遥测启用规则一次开启。但服务器访问日志本身是**尽力而为**，送达可能延迟数小时。S3的存储类与生命周期见[AWS S3实战设计](/zh/posts/aws-s3-storage-classes-lifecycle-security-optimization/)。

### 2.3 字段索引 —— 区分大小写的20个字段

字段索引只服务于`=`、`IN`这样的**等值比较**。查询用到已索引字段时，CloudWatch Logs会跳过不可能含该值的事件，从而减少扫描量。只支持**JSON与服务日志的结构化格式**，且**区分大小写**（索引`requestId`不匹配`RequestId`）。只有在策略创建**之后**采集的事件才被索引，每个事件从采集时刻起索引**30天**，过期后不再重建，因此对只看旧数据的事后调查无效。

- 每条策略最多**20个字段**，字段名最长100个字符。索引以`@`开头的自定义字段要写`@@userId`。
- 账户级策略最多**40条**（按日志组名称前缀20条 + 按数据源名称与类型20条），前缀不能重叠。创建日志组级策略（`PutIndexPolicy`）后，该组忽略按日志组匹配的账户策略。
- **默认索引**对Standard类所有日志组免费，不占20个名额：`@logStream`、`@aws.region`、`@aws.account`、`@source.log`、`@data_source_name`、`@data_source_type`、`@data_format`、`traceId`、`severityText`、`attributes.session.id`。另有按数据源的默认索引：VPC Flow（`action`、`logStatus`、`region`、`flowDirection`、`type`）、Route 53 Resolver（`query_type`、`transport`、`rcode`）、WAF（`action`、`httpRequest.country`）、CloudTrail（`eventSource`、`eventName`、`awsRegion`、`userAgent`、`errorCode`等）。
- 2026年9月29日起新增**自动索引**：查询中常用`=`、`IN`过滤的字段由CloudWatch Logs自动索引，不占20个名额，保留30天。要长期保留需晋升为策略。
- **`filterIndex`**命令只扫描有该字段索引的日志组。商用区域单次查询最多**15,000个日志组**，可用最多5个名称前缀或50个日志组名选择。超过15,000时不报错，只查询**最先找到的15,000个**，应以`ListLogGroupsForQuery`确认实际包含的组。Essentials没有字段索引。
- 用`FieldsV2`把字段设为**FACET**后，控制台可不跑查询查看值分布（Facets仅Standard支持）。

```bash
aws logs put-index-policy --log-group-identifier /app/orders \
  --policy-document '{"Fields":["requestId","tenantId"],"FieldsV2":{"statusCode":{"type":"FACET"},"route":{"type":"FACET"}}}'
```

```sql
-- 只扫描建有索引的日志组
fields @timestamp, @message
| filterIndex requestId = "req-7f3c2a"
| filter severityText = "ERROR"
| sort @timestamp desc
| limit 50
```

### 2.4 Logs Insights成本与限额 —— 按扫描的GB计费

Logs Insights按**扫描的数据量**计费，而不是结果行数：`$0.005`/GB，Standard与Essentials相同。用Essentials把采集费减半并不会降低查询费。限额如下。

| 项目 | 值 |
|---|---|
| 扫描单价 | `$0.005`/GB（两类同价） |
| 默认返回行数 | 10,000行，`limit`最多100,000行（仅QL） |
| `limit any N` | 找到N条即停止扫描，减少扫描量 |
| 查询超时 | 60分钟 |
| 并发查询 | QL 100个，PPL与SQL各15个 |
| 结果保留 | 7天 |
| 单次查询的日志组 | 商用区域最多15,000个；50个名称或5个前缀 |
| 查询字符串 | 最长10,000字符，最多10个数据源 |

扫描量就是钱，建议按顺序：①先缩小时间范围；②用`filterIndex`和默认索引字段（`traceId`、`severityText`、`@logStream`）过滤；③用`fields`只取所需字段；④排序聚合前先减少行数；⑤只需样本时用`limit any`。2026年7月22日新增**`estimate`命令**，不执行查询只返回预计扫描字节数，且不收费。与上一时段比较以及`pattern`、`diff`仅Standard可用，本身也产生扫描费。扫描1 TB的查询为`1,024 × $0.005 = $5.12`，每天一次跑30天为`$153.60`。若要对数十TB反复执行，迁移到S3 Tables上的Athena更便宜。

```sql
-- 按路由统计5xx数量与p99延迟（聚合前先按时间与状态过滤）
fields @timestamp, route, statusCode, durationMs
| filter statusCode >= 500
| stats count() as errors, pct(durationMs, 99) as p99 by route
| sort errors desc
| limit 20
```

## 3. 指标 —— Classic、OTel（OTLP）与Metric Streams

### 3.1 两种指标模型 —— OTel成为推荐路径

CloudWatch同时支持两种模型，但官方文档推荐新工作负载使用**OpenTelemetry（OTLP）指标**。最大的区别在于名称、标签、查询语言都是开放标准，计费单位是"采集的GB"而非"序列数"。

| 项目 | OTel指标（推荐） | Classic指标 |
|---|---|---|
| 标识 | 指标名 + 最多150个标签 | 命名空间 + 名称 + 最多30个维度 |
| 类型 | Gauge、Sum、Histogram、Exponential Histogram | 单值、统计集 |
| 采集 | OTLP端点（SDK、Collector） | `PutMetricData`、EMF |
| 查询 | PromQL API | `GetMetricData`、Metrics Insights |
| 告警 | 基于PromQL的告警 | 标准告警 |
| 计费 | 每GB采集`$0.50` | 每指标每月`$0.30`起 |
| 存储 | 含15个月 | 最多15个月（自动汇总） |

有一条硬限制：`GetMetricData`、`GetMetricStatistics`、`ListMetrics`、Metrics Insights**只对Classic指标生效**，OTel指标只能通过PromQL API和Query Studio查询。如果现有看板、告警和集成绑定在Classic API上，保留它们，让新服务走OTel。

### 3.2 Classic定价 —— 指标数与API请求分开计

Classic自定义指标**按指标每月计费**，且CloudWatch把**名称相同但维度组合不同**的指标各算一个。费用按小时折算，仅在该小时有指标发布时产生。免费额度为10个自定义或详细监控指标和100万次API请求。

| 月度阶梯 | 每指标 |
|---|---|
| 前10,000个 | `$0.30` |
| 接下来240,000个 | `$0.10` |
| 接下来750,000个 | `$0.05` |
| 超过1,000,000个 | `$0.02` |

此外还要付`PutMetricData`请求费。这里**官方来源给出了不同的数字**：定价页正文写"`$0.01/M requests`"，但同页的计算示例（Example 6）按`439,640,000/1,000 × $0.01 = $4,396.40`计算，即**每1,000次`$0.01`**；Price List API的`CW:Requests`也写`$0.01 per 1,000 requests`。应把正文的`/M`视为笔误，按**每1,000次`$0.01`**做预算。按AWS示例，51,000台每5分钟发布5个指标，255,000个指标为`$27,250`，加请求费`$4,396.40`，月合计`$31,646.40`。

高基数陷阱一算就清楚：一个指标若维度包含100个Pod × 3条路由 × 20个租户，就是6,000个序列，按首档单价每月**`$1,800`**。同样的数据用OTel发送，按带标签数据点的字节总量计费，增加Pod名这类标签时费用平缓上升，而不会因序列数跳档。结构化日志与指标设计见[结构化日志与指标实战设计](/zh/posts/structured-logging-and-metrics-design/)。

**EMF（Embedded Metric Format）**在日志事件中嵌入`_aws`块，CloudWatch从中提取指标。只需`logs:PutLogEvents`权限，不需要`cloudwatch:PutMetricData`。投递异步且至少一次，偶尔可能出现重复指标值；单个事件最多定义100个指标，时间戳须在14天内和未来2小时以内。费用是**日志采集与存储加上按维度组合计的自定义指标**（Cost Explorer中的`MetricStorage:AWS/Logs-EMF`）。Essentials不支持EMF。指标筛选（`MetricStorage:AWS/CloudWatchLogs`）结构相同，每日志组最多100个。

```json
{
  "_aws": {
    "Timestamp": 1798765200000,
    "CloudWatchMetrics": [
      {
        "Namespace": "OrdersApi",
        "Dimensions": [["Service", "Env", "Route"]],
        "Metrics": [{ "Name": "RequestLatency", "Unit": "Milliseconds", "StorageResolution": 60 }]
      }
    ]
  },
  "Service": "orders-api",
  "Env": "prod",
  "Route": "POST /orders",
  "RequestLatency": 142
}
```

示例的关键是**没有**把`requestId`或`userId`放进维度。一旦放入，维度组合数就随请求数增长。EMF提取失败的事件可在`AWS/Logs`命名空间的指标中看到。

### 3.3 OTel指标 —— 按GB计费，与序列数无关，含15个月存储

OTel指标按**未压缩OTLP负载大小**每GB `$0.50`计费，**含15个月存储**，没有序列数、API调用或单独存储费。每个数据点最多150个标签。带10到15个属性的典型数据点约**300到600字节**，100万个数据点约0.3到0.6 GB。同等量通常比Classic自定义指标便宜，但**导出间隔减半，量差不多翻倍**，所以60秒是基准。

- 端点：`https://monitoring.{region}.amazonaws.com/v1/metrics`（例如首尔`monitoring.ap-northeast-2.amazonaws.com`）
- 认证：AWS SigV4（服务名`monitoring`，需要`cloudwatch:PutMetricData`）或Bearer令牌。无公网的VPC使用接口端点`com.amazonaws.{region}.monitoring`。
- 首批数据通常在1到2分钟后出现在Query Studio。直方图原生存储，不用`_bucket`、`le`，直接用指标名调用`histogram_quantile`。
- 查询：控制台（Query Studio、看板）的PromQL免费，**PromQL API每扫描100万个样本`$0.01`**。样本是某一时刻某个序列的一个值。**PromQL告警除基础告警费外，每次评估都按扫描样本计费。**
- **供货指标增强**：把EC2、RDS、ELB等AWS指标转成OTel格式，附加资源标签和账户元数据，用PromQL一起查询，同样`$0.50`/GB。标签越多字节越大。
- EKS的Container Insights OTel采集为30秒粒度、最多150个标签，`$0.08`/GB，无API、存储、序列费。EKS侧见[AWS EKS实战设计](/zh/posts/aws-eks-auto-mode-pod-identity-access-entries-design/)。

```yaml
receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 0.0.0.0:4317
      http:
        endpoint: 0.0.0.0:4318
processors:
  batch:
    send_batch_size: 200
    timeout: 10s
exporters:
  otlphttp:
    metrics_endpoint: https://monitoring.ap-northeast-2.amazonaws.com/v1/metrics
    auth:
      authenticator: sigv4auth
extensions:
  sigv4auth:
    service: monitoring
    region: ap-northeast-2
service:
  extensions: [sigv4auth]
  pipelines:
    metrics:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlphttp]
```

`sigv4auth`认证器由OpenTelemetry Collector的AWS认证组件（`awsauth`）提供。从Spring Boot与Micrometer发送时，注册OTLP registry并把`management.otlp.metrics.export.url`指向同一端点，认证沿用默认AWS凭证链。链路部分见[OpenTelemetry分布式追踪实战设计](/zh/posts/opentelemetry-distributed-tracing-design/)。

```promql
# 按路由的每秒请求数
sum by (route) (rate(http_server_request_duration_seconds_count[5m]))

# p95延迟：原生直方图，不需要 _bucket 和 le
histogram_quantile(0.95, sum by (service) (rate(http_server_request_duration_seconds[5m])))

# 5xx比例
sum(rate(http_server_request_duration_seconds_count{http_response_status_code=~"5.."}[5m]))
  / sum(rate(http_server_request_duration_seconds_count[5m]))
```

### 3.4 Metric Streams —— 把指标推出去

把指标实时送到CloudWatch之外（数据湖、观测工具）的功能。推向Firehose传输流，格式可选**JSON、OpenTelemetry 1.0.0、OpenTelemetry 0.7.0**。0.7.0与1.0.0的属性编码不同（`StringKeyValue`对`KeyValue`），切换时解析器要重建。

- 每条流最多**1,000个筛选器**，不能混用`Include`与`Exclude`。创建后新出现且符合筛选条件的指标会自动纳入。流数量与更新次数没有限制。
- 总是发送`Minimum`、`Maximum`、`SampleCount`、`Sum`四项统计。每条流最多为100个指标各配20个额外统计，每5个统计按一次额外指标更新计费。OTel格式只允许`p90`、`p99`等百分位。
- 费用为**每1,000次指标更新`$0.003`**，另加Firehose费用（采集、可选Parquet转换、跨区域传输）。每分钟10,000次更新即每月4.32亿次，`$1,296`。
- 实践中查询与告警应在CloudWatch内用OTel指标完成，Metric Streams主要作为向外部存储的实时复制。

```bash
aws cloudwatch put-metric-stream \
  --name prod-ec2-metrics \
  --firehose-arn arn:aws:firehose:ap-northeast-2:111122223333:deliverystream/obs-metrics \
  --role-arn arn:aws:iam::111122223333:role/CWStreamRole \
  --output-format opentelemetry1.0 \
  --include-filters Namespace=AWS/EC2
```

### 3.5 指标路径选择流程图

```mermaid
flowchart TB
  Q{"新工作负载用 PromQL 吗"} -->|"是"| O["OTel 指标 (OTLP)"]
  Q -->|"否"| Q2{"把 AWS 指标送出云外吗"}
  Q2 -->|"是"| MS["Metric Streams + Firehose"]
  Q2 -->|"否"| Q3{"从日志提取指标吗"}
  Q3 -->|"是"| EMF["EMF (Standard 类)"]
  Q3 -->|"否"| CL["Classic PutMetricData"]
```

## 4. 告警 —— M-of-N、缺失数据、挂钟窗口与预热、复合告警、异常检测

### 4.1 评估设置 —— Period、Evaluation Periods、Datapoints to Alarm

告警每个`Period`生成一个数据点，最近**Evaluation Periods（N）**个中有**Datapoints to Alarm（M）**个超过阈值就进入`ALARM`。M与N不同即**M-of-N**告警，超阈的数据点不必连续。`Period`1分钟、N 5、M 3时，5分钟窗口内任意3分钟超阈就会触发。

| 设置 | 含义 |
|---|---|
| Period | 单个数据点的长度。高分辨率为10、20、30秒，标准从60秒起 |
| Evaluation Periods（N） | 评估的最近数据点个数 |
| Datapoints to Alarm（M） | 其中必须超阈的个数，不必连续 |
| 评估区间 | Period × N |
| 高分辨率费用 | Period小于60秒时每告警指标`$0.30`（标准`$0.10`） |

M-of-N是滤掉瞬时尖峰和单次缺失最便宜的方法。5分钟内3次有2次超阈才告警，部署后一次跳变或一次采集失败就不会叫醒值班。降到10秒分辨率检测更快但费用是三倍，而且高分辨率告警不能用挂钟窗口。

### 4.2 缺失数据 —— 默认`missing`造成的静默失败

监控中断或指标本身间歇上报时，告警用四种方式之一解释缺失。默认是`missing`。

| 设置 | 如何处理缺失 | 适用指标 |
|---|---|---|
| `missing`（默认） | 评估区间全部缺失时进入`INSUFFICIENT_DATA` | 看状态的告警。AWS推荐用于EC2指标告警 |
| `notBreaching` | 视为正常（阈值内） | 仅在出错时上报的指标（如DynamoDB `ThrottledRequests`） |
| `breaching` | 视为超阈 | 必须持续上报的指标；沉默即故障，如回滚告警 |
| `ignore` | 保持当前告警状态 | `AWS/DynamoDB`命名空间告警的默认值 |

理解机制就看得出陷阱。默认的滑动窗口告警会从比N个**更宽的评估区间**取数据，用后面的真实数据填补缺失；区间内真实数据不少于N个时，缺失设置不生效，只做最小填补。另外，最旧的超阈点已够M个周期老、其后全是超阈或缺失时，即使真实数据不足M个也会进入`ALARM`。指标刚停止后最后窗口会被重复评估并再次触发，缩短Period可缓解。像EC2这种健康时偶尔缺点的指标，AWS也建议用`missing`且只在`ALARM`时动作。

2026年8到9月新增**预热期**（`WarmUpConfiguration`）。在CI/CD里同时创建新服务和告警时，缺少数据会立即按缺失设置评估并误报。指定1到2,880分钟（2天）后，期间告警保持`INSUFFICIENT_DATA`、评估状态为`IN_WARM_UP`，不执行动作。默认在评估窗口填满数据时提前结束预热；把`OnlyStartEvaluatingAfterWarmUpPeriodEnds`设为`true`则等满时长。指标告警与日志告警都可用，不另收费。

```bash
aws cloudwatch put-metric-alarm \
  --alarm-name orders-5xx-high \
  --namespace OrdersApi --metric-name Http5xx --statistic Sum \
  --period 60 --evaluation-periods 5 --datapoints-to-alarm 3 \
  --threshold 10 --comparison-operator GreaterThanThreshold \
  --treat-missing-data breaching \
  --warm-up-configuration '{"WarmUpPeriodDurationInMinutes":60,"OnlyStartEvaluatingAfterWarmUpPeriodEnds":false}' \
  --alarm-actions arn:aws:sns:ap-northeast-2:111122223333:ops-alerts
```

### 4.3 滑动窗口与挂钟窗口（2026年7至8月）

`PutMetricAlarm`的`EvaluationWindow`选择评估窗口的边界。默认`SlidingWindow`；2026年7月（What's New为8月7日）新增`WallClockWindow`，按**日历边界**切分：整点、零点、ISO周起点（周一00:00）。时区可用IANA标识（`Asia/Seoul`、`America/New_York`）或5分钟倍数的UTC偏移指定，默认UTC；IANA时区自动处理夏令时。

| 项目 | SlidingWindow（默认） | WallClockWindow |
|---|---|---|
| 窗口边界 | 每次评估向前滚动 | 对齐1分钟、5分钟、1小时、1天、1周边界 |
| 粒度限制 | 无 | 仅1分、5分、1小时、1天、1周。不支持高分辨率、复合、PromQL告警 |
| 检测时机 | 超阈即触发 | 该周期**结束后**才反映 |
| 适用场景 | 延迟、性能、自动扩缩容 | 每日备份、批处理、周报、合规 |

例如每晚备份告警若用滑动窗口，备份每晚晚30分钟时24小时窗口会出现空档而误报`ALARM`。挂钟窗口每天独立评估，误报消失。由于周期结束才有值，文档建议**不要用于自动扩缩容**。评估频率本身不变（1小时窗口仍每分钟评估，看最近结束的整点）。Metrics Insights告警受3小时上限约束，用挂钟窗口时会少一个评估周期。

### 4.4 复合告警 —— AND、OR、NOT、AT_LEAST

复合告警用布尔表达式组合其他告警的状态，形成服务级健康信号。表达式可用`ALARM()`、`OK()`、`INSUFFICIENT_DATA()`、`TRUE`、`FALSE`，运算符`AND`、`OR`、`NOT`，以及2025年11月11日新增的**`AT_LEAST`**函数：`AT_LEAST(M, STATE_CONDITION, (alarm1, alarm2, ...))`，M可为个数或百分比（如`50%`），状态可为`ALARM`、`OK`、`INSUFFICIENT_DATA`或`NOT ...`。

- 一个复合告警最多监视**100个子告警**，一个告警最多被**150个复合告警**引用。表达式最多500个元素、10,240个字符。
- 子告警须在同一账户和区域，跨账户可观测性监控账户中的复合告警是例外。
- 复合告警只能执行四种动作：**SNS通知、调用Lambda、Systems Manager OpsCenter OpsItem、Incident Manager事件**。不能执行EC2或自动扩缩容动作。
- 降噪的常见做法是**子告警不配动作**，只在复合告警上配值班通知。费用为每个复合告警每月`$0.50`，子告警照常计费。AWS示例中4个标准告警加1个复合告警为`$0.40 + $0.50 = $0.90`。

```bash
aws cloudwatch put-composite-alarm \
  --alarm-name orders-service-down \
  --alarm-rule 'AT_LEAST(2, ALARM, (orders-az1-5xx, orders-az2-5xx, orders-az3-5xx)) AND NOT ALARM(deploy-in-progress)' \
  --alarm-actions arn:aws:sns:ap-northeast-2:111122223333:oncall-pager
```

上式表示3个可用区中至少2个的5xx告警触发、且不在部署中时，才判定为服务故障。按团队聚合通知以及基于SLO的多窗口多燃烧率告警，见[SLO与告警实战设计](/zh/posts/slo-alerting-burn-rate-alertmanager-design/)。

### 4.5 异常检测 —— 两周训练与带宽度

难以设定静态阈值的指标可用**异常检测**。CloudWatch从历史数据学习按小时、按星期的模式，画出"正常范围"带；数值超出带上、带下或带外时告警。

- 训练使用最近**两周**数据，数据不足两周也可启用。已有模型的带最多15分钟出现，新模型最多**3小时**，随训练逐步变准。
- 带宽是`ANOMALY_DETECTION_BAND(m1, 2)`的第二个参数（标准差倍数），默认2，可带小数。模型按指标和统计量（如`Average`）分别建立。
- 异常检测告警的Period必须**至少1分钟**。可把部署、故障、假期等时段排除在训练之外，并可为夏令时设定模型时区。
- 水平突然变化后模型需数小时适应，期间可能误报，可放宽带宽或事后排除该时段。
- 计费为指标本身加上下带共三个指标，即标准告警**3份`$0.30`**。

```bash
aws cloudwatch put-anomaly-detector --single-metric-anomaly-detector \
  '{"Namespace":"OrdersApi","MetricName":"RequestLatency","Stat":"p95"}'

aws cloudwatch put-metric-alarm --alarm-name orders-latency-anomaly \
  --comparison-operator LessThanLowerOrGreaterThanUpperThreshold \
  --evaluation-periods 2 --datapoints-to-alarm 2 --threshold-metric-id ad1 \
  --metrics '[
    {"Id":"m1","MetricStat":{"Metric":{"Namespace":"OrdersApi","MetricName":"RequestLatency"},"Period":300,"Stat":"p95"},"ReturnData":true},
    {"Id":"ad1","Expression":"ANOMALY_DETECTION_BAND(m1, 3)","ReturnData":true}
  ]' \
  --alarm-actions arn:aws:sns:ap-northeast-2:111122223333:ops-alerts
```

### 4.6 告警费用与设计流程图

| 告警类型 | 费用（us-east-1，月） |
|---|---|
| 标准分辨率指标告警 | 每告警指标`$0.10` |
| 高分辨率（小于60秒） | 每告警指标`$0.30` |
| 复合告警 | 每个告警`$0.50` |
| 异常检测告警 | 按3个指标计（标准`$0.30`） |
| 日志查询告警 | 基础告警费 + 扫描`$0.005`/GB |
| PromQL告警 | 基础告警费 + 每100万扫描样本`$0.01` |
| Metrics Insights告警 | 基础告警费 + 分析的每个指标 |
| 免费额度 | 10个标准告警指标（仅直接列出指标的告警） |

```mermaid
flowchart TB
  A["已有指标"] --> B{"阈值已知吗"}
  B -->|"是"| C{"日历边界重要吗"}
  C -->|"是"| D["WallClockWindow + 缺失设置"]
  C -->|"否"| E["M-of-N + TreatMissingData"]
  B -->|"否"| F["异常检测带"]
  E --> G{"合并告警降噪吗"}
  F --> G
  D --> G
  G -->|"是"| H["复合告警 (AT_LEAST·NOT)"]
  G -->|"否"| I["单个告警 → SNS"]
  H --> J["SNS → 值班"]
```

## 5. 应用可观测性 —— Transaction Search、Application Signals、CloudWatch Omni

### 5.1 Transaction Search —— 把所有跨度当作日志

Transaction Search把发往X-Ray的**所有跨度**以结构化日志（OTel语义约定、W3C追踪ID）写入`aws/spans`日志组。把头部采样设为100%，所有请求的跨度都会保留；因为跨度是日志，所以跨度属性和事件都能用Logs Insights搜索聚合。单条链路最多可视化**10,000个跨度**。

- 索引：采集跨度的**1%免费**索引为X-Ray追踪摘要，超出部分每100万个索引跨度`$0.75`。用`aws xray update-indexing-rule --name "Default" --rule '{"Probabilistic": {"DesiredSamplingPercentage": 5}}'`（账户级规则）提高比例。
- 采集费用：跨度数据`$0.35`/GB（前10 TB），接下来20 TB `$0.20`/GB，超过30 TB `$0.15`/GB。以跨度形式采集的日志不收日志采集费。免费试用为每账户3个月或100 GB、100万索引跨度，以先到者为准。
- OTLP追踪端点为`https://xray.{region}.amazonaws.com/v1/traces`。每请求10,000个跨度，未压缩请求最大20 MB（部分区域5 MB），跨度时间须在2小时内和14天内。
- `aws/spans`支持指标筛选、订阅、日志异常检测、Contributor Insights，但不能用`PutLogEvents`直接写入跨度，也不能加工或 enrich 跨度数据。
- 启用后跨度出现在搜索中需**约10分钟**。`aws/spans`默认加密；客户托管KMS密钥只在日志组尚不存在时自动应用，已存在则需在启用后关联。

### 5.2 Application Signals —— 黄金指标与SLO

Application Signals通过CloudWatch Agent或ADOT自动插桩，生成服务的黄金指标（延迟、错误、吞吐、饱和度）、依赖图和SLO。基于跨度的模式与基于信号（请求与SLO）的模式计费不同。

| 项目 | 费用（us-east-1） |
|---|---|
| Application Signals（黄金指标、SLO） | 每100万信号：前1亿`$1.50`，接下来9亿`$0.75`，超过10亿`$0.30` |
| 含Transaction Search模式（全部跨度） | 跨度`$0.35`/GB起（阶梯） |
| SLO信号 | 每个SLO每个SLI周期2个信号（1分钟SLO每分钟2个） |
| 默认X-Ray采样 | 启用时为5% |
| 免费试用 | 3个月或100 GB、1亿信号 |

估算SLO费用时别忘了每个SLO是**每个SLI周期2个**信号。10个1分钟SLI的SLO仅SLO一项就产生`10 × 2 × 43,800 / 1 = 876,000`个信号/月。AWS示例（每分钟25,000次入站加2次出站依赖，共32.85亿信号）仅信号费就是`$1,510.84`。

### 5.3 CloudWatch Omni —— 控制台外的AI可观测环境（2026年9月23日正式可用）

**CloudWatch Omni**是CloudWatch的演进，是同时观测应用与AI智能体的AI驱动环境。基于OpenTelemetry，提供两种界面。

- **独立Web UI**：通过组织专属URL打开，用SSO登录。运行在AWS管理控制台之外，无需控制台。
- **IDE扩展**：面向VS Code、Cursor、Kiro的免费扩展。可在本地对智能体插桩、调试和评估，**本地模式不需要AWS账户**（模型凭证另计）。连接云端后可并排查看本地链路与生产链路。

功能上：①用空间把多个AWS账户、区域以及其他云（Azure、GCP）的遥测集中到一处，数据保存在所选区域；②自动发现服务、依赖拓扑和黄金指标（RED）；③可用对话、自然语言、点选或Agent Toolkit for AWS查询；④根因调查由**AWS DevOps Agent**协助；⑤智能体可观测提供评估驱动（eval-driven）工作流，支持LangGraph、CrewAI、OpenAI Agents SDK、Vercel AI SDK、Strands，内置**17个评估器**（正确性、连贯性、检索质量、工具选择等），支持提示版本对比、从生产流量构建数据集、实验和回归检测。

区域最初为us-east-1、us-west-2、eu-west-1三个，**2026年10月19日新增8个**，目前共12个（包括俄亥俄、加拿大中部、圣保罗、孟买、新加坡、悉尼、东京、法兰克福、伦敦）。**目前没有首尔区域。** 其他区域的遥测可集中到支持区域的空间。Observations为预览，在以上12个区域可用。

采集与存储沿用CloudWatch标准费率，仅分析产生额外费用。

| 维度 | 费用 |
|---|---|
| 采集 | 沿用标准CloudWatch费率：应用日志`$0.50`/GB，OTel指标`$0.50`/GB，跨度`$0.35`/GB起，供货日志阶梯 |
| 存储 | 按压缩字节；启用Intelligent Tiering为`$0.030`、`$0.018`、`$0.006`/GB-月 |
| 日志与链路查询 | `$0.005`/GB扫描。每月**日志加跨度采集量的5倍**以内免费 |
| PromQL | Omni UI免费，API每100万样本`$0.01` |
| 看板、告警、调查智能体 | 配额内包含 |
| 智能体评估 | 按Amazon Bedrock AgentCore Evaluations计费 |
| 免费试用 | 30天`$1,000`额度，仅用于OTLP采集，每组织最多10个账户 |

查询免费额度按**付款账户下所有账户的日志与跨度采集量合计**乘5计算，指标和集中化副本不计入。10 TB日志加2 TB跨度时，每月最多60 TB查询免费。AWS示例（应用日志3 TB + OTel指标1 TB + 跨度1 TB，保存1个月）为`$1,500 + $500 + $350 + $18 + $25 = $2,393`。

### 5.4 何时用什么

| 需求 | 工具 |
|---|---|
| 像查日志一样搜索所有跨度，查看最多1万跨度的链路 | Transaction Search（`aws/spans`） |
| 自动获得服务黄金指标、SLO与依赖图 | Application Signals |
| 用拓扑、对话和评估一起观测应用与智能体 | CloudWatch Omni |
| 给智能体回答质量打分并检测回归 | Omni评估器（另计AgentCore Evaluations） |

```mermaid
sequenceDiagram
  participant App as OTel SDK 或 Collector
  participant CW as CloudWatch
  participant TS as Transaction Search 与 Signals
  participant OM as CloudWatch Omni
  App->>CW: OTLP metrics /v1/metrics
  App->>CW: OTLP logs
  App->>TS: OTLP traces (X-Ray 端点)
  TS->>CW: 写入 aws/spans 日志组
  CW->>OM: 同一份遥测 (不复制)
  OM->>OM: 拓扑、黄金指标、评估
  OM-->>App: 调查结果与评估分数
```

## 6. 反模式、诊断命令、排障与检查清单

### 6.1 2026年常见反模式

- **把Essentials一刀切用在业务日志上**：缺少指标筛选、订阅筛选、字段索引、Live Tail、EMF，做不了告警，且类不可回退。只用于事后调查和调试日志。
- **日志组没有保留策略**：默认永不过期。在创建代码里设置，并用账户策略兜底。
- **没有索引就用`filter`扫数十TB**：为20个等值字段建索引并用`filterIndex`查询。`filter`会全量扫描没有索引的组。
- **期待历史日志也被索引**：只有策略创建后采集的数据，且只保留30天。
- **字段名大小写不对**：索引了`requestId`而日志里是`RequestId`就毫无效果。
- **把请求ID、用户ID放进Classic维度**：每个维度组合每月`$0.30`，费用爆炸。即使用OTel也要控制标签基数。
- **只信`$0.01/M`的正文写`PutMetricData`单价**：Price List API和计算示例都是每1,000次`$0.01`。以Price List为准。
- **期待Essentials支持EMF和指标筛选**：不支持。EMF同时收日志采集与存储和按维度组合计的自定义指标。
- **错误类指标用默认`missing`**：没数据时停在`INSUFFICIENT_DATA`，不会通知。事件类指标应用`notBreaching`。
- **新服务告警没有预热**：部署后因缺失数据立刻误报。把`WarmUpConfiguration`写进CI/CD模板。
- **以为PromQL告警像控制台一样免费**：每次评估都产生扫描样本费。免费的只有控制台与看板查询。
- **启用Transaction Search后不管索引比例**：超过1%的索引每100万跨度`$0.75`，采集`$0.35`/GB起。要结合100%头部采样一起算费用。

### 6.2 诊断命令

```bash
# 一眼查看日志类、保留期与存储量
aws logs describe-log-groups \
  --query 'logGroups[].[logGroupName,logGroupClass,retentionInDays,storedBytes]' --output table

# 账户策略与存储层
aws logs describe-account-policies --policy-type RETENTION_POLICY
aws logs describe-index-policies --log-group-identifiers /app/orders
aws logs get-storage-tier-policy

# 告警状态与历史
aws cloudwatch describe-alarms --state-value ALARM \
  --query 'MetricAlarms[].[AlarmName,StateReason]' --output table
aws cloudwatch describe-alarm-history --alarm-name orders-5xx-high \
  --history-item-type StateUpdate --max-items 10

# Transaction Search索引规则
aws xray get-indexing-rules

# 最近一次Logs Insights查询实际包含的日志组
aws logs list-log-groups-for-query --query-id "$QUERY_ID"
```

### 6.3 按症状排障

| 症状 | 原因 | 处理 |
|---|---|---|
| Essentials组里`GetLogEvents`失败 | 该类不支持此API | 用Logs Insights QL、PPL、SQL查询 |
| Essentials里建不了指标筛选 | 功能不支持 | 迁到新的Standard组，或在应用里直接用OTel、EMF发布 |
| 建了索引却查不到`filterIndex`结果 | 数据早于策略、大小写不符、Essentials | 只有策略后采集的数据才索引。核对字段名与类 |
| `filterIndex`漏掉部分日志组 | 单次查询15,000组上限 | 缩到5个前缀或拆分查询，用`ListLogGroupsForQuery`确认 |
| 保留期与账户策略不一致 | 账户策略覆盖组设置，生效延迟24小时 | 先用`dryRun`预览，查`retentionPolicyName` |
| 存储费高于预期 | 未开Intelligent Tiering，查询反复把数据提回Standard | `put-storage-tier-policy`，看`StoredBytes`的`StorageType` |
| 告警一直`INSUFFICIENT_DATA` | 缺失加默认`missing`，或正在预热 | 调整`TreatMissingData`，确认评估状态`IN_WARM_UP` |
| 告警触发太晚 | `WallClockWindow`周期结束才反映 | 实时检测与自动扩缩容用滑动窗口 |
| 复合告警不触发 | 不在同一区域或账户、子告警状态、`AT_LEAST`语法 | 确认同账户同区域，检查`AT_LEAST(M, ALARM, (...))` |
| 异常检测告警在突增后持续触发 | 模型适配需数小时，新带最多3小时 | 设置排除时段，调整带宽 |
| 自定义指标费用很高 | 维度组合爆炸 | 削减维度或迁移到OTel，在Cost Explorer查`MetricMonitorUsage` |
| EMF指标看不到 | Essentials、单事件超100个指标、时间戳越界 | 确认Standard、检查负载与`AWS/Logs`失败指标 |
| 启用Transaction Search后没有跨度 | 启用后需等10分钟、索引比例为0 | 10分钟后重查，检查`aws/spans`与索引规则 |

### 6.4 12项生产检查清单

- [ ] 每个日志组都有带依据的类（Standard、Essentials、Delivery）并固定在IaC中
- [ ] 创建时设置保留期，并用`dryRun`审阅后应用了账户级保留策略
- [ ] 每个区域都启用了Intelligent Tiering以降低30天、90天未访问数据的存储单价
- [ ] 常用过滤字段已放进不超过20个字段的索引策略（或账户策略）
- [ ] 查询使用`filterIndex`、缩窄时间范围、`limit any`，并用`estimate`核对扫描量
- [ ] 需要S3 Tables时确认了数据源关联、Lake Formation `SELECT`与KMS密钥策略
- [ ] 新工作负载走OTel（OTLP、PromQL），并把Classic指标数与请求数纳入预算
- [ ] 使用EMF或指标筛选的日志组是Standard类
- [ ] 每个告警都写明`TreatMissingData`、`WarmUpConfiguration`与M-of-N
- [ ] 日、周批处理告警设置了`WallClockWindow`与时区
- [ ] 用复合告警（`AT_LEAST`、`NOT`）按服务聚合值班通知，子告警不配动作
- [ ] 上线前用成本测算确认了Transaction Search索引比例、采样以及Application Signals、Omni的引入

### 6.5 结语

2026年的CloudWatch从"收集日志、用指标告警"走向"按数据源管理日志，在开放标准指标与跨度上叠加告警和AI调查"。变化看似很多，实践顺序却很简单：先把日志组的类与保留期钉在IaC里，用索引和扫描范围控制查询成本，新指标走OTel，给告警配上缺失处理、预热和复合规则。之后在算得清成本的地方再加Transaction Search与Omni即可。
