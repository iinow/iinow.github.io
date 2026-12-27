---
layout: post
title: "Kafka Producer、KRaft与事务实战设计：acks=all、防重写入、KIP-890 EOS与Spring Kafka 4.2"
summary: "从Kafka 4.4 Producer的acks=all、幂等、批量与压缩默认值，到ISR持久化条件、KRaft 4.x变更、KIP-890事务与Spring Kafka 4.2实战设计，一次讲清。"
image: /img/og/kafka-producer-kraft-transactions-design-zh.png
image_alt: "Kafka Producer、KRaft与事务实战设计：acks=all、防重写入、KIP-890 EOS与Spring Kafka 4.2"
category: 开发
lang: zh
ref: kafka-producer-kraft-transactions-design
permalink: /zh/posts/kafka-producer-kraft-transactions-design/
---

<dl class="facts">
  <div><dt>Kafka</dt><dd>4.4.0</dd></div>
  <div><dt>Spring Kafka</dt><dd>4.2.1</dd></div>
  <div><dt>事务协议</dt><dd class="long">KIP-890</dd></div>
  <div><dt>默认 acks</dt><dd class="long">acks=all</dd></div>
</dl>

一行`kafkaTemplate.send()`的背后，依次是分区器、批量缓冲区、Sender线程、Leader与ISR副本，以及涉及事务时的Transaction Coordinator。到了Kafka 4.x，这条链路上的若干默认值发生了变化：Java客户端从3.0起默认`acks=all`和`enable.idempotence=true`；4.0把`linger.ms`默认值从0提到5ms（KIP-1030）；事务协议也从服务端默认启用了KIP-890防御；ZooKeeper模式在4.0中被移除，4.4只支持KRaft。

但默认值变好并不等于“开箱即得exactly-once”。`min.insync.replicas`默认仍是1，只设`acks=all`时只要Leader还活着写就算成功；幂等Producer只消除同一个Producer会话、同一个分区内重试产生的重复，对应用层重试和数据库写入不负责。本文的基准版本是**Apache Kafka 4.4.0**（2026-10-22，25个KIP、963次提交）、**4.3.2**（2026-10-23）、**Spring for Apache Kafka 4.2.1**（2026-12-17打标签、12-24在Maven Central发布，依赖`kafka-clients` 4.4.0与Spring Framework 7.1）以及**Spring Boot 4.2.1**。

第1章走一遍Producer发送链路和4.4.0默认值；第2章讲`acks=all`、`min.insync.replicas`与ISR共同构成的持久化条件；第3章讲批量、压缩与分区的取舍；第4章讲KRaft 4.x的运维变更；第5章讲KIP-890事务与Spring Kafka 4.2配置；第6章给出指标、故障处置和12项检查清单。消费端重试见[Kafka消费者重试与DLQ实战](/zh/posts/kafka-consumer-retry-dlq-design/)，Schema兼容性见[Kafka Schema Registry与事件Schema版本管理](/zh/posts/kafka-schema-registry-evolution-design/)，与数据库的原子性见[事务性发件箱（Transactional Outbox）实战设计](/zh/posts/transactional-outbox-pattern/)和[CDC与Debezium 3.8 + PostgreSQL实战设计](/zh/posts/cdc-debezium-postgresql-production-design/)，重试设计见[API幂等键实战设计](/zh/posts/idempotency-key-design/)，队列选型见[消息队列实战选型与设计](/zh/posts/message-queue-kafka-rabbitmq-sqs-design/)。

## 1. Producer发送链路与默认值——默认保证了什么，没保证什么

### 1.1 从`send()`到响应

Producer要走过一条不短的路径，`send()`返回的`Future<RecordMetadata>`才会完成。调用线程只做序列化和选分区，真正的发送由独立的Sender线程按批完成。

```mermaid
flowchart TB
  APP["send()<br/>KafkaTemplate · KafkaProducer"] --> SER["序列化<br/>key · value Serializer"]
  SER --> PART["分区选择<br/>有键按哈希<br/>无键用sticky批量"]
  PART --> ACC["RecordAccumulator<br/>按分区的批量缓冲 · buffer.memory 32MiB"]
  ACC -->|"达到batch.size<br/>或linger.ms 5ms"| SND["Sender线程<br/>按分区的ProduceRequest"]
  SND --> LDR["Leader Broker<br/>写入日志"]
  LDR --> ISR["ISR副本复制<br/>replica.lag.time.max.ms 30秒"]
  ISR -->|"acks=all"| CB["响应 · RecordMetadata<br/>返回offset · 回调"]
  LDR -->|"acks=0 · acks=1"| CB
```

三个阶段各有自己的超时和默认值。调用线程等待元数据或缓冲区空间，最多阻塞`max.block.ms`（60秒）；Sender线程对每个请求等`request.timeout.ms`（30秒）；而从`send()`调用到成功或失败报告的总体上限是`delivery.timeout.ms`（120秒）。文档明确要求`delivery.timeout.ms`必须大于或等于`request.timeout.ms`与`linger.ms`之和。120秒、30秒、5ms这组默认值余量充足，但若把`request.timeout.ms`提到60秒或把`linger.ms`设得很大，要先检查这个不等式。

### 1.2 Java客户端4.4.0默认值

| 配置 | 默认值 | 含义与注意点 |
|---|---|---|
| `acks` | `all` | Leader等待整个ISR确认。3.0起默认 |
| `enable.idempotence` | `true` | 用PID和序列号消除重试造成的重复。3.0起默认 |
| `max.in.flight.requests.per.connection` | `5` | Broker每个Producer最多保留5个批次，超过5可能破坏顺序 |
| `retries` | `2147483647` | 实际无上限。文档建议用`delivery.timeout.ms`控制重试时限 |
| `delivery.timeout.ms` | `120000`（2分钟） | 从`send()`到成功/失败报告的总体上限 |
| `request.timeout.ms` | `30000`（30秒） | 单个请求的响应等待时间 |
| `max.block.ms` | `60000`（1分钟） | `send()`、`partitionsFor()`和事务方法的阻塞上限 |
| `linger.ms` | `5` | 4.0（KIP-1030）从0改为5 |
| `batch.size` | `16384` | 每分区批次上限（字节） |
| `buffer.memory` | `33554432`（32MiB） | 全局批量缓冲区，耗尽时调用方阻塞至`max.block.ms` |
| `compression.type` | `none` | Broker/Topic默认是`producer`（沿用Producer的编解码器） |
| `max.request.size` | `1048576`（1MiB） | 单请求上限，需与Topic的`max.message.bytes`（默认1048588）一起看 |
| `partitioner.adaptive.partitioning.enable` | `true` | 避开响应慢的分区。要求严格均匀时设为`false` |
| `metadata.max.age.ms` / `metadata.max.idle.ms` | `300000`（5分钟） | 元数据刷新与空闲Topic元数据过期 |
| `retry.backoff.ms` / `retry.backoff.max.ms` | `100` / `1000` | 重试退避起点与上限（±20%抖动） |
| `connections.max.idle.ms` | `540000`（9分钟） | 空闲连接回收 |
| `transactional.id` | `null` | 设置后隐含开启幂等。默认事务至少需要3个Broker |

