---
layout: post
title: "Passkeys 与 WebAuthn Level 3 实战设计：Spring Security 7、Signals API 与无密码登录"
summary: "WebAuthn Level 3 的 Signals API、BE/BS 与 signCount 策略、Spring Security 7.2.1（spring-security-webauthn）实现陷阱、Conditional UI 与安全账户恢复全解析。"
image: /img/og/passkeys-webauthn-spring-security-design-zh.png
image_alt: "Passkeys 与 WebAuthn Level 3 实战设计：Spring Security 7、Signals API 与无密码登录"
category: 开发
lang: zh
ref: passkeys-webauthn-spring-security-design
permalink: /zh/posts/passkeys-webauthn-spring-security-design/
---

<dl class="facts">
  <div><dt>标准</dt><dd>Level 3</dd></div>
  <div><dt>Spring Security</dt><dd>7.2.1</dd></div>
  <div><dt>WebAuthn4J</dt><dd>0.31.11</dd></div>
  <div><dt>克隆检测</dt><dd>BE/BS</dd></div>
</dl>

Passkey（通行密钥）是替代密码使用的**可发现（discoverable）WebAuthn 公钥凭据**。私钥不会离开认证器（平台、安全密钥或密码管理器），服务器（RP，依赖方）只保存公钥。凭据绑定在一个称为 RP ID 的域名上，签名中包含 RP ID 的哈希，因此即使在钓鱼网站上输入，攻击者也无法复用。**2026 年 8 月 25 日**，WebAuthn Level 3 成为 W3C Recommendation，Signals API、`getClientCapabilities()`、Client Hints、Related Origin Requests 和 BE/BS 备份标志正式成为标准。服务器端也变了：Spring Security 7 把 WebAuthn 支持拆分为独立的 `spring-security-webauthn` 制品，7.2.1（2026-12-18）基于 Spring Boot 4.2.1 和 WebAuthn4J 0.31.11.RELEASE。

“加了一个 Passkey 登录按钮”和“在生产环境用 Passkey 取代密码”之间，隔着一连串决定。允许同步 Passkey 还是设备绑定 Passkey？`signCount` 回退时要不要锁住用户？知不知道 Spring Security 默认仓库是内存实现？丢失最后一个 Passkey 的用户怎么恢复？每一项都会变成真实的故障或账户接管。本文以 Spring Boot 4.2.1、Spring Security 7.2.1 和 WebAuthn Level 3 为基准，把这些决定整理成代码和策略。

1. 为什么要用 Passkey —— 同步与设备绑定 Passkey、威胁模型与 AAL 对比
2. WebAuthn Level 3（2026-08-25）—— Signals API、`getClientCapabilities()`、Client Hints、Related Origin Requests
3. BE/BS 标志与 `signCount` —— 如何设计克隆检测策略
4. Spring Security 7 `spring-security-webauthn` 实战实现与三个陷阱
5. Conditional UI、凭据管理与安全的账户恢复
6. 分阶段上线与迁移、运营审计与日志、上线前检查清单

## 1. 为什么要用 Passkey —— 同步与设备绑定 Passkey

### 1.1 公钥认证消除了什么，留下了什么

密码、OTP 和推送确认都依赖**共享秘密（shared secret）**：要么发送给服务器，要么由用户读出后输入。钓鱼网站可以原样接收这个秘密并转发给真正的服务，OTP 也抵挡不住实时的中间人（adversary-in-the-middle）转发。NIST SP 800-63B-4 §3.2.5 明确指出，需要用户手动输入认证器输出的 OTP 和带外方式**不具备抗钓鱼能力**。

Passkey 的签名对象是 `authenticatorData`（含 RP ID 哈希）与 `clientDataJSON` 哈希（含 origin 和 challenge）的拼接，因此攻击者无法在其他域名上复用在别处截获的签名。服务器用保存的公钥验证签名，并检查 challenge 是否为本会话签发、origin 是否在精确白名单中、RP ID 哈希是否匹配。这几项合起来提供了**抗钓鱼、抗重放和验证者名称绑定**。

但 Passkey 并不能解决整个账户的安全问题。OWASP《Passkey Security Cheat Sheet》首先列出的局限是：

- 无法阻止攻击者利用**已被窃取的会话**添加自己的 Passkey。
- **恢复路径**薄弱时，攻击者可以绕过 Passkey 认证。
- 服务器把凭据记录错误关联到其他账户，就等于账户接管。
- 登录之后的授权、会话管理和应用漏洞是另外的问题。

所以登录成功后要立即轮换会话（短生命周期访问令牌和轮换刷新令牌的设计参见 [JWT 认证与 Refresh Token Rotation 实战设计](/zh/posts/jwt-refresh-token-design/)），添加或删除 Passkey 这类敏感变更要绑定最近重新认证和权限设计（[权限设计（RBAC、ABAC、ReBAC）实战](/zh/posts/authorization-rbac-abac-rebac-design/)）。

### 1.2 同步 Passkey（BE=1）与设备绑定 Passkey（BE=0）

WebAuthn 按认证器是否允许备份来划分凭据。认证器数据中的 **BE（Backup Eligibility）** 标志为 1，表示该凭据是可以复制或同步到多台设备的**多设备凭据**（iCloud 钥匙串、Google 密码管理器、1Password 等同步 Passkey）。BE 为 0 则是私钥不离开该认证器的**单设备凭据**（YubiKey 等安全密钥，绑定在 TPM 或安全芯片上的 Windows Hello、Android 设备绑定 Passkey）。

两者的安全特性不同。

| 项目 | 同步 Passkey（BE=1） | 设备绑定 Passkey（BE=0） |
|---|---|---|
| 私钥位置 | 凭据提供方的同步存储和终端设备 | 认证器内部（安全元件、安全密钥） |
| 便利性 | 丢失一台设备也能立刻从另一台登录 | 丢失认证器，该凭据即告失效，需要备用 |
| 主要威胁 | 提供方账户被盗、解锁设备被绕过、同步存储被入侵 | 设备或密钥丢失、实体被盗后暴力猜 PIN |
| `signCount` | 可能为 0 或非单调 | 通常单调递增 |
| `backupState`（BS） | 随备份设置 0↔1 变化 | 恒为 0 |
| NIST AAL3 | **不可用**（要求不可导出的密钥） | 具备硬件保护、UV 和抗钓鱼时可用 |

面向公众的服务几乎没有理由禁止同步 Passkey。让用户在丢失一台设备后还能从另一台登录，正是避免**恢复路径变成最薄弱环节**的最好办法。而对于金融、政务、内部管理员这类高保证路径（AAL3），应要求设备绑定 Passkey、硬件 attestation 和强制 UV。OWASP 也明确指出，同步 Passkey 能满足的保证级别是有限的。

### 1.3 保证级别（AAL）对比与选择标准

