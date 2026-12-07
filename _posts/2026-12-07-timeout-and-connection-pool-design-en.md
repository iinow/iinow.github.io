---
layout: post
title: "Timeout & Connection Pool Design in Practice — Layered Timeouts and HikariCP Sizing"
summary: "One slow query can pin 200 Tomcat threads and 504 every request behind it: layered timeouts from the LB to PostgreSQL, and HikariCP sizing."
image: /img/og/timeout-and-connection-pool-design-en.png
image_alt: "Timeout & Connection Pool Design in Practice — Layered Timeouts and HikariCP Sizing"
category: Dev
lang: en
ref: timeout-and-connection-pool-design
permalink: /en/posts/timeout-and-connection-pool-design/
---

<dl class="facts">
  <div><dt>Tomcat workers</dt><dd>200<small> default</small></dd></div>
  <div><dt>HikariCP connectionTimeout</dt><dd>30<small>s</small></dd></div>
  <div><dt>pgJDBC socketTimeout</dt><dd>0<small> disabled</small></dd></div>
  <div><dt>Sane pool size</dt><dd>≈ 2×<small> physical cores</small></dd></div>
</dl>

## "We set a timeout. Why are we still seeing 504s?"

Friday afternoon: p99 on the orders API jumps from 300 ms to 12 seconds. The dashboard fills with `504 Gateway Timeout`, and the application log is empty. The cause is a single query missing an index. It took ten seconds, and for those ten seconds the Tomcat worker holding its connection could not serve anything else.

The reflex fix is to put a read timeout on your `RestClient` — but that query was a database call, not an outbound HTTP call. **A timeout is not a thing you attach to a client. It is a property of a layer.** A single request passes through the load balancer, a proxy, Tomcat, your controller, an HTTP client, the connection pool, the JDBC driver, and finally PostgreSQL. If any one of those layers will wait forever, that layer becomes the bottleneck and every timeout above it stops meaning anything.

This post walks down that stack: the defaults that are wrong out of the box, a budget that shrinks as you go inward, and the arithmetic for sizing HikariCP.

Here is the whole picture first. The numbers on each box are the example budget used throughout this post.

```mermaid
flowchart TB
  LB["External LB / API Gateway<br/>30s — last line of defense"]
  LB --> NG["Nginx / Ingress<br/>proxy_read_timeout default 60s"]
  NG --> TM["Embedded Tomcat<br/>200 workers · connection-timeout 60s<br/>waiting for a request line, not for a controller"]
  TM --> CT["Controller<br/>budget for this request: 5s"]
  CT --> HTTP["RestClient<br/>connect 500ms · read 1500ms<br/>one retry"]
  CT --> HK["HikariCP<br/>connectionTimeout 2s"]
  HK --> PG["pgJDBC to PostgreSQL<br/>socketTimeout 5s · statement_timeout 1s<br/>lock_timeout 300ms · transaction_timeout 3s"]
```

Two rules cover almost everything:

- **An inner timeout must be shorter than the outer one.** If it is longer, the outer layer gives up first and the inner layer keeps working on a request nobody is waiting for.
- **Waiting time accumulates somewhere.** Threads, connections, or queues — one of them fills up, and whatever fills up blocks the next request.

## 1. The defaults you get when you configure nothing

Create a Spring Boot project and set nothing, and these are the values in effect. The problem is that a good number of them are either "infinite" or "longer than your budget."