### 1.3 默认值变化的节点与客户端差异

把近年来默认值变动的地方梳理清楚，读旧代码时就不容易困惑。

- **`enable.idempotence=true`与`acks=all`**：Kafka 3.0起的Java客户端默认值。从2.x迁移来的代码若残留`acks=1`或`retries=0`，幂等会悄悄失效。按文档，**存在冲突配置且未显式设置`enable.idempotence`时幂等被关闭**；如果显式设为`true`又存在冲突，启动会抛`ConfigException`。
- **`linger.ms`从0到5**：Kafka 4.0的KIP-1030。文档说批量更大效率更高、延迟相当或更低，但对延迟敏感的服务应显式设`linger.ms=0`以保持3.x行为。
- **非Java客户端**：基于librdkafka的客户端（`confluent-kafka` 2.x、Go、Node.js的`node-rdkafka`等）默认为`enable.idempotence=false`、`max.in.flight.requests.per.connection=1000000`、`batch.size=1000000`、`delivery.timeout.ms=300000`（5分钟）。`acks`虽默认为`all`，但`max.in.flight`高达1,000,000，重试仍可能乱序，必须**显式**设置`enable.idempotence=true`。另外，Confluent的Python Client 4.4 Preview（Rust内核）在文档中说明会沿用Java客户端的属性名和默认值（`enable.idempotence=true`、`batch.size=16384`、`max.in.flight.requests.per.connection=5`）。还有，librdkafka的`isolation.level`默认是`read_committed`，而Java客户端默认`read_uncommitted`，混用语言时消费端默认值就先不一样（5.3节）。

### 1.4 幂等Producer的保证范围

| 保证 | 范围 | 范围之外 |
|---|---|---|
| Broker端重复写入 | 同一Producer会话（PID）、同一分区内重试产生的重复与乱序，由序列号消除 | 应用自己再次调用`send()`、消费组重平衡后的重新处理 |
| 顺序 | `max.in.flight.requests.per.connection ≤ 5`时保持分区内顺序 | 键不同就落到不同分区，没有全局顺序 |
| 事务 | 通过`transactional.id`把多个分区和`__consumer_offsets`作为一个事务提交或回滚 | 数据库写入、HTTP调用、邮件发送 |

一句话，幂等Producer消除的是“同一会话内的重试”，exactly-once处理要在此基础上叠加事务和幂等的副作用（或Outbox）才成立。这个边界在5.5节还会再讲。

## 2. `acks=all`、`min.insync.replicas`与ISR——持久化的真实条件

### 2.1 `acks`的三个取值

| 值 | Leader行为 | 丢失风险 | 适用场景 |
|---|---|---|---|
| `0` | 不等响应，写入Socket缓冲区即返回 | Broker故障或网络中断即丢失，offset恒为-1 | 日志、指标等可容忍丢失的数据 |
| `1` | 只写Leader日志就响应 | 响应后Leader立刻宕机且副本未复制则丢失 | 延迟敏感、可容忍丢失 |
| `all`（= `-1`） | 等整个ISR确认才响应 | ISR中只要还有一个存活就不丢 | 默认值，订单、支付等全部业务数据 |

`acks=all`等待的是**当前整个ISR**，而不是“所有配置的副本”。3个副本中若已有1个被踢出ISR，剩下2个确认即算成功。这里`min.insync.replicas`再加上一道条件。

### 2.2 `min.insync.replicas`默认为1的陷阱

`min.insync.replicas`是在`acks=all`时写入成功所需的最小ISR数，**Topic与Broker默认值都是1**。一个3副本的Topic即使两个副本都离开、ISR只剩Leader，只要`min.insync.replicas=1`，`acks=all`的写入照样成功；接着Leader宕机，这段时间写入的数据就丢了。生产标准是3副本 + `min.insync.replicas=2` + `acks=all`。Kafka官方文档也把这一组合解释为“必须有多数副本保存写入，Producer才会报告成功、数据才对消费者可见”。

`min.insync.replicas`守住两件事：第一，写入成功的条件；第二，无论`acks`怎么设，**数据必须先复制到整个ISR并满足`min.insync.replicas`，才对消费者可见**。另外，Kafka 4.x文档说明启用Eligible Leader Replicas（ELR）后该配置的含义会变化，使用ELR的集群要另行确认文档。

ISR由Leader判断：副本在`replica.lag.time.max.ms`（默认30000ms，30秒）内没有发送fetch，或没追上Leader的LEO，就会移出ISR。`replica.fetch.wait.max.ms`（默认500ms）应远小于它，否则低流量Topic的ISR会无谓抖动。

### 2.3 两种失败：`NotEnoughReplicas`与`NotEnoughReplicasAfterAppend`

在`acks=all` + `min.insync.replicas=2`下，ISR缩到1个副本时Producer经过重试会收到异常。文档区分了`NotEnoughReplicas`和`NotEnoughReplicasAfterAppend`。

```mermaid
flowchart TB
  W["acks=all ProduceRequest到达"] --> ISR{"当前ISR数 ≥<br/>min.insync.replicas?"}
  ISR -->|"否"| E1["NotEnoughReplicas<br/>写入前拒绝 · 重试后TimeoutException"]
  ISR -->|"是"| AP["Leader追加日志并等待ISR复制"]
  AP --> OK{"复制完成前ISR<br/>跌破下限?"}
  OK -->|"否"| S["成功响应 · RecordMetadata"]
  OK -->|"是"| E2["NotEnoughReplicas<br/>AfterAppend<br/>记录可能已留在日志"]
```

