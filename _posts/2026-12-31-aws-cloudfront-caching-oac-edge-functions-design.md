---
layout: post
title: "AWS CloudFront 실무 설계 — 캐시 키, OAC·VPC Origins, Edge 함수, 정액제 요금까지"
summary: "CloudFront 캐시 키와 최소 TTL 함정, OAC·VPC Origins·mTLS 오리진 보안, CloudFront Functions 네트워크 호출, 무효화 비용, 2025년 도입된 정액제 요금제까지 2026년 12월 공식 문서로 정리한 실무 설계 가이드입니다."
image: /img/og/aws-cloudfront-caching-oac-edge-functions-design.png
image_alt: "AWS CloudFront 실무 설계 — 캐시 키, OAC·VPC Origins, Edge 함수, 정액제 요금까지"
category: 개발
lang: ko
ref: aws-cloudfront-caching-oac-edge-functions-design
---

<dl class="facts">
  <div><dt>캐시 기본 TTL</dt><dd class="long">86,400<small>초</small></dd></div>
  <div><dt>함수 100만 호출</dt><dd class="long">$0.10</dd></div>
  <div><dt>무료 무효화</dt><dd class="long">1,000<small>경로</small></dd></div>
  <div><dt>Pro 플랜</dt><dd class="long">$15<small>/월</small></dd></div>
</dl>

CloudFront를 붙이는 일은 쉽습니다. 버킷을 오리진으로 지정하고 배포를 만들면 그 순간부터 전 세계 엣지에서 콘텐츠가 나갑니다. 문제는 그다음부터입니다. 청구서에서 예상하지 못한 줄이 생기고, 오리진에서 `Cache-Control: no-store`를 보냈는데도 하루 동안 같은 응답이 나가고, 배포 직후 몇몇 사용자만 옛 페이지를 보고, 오리진에는 CloudFront를 거치지 않은 요청이 섞여 들어옵니다. 대부분은 기본값과 문서 사이를 오가며 정해야 하는 값들에서 나옵니다.

2025년 11월 18일에는 이 서비스의 과금 방식 자체가 하나 늘었습니다. CloudFront CDN, AWS WAF, DDoS 방어, Route 53 DNS, CloudWatch Logs 수집, 서버리스 엣지 컴퓨팅, S3 스토리지 크레딧을 **월 정액**으로 묶은 **정액제 요금제(flat-rate pricing plans)** 가 Free $0 / Pro $15 / Business $200 / Premium $1,000 네 단계로 나왔고, 초과 요금이 없습니다. 2026년 3월 24일에는 Lambda@Edge·CAPTCHA·mTLS·AI 활동 대시보드가 더해졌고, 5월 12일에는 Premium의 사용량 한도를 최대 60억 요청·600 TB까지 올릴 수 있게 됐고, 9월 3일에는 API·CLI·CloudFormation·CDK로 관리할 수 있게 됐습니다. 오리진 쪽도 2025년 11월 6일 교차 계정 VPC Origins, 2026년 5월 1일 VPC Origins WebSocket, 10월 15일 듀얼 스택, 11월 23일 오리진 HTTP/2, 12월 10일 TLS 리스너 NLB 지원으로 계속 넓어졌습니다.

이 글은 2026년 12월 기준 공식 문서(`docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/`, 가격 페이지, `aws.amazon.com/cloudfront/pricing/`)를 기준으로, 실무에서 순서대로 마주치는 결정을 정리합니다. 달러 금액은 특별한 말이 없으면 미국·캐나다·멕시코 엣지 기준입니다.

1. 캐시 키 설계 — Cache Policy와 Origin Request Policy의 역할 분리, 관리형 정책 ID
2. TTL과 `Cache-Control` — 최소 TTL 함정, `s-maxage`, stale 지시자, 오류 캐시
3. 오리진 보안 — S3 OAC, Lambda function URL OAC, VPC Origins, mTLS
4. Edge 함수 — CloudFront Functions vs Lambda@Edge, KeyValueStore, 네트워크 호출
5. 무효화와 배포 — 파일명 버저닝, 태그 무효화, 전파 시간
6. 정액제 요금제와 비용 설계 — 플랜 비교, 한도 초과 동작, 지원되지 않는 기능, 체크리스트 12항목

## 1. 캐시 키 설계 — Cache Policy와 Origin Request Policy의 역할 분리, 관리형 정책 ID

### 1.1 캐시 키에 넣을 것과 오리진에만 보낼 것

CloudFront의 캐시 히트율은 결국 **캐시 키가 얼마나 좁은가**로 결정됩니다. 키에 값이 하나 더 들어갈 때마다 같은 콘텐츠의 사본이 하나씩 늘어나고, 그 사본은 각각 따로 채워야 합니다. 반대로 키에서 빼면 오리진이 받는 정보가 줄어 잘못된 응답을 캐시할 수 있습니다. 이 둘을 한 설정에 섞지 않으려고 CloudFront는 두 가지 정책으로 나눠 놓았습니다.

| 구분 | Cache Policy | Origin Request Policy |
|---|---|---|
| 결정하는 것 | 캐시 키(헤더·쿠키·쿼리스트링)와 최소·기본·최대 TTL | 캐시 키에 넣지 않고 오리진에만 전달할 값 |
| 키에 들어가면 | 값마다 별도 캐시 사본 | 영향 없음 |
| 대표 용도 | 정적 자산, HTML, API 응답 | `Origin`(CORS), `Referer`, 인증 헤더, `Host` 제외 |
| 없으면 | 부착 필수 | 부착 안 하면 최소 헤더만 전달 |

여기서 자주 놓치는 규칙이 하나 있습니다. **캐시 키에 넣은 값은 오리진 요청에도 자동으로 포함됩니다.** 그래서 오리진이 `Origin` 헤더를 봐야 하는 CORS 응답이라면 두 갈래로 판단해야 합니다. 응답이 `Origin`에 따라 달라지면 캐시 키에 넣어야 하고, 단순히 오리진이 로그로 남기려는 것뿐이면 Origin Request Policy로만 보냅니다.

```mermaid
flowchart TB
  A["뷰어 요청"] --> B["캐시 키 계산<br/>헤더·쿠키·쿼리스트링 정규화"]
  B --> C{"엣지 캐시에<br/>같은 키가 있나?"}
  C -->|"있음 · 신선"| D["엣지에서 즉시 응답<br/>오리진 요청 0"]
  C -->|"없음 · 만료"| E["Origin Request Policy로<br/>추가 값 전달"]
  E --> F["오리진 요청<br/>OAC 서명 · VPC Origin 경유"]
  F --> G["응답 TTL 계산<br/>최소·최대 사이로 클램프"]
  G --> H["캐시 저장 후 응답"]
```

### 1.2 관리형 정책의 실제 값

직접 만들기 전에 관리형 정책이 무엇을 하는지 보는 게 빠릅니다. 이름만 보고 고르면 뒤에서 설명할 함정에 걸립니다.

