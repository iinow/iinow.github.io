---
layout: post
title: "Kafka Schema Registry 与事件 Schema 版本管理实战设计：Avro、Protobuf 兼容性、Subject 策略与 Spring Kafka"
summary: "以 Schema Registry 8.4.1 和 Apicurio 3.4.1 为基准，梳理 Wire Format、7 种兼容性模式、Avro/Protobuf/JSON Schema 演进规则、Subject 策略、Spring Kafka 配置以及 Data Contracts 迁移规则。"
image: /img/og/kafka-schema-registry-evolution-design-zh.png
image_alt: "Kafka Schema Registry 与事件 Schema 版本管理实战设计：Avro、Protobuf 兼容性、Subject 策略与 Spring Kafka"
category: 开发
lang: zh
ref: kafka-schema-registry-evolution-design
permalink: /zh/posts/kafka-schema-registry-evolution-design/
---

<dl class="facts">
  <div><dt>Confluent SR</dt><dd class="long">8.4.1</dd></div>
  <div><dt>Apicurio</dt><dd class="long">3.4.1</dd></div>
  <div><dt>默认兼容性</dt><dd class="long">BACKWARD</dd></div>
  <div><dt>Wire 头</dt><dd class="long">5<small>B</small></dd></div>
</dl>

当你用 Kafka 交换事件的那一刻，Schema 就不再是代码里的类型，而是生产者与消费者之间的契约。可这份契约没人管的话，改一个字段名的一次发布就能让所有消费者停摆。让反序列化器抛异常的记录不会推进 offset，于是分区永远卡死；新旧消息混在一起的 topic，每次重放读出来的样子都不一样。Schema Registry 给 Schema 加上版本和全局 ID 保存起来，在新版本注册时检查它与现有消费者是否兼容，并让序列化器和反序列化器按这个 ID 取回 Schema。

截至 2026 年 12 月第四周，Confluent Platform `8.4.1`（2026-11，基于 Kafka 4.4）是最新 GA，包含 Schema Registry 的 8.4 加入了 **Logical Types**（用 SQL 类型写 Schema，再转换成 Avro、Protobuf 或 JSON Schema）、新的 **`LOGICAL` 兼容性策略**、内联数据质量规则以及**显式 topic-subject association**。GitHub 上已有下一条线 `8.5.0` 的开发构建（`v8.5.0-933`，2026-12-24）。开源阵营的 Apicurio Registry 最新为 `3.4.1`（2026-12-14，修复 Operator 权限提升 CVE-2026-133354），3.4.0（2026-12-10）让 GitOps 存储正式走出实验阶段。

本文以 **Confluent Schema Registry 8.4.1、Apicurio Registry 3.4.1 和 Spring Boot 4.2.0 / Spring Kafka 4.2.x** 为基准，分六个部分梳理把 Schema 演进上线前需要定下来的设计。

1. 为什么需要 Schema Registry —— Wire Format 与架构、Confluent 与 Apicurio 对比
2. 7 种兼容性模式与各格式的演进规则 —— Avro、Protobuf、JSON Schema、`LOGICAL` 策略、部署顺序
3. Subject 策略与多事件 topic —— 从 `AssociatedNameStrategy` 到 Schema References、ksqlDB 与 Flink 的取舍
4. Spring Boot 4 / Spring Kafka 实战配置 —— 预注册、`use.latest.version` 组合、`ErrorHandlingDeserializer` 与 DLT
5. 如何处理破坏性变更 —— Data Contracts 的 Domain 与 Migration Rules 对比 Inter-topic 迁移
6. 生产环境故障应对与 12 项检查清单

## 1. 为什么需要 Schema Registry —— Wire Format 与架构

### 1.1 把 Schema 放在注册中心之外会怎样

Kafka broker 把消息的值原样存成字节。生产者用 Avro 序列化也好，塞进一个 JSON 字符串也好，broker 都不管，只有消费者用同样的规则去读，数据才有意义。如果 Schema 只写在代码、Wiki 或发布说明里，三件事会垮掉。

- **没有兼容性验证。**有人把 `customerId` 改成 `customer_id` 再发布，注册阶段没有任何地方能拦住。消费者要么在新消息里找不到字段（没有默认值就抛异常），要么在旧消息里读不到新字段。
- **要么每条消息都带上 Schema，要么谁也不知道该用哪一版。**把 Schema 塞进 payload 会让消息变大，不塞则消费者不知道按哪个版本去读。Schema 演进的规则（Avro 的 Schema Resolution、Protobuf 的字段编号）只有在同时知道“写时 Schema”和“读时 Schema”时才成立。
- **没有历史和归属。**某个 topic 经历过哪些 Schema、谁改的、旧消息该用哪版 Schema 读，全都无从得知。出故障时只能翻日志去猜。

Schema Registry 提供三样东西：以 **subject** 为单位管理 Schema 版本历史，给每个版本分配全局唯一的 **schema ID**，并在新版本注册时按 subject 的**兼容性规则**做检查。消息里只带 5 个字节（或一个 ID），消费者凭这个 ID 从注册中心取回 Schema 做反序列化。消息 broker 与队列选型的全貌可以接着看[消息队列对比 — Kafka、RabbitMQ、SQS 实战设计](/zh/posts/message-queue-kafka-rabbitmq-sqs-design/)。

### 1.2 Wire Format —— 魔数字节 `0x00` 加 4 字节 Schema ID

Confluent 序列化器的默认线格式以 5 字节前缀开头。