`NotEnoughReplicasAfterAppend`是指Leader已经追加记录、但尚未响应时ISR跌破阈值。对Producer来说是失败，但记录可能已留在Leader日志中、之后仍会提交。因此重试，或按“失败=没写进去”的假设走别的路径，都可能产生重复。两种异常都是可重试的暂时性错误，客户端会在`retries`（默认2147483647）与`delivery.timeout.ms`（120秒）范围内重试，最终以`TimeoutException`结束。没有理由调低`retries`，应该看`delivery.timeout.ms`和ISR恢复速度。

### 2.4 `unclean.leader.election.enable`与KRaft

`unclean.leader.election.enable`允许把不在ISR中的副本选为Leader以恢复写入，默认值为`false`。为`false`时没有多数副本的分区会停止读写（牺牲可用性）；为`true`时可用性恢复，但只存在于ISR外副本上的数据会丢失。订单与支付数据应保持`false`。

文档还写了一个KRaft注意点：**在KRaft模式下动态开启该配置**后，要等Unclean Leader Election线程按周期（默认5分钟）运行；要立即选举，需执行`kafka-leader-election.sh`的`unclean`选项。如果像ZooKeeper时代那样以为立即生效，故障处理时就会白白浪费时间。

相关默认值也要一起看。`producer.id.expiration.ms`默认86400000（1天），文档说把它设成大于或等于`delivery.timeout.ms`“有助于避免重试期间过期而导致重复”。若怀疑存在Producer长时间空闲后再重试的少见路径，也要看这个值。

### 2.5 创建Topic与核对配置

生产中按Topic显式设置`min.insync.replicas`。Kafka 4.3起`num.partitions`与`default.replication.factor`的应用路径得到统一（KIP-1211），但两者默认都是1，所以创建Topic时只要不是-1（自动），最好显式给出。

```bash
bin/kafka-topics.sh --bootstrap-server localhost:9092 --create --topic orders.incoming \
  --partitions 12 --replication-factor 3 \
  --config min.insync.replicas=2 --config compression.type=producer

bin/kafka-configs.sh --bootstrap-server localhost:9092 --entity-type topics \
  --entity-name orders.incoming --alter --add-config min.insync.replicas=2
```

查看已有Topic的配置用`kafka-topics.sh --describe`或`kafka-configs.sh --describe`。`min.insync.replicas`可以动态修改，因此把Topic默认值提到2、只对例外Topic下调，管理起来更清晰。

## 3. 批量、压缩与分区——吞吐量与延迟的取舍

### 3.1 `linger.ms`、`batch.size`与`delivery.timeout.ms`预算

`linger.ms`和`batch.size`决定“攒多少再发一次”。批次达到`batch.size`就立刻发出，不等`linger.ms`；没攒够就等到`linger.ms`。4.0默认`linger.ms=5`之后，不调参也会让小编次有所合并。延迟预算紧时把`linger.ms`设成0，与其一味加大`batch.size`，不如同时看每秒请求数和Broker负载。

调用线程会在两处阻塞：一是`buffer.memory`（32MiB）写满、等待Sender腾出空间；二是等待元数据。两者都受`max.block.ms`（60秒）约束，超过会抛`BufferExhaustedException`或`TimeoutException`。Producer实例多或单条记录大时，加大`buffer.memory`或`batch.size`以减少请求数。

`flush()`会立刻推送剩余批次，但会拉高共享同一个Producer的其他线程的延迟。每条请求都要立即确认时，用`send()`返回的`Future.get(timeout)`；每个线程需要独立Producer时，Spring Kafka可以看`producerPerThread`（5.4节）。

### 3.2 压缩编解码器

`compression.type`**按批次**生效，批次越小压缩率越低。Producer默认`none`，Topic默认`producer`，即保留Producer选择的编解码器。若在Broker或Topic层强制成别的值，Broker会重新压缩，增加往返开销。

| 编解码器 | 默认级别 | 特点 | 适合场景 |
|---|---|---|---|
| `none` | — | 零CPU，网络与磁盘开销最大 | 内网容量充足、只在乎延迟 |
| `gzip` | `compression.gzip.level` `-1`（默认级别） | 兼容性好、较慢，压缩率中上 | 其他工具只认gzip |
| `snappy` | — | 快但压缩率低 | 旧系统兼容 |
| `lz4` | `compression.lz4.level` `9`（1~17） | 速度与压缩率均衡 | 延迟敏感的高吞吐 |
| `zstd` | `compression.zstd.level` `3`（-131072~22） | 压缩率与速度兼顾，3.x以来的事实选择 | JSON事件流、降本 |

`zstd`默认级别是`3`，负值范围（-131072~22）用于速度优先的级别映射；`lz4`默认级别是`9`（允许1~17），这点也要记住。像JSON事件这种重复度高的负载，仅靠批次级`zstd`就能明显减少存储和传输量，压缩效果用Producer指标`compression-rate-avg`（压缩后/压缩前）观察。

### 3.3 分区器

| 选择 | 行为 | 注意点 |
|---|---|---|
| 默认（有键） | 用`murmur2`哈希选分区 | 同键=同分区=分区内有序。键热点会造成分区热点 |
| 默认（无键） | sticky批量：一直发到某分区攒够`batch.size`字节再切换 | 没有全局顺序。比轮询批量更大，Broker负载更均衡 |
| `RoundRobinPartitioner` | 不看键，逐条轮着发 | 已知分布不均问题（KAFKA-9965）。新代码建议用默认sticky |
| `partitioner.ignore.keys=true` | 有键也不用哈希 | 同键顺序保证消失 |
| `partitioner.rack.aware=true` + `client.rack` | sticky选Leader在同机架的分区 | 减少跨机架流量。有键记录仍走哈希路径 |

`partitioner.adaptive.partitioning.enable`默认`true`，会把批次从响应慢的Broker分区挪开。如果分区严格均匀是契约要求，就设为`false`，并接受慢Broker的影响。

分区数以后可以增加，但键与分区的映射会变。改分区数会让同一个键落到别的分区、打断顺序，所以有键Topic一开始就要留足分区余量。

### 3.4 按负载的配置示例

```properties
# Kafka 4.4.0 Java客户端 — 只写与默认值不同的项
bootstrap.servers=kafka-1:9092,kafka-2:9092,kafka-3:9092
acks=all
enable.idempotence=true
linger.ms=20
batch.size=32768
compression.type=zstd
delivery.timeout.ms=120000
request.timeout.ms=30000
max.block.ms=60000
buffer.memory=67108864
max.in.flight.requests.per.connection=5
```

