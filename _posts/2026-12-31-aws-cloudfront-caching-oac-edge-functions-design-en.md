---
layout: post
title: "AWS CloudFront in Production: Cache Keys, OAC, VPC Origins, Edge Functions, and Flat-Rate Plans"
summary: "CloudFront cache keys and the minimum-TTL trap, OAC and VPC Origins, edge function network calls, invalidation costs, and flat-rate plans — AWS docs, Dec 2026."
image: /img/og/aws-cloudfront-caching-oac-edge-functions-design-en.png
image_alt: "AWS CloudFront in Production: Cache Keys, OAC, VPC Origins, Edge Functions, and Flat-Rate Plans"
category: Dev
lang: en
ref: aws-cloudfront-caching-oac-edge-functions-design
permalink: /en/posts/aws-cloudfront-caching-oac-edge-functions-design/
---

<dl class="facts">
  <div><dt>Default cache TTL</dt><dd class="long">86,400<small>s</small></dd></div>
  <div><dt>Function per 1M calls</dt><dd class="long">$0.10</dd></div>
  <div><dt>Free invalidations</dt><dd class="long">1,000<small>paths</small></dd></div>
  <div><dt>Pro plan</dt><dd class="long">$15<small>/mo</small></dd></div>
</dl>

Putting CloudFront in front of a site is easy. Point a distribution at a bucket and content starts leaving from edge locations worldwide. The trouble starts afterwards. An unexpected line appears on the bill, the origin sends `Cache-Control: no-store` and the same response still goes out for a day, a few users keep seeing the old page right after a deploy, and requests that never touched CloudFront turn up at the origin. Almost all of it comes from the values you have to choose between defaults and the documentation.

On **November 18, 2025** the pricing model itself gained a second shape. **Flat-rate pricing plans** bundle CloudFront CDN, AWS WAF, DDoS protection, Route 53 DNS, CloudWatch Logs ingestion, serverless edge compute, and S3 storage credits into one monthly price at Free $0, Pro $15, Business $200, and Premium $1,000, with no overage charges. **March 24, 2026** added Lambda@Edge, CAPTCHA, mTLS, and an AI activity dashboard; **May 12** let Premium raise its allowance to 6 billion requests and 600 TB; **September 3** made plans manageable from the API, CLI, CloudFormation, and CDK. On the origin side, cross-account VPC origins arrived on **November 6, 2025**, WebSockets for VPC origins on **May 1, 2026**, dual-stack on **October 15**, HTTP/2 to origins on **November 23**, and NLBs with TLS listeners on **December 10**.

This post follows the official documentation as of December 2026 (`docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/`, the pricing pages at `aws.amazon.com/cloudfront/pricing/`) in the order you meet these decisions in practice. Dollar figures are for the United States, Canada, and Mexico edges unless noted.

1. Cache key design — Cache Policy vs Origin Request Policy, managed policy IDs
2. TTL and `Cache-Control` — the minimum-TTL trap, `s-maxage`, stale directives, error caching
3. Origin security — S3 OAC, Lambda function URL OAC, VPC Origins, mTLS
4. Edge functions — CloudFront Functions vs Lambda@Edge, KeyValueStore, network calls
5. Invalidation and deploys — file-name versioning, tag invalidation, propagation
6. Flat-rate plans and cost design — plan comparison, overage behavior, unsupported features, a 12-item checklist

## 1. Cache key design — Cache Policy vs Origin Request Policy, managed policy IDs

### 1.1 What goes in the key and what only goes to the origin

Your cache hit rate is decided by **how narrow the cache key is**. Every value you add to the key creates another copy of the same content that has to be filled separately. Remove a value and the origin sees less information and may serve a response that should not be cached. CloudFront splits these two concerns into two policies so you cannot mix them by accident.

| | Cache Policy | Origin Request Policy |
|---|---|---|
| Decides | Cache key (headers, cookies, query strings) and Min/Default/Max TTL | Values forwarded to the origin without joining the cache key |
| If in the key | A separate cached copy per value | No effect |
| Typical use | Static assets, HTML, API responses | `Origin` for CORS, `Referer`, auth headers, `Host` exclusion |
| If missing | Required on every behavior | Only a minimal set of headers is forwarded |

One rule trips people up: **anything in the cache key is also sent on the origin request.** So for a CORS response the origin actually inspects, you have to decide twice. If the response body differs by `Origin`, it belongs in the key; if the origin only wants it for logging, an Origin Request Policy is enough.

```mermaid
flowchart TB
  A["Viewer request"] --> B["Compute cache key<br/>normalize the values"]
  B --> C{"Same key<br/>already at the edge?"}
  C -->|"Yes, fresh"| D["Serve from edge<br/>zero origin requests"]
  C -->|"No or stale"| E["Origin Request Policy<br/>adds more values"]
  E --> F["Origin request<br/>OAC signing, VPC origin"]
  F --> G["Compute TTL<br/>clamp between min and max"]
  G --> H["Store, then respond"]
```

### 1.2 What the managed policies really do

Before writing a policy, read what the managed ones contain. Choosing by name alone leads straight into the traps below.

