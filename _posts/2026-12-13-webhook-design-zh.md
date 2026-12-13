---
layout: post
title: "Webhook实战设计：HMAC签名验证、原始请求体校验、重试与SSRF防护"
summary: "Webhook 的接收端和发送端都要设计。HMAC 签名验证与 whsec 陷阱、Servlet 中保留原始请求体、重放与重复处理、带抖动的指数退避重试，以及 SSRF 防护。"
image: /img/og/webhook-design-zh.png
image_alt: "Webhook实战设计：HMAC签名验证、原始请求体校验、重试与SSRF防护"
category: 开发
lang: zh
ref: webhook-design
permalink: /zh/posts/webhook-design/
---

<dl class="facts">
  <div><dt>签名</dt><dd>HMAC-SHA256</dd></div>
  <div><dt>签名内容</dt><dd>id.timestamp.body</dd></div>
  <div><dt>容忍窗口</dt><dd>5<small>分钟</small></dd></div>
  <div><dt>重试</dt><dd>3<small>天(Stripe)</small></dd></div>
  <div><dt>请求体上限</dt><dd>1<small>MB</small></dd></div>
</dl>

## “支付成功了，订单却生成了三次”

接上 Webhook 之后，生产环境遇到的症状通常是这四种之一。

1. **签名验证在本地能通过，到生产环境却 100% 失败。** 代码一样，密钥一样。
2. **同一个事件被处理了两三次。** 积分加了三次，邮件发了三封。
3. **接收端点一次耗时三秒，提供方就开始不断重试。** 重试叠加，重复更多。
4. **我们的 worker 向客户填写的回调地址发了请求。** 那个地址指向 `169.254.169.254`。

这四个问题都源于把 Webhook 当成“一个 HTTP 请求”。Webhook 是未经认证的外部输入，至少会被送达一次，而且往往是我们的服务器向别人的服务器发起请求的唯一通道。本文分接收端(consumer)和发送端(producer)，梳理真正会出问题的地方和对应的防护。

## 1. Webhook 是两份契约

| | 接收端 (consumer) | 发送端 (producer) |
|---|---|---|
| 要保证什么 | 是不是真的提供方发来的、绝不处理两次 | 一定要送达、只发往安全地址 |
| 主要手段 | HMAC 验证、时间戳容忍窗口、幂等键 | Outbox、指数退避重试、SSRF 拦截 |
| 典型事故 | 伪造事件改动余额、重复入账 | 事件丢失、访问内网(SSRF) |
| 响应的含义 | `2xx` = 已受理，其他 = 请重发 | 只有 `2xx` 算成功，`3xx` 视为失败 |

```mermaid
flowchart TB
  A["产生领域事件"] --> B["在同一事务写入 outbox"]
  B --> C["worker 取出、签名并 POST"]
  C --> D["客户端点"]
  D --> E["验证签名与时间戳"]
  E --> F["检查幂等后返回 2xx"]
  F --> G["从队列异步处理"]
  C -->|"失败"| H["指数退避 + 抖动"]
  H --> C
```

关键在于**把产生事件的事务和投递分开**，以及**把接收端返回 `2xx` 的那一刻定义为“已受理”而不是“已处理”**。这两句话决定了后面几乎所有的设计。

## 2. 接收端 ①：签名验证

### 2.1 现在有标准了 — Standard Webhooks

Webhook 签名过去各家不同，如今 **Standard Webhooks** 规范已成为事实标准。OpenAI、Anthropic、xAI、Google 等服务都在使用，Svix 等工具也采用同一格式。

```text
webhook-id: msg_2KWPBgLlAfxdpx2AI54pPJ85f4W
webhook-timestamp: 1674087231
webhook-signature: v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4= v2a,kG9XaxZj...
```

- `webhook-id` — 每个事件的唯一 ID。**重试时不会改变。**
- `webhook-timestamp` — 本次**尝试**的 Unix 秒。**每次重试都会重新生成。**
- `webhook-signature` — 空格分隔的签名列表，用于在密钥轮换时同时发送旧密钥和新密钥的签名。每项是 `v1,` 这样的前缀加值。