| Layer | Setting | Default | Starting point used here | What happens when it trips |
|---|---|---|---|---|
| External LB / API GW | response timeout | 30–60 s, vendor-specific | 30 s (last resort) | 504; the user is already gone |
| Nginx / Ingress | `proxy_read_timeout` | 60 s | Never longer than the LB | 504 with no app log line |
| Embedded Tomcat | `server.tomcat.threads.max` | 200 | Derived from Little's law | Worker starvation, queueing |
| Embedded Tomcat | `server.tomcat.connection-timeout` | 60 s (connector default) | 20 s | Slow clients hold connections |
| Spring MVC (sync) | request timeout | none | Managed via a service-level budget | A thread blocks indefinitely |
| Spring HTTP client | `spring.http.clients.read-timeout` | unset → library default (usually infinite) | 1.5 s | Threads wait forever on a peer |
| HikariCP | `connectionTimeout` | 30 s | 2 s | 30 s of pool wait after the LB already returned 504 |
| HikariCP | `leakDetectionThreshold` | 0 (off) | 5000 ms | Leaked connections pile up silently |
| pgJDBC | `socketTimeout` | 0 (infinite) | 5 s | Sockets stuck on zombie queries |
| pgJDBC | `connectTimeout` | 10 s | 2 s | 10 s stall on a network partition |
| PostgreSQL | `statement_timeout` | 0 (off) | 1 s | Slow queries keep running server-side |
| PostgreSQL | `lock_timeout` | 0 (off) | 300 ms | Lock waits run until statement_timeout |
| PostgreSQL | `idle_in_transaction_session_timeout` | 0 (off) | 30–60 s | Sessions left open in a transaction |
| PostgreSQL | `transaction_timeout` (17+) | 0 (off) | Longer than statement_timeout | Transactions that never end |

The row that should bother you is the database block: **all of those timeouts are zero.** PostgreSQL will not cut off anything. Your client may have given up long ago; the server keeps executing the query, holding CPU and I/O, which slows down the next request. A system without timeouts doesn't fail — it **degrades and keeps spending**.

### 1.1 Tomcat's connection-timeout is not a controller timeout

This is the single most misread setting. `server.tomcat.connection-timeout` is the time the connector waits, **after accepting a TCP connection, for the request line** (`GET /orders HTTP/1.1`) to arrive. It has nothing to do with how long a controller may run.

There is also a widely repeated number that is wrong. People say the embedded Tomcat default is 20 seconds. What is actually true:

- The Tomcat connector's `connectionTimeout` default is **60 seconds (60,000 ms)**.
- The `server.xml` shipped with the Tomcat distribution sets it to **20 seconds**. That is why stand-alone Tomcat feels like a 20-second default.
- Spring Boot's `server.tomcat.connection-timeout` has **no default value**. Embedded Tomcat does not read the distribution's `server.xml`, so the connector default of **60 seconds** applies.

In other words, a Spring Boot app you configured nothing on will happily hold a slow client for 60 seconds. Be explicit:

```yaml
server:
  tomcat:
    connection-timeout: 20s   # request line only; unrelated to controller execution
```

The more important fact is that this value **does not cap request processing**. A controller stuck in a DB call with no timeout keeps its worker forever. With 200 workers, the first 200 requests just wait, and request 201 spills into Tomcat's `accept-count` queue (default 100). When that fills, connections wait in the OS backlog, and past that they are refused.

Little's law gives you the feel for it:

```text
throughput = workers / request duration
200 workers / 0.2 s = 1,000 rps   (healthy)
200 workers / 10 s  =    20 rps   (one slow query in the mix)
```

The same server drops from 1,000 rps to 20 rps because of one query. Bumping workers to 400 sends 400 concurrent requests at the database, lengthens pool waits, and makes the database slower. **Adding workers moves the bottleneck; it doesn't remove it.**

### 1.2 The Spring HTTP client — renamed in 4.0

Outbound calls are just as unbounded by default. The JDK `HttpClient` waits indefinitely for a response when no read timeout is set, and Apache HttpClient's socket timeout defaults to 0 (infinite). Spring Boot does not impose one.

Spring Boot 4.0 reorganized the global property names:

| Version | Global properties |
|---|---|
| 3.4 – 3.5 | `spring.http.client.connect-timeout`, `spring.http.client.read-timeout` |
| 4.0+ | `spring.http.clients.connect-timeout`, `spring.http.clients.read-timeout` |

