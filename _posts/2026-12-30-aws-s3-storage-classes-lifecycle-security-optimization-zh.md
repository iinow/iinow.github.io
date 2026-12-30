---
layout: post
title: "AWS S3实战设计与成本优化：存储类别、Lifecycle、条件写入与S3 Tables/Vectors"
summary: "存储类别与Lifecycle转换陷阱（128KB规则、最低存储期限）、条件写入与删除、Bucket Keys，以及S3 Metadata、Tables V3、Vectors的S3实战设计指南。"
image: /img/og/aws-s3-storage-classes-lifecycle-security-optimization-zh.png
image_alt: "AWS S3实战设计与成本优化：存储类别、Lifecycle、条件写入与S3 Tables/Vectors"
category: 开发
lang: zh
ref: aws-s3-storage-classes-lifecycle-security-optimization
permalink: /zh/posts/aws-s3-storage-classes-lifecycle-security-optimization/
---

<dl class="facts">
  <div><dt>转换下限</dt><dd class="long">128<small>KB</small></dd></div>
  <div><dt>Bucket Key 节省</dt><dd class="long">99<small>%</small></dd></div>
  <div><dt>每索引向量</dt><dd class="long">20<small>亿</small></dd></div>
  <div><dt>Deep Archive 最低</dt><dd class="long">180<small>天</small></dd></div>
</dl>

S3 几乎不需要配置就能上手。创建存储桶，用 `aws s3 cp` 上传，从那一刻起就拥有十一个 9（99.999999999%）的持久性和毫秒级延迟。正因如此，很多团队把存储类别当成“控制台里的一个下拉框”。然而 S3 账单里让人意外的数字，往往不在存储容量那一行，而在它旁边的几行：7 天前中断的分段上传，其已上传分段会连续计费数月；数以百万计的 100KB 日志对象既产生转换请求费用，又受 128KB 默认规则影响；SSE-KMS 桶里每个对象都会触发一次 KMS 调用；两个工作进程同时写入同一个键，其中一份结果被无声覆盖。

2024 年到 2026 年之间，S3 的外部条件也发生了很大变化。2024 年 9 月，Lifecycle 转换的默认行为改变，**小于 128KB 的对象不会转换到任何存储类别**。2024 年 11 月，加入了 `If-Match` 条件写入和存储桶策略条件键。2025 年 9 月 16 日，通用存储桶支持了**条件删除**；同年 12 月，用于存储和查询向量的 **S3 Vectors** 正式发布。2026 年 9 月 30 日，**S3 Tables 支持了 Apache Iceberg V3 的全部数据类型**，把删除向量和行血缘带进了 S3 本身。本文以 2026 年 12 月的官方文档为准，按实战顺序梳理类别选择、Lifecycle、条件请求、加密与 Bucket Keys、数据与 AI 功能以及运维检查。

1. 选择存储类别 — 8 个类别、最低存储期限与最低计费大小、Intelligent-Tiering
2. Lifecycle 转换陷阱 — 128KB 默认规则、最低存储期限、标签重新评估、规则 JSON
3. 条件写入与条件删除 — If-None-Match 与 If-Match、状态码、存储桶策略强制、Java SDK v2
4. 安全与加密 — Block Public Access、SSE-KMS Bucket Keys、密钥策略与 CloudTrail 变化
5. 数据与 AI 功能 — S3 Metadata、S3 Tables Iceberg V3、S3 Vectors 限制
6. 成本陷阱、监控、诊断与 12 项检查清单

## 1. 选择存储类别 — 8 个类别、最低存储期限与最低计费大小、Intelligent-Tiering

### 1.1 各类别的最低存储期限与最低计费大小

S3 存储类别大致分为经常访问的数据（Standard、Express One Zone）、访问模式未知的数据（Intelligent-Tiering）、较少访问的数据（Standard-IA、One Zone-IA）以及长期归档（Glacier Instant Retrieval、Glacier Flexible Retrieval、Glacier Deep Archive）。不能只看单价挑选，因为**最低存储期限、最低计费大小、元数据开销和取回费用**因类别而异。

| 类别 | 最低期限 | 最低计费大小 | 特点 |
|---|---|---|---|
| Standard | 无 | 无 | 默认类别。3 个以上 AZ，99.99% 可用性设计（99.9% SLA） |
| Intelligent-Tiering | 无 | 128 KB | 30 天、90 天未访问自动下移。128 KB 以下不监控 |
| Express One Zone | 1 小时 | 无 | 目录存储桶，单 AZ，个位数毫秒，最高 200 万请求/秒 |
| Standard-IA | 30 天 | 128 KB | 毫秒读取，按 GB 收取取回费，3 个以上 AZ |
| One Zone-IA | 30 天 | 128 KB | 单 AZ，比 Standard-IA 便宜约 20%。可重建的数据 |
| Glacier Instant Retrieval | 90 天 | 128 KB | 归档但毫秒读取。有取回费 |
| Glacier Flexible Retrieval | 90 天 | 40 KB 元数据 | 分钟到小时级恢复（1 分钟到 12 小时），另加 32 KB 索引 |
| Glacier Deep Archive | 180 天 | 40 KB 元数据 | 12 小时内恢复，存储单价最低 |

表中两列会直接产生费用。**Standard-IA、One Zone-IA 和 Glacier Instant Retrieval 对小于 128KB 的对象也按 128KB 计费**；在最低存储期限之前删除、覆盖或转换到其他类别，会按剩余天数收取**按日折算的提前删除费**。Glacier Flexible Retrieval 和 Glacier Deep Archive 对每个对象附加元数据：**8KB 按 Standard 费率、32KB 按归档费率**计费。把数以百万计的 10KB 日志送到 Deep Archive，元数据费用可能超过数据本身的存储费。

