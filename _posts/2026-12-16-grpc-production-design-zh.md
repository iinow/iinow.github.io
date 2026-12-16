---
layout: post
title: "gRPC实战设计：Protobuf兼容性、HTTP/2、Deadline与Keepalive和Spring gRPC"
summary: "10个Pod扩出来了，CPU却只压在1个Pod上；把keepalive缩到10秒，又因too_many_pings被断开。梳理Protobuf兼容性、HTTP/2负载均衡、Deadline、Keepalive、重试、错误模型与Spring gRPC 1.0。"
image: /img/og/grpc-production-design-zh.png
image_alt: "gRPC实战设计：Protobuf兼容性、HTTP/2、Deadline与Keepalive和Spring gRPC"
category: 开发
lang: zh
ref: grpc-production-design
permalink: /zh/posts/grpc-production-design/
---

<dl class="facts">
  <div><dt>Keepalive</dt><dd>5分钟</dd></div>
  <div><dt>Jitter</dt><dd>±20%</dd></div>
  <div><dt>Spring gRPC</dt><dd>1.0</dd></div>
  <div><dt>grpc-java</dt><dd>1.77</dd></div>
</dl>

## “Pod扩到了10个，干活的却只有1个”

周五上午，订单服务的gRPC服务器CPU冲到90%，HPA把Pod从1个扩到了10个。10分钟后看面板，只有1号Pod是90%，其余9个都在2~3%。流量没变，Pod也全部Ready。

原因在**gRPC通道**。gRPC跑在HTTP/2上，而HTTP/2把多条RPC流复用到一条TCP连接里。客户端只开一条长连接，把所有请求都压在上面。Kubernetes的`Service`（ClusterIP）工作在L4，**只在TCP连接建立的那一刻**挑一次Pod。一条连接落到1号Pod之后，后续所有流都去1号Pod。Pod加得再多，新连接几乎不会出现，扩容就这样被架空了。

于是我们“修”了一下：把客户端keepalive降到10秒，想让连接定期断开重连。几分钟后，这个错误刷满了日志。

```
UNAVAILABLE: HTTP/2 error code: ENHANCE_YOUR_CALM
  debug data: too_many_pings
```

服务器默认会在客户端**比每5分钟一次更频繁**发送PING时，用`GOAWAY`断开连接。本想修故障的配置，制造了新的故障。

这两起事故都出在**连接层**，而不是业务代码。gRPC的默认值和HTTP/1.1的REST不一样，不了解这些默认值，生产环境就会悄悄挨打。本文按下面的顺序梳理实战基线。

1. **Protobuf schema演进与兼容性**（第1章）
2. **HTTP/2多路复用与K8s L7负载均衡**（第2章）
3. **Deadline传播与服务端取消处理**（第3章）
4. **HTTP/2 PING Keepalive与`too_many_pings`**（第4章）
5. **Transparent Retry、Retry Policy、Retry Throttling**（第5章）
6. **标准错误模型 vs Rich Error Model**（第6章）
7. **Spring gRPC 1.0实战配置**（第7章）
8. **12项实战检查清单**（第8章）

## 1. Protobuf schema演进与兼容性

gRPC API的契约就是`.proto`文件。在HTTP API里，改字段名只要服务端和客户端一起发布就完事；但在Protobuf里，**字段编号**才是线上传输格式里的身份标识，规则完全不同。字段编号一旦发出去，基本就是永久的。

### 1.1 字段编号与`reserved`

字段编号范围是1~536,870,911，其中19,000~19,999保留给Protobuf实现。每个编号都会和3位wire type一起编码成varint标签。

| 字段编号 | 标签大小 |
|---|---|
| 1~15 | 1字节 |
| 16~2047 | 2字节 |

所以常用字段放前面的编号、后加的字段放后面的编号是惯例。前15个编号用完后，每加一个字段都要多占1字节。

删除字段时，要把编号和名字留在`reserved`里。

```proto
message Order {
  reserved 7, 9 to 11;
  reserved "legacy_note";

  string id = 1;
  int64 amount = 2;
  Status status = 3;
}
```

不预留编号，将来就可能有人把它复用到新字段上，旧的序列化数据就会被按新含义误读。预留字段名，是因为JSON和TextFormat编码会原样使用字段名。名字和编号不能混写在同一句`reserved`里。

改字段编号等于**删掉旧字段再加一个新字段**。为了“让编号排列好看一点”而重排编号，是最常见的事故来源之一。

### 1.2 Wire-safe、Wire-compatible、Wire-unsafe

`protobuf.dev`的proto3指南把schema变更分成三档。

