---
layout: post
title: "AWS SQS与SNS实战设计：公平队列、1MiB消息、FIFO高并发、DLQ重驱与订阅过滤"
summary: "从 SQS 公平队列、1MiB 消息、FIFO 高吞吐与去重、DLQ 重驱，到 SNS 扇出、过滤与首尔价格，均按官方文档整理。"
image: /img/og/aws-sqs-sns-fifo-dlq-deduplication-fanout-design-zh.png
image_alt: "AWS SQS与SNS实战设计：公平队列、1MiB消息、FIFO高并发、DLQ重驱与订阅过滤"
category: 开发
lang: zh
ref: aws-sqs-sns-fifo-dlq-deduplication-fanout-design
permalink: /zh/posts/aws-sqs-sns-fifo-dlq-deduplication-fanout-design/
---

<dl class="facts">
  <div><dt>最大载荷</dt><dd>1<small>MiB</small></dd></div>
  <div><dt>去重窗口</dt><dd>5<small>分钟</small></dd></div>
  <div><dt>公平队列单价</dt><dd>$0.10</dd></div>
  <div><dt>首尔 FIFO 上限</dt><dd class="long">2,400<small>TPS</small></dd></div>
</dl>

消息队列的故障，很多并不是吞吐不够，而是 **默认值和使用前提彼此错位**。建了 FIFO 队列，却卡在首尔区域 2,400 TPS 的高吞吐上限；一条共享的 Standard 队列里某个租户流量暴涨，其他租户的 dwell time 随之飙升；挂了 DLQ，但保留期比源队列短，消息还没排查就消失了；为了绕过 256 KiB 上限去接 S3 客户端库，却不知道 2025 年以后默认上限已经升到 1 MiB。

2025 年到 2026 年，Amazon SQS 和 SNS 改动不少。SQS 新增了 **公平队列**(2025-07-21)和 **1 MiB 消息**(2025-08-04)；SNS 新增了 **FIFO 高吞吐模式**(2025-01-21)、**Standard 主题的公平队列联动**(2025-07-31)、**三种新过滤运算符**(2025-07-31)以及 **1 MiB 消息的按需开启**(2026-09-18)。其间，SNS Message Data Protection 对新增客户关闭(2026-04-30)，EventBridge 也开始支持 1 MiB 事件(2026-01-29)。