In 4.0 the old names are deprecated in favor of `spring.http.clients.*`. For per-service overrides, HTTP Service interfaces accept `spring.http.serviceclient.<group>.connect-timeout` and friends.

```yaml
spring:
  http:
    clients:
      connect-timeout: 500ms
      read-timeout: 1500ms
```

When you build a client yourself, pass `HttpClientSettings` (available since Spring Boot 3.5):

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

`ClientHttpRequestFactoryBuilder.detect()` picks the first implementation on the classpath in this order: Apache HttpClient → Jetty → Reactor Netty → JDK `HttpClient` → `SimpleClientHttpRequestFactory`. Whichever wins, `HttpClientSettings` means the same thing. Log the chosen factory once at startup; it saves you from the "we swapped libraries and our timeouts silently stopped applying" afternoon.

### 1.3 HikariCP — 30 seconds is not a budget, it's a warning siren

HikariCP's `connectionTimeout` defaults to **30 seconds** (minimum 250 ms). It is the time spent waiting to borrow a connection from the pool.

The trouble is that 30 seconds is also a typical external LB timeout. When slow queries exhaust the pool, the sequence goes like this:

1. A request arrives and asks for a connection.
2. The pool has none available, so it waits 30 seconds.
3. `SQLTransientConnectionException` is thrown.
4. The client of that request saw a 504 at second 30 and left long ago.

So you spent 30 seconds computing a result nobody will read, **while holding a worker the entire time**. Read `connectionTimeout` as "how soon do I give up," not "when do I give up." Two to three seconds is a sane production value: with a 5-second request budget, waiting 4 seconds for a connection leaves no time to do anything with it.

Other defaults matter here too. The table below reflects the official documentation and the `HikariConfig` source.

| Setting | Default | Note |
|---|---|---|
| `maximumPoolSize` | 10 | Instances × this must stay under the DB's `max_connections` |
| `minimumIdle` | Same as `maximumPoolSize` | The default is a fixed-size pool, not a shrinking one |
| `connectionTimeout` | 30 s (min 250 ms) | Below 250 ms is ignored and reset back to 30 s |
| `validationTimeout` | 5 s | Must be shorter than `connectionTimeout` |
| `idleTimeout` | 10 min (min 10 s) | Only has any effect when `minimumIdle < maximumPoolSize` |
| `maxLifetime` | 30 min (min 30 s) | A few seconds shorter than the DB or firewall idle cutoff |
| `keepaliveTime` | 2 min (min 30 s) | Must be shorter than `maxLifetime`; periodically tests idle connections |
| `leakDetectionThreshold` | 0 (off) | At least 2000 ms; logs a stack trace for unreturned connections |

The `minimumIdle` default catches people out. HikariCP does not ship a "keep 10, grow on demand" pool by default; it ships **a fixed pool of 10**. Set `idleTimeout` to anything you like — if `minimumIdle` equals `maximumPoolSize`, idle connections never shrink.

`maxLifetime` has to be read against the DB side too. A cloud LB idle cut-off (350 s, say), MySQL's `wait_timeout`, or PgBouncer in front of PostgreSQL can all close a connection first. The pool then holds a dead connection and fails on the first query that uses it. Setting `maxLifetime` a few seconds below that cutoff makes the pool replace connections on its own schedule.

### 1.4 pgJDBC — a socketTimeout of 0 is the most dangerous default here

The JDBC driver sits below the pool and directly above the database. When it waits forever, every timeout above it becomes decorative.

| pgJDBC property | Default | Meaning |
|---|---|---|
| `connectTimeout` | 10 s | Socket connect limit |
| `socketTimeout` | **0 (infinite)** | Socket read limit; waits forever on a partition or zombie query |
| `cancelSignalTimeout` | 10 s | Connect and read limit for the cancel request itself |
| `loginTimeout` | 0 (infinite) | `DriverManager`-level connect wait |

