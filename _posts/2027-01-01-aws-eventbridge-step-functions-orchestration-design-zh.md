---
layout: post
title: "AWS EventBridge与Step Functions实战设计：2026新自定义总线、Pipes/Scheduler、JSONata与TestState"
summary: "依据2026年末官方文档梳理EventBridge新Custom Event Bus与Classic、Pipes与Scheduler、Step Functions Standard与Express、Distributed Map、JSONata及TestState的实战设计。"
image: /img/og/aws-eventbridge-step-functions-orchestration-design-zh.png
image_alt: "AWS EventBridge与Step Functions实战设计：2026新自定义总线、Pipes/Scheduler、JSONata与TestState"
category: 开发
lang: zh
ref: aws-eventbridge-step-functions-orchestration-design
permalink: /zh/posts/aws-eventbridge-step-functions-orchestration-design/
---

<dl class="facts">
  <div><dt>新总线保留</dt><dd>365<small>天</small></dd></div>
  <div><dt>Classic重试</dt><dd>185<small>次</small></dd></div>
  <div><dt>百万次转换</dt><dd>$25</dd></div>
  <div><dt>Pipes每百万</dt><dd>$0.40</dd></div>
</dl>

2026年9月24日，Amazon EventBridge迎来久违的大变化。在原有自定义总线之外新增了**enhanced Custom event bus**（下称新Custom Event Bus），原总线改名为`Custom event bus - classic`。新总线可通过AWS RAM共享给多个账户，事件保留1~365天，在同一`EventGroupId`内保证顺序，并在发布时去重。CLI也分成`aws events`与`aws eventsv2`，这是迁移时最常踩的坑之一。

同一时期，Step Functions也积累了改变日常设计的特性。JSONata与工作流变量（2024年11月推出）简化了状态间的数据传递；2025年11月20日强化的**TestState API**让状态与错误处理无需部署即可做单元测试。Pipes与Scheduler在2026年5月又增加619个SDK API动作，继续扩大“少写胶水代码、少写cron Lambda”的路径。

本文交叉核对2026年12月末至2027年1月初的官方文档（EventBridge用户指南、定价页面与What's New，Step Functions开发指南与定价页面，Scheduler用户指南），按实际遇到的顺序梳理六个决策。除非另行说明，美元金额均以美国东部（弗吉尼亚北部，`us-east-1`）计。新总线在首尔尚未推出，因此CLI示例使用东京（`ap-northeast-1`）。

1. 四种总线与2026年9月新Custom Event Bus——费用、配额、推出区域
2. 新总线实战模式——PutRawEvents、过滤器、FIFO、去重、JSONata转换、DLQ
3. Classic总线的限额与Archive & Replay、跨账户直接目标
4. Pipes与Scheduler——何时使用、费用从哪里来
5. Step Functions——Standard与Express、Distributed Map、Saga、JSONata与变量、TestState
6. 反模式、诊断命令、12行故障排查表、12项检查清单

## 1. 四种总线与2026年9月新Custom Event Bus

### 1.1 区分四种总线的标准

EventBridge现在有四类事件总线。最容易混淆的是“Custom event bus”与“Custom event bus - classic”，先从控制台名称、CLI与路由单位看起。

| 总线 | 路由单位与特点 |
|---|---|
| 新Custom Event Bus | Subscriber → 1个目标。组织共用的事件骨干。AWS RAM共享、保留1~365天、FIFO、去重。CLI `aws eventsv2`，控制台名称`Custom Event Bus` |
| Custom Event Bus - Classic | Rule → 最多5个目标。2019年以来的自定义总线。Archive与Replay、跨账户直接目标。CLI `aws events` |
| Default总线 | Rule。每个账户都有。接收AWS服务状态变更（管理）事件。摄入免费 |
| Partner总线 | Rule。接收SaaS合作伙伴事件 |

新总线于2026年9月24日发布，原有API（`aws events`）保持不变。两种总线可在同一账户、同一区域并行运行。新总线沿用`events:` IAM命名空间和`events.amazonaws.com`服务主体，但资源ARN形如`event-busv2/...`，总线与订阅者ARN末尾都有EventBridge生成的标识符，所以**要保存完整ARN，而不是名称**。

### 1.2 新总线与Classic的差别

| 能力 | 新Custom Event Bus | Custom Event Bus - Classic |
|---|---|---|
| 跨账户 | 用AWS RAM共享总线，消费账户自行创建订阅者 | 通过总线策略授权，或转发到另一账户的总线 |
| 保留 | 总线内置，1~365天（省略时为1天） | 无。要保留需创建Archive |
| 顺序 | 每个订阅者内，按事件组（`EventGroupId`）FIFO | 不支持 |
| 重放 | 订阅者的起始位置（starting position）重读保留事件 | 从Archive重放 |
| 发布API | `PutEvents`（JSON）、`PutRawEvents`（JSON、Avro、Protobuf、原始字节） | 仅`PutEvents`（JSON） |
| 去重 | 发布时，基于内容或`DeduplicationId`，5分钟窗口 | 不支持 |
| 路由单位 | 一个订阅者一个过滤器、转换、目标 | 一条规则最多5个目标 |
| 过滤器 | 作用域`DATA`、`METADATA`、`SYSTEM_METADATA`，不支持通配符 | 事件模式（有限通配符支持） |
| 计费 | 按传输数据量（GB） | 按事件数（64KB分块） |

新总线还新增**事件源（event source）**资源。它从AWS服务、SaaS合作伙伴或通过HTTPS发送事件的外部系统（Webhook event source）把事件接入总线。接收外部Webhook时的签名校验与重试设计，可参阅[Webhook实战设计](/zh/posts/webhook-design/)。

```mermaid
flowchart TD
  Q1{"接收AWS服务事件?"} -->|"是"| DEF["Default总线 + 规则"]
  Q1 -->|"否，SaaS合作伙伴"| PART["Partner总线 + 规则"]
  Q1 -->|"否，自有应用"| Q2{"需要跨账户、有序、保留?"}
  Q2 -->|"是，支持的区域"| NEW["新Custom Event Bus<br/>aws eventsv2"]
  Q2 -->|"否，或首尔区域"| CLS["Custom Event Bus - Classic<br/>aws events"]
  NEW --> SUB["Subscriber → 1个目标"]
  CLS --> RULE["Rule → 最多5个目标"]
```

### 1.3 推出区域——首尔还不在其中

新总线推出时仅提供于**14个区域**：美国（弗吉尼亚北部、俄亥俄、俄勒冈）、欧洲（爱尔兰、法兰克福、斯德哥尔摩、西班牙）、亚太（东京、新加坡、悉尼、马来西亚、泰国、孟买、香港）。**首尔（`ap-northeast-2`）不在推出区域中。** 截至2027年1月，在首尔新建事件骨干只能选择Classic总线或其他区域的新总线。当前可用区域以EventBridge功能可用性页面为准。

### 1.4 新总线费用——按数据量而不是事件数

新总线按**传输数据量**计费，而不是事件条数。每条事件向上取整到1KB，因此300字节的事件也按1KB计费。