| 目标 | 调整项 | 原因 |
|---|---|---|
| 低延迟（订单、支付API） | `linger.ms=0`、`batch.size=16384`、`compression.type=lz4` | 去掉批量等待，压低单请求延迟。调用线程只做`send()`，结果用异步回调或`Future`接 |
| 高吞吐（日志、事件） | `linger.ms=20~50`、`batch.size=65536~262144`、`buffer.memory=64~128MiB`、`compression.type=zstd` | 减少请求数，节省Broker CPU和网络 |
| 持久化优先 | `acks=all` + Topic `min.insync.replicas=2`、RF 3，保持`delivery.timeout.ms` | 第2章的组合。`retries`保持默认（无上限） |
| 事务 | 唯一的`transactional.id`、`transaction.timeout.ms=60000` | 见第5章。客户端在`max.block.ms`内等待Coordinator |

## 4. KRaft 4.x运维变更——从4.0到4.4

### 4.1 版本时间线

| 版本 | 日期 | 与本文相关的变更 |
|---|---|---|
| 4.0.0 | 2025-03-18 | 移除ZooKeeper（仅KRaft）、KIP-890事务协议v2默认启用、`linger.ms` 5（KIP-1030） |
| 4.1.0 | 2025-09-02 | Share groups（KIP-932）预览，支持静态Quorum向动态Quorum转换 |
| 4.2.0 | 2026-02-17 | Share groups GA（KIP-932）、RENEW ack类型与Share消费者指标等 |
| 4.2.1 | 2026-05-30 | Share group路径死锁修复（KAFKA-20505） |
| 4.2.2 | 2026-09-29 | 4.2系列补丁（33项） |
| 4.3.0 | 2026-05-22 | KIP-1211（统一`num.partitions`与`default.replication.factor`的应用）、KIP-1219（KRaft Fetch字节上限）、KIP-1235（`remote.log.metadata.topic.min.isr`） |
| 4.3.1 | 2026-06-25 | Streams RocksDB本地内存泄漏修复（KAFKA-20616） |
| 4.3.2 | 2026-10-23 | 分层存储数据丢失修复2项（KAFKA-20732、KAFKA-20979）、CVE补丁 |
| 4.4.0 | 2026-10-22 | 25个KIP、963次提交：`bootstrap.resolve.timeout.ms`、`TxnOffsetCommit` v6、Controller注销、`broker.id`弃用等 |

### 4.2 4.4.0中与运维相关的变更

| KIP | 内容 | 运维含义 |
|---|---|---|
| KIP-1232 | `broker.id`弃用 | 改用`node.id`。计划在5.0移除；分层存储插件也会收到`node.id` |
| KIP-1170 | 取消`kafka-storage`格式化目录的前向兼容 | Broker必须**等于或高于**格式化目录所用工具的版本，与`--release-version`无关 |
| KIP-909 | `bootstrap.resolve.timeout.ms`（默认0） | 0保持同步解析；正数为异步解析，构造函数立即返回，失败稍后以`BootstrapResolutionException`暴露。Streams和Connect暂不支持，该特性仍处于演进阶段 |
| KIP-1319 | `TxnOffsetCommit` v6 | 用Topic ID替代Topic名，`GenerationId`改名`GenerationIdOrMemberEpoch`，错误码细分为`GROUP_ID_NOT_FOUND`、`STALE_MEMBER_EPOCH`、`UNKNOWN_TOPIC_ID` |
| KIP-1312 | Controller注销 | `kafka-cluster.sh unregister-controller`、`kafka-metadata-quorum.sh remove-controller --unregister`。错误码`CONTROLLER_ID_NOT_REGISTERED`（136），需要元数据4.4-IV2 |
| KIP-1220 | `kafka-cluster.sh api-versions` | 同时支持`--bootstrap-server`与`--bootstrap-controller`。`kafka-broker-api-versions.sh`已弃用，将在下个主版本移除 |
| KIP-1241 | 分层存储延迟上传 | `remote.copy.lag.bytes`（默认-1，由`local.retention.bytes`推导）与`remote.copy.lag.ms`（默认0，即可立即上传）用于减少重复上传 |
| KIP-1191 | Share groups死信队列 | 把特性升到`share.version=2`后，配置`errors.deadletterqueue.topic.name`等`errors.deadletterqueue.*`。默认DLQ前缀为`dlq.` |
| KIP-1242 | 错误路由连接的检测 | 客户端上报集群与节点信息。`metadata.cluster.check.enable`默认`true`，对方Broker低于4.4时不检查 |
| KIP-1291 | 通过JMX暴露`/proc/self/io`全部7项 | 新增`linux-disk-rchar`、`-wchar`、`-syscr`、`-syscw`、`-cancelled-write-bytes`，可计算页缓存命中率和写入放大 |
| KIP-892 | Kafka Streams事务性状态存储 | `enable.transactional.statestores`默认`false`。开启后出错不再清空整个存储，只回退未提交写入 |

升级说明还包含：协议消息解码上限（数组和集合超过1,000,000个元素、tagged字段超过10,000个在分配前拒绝）；OAUTHBEARER JWT校验器的fail-fast（配置了JWKS URL却缺少`sasl.oauthbearer.expected.audience`或`expected.issuer`的Broker启动失败，需绕过时把`sasl.oauthbearer.allow.unverified.audience`或`issuer`设为`true`）；ACL主机模式支持CIDR（KIP-1276，4.4-IV1）。使用OAUTHBEARER的集群升级到4.4前要先核对这两项设置。

### 4.3 动态Controller Quorum与工具变化

Kafka 4.x只支持KRaft，Controller Quorum就是集群可用性的边界。Quorum有两种配置。

- **静态Quorum**（`kraft.version=0`）：每个Broker和Controller都在`controller.quorum.voters`中列出全部Controller的主机和端口。增删Controller要改所有节点的配置。
- **动态Quorum**（`kraft.version=1`）：投票者集合保存在元数据日志和快照里，节点通过`controller.quorum.bootstrap.servers`发现Leader——像`bootstrap.servers`一样，只写一部分即可。Kafka 4.1支持把静态Quorum转为动态Quorum：去掉`controller.quorum.voters`，在所有节点加上`controller.quorum.bootstrap.servers`。4.4又通过KIP-1312允许从元数据中删除已注销的Controller。

格式化新集群时，若没有`controller.quorum.voters`并使用`--standalone`、`--initial-controllers`、`--no-initial-controllers`之一，就会按动态Quorum格式化。用`kafka-features.sh --bootstrap-controller ... describe`中的`FinalizedVersionLevel`查看`kraft.version`：0为静态，1及以上为动态。