| Managed Cache Policy | TTL (s)<br>min·default·max | Cache key |
|---|---|---|
| `CachingOptimized` | `1`<br>`86,400`<br>`31,536,000` | No query, no cookies, normalized `Accept-Encoding` only |
| `CachingOptimizedForUncompressedObjects` | `1`<br>`86,400`<br>`31,536,000` | Same, compression caching off |
| `CachingDisabled` | `0`<br>`0`<br>`0` | None; for dynamic responses |
| `UseOriginCacheControlHeaders` | `0`<br>`0`<br>`31,536,000` | `Host`, `Origin`, `X-HTTP-Method*` **and every cookie** |
| `UseOriginCacheControlHeaders-QueryStrings` | `0`<br>`0`<br>`31,536,000` | As above plus all query strings |

The policy IDs you put in the CLI or CloudFormation:

```
CachingOptimized                          658327ea-f89d-4fab-a63d-7e88639e58f6
CachingOptimizedForUncompressedObjects    b2884449-e4de-46a7-ac36-70bc7f1ddd6d
CachingDisabled                           4135ea2d-6df8-44a3-9df3-4b5a84be39ad
UseOriginCacheControlHeaders              83da9c7e-98b4-4e11-a168-04f0df8e2c65
UseOriginCacheControlHeaders-QueryStrings 4cc15a8a-d715-48a4-82b8-cc0b614638fe
```

Despite its name, `UseOriginCacheControlHeaders` puts **all cookies in the cache key**. Put it on HTML that carries a session cookie and you get one cached copy per visitor, which is a hit rate near zero. If you want the origin's `Cache-Control` to rule, a custom policy with min 0 and default 0 that keys only on what you choose is safer.

`CachingOptimized` has the opposite problem: it drops query strings from the key. On a path where `?page=2` or `?v=3` changes the response, that policy can serve page one for a request for page two. It is perfect for hashed static files and wrong for content that varies by query.

### 1.3 Split behaviors by asset type

In practice you run several cache behaviors on one distribution, separated by path. Four common ones:

| Path example | Cache policy and TTL (s) | Cache key and forwarding |
|---|---|---|
| `/assets/app.3f9a1c.js` | custom (hashed)<br>`0` / `31,536,000` / `31,536,000` | no key · nothing extra |
| `/`, `/posts/*` HTML | custom (HTML)<br>`0` / `60` / `300` | no key (or a language header) · all but `Host` |
| `/api/v1/*` | `CachingDisabled`<br>`0` / `0` / `0` | no key · `Authorization`, `Origin` |
| `/api/v1/products` | custom (API)<br>`0` / `30` / `120` | selected queries only · `Authorization` |

Hashed assets do not need a raised minimum TTL. The origin sends `max-age=31536000, immutable`, so they cache for a year with min 0. Raising the minimum is exactly what makes an origin's `no-store` get ignored.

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

### 1.4 Reading the hit rate

Check the effect of a key change in CloudWatch and the logs. `CacheHitRate` is hits as a share of requests, and `Requests`, `BytesDownloaded`, `BytesUploaded`, `4xxErrorRate`, `5xxErrorRate`, and `TotalErrorRate` come alongside it. The `x-cache` response header returns values such as `Hit from cloudfront`, `Miss from cloudfront`, `RefreshHit from cloudfront`, and `Error from cloudfront`, and standard access logs record `x-edge-result-type` (Hit, Miss, RefreshHit, Error, LimitExceeded and others) and `x-edge-response-result-type`. One log line per request means you can compute the hit rate yourself.

```bash
# Distribution-level hit rate for the last hour, 5-minute buckets
aws cloudwatch get-metric-statistics \
  --namespace AWS/CloudFront \
  --metric-name CacheHitRate \
  --dimensions Name=DistributionId,Value=E1PDK09ESKHJWT \
             Name=Region,Value=Global \
  --start-time "$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%SZ)" \
  --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --period 300 --statistics Average
```

When the number is low, look in this order: a query string or cookie in the key that does not belong, a TTL that is too short, a `Vary` header that changes per response, or a path whose URL changes on every request. Signed URLs and signed cookies change the URL or cookies each time, so the key never repeats — if the path does not need caching, give it `CachingDisabled` instead. Signed URL design is covered in [Presigned URL file upload design](/en/posts/presigned-url-file-upload-design/).

## 2. TTL and Cache-Control — where the origin header wins and where it loses

### 2.1 The calculation: the header is clamped between min and max

CloudFront takes the value the origin header wants and clamps it between the policy's minimum and maximum TTL. With no header at all, the default TTL applies.

| Origin header | Min TTL = 0 | Min TTL > 0 |
|---|---|---|
| `Cache-Control: max-age=N` | lesser of N and Max TTL | N clamped between min and max |
| `Cache-Control: s-maxage=N` | lesser of N and Max TTL | N clamped between min and max |
| No `Cache-Control` | Default TTL | greater of Min and Default TTL |
| `Expires: <date>` | earlier of the date and Max TTL | date clamped between min and max |
| `no-cache`, `no-store`, `private` | honored (not cached) | **ignored, cached for Min TTL** |

That last row is the most expensive cell in this post. `CachingOptimized` has a 1-second minimum, so you rarely notice. The Amplify managed policy uses min 2 s and max 600 s. And on a distribution that caches session-aware responses, a minimum TTL of 3,600 s keeps a `private` response in the cache for an hour. Any path that can carry personalized output should keep **min TTL 0** and let the origin's headers decide.