| 字节 | 区域 | 内容 |
|---|---|---|
| 0 | 魔数字节 | 格式版本，目前始终是 `0x00` |
| 1–4 | Schema ID | 注册中心分配的无符号 4 字节整数，大端序 |
| 5– | Payload | Avro 二进制、Protobuf、JSON Schema 等格式各自的正文 |

比如 schema ID 为 10，消息开头 5 个字节就是 `00 00 00 00 0A`。Protobuf 还会在 schema ID 和正文之间插入一份**消息索引列表**（用 varint 指明是 Schema 文件里哪条消息）。消费者先确认首字节是 `0x00`，再读后 4 字节拿到 ID，调用 `GET /schemas/ids/{id}` 取 Schema（会缓存），然后反序列化。

最近还出现了不带前缀的**头部模式**。在 Confluent Cloud 和较新的客户端（Java `8.1.1`+、Python/Go/.NET `2.13.0`+、JavaScript `1.8.0`+）上，把 `value.schema.id.serializer` 设为 `HeaderSchemaIdSerializer`，payload 保持原样，只在 `__value_schema_id` 头里写入 `0x01` 加 16 字节的 Schema GUID。反序列化器（默认 `DualSchemaIdDeserializer`）先看头，没有就回退到前缀，所以**先升级消费者、再升级生产者**就能零停机切换。它并不完全取代 5 字节格式，而是给仍有很多旧消费者的 topic 的一个渐进选项。

### 1.3 序列化与反序列化流程

```mermaid
sequenceDiagram
  participant P as Producer
  participant SR as Schema Registry
  participant K as Kafka Broker
  participant C as Consumer
  P->>SR: 注册 Schema 请求
  SR-->>P: 兼容性通过，返回 schema ID
  P->>P: 序列化为 0x00 + 4 字节 ID + payload
  P->>K: 发送消息
  K-->>C: 投递消息
  C->>C: 校验魔数字节并取出 ID
  C->>SR: GET /schemas/ids/id
  SR-->>C: 返回 Schema
  C->>C: 用 Schema 反序列化
```

这里有两个重要特性。第一，**schema ID 是全局的，不是按 subject 分配的**。同样的 Schema 内容注册到两个 subject 下，共用同一个 ID。第二，**Schema 查询会缓存**。取过一次的 Schema 留在客户端内存里，注册中心短暂宕机也不影响已有缓存的消息收发。但注册新版本、查询未缓存的 ID、启动新的生产者或消费者都要依赖注册中心。即使把它放在和 Kafka 同一个集群，也要单独设计可用性、超时和缓存 TTL。

### 1.4 Confluent Schema Registry 与 Apicurio Registry

| 项目 | Confluent Schema Registry 8.4.1 | Apicurio Registry 3.4.1 |
|---|---|---|
| 许可 | Confluent Community License。基础功能免费，RBAC、Schema Linking、broker Schema ID Validation、Data Contracts 需要 Enterprise | Apache 2.0 |
| 存储单位 | subject（`<topic>-value` 等） | artifact（group + artifactId），通过 ccompat API 暴露为 subject |
| API | 自有 REST（`/subjects`、`/schemas/ids/{id}`、`/config`） | v3 原生 API，并完整支持 Confluent 兼容 API `/apis/ccompat/v7`、`/v8` |
| 默认线格式 | `0x00` + 4 字节 schema ID + payload | payload `0x00` + 4 字节 contentId（`apicurio.registry.headers.enabled` 默认 false）。Avro 与 Confluent 兼容；Protobuf 默认写 type reference，需要设 `send-type-ref=false` 和 `send-indexes=true` |
| 默认兼容性 | `BACKWARD`，注册时始终强制 | ccompat 兼容性检查接口默认 `BACKWARD`；注册时在 `PUT /config` 明确配置规则之前不强制 |
| 近期变化 | 8.4：Logical Types、`LOGICAL` 策略、内联数据质量规则、显式 topic-subject association | 3.4.0：GitOps 存储正式化、compatibility group 真正生效（之前被忽略）、检查 JSON Schema 2019-09 与 2020-12 |

Apicurio 的 **GitOps 存储**（3.4.0 转正）把注册中心数据声明为 Git 仓库里的 `*.registry.yaml` 文件，sidecar 更新本地克隆后，注册中心定期检测到提交变化，把全部数据加载进非活动的内存数据库做校验，再以 blue-green 方式原子切换。数据只从 Git 单向流向注册中心，修改类 API 返回 `409` 拒绝。它适合希望 Schema 变更走 PR 评审和 CI、又不想运维外部数据库的团队。需要注意的是数据格式 `v0` 已弃用、`v1` 为现行格式，搜索索引和部分 API 等价性仍有缺口。

### 1.5 Broker 校验与客户端序列化的分工

Schema 强制在两个点发生，彼此不能替代。

- **客户端序列化时**：序列化器注册或查询 Schema，注册时由注册中心检查兼容性。Data Contracts 的数据质量规则也在这里执行。
- **Broker 侧 Schema ID Validation**：在 Confluent Server（Enterprise，有 30 天试用）上按 topic 打开 `confluent.value.schema.validation=true` / `confluent.key.schema.validation=true` 后，broker 从线格式中读出 schema ID，确认该 ID 存在于符合 topic 的 subject 命名策略的有效 subject 之下。**它不检查 payload 内容。**null 键或 null 值（tombstone）会通过，一个批次里只要有一条不合法就丢弃整批。`confluent.missing.id.query.range`（默认 `200`）限制超出当前最大 schema ID 的查询范围，默认策略是 `AssociatedNameStrategy`（没有关联时回退到 `TopicNameStrategy`）。

