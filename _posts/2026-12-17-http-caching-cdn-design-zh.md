---
layout: post
title: "HTTP缓存与CDN实战设计：Cache-Control、ETag、Vary与Nginx、CloudFront、Spring"
summary: "从no-cache与no-store的区别、ETag与Vary缓存键，到Nginx四件套防击穿、CloudFront陷阱，以及Spring的CacheControl与ShallowEtag，按生产视角整理。"
image: /img/og/http-caching-cdn-design-zh.png
image_alt: "HTTP缓存与CDN实战设计：Cache-Control、ETag、Vary与Nginx、CloudFront、Spring"
category: 开发
lang: zh
ref: http-caching-cdn-design
permalink: /zh/posts/http-caching-cdn-design/
---

<dl class="facts">
  <div><dt>条件再验证</dt><dd>304</dd></div>
  <div><dt>SWR 示例</dt><dd>600s</dd></div>
  <div><dt>gzip 响应 ETag</dt><dd>Weak</dd></div>
  <div><dt>Nginx stale</dt><dd>updating</dd></div>
</dl>

## “加了 CDN 之后，用户看到了别人的购物车”

这是生产环境中迟早会遇到的一幕。为了让响应更快，你在前面加了 CDN，并给 API 响应加上了 `Cache-Control: public, max-age=60`。每个登录用户的响应都不同，却照样被缓存在边缘节点。几秒后另一个用户请求同一个 URL，拿到的就是前一个人的购物车。响应体是按用户区分的，但缓存键里没有任何区分用户的值，而且配置了把 Cookie 转发到源站，于是 `Set-Cookie` 也跟着响应一起被缓存了。

HTTP 缓存不是“缓存越久越快”，而是**用响应头写清楚：谁可以复用、复用的是什么、能复用多久的一份契约**。这份契约在四个层面上被各自解读。

1. **浏览器** —— `Cache-Control`、`ETag`、`Last-Modified`、`Vary`
2. **CDN 与反向代理** —— 同样的响应头，再加上缓存键（路径、查询串、指定请求头、Cookie）和 TTL 策略
3. **源站（Spring）** —— 生成响应头，并对条件请求以 `304`、`412` 作答
4. **应用层缓存** —— Redis 之类的存储已在 [Redis缓存实战设计](/zh/posts/redis-cache-design/) 中讨论

本文围绕前三个层面，梳理 `Cache-Control` 指令的准确含义、`ETag` 与 `Vary` 构成的验证器和缓存键、Nginx 与 CloudFront 的实战配置与陷阱，以及 Spring Boot 中的实现。依据的文档是 **RFC 9111（HTTP Caching，2022-06）**、**RFC 5861（stale 扩展）** 和 **RFC 8246（immutable）**。

## 1. 拆解 Cache-Control —— RFC 9111、5861、8246

### 1.1 存储与复用不是一回事：`no-cache` 与 `no-store`

最常见的误读是 `no-cache`。名字看起来像“不要缓存”，但在 RFC 9111 中，`no-cache` 的意思是**允许存储，但每次复用之前都必须向源站再验证**。响应仍然留在缓存里，每个请求都用 `If-None-Match` 去问一次。内容没变，源站回 `304 Not Modified`，不带响应体；变了，就用 `200` 拿回新版本。

**真正禁止存储的指令是 `no-store`**。无论是私有缓存还是共享缓存，都不得把响应留在磁盘或内存里。含令牌的响应、支付信息、个性化的账户页面，这类“光是留在缓存里就会出事”的响应就用它。

`no-cache` 还有一种带字段名的形式。

```http
Cache-Control: no-cache="Set-Cookie"
```

这是 RFC 9111 的字段名形式，意思是**只对指定的字段**在复用前再验证。CloudFront 的文档也正是在“向源站转发 Cookie 但不想缓存 `Set-Cookie`”时推荐这个头。

### 1.2 指令速查表