```mermaid
flowchart TD
  A["Schema变更"] --> B["Wire-safe<br/>新增字段 · 删除 + reserved<br/>新增enum值 · 移到新oneof"]
  A --> C["Wire-compatible<br/>int32 ↔ int64, string ↔ bytes<br/>只有管理好取值范围才安全"]
  A --> D["Wire-unsafe<br/>修改字段编号<br/>把字段移进已有oneof"]
```

**Wire-safe**——没有数据丢失或解析失败风险的安全变更。

- 新增字段
- 删除字段（但要把编号放进`reserved`，不能再复用）
- 给`enum`增加值（某些语言里穷举switch可能在编译期报错）
- 把单独的explicit presence字段移进**新的**`oneof`
- 把只有一个字段的`oneof`改成explicit presence字段

**Wire-compatible**——两边都能读同一段字节，但解释可能有损失，必须管理发布顺序。

| 变更 | 注意 |
|---|---|
| `int32`、`uint32`、`int64`、`uint64`、`bool`互相兼容 | 64位值按32位读时，高位会被截断 |
| `sint32` ↔ `sint64` | 只在ZigZag编码之间互通，和其他整数类型不兼容 |
| `fixed32` ↔ `sfixed32`、`fixed64` ↔ `sfixed64` | 仅限同宽度的定长编码 |
| `string` ↔ `bytes` | 仅在字节是合法UTF-8时；message ↔ `bytes`也可以 |
| singular ↔ `repeated` | 数值类型因为packed编码，一般不安全 |
| `enum` ↔ `int32`等 | 未知enum值的表示方式因语言而异 |

**Wire-unsafe**——旧数据用新schema读，或新数据用旧schema读，就会出问题。

- 修改已有字段的编号
- 把字段移进已有的`oneof`（移进**新的**`oneof`是安全的）

实战规则很简单：**对外公开的`.proto`只做wire-safe变更。** wire-compatible变更只有在能保证“写新取值范围之前，所有参与方都已部署新schema”时才做。

### 1.3 proto3的presence与`edition = "2024"`

proto3默认的标量字段是**隐式presence**。值为默认值（0、false、空字符串）时不会序列化，接收方分不清“明确传了0”还是“根本没传”。加上`optional`就变成**explicit presence**，可以用`hasXxx()`判断是否设置过。

| 类型 | 是否发送默认值 | 能否判断是否设置 | 典型用途 |
|---|---|---|---|
| implicit（proto3默认） | 否 | 不能 | 大多数标量 |
| `optional`（explicit） | 设置时发送 | `hasField()` | PATCH、可空值 |
| message类型 | 与未设置可区分 | `hasField()` | 始终有presence |
| `oneof`、`repeated`、`map` | — | 看成员/长度 | — |

proto3文档写着，推荐`optional`是为了“与proto2和Editions最大程度兼容”。需要区分“0”和“未设置”的字段，就该用`optional`。

新版Protobuf用**`edition = "2024"`**（Protobuf Editions）代替`syntax`。截至2026年12月，最新发布的edition是2024；edition按文件、message、字段设置`features.field_presence = EXPLICIT`这类特性默认值。Editions不改变原有的二进制线上格式。新`.proto`可以在`proto3`和`edition = "2024"`之间定一个团队标准，旧文件则适合用`prototiller`之类的工具逐步迁移。

## 2. HTTP/2多路复用与K8s L7负载均衡

### 2.1 为什么L4 `Service`让扩容失效

在HTTP/1.1里，客户端通常一个请求用一条连接（keep-alive会复用，但并发请求仍是按连接算），再维护一个连接池同时用多条连接。池里连接一多，L4负载均衡器把每条连接分给不同Pod，负载大致就均匀了。

HTTP/2不一样。它**在一条TCP连接里同时多路复用几十到几百条流**。gRPC通道守住这一条连接，把所有RPC都放上去。Kubernetes的`Service`（ClusterIP）是靠kube-proxy生成的iptables、IPVS或nftables规则做一次DNAT的L4设施，这个选择**只在TCP连接建立时发生一次**。连接跟踪（conntrack）会把这条连接一直送到同一个Pod。

```mermaid
sequenceDiagram
  participant C as gRPC客户端
  participant S as Service (L4)
  participant P1 as Pod 1
  participant P2 as Pod 2
  C->>S: 建立TCP连接 (HTTP/2)
  S->>P1: 建连时DNAT到Pod 1
  C->>P1: 流1..N全部发往Pod 1
  Note over P1: CPU 90%
  Note over P2: 空闲
  P1-->>C: GOAWAY (连接寿命到期)
  C->>S: 新的TCP连接
  S->>P2: 这次轮到Pod 2
```

