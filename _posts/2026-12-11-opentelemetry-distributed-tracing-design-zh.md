---
layout: post
title: "OpenTelemetry分布式追踪实战：SpringBoot4、异步与Kafka传播、尾部采样"
summary: "偏偏在出故障的那天才找不到trace。Spring Boot默认采样10%，@Async一跨线程traceId就消失，跨过Kafka主题消费者会重新开一条trace。W3C traceparent在哪里断掉，Spring Boot 4.0的OTel启动器哪些自动哪些不自动，以及不在头部采样而在Collector切尾部的设计，用代码和配置整理。"
image: /img/og/opentelemetry-distributed-tracing-design-zh.png
image_alt: "OpenTelemetry分布式追踪实战：SpringBoot4、异步与Kafka传播、尾部采样"
category: 开发
lang: zh
ref: opentelemetry-distributed-tracing-design
permalink: /zh/posts/opentelemetry-distributed-tracing-design/
---

<dl class="facts">
  <div><dt>默认采样</dt><dd>10<small>%</small></dd></div>
  <div><dt>traceparent</dt><dd>55<small>字符</small></dd></div>
  <div><dt>Kafka传播</dt><dd>默认关闭</dd></div>
  <div><dt>尾部判定等待</dt><dd>30<small>秒</small></dd></div>
</dl>

## “偏偏在需要trace的日子没有trace”

故障处理中打开追踪后端。最近30分钟，报警的那个服务。结果只有两种：什么都没有，或者有，但**只剩下成功的请求**。

第一种是采样。Spring Boot的 `management.tracing.sampling.probability` 默认值是 `0.1`，十次请求只保存一次。第二种是算术。错误率1%的系统做10%采样，1,000次请求里保存的100次中平均只有1次错误。而且那一次未必就是你在追的那个订单。**比例采样丢掉错误的概率，和丢掉成功的概率完全一样。**

再叠上两个问题。交给 `@Async` 的那一刻，日志里的traceId就没了；跨过Kafka主题，消费者会重新开一条trace。三个问题都只要一行配置，而那一行之所以缺，是因为某个默认值关着(传播)，或者某个默认值开着(10%采样)。

本文从W3C Trace Context到底携带什么讲起，说明Spring Boot 4.0新OTel启动器哪些自动配置、哪些不自动，怎样在跨线程和跨主题时抓住上下文，以及为什么不要在头部采样、而在Collector切尾部。凡是官方文档与实际行为不一致的地方，我都对着源码和issue确认后再写。

这是系列文章的延续。这里的排查顺序接续[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)开始的故障追踪，不丢span的关闭顺序在[Graceful Shutdown实战设计](/zh/posts/graceful-shutdown-design/)，把发送时点从请求中拆出去的结构在[Transactional Outbox模式](/zh/posts/transactional-outbox-pattern/)，重试与DLT上trace如何断裂在[Kafka消费者重试与DLQ实战设计](/zh/posts/kafka-consumer-retry-dlq-design/)。

## 1. trace不是请求，而是契约

分布式追踪能工作，不是因为服务之间互相信任，而是因为**所有人遵守写在同一个请求头里的规则**。这条规则就是W3C Trace Context，真正在网络上传递的字符串只有一行 `traceparent`。

```
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
tracestate:  rojo=1,congo=2
```

`traceparent` 是用连字符分隔的四个字段，version为 `00` 时**恰好55个字符**。定长这件事很重要：32位十六进制的trace-id一旦缩成16位，别的系统就会把这次请求当成另一条trace。

| 字段 | 长度 | 示例 | 含义 |
|---|---|---|---|
| version | 2 hex | `00` | 目前是 `00`。`ff` 是禁用值 |
| trace-id | 32 hex | `4bf92f35…e4736` | 16字节。全链路**不变**。禁止全零 |
| parent-id | 16 hex | `00f067aa0ba902b7` | 8字节。**调用方的span id** |
| trace-flags | 2 hex | `01` | bit0 = sampled。其余6位保留 |