不同区域价格不同，这里用 us-east-1 公开价目表（2026-12-14 发布，前 50TB 档）做个量级参考。

| 类别 | 存储（每 GB-月） | 备注 |
|---|---|---|
| Standard | $0.023 | 经常访问数据的基准线 |
| Intelligent-Tiering | Frequent $0.023 / IA $0.0125 / Archive Instant $0.004 | 每 1,000 个对象每月 $0.0025 监控费 |
| Standard-IA | $0.0125 | 按 GB 取回费、最低 30 天 |
| One Zone-IA | $0.01 | 单 AZ |
| Glacier Instant Retrieval | $0.004 | 取回 $0.03/GB |
| Glacier Flexible Retrieval | $0.0036 | 按恢复速度计费 |
| Glacier Deep Archive | $0.00099 | 最低 180 天 |

单价差超过 100 倍，但账单是 `存储单价 × GB + 请求、转换、取回费用 + 最低期限与最低大小修正` 的总和。所以不要从“旧的全都送 Glacier”出发，**先看对象数量和大小分布**再选类别。

### 1.2 Intelligent-Tiering 的访问层与 128KB 边界

S3 Intelligent-Tiering 面向访问模式未知或变化的数据。它在各层之间自动移动对象，移动不产生额外分级费，也没有取回费。

| 层 | 移动条件 | 存储单价（us-east-1） | 备注 |
|---|---|---|---|
| Frequent Access | 上传或转换后的默认层 | $0.023 | 小于 128 KB 的对象始终留在这里 |
| Infrequent Access | 连续 30 天未访问 | $0.0125 | 节省约 40%，被读后回到 Frequent |
| Archive Instant Access | 连续 90 天未访问 | $0.004 | 节省约 68%，仍保持毫秒读取 |
| Archive Access（可选） | 连续 90 天未访问 | $0.0036 | 异步，需要 `RestoreObject` 恢复 |
| Deep Archive Access（可选） | 连续 180 天未访问 | $0.00099 | 异步，最高节省 95% |

通过 `PutBucketIntelligentTieringConfiguration` 可以启用 Archive Access 和 Deep Archive Access，这两个层中的对象带有与 Glacier Flexible Retrieval、Deep Archive 相同的 40KB 元数据开销。**小于 128KB 的对象不在监控范围内，不会自动分层，只按 Frequent Access 费率计费**，也没有监控费。如果存储桶里大多是小对象，开启 Intelligent-Tiering 几乎省不了钱。

### 1.3 如何选择类别

```mermaid
flowchart TB
  A["对象访问模式"] --> B{"一个月内<br/>还会读吗?"}
  B -->|"是"| C["S3 Standard"]
  B -->|"否"| D{"能预测<br/>访问模式吗?"}
  D -->|"不能"| E["Intelligent-Tiering<br/>仅128KB以上"]
  D -->|"能"| F{"需要实时<br/>读取吗?"}
  F -->|"是"| G["Standard-IA · One Zone-IA"]
  F -->|"否"| H{"几小时内<br/>取回即可?"}
  H -->|"是"| I["Glacier Flexible<br/>Retrieval"]
  H -->|"否"| J["Glacier Deep Archive"]
```

归纳如下：

- **一个月内多次读取**：Standard，这是没有取回费和最低期限的基准线。
- **不确定是否读取且对象不小于 128KB**：Intelligent-Tiering，无需 Lifecycle 规则也会在 30 天、90 天后自动下移。
- **保存 30 天以上、偶尔读取**：Standard-IA。若是副本可用 One Zone-IA，但**必须承受单个 AZ 丢失的数据应使用 Standard-IA**。
- **归档但偶尔需要立即读取**：Glacier Instant Retrieval，有取回费，适合按季度或年度读取的数据。
- **恢复需要几小时也可以**：Glacier Flexible Retrieval 或 Deep Archive。对象较小时先计算 40KB 元数据开销。
- **延迟敏感的热数据**：Express One Zone（目录存储桶），不能与通用存储桶混用，也不支持 Lifecycle 转换。

与类别选择分开看，如果读过的数据会反复使用，在前面加一层缓存通常更划算。CDN 缓存设计见 [HTTP 缓存与 CDN 实战设计](/zh/posts/http-caching-cdn-design/)，预签名 URL 上传见 [Presigned URL 大文件上传设计](/zh/posts/presigned-url-file-upload-design/)。本文关注的是上传下载机制之后留下的存储、成本与安全问题。

## 2. Lifecycle 转换陷阱 — 128KB 默认规则、最低存储期限、标签重新评估、规则 JSON

### 2.1 2024 年 9 月改变的 128KB 默认规则

使用 Lifecycle 时最常见的失误是加了“30 天后转到 Glacier”，却发现小文件仍原封不动。从 2024 年 9 月起，S3 Lifecycle 的默认行为是**小于 128KB 的对象不会转换到任何存储类别**。转换请求按对象计费，对小对象来说转换成本会超过节省的存储费。

| 情形 | 2024-09 之前的默认 | 2024-09 之后的默认 |
|---|---|---|
| 小于 128KB → Standard-IA、One Zone-IA、Glacier Instant | 不转换 | 不转换 |
| 小于 128KB → Glacier Flexible、Deep Archive | 允许转换 | **不转换** |

