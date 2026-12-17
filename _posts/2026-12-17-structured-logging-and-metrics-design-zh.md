---
layout: post
title: "结构化日志与指标实战设计：JSON日志、PII保护、AsyncAppender与高基数控制"
summary: "Spring Boot 4 的 ECS 结构化日志与字段调整、三层 PII 脱敏、AsyncAppender 丢弃默认值与 MDC 传播，以及 Prometheus 高基数治理、直方图与 Exemplar 的实战整理。"
image: /img/og/structured-logging-and-metrics-design-zh.png
image_alt: "结构化日志与指标实战设计：JSON日志、PII保护、AsyncAppender与高基数控制"
category: 开发
lang: zh
ref: structured-logging-and-metrics-design
permalink: /zh/posts/structured-logging-and-metrics-design/
---

<dl class="facts">
  <div><dt>输出格式</dt><dd>ECS</dd></div>
  <div><dt>队列大小</dt><dd>256</dd></div>
  <div><dt>丢弃阈值</dt><dd>20%</dd></div>
  <div><dt>flush 上限</dt><dd>1s</dd></div>
</dl>

## “用订单号查不到日志”

凌晨两点，支付 API 的 p99 超过四秒的告警来了。值班同学在故障群里发的第一句话是：

> 我用订单号 `A8F2-1043` 搜了一下，结果 0 条。是根本没打日志吗？

日志其实一直在打，只是长这样：

```text
2026-12-17 02:11:07.421  INFO 7712 --- [http-nio-8080-exec-4] c.e.order.PaymentService : payment approved orderId=A8F2-1043 amount=12900
```

人读起来没问题。但在日志平台里查 `orderId:A8F2-1043` 就是 0 条，因为 `orderId` 是消息字符串的一部分，不是字段。同一晚还暴露了两件事。

1. **卡号以明文留在了日志里。** 支付失败分支把网关响应体整个打了出来，里面含 16 位 PAN。直到故障会议共享屏幕时才有人看到。
2. **几天后，指标把 Prometheus 拖垮了。** 有人想看“每个订单的延迟”，把 `orderId` 加进了 Timer 的标签。一天之内时间序列超过两百万，抓取开始超时。先倒下的是指标，不是日志。

三起事故的原因归为一条：**我们只把日志和指标当作“写出去的东西”来设计，没当作“以后要检索和聚合的东西”来设计。** 本文按四个位置——格式（结构化）、内容（脱敏）、路径（异步）、聚合（基数）——以 Spring Boot 4、Micrometer 和 Logback 为准梳理。

与链路追踪的衔接见[OpenTelemetry 分布式追踪实战设计](/zh/posts/opentelemetry-distributed-tracing-design/)，异步边界的上下文传播见[Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/)，停机时丢日志见[Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)，告警依据的 Probe 见[Kubernetes Probe 与资源限制](/zh/posts/k8s-probes-and-resources-design/)，错误响应里的 trace ID 见[RFC 9457 Problem Details](/zh/posts/spring-boot-error-handling-problem-details/)。

## 1. 结构化日志——三个属性就搞定的部分

### 1.1 Boot 4 原生支持

Spring Boot 4 把结构化日志做成了框架能力。不用额外引入编码器库，只配属性就能输出 JSON。

```properties
spring.application.name=order-service
logging.structured.format.console=ecs
logging.structured.format.file=ecs
```

内置三种格式。

| 格式 | id | 特点 |
|---|---|---|
| Elastic Common Schema | `ecs` | 字段名与嵌套结构遵循 ECS 8.11，适合写入 Elastic 和 OpenSearch |
| Logstash | `logstash` | `@timestamp`、`@version`、`logger_name`、`level_value` 等扁平键，兼容老管道 |
| Graylog GELF | `gelf` | `short_message`、`_process_pid` 等下划线前缀键，用于 Graylog |

开启 `ecs` 后，一行日志变成这样。

