---
layout: post
title: "HTTP 캐싱과 CDN 실무 설계 — Cache-Control, ETag, Vary부터 Nginx·CloudFront·Spring까지"
summary: "no-cache와 no-store의 차이, ETag·Vary 캐시 키, Nginx 스탬피드 방지 4종 조합, CloudFront의 함정, Spring의 CacheControl과 ShallowEtag까지 운영 기준으로 정리합니다."
image: /img/og/http-caching-cdn-design.png
image_alt: "HTTP 캐싱과 CDN 실무 설계 — Cache-Control, ETag, Vary부터 Nginx·CloudFront·Spring까지"
category: 개발
lang: ko
ref: http-caching-cdn-design
---

<dl class="facts">
  <div><dt>조건부 재검증</dt><dd>304</dd></div>
  <div><dt>SWR 예시</dt><dd>600s</dd></div>
  <div><dt>gzip 응답 ETag</dt><dd>Weak</dd></div>
  <div><dt>Nginx stale</dt><dd>updating</dd></div>
</dl>

## “CDN 붙였더니 남의 장바구니가 보입니다”

운영에서 한 번쯤 보는 장면입니다. 응답 속도를 올리려고 CDN을 앞에 두고 API 응답에 `Cache-Control: public, max-age=60`을 붙였습니다. 로그인 사용자마다 다른 응답이 엣지에 캐시됐고, 몇 초 뒤 다른 사용자가 같은 URL로 들어오자 앞사람의 장바구니가 그대로 내려왔습니다. 응답 본문은 사용자별인데 캐시 키에는 사용자를 가르는 값이 없었고, 쿠키를 오리진으로 넘기도록 해 둔 탓에 `Set-Cookie`까지 같이 캐시되고 있었습니다.

HTTP 캐싱은 “오래 캐시하면 빠르다”가 아니라 **누가, 무엇을, 언제까지 재사용해도 되는지 헤더로 계약하는 일**입니다. 이 계약은 네 계층에서 각각 다르게 읽힙니다.

1. **브라우저** — `Cache-Control`, `ETag`, `Last-Modified`, `Vary`
2. **CDN·리버스 프록시** — 같은 헤더 + 캐시 키(경로·쿼리·지정 헤더·쿠키)와 TTL 정책
3. **오리진(Spring)** — 응답 헤더를 만들고, 조건부 요청에 `304`·`412`로 답한다
4. **애플리케이션 캐시** — Redis 같은 저장소는 [Redis 캐시 실무 설계](/posts/redis-cache-design/)에서 다뤘습니다

이 글은 1~3을 기준으로 `Cache-Control` 지시어의 정확한 뜻, `ETag`·`Vary`로 만드는 검증자와 캐시 키, Nginx·CloudFront의 실무 설정과 함정, Spring Boot에서의 구현까지 정리합니다. 기준 문서는 **RFC 9111(HTTP Caching, 2022-06)**, **RFC 5861(stale 확장)**, **RFC 8246(immutable)** 입니다.

## 1. Cache-Control 해부 — RFC 9111·5861·8246

### 1.1 저장과 재사용은 다르다: `no-cache` vs `no-store`

가장 흔한 오해가 `no-cache`입니다. 이름 때문에 “캐시하지 말라”로 읽지만, RFC 9111에서 `no-cache`는 **저장은 허용하되 재사용하기 전에 매번 오리진에 재검증하라는 뜻**입니다. 응답은 캐시에 남아 있고, 요청마다 `If-None-Match`로 물어봅니다. 내용이 그대로면 `304 Not Modified`로 바디 없이 끝나고, 바뀌었으면 `200`으로 새로 받습니다.

**저장 자체를 막는 지시어는 `no-store`**입니다. 사설 캐시든 공유 캐시든 응답을 디스크·메모리에 남기면 안 됩니다. 토큰이 들어 있는 응답, 결제 정보, 개인화된 계정 화면처럼 “캐시에 남는 것 자체가 사고”인 응답에 씁니다.

`no-cache`에는 필드 이름을 붙이는 형태도 있습니다.

```http
Cache-Control: no-cache="Set-Cookie"
```

RFC 9111의 필드 이름 지정 형식으로, **해당 필드만** 재사용 전에 재검증하라는 뜻입니다. CloudFront 문서도 쿠키를 오리진으로 넘기면서 `Set-Cookie`를 캐시하고 싶지 않을 때 정확히 이 헤더를 권합니다.

### 1.2 지시어 한 장 정리