有一个坑：**在 topic 上配置的 subject 策略不会传播到客户端。**broker 校验用的 `confluent.value.subject.name.strategy` 和生产者、消费者的 `value.subject.name.strategy` 要分别对齐，而且 broker 会把 association 结果缓存 `confluent.association.cache.ttl.sec`（默认 300 秒），事后修改 association 最多要 5 分钟才生效。即使不开 broker 校验，也要用 `ErrorHandlingDeserializer` 和 DLT 防止反序列化异常卡死分区，这部分在 [Kafka 消费者重试与 DLQ 实战设计](/zh/posts/kafka-consumer-retry-dlq-design/)里有详细展开。

## 2. 7 种兼容性模式与各格式的演进规则

### 2.1 7 种兼容性模式

兼容性模式定义新 Schema 能读取的数据范围。Confluent Schema Registry 的默认值是 **`BACKWARD`**，不是 `BACKWARD_TRANSITIVE`。

| 模式 | 新 Schema 能读取的数据 | 典型允许变更 | 客户端部署顺序 |
|---|---|---|---|
| `BACKWARD` | 新 Schema 读上一版本写的数据 | 删除字段、新增带默认值的字段 | 消费者先 |
| `BACKWARD_TRANSITIVE` | 新 Schema 读所有历史版本写的数据 | 上述变更对整个历史生效 | 消费者先 |
| `FORWARD` | 上一版本 Schema 读新 Schema 写的数据 | 新增字段、删除带默认值的字段 | 生产者先 |
| `FORWARD_TRANSITIVE` | 所有历史版本 Schema 读新数据 | 上述变更对整个历史生效 | 生产者先 |
| `FULL` | 双向（相对上一版本） | 带默认值的可选字段增删 | 任意顺序 |
| `FULL_TRANSITIVE` | 双向（相对所有历史版本） | 上述变更对整个历史生效 | 任意顺序 |
| `NONE` | 不检查 | 任意 | 无限制 |

Confluent 文档把默认值定为 `BACKWARD`，是因为要能**把消费者回卷到 topic 开头重放**。`FORWARD` 要求提前预见未来的所有变化，而且在 Protobuf 里新增消息类型根本不满足前向兼容，所以文档建议 Protobuf 用 `BACKWARD_TRANSITIVE`。Kafka Streams 只支持 `BACKWARD`。

什么时候需要 `*_TRANSITIVE`？当消费者要做重放、多个消费者落后在不同版本、或者一次部署可能跨版本时，只和上一版本比较是不够的。新 Schema 可能和上一版本兼容，却读不了三个版本之前写的数据。反过来，和全部历史比较会让细小的字段删除不断累积、越改越难，所以历史短、不重放的 topic 保持 `BACKWARD` 也够用。

### 2.2 Avro 演进规则

| 允许的变更 | BW | FW | Full |
|---|---|---|---|
| 新增可选字段 | ✔ | ✔ | ✔ |
| 删除可选字段 | ✔ | ✔ | ✔ |
| 新增必填字段 | | ✔ | |
| 删除必填字段 | ✔ | | |
| 新增 union 分支 | ✔ | | |
| 删除 union 分支 | | ✔ | |
| 标量类型扩展（int→long→float→double、string↔bytes） | ✔ | | |
| 标量类型收窄 | | ✔ | |

Avro 通过比对 reader Schema 与 writer Schema 来解析字段（Schema Resolution）。**这里的“可选字段”指有默认值或可空类型的字段**。新增字段时要给默认值，或让 union 的 `default` 与第一个分支一致。

```json
{
  "name": "couponCode",
  "type": ["null", "string"],
  "default": null
}
```

`["null", "string"]` 配 `"default": null` 时，null 是第一个分支、合法；写成 `["string", "null"]` 再给 `"default": null`，Avro 会以“默认值与第一个分支不一致”拒绝。新增没有默认值的必填字段，新 Schema 读不了旧数据：**不能 Backward，只能 Forward**。删除必填字段，新 Schema 可以忽略旧数据里多出的值（Backward 可以），但旧消费者在新数据里找不到这个字段（不是 Forward）。

名字也是契约的一部分。改 Avro 的 namespace 或 record 名会被当成完全不同的 Schema，用 `specific.avro.reader=true` 的消费者连生成类的映射都会断。非要改名时，要同时调整 Avro `aliases`，并规划好重新生成的类包一起发布。

### 2.3 Protobuf 演进规则

| 允许的变更 | BW | FW | Full |
|---|---|---|---|
| 新增可选字段（如 `optional`） | ✔ | ✔ | ✔ |
| 删除可选字段 | ✔ | ✔ | ✔ |
| 新增必填字段 | | | |
| 删除必填字段 | ✔ | | |
| 新增 oneof 分支 | ✔ | | |
| 删除 oneof 分支 | | ✔ | |
| 标量类型扩展 | ✔ | ✔ | ✔ |
| 标量类型收窄 | ✔ | ✔ | ✔ |

Protobuf 字段的身份是**编号**而不是名字。改名不影响线上字节，但改编号或复用已删除的编号会让旧数据被解成别的字段。Protobuf 官方指南建议删字段时把编号和名字都写进 `reserved`。Confluent Schema Registry 因为有 transitive 检查，能在删除时不强制要求 `reserved`，但如果其他工具会看同一份 Schema，或者你没用 transitive 模式，`reserved` 就是一道保险。