Pod加了，已有客户端并不知道新Pod的存在。只有新连接建立时才会随机挑到新Pod；而自动伸缩之所以扩容，正是因为旧Pod忙——到那时往往已经晚了。

### 2.2 方案一：在L7代理里按流分发

最常见的解法是在gRPC前面放一个懂HTTP/2的L7代理。

- **Envoy**——以HTTP/2流为单位向上游集群分发。Istio的sidecar和网关、Envoy Gateway都走这条路。
- **Istio**——sidecar Envoy接收出站gRPC连接，按endpoint把流分散出去。
- **Cilium**——基于eBPF的L7策略加Envoy联动，按服务粒度处理集群内的gRPC流量。

好处是不用改客户端代码。客户端依旧只认一个`服务:端口`。

代价也很明确。

- **多了一跳。** 往返延迟多一段，尾延迟可能被拉长。
- **TLS终止成本**转移到代理上；如果是端到端mTLS，就要终止两次。
- **代理必须正确支持HTTP/2。** 一旦降级成HTTP/1.1，多路复用就没了，keepalive的PING也只能到代理为止。
- 多了一个要运维的东西（升级、资源、故障隔离）。

### 2.3 方案二：Headless Service + 客户端负载均衡

Kubernetes里有`clusterIP: None`的**Headless Service**。它的DNS返回的不是一个虚拟IP，而是**就绪Pod的IP列表**。

```yaml
apiVersion: v1
kind: Service
metadata:
  name: order-service
spec:
  clusterIP: None
  selector:
    app: order-service
  ports:
    - name: grpc
      port: 9090
```

gRPC客户端会定期重新解析这个DNS刷新地址列表，并把请求按**RPC**而不是按连接分给Pod。grpc-java的话，把通道的target设成`dns:///order-service.default.svc.cluster.local:9090`，负载均衡策略设成`round_robin`。Spring gRPC通道的`default-load-balancing-policy`默认值就是`round_robin`。

更进阶的配置是**xDS**：gRPC客户端从xDS控制面获取endpoint、权重、熔断等策略，自己在本地做负载均衡。这就是不用服务网格、只靠客户端实现L7级别控制的“proxyless gRPC”。

两种方案对比如下。

| 维度 | L7代理（Envoy、Istio、Cilium） | Headless + 客户端LB |
|---|---|---|
| 客户端改动 | 无 | 改target地址和LB策略 |
| 额外跳数与延迟 | 有 | 无 |
| TLS | 代理处终止或再终止 | 保持端到端 |
| 细粒度策略 | 路由、重试、熔断在代理里做 | 没有xDS就只有客户端配置 |
| 运维负担 | 代理和控制面 | 需要理解DNS TTL和重解析行为 |
| 适用场景 | 多语言客户端、策略集中管理 | 同一套技术栈和语言、对延迟敏感 |

无论哪条路，都要确认**Service DNS的TTL和客户端的重解析周期**。JVM的DNS缓存（`networkaddress.cache.ttl`）和gRPC解析器的重解析对不上，Pod死了之后客户端还会往旧地址发好久。要结合健康检查和Readiness一起看，可以参考[Kubernetes Probe与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/)。

### 2.4 服务端连接寿命管理：`MAX_CONNECTION_AGE`

不管用不用客户端负载均衡，在服务端定期轮换连接都有好处。gRPC服务器用两个选项控制连接寿命。

- `MAX_CONNECTION_AGE`——连接最长能活多久（默认无限）
- `MAX_CONNECTION_AGE_GRACE`——到期后等待进行中RPC结束的宽限时间（默认无限）

到达`MAX_CONNECTION_AGE`时，服务器给客户端发`GOAWAY`：“别再开新流了，进行中的会在宽限时间内结束。”客户端会新建连接，新连接经过L4 `Service`时可能被分到别的Pod。它同时也是一个安全阀，能切断某个Pod握得过久的连接。

```java
NettyServerBuilder.forPort(9090)
    .maxConnectionAge(30, TimeUnit.MINUTES)
    .maxConnectionAgeGrace(5, TimeUnit.MINUTES);
```

在Spring gRPC里，对应的值是`spring.grpc.server.keep-alive.max-age`和`max-age-grace`（或`ServerBuilderCustomizer`）。和优雅停机重叠的部分，见[优雅停机实战设计](/zh/posts/graceful-shutdown-design/)。

## 3. Deadline传播与服务端取消处理