| 지시어 | 출처 | 뜻 | 흔한 오해·함정 |
|---|---|---|---|
| `no-store` | RFC 9111 | 응답을 저장하지 않음 | `no-cache`와 섞어 쓰면 “매번 재검증”은 사라짐 |
| `no-cache` | RFC 9111 | 저장 가능, 재사용 전 매번 재검증 | “캐시 금지”가 아님 |
| `no-cache="Set-Cookie"` | RFC 9111 | 지정한 필드만 재사용 전 재검증 | CDN 쿠키 캐시 누출 방지 |
| `private` | RFC 9111 | 단일 사용자(브라우저)만 저장 | 저장 금지가 아님. 공유 캐시만 제외 |
| `public` | RFC 9111 | 공유 캐시에 저장 가능 | 사용자별 응답에 붙이면 사고 |
| `max-age=N` | RFC 9111 | 응답을 N초 동안 신선하게 유지 | 요청 지시어로도 쓰임(`max-age=0`) |
| `s-maxage=N` | RFC 9111 | **공유 캐시 전용** TTL, `max-age`보다 우선 | `proxy-revalidate` 의미를 포함 |
| `must-revalidate` | RFC 9111 | 만료 후 검증 실패 시 stale 사용 금지 | 오리진 불통이면 `504` |
| `immutable` | RFC 8246 | 신선 기간 동안 재검증 생략 | 해시 파일명 정적 애셋과만 씀 |
| `stale-while-revalidate=N` | RFC 5861 | 만료 후 N초 동안 stale 즉시 반환 + 백그라운드 검증 | 윈도우 안에 요청이 와야 트리거 |
| `stale-if-error=N` | RFC 5861 | 오리진 오류 시 N초까지 stale 반환 | 오류 응답을 캐시하는 것과 다름 |

`public`과 `private`은 “저장 가능 여부”가 아니라 **누가 저장해도 되는지**를 정합니다. `private`은 브라우저에는 캐시돼도 되고, CDN·프록시 같은 공유 캐시에는 남기지 말라는 뜻입니다. 반대로 `public`은 공유 캐시에 저장해도 좋다는 선언이라, 사용자별 응답에 붙이는 순간 1장의 장면이 됩니다.

`s-maxage`는 공유 캐시가 보는 TTL입니다. 브라우저는 `max-age`를, CDN은 `s-maxage`를 우선합니다. 예를 들어 `Cache-Control: max-age=0, s-maxage=600`은 “브라우저는 매번 검증하되, CDN은 10분 동안 그대로 서빙”이라는 뜻으로 API 응답에 자주 쓰는 조합입니다. RFC 9111은 `s-maxage`에 `proxy-revalidate`의 의미도 포함합니다.

`must-revalidate`는 만료 이후의 안전장치입니다. 신선한 동안은 평소대로 캐시를 쓰지만, 만료된 뒤 오리진에 닿지 못하면 캐시는 **stale을 주지 않고 `504 Gateway Timeout`**을 내야 합니다. 장애 중에 오래된 잔액·재고가 나가면 안 되는 응답에 씁니다. `stale-if-error`와는 정반대 방향의 지시어라 같은 응답에 함께 쓰면 신중해야 합니다.

### 1.3 RFC 5861 — 만료 후의 완충 지대

`max-age`가 지나면 평범한 캐시는 다음 요청을 오리진까지 보내 기다립니다. 그 사이 오리진이 잠깐 느리거나 죽으면 사용자는 그대로 대기·오류를 봅니다. RFC 5861은 만료 직후의 이 구간을 두 지시어로 메웁니다.

- **`stale-while-revalidate=N`** — 응답이 만료된 뒤 N초 안에 요청이 오면, 캐시는 **stale 응답을 즉시 반환하고 동시에 비동기로 재검증**합니다. 첫 요청자도 기다리지 않습니다. 단, 이 윈도우는 만료 시점에 자동으로 “미리 갱신”되는 것이 아니라, 윈도우 안에 실제 요청이 들어와야 재검증이 시작됩니다.
- **`stale-if-error=N`** — 오리진이 `500`·`502`·`503`·`504`를 주거나 연결이 실패하면, 만료 후 N초까지는 저장된 stale 응답으로 대신 답합니다.

둘 다 RFC 5861은 **Informational** 문서라 표준 트랙은 아니지만 브라우저·CDN·Nginx·Spring이 폭넓게 지원합니다. 예를 들어 `max-age=60, stale-while-revalidate=600, stale-if-error=86400`은 “60초는 신선하게, 그 뒤 10분은 즉시 stale + 뒤에서 갱신, 오리진 장애 시 하루까지 stale”이라는 뜻입니다.

