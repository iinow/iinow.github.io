---
layout: post
title: "AWS CloudFront实战设计：缓存键、OAC、VPC Origins、Edge函数与定额套餐"
summary: "从CloudFront缓存键与最小TTL陷阱、OAC与VPC Origins的源站保护、Edge函数网络调用、缓存刷新成本，到2025年推出的定额套餐，依据2026年12月官方文档整理的实战设计指南。"
image: /img/og/aws-cloudfront-caching-oac-edge-functions-design-zh.png
image_alt: "AWS CloudFront实战设计：缓存键、OAC、VPC Origins、Edge函数与定额套餐"
category: 开发
lang: zh
ref: aws-cloudfront-caching-oac-edge-functions-design
permalink: /zh/posts/aws-cloudfront-caching-oac-edge-functions-design/
---

<dl class="facts">
  <div><dt>默认缓存TTL</dt><dd class="long">86,400<small>秒</small></dd></div>
  <div><dt>函数每百万次</dt><dd class="long">$0.10</dd></div>
  <div><dt>免费刷新</dt><dd class="long">1,000<small>个路径</small></dd></div>
  <div><dt>Pro套餐</dt><dd class="long">$15<small>/月</small></dd></div>
</dl>

把CloudFront放在站点前面并不难。把存储桶指定为源站、创建一个分配，内容立刻就从全球边缘节点发出。麻烦从这之后开始：账单上多出一行没预料到的费用，源站明明返回了`Cache-Control: no-store`，同一个响应却还是发出一整天；部署之后少数用户继续看到旧页面；没有经过CloudFront的请求也混进了源站。它们大多来自必须在默认值与文档之间做出选择的那些参数。

**2025年11月18日**，计费方式本身也多了一种。把CloudFront CDN、AWS WAF、DDoS防护、Route 53 DNS、CloudWatch Logs摄取、无服务器边缘计算和S3存储抵扣额度打包成**按月定额**的**定额套餐（flat-rate pricing plans）**，分为Free 0美元、Pro 15美元、Business 200美元、Premium 1,000美元四档，且没有超量费用。**2026年3月24日**加入Lambda@Edge、CAPTCHA、mTLS与AI活动仪表板；**5月12日**让Premium的用量额度最高可提到60亿请求和600 TB；**9月3日**起可以通过API、CLI、CloudFormation和CDK管理。源站一侧也在扩展：**2025年11月6日**跨账户VPC Origins、**2026年5月1日**VPC Origins支持WebSocket、**10月15日**双栈、**11月23日**到源站的HTTP/2、**12月10日**支持带TLS监听器的NLB。

本文以2026年12月的官方文档（`docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/`、`aws.amazon.com/cloudfront/pricing/`）为准，按实际工作中遇到这些决定的顺序整理。除特别说明外，美元金额以美国、加拿大、墨西哥边缘节点为准。

1. 缓存键设计 — Cache Policy与Origin Request Policy的分工、托管策略ID
2. TTL与`Cache-Control` — 最小TTL陷阱、`s-maxage`、stale指令、错误缓存
3. 源站保护 — S3 OAC、Lambda function URL OAC、VPC Origins、mTLS
4. Edge函数 — CloudFront Functions与Lambda@Edge、KeyValueStore、网络调用
5. 缓存刷新与部署 — 文件名版本化、标签刷新、传播
6. 定额套餐与成本设计 — 套餐对比、超额行为、不支持的功能、12项检查清单

## 1. 缓存键设计 — Cache Policy与Origin Request Policy的分工、托管策略ID

### 1.1 什么进缓存键，什么只发给源站

缓存命中率最终取决于**缓存键有多窄**。键里每多一个值，同一份内容就多一份副本，每份都要单独填满；反过来把值去掉，源站收到的信息变少，可能返回不该缓存的内容。为了不把这两件事混在一个设置里，CloudFront把它们分成两个策略。

| 区分 | Cache Policy | Origin Request Policy |
|---|---|---|
| 决定什么 | 缓存键（请求头、Cookie、查询字符串）与最小、默认、最大TTL | 不进缓存键、只转给源站的值 |
| 进入键后 | 每个值一份独立副本 | 无影响 |
| 典型用途 | 静态资源、HTML、API响应 | CORS用的`Origin`、`Referer`、认证头、排除`Host` |
| 缺失时 | 每个行为都必须指定 | 只转发最少量的请求头 |

有一条容易忽略的规则：**进入缓存键的值也会自动包含在源站请求里。** 因此对于源站真正要检查`Origin`的CORS响应，要判断两次。如果响应内容随`Origin`变化，就必须进键；如果源站只想记日志，用Origin Request Policy发过去就够。

```mermaid
flowchart TB
  A["查看器请求"] --> B["计算缓存键<br/>规范化请求头、Cookie、查询"]
  B --> C{"边缘已有<br/>同一键吗"}
  C -->|"有且新鲜"| D["边缘直接响应<br/>零源站请求"]
  C -->|"无或已过期"| E["Origin Request Policy<br/>附带更多值"]
  E --> F["源站请求<br/>OAC签名、VPC Origin"]
  F --> G["计算TTL<br/>在最小与最大之间取值"]
  G --> H["写入缓存后响应"]
```

### 1.2 托管策略的真实取值

自己写策略之前，先看清托管策略里是什么。只看名字挑选，就会掉进下面要讲的陷阱。

| 托管Cache Policy | TTL（秒）<br>最小·默认·最大 | 缓存键 |
|---|---|---|
| `CachingOptimized` | `1`<br>`86,400`<br>`31,536,000` | 无查询、无Cookie，只有规范化`Accept-Encoding` |
| `CachingOptimizedForUncompressedObjects` | `1`<br>`86,400`<br>`31,536,000` | 同上，只关闭压缩缓存 |
| `CachingDisabled` | `0`<br>`0`<br>`0` | 无。用于动态响应 |
| `UseOriginCacheControlHeaders` | `0`<br>`0`<br>`31,536,000` | `Host`、`Origin`、`X-HTTP-Method*`**以及全部Cookie** |
| `UseOriginCacheControlHeaders-QueryStrings` | `0`<br>`0`<br>`31,536,000` | 同上再加全部查询字符串 |

