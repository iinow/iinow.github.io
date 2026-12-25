---
layout: post
title: "邮件发送实战设计：SPF、DKIM、DMARC(RFC 9989)、RFC 8058、SES 退信处理与 Spring Mail"
summary: "RFC 9989 改动后的 DMARC、SPF 10 次查询限制与 DKIM 选择器轮换、RFC 8058 一键退订、SES v2 退信处理管道，以及 Spring Boot 4 邮件超时，一文梳理邮件发送实战设计。"
image: /img/og/transactional-email-spf-dkim-dmarc-ses-design-zh.png
image_alt: "邮件发送实战设计：SPF、DKIM、DMARC(RFC 9989)、RFC 8058、SES 退信处理与 Spring Mail"
category: 开发
lang: zh
ref: transactional-email-spf-dkim-dmarc-ses-design
permalink: /zh/posts/transactional-email-spf-dkim-dmarc-ses-design/
---

<dl class="facts">
  <div><dt>DMARC 标准</dt><dd>RFC 9989</dd></div>
  <div><dt>批量发送阈值</dt><dd>5,000<small>封/日</small></dd></div>
  <div><dt>垃圾邮件投诉率上限</dt><dd class="long">&lt;0.3%</dd></div>
  <div><dt>一键退订</dt><dd>RFC 8058</dd></div>
</dl>

邮件是后端所依赖的外部服务中最晚暴露问题的一环。等到验证邮件收不到才开始翻 DNS 的 TXT 记录，等用户开始把邮件移进垃圾箱时，域名信誉早已受损。代码没有抛出一个 `MailException`，照常返回 200，但接收方可能已经丢弃了邮件，或者根本就没发出去。

2026 年 5 月，IETF 在十一年后把 DMARC 提升为新的标准。**RFC 9989**（DMARC，Standards Track）取代了 RFC 7489 和 RFC 9091，聚合报告拆分为 RFC 9990，失败报告拆分为 RFC 9991。在此期间，Gmail、Yahoo 和 Microsoft 对每天发送 5,000 封以上的域名事实上强制要求 SPF、DKIM、DMARC 与一键退订，Amazon SES 也默认开启了账户级抑制列表（suppression list）。

本文以 **RFC 9989、RFC 7208、RFC 8058、Amazon SES v2 和 Spring Boot 4.2** 为基准，分六个部分梳理邮件发送上线前必须确定的设计。

1. 邮件认证的三大支柱 —— SPF、DKIM、DMARC（RFC 9989）与选择器轮换
2. 批量发送者要求 —— Gmail、Yahoo、Outlook 对比，投诉率，子域名设计
3. RFC 8058 一键退订 —— 请求头、DKIM 签名覆盖、服务器规则与令牌设计
4. Amazon SES v2 退信与投诉管道 —— 抑制列表与 `OnAccountSuppressionList` 陷阱
5. Spring Boot 4 `JavaMailSender` 实战设计 —— 无限超时、587/465、连接池、事务边界
6. 生产诊断、故障应对与 12 项检查清单

## 1. 邮件认证的三大支柱 —— SPF、DKIM、DMARC（RFC 9989）

### 1.1 三项检查看到的东西不同

邮件通过 SMTP 传输时，域名会出现在两个地方。一个是信封的 `MAIL FROM` 地址 —— 接收服务器记在 `Return-Path` 头里的 5321.MailFrom；另一个是正文头里的 `From:` —— 用户看到的 5322.From。三种认证各看各的。

| 检查 | 查看的域名 | 验证内容 | 规范 |
|---|---|---|---|
| SPF | 信封 `MAIL FROM` | 发信 IP 是否在该域名的允许列表中 | RFC 7208 |
| DKIM | 签名中的 `d=` | 头部和正文是否与签名摘要一致，能否用 `d=` 域名的公钥验证 | RFC 6376 |
| DMARC | 头部 `From:` | `From:` 域名是否与 SPF 或 DKIM 的认证域名**对齐（aligned）**，失败时应用 `p` 策略 | RFC 9989 |

核心是 **DMARC 对齐**。即使 SPF 通过，如果信封发件人是 `amazonses.com` 而 `From:` 是 `@mail.example.com`，组织域名不同，对齐失败。DKIM 同理，用 `d=amazonses.com` 签名就不会对齐。对齐有两个级别。

- **relaxed**（`r`，默认）：组织域名（organizational domain）相同即通过。`mail.example.com` 与 `example.com` 属于同一组织域名。
- **strict**（`s`）：子域名也必须完全一致。`From:` 为 `@mail.example.com` 时，签名必须是 `d=mail.example.com`。

Gmail、Yahoo、Outlook 都要求 SPF 或 DKIM 至少有一个在组织域名级别与 `From:` 对齐，并建议两者都对。SPF 在转发时容易失效，DKIM 在正文被修改时容易失效，所以标准做法是让**两者都与 `From:` 域名对齐**，这样其中一个失效时 DMARC 仍能通过。

### 1.2 SPF —— 10 次查询限制与悄无声息的 permerror

SPF 记录是每个域名一条以 `v=spf1` 开头的 TXT 记录。同一名称下有两条以上 `v=spf1` 记录时，RFC 7208 §4.5 直接判为 `permerror`。SPF 只作用于 `MAIL FROM` 域名，子域名不会继承父域的 SPF，所以每个发件域名都要有自己的记录。

实战中最常踩的是 RFC 7208 §4.6.4 的评估限制。

- **DNS 查询 10 次上限**：`include`、`a`、`mx`、`ptr`、`exists` 机制和 `redirect` 修饰符计入。`all`、`ip4`、`ip6`、`exp` 不计。嵌套 `include` 内的查询也计入全局总数，超过就是 `permerror`。
- **建议 void lookup 不超过 2 次**：返回空记录或 NXDOMAIN 的查询超过 2 次，按建议即判 `permerror`。一个拼错的 `include` 就会悄悄吃掉配额。
- **`mx` 与 `ptr` 的额外限制**：单个 `mx` 最多查询 10 条地址记录，`ptr` 属于 SHOULD NOT（不应使用）。
- **超过 10 次不等于 DMARC 失败**：SPF 返回 `permerror` 时，只要 DKIM 与 `From:` 对齐并通过，DMARC 仍会通过。所以 SPF 的毛病在 DKIM 兜着时被悄悄掩盖，等到更换 DKIM 签名者的那天才一起爆发。

实战应对有三点。第一，清理不再使用的供应商 `include`，能直接写 `ip4` 就写。第二，如果因为服务使用动态 IP 而需要把 include 展平（flatten），必须确认该服务变更 IP 时清单会同步更新。第三，把事务邮件和营销邮件拆到不同子域名，让各自的 SPF 保持简短。

