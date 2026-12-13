---
layout: post
title: "大文件上传与下载实战设计：S3预签名URL、分片上传与安全校验"
summary: "从绕过服务器的S3直传讲到Presigned PUT与POST Policy的区别、100MB以上文件的分片上传、魔数校验与隔离流水线，以及安全下载响应头，梳理线上会踩的坑。"
image: /img/og/presigned-url-file-upload-design-zh.png
image_alt: "大文件上传与下载实战设计：S3预签名URL、分片上传与安全校验"
category: 开发
lang: zh
ref: presigned-url-file-upload-design
permalink: /zh/posts/presigned-url-file-upload-design/
---

<dl class="facts">
  <div><dt>最大对象</dt><dd>48.8<small>TiB</small></dd></div>
  <div><dt>分片大小</dt><dd>5<small>GiB</small></dd></div>
  <div><dt>分片数</dt><dd>10,000</dd></div>
  <div><dt>URL 有效期</dt><dd>7<small>天</small></dd></div>
</dl>

## “上传成功了，后面全都不对”

文件上传功能上线后，线上遇到的症状大致是这五种之一。

1. **300MB 的视频在网关返回 `413`。** 应用日志里连请求都没出现。
2. **用预签名 URL 上传 2GB 报 `EntityTooLarge`。** URL 签发正常，小文件也能传。
3. **分片上传完成后 `CompleteMultipartUpload` 返回 `400`。** 在服务器上用 `curl` 却一切正常。
4. **几个月后账单里还有你以为已经删掉的存储。** 对象列表里什么都看不到。
5. **上传没问题，但下载的文件一打开，就在自己域名下执行了脚本。**

这五个都来自同一个误解：把上传当成“一个普通 API 请求”。文件体积大、传输时间长，而且用户写入的字节永远不可信。本文按这个顺序展开：换掉上传路径（1～2 节）、拆分大文件（3 节）、校验收到的字节（4 节）、安全地回传（5 节）。

## 1. 先换掉上传路径

### 1.1 服务器中转会在哪里崩

最容易想到的实现，是在 Controller 里接收 `MultipartFile` 再调用 `putObject`。文件小、并发低时它工作得很好。规模一上来就会一起爆掉。

- **占用线程** — 一个请求在整个传输期间占住一个 Servlet 线程。用户用 3Mbps 上传 300MB，线程要被占用十三分钟以上。线程池 200 条时，两百个慢上传就能让整个 API 停摆。
- **内存与磁盘** — `MultipartFile` 超过阈值会落到临时文件，S3 客户端再读一遍。如果配置成留在堆内，几个并发的几百 MB 数组就足以拖垮 GC。
- **网关限制** — Nginx 的 `client_max_body_size` 默认是 **1MB**。不管它，2MB 的 PDF 就会返回 `413 Request Entity Too Large`。代理如果缓冲请求体，还会写磁盘。
- **传输中断** — 请求体一旦停住，负载均衡的空闲超时就会断开连接，用户只能从头再来。
- **重试成本** — 99% 处失败就要重传 99%。要做断点续传，服务器还得记住每个上传到了哪里。

### 1.2 服务器只发权限，字节直接送达

预签名 URL 从结构上消除了这个问题。服务器不再持有并转发凭据，而是签发一个**短时有效的签名 URL**，浏览器直接 PUT 到 S3。应用服务器一个字节都看不到。

```mermaid
flowchart TB
  B["浏览器"] -->|"1. 请求上传 URL"| A["应用服务器"]
  A -->|"2. 预签名 URL 与对象键"| B
  B -->|"3. 直接 PUT 文件字节"| S["S3 存储桶"]
  B -->|"4. 上报完成（键、ETag）"| A
  A -->|"5. HEAD 校验大小与元数据"| S
  A -->|"6. 校验通过后写入 DB"| D["数据库"]
```