| 项目 | 单价（us-east-1） | 说明 |
|---|---|---|
| 新总线入口 | 每月前5TB `$0.18`/GB | 5~25TB `$0.12`，25~125TB `$0.08`，超过125TB `$0.05` |
| 新总线出口 | `$0.05`/GB | 每个订阅者分别计费。失败重试再次计费 |
| 新总线保留 | 前24小时包含，超出部分`$0.08`/GB-月 | 最长365天。延长保留的费用由总线所有者承担 |
| 事件评估 | `$0.15`/百万事件 | 基于内容的去重、JSONata转换。按64KB分块计量。仅配置时计费 |
| Classic自定义与合作伙伴事件 | `$1.00`/百万 | 每64KB分块计1条事件 |
| Classic管理事件 | 摄入免费 | 投递到另一账户的服务时`$1.00`/百万 |
| Classic跨账户投递 | `$1.00`/百万 | 同账户服务投递免费 |
| Archive处理与存储 | `$0.10`/GB · `$0.023`/GB-月 | 重放按自定义事件计费（`$1.00`/百万） |
| Pipes | `$0.40`/百万请求 | 每64KB分块计1次请求。仅计通过过滤器的请求 |
| Scheduler | 每月1,400万次调用免费，超出`$1.00`/百万 | 免费额度全区合计（GovCloud除外） |
| API destinations | `$0.20`/百万 | 公网与私有（PrivateLink）相同 |

官方示例很有帮助。2KB事件100万条投递给2个订阅者，入口2GB、出口4GB，费用为`(2GB × $0.18) + (4GB × $0.05) = $0.56`。更大的示例——每秒1,000条（每月25.92亿条，2KB），2个订阅者（其中一个做JSONata转换），保留7天，失败率1%并按默认5次重试——入口`$922`、出口`$518`、重试出口`$26`、事件评估`$778`、存储`$83`，每月约**`$2,327`**。事件评估（内容去重`$0.15`/百万加JSONata `$0.15`/百万）占比很大，因此**优先用`DeduplicationId`而不是内容去重，只在确实需要的订阅者上加转换**。

### 1.5 新总线配额与固定上限

| 项目 | 默认值或上限 |
|---|---|
| 每账户每区域自有总线 | 5个（可调）。共享获得的总线不计入 |
| 每账户每区域事件源 | 200个（可调） |
| 每条总线订阅者 | 10,000个（可调）。所有共享账户合计 |
| 每条总线每秒事件 | 500,000（固定）。所有事件源与账户合计 |
| 每个事件组每秒摄入 | 1,500（固定）。按事件数加总KB算 |
| 资源策略大小 | 20,480字节（可调） |
| 保留期 | 1~365天（省略为1天） |
| 订阅者重试 | 0~185次（默认5），最大事件年龄60~86,400秒（默认300） |
| 批处理 | 1~500条，窗口0~300秒（默认0） |
| 目标调用超时 | 1~30秒（默认30）。Lambda、Step Functions、API Gateway |
| 发布请求 | 每次1~100条，总大小1MB（超限拒绝整个请求） |
| 去重窗口 | 300秒（固定） |
| JSONata表达式长度 | 转换器8,192字符，通用目标`Input` 262,144字符 |
| 过滤器 | 最多3个（每个作用域1个），合计4,096字节，`$or`组合1,000个 |
| 运维限制 | 每个订阅者24小时内最多改24次过滤器，每条总线同时只能进行1个创建或删除，每条总线最多5个从过去位置重放的订阅者 |

最后一行在实践中经常踩到。`CreateSubscriber`与`DeleteSubscriber`在整条总线上同时只能进行一个，第二次调用会得到`ConcurrentModificationException`。用基础设施代码一次创建多个订阅者时，要顺序创建并重试。从过去位置重放的订阅者每条总线最多同时5个，超过会报`LimitExceededException`。

不要误解1,500/秒的组公式。它按**事件数加事件大小（KB）**合计，2KB事件时每组约每秒500条。用客户ID之类细分的`EventGroupId`没问题，但为了“全局顺序”把所有事件塞进一个组，很快就会撞到上限。

### 1.6 创建总线并挂上订阅者

新总线创建后处于`CREATING`状态，`DescribeEventBus`返回`ACTIVE`之后才能发布和创建订阅者。创建时可指定保留期与KMS密钥。

```bash
BUS_ARN=$(aws eventsv2 create-event-bus \
  --name orders-bus \
  --storage-configuration RetentionPeriodInDays=7 \
  --region ap-northeast-1 \
  --query EventBusArn --output text)

aws eventsv2 wait event-bus-active \
  --event-bus-arn "$BUS_ARN" --region ap-northeast-1
```

订阅者把过滤器、可选转换和一个目标打包成一个资源。下面的FIFO订阅者只把金额500以上的订单投递到SQS FIFO队列，重试24小时、185次，耗尽后送入DLQ。队列的`MessageGroupId`和`MessageDeduplicationId`通过JSONata表达式从事件的系统元数据填充。

{% raw %}
```bash
aws eventsv2 create-subscriber \
  --name orders-to-fifo \
  --event-bus-arn "$BUS_ARN" \
  --type FIFO \
  --filter-configuration '{
    "Filters": [
      { "Scope": "DATA", "Pattern": "{\"detail\":{\"total\":[{\"numeric\":[\">=\",500]}]}}" }
    ]
  }' \
  --invoke-configuration '{
    "TargetArn": "arn:aws:sqs:ap-northeast-1:111122223333:orders.fifo",
    "RoleArn": "arn:aws:iam::111122223333:role/EventBusDeliveryRole",
    "SqsParameters": {
      "MessageGroupId": "{% $events.SystemMetadata.EventGroupId %}",
      "MessageDeduplicationId": "{% $events.SystemMetadata.DeduplicationId %}"
    }
  }' \
  --retry-policy '{"MaxRetryAttempts":185,"MaxEventAgeInSeconds":86400}' \
  --on-failure-configuration '{"Arn":"arn:aws:sqs:ap-northeast-1:111122223333:orders-dlq"}'
```
{% endraw %}

> 上面的代码块包在raw块中，避免Jekyll的Liquid先解析JSONata分隔符。页面上显示的是原始表达式。

## 2. 新总线实战模式——发布、过滤、顺序、去重、转换

### 2.1 PutEvents与PutRawEvents——载荷形态决定过滤器与转换写法

新总线有两个发布API。选择哪一个会**永久决定订阅者过滤器与转换器的写法**，所以在写第一个订阅者之前就要定下来。

| 项目 | PutEvents | PutRawEvents |
|---|---|---|
| 载荷字段 | `Detail`（JSON字符串） | `Data`（任意格式字节） |
| 每条必填 | `Source`、`DetailType` | `Data`、`SystemMetadata.ContentType` |
| 内容类型 | EventBridge设为`application/eventbridge+json` | 自行指定`application/json`、`avro`、`protobuf`、`octet-stream` |
| 自定义元数据 | 无 | `Metadata`映射（最多100个键） |
| 顺序与去重输入 | `SystemMetadata.EventGroupId`、`DeduplicationId` | 相同 |
| 适用场景 | JSON，且想要与Classic相同的外层信封 | 原样字节载荷、CloudEvents或二进制格式 |

`PutEvents`是`PutRawEvents`之上的便捷API。EventBridge用`Source`、`DetailType`、`Detail`构造JSON信封，并以`application/eventbridge+json`存储，因此订阅者看到的字段位于`Data.detail`下。用`PutRawEvents`发送结构化模式的CloudEvent时，整个信封就是`Data`，过滤器可直接读取顶层`type`、`source`及`data`内的字段。