```dns
; 事务邮件：Amazon SES（自定义 MAIL FROM 域名）
mail.example.com.     TXT  "v=spf1 include:amazonses.com ~all"
; 营销邮件：另一家 ESP
news.example.com.     TXT  "v=spf1 include:spf.example-esp.com ~all"
; 如果组织域名本身不发信，什么都不放反而更好
```

`~all`（softfail）与 `-all`（fail）在 DMARC 看来都属于认证失败。接入新供应商期间保持 `~all`，发信路径固定后再收紧到 `-all`。SES 如果不使用自定义 MAIL FROM 域名，信封发件人就是 `amazonses.com`，SPF 无法对齐，DMARC 对齐只能依赖 DKIM。

### 1.3 DKIM —— 选择器、签名范围与轮换

DKIM 对所选头部和正文的哈希签名，附在 `DKIM-Signature` 头中，接收方从 `<selector>._domainkey.<domain>` 的 TXT 取公钥验证。

```
DKIM-Signature: v=1; a=rsa-sha256; c=relaxed/relaxed;
        d=mail.example.com; s=ses2026a;
        h=from:to:subject:date:message-id:list-unsubscribe:list-unsubscribe-post;
        bh=...; b=...
```

```dns
ses2026a._domainkey.mail.example.com.  TXT  "v=DKIM1; k=rsa; p=MIIBIjANBg..."   ; 2048 位
```

关键是签名时机。签名之后哪怕改动一个字符的头部或正文，`bh=`/`b=` 都会失效。为点击追踪包装 URL、网关在签名后追加免责声明、中继后补退订头 —— 任意一项都会导致 DKIM 失败。**该改的全部改完，在最后一跳签名。**

**选择器轮换**是定期更换密钥的工作。因为选择器（`s=`）是 DNS 名称的一部分，同一域名可以同时发布多把公钥：先发布新选择器 → 把签名切到新选择器 → 旧选择器保留几天再删除。原因是队列中延迟投递的邮件仍带着旧选择器的签名。

- **Microsoft 365**：必须同时发布 `selector1._domainkey` 与 `selector2._domainkey` 两条 CNAME，同一时间只有一条用于签名。点击轮换后需要 **96 小时（4 天）** 新密钥才开始签名，期间不能再次轮换。2025 年 5 月之后添加的域名 CNAME 目标格式有变化，要用 `Get-DkimSigningConfig` 取得实际值再发布。
- **Google Workspace**：在管理控制台开启域名的 DKIM 认证并发布 2048 位密钥。Gmail 使用 `s=google` 等选择器，沿用 Workspace 管理的值即可。
- **Amazon SES Easy DKIM**：为三个令牌发布三条 CNAME，SES 就会用 **2048 位密钥自动签名和轮换**（默认值，可降到 1024，但 24 小时内只能切换一次）。托管区随区域与凭证而异，请使用 API 响应中的 `SigningHostedZone`。BYODKIM 只需一条 TXT 且可自由轮换，但从 BYODKIM 切到 Easy DKIM 期间身份处于 pending 状态时可能无签名发出，建议经由子域名过渡或在维护窗口切换。

另外，**DKIM2** 还不是标准。`draft-ietf-dkim-dkim2-spec-12`（2026-12-20）仍处于 WG Document 阶段、尚未进入 Working Group Last Call，所以现在不要发布 DKIM2 的 DNS 记录，保持现有 DKIM（RFC 6376）健康即可。

### 1.4 DMARC —— 从 RFC 7489 到 RFC 9989

DMARC 记录是 `_dmarc.<domain>` 的 TXT，包含 `From:` 域名策略（`p`）、子域名策略（`sp`）与报告地址（`rua`）。

```dns
_dmarc.example.com.       TXT  "v=DMARC1; p=quarantine; sp=reject; np=reject; adkim=s; aspf=s; rua=mailto:dmarc-reports@example.com; fo=1"
_dmarc.mail.example.com.  TXT  "v=DMARC1; p=reject; rua=mailto:dmarc-reports@example.com"
```

2026 年 5 月 20 日发布的 RFC 9989 做了如下改动。

| 项目 | RFC 7489（2015） | RFC 9989（2026-05） |
|---|---|---|
| 文档地位 | Informational | Standards Track，同时废止 RFC 9091 |
| 组织域名判定 | 依赖 Public Suffix List（PSL） | **DNS Tree Walk** 加 Public Suffix Domain（PSD） |
| 渐进实施 | `pct=0..100` | 移除 `pct`，改为 **`t=y`/`t=n`**（仅放宽一级） |
| 报告标签 | `rf`、`ri` | 移除；聚合报告为 RFC 9990，失败报告为 RFC 9991 |
| 不存在的子域名 | 无 | **`np=`**（Non-existent subdomain Policy） |
| PSD 标识 | RFC 9091（实验性） | 整合为 **`psd=y`/`psd=n`** 标签 |

**DNS Tree Walk** 先查 `_dmarc.<From 域名>`，没有记录就逐层去掉左侧标签查 `_dmarc.<父域>`。遇到带 `psd=n` 或 `psd=y` 的记录即停止；为避免查询过多，超过 **8 个标签**的域名会从左侧裁掉多余标签，最多查 8 次。这让大型组织可以保留 `example.com` 不动，另在 `_dmarc.div.example.com` 发布独立策略，也让部门域名可以用 `np` 规定不存在地址的策略。

**`t` 标签与兼容性陷阱**：在 RFC 9989 中，`t=y` 表示请接收方把声明的策略放宽一级应用（`p=quarantine` 变 `none`，`p=reject` 变 `quarantine`）。但对旧的 RFC 7489 接收方来说，`t=y` 是未知标签会被忽略，`p` 照常全额应用。截至 2026 年 12 月，Gmail、Yahoo、Outlook 的发件人指南仍未强制要求从 `pct`/`t=` 迁移，所以**不要把 `t=y` 当成标准保证**；策略应沿 `p=none` → `quarantine` → `reject` 的阶梯按真实数据逐步提升。写出的 `pct` 会被 RFC 9989 接收方忽略。

```mermaid
flowchart TB
  A["邮件到达"] --> B["SPF 检查 (MAIL FROM)"]
  A --> C["DKIM 验证 (d=)"]
  B --> D["检查与 From 域名的对齐"]
  C --> E["检查与 From 域名的对齐"]
  D --> F{"SPF 或 DKIM 对齐通过?"}
  E --> F
  F -- "是" --> G["DMARC 通过"]
  F -- "否" --> H["查询策略: p · sp · np"]
  H --> I{"t=y 测试模式?"}
  I -- "是" --> J["放宽一级应用"]
  I -- "否" --> K["none · quarantine · reject"]
```