```mermaid
flowchart TD
  A["요청 도착"] --> B{"캐시에 응답이<br/>있나?"}
  B -->|"없음"| O["오리진 요청<br/>MISS"]
  B -->|"있음"| C{"신선한가?<br/>Age < max-age"}
  C -->|"예"| H["캐시에서 즉시 응답<br/>HIT"]
  C -->|"아니오"| D{"stale-while-revalidate<br/>윈도우 안인가?"}
  D -->|"예"| S["stale 즉시 응답<br/>백그라운드에서 재검증"]
  D -->|"아니오"| E["조건부 요청으로 재검증"]
  E -->|"304"| F["저장본 재사용<br/>Age 초기화"]
  E -->|"200"| G["새 응답으로 교체"]
  E -->|"오리진 오류"| I{"stale-if-error<br/>윈도우 안인가?"}
  I -->|"예"| J["stale로 대응"]
  I -->|"아니오 · must-revalidate"| K["504 Gateway Timeout"]
```

## 2. 조건부 요청과 ETag / Last-Modified

### 2.1 304는 “바뀐 게 없다”는 짧은 대답이다

캐시된 응답이 만료됐을 때 오리진에 “지금 가진 버전이 아직 유효한가?”를 묻는 요청이 **조건부 요청**입니다. 검증자는 두 가지입니다.

- **`ETag`** — 표현(representation)의 버전 표식. 요청에서는 `If-None-Match`로 보냅니다.
- **`Last-Modified`** — 마지막 수정 시각. 요청에서는 `If-Modified-Since`로 보냅니다.

둘 다 응답에 있으면 **`ETag`가 우선**합니다. RFC 9110은 요청에 `If-None-Match`가 있으면 `If-Modified-Since`를 무시하라고 규정합니다. 시각은 초 단위라 같은 초에 두 번 바뀐 파일을 구분하지 못하는데, `ETag`는 내용·버전을 그대로 반영할 수 있기 때문입니다.

같은 메커니즘이 안전하지 않은 메서드에서는 **쓰기 충돌 검사**가 됩니다.

| 요청 헤더 | 메서드 | 조건 불일치 시 응답 | 용도 |
|---|---|---|---|
| `If-None-Match` | GET·HEAD | `304 Not Modified` | 캐시 재검증 |
| `If-None-Match` | PUT·PATCH | `412 Precondition Failed` | “없을 때만 생성” 등 |
| `If-Match` | PUT·PATCH·DELETE | `412 Precondition Failed` | 낙관적 동시성 제어 |
| `If-Unmodified-Since` | PUT·PATCH·DELETE | `412 Precondition Failed` | 시각 기반 동시성 제어 |
| `If-Range` | GET(범위) | 불일치 시 `200` 전체 응답 | 이어받기 범위 검증 |

`If-Match`에 “아직 이 버전일 때만 수정해라”를 적어 두면, 두 번째 요청자는 `412`를 받고 최신본을 다시 읽은 뒤 재시도합니다. JPA의 `@Version`과 같은 역할을 HTTP 계층에서 하는 셈입니다.

```mermaid
sequenceDiagram
    participant C as 클라이언트
    participant CDN as CDN 캐시
    participant O as 오리진
    C->>CDN: GET /books/7 (If-None-Match: v7)
    CDN->>O: 조건부 GET (If-None-Match: v7)
    O-->>CDN: 304 Not Modified (ETag: v7, Cache-Control: max-age=60)
    CDN-->>C: 304 Not Modified (본문 없음)
    Note over C,CDN: 내용이 바뀐 경우 오리진은 200과 새 ETag v8을 준다
```

### 2.2 Strong ETag과 Weak ETag — 압축이 만드는 불일치

`ETag`는 두 종류가 있습니다.

- **Strong** — `"v7"`처럼 따옴표만 쓴 값. 바이트 단위로 완전히 같은 표현을 뜻합니다.
- **Weak** — `W/"v7"`처럼 `W/`가 붙은 값. 의미는 같지만 바이트까지 같지는 않을 수 있다는 뜻입니다.

비교 규칙이 다릅니다. `If-None-Match`(캐시 재검증)는 **Weak 비교**를 허용하지만, `If-Match`와 `If-Range`는 **Strong 비교만** 일치로 봅니다(RFC 9110). 바이트 정확성이 필요한 범위 요청에서 weak ETag를 쓰면 `If-Range`가 절대 일치하지 않아 매번 전체를 다시 받습니다.

실무에서 Strong ETag가 깨지는 대표 지점이 **gzip·Brotli 압축**입니다. 오리진이 `"abc123"`이라는 Strong ETag를 보내고 중간 프록시나 Nginx가 응답을 gzip으로 다시 압축하면, 같은 URL이라도 클라이언트가 받는 바이트는 전혀 다릅니다. 그래서 압축하는 쪽은 ETag를 **Weak로 강등**(`W/"abc123"`)하거나 인코딩별로 다른 값(`"abc123-gzip"`)을 붙입니다. RFC 9110도 내용 코딩이 다르면 다른 표현으로 보고 검증자가 달라야 한다고 봅니다.

증상은 이렇게 나타납니다.