{% raw %}
```bash
ENCODED=$(base64 < cloudevent.json | tr -d '\n')

aws eventsv2 put-raw-events \
  --event-bus-arn "$BUS_ARN" \
  --entries "[{
    \"Data\": \"$ENCODED\",
    \"Metadata\": {\"tenant\": \"acme\"},
    \"SystemMetadata\": {
      \"ContentType\": \"application/json\",
      \"EventGroupId\": \"order-42\",
      \"DeduplicationId\": \"evt-001\"
    }
  }]" \
  --region ap-northeast-1
```
{% endraw %}

CloudEvent内容例如`{"specversion":"1.0","id":"evt-001","source":"/shop/orders","type":"com.shop.order.placed","time":"2027-01-01T04:00:00Z","data":{"orderId":"order-42","total":820}}`。CloudEvents数组作为单条entry发送时，路由、过滤和计费都只算一条事件，因此多条事件必须拆成多条entry。

两个API每次接受1~100条entry，并按请求顺序返回**每条的结果**（`SuccessCode`或`ErrorCode`）。只看HTTP 200会漏掉部分失败。`SuccessCode`为`PUBLISHED`或`DEDUPLICATED`，后者表示因重复被抑制，并不是失败。逐条接受有一个例外：请求总大小超过1MB时会以`InvalidInputException`**拒绝整个请求**，一条都不发布。大小按解码后计算（包括`Data`及自定义`Metadata`的键值），所以压缩后在线路上小于1MB的批次仍可能超限。

### 2.2 过滤器——三个作用域、AND组合、不支持通配符

订阅者的`FilterConfiguration`包含过滤器列表，每个过滤器由`Pattern`（事件模式JSON字符串）和一个`Scope`组成。每个作用域最多一个过滤器，所有过滤器按**AND**组合。完全省略`FilterConfiguration`时接收总线上的所有事件。

| 作用域 | 检查对象 | 限制 |
|---|---|---|
| `DATA` | 事件数据。`PutEvents`为`detail`下的信封，`PutRawEvents`为所发载荷 | 除通配符外的所有模式运算符 |
| `METADATA` | 发布者在`PutRawEvents`的`Metadata`中设置的键值 | 仅精确匹配。值为精确值数组；不支持`prefix`、`numeric`、`exists`、`$or` |
| `SYSTEM_METADATA` | EventBridge设置的字段 | 除通配符外的所有运算符 |

系统元数据过滤器可读取`ContentType`、`DeduplicationId`、`EventGroupId`、`aws:EventId`、`aws:IngestionTime`、`aws:DeliveryType`。`aws:DeliveryType`在实时投递时为`LIVE`，从保留历史读取时为`REPLAY`，可用于重放期间的幂等分支。

与Classic的一个差别是：**新总线订阅者过滤器不支持通配符匹配。** 以往在Classic规则里写`{"source":[{"prefix":"com.shop."}]}`的团队，需要改为显式列出`source`、`detail-type`值，或用`DATA`过滤器的`prefix`字符串运算符（它不是通配符）。`METADATA`过滤器永远不会匹配`PutEvents`事件，因为这类事件没有发布者元数据。

### 2.3 顺序（FIFO）与去重——发布时与投递时是两回事

顺序是**订阅者的属性**，去重发生在**发布时**。两者配置位置不同，保证的范围也不同。

订阅者的`Type`为`UNORDERED`（默认，并行投递以获得最大吞吐）或`FIFO`。FIFO订阅者在发布时用`SystemMetadata.EventGroupId`指定的事件组内，按发布顺序投递。事件组**属于发布它的账户**，因此两个账户向共享总线用相同`EventGroupId`发布，会形成两个不同的组，彼此之间不保证顺序，也不共享组的吞吐额度。

FIFO订阅者的坑在失败时暴露。官方文档明确写着：**在FIFO订阅者中，一次投递失败会阻塞所有事件组，而不仅是失败事件所在的组。** 一次目标调用可能携带多个组的事件，调用失败时EventBridge会重试其中的每一条事件，期间订阅者不再从总线读取后续事件。所谓“其他组照常流动”的说法与官方文档不符。因此FIFO订阅者必须同时配置`RetryPolicy`与DLQ，目标为Lambda时要设`InvocationType: REQUEST_RESPONSE`。`EVENT`（异步调用）只在移交给Lambda异步队列之前保持顺序。

去重有两种方式。请求上设置`DeduplicationConfiguration: {"DeduplicationType":"CONTENT_BASED"}`，EventBridge会对每条entry内容做哈希并抑制已接受过的哈希；或者在每条entry上设置`SystemMetadata.DeduplicationId`，使用生产者已有的幂等键。无论哪种，窗口都是**5分钟（300秒）**，范围是账户，携带`EventGroupId`时按组划分。被抑制的entry返回`SuccessCode: DEDUPLICATED`。

内容去重有两点要注意。第一，只有**`Data`与自定义`Metadata`都相同**才算重复；在`Metadata`放入每条记录都不同的偏移量或时间戳，所有entry都会变成唯一，什么也抑制不了。第二，内容去重按**事件评估**另行计费（`$0.15`/百万）。生产者已有键时，`DeduplicationId`更便宜也更准确。5分钟窗口也不能替代消费者幂等性：重试、重放、订阅者迁移都可能再次投递同一事件。消费者侧幂等键设计见[API幂等键实战设计](/zh/posts/idempotency-key-design/)。

```mermaid
sequenceDiagram
  participant P as 订单服务
  participant B as 新总线
  participant S as FIFO订阅者
  participant L as 结算Lambda
  participant D as DLQ
  P->>B: PutEvents 带 EventGroupId order-42 与 DeduplicationId
  B-->>P: PUBLISHED 或 DEDUPLICATED
  B->>S: 匹配 DATA 过滤器的事件
  S->>S: JSONata 转换后按组顺序投递
  S->>L: REQUEST_RESPONSE 调用
  L-->>S: Lambda TooManyRequestsException
  S->>L: 默认 5 次重试 300 秒内
  L-->>S: 重试次数耗尽
  S->>D: OnFailureConfiguration SQS 队列
  D-->>S: 失败原因记入 errorMessage
```

### 2.4 JSONata转换——转换出错就是投递失败

订阅者的`Transformer.Type`为`RAW`（默认，仅载荷）、`WITH_METADATA`（完整事件）或`JSONATA`。JSONata转换把表达式写在`JsonataConfiguration.Expression`中，整个事件以`$events`访问，表达式最长8,192字符。

关键行为是：**语法在创建订阅者时检查，求值在投递时进行。** 语法错误会在创建时被拦下，但运行时抛异常或产不出值的表达式会让该事件的**投递失败**，进入重试与DLQ路径。在依赖之前，务必用真实事件测试表达式。转换也按事件评估计费，只应在确实需要的订阅者上启用。

### 2.5 订阅者重试与DLQ——默认值与Classic不同

迁移中最危险的差异是重试默认值。Classic规则目标默认重试**24小时、185次**；新总线订阅者默认只有**300秒、5次**。官方迁移文档也提醒：如果消费者依赖故障期间一整天的重试，就要为每个订阅者设`MaxEventAgeInSeconds: 86400`、`MaxRetryAttempts: 185`并挂上DLQ。保持默认时，失败超过5分钟的事件不会延迟投递，而是进入DLQ；没有DLQ就直接丢失。

`OnFailureConfiguration.Arn`指定的DLQ只支持**Amazon SQS标准队列**。死信记录里的`errorMessage`会被截断到1,024字符，不要指望看到完整原因。重试上限为`MaxRetryAttempts` 0~185、`MaxEventAgeInSeconds` 60~86,400秒，`RetryStrategy`默认为`ALL`。

### 2.6 从Classic迁移到新总线的映射