DMARC 防止 `From:` 伪造，失败邮件怎么处理由接收方决定。`rua` 聚合报告通常包含接收方 IP、头部 From 和 SPF/DKIM 结果，所以接入新供应商后的头一两周一定要打开报告，找出未对齐的发信路径。只有在确认所有合法发信路径都已对齐之后，才把 `p` 提到 `reject`。

## 2. 批量发送者要求与域名设计

### 2.1 Gmail、Yahoo、Outlook 对比

Gmail 与 Yahoo 自 2024 年 2 月起、Microsoft Outlook.com 自 2025 年 5 月起要求批量发件人完成认证。三家的标准相近，但数字、生效时间与报错不同。

| 项目 | Gmail | Yahoo | Outlook.com |
|---|---|---|---|
| 批量阈值 | 向个人 Gmail 24 小时 **5,000 封以上** —— 同一主域名合并计算，一旦达到永久归类 | 不公布数字（“相当数量”）—— 按认证域名与 From 域名评估 | 向 Microsoft 消费级邮箱 24 小时 **5,000 封以上**，同一 5322.From 域名 |
| 认证 | SPF 与 DKIM **两者**均须通过，DMARC 至少 `p=none` | 相同 | 相同 |
| 对齐 | SPF 或 DKIM 至少一个在组织域名级别对齐（建议两者） | 相同（接受 relaxed） | 相同（建议两者） |
| 一键退订 | 营销与订阅邮件必须，**48 小时内**处理 | 促销/营销邮件必须（2024-06 起执行），2 天内处理 | 不属于批量认证要求 |
| 垃圾邮件投诉率 | 低于 0.3%（建议 0.1% 以下）；0.3% 以上不适用缓解，连续 7 天低于 0.3% 后恢复 | 低于 0.3%（按投递到收件箱的邮件计） | 以认证要求为主 |
| 执行 | 2024-02 起要求，**2025-11 起加强不合规流量的执法**（临时与永久拒收） | 2024-02 起分阶段执行 | **2025-05-05** 起拒收，`550 5.7.515` |
| 共同项 | PTR（正反向 DNS）、TLS 传输、RFC 5322 格式 | 遵守 RFC 5321/5322、PTR、TLS | PTR、RFC 2821/2822、不允许动态 IP |

在 Gmail，一旦某天超过 5,000 封，**批量发件人分类就是永久的**，减少发送量也不会解除。只统计个人 Gmail 账户，发往 Workspace 的邮件不算。Outlook.com 在 2025 年 4 月的公告中最初说先送进垃圾箱，后来改为自 5 月 5 日起拒收，错误为 `550 5.7.515 Access denied, sending domain <domain> does not meet the required authentication level`。收到该代码时，先检查发件域名的 SPF、DKIM、DMARC 以及 `Return-Path` 对齐。

### 2.2 0.3% 投诉率与 Gmail 的 FBL

Gmail 的垃圾邮件率是 **Postmaster Tools 中的 Spam Rate**：经 DKIM 认证的邮件中，被收件人手动标记为垃圾邮件的比例，分母是投递到收件箱的邮件而不是发送量。Gmail 建议保持在 0.1% 以下；达到 0.3% 或以上时批量发件人不再享受缓解，连续七天低于 0.3% 才恢复。数据每日更新，低发送量域名有些日期可能为空。

有一个重要差异：**Gmail 不发送传统反馈环路（FBL）**。出于用户隐私考虑，它不会按收件人逐条返回垃圾邮件举报，因此 SES 的 `Complaint` 事件里不会出现 Gmail 用户。Amazon SES 的 `Complaint` 事件主要来自 Yahoo、Outlook 等会发送 ARF（Abuse Reporting Format）报告的邮箱。Gmail 占比高时，要单独在 Postmaster Tools 看投诉率，不能只凭 `Complaint` 事件数量断定“没有投诉”。Yahoo 要求每个 DKIM 签名域名注册 Complaint Feedback Loop，有 Yahoo 用户时请注册 CFL 以接收 ARF。

### 2.3 PTR、TLS、RFC 5322 —— 代码改不了的部分

- **PTR（正反向确认的 DNS）**：发信 IP 的反向解析得到主机名，该主机名的正向解析又要回到同一 IP。SES 共享 IP 的 `amazonses.com` 系 PTR 已由 AWS 管理妥当。如果自己在 EC2 上跑 SMTP 中继或使用专用 IP，就要由 IP 所有者（云账号）设置 PTR。
- **TLS**：Gmail 要求传输加密。SMTP 客户端在对方不接受 STARTTLS 时常常退回明文发送，设置 `starttls.required=true` 就能把这种失败暴露出来。
- **RFC 5322**：缺少或格式错误的 `Date`、`Message-ID`、`From` 即使认证通过也不利于送达。`MimeMessageHelper` 有时不会自动生成 `Message-ID`，请用发件域名自行指定。

### 2.4 子域名分离与整套 DNS 记录

事务邮件与营销邮件的生命周期不同。密码重置邮件被退订挡住会丢掉账号，营销邮件被举报则会拖累域名信誉。同一域名同时发两类邮件，营销的投诉率会拉低事务邮件的送达率。

```
example.com            组织域名 —— DMARC: p=quarantine, sp=reject
├─ mail.example.com    事务邮件 —— From: no-reply@mail.example.com, SPF include:amazonses.com, DKIM d=mail.example.com
└─ news.example.com    营销邮件 —— From: news@news.example.com, 独立 ESP 的 SPF, 必须支持一键退订
```

```mermaid
flowchart TB
  A["组织域名 example.com<br/>DMARC p=quarantine · sp=reject"] --> B["事务邮件: mail.example.com"]
  A --> C["营销邮件: news.example.com"]
  B --> D["SPF include:amazonses.com<br/>DKIM d=mail.example.com"]
  B --> E["SPF 与 DKIM 都与 From 对齐<br/>通常不带退订头"]
  C --> F["独立 ESP 的 SPF<br/>DKIM d=news.example.com"]
  C --> G["RFC 8058 一键退订<br/>正文中有清晰链接"]
```

子域名继承父域的 DMARC 策略，但如果在 `_dmarc.mail.example.com` 单独发布记录，该记录优先（RFC 9989 的 Tree Walk 从 From 域名开始查）。如果想让各子域名策略不同就显式发布，否则用组织域名的策略统一管理。无论哪种，**让发信的 `From:` 域名与 DKIM 的 `d=` 相同**按 strict 对齐设计，开启 `adkim=s` 也不会出问题。