```bash
# 确定4.4升级（滚动重启完成后）
bin/kafka-features.sh --bootstrap-server localhost:9092 upgrade --release-version 4.4
# 需要转为动态Quorum时，只升级kraft.version
bin/kafka-features.sh --bootstrap-server localhost:9092 upgrade --feature kraft.version=1
```

### 4.4 升级顺序与KRaft CLI

```mermaid
flowchart TB
  M["升级计划"] --> ZK{"ZooKeeper模式?"}
  ZK -->|"是"| MIG["迁移到KRaft<br/>经3.9.x"]
  ZK -->|"否"| VER["查看当前特性版本<br/>kafka-features.sh describe"]
  MIG --> VER
  VER --> ROLL["逐台滚动重启Broker<br/>替换为4.4.0二进制"]
  ROLL --> FMT["确定升级<br/>kafka-features.sh upgrade<br/>--release-version 4.4"]
  FMT --> KRAFT{"kraft.version ≥ 1?"}
  KRAFT -->|"否"| DYN["转为动态Quorum<br/>controller.quorum.<br/>bootstrap.servers"]
  KRAFT -->|"是"| DONE["完成<br/>使用4.4特性 · 元数据版本"]
  DYN --> DONE
```

照搬4.4.0升级说明的条件：4.4仅支持KRaft模式，ZooKeeper集群必须先迁移到KRaft；软件与元数据版本至少3.3.x，低于3.3.x的KRaft集群要经3.9.x；逐台升级Broker并验证后，用`kafka-features.sh upgrade --release-version 4.4`确定升级。该版本有元数据变更（`IBP_4_4_IV2`），**不支持元数据降级**。

| 任务 | 命令 |
|---|---|
| 查看特性与元数据版本 | `bin/kafka-features.sh --bootstrap-controller localhost:9093 describe` |
| Quorum状态、Leader、高水位 | `bin/kafka-metadata-quorum.sh --bootstrap-server localhost:9092 describe --status` |
| Broker与Controller API版本（4.4+） | `bin/kafka-cluster.sh api-versions --bootstrap-server localhost:9092` |
| 注销Controller（4.4+） | `bin/kafka-cluster.sh unregister-controller` |
| 确定升级 | `bin/kafka-features.sh --bootstrap-server localhost:9092 upgrade --release-version 4.4` |

4.3.2修复的两个问题也值得运维记住。`KAFKA-20732`：Leader选举刚结束、`highestOffsetInRemoteStorage`仍为-1的窗口内，按大小保留策略会从本地和远端两层删掉仍在保留期内的数据。`KAFKA-20979`：跨Broker重启时时间索引可能被截断，导致按时间保留误删本应保留的段。使用分层存储且`retention.bytes`接近Topic上限的集群，应升级到4.3.2或4.4.0及以上。

## 5. 事务、EOS、KIP-890与Spring Kafka 4.2

### 5.1 事务路径与默认值

事务Producer由`transactional.id`标识。使用同一`transactional.id`的新Producer启动时，Coordinator会把旧实例fence掉，僵尸实例迟到的记录会被`ProducerFencedException`拒绝。指定`transactional.id`会隐含开启`enable.idempotence`，且默认至少需要3个Broker（`transaction.state.log.replication.factor`默认3）。

| 项 | 默认值 | 说明 |
|---|---|---|
| `transaction.timeout.ms` | `60000`（1分钟） | 从第一个分区加入事务起算。Coordinator超时后会强制中止事务 |
| `transaction.max.timeout.ms` | `900000`（15分钟） | Broker配置。客户端请求更大时抛`InvalidTxnTimeoutException` |
| `transactional.id.expiration.ms` | `604800000`（7天） | 没有事务状态更新时使`transactional.id`过期。进行中的事务不会过期。只读配置 |
| `transaction.remove.expired.transaction.cleanup.interval.ms` | `3600000`（1小时） | 过期事务清理周期 |
| `transaction.state.log.num.partitions` | `50` | `__transaction_state`分区数，部署后不要改 |
| `transaction.state.log.replication.factor` | `3` | 集群小于该值时内部Topic创建失败 |
| `transaction.state.log.min.isr` | `2` | Broker默认值。开发用`config/server.properties`下调为1 |
| `transaction.two.phase.commit.enable` | `false` | Producer配置。为`true`时Broker不会让该客户端的事务过期 |

`transactional.id.expiration.ms`默认是**7天**，这一点常被记错。1天是`producer.id.expiration.ms`（Producer ID过期）的默认值，事务ID过期的默认值是7天。选择Spring Kafka的`maxAge`时，参照的就是这7天（5.4节）。

```mermaid
sequenceDiagram
  participant P as Producer
  participant TC as Transaction Coordinator
  participant L as Partition Leader
  participant C as read_committed Consumer
  P->>TC: InitProducerId(transactional.id)
  TC-->>P: producerId · epoch
  P->>P: beginTransaction()
  P->>L: Produce(epoch · records)
  L->>TC: 首个Produce隐含把分区加入事务
  TC-->>L: 分区已加入
  L-->>P: acks=all响应
  P->>TC: TxnOffsetCommit(消费者offset)
  TC-->>P: 预留offset提交
  P->>TC: EndTxn(commit)
  TC->>L: WriteTxnMarkers(commit marker)
  TC-->>P: 分配下一个epoch
  L-->>C: LSO前移 · 记录可见
```

事务Marker是真实写入每个分区日志的控制记录。它占用一个offset，但不会投递给消费者。因此使用事务的分区offset不连续，用offset差值数记录条数会数错。`__consumer_offsets`也是同一类日志，这一注意点同样适用。

### 5.2 KIP-890服务端防御——epoch递增与隐含添加分区

从Kafka 4.0起，**Transactions Server-Side Defense（KIP-890）**在服务端默认开启，堵上旧协议的两个漏洞。

- **每个事务epoch递增**：每次写提交或中止Marker时都递增Producer epoch。事务由`(producerId, epoch)`唯一标识，因网络延迟迟到的前一个事务的记录或`EndTxn`不会混进下一个事务；旧epoch的包会被fence。
- **隐含添加分区**：新客户端不再显式发送`AddPartitionsToTxn`，事务的第一次`Produce`会隐含地把该分区加入事务。这消除了“先写再添加分区”造成悬挂事务（hanging transaction）的缺陷客户端。