```json
{"@timestamp":"2026-12-17T02:11:07.421138Z","log":{"level":"INFO","logger":"com.example.order.PaymentService"},"process":{"pid":7712,"thread":{"name":"http-nio-8080-exec-4"}},"service":{"name":"order-service"},"message":"payment approved","orderId":"A8F2-1043","ecs":{"version":"8.11"}}
```

另外，如果已经在用 `logstash-logback-encoder`，要看清版本。**9.0 线要求 Jackson 3（`tools.jackson.core`）**，8.x 及以下面向 Jackson 2。Spring Boot 4 使用 Jackson 3，8.x 留在依赖里会在编码器初始化时发生类冲突。内置格式够用时，把依赖整个去掉更省事。

### 1.2 什么会成为字段，什么不会

在 ECS 输出里只有两种输入会变成 JSON 字段。

- **MDC**——`MDC.put("orderId", id)`，所有键值对都成为顶层字段。
- **SLF4J Fluent API**——`log.atInfo().addKeyValue("orderId", id).log("payment approved")`。

```java
try (var ignored = MDC.putCloseable("orderId", orderId)) {
    log.atInfo()
       .addKeyValue("amount", amount)
       .addKeyValue("pg", "toss")
       .log("payment approved");
}
```

反过来，**写在消息字符串里的 `orderId=...` 不会被结构化。** 格式化器只拿到一个字符串，所以 `log.info("payment approved orderId=" + id)` 会全部留在 `message` 里。第 1 章的第一起事故正是如此。格式改成 JSON 而调用点不改，检索照样查不到。**结构化日志的成本不在属性上，而在改调用点上。**

所以迁移通常分两步。先打开格式，让管道能接收 JSON；再列出“需要检索的值”（订单号、会员标识、请求 ID、租户、状态迁移），只把这些值挪到 MDC 或 Fluent API。想改完所有日志永远改不完，而定下检索清单后一般能收敛到三五十处。

### 1.3 MDC 的值全是 String——类型冲突

第二个坑是类型。MDC 是 `Map<String, String>`，值永远是字符串。ECS 里有必须是数字的字段，把这些名字当 MDC 键就会破坏规范。

- `url.port` 在 ECS 里是 `long`，经 MDC 会变成 `"url.port":"8080"`，与 Elastic 的映射冲突。
- `http.response.status_code`、`source.port` 等数字字段同样中招。

这是已知的未解决 issue（spring-boot #49270，`ECS structured logging logs some ECS fields with incorrect types`，截至 2026 年 12 月仍为 open）。工程上有三种应对。

1. **不要把 ECS 保留字段名当 MDC 键。** 用 `app.server.port` 这种自己的命名空间代替 `url.port`，最省也最安全。
2. **只用官方属性填 ECS 字段**，例如 `logging.structured.ecs.service.*`，需要手工造数字字段的场景就少了。
3. 确实必须用 ECS 原字段时，扩展 `StructuredLogFormatter`（Logback 下泛型为 `ILoggingEvent`）或 `JsonWriterStructuredLogFormatter`，按数字类型序列化。

### 1.4 字段调整——exclude / rename / add

当下游期望的名字不同，不必改 XML，用属性调整即可。

| 属性 | 作用 | 示例 |
|---|---|---|
| `logging.structured.json.include` / `exclude` | 保留或去掉指定路径 | `exclude=log.level` |
| `logging.structured.json.rename` | 重命名字段 | `rename.process.id=procid` |
| `logging.structured.json.add` | 添加固定字段 | `add.corpname=mycorp` |

```properties
logging.structured.json.exclude=log.level
logging.structured.json.rename.process.id=procid
logging.structured.json.add.corpname=mycorp
logging.structured.ecs.service.name=order-service
logging.structured.ecs.service.version=4.2.0
logging.structured.ecs.service.environment=production
logging.structured.ecs.service.node-name=order-7d9f
```