本文按生产设计的顺序整理，核对的是 2026 年 12 月底到 2027 年 1 月初的官方文档(`docs.aws.amazon.com/sqs/`、`sns/`、AWS General Reference、价格页面、AWS 价目表文件 SQS 2026-12-10 与 SNS 2026-12-15、What's New)。美元金额按价目表直接比较首尔(`ap-northeast-2`)和 `us-east-1`，两份文档数字不一致的地方两者都列出。

1. 2025–2026 年的变化与选型 — SQS Standard、FIFO、公平队列，SNS Standard、FIFO
2. SQS 公平队列 — 检测吵闹租户，优先投递安静租户，SNS Standard 主题联动
3. FIFO 高吞吐、去重与分区 — 各区域 TPS、5 分钟去重窗口、SNS FIFO
4. 1 MiB 载荷 — SQS、SNS、EventBridge 的条件各不相同与分块计费
5. Visibility Timeout、DLQ、重驱与 Lambda 事件源映射
6. SNS 扇出、过滤策略、价格、排障与 12 项检查清单

## 1. 2025–2026 年的变化与选型

### 1.1 2025–2026 年变更时间线

| 日期 · 服务 | 变更与实际意义 |
|---|---|
| 2025-01-21 SNS | FIFO 主题高吞吐模式 `FifoThroughputScope=MessageGroup`。默认每组 300 MPS、每主题 3,000 MPS(或 20 MB/s) |
| 2025-07-17 SNS | 扩展跨区域投递：支持可选区域之间的 SQS、Lambda 投递，以及默认区域到可选区域的 Lambda 投递 |
| 2025-07-21 SQS | 公平队列发布。Standard 队列消息带上 `MessageGroupId` 后，SQS 能识别吵闹租户并优先处理安静租户 |
| 2025-07-31 SNS | Standard 主题的 `MessageGroupId` 激活已订阅 SQS Standard 队列的公平队列。同日新增 wildcard、anything-but wildcard、anything-but prefix 过滤运算符 |
| 2025-08-04 SQS | 最大消息大小从 256 KiB 提升到 1 MiB，Standard 与 FIFO 均适用，Lambda 事件源映射(ESM)同样支持 1 MiB |
| 2026-01-29 EventBridge | 事件总线最大载荷从 256 KB 提升到 1 MB |
| 2026-04-30 SNS | Message Data Protection 对新增客户关闭。现有策略继续可用，官方替代方案是 Lambda + Amazon Bedrock Guardrails |
| 2026-09-18 SNS | 主题属性 `MaximumMessageSize` 按需开启，最高 1 MiB。超过 256 KiB 后订阅协议和订阅数量受限 |

### 1.2 怎么选

| 选项 | 核心特性与适用场景 |
|---|---|
| SQS Standard | 不保证顺序，吞吐几乎无上限。任务分发与缓冲的默认选择 |
| SQS Standard + 公平队列 | 在 Standard 队列上设置 `MessageGroupId`，保护各租户的 dwell time。不保证顺序 |
| SQS FIFO | 消息组内严格有序，5 分钟去重。默认每 API 操作 300 TPS，可开高吞吐模式 |
| SNS Standard 主题 | 把一个事件扇出到多个 SQS、Lambda、HTTP、SMS 端点。每个订阅可配置过滤与 DLQ |
| SNS FIFO 主题 | 只投递到 SQS 队列(可订阅 FIFO 或 Standard 队列)。保证顺序与去重。不能直接订阅邮件、SMS、HTTP |

先问三个问题：**需要顺序吗**(FIFO)、**多个租户共用一个队列吗**(公平队列)、**一个事件要发给多个消费者吗**(SNS 扇出)。三个答案都是"否"，那就用一条 Standard 队列，最简单也最便宜。

```mermaid
flowchart TB
  A["消息传递设计"] --> B{"需要严格顺序？"}
  B -->|"是"| C{"单组处理量大？"}
  C -->|"是"| D["SQS FIFO + 高吞吐模式"]
  C -->|"否"| E["SQS FIFO 默认模式"]
  B -->|"否"| F{"租户间延迟公平？"}
  F -->|"是"| G["SQS Standard + 公平队列"]
  F -->|"否"| H{"扇出给多个订阅者？"}
  H -->|"是"| I["SNS 主题 + 订阅过滤"]
  H -->|"否"| J["SQS Standard 单队列"]
```

## 2. SQS 公平队列 — 从 in-flight 分布识别吵闹租户

### 2.1 工作原理

公平队列会自动缓解这样一种问题：多个租户共用一条 Standard 队列，其中一个租户把队列堵住，导致其他租户的 **dwell time**(消息从入队到处理完成的停留时间)被拉长。生产者把租户标识放进 `MessageGroupId` 发送，SQS 持续观察处理中 **in-flight 状态** 的分布来识别吵闹租户，并优先投递其他租户的消息。

- **开启只靠一个属性：`MessageGroupId`。** 在所有 SQS Standard 队列中，带有 `MessageGroupId` 的消息自动获得公平性，消费者代码无需改动、不影响 API 延迟、没有吞吐限制。没有 `MessageGroupId` 的消息各自被视为独立租户，因此建议给所有消息都带上租户 ID(客户 ID、客户端应用 ID、请求类型)。
- **识别看两个指标。** ① 并发占比(concurrency share)：该租户的 in-flight 消息占队列整体的 **10% 以上，且自身 in-flight 至少 30 条**；② 处理时间占比(processing time share)：该租户最近占消费者处理总时间的比例 **超过 10%**。命中任意一个即标记为吵闹租户；由于是分布式系统，阈值只是近似值。
- **只改变投递顺序。** 吵闹租户的消息不会被丢弃或限流。有安静租户的消息在等待时优先投递它们；没有时吵闹租户的消息照常投递。同时存在多个吵闹租户时，in-flight 最少的优先。
- **解除条件** 是该租户的积压已全部消费，或 **连续 5 分钟没有任何 in-flight 消息**。
- **没有按租户的消费速率限制。** 租户数量也没有上限，吞吐与 Standard 队列一样几乎无上限。所以"公平"并不是给每个租户分配保证额度，而是保护安静租户的延迟。
- **并发太低时识别会变弱。** in-flight 数量不足以触发并发占比阈值时，只能靠处理时间占比检测，因此消费者集群的并发要足够大。使用 Lambda ESM 时，in-flight 数量由函数并发和批大小共同决定，需要一起评估。

```mermaid
flowchart TB
  P["写入租户 ID"] --> Q["SQS Standard 队列"]
  Q --> D{"检测吵闹租户"}
  D -->|">10% 且 30 条以上"| N["标记为吵闹组"]
  D -->|"处理时间 > 10%"| N
  D -->|"都未命中"| R["优先投递安静组"]
  N --> R
  R --> C["消费者无需改代码"]
```

### 2.2 SNS Standard 主题的公平队列

从 2025-07-31 起，向 SNS Standard 主题发布时也可以指定 `MessageGroupId`。该组 ID **只转发给已订阅的 SQS Standard 队列**，用于激活公平队列，不会被用于或发送到其他端点类型(HTTP、邮件、Lambda 等)。取值校验与 FIFO 主题相同(最多 128 个字符，字母数字及指定标点)。由于 SNS Standard 主题不保证顺序，这里的 `MessageGroupId` 只作为公平性标识，不是排序键。

### 2.3 监控与计费

公平队列会在普通队列指标之外单独发布 **安静组指标**。即使因为某个吵闹租户导致队列整体指标变差，quiet 组指标仍能看出安静租户是否受影响。

| 指标 | 含义 |
|---|---|
| `ApproximateNumberOfNoisyGroups` | 被判为吵闹的消息组数量 |
| `ApproximateNumberOfMessagesVisibleInQuietGroups` | 排除吵闹组后的可见消息数(真实积压) |
| `ApproximateNumberOfMessagesNotVisibleInQuietGroups` | 排除吵闹组后的 in-flight 消息数 |
| `ApproximateNumberOfMessagesDelayedInQuietGroups` | 排除吵闹组后的延迟消息数 |
| `ApproximateAgeOfOldestMessageInQuietGroups` | 排除吵闹组后最老消息的年龄 |

想找出是哪个租户造成的，用 CloudWatch Contributor Insights 查看前 N 个贡献者，比自定义高基数指标更省费用。

计费是 **Standard 请求费加公平队列请求费的双重计费**。发送、接收、删除、修改可见性这几类请求中，只要涉及至少一条带 `MessageGroupId` 的消息，就会在 Standard 费率之上再加公平队列费率(`$0.10`/100 万请求，首尔与弗吉尼亚相同)，其他 API 只按 Standard 计费。也就是说，一旦加上租户 ID，这条队列核心 API 的成本就上涨 25%(`$0.40 → $0.50`/100 万)。

```bash
aws sqs send-message \
  --queue-url https://sqs.ap-northeast-2.amazonaws.com/123456789012/events-queue \
  --message-body '{"eventId":"evt-1042","tenantId":"tenant-42"}' \
  --message-group-id tenant-42
```

```java
SqsClient sqs = SqsClient.builder().region(Region.AP_NORTHEAST_2).build();

// Standard 队列 + 公平队列：MessageGroupId = 租户 ID（不保证顺序）
sqs.sendMessage(SendMessageRequest.builder()
    .queueUrl(queueUrl)
    .messageBody(body)
    .messageGroupId("tenant-" + tenantId)
    .build());

// FIFO：消息组 ID + 去重 ID
sqs.sendMessage(SendMessageRequest.builder()
    .queueUrl(fifoQueueUrl)
    .messageBody(body)
    .messageGroupId("order-" + orderId)
    .messageDeduplicationId(eventId)
    .build());
```

## 3. FIFO 高吞吐、去重与分区

### 3.1 默认模式与高吞吐模式

FIFO 队列在默认模式下 **每个 API 操作(SendMessage、ReceiveMessage、DeleteMessage)300 TPS**，批量 10 条时相当于 3,000 条/秒。高吞吐模式需要改两个队列属性。

- `DeduplicationScope=messageGroup` — 去重范围从整个队列改为每个消息组。
- `FifoThroughputLimit=perMessageGroupId` — 吞吐配额从按队列改为按消息组 ID。

在控制台勾选 "Enable high throughput FIFO" 会同时设置两项。改动其中任意一项，队列就会退回普通吞吐，去重按指定的范围执行。SQS 把 FIFO 数据存放在内部 **分区** 中，用 `MessageGroupId` 的哈希决定分区。每个分区支持批量 3,000 条/秒(非批量 300 TPS)，流量接近分区上限时会自动增加分区直到区域配额，利用率低时也会减少。消息组 ID 越分散，并行度越高。

| 区域组 | 非批量 TPS | 批量消息/秒 |
|---|---|---|
| 弗吉尼亚 · 俄勒冈 · 爱尔兰 | 70,000 | 700,000 |
| 俄亥俄 · 法兰克福 | 19,000(General Reference 为 18,000) | 190,000(General Reference 为 180,000) |
| 孟买 · 新加坡 · 悉尼 · 东京 · 西班牙 | 9,000 | 90,000 |
| 伦敦 · 圣保罗 | 4,500 | 45,000 |
| 其余所有区域(含首尔) | 2,400 | 24,000 |

同一张表在两份官方文档里不一致。Developer Guide 的 SQS 消息配额页把俄亥俄和法兰克福写成 19,000 TPS、190,000 MPS，并把西班牙放进 9,000 一组；AWS General Reference 的服务配额表则写 18,000、180,000，且没有西班牙。**首尔(`ap-northeast-2`)在两份文档里都属于"其余区域"：2,400 TPS、24,000 MPS。** 在首尔规划高吞吐 FIFO 时，要先按这个数字核算流量和消息组数量。

使用批量 API 时，把相同 `MessageGroupId` 的消息放在同一批里，删除时把一次 `ReceiveMessage`(`MaxNumberOfMessages=10`)返回的 receipt handle 用 `DeleteMessageBatch` 一起提交，更利于利用分区。FIFO 队列的 in-flight 上限是每队列 **120,000 条**，达到上限不会报错，但可能影响处理，需要通过 AWS Support 申请提升。

### 3.2 去重 — 5 分钟窗口

| 项目 | 内容 |
|---|---|
| 去重窗口 | 5 分钟。窗口内用同一个 `MessageDeduplicationId` 再发，不会重复入队 |
| 显式 ID | 发送 `MessageDeduplicationId` 时以该值为准。重试也用同一个 ID，就不会重复也不破坏顺序 |
| 内容去重 | `ContentBasedDeduplication=true` 时对消息 **正文** 计算 SHA-256 哈希。消息属性不参与哈希 |
| 高吞吐范围 | `DeduplicationScope=messageGroup` 时每个组各有 5 分钟窗口，默认是整个队列一个窗口 |
| SNS FIFO | 发布时必须提供去重 ID，并原样传给订阅的 SQS FIFO 队列。内容去重同样不含属性，显式 ID 优先 |
| 配合过滤 | SNS FIFO 主题一旦启用消息过滤，投递语义变为最多一次(at-most-once) |

FIFO 的"恰好一次"处理是有条件的。同一消息组内，前一条消息被删除或可见性超时之前，下一条不可见；顺序只在组内保证。生产者在 5 分钟内用同一去重 ID 重试不会产生重复，但消费者在删除之前可见性超时到期，仍可能再次收到，所以应用层幂等依然要做。SNS FIFO 的 exactly-once 还需要同时满足：订阅的 SQS FIFO 队列存在且有权限、消费者在可见性超时内删除、没有过滤、没有网络中断。

### 3.3 SNS FIFO 的高吞吐与投递规则

SNS FIFO 主题默认 `FifoThroughputScope=Topic`，此时去重覆盖整个主题，吞吐为 **每主题 3,000 MPS 或 20 MB/s，先到者为准**。改成 `MessageGroup` 后去重按组计算，吞吐上限提升到区域账户配额。这个值一旦改过就无法回到 `Topic`，建议创建主题时就设定。

- **各区域发布上限(每账户)**：弗吉尼亚 30,000 MPS；俄勒冈、爱尔兰 9,000 MPS；俄亥俄、北加州、孟买、**首尔**、新加坡、悉尼、东京、法兰克福为 Standard 1,500 MPS、FIFO 3,000 MPS；其余区域为 Standard 300、FIFO 3,000 MPS。
- **每组上限为 300 MPS。** 即使用高吞吐模式，单个消息组也不能超过 300 MPS，所以提升吞吐要靠增加消息组 ID。
- **流量突增时可能短暂限流**，在主题扩容期间最长持续一个去重窗口。因此推荐创建主题时就开启 `MessageGroup`。
- **订阅队列也要一起开。** 高吞吐 SNS FIFO 主题下挂了 SQS FIFO 订阅时，建议这些队列也开启高吞吐模式。
- **投递目标**：SNS FIFO 主题可以投递到 SQS FIFO 队列(保持顺序和去重)以及 SQS Standard 队列(不保证顺序、可能重复)。邮件、SMS、移动推送、HTTP(S) 等客户自管端点订阅会直接报错，Lambda 必须经过 SQS 队列。
- **跨区域 FIFO** 由于区域间延迟，同一消息组内的吞吐可能下降。

```bash
aws sqs create-queue --queue-name orders.fifo \
  --attributes '{
    "FifoQueue":"true",
    "ContentBasedDeduplication":"false",
    "DeduplicationScope":"messageGroup",
    "FifoThroughputLimit":"perMessageGroupId",
    "VisibilityTimeout":"60",
    "MessageRetentionPeriod":"345600",
    "ReceiveMessageWaitTimeSeconds":"20"
  }'

aws sns create-topic --name order-events.fifo \
  --attributes FifoTopic=true,FifoThroughputScope=MessageGroup
```

## 4. 1 MiB 载荷 — 各服务条件不同

### 4.1 上限对比

| 服务 | 最大大小与条件 |
|---|---|
| SQS | 默认且最大 **1 MiB**(1,048,576 字节，含属性)，自 2025-08-04 起。更大时用 Extended Client 的 S3 指针，最高 2 GB(仅 Java、Python，且仅同步客户端) |
| SNS | 默认 256 KiB。要把 `MaximumMessageSize` 调到 1,024–1,048,576 字节才有 1 MiB。超过 256 KiB 时只允许 SQS、Firehose、Lambda 订阅，每主题订阅不超过 100 个 |
| EventBridge | 1 MiB(2026-01-29，部分新区域除外) |
| Lambda | 异步调用 1 MiB(含 SQS ESM)。同步调用上限 6 MB，整个 SQS 批量事件也不能超过 6 MB |

### 4.2 SQS 1 MiB — 默认值提高了

SQS 的 Standard 和 FIFO 队列最大消息大小都是 **1 MiB**，`MaximumMessageSize` 也可在 1,024–1,048,576 字节之间设置。大小限制不仅包括正文，还包括消息属性的名称、类型和值。一个批次(1–10 条)的 **总载荷也不能超过 1 MiB**，Lambda ESM 同样直接接收 1 MiB 载荷。AWS General Reference 的 SQS 配额表里还有一处写着 `Message Size 256 KB`，但 Developer Guide 的消息配额、`SendMessage` API 和价格页面都以 1 MiB 为准，应是该页面尚未更新。

- **计费陷阱**：SQS 请求按载荷 **每 64 KB 分块计 1 次请求**。一条 1 MiB 消息是 **16 次请求**，200 KB 是 4 次。256 KiB 时代 4 次请求的消息涨到 1 MiB 后变成 16 次，所以发送大载荷前要先算费用。
- **更大的消息**：SQS Extended Client Library(Java、Python)把正文放在 S3，只把引用发到 SQS，最高支持 2 GB。这个库只适用于同步客户端。
- 1 MiB 上限不是开关，而是自动应用到新建和已有队列。只有先前显式把 `MaximumMessageSize` 设成 256 KiB 的队列需要改回来。

```bash
aws sqs set-queue-attributes \
  --queue-url https://sqs.ap-northeast-2.amazonaws.com/123456789012/orders-queue \
  --attributes MaximumMessageSize=1048576
```

### 4.3 SNS 1 MiB — 按需开启及其代价

SNS 的默认上限仍是 **256 KiB**(262,144 字节)。要把主题属性 `MaximumMessageSize` 调到 1,024–1,048,576 字节才能接收 1 MiB。该功能自 2026-09-18 起在所有区域可用，超过 256 KiB 需要主题同时满足下列条件，违反任意一条都会返回 `InvalidParameter`。

| 条件 | 超过 256 KiB 时 |
|---|---|
| 订阅协议 | 仅 Amazon SQS、Amazon Data Firehose、AWS Lambda。不允许 HTTP(S)、邮件、SMS、移动推送 |
| 订阅数量 | 每主题 **不超过 100 个**。已有主题提升上限时也必须是 100 个以内且没有任何不支持的订阅 |
| 大小校验 | 正文与消息属性之和与 `MaximumMessageSize` 比较，超出返回 `InvalidParameter` |
| `PublishBatch` | 批内 **所有消息的合计大小** 与主题 `MaximumMessageSize` 比较，多条 1 MiB 消息不能放在同一批 |
| SQS 订阅 | 订阅的 SQS 队列自身的 `MaximumMessageSize` 不生效，**主题的 `MaximumMessageSize`** 才是实际上限 |
| Firehose 订阅 | Firehose 记录上限为 1,000 KiB(1,024,000 字节)且包含 SNS 元数据，有 Firehose 时主题上限要设得更低 |
| Lambda 订阅 | 异步调用上限 1 MiB，无需额外配置 |

- **计费陷阱**：SNS Standard 主题按发布数据 **每 64 KB 分块计 1 次请求**，发布 1 MiB 就是 16 次请求。FIFO 主题则把 1 KB 到最大 1 MiB 记为 **1 条消息(最低 1 KB)**，另外按 GB 收载荷费用。
- **更大的消息**：SNS Extended Client Library(Java)通过 S3 指针支持最高 2 GB，Standard 与 FIFO 主题都可用。

```bash
aws sns set-topic-attributes \
  --topic-arn arn:aws:sns:ap-northeast-2:123456789012:order-events \
  --attribute-name MaximumMessageSize \
  --attribute-value 1048576
```

### 4.4 内联 vs 声明检查 — 能放 1 MiB 不等于都要塞进去

| 方式 | 适用场景与成本 |
|---|---|
| 内联(≤1 MiB) | 简单，消费者无需改动。按 64 KB 分块计请求，消费者的内存和处理时间增加 |
| S3 指针(Extended Client，2 GB) | 超过 1 MiB、多个消费者复用同一份数据、需要审计和追溯。S3 存储与请求费用另计，仅同步客户端 |
| 压缩(gzip 等) | 在 1 MiB 里塞更多，但增加 CPU 开销，压缩率也不易预测 |
| 拆分数据 | 拆成小事件、自行管理顺序。复杂度最高 |

即使默认变成 1 MiB，当 **多个消费者读取同一份大载荷** 或审计、回放很重要时，声明检查(S3 指针)仍然更合适。把大载荷改为内联会让 Lambda 内存和执行时间一起上升，切换后要重新压测。

## 5. Visibility Timeout、DLQ、重驱与 Lambda ESM

### 5.1 可见性超时与长轮询

| 项目 | 默认值、范围与注意 |
|---|---|
| 可见性超时 | 默认 30 秒，0–12 小时。用 `ChangeMessageVisibility` 延长或缩短，设为 0 立即对其他消费者可见 |
| 心跳 | 处理时间长的任务定期延长。12 小时是硬上限 |
| 长轮询 | `WaitTimeSeconds` 1–20 秒。队列默认值由 `ReceiveMessageWaitTimeSeconds` 设定，0 即短轮询 |
| 消息保留 | 默认 4 天，60 秒–14 天 |
| 延迟投递 | `DelaySeconds` 0–15 分钟 |
| 批量 | 每次请求最多 10 条，整批 1 MiB |
| Standard in-flight | 约 120,000 条。达到上限时短轮询返回 `OverLimit` 错误，长轮询不报错但也不返回新消息 |
| FIFO in-flight | 每队列 120,000 条(不报错但可能影响处理，提升需联系 Support)。组级并行度看 `ApproximateNumberOfGroupsWithInflightMessages` |

短轮询只抽样部分服务器，即使没有消息也立刻返回空响应；长轮询查询全部服务器，最多等待 20 秒直到有消息。空响应同样计费，所以消费者经常空闲的服务应把 `ReceiveMessageWaitTimeSeconds=20` 当成默认值。把不想处理的消息用 `ChangeMessageVisibility` 设为 0 立即放回，也能减少重试等待。

### 5.2 DLQ 与重驱策略

| 项目 | 内容 |
|---|---|
| 账户、区域、类型 | DLQ 必须与源队列同账户、同区域、同类型。FIFO 源只能用 FIFO DLQ |
| `maxReceiveCount` | 1–1,000。接收这么多次仍未删除就转入 DLQ |
| Standard 重排 | `maxReceiveCount > 3` 时，接收 3 次及以上仍未删除的消息会被移到队尾。`ApproximateAgeOfOldestMessage` 之后反映未越过该阈值的下一条消息的年龄 |
| 保留陷阱(Standard) | 转入 DLQ 后 **保留原始入队时间戳**，DLQ 保留期比源队列短时会更早过期 |
| 保留陷阱(FIFO) | 转入 DLQ 时 **重置入队时间戳** |
| 顺序 | 官方文档提醒顺序敏感的 FIFO 不要使用 DLQ(可能打乱顺序) |
| `RedriveAllowPolicy` | 挂在 DLQ 上：`allowAll`(默认)、`byQueue`(最多 10 个源队列 ARN)、`denyAll` |
| DLQ 告警 | 自动转入不会出现在 `NumberOfMessagesSent`，应用 `ApproximateNumberOfMessagesVisible` 做告警 |
| 保留期建议 | DLQ 保留期要长于源队列，最好设为 14 天 |

### 5.3 DLQ 重驱 — 把消息搬回去的 API

| API | 作用 |
|---|---|
| `StartMessageMoveTask` | 从 DLQ 异步搬到目标队列。默认目标是源队列，同类型队列都可以 |
| `ListMessageMoveTasks` | 查询该 DLQ 最近最多 10 个任务 |
| `CancelMessageMoveTask` | 取消 `RUNNING` 状态的任务。已搬走的消息会留在目标队列 |
| 所需权限 | DLQ 需要 Receive、Delete、GetQueueAttributes、Start(取消还需 Cancel)，目标队列需要 SendMessage；加密队列需要 KMS Decrypt、GenerateDataKey |

单次重驱任务最长 **36 小时**，每账户最多 **100 个活动任务**，控制台自定义速度上限为 **500 条/秒**。迁移过程中不支持过滤或修改消息。被重驱的消息视为 **新消息**，保留期重新计算，并分配新的 `messageId` 和 `enqueueTime`。从 FIFO 队列到 FIFO DLQ 时，去重 ID 会被替换成原消息 ID，避免两条共用去重 ID 的独立消息在 DLQ 里被合并。重驱消息会与生产者新发的消息按到达顺序交错，依赖顺序的消费者要放慢速度逐步提升，并确认幂等性。

```bash
aws sqs start-message-move-task \
  --source-arn arn:aws:sqs:ap-northeast-2:123456789012:orders-dlq.fifo \
  --destination-arn arn:aws:sqs:ap-northeast-2:123456789012:orders.fifo \
  --max-number-of-messages-per-second 50

aws sqs list-message-move-tasks \
  --source-arn arn:aws:sqs:ap-northeast-2:123456789012:orders-dlq.fifo
```

### 5.4 Lambda ESM 与 SQS

| 设置 | 建议与限制 |
|---|---|
| 可见性超时 | 至少为函数超时的 **6 倍**。批处理窗口大于 0 时用 `6 × 超时 + 批处理窗口` |
| 函数超时 | 必须不大于队列可见性超时(创建或更新 ESM 时校验，只改函数超时则不校验) |
| `maxReceiveCount` | 建议至少为 5 |
| 批大小 | Standard 最高 10,000，FIFO 为 10(预置模式 10,000)。超过 10 条时批处理窗口至少 1 秒 |
| 批处理窗口 | 0–300 秒。FIFO 仅预置模式可用 |
| 部分批失败 | 用 `ReportBatchItemFailures` 只重试失败项。否则整批重新可见 |
| 预置模式 | 最小轮询器 2–200(默认 2)，最大 2–10,000(默认 200)。每个轮询器 1 MB/s、10 个并发调用、10 次轮询/秒，最高 100,000 并发调用，额外计费 |
| 默认扩展 | 从 5 个批次起步，每分钟增加 300 个并发调用，最高 1,250。设置预留并发时至少用 5 |
| 载荷 | 整个批量事件不超过同步调用的 6 MB 上限 |

Lambda 处理 SQS 消息失败时，默认会把整批退回队列，等可见性超时后再收。不启用部分批响应，已成功的消息也会被重复处理，所以要打开 `ReportBatchItemFailures`；调大函数超时前先调大队列可见性超时，因为只改函数超时 Lambda 不会重新校验，消息可能在处理中重新可见。

### 5.5 SNS 订阅 DLQ

SNS 的 DLQ 挂在 **订阅** 上，而不是主题。订阅与 DLQ 必须在同一账户、同一区域，FIFO 主题订阅用 FIFO 队列，Standard 主题订阅用 Standard 队列。面向 AWS 托管端点(SQS、Lambda)的服务端错误最多重试 100,015 次、持续 23 天；HTTP、SMTP、SMS、移动推送重试 50 次、6 小时。客户端错误(端点被删除、权限被改等)不重试。要把加密的 SQS 当成 DLQ，需要自定义 KMS 密钥策略授予 SNS 服务主体权限，告警同样使用 `ApproximateNumberOfMessagesVisible`。

## 6. SNS 扇出、过滤、价格与运维

### 6.1 过滤策略与新运算符

SNS 订阅过滤策略是一个 JSON 对象，按 `FilterPolicyScope` 对消息 **属性**(`MessageAttributes`，默认)或消息 **正文**(`MessageBody`，必须是合法 JSON)的键求值。策略里的每个键都必须匹配(AND)，同一键下列出的值命中任意一个即可(OR)。策略里没有的键会被忽略。

| 运算符 | 示例 |
|---|---|
| 精确匹配 | `"eventType": ["order.created"]` |
| anything-but | `"region": [{"anything-but": ["test", "staging"]}]` |
| prefix · suffix | `"orderId": [{"prefix": "ord-"}], "file": [{"suffix": ".json"}]` |
| anything-but prefix | `"tenant": [{"anything-but": {"prefix": "test-"}}]`(2025-07-31) |
| wildcard | `"eventType": [{"wildcard": "order.*"}]`(2025-07-31) |
| anything-but wildcard | `"path": [{"anything-but": {"wildcard": "*.tmp"}}]`(2025-07-31) |
| numeric | `"amount": [{"numeric": [">=", 100, "<", 500]}]` |
| IP · 忽略大小写 · exists | CIDR 地址、`{"equals-ignore-case": "..."}`、`{"exists": false}` |

```json
{
  "eventType": [{"wildcard": "order.*"}],
  "amount": [{"numeric": [">=", 100]}],
  "tenant": [{"anything-but": {"prefix": "test-"}}]
}
```

每个主题最多 200 条过滤策略，每个账户最多 10,000 条，新增或修改策略最长需要 **15 分钟** 才能完全生效。基于属性的过滤免费；基于正文的过滤按每个订阅扫描的出站载荷 GB 计费，**命中的和未命中的消息都计费**，每条消息最低 1 KB。

| 设置 | 行为与注意 |
|---|---|
| `FilterPolicyScope=MessageAttributes` | 默认。只评估消息属性，免费 |
| `FilterPolicyScope=MessageBody` | 评估 JSON 正文。按 GB 收扫描费，每条最低 1 KB |
| `RawMessageDelivery=true` | SQS、Firehose 去掉 SNS 信封只送正文。HTTP 加 `x-amz-sns-rawdelivery: true` 头且不发送属性 |
| Raw + SQS 属性 | 开启原始投递的 SQS 订阅最多 100 个属性，超出会被丢弃并按客户端错误处理 |
| Raw + FIFO | 序列号等 SNS 元数据会消失 |
| SNS FIFO + 过滤 | 一旦过滤，投递变为 at-most-once，不再满足 exactly-once 条件 |

### 6.2 扇出架构与跨区域投递

最常见的扇出是一个 SNS 主题订阅多条 SQS 队列，每个订阅各自设置过滤策略、原始投递和 DLQ。生产者只需知道主题，每个消费者的缓冲、重试和积压都隔离在自己的队列里。使用 FIFO 主题时，订阅队列也要用 FIFO，才能保住顺序和去重。

```mermaid
sequenceDiagram
  participant P as Producer
  participant T as SNS Topic
  participant Q1 as Billing Queue
  participant Q2 as Search Queue
  participant D as Billing DLQ
  P->>T: 发布 eventType、amount、tenant
  T->>T: 评估各订阅过滤策略
  T->>Q1: 命中后按原始正文投递
  Note over Q2: 未命中，不投递
  Q1->>Q1: 消费者重试直到 maxReceiveCount
  Q1->>D: 超过 maxReceiveCount 后转入
  D-->>Q1: StartMessageMoveTask 重驱
```

SNS 跨区域投递只支持 SQS 队列和 Lambda 函数。默认启用区域之间使用 `sns.amazonaws.com`；涉及 **可选区域** 时，订阅的资源策略必须改用 `sns.<区域>.amazonaws.com`。可选区域是 2019-03-20 之后推出的区域(香港、雅加达、巴林、米兰、开普敦等)，首尔属于默认启用区域。2025-07-17 的扩展增加了可选区域之间的 SQS、Lambda 投递，以及默认区域到可选区域的 Lambda 投递。跨账户订阅也可用，但需要确认流程和队列策略。

```hcl
resource "aws_sqs_queue" "orders_dlq" {
  name                      = "orders-dlq.fifo"
  fifo_queue                = true
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "orders" {
  name                        = "orders.fifo"
  fifo_queue                  = true
  content_based_deduplication = false
  deduplication_scope         = "messageGroup"
  fifo_throughput_limit       = "perMessageGroupId"
  visibility_timeout_seconds  = 60
  receive_wait_time_seconds   = 20
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.orders_dlq.arn
    maxReceiveCount     = 5
  })
}

resource "aws_sqs_queue_redrive_allow_policy" "orders_dlq" {
  queue_url = aws_sqs_queue.orders_dlq.url
  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [aws_sqs_queue.orders.arn]
  })
}
```

### 6.3 价格 — 首尔与弗吉尼亚直接对比

依据 SQS 价目表(2026-12-10)。Tier1 覆盖每月最高 1,000 亿次请求，免费额度为每月 100 万次请求，所有区域合计扣除。

| 项目 | 首尔 · us-east-1 |
|---|---|
| Standard 请求 Tier1 | `$0.40`/100 万(两区域相同) |
| Standard 请求 Tier2 · Tier3 | 首尔 `$0.35` · `$0.32`，弗吉尼亚 `$0.30` · `$0.24` |
| FIFO 请求 Tier1 | `$0.50`/100 万(两区域相同) |
| FIFO 请求 Tier2 · Tier3 | 首尔 `$0.47` · `$0.43`，弗吉尼亚 `$0.40` · `$0.35` |
| 公平队列请求 | `$0.10`/100 万(两区域相同)，在 Standard 费率上叠加 |
| 载荷分块 | 每 64 KB 计 1 次请求。1 MiB = 16 次请求 |
| 计费区分 | 只有 FIFO 队列的发送、接收、删除、修改可见性按 FIFO 费率，其他 API 按 Standard 费率 |

依据 SNS 价目表(2026-12-15)。Standard 与 FIFO 结构不同，首尔的多项 FIFO 价格比弗吉尼亚高约 20%。

| 项目 | 首尔 · us-east-1 |
|---|---|
| Standard 发布请求 | `$0.50`/100 万(每月 100 万免费，两区域相同) |
| Standard 正文过滤 | 首尔 `$0.11`/GB，弗吉尼亚 `$0.09`/GB。命中与未命中都计费，每条最低 1 KB。属性过滤免费 |
| FIFO 发布请求 | 首尔 `$0.36`/100 万，弗吉尼亚 `$0.30`/100 万 |
| FIFO 入站载荷 | 首尔 `$0.0204`/GB，弗吉尼亚 `$0.017`/GB |
| FIFO 订阅者消息 | 首尔 `$0.012`/100 万，弗吉尼亚 `$0.010`/100 万(发布数 × 订阅数) |
| FIFO 出站 | 首尔 `$0.0012`/GB，弗吉尼亚 `$0.001`/GB |
| FIFO 过滤扫描 | 首尔 `$0.11`/GB，弗吉尼亚 `$0.09`/GB |
| FIFO 归档 | 存储 首尔 `$0.025`/GB-月、弗吉尼亚 `$0.023`；处理 首尔 `$0.13`/GB、弗吉尼亚 `$0.10` |
| 投递 · 分块 | 投递到 SQS、Lambda 无单条通知费；离开 SNS 的数据按互联网数据传输费率计费。Standard 发布每 64 KB 计 1 次请求(1 MiB = 16 次)，FIFO 将 1 KB 到 1 MiB 计为 1 条消息(最低 1 KB) |

几个简单算例。

- **Standard 队列每月 2,000 万条，20 KB**：每条 1 次请求，2,000 万 − 免费 100 万 = 1,900 万 × `$0.40`/100 万 = **`$7.60`**。同样流量加上公平队列：2,000 万 × `$0.10`/100 万 = `$2.00`，合计 **`$9.60`**。
- **同样 2,000 万条用 FIFO**：(2,000 万 − 100 万) × `$0.50`/100 万 = **`$9.50`**。比 Standard 贵，换来的就是顺序与去重。
- **100 万条 1 MiB 消息(Standard)**：每条 16 次请求 → 1,600 万 − 100 万 = 1,500 万 × `$0.40`/100 万 = **`$6.00`**。数据量比 20 KB 的例子大，但请求数更少，反而可能更便宜。
- **SNS FIFO 每月 100 万次发布，10 KB，3 条 FIFO 订阅队列**：发布 `$0.36` + 入站约 10 GB × `$0.0204` = `$0.204` + 订阅者消息 300 万 × `$0.012`/100 万 = `$0.036` + 出站约 30 GB × `$0.0012` = `$0.036` → **约 `$0.64`/月**。

### 6.4 安全与已停用的功能

- **SQS 加密**：SSE-SQS(SQS 托管密钥)或 SSE-KMS。对 SSE 队列的所有请求必须用 HTTPS 和 SigV4，匿名请求会被拒绝。SSE-KMS 的数据密钥复用期默认 300 秒(60–86,400 秒)，KMS 调用费用另计。
- **转入 DLQ 时的加密状态**：从加密的源队列搬到未加密的 DLQ，消息仍保持加密；反方向则保持未加密。DLQ 也建议开启 SSE。
- **SNS FIFO 加密**：SNS FIFO 主题同样支持用 KMS 密钥做 SSE。
- **Message Data Protection**：自 2026-04-30 起对新增客户关闭。现有策略仍可运行，但只有安全更新，没有功能增强。官方替代架构是入站 SNS → Lambda(用 Amazon Bedrock Guardrails 执行 LOG、BLOCK、REDACT)→ 出站 SNS。
- **FIFO API 请求**：SNS API 中 `CreateTopic`、`SetTopicAttributes` 等按 Standard 计费，只有向 FIFO 主题的 `Publish`、`PublishBatch` 按 FIFO 计费。

### 6.5 按症状排障

| 症状 | 原因与处理 |
|---|---|
| 只有一个租户变慢 | Standard 队列上没有 `MessageGroupId`，公平队列未启用。给所有消息加租户 ID，查看 `QuietGroups` 指标 |
| 公平性看不出来 | in-flight 太少，并发占比没有触发。提高消费者并发和批大小，同时看处理时间占比 |
| FIFO 卡在 300 TPS | 默认模式。开启 `DeduplicationScope=messageGroup` 与 `FifoThroughputLimit=perMessageGroupId`；首尔要核对 2,400 TPS、24,000 MPS 上限和消息组数量 |
| 只有某个组落后 | 流量集中在一个组、只用到一个分区。按订单 ID 等把消息组拆得更细 |
| 同一消息被反复处理 | 可见性超时短于处理时间，或未实现部分批失败。用心跳和 `ChangeMessageVisibility`；Lambda 用 6×超时和 `ReportBatchItemFailures` |
| 重复消息堆积 | 内容哈希只看正文(不含属性)。发送稳定的 `MessageDeduplicationId`，并检查 5 分钟窗口 |
| SNS 1 MiB 设置被拒绝 | 订阅超过 100 个，或还留有 HTTP、邮件订阅。只保留 SQS、Firehose、Lambda 并降到 100 个以内 |
| 只有 SNS `PublishBatch` 失败 | 批内所有消息合计超过 `MaximumMessageSize`。拆成更小的批发布 |
| SQS 改成 1 MiB 后请求费涨 16 倍 | 每 64 KB 计 1 次请求。频繁读取的大载荷考虑 S3 指针或压缩 |
| DLQ 是空的但消息不见了 | Standard 保留原始入队时间，DLQ 保留期比源队列短就会提前过期。DLQ 保留期设为 14 天 |
| 重驱后顺序乱了 | 重驱会重置保留期和 messageId，并与新消息交错。用速度上限慢慢放，确认消费者幂等 |
| 长轮询还报 `OverLimit` | Standard 队列 in-flight 接近约 120,000 条。检查删除是否延迟或遗漏，拆分队列 |
| 收到 3 次的消息跑到队尾 | Standard 队列 `maxReceiveCount > 3` 的重排行为。调整可见性超时与 DLQ 阈值 |
| 改了过滤策略却还有 15 分钟旧规则 | 过滤策略传播最长 15 分钟。属性过滤免费，正文过滤按 GB 计费 |
| 给 SNS FIFO 直接订阅邮件或 Lambda 失败 | FIFO 主题只能订 SQS。Lambda 需经 SQS 队列 |
| FIFO 加了 DLQ 后顺序乱了 | 官方也提醒顺序敏感的 FIFO 慎用 DLQ。要另行设计 DLQ 重放顺序和消息组 ID |

### 6.6 12 项生产检查清单

1. 是否按是否需要顺序、去重来选择 FIFO；否则判断共享 Standard 队列是否需要公平队列(多租户共用、dwell time)。三者都不需要时，一条 Standard 队列就是答案。
2. Standard 队列的每条消息是否都带上了租户 `MessageGroupId`？是否把公平队列每 100 万请求 `$0.10` 的附加费用计入预算，并知道它不保证顺序？
3. 是否用公平队列的 `ApproximateNumberOfNoisyGroups`、`...InQuietGroups` 指标监控安静租户的积压和消息年龄？
4. FIFO 高吞吐是否两个属性都开了？首尔上限为 2,400 TPS、24,000 MPS，消息组数量决定并行度，是否已反映？
5. 是否知道去重窗口是 5 分钟、内容哈希不看属性，并在重试时使用稳定的 `MessageDeduplicationId`？
6. SNS FIFO 是否在创建时设置了 `FifoThroughputScope=MessageGroup`(不可回退)？订阅的 SQS FIFO 队列是否也开启了高吞吐？
7. SQS 1 MiB 是默认值，SNS 1 MiB 是 `MaximumMessageSize` 按需开启，且超过 256 KiB 时有 SQS、Firehose、Lambda 与 100 个订阅的限制；有 Firehose 时主题上限是否设在 1,000 KiB 以下？
8. 是否计算了 64 KB 分块计费(1 MiB = 16 次请求)、整批 1 MiB、以及 SNS `PublishBatch` 的合计校验？
9. 可见性超时是否匹配真实处理时间、用心跳延长，且不超过 12 小时？
10. 是否默认开启 20 秒长轮询？是否理解 Standard 约 120,000 条 in-flight 的 `OverLimit` 与空响应行为，以及 FIFO 的组级并行？
11. DLQ 是否与源队列同类型、同区域且保留期更长？是否知道 Standard 保留原时间戳、FIFO 重置、重驱最长 36 小时、100 个任务、500 条/秒、不可过滤、按新消息处理？
12. Lambda ESM 是否配好 6×超时(加批处理窗口)的可见性、`ReportBatchItemFailures`、`maxReceiveCount ≥ 5` 以及预置模式费用？SNS 订阅 DLQ 和过滤策略 15 分钟传播是否写进运维手册？

### 6.7 结语

SQS 与 SNS 的设计最终归结为 **三个问题和一组默认值**。需要顺序就用 FIFO(首尔高吞吐 2,400 TPS，每组去重 5 分钟)；要保护多租户共享队列的延迟，就在 Standard 队列上放 `MessageGroupId`(公平队列，每 100 万请求加 `$0.10`)；一个事件发给多个消费者，就用 SNS 主题加订阅过滤(正文过滤按 GB 计费)。在此之上，1 MiB 载荷在 SQS 是默认、在 SNS 是按需开启外加 100 个订阅限制；DLQ 如果不了解保留期、时间戳和重驱规则，就会悄无声息地丢消息或打乱顺序。

延伸阅读：想一次比较各类消息中间件，看 [消息队列实战设计](/zh/posts/message-queue-kafka-rabbitmq-sqs-design/)；消费者重试与 DLQ 模式看 [Kafka 消费者重试与 DLQ](/zh/posts/kafka-consumer-retry-dlq-design/)；消除双写的发布模式看 [Transactional Outbox](/zh/posts/transactional-outbox-pattern/)；重试去重的键设计看 [API 幂等键](/zh/posts/idempotency-key-design/)；与事件总线、编排的比较看 [EventBridge 与 Step Functions](/zh/posts/aws-eventbridge-step-functions-orchestration-design/)；Lambda 并发与超时看 [Lambda 冷启动与并发](/zh/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)；DLQ 告警与指标看 [CloudWatch Logs、指标与告警](/zh/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/)；后端的负载均衡与健康检查看 [ALB 与 NLB 实战设计](/zh/posts/aws-alb-nlb-elb-routing-tls-mtls-design/)。