最容易被误读的是 `parent-id`。名字叫parent，实际含义是“调用我的那个span的id”。所以A → B → C时trace-id不变，B发给C的 `parent-id` 是**B自己的span id**。整棵树就折叠在请求头里。

`trace-flags` 的bit0是采样决定：`01` 保存，`00` 丢弃。其余位保留不能动，所以判断要用 **`flags & 0x01`**，而不是比较字符串 `00`/`01`。

`tracestate` 是各家厂商的不透明键值对。像 `rojo=1,congo=2` 这样用逗号连接，最多32个成员，键是小写。这个字段是**中间节点唯一允许改写的部分**，所以“想让下一跳知道的判断”——比如采样决定、概率阈值——都放在这里。OpenTelemetry正把一致性概率采样的信息放进 `tracestate`，Collector的尾部采样也支持读取并改写它。

```mermaid
sequenceDiagram
    participant C as 客户端
    participant G as gateway
    participant O as order-service
    participant S as inventory-service
    C->>G: traceparent 00-4bf9…-00f067aa0ba902b7-01
    Note over G: 保留 trace_id 4bf9…，签发自己的 span_id
    G->>O: traceparent 00-4bf9…-7d3e9a1c4b2f8065-01
    O->>O: 业务span、DB span
    O->>S: traceparent 00-4bf9…-9b1d2f3a4c5e6d70-01
    Note over O,S: trace_id 不变，只有 parent_id 变
    S-->>O: 响应
    Note over C,S: 一次请求一条 trace_id，树靠 parent_id 还原
```

### 1.1 与B3的差异以及迁移

B3是Zipkin的格式，用过Spring Cloud Sleuth的服务基本上都是B3。三个差异是决定性的。

| | W3C | B3 single | B3 multi |
|---|---|---|---|
| 请求头 | `traceparent` + `tracestate` | 一个 `b3` | 五个 `X-B3-*` |
| trace-id宽度 | 32 hex 固定 | 16 或 32 hex | 同左 |
| 采样 | trace-flags bit0 | `b3` 第3段 | `X-B3-Sampled` |
| 调试 | 无对应 | `d` | `X-B3-Flags: 1` |
| 标准 | W3C Recommendation | 事实标准 | 事实标准 |

Spring Boot本来就是混合的：默认 `consume=[w3c, b3, b3-multi]`、`produce=[w3c]`。也就是说**从B3进来的请求它已经能读**。问题在反方向：只认B3的老服务，收到只发W3C的调用，trace就在那里断了。迁移期两个都发。

```yaml
management:
  tracing:
    propagation:
      produce: w3c,b3      # 默认只有 w3c
      consume: w3c,b3,b3-multi
```

还有一个坑。B3的trace-id是64位，可能只有16位，而W3C固定32位。转换时前面会补零。同一条trace，日志里是 `791aa50f3059ad66`，后端里是 `0000000000000000791aa50f3059ad66`。迁移期间不要拿trace_id字符串当连接键，要同时保留业务键(订单号、请求id)。这个坑在Micrometer issue #417里有完整记录。

## 2. Spring Boot 4.0：启动器做了什么，没做什么

Spring Boot 4.0(2025-11-20 GA)引入了 `spring-boot-starter-opentelemetry`。这一个依赖带上 `micrometer-tracing-bridge-otel`(Observation到OTel API的适配)、OTel SDK、OTLP span exporter和 `micrometer-registry-otlp`。在start.spring.io选“OpenTelemetry”就是它。

先说结论：**trace不给endpoint就不发，metric不给endpoint也照发，日志给了endpoint还得挂appender才发。** 这种不对称是4.0最容易混淆的地方。

