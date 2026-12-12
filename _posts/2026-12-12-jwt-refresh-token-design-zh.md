---
layout: post
title: "JWT认证与RefreshToken轮换实战：存储位置、重用检测、即时吊销与SpringSecurity7"
summary: "把RefreshToken放进localStorage，一次XSS就会交出整个会话。__Host- Cookie隔离、RFC9700的轮换与重用检测、Redis即时吊销、JWKS无中断密钥轮换，以及SpringSecurity7的校验器陷阱。"
image: /img/og/jwt-refresh-token-design-zh.png
image_alt: "JWT认证与RefreshToken轮换实战：存储位置、重用检测、即时吊销与SpringSecurity7"
category: 开发
lang: zh
ref: jwt-refresh-token-design
permalink: /zh/posts/jwt-refresh-token-design/
---

<dl class="facts">
  <div><dt>访问令牌</dt><dd>10<small>分</small></dd></div>
  <div><dt>刷新令牌</dt><dd>14<small>天</small></dd></div>
  <div><dt>clockSkew 默认</dt><dd>60<small>秒</small></dd></div>
  <div><dt>RFC 9700</dt><dd>2025.01</dd></div>
</dl>

## "退出登录了，那个令牌却还活了30天"

有个团队上线了退出登录功能。按钮工作正常：一点，页面立刻回到登录页，刷新也进不去。

可那次退出只清掉了**这个浏览器的页面和存储**。已签发的访问令牌在`exp`之前一直有效，刷新令牌照旧享受30天寿命。如果令牌在某个环节泄露过，这次退出什么都没挡住。

在JWT系统里，真正出事故的地方几乎不是签名校验，而是三个问题。

1. **存在哪里** — 一行XSS是否就能同时拿到访问令牌和刷新令牌
2. **有没有看重用** — 被偷走的刷新令牌是不是在被安静地反复使用
3. **能不能切断** — 退出登录、改密码、设备丢失的瞬间，能否杀掉已经发出去的令牌

本文按这个顺序展开，然后讲无中断密钥轮换（JWKS与`kid`），以及Spring Security 7里照抄官方示例会悄悄丢掉校验器的陷阱。缓存失效见[Redis缓存实战设计](/zh/posts/redis-cache-design/)，重复请求见[API幂等键实战设计](/zh/posts/idempotency-key-design/)，刷新端点的保护见[API限流实战设计](/zh/posts/api-rate-limiting-design/)。

## 1. 存储位置决定攻击面

### 1.1 把刷新令牌放进localStorage，等于交出整个会话

最常见的实现是这样。

```javascript
// 常见实现
localStorage.setItem('accessToken', accessToken);
localStorage.setItem('refreshToken', refreshToken);
```

`localStorage`和`sessionStorage`对**同源的任何JavaScript都可读**。只要有一个XSS漏洞：

- 攻击者一行`localStorage.getItem('refreshToken')`就拿到14天的钥匙。
- 访问令牌10分钟过期，但有刷新令牌，攻击者可以连续14天不断换取新的10分钟令牌。
- 关掉标签页没用，重启浏览器也没用。

常见的反驳是"我们上了CSP"。CSP是很好的防线，但不是选错存储位置的补偿。**先去掉"一次XSS就交出会话"的结构**，再把CSP叠在上面。

### 1.2 移到Cookie会带来CSRF

把刷新令牌放进Cookie，JavaScript就读不到了。但浏览器会**自动**带上Cookie，于是别的站点可以让用户的浏览器发请求，CSRF由此出现。

所以迁移到Cookie是一笔交换：挡住XSS外带，开始管理CSRF。管理靠属性组合。

```http
Set-Cookie: __Host-rt=8f3c...; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=1209600
```

- `HttpOnly` — `document.cookie`读不到，阻止外带。
- `Secure` — 只在HTTPS上传送。
- `SameSite=Lax` — 跨站`POST`不带。选`Lax`而不是`Strict`，是为了从外部链接进来时仍保持登录。
- `__Host-`前缀 — 必须同时满足`Secure`、`Path=/`、没有`Domain`、由HTTPS设置四个条件，浏览器才接受。它挡住了子域名**cookie tossing**。
- `Max-Age` — 浏览器丢弃Cookie的时刻。它与服务端刷新令牌的过期是两件事，都要管。

