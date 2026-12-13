---
layout: post
title: "SSE与WebSocket实战设计：实时通知、LLM流式输出、Nginx缓冲、ALB超时与SpringSseEmitter"
summary: "实时通知和LLM流式输出大多用SSE就够了。真正让连接断掉的是每域名6个连接、Nginx缓冲、ALB 60秒空闲超时，以及SseEmitter的IOException规则。"
image: /img/og/sse-vs-websocket-realtime-design-zh.png
image_alt: "SSE与WebSocket实战设计：实时通知、LLM流式输出、Nginx缓冲、ALB超时与SpringSseEmitter"
category: 开发
lang: zh
ref: sse-vs-websocket-realtime-design
permalink: /zh/posts/sse-vs-websocket-realtime-design/
---

<dl class="facts">
  <div><dt>默认选择</dt><dd>SSE</dd></div>
  <div><dt>浏览器上限</dt><dd>6<small>HTTP/1.1</small></dd></div>
  <div><dt>ALB空闲</dt><dd>60<small>秒</small></dd></div>
  <div><dt>Nginx缓冲</dt><dd>on<small>默认</small></dd></div>
  <div><dt>心跳</dt><dd>15~30<small>秒</small></dd></div>
</dl>

## “本地正常，生产环境每60秒断一次”

你加上通知功能，本地测试一切正常。上到生产后，症状分成四种。

1. **日志里每60秒出现一次重连。** 用户只会说“通知有点慢”。
2. **LLM 回复不是逐 token 输出，而是结束后一次性出现。** 流式开着，体感没变。
3. **多开几个标签页，这个站点的普通 API 请求也跟着停住。** 刷新一下能好一会儿。
4. **服务端日志堆积 `IOException`，之后 emitter 一直不释放。** 重新部署时因为活跃连接而迟迟不结束。

四个症状的原因各不相同，改一行代码解决不了。浏览器、代理与负载均衡、服务端各自违反了不同的约定。本文以 SSE 为默认方案，按层梳理真正会出问题的地方。

## 1. 先选协议

### 1.1 一张表对比

| 项目 | SSE | WebSocket |
|---|---|---|
| 传输 | 一条长期持有的 HTTP 响应（`text/event-stream`） | 以 HTTP 开始，把 TCP 连接升级（`101`） |
| 方向 | 服务端到客户端单向 | 双向 |
| 重连 | `EventSource` 自动处理，支持 `retry:` 与 `Last-Event-ID` | 需要自己实现退避、重新订阅、状态恢复 |
| 消息格式 | UTF-8 文本，按行（`data:`、`event:`、`id:`） | 文本与二进制帧 |
| 代理穿透 | 普通 HTTP 响应，通常能直接通过（关掉缓冲即可） | 在拦截升级的代理与负载均衡上会失败 |
| 认证 | Cookie（`withCredentials`）或 URL 参数，不能加请求头 | 握手请求可以使用请求头与 Cookie |
| 浏览器 API | `EventSource`、`fetch` 流 | `WebSocket` |
| 服务端成本 | 每连接一个异步 HTTP 请求 | 每连接一个套接字与会话状态 |
| 适合场景 | 通知、信息流、进度、LLM token、部署状态 | 聊天、协同编辑、游戏、低延迟双向 |

### 1.2 通知、信息流、LLM 输出默认选 SSE

大多数实时流量都是服务端单向发送。通知、时间线更新、任务进度、LLM token，都是“客户端请求一次，服务端返回多次”的形状，SSE 正好匹配。

- **基础设施不用动。** 它不是新协议，只是一个 HTTP 响应。现有的认证、日志、WAF、可观测性几乎原样适用。
- **重连已经实现好了。** 连接断开后浏览器自己回来，并把最后收到的 `id` 放进 `Last-Event-ID` 请求头。用 WebSocket 自己实现，就要承担退避、去重、状态恢复的全部工作。
- **调试简单。** `curl -N` 就能直接读。WebSocket 需要专门抓帧的工具。

### 1.3 必须用 WebSocket 的场景

反过来，下面这些用 SSE 硬撑成本很高。