| 属性 | 默认值 | 说明 |
|---|---|---|
| `management.opentelemetry.tracing.export.otlp.endpoint` | 无 | **完整URL**，包含 `/v1/traces`。没有就不发trace |
| `…tracing.export.otlp.transport` | `http` | http/protobuf。可选 `grpc`。SDK不支持HTTP/JSON |
| `…tracing.export.otlp.compression` | `none` | 建议 `gzip` |
| `…tracing.export.otlp.connect-timeout` / `timeout` | 10s / 10s | |
| `…tracing.export.schedule-delay` | 5s | 批量间隔 |
| `…tracing.export.max-batch-size` / `max-queue-size` | 512 / 2048 | **队列满了就丢span** |
| `…tracing.export.timeout` | 30s | 单次导出上限 |
| `…tracing.export.include-unsampled` | false | 是否导出未采样的span |
| `management.tracing.sampling.probability` | `0.1` | 头部采样比例 |
| `management.opentelemetry.tracing.sampler` | `parent-based-trace-id-ratio` | **4.1起**。4.0没有 |
| `management.otlp.metrics.export.url` | null → `localhost:4318/v1/metrics` | 指标走单独属性 |

### 2.1 坑1：指标不配置也会发出去

启动器带上 `micrometer-registry-otlp`，`OtlpMeterRegistry` 会被自动配置。`management.otlp.metrics.export.url` 默认是null，为null时使用Micrometer的 `OtlpConfig.url` 默认值 `http://localhost:4318/v1/metrics`。结果是**什么都不配置，也会每5秒往localhost:4318发一次POST**。

这不是4.0新增的行为，而是Micrometer的老默认值。3.x需要自己加 `micrometer-registry-otlp`，所以看不出来；4.0由启动器带进来，就暴露了。把只被Prometheus抓取的应用程序升到4.0，日志里就开始安静地堆积 `Failed to publish metrics to OTLP receiver`。请求处理一切正常，所以没人发现。

```yaml
management:
  otlp:
    metrics:
      export:
        enabled: false     # 不需要 OTLP 指标就明确关闭
```

### 2.2 坑2：日志有基础设施但没有appender

4.0自动配置了OTLP日志exporter，也加了 `management.opentelemetry.logging.export.otlp.endpoint`。但它**不会往Logback/Log4j2里装appender**，官方博客写得很明确。管道都在，就是没人往里灌日志：设了endpoint，然后疑惑为什么日志不来。

需要三样东西：appender依赖、`logback-spring.xml`、以及把 `OpenTelemetry` 实例交给appender的Bean。

```xml
<!-- src/main/resources/logback-spring.xml -->
<configuration>
    <include resource="org/springframework/boot/logging/logback/base.xml"/>

    <appender name="OTEL"
              class="io.opentelemetry.instrumentation.logback.appender.v1_0.OpenTelemetryAppender"/>

    <root level="INFO">
        <appender-ref ref="CONSOLE"/>
        <appender-ref ref="OTEL"/>
    </root>
</configuration>
```

```java
@Component
class InstallOpenTelemetryAppender implements InitializingBean {

    private final OpenTelemetry openTelemetry;

    InstallOpenTelemetryAppender(OpenTelemetry openTelemetry) {
        this.openTelemetry = openTelemetry;
    }

    @Override
    public void afterPropertiesSet() {
        OpenTelemetryAppender.install(this.openTelemetry);
    }
}
```

依赖是 `io.opentelemetry.instrumentation:opentelemetry-logback-appender-1.0`。截至2026年12月还没有稳定版，所以带 `-alpha`。虽然是alpha，但这是输出OTLP日志唯一的官方途径。

### 2.3 坑3：service.name变成 `unknown_service:java`

OTel资源里没有服务名时，SDK会填 `unknown_service:java`。于是后端里所有服务同名，看板和告警一起失效。不要假设 `spring.application.name` 会自动变成 `service.name`，明确写出来。

```yaml
management:
  opentelemetry:
    resource-attributes:
      service.name: order-service
      deployment.environment.name: prod
      service.version: ${build.version:local}
```

