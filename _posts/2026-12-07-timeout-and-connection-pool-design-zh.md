---
layout: post
title: "超时与连接池实战设计：防止级联故障的分层超时与HikariCP调优"
summary: "超时不是在一个地方设一下就够了。一条慢查询占住 200 个 Tomcat 工作线程，后面的请求就全变成 504。这篇文章从负载均衡到 PostgreSQL 的 statement_timeout 逐层安排时间预算，并用算术而不是感觉来确定 HikariCP 的连接池大小。"
image: /img/og/timeout-and-connection-pool-design-zh.png
image_alt: "超时与连接池实战设计：防止级联故障的分层超时与HikariCP调优"
category: 开发
lang: zh
ref: timeout-and-connection-pool-design
permalink: /zh/posts/timeout-and-connection-pool-design/
---

<dl class="facts">
  <div><dt>Tomcat 工作线程</dt><dd>200<small> 个</small></dd></div>
  <div><dt>HikariCP connectionTimeout</dt><dd>30<small> 秒</small></dd></div>
  <div><dt>pgJDBC socketTimeout</dt><dd>0<small> 无限制</small></dd></div>
  <div><dt>合理的连接池大小</dt><dd>≈ 2×<small> 物理核数</small></dd></div>
</dl>

## “超时明明设了，为什么还是 504？”

周五下午，订单 API 的 p99 从 300 毫秒跳到 12 秒。监控面板上堆满 `504 Gateway Timeout`，应用日志里却什么都没有。原因只是一条缺索引的查询语句。它跑了 10 秒，而在这 10 秒里，握着那条连接的 Tomcat 工作线程什么都做不了。

常见的应对是给 `RestClient` 加 read timeout。但那条语句是数据库查询，不是外部 HTTP 调用。**超时不是一个“挂在哪个客户端上”的问题，而是“放在哪一层”的问题。** 一个请求依次经过负载均衡、代理、Tomcat、控制器、HTTP 客户端、连接池、JDBC 驱动和 PostgreSQL。任何一层愿意无限等待，这一层就会成为瓶颈，它上面所有层的超时都会失去意义。

这篇文章自上而下走一遍这条链路：先看开箱即错的默认值，再从外到内安排逐层收缩的时间预算，最后用算术算出 HikariCP 的连接池大小。

先看全貌。图中每个方框里的数字就是本文通篇使用的示例预算。

```mermaid
flowchart TB
  LB["外部负载均衡 / API 网关<br/>30 秒 — 最后一道安全网"]
  LB --> NG["Nginx / Ingress<br/>proxy_read_timeout 默认 60 秒"]
  NG --> TM["内嵌 Tomcat<br/>200 个工作线程 · connection-timeout 60 秒<br/>等待的是请求行，不是控制器执行时间"]
  TM --> CT["控制器<br/>本次请求的预算 5 秒"]
  CT --> HTTP["RestClient<br/>connect 500ms · read 1500ms<br/>重试一次"]
  CT --> HK["HikariCP<br/>connectionTimeout 2 秒"]
  HK --> PG["pgJDBC → PostgreSQL<br/>socketTimeout 5 秒 · statement_timeout 1 秒<br/>lock_timeout 300ms · transaction_timeout 3 秒"]
```

两条原则几乎能覆盖全部情况。

- **内层超时必须短于外层。** 内层更长时，外层会先放弃，而内层还在为一个没人等的请求继续干活。
- **等待时间总会在某处堆积。** 线程、连接、队列，总有一个会填满，而填满的那个就是下一个请求的阻塞点。

## 1. 什么都不配置时的默认值

新建一个 Spring Boot 项目、什么都不设，生效的就是下面这些值。问题在于其中相当一部分是“无限”或者“比预算还长”。