- **每秒多次往返。** 输入中提示、共享光标、游戏输入这类对延迟敏感的双向流量。用 SSE 就要每次往返新建一个 HTTP 请求。
- **要发二进制。** SSE 只能发 UTF-8 文本。音频和图片分片不要用 Base64 撑大，直接用 WebSocket。
- **服务端推送量大、客户端也一直要说。** 协同编辑器最典型。

### 1.4 各取一半的组合

LLM 对话通常是“提示词很大（POST），回答要流式”。`EventSource` 只支持 GET，所以拆成两种做法。

- **用 POST 发提示词，再用 `fetch` 加 `ReadableStream` 读响应体。** 只需要自己带一个 SSE 格式解析器，还能带请求头。
- **先用 POST 建会话，再用 `EventSource` 打开这个会话的事件流（GET）。** 想让浏览器负责重连时用这一种。

```mermaid
flowchart TB
  S["以服务端发送为主吗?"] -->|"是"| Q["客户端也需要频繁发送吗?"]
  S -->|"否"| W["WebSocket"]
  Q -->|"否"| SSE["SSE"]
  Q -->|"是"| Q2["每秒帧数达到数次以上吗?"]
  Q2 -->|"是"| W
  Q2 -->|"否"| MIX["POST + SSE流"]
  SSE --> P["检查代理缓冲与空闲超时"]
  MIX --> P
  W --> P
```

## 2. 先卡住的是浏览器——6个连接与 EventSource 的坑

### 2.1 每个域名 6 个，而且是整个浏览器一起算

在 HTTP/1.1 下，浏览器对**每个域名只保留 6 个连接，并且是按整个浏览器计**，不是按标签页分别计。SSE 会一直占用其中一条，直到标签页关闭。

所以同一个站点开 6 个标签页，SSE 就把 6 个连接全占了，从那一刻起，该域名的普通 `fetch` 和图片请求都排进队列。用户看到的是“网站卡死了”。MDN 把这个上限写成警告，Chrome 和 Firefox 都以“Won't fix”关闭了这个问题。

### 2.2 HTTP/2 之后变成流

HTTP/2 在一条连接上复用多条流，6 个的墙就没了。并发流数量通过 `SETTINGS_MAX_CONCURRENT_STREAMS` 协商，默认通常是 100（MDN 也写“defaults to 100”）。

但有一点没变。**每个标签页各自建一个 `EventSource`，流就仍然按标签页数增长。** 用户开 30 个标签页就是 30 条流，服务端的连接与内存也按这个量付费。HTTP/2 消掉了“6 个的墙”，没有消掉“标签页数乘以流数”。

### 2.3 共享一条连接的三种方法

- **SharedWorker** — 一个 worker 打开一个 `EventSource`，所有标签页通过 `MessagePort` 收事件。连接保持到最后一个标签页关闭。
- **BroadcastChannel** — 在上面的结构里负责标签页之间的分发。只有主标签页建立连接，其余只接收。
- **Web Locks** — 用 `navigator.locks.request` 选出一个主标签页持有连接，它关闭后由下一个接手。

实践中 SharedWorker 加 BroadcastChannel 最简单。但 worker 里不能用 `localStorage`，所以凭证放 Cookie 更干净。

### 2.4 EventSource 做不到的三件事

1. **不能加自定义请求头。** 构造函数只接收 `url` 和 `withCredentials`，没办法附上 `Authorization: Bearer ...`。
2. **只能 GET。** 不能带请求体。
3. **不能发二进制。** 流是 UTF-8 文本。

第一点有三种绕法，按推荐顺序排列。

- **Cookie 加 `withCredentials: true`** — 最标准。用 `HttpOnly; Secure; SameSite=Lax` 的 Cookie，CORS 还需要 `Access-Control-Allow-Credentials` 和精确的源。
- **用 `fetch` 加 `ReadableStream` 直接读** — 请求头、POST、中断（`AbortController`）都能用。代价是重连、`Last-Event-ID`、退避都要自己写。
- **`@microsoft/fetch-event-source`** — 对上面这套手写实现做了封装，支持 POST、请求头和重试策略。

把 token 放进查询串（`?token=...`）会留在访问日志、Referer 和浏览器历史里，不要用。

### 2.5 重连约定：retry、Last-Event-ID、204

`EventSource` 按以下规则重连。

