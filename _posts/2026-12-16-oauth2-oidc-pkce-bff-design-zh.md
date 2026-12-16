---
layout: post
title: "OAuth 2.0与OIDC实战设计：PKCE、state·nonce·iss防护、BFF模式与Spring Security 7"
summary: "接入社交登录的第二天，客服收到“我的账户里能看到别人的订单”。本文梳理 OAuth 2.1 的默认值变化、PKCE、针对四类攻击的四层防护、RFC 10017 的 BFF 模式与 CSRF 陷阱，以及 Spring Security 7 的默认值。"
image: /img/og/oauth2-oidc-pkce-bff-design-zh.png
image_alt: "OAuth 2.0与OIDC实战设计：PKCE、state·nonce·iss防护、BFF模式与Spring Security 7"
category: 开发
lang: zh
ref: oauth2-oidc-pkce-bff-design
permalink: /zh/posts/oauth2-oidc-pkce-bff-design/
---

<dl class="facts">
  <div><dt>PKCE</dt><dd>S256</dd></div>
  <div><dt>verifier</dt><dd class="long">43~128</dd></div>
  <div><dt>防护</dt><dd>4<small>层</small></dd></div>
  <div><dt>Cookie</dt><dd class="long">__Host-</dd></div>
</dl>

## “我的账户里能看到别人的订单”

接入 Google 登录的第二天，客服转来一条反馈：“登录之后看到了别人的订单记录。”会话是正常的，令牌是正常的，日志里也没有报错。真实情况是：用户**以攻击者的身份登录了**。

问题出在 `state` 参数。回调里只取出 `code` 去换令牌，`state` 既没有发送也没有校验。攻击者在自己的浏览器里发起登录拿到 `code`，再让受害者加载它；受害者的浏览器把那个码换成令牌，于是登录成了攻击者的账户。受害者下的单全都记在攻击者账上。这就是 OWASP 所说的**登录 CSRF**，也是 OAuth 2.0 早期实现时至今日最常见的缺陷。

同一周还发现了另外三个问题。

1. **Implicit Grant 拿到的访问令牌留在了浏览器历史里。** `response_type=token` 在 2026 年已是标准中删除的流程。
2. **重定向 URI 的校验用的是前缀比较。** `https://app.example.com/callback.evil.com` 通过了。
3. **BFF 代理直接请求客户端给的 URL。** 填一个内网地址，响应就原样返回了。

这三件事都不是“接入了 OAuth”，而更接近“做成了接入 OAuth 的样子”。本文按**2026 年的基线**重新梳理。

1. **OAuth 2.1、RFC 9700 与 RFC 10017 改变的默认值**（第 1 章）
2. **Authorization Code + PKCE**（第 2 章）
3. **四类攻击与四层防护——PKCE、state、nonce、iss**（第 3 章）
4. **浏览器应用架构：SPA 保存令牌还是 BFF**（第 4 章）
5. **BFF 的 Cookie 与 CSRF 陷阱**（第 5 章）
6. **Spring Boot 4.0 + Spring Security 7.0 实战**（第 6 章）
7. **社交登录与账号合并的陷阱**（第 7 章）
8. **上线检查清单**（第 8 章）

## 1. OAuth 2.1、RFC 9700 与 RFC 10017 改变的默认值

截至 2026 年 12 月，最新草案是 `draft-ietf-oauth-v2-1-18`。它把实践中积累的规范吸收进来，把 OAuth 2.0 中**“可以做的事”相当一部分改成了“不能做的事”**。依据来自两份文档。

- **RFC 9700——OAuth 2.0 Security Best Current Practice。** 不改动 OAuth 2.0 规范本身，而把安全上的必须项与推荐项写成 BCP。删除 Implicit 与 ROPC、重定向 URI 精确匹配、强制 PKCE 都出自这里。
- **RFC 10017——OAuth 2.0 for Browser-Based Applications**（2026 年 8 月，BCP 212）。第一次以标准文档的形式整理浏览器应用应如何处置令牌，并**明确把 BFF（Backend for Frontend）定为标准架构**。

