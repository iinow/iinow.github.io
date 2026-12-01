---
layout: post
title: "API 幂等键实战设计 — IETF 草案、PostgreSQL 锁与重试策略"
summary: "一次超时如何变成双重扣款：按照 IETF 草案 draft-ietf-httpapi-idempotency-key-header-09（2026年11月21日）的语法、指纹与错误码（400、409、422）设计 Idempotency-Key。用 PostgreSQL 唯一约束和 ON CONFLICT 一句话处理并发请求的表结构、SQL 与 Spring Boot 代码；该放进同一事务还是分开提交；4xx 与 5xx 是否保存；租约过期与接手；在前面加 Redis 的陷阱；与 Stripe、Adyen 对比的保存期限；以及客户端每次重试都新生成 UUID 这个最常见的错误。"
image: /img/og/idempotency-key-design-zh.png
image_alt: "API 幂等键实战设计 — IETF 草案、PostgreSQL 锁与重试策略"
category: 开发
lang: zh
ref: idempotency-key-design
permalink: /zh/posts/idempotency-key-design/
---

<dl class="facts">
  <div><dt>草案版本</dt><dd>-09<small> 2026.11.21</small></dd></div>
  <div><dt>并发重试</dt><dd>409<small> Conflict</small></dd></div>
  <div><dt>键被复用</dt><dd>422<small> Unprocessable</small></dd></div>
  <div><dt>关键一句</dt><dd>唯一约束<small> 就是锁</small></dd></div>
</dl>

## 一次超时，两种事实

设想一个用 `POST /orders` 创建订单的 API。客户端发出请求，等了 30 秒没有响应。此时它唯一知道的事情是：**不知道**。

- 服务器可能根本没收到请求 → 应该重发。
- 服务器可能已经创建订单并提交，只是响应丢了 → 重发就会变成两个订单。