| 层级 | 配置 | 默认值 | 本文的起点值 | 触发时的表现 |
|---|---|---|---|---|
| 外部负载均衡 / API 网关 | 响应超时 | 30~60 秒，因产品而异 | 30 秒（最后兜底） | 504，用户早就走了 |
| Nginx / Ingress | `proxy_read_timeout` | 60 秒 | 不长于负载均衡 | 504，应用日志一片空白 |
| 内嵌 Tomcat | `server.tomcat.threads.max` | 200 | 用利特尔法则估算 | 工作线程耗尽，请求排队 |
| 内嵌 Tomcat | `server.tomcat.connection-timeout` | 60 秒（连接器默认） | 20 秒 | 慢客户端长期占着连接 |
| Spring MVC（同步） | 请求处理超时 | 无 | 由服务层预算管理 | 线程永久阻塞 |
| Spring HTTP 客户端 | `spring.http.clients.read-timeout` | 未配置 → 库默认（通常是无限） | 1.5 秒 | 线程无限等待对端响应 |
| HikariCP | `connectionTimeout` | 30 秒 | 2 秒 | 在池里等 30 秒，而负载均衡早已返回 504 |
| HikariCP | `leakDetectionThreshold` | 0（关闭） | 5000ms | 未归还的连接悄悄堆积 |
| pgJDBC | `socketTimeout` | 0（无限） | 5 秒 | socket 卡在僵尸查询上 |
| pgJDBC | `connectTimeout` | 10 秒 | 2 秒 | 网络中断时阻塞 10 秒 |
| PostgreSQL | `statement_timeout` | 0（关闭） | 1 秒 | 慢查询在服务器上继续跑 |
| PostgreSQL | `lock_timeout` | 0（关闭） | 300ms | 等锁一直等到 statement_timeout |
| PostgreSQL | `idle_in_transaction_session_timeout` | 0（关闭） | 30~60 秒 | 事务开着却没人发查询 |
| PostgreSQL | `transaction_timeout`（17+） | 0（关闭） | 比 statement_timeout 更长 | 事务无限延长 |

真正该让人警惕的是数据库那几行：**这些超时全是 0。** PostgreSQL 什么都不切断。客户端早就放弃了，服务器还在跑那条查询，占着 CPU 和 I/O，把下一个请求也拖慢。没有设超时的系统不是“不会失败”，而是**一边变慢一边持续付出成本**。

### 1.1 Tomcat 的 connection-timeout 不是控制器超时

这是被误解最多的配置。`server.tomcat.connection-timeout` 是**建立 TCP 连接之后，等待请求行**（`GET /orders HTTP/1.1`）到达的时间。它和控制器能执行多久毫无关系。

另外还有一个流传很广的错误数字。很多文章说“内嵌 Tomcat 的默认值是 20 秒”，准确情况是这样：

- Tomcat 连接器的 `connectionTimeout` 默认值是 **60 秒（60000ms）**。
- Tomcat 发行版自带的 `server.xml` 把它设成 **20 秒**，所以独立部署的 Tomcat 用起来像是 20 秒。
- Spring Boot 的 `server.tomcat.connection-timeout` **默认是空的**。内嵌 Tomcat 不读发行版的 `server.xml`，于是最终生效的是连接器默认的 **60 秒**。

也就是说，一个什么都没配置的 Spring Boot 应用，可以把一个慢客户端攥上 60 秒。最好显式写出来。

```yaml
server:
  tomcat:
    connection-timeout: 20s   # 只限制请求行到达的等待，和控制器执行无关
```

更重要的是，这个值**并不限制请求处理时间**。控制器卡在没有超时的数据库调用里，工作线程就一直被占着。200 个工作线程的话，前 200 个请求只是干等，第 201 个开始溢进 Tomcat 的 `accept-count` 队列（默认 100）。队列也满了就落到操作系统 backlog，再满就直接拒绝连接。

用利特尔法则感受一下。

```text
吞吐量 = 工作线程数 ÷ 请求耗时
200 个线程 ÷ 0.2 秒 = 1,000 rps   （正常）
200 个线程 ÷ 10 秒  =    20 rps   （混进一条慢查询）
```