| 项目 | OAuth 2.0（RFC 6749） | 2026 年基线（2.1 / RFC 9700） |
|---|---|---|
| Implicit Grant（`response_type=token`） | 允许 | **删除**（RFC 9700 §2.1.2） |
| ROPC（`grant_type=password`） | 允许 | **删除**（RFC 9700 §2.4） |
| PKCE | public client 可选 | **所有客户端强制**，仅 `S256` |
| `code_challenge_method=plain` | 允许 | **明确禁止** |
| `redirect_uri` 匹配 | 与注册值“比较” | **精确字符串匹配**（RFC 9700 §4.1.3） |
| 令牌请求中的 `redirect_uri` | 必需 | **删除**（仅在授权请求中） |
| 查询串中的 Bearer 令牌（`?access_token=`） | 允许 | **禁止**（仅 `Authorization` 头） |
| 刷新令牌轮换 | 可选 | public client **强制**（RFC 9700 §4.14.2） |

### 1.1 Implicit 消失的原因：令牌藏不住

Implicit 把访问令牌放在重定向响应的 `#` 片段里。片段不会发给服务器，看起来安全，但在浏览器内部是完全暴露的：留在历史记录里，任何读取 `window.location` 的脚本都能看到，还会通过 Referer、扩展和录屏泄露。如果结构上必须由浏览器 JavaScript 读取访问令牌，那么该改的是结构（第 4 章的 BFF），而不是流程。

现在改用 **Authorization Code + PKCE**。授权码只能用一次，而且只有授权码换不到令牌。

### 1.2 `redirect_uri` 必须“完全相同”才通过

字符串比较的陷阱在于部分匹配。RFC 9700 §4.1.3 规定请求的 URI 必须与注册值**精确一致**。路径前缀比较、通配符、允许子域名，全都通向开放重定向。

| 注册值 | 请求值 | 结果 |
|---|---|---|
| `https://app.example.com/callback` | `https://app.example.com/callback` | 通过 |
| `https://app.example.com/callback` | `https://app.example.com/callback/../evil` | **拒绝**（不是精确匹配） |
| `https://app.example.com/callback` | `https://app.example.com/callback.evil.com` | **拒绝**（用前缀比较就会放行） |
| `https://app.example.com/callback` | `https://app.example.com/callback?x=1` | 拒绝（查询串也是字符串的一部分） |
| `https://app.example.com` | `https://app.example.com/anything` | 拒绝（要写清 `/`） |

线上还有另一个常见坑：**代理或负载均衡后面的应用把自己的地址识别成 `http`**。在授权服务器注册的是 `https://...`，应用却用 `http://...` 生成 `redirect_uri`，精确匹配就过不去。第 6 章处理这个问题。

### 1.3 令牌请求不再带 `redirect_uri`

OAuth 2.0 要求令牌端点也发送 `redirect_uri`。2.1 把它从令牌请求中**删除**了：授权请求里已经校验过，重复发送会让不同授权服务器实现的要求分化，客户端反而容易坏。如果旧库还在发送，有的服务器会忽略，有的会返回 400。联调时确认一次。

## 2. Authorization Code + PKCE

PKCE（Proof Key for Code Exchange，RFC 7636）一句话概括：**授权请求只发送秘密值的哈希，令牌请求再发送原值，把授权码与同一个客户端绑定起来。**

```mermaid
sequenceDiagram
  autonumber
  participant B as 浏览器
  participant C as 客户端或BFF
  participant AS as 授权服务器
  Note over C: 生成32字节随机code_verifier<br/>code_challenge = BASE64URL(SHA256(verifier))<br/>state与nonce存入会话
  B->>C: 开始登录
  C-->>B: 302 授权请求<br/>client_id、redirect_uri、state、nonce、code_challenge
  B->>AS: 授权请求
  AS-->>B: 登录与同意页面
  B->>AS: 用户认证
  AS-->>B: 302 回调<br/>code、state、iss
  B->>C: 处理回调
  C->>C: 比较state与会话值
  C->>C: 比较iss与元数据issuer
  C->>AS: 令牌请求<br/>code与code_verifier及客户端认证
  AS->>AS: 比较保存的challenge与SHA256(verifier)
  AS-->>C: access_token、id_token、refresh_token
  C->>C: 验证id_token<br/>签名、iss、aud、exp、nonce
  C-->>B: 只下发__Host-会话Cookie
```

### 2.1 `code_verifier` 为 43~128 个字符，来自 32 字节随机数

规则很简单。