## 3. RFC 8058 一键退订

### 3.1 两个请求头与 DKIM 签名

RFC 8058 定义了两个请求头，让邮件客户端一次点击发出 POST 就能完成退订。

```
List-Unsubscribe: <https://mail.example.com/unsubscribe/v1.eyJzdWIiOiIxMjM0In0.7f3a...>, <mailto:unsub@mail.example.com?subject=unsubscribe>
List-Unsubscribe-Post: List-Unsubscribe=One-Click
```

- `List-Unsubscribe` **必须包含一个 HTTPS URI**，可以同时附带 `mailto:` 等其他 URI。
- `List-Unsubscribe-Post` 只有唯一一对键值 `List-Unsubscribe=One-Click`。
- RFC 8058 §4 要求这两个头**被有效的 DKIM 签名的 `h=` 标签覆盖**。没有覆盖时，接收方可能干脆不显示一键退订按钮（SHOULD NOT）。

签名覆盖是最常漏掉的地方。

| 工具 | 默认行为 | 处理方式 |
|---|---|---|
| OpenDKIM | 默认 `SignHeaders` 列表是 2011 年的，缺 `List-Unsubscribe-Post` | 把两个头加入 `SignHeaders` 和 `OversignHeaders` |
| Nodemailer | 默认 `headerFieldNames` 漏了 `List-Unsubscribe-Post`，且同名头只签一次，无法 oversign | 在列表中补上两个头，签名前设好全部头 |
| JavaMailSender + 外部署名者 | 代码里加的头需要签名者原样签进去 | 确认签名者覆盖两个头，签名后没有其他环节再补头 |

RFC 6376 §5.4 与 §8.15 建议**oversigning**，即 `h=` 中把某个头名称写得比实际出现次数多一次，以防头部注入攻击。把 `list-unsubscribe` 与 `list-unsubscribe-post` 各写两遍，中途有人补上同名头时签名立刻失效。最终以收到的邮件原文中 `DKIM-Signature` 的 `h=` 标签为准。

事务邮件默认不加一键退订。Yahoo 的 FAQ 也写明该要求只针对促销与营销邮件，不适用于订单确认、密码重置等事务邮件。给事务邮件加 `List-Unsubscribe` 可能让用户把账号通知整个关掉，通知偏好应放到单独的设置页面。

### 3.2 服务器必须遵守的规则

RFC 8058 的客户端行为很简单：用户同意后，向 `List-Unsubscribe` 中的 HTTPS URI 发送 **POST**，正文是 `List-Unsubscribe=One-Click`，不带 Cookie、HTTP 认证或会话信息。服务器收到后要立即改变订阅状态，并且要遵守这些规则。

1. **两种编码都要接收**：正文以 `application/x-www-form-urlencoded` 或 `multipart/form-data` 到达。只接受一种的控制器会让另一种邮箱收到 415。
2. **不许重定向**：RFC 8058 规定不得返回 HTTPS 重定向（MUST NOT）。被重定向的 POST 历史上常被浏览器变成 GET 而失败。收到请求的服务器**直接返回 2xx**。
3. **不要登录、Cookie 或确认页**：邮箱发 POST 时用户并没有登录。跳登录页或要求 CSRF 令牌都会让退订失败。用 Spring Security 时，该路径要**豁免 CSRF 并 `permitAll`**。
4. **绝不用 GET 退订**：安全扫描器和链接预览会先用 GET 预取链接。GET 只渲染确认页，状态变更只发生在这个页面按钮发出的 POST 上。
5. **幂等**：同一令牌的 POST 来了多次也返回 200。重发和重复点击很常见。
6. **不可猜测的令牌**：URI 中不放明文邮箱，用 HMAC 签名的不透明令牌。点击追踪若用重定向包一层就违反第 2 条，所以退订链接绝不改写成追踪 URL。
7. **48 小时内处理**：Gmail 要求 48 小时，Yahoo 要求 2 天。实践上收到即处理，与外部 ESP 名单的同步异步完成。

### 3.3 令牌设计与 Spring 实现

令牌做成 `版本.载荷.签名` 形式的不透明字符串。载荷放订阅者 ID、列表 ID 和过期时间，不放邮箱地址。

```java
@Component
public class UnsubscribeTokenService {

    private static final Base64.Encoder B64 = Base64.getUrlEncoder().withoutPadding();
    private final byte[] secret; // 从 Secrets Manager 注入，不放在代码或配置里

    public UnsubscribeTokenService(UnsubscribeProperties props) {
        this.secret = props.hmacKey();
    }

    public String sign(long subscriberId, String listId) {
        long exp = Instant.now().plus(Duration.ofDays(365)).getEpochSecond();
        String payload = subscriberId + ":" + listId + ":" + exp;
        String body = B64.encodeToString(payload.getBytes(StandardCharsets.UTF_8));
        return "v1." + body + "." + B64.encodeToString(hmac(body));
    }

    public UnsubscribeToken verify(String token) {
        String[] parts = token.split("\\.");
        if (parts.length != 3 || !"v1".equals(parts[0])) {
            throw new InvalidTokenException();
        }
        byte[] expected = hmac(parts[1]);
        byte[] actual = Base64.getUrlDecoder().decode(parts[2]);
        if (!MessageDigest.isEqual(expected, actual)) {
            throw new InvalidTokenException();
        }
        String payload = new String(Base64.getUrlDecoder().decode(parts[1]), StandardCharsets.UTF_8);
        String[] fields = payload.split(":");
        long exp = Long.parseLong(fields[2]);
        if (Instant.now().getEpochSecond() > exp) {
            throw new InvalidTokenException();
        }
        return new UnsubscribeToken(Long.parseLong(fields[0]), fields[1]);
    }

    private byte[] hmac(String body) {
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret, "HmacSHA256"));
            return mac.doFinal(body.getBytes(StandardCharsets.UTF_8));
        } catch (GeneralSecurityException e) {
            throw new IllegalStateException(e);
        }
    }
}
```

服务端只有 POST 改变状态。GET 只返回确认 HTML，并在安全配置里豁免该路径的 CSRF，以接收没有令牌的邮箱 POST。