- 재검증은 `W/"abc123"` ↔ 오리진 `"abc123"`의 Weak 비교로 통과해 `304`가 나온다. 평소 캐시는 잘 된다.
- `If-Range`로 파일 이어받기를 하면 Strong 비교가 실패해 항상 `200` 전체를 다시 받는다.
- 오리진과 CDN이 각각 다른 ETag를 만들면(예: 오리진은 코드 해시, CDN은 자체 변환) 검증이 매번 어긋나 `200` 풀 응답이 늘어난다.

정적 애셋은 ETag에 기대기보다 **내용 해시 파일명 + `immutable`**로 버전을 URL에 박는 편이 단순하고, API JSON은 압축을 거쳐도 일관되게 Weak ETag를 쓰거나 오리진에서 ETag를 하나만 만들도록 통일하는 편이 안전합니다.

## 3. Vary와 캐시 키 설계 — 캐시 포이즈닝 막기

### 3.1 `Vary`는 “같은 URL, 다른 응답”을 가르는 규칙이다

캐시는 보통 URL로 저장소를 찾습니다. 그런데 같은 URL이라도 요청 헤더에 따라 응답이 달라질 수 있습니다. 이때 응답의 **`Vary` 헤더에 지정된 요청 헤더 값들을 캐시 키에 추가**해 응답을 따로 저장해야 한다고 RFC 9111 §4.1이 규정합니다.

- `Vary: Accept-Encoding` — gzip과 br 응답을 따로 저장.
- `Vary: Origin` — CORS 응답이 오리진마다 다를 때.
- `Vary: *` — 어떤 요청과도 일치하지 않는다. **항상 캐시 미스**로 취급되어 캐시가 무의미해집니다.
- `Vary: User-Agent` — UA 문자열은 브라우저·버전·OS마다 수천 가지라 캐시 키가 폭발하고 히트율이 무너집니다.

확인해야 할 것만 넣고 나머지는 빼야 합니다. `Accept-Encoding`은 CDN이 압축을 직접 처리하는 경우가 많아 키에서 빼고 압축 정책으로 다루기도 합니다.

### 3.2 캐시 포이즈닝 — 키에 없는데 응답을 바꾸는 입력

캐시 포이즈닝은 **캐시 키에 들어가지 않은 요청 값이 응답 내용을 바꿀 때** 생깁니다. 공격자가 그 값을 조작해 자기 응답을 캐시에 심으면, 뒤따르는 정상 사용자에게 그 응답이 그대로 나갑니다.

대표적인 예가 CORS입니다. 서버가 `Origin` 요청 헤더를 그대로 되돌려 주는 경우를 봅시다.

```http
GET /api/me
Origin: https://evil.example
```

응답이 `Access-Control-Allow-Origin: https://evil.example`인데 `Vary: Origin`이 없으면, CDN은 이 응답을 URL 하나로만 저장합니다. 다음에 정상 오리진에서 온 요청이 같은 캐시를 맞으면 자기 오리진이 아닌 `evil.example`을 허용하는 헤더를 받게 됩니다. 반대로 `Vary: Origin`이 있으면 오리진별로 키가 갈려 안전합니다. CloudFront처럼 `Vary`가 아니라 **캐시 정책의 헤더 목록**이 키를 정하는 CDN에서는 정책에 `Origin` 헤더를 포함해야 같은 효과가 납니다.

같은 원리로 `X-Forwarded-Host`, `X-Forwarded-Proto`, `Accept-Language`, `Cookie`처럼 응답에 영향을 주는 헤더는 키에 넣거나, 아예 응답을 그 헤더에 의존하지 않게 고정해야 합니다.

### 3.3 인증 응답과 쿠키를 캐시하지 않기

RFC 9111 §3.5는 `Authorization` 헤더가 붙은 요청에 대해 공유 캐시가 저장 응답을 재사용하지 못하게 하되, 응답에 `must-revalidate`·`public`·`s-maxage`가 있을 때만 예외를 둡니다. 즉 “Authorization 요청은 기본적으로 공유 캐시에 안 남는다”가 기본값입니다. 그런데 CDN 설정에서 `Authorization`을 캐시 키에 넣지 않고 오리진으로 넘기면, CloudFront 문서가 경고하듯 **인증된 사용자와 익명 사용자에게 같은 캐시 응답이 갈 수 있습니다**. `Authorization`을 키에 넣거나, 인증이 필요한 경로는 캐시를 끄는 쪽이 안전합니다.

쿠키도 마찬가지입니다. CloudFront는 캐시 정책이 쿠키를 오리진으로 전달하도록 되어 있으면 **오리진이 보낸 `Set-Cookie`까지 응답과 함께 캐시하고, 이후 캐시 히트에서 모든 사용자에게 그 헤더를 보냅니다**. 앞서 본 장바구니 사고가 정확히 이 경로입니다. 해결책은 셋 중 하나입니다.