- `code_verifier` 使用 `[A-Za-z0-9-._~]`，长度 43~128
- `code_challenge = BASE64URL(SHA256(ASCII(code_verifier)))`
- `code_challenge_method` 为 `S256`（2.1 禁止 `plain`）

用 CSPRNG 取 32 字节做 base64url 编码，无填充正好 43 个字符，推荐长度的下限就来自这里。

```java
byte[] bytes = new byte[32];
new SecureRandom().nextBytes(bytes);
String verifier = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes); // 43个字符
String challenge = Base64.getUrlEncoder().withoutPadding().encodeToString(
    MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII)));
```

用 Spring Security 时基本不需要自己写这段代码。如第 6 章所述，**Spring Security 7.0 对所有 `authorization_code` 客户端默认开启 PKCE。**

### 2.2 PKCE 能挡什么，挡不住什么

PKCE 通过让授权码“失去价值”来阻止码被窃取。攻击者截获 `code` 但没有 `code_verifier`，令牌请求就会失败。

但它不是万能的。

- **它不负责把流程绑定到会话。** 如果攻击者把自己的 `code` 和 `verifier` 注入受害者浏览器（授权码注入），PKCE 校验照样通过。这要靠 `nonce`。
- **授权服务器必须真的校验。** 老旧授权服务器收到 `code_challenge` 也可能忽略。联调时要确认“不带 challenge 换码是否会失败”。

### 2.3 三个实践陷阱

1. **每个授权请求都用新的 `verifier`。** 复用会让一个泄露的 verifier 对后续所有流程有效。
2. **绑在会话（或签名 Cookie）里保存。** 放进 `localStorage`，在 XSS 面前 PKCE 的好处就没了。放在服务端会话或 `__Host-` Cookie 里，回调时用一次就删除。
3. **不要吞掉失败。** verifier 不一致会返回 400 `invalid_grant`。把它统称为“登录失败”，会让配置错误拖上几个月才发现。

## 3. 四类攻击与四层防护——PKCE、state、nonce、iss

四个参数长得很像，但**防的攻击不同，验证主体和时机也不同。** 不区分就会得出“上了 PKCE，`state` 可以省”这样的判断。

| 攻击 | 目标 | 防护 | 验证主体 · 时机 |
|---|---|---|---|
| **Authorization Code Interception** | 截获重定向中的 `code` 去换令牌 | **PKCE**（`S256`） | 授权服务器 · 签发令牌前 |
| **Authorization Code Injection** | 把攻击者的 `code` 注入受害者会话 | **PKCE**（在 AS 先拦）+ **`nonce`**（客户端事后验证） | AS · 客户端（收到 ID Token 后） |
| **Login CSRF** | 让受害者登录攻击者账号，窃取其输入 | **`state`** 绑定会话事务 | 客户端 · 回调中换码之前 |
| **Mix-up Attack** | 多授权服务器环境下把码送到别的 AS | **`iss`**（RFC 9207） | 客户端 · 回调时 |

```mermaid
flowchart TB
  A["攻击者想要的东西"] --> B{"偷什么"}
  B -->|"重定向中的code"| C["PKCE<br/>没有verifier就换不到"]
  B -->|"攻击者自己的code"| D["绑定会话的state<br/>加nonce事后验证"]
  B -->|"用户的登录状态"| E["state事务绑定<br/>阻断登录CSRF"]
  B -->|"多AS之间的code"| F["RFC 9207 iss<br/>与元数据issuer比较"]
  C --> G["授权服务器先拦住"]
  D --> H["客户端检查ID Token的nonce"]
  E --> I["回调中state不一致即400"]
  F --> J["字符串比较iss后再换码"]
```

### 3.1 `state`——登录 CSRF 的唯一防线

`state` 是**把授权请求与回调绑到同一个事务上的值**。规则有三条。

- 每个请求生成新的随机值（128 位以上），存入用户会话（或签名 Cookie）。
- 在回调中**换码之前**比较。换完再比较就晚了。
- 用常量时间比较，失败返回 400。任何“忽略并继续”的分支都等于没有 `state`。

**不要在 `state` 里放明文敏感信息。** 返回路径（`returnTo=/orders/42`）可以，但也要在服务端按白名单校验，否则就是开放重定向。`scope` 同理：篡改 `scope` 提权的尝试应由授权服务器拦截，但客户端也应核对实际拿到的 `scope`。

