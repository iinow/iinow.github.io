---
layout: post
title: "Kafka消费者重试与DLQ实战：Poison Pill、顺序保证与KIP-848重平衡"
summary: "加上重试之后，每五分钟就重平衡一次，DLT里堆着谁也读不懂的字节。反序列化失败为什么到不了ErrorHandler，阻塞式与非阻塞式重试的取舍，Spring for Apache Kafka 4.x里悄然改变的默认值，以及为什么把Kafka升到4.0也不会打开KIP-848。"
image: /img/og/kafka-consumer-retry-dlq-design-zh.png
image_alt: "Kafka消费者重试与DLQ实战：Poison Pill、顺序保证与KIP-848重平衡"
category: 开发
lang: zh
ref: kafka-consumer-retry-dlq-design
permalink: /zh/posts/kafka-consumer-retry-dlq-design/
---

<dl class="facts">
  <div><dt>默认重试</dt><dd>10<small>次（间隔0ms）</small></dd></div>
  <div><dt>max.poll.interval.ms</dt><dd>300000<small>5分钟</small></dd></div>
  <div><dt>@RetryableTopic</dt><dd>3<small>次尝试</small></dd></div>
  <div><dt>group.protocol</dt><dd>classic<small>客户端默认</small></dd></div>
</dl>

## “加了重试之后，每五分钟重平衡一次”

订单事件消费者偶尔会失败，库存服务时不时超时。于是加了重试。

```java
factory.setCommonErrorHandler(new DefaultErrorHandler(
        new DeadLetterPublishingRecoverer(kafkaTemplate),
        new ExponentialBackOff(1000, 2.0)));   // 1秒、2秒、4秒、8秒 …
```

上线第二天，消费者日志每五分钟就出现这一行：

```
Membership in group order-consumer has been lost, re-joining
```

两件事撞在了一起。随着退避变长，停留在单条记录上的时间超过了 `max.poll.interval.ms`（默认300,000ms，即五分钟），而这期间一次 `poll()` 都没有调用。broker 判定这个消费者已经死亡，把它从组里移除。分区转移到另一个实例，那个实例又在这条记录上花同样长的时间，再次被踢出。重试越长，**重平衡越频繁**。

DLT 也不干净。堆在那里的记录值不是 JSON，而是三十个字节的二进制。想回放也打不开。

本文围绕这两件事，整理在生产环境给消费者加重试时反复遇到的那些问题。

这是系列文章的延续。重试策略本身（次数、间隔、抖动）的计算见[熔断与重试的实战设计](/zh/posts/circuit-breaker-and-retry-design/)，DLT 把失败延期之后的去重规则见[API幂等键实战设计](/zh/posts/idempotency-key-design/)，不丢失地把失败推出去的结构见[Transactional Outbox模式](/zh/posts/transactional-outbox-pattern/)。

## 1. 失败发生在两个地方

设计重试之前，先把失败按发生位置分开。Kafka 消费者的异常来自两个点，它们从两扇不同的门出去。

**第一，`poll()` 内部。** 把记录的字节变成对象，这件事在 `poll()` 返回之前就完成了。这里失败，监听器根本不会被调用，`ErrorHandler` 也不会被调用。异常穿透 `poll()`，在容器线程上抛出。

**第二，监听器内部。** 对象正常构造出来了，但处理逻辑失败。这个异常沿着监听器 → 容器 → `ErrorHandler` 传递，走你配置的重试与 DLT 路径。

这个区分之所以重要，是因为第一种情况下**你的重试配置一次都不会执行**。阻塞式也好，非阻塞式也好，致命异常分类也好，全都在监听器后面。

```mermaid
flowchart TB
  P["poll()"] --> D{"字节转成对象了吗"}
  D -->|"失败"| E["监听器不被调用<br/>异常从 poll() 抛出"]
  E --> F["所有重试配置被绕开"]
  D -->|"成功"| L["执行监听器"]
  L --> T{"异常分类"}
  T -->|"6种致命异常"| F2["直接进入Recoverer<br/>不重试"]
  T -->|"临时性故障"| S{"重试方式"}
  S -->|"Blocking"| B["同一分区seek<br/>线程等待"]
  S -->|"Non-Blocking"| N["转发到 -retry 主题<br/>提交偏移量"]
  B --> R{"还有剩余尝试吗"}
  N --> R
  R -->|"有"| L
  R -->|"用尽"| F2
  F2 --> DL["发送到DLT"]
```