旧客户端怎么办？KIP-890分三步设计：第一步是事务状态记录的flexible字段与KIP-360的Producer ID工作；第二步是epoch递增与隐含添加分区（4.0+客户端）；第三步是面向旧客户端的校验。收到旧客户端Produce的Leader，会先以`verifyOnly`模式向Coordinator调用`AddPartitionsToTxn`确认事务是否在进行，再写入。该请求版本仅服务器内部使用、需要`CLUSTER`权限，客户端无法直接使用。

协议由`transaction.version`特性标志控制。Kafka 4.0起服务端自动开启，显式开启即设为`transaction.version=2`。4.0及以上的Producer客户端在服务端开启时会使用新协议；客户端无需重启，会在下次连接（或重连）时动态升级，但不会在事务中间升级，从下一个事务开始生效。降级同样安全，机制相同。

性能特征也不同。过去客户端发`AddPartitionsToTxn`、服务端再校验，共两次调用；新协议只需服务端添加一次。但`endTransaction`是异步的，客户端可能在Marker写完前就添加下一个事务的分区，服务端会收到`CONCURRENT_TRANSACTIONS`。服务端会从`add.partitions.to.txn.retry.backoff.ms`（默认20ms）重试到`add.partitions.to.txn.retry.backoff.max.ms`（默认100ms），之后仍失败才返回客户端。两者都是只读Broker配置；事务端到端延迟不会增加，只是等待从客户端退避转移到部分Produce的延迟里。旧客户端的校验路径通过`kafka.server:type=AddPartitionsToTxnManager`的`VerificationFailureRate`和`VerificationTimeMs`观察。

Kafka 4.4.0的KIP-1319把这条链路里的offset提交API `TxnOffsetCommit`升到v6：Topic名换成Topic ID，`GenerationId`改名`GenerationIdOrMemberEpoch`，原本笼统归为`ILLEGAL_GENERATION`的错误细分为`GROUP_ID_NOT_FOUND`、`STALE_MEMBER_EPOCH`、`UNKNOWN_TOPIC_ID`。在事务Producer提交消费者组offset的read-process-write路径上，更容易区分根因。

### 5.3 消费者`isolation.level`与LSO

只想看事务Producer已提交的记录，消费者必须把`isolation.level`设为`read_committed`。**Java消费者默认是`read_uncommitted`**，同一Topic上的默认消费者连已中止事务的记录都会收到。

- `read_committed`下`poll()`最多返回到**LSO（Last Stable Offset）**。LSO是第一个打开事务的offset减一（没有进行中事务时等于高水位）；进行中事务之后的记录也会被压住，直到事务结束。有事务在进行时，消费者读不到高水位。
- `read_committed`下`seekToEnd()`返回的也是**LSO**而不是高水位。事务开着时，“追到末尾”的位置就停在LSO。
- 一个长时间打开的事务会卡住该分区所有`read_committed`消费者。`transaction.timeout.ms`（默认60秒）和`transaction.max.timeout.ms`（默认15分钟）是上限，但僵尸Producer、Coordinator故障、Marker扇出延迟都可能让LSO长时间不动。LSO卡住是很容易误诊为“消费者慢”的故障。
- `read_uncommitted`（默认）的消费者无视LSO，连已中止的记录也照收。同一Topic的读者只要有一个是`read_uncommitted`，对那个读者来说事务原子性就不存在了。

语言之间默认值也有差异。librdkafka系消费者的`isolation.level`默认是`read_committed`（Confluent Python Client 2.x与4.4 Preview文档）。“Java消费者默认`read_uncommitted`不安全”说的是Java客户端；混用消费者的团队要确认各客户端的默认值。

### 5.4 Spring Kafka 4.2事务配置

Spring for Apache Kafka 4.2.0（2026-11-19）以`kafka-clients` 4.4.0与Spring Framework 7.1为基准；4.2.1（2026-12-17打标签、12-24在Maven Central发布）把`ExceptionMatcher`指数级的原因链遍历（CVE-2026-59498）改为线性，并修复了超过一天的retry topic退避被悄悄跳过的问题。与Producer、事务相关的变更是4.2.0的“在`InvalidPidMappingException`之后重建幂等的非事务Producer”（#4907）。

开启事务最短的方式是配置`spring.kafka.producer.transaction-id-prefix`。Spring Boot看到该属性后会自动配置`KafkaTransactionManager` Bean，并接入监听器容器。

| 配置或行为 | 值或规则 | 注意点 |
|---|---|---|
| `spring.kafka.producer.transaction-id-prefix` | 每个实例唯一 | `transactional.id`为`prefix + n`（n从0开始）。实例之间重叠会互相fence |
| `spring.kafka.template.allow-non-transactional` | 默认`false`（4.1加入） | 事务模板在事务外调用默认抛`IllegalStateException`；为`true`时走非事务Producer发送 |
| `DefaultKafkaProducerFactory.maxAge` | 短于`transactional.id.expiration.ms`（默认7天） | 2.5.8起。防止空闲的事务Producer过期后（无重平衡）抛`ProducerFencedException` |
| `setProducerPerThread(true)` | 默认`false` | 2.3起。每线程一个Producer时，线程结束必须自己调用`closeThreadBoundProducer()`；`destroy()`、`reset()`不会关闭它们 |
| `TransactionIdSuffixStrategy` | `DefaultTransactionIdSuffixStrategy(maxCache)` | 3.2起。用尽范围抛`NoProducerAvailableException`。配合`KafkaTransactionManager`与`ConcurrentMessageListenerContainer`时`maxCache ≥ concurrency` |
| `KafkaTemplate.executeInTransaction` | 回调正常返回则提交，抛异常则回滚 | 若已有事务进行中，不会复用，而是新建嵌套事务 |
| 容器事务 + Non-blocking retry | 不能并用 | 监听器抛异常时容器事务仍提交，记录进入retry topic |
| `KafkaTransactionManager`同步 | 默认关闭 | 与`DataSourceTransactionManager`共用时不要在两者上都开同步 |
| `ChainedKafkaTransactionManager` | 2.7起弃用 | 改为在容器上放`KafkaTransactionManager`，并在监听方法加`@Transactional` |

`KafkaTransactionManager`是`PlatformTransactionManager`，但无法提供XA事务。与数据库事务“同步”只是确定提交顺序的尽力而为。按文档示例，在`@Transactional`（数据库事务管理器）里调用`kafkaTemplate.send()`，数据库先提交、Kafka后提交；想先提交Kafka就嵌套：外层方法用数据库管理器，内层`@Transactional`方法用`KafkaTransactionManager`。若同步事务在主事务已提交后提交失败，2.5.17、2.6.12、2.7.9、2.8.0起会把异常抛给调用方，以前则是只记调试日志、悄悄吞掉。