```java
@RestController
public class UnsubscribeController {

    private final UnsubscribeTokenService tokens;
    private final SubscriptionService subscriptions;

    @PostMapping(path = "/unsubscribe/{token}", produces = MediaType.TEXT_HTML_VALUE,
            consumes = {MediaType.APPLICATION_FORM_URLENCODED_VALUE, MediaType.MULTIPART_FORM_DATA_VALUE})
    public ResponseEntity<String> oneClick(@PathVariable String token) {
        UnsubscribeToken parsed = tokens.verify(token); // 失败返回 400
        subscriptions.unsubscribe(parsed.subscriberId(), parsed.listId()); // 幂等 upsert
        return ResponseEntity.ok("<p>已成功退订。</p>"); // 不重定向，直接 2xx
    }

    @GetMapping(path = "/unsubscribe/{token}", produces = MediaType.TEXT_HTML_VALUE)
    public ResponseEntity<String> confirmationPage(@PathVariable String token) {
        tokens.verify(token); // 只校验令牌，不改变状态
        return ResponseEntity.ok("""
                <form method="post">
                  <button type="submit">退订</button>
                </form>
                """);
    }
}
```

```java
@Configuration
public class SecurityConfig {
    @Bean
    SecurityFilterChain chain(HttpSecurity http) throws Exception {
        http.authorizeHttpRequests(a -> a
                .requestMatchers(HttpMethod.POST, "/unsubscribe/**").permitAll()
                .anyRequest().authenticated());
        http.csrf(c -> c.ignoringRequestMatchers("/unsubscribe/**"));
        return http.build();
    }
}
```

```mermaid
sequenceDiagram
    participant U as 用户
    participant M as 邮件客户端
    participant S as 退订服务器
    participant D as 数据库
    U->>M: 点击一键退订
    M->>S: HTTPS POST /unsubscribe/:token
    Note over M,S: 正文 List-Unsubscribe=One-Click (无 Cookie)
    S->>S: HMAC 校验 (常量时间比较)
    S->>D: 幂等更新订阅状态
    D-->>S: 完成
    S-->>M: 200 OK (不重定向)
    Note over S,D: GET 请求不改变状态
```

收到退订只解除对应的列表，绝不碰事务邮件的收件人。把退订时间 `unsubscribed_at` 与来源（`one-click`、`link`、`api`）记下来，日后才能回答“这封邮件为什么没收到”。

## 4. Amazon SES v2 退信与投诉管道

### 4.1 Configuration Set → SNS → SQS → Worker

只用 SES 发出去还不算完。必须接收硬退信（地址不存在）与垃圾邮件投诉，维护一份**不再发送的地址清单**，才能保住域名信誉与发送配额。SES v2 的标准架构如下。

```mermaid
flowchart TB
  A["Spring Boot 发送请求<br/>ConfigurationSetName=trans"] --> B["Amazon SES v2"]
  B --> C["Configuration Set: trans"]
  C --> D["Event destination<br/>BOUNCE · COMPLAINT · DELIVERY"]
  D --> E["SNS topic: ses-feedback"]
  E --> F["SQS queue: ses-feedback<br/>RawMessageDelivery=true"]
  F --> G["Worker (幂等消费)"]
  G --> H[("email_suppressions · email_events")]
  F -- "接收失败 5 次" --> I["DLQ: ses-feedback-dlq"]
  G --> J["发送前抑制检查 · 指标统计"]
```

```bash
# 1) 账户级抑制：自动加入硬退信与投诉地址
aws sesv2 put-account-suppression-attributes --suppressed-reasons BOUNCE COMPLAINT

# 2) 配置集
aws sesv2 create-configuration-set --configuration-set-name trans

# 3) 事件目标 —— 重点订阅 BOUNCE、COMPLAINT
aws sesv2 create-configuration-set-event-destination \
  --configuration-set-name trans \
  --event-destination-name sns-feedback \
  --event-destination '{"Enabled":true,"MatchingEventTypes":["BOUNCE","COMPLAINT","DELIVERY"],"SnsDestination":{"TopicArn":"arn:aws:sns:ap-northeast-2:123456789012:ses-feedback"}}'
```

SQS 订阅建议设为 `RawMessageDelivery=true`。默认会收到 SNS 信封（`{"Type":"Notification","Message":"{\"eventType\":...}"}`），要解析两次 JSON 并从 `MessageAttributes` 取元数据。Raw 模式下正文就是 SES 事件 JSON 本身。标准队列是 **at-least-once**，同一事件会到达多次，用 `feedbackId` 唯一键或按 `email` 主键 upsert 保证幂等。

### 4.2 抑制列表的三层 —— 账户、配置集、租户

SES 的抑制列表默认是按区域划分的账户级，配置集可以覆盖它。2019 年 11 月 25 日之后创建的账户默认开启账户级列表，退信与投诉地址会自动加入。

| 层级 | 作用 | 注意点 |
|---|---|---|
| 账户级 | 指定 `BOUNCE`、`COMPLAINT` 后自动加入硬退信与投诉地址 | 地址**区分大小写、按收到时的原样保存** —— 用 API 删除时也要用相同写法 |
| 配置集级 | ① 不覆盖（使用账户设置）② **完全不使用抑制** ③ 只抑制指定原因，三选一 | ② 很危险：覆盖账户设置且不设原因时，账户列表被忽略，只剩全局列表 |
| 租户级 | 多租户用 `SuppressionScope=TENANT` 使用租户列表 | 开启后不带租户名的请求会被拒绝 |

抑制真正生效的条件是“地址在列表中，**且抑制原因与配置一致**”。如果账户设置只有退信，而地址是因为投诉进入的，SES 仍会尝试投递。列表只加入硬退信，邮箱已满等软退信不会进入。发送被暂停的账户在 90 天后会自动删除账户级列表，所以不要指望恢复发送后列表还在。

### 4.3 悄无声息的失败 —— `OnAccountSuppressionList`

这是最容易被忽略的行为。向抑制列表中的地址发送时，**`SendEmail` API 会正常返回 `MessageId`**，既没有错误也没有异常。但 SES 并不会实际投递，而是向事件目标发出 `Bounce` 事件，类型为 `Permanent` / `OnAccountSuppressionList`。这个事件不计入退信率，却计入发送配额。也就是说，不消费反馈的话，用户收不到邮件，日志里却只有“发送成功”。

| bounceType | bounceSubType | 含义 | 应用处理 |
|---|---|---|---|
| `Permanent` | `General`, `NoEmail` | 硬退信 —— 地址或域名不存在 | **抑制** |
| `Permanent` | `Suppressed` | SES 全局列表（近期硬退信记录） | 抑制 |
| `Permanent` | `OnAccountSuppressionList` | 账户抑制列表 —— API 仍返回成功 | 已在抑制中，记录事件 |
| `Permanent` | `EmailValidationSuppressed` | 邮箱验证未达标 | 抑制 |
| `Transient` | `MailboxFull`, `General`, `ContentRejected` | 临时性 —— SES 放弃重试 | 不抑制 |
| `Transient` | `AutoReply` | 自动回复（不在）—— 邮件已到达 | **禁止抑制** |