## 2. Poison Pill：反序列化失败到不了 ErrorHandler

这是实践中最常见的事故。有人往主题里塞了一条 schema 不同的消息。可能是生产者 bug，可能是另一个团队往同一主题写，也可能是 Avro schema 正在演进。

如果用普通的 `JacksonJsonDeserializer`，会发生这些事。

1. `poll()` 取出这条记录。
2. 反序列化器抛出 `SerializationException`。
3. `KafkaConsumer` 把它包成 `RecordDeserializationException` 抛出 `poll()`。
4. **偏移量不前进。** 下一次 `poll()` 又取到同一条记录。
5. 回到第2步。

容器不会死，只是不断刷日志。这更糟。分区永远停在这个偏移量上，后面所有正常消息一条都不会被处理。消费者积压一路上涨，如果没有告警，一天之后才会发现。

### 2.1 用 ErrorHandlingDeserializer 把异常变成数据

解法是给反序列化器套一层。`ErrorHandlingDeserializer` 在委托对象失败时**不抛异常**，而是正常返回记录，值为 `null`，并把原因和原始字节放进消息头。

```yaml
spring:
  kafka:
    consumer:
      bootstrap-servers: localhost:9092
      key-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      value-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      properties:
        "[spring.deserializer.key.delegate.class]": org.apache.kafka.common.serialization.StringDeserializer
        "[spring.deserializer.value.delegate.class]": org.springframework.kafka.support.serializer.JacksonJsonDeserializer
        "[spring.json.value.default.type]": com.example.order.OrderEvent
        "[spring.json.trusted.packages]": com.example
```

现在 `poll()` 会成功。对于单条记录的监听器，容器看到这个头就**跳过监听器**，直接把记录交给 `ErrorHandler`。`DeserializationException` 属于致命异常，因此不重试就进入 Recoverer（即 DLT）。卡住的分区也走到下一个偏移量。

有一点要记住：**`null` 值仍然可能进到监听器**。批量监听器就是这样。

### 2.2 要把原始字节送进 DLT，就得按类型分流序列化器

`DeadLetterPublishingRecoverer` 基本原样发送失败的记录。反序列化失败的记录，`value()` 是 `byte[]`。如果 DLT 用的 `KafkaTemplate` 只注册了 JSON 序列化器，这个 `byte[]` 要么被弄坏成 JSON，要么直接抛异常。

所以发往 DLT 与 retry 主题的模板必须**按类型选择序列化器**。

```java
@Bean
ProducerFactory<String, Object> dlqProducerFactory(KafkaProperties props) {
    return new DefaultKafkaProducerFactory<>(
            props.buildProducerProperties(),
            new StringSerializer(),
            new DelegatingByTypeSerializer(Map.of(
                    byte[].class, new ByteArraySerializer(),          // 反序列化失败留下的原始字节
                    OrderEvent.class, new JacksonJsonSerializer<>()    // 正常对象
            ), true));
}

@Bean
KafkaTemplate<String, Object> dlqKafkaTemplate(ProducerFactory<String, Object> pf) {
    return new KafkaTemplate<>(pf);
}
```

`DelegatingByTypeSerializer` 的第二个参数（`true`）表示没有精确匹配时改用 `instanceof` 判断。只注册精确的类，子类型和代理对象就会漏掉。

模板的值类型必须是 `Object`。声明成 `KafkaTemplate<String, OrderEvent>` 就没有地方放 `byte[]`。而且 DLT 记录的值是 `byte[]`，读取 DLT 的消费者应该用 `ByteArrayDeserializer` 读，在应用层判断。想按 JSON 读，只会在 DLT 里再造一次同样的反序列化失败。

### 2.3 YAML 里带点的键要加方括号

指定委托类的键（`spring.deserializer.value.delegate.class`）**含有点号**。在 YAML 里照写，Spring 会试图构造 `spring` → `deserializer` → `value` … 的嵌套映射，最后的 `class` 被当成列表元素，报 `Cannot bind property`。

```yaml
# 错误 — 会被拆成嵌套键
spring.deserializer.value.delegate.class: org.springframework.kafka.support.serializer.JacksonJsonDeserializer

# 正确
properties:
  "[spring.deserializer.value.delegate.class]": org.springframework.kafka.support.serializer.JacksonJsonDeserializer
```