- 断开后等一个**重连时间**再连。这个值由实现决定（大约几秒），服务端发送 `retry: 3000` 就改用它。
- 重连时把最后收到的 `id` 放进 **`Last-Event-ID` 请求头**。服务端读这个头，把漏掉的事件补发过去。
- 如果响应**不是 `200`，或者 `Content-Type` 不是 `text/event-stream`**，就按连接失败处理。让它停止重连的标准信号是 **`204 No Content`**。它的意思不是“暂时没数据”，而是“别再连了”。

```text
HTTP/1.1 200 OK
Content-Type: text/event-stream
Cache-Control: no-cache, no-transform
X-Accel-Buffering: no
Connection: keep-alive

retry: 3000
id: 1041
event: notification
data: {"type":"comment","postId":42}

: ping
```

`id:` 必须在一条流上单调递增，补发才有意义。以 `:` 开头的行是注释，浏览器会忽略，但把它当作连接还活着的信号。这一行正是下一节空闲超时的关键。

```mermaid
flowchart TB
  C["EventSource建立连接"] --> OK{"200且为text/event-stream吗?"}
  OK -->|"否"| STOP["连接失败,可能停止重连"]
  OK -->|"是"| R["接收事件 (记住id)"]
  R --> D{"连接是否断开?"}
  D -->|"否"| R
  D -->|"是"| W["等待retry间隔"]
  W --> H["带Last-Event-ID重连"]
  H --> OK
  R --> N["204响应"]
  N --> STOP
```

## 3. 代理与负载均衡杀死连接的四个位置

从这里开始是配置问题，不是代码问题。而且原因多半是默认值。

### 3.1 Nginx——默认就开着缓冲

Nginx 的 `proxy_buffering` **默认是 `on`**。它把上游响应收进 `proxy_buffer_size`（4k/8k）和 `proxy_buffers`（8 个）缓冲区，再转给客户端。普通响应用这个有好处，对事件流则恰好相反。10 个 token 攒在缓冲里一起到达，甚至可能到响应结束前什么都看不到。

关闭的方法有两种。

```nginx
# 方法A: 按 location 关闭
location /api/notifications {
    proxy_pass http://app;
    proxy_buffering off;
    proxy_cache off;
    gzip off;
    proxy_read_timeout 3600s;
    add_header Cache-Control "no-cache, no-transform" always;
}
```

```java
// 方法B: 应用通过响应头告知代理
response.setHeader("X-Accel-Buffering", "no");
```

Nginx 会读 `X-Accel-Buffering: yes|no` 响应头来切换缓冲（前提是没有用 `proxy_ignore_headers` 忽略它）。由应用发送这个头，在不掌握代理配置的服务里也有效，多级代理也能用同一个信号，所以实践中以 B 为主、A 作保险。

另外，2026 年 6 月有人提了《Buffering breaks event streams》（`nginx/nginx#1505`），维护者回答说这不是 bug。要点是：**`Content-Type: text/event-stream` 描述的是数据格式，不是投递方式**，所以 Nginx 不会仅凭它关掉缓冲。官方给的做法是用 `proxy_buffering off`，或者发送 `X-Accel-Buffering: no`。

### 3.2 Nginx——读超时与 HTTP 版本

- **`proxy_read_timeout` 默认 60 秒** — 这个超时不是整个响应的时间，而是**两次读取之间**。也就是上游 60 秒没发出一个字节就关连接。事件稀疏的通知通道如果没有心跳，就正好断在这里。SSE 的 location 里要提高到 1 小时以上，或者把心跳压到 60 秒以内。
- **`proxy_http_version`** — 从 1.29.7（2026-03-24）起默认值变成 **1.1**。更早的版本默认 1.0，既没有 keep-alive 也没有分块传输。用旧版 Nginx 的环境要显式写上 `proxy_http_version 1.1;` 和 `proxy_set_header Connection "";`。
- **`gzip`** — 默认关闭，但如果打开并把 `text/event-stream` 放进 `gzip_types`，压缩缓冲又会带来延迟。SSE 的 location 里用 `gzip off` 更安全。
- **`Cache-Control: no-cache, no-transform`** — 让中间缓存不保存响应，`no-transform` 阻止代理改写或压缩内容。挂 CDN 的架构里尤其需要。

### 3.3 ALB——60 秒空闲超时，而且 PING 不起作用