`oneof` 还有额外规则：从 oneof 中删字段是 backward-incompatible；把已有字段移进 oneof 也 backward-incompatible，除非是把单个字段移进全新的 oneof。proto3 的 `optional` 表示显式存在性（presence），属于“可选字段”，增删都是 Full 兼容。还要注意有些其他实现对 Protobuf 的 `FORWARD`、`FORWARD_TRANSITIVE` 不做校验，所以别只记 Confluent 这张表，直接把“Protobuf 默认用 `BACKWARD_TRANSITIVE`”当作原则更稳。

### 2.4 JSON Schema 演进规则与策略

JSON Schema 的规则取决于策略（`compatibilityPolicy`：默认 `STRICT`，或 `LENIENT`）与内容模型（`additionalProperties` 为 `true` 或省略是开放模型，`false` 是封闭模型）的组合。

| 允许的变更 | LENIENT | STRICT + open | STRICT + closed |
|---|---|---|---|
| 新增可选字段 | BW、FW、Full | FW | BW |
| 删除可选字段 | BW、FW、Full | BW | FW |
| 新增必填字段 | FW | FW | 不允许 |
| 删除必填字段 | BW | BW | 不允许 |
| 新增 union/oneof 分支 | BW | BW | BW |
| 删除 union/oneof 分支 | FW | FW | FW |
| 标量类型扩展 | BW | BW | BW |
| 标量类型收窄 | FW | FW | FW |

原因在于内容模型的不对称。**开放模型**允许生产者发送 Schema 未声明的属性，所以新增可选字段只是 Forward；**封闭模型**拒绝未声明的属性，所以新增可选字段只是 Backward。这正是 JSON Schema 很难像 Avro、Protobuf 那样把可选字段增删做成 Full 的原因。`LENIENT` 策略假设稳健性原则（生产者按封闭模型行事、消费者忽略未知属性），因此把可选字段增删当作 Full 允许，但新增 union 分支仍不是 Full。

Confluent Platform 8.4 增加了第三种策略 **`LOGICAL`**。对 JSON Schema 它套用 `STRICT` 规则，同时对 Avro、Protobuf、JSON Schema 全部额外拦截 Flink 或 Iceberg 把 Schema 映射成 SQL 类型时会损坏数据的变更（例如 Avro `long`→`double`、`FULL` 下 Protobuf `int32`→`int64` 扩展被拒、JSON Schema `integer`→`number`、拒绝自引用类型）。`LOGICAL` 与 `FORWARD`、`FORWARD_TRANSITIVE` 永远冲突（首次注册之后每个新版本都会被拒），与 `NONE` 组合则返回错误码 `42203`。全局开启之前，先用 `GET /config/{subject}?defaultToGlobal=true` 找出继承全局配置的 subject，把各 subject 的 `compatibilityPolicy` 固定为它当前继承的策略。兼容性策略与 API 版本管理的同一套思路，可以接着看 [API 版本管理与向后兼容实战设计](/zh/posts/api-versioning-backward-compatibility-design/)和 [gRPC 实战设计](/zh/posts/grpc-production-design/)。

### 2.5 按兼容性模式决定部署顺序

```mermaid
flowchart TB
  subgraph BW["BACKWARD · 新 Schema 读旧数据"]
    direction TB
    A1["1. 在 CI 注册新 Schema"] --> A2["2. 先部署新 Schema 的消费者"] --> A3["3. 再部署新 Schema 的生产者"]
  end
  subgraph FW["FORWARD · 旧 Schema 读新数据"]
    direction TB
    C1["1. 在 CI 注册新 Schema"] --> C2["2. 先部署新 Schema 的生产者"] --> C3["3. 再部署新 Schema 的消费者"]
  end
  subgraph FULL["FULL · 双向兼容"]
    direction TB
    D1["1. 在 CI 注册新 Schema"] --> D2["2. 生产者、消费者<br/>任意顺序部署"]
  end
```

顺序搞错，Schema 明明兼容也会出故障。`BACKWARD` 下先上生产者，等于让旧 Schema 的消费者去读新数据，而 `BACKWARD` 并不保证这个方向。反过来，`FORWARD` 下先上消费者，新 Schema 的消费者可能读不了旧数据。模式用 `PUT /config`（全局）或 `PUT /config/{subject}` 修改，REST 调用会覆盖配置文件里的全局值。

## 3. Subject 策略与多事件 topic

### 3.1 Subject 与 Schema ID

**subject** 是兼容性检查和版本历史的单位。注册新 Schema 会让 subject 内版本加一，并获得新的 schema ID。配置可以按 subject 覆盖，于是全局保持 `BACKWARD`、只让某个 topic 跑 `FULL_TRANSITIVE` 是可行的。topic 名和 subject 名怎么对应，由 **Subject Name Strategy** 决定。

### 3.2 四种 Subject Name Strategy

| 策略 | subject 名 | 兼容性检查范围 | 特点 |
|---|---|---|---|
| `AssociatedNameStrategy` | topic 显式关联的 subject，没有则回退（默认 `TopicNameStrategy`） | 所关联的 subject | Java 客户端 8.3.0+ 默认。关联会阻止 subject 被删除 |
| `TopicNameStrategy` | `<topic>-key`、`<topic>-value` | 整个 topic（所有记录类型） | 默认回退。假定每个 topic 一个 Schema |
| `RecordNameStrategy` | 规范化记录名（FQN） | 所有 topic 中同名记录 | topic 可含多种事件类型，但无 topic 间隔离 |
| `TopicRecordNameStrategy` | `<topic>-<规范化记录名>` | topic 内按记录类型 | topic 可含多种事件类型，各 topic 独立演进 |