Second: **objects already cached keep the TTL they were stored with.** Changing a policy does not reach into existing copies, so a live change needs an invalidation alongside it.

### 2.2 Splitting CDN and browser with s-maxage

`max-age` is read by both the browser and CloudFront; `s-maxage` is read first by shared caches, which means CloudFront. That lets you set "five minutes at the edge, zero in the browser" — the reverse of the usual direction.

```http
Cache-Control: public, max-age=0, s-maxage=300, stale-while-revalidate=600, stale-if-error=86400
```

The browser revalidates on every request while CloudFront answers from its own cache for five minutes. `stale-while-revalidate` serves the stale copy first and refreshes in the background after those five minutes, and `stale-if-error` keeps serving the stale copy when the origin returns a 5xx or cannot be reached. **Neither directive can exceed the maximum TTL.** With a 300-second maximum, `stale-if-error=86400` buys you 300 seconds.

`stale-if-error=0` is the opposite tool. On a path where an old copy must never stand in for the truth — stock levels, payment state — it makes CloudFront return the error instead.

### 2.3 Errors are cached for 10 seconds by default

When the origin returns a 4xx or 5xx, CloudFront caches that error for **10 seconds** by default (the Error Caching Minimum TTL). A 403 caused by a bad setting right after a deploy keeps showing for up to 10 seconds after you fix it. If the origin also sends `Cache-Control: max-age` or `s-maxage`, CloudFront caches the error for the **greater** of the two values, and a `no-store` on 404, 410, 414, or 501 prevents caching entirely. On an S3 origin, setting the value to 0 still behaves as 1 second.

CloudFront caches 404, 414, 500, 501, 502, 503, and 504 unconditionally, and caches 400, 403, 405, 412, and 415 only when the origin adds `max-age` or `s-maxage`. Caching a 503 during an incident keeps the error visible after recovery, so keep the error TTL short on health endpoints and API paths.

### 2.4 A response headers policy touches only the viewer

A Response Headers Policy can add a `Cache-Control` header, but that header goes **to the viewer only and has no effect on CloudFront's caching decision**. "I put `no-store` in the headers policy, so the API will not be cached" does not hold: the cache policy decides caching, the headers policy changes the browser. The reverse trap is real too: **CloudFront ignores `Cache-Control` and `Pragma` on the viewer request.** A browser refresh cannot clear the edge cache; invalidation is the tool for that.

### 2.5 Choosing the headers

| Object | Header and why |
|---|---|
| `app.3f9a1c.js`, `style.8b2d.css` | `public`, `max-age=31536000`, `immutable`<br>The hashed name tracks content, so no invalidation is needed |
| HTML documents | `public`, `max-age=0`, `s-maxage=60`, `stale-while-revalidate=600`<br>A new document within a minute, with the edge absorbing traffic |
| Public GET API | `public`, `max-age=0`, `s-maxage=30`, `stale-if-error=0`<br>A short cache that still shows errors |
| Post-login responses | `private`, `no-store`<br>Meaningful only where min TTL is 0 |
| Downloadable files | `public`, `max-age=86400`<br>Rarely replaced |

```nginx
# nginx: hashed assets and HTML handled separately
location ~* \.(js|css|woff2|png|svg)$ {
    add_header Cache-Control "public, max-age=31536000, immutable" always;
}

location / {
    add_header Cache-Control "public, max-age=0, s-maxage=60, stale-while-revalidate=600" always;
}

location /api/ {
    add_header Cache-Control "private, no-store" always;
    add_header CDN-Cache-Control "no-store" always;   # for other CDNs; CloudFront does not read it
}
```

Be careful with `CDN-Cache-Control`. It is popular as the RFC 9213 targeted header, but **CloudFront's documentation defines only `Cache-Control` and `Expires` and does not cover `CDN-Cache-Control`.** To split edge and browser on CloudFront, use `s-maxage` and a cache policy. Rely on the targeted header alone and you can silently fall back to the default TTL.

In Spring Boot, set both sides explicitly.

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

## 3. Origin security — S3 OAC, Lambda function URL OAC, VPC Origins, mTLS

### 3.1 Three ways, three kinds of origin

How you make an origin reachable only through CloudFront depends on the origin. These are not alternatives to each other; they cover different things.

| Method | Origin and plan | How it blocks |
|---|---|---|
| S3 OAC | S3 bucket · Free | SigV4 plus an `AWS:SourceArn` condition |
| Lambda function URL OAC | Lambda function URL · Free | SigV4 plus two function permissions |
| VPC Origins | Private-subnet ALB, NLB, EC2 · Business | Private ENI only; no public address |
| Origin mTLS | Custom origin · Business | Client certificate verification |
| Viewer mTLS | Viewer to CloudFront · Premium | Viewer certificate verification |

On pay-as-you-go, VPC Origins and OAC cost nothing extra. On a flat-rate plan, VPC Origins and origin mTLS open at Business, viewer mTLS at Premium.

```mermaid
flowchart TB
  A["Hide the origin<br/>from the internet"] --> B{"What is the origin?"}
  B -->|"S3 bucket"| C["S3 OAC<br/>bucket stays private"]
  B -->|"Lambda function URL"| D["Lambda OAC<br/>AuthType AWS_IAM"]
  B -->|"ALB, NLB, EC2<br/>in a private subnet"| E["VPC Origins<br/>private ENI"]
  B -->|"Custom origin with<br/>a public address"| F["Origin mTLS<br/>or a shared secret header"]
  C --> G["SourceArn condition<br/>in the bucket policy"]
  D --> H["InvokeFunctionUrl<br/>and InvokeFunction"]
  E --> I["Security group allows<br/>the CloudFront prefix list"]
```