### 3.2 `nonce`——仅限 OIDC，且是事后验证

`nonce` 是 OIDC 的参数。放进授权请求后，授权服务器会**原样写入 ID Token 的 `nonce` 声明**。客户端收到 ID Token 后先验签名，再核对 `nonce` 是否等于自己的会话值。

与 PKCE 的差别很关键：**PKCE 由授权服务器在签发令牌前拦截，`nonce` 由客户端在收到令牌后拦截。** 因此像授权码注入这样“合法签发的令牌落到了错误会话”的攻击，需要 `nonce` 的事后检查。`nonce` 用一次就丢弃。

`nonce` 只在包含 `openid` 作用域时才有意义。纯 OAuth 2.0（没有 `openid`）没有 ID Token，也就没有 `nonce`；此时防御授权码注入依靠 PKCE 与会话绑定。

### 3.3 `iss`——多授权服务器下的 mix-up

Mix-up 攻击需要**两个以上授权服务器**。比如应用同时支持企业 IdP 和外部 IdP，攻击者把受害者的流程搅向自己的 IdP，使码被送到错误的服务器。

RFC 9207 在授权响应中定义了 **`iss` 参数**。客户端用**简单的字符串比较**与元数据里的 `issuer` 核对即可。服务器是否支持，看元数据中的 `authorization_response_iss_parameter_supported: true`。

```json
{
  "issuer": "https://idp.example.com",
  "authorization_endpoint": "https://idp.example.com/oauth2/authorize",
  "token_endpoint": "https://idp.example.com/oauth2/token",
  "authorization_response_iss_parameter_supported": true
}
```

如果只对接不支持的服务器，可以跳过 `iss` 校验，但**要把这个事实写进配置**。危险时刻出现在后来新增第二个 IdP 的那一天。

## 4. 浏览器应用架构——SPA 保存令牌还是 BFF

从这里开始，问题不再是“校验哪个参数”，而是**令牌放在哪里**。RFC 10017 把这场讨论定了下来。

### 4.1 RFC 10017 给 BFF 的三项职责

BFF 是前端的一部分、运行在服务端的组件。标准列出的职责有三项（§6.1）。

1. **作为 Confidential Client 与授权服务器通信。** 客户端凭据由服务端持有，浏览器只负责发起流程。
2. **把访问令牌和刷新令牌放在 Cookie 会话中，绝不暴露给浏览器。**
3. **代理发往资源服务器的请求，去掉会话 Cookie 并附上访问令牌。**

核心是：即使发生 XSS，浏览器里也没有令牌可偷。攻击者仍能从用户浏览器向 BFF 发请求，但读不到 `HttpOnly` Cookie，因此“客户端劫持”不会升级为“会话劫持”。

```mermaid
flowchart TB
  A["浏览器SPA<br/>无令牌"] -->|"fetch /api/orders<br/>带__Host-会话Cookie"| B["BFF<br/>Confidential Client"]
  B --> C{"会话有效吗"}
  C -->|"否"| D["401并要求登录"]
  C -->|"是"| E["去掉会话Cookie<br/>加上Authorization Bearer"]
  E --> F{"出站白名单<br/>主机、路径、方法"}
  F -->|"不匹配"| G["403拒绝"]
  F -->|"匹配"| H["资源服务器"]
  H -->|"200"| B
  B -->|"仅响应体"| A
  C -->|"令牌过期"| I["用refresh_token换新<br/>失败则销毁会话"]
  I --> E
```

### 4.2 三种保存位置比较

| | `localStorage` | 内存 + Cookie | BFF |
|---|---|---|---|
| XSS 发生时的令牌 | 立刻被窃 | 标签页存活期间暴露 | **根本没有令牌** |
| 刷新后保持登录 | 容易 | 困难（重新登录或静默续期） | 容易 |
| CSRF 暴露 | 无（不用 Cookie） | 有 | **有——必须靠设计防** |
| 多标签、多设备 | 容易 | 困难 | 容易 |
| 后端成本 | 无 | 无 | 多一层代理 |
| 资源服务器 CORS | 需要 | 需要 | **不需要**（同源） |

最后一行常常是团队选 BFF 的实际理由：浏览器只调用自己源上的 `/api/*`，资源服务器不必开 CORS。代价是**代理本身成了攻击面**（第 5 章），而且 CSRF 防护要自己设计。

