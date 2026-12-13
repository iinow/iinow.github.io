---
layout: post
title: "SSE vs WebSocket in Practice — Real-Time Notifications, LLM Streaming, Nginx Buffering, ALB Timeouts, and Spring SseEmitter"
summary: "Most notifications and LLM streaming need SSE. What breaks it: six connections per host, Nginx buffering, ALB's 60s idle timeout, SseEmitter's IOException rule."
image: /img/og/sse-vs-websocket-realtime-design-en.png
image_alt: "SSE vs WebSocket in Practice — Real-Time Notifications, LLM Streaming, Nginx Buffering, ALB Timeouts, and Spring SseEmitter"
category: Dev
lang: en
ref: sse-vs-websocket-realtime-design
permalink: /en/posts/sse-vs-websocket-realtime-design/
---

<dl class="facts">
  <div><dt>Default choice</dt><dd>SSE</dd></div>
  <div><dt>Browser limit</dt><dd>6<small>HTTP/1.1</small></dd></div>
  <div><dt>ALB idle</dt><dd>60<small>s</small></dd></div>
  <div><dt>Nginx buffer</dt><dd>on<small>default</small></dd></div>
  <div><dt>Heartbeat</dt><dd>15–30<small>s</small></dd></div>
</dl>

## "Works locally, reconnects every 60 seconds in production"

You add notifications, test them locally, and everything is fine. Then you deploy, and the symptoms split four ways.

1. **A reconnect is logged exactly every 60 seconds.** Users only say notifications feel slow.
2. **LLM output does not stream token by token; it appears as one block at the end.** Streaming is enabled, but the experience has not changed.
3. **Open a few tabs and ordinary API requests on that site stop.** A refresh fixes it for a moment.
4. **`IOException` piles up in the logs and emitters are never cleaned up.** Redeploys hang on active connections.

Each symptom has a different cause, and no single line of code fixes them. The browser, the proxy or load balancer, and the server each break a different contract. This post starts from SSE as the default and walks the layers in the order they actually fail.

## 1. Choose the protocol first

### 1.1 One-table comparison

| | SSE | WebSocket |
|---|---|---|
| Transport | One long-lived HTTP response (`text/event-stream`) | Starts as HTTP, upgrades the TCP connection (`101`) |
| Direction | Server to client, one way | Bidirectional |
| Reconnect | Built into `EventSource`. Supports `retry:` and `Last-Event-ID` | You implement backoff, resubscribe, state recovery |
| Message format | UTF-8 text, line based (`data:`, `event:`, `id:`) | Text and binary frames |
| Through proxies | A normal HTTP response, usually passes with buffering disabled | Fails behind proxies and load balancers that block upgrades |
| Auth | Cookie (`withCredentials`) or a URL parameter. No custom headers | Headers and cookies on the handshake request |
| Browser API | `EventSource`, `fetch` streams | `WebSocket` |
| Server cost | One async HTTP request per connection | A socket and session state per connection |
| Fits | Notifications, feeds, progress, LLM tokens, deploy status | Chat, collaborative editing, games, low-latency bidirectional |

### 1.2 For notifications, feeds, and LLM output, SSE is the default

Most real-time traffic is server-to-client only. Notifications, timeline updates, job progress, and LLM tokens are all "the client asks once, the server answers many times". SSE fits that shape.

- **The infrastructure stays.** It is not a new protocol, just an HTTP response. Existing auth, logging, WAF rules, and observability mostly apply unchanged.
- **Reconnect already exists.** When the connection drops, the browser reconnects and sends the last `id` it saw as the `Last-Event-ID` header. Rebuilding that on WebSocket means owning backoff, deduplication, and state recovery yourself.
- **It is easy to debug.** `curl -N` reads the stream as-is. WebSocket needs a frame-level tool.

### 1.3 When WebSocket is the right answer

SSE gets expensive when:

- **Traffic goes back and forth many times per second.** Typing indicators, shared cursors, and game input are latency-sensitive and bidirectional. With SSE you would create a new HTTP request per round trip.
- **You send binary.** SSE is UTF-8 text only. Do not inflate audio or image chunks into Base64; use WebSocket.
- **The server pushes a lot and the client keeps talking.** Collaborative editors are the classic case.

### 1.4 The half-and-half pattern

LLM chat is usually "big prompt in (POST), streamed answer out". `EventSource` only does GET, so split it in two.

- **POST the prompt, then read the response body with `fetch` + `ReadableStream`.** You only need an SSE-format parser. You can also send headers.
- **Create a session with POST, then open that session's event stream with `EventSource` (GET).** Choose this when you want the browser to own reconnection.