### 3.2 S3 OAC — signing plus a bucket policy

OAC replaces the older OAI. Unlike OAI it works with buckets in every Region, with SSE-KMS, and with dynamic `PUT` and `DELETE` requests. The origin domain must be the REST endpoint `<bucket-name>.s3.<region>.amazonaws.com`, not a website endpoint, and bucket ownership must be `Bucket owner enforced`.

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

Keep `SigningBehavior` at `always` (Sign requests in the console). That is the only setting where CloudFront always signs, and therefore always uses HTTPS, to S3. With `never` or `no-override`, the connection protocol follows the viewer protocol policy and CloudFront does not override an `Authorization` header, so an auth header your application adds can travel to S3 untouched.

### 3.3 Lambda function URL OAC — two permissions and a payload hash

For a Lambda function URL origin, set the URL's `AuthType` to `AWS_IAM` and grant the CloudFront service principal access. Function URLs created **after October 2025 need both `lambda:InvokeFunctionUrl` and `lambda:InvokeFunction`**. Grant only the first and you get `403 AccessDeniedException` — the usual result of copying an older IaC example.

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

The second trap is the body. Lambda does not accept unsigned payloads, so for `PUT` and `POST` **the client must send the SHA-256 of the body in `x-amz-content-sha256`**. Without it you get `InvalidSignatureException`. Browsers do not send that header, so a path where the browser uploads directly should use API Gateway or presigned URLs instead of a function URL. Sending the viewer's `Host` header also breaks Lambda, so the origin request policy should be `AllViewerExceptHostHeader` (`b689b0a8-53d0-40ab-baf2-68738e2966ac`).

### 3.4 VPC Origins — a private subnet as the origin

VPC Origins uses an ALB, NLB, or EC2 instance in a private subnet. CloudFront creates a service-managed ENI into that subnet, so the origin needs no public address at all.

| Item | Detail |
|---|---|
| Supported origins | ALB, NLB, EC2. Gateway Load Balancers cannot be used |
| VPC requirements | An internet gateway must exist (not used for routing), and the private subnet needs at least one free IPv4 address (plus an IPv6 address for dual-stack) |
| Security group | The origin resource must have one attached, including an NLB |
| Allowing traffic | The CloudFront managed prefix list (`com.amazonaws.global.cloudfront.origin-facing`) or the service-managed `CloudFront-VPCOrigins-Service-SG` |
| Extra cost | None |
| Restrictions | No Lambda@Edge origin request or origin response triggers; inbound NACL rules are not evaluated, and outbound NACLs must allow ephemeral ports |
| Cross-account | Shared through AWS RAM; the consumer account accepts in `us-east-1` and cannot re-share |

The feature set grew quickly over the past year, so check this table before trusting an older design document.

| Date | Addition | What it means in practice |
|---|---|---|
| 2025-11-06 | Cross-account VPC origins (AWS RAM) | Separate the network account from the service account |
| 2026-05-01 | WebSockets for VPC origins | Real-time services in private subnets behind one entry point |
| 2026-10-15 | Dual-stack VPC origins | IPv6 end to end to private origins |
| 2026-11-23 | HTTP/2 to custom and VPC origins | Fewer connections, better for APIs and agent workloads |
| 2026-12-10 | NLBs with TLS listeners | Terminate TLS at the NLB and stay private |

```bash
# Create a VPC origin for an internal NLB, then attach it to a distribution
aws cloudfront create-vpc-origin \
  --vpc-origin-endpoint-config \
    EndpointArn=arn:aws:elasticloadbalancing:ap-northeast-2:111122223333:loadbalancer/net/demo/1a2b3c4d5e6f7a8b
```

With VPC Origins you can narrow the security group to the CloudFront prefix list, which structurally shuts out requests that reach the origin without going through CloudFront. The client IP the origin sees is a CloudFront edge IP, not the viewer's, so if you need the real address, forward `CloudFront-Viewer-Address` with an origin request policy.

### 3.5 Symptoms you will actually see

| Symptom | Cause | Fix |
|---|---|---|
| 403 from CloudFront and from S3 directly | The bucket policy's `SourceArn` names another distribution | Correct `AWS:SourceArn` |
| 403 with `AccessDeniedException` | The function URL has only `InvokeFunctionUrl` | Add `lambda:InvokeFunction` |
| `InvalidSignatureException` on POST only | The body hash header is missing | Compute and send `x-amz-content-sha256` |
| 502 from a Lambda origin | The viewer's `Host` header is forwarded | Switch to `AllViewerExceptHostHeader` |
| VPC origin creation fails | No free IPv4 address in the subnet, or no security group | Check subnet and security group |
| VPC origin times out | The prefix list is not allowed inbound | Allow `origin-facing` |
| Logs show only AWS ranges as client IPs | Proxy topology | Use `CloudFront-Viewer-Address` |

## 4. Edge functions — CloudFront Functions vs Lambda@Edge, KeyValueStore, network calls