| 관리형 Cache Policy | TTL(초)<br>최소·기본·최대 | 캐시 키 |
|---|---|---|
| `CachingOptimized` | `1`<br>`86,400`<br>`31,536,000` | 쿼리·쿠키 없음, 정규화된 `Accept-Encoding`만 |
| `CachingOptimizedForUncompressedObjects` | `1`<br>`86,400`<br>`31,536,000` | 위와 같고 압축 캐시만 끔 |
| `CachingDisabled` | `0`<br>`0`<br>`0` | 없음. 동적 응답용 |
| `UseOriginCacheControlHeaders` | `0`<br>`0`<br>`31,536,000` | `Host`·`Origin`·`X-HTTP-Method*` **와 모든 쿠키** |
| `UseOriginCacheControlHeaders-QueryStrings` | `0`<br>`0`<br>`31,536,000` | 위와 같고 모든 쿼리스트링 추가 |

CLI·CloudFormation에 넣는 정책 ID는 이렇습니다.

```
CachingOptimized                          658327ea-f89d-4fab-a63d-7e88639e58f6
CachingOptimizedForUncompressedObjects    b2884449-e4de-46a7-ac36-70bc7f1ddd6d
CachingDisabled                           4135ea2d-6df8-44a3-9df3-4b5a84be39ad
UseOriginCacheControlHeaders              83da9c7e-98b4-4e11-a168-04f0df8e2c65
UseOriginCacheControlHeaders-QueryStrings 4cc15a8a-d715-48a4-82b8-cc0b614638fe
```

`UseOriginCacheControlHeaders`는 이름과 달리 **쿠키 전체를 캐시 키에 넣습니다**. 세션 쿠키가 붙은 HTML에 이 정책을 쓰면 사용자마다 캐시 사본이 하나씩 생겨 히트율이 사실상 0이 됩니다. 오리진의 `Cache-Control`을 그대로 믿고 싶다면 최소 TTL 0, 기본 TTL 0인 **커스텀 정책**을 만들어 필요한 값만 키에 넣는 편이 안전합니다.

반대로 `CachingOptimized`는 쿼리스트링을 키에서 빼버립니다. `?page=2`나 `?v=3`처럼 응답이 달라지는 파라미터가 있다면 이 정책으로는 1페이지 내용이 2페이지 요청에 나갈 수 있습니다. 해시가 붙은 정적 파일에는 최적이고, 쿼리로 내용이 갈리는 경로에는 맞지 않습니다.

### 1.3 자산 종류별로 캐시 키와 TTL을 나눈다

실무에서는 배포 하나에 캐시 동작(cache behavior)을 여러 개 두고 경로로 나눕니다. 아래는 흔한 네 갈래입니다.

| 경로 예 | 캐시 정책 · TTL(초) | 캐시 키 · 오리진 전달 |
|---|---|---|
| `/assets/app.3f9a1c.js` | 커스텀(해시 자산)<br>`0` / `31,536,000` / `31,536,000` | 키 없음 · 추가 전달 없음 |
| `/`, `/posts/*` HTML | 커스텀(HTML)<br>`0` / `60` / `300` | 키 없음(또는 언어 헤더) · `Host` 제외 전체 |
| `/api/v1/*` | `CachingDisabled`<br>`0` / `0` / `0` | 키 없음 · `Authorization`·`Origin` |
| `/api/v1/products` | 커스텀(API)<br>`0` / `30` / `120` | 정해진 쿼리만 · `Authorization` |

해시가 붙은 자산은 최소 TTL을 0으로 두고도 오리진이 `max-age=31536000, immutable`을 보내므로 1년 캐시됩니다. 굳이 최소 TTL을 올려 잠글 필요가 없습니다. 최소 TTL을 올리는 순간 오리진이 보내는 `no-store`도 무시되기 때문입니다.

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

### 1.4 히트율을 확인하는 방법

캐시 키를 바꾼 결과는 CloudWatch 지표와 로그로 확인합니다. 배포 단위 `CacheHitRate`는 요청 수 대비 캐시 히트 비율이고, `Requests`·`BytesDownloaded`·`BytesUploaded`·`4xxErrorRate`·`5xxErrorRate`·`TotalErrorRate`가 기본으로 함께 나옵니다. 응답 헤더 `x-cache`는 `Hit from cloudfront`, `Miss from cloudfront`, `RefreshHit from cloudfront`, `Error from cloudfront` 같은 값을 주고, 표준 액세스 로그에는 `x-edge-result-type`(Hit, Miss, RefreshHit, Error, LimitExceeded 등)과 `x-edge-response-result-type`이 남습니다. 표준 로그는 요청 하나당 한 줄이라 히트율을 직접 계산할 수 있습니다.

```bash
# 배포 단위 히트율(최근 1시간, 5분 간격)
aws cloudwatch get-metric-statistics \
  --namespace AWS/CloudFront \
  --metric-name CacheHitRate \
  --dimensions Name=DistributionId,Value=E1PDK09ESKHJWT \
             Name=Region,Value=Global \
  --start-time "$(date -u -d '1 hour ago' +%Y-%m-%dT%H:%M:%SZ)" \
  --end-time "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --period 300 --statistics Average
```

지표가 낮게 나오면 순서대로 봅니다. 쿼리스트링이나 쿠키가 키에 불필요하게 들어갔는지, TTL이 너무 짧은지, `Vary` 헤더가 응답마다 달라지는지, 서명된 URL처럼 매번 주소가 달라지는 경로인지입니다. 서명 URL과 서명 쿠키는 주소·쿠키가 매번 달라 키가 계속 바뀌므로, 캐시 대상이 아니라면 `CachingDisabled`로 분리하는 편이 낫습니다. 서명 URL 설계는 [Presigned URL 대용량 업로드 설계](/posts/presigned-url-file-upload-design/)에서 다뤘습니다.

## 2. TTL과 Cache-Control — 오리진 헤더가 이기는 자리와 지는 자리

### 2.1 계산 규칙: 헤더는 최소·최대 사이로 클램프된다

CloudFront의 TTL은 `오리진 헤더가 원하는 값`을 `정책의 최소·최대 TTL` 사이로 가두는 방식입니다. 헤더가 없으면 기본 TTL이 쓰입니다.

| 오리진 헤더 | 최소 TTL = 0 | 최소 TTL > 0 |
|---|---|---|
| `Cache-Control: max-age=N` | N과 최대 TTL 중 작은 값 | N을 최소·최대 사이로 클램프 |
| `Cache-Control: s-maxage=N` | N과 최대 TTL 중 작은 값 | N을 최소·최대 사이로 클램프 |
| `Cache-Control` 없음 | 기본 TTL | 최소 TTL과 기본 TTL 중 큰 값 |
| `Expires: <날짜>` | 날짜와 최대 TTL 중 이른 쪽 | 날짜를 최소·최대 사이로 클램프 |
| `no-cache`·`no-store`·`private` | 존중(캐시하지 않음) | **무시하고 최소 TTL만큼 캐시** |

마지막 줄이 이 글에서 가장 중요한 표의 한 칸입니다. `CachingOptimized`의 최소 TTL은 1초라 큰 문제가 없지만, Amplify 관리형 정책은 최소 2초·최대 600초이고, 세션·로그인 응답을 캐시하는 배포에서 최소 TTL을 3,600초로 올려 두면 오리진이 `private`을 보내도 한 시간 동안 같은 응답이 나갑니다. 개인화 응답이 섞이는 경로는 **최소 TTL 0**을 지키고, 오리진 헤더만으로 제어하도록 두는 게 맞습니다.

또 하나, **이미 캐시된 객체는 TTL 설정을 바꿔도 남은 시간을 그대로 유지합니다.** 정책을 고치고 배포가 전파된 뒤에도 옛 사본이 살아 있으므로, 급하면 무효화를 함께 넣어야 합니다.

