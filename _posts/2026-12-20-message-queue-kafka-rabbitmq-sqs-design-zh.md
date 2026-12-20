---
layout: post
title: "消息队列实战选型与设计：Kafka、RabbitMQ 与 AWS SQS 对比、顺序与 DLQ"
summary: "Kafka 4.4 的 Share Group、RabbitMQ 4.4 的 Quorum Queue 与三种延迟模式、AWS SQS 的 FIFO、可见性超时与部分批处理失败，梳理三大消息队列的选型与投递保证、顺序、DLQ 设计。"
image: /img/og/message-queue-kafka-rabbitmq-sqs-design-zh.png
image_alt: "消息队列实战选型与设计：Kafka、RabbitMQ 与 AWS SQS 对比、顺序与 DLQ"
category: 开发
lang: zh
ref: message-queue-kafka-rabbitmq-sqs-design
permalink: /zh/posts/message-queue-kafka-rabbitmq-sqs-design/
---

<dl class="facts">
  <div><dt>Kafka</dt><dd>4.4.0</dd></div>
  <div><dt>RabbitMQ</dt><dd>4.4.2</dd></div>
  <div><dt>SQS 上限</dt><dd>12<small>小时</small></dd></div>
  <div><dt>Share Group</dt><dd>KIP-932</dd></div>
</dl>

## 选消息队列，“保证什么”比“选哪个”更重要

“Kafka 和 RabbitMQ 哪个更好？”这个问题没有好答案。它们并不是解决同一个问题的工具。Kafka 是一个 **事件日志**，长期保存记录，并让多个消费者组从各自的 offset 重新读取；RabbitMQ 以 **Broker 路由消息、消费者处理后 ACK 的队列** 为核心；AWS SQS 则把这种队列作为 **托管 API** 提供。三者表面上都是“异步地交出工作”，但投递保证、顺序、重处理和延迟的设计方式完全不同。

生产环境中的事故往往不是“队列选错了”，而是 **对保证做了错误假设**。当“队列只会投递一次”“消息按顺序到达”“ACK 前挂掉会重来”“进了 DLQ 就结束了”这些假设与真实行为不符时，就会出现重复扣款、状态乱序、无限重试和队列积压。

截至 2026 年 12 月，三款产品的最新基准如下。

- **Apache Kafka 4.4.0**（2026-10-22）—— 4.0 起移除 ZooKeeper，仅支持 KRaft；新的消费者组协议 **KIP-848** 已 GA。**KIP-932 Queues for Kafka（Share Group）** 在 4.2（2026-02-17）达到生产可用，4.4.0 新增 **KIP-1191 Share Group DLQ**。
- **RabbitMQ 4.4.2**（2026-12-14）—— 4.0 移除了经典队列镜像，4.3.0 移除了 CQv1 存储。标准架构是基于 Raft 的 **Quorum Queue**；继 4.3 的 delayed retry 与 consumer timeout 之后，4.4 新增 **Delayed Messages**、**Deferred Messages** 与 **AZ 感知成员放置**。
- **Amazon SQS** —— Standard 与 FIFO 两种队列、High Throughput FIFO 模式、Lambda 部分批处理响应（`ReportBatchItemFailures`），以及可见性超时最长 12 小时这一硬上限。

本文分六个部分，整理在运维中直接要用到的内容。

1. 日志 vs Broker vs 托管队列 —— 架构与选型标准
2. Apache Kafka 4.4 —— 事件流与 KIP-932 Share Group
3. RabbitMQ 4.4 —— Quorum Queue 与三种消息延迟模式
4. AWS SQS —— Standard、FIFO、可见性超时与部分批处理失败
5. 投递保证、幂等性、顺序与 DLQ 设计模式
6. 实战故障排查与选型清单

Kafka 消费者的重试与 DLQ 实现细节见 [Kafka 消费者重试与 DLQ 实战设计](/zh/posts/kafka-consumer-retry-dlq-design/)，与数据库事务一起写出事件的方法见 [Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)。

## 1. 日志 vs Broker vs 托管队列 —— 架构与选型标准

### 1.1 三款产品核心对比

| 项目 | Apache Kafka 4.4 | RabbitMQ 4.4 | Amazon SQS |
|---|---|---|---|
| 核心模型 | 分区化的追加日志 | Broker 路由加队列 | 托管分布式队列（Pull API） |
| 消息生命周期 | 保留到保留期结束（可重放） | ACK 后消失（Streams 另算） | 删除后消失（不可重放） |
| 消费单位 | 消费者组按分区 offset；Share Group 用记录级锁 | 队列加消费者预取，逐条 ACK | 逐条 ReceiptHandle 与可见性超时 |
| 顺序 | 分区（Key）内保证 | 单队列 FIFO，重投可能乱序 | Standard 尽力而为，FIFO 在 MessageGroupId 内保证 |
| 投递保证 | 默认至少一次（事务可选 EOS） | 至少一次（手动 ACK） | Standard 至少一次；FIFO 组内保序，投递仍至少一次 |
| 延迟与定时 | 不内置（另建主题与调度器） | 4.3 delayed retry，4.4 delayed 与 deferred messages | `DelaySeconds` 最长 15 分钟，可见性超时 |
| 路由 | 主题订阅、Key 哈希分区 | exchange（direct、topic、fanout、headers） | 按队列，无路由 |
| 运维负担 | Broker、KRaft、分区、再均衡 | Erlang 集群、队列、策略 | AWS 托管；IAM、配额、DLQ |
| 适用场景 | 事件流、日志采集、重放与分析管道 | 任务分发、复杂路由、定时与顺序控制 | AWS 原生异步任务、Serverless 集成 |