### 4.3 可以不用 BFF 的情况

并不是所有服务都需要 BFF。

- **令牌只在服务端使用的传统 Web 应用**（会话 Cookie + 服务端渲染）本来就是这个结构。
- **生命周期很短、范围很窄的公开 API 调用**可以从浏览器直接发起。但 PKCE 与精确重定向 URI 依然必需。
- **移动应用**使用操作系统的安全存储，属于 RFC 8252 的范围，不在本文讨论之列。

判断标准只有一个：**这个令牌泄露后能做什么。** 涉及支付、个人信息、管理功能就以 BFF 为默认；只是读取静态内容，SPA 直连也是选项。

## 5. BFF 的 Cookie 与 CSRF 陷阱

BFF 把令牌从浏览器拿掉，换上了**会话 Cookie**。这个 Cookie 就是认证本身，所以 Cookie 安全就是认证安全。

### 5.1 Cookie 属性（§6.1.3.2）

| 属性 | 取值 | 原因 |
|---|---|---|
| `Secure` | **MUST** | 阻止明文传输 |
| `HttpOnly` | **MUST** | 脚本读不到 |
| `SameSite` | `Strict`（SHOULD） | 跨站请求不携带 |
| `Path` | `/`（SHOULD） | 避免按路径遗漏 |
| `Domain` | **不设置**（SHOULD NOT） | 不与子域共享 |
| 名称前缀 | 建议 `__Host-` | 子域无法覆盖 |
| 客户端会话 | 建议**加密** | 令牌不以明文留在 Cookie |

不设 `Domain` 并使用 `__Host-` 前缀，Cookie 就只属于该主机。即使某个子域被攻破（`foo.example.com` 的 XSS），也无法覆盖或读取会话 Cookie。如果不用服务端会话，而是**把令牌放进 Cookie 的客户端会话**，那么 Cookie 加密是默认项而不是可选项。

### 5.2 `SameSite=Strict` 被绕过的条件

`SameSite` 判断“站点”用的是 **eTLD+1**（可注册域名）。`example.com` 与 `app.example.com` 属于同一站点，所以**同一 eTLD+1 下的另一个应用**可以带着 `Strict` Cookie 发请求。

- `marketing.example.com` 上若有 XSS，就能向 `app.example.com` 的 BFF 发送带 Cookie 的 POST。
- 按客户分配子域的 SaaS，这种风险长期存在。
- 把内部 Wiki 或博客放在同一域名下，也会造成同样的问题。

这正是 RFC 10017 §6.1.3.3 要求**不能只靠 `Strict`，必须另行实现 CSRF 防护**的原因。

### 5.3 只信 CORS，无请求体的 POST 会漏过去

把 CORS 当作 CSRF 防护看似合理：跨源请求会走预检，服务器不批准浏览器就拦截。问题在于**会跳过预检的请求**。

- 方法是 `GET`、`HEAD`、`POST`
- 头部属于 CORS-safelisted（`Accept` 以及部分 `Content-Type` 值等）
- `Content-Type` 为 `application/x-www-form-urlencoded`、`multipart/form-data`、`text/plain`

满足这些条件时，浏览器**照常发出请求**，只是不把响应交给脚本。在服务端，操作已经执行完了。例如 `POST /api/logout` 或 `POST /api/orders/42/cancel` 若无请求体即可工作，攻击者用一个 `<form>` 就能触发。

对策要两者并用。

1. **强制自定义请求头。** 要求所有请求携带 `X-Requested-With: XMLHttpRequest` 之类的头，带上它的跨源请求就**必然触发预检**。BFF 必须拒绝没有该头的请求（名字可自定，检查不可省）。
2. **同时使用 CSRF 令牌。** 像 Spring Security 的 `CookieCsrfTokenRepository` 那样签发与校验。若混有表单流程，这种方式更可靠。

```java
http
  .csrf(csrf -> csrf
      .csrfTokenRepository(CookieCsrfTokenRepository.withHttpOnlyFalse())
      .ignoringRequestMatchers("/actuator/**"))
  .authorizeHttpRequests(a -> a
      .requestMatchers("/api/**").authenticated()
      .anyRequest().permitAll());
```

使用 `withHttpOnlyFalse()` 是因为 SPA 需要读取令牌 Cookie 再放回请求头。那个 Cookie 里应当只有 **CSRF 令牌**，绝不能是会话。

