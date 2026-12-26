---
layout: post
title: "Web安全响应头实战设计：CORS、CSP、CSRF、COOP/COEP与Spring Security 7"
summary: "从Spring Security 7.2.1的七个默认响应头，到CORS白名单、CSP nonce与strict-dynamic、Fetch Metadata加CSRF令牌双重防御、SameSite与CHIPS Cookie、COOP/COEP/CORP隔离及Nginx配置。"
image: /img/og/web-security-cors-csp-csrf-headers-design-zh.png
image_alt: "Web安全响应头实战设计：CORS、CSP、CSRF、COOP/COEP与Spring Security 7"
category: 开发
lang: zh
ref: web-security-cors-csp-csrf-headers-design
permalink: /zh/posts/web-security-cors-csp-csrf-headers-design/
---

<dl class="facts">
  <div><dt>基准版本</dt><dd>7.2.1</dd></div>
  <div><dt>默认响应头</dt><dd>7 个</dd></div>
  <div><dt>CSRF 防御</dt><dd class="long">两层</dd></div>
  <div><dt>CSP 上线</dt><dd class="long">分阶段</dd></div>
</dl>

安全响应头不是复制一份配置清单贴进去就完事。一行 `Content-Security-Policy` 决定页面里哪些脚本可以运行，一行 `Access-Control-Allow-Origin` 决定其他源的脚本能否读取响应，一行 `Strict-Transport-Security` 则是向用户的浏览器承诺今后几个月只用 HTTPS 通信。这三行都是**由浏览器强制执行的契约**：服务器验证得再严密，只要响应头缺了，那层保护就交到了人手上。

基准是 **Spring Security 7.2.1**（2026-12-18）、Spring Boot 4.2.1 和 Spring Framework 7.1.1。7.2.0 随 Spring Boot 4.2.0 在 2026-11-20 发布，所以这次补丁主要是安全细节和文档修正。使用 `@EnableWebSecurity` 默认构造函数时，Spring Security 会自动写入七个响应头；而 CSP 需要结合应用的脚本构成来决定，**默认不添加**；CSRF 对不安全方法默认开启。如果不清楚这个差别，以为"默认值都会处理好"，结果就是最关键的 CSP 与跨源策略空着上了生产。

文章按六章展开：第 1 章给出响应头全局地图与默认值，第 2 章 CORS 与陷阱，第 3 章 CSP Level 3、`strict-dynamic` 与 Trusted Types，第 4 章 Fetch Metadata 与 CSRF 令牌双层防御，第 5 章 Cookie（`SameSite`、CHIPS）与 COOP/COEP/CORP 隔离，第 6 章 Spring Security 7 与 Nginx 实战配置及检查清单。令牌存储位置见 [JWT 认证与 Refresh Token Rotation](/zh/posts/jwt-refresh-token-design/)，登录流程中的 CSRF 见 [OAuth 2.0、OIDC 与 BFF](/zh/posts/oauth2-oidc-pkce-bff-design/)，防钓鱼登录见 [Passkeys 与 WebAuthn](/zh/posts/passkeys-webauthn-spring-security-design/)，缓存策略见 [HTTP 缓存与 CDN](/zh/posts/http-caching-cdn-design/)，TLS 终结点见 [TLS 1.3、mTLS 与 cert-manager](/zh/posts/tls-mtls-cert-manager-production-design/)，重叠的部分可以参考那些文章。

1. 浏览器安全模型与默认响应头全局图 — 威胁到响应头的映射、Spring Security 默认七项、响应头归属、重复与继承陷阱
2. CORS 实战与陷阱 — 简单请求与预检、精确匹配白名单、`Vary: Origin`、`PreFlightRequestHandler`
3. CSP Level 3 — `default-src` 盲区、`nonce` 加 `strict-dynamic`、Report-Only 分阶段上线、Trusted Types
4. CSRF 防御 — Fetch Metadata 四个请求头、Origin 校验、同步令牌与签名双提交、Spring Security 7 配置
5. Cookie 与跨源隔离 — `SameSite`、`__Host-`、CHIPS `Partitioned`、COOP/COEP/CORP
6. Spring Security 7 与 Nginx 实战配置及 12 项检查清单

## 1. 浏览器安全模型与默认响应头全局图

### 1.1 响应头是浏览器一侧的强制规则

服务器必须校验每一个请求，但仅靠校验挡不住所有攻击：用户的浏览器**以用户自己的会话**发出攻击者想要的请求（CSRF），其他源的脚本读取本不该读的响应（CORS），注入页面的脚本偷走 Cookie（XSS），或者别人把我们的页面嵌进他的页面（点击劫持）。安全响应头声明的是这些威胁中**浏览器能替我们执行的部分**。

逐个看，每个响应头限制的东西各不相同：

- **执行限制**：`Content-Security-Policy`（脚本、样式、图片、连接目标）、`require-trusted-types-for`（DOM 注入 sink）
- **读取限制**：`Access-Control-Allow-*` 系列（CORS）、`Cross-Origin-Resource-Policy`（拦截其他源的 no-cors 加载）
- **嵌入与窗口引用限制**：`X-Frame-Options`、`frame-ancestors`、`Cross-Origin-Opener-Policy`、`Cross-Origin-Embedder-Policy`
- **凭据发送限制**：`Set-Cookie` 的 `SameSite`、`Secure`、`__Host-`、`Partitioned`
- **传输保护**：`Strict-Transport-Security`
- **解析与泄露限制**：`X-Content-Type-Options: nosniff`（MIME 嗅探）、`Referrer-Policy`、`Permissions-Policy`（摄像头、定位、支付等功能限制）

### 1.2 从威胁到响应头——全局地图

```mermaid
flowchart TB
  subgraph S1["脚本执行"]
    A1["XSS · DOM 注入"] --> B1["CSP nonce · strict-dynamic<br/>Trusted Types"]
  end
  subgraph S2["请求伪造"]
    A2["CSRF"] --> B2["SameSite · Fetch Metadata<br/>CSRF 令牌"]
  end
  subgraph S3["源边界"]
    A3["iframe · 窗口引用<br/>跨源读取"] --> B3["frame-ancestors · COOP · CORP<br/>CORS 白名单"]
  end
  S1 --> Z["传输与响应：HTTPS · HSTS · nosniff<br/>Referrer-Policy · Permissions-Policy"]
  S2 --> Z
  S3 --> Z
```

左边三块分别落在不同章节，是有原因的。XSS 是**页面内代码执行**的问题，主力是 CSP；CSRF 是**Cookie 自动随请求发送**的问题，主力是 `SameSite`、Fetch Metadata 与令牌；源边界是**页面怎样与其他页面、窗口、服务器发生关系**的问题，由 COOP、COEP、CORP 和 CORS 负责。底下一行则是每种威胁都会叠加的一层通用防御。

### 1.3 Spring Security 7 默认写入的七个响应头

使用 `@EnableWebSecurity` 时，`HeadersConfigurer` 默认写入下列响应头。不用死记数值，只需改需要贴合应用的部分。