| 指令 | 出处 | 含义 | 常见误读与陷阱 |
|---|---|---|---|
| `no-store` | RFC 9111 | 不存储响应 | 与 `no-cache` 混用会丢掉“每次再验证” |
| `no-cache` | RFC 9111 | 可存储，复用前每次再验证 | 不是“禁止缓存” |
| `no-cache="Set-Cookie"` | RFC 9111 | 只对指定字段复用前再验证 | 防止 CDN 缓存 Cookie 泄漏 |
| `private` | RFC 9111 | 只允许单一用户（浏览器）存储 | 不是禁止存储，只是排除共享缓存 |
| `public` | RFC 9111 | 允许共享缓存存储 | 加在按用户区分的响应上就会出事 |
| `max-age=N` | RFC 9111 | 响应在 N 秒内保持新鲜 | 也用作请求指令（`max-age=0`） |
| `s-maxage=N` | RFC 9111 | **仅共享缓存**的 TTL，优先于 `max-age` | 同时带有 `proxy-revalidate` 语义 |
| `must-revalidate` | RFC 9111 | 过期后禁止使用 stale | 源站不可达时变成 `504` |
| `immutable` | RFC 8246 | 新鲜期内跳过再验证 | 只用于带哈希文件名的静态资源 |
| `stale-while-revalidate=N` | RFC 5861 | 过期后 N 秒内先返回 stale 并后台验证 | 窗口内要有请求才会触发 |
| `stale-if-error=N` | RFC 5861 | 源站出错时最多 N 秒内返回 stale | 与“缓存错误响应”不是一回事 |

`public` 与 `private` 说的不是“能不能存”，而是**谁可以存**。`private` 表示浏览器可以缓存，但 CDN、代理这类共享缓存不能留；`public` 则是允许共享缓存存储的声明，一旦加在按用户区分的响应上，就会出现开头那一幕。

`s-maxage` 是共享缓存看的 TTL。浏览器优先看 `max-age`，CDN 优先看 `s-maxage`。例如 `Cache-Control: max-age=0, s-maxage=600` 表示“浏览器每次都要验证，CDN 十分钟内原样返回”，是 API 响应里常见的组合。RFC 9111 还规定 `s-maxage` 包含 `proxy-revalidate` 的语义。

`must-revalidate` 是过期后的安全阀。新鲜期内缓存照常用，但过期之后如果连不上源站，缓存**不得返回 stale，必须返回 `504 Gateway Timeout`**。余额、库存这类“故障期间给出旧数据比报错更糟”的响应用它。它与 `stale-if-error` 方向相反，同时写在一个响应上要格外小心。

### 1.3 RFC 5861 —— 过期之后的缓冲带

`max-age` 一到，普通缓存会把下一个请求一路送到源站并等待。这期间源站稍慢或宕机，用户就直面等待或错误。RFC 5861 用两个指令填补过期刚过后的这段窗口。

- **`stale-while-revalidate=N`** —— 响应过期后的 N 秒内若有请求到来，缓存**立即返回 stale，同时异步再验证**。连第一个请求者都不用等。不过这个窗口不是过期时自动“提前刷新”，而是窗口内真的有请求进来时才开始再验证。
- **`stale-if-error=N`** —— 源站返回 `500`、`502`、`503`、`504` 或连接失败时，过期后 N 秒内可以用已存储的 stale 代替作答。

两者在 RFC 5861 中都是 **Informational**，不属于标准轨道，但浏览器、CDN、Nginx、Spring 都广泛支持。例如 `max-age=60, stale-while-revalidate=600, stale-if-error=86400` 的意思是“60 秒内新鲜，之后 10 分钟内立即返回 stale 并在后台刷新，源站故障时最多一天返回 stale”。