### 3.1 绝对时刻的deadline，跨跳时换算成timeout

gRPC的deadline是一个**绝对时刻**：“过了这个点，客户端就不等了”。服务器之间的时钟可能有偏差，所以gRPC跨跳传播时不会原样传deadline，而是换算成**剩余时间（timeout）**。比如客户端给2秒deadline，第一个服务器花了0.5秒再调下一个服务，下游收到的是1.5秒timeout。已经流逝的时间被扣掉了，因此不受服务器之间clock skew的影响。

```mermaid
sequenceDiagram
  participant C as 客户端
  participant A as 订单服务
  participant B as 支付服务
  C->>A: RPC (deadline 2秒)
  Note over A: 过0.5秒后调用支付服务
  A->>B: RPC (换算成timeout 1.5秒传播)
  Note over B: 剩余预算1.5秒
  C--xA: DEADLINE_EXCEEDED
  A--xB: 传播CANCELLED
```

Java和Go默认开启这种传播，C++等实现要显式打开。自己实现的话，可以从`Context.current().getDeadline()`（grpc-java）取出剩余时间，挂到下一次调用上。

### 3.2 默认值是无限制

不设deadline，gRPC就**没有默认deadline**。客户端可以几乎永远等下去，服务器也会继续处理客户端早已离开的请求。官方文档说得很直接：根据网络延迟和服务端处理时间估一个值，用压测验证，然后**客户端必须显式设置**。

```java
OrderReply reply = stub.withDeadlineAfter(2, TimeUnit.SECONDS)
    .createOrder(request);
```

Spring gRPC的通道配置里有`default-deadline`，可以给整个通道设默认deadline。但“所有RPC用同一个deadline”通常是错的。快的查询2秒、慢的批处理式调用30秒，要**按方法和用途给不同预算**，并且分层切分，保证下游不超过上游的预算（[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)）。

到期后，两边的状态不一样。

- 客户端：`DEADLINE_EXCEEDED`
- 服务端：调用被取消，按`CANCELLED`处理

### 3.3 服务端要“检查”取消才会停

这里有个重要的坑。deadline一过，服务端会自动取消RPC，但**不会强制停掉应用已经启动的工作**。handler里正在跑的循环、查询、外部调用，得由开发者检查取消状态并主动退出。

```java
public void createOrder(OrderRequest req, StreamObserver<OrderReply> resp) {
    Context ctx = Context.current();
    for (OrderLine line : req.getLinesList()) {
        if (ctx.isCancelled()) {
            return;  // 客户端已经走了，不再继续处理
        }
        inventory.reserve(line);
    }
    ...
}
```

在grpc-java里可以定期检查`Context.current().isCancelled()`，或用`Context.current().addListener(...)`接收取消事件；Go里则检查`ctx.Done()`和`ctx.Err()`。对于长时间的流式RPC还要记住：deadline是对**整条流**生效的。30分钟的流不设deadline就一直活着直到连接断开；设了deadline就会在那个时刻整条流被切断。流式接口最好再配上心跳或断点续传的设计。长连接的这类超时问题，和[SSE vs WebSocket实战设计](/zh/posts/sse-vs-websocket-realtime-design/)里讲的代理空闲超时是同一个道理。

## 4. HTTP/2 PING Keepalive与`too_many_pings`防御

### 4.1 HTTP/2 PING与gRPC keepalive默认值

HTTP/2有`PING`帧，可以在没有数据传输时检查连接是否还活着。gRPC的keepalive就是定期发这个PING，在超时时间内没收到ACK就断开连接。它用来在代理或NAT清理空闲连接之前，先发现“已经死掉的连接”。

官方文档（`grpc.io/docs/guides/keepalive/`）给出的默认值如下。

| 选项 | 客户端默认值 | 服务端默认值 |
|---|---|---|
| `KEEPALIVE_TIME` | `INT_MAX`（禁用） | 7,200,000ms（2小时） |
| `KEEPALIVE_TIMEOUT` | 20,000ms（20秒） | 20,000ms（20秒） |
| `KEEPALIVE_WITHOUT_CALLS` | false | — |
| `PERMIT_KEEPALIVE_WITHOUT_CALLS` | — | false |
| `PERMIT_KEEPALIVE_TIME` | — | 300,000ms（5分钟） |
| `MAX_CONNECTION_IDLE` | — | `INT_MAX`（无限） |
| `MAX_CONNECTION_AGE` | — | `INT_MAX`（无限） |
| `MAX_CONNECTION_AGE_GRACE` | — | `INT_MAX`（无限） |