| 响应头 | Spring Security 7 默认值 | 说明 |
|---|---|---|
| `Cache-Control` | `no-cache, no-store, max-age=0, must-revalidate` | 禁止缓存已认证响应；静态资源由应用覆盖 |
| `Pragma` | `no-cache` | HTTP/1.0 兼容 |
| `Expires` | `0` | 与上两项配套 |
| `X-Content-Type-Options` | `nosniff` | 阻止 MIME 嗅探 |
| `Strict-Transport-Security` | `max-age=31536000 ; includeSubDomains` | **仅对 HTTPS（安全）请求添加** |
| `X-Frame-Options` | `DENY` | 阻止点击劫持 |
| `X-XSS-Protection` | `0` | 关闭旧式 XSS 审计器 |

有三点值得注意。第一，`X-XSS-Protection: 0` 不是"关掉保护"，而是因为浏览器内置的旧 XSS 审计器**本身会制造漏洞**，现代做法是把它关掉。第二，HSTS 只在请求被判定为安全连接时才写入；如果 TLS 在 Nginx 或 ALB 终结，应用需要信任 `X-Forwarded-Proto: https`（例如配置 `server.forward-headers-strategy=framework`），否则 HSTS 会悄悄消失。第三，CSP、Referrer-Policy、Permissions-Policy、COOP、COEP、CORP **没有默认值**，想用 `frame-ancestors` 给点击劫持再加一层，就必须自己开启。

### 1.4 每个响应头由谁负责

常见的故障是应用和 Nginx 用不同的值发送同一个响应头。**每个响应头只留一个归属方**是运维的基本功。

| 响应头 | 归属 | 原因 |
|---|---|---|
| `Content-Security-Policy` | 应用（Spring） | 每次请求变化的 nonce 必须和同一次请求的 HTML 一起生成 |
| CORS 系列 | 应用（Spring Security） | 与 API 的路径、方法定义一起管理 |
| `Set-Cookie` 属性 | 应用 | 会话 Cookie 的签发处 |
| `Cache-Control`（已认证） | 应用 | 只有应用知道响应性质 |
| `Strict-Transport-Security` | 边缘（Nginx/CDN） | TLS 终结点，所有响应用 `always` |
| `X-Content-Type-Options`、`Referrer-Policy`、`Permissions-Policy` | 边缘（覆盖静态与错误响应） | 所有响应统一生效 |
| `X-Frame-Options`、`Cross-Origin-*` | 应用或边缘任选其一 | 两边值不一致时浏览器可能取更严格的那个 |

### 1.5 响应头会叠加——重复与继承陷阱

- **CSP 出现两个头时取交集**。Nginx 与 Spring 各发一套不同的策略，浏览器必须同时满足；只要其中一套没有 nonce，所有内联脚本都会被拦。CSP 只能从一处发送。
- **Nginx 的 `add_header` 不会继承。** 当前块（`server` 或 `location`）里只要有一条 `add_header`，上层块的所有 `add_header` 就全部失效。用一个公共片段，只在单一层级 `include`。
- **错误响应需要 `add_header ... always`**，否则 4xx、5xx 响应里会丢掉 HSTS、nosniff。没有 `always`，一个 502 响应就只剩裸头。
- **反向代理之后**，应用写的 `X-Frame-Options` 和边缘写的值不同（`DENY` 对 `SAMEORIGIN`），各浏览器解释不一致。用 `proxy_hide_header` 去掉一边，只留一个归属方。

## 2. CORS 实战与陷阱

### 2.1 CORS 保护什么、不保护什么

CORS（Cross-Origin Resource Sharing）是服务器用响应头告诉浏览器：其他源的脚本能否读取它的响应。OWASP CORS Security Cheat Sheet 的第一句话就是关键——**CORS 不是访问控制**。浏览器只限制脚本读取响应；在服务器看来，即使没有返回任何 CORS 头，跨源请求**也已经被处理了**。

由此有两点推论：

1. CORS 防不住 CSRF。`<form method="post">` 或简单的 `fetch` 请求不经过预检就会发出，服务器照常处理，攻击者的脚本只是读不到响应而已。
2. 服务器必须默认"CORS 不存在"，对每个请求做认证与授权。`Origin` 请求头是浏览器脚本改不了的禁止头，但非浏览器客户端可以随便填。

### 2.2 简单请求与预检请求

```mermaid
flowchart TD
  A["浏览器请求<br/>携带 Origin 头"] --> Q1{"简单请求？<br/>方法 · 请求头 · Content-Type"}
  Q1 -->|"是：GET · form POST"| P1["无预检直接发送<br/>服务器先处理"]
  Q1 -->|"否"| O1["OPTIONS 预检<br/>实际请求挂起"]
  O1 --> Q2{"Origin 与白名单<br/>完全匹配？"}
  Q2 -->|"否"| X["不返回 Access-Control-Allow-*<br/>浏览器拦截"]
  Q2 -->|"是"| E["在 Allow-Origin 回显 Origin<br/>Vary: Origin · Max-Age"]
  E --> P1
  P1 --> Q3{"是否携带凭据？"}
  Q3 -->|"是"| R1["Allow-Credentials: true<br/>不可用通配符"]
  Q3 -->|"否"| R2["公开数据可用 *"]
  R1 --> S["服务器无论 CORS 与否<br/>都要认证与授权"]
  R2 --> S
```

简单请求指方法为 `GET`、`HEAD`、`POST`，请求头停留在 CORS 安全清单内（例如 `Accept`、`Content-Language`，或 `Content-Type` 为 `application/x-www-form-urlencoded`、`multipart/form-data`、`text/plain`），且读取响应不会触发副作用的请求。预检先用 `OPTIONS` 询问是否允许，允许后才发送真实请求。预检结果按 `Access-Control-Max-Age` 缓存。

### 2.3 Origin 校验——精确匹配就是一切

CORS 漏洞大多出在 `Origin` 校验那一行。把 OWASP 的建议整理成规则：

- 与**固定白名单精确比对**（scheme + host + port），只有匹配时才把该值写入 `Access-Control-Allow-Origin`。
- **绝不未经校验就回显请求的 `Origin`。** 再叠加 `Access-Control-Allow-Credentials: true`，任何网站都能读取已认证的响应。
- **不用前缀、后缀或宽松正则。** 用"以 `example.com` 结尾"判断会放过 `attackerexample.com`，用"以它开头"会放过 `example.com.attacker.net`。非要用正则，就转义点号并把两端锚定。
- **不放过 `null`。** 沙箱 iframe、`data:`、`file:` 文档都会发 `Origin: null`，而任何人都能造出这种文档。
- **只允许 HTTPS 源。** 允许 `http://` 源，等于让能向该源注入内容的网络攻击者读取你的响应。
- **不要信任整个子域名。** 被允许的源上一处 XSS 就等于拿到了读取你响应的权限。只列真正需要访问的源。

### 2.4 携带凭据的请求——禁通配符与 `Vary: Origin`

