---
layout: post
title: "gRPC in Production: Protobuf Evolution, HTTP/2 Load Balancing, Deadlines, Keepalive, and Spring gRPC"
summary: "Ten pods, yet one took 90% of CPU. Keepalive at 10s brought too_many_pings. Protobuf evolution, HTTP/2 load balancing, deadlines, retries, and Spring gRPC 1.0."
image: /img/og/grpc-production-design-en.png
image_alt: "gRPC in Production: Protobuf Evolution, HTTP/2 Load Balancing, Deadlines, Keepalive, and Spring gRPC"
category: Dev
lang: en
ref: grpc-production-design
permalink: /en/posts/grpc-production-design/
---

<dl class="facts">
  <div><dt>Keepalive</dt><dd>5 min</dd></div>
  <div><dt>Jitter</dt><dd>±20%</dd></div>
  <div><dt>Spring gRPC</dt><dd>1.0</dd></div>
  <div><dt>grpc-java</dt><dd>1.77</dd></div>
</dl>

## "We scaled to 10 pods and only pod 1 is working"

On a Friday morning, the order service's gRPC server hit 90% CPU, so the HPA scaled it from 1 pod to 10. Ten minutes later the dashboard showed pod 1 at 90% and the other nine at 2-3%. Traffic was flat, and every pod was Ready.

The cause was the **gRPC channel**. gRPC runs on HTTP/2, and HTTP/2 multiplexes many RPC streams over a single TCP connection. A client opens one long-lived connection and puts every request on it. A Kubernetes `Service` (ClusterIP) is an L4 construct: it picks a pod **only when the TCP connection is established**. Once one connection lands on pod 1, every stream that follows goes to pod 1. Adding pods does little because new connections almost never happen, so scale-out is effectively neutralized.

So we "fixed" it by lowering the client keepalive to 10 seconds, hoping connections would rotate. A few minutes later this error flooded in.

```
UNAVAILABLE: HTTP/2 error code: ENHANCE_YOUR_CALM
  debug data: too_many_pings
```

By default, the server closes the connection with `GOAWAY` when a client sends PINGs **more often than once every five minutes**. The setting meant to fix the outage created a new one.

Both incidents came from the **connection layer**, not business code. gRPC has different defaults from HTTP/1.1 REST, and ignoring those defaults hurts quietly in production. This post lays out the production baseline in eight parts.

1. **Protobuf schema evolution and compatibility** (1)
2. **HTTP/2 multiplexing and L7 load balancing on Kubernetes** (2)
3. **Deadline propagation and server-side cancellation** (3)
4. **HTTP/2 PING keepalive and `too_many_pings`** (4)
5. **Transparent retry, retry policy, retry throttling** (5)
6. **Standard error model vs rich error model** (6)
7. **Spring gRPC 1.0 in practice** (7)
8. **A 12-point production checklist** (8)

## 1. Protobuf schema evolution and compatibility

A gRPC API contract is a `.proto` file. With HTTP APIs, renaming a field is easy when you deploy server and client together. With Protobuf, the **field number** is the field's identity on the wire, so the rules are different. Once a field number has shipped, it is effectively permanent.

### 1.1 Field numbers and `reserved`

Field numbers range from 1 to 536,870,911, and 19,000-19,999 are reserved for the Protobuf implementation. Each number is encoded as a varint tag together with a 3-bit wire type.

| Field number | Tag size |
|---|---|
| 1-15 | 1 byte |
| 16-2047 | 2 bytes |

That is why common fields go in the low numbers and later additions go at the end. Once the first 15 numbers are used up, every new field costs one extra byte.

When you delete a field, leave its number and name in `reserved`.

```proto
message Order {
  reserved 7, 9 to 11;
  reserved "legacy_note";

  string id = 1;
  int64 amount = 2;
  Status status = 3;
}
```

Without a reserved number, someone in the future can reuse it for a new field, and old serialized data will be misread with the new meaning. Field names are reserved because JSON and TextFormat encodings use the name verbatim. You cannot mix names and numbers in a single `reserved` statement.