### 2.2 CDN과 브라우저를 분리하는 s-maxage

`max-age`는 브라우저와 CloudFront가 함께 읽고, `s-maxage`는 공유 캐시(CloudFront)가 우선 읽습니다. 그래서 "엣지에는 5분, 브라우저에는 0초"처럼 반대로 두는 설정이 가능합니다.

```http
Cache-Control: public, max-age=0, s-maxage=300, stale-while-revalidate=600, stale-if-error=86400
```

이 응답은 브라우저가 매번 확인을 요청하지만, CloudFront는 5분 동안 자기 캐시로 응답합니다. `stale-while-revalidate`는 5분이 지난 뒤에도 오래된 응답을 먼저 주고 백그라운드에서 갱신하며, `stale-if-error`는 오리진이 5xx를 주거나 닿지 않을 때 오래된 응답을 계속 씁니다. 두 지시자 모두 **최대 TTL을 넘길 수 없습니다**. 최대 TTL이 300초라면 `stale-if-error=86400`을 적어도 300초까지만 유효합니다.

`stale-if-error=0`은 반대 용도로 씁니다. 오리진이 죽었을 때 옛 응답을 보여 주면 안 되는 경로(재고·결제 상태 등)에는 이 값을 넣어 오류를 그대로 돌려주게 합니다.

### 2.3 오류 응답은 기본 10초 캐시된다

오리진이 4xx·5xx를 돌려주면 CloudFront는 그 오류를 **기본 10초** 동안 캐시합니다(Error Caching Minimum TTL). 배포 직후 설정 실수로 403이 나면, 고친 뒤에도 최대 10초는 같은 오류가 이어집니다. 오리진이 `Cache-Control: max-age`나 `s-maxage`를 함께 보내면 **둘 중 큰 값**으로 캐시되고, 404·410·414·501에 `no-store`를 붙이면 캐시하지 않습니다. S3 오리진에서는 이 값을 0으로 두어도 1초로 동작합니다.

CloudFront가 캐시하는 오류 코드는 404·414·500·501·502·503·504이고, 400·403·405·412·415는 오리진이 `max-age`/`s-maxage`를 함께 보낼 때만 캐시합니다. 장애 중 503을 캐시해 두면 복구 후에도 잠시 오류가 이어지므로, 상태 엔드포인트나 API 게이트웨이 경로는 오류 캐시 TTL을 짧게 두는 편이 좋습니다.

### 2.4 response headers policy의 Cache-Control은 뷰어에게만 간다

응답 헤더 정책(Response Headers Policy)으로 `Cache-Control`을 추가할 수 있습니다. 그런데 이 헤더는 **뷰어 응답에만 붙고 CloudFront의 캐시 결정에는 영향이 없습니다.** "헤더 정책에서 `no-store`를 넣었으니 API는 캐시되지 않겠지"라고 기대하면 어긋납니다. 캐시 여부는 캐시 정책이 정하고, 헤더 정책은 브라우저 쪽 동작만 바꿉니다. 반대 방향의 함정도 있습니다. **뷰어가 보내는 요청의 `Cache-Control`·`Pragma`는 CloudFront가 무시합니다.** 브라우저 새로고침으로 엣지 캐시를 비울 수는 없고, 그럴 때는 무효화를 써야 합니다.

### 2.5 Cache-Control 헤더를 정하는 예

| 대상 | 헤더와 이유 |
|---|---|
| `app.3f9a1c.js`, `style.8b2d.css` | `public`, `max-age=31536000`, `immutable`<br>파일명 해시로 버전이 바뀌어 무효화가 필요 없다 |
| HTML 문서 | `public`, `max-age=0`, `s-maxage=60`, `stale-while-revalidate=600`<br>배포 1분 안에 새 문서, 트래픽은 엣지가 흡수한다 |
| 공개 API(GET) | `public`, `max-age=0`, `s-maxage=30`, `stale-if-error=0`<br>짧게 캐시하고 오류는 숨기지 않는다 |
| 로그인 후 응답 | `private`, `no-store`<br>최소 TTL 0인 경로에서만 의미가 있다 |
| 다운로드 파일 | `public`, `max-age=86400`<br>파일 변경 빈도가 낮다 |

```nginx
# nginx: 해시 자산과 HTML을 분리
location ~* \.(js|css|woff2|png|svg)$ {
    add_header Cache-Control "public, max-age=31536000, immutable" always;
}

location / {
    add_header Cache-Control "public, max-age=0, s-maxage=60, stale-while-revalidate=600" always;
}

location /api/ {
    add_header Cache-Control "private, no-store" always;
    add_header CDN-Cache-Control "no-store" always;   # 다른 CDN용, CloudFront는 읽지 않는다
}
```

여기서 `CDN-Cache-Control`에 주의해야 합니다. RFC 9213의 표적 헤더로 널리 쓰이지만, **CloudFront 공식 문서는 `Cache-Control`과 `Expires`만 규정하고 `CDN-Cache-Control`은 다루지 않습니다.** CloudFront에서 엣지와 브라우저를 나누려면 `s-maxage`와 캐시 정책을 쓰고, `CDN-Cache-Control`에만 기대면 조용히 기본 TTL로 떨어질 수 있습니다.

Spring Boot라면 정적 리소스와 API에 같은 값을 걸어 두는 편이 낫습니다.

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

## 3. 오리진 보안 — S3 OAC, Lambda function URL OAC, VPC Origins, mTLS

### 3.1 세 가지 방법의 자리

오리진을 "CloudFront로만 닿게" 만드는 방법은 오리진 종류에 따라 다릅니다. 셋은 대체 관계가 아니라 서로 다른 오리진을 덮습니다.

| 방법 | 오리진과 플랜 | 막는 방식 |
|---|---|---|
| S3 OAC | S3 버킷 · Free | SigV4 서명 + 버킷 정책의 `AWS:SourceArn` 조건 |
| Lambda function URL OAC | Lambda function URL · Free | SigV4 서명 + 함수 정책 두 권한 |
| VPC Origins | 프라이빗 서브넷의 ALB·NLB·EC2 · Business | 사설 ENI로만 연결, 공인 주소 없음 |
| Origin mTLS | 커스텀 오리진 · Business | 클라이언트 인증서 검증 |
| Viewer mTLS | 뷰어 → CloudFront · Premium | 뷰어 인증서 검증 |

정액제를 쓰지 않는 종량제에서는 VPC Origins에 추가 비용이 없고, OAC도 무료입니다. 정액제에서는 VPC Origins와 Origin mTLS가 Business 이상, Viewer mTLS가 Premium에서 열립니다.

```mermaid
flowchart TB
  A["오리진을 공개 인터넷에서<br/>숨기고 싶다"] --> B{"오리진이 무엇인가?"}
  B -->|"S3 버킷"| C["S3 OAC<br/>버킷은 비공개 유지"]
  B -->|"Lambda function URL"| D["Lambda OAC<br/>AuthType AWS_IAM"]
  B -->|"프라이빗 서브넷<br/>ALB·NLB·EC2"| E["VPC Origins<br/>사설 ENI로 연결"]
  B -->|"공인 주소가 있는<br/>커스텀 오리진"| F["Origin mTLS<br/>또는 공유 시크릿 헤더"]
  C --> G["버킷 정책에<br/>SourceArn 조건"]
  D --> H["InvokeFunctionUrl 과<br/>InvokeFunction 두 권한"]
  E --> I["보안 그룹에서<br/>CloudFront 프리픽스 목록 허용"]
```