### 1.2 模型差异 —— Pull 日志、Push/ACK 队列、托管 Pull

**Kafka 是“日志”。** 生产者把记录追加到分区末尾，消费者从自己的 offset 读取。Broker 只按消费者组维护 offset，不跟踪每条消息的确认。因此同一主题可以被多个消费者组各自从头读取，保留期内随时可以重放。代价是 **分区数决定并行度上限**，同一分区内一条慢记录会阻塞后面的记录。

**RabbitMQ 是“Broker 推送的队列”。** 生产者把消息发到 exchange，exchange 按绑定规则路由到队列。队列中的消息在预取上限内推送给消费者，只有消费者发送 `basic.ack` 后才从队列移除。ACK 前连接断开或超时，消息会被重新投递。消息只在队列中存在，所以“重读昨天的消息”不是它的用途（那是 Streams 或 Kafka）。这种模型擅长 **exchange、绑定、优先级、TTL、DLX、延迟** 等精细控制，以及通过每消费者预取实现自然背压。

**Amazon SQS 是“托管 Pull 队列”。** 消费者用 `ReceiveMessage` 取出消息后，在 **可见性超时** 内其他消费者看不到它。处理完调用 `DeleteMessage` 才会消失；超时内没删或进程崩溃，消息会自动重新可见。也就是说，**可见性超时就是 ACK 租约**。采用消费者主动拉取的模型，没有 Broker 主导的 push 背压，靠轮询或 Lambda 事件源映射拉取。

### 1.3 选型决策流

```mermaid
flowchart TD
  A["之后需要重新读取或重放消息吗?"] -->|"是"| B["是多个消费者独立读取的事件流吗?"]
  B -->|"是"| K["Apache Kafka"]
  B -->|"不是，是任务队列"| C["需要复杂路由、延迟、优先级或定时吗?"]
  A -->|"否"| C
  C -->|"是"| R["RabbitMQ Quorum Queue"]
  C -->|"否"| D["优先考虑 AWS 托管、运维负担最小吗?"]
  D -->|"是"| S["Amazon SQS"]
  D -->|"否"| R
```

常见的错误是 **把 Kafka 当任务队列用** 和 **把 SQS 当事件存储用**。在 Kafka 主题里放任务并期待“只处理一次”，会因为消费者组 offset 提交时机而产生重复，且一条慢消息会堵住整个分区。反过来，把“需要重处理的事件”只放进 SQS，删除或过期的消息无法恢复。2026 年的 Kafka 通过 KIP-932 Share Group 提供了 **记录级并行** 这种接近队列的模型，但它仍建立在分区、保留期、offset 的日志模型之上，必须理解这一点再用。

还有一个跨产品的问题：**双写**。数据库提交和消息发送不在同一事务里时，需要用 outbox 模式把发送责任拆出来（详见 [Transactional Outbox](/zh/posts/transactional-outbox-pattern/)）。重试风暴与故障传播，则把 [熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/) 的原则直接应用到队列消费者上。

## 2. Apache Kafka 4.4 —— 事件流与 KIP-932 Share Group

### 2.1 Kafka 4.4.0 基准

Apache Kafka 4.4.0 于 2026-10-22 发布（自 4.3.0 起 25 个 KIP、963 个提交）。当前支持线为 4.4、4.3.2、4.2.2。

| 项目 | 内容 |
|---|---|
| 4.4.0 发布 | 2026-10-22，25 个 KIP |
| 4.3.2 发布 | 2026-10-23，修复 tiered storage 大小保留与时间索引截断相关的两处数据丢失缺陷 |
| ZooKeeper | 4.0 起移除，仅支持 KRaft |
| Java 要求 | Broker 与 Connect 需 Java 17 及以上，客户端 Java 11 及以上，支持 Java 25 |
| 新消费者组协议 | KIP-848，4.0 GA。由 Broker 计算分配，增量协作式再均衡 |
| Share Group | KIP-932，4.2 达到生产可用；4.4.0 新增 KIP-1191 DLQ |

### 2.2 传统 Consumer Group 的分区级并行上限

传统 Kafka Consumer Group 的并行度由 **分区数** 固定。12 个分区配 20 个消费者，有 8 个会空闲。反之，12 个分区若消息集中在某个 Key（例如大客户 ID），只有一个分区很热，其余空闲。分区内按 offset 顺序处理，一条记录因重试被长时间占用，后面的记录也会在同一消费者上等待。团队通常通过调整 Key、增加分区、引入重试主题与 DLT 来绕过（[Kafka 消费者重试与 DLQ 实战设计](/zh/posts/kafka-consumer-retry-dlq-design/)）。

### 2.3 KIP-932 Queues for Kafka —— Share Group

Share Group 把同一主题的工作 **按记录而不是按分区** 分配。12 个分区配 20 个 Share Consumer 也不会浪费。关键机制如下。

