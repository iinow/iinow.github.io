---
layout: post
title: "HTTP Caching and CDN Design: Cache-Control, ETag, Vary, Nginx, CloudFront, and Spring"
summary: "no-cache vs no-store, ETag and Vary cache keys, Nginx's four-directive stampede combo, CloudFront traps, and Spring's CacheControl and ShallowEtag."
image: /img/og/http-caching-cdn-design-en.png
image_alt: "HTTP Caching and CDN Design: Cache-Control, ETag, Vary, Nginx, CloudFront, and Spring"
category: Dev
lang: en
ref: http-caching-cdn-design
permalink: /en/posts/http-caching-cdn-design/
---

<dl class="facts">
  <div><dt>Conditional hit</dt><dd>304</dd></div>
  <div><dt>SWR example</dt><dd>600s</dd></div>
  <div><dt>gzip ETag</dt><dd>Weak</dd></div>
  <div><dt>Nginx stale</dt><dd>updating</dd></div>
</dl>

## "We put a CDN in front and now users see someone else's cart"

It is a scene most teams meet once. To speed up responses you put a CDN in front and add `Cache-Control: public, max-age=60` to an API response. Each signed-in user gets a different response, but it is cached at the edge all the same. A few seconds later another user hits the same URL and receives the previous user's cart. The body was per-user, the cache key had nothing that separated users, and cookies were forwarded to the origin, so `Set-Cookie` was being cached along with the response.

HTTP caching is not "cache longer to go faster". It is **a contract written in headers about who may reuse what, for how long**. Four layers read that contract differently.

1. **The browser** — `Cache-Control`, `ETag`, `Last-Modified`, `Vary`
2. **The CDN and reverse proxy** — the same headers, plus a cache key (path, query, selected headers, cookies) and TTL policy
3. **The origin (Spring)** — emits the headers and answers conditional requests with `304` or `412`
4. **The application cache** — stores like Redis were covered in [Redis cache design](/en/posts/redis-cache-design/)

This post covers layers 1 to 3: what the `Cache-Control` directives actually mean, validators and cache keys built from `ETag` and `Vary`, practical Nginx and CloudFront settings and their traps, and how to implement it in Spring Boot. The reference documents are **RFC 9111 (HTTP Caching, June 2022)**, **RFC 5861 (stale extensions)**, and **RFC 8246 (immutable)**.

## 1. Dissecting Cache-Control — RFC 9111, 5861, 8246

### 1.1 Storing and reusing are different things: `no-cache` vs `no-store`

The most common misreading is `no-cache`. The name sounds like "do not cache", but in RFC 9111 `no-cache` means **you may store the response, but must revalidate with the origin before every reuse**. The response stays in the cache and each request asks with `If-None-Match`. If nothing changed the origin answers `304 Not Modified` with no body; if it did, `200` brings the new version.

**The directive that forbids storing at all is `no-store`.** Neither private nor shared caches may keep the response on disk or in memory. Use it for responses containing tokens, payment data, or personalized account screens, where the response merely sitting in a cache is the incident.

`no-cache` also has a field-name form.

```http
Cache-Control: no-cache="Set-Cookie"
```

This is RFC 9111's field-name form: **only the named field** needs revalidation before reuse. The CloudFront documentation recommends exactly this header when you forward cookies to the origin but do not want `Set-Cookie` cached.

### 1.2 The directives in one table