| 保证级别 | NIST SP 800-63B-4 要求 | 用 Passkey 满足的方法 |
|---|---|---|
| AAL1 | 单因素 | 仅用 Passkey（仅 UP）即可。比密码好，但不是 MFA |
| AAL2 | 多因素，允许可同步认证器 | 要求 Passkey + UV（生物识别或 PIN），并注册多个认证器和恢复码 |
| AAL3 | 硬件保护的不可导出私钥、抗钓鱼、认证意图 | BE=0 的设备绑定密钥 + 强制 UV。同步 Passkey 不能用于 AAL3 |

```mermaid
flowchart TD
  A["确定账户的保证级别<br/>与恢复策略"] --> B{"是否需要 AAL3 这类<br/>硬件级保证"}
  B -->|"是"| C["只允许设备绑定 Passkey<br/>BE=0、强制 UV<br/>安全密钥或 TPM"]
  B -->|"否"| D["允许同步 Passkey<br/>BE=1、iCloud 或 Google 密码管理器"]
  C --> E["注册两把以上备用密钥<br/>核对 attestation 与厂商策略"]
  D --> F["鼓励多设备、多提供方注册<br/>并强制恢复码"]
  E --> G["signCount 与 BS 只作参考信号<br/>恢复强度与登录一致"]
  F --> G
```

选择取决于三件事。第一，这个账户被攻破后损失有多大（AAL 要求）。第二，用户可能失去什么（设备、提供方账户）。第三，丢失后能走哪条路回来（恢复）。只回答第一个问题而忽略其余，就会出现“挂上了强 Passkey，却被弱邮箱恢复链接攻破”的情况。

### 1.4 上线前必须先定 RP ID 和 origin

Passkey 设计中最难回退的决定是 **RP ID**。它是凭据绑定的域名：注册在 `example.com` 的 Passkey 也能在 `app.example.com` 等子域使用，反过来不行。OWASP 建议使用**覆盖所有目标应用的最窄且稳定的域名**，避免无关子域共享同一份凭据——RP ID 范围内任意一个 origin 被入侵，整个范围都受影响。

- 服务器在注册和认证时必须使用**相同的期望 RP ID**，并按包含协议、主机和端口的**精确字符串白名单**校验 origin。绝不能用请求头（`Host` 或改写过的 `Origin`）推导期望 origin。
- 原生应用的 origin 因平台而异。Apple 上报的是 `https://<RP ID>` 形式，Android 上报的是 `android:apk-key-hash:<哈希>` 形式；两者都通过 `/.well-known/assetlinks.json`（Android）和 `/.well-known/apple-app-site-association` 中的 `webcredentials`（Apple）校验应用与域名的关联。这些文件也要与 origin 白名单一样纳入变更管理。
- HTTPS 是必须的（WebAuthn 只在安全上下文中可用）。证书续期与域名轮换可沿用 [TLS 1.3、mTLS 与 cert-manager 实战设计](/zh/posts/tls-mtls-cert-manager-production-design/) 的自动化模式。

## 2. WebAuthn Level 3 —— W3C Recommendation（2026-08-25）的主要变化

### 2.1 从 Level 2 到 Level 3

WebAuthn Level 3 于 2026 年 8 月 25 日成为 W3C Recommendation，自 2026 年 5 月 26 日的 Candidate Recommendation Snapshot 以来没有实质性修改。上一版是 2021 年 4 月 8 日 Recommendation 的 Level 2。Level 3 新增的主要内容：

- **JSON 序列化方法**：`credential.toJSON()`、`PublicKeyCredential.parseCreationOptionsFromJSON()`、`parseRequestOptionsFromJSON()`。服务器返回的 JSON 几乎可以直接传给 WebAuthn API，大大减少 base64url 转换代码。
- **条件中介（conditional mediation）**：认证（`get`）和注册（`create`）都能在用户名输入框的自动填充中显示 Passkey（见第 5 章）。
- **`getClientCapabilities()`**：RP 可以预先询问客户端支持哪些能力。
- **Signals API**：服务器可以把已删除的凭据或变更后的用户名信息同步给认证器的本地列表。
- **`PublicKeyCredentialHint`**：`security-key`、`client-device`、`hybrid` 提示。
- **Related Origin Requests**：通过 `/.well-known/webauthn` 把一个 RP ID 关联到多个域名 origin。
- **BE/BS 标志**：备份资格与当前备份状态写入规范（第 3 章）。
- **`topOrigin`**、`hybrid` 传输方式、Attestation Formats、PRF 扩展等。

需要注意 Level 3 的弃用项：注册选项中的 `publicKey.rp.name`、`publicKey.user.name`、`publicKey.user.displayName` 被标记为弃用，`tokenBinding` 改为保留字段。规范还建议不要在 `pubKeyCredParams` 中使用 `-9`（ESP256）、`-51`（ESP384）、`-52`（ESP512）和 `-19`（Ed25519）。

### 2.2 Signals API —— 对齐服务器与认证器的凭据状态

用户在服务页面上删除 Passkey 后，认证器（浏览器、操作系统、密码管理器）的本地列表里仍然保留这条凭据。下次登录时用户选中已删除的 Passkey，服务器作为未知凭据拒绝，用户反复碰壁。反过来，用户改了邮箱，认证器的自动填充还显示旧名字。Signals API 提供三个方法，让服务器把这类差异告知认证器。

| 方法 | 何时调用 | 输入 | 隐私 |
|---|---|---|---|
| `signalUnknownCredential` | 登录失败：服务器不认识该凭据时 | `{ rpId, credentialId }` | 未认证上下文也能调用；不传完整列表和 user handle，避免账户枚举泄露 |
| `signalAllAcceptedCredentials` | 已认证会话中删除或变更凭据之后 | `{ rpId, userId, allAcceptedCredentialIds }` | 会传完整列表，**只能在已认证状态调用**。规范在用户已认证时优先推荐它而非 `signalUnknownCredential` |
| `signalCurrentUserDetails` | 已认证会话中修改姓名或显示名之后 | `{ rpId, userId, name, displayName }` | 仅限已认证。更新认证器的 `otherUI` |

三个方法都返回 `Promise<undefined>`。它们不会返回认证器是否真的修改了列表，只有 base64url 解码失败或 RP ID 校验失败这类输入错误才会 reject。因此可以当作 fire-and-forget 调用，失败也不要阻塞用户流程。最重要的是**先在服务器端吊销凭据**。Signals 只是对齐认证器本地状态的辅助手段，不能代替服务器的凭据失效。