在CLI或CloudFormation里写的策略ID如下。

```
CachingOptimized                          658327ea-f89d-4fab-a63d-7e88639e58f6
CachingOptimizedForUncompressedObjects    b2884449-e4de-46a7-ac36-70bc7f1ddd6d
CachingDisabled                           4135ea2d-6df8-44a3-9df3-4b5a84be39ad
UseOriginCacheControlHeaders              83da9c7e-98b4-4e11-a168-04f0df8e2c65
UseOriginCacheControlHeaders-QueryStrings 4cc15a8a-d715-48a4-82b8-cc0b614638fe
```

`UseOriginCacheControlHeaders`与名字相反，**会把所有Cookie放进缓存键**。把它用在带会话Cookie的HTML上，每个访问者都会生成一份副本，命中率实际上等于零。如果想让源站的`Cache-Control`说了算，更安全的做法是自建最小TTL 0、默认TTL 0的策略，只把需要的值放进键。

相反，`CachingOptimized`会把查询字符串从键里去掉。在`?page=2`或`?v=3`会改变内容的路径上，这个策略可能把第一页的内容返回给第二页的请求。它适合带哈希的静态文件，不适合按查询变化的路径。

### 1.3 按资源类型拆分行为

实际工作中，一个分配上会按路径设置多个缓存行为。常见的是四类。

| 路径示例 | 缓存策略与TTL（秒） | 缓存键与转发 |
|---|---|---|
| `/assets/app.3f9a1c.js` | 自建（哈希）<br>`0` / `31,536,000` / `31,536,000` | 无键 · 无额外转发 |
| `/`、`/posts/*`的HTML | 自建（HTML）<br>`0` / `60` / `300` | 无键（或语言请求头） · 除`Host`外全部 |
| `/api/v1/*` | `CachingDisabled`<br>`0` / `0` / `0` | 无键 · `Authorization`、`Origin` |
| `/api/v1/products` | 自建（API）<br>`0` / `30` / `120` | 仅指定查询 · `Authorization` |

带哈希的资源不需要调高最小TTL。源站发送`max-age=31536000, immutable`，最小值为0也能缓存一年。调高最小TTL的那一刻，源站的`no-store`就被忽略了。

```hcl
resource "aws_cloudfront_cache_policy" "html" {
  name        = "html-short-ttl"
  min_ttl     = 0
  default_ttl = 60
  max_ttl     = 300

  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_brotli = true
    enable_accept_encoding_gzip   = true
    cookies_config { cookie_behavior = "none" }
    headers_config { header_behavior = "none" }
    query_strings_config { query_string_behavior = "none" }
  }
}

resource "aws_cloudfront_origin_request_policy" "all_but_host" {
  name = "all-viewer-except-host"
  cookies_config { cookie_behavior = "all" }
  headers_config {
    header_behavior = "allViewerExceptHostHeader"
  }
  query_strings_config { query_string_behavior = "all" }
}

resource "aws_cloudfront_distribution" "site" {
  enabled = true

  origin {
    domain_name              = aws_s3_bucket.site.bucket_regional_domain_name
    origin_id                = "s3-site"
    origin_access_control_id = aws_cloudfront_origin_access_control.site.id
  }

  default_cache_behavior {
    target_origin_id       = "s3-site"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    cache_policy_id            = aws_cloudfront_cache_policy.html.id
    origin_request_policy_id   = aws_cloudfront_origin_request_policy.all_but_host.id
    response_headers_policy_id = "67f8449f-13c1-4d29-9b0c-6b0dbb0e1e6b"
  }

  ordered_cache_behavior {
    path_pattern           = "/assets/*"
    target_origin_id       = "s3-site"
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    cache_policy_id = "658327ea-f89d-4fab-a63d-7e88639e58f6"
  }

  restrictions {
    geo_restriction { restriction_type = "none" }
  }
  viewer_certificate {
    cloudfront_default_certificate = true
  }
}
```

### 1.4 查看命中率

键改动的效果要看CloudWatch指标和日志。分配级别的`CacheHitRate`是命中占请求的比例，同时还有`Requests`、`BytesDownloaded`、`BytesUploaded`、`4xxErrorRate`、`5xxErrorRate`、`TotalErrorRate`。响应头`x-cache`会给出`Hit from cloudfront`、`Miss from cloudfront`、`RefreshHit from cloudfront`、`Error from cloudfront`等值，标准访问日志记录`x-edge-result-type`（Hit、Miss、RefreshHit、Error、LimitExceeded等）和`x-edge-response-result-type`。标准日志一个请求一行，可以自己算命中率。

```bash
# 分配级命中率（最近1小时，5分钟粒度）
aws cloudwatch get-metric-statistics \
  --namespace AWS/CloudFront \
  --metric-name CacheHitRate \
  --dimensions Name=DistributionId,Value=E1PDK09ESKHJWT \
             Name=Region,Value=Global \
  --start-time "$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%SZ)" \
  --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --period 300 --statistics Average
```

数字偏低时按顺序排查：是否有不该进键的查询字符串或Cookie、TTL是否过短、`Vary`头是否每次响应都不同、是否是签名URL这类地址每次变化的路径。签名URL和签名Cookie的地址或Cookie每次都变，键永远对不上；如果不需要缓存，应该用`CachingDisabled`拆开。签名URL的设计见[Presigned URL大文件上传设计](/zh/posts/presigned-url-file-upload-design/)。

## 2. TTL与Cache-Control — 源站请求头何时获胜、何时失效

### 2.1 计算规则：请求头被夹在最小与最大之间

CloudFront的TTL是把`源站请求头想要的值`夹在`策略的最小、最大TTL`之间。没有请求头时使用默认TTL。