```mermaid
flowchart TD
  A["请求到达"] --> B{"缓存中<br/>有响应吗"}
  B -->|"没有"| O["请求源站<br/>MISS"]
  B -->|"有"| C{"还新鲜吗<br/>Age < max-age"}
  C -->|"是"| H["直接从缓存返回<br/>HIT"]
  C -->|"否"| D{"在 stale-while-<br/>revalidate 窗口内吗"}
  D -->|"是"| S["立即返回 stale<br/>后台再验证"]
  D -->|"否"| E["用条件请求再验证"]
  E -->|"304"| F["复用已存响应<br/>重置 Age"]
  E -->|"200"| G["替换为新响应"]
  E -->|"源站出错"| I{"在 stale-if-error<br/>窗口内吗"}
  I -->|"是"| J["用 stale 作答"]
  I -->|"否 或 must-revalidate"| K["504 Gateway Timeout"]
```

## 2. 条件请求与 ETag / Last-Modified

### 2.1 304 是一句简短的“没变”

缓存的响应过期后，向源站询问“我手里这一版还有效吗”的请求就是**条件请求**。验证器有两种。

- **`ETag`** —— 表示（representation）的版本标记，在请求中通过 `If-None-Match` 发回。
- **`Last-Modified`** —— 最后修改时间，在请求中通过 `If-Modified-Since` 发回。

两者都在响应里时**以 `ETag` 优先**。RFC 9110 规定请求带有 `If-None-Match` 时忽略 `If-Modified-Since`。时间只精确到秒，分不出同一秒内两次改写，而 `ETag` 可以直接反映内容或版本。

同一套机制用在非安全方法上，就成了**写冲突检查**。

| 请求头 | 方法 | 条件不满足时的响应 | 用途 |
|---|---|---|---|
| `If-None-Match` | GET、HEAD | `304 Not Modified` | 缓存再验证 |
| `If-None-Match` | PUT、PATCH | `412 Precondition Failed` | “不存在时才创建”等 |
| `If-Match` | PUT、PATCH、DELETE | `412 Precondition Failed` | 乐观并发控制 |
| `If-Unmodified-Since` | PUT、PATCH、DELETE | `412 Precondition Failed` | 基于时间的并发控制 |
| `If-Range` | GET（范围） | 不匹配时 `200` 完整响应 | 断点续传范围校验 |

在 `If-Match` 里写上“只有还是这个版本才允许更新”，第二个写入者就会收到 `412`，重新读取最新版本后再重试。这相当于把 JPA 的 `@Version` 搬到了 HTTP 层。

```mermaid
sequenceDiagram
    participant C as 客户端
    participant CDN as CDN缓存
    participant O as 源站
    C->>CDN: GET /books/7 (If-None-Match: v7)
    CDN->>O: 条件GET (If-None-Match: v7)
    O-->>CDN: 304 Not Modified (ETag: v7, Cache-Control: max-age=60)
    CDN-->>C: 304 Not Modified (无响应体)
    Note over C,CDN: 内容有变化时源站返回200和新的ETag v8
```

### 2.2 Strong ETag 与 Weak ETag —— 压缩制造的不一致

`ETag` 分两种。

- **Strong** —— 形如 `"v7"`，只有引号的值：表示按字节完全相同的表示。
- **Weak** —— 形如 `W/"v7"`，前面带 `W/`：语义相同，但字节未必一致。

比较规则不同。`If-None-Match`（缓存再验证）允许 **Weak 比较**，但 `If-Match` 和 `If-Range` 只把 **Strong 比较**视为匹配（RFC 9110）。在需要字节精确性时才用的范围请求里放 weak ETag，`If-Range` 永远不会匹配，每次都会下载整个文件。

实践中 Strong ETag 断掉的地方，典型是 **gzip、Brotli 压缩**。源站发出 Strong 的 `"abc123"`，中间的代理或 Nginx 对响应做即时再压缩，同一个 URL 下客户端收到的字节已经完全不同。所以压缩方会把 ETag **降级为 Weak**（`W/"abc123"`），或者按编码给出不同的值（`"abc123-gzip"`）。RFC 9110 也认为内容编码不同就是不同的表示，验证器也应当不同。