### 3.2 S3 OAC — 서명과 버킷 정책을 함께

OAC는 예전 OAI를 대체합니다. OAI와 달리 모든 리전 버킷, SSE-KMS, `PUT`·`DELETE` 같은 동적 요청을 지원합니다. 오리진 도메인은 웹사이트 엔드포인트가 아니라 `<bucket-name>.s3.<region>.amazonaws.com` 형식이어야 하고, 버킷 소유권은 `Bucket owner enforced`여야 합니다.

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

서명 동작(`SigningBehavior`)은 `always`(콘솔의 Sign requests)를 쓰는 게 기본 권장입니다. 이 설정에서만 CloudFront와 S3 사이가 항상 HTTPS로 서명됩니다. `never`나 `no-override`를 고르면 연결 프로토콜이 뷰어 프로토콜 정책을 따라가고, `Authorization` 헤더를 덮어쓰지 않으므로 애플리케이션이 붙인 인증 헤더가 그대로 S3로 갈 수 있습니다.

### 3.3 Lambda function URL OAC — 권한 두 개와 본문 해시

Lambda function URL을 오리진으로 쓰면 함수 URL의 `AuthType`을 `AWS_IAM`으로 두고, CloudFront 서비스 주체에 권한을 줍니다. 여기서 2025년 10월 이후에 만든 함수 URL은 **`lambda:InvokeFunctionUrl`과 `lambda:InvokeFunction` 두 권한이 모두 필요**합니다. 하나만 주면 `403 AccessDeniedException`이 납니다. IaC에서 예전 예제를 그대로 복사했을 때 자주 나는 오류입니다.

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

두 번째 함정은 본문입니다. Lambda는 서명 없는 페이로드를 받지 않으므로 `PUT`·`POST` 요청에는 클라이언트가 **본문의 SHA-256을 `x-amz-content-sha256` 헤더에 담아** 보내야 합니다. 이 헤더가 없으면 `InvalidSignatureException`이 납니다. 브라우저는 이 헤더를 보내지 않으므로, 브라우저에서 직접 올리는 경로라면 함수 URL 대신 API Gateway나 서명 URL 방식을 검토해야 합니다. 게다가 `Host` 헤더를 뷰어 값으로 보내면 Lambda가 동작하지 않으므로 원본 요청 정책은 `AllViewerExceptHostHeader`(`b689b0a8-53d0-40ab-baf2-68738e2966ac`)를 씁니다.

### 3.4 VPC Origins — 프라이빗 서브넷을 그대로 오리진으로

VPC Origins는 프라이빗 서브넷의 ALB·NLB·EC2를 오리진으로 씁니다. CloudFront가 서비스 관리 ENI를 만들어 그 서브넷으로 들어가므로 오리진에 공인 주소가 필요 없습니다.

| 항목 | 내용 |
|---|---|
| 지원 오리진 | ALB, NLB, EC2 인스턴스. Gateway Load Balancer는 불가 |
| VPC 요건 | 인터넷 게이트웨이가 있어야 하고(라우팅에는 쓰지 않음), 프라이빗 서브넷에 사용 가능한 IPv4 주소 1개 이상(듀얼 스택이면 IPv6도 1개) |
| 보안 그룹 | 오리진 리소스에 보안 그룹 필수. NLB도 예외 아님 |
| 허용 방법 | CloudFront 관리 프리픽스 목록(`com.amazonaws.global.cloudfront.origin-facing`) 또는 서비스 관리 SG(`CloudFront-VPCOrigins-Service-SG`) |
| 추가 비용 | 없음 |
| 제약 | Lambda@Edge의 origin request·origin response 트리거 불가, 인바운드 NACL 규칙 미평가(아웃바운드는 ephemeral 포트 허용 필요) |
| 교차 계정 | AWS RAM으로 공유. 리소스 소비자 계정은 `us-east-1`에서 수락, 재공유 불가 |

최근 1년 사이 기능이 빠르게 늘었습니다. 설계 문서가 오래됐다면 아래 표를 먼저 확인하는 게 좋습니다.

| 날짜 | 추가된 것 | 실무 의미 |
|---|---|---|
| 2025-11-06 | 교차 계정 VPC Origins (AWS RAM) | 네트워크 계정과 서비스 계정 분리 가능 |
| 2026-05-01 | VPC Origins WebSocket | 사설 서브넷의 실시간 서비스도 단일 진입점 |
| 2026-10-15 | 듀얼 스택 VPC Origins | 프라이빗 오리진까지 IPv6 종단간 |
| 2026-11-23 | 커스텀·VPC 오리진 HTTP/2 | 연결 수 감소, API·에이전트 워크로드에 유리 |
| 2026-12-10 | TLS 리스너 NLB | TLS 종료를 NLB에 두고도 프라이빗 유지 |

```bash
# VPC 오리진 생성 후 배포에 연결 (도메인은 NLB의 사설 DNS 이름)
aws cloudfront create-vpc-origin \
  --vpc-origin-endpoint-config \
    EndpointArn=arn:aws:elasticloadbalancing:ap-northeast-2:111122223333:loadbalancer/net/demo/1a2b3c4d5e6f7a8b
```

VPC 오리진을 쓰면 보안 그룹 규칙을 CloudFront 프리픽스 목록으로 좁힐 수 있어, "오리진이 CloudFront를 거치지 않고 직접 맞는 요청"을 구조적으로 막습니다. 이때 오리진이 받는 클라이언트 IP는 뷰어 IP가 아니라 CloudFront 엣지 IP이므로, 실제 뷰어 IP가 필요하면 `CloudFront-Viewer-Address` 헤더를 원본 요청 정책으로 전달해야 합니다.

### 3.5 오리진 보안에서 자주 나는 증상

| 증상 | 원인 | 대응 |
|---|---|---|
| CloudFront에서 403, S3 직접 접근도 403 | 버킷 정책의 `SourceArn`이 다른 배포를 가리킴 | 배포 ID 확인, `AWS:SourceArn` 수정 |
| CloudFront에서 403, `AccessDeniedException` | Lambda function URL 권한이 `InvokeFunctionUrl` 하나뿐 | `lambda:InvokeFunction` 추가 |
| POST에서만 `InvalidSignatureException` | 본문 SHA-256 헤더 누락 | `x-amz-content-sha256` 계산해 전송 |
| Lambda 오리진에서 502 | 뷰어 `Host` 헤더가 그대로 전달됨 | `AllViewerExceptHostHeader`로 교체 |
| VPC 오리진 생성 실패 | 프라이빗 서브넷에 가용 IPv4 주소 없음, SG 미부착 | 서브넷·보안 그룹 점검 |
| VPC 오리진 연결 후 타임아웃 | 인바운드 SG에 프리픽스 목록 미허용 | `origin-facing` 프리픽스 목록 허용 |
| 로그의 클라이언트 IP가 모두 AWS 대역 | 프록시 구조 | `CloudFront-Viewer-Address` 사용 |

## 4. Edge 함수 — CloudFront Functions vs Lambda@Edge, KeyValueStore, 네트워크 호출

### 4.1 두 실행 환경의 경계