`OTEL_RESOURCE_ATTRIBUTES` 和 `OTEL_SERVICE_NAME` 也会合并，配置属性优先。如果流水线已经注入 `service.version`，就用那个值。

### 2.4 属性名每个版本都在移动

这个领域每个版本都改名，照着3.x的文章做，会安静地什么都不发。

| 版本 | 变化 |
|---|---|
| 3.x | 没有启动器。`management.otlp.tracing.endpoint` 填完整URL |
| 4.0 (2025-11-20) | 启动器出现。移到 `management.opentelemetry.tracing.export.otlp.endpoint` |
| 4.1 (2026-06) | `management.opentelemetry.tracing.sampler`、`spring.task.execution.propagate-context`、`OTEL_*` 环境变量映射 |
| 4.2 (2026-11) | 公共 `management.opentelemetry.otlp.endpoint`(自动补路径)、`management.observations.conventions=open-telemetry`、可配置MDC键 |

4.0的配置变更表把 `management.otlp.tracing.*` 列为被 `management.opentelemetry.tracing.export.otlp.*` **替代**。升级时如果留着旧键，请确认它是否还能绑定。不能绑定时，exporter不会报错，而是继续往默认的 `localhost:4318` 发。问题不是追踪停了，而是**数据去了别处**，发现得更晚。

## 3. 上下文只在四个地方断

“追踪不工作”几乎都是这四个之一，而且断的原因各不相同，所以把症状和位置对应起来，排查会快很多。

1. **HTTP出站** — 客户端没把上下文放进请求头
2. **线程边界** — `@Async`、executor、虚拟线程丢了ThreadLocal
3. **主题边界** — Kafka observation关闭，消费者另起一条trace
4. **进程关闭** — JVM在最后一批flush之前退出

```mermaid
flowchart TB
  A["请求进入"] --> B{"有 traceparent 头吗"}
  B -->|"没有"| B1["生成新的trace根"]
  B -->|"有"| C{"trace-flags 的 bit0 是1吗"}
  C -->|"否 00"| C1["这里也丢弃<br/>parent-based 采样器"]
  C -->|"是 01"| D["以相同 trace_id 继续"]
  B1 --> D
  D --> E{"要跨线程吗"}
  E -->|"跨"| F{"有 propagate-context 或 TaskDecorator 吗"}
  F -->|"没有"| F1["新的根span<br/>MDC里没有traceId"]
  F -->|"有"| G["提交时快照被恢复"]
  E -->|"不跨"| G
  G --> H{"要跨 Kafka 吗"}
  H -->|"跨"| I{"observationEnabled 吗"}
  I -->|"false 默认"| I1["消费者另起一条trace"]
  I -->|"true"| J["通过记录头延续"]
  H -->|"不跨"| J
  J --> K["下一跳，同一个 trace_id"]
  I1 --> L["只能用业务键关联"]
```

### 3.1 HTTP出站 — 不要 `new` 客户端

Spring Boot会往 `RestTemplateBuilder`、`RestClient.Builder`、`WebClient.Builder` 里注入观测基础设施。所以规则只有一条：**注入builder，绝不自己 `new`。**

```java
// 上下文不会带上
var client = new RestClient("https://payment.example.com");

// 上下文会带上
@Service
class PaymentClient {
    private final RestClient client;

    PaymentClient(RestClient.Builder builder) {
        this.client = builder.baseUrl("https://payment.example.com").build();
    }
}
```

`new` 出来的客户端没有ObservationRegistry，`traceparent` 不会出去，被调方就另起一条trace。症状很微妙：**你这边的trace里支付调用span一切正常，支付服务的trace却单独存在。** 两个trace_id，接不起来。

用 `WebClient.builder()` 自己拼也一样。注入builder，Boot才会加registry和传播配置。没有builder的第三方SDK，要用Micrometer的 `Observation` 包一层，自己挂传播。

### 3.2 把trace_id放进响应