这样一来服务器只做三件事：①决定谁能往哪里写并签发 URL；②接收完成通知；③自己确认对象之后才对外开放。

代价也很明确：**对象会在服务器不知情的情况下出现在桶里。** 拿到 URL 的人都能往那个键写字节，所以“客户端说完成了”不能当证据。第 3、4 节的完成处理和校验流水线就是这个代价，也是本文的一半。

浏览器跨域直连 S3，**CORS 配置是必需的**。漏掉它，PUT 在预检阶段就被挡住；只配一半，就会撞上 3.3 节的第二个坑：PUT 成功，但 JS 读不到 `ETag`，Complete 失败。

## 2. 两种预签名 URL：PUT 与 POST Policy

### 2.1 预签名 PUT：简单，但边界很清楚

预签名 PUT 就是把一个 `PutObject` 请求签成 URL。客户端代码只有这些。

```js
await fetch(presignedUrl, {
  method: 'PUT',
  headers: { 'Content-Type': 'image/png' },
  body: file,
});
```

签名覆盖方法、桶、键、过期时间，以及你选择纳入签名的请求头——URL 里的 `X-Amz-SignedHeaders` 会列出它们。于是有两个后果。

- **签了 `Content-Type`，客户端就必须发送完全相同的值。** 用 `image/png` 签，却发 `image/png; charset=binary`，就是 `SignatureDoesNotMatch`。不签，则什么类型都能存进来——之后更不能再信任这个值。
- **单次 PUT 最大 5GB。** 这是 S3 单个 PUT 的对象上限，AWS 也建议 100MB 以上改用分片。

还有一个更隐蔽的坑：**PUT 无法强制文件大小范围。** `content-length-range` 这类条件只存在于 POST Policy。若在 `PutObjectRequest` 上设置 `contentLength` 再签名，`Content-Length` 会成为已签名请求头；但浏览器的 `fetch` 把它当作**禁止设置的请求头**，根本无法设置。结果就是 `SignatureDoesNotMatch`。

AWS SDK for Java v2 的 `S3Presigner` 文档从另一面说明了同一件事：某些请求字段会追加已签名请求头，使 URL 不再“可在浏览器执行”，应当用 `PresignedRequest.isBrowserExecutable()` 检查。开启校验和验证会加上签名头，破坏浏览器兼容性，原因相同。

所以预签名 PUT 给的只是**写这个键的权限**。要让 S3 自己拒绝超限、类型不符、前缀不符的上传，需要 POST Policy。

### 2.2 预签名 POST Policy：让 S3 执行条件

POST Policy 签的不是一个 URL，而是一份**装满条件的策略文档**。客户端用 `multipart/form-data` 提交字段和文件，S3 在保存之前对照策略检查。

```json
{
  "expiration": "2026-12-13T09:15:00Z",
  "conditions": [
    { "bucket": "user-uploads" },
    ["content-length-range", 1, 10485760],
    ["starts-with", "$key", "quarantine/user-42/"],
    ["starts-with", "$Content-Type", "image/"],
    { "x-amz-server-side-encryption": "AES256" }
  ]
}
```

- `["content-length-range", 1, 10485760]` — 超过 10MB 会在**写入之前**以 `400 EntityTooLarge` 拒绝。这和事后检查的成本结构完全不同。
- `["starts-with", "$key", "quarantine/user-42/"]` — 用户无法写到别人的前缀下。键里使用 `${filename}` 时，策略里只写前缀，因为条件是对**变量展开后**的值做匹配的。
- `["starts-with", "$Content-Type", "image/"]` — 如果 `Content-Type` 是逗号分隔的列表，列表中每个值都必须满足条件。

表单里要有 `key`、`policy`（策略 JSON 的 Base64）、`x-amz-algorithm`、`x-amz-credential`、`x-amz-date`、`x-amz-signature`，而 **`file` 字段必须放在最后**，它后面的字段会被忽略。表单提交的字段（`policy`、`x-amz-signature`、`file` 和 `x-ignore-` 前缀除外）都必须出现在条件里，否则签名正确也会被拒绝。