Changing a field number is **the same as deleting the field and adding a new one.** "Tidying up" the numbering is one of the most common causes of wire corruption.

### 1.2 Wire-safe, wire-compatible, wire-unsafe

The proto3 guide on `protobuf.dev` splits schema changes into three tiers.

```mermaid
flowchart TD
  A["Schema change"] --> B["Wire-safe<br/>add field · delete + reserved<br/>add enum value · move to new oneof"]
  A --> C["Wire-compatible<br/>int32 ↔ int64, string ↔ bytes<br/>safe only if value ranges are managed"]
  A --> D["Wire-unsafe<br/>change field number<br/>move field into existing oneof"]
```

**Wire-safe** changes are safe without risk of data loss or parse failures.

- Adding a new field
- Removing a field (as long as the number goes into `reserved`)
- Adding a value to an `enum` (an exhaustive switch may still break at compile time in some languages)
- Moving a single explicit-presence field into a new `oneof`
- Changing a `oneof` with only one field into an explicit-presence field

**Wire-compatible** changes let both sides parse the same bytes, but the result can be lossy, so rollout order must be managed.

| Change | Caution |
|---|---|
| `int32`, `uint32`, `int64`, `uint64`, `bool` are mutually compatible | A 64-bit value read as 32-bit has its upper bits truncated |
| `sint32` ↔ `sint64` | Compatible only with each other, not with other integer types |
| `fixed32` ↔ `sfixed32`, `fixed64` ↔ `sfixed64` | Same-width fixed encodings only |
| `string` ↔ `bytes` | Only when the bytes are valid UTF-8; message ↔ `bytes` also works |
| singular ↔ `repeated` | Numeric types are generally unsafe because of packed encoding |
| `enum` ↔ `int32` etc. | How unknown enum values are represented differs by language |

**Wire-unsafe** changes break when old data is read with the new schema, or new data with the old schema.

- Changing the number of an existing field
- Moving a field into an existing `oneof` (moving a single field into a **new** `oneof` is safe)

The production rule is simple. **Public `.proto` files should receive wire-safe changes only.** Make wire-compatible changes only when you can guarantee that every participant has deployed the new schema before any new-range value is written.

### 1.3 proto3 presence and `edition = "2024"`

In proto3, scalar fields have **implicit presence** by default. A default value (0, false, empty string) is not serialized, and the receiver cannot tell whether 0 was sent explicitly or omitted. Adding `optional` gives the field **explicit presence**, and `hasXxx()` tells you whether it was set.

| Kind | Default sent? | Presence check | Typical use |
|---|---|---|---|
| implicit (proto3 default) | no | not possible | most scalars |
| `optional` (explicit) | yes, when set | `hasField()` | PATCH, nullable values |
| message types | distinct from unset | `hasField()` | always have presence |
| `oneof`, `repeated`, `map` | — | presence by membership | — |

The proto3 guide recommends `optional` "for maximum compatibility with Protobuf editions and proto2". If a field must distinguish "0" from "not set", `optional` is the answer.

Modern Protobuf uses **`edition = "2024"`** (Protobuf Editions) instead of `syntax`. As of December 2026 the latest released edition is 2024. An edition sets feature defaults such as `features.field_presence = EXPLICIT` per file, message, or field. Editions do not change the binary wire format. For new `.proto` files, pick a team standard between `proto3` and `edition = "2024"`, and migrate existing files gradually with tooling such as `prototiller`.

## 2. HTTP/2 multiplexing and L7 load balancing on Kubernetes

### 2.1 Why an L4 `Service` neutralizes scale-out

With HTTP/1.1, a client usually uses one connection per in-flight request (keep-alive reuses them, but not concurrently) and keeps a pool of connections. With several connections in the pool, an L4 load balancer sends each connection to a different pod, so load spreads roughly evenly.

HTTP/2 is different. It **multiplexes tens to hundreds of streams over one TCP connection**. A gRPC channel holds that one connection and puts every RPC on it. A Kubernetes `Service` (ClusterIP) is an L4 device that performs DNAT once using kube-proxy's iptables, IPVS, or nftables rules, and the choice happens **once, when the TCP connection is established**. Connection tracking (conntrack) then keeps sending that connection to the same pod.