```js
async function hasCapability(key) {
  if (typeof PublicKeyCredential.getClientCapabilities !== "function") return false;
  const caps = await PublicKeyCredential.getClientCapabilities();
  return caps[key] === true;
}

// 登录刚被拒绝后：告诉客户端服务器不认识这条凭据
async function signalUnknownCredential(credentialId) {
  if (!(await hasCapability("signalUnknownCredential"))) return;
  await PublicKeyCredential.signalUnknownCredential({
    rpId: "example.com",
    credentialId, // base64url
  });
}

// 在已认证的凭据管理页删除 Passkey 后：发送剩余列表
async function syncAcceptedCredentials(userId, remainingCredentialIds) {
  if (!(await hasCapability("signalAllAcceptedCredentials"))) return;
  await PublicKeyCredential.signalAllAcceptedCredentials({
    rpId: "example.com",
    userId, // base64url user handle
    allAcceptedCredentialIds: remainingCredentialIds,
  });
}

// 修改姓名之后
async function syncUserDetails(userId, name, displayName) {
  if (!(await hasCapability("signalCurrentUserDetails"))) return;
  await PublicKeyCredential.signalCurrentUserDetails({
    rpId: "example.com",
    userId,
    name,
    displayName,
  });
}
```

```mermaid
sequenceDiagram
  participant B as 浏览器
  participant RP as 依赖方服务器
  participant A as 认证器
  B->>RP: 尝试用 Passkey 登录
  RP-->>B: 以未知 credentialId 拒绝
  Note over B,RP: 未认证时也能调用 signalUnknownCredential
  B->>A: signalUnknownCredential rpId credentialId
  A-->>A: 在本地列表中隐藏该 Passkey
  Note over B,A: 不返回是否处理成功
  B->>RP: 在已认证的管理页中删除
  RP-->>B: 剩余凭据完整列表
  B->>A: signalAllAcceptedCredentials rpId userId 列表
  A-->>A: 移除列表中不存在的凭据
  B->>A: signalCurrentUserDetails 同步姓名变更
```

### 2.3 `getClientCapabilities()` —— 功能检测与渐进增强

`PublicKeyCredential.getClientCapabilities()` 不接受参数，返回能力键到布尔值的记录。键按字典序排序，**缺少某个键表示“未知”**（不等于 false）。客户端还应为其实现的每个扩展添加 `extension:<扩展 ID>` 键，值为 `true`。

| 能力键 | 为 true 的含义 | UI 中的用法 |
|---|---|---|
| `conditionalGet` | 认证的条件中介（自动填充登录） | 在 `autocomplete="username webauthn"` 字段中显示 Passkey |
| `conditionalCreate` | 注册的条件中介 | 密码登录后引导升级为 Passkey |
| `hybridTransport` | 通过手机进行混合传输 | 桌面端提示“用手机登录” |
| `passkeyPlatformAuthenticator` | 平台认证器的 Passkey（本地或混合） | 显示默认的 Passkey 登录按钮 |
| `userVerifyingPlatformAuthenticator` | 支持 UV 的平台认证器 | 引导使用生物识别或 PIN 的 Passkey |
| `relatedOrigins` | 支持 Related Origin Requests | 启用多域名流程 |
| `signalAllAcceptedCredentials` | 支持 Signals API | 删除后同步 |
| `signalCurrentUserDetails` | 支持 Signals API | 改名后同步 |
| `signalUnknownCredential` | 支持 Signals API | 登录失败后清理 |

```js
const caps = (await PublicKeyCredential.getClientCapabilities?.()) ?? {};
if (caps.conditionalGet) {
  startConditionalPasskeyLogin(); // 5.1 节：在自动填充中显示 Passkey
} else {
  showPasskeyButton();             // 回退到普通 Passkey 登录按钮
}
```

能力检测用于决定“有了更好”的功能是否开启。Passkey 登录本身的安全校验，无论客户端报告什么都必须在服务器端保持一致。

### 2.4 Client Hints —— `security-key`、`client-device`、`hybrid`

Level 3 新增了 `hints` 数组，RP 借此告诉用户代理哪种方式最自然：`security-key`（实体安全密钥）、`client-device`（本机平台认证器）、`hybrid`（通过手机的混合传输）。

- 提示**不是要求**，也不约束用户代理。按偏好从高到低发送，互相矛盾时**以第一个为准**；更具体的提示放在更笼统的前面。
- 提示可能与 `transports` 或 `authenticatorAttachment` 冲突，冲突时**提示优先**。可发现凭据的 `transports` 可能为空，这时提示是表达意图的唯一途径。
- 不认识该字段的旧浏览器会忽略它。为了让旧浏览器也理解意图，建议同时设置 `authenticatorSelection.authenticatorAttachment`（`platform` 或 `cross-platform`）。

```js
const publicKey = {
  ...optionsFromServer,
  hints: ["client-device", "hybrid"], // 内置认证器优先，其次手机
};
await navigator.credentials.get({ publicKey });
```

基准版本 Spring Security 7.2.1 的选项构建器没有 `hints` 字段。要使用提示，可以在前端给服务器返回的选项对象补上 `hints`，或者自建选项端点。

### 2.5 Related Origin Requests —— 多个域名共用同一个 Passkey

WebAuthn 默认把调用方 origin 的 effective domain 作为 RP ID。要让 `www.example.com` 和 `login.example.com` 共用一个 Passkey，以前只能把父域（`example.com`）设为 RP ID 并让所有子域共享。Level 3 的 **Related Origin Requests** 允许在 RP ID 域名下放置一个小 JSON 文件，显式列出其他 origin。

`https://example.com/.well-known/webauthn`：

```json
{
  "origins": [
    "https://app.example.com",
    "https://login.example.com"
  ]
}
```

- 客户端必须**在不带凭据和 referrer 的情况下通过 HTTPS** 获取 `https://<rpId>/.well-known/webauthn`，重定向后的状态码须为 200，`Content-Type` 为 `application/json`，正文是含 `origins` 字符串数组的 JSON 对象，否则抛出 `SecurityError`。
- 客户端策略可能限制可注册域名标签的数量（`maxLabels`）。客户端不支持 Related Origin Requests 时，RP ID 与调用方 origin 不同的请求会以 `SecurityError` 失败。
- 服务器端仍然要用**精确白名单**校验 `origin`。在 Spring Security 中写 `webAuthn((webAuthn) -> webAuthn.allowedOrigins("https://app.example.com", "https://login.example.com"))`。`/.well-known/webauthn` 文件本身也要纳入变更管理，不要放得比必要更宽。

## 3. BE/BS 标志与 `signCount` —— 设计克隆检测策略

### 3.1 authenticator data 结构与标志位

断言响应中的 `authenticatorData` 是至少 37 字节的二进制结构。

| 字段 | 长度 | 内容 |
|---|---|---|
| `rpIdHash` | 32 字节 | 凭据绑定的 RP ID 的 SHA-256 |
| `flags` | 1 字节 | 见下表 |
| `signCount` | 4 字节 | 签名计数器（32 位无符号大端整数） |
| `attestedCredentialData` | 可变 | 仅注册时，`AT`（bit 6）为 1 |
| `extensions` | 可变 | 仅 `ED`（bit 7）为 1 时 |