`Access-Control-Allow-Credentials: true` 让跨源脚本可以**读取**带 Cookie、TLS 客户端证书或 HTTP 认证的响应。此时浏览器会拒绝 `Access-Control-Allow-Origin: *`，服务器必须点名源；为了省事直接把请求的 `Origin` 原样回显，是最常见的高危错误。

- 凭据**只在确实需要的端点和源上开启**，公开 API 单独拆开。
- 无凭据时 `Access-Control-Allow-Origin: *` 对真正公开的数据没问题，但不要用于会随用户网络位置变化的响应。
- 只要 `Access-Control-Allow-Origin` 随请求 `Origin` 变化，就必须加 **`Vary: Origin`**。否则中间缓存会把 A 源的 CORS 头发给 B 源，形成缓存污染。
- 浏览器脚本默认能读的响应头只有少数几个，`X-Total-Count` 这类头必须写进 `Access-Control-Expose-Headers` 才能看到。

### 2.5 别把预检当授权

预检（`OPTIONS`）**不是授权环节**。它不应要求会话或客户端证书，更不能在预检里执行任何动作；授权发生在真实请求上。不过浏览器并不完全一致：Chromium 系会在预检里带上 TLS 客户端证书（Chromium issue 40089326），Firefox 在开启 `network.cors_preflight.allow_client_cert` 时也会这样。用 mTLS 的 API 要单独检查预检处理。

缓存时长也有浏览器上限：`Access-Control-Max-Age` 在 Chromium 最多 2 小时（7,200 秒），Firefox 最多 24 小时（86,400 秒），不带头时是 5 秒。改了策略却还是旧行为，多半是浏览器预检缓存。取值要短到策略能及时生效。

内部服务也不例外。`localhost` 或内网服务若用 `Access-Control-Allow-Origin: *` 应答，攻击者网站就能借用户浏览器去请求并读取响应。Local Network Access 之类的提案存在，但不要指望它：内部服务照样要认证，也别到处撒 CORS 头。

### 2.6 Spring Security 7 的 CORS 配置

Spring Security 的自动配置只在容器里存在 `UrlBasedCorsConfigurationSource` 这个 Bean 时才生效。`CorsConfigurer` 的查找顺序是 **`CorsFilter` Bean → `CorsConfigurationSource` Bean → Spring MVC 的 CORS 配置**。Bean 多于一个时无法选择，自动配置就不生效，因此要在每条过滤链上用 `.cors(...)` 明确指定。

```java
@Configuration
@EnableWebSecurity
public class CorsSecurityConfig {

  @Bean
  SecurityFilterChain apiChain(HttpSecurity http) throws Exception {
    http
      .securityMatcher("/api/**")
      .authorizeHttpRequests(auth -> auth
        .requestMatchers("/api/public/**").permitAll()
        .anyRequest().authenticated())
      .cors(cors -> cors.configurationSource(apiCorsSource()))
      .csrf(csrf -> csrf.disable()); // 仅适用于只使用 Bearer 令牌的无状态 API
    return http.build();
  }

  UrlBasedCorsConfigurationSource apiCorsSource() {
    CorsConfiguration configuration = new CorsConfiguration();
    configuration.setAllowedOrigins(List.of(
        "https://app.example.com",
        "https://admin.example.com"));
    configuration.setAllowedMethods(List.of("GET", "POST", "PUT", "PATCH", "DELETE"));
    configuration.setAllowedHeaders(List.of("Authorization", "Content-Type", "X-CSRF-TOKEN"));
    configuration.setExposedHeaders(List.of("X-Total-Count"));
    configuration.setAllowCredentials(true);
    configuration.setMaxAge(1800L); // 秒；Chromium 上限为 7,200 秒

    UrlBasedCorsConfigurationSource source = new UrlBasedCorsConfigurationSource();
    source.registerCorsConfiguration("/api/**", configuration);
    return source;
  }
}
```

Spring Framework 7 与 Spring Security 还提供 **`PreFlightRequestHandler` / `PreFlightRequestFilter`**，用于在 `CorsFilter` 之外处理预检。`CorsConfigurer` 为某条过滤链选中 `PreFlightRequestHandler` 时，会在 `CorsFilter` 之前注册 `PreFlightRequestFilter`。可以用 `.cors(cors -> cors.preFlightRequestHandler(handler))` 直接传入，或在 CORS 开启、该链既没有 `CorsConfigurationSource` 也没有 `CorsFilter` 时注册一个 `PreFlightRequestHandler` Bean。**在同一个 `CorsConfigurer` 上同时配置 `configurationSource` 和 `preFlightRequestHandler`，启动时就会报错。**

另外，`allowedOrigins` 只接受精确匹配。带着凭据确实需要模式时可以用 `allowedOriginPatterns`，但模式会放宽允许的源，必须和 `allowedOrigins` 一样窄。

### 2.7 CORS 陷阱表

| 陷阱 | 后果 | 对策 |
|---|---|---|
| 未经校验回显 `Origin` 且开启 `Allow-Credentials: true` | 任何网站都能读已认证响应 | 固定白名单精确匹配 |
| 后缀/正则宽松匹配 | `attackerexample.com` 通过 | 转义点号并锚定两端 |
| 允许 `Origin: null` | 被沙箱 iframe 滥用 | 拒绝 `null` |
| 漏了 `Vary: Origin` | 缓存把某源的 CORS 头发给别的源 | 动态 ACAO 时必须加 |
| 预检要求会话/证书 | 预检 401/403，浏览器报 CORS 错 | 预检不带认证放行 |
| `Max-Age` 过长 | 策略修改不生效 | 取短（几分钟到 30 分钟） |
| 内部服务允许 `*` | 经浏览器泄露内部 API 响应 | 必须认证，维护白名单 |
| 把 CORS 当 CSRF 防御 | form POST 照常被处理 | 应用第 4 章防御 |

## 3. CSP Level 3、strict-dynamic 与 Trusted Types

### 3.1 策略语法与默认值——`default-src` 管不到全部

CSP 是按指令列出允许来源的策略。`default-src` 是所有 fetch 指令的回退，但**不是全部**：`frame-ancestors`、`base-uri`、`form-action`、`sandbox`、`report-to` 不会继承 `default-src`，必须显式写出。

```http
Content-Security-Policy: default-src 'self';
  script-src 'self' 'nonce-{nonce}' 'strict-dynamic';
  style-src 'self';
  img-src 'self' data:;
  connect-src 'self' https://api.example.com;
  object-src 'none'; base-uri 'none'; form-action 'self';
  frame-ancestors 'none'; upgrade-insecure-requests;
  report-uri /csp-report; report-to csp-endpoint
```

- `object-src 'none'` 关闭 `<object>`、`<embed>` 等插件路径。对难以使用 `default-src 'none'` 的应用，至少开启这条指令是 CSP 最初的出发点。
- `base-uri 'none'` 阻止通过注入 `<base>` 把相对路径脚本指向别的域名。
- `frame-ancestors 'none'` 是 `X-Frame-Options: DENY` 的现代替代与补充；为了旧浏览器两者都发。
- `upgrade-insecure-requests` 会把页面里的 `http://` 资源改写为 HTTPS 再请求。