在 `.properties` 文件里不需要方括号。两种格式来回切换，就是这个坑的来源。这个键绑定失败时，委托类是 `null`，`ErrorHandlingDeserializer` 会把每条记录都当作失败。症状是“所有消息都进 DLT”。

## 3. 阻塞式重试：守住顺序，代价是停住分区

监听器内部异常默认的处理器是 `DefaultErrorHandler`。不做配置时它使用 `FixedBackOff(0L, 9)`：**总共10次尝试，间隔0ms**。立刻再打9次，还不行就交给 Recoverer（默认打 ERROR 日志）。

机制是这样：容器在调用错误处理器之前，**先提交失败记录之前的偏移量**。错误处理器 seek 回失败的偏移量，同一条记录（以及它后面的记录）在下次 `poll()` 时重新下来。从监听器角度看，就是“同一条记录又来了”。

好处很明确：**分区内的顺序得以保持**。第3条在重试时，第4、5条不会被处理。如果同一订单的创建 → 支付 → 发货事件按顺序落在同一个分区，这个性质不能没有。

代价是延迟。重试期间消费者线程占着那个分区（准确说是这个容器分配到的所有分区）。一条失败的记录挡住后面的一切。这就是 **Head-of-Line Blocking**。

### 3.1 退避总和超过 max.poll.interval.ms 就会重平衡

消费者必须在 `max.poll.interval.ms`（默认300,000ms）内再次调用 `poll()`。阻塞式重试在这期间不调用 `poll()`。默认的 `FixedBackOff(0L, 9)` 间隔为0，所以没问题；但一引入退避，算术就变了。

| 退避 | 尝试次数 | 最大累计等待 |
|---|---|---|
| `FixedBackOff(1000, 9)` | 10次 | 约9秒 |
| `ExponentialBackOff(1000, 2.0)`（maxInterval 默认30秒） | 10次 | 约2分30秒 |
| `ExponentialBackOff(2000, 2.0)`（同样的上限） | 15次 | 约5分30秒 → 重平衡 |

超过五分钟，broker 把这个消费者从组里移除。移除 → 重新分配 → 又在这条记录上花五分钟 → 又被移除。有多个实例时，被分配到的实例重复同样的循环，日志里满是 `Membership in group ... has been lost` 和重平衡。进行中的偏移量没提交，所以不会丢数据，但这期间**整个组的吞吐接近零**。

### 3.2 暂停容器可以维持会话

`ContainerPausingBackOffHandler` 不睡线程，而是**暂停容器**，退避结束后恢复。暂停期间容器继续跑空的 `poll()`，所以 `max.poll.interval.ms` 得到满足，心跳也正常。

```java
@Bean
DefaultErrorHandler errorHandler(KafkaTemplate<String, Object> dlqKafkaTemplate,
                                 ListenerContainerRegistry registry,
                                 TaskScheduler scheduler) {
    var handler = new DefaultErrorHandler(
            new DeadLetterPublishingRecoverer(dlqKafkaTemplate),
            new ExponentialBackOff(2000, 2.0));         // maxInterval 默认30秒
    handler.setBackOffHandler(new ContainerPausingBackOffHandler(
            new ListenerContainerPauseService(registry, scheduler)));
    return handler;
}
```

`TaskScheduler` 负责在退避结束后恢复容器。Spring Boot 提供默认实现，但如果你没在别处用调度，显式声明一个 Bean 更稳妥。

这里有个容易漏的陷阱：**`DefaultErrorHandler` 的重试次数完全由 `BackOff` 决定**。默认的 `FixedBackOff(0L, 9)` 之所以是10次，原因就在这里；换成 `ExponentialBackOff`，它的上限就成了重试上限。`ExponentialBackOff` 如果不设置最大经过时间（`maxElapsedTime`），事实上会无限重试（等同于 `FixedBackOff.UNLIMITED_ATTEMPTS`）。用指数退避就一并设定最大经过时间；想按次数截断就写 `FixedBackOff(2000, 9)`。无限重试本身就是分区停摆，而且在容器停止之前永远不会进 DLT。

还有两点要注意：