症状是这样出现的。

- 再验证时 `W/"abc123"` 和源站的 `"abc123"` 用 Weak 比较通过，`304` 正常。平时的缓存没问题。
- 用 `If-Range` 续传文件时 Strong 比较失败，每次都变成 `200` 重新下载全部内容。
- 源站和 CDN 各自生成不同的 ETag（源站用内容哈希，CDN 用自身转换），每次验证都对不上，返回完整 `200` 的响应越来越多。

对于静态资源，与其依赖 ETag，不如**把内容哈希写进文件名并标记 `immutable`**，更简单也更稳妥；API 的 JSON 则要么在压缩后仍保持一致的 Weak ETag，要么只由源站生成 ETag，统一成一个验证器。

## 3. Vary 与缓存键设计 —— 防止缓存投毒

### 3.1 `Vary` 是区分“同一 URL、不同响应”的规则

缓存通常用 URL 查找存储位置。但同一个 URL 也可能因请求头不同而返回不同响应。RFC 9111 §4.1 规定，响应 **`Vary` 头中列出的请求头的值要加入缓存键**，从而把响应分开存储。

- `Vary: Accept-Encoding` —— 区分 gzip 与 br 响应。
- `Vary: Origin` —— CORS 响应因来源而异时。
- `Vary: *` —— 不与任何请求匹配，**每次都算缓存未命中**，缓存形同虚设。
- `Vary: User-Agent` —— UA 字符串按浏览器、版本、系统有成千上万种，缓存键爆炸，命中率崩塌。

只放必须校验的那些，其余都去掉。`Accept-Encoding` 在 CDN 自己处理压缩时常常从键里去掉，改由压缩策略处理。

### 3.2 缓存投毒 —— 不在键里却能改变响应的输入

缓存投毒发生在**某个请求值虽然影响响应内容，却不在缓存键里**的时候。攻击者操纵这个值把自己的响应塞进缓存，后面到达的正常用户就会收到它。

典型例子是 CORS。假设服务端原样回显 `Origin` 请求头。

```http
GET /api/me
Origin: https://evil.example
```

响应里带着 `Access-Control-Allow-Origin: https://evil.example`。如果没有 `Vary: Origin`，CDN 只按 URL 存储这份响应。下一个来自正常来源的请求命中同一条缓存，就收到了允许 `evil.example` 的响应头。反之有 `Vary: Origin`，就会按来源拆分缓存键，是安全的。像 CloudFront 这类不是用 `Vary`、而是用**缓存策略里的请求头列表**决定缓存键的 CDN，必须把 `Origin` 放进策略才能达到同样效果。

同理，`X-Forwarded-Host`、`X-Forwarded-Proto`、`Accept-Language`、`Cookie` 这些会影响响应的请求头，要么放进缓存键，要么让响应不再依赖它们。

### 3.3 不缓存认证响应与 Cookie

RFC 9111 §3.5 规定：携带 `Authorization` 的请求，共享缓存不得复用已存储的响应，除非响应里有 `must-revalidate`、`public` 或 `s-maxage`。也就是说“带 Authorization 的请求默认不会留在共享缓存里”。但如果 CDN 配置把 `Authorization` 转发给源站却没有放进缓存键，就会像 CloudFront 文档警告的那样：**同一个缓存响应可能同时发给已认证用户和匿名用户**。要么把 `Authorization` 放进键，要么对需要认证的路径关掉缓存。

Cookie 也是一样。当 CloudFront 的缓存策略配置为向源站转发 Cookie 时，**CloudFront 会把源站返回的 `Set-Cookie` 连同响应一起缓存，并在之后的缓存命中中把它发给所有用户**。开头那个购物车事故走的正是这条路。对策有三选一。