`ecs.service.name` 未指定时取 `spring.application.name`，`version` 取 `spring.application.version`。需要更复杂的变形时，实现 `StructuredLoggingJsonMembersCustomizer` 并用 `logging.structured.json.customizer` 注册。

### 1.5 栈信息是成本

抛异常时整段栈都会进入 JSON 字符串。一个 100 帧的异常每秒几十次，存储和解析成本就会超过正文。Boot 4 用属性来调节。

| 属性 | 取值 | 用途 |
|---|---|---|
| `logging.structured.json.stacktrace.root` | `first` / `last` | 根因放前还是放后（Java 默认 `last`） |
| `logging.structured.json.stacktrace.max-length` | 字符数 | 单字段最大长度 |
| `logging.structured.json.stacktrace.max-throwable-depth` | 帧数 | 含公共帧与被抑制帧的上限 |
| `logging.structured.json.stacktrace.include-common-frames` | `true` / `false` | 是否保留 `java.base` 这类公共帧 |
| `logging.structured.json.stacktrace.include-hashes` | `true` / `false` | 追加栈哈希字段 |

工程上最有价值的是 `include-hashes`。同一代码路径抛出的同一异常哈希相同，于是可以按哈希分组，统计“本次发布后新增的异常组”。比全文比对便宜得多，也能在面板上按组出数量。但只留哈希就追不到原文，所以**原文放在抽样路径（文件或短保留期存储），聚合走哈希**更稳妥。要替换打印器本身，实现 `StackTracePrinter` 并设到 `logging.structured.json.stacktrace.printer`；想回到日志系统默认输出就用 `logging-system`。

### 1.6 自定义 logback-spring.xml 时被静默忽略的东西

在 `logback-spring.xml` 里自己定义 appender 会**替换** Boot 的默认配置。这时 `<encoder>` 若还是老的 `PatternLayout`，`logging.structured.format.*` 就毫无作用，而且不报错。要保留结构化输出，就得换编码器并把系统属性传进去。

```xml
<appender name="CONSOLE" class="ch.qos.logback.core.ConsoleAppender">
  <encoder class="org.springframework.boot.logging.logback.StructuredLogEncoder">
    <format>${CONSOLE_LOG_STRUCTURED_FORMAT}</format>
    <charset>${CONSOLE_LOG_CHARSET}</charset>
  </encoder>
</appender>
```

`CONSOLE_LOG_STRUCTURED_FORMAT`、`FILE_LOG_STRUCTURED_FORMAT` 是 Boot 从 `logging.structured.format.console`、`file` 转过去的系统属性。自定义配置里不传这两个值，格式为空，可能打出空行而不是 JSON。接入 AsyncAppender 时，子 appender 也要用同一个编码器。

### 1.7 不重启改日志级别

“这个包只开五分钟 DEBUG”必须在不发版的情况下完成。Actuator 的 `loggers` 端点就是干这个的。

```bash
curl -X POST http://localhost:8080/actuator/loggers/com.example.order \
  -H 'Content-Type: application/json' \
  -d '{"configuredLevel":"DEBUG"}'
```

要一次升降多个 logger，用 `logging.group`。`web`、`sql` 是 Boot 预定义的组。

```properties
logging.group.payment=com.example.order.payment,com.example.pg.client
logging.level.payment=debug
```

两点注意。第一，这个端点**能改日志级别**，不要暴露到公网（内网加认证）。第二，DEBUG 会让该路径日志量涨几十倍，从而触发第 3 章的 AsyncAppender 丢弃。调高等级时要同时看队列和丢弃指标。

```mermaid
flowchart TD
  A["日志调用<br/>MDC 与 Fluent API"] --> B["StructuredLogFormatter<br/>ecs / logstash / gelf"]
  B --> C["stdout 一行 JSON"]
  C --> D["采集器<br/>Fluent Bit / Vector / OTel Collector"]
  D --> E["解析与脱敏复核"]
  E --> F["存储与检索"]
  A -.->|"消息字符串里的键=值"| G["只留在 message 字段<br/>不会成为检索字段"]
```

