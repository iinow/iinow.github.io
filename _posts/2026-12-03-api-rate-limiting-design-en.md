---
layout: post
title: "API Rate Limiting in Practice — Token Bucket, Sliding Window, GCRA, and Redis Lua"
summary: "A practical comparison of five rate limiting algorithms — Fixed Window, Sliding Window Log and Counter, Token Bucket, and GCRA — judged on memory, boundary bursts, and how quickly they can produce a retry time. Then Token Bucket and GCRA implemented as atomic Redis Lua scripts, the RateLimit-Policy, RateLimit, and RateLimit-Partition headers from draft-ietf-httpapi-ratelimit-headers-12 with a 429 design, a client that backs off with exponential backoff plus full jitter, and the fail-open/fail-closed decisions and key hierarchy that make it survivable in production."
image: /img/og/api-rate-limiting-design-en.png
image_alt: "API Rate Limiting in Practice — Token Bucket, Sliding Window, GCRA, and Redis Lua"
category: Dev
lang: en
ref: api-rate-limiting-design
permalink: /en/posts/api-rate-limiting-design/
---

<dl class="facts">
  <div><dt>Algorithms</dt><dd>5</dd></div>
  <div><dt>GCRA state</dt><dd>O(1)<small> · one TAT</small></dd></div>
  <div><dt>Draft</dt><dd>-12<small> 2026-11-20</small></dd></div>
  <div><dt>Round trips</dt><dd>1<small> EVALSHA</small></dd></div>
</dl>

## What disappears the moment you write "ten per second"

Writing `10 requests/second` in the API docs is easy. Making it true is not. With three servers, each one counts for itself and thirty requests per second actually go through. With two gateway layers, the request gets counted twice and a well-behaved client is throttled first. And when you return 429, the client retries — and those retries cross the limit again and trigger more retries.

Four things actually break in production:

- **Where you count.** A process-local counter multiplies your limit by the number of instances. Count in a shared store, which in practice means Redis.
- **What you count.** Counting requests only makes `GET /items/1` and a three-second report generation cost the same. Endpoints need different weights.
- **How you count.** If another request slips in between reading, deciding, and writing, you let traffic through above the limit.
- **What you tell the client.** `429` alone gives no idea of when to come back, which is exactly how you get a retry storm.

This post takes those four in order. First the algorithms, compared by what they store and what they guarantee; then Token Bucket and GCRA as Redis Lua; then the standard response headers and the 429 design; finally what to prioritize during an outage (fail-open or fail-closed) and how to lay out keys.

## 1. Five algorithms: what they store, what they guarantee

There are many ways to enforce one limit, and nearly all of the difference comes down to **what you keep as state**.

### 1.1 Fixed Window — one counter

The simplest. One key per window, `INCR` on it.

```text
rl:{user:42}:202612030930  →  INCR, EXPIRE 60 on the first request
```

O(1) memory, one Redis command. The problem is the **window boundary**. With a 100-per-60-seconds policy aligned to the minute, a client can send 100 at 11:59:30 and another 100 at 12:00:30. That is 200 requests inside 60 seconds — twice the documented limit.

### 1.2 Sliding Window Log — store every timestamp

Push each request's timestamp into a `ZSET`, drop what fell out of the window, count what remains.

```text
ZREMRANGEBYSCORE rl:{user:42}:log 0 (now-60000)
ZCARD              rl:{user:42}:log
ZADD               rl:{user:42}:log now now
```

Exact, and no boundary burst. The cost is O(N) memory: at 1000 per minute, one key holds 1000 members, and 100k active users means 100 million of them. Reserve this for **small limits where accuracy matters** — five OTP sends per ten minutes, five failed logins per fifteen minutes.

### 1.3 Sliding Window Counter — weighted average of two counters

Between Fixed Window's memory and Sliding Window Log's accuracy. Keep two counters and discount the previous window by how far into the current one you are.

```text
estimated = prev_count * (1 - elapsed_ratio) + curr_count
```

Fifteen seconds into the current window, the previous window counts for 75%. This assumes the previous window's requests were spread evenly, which they were not, but the error is small enough not to matter in practice. Fixed Window's 2x burst largely disappears, and memory stays O(1).

On Redis Cluster both keys must live in the same slot, so the hash tag is **mandatory**:

```text
{rl:user:42}:cur , {rl:user:42}:prev
```

### 1.4 Token Bucket — allowing bursts on purpose

Keep tokens in a bucket and take some out per request. Tokens refill at a steady rate, up to the bucket size.

- `capacity` — the largest burst you will tolerate
- `refill` — tokens added per second (the average rate)

The appeal is that the policy you want to state is the policy you can express: **hold the average, forgive the spike**. A mobile app opening a screen fires twenty requests at once; that is normal use, and blocking it makes the app feel slow. Token Bucket holds an average of 100 per minute while letting up to 100 through immediately.

State is one hash with `tokens` and `last_refill`. O(1).

### 1.5 GCRA — a leaky bucket with no timer

GCRA (Generic Cell Rate Algorithm) comes from ATM and is now the cleanest option at the API gateway. It behaves like a leaky bucket while running on **one scalar**, with no background tick and no timer.

That scalar is `TAT`, the Theoretical Arrival Time: the earliest moment this client is allowed to arrive next.

```text
T    = w / q                 emission interval   (60s / 100 = 600ms)
tau  = (burst - 1) * T       burst tolerance     (99 * 600ms = 59.4s)

tat  = max(tat, now)         after idle, the window is empty
allow_at = tat - tau

now >= allow_at  →  admit, tat = tat + T * cost
now <  allow_at  →  reject, retry_after = allow_at - now
```

`tat - tau` is the earliest instant a request may pass. Admitting a request pushes `tat` forward by `T`, so consecutive requests pass only every `T`. The `tau` slack is what lets up to `burst` requests through back to back. There is no boundary burst, because the window is not fixed — `tat` moves with the traffic.

The reason GCRA is so pleasant operationally is that **`retry_after` falls straight out of a rejection**: `allow_at - now` is the wait. A Token Bucket needs `(cost - tokens) / refill`, and a Sliding Window Counter needs you to solve for when the weight reaches zero.

### 1.6 Comparison

| Algorithm | State | Memory | Boundary burst | Instant burst | Retry time | Fits |
|---|---|---|---|---|---|---|
| Fixed Window | one counter | O(1) | up to 2x | all at the edge | next window | internal jobs, simple quotas |
| Sliding Window Log | timestamp ZSET | O(N) per key | none (exact) | none | when the oldest entry expires | OTP, login, small limits |
| Sliding Window Counter | two counters | O(1) | almost none (approximate) | small | when the weight runs out | general public APIs |
| Token Bucket | tokens, ts | O(1) | none | up to capacity | next refill | APIs and SDKs that allow bursts |
| GCRA | one TAT | O(1) | none | up to burst | `allow_at - now` | gateways and edges |

```mermaid
flowchart TB
  subgraph FIXED["Fixed window · 100/min · resets on the minute"]
    F1["100 requests at 11:59:30"] --> F2["window resets at 12:00:00"]
    F2 --> F3["100 requests at 12:00:30"]
    F3 --> F4["200 served in 60 seconds<br/>twice the documented limit"]
  end
  subgraph SLIDE["Sliding counter · weighted average"]
    S1["previous window 100 × remaining ratio 0.5"] --> S2["+ current window 0"]
    S2 --> S3["estimate 50"]
    S3 --> S4["only 50 more get through<br/>100 holds across the boundary"]
  end
  subgraph GCRA_D["GCRA · T=600ms · burst 100"]
    G1["tat = last admission + 600ms"] --> G2["admit while now >= tat - 59.4s"]
    G2 --> G3["the 101st is rejected even in a burst<br/>retry_after comes out immediately"]
  end
```

## 2. Atomic in Redis — closing TOCTOU with Lua

Once the algorithm is chosen, the next problem is **concurrency**. This application code is wrong:

```java
Long count = redis.opsForValue().get(key);   // check
if (count == null || count < limit) {        // decide
    redis.opsForValue().increment(key);      // act
    return true;
}
return false;
```

Another request slips between the three steps. With a limit of 100 and 99 used, fifty concurrent requests all read `99` and all pass. That is a TOCTOU (time-of-check to time-of-use) race — and it leaks hardest under load, exactly when you need the limit most.