- **记录级获取锁（acquisition lock）**：`poll` 取到的记录在一段时间内对其他消费者不可见。默认 30 秒（Broker 配置 `group.share.record.lock.duration.ms`，客户端用 `share.record.lock.duration.ms` 请求，并受 Broker 的 min/max 约束）。
- **三种显式 ACK**：按处理结果返回 `ACCEPT`（成功，归档）、`RELEASE`（临时失败，可重投）、`REJECT`（永久失败，不再投递）。默认 `share.acknowledgement.mode=implicit`；要逐条控制需设为 `explicit`，并在下次 poll 前确认所有记录。
- **投递次数上限**：锁过期或被 RELEASE 的记录回到 Available，delivery count 递增。默认上限 `group.share.delivery.count.limit=5`（最小 2，最大 10），超过后归档、不再投递。该计数是近似值，不保证精确的重投次数。
- **SPSO（Share Partition Start Offset）**：每个分区指向尚未完成的最小 offset，记录完成后前进。因此 Share Group **不保证 Key 顺序**。同 Key 事件必须有序时，仍要使用基于 Key 分区的传统 Consumer Group。
- **4.2 达到生产可用**：经历 4.0 EA、4.1 预览后，4.2（2026-02-17）达到生产可用，并加入锁续租 **RENEW**（KIP-1222）、获取模式 `ShareAcquireMode` 的 `batch_optimized` 与 `record_limit`（KIP-1206），以及 Share Group lag 指标（KIP-1226）。

| 项目 | Consumer Group | Share Group（4.2+） |
|---|---|---|
| 处理单位 | 按分区分配 | 按记录加锁 |
| 并行上限 | 分区数 | 记录级，与分区数无关 |
| 顺序保证 | 分区内 offset 顺序 | 无（并发处理，完成顺序无关） |
| 重投 | offset 提交前故障或 `seek` | 锁过期、RELEASE 自动重投 |
| 毒消息处理 | 重试主题、DLT（如 Spring Kafka） | REJECT、投递上限、4.4 的 DLQ |
| 适用场景 | 事件溯源、有序流处理、CDC | 大批量任务队列、慢任务混杂、缓解分区热点 |

### 2.4 KIP-1191 —— Share Group 的 DLQ（Kafka 4.4.0）

4.4.0 的 Share Group DLQ 把 **被拒绝（REJECT）或超过最大投递次数的记录** 移到专用的 DLQ 主题。

- 把集群特性 `share.version` 升级到 **2** 后 DLQ 才启用。
- 在 Share Group 动态配置 `errors.deadletterqueue.topic.name` 指定 DLQ 主题名（默认 `""`，未启用）。
- DLQ 主题名必须以集群动态配置 `errors.deadletterqueue.topic.name.prefix`（默认 `dlq.`）开头。
- 若手动创建 DLQ 主题，要把该主题的动态配置 `errors.deadletterqueue.group.enable` 设为 `true`；开启集群配置 `errors.deadletterqueue.auto.create.topics.enable`（默认 `false`）可自动创建。
- DLQ 记录默认只带 **原记录元数据**（组、主题、分区、offset、投递次数）。要复制原始记录正文，需把 `errors.deadletterqueue.copy.record.enable` 设为 `true`。

使用显式 ACK 的 Java 客户端示例如下。

```java
Properties props = new Properties();
props.put("bootstrap.servers", "broker1:9092,broker2:9092");
props.put("group.id", "order-work-share");
props.put("share.acknowledgement.mode", "explicit");
props.put("key.deserializer", "org.apache.kafka.common.serialization.StringDeserializer");
props.put("value.deserializer", "org.apache.kafka.common.serialization.StringDeserializer");

try (KafkaShareConsumer<String, String> consumer =
         new KafkaShareConsumer<>(props, new StringDeserializer(), new StringDeserializer())) {
    consumer.subscribe(List.of("orders.work"));
    while (true) {
        ConsumerRecords<String, String> records = consumer.poll(Duration.ofSeconds(1));
        for (ConsumerRecord<String, String> record : records) {
            try {
                process(record);                                  // 必须实现幂等
                consumer.acknowledge(record, AcknowledgeType.ACCEPT);
            } catch (TransientException e) {
                consumer.acknowledge(record, AcknowledgeType.RELEASE); // 稍后重投
            } catch (PermanentException e) {
                consumer.acknowledge(record, AcknowledgeType.REJECT);  // 进入 DLQ
            }
        }
        consumer.commitAsync();
    }
}
```

用 `kafka-share-groups.sh` 查看 Share Group。

```bash
kafka-share-groups.sh --bootstrap-server broker1:9092 --describe --group order-work-share
```

### 2.5 KIP-848 与 Spring 配置示例

KIP-848 是由 Broker 计算成员分配、客户端只接收增量更新的新消费者组协议。它在 Kafka 4.0（2025-03-18）GA，再均衡比经典协议安静得多。但客户端默认仍是 `classic`，需要显式开启。

```yaml
# application.yml（Spring Kafka 4.x + kafka-clients 4.4.0）
spring:
  kafka:
    bootstrap-servers: broker1:9092,broker2:9092
    consumer:
      group-id: order-consumer
      enable-auto-commit: false
      auto-offset-reset: earliest
      properties:
        group.protocol: consumer          # KIP-848 新协议
    listener:
      ack-mode: record
      concurrency: 6
```