签名内容是头部与请求体拼接后的字符串。

```text
签名内容 (对称密钥): msg_id.timestamp.payload
签名内容 (非对称): endpoint_id.msg_id.timestamp.payload
签名值: base64(HMAC-SHA256(key, 签名内容))
```

Stripe 的格式不同：头部叫 `Stripe-Signature`，`t=` 与 `v1=` 用逗号连接，签名内容是 `t.payload`，值是 **hex**。

```text
Stripe-Signature: t=1674087231,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd
签名内容: 1674087231.{"id":"evt_...","type":"payment_intent.succeeded",...}
```

整理如下。

| | Standard Webhooks / Svix | Stripe |
|---|---|---|
| ID 头 | `webhook-id`(或 `svix-id`) | 请求体里的 `event.id` |
| 时间 | `webhook-timestamp`(秒) | `Stripe-Signature` 里的 `t=`(秒) |
| 签名 | `webhook-signature: v1,<base64>` | `Stripe-Signature: t=...,v1=<hex>` |
| 签名内容 | `id.timestamp.body` | `t.body` |
| 密钥 | 去掉 `whsec_` 后 base64 解码的字节 | `whsec_...` 字符串原样 |

### 2.2 陷阱：`whsec_` 在不同生态里含义不同

这里会踩一个大坑。两边的密钥都以 `whsec_` 开头，但**用作密钥的值不一样。**

- **Standard Webhooks / Svix** — 规范明确要求使用 `whsec_` 之后 base64 部分解码后的字节作为 HMAC 密钥。Svix 的 Node.js 示例就是 `Buffer.from(secret.split('_')[1], "base64")`。
- **Stripe** — 直接把包含 `whsec_` 的字符串当作密钥，不做解码。

前缀相同，把一边的实现复制到另一边，签名永远对不上，而错误只有“签名不匹配”。接入新的提供方时，先确认**密钥如何解释**，再写代码。

### 2.3 验证顺序与常量时间比较

按以下顺序验证，顺序变了含义就变了。

1. 必需的头部是否存在（缺失返回 `400`/`401`）
2. 时间戳是否在容忍窗口内（拦截重放）
3. 用原始字节计算 HMAC
4. 用**常量时间**比较签名
5. 只有匹配时才解析 JSON

```java
private static final long TOLERANCE_SECONDS = 300;

boolean verify(String id, String timestamp, String signatureHeader,
               byte[] body, byte[] keyBytes) throws GeneralSecurityException {
    long ts = Long.parseLong(timestamp);
    long now = Instant.now().getEpochSecond();
    if (Math.abs(now - ts) > TOLERANCE_SECONDS) {
        return false;                       // 太旧或在未来 → 疑似重放
    }

    Mac mac = Mac.getInstance("HmacSHA256");
    mac.init(new SecretKeySpec(keyBytes, "HmacSHA256"));
    mac.update(id.getBytes(StandardCharsets.UTF_8));
    mac.update((byte) '.');
    mac.update(timestamp.getBytes(StandardCharsets.UTF_8));
    mac.update((byte) '.');
    byte[] expected = mac.doFinal(body);

    for (String part : signatureHeader.split(" ")) {
        if (!part.startsWith("v1,")) continue;          // 跳过未知版本
        byte[] given = Base64.getDecoder().decode(part.substring(3));
        if (given.length == expected.length && MessageDigest.isEqual(expected, given)) {
            return true;
        }
    }
    return false;
}
```

三个要点。

- **比较用 `MessageDigest.isEqual`。** JDK 实现会比较长度和每一个字节直到结束（源码里写着 `time-constant comparison`）。`Arrays.equals` 和 `String.equals` 在第一个不同处就返回，响应时间就成了逐字节猜签名的通道。Node.js 用 `crypto.timingSafeEqual`（长度不同会抛异常，所以先比长度），Python 用 `hmac.compare_digest`。
- **跳过不认识的签名项。** 可能混入 `v2a`，轮换期间也可能有两项。任意一项匹配就通过，才是正确做法。
- **时间戳是尝试时间。** 每次重试都会重新生成，不能和保存的事件时间比较。