按 CSP Level 3 规范（W3C TR，2026-12-08）与 MDN 文档（2026-12-21 更新），现在的模型已不是"列一份主机清单"，而是一旦出现 `nonce`、`hash` 或 `strict-dynamic`，**主机来源列表会被忽略**，信任基础转移到"从策略中固定了值的脚本开始执行"。

### 3.2 `nonce` 与 `strict-dynamic`

`'nonce-<值>'` 是服务器为每次请求生成的随机数（至少 128 位），同时写进 `<script nonce="...">` 和策略。值每次请求都变，攻击者无法猜测后塞进脚本。

`'strict-dynamic'` 在此基础上加了**传递规则**：

- `script-src` 里只要有 `nonce` 或 `hash`，该策略中的主机来源（`https://cdn.example.com`、`'self'`）和 `'unsafe-inline'` 都会被**忽略**；为兼容旧浏览器留下的 `'self'` 在新浏览器里毫无作用。
- 带 nonce（或 hash 匹配）的脚本可以自由加载**非解析器插入的脚本**（用 `document.createElement('script')` 创建、设置 `src` 后挂到 DOM 上），信任还会继续传给这些脚本再加载的脚本。
- 反之，`document.write('<script src=...>')` 这种由解析器插入的脚本，没有 nonce 就会被拦。用 `document.write` 注入脚本的老式加载器是第一个踩坑点。
- 内联事件处理器（`onclick="..."`）不能用 nonce 放行；迁移到 `addEventListener` 是前提。

例如 Next.js、Webpack 这类由引导脚本动态加载 chunk 的 SPA，标准做法是只给引导 `<script>` 加 nonce，其余交给 `strict-dynamic` 传递。

### 3.3 先用 Report-Only 分阶段上线

一次性强制 CSP 必然会把页面打坏。`Content-Security-Policy-Report-Only` **只报告不拦截**，可以先把现有页面会触犯哪些指令摸清楚。

```mermaid
flowchart TD
  A["盘点内联脚本 · eval ·<br/>事件处理器"] --> B["Report-Only + Reporting-Endpoints<br/>收集违规报告"]
  B --> C{"所有页面都清理完了？"}
  C -->|"否：修复后重新收集"| B
  C -->|"是"| D["每个请求生成 nonce<br/>切换到 strict-dynamic"]
  D --> E["启用策略：default-src 'self'<br/>object-src 'none' · base-uri 'none'"]
  E --> F["启用 Trusted Types<br/>require-trusted-types-for 'script'"]
```

报告走两条路：新浏览器使用 `Reporting-Endpoints: csp-endpoint="/csp-report"` 加 `report-to csp-endpoint`，请求体是 `type: "csp-violation"` 对象的**数组**；`report-uri` 是给旧浏览器保留的旧格式（`{"csp-report": {...}}`）。按 MDN 的说明，策略里同时存在两个指令时，支持 `report-to` 的浏览器会**忽略** `report-uri`，所以两个都写，收集端两种格式都收。报告端点要限制请求体大小（例如 64KB），并把用户输入的 URL 做掩码，避免原样进日志。

Report-Only 阶段按 `directive`、`blocked-uri`、`document-uri` 汇总违规。违规归零或只剩允许的外部脚本时，再把策略切到强制，同时保留 `report-to` 以捕捉回归。

### 3.4 Trusted Types——锁住 DOM sink

CSP 管的是"脚本从哪来"，而 XSS 的另一半来自**已经在运行的代码把字符串塞进 `innerHTML`**。Trusted Types 要求在危险的 DOM 注入点（sink）只接受**带类型的值**。

```http
Content-Security-Policy: require-trusted-types-for 'script'; trusted-types default dompurify
```

```javascript
// 只能创建白名单里的策略名；未净化的字符串到不了 sink。
const policy = trustedTypes.createPolicy('dompurify', {
  createHTML: (input) => DOMPurify.sanitize(input, { RETURN_TRUSTED_TYPE: true }),
});

container.innerHTML = policy.createHTML(userInput); // 通过
container.innerHTML = userInput;                     // TypeError，被拦截
```

- 用 `trusted-types` 限定可创建的策略名，第三方库自己创建的策略名（如 `default`）也要列出。
- 也可以走浏览器内置的净化器（如 `Element.setHTML()`）。无论哪条路，目的都是**把字符串净化收拢到一处**。
- 已有库直接往 `innerHTML` 写字符串时，先用 Report-Only（`require-trusted-types-for 'script'` 加 `Content-Security-Policy-Report-Only`）看哪些 sink 被触发。

### 3.5 在 Spring 与 Nginx 上挂 CSP

静态策略用 Spring Security DSL 就够了：

```java
http.headers(headers -> headers
    .contentSecurityPolicy(csp -> csp
        .policyDirectives("default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        .reportOnly())); // 分阶段上线期间用 Report-Only
```

nonce 每次请求都变，无法写进固定的 `policyDirectives`。最简单的结构是一个 nonce 过滤器，并让它成为**唯一的** CSP 写入方，避免和 Spring Security 的 CSP 头重叠。

```java
public final class CspNonceFilter extends OncePerRequestFilter {

  private static final SecureRandom RANDOM = new SecureRandom();

  @Override
  protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
      FilterChain chain) throws ServletException, IOException {
    byte[] bytes = new byte[16];
    RANDOM.nextBytes(bytes);
    String nonce = Base64.getEncoder().encodeToString(bytes);

    request.setAttribute("cspNonce", nonce); // 模板里写 <script nonce="${cspNonce}">
    response.setHeader("Content-Security-Policy",
        "default-src 'self'; script-src 'self' 'nonce-" + nonce + "' 'strict-dynamic'; "
        + "style-src 'self'; object-src 'none'; base-uri 'none'; "
        + "frame-ancestors 'none'; report-to csp-endpoint; report-uri /csp-report");
    response.setHeader("Reporting-Endpoints", "csp-endpoint=\"/csp-report\"");
    chain.doFilter(request, response);
  }
}
```

过滤器注册用 `http.addFilterBefore(new CspNonceFilter(), HeaderWriterFilter.class)`，放在安全过滤链写入响应头之前，并在这个应用里关掉 `headers.contentSecurityPolicy(...)`（或只保留一个写入方）。不要在 Nginx 里再用 `add_header` 加一条 CSP：两条策略取交集，没有 nonce 的那条会让 nonce 策略失效。

### 3.6 CSP 陷阱表