### 4.1 Where the boundary sits

| | CloudFront Functions | Lambda@Edge |
|---|---|---|
| Language | JavaScript (ECMAScript 5.1 compliant; async and KVS on runtime 2.0) | Node.js, Python |
| Events | Viewer request, viewer response | Viewer request/response, origin request/response |
| Duration | Sub-millisecond | Up to 30 seconds |
| Memory and code | 2 MB, 10 KB | 128 MB for viewer, up to 10,240 MB for origin; 50 MB compressed |
| Scale | Millions of requests per second | 10,000 requests per second per Region |
| Request body | Not accessible | Accessible |
| Network | **One call** per invocation to an origin on the same distribution | Any destination |
| Deployment | Global | `us-east-1`, then replicated; a numbered version is required |
| Price | $0.10 per million invocations (2 million free per month) | $0.60 per million invocations plus $0.00005001 per GB-second, no free tier |

The choice is usually straightforward. URL and header string work, JWT validation, and simple redirects belong in CloudFront Functions, which is far cheaper. Reading the request body, needing a library, needing more than one network call, or touching the origin request or response stage means Lambda@Edge.

```mermaid
flowchart TB
  A["Logic to run at the edge"] --> B{"Read the<br/>request body?"}
  B -->|"Yes"| C["Lambda@Edge<br/>origin events"]
  B -->|"No"| D{"More than one<br/>network call?"}
  D -->|"Yes"| C
  D -->|"No"| E{"Needs a library or<br/>a longer runtime?"}
  E -->|"Yes"| C
  E -->|"No"| F["CloudFront Functions<br/>viewer events"]
  F --> G{"Does the value<br/>change often?"}
  G -->|"No"| H["KeyValueStore lookup"]
  G -->|"Yes"| I["One cf.fetch<br/>Pro plan or above"]
```

### 4.2 Keeping redirect tables in a KeyValueStore

A key value store holds up to 5 MB, with keys of 512 bytes and values of 1 KB. That fits redirect maps and feature flags that change a few times a day. It needs runtime 2.0, one store per function, and one store can be used by up to 100 functions.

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
    // Leave the path alone when the key is missing
    console.log('kvs miss: ' + key);
  }
  return request;
}
```

Watch out for promise combinators. Wrapping several KVS reads in `Promise.all` consumes a lot of the 2 MB function memory and buys no performance. Sequential `await` is the recommended form. KVS calls also do not appear as CloudTrail data events, so "who changed which redirect, and when" has to be tracked through deployment history.

### 4.3 Network calls — the option that arrived in November 2026

Since **November 18, 2026** a CloudFront Function can make **one call to an origin configured on the same distribution** while handling a request (`cf.fetch()` and `cf.beacon()`). Before this, that logic had to move to Lambda@Edge or into the origin.

| Item | Value |
|---|---|
| Calls | One per invocation, `fetch` and `beacon` combined |
| Timeout | 1 second, from connect to last byte |
| Request and response body | 10 KB each |
| Headers | 10 KB total; name 256 bytes, value 1,783 bytes |
| Path and query | 8 KB |
| Price | $0.10 per million calls on top of invocation charges; included from Pro on flat-rate plans |

The convenience comes with hard edges. You pass an origin ID and a path, never a host name. CloudFront handles OAC signing, VPC origins, connection reuse, custom origin headers, and origin mTLS for you, but **the origin response timeout is fixed at 1 second**. A TLS failure to a distant origin or a private IP address surfaces as a `TimeoutError`. The call is also unavailable in these cases:

- Distributions on the Free plan, multi-tenant distributions, and distributions using continuous deployment
- The `TestFunction` API or the console test tab, where `cf.fetch()` throws a `TypeError` — wrap it in `try`/`catch` so the rest of the function can still be tested
- AWS WAF does not inspect these calls, and CloudFront does not cache their responses
- A `POST` or `PUT` to a Lambda function URL needs the SHA-256 header added by the function itself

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
    // Fail closed: if the auth service is unreachable, do not let the request through
    console.log('authorize failed: ' + e.name + ': ' + e.message);
    return { statusCode: 503, statusDescription: 'Service Unavailable' };
  }
}
```

One design decision follows from this. **Fail open** lets the request through when the call fails; **fail closed** blocks it. A call that reads configuration should fail open, while authentication or payment decisions should fail closed. Either way the `try`/`catch` is mandatory: an uncaught error fails the function and CloudFront returns 503 to the viewer.

The KVS-versus-network-call decision is equally clear. Tables that rarely change (redirects, flags) belong in a key value store; values that differ per request (whether a token is revoked, which segment a viewer is in) need a network call. If a request needs several lookups, the store wins, because network calls are limited to one and cannot be parallelized with `Promise.all`.

### 4.4 The event location sets the bill

The same function costs different amounts depending on where it runs.

- **Viewer request and response** events run on **every request, including cache hits**.
- **Origin request and response** events run **only on a cache miss that reaches the origin**.

A site with 100 million monthly requests and a 98% hit rate runs a viewer-request CloudFront Function 100 million times, which is $10. Moving that logic to a Lambda@Edge origin request runs it 2 million times: $1.20 plus duration charges, but the requests it used to block at the edge now reach the origin. Compare calls against origin load. On a Pro plan or above, CloudFront Functions and KVS are included, so logic that can live at the viewer stage is often cheaper on a flat-rate plan.