```mermaid
sequenceDiagram
  participant C as gRPC client
  participant S as Service (L4)
  participant P1 as Pod 1
  participant P2 as Pod 2
  C->>S: Open TCP connection (HTTP/2)
  S->>P1: DNAT to pod 1 at connect time
  C->>P1: streams 1..N all to pod 1
  Note over P1: CPU 90%
  Note over P2: idle
  P1-->>C: GOAWAY (max connection age)
  C->>S: new TCP connection
  S->>P2: pod 2 this time
```

Adding pods does not teach existing clients about them. Only a new connection picks a new pod, and if the autoscaler scaled because the old pod was busy, it is already too late.

### 2.2 Option 1: spread streams in an L7 proxy

The most common fix is to put an HTTP/2-aware L7 proxy in front of gRPC.

- **Envoy** balances HTTP/2 streams individually across the upstream cluster. Istio sidecars and gateways, and Envoy Gateway, take this route.
- **Istio** has the sidecar Envoy accept outbound gRPC connections and distribute streams across endpoints.
- **Cilium** handles in-cluster gRPC traffic at service granularity with eBPF-based L7 policy and Envoy integration.

The upside is that no client code changes. The client still targets a single `service:port`.

The costs are real.

- **One extra hop.** Round-trip latency grows, and the latency tail can get longer.
- **TLS termination cost** moves to the proxy, or gets terminated twice with end-to-end mTLS.
- **The proxy must speak HTTP/2 properly.** If it downgrades to HTTP/1.1, multiplexing is gone and keepalive PINGs stop at the proxy.
- You now operate one more thing: upgrades, resources, failure isolation.

### 2.3 Option 2: Headless Service plus client-side load balancing

Kubernetes has a **Headless Service** with `clusterIP: None`. Its DNS returns not one virtual IP but the **list of ready pod IPs**.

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

A gRPC client re-resolves this DNS periodically, refreshes its address list, and balances **per RPC** rather than per connection. With grpc-java, target `dns:///order-service.default.svc.cluster.local:9090` and set the load-balancing policy to `round_robin`. Spring gRPC defaults a channel's `default-load-balancing-policy` to `round_robin`.

A more advanced setup is **xDS**. The gRPC client receives endpoints, weights, and policies such as circuit breaking from an xDS control plane and load-balances directly. This is the "proxyless gRPC" architecture that gives client-side L7 control with no service mesh.

Here is the comparison.

| Aspect | L7 proxy (Envoy, Istio, Cilium) | Headless + client LB |
|---|---|---|
| Client change | none | target address and LB policy |
| Extra hop and latency | yes | no |
| TLS | terminated or re-terminated at the proxy | stays end-to-end |
| Fine-grained policy | routing, retries, circuit breaking in the proxy | client settings only without xDS |
| Operational burden | proxy and control plane | DNS TTL and re-resolution behavior |
| Best fit | polyglot clients, central policy | same stack and language, latency-sensitive |

With either approach, check the **Service DNS TTL and the client's re-resolution interval**. If the JVM DNS cache (`networkaddress.cache.ttl`) and the gRPC resolver refresh do not line up, clients keep dialing dead pod addresses long after the pod is gone. For how this interacts with health checks and readiness, see [Kubernetes Probes and Resource Limits in Production](/en/posts/k8s-probes-and-resources-design/).

### 2.4 Managing connection lifetime on the server: `MAX_CONNECTION_AGE`

Even with client-side load balancing, and certainly with plain L4, rotating connections on the server side helps. A gRPC server controls connection lifetime with two options.

- `MAX_CONNECTION_AGE`: maximum time a connection may live (default infinite)
- `MAX_CONNECTION_AGE_GRACE`: grace period for in-flight RPCs after that age (default infinite)

When `MAX_CONNECTION_AGE` is reached, the server sends the client `GOAWAY`: "stop creating new streams; I will let in-flight ones finish within the grace period." The client opens a new connection, which can be assigned to another pod through the L4 `Service`. It also serves as a safety valve to cut connections that one pod has held for too long.