| Classic | 新Custom Event Bus |
|---|---|
| 规则加1个目标 | 1个订阅者 |
| 一条规则5个目标 | 同一总线上的5个订阅者 |
| 规则的事件模式 | `DATA`作用域过滤器（不支持通配符） |
| Input transformer | `Transformer.Type: JSONATA` |
| 目标DLQ | 订阅者`OnFailureConfiguration` |
| 目标重试策略（24小时、185次） | `RetryPolicy`（默认5次、300秒，需显式设置） |
| Archive与Replay | 总线保留期加订阅者起始位置 |
| 总线所有者替每个消费者写规则 | 消费账户自行创建订阅者 |
| `events:PutEvents` | `PutEvents`，非JSON用`PutRawEvents` |

## 3. Classic总线的限额、Archive & Replay与跨账户目标

### 3.1 仍然重要的Classic总线限额

新总线在首尔尚未可用，存量系统大多在Classic上，其限额仍是实践基线。

| 项目 | 值 |
|---|---|
| 每条总线规则数 | 300条（af-south-1、eu-south-1为100条）。可调 |
| 每条规则目标数 | 5个（固定） |
| 含通配符的规则 | 每条总线30条（固定） |
| 每账户每区域事件总线 | 100条 |
| 事件模式大小 | 2,048字符 |
| `PutEvents`每秒（首尔） | 600 TPS（us-east-1、us-west-2为10,000 TPS） |
| 每秒调用（首尔） | 1,100/s（us-east-1、us-west-2为18,750/s） |
| 目标失败重试 | 默认24小时、185次，指数退避加抖动 |
| 目标DLQ | SQS队列，通过`DeadLetterConfig`指定 |

首尔区域的`PutEvents`上限600 TPS比其他大区域低，压测时经常暴露出来。达到上限后发布会被限流并延迟，所以设计发布速率前先查按区域的配额表。

### 3.2 Archive & Replay——顺序不保证

Classic总线不保留事件，要重处理历史就需另建**Archive**。Archive可用事件模式筛选，未设置保留期时会无限期保存。一个Archive只能连接一个源总线，创建后不能更改源总线。

每个账户每区域同时最多**10个活跃重放**。重放按事件的**发生时间**以**1分钟为间隔**处理，并不保证保留事件原来的到达顺序：重放20分钟区间时，先处理第1分钟的全部事件，再到第2分钟，依此类推。事件到达总线后进入Archive也有延迟，因此AWS建议**至少等待10分钟**再重放。刚结束的故障区间立刻重放，可能悄悄漏掉最后几条事件。

重放的事件带有`replay-name`元数据。EventBridge会在源总线上自动创建一条只匹配不含`replay-name`事件的管理规则，防止重放事件再次流入Archive。重放记录90天后删除，重放也不会删除Archive中的事件。重放按自定义事件价格计费。

### 3.3 跨账户直接目标与IPv6

从2025年1月21日起，Classic总线规则可以**直接**以另一账户的SQS、Lambda、Kinesis Data Streams、SNS或API Gateway为目标，不需要中间总线或Lambda。条件是双向信任：源账户规则目标需要IAM执行角色，目标账户资源需要允许该角色的基于资源的策略。只有支持资源策略的目标才可以。

从2025年7月31日起，EventBridge所有服务（总线、Pipes、Scheduler、Schemas）都有IPv6双栈端点（如`events.region.api.aws`）。但全局端点不支持双栈，文档还提示：把SDK配置为双栈会让`PutEvents`发往不存在的地址而报错，启用前需要确认。

## 4. Pipes与Scheduler——减少胶水代码与cron Lambda

### 4.1 EventBridge Pipes——1对1点对点

Pipes是把单个源到单个目标的管道，附带可选的**过滤 → 增强 → 转换**。源包括DynamoDB Streams、Kinesis、Amazon MQ、Amazon MSK、SQS以及自管理Apache Kafka（含Confluent Cloud、CloudKarafka、Redpanda）。要向多个消费者扇出就用总线，要在固定时间调用就用Scheduler。

| 源 | 单条管道默认最大并发执行 |
|---|---|
| SQS | 1,250 |
| DynamoDB Streams、Kinesis | `ParallelizationFactor`（1~10）× 分片数 |
| Apache Kafka、MSK | 分区数（最多1,000） |
| Amazon MQ | 5 |

一次管道执行（含增强与目标处理）最长**5分钟**，不可提高。批大小取源与目标支持值的较小者。例如Kinesis源最多10,000条记录，而SQS目标每批最多10条，因此Kinesis到SQS的管道批大小上限是10。CloudWatch Logs目标10,000，EventBridge总线目标10，Firehose与Kinesis目标500，SNS与SQS目标10，Lambda与Step Functions由客户定义。

SQS、Kinesis、DynamoDB源支持**部分批失败**：一批中只有失败部分会被重试。DLQ行为随源而定。SQS源的DLQ要配置在**源队列**上（redrive policy）而不是管道上，建议`maxReceiveCount`至少为5。流式源可以把管道的DLQ指向SQS标准队列或SNS主题，不支持FIFO DLQ。MSK与自管理Kafka源不支持管道DLQ。SQS源的可见性超时至少设为管道增强与目标运行时间之和的**6倍**，给重试留出余量。

配额为每账户每区域并发管道执行1,000个（us-east-1、us-west-2、eu-west-1为3,000个），每账户管道1,000条。计费按**通过过滤器后**的请求计`$0.40`/百万，64KB分块算1次请求。被过滤器丢弃的记录不计费（SQS源中被过滤的消息会从队列删除）。

```bash
aws pipes create-pipe \
  --name orders-sqs-to-sfn \
  --role-arn arn:aws:iam::111122223333:role/PipesExecutionRole \
  --source arn:aws:sqs:ap-northeast-2:111122223333:orders-queue \
  --source-parameters '{"SqsQueueParameters":{"BatchSize":10,"MaximumBatchingWindowInSeconds":20}}' \
  --filter-criteria '{"Filters":[{"Pattern":"{\"type\":[\"OrderPlaced\"]}"}]}' \
  --target arn:aws:states:ap-northeast-2:111122223333:stateMachine:order-workflow \
  --target-parameters '{"StepFunctionStateMachineParameters":{"InvocationType":"REQUEST_RESPONSE"}}'
```

### 4.2 EventBridge Scheduler——cron、时区与弹性时间窗

Scheduler于2022年11月10日作为独立服务推出，不经过事件总线而**直接调用目标API**。Classic总线上的计划规则已被文档标为遗留功能，时间驱动的调用推荐使用Scheduler。2025年7月16日起，它在包括GovCloud在内的**所有AWS区域**可用；2026年5月12日又新增13个服务的**619个SDK API动作**，因此可以按计划直接调用Lambda Managed Instances的`PutFunctionScalingConfig`等动作（总计270多个服务、6,000多个API操作）。

主要能力：