With `socketTimeout` at 0, your application waits as long as the server stays silent. The classic case is a firewall that drops the connection without telling anyone (a TCP half-open socket). The request is sent, no response ever arrives, and the socket is never closed — stranding a worker and a connection together. **Shipping without `socketTimeout` is not a choice; it's a scheduled incident.**

`socketTimeout` is in seconds, and the URL is the most reliable place to put it:

```text
jdbc:postgresql://db.internal:5432/app
  ?connectTimeout=2
  &socketTimeout=5
  &tcpKeepAlive=true
  &ApplicationName=order-api
```

`ApplicationName` is worth the line: `pg_stat_activity` then shows which application holds which query. During an incident that one line cuts investigation time substantially.

## 2. Every PostgreSQL timeout starts disabled

Server-side settings are off by default as well, and each one means something different.

| Setting | Default | What it terminates |
|---|---|---|
| `statement_timeout` | 0 | A single statement, measured from arrival to completion |
| `lock_timeout` | 0 | Waiting to acquire a lock; applied per attempt |
| `idle_in_transaction_session_timeout` | 0 | Time in a transaction with no query being sent |
| `transaction_timeout` (PG 17+) | 0 | The whole transaction, including implicit single-statement ones |

`transaction_timeout` carries a documented trap: **if it is shorter than or equal to `statement_timeout` or `idle_in_transaction_session_timeout`, the longer setting is ignored.** Set the transaction timeout to 500 ms and the statement timeout to 2 s, and transactions actually die at 500 ms. When you build the ladder, order matters.

The order that works:

```text
lock_timeout (300ms)  <  statement_timeout (1s)  <  transaction_timeout (3s)  <  socketTimeout (5s)
```

`socketTimeout` goes outermost because the inner timeouts must fire first, so the server can return a proper error and leave the connection reusable. If the socket dies first, that connection has to be thrown away.

You can set these in three places, each with a different purpose.

```sql
-- 1) Whole server: every session, including analytics and batch jobs. Be careful.
ALTER SYSTEM SET statement_timeout = '5s';

-- 2) Per role: only the application account. The best default.
ALTER ROLE order_app SET statement_timeout = '1s';
ALTER ROLE order_app SET lock_timeout = '300ms';
ALTER ROLE order_app SET idle_in_transaction_session_timeout = '30s';
```

The third is per transaction, and it is the most precise:

```sql
BEGIN;
SET LOCAL lock_timeout = '300ms';
SET LOCAL statement_timeout = '1s';
SET LOCAL idle_in_transaction_session_timeout = '30s';
-- only statements in this transaction run under these limits
SELECT ...
COMMIT;   -- the settings vanish with the commit
```

`SET LOCAL` reverts automatically when the transaction ends. In a pooled environment, plain `SET` leaks into **whatever request gets that connection next**, which is exactly why `SET LOCAL` exists.

In Spring, run it inside the transaction so you know it's the same connection:

```java
@Service
class OrderQueryService {

    private final JdbcTemplate jdbc;

    OrderQueryService(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public List<Order> recentOrders(long userId) {
        // same connection, so SET LOCAL applies to this transaction only
        jdbc.execute("SET LOCAL lock_timeout = '300ms'");
        jdbc.execute("SET LOCAL statement_timeout = '1s'");
        jdbc.execute("SET LOCAL idle_in_transaction_session_timeout = '30s'");

        return jdbc.query("SELECT ... FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 50",
                rowMapper, userId);
    }
}
```

`@Transactional(timeout = 1)` is not a substitute. Spring's transaction timeout is passed down as JDBC `Statement.setQueryTimeout`, which pgJDBC implements with a timer plus an out-of-band cancel request (using `cancelSignalTimeout`). Unlike a server-side `statement_timeout`, that can be defeated when the cancel request itself cannot reach the server. Use both; they cover different failures.

## 3. Build the budget from the outside in

Now the numbers. The order matters: **you start at the edge and hand out what's left as you go inward.**

Start with the ceiling. The LB's 30 seconds is not how long users will wait; it is the final safety net. The real budget has to be much shorter. If your SLO is p99 300 ms, deciding to give up at 3–5 seconds is generous enough.