## 2. PII 与密钥——脱敏放在哪一层

### 2.1 只靠正则脱敏为什么会漏

在日志管道里用正则脱敏很常见，也不是错，但只有它会在三个地方漏。

1. **格式变体。** `1234-5678-9012-3456`、`1234 5678 9012 3456`、`1234567890123456` 都要抓，模式就得越写越多，遇到全角字符或 URL 编码总有一条漏掉。
2. **栈信息和异常消息。** 只脱敏消息、把 `throwable` 字符串留着，网关响应体一旦随异常消息上来，卡号就回来了。`%ex` 和结构化输出里的异常字段必须走同一条脱敏路径。
3. **开销与 ReDoS。** 每行都跑复杂正则，先倒下的是采集器的 CPU；回溯量大的模式甚至能被一条输入卡住整条管道。

### 2.2 根本原则——在值变成日志之前遮住

方向只有一个。**脱敏放在生成值的地方，而不是管道里。** Spring Boot 相关 issue 里的回答也是同一个方向：与其在日志后端用正则删，不如一开始就让 `toString()` 不吐出敏感值。

```java
public record CardNumber(String value) {

    @Override
    public String toString() {
        return "CardNumber(**** **** **** " + value.substring(value.length() - 4) + ")";
    }
}
```

这样即使有人不小心写了 `log.info("card={}", card)`，原文也出不去。用裸字符串到处传的结构里，只要一个调用点写错就漏。外部库的响应没法包成值对象时，就在打日志前加一层适配器转成脱敏表示，并把**绝不把原始对象当日志参数**写进评审规则。

### 2.3 第二层——格式化器一侧的脱敏

总有改不到的地方：框架日志、第三方客户端日志。这里再放一条防线。

| 对象 | 模式示例 | 处理 |
|---|---|---|
| JWT / Bearer 令牌 | `Bearer\s+[A-Za-z0-9._-]{20,}`、`eyJ[A-Za-z0-9._-]{10,}` | 只留前 8 位，其余遮住 |
| Authorization 与 API Key 头 | `(?i)authorization\s*[:=]\s*\S+` / `(?i)x-api-key\s*[:=]\s*\S+` | 整个值脱敏 |
| URL 里的凭据 | `://[^:/\s]+:[^@/\s]+@` | 只遮密码段 |
| 卡号（PAN） | 带分隔符的 13～19 位、通过 Luhn | 遮中间 |
| 身份证号（KR） | `\d{6}-?[1-4]\d{6}` | 遮后段 |
| 数据库连接串 | `(?i)password=[^;&\s]+` / `(?i)pwd=[^;&\s]+` | 遮值 |

落地位置有两个。其一是继承 Logback 的 `MessageConverter` 在 `convert()` 里脱敏（对模式布局和结构化编码器都生效）；其二是用 `StructuredLoggingJsonMembersCustomizer` 在 JSON 成员阶段删除。前者覆盖到消息字符串，后者覆盖到字段级。**两个都要上，并用测试证明栈信息也被脱敏。** 放一个故意抛出含卡号异常的测试，这条防线就不会悄悄失效。

### 2.4 容器里不要 tail 文件

在 Kubernetes 里把日志写文件、由边车 tail 的配置，会多一个要运维的对象。轮转、inode 替换、Pod 终止瞬间的丢失都得单独处理，应用把节点磁盘写满的事故也会发生。标准做法是 **stdout 一行 JSON**。节点上的采集器（Fluent Bit、Vector、OTel Collector）读取后送进管道，脱敏复核也在这条管道里做。

顺序很重要。**先在应用里脱敏再输出，然后在采集器里再验证一次。** 只信采集规则，规则改动那天原文就落进存储；只信应用，框架打的日志会漏。在管道末端放一个“PAN 模式、JWT 模式命中数是否为 0”的计数器，脱敏被突破的那一刻就能告警。