现实约束是：**AWS SDK for Java v2 至今没有 POST Policy API。** 这个需求从 2019 年提出，到 2026 年 7 月仍未解决，添加 `presignPost` 的 PR 也没有合并。boto3 有 `generate_presigned_post`，JavaScript SDK 有 `createPresignedPost`，Go 有 `PresignPostObject`，Java 没有。因此 Java 服务端只有三条路：① 自己实现策略与 SigV4 签名；② 用预签名 PUT，上传后再校验大小；③ 把这一个端点放到别的运行时。如果大小上限同时是成本和安全的边界，选 ① 或 ③。

| | 预签名 PUT | 预签名 POST |
|---|---|---|
| 签名对象 | 单个请求（方法、键、请求头） | 策略文档（条件列表） |
| 强制大小 | 做不到 | `content-length-range` |
| 强制类型 | 必须与签名的头完全一致 | 用 `starts-with` 限定范围 |
| 强制前缀 | 只能固定键 | 用 `starts-with` 按用户隔离 |
| 请求体格式 | 原始字节 | `multipart/form-data` |
| 单对象上限 | 5GB | 5GB |
| Java SDK v2 | 支持 | **不支持** |

### 2.3 过期时间：URL 就是持有者令牌

预签名 URL 本身就是权限，谁拿到谁就能用。把有效期拉长，就是拉长“链接泄露也没关系”的窗口。

- **IAM 用户凭据（SigV4）**：最长 **7 天**。控制台创建时只能选 **1 分钟到 12 小时**。
- **S3 Express One Zone（目录桶）**：会话凭据寿命只有 5 分钟，所以 URL **最长 5 分钟**（`S3Presigner` 文档明确写了）。
- **临时凭据（IAM Role、STS）**：URL 不可能比凭据活得更久。角色会话一结束，即使 URL 自己还有期限也立即失效。ECS、EC2 实例配置文件的凭据通常每 1～6 小时轮换一次。

过期检查发生在 HTTP 请求开始时。过期前一刻开始的下载会继续跑完；断开后过期再重试就失败。上传同理，所以给慢速链路发一个 15 分钟的 URL，可能让大文件传到一半就卡死。

实战取值：**上传 10～15 分钟，下载 5 分钟**。想更严，可以用桶策略的 `s3:signatureAge` 条件（毫秒）拒绝签名超过十分钟的请求。如果确实需要 7 天的 URL，先想清楚它泄露之后别人能做什么。

## 3. 大文件：Multipart Upload

### 3.1 S3 定死的数字

| 项目 | 值 |
|---|---|
| 最大对象大小 | 48.8 TiB |
| 分片编号 | 1～10,000 |
| 分片大小 | 5 MiB～5 GiB（最后一片可以小于 5 MiB） |
| `ListParts`、`ListMultipartUploads` 单次 | 最多 1,000 条 |
| 推荐使用分片的阈值 | 超过 100MB |

48.8 TiB 是 10,000 × 5 GiB 的理论上限。分得太碎，HTTP 开销和重试次数都会上升；分得太大，一次失败要重传的字节就多。100MB 到几 GB 的文件用 **8～16 MiB** 比较舒服，几十 GB 以上用 **64～128 MiB**。务必确认分片数不超过 10,000。

### 3.2 三个阶段：开始、传分片、完成

```mermaid
sequenceDiagram
  participant B as 浏览器
  participant A as 应用服务器
  participant S as S3
  B->>A: 开始上传（文件名、大小、类型）
  A->>S: CreateMultipartUpload
  S-->>A: uploadId
  A-->>B: uploadId 与各分片 URL
  par 并行上传分片
    B->>S: PUT part 1
    S-->>B: ETag
    B->>S: PUT part 2
    S-->>B: ETag
  end
  B->>A: 完成请求（partNumber, ETag）
  A->>S: CompleteMultipartUpload
  S-->>A: 最终 ETag
  A->>S: HEAD 校验对象
  A-->>B: 上传确认
```