- **表达式**：`at()`（一次性）、`rate()`、`cron()`。支持IANA时区（如`Asia/Seoul`）与夏令时。不指定时区则按UTC。
- **弹性时间窗**：`OFF`表示准点调用，`FLEXIBLE`表示在指定窗口（例如15分钟）内分散调用以提升可靠性。必须显式设置。
- **投递保证**：至少一次（at-least-once）。重试默认24小时、185次（范围60~86,400秒、0~185次），DLQ是Amazon SQS**标准队列**。死信记录包含`EXHAUSTED_RETRY_CONDITION`（`MaximumRetryAttempts`或`MaximumEventAgeInSeconds`），说明撞到了哪个限制。
- **清理**：一次性计划与带结束日期的重复计划可用`ActionAfterCompletion: DELETE`在最后一次运行后自动删除。否则`at()`计划会留在账户中占用配额。
- **输入**：目标`Input`最大256KB，可包含`<aws.scheduler.scheduled-time>`、`<aws.scheduler.execution-id>`、`<aws.scheduler.attempt-number>`等上下文属性。
- **结构**：每账户最多500个计划组，用标签区分成本与归属。目标分为模板目标（SQS、Lambda、Step Functions等）和通用目标（`arn:aws:scheduler:::aws-sdk:服务:API动作`）。
- **配额**：每区域计划10,000,000条（可调），`CreateSchedule`请求速率首尔250 TPS（十个主要区域5,000 TPS），调用限流首尔500 TPS（主要区域1,000 TPS），单条计划读写10 TPS。
- **计费**：每月1,400万次调用免费，超出`$1.00`/百万。免费额度全区合计且不结转。

```bash
aws scheduler create-schedule \
  --name reopen-check-2027q1 \
  --schedule-expression 'at(2027-01-02T09:00:00)' \
  --schedule-expression-timezone 'Asia/Seoul' \
  --flexible-time-window '{"Mode":"OFF"}' \
  --action-after-completion DELETE \
  --target '{
    "Arn": "arn:aws:lambda:ap-northeast-2:111122223333:function:send-report",
    "RoleArn": "arn:aws:iam::111122223333:role/SchedulerRole",
    "Input": "{\"job\":\"report\",\"scheduledTime\":\"<aws.scheduler.scheduled-time>\"}",
    "RetryPolicy": {"MaximumRetryAttempts": 10, "MaximumEventAgeInSeconds": 3600},
    "DeadLetterConfig": {"Arn": "arn:aws:sqs:ap-northeast-2:111122223333:scheduler-dlq"}
  }'
```

Scheduler同样是至少一次，同一条计划可能调用两次目标。目标工作应以计划名称与计划时间为键保持幂等。相反，需要“精确一次”时不要用Scheduler，而应使用Step Functions Standard或消费者幂等设计。

### 4.3 总线、Pipes、Scheduler与Step Functions的选择

| 工具 | 适用场景 |
|---|---|
| EventBridge总线 | 多个消费者订阅同一事件（扇出）、按类型过滤与转换、消费者隔离 |
| EventBridge Pipes | 单源到单目标。从队列或流拉取，过滤、增强、转换，去掉胶水代码 |
| EventBridge Scheduler | 固定时间、周期、时区的API调用。替代cron Lambda |
| Step Functions | 多步骤、分支、长等待（最长1年）、补偿（Saga）、大规模并行、可审计的历史 |

```mermaid
flowchart TD
  Q0["需求"] --> Q1{"定时调用API?"}
  Q1 -->|"是"| SCH["EventBridge Scheduler"]
  Q1 -->|"否"| Q2{"单源到单目标胶水?"}
  Q2 -->|"是"| PIPES["EventBridge Pipes"]
  Q2 -->|"否"| Q3{"多步骤、分支、补偿?"}
  Q3 -->|"是，超过5分钟或精确一次"| SFN["Step Functions Standard"]
  Q3 -->|"是，5分钟内大流量"| SFNE["Step Functions Express"]
  Q3 -->|"否，多消费者扇出"| BUS["EventBridge 总线"]
```

## 5. Step Functions——从工作流类型到JSONata与TestState

### 5.1 Standard与Express——类型创建后不可更改

Step Functions状态机在创建时选择`Standard`（默认）或`Express`，**创建后不能更改**。所以第一版设计就要把运行时间、执行保证和计费放在一起看。

| 项目 | Standard | Express |
|---|---|---|
| 最长运行时间 | 1年 | 5分钟 |
| 执行保证 | 精确一次 | 异步：至少一次；同步：至多一次 |
| 执行历史 | 通过Step Functions API与控制台保留90天 | Step Functions不保存。需启用CloudWatch Logs |
| 执行历史大小 | 25,000条事件 | 5分钟内实际上不限 |
| `.sync`、`.waitForTaskToken` | 支持 | 不支持 |
| Distributed Map | 支持 | 不支持 |
| Activities | 支持 | 不支持 |
| 启动幂等 | 同名执行自动返回幂等响应 | 不管理。同名也会并发执行 |
| 计费 | 状态转换数 | 请求数加运行时间×内存 |

必须精确一次的非幂等工作，例如扣款或启动集群，应选Standard。IoT数据转换、流处理、移动后端这类短时大流量任务适合Express。注意在控制台运行同步Express时，`StartSyncExecution`请求**60秒后过期**；要测试完整5分钟的同步Express，请用SDK或CLI。

### 5.2 费用与实例计算

| 项目 | 单价（us-east-1） | 说明 |
|---|---|---|
| Standard状态转换 | `$0.000025` | 每月4,000次转换免费（永久）。重试与Distributed Map子启动也算转换 |
| Express请求 | `$1.00`/百万 | 控制台测试也计为请求 |
| Express时长（前1,000 GB-小时） | `$0.06000`/GB-小时 | 等于`$0.00001667`/GB-秒 |
| Express时长（接下来4,000 GB-小时） | `$0.03000`/GB-小时 | 更多部分为`$0.01642`/GB-小时 |
| 计费单位 | 时长向上取整到100ms，内存按64MB分块 | 内存估算：50MB + 定义大小 + (载荷大小 × Map与Parallel步骤数) |

官方两个示例能给出直观感受。定义为10KB且无Map时，内存按64MB计费；100万次执行平均30秒，请求`$1.00`加时长`$31.26`，合计**`$32.26`**。Distributed Map示例用Express子执行（30秒、64MB）处理100万个S3对象，Standard父执行产生1,000,005次状态转换：Standard转换`$24.90`（扣除免费4,000次）、Express请求`$1.00`、Express时长520.83 GB-小时 × `$0.06` = `$31.25`，合计**`$57.15`**。要点不是“100万Express子执行要`$57.15`”，而是**Standard父转换占了大头（`$24.90`）**。子执行很多的Distributed Map中，每次子启动也算父转换，因此用`ItemBatcher`减少子执行数会同时降低转换费用。

### 5.3 服务配额

| 项目 | 值 |
|---|---|
| 状态机定义大小 | 1MB（固定） |
| API请求大小 | 1MB |
| 任务、状态、执行的输入输出 | 256KiB |
| 执行历史 | 25,000条事件（超出则执行失败） |
| Standard同时打开的执行为 | 每账户每区域1,000,000 |
| Standard状态转换令牌桶 | us-east-1、us-west-2、eu-west-1为5,000/s；其他区域（含首尔）800/s。可调 |
| Express状态转换 | 无限制 |
| 可重新驱动期限 | 完成后14天 |
| 发布版本与别名 | 每个状态机1,000个与100个 |
| Distributed Map打开的Map Run | 1,000个。可重新驱动1,000次 |

首尔区域Standard状态转换补充速率为800/s，这是大规模编排最先撞到的墙。文档还指出，新账户的状态转换配额起步更低，会随用量自动提高。

### 5.4 Distributed Map——10,000个并行子执行与失败容忍阈值

Map状态有两种模式。Inline Map在父执行内迭代，最多40个并发，与父执行共享25,000条历史与256KiB输入限制。Distributed Map为每次迭代启动**独立的子执行**，最多**10,000个**并行，并可直接从S3读取输入（CSV、JSON等，输入文件最大10GB）。一个Map Run分派子执行的速度为Express 1,000 TPS、Standard 100 TPS。

