---
layout: post
title: "Nginx and Envoy Reverse Proxy Design: Keepalive Defaults, 502 Races, HTTP/3 0-RTT, and XFF Trust"
summary: "nginx 1.30.9 and Envoy 1.40.2: the 1.29.7 keepalive default, 502 idle-close races, HTTP/3 0-RTT and 425, XFF trust, and Spring Boot 4.2 forwarded headers."
image: /img/og/nginx-envoy-reverse-proxy-http3-design-en.png
image_alt: "Nginx and Envoy Reverse Proxy Design: Keepalive Defaults, 502 Races, HTTP/3 0-RTT, and XFF Trust"
category: Dev
lang: en
ref: nginx-envoy-reverse-proxy-http3-design
permalink: /en/posts/nginx-envoy-reverse-proxy-http3-design/
---

<dl class="facts">
  <div><dt>nginx stable</dt><dd>1.30.9</dd></div>
  <div><dt>Envoy</dt><dd>1.40.2</dd></div>
  <div><dt>keepalive default</dt><dd class="long">32 local</dd></div>
  <div><dt>ssl_early_data</dt><dd class="long">off by default</dd></div>
</dl>

The reverse proxy is the layer where incidents most often surface. Application code looks fine, yet 502s show up a few times a day, every client IP in the logs is the load balancer, HTTP/3 is enabled but browsers quietly stay on HTTP/2, and X-Forwarded-For (XFF) was trusted as-is so rate limits can be bypassed.

In 2026 the defaults at this layer changed substantially. nginx **1.29.7** (2026-03-24) enabled upstream keepalive by default, raised the `proxy_http_version` default to 1.1, and was followed by 1.29.8 (OpenSSL 4.0 compatibility, `max_headers`) and **1.30.0 stable** (2026-04-14), this year's new baseline. Envoy added `detect_degraded_hosts` and `upstream_rq_active_overflow` and cgroup v2 support in its CPU monitor in 1.38.0 (2026-04-23), and in October shipped distroless patch releases responding to the eMudhra intermediate CA compromise. Pasting the old "how to turn on upstream keepalive" snippet now creates unintended behavior instead (connections shared across locations).

The baseline is **nginx 1.30.9** stable (2026-12-09) / **1.31.11** mainline (2026-12-09), **Envoy 1.40.2** (2026-10-27), and a sample application on **Spring Boot 4.2.1** with Tomcat 11 and Spring Framework 7.1. Chapter 1 covers the 2026 release timeline and security patches, chapter 2 the keepalive default change and the 502 idle-close race, chapter 3 HTTP/3 (QUIC), 0-RTT and 425 Too Early, chapter 4 XFF trust boundaries and Spring Boot 4.2 forwarded headers, chapter 5 nginx versus Envoy operations, and chapter 6 troubleshooting and a 12-item checklist.

Related posts: [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/), [Timeouts and Connection Pools](/en/posts/timeout-and-connection-pool-design/), [Circuit Breakers and Retries](/en/posts/circuit-breaker-and-retry-design/), [Kubernetes Gateway API Design](/en/posts/kubernetes-gateway-api-design/), [SSE vs WebSocket](/en/posts/sse-vs-websocket-realtime-design/), [Web Security Headers (CORS, CSP, CSRF)](/en/posts/web-security-cors-csp-csrf-headers-design/), [TLS, mTLS and cert-manager](/en/posts/tls-mtls-cert-manager-production-design/), [HTTP Caching and CDN Design](/en/posts/http-caching-cdn-design/), and [Load Testing with k6 and Gatling](/en/posts/load-testing-k6-gatling-design/).

## 1. The Reverse Proxy Landscape and 2026 Baseline Versions

### 1.1 Five Places a Proxy Actually Breaks

Most reverse proxy problems reduce to "which hop closed the connection first." A request travels the path below, and each hop has its own default timeouts and header rules.

```mermaid
flowchart TD
  A["Client<br/>browser · mobile app"] --> B["Edge LB<br/>L4 · L7"]
  B --> C["nginx<br/>TLS termination · HTTP/3 · realip<br/>upstream keepalive pool"]
  C --> D["Envoy<br/>retries · circuit breakers<br/>outlier detection"]
  D --> E["Spring Boot<br/>Tomcat · forwarded headers"]
  E --> F["PostgreSQL"]
```

| Hop | Typical symptom | Usual cause |
|---|---|---|
| Client ↔ nginx | 499, intermittent drops | Client or LB timeout shorter than the proxy, `keepalive_timeout` mismatch |
| nginx ↔ upstream | 502, 504 | Idle-close race, wrong pool or timeout settings, TIME_WAIT port exhaustion |
| Envoy ↔ upstream | 503 (overload), sporadic 503 | Circuit breaker threshold exceeded, bad hosts not ejected |
| HTTP/3 hop | Only HTTP/2 ever used | UDP 443 blocked, missing `Alt-Svc`, duplicate `reuseport` |
| IP trust boundary | Logs and rate limits show the proxy IP | realip or forwarded headers unset, or trusting every range |

### 1.2 nginx 1.29.6 to 1.31.11 Releases and Security Patches

nginx went from mainline 1.29.x to stable 1.30.x and back to mainline 1.31.x through 2026. Default-changing features and security fixes arrived every month or two, so the timeline is worth reading first.