### 2.4 陷阱：容忍窗口 `0` 不是“严格”，而是“关闭”

Stripe 文档把它列为常见错误。给库传入 `0` 作为容忍窗口，**时间戳验证会被完全关闭。** stripe-node 的判断是 `tolerance > 0 && timestampAge > tolerance`，所以 `0` 就跳过检查。“为了更严格才填 0”，结果完全相反。

另外，Stripe 库的检查是**单向**的：只在 `现在 − t > 窗口` 时拒绝，所以服务器时钟走快（时间在未来）反而通过。前提是用 NTP 校准时钟；自己实现时用 `Math.abs` 双向判断更安全。

默认值是 **5 分钟（300 秒）**。越短重放窗口越小，但重试集中或时钟偏差时会丢掉正常事件。5 分钟是折中点；想再缩短，先确认时钟同步。

## 3. 接收端 ②：原始请求体 — Servlet 里只能读一次的流

### 3.1 为什么只在生产环境失败

签名必须用**从网络收到的原始字节**计算。但框架会悄悄改动请求体。

- 网关或代理重新序列化请求体，或去掉多余空格。
- 框架先解开 `Content-Encoding: gzip` 再交给你。
- 控制器解析成 DTO 后又用 `objectMapper.writeValueAsString()` 序列化回来验证。键的顺序、空格、`1.0` 与 `1`、Unicode 转义，只要有一处不同，HMAC 值就完全不同。

Standard Webhooks 规范也点名警告这个失败模式：“把请求体解析成 JSON 再重新序列化，是非常常见的原因。” 开发环境里同一个进程生成又解析，碰巧一致；生产环境中间多了一个网关，就对不上了。

### 3.2 Servlet 的 `getInputStream()` 读一次就结束

`HttpServletRequest.getInputStream()` 是一次性消费的流。读到末尾就再也读不到。但签名验证必须在**解析之前**，而解析由 Spring 的 `@RequestBody` 完成，顺序冲突。

常见的绕法是 `ContentCachingRequestWrapper`，但它的目的不同。Spring 文档写得很清楚：

> 这个类只会在**内容被读取的过程中**缓存，其他情况下不会主动读取内容。也就是说，如果请求体没有被消费，就不会被缓存，也无法通过 `getContentAsByteArray()` 取得。

所以在过滤器里调用 `getContentAsByteArray()`，得到的只是**空数组**，因为还没有人读过。它是给在控制器读取之后运行的日志过滤器用的。要在过滤器里先验证，需要一个自己缓冲原始字节、并在读完之后仍能再次提供可读流的包装器。

```java
public class CachedBodyRequestWrapper extends HttpServletRequestWrapper {
    private final byte[] body;

    public CachedBodyRequestWrapper(HttpServletRequest request, int maxBytes) throws IOException {
        super(request);
        byte[] raw = request.getInputStream().readNBytes(maxBytes + 1);
        if (raw.length > maxBytes) {
            throw new PayloadTooLargeException();     // 超过上限返回 413
        }
        this.body = raw;
    }

    public byte[] getBody() {
        return body;
    }

    @Override
    public ServletInputStream getInputStream() {
        ByteArrayInputStream in = new ByteArrayInputStream(body);
        return new ServletInputStream() {
            @Override public int read() { return in.read(); }
            @Override public int read(byte[] b, int off, int len) { return in.read(b, off, len); }
            @Override public boolean isFinished() { return in.available() == 0; }
            @Override public boolean isReady() { return true; }
            @Override public void setReadListener(ReadListener listener) {
                throw new UnsupportedOperationException();
            }
        };
    }

    @Override
    public BufferedReader getReader() {
        return new BufferedReader(new InputStreamReader(getInputStream(), StandardCharsets.UTF_8));
    }
}
```

