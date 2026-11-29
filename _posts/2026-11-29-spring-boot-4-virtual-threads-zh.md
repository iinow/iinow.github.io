---
layout: post
title: "Spring Boot 4 虚拟线程 — 开启那一行之前该确认的事"
summary: "设置 spring.threads.virtual.enabled=true 这一行，Tomcat 的请求处理、@Async 和 @Scheduled 都会切到虚拟线程。但线程变便宜的瞬间，瓶颈就转移到了 HikariCP 连接和下游服务上。本文用代码和表格整理 Java 25 已经解决的 pinning 问题、仍然会 pinning 的情况、连接池该开多大、如何用 Semaphore 限制并发，以及如何用 JFR 找到 pinning。"
image: /img/og/spring-boot-4-virtual-threads-zh.png
image_alt: "Spring Boot 4 虚拟线程 — 开启那一行之前该确认的事"
category: 开发
lang: zh
ref: spring-boot-4-virtual-threads
permalink: /zh/posts/spring-boot-4-virtual-threads/
---

<dl class="facts">
  <div><dt>Spring Boot</dt><dd>4.2.0</dd></div>
  <div><dt>Java</dt><dd>25<small> LTS</small></dd></div>
  <div><dt>配置</dt><dd>1<small> 行</small></dd></div>
  <div><dt>载体线程</dt><dd>CPU<small> 核数</small></dd></div>
</dl>

## 一行就能开启

```yaml
spring:
  threads:
    virtual:
      enabled: true
```

就这么简单。Java 21 以上即可运行，而官方文档**强烈建议使用 Java 24 以上**，原因在下面的 pinning 一节。Spring Boot 4.2.0 支持 Java 17 到 25，所以如果你已经升到 Java 25，剩下的就只有这一行。

```mermaid
sequenceDiagram
  participant C as 客户端
  participant T as Tomcat (连接器)
  participant V as 虚拟线程 (每个请求一个)
  participant P as 载体平台线程
  participant D as 数据库 · 外部 API
  C->>T: HTTP 请求
  T->>V: 把请求交给新的虚拟线程
  V->>P: 挂载并执行
  V->>D: 查询 (等待 I/O)
  Note over V,P: 等待期间 V 从 P 上卸载，<br/>P 去执行别的请求
  D-->>V: 响应
  V->>P: 重新挂载并继续
  V-->>C: HTTP 响应
```

关键在于中间那条注释：**等待期间不占用操作系统线程。** 这就是过去靠 200 个平台线程撑住的服务器，能在同样硬件上承载数千个并发请求的原因。

## 到底改了什么

这个属性改变的是 **Spring Boot 自己创建的线程**。按 4.2 参考文档整理如下。

| 对象 | 开启前 | 开启后 |
|---|---|---|
| Tomcat 请求处理 | `http-nio-8080-exec-N` 线程池（默认最多 200） | 每个请求一个虚拟线程 |
| `@Async` 的 `applicationTaskExecutor` | `ThreadPoolTaskExecutor` | 使用虚拟线程的 `SimpleAsyncTaskExecutor` |
| `@Scheduled` 的 `taskScheduler` | `ThreadPoolTaskScheduler` | `SimpleAsyncTaskScheduler` |
| MVC 异步请求、GraphQL `Callable`、WebSocket 通道、JPA 引导 | 同上执行器 | 同样的虚拟线程执行器 |

```mermaid
flowchart LR
  A["spring.threads.virtual.enabled=true"] --> B["Tomcat 请求线程"]
  A --> C["applicationTaskExecutor<br/>@Async · MVC 异步 · JPA"]
  A --> D["taskScheduler<br/>@Scheduled"]
  E["自己创建的 ExecutorService"] -.->|"不变"| F["平台线程"]
  G["库内部的线程池"] -.->|"不变"| F
```