A single Redis command is atomic, but **Redis does not group commands for you**. `WATCH`/`MULTI` works but forces you to write the retry loop yourself, and the code rots as conditions accumulate. A Lua script is the right tool: the whole script runs like one command, with no other client's command interleaved.

### 2.1 Token Bucket in Lua

```lua
-- KEYS[1] : bucket key (e.g. {rl:user:42}:tb)
-- ARGV[1] : capacity  burst ceiling (e.g. 100)
-- ARGV[2] : refill    tokens per second (e.g. 100/60 = 1.6667)
-- ARGV[3] : cost      cost of this request (1, or 10 for a bulk read)
-- returns  : { allowed, remaining, retry_after_ms }

local capacity = tonumber(ARGV[1])
local refill   = tonumber(ARGV[2])
local cost     = tonumber(ARGV[3])

-- Use the Redis clock, not the app server's. It is constant within a script.
local t   = redis.call('TIME')
local now = tonumber(t[1]) + tonumber(t[2]) / 1000000

local b = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(b[1])
local ts     = tonumber(b[2])

if tokens == nil or ts == nil or ts > now then
  tokens = capacity          -- first sight of the key, or the clock went back
  ts = now
end

tokens = math.min(capacity, tokens + (now - ts) * refill)

local allowed = 0
if tokens >= cost then
  tokens  = tokens - cost
  allowed = 1
end

-- A full bucket has nothing left to see, so keep the key only that long.
local ttl_ms = math.ceil((capacity - tokens) / refill * 1000) + 1000
redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], ttl_ms)

local retry_after_ms = 0
if allowed == 0 then
  retry_after_ms = math.ceil((cost - tokens) / refill * 1000)
end

return { allowed, math.floor(tokens), retry_after_ms }
```

A few notes:

- **Clock.** `redis.call('TIME')` returns the same value for the whole script execution, which keeps the run deterministic. Pass in `System.currentTimeMillis()` from the app instead and every bit of clock skew between servers adds or removes tokens: three servers a second apart refill the bucket at double rate for that second.
- **Floats.** Storing tokens as a double means Redis serializes them with `%.17g`. If that precision bothers you, store integer milli-tokens instead (`tokens * 1000`).
- **TTL.** Without one the key lives forever. Size it to the time the bucket needs to refill plus a second — from then on, a missing key starts at `capacity` and gives the same answer.
- **Backwards clock.** If `ts > now`, reset to `capacity`. That stops a negative elapsed time when NTP steps the clock back.

### 2.2 GCRA in Lua

```lua
-- KEYS[1] : GCRA key (e.g. {rl:user:42}:gcra)
-- ARGV[1] : emission  interval T (microseconds, e.g. 600000)
-- ARGV[2] : tau       burst tolerance (microseconds, e.g. 99 * 600000)
-- ARGV[3] : cost      cost of this request
-- returns  : { allowed, remaining, retry_after_ms, window_ms }

local emission = tonumber(ARGV[1])
local tau      = tonumber(ARGV[2])
local cost     = tonumber(ARGV[3])

local t   = redis.call('TIME')
local now = tonumber(t[1]) * 1000000 + tonumber(t[2])

local tat = tonumber(redis.call('GET', KEYS[1]))
if tat == nil or tat < now then
  tat = now                    -- first request, or fully drained while idle
end

local allow_at = tat - tau

if now < allow_at then
  -- Rejected. The wait falls out of the same arithmetic.
  return { 0, 0, math.ceil((allow_at - now) / 1000), 0 }
end

local new_tat = tat + emission * cost
local ttl_ms  = math.ceil((new_tat - now) / 1000) + math.ceil(tau / 1000) + 1000
redis.call('SET', KEYS[1], string.format('%.0f', new_tat), 'PX', ttl_ms)

-- What is left right now: everything from allow_at up to now, one per T
local next_allow = new_tat - tau
local remaining  = math.floor((now - next_allow) / emission) + 1
local window_ms  = math.ceil((next_allow + remaining * emission - now) / 1000)

return { 1, remaining, 0, window_ms }
```

`remaining` is how many more requests would pass right now. `window_ms` is when the next one opens after those are spent, which maps directly onto the effective window (`w`) in the response header.