- 设置 `group.protocol=consumer` 后，组使用 `group.consumer.session.timeout.ms`（默认 45000）、`group.consumer.heartbeat.interval.ms`（默认 5000）和 `group.consumer.assignors`。
- Share Group 与普通消费者组可以订阅同一主题，但不能共用一个组 ID。作为任务队列的主题应使用专用的 Share Group。
- 顺序敏感的事件（如订单状态流转）应使用基于 Key 分区的传统 Consumer Group，而不是 Share Group。
- 再均衡与重试陷阱见 [Kafka 消费者重试与 DLQ 实战设计](/zh/posts/kafka-consumer-retry-dlq-design/)，链路追踪传播见 [OpenTelemetry 分布式追踪实战设计](/zh/posts/opentelemetry-distributed-tracing-design/)。

## 3. RabbitMQ 4.4 —— Quorum Queue 与三种消息延迟模式

### 3.1 4.x 之后的标准架构 —— Quorum Queue

RabbitMQ 4.x 清理了经典队列的旧高可用功能。

- **经典队列镜像在 4.0 移除。** 需要复制高可用时使用 Quorum Queue。
- **CQv1 存储在 4.3.0 移除。** 将 `x-queue-mode` 设为任意值，或将 `x-queue-version` 设为 `1`，声明队列都会失败。4.2 已迁移到 CQv2 的经典队列继续工作。
- 从 4.3.0 起，`transient_nonexcl_queues`（非持久、非排他的经典队列）默认禁用。
- **4.4.x 最低要求 Erlang/OTP 27.0**，4.4 支持 Erlang 28 与 29（在 Erlang 29 上，后量子 TLS 1.3 组 `x25519mlkem768` 成为默认首选）。

**Quorum Queue 是基于 Raft 共识的复制队列。** 默认 3 个成员，必须有超过半数（2 个）存活才能写入与消费。Leader 接收的消息复制到多数派后才确认，所以一个节点宕机队列仍可用，Leader 无丢消息地切换。代价是 Raft 复制与 fsync 带来的延迟高于经典队列，且占用成员数倍的存储。

### 3.2 何时用 Quorum Queue，何时不用

| 维度 | 标准 |
|---|---|
| 适合 | 需要持久性的任务队列；需要顺序、优先级、延迟的业务消息；用 DLX 隔离毒消息 |
| 成员数 | 默认 3。5 节点集群用 5 成员写延迟与成本过高，通常仍用 3 |
| 队列数量 | 不建议远超 5,000 个 Quorum Queue（成员与 Raft 状态开销） |
| 不适合 | 临时的超低延迟任务、常年 500 万条以上积压、大规模扇出 |
| 替代方案 | 上述场景用 Streams；需要分区与保留语义时用 Kafka |

从 4.3 起，Quorum Queue 可以把超过 **delivery-limit**（默认 20）的重投消息送入 DLX 或删除，并可通过 **consumer timeout** 回收长时间未 ACK 的消息。从 4.4.0 起，修改 `delivery-limit` 策略会作用于已有队列，移除策略则恢复默认 20。负值表示不限。

### 3.3 三种延迟模式 —— Delayed Message、Delayed Retry、Deferred Message

RabbitMQ 4.4 的 Quorum Queue 以三种不同含义处理延迟。名字相似，但目的不同。

| 模式 | 引入版本 | 配置方式 | 行为 | 解决的问题 |
|---|---|---|---|---|
| Delayed Message（发布延迟） | 4.4 | `x-opt-delivery-time`（Unix 毫秒） | 立即路由与复制，但到指定时刻才投递给消费者 | “15 分钟后处理”、定时执行、冷却期 |
| Delayed Retry（重投延迟） | 4.3 | `x-delayed-retry-type`、`-min`、`-max`，或重投时的 `x-opt-delivery-time` | 被拒绝、nack、退回的消息留在队列内延迟状态，按线性退避重投 | 临时性失败重试（下游故障、限流） |
| Deferred Message（暂存与重排） | 4.4 | AMQP 1.0 `modified` outcome 携带 `x-opt-deferral-token` 与 `x-opt-delivery-time` | 前提未满足时带令牌暂存，条件就绪后凭令牌立即取出 | 乱序重排（Resequencer）、等待依赖任务 |