1. **Initiate** — 调用 `CreateMultipartUpload` 拿到 `uploadId`。**元数据（Content-Type、用户元数据、存储类）在这一步就定死了**，Complete 阶段改不了。所以不要把客户端给的类型直接塞进去，要用服务端按白名单决定的类型。
2. **UploadPart** — 为每个分片编号签发预签名 URL，客户端并行 PUT。分片编号**不必连续**，重复上传同一编号会**覆盖**前一片——这对重试很有利。要收集每个响应的 `ETag`。
3. **Complete** — 按**升序**提交 `(partNumber, ETag)` 列表，S3 负责组装。最终 ETag 会变成带分片数后缀的另一个值，如 `"...-3"`。组装完成前对象不可见，之前只按分片计费。

完成请求可能被重试。用同一个 `uploadId` 再次 Complete，S3 要么返回成功，要么返回 `NoSuchUpload`（已组装）。所以服务端要用 `PENDING → ACTIVE` 管理上传会话，并让 Complete **幂等**。这和 [API 幂等键实战设计](/zh/posts/idempotency-key-design/) 里的做法一致。

### 3.3 浏览器 CORS 的坑：读不到 `ETag`

这里最容易卡几个小时。`curl` 能 Complete，浏览器就是 `400`，十有八九是 `ETag` 为 `null`。

浏览器 JS 只能读取 **`Access-Control-Expose-Headers` 中列出的响应头**。S3 的 CORS 配置若没有 `ExposeHeaders`，PUT 虽然返回 200，`response.headers.get('ETag')` 却是 `null`。拿这个值去 Complete，`undefined` 被序列化后 S3 直接拒绝。

```json
[
  {
    "AllowedOrigins": ["https://app.example.com"],
    "AllowedMethods": ["PUT", "GET"],
    "AllowedHeaders": ["content-type", "x-amz-*"],
    "ExposeHeaders": ["ETag", "x-amz-request-id"],
    "MaxAgeSeconds": 3000
  }
]
```

- `ExposeHeaders` 里必须有 **`ETag`**。大小写比较宽松，但写成 `ETag` 最稳。
- `AllowedHeaders` 要覆盖所有已签名的请求头，`x-amz-*` 通配最省事。
- `AllowedOrigins` 不要用 `*`。上传 URL 就是权限，限定来源本身就是防御的一部分。

还有一点：一次性签发全部分片 URL，大文件会在中途过期。要么在传每一片之前再取 URL（多一次往返），要么把过期时间放宽并限制总上传时长。

### 3.4 成本泄漏：未完成的上传不会过期

开了分片上传却不 Complete，已上传的分片会**以非对象状态持续保存并计费**。普通的 `Expiration` 生命周期规则管不到它们，`ListObjects` 也看不到。只看控制台的对象列表，会以为“不存在”。

防它只需要一条生命周期规则。

```json
{
  "Rules": [
    {
      "ID": "abort-incomplete-mpu",
      "Status": "Enabled",
      "Filter": { "Prefix": "quarantine/" },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 3 }
    }
  ]
}
```

- `DaysAfterInitiation` 是**整数天**，最小为 1，做不到按小时清理。
- 计时起点是 `CreateMultipartUpload`，**不是最后一个分片的时间**。S3 分不清“传得慢”和“被丢弃”，设得太短会砍掉正常上传。3～7 天比较稳妥。
- 这个动作**不能用标签过滤**（会报 `InvalidRequest`），只能用前缀圈范围。这也是把上传键集中到 `quarantine/` 之类前缀下的一个理由。