```mermaid
flowchart TB
  S["Is the server the main sender?"] -->|"yes"| Q["Does the client also send often?"]
  S -->|"no"| W["WebSocket"]
  Q -->|"no"| SSE["SSE"]
  Q -->|"yes"| Q2["More than a few frames per second?"]
  Q2 -->|"yes"| W
  Q2 -->|"no"| MIX["POST + SSE stream"]
  SSE --> P["Check proxy buffering and idle timeouts"]
  MIX --> P
  W --> P
```

## 2. The browser hits the limit first — six connections and EventSource quirks

### 2.1 Six per domain, browser-wide

On HTTP/1.1 a browser keeps only **six connections per domain, counted across the whole browser**, not per tab. An SSE stream holds one of them for the life of the tab.

So six tabs on the same site consume all six connections, and from that moment ordinary `fetch` and image requests to that domain sit in a queue. To the user the site has frozen. MDN documents the limit as a warning, and both Chrome and Firefox closed the issue as "Won't fix".

### 2.2 HTTP/2 turns them into streams

HTTP/2 multiplexes streams over one connection, so the limit of six disappears. The number of concurrent streams is negotiated through `SETTINGS_MAX_CONCURRENT_STREAMS`, commonly defaulting to 100 (MDN also says "defaults to 100").

One thing does not change. **If each tab creates its own `EventSource`, you still get one stream per tab.** Thirty tabs means thirty streams, and the server pays for each one in connections and memory. HTTP/2 removes the wall of six; it does not remove "tabs times streams".

### 2.3 Sharing a single connection

- **SharedWorker** — one worker opens one `EventSource` and every tab receives events over `MessagePort`. The connection survives until the last tab closes.
- **BroadcastChannel** — handles the fan-out between tabs when a single leader tab holds the connection.
- **Web Locks** — `navigator.locks.request` elects a leader tab that owns the connection; when it closes, the next tab takes over.

In practice SharedWorker plus BroadcastChannel is the simplest. A worker cannot use `localStorage`, so keeping the credential in a cookie is cleaner.

### 2.4 Three things EventSource cannot do

1. **It cannot send custom request headers.** The constructor takes only `url` and `withCredentials`. There is no way to attach `Authorization: Bearer ...`.
2. **It only does GET.** No request body.
3. **It cannot send binary.** The stream is UTF-8 text.

For the first, there are three workarounds, in recommended order.

- **Cookie plus `withCredentials: true`** — the most standard. Use an `HttpOnly; Secure; SameSite=Lax` cookie; CORS needs `Access-Control-Allow-Credentials` and an exact origin.
- **`fetch` plus `ReadableStream`** — headers, POST, and cancellation (`AbortController`) all work. You own reconnect, `Last-Event-ID`, and backoff.
- **`@microsoft/fetch-event-source`** — wraps that manual implementation and supports POST, headers, and retry policies.

Putting a token in the query string (`?token=...`) leaves it in access logs, referrers, and browser history. Do not do it.

### 2.5 The reconnect contract: retry, Last-Event-ID, 204

`EventSource` reconnects by these rules.

- After a drop it waits for the **reconnection time** and tries again. That value is implementation-defined (a few seconds); a server sending `retry: 3000` replaces it.
- On reconnect it sends the last `id` it saw as the **`Last-Event-ID` header**. The server reads that header and replays what was missed.
- If the response is **not `200`, or its `Content-Type` is not `text/event-stream`**, the connection fails. The standard signal to stop reconnecting is **`204 No Content`**. It does not mean "nothing to send right now"; it means "do not come back".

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

`id:` must increase monotonically per stream or replay is meaningless. A line starting with `:` is a comment; the browser ignores it but treats it as proof the connection is alive. That single line is the key to the idle timeouts in the next section.

```mermaid
flowchart TB
  C["EventSource connects"] --> OK{"200 and text/event-stream?"}
  OK -->|"no"| STOP["Connection failed, reconnect may stop"]
  OK -->|"yes"| R["Receive events, remember id"]
  R --> D{"Did the connection drop?"}
  D -->|"no"| R
  D -->|"yes"| W["Wait for the retry interval"]
  W --> H["Reconnect with Last-Event-ID"]
  H --> OK
  R --> N["204 response"]
  N --> STOP
```

## 3. Four places proxies and load balancers kill the stream

From here on, the problem is configuration, not code. And it is usually a default.

### 3.1 Nginx — buffering is on by default