- **精度受 `pollTimeout` 影响。** 容器在 `poll()` 里等待的时间（默认5秒）可能把实际退避拉长。需要秒级准确度时，这个值也要一起看。
- **暂停是容器级而非分区级。** 同一容器里的其他分区也会停。只想停一个分区，需要基于 `ListenerContainerPauseService.pausePartition(...)` 的退避处理器。

如果退避需要到分钟级，或者一个分区的失败不该长时间挡住其他消息，答案就是非阻塞式重试。

## 4. 非阻塞式重试：放弃顺序，换取吞吐

`@RetryableTopic` 把失败的记录**转发到单独的主题**，并提交主分区的偏移量。主消费者立刻处理下一条。

```java
@RetryableTopic(
        attempts = "4",
        backOff = @BackOff(delay = 1000, multiplier = 2.0, maxDelay = 10_000),
        dltTopicSuffix = "-dlt")
@KafkaListener(topics = "order-events", groupId = "order-consumer")
public void onOrderEvent(OrderEvent event) {
    inventoryService.reserve(event);
}

@DltHandler
public void onDeadLetter(OrderEvent event,
                         @Header(KafkaHeaders.DLT_EXCEPTION_CAUSE_FQCN) String cause,
                         @Header(KafkaHeaders.DLT_ORIGINAL_OFFSET) long originalOffset) {
    deadLetterRepository.save(event, cause, originalOffset);
}
```

路径并不简单。框架代替监听器接收失败，发送到下一个目标主题，那个主题的消费者**暂停分区直到消息头里的时刻**，然后恢复。

```mermaid
sequenceDiagram
    participant M as 主消费者
    participant T as order-events-retry-1000
    participant D as order-events-dlt
    M->>T: 处理失败 → attempts=1, backoff-timestamp=now+1s
    Note over M: 提交失败记录的偏移量（继续前进）
    T->>T: 到点之前暂停分区
    T->>T: 恢复并重新处理（attempt 1）
    T->>T: 再次失败 → attempts=2, now+2s
    T->>T: 恢复并重新处理（attempt 2）
    T->>D: 尝试用尽 → 发送到DLT
    Note over D: DltHandler 或默认的日志消费者
```

延迟通过 `retry_topic-backoff-timestamp` 消息头传递。重试消费者在时刻到达之前不读那个分区，所以不是线程在睡，而是**消息在主题里等**。因此十分钟的退避与 `max.poll.interval.ms` 无关，其他记录照常流动。

### 4.1 默认值比想象的短

`@RetryableTopic` 默认 `attempts = "3"`、`backOff = @BackOff`（固定1000ms）。也就是**首次1次加2次重试**，总等待2秒。要吸收一次瞬时超时，往往不够。请显式调大。

主题名也随版本变化。从 Spring for Apache Kafka **4.1** 起，相同间隔的重试**默认复用一个主题**（`sameIntervalTopicReuseStrategy = SINGLE_TOPIC`）。默认配置下只会生成 `order-events-retry` 和 `order-events-dlt` 两个。

用指数退避就按间隔拆主题（`-retry-1000`、`-retry-2000`、`-retry-4000` …）。想每个间隔一个主题，指定 `sameIntervalTopicReuseStrategy = MULTIPLE_TOPICS`。无论哪种，默认发送到**与原主题相同的分区号**，所以 retry 与 dlt 主题的分区数最好和原主题一致（少了会打警告，由生产者挑分区）。

### 4.2 非阻塞式破坏了什么

- **顺序。** 分区0的第3条待在重试主题里时，第4、5条已经在主主题处理完。重试成功的话，第3条在第5条之后才生效。同一个键的事件顺序重要，就不能用这种方式。（即使在同一个分区里按顺序进来，顺序也会乱。这是与阻塞式的根本差别。）
- **批量监听器。** `@RetryableTopic` 不能与批量监听器一起用。批量要 DLT，就用 `DefaultErrorHandler` 加 `DeadLetterPublishingRecoverer`，并抛 `BatchListenerFailedException`。
- **容器事务。** `@RetryableTopic` 不能与容器事务组合。
- **组 ID。** 不写 `groupId`，重试主题的消费者会挤在同一个组里，重试主题的重平衡会连带震动主主题。一定写 `groupId`，让重试侧成为由它派生的独立组。
- **模板。** 不指定 `kafkaTemplate` 时，框架按名字找 `defaultRetryTopicKafkaTemplate`，找不到应用启动失败。前面那套 `DelegatingByTypeSerializer` 配置在这里同样需要。