也就是说默认情况下：**客户端不发PING，服务端每2小时发一次PING，而客户端如果比5分钟更频繁地发PING，就会被掐断。**

### 4.2 `too_many_pings`是服务端的防线

服务端并不会来者不拒地回PING。如果没有发送数据或头部帧，而客户端发送PING的间隔短于`PERMIT_KEEPALIVE_TIME`（默认5分钟），或者在没有活跃流时发PING（`PERMIT_KEEPALIVE_WITHOUT_CALLS=false`），gRPC服务器就会断开这条连接。断开时发的帧是`GOAWAY`，HTTP/2错误码是`ENHANCE_YOUR_CALM`，调试数据是`too_many_pings`。

```mermaid
sequenceDiagram
  participant C as 客户端
  participant S as 服务端
  C->>S: PING (无调用，每10秒一次)
  Note over S: PERMIT_KEEPALIVE_TIME 默认5分钟
  S--xC: GOAWAY ENHANCE_YOUR_CALM too_many_pings
  Note over C: 表现为UNAVAILABLE
```

客户端看到的是这样。

```
UNAVAILABLE: HTTP/2 error code: ENHANCE_YOUR_CALM
  debug data: too_many_pings
```

这个出了名的错误，与其说“服务端有问题”，不如说**客户端配置超过了服务端的允许值**。官方文档为了防止DDoS，警告不要开启无调用的keepalive，也不要把客户端keepalive设得远低于1分钟。这和[SSE vs WebSocket实战设计](/zh/posts/sse-vs-websocket-realtime-design/)里“心跳间隔要短于代理空闲超时”的建议很像，但在gRPC里必须**先看服务端允许的间隔**。

### 4.3 现实中的keepalive配置

| 场景 | 客户端 | 服务端 |
|---|---|---|
| 保持默认 | keepalive禁用 | 不变 |
| 在空闲超时60秒的LB/NAT后面 | `keepAliveTime` 30~60秒，`keepAliveTimeout` 10~20秒 | 把`permitTime`降到更短，或明确允许`permitWithoutCalls` |
| 长时间流式 | 有活跃流时keepalive效果更好 | 缩短服务端`time`（2小时）定期轮换 |
| 避免无谓地保活连接 | 保持`keepAliveWithoutCalls=false` | 用`maxIdle`清理空闲连接 |

```yaml
spring:
  grpc:
    server:
      keep-alive:
        time: 2h          # 服务端PING间隔（默认2小时）
        timeout: 20s
        permit-time: 30s  # 本服务端允许的客户端最小PING间隔
        permit-without-calls: true
        max-age: 30m
        max-age-grace: 5m
    client:
      channels:
        order-service:
          address: dns:///order-service.default.svc.cluster.local:9090
          enable-keep-alive: true
          keep-alive-time: 30s
          keep-alive-timeout: 10s
          keep-alive-without-calls: true
```

关键在于**两个值成对调整**。客户端`keep-alive-time`降到30秒，服务端`permit-time`也得降到30秒或更低。服务端还是默认5分钟、只改客户端30秒，4.2节的`too_many_pings`就会原样复现。反过来，只调低服务端`permit-time`却不写进文档，别的客户端团队以后还会踩同一个坑。

grpc-java的写法如下。

```java
ManagedChannelBuilder.forTarget("dns:///order-service:9090")
    .keepAliveTime(30, TimeUnit.SECONDS)
    .keepAliveTimeout(10, TimeUnit.SECONDS)
    .keepAliveWithoutCalls(true)
    .build();

NettyServerBuilder.forPort(9090)
    .permitKeepAliveTime(30, TimeUnit.SECONDS)
    .permitKeepAliveWithoutCalls(true);
```

## 5. Transparent Retry、Retry Policy、Retry Throttling

### 5.1 Transparent Retry不配策略也开着

gRPC的重试默认启用，但**没有默认重试策略**。即使没有策略，针对底层竞态也会做透明重试（Transparent Retry）。按官方文档（`grpc.io/docs/guides/retry/`），有两种情况。

- RPC从未离开客户端：**无限次**透明重试
- RPC到达了服务端gRPC库，但应用逻辑没看到：**一次**透明重试

第二种会增加网络负载，文档专门提醒要了解这一点。透明重试只在“gRPC能确定服务端没有处理”时才会发生。反过来，只要服务端应用有可能处理过，不配置策略就不会重试。

### 5.2 Retry Policy——只在收到响应头之前

重试策略写在service config的JSON里，可以按方法指定。