- **Delayed Message** 无需插件，直接在 Quorum Queue 上工作。路由和复制立即发生，确认也在复制完成时返回，只是消费时间被推迟。延迟中的消息仍 **计入队列长度限制**。AMQP 1.0 用消息注解 `x-opt-delivery-time`（timestamp 或整数），AMQP 0-9-1 用 `long` 头。与旧的 `rabbitmq_delayed_message_exchange` 插件不同，无需更换 exchange。
- **Delayed Retry** 是 4.3 的功能。延迟按 `min(delayed-retry-min × delivery_count, delayed-retry-max)` 线性退避计算。`x-delayed-retry-type` 为 `disabled`（默认）、`all`、`failed`、`returned` 之一。需要注意的是，从 4.3 起 `delivery-limit` 统计的是 `delivery-count`（失败的投递尝试），因此 AMQP 0-9-1 的 `basic.nack(requeue=true)` 或 consumer timeout 这类退回不计入上限，可能导致 **无次数限制的无限重投**。要限制重试次数，应使用失败类退回（`basic.reject`、AMQP 1.0 `modified` 的 `delivery_failed=true`），或结合 DLX 与 TTL 重试队列。
- **Deferred Message** 用于“现在不能处理但不能丢弃”的消息。AMQP 1.0 消费者用 `modified` outcome 结算，并在 `message-annotations` 中写入 `x-opt-deferral-token`（最长 256 个 UTF-8 字节）和 `x-opt-delivery-time`（截止时间）。之后同队列的任何消费者只要在 `flow` performative 的 `rabbitmq:deferral-tokens` 链接属性中带上令牌列表，对应消息就会 **优先于** 积压被投递。到截止时间仍无人领取，暂存解除，重新对所有消费者可见。RabbitMQ AMQP 1.0 Java 客户端 1.7.0 及以上提供 `context.defer("order-42", Duration.ofHours(1))` 与 `consumer.claimDeferred("order-42")`。连接恢复后需要重新发起未完成的 claim。

```mermaid
sequenceDiagram
  participant P as Publisher
  participant Q as Quorum Queue
  participant C1 as Consumer A
  participant C2 as Consumer B
  P->>Q: 发布消息，x-opt-delivery-time 设为 15 分钟后
  Q->>C1: 投递
  Note over C1: 前置订单尚未完成
  C1->>Q: 以 modified 结算，记录 deferral-token order-42 与截止时间
  Q->>C2: 继续投递其他消息
  C1->>Q: flow 请求携带 deferral-tokens order-42
  Q-->>C1: 暂存消息优先于积压投递
  C1->>Q: 以 accepted 结算
  Note over Q: 截止时间前无人领取则重新对所有消费者公开
```

用 AMQP 1.0 Java 客户端发送延迟消息与暂存消息：

```java
// 发布延迟：15 分钟后投递
Message delayed = publisher.message(body)
    .annotation("x-opt-delivery-time", Instant.now().plus(Duration.ofMinutes(15)).toEpochMilli())
    .build();
publisher.publish(delayed, ctx -> { /* 处理 confirm */ });

// 暂存：前提未满足时最长暂存 1 小时，条件就绪后立即取回
context.defer("order-42", Duration.ofHours(1));
// 前置订单完成后
consumer.claimDeferred("order-42");
```

### 3.4 AZ 感知成员放置（RabbitMQ 4.4.0）

默认的 Quorum Queue 成员放置不考虑可用区（AZ）。即使节点分布在三个 AZ，3 个成员也可能全部落在一个 AZ，该 AZ 故障时整个队列不可用。4.4 用节点标签声明 AZ，把成员均匀分布到各个 AZ。

```conf
# rabbitmq.conf —— 所有节点用同一个键，值改为节点所在 AZ
node_tags.az = az1
quorum_queue.member_placement_tag = az
```

```bash
# 也可以通过策略只作用于特定队列（优先级：策略 > 队列参数 > 配置文件）
rabbitmqctl set_policy qq-az-aware "^orders\." \
  '{"member-placement-tag":"az","delivery-limit":10,"delayed-retry-type":"failed","delayed-retry-min":5000,"delayed-retry-max":60000}' \
  --apply-to queues
```

- 有三种配置方式：`rabbitmq.conf` 的 `quorum_queue.member_placement_tag`、策略或运维策略中的 `member-placement-tag`、队列参数 `x-member-placement-tag`。优先级为策略高于队列参数，队列参数高于配置文件。
- 7 节点集群（az1 三台、az2 两台、az3 两台）中，每个 3 成员队列在各 AZ 各放一个成员。若没有任何节点带该标签，会记录警告并回退到默认放置。不带标签的节点视为单独一组。
- 启用 AZ 感知放置时，声明队列的客户端所连接的节点不一定是成员。`queue-leader-locator` 仍控制 Leader 选择。`rabbitmq-queues quorum_status` 输出中新增 AZ 列。
- 4.4.0 还新增原生 STOMP（不再构建于 AMQP 0-9-1 之上）、AMQP 1.0 Connection Uniqueness（“sole connection” 独占，`rabbitmqctl sole_connection_status` 管理）以及服务端命名队列前缀 `x-name-prefix`。

## 4. AWS SQS —— Standard、FIFO、可见性超时与部分批处理失败

### 4.1 Standard、FIFO 与 High Throughput FIFO

| 项目 | Standard | FIFO | High Throughput FIFO |
|---|---|---|---|
| 顺序 | 尽力而为（无保证） | 同一 MessageGroupId 内严格有序 | 同一 MessageGroupId 内严格有序 |
| 吞吐量 | 几乎无限（自动扩展） | 默认每分区每个 API 操作 300 TPS；批处理时每秒 3,000 条 | 区域配额（如 us-east-1 70,000 TPS、东京 9,000 TPS）；批处理最高 10 倍 |
| 去重 | 无（至少一次） | 5 分钟去重 ID，默认队列级 | 去重范围 `Message group`，吞吐上限 `Per message group ID` |
| 在途上限 | —— | 120,000 | 120,000 |
| 延迟投递 | `DelaySeconds` 最长 15 分钟 | `DelaySeconds` 最长 15 分钟（影响组内顺序） | 最长 15 分钟 |
| 适用场景 | 大批量并行任务、通知 | 顺序敏感的订单与库存事件 | 既保序又要大吞吐 |