## 5. 怎么选

| | Blocking（`DefaultErrorHandler`） | Non-Blocking（`@RetryableTopic`） |
|---|---|---|
| 重试发生地 | 同一分区、同一消费者 | 单独主题（`-retry`） |
| 分区内顺序 | **保持** | 破坏 |
| 失败期间其他记录 | 同容器的分区一起等 | 继续处理 |
| 偏移量 | 提交到失败记录之前 | 失败记录也立即提交 |
| 长延迟（分钟级） | 受 `max.poll.interval.ms` 约束 | 无此约束 |
| 延迟精度 | 受 `pollTimeout` 影响 | 受 `pollTimeout` 影响 |
| 批量监听器 | 支持 | 不支持 |
| 事务 | `DefaultAfterRollbackProcessor` | 不支持 |
| DLT | 由 Recoverer 发送 | `-dlt` 主题加 `@DltHandler` |
| 配置成本 | 一个错误处理器 Bean | 注解加主题自动创建 |

选择很简单。

- **顺序是契约 → 阻塞式。** 把最大退避放进 `max.poll.interval.ms` 之内，可能变长就加 `ContainerPausingBackOffHandler`。把退避上限定在30秒到1分钟，大多数问题就没了。
- **顺序不是契约、失败又频繁 → 非阻塞式。** 支付通知、搜索索引更新、外部 API 调用，这类“晚一点也行，但要一次”的工作属于这里。
- **两者都要 → 拆主题。** 把顺序敏感和不敏感的事件混在一个主题里，两边都做不好。

## 6. 配了也悄悄溜过去的东西

### 6.1 六种致命异常不重试

`DefaultErrorHandler` 把下面这些当作**不可重试（fatal）**，第一次失败就交给 Recoverer。

`DeserializationException`、`MessageConversionException`、`ConversionException`、`MethodArgumentResolutionException`、`NoSuchMethodException`、`ClassCastException`

重试也不会改变结果，这个清单是合理的。但 `ClassCastException` 也在里面，这一点常被忘记。监听器参数类型写错产生的 `ClassCastException`，不重试就直接进 DLT。翻 DLT 发现原因是已部署代码的类型不匹配，就是这个模式。

反过来，想把自己业务里的“永久失败”排除在重试之外，就注册进去。

```java
handler.addNotRetryableExceptions(OrderAlreadyCancelledException.class);
```

### 6.2 继承 Error 的异常会整体绕开错误处理器

`DefaultErrorHandler` 只处理 `RuntimeException` 系。继承 `Error` 的异常（包括自制的 `AssertionError` 系）到不了错误处理器，而是**立刻终止消费者**。连接关闭，既不重试也不恢复。

更糟的是这个状态看起来像“应用还活着，只有那个消费者死了”。健康检查通过，积压悄悄上涨。写异常类时确认一下是 `extends RuntimeException` 而不是 `extends Error`。

### 6.3 DLT 分区数比原主题少时

`DeadLetterPublishingRecoverer` 的默认目标是 `<原主题>-dlt`，**与原记录相同的分区号**。DLT 只有3个分区而原主题有12个，那9个就不存在。

从 Spring for Apache Kafka 2.7 起，发送前会检查该分区是否存在，不存在就**打 WARN 并让生产者选分区**（`verifyPartition`，默认开启）。所以现在不会失败。换来的是 DLT 内与原分区的对应关系被打乱，以及每条记录一条警告。想一一对应就让 DLT 分区数一致；不在乎就直接指定解析器。

```java
new DeadLetterPublishingRecoverer(template,
        (record, ex) -> new TopicPartition(record.topic() + "-dlt", -1));   // -1 = 由生产者决定
```

重试主题也有同样的问题，那边用 `DeadLetterPublishingRecovererFactory.setPartitionResolver((cr, nextTopic) -> null)` 解决。

另外，DLT 的默认后缀在 3.3 从 `.DLT` 改成了 `-dlt`。从 3.2 及更早升级上来的应用，即使不改任何配置，也会**开始往另一个主题写**。

### 6.4 批量监听器里没有什么是自动的

批量监听器里一条记录失败，整批仍会一次性交给监听器。框架无从知道“第几条失败”，你必须告诉它。