分布式追踪的实用价值更多体现在**客服处理**上，而不是看板。用户说“支付报错了”，响应头里有trace_id，30秒就能把这次请求的所有日志捞出来。

```java
@Component
class TraceIdFilter extends OncePerRequestFilter {

    private final Tracer tracer;

    TraceIdFilter(Tracer tracer) {
        this.tracer = tracer;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                                    FilterChain chain) throws ServletException, IOException {
        var context = this.tracer.currentTraceContext().context();
        response.setHeader("X-Trace-Id", context != null ? context.traceId() : "-");
        chain.doFilter(request, response);
    }
}
```

前端把这个头记到错误页或控制台里，工单就会带着trace_id过来。对外暴露这件事要想一次：trace_id会不会泄露内部结构。它本身是随机值，风险不高，但策略最好写下来。

## 4. 线程边界 — `@Async`和虚拟线程

ThreadLocal是挂在某个线程上的存储。把任务交给别的线程，新线程从空的ThreadLocal开始。tracing把上下文放在ThreadLocal里，所以在 `@Async` 中traceId消失，新span失去父级。日志模式里如果有 `%X{traceId}`，那一项就是空的。

### 4.1 Boot 4.1的一行

Spring Boot 4.1加了 `spring.task.execution.propagate-context`，默认 `false`。开启后Boot会给自动配置的executor挂上 `ContextPropagatingTaskDecorator`。

```yaml
spring:
  task:
    execution:
      propagate-context: true
```

`ContextPropagatingTaskDecorator` 从Spring Framework 6.1就有了，用Micrometer Context Propagation的 `ContextSnapshot` **在任务提交时捕获ThreadLocal状态**，再到执行线程上恢复。traceId、spanId、MDC一起过去。

开了却不起作用的情况有三种。第一，classpath上没有 `io.micrometer:context-propagation`，属性照样绑定，但装饰器不会注册(用启动器就有了)。第二，自己注册的ThreadLocal不会自动纳入，需要在 `ContextRegistry` 里注册 `ThreadLocalAccessor`。第三，自己声明executor Bean把自动配置关掉了，这个属性什么都不做。

### 4.2 自己的executor要注册装饰器

用自建的 `ThreadPoolTaskExecutor`，或者 `@Async("customExecutor")` 指定名称时，注册一个 `TaskDecorator` Bean，Boot会把它收进executor。从4.1.1起，自建装饰器和传播装饰器会被合成一个 `CompositeTaskDecorator`，两者都保留。

```java
@Configuration(proxyBeanMethods = false)
class AsyncConfig {

    @Bean
    TaskDecorator contextPropagatingTaskDecorator() {
        return new ContextPropagatingTaskDecorator();
    }

    @Bean("reportExecutor")
    ThreadPoolTaskExecutor reportExecutor(TaskDecorator decorator) {
        var executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(4);
        executor.setMaxPoolSize(8);
        executor.setQueueCapacity(200);
        executor.setTaskDecorator(decorator);
        executor.setThreadNamePrefix("report-");
        return executor;
    }
}
```

### 4.3 虚拟线程也没解决这个问题

设置 `spring.threads.virtual.enabled=true`，Boot会把应用executor换成基于虚拟线程的 `SimpleAsyncTaskExecutor`。**虚拟线程不会替你传播上下文。** 新建的虚拟线程同样从空ThreadLocal开始，省下的只是让平台线程等待的成本。

好消息是装饰器在虚拟线程executor上也照样在builder阶段挂上(Boot 4.1的 `TaskExecutorConfigurations` 里，`SimpleAsyncTaskExecutorBuilder` 同时接收 `virtualThreads(true)` 和 `taskDecorator(...)`)。所以 `propagate-context: true` 在虚拟线程下也能工作。