同一台服务器因为一条语句从 1,000 rps 掉到 20 rps。这时把线程加到 400，就是让 400 个请求同时冲向数据库，池等待变长，数据库更慢。**加线程只是把瓶颈挪个位置，并不会消掉它。**

### 1.2 Spring HTTP 客户端在 4.0 改了名字

对外调用同样默认不设上限。JDK 的 `HttpClient` 不指定 read timeout 就会无限等待响应，Apache HttpClient 的 socket timeout 默认也是 0（无限）。Spring Boot 不会替你补上。

Spring Boot 4.0 重新整理了全局配置名：

| 版本 | 全局配置 |
|---|---|
| 3.4 ~ 3.5 | `spring.http.client.connect-timeout`、`spring.http.client.read-timeout` |
| 4.0 及以上 | `spring.http.clients.connect-timeout`、`spring.http.clients.read-timeout` |

4.0 里旧名字已废弃，由 `spring.http.clients.*` 取代。想按服务分组建不同值，可以用 HTTP Service 接口的 `spring.http.serviceclient.<分组>.connect-timeout` 覆盖。

```yaml
spring:
  http:
    clients:
      connect-timeout: 500ms
      read-timeout: 1500ms
```

自己构造客户端时传入 `HttpClientSettings`（Spring Boot 3.5 起可用）。

```java
import java.time.Duration;
import org.springframework.boot.http.client.ClientHttpRequestFactoryBuilder;
import org.springframework.boot.http.client.HttpClientSettings;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.client.RestClient;

@Configuration
class HttpClientConfig {

    @Bean
    RestClient inventoryClient(RestClient.Builder builder) {
        return builder
                .baseUrl("https://inventory.internal")
                .requestFactory(ClientHttpRequestFactoryBuilder.detect()
                        .build(HttpClientSettings.defaults()
                                .withTimeouts(Duration.ofMillis(500), Duration.ofMillis(1500))))
                .build();
    }
}
```

`ClientHttpRequestFactoryBuilder.detect()` 按下面的顺序挑选 classpath 上第一个可用实现：Apache HttpClient → Jetty → Reactor Netty → JDK `HttpClient` → `SimpleClientHttpRequestFactory`。不管选到哪个，`HttpClientSettings` 的含义都一样。建议在启动日志里确认一次实际选中的 factory，能省掉“换了库之后超时悄悄失效”的一个下午。

### 1.3 HikariCP 的 30 秒不是预算，是警报

HikariCP 的 `connectionTimeout` 默认 **30 秒**（最小 250ms）。它表示从池里借连接要等多久。

麻烦在于 30 秒往往和外部负载均衡的超时相同。当慢查询把池占满时，过程是这样的：

1. 请求进来，要一个连接。
2. 池里没有空闲，等 30 秒。
3. 30 秒后抛出 `SQLTransientConnectionException`。
4. 可这个请求的客户端在第 30 秒已经收到 504 走人了。

结果就是**花了 30 秒算一个没人看的结果，而且整个过程一直占着工作线程。** `connectionTimeout` 应该理解成“多快放弃”，而不是“什么时候放弃”。生产上 2~3 秒比较稳妥：如果请求预算是 5 秒，等 4 秒拿到连接，剩下的 1 秒也做不了什么。

相关的默认值也一起看。下表依据官方文档和 `HikariConfig` 源码。

| 配置 | 默认值 | 注意事项 |
|---|---|---|
| `maximumPoolSize` | 10 | 实例数 × 该值不能超过数据库的 `max_connections` |
| `minimumIdle` | 与 `maximumPoolSize` 相同 | 默认就是固定大小的池，不会自己缩 |
| `connectionTimeout` | 30 秒（最小 250ms） | 低于 250ms 会被忽略并退回 30 秒 |
| `validationTimeout` | 5 秒 | 必须短于 `connectionTimeout` |
| `idleTimeout` | 10 分钟（最小 10 秒） | 只在 `minimumIdle < maximumPoolSize` 时生效 |
| `maxLifetime` | 30 分钟（最小 30 秒） | 比数据库或防火墙的空闲切断时间短几秒 |
| `keepaliveTime` | 2 分钟（最小 30 秒） | 必须短于 `maxLifetime`，定期探活空闲连接 |
| `leakDetectionThreshold` | 0（关闭） | 2000ms 以上，为未归还的连接打印调用栈 |