过滤器这样写。使用 `OncePerRequestFilter`，并限定在 Webhook 路径上。

```java
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
public class WebhookSignatureFilter extends OncePerRequestFilter {

    private static final int MAX_BODY_BYTES = 1024 * 1024;   // 1MB

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                                    FilterChain chain) throws ServletException, IOException {
        if (!request.getRequestURI().startsWith("/webhooks/")) {
            chain.doFilter(request, response);
            return;
        }

        CachedBodyRequestWrapper cached;
        try {
            cached = new CachedBodyRequestWrapper(request, MAX_BODY_BYTES);
        } catch (PayloadTooLargeException e) {
            response.sendError(HttpServletResponse.SC_REQUEST_ENTITY_TOO_LARGE);
            return;
        }

        boolean ok = verifier.verify(
                request.getHeader("webhook-id"),
                request.getHeader("webhook-timestamp"),
                request.getHeader("webhook-signature"),
                cached.getBody(),
                secretProvider.keyFor(request.getRequestURI()));

        if (!ok) {
            response.sendError(HttpServletResponse.SC_UNAUTHORIZED);
            return;                        // 连请求体都不解析
        }
        chain.doFilter(cached, response);  // @RequestBody 从包装器的流读取
    }
}
```

### 3.3 更简单的路：控制器直接接收 `byte[]`

并不一定要用过滤器。把参数声明为 `byte[]`，Spring 会通过 `ByteArrayHttpMessageConverter` 把**原始字节原样**交给你。在这里验证，验证完再自己反序列化。

```java
@PostMapping(path = "/webhooks/billing", consumes = MediaType.APPLICATION_JSON_VALUE)
public ResponseEntity<Void> receive(@RequestHeader("webhook-id") String id,
                                    @RequestHeader("webhook-timestamp") String ts,
                                    @RequestHeader("webhook-signature") String sig,
                                    @RequestBody byte[] body) {
    if (!verifier.verify(id, ts, sig, body, secretProvider.key())) {
        return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
    }
    BillingEvent event = objectMapper.readValue(body, BillingEvent.class);
    inbox.saveAndAck(id, event);          // 只受理，处理放到异步
    return ResponseEntity.ok().build();
}
```

刚接入时这一种更安全。等出现“整条 Webhook 路径都要强制验证签名”的需求，再引入包装器和过滤器。包装器会让请求体在堆里多留一份，还要多一次字节数组拷贝。

### 3.4 Servlet 默认没有请求体大小上限

Servlet 栈**默认没有 JSON 请求体上限。** Tomcat 的 `maxPostSize`（默认 2MiB）只作用于 `application/x-www-form-urlencoded` 和 `multipart/form-data` 参数，对 JSON 请求体无效。放任不管，几 GB 的请求体会直接压进堆里。

- 在包装器里最多读 `maxBytes + 1`，超出就返回 `413`（见上面的代码）。
- 先看 `Content-Length`，超过上限就不读直接拒绝。
- 如果提前断开响应，Tomcat 会吞掉最多 `maxSwallowSize`（默认 2MiB）的请求体再关闭连接。超过这个量的请求体会看到连接被断开，客户端只会当成超时。

用 WebFlux 的话，先撞上的是 `spring.codec.max-in-memory-size`（默认 256KB）。不知道这个设置，300KB 的 Webhook 就会以 `DataBufferLimitException` 失败。只给 Webhook 路径调大，其他 API 保持默认比较稳妥。

## 4. 接收端 ③：重放、重复与顺序

### 4.1 一个时间戳就能挡住重放

签名通过，并不说明这个请求是**刚刚**发出的。攻击者抓到一条合法请求，几小时后原样重发，签名依然有效。所以把时间戳放进签名内容，并在接收时比较。