| 항목 | CloudFront Functions | Lambda@Edge |
|---|---|---|
| 언어 | JavaScript (ECMAScript 5.1 준수, 런타임 2.0에서 async·KVS) | Node.js, Python |
| 이벤트 | 뷰어 요청, 뷰어 응답 | 뷰어 요청·응답, 오리진 요청·응답 |
| 실행 시간 | 1ms 미만 | 최대 30초 |
| 메모리·코드 | 2MB, 10KB | 뷰어 128MB, 오리진 최대 10,240MB. 압축 50MB |
| 확장 | 초당 수백만 건 | 리전당 초당 10,000건 |
| 본문 접근 | 불가 | 가능 |
| 네트워크 | 같은 배포 오리진으로 **호출 1회** | 임의 목적지 가능 |
| 배포 위치 | 전역 | `us-east-1`에 배포 후 전파, 번호 버전 필수 |
| 가격 | 100만 호출당 $0.10 (월 200만 건 무료) | 100만 호출당 $0.60 + $0.00005001/GB-초, 무료 한도 없음 |

선택 기준은 단순합니다. URL·헤더 문자열 처리, JWT 검증, 간단한 리다이렉트는 CloudFront Functions로 충분하고 훨씬 쌉니다. 요청 본문을 읽어야 하거나, 라이브러리가 필요하거나, 네트워크 호출이 두 번 이상이거나, 오리진 요청·응답 단계에서 손봐야 하면 Lambda@Edge입니다.

```mermaid
flowchart TB
  A["엣지에서 처리할 로직"] --> B{"요청 본문을<br/>읽어야 하나?"}
  B -->|"예"| C["Lambda@Edge<br/>오리진 이벤트"]
  B -->|"아니오"| D{"네트워크 호출이<br/>두 번 이상인가?"}
  D -->|"예"| C
  D -->|"아니오"| E{"라이브러리나<br/>긴 실행 시간이 필요한가?"}
  E -->|"예"| C
  E -->|"아니오"| F["CloudFront Functions<br/>뷰어 이벤트"]
  F --> G{"값이 자주<br/>바뀌나?"}
  G -->|"아니오"| H["KeyValueStore 조회"]
  G -->|"예"| I["cf.fetch 1회<br/>Pro 플랜 이상"]
```

### 4.2 KeyValueStore로 리다이렉트 표를 코드 밖으로

KVS는 최대 5MB, 키 512바이트, 값 1KB까지 저장합니다. 리다이렉트 표, 기능 플래그처럼 하루에 몇 번만 바뀌는 데이터에 맞습니다. 런타임 2.0에서만 쓸 수 있고, 함수 하나에 KVS 하나, KVS 하나를 최대 100개 함수가 공유합니다.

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
    // 키가 없으면 경로를 그대로 둔다
    console.log('kvs miss: ' + key);
  }
  return request;
}
```

주의할 점은 `Promise.all` 같은 조합입니다. KVS 읽기 여러 개를 `Promise.all`로 묶으면 함수 메모리(2MB)를 크게 쓰고, 성능 이득도 없습니다. `await`를 순서대로 쓰는 게 권장 방식입니다. 또 KVS 조회는 CloudTrail 데이터 이벤트로 남지 않으므로, "누가 어떤 리다이렉트를 언제 바꿨는지"는 배포 이력으로 관리해야 합니다.

### 4.3 네트워크 호출 — 2026년 11월에 생긴 선택지

2026년 11월 18일부터 CloudFront Functions가 요청 처리 중 **같은 배포에 설정된 오리진으로 한 번 호출**할 수 있게 됐습니다(`cf.fetch()`, `cf.beacon()`). 기존에는 이런 로직을 Lambda@Edge로 옮기거나 오리진에서 처리해야 했습니다.

| 항목 | 값 |
|---|---|
| 호출 횟수 | 호출당 1회(`fetch`와 `beacon` 합계) |
| 타임아웃 | 1초(연결부터 마지막 바이트까지) |
| 요청·응답 본문 | 각 10KB |
| 헤더 합계 | 10KB, 이름 256바이트·값 1,783바이트 |
| 경로·쿼리 | 8KB |
| 요금 | 100만 호출당 $0.10(함수 호출 요금 별도), 정액제는 Pro 이상 포함 |

편리한 만큼 경계가 뚜렷합니다. 오리진 ID와 경로만 넘길 수 있고 호스트 이름은 쓸 수 없습니다. OAC 서명, VPC Origins, 커넥션 재사용, 오리진 커스텀 헤더, 오리진 mTLS는 CloudFront가 대신 처리하지만, **오리진 응답 타임아웃은 1초로 고정**입니다. 원거리 오리진이나 사설 IP로의 TLS 실패는 `TimeoutError`로 나타납니다. 또 다음 조건에서는 동작하지 않습니다.

- Free 요금제 배포, 멀티테넌트 배포, 연속 배포(스테이징) 사용 배포
- `TestFunction` API나 콘솔 테스트 탭(이때는 `TypeError`가 납니다 — `try`/`catch`로 감싸야 나머지 로직을 테스트할 수 있습니다)
- AWS WAF는 이 호출을 검사하지 않습니다. CloudFront는 호출 응답을 캐시하지 않습니다.
- `POST`·`PUT`으로 Lambda function URL을 부를 때는 본문 SHA-256 헤더를 함수가 직접 넣어야 합니다.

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
    // fail closed: 인증 서비스에 닿지 않으면 통과시키지 않는다
    console.log('authorize failed: ' + e.name + ': ' + e.message);
    return { statusCode: 503, statusDescription: 'Service Unavailable' };
  }
}
```

여기서 설계 판단이 하나 갈립니다. **fail open(실패해도 통과)** 과 **fail closed(실패하면 차단)** 입니다. 설정 데이터를 읽는 호출이라면 통과시키는 편이 낫고, 인증·결제 판단이라면 차단해야 합니다. 어느 쪽이든 `try`/`catch`를 반드시 두어야 합니다. 잡지 않은 오류는 함수 실패가 되어 CloudFront가 뷰어에 503을 돌려줍니다.

KVS와 네트워크 호출의 선택 기준도 분명합니다. 자주 바뀌지 않는 표(리다이렉트, 플래그)는 KVS, 요청마다 달라지는 값(토큰 폐기 여부, 세그먼트 배정)은 네트워크 호출입니다. 한 요청에서 조회가 여러 번 필요하면 KVS입니다. 네트워크 호출은 1회뿐이라 `Promise.all`로 두 번 부를 수 없습니다.

### 4.4 비용은 이벤트 위치가 정한다

같은 함수라도 어디에 붙이느냐에 따라 호출 횟수가 달라집니다.

- **뷰어 요청·응답** 이벤트는 **캐시 히트를 포함한 모든 요청**에서 실행됩니다.
- **오리진 요청·응답** 이벤트는 **캐시 미스로 오리진에 갈 때만** 실행됩니다.

월 1억 요청에 캐시 히트율 98%인 사이트라면, 뷰어 요청에 붙인 CloudFront Functions는 1억 번 실행되어 $10이 됩니다. 같은 로직을 오리진 요청에 붙은 Lambda@Edge로 옮기면 200만 번 × $0.60/100만 = $1.20에 실행 시간 요금이 더해지지만, 뷰어 단계에서 막을 수 있었던 요청을 오리진까지 보내게 됩니다. 어느 쪽이 싼지는 "호출 횟수"와 "오리진 부하"의 합으로 봐야 합니다. 정액제 Pro 이상에서는 CloudFront Functions와 KVS가 플랜에 포함되므로, 뷰어 단계에서 처리할 수 있는 로직은 정액제 쪽이 유리한 경우가 많습니다.