1. 按用户区分的响应使用 `Cache-Control: private, no-store`，根本不缓存。
2. 必须向源站转发 Cookie 时，在响应上加 `Cache-Control: no-cache="Set-Cookie"`。
3. 静态和公开的响应路径关掉 Cookie 转发。

| 响应类型 | Cache-Control | 验证器 | 缓存键与 Vary | 共享缓存 |
|---|---|---|---|---|
| 静态资源（哈希文件名） | `max-age=31536000, public, immutable` | 不需要 | URL | 存储 |
| HTML 文档 | `no-cache` 或 `max-age=0, must-revalidate` | `ETag` | URL | 存储并每次验证 |
| 公开 API | `max-age=0, s-maxage=600, stale-while-revalidate=600` | `ETag` | URL + `Origin` | 存储 |
| 按用户的 API | `private, no-store` | — | — | 禁止存储 |
| CORS 响应 | 在上述策略上追加 | `ETag` | 策略中纳入 `Origin` | 按来源拆分 |

## 4. Nginx 与 CloudFront 实战配置与陷阱

### 4.1 Nginx —— 只开 `proxy_cache_lock`，过期瞬间照样被击穿

Nginx 反向代理缓存里最常用的是下面四行组合。

```nginx
proxy_cache_path /var/cache/nginx levels=1:2 keys_zone=api_cache:100m
                 max_size=10g inactive=60m use_temp_path=off;

server {
    location /api/ {
        proxy_cache api_cache;
        proxy_cache_key "$scheme$proxy_host$request_uri$http_origin";
        proxy_cache_valid 200 301 302 10m;
        proxy_cache_valid 404 1m;

        proxy_cache_lock on;                 # 新的缓存项只放一个请求（默认等待 5s）
        proxy_cache_use_stale updating error timeout http_500 http_502 http_503 http_504;
        proxy_cache_background_update on;    # 先返回 stale，后台更新
        proxy_cache_revalidate on;           # 过期项用 If-None-Match / If-Modified-Since

        add_header X-Cache-Status $upstream_cache_status always;
        proxy_pass http://app;
    }
}
```

每条指令的实际行为如下。

- **`proxy_cache_lock on`** —— 用同一个缓存键**填充新的缓存元素**时，同一时刻只放一个请求去源站，其余请求等待响应出现在缓存中。等待上限是 `proxy_cache_lock_timeout`（默认 5 秒），超时后会放行到源站，但**该响应不会被缓存**（1.7.8 起）。如果源站超过 5 秒才响应，等待中的请求也会一起涌向上游，所以源站较慢时还要看 timeout 和 `proxy_cache_lock_age`（默认 5 秒）。
- **陷阱** —— `proxy_cache_lock` 只在“创建新的缓存元素”时有效。**已有条目的过期重填并不适用**（Nginx 开发者 Maxim Dounin 在 nginx 工单中确认）。因此只开 `lock on`，一旦遇到故障或发布导致 TTL 同时到期，等待的请求会一起冲向源站，**过期雪崩**照样发生。
- **`proxy_cache_use_stale updating`** —— 该条目正在被别人更新时，立即把 stale 返回给其他请求。再加上 `error timeout http_50x`，源站出错或超时时也会用 stale 作答。
- **`proxy_cache_background_update on`** —— 用后台子请求更新，**连第一个请求者也立即拿到 stale**。启用它必须先有 `use_stale updating`（文档明确要求）。
- **`proxy_cache_revalidate on`** —— 更新过期条目时带上 `If-Modified-Since`、`If-None-Match`，内容没变只收一个 `304`，节省带宽。

四条全部开启，才得到“第一个请求不等 + 同一时刻只有一个源站请求 + 304 再验证”。Nginx 1.11.10 起也会直接解析响应头里的 `stale-while-revalidate`、`stale-if-error`，但**指令设置优先于响应头**，两者混用就要小心哪一方胜出。用 `$upstream_cache_status` 把 `HIT`、`MISS`、`EXPIRED`、`STALE`、`UPDATING`、`REVALIDATED` 作为指标输出，就能看出实际运行的是哪种组合。