1. 사용자별 응답은 `Cache-Control: private, no-store`로 아예 캐시하지 않는다.
2. 쿠키를 오리진으로 넘겨야 한다면 응답에 `Cache-Control: no-cache="Set-Cookie"`를 붙인다.
3. 정적·공개 응답 경로에서는 쿠키 전달을 끈다.

| 응답 종류 | Cache-Control | 검증자 | 캐시 키·Vary | 공유 캐시 |
|---|---|---|---|---|
| 정적 애셋(해시 파일명) | `max-age=31536000, public, immutable` | 불필요 | URL | 저장 |
| HTML 문서 | `no-cache` 또는 `max-age=0, must-revalidate` | `ETag` | URL | 저장 후 매번 검증 |
| 공개 API | `max-age=0, s-maxage=600, stale-while-revalidate=600` | `ETag` | URL + `Origin` | 저장 |
| 사용자별 API | `private, no-store` | — | — | 저장 금지 |
| CORS 응답 | 위 정책에 추가로 | `ETag` | 정책에 `Origin` 포함 | 오리진별 분리 |

## 4. Nginx와 CloudFront 실무 설정과 함정

### 4.1 Nginx — `proxy_cache_lock`만 켜면 만료 순간에 뚫린다

Nginx 리버스 프록시 캐시에서 가장 많이 쓰는 조합은 다음 네 줄입니다.

```nginx
proxy_cache_path /var/cache/nginx levels=1:2 keys_zone=api_cache:100m
                 max_size=10g inactive=60m use_temp_path=off;

server {
    location /api/ {
        proxy_cache api_cache;
        proxy_cache_key "$scheme$proxy_host$request_uri$http_origin";
        proxy_cache_valid 200 301 302 10m;
        proxy_cache_valid 404 1m;

        proxy_cache_lock on;                 # 새 캐시 항목은 한 요청만 채운다 (기본 대기 5s)
        proxy_cache_use_stale updating error timeout http_500 http_502 http_503 http_504;
        proxy_cache_background_update on;    # stale을 먼저 주고 갱신은 백그라운드에서
        proxy_cache_revalidate on;           # 만료 항목은 If-None-Match / If-Modified-Since로

        add_header X-Cache-Status $upstream_cache_status always;
        proxy_pass http://app;
    }
}
```

각 지시어의 정확한 동작은 이렇습니다.

- **`proxy_cache_lock on`** — 같은 캐시 키로 **새 캐시 항목을 채울 때** 한 번에 한 요청만 오리진으로 보내고, 나머지는 캐시에 응답이 생길 때까지 기다립니다. 기다리는 상한은 `proxy_cache_lock_timeout`(기본 5초)이고, 그 시간이 지나면 요청을 오리진으로 보내되 **응답은 캐시하지 않습니다**(1.7.8부터). 오리진이 5초 안에 응답하지 않으면 대기하던 요청까지 줄줄이 오리진으로 나가므로 느린 오리진에서는 timeout과 lock_age(기본 5초)도 함께봐야 합니다.
- **함정** — `proxy_cache_lock`은 “새 캐시 요소를 만드는” 경우에만 듣습니다. **이미 있던 항목이 만료돼 다시 채우는 경우에는 동작하지 않습니다**(Nginx 개발자 Maxim Dounin이 nginx 티켓에서 확인). 그래서 `lock on`만 켜 두면 장애나 배포로 TTL이 동시에 끝나는 순간 대기하던 요청 모두가 오리진으로 몰리는 **만료 스탬피드**가 그대로 납니다.
- **`proxy_cache_use_stale updating`** — 그 항목을 누군가 갱신 중이면 다른 요청에 stale을 즉시 돌려줍니다. `error timeout http_50x`를 함께 적으면 오리진 오류·타임아웃 때도 stale로 답합니다.
- **`proxy_cache_background_update on`** — 갱신을 백그라운드 서브리퀘스트로 돌리고, **첫 요청자에게도 stale을 바로** 돌려줍니다. 이걸 켜려면 `use_stale updating`이 있어야 합니다(문서에 명시).
- **`proxy_cache_revalidate on`** — 만료된 항목을 갱신할 때 `If-Modified-Since`·`If-None-Match`를 붙여 보내, 바뀌지 않았으면 `304`만 받고 대역폭을 아낍니다.

네 지시어를 모두 켜야 “첫 요청자 대기 없음 + 오리진 동시 요청 1개 + 304 재검증”이 됩니다. Nginx 1.11.10부터는 응답 헤더의 `stale-while-revalidate`·`stale-if-error`도 직접 해석하지만, **지시어로 켠 설정이 헤더보다 우선**하므로 둘을 섞으면 의도와 다른 쪽이 이기게 됩니다. `$upstream_cache_status`로 `HIT`·`MISS`·`EXPIRED`·`STALE`·`UPDATING`·`REVALIDATED`를 지표로 뽑아 두면 어느 조합이 실제로 도는지 확인하기 좋습니다.