`flags` 位（bit 0 为最低位）：

| 位 | 名称 | 含义 |
|---|---|---|
| 0 | UP | 用户在场（触摸、生物识别确认等）。认证必须为 1 |
| 1 | RFU1 | 保留 |
| 2 | UV | 认证器已在本地验证用户（生物识别或 PIN） |
| 3 | BE | **Backup Eligibility** —— 该凭据是否允许备份或同步 |
| 4 | BS | **Backup State** —— 当前是否已备份 |
| 5 | RFU2 | 保留 |
| 6 | AT | 含 attested credential data（注册） |
| 7 | ED | 含扩展数据 |

UP 与 UV 含义不同。UP 表示“有人触碰了认证器”，UV 表示“认证器用 PIN 或生物识别验证了用户”。正如 OWASP 强调的，如果不请求 UV 也不校验 UV 位，Passkey 就只是持有单因素（仅 UP）。WebAuthn Level 3 保持认证器数据的二进制布局，同时把 BE、BS 位定为标准字段。

### 3.2 BE/BS 组合与变化 —— 不可变的标志与可变的状态

规范允许四种组合中的三种。

| BE | BS | 含义 | RP 应做的事 |
|---|---|---|---|
| 0 | 0 | 单设备凭据（设备绑定） | 丢失设备即失去凭据。提示注册追加认证器并准备恢复路径 |
| 0 | 1 | **不允许** | 篡改或缺陷信号。认证失败 |
| 1 | 0 | 多设备（可备份）但当前未备份 | 信息性 |
| 1 | 1 | 多设备且当前已备份 | 有利于可用性与恢复。可考虑引导移除密码 |

关键规则是：**BE 在凭据创建时确定，之后不得改变（MUST NOT change）**。BS 则会因为用户开关备份或备份服务故障而正常变化。

- **BE 0→1 变化**：不可变值被改动，是强烈的篡改或克隆信号。应视该凭据不可信，调查或要求重新注册。
- **BS 0→1**：表示该凭据现在能抵御设备丢失。规范说 RP 可以引导提升账户安全性（例如移除密码）。
- **BS 1→0**：备份被关闭或备份服务出问题。规范建议 RP 引导用户验证其他认证因素，若没有则提示添加其他认证器。

WebAuthn4J 在认证时如果保存的 BE 与本次提交的 BE 不一致会抛出 `BadBackupEligibleFlagException`，并在注册和认证中以 `IllegalBackupStateException` 拒绝 `BE=0, BS=1` 组合。这些校验默认开启。

### 3.3 `signCount` —— 对同步 Passkey 不能无条件拒绝

`signCount` 原本是发现克隆认证器的辅助信号。规范规则如下：

- 未实现计数器的认证器始终把 `signCount` 设为 0。
- RP 保存上次验证的值；**只要两者之一非零且新值小于等于保存值**，就视为克隆、故障或处理顺序颠倒的信号。
- 规范明确说克隆检测是“信号而非证据”。此时是更新计数器还是让认证失败，属于 **RP 自己的策略**。
- 同步凭据会在多个认证器实例中使用，计数器可能并非严格单调。OWASP 建议不要仅凭计数器异常就自动锁定所有用户，而应结合其他风险信号评估。

因此实际策略应按 BE 区分。

| 保存值 | 新值 | BE | 解释 | 策略 |
|---|---|---|---|---|
| 0 | 0 | 任意 | 无计数器的认证器，或同步 Passkey 的 0/0 | 正常，跳过计数器校验 |
| S | > S | 任意 | 正常递增 | 正常，更新保存值 |
| S（>0） | ≤ S 或 0 | 1 | 同步、恢复或多设备使用时可能非单调 | **不得拒绝。** 仅记录信息事件并计入风险评分 |
| S（>0） | ≤ S（非零） | 0 | 可能克隆、故障或响应乱序 | 记录风险事件。按策略要求重新认证、通知或临时限制 |
| 0 | 0 | 0 | 未实现计数器的安全密钥 | 正常 |
| — | BE 0→1 变化 | — | 不可变标志被篡改 | 强烈克隆信号。停止信任该凭据并调查 |

```java
enum CounterDecision { OK, UPDATE, ANOMALY }

CounterDecision checkCounter(long stored, long presented, boolean backupEligible) {
    if (presented == 0 && stored == 0) {
        return CounterDecision.OK; // 无计数器的认证器，或同步 Passkey 的 0/0
    }
    if (presented > stored) {
        return CounterDecision.UPDATE;
    }
    if (backupEligible) {
        // BE=1：同步、备份恢复或多设备使用导致非单调可能是正常的
        return CounterDecision.OK; // 不拒绝，只作为信号记录
    }
    // BE=0 且已有保存值，但新值变小或相等：可能克隆、故障或乱序
    return CounterDecision.ANOMALY;
}
```

处理乱序也很常见。同一凭据的两个请求几乎同时到达，后到达的先被处理，计数器看起来就变小了。可以按凭据串行化处理，或者检测到异常时不锁定账户，而是结合最近认证历史判断。

### 3.4 Spring Security 7.2.1 与 WebAuthn4J 的默认行为和调整点

准确了解基准版本的行为，才知道该在哪里改策略。

- Spring Security 的 `Webauthn4JRelyingPartyOperations` 默认使用 `WebAuthnManager.createNonStrictWebAuthnManager()`。这里的 “non-strict” 指 **attestation 校验宽松**，计数器校验仍然严格。
- WebAuthn4J 的 `AuthenticationDataVerifier` 检查 `presentedSignCount > 0 || storedSignCount > 0`，新值小于等于保存值时，默认处理器（`DefaultCoreMaliciousCounterValueHandler`）抛出 `MaliciousCounterValueException`，**认证失败**。也就是说默认连上表“BE=1 非单调”一行也会拒绝。不过同步 Passkey 一直发送 0 的 0/0 情况不触发该条件，可以通过。
- 要采用宽松策略，可以替换 `WebAuthnManager` 的验证器：用 `manager.getAuthenticationDataVerifier().setMaliciousCounterValueHandler(...)` 安装不抛异常的处理器，再通过 `Webauthn4JRelyingPartyOperations#setWebAuthnManager(...)` 传入这个 manager。
- 另外，7.2.1 的 `authenticate()` 在认证成功后只把 **`lastUsed` 和 `signatureCount`** 写回仓库。WebAuthn4J 内部也会更新 BS 和 UV 初始化值，但 Spring Security 不会把那些值重新保存。如果策略要用到 BS 变化（1→0、0→1），可以给 `WebAuthnRelyingPartyOperations` 包一层装饰器，从 `request.getResponse().getAuthenticatorData()` 的第 33 个字节（`flags`）读取 BE、BS 位并自行保存和比较。