| Directive | Source | Meaning | Common misreading or trap |
|---|---|---|---|
| `no-store` | RFC 9111 | Do not store the response | Paired with `no-cache`, it removes the "revalidate every time" behavior |
| `no-cache` | RFC 9111 | May store; revalidate before every reuse | Not "do not cache" |
| `no-cache="Set-Cookie"` | RFC 9111 | Revalidate only the named field | Prevents CDN cookie leakage |
| `private` | RFC 9111 | Only a single user (browser) may store | Not a ban on storing; excludes shared caches |
| `public` | RFC 9111 | Shared caches may store | On a per-user response this causes the incident above |
| `max-age=N` | RFC 9111 | Fresh for N seconds | Also a request directive (`max-age=0`) |
| `s-maxage=N` | RFC 9111 | **Shared-cache-only** TTL, overrides `max-age` | Also implies `proxy-revalidate` |
| `must-revalidate` | RFC 9111 | Never serve stale after expiry | Origin unreachable becomes `504` |
| `immutable` | RFC 8246 | Skip revalidation while fresh | Only for hashed static asset URLs |
| `stale-while-revalidate=N` | RFC 5861 | Serve stale for N seconds after expiry and revalidate in the background | Needs a request inside the window |
| `stale-if-error=N` | RFC 5861 | Serve stale for up to N seconds on origin error | Different from caching an error response |

`public` and `private` are not about whether a response can be stored, but **who may store it**. `private` means the browser may cache it while a CDN or proxy must not. `public` declares that shared caches are welcome to store it — put that on a per-user response and you get the scene from section 1.

`s-maxage` is the TTL shared caches look at. Browsers prefer `max-age`, CDNs prefer `s-maxage`. So `Cache-Control: max-age=0, s-maxage=600` says "the browser revalidates every time, the CDN serves it as is for ten minutes", a frequent combination on API responses. RFC 9111 also folds the semantics of `proxy-revalidate` into `s-maxage`.

`must-revalidate` is the safety catch after expiry. While fresh the cache behaves normally; once stale, if it cannot reach the origin it **must not serve stale and must return `504 Gateway Timeout`**. Use it for balances, stock counts, or anything where a stale answer during an outage is worse than an error. It points in the opposite direction from `stale-if-error`, so mixing the two on one response takes care.

### 1.3 RFC 5861 — a buffer zone after expiry

When `max-age` runs out, an ordinary cache sends the next request all the way to the origin and waits. If the origin is briefly slow or down, the user sees that wait or the error. RFC 5861 fills that window right after expiry with two directives.

- **`stale-while-revalidate=N`** — within N seconds after the response goes stale, the cache returns the **stale response immediately and revalidates in the background**. Even the first requester does not wait. This window is not a scheduled refresh: revalidation starts only when an actual request arrives inside it.
- **`stale-if-error=N`** — if the origin answers `500`, `502`, `503`, or `504`, or the connection fails, the cache may answer with the stored stale response for up to N seconds after expiry.

Both are **Informational** in RFC 5861, not Standards Track, but browsers, CDNs, Nginx, and Spring all support them widely. For example `max-age=60, stale-while-revalidate=600, stale-if-error=86400` means "fresh for 60 seconds, then serve stale immediately and refresh in the background for ten minutes, and on an origin outage serve stale for up to a day".

```mermaid
flowchart TD
  A["Request arrives"] --> B{"Response in<br/>cache?"}
  B -->|"no"| O["Origin request<br/>MISS"]
  B -->|"yes"| C{"Still fresh?<br/>Age < max-age"}
  C -->|"yes"| H["Serve from cache<br/>HIT"]
  C -->|"no"| D{"Inside stale-while-<br/>revalidate window?"}
  D -->|"yes"| S["Serve stale now<br/>revalidate in background"]
  D -->|"no"| E["Revalidate with<br/>conditional request"]
  E -->|"304"| F["Reuse stored response<br/>reset Age"]
  E -->|"200"| G["Replace with fresh response"]
  E -->|"origin error"| I{"Inside stale-if-error<br/>window?"}
  I -->|"yes"| J["Answer with stale"]
  I -->|"no or must-revalidate"| K["504 Gateway Timeout"]
```

## 2. Conditional Requests and ETag / Last-Modified

### 2.1 A 304 is a short "nothing changed"

When a cached response has expired, a **conditional request** asks the origin "is the version I hold still valid?". There are two validators.

- **`ETag`** — a version tag for the representation; sent back in `If-None-Match`.
- **`Last-Modified`** — the modification time; sent back in `If-Modified-Since`.

When both are present, **`ETag` wins**. RFC 9110 says to ignore `If-Modified-Since` when the request carries `If-None-Match`. Timestamps have one-second resolution and cannot tell apart two writes in the same second, while an ETag can reflect content or a version directly.