AWS ALB 的连接空闲超时（`idle_timeout.timeout_seconds`）**默认 60 秒**，可设范围 **1 到 4000 秒**。在“没有数据往来”的状态下过 60 秒，ALB 就关闭连接。这就是为什么只有生产环境才会每 60 秒重连一次。

这里有一个常见的误解。**ALB 不支持 HTTP/2 PING 帧，PING 不会重置连接空闲超时。** 这句话写在 AWS 文档里。不能指望浏览器或客户端库的 keepalive PING，必须发送 **L7 数据**。在 SSE 里，一行注释就承担这个角色。

```java
// 每 15 到 30 秒发一次注释事件。浏览器忽略，代理和 LB 当作数据。
@Scheduled(fixedRate = 20_000)
public void heartbeat() {
    for (SseEmitter emitter : emitters.values()) {
        try {
            emitter.send(SseEmitter.event().comment("ping"));
        } catch (IOException e) {
            // 按下一节的规则清理
        }
    }
}
```

规则是“明显短于空闲超时”。ALB 是 60 秒，就用 20 到 30 秒。中间有 NAT 或防火墙时，也要看它们的空闲时间（常见 300 秒，短的 60 秒）。比 15 秒更频繁会在移动端增加电量和流量消耗，20 秒左右比较稳妥。

### 3.4 部署期间排空的含义不同

ALB 目标组的 `deregistration_delay.timeout_seconds` 默认是 **300 秒**。但这个排空只是“不再发新请求”，**并不会关闭已经打开的 SSE 连接**。Pod 开始终止时，ALB 仍然保留原来的流，客户端还连着旧 Pod。

所以终止顺序要自己安排。Spring 的 graceful shutdown 开始时，把所有活跃 emitter 用 `complete()` 关掉，客户端由 `EventSource` 自动重连到新 Pod。漏掉这一步，结束会拖到超时，或者被强制终止而把流切断。终止预算见 [Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)，负载均衡与应用超时的先后顺序见[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)。

每一层都有计时器，内层必须比外层短。

| 层 | 默认值 | SSE 要做的事 |
|---|---|---|
| 浏览器 `EventSource` | 实现定义（数秒） | 用 `retry:` 调整，处理 `Last-Event-ID` |
| Nginx `proxy_read_timeout` | 60 秒 | 1 小时以上，或心跳 20 秒 |
| ALB `idle_timeout` | 60 秒 | 心跳 20 到 30 秒，必要时调到 120 秒 |
| Tomcat `asyncTimeout` | 30 秒 | 显式设置 `SseEmitter` 超时 |
| 应用 emitter | 未设置 | 按会话寿命显式设置 |

## 4. Spring SseEmitter 实战设计

### 4.1 骨架

```java
@RestController
public class NotificationStreamController {

    private final EmitterRegistry registry;

    @GetMapping(path = "/api/notifications", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter subscribe(@AuthenticationPrincipal User user,
                                @RequestHeader(value = "Last-Event-ID", required = false) String lastEventId) {
        SseEmitter emitter = new SseEmitter(Duration.ofMinutes(30).toMillis());
        registry.add(user.id(), emitter);

        emitter.onCompletion(() -> registry.remove(user.id(), emitter));
        emitter.onTimeout(() -> {
            registry.remove(user.id(), emitter);
            emitter.complete();
        });
        emitter.onError(e -> registry.remove(user.id(), emitter));

        try {
            // 先发一个字节，把响应头确定下来
            emitter.send(SseEmitter.event().comment("connected"));
            registry.replay(user.id(), lastEventId, emitter);
        } catch (IOException e) {
            registry.remove(user.id(), emitter);
        }
        return emitter;
    }
}
```

要点有三。**在返回之前注册回调**，**立刻发送第一个事件（或注释）**让响应头落地，**三个回调里都要有从注册表移除的路径**。少一个，emitter 就留在 map 里，内存持续增长。

### 4.2 超时必须显式设置

`SseEmitter()` 不指定超时。这时用 MVC 配置的异步超时，若也没有，就用**Servlet 容器的默认值**。Tomcat 的 `asyncTimeout` 默认是 **30 秒**。也就是说随手 `new SseEmitter()`，30 秒后流就结束了。开发时一测就完，感觉不到；在生产上表现为“偶尔会断”。