```yaml
spring:
  kafka:
    bootstrap-servers: kafka-1:9092,kafka-2:9092,kafka-3:9092
    producer:
      acks: all
      compression-type: zstd
      batch-size: 32KB
      transaction-id-prefix: order-producer-${HOSTNAME}-
      properties:
        linger.ms: 20
    template:
      observation-enabled: true
    consumer:
      isolation-level: read_committed
      enable-auto-commit: false
```

Spring Boot 4.2的`KafkaProperties.Producer`有`acks`、`batchSize`、`bufferMemory`、`compressionType`、`retries`、`transactionIdPrefix`、`properties`等字段；没有专属字段的值（如`enable.idempotence`、`linger.ms`）通过`spring.kafka.producer.properties.*`传入。`spring.kafka.template.observation-enabled`默认`false`，要做追踪与观测就要打开（[OpenTelemetry分布式追踪实战](/zh/posts/opentelemetry-distributed-tracing-design/)）。

```java
@Configuration
class KafkaTxConfig {

    @Bean
    ProducerFactory<String, String> producerFactory() {
        Map<String, Object> config = new HashMap<>();
        config.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, "kafka-1:9092,kafka-2:9092,kafka-3:9092");
        config.put(ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG, StringSerializer.class);
        config.put(ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG, StringSerializer.class);
        config.put(ProducerConfig.ACKS_CONFIG, "all");
        config.put(ProducerConfig.ENABLE_IDEMPOTENCE_CONFIG, true);
        config.put(ProducerConfig.COMPRESSION_TYPE_CONFIG, "zstd");

        DefaultKafkaProducerFactory<String, String> factory = new DefaultKafkaProducerFactory<>(config);
        factory.setTransactionIdPrefix("order-producer-" + instanceId + "-");
        factory.setMaxAge(Duration.ofHours(6)); // < transactional.id.expiration.ms (默认7天)
        return factory;
    }

    @Bean
    KafkaTransactionManager<String, String> kafkaTransactionManager(ProducerFactory<String, String> pf) {
        return new KafkaTransactionManager<>(pf);
    }

    @Bean
    KafkaTemplate<String, String> kafkaTemplate(ProducerFactory<String, String> pf) {
        KafkaTemplate<String, String> template = new KafkaTemplate<>(pf);
        template.setAllowNonTransactional(false);
        return template;
    }
}
```

监听器里做read-process-write时，`kafkaTemplate.send()`会自动加入容器事务开启的事务；消费者offset也在同一事务里提交，监听器抛异常时，发出的记录与offset一起回滚。

```java
@KafkaListener(topics = "orders.incoming", groupId = "order-processor")
public void process(String order) {
    kafkaTemplate.send("orders.validated", order); // 加入容器事务
}
```

还有一个注意点：如果监听器里还写数据库，Kafka事务和数据库事务是两回事。监听器写完数据库再抛异常，Kafka回滚了，但数据库里的行还在。这个边界就是5.5节的主题。

### 5.5 Exactly-once的边界——数据库在Kafka事务之外

Kafka事务能覆盖的只有Kafka分区和`__consumer_offsets`（消费者offset）。数据库写入、HTTP调用、邮件发送都放不进同一事务，Kafka与数据库之间也没有2PC/XA；文档也说明`KafkaTransactionManager`无法提供XA。因此“Kafka exactly-once + 数据库写入”有三条解法。

1. **Transactional Outbox**：在同一个数据库事务里写业务表和outbox表，由独立的转发器（SKIP LOCKED轮询或Debezium CDC）发往Kafka。这消除了数据库提交与发布之间的双写问题（[事务性发件箱实战设计](/zh/posts/transactional-outbox-pattern/)、[CDC与Debezium 3.8 + PostgreSQL实战设计](/zh/posts/cdc-debezium-postgresql-production-design/)）。
2. **幂等消费者**：保留Kafka事务，把数据库写入做成幂等——事件ID或`(topic, partition, offset)`唯一约束，或按[API幂等键实战设计](/zh/posts/idempotency-key-design/)做键控处理。
3. **基于查询的补偿**：先提交数据库，Kafka发布失败时走重试与补偿任务。实现简单，但漏掉的补偿必须被监控。

把数据库和Kafka一起放进`@Transactional`并开启`KafkaTransactionManager`同步，只能确定提交顺序，给不了原子性：提交过程中故障，就会留下只提交了一方的状态。接受这个限制，从三条路里选一条，才是诚实的做法。

## 6. 观测、故障处置与检查清单

### 6.1 要看的指标

| 层 | 指标 | 看什么 |
|---|---|---|
| Producer | `record-send-rate`、`record-error-rate`、`record-retry-rate` | 吞吐、错误率、重试率。`record-retry-rate`相对`record-send-rate`上升时查ISR、Broker、网络 |
| Producer | `request-latency-avg`、`request-latency-max` | Produce往返。接近30秒就看`request.timeout.ms`与ISR |
| Producer | `batch-size-avg`、`records-per-request-avg`、`compression-rate-avg` | 批次是否按预期合并、压缩是否有效 |
| Producer | `bufferpool-wait-ratio`、`bufferpool-wait-time-ns-total`、`record-queue-time-avg` | `buffer.memory`压力与批量等待。缓慢上升是`BufferExhaustedException`的前兆 |
| Broker | `UnderReplicatedPartitions`、`UnderMinIsrPartitionCount`、`AtMinIsrPartitionCount` | ISR收缩。`UnderMinIsrPartitionCount > 0`时`acks=all` Producer开始失败 |
| Broker | `OfflinePartitionsCount`、`ActiveControllerCount` | 无Leader的分区、Controller选举状态（正常时集群合计为1） |
| KRaft | `kafka.server:type=raft-metrics`的`Current Leader`、`High Watermark`、`Log End Offset`、`Average Commit Latency` | Quorum Leader与提交延迟。`Current Leader=-1`持续即Quorum丢失 |
| 事务 | `kafka.server:type=transaction-coordinator-metrics,name=partition-load-time-avg`、`AddPartitionsToTxnManager,name=VerificationFailureRate` | 事务状态加载时间、旧客户端校验失败率 |
| 消费者 | 消费组Lag、`records-lag-max`、LSO是否卡住 | `read_committed`消费者是否停在高水位以下的LSO |