有时不该等生命周期。用户取消、服务端发现重复会话时，直接调用 `AbortMultipartUpload`。相关权限（`s3:AbortMultipartUpload`、`s3:ListMultipartUploads`、`s3:ListParts`）只给应用角色，绝不下发给浏览器。

## 4. 校验收到的字节

直传之后服务端看不到字节，所以校验要设计成**上传之后、对外之前**的独立阶段。

### 4.1 客户端给的信息都可能撒谎

这是 OWASP File Upload Cheat Sheet 开篇的原则。`Content-Type` 由客户端决定，扩展名也是。

- 双扩展名与空字节：`photo.jpg.php`、`photo.php%00.jpg`
- 大小写变形：`.pHp`
- NTFS 备用数据流：`shell.asp:.jpg`
- 往上传目录塞 `.htaccess` 或 `web.config`，改变该目录的执行映射

所以顺序是：**白名单 → 服务端生成文件名 → 只按校验过的类型提供**。原始文件名只用于展示，对象键用 UUID 或 ULID 生成。这类缺陷属于 CWE-434（Unrestricted Upload of File with Dangerous Type）。

### 4.2 魔数之后，才是真正的校验

既然扩展名和 `Content-Type` 不可信，下一个信号就是文件头。

| 格式 | 签名（十六进制） | ASCII |
|---|---|---|
| PNG | `89 50 4E 47 0D 0A 1A 0A` | `‰PNG....` |
| JPEG | `FF D8 FF` | — |
| GIF | `47 49 46 38` | `GIF8` |
| PDF | `25 50 44 46` | `%PDF` |
| ZIP 系 | `50 4B 03 04` | `PK..` |

ZIP 签名被 DOCX、XLSX、PPTX、JAR、APK 共用。它只能告诉你“这是个 ZIP”，里面的内容另说。

只查魔数远远不够。攻击者可以在正确签名后面接别的内容（多语言文件／polyglot）。OWASP 也明确写着：签名校验“不应单独使用，绕过它既常见又容易”。真正的校验是**用该格式的解码器实际解析**。

- **图片** — 解码后重新编码成允许的格式，顺带清掉元数据（EXIF）。但重新编码本身就是攻击面：用 ImageMagick 时要在 policy.xml 里关闭 SVG、MVG、MSL、PS 编码器，并设置 `width`、`height`、`area`、`memory`、`map`、`disk` 上限。2016 年的 ImageTragick（CVE-2016-3714）走的正是这条路径。没有上限时，一个小文件在解码中就能申请几 GB 内存（图片炸弹）。
- **PDF** — 扩展名和签名检查**发现不了主动内容**。PDF 允许 JavaScript 动作、launch 动作和嵌入文件。如果别的用户会打开，就用 CDR（Content Disarm & Reconstruct）清除，或者只作为附件下载、不让浏览器直接打开。
- **ZIP** — OWASP 不建议允许 ZIP 上传：里面可以装任何东西，攻击面太宽。确实需要时，限制解压后的总量（zip bomb），并阻止路径穿越（`../`）。
- **恶意软件** — 有条件就在流水线里加 AV 扫描。扫描是异步的时候，关键规则是扫描通过之前绝不暴露文件。

### 4.3 SVG 是文档，不是图片

SVG 是 XML，可以带 `<script>`。放在 `<img src="...svg">` 里时浏览器不会执行脚本，但**直接打开这个 URL** 就完全不同了。如果上传文件和应用同源提供，那段脚本会在你域名的 Cookie 上下文里执行——存储型 XSS。

防御有三层。

1. **用不可执行的域名提供** — 比如 `user-content.example.com`，最好是另一个可注册域名。没有 Cookie、没有会话、没有同源权限。
2. **`Content-Security-Policy: default-src 'none'; sandbox`** — 即使被当作文档打开，也禁止脚本和外部加载。
3. **`Content-Disposition: attachment`** — 让浏览器下载而不是渲染。需要缩略图就在服务端栅格化成 PNG 另外提供。