```java
WebAuthnManager manager = WebAuthnManager.createNonStrictWebAuthnManager();
manager.getAuthenticationDataVerifier().setMaliciousCounterValueHandler((authenticationObject) -> {
    long stored = authenticationObject.getAuthenticator().getCounter();
    long presented = authenticationObject.getAuthenticatorData().getSignCount();
    // 结合 BE/BS 应用策略。这里只记录日志并放行。
    log.warn("non-increasing signCount stored={} presented={}", stored, presented);
});

Webauthn4JRelyingPartyOperations operations = new Webauthn4JRelyingPartyOperations(
        userEntities, userCredentials, rpEntity, allowedOrigins);
operations.setWebAuthnManager(manager);
```

## 4. Spring Security 7 `spring-security-webauthn` 实战实现与三个陷阱

### 4.1 版本基线与依赖

截至 2026 年 12 月 22 日确认的版本如下。

| 组件 | 版本 | 日期 | 说明 |
|---|---|---|---|
| WebAuthn | Level 3（W3C Recommendation） | 2026-08-25 | 自 2026-05-26 CR 以来无实质性修改 |
| Spring Boot | `4.2.1` | 2026-12-18 | 管理 Spring Security 7.2.1 与 Framework 7.1.1 |
| Spring Security | `7.2.1` | 2026-12-18 | 提供 `spring-security-webauthn` 制品 |
| WebAuthn4J | `0.31.11.RELEASE` | 2026-10-02 | Spring Security 7.2.1 管理的版本 |
| WebAuthn4J 最新 | `0.32.1.RELEASE` | 2026-11-30 | 如需升级请显式覆盖并验证 |

从 Spring Security 7.0 起，WebAuthn 相关类从 `spring-security-web` 拆分为独立模块 `spring-security-webauthn`（包名仍为 `org.springframework.security.web.webauthn.*`）。添加依赖：

```xml
<dependency>
  <groupId>org.springframework.security</groupId>
  <artifactId>spring-security-webauthn</artifactId>
</dependency>
```

Spring Boot 对 WebAuthn **没有**自动配置属性（`spring.security.webauthn.*`）。检查 Boot 4.2.1 的自动配置元数据，webauthn 相关键一个都没有。只能通过 Java DSL 和 Bean 配置，而且必须有 `UserDetailsService` Bean（没有会以 `Missing UserDetailsService Bean` 异常启动失败）。

### 4.2 最小配置 —— Java DSL 与六个默认端点

```java
@Bean
SecurityFilterChain filterChain(HttpSecurity http) {
    http
        .authorizeHttpRequests((authorize) -> authorize
            .requestMatchers("/login", "/webauthn/authenticate/options", "/login/webauthn").permitAll()
            .requestMatchers("/webauthn/register/**").authenticated()
            .anyRequest().authenticated())
        .formLogin(withDefaults())
        .webAuthn((webAuthn) -> webAuthn
            .rpId("example.com")
            .rpName("Example")
            .allowedOrigins("https://example.com", "https://app.example.com"));
    return http.build();
}

@Bean
UserDetailsService userDetailsService(UserRepository users) {
    return (username) -> users.findByEmail(username)
        .map((user) -> User.withUsername(user.getEmail())
            .password(user.getPasswordHash())
            .roles("USER")
            .build())
        .orElseThrow(() -> new UsernameNotFoundException(username));
}
```

`webAuthn(...)` DSL 注册六个默认端点。

| 方法与路径 | 过滤器 | 作用 |
|---|---|---|
| `POST /webauthn/register/options` | `PublicKeyCredentialCreationOptionsFilter` | 为已登录用户生成注册选项。challenge 默认存入 `HttpSession` |
| `POST /webauthn/register` | `WebAuthnRegistrationFilter` | 校验 attestation 并保存凭据 |
| `DELETE /webauthn/register/{id}` | `WebAuthnRegistrationFilter` | 校验所属权（`CredentialRecordOwnerAuthorizationManager`）后删除 |
| `POST /webauthn/authenticate/options` | `PublicKeyCredentialRequestOptionsFilter` | 生成认证选项（challenge、`allowCredentials`） |
| `POST /login/webauthn` | `WebAuthnAuthenticationFilter` | 校验断言。成功返回 `{"authenticated": true, "redirectUrl": "/"}` |
| `GET /webauthn/register` | `DefaultWebAuthnRegistrationPageGeneratingFilter` | 默认注册管理页。用 `disableDefaultRegistrationPage(true)` 关闭 |

默认生成选项为 `userVerification: preferred`、`residentKey: required`（可发现凭据）、`attestation: none`、`pubKeyCredParams` 为 EdDSA（`-8`）、ES256（`-7`）、RS256（`-257`）、`timeout` 5 分钟、`extensions.credProps: true`。注册与认证按以下顺序流转。

```mermaid
sequenceDiagram
  participant B as 浏览器
  participant S as Spring Security 过滤器
  participant W as WebAuthn4J
  participant DB as JDBC 仓库
  B->>S: POST /webauthn/register/options
  S->>W: 生成注册选项
  W-->>B: challenge rpId pubKeyCredParams
  B->>S: POST /webauthn/register attestationObject
  S->>W: 校验 challenge origin rpIdHash UP UV
  W->>DB: 保存 user_entities user_credentials
  B->>S: POST /webauthn/authenticate/options
  S-->>B: challenge allowCredentials
  B->>S: POST /login/webauthn assertion
  S->>W: 校验签名 signCount BE BS
  W->>DB: 更新 signature_count last_used
  S-->>B: 200 authenticated true 与 FACTOR_WEBAUTHN
```

认证成功后，`WebAuthnAuthenticationProvider` 会在 `UserDetails` 的权限中加入 `FactorGrantedAuthority.WEBAUTHN_AUTHORITY`（`FACTOR_WEBAUTHN`）。可以用它保护仅允许 Passkey 进入的路径或要求 step-up。

```java
.authorizeHttpRequests((authorize) -> authorize
    .requestMatchers("/admin/security/**")
        .hasAuthority(FactorGrantedAuthority.WEBAUTHN_AUTHORITY)
    .anyRequest().authenticated())
```

`WebAuthnConfigurer` 为缺少 `FACTOR_WEBAUTHN` 的认证配置了默认入口，会跳到 `/login` 而不是返回 403，引导密码登录的用户完成 Passkey 认证。

### 4.3 陷阱 1：默认仓库是内存实现 —— 重启后凭据全消失

只配置 `webAuthn(...)` 时，Spring Security 会创建 `MapPublicKeyCredentialUserEntityRepository` 和 `MapUserCredentialRepository`。启动正常，也没有警告日志，但**每次重启都会清空所有已注册凭据**。一次发布就得让用户重新注册，而这个陷阱在测试里不明显，往往第一次上生产就暴露。

注册两个 JDBC 仓库 Bean。