```text
LB 30s ────────────────────────────────── (final net, leave it alone)
  request budget 5s ───────────────────── (the controller must finish inside)
    DB work 1.5s ─────────────           (statement_timeout 1s plus margin)
      lock wait 300ms ──
    outbound call 4.2s ───────────────── (connect 500ms + read 1500ms) × 2 + 200ms backoff
```

Watch how retries eat the budget:

```text
attempt 1: connect 0.5s + read 1.5s = 2.0s
backoff:   0.2s
attempt 2: connect 0.5s + read 1.5s = 2.0s
────────────────────────────────────
worst case 4.2s
```

Add a third attempt and the worst case becomes 6.4 s, past the 5-second budget. The LB cuts the request, and your app keeps working on it anyway. **Retry counts come from the budget, by division, not from a feeling.** If you need retries, shorten the per-attempt timeouts or give the retry loop a shared deadline so it simply doesn't start when time is short.

```java
// Pass in what's left. If there's no time, don't retry.
Instant deadline = Instant.now().plusMillis(4200);

for (int attempt = 1; attempt <= 2; attempt++) {
    Duration remaining = Duration.between(Instant.now(), deadline);
    if (remaining.isNegative() || remaining.isZero()) {
        throw new DeadlineExceededException("inventory call budget exhausted");
    }
    try {
        return callInventory(remaining);   // use the remainder as the read timeout
    } catch (ResourceAccessException e) {
        if (attempt == 2) throw e;
        sleep(jitter(200));
    }
}
```

The point is that **all attempts share one deadline**. Give each attempt a fresh timeout and retries stop protecting the budget and start inflating it.

Keeping the whole budget in one file pays off: when the ordering breaks, a reviewer can see it.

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
      minimum-idle: 10          # same as the default: a fixed pool
      connection-timeout: 2s    # 30s by default
      validation-timeout: 1s    # shorter than connectionTimeout
      idle-timeout: 10m
      max-lifetime: 28m         # below the DB/LB idle cutoff
      keepalive-time: 2m
      leak-detection-threshold: 5s
```

Turning on `leak-detection-threshold` gets you a WARN with a stack trace whenever a connection is held longer than the threshold without being returned. The overhead is small, but a 5-second threshold will catch legitimate long-running batch work — give batch jobs their own DataSource or raise the threshold there.

## 4. Pool size is arithmetic, not instinct

Now the pool itself. The common mistake is "traffic went up, so grow the pool." A connection is not a free resource: each one is a server-side process (or backend slot) that consumes memory and forces context switches.

### 4.1 The formula

The classic PostgreSQL wiki formula is still a decent starting point:

```text
connections = (physical core count × 2) + effective_spindle_count
```

- **Physical cores**, not the logical cores hyperthreading shows you. A 4-core/8-thread box counts as 4.
- **effective_spindle_count** is how many disks can work concurrently: 1 for a single SSD, more for a RAID set. With NVMe and high cache hit rates, treat it as 0–1.
- The formula describes the **database server**. If your app servers are much larger than the DB, use the smaller side — the DB's core count.

A 4-core DB with an SSD gives `(4 × 2) + 1 = 9`. Ten connections is plenty. Yet most systems are configured with 50–100, and the reasons that's bad are simple:

- 100 connections hitting a 4-core database contend 25-to-1. Context switches and lock contention rise and throughput falls.
- The app believes it can do 100 things at once. The cores decide otherwise.
- Recovery is slower. During an incident, all 100 connections are pinned to the same slow query and healthy queries have nowhere to run.

HikariCP's own guidance is precise: **a small pool, saturated with threads waiting for connections.** Connections are workbenches, not waiting rooms. If you have four workbenches and 100 workers, a queue is normal — and short queues are what produce throughput.

### 4.2 Multiply by instance count

Ten pods with `maximumPoolSize=20` put up to **200 connections** on the database. If PostgreSQL has `max_connections = 100`, you are already over, and new connections fail with `FATAL: sorry, too many clients already`.

```text
deployed instances × maximumPoolSize  <  max_connections − admin headroom
```

Don't forget rolling updates. With `maxSurge: 25%`, 10 pods briefly become 12, so compute with 12: 12 × 10 = 120. Leave 10–20% headroom for migrations, monitoring, and human operators.

Often more instances beats a bigger pool. Two pods with 10 connections each use the same 20 connections, isolate failures better, and roll out without downtime.

### 4.3 Pool-locking: when one request needs two connections

Small pools can deadlock when a thread holding a connection needs **another** one. Examples: starting a `REQUIRES_NEW` transaction while the outer transaction still holds its connection, or calling a batch job on a second `DataSource` from inside a transaction.

HikariCP documents the minimum size for that shape:

```text
pool_size = Tn × (Cm − 1) + 1