| Version | Date | Key changes |
|---|---|---|
| 1.29.4 | 2025-12-09 | HTTP/2 to upstreams (`proxy_http_version 2`), ECH (`ssl_ech_file`) |
| 1.29.6 | 2026-03-10 | Session affinity `sticky` directive, `route` and `drain` server parameters |
| 1.29.7 | 2026-03-24 | **Keepalive on by default (`keepalive 32 local`)**, `proxy_http_version` default **1.1**, `Connection` proxy header no longer sent. Added `local` parameter and `multipath` |
| 1.29.8 | 2026-04-07 | `max_headers` directive, OpenSSL 4.0 compatibility, 103 Early Hints fix |
| 1.30.0 | 2026-04-14 | 1.30.x stable begins (1.29.x features rolled up) |
| 1.30.6 | 2026-10-14 | Security fixes for `alias`, string expressions, HTTP/3, TLS session tickets |
| 1.30.7 | 2026-11-18 | Many fixes: `try_files`+`alias` (CVE-2026-125283), HTTP/2 and HTTP/3 (worker_connections), resolver, stream SNI |
| 1.30.8 | 2026-11-23 | Fix for `ssl_early_data` excessive CPU usage (CVE-2026-132779) |
| 1.30.9 | 2026-12-09 | **Current stable.** Six fixes below |
| 1.31.11 | 2026-12-09 | **Current mainline.** Same six fixes as 1.30.9 |

The six issues closed in 1.30.9 and 1.31.11 (2026-12-09) touch HTTP/3 and TLS 1.3 keepalive directly.

| CVE | Issue | Feature |
|---|---|---|
| CVE-2026-137663 | Use-after-free if a subrequest is created while discarding the request body | `subrequest` |
| CVE-2026-141128 | Segmentation fault when a TLS 1.3 connection switches to keepalive with a pending write | TLS 1.3 keepalive |
| CVE-2026-141132 | Buffer overflow when using `underscores_in_headers` while proxying to FastCGI, SCGI, or uwsgi | `underscores_in_headers` |
| CVE-2026-141133 | Worker memory disclosed via `$document_root` when variable-based `root`/`alias` contains null characters | `root` · `alias` |
| CVE-2026-141135 | Use-after-free with HTTP/3 and OCSP stapling or `ssl_ocsp` | HTTP/3 |
| CVE-2026-141138 | Buffer overflow in `ngx_http_mp4_module` | mp4 |

Add **CVE-2026-132779** fixed in 1.30.8 (2026-11-23), where a client could cause excessive CPU usage with `ssl_early_data`, and any service running 0-RTT or HTTP/3 effectively must be on 1.30.9 or later.

### 1.3 Envoy 1.37 to 1.40.2 Releases

Envoy ships a minor roughly once a month and patches the previous three minors together. The changes that mattered to reverse proxy operators in 2026 are:

| Version | Date | Key changes |
|---|---|---|
| 1.38.0 | 2026-04-23 | **`detect_degraded_hosts`** (passive degraded detection via `x-envoy-degraded`), **`upstream_rq_active_overflow`** counter split out, **cgroup v2** support with auto-detection in the CPU monitor, coalesced load balancer rebuilds on EDS batch updates |
| 1.40.2 | 2026-10-27 | Patched `ca-certificates` (`20250419+deb13u1`) in the `distroless` image so it no longer trusts the compromised eMudhra intermediate CAs |
| 1.39.6 / 1.38.9 / 1.37.11 | 2026-10-26 to 10-27 | The same eMudhra fix backported to each minor (1.39.6 on Debian 13 `20250419+deb13u1`, 1.38.9 on Debian 12 `20250419~deb12u2`) |

1.40.1, 1.39.5, 1.38.8, and 1.37.10 fixed the CA bundle only in the Ubuntu-based images; the distroless images still carried the old bundle. Issue #48723 reported it, and within a day 1.40.2, 1.39.6, 1.38.9, and 1.37.11 shipped. If you run `distroless` and point `trusted_ca` at the image bundle (`/etc/ssl/certs/ca-certificates.crt`) — remote JWKS, OIDC, `BackendTLSPolicy` and similar — you must be on one of these versions or later.

## 2. Upstream Keepalive Defaults and the 502 Idle-Close Race

### 2.1 Three Defaults Changed in 1.29.7

Before 1.29.7, nginx spoke HTTP/1.0 to upstreams and keepalive needed three hand-written lines. Since 1.29.7 those lines are the default.

| Item | 1.29.6 and earlier | 1.29.7 and later |
|---|---|---|
| `upstream` keepalive | Off (no cache without the directive) | **`keepalive 32 local`** by default |
| `proxy_http_version` | `1.0` | **`1.1`** |
| `Connection` proxy header | Sent `close` | **Not sent** |
| Sharing across locations | Shared when `keepalive N` was set | Separate per location when the directive is absent (`local`); shared when `keepalive N` is written |

```nginx
# The snippet people used on 1.29.6 and earlier (first two lines are redundant on 1.30.x)
upstream app {
    server 10.0.2.11:8080;
    keepalive 32;
}

server {
    location / {
        proxy_pass http://app;
        proxy_http_version 1.1;          # default since 1.29.7
        proxy_set_header Connection "";  # default behavior since 1.29.7
    }
}
```

Writing `keepalive` yourself replaces the whole default (`32 local`). If you want to keep connections from being shared across locations, include `local` explicitly.

| `upstream` setting | Idle connections per worker | Shared across locations |
|---|---|---|
| No directive (default) | 32 | No (`local`) |
| `keepalive 64;` | 64 | **Yes** |
| `keepalive 64 local;` | 64 | No |
| `keepalive 0;` | None | — |

