---
layout: post
title: "API限流实战设计 — Token Bucket、Sliding Window、GCRA与Redis Lua"
summary: "把「每秒十个请求」这一行真正守住的五种算法（Fixed Window、Sliding Window Log 与 Counter、Token Bucket、GCRA），按内存、边界突发、重试时刻的可得性逐一比较，并用 Redis Lua 把读、判断、写收进一个原子操作，写出 Token Bucket 与 GCRA 脚本。接着是 draft-ietf-httpapi-ratelimit-headers-12 的 RateLimit-Policy、RateLimit、RateLimit-Partition 头部与 429 响应设计，Exponential Backoff + Full Jitter 的客户端，以及 Fail-open/Fail-closed 的取舍和键层级设计。"
image: /img/og/api-rate-limiting-design-zh.png
image_alt: "API限流实战设计 — Token Bucket、Sliding Window、GCRA与Redis Lua"
category: 开发
lang: zh
ref: api-rate-limiting-design
permalink: /zh/posts/api-rate-limiting-design/
---

<dl class="facts">
  <div><dt>算法</dt><dd>5<small> 种</small></dd></div>
  <div><dt>GCRA 状态</dt><dd>O(1)<small> · 一个 TAT</small></dd></div>
  <div><dt>标准草案</dt><dd>-12<small> 2026-11-20</small></dd></div>
  <div><dt>判定往返</dt><dd>1<small> 次 EVALSHA</small></dd></div>
</dl>

## 写下「每秒十个」的那一刻就消失的东西

在 API 文档里写 `10 requests/second` 很容易，让它真的成立是另一件事。三台服务器就各数各的，实际放出去每秒三十个；网关叠了两层就数两遍，守规矩的客户端先被挡住。超过上限时返回 429，客户端就开始重试，而重试又越过上限、再叫来更多重试。

生产上真正出问题的就四件事。

- **在哪里数**：进程本地计数器会把上限乘以实例数。上限必须在共享存储里数，通常就是 Redis。
- **数什么**：只数请求数，`GET /items/1` 和一次三秒的报表生成都算一件。接口要能设不同权重。
- **怎么数**：读、判断、写之间被别的请求插进来，就会超限放行。
- **超了之后告诉客户端什么**：只给 `429`，客户端不知道什么时候再来，重试风暴就是这么来的。

本文按这个顺序处理四件事。先比较五种算法「存什么、保证什么」，再把 Token Bucket 和 GCRA 用 Redis Lua 实现；然后是标准草案规定的响应头与 429 设计；最后是故障时先保什么（Fail-open / Fail-closed）和键的设计。

## 1. 五种算法：存什么，保证什么

实现同一个上限有很多办法，差别几乎全在 **拿什么当状态**。

### 1.1 Fixed Window — 一个计数器

最简单。每个窗口一个键，`INCR`。

```text
rl:{user:42}:202612030930  →  INCR，第一个请求时 EXPIRE 60
```

内存 O(1)，一条 Redis 命令。问题在 **窗口边界**。100 件/60 秒、窗口对齐到整分时，客户端可以在 11:59:30 发 100 件，12:00:30 再发 100 件。60 秒里过去 200 件，是文档所写上限的两倍。

### 1.2 Sliding Window Log — 存下每个时刻

每个请求的时间戳塞进 `ZSET`，把滑出窗口的删掉再计数。

```text
ZREMRANGEBYSCORE rl:{user:42}:log 0 (now-60000)
ZCARD              rl:{user:42}:log
ZADD               rl:{user:42}:log now now
```

精确，没有边界突发。代价是内存 O(N)：上限 1000 件/分时一个键就有 1000 个成员，十万活跃用户就是一亿个。**只该用在限额小又要准确的地方**——OTP 发送 5 件/10 分钟、登录失败 5 件/15 分钟。

### 1.3 Sliding Window Counter — 两个计数器的加权平均