有一点要记住：虚拟线程可以开几十万个，**每次任务提交取快照的成本**也随之放大。如果结构是海量极短任务，传播反而会成为瓶颈。快照是提交时刻的拷贝，长生命周期的任务会一直带着旧的traceId。这是设计而不是bug，所以长任务(调度器、批处理)不要用传播，在那里另起一条trace才是对的。

### 4.4 仍然会断的三种情况

- **自调用。** 同一个类里调用 `@Async` 方法不走代理，变成同步执行。trace没断，但也不是异步。
- **`CompletableFuture.supplyAsync(fn)`。** 不传executor就用 `ForkJoinPool.commonPool`，没有装饰器。始终把executor作为第二个参数传进去。
- **`new Thread(...)`、`Executors.newFixedThreadPool(...)`、`parallelStream()`。** 都不经过Boot的executor。

## 5. Kafka — 跨过主题就另起一条trace

这是最常见的原因，也是发现得最晚的。Spring Kafka的observation**默认关闭**，`KafkaTemplate` 和监听容器都是。

```yaml
spring:
  kafka:
    template:
      observation-enabled: true
    listener:
      observation-enabled: true
```

```java
@Bean
ConcurrentKafkaListenerContainerFactory<String, OrderEvent> orderListenerFactory(
        ConsumerFactory<String, OrderEvent> cf) {
    var factory = new ConcurrentKafkaListenerContainerFactory<String, OrderEvent>();
    factory.setConsumerFactory(cf);
    factory.getContainerProperties().setObservationEnabled(true);
    return factory;
}
```

打开之后是这样工作的：`KafkaTemplate` 发送时开启observation，Micrometer Tracing **把 `traceparent` 注入记录头**，消费者从头部取出上下文中，生成同一trace_id的子span。发送侧是send observation，接收侧是listener observation，这两段接上，“HTTP请求 → 主题 → 消费者 → DB”才是一条线。

有三点要知道。

- **发送span到ack为止。** Spring Kafka在生产者回调里关闭observation，所以 `linger.ms`、`acks=all`、broker响应时间全都算进span长度。发送span突然多出100ms，先看批量设置，而不是应用代码。
- **批量监听器一批一个span。** 需要按记录出span就打开 `recordObservationsInBatch`，但即便如此，那个观测也不会传播进监听方法。
- **父级没被采样，消费者也不会采样。** 这是parent-based采样器的正常行为。消费者设 `probability=1.0` 也救不回父级发出的 `00`。

### 5.1 重试和DLT上trace断掉是正常的

这里需要设计判断。记录被送到重试主题或DLT时，那次发送是**失败时刻的另一个动作**，不是失败处理的延续。它不可能成为已经结束的消费者span的子span。框架会复制头部(`kafka_dlt-original-topic`、`-offset` 等)，但那说明的是“从哪来”，不是“是哪条trace”。

实践中有两种做法。

- **用链接代替父子。** 把原始 `traceparent` 存到自己定义的头里(`x-origin-traceparent`)，处理DLT时作为span link挂上。trace不再连续，但可以在后端追“这次失败来自那条trace”。
- **用业务键去找。** trace_id是追踪的便利，订单号才是契约。DLT记录里只要有订单号，trace断了也能重放。依赖trace的恢复工具，会在trace丢失的瞬间一起失效。

### 5.2 用Outbox时发送时点离开了请求

用了Transactional Outbox，发送方是另一个进程，它不知道原请求的trace。把这里当成“trace断了”去修，方向就错了。正确做法是**把trace上下文存到outbox行上**，发送时取出来当父级或链接。

```sql
ALTER TABLE outbox ADD COLUMN trace_parent text;   -- 发送时使用的上下文
```

这样“订单API → outbox → 发送 → 支付消费者”是一条trace，发送延迟了也知道原请求发生在什么时候。不要为了省一列而放弃追踪。

## 6. 不要在头部切，要切尾部

现在说采样，正面处理开头那个10%的问题。