```mermaid
flowchart TD
  A["值生成<br/>值对象 toString 脱敏"] --> B["日志调用<br/>不传原始对象"]
  B --> C["格式化器与转换器<br/>正则二次脱敏"]
  C --> D["栈信息与异常字段<br/>同一条脱敏路径"]
  D --> E["采集管道<br/>模式复核"]
  E --> F["存储与查询"]
  E -.->|"命中不为 0"| G["告警"]
```

## 3. AsyncAppender——异步得到什么，又静静丢掉什么

### 3.1 为什么要开，代价是什么

日志 I/O 发生在请求线程上。磁盘慢或通往采集器的路径堵住时，写日志的那一刻请求就停了。`AsyncAppender` 把事件放进队列、由工作线程写出，把这段延迟从请求路径上摘掉。代价是它是一个**以丢失为前提**的 appender。

| 属性 | 默认值 | 含义 |
|---|---|---|
| `queueSize` | **256** | `BlockingQueue` 容量（事件数） |
| `discardingThreshold` | 队列的 **20%**（256 时是 51） | 剩余量低于此值就丢 `TRACE`、`DEBUG`、`INFO`，只留 `WARN`、`ERROR`。设为 `0` 则全量保留 |
| `neverBlock` | **false** | 队列满时应用线程阻塞；`true` 则直接丢消息不阻塞 |
| `includeCallerData` | **false** | 不抽取类、方法、行号（需要走栈） |
| `maxFlushTime` | **1000ms** | 停机时等待 flush 的上限，`0` 表示等到全量刷完 |

要准确理解 `neverBlock=false`。队列一满，应用线程就**停到有空位为止**。也就是说高负载时异步日志会退化成“伪同步”。这是刻意设计的行为：不丢日志，但接受延迟。

### 3.2 丢失最疼的地方

问题在于 `discardingThreshold` **只看级别**。如果支付状态迁移、权限变更、删除请求这类审计日志是 `INFO`，那么流量一集中的瞬间，最先消失的正好是它们。故障当下没有审计痕迹，是最糟的组合。

两条出路。

- **把审计日志拆到独立 appender。** 这些事件不进会丢弃的 AsyncAppender，而是送到同步 appender（独立文件或独立 topic）。这条路可能变慢，所以审计集合要尽量小。
- **给审计 logger 单独挂一个 `discardingThreshold=0` 的 appender。** 靠提高级别来规避会扭曲语义，拆 logger 更干净。

无论选哪种，都要**观测丢弃**。Logback 默认不暴露丢弃次数，所以要么包一层 `Appender` 把阈值进入和丢弃计成计数器，要么把队列剩余量做成 gauge。事后追查“日志为什么没了”，远不如丢弃计数器一动就知道。

### 3.3 队列大小按突发而不是吞吐定

256 很小。应用线程 200 条的服务，瞬间每秒几千条，队列毫秒级就满。队列应当按 `日志产生率 × 工作线程可能被堵住的时间` 估算。例如每秒 2,000 条、采集器延迟 200ms，至少需要 400 格；留一倍余量就是 800～1,000。

队列越大越吃堆。一个事件带着消息、MDC 和异常，一万格的队列可能占住几十 MB。堆压力走向 OOM 的路径整理在[JVM 内存与 GC 实战调优](/zh/posts/jvm-gc-memory-tuning-design/)。**队列大小和堆预算必须一起定。**

### 3.4 MDC 和 TraceId 不会自己跨线程

`AsyncAppender` 本身会复制 MDC（事件创建时带上快照）。问题在更前面一步：**应用把工作交给另一个线程的地方。**

- 交给 `@Async` 的任务在新线程执行，那个线程的 MDC 是空的。
- 虚拟线程按请求新建，基于 `ThreadLocal` 的 MDC 不会自动跟过去。
- Reactor 链在调度器线程之间跳，上下文会丢。