- 按请求给 `new SseEmitter(ms)` 传值。
- 要改全局默认，设置 `spring.mvc.async.request-timeout`。
- 与会话寿命对齐（例如访问令牌 30 分钟），到期时先发 `event: token-expired` 之类的事件，再用 `complete()` 正常结束。直接切断的话，客户端会当成错误并反复重连。

### 4.3 IOException 记录一下就结束

客户端关掉标签页或网络中断时，`emitter.send()` 会抛 `IOException`。这时**不要自己调用 `emitter.complete()` 或 `emitter.completeWithError()`。** Spring MVC 文档写得很明确：Servlet 容器会生成 `AsyncListener` 错误通知，Spring MVC 在其中调用 `completeWithError`，执行最后一次 `ASYNC` 派发。应用先完成会和这条流程冲突，产生 `IllegalStateException` 或重复完成的日志。

```java
try {
    emitter.send(SseEmitter.event().id(id).name("notification").data(payload));
} catch (IOException e) {
    log.debug("client gone: {}", userId);   // 清理交给容器
    registry.remove(userId, emitter);
}
```

但从注册表移除得自己做。容器清理连接，我们的 map 只能我们自己删。

### 4.4 虚拟线程与固定

`SseEmitter` 的写操作曾经用 `synchronized` 保护。在 JDK 21 的虚拟线程里，`synchronized` 内做阻塞 I/O 会固定（pin）载体线程，于是按连接数创建虚拟线程也失去了意义。Spring Framework 把这部分换成了 `ReentrantLock`（issue `#30996`，2023 年）。之后 `ResponseBodyEmitter` 里剩下的 `synchronized` 也清理掉了（`#35422`，PR `#35423`，2025 年 9 月合并）。

目前的结论如下。

- 当前的 Spring Framework（6.2.x 与 7.x）中，`SseEmitter` 与 `ResponseBodyEmitter` 的写操作使用 `ReentrantLock`，不会固定虚拟线程。
- JDK 24 起 `synchronized` 的固定问题本身已大幅减少（JEP 491），但升级框架更保险。
- 启用虚拟线程的方法与坑见 [Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/)。

### 4.5 多实例分发与补发

`ConcurrentHashMap<Long, Set<SseEmitter>>` 只在一个 JVM 内正确。三台实例时，用户的 emitter 在 A 上，产生事件的可能在 B 上。这就需要广播。

- **Redis Pub/Sub** — 把事件发到频道，所有实例收到后只推给本地 emitter。实现很轻。但 Pub/Sub 不保存历史，**断开期间的事件无法补发**。
- **Redis Stream**（`XADD`）— 把最近的事件连同 ID 一起留下。重连时用 `XRANGE` 读 `Last-Event-ID` 之后的部分。保留用 `MAXLEN ~` 裁剪。
- **Kafka** — 每台实例要读所有分区才能分发（分组会让消息只到一台）。适合大流量，小服务用不上。

还要注意顺序竞争。给重连的客户端补历史时若来了新事件，会产生重复或倒序。实践中的顺序是**先接上实时订阅，再补漏掉的那段，并按 ID 去重**。

```mermaid
flowchart TB
  E["事件产生 (另一实例)"] --> X["Redis Stream XADD"]
  X --> P["发布到Pub/Sub频道"]
  P --> LA["实例A本地emitter"]
  P --> LB["实例B本地emitter"]
  LA --> C["浏览器标签页接收"]
  LB --> C
  C --> R["断开后重连"]
  R --> H["发送Last-Event-ID"]
  H --> Q{"Stream里还在吗?"}
  Q -->|"在"| RP["用XRANGE补上缺口"]
  Q -->|"不在"| SN["用快照API取当前状态"]
  RP --> C
  SN --> C
```

### 4.6 终止与内存

- **终止**：在 `@PreDestroy` 或 `SmartLifecycle.stop()` 里遍历活跃 emitter 并 `complete()`。客户端会立即重连到别的实例。Spring Boot 从 3.4 起默认 `server.shutdown=graceful`。
- **上限**：限制每实例的 emitter 数和每用户的连接数。一个用户开 50 个标签页就是 50 条流。需要“每用户 5 到 10 条，超出关最旧的”这类策略。
- **观测**：监控活跃 emitter 数、心跳失败数、平均连接寿命。重连量突增通常意味着负载均衡超时或代理设置变了。指标与链路的衔接见 [OpenTelemetry 分布式追踪实战设计](/zh/posts/opentelemetry-distributed-tracing-design/)。