The same mechanism on unsafe methods becomes a **write-conflict check**.

| Request header | Method | Response on mismatch | Purpose |
|---|---|---|---|
| `If-None-Match` | GET, HEAD | `304 Not Modified` | Cache revalidation |
| `If-None-Match` | PUT, PATCH | `412 Precondition Failed` | "Create only if absent", etc. |
| `If-Match` | PUT, PATCH, DELETE | `412 Precondition Failed` | Optimistic concurrency |
| `If-Unmodified-Since` | PUT, PATCH, DELETE | `412 Precondition Failed` | Time-based concurrency |
| `If-Range` | GET (range) | `200` full response | Resumable download check |

If you send "update only if it is still this version" in `If-Match`, the second writer gets `412`, reloads the current version, and retries. That is JPA's `@Version` role played at the HTTP layer.

```mermaid
sequenceDiagram
    participant C as Client
    participant CDN as CDN cache
    participant O as Origin
    C->>CDN: GET /books/7 (If-None-Match: v7)
    CDN->>O: conditional GET (If-None-Match: v7)
    O-->>CDN: 304 Not Modified (ETag: v7, Cache-Control: max-age=60)
    CDN-->>C: 304 Not Modified (no body)
    Note over C,CDN: If the content changed the origin returns 200 with the new ETag v8
```

### 2.2 Strong vs Weak ETag — the mismatch compression creates

There are two kinds of ETag.

- **Strong** — `"v7"`, a quoted value: the representation is byte-for-byte identical.
- **Weak** — `W/"v7"`: semantically equivalent, but not necessarily byte-identical.

The comparison rules differ. `If-None-Match` (cache revalidation) allows a **weak comparison**, but `If-Match` and `If-Range` only accept a **strong comparison** (RFC 9110). If you use weak ETags for range requests where exact bytes matter, `If-Range` never matches and the client downloads the whole file every time.

The classic place a Strong ETag breaks is **gzip or Brotli compression**. An origin sends a Strong `"abc123"`; an intermediary or Nginx re-compresses the response on the fly; the bytes the client receives are completely different even though the URL is the same. So the compressing layer **weakens the ETag** (`W/"abc123"`) or gives a distinct value per encoding (`"abc123-gzip"`). RFC 9110 treats a different content coding as a different representation, which needs a different validator.

The symptoms look like this.

- Revalidation passes through a weak comparison between `W/"abc123"` and the origin's `"abc123"`, so `304` works. Normal caching is fine.
- Resuming a download with `If-Range` fails the strong comparison and always transfers the whole file with `200`.
- If the origin and CDN each produce their own ETag (e.g. the origin a content hash, the CDN its own transform), the validators disagree on every check and full `200` responses keep coming.

For static assets it is simpler to **put a content hash in the file name and mark it `immutable`** than to lean on ETags. For API JSON, emit a consistently weak ETag through compression, or make sure only the origin generates the ETag so there is a single validator.

## 3. Vary and Cache Key Design — Avoiding Cache Poisoning

### 3.1 `Vary` is the rule that separates "same URL, different response"

A cache normally looks responses up by URL. But the same URL can produce different responses depending on request headers. RFC 9111 §4.1 says the response's **`Vary` header lists the request headers whose values join the cache key**, so those responses are stored separately.

- `Vary: Accept-Encoding` — keep gzip and br responses apart.
- `Vary: Origin` — when CORS responses differ by origin.
- `Vary: *` — matches no request. **Every request is a cache miss**, which makes the cache pointless.
- `Vary: User-Agent` — UA strings come in thousands of browser, version, and OS variants; the key space explodes and the hit rate collapses.

Include what you must verify and nothing else. `Accept-Encoding` can often be left out when the CDN handles compression itself.

### 3.2 Cache poisoning — inputs that change the response but not the key

Cache poisoning happens when **a request value that is not part of the cache key changes the response body**. An attacker manipulates that value to plant a response in the cache, and the next legitimate user receives it.