Two commands, `GET` and `SET`. A Sliding Window Log needs three per request (`ZADD`, `ZREMRANGEBYSCORE`, `ZCARD`) plus growing members; GCRA is one number in one key. At tens of thousands of requests per second at the edge, that gap is the whole difference.

```mermaid
flowchart LR
  A["request arrives"] --> B["tat = max(tat, now)"]
  B --> C["allow_at = tat - tau"]
  C --> D{"now >= allow_at ?"}
  D -->|"yes · admit"| E["tat = tat + T × cost"]
  E --> F["remaining = requests that would pass now"]
  D -->|"no · reject"| G["retry_after = allow_at - now"]
  F --> H["429 + Retry-After + RateLimit headers"]
  G --> H
```

### 2.3 EVALSHA and NOSCRIPT

Sending the whole script on every request wastes the body. `SCRIPT LOAD` it once and send only the hash with `EVALSHA`. When Redis restarts or someone runs `SCRIPT FLUSH`, the hash is gone and you get `NOSCRIPT` — so you need one `SCRIPT LOAD` and a retry. Spring Data Redis does this for you with `DefaultRedisScript` (`EVALSHA` → `NOSCRIPT` → `EVAL`). With a hand-rolled client, write it yourself.

### 2.4 On Redis Cluster

- A script touching several keys needs **all keys in the same slot**. A hash tag such as `{rl:user:42}:gcra` makes `rl:user:42` decide the slot. Without it you get `CROSSSLOT`.
- GCRA uses one key and is safe. Sliding Window Counter must be `{rl:user:42}:cur` and `{rl:user:42}:prev`.
- Building a key inside the script (`KEYS[1]..':prev'`) hides it from the cluster's slot calculation. It works when the tag matches, but pass both keys in `KEYS` when you can.
- One popular user sending 100k requests per second heats a single slot. Pair per-user limits with a global ceiling spread across slots, and you can absorb it.

```mermaid
sequenceDiagram
  participant C as Client
  participant G as API gateway
  participant S as Lua script
  participant R as Redis

  C->>G: POST /orders with Idempotency-Key
  G->>S: EVALSHA gcra 1 key 600000 59400000 1
  Note over S: read, decide and write inside one command
  S->>R: GET tat
  R-->>S: 1764720000000000
  S->>R: SET tat PX 61000
  S-->>G: 1, 42, 0, 600
  G-->>C: 201 Created + RateLimit api a=42 w=1 c=1
  Note over C,G: the quota drains shortly after
  C->>G: POST /orders
  G->>S: EVALSHA gcra 1 ...
  S-->>G: 0, 0, 240, 0
  G-->>C: 429 + Retry-After 1 + RateLimit api a=0 w=1
```

## 3. Telling the client it hit the limit

429 by itself is not enough. The client needs to know **when to come back**, **how much is left**, and **whether the policy will be the same next time**, so it can slow itself down. Define that differently per API and nobody can write an SDK. That is why the IETF HTTPAPI working group is standardizing the headers.

The current revision is **`draft-ietf-httpapi-ratelimit-headers-12`, published 2026-11-20**. It defines three response fields.

### 3.1 RateLimit-Policy — what the server allows

```http
RateLimit-Policy: burst;q=100;w=60,"daily";q=1000;w=86400
```

- `q` — the quota (required), measured in quota units, requests by default.
- `qu` — the quota unit: `requests` (default), `content-bytes`, or `concurrent-requests`. A concurrency limit is expressed with `qu="concurrent-requests"`.
- `w` — the window in seconds. Integers only; sub-second precision is not supported.
- `pk` — the partition key as a byte sequence: what the quota is divided by.
- Policy identifiers are tokens or strings, compared case-insensitively: `daily`, `DAILY` and `"daily"` are the same policy.

### 3.2 RateLimit — the state of this request right now

```http
RateLimit: default;a=50;w=30
```

- `a` — **available**, the remaining quota (required). Drafts 11 and 12 renamed the old `r` (remaining) to `a`.
- `w` — the **effective window**: how long the client can take "no more than `a`" as true. The old `t` (reset) became `w`.
- `pk` — the partition key this request fell into.
- `c` — **cost**, what the request actually consumed. With `c`, a client can work out how many more requests it can make without diffing successive `a` values, which is unreliable when requests are concurrent.