2024 年 9 月之前创建的配置，在创建、编辑或删除规则之前会保留旧行为；一旦改动现有规则，就会切换到新默认。若仍想把小对象送到 Glacier Flexible Retrieval、Deep Archive，可以在 `PutBucketLifecycleConfiguration` 请求中通过 `x-amz-transition-default-minimum-object-size` 头恢复旧行为。反过来，如果只想转换某个大小以上的对象，直接在规则过滤条件里加 `ObjectSizeGreaterThan`（或 `ObjectSizeLessThan`）。

### 2.2 最低存储期限与单条规则约束

第二个陷阱是最低存储期限。每个类别都有最低期限，提前删除、覆盖或转换到其他类别会被收取**剩余天数的按日折算费用**。这与“删掉就不再收费”的直觉相反，所以 Lifecycle 日程本身必须与最低期限对齐。

另外，**同一条 Lifecycle 规则不能在低于最低存储期限的间隔内转换到下一类别**。官方示例很清楚：不能写一条规则在 4 天转入 Glacier Instant Retrieval（最低 90 天），20 天后再转入 Glacier Deep Archive；后者至少要等到第 94 天（90+4）。拆成两条规则虽然能建出来，但最低期限的按日费用照样收取。

```mermaid
flowchart TB
  A["Lifecycle规则评估<br/>标签过滤每天评估一次"] --> B{"对象大小<br/>128KB以上?"}
  B -->|"否"| X["默认不转换<br/>需要ObjectSizeGreaterThan"]
  B -->|"是"| C{"已过最低<br/>存储期限?"}
  C -->|"否"| Y["按日折算提前删除费<br/>+ 违反规则"]
  C -->|"是"| D["异步执行转换"]
  D --> E["执行时重新评估标签<br/>标签不在了就取消"]
```

### 2.3 支持的转换路径

S3 Lifecycle 转换像瀑布一样单向流动。

| 来源类别 | 可转换的目标 |
|---|---|
| Standard | Standard-IA、Intelligent-Tiering、One Zone-IA、Glacier Instant、Glacier Flexible、Glacier Deep Archive |
| Standard-IA | Intelligent-Tiering、One Zone-IA、Glacier Instant、Glacier Flexible、Glacier Deep Archive |
| Intelligent-Tiering | Frequent、Infrequent → One Zone-IA、Glacier Instant、Glacier Flexible、Deep Archive；Archive Instant → Glacier Instant、Flexible、Deep Archive；Archive Access → Glacier Flexible、Deep Archive；Deep Archive Access → Glacier Deep Archive |
| One Zone-IA | Glacier Flexible、Glacier Deep Archive |
| Glacier Instant Retrieval | Glacier Flexible、Glacier Deep Archive |
| Glacier Flexible Retrieval | 仅 Glacier Deep Archive |
| Glacier Deep Archive | 无（只能恢复后复制改类别） |

One Zone-IA 不能转到 Glacier Instant Retrieval；从 Glacier Flexible Retrieval 转出到其他类别，必须先恢复临时副本，再复制覆盖原对象。启用版本控制的存储桶中，复制状态为 `Pending` 或 `Failed` 的对象不能转换。

### 2.4 标签过滤在执行时会被重新评估

基于标签的转换过滤**每天评估一次**，匹配的对象进入异步队列。执行时 S3 会**重新检查对象当前的标签**，如果触发转换的标签当时已不存在，就不执行转换。评估与执行之间的时间不固定，因此**去掉标签并不能保证立即取消**。要阻止转换，去掉标签比停用规则更快（规则策略变更最多需要 15 分钟传播）。如果想在转换确实完成后安全去掉标签，先用 Lifecycle 事件通知确认完成再操作。

### 2.5 实战 Lifecycle 规则 JSON

把常用的三条规则放进同一份配置：清理未完成的分段上传、对 128KB 以上的日志分级转换并过期、清理非当前版本。转换日程遵守“第 90 天进入 Glacier Instant Retrieval 后至少再过 90 天才能转 Deep Archive”的约束。

```json
{
  "Rules": [
    {
      "ID": "abort-incomplete-multipart-uploads",
      "Status": "Enabled",
      "Filter": { "Prefix": "" },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 7 }
    },
    {
      "ID": "logs-tiering-and-expiration",
      "Status": "Enabled",
      "Filter": {
        "And": {
          "Prefix": "logs/",
          "ObjectSizeGreaterThan": 131072
        }
      },
      "Transitions": [
        { "Days": 30, "StorageClass": "STANDARD_IA" },
        { "Days": 90, "StorageClass": "GLACIER_IR" },
        { "Days": 180, "StorageClass": "DEEP_ARCHIVE" }
      ],
      "Expiration": { "Days": 365 }
    },
    {
      "ID": "expire-old-noncurrent-versions",
      "Status": "Enabled",
      "Filter": { "Prefix": "uploads/" },
      "NoncurrentVersionExpiration": {
        "NoncurrentDays": 30,
        "NewerNoncurrentVersions": 3
      }
    }
  ]
}
```

`ObjectSizeGreaterThan` 的单位是字节，128KB 写作 131072。应用命令如下：

```bash
aws s3api put-bucket-lifecycle-configuration \
  --bucket demo-bucket \
  --lifecycle-configuration file://lifecycle.json

# 查看已设置规则
aws s3api get-bucket-lifecycle-configuration --bucket demo-bucket
```