内存介于 Fixed Window，准确度接近 Sliding Window Log。只保留两个计数器，把上一个窗口的剩余量按当前窗口已过去的比例打折。

```text
estimated = prev_count * (1 - elapsed_ratio) + curr_count
```

当前窗口过去 15 秒，上一个窗口就只算 75%。这假设上一窗口的请求均匀分布，实际并不均匀，但误差小到生产上无所谓。Fixed Window 的两倍突发基本消失，内存仍是 O(1)。

在 Redis Cluster 上两个键必须同槽，所以哈希标签是 **必须**：

```text
{rl:user:42}:cur , {rl:user:42}:prev
```

### 1.4 Token Bucket — 有意允许突发

桶里放令牌，每来一个请求取走一些。令牌按固定速率补回，最多补到桶的容量。

- `capacity` — 允许的瞬时最大突发
- `refill` — 每秒补多少（平均速率）

它的好处是，想说的策略恰好就是能表达的策略：**守住平均，放过尖峰**。手机 App 打开一个页面时同时发二十个请求是正常用法，挡掉它，用户只会觉得 App 卡。Token Bucket 守住每分钟 100 的平均，同时允许最多 100 件立刻通过。

状态是一个哈希里的 `tokens` 和 `last_refill`，O(1)。

### 1.5 GCRA — 不用计时器的漏桶

GCRA（Generic Cell Rate Algorithm）来自 ATM 时代，现在是 API 网关里最干净的选择。效果等同漏桶，却不靠后台 tick、不靠计时器，只用 **一个标量**。

这个标量是 `TAT`（Theoretical Arrival Time），可以读作「这个客户端下一次最早可以到达的理论时刻」。

```text
T    = w / q                 发放间隔      (60秒 / 100件 = 600ms)
tau  = (burst - 1) * T       突发容差      (99 * 600ms = 59.4秒)

tat  = max(tat, now)         空闲后窗口已排空
allow_at = tat - tau

now >= allow_at  →  放行，tat = tat + T * cost
now <  allow_at  →  拒绝，retry_after = allow_at - now
```

`tat - tau` 就是「现在能让它通过的最早时刻」。放行一个请求会把 `tat` 往后推 `T`，所以连续请求只能每隔 `T` 通过一次；`tau` 那段余量让最多 `burst` 件可以连着过。没有边界突发，因为窗口不是固定的，`tat` 跟着流量走。

GCRA 在生产上特别好用的原因是 **拒绝时 `retry_after` 直接就有**：`allow_at - now` 就是等待时间。Token Bucket 要算 `(cost - tokens) / refill`，Sliding Window Counter 还得解「权重什么时候归零」。

### 1.6 对比

| 算法 | 状态 | 内存 | 边界突发 | 瞬时突发 | 重试时刻 | 适合 |
|---|---|---|---|---|---|---|
| Fixed Window | 一个计数器 | O(1) | 最多两倍 | 都压在窗口末尾 | 下个窗口开始 | 内部批处理、简单配额 |
| Sliding Window Log | 时刻 ZSET | O(N)/键 | 无（精确） | 无 | 最旧一条滑出时 | OTP、登录等小限额 |
| Sliding Window Counter | 两个计数器 | O(1) | 基本没有（近似） | 少量 | 权重耗尽时 | 公开 API 通用 |
| Token Bucket | tokens, ts | O(1) | 无 | 到 capacity | 下次补充时 | 允许突发的 API、SDK |
| GCRA | 一个 TAT | O(1) | 无 | 到 burst | `allow_at - now` | 网关、边缘 |