**`AssociatedNameStrategy`** 使用的是 Confluent Platform 8.4 引入的**显式 topic-subject association**。在 topic 上设置 `confluent.value.association` 或 `confluent.key.association` 直接指向 subject，新 topic 就能复用已有 subject 的 Schema，而且在该 topic 使用期间这个 subject 不能被删除。在受支持的客户端（Java Confluent 序列化器 8.3.0+，补丁版 8.0.4、8.1.2、8.2.2，`kafka-clients` 4.1.0+，Python/Go 2.14.0+，Node.js 1.9.0+，.NET 2.14.0+）上它是默认值；没有关联时按 `subject.name.strategy.fallback.type` 回退到 `TOPIC`（默认）、`RECORD`、`TOPIC_RECORD`、`NONE`。坑在**老客户端**：Java 8.3.0 之前的版本不读 association，而是按 topic 名拼 subject，结果不是关联的 `Customer`，而是另注册一个 `customer-signups-value`，同一个 Schema 分裂成两个 subject。

`TopicNameStrategy` 最简单，也是 ksqlDB 唯一支持的策略。`RecordNameStrategy` 能把不同记录类型的事件放进一个 topic，但失去了“这个 topic 只有这类事件”的约束（事件类型可以无限增长），而且同名记录在所有 topic 共享同一版本历史。`TopicRecordNameStrategy` 把约束收窄到 topic 内，让不同 topic 容忍不同版本。还有一个差别：用 Replicator 改名复制 topic 时，只有 `RecordNameStrategy` 能复用原 subject。

### 3.3 策略选择结构

```mermaid
flowchart TB
  V["value.subject.name.strategy"] --> T["TopicNameStrategy<br/>subject = topic-value"]
  V --> R["RecordNameStrategy<br/>subject =<br/>com.shop.OrderCreated"]
  V --> TR["TopicRecordNameStrategy<br/>subject =<br/>orders-com.shop.OrderCreated"]
  T --> T1["每个 topic 一个 Schema<br/>ksqlDB 与默认管道"]
  R --> R1["按记录名跨 topic 检查兼容性<br/>一个 topic 多种事件"]
  TR --> TR1["topic 内按记录类型检查<br/>各 topic 可用不同版本"]
```

### 3.4 多事件 topic 与 Schema References

把 `OrderCreated`、`OrderShipped` 等多个事件放进一个 topic，在事件溯源和领域事件流里很常见（见[事件溯源与 CQRS 实战设计](/zh/posts/event-sourcing-cqrs-production-design/)）。有三条路。

1. **`RecordNameStrategy` / `TopicRecordNameStrategy`** —— 每种事件类型独立演进。topic 与类型的约束消失，任何类型都可能落进 topic，下游工具必须知道 subject 名。
2. **Schema References 加包装 Schema** —— 顶层包装记录引用各事件记录（union 或 oneof），用一个 `TopicNameStrategy` 保住 topic 与 Schema 的约束。Schema References 在 Confluent Platform 5.5.0+ 与 Confluent Cloud 上支持 Avro、Protobuf（`import`）和 JSON Schema（`$ref`）。事件类型有限且 ksqlDB 或 Flink 要消费时，这种做法最稳。不过 Avro、JSON Schema 序列化器对顶层 union、oneof 不能自动注册，需要关掉 `auto.register.schemas=false` 并使用 `use.latest.version=true`。
3. **每个 topic 单一事件** —— 最简单，工具兼容性最好。

**ksqlDB** 只用 `TopicNameStrategy`，不支持一个 topic 里有多份 Schema。**Flink SQL** 最推荐 Schema References + `TopicNameStrategy`；使用 `RecordNameStrategy`、`TopicRecordNameStrategy` 的 topic 最初会被推断成 `VARBINARY` 表，必须手动写 subject 名列表：`ALTER TABLE ... SET ('value.format'='avro-registry', 'value.avro-registry.subject-names'='com.example.OrderEvent;com.example.ShipmentEvent')`。每个条目必须同时精确匹配已注册的 subject 名和 Schema 里的规范化记录名，`TopicRecordNameStrategy` 还要带上 topic 名前缀。

### 3.5 怎么选策略

默认用 `TopicNameStrategy`。在 8.3.0+ 客户端和 8.4 注册中心上默认是 `AssociatedNameStrategy`，但没有关联的 topic 会回退到 `TopicNameStrategy`，行为一样。加上显式 association 能获得 subject 删除保护和复用，所以新建 topic 建议建 association。一个 topic 要承载多种事件类型时，先确认是否需要兼容 ksqlDB、Flink：需要就优先 references 加包装，不需要就用 `TopicRecordNameStrategy`。

## 4. Spring Boot 4 / Spring Kafka 实战配置与陷阱

### 4.1 版本与依赖

截至 2026 年 12 月，当前版本线是 Spring Boot `4.2.0`（2026-11-19）、Spring for Apache Kafka `4.2.0`（2026-11-19，`kafka-clients` 4.4.0，Spring Framework 7.1）及补丁 `4.2.1`。**Confluent 序列化器不在 Spring Boot 里。**需要单独引入 `io.confluent:kafka-avro-serializer`（或 `kafka-protobuf-serializer`、`kafka-json-schema-serializer`），版本与 8.4.x 注册中心对齐。Spring Boot 的 Kafka 自动配置会把 `spring.kafka.properties`（公共）以及 `spring.kafka.producer.properties`、`spring.kafka.consumer.properties` 原样传给 Kafka 客户端，所以 Confluent 属性也放在这里。

### 4.2 application.yml 示例