`minimumIdle` 的默认值和 `maximumPoolSize` 相同，这一点常被忽略。HikariCP 的默认不是“保留 10 个、按需增长”，而是**“固定 10 个”**。所以 `idleTimeout` 怎么调都没用，只要这两个值相等，空闲连接就不会回收。

`maxLifetime` 要结合数据库侧看。云负载均衡的空闲切断（比如 350 秒）、MySQL 的 `wait_timeout`、PostgreSQL 前面的 PgBouncer，都可能先把连接断掉。池子会攥着一条死连接，直到第一次查询时失败。把 `maxLifetime` 设得比那个时间短几秒，池子就会提前替换。

### 1.4 pgJDBC 的 socketTimeout = 0 是这里最危险的默认值

JDBC 驱动在池下面、数据库正上方。这里一旦无限等待，上面所有超时都只是装饰。

| pgJDBC 属性 | 默认值 | 含义 |
|---|---|---|
| `connectTimeout` | 10 秒 | 建立 socket 连接的限制 |
| `socketTimeout` | **0（无限）** | socket 读取限制，网络中断或僵尸查询时永远等下去 |
| `cancelSignalTimeout` | 10 秒 | 取消请求自身的连接与读取限制 |
| `loginTimeout` | 0（无限） | `DriverManager` 层面的连接等待 |

`socketTimeout` 为 0 时，只要服务器不说话，应用就一直等。最典型的是防火墙悄悄把连接丢了（TCP 半开）。请求发出去了，响应永远不来，socket 也不关，于是一个工作线程和一条连接一起被拴住。**在生产上不配 `socketTimeout` 不是一种选择，而是一场预约好的事故。**

`socketTimeout` 的单位是秒，放在 URL 参数里最可靠。

```text
jdbc:postgresql://db.internal:5432/app
  ?connectTimeout=2
  &socketTimeout=5
  &tcpKeepAlive=true
  &ApplicationName=order-api
```

顺手加上 `ApplicationName` 很划算：`pg_stat_activity` 里就能看出是哪个应用攥着哪条查询，故障时能省下大量排查时间。

## 2. PostgreSQL 侧的超时默认全部关闭

服务端配置默认也都是关的，而且每个含义不同，得逐个看。

| 配置 | 默认值 | 什么时候切断 |
|---|---|---|
| `statement_timeout` | 0 | 单条语句从到达服务器到执行完成的时间 |
| `lock_timeout` | 0 | 等待获取锁的时间，每次尝试单独计算 |
| `idle_in_transaction_session_timeout` | 0 | 事务开着但没发查询的时间 |
| `transaction_timeout`（PG 17+） | 0 | 整个事务的长度，包含隐式的单语句事务 |

`transaction_timeout` 有一个文档里写明的坑：**如果它小于或等于 `statement_timeout` 或 `idle_in_transaction_session_timeout`，更长的那个会被忽略。** 事务超时设 500ms、语句超时设 2 秒，事务实际上会在 500ms 被切断。搭层级的时候顺序必须守住。

可用的顺序是：

```text
lock_timeout (300ms)  <  statement_timeout (1s)  <  transaction_timeout (3s)  <  socketTimeout (5s)
```

`socketTimeout` 放最外层，是因为内层超时应该先触发：服务器能正常返回错误，连接也还能继续复用。如果 socket 先断，这条连接只能丢掉。

这些配置有三个放法，目的各不相同。

```sql
-- 1) 整个服务器：对所有会话生效，分析查询和批处理也会被切断，慎用
ALTER SYSTEM SET statement_timeout = '5s';

-- 2) 按角色：只对应用账号生效，最稳妥的默认
ALTER ROLE order_app SET statement_timeout = '1s';
ALTER ROLE order_app SET lock_timeout = '300ms';
ALTER ROLE order_app SET idle_in_transaction_session_timeout = '30s';
```