两条虚线就是坑。**你自己用 `@Bean` 声明的 `ThreadPoolTaskExecutor`、以及第三方库内部的线程池都不会变。** 如果“开启了虚拟线程，线程栈里却还是 `pool-1-thread-3`”，通常就是这个原因。

## 线程变便宜，瓶颈就转移

虚拟线程不是免费，只是**便宜**。接收请求的一端变便宜了，排队的地方自然就挪到了它后面。

```mermaid
flowchart LR
  R["并发请求 5,000"] --> T["Tomcat<br/>5,000 个虚拟线程"]
  T --> H["HikariCP<br/>10 个连接"]
  H --> DB[("PostgreSQL")]
  T --> A["外部 API<br/>每秒 50 次限制"]
```

| 资源 | 默认值 | 在哪里设置 |
|---|---|---|
| Tomcat 接受的连接数 | `max-connections` 8,192 / `accept-count` 100 | `server.tomcat.*` |
| JDBC 连接 | HikariCP `maximumPoolSize` 10，`connectionTimeout` 30 秒 | `spring.datasource.hikari.*` |
| HTTP 客户端连接 | 各库不同 | 各客户端配置 |
| 下游处理能力 | 对方服务设定的上限 | 对方一侧 |

表里最小的那个数字就是**真实的并发上限**。HikariCP 默认是 10，那么即使有 5,000 个虚拟线程，同时进入数据库的查询也只有 10 个，其余 4,990 个都在等待连接而 park。内存能撑住，但响应时间会随着排队变长。

这时常见的错误是：“并发 5,000，那连接池也调到 500 吧。” HikariCP 文档多年来的答案正好相反。

- 每个连接都要消耗数据库服务器的内存、锁竞争和上下文切换。**让小池子饱和、其余等待**，吞吐通常更高。
- 起点约为 `核数 × 2 + 有效磁盘数`，再用实测收窄。4 核服务器大约就在 10 附近。
- 即使要加，也**只能加到数据库能承受的程度**。为了应用方便去加，先倒下的会是数据库。

## 缩短等待的三种做法

### 1. 给等待连接设一个短上限

```yaml
spring:
  datasource:
    hikari:
      maximum-pool-size: 10        # 数据库能承受的数量
      connection-timeout: 3000     # 不是 30 秒，而是 3 秒失败
      leak-detection-threshold: 20000
```

等 30 秒再失败，用户白等 30 秒还是拿到 500，而这 30 秒里虚拟线程和 Tomcat 连接一直被占着。**快速失败、让失败可见**更好。

### 2. 并发限制用 Semaphore，而不是线程池

虚拟线程不要池化。需要限制同时执行的数量时，把 `Semaphore` 放在受保护资源前面。

```java
@Component
public class ReportClient {

    private final Semaphore permits = new Semaphore(20);   // 外部 API 能承受的并发调用数
    private final RestClient restClient;

    public ReportClient(RestClient.Builder builder) {
        this.restClient = builder.baseUrl("https://reports.example.com").build();
    }

    public Report fetch(long id) {
        if (!permits.tryAcquire(Duration.ofMillis(500))) {
            throw new ReportBusyException(id);              // 不排队，直接拒绝
        }
        try {
            return restClient.get().uri("/reports/{id}", id).retrieve().body(Report.class);
        } finally {
            permits.release();
        }
    }
}
```

重点是给 `tryAcquire` 传入超时。用没有上限的 `acquire()`，等于在拆掉线程池的地方建了一条**无限长的队列**。也不要在本身已经像信号量一样工作的连接池（例如 HikariCP）前面再叠一层信号量。

`@Async` 一侧有 Boot 提供的配置。

```yaml
spring:
  task:
    execution:
      simple:
        concurrency-limit: 32     # 虚拟线程执行器的并发上限
```

### 3. 给所有外部调用加超时

```yaml
spring:
  http:
    clients:
      connect-timeout: 1s
      read-timeout: 3s
```

没有超时，一个变慢的下游会一直占着信号量许可和连接。虚拟线程只是让这种等待**变便宜**，并不会让它消失。