```java
@KafkaListener(id = "batch-deser", topics = "orders", containerFactory = "batchFactory")
public void listen(List<ConsumerRecord<String, OrderEvent>> records) {
    for (int i = 0; i < records.size(); i++) {
        var record = records.get(i);
        if (record.value() == null) {                 // ErrorHandlingDeserializer 留下的痕迹
            throw new BatchListenerFailedException("Deserialization", record);
        }
        try {
            process(record.value());
        } catch (Exception e) {
            throw new BatchListenerFailedException("Processing", e, i);
        }
    }
}
```

抛出 `BatchListenerFailedException`，容器会**提交该索引之前的部分**，从失败记录开始重试。重试用尽后，**只把失败的那一条**送进 DLT，其余继续处理。直接抛普通异常，整批都会成为重试单位。

漏掉 `null` 检查会怎样？`value()` 为 `null` 的记录直接进入 `process(null)`，抛出 `NullPointerException`，原因被记录成 NPE 而不是 `DeserializationException`。调查 DLT 时，真正的原因已经不见了。

## 7. Spring for Apache Kafka 4.x 的变化

按版本整理，各版本的 GA 日期和 Kafka 客户端版本一并列出。

### 7.1 4.0 — Spring Retry 被移除（2025-11-18，kafka-clients 4.1.1）

最大的变化是依赖。**对 Spring Retry 的依赖被删除**，改用 Spring Framework 7 核心的 `BackOff`（`org.springframework.util.backoff`）。这是破坏源码兼容性的改动。

```java
// 3.x
@RetryableTopic(attempts = "5", backoff = @Backoff(delay = 2000, multiplier = 2))
// 4.x
@RetryableTopic(attempts = "5", backOff = @BackOff(delay = 2000, multiplier = 2))
```

- 注解名从 `@Backoff` 改成 `@BackOff`，`@RetryableTopic` 的属性也从 `backoff` 改成 `backOff`。只差一个字母的大小写。
- 字符串属性接受 `Duration` 格式（`"2s"`、`"500ms"`），并支持 SpEL 与属性占位符（`delayString = "${order.retry.delay}"`）。
- `RetryTopicConfigurationBuilder.uniformRandomBackoff()` 被弃用，由 jitter 取代。
- `BinaryExceptionClassifier` → `ExceptionMatcher`。
- `RetryingDeserializer` 的 `RecoveryCallback` 改为接收 `RetryException`（异常加尝试次数）。
- 支持 Jackson 3（`tools.jackson`）。`JsonSerializer`/`JsonDeserializer` 让位给 `JacksonJsonSerializer`/`JacksonJsonDeserializer`，Jackson 2 系列被标注弃用。

由于 `spring-kafka` 不再引入 `spring-retry`，如果你自己的代码里用了 `RetryTemplate`，也得一并迁到 Framework 7 的 API。

### 7.2 4.1 — 相同间隔只用一个主题（2026-06-09，kafka-clients 4.2.1）

`@RetryableTopic` 从 3.2 起默认就是 `SINGLE_TOPIC`，但 `RetryTopicConfigurationBuilder`（编程方式）默认是 `MULTIPLE_TOPICS`。从 4.1 起两边统一为 `SINGLE_TOPIC`。

在生产环境，这会表现为**主题改名**。如果你用 builder 配了固定2秒间隔、5次尝试，3.x 生成的是 `-retry-0`、`-retry-1` …（固定间隔时后缀是索引而不是延迟值），4.1 起变成单个 `-retry`。升级前要先把旧 retry 主题里的消息排空，否则新代码不订阅旧主题，里面的消息会被悄悄搁置。

这个版本还修了异步（suspend）监听器的重试问题。在 4.1.0-M2/RC1 上，`suspend @KafkaListener` 配 `DefaultErrorHandler`，在重试耗尽之后仍会**无限重新投递**同一条失败记录，挂了 `DeadLetterPublishingRecoverer` 时每个循环都会往 DLT 再发一份（spring-kafka #4465）。4.1.0 GA 已修复。

### 7.3 4.2 — 给恢复失败加一个把手（2026-11-19，kafka-clients 4.4.0）

实践中最受欢迎的补充是 `DefaultErrorHandler` 的 `maxRecoveryFailures`。Recoverer 持续失败时（DLT 主题不存在、没有权限），不再无限重投记录，而是在第 n 次失败后打 ERROR 日志并放过。默认是“不限制”，需要就自己打开。