```mermaid
flowchart TB
  subgraph FIXED["固定窗口 · 100件/分 · 整分重置"]
    F1["11:59:30 发 100 件"] --> F2["12:00:00 窗口重置"]
    F2 --> F3["12:00:30 再发 100 件"]
    F3 --> F4["60 秒内过了 200 件<br/>是文档上限的两倍"]
  end
  subgraph SLIDE["滑动计数器 · 加权平均"]
    S1["上一窗口 100 × 剩余比例 0.5"] --> S2["+ 当前窗口 0"]
    S2 --> S3["估计 50 件"]
    S3 --> S4["只再放 50 件<br/>跨过边界也是 100"]
  end
  subgraph GCRA_D["GCRA · T=600ms · 突发 100"]
    G1["tat = 上次放行时刻 + 600ms"] --> G2["now 不早于 tat - 59.4秒 就放行"]
    G2 --> G3["连着发也在第 101 件被拒<br/>retry_after 立刻算出"]
  end
```

## 2. 在 Redis 里做到原子 — 用 Lua 关掉 TOCTOU

算法定了，下一个问题是 **并发**。应用里这么写是错的：

```java
Long count = redis.opsForValue().get(key);   // 读
if (count == null || count < limit) {        // 判断
    redis.opsForValue().increment(key);      // 写
    return true;
}
return false;
```

三步之间会插进别的请求。上限 100、已用 99 时，五十个请求同时进来，五十个都读到 `99`，五十个全过。这就是 TOCTOU（Time-of-check to time-of-use）竞态。负载越高漏得越多——恰好是最需要限流的时候。

Redis 单条命令是原子的，但 **它不会替你把多条命令打包**。`WATCH`/`MULTI` 也能做，但要自己写重试循环，条件一多代码就烂。Lua 脚本才是对的：整个脚本像一条命令一样执行，中间插不进别的客户端的命令。

### 2.1 Token Bucket 的 Lua

```lua
-- KEYS[1] : 桶键（如 {rl:user:42}:tb）
-- ARGV[1] : capacity  突发上限（如 100）
-- ARGV[2] : refill    每秒补充量（如 100/60 = 1.6667）
-- ARGV[3] : cost      本次请求的花费（1，批量查询 10）
-- 返回     : { allowed, remaining, retry_after_ms }

local capacity = tonumber(ARGV[1])
local refill   = tonumber(ARGV[2])
local cost     = tonumber(ARGV[3])

-- 用 Redis 的时钟，不用应用服务器的。脚本执行期间它是定值。
local t   = redis.call('TIME')
local now = tonumber(t[1]) + tonumber(t[2]) / 1000000

local b = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(b[1])
local ts     = tonumber(b[2])

if tokens == nil or ts == nil or ts > now then
  tokens = capacity          -- 首次见到这个键，或时钟倒退了
  ts = now
end

tokens = math.min(capacity, tokens + (now - ts) * refill)

local allowed = 0
if tokens >= cost then
  tokens  = tokens - cost
  allowed = 1
end

-- 桶满了就没什么可看的，键留到那时即可
local ttl_ms = math.ceil((capacity - tokens) / refill * 1000) + 1000
redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], ttl_ms)

local retry_after_ms = 0
if allowed == 0 then
  retry_after_ms = math.ceil((cost - tokens) / refill * 1000)
end

return { allowed, math.floor(tokens), retry_after_ms }
```

几点说明：

- **时钟**：`redis.call('TIME')` 在整个脚本执行期间返回同一个值，保证运行是确定的。改成传应用服务器的 `System.currentTimeMillis()`，服务器之间每一丝时钟偏差都会多补或少补令牌：三台各差一秒，那一秒里补充速度就是两倍。
- **浮点**：令牌存成小数，Redis 会用 `%.17g` 序列化。嫌精度不踏实可以存整数毫令牌（`tokens * 1000`）。
- **TTL**：不设就永远留着。设成「桶补满所需时间 + 1 秒」，到那时即使键不存在也会以 `capacity` 起步，结果一样。
- **时钟倒退**：`ts > now` 时重置为 `capacity`，避免 NTP 回拨时出现负的流逝时间。

### 2.2 GCRA 的 Lua