Know Lambda@Edge's limits before choosing it. The function must be in `us-east-1` and you must attach a **numbered version**, not `$LATEST` or an alias. The execution role must be assumable by both `lambda.amazonaws.com` and `edgelambda.amazonaws.com`. Environment variables, VPC access, layers, X-Ray, provisioned concurrency, arm64, and container images are not supported, and a viewer response function cannot change the status code.

## 5. Invalidation and deploys — file-name versioning, tag invalidation, propagation

### 5.1 Limits and cost

| Item | Value |
|---|---|
| Free paths | 1,000 per month across the whole account |
| Beyond that | $0.005 per path |
| Wildcards | `/images/*` counts as one path |
| Tag invalidation | One tag counts as one path and shares the same 1,000 |
| Propagation | Usually seconds to tens of seconds |

Invalidation removes, it does not create: the next request for an invalidated path must go to the origin. Bulk invalidation is therefore a load spike on the origin, and the documentation advises against putting `/*` into every deploy.

### 5.2 Versioning or invalidation

| Approach | Cost | Delay | Fits |
|---|---|---|---|
| Hashed file names | None | Immediate on deploy | JS, CSS, images |
| Path invalidation | Free up to 1,000 paths | Seconds to tens of seconds | HTML, config files |
| Tag invalidation | One path for many objects | Seconds to tens of seconds | Product lists that change together |
| Waiting out the TTL | None | Up to the TTL | Documents that rarely change |

The usual combination is hashed assets, short-TTL HTML with invalidation, and TTL-only for the rest. Tag invalidation is available from the Pro plan on flat-rate pricing as of December 2026.

```bash
# Path invalidation (up to 3,000 paths per request)
aws cloudfront create-invalidation \
  --distribution-id E1PDK09ESKHJWT \
  --paths "/index.html" "/posts/aws-cloudfront-caching-oac-edge-functions-design/"

# Tag invalidation
aws cloudfront create-invalidation \
  --distribution-id E1PDK09ESKHJWT \
  --invalidation-batch '{
    "Paths": { "Quantity": 0, "Items": [] },
    "CallerReference": "release-2026-12-31"
  }' \
  --paths "#release-2026-12-31"
```

### 5.3 Propagation and continuous deployment

A configuration change moves from `InProgress` to `Deployed` in a few minutes, and until it does, edges can behave differently from one another. If you changed a cache policy or TTL, **objects already cached keep their old TTL**, which is why the change and an invalidation belong in the same step.

To validate a configuration without downtime you can use **continuous deployment** with a staging distribution and shift a share of traffic. That feature, along with multi-tenant distributions, Anycast IP lists, and real-time logs, is not supported on flat-rate plans, so on a plan you roll changes out path by path instead.

## 6. Flat-rate plans and cost design — plan comparison, overage behavior, unsupported features, a 12-item checklist

### 6.1 The four tiers

A plan attaches to one distribution and covers CDN, WAF, DDoS, DNS, log ingestion, edge compute, and S3 credits together.

| Item | Free | Pro | Business | Premium |
|---|---|---|---|---|
| Monthly price | `$0` | `$15` | `$200` | `$1,000` |
| Requests | `1 M` | `10 M` | `125 M` | `500 M` (up to 6 B) |
| Data transfer | `100 GB` | `50 TB` | `50 TB` | `50 TB` (up to 600 TB) |
| S3 credits | `5 GB` | `50 GB` | `1 TB` | `5 TB` |
| Route 53 records | `50` | `100` | `1,000` | `5,000` |
| WAF rules | `5` | `25` | `50` | `75` |
| Cache behaviors | `5` | `10` | `50` | `100` |
| Custom cache policies | No | No | Yes | Yes |
| KeyValueStore and network calls | No | Yes | Yes | Yes |
| Access logs | No | Yes | Yes | Yes |
| Tag invalidation | No | Yes | Yes | Yes |
| VPC Origins and origin mTLS | No | No | Yes | Yes |
| Viewer mTLS | No | No | No | Yes |
| Origin Shield and origin failover | No | No | No | Yes |

Account-level limits apply too: 100 plans, **3 Free plans**, and one apex domain per plan. Accounts on the AWS Free Tier are not eligible, and neither are distributions using AWS Shield Advanced or a web ACL managed by Firewall Manager.

The first question when choosing a tier is whether you need to write your own cache policies. Below Business you cannot create cache or origin request policies and you get only the default rules, so the design in sections 1 and 2 requires Business. A personal blog or a small site is fine on Free or Pro, and Pro is where KVS, network calls, and access logs open.

### 6.2 What happens when you exceed the allowance

"No overage charges" is not "unlimited performance". The documented behavior:

1. The **first spike up to 3x** the allowance is accommodated in that month.
2. Excess is evaluated over **two to three months or more**, not immediately.
3. You are notified at 50%, 80%, and 100% of the allowance.
4. With substantial, sustained excess, **how your traffic is delivered may be adjusted** — fewer edge locations, or more distant ones.
5. The adjustment is proportional, and upgrading restores full performance.

Requests blocked by DDoS protection or by AWS WAF **never count against the allowance**, so defending the site does not spend the budget you bought.

### 6.3 What a plan does not support