```java
handler.setMaxRecoveryFailures(3);
```

此外，批量监听器的恢复也加上了 DLT 分区存在性检查，`awaitAsyncResultsOnStop` 让容器在关闭时等待进行中的异步监听结果后再提交偏移量。

安全补丁也涉及这一块。4.1.1 与 4.0.7 修复了**`DeadLetterPublishingRecovererFactory` 缺少消息头校验、可导致 poison pill 循环的问题**（CVE-2026-59317），4.1.0 修复了**伪造 `retry_topic-attempts` 消息头可篡改重试路由与退避的问题**（CVE-2026-41727）。如果你的 DLT 与 retry 主题处在任何外部可写入的路径上，这些版本就是最低要求。

## 8. KIP-848 不会因为升级集群就打开

Kafka 4.0（2025-03-18 GA）让 KIP-848 正式可用：由 broker 计算目标分配，各成员通过心跳逐步跟进，取代 JoinGroup/SyncGroup 的 stop-the-world 屏障。

最常见的误解在这里。**把 broker 升到 4.0 并不会迁移你的消费者组。**

- broker 侧默认值确实变了：`group.coordinator.rebalance.protocols` 从 `[classic]` 变成 `[classic, consumer]`，集群准备好了接收新协议。
- 客户端默认值没变。`ConsumerConfig.DEFAULT_GROUP_PROTOCOL` 仍是 `classic`。应用不明说，组就和 2019 年一模一样。

打开它只要一行。

```yaml
spring:
  kafka:
    consumer:
      properties:
        "[group.protocol]": consumer
```

打开之后要知道会变什么。

- **三个客户端设置被忽略。** `heartbeat.interval.ms`、`session.timeout.ms`、`partition.assignment.strategy` 在新协议下不受支持。心跳与会话由 broker 决定（`group.consumer.heartbeat.interval.ms` 默认5000ms，`group.consumer.session.timeout.ms` 默认45000ms），分配由 broker 的 `group.consumer.assignors`（默认 `uniform,range`）负责。
- **自定义分配器不生效。** 设了 `spring.kafka.consumer.partition-assignment-strategy` 会被忽略并打警告。想换分配器，用 `group.remote.assignor` 指定 broker 侧的，或者继续留在 `group.protocol=classic`。
- **`onPartitionsAssigned` 会被多次调用。** 增量重平衡可能用更小的分区集多次调用它。假设“一次重平衡只回调一次”的初始化代码（比如重置整个缓存）会在这里坏掉。
- **在不支持的 broker 上打开会立即失败。** 会抛出 `UnsupportedVersionException`，并提示把 `group.protocol` 设回 `classic`。先升 broker，后升应用。

与重试设计有一个交叉点。**在 KIP-848 下，占着分区太久的成员同样会被隔离。** 重平衡中没能交出自己分区的成员，在 `rebalance.timeout.ms`（等于 `max.poll.interval.ms`）之后会以 `failed to transition from epoch N` 被移除。也就是说第3章的退避预算问题不会因为换协议而消失，只是重平衡不再频繁，症状出现得更晚。

```mermaid
flowchart TB
  Q["升级到 Kafka 4.x 集群"] --> B["broker 默认<br/>group.coordinator.rebalance.protocols = classic, consumer"]
  B --> C{"应用是否指定了<br/>group.protocol"}
  C -->|"否（默认 classic）"| K["JoinGroup / SyncGroup<br/>照旧运行"]
  C -->|"consumer"| N["broker 主导的增量分配<br/>session、heartbeat、assignor 来自 broker"]
  N --> L{"是否按时交出分区"}
  L -->|"否"| F["rebalance.timeout.ms 后被隔离<br/>failed to transition from epoch"]
  L -->|"是"| OK["其他分区不受影响"]
  K --> OLD["停止式重平衡<br/>整个组暂停"]
```

## 9. 运维：DLT 不是垃圾桶，是待办队列

建了 DLT 却不管，半年后就是一个没人打开的主题。从第一天就要把**读取并放回**的路径一起做出来。

### 9.1 DLT 消息头告诉你的东西

Spring 加到 DLT 记录上的消息头：