两点要注意。第一，`__Host-`强制`Path=/`，所以不能缩到只在`/auth/refresh`发送。Cookie的`Path`本来就不是安全边界，用`__Host-`把Cookie锁在主机上比缩路径更值。第二，默认`Lax`的浏览器会在**设置Cookie后两分钟内的跨站`POST`**里带上它（Lax-allowing-unsafe）。也就是说刷新响应之后的两分钟留着CSRF窗口，刷新端点最好另做`Origin`校验。

```java
// 在刷新端点直接校验Origin
@Component
class RefreshOriginFilter extends OncePerRequestFilter {

    private final Set<String> allowed = Set.of("https://app.example.com");

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        if ("POST".equals(req.getMethod()) && "/auth/refresh".equals(req.getRequestURI())) {
            String origin = req.getHeader("Origin");
            if (origin != null && !allowed.contains(origin)) {
                res.sendError(HttpServletResponse.SC_FORBIDDEN);
                return;
            }
        }
        chain.doFilter(req, res);
    }
}
```

浏览器附带的`Sec-Fetch-Site: cross-site`可以做同样的判断。但`Sec-Fetch-*`只有浏览器会发，非浏览器客户端（移动App、服务间调用）没有。**把浏览器路径和API客户端路径分开**，只在浏览器路径上使用Cookie和`Origin`校验，结构会干净很多。

### 1.3 三种组合对比

| | 访问：内存<br>刷新：`localStorage` | 访问：内存<br>刷新：`__Host-`Cookie | BFF<br>（令牌留在服务端） |
|---|---|---|---|
| XSS窃取刷新令牌 | 可能 | 不可能（读取层面） | 不可能 |
| XSS伪造请求 | 可能 | 可能 | 可能 |
| CSRF | 没有 | 需要`SameSite`+`Origin`校验 | 与Session Cookie相同 |
| 刷新后保持登录 | 调用刷新 | 调用刷新（Cookie自动） | 保持会话 |
| 多标签同时刷新 | 每个标签各自刷新 | Cookie共享→竞争 | 服务端会话 |
| 移动App、服务间调用 | 可以直接用 | 不适合 | 不适合 |
| 实现成本 | 低 | 中 | 高 |

推荐第二种：访问令牌**只放内存**，页面重新打开时用刷新Cookie静默续期。XSS发生时内存里的访问令牌仍会被偷，但**寿命只有10分钟，续期手段在HttpOnly Cookie里，JavaScript复制不到**。消灭XSS本身是CSP、输出转义、依赖治理的任务；令牌设计负责缩小XSS发生时的**损失规模和时间**。

> `HttpOnly`只阻止"读取"，不阻止"使用"。正在运行XSS的页面照样可以调用`/auth/refresh`拿到新的访问令牌。要让浏览器完全看不到令牌，得走BFF，那时CSRF防护又会回到Session Cookie的水平。

## 2. 刷新令牌轮换与重用检测

### 2.1 RFC 9700改写的基线

2025年1月发布的[RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html)（OAuth 2.0安全最佳当前实践）改变了这个话题的基线。