```lua
-- KEYS[1] : GCRA 键（如 {rl:user:42}:gcra）
-- ARGV[1] : emission  发放间隔 T（微秒，如 600000）
-- ARGV[2] : tau       突发容差（微秒，如 99 * 600000）
-- ARGV[3] : cost      本次请求的花费
-- 返回     : { allowed, remaining, retry_after_ms, window_ms }

local emission = tonumber(ARGV[1])
local tau      = tonumber(ARGV[2])
local cost     = tonumber(ARGV[3])

local t   = redis.call('TIME')
local now = tonumber(t[1]) * 1000000 + tonumber(t[2])

local tat = tonumber(redis.call('GET', KEYS[1]))
if tat == nil or tat < now then
  tat = now                    -- 第一次，或空闲后窗口已排空
end

local allow_at = tat - tau

if now < allow_at then
  -- 拒绝。要等多久直接就在里面。
  return { 0, 0, math.ceil((allow_at - now) / 1000), 0 }
end

local new_tat = tat + emission * cost
local ttl_ms  = math.ceil((new_tat - now) / 1000) + math.ceil(tau / 1000) + 1000
redis.call('SET', KEYS[1], string.format('%.0f', new_tat), 'PX', ttl_ms)

-- 现在还剩多少：从 allow_at 到 now，每隔 T 能过一个
local next_allow = new_tat - tau
local remaining  = math.floor((now - next_allow) / emission) + 1
local window_ms  = math.ceil((next_allow + remaining * emission - now) / 1000)

return { 1, remaining, 0, window_ms }
```

`remaining` 是「现在立刻还能过几件」。`window_ms` 是「这些用完之后下一件打开的时刻」，可以直接当作响应头里的有效窗口（`w`）。

命令只有 `GET` 和 `SET` 两条。Sliding Window Log 每个请求要 `ZADD`+`ZREMRANGEBYSCORE`+`ZCARD` 三条，还要堆成员；GCRA 是一个键里一个数。边缘每秒数万请求的地方，这点差别就是全部。

```mermaid
flowchart LR
  A["请求到达"] --> B["tat = max(tat, now)"]
  B --> C["allow_at = tat - tau"]
  C --> D{"now >= allow_at ?"}
  D -->|"是 · 放行"| E["tat = tat + T × cost"]
  E --> F["remaining = 现在还能过的件数"]
  D -->|"否 · 拒绝"| G["retry_after = allow_at - now"]
  F --> H["429 + Retry-After + RateLimit 头"]
  G --> H
```

### 2.3 EVALSHA 与 NOSCRIPT

每个请求都把整段脚本发过去，正文会吃掉带宽。`SCRIPT LOAD` 一次，之后用 `EVALSHA` 只发哈希。Redis 重启或有人执行 `SCRIPT FLUSH`，哈希就没了，报 `NOSCRIPT`，需要 `SCRIPT LOAD` 后重试一次。Spring Data Redis 的 `DefaultRedisScript` 默认就做这件事（`EVALSHA` → `NOSCRIPT` → `EVAL`）；自己写客户端时一定要补上。

### 2.4 在 Redis Cluster 上

- 脚本碰多个键时，**所有键必须在同一个槽**。加哈希标签如 `{rl:user:42}:gcra`，由 `rl:user:42` 决定槽位；不加就报 `CROSSSLOT`。
- GCRA 只有一个键，没问题。Sliding Window Counter 必须写成 `{rl:user:42}:cur` / `{rl:user:42}:prev`。
- 在脚本里用 `KEYS[1]..':prev'` 现造键，集群不知道它的槽位。标签一致时能跑，但能传两个 `KEYS` 就传。
- 一个热门用户每秒十万请求会把那个槽烧热。用户级别的上限之外，再配一个总量上限（把令牌桶拆到多个槽），才安全。