```java
NettyServerBuilder.forPort(9090)
    .maxConnectionAge(30, TimeUnit.MINUTES)
    .maxConnectionAgeGrace(5, TimeUnit.MINUTES);
```

In Spring gRPC the same values are `spring.grpc.server.keep-alive.max-age` and `max-age-grace` (or a `ServerBuilderCustomizer`). The overlap with graceful shutdown is covered in [Graceful Shutdown in Production](/en/posts/graceful-shutdown-design/).

## 3. Deadline propagation and server-side cancellation

### 3.1 An absolute deadline in time, converted to a timeout per hop

A gRPC deadline is an **absolute point in time** past which the client will not wait. Because clocks on different servers can drift, gRPC does not forward the deadline as-is across hops; it converts it to the **remaining time (a timeout)**. If a client sends a 2-second deadline and the first server spends 0.5 seconds before calling the next server, the downstream call goes out with a 1.5-second timeout. Since elapsed time is deducted, clock skew between servers does not matter.

```mermaid
sequenceDiagram
  participant C as Client
  participant A as Order service
  participant B as Billing service
  C->>A: RPC (deadline 2s)
  Note over A: 0.5s spent before calling billing
  A->>B: RPC (propagated as 1.5s timeout)
  Note over B: 1.5s budget left
  C--xA: DEADLINE_EXCEEDED
  A--xB: CANCELLED propagated
```

Propagation is on by default in Java and Go, and has to be enabled explicitly in some implementations such as C++. If you wire it yourself, read the remaining time from `Context.current().getDeadline()` (grpc-java) and apply it to the next call.

### 3.2 The default is no deadline at all

If you do not set a deadline, gRPC has **no default deadline**. A client can wait effectively forever, and the server keeps working on a request whose client has already left. The official guide is blunt: derive a deadline from network latency and server processing time, validate it with load testing, and **always set it explicitly on the client**.

```java
OrderReply reply = stub.withDeadlineAfter(2, TimeUnit.SECONDS)
    .createOrder(request);
```

Spring gRPC channels have `default-deadline` for a channel-wide default. Still, "one deadline for every RPC" is usually wrong. Use different budgets per method or purpose, such as 2 seconds for a quick lookup and 30 seconds for a slow batch-style call, and split them by layer so a downstream call never exceeds the upstream budget ([Timeouts and Connection Pools in Production](/en/posts/timeout-and-connection-pool-design/)).

When a deadline expires, the two sides see different statuses.

- Client: `DEADLINE_EXCEEDED`
- Server: the call is cancelled and handled as `CANCELLED`

### 3.3 The server has to check for cancellation to stop

There is an important trap. The server cancels the RPC when the deadline passes, but **it does not forcibly stop work the application has already started.** A loop, query, or outbound call inside the handler has to notice the cancellation and return.

```java
public void createOrder(OrderRequest req, StreamObserver<OrderReply> resp) {
    Context ctx = Context.current();
    for (OrderLine line : req.getLinesList()) {
        if (ctx.isCancelled()) {
            return;  // the client is gone; stop doing work
        }
        inventory.reserve(line);
    }
    ...
}
```

In grpc-java, poll `Context.current().isCancelled()` or register a listener with `Context.current().addListener(...)`. In Go, check `ctx.Done()` and `ctx.Err()`. For long streaming RPCs, remember that a deadline applies to the **whole stream**. A 30-minute stream with no deadline lives until the connection breaks; with a deadline it is cut at that instant. Streaming usually needs a heartbeat or resume design as well. The proxy idle-timeout problem for long-lived connections is covered in [SSE vs WebSocket in Production](/en/posts/sse-vs-websocket-realtime-design/).

## 4. HTTP/2 PING keepalive and defending against `too_many_pings`

### 4.1 HTTP/2 PING and the keepalive defaults

HTTP/2 has a `PING` frame, so a connection with no data flowing can still be checked for liveness. gRPC keepalive sends this PING periodically and closes the connection if no ACK arrives within the timeout. It detects dead connections before a proxy or NAT drops idle ones.