- **§2.2.2** — 公共客户端的刷新令牌必须**发送者约束**，或者使用**刷新令牌轮换**（MUST）。发送者约束用mTLS（[RFC 8705](https://www.rfc-editor.org/rfc/rfc8705.html)）或DPoP（[RFC 9449](https://www.rfc-editor.org/rfc/rfc9449.html)）实现。
- **§4.14.2** — 使用轮换时，每次刷新都签发新的刷新令牌并使旧的失效，但要**保留关系信息**。被盗的令牌同时被攻击者和正常客户端使用，其中一方必然出示已失效的令牌，服务端由此得知泄露。服务端**无法判断是哪一方提交的**，因此会吊销有效刷新令牌，正常客户端只能重新授权。

"无法判断是哪一方"这句话就是设计的起点。轮换是用**正常用户被登出**换来的安全。

### 2.2 该保留什么：令牌家族

轮换需要的不是"当前唯一有效的令牌"，而是**家族**。它从登录开始，每轮换一次就多一个子节点；只要出现已吊销的令牌，就切断整条血脉。

```sql
CREATE TABLE refresh_token (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  family_id       uuid        NOT NULL,               -- 一次登录一个家族
  user_id         bigint      NOT NULL,
  token_hash      bytea       NOT NULL,               -- 原始令牌的SHA-256
  parent_id       bigint      REFERENCES refresh_token (id),
  replaced_by     bigint      REFERENCES refresh_token (id),
  issued_at       timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,               -- 绝对寿命，家族固定
  idle_expires_at timestamptz NOT NULL,               -- 闲置过期
  revoked_at      timestamptz,
  revoked_reason  text
);

CREATE UNIQUE INDEX refresh_token_hash_uk ON refresh_token (token_hash);
CREATE INDEX refresh_token_family_idx ON refresh_token (family_id, issued_at DESC);
CREATE INDEX refresh_token_expiry_idx ON refresh_token (expires_at);
```

几个设计判断。

- **绝不存原文令牌。** 数据库泄露时，存下的值就等于会话。用256位随机数生成令牌，只存`SHA-256`。查询走`token_hash`唯一索引一次命中，哈希成本可以忽略。
- **轮换时不延长`expires_at`。** 每次重置为`now() + 14天`，重度用户的会话就永远不会结束。用`LEAST(now() + interval '14 days', family_expires_at)`把**家族绝对寿命**作为上限。
- **单独保留`idle_expires_at`。** 没人使用的会话应该在绝对寿命之前结束。使用时续期，但按小时取整，避免每个请求都变成写入。

### 2.3 刷新事务

要点是**"锁定出示的令牌、读取状态、在一个事务里决定轮换还是吊销家族"**。读写之间只要有空隙，两个并发请求就会从同一个旧令牌各拿到一个新令牌。

```sql
BEGIN;

-- 1) 锁定出示令牌所在行。没有行则直接失败（猜测攻击）。
SELECT id, family_id, user_id, replaced_by, revoked_at, expires_at, idle_expires_at
  FROM refresh_token
 WHERE token_hash = $1
   FOR UPDATE;

-- 2a) 已轮换的令牌又来了 → 检测到重用，吊销整个家族。
UPDATE refresh_token
   SET revoked_at = now(), revoked_reason = 'reuse_detected'
 WHERE family_id = $2
   AND revoked_at IS NULL;

-- 2b) 正常轮换：签发新令牌，同时立刻吊销旧令牌。
INSERT INTO refresh_token (family_id, user_id, token_hash, parent_id, expires_at, idle_expires_at)
VALUES ($2, $3, $4, $1, LEAST(now() + interval '14 days', $6), now() + interval '7 days')
RETURNING id;

UPDATE refresh_token
   SET replaced_by = $5, revoked_at = now(), revoked_reason = 'rotated'
 WHERE id = $1;

COMMIT;
```

响应不总是`200 OK`，要区分失败原因。

| 情况 | 响应 | 客户端处理 |
|---|---|---|
| 令牌不存在 | `400 invalid_grant` | 重新登录 |
| 已过期（绝对或闲置） | `400 invalid_grant` | 重新登录 |
| 已吊销（已轮换） | `400 invalid_grant` | 重新登录，家族已失效 |
| 家族已吊销 | `400 invalid_grant` | 重新登录 |
| 正常 | `200` + 新访问/刷新令牌 | 替换刷新令牌 |

检测到重用时**不要吊销用户的全部会话**。按家族切断能保住笔记本上的会话，只杀掉丢失手机的会话。吊销全部是改密码这类事件的任务，放在第3节。

```mermaid
sequenceDiagram
  participant C as 客户端
  participant S as 认证服务
  participant A as 攻击者
  C->>S: POST /token grant_type=refresh_token, RT1
  S->>S: 吊销RT1, 签发RT2, 记录replaced_by
  S-->>C: RT2
  Note over A: 手里握着偷来的RT1
  A->>S: POST /token grant_type=refresh_token, RT1
  S->>S: 检测到已吊销令牌被重复使用
  S->>S: 吊销整个家族
  S-->>A: invalid_grant
  C->>S: POST /token grant_type=refresh_token, RT2
  S-->>C: invalid_grant, 需要重新登录
```

### 2.4 并发请求与响应丢失：三种竞争策略

打开轮换，马上会遇到问题：**正常用户出示已吊销的令牌**。

- 两个标签页共享同一个刷新Cookie，同时发现过期并一起调用刷新。一个成功，另一个拿着刚被吊销的令牌。
- 移动端刷新响应丢失。服务端已经提交轮换，客户端还握着旧令牌。下一次调用看起来就是重用。

不定策略，它就会以"正常用户老是掉线"的形式回来。实践中选三种。

| 策略 | 出示已吊销令牌时 | 响应丢失 | 多标签 | 安全性 |
|---|---|---|---|---|
| `strict` | 立即吊销整个家族 | 重新登录 | 重新登录 | 最强 |
| `refuse` | 宽限期内只回`invalid_grant`，家族保留 | 重新登录（超出宽限） | 客户端加锁解决 | 强 |
| `reuse-window` | 宽限期内**允许重新签发** | 自动恢复 | 自动恢复 | 因宽限期而变弱 |

- **`strict`** — 实现最简单、最强。多标签的Web应用里正常登出会变多。适合并发刷新少的移动App。
- **`refuse`** — 如果出示的是紧邻的前一个令牌且在N秒内，不碰家族，只返回`invalid_grant`。客户端用锁把刷新串行化，竞争就消失了；Web上这个组合最现实。响应丢失不会恢复，接受重新登录。
- **`reuse-window`** — 宽限期内旧令牌也能换到新令牌。体验最好，对响应丢失最友好，但**被盗后攻击者在宽限期内使用不会被发现**。五秒也好六十秒也好，那一段就这样安静地过去了。

无论选哪种，**把判断写进代码**，并在日志里留下`rotation_policy`、`family_id`、`elapsed_ms`。收到"老是掉线"的反馈时，这些字段能告诉你该改策略还是该修客户端锁。

### 2.5 在客户端减少竞争

服务端是`strict`或`refuse`时，让客户端**只刷新一次**就接近正确答案。

```javascript
// 在多个标签之间合并刷新
async function refreshOnce() {
  if (navigator.locks) {
    return navigator.locks.request('token-refresh', async () => {
      const cached = sessionStorage.getItem('refreshedAt');
      if (cached && Date.now() - Number(cached) < 1000) return;   // 别的标签刚刷新过
      const res = await fetch('/auth/refresh', { method: 'POST', credentials: 'include' });
      if (res.ok) sessionStorage.setItem('refreshedAt', String(Date.now()));
    });
  }
  // 没有Web Locks时：内存内single-flight
  return inFlight ??= doRefresh().finally(() => { inFlight = null; });
}
```

`navigator.locks`（Web Locks API）在同源标签之间共享锁。不支持的环境，标签内single-flight也能去掉同一标签里的重复调用。服务端是`refuse`时这已经够了；是`strict`时，加锁失败后的重新登录流程必须成为UX的一部分。

### 2.6 轮换挡不住的情况

轮换检测的是**一次性泄露**。下面这些它管不了。

- 攻击者通过XSS控制页面，**每次新签发的令牌都偷走**。他看起来和正常客户端一样，重用永远不会发生。
- 只有**访问令牌**泄露。轮换不适用于它。
- 用户在过期前从不登出。

所以轮换不是终点。还要配**绝对寿命**（如14天）、**闲置过期**（如7天未使用），以及第3节的**强制吊销**。轮换是"偷走的钥匙再用就会被发现"，绝对寿命是"没被发现也不能永远用"。

## 3. 即时吊销：补上无状态JWT的空缺

### 3.1 只把寿命缩短还不够

把访问令牌压到10分钟，泄露时的最大损失期就是10分钟。但下面这些要求不会等10分钟。

- 退出登录 —— 这台设备，立刻
- 修改密码 —— **所有设备**，立刻
- 权限降级、离职 —— 从下一个请求开始拦截
- 设备丢失 —— 只杀那个会话，立刻

JWT只靠签名校验回答不了"现在还能不能用"。办法是**在校验路径里加入一次很小的状态查询**。有两种做法，目的不同。

### 3.2 方法A：`jti`黑名单

在访问令牌里放`jti`，只在吊销时去Redis打标记。TTL设成**该令牌的剩余寿命**，存储量就不会超过一个令牌寿命。

```java
@Component
class JtiRevocationStore {

    private final StringRedisTemplate redis;

    JtiRevocationStore(StringRedisTemplate redis) {
        this.redis = redis;
    }

    /** 只杀一个令牌。TTL到期键自己消失，不需要清理任务。 */
    void revoke(String jti, Instant expiresAt) {
        Duration ttl = Duration.between(Instant.now(), expiresAt);
        if (ttl.isNegative() || ttl.isZero()) {
            return;   // 已经过期的令牌打标记也没有意义
        }
        redis.opsForValue().set("rev:jti:" + jti, "1", ttl);
    }

    boolean isRevoked(String jti) {
        return Boolean.TRUE.equals(redis.hasKey("rev:jti:" + jti));
    }
}
```

接到校验器上。

```java
class RevokedJtiValidator implements OAuth2TokenValidator<Jwt> {

    private final JtiRevocationStore store;

    RevokedJtiValidator(JtiRevocationStore store) {
        this.store = store;
    }

    @Override
    public OAuth2TokenValidatorResult validate(Jwt jwt) {
        if (jwt.getId() == null) {
            return failure("缺少jti声明");   // 无法吊销的令牌不接受
        }
        if (store.isRevoked(jwt.getId())) {
            return failure("令牌已被吊销");
        }
        return OAuth2TokenValidatorResult.success();
    }

    private static OAuth2TokenValidatorResult failure(String reason) {
        return OAuth2TokenValidatorResult.failure(
                new OAuth2Error(OAuth2ErrorCodes.INVALID_TOKEN, reason, null));
    }
}
```

代价是**每个请求都多查一次Redis**。这个结构放弃了"完全无状态"，换来即时拦截。要一起决定两件事。

- Redis故障时怎么办。**fail-open**（查不到就放行）选可用性，**fail-closed**（查询失败就拒绝）选安全。管理、支付路径fail-closed，普通读取fail-open，按路径区分也合理。
- Redis延迟会直接变成API延迟，所以超时设短（几十毫秒），热点路径前面加短TTL的本地缓存。那个TTL就是"吊销最多延迟多久生效"。

### 3.3 方法B：按用户的`token_version` / `revoked_before`

"从现在起让这个用户的所有令牌失效"，用**每个用户一个基准值**比每个令牌一个标记轻得多。

```sql
ALTER TABLE app_user ADD COLUMN token_version bigint NOT NULL DEFAULT 0;

-- 修改密码、退出所有设备、权限降级
UPDATE app_user SET token_version = token_version + 1 WHERE id = $1;
```

签发时把当前值写进`ver`声明，校验时和缓存值比较。

```java
class TokenVersionValidator implements OAuth2TokenValidator<Jwt> {

    private final UserTokenVersionCache versions;   // Caffeine(L1) + Redis(L2)

    @Override
    public OAuth2TokenValidatorResult validate(Jwt jwt) {
        Long issued = jwt.getClaim("ver");
        Long current = versions.currentVersion(jwt.getSubject());
        if (issued == null || current == null || issued < current) {
            return failure("令牌版本过旧");
        }
        return OAuth2TokenValidatorResult.success();
    }
}
```

缓存版本值能把查询降到每用户一次，但**缓存还活着的那段时间吊销是延迟生效的**。所以升级版本的一方要通过Redis Pub/Sub发失效消息，各实例清掉L1，这与[Redis缓存实战设计](/zh/posts/redis-cache-design/)里的失效模式相同。

用时间戳（`revoked_before`）方式时要看`iat`的精度。JWT的`iat`是**秒级**的，同一秒签发的令牌不满足`iat < revoked_before`，会留下来。要么接受一秒的窗口，要么在那一秒确实重要的路径（管理员权限回收）上并用`jti`黑名单。另外没有`iat`的令牌用这个方式根本拦不住，签发时应当**强制`iat`**。

**刷新路径也要做同样的检查。** 只拦访问令牌，刷新端点还会签发新的。在刷新事务里一并检查`token_version`，或者吊销该用户所有活跃家族。

```mermaid
flowchart TB
  E["退出登录·改密码·权限降级·设备丢失"] --> Q{"要切断什么"}
  Q -->|"只切断这台设备"| A1["吊销该刷新令牌<br/>家族保留"]
  A1 --> A2["剩余访问令牌用<br/>jti黑名单拦截"]
  Q -->|"整个用户"| B1["增加token_version<br/>或更新revoked_before"]
  B1 --> B2["把新值写入Redis"]
  B2 --> B3["通过Pub/Sub通知各实例"]
  B3 --> B4["清空L1缓存<br/>下个请求起比较新值"]
```

### 3.4 两种方法对比

| | `jti`黑名单 | `token_version` / `revoked_before` |
|---|---|---|
| 吊销范围 | 单个令牌 | 整个用户 |
| 存储量 | 吊销令牌数 × 剩余TTL | 每用户一个值 |
| 查询成本 | 每请求一次（可缓存） | 每用户一次（缓存友好） |
| 生效延迟 | 立即 | 最多一个缓存TTL |
| 适合事件 | 退出登录、设备丢失、可疑会话 | 改密码、全端退出、权限降级 |
| 弱点 | 依赖Redis、每请求查询 | 秒级`iat`、缓存传播 |

实践中的组合是**短访问令牌（10分钟）+ RTR + `token_version`**，只在需要按设备拦截的路径上加`jti`。再给刷新端点加限流，"用偷来的令牌批量换新"就会付出代价（[API限流实战设计](/zh/posts/api-rate-limiting-design/)）。

## 4. 签名算法与无中断密钥轮换

### 4.1 HS256只在单服务时方便

| | HS256 | RS256 | ES256 | EdDSA(Ed25519) |
|---|---|---|---|---|
| 密钥类型 | 对称（秘密） | 非对称（RSA） | 非对称（EC P-256） | 非对称（Ed25519） |
| 交给校验方的 | **同一个秘密密钥** | 公钥 | 公钥 | 公钥 |
| 签名长度 | 短 | 256字节 | 64字节 | 64字节 |
| 校验速度 | 最快 | 偏慢 | 快 | 快 |
| 密钥轮换 | 所有服务同时 | 按`kid`渐进 | 渐进 | 渐进 |
| 校验方能伪造令牌吗 | **能** | 不能 | 不能 | 不能 |

如果只有一个服务既签发又校验，HS256是合理的。问题出在校验方变成两个以上。拿到秘密密钥的每个服务都能**签发**令牌，换密钥就要同时重新部署所有服务。校验方一多就换到`RS256`/`ES256`/`EdDSA`，公钥发布在`/.well-known/jwks.json`。

### 4.2 `kid`与三步无中断轮换

JWT头里的`kid`说明"这个令牌由哪把钥匙签名"。校验方从JWKS里挑出对应的公钥。正是这个结构让密钥可以**不同时替换**、逐步迁移。

```mermaid
flowchart TB
  K1["第1步·把新公钥加入JWKS<br/>签名仍用旧密钥"] --> K2["等校验服务器重新读取JWKS<br/>缓存寿命加余量"]
  K2 --> K3["第2步·签发服务器切到新kid"]
  K3 --> K4["第3步·移除旧密钥<br/>已签发访问令牌最大寿命加clockSkew之后"]
  K4 --> K5["确认旧kid的令牌<br/>不再进来"]
```

顺序反过来，中间签发的令牌就校验不过。第3步的等待是**"等到已签发的令牌全部过期"**，也就是`访问令牌最大寿命 + clockSkew`。刷新令牌不在这条签名校验路径上（第2节，按存储查询处理），所以不影响这个时间线。

### 4.3 Spring里重新拉取JWKS：缓存与限流

`NimbusJwtDecoder.withJwkSetUri(...)`通过Nimbus的`JWKSource`拉取并缓存JWKS。遇到未知`kid`会重新拉取。Spring Security 7.0.x的源码里这段是这样。

```java
JWKSourceBuilder.create(new SpringJWKSource<>(this.restOperations, this.cache, jwkSetUri))
        .refreshAheadCache(false)
        .rateLimited(false)          // 关掉Nimbus的重新拉取限制
        .cache(this.cache instanceof NoOpCache)
        .build();
```

生产上会踩三个点。

1. **重新拉取没有限流。** 一直送带随机`kid`的令牌，每次都打JWKS端点。自己校验`kid`格式，或者在网关限制认证路径的请求量。
2. **重新拉取用`ReentrantLock`串行化。** 一个线程在拉，其他线程等着。JWKS拉取的默认超时是**connect 30秒、read 30秒**，签发服务一慢，校验线程就被堵那么久。超时预算按[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)里的分层设计来配。
3. **缓存不跨实例共享**时，每个实例各拉一份。用`cache(Cache)`传入Spring Cache就能共享。

> 自动化轮换时，第1步（发布新公钥）**先做**，等够了再做第2步（切换签名）。部署脚本把两步塞进同一个提交，缓存了JWKS的校验服务器上会出现新令牌因`kid`不匹配被拒的窗口。

## 5. Spring Security 7实战陷阱

### 5.1 Starter更名了

Spring Boot 4.0.0（2025-11-20 GA）里资源服务器starter改名了。旧的`spring-boot-starter-oauth2-resource-server`的POM描述是"deprecated in favor of `spring-boot-starter-security-oauth2-resource-server`"。

```xml
<dependency>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-security-oauth2-resource-server</artifactId>
</dependency>
```

旧名仍能用，新项目建议从新名开始。

### 5.2 `clockSkew`默认60秒——以及文档示例的陷阱

`JwtTimestampValidator`默认容许**60秒**偏差（`DEFAULT_MAX_CLOCK_SKEW = Duration.of(60, ChronoUnit.SECONDS)`）。服务器之间的时钟差超过它，正常令牌会以`Jwt expired at ...`被拒。但照抄官方文档的示例去改这个值，会连带删掉别的东西。

```java
// 文档里的示例（照抄很危险）
@Bean
JwtDecoder jwtDecoder() {
    NimbusJwtDecoder jwtDecoder = (NimbusJwtDecoder) JwtDecoders.fromIssuerLocation(issuerUri);

    OAuth2TokenValidator<Jwt> withClockSkew = new DelegatingOAuth2TokenValidator<>(
            new JwtTimestampValidator(Duration.ofSeconds(60)),
            new JwtIssuerValidator(issuerUri));

    jwtDecoder.setJwtValidator(withClockSkew);   // 整体覆盖默认校验器
    return jwtDecoder;
}
```

`setJwtValidator(...)`是**覆盖**。Boot自动配置放进去的`JwtValidators.createDefaultWithIssuer(...)`包含`X509CertificateThumbprintValidator`、`JwtTypeValidator`、`JwtTimestampValidator`，上面的代码只留下时间戳和签发者，其余全丢。而且用`JwtDecoders.fromIssuerLocation(...)`重建了解码器，`spring.security.oauth2.resourceserver.jwt.jwk-set-uri`和`jws-algorithms`配置也一起被忽略。

这个问题已报告为[spring-security#18230](https://github.com/spring-projects/spring-security/issues/18230)（"Setting clock-skew according to documentation disables security features"，2025-11-27登记，截至2026-12仍为open）。Boot 4.0没有`clock-skew`属性（属性类里没有该字段），目前只能写在代码里。安全的做法是**保留默认校验器，再往列表里加**。

```java
@Bean
JwtDecoder jwtDecoder(OAuth2ResourceServerProperties props) {
    var jwt = props.getJwt();

    NimbusJwtDecoder decoder = NimbusJwtDecoder
            .withJwkSetUri(jwt.getJwkSetUri())
            .jwsAlgorithms(algs -> algs.add(SignatureAlgorithm.ES256))
            .build();

    List<OAuth2TokenValidator<Jwt>> validators = new ArrayList<>();
    validators.add(new JwtTimestampValidator(Duration.ofSeconds(30)));   // 只改这个值
    validators.add(new JwtIssuerValidator(jwt.getIssuerUri()));
    validators.add(new JwtClaimValidator<List<String>>(JwtClaimNames.AUD,
            aud -> aud != null && aud.contains("my-api")));

    decoder.setJwtValidator(JwtValidators.createDefaultWithValidators(validators));
    return decoder;
}
```

`createDefaultWithValidators(...)`（6.3起）会把列表里缺少的默认校验器（`X509CertificateThumbprintValidator`、`JwtTimestampValidator`、`JwtTypeValidator`）**补在前面**。你放进去的`JwtTimestampValidator`用你的设置，其他默认校验照旧保留。

### 5.3 没有`exp`的令牌会通过

Spring Security 7.0给`JwtTimestampValidator`加了`allowEmptyExpiryClaim`，**默认值是`true`**。没有`exp`的令牌直接通过时间戳校验。`nbf`同理（`allowEmptyNotBeforeClaim`默认`true`）。

```java
var timestamp = new JwtTimestampValidator(Duration.ofSeconds(30));
timestamp.setAllowEmptyExpiryClaim(false);   // 拒绝没有exp的令牌
timestamp.setAllowEmptyNotBeforeClaim(false);
```

自己运营签发服务当然总会写`exp`，但如果你接收外部IdP或其他团队的令牌，就必须知道这个默认值。"没有过期时间的令牌"会让整套吊销设计失效。

### 5.4 `typ: at+jwt`令牌被默认校验器拒绝

遵循RFC 9068（JWT配置文件）的访问令牌，头部是`typ: at+jwt`。但`createDefaultWithIssuer(...)`、`createDefaultWithValidators(...)`放进去的`JwtTypeValidator.jwt()`只接受**`JWT`或没有该头**。也就是说RFC 9068令牌在默认配置下会卡在`typ`校验。

`JwtValidators.createAtJwtValidator()`看着像答案，但这个builder**强制要求**`client_id`校验（`client_id must be validated`），对资源服务器并不合适。这个不一致报告在[spring-security#19115](https://github.com/spring-projects/spring-security/issues/19115)（2026-04-20登记，open）；文档里的`.validateTypes(false)`与实际API（`validateType`，单数）不符，而且`withIssuerLocation`路径上根本没有它。

现实的绕法是在`withJwkSetUri`builder上关掉类型校验，再自己指定允许的类型。

```java
NimbusJwtDecoder decoder = NimbusJwtDecoder
        .withJwkSetUri(jwkSetUri)
        .validateType(false)                       // 关掉builder默认的类型校验
        .build();

decoder.setJwtValidator(JwtValidators.createDefaultWithValidators(List.of(
        new JwtTypeValidator("at+jwt", "application/at+jwt"),
        new JwtTimestampValidator(Duration.ofSeconds(30)),
        new JwtIssuerValidator(issuerUri))));
```

### 5.5 算法默认只有`RS256`

Boot 4的`OAuth2ResourceServerProperties.Jwt#jwsAlgorithms`默认是`["RS256"]`。要接收`ES256`或`EdDSA`签名的令牌必须显式指定。而且不要相信`alg`头。

- 用**显式允许列表**固定校验算法（Boot是`jws-algorithms`，代码是`jwsAlgorithms(...)`）。
- 任何路径都不允许`alg: none`。
- 不要在同一端点同时接受HS256与RS256。那是把公钥当HMAC密钥的**密钥混淆攻击**的通道。

### 5.6 不校验`aud`，别的服务的令牌就能进来

两个以上服务共用同一个签发服务时，给A服务签的令牌在B服务也有效。`aud`校验不是可选项，而是**信任边界**。Boot用`audiences`属性，代码用`JwtClaimValidator`或`JwtAudienceValidator`。

## 6. 清单与反模式

### 6.1 反模式

| 反模式 | 危险在哪 | 对策 |
|---|---|---|
| 刷新令牌放`localStorage` | 一次XSS泄露14天的钥匙 | `__Host-`+`HttpOnly`Cookie，访问令牌放内存 |
| 访问令牌寿命24小时以上 | 泄露后整天有效，没有切断手段 | 5~15分钟，必要时校验`jti`/版本 |
| 不轮换、一直用同一个刷新令牌 | 泄露了也永远安静 | RTR + 家族吊销 |
| 轮换但不留家族 | 无法检测重用 | 保留`family_id`、`replaced_by` |
| `reuse-window`设得太长 | 被盗后的重用被漏掉 | 宽限按秒计，并用日志观测 |
| 退出登录＝清客户端存储 | 服务端令牌仍然活着 | 家族吊销 + `jti`/版本失效 |
| 改密码后旧令牌仍有效 | 攻击者继续访问 | 增加`token_version`，刷新路径也检查 |
| HS256秘密密钥分发给多个服务 | 校验方能伪造令牌 | 非对称密钥 + JWKS |
| 轮换时立刻删除旧密钥 | 正在签发的令牌校验失败 | 三步（发布→切换→移除） |
| 信任`alg`头 | `none`、密钥混淆攻击 | 固定允许算法 |
| payload里放敏感信息 | 签名只保证完整性，不是加密 | 最小声明，必要时JWE |
| 把易变的权限塞进令牌 | 权限回收要等到过期 | 令牌最小权限，详情现查 |
| 不校验`aud` | 别的服务令牌可访问 | 明确`audiences` |
| 刷新端点不设限 | 用偷来的令牌大量尝试 | 限流 + 失败日志 |
| 接受没有`exp`的令牌 | 过期与吊销设计失去意义 | `allowEmptyExpiryClaim=false` |

### 6.2 上线前清单

- [ ] 刷新令牌无法被JavaScript读取（`HttpOnly`），只在HTTPS上往返
- [ ] Cookie名是`__Host-`且没有`Domain`
- [ ] 刷新端点有`SameSite`和`Origin`校验
- [ ] 轮换已开启，出示已吊销令牌会吊销家族
- [ ] 绝对寿命和闲置过期按家族固定
- [ ] 退出登录、改密码会改动服务端状态（不只在客户端清存储）
- [ ] 数据库里没有刷新令牌原文（只存哈希）
- [ ] `aud`、`iss`、`exp`全部校验，没有`exp`的令牌被拒绝
- [ ] 允许算法显式指定，`alg: none`不可能
- [ ] 密钥轮换流程是"先发布新公钥，再切换签名"
- [ ] JWKS拉取超时和失败时的行为已确定
- [ ] 刷新失败、检测到重用能在日志和指标里看到

### 6.3 结语

JWT认证里难的从来不是签名校验的代码，而是**"现在能不能把这个令牌切断"**。选存储位置时决定XSS和CSRF各自怎么管，开轮换时决定接受哪些正常用户登出，在校验路径里放一个吊销手段，大多数事故场景就会以**损失期很短的事件**收场。

把令牌寿命缩短本身不是答案，它只是把风险压缩到**可观测的时间窗口**。在那个窗口里放上日志和指标，你才能看见发生了什么。下一篇要讲的服务间认证，最终也从同一个问题出发。