`w` being **relative seconds** rather than an absolute time is deliberate. An absolute time assumes client and server clocks agree, which they often do not; and it sends everybody back at the same instant (thundering herd). Relative seconds avoid both.

Neither field may appear in a **trailer section** (MUST NOT), and recipients must ignore them there (MUST). The server has usually decided the limit before it writes the response header, and intermediaries drop trailers.

### 3.3 RateLimit-Partition — new in this revision

```http
RateLimit-Partition: "api";user_id;method
```

It names the axes the quota is split along. `user_id`, `client_id` and `method` are the initially registered dimensions. With this field, a generic HTTP client can work out which partition its next request lands in without reading API-specific docs, and shape traffic in advance. A fixed value such as `method=GET` means the policy applies only to GET.

The server puts the actual partition key into `RateLimit`'s `pk` as a byte sequence. For `user_id=alice` and `method=GET`, it sorts the dimensions, joins `GET`, `0x1F`, `alice`, and encodes that as a Structured Fields byte sequence:

```http
RateLimit: "api";a=99;w=60;pk=:R0VUH2FsaWNl:
```

### 3.4 The 429 response and Problem Details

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

- `Retry-After` takes either seconds (`1`) or an HTTP-date. Seconds survive clock skew.
- When both `RateLimit` and `Retry-After` are present, **`Retry-After` wins**. Our server simply copies GCRA's `retry_after` into it.
- Put `Cache-Control: no-store` on every 429. A cached 429 served to someone else is an unjustified block. The draft also says clients should ignore `RateLimit` on responses that came from cache, because the values are stale.
- `violated-policies` is an RFC 9457 Problem Details extension member naming the policies that were exceeded — which matters when you run several windows (`burst` and `daily`).

### 3.5 The server side — a Spring Boot filter

A filter around the GCRA script. Policies are chosen per path, and what happens when Redis is down is decided per policy (section 4).

```java
@Component
@RequiredArgsConstructor
public class RateLimitFilter extends OncePerRequestFilter {

    private final StringRedisTemplate redis;
    private final RateLimitProperties props;
    private final LocalBucket local;          // in-memory fallback when Redis fails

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
        String key = "{rl:" + partition + "}:" + p.name();   // hash tag keeps one slot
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

And a policy is derived like this — `q=100, w=60, burst=100` gives `T=600000µs` and `tau=59400000µs`:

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

Filling `w` from GCRA's `window_ms` is not a coincidence. It matches the definition exactly: the client can spend the remaining `a` now, and the next one opens in `w` seconds — the same thing as "within that time it may not use more than `a`".

### 3.6 The client side — full jitter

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

- **Exponential backoff alone is not enough.** Everyone waits the same interval and comes back at the same instant. `full jitter` — `random(0, cap)` — spreads them out. `decorrelated jitter` is a good alternative when you want a fixed rhythm.
- **Honour `Retry-After` when it is there.** If the server says one second, waiting about 1.4 is safer than hitting it exactly, given clock differences.
- **Retries must be idempotent.** A request retried after a 429 has no guarantee of never having been processed. A gateway usually blocks over-limit requests before handling them, but once you consider lost responses you need an `Idempotency-Key`. As covered in [Designing Idempotency Keys in Practice](/en/posts/idempotency-key-design/), retrying with the same key returns the first response. The two designs are only complete together.
- **`a` above zero is not a promise.** The draft is explicit: a positive available quota does not guarantee the next request is served.

## 4. Operations — what to prioritize

### 4.1 When Redis is down

If limit decisions depend on Redis, a Redis outage is an API outage. There are only two answers.

- **Fail-open** — cannot count, so let it through. Availability survives, limits do not. Buffer with a process-local bucket (a per-user Token Bucket in Caffeine, say); the limit multiplies by instance count, but that beats counting nothing.
- **Fail-closed** — cannot count, so block. `503` with `Retry-After`. Anything security-sensitive belongs here.

The right answer differs by path. **Payment, OTP, login, password reset: fail-closed. Ordinary reads, search, feeds: fail-open.** Leaving the auth endpoint fail-open means an unlimited credential-stuffing window the moment Redis dies.

### 4.2 The key hierarchy

One limit is never enough; the same request passes several policies at once.

| Layer | Key | Purpose | Example |
|---|---|---|---|
| Edge | IP, IP/24, IPv6 /64 | stop anonymous floods and scans | 300/min |
| Auth | API key, OAuth client | partner quota | 1,000/min |
| User | user id | fair share | 100/min |
| Endpoint | user id + path | reflect cost | reports 10/min |
| Tenant | tenant id | total ceiling | 50,000/min |

- **An IP is not a person.** One corporate NAT can front hundreds of users, and IPv6 is handed out per /64. Use IP limits only to protect anonymous traffic, and count authenticated users by ID. For `X-Forwarded-For`, take the last hop or pin a trusted proxy list; trusting the first value lets anyone bypass the limit with one header.
- **Price requests differently.** The `c` parameter lets one endpoint charge different amounts per request: a list query `c=1`, a bulk export `c=50`. Without it, one heavy request gets the same treatment as a hundred light ones.
- **Overlap the windows.** `burst;q=20;w=1` alongside `daily;q=10000;w=86400`. Short-only windows let a scraper nibble all day; long-only windows let a spike take the server down.

```mermaid
flowchart TB
  R["request"] --> E["edge · IP 300/min"]
  E -->|"pass"| A["auth · API key 1,000/min"]
  E -->|"over"| X1["429 + Retry-After"]
  A -->|"pass"| U["user · endpoint cost c"]
  A -->|"over"| X2["429 + Retry-After"]
  U -->|"pass"| P["business logic"]
  U -. "Redis error" .-> Q{"policy kind"}
  Q -->|"reads, search, feeds"| O["fail-open<br/>local in-memory bucket"]
  Q -->|"payment, OTP, login"| C["fail-closed<br/>503 + Retry-After"]