One more thing: N in `keepalive N` is the **idle connection cap per worker process**, not a concurrency limit. With 8 workers, up to 256 idle connections can be kept. Decide it together with the upstream app's connection limits (Tomcat `maxConnections` defaults to 8192, PostgreSQL `max_connections`, and so on).

### 2.2 The Moment a 502 Happens: the Idle-Close Race

The most common 502 cause is a race between the side closing an idle connection and the side reusing it. When nginx's upstream pool idle timeout (`keepalive_timeout` inside `upstream`, default **60s**) equals or exceeds the application server's idle keep-alive timeout, nginx picks up a connection the app just sent FIN on and writes a new request onto it.

```mermaid
sequenceDiagram
  participant C as Client
  participant N as nginx
  participant A as Tomcat
  C->>N: GET /orders
  N->>A: forward request
  A-->>N: 200 OK response
  N-->>C: 200 OK response
  Note over N,A: Both timeouts can expire at the same moment
  A->>N: FIN
  N->>A: write new request on same connection
  A-->>N: RST or no response headers
  N-->>C: 502 Bad Gateway
```

The error line nginx writes looks like this.

```text
upstream prematurely closed connection while reading response header from upstream
```

There is one core rule: **let the proxy close first.** Closing an idle connection when nothing is in flight causes no error; closing it with a request on it causes a 502.

| Location | Directive or attribute | Default | Note |
|---|---|---|---|
| nginx upstream pool | `keepalive_timeout` (inside `upstream`) | **60s** | When idle pooled connections are closed |
| nginx upstream pool | `keepalive_requests` | 1000 | Max requests per connection (1000 since 1.19.10) |
| nginx upstream pool | `keepalive_time` | 1h | Max lifetime of a connection |
| nginx client side | `keepalive_timeout` (`http` · `server`) | 75s | Same name, different layer |
| Tomcat connector | `keepAliveTimeout` | Falls back to `connectionTimeout` | Spring Boot `server.tomcat.connection-timeout` defaults to 60s |
| Tomcat connector | `connectionTimeout` | Spring Boot 60s (server.xml default 20s) | Time to establish the connection and read the request line, not response wait |

With Spring Boot defaults (60s) and nginx defaults (60s), the two match exactly and the race window is widest. Raise the app's idle timeout to 65 to 75 seconds (`server.tomcat.keep-alive-timeout: 70s`) or lower the nginx `upstream` `keepalive_timeout` to 30s to create a gap. Leave at least 5 to 10 seconds of margin.

Also, creating short-lived connections quickly makes Linux hold closed sockets in **TIME_WAIT for 60 seconds** (`TCP_TIMEWAIT_LEN`). Keepalive reduces the connection count and eases this too, but if traffic spikes or the pool is small you hit ephemeral port exhaustion (`Cannot assign requested address`). Check the count with `ss -tan state time-wait '( dport = :8080 )' | wc -l`, and reserve upstream ports with `net.ipv4.ip_local_port_range` (default 32768 to 60999) and `ip_local_reserved_ports`.

### 2.3 nginx Retries: proxy_next_upstream

When a race remains, retries are the safety net that keeps callers from seeing 502s. By default nginx tries the next server on `error timeout`. `error` includes losing the connection while reading response headers, so the idle-close race is already retried by default.

| Directive | Default | Behavior |
|---|---|---|
| `proxy_next_upstream` | `error timeout` | Next server on connect, send, or response header read failure, or timeout. `invalid_header` and `denied` count as failures even if not listed |
| `non_idempotent` | None (1.9.13+) | POST, LOCK, and PATCH are not retried once they have been sent |
| `proxy_next_upstream_tries` | 0 (unlimited) | Cap on attempts, including the first |
| `proxy_next_upstream_timeout` | 0 (unlimited) | Total time allowed for retries |

Leaving `tries` and `timeout` unlimited lets a slow event multiply: with every server timing out at `proxy_read_timeout`, a client waits that long once per server. Set both in production.

```nginx
upstream app {
    server 10.0.2.11:8080;
    server 10.0.2.12:8080;

    keepalive 64 local;
    keepalive_timeout 30s;    # shorter than the app idle timeout (70s)
}

location /api/ {
    proxy_pass http://app;

    proxy_connect_timeout 2s;
    proxy_send_timeout    10s;
    proxy_read_timeout    30s;

    proxy_next_upstream error timeout http_502 http_503;
    proxy_next_upstream_tries 2;
    proxy_next_upstream_timeout 10s;
}
```

Leave `non_idempotent` off by default, and turn it on only when the server has idempotency keys or duplicate suppression. Processing a sent POST twice on another server leaves a worse result than a 502. This is the same retry rule as in [Circuit Breakers and Retries](/en/posts/circuit-breaker-and-retry-design/).

### 2.4 Envoy's Answer: Retries, Circuit Breakers, Degraded Hosts

Envoy separates retries into route policy and overload protection into cluster settings. Passive outlier ejection, nginx's `max_fails` counterpart, is active **only when `outlier_detection` is present**. An empty block (`outlier_detection: {}`) is enough to run with defaults.