干脆禁止 SVG 上传也是完全合理的选择。需要图标和 logo，就限定只有管理员能传。

### 4.4 隔离、校验、提升

在请求里做校验，就又回到了服务器中转。正确做法是把上传收进**隔离前缀**，异步校验后再提升。

```mermaid
flowchart TB
  U["浏览器直传"] --> Q["quarantine/ 前缀"]
  Q --> E["S3 Event 通知"]
  E --> QS["SQS 队列"]
  QS --> W["校验 Worker"]
  W --> M{"魔数与解码通过?"}
  M -->|"否"| R["移到 rejected/ 并通知用户"]
  M -->|"是"| V{"AV 扫描通过?"}
  V -->|"否"| R
  V -->|"是"| C["复制到 clean/"]
  C --> DB["DB 状态 ACTIVE"]
  C --> DEL["删除 quarantine 原件"]
```

- `quarantine/` **不配公开读策略**。上传 URL 只给写权限，读 URL 只在 `clean/` 上签发。
- S3 Event → SQS 是**至少一次**投递。让 Worker 幂等，同一个事件来两次结果也一样。重试与 DLQ 的设计和 [Webhook 实战设计](/zh/posts/webhook-design/) 里的接收流水线同构。
- 把校验状态写进数据库（`PENDING → SCANNING → ACTIVE/REJECTED`）。UI 在 `PENDING` 时显示处理中，`ACTIVE` 之前不发下载 URL。
- 提升通常是 `CopyObject` 复制到 `clean/`，再删原件。同桶内复制不经过你的服务器。

## 5. 安全地下发

### 5.1 四个下载响应头

下载往往比上传更危险。把用户上传的文件放在自己的源上直接打开，这个文件就成了攻击你站点的工具。

| 响应头 | 值 | 防住什么 |
|---|---|---|
| `Content-Disposition` | `attachment; filename="fallback.pdf"; filename*=UTF-8''...` | 内联渲染、HTML/SVG 执行 |
| `X-Content-Type-Options` | `nosniff` | 浏览器猜类型 |
| `Content-Type` | 校验过的类型或 `application/octet-stream` | 选错渲染器 |
| `Content-Security-Policy` | `default-src 'none'; sandbox` | 被当文档打开时的脚本与外部加载 |

中文文件名乱码是个老坑。RFC 6266 要求两种写法并存：`filename` 是 ASCII 回退值，`filename*` 是 RFC 5987 编码（`UTF-8''` 加百分号编码）。

```text
Content-Disposition: attachment; filename="report.pdf"; filename*=UTF-8''%E6%8A%A5%E5%91%8A.pdf
```

旧浏览器用 `filename`，新浏览器优先 `filename*`。把原始 UTF-8 塞进 `filename`，轻则头损坏，重则各浏览器解释不一致。

### 5.2 预签名 GET 也能带响应头

想让浏览器直接从 S3 下载，就用预签名 GET。它可以带 `response-content-disposition`、`response-content-type` 这类**响应覆盖参数**，并且这些参数会进入签名。S3 会把它们作为响应头返回，所以对象上存的 Content-Type 是什么都无所谓，你总能返回安全的值。

```java
GetObjectRequest request = GetObjectRequest.builder()
        .bucket(bucket)
        .key(key)
        .responseContentDisposition("attachment; filename=\"report.pdf\"; filename*=UTF-8''" + encodedName)
        .responseContentType("application/octet-stream")
        .build();

PresignedGetObjectRequest presigned = presigner.presignGetObject(b -> b
        .signatureDuration(Duration.ofMinutes(5))
        .getObjectRequest(request));
```

两个注意点。覆盖参数**属于签名**，客户端改写 URL 就会签名失败（这正是目的）。另外 S3 不会帮你加 `Content-Security-Policy` 和 `nosniff`，需要的话得用 CloudFront 响应头策略或反向代理补上。