```json
{
  "methodConfig": [{
    "name": [{ "service": "order.OrderService" }],
    "retryPolicy": {
      "maxAttempts": 4,
      "initialBackoff": "0.1s",
      "maxBackoff": "1s",
      "backoffMultiplier": 2,
      "retryableStatusCodes": ["UNAVAILABLE"]
    }
  }]
}
```

- `maxAttempts`是**包含首次尝试在内的总次数**。4就是再重试3次。
- 退避会自动加上±20%的抖动。`initialBackoff`为100ms时，第一次等待是80~120ms之间的随机值。
- **一收到响应头，RPC就提交了**，之后不再重试。不管服务端回了什么头，那一刻就视为“已处理”。
- `retryableStatusCodes`里**只放幂等重试安全的码**。`UNAVAILABLE`最典型；`RESOURCE_EXHAUSTED`只在有`RetryInfo`或退避策略时谨慎加入。`INVALID_ARGUMENT`、`PERMISSION_DENIED`这类重试结果也不会变的码不要放。

重试跑在原来的deadline预算里。首次用了1.9秒、deadline是2秒，第二次剩下0.1秒也干不成什么。加重试策略时，要**把总延迟预算和尝试次数一起算**。和熔断器的配合见[熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)。

### 5.3 Retry Throttling——防止重试风暴

服务端过载时，重试最危险。gRPC客户端可以按服务端统计令牌来限制重试。

```json
"retryThrottling": {
  "maxTokens": 10,
  "tokenRatio": 0.1
}
```

- 每个服务端的`token_count`初始为`maxTokens`
- 失败的RPC让令牌减1
- 成功的RPC让令牌增加`tokenRatio`
- `token_count`掉到`maxTokens`一半以下时，暂停重试直到恢复

以`maxTokens: 10`、`tokenRatio: 0.1`为例，连败10次就停止重试，要再成功50次才恢复。具体数字要结合服务端的错误率和流量形态来定，值越小越保守。

## 6. 标准错误模型 vs Rich Error Model

### 6.1 17个标准状态码与网络失败

gRPC的标准错误就是一个状态码加一条可选消息。所有语言库都支持，也不依赖数据格式（是不是Protobuf都行）。状态码含`OK`共17个。

| 状态码 | 含义 |
|---|---|
| `OK` (0) | 成功 |
| `CANCELLED` | 客户端取消 |
| `UNKNOWN` | 未知错误（服务端异常等） |
| `INVALID_ARGUMENT` | 请求参数不合法 |
| `DEADLINE_EXCEEDED` | deadline到期 |
| `NOT_FOUND` | 目标不存在 |
| `ALREADY_EXISTS` | 已存在 |
| `PERMISSION_DENIED` | 无权限 |
| `RESOURCE_EXHAUSTED` | 配额或流控上限 |
| `FAILED_PRECONDITION` | 当前状态无法执行 |
| `ABORTED` | 并发冲突、事务中止 |
| `OUT_OF_RANGE` | 超出范围 |
| `UNIMPLEMENTED` | 服务端未实现 |
| `INTERNAL` | 服务端内部错误 |
| `UNAVAILABLE` | 暂时不可用、停机中 |
| `DATA_LOSS` | 数据丢失且无法恢复 |
| `UNAUTHENTICATED` | 认证失败 |

按文档的标准，网络失败分成两类。

- deadline到期前什么都没发出去，或者发了一部分但**到deadline都没检测到其他失败**：`DEADLINE_EXCEEDED`
- 请求元数据这类**部分数据已经发出之后连接断开**：`UNAVAILABLE`

同样是“没有响应”，请求走到哪一步决定了状态码不同，所以重试判断要把两者区分开。`DEADLINE_EXCEEDED`说明时间已经用光，大多数情况下重试也没有预算了。

### 6.2 Rich Error Model——`google.rpc.Status`

只靠一个状态码和一条消息，很难说清“哪个字段错在哪”。用Protobuf的话，可以用Google的Rich Error Model：在`google.rpc.Status`的`details`里放`Any`包裹的消息，作为**trailer元数据（`grpc-status-details-bin`）**发送。

| 消息 | 用途 |
|---|---|
| `BadRequest` | 按字段的违规信息（`fieldViolations`） |
| `ErrorInfo` | 机器可读的`reason`、`domain`、`metadata` |
| `RetryInfo` | 重试前需要等待的时间（`retryDelay`） |
| `QuotaFailure` | 配额违规详情 |
| `DebugInfo` | 调试详情、堆栈 |
| `LocalizedMessage` | 按语言地区的消息 |
| `Help` | 帮助链接 |