| 项目 | Inline Map · Distributed Map |
|---|---|
| 并发迭代 | Inline 最多40 · Distributed 最多10,000 |
| 输入 | Inline JSON数组 · Distributed JSON数组或S3对象 |
| 执行历史 | Inline 与父执行共享 · Distributed 每个子执行独立 |
| 子执行计费 | Inline 无 · Distributed 每次子启动计父转换1次 |
| 失败容忍 | Inline 无（整体失败） · Distributed `ToleratedFailurePercentage`、`Count` |
| 批处理 | Inline 无 · Distributed `ItemBatcher`（最多256KiB） |

省略`MaxConcurrency`或设为0时，Step Functions会不加限制地跑10,000个并行子执行。下游是Lambda时会超过账户并发（默认1,000）与函数预留并发，限流会不断堆积。Lambda侧并发计算与SQS批处理可参阅[AWS Lambda实战设计](/zh/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)。失败超过容忍阈值时Map Run会以`States.ExceedToleratedFailureThreshold`失败，但阈值刚被越过时已经启动的子执行可能还会短暂继续。Express子执行至少运行一次，因此子任务必须幂等。

```json
{
  "Type": "Map",
  "Label": "ChargeOrders",
  "ItemReader": {
    "Resource": "arn:aws:states:::s3:getObject",
    "ReaderConfig": {"InputType": "CSV", "HeaderRow": true},
    "Parameters": {"Bucket": "orders-import", "Key": "2027-01-01/orders.csv"}
  },
  "ItemBatcher": {"MaxItemsPerBatch": 100},
  "ItemSelector": {"order": "$$.Map.Item.Value", "index": "$$.Map.Item.Index"},
  "MaxConcurrency": 200,
  "ToleratedFailurePercentage": 1,
  "ItemProcessor": {
    "ProcessorConfig": {"Mode": "DISTRIBUTED", "ExecutionType": "EXPRESS"},
    "StartAt": "Charge",
    "States": {
      "Charge": {
        "Type": "Task",
        "Resource": "arn:aws:states:::lambda:invoke",
        "Parameters": {"FunctionName": "charge-order", "Payload.$": "$"},
        "End": true
      }
    }
  },
  "End": true
}
```

上面示例基于JSONPath状态机。在JSONata状态机中，用`Arguments`代替`Parameters`，`Payload.$`改为把`$states.input`作为表达式传给`Payload`。可以在同一工作流中按状态设置`QueryLanguage`，但在一个状态里混用JSONPath与JSONata字段会被拒绝。

### 5.5 错误处理与Saga——区分重试与补偿

Step Functions错误处理有两条轴：`Retry`与`Catch`。`Retry`处理暂时性错误（限流、超时、服务异常），使用指数退避加**全量抖动**（`JitterStrategy: FULL`）；`Catch`在重试耗尽或出现业务错误时转到补偿或备用路径。

- `States.ALL`在`ErrorEquals`数组中必须**单独出现**，且只能放在最后一个retrier或catcher。`States.Runtime`与`States.DataLimitExceeded`是终结错误，`States.ALL`也捕获不到。
- 每次重试也算一次状态转换。`MaxAttempts`设得大又没有`MaxDelaySeconds`，失败会拖得很久，费用与延迟一起上涨。`JitterStrategy`默认是`NONE`，不显式设置就没有抖动。
- Lambda异步失败可能以`Lambda.Unknown`或`Sandbox.Timedout`出现，同时捕获`Lambda.TooManyRequestsException`、`Lambda.ServiceException`、`States.TaskFailed`更稳妥。

以订单Saga为例，步骤是预占库存 → 支付扣款，扣款失败则进入释放库存的补偿状态。补偿API可能被调用多次，必须按`orderId`等键保持幂等。把Saga状态保存与事件发布放进同一事务的方法见[Saga模式实战设计](/zh/posts/saga-pattern-distributed-transaction-design/)与[Transactional Outbox](/zh/posts/transactional-outbox-pattern/)；事件流向多个消费者并验证最终一致性的全貌见[事件溯源与CQRS](/zh/posts/event-sourcing-cqrs-production-design/)；基于队列的重试与DLQ对比见[消息队列对比](/zh/posts/message-queue-kafka-rabbitmq-sqs-design/)。

```mermaid
flowchart TD
  A["API Gateway 订单请求"] --> B["Standard：校验订单"]
  B --> C["预占库存 Task"]
  C --> D["支付扣款 Task"]
  D -->|"成功"| F["Distributed Map：<br/>100万 Express 子执行"]
  D -->|"失败"| E["Catch：释放库存"]
  F --> G["结算与通知 Task"]
  E --> H["失败响应 + DLQ"]
```

### 5.6 JSONata与工作流变量

2024年11月推出的JSONata与工作流变量改变了状态间的数据传递方式。JSONPath状态使用`InputPath`、`Parameters`、`ResultSelector`、`ResultPath`、`OutputPath`五个字段；JSONata状态缩减为**`Arguments`与`Output`两个字段**，JSONata表达式写成用花括号和百分号包裹的字符串。Step Functions实现基于JSONata 2.0.6，除`$eval`外支持全部函数与运算符，`$eval`用`$parse`替代。

| 项目 | JSONPath | JSONata |
|---|---|---|
| I/O字段 | `InputPath`、`Parameters`、`ResultSelector`、`ResultPath`、`OutputPath` | `Arguments`、`Output` |
| 键写法 | `Payload.$`这类后缀 | 表达式内写`$states.input.x` |
| 采用方式 | 顶层或按状态设置`QueryLanguage`，默认`JSONPath` | 可按状态逐步迁移 |
| 混用 | JSONPath状态里用JSONata字段无效 | JSONata状态里用JSONPath字段无效 |
| 转换时机 | 调用前`Arguments`，调用后`Output` | 相同。`Assign`与`Output`并行求值 |

变量在`Assign`中以JSON对象声明，用美元符号前缀引用。支持`Assign`的状态是`Pass`、`Task`、`Map`、`Parallel`、`Choice`、`Wait`；`Succeed`与`Fail`没有顶层`Assign`。`Choice`规则内与`Catch`内也可以放`Assign`。不能给变量的一部分赋值（不能写`x.y`或`x[2]`）。

实践中最容易出错的四条规则：

1. **先用进入状态时的值求值全部表达式，再赋值。** 同一个`Assign`里把`x`设为`$a`、把`nextX`设为现有的`$x`，`nextX`得到的是旧的`$x`，新的`x`从**下一个状态**开始可见。一个状态的`Assign`与`Output`并行处理，所以该状态的赋值不会自动出现在`Output`中。
2. **大小限制**：单个变量256KiB，单个`Assign`合计256KiB，一次执行全部变量合计10MiB。超过256KiB的数据应放到S3只传键。
3. **作用域**：`Parallel`分支与`Map`迭代有自己的作用域，可以读外层变量，但读不到兄弟分支或其他迭代的变量。内层**不能给外层已赋值的同名变量赋值**。Map与Parallel结束后内部变量消失，结果要通过`Output`带出。`Catch`中的`Assign`例外地写入外层作用域。
4. **Distributed Map例外**：Distributed Map完全读不到外层变量，要通过`ItemSelector`把外层值传给子输入；在内层用与外层相同的变量名会得到“已在上层作用域定义”的错误。