```mermaid
sequenceDiagram
  participant C as 客户端
  participant G as API网关
  participant S as Lua脚本
  participant R as Redis

  C->>G: POST /orders 带 Idempotency-Key
  G->>S: EVALSHA gcra 1 key 600000 59400000 1
  Note over S: 读、判断、写在一条命令里完成
  S->>R: GET tat
  R-->>S: 1764720000000000
  S->>R: SET tat PX 61000
  S-->>G: 1, 42, 0, 600
  G-->>C: 201 Created + RateLimit api a=42 w=1 c=1
  Note over C,G: 过一会儿额度用尽
  C->>G: POST /orders
  G->>S: EVALSHA gcra 1 ...
  S-->>G: 0, 0, 240, 0
  G-->>C: 429 + Retry-After 1 + RateLimit api a=0 w=1
```

## 3. 怎么告诉客户端它超了

只返 429 不够。客户端得知道 **什么时候再来**、**还剩多少**、**下次是不是同样的额度**，才会自己减速。每个 API 各定一套，SDK 就没法做。所以 IETF HTTPAPI 工作组在标准化这套响应头。

当前版本是 **`draft-ietf-httpapi-ratelimit-headers-12`，2026-11-20 发布**，定义了三个响应字段。

### 3.1 RateLimit-Policy — 服务器定的策略

```http
RateLimit-Policy: burst;q=100;w=60,"daily";q=1000;w=86400
```

- `q` — 配额（必需），单位默认是请求数。
- `qu` — 配额单位：`requests`（默认）、`content-bytes`、`concurrent-requests`。并发限制用 `qu="concurrent-requests"` 表达。
- `w` — 窗口长度（秒），只支持整数秒，不支持亚秒。
- `pk` — 分区键（字节序列），即按什么划分来计数。
- 策略标识符是 token 或字符串，大小写不敏感：`daily`、`DAILY`、`"daily"` 是同一个策略。

### 3.2 RateLimit — 此刻的状态

```http
RateLimit: default;a=50;w=30
```

- `a` — **available**，剩余配额（必需）。草案 11/12 把原来的 `r`（remaining）改成了 `a`。
- `w` — **effective window**，即「在这几秒内不会超过剩余量」的那段时间。原来的 `t`（reset）改成了 `w`。
- `pk` — 这次请求所属的分区键。
- `c` — **cost**，这次请求实际花掉的量。有 `c`，客户端就不用靠相邻响应的 `a` 差值去推还能发几件——并发一多那个差值就不可信。

`w` 用 **相对秒** 而不是绝对时刻，是刻意的。绝对时刻要求客户端和服务器时钟同步，而这件事经常坏；绝对时刻还会让所有人卡在同一个瞬间回来（thundering herd）。相对秒两个问题都避开。

两个字段都 **不得出现在 trailer 段**（MUST NOT），接收方必须忽略 trailer 里的值（MUST）。服务器一般在写响应头时就已经判完了，而 trailer 又容易被中间代理丢掉。

### 3.3 RateLimit-Partition — 这一版新加的字段

```http
RateLimit-Partition: "api";user_id;method
```

它用名字告诉客户端配额按哪些维度切分。`user_id`、`client_id`、`method` 是初始注册的维度。有这个字段，通用 HTTP 客户端不必读 API 文档，就能算出「下一个请求落在哪个分区」，提前减速。写成 `method=GET` 这种固定值，表示该策略只适用于 GET。

服务器把实际的分区键放进 `RateLimit` 的 `pk`，类型是字节序列。比如 `user_id=alice`、`method=GET`，就把维度按字典序排列，把 `GET`、`0x1F`、`alice` 依次拼接，再编码成 Structured Fields 的字节序列：

```http
RateLimit: "api";a=99;w=60;pk=:R0VUH2FsaWNl:
```

### 3.4 429 响应与 Problem Details