## 5. 选了 WebSocket（STOMP）之后的运维要点

### 5.1 粘性会话还是外部代理

WebSocket 会话在实例内存里。扩容后同一用户的请求落到别的实例，就找不到会话。有两条路。

- **粘性会话** — 开启 ALB 目标组的粘性，让同一客户端固定到同一目标。最快，但重新部署和自动扩缩容时会话会被重新分配，一台实例挂掉，上面的会话同时全断。
- **外部代理** — 用 Spring 的 `enableStompBrokerRelay` 接 RabbitMQ 或 ActiveMQ。实例不持有状态，订阅信息由代理管理。运维成本更高，但扩容干净。

### 5.2 心跳

STOMP 通过 `heart-beat` 头协商双向心跳。WebSocket 自身也有 ping 帧，但和 SSE 一样，**ALB 不会因为 PING 重置空闲超时**。所以 **STOMP 心跳要短于 ALB 的空闲超时**。`0,0` 是关闭心跳的设置，与其留着默认值以后去查“为什么每 60 秒断一次”，不如显式写清楚。

### 5.3 慢客户端与缓冲上限

WebSocket 假定一个会话同一时刻只有一个线程在写。客户端慢时，后续消息堆在缓冲里，超过上限就关闭会话。Spring 的默认值如下。

| 配置 | 默认值 | 含义 |
|---|---|---|
| `sendTimeLimit` | 10 秒 | 单次发送允许的时间 |
| `sendBufferSizeLimit` | 512KB | 未能发出的数据上限 |
| `messageSizeLimit` | 64KB | 入站 STOMP 帧最大大小 |
| `timeToFirstMessage` | 60 秒 | 连接后等第一个 STOMP 帧的时间 |

面对慢速移动客户端，先看**能否减少或合并消息**，再考虑提高 `sendBufferSizeLimit`。缓冲区变大，服务端内存会悄悄增长。

```java
@Override
public void configureWebSocketTransport(WebSocketTransportRegistration registration) {
    registration.setSendTimeLimit(15_000)
                .setSendBufferSizeLimit(1024 * 1024)
                .setMessageSizeLimit(128 * 1024);
}
```

## 6. 检查清单

**服务端**

- [ ] 是否显式设置了 `SseEmitter` 超时（Tomcat 默认 30 秒）
- [ ] `onCompletion`、`onTimeout`、`onError` 是否都会从注册表移除
- [ ] `IOException` 时是否避免自己调用 `complete()`
- [ ] 心跳是否在 20 秒左右
- [ ] 多实例是否通过 Pub/Sub 或 Stream 分发
- [ ] 重连时是否用 `Last-Event-ID` 补缺口

**代理与负载均衡**

- [ ] `proxy_buffering off` 或 `X-Accel-Buffering: no`
- [ ] `proxy_read_timeout` 提到 1 小时以上
- [ ] `gzip off`、`Cache-Control: no-cache, no-transform`
- [ ] 对照 ALB 的 60 秒 `idle_timeout` 检查心跳间隔
- [ ] 部署时是否先关闭活跃 emitter

**客户端**

- [ ] 是 HTTP/2，或避开了每标签页 6 个连接的上限
- [ ] 标签页多时用 SharedWorker 共享连接
- [ ] 认证走 Cookie（需要请求头时用 fetch 流）
- [ ] 把 `204` 当作“停止重连”处理

## 结语

SSE 与 WebSocket 的选择不是口味问题，而是流量形状的问题。服务端只发不收时，SSE 几乎总是更便宜；需要低延迟双向时，WebSocket 才对。无论选哪种，真正的故障都来自层与层之间的默认值，而不是协议本身：缓冲开着、60 秒空闲超时、30 秒异步超时，以及不清理已关闭连接的代码。

先把这四件事对齐，后面加的功能才会按预期工作。用 SSE 推送缓存失效通知的结构，可以和 [Redis 缓存实战设计](/zh/posts/redis-cache-design/)的 Pub/Sub 一节一起读；部署期间的连接清理，可以和 [Graceful Shutdown 实战设计](/zh/posts/graceful-shutdown-design/)连着看。