### 4.2 CloudFront — TTL 정책과 캐시 키가 헤더를 이긴다

CloudFront는 오리진의 `Cache-Control`을 읽어 TTL을 정하지만, **캐시 정책의 TTL 설정이 오리진 헤더를 덮어쓸 수 있습니다**. 공식 문서의 경고가 그대로 함정입니다.

> **Minimum TTL이 0보다 크면**, 오리진 헤더에 `Cache-Control: no-cache`, `no-store`, `private`가 있어도 CloudFront는 최소 그 시간만큼은 응답을 캐시합니다.

즉 “오리진에서 `no-store`로 막았으니 괜찮다”고 믿었는데 캐시 정책의 Min TTL이 1초라도 있으면 그 응답은 엣지에 남습니다. 반대로 Min·Default·Max TTL이 모두 0이면 CloudFront 캐싱이 꺼집니다.

`Vary` 관련 동작도 문서마다 다르게 오해하기 쉽습니다.

- 오리진이 `Vary: *`를 주고 **Minimum TTL이 0**이면, CloudFront는 객체를 캐시해 두되 매 요청을 오리진으로 보내 확인합니다. 이때 **`If-None-Match`·`If-Modified-Since` 같은 조건부 헤더를 붙이지 않아** 오리진이 매번 전체 응답을 돌려줍니다. 사실상 캐시가 없는 것과 같습니다.
- **쿠키를 오리진으로 전달(all 또는 일부 allowlist)하면 조건부 요청(`If-Modified-Since`·`If-None-Match`)이 지원되지 않습니다.** 쿠키별로 응답이 같아도 `304` 재검증이 안 되니 키만 늘고 대역폭은 못 줄입니다.
- 모든 헤더를 전달(`*`)하면 Min TTL을 0으로 강제해야 하므로 사실상 캐싱이 꺼집니다. 캐시 정책에 **꼭 필요한 헤더만** 넣으세요.

**Origin Shield**는 리전 에지 캐시들과 오리진 사이에 중앙 캐시 계층 하나를 두는 기능입니다. 리전마다 같은 객체를 오리진에 따로 물어보던 동시 미스를 한 곳에서 합쳐(요청 collapsing) 오리진 부하를 줄입니다. 전 세계에서 같은 URL이 자주 요청되고 오리진이 TTL마다 같은 내용을 다시 만드는 서비스라면 효과가 크지만, 추가 비용이 붙으므로 히트율과 오리진 비용을 보고 켭니다.

```mermaid
flowchart TD
  V["뷰어 요청"] --> E1["엣지 로케이션<br/>캐시 키와 TTL 확인"]
  E1 -->|"HIT"| V
  E1 -->|"MISS"| R["리전 엣지 캐시"]
  R -->|"HIT"| E1
  R -->|"MISS"| S["Origin Shield<br/>중앙 캐시 계층"]
  S -->|"HIT"| R
  S -->|"MISS · 조건부 GET"| O["오리진<br/>304 / 200"]
  O --> S
```

**무효화 vs 해시 파일명.** CloudFront는 경로 단위 무효화(`/index.html`, `/api/*`)를 지원하지만 반영까지 시간이 걸리고, 와일드카드 경로는 별도 비용이 붙습니다. 배포마다 무효화를 치는 대신 **정적 파일 이름에 내용 해시를 박고**(`app.9f2c1a.js`) HTML만 짧게 캐시하면, 새 배포는 새 URL을 만들 뿐 무효화가 필요 없습니다. 무효화가 정말 필요한 건 해시를 못 붙이는 `index.html`이나 설정 파일처럼 이름이 고정된 소수입니다.

## 5. Spring Boot / Spring MVC 실무

### 5.1 컨트롤러 — `CacheControl` 빌더와 `eTag()`의 자동 304

Spring은 `Cache-Control` 헤더를 문자열로 붙이지 않고 **`CacheControl` 빌더**로 만듭니다. `staleWhileRevalidate`·`staleIfError`는 Framework 5.2, `immutable`은 6.0.5부터 있습니다.

```java
CacheControl cc = CacheControl.maxAge(5, TimeUnit.MINUTES)   // max-age=300
        .sMaxAge(1, TimeUnit.HOURS)                          // s-maxage=3600
        .staleWhileRevalidate(10, TimeUnit.MINUTES)          // 600
        .staleIfError(1, TimeUnit.DAYS)
        .cachePublic();
// Cache-Control: max-age=300, s-maxage=3600,
//                stale-while-revalidate=600, stale-if-error=86400, public
```