`Transient`/`AutoReply` 是 2026-12-17 新增的子类型。此前不在回复与 `General` 临时退信无法区分，现在可以作为送达信号使用。反过来，若把它当硬退信加入列表，就会永久丢掉本来正常的地址。

SES 只会发布**硬退信和不再重试的软退信**事件。一两次临时失败不会产生事件，所以按事件建列表不会过度抑制。但 `Complaint` 事件里的 `complainedRecipients` 要小心：多数 ISP 会隐藏举报者地址，SES 可能把“投诉域名下的所有收件人”都列出来。照单全收会误伤无关用户。只有当 `complainedRecipients` 只有一个地址时才单独抑制；若有多人，就按域名监控投诉率并暂停发送。`complaintFeedbackType` 为 `not-spam` 的不是投诉，直接忽略。

### 4.4 事件 JSON 与幂等消费

```json
{
  "eventType": "Bounce",
  "mail": {
    "messageId": "0100018a-7c1e-4e8a-9b7b-3f2c6a0d1e2f-000000",
    "source": "no-reply@mail.example.com",
    "destination": ["user@example.org"],
    "tags": { "ses:configuration-set": ["trans"] }
  },
  "bounce": {
    "bounceType": "Permanent",
    "bounceSubType": "NoEmail",
    "feedbackId": "0100018a-7c1e-...-000000",
    "timestamp": "2026-12-25T03:11:08.000Z",
    "bouncedRecipients": [{ "emailAddress": "user@example.org", "diagnosticCode": "smtp; 550 5.1.1" }]
  }
}
```

存储时把原始事件与抑制列表分开。

```sql
CREATE EXTENSION IF NOT EXISTS citext;

CREATE TABLE email_events (
  event_id     text PRIMARY KEY,          -- bounce/complaint feedbackId
  event_type   text NOT NULL,             -- Bounce · Complaint · Delivery
  message_id   text NOT NULL,
  email        citext NOT NULL,
  payload      jsonb NOT NULL,
  received_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE email_suppressions (
  email             citext PRIMARY KEY,
  reason            text NOT NULL CHECK (reason IN ('bounce', 'complaint', 'manual')),
  bounce_type       text,
  bounce_subtype    text,
  source_message_id text,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX email_suppressions_reason_idx ON email_suppressions (reason, created_at DESC);
```

消费端的核心是不依赖顺序、同一事件处理两次结果也一样的 upsert。

```java
public void handle(SesEvent event) {
    if (!"Bounce".equals(event.eventType()) && !"Complaint".equals(event.eventType())) {
        return;
    }
    eventRepo.insertIfAbsent(event.eventId(), event.eventType(), event.messageId(), event.payload()); // ON CONFLICT DO NOTHING
    if (event.eventType().equals("Bounce")) {
        String type = event.bounceType();
        String sub = event.bounceSubType();
        if ("Permanent".equals(type) && !"EmailValidationSuppressed".equals(sub)) {
            for (String email : event.bouncedRecipients()) {
                suppressionRepo.upsert(email, "bounce", type, sub, event.messageId()); // ON CONFLICT (email) DO UPDATE
            }
        }
        // Transient（含 AutoReply、MailboxFull）不抑制
    } else {
        List<String> complained = event.complainedRecipients();
        if (!"not-spam".equals(event.complaintFeedbackType())) {
            if (complained.size() == 1) {
                suppressionRepo.upsert(complained.get(0), "complaint", null, null, event.messageId());
            } else {
                metrics.complaintDomainBatch(event.messageId(), complained.size()); // 按域名告警
            }
        }
    }
}
```

权限要保持最小。SNS 主题策略只允许 `ses.amazonaws.com` 发布，并加上 `AWS:SourceAccount` 与 `AWS:SourceArn` 条件，防止其他账户的 SES 混入。SQS 队列策略只允许该主题 `sns:Subscribe`，Worker 的 IAM 只给 `sqs:ReceiveMessage`、`sqs:DeleteMessage`、`sqs:GetQueueAttributes` 以及对 DLQ 的 `sqs:SendMessage`。DLQ 设置 `maxReceiveCount`（例如 5），超出的消息保留 14 天供排查与重放。

发送前一定要先查自己的抑制表。

```sql
SELECT 1 FROM email_suppressions WHERE email = lower($1);
```

有了这次查询，因 `OnAccountSuppressionList` 被悄悄丢弃的邮件会减少，客户问“邮件怎么没收到”时也能立刻给出原因。

## 5. Spring Boot 4 `JavaMailSender` 实战设计

### 5.1 Boot 4 邮件自动配置与无限超时

Spring Boot 4 的邮件自动配置移到了 `org.springframework.boot.mail.autoconfigure` 包（`MailProperties`、`MailSenderAutoConfiguration`、`MailHealthContributorAutoConfiguration`）。依赖是 `spring-boot-starter-mail`，设置了 `spring.mail.host` 就会自动创建 `JavaMailSender`。

最危险的默认值是**超时为无限**。Spring Boot 参考文档也写着“某些默认超时值是无限的，应当修改以免线程被无响应的邮件服务器阻塞”。`mail.smtp.connectiontimeout`、`mail.smtp.timeout`（读）和 `mail.smtp.writetimeout` 默认都是 0（无限）。启用 Actuator 时，`MailHealthIndicator` 会调用 `testConnection()` 连接 SMTP，这一个请求若在连接阶段无限等待，`/actuator/health` 本身就会停止响应。spring-boot issue #42152 原样复现了这一情况，维护者以“与底层库默认值保持一致”为由拒绝了修改默认值（status: declined）。只能自己设置。

- 三个超时都必须设置（例如连接 5 秒、读取 10 秒、写入 5 秒）。
- 如果邮件服务器故障不该让整个服务变成 unhealthy，用 `management.health.mail.enabled=false` 从健康检查中移除，或移出关键健康组。
- 即使使用线程池（包括虚拟线程），没有超时的同步发送也会让线程永久等待，因此发送要配专用执行器。

Boot 4 中键名含点的 map 属性在 YAML 里要用**方括号写法**，直接写点可能被解析成嵌套结构。

```yaml
spring:
  mail:
    host: email-smtp.ap-northeast-2.amazonaws.com
    port: 587
    username: ${MAIL_SMTP_USERNAME}
    password: ${MAIL_SMTP_PASSWORD}
    default-encoding: UTF-8
    properties:
      "[mail.smtp.auth]": true
      "[mail.smtp.starttls.enable]": true
      "[mail.smtp.starttls.required]": true
      "[mail.smtp.connectiontimeout]": 5000
      "[mail.smtp.timeout]": 10000
      "[mail.smtp.writetimeout]": 5000
```