The defaults from the official guide (`grpc.io/docs/guides/keepalive/`) are:

| Option | Client default | Server default |
|---|---|---|
| `KEEPALIVE_TIME` | `INT_MAX` (disabled) | 7,200,000ms (2 hours) |
| `KEEPALIVE_TIMEOUT` | 20,000ms (20 seconds) | 20,000ms (20 seconds) |
| `KEEPALIVE_WITHOUT_CALLS` | false | — |
| `PERMIT_KEEPALIVE_WITHOUT_CALLS` | — | false |
| `PERMIT_KEEPALIVE_TIME` | — | 300,000ms (5 minutes) |
| `MAX_CONNECTION_IDLE` | — | `INT_MAX` (infinite) |
| `MAX_CONNECTION_AGE` | — | `INT_MAX` (infinite) |
| `MAX_CONNECTION_AGE_GRACE` | — | `INT_MAX` (infinite) |

So by default **the client sends no PINGs, the server pings every two hours, and a client pinging more often than every five minutes is rejected.**

### 4.2 `too_many_pings` is the server's defense line

The server does not accept every PING. A gRPC server closes the connection when a client sends PINGs with no data or header frames in between at an interval shorter than `PERMIT_KEEPALIVE_TIME` (default 5 minutes), or sends PINGs with no outstanding streams (`PERMIT_KEEPALIVE_WITHOUT_CALLS=false`). The frame it sends is `GOAWAY`, the HTTP/2 error code is `ENHANCE_YOUR_CALM`, and the debug data is `too_many_pings`.

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Server
  C->>S: PING (no calls, every 10s)
  Note over S: PERMIT_KEEPALIVE_TIME default 5 min
  S--xC: GOAWAY ENHANCE_YOUR_CALM too_many_pings
  Note over C: surfaces as UNAVAILABLE
```

On the client it looks like this.

```
UNAVAILABLE: HTTP/2 error code: ENHANCE_YOUR_CALM
  debug data: too_many_pings
```

This notorious error does not mean "the server is broken". It means **the client configuration exceeds what the server permits**. To avoid DDoS, the guide warns against enabling keepalive without calls and against setting client keepalive much below one minute. It echoes the "send heartbeats shorter than the proxy idle timeout" advice from [SSE vs WebSocket in Production](/en/posts/sse-vs-websocket-realtime-design/), but with gRPC you must read **the interval the server allows** first.

### 4.3 Realistic keepalive settings

| Situation | Client | Server |
|---|---|---|
| Keep defaults | keepalive disabled | as-is |
| Behind an LB or NAT with a 60-second idle timeout | `keepAliveTime` 30-60s, `keepAliveTimeout` 10-20s | lower `permitTime` below that, or explicitly allow `permitWithoutCalls` |
| Long-running streams | keepalive works better with active streams | shorten server `time` (2 hours) for rotation |
| Avoid keeping idle connections alive | keep `keepAliveWithoutCalls=false` | clean idle connections with `maxIdle` |

```yaml
spring:
  grpc:
    server:
      keep-alive:
        time: 2h          # server PING interval (default 2 hours)
        timeout: 20s
        permit-time: 30s  # minimum client PING interval this server allows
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

The point is to match the two **as a pair**. Lowering the client `keep-alive-time` to 30 seconds means the server `permit-time` must also come down to 30 seconds or less. If the server stays at the 5-minute default and only the client changes, section 4.2's `too_many_pings` reproduces exactly. Conversely, lowering only the server `permit-time` without documenting it sets up another client team for the same trap.

In grpc-java:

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

## 5. Transparent retry, retry policy, retry throttling

### 5.1 Transparent retry is on even without a policy

Retries in gRPC are enabled by default, but there is **no default retry policy.** Even without a policy, gRPC performs a transparent retry for low-level races. Per the official guide (`grpc.io/docs/guides/retry/`):

- **Unlimited** transparent retries when the RPC never leaves the client
- **A single** transparent retry when the RPC reached the server gRPC library but was never seen by the application logic