컨트롤러에서 `ResponseEntity`에 `cacheControl`과 `eTag`를 함께 실으면, **`HttpEntityMethodProcessor`가 GET·HEAD 응답에서 `If-None-Match`를 자동으로 비교해 `304`로 바꿔 줍니다**. 같은 코드가 조건부 쓰기에서는 `412`로 답합니다.

```java
@GetMapping("/books/{id}")
public ResponseEntity<Book> showBook(@PathVariable Long id) {
    Book book = bookService.find(id);
    return ResponseEntity.ok()
            .cacheControl(CacheControl.maxAge(30, TimeUnit.DAYS).cachePublic())
            .eTag(book.version())          // String 또는 long 버전
            .body(book);
}

@PutMapping("/books/{id}")
public ResponseEntity<Void> updateBook(@PathVariable Long id,
                                       @RequestBody Book body,
                                       ServletWebRequest request) {
    Book current = bookService.find(id);
    if (request.checkNotModified(current.version())) {
        return null;                       // If-Match 불일치 → 412 Precondition Failed
    }
    String next = bookService.update(id, body);
    return ResponseEntity.noContent().eTag(next).build();
}
```

주의할 점이 있습니다. `ResponseEntity.eTag()`의 자동 검사는 **GET·HEAD에서만** 동작합니다. `PUT`·`PATCH`·`DELETE`에서 `If-Match`·`If-Unmodified-Since`를 검사해 `412`를 내려면 컨트롤러 안에서 **`ServletWebRequest.checkNotModified(etag, lastModified)`**를 직접 호출해야 합니다. 이 메서드는 안전한 메서드에는 `304`, 안전하지 않은 메서드에는 `412`를 세팅하고 `true`를 돌려줍니다. 아울러 `eTag()` 자동 경로는 응답 본문을 다 만든 뒤에 비교하므로, 본문 생성이 비싼 API라면 `checkNotModified`를 앞단에 두어 계산 자체를 건너뛰는 편이 낫습니다.

### 5.2 정적 리소스 — 해시 URL + 1년 `immutable`

정적 리소스는 `WebMvcConfigurer.addResourceHandlers`에서 `VersionResourceResolver`와 캐시 정책을 함께 겁니다.

```java
@Configuration
class WebConfig implements WebMvcConfigurer {

    @Override
    public void addResourceHandlers(ResourceHandlerRegistry registry) {
        registry.addResourceHandler("/assets/**")
                .addResourceLocations("classpath:/static/assets/")
                .setCacheControl(CacheControl.maxAge(365, TimeUnit.DAYS)
                        .cachePublic()
                        .immutable())
                .resourceChain(true)
                .addResolver(new VersionResourceResolver()
                        .addContentVersionStrategy("/**"));
    }
}
```

`ContentVersionStrategy`는 파일 내용의 MD5 해시를 URL에 붙입니다(`app-3f9a1c.js`). 내용이 바뀌면 URL이 바뀌므로 브라우저는 새 파일을 받고, 기존 URL은 1년 동안 `immutable`로 재검증 없이 씁니다. 같은 설정을 프로퍼티로도 쓸 수 있습니다.

```properties
spring.web.resources.chain.strategy.content.enabled=true
spring.web.resources.chain.strategy.content.paths=/**
spring.web.resources.cache.cachecontrol.max-age=365d
spring.web.resources.cache.cachecontrol.cache-public=true
spring.web.resources.cache.cachecontrol.immutable=true
```

`immutable`의 효과는 새로고침(F5)에서 드러납니다. RFC 8246이 나오기 전에는 브라우저가 새로고침 때마다 캐시된 애셋에 조건부 요청을 보냈는데, `immutable`이 있으면 신선 기간 동안 그마저도 생략합니다. 단, **해시가 붙은 파일에만** 쓰세요. `index.html`이나 `favicon.ico`처럼 이름이 고정된 파일에 `immutable`을 걸면 새 배포가 사용자에게 영영 닿지 않습니다. HTML은 `Cache-Control: no-cache`(또는 짧은 `max-age`) + `ETag`로 두고 매번 재검증하게 합니다.

### 5.3 `ShallowEtagHeaderFilter` — 대역폭은 아끼고 CPU는 못 아낀다

컨트롤러마다 ETag를 계산하기 어렵다면 `ShallowEtagHeaderFilter`를 등록할 수 있습니다. 이 필터는 응답 바디를 버퍼에 모아 **MD5 해시로 ETag를 만들고**, `If-None-Match`와 같으면 `304`로 바꿔 본문을 보내지 않습니다.

```java
@Bean
FilterRegistrationBean<ShallowEtagHeaderFilter> shallowEtag() {
    var registration = new FilterRegistrationBean<>(new ShallowEtagHeaderFilter());
    registration.setDispatcherTypes(DispatcherType.REQUEST, DispatcherType.ASYNC);
    return registration;
}
```