Certain features must be off before a distribution can join a plan. Several of them — real-time logs, continuous deployment, OAI, legacy cache settings, dedicated IPs, field-level encryption, rule groups — remain on the list a year after launch, so compare an existing distribution against the table before migrating.

| Unsupported feature | Alternative |
|---|---|
| Multi-tenant distributions and distribution tenants | Standard distribution or pay-as-you-go |
| Continuous deployment and staging distributions | Pay-as-you-go |
| Anycast IP list configuration | Pay-as-you-go |
| Real-time access logs | Standard access logs or pay-as-you-go |
| WAF rule groups | Create individual rules |
| Targeted Bots, Partner Managed Rules, account creation and takeover prevention | Pay-as-you-go |
| OAI (legacy) | OAC |
| Legacy cache settings, `ForwardedValues` | Cache and origin request policies |
| Dedicated IP and SSL, field-level encryption, IAM server certificates | Pay-as-you-go, or ACM certificates |

Resource sharing is restricted as well. A CloudFront function attached to a plan distribution, its key value store, and the web ACL cannot be shared with another distribution. A plan also requires a WAF web ACL, and detaching it means returning to pay-as-you-go. If several distributions share one function or one web ACL today, migrating can cost more than the plan saves.

### 6.4 Guardrails when managing plans through the API

Since **September 3, 2026** the `pricingplanmanager` commands create and change plans. The endpoint is in `us-east-1`, and paid plans support **two-phase approval**. `create-subscription` defaults to `MANUAL`, which leaves the subscription in `PENDING_APPROVAL` until `approve-paid-subscription` is called, so billing never starts on its own. Grant automated pipelines only `CreateSubscription` and keep the approval permission on roles people use. An active paid subscription **cannot be cancelled or refunded within the month.**

```bash
# Step 1: create the subscription (awaiting approval)
aws pricing-plan-manager create-subscription \
  --plan-family CloudFront \
  --plan-tier PRO \
  --resource-arns \
    arn:aws:cloudfront::111122223333:distribution/E1PDK09ESKHJWT \
    arn:aws:wafv2:us-east-1:111122223333:global/webacl/demo-web-acl/a1b2c3d4-5678-90ab-cdef-EXAMPLE22222 \
  --approval-mode MANUAL \
  --region us-east-1

# Step 2: a human approves (use the eTag from step 1)
aws pricing-plan-manager approve-paid-subscription \
  --arn arn:aws:pricingplanmanager:us-east-1:111122223333:subscription/a1b2c3d4-5678-90ab-cdef-EXAMPLE11111 \
  --if-match v1aXample1234 \
  --region us-east-1

# Verify
aws pricing-plan-manager get-subscription \
  --arn arn:aws:pricingplanmanager:us-east-1:111122223333:subscription/a1b2c3d4-5678-90ab-cdef-EXAMPLE11111 \
  --region us-east-1
```

In CloudFormation, `AWS::PricingPlanManager::Subscription` does not approve a paid subscription by itself, and deleting the stack schedules the cancellation for the end of the current billing period.

### 6.5 Pay-as-you-go rates and a comparison

A plan is not always cheaper. With light traffic and few features, the always-free tier of pay-as-you-go wins. The main rates for United States, Canada, and Mexico edges:

| Item | Rate | Free allowance |
|---|---|---|
| Data transfer out | $0.085/GB for the first 10 TB, then tiered | 1 TB per month |
| HTTPS requests | $0.0100 per 10,000 | 10 million per month |
| HTTP requests | $0.0075 per 10,000 | Shared with the above |
| Invalidation | $0.005 per path | 1,000 paths per month |
| CloudFront Functions | $0.10 per million invocations | 2 million per month |
| KeyValueStore reads | $0.03 per million | 2 million per month |
| Lambda@Edge | $0.60 per million invocations plus $0.00005001 per GB-second | None |
| Origin Shield | $0.0075 per 10,000 requests in the US, $0.009 in Europe and Asia | None |
| Real-time logs | $0.01 per million lines, plus Kinesis | None |
| AWS origin to CloudFront | Free | — |

Rates vary a lot by region. Japan is $0.114/GB for the next 9 TB and Asia Pacific is $0.120/GB against $0.085 in the US and Europe. A **price class** limits which edges serve you — Class 100 is the US, Canada, and Europe; Class 200 adds Asia, the Middle East, and southern Africa; All adds South America and Australia and New Zealand — and it saves money when most traffic is in one region, at the cost of slower edges for viewers outside it.

A worked comparison: 50 million requests a month, 8 TB of transfer, 10 WAF rules, access logs, and a Korean audience. Pay-as-you-go is roughly 7 TB × $0.120 ≈ $840 for transfer plus 40 million billable requests × $0.0120/10,000 ≈ $48 (Asia Pacific request rates are higher than the US), plus WAF and logs. Business at $200 covers all of it, with 125 million requests, 50 TB, 50 WAF rules, and log ingestion included. At 3 million requests and 50 GB, pay-as-you-go stays inside the free tier at $0, and the Free plan is also $0 but gives up custom cache policies and logs. What decides between the models is **volume and geography**.