### 5.3 多文件 ZIP 流式下载

“把选中的 20 个文件打包下载”出现的频率比想象中高。用 `ByteArrayOutputStream` 收集，20GB 就进了堆。用 `StreamingResponseBody` 流式输出，内存只占缓冲区。

```java
@GetMapping("/downloads/{batchId}")
public ResponseEntity<StreamingResponseBody> download(@PathVariable String batchId) {
    List<FileRef> files = batchService.files(batchId);

    StreamingResponseBody body = out -> {
        try (ZipOutputStream zip = new ZipOutputStream(out, StandardCharsets.UTF_8)) {
            for (FileRef file : files) {
                ZipEntry entry = new ZipEntry(file.displayName());
                zip.putNextEntry(entry);
                try (ResponseInputStream<GetObjectResponse> in = s3.getObject(b -> b
                        .bucket(bucket).key(file.key()))) {
                    in.transferTo(zip);
                }
                zip.closeEntry();
            }
        }
    };

    return ResponseEntity.ok()
            .header(HttpHeaders.CONTENT_DISPOSITION,
                    "attachment; filename=\"files.zip\"; filename*=UTF-8''files.zip")
            .contentType(MediaType.parseMediaType("application/zip"))
            .body(body);
}
```

- **流式输出无法回滚。** 响应头发出后再抛异常，客户端只会收到截断的 ZIP。开始前先检查存在性、权限、总大小，过程中的失败要写日志和指标。
- **异步超时要注意。** `StreamingResponseBody` 跑在 Servlet 异步线程上，`spring.mvc.async.request-timeout`（或容器的 `asyncTimeout`）必须大于整个传输时间。默认值太短，大 ZIP 会在中途断掉。
- **ZIP 条目名**要开 UTF-8 标志（`new ZipOutputStream(out, StandardCharsets.UTF_8)`），否则中文在 Windows 上会乱码。同名条目会被部分工具拒绝，重复时要加后缀去重。
- **单个大文件**更适合 Range 请求。预签名 GET 支持 `Range`，视频拖动和断点续传都能正常工作。

长时间传输要沿用 [超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/) 里的分层预算。如果网关超时比应用短，服务器还在写，客户端早就断了。

## 6. 实际配置与代码

### 6.1 SDK for Java v2：签发器只在服务端配置一次

```java
@Configuration
class StorageConfig {
    @Bean
    S3Presigner s3Presigner(@Value("${aws.region}") String region) {
        return S3Presigner.builder()
                .region(Region.of(region))
                .credentialsProvider(DefaultCredentialsProvider.create())
                .build();
    }
}

@Service
class UploadService {
    private final S3Presigner presigner;
    private final S3Client s3;
    private final String bucket;

    PresignedUpload presignPut(String key, String contentType) {
        PutObjectRequest request = PutObjectRequest.builder()
                .bucket(bucket)
                .key(key)
                .contentType(contentType)
                .build();

        PresignedPutObjectRequest presigned = presigner.presignPutObject(b -> b
                .signatureDuration(Duration.ofMinutes(10))
                .putObjectRequest(request));

        return new PresignedUpload(presigned.url().toString(), Map.of("Content-Type", contentType));
    }

    PartUrls presignParts(String key, String uploadId, int partCount) {
        List<PartUrl> parts = IntStream.rangeClosed(1, partCount)
                .mapToObj(n -> {
                    UploadPartRequest part = UploadPartRequest.builder()
                            .bucket(bucket)
                            .key(key)
                            .uploadId(uploadId)
                            .partNumber(n)
                            .build();
                    String url = presigner.presignUploadPart(b -> b
                            .signatureDuration(Duration.ofMinutes(15))
                            .uploadPartRequest(part)).url().toString();
                    return new PartUrl(n, url);
                })
                .toList();
        return new PartUrls(uploadId, parts);
    }
}
```