The guide notes that the second case adds network load. Transparent retries happen only when gRPC is certain the server did not process the RPC. Any failure where the server application might have processed the call is not retried unless you configure a policy.

### 5.2 Retry policy: only before response headers arrive

A retry policy is written as JSON in the service config, per method.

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

- `maxAttempts` is the **total attempts including the first**. With 4, there are 3 retries.
- Backoff gets ±20% jitter automatically. With `initialBackoff` of 100ms, the first wait is a random value between 80 and 120ms.
- **The RPC is committed as soon as response headers arrive** and is no longer retried. Whatever headers the server sent, gRPC treats the call as processed from that point.
- Put **only codes that are safe to retry idempotently** in `retryableStatusCodes`. `UNAVAILABLE` is the classic choice. `RESOURCE_EXHAUSTED` should be added carefully only with `RetryInfo` or a backoff policy. Never add codes where retrying gives the same result, such as `INVALID_ARGUMENT` or `PERMISSION_DENIED`.

Retries run inside the original deadline budget. If the first attempt takes 1.9 seconds of a 2-second deadline, the second attempt has 0.1 seconds to work with. When you add a retry policy, **calculate the overall latency budget and the attempt count together.** Combining retries with circuit breakers is covered in [Circuit Breakers and Retries in Production](/en/posts/circuit-breaker-and-retry-design/).

### 5.3 Retry throttling: preventing retry storms

Retries are most dangerous when the server is overloaded. A gRPC client can track tokens per server to limit retries.

```json
"retryThrottling": {
  "maxTokens": 10,
  "tokenRatio": 0.1
}
```

- `token_count` starts at `maxTokens` per server
- Each failed RPC decrements by 1
- Each successful RPC increments by `tokenRatio`
- If `token_count` drops below half of `maxTokens`, retries pause until it recovers

With `maxTokens: 10` and `tokenRatio: 0.1`, 10 failures stop retries, and 50 successes replenish them. Choose these numbers from the server's error rate and traffic pattern; smaller values are more conservative.

## 6. Standard error model vs rich error model

### 6.1 Seventeen standard status codes and network failures

The standard gRPC error is one status code plus an optional message. Every language library supports it and it does not depend on the data format (Protobuf or otherwise). There are 17 codes including `OK`.

| Code | Meaning |
|---|---|
| `OK` (0) | success |
| `CANCELLED` | cancelled by the client |
| `UNKNOWN` | unknown error (e.g. server exception) |
| `INVALID_ARGUMENT` | bad request value |
| `DEADLINE_EXCEEDED` | deadline expired |
| `NOT_FOUND` | target not found |
| `ALREADY_EXISTS` | already exists |
| `PERMISSION_DENIED` | not permitted |
| `RESOURCE_EXHAUSTED` | quota or flow-control limit |
| `FAILED_PRECONDITION` | cannot run in the current state |
| `ABORTED` | concurrency conflict or aborted transaction |
| `OUT_OF_RANGE` | out of range |
| `UNIMPLEMENTED` | not implemented on the server |
| `INTERNAL` | internal server error |
| `UNAVAILABLE` | temporarily unavailable or shutting down |
| `DATA_LOSS` | unrecoverable data loss |
| `UNAUTHENTICATED` | authentication failed |

Network failures map into two branches according to the guide.

- If no data was transmitted before the deadline expired, or some data was transmitted but **no other failure was detected before the deadline**, the result is `DEADLINE_EXCEEDED`
- If **some data, such as request metadata, was transmitted before the connection broke**, the result is `UNAVAILABLE`

The same "no response" gets a different code depending on how far the request got, so retry decisions must tell them apart. With `DEADLINE_EXCEEDED`, time is already spent, so there is usually no budget left to retry.

### 6.2 Rich error model: `google.rpc.Status`

A code and a message can hardly express which field was wrong and why. With Protobuf you can use Google's rich error model: put messages as `Any` in the `details` of `google.rpc.Status` and send them as **trailer metadata (`grpc-status-details-bin`)**.