```yaml
spring:
  kafka:
    bootstrap-servers: kafka:9092
    properties:
      schema.registry.url: http://schema-registry:8081
    producer:
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: io.confluent.kafka.serializers.KafkaAvroSerializer
      properties:
        auto.register.schemas: false
        use.latest.version: true
        latest.compatibility.strict: true
    consumer:
      group-id: order-events
      auto-offset-reset: earliest
      key-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      value-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      properties:
        spring.deserializer.key.delegate.class: org.apache.kafka.common.serialization.StringDeserializer
        spring.deserializer.value.delegate.class: io.confluent.kafka.serializers.KafkaAvroDeserializer
        specific.avro.reader: true
```

### 4.3 `auto.register.schemas`、`use.latest.version`、`latest.compatibility.strict` 的组合

这三个设置要一起看。把 Confluent 文档的行为表按生产视角整理如下。

| `auto.register.schemas` | `use.latest.version` | `latest.compatibility.strict` | 行为 |
|---|---|---|---|
| `true`（默认） | 任意 | 任意 | 从对象推导 Schema 并尝试注册；覆盖另外两个设置 —— 只适合开发 |
| `false` | `true` | `false` | 直接使用 subject 最新版本序列化，不做兼容性检查 |
| `false` | `true` | `true`（默认） | 检查最新版本与对象 Schema 是否 backward 兼容，失败则抛异常 |
| `false` | `false`（默认） | 任意 | 按对象推导的 Schema 查询已有 ID；与已注册版本有细微差异时 `Schema not found` |

生产推荐组合是 **CI/CD 预注册 + `auto.register.schemas=false`**。禁止生产者在运行时注册新 Schema，兼容性失败就会发生在构建流水线里、拦住发布。此时 `use.latest.version=true` 让序列化器使用 subject 最新已注册版本，而不是对象推导的版本。把 `latest.compatibility.strict` 降到 `false` 只用于文档点出的特殊情形（Protobuf 的 `google.protobuf.Timestamp` 在客户端变成带前导点的 `.google.protobuf.Timestamp` 这类细微差异、Schema References 组合），并把理由写进注释或 ADR。

### 4.4 CI/CD 中的兼容性检查与预注册

先只检查兼容性、把注册单独成一步，失败原因会很干净。

```bash
# 只检查兼容性，不注册
curl -sS -X POST \
  -H "Content-Type: application/vnd.schemaregistry.v1+json" \
  --data '{"schemaType":"AVRO","schema":"..."}' \
  'http://schema-registry:8081/compatibility/subjects/orders-value/versions/latest?verbose=true'
```

返回的 `is_compatible` 为 `false` 时，`messages` 里会给出每条违规原因。也可以用 Confluent Schema Registry Maven 插件的 `schema-registry:test-compatibility` 与 `schema-registry:register` 目标把同样的检查放进构建。通过后再 `POST /subjects/{subject}/versions` 注册。不要让生产者应用拥有注册权限，只让 CI 注册，这是关键。检查目标版本也要和模式一致：`.../versions/latest` 只查最新一版，`.../versions` 查全部历史（transitive）。

### 4.5 反序列化陷阱与 DLT

- **`specific.avro.reader=true`** —— 默认是 `false`，返回 `GenericRecord`。`@KafkaListener` 参数用生成类接收就会 `ClassCastException`。Protobuf 要设 `specific.protobuf.value.type`（JSON Schema 设具体类型）。
- **`ErrorHandlingDeserializer`** —— 把失败记录转成 `null` 值和 `springDeserializerExceptionValue` 头，让 `poll` 继续。记录监听器看到这个头就不调用监听方法，而是交给错误处理器。批监听器里失败记录会以 `null` 值混在列表中，需要自己判断。
- **DLT 与字节载荷** —— `DefaultErrorHandler` 加 `DeadLetterPublishingRecoverer` 把反序列化失败发到 `<topic>.DLT`（Spring Kafka 3.3 起默认后缀是 `-dlt`）时，记录的值是 `byte[]`。DLT 生产者的值序列化器必须让原始字节透传（例如 `DelegatingByTypeSerializer`），否则写 DLT 本身就会失败。详细配置在 [Kafka 消费者重试与 DLQ 实战设计](/zh/posts/kafka-consumer-retry-dlq-design/)里。
- **删除的 schema ID** —— 反序列化器即使设了 `use.latest.version=true`，仍会先按消息里的 schema ID 查询。文档明确说明，该 ID 被删除后会以 `Schema not found` 反序列化失败。不要硬删除仍被保留消息引用的 subject 或 Schema。
- **注册中心故障** —— Schema 缓存在客户端，已缓存的查询扛得住。新生产者、新消费者启动，注册新版本，以及 `latest.cache.ttl.sec` 过期后重新查询都要等注册中心。要单独设置超时和重试，别让注册中心延迟阻塞应用启动。

### 4.6 Spring Kafka 4.2 值得留意的变化

与 DLT、重试直接相关的是：`DefaultErrorHandler` 和 `DefaultAfterRollbackProcessor` 新增 `maxRecoveryFailures`，当 recoverer 持续抛异常（比如 DLT topic 不可用）时可以停止无限重投。容器还新增 `awaitAsyncResultsOnStop`，停止时最多等 `shutdownTimeout` 让在途异步结果完成并提交 offset。另外批监听与非批监听的观测指标统一成了低基数标签，现有 Prometheus 仪表盘和记录规则可能需要调整标签。

## 5. 如何处理破坏性变更 —— Data Contracts vs Inter-topic 迁移

### 5.1 兼容性模式兜不住的变更

字段改名、语义变了的类型变更、事件的拆分与合并，这些无法通过兼容性规则。此时要么升主版本，让**新旧消费者同时读同一个 topic**，要么**新建 topic**。