| Feature | Field | Default | Note |
|---|---|---|---|
| Circuit breaker | `circuit_breakers.thresholds` | 1024 connections · 1024 pending · 1024 requests · 3 retries | On overflow, immediate 503 with `x-envoy-overloaded: true` |
| Outlier detection | `outlier_detection` | Off without the block | `consecutive_5xx` 5, `interval` 10s, `base_ejection_time` 30s, `max_ejection_percent` 10%, `max_ejection_time` 300s |
| Degraded hosts | `detect_degraded_hosts` (1.38) | `false` | When upstream responds with `x-envoy-degraded`, deprioritize in load balancing instead of ejecting |
| Overload counter | `upstream_rq_active_overflow` (1.38) | — | Requests rejected for exceeding `max_requests`; previously lumped into `upstream_rq_pending_overflow` |

On HTTP/2 upstreams many streams share one connection, so `max_connections` (1024) barely bounds concurrency. To cap concurrent requests, lower `max_requests` to the target concurrency; since 1.38 those rejections are counted separately as `upstream_rq_active_overflow`. Setting `envoy.reloadable_features.skip_pending_overflow_count_on_active_rq` to `false` also increments `upstream_rq_pending_overflow` for dashboard compatibility.

```yaml
clusters:
  - name: app
    type: STRICT_DNS
    connect_timeout: 1s
    circuit_breakers:
      thresholds:
        - priority: DEFAULT
          max_connections: 512
          max_pending_requests: 512
          max_requests: 2048     # with HTTP/2 multiplexing this is the concurrency cap
          max_retries: 8
    outlier_detection:
      consecutive_5xx: 5
      interval: 10s
      base_ejection_time: 30s
      max_ejection_percent: 30
      detect_degraded_hosts: true
    typed_extension_protocol_options:
      envoy.extensions.upstreams.http.v3.HttpProtocolOptions:
        "@type": type.googleapis.com/envoy.extensions.upstreams.http.v3.HttpProtocolOptions
        explicit_http_config:
          http_protocol_options: {}
    # Retry policy on the route side
    # retry_policy:
    #   retry_on: reset
    #   num_retries: 1
    #   per_try_timeout: 10s
```

The route `retry_policy` defaults to `5xx`; to include dropped connections (`reset`), write `retry_on: reset`. `retry_on` takes one option, so to cover several use a comma list such as `5xx,reset,connect-failure`. `per_try_timeout` bounds a single attempt, not the whole call, so design it together with the route `timeout`. Envoy retries and circuit breaker values must fit inside the timeout budget, the same principle as in [Timeouts and Connection Pools](/en/posts/timeout-and-connection-pool-design/).

### 2.5 Checks on the Upstream App Side

Changed proxy defaults do not remove the app's responsibilities. Tomcat has its own `keepAliveTimeout` and falls back to `connectionTimeout` when unset. Spring Boot `server.tomcat.connection-timeout` defaults to 60s, so setting `server.tomcat.keep-alive-timeout` to 70s removes the inversion against nginx (30s).

```yaml
server:
  tomcat:
    keep-alive-timeout: 70s
    max-connections: 8192
    threads:
      max: 200
```

Tomcat's `maxKeepAliveRequests` (default 100) caps requests per connection. If it is lower than nginx's `keepalive_requests` (default 1000), Tomcat closes first and the race returns, so align them or raise Tomcat. At graceful shutdown, also check how these idle connections drain inside the budget discussed in [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/).

## 3. HTTP/3 (QUIC) and 0-RTT Design

### 3.1 Minimal Setup and the reuseport Rule

HTTP/3 runs over QUIC on UDP 443. In nginx, the TCP listener (`ssl`) and the UDP listener (`quic`) sit side by side in the same `server` block.

```nginx
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    listen 443 quic reuseport;      # exactly once per addr:port
    listen [::]:443 quic reuseport;
    http2 on;

    server_name api.example.com;

    ssl_certificate     /etc/nginx/tls/fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/privkey.pem;
    ssl_protocols       TLSv1.2 TLSv1.3;   # H3 runs over TLS 1.3

    add_header Alt-Svc 'h3=":443"; ma=86400' always;

    location / {
        proxy_pass http://app;
    }
}
```

The usual trap is `reuseport`. `listen ... reuseport` is allowed **exactly once across the whole nginx configuration per addr:port pair**. With multiple virtual hosts, put `reuseport` on one block and use `listen 443 quic;` on the rest. Putting it everywhere fails the config test with `duplicate listen options for 0.0.0.0:443`.

Always add `always` to `Alt-Svc`. Without it, error responses such as 404 or 502 omit the header and browsers may stop trying HTTP/3 after seeing them. `ma=86400` advertises for a day; to roll back, drop it to `ma=0`.

For 0-RTT (TLS 1.3 early data) you need a build with OpenSSL 3.5.1 or later. QUIC 0-RTT is supported on OpenSSL 3.5; older OpenSSL or LibreSSL builds will not do early data. Check first with `nginx -V` which SSL library the binary was built against.

### 3.2 quic_retry, quic_gso, and the Firewall

QUIC offers several tools to validate the source address before the handshake completes.

| Directive | Default | Why use it | Caveat |
|---|---|---|---|
| `quic_retry` | off | Validates the client address with a Retry packet on new connections, mitigating spoofed amplification | Adds one handshake round trip |
| `quic_gso` | off | Uses UDP segmentation offload on Linux 4.18+ to cut CPU | Verify kernel and NIC support |
| `quic_host_key` | Random per restart or reload | Keeps Retry tokens and stateless reset keys stable across reloads | File permissions |
| `ssl_early_data` | off | Enables 0-RTT | Replay risk, see 3.3 |