### 4.2 CloudFront —— TTL 策略和缓存键会盖过响应头

CloudFront 会读取源站的 `Cache-Control` 来决定 TTL，但**缓存策略里的 TTL 设置可以覆盖源站响应头**。官方文档的警告本身就是陷阱。

> **Minimum TTL 大于 0 时**，即使源站响应头里有 `Cache-Control: no-cache`、`no-store` 或 `private`，CloudFront 也至少会缓存那么久。

以为“源站设了 `no-store` 就没事”，可只要缓存策略的 Min TTL 有 1 秒，这个响应就会留在边缘。反过来，Min、Default、Max TTL 全为 0 时，CloudFront 缓存是关闭的。

`Vary` 相关的行为也很容易误读。

- 源站返回 `Vary: *` 且 **Minimum TTL 为 0** 时，CloudFront 会缓存该对象，但每个请求都要回源确认。此时它**不加 `If-None-Match`、`If-Modified-Since` 之类的条件头**，源站每次都返回完整响应。实际上等于没有缓存。
- **向源站转发 Cookie（全部或 allowlist）时，不支持条件请求（`If-Modified-Since`、`If-None-Match`）。** 即使每个 Cookie 的响应都一样，也无法用 `304` 再验证，键只会越来越多，带宽却降不下来。
- 转发所有请求头（`*`）会强制 Min TTL 为 0，实际上等于关掉缓存。缓存策略里**只放真正需要的头**。

**Origin Shield** 是在区域边缘缓存与源站之间再加一个集中缓存层的功能。它把各区域原本会分别向源站询问同一对象的并发未命中合并到一处（请求 collapsing），降低源站负载。全世界频繁请求同一 URL、源站每个 TTL 都要重新生成同样内容时效果明显，但会产生额外费用，要结合命中率和源站成本再决定是否开启。

```mermaid
flowchart TD
  V["查看器请求"] --> E1["边缘节点<br/>检查缓存键与TTL"]
  E1 -->|"HIT"| V
  E1 -->|"MISS"| R["区域边缘缓存"]
  R -->|"HIT"| E1
  R -->|"MISS"| S["Origin Shield<br/>集中缓存层"]
  S -->|"HIT"| R
  S -->|"MISS · 条件GET"| O["源站<br/>304 / 200"]
  O --> S
```

**失效刷新还是哈希文件名。** CloudFront 支持按路径失效（`/index.html`、`/api/*`），但生效需要时间，通配符路径还要额外计费。与其每次发布都去刷失效，不如**把内容哈希塞进静态文件名**（`app.9f2c1a.js`）只对 HTML 做短缓存：新发布只是生成了新 URL，根本不需要失效。真正需要失效的，只是 `index.html`、配置文件这类无法加哈希、名字固定的少数文件。

## 5. Spring Boot / Spring MVC 实战

### 5.1 控制器 —— `CacheControl` 构建器与 `eTag()` 的自动 304

Spring 不用字符串拼 `Cache-Control` 头，而是用 **`CacheControl` 构建器**。`staleWhileRevalidate`、`staleIfError` 从 Framework 5.2 起提供，`immutable` 从 6.0.5 起提供。

```java
CacheControl cc = CacheControl.maxAge(5, TimeUnit.MINUTES)   // max-age=300
        .sMaxAge(1, TimeUnit.HOURS)                          // s-maxage=3600
        .staleWhileRevalidate(10, TimeUnit.MINUTES)          // 600
        .staleIfError(1, TimeUnit.DAYS)
        .cachePublic();
// Cache-Control: max-age=300, s-maxage=3600,
//                stale-while-revalidate=600, stale-if-error=86400, public
```