| 陷阱 | 现象 | 对策 |
|---|---|---|
| 只留 `'self'` | 动态加载 chunk 被拦 | nonce 加 `strict-dynamic` |
| 内联 `onclick` | 只剩违规报告 | 迁移到 `addEventListener` |
| 漏了 `frame-ancestors` | `default-src` 管不到 | 显式写出指令 |
| `style-src` 同时有 nonce 和 `'unsafe-inline'` | `'unsafe-inline'` 被忽略，内联样式被拦 | 清理内联样式或用 hash |
| `document.write` 加载器 | 解析器插入脚本被拦 | 改用基于 DOM API 的加载器 |
| 只用 `report-uri` | 新浏览器报告缺失、格式混乱 | `report-to` 与 `report-uri` 并存 |
| Nginx 与应用双重 CSP | 交集导致拦截 | 单一归属方 |
| `eval` / `new Function` | 被拦 | 检查构建与库配置 |

## 4. CSRF 防御：Fetch Metadata 与令牌双层

### 4.1 CSRF 为什么还活着——`SameSite` 挡不住的部分

CSRF 是攻击者网站**让用户浏览器向用户已登录的站点发送状态变更请求**。浏览器会自动附带 Cookie，只要服务器无法证明请求确实出于用户意图，请求看起来就是合法的。

`SameSite=Lax` 有帮助但不万能：

- 来自同一站点（兄弟子域名）的请求不受 `SameSite` 限制。`auth.example.com` 和 `app.example.com` 属于 same-site。
- 顶层 GET 导航在 `Lax` 下也会带 Cookie。只要有一个会改状态的 GET，就会直接被利用。
- **未显式指定**属性的 Cookie 在现代浏览器里按 `Lax` 处理，但 Chromium 系在 `Set-Cookie` 之后**两分钟内**仍会在顶层跨站 POST 里发送它（"Lax-allowing-unsafe" 例外）。登录后两分钟内的 CSRF 直接溜过去。

所以 OWASP 推荐分层策略：以令牌（含 Fetch Metadata）为第一道，`SameSite`、Origin 校验、自定义头作为纵深防御。

### 4.2 Fetch Metadata 四个请求头与服务端策略

Fetch Metadata 是浏览器给每个请求加的一组**禁止请求头**（脚本改不了）。

| 请求头 | 取值 | 含义 |
|---|---|---|
| `Sec-Fetch-Site` | `same-origin` / `same-site` / `cross-site` / `none` | 发起方与目标的关系；`none` 是地址栏输入这类用户直接发起的请求 |
| `Sec-Fetch-Mode` | `navigate` / `cors` / `no-cors` / `same-origin` | 请求类型 |
| `Sec-Fetch-Dest` | `document` / `script` / `image` / `empty` 等 | 获取的资源类型 |
| `Sec-Fetch-User` | `?1` | 是否由用户激活（点击等）发起 |

- 2023 年 3 月以后主流浏览器都支持（MDN Baseline "Widely available"，Can I use 显示全球使用率 96.9%）。
- **只发往潜在可信的 URL（HTTPS、WSS、`localhost`）**。纯 HTTP 的内网段或 HTTP 开发服务器根本收不到。
- 中间代理、网关可能剥掉它们，所以必须准备**请求头缺失时的回退**。

服务端策略这样定：

1. **不安全方法（`POST`、`PUT`、`PATCH`、`DELETE`）且 `Sec-Fetch-Site: cross-site` → 403。** 攻击者用非浏览器客户端可以伪造请求头，但那种客户端没有用户的 Cookie，伪造毫无意义。
2. **`same-site` 按是否信任兄弟子域名保守处理。** 没有可信的兄弟域名就按 cross-site 同样 403；有的话检查 `Origin` 是否在该列表内。
3. **`same-origin`、`none` 放行**，但保留 CSRF 令牌校验（纵深防御）。如果是无状态的状态变更 API，认证只用 `Authorization: Bearer`，CSRF 根本不成立，也就不需要这个过滤器。
4. **安全方法（含 GET）的顶层导航放行**，永远不造会改状态的 GET。
5. **请求头缺失**时回退到 `Origin`（或 `Referer`）校验加 CSRF 令牌。

### 4.3 `Origin`、`Referer` 校验

这是 `Sec-Fetch-Site` 缺失时的回退，也是一层加固。把不安全方法的 `Origin` 头与允许源列表做精确比较。没有 `Origin` 时比较 `Referer` 的源部分；由于 `Referer` 可能被策略清空，**没有就拒绝（fail-closed）**。`Origin: null` 同样拒绝。Origin 校验对浏览器之外的客户端无效，只看作 Cookie 型浏览器请求的防御。

### 4.4 令牌——同步令牌与签名双提交

- **同步令牌模式**：服务器把令牌存在会话里，页面通过表单隐藏字段或 `X-CSRF-TOKEN` 请求头回传比较。按会话签发，登录时重新生成。不要把令牌放进 GET URL、`Referer` 或日志。
- **签名双提交 Cookie**：难以维护服务端状态时，把令牌与依赖会话的值（会话 ID、JWT 的 `jti` 等）绑定，用 HMAC-SHA-256 签名，同时放进 Cookie 和请求头/参数，服务器**两边都校验**。OWASP 已把不签名的朴素双提交标为"不推荐"——子域名或 HTTP Cookie 注入可以伪造它。
- 给 Cookie 加上 `Secure` 和 `__Host-` 前缀，并且**绝不只凭 Cookie 值放行**——一定要与通过请求头或表单参数提交的值比对。

Spring Security 的默认行为：

- 不安全方法默认受保护（`CsrfFilter`）。默认存储是 `HttpSessionCsrfTokenRepository`；Cookie 型 SPA 用 `CookieCsrfTokenRepository.withHttpOnlyFalse()`，Cookie 名为 `XSRF-TOKEN`，读取请求头 `X-XSRF-TOKEN` 或参数 `_csrf`。
- `CsrfToken` 默认**延迟加载**：既不是不安全方法、也不渲染令牌的请求不会加载会话。
- 令牌掩码默认由 **`XorCsrfTokenRequestAttributeHandler`** 负责。每次请求混入随机掩码（值随请求变化），防御基于响应长度的 BREACH 攻击；解析时从请求头 `X-CSRF-TOKEN` / `X-XSRF-TOKEN` 或参数 `_csrf` 解码后与存储的令牌比较。
- 要关闭 BREACH 保护可以用 `CsrfTokenRequestAttributeHandler`，但基本没有理由关掉默认值。
- SPA 使用 Cookie 存储时有一个注意点：JS 只能看到 Cookie 里的**明文令牌**，看不到掩码后的值。因此响应导出要用 XOR 处理器，从请求解析要用明文处理器——这就是自定义 `CsrfTokenRequestHandler` 的由来。

### 4.5 Fetch Metadata 与令牌叠加的过滤流程

```mermaid
flowchart TD
  A["状态变更请求<br/>POST · PUT · PATCH · DELETE"] --> B{"存在 Sec-Fetch-Site<br/>请求头？"}
  B -->|"缺失：被移除或旧浏览器"| O{"Origin 或 Referer<br/>与允许源匹配？"}
  B -->|"cross-site"| X["403 拒绝"]
  B -->|"same-site"| S{"兄弟子域名<br/>在信任列表中？"}
  B -->|"same-origin · none"| T{"CSRF 令牌<br/>匹配？"}
  S -->|"否"| X
  S -->|"是"| T
  O -->|"否 · 缺失"| X
  O -->|"是"| T
  T -->|"否"| X
  T -->|"是"| OK["进入控制器"]
```