下面的示例用JSONata与变量编写订单Saga状态机。注意`Catch`没有`ResultPath`：JSONata状态下JSONPath字段被禁用，错误信息从`$states.errorOutput`读取。

{% raw %}
```json
{
  "QueryLanguage": "JSONata",
  "StartAt": "Init",
  "States": {
    "Init": {
      "Type": "Pass",
      "Assign": {
        "orderId": "{% $states.input.orderId %}",
        "itemCount": "{% $count($states.input.items) %}"
      },
      "Output": {
        "orderId": "{% $orderId %}",
        "items": "{% $states.input.items %}"
      },
      "Next": "CheckAmount"
    },
    "CheckAmount": {
      "Type": "Choice",
      "Choices": [
        { "Condition": "{% $states.input.total >= 500 %}", "Next": "ReserveStock" }
      ],
      "Default": "ReserveStock"
    },
    "ReserveStock": {
      "Type": "Task",
      "Resource": "arn:aws:states:::lambda:invoke",
      "Arguments": {
        "FunctionName": "reserve-stock",
        "Payload": {
          "orderId": "{% $orderId %}",
          "items": "{% $states.input.items %}"
        }
      },
      "Assign": {
        "reservationId": "{% $states.result.Payload.reservationId %}"
      },
      "Output": "{% $states.result.Payload %}",
      "Retry": [
        {
          "ErrorEquals": ["Lambda.TooManyRequestsException", "Lambda.ServiceException"],
          "IntervalSeconds": 1,
          "MaxAttempts": 4,
          "BackoffRate": 2,
          "MaxDelaySeconds": 30,
          "JitterStrategy": "FULL"
        }
      ],
      "Catch": [
        { "ErrorEquals": ["States.ALL"], "Next": "ReleaseStock" }
      ],
      "Next": "ChargePayment"
    },
    "ChargePayment": {
      "Type": "Task",
      "Resource": "arn:aws:states:::lambda:invoke",
      "Arguments": {
        "FunctionName": "charge-payment",
        "Payload": {
          "orderId": "{% $orderId %}",
          "reservationId": "{% $reservationId %}",
          "idempotencyKey": "{% $orderId & '-pay' %}"
        }
      },
      "Output": "{% $states.result.Payload %}",
      "Catch": [
        { "ErrorEquals": ["States.ALL"], "Next": "ReleaseStock" }
      ],
      "End": true
    },
    "ReleaseStock": {
      "Type": "Task",
      "Resource": "arn:aws:states:::lambda:invoke",
      "Arguments": {
        "FunctionName": "release-stock",
        "Payload": {
          "orderId": "{% $orderId %}",
          "reservationId": "{% $reservationId %}",
          "reason": "{% $states.errorOutput.Cause %}"
        }
      },
      "Output": {
        "status": "COMPENSATED",
        "orderId": "{% $orderId %}"
      },
      "End": true
    }
  }
}
```
{% endraw %}

### 5.7 TestState API——无需部署的状态单元测试

2025年11月20日强化的TestState API无需部署状态机，就能运行单个状态定义（或完整定义中的指定状态）并返回结果。它在所有区域通过AWS CLI与SDK可用，可以被Jest、pytest、JUnit等任意测试框架以HTTP调用，很适合放进CI/CD。

| 选项 | 含义 |
|---|---|
| `mock.result` / `mock.errorOutput` | 模拟成功结果或错误。同一次调用里都提供会报校验错误 |
| `fieldValidationMode` | 按AWS API模型校验模拟响应：`STRICT`（默认）、`PRESENT`、`NONE` |
| `roleArn` | 指定模拟时为可选项，无需配置IAM权限即可测状态逻辑 |
| `stateName` | 在完整状态机定义中测试指定状态。此时`definition`必须是完整状态机 |
| `inspectionLevel` | `INFO`（默认，最终输出）、`DEBUG`（含输入输出处理）、`TRACE`（含HTTP任务请求与响应） |
| `stateConfiguration.retrierRetryCount` | 该Retry已经重试了多少次 |
| `stateConfiguration.errorCausedByState` | Map或Parallel中产生被模拟错误的子状态名 |
| `stateConfiguration.mapIterationFailureCount` | Map迭代中失败的次数 |
| `stateConfiguration.mapItemReaderData` | Distributed Map的`ItemReader`读到的数据 |
| `variables` | 为被测状态预置变量值 |

模拟只能用于`Task`、`Map`、`Parallel`状态，而测试`Map`、`Parallel`、`Activity`、`.sync`、`.waitForTaskToken`时模拟是**必需**的。模拟响应的契约校验不支持HTTP Task、API Gateway、EKS Call、EKS RunJob集成。响应的`status`为成功、`RETRIABLE`、`CAUGHT_ERROR`等，`inspectionData.errorDetails`给出生效的`Retry`索引（`retryIndex`）、退避秒数（`retryBackoffIntervalSeconds`）、捕获错误的`Catch`索引（`catchIndex`）。用`nextState`可以直接验证下一状态。

{% raw %}
```bash
aws stepfunctions test-state \
  --definition '{
    "Type": "Task",
    "Resource": "arn:aws:states:::lambda:invoke",
    "Arguments": {"FunctionName": "charge-payment", "Payload": {"orderId": "{% $orderId %}"}},
    "Retry": [{"ErrorEquals": ["Lambda.TooManyRequestsException"], "IntervalSeconds": 2, "MaxAttempts": 3, "BackoffRate": 2}],
    "End": true
  }' \
  --input '{"orderId": "order-42"}' \
  --variables '{"orderId": "order-42"}' \
  --state-configuration '{"retrierRetryCount": 1}' \
  --mock '{"errorOutput": {"error": "Lambda.TooManyRequestsException", "cause": "Rate exceeded"}}' \
  --inspection-level DEBUG
```
{% endraw %}

该调用返回`status: RETRIABLE`、`retryIndex: 0`、`retryBackoffIntervalSeconds: 4`（2秒 × 2^1）。用pytest写同样的测试如下。

{% raw %}
```python
import json
import boto3

sfn = boto3.client("stepfunctions", region_name="ap-northeast-2")
DEFN = json.load(open("statemachine/order.asl.json"))

def test_payment_throttling_backoff():
    res = sfn.test_state(
        definition=json.dumps(DEFN["States"]["ChargePayment"]),
        input=json.dumps({"orderId": "order-42"}),
        variables=json.dumps({"orderId": "order-42", "reservationId": "rsv-7"}),
        stateConfiguration={"retrierRetryCount": 1},
        mock={"errorOutput": {"error": "Lambda.TooManyRequestsException", "cause": "Rate exceeded"}},
        inspectionLevel="DEBUG",
    )
    assert res["status"] == "RETRIABLE"
    details = res["inspectionData"]["errorDetails"]
    assert details["retryIndex"] == 0
    assert details["retryBackoffIntervalSeconds"] == 4
```
{% endraw %}

TestState验证的是错误处理的真实路径，而不只是定义的语法。在CI里把`retrierRetryCount`从0跑到3，检查每次退避以及耗尽后是否进入补偿状态，就能在部署前发现调整`Catch`顺序或`JitterStrategy`带来的回归。事件边界（总线、Pipes、Scheduler、API Gateway）的内容可与[Amazon API Gateway实战设计](/zh/posts/aws-api-gateway-http-rest-authorizer-throttling-design/)一起看。

## 6. 反模式、诊断命令、故障排查、检查清单

### 6.1 2026年常见的反模式