过期（`Expiration`）设置在第 180 天进入 Deep Archive 之后的第 365 天删除，已超过 Deep Archive 的 180 天最低期限。在启用版本控制的存储桶里，`NoncurrentVersionExpiration` 保留最新 3 个版本，30 天后清理较旧的非当前版本。开启了版本控制却漏掉这条规则，每次删除只会多出一个 delete marker，存储量并不会下降。

## 3. 条件写入与条件删除 — If-None-Match 与 If-Match、状态码、存储桶策略强制、Java SDK v2

### 3.1 If-None-Match: * — 只有键不存在时才写入

条件写入的第一种形式是 HTTP `If-None-Match` 头，值为单个 `*`，**只有同名键不存在当前版本时**写入才成功。它支持 `PutObject`、`CompleteMultipartUpload`、`CopyObject`，需要 `s3:PutObject` 权限，并且必须使用 SigV4 签名。

- 键不存在返回 `200 OK`，已存在返回 `412 Precondition Failed`。
- 在启用版本控制的存储桶中，没有当前版本或当前版本是 delete marker 时写入成功。
- 同一个键上有多个条件写入同时到达时，**先完成者成功**，其余返回 `412`。
- 写入过程中若有其他请求删除了该对象，可能收到 `409 Conflict`。`PutObject` 收到 `409` 可以重试，但 `CompleteMultipartUpload` 收到 `409` 必须从 `CreateMultipartUpload` **重新开始分段上传**。

### 3.2 If-Match: ETag — 只有读到的内容未变时才写入

第二种形式是用于乐观并发控制的 `If-Match` 头。S3 比较对象当前的 ETag，**只有一致时**才写入。需要 `s3:PutObject` 和 `s3:GetObject` 权限。

- ETag 一致返回 `200 OK`，不一致返回 `412 Precondition Failed`。
- 如果这期间对象被其他请求删除，键已不存在，返回 `404 Not Found`，需要重新上传。
- 并发请求下也可能出现 `409 Conflict`。
- **进行中的分段上传不在条件写入的比较范围内。** 客户端 A 正在分段上传时，客户端 B 可以用条件写入成功写入同一个键，随后 A 的 `CompleteMultipartUpload` 会以 `412` 失败。

### 3.3 条件删除 — 2025 年 9 月 16 日新增

自 2025 年 9 月 16 日起，通用存储桶支持**条件删除**。在 `DeleteObject`、`DeleteObjects` 上附加 `If-Match` 头，只有对象未变化（或存在）时才删除。没有额外费用，所有区域可用。

| 条件 | 头值 | 所需权限 | 成功 | 不一致 |
|---|---|---|---|---|
| 仅在内容未变时删除 | `If-Match: <ETag>` | `s3:DeleteObject` + `s3:GetObject` | `204 No Content` | `412 Precondition Failed` |
| 仅在存在时删除 | `If-Match: *` | `s3:DeleteObject` | `204 No Content` | `412`（delete marker 或不存在） |

`DeleteObjects`（批量）需要在 XML 正文中每个对象的 `ETag` 元素里填值，响应返回 `200 OK`，并通过 `<Deleted>`、`<Error>` 给出逐对象结果。条件删除同样**只评估当前版本**，删除或写入先完成的竞争可能返回 `409 Conflict` 或 `404 Not Found`。

```mermaid
flowchart TB
  A["条件写入或删除请求"] --> B{"哪种请求头?"}
  B -->|"If-None-Match: *"| C{"同名键的<br/>当前版本存在?"}
  C -->|"否"| OK1["200 · 新对象"]
  C -->|"是"| E1["412 Precondition Failed"]
  B -->|"If-Match: ETag"| D{"ETag 一致?"}
  D -->|"是"| OK2["200 · 替换或 204 删除"]
  D -->|"否"| E2["412 · 重读后重试"]
  D -->|"并发删除先行"| E3["404 Not Found"]
  B -->|"竞争期间删除完成"| E4["409 Conflict"]
```

### 3.4 用存储桶策略强制条件请求