High Throughput FIFO 需要在控制台或 API 中同时开启三项选项：`DeduplicationScope=messageGroup`、`FifoThroughputLimit=perMessageGroupId`。此时吞吐上限按 **MessageGroupId** 而不是整个队列计算，组 ID 划分得多细决定吞吐。使用批处理时，AWS 建议把同一 `MessageGroupId` 的消息放入同一个 `SendMessageBatch`，用 `MaxNumberOfMessages=10` 接收，并用这些 receipt handle 批量执行 `DeleteMessageBatch` 与 `ChangeMessageVisibilityBatch`。另外，Standard 队列指定 `MessageGroupId` 会启用公平队列（fair queues）。

### 4.2 Visibility Timeout —— 默认 30 秒，上限 12 小时

SQS 的可见性超时是一条租约：“这条消息我正在处理，别给别人看。”

- 默认 **30 秒**，可在队列级别调整，也可用 `ChangeMessageVisibility` 逐条调整。
- **从消息首次被接收起最长 12 小时（43,200 秒）。** 持续用 `ChangeMessageVisibility` 延长也不会重置这 12 小时上限，请求超过剩余时间的值会报错。12 小时内无法完成的处理必须拆成多步，或交给 Step Functions 等编排服务。
- 超时后消息重新可见，**之前的 ReceiptHandle 失效**。过期后再用它调用 `DeleteMessage` 或 `ChangeMessageVisibility` 可能失败。
- 用 `ChangeMessageVisibility` 修改的值不会持久保存。若消息未删除，下次接收时恢复应用队列的原始超时。
- **FIFO** 队列中，同一 `MessageGroupId` 的消息在途时，后面的消息不可见，直到前一条被删除或超时重新可见才轮到下一条。一条消息用满 12 小时，整个组就会被阻塞这么久。
- 想放弃处理并立即交给其他消费者，把 `ChangeMessageVisibility` 设为 `0`。

### 4.3 用心跳延长可见性

处理时间波动较大时，与其一开始设置很长的超时，不如设置适中并在 **处理过程中定期延长**，这样 Worker 崩溃的消息能更快重投。AWS 文档建议让可见性超时匹配处理时间，可能延长时用心跳机制续期。

```mermaid
sequenceDiagram
  participant W as Worker Lambda
  participant Q as SQS FIFO
  participant H as 心跳循环
  W->>Q: ReceiveMessage 最多 10 条
  Q-->>W: 返回消息批次与 ReceiptHandle
  Note over Q: 可见性超时开始，例如 30 秒
  loop 处理期间每 20 秒
    H->>Q: ChangeMessageVisibility 延长
    Q-->>H: 更新超时，首次接收起 12 小时上限
  end
  alt 正常完成
    W->>Q: DeleteMessageBatch
  else Worker 崩溃
    Note over Q: 续期停止，超时到期
    Q->>W: 重投给其他消费者，可能重复处理
  end
```

- **超时必须长于最大处理时间。** 处理需要 40 秒而可见性超时只有 30 秒，其他消费者会再次收到同一条消息并 **并发处理两次**。
- 上限不能超过 12 小时，设得太长会让 Worker 崩溃后的重投延迟。心跳续期同时降低两方面风险。
- Lambda 事件源映射中，函数超时通常要短于可见性超时，因为函数必须在自己超时前完成处理。

### 4.4 Lambda 部分批处理响应与防止雪球效应

Lambda 一次从 SQS 最多接收 10 条消息，默认行为是 **批内一条失败，包括已成功的全部重新可见**。为避免重复处理已成功的消息，在事件源映射上启用 `ReportBatchItemFailures`，函数只返回失败消息的 ID。

```java
// 事件源映射设置了 FunctionResponseTypes = ["ReportBatchItemFailures"]
public Map<String, Object> handle(SQSEvent event) {
    List<Map<String, String>> failures = new ArrayList<>();
    for (SQSEvent.SQSMessage msg : event.getRecords()) {
        try {
            process(msg);                       // 用幂等键防止重复处理
        } catch (Exception e) {
            failures.add(Map.of("itemIdentifier", msg.getMessageId()));
            // FIFO：首次失败后停止处理，把剩余未处理消息也全部作为失败返回
            if (isFifo) {
                for (SQSEvent.SQSMessage rest : remainingAfter(event, msg)) {
                    failures.add(Map.of("itemIdentifier", rest.getMessageId()));
                }
                break;
            }
        }
    }
    return Map.of("batchItemFailures", failures);
}
```