| 消息头 | 内容 |
|---|---|
| `kafka_dlt-original-topic` | 原主题 |
| `kafka_dlt-original-partition` / `-offset` | 原位置 |
| `kafka_dlt-original-timestamp` / `-timestamp-type` | 原时间 |
| `kafka_dlt-original-consumer-group` | 失败的消费者组 |
| `kafka_dlt-exception-fqcn` / `-cause-fqcn` | 异常类（通常是 `ListenerExecutionFailedException` 及其原因） |
| `kafka_dlt-exception-message` | 异常消息 |
| `kafka_dlt-exception-stacktrace` | 完整堆栈 |

这里**没有尝试次数**。很容易期待有，但没有。阻塞式次数在 `kafka_deliveryAttempt`（容器开启 `deliveryAttemptHeader` 时），非阻塞式次数在 `retry_topic-attempts`。想把它留在 DLT 记录上，得自己用消息头函数加上。

堆栈头有几 KB。同一条记录反复失败，这个头会一直变大。`stripPreviousExceptionHeaders`（默认 true）清掉旧的异常头，`appendOriginalHeaders` 累积原始信息。这就是为什么要同时看主题的 `max.message.bytes` 和生产者的 `max.request.size`。

### 9.2 回放时的规则

```mermaid
flowchart TB
  A["DLT记录"] --> B["分类原因<br/>cause-fqcn 与消息"]
  B --> C{"能不能修"}
  C -->|"代码缺陷"| D["部署修复后重新投入"]
  C -->|"数据错误"| E["业务方修正源数据"]
  C -->|"外部系统故障"| F["确认外部恢复后重新投入"]
  D --> G["回放工具<br/>发回原主题"]
  E --> G
  F --> G
  G --> H["用幂等键吸收重复"]
  H --> I["记录结果并提交DLT偏移量"]
```

回放要守的几条：

- **放回原主题。** 不要直接在 DLT 上处理。经过原主题才能复用正常路径、顺序和监控。
- **保留键。** 键相同才会落到同一个分区；DLT 里丢了键，也就丢了顺序。
- **以幂等为前提。** 失败的记录其实可能**部分成功**（数据库提交了，只有响应失败）。把回放当成至少执行一次，用业务键或[幂等键](/zh/posts/idempotency-key-design/)吸收重复。
- **切断循环。** DLT 记录再失败又进 DLT，就是循环。DLT 消费者的失败要送到别处（对象存储、另一个主题），并把重新投入次数写进消息头设个上限。
- **回放也要留痕。** 不记录谁在什么时候放回了哪条记录，两个月后没人能解释同一条记录为什么被处理了两次。

### 9.3 应该做成指标的东西

重试要看**数字，不是日志**。

- **尝试次数分布。** 大多数应该第一次就成功。堆在9次那说明不是临时故障，而是结构性问题。
- **DLT 流入量与原因占比。** 按 `cause-fqcn` 分组，大多数会集中在某一两个类上。那就是下一个要修的 bug。
- **重试耗时与积压的相关性。** 退避变长时积压也跳，说明阻塞式重试在停住分区。
- **重平衡频次。** 周期性地出现 `Membership in group ... has been lost`，就该重算 3.1 节的预算。

## 10. 收尾：按顺序决定

1. **先包住反序列化器。** 没有 `ErrorHandlingDeserializer`，任何重试配置在 poison pill 面前都不起作用。DLT 模板加上 `DelegatingByTypeSerializer`。
2. **判断顺序是不是契约。** 是就阻塞式，不是就非阻塞式。其余设计由这一个决定分岔。
3. **阻塞式就把退避总和放进 `max.poll.interval.ms` 之内**，变长时加 `ContainerPausingBackOffHandler`。不设上限的指数退避本身就是重平衡制造机。
4. **非阻塞式就别信默认值。** `attempts = 3` 大多不够，4.1 起主题名也变了。写明 `groupId` 和模板名。
5. **把读 DLT 的代码放在同一个迭代里。** 消息头保全、放回原主题、幂等、回放留痕。DLT 不是失败的仓库，而是**还没处理完的工作清单**。
6. **集群版本和客户端设置分开看。** 跑在 Kafka 4.x 上不等于开了 KIP-848。换了协议，`max.poll.interval.ms` 的预算照样适用。

重试设计里最难的不是定次数和间隔，而是**用代码区分“这个失败重试一次会不会好”**。没有这层区分，重试只会推迟故障、增加日志。有了它，重试次数不过是一个可以调的数值。