```java
com.google.rpc.Status status = com.google.rpc.Status.newBuilder()
    .setCode(io.grpc.Status.Code.INVALID_ARGUMENT.value())
    .setMessage("order amount is invalid")
    .addDetails(Any.pack(BadRequest.newBuilder()
        .addFieldViolations(BadRequest.FieldViolation.newBuilder()
            .setField("amount")
            .setDescription("must be greater than zero")
            .build())
        .build()))
    .build();

responseObserver.onError(StatusProto.toStatusRuntimeException(status));
```

客户端用`StatusProto.fromThrowable(t)`拿到`com.google.rpc.Status`，再用`is(BadRequest.class)`之类的方法解包`details`。

### 6.3 Rich Error Model的取舍

官方文档提醒，采用扩展错误模型时要注意以下几点。

- **各语言支持不一**——C++、Go、Java、Python、Ruby支持，但Node.js、grpc-web还在issue阶段，grpc-core（C）压根没打算支持。会出现“收了详情却读不了”的客户端。
- **代理和日志看不到**——现有的HTTP代理、日志器、标准HTTP请求处理器看不到trailer里的详情。要统计“这类错误有多少条”，只能依赖状态码。
- **HTTP/2头部压缩效率下降**——trailer里每次都带不同的详情，HPACK缓存未命中会变多，还会影响头部阻塞（head-of-line blocking）。
- **头部大小上限**——详情一大就可能超过max headers size上限，**连原来的状态码都丢掉。**

实战标准是这样：**控制流和重试判断看标准状态码**，详情只在**给人看、或者客户端要按字段显示表单错误时**才小量附带。它的角色像Spring MVC里的[RFC 9457 Problem Details](/zh/posts/spring-boot-error-handling-problem-details/)，但gRPC的详情是放在trailer里的二进制元数据，多了头部上限和可见性这两重约束。

## 7. Spring gRPC 1.0实战配置

### 7.1 版本与依赖

Spring gRPC `1.0.0`于2025年12月4日GA。它支持Spring Boot 4 / Spring Framework 7，接纳Java 25（LTS）同时保留Java 17基线，并采用基于JSpecify的null安全。该BOM管理的版本是`io.grpc:grpc-bom` 1.77.0、`protobuf-java` 4.33.1。

```groovy
dependencies {
    implementation platform("org.springframework.grpc:spring-grpc-dependencies:1.0.0")
    implementation "org.springframework.grpc:spring-grpc-spring-boot-starter"
}
```

有一个要注意的地方。`org.springframework.grpc:spring-grpc-spring-boot-starter`**在1.0发布的同时就被标记为deprecated**。自动配置原本计划进Spring Boot 4.0，因排期推迟留在了Spring gRPC里；官方公告说会在1.1.0（Spring Boot 4.1）迁到Spring Boot。实际上截至2026年12月最新是`1.1.2`，从1.1线开始这个starter坐标已经不再发布。对用1.0的项目来说，deprecated只是“马上要搬家”的预告，眼下不痛不痒，但升级计划里要算进去。

### 7.2 服务端

注册一个以上的`BindableService` bean就能起服务端。最简单的是在继承生成的`ImplBase`的类上加`@Service`。

```java
@Service
class OrderGrpcService extends OrderServiceGrpc.OrderServiceImplBase {
    @Override
    public void createOrder(OrderRequest request, StreamObserver<OrderReply> responseObserver) {
        ...
    }
}
```

默认端口是**9090**。把`io.grpc:grpc-services`加到classpath，gRPC Health（以及Reflection）会自动配置。有至少一个`BindableService`时服务端gRPC Health默认开启，没有的话要显式设置`spring.grpc.server.health.enabled=true`。健康状态用`HealthStatusManager` bean更新。

调整服务端用`ServerBuilderCustomizer`或Spring gRPC属性，比如`spring.grpc.server.port`、`keep-alive.time`、`permit-time`、`max-age`、`shutdown-grace-period`（默认30秒）。异常可以用`GrpcExceptionHandler` bean统一处理。

### 7.3 客户端

客户端用`GrpcChannelFactory`创建通道，或用`@ImportGrpcClients`自动生成stub bean。Spring Boot应用默认的扫描范围已经一样，不改属性的话不必加这个注解。

通道按名字配置。

```yaml
spring:
  grpc:
    client:
      channels:
        order-service:
          address: dns:///order-service.default.svc.cluster.local:9090
          default-load-balancing-policy: round_robin
          default-deadline: 2s
          enable-keep-alive: true
          keep-alive-time: 30s
          keep-alive-timeout: 10s
      default-channel:
        address: localhost:9090
```