CORS is the textbook case. Suppose the server reflects the `Origin` request header.

```http
GET /api/me
Origin: https://evil.example
```

The response carries `Access-Control-Allow-Origin: https://evil.example`. Without `Vary: Origin`, the CDN stores it under the URL alone. The next request from a legitimate origin hits the same cache entry and is told that `evil.example` is allowed. With `Vary: Origin` the key splits by origin and it is safe. On a CDN like CloudFront, where the **cache policy's header list** decides the key rather than `Vary`, include the `Origin` header in the policy to get the same effect.

By the same logic, any header that influences the response — `X-Forwarded-Host`, `X-Forwarded-Proto`, `Accept-Language`, `Cookie` — belongs in the key, or the response should stop depending on it.

### 3.3 Not caching authenticated responses or cookies

RFC 9111 §3.5 forbids a shared cache from reusing a stored response to a request carrying `Authorization`, unless the response contains `must-revalidate`, `public`, or `s-maxage`. So "an Authorization request does not land in a shared cache by default". Yet if a CDN forwards `Authorization` to the origin without putting it in the cache key, the CloudFront documentation warns that **the same cached response can be served to authenticated and anonymous viewers**. Either put `Authorization` in the key or turn caching off for paths that need it.

Cookies are the same story. When a CloudFront cache policy forwards cookies to the origin, **CloudFront caches `Set-Cookie` from the origin along with the response and sends that header to every viewer on later cache hits**. That is exactly the cart incident above. One of three fixes applies.

1. Per-user responses carry `Cache-Control: private, no-store`.
2. If cookies must reach the origin, add `Cache-Control: no-cache="Set-Cookie"` to the response.
3. Turn cookie forwarding off on static and public paths.

| Response type | Cache-Control | Validator | Cache key / Vary | Shared cache |
|---|---|---|---|---|
| Static asset (hashed name) | `max-age=31536000, public, immutable` | none | URL | Store |
| HTML document | `no-cache` or `max-age=0, must-revalidate` | `ETag` | URL | Store, validate each time |
| Public API | `max-age=0, s-maxage=600, stale-while-revalidate=600` | `ETag` | URL + `Origin` | Store |
| Per-user API | `private, no-store` | — | — | Never store |
| CORS response | On top of the policy above | `ETag` | Include `Origin` in policy | Split by origin |

## 4. Nginx and CloudFront in Practice

### 4.1 Nginx — `proxy_cache_lock` alone breaks at expiry

The combination most reverse-proxy caches use is these four lines.

```nginx
proxy_cache_path /var/cache/nginx levels=1:2 keys_zone=api_cache:100m
                 max_size=10g inactive=60m use_temp_path=off;

server {
    location /api/ {
        proxy_cache api_cache;
        proxy_cache_key "$scheme$proxy_host$request_uri$http_origin";
        proxy_cache_valid 200 301 302 10m;
        proxy_cache_valid 404 1m;

        proxy_cache_lock on;                 # only one request populates a new entry (5s default wait)
        proxy_cache_use_stale updating error timeout http_500 http_502 http_503 http_504;
        proxy_cache_background_update on;    # return stale first, refresh in the background
        proxy_cache_revalidate on;           # refresh expired entries with If-None-Match / If-Modified-Since

        add_header X-Cache-Status $upstream_cache_status always;
        proxy_pass http://app;
    }
}
```

What each directive actually does.