```java
@Bean
PublicKeyCredentialUserEntityRepository userEntities(JdbcOperations jdbc) {
    return new JdbcPublicKeyCredentialUserEntityRepository(jdbc);
}

@Bean
UserCredentialRepository userCredentials(JdbcOperations jdbc) {
    return new JdbcUserCredentialRepository(jdbc);
}
```

schema DDL 放在 `spring-security-web` 制品里：PostgreSQL 版为 `org/springframework/security/user-credentials-schema-postgres.sql`，通用版为 `user-credentials-schema.sql`，用户实体为 `user-entities-schema.sql`。表有两张：`user_entities` 和 `user_credentials`。PostgreSQL 版 DDL 如下。

```sql
create table user_entities (
    id           varchar(1000) not null,
    name         varchar(100)  not null,
    display_name varchar(200),
    primary key (id)
);

create table user_credentials (
    credential_id                varchar(1000) not null,
    user_entity_user_id          varchar(1000) not null,
    public_key                   bytea         not null,
    signature_count              bigint,
    uv_initialized               boolean,
    backup_eligible              boolean       not null,
    backup_state                 boolean       not null,
    authenticator_transports     varchar(1000),
    public_key_credential_type   varchar(100),
    attestation_object           bytea,
    attestation_client_data_json bytea,
    created                      timestamp,
    last_used                    timestamp,
    label                        varchar(1000) not null,
    primary key (credential_id)
);

-- findByUserId 按 user_entity_user_id 查询，但默认 DDL 没有索引
create index idx_user_credentials_user on user_credentials (user_entity_user_id);
```

几点实战说明。`JdbcUserCredentialRepository.save()` 先尝试 `UPDATE`，影响 0 行再 `INSERT`（不是原子 upsert，极少见的并发注册可能因主键约束失败）。默认 DDL 没有 `user_entity_user_id` 索引，按账户查凭据会全表扫描，因此要加上上面的索引。`credential_id` 是 `varchar(1000)` 主键，在某些数据库上可能触及索引键长度限制；上线前先确认约束，或者自行实现 `UserCredentialRepository` Bean，改用哈希键或 `BYTEA` 主键。

### 4.4 陷阱 2：定义 `WebAuthnRelyingPartyOperations` Bean 会让 DSL 的 rpId、rpName、allowedOrigins 失效

`WebAuthnConfigurer` 会先查找 `WebAuthnRelyingPartyOperations` 类型的 Bean，存在时**直接使用该 Bean**，不会用 DSL 中的 `rpId`、`rpName`、`allowedOrigins` 新建实例。如果为了定制（例如强制 UV、计数器策略）定义了它，就必须把这些设置也直接传进 Bean。

```java
@Bean
WebAuthnRelyingPartyOperations relyingPartyOperations(
        PublicKeyCredentialUserEntityRepository userEntities,
        UserCredentialRepository userCredentials) {
    // 注意：只要这个 Bean 存在，webAuthn((w) -> w.rpId(...).allowedOrigins(...)) 就不会生效
    PublicKeyCredentialRpEntity rp = PublicKeyCredentialRpEntity.builder()
            .id("example.com")
            .name("Example")
            .build();
    return new Webauthn4JRelyingPartyOperations(
            userEntities, userCredentials, rp,
            Set.of("https://example.com", "https://app.example.com"));
}
```

只写 DSL 不定义 Bean，前面的默认值会生效；一旦定义 Bean，这三项值就悄悄失效。上线前留一个检查实际响应中 `rp.id` 和 origin 校验的测试会更稳妥。

### 4.5 陷阱 3：默认值造成的安全落差 —— UV preferred、residentKey required、attestation none

默认值是为了“演示能直接跑起来”调好的。与生产策略不同之处如下。

- **`userVerification: preferred`**：RP 偏好 UV 但不会因此失败。服务器在认证器确认时不**校验 UV 位**，所以 Passkey 只是持有单因素。需要 MFA 或 AAL2 以上时应改为 `required` 并校验 UV 位。
- **`residentKey: required`**：要求可发现凭据，从而支持无用户名（usernameless）登录和 Conditional UI。也可以改成 `discouraged` 或 `preferred`，但那样就需要填充 `allowCredentials` 的流程。
- **`attestation: none`**：适合大多数面向公众的服务（OWASP 也建议在没有明确监管或企业需求时尽量少用 attestation）。企业或管理员路径若需要限制认证器型号，应作为单独策略处理。
- **`pubKeyCredParams`**：默认为 EdDSA、ES256、RS256。OWASP《Passkey Security Cheat Sheet》（2026 年 12 月）建议按凭据记录签名算法，把注册算法列表（`pubKeyCredParams`）做成可配置并按偏好排序，在客户端、认证器、验证器都支持时优先提供 ML-DSA（COSE `-48`、`-49`、`-50`），传统算法偏好 ES384（`-35`），并让 EdDSA（`-8`）进入退役计划。算法策略只影响新注册，所以要记录每个凭据保存的算法来判断是否替换。

DSL 没有修改 `userVerification` 的方法。推荐使用 `Webauthn4JRelyingPartyOperations` 的选项定制器。

```java
Webauthn4JRelyingPartyOperations operations = new Webauthn4JRelyingPartyOperations(
        userEntities, userCredentials, rp, allowedOrigins);

operations.setCustomizeCreationOptions((options) -> options
        .authenticatorSelection(AuthenticatorSelectionCriteria.builder()
                .residentKey(ResidentKeyRequirement.REQUIRED)
                .userVerification(UserVerificationRequirement.REQUIRED)
                .build())
        .attestation(AttestationConveyancePreference.NONE));

operations.setCustomizeRequestOptions((options) -> options
        .userVerification(UserVerificationRequirement.REQUIRED));
```

把这个实例注册为 `WebAuthnRelyingPartyOperations` Bean 时，陷阱 4.4 同样适用：rp 和 origin 要直接传给构造函数，不能依赖 DSL 的 `rpId`、`allowedOrigins`。

还有一点：密码登录成功后通过 Conditional Create 升级 Passkey 的流程，规范允许在 `mediation: "conditional"` 时把 `requireUserPresence` 和 `requireUserVerification` **都设为 false**。但 Spring Security 7.2.1 的 `Webauthn4JRelyingPartyOperations` 在注册校验中硬编码传入 `userPresenceRequired = true`。要实现条件创建，需要自定义 `WebAuthnRelyingPartyOperations`，自行控制 `RegistrationParameters` 的这个标志。

### 4.6 Jackson 3 与 Safari 安全密钥的陷阱，7.0.4 修复