**头部采样**在trace的第一个span决定。SDK按 `probability` 决定，判定随 `trace-flags` 扩散到全链路。好处是成本可预测、实现简单。坏处是**做决定时什么都不知道**：不知道这次请求会不会花3秒、会不会返回500、会不会抛异常，就得决定丢还是留。所以错误和成功被丢弃的比例完全一样。

**尾部采样**在trace结束后决定。Collector按trace_id把span缓存起来，`decision_wait` 过后评估策略：有错误100%，超过2秒100%，其余5%。这样**一个错误都不丢，同时把平时成本压到5%。**

| | 头部采样(SDK) | 尾部采样(Collector) |
|---|---|---|
| 决定时点 | 根span开始时 | trace结束后 |
| 判断依据 | 一个概率 | 错误、延迟、属性、策略组合 |
| 错误保留 | 只有采样比例那部分 | 可按策略保留100% |
| 成本 | 在应用内立刻省 | 应用到Collector之间照旧传输 |
| 内存 | 无 | 需要按trace缓冲 |
| 路由约束 | 无 | 同一trace必须到同一实例 |
| 实施成本 | 一行属性 | Collector拓扑设计 |

现实答案是**两者一起用**：应用SDK给足(1.0或0.3)，真正的裁切放在Collector。应用切到10%，Collector救不回被丢掉的90%；应用和Collector都100%，存储成本会爆。切的位置应该只有一处，而且是**信息最多的那处**，也就是Collector。

### 6.1 选择采样器(4.1起)

4.0没有采样器属性，内部固定为 `parentBased(traceIdRatioBased)`。4.1加了 `management.opentelemetry.tracing.sampler`。

| 值 | 行为 |
|---|---|
| `always-on` | 全部保留 |
| `always-off` | 全部丢弃(应急开关) |
| `trace-id-ratio` | 按 `probability` 保留，忽略父级 |
| `parent-based-always-on` | 跟随父级，没有父级则保留 |
| `parent-based-always-off` | 跟随父级，没有父级则丢弃 |
| `parent-based-trace-id-ratio`(默认) | 跟随父级，没有父级时用 `probability` |

生产上保持 `parent-based-trace-id-ratio` 的理由是一致性。网关决定1%，下游却按100%保存，**trace就会碎成几段**；反过来则什么都不剩。所以在Collector做尾部采样时，把应用的 `probability` 提到1.0，让所有父级判定都是 `01`，下游才一致地收集。

### 6.2 Collector拓扑 — 分成两级

尾部采样唯一的硬性条件是：**同一条trace的所有span必须到达同一个Collector实例。** 一旦散到多个实例，每个实例只看到trace的一部分来做决定。结果是“明明有错误却被裁掉的trace”，或者“缺少尾部span的trace”。奇怪的数据安静地积累，查原因非常难。

解法是在前面按trace_id路由。OTel Collector Contrib的 `loadbalancingexporter` 默认用 `traceID` 作为路由键(哈希环、基于DNS)。所以一级接收并按trace_id转发，二级真正采样。

```mermaid
flowchart TB
  A1["order-service"] --> R["一级 Collector<br/>otlp receiver"]
  A2["payment-service"] --> R
  R --> LB["loadbalancingexporter<br/>routing_key: traceID"]
  LB --> S1["二级 Collector A<br/>tail_sampling"]
  LB --> S2["二级 Collector B<br/>tail_sampling"]
  S1 --> BK["trace backend"]
  S2 --> BK
  S1 --> DR["被丢弃的trace"]
```

```yaml
# 一级：只接收并按 trace_id 转发
receivers:
  otlp:
    protocols:
      http:
      grpc:

exporters:
  loadbalancing:
    routing_key: traceID
    protocol:
      otlp:
        tls:
          insecure: true
    resolver:
      dns:
        hostname: tail-collector-headless.observability.svc.cluster.local
        port: 4317

service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [loadbalancing]
```