### 5.4 动态代理本身就是 SSRF

BFF 的第三项职责是代理到资源服务器。如果用**客户端提供的 URL** 去做，BFF 立刻变成 SSRF 工具。

- `GET /api/proxy?url=http://169.254.169.254/latest/meta-data/` —— 云元数据
- `GET /api/proxy?url=http://localhost:8080/actuator/env` —— 内部管理端点
- `GET /api/proxy?url=http://10.0.0.5:5432` —— 内网扫描

RFC 10017 同样要求“严格管控出站请求，并在转发前校验目标主机”。实现规则如下。

1. **客户端只给路径。** 基础 URL 来自服务端配置（`/api/orders/**` → `https://orders.internal`）。
2. **按路由设白名单**，同时校验主机、路径前缀和方法。
3. **不跟随重定向。** 3xx 直接返回 502；跟随会让白名单失效。
4. **去掉 Cookie，只转发允许的头。** 把客户端的 `Cookie` 泄给资源服务器会导致会话固定。
5. **也要检查响应头。** 原样透出 `Set-Cookie` 会把资源服务器的 Cookie 种到 BFF 源上。

```java
record Route(String baseUrl, List<String> pathPrefixes, Set<HttpMethod> methods) {}

String resolve(Route route, String path, HttpMethod method) {
    if (!route.methods().contains(method)) throw new ForbiddenException();
    if (route.pathPrefixes().stream().noneMatch(path::startsWith)) throw new ForbiddenException();
    if (path.contains("..") || path.contains("//")) throw new ForbiddenException();
    return route.baseUrl() + path;   // 主机绝不来自客户端输入
}
```

## 6. Spring Boot 4.0 + Spring Security 7.0 实战

### 6.1 starter 改名了

Spring Boot 4.0 更改了 OAuth2 客户端 starter 的名称。

| Boot 3.x | Boot 4.0 |
|---|---|
| `spring-boot-starter-oauth2-client` | **`spring-boot-starter-security-oauth2-client`** |
| `spring-boot-starter-oauth2-resource-server` | `spring-boot-starter-security-oauth2-resource-server` |

新 starter 包含 `spring-boot-starter-security` 与 `spring-boot-security-oauth2-client`。只升 Boot、不改依赖，得到的不是“找不到类”，而是**自动配置悄悄缺失、应用照常启动**。请写进升级清单。

### 6.2 `requireProofKey` 默认值变成 `true`

这是 Spring Security 7.0 中本文最实用的一项变化（issue `#17507`）。**所有 `authorization_code` 客户端的 `ClientRegistration.ClientSettings.requireProofKey` 默认值改为 `true`**，Confidential Client 也不例外。

含义如下。

- 什么都配置，**PKCE（`S256`）也会自动加上**。
- 对接不支持 PKCE 的老授权服务器，**登录会立刻坏掉**：服务器忽略 `code_challenge`，或拒绝令牌请求中的 `code_verifier`。
- 这时要用**代码**关闭，如下所示。`application.yaml` 没有对应的简单属性。

```java
ClientRegistration legacy = ClientRegistration.withRegistrationId("legacy-idp")
    .clientId(props.clientId())
    .clientSecret(props.clientSecret())
    .authorizationGrantType(AuthorizationGrantType.AUTHORIZATION_CODE)
    .redirectUri("{baseUrl}/login/oauth2/code/{registrationId}")
    .authorizationUri("https://legacy.example.com/oauth/authorize")
    .tokenUri("https://legacy.example.com/oauth/token")
    .clientSettings(ClientRegistration.ClientSettings.builder()
        .requireProofKey(false)      // 老授权服务器的逃生口
        .build())
    .build();
```

`requireProofKey(false)` 只能当**临时措施**。请把替换该服务器的计划写成工单，并尽量要求对方支持 `S256`。按 OAuth 2.1 的基线，不带 PKCE 的 `authorization_code` 已不再安全。

### 6.3 作用域含 `openid` 时 `nonce` 会自动加上

`DefaultOAuth2AuthorizationRequestResolver` 在**请求作用域包含 `openid`** 时会自动生成 `nonce` 放进授权请求，并把哈希存入会话。回调时拿 ID Token 的 `nonce` 声明与之比对。

所以要确认两点。