### 5.2 Inter-topic 迁移

新建 topic（`orders.v2`），把旧 topic 的数据转换后灌进去，再把消费者迁到新 topic 的精确对应 offset。桥接实现通常有两种。

- **应用双写或 Outbox：**同时按新旧 Schema 发布。双写的原子性用 [Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)的 outbox 表和 relay 解决。
- **从数据源头用 CDC 写入新 topic：**用 [CDC Debezium PostgreSQL 实战设计](/zh/posts/cdc-debezium-postgresql-production-design/)读数据库变更，转换后写入新 topic。

难点是切换点。必须把两个 topic 的 offset 对应起来，让消费者不漏不重地从同一点开始读新 topic，出问题时还能回到同一点。它能做到彻底隔离，代价是较重的运维工作和切换风险；而且不挑注册中心，甚至没有注册中心也能用。

### 5.3 Data Contracts 的 Migration Rules 与 Domain Rules

Confluent Schema Registry 的 **Data Contracts** 从 7.4 起提供**Migration Rules**，用声明式规则在同一个 topic 内迁移破坏性变更。前提很明确：**只在 Confluent Enterprise 或 Confluent Cloud 的 Stream Governance Advanced 套餐上可用**，Community 版没有。自管理部署需要在 Schema Registry 属性中加入 `resource.extension.class=io.confluent.kafka.schemaregistry.rulehandler.RuleSetResourceExtension`。

步骤是这样的。

1. 在 subject 配置里设置 `compatibilityGroup`。例如在 Schema 的 `metadata.properties` 放一个任意键 `application.major.version`，把 `compatibilityGroup` 设为该键，兼容性检查就只在相同值的版本之间比较。
2. 带着 `application.major.version: "2"` 元数据注册新的主版本 Schema。1→2 即使不兼容也能通过。
3. 给新 Schema 附加 `migrationRules`。`UPGRADE` 供新消费者读旧消息时执行，`DOWNGRADE` 供旧消费者读新消息时执行，`UPDOWN` 两者都跑。版本相差两个以上主版本时会按 1→2→3 传递执行。
4. 把消费者固定到某个组：`use.latest.with.metadata=application.major.version=2` 加 `latest.cache.ttl.sec=300`，就只看该组的最新 Schema。

```json
{
  "ruleSet": {
    "migrationRules": [
      {
        "name": "changeSsnToSocialSecurityNumber",
        "kind": "TRANSFORM",
        "type": "JSONATA",
        "mode": "UPGRADE",
        "expr": "$merge([$sift($, function($v, $k) {$k != 'ssn'}), {'socialSecurityNumber': $.'ssn'}])"
      },
      {
        "name": "changeSocialSecurityNumberToSsn",
        "kind": "TRANSFORM",
        "type": "JSONATA",
        "mode": "DOWNGRADE",
        "expr": "$merge([$sift($, function($v, $k) {$k != 'socialSecurityNumber'}), {'ssn': $.'socialSecurityNumber'}])"
      }
    ]
  }
}
```

加入 `io.confluent:kafka-schema-rules` 依赖后，JSONata 执行器会以 `JSONATA` 类型注册。Avro、Protobuf、JSON Schema 都有 JSON 表示，规则就在 JSON 层面转换消息。所有消费者升级完成后，`DOWNGRADE` 规则可以去掉。

**Domain Rules** 是针对 Schema 本身的质量与转换规则。`kind` 是 `CONDITION` 或 `TRANSFORM`，`mode` 是序列化时的 `WRITE`、反序列化时的 `READ`、或两者兼有的 `WRITEREAD`。`type` 是通用表达式语言 CEL（`CEL`，字段级为 `CEL_FIELD`）或 JSONata；`onSuccess`、`onFailure` 默认是 `NONE`、`ERROR`，双模式规则像 `WRITEREAD` 用逗号写两个动作（例如 `"NONE,ERROR"`）。消息级 CEL 规则会收到 `message` 变量，敏感字段可以打上 `confluent:tags: ["PII"]` 这样的标签与策略关联。8.4 允许把内联数据质量规则写在 Schema 正文里，只有在客户端启用 `validation.rules.execution` 时、且在序列化阶段执行，并且会作用于被引用的 Schema（普通规则只作用于根 Schema）。8.4 还给 `CEL`、`CEL_FIELD` 执行器加了 Decimal、timestamp、Variant 函数。

限制也要清楚：规则一般只对根 Schema 执行（内联规则例外）；Confluent Cloud 上的 Kafka Connect 不支持执行规则；Flink SQL 与 ksqlDB 在两个平台上都不执行规则；非 Java 客户端还不支持 `DLQ` 动作，JavaScript 和 .NET 不支持 Protobuf 迁移规则；Control Center 的 Schema 视图不显示元数据与规则。

### 5.4 同 topic 内迁移流程

```mermaid
sequenceDiagram
  participant P as Producer v2
  participant T as 同一 topic orders
  participant C1 as 旧消费者 v1
  participant C2 as 新消费者 v2
  P->>T: 按 v2 Schema 写入
  T-->>C1: 投递 v2 消息
  C1->>C1: DOWNGRADE 规则转成 v1
  T-->>C2: 投递已有的 v1 消息
  C2->>C2: UPGRADE 规则转成 v2
```

### 5.5 开源与替代策略对比