```

### 4.3 What to watch

Rate limiting fails quietly. These four belong on a dashboard.

- **429 ratio per policy** — one policy spiking means it is too tight, or buggy.
- **Redis command latency p99** — the decision sits in the request path, so this is user latency.
- **Fallback activations** — time spent fail-open, which is time without limits.
- **Who gets the 429s** — if one principal takes 90% of them, that is a client bug, not a limit.

## 5. Traps worth knowing

- **`INCR` and `EXPIRE` apart** — if the process dies between them, the key never expires. Wrap them in Lua, or use `SET NX EX` then `INCR`.
- **Counting only successes** — skip 401 and 400 and credential stuffing passes for free. Count errors instead and every 401-retry burns quota. The draft leaves this to the implementation; on security paths, count failures too.
- **Counters without TTL** — per-user keys grow without bound. If `maxmemory` evicts rate limit keys, limits reset. Keep rate limiting on its own Redis, or use a `volatile-*` policy.
- **429 without `Retry-After`** — the client retries immediately. Give at least one second, or GCRA's `retry_after`.
- **Retry storms** — backoff without jitter turns one 429 into many.
- **Using request rate as a concurrency limit** — a hundred three-second requests are not a hundred one-millisecond ones. Limit concurrency with `qu="concurrent-requests"` or a semaphore.
- **Missing hash tags on a cluster** — `CROSSSLOT`, most often with sliding windows and multiple windows.
- **Limits only changeable by deploy** — lowering a limit during an incident should not need a release. Keep policies in config or a Redis hash and hot-reload. But `RateLimit-Policy` should stay stable across responses (the draft says SHOULD), so push fast-moving values into `RateLimit`.

## Wrapping up

- Count **in a shared store**, **without boundary bursts**, **atomically**. The lightest combination that satisfies all three is Redis + Lua + GCRA.
- GCRA keeps one `TAT`, issues `GET`/`SET`, and hands you `retry_after` on rejection. If you need burst control with more intuitive arithmetic, Token Bucket costs one extra field.
- Send `RateLimit-Policy` and `RateLimit`, with `w` in relative seconds. When `Retry-After` is present, it wins.
- Clients follow `Retry-After`, otherwise back off with **full jitter**, and retries are made safe by an **idempotency key**. The pair only works together.
- Decide per path what happens when Redis dies: close payment and auth, open reads with a local bucket.

A limit is not a wall. It is how the service paces itself so it does not fall over. When a throttled client knows when to come back, and coming back does not process anything twice, the limit is doing its job.