在控制器的 `ResponseEntity` 上同时设置 `cacheControl` 和 `eTag`，**`HttpEntityMethodProcessor` 会在 GET、HEAD 响应中自动比较 `If-None-Match` 并转成 `304`**。同一机制在条件写入时返回 `412`。

```java
@GetMapping("/books/{id}")
public ResponseEntity<Book> showBook(@PathVariable Long id) {
    Book book = bookService.find(id);
    return ResponseEntity.ok()
            .cacheControl(CacheControl.maxAge(30, TimeUnit.DAYS).cachePublic())
            .eTag(book.version())          // String 或 long 版本
            .body(book);
}

@PutMapping("/books/{id}")
public ResponseEntity<Void> updateBook(@PathVariable Long id,
                                       @RequestBody Book body,
                                       ServletWebRequest request) {
    Book current = bookService.find(id);
    if (request.checkNotModified(current.version())) {
        return null;                       // If-Match 不匹配 → 412 Precondition Failed
    }
    String next = bookService.update(id, body);
    return ResponseEntity.noContent().eTag(next).build();
}
```

需要注意：`ResponseEntity.eTag()` 的自动检查**只在 GET、HEAD 上生效**。要在 `PUT`、`PATCH`、`DELETE` 上检查 `If-Match`、`If-Unmodified-Since` 并返回 `412`，必须在控制器里直接调用 **`ServletWebRequest.checkNotModified(etag, lastModified)`**。该方法对安全方法设置 `304`，对非安全方法设置 `412`，并返回 `true`。另外 `eTag()` 的自动路径是先生成完整响应体再比较；如果响应体生成代价很高，把 `checkNotModified` 放在前面，连计算本身都能省掉。

### 5.2 静态资源 —— 哈希 URL + 一年 `immutable`

静态资源在 `WebMvcConfigurer.addResourceHandlers` 中把 `VersionResourceResolver` 和缓存策略一起配置上。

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

`ContentVersionStrategy` 把文件内容的 MD5 哈希加到 URL 上（`app-3f9a1c.js`）。内容一变 URL 就变，浏览器会去取新文件，旧的 URL 则以 `immutable` 用一年，不必再验证。同样的配置也可以用属性来写。

```properties
spring.web.resources.chain.strategy.content.enabled=true
spring.web.resources.chain.strategy.content.paths=/**
spring.web.resources.cache.cachecontrol.max-age=365d
spring.web.resources.cache.cachecontrol.cache-public=true
spring.web.resources.cache.cachecontrol.immutable=true
```

`immutable` 的效果体现在刷新（F5）上。RFC 8246 之前，浏览器每次刷新都会对已缓存的资源发条件请求；有了 `immutable`，新鲜期内连这一步也省掉。但**只能用在带哈希的文件上**。给 `index.html`、`favicon.ico` 这类名字固定的文件加 `immutable`，新的发布就永远到不了用户面前。HTML 保持 `Cache-Control: no-cache`（或较短的 `max-age`）加 `ETag`，每次再验证。

### 5.3 `ShallowEtagHeaderFilter` —— 省带宽，不省 CPU

如果不想在每个控制器里算 ETag，可以注册 `ShallowEtagHeaderFilter`。它把响应体收集到缓冲区，**用 MD5 哈希生成 ETag**，若与 `If-None-Match` 相同就改成 `304`，不发送响应体。

```java
@Bean
FilterRegistrationBean<ShallowEtagHeaderFilter> shallowEtag() {
    var registration = new FilterRegistrationBean<>(new ShallowEtagHeaderFilter());
    registration.setDispatcherTypes(DispatcherType.REQUEST, DispatcherType.ASYNC);
    return registration;
}
```

有四个限制要记住。