| Message | Purpose |
|---|---|
| `BadRequest` | per-field violations (`fieldViolations`) |
| `ErrorInfo` | machine-readable `reason`, `domain`, `metadata` |
| `RetryInfo` | how long to wait before retrying (`retryDelay`) |
| `QuotaFailure` | quota violation details |
| `DebugInfo` | debug details and stack traces |
| `LocalizedMessage` | locale-specific message |
| `Help` | help links |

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

On the client, `StatusProto.fromThrowable(t)` returns the `com.google.rpc.Status`, and you unpack `details` with `is(BadRequest.class)` and friends.

### 6.3 The trade-offs of the rich error model

The official guide warns about the following when you adopt the extended error model.

- **Uneven language support**: C++, Go, Java, Python, and Ruby support it, but Node.js and grpc-web are still issues, and grpc-core (C) is not likely to ever support it. You end up with clients that receive details they cannot read.
- **Poor visibility for proxies and loggers**: existing HTTP proxies, loggers, and standard HTTP request processors do not see trailer details. Counting "how many of these errors" has to rely on the status code.
- **Worse HTTP/2 header compression**: different details in the trailer on every response cause more HPACK cache misses and affect head-of-line blocking.
- **Header size limits**: large details can exceed the max headers size limit and **lose even the original status code**.

The production rule: **control flow and retry decisions ride on the standard status code**, while details are attached in small amounts only for humans or for clients that render field-level form errors. It plays a role similar to [RFC 9457 Problem Details](/en/posts/spring-boot-error-handling-problem-details/) in Spring MVC, but gRPC details travel as binary trailer metadata, adding the header-limit and visibility constraints.

## 7. Spring gRPC 1.0 in practice

### 7.1 Versions and dependencies

Spring gRPC `1.0.0` went GA on December 4, 2025. It supports Spring Boot 4 / Spring Framework 7, embraces Java 25 (LTS) while keeping a Java 17 baseline, and adds JSpecify-based null safety. The BOM manages `io.grpc:grpc-bom` 1.77.0 and `protobuf-java` 4.33.1.

```groovy
dependencies {
    implementation platform("org.springframework.grpc:spring-grpc-dependencies:1.0.0")
    implementation "org.springframework.grpc:spring-grpc-spring-boot-starter"
}
```

One caveat. `org.springframework.grpc:spring-grpc-spring-boot-starter` was **marked deprecated at the same time as the 1.0 release.** Auto-configuration was originally meant to move into Spring Boot 4.0, slipped, and stayed in Spring gRPC; the team announced it would move to Spring Boot in 1.1.0 (Spring Boot 4.1). As of December 2026 the latest is `1.1.2`, and from the 1.1 line onward this starter coordinate is no longer published. For a project on 1.0, the deprecation is just a heads-up about an upcoming move, so nothing hurts today, but your upgrade plan should account for it.

### 7.2 Server

Register at least one `BindableService` bean. The simplest form is a class extending the generated `ImplBase` annotated with `@Service`.

```java
@Service
class OrderGrpcService extends OrderServiceGrpc.OrderServiceImplBase {
    @Override
    public void createOrder(OrderRequest request, StreamObserver<OrderReply> responseObserver) {
        ...
    }
}
```

The default port is **9090**. Add `io.grpc:grpc-services` to the classpath and gRPC Health (plus Reflection) is auto-configured. With at least one `BindableService`, server-side gRPC Health is on by default; without one, set `spring.grpc.server.health.enabled=true` explicitly. Update health through the `HealthStatusManager` bean.

Customize the server with `ServerBuilderCustomizer` beans or Spring gRPC properties such as `spring.grpc.server.port`, `keep-alive.time`, `permit-time`, `max-age`, and `shutdown-grace-period` (default 30 seconds). Exceptions can be handled consistently with `GrpcExceptionHandler` beans.

### 7.3 Client

On the client side, create channels with `GrpcChannelFactory` or let `@ImportGrpcClients` create stub beans. In a Spring Boot application the default scan already matches, so you do not need the annotation unless you change its attributes.

Channels are configured by name.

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

`spring.grpc.client.channels.<name>.address` is the target, and the unnamed fallback channel is configured under `spring.grpc.client.default-channel.*`. Things that are awkward as properties, such as retries and service config, go in a `GrpcChannelBuilderCustomizer`.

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