### 4.6 Spring Security 7 的 CSRF 配置与 Fetch Metadata 过滤器

Spring Security 没有内置的 Fetch Metadata 过滤器，在 `CsrfFilter` 前面放一个很小的过滤器即可。**不要关掉令牌校验（`CsrfFilter`）。**

```java
public final class FetchMetadataFilter extends OncePerRequestFilter {

  private static final Set<String> SAFE_METHODS = Set.of("GET", "HEAD", "OPTIONS", "TRACE");

  private final Set<String> trustedOrigins; // 包含可信兄弟子域名的允许源

  public FetchMetadataFilter(Set<String> trustedOrigins) {
    this.trustedOrigins = trustedOrigins;
  }

  @Override
  protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
      FilterChain chain) throws ServletException, IOException {
    if (SAFE_METHODS.contains(request.getMethod()) || isAllowed(request)) {
      chain.doFilter(request, response);
      return;
    }
    response.sendError(HttpStatus.FORBIDDEN.value(), "cross-site request blocked");
  }

  private boolean isAllowed(HttpServletRequest request) {
    String site = request.getHeader("Sec-Fetch-Site");
    if (site == null) {
      return originMatches(request);          // 旧浏览器或代理剥离请求头时的回退
    }
    return switch (site) {
      case "same-origin", "none" -> true;     // 令牌校验由 CsrfFilter 接着做
      case "same-site" -> originMatches(request);
      default -> false;                       // cross-site
    };
  }

  private boolean originMatches(HttpServletRequest request) {
    String origin = request.getHeader("Origin");
    if (origin == null) {
      String referer = request.getHeader("Referer");
      return referer != null && trustedOrigins.stream().anyMatch(referer::startsWith);
    }
    return trustedOrigins.contains(origin);
  }
}
```

对 `Referer` 用 `startsWith` 会让 `https://app.example.com.evil.com` 通过，真实代码里应先用 `URI.create(referer)` 取出 origin（`scheme://host:port`）再精确比较。`same-origin`、`none` 放行后由 `CsrfFilter` 校验令牌；`same-site` 只在 `Origin` 位于信任列表时放行，然后同样校验令牌。

```java
@Bean
SecurityFilterChain webChain(HttpSecurity http) throws Exception {
  http
    .authorizeHttpRequests(auth -> auth.anyRequest().authenticated())
    .csrf(csrf -> csrf
        .csrfTokenRepository(CookieCsrfTokenRepository.withHttpOnlyFalse())
        .csrfTokenRequestHandler(new SpaCsrfTokenRequestHandler()))
    .addFilterBefore(new FetchMetadataFilter(Set.of(
        "https://app.example.com", "https://auth.example.com")), CsrfFilter.class)
    .headers(headers -> headers.frameOptions(frame -> frame.sameOrigin()));
  return http.build();
}

/** 响应导出用 XOR（防 BREACH），请求头传入时按明文解析。 */
final class SpaCsrfTokenRequestHandler implements CsrfTokenRequestHandler {

  private final CsrfTokenRequestHandler plain = new CsrfTokenRequestAttributeHandler();
  private final CsrfTokenRequestHandler xor = new XorCsrfTokenRequestAttributeHandler();

  @Override
  public void handle(HttpServletRequest request, HttpServletResponse response,
      Supplier<CsrfToken> csrfToken) {
    this.xor.handle(request, response, csrfToken);
    csrfToken.get(); // 立即加载延迟令牌，把 Cookie 写出去
  }

  @Override
  public String resolveCsrfTokenValue(HttpServletRequest request, CsrfToken csrfToken) {
    String headerValue = request.getHeader(csrfToken.getHeaderName());
    return (StringUtils.hasText(headerValue) ? this.plain : this.xor)
        .resolveCsrfTokenValue(request, csrfToken);
  }
}
```

### 4.7 CSRF 陷阱表

| 陷阱 | 后果 | 对策 |
|---|---|---|
| 会改状态的 GET | 绕过 `SameSite=Lax` 与 CSRF 令牌 | 状态变更只用不安全方法 |
| 对整个 SPA 调 `csrf().disable()` | Cookie 会话认证暴露给 CSRF | 只对无状态 Bearer API 关闭 |
| 未指定 `SameSite` | Chromium 的两分钟 Lax-allowing-unsafe 窗口 | 始终显式指定 |
| JS 把 `XSRF-TOKEN` Cookie 抄进请求头却用 XOR 处理器 | 令牌不匹配 403 | `SpaCsrfTokenRequestHandler` |
| 把所有兄弟子域名都当 same-site 信任 | 子域名 XSS 变成 CSRF | `Origin` 白名单加令牌 |
| 代理剥掉 `Sec-Fetch-*` | 没有请求头，策略失效 | `Origin` 加令牌回退 |
| 登录表单没有 CSRF | 登录 CSRF（会话固定） | `login` 请求也要令牌 |
| 把 CSRF 令牌放进 URL | 经 `Referer` 与日志泄露 | 只用请求头或隐藏字段 |

## 5. Cookie（SameSite、CHIPS）与 COOP、COEP、CORP 隔离

### 5.1 Cookie 属性一页看完

| 属性 | 取值 | 规则 |
|---|---|---|
| `Secure` | — | 只在 HTTPS 发送；`SameSite=None` 时必须 |
| `HttpOnly` | — | JS 的 `document.cookie` 看不到；会话与 CSRF Cookie 的默认 |
| `SameSite` | `Strict` / `Lax` / `None` | `None` 必须配 `Secure`；始终显式写 |
| `Path` | `/` | 带 `__Host-` 前缀时必须为 `/` |
| `Domain` | 省略 | 指定后所有子域名共享；会话 Cookie 应**省略** |
| `Max-Age` / `Expires` | 秒 / 日期 | 会话 Cookie 省略 |
| `Partitioned` | — | CHIPS；以主机加顶层站点双重键值；必须 `Secure` |
| 前缀 | `__Host-` | `Secure` + `Path=/` + 不含 `Domain`，最强的范围限制 |
| 前缀 | `__Secure-` | 必须 `Secure` |

省略 `Domain` 得到的是主机专属（host-only）Cookie，子域名再种同名 Cookie 也不会混。因此会话 Cookie 的常规写法是 `__Host-session=...; Path=/; Secure; HttpOnly; SameSite=Lax`，不带 `Domain`。Spring Boot 里显式写 `server.servlet.session.cookie.secure=true`、`http-only=true`、`same-site=lax`（或 `strict`）。交给默认值会让 `SameSite` 为空，变成依赖浏览器默认行为（包括 Chromium 的两分钟例外）。

### 5.2 `SameSite` 的缝隙