只要网络稍有抖动，这种不确定就会出现。不重试会丢订单，重试会重复。两个选择都糟糕，原因是 HTTP 的 `POST` **本来就不是幂等的**。RFC 9110 规定 `OPTIONS`、`HEAD`、`GET`、`PUT`、`DELETE` 是幂等方法，而 `POST`、`PATCH` 不是（[RFC 9110](https://www.rfc-editor.org/rfc/rfc9110)）。

解决办法是让服务器认出“这就是刚才那个请求”。客户端为**每一个用户意图只生成一次**键，放在请求头里；服务器用这个键记住请求和结果。这个头的名字和行为正由 IETF 的 HTTPAPI 工作组写成文档，最新版本是 **draft-ietf-httpapi-idempotency-key-header-09**，发布于 2026 年 11 月 21 日。

## 草案定了什么，又留了什么

草案是 14 页的工作组文档（目标 Standards Track，2027 年 5 月 25 日过期）。[正文](https://www.ietf.org/archive/id/draft-ietf-httpapi-idempotency-key-header-09.html)里对生产真正有用的有五点。

| 项目 | 草案的规定 |
|---|---|
| 语法 | `Idempotency-Key` 是 Item Structured Header Field（[RFC 9651](https://www.rfc-editor.org/rfc/rfc9651)），值必须是 **String** |
| 唯一性 | 键必须唯一，且**不得用于不同的负载**。推荐使用 UUID（[RFC 9562](https://www.rfc-editor.org/rfc/rfc9562)） |
| 指纹 | 服务端可以把负载的指纹（fingerprint）与键一起保存，用来发现**同一个键被用于不同请求** |
| 过期 | 资源应当（SHOULD）定义过期策略并写入文档 |
| 错误 | 缺少键 `400`，同键不同负载 `422`，原请求处理中重试 `409` |

有两点在实践中很重要。

**第一，值是 String，所以引号才是规范形式。** 结构化头语法中字符串用双引号包裹：

```http
Idempotency-Key: "8e03978e-40d5-43e8-bc93-6894a57f9324"
```

草案的示例也是这样写的。但 Stripe、Adyen 等已有 API 一直接受不带引号的值，所以**接收时两种都允许，存储时去掉引号**更稳妥。如果你在新写客户端，就按草案加引号。

**第二，草案没有定义“这是重放”的头。** 它只要求返回与原始请求相同的状态码和正文，之后由服务端自行决定。我在重放响应上加 `Idempotent-Replayed: true`，因为在日志里能立刻分清“我在看第一次的响应”还是“我在看缓存下来的响应”。

完整的往返过程是这样。

```mermaid
sequenceDiagram
  autonumber
  participant C as "客户端"
  participant A as "API 服务器"
  participant D as "PostgreSQL"
  participant P as "支付服务商"
  C->>A: "POST /orders + Idempotency-Key"
  A->>D: "占用键 (INSERT ... ON CONFLICT DO NOTHING)"
  D-->>A: "1 行 = 本次请求持有该键"
  A->>P: "发起授权"
  P-->>A: "授权成功"
  A->>D: "state=completed，保存响应正文"
  A-->>C: "201 Created"
  Note over C,A: "响应丢失 (客户端超时)"
  C->>A: "用同一个键重试"
  A->>D: "查询同一个键"
  D-->>A: "completed + 已保存的响应"
  A-->>C: "201 Created (重放，只扣款一次)"
```

草案里的 `409` 对应的是**第 3 行和第 6 行之间**插进来的重试。原始请求还在等支付服务商返回时，服务器必须回答“这个键已经有一个请求在处理中”。

## 一张 PostgreSQL 表就够了

幂等存储最常见的错误是**先查询再插入**。

```sql
-- 不要这样写
SELECT ... FROM idempotency_key WHERE key = ?;  -- 没有行
INSERT INTO idempotency_key ...;                -- 两个请求同时到这里
```

同一瞬间查询的两个请求都看到“没有行”，于是都插入。应用层代码堵不住这个窗口。**只有唯一约束才是可靠的裁决者。**

```sql
CREATE TABLE idempotency_key (
    scope                  text        NOT NULL,   -- 租户 + API 凭证
    key                    text        NOT NULL,   -- 客户端发送的值（已去掉引号）
    fingerprint            bytea       NOT NULL,   -- method + path + 规范化正文的 SHA-256
    state                  text        NOT NULL DEFAULT 'in_progress'
                           CHECK (state IN ('in_progress', 'completed')),
    locked_at              timestamptz NOT NULL DEFAULT now(),  -- 租约开始时间
    response_status        int,
    response_content_type  text,
    response_body          bytea,
    created_at             timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (scope, key)
);

-- 过期清理任务使用
CREATE INDEX idempotency_key_expires_at ON idempotency_key (created_at);
```

这个设计里四个细节都很关键。

- **`PRIMARY KEY (scope, key)`**：只对键做唯一约束，会让租户 A 猜到租户 B 的键并读到别人的响应。草案的 Security Considerations 建议的正是这种复合键。`scope` 里放租户 ID 和 API 凭证。
- **`fingerprint` 用 `bytea`**：把哈希存成 hex 字符串会大一倍。SHA-256 是 32 字节。
- **`locked_at` 是看门狗**：持有键的 worker 死掉后，行会永远停在 `in_progress`。要设租约时长，超时的行由别的请求接手。
- **响应正文也要存**：只存状态码的话，重试的客户端只拿到 `201`，拿不到 `id`。`Content-Type` 一并保存。

占用键只有一句话。

```sql
INSERT INTO idempotency_key (scope, key, fingerprint)
VALUES (:scope, :key, :fp)
ON CONFLICT (scope, key) DO NOTHING;
```

**返回 1 行，说明本次请求是这个键的主人。** 返回 0 行，说明已经有人抢先，需要去看已有的行。这里 PostgreSQL 的行为很重要：如果插入同一个键的事务还没提交，第二个 `INSERT` 会**等待**而不是猜测。这样“还在处理”和“已经完成”就不会混淆。但等待会占着连接，所以占用要放在短事务里，真正的处理放在事务外。

分支有四条。

```mermaid
flowchart TD
  S["POST / PATCH + Idempotency-Key"] --> V{"格式校验通过?"}
  V -- "否" --> E400["400 + application/problem+json"]
  V -- "是" --> I["INSERT ... ON CONFLICT DO NOTHING"]
  I --> R{"插入 1 行?"}
  R -- "是" --> RUN["执行真正的工作"]
  R -- "否" --> SEL["锁定并读取已有行 (FOR UPDATE)"]
  SEL --> F{"fingerprint 一致?"}
  F -- "否" --> E422["422 键已被使用"]
  F -- "是" --> ST{"state"}
  ST -- "completed" --> REP["重放已保存的状态和正文"]
  ST -- "in_progress / 租约有效" --> E409["409 + Retry-After"]
  ST -- "in_progress / 租约过期" --> RUN
```

这个顺序有原因：**指纹检查必须放在状态检查之前**。反过来的话，把键误用到别的请求上的客户端就会收到**别人的响应**。草案也明确规定，指纹不一致时不能返回原请求的结果。

### Spring Boot 实现

在 Spring MVC 里侵入最小的位置是 `OncePerRequestFilter`。`@RequestBody` 反序列化之后原始字节就取不到了，所以在过滤器里包装请求并计算指纹。

```java
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 10)
public class IdempotencyFilter extends OncePerRequestFilter {

    private static final Set<String> METHODS = Set.of("POST", "PATCH");

    private final IdempotencyStore store;

    public IdempotencyFilter(IdempotencyStore store) {
        this.store = store;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res,
                                    FilterChain chain) throws ServletException, IOException {
        String header = req.getHeader("Idempotency-Key");
        if (header == null || !METHODS.contains(req.getMethod())) {
            chain.doFilter(req, res);
            return;
        }
        String key = IdempotencyKeys.normalize(header);      // 去引号，校验长度和字符集
        if (key == null) {
            writeProblem(res, 400, "Idempotency-Key is malformed");
            return;
        }

        var request = new ContentCachingRequestWrapper(req, 1_048_576);
        byte[] body = request.getInputStream().readAllBytes();   // 已缓存，控制器可以再读
        byte[] fp = IdempotencyKeys.fingerprint(req.getMethod(), req.getRequestURI(), body);
        String scope = IdempotencyKeys.scopeOf(req);              // 租户 + 凭证

        switch (store.claim(scope, key, fp)) {
            case IdempotencyStore.Replay r -> {
                res.setStatus(r.status());
                if (r.contentType() != null) res.setContentType(r.contentType());
                res.setHeader("Idempotent-Replayed", "true");
                res.getOutputStream().write(r.body());
            }
            case IdempotencyStore.InProgress ignored ->
                writeProblem(res, 409, "A request is outstanding for this Idempotency-Key");
            case IdempotencyStore.Mismatch ignored ->
                writeProblem(res, 422, "Idempotency-Key is already used");
            case IdempotencyStore.Proceed ignored -> {
                var response = new ContentCachingResponseWrapper(res);
                chain.doFilter(request, response);                // 控制器和服务在这里执行

                byte[] out = response.getContentAsByteArray();    // 先复制，用于重放
                int status = response.getStatus();
                if (status < 500) {
                    store.complete(scope, key, status, response.getContentType(), out);
                } else {
                    store.release(scope, key);                    // 仅在确定没有副作用时
                }
                response.copyBodyToResponse();                    // 真正写给客户端
            }
        }
    }
}
```

注意传给 `ContentCachingRequestWrapper` 的缓存上限。超过上限后缓存会被截断，**指纹就和真实正文不一致**。如果 API 接受大文件上传，要么在过滤器前面看 `Content-Length` 直接返回 `413`，要么改成按字段计算指纹。

存储侧是两个短事务方法。

```java
@Component
public class IdempotencyStore {

    public sealed interface Claim permits Proceed, Replay, InProgress, Mismatch {}
    public record Proceed() implements Claim {}
    public record Replay(int status, String contentType, byte[] body) implements Claim {}
    public record InProgress() implements Claim {}
    public record Mismatch() implements Claim {}

    private static final Duration LEASE = Duration.ofSeconds(30);
    private final JdbcClient jdbc;
    private final TransactionTemplate tx;

    public Claim claim(String scope, String key, byte[] fp) {
        int inserted = jdbc.sql("""
                INSERT INTO idempotency_key (scope, key, fingerprint)
                VALUES (:scope, :key, :fp)
                ON CONFLICT (scope, key) DO NOTHING
                """)
            .param("scope", scope).param("key", key).param("fp", fp)
            .update();
        if (inserted == 1) return new Proceed();

        return tx.execute(t -> {
            var row = jdbc.sql("""
                    SELECT fingerprint, state, locked_at,
                           response_status, response_content_type, response_body
                      FROM idempotency_key
                     WHERE scope = :scope AND key = :key
                     FOR UPDATE
                    """)
                .param("scope", scope).param("key", key)
                .query(KeyRow.class).optional().orElse(null);

            if (row == null) return new Proceed();              // 与清理任务撞上了
            if (!MessageDigest.isEqual(row.fingerprint(), fp)) return new Mismatch();
            if ("completed".equals(row.state()))
                return new Replay(row.responseStatus(), row.responseContentType(), row.responseBody());
            if (row.lockedAt().isAfter(Instant.now().minus(LEASE))) return new InProgress();

            jdbc.sql("UPDATE idempotency_key SET locked_at = now() WHERE scope = :scope AND key = :key")
                .param("scope", scope).param("key", key).update();
            return new Proceed();                               // 接手死掉请求留下的键
        });
    }
}
```

`row == null` 这个分支确实会偶尔出现：过期清理任务在你的 `INSERT` 和 `SELECT` 之间把那行删了。这时从 `INSERT` 重新尝试（三次足够）。不加这个重试，就会出现“找不到键、也处理不了”的请求。

## 放进同一个事务，还是分开提交

这是设计分歧最大的地方。答案取决于**副作用离数据库有多远**。

| 副作用 | 建议 | 原因 |
|---|---|---|
| 只有数据库写入（订单、帖子、积分） | **一个事务**：占用键 → 执行 → 保存响应 → 提交 | 回滚时键行一起消失，重试会立刻重新执行。不存在“到底做没做”的模糊区间 |
| 调用外部 API（支付、物流、通知） | **先提交占用 → 调用外部 → 再提交响应** | 外部调用无法回滚。中途死掉要靠租约过期后接手收尾 |

用第一种方式时，把过滤器里的 `claim` 去掉，改在**服务方法内部**用 `TransactionTemplate` 把三步包成一个事务。

```java
public OrderResponse create(Long tenantId, String key, CreateOrderRequest req) {
    byte[] fp = IdempotencyKeys.fingerprint("POST", "/orders", req);
    return tx.execute(t -> {
        var claim = store.claimInTx(tenantId, key, fp);   // 在同一事务里 INSERT
        if (claim instanceof IdempotencyStore.Replay r) return r.asOrderResponse();
        if (claim instanceof IdempotencyStore.InProgress) throw new IdempotencyConflictException();
        if (claim instanceof IdempotencyStore.Mismatch) throw new IdempotencyMismatchException();

        OrderResponse created = orderService.place(tenantId, req);   // 实际创建订单
        store.completeInTx(tenantId, key, 201, created);             // 响应一起保存
        return created;
    });
}
```

好处是**不存在“订单创建了但幂等键没留下”的状态**，因为两者在同一次提交里。但如果中间夹着外部支付，就做不到这一点。

涉及外部调用时，把键当成一个**小工作流**。这和 Brandur Leach 为 Stripe 总结的方式同源。在行上留 `recovery_point` 列，记录 `started` → `payment_authorized` → `completed` 这样的进度点，接手的请求就能判断是从头重做，还是从授权之后接着做。但接手要小心。

> 租约过期只说明 worker 慢，不说明它死了。卡住的 worker 可能稍后醒来去授权支付，而新的持有者也授权一次，客户就被扣两次。所以**务必把你们自己的幂等键也发给支付服务商**（大多数网关都接受 `Idempotency-Key`）。这样即使你的键被处理两次，扣款也只有一次。

键的生命周期用一张状态图就能说完。

```mermaid
stateDiagram-v2
  state "执行中" as IP
  state "已完成" as DONE
  [*] --> IP: 键首次使用
  IP --> DONE: 保存响应
  IP --> IP: 租约过期后被其他请求接手
  DONE --> [*]: 保存期限过后删除
```

## 5xx 和 4xx 要不要保存

一旦决定保存响应，就很想全部都存。但策略搞错，客户端会**永远重放一个失败响应**。

| 结果 | 是否保存 | 重试时 |
|---|---|---|
| 2xx | 保存 | 原样重放保存的状态和正文 |
| 4xx — 请求校验失败（400、422） | 不保存 | 用同一个键重发时重新校验 |
| 4xx — 业务拒绝（库存不足等） | 自行决定 | 保存就得到同样的答案，不保存就再试。**建议保存，给出同样的答案** |
| 429、503 | 不保存 | 服务器没有处理请求，允许重试 |
| 5xx | 不保存（或等待租约过期） | 确认没有副作用后才重新执行 |

Stripe API v1 的做法略有不同：**端点开始执行后，连 500 也会保存**，同键重试时返回那个 500；而校验失败、并发冲突这些还没开始执行的请求则不保存。两者背后的原则是一致的：**以“执行是否已经开始”来决定是否保存**。

409 和 422 不保存。它们不是结果，而是某一瞬间的事实。409 几秒后就消失，422 说明客户端误用了键。

## 在前面加 Redis 的时候

查询变多时，会想在前面加 Redis。可行，但**不能让 Redis 成为真相来源**。

```bash
# 常见写法
SET idem:{tenant}:{key} "in_progress" NX PX 30000
```

这一行是原子的，确实能挡住并发请求。问题在后面。

- **TTL 比处理时间短时**，第二个请求就会通过并重复执行。处理时间不稳定的话，TTL 再长早晚也会被突破。
- **Redis 重启或故障切换时**，键会消失。取决于 AOF/RDB 配置，可能丢几秒到几十秒的写入，这期间的重试就是重复。
- **存响应正文很别扭。** 一旦重放正文也进了 Redis，它的淘汰策略就成了 API 契约。

所以生产系统常用**两层**：Redis 是快速的第一道过滤（把同一个键的洪峰挡在数据库之外），**最终裁决由 PostgreSQL 的唯一约束来做**。Redis 的 `NX` 失败时先返回 409，但如果数据库里的行是 `completed`，就重放响应。即使 Redis 整个丢了，数据库仍是最后的防线。

反过来，如果只需要在**单实例内**去重（比如防止批处理重复启动），Redis 一个就够。即便如此，TTL 也要按“最长处理时间 × 3”留余量，并测量处理时间。

## 真实服务是怎么做的

| | Stripe API v1 | Stripe API v2 | Adyen | IETF draft-09 |
|---|---|---|---|---|
| 请求头 | `Idempotency-Key` | `Idempotency-Key` | `idempotency-key` | `Idempotency-Key`（String） |
| 保存期限 | 24 小时 | 30 天 | 7–14 天 | 由服务端公开 |
| 适用方法 | `POST`（`DELETE` 无效） | `POST`、`DELETE` | `POST` | `POST`、`PATCH` |
| 同键重试 | 重放第一次的响应（含 500） | 继续失败的工作，返回更新的响应 | 返回第一次的响应 | 与意图一致的响应 |
| 处理中重试 | — | — | `409`/`422`，错误码 704 | `409` |
| 键被复用于不同正文 | 报错 | — | — | `422` |
| 键长度 | 255 字符 | 255 字符 | 64 字符 | 由服务端决定 |

这张表值得一读。**保存期限就是“重试窗口”**。24 小时对支付 API 足够；30 天反映了 v2 客户端可能重试得慢得多。Adyen 用 7–14 天，并把键在**公司账户级别**做唯一，这正是草案 `scope` 概念的实际应用。

Adyen 的文档里有一句很实用的话：同一个键的两个请求同时到达时，**一个会被处理，另一个收到 transient error**，并且那个响应带 `transient-error: true` 头，表示**“稍后可以用同一个键重发”**。只抛 409 却不告诉客户端“什么时候可以再来”的 API，会让客户端只能猜。加 `Retry-After` 或者像 Adyen 这样的明确信号会更好。

## 客户端才是大多数失败的地方

服务端做得再好，如果客户端**每次重试都生成新的 UUID**，就完全没有意义。这比想象中常见：在重试循环里调用 `UUID.randomUUID()`，或者手机 App 发完请求就崩溃、重启后生成新键。

客户端要守三条。

1. **一个用户意图一个键。** 用户按下“支付”时生成，一直用到收到成功响应。
2. **发送前持久化。** App 崩溃重启后还要用同一个键。把 `(意图, 键)` 存在 `localStorage` 或 SQLite 里，成功响应后删掉。
3. **重试用指数退避加抖动。** 重试洪峰会拖长服务器宕机的时间。

`4xx` 里，`409` 是“可以重试”的信号，`422` 是**不能重试**的信号（要重新生成键）。`400` 说明根本没带键，是客户端的 bug。

## 剩下的坑

**指纹规范化。** 同一个请求却被算出不同的指纹，正常的重试会被 422 拒绝。常见原因是 JSON 对象键的顺序、省略的默认值（省略 `currency` 与明确写 `"USD"`）、客户端每次都加的时间戳。两种做法：

- **对原始字节做哈希**：实现简单，正文原样保留。代价是键顺序不同就成了另一个请求。
- **规范化后再哈希**：按固定字段顺序序列化 DTO，补齐默认值后哈希。像时间戳这类每次都变的字段放进排除列表。

小服务可以从原始哈希开始，等 422 真的出现了再改成规范化。

**指纹里放什么。** 草案只说“负载的指纹”。实践中放 `method + path + 正文`。少了 path，同一个键就能用在 `/orders` 和 `/refunds` 上，于是另一类请求会重放到这边的响应。`scope` 里放租户也是同样的道理。

**不要把个人信息放进键。** 用邮箱或手机号做键，会永远留在日志和监控里。草案也推荐 UUID。

**不要在 GET、DELETE 上发送。** 它们本来就幂等，只会浪费存储。

**幂等键不等于 exactly once。** 它只在**客户端的重试窗口内**防止重复执行。内部的异步消费者（Kafka consumer、批处理）处理同一个事件两次是另一个问题，要用事件 ID 去重或 outbox 模式解决。幂等键擅长解决的是一个很窄的问题：HTTP 请求的重试。

**网关的重试也必须用同一个键。** 如果负载均衡或服务网格在 5xx 时自动重试却生成了新键，重复就发生在应用前面。检查每一层有重试策略的组件是否**原样保留了原始请求头**。

## 过期与清理

键会无限堆积。支付 API 每秒 100 次，一天就是 864 万行，一个月 2.6 亿行。两种策略：

- **批量删除**：循环执行 `DELETE FROM idempotency_key WHERE created_at < now() - interval '24 hours' LIMIT 10000;`。需要 `created_at` 索引，用 `LIMIT` 让锁保持短时间。
- **分区**：按 `created_at` 做按天分区，旧分区直接 `DROP`。没有大批量删除的 vacuum 负担，运维更轻松。

无论哪种，**都要把保存期限写进 API 文档**。草案以 RECOMMENDED 要求这一点，客户端也需要知道“能用同一个键重试到什么时候”。

## 检查清单

- [ ] 唯一约束是 `(scope, key)` 吗？`scope` 里有租户和凭证吗？
- [ ] 是 `INSERT ... ON CONFLICT` 占用键，而不是先查再插吗？
- [ ] 指纹检查在状态检查之前吗？
- [ ] `in_progress` 有租约时长，并且有过期键的接手路径吗？
- [ ] 连响应**正文**都保存下来重放吗？`Content-Type` 呢？
- [ ] 5xx 不保存吗？策略是否统一以“执行是否开始”为准？
- [ ] 409 上带了 `Retry-After` 或可重试的信号吗？
- [ ] 调用外部支付服务商时也另发了幂等键吗？
- [ ] 客户端在重试之间保留键吗？App 重启后也是？
- [ ] 有过期策略，并且已经公开在文档里吗？

幂等键不是多么花哨的技术。一张表、一个唯一约束、一个“执行是否开始”的问题，就解决了大部分。但这三样里少一样，双重扣款就会悄无声息地发生，而到那时候已经晚了。