```http
HTTP/1.1 429 Too Many Requests
Content-Type: application/problem+json
Cache-Control: no-store
Retry-After: 1
RateLimit-Policy: "api";q=100;w=60
RateLimit: "api";a=0;w=1;c=1

{
  "type": "https://iana.org/assignments/http-problem-types#quota-exceeded",
  "title": "Too Many Requests",
  "status": 429,
  "violated-policies": ["api"]
}
```

- `Retry-After` 用秒（`1`）或 HTTP-date 都行，秒对时钟偏差更稳。
- 同时有 `RateLimit` 和 `Retry-After` 时，**以 `Retry-After` 为准**，草案就是这么定的。我们的服务器直接把 GCRA 的 `retry_after` 放进去。
- 每个 429 都加 `Cache-Control: no-store`。缓存住的 429 发给别人，就是一次冤枉的封禁。草案也说，来自缓存的响应上的 `RateLimit` 应当忽略，因为值已经过期。
- `violated-policies` 是 RFC 9457 Problem Details 的扩展成员，说明撞的是哪条策略。同时跑多个窗口（`burst` 和 `daily`）时，撞的是哪一条很重要。

### 3.5 服务端实现 — Spring Boot 过滤器

包住 GCRA 脚本的过滤器。策略按路径选，Redis 挂掉时的行为按策略定（第 4 节）。

```java
@Component
@RequiredArgsConstructor
public class RateLimitFilter extends OncePerRequestFilter {

    private final StringRedisTemplate redis;
    private final RateLimitProperties props;
    private final LocalBucket local;          // Redis 故障时的内存兜底

    private final DefaultRedisScript<List> gcra =
            DefaultRedisScript.of(new ClassPathResource("ratelimit/gcra.lua"), List.class);

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res,
                                    FilterChain chain) throws ServletException, IOException {

        RateLimitProperties.Policy p = props.policyFor(req);
        String partition = p.partitionKey(req);            // "u:42", "ip:1.2.3.4"
        Decision d = check(partition, p, p.cost(req));

        res.setHeader("RateLimit-Policy", p.policyHeader());        // "api";q=100;w=60
        res.setHeader("RateLimit", p.limitHeader(d, p.cost(req)));  // "api";a=42;w=1;c=1

        if (!d.allowed()) {
            res.setStatus(429);
            res.setHeader("Retry-After", Long.toString(d.retryAfterSeconds()));
            res.setHeader("Cache-Control", "no-store");
            res.setContentType("application/problem+json");
            res.getWriter().write("""
                {"type":"https://iana.org/assignments/http-problem-types#quota-exceeded",
                 "title":"Too Many Requests","status":429,
                 "violated-policies":["%s"]}
                """.formatted(p.name()));
            return;
        }
        chain.doFilter(req, res);
    }

    private Decision check(String partition, RateLimitProperties.Policy p, int cost) {
        String key = "{rl:" + partition + "}:" + p.name();   // 哈希标签保证同槽
        try {
            List<?> out = redis.execute(gcra, List.of(key),
                    String.valueOf(p.emissionMicros()),
                    String.valueOf(p.tauMicros()),
                    String.valueOf(cost));
            return Decision.of((Long) out.get(0), (Long) out.get(1),
                    (Long) out.get(2), (Long) out.get(3));
        } catch (RedisSystemException | QueryTimeoutException e) {
            return p.failClosed() ? Decision.closed() : local.tryAcquire(partition, p, cost);
        }
    }
}
```

策略这样表示。`q=100, w=60, burst=100` 得到 `T=600000µs`、`tau=59400000µs`：

```java
public record Policy(String name, long q, long w, long burst) {
    long emissionMicros() { return w * 1_000_000 / q; }
    long tauMicros()      { return (burst - 1) * emissionMicros(); }
    String policyHeader() { return "\"" + name + "\";q=" + q + ";w=" + w; }
    String limitHeader(Decision d, int cost) {
        String w2 = d.allowed()
                ? Long.toString(Math.max(1, d.windowMs() / 1000))
                : Long.toString(Math.max(1, d.retryAfterMs() / 1000));
        return "\"" + name + "\";a=" + d.remaining() + ";w=" + w2 + ";c=" + cost;
    }
}
```