| 源站请求头 | 最小TTL = 0 | 最小TTL > 0 |
|---|---|---|
| `Cache-Control: max-age=N` | N与最大TTL中较小者 | N被夹在最小与最大之间 |
| `Cache-Control: s-maxage=N` | N与最大TTL中较小者 | N被夹在最小与最大之间 |
| 没有`Cache-Control` | 默认TTL | 最小TTL与默认TTL中较大者 |
| `Expires: 日期` | 日期与最大TTL中较早者 | 日期被夹在最小与最大之间 |
| `no-cache`、`no-store`、`private` | 遵守（不缓存） | **忽略，按最小TTL缓存** |

最后一行是本文最贵的一格。`CachingOptimized`的最小TTL是1秒，影响不大；Amplify的托管策略是最小2秒、最大600秒。而在一台缓存带会话响应的分配上，把最小TTL设成3,600秒，源站即使返回`private`，同一个响应也会发一小时。可能含个性化内容的路径要守住**最小TTL 0**，只让源站请求头决定。

另外，**已经缓存的对象的剩余时间不会因为修改TTL设置而改变。** 策略改完、配置传播完成，旧副本仍然活着，所以急着生效时要把刷新一起加上。

### 2.2 用s-maxage分开CDN与浏览器

`max-age`由浏览器和CloudFront一起读，`s-maxage`由共享缓存（即CloudFront）优先读。于是可以做出“边缘5分钟、浏览器0秒”这种与通常方向相反的设置。

```http
Cache-Control: public, max-age=0, s-maxage=300, stale-while-revalidate=600, stale-if-error=86400
```

这个响应让浏览器每次都要确认，而CloudFront在5分钟内用自己的缓存回答。`stale-while-revalidate`在5分钟过后先把旧响应发出去、在后台刷新；`stale-if-error`在源站返回5xx或无法连通时继续使用旧响应。两者都**不能超过最大TTL**。最大TTL是300秒时，写`stale-if-error=86400`也只有300秒。

`stale-if-error=0`是反方向的用法。源站宕机时绝不能用旧响应顶替的路径（库存、支付状态等）要写这个值，让错误原样返回。

### 2.3 错误响应默认缓存10秒

源站返回4xx或5xx时，CloudFront默认把这个错误缓存**10秒**（Error Caching Minimum TTL）。部署后因配置错误出现403，改好之后最多还会继续10秒。如果源站同时返回`Cache-Control: max-age`或`s-maxage`，按**两者中较大的值**缓存；在404、410、414、501上加`no-store`则不缓存。S3源站上把这个值设为0，实际仍按1秒生效。

CloudFront无条件缓存404、414、500、501、502、503、504，只有源站返回`max-age`或`s-maxage`时才缓存400、403、405、412、415。故障期间缓存503会让恢复后仍短暂出错，因此健康检查和API路径的错误缓存TTL要短。

### 2.4 响应头策略里的Cache-Control只到浏览器

响应头策略可以添加`Cache-Control`，但这个头**只加在发给查看器的响应上，对CloudFront的缓存判断没有影响**。“我在响应头策略里放了`no-store`，API就不会被缓存”并不成立：缓存与否由缓存策略决定，响应头策略只改变浏览器行为。反方向的陷阱同样存在：**查看器请求里的`Cache-Control`和`Pragma`会被CloudFront忽略。** 浏览器刷新清不掉边缘缓存，那种情况要用刷新（invalidation）。

### 2.5 怎么定这些头

| 对象 | 请求头与理由 |
|---|---|
| `app.3f9a1c.js`、`style.8b2d.css` | `public`, `max-age=31536000`, `immutable`<br>文件名带哈希，版本随内容变化，无需刷新 |
| HTML文档 | `public`, `max-age=0`, `s-maxage=60`, `stale-while-revalidate=600`<br>部署后一分钟内出新文档，流量由边缘吸收 |
| 公开GET API | `public`, `max-age=0`, `s-maxage=30`, `stale-if-error=0`<br>短缓存，同时不隐藏错误 |
| 登录后响应 | `private`, `no-store`<br>只在最小TTL为0的路径上有意义 |
| 下载文件 | `public`, `max-age=86400`<br>很少替换 |

```nginx
# nginx：哈希资源与HTML分开
location ~* \.(js|css|woff2|png|svg)$ {
    add_header Cache-Control "public, max-age=31536000, immutable" always;
}

location / {
    add_header Cache-Control "public, max-age=0, s-maxage=60, stale-while-revalidate=600" always;
}

location /api/ {
    add_header Cache-Control "private, no-store" always;
    add_header CDN-Cache-Control "no-store" always;   # 面向其他CDN，CloudFront不读取
}
```

这里要注意`CDN-Cache-Control`。它是RFC 9213的定向请求头，使用很广，但**CloudFront官方文档只规定`Cache-Control`和`Expires`，并未涉及`CDN-Cache-Control`。** 在CloudFront上区分边缘与浏览器要用`s-maxage`和缓存策略；只依赖定向头，可能悄悄退回默认TTL。

Spring Boot里则把两侧的值都写清楚。

```java
@Configuration
public class CacheHeaderConfig implements WebMvcConfigurer {

    @Override
    public void addResourceHandlers(ResourceHandlerRegistry registry) {
        registry.addResourceHandler("/assets/**")
                .addResourceLocations("classpath:/static/assets/")
                .setCacheControl(CacheControl.maxAge(Duration.ofDays(365)).immutable());
    }

    @Bean
    public Filter cacheControlForApi() {
        return (request, response, chain) -> {
            response.setHeader("Cache-Control", "private, no-store");
            chain.doFilter(request, response);
        };
    }
}
```

## 3. 源站保护 — S3 OAC、Lambda function URL OAC、VPC Origins、mTLS

### 3.1 三种方法覆盖三类源站

让源站只能通过CloudFront访问，方法随源站类型而变。三者不是互相替代，而是覆盖不同的源站。

| 方法 | 源站与套餐 | 拦截方式 |
|---|---|---|
| S3 OAC | S3存储桶 · Free | SigV4签名加桶策略里的`AWS:SourceArn`条件 |
| Lambda function URL OAC | Lambda function URL · Free | SigV4加函数策略上的两项权限 |
| VPC Origins | 私有子网的ALB、NLB、EC2 · Business | 只通过托管ENI连接，没有公网地址 |
| Origin mTLS | 自定义源站 · Business | 校验客户端证书 |
| Viewer mTLS | 查看器到CloudFront · Premium | 校验查看器证书 |