从 Spring Boot 4.1 起可以用 `spring.task.execution.propagate-context=true` 打开 `@Async` 执行器边界的上下文传播；更早的版本或需要更细控制时，把 Micrometer Context Propagation 的 `ContextPropagatingTaskDecorator` 挂到执行器上。

```java
@Bean
TaskDecorator loggingContextDecorator() {
    return new ContextPropagatingTaskDecorator();
}
```

少了这一步，异步任务的日志里没有 `traceId`、`tenantId`，“这条日志来自哪个请求”就永远无从得知。追踪侧的传播规则见[OpenTelemetry 分布式追踪实战设计](/zh/posts/opentelemetry-distributed-tracing-design/)，虚拟线程的坑见[Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/)。

### 3.5 停机时最后几条日志消失的地方

`maxFlushTime` 是停机时的 flush 等待上限。超过 1,000ms 还没处理完的事件会被丢掉。而停机期间产生的，恰恰是**最关键的日志**——停机原因、处理中的请求、连接清理失败。这些丢了，下一次故障分析要从头再来。

顺序必须放进停机预算：SIGTERM → 停止接流量 → 等在途请求完成 → 停日志上下文（flush）→ 进程退出。Kubernetes 在 `terminationGracePeriodSeconds` 用完后发 SIGKILL，所以 flush 时间必须落在预算内。顺序与预算计算见[Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)。

```mermaid
flowchart TD
  A["应用线程"] --> B{"队列剩余超过 20%?"}
  B -->|"是"| C["入队"]
  B -->|"否"| D{"级别是 WARN 或 ERROR?"}
  D -->|"是"| C
  D -->|"否"| E["丢弃 TRACE、DEBUG、INFO"]
  C --> F["工作线程取出写入"]
  F --> G["控制台与文件 appender"]
  C --> H{"队列已满?"}
  H -->|"neverBlock=false"| I["应用线程阻塞"]
  H -->|"neverBlock=true"| E
```

## 4. 指标——一个标签变成几百万条时间序列的地方

### 4.1 标签就是时间序列，不是维度

指标名加一组标签就是一条时间序列。给 `http.server.requests` 打上 `uri=/orders/A8F2-1043`，每个订单就多一条序列。一天十万订单就是十万条，加上查询接口就到几百万。于是三样东西依次崩掉。

1. **JVM 堆**——Micrometer 注册表持有 Meter 对象，应用堆先涨。
2. **抓取**——响应体变大导致抓取超时，指标整段空白。
3. **Prometheus TSDB**——head block 内存与基数上限被触碰，连无关的告警都开始抖。

开头第三起事故就是按这个顺序演进的。

### 4.2 三层防御——规范化、探测、上限

| 阶段 | 手段 | 作用 |
|---|---|---|
| ① 规范化 | 模板 URI、分类化 | 像 `/orders/{id}`、`outcome=CLIENT_ERROR`、`status=4xx` 一样把取值集合闭上 |
| ② 探测 | `HighCardinalityTagsDetector` | 同名 Meter 数超过阈值就告警 |
| ③ 上限 | `MeterFilter.ignoreTags`、`maximumAllowableTags` | 丢掉标签本身或限制个数 |

`HighCardinalityTagsDetector` 数的是“同名 Meter 的数量”，能较早抓住标签无限增长。

```java
registry.config().withHighCardinalityTagsDetector(r ->
    new HighCardinalityTagsDetector.Builder(r)
        .threshold(1000)
        .delay(Duration.ofMinutes(5))
        .highCardinalityMeterInfoConsumer(info ->
            log.warn("high cardinality meter name={} count={}", info.getName(), info.getCount()))
        .build());
```

上限是**安全网，不是解法。** `maximumAllowableTags` 一超就拒注册那个 Meter，面板上那条指标会悄悄消失。根本解法是去掉标签或规范化取值。