- **名称混淆**：把控制台的`Custom Event Bus`与`Custom Event Bus - Classic`搞混，用`aws events`创建新总线，或用`aws eventsv2`查询Classic规则。CLI、ARN与控制台名称要一起核对。
- **没有DLQ的订阅者或目标**：Classic重试24小时、185次后丢弃；新订阅者**5分钟、5次**后就放弃。没有DLQ时事件会在故障后悄悄消失。
- **把Classic重试默认值套在新订阅者上**：默认是300秒、5次。迁移时显式设置`MaxRetryAttempts: 185`、`MaxEventAgeInSeconds: 86400`并挂DLQ。
- **FIFO订阅者用Lambda `EVENT`调用**：顺序只在移交到Lambda异步队列之前有效。要用`REQUEST_RESPONSE`，并把函数超时控制在调用超时（最大30秒）以内。
- **FIFO订阅者缺重试策略或DLQ**：一次失败会阻塞所有事件组。重试耗尽后要送入DLQ，订阅者才不会停摆。
- **指望通配符过滤**：新总线订阅者过滤器不支持通配符，直接照搬Classic模式会匹配不到。
- **内容去重加每次都变的`Metadata`**：偏移量或时间戳让每条entry都唯一，什么也抑制不了。改用`DeduplicationId`，或让重复事件的`Metadata`保持一致。
- **Distributed Map不设`MaxConcurrency`**：10,000个子执行超过Lambda并发（默认1,000），限流与DLQ暴增。要按下游限额显式设置。
- **在Express上做非幂等扣款**：异步Express至少执行一次，扣款可能发生两次。需要精确一次就用Standard。
- **混用JSONPath与JSONata字段**：一个状态里同时出现两种语法会被拒绝。用按状态的`QueryLanguage`逐步迁移，并在JSONata状态下不使用`ResultPath`。
- **重试费用爆炸**：重试也是状态转换。要设好`MaxAttempts`、`MaxDelaySeconds`、`JitterStrategy`，对业务错误用`MaxAttempts: 0`关闭重试。
- **遗留一次性Scheduler计划**：`at()`计划运行结束后仍留在账户中占用配额，要加`ActionAfterCompletion: DELETE`。

### 6.2 诊断命令

```bash
# 新总线与订阅者
aws eventsv2 describe-event-bus --event-bus-arn "$BUS_ARN"
aws eventsv2 list-subscribers --event-bus-arn "$BUS_ARN"
aws eventsv2 describe-subscriber --subscriber-arn "$SUB_ARN"

# Classic规则、目标、Archive
aws events list-rules --event-bus-name orders-classic
aws events list-targets-by-rule --rule orders-to-queue --event-bus-name orders-classic
aws events describe-archive --archive-name orders-archive
aws events describe-replay --replay-name orders-replay-0101

# Pipes与Scheduler
aws pipes describe-pipe --name orders-sqs-to-sfn
aws scheduler get-schedule --name reopen-check-2027q1

# Step Functions执行与状态测试
aws stepfunctions describe-execution --execution-arn "$EXEC_ARN"
aws stepfunctions get-execution-history --execution-arn "$EXEC_ARN" --max-items 20
aws stepfunctions test-state --definition file://state.json --input '{"orderId":"order-42"}' --inspection-level DEBUG
```

Classic目标出现`FailedInvocations`时，先看DLQ中的`errorCode`与`errorMessage`，区分投递失败与权限、目标错误（4xx）。新总线通过CloudTrail数据事件与订阅者日志（`LogConfiguration`）确认投递失败。Step Functions则从执行历史中的`TaskFailed`、`TaskTimedOut`事件与重试次数验证`Retry`、`Catch`配置。

### 6.3 按症状排查

| 症状 | 原因 | 处理 |
|---|---|---|
| `aws eventsv2`找不到总线 | 首尔等未支持区域，或那是Classic总线 | 查支持区域；Classic用`aws events` |
| 匹配的事件收不到 | 新过滤器不支持通配符，或作用域不对 | 在`DATA`里用显式列表或不等式。字段可移到`SYSTEM_METADATA` |
| `CreateSubscriber`报`ConcurrentModificationException` | 每条总线同时只能创建或删除一个订阅者 | 改为顺序创建，冲突时退避重试 |
| 发布结果全是`DEDUPLICATED` | 5分钟内用了相同`DeduplicationId`或相同内容 | 正常行为。分别统计`PUBLISHED`与`DEDUPLICATED` |
| 只有部分订阅者收到事件 | 请求超过1MB被整体拒绝，或忽略了逐条`ErrorCode` | 缩小批次，检查每条entry结果 |
| Classic目标一直在重试 | 4xx永久错误也会重试24小时 | 挂目标DLQ，调整`RetryPolicy`，按`errorCode`分类 |
| Archive缺少最后几条事件 | Archive写入有延迟 | 重放前至少等10分钟。记住按事件时间、1分钟间隔处理 |
| Scheduler计划不执行 | 未设置弹性时间窗，或执行角色信任策略不对 | 显式设置`FlexibleTimeWindow`，检查`scheduler.amazonaws.com`信任与权限 |
| Pipes无法调用目标 | 批大小超过目标上限、5分钟限制、并发不足 | 查目标批上限，缩短运行时间，提高并发 |
| Step Functions报`States.DataLimitExceeded` | 载荷超过256KiB | 正文放S3只传键。同时检查变量256KiB上限 |
| Standard报`ExecutionLimitExceeded` | 同时打开的执行为超过100万，或历史超过25,000条 | Map改用Distributed，或拆分执行 |
| Distributed Map下Lambda限流 | 未设`MaxConcurrency`，扩展到10,000 | 按下游并发设`MaxConcurrency`，用`ItemBatcher`减少子执行 |

### 6.4 12项上线检查清单

- [ ] 确认总线类型（新Custom、Classic、Default、Partner）与区域可用性（首尔是否支持）
- [ ] 配置与代码保存完整ARN，考虑改名与重建
- [ ] 显式设置订阅者重试（`MaxRetryAttempts`、`MaxEventAgeInSeconds`）与SQS DLQ
- [ ] Classic目标配置了DLQ与重试策略，并区分永久性4xx错误
- [ ] 检查`PutEvents`逐条`SuccessCode`、`ErrorCode`，不超过1MB请求上限
- [ ] 反映过滤器作用域（`DATA`、`METADATA`、`SYSTEM_METADATA`）与不支持通配符
- [ ] FIFO订阅者有组键（`EventGroupId`）、重试、DLQ与Lambda `REQUEST_RESPONSE`
- [ ] 去重优先用`DeduplicationId`；若用内容去重，`Metadata`保持稳定并核算费用
- [ ] JSONata转换只挂在需要的订阅者上，并测试表达式失败会进入DLQ
- [ ] 按运行时间、执行保证、费用选定Step Functions类型，并记录类型不可更改
- [ ] Distributed Map的`MaxConcurrency`、`ItemBatcher`、失败容忍阈值符合下游限额
- [ ] 在CI中运行TestState，部署前验证Retry与Catch路径

### 6.5 结语

2026年的EventBridge与Step Functions已不止于“收到事件就调Lambda”。总线自带保留、顺序与去重，工作流提供可测试的错误处理与大规模并行。变化虽多，选择标准很简单：**多消费者用总线，1对1胶水用Pipes，有固定时间用Scheduler，有步骤、补偿或长等待用Step Functions**。把总线类型、重试默认值、DLQ、并发与幂等这五件事先定下来，2027年再出现新区域或新功能也不会动摇设计。