- 响应格式为 `{"batchItemFailures":[{"itemIdentifier":"id2"},{"itemIdentifier":"id4"}]}`，只有其中的消息会在可见性超时后重新可见。
- **FIFO 中必须在首次失败处停止处理，并把失败消息及之后所有未处理消息都放入 `batchItemFailures`**，否则先处理后面的消息会破坏顺序。
- 启用 `ReportBatchItemFailures` 并返回响应时，Lambda **不会应用退避**；只有抛异常或超时才会退避。因此应把预期内的单条失败通过响应返回，把意外的整体失败通过异常抛出。
- **雪球（snowball）反模式**：失败消息不断重投而没有 DLQ 或重试上限时，它每次都会混在新批次的最前面，把后面的正常消息一起拖入重复处理。一个失败像雪球一样卷走整个批次。必须在队列上配置 **DLQ 与 `maxReceiveCount`（重驱策略）**，达到上限后隔离失败消息。要在重试之间加入延迟，可以缩短失败项的可见性超时，或自行设计退避。

## 5. 投递保证、幂等性、顺序与 DLQ 设计模式

### 5.1 三款产品的重复、顺序、毒消息应对对比

| 关注点 | Kafka 4.4 | RabbitMQ 4.4 Quorum Queue | Amazon SQS |
|---|---|---|---|
| 默认投递 | 至少一次；consume-process-produce 使用事务可得 EOS | 至少一次（手动 ACK，会重投） | Standard 至少一次；FIFO 保序，投递仍是至少一次 |
| 重复来源 | offset 提交前崩溃、Share Group 锁过期、重试主题 | ACK 前断连、consumer timeout、nack、延迟重试 | 可见性超时到期、部分批处理重投、长时间处理 |
| 顺序 | 分区内；Share Group 不保证顺序 | 单队列基本 FIFO；4.3 起支持 32 级 strict priority；重投、优先级、延迟混合时全局顺序可能被打乱 | Standard 无保证；FIFO 在 MessageGroupId 内保证 |
| 毒消息 | Consumer Group 无内置 DLT → 重试主题、Spring Kafka `DefaultErrorHandler` 与 `DeadLetterPublishingRecoverer`。Share Group：REJECT、投递上限、4.4 KIP-1191 DLQ | DLX 与 `delivery-limit`（默认 20），`x-delayed-retry` 退避 | 重驱策略 `maxReceiveCount` 加 DLQ，部分批处理响应 |
| 重放工具 | 独立的 replay 消费者（指定 offset）、从 DLQ 主题重新发布 | 从 DLQ（shovel、管理 UI）重新发布到原队列 | 从 DLQ 重新发布到原队列（控制台、CLI）、消息移动任务 |

- **把重复当作正常行为的一部分。** 三款产品默认都是至少一次，精确一次的结果靠业务 Key 级别的 **幂等性** 实现。`Idempotency-Key` 头标准、数据库唯一约束与条件 UPDATE 的设计见 [API 幂等键实战设计](/zh/posts/idempotency-key-design/)。
- **先缩小需要顺序的范围。** 真正需要“全局顺序”的场景很少。若只需按订单或按用户有序，就用该 ID 作为 Kafka 分区键、SQS MessageGroupId 或 RabbitMQ 路由键，范围之外不必放弃并行。
- **DLQ 是候车室，不是终点站。** 只堆积而不做告警、重放工具和根因修复流程，只是制造了一堆看不见的数据。

### 5.2 通用模式 —— Outbox、幂等键、DLQ 隔离

引入消息队列时，最好把下面四件事作为一组设计。

1. **Transactional Outbox** —— 在与业务变更相同的数据库事务中写入 outbox 表，由轮询器或 CDC 发布到队列，消除双写和“已提交但未发出”的缺口（[Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)）。
2. **幂等键** —— 消息携带唯一键（事件 ID 或请求 ID），消费者对同一键处理两次与一次结果相同。可组合数据库唯一约束 `ON CONFLICT DO NOTHING`、Redis `SET NX` 与状态流转的条件 UPDATE（[API 幂等键实战设计](/zh/posts/idempotency-key-design/)）。
3. **重试预算与 DLQ 隔离** —— 只对临时错误做有限次数、带退避的重试；永久错误和超限消息连同原始元数据（主题或队列、分区或组 ID、offset、delivery count、异常类名与消息、trace ID）隔离到 DLQ。对外部接收方，沿用 [Webhook 实战设计](/zh/posts/webhook-design/) 的签名与重试原则。
4. **可观测与优雅退出** —— 监控消费者 lag、重试次数、DLQ 流入量；发布时先完成在途批次并提交 offset 再退出（[Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)、[OpenTelemetry 分布式追踪实战设计](/zh/posts/opentelemetry-distributed-tracing-design/)）。消费者数量根据 lag 与分区数调整（[Kubernetes 自动扩缩容实战设计](/zh/posts/k8s-autoscaling-hpa-keda-karpenter-design/)）。

```mermaid
flowchart TD
  A["消费者收到消息"] --> B["执行业务逻辑，检查幂等键"]
  B --> C{"成功?"}
  C -->|"是"| D["ACK、提交 offset 或 DeleteMessage"]
  C -->|"否"| E{"是临时错误且未超过重试上限吗?"}
  E -->|"是"| F["延迟后重投：释放可见性、delayed retry 或重试主题"]
  F --> B
  E -->|"否或超过上限"| G["隔离到 DLQ，附加原始元数据、异常与 trace"]
  G --> H["告警并记录指标，修复根因"]
  H --> I["用重放工具限速重新发布到独立的队列或主题"]
  I --> A
```