Tn = maximum concurrent threads
Cm = maximum connections held by one thread
```

With 200 threads and 2 connections each, that's `200 × 1 + 1 = 201` — not a real pool size. When the formula lands at 201, the answer is not "set the pool to 201." The answer is **"fix the structure that lets one request hold two connections."** Almost always it's a misplaced transaction boundary or a second connection used inside an existing transaction.

### 4.4 Virtual threads expose the pool immediately

Set `spring.threads.virtual.enabled: true` and Tomcat's worker limit disappears. Each request gets a virtual thread that yields its carrier while blocked, so "thread starvation" seems solved.

The database still has 10 connections. What changes is **who waits**. Instead of 200 platform threads blocked, thousands of virtual threads queue for the pool. The wait queue grows without bound, per-request latency climbs, and memory use climbs with it. The failure mode changes from "throughput is zero" to "every request times out after three seconds."

So when you enable virtual threads, put **explicit backpressure** in front of the pool: a semaphore that caps concurrent DB work, with a timeout so waiting fails fast.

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

I went deeper on this in [the Spring Boot 4 virtual threads post](/en/posts/spring-boot-4-virtual-threads/). The conclusion is the same: **virtual threads solve the thread problem, not the connection problem.**

## 5. How exhaustion cascades — with and without timeouts

Two diagrams make the difference obvious. First, no timeouts anywhere:

```mermaid
flowchart TB
  A["One slow query<br/>missing index, 10s"] --> B["The worker holding the connection blocks for 10s<br/>no statement_timeout"]
  B --> C["Available workers drain<br/>200 to 50 to 10"]
  C --> D["accept-count queue of 100 fills<br/>new connections wait in the OS backlog"]
  D --> E["LB hits 30s<br/>504 Gateway Timeout"]
  E --> F["Clients and gateways retry<br/>incoming load doubles or triples"]
  F --> G["Pool waits deepen<br/>toward the 30s connectionTimeout"]
  G --> B
```

A one-line slow query stops the whole service. Note that **no layer actually fails** — they all just wait. That's why the log is empty and the dashboard only shows 504s.

Now the same incident with timeouts in place:

```mermaid
flowchart TB
  A["One slow query<br/>hits statement_timeout at 1s"] --> B["PostgreSQL cancels it<br/>SQLSTATE 57014 query_canceled"]
  B --> C["pgJDBC raises an exception<br/>connection returns to the pool"]
  C --> D["Worker released immediately<br/>no queued requests"]
  D --> E["Caller gets a 5xx or a fallback within 1s"]
  E --> F["The failure stays with one request<br/>the other 199 finish normally"]