第三个是按事务设置，也最精确。

```sql
BEGIN;
SET LOCAL lock_timeout = '300ms';
SET LOCAL statement_timeout = '1s';
SET LOCAL idle_in_transaction_session_timeout = '30s';
-- 只有这个事务里的语句按上面的限制执行
SELECT ...
COMMIT;   -- 提交的同时配置消失
```

`SET LOCAL` 会在事务结束时自动还原。在连接复用的池化环境里用普通的 `SET`，配置会**留在下一个拿到这条连接的请求上**，这就是必须用 `SET LOCAL` 的原因。

在 Spring 里要放在同一个事务保证的范围内执行。

```java
@Service
class OrderQueryService {

    private final JdbcTemplate jdbc;

    OrderQueryService(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public List<Order> recentOrders(long userId) {
        // 同一条连接，因此 SET LOCAL 只对这个事务生效
        jdbc.execute("SET LOCAL lock_timeout = '300ms'");
        jdbc.execute("SET LOCAL statement_timeout = '1s'");
        jdbc.execute("SET LOCAL idle_in_transaction_session_timeout = '30s'");

        return jdbc.query("SELECT ... FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 50",
                rowMapper, userId);
    }
}
```

`@Transactional(timeout = 1)` 也是一种手段，但含义不同。Spring 的事务超时会作为 JDBC 的 `Statement.setQueryTimeout` 传下去，pgJDBC 用定时器加带外取消请求（使用 `cancelSignalTimeout`）来实现。和服务端的 `statement_timeout` 不同，取消请求如果在网络上堵住，效果就会打折。两者是互补，不是替代。

## 3. 预算要从外往内削

现在开始定数字。顺序很重要：**从最外层往里走，一边走一边分配剩下的预算。**

先定总上限。负载均衡的 30 秒不是“用户愿意等的时间”，而是“最后一道安全网”。真正的预算要短得多。如果 SLO 是 p99 300ms，那么 3~5 秒放弃已经很宽松。

```text
负载均衡 30 秒 ────────────────────────── (最后兜底，不动)
  请求预算 5 秒 ──────────────────────── (控制器必须在这之内结束)
    数据库操作 1.5 秒 ─────────          (statement_timeout 1 秒 + 余量)
      等锁 300ms ──
    外部调用 4.2 秒 ───────────────────  (connect 500ms + read 1500ms) × 2 次 + 退避 200ms
```

外部调用这里要看重试怎么吃掉预算。

```text
第 1 次: connect 0.5 秒 + read 1.5 秒 = 2.0 秒
退避: 0.2 秒
第 2 次: connect 0.5 秒 + read 1.5 秒 = 2.0 秒
────────────────────────────────────
最坏 4.2 秒
```

改成 3 次重试，最坏就变成 6.4 秒，超过 5 秒预算。于是负载均衡先掐断，应用还在继续处理那个已经没人要的请求。**重试次数要用预算反推。** 确实需要重试就把单次超时调小，或者给整组重试一个截止时间，时间不够就不再发起。

```java
// 把剩余时间传进去。没时间就不重试。
Instant deadline = Instant.now().plusMillis(4200);

for (int attempt = 1; attempt <= 2; attempt++) {
    Duration remaining = Duration.between(Instant.now(), deadline);
    if (remaining.isNegative() || remaining.isZero()) {
        throw new DeadlineExceededException("inventory call budget exhausted");
    }
    try {
        return callInventory(remaining);   // 用剩余时间作为 read timeout
    } catch (ResourceAccessException e) {
        if (attempt == 2) throw e;
        sleep(jitter(200));
    }
}
```

关键在于**所有重试共用一个截止时间**。每次重试都给一份新的超时，重试就从“保护预算”变成了“放大预算”。