Opening the server port alone does not make HTTP/3 work. **You must open UDP 443 in firewalls and security groups**, and a public UDP port is easy to abuse for scanning and amplification, so apply at least a basic rate limit.

```nft
table inet edge {
  set quic_src {
    type ipv4_addr
    flags dynamic, timeout
    timeout 10m
  }

  chain input {
    type filter hook input priority filter; policy accept;

    ct state established,related accept

    # QUIC forbids IP fragmentation (RFC 9000 section 14). Drop fragments.
    udp dport 443 ip frag-off & 0x3fff != 0 drop

    # Remember each source up to 20 packets/s, drop above the global limit.
    udp dport 443 limit rate over 400/second burst 800 packets drop
    udp dport 443 add @quic_src { ip saddr limit rate 20/second burst 40 packets } accept

    udp dport 443 drop
  }
}
```

Also check that any L4 load balancer in front of the TLS terminator supports UDP. Many L4 devices accept only TCP 443 and handle UDP with a separate listener and health check.

### 3.3 0-RTT Replay Risk and 425 Too Early

0-RTT early data reduces latency by sending the request before the handshake finishes, but an attacker can copy that data and replay it. RFC 8470 defines how HTTP handles the risk. The proxy attaches `Early-Data: 1` to requests arriving in early data; a server that cannot process them safely answers **425 Too Early**. A browser that receives 425 retries automatically on a new connection without 0-RTT.

In nginx, 0-RTT defaults to `ssl_early_data off`. When enabling it, **let only idempotent methods through** and pass the early-data flag to the app as the `Early-Data` header.

```nginx
map $request_method $early_unsafe {
    default 1;
    GET     0;
    HEAD    0;
    OPTIONS 0;
}

map "$ssl_early_data:$early_unsafe" $reject_early {
    "1:1"   1;
    default 0;
}

server {
    listen 443 ssl;
    listen 443 quic reuseport;
    http2 on;
    ssl_early_data on;

    location / {
        if ($reject_early) {
            return 425;
        }
        # For non-early requests $ssl_early_data is empty, so the header is omitted
        proxy_set_header Early-Data $ssl_early_data;
        proxy_pass http://app;
    }
}
```

```java
@Component
class EarlyDataGuard extends OncePerRequestFilter {
    private static final Set<String> SAFE = Set.of("GET", "HEAD", "OPTIONS");

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        if ("1".equals(req.getHeader("Early-Data")) && !SAFE.contains(req.getMethod())) {
            res.setStatus(HttpStatus.TOO_EARLY.value()); // 425
            return;
        }
        chain.doFilter(req, res);
    }
}
```

OpenSSL's built-in anti-replay conflicts with session resumption, so nginx disables it. You can force it on with `ssl_conf_command Options AntiReplay;`, but filtering at the application layer as above is usually more predictable. For payment or ordering paths that must never be replayed, it is safer to set `ssl_early_data off;` in that `location` or return 425. Auth, CSRF, and idempotency basics continue in [Web Security Headers (CORS, CSP, CSRF)](/en/posts/web-security-cors-csp-csrf-headers-design/) and [Webhook Design](/en/posts/webhook-design/).

### 3.4 Alt-Svc Rollout Order

HTTP/3 is not a "turn it on and it is used" protocol: the browser sends the first request over TCP, reads `Alt-Svc`, and moves to QUIC from later requests. Order of rollout therefore matters.

```mermaid
flowchart TD
  S["In production<br/>HTTP/1.1 · HTTP/2"] --> T["Settle TCP listener<br/>listen 443 ssl · http2 on"]
  T --> U["Open UDP 443<br/>firewall · security group"]
  U --> Q["Add QUIC listener<br/>listen 443 quic reuseport<br/>quic_retry on"]
  Q --> H["Serve Alt-Svc<br/>ma=86400"]
  H --> M{"Does the client<br/>use HTTP/3?"}
  M -->|"Yes"| OK["Confirm h3 in $http3"]
  M -->|"No"| F["Check UDP blocking · TLS middleboxes"]
  OK --> R["0-RTT as a separate step<br/>ssl_early_data on"]
```

Confirm through logs. Add `$http3` (`h3` for HTTP/3, empty otherwise) to `log_format`, and check `alt-svc` and `HTTP/3 200` in `curl --http3 -sI https://api.example.com/`. Also verify with `ss -ulnp 'sport = :443'` that UDP listeners are up per worker. After adding `reuseport`, a restart rather than a reload is the reliable way to make sure no old UDP socket remains.

### 3.5 HTTP/3-Related Security Patches

The HTTP/3 attack surface is still being actively cleaned up. In 2026 alone there were the OpenSSL 3.5.0-and-earlier HTTP/3 heap overflow in 1.31.6 (CVE-2026-90439), unknown frame data treated as request body in 1.31.7 that could bypass `client_max_body_size` or inject data into proxied requests (CVE-2026-95101), a crafted QUIC session use-after-free in 1.31.2 (CVE-2026-42530), connection migration address spoofing in 1.31.0 (CVE-2026-40460), and the OCSP stapling use-after-free in 1.30.9 (CVE-2026-141135). If HTTP/3 is on, stay on 1.30.9 or 1.31.11 and check the nginx changelog every release.

## 4. X-Forwarded-For and the Client IP Trust Boundary

### 4.1 Header Chains and Spoofing