```mermaid
flowchart TB
  R["POST /webhooks/billing"] --> L{"Content-Length 在上限内?"}
  L -->|"否"| E1["413 结束"]
  L -->|"是"| B["缓冲原始字节"]
  B --> S{"三个签名头都在?"}
  S -->|"否"| E2["400 结束"]
  S -->|"是"| T{"abs(now - timestamp) ≤ 300秒?"}
  T -->|"否"| E3["401 结束 · 疑似重放"]
  T -->|"是"| H{"HMAC 匹配? (常量时间)"}
  H -->|"否"| E4["401 结束"]
  H -->|"是"| D{"webhook-id 处理过?"}
  D -->|"是"| OK1["200 · 忽略重复"]
  D -->|"否"| P["写入 inbox"]
  P --> OK2["返回 200"]
  OK2 --> Q["异步处理"]
```

容忍窗口放宽多少，重放窗口就打开多少。设成一天，就等于容许一天内的重放攻击。

### 4.2 用 `webhook-id` 挡住重复

at-least-once 投递意味着同一事件会到达两次以上：提供方重试、我们这边超时、负载均衡重试。处理必须**按事件 ID 幂等**。

- **短窗口** — Redis 里 `SET webhook:<id> 1 NX EX 600`，保留 5 到 10 分钟。规范也建议“在 Redis 中保存 5 分钟”，用来挡住集中到来的即时重试。
- **长窗口** — Stripe 会对失败事件做**三天**的指数退避重试。5 分钟的缓存挡不住三天后的重发。最终的防线是在记录处理结果的表上加**事件 ID 唯一约束**。这个结构和 [API 幂等键实战设计](/zh/posts/idempotency-key-design/)里讲的一样。

```sql
CREATE TABLE webhook_inbox (
    event_id     text        PRIMARY KEY,      -- webhook-id 原文
    received_at  timestamptz NOT NULL DEFAULT now(),
    payload      jsonb       NOT NULL,
    processed_at timestamptz
);
-- INSERT ... ON CONFLICT (event_id) DO NOTHING → 影响 0 行说明已收到过
```

### 4.3 `2xx` 是“已受理”，处理在后面

提供方收到 `2xx` 就停止重试。所以在响应前做重活，响应越慢重试越多。标准顺序是**验证 → 保存 → `2xx` → 异步处理**。

有一点要注意：先返回 `2xx`，之后的处理失败提供方也不会再发。所以**响应前必须保存**。只入队不保存就返回 `200`，进程一挂事件就丢了。要存到数据库（或持久化队列），处理失败再靠我们自己的重试和 DLQ。

### 4.4 失败该返回什么状态码

- **`5xx`** — “现在处理不了，请重发”，适合临时故障。
- **`4xx`** — “这个请求需要修”。但包括 Stripe 在内，多数提供方对 `4xx` 也会继续重试。返回 `400` 只会掩盖 bug，让重试越积越多。签名失败用 `401`，同时挂上告警去看原因。
- **重复** — 返回 `200`。返回 `409` 会被当成失败，重试继续。

### 4.5 顺序没有保证

因为重试和并行处理，`payment.succeeded` 可能比 `payment.created` 先到。三种解法任选其一。

- 在事件里放单调递增的序号或版本，**忽略更低的版本**。
- 不相信事件内容，**用 API 重新读取当前状态**再判断（最可靠）。
- 把状态迁移写成条件 UPDATE，已经走过的迁移自然更新 0 行。

## 5. 发送端 ①：Outbox 与重试

### 5.1 不要在产生事件的事务里发 HTTP

```java
@Transactional
public void pay(Order order) {
    orderRepository.save(order.markPaid());
    outbox.save(WebhookEvent.of("order.paid", order));   // 同一事务
                                                 // 这里禁止 HTTP 调用
}
```

在事务里调用外部 HTTP 会破坏两件事：提交前就通知了外部（回滚后留下假事件），外部延迟又会占住数据库连接。先写进 Outbox，由另一个 worker 取出投递。轮询、`SKIP LOCKED`、CDC 的选择整理在 [Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)里。

### 5.2 重试策略