- **`proxy_cache_lock on`** — for the same cache key, when **populating a new cache element**, only one request goes to the origin at a time and the rest wait for a response to appear. The wait is capped by `proxy_cache_lock_timeout` (default 5s); after that the request goes to the origin and **its response is not cached** (since 1.7.8). If the origin takes longer than 5 seconds, waiting requests all head upstream together, so with a slow origin watch timeout and `proxy_cache_lock_age` (default 5s) as well.
- **The trap** — `proxy_cache_lock` only applies while **creating a new cache element**. **It does not apply when an existing entry has expired and is being refilled** (confirmed by Nginx developer Maxim Dounin in the Nginx ticket tracker). Turn on `lock` alone and an expiry stampede goes straight through: during an outage or a deploy, everything waiting on the same TTL rushes the origin at once.
- **`proxy_cache_use_stale updating`** — while someone is already refreshing the entry, return the stale copy immediately to other requests. Adding `error timeout http_50x` also answers with stale on origin errors and timeouts.
- **`proxy_cache_background_update on`** — refreshes through a background subrequest and hands **the first requester stale content right away**. The docs require `use_stale updating` for this.
- **`proxy_cache_revalidate on`** — when refreshing an expired entry, sends `If-Modified-Since` / `If-None-Match`; if nothing changed the origin answers `304` and bandwidth is saved.

All four together give you "first requester does not wait, one origin request at a time, and 304 revalidation". Since Nginx 1.11.10 it also reads `stale-while-revalidate` and `stale-if-error` directly from response headers, but **directive settings take priority over headers**, so mixing the two lets the wrong one win. Export `$upstream_cache_status` (`HIT`, `MISS`, `EXPIRED`, `STALE`, `UPDATING`, `REVALIDATED`) as a metric to see which combination actually runs.

### 4.2 CloudFront — TTL policy and cache key override the headers

CloudFront reads the origin's `Cache-Control` to set the TTL, but **the cache policy's TTL settings can override the origin header**. The official documentation's warning is the trap itself.

> **If the Minimum TTL is greater than 0**, CloudFront caches the object for at least that long even if the origin header contains `Cache-Control: no-cache`, `no-store`, or `private`.

You believe the origin blocked caching with `no-store`, but a cache policy Min TTL of even 1 second keeps that response at the edge. Conversely, if Min, Default, and Max TTL are all 0, CloudFront caching is off.

`Vary` behavior is easy to misread as well.

- If the origin returns `Vary: *` and the **Minimum TTL is 0**, CloudFront keeps a cached copy but forwards every request to the origin to confirm it. It does **not** add conditional headers such as `If-None-Match` or `If-Modified-Since`, so the origin returns the whole response every time. That is effectively no cache.
- **When cookies are forwarded to the origin (all or an allowlist), conditional requests (`If-Modified-Since`, `If-None-Match`) are not supported.** Even if the response is identical per cookie, there is no `304` revalidation, so the key only grows while bandwidth never shrinks.
- Forwarding all headers (`*`) forces Min TTL to 0, which turns caching off in practice. Put **only the headers you need** in the cache policy.

**Origin Shield** places a single central cache layer between the regional edge caches and the origin. It collapses simultaneous misses that would otherwise ask the origin separately from each region, cutting origin load (request collapsing). For a URL requested around the world where the origin regenerates the same content every TTL, the effect is large, but there is an extra cost, so turn it on after checking hit rate and origin cost.

```mermaid
flowchart TD
  V["Viewer request"] --> E1["Edge location<br/>check cache key and TTL"]
  E1 -->|"HIT"| V
  E1 -->|"MISS"| R["Regional edge cache"]
  R -->|"HIT"| E1
  R -->|"MISS"| S["Origin Shield<br/>central cache layer"]
  S -->|"HIT"| R
  S -->|"MISS · conditional GET"| O["Origin<br/>304 / 200"]
  O --> S
```

**Invalidation vs hashed file names.** CloudFront supports path invalidations (`/index.html`, `/api/*`), but they take time to propagate and wildcard paths carry an extra charge. Instead of invalidating on every deploy, **put a content hash in the static file name** (`app.9f2c1a.js`) and cache HTML only briefly. A new deploy then creates a new URL and needs no invalidation. The only paths that truly need invalidation are the few fixed names such as `index.html` or config files that cannot carry a hash.

## 5. Spring Boot / Spring MVC in Practice

### 5.1 Controllers — the `CacheControl` builder and the automatic 304 from `eTag()`

Spring builds the `Cache-Control` header with the **`CacheControl` builder** rather than raw strings. `staleWhileRevalidate` and `staleIfError` exist since Framework 5.2, `immutable` since 6.0.5.