Lambda@Edge를 쓸 때의 제약도 미리 알아야 합니다. 함수는 `us-east-1`에 있어야 하고 `$LATEST`나 별칭이 아니라 **번호가 붙은 버전**을 연결해야 합니다. 실행 역할에는 `lambda.amazonaws.com`과 `edgelambda.amazonaws.com`이 모두 assume할 수 있어야 합니다. 환경 변수, VPC 연결, 레이어, X-Ray, 프로비저닝된 동시성, arm64, 컨테이너 이미지는 지원되지 않고, 뷰어 응답 이벤트에서는 상태 코드를 바꿀 수 없습니다.

## 5. 무효화와 배포 — 파일명 버저닝, 태그 무효화, 전파 시간

### 5.1 무효화의 한도와 비용

| 항목 | 값 |
|---|---|
| 무료 경로 | 계정 전체 합산 월 1,000 경로 |
| 초과 요금 | 경로당 $0.005 |
| 와일드카드 | `/images/*`도 1 경로로 계산 |
| 태그 무효화 | 태그 하나가 1 경로로 계산, 같은 1,000 경로 한도에 포함 |
| 전파 | 보통 수 초~수십 초(콘솔상 진행 상태 확인 가능) |

무효화는 "캐시를 지우는" 기능이지 "새로 만드는" 기능이 아닙니다. 삭제한 경로의 다음 요청은 반드시 오리진까지 갑니다. 그래서 대량 무효화는 오리진에 몰리는 요청이 되고, 문서에서도 `/*` 같은 전체 무효화를 상시 배포 절차에 넣지 말라고 권합니다.

### 5.2 버저닝과 무효화 중 무엇을 쓸지

| 방식 | 비용 | 지연 | 맞는 대상 |
|---|---|---|---|
| 파일명 해시 버저닝 | 0 | 배포 즉시 | JS·CSS·이미지 |
| 경로별 무효화 | 1,000경로까지 무료 | 수 초~수십 초 | HTML, 설정 파일 |
| 태그 무효화 | 1경로로 여러 객체 | 수 초~수십 초 | 상품 목록처럼 여러 경로가 함께 바뀌는 경우 |
| TTL 만료 대기 | 0 | TTL만큼 | 자주 안 바뀌는 문서 |

정적 자산은 해시 버저닝, HTML은 짧은 TTL과 무효화, 나머지는 TTL로 두는 조합이 일반적입니다. 태그 무효화는 2026년 12월 기준 정액제 Pro 이상에서 제공됩니다.

```bash
# 경로 무효화 (최대 3,000 경로까지 한 요청에 가능)
aws cloudfront create-invalidation \
  --distribution-id E1PDK09ESKHJWT \
  --paths "/index.html" "/posts/aws-cloudfront-caching-oac-edge-functions-design/"

# 태그 무효화
aws cloudfront create-invalidation \
  --distribution-id E1PDK09ESKHJWT \
  --invalidation-batch '{
    "Paths": { "Quantity": 0, "Items": [] },
    "CallerReference": "release-2026-12-31"
  }' \
  --paths "#release-2026-12-31"
```

### 5.3 배포 전파와 연속 배포

배포 설정을 바꾸면 상태가 `InProgress`에서 `Deployed`로 바뀌기까지 보통 몇 분이 걸립니다. 이 사이에는 엣지마다 다른 설정으로 동작할 수 있고, 캐시 정책이나 TTL을 바꾼 경우 **이미 캐시된 객체는 옛 TTL을 그대로 유지**합니다. 설정 변경과 무효화를 함께 넣는 이유입니다.

무중단으로 설정을 검증하려면 **연속 배포(continuous deployment)** 로 스테이징 배포를 만들고 트래픽 일부를 보낼 수 있습니다. 다만 이 기능과 멀티테넌트 배포, Anycast IP 목록, 실시간 로그는 정액제에서 지원되지 않으므로, 정액제를 쓰는 배포라면 설정 변경을 작은 경로부터 단계적으로 적용하는 방식으로 대신합니다.

## 6. 정액제 요금제와 비용 설계 — 플랜 비교, 한도 초과 동작, 지원되지 않는 기능, 체크리스트 12항목

### 6.1 네 단계 플랜

정액제는 배포 하나에 하나의 플랜을 붙이고, 그 플랜이 CDN·WAF·DDoS·DNS·로그 수집·엣지 컴퓨팅·S3 크레딧을 함께 덮습니다.

| 항목 | Free | Pro | Business | Premium |
|---|---|---|---|---|
| 월 가격 | `$0` | `$15` | `$200` | `$1,000` |
| 요청 한도 | `100만` | `1천만` | `1.25억` | `5억`(최대 60억까지 조정) |
| 전송 한도 | `100 GB` | `50 TB` | `50 TB` | `50 TB`(최대 600 TB까지 조정) |
| S3 크레딧 | `5 GB` | `50 GB` | `1 TB` | `5 TB` |
| Route 53 레코드 | `50` | `100` | `1,000` | `5,000` |
| WAF 규칙 | `5` | `25` | `50` | `75` |
| 캐시 동작 수 | `5` | `10` | `50` | `100` |
| 캐시 정책 직접 설정 | 불가 | 불가 | 가능 | 가능 |
| KeyValueStore·네트워크 호출 | 불가 | 가능 | 가능 | 가능 |
| 액세스 로그 | 불가 | 가능 | 가능 | 가능 |
| 태그 무효화 | 불가 | 가능 | 가능 | 가능 |
| VPC Origins·Origin mTLS | 불가 | 불가 | 가능 | 가능 |
| Viewer mTLS | 불가 | 불가 | 불가 | 가능 |
| Origin Shield·오리진 장애 조치 | 불가 | 불가 | 불가 | 가능 |

계정 단위 한도도 정해져 있습니다. 플랜 100개, **Free 플랜 3개**, 플랜당 apex 도메인 1개입니다. AWS Free Tier 계정은 정액제 대상이 아니고, AWS Shield Advanced나 Firewall Manager로 관리되는 배포도 붙일 수 없습니다.

정액제를 고를 때 가장 먼저 볼 것은 "캐시 정책을 직접 만져야 하는가"입니다. Business 미만에서는 캐시 정책·원본 요청 정책을 직접 만들 수 없고 기본 규칙만 씁니다. 이 글 1~2장에서 설명한 설계를 하려면 Business 이상이 필요합니다. 반대로 개인 블로그나 소규모 사이트라면 Free나 Pro로도 충분하고, Pro에서는 KVS·네트워크 호출·액세스 로그가 열립니다.

### 6.2 한도를 넘었을 때 실제로 일어나는 일

"초과 요금 없음"은 "무제한 성능"과 다릅니다. 공식 문서가 설명하는 동작은 이렇습니다.

1. 한도의 **3배까지의 첫 스파이크**는 그 달 그대로 수용합니다.
2. 초과분은 즉시가 아니라 **2~3개월 이상**의 추세로 평가합니다.
3. 한도의 50%·80%·100%에서 알림이 옵니다.
4. 크게 오래 넘기면 **트래픽 전달 방식이 조정**될 수 있습니다(더 적은 수의 엣지, 더 먼 엣지).
5. 조정은 정도에 비례하고, 상위 플랜으로 올리면 원래 성능으로 돌아옵니다.