把整套预算放进一个配置文件，层级顺序被破坏时评审就能看出来。

```yaml
server:
  tomcat:
    threads:
      max: 200
      min-spare: 20
    accept-count: 100
    connection-timeout: 20s

spring:
  http:
    clients:
      connect-timeout: 500ms
      read-timeout: 1500ms
  datasource:
    url: jdbc:postgresql://db.internal:5432/app?connectTimeout=2&socketTimeout=5&tcpKeepAlive=true&ApplicationName=order-api
    hikari:
      maximum-pool-size: 10
      minimum-idle: 10          # 与默认一致：固定池
      connection-timeout: 2s    # 默认 30 秒 → 2 秒
      validation-timeout: 1s    # 短于 connectionTimeout
      idle-timeout: 10m
      max-lifetime: 28m         # 短于数据库、负载均衡的空闲切断
      keepalive-time: 2m
      leak-detection-threshold: 5s
```

打开 `leak-detection-threshold` 后，借了连接超过阈值还没归还的代码会以 WARN 级别打出调用栈。开销不大，但 5 秒的阈值会误伤合法跑很久的批处理任务，这类任务最好用独立的 DataSource，或者单独调高阈值。

## 4. 池大小是算出来的，不是感觉出来的

接下来是连接池。常见错误是“流量涨了就加池子”。连接不是免费资源：每条连接都是数据库侧的一个进程（或后端槽位），要消耗内存，也要付上下文切换的代价。

### 4.1 公式

PostgreSQL wiki 上那个经典公式到今天仍然是合适的起点。

```text
connections = (物理核数 × 2) + effective_spindle_count
```

- 是**物理核数**，不是超线程显示的逻辑核。4 核 8 线程的机器按 4 算。
- **effective_spindle_count** 是能同时工作的磁盘数。单块 SSD 算 1，RAID 按盘数算。NVMe 加高缓存命中率的环境按 0~1 看更合适。
- 这个公式描述的是**数据库服务器**。如果应用服务器比数据库大得多，就按更小的一侧，也就是数据库的核数算。

4 核数据库加 SSD 得到 `(4 × 2) + 1 = 9`，10 条足够。可大多数系统配了 50~100 条。它坏在哪里其实很直白：

- 100 条连接同时打向 4 核数据库，就是 25 倍的争抢。上下文切换和锁竞争上升，吞吐反而下降。
- 应用侧会误以为“能同时处理 100 件事”，实际上处理量由核数决定。
- 故障时恢复更慢。100 条连接全卡在同一条慢查询上，正常查询连进去的位置都没有。

HikariCP 文档的说法很准：**“一个小池子，配上排满等待线程的状态”** 才是目标。连接是工作台，不是候车室。4 个工作台、100 个工人排队是正常的，关键是队列要短。

### 4.2 要乘以实例数

Kubernetes 里 10 个 Pod，每个 `maximumPoolSize=20`，数据库上最多就是 **200 条**连接。如果 PostgreSQL 的 `max_connections` 是 100，早就超了，新连接会以 `FATAL: sorry, too many clients already` 失败。

```text
部署实例数 × maximumPoolSize  <  max_connections − 管理余量
```

别忘了滚动更新。`maxSurge: 25%` 会让 10 个 Pod 短暂变成 12 个，就得按 12 × 10 = 120 算。留 10~20% 余量给迁移、监控和人工接入。

很多时候多加实例比加大池子更好。同样是 20 条连接，两个 Pod 各用 10 条，故障隔离更好，也能滚动发布。

### 4.3 Pool-locking：一个请求要两条连接时

池子小的时候偶尔会死锁，典型是一个线程握着一条连接，还需要**另一条**。比如外层事务还没结束就用 `REQUIRES_NEW` 开新事务，或者在事务里用另一个 `DataSource` 调批处理。

HikariCP 文档给了这种结构的最小值公式。

```text
pool_size = Tn × (Cm − 1) + 1

Tn = 最大并发线程数
Cm = 单线程同时持有的最大连接数
```