```java
registry.config()
    .meterFilter(MeterFilter.ignoreTags("userId", "requestId", "traceId"))
    .meterFilter(MeterFilter.maximumAllowableTags(
        "http.server.requests", "uri", 100, MeterFilter.deny()));
```

规范化在 HTTP 埋点上尤其重要。Spring 的 Observation 默认用**模板路径**（`/orders/{id}`），但自定义过滤器或经代理的路由有时会把真实 URI 放进来。自己打标签的代码里，`uri` 绝不能放原始路径，把用户输入当标签值同样禁止。

确实需要高基数取值时，不走指标，而是走 **Observation 的 highCardinalityKeyValue**。它不会成为指标标签，只流向追踪和日志。

```java
observation.highCardinalityKeyValue("orderId", orderId);
```

### 4.3 客户端分位数合不起来

为了画 p95 延迟，很多团队会开 `publishPercentiles(0.95)`。这是**每个实例算出自己的 p95 再上报**。问题在聚合。

- 十个 Pod 各发自己的 p95，Prometheus 一平均得到的是“p95 的平均”，不是所有请求的 p95。
- 各 Pod 流量不均时误差变大，一个慢 Pod 的 p95 会被平均掉。
- 告警设成“p95 > 500ms”，单个 Pod 严重变慢但平均看起来正常，告警不响。

用于聚合和告警的指标要用**服务端计算的直方图**。

```java
Timer.builder("order.payment.duration")
     .publishPercentileHistogram()
     .serviceLevelObjectives(Duration.ofMillis(100), Duration.ofMillis(300), Duration.ofMillis(1000))
     .minimumExpectedValue(Duration.ofMillis(1))
     .maximumExpectedValue(Duration.ofSeconds(10))
     .register(registry);
```

`publishPercentileHistogram()` 会输出 Micrometer 规定的桶集合。默认生成器产生 **276 个桶**，但 Micrometer 只发落在 `minimumExpectedValue`～`maximumExpectedValue` 范围内的部分。Timer 默认范围（1ms～1 分钟）下是 **73 个**。范围收窄，桶变少，精度和内存同时调整。

Prometheus 用这些桶配合 `histogram_quantile()`。

```promql
histogram_quantile(0.95,
  sum by (le) (rate(order_payment_duration_seconds_bucket[5m])))
```

关键在于先用 `sum by (le)` 把各 Pod 的桶合起来，再算分位数。只有这个顺序才是“整体 p95”。同时设置 SLO 桶，就能不算别的就得出“300ms 以内的比例”。

### 4.4 Exemplar——不增加基数就能跳到链路

只有直方图，知道“什么时候慢”，不知道“哪个请求慢”。Exemplar 把 trace ID 附在时间序列的**值**上。它挂在值上而不是标签上，所以不增加基数。

条件有三个。

1. **以 OpenMetrics 格式抓取。** Prometheus 文本格式没有 exemplar。
2. 必须开启追踪（要读取当前 span 的 `trace_id`、`span_id`）。
3. Boot 4.0 起由 `PrometheusExemplarsAutoConfiguration` 自动配置。

```text
order_payment_duration_seconds_bucket{le="0.3"} 41.0 # {span_id="9c1f...",trace_id="4b8e..."} 0.284 1765921
```

抓取配置必须发送 `Accept: application/openmetrics-text; version=1.0.0`。没有这个头，Boot 的 Prometheus 端点会返回普通文本。包含范围由 `management.tracing.exemplars.include` 控制（`none`、`sampled-traces`、`all`）。**Prometheus 不支持 `all`**，设成 `all` 启动时就会抛配置异常。只附加被采样链路的 `sampled-traces` 是生产默认值。

效果在故障处理时最明显。在 Grafana 看到 p95 尖刺，点一下那个点的 exemplar，就跳到同一时刻的链路。这是不增加标签却能回答“哪个请求”的唯一办法。