그리고 DDoS 공격으로 막힌 요청과 AWS WAF가 차단한 요청은 **사용량 한도에 계산되지 않습니다.** 공격을 막으면서 한도가 줄어드는 일이 없도록 설계된 부분입니다.

### 6.3 정액제에서 지원되지 않는 기능

플랜을 붙이기 전에 꺼야 하는 기능이 정해져 있습니다. 최근 1년 사이 상당수(실시간 로그, 연속 배포, OAI, 레거시 캐시 설정, 전용 IP, 필드 수준 암호화, 규칙 그룹)가 여기에 남아 있으니, 기존 배포를 옮길 때는 아래 목록을 먼저 대조해야 합니다.

| 지원되지 않는 기능 | 대안 |
|---|---|
| 멀티테넌트 배포, 배포 테넌트 | 표준 배포 또는 종량제 |
| 연속 배포·스테이징 배포 | 종량제 |
| Anycast IP 목록 | 종량제 |
| 실시간 액세스 로그 | 표준 액세스 로그 또는 종량제 |
| WAF 규칙 그룹 | 규칙을 개별로 생성 |
| Targeted Bots, Partner Managed Rules, 계정 생성·탈취 방지 | 종량제 |
| OAI(레거시) | OAC |
| 레거시 캐시 설정, `ForwardedValues` | 캐시 정책·원본 요청 정책 |
| 전용 IP·SSL, 필드 수준 암호화, IAM 서버 인증서 | 종량제 또는 ACM 인증서 |

리소스 공유 제약도 있습니다. 정액제 배포에 연결된 CloudFront Function, 그 함수의 KVS, WAF Web ACL은 다른 배포와 공유할 수 없습니다. 플랜에는 WAF Web ACL이 반드시 필요하고, 배포에서 떼려면 종량제로 돌아가야 합니다. 이 조건 때문에 여러 배포가 하나의 함수·Web ACL을 함께 쓰던 구조라면, 정액제로 옮기는 비용이 생각보다 커질 수 있습니다.

### 6.4 API·CLI로 관리할 때의 안전장치

2026년 9월 3일부터 `pricingplanmanager` 명령으로 플랜을 만들고 바꿀 수 있습니다. 엔드포인트는 `us-east-1`이고, 유료 플랜은 **두 단계 승인**을 쓸 수 있습니다. `create-subscription`은 기본이 `MANUAL`이라 구독이 `PENDING_APPROVAL`에 머물고, `approve-paid-subscription`을 따로 불러야 과금이 시작됩니다. 자동화 파이프라인에는 `CreateSubscription`만 주고, 승인 권한은 사람이 쓰는 역할에만 두는 게 권장 패턴입니다. 활성 유료 구독은 **해당 월 중 취소·환불이 되지 않습니다.**

```bash
# 1단계: 구독 생성 (승인 대기)
aws pricing-plan-manager create-subscription \
  --plan-family CloudFront \
  --plan-tier PRO \
  --resource-arns \
    arn:aws:cloudfront::111122223333:distribution/E1PDK09ESKHJWT \
    arn:aws:wafv2:us-east-1:111122223333:global/webacl/demo-web-acl/a1b2c3d4-5678-90ab-cdef-EXAMPLE22222 \
  --approval-mode MANUAL \
  --region us-east-1

# 2단계: 사람이 승인 (eTag는 1단계 응답의 값)
aws pricing-plan-manager approve-paid-subscription \
  --arn arn:aws:pricingplanmanager:us-east-1:111122223333:subscription/a1b2c3d4-5678-90ab-cdef-EXAMPLE11111 \
  --if-match v1aXample1234 \
  --region us-east-1

# 확인
aws pricing-plan-manager get-subscription \
  --arn arn:aws:pricingplanmanager:us-east-1:111122223333:subscription/a1b2c3d4-5678-90ab-cdef-EXAMPLE11111 \
  --region us-east-1
```

CloudFormation에서는 `AWS::PricingPlanManager::Subscription`을 쓰되, 스택이 유료 구독을 자동 승인하지 않는다는 점을 기억해야 합니다. 스택을 지우면 취소가 **현재 청구 기간 말**로 예약됩니다.

### 6.5 종량제 비용 구조와 비교

정액제가 항상 싼 것은 아닙니다. 트래픽이 적고 기능을 많이 쓰지 않는 배포라면 종량제의 상시 무료 한도가 더 유리합니다. 종량제의 주요 단가(미국·캐나다·멕시코 엣지)는 이렇습니다.

| 항목 | 단가 | 무료 한도 |
|---|---|---|
| 데이터 전송 | 첫 10 TB까지 $0.085/GB, 이후 구간별 인하 | 1 TB/월 |
| HTTPS 요청 | 10,000건당 $0.0100 | 1,000만 건/월 |
| HTTP 요청 | 10,000건당 $0.0075 | 위와 합산 |
| 무효화 | 경로당 $0.005 | 1,000 경로/월 |
| CloudFront Functions | 100만 호출당 $0.10 | 200만 건/월 |
| KVS 읽기 | 100만 건당 $0.03 | 200만 건/월 |
| Lambda@Edge | 100만 호출당 $0.60 + $0.00005001/GB-초 | 없음 |
| Origin Shield | 10,000 요청당 $0.0075(미국) / $0.009(유럽·아시아) | 없음 |
| 실시간 로그 | 100만 줄당 $0.01(별도 Kinesis) | 없음 |
| AWS 오리진 → CloudFront 전송 | 무료 | – |

리전별 전송 단가는 차이가 큽니다. 일본은 첫 9TB 구간 $0.114/GB, 아시아·태평양은 $0.120/GB로 미국·유럽의 $0.085보다 30~40% 높습니다. **Price Class**로 엣지를 제한하면(Class 100은 미국·캐나다·유럽, Class 200은 여기에 아시아·중동·남아공, All은 남미·호주 포함) 트래픽이 대부분 한 지역에 있을 때 비용을 줄일 수 있지만, 그 지역 밖 뷰어는 더 느린 엣지를 배정받습니다.

간단히 비교해 보겠습니다. 월 5,000만 요청, 8 TB 전송, WAF 규칙 10개, 액세스 로그 사용, 한국 사용자 중심인 사이트라면 종량제는 대략 전송 7 TB × $0.120 ≈ $840, 요청 4,000만 건 × $0.0120/10,000 ≈ $48(아시아·태평양 요청 단가는 미국보다 높습니다)에 WAF·로그 비용이 더해집니다. 정액제 Business $200은 이 사용량(1억 2,500만 요청, 50 TB)을 모두 덮고, WAF 규칙 50개와 로그 수집까지 포함합니다. 반대로 월 300만 요청·50 GB라면 종량제는 무료 한도 안에 들어 $0이고, 정액제 Free도 $0이지만 기능 제약(캐시 정책 직접 설정 불가, 로그 불가)이 붙습니다. 이 계산에서 갈리는 지점은 **전송량과 지역**입니다.