- **`Strict`** 只在 same-site 请求上发送 Cookie。从外部链接进入的顶层导航不带 Cookie，用户看起来像没登录，所以只用在这类敏感路径（支付、账户设置），或者另设短时重新进入链接。
- **`Lax`** 在 same-site 加顶层 GET 导航时发送 Cookie，是普通 Web 应用的默认值。
- **`None`** 在跨站请求上也发送，必须配 `Secure`，只用于第三方组件与嵌入。由于浏览器追踪限制，`SameSite=None` Cookie 常常在第三方 iframe 里消失，嵌入用的会话要一并考虑 CHIPS 的 `Partitioned`。
- **未指定**在现代浏览器里按 `Lax` 处理，但 Chromium 系在 `Set-Cookie` 之后**两分钟**内仍会在顶层跨站 POST 里发送 Cookie。"默认是 Lax 所以安全"并不成立。

### 5.3 CHIPS `Partitioned` Cookie

CHIPS（Cookies Having Independent Partitioned State）用**主机加顶层站点**的双重键值保存 Cookie。`https://widget.example` 在 `https://shop-a.example` 页面里的 iframe 中设置的 Cookie 只存在 `(widget.example, shop-a.example)` 之下；同一个组件嵌入 `https://shop-b.example` 时看到的是另一个分区。它在阻止跨站追踪的同时保留了嵌入组件的状态。

```http
Set-Cookie: widget_session=abc123; Secure; HttpOnly; SameSite=None; Path=/; Partitioned
```

- `Partitioned` **必须配 `Secure`**；从跨站 iframe 使用时应一并加 `SameSite=None`。
- MDN 标记为 Baseline（2025 年 12 月）。顶层文档也能设置，但它的意图是保持第三方嵌入状态。
- 分区彼此独立：同一个用户在站点 A 和站点 B 各有一套登录状态。"在嵌入组件里登录一次就全站通行"的设计不成立。
- 从 CSRF 看，跨站嵌入依然可能带 Cookie，所以第 4 章的令牌与 Fetch Metadata 防御要原样保留。

### 5.4 COOP、COEP、CORP 与跨源隔离

| 响应头 | 取值 | 效果 |
|---|---|---|
| `Cross-Origin-Opener-Policy` | `unsafe-none`（默认） | 不切分窗口引用 |
| | `same-origin` | 只有同源文档共享浏览上下文组（BCG）；切断 `window.opener` 引用 |
| | `same-origin-allow-popups` | 同源共享，但允许用 `window.open()` 打开的跨源弹窗（`unsafe-none`）留在同一 BCG |
| | `noopener-allow-popups` | 即使同源也切断打开者与被打开文档的引用 |
| `Cross-Origin-Embedder-Policy` | `unsafe-none`（默认） | 无限制 |
| | `require-corp` | 页面加载的所有跨源资源都必须带 CORP 或支持 CORS |
| | `credentialless` | 以无凭据的跨源请求放行（有条件） |
| `Cross-Origin-Resource-Policy` | `same-origin` / `same-site` / `cross-origin` | 其他源文档能否通过 `<img>`、`<script>` 等加载此响应 |

- **COOP 切断窗口引用，用来防 XS-Leak**（借跨源窗口句柄推断状态）。`same-origin` 同时切断 `window.opener` 和 `window.open` 打开文档的引用。如果 OAuth 或支付弹窗要靠 `window.opener.postMessage` 回传结果，`same-origin` 会让消息断掉，此时用 **`same-origin-allow-popups`**。这与 [OAuth 2.0、OIDC 与 BFF](/zh/posts/oauth2-oidc-pkce-bff-design/) 的重定向流程有交集。
- **跨源隔离（cross-origin isolated）** 由 `COOP: same-origin` 加 `COEP: require-corp`（或 `credentialless`）开启，`Permissions-Policy: cross-origin-isolated=(self)` 白名单（默认 `self`）控制暴露。只有这种状态下才能使用 `SharedArrayBuffer` 与高精度 `Performance.now()`（解除精度限制）。[分布式 ID](/zh/posts/distributed-id-uuidv7-tsid-snowflake-design/) 里讲的 UUID v7、TSID 生成器在浏览器里运行与此无关，但依赖 `SharedArrayBuffer` 的 WASM、音频、视频编辑器都以这个组合为前提。
- **`COEP: require-corp` 很容易把页面弄坏。** 跨源 CDN 的图片、字体、脚本如果不发 `Cross-Origin-Resource-Policy: cross-origin` 或不开放 CORS，就会被拦。因此只对需要隔离的路径（例如 `/editor/`）开启，并按顺序先给该路径用到的 CDN 资源加 CORP。
- **CORP 拦的是 `no-cors` 加载本身。** `same-origin` 下其他源的 `<img>`、`<script>` 读不到该响应；CORS 允许的 fetch 不受影响。API 响应用 `same-origin`，公开 CDN 资源用 `cross-origin`。

### 5.5 上线顺序与陷阱

1. `nosniff`、`X-Frame-Options`、`Referrer-Policy`、`HSTS` → 不会弄坏任何东西，先上。
2. 整理 CORS 白名单并加 `Vary: Origin` → 观察浏览器控制台错误。
3. CSP Report-Only → 汇总违规 → 用 nonce 加 `strict-dynamic` 强制。
4. `COOP: same-origin-allow-popups` → 检查 OAuth 与支付弹窗。
5. `CORP` → 只有必须跨源嵌入的响应才用 `cross-origin`。
6. `COEP: require-corp` → 只对需要的路径，先确认资源 CORP。

## 6. Spring Security 7 与 Nginx 实战配置及检查清单

### 6.1 一屏配置示例——`SecurityFilterChain`

```java
@Configuration
@EnableWebSecurity
public class SecurityConfig {

  @Bean
  SecurityFilterChain web(HttpSecurity http) throws Exception {
    http
      .authorizeHttpRequests(auth -> auth
        .requestMatchers("/css/**", "/js/**", "/img/**").permitAll()
        .anyRequest().authenticated())
      .cors(cors -> cors.configurationSource(corsConfigurationSource()))
      .csrf(csrf -> csrf
        .csrfTokenRepository(CookieCsrfTokenRepository.withHttpOnlyFalse())
        .csrfTokenRequestHandler(new SpaCsrfTokenRequestHandler()))
      .addFilterBefore(new FetchMetadataFilter(Set.of("https://app.example.com")),
        CsrfFilter.class)
      .headers(headers -> headers
        .contentSecurityPolicy(csp -> csp
          .policyDirectives("default-src 'self'; script-src 'self'; style-src 'self'; "
              + "img-src 'self' data:; connect-src 'self'; object-src 'none'; "
              + "base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
          .reportOnly())                    // 第 3 章分阶段上线期间用 Report-Only
        .frameOptions(frame -> frame.sameOrigin())
        .httpStrictTransportSecurity(hsts -> hsts
          .includeSubDomains(true)
          .preload(false)
          .maxAgeInSeconds(63072000))       // 2 年；所有子域名都启用 HTTPS 时才开 preload
        .referrerPolicy(ref -> ref.policy(
          ReferrerPolicyHeaderWriter.ReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN))
        .permissionsPolicy(perms -> perms
          .policy("camera=(), microphone=(), geolocation=(), payment=()"))
        .crossOriginOpenerPolicy(coop -> coop.policy(
          CrossOriginOpenerPolicyHeaderWriter.CrossOriginOpenerPolicy.SAME_ORIGIN_ALLOW_POPUPS))
        .crossOriginResourcePolicy(corp -> corp.policy(
          CrossOriginResourcePolicyHeaderWriter.CrossOriginResourcePolicy.SAME_ORIGIN)));
    return http.build();
  }

  UrlBasedCorsConfigurationSource corsConfigurationSource() {
    CorsConfiguration config = new CorsConfiguration();
    config.setAllowedOrigins(List.of("https://app.example.com"));
    config.setAllowedMethods(List.of("GET", "POST", "PUT", "PATCH", "DELETE"));
    config.setAllowedHeaders(List.of("Content-Type", "X-CSRF-TOKEN"));
    config.setAllowCredentials(true);
    config.setMaxAge(1800L);
    UrlBasedCorsConfigurationSource source = new UrlBasedCorsConfigurationSource();
    source.registerCorsConfiguration("/api/**", config);
    return source;
  }
}
```