Nginx's `proxy_buffering` **defaults to `on`**. It collects the upstream response into `proxy_buffer_size` (4k/8k) and `proxy_buffers` (eight buffers) before sending to the client. That helps ordinary responses and does exactly the wrong thing for event streams. Ten tokens sit in the buffer and arrive together; sometimes nothing appears until the response ends.

There are two ways to turn it off.

```nginx
# Option A: disable per location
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
// Option B: the application tells the proxy
response.setHeader("X-Accel-Buffering", "no");
```

Nginx reads the `X-Accel-Buffering: yes|no` response header and flips buffering accordingly — unless `proxy_ignore_headers` disables that header. Sending it from the application works even when you do not control the proxy configuration, and it keeps working through several proxy hops, so in practice use B as the primary and A as the safety net.

In June 2026 an issue titled "Buffering breaks event streams" (`nginx/nginx#1505`) was filed, and the maintainer answered that it is not a bug. The point: **`Content-Type: text/event-stream` describes a data format, not a delivery model**, so Nginx will not disable buffering based on it. Use `proxy_buffering off` or send `X-Accel-Buffering: no`.

### 3.2 Nginx — read timeout and HTTP version

- **`proxy_read_timeout` defaults to 60 seconds.** The timeout applies **between two successive reads**, not to the whole response. If the upstream sends no byte for 60 seconds, the connection closes. A quiet notification channel without heartbeats dies exactly here. Raise it to an hour or more for SSE, or send heartbeats shorter than 60 seconds.
- **`proxy_http_version`** — the default became **1.1** in 1.29.7 (2026-03-24). Older versions default to 1.0, with no keep-alive and no chunked transfer. If you run an older Nginx, set `proxy_http_version 1.1;` and `proxy_set_header Connection "";` explicitly.
- **`gzip`** — off by default, but if you enabled it with `text/event-stream` in `gzip_types`, the compression buffer reintroduces the delay. `gzip off` in the SSE location is the safe choice.
- **`Cache-Control: no-cache, no-transform`** — keeps caches from storing the response, and `no-transform` stops intermediaries from rewriting or compressing it. This matters especially behind a CDN.

### 3.3 ALB — 60-second idle timeout, and PING does not help

AWS ALB's connection idle timeout (`idle_timeout.timeout_seconds`) **defaults to 60 seconds** and accepts **1 to 4,000 seconds**. After 60 seconds with no data in either direction, the load balancer closes the connection. That is why the reconnect appears exactly every 60 seconds in production only.

There is a common misconception here. **Application Load Balancers do not support HTTP/2 PING frames, and PING does not reset the connection idle timeout.** That sentence is in the AWS documentation. Browser and client keepalive PINGs will not save you; you must send **L7 data**. In SSE that is a comment line.

```java
// A comment event every 15-30 seconds. Browsers ignore it; proxies and LBs count it as data.
@Scheduled(fixedRate = 20_000)
public void heartbeat() {
    for (SseEmitter emitter : emitters.values()) {
        try {
            emitter.send(SseEmitter.event().comment("ping"));
        } catch (IOException e) {
            // clean up by the rule in the next section
        }
    }
}
```

The rule is "comfortably shorter than the idle timeout". With ALB at 60 seconds, use 20-30. If a NAT or firewall sits in between, check its idle timer too (often 300 seconds, sometimes 60). Sending more often than every 15 seconds costs battery and bandwidth on mobile, so around 20 seconds is a good default.

### 3.4 Draining works differently during a deploy

The ALB target group attribute `deregistration_delay.timeout_seconds` defaults to **300 seconds**. But draining means "stop sending new requests"; **it does not close open SSE connections.** The load balancer keeps the existing stream while the pod shuts down, and the client stays attached to the dying instance.

So you build the shutdown order yourself. When Spring's graceful shutdown starts, close every active emitter with `complete()`; `EventSource` then reconnects to a new pod automatically. Skip this and shutdown either waits out the timeout or the stream is killed abruptly. The shutdown budget is covered in [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/), and the ordering between load balancer and application timeouts in [Timeouts and Connection Pools](/en/posts/timeout-and-connection-pool-design/).

Every layer has a timer, and the inner one must be shorter than the outer one.

| Layer | Default | What to do for SSE |
|---|---|---|
| Browser `EventSource` | implementation-defined (seconds) | Tune with `retry:`, handle `Last-Event-ID` |
| Nginx `proxy_read_timeout` | 60s | An hour or more, or heartbeats every 20s |
| ALB `idle_timeout` | 60s | Heartbeat every 20-30s, raise to 120s if needed |
| Tomcat `asyncTimeout` | 30s | Set an explicit `SseEmitter` timeout |
| Application emitter | unset | Match the session lifetime |