### 5.2 不要把 587 和 465 搞混

| 项目 | 端口 587（Submission） | 端口 465（SMTPS） |
|---|---|---|
| 加密 | 明文连接后用 **STARTTLS** 升级 | 从一开始就是**隐式 TLS** |
| 配置 | `mail.smtp.starttls.enable=true`（加 `starttls.required=true`） | `mail.smtp.ssl.enable=true` |
| 常见错误 | 开了 `ssl.enable` 导致握手失败 | 开了 `starttls.enable` 导致超时 |
| 备注 | SES SMTP 端点支持；云上常封 25 端口 | SES SMTP 也支持 465 |

SES SMTP 凭证不是 IAM 访问密钥。创建一个拥有 `ses:SendRawEmail`/`ses:SendEmail` 权限的 IAM 用户，再为该用户派生 SMTP 用户名和密码，通过 Secrets Manager 或环境变量注入。同时开启 `mail.smtp.ssl.enable` 与 `starttls.enable` 的设置必然在某一侧失败。

### 5.3 连接复用 —— 没有连接池就每次新建

`JavaMailSender` 在标准库里没有连接池。每次发送都重复 SMTP 连接、认证、QUIT，发送速率一上来，TCP 连接与 TLS 握手就成了瓶颈。有两个选择。

- **SMTP 连接池**：`org.simplejavamail:smtp-connection-pool` `5.2.0`（2026-12-24）保持 Jakarta Mail 的 `Transport` 连接并一次只租给一个调用方。默认 lazy，每个 Session 最多 4 个连接，空闲 10 秒过期；失败的租约要用 `invalidate()` 断开。
- **直接调用 SES v2 API**：`SesV2Client.sendEmail` 走 HTTPS，不存在 SMTP 超时问题，响应里的 `MessageId` 也能直接关联到 `email_events`。代价是要自行处理 SDK 的 API 超时与重试，而且 `SendEmail` 的简单内容无法携带自定义头 —— 需要 `List-Unsubscribe` 时得发 raw MIME。

```java
@Component
public class PooledMailSender {
    private final SmtpConnectionPool pool;
    private final Session session;

    public PooledMailSender(Session session) {
        this.session = session;
        this.pool = new SmtpConnectionPool(new SmtpClusterConfig<>());
    }

    public void send(MimeMessage message) throws MessagingException {
        try (SmtpTransportLease lease = pool.claimTransport(session)) {
            try {
                lease.getTransport().sendMessage(message, message.getAllRecipients());
            } catch (MessagingException | RuntimeException e) {
                lease.invalidate(); // 连接状态不确定时不要复用
                throw e;
            }
        }
    }

    @PreDestroy
    void shutdown() throws InterruptedException {
        pool.shutDown();
    }
}
```

即使用了连接池，`spring.mail.properties` 里的超时也要照常保留。等待池中连接要用单独的池等待超时来限制。

### 5.4 事务边界 —— 提交之后再发

最常见反模式是在 `@Transactional` 方法里调用 `mailSender.send()`。

- SMTP 一慢，就攥着数据库连接与行锁等上几十秒。超时无限时，事务也无限。
- 邮件发出后数据库回滚，用户收到了邮件却不存在对应账号。
- 反过来，数据库已提交而邮件失败，又没有重试路径。

正确做法是**在数据库提交之后**发送，按重要性在两种模式中选。

| 模式 | 适用场景 | 特性 |
|---|---|---|
| `@TransactionalEventListener(AFTER_COMMIT)` + 异步执行器 | 验证码、通知等允许少量丢失的邮件 | 简单，无重试，应用宕机即丢失 |
| Transactional Outbox + 轮询/中继 | 欢迎邮件、收据等不能丢失的邮件 | at-least-once，需要幂等键，略有延迟 |

```java
@Component
public class SignupMailListener {
    private final MailDispatcher dispatcher;

    @TransactionalEventListener(phase = TransactionPhase.AFTER_COMMIT)
    public void on(UserRegistered event) {
        dispatcher.dispatch(event.userId()); // 在独立执行器上做 SMTP I/O
    }
}
```

```java
@Service
public class NewsletterMailService {

    private final JavaMailSender sender;
    private final UnsubscribeTokenService tokens;

    public void sendNewsletter(String to, long subscriberId, String html) throws MessagingException {
        MimeMessage mime = sender.createMimeMessage();
        MimeMessageHelper helper = new MimeMessageHelper(mime, false, "UTF-8");
        helper.setFrom("Example News", "no-reply@news.example.com");
        helper.setTo(to);
        helper.setSubject("本周资讯");
        helper.setHeader("Message-ID", "<" + UUID.randomUUID() + "@mail.example.com>");
        helper.setHeader("List-Unsubscribe",
                "<https://mail.example.com/unsubscribe/" + tokens.sign(subscriberId, "news") + ">");
        helper.setHeader("List-Unsubscribe-Post", "List-Unsubscribe=One-Click");
        helper.setText(html, true);
        sender.send(mime);
    }
}
```

`helper.setHeader(...)` 设置的请求头是否在签名时一同被签，是 RFC 8058 的前提。经 SES 发送时必须用 **raw MIME** 而不是简单内容，任意头才能保留 —— 也就是 `SendEmail` 的 `Content.Raw` 里放 `MimeMessage` 字节数组，或者使用 `SendRawEmail`。

重试按异常类型区分。`MailSendException` 内的 SMTP 响应码是 `4xx` 就属于瞬时错误，指数退避重试两三次；`5xx`（认证失败、地址拒收）不重试。无论哪种，都保留应用级消息 ID 以免**同一封邮件发两次**，也绝不把发送失败记为已发送。

相关设计可参考[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)中的超时预算与连接池规模，[Transactional Outbox 模式](/zh/posts/transactional-outbox-pattern/)中的提交后发布，以及 [API 幂等键实战设计](/zh/posts/idempotency-key-design/)中的重试与幂等。

## 6. 生产诊断、故障应对与检查清单

### 6.1 先看收到的邮件头和 DNS 命令

出问题时看的不是发信代码，而是**收到的邮件原文**。Gmail 会在头里写 `Authentication-Results`。

```
Authentication-Results: mx.google.com;
       dkim=pass header.i=@mail.example.com header.s=ses2026a header.b="...";
       spf=pass (google.com: domain of ... designates ... as permitted sender) smtp.mailfrom=...;
       dmarc=pass (p=QUARANTINE sp=REJECT) header.from=mail.example.com
```