- 重放（replay）一定要走 **独立路径**。把 DLQ 消息直接放回原队列，要么重复同样的失败，要么混入正常流量。修复根因后，通过专用的重放队列或主题限速投递；Kafka 则用独立的消费者组读取 DLQ 主题再发布。
- DLQ 消息一定要保留 **原始位置与追踪 ID**。没有类似 Kafka DLT 的 `kafka_dlt-original-topic/-partition/-offset` 头，就无从得知消息从哪来、因何失败。
- DLQ 流入量应作为告警指标。0 条是正常，突然上升先怀疑下游故障或发布引起的 schema 变更。

## 6. 实战故障排查与选型清单

### 6.1 常见六类故障

| 现象 | 原因 | 诊断 | 应对 |
|---|---|---|---|
| Kafka 分区热点 —— 只有某个分区 lag 持续增长 | Key 倾斜（大客户、特定 ID）、分区不足 | 对比各分区 `RecordsLagMax` 与 offset | 在 Key 中加入子键或哈希，增加分区；偏队列性质的业务改用 KIP-932 Share Group |
| Kafka 再均衡循环 —— 消费者不断离开组 | 处理超过 `max.poll.interval.ms`（默认 5 分钟）、批量过大、外部调用过慢 | 消费者日志中的 `LeaveGroup`、`MaxPollIntervalExceeded` | 降低 `max.poll.records`、拆分处理、评估 KIP-848（[Kafka 重试与 DLQ](/zh/posts/kafka-consumer-retry-dlq-design/)） |
| RabbitMQ 内存告警与发布者阻塞 —— 队列积压 | 无消费者、prefetch 过小、漏 ACK、Quorum Queue 磁盘占用 | `rabbitmq-diagnostics memory_breakdown`、`rabbitmqctl list_queues name messages messages_unacknowledged consumers`、`blocked` 状态 | 调整 prefetch、排查未 ACK 原因、设置 TTL 或 max-length 策略，大量积压考虑 Streams |
| RabbitMQ 无限重投 —— `delivery-limit` 不生效 | 4.3 起 `basic.nack` requeue 与 consumer timeout 不计入 `delivery-count` | 查看 `rabbitmqctl list_queues` 或策略的 `delivery-limit` 与重投模式 | 失败退回改用 `basic.reject` 或 `delivery_failed=true`；重新审视 DLX 与延迟重试设计 |
| SQS 重复处理 —— 两个 Worker 同时处理同一消息 | 可见性超时小于处理时间、未实现心跳 | CloudWatch `ApproximateReceiveCount` 大于等于 2、处理时间日志 | 超时设得大于处理时间、用 `ChangeMessageVisibility` 心跳、消费者保证幂等 |
| SQS 雪球效应或 FIFO 组停滞 —— 一条失败消息一直拖累批次 | 未设 DLQ 与 `maxReceiveCount`；FIFO 未在首次失败后停止 | DLQ 为空、同一消息 ID 反复失败、该组后续消息积压 | 配置 DLQ 与重驱策略；部分批处理响应在 FIFO 中首次失败即停并返回未处理消息 |

### 6.2 选型清单

引入前按顺序回答这些问题，前面的答案往往决定后面的问题。

1. **需要重放吗？** 需要在保留期内重新读取就用日志模型（Kafka）。SQS 与 RabbitMQ 无法找回已 ACK 或删除的消息。
2. **需要顺序的范围到哪里？** 全局顺序意味着放弃并行：单分区、单组或单队列。大多数时候按实体 ID 有序就够了。
3. **需要延迟、定时或优先级吗？** RabbitMQ 的 exchange、优先级和 4.3/4.4 延迟功能最细。SQS 的 `DelaySeconds` 上限 15 分钟，Kafka 不内置延迟。
4. **吞吐量与 Key 分布如何？** Kafka 受分区数限制，SQS FIFO 受组 ID 数量限制，RabbitMQ 受队列与节点数限制。
5. **运维能力和成本如何？** Kafka 与 RabbitMQ 需要维护集群（Erlang、Raft、KRaft、磁盘与监控），SQS 由 AWS 托管。选择团队真正能运维的产品。
6. **重试、DLQ、幂等、可观测都设计了吗？** 无论选哪款产品，缺少消费者幂等、DLQ 告警、重放流程或链路传播，生产环境迟早出问题。

### 6.3 上线前检查清单

- [ ] 检查了消息键、分区、组 ID 的基数与热点可能性
- [ ] 用测试验证了消费者幂等键与重复处理场景
- [ ] 确定了重试次数、退避、延迟、DLQ 与重驱上限
- [ ] 建立了 DLQ 告警和重放工具或流程
- [ ] 确认消费者关闭时完成在途批次并提交 offset
- [ ] 根据处理时间设定可见性超时、consumer timeout 或锁时长，并加入心跳
- [ ] 将各分区、组、队列的 lag 与 DLQ 流入量放入仪表盘
- [ ] 对 schema 变更检查了旧版本消费者的兼容性

消息队列归根结底是在 **建立一个承诺：失败的任务可以重来，做了两次也没关系**。Kafka 的日志与 Share Group、RabbitMQ 的 Quorum Queue 与延迟模式、SQS 的可见性超时与部分批处理响应，都只是用不同方式表达同一个承诺。选产品之前先写清楚真正需要哪些承诺，剩下的选择就会轻松得多。