With multiple proxies, XFF carries a comma-separated chain: the left is "the client that spoke first" and the right is "the closest proxy." The catch is that clients can forge the header themselves. Left-hand values may be unverified, so walk **from right to left, skip proxies you trust, and take the first untrusted address** as the client.

```mermaid
flowchart TD
  C["Client<br/>can forge XFF"] --> E["Edge LB<br/>strip client XFF<br/>record only observed value"]
  E --> N["nginx<br/>set_real_ip_from edge CIDR<br/>real_ip_recursive on"]
  N --> V["Envoy<br/>xff_trusted_cidrs or<br/>xff_num_trusted_hops"]
  V --> A["Spring Boot 4.2<br/>forwarded.strategy=web-server<br/>narrow internal-proxies"]
  A --> L["Audit log · rate limit<br/>based on $remote_addr"]
```

### 4.2 The nginx realip Module

`ngx_http_realip_module` is what changes `$remote_addr` in nginx. It is not in the default build, so check whether `nginx -V` configure arguments include `--with-http_realip_module` (most distribution packages do).

| Directive | Default | Meaning |
|---|---|---|
| `set_real_ip_from` | none | Only requests from this address or CIDR may set the client IP. Hostname (1.13.1) and `unix:` allowed |
| `real_ip_header` | `X-Real-IP` | Header to read the client address from: `X-Forwarded-For`, `proxy_protocol`, or any header name |
| `real_ip_recursive` | `off` | `on` walks back skipping trusted entries to the last untrusted address; `off` takes the last address in the header |

```nginx
# List only trusted front proxies. Never use 0.0.0.0/0.
set_real_ip_from 10.0.0.0/8;
set_real_ip_from 172.16.0.0/12;
real_ip_header X-Forwarded-For;
real_ip_recursive on;

log_format edge '$realip_remote_addr > $remote_addr "$request" $status';
access_log /var/log/nginx/edge.log edge;
```

`$realip_remote_addr` is the actual TCP peer before realip rewrites it. Logging both side by side separates "who sent the header" from "which client we trusted." When an L4 load balancer passes the address with PROXY protocol v2, use `listen 443 ssl proxy_protocol;` and `real_ip_header proxy_protocol;`, with the LB address in `set_real_ip_from`.

The most dangerous combination is `set_real_ip_from 0.0.0.0/0` plus `real_ip_recursive on`. When every address is trusted, nginx walks all the way to the leftmost value the client wrote and accepts it as the client. `allow`/`deny`, rate limits, and audit logs then all operate on an attacker-chosen IP.

### 4.3 Envoy's Original IP Detection

Envoy decides the client address through HTTP Connection Manager (HCM) options, and its defaults are conservative: `use_remote_address` is `false` by default (assuming the downstream is a proxy), and `xff_num_trusted_hops` defaults to `0`.

| Option | Default | Use | Caveat |
|---|---|---|---|
| `use_remote_address` | `false` | `true` at the edge proxy: the downstream TCP address is the client | `false` on internal proxies |
| `xff_num_trusted_hops` | `0` | Trust that many rightmost XFF entries | Not enough for CDNs with moving addresses |
| `xff_trusted_cidrs` in `original_ip_detection_extensions` | — | Decide trusted proxies by CIDR: if the downstream is in a trusted CIDR, take the first untrusted address from the right | **Cannot be combined** with `use_remote_address` or `xff_num_trusted_hops` |

```yaml
http_connection_manager:
  stat_prefix: edge
  # Option A: trust the downstream address, trust one front LB hop
  use_remote_address: true
  xff_num_trusted_hops: 1

  # Option B: trust CDNs and LBs by CIDR (exclusive with the two fields above)
  # original_ip_detection_extensions:
  #   - name: envoy.http.original_ip_detection.xff
  #     typed_config:
  #       "@type": type.googleapis.com/envoy.extensions.http.original_ip_detection.xff.v3.XffConfig
  #       xff_trusted_cidrs:
  #         cidrs:
  #           - address_prefix: 10.0.0.0
  #             prefix_len: 8
```

Since 1.33.0 Envoy no longer skips private ranges automatically when finding the original IP. An untrusted private IP is returned as the client, so add private ranges to `xff_trusted_cidrs` if you want them skipped. Starting in the same version, no address is internal unless `internal_address_config` is set. Policies that rely on internal/external classification (`x-envoy-internal`, header sanitization for external requests) should be reviewed with this change.

### 4.4 Spring Boot 4.2 and Tomcat RemoteIpValve

The application side also renamed its settings in 2026. Spring Boot 4.2.0 (2026-11-20) grouped forwarded header properties under `server.request.header.forwarded`.

| Property | Values | Meaning |
|---|---|---|
| `server.request.header.forwarded.strategy` | `web-server` (formerly `native`), `framework`, `none` | Who handles the headers. `server.forward-headers-strategy` is deprecated in 4.2 (removal in 4.4), and **setting both fails startup** |
| `server.request.header.forwarded.naming` | default `X-Forwarded-*`, `rfc-7239` for `Forwarded` | Since Framework 7.1, MVC and WebFlux filters must also pick one |
| `server.request.header.forwarded.use-prefix` | default `false` | Ignores `X-Forwarded-Prefix`; set `true` to use it |
| `server.tomcat.remoteip.internal-proxies` | Tomcat default covers private, loopback, link-local, CGNAT, ULA | Addresses whose headers are trusted. Narrow to the real proxy CIDRs |