确认 `dkim=`、`spf=` 中的域名是否与 `header.from` 对齐，`header.s=` 是否是当前签名的选择器。`dkim=fail (body hash did not verify)` 表示签名后正文被改；`dkim=none` 表示根本没有签名或缺少选择器的 DNS 记录。

```bash
dig +short TXT example.com                 # SPF
dig +short TXT _dmarc.example.com          # DMARC
dig +short TXT ses2026a._domainkey.mail.example.com   # DKIM 公钥
dig +short CNAME ses2026a._domainkey.mail.example.com # 使用 Easy DKIM CNAME 时
```

SPF 的 `include` 手工逐层追着数，很快就会碰到超过 10 次的情况。把 `checkdmarc` 这类自动计数的工具放进 CI 或定期检查，能防止记录悄悄膨胀。

### 6.2 常见故障与处理

| 症状 | 原因 | 处理 |
|---|---|---|
| Outlook 返回 `550 5.7.515` | 批量发件域名认证不足 | SPF 与 DKIM 均通过、DMARC 至少 `p=none`、From 对齐 |
| Gmail 进垃圾箱或被拒 | 对齐失败、缺一键退订、投诉率上升 | 看 `Authentication-Results`，查 Postmaster Tools 投诉率与合规状态 |
| SPF `permerror` | DNS 查询超 10 次、void 超 2 次、`v=spf1` TXT 重复 | 清理供应商、直接写 `ip4`、拆分域名 |
| DKIM `body hash did not verify` | 签名后正文或头部被修改（追踪链接、免责声明、中继追加头） | 在最后一跳签名，签名后不再改动 |
| Gmail 没显示一键退订按钮 | DKIM `h=` 缺两个头，或没有有效 DKIM 签名 | 包括 oversigning 一起签两个头，用收到的邮件确认 |
| `SendEmail` 成功但邮件没到 | 账户抑制列表（`OnAccountSuppressionList`） | 发前查列表、消费事件、从列表核对后移除 |
| `/actuator/health` 卡住 | SMTP 无限超时加 `MailHealthIndicator` | 设置三个超时、`management.health.mail.enabled=false` |
| 465 端口连接超时 | 设置了 `starttls.enable` | 改为 `mail.smtp.ssl.enable=true` |
| 不在的地址被拦截 | 抑制了 `Transient`/`AutoReply` | 只抑制 `Permanent` |
| 无关用户也被拦截 | 批量抑制 `Complaint` 的 `complainedRecipients`（ISP 隐藏举报者） | 仅单个地址时单独抑制，多个时按域名告警 |

### 6.3 指标与告警

邮件的“已发送”“已送达”“已阅读”全都不同。至少按天查看以下指标。

- 发送量、`Delivery` 事件数、送达率
- 硬退信率（`Permanent General/NoEmail` ÷ 发送量）—— 超过 2% 会被 SES 账号审核
- 投诉率 —— `Complaint` ÷ 送达量，Gmail 以 Postmaster Tools 为准。0.1% 告警，0.3% 升级
- 抑制列表增长速度（按 `reason`、`bounce_subtype` 分）
- SQS `ApproximateNumberOfMessagesVisible` 与 DLQ `ApproximateNumberOfMessages`
- SMTP 失败率及 `MailSendException` 分类（4xx/5xx）

指标采集与结构化日志见[结构化日志与指标实战设计](/zh/posts/structured-logging-and-metrics-design/)，SQS 消费与 DLQ 运维见[消息队列实战设计](/zh/posts/message-queue-kafka-rabbitmq-sqs-design/)。

### 6.4 实战检查清单 12 项

1. 每个发件域名的 SPF TXT 是否**只有一条**，DNS 查询是否不超过 10 次
2. 事务与营销子域名是否分离，各自的 DKIM `d=` 是否与 `From:` 对齐
3. DKIM 密钥是否为 2048 位，轮换时旧选择器是否保留数日
4. 是否接收并定期查看 DMARC `rua`，`p=reject` 是否在确认对齐后逐步提升
5. RFC 9989 的改动（`t`、`np`、`psd`）是否兼顾了旧接收方的兼容性
6. 营销邮件是否有 `List-Unsubscribe` 与 `List-Unsubscribe-Post`，DKIM `h=` 是否同时覆盖两者（含 oversign）
7. 退订 POST 是否不重定向直接 2xx、豁免 CSRF 与登录、且 GET 不改变状态
8. 退订令牌是否具备 HMAC 签名、过期时间、常量时间比较，且不暴露明文邮箱
9. SES Configuration Set 事件目标是否把 BOUNCE、COMPLAINT 经 SNS→SQS（含 DLQ、Raw）送达，Worker 是否幂等
10. 账户抑制原因（`BOUNCE`、`COMPLAINT`）与配置集覆盖是否按预期组合，发送前是否查询抑制表
11. `mail.smtp.connectiontimeout`、`timeout`、`writetimeout` 是否已设置，587/465 是否只配对了其中一个
12. SMTP 发送是否在 `@Transactional` 之外（提交后或 Outbox）执行，并区分 4xx/5xx 重试

### 6.5 相关文章

- [Transactional Outbox 模式实战设计 —— 从双写到 SKIP LOCKED 轮询、Debezium CDC、分区清理](/zh/posts/transactional-outbox-pattern/)
- [API 幂等键实战设计 —— Idempotency-Key 标准草案、PostgreSQL 锁、重试策略](/zh/posts/idempotency-key-design/)
- [超时与连接池实战设计 —— 防止级联故障的分层超时与 HikariCP 规模](/zh/posts/timeout-and-connection-pool-design/)
- [消息队列实战设计 —— Kafka、RabbitMQ、SQS 对比与 DLQ 运维](/zh/posts/message-queue-kafka-rabbitmq-sqs-design/)
- [Webhook 实战设计 —— HMAC 签名验证、Raw Body 陷阱、重试与 SSRF 防御](/zh/posts/webhook-design/)
- [数据加密实战设计 —— Argon2id、AES-256-GCM、AWS KMS Envelope Encryption](/zh/posts/data-encryption-argon2id-kms-envelope-design/)
- [结构化日志与指标实战设计 —— JSON 日志、PII 脱敏、AsyncAppender、高基数](/zh/posts/structured-logging-and-metrics-design/)

---

邮件发送难，不是因为代码，而是因为**与外部世界的约定**太多。接收服务器用 SPF、DKIM、DMARC 检查我们的邮件，用户用一键退订离开列表，SES 会悄悄跳过抑制列表中的地址。把这三件事按标准与官方文档对齐，就能得到一套在邮件没进收件箱时回答得出“为什么”的系统。认证记录不是设一次就结束，选择器轮换、策略提升和抑制列表清理都要作为运维的一部分。