这里故意没有写 `crossOriginEmbedderPolicy`。`require-corp` 会因为跨源资源缺少 CORP 而弄坏页面，所以只在需要 `SharedArrayBuffer` 的路径上单独开启。

### 6.2 `application.yml`——代理后面的 HSTS 与会话 Cookie

```yaml
server:
  forward-headers-strategy: framework   # 信任 X-Forwarded-Proto，让 request.isSecure() 为 true
  servlet:
    session:
      cookie:
        name: __Host-SESSION
        secure: true
        http-only: true
        same-site: lax                  # 不要交给浏览器默认值，显式指定
        path: /
        # domain 留空（__Host- 前缀要求不写 Domain）
```

漏掉 `forward-headers-strategy` 后，TLS 在代理终结，应用会把 `request.isSecure()` 判成 false：Spring Security 不再写 HSTS，`Secure` Cookie 配置和重定向 URL 生成也会走样。这部分要和 [TLS 1.3、mTLS 与 cert-manager](/zh/posts/tls-mtls-cert-manager-production-design/) 里的代理配置一起检查。

### 6.3 Nginx 响应头配置

```nginx
# /etc/nginx/snippets/security-headers.conf
# 注意：当前块只要定义了任何 add_header，就不会继承上层块的 add_header。
add_header Strict-Transport-Security "max-age=63072000; includeSubDomains" always;
add_header X-Content-Type-Options "nosniff" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;

server {
    listen 443 ssl;
    http2 on;
    server_name api.example.com;
    server_tokens off;

    # 隐藏应用发来的同名头，避免重复（仅限边缘归属的响应头）
    proxy_hide_header X-Content-Type-Options;
    proxy_hide_header X-Frame-Options;

    location / {
        include /etc/nginx/snippets/security-headers.conf;
        proxy_pass http://app:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}

server {
    listen 80;
    server_name api.example.com;
    return 301 https://$host$request_uri;
}
```

- HSTS 只放在 HTTPS 的 server 块里；浏览器会忽略明文 HTTP 上的 HSTS。
- 不加 `always`，4xx、5xx 响应就丢了这些头。
- CSP 由应用连 nonce 一起生成，Nginx 不再加 `Content-Security-Policy`。
- 只有纯静态站点、没有应用时，才由 Nginx 直接写 CSP；此时 `default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'` 就够。
- 在 CDN 后面时，还要确认 CDN 不会覆盖响应头；[Kubernetes Gateway API](/zh/posts/kubernetes-gateway-api-design/) 的 HTTPRoute filter 那样在网关层又动一次头的层也可能夹在中间。

### 6.4 上线顺序与验证命令

```bash
# 一眼看响应头（跟随重定向）
curl -sSIL https://api.example.com/ | grep -iE '^(HTTP/|content-security|strict-transport|x-frame|x-content-type|referrer-policy|permissions-policy|cross-origin)'

# 预检能否不带认证通过
curl -sS -i -X OPTIONS https://api.example.com/api/orders \
  -H 'Origin: https://app.example.com' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type,x-csrf-token'

# 跨站状态变更请求是否被拦（在浏览器里复现）
# DevTools 控制台: fetch('https://api.example.com/api/orders', {method:'POST', credentials:'include', mode:'no-cors'})
```

- 确认响应带 `Vary: Origin`，预检响应里的 `Access-Control-Allow-Origin` 与 `Access-Control-Allow-Credentials` 是精确的源值。
- CSP 违规在浏览器控制台和 `/csp-report` 收集端两边都要看。
- 上线后与其比安全响应头评分工具的分数，不如**拿自己的策略表逐行对照响应**。

### 6.5 12 项实践检查清单

1. 定好威胁模型与响应头**归属方**（应用还是边缘），消除重复响应头。
2. 保留 Spring Security 默认七个响应头，只有静态资源覆盖 `Cache-Control`。
3. TLS 代理后面用 `server.forward-headers-strategy=framework` 保证 HSTS 不丢。
4. HSTS 的 `max-age` 至少一年并加 `includeSubDomains`；所有子域名都是 HTTPS 才开 `preload`。
5. CORS 用固定白名单精确匹配并加 `Vary: Origin`，禁止回显、`null` 与宽松模式。
6. 携带凭据的请求绝不用 `*`；用 `allowedOriginPatterns` 时要和 `allowedOrigins` 一样窄。
7. CSP 先用 Report-Only 收集违规，再用 `nonce` 加 `strict-dynamic` 强制。
8. CSP 显式写明 `object-src 'none'`、`base-uri 'none'`、`frame-ancestors 'none'`。
9. 状态变更请求叠加 Fetch Metadata 拦截、`Origin` 回退与 CSRF 令牌；Cookie 会话不关 `csrf`。
10. Cookie 显式设置 `Secure; HttpOnly; SameSite`，会话用 `__Host-` 前缀，跨站嵌入用 `Partitioned`。
11. COOP 按弹窗流程取 `same-origin-allow-popups`，COEP 只给需要的路径，CORP 按响应指定。
12. 把响应头回归检查（curl 或脚本）与 CSP 报告告警纳入 CI 与监控。

### 6.6 结语

安全响应头不是一次性配置，而是随着应用成长要不断回看的契约。上新的 CDN，CSP 的 `connect-src` 和 CORP 就得跟上；加 OAuth 弹窗，COOP 的值要变；迁到 SPA，CSRF 令牌处理器就变成了必需品。所以顺序始终一样——**威胁模型 → 响应头归属 → Report-Only 观测 → 强制 → 回归检查**。[Webhook 签名验证](/zh/posts/webhook-design/)、[HTTP 缓存](/zh/posts/http-caching-cdn-design/)、[错误响应的 Problem Details](/zh/posts/spring-boot-error-handling-problem-details/) 这些与本文响应头相互咬合的话题，在各自的文章里接着讲。