```yaml
server:
  request:
    header:
      forwarded:
        strategy: web-server
        naming: x-forwarded      # default. Tomcat does not support rfc-7239
        use-prefix: false
  tomcat:
    remoteip:
      internal-proxies: "10.0.2.0/24,10.0.3.0/24"
```

`web-server` turns on Tomcat's `RemoteIpValve`. The valve reads XFF only when `request.getRemoteAddr()` matches `internal-proxies`. The Tomcat 11 default is `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `127.0.0.0/8`, `::1/128`, `fe80::/10`, `fc00::/7`, trusting the whole private space. Another service in the same VPC or a node IP hitting the app directly would also pass the valve, so narrow the list to the proxy ranges.

Tomcat supports neither `rfc-7239` nor `use-prefix`. Combining `strategy: web-server` with `naming: rfc-7239` (or `use-prefix: true`) makes Spring Boot fail at startup. If you need that combination, fall back to the `framework` strategy (`ForwardedHeaderFilter`). But `framework` has no trusted proxy list and **trusts headers unconditionally**. That requires blocking direct access to the application port from anywhere but the proxy, and having the edge strip client-supplied `Forwarded` and `X-Forwarded-*` before writing its own.

In short, the trust boundary is not one place but three (edge LB, nginx or Envoy, and the app). The default pattern is: strip headers at the entry, trust only the immediately preceding hop at each layer, and leave only proxy CIDRs in the app.

## 5. Nginx vs Envoy: Choosing and Operating

### 5.1 Architectural Differences

nginx has a master process managing workers, each with an event loop taking connections. A single configuration file is the source of truth, applied with `nginx -s reload` spawning new workers. Envoy is designed as a data plane fed by xDS APIs, accepting both static YAML and xDS (EDS, CDS, RDS). Filters are assembled into L4 and L7 pipelines, with observability (stats, distributed tracing), overload management, and outlier detection in the core.

| Aspect | nginx 1.30 | Envoy 1.40 |
|---|---|---|
| Configuration model | Files plus `reload` | Files or xDS, dynamic updates |
| Health checks | Commercial `health_check` (not in OSS); free tier uses passive `max_fails` | Active health checks plus passive `outlier_detection` |
| Retries | `proxy_next_upstream` (per server) | Route `retry_policy` (conditions, counts, per-try timeout, budget) |
| Circuit breaker | Not built in. Limits via `limit_conn` and `limit_req` | Cluster-level `circuit_breakers.thresholds` built in |
| Overload | `limit_req`, `limit_conn` | Overload manager (CPU and memory monitors to 503 or degrade) |
| Observability | Access log, `stub_status`, Prometheus exporter | Built-in stats, distributed tracing, metrics filters |
| Protocols | HTTP/1.1, 2, 3 (QUIC), gRPC, HTTP/2 upstream | HTTP/1.1, 2, 3, gRPC, H2 and H3 upstream |
| Config validation | `nginx -t` | xDS validation plus `--mode validate` |
| Kubernetes integration | Ingress NGINX, NGINX Gateway Fabric | Envoy Gateway, Istio, control plane ecosystem |

### 5.2 Which One to Pick

For "one static proxy doing TLS termination, static files, and simple routing," nginx carries less configuration overhead. For "multi-tenant routing, frequently changing endpoints (EDS), standardizing circuit breakers, outlier detection, and tracing at the proxy," Envoy and the xDS family fit better. Using both (edge nginx plus internal Envoy, or choosing an implementation through Gateway API) is also common.

```mermaid
flowchart TD
  A["Proxy requirements"] --> B{"Do endpoints<br/>change often?"}
  B -->|"Yes · need xDS"| E["Envoy family<br/>Envoy Gateway · Istio"]
  B -->|"No"| C{"Need circuit breakers<br/>or outlier detection<br/>inside the proxy?"}
  C -->|"Yes"| E
  C -->|"No"| D{"TLS termination · static files<br/>simple config first?"}
  D -->|"Yes"| N["nginx 1.30<br/>Ingress NGINX · NGF"]
  D -->|"No"| E
```

### 5.3 Applying Changes: reload vs xDS

An nginx reload starts new workers with the new configuration and retires old workers once their connections end. If the configuration is bad, old workers keep serving, but without `worker_shutdown_timeout` long-lived connections (SSE, WebSocket, large uploads) hold old workers and memory. Stream paths covered in [SSE vs WebSocket](/en/posts/sse-vs-websocket-realtime-design/) are especially long-lived.

Envoy hot-updates endpoints and clusters through xDS. The cost of rebuilding load balancers during EDS batch updates was reduced by coalesced rebuilds in 1.38.0. Putting `cpu_utilization` (CONTAINER mode) or `cgroup_memory` monitors in Envoy's `overload_manager` with `stop_accepting_requests` applies fast back pressure with 503 when CPU saturates. The cgroup v2 support in 1.38.0 auto-detects v1 versus v2 hosts, which mattered when running both.

### 5.4 Connecting to Kubernetes Gateway API

On Kubernetes, moving from Ingress to Gateway API has become the standard direction. HTTPRoute policies such as `timeouts`, `retry`, and `backendRefs` are interpreted separately by the nginx implementation (NGINX Gateway Fabric) and Envoy-based implementations (Envoy Gateway), so the same YAML does not behave identically. Resource relationships and choosing an implementation are covered in [Kubernetes Gateway API Design](/en/posts/kubernetes-gateway-api-design/); here, check only the proxy side: whether the implementation's retry default includes `reset`, whether outlier detection is off by default, and whether HTTP/3 is enabled through the Gateway listener `protocol`.