```mermaid
flowchart TD
  R["请求处理"] --> T["Timer record"]
  T --> P["publishPercentiles<br/>各 Pod 的 p95，无法合并"]
  T --> H["publishPercentileHistogram<br/>73 个桶"]
  H --> Q["histogram_quantile<br/>整体 p95"]
  H --> E["Exemplar<br/>trace_id 与 span_id"]
  E --> X["从尖刺跳到链路"]
  P -.->|"p95 的平均"| Y["告警来得更晚"]
```

## 5. 决定“什么记到哪里”的表

工具全开却没有“记什么”的决定，日志会变成噪声，指标会变成空白。判断依据是问题的形状。

| 问题 | 记录位置 | 理由 |
|---|---|---|
| “这个订单是怎么处理的” | 日志（结构化字段） | 需要单件历史，指标无法回答单件 |
| “现在错误率多少” | 指标 | 聚合与告警要求标签集合闭合 |
| “这个请求慢在哪一段” | 追踪 | 分段拆解由 span 负责 |
| “有没有可审计的变更” | 日志（独立 appender） | 保留期与完整性要求不同 |
| “这次发布后新增了哪些异常” | 日志（栈哈希） | 按哈希分组更便宜 |

不要把同一件事实记在三处。**日志是事实，指标是聚合，追踪是路径。** 混了角色，开头三起事故就会回来：让日志做聚合，基数会爆；向指标要单件，标签会爆；要求追踪全量保留，成本会爆。

把配置合成一份 `application.yml` 是这样。

```yaml
spring:
  application:
    name: order-service
  task:
    execution:
      propagate-context: true      # Boot 4.1+

logging:
  structured:
    format:
      console: ecs
      file: ecs
    ecs:
      service:
        environment: production
    json:
      stacktrace:
        root: first
        max-throwable-depth: 30
        include-common-frames: false
        include-hashes: true
  level:
    root: info
    com.example.order: info

management:
  tracing:
    sampling:
      probability: 0.1
    exemplars:
      include: sampled-traces
  endpoints:
    web:
      exposure:
        include: health,info,prometheus,loggers
```

`sampling.probability` 越低，追踪越少，exemplar 也越稀。要在故障时刻留住样本，只靠 head sampling 不够，需要尾部采样。相关配置整理在[OpenTelemetry 分布式追踪实战设计](/zh/posts/opentelemetry-distributed-tracing-design/)。

## 6. 收尾——四层检查清单

- **格式**——打开 `logging.structured.format.console=ecs`，只把需要检索的值挪到 MDC 或 Fluent API。消息字符串里的 `键=值` 不会成为字段。自定义 `logback-spring.xml` 时要显式写上 `StructuredLogEncoder` 和 `${CONSOLE_LOG_STRUCTURED_FORMAT}`。
- **内容**——先在值对象的 `toString()` 里遮住，再在格式化器或转换器里脱敏一次，并让栈信息走同一条路径。容器里用 stdout 加采集器复核。放一个统计脱敏是否被突破的计数器。
- **路径**——`AsyncAppender` 的默认值以丢失为前提（`queueSize` 256、剩余 20% 时丢 INFO 及以下、`neverBlock` 为 false 时阻塞）。审计日志拆开，队列按突发和堆预算定，停机 flush 要落在预算内。
- **聚合**——标签只保留闭合集合。用模板 URI 和分类化规范化，用 `HighCardinalityTagsDetector` 探测，把 `MeterFilter` 上限只当安全网。告警与聚合用的分位数用直方图输出，先 `sum by (le)` 再 `histogram_quantile()`。单个请求通过 exemplar 接回链路。

这四层按这个顺序修最好。没有格式，其他都检索不到；没有脱敏，打开格式的那一刻敏感信息反而更好检索。而且在开启结构化日志的第一天，**至少要用眼睛过一遍到底写了些什么**。卡号就在里面的概率，比想象的高。