Spring Boot 4 默认使用 Jackson 3。Spring Security 7.0.0～7.0.3 在 Safari 用 FIDO2 安全密钥进行 Passkey 认证时会失败（#18643，2026-02-05 报告，2026-03-16 关闭）。Safari 在使用安全密钥认证时，会把未请求的 `appid` 扩展结果放进 `getClientExtensionResults()` 发送。当时 Jackson 3 开启了 `DeserializationFeature.FAIL_ON_TRAILING_TOKENS`，而 `AuthenticationExtensionsClientOutputsDeserializer` 跳过了未知扩展后无法处理剩余 token，导致反序列化失败。

7.0.4 给这个反序列化器加上了 `parser.skipChildren()` 解决了问题（7.0.3 没有），7.2.1 也已包含。同一个 7.0.4 还加入了针对 `WebAuthnAuthentication` 的 Jackson Mixin（#18878），用于 Spring Authorization Server 搭配 `JdbcOAuth2AuthorizationService` 时序列化 Passkey 认证对象。使用 Passkey 的服务应选择 7.0.4 及以上（基准 7.2.1），并在测试中保留 Safari + YubiKey 这类真实组合的认证用例。

## 5. Conditional UI、凭据管理与安全的账户恢复

### 5.1 Conditional UI —— 从自动填充登录

Conditional UI 在用户名输入框获得焦点时，把 Passkey 显示在浏览器的自动填充列表里。用户不必点击“用 Passkey 登录”按钮，也能与密码输入框共存。服务器的校验策略仍然是同一个认证流程。

```html
<form method="post" action="/login">
  <label for="username">邮箱</label>
  <input id="username" name="username" type="text"
         autocomplete="username webauthn" autofocus>
  <button type="submit">登录</button>
</form>
```

```js
async function startConditionalPasskeyLogin() {
  const caps = (await PublicKeyCredential.getClientCapabilities?.()) ?? {};
  if (!caps.conditionalGet) return; // 不支持：只显示普通 Passkey 按钮

  const options = await fetch("/webauthn/authenticate/options", {
    method: "POST",
    headers: { "X-CSRF-TOKEN": csrfToken },
  }).then((res) => res.json());

  const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
  const controller = new AbortController();

  try {
    const credential = await navigator.credentials.get({
      publicKey,
      mediation: "conditional",
      signal: controller.signal,
    });
    await fetch("/login/webauthn", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-TOKEN": csrfToken },
      body: JSON.stringify(credential.toJSON()),
    });
  } catch (err) {
    if (err.name !== "AbortError") console.error(err);
  }
}
```

- `parseRequestOptionsFromJSON`、`parseCreationOptionsFromJSON`、`toJSON` 是 Level 3 的 JSON 方法。在不支持的浏览器上，需要手动对 `challenge`、`allowCredentials[].id`、`user.id` 做 base64url 解码，并把响应编码为 base64url。
- 用户离开登录页或切换到其他流程时，用 `AbortController#abort()` 结束条件请求。
- 必须使用可发现凭据（`residentKey: required`、`allowCredentials` 为空）才能无用户名登录。先输用户名的流程中，`allowCredentials` 只放该账户的凭据 ID，并用通用响应和一致的时序避免泄露账户是否存在。
- Conditional UI 本身就是“同一个认证流程的另一种开始方式”，不能单独设置校验策略。

### 5.2 凭据管理页 —— 添加、删除、改名

注册 Passkey 属于敏感的账户变更。OWASP 要求凭据管理与认证同等重视。

| 操作 | 控制 |
|---|---|
| 列表 | 显示用户自定义标签、创建时间、最后使用时间、传输方式（internal、hybrid、usb、nfc）、BE/BS、算法。**原生 credential ID 和 user handle 不出现在页面、URL 或日志中** |
| 添加 | 要求最近重新认证（重新登录或刚刚用 Passkey 认证），仅靠长期会话 Cookie 不够。校验 CSRF token，新凭据只绑定到**服务器会话的账户**（不信任客户端传来的账户标识） |
| 删除 | 校验所属权并要求最近重新认证，服务器立即吊销。若是**最后一个凭据**，先警告并引导签发恢复码或添加其他认证器 |
| 改名 | 所属权校验与审计记录 |
| 通知 | 添加、删除、改名、恢复都要通过已有可信通道（应用内、邮件、推送）通知用户。若接入外部 Webhook 通知，遵循 [Webhook 实战设计](/zh/posts/webhook-design/) 的签名、SSRF、重试规则 |
| Signals 联动 | 删除后调用 `signalAllAcceptedCredentials`，登录失败后调用 `signalUnknownCredential`，改名后调用 `signalCurrentUserDetails` |

把已有凭据 ID 放进 `excludeCredentials` 能减少同一认证器的重复注册，但服务器仍需单独强制 credential ID 唯一。若同一 credential ID 出现在另一个账户上，应作为错误调查。

### 5.3 安全的账户恢复 —— 最弱路径决定整体强度

即便全面启用 Passkey，只要“忘记密码”还能通过邮件链接恢复账户，攻击者就会从那里进来。OWASP 与 NIST SP 800-63B-4 要求按以下原则设计恢复：

- 有**其他已注册 Passkey** 时用它恢复（最强路径）。
- 另行安全保管的**一次性恢复码**：保存哈希、只用一次、允许用户重新生成。
- 什么都不剩时，采用与风险相称的高保证**人工审核身份流程**，并加延迟、额外核验和可信通道通知。
- **Passkey 失败时不要静默回退到 SMS/OTP。** NIST SP 800-63B-4 §3.2.5 认为手输 OTP 和带外验证码不具备抗钓鱼能力。确需回退时，不要藏在默认错误处理里，而是做成**明确、有记录、有文档的路径**，并对高风险账户禁用（MFA 降级攻击）。
- 恢复完成后轮换会话，有怀疑时检查或吊销已有凭据，并通知用户。恢复后的高影响操作可要求延迟或额外核验。
- 对恢复尝试施加限流、风险评分和额外审核（[API Rate Limiting 实战设计](/zh/posts/api-rate-limiting-design/) 的分层键与令牌桶设计正好适用）。

```mermaid
flowchart TD
  A["Passkey 登录失败"] --> B{"是否还有其他<br/>已注册 Passkey"}
  B -->|"是"| C["用另一把 Passkey 重试<br/>轮换会话并通知"]
  B -->|"否"| D{"是否有一次性<br/>恢复码"}
  D -->|"是"| E["校验并消费一个恢复码<br/>检查剩余凭据"]
  D -->|"否"| F["人工审核身份核验<br/>延迟与可信通道通知"]
  F --> G["登录后强制注册新 Passkey<br/>轮换会话与凭据"]
  C --> H["禁止自动回退 SMS 或 OTP<br/>若有回退须明确并记录"]
  E --> H
  G --> H
```

恢复码用至少 80 位随机数生成，用慢哈希存储，并在一个事务中完成校验和消费。