用 GCRA 的 `window_ms` 填 `w` 不是巧合。它正好对上那个定义：剩下的 `a` 件现在能花，下一件在 `w` 秒后打开——也就是草案说的「在这段时间里不会超过 `a`」。

### 3.6 客户端 — Full Jitter

```java
HttpResponse<String> callWithRetry(HttpRequest request, HttpClient client) throws Exception {
    for (int attempt = 0; attempt <= 5; attempt++) {
        HttpResponse<String> res = client.send(request, HttpResponse.BodyHandlers.ofString());

        boolean retryable = res.statusCode() == 429 || res.statusCode() == 503;
        if (!retryable) return res;
        if (attempt == 5) throw new RetryExhausted(res);

        long waitMs = retryAfter(res).orElseGet(() -> {
            long cap = Math.min(20_000, 200L << attempt);          // 200ms → 20s
            return ThreadLocalRandom.current().nextLong(cap + 1);   // full jitter
        });
        Thread.sleep(waitMs);
    }
    throw new IllegalStateException();
}
```

- **只用指数退避不够**。大家都等同样的间隔，就会在同一瞬间一起回来。`full jitter`（`random(0, cap)`）把等待摊开。想要稳定节奏可以用 `decorrelated jitter`。
- **有 `Retry-After` 就听它的**。服务器说一秒，考虑到时钟差，等 1.4 秒左右比卡着点打更安全。
- **重试必须幂等**。429 之后的重试，并不能保证「从未被处理」。网关通常在处理前就挡掉超限请求，但一旦考虑响应丢失，就需要 `Idempotency-Key`。如同前面那篇 [API 幂等键实战设计](/zh/posts/idempotency-key-design/) 所说，用同一个键重试，服务器会返回第一次的响应。两个设计要一起用才完整。
- **`a` 大于 0 不是承诺**。草案明确写了：可用配额为正，不保证下一个请求会被处理。

## 4. 运维 — 先保什么

### 4.1 Redis 挂了怎么办

判定依赖 Redis，Redis 出故障就等于 API 出故障。只有两个选项。

- **Fail-open**：数不了就放行。保住可用性，放弃限流。用进程本地桶（比如 Caffeine 里放每人一个 Token Bucket）临时顶一顶；上限会按实例数放大，但总比完全不数好。
- **Fail-closed**：数不了就挡。返回 `503` 和 `Retry-After`。涉及安全的路径必须走这边。

正确答案按路径不同。**支付、OTP、登录、重置密码用 Fail-closed；普通查询、搜索、信息流用 Fail-open**，这是实践基准。把认证失败接口设成 Fail-open，Redis 挂掉那一刻就等于开放了无限次撞库。

### 4.2 键的层级

上限从来不止一个，同一个请求要同时过好几条策略。

| 层级 | 键 | 目的 | 示例 |
|---|---|---|---|
| 边缘 | IP、IP/24、IPv6 /64 | 挡匿名洪峰与扫描 | 300/分 |
| 认证 | API Key、OAuth client | 合作方配额 | 1,000/分 |
| 用户 | user id | 公平分配 | 100/分 |
| 接口 | user id + path | 体现成本 | 报表 10/分 |
| 租户 | tenant id | 总量上限 | 50,000/分 |

- **IP 不是人**。一个公司 NAT 后面可能有几百人，IPv6 按 /64 分配。IP 上限只用来保护匿名流量，已认证用户按 ID 数。`X-Forwarded-For` 要么取最后一跳，要么固定可信代理列表；直接信第一个值，一个请求头就能绕过。
- **给接口定不同成本**。用 `c` 参数，同一接口每个请求的花费可以不同：列表查询 `c=1`，批量导出 `c=50`。否则一个重请求和一百个轻请求待遇一样。
- **多个窗口叠着用**。`burst;q=20;w=1` 配 `daily;q=10000;w=86400`。只有短窗口，拦不住整天一点点抓的爬虫；只有长窗口，一个峰值就把服务器打穿。