- **`scope` 里写了 `openid` 吗。** 只写 `profile email` 就是 OAuth 2.0 而非 OIDC，`nonce` 与 ID Token 校验都不会发生。
- **区分了 `OidcUserService` 与 `DefaultOAuth2UserService` 吗。** 有 `openid` 时由 `OidcUserService` 校验 ID Token，没有时由 `DefaultOAuth2UserService` 调用 `userinfo`。取属性名不同（`sub` 与 `id`）。

```yaml
spring:
  security:
    oauth2:
      client:
        registration:
          google:
            client-id: ${GOOGLE_CLIENT_ID}
            client-secret: ${GOOGLE_CLIENT_SECRET}
            scope: openid, profile, email
            redirect-uri: "{baseUrl}/login/oauth2/code/{registrationId}"
        provider:
          google:
            issuer-uri: https://accounts.google.com
server:
  forward-headers-strategy: framework
```

### 6.4 代理后面 `redirect_uri` 对不上

在负载均衡或 ingress 后面，应用若把自己的地址认成 `http://internal-host:8080`，`{baseUrl}` 就填成那个值，`redirect_uri` 与注册值不一致。精确匹配下立刻就是 `redirect_uri_mismatch`。

```mermaid
flowchart TB
  A["GET /oauth2/authorization/google"] --> B["OAuth2AuthorizationRequestRedirectFilter"]
  B --> C["DefaultOAuth2AuthorizationRequestResolver<br/>含openid则生成并保存nonce"]
  C --> D["自动生成code_challenge<br/>requireProofKey默认为true"]
  D --> E["302 授权服务器<br/>redirect_uri以baseUrl为基准"]
  E --> F["GET /login/oauth2/code/google<br/>收到code与state"]
  F --> G{"state与会话值一致吗"}
  G -->|"不一致"| H["OAuth2AuthorizationRequestNotFound<br/>400"]
  G -->|"一致"| I["换取令牌<br/>附带code_verifier"]
  I --> J{"作用域含openid吗"}
  J -->|"是"| K["OidcUserService<br/>校验签名、iss、aud、exp、nonce"]
  J -->|"否"| L["DefaultOAuth2UserService<br/>调用userinfo"]
  K --> M["写入SecurityContext与会话"]
  L --> M
```

修复是两行：用 `server.forward-headers-strategy=framework` 信任代理头，并让代理确实传递 `X-Forwarded-Proto` 与 `X-Forwarded-Host`。只改配置不传头没有效果。多级代理还要检查 `server.tomcat.remoteip.internal-proxies`；若某一段链路上任何人都能伪造这些头，修复反而会变成开放重定向。

## 7. 社交登录与账号合并的陷阱

令牌再安全，**账号合并做错**也会酿成安全事故。

### 7.1 不要按邮箱自动合并

“Google 给的邮箱和已有账号一样，就合并吧”看起来方便，实则危险。

- 授权服务器**可能没有验证邮箱**。有些 IdP 会把刚注册、未验证的地址放进 `email` 声明。
- 有些 IdP 允许用户改邮箱。不做验证就合并，等于交出账号。
- 企业租户里回收再分配域名邮箱时，前员工的账号会接上新员工。

要自动合并，至少确认两点。

1. 明确带有 **`email_verified: true`**（或该 IdP 的等价声明）。
2. **已有账号的邮箱也是已验证的**。只有一边验证过就不要合并。

邮箱未验证时不要合并，提示**“该邮箱已注册，请先用那个账号登录后再进行关联”**更安全。

### 7.2 以 `(provider, provider_user_id)` 唯一键来设计

关联的依据不是邮箱，而是**授权服务器签发的不变标识**（`sub` 或各 provider 的 user id）。

```sql
CREATE TABLE user_identities (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id          bigint NOT NULL REFERENCES users (id),
  provider         text    NOT NULL,           -- google, kakao, github ...
  provider_user_id text    NOT NULL,           -- sub / id
  email            text,
  email_verified   boolean NOT NULL DEFAULT false,
  linked_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_user_identities_provider_user UNIQUE (provider, provider_user_id)
);

CREATE INDEX ix_user_identities_user ON user_identities (user_id);
```

好处有三个。

- 一个用户可以关联多个 provider（1:N）。
- 同一 provider 下同一个人无法重复注册（唯一约束）。
- 邮箱变成**展示与检索字段**，不再是合并判断的依据。