```java
String issueRecoveryCode(Long accountId) {
    byte[] raw = new byte[10];                 // 80 位
    secureRandom.nextBytes(raw);
    String code = Base64.getUrlEncoder().withoutPadding().encodeToString(raw);
    String hash = passwordEncoder.encode(code); // Argon2id 等慢哈希
    recoveryCodeRepository.save(new RecoveryCode(accountId, hash, Instant.now(), null));
    return code; // 只在响应中展示一次，数据库和日志不保存明文
}

boolean consumeRecoveryCode(Long accountId, String code) {
    // 用 SELECT ... FOR UPDATE 加锁，只在 used_at 为 NULL 时校验并更新
    List<RecoveryCode> codes = recoveryCodeRepository.findUnusedForUpdate(accountId);
    for (RecoveryCode candidate : codes) {
        if (passwordEncoder.matches(code, candidate.hash())) {
            recoveryCodeRepository.markUsed(candidate.id(), Instant.now());
            return true; // 重新生成时吊销所有剩余恢复码
        }
    }
    return false;
}
```

## 6. 分阶段上线与迁移、运营审计与日志、检查清单

### 6.1 分阶段上线

不要一次性取消密码，而是分成让用户和运维都能适应的阶段。

1. **阶段 0 —— 设计**：确定 RP ID（最窄且稳定的域名）、精确 origin 白名单、HTTPS 与 HSTS、原生应用关联文件（`assetlinks.json`、`apple-app-site-association`），以及必要时 `/.well-known/webauthn`，并纳入变更管理。
2. **阶段 1 —— 密码 + Passkey 注册**：已登录用户在凭据管理页添加 Passkey（强制 UV、最近重新认证）。注册第一把后立即引导注册第二把；`BS` 从 0→1 时，可引导升级为移除密码。
3. **阶段 2 —— Passkey 登录**：同时提供 Conditional UI 和 Passkey 按钮。管理员、支付等敏感路径用 `FACTOR_WEBAUTHN` 权限保护，要求 Passkey step-up。保留密码登录。
4. **阶段 3 —— 移除密码（可选）**：从已经拥有恢复码和多把 Passkey 的用户开始关闭密码。保留邮件或 SMS 回退会让阶段 3 失去意义，应一并清理。

### 6.2 运营审计与日志 —— 该留什么，不该留什么

记录到足以调查认证失败和恢复尝试即可，绝不记录秘密。

| 记录事件 | 字段示例 |
|---|---|
| 注册、删除、改名 | 时间、账户 ID、凭据标签、传输方式、BE/BS、算法、请求来源（按策略记录 IP、UA） |
| 认证成功与失败 | 结果、通用原因码、已验证的账户 ID、凭据标签 |
| 计数器或 BE 异常 | 保存与提交的 `signCount`、BE/BS、采取的措施 |
| Signals 调用 | 调用的方法与结果（客户端日志） |
| 恢复 | 尝试、成功或失败、使用的路径、是否已通知 |

**不要记录**：challenge 值，`attestationObject`、`clientDataJSON`、`signature`、`authenticatorData` 原文，会话 ID，超出必要范围的原始 credential ID、user handle，恢复码与密码明文。

### 6.3 上线前检查清单

- [ ] 确定唯一 RP ID，注册与认证使用相同值。origin 用精确白名单校验，不从请求头推导。
- [ ] 启用 HTTPS 与 HSTS，原生应用关联文件与 origin 白名单纳入同样变更管理。
- [ ] challenge 用 CSPRNG 生成至少 16 字节，只用一次，绑定到期时间、ceremony 类型、会话或账户、RP ID、UV 策略。
- [ ] 服务器校验 `webauthn.create`/`webauthn.get` 类型、challenge、origin、RP ID 哈希、UP、所需的 UV、user handle 一致、签名、允许的算法。
- [ ] 所有校验通过后才保存凭据，并绑定到服务器会话的账户。强制 credential ID 唯一。
- [ ] 注册两个 JDBC 仓库 Bean（脱离内存默认值），DDL 与 `user_entity_user_id` 索引纳入迁移。
- [ ] 若直接定义 `WebAuthnRelyingPartyOperations` Bean，rpId、rpName、allowedOrigins 直接传给 Bean（DSL 值会被忽略）。
- [ ] AAL2 以上路径设置 `userVerification: required` 并校验 UV 位。用 `FACTOR_WEBAUTHN` 保护敏感路径。
- [ ] `signCount` 策略：BE=1 的非单调不拒绝；BE=0 且保存值>0 时计数器下降按策略记录或要求重新认证；BE 0→1 视为篡改。
- [ ] 使用 Spring Security 7.0.4 及以上（基准 7.2.1）。测试中保留 Safari + FIDO2 安全密钥认证。
- [ ] 鼓励注册多把 Passkey，阻止删除最后一个凭据，或先签发恢复码。
- [ ] Passkey 失败时不设自动 SMS/OTP 回退。恢复顺序：其他 Passkey → 一次性恢复码 → 经审核的身份核验。
- [ ] 凭据添加、删除、恢复附带最近重新认证、可信通道通知与结构化审计日志。
- [ ] 凭据列表隐藏原始 credential ID；日志不记录 challenge、签名、会话 ID。
- [ ] 失败响应保持通用，不区分账户或凭据是否存在，并施加限流（错误格式可用 [RFC 9457 Problem Details 设计](/zh/posts/spring-boot-error-handling-problem-details/) 统一）。
- [ ] 在浏览器与平台组合矩阵（iCloud 钥匙串 Safari、Chrome/Android Google 密码管理器、Windows Hello、YubiKey、混合手机）上测试注册、认证、删除与恢复（可复用 [Spring Boot 测试策略](/zh/posts/spring-boot-testing-strategy/) 的 Testcontainers 与 MockMvc 模式）。
- [ ] Signals API 先做能力检测再调用，且服务器端凭据吊销先发生。

---

Passkey 是比密码更强的认证手段，但能否在生产中安全运转，取决于协议之外的许多决定：哪些路径允许同步 Passkey 或设备绑定 Passkey；`signCount` 与 BE/BS 只作信号还是写进策略；是否避开了 Spring Security 的内存默认值和被悄悄忽略的 DSL 配置；恢复路径是否与认证同等强度。WebAuthn Level 3 的 Signals API 和 `getClientCapabilities()` 提供了对齐认证器与服务器状态的工具，Spring Security 7.2.1 也内置了 JDBC 仓库与 `FACTOR_WEBAUTHN`。剩下的工作，是把默认值换成自己的策略，并为丢失 Passkey 的用户准备好安全的回归通道。登录之后的会话与权限管理，可以继续阅读 [OAuth 2.0 与 OIDC 实战设计](/zh/posts/oauth2-oidc-pkce-bff-design/)、[JWT 认证与 Refresh Token Rotation 实战设计](/zh/posts/jwt-refresh-token-design/) 和 [权限设计（RBAC、ABAC、ReBAC）实战](/zh/posts/authorization-rbac-abac-rebac-design/)。