```mermaid
flowchart TB
  A["Do you know<br/>monthly usage?"] -->|"No"| B["Check usage<br/>in Cost Explorer"]
  A -->|"Yes"| C{"Under 1 TB<br/>a month?"}
  C -->|"Yes"| D["Pay-as-you-go<br/>use the free tier"]
  C -->|"No"| E{"Need custom cache policies<br/>or VPC Origins?"}
  E -->|"Yes"| F["Business or above<br/>or stay pay-as-you-go"]
  E -->|"No"| G{"Under 50 TB and<br/>using WAF and logs?"}
  G -->|"Yes"| H["Consider Pro<br/>no overage charges"]
  G -->|"No"| I["Business or Premium<br/>or pay-as-you-go"]
  B --> C
```

Plans **cannot be combined with other offers, promotions, or discounts**, so an account with Savings Plans or a private price agreement has to compare both models on the same basis. One more detail: WAF-blocked requests do not count toward the request allowance, but **responses served from the cache do.** Raising the hit rate is cost control on a flat-rate plan too.

### 6.6 Troubleshooting by symptom

| Symptom | Cause | Fix |
|---|---|---|
| The origin sends `no-store` and it is still cached | The cache policy has a minimum TTL above 0 | Move to a policy with min 0 |
| The old page persists after a deploy | 24-hour HTML TTL, existing cached copies | Short HTML TTL plus invalidation, long TTL only for hashed assets |
| Hit rate under 20% | Cookies or query strings in the key, signed URLs | Trim the key, separate paths that should not be cached |
| Adding `?v=2` does not fetch the new file | `CachingOptimized` drops query strings from the key | Use a policy that keys on the query, or hash file names |
| 403 keeps appearing right after a deploy | Errors are cached for 10 seconds | Tune the error TTL, invalidate the path |
| A refresh does not clear the edge cache | Viewer `Cache-Control` is ignored | Use invalidation |
| `no-store` in the headers policy did not stop caching | The headers policy only affects the viewer | Control caching with the cache policy |
| High hit rate but users see each other's content | The key does not distinguish users | Give per-user paths `CachingDisabled` |
| 403 from a Lambda function URL origin | `InvokeFunction` permission is missing | Add the permission |
| Cannot subscribe to a plan | Real-time logs, continuous deployment, or OAI is still enabled | Disable the feature and retry |
| The request allowance runs out early | A low hit rate pushes requests to the origin | Redesign the cache key and TTLs |
| Billing did not change after a plan change | Downgrades and cancellations apply at period end | Wait for the next billing cycle |

### 6.7 A 12-item checklist

| # | Check |
|---|---|
| 1 | Behaviors are split by path, and every cache policy has a minimum TTL of 0 where it matters |
| 2 | The cache key contains only the cookies and query strings it must, including the all-cookies trap of `UseOriginCacheControlHeaders` |
| 3 | HTML, API, and hashed assets send different `Cache-Control` values |
| 4 | `stale-while-revalidate` and `stale-if-error` are shorter than the maximum TTL |
| 5 | Error caching TTL and custom error pages match how fast you can recover |
| 6 | S3 uses OAC with a `SourceArn` condition, the bucket is private, and signing is `always` |
| 7 | Lambda function URLs have both permissions and the payload hash is handled |
| 8 | Private origins sit behind VPC Origins, with the security group limited to the CloudFront prefix list |
| 9 | The cost of running a viewer-stage function on cache hits is calculated |
| 10 | The deploy procedure includes hashed file names and the invalidations it needs |
| 11 | On a plan, unsupported features (real-time logs, continuous deployment, OAI, legacy cache settings) are all disabled |
| 12 | Allowances, the 3x spike policy, and the 50/80/100% notifications are understood and enabled |

### 6.8 Closing

Most CloudFront incidents begin with "I did not know the default behaved that way". A minimum TTL above zero caches `no-store`, one extra value in the key halves the hit rate, and a `Cache-Control` in the headers policy reaches the browser and never the edge. Origin security is a matter of picking from OAC, VPC Origins, and mTLS according to what you want to hide. Edge functions can do more since the network calls of November 2026, but the boundaries — one call, one second, 10 KB — have not moved.

Pricing now has two shapes. Light traffic fits the always-free tier of pay-as-you-go; heavy, spiky traffic fits a flat-rate plan. Plans arrive with constraints — custom cache policies at Business, VPC Origins at Business, no real-time logs — so put feature requirements next to allowances before choosing.

Three things are worth checking today: whether every cache policy has min TTL 0 where required, whether HTML and hashed assets send different `Cache-Control`, and whether the origin is reachable by any path other than CloudFront. Fixing those three quiets both the bill and the support tickets. For the HTTP layer of caching, see [HTTP caching and CDN design](/en/posts/http-caching-cdn-design/); origin storage cost is in [AWS S3 storage classes and lifecycle design](/en/posts/aws-s3-storage-classes-lifecycle-security-optimization/); origin compute in [AWS Lambda cold start, concurrency, and RDS Proxy](/en/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/) and [AWS ECS Fargate in production](/en/posts/aws-ecs-fargate-architecture-deployment-scaling-design/); networking in [AWS VPC networking and cost design](/en/posts/aws-vpc-nat-gateway-privatelink-networking-design/); permissions in [AWS IAM least privilege and cross-account access](/en/posts/aws-iam-least-privilege-policy-evaluation-sts-design/); and databases in [Amazon Aurora PostgreSQL in production](/en/posts/aws-aurora-postgresql-architecture-failover-scaling-design/).