### 7.3 常见情形

- **各 provider 的邮箱不同。** 同一个人 Google 用公司邮箱、GitHub 用私人邮箱。若在 `users` 上给邮箱加唯一约束，第二次注册就会失败。
- **provider 改了 `sub`。** 原则上不变，但有些 IdP 在删除应用再重建后会变。这会是“登录不上”的工单来源，请把重新关联的流程写进文档。
- **注销后重新注册。** 注销时删除 `user_identities` 行，同一 `sub` 就能再注册。反之若规定“注销后 30 天不得重新注册”，就要保留行并用状态管理。
- **解除关联。** 删掉最后一个登录方式会让用户被锁在外面。解除前确认至少还剩一种方式。

## 8. 上线检查清单

- [ ] 授权请求带 **`state`**，回调中在**换码之前**比对，失败返回 400。
- [ ] 所有客户端使用 **PKCE（`S256`）**，没有残留 `plain`。
- [ ] `code_verifier` 每个请求新生成，并绑定会话（或 `__Host-` Cookie）。
- [ ] 作用域包含 **`openid`**，`nonce` 校验确实在运行，ID Token 的 `nonce` 被核对。
- [ ] 存在多个授权服务器时校验 **RFC 9207 `iss`**；不支持则把该事实留在配置里。
- [ ] `redirect_uri` 使用**精确字符串匹配**，没有前缀或通配符比较。
- [ ] 代理后面 `{baseUrl}` 解析为 `https`（`forward-headers-strategy`）。
- [ ] 令牌不在浏览器存储里，或在的话原因与有效期明确。
- [ ] BFF Cookie 为 `Secure`、`HttpOnly`、`SameSite=Strict`、`Path=/`、不设 `Domain`、带 `__Host-` 前缀。
- [ ] 不只依赖 `SameSite`，还校验 **CSRF 令牌或自定义请求头**。
- [ ] 动态代理有**主机、路径、方法白名单**，且不跟随重定向。
- [ ] 升到 Boot 4 后确认了 **starter 名称**与 **`requireProofKey` 默认值**。
- [ ] 刷新令牌**轮换**，检测到重复使用时作废整个族。
- [ ] 账号合并检查 **`email_verified`**，且 `(provider, provider_user_id)` 有唯一约束。
- [ ] 登出会结束**授权服务器会话**（RP-initiated logout），或已记录只清除 BFF 会话。

## 小结

OAuth 事故大多不是因为加密弱，而是因为**漏了一项校验**。本文开头的事故也是这样：少发了 `state`、用前缀比较 `redirect_uri`、代理直接调用客户端给的 URL。三者都始于一行代码。

2026 年的基线可以归纳为五句。

1. **授权码只是授权码。** 没有 PKCE，一个码就是一个令牌。
2. **PKCE 由授权服务器拦截，`nonce` 由客户端拦截。** 两者不能互相替代。
3. **`state` 只有绑定会话才有意义。** 不校验的 `state` 等于没有。
4. **不把令牌放进浏览器，是最强的 XSS 防护。** 这也是 RFC 10017 把 BFF 定为标准的原因。
5. **BFF 不是免费的。** Cookie 安全、CSRF、代理白名单要一起设计。

做到这里，登录才从“能登录”变成“能安全地登录”。接下来要加的是刷新令牌轮换与吊销，这条线在 [JWT 认证与 Refresh Token Rotation 实战设计](/zh/posts/jwt-refresh-token-design/) 中延续；认证失败的响应用 [RFC 9457 Problem Details](/zh/posts/spring-boot-error-handling-problem-details/) 统一会更一致。如果 BFF 会向外发请求，[Webhook 实战设计](/zh/posts/webhook-design/) 的 SSRF 一节也值得一看。

相关阅读：[JWT 认证与 Refresh Token Rotation](/zh/posts/jwt-refresh-token-design/)、[Spring Boot 异常处理与 RFC 9457 Problem Details](/zh/posts/spring-boot-error-handling-problem-details/)、[Webhook 实战设计](/zh/posts/webhook-design/)、[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)、[OpenTelemetry 分布式追踪](/zh/posts/opentelemetry-distributed-tracing-design/)、[Kubernetes Probe 与资源限制](/zh/posts/k8s-probes-and-resources-design/)。