签发时传入的 `contentType` 是**签名的一部分**。客户端发别的值就会 `SignatureDoesNotMatch`，所以响应里要顺带说明“请原样发送这个请求头”。

### 6.2 前端：并行上传与收集 ETag

```js
const PART_SIZE = 16 * 1024 * 1024;
const CONCURRENCY = 4;

async function uploadMultipart(file) {
  const { uploadId, parts } = await postJson('/uploads/multipart', {
    filename: file.name,
    size: file.size,
    contentType: file.type,
  });

  const done = [];
  let cursor = 0;

  async function worker() {
    while (cursor < parts.length) {
      const part = parts[cursor++];
      const start = (part.partNumber - 1) * PART_SIZE;
      const blob = file.slice(start, Math.min(start + PART_SIZE, file.size));

      for (let attempt = 0; ; attempt++) {
        try {
          const res = await fetch(part.url, { method: 'PUT', body: blob });
          if (!res.ok) throw new Error(`part ${part.partNumber}: ${res.status}`);
          const etag = res.headers.get('ETag');
          if (!etag) throw new Error('没有 ETag — 检查 CORS ExposeHeaders');
          done.push({ partNumber: part.partNumber, etag });
          break;
        } catch (err) {
          if (attempt >= 3) throw err;
          await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
        }
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  return postJson('/uploads/multipart/complete', {
    uploadId,
    parts: done.sort((a, b) => a.partNumber - b.partNumber),
  });
}
```

- **限制并发数。** 一百个分片一起发会撞上浏览器连接上限，失败时还会形成重试风暴。4～6 比较合适。
- **两端的分片大小必须一致。** 服务端签发的分片编号和客户端切片的偏移对不上，组装结果就是坏的。把分片大小一起返回最稳妥。
- **只重试失败的分片。** 不要整个文件重来。
- **取消**时调用 `AbortMultipartUpload`；如果只是关了标签页，生命周期规则会回收。

### 6.3 检查清单

**上传**

- [ ] 服务端只发 URL，不接收字节
- [ ] 大小上限由 S3 强制执行（POST Policy 或上传后校验）
- [ ] 对象键由服务端生成，并按用户前缀隔离
- [ ] URL 有效期 10～15 分钟，并考虑临时凭据的失效
- [ ] CORS `ExposeHeaders` 里有 `ETag`
- [ ] 未完成的分片上传由 `AbortIncompleteMultipartUpload` 清理
- [ ] Complete 幂等，数据库状态按 `PENDING → ACTIVE` 流转
- [ ] 校验之前绝不提供文件

**安全与下载**

- [ ] 不信任 `Content-Type` 和扩展名，按白名单检查
- [ ] 魔数之外还有真正的解码（重新编码）
- [ ] 图片解码器设置了编码器与资源上限
- [ ] 对 PDF、ZIP 的主动内容有处理策略
- [ ] SVG 只从不可执行域名或作为附件下发
- [ ] 下载带 `attachment`、`nosniff`、校验过的 `Content-Type` 和 CSP
- [ ] 中文文件名使用 `filename*`
- [ ] ZIP 流式下载有异步超时和失败日志

## 结语

大文件处理不是一个“上传接口”，而是**四步：签发权限、直接收字节、事后校验、安全下发**。从服务器中转到直传的那一刻，线程、内存、网关上限的问题消失了，取而代之的是过期、CORS、成本和校验。其中成本悄悄漏掉的地方是未完成的分片上传，安全悄悄被攻破的地方是同源直接打开上传文件的下载响应。

按这个结构落地，上传路径就落在 [超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/) 的分层预算之上，完成处理遵循 [API 幂等键实战设计](/zh/posts/idempotency-key-design/) 的幂等规则，校验流水线与 [Webhook 实战设计](/zh/posts/webhook-design/) 里的至少一次接收处理同构。把这三套规则各套一遍，文件功能就只会在你预期的地方失败。