- **只有 `2xx` 算成功。** `3xx` 视为失败（Stripe 也把重定向当失败）。自动跟随重定向还是绕过 SSRF 防护的捷径。
- **指数退避加抖动。** 用带上限的 Full Jitter：`sleep = random(0, min(cap, base × 2^attempt))`。固定间隔会让失败的端点在同一秒一起重试，再次一起倒下。
- **定一个期限。** Stripe 生产环境重试三天，沙箱环境在几小时内重试三次。我们做提供方时，就把“几天内重试几次”写进文档并照做。
- **超时要短。** 连接 5 秒、读取 10 秒左右，并给整次尝试一个截止时间。分层超时设计见 [超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)。
- **按端点隔离。** 客户 A 的回调要 30 秒，不能拖慢发给客户 B 的事件。加每端点的并发上限（舱壁）和熔断器（[熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)）。
- **放弃之后。** 重试用尽的事件留在 DLQ，停用端点并通知客户。静默丢弃，客户根本不知道事件已经停了。

### 5.3 签名在发送时计算

```java
byte[] payload = objectMapper.writeValueAsBytes(event);   // 原样发送这串字节
String id = event.webhookId();                            // 每个事件固定
String ts = String.valueOf(Instant.now().getEpochSecond()); // 每次尝试重新生成
String msg = id + "." + ts + ".";
byte[] sig = hmacSha256(keyBytes, concat(msg.getBytes(UTF_8), payload));
```

- **序列化出来的字节必须就是要发送的字节。** 发送前只序列化一次，直接用这个数组。
- **`id` 重试时不变，`ts` 每次尝试都新生成。** 这样接收端能拒绝过期的重放，又不会误拒正常的重试。
- **密钥每个端点一份。** 多个客户共用一个，一处泄露就能伪造全部。
- **轮换期间发两个签名。** 这正是头部采用空格分隔列表的原因。

## 6. 发送端 ②：SSRF — 最致命的漏洞

客户填一个回调地址，我们的 worker 就向它发请求，这一刻我们的服务器就成了**替攻击者连接任意地址的代理人**。这就是 SSRF。

### 6.1 需要拦截的地址

| 网段 | 例子 | 原因 |
|---|---|---|
| 回环 | `127.0.0.1/8`、`::1` | 同主机的管理端口 |
| 私有网 | `10/8`、`172.16/12`、`192.168/16`、`fc00::/7` | 内部服务 |
| 链路本地 | `169.254.0.0/16`、`fe80::/10` | 云元数据(`169.254.169.254`) |
| 保留等 | `0.0.0.0/8`、`100.64/10`、`ff00::/8` | 无意义目标、组播 |
| IPv4 映射 IPv6 | `::ffff:127.0.0.1` | 绕过上面的列表 |

`169.254.169.254` 是 AWS、GCP、Azure 的实例元数据地址。实例挂了角色时，请求它就能拿到临时凭证。AWS 用 IMDSv2 要求令牌降低了风险，但在有角色权限的服务器上依然有效。以**主机名**到达的路径也要一起堵上，比如 GCP 的 `metadata.google.internal`。

数字写法也要看。`http://2130706433/`（十进制）、`http://0x7f000001/`（十六进制）、`http://0177.0.0.1/`（八进制）在部分解析器里被当成 `127.0.0.1`。判断依据是**最终解析出的 IP**，不是 URL 字符串。

### 6.2 陷阱：验证时的 DNS 和连接时的 DNS 不是同一个（DNS Rebinding）

```
1) 验证：customer.com → 203.0.113.10（公网 IP）→ 通过
2) 攻击者：用 0~1 秒的 TTL 把 DNS 应答改成 10.0.0.5
3) HTTP 客户端：重新解析 customer.com → 连到 10.0.0.5
```

验证和真正连接之间有时间差，期间解析两次 DNS，验证就失去意义（TOCTOU）。防御是**把 socket 绑定到已经验证过的 IP**，连接时不再重新解析。