```java
CacheControl cc = CacheControl.maxAge(5, TimeUnit.MINUTES)   // max-age=300
        .sMaxAge(1, TimeUnit.HOURS)                          // s-maxage=3600
        .staleWhileRevalidate(10, TimeUnit.MINUTES)          // 600
        .staleIfError(1, TimeUnit.DAYS)
        .cachePublic();
// Cache-Control: max-age=300, s-maxage=3600,
//                stale-while-revalidate=600, stale-if-error=86400, public
```

Put `cacheControl` and `eTag` on a `ResponseEntity` and **`HttpEntityMethodProcessor` compares `If-None-Match` automatically on GET and HEAD and turns the response into `304`**. On a conditional write the same mechanism answers `412`.

```java
@GetMapping("/books/{id}")
public ResponseEntity<Book> showBook(@PathVariable Long id) {
    Book book = bookService.find(id);
    return ResponseEntity.ok()
            .cacheControl(CacheControl.maxAge(30, TimeUnit.DAYS).cachePublic())
            .eTag(book.version())          // String or long version
            .body(book);
}

@PutMapping("/books/{id}")
public ResponseEntity<Void> updateBook(@PathVariable Long id,
                                       @RequestBody Book body,
                                       ServletWebRequest request) {
    Book current = bookService.find(id);
    if (request.checkNotModified(current.version())) {
        return null;                       // If-Match mismatch gives 412 Precondition Failed
    }
    String next = bookService.update(id, body);
    return ResponseEntity.noContent().eTag(next).build();
}
```

One thing to watch: the automatic check behind `ResponseEntity.eTag()` runs **only on GET and HEAD**. To evaluate `If-Match` or `If-Unmodified-Since` and return `412` on `PUT`, `PATCH`, or `DELETE`, the controller must call **`ServletWebRequest.checkNotModified(etag, lastModified)`** itself. That method sets `304` for safe methods and `412` for unsafe ones, returning `true` in either case. Also, the automatic path compares only after the body has been produced; for an API with an expensive body, call `checkNotModified` up front and skip the work altogether.

### 5.2 Static resources — hashed URLs and a one-year `immutable`

For static resources, combine `VersionResourceResolver` with a cache policy in `WebMvcConfigurer.addResourceHandlers`.

```java
@Configuration
class WebConfig implements WebMvcConfigurer {

    @Override
    public void addResourceHandlers(ResourceHandlerRegistry registry) {
        registry.addResourceHandler("/assets/**")
                .addResourceLocations("classpath:/static/assets/")
                .setCacheControl(CacheControl.maxAge(365, TimeUnit.DAYS)
                        .cachePublic()
                        .immutable())
                .resourceChain(true)
                .addResolver(new VersionResourceResolver()
                        .addContentVersionStrategy("/**"));
    }
}
```

`ContentVersionStrategy` appends the MD5 hash of the file content to the URL (`app-3f9a1c.js`). New content gets a new URL, so the browser fetches the new file while old URLs are used for a year with `immutable` and no revalidation. The same setup is available as properties.

```properties
spring.web.resources.chain.strategy.content.enabled=true
spring.web.resources.chain.strategy.content.paths=/**
spring.web.resources.cache.cachecontrol.max-age=365d
spring.web.resources.cache.cachecontrol.cache-public=true
spring.web.resources.cache.cachecontrol.immutable=true
```

The effect of `immutable` shows on reload (F5). Before RFC 8246, browsers sent a conditional request for cached assets on reload; with `immutable` they skip even that while the response is fresh. Use it **only on hashed files**. Put `immutable` on a fixed name like `index.html` or `favicon.ico` and a new deploy never reaches users. Keep HTML on `Cache-Control: no-cache` (or a short `max-age`) plus `ETag`, revalidated every time.

### 5.3 `ShallowEtagHeaderFilter` — saves bandwidth, not CPU

If computing an ETag in every controller is inconvenient, register `ShallowEtagHeaderFilter`. It buffers the response body, **creates an ETag from its MD5 hash**, and if that matches `If-None-Match`, switches to `304` and sends no body.