```

Same fault, very different outcome. The first has a p99 of 12 seconds; the second has a p99 of 1.1 seconds and an error rate that stops at 0.1%. **Timeouts don't remove the failure. They decide its size.**

One more caveat: after `statement_timeout` fires, the transaction is aborted. Any further statement on it returns `current transaction is aborted`. Don't catch and swallow that — roll back and decide whether a retry is safe. Retry only idempotent work, using the criteria in [the idempotency key post](/en/posts/idempotency-key-design/).

## 6. What to watch

Once the timeouts are in place, watch whether they actually fire when they should. With Micrometer, four metrics explain most incidents.

| Metric | Meaning | Signal |
|---|---|---|
| `hikaricp.connections.pending` | Threads waiting for a connection | Any sustained non-zero value means the pool is too small |
| `hikaricp.connections.timeout` | Failures due to `connectionTimeout` | One or more means investigate now |
| `tomcat.threads.busy` | Workers in use | Pinned at `config.max` means starvation |
| `hikaricp.connections.active` | Connections in use | Pinned at `maximumPoolSize` means saturation |

When `hikaricp.connections.pending` starts moving, users may not feel slow yet, but the pool is already saturated. That metric is your early warning.

In the logs, look for:

```text
HikariPool-1 - Connection is not available, request timed out after 2000ms
```

That line means the request **never got a connection**. It's not a slow query; the pool was full. Different investigation entirely.

On the database side:

```sql
-- long-running statements and their sessions
SELECT pid, application_name, state,
       now() - query_start AS running,
       wait_event_type, wait_event,
       left(query, 120) AS query
FROM pg_stat_activity
WHERE state <> 'idle'
ORDER BY running DESC
LIMIT 20;

-- sessions sitting in a transaction doing nothing
SELECT pid, application_name, now() - state_change AS idle_for
FROM pg_stat_activity
WHERE state = 'idle in transaction'
ORDER BY idle_for DESC;

-- lock wait chains
SELECT pid, pg_blocking_pids(pid) AS blockers, left(query, 80)
FROM pg_stat_activity
WHERE cardinality(pg_blocking_pids(pid)) > 0;
```

Finally, put p99 next to your timeouts. If p99 exceeds 50% of a timeout, you have no headroom: a small traffic bump starts producing errors users can see.

## 7. A checklist, in the order to apply it

For a service already in production, this order is safe.

1. **Write down every current value.** `server.tomcat.*`, `spring.http.clients.*`, Hikari, the JDBC URL, and `SHOW ALL` on PostgreSQL. Find what you left to defaults first.
2. **Start at the innermost layer.** `lock_timeout` → `statement_timeout` → `transaction_timeout` → `socketTimeout`. Break the order and the outer setting gets ignored.
3. **Always set pgJDBC `socketTimeout`.** Never leave it at 0. It is measured in seconds.
4. **Cut Hikari `connectionTimeout` to 2–3 seconds.** It must be shorter than the request budget.
5. **Set HTTP client timeouts** with the right key for your version (`spring.http.clients.*`), and log the factory that was actually selected.
6. **Give retries a shared deadline.** Check that attempts × per-attempt timeout stays under the request budget.
7. **Recompute pool size from core count.** Verify `instances × maximumPoolSize < max_connections × 0.8`.
8. **Enable `leakDetectionThreshold`.** Start at 5 seconds; split batch jobs onto their own DataSource if they legitimately run long.
9. **Put the four metrics on a dashboard.** `pending`, `timeout`, `busy`, `active`.
10. **Prove it with a load test.** Inject a deliberately slow query and watch where error rate and p99 stop. If the timeouts work, error rate rises and p99 flattens. That is the healthy shape.

## Wrapping up

A timeout is not a performance tweak. It is **the design decision that determines what failure looks like.** A system without timeouts doesn't fail — it slows down, holds resources, and eventually stops entirely. A system with a budget at every layer fails one request at a time.

Three sentences to take away:

- **Inner timeouts shorter than outer ones.** The ones people forget are the database (all zero) and the JDBC `socketTimeout` (zero).
- **Retries share a deadline.** Otherwise retries amplify load instead of absorbing it.
- **Small pools, short waits.** Connection counts come from cores and database limits, never from traffic volume.

With those three in place, the next incident is not "the whole service was down for 12 seconds" but a page saying "a few requests failed in one second" — which is the kind of page you can sleep through.