알아 둘 한계가 네 가지 있습니다.

- **서버 비용은 줄지 않습니다.** 응답(뷰 렌더링·직렬화)은 매번 끝까지 만들고 나서 본문만 안 보냅니다. 필터 javadoc도 “saves bandwidth, not server performance”라고 못 박습니다.
- **`no-store` 응답은 제외**됩니다(2xx, GET, 미커밋 응답이 대상). `If-Match`·`If-Unmodified-Since`와 안전하지 않은 메서드는 이 필터의 범위 밖이라 `ServletWebRequest.checkNotModified`를 써야 합니다.
- **비동기 요청**은 `DispatcherType.ASYNC`까지 필터가 매핑돼야 마지막 비동기 디스패치에서 ETag를 만들 수 있습니다. Spring Boot에서 `FilterRegistrationBean`으로 직접 등록하면 기본이 `REQUEST`뿐이라 위처럼 `ASYNC`를 넣어야 합니다.
- **스트리밍 응답**(SSE, 파일 다운로드)은 바디 전체를 버퍼링하면 안 되므로, 응답을 쓰기 전에 `ShallowEtagHeaderFilter.disableContentCaching(request)`를 호출해 우회합니다.

### 5.4 배포와 무효화 전략

```mermaid
flowchart TD
  A["새 버전 배포"] --> B{"파일 이름이<br/>바뀌는가?"}
  B -->|"해시 파일명 JS · CSS · 이미지"| C["새 URL 생성<br/>max-age 1년 immutable"]
  B -->|"고정 이름<br/>index.html · 설정 파일"| D{"캐시 정책"}
  D -->|"no-cache + ETag"| E["매번 조건부 요청<br/>바뀌면 200 · 아니면 304"]
  D -->|"긴 TTL"| F["경로 무효화 필요<br/>반영 지연 · 비용"]
  C --> G["무효화 없이 즉시 반영"]
  E --> G
```

정적 애셋은 5.2처럼 이름을 바꿔 무효화 없이 배포하고, HTML은 `no-cache` + `ETag`, API는 `s-maxage` + `stale-while-revalidate` + `ETag`를 기본으로 둡니다. 오류 응답은 캐시하면 안 되니 [RFC 9457 Problem Details 오류 응답](/posts/spring-boot-error-handling-problem-details/)에는 `Cache-Control: no-store`를 붙이는 편이 안전합니다. 실시간 푸시처럼 캐시 자체가 성립하지 않는 경로는 [SSE vs WebSocket 실무 설계](/posts/sse-vs-websocket-realtime-design/)에서 다룬 버퍼링·타임아웃 설정과 함께 봐야 하고, 트래픽 제한 헤더와 함께 쓰는 방법은 [API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/)에 정리해 두었습니다. 로그인 후 BFF 쿠키처럼 캐시와 쿠키가 부딪히는 설계는 [OAuth 2.0·OIDC PKCE와 BFF](/posts/oauth2-oidc-pkce-bff-design/)가 이어집니다.

## 6. 마무리 — 계층별 체크리스트

- **지시어** — `no-cache`는 “매번 재검증”, `no-store`만 “저장 금지”. `public`은 사용자별 응답에 붙이지 않는다.
- **만료 후** — `stale-while-revalidate`·`stale-if-error`로 만료 직후의 스파이크와 장애를 흡수한다. 안전이 최우선이면 `must-revalidate`.
- **검증자** — `ETag`를 응답에 넣고, 압축을 거치면 Weak ETag가 되는 점을 받아들인다. `If-Match`·`If-Range`가 필요하면 Strong을 유지한다.
- **캐시 키** — 응답을 바꾸는 헤더만 `Vary` 또는 CDN 캐시 정책에 넣는다. `Vary: *`·`Vary: User-Agent`는 금지.
- **인증·쿠키** — `Authorization`이 키에 없으면 인증 응답을 공유 캐시에 두지 않는다. 쿠키 전달 시 `Set-Cookie` 캐시를 막는다(`no-cache="Set-Cookie"` 또는 쿠키 전달 끄기).
- **Nginx** — `proxy_cache_lock on` + `proxy_cache_use_stale updating` + `proxy_cache_background_update on` + `proxy_cache_revalidate on` 네 개를 같이 켠다.
- **CloudFront** — Min TTL > 0이면 `no-store`도 캐시된다. 쿠키 전달 시 조건부 요청이 꺼진다. Origin Shield로 동시 미스를 합치고, 해시 파일명으로 무효화를 없앤다.
- **Spring** — `ResponseEntity.cacheControl(...).eTag(...)`로 304를 자동화하고, 조건부 쓰기는 `ServletWebRequest.checkNotModified`로 412를 낸다. 정적 리소스는 `VersionResourceResolver` + `immutable`.