## 4. Spring SseEmitter in practice

### 4.1 Skeleton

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
            // send a first byte so the response headers are committed
            emitter.send(SseEmitter.event().comment("connected"));
            registry.replay(user.id(), lastEventId, emitter);
        } catch (IOException e) {
            registry.remove(user.id(), emitter);
        }
        return emitter;
    }
}
```

Three points. **Register the callbacks before returning**, **send a first event or comment immediately** so headers are committed, and **remove from the registry in all three callbacks**. Miss one and the emitter stays in the map, growing memory.

### 4.2 Always set the timeout

`SseEmitter()` sets no timeout. The MVC async timeout applies, and if that is unset, the **servlet container default** does. Tomcat's `asyncTimeout` default is **30 seconds**. Use a bare `new SseEmitter()` and the stream ends after 30 seconds. In development you never notice; in production it looks like "sometimes it drops".

- Set it per request with `new SseEmitter(ms)`.
- To change the global default, set `spring.mvc.async.request-timeout`.
- Match the session lifetime (say, a 30-minute access token) and, on expiry, send an event such as `event: token-expired` and then `complete()` cleanly. If you just cut the connection, clients see an error and reconnect in a loop.

### 4.3 On IOException, log and stop

When a client closes a tab or the network drops, `emitter.send()` throws `IOException`. At that point **do not call `emitter.complete()` or `emitter.completeWithError()` yourself.** The Spring MVC documentation is explicit: the servlet container raises an `AsyncListener` error notification, and Spring MVC calls `completeWithError` inside it, performing a final `ASYNC` dispatch. Completing first races that flow and produces `IllegalStateException` or double-completion logs.

```java
try {
    emitter.send(SseEmitter.event().id(id).name("notification").data(payload));
} catch (IOException e) {
    log.debug("client gone: {}", userId);   // cleanup is the container's job
    registry.remove(userId, emitter);
}
```

Removing from the registry is still yours. The container cleans up the connection; only you can clean up your map.

### 4.4 Virtual threads and pinning

Writes in `SseEmitter` were once guarded by a `synchronized` block. On JDK 21 virtual threads, blocking I/O inside `synchronized` pins the carrier thread, so creating one virtual thread per connection buys nothing. Spring Framework replaced it with a `ReentrantLock` (issue `#30996`, 2023). Later the `synchronized` blocks left in `ResponseBodyEmitter` were cleaned up too (`#35422` to PR `#35423`, merged September 2025).

The current state:

- On current Spring Framework (6.2.x and 7.x), `SseEmitter` and `ResponseBodyEmitter` writes use `ReentrantLock` and do not pin virtual threads.
- JDK 24 greatly reduced `synchronized` pinning (JEP 491), but upgrading the framework is the reliable fix.
- How to enable virtual threads and what to watch for is in [Spring Boot 4 Virtual Threads](/en/posts/spring-boot-4-virtual-threads/).

### 4.5 Fan-out across instances and replay

A `ConcurrentHashMap<Long, Set<SseEmitter>>` only works inside one JVM. With three instances the user's emitter lives on A while the event is produced on B. That calls for a broadcast.

- **Redis Pub/Sub** — publish to a channel; every instance receives and pushes only to its local emitters. Lightweight, but Pub/Sub stores no history, so **events during a disconnect cannot be replayed.**
- **Redis Streams** (`XADD`) — keeps recent events with IDs. On reconnect, read everything after `Last-Event-ID` with `XRANGE`. Trim with `MAXLEN ~`.
- **Kafka** — every instance must read all partitions for fan-out (consumer groups would give the message to only one instance). Right for high volume, overkill for a small service.

Watch the ordering race. If a new event arrives while you are replaying history to a reconnecting client, you get duplicates or inverted order. The practical order is **attach the live subscription first, then send the missed range, deduplicating by id**.

```mermaid
flowchart TB
  E["Event produced (other instance)"] --> X["Redis Stream XADD"]
  X --> P["Publish to Pub/Sub channel"]
  P --> LA["Instance A local emitters"]
  P --> LB["Instance B local emitters"]
  LA --> C["Browser tab receives"]
  LB --> C
  C --> R["Connection drops and reconnects"]
  R --> H["Send Last-Event-ID"]
  H --> Q{"Still in the stream?"}
  Q -->|"yes"| RP["XRANGE replays the gap"]
  Q -->|"no"| SN["Fetch current state from a snapshot API"]
  RP --> C
  SN --> C
```