```mermaid
flowchart TB
  A["월 사용량을<br/>측정했나?"] -->|"아니오"| B["Cost Explorer에서<br/>전송 GB · 요청 수 확인"]
  A -->|"예"| C{"월 전송이<br/>1 TB 이하인가?"}
  C -->|"예"| D["종량제<br/>무료 한도 우선"]
  C -->|"아니오"| E{"캐시 정책 직접 설정이나<br/>VPC Origins 가 필요한가?"}
  E -->|"예"| F["Business 이상 정액제<br/>또는 종량제 유지"]
  E -->|"아니오"| G{"전송이 50 TB 이하이고<br/>WAF · 로그를 쓰나?"}
  G -->|"예"| H["Pro 플랜 검토<br/>초과 요금 없음"]
  G -->|"아니오"| I["Business · Premium<br/>또는 종량제"]
  B --> C
```

정액제는 다른 할인·프로모션과 **중복 적용되지 않습니다.** Savings Plans나 사설 가격 협상이 있는 계정이라면 두 모델을 같은 잣대로 비교해야 합니다. 또 하나, 정액제 요청 한도에는 **WAF가 차단한 요청이 포함되지 않지만, CloudFront가 캐시에서 응답한 요청은 포함됩니다.** 캐시 히트율을 올리는 것이 정액제에서도 그대로 비용 관리입니다.

### 6.6 증상별 트러블슈팅

| 증상 | 원인 | 대응 |
|---|---|---|
| 오리진이 `no-store`를 보냈는데 계속 캐시됨 | 캐시 정책 최소 TTL > 0 | 최소 TTL 0인 정책으로 교체 |
| 배포 후 옛 페이지가 계속 보임 | HTML TTL 24시간, 기존 캐시 유지 | HTML은 짧은 TTL + 무효화, 해시 자산만 길게 |
| 캐시 히트율이 20% 아래 | 쿠키·쿼리스트링이 키에 포함, 서명 URL | 키 정리, 캐시 대상 아닌 경로 분리 |
| `?v=2`를 붙여도 새 파일이 안 나옴 | `CachingOptimized`가 쿼리를 키에서 제외 | 쿼리를 키에 넣는 정책 또는 파일명 해시 |
| 배포 직후 403이 계속됨 | 오류 응답 10초 캐시 | 오류 캐시 TTL 조정, 경로 무효화 |
| 새로고침해도 엣지 캐시가 안 비워짐 | 뷰어 `Cache-Control`은 무시됨 | 무효화 사용 |
| 헤더 정책에 `no-store`를 넣었는데 캐시됨 | 헤더 정책은 뷰어 응답에만 적용 | 캐시 정책으로 제어 |
| 히트율은 높은데 사용자별 내용이 섞임 | 키에 사용자 구분 값이 없음 | 사용자별 경로는 `CachingDisabled` |
| Lambda function URL 오리진에서 403 | `InvokeFunction` 권한 누락 | 권한 추가 |
| 정액제로 옮기려는데 구독이 안 됨 | 실시간 로그·연속 배포·OAI 등 미지원 기능 | 기능 해제 후 재시도 |
| 플랜 요청 한도에 빨리 닿음 | 캐시 히트율 저하로 오리진 요청 증가 | 캐시 키·TTL 재설계 |
| 플랜 변경 후 과금이 바로 안 바뀜 | 다운그레이드·취소는 기간 말 적용 | 다음 청구 주기까지 대기 |

### 6.7 실무 체크리스트 12항목

| # | 확인 항목 |
|---|---|
| 1 | 경로별로 캐시 정책을 나눴고, 각 정책의 최소 TTL이 0인지 확인했는가 |
| 2 | 캐시 키에 쿠키·쿼리스트링을 정말 필요한 만큼만 넣었는가(`UseOriginCacheControlHeaders`의 전체 쿠키 함정 포함) |
| 3 | HTML·API·해시 자산에 서로 다른 `Cache-Control`을 보내고 있는가 |
| 4 | `stale-while-revalidate`·`stale-if-error` 값이 최대 TTL보다 짧은지 확인했는가 |
| 5 | 오류 캐시 TTL과 커스텀 오류 페이지가 장애 복구 시간에 맞는가 |
| 6 | S3는 OAC + `SourceArn` 조건, 버킷은 비공개, 서명은 `always`인가 |
| 7 | Lambda function URL은 `InvokeFunctionUrl`·`InvokeFunction` 두 권한과 본문 해시 처리가 됐는가 |
| 8 | 프라이빗 오리진이라면 VPC Origins와 보안 그룹(프리픽스 목록)으로 CloudFront만 통과시키는가 |
| 9 | 뷰어 이벤트에 붙인 함수가 캐시 히트에도 실행된다는 비용을 계산했는가 |
| 10 | 배포 절차에 파일명 해시 버저닝과 필요한 무효화가 함께 있는가 |
| 11 | 정액제를 쓸 경우 미지원 기능(실시간 로그·연속 배포·OAI·레거시 캐시 설정)을 모두 해제했는가 |
| 12 | 정액제 요청·전송 한도와 3배 스파이크 정책을 알고, 50%·80%·100% 알림을 받도록 했는가 |

### 6.8 마무리

CloudFront의 사고는 대부분 "기본값이 이렇게 동작하는 줄 몰랐다"에서 시작합니다. 최소 TTL이 0보다 크면 `no-store`도 캐시되고, 캐시 키에 값이 하나 더 들어가면 히트율이 반으로 줄고, 헤더 정책의 `Cache-Control`은 엣지가 아니라 브라우저에만 닿습니다. 오리진 보안은 OAC·VPC Origins·mTLS가 각각 다른 오리진을 덮으므로, "무엇을 숨기려는가"에서 방법을 고르면 됩니다. 엣지 함수는 2026년 11월의 네트워크 호출로 할 수 있는 일이 넓어졌지만, 호출 1회·1초·10KB라는 경계는 그대로입니다.

요금은 이제 두 갈래입니다. 트래픽이 작으면 종량제의 상시 무료 한도가 유리하고, 전송량이 많고 변동이 크면 정액제가 예측 가능합니다. 다만 정액제는 캐시 정책 직접 설정(Business), VPC Origins(Business), 실시간 로그(미지원) 같은 제약이 함께 오므로, 기능 요구와 한도를 나란히 놓고 골라야 합니다.

오늘 확인할 일은 세 가지로 좁힐 수 있습니다. 배포마다 캐시 정책의 최소 TTL이 0인지 보고, HTML과 해시 자산의 `Cache-Control`이 분리돼 있는지 확인하고, 오리진이 CloudFront 외의 경로로도 닿는지 점검하는 것입니다. 이 셋만 정리해도 청구서와 장애 문의가 눈에 띄게 줄어듭니다. 캐시 계층을 HTTP 수준에서 더 다루려면 [HTTP 캐싱·CDN 실무 설계](/posts/http-caching-cdn-design/), 오리진 스토리지 비용은 [AWS S3 실무 설계와 비용 최적화](/posts/aws-s3-storage-classes-lifecycle-security-optimization/), 오리진 컴퓨트는 [AWS Lambda 콜드 스타트·동시성·RDS Proxy 설계](/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)와 [AWS ECS Fargate 실무 설계](/posts/aws-ecs-fargate-architecture-deployment-scaling-design/), 네트워크 경로는 [AWS VPC 네트워킹 실무 설계](/posts/aws-vpc-nat-gateway-privatelink-networking-design/), 권한은 [AWS IAM 최소 권한과 교차 계정 보안](/posts/aws-iam-least-privilege-policy-evaluation-sts-design/), 데이터베이스는 [Amazon Aurora PostgreSQL 실무 설계](/posts/aws-aurora-postgresql-architecture-failover-scaling-design/)에서 이어집니다.