- **不减少服务器开销。** 响应（视图渲染、序列化）每次都完整生成，只是不发响应体。过滤器 javadoc 也写得很直白：“saves bandwidth, not server performance”。
- **`no-store` 响应会被排除**（对象是 2xx、GET、未提交的响应）。`If-Match`、`If-Unmodified-Since` 和非安全方法不在这个过滤器的处理范围内，要用 `ServletWebRequest.checkNotModified`。
- **异步请求**需要把过滤器映射到 `DispatcherType.ASYNC`，才能在最后一次异步分派时生成 ETag。在 Spring Boot 里通过 `FilterRegistrationBean` 注册时默认只有 `REQUEST`，所以要像上面那样加上 `ASYNC`。
- **流式响应**（SSE、文件下载）不能把整个响应体都缓冲起来，要在写响应之前调用 `ShallowEtagHeaderFilter.disableContentCaching(request)` 绕过。

### 5.4 发布与失效策略

```mermaid
flowchart TD
  A["新版本发布"] --> B{"文件名会<br/>改变吗"}
  B -->|"带哈希的JS · CSS · 图片"| C["生成新URL<br/>max-age 一年 immutable"]
  B -->|"固定名称<br/>index.html · 配置文件"| D{"缓存策略"}
  D -->|"no-cache + ETag"| E["每次条件请求<br/>变了200 · 没变304"]
  D -->|"长TTL"| F["需要按路径失效<br/>生效延迟 · 费用"]
  C --> G["无需失效，立即生效"]
  E --> G
```

静态资源像 5.2 那样改名字、无失效发布；HTML 用 `no-cache` 加 `ETag`；API 默认用 `s-maxage` 加 `stale-while-revalidate` 加 `ETag`。错误响应不能缓存，所以 [RFC 9457 Problem Details 错误响应](/zh/posts/spring-boot-error-handling-problem-details/) 加上 `Cache-Control: no-store` 更稳妥。实时推送这类缓存根本不成立的路径，要结合 [SSE 与 WebSocket 实战设计](/zh/posts/sse-vs-websocket-realtime-design/) 里的缓冲与超时设置一起看；与限流响应头配合使用的方法整理在 [API Rate Limiting 实战设计](/zh/posts/api-rate-limiting-design/)；登录后的 BFF Cookie 这类缓存与 Cookie 相撞的设计，在 [OAuth 2.0、OIDC PKCE 与 BFF](/zh/posts/oauth2-oidc-pkce-bff-design/) 接着讲。

## 6. 收尾 —— 按层检查的清单

- **指令** —— `no-cache` 是“每次再验证”，只有 `no-store` 才是“禁止存储”。不要把 `public` 加在按用户区分的响应上。
- **过期之后** —— 用 `stale-while-revalidate`、`stale-if-error` 吸收过期瞬间的尖峰和故障。安全优先就用 `must-revalidate`。
- **验证器** —— 响应带 `ETag`，接受经过压缩会变成 Weak 的事实；需要 `If-Match`、`If-Range` 时保持 Strong。
- **缓存键** —— 只把会改变响应的请求头放进 `Vary` 或 CDN 缓存策略。禁止 `Vary: *`、`Vary: User-Agent`。
- **认证与 Cookie** —— `Authorization` 不在键里时，不要把认证响应放进共享缓存。转发 Cookie 时要阻止 `Set-Cookie` 被缓存（`no-cache="Set-Cookie"` 或关掉 Cookie 转发）。
- **Nginx** —— `proxy_cache_lock on` + `proxy_cache_use_stale updating` + `proxy_cache_background_update on` + `proxy_cache_revalidate on` 四个一起开。
- **CloudFront** —— Min TTL > 0 时连 `no-store` 也会被缓存；转发 Cookie 时条件请求失效。用 Origin Shield 合并并发未命中，用哈希文件名省掉失效。
- **Spring** —— 用 `ResponseEntity.cacheControl(...).eTag(...)` 自动 304；条件写入用 `ServletWebRequest.checkNotModified` 返回 412；静态资源用 `VersionResourceResolver` + `immutable`。