**One trap.** The official reference warns not to call `builder.build()` inside a customizer. The channel factory owns channel creation and the `build()` call, so calling it yourself leaves orphaned channels. For the same reason, prefer interceptor beans (`@GlobalClientInterceptor`) or `ChannelBuilderOptions` over `builder.intercept(...)` in a customizer.

### 7.4 Testing: `spring-grpc-test` and an in-process server

With gRPC tests you can talk to the server from inside the application without opening a network port. Add `spring-grpc-test`, and a `@SpringBootTest` starts the gRPC server in-process; clients from the auto-configured `GrpcChannelFactory` connect to it.

```java
@SpringBootTest
@AutoConfigureInProcessTransport
class OrderGrpcTest {
    @Autowired
    OrderServiceGrpc.OrderServiceBlockingStub stub;
    ...
}
```

A channel target of `in-process:<name>` uses `InProcessGrpcServerFactory` (and the in-process channel factory). It needs the `io.grpc:grpc-inprocess` dependency, and Spring gRPC auto-configures the in-process factory alongside the regular Netty server factory. Beyond tests, it also works for in-JVM communication between modules.

## 8. Production checklist

- [ ] When deleting a field from a `.proto`, are its number and name in `reserved`? Has any number ever been reused?
- [ ] Do public `.proto` files receive wire-safe changes only? Are compatible changes like `int32` to `int64` rolled out in managed order?
- [ ] Do fields that must distinguish 0 from unset use `optional`? Did you avoid casually renaming fields exposed in JSON?
- [ ] On K8s, is the gRPC `Service` more than a plain L4 ClusterIP? Are you using an L7 proxy or Headless Service with client-side LB?
- [ ] Are connections rotated periodically with the server `keep-alive.max-age` and `max-age-grace`?
- [ ] Does every client RPC have a deadline, propagated so it never exceeds the caller's?
- [ ] Do server handlers check `Context.current().isCancelled()` (or `ctx.Done()`) and stop work on cancellation?
- [ ] Is the client keepalive interval at or above the server `permitTime` (default 5 minutes), or did you lower the server `permitTime` to match?
- [ ] If `keepAliveWithoutCalls` is on, did you also allow it on the server with `permitWithoutCalls`?
- [ ] Does the retry policy list only idempotent-safe status codes? Is `retryThrottling` in place to stop a storm?
- [ ] Are error details kept small, with retry and monitoring decisions based on the standard status code?
- [ ] Did you check the Spring gRPC starter version, and avoid calling `.build()` inside `GrpcChannelBuilderCustomizer`?

## Wrapping up

The opening incident came down to two defaults. **HTTP/2 puts every RPC on one connection, and a Kubernetes L4 Service picks a backend only once per connection.** And the server blocks **PINGs more frequent than every five minutes by closing the connection.** Neither has anything to do with business logic, but not knowing them turns incident response into a second outage.

gRPC in production condenses to this.

1. **The schema is a contract.** Never reuse field numbers; pin deleted ones with `reserved`.
2. **Balance streams, not connections.** An L7 proxy or Headless plus client-side LB, and `MAX_CONNECTION_AGE`.
3. **Deadlines on every client, propagated as remaining time per hop.** Servers only stop when they check for cancellation.
4. **Keepalive is a pair with the server.** `too_many_pings` is the name of a client misconfiguration.
5. **Retries come with a policy, jitter, and throttling.** And in Spring gRPC 1.0, all of this layers through properties and channel customizers.

Further reading: [Timeouts and Connection Pools in Production](/en/posts/timeout-and-connection-pool-design/), [Circuit Breakers and Retries in Production](/en/posts/circuit-breaker-and-retry-design/), [Kubernetes Probes and Resource Limits in Production](/en/posts/k8s-probes-and-resources-design/), [SSE vs WebSocket in Production](/en/posts/sse-vs-websocket-realtime-design/), [Spring Boot Error Handling and RFC 9457 Problem Details](/en/posts/spring-boot-error-handling-problem-details/).