Spring Boot 4.2的`KafkaMetricsAutoConfiguration`通过`MicrometerProducerListener`与`MicrometerConsumerListener`挂上`KafkaClientMetrics`，把JMX指标暴露为Micrometer指标（`kafka.producer.*`等，带`spring.id`标签）。如果自己定义了`ProducerFactory` Bean覆盖了默认自动配置，这些监听器可能缺失，要注入`DefaultKafkaProducerFactoryCustomizer`并调用`customize(factory)`，或手动挂监听器。

### 6.2 按症状处置

| 症状 | 常见原因 | 处置 |
|---|---|---|
| `TimeoutException: Expiring N record(s)` | 在`delivery.timeout.ms`（120秒）内拿不到确认：ISR不足、Broker过载、Leader迁移 | 看`UnderReplicatedPartitions`、`UnderMinIsrPartitionCount`、请求延迟、ISR恢复时间。`retries`已无上限 |
| `NotEnoughReplicas` | `acks=all`但ISR < `min.insync.replicas` | 找副本滞后原因（`replica.lag.time.max.ms` 30秒）。不要靠开启`unclean.leader.election.enable`绕过 |
| `NotEnoughReplicasAfterAppend` | 追加后、响应前ISR跌破阈值 | 记录可能残留，检查重试与去重设计 |
| `BufferExhaustedException` / 超过`max.block.ms` | `buffer.memory`（32MiB）不足、元数据延迟 | 调整`batch.size`、Producer数量、`buffer.memory`，确认Broker可达 |
| `RecordTooLargeException` | 超过`max.request.size`（1MiB）或`max.message.bytes`（1048588） | 拆分或压缩负载；确有必要时同时上调两侧上限 |
| `ProducerFencedException`、`InvalidProducerEpochException` | 另一实例使用了同一`transactional.id`，或空闲过期（7天）后复用 | 每实例唯一前缀，`maxAge` < 7天 |
| `OutOfOrderSequenceException` | 幂等Producer状态不一致（PID或序列号损坏） | 重试无法恢复的致命错误，关闭并重建Producer |
| `CONCURRENT_TRANSACTIONS`频繁 | 前一事务Marker完成慢、`EndTxn`慢 | 偶发属正常；频繁时查Marker扇出、Coordinator负载、`transaction.timeout.ms` |
| `read_committed`消费者卡住 | 长时间打开的事务、僵尸Producer | 确认LSO是否卡住，检查事务超时与Coordinator状态 |
| `InvalidTxnTimeoutException` | `transaction.timeout.ms` > `transaction.max.timeout.ms`（900000） | 把客户端超时压到Broker上限以下 |

### 6.3 诊断命令

```bash
# Topic的ISR与配置（min.insync.replicas, compression.type）
bin/kafka-topics.sh --bootstrap-server localhost:9092 --describe --topic orders.incoming
# 消费组Lag
bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 --describe --group order-processor
# 特性版本（metadata.version, transaction.version, share.version, kraft.version）
bin/kafka-features.sh --bootstrap-controller localhost:9093 describe
# KRaft Quorum状态
bin/kafka-metadata-quorum.sh --bootstrap-server localhost:9092 describe --status
# 4.4+：Broker与Controller API版本
bin/kafka-cluster.sh api-versions --bootstrap-server localhost:9092
# 显式带配置发测试消息
bin/kafka-console-producer.sh --bootstrap-server localhost:9092 \
  --topic orders.incoming --producer-property acks=all --producer-property enable.idempotence=true
```

### 6.4 12项检查清单

1. 把**3副本 + `min.insync.replicas=2` + `acks=all`**定为业务Topic标准，不保留默认的`min.insync.replicas=1`。
2. 确认**`unclean.leader.election.enable=false`**。KRaft下动态开启要等选举线程周期（默认5分钟），立即选举要用`kafka-leader-election.sh`的`unclean`选项。
3. **信任Java客户端的`enable.idempotence=true`与`acks=all`默认值**，同时检查有没有覆盖`acks`、`retries`、`max.in.flight`的代码。librdkafka系要显式设置`enable.idempotence=true`。
4. 用延迟与吞吐预算决定**`linger.ms`、`batch.size`、`compression.type`（zstd默认级别3）**，并保持`delivery.timeout.ms` ≥ `request.timeout.ms` + `linger.ms`。
5. 关注**`buffer.memory`（32MiB）与`max.block.ms`（60秒）**，对`bufferpool-wait-ratio`、`record-queue-time-avg`设告警。
6. **分区键按实体划分**，让同键落同分区；有键Topic事后不要改分区数。无键事件用默认sticky分区器。
7. 4.x集群核对**KRaft状态、`metadata.version`、`kraft.version`**；升级4.4前检查`kafka-storage`格式化工具版本（KIP-1170）与OAUTHBEARER fail-fast设置。
8. 4.4的**`bootstrap.resolve.timeout.ms`默认0（同步）**。改为异步就要实现`BootstrapResolutionException`处理与客户端重建路径，并记住Streams、Connect暂不支持。
9. **事务Producer每实例唯一`transactional.id`（前缀）**，`transaction.timeout.ms`（60秒）≤ `transaction.max.timeout.ms`（900秒），按`transactional.id.expiration.ms`（7天）决定Producer寿命。
10. **Spring Kafka**：`transaction-id-prefix` + `isolation-level: read_committed` + `enable-auto-commit: false`，`maxAge` < 7天，`allowNonTransactional`只在需要处开启。容器事务与non-blocking retry不混用。
11. 与数据库一起用时，**Kafka事务包不住数据库**是前提，要配Outbox、CDC或幂等消费者。
12. **指标与告警**：Producer的`record-error-rate`、`record-retry-rate`、`request-latency`、`bufferpool-wait-ratio`，Broker的`UnderReplicatedPartitions`、`UnderMinIsrPartitionCount`、`OfflinePartitionsCount`、`ActiveControllerCount`，KRaft的`Current Leader`，以及`read_committed`的LSO延迟，都要放进看板。

Kafka Producer配置大体上确实“默认值已经不错”。但这是Kafka 3.0、4.0把`acks=all`、幂等、`linger.ms=5`和KIP-890事务协议改成默认的结果，而这些默认值所依赖的条件（`min.insync.replicas=2`、健康的ISR、唯一的`transactional.id`、数据库之外的幂等性）仍然要靠运维来补齐。上面12项里只要1、3、9、10、11到位，下一次故障时就能很快分清是“Producer慢”还是“Kafka丢了数据”。