### 4.6 Shutdown and memory

- **Shutdown**: iterate active emitters in `@PreDestroy` or `SmartLifecycle.stop()` and call `complete()`. Clients reconnect immediately to another instance. Spring Boot has defaulted `server.shutdown=graceful` since 3.4.
- **Caps**: limit emitters per instance and streams per user. One user with 50 tabs means 50 streams. Adopt a policy that closes the oldest beyond five to ten per user.
- **Observability**: track active emitters, heartbeat failures, and average connection lifetime. A spike in reconnects usually means a load balancer timeout or proxy setting changed. For wiring metrics and traces, see [OpenTelemetry Distributed Tracing in Practice](/en/posts/opentelemetry-distributed-tracing-design/).

## 5. Operating WebSocket (STOMP) once you choose it

### 5.1 Sticky sessions or an external broker

A WebSocket session lives in instance memory. Scale out and the same user's requests land on another instance that has never heard of the session. There are two routes.

- **Sticky sessions** — enable stickiness on the ALB target group so a client keeps hitting the same target. Fastest to set up, but sessions are reshuffled on deploys and autoscaling, and one instance dying drops every session on it at once.
- **External broker** — Spring's `enableStompBrokerRelay` connects RabbitMQ or ActiveMQ. Instances become stateless and the broker tracks subscriptions. More operational cost, cleaner scaling.

### 5.2 Heartbeats

STOMP negotiates heartbeats in both directions with the `heart-beat` header. WebSocket has its own ping frames, but as with SSE, **ALB does not reset its idle timeout on PING**. Keep the STOMP heartbeat shorter than the ALB idle timeout. `0,0` disables heartbeats, so set the values explicitly rather than leaving defaults and later asking why the connection drops every 60 seconds.

### 5.3 Slow clients and buffer limits

A WebSocket session assumes only one thread sends at a time. When a client is slow, subsequent messages buffer until a limit is hit and the session is closed. Spring's defaults:

| Setting | Default | Meaning |
|---|---|---|
| `sendTimeLimit` | 10s | Time allowed for a single send |
| `sendBufferSizeLimit` | 512KB | Maximum buffered unsent data |
| `messageSizeLimit` | 64KB | Maximum inbound STOMP frame |
| `timeToFirstMessage` | 60s | Time allowed for the first STOMP frame after connect |

For slow mobile clients, shrink or coalesce messages before raising `sendBufferSizeLimit`. Bigger buffers quietly grow server memory.

```java
@Override
public void configureWebSocketTransport(WebSocketTransportRegistration registration) {
    registration.setSendTimeLimit(15_000)
                .setSendBufferSizeLimit(1024 * 1024)
                .setMessageSizeLimit(128 * 1024);
}
```

## 6. Checklist

**Server**

- [ ] Is the `SseEmitter` timeout explicit (Tomcat default is 30s)?
- [ ] Do `onCompletion`, `onTimeout`, and `onError` all remove from the registry?
- [ ] Do you avoid calling `complete()` on `IOException`?
- [ ] Is a heartbeat sent every 20 seconds or so?
- [ ] Does fan-out across instances go through Pub/Sub or Streams?
- [ ] Does `Last-Event-ID` replay the gap after a reconnect?

**Proxy and load balancer**

- [ ] `proxy_buffering off` or `X-Accel-Buffering: no`
- [ ] `proxy_read_timeout` at an hour or more
- [ ] `gzip off`, `Cache-Control: no-cache, no-transform`
- [ ] ALB `idle_timeout` of 60s checked against the heartbeat interval
- [ ] Active emitters closed before the pod stops

**Client**

- [ ] HTTP/2, or the six-connection limit avoided per tab
- [ ] SharedWorker sharing the connection when many tabs are expected
- [ ] Auth handled with cookies (fetch streams when headers are required)
- [ ] `204` treated as "stop reconnecting"

## Closing

Choosing SSE or WebSocket is not taste; it is the shape of the traffic. If the server only sends, SSE is almost always cheaper. If you need low-latency bidirectional traffic, WebSocket is right. Whichever you pick, the outages come from defaults between layers, not from the protocol: buffering on, a 60-second idle timeout, a 30-second async timeout, and code that never cleans up closed connections.

Fix those four first and the features you add on top behave as expected. To push cache invalidation events over SSE, read the Pub/Sub section of [Redis Cache in Practice](/en/posts/redis-cache-design/); for connection cleanup during deploys, pair this with [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/).