```mermaid
flowchart TB
  R["请求"] --> E["边缘 · 按 IP 300/分"]
  E -->|"通过"| A["认证 · 按 API Key 1,000/分"]
  E -->|"超出"| X1["429 + Retry-After"]
  A -->|"通过"| U["用户 · 接口成本 c"]
  A -->|"超出"| X2["429 + Retry-After"]
  U -->|"通过"| P["业务逻辑"]
  U -. "Redis 故障" .-> Q{"策略类型"}
  Q -->|"查询、搜索、信息流"| O["fail-open<br/>本地内存桶"]
  Q -->|"支付、OTP、登录"| C["fail-closed<br/>503 + Retry-After"]
```

### 4.3 要盯的指标

限流出错时很安静。下面四个应该在仪表盘上。

- **各策略的 429 比例**：某一条突然飙升，就是太紧或有 bug。
- **Redis 命令延迟 p99**：判定在请求路径上，这个延迟就是用户的延迟。
- **fallback 触发次数**：转入 Fail-open 的时长，也就是这段没有限流。
- **被拒请求的用户分布**：一个人吃了 90% 的 429，那不是限流，是那个客户端有 bug。

## 5. 常踩的坑

- **`INCR` 和 `EXPIRE` 分开做**：中间进程挂了，就留下一个没有 TTL 的键。用 Lua 包起来，或改成 `SET NX EX` + `INCR`。
- **只数成功响应**：不数 401、400，撞库就白拿额度。反过来数错误，客户端每收一次 401 重试就掉一次额度。草案把这点留给实现；安全路径上，失败也要数。
- **计数器没有 TTL**：每用户的键无限增长。`maxmemory` 一旦把限流键淘汰，上限就重置了。限流用的 Redis 要和缓存分开，或者用 `volatile-*` 策略。
- **429 不带 `Retry-After`**：客户端立刻重试。至少给 1 秒；有 GCRA 的 `retry_after` 就给那个值。
- **重试风暴**：退避没有 jitter，429 会叫来 429。
- **拿请求数代替并发限制**：一百个三秒的请求和一百个一毫秒的请求不一样。要限并发就用 `qu="concurrent-requests"` 或另外放一个信号量。
- **集群漏了哈希标签**：`CROSSSLOT`。滑动窗口和多窗口策略里最常见。
- **改上限只能靠发布**：故障中想下调额度还得发版。把策略放到配置中心或 Redis 哈希里热加载。但 `RateLimit-Policy` 的值在多次响应之间应当稳定（草案的 SHOULD），变化快的值放到 `RateLimit` 里。

## 小结

- 上限要在 **共享存储** 里、**没有边界突发**、**原子地** 数。同时满足这三条的最轻组合是 Redis + Lua + GCRA。
- GCRA 只有一个 `TAT`、两条命令 `GET`/`SET`，拒绝时 `retry_after` 直接给出。需要突发控制且想算得更直观，Token Bucket 多一个字段。
- 响应里带 `RateLimit-Policy` 和 `RateLimit`，`w` 用相对秒；有 `Retry-After` 时以它为准。
- 客户端听 `Retry-After`，没有就用 **Full Jitter** 退让，重试靠 **幂等键** 保证安全。两者是一对。
- Redis 挂掉时先保什么，按路径事先定好：支付和认证关掉，查询打开并用本地桶兜住。

限流不是一道墙，而是 **让服务调到合适速度、不至于垮掉的装置**。被限流的客户端知道什么时候回来，回来之后也不会被重复处理，这个限流就在做它该做的事。