```java
@Bean
FilterRegistrationBean<ShallowEtagHeaderFilter> shallowEtag() {
    var registration = new FilterRegistrationBean<>(new ShallowEtagHeaderFilter());
    registration.setDispatcherTypes(DispatcherType.REQUEST, DispatcherType.ASYNC);
    return registration;
}
```

Four limits to know.

- **It does not reduce server cost.** The response (view rendering, serialization) is produced in full every time; only the body is withheld. The filter javadoc says "saves bandwidth, not server performance" outright.
- **`no-store` responses are excluded** (targets are 2xx, GET, uncommitted responses). `If-Match` and `If-Unmodified-Since` and unsafe methods are out of scope for this filter; use `ServletWebRequest.checkNotModified` there.
- **Async requests** need the filter mapped to `DispatcherType.ASYNC` so it can build the ETag on the final async dispatch. Registering it through a Spring Boot `FilterRegistrationBean` defaults to `REQUEST` only, hence the `ASYNC` above.
- **Streaming responses** (SSE, file downloads) must not buffer the whole body. Call `ShallowEtagHeaderFilter.disableContentCaching(request)` before writing to bypass the filter.

### 5.4 Deploying and invalidating

```mermaid
flowchart TD
  A["New version deployed"] --> B{"Does the file<br/>name change?"}
  B -->|"hashed JS · CSS · images"| C["New URL<br/>max-age one year, immutable"]
  B -->|"fixed name<br/>index.html · config"| D{"Cache policy"}
  D -->|"no-cache + ETag"| E["Conditional request each time<br/>200 if changed, 304 if not"]
  D -->|"long TTL"| F["Path invalidation needed<br/>propagation delay, cost"]
  C --> G["Live at once, no invalidation"]
  E --> G
```

Static assets change their name and deploy without invalidation as in 5.2; HTML stays on `no-cache` plus `ETag`; APIs default to `s-maxage` with `stale-while-revalidate` and `ETag`. Error responses must not be cached, so adding `Cache-Control: no-store` to [RFC 9457 Problem Details responses](/en/posts/spring-boot-error-handling-problem-details/) is safer. Paths where caching cannot apply at all, such as real-time push, belong with the buffering and timeout settings in [SSE vs WebSocket design](/en/posts/sse-vs-websocket-realtime-design/), and combining cache headers with traffic limits is covered in [API rate limiting design](/en/posts/api-rate-limiting-design/). Where caching meets cookies such as a BFF session after login, [OAuth 2.0, OIDC PKCE, and BFF](/en/posts/oauth2-oidc-pkce-bff-design/) continues the thread.

## 6. Wrapping up — a checklist by layer

- **Directives** — `no-cache` means "revalidate every time"; only `no-store` means "do not store". Never put `public` on a per-user response.
- **After expiry** — absorb the spike and outages with `stale-while-revalidate` and `stale-if-error`. Where safety comes first, use `must-revalidate`.
- **Validators** — send an `ETag`, and accept that compression makes it Weak. Keep it Strong where `If-Match` or `If-Range` needs it.
- **Cache key** — put only headers that change the response into `Vary` or the CDN cache policy. No `Vary: *` or `Vary: User-Agent`.
- **Auth and cookies** — do not let a shared cache hold authenticated responses without the header in the key. When forwarding cookies, block `Set-Cookie` caching (`no-cache="Set-Cookie"` or stop forwarding cookies).
- **Nginx** — turn on all four: `proxy_cache_lock on`, `proxy_cache_use_stale updating`, `proxy_cache_background_update on`, `proxy_cache_revalidate on`.
- **CloudFront** — Min TTL > 0 caches even `no-store`. Forwarding cookies disables conditional requests. Collapse simultaneous misses with Origin Shield, and drop invalidations by hashing file names.
- **Spring** — automate 304 with `ResponseEntity.cacheControl(...).eTag(...)`, answer conditional writes with `ServletWebRequest.checkNotModified` for 412, and serve static assets with `VersionResourceResolver` plus `immutable`.