```yaml
# 二级：按 trace 评估策略
processors:
  tail_sampling:
    decision_wait: 10s
    num_traces: 100000
    expected_new_traces_per_sec: 2000
    policies:
      - name: errors
        type: status_code
        status_code:
          status_codes: [ERROR]
      - name: slow
        type: latency
        latency:
          threshold_ms: 2000
      - name: baseline
        type: probabilistic
        probabilistic:
          sampling_percentage: 5

exporters:
  otlphttp:
    endpoint: http://tempo.observability.svc.cluster.local:4318

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [tail_sampling]
      exporters: [otlphttp]
```

策略之间是OR：任意一个说保留就保留。所以上面的配置等于“错误100%、超过2秒100%、其余5%”。`probabilistic` 对trace_id做哈希，因此同一条trace在任何实例上得到同样的答案。

### 6.3 尾部采样的代价

不是免费的，要提前算三笔账。

- **内存。** `decision_wait` 期间要留住trace。`num_traces`(默认50,000)是上限，满了默认丢弃最老的trace。每秒2,000条trace、平均20个span、每个span 1KB，等10秒大约400MB。Pod内存上限按这个值来设。
- **判定延迟和被截掉的尾部。** `decision_wait` 是10秒，而请求跑了12秒，最后的span会在判定之后到达而被丢弃。长请求多的系统要调大 `decision_wait`，或者看 `decision_wait_after_root_received`，在根span到达后更早决定。新版本还有 `sampling_strategy`(`trace-complete` / `span-ingest`)，用来平衡判定时点和内存。
- **对属性名的依赖。** 策略读span属性。4.2里设 `management.observations.conventions=open-telemetry`，`http.status_code` 这类名字会变成OTel稳定规范。如果策略用 `ottl_condition` 直接写了属性名，改规范的那一刻策略就安静地什么都匹配不到。状态码尽量用 `status_code` 这种看**span状态**的策略。

## 7. 排查顺序 — 按这个顺序基本能收尾

1. **有没有trace_id。** 看响应头和日志。没有就确认入口(过滤器/控制器)有没有开span，`probability` 是不是0。
2. **断在哪一跳。** 如果有两条trace，它们之间的那一跳就是原因。HTTP出站就是 `new` 的客户端，线程就是装饰器，主题就是observation。
3. **父级被采样了吗。** 看 `trace-flags`。下游100%却没存下来，说明父级是 `00`。
4. **到Collector了吗。** 临时挂一个debug exporter看。也要看应用日志有没有exporter失败。队列满了span会被安静丢掉(`max-queue-size` 2048)。
5. **存下来了吗。** 是被尾部策略筛掉了，还是在等待判定时丢了。“后端没有”和“没被采集”是两个问题。

## 8. 总结 — 需要决定的事

1. **定传播格式。** 新系统用W3C。B3还在，迁移期就 `produce: w3c,b3` 两边都发，并放弃用trace_id字符串做关联。
2. **客户端只从builder创建。** `new` 是切断传播最常见的那一行代码。
3. **应用给足，裁切在Collector。** 应用 `probability` 保持1.0(至少0.3以上)，错误和延迟在尾部100%保留。
4. **线程边界加一行。** 4.1用 `spring.task.execution.propagate-context: true`，自建executor就注册 `ContextPropagatingTaskDecorator` Bean。虚拟线程不会替你解决这个问题。
5. **Kafka打开observation。** 并且接受重试、DLT、outbox上trace会断——那是结构，不是缺陷。用链接和业务键接起来。
6. **Collector放在应用附近，按trace路由。** 尾部采样用内存和判定延迟换错误保留。不先算这笔账，上线后就会回来问“trace为什么被截掉”。

最后一点。分布式追踪的目的不是存很多trace，而是**把出故障的那一次请求从头跟到尾**。要留下这一次，就得按错误和延迟来留，也就必须把决定往后推。采样不是降低成本的一个旋钮，而是选择要丢什么。先把“不丢错误”定下来，其余数字会跟着走。