`spring.grpc.client.channels.<name>.address`是地址，没给名字时用的默认通道是`spring.grpc.client.default-channel.*`。重试、service config这类不好用属性表达的，用`GrpcChannelBuilderCustomizer`设置。

```java
@Bean
@Order(100)
<T extends ManagedChannelBuilder<T>> GrpcChannelBuilderCustomizer<T> retryAndKeepalive() {
    return (name, builder) -> builder
        .enableRetry()
        .keepAliveTime(30, TimeUnit.SECONDS)
        .keepAliveTimeout(10, TimeUnit.SECONDS)
        .keepAliveWithoutCalls(true);
}
```

**有一个坑。** 官方参考文档警告不要在customizer里调用`builder.build()`。通道的创建和`build()`由通道工厂负责，自己调会留下孤儿通道。同理，`builder.intercept(...)`也建议改用拦截器bean（`@GlobalClientInterceptor`）或`ChannelBuilderOptions`。

### 7.4 测试——`spring-grpc-test`与in-process服务器

gRPC服务端测试可以不开网络端口，直接在应用内让服务端和客户端对话。加上`spring-grpc-test`，`@SpringBootTest`里gRPC服务器会以in-process方式启动，通过`GrpcChannelFactory`创建的客户端就会连上它。

```java
@SpringBootTest
@AutoConfigureInProcessTransport
class OrderGrpcTest {
    @Autowired
    OrderServiceGrpc.OrderServiceBlockingStub stub;
    ...
}
```

通道target为`in-process:<name>`时使用`InProcessGrpcServerFactory`（以及in-process通道工厂）。需要`io.grpc:grpc-inprocess`依赖，Spring gRPC会和常规的Netty服务器工厂一起自动配置in-process工厂。除了测试，它也能用于同一JVM内的模块间通信。

## 8. 实战检查清单

- [ ] 在`.proto`里删字段时，编号和名字是否留在`reserved`里？有没有复用编号的历史？
- [ ] 对外公开的`.proto`是否只做wire-safe变更？`int32`→`int64`这类兼容变更有没有管理发布顺序？
- [ ] “必须区分0和未设置”的字段是否加了`optional`？有没有随手改JSON里暴露的字段名？
- [ ] K8s里的gRPC `Service`是不是还是纯L4 ClusterIP？有没有用L7代理或Headless Service加客户端LB？
- [ ] 是否用服务端`keep-alive.max-age`、`max-age-grace`定期轮换连接？
- [ ] 客户端是否每个RPC都有deadline，并且传播时不超过上一层的deadline？
- [ ] 服务端handler是否检查`Context.current().isCancelled()`（或`ctx.Done()`），取消时停止工作？
- [ ] 客户端keepalive间隔是否不小于服务端`permitTime`（默认5分钟），或者把服务端`permitTime`调低成对匹配？
- [ ] 开了`keepAliveWithoutCalls`的话，服务端是否也允许了`permitWithoutCalls`？
- [ ] 重试策略里是否只放了幂等安全的状态码？有没有用`retryThrottling`防止风暴？
- [ ] 错误详情是否保持精简，重试和监控判断是否基于标准状态码？
- [ ] 是否确认了Spring gRPC starter版本，并且没在`GrpcChannelBuilderCustomizer`里调用`.build()`？

## 结语

开头的事故始于两个默认值。**HTTP/2把全部RPC塞进一条连接，而K8s的L4 Service一条连接只挑一次。** 还有，服务端会**用断开连接来拦下比5分钟更频繁的PING**。这些和业务逻辑毫不相干，但不知道它们，救火反而会越烧越旺。

把gRPC实战设计压缩成一句话。

1. **schema是契约。** 字段编号不复用，删除用`reserved`封住。
2. **要分流的是流，不是连接。** L7代理，或Headless加客户端LB，再加`MAX_CONNECTION_AGE`。
3. **Deadline每个客户端都要有，每跳按剩余时间传。** 服务端要检查取消才会停。
4. **Keepalive和服务端成对配。** `too_many_pings`就是客户端配置错误的名字。
5. **重试要带策略、抖动和限流。** 而在Spring gRPC 1.0里，这些都用属性和通道customizer层层叠起来配置。

延伸阅读：[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)、[熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)、[Kubernetes Probe与资源限制实战设计](/zh/posts/k8s-probes-and-resources-design/)、[SSE vs WebSocket实战设计](/zh/posts/sse-vs-websocket-realtime-design/)、[Spring Boot异常处理与RFC 9457 Problem Details](/zh/posts/spring-boot-error-handling-problem-details/)。