## Pinning：Java 24 已经解决了 synchronized 的问题

虚拟线程阻塞时无法从载体上卸载，这种状态叫 pinning。在 Java 21 中，在 `synchronized` 块里等待 I/O 一定会 pin，于是流传着“用虚拟线程就要把所有 `synchronized` 改成 `ReentrantLock`”的建议。**JDK 24 的 JEP 491 消除了这个原因**，Java 25 完整继承了该修复。

| JDK | 在 `synchronized` 内阻塞 | `Object.wait()` | 本地（JNI·FFM）栈帧 |
|---|---|---|---|
| 21 (LTS) | 会 pin | 会 pin | 会 pin |
| 22·23 | 会 pin | 会 pin | 会 pin |
| 24 | **不会 pin** | **不会 pin** | 会 pin |
| 25 (LTS) | **不会 pin** | **不会 pin** | 会 pin |

```mermaid
flowchart LR
  A["发生阻塞"] --> B{"在哪里阻塞"}
  B -->|"synchronized · Object.wait"| C["JDK 24+ 上<br/>释放载体"]
  B -->|"本地代码内"| D["仍然 pin<br/>用 JFR 确认"]
  B -->|"类初始化 static 块"| D
```

所以如果已经在 Java 25 上，**不要机械地重写 `synchronized`**。去动久经验证的同步代码，写出忘记 `finally` 的 `ReentrantLock` 这类 bug，比 pinning 更危险。库内部的 `synchronized`（JPA 实现、JDBC 驱动、缓存客户端）同样不必担心。

剩下会 pin 的情况很窄。

- **本地栈帧**：通过 JNI 或 FFM 进入的 C 代码回调 Java，并在其中阻塞。
- **类初始化**：在 `static { }` 中阻塞。

这两种多半来自库而不是你的代码。怀疑时用 JFR 查看。`-Djdk.tracePinnedThreads` 在 JDK 24 已被移除，旧文章里的这个选项现在什么也不做。

```bash
# 记录 60 秒
jcmd <pid> JFR.start name=pinning settings=profile duration=60s filename=pinning.jfr

# 只打印 pinning 事件（默认阈值 20ms）
jfr print --events jdk.VirtualThreadPinned pinning.jfr
```

一旦出现事件，栈里就能看到本地栈帧或类初始化。载体数默认是 CPU 核数，可以用 `jdk.virtualThreadScheduler.parallelism` 调整，但**先消除 pinning** 才是顺序。

## MDC 与 ThreadLocal

一个请求从头到尾用一个虚拟线程，所以请求作用域的 `ThreadLocal` 和以前一样工作。Logback 的 MDC 本质上也是 `ThreadLocal`，traceId 照样出现在请求日志里。

变的是**“把东西挂在线上复用”的习惯**。

```java
// 没问题：只在请求内使用的值
MDC.put("traceId", traceId);

// 危险：按线程缓存昂贵资源的代码
private static final ThreadLocal<ByteBuffer> BUFFER =
    ThreadLocal.withInitial(() -> ByteBuffer.allocateDirect(1024 * 1024));
```

第二个在 200 个平台线程时是 200MB，但虚拟线程是**每个任务一个新线程**，于是每个请求都会分配一份缓冲区。这正是 JEP 444 提醒的地方。这类缓存要移到池或普通缓存里。

进入 `@Async` 之后 MDC 不会自动跟随，需要给执行器加 `TaskDecorator`。

```java
@Bean
AsyncTaskExecutor applicationTaskExecutor(SimpleAsyncTaskExecutorBuilder builder) {
    return builder.taskDecorator(runnable -> {
        Map<String, String> context = MDC.getCopyOfContextMap();
        return () -> {
            if (context != null) MDC.setContextMap(context);
            try {
                runnable.run();
            } finally {
                MDC.clear();
            }
        };
    }).build();
}
```