200 个线程、每个要 2 条，就是 `200 × 1 + 1 = 201`，显然不是现实的池大小。算出 201 的时候，答案不是“把池设成 201”，而是**“把让一个请求占两条连接的结构改掉”**。多数情况是事务边界画错了，或者在已经开启的事务里用了另一条连接。

### 4.4 打开虚拟线程，池子的问题会立刻暴露

设置 `spring.threads.virtual.enabled: true` 之后，Tomcat 的工作线程上限就失效了。每个请求一个虚拟线程，阻塞时会释放载体线程，“线程耗尽”看起来被解决了。

但数据库连接还是 10 条。改变的是**谁在等**。原来是 200 个平台线程被堵住，现在是成千上万个虚拟线程排队等连接。等待队列无界增长，单请求延迟上升，内存占用一起上升。故障形态从“吞吐量为 0”变成“所有请求 3 秒后超时”，仅此而已。

所以开虚拟线程时要在池子前面加**明确的背压**：用信号量限制同时进行的数据库操作，并且给等待时间设上限，让它快速失败。

```java
private final Semaphore dbPermits = new Semaphore(10);

public List<Order> find(long userId) throws InterruptedException {
    if (!dbPermits.tryAcquire(500, TimeUnit.MILLISECONDS)) {
        throw new DbBusyException("db permits exhausted");
    }
    try {
        return orderRepository.findRecent(userId);
    } finally {
        dbPermits.release();
    }
}
```

虚拟线程我在[Spring Boot 4 虚拟线程那篇](/zh/posts/spring-boot-4-virtual-threads/)里写得更细。结论一样：**虚拟线程解决的是线程问题，不是连接这个真实资源的问题。**

## 5. 资源耗尽如何级联

把有无超时两种情形画出来，差别一目了然。先看完全没有超时的情况。

```mermaid
flowchart TB
  A["一条慢查询<br/>缺索引 · 10 秒"] --> B["握着连接的工作线程阻塞 10 秒<br/>没有 statement_timeout"]
  B --> C["可用工作线程减少<br/>200 → 50 → 10"]
  C --> D["accept-count 100 的队列被填满<br/>新连接在操作系统 backlog 里等"]
  D --> E["超过负载均衡的 30 秒<br/>504 Gateway Timeout"]
  E --> F["客户端和网关重试<br/>入口流量变成 2~3 倍"]
  F --> G["池等待进一步加深<br/>一路逼近 30 秒的 connectionTimeout"]
  G --> B
```

一行慢查询让整个服务停下来。值得注意的是，**没有任何一层真的“失败”了**，它们全都只是在等。所以日志里没有异常，面板上只有 504。

再看同样场景下已经配好超时的样子。

```mermaid
flowchart TB
  A["一条慢查询<br/>触碰 statement_timeout 1 秒"] --> B["PostgreSQL 取消该查询<br/>SQLSTATE 57014 query_canceled"]
  B --> C["pgJDBC 抛出异常<br/>连接回到池里"]
  C --> D["工作线程立即释放<br/>没有排队的请求"]
  D --> E["调用方在 1 秒内拿到 5xx 或降级结果"]
  E --> F["失败被关在一个请求里<br/>其余 199 个正常完成"]
```

同一个故障，结果完全不同。前者 p99 是 12 秒，后者 p99 是 1.1 秒，错误率停在 0.1%。**超时不会消除故障，它决定故障的大小。**

还有一点：被 `statement_timeout` 切断后，事务会进入 aborted 状态。在同一个事务里继续执行语句会得到 `current transaction is aborted`。不要捕获后吞掉继续跑，应该回滚再判断能否重试。重试只针对幂等操作，判断标准可以参考[幂等键设计](/zh/posts/idempotency-key-design/)。

## 6. 该盯哪些指标

超时配好之后，还要确认它真的会在该触发的时候触发。按 Micrometer 的指标，下面四个能解释绝大多数情况。