## 6. Operations Checklist and Troubleshooting

### 6.1 Symptom to Action

| Symptom | Cause | Action |
|---|---|---|
| 502 with `upstream prematurely closed connection ...` | Idle-close race | Lower nginx `upstream` `keepalive_timeout` (e.g. 30s) and raise the app idle timeout to 65 to 75s. Keep `error timeout` retries |
| 504 with `upstream timed out ... while reading response header` | `proxy_read_timeout` (60s) exceeded | Raise only for that location, staying under app and client timeouts |
| 502 with `no live upstreams` | All servers hit `max_fails` | Tune `fail_timeout`, add health checks, limit retry counts |
| 499 | Client closed first | Align client and LB timeouts with proxy timeouts |
| `worker_connections are not enough` | File descriptor shortage | Raise `worker_rlimit_nofile` and `worker_connections` |
| HTTP/3 never used | UDP 443 blocked, missing `Alt-Svc`, duplicate `reuseport` | `ss -ulnp`, `curl --http3 -sI`, `nginx -t` |
| `duplicate listen options for 0.0.0.0:443` | `reuseport` in multiple blocks | Keep it in one block, use `listen 443 quic;` elsewhere |
| Repeated 425 | Non-idempotent request rejected in 0-RTT | Working as intended. The retry goes out without 0-RTT |
| Logs and rate limits show the proxy IP | realip or forwarded unset, `set_real_ip_from` mismatch | Compare `$realip_remote_addr` and `$remote_addr`, check `internal-proxies` |
| CPU spike with `ssl_early_data` | CVE-2026-132779 | Move to 1.30.8 or 1.31.10 or later |
| Envoy 503 with `x-envoy-overloaded: true` | Circuit breaker exceeded | Check `max_requests` (H2) and `max_connections`, watch `upstream_rq_active_overflow` |
| Envoy 503 (UF/UH) | Upstream connection or health check failure | Configure outlier detection and `detect_degraded_hosts`, inspect upstream |

### 6.2 Diagnostic Commands

| Purpose | Command |
|---|---|
| TIME_WAIT count | `ss -tan state time-wait \| wc -l` |
| TIME_WAIT per upstream | `ss -tan state time-wait '( dport = :8080 )' \| wc -l` |
| UDP listeners | `ss -ulnp 'sport = :443'` |
| nginx build options | `nginx -V` (`--with-http_realip_module`, `--with-http_v3_module`, OpenSSL version) |
| Dump and validate config | `nginx -T` / `nginx -t` |
| Alt-Svc response | `curl -sI https://api.example.com/ \| grep -i alt-svc` |
| HTTP/3 negotiation | `curl --http3 -sI https://api.example.com/` |
| Envoy cluster stats | `curl -s localhost:9901/stats \| grep 'cluster.app.'` |
| Envoy overflow | `counters` for `upstream_rq_active_overflow` and `upstream_rq_pending_overflow` |

### 6.3 A 12-Item Production Checklist

1. Move nginx to **1.30.9** (stable) or later. 1.31.11 is also fine if you already use HTTP/3 and 0-RTT.
2. Move Envoy to **1.40.2** or later; on distroless, pick 1.40.2, 1.39.6, 1.38.9, or 1.37.11 for your release line.
3. Understand the `upstream` `keepalive` default (32 local); when setting it yourself, write `local` and the count together.
4. Make the proxy upstream `keepalive_timeout` (30s) shorter than the app idle keep-alive (65 to 75s).
5. Set `proxy_next_upstream_tries` and `proxy_next_upstream_timeout`; enable `non_idempotent` only with idempotency on the server.
6. Enable Envoy `outlier_detection` explicitly; on HTTP/2 upstreams bound concurrency with `max_requests`.
7. Ship HTTP/3 as one bundle: UDP 443 open, firewall rate limit, a single `reuseport`, and `Alt-Svc ... always`.
8. Leave `ssl_early_data` off by default; when enabling, design the `Early-Data` header and 425 response with the app.
9. List only real front proxy CIDRs in `set_real_ip_from`. Never `0.0.0.0/0`.
10. On Spring Boot 4.2, set `server.request.header.forwarded.strategy: web-server` and narrow `server.tomcat.remoteip.internal-proxies`.
11. Remember the `framework` strategy trusts unconditionally; strip and rewrite `Forwarded` and `X-Forwarded-*` at the edge.
12. Log `$realip_remote_addr` and `$remote_addr` together, and put 502, 425, and overflow metrics on a dashboard.

## Summary

Operating a reverse proxy in 2026 comes down to following the changed defaults and designing the order in which connections close. Since nginx 1.29.7, upstream keepalive is the default and `proxy_http_version` is 1.1. In production, build on those defaults so the **proxy closes first** (keepalive_timeout 30s, below the app's 65 to 75s), bound retries with `tries` and `timeout`, and on Envoy set `outlier_detection` and `circuit_breakers` explicitly. Roll out HTTP/3 in order: UDP 443, a single `reuseport`, `Alt-Svc always`; keep 0-RTT to idempotent requests and reject the rest with 425. Finally, tighten the XFF trust boundary at all three layers — edge, proxy, app — so logs and rate limits see the real client. With **nginx 1.30.9**, **Envoy 1.40.2**, and **Spring Boot 4.2.1** as the baseline, the defaults across all six chapters line up.