传递上下文也有了更好的方式。**JDK 25 中 `ScopedValue`（JEP 506）已正式发布**，它把不可变值绑定到作用域，离开代码块即自动消失。不过**结构化并发在 JDK 25 仍是预览（JEP 505）**，使用需要 `--enable-preview`。

## 开启前先量，开启后再量

虚拟线程在**线程池就是瓶颈**的服务上收益最大。如果数据库连接或外部 API 早就是瓶颈，吞吐不会变，只是队列更长。所以开启前先确认两件事。

1. 现在 Tomcat 线程池是否经常被占满（并发请求数与池大小对比）
2. 最先饱和的下游是哪一个（池大小与超时）

开启后用同样的负载比较这张表。

| 观测项 | 原因 |
|---|---|
| 并发请求数 | 真实的并发处理量 |
| Hikari active / pending | 等待连接是否变多 |
| p99 响应时间 | 排队是否变成了延迟 |
| CPU 使用率、GC | 线程变多的代价 |
| `jdk.VirtualThreadPinned` 事件 | pinning 是否在吃掉吞吐 |

确认真的是虚拟线程在跑，只需要一个返回处理线程的接口。

```java
@GetMapping("/thread")
Map<String, Object> thread() {
    Thread t = Thread.currentThread();
    return Map.of("virtual", t.isVirtual(), "name", t.getName());
}
```

```json
{"virtual": true, "name": "tomcat-handler-0"}
```

把它固定进测试，哪天有人塞进一个自定义 `Executor` 让配置失效，你马上就能知道。

```java
@SpringBootTest(webEnvironment = RANDOM_PORT)
class ThreadModeTest {

    @LocalServerPort
    int port;

    @Test
    void requestsRunOnVirtualThreads() {
        Map<?, ?> body = RestClient.create()
            .get().uri("http://localhost:" + port + "/thread")
            .retrieve().body(Map.class);

        assertThat(body.get("virtual")).isEqualTo(true);
    }
}
```

## 容易踩到的地方

- **只有 `@Scheduled` 的应用启动后马上退出。** 虚拟线程是守护线程，当剩下的线程全是守护线程时 JVM 会退出。官方给出的办法是 `spring.main.keep-alive=true`。
- **继续调线程池属性。** `server.tomcat.threads.max`、`spring.task.execution.pool.*` 在开启虚拟线程后**不再生效**，因为没有池了。应改看 `spring.task.execution.simple.concurrency-limit`。
- **自己创建的执行器没变。** `new ThreadPoolTaskExecutor()` 仍是平台线程，要换成 `Executors.newVirtualThreadPerTaskExecutor()`。
- **指望 CPU 密集型变快。** 加密、大 JSON 序列化、图像处理这类计算，上限仍是载体数（核数），不会变快；长时间占用载体还会挡住其他请求。
- **忘了 Tomcat 自己的连接上限。** `max-connections` 和 `accept-count` 与线程无关，仍然生效。
- **靠加大连接池来应对。** 并发请求变多就把池一起放大，先垮的是数据库。池按数据库来定，超出的用信号量拒绝。

## 小结

```mermaid
flowchart LR
  A["Java 25 + Boot 4.2"] --> B["spring.threads.virtual.enabled=true"]
  B --> C["整理线程池配置<br/>确认 keep-alive"]
  C --> D["用 Hikari、HTTP 超时、<br/>Semaphore 固定上限"]
  D --> E["同样负载前后对比<br/>用 JFR 查 pinning"]
```

- 开启只要一行，而且**Java 24 以上**就不必再担心 `synchronized` 的 pinning。
- 收益出现在线程池曾是瓶颈的服务里。瓶颈会转移到 HikariCP 和下游，所以**先把那边的上限定好**再开启。
- 并发限制用 `Semaphore`、较短的连接超时和外部调用超时来做，而不是线程池。
- 记住守护线程导致 JVM 退出的问题、自建执行器不会变、对 CPU 密集型没有帮助，生产环境里的意外就会少很多。