- **OkHttp(Java)** — 实现 `Dns` 接口，直接返回验证过的地址。TLS 校验和 SNI 仍使用原来的主机名。
- **Go** — 在 `net.Dialer.Control` 里拿到连接前的地址，私有 IP 就返回 `syscall.EACCES` 断开。传进来的是已解析的 IP，没有重新解析的窗口。
- **Node.js(undici)** — 给 `new Agent({ connect: { lookup } })` 传入做校验的 `lookup`。
- **curl** — 用 `CURLOPT_RESOLVE`（命令行 `--resolve`）固定 `主机:443:IP`。

JVM 自带的 `HttpClient` 没有替换 DNS 解析的官方钩子。Java 里要么用 OkHttp、Apache HttpClient 5 这类可以注入解析器的客户端，要么走下面的出口代理，比较现实。

### 6.3 更可靠的路：出口代理

```mermaid
flowchart TB
  W["投递 worker"] --> P["出口代理"]
  P --> V{"目标 IP 是公网吗?"}
  V -->|"否"| X["拦截并记录"]
  V -->|"是"| C["连接公网 IP"]
  C --> H{"3xx 响应?"}
  H -->|"是"| F["按失败处理 · 不跟随"]
  H -->|"否"| S{"2xx?"}
  S -->|"是"| OK["成功"]
  S -->|"否"| R["重试队列"]
```

Stripe 开源的 [Smokescreen](https://github.com/stripe/smokescreen) 就是这类代理。应用只连代理，代理检查目标 IP，是私有网就拒绝。比起在每个应用里按客户端写死绑定代码，在网络边界上拦一次，新语言、新库进来也不会漏。Kubernetes 里可以用仅出站的子网加网络策略，强制“上外网只能走代理”。

### 6.4 其他规则

- **只允许 `https`，并校验证书。** 允许私有 CA 或自签名，就等于把请求体交给中间人。
- **不跟随重定向。** 只允许一跳，或者每跳都重新做同样的 IP 校验。
- **限制响应大小。** 读一个无限流会把 worker 卡死。
- **不要把响应体返回给用户。** 即使是盲 SSRF，也会泄露内网端口扫描和时间信息。
- **保存时和发送时都校验 URL。** 只在保存时检查，DNS 或配置一变就被绕过。

## 7. 检查清单

**接收端**

- [ ] 用**原始字节**验证签名（禁止 DTO 重新序列化）
- [ ] 用常量时间比较（`MessageDigest.isEqual`、`timingSafeEqual`、`compare_digest`）
- [ ] 时间戳容忍窗口是 300 秒，没有用 `0` 关掉
- [ ] 按生态正确解释 `whsec_` 密钥（base64 解码与原样字符串）
- [ ] 用 `webhook-id` 防重复，并有数据库唯一约束兜底
- [ ] 验证前限制请求体大小（1MB）
- [ ] 签名失败率有指标和告警

**发送端**

- [ ] 事件先写 Outbox，由 worker 投递
- [ ] 只有 `2xx` 算成功，`3xx` 算失败
- [ ] 指数退避加抖动，有次数和期限上限
- [ ] 按端点限制并发并用熔断器隔离
- [ ] 签名内容是 `id.timestamp.body`，`id` 固定、`ts` 每次尝试更新
- [ ] 拦截私有、回环、链路本地 IP，并把 socket 绑定到解析后的 IP
- [ ] 不跟随重定向
- [ ] 放弃重试的事件进 DLQ，并通知客户

## 结语

Webhook 不是“收发一个 HTTP 请求”，而是以 at-least-once 接收未经认证的输入，并管理我们向别人指定地址发起请求的那条唯一通道。接收端真正出问题的，往往不是签名算法，而是**把请求体重新序列化的代码**和**把时间戳校验关掉的配置**；发送端吃大亏的，往往不是重试不足，而是**直接相信回调地址的代码**。

先把这两条边界立起来，之后接的支付、物流、通知集成就都会按预期工作。安全堆积事件的方法见 [Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)和 [API 幂等键实战设计](/zh/posts/idempotency-key-design/)；防止重试风暴的配置见 [熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)。