| 策略 | 注册中心 | 切换风险 | 成本 | 适用场景 |
|---|---|---|---|---|
| Inter-topic 迁移 | 任意 | 中（offset 对应与回滚） | 搭建与运维负担大 | 没有规则执行器的 Apicurio 或开源组合、想彻底隔离 topic |
| Migration Rules | Confluent Enterprise / Cloud Advanced 7.4+ | 低 | 许可证 | 新旧消费者在同一 topic 共存并逐步切换 |
| 消费者 upcasting | 任意 | 低 | 应用代码 | 事件少且转换简单，思路同[事件溯源与 CQRS 实战设计](/zh/posts/event-sourcing-cqrs-production-design/)里的 upcaster |
| 新 topic 并行发布（Outbox） | 任意 | 低 | topic 与桥接管理 | 需要长期共存且方便回滚 |

Apicurio Registry 3.4.1 有 `VALIDITY`、`COMPATIBILITY`、`INTEGRITY`、`GOVERNANCE` 内容规则，以及从 3.4 起真正参与比较的 compatibility group。但它没有 Confluent 那种用 JSONata、CEL 在版本间转换消息的执行器，所以走开源路线时，现实选择是 Inter-topic 迁移或消费者 upcasting。

## 6. 生产故障应对与检查清单

### 6.1 常见故障与应对

| 症状 | 常见原因 | 应对 |
|---|---|---|
| 序列化时 `Schema not found` | 设了 `auto.register.schemas=false`，但客户端推导的 Schema 与已注册版本有细微差异（Protobuf 前导点、引用版本） | `use.latest.version=true`，必要时 `latest.compatibility.strict=false`，对齐生成的描述符 |
| 注册时 `409 Conflict` | 违反兼容性 | 用 `?verbose=true` 看违规内容，复核模式或变更 |
| 消费者分区卡住、同一异常反复出现 | 魔数字节损坏或 schema ID 已删除的 poison pill | `ErrorHandlingDeserializer` 加 DLT，并配告警 |
| 老消费者读新消息失败 | `BACKWARD` 下先部署了生产者、删除了必填字段 | 遵守各模式的部署顺序，考虑 transitive |
| 同一个 Schema 出现两个 subject | 老客户端读不了 association | 升级到受支持版本（Java 8.3.0+ 等），清理重复 subject |
| 重放失败 | subject 或 Schema 被硬删除 | 限制删除策略，用 association 保护 |
| 注册中心故障导致启动或注册失败 | 查询未缓存 ID、注册新版本 | 检查注册中心可用性、超时、重试和 `latest.cache.ttl.sec` |

### 6.2 12 项实战检查清单

- [ ] 每个 topic 都有事件契约（Schema、负责人、兼容性模式），并明确了是否沿用默认的 `BACKWARD`。
- [ ] 需要重放或多个消费者落后的 topic 评估了 `BACKWARD_TRANSITIVE` 或 `FULL_TRANSITIVE`，Protobuf 默认用 `BACKWARD_TRANSITIVE`。
- [ ] 定好了 Subject 策略，客户端版本支持 `AssociatedNameStrategy`（Java 8.3.0+ 等）。
- [ ] 生产环境的生产者设置 `auto.register.schemas=false`，只有 CI/CD 注册 Schema。
- [ ] CI 必须通过 `/compatibility/subjects/{subject}/versions/latest?verbose=true` 或 Maven `test-compatibility` 才允许发布。
- [ ] 有意识地选了 `use.latest.version` 与 `latest.compatibility.strict` 的组合，并文档化 `strict=false` 的理由。
- [ ] 消费者包在 `ErrorHandlingDeserializer` 里，确认了 `specific.avro.reader=true`（或 Protobuf 具体类型），反序列化失败送往 DLT。
- [ ] 把各模式的部署顺序（Backward 消费者先、Forward 生产者先）写进了发布流程。
- [ ] 定了删除策略和 association 保护，确保保留消息引用的 subject、schema ID 不会被删。
- [ ] 如果用 broker 侧 Schema ID Validation：确认了 Enterprise 许可、`confluent.value.schema.validation`，以及 broker 与客户端 subject 策略一致。
- [ ] JSON Schema 定了 `STRICT`、`LENIENT` 策略和 `additionalProperties`，全局开启 `LOGICAL` 前检查了继承的 subject。
- [ ] 破坏性变更有明确处理路线（Inter-topic 迁移、Migration Rules 或消费者 upcasting），并检查了注册中心故障、缓存 TTL 与监控。

### 6.3 相关文章

- [Kafka 消费者重试与 DLQ 实战设计](/zh/posts/kafka-consumer-retry-dlq-design/)
- [Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)
- [CDC Debezium PostgreSQL 实战设计](/zh/posts/cdc-debezium-postgresql-production-design/)
- [事件溯源与 CQRS 实战设计](/zh/posts/event-sourcing-cqrs-production-design/)
- [消息队列对比 — Kafka、RabbitMQ、SQS 实战设计](/zh/posts/message-queue-kafka-rabbitmq-sqs-design/)
- [API 版本管理与向后兼容实战设计](/zh/posts/api-versioning-backward-compatibility-design/)
- [gRPC 实战设计](/zh/posts/grpc-production-design/)

---

Schema 演进的关键不是“把 Schema 写好”，而是**在注册那一刻让机器判断这次变更会破坏什么**。无论用 Confluent Schema Registry 8.4.1 还是 Apicurio Registry 3.4.1，线格式与 schema ID、按 subject 的兼容性模式、与模式匹配的部署顺序这些原则都一样。关掉生产者的自动注册、让 CI 做兼容性把关、把客户端换到支持 `AssociatedNameStrategy` 的版本，并用 Migration Rules 或 Inter-topic 迁移隔离破坏性变更，Schema 变更就会成为发布流程的一部分，而不是一次故障。