| 指标 | 含义 | 异常信号 |
|---|---|---|
| `hikaricp.connections.pending` | 等待连接的线程数 | 持续不为 0 说明池子不够 |
| `hikaricp.connections.timeout` | 因 `connectionTimeout` 失败的次数 | 出现 1 次就该查 |
| `tomcat.threads.busy` | 正在使用的工作线程数 | 贴在 `config.max` 上就是耗尽 |
| `hikaricp.connections.active` | 正在使用的连接数 | 贴在 `maximumPoolSize` 上就是饱和 |

`hikaricp.connections.pending` 一旦从 0 开始动，用户可能还没觉得慢，但池子已经饱和了。这是个很好的预警信号。

日志里找这一句：

```text
HikariPool-1 - Connection is not available, request timed out after 2000ms
```

出现这句意味着请求**根本没拿到连接**，不是查询慢，而是池子满了，排查方向完全不同。

数据库侧这样看：

```sql
-- 当前长时间运行的查询及其会话
SELECT pid, application_name, state,
       now() - query_start AS running,
       wait_event_type, wait_event,
       left(query, 120) AS query
FROM pg_stat_activity
WHERE state <> 'idle'
ORDER BY running DESC
LIMIT 20;

-- 开着事务却什么都不做的会话
SELECT pid, application_name, now() - state_change AS idle_for
FROM pg_stat_activity
WHERE state = 'idle in transaction'
ORDER BY idle_for DESC;

-- 等锁链条
SELECT pid, pg_blocking_pids(pid) AS blockers, left(query, 80)
FROM pg_stat_activity
WHERE cardinality(pg_blocking_pids(pid)) > 0;
```

最后，把 p99 和超时值摆在一起看。p99 超过超时值的一半，就等于没有余量：流量稍涨就会超时，用户马上看到错误。

## 7. 按顺序落地的检查清单

给已经在跑的服务加这些配置，按下面的顺序最安全。

1. **先把当前值全部抄下来。** `server.tomcat.*`、`spring.http.clients.*`、Hikari、JDBC URL，以及 PostgreSQL 的 `SHOW ALL`。先找出哪些交给了默认值。
2. **从最内层开始设。** `lock_timeout` → `statement_timeout` → `transaction_timeout` → `socketTimeout`。顺序一破，外层就会被忽略。
3. **pgJDBC 的 `socketTimeout` 必须设。** 绝不能留 0。单位是秒。
4. **把 Hikari 的 `connectionTimeout` 降到 2~3 秒。** 必须短于请求预算。
5. **设置 Spring HTTP 客户端超时。** 用对应版本的键（`spring.http.clients.*`），并在日志里确认实际选中的 factory。
6. **给重试一个统一截止时间。** 算清楚重试次数 × 单次超时没有超过请求预算。
7. **按核数重算池大小。** 确认 `实例数 × maximumPoolSize < max_connections × 0.8`。
8. **打开 `leakDetectionThreshold`。** 先设 5 秒；有批处理任务的话，把它拆到独立 DataSource。
9. **把四个指标放上监控面板。** `pending`、`timeout`、`busy`、`active`。
10. **用压测验证。** 故意塞一条慢查询，看错误率和 p99 在哪里停住。超时生效的话，错误率会上升、p99 会走平，那才是健康的样子。

## 写在最后

超时不是性能调参，而是**决定失败长什么样的设计**。没有超时的系统不是不会失败，而是变慢、占住资源、最后整体停摆。每一层都有预算的系统，一条慢查询只能让它自己那一个请求失败。

三句话收尾：

- **内层超时短于外层。** 最容易忘的是数据库（全是 0）和 JDBC 的 `socketTimeout`（0）。
- **重试共用截止时间。** 否则重试不是吸收流量，而是放大流量。
- **池子要小，等待要短。** 连接数由核数和数据库上限决定，跟流量大小无关。

这三件事齐了，下一次故障就不是“整个服务挂了 12 秒”，而是一条“少数请求在 1 秒内失败”的告警，可以安心睡过去。