为了防止应用代码漏掉条件头，可以用存储桶策略强制。S3 提供 `s3:if-none-match` 和 `s3:if-match` 条件键，配合检查头是否存在的 `Null` 条件，就变成“没有头就拒绝”。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowConditionalPut",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/app-writer" },
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::demo-bucket/*",
      "Condition": { "Null": { "s3:if-none-match": "false" } }
    },
    {
      "Sid": "AllowMultipartObjectCreation",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/app-writer" },
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::demo-bucket/*",
      "Condition": { "Bool": { "s3:ObjectCreationOperation": "false" } }
    }
  ]
}
```

第二条语句是关键。`CreateMultipartUpload`、`UploadPart`、`UploadPartCopy` 不接受条件头，所以用 `s3:ObjectCreationOperation` 为 `false` 的条件把分段上传的创建阶段排除在外。条件删除也用同样方式强制。下面的策略拒绝没有 `s3:if-match` 头的删除，同时授予 `s3:GetObject`，让带 ETag 值的条件删除能够工作。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowConditionalDeletes",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/app-writer" },
      "Action": "s3:DeleteObject",
      "Resource": "arn:aws:s3:::demo-bucket/*",
      "Condition": { "Null": { "s3:if-match": "false" } }
    },
    {
      "Sid": "AllowGetObjectForIfMatchEtag",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/app-writer" },
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::demo-bucket/*"
    }
  ]
}
```

用存储桶策略强制条件写入有一个副作用：在策略覆盖的存储桶或前缀下，**不带请求头的 `CopyObject` 会以 `403 Access Denied` 失败，带请求头的 `CopyObject` 会以 `501 Not Implemented` 失败**。如果该存储桶有复制流程，生效前先测试。

### 3.5 用 Java SDK v2 实现条件写入与删除

请求构建器提供 `ifNoneMatch`、`ifMatch`。应用中通过异常区分前置条件失败。

```java
S3Client s3 = S3Client.builder()
        .region(Region.AP_NORTHEAST_2)
        .build();

String bucket = "demo-bucket";
String key = "orders/2026/12/30/order-1001.json";

// 1) 仅当键不存在时创建 (If-None-Match: *)
try {
    s3.putObject(PutObjectRequest.builder()
                    .bucket(bucket)
                    .key(key)
                    .contentType("application/json")
                    .ifNoneMatch("*")
                    .build(),
            RequestBody.fromString(payload));
} catch (S3Exception e) {
    if (e.statusCode() == 412) {
        // 键已存在：不覆盖，处理已存在的情况
    } else if (e.statusCode() == 409) {
        // 并发删除竞争：PutObject 可以重试
    } else {
        throw e;
    }
}

// 2) 仅当读到的 ETag 未变时替换 (If-Match)
HeadObjectResponse head = s3.headObject(b -> b.bucket(bucket).key(key));
String etag = head.eTag();

try {
    s3.putObject(PutObjectRequest.builder()
                    .bucket(bucket)
                    .key(key)
                    .ifMatch(etag)
                    .build(),
            RequestBody.fromString(updated));
} catch (S3Exception e) {
    if (e.statusCode() == 412) {
        // 其他写入已先完成：重新读取、合并后重试
    } else if (e.statusCode() == 404) {
        // 期间已被删除：重新上传
    } else {
        throw e;
    }
}

// 3) 仅当读到的 ETag 未变时删除 (条件删除)
s3.deleteObject(DeleteObjectRequest.builder()
        .bucket(bucket)
        .key(key)
        .ifMatch(etag)
        .build());
```

要记住一个区别：`PutObject` 的 `409` 可以重试，而 `CompleteMultipartUpload` 的 `409` 必须重新发起上传。同一个思路也适用于 [DynamoDB 条件写入](/zh/posts/dynamodb-single-table-design-gsi-transactions-production/)的 `ConditionExpression`：存储不同，流程相同——把前置条件不一致当作异常，重新读取后再判断。

## 4. 安全与加密 — Block Public Access、SSE-KMS Bucket Keys、密钥策略与 CloudTrail 变化

### 4.1 存储桶的默认安全姿态

自 2023 年起，S3 存储桶仅靠默认值就相当安全。新存储桶采用禁用 ACL 的 **Bucket owner enforced** 所有权模型，默认开启 SSE-S3 加密，Block Public Access 在账户和存储桶级别阻止公开访问。实战中再确认以下五点。

- **Block Public Access**：除非确实需要公开，账户级和存储桶级都开启。即使使用静态网站托管或 CloudFront OAC，存储桶本身也可以保持私有。
- **强制 TLS**：在存储桶策略中加入拒绝 `aws:SecureTransport` 为 `false` 的请求的语句。
- **版本控制与 Object Lock**：防止误覆盖和误删除；受监管数据可考虑 WORM 保留（`Object Lock`）。
- **最小权限 IAM**：按存储桶、前缀和操作收窄。策略评估顺序和边界见 [AWS IAM 最小权限与跨账户安全](/zh/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)。
- **强制经 VPC 端点访问**：若 S3 只能走私有路径，可用策略条件要求经 Gateway Endpoint 访问。路由表关联遗漏导致费用上升的案例见 [AWS VPC 网络实战设计](/zh/posts/aws-vpc-nat-gateway-privatelink-networking-design/)。

### 4.2 服务端加密选项对比

| 选项 | 密钥管理 | Bucket Key | 特点 |
|---|---|---|---|
| SSE-S3 | S3 托管密钥（AES-256） | – | 默认加密，无密钥策略、无请求费 |
| SSE-KMS | KMS 客户托管密钥或 AWS 托管密钥 | 支持 | CloudTrail 审计、密钥策略与权限控制。有 KMS 请求费 |
| DSSE-KMS | 使用 KMS 密钥的双层加密 | **不支持** | 面向法规与合规的双层加密 |
| SSE-C | 由客户发送密钥 | – | 必须使用 HTTPS，密钥由客户管理 |

使用 SSE-KMS 时，每个对象都会产生 AWS KMS 调用。在读写数百万个对象的工作负载中，**KMS 请求费可能超过 S3 存储费**。这时要开启的就是 S3 Bucket Key。

### 4.3 S3 Bucket Keys 改变的三件事

开启 Bucket Key 后，S3 从 KMS 获取一个**存储桶级短期密钥**并暂存，新对象的数据密钥由它生成。S3 发往 KMS 的请求大幅减少，**SSE-KMS 请求成本最多降低 99%**。DSSE-KMS 不支持。开启前要注意官方文档强调的三点变化。

| 变化 | 内容 | 应对 |
|---|---|---|
| 加密上下文 | 由对象 ARN 变为**存储桶 ARN** | 把以对象 ARN 作条件的 `kms:EncryptionContext` IAM、密钥策略改为存储桶 ARN |
| 密钥策略重新评估 | 使用缓存的 Bucket Key 时，S3 不调用 KMS，**KMS 也不检查密钥策略** | 会话标签、源身份、网络、时间条件在 **S3 存储桶策略**中强制 |
| CloudTrail | KMS 事件记录**存储桶 ARN**而非对象 ARN，事件数量减少 | 调整以对象 ARN 为键的检测规则和审计查询 |

另外，Bucket Key **只对新对象生效**。存储桶中已有的对象不会自动改变，需要用 `CopyObject` 重写才会使用 Bucket Key。在请求方维度上，不同角色、账户或会话策略各自至少获取一次密钥；同一角色仅会话名称不同则共享缓存密钥。因此**请求方越少、用同一密钥频繁读取越多对象，节省越大**。

### 4.4 配置 Bucket Key — CLI 与 Java SDK v2

用 CLI 把存储桶默认加密设为 SSE-KMS 加 Bucket Key：

```bash
aws s3api put-bucket-encryption \
  --bucket demo-bucket \
  --server-side-encryption-configuration '{
    "Rules": [{
      "ApplyServerSideEncryptionByDefault": {
        "SSEAlgorithm": "aws:kms",
        "KMSMasterKeyID": "arn:aws:kms:ap-northeast-2:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab"
      },
      "BucketKeyEnabled": true
    }]
  }'
```

用 Java SDK v2 写同样的设置。也可以在单个对象上把 `bucketKeyEnabled` 覆盖为 `true` 或 `false`。

```java
s3.putBucketEncryption(PutBucketEncryptionRequest.builder()
        .bucket("demo-bucket")
        .serverSideEncryptionConfiguration(ServerSideEncryptionConfiguration.builder()
                .rules(ServerSideEncryptionRule.builder()
                        .applyServerSideEncryptionByDefault(ServerSideEncryptionByDefault.builder()
                                .sseAlgorithm(ServerSideEncryption.AWS_KMS)
                                .kmsMasterKeyID(kmsKeyArn)
                                .build())
                        .bucketKeyEnabled(true)
                        .build())
                .build())
        .build());

s3.putObject(PutObjectRequest.builder()
        .bucket("demo-bucket")
        .key("orders/2026/12/30/order-1001.json")
        .serverSideEncryption(ServerSideEncryption.AWS_KMS)
        .ssekmsKeyId(kmsKeyArn)
        .bucketKeyEnabled(true)
        .ifNoneMatch("*")
        .build(),
        RequestBody.fromString(payload));
```

如果 KMS 密钥策略或 IAM 策略里带有加密上下文条件，开启 Bucket Key 后可能出现意外的 `AccessDenied`，先检查 4.3 节的三点。信封加密与密钥管理全貌见 [Argon2id 与 KMS 信封加密实战设计](/zh/posts/data-encryption-argon2id-kms-envelope-design/)。

## 5. 数据与 AI 功能 — S3 Metadata、S3 Tables Iceberg V3、S3 Vectors 限制

### 5.1 S3 Metadata — 用 SQL 查看对象清单与变更历史

S3 Metadata 为通用存储桶自动维护一份**只读的 Apache Iceberg 表**来保存对象元数据。每个存储桶创建一个元数据表配置，其中最多包含三张表。

| 表 | 必需 | 内容 | 刷新 |
|---|---|---|---|
| journal table | 必需 | 配置创建后的对象变更事件（上传、删除、元数据更新、Lifecycle 转换等，基于 `PUT`、`DELETE`） | 接近实时 |
| live inventory table | 可选 | 存储桶中所有对象与版本的当前状态 | 首次回填最短 15 分钟至数小时，之后约 1 小时内反映 |
| annotation table | 可选 | 每个对象版本的最新注解 | 在配置中启用 |

元数据表保存在每个账户、每个区域一个的 AWS 托管表存储桶 `arn:aws:s3tables:region:account_id:bucket/aws-s3` 中，命名空间为 `b_general-purpose-bucket-name`。默认使用 SSE-S3 加密，首次配置后可改为 SSE-KMS。与 Glue Data Catalog（Amazon SageMaker Lakehouse）集成后，可以直接用 Athena、EMR、Redshift、Quick 查询，也可通过 Iceberg REST 端点用 Spark、Trino 读取。

live inventory table 的**回填会收费**，完成也需要时间，适合用 SQL 回答“存储桶里各类对象有多少、哪些没有用 SSE-KMS 加密”之类的问题。journal table 只记录配置后的变更，不会回填历史。

### 5.2 S3 Tables — 自动维护与 Iceberg V3

S3 Tables 是一种独立的存储桶类型**表存储桶（table bucket）**，用于存储 Apache Iceberg 表。它被设计为比通用存储桶提供更高的 TPS 和查询吞吐，S3 自动执行**压缩、快照管理以及移除未被引用的文件**。维护设置可以按表和表存储桶调整。访问控制使用单独的 `s3tables` 服务命名空间配置 IAM 与 SCP，表存储桶的 **Block Public Access 始终开启且无法关闭**。集成 Glue Data Catalog 后，Athena、Redshift、Spark 可以直接读取这些表。

2026 年 9 月 30 日，S3 Tables 支持了 Apache Iceberg V3 规范的全部数据类型。V3 的删除向量和行血缘等功能已于 2025 年 11 月先行加入，这次补充了 geometry、geography、unknown、纳秒时间戳以及列默认值。

| V3 功能 | 内容 | 实战要点 |
|---|---|---|
| 删除向量 | 用基于 Puffin 的二进制格式取代 V2 的位置删除文件 | 把 `write.delete.mode`、`write.update.mode`、`write.merge.mode` 设为 `merge-on-read` 才会用于写入 |
| 行血缘 | 为每行自动添加 `_row_id`、`_last_updated_sequence_number` | 用 `_last_updated_sequence_number > :seq` 做增量 CDC |
| 新数据类型 | variant、纳秒时间戳（带或不带时区）、geometry、geography、unknown | Spark 4.0+（Glue 6.0+、EMR 8.1+），**仅限 Parquet 表** |
| 列默认值 | 无需回填即可为新列填充已有行 | 模式演进时很有用 |

用 `ALTER TABLE ... SET TBLPROPERTIES ('format-version' = '3')` 可以原子升级而不重写数据，但**不可回退**。升级前要确认所有读取引擎都支持 V3，特别是 **Athena 无法读取 V3 表**。行血缘字段在升级后的第一次数据修改时初始化，不会回填历史。variant、geometry、geography、纳秒时间戳列不能放入压缩排序键，包含这些列的表仍可用其他类型列做排序和 Z-order 策略。V3 支持本身不额外收费，按 S3 Tables 标准价计费。

### 5.3 S3 Vectors — 每个索引 20 亿向量

Amazon S3 Vectors 于 2025 年 12 月 2 日正式发布，是**原生支持向量存储与查询的对象存储**。它在向量存储桶和向量索引中保存嵌入并执行相似度查询，无需预置基础设施，并提供强一致性。上传、存储与查询成本最多降低 90%，热状态查询延迟约 100ms，目标亚秒级响应。它与 Amazon Bedrock Knowledge Bases（RAG）及 Amazon OpenSearch Service（分层策略）原生集成。

| 项目 | 限制 |
|---|---|
| 每个索引的向量数 | 最多 20 亿 |
| 每个存储桶的索引与向量 | 10,000 个索引，最多 20 万亿向量 |
| 每个区域的向量存储桶 | 10,000 个 |
| 向量维度 | 1 至 4,096 |
| PutVectors、DeleteVectors | 每索引合计 1,000 请求/秒，每秒 2,500 个向量，最高 140MBps |
| 每次调用的向量数 | PutVectors、DeleteVectors 500 个，GetVectors 100 个 |
| QueryVectors Top-K | 最多 10,000，每页结果 100 条 |
| 每个向量的元数据 | ENHANCED 100KB / CLASSIC 40KB，最多 50 个键 |
| 可过滤与全文检索元数据 | 可过滤 ENHANCED 40KB / CLASSIC 2KB，全文检索键 10 个 |

`PutVectors` 请求体上限 20MiB；`QueryVectors` 的过滤条件在 ENHANCED 索引上最多 100 个，全文检索字段 10 个，查询文本每项 1,024 字符。**Top-K 上限为 10,000，但单个响应页为 100 条**，结果较多时需要分页。

S3 Vectors 适合不需要高 QPS、低延迟的大规模长期向量数据。需要实时高性能的向量放在 OpenSearch Service，不常查询的大量向量放在 S3 Vectors，这种分层架构正是官方文档建议的方式。

```mermaid
flowchart TB
  A["S3中积累的数据"] --> B{"想做什么?"}
  B -->|"用SQL查对象<br/>和变更历史"| C["S3 Metadata<br/>journal · inventory"]
  B -->|"大规模分析<br/>表"| D["S3 Tables<br/>Iceberg V3"]
  B -->|"嵌入搜索<br/>RAG"| E["S3 Vectors<br/>每索引20亿向量"]
```

| 功能 | 管理单位 | 适用场景 |
|---|---|---|
| S3 Metadata | 通用存储桶 | 审计对象清单与变更历史，查询标签和加密状态 |
| S3 Tables | 表存储桶 | 数据湖分析表；自动管理压缩与快照 |
| S3 Vectors | 向量存储桶与索引 | RAG、智能体记忆、大规模语义搜索 |

## 6. 成本陷阱、监控、诊断与 12 项检查清单

### 6.1 制造账单的成本陷阱

| 陷阱 | 为什么贵 | 应对 |
|---|---|---|
| 未完成的分段上传 | 已完成上传的分段在完成前持续产生存储费 | 设置 7 天的 `AbortIncompleteMultipartUpload`，定期用 `list-multipart-uploads` 检查 |
| 转换小于 128KB 的对象 | 转换请求按对象计费，节省几乎为零 | 用 `ObjectSizeGreaterThan` 过滤，保持 128KB 默认 |
| 最低存储期限前删除、覆盖或转换 | 按剩余天数折算的提前删除费 | 让规则日程匹配 30、90、180 天最低期限 |
| 只开版本控制、放任非当前版本 | 每次删除只多一个 delete marker，存储量不变 | `NoncurrentVersionExpiration` 加 `NewerNoncurrentVersions` |
| SSE-KMS 每个对象调用 KMS | KMS 请求费可能超过存储费 | 开启 Bucket Key，检查请求方数量与读取模式 |
| IA、Glacier 取回费 | 频繁读取会把存储节省抵消掉 | 用 Storage Class Analysis 看访问频率，热数据留在 Standard |
| 转换与取回请求费 | 对象越多请求费越高 | 合并为较大对象、批量转换、设置 Lifecycle 前先算费用 |
| 跨区域复制与传输 | CRR 有单独的请求和传输费 | 按前缀或标签收窄复制范围，重新评估复制必要性 |
| S3 Tables 监控费 | 表存储桶按对象收取监控费（us-east-1 每 1,000 个对象 $0.025） | 通过压缩合并小文件，减少对象数量 |

### 6.2 监控工具与指标

- **S3 Storage Lens**：查看组织整体以及账户、存储桶维度的存储量、请求、加密、Lifecycle 指标，分免费指标和高级指标。
- **S3 Inventory**：按日或按周生成对象清单（大小、存储类别、加密状态、复制状态），格式为 Parquet、CSV 或 ORC。用 SQL 找出小于 128KB 对象占比、版本堆积、未使用 Bucket Key 的对象。
- **Storage Class Analysis**：测量 Standard 与 Standard-IA 之间的转换收益。需要观察期，应尽早开启。
- **CloudWatch 指标**：`BucketSizeBytes`、`NumberOfObjects` 每天刷新一次，并通过 `StorageType` 维度区分类别；按存储桶启用请求指标后按 1 分钟粒度输出。
- **Cost Explorer**：通过 `TimedStorage-INT-AIA-ByteHrs`、`EarlyDelete-SIA` 等使用类型，追溯是哪个规则造成了提前删除费。

### 6.3 诊断命令

```bash
# 1) 检查未完成的分段上传
aws s3api list-multipart-uploads --bucket demo-bucket \
  --query 'Uploads[].[Key,Initiated]' --output table

# 2) 检查堆积的非当前版本
aws s3api list-object-versions --bucket demo-bucket --prefix uploads/ \
  --query 'Versions[?IsLatest==`false`].[Key,Size,LastModified]' --output table

# 3) Lifecycle、加密、版本控制与公开访问阻止状态
aws s3api get-bucket-lifecycle-configuration --bucket demo-bucket
aws s3api get-bucket-encryption --bucket demo-bucket
aws s3api get-bucket-versioning --bucket demo-bucket
aws s3api get-public-access-block --bucket demo-bucket
```

### 6.4 按症状排查

| 症状 | 原因 | 应对 |
|---|---|---|
| 设了 Lifecycle 规则但小文件仍不动 | 2024 年 9 月后小于 128KB 默认不转换 | `ObjectSizeGreaterThan` 过滤或 `x-amz-transition-default-minimum-object-size` 头 |
| 转换后账单反而增加 | 最低期限前转换或提前删除、转换请求费 | 重新计算规则日程，查看 `EarlyDelete-*` 使用类型 |
| 删除了对象但存储量没降 | 版本控制的非当前版本与 delete marker | `NoncurrentVersionExpiration`，检查 `list-object-versions` |
| 并发上传出现 `412` | 其他写入先成功 | 读取最新对象合并后用 `If-Match` 重试 |
| 上传过程中出现 `409` | 并发删除先完成 | `PutObject` 可重试，`CompleteMultipartUpload` 需重新开始 |
| 开启 Bucket Key 后 `AccessDenied` | 加密上下文改为存储桶 ARN | 把 KMS 密钥策略和 IAM 条件改为存储桶 ARN |
| CloudTrail 的 KMS 日志缺少对象 ARN | 使用缓存 Bucket Key 时只记录存储桶 ARN | 用存储桶策略强制会话条件，调整审计查询 |
| S3 Tables 升级 V3 后 Athena 查询失败 | Athena 不支持 V3 | 改用 Spark 4.0+、Glue 6.0+、EMR 8.1+ 引擎查询 |
| S3 Vectors 查询结果停在 100 条 | 每页结果 100 条 | 分页，或调整 Top-K 与过滤条件 |

### 6.5 12 项实战检查清单

| # | 检查项 |
|---|---|
| 1 | 是否先测量对象大小分布和访问频率再选择类别？ |
| 2 | 是否考虑了 128KB 的 Lifecycle 默认规则并按需添加 `ObjectSizeGreaterThan` 过滤？ |
| 3 | 各类别最低存储期限（30、90、180 天）与单条规则内的转换日程是否一致？ |
| 4 | 是否有 7 天中止未完成分段上传的规则及定期检查？ |
| 5 | 启用版本控制的存储桶是否设置了 `NoncurrentVersionExpiration` 与 `NewerNoncurrentVersions`？ |
| 6 | One Zone-IA 是否只用于副本，而未用于必须承受单个 AZ 丢失的数据？ |
| 7 | 应用是否实现条件写入（`If-None-Match: *`）和条件删除（`If-Match`），并处理 `412`、`409`、`404`？ |
| 8 | 用存储桶策略强制条件请求时，是否测试了 `s3:ObjectCreationOperation` 例外与 `CopyObject` 的 501 限制？ |
| 9 | SSE-KMS 存储桶是否开启 Bucket Key，并更新了加密上下文、密钥策略和 CloudTrail 规则？ |
| 10 | 是否评估了让已有对象使用 Bucket Key 的范围（`CopyObject` 重写）和成本？ |
| 11 | 是否检查了 Block Public Access、TLS 强制、Object Lock 与版本控制、最小权限 IAM？ |
| 12 | 是否用 Storage Lens、S3 Inventory、Cost Explorer 使用类型追踪每月的存储、请求、转换和提前删除费用？ |

### 6.6 结语

S3 的成本优化不是从价目表里挑最便宜的类别。要把**对象数量和大小分布、访问频率、最低存储期限，以及转换、取回、KMS 请求费**放在一起计算。2024 年 9 月的 128KB 默认规则、2025 年 9 月的条件删除、Bucket Keys，以及 S3 Metadata、Tables V3、Vectors 各自解决成本、安全、治理和 AI 数据等不同问题，但共同点是：**别直接相信默认值，按存储桶明确写出策略，反而更便宜也更安全。**

今天的事可以收窄为三件：确认每个存储桶都有 `AbortIncompleteMultipartUpload` 规则；在 SSE-KMS 存储桶上开启 Bucket Key 并检查密钥策略；在会并发写同一个键的路径上加入 `If-None-Match` 或 `If-Match`。