按量计费下VPC Origins和OAC都不额外收费。定额套餐里，VPC Origins与Origin mTLS在Business起可用，Viewer mTLS属于Premium。

```mermaid
flowchart TB
  A["要让源站<br/>不暴露在公网"] --> B{"源站是什么"}
  B -->|"S3存储桶"| C["S3 OAC<br/>桶保持私有"]
  B -->|"Lambda function URL"| D["Lambda OAC<br/>AuthType AWS_IAM"]
  B -->|"私有子网的<br/>ALB、NLB、EC2"| E["VPC Origins<br/>托管ENI连接"]
  B -->|"有公网地址的<br/>自定义源站"| F["Origin mTLS<br/>或共享密钥请求头"]
  C --> G["桶策略里加<br/>SourceArn条件"]
  D --> H["InvokeFunctionUrl与<br/>InvokeFunction两项权限"]
  E --> I["安全组放行<br/>CloudFront前缀列表"]
```

### 3.2 S3 OAC — 签名与桶策略要配套

OAC取代了过去的OAI。与OAI不同，它支持所有区域的桶、SSE-KMS，以及`PUT`、`DELETE`这类动态请求。源站域名必须是`<bucket-name>.s3.<region>.amazonaws.com`形式，而不是网站端点；桶的所有权必须是`Bucket owner enforced`。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowCloudFrontServicePrincipalReadOnly",
      "Effect": "Allow",
      "Principal": { "Service": "cloudfront.amazonaws.com" },
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::demo-site-bucket/*",
      "Condition": {
        "StringEquals": {
          "AWS:SourceArn": "arn:aws:cloudfront::111122223333:distribution/E1PDK09ESKHJWT"
        }
      }
    }
  ]
}
```

签名行为（`SigningBehavior`）建议用`always`（控制台的Sign requests）。只有这个设置会让CloudFront到S3之间始终以HTTPS签名。选择`never`或`no-override`时，连接协议会跟随查看器协议策略，而且不会覆盖`Authorization`头，应用自己加的认证头可能原封不动地到达S3。

### 3.3 Lambda function URL OAC — 两项权限与请求体哈希

以Lambda function URL为源站时，把函数URL的`AuthType`设为`AWS_IAM`，并给CloudFront服务主体授权。这里，**2025年10月之后创建的函数URL需要`lambda:InvokeFunctionUrl`和`lambda:InvokeFunction`两项权限**。只给一项会得到`403 AccessDeniedException`，这是照抄旧IaC示例时常见的错误。

```bash
aws lambda add-permission \
  --function-name demo-api \
  --statement-id AllowCloudFrontServicePrincipal \
  --action lambda:InvokeFunctionUrl \
  --principal cloudfront.amazonaws.com \
  --source-arn arn:aws:cloudfront::111122223333:distribution/E1PDK09ESKHJWT

aws lambda add-permission \
  --function-name demo-api \
  --statement-id AllowCloudFrontServicePrincipalInvokeFunction \
  --action lambda:InvokeFunction \
  --principal cloudfront.amazonaws.com \
  --source-arn arn:aws:cloudfront::111122223333:distribution/E1PDK09ESKHJWT
```

第二个陷阱是请求体。Lambda不接受未签名的负载，所以`PUT`、`POST`时**客户端必须把请求体的SHA-256放进`x-amz-content-sha256`头**。没有这个头就会得到`InvalidSignatureException`。浏览器不会发送这个头，因此需要浏览器直接上传的路径应改用API Gateway或签名URL。另外，把查看器的`Host`头原样转发会让Lambda无法工作，源站请求策略要用`AllViewerExceptHostHeader`（`b689b0a8-53d0-40ab-baf2-68738e2966ac`）。

### 3.4 VPC Origins — 把私有子网直接当源站

VPC Origins把私有子网里的ALB、NLB、EC2当作源站。CloudFront会在该子网创建由服务托管的ENI，因此源站不需要任何公网地址。

| 项目 | 内容 |
|---|---|
| 支持的源站 | ALB、NLB、EC2。Gateway Load Balancer不可用 |
| VPC要求 | 必须有互联网网关（不用于路由）；私有子网至少一个可用IPv4地址（双栈还需一个IPv6地址） |
| 安全组 | 源站资源必须挂安全组，NLB也不例外 |
| 放行方式 | CloudFront托管前缀列表（`com.amazonaws.global.cloudfront.origin-facing`）或服务托管安全组（`CloudFront-VPCOrigins-Service-SG`） |
| 额外费用 | 无 |
| 限制 | 不能使用Lambda@Edge的origin request、origin response触发器；入站NACL规则不评估，出站需放行临时端口 |
| 跨账户 | 通过AWS RAM共享，消费方账户在`us-east-1`接受，不能再次共享 |

过去一年功能增长很快，设计文档较旧时先看这张表。

| 日期 | 新增内容 | 实际意义 |
|---|---|---|
| 2025-11-06 | 跨账户VPC Origins（AWS RAM） | 网络账户与服务账户可以分开 |
| 2026-05-01 | VPC Origins支持WebSocket | 私有子网的实时服务也能走单一入口 |
| 2026-10-15 | 双栈VPC Origins | 到私有源站的端到端IPv6 |
| 2026-11-23 | 到自定义与VPC源站的HTTP/2 | 连接更少，有利于API与智能体负载 |
| 2026-12-10 | 带TLS监听器的NLB | TLS终止放在NLB上也能保持私有 |

```bash
# 创建VPC源站并关联到分配（使用NLB的内部DNS名）
aws cloudfront create-vpc-origin \
  --vpc-origin-endpoint-config \
    EndpointArn=arn:aws:elasticloadbalancing:ap-northeast-2:111122223333:loadbalancer/net/demo/1a2b3c4d5e6f7a8b
```

配合VPC Origins，可以把安全组收窄到CloudFront前缀列表，从结构上挡住“绕过CloudFront直达源站”的请求。此时源站看到的客户端IP是CloudFront边缘IP而不是访问者IP，若需要真实地址，要用源站请求策略转发`CloudFront-Viewer-Address`。

### 3.5 源站保护常见症状

| 症状 | 原因 | 处理 |
|---|---|---|
| CloudFront与直接访问S3都返回403 | 桶策略里的`SourceArn`指向别的分配 | 核对分配ID后修正 |
| 返回403并伴随`AccessDeniedException` | 函数URL只有`InvokeFunctionUrl` | 补上`lambda:InvokeFunction` |
| 只有POST出现`InvalidSignatureException` | 缺少请求体的SHA-256头 | 计算并发送`x-amz-content-sha256` |
| Lambda源站返回502 | 转发了查看器的`Host`头 | 换成`AllViewerExceptHostHeader` |
| VPC源站创建失败 | 子网没有可用IPv4地址或未挂安全组 | 检查子网与安全组 |
| VPC源站连接超时 | 入站安全组未放行前缀列表 | 放行`origin-facing` |
| 日志里的客户端IP全是AWS网段 | 代理结构 | 使用`CloudFront-Viewer-Address` |

## 4. Edge函数 — CloudFront Functions与Lambda@Edge、KeyValueStore、网络调用

### 4.1 两个运行环境的边界

| 项目 | CloudFront Functions | Lambda@Edge |
|---|---|---|
| 语言 | JavaScript（兼容ECMAScript 5.1，运行时2.0支持async与KVS） | Node.js、Python |
| 事件 | 查看器请求、查看器响应 | 查看器请求与响应、源站请求与响应 |
| 执行时间 | 不足1毫秒 | 最长30秒 |
| 内存与代码 | 2 MB、10 KB | 查看器128 MB，源站最大10,240 MB；压缩后50 MB |
| 扩展 | 每秒数百万请求 | 每区域每秒10,000请求 |
| 请求体访问 | 不可 | 可以 |
| 网络 | 对同一分配上的源站**调用1次** | 任意目标 |
| 部署 | 全局 | 部署在`us-east-1`后复制，必须使用编号版本 |
| 价格 | 每百万次调用0.10美元（每月200万次免费） | 每百万次0.60美元加每GB-秒0.00005001美元，无免费额度 |

选择通常很直接：URL与请求头的字符串处理、JWT校验、简单重定向放在CloudFront Functions就够，而且便宜得多。需要读取请求体、需要第三方库、网络调用超过一次，或者在源站请求、响应阶段动手，就用Lambda@Edge。

```mermaid
flowchart TB
  A["想在边缘执行的逻辑"] --> B{"需要读取<br/>请求体吗"}
  B -->|"是"| C["Lambda@Edge<br/>源站事件"]
  B -->|"否"| D{"网络调用<br/>超过一次吗"}
  D -->|"是"| C
  D -->|"否"| E{"需要第三方库或<br/>更长执行时间吗"}
  E -->|"是"| C
  E -->|"否"| F["CloudFront Functions<br/>查看器事件"]
  F --> G{"值变化频繁吗"}
  G -->|"否"| H["查询KeyValueStore"]
  G -->|"是"| I["cf.fetch调用1次<br/>Pro套餐及以上"]
```

### 4.2 把重定向表放到KeyValueStore

KVS最多5 MB，键512字节、值1 KB。适合重定向表、功能开关这类一天只变几次的数据。它只在运行时2.0可用，一个函数配一个KVS，一个KVS最多被100个函数共享。

```javascript
import cf from 'cloudfront';

const kvsHandle = cf.kvs();

async function handler(event) {
  const request = event.request;
  const segments = request.uri.split('/');
  const key = segments[1];

  try {
    const target = await kvsHandle.get(key);
    segments[1] = target;
    request.uri = segments.join('/');
  } catch (err) {
    // 没有键时保持原路径
    console.log('kvs miss: ' + key);
  }
  return request;
}
```

要注意`Promise.all`这类组合。把多次KVS读取放进`Promise.all`会大量占用2 MB的函数内存，性能也没有好处。按顺序`await`才是推荐写法。另外KVS查询不会出现在CloudTrail数据事件里，“谁在什么时候改了哪条重定向”要通过部署历史管理。

### 4.3 网络调用 — 2026年11月新增的选项

从**2026年11月18日**起，CloudFront Functions可以在处理请求时**对同一分配上配置的源站调用一次**（`cf.fetch()`、`cf.beacon()`）。在此之前，这类逻辑必须移到Lambda@Edge或放在源站处理。

| 项目 | 取值 |
|---|---|
| 调用次数 | 每次调用1次（`fetch`与`beacon`合计） |
| 超时 | 1秒（从连接到最后一个字节） |
| 请求与响应体 | 各10 KB |
| 请求头合计 | 10 KB，名称256字节、值1,783字节 |
| 路径与查询 | 8 KB |
| 价格 | 每百万次0.10美元（函数调用费另计），定额套餐Pro及以上包含 |

方便的同时边界也很硬。只能传源站ID和路径，不能用主机名。OAC签名、VPC Origins、连接复用、源站自定义头、源站mTLS都由CloudFront代为处理，但**源站响应超时固定为1秒**。到远端源站或私有IP的TLS失败会表现为`TimeoutError`。以下情况也不可用。

- Free套餐的分配、多租户分配、使用持续部署（暂存）的分配
- `TestFunction` API或控制台测试页签（此时会抛`TypeError`，必须用`try`/`catch`包住才能测试其余逻辑）
- AWS WAF不检查这类调用，CloudFront也不缓存其响应
- 用`POST`、`PUT`调用Lambda function URL时，请求体的SHA-256头要由函数自己加

```javascript
import cf from 'cloudfront';

async function handler(event) {
  const request = event.request;
  const auth = request.headers['authorization'];

  if (!auth) {
    return { statusCode: 401, statusDescription: 'Unauthorized' };
  }

  try {
    const response = await cf.fetch('/v1/authorize', {
      originId: 'auth-service',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: auth.value, uri: request.uri }),
      includeBody: true,
    });

    if (!response.ok) {
      return { statusCode: 403, statusDescription: 'Forbidden' };
    }

    const result = await response.json();
    request.headers['x-user-id'] = { value: result.userId };
    return request;
  } catch (e) {
    // fail closed：认证服务不可达就不放行
    console.log('authorize failed: ' + e.name + ': ' + e.message);
    return { statusCode: 503, statusDescription: 'Service Unavailable' };
  }
}
```

这里要做一个设计判断：**fail open（失败也放行）**还是**fail closed（失败则拦截）**。读取配置数据的调用适合放行，认证与支付判断则应拦截。无论哪种，`try`/`catch`都必须有，未捕获的错误会让函数失败，CloudFront向查看器返回503。

KVS与网络调用的分工同样清楚：很少变化的表（重定向、开关）用KVS，每次请求都可能不同的值（令牌是否被吊销、分配到哪个分组）用网络调用。一次请求需要多次查询时选KVS，因为网络调用只有一次，无法用`Promise.all`并行。

### 4.4 费用由事件位置决定

同一个函数挂在不同位置，调用次数差别很大。

- **查看器请求与响应**事件在**包括缓存命中在内的每个请求**上执行。
- **源站请求与响应**事件**只在缓存未命中、需要访问源站时**执行。

月1亿请求、命中率98%的站点上，挂在查看器请求的CloudFront Functions会执行1亿次，费用10美元。把同样的逻辑挪到源站请求的Lambda@Edge，只执行200万次，费用1.20美元加执行时间费用，但原本能在边缘挡下的请求会到达源站。哪个更便宜要看“调用次数”与“源站负载”的合计。定额套餐Pro及以上包含CloudFront Functions与KVS，因此能在查看器阶段处理的逻辑往往更适合定额套餐。

选择Lambda@Edge前也要知道限制：函数必须放在`us-east-1`，关联**编号版本**而不是`$LATEST`或别名；执行角色必须能被`lambda.amazonaws.com`和`edgelambda.amazonaws.com`共同承担；不支持环境变量、VPC连接、层、X-Ray、预置并发、arm64和容器镜像；查看器响应事件不能修改状态码。

## 5. 缓存刷新与部署 — 文件名版本化、标签刷新、传播

### 5.1 刷新的额度与成本

| 项目 | 取值 |
|---|---|
| 免费路径 | 整个账户每月1,000个路径 |
| 超出费用 | 每个路径0.005美元 |
| 通配符 | `/images/*`也算一个路径 |
| 标签刷新 | 一个标签算一个路径，计入同样的1,000个额度 |
| 传播 | 通常数秒到数十秒 |

刷新是删除而不是创建：被刷新的路径下一次请求一定会到源站。因此大批量刷新等于给源站制造请求高峰，文档也建议不要把`/*`这类全量刷新放进日常部署流程。

### 5.2 版本化还是刷新

| 方式 | 成本 | 延迟 | 适用对象 |
|---|---|---|---|
| 文件名哈希 | 0 | 部署后立即 | JS、CSS、图片 |
| 按路径刷新 | 1,000个路径内免费 | 数秒到数十秒 | HTML、配置文件 |
| 标签刷新 | 多个对象算一个路径 | 数秒到数十秒 | 商品列表等同时变化的多个路径 |
| 等TTL过期 | 0 | 等于TTL | 很少变化的文档 |

常见组合是静态资源用哈希版本化、HTML用短TTL加刷新、其余靠TTL。按2026年12月的情况，标签刷新在定额套餐Pro及以上提供。

```bash
# 按路径刷新（一次请求最多3,000个路径）
aws cloudfront create-invalidation \
  --distribution-id E1PDK09ESKHJWT \
  --paths "/index.html" "/posts/aws-cloudfront-caching-oac-edge-functions-design/"

# 按标签刷新
aws cloudfront create-invalidation \
  --distribution-id E1PDK09ESKHJWT \
  --invalidation-batch '{
    "Paths": { "Quantity": 0, "Items": [] },
    "CallerReference": "release-2026-12-31"
  }' \
  --paths "#release-2026-12-31"
```

### 5.3 传播与持续部署

修改分配配置后，状态从`InProgress`变为`Deployed`通常需要几分钟。这段时间里各边缘节点的配置可能不一致；如果改的是缓存策略或TTL，**已缓存的对象会保留原来的TTL**。这就是要把配置变更与刷新放在同一步的原因。

想在不中断的情况下验证配置，可以使用**持续部署**建立暂存分配并导入一部分流量。但该功能与多租户分配、Anycast IP列表、实时日志一样不被定额套餐支持，所以使用套餐的分配要改为按小路径逐步上线。

## 6. 定额套餐与成本设计 — 套餐对比、超额行为、不支持的功能、12项检查清单

### 6.1 四档套餐

定额套餐挂在单个分配上，一次性覆盖CDN、WAF、DDoS、DNS、日志摄取、边缘计算与S3抵扣额度。

| 项目 | Free | Pro | Business | Premium |
|---|---|---|---|---|
| 月费 | `0美元` | `15美元` | `200美元` | `1,000美元` |
| 请求额度 | `100万` | `1千万` | `1.25亿` | `5亿`（可调至60亿） |
| 传输额度 | `100 GB` | `50 TB` | `50 TB` | `50 TB`（可调至600 TB） |
| S3额度 | `5 GB` | `50 GB` | `1 TB` | `5 TB` |
| Route 53记录 | `50` | `100` | `1,000` | `5,000` |
| WAF规则 | `5` | `25` | `50` | `75` |
| 缓存行为数 | `5` | `10` | `50` | `100` |
| 自建缓存策略 | 不可 | 不可 | 可以 | 可以 |
| KeyValueStore与网络调用 | 不可 | 可以 | 可以 | 可以 |
| 访问日志 | 不可 | 可以 | 可以 | 可以 |
| 标签刷新 | 不可 | 可以 | 可以 | 可以 |
| VPC Origins与Origin mTLS | 不可 | 不可 | 可以 | 可以 |
| Viewer mTLS | 不可 | 不可 | 不可 | 可以 |
| Origin Shield与源站故障转移 | 不可 | 不可 | 不可 | 可以 |

还有账户级上限：100个套餐、**最多3个Free套餐**、每个套餐1个顶级域名。AWS免费套餐账户不符合条件，使用AWS Shield Advanced或由Firewall Manager管理Web ACL的分配也无法加入。

选套餐时首先要看“是否需要自己写缓存策略”。Business以下不能创建缓存策略和源站请求策略，只能使用默认规则，所以本文1至2章的设计需要Business以上。个人博客或小站点用Free或Pro就够，Pro会开放KVS、网络调用和访问日志。

### 6.2 超出额度时实际会发生什么

“没有超量费用”不等于“性能无上限”。官方文档描述的行为如下。

1. **首次尖峰在额度3倍以内**的部分当月照常承接。
2. 超出部分不会立即处理，而是按**两到三个月以上**的趋势评估。
3. 在额度的50%、80%、100%处收到通知。
4. 长时间大幅超出时，**流量投递方式可能被调整**（更少的边缘节点、更远的边缘节点）。
5. 调整幅度与超出程度成正比，升级套餐即可恢复原有性能。

另外，被DDoS防护或AWS WAF拦截的请求**不计入用量额度**，防御攻击不会消耗你买下的额度。

### 6.3 定额套餐不支持的功能

加入套餐前必须先关闭一些功能。一年过去，其中一部分（Lambda@Edge、CAPTCHA、mTLS）已经支持，但实时日志、持续部署、OAI、旧版缓存设置、专用IP、字段级加密、规则组仍在清单上。迁移既有分配时要先对照下表。

| 不支持的功能 | 替代方案 |
|---|---|
| 多租户分配与分配租户 | 标准分配或按量计费 |
| 持续部署与暂存分配 | 按量计费 |
| Anycast IP列表 | 按量计费 |
| 实时访问日志 | 标准访问日志或按量计费 |
| WAF规则组 | 逐条创建规则 |
| Targeted Bots、Partner Managed Rules、账户创建与接管防护 | 按量计费 |
| OAI（旧版） | OAC |
| 旧版缓存设置、`ForwardedValues` | 缓存策略与源站请求策略 |
| 专用IP与SSL、字段级加密、IAM服务器证书 | 按量计费，或使用ACM证书 |

资源共享也受限：挂在套餐分配上的CloudFront Function、它的KVS以及WAF Web ACL不能与其他分配共享。套餐还要求必须有WAF Web ACL，想摘掉就得回到按量计费。如果现在有多个分配共用一个函数或一个Web ACL，迁移的成本可能超过套餐省下的钱。

### 6.4 通过API管理时的安全措施

从**2026年9月3日**起，可以用`pricingplanmanager`命令创建和变更套餐。端点在`us-east-1`，付费套餐支持**两阶段审批**。`create-subscription`默认是`MANUAL`，订阅会停在`PENDING_APPROVAL`，直到调用`approve-paid-subscription`才开始计费，因此账单不会自行开始。建议只给自动化流水线`CreateSubscription`权限，把审批权限留在人使用的角色上。生效中的付费订阅**无法在当月内取消或退款**。

```bash
# 第一步：创建订阅（等待审批）
aws pricing-plan-manager create-subscription \
  --plan-family CloudFront \
  --plan-tier PRO \
  --resource-arns \
    arn:aws:cloudfront::111122223333:distribution/E1PDK09ESKHJWT \
    arn:aws:wafv2:us-east-1:111122223333:global/webacl/demo-web-acl/a1b2c3d4-5678-90ab-cdef-EXAMPLE22222 \
  --approval-mode MANUAL \
  --region us-east-1

# 第二步：由人审批（eTag取自第一步的响应）
aws pricing-plan-manager approve-paid-subscription \
  --arn arn:aws:pricingplanmanager:us-east-1:111122223333:subscription/a1b2c3d4-5678-90ab-cdef-EXAMPLE11111 \
  --if-match v1aXample1234 \
  --region us-east-1

# 确认
aws pricing-plan-manager get-subscription \
  --arn arn:aws:pricingplanmanager:us-east-1:111122223333:subscription/a1b2c3d4-5678-90ab-cdef-EXAMPLE11111 \
  --region us-east-1
```

CloudFormation中的`AWS::PricingPlanManager::Subscription`不会自动审批付费订阅；删除堆栈时，取消会安排在**当前计费周期结束时**生效。

### 6.5 按量计费单价与对比

定额套餐并不总是更便宜。流量小、功能少时，按量计费的永久免费额度更划算。美国、加拿大、墨西哥边缘节点的主要单价如下。

| 项目 | 单价 | 免费额度 |
|---|---|---|
| 数据传输 | 前10 TB每GB 0.085美元，之后分段下降 | 每月1 TB |
| HTTPS请求 | 每万次0.0100美元 | 每月1,000万次 |
| HTTP请求 | 每万次0.0075美元 | 与上合并计算 |
| 刷新 | 每个路径0.005美元 | 每月1,000个路径 |
| CloudFront Functions | 每百万次0.10美元 | 每月200万次 |
| KVS读取 | 每百万次0.03美元 | 每月200万次 |
| Lambda@Edge | 每百万次0.60美元加每GB-秒0.00005001美元 | 无 |
| Origin Shield | 每万次请求0.0075美元（美国）、0.009美元（欧洲与亚洲） | 无 |
| 实时日志 | 每百万行0.01美元（Kinesis另计） | 无 |
| AWS源站到CloudFront的传输 | 免费 | – |

各区域传输单价差别很大。日本前9 TB为每GB 0.114美元，亚太为0.120美元，比美国与欧洲的0.085美元高30%到40%。用**Price Class**限制边缘节点（Class 100为美国、加拿大、欧洲，Class 200再加上亚洲、中东与南部非洲，All还包括南美与澳新）可以在流量集中在一个区域时省钱，但该区域以外的访问者会被分配到更远的边缘节点。

做一个简单对比。每月5,000万请求、8 TB传输、10条WAF规则、使用访问日志、访问者主要在韩国的站点，按量计费大约是传输7 TB×0.120美元≈840美元，请求4,000万次×0.0120美元/万≈48美元（亚太的请求单价高于美国），再加WAF与日志费用。Business的200美元可以覆盖全部用量（1.25亿请求、50 TB），并包含50条WAF规则与日志摄取。反过来，每月300万请求、50 GB时，按量计费在免费额度内为0美元，Free套餐也是0美元，但会失去自建缓存策略和日志。决定取舍的是**传输量与地域**。

```mermaid
flowchart TB
  A["知道每月用量吗"] -->|"不知道"| B["在Cost Explorer查看<br/>传输GB与请求数"]
  A -->|"知道"| C{"每月传输<br/>在1 TB以内吗"}
  C -->|"是"| D["按量计费<br/>优先用免费额度"]
  C -->|"否"| E{"需要自建缓存策略<br/>或VPC Origins吗"}
  E -->|"是"| F["Business以上套餐<br/>或继续按量计费"]
  E -->|"否"| G{"50 TB以内且<br/>使用WAF与日志吗"}
  G -->|"是"| H["考虑Pro套餐<br/>无超量费用"]
  G -->|"否"| I["Business或Premium<br/>或按量计费"]
  B --> C
```

定额套餐**不能与其他优惠、促销或折扣叠加**。有Savings Plans或私有价格协议时，要用同一口径比较两种模式。还有一点：WAF拦截的请求不计入请求额度，但**由缓存返回的响应会计算在内**，因此在定额套餐下提升命中率仍然是最直接的成本管理。

### 6.6 按症状排查

| 症状 | 原因 | 处理 |
|---|---|---|
| 源站返回`no-store`却被缓存 | 缓存策略的最小TTL大于0 | 换成最小TTL为0的策略 |
| 部署后旧页面持续出现 | HTML的TTL为24小时、旧副本仍在 | HTML用短TTL加刷新，长TTL只给哈希资源 |
| 命中率低于20% | Cookie或查询字符串进了键、签名URL | 精简缓存键，拆开不该缓存的路径 |
| 加了`?v=2`却拿不到新文件 | `CachingOptimized`把查询从键中去掉 | 换用包含查询的键，或用文件名哈希 |
| 部署后403持续出现 | 错误响应被缓存10秒 | 调整错误缓存TTL并刷新路径 |
| 刷新浏览器清不掉边缘缓存 | 查看器的`Cache-Control`被忽略 | 使用刷新 |
| 响应头策略加了`no-store`仍在缓存 | 响应头策略只作用于查看器 | 用缓存策略控制 |
| 命中率高但不同用户内容混淆 | 键里没有区分用户的维度 | 按用户的路径用`CachingDisabled` |
| Lambda function URL源站返回403 | 缺少`InvokeFunction`权限 | 补上权限 |
| 无法加入定额套餐 | 实时日志、持续部署、OAI等仍启用 | 关闭这些功能后重试 |
| 请求额度很快用完 | 命中率低导致源站请求增多 | 重新设计缓存键与TTL |
| 变更套餐后账单没变 | 降级与取消在周期末生效 | 等下一个计费周期 |

### 6.7 12项检查清单

| # | 检查项 |
|---|---|
| 1 | 按路径拆分了缓存行为，必要位置的缓存策略最小TTL为0 |
| 2 | 缓存键只包含必须的Cookie与查询字符串（包括`UseOriginCacheControlHeaders`的全Cookie陷阱） |
| 3 | HTML、API与哈希资源发送不同的`Cache-Control` |
| 4 | `stale-while-revalidate`与`stale-if-error`短于最大TTL |
| 5 | 错误缓存TTL与自定义错误页符合恢复所需时间 |
| 6 | S3使用OAC与`SourceArn`条件，桶为私有，签名为`always` |
| 7 | Lambda function URL具备两项权限，并处理了请求体哈希 |
| 8 | 私有源站通过VPC Origins与安全组（前缀列表）只允许CloudFront访问 |
| 9 | 计算过挂在查看器事件的函数在缓存命中时也会执行的成本 |
| 10 | 部署流程包含文件名哈希版本化与必要的刷新 |
| 11 | 使用套餐时，不支持的功能（实时日志、持续部署、OAI、旧版缓存设置）是否都已关闭 |
| 12 | 了解套餐的请求与传输额度、3倍尖峰政策，并能收到50%、80%、100%通知 |

### 6.8 结语

CloudFront的事故大多从“不知道默认值是这样”开始。最小TTL大于0时连`no-store`也会被缓存，键里多一个值命中率就掉一半，响应头策略里的`Cache-Control`只到浏览器不到边缘。源站保护要根据“想隐藏什么”在OAC、VPC Origins与mTLS之间选择。边缘函数因2026年11月的网络调用能做更多事，但1次、1秒、10 KB的边界没有改变。

计费现在有两种形态。流量小时按量计费的永久免费额度更有利；传输量大且波动大时定额套餐更容易预测。但套餐带有约束：自建缓存策略（Business）、VPC Origins（Business）、实时日志（不支持），因此要把功能需求与额度放在一起权衡。

今天可以先把三件事确认下来：每个分配的缓存策略最小TTL是否为0；HTML与哈希资源的`Cache-Control`是否分开；源站是否还有CloudFront之外的访问路径。只整理这三项，账单与故障咨询就会明显减少。要在HTTP层面进一步设计缓存层，见[HTTP缓存与CDN实战设计](/zh/posts/http-caching-cdn-design/)；源站存储成本见[AWS S3实战设计与成本优化](/zh/posts/aws-s3-storage-classes-lifecycle-security-optimization/)；源站计算见[AWS Lambda冷启动、并发与RDS Proxy设计](/zh/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)与[AWS ECS Fargate实战设计](/zh/posts/aws-ecs-fargate-architecture-deployment-scaling-design/)；网络路径见[AWS VPC网络实战设计](/zh/posts/aws-vpc-nat-gateway-privatelink-networking-design/)；权限见[AWS IAM最小权限与跨账户设计](/zh/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)；数据库见[Amazon Aurora PostgreSQL实战设计](/zh/posts/aws-aurora-postgresql-architecture-failover-scaling-design/)。
