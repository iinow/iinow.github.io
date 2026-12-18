---
layout: post
title: "REST API 버전 관리와 하위 호환성 실무 설계 — URI·헤더 전략, RFC 9745 Deprecation, Spring Boot 4까지"
summary: "REST API 버전 관리 실무 설계. 깨지는 변경과 안전한 변경의 기준, Expand-Contract, URI·헤더·쿼리·미디어타입 4전략 비교, Spring Framework 7의 네이티브 버저닝, RFC 9745 Deprecation·RFC 8594 Sunset 운영까지."
image: /img/og/api-versioning-backward-compatibility-design.png
image_alt: "REST API 버전 관리와 하위 호환성 실무 설계 — URI·헤더 전략, RFC 9745 Deprecation, Spring Boot 4까지"
category: 개발
lang: ko
ref: api-versioning-backward-compatibility-design
---

<dl class="facts">
  <div><dt>Deprecation RFC</dt><dd>9745</dd></div>
  <div><dt>Sunset RFC</dt><dd>8594</dd></div>
  <div><dt>Spring Framework</dt><dd>7.0</dd></div>
  <div><dt>미지원 버전 응답</dt><dd>400</dd></div>
</dl>

## "v1 응답에서 필드 이름 하나만 바꿨는데 앱이 죽었습니다"

금요일 저녁 배포였습니다. `GET /api/orders/{id}` 응답에서 `totalAmount`를 `amount`로 줄이고, `status` 값을 `PAID`에서 소문자 `paid`로 바꾸고, `POST /api/orders`에는 통화를 나타내는 필수 필드 `currency`를 새로 넣었습니다. 같은 날 함께 배포한 웹 프론트엔드는 아무 문제가 없었습니다.

주말 동안 장애가 세 군데에서 터졌습니다.

- **모바일 앱 1.4.2** — 앱스토어 심사와 사용자 업데이트까지 두 주가 걸려 이미 배포된 버전이 그대로였습니다. `totalAmount`가 없어 주문 내역 화면의 합계가 0원으로 표시됐습니다.
- **파트너사 정산 배치** — 매일 새벽 `status == "PAID"`로 거른 목록이 비어 버렸습니다. 서버는 200을 돌려줬고, 클라이언트만 조용히 깨졌습니다.
- **사내 다른 팀의 클라이언트** — `currency`를 보내지 않아 주문 생성이 400으로 막히기 시작했습니다.

셋 다 "서버 버그"가 아니라 **계약을 깨뜨린 변경**이었습니다. 그리고 문제는 하나로 모입니다. 응답 스키마를 바꾸는 일은 쉬운데, 그 변경이 **이미 밖에 나가 있는 코드**에 어떤 영향을 주는지 확인하는 절차와, 변경을 전달할 수단(버전과 폐기 정보)이 없었던 것입니다.

이 글은 그 지점을 정리합니다. ① 무엇이 깨지는 변경이고 무엇이 안전한 변경인지(그리고 OpenAPI diff로는 안 잡히는 것), ② URI·헤더·쿼리·미디어 타입 네 가지 버저닝 전략의 실제 트레이드오프, ③ Spring Framework 7 / Spring Boot 4에 들어온 네이티브 API 버저닝, ④ RFC 9745 `Deprecation`·RFC 8594 `Sunset` 헤더로 버전을 끝내는 수명주기까지입니다. 응답 캐싱과의 상호작용은 [HTTP 캐싱과 CDN 실무 설계](/posts/http-caching-cdn-design/), 에러 응답 형식은 [Spring Boot 예외 처리와 RFC 9457 Problem Details](/posts/spring-boot-error-handling-problem-details/)와 이어집니다.

## 1. 하위 호환성의 기준 — 무엇이 깨지는 변경인가

### 1.1 하위 호환성은 "가산적 변경"이다

하위 호환성의 정의는 간단합니다. **새 서버가 기존 클라이언트의 요청을 그대로 받아들이고, 기존 클라이언트가 기대하는 응답을 그대로 돌려준다.** 여기서 핵심은 "기존 클라이언트가 무엇을 기대하는가"가 스키마가 아니라 **클라이언트 코드**에 달려 있다는 점입니다.

GitHub REST API 문서는 이 경계를 breaking change와 additive change로 나눠 명시합니다. breaking에는 작업 제거, 파라미터·응답 필드 제거와 이름 변경, 새 필수 파라미터 추가, 선택 파라미터를 필수로 변경, 타입 변경, enum 값 제거, 기존 파라미터에 새 유효성 규칙 추가, 인증·인가 요구 변경이 들어갑니다. 반대로 작업 추가, 선택 파라미터 추가, 선택 요청 헤더 추가, 응답 필드·헤더 추가, enum 값 추가는 모든 지원 버전에 공통으로 들어가는 additive 변경입니다.

클라이언트 쪽에서 이걸 버텨 내는 태도가 **Tolerant Reader**(관대한 읽기)입니다. 자기 필드만 읽고, 모르는 필드는 무시하고, 모르는 enum 값이 와도 죽지 않고 기본 분기로 처리합니다. 서버의 **가산적 변경**과 클라이언트의 **관대한 읽기**가 맞물릴 때 비로소 버전을 덜 만들 수 있습니다. 같은 이유로 gRPC가 필드 번호와 `reserved`로 호환성 규칙을 강제하는 것과 비교하면 재미있습니다 — [gRPC 실무 설계](/posts/grpc-production-design/)에서 정리했듯 Protobuf는 스키마에서 호환성을 컴파일 타임에 잡아 주지만, JSON 기반 REST API는 그런 강제 장치가 없어 사람과 자동화가 대신 봐야 합니다.

### 1.2 깨지는 변경과 안전한 변경

실무에서 판정이 갈리는 변경을 표로 정리하면 이렇습니다.

| 변경 | 판정 | 왜인가 |
|---|---|---|
| 요청에 선택 필드 추가 | 안전 | 안 보내는 클라이언트는 기본값으로 그대로 동작 |
| 응답에 새 필드 추가 | 조건부 안전 | 클라이언트가 모르는 필드를 무시해야 함 |
| 새 엔드포인트 추가 | 안전 | 기존 경로와 동작에 영향 없음 |
| enum 입력 값 추가 | 안전 | 기존 값의 의미는 그대로 |
| enum 응답 값 추가 | 조건부 | 클라이언트가 모르는 값을 처리 못 하면 깨짐 |
| 필수 요청 필드 추가 | 깨짐 | 이전에 통과하던 요청이 400 |
| 필드 삭제·이름·타입 변경 | 깨짐 | 역직렬화 실패 또는 값의 의미 변경 |
| 메서드·경로·상태 코드 변경 | 깨짐 | 라우팅·분기 로직이 어긋남 |
| 유효성 검사 강화(범위 축소·패턴) | 깨짐 | 이전에 유효했던 요청이 거절됨 |
| 응답 구조 중첩 변경 | 깨짐 | 아래 경로가 바뀌어 읽히지 않음 |
| 인증·권한 요구 강화 | 깨짐 | 이전에 되던 호출이 401·403 |

### 1.3 "조건부"가 실제로 조건부인 이유

표에서 조건부로 적은 항목은 서버만 봐서는 판정할 수 없습니다. 클라이언트 구현을 알아야 합니다.

**응답 새 필드 추가와 Jackson 3.** Spring Boot 4는 Jackson 3를 기본으로 쓰고, Jackson 3는 `FAIL_ON_UNKNOWN_PROPERTIES`가 기본으로 꺼져 있어 모르는 응답 필드를 무시합니다. 그래서 Boot 4로 만든 서버에 Boot 4 클라이언트가 붙는 경우 새 필드 추가는 대체로 안전합니다. 다만 Boot 4의 `spring.jackson.use-jackson2-defaults=true`에서 이 기능이 다시 켜지는 문제가 있었고(spring-boot #49951), 이는 4.0.5 이후 수정됐습니다. 다른 스택은 기본값이 제각각입니다 — 대부분의 동적 언어 클라이언트는 모르는 필드를 무시하지만, 엄격한 스키마 검증(예: "추가 필드 금지" 모드)을 켠 클라이언트는 그 순간부터 400·예외를 냅니다.

**enum 응답 확장.** 요청 enum에 새 값을 더하는 건 안전하지만, 응답에 새 enum 값을 더하는 건 그 값을 아는 클라이언트만 안전합니다. `switch (status) { case PAID -> ...; case ... }`에 기본 분기가 없으면 그 값이 나오는 순간 오류입니다.

**숫자와 null의 함정.** 32비트 정수였던 `id`를 64비트 JSON number로 바꾸면 JavaScript 클라이언트에서 `2^53 - 1`을 넘는 값이 조용히 반올림됩니다. 이전에는 항상 값이 있던 필드를 이제 가끔 `null`로 보내거나 아예 빼면, null 검사를 안 하던 클라이언트가 터집니다. 필드 타입을 문자열 `"1000"`에서 숫자 `1000`으로 바꾸는 것도 깨지는 변경입니다.

**스키마 밖의 동작 변경.** OpenAPI diff 도구는 스키마의 변화를 잡지만, **정렬 순서 변경, 기본 페이지 크기 변경, 반올림 규칙, 시간대(UTC→KST), 에러 코드 문자열, 멱등성 의미**의 변경은 잡지 못합니다. 이런 변경은 문서와 릴리스 노트, 계약 테스트가 유일한 방어선입니다. [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)에서 다룬 재시도 의미가 바뀌는 것도 여기에 속합니다.

### 1.4 Expand-Contract — 호환성을 유지하며 바꾸는 4단계

깨지는 변경을 "한 번에" 할 수 없다면, 변경을 여러 배포에 나눠 **잠시 두 버전이 공존하게** 만듭니다. [무중단 스키마 마이그레이션](/posts/zero-downtime-schema-migration/)에서 컬럼 이름을 바꿀 때 쓰는 Expand-Contract와 같은 패턴입니다.

```mermaid
flowchart TD
  S1["1. Expand — 새 필드·새 엔드포인트 추가<br/>기존 응답은 그대로"] --> S2["2. Dual Write — 읽기·쓰기 모두<br/>두 형태를 함께 기록"]
  S2 --> S3["3. Migrate — 클라이언트 전환<br/>구버전 호출량 0 확인"]
  S3 --> S4["4. Contract — 구버전 필드·엔드포인트 제거<br/>Deprecation 유예 기간 이후"]
```

1. **Expand** — 새 필드 `amount`를 추가하고, 기존 `totalAmount`도 계속 내려줍니다. 요청에 새 필드가 오면 받아들이되, 없어도 동작하게 합니다.
2. **Dual Write** — 새 쓰기 경로가 들어오면 둘 다 기록하거나 한쪽에서 파생시켜 두 값이 같은 의미를 유지하게 합니다. 이 단계에서 백필이 필요하면 배치나 읽기 시점 변환으로 채웁니다.
3. **Migrate** — 클라이언트를 새 필드로 옮깁니다. 서버는 두 형태를 모두 제공하므로 클라이언트 배포 순서가 자유로워집니다. 호출량 지표로 구버전 사용이 0에 가까워졌는지 확인합니다.
4. **Contract** — 충분한 유예 기간 뒤 구버전 필드를 제거합니다. 이때 비로소 breaking 변경이 완성되지만, 남은 클라이언트가 없으므로 아무도 깨지지 않습니다.

**자동 검증 두 가지.** 첫째, CI에서 OpenAPI 스펙 두 벌을 비교해 breaking 변경을 표시하는 것입니다. 블로그의 [온라인 OpenAPI Diff 도구](/online/openapi-diff/)로 스펙 두 개를 붙여 넣으면 엔드포인트별로 breaking/안전한 변경을 표시해 주므로, PR 단계에서 "이 변경은 v1을 깨뜨린다"를 기계적으로 걸러낼 수 있습니다. 둘째, 소비자 주도 계약 테스트(Consumer-Driven Contract Test, 예: Pact)로 클라이언트가 실제로 기대하는 필드와 상태 코드를 계약으로 고정하는 것입니다. [Spring Boot 테스트 실무 전략](/posts/spring-boot-testing-strategy/)에서 본 것처럼 이런 테스트는 컨텍스트를 공유하도록 가볍게 구성하는 게 핵심입니다.

## 2. 네 가지 버저닝 전략

API 버저닝에는 "가장 좋은 방법"이 없습니다. Spring 팀도 기능을 소개하면서 "Roy Fielding은 버저닝을 권하지 않는다"는 입장까지 함께 언급합니다. 결국 **버전을 어디에 싣고, 그것이 캐시·라우팅·로깅·개발자 경험에 어떤 비용을 남기는지**로 고르는 문제입니다.

### 2.1 URI 경로 — `/api/v1/orders`

가장 흔한 방식입니다. 버전이 URL의 일부이므로 브라우저 주소창, 로그, CDN 캐시 키, API 게이트웨이 라우팅 규칙이 모두 저절로 버전별로 갈립니다. `/api/v1/*`을 옛 서비스로, `/api/v2/*`를 새 서비스로 보내는 게이트웨이 라우팅도 자연스럽습니다([Kubernetes Gateway API 실무 설계](/posts/kubernetes-gateway-api-design/)의 경로 매칭이 그 예입니다).

- 장점: 이해하기 쉽고, 테스트·디버깅이 간단하고, 캐시·라우팅·모니터링이 공짜로 버전을 구분합니다.
- 단점: "URI는 자원의 불변 식별자"라는 REST 원칙에 어긋나고, 경로가 버전마다 중복되며, 버전 전환마다 문서 구조가 늘어납니다. 버전을 경로에 넣으면 같은 자원이 서로 다른 URI를 갖게 되어 링크·북마크·권한 규칙도 버전별로 관리해야 합니다.

### 2.2 요청 헤더 — `API-Version: 1.0`

URI를 깨끗하게 두고 버전을 헤더로 분리합니다. Spring Framework 7 문서의 기본 예제도 `API-Version` 헤더입니다. 게이트웨이나 서비스 메시에서 헤더를 일괄 주입하기 좋습니다.

- 장점: 경로가 자원만 가리키고, 같은 엔드포인트에 버전별 핸들러를 나란히 둘 수 있습니다.
- 단점: 브라우저 주소창이나 curl로 간단히 시험하기 번거롭습니다. **캐시에서 가장 위험합니다.** 같은 URL에 버전마다 다른 응답이 생기므로 `Vary: API-Version`을 반드시 붙여야 하고, CDN·프록시가 이 헤더를 캐시 키로 포함하도록 설정해야 합니다. 빠뜨리면 v2 클라이언트가 v1 캐시를 받습니다([HTTP 캐싱과 CDN 실무 설계](/posts/http-caching-cdn-design/)의 `Vary` 절). 브라우저에서는 커스텀 요청 헤더가 CORS 프리플라이트를 유발하므로 `Access-Control-Allow-Headers`에 `API-Version`이 들어가야 합니다.

### 2.3 쿼리 파라미터 — `?version=1.0`

주소 줄에 그대로 보이므로 시험과 공유가 가장 쉽습니다. 내부 도구나 사람이 직접 호출하는 관리 API에 잘 맞습니다.

- 장점: 브라우저·curl에서 즉시 시험할 수 있고, 로그에도 버전이 그대로 남습니다.
- 단점: 캐시 키가 쿼리스트링을 포함하므로 버전별로 캐시가 갈리고 무관한 파라미터와 섞입니다. 선택 파라미터라 "안 보내면 무슨 버전인가"가 모호해지고, 라우팅 규칙이 앞단 장비 설정과 코드로 흩어집니다.

### 2.4 미디어 타입 파라미터 — `Accept: application/json;version=1.0`

콘텐츠 협상(CORS·`Accept` 헤더)에 버전을 싣는 REST 원칙에 가장 충실한 방식입니다. `application/vnd.example.v1+json` 같은 벤더 미디어 타입도 같은 계열입니다. Spring Framework 7은 `useMediaTypeParameter(MediaType.APPLICATION_JSON, "version")`으로 지원합니다.

- 장점: 같은 URL로 표현 형식과 버전을 함께 협상하고, `Vary: Accept`에 이미 포함되는 헤더라 캐시 규칙과 잘 맞습니다.
- 단점: 설정과 디버깅이 가장 복잡하고, 브라우저·모니터링 도구·게이트웨이가 미디어 타입 파라미터를 제대로 표시하거나 라우팅에 쓰지 못하는 경우가 많습니다. `Accept` 헤더를 쓰는 클라이언트 라이브러리마다 기본값이 달라 오작동하기도 합니다.

### 2.5 한눈에 비교

| 전략 | 장점 | 단점 |
|---|---|---|
| 경로 `/api/v1/orders` | 캐시·라우팅·로그가 자연스러움 | URI 불변성 위반, 경로·문서 중복 |
| 헤더 `API-Version: 1.0` | URI가 깔끔, 앞단에서 일괄 주입 쉬움 | 브라우저·curl 시험 번거로움, `Vary` 누락 시 캐시 사고, CORS 프리플라이트 |
| 쿼리 `?version=1.0` | 시험·공유가 가장 쉬움, 로그에 버전 노출 | 캐시 키 오염, 선택 파라미터 혼동, 라우팅 규칙 분산 |
| 미디어 타입 `application/json;version=1.0` | 콘텐츠 협상에 충실, `Vary: Accept`와 정렬 | 설정·디버깅 복잡, 도구 호환성 낮음 |

### 2.6 버전 형식 — SemVer와 날짜 기반

전략만큼 중요한 것이 **버전에 어떤 숫자(또는 날짜)를 붙이는가**입니다.

- **시맨틱 버저닝** — `1.0`, `1.2.3`. 대체로 major만 공개하고 minor는 호환 가능한 추가에 씁니다. Spring의 기본 파서 `SemanticApiVersionParser`는 major·minor·patch를 정수로 파싱하고 없는 자리는 0으로 채웁니다. 그래서 `1`과 `1.0`은 같은 버전으로 비교됩니다. 패치 버전은 보통 API 계약에 드러내지 않습니다.
- **날짜 기반** — GitHub REST API는 `X-GitHub-Api-Version: 2026-03-10`처럼 버전을 릴리스 날짜로 붙이고, 헤더를 안 보내면 기본 버전(`2022-11-28`)을 씁니다. 새 버전이 나오면 이전 버전은 최소 24개월 더 지원하고, 지원이 끝난 버전을 요청하면 `410 Gone`을 돌려줍니다. Stripe도 `Stripe-Version` 헤더에 `2026-12-16.endive` 같은 날짜 기반 버전을 씁니다. 변경이 잦고 작은 조직이라면 날짜가 "언제 바뀐 것인지"를 추적하기 쉽습니다. 다만 날짜 문자열은 기본 파서가 순서 비교를 못 하므로 커스텀 파서가 필요합니다.

### 2.7 전략 선택 기준

```mermaid
flowchart TD
  Q1{"조직 밖 소비자가<br/>있는 API인가?"} -->|"예 · 공개 API"| A["URI 경로 버저닝<br/>/api/v1/orders"]
  Q1 -->|"아니오 · 내부 서비스"| Q2{"CDN·프록시 캐시를<br/>버전별로 나누는가?"}
  Q2 -->|"예"| B["URI 경로 또는<br/>Vary: API-Version"]
  Q2 -->|"아니오"| Q3{"Accept 협상을<br/>이미 쓰는가?"}
  Q3 -->|"예"| C["미디어 타입 파라미터<br/>application/json;version=1.0"]
  Q3 -->|"아니오"| D["요청 헤더<br/>API-Version: 1.0"]
```

어느 전략을 고르든 **하나만 고르고 전 계층에서 일관되게** 쓰는 게 중요합니다. 버저닝을 "필요할 때마다 그때그때" 붙이면 같은 API 안에 `/v1`, 헤더, 쿼리가 섞입니다.

## 3. Spring Framework 7 / Spring Boot 4 네이티브 API 버저닝

2025년 11월 13일에 GA된 Spring Framework 7.0과 11월 20일의 Spring Boot 4.0이 API 버저닝을 프레임워크 기능으로 들여왔습니다. 그전까지는 `@RequestMapping`에 `/v1`을 손으로 붙이거나 인터셉터를 직접 쓰는 게 보통이었는데, 이제 **버전 해석·파싱·검증·매핑·폐기 안내**가 하나의 전략 `ApiVersionStrategy`로 묶입니다. 이 기능은 MVC와 WebFlux, `RestClient`·`WebClient`·HTTP Interface 클라이언트, 테스트 클라이언트에까지 들어가 있습니다.

### 3.1 활성화 — 프로퍼티 또는 설정 클래스 중 하나

Boot 프로퍼티로 켜는 방법은 이렇습니다.

```properties
spring.mvc.apiversion.use.header=API-Version
spring.mvc.apiversion.supported=1.2,1.3,2.0
```

WebFlux라면 `spring.webflux.apiversion.*`가 같은 이름으로 있습니다. 주요 프로퍼티는 다음과 같습니다.

| 프로퍼티 | 하는 일 |
|---|---|
| `spring.mvc.apiversion.use.header` | 요청 헤더에서 버전 해석 |
| `spring.mvc.apiversion.use.path-segment` | 경로 N번째 세그먼트에서 버전 해석 |
| `spring.mvc.apiversion.use.query-parameter` | 쿼리 파라미터에서 버전 해석 |
| `spring.mvc.apiversion.use.media-type-parameter` | `Accept`/`Content-Type` 파라미터에서 해석 |
| `spring.mvc.apiversion.supported` | 지원 버전 목록 |
| `spring.mvc.apiversion.default` | 버전이 없을 때 쓸 기본 버전 |
| `spring.mvc.apiversion.required` | 버전 없는 요청을 거부할지 |
| `spring.mvc.apiversion.detect-supported` | 매핑에 선언된 버전을 자동으로 지원 버전에 넣을지(기본 `true`) |

같은 일을 Java 설정으로 하려면 `WebMvcConfigurer.configureApiVersioning(ApiVersionConfigurer)`를 재정의합니다.

```java
@Configuration
public class WebConfig implements WebMvcConfigurer {

    @Override
    public void configureApiVersioning(ApiVersionConfigurer configurer) {
        configurer.useRequestHeader("API-Version")
                  .addSupportedVersions("1.2", "1.3", "2.0");
    }
}
```

주의할 점은 **프로퍼티와 `configureApiVersioning`을 동시에 두지 않는 것**입니다. 공식 문서도 둘 중 하나만 쓰라고 안내합니다.

### 3.2 매핑 — `version` 속성과 기준 버전(baseline)

버저닝이 켜지면 `@RequestMapping` 계열 애노테이션에 `version` 속성이 생깁니다.

```java
@RestController
@RequestMapping("/orders")
public class OrderController {

    @GetMapping(path = "/{id}", version = "1.2+")
    OrderResponse getOrder(@PathVariable Long id) {
        // 1.2 이상의 모든 지원 버전에 대응하는 기준 버전 매핑
        ...
    }

    @GetMapping(path = "/{id}", version = "2.0")
    OrderResponseV2 getOrderV2(@PathVariable Long id) {
        // 2.0에서 응답 구조가 바뀐 엔드포인트만 새 메서드로 분리
        ...
    }
}
```

핵심은 `"1.2+"`라는 **기준 버전(baseline)** 표기입니다. 지원 버전이 `1.2`, `1.3`, `2.0`일 때 `version = "1.2+"`인 메서드는 변경되지 않은 엔드포인트에 대해 1.2와 1.3을 모두 처리합니다. 새 버전이 나올 때마다 모든 컨트롤러 메서드를 복사할 필요가 없고, 실제로 동작이 바뀐 엔드포인트에만 `version = "2.0"` 메서드를 추가하면 됩니다. 2.0에서 바뀐 메서드가 없는 엔드포인트는 계속 `1.2+` 메서드 하나로 살아갑니다.

헤더·쿼리·미디어 타입 전략은 이 `version` 속성만으로 매핑이 끝나지만, **경로 세그먼트 전략**은 경로에 버전 자리를 만들어야 합니다.

```java
@RestController
@RequestMapping("/api/{version}/orders")
public class OrderController { /* @GetMapping("/{id}") ... */ }
```

```java
configurer.usePathSegment(1)   // /api/{version}/orders → 인덱스 1
          .addSupportedVersions("1.2", "2.0");
```

경로 세그먼트 해석기는 `null`을 돌려줄 수 없도록 설계돼 있어 다른 해석기로 넘기지 않습니다. 즉 경로 버저닝을 켜면 다른 전략과 섞이지 않습니다.

### 3.3 파서와 검증 — 400이 나오는 지점

기본 파서는 `SemanticApiVersionParser`입니다. `v` 접두사가 붙은 `v2.0` 같은 표기도 받아들이고, `1`과 `1.0`을 같은 버전으로 봅니다. 날짜 기반 버전을 쓰려면 `ApiVersionParser`를 바꿉니다. 이 인터페이스는 함수형이라 람다 하나면 됩니다.

```java
configurer.setVersionParser(version -> LocalDate.parse(version));
```

검증은 두 가지 예외로 나타납니다.

- **미지원 버전** — `InvalidApiVersionException` → 400. 예: 지원 목록이 `1.0, 2.0`인데 `3.0`을 요청.
- **버전 누락** — `MissingApiVersionException` → 400. 버전이 필수로 설정돼 있을 때 헤더가 없는 요청.

동작 규칙 하나만 기억하면 헷갈리지 않습니다. **버저닝을 켜면 버전은 기본적으로 필수**이고, `defaultVersion`을 지정하면 자동으로 선택이 됩니다. 반대로 `required=false`만 주고 기본 버전을 두지 않으면 요청에 버전이 없을 때 **가장 최신 버전**이 쓰입니다. 오래된 클라이언트가 헤더를 안 보내는 상태에서 이걸 열어 두면 어느 날 최신 동작으로 넘어가 버립니다.

지원 버전 목록은 기본으로 **컨트롤러 매핑에서 자동 발견**됩니다. 즉 새 버전의 매핑을 배포하면 그 순간 그 버전이 지원 버전이 됩니다. 미리 만들어 둔 다음 버전을 아직 열고 싶지 않다면 `detect-supported=false`로 끄고 `supported`에 명시한 버전만 허용합니다. 400 응답 본문을 RFC 9457 `ProblemDetail`로 통일하려면 `@RestControllerAdvice`에서 두 예외를 `ProblemDetail`로 변환하면 됩니다([RFC 9457 Problem Details](/posts/spring-boot-error-handling-problem-details/)).

### 3.4 요청이 핸들러까지 가는 길

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant S as ApiVersionStrategy
  participant M as 핸들러 매핑
  participant H as 컨트롤러
  C->>S: GET /orders/42 + API-Version 1.2
  S->>S: Resolver 해석과 Parser 변환
  alt 지원하지 않는 버전
    S-->>C: 400 InvalidApiVersionException
  else 지원 버전
    S->>M: version 1.2 매핑 선택
    M->>H: 핸들러 호출
    H-->>S: 응답
    S-->>C: Deprecation · Sunset · Link 헤더 추가
  end
```

### 3.5 클라이언트와 테스트에서 버전 싣기

버전이 요청 헤더에 있다면 클라이언트 쪽은 `ApiVersionInserter`로 "어디에 어떻게 넣을지"를 한 번만 정하고, 호출마다 버전 값만 넘깁니다.

```java
RestClient client = RestClient.builder()
        .baseUrl("http://localhost:8080")
        .apiVersionInserter(ApiVersionInserter.useHeader("API-Version"))
        .build();

OrderResponse order = client.get().uri("/orders/{id}", 42L)
        .apiVersion(1.1)
        .retrieve()
        .body(OrderResponse.class);
```

Boot 프로퍼티로도 됩니다: `spring.http.client.restclient.apiversion.insert.header=API-Version`. HTTP Interface 클라이언트는 `@GetExchange(url = "/{id}", version = "1.1")`처럼 애노테이션에 버전을 적습니다. 테스트에서는 `RestTestClient`·`WebTestClient`에 같은 inserter를, MockMvc에는 `ApiVersionInserter`와 `ApiVersionStrategy`를 넘깁니다.

## 4. Deprecation과 Sunset — 버전을 끝내는 방법

버전을 새로 만드는 것보다 어려운 건 **옛 버전을 끝내는 일**입니다. 이때 "다음 달에 없어집니다"를 이메일로 공지하는 것만으로는 부족합니다. 응답 자체가 헤더로 "이 버전은 폐기 예정이고 여기서 끝난다"를 기계가 읽을 수 있게 말해 줘야 합니다. 그 표준이 RFC 9745(`Deprecation`, 2025년 3월, Standards Track)와 RFC 8594(`Sunset`, 2019년 5월, Informational)입니다.

### 4.1 두 헤더의 문법과 차이

| 헤더 | 형식 | 의미 | 예 |
|---|---|---|---|
| `Deprecation` | Structured Field Date(RFC 9651 §3.3.7) `@` + 에폭 초 | 폐기 시작(또는 예정) 시각 | `Deprecation: @1796083200` |
| `Sunset` | HTTP-date(RFC 8594) | 응답이 끊길 예정 시각 | `Sunset: Wed, 30 Jun 2027 00:00:00 GMT` |
| `Link` | `rel="deprecation"` / `rel="sunset"` | 안내·마이그레이션 문서 URL | `rel="deprecation"; type="text/html"` |

- `@1796083200`은 2026년 12월 1일 00:00 UTC입니다. RFC 9745는 `Deprecation`을 **Item Structured Field**로 정의하고, 값은 RFC 9651의 Date 타입(`@` 뒤에 유닉스 초 정수)이어야 한다고 정했습니다. 예전 초안의 `Deprecation: true` 표기와는 다릅니다. 실제로 GitHub REST API 문서는 아직 `Deprecation`에 RFC 7231 형식의 HTTP-date를 쓰고 있으니(예: `Wed, 27 Nov 2019 14:34:29 GMT`), 클라이언트는 `true`·`@초`·HTTP-date를 모두 받아들이는 게 안전합니다.
- **`Sunset`은 `Deprecation`보다 이를 수 없습니다.** RFC 9745 §4가 "Sunset 타임스탬프는 Deprecation 타임스탬프보다 빨라서는 안 된다(MUST NOT)"고 명시합니다. 설정 실수로 그렇게 되면 클라이언트 개발자가 서버 개발자에게 문의해야 한다고 적고 있습니다.
- **폐기는 동작을 바꾸지 않습니다.** RFC 9745 §5: `Deprecation` 헤더가 붙어도 자원은 예전처럼 동작합니다. 폐기 정보는 힌트이며, 클라이언트는 그 정보 없이도 동작하도록 만들어야 합니다.
- `Link` 헤더는 RFC 8288 형식으로, 마이그레이션 문서에 `rel="deprecation"`, 종료 안내에 `rel="sunset"`을 붙입니다. `Deprecation` 헤더 없이 `Link`만 먼저 보내 폐기 정책을 알리는 것도 RFC 9745가 소개하는 사용법입니다.

실제 응답은 이렇게 생겼습니다.

```http
HTTP/1.1 200 OK
Content-Type: application/json
Deprecation: @1796083200
Sunset: Wed, 30 Jun 2027 00:00:00 GMT
Link: <https://api.example.com/docs/migrate-orders-v2>; rel="deprecation"; type="text/html"
Link: <https://api.example.com/docs/orders-v1-retirement>; rel="sunset"; type="text/html"
```

### 4.2 Spring Framework 7에서 헤더 자동으로 붙이기

Spring Framework 7에는 이 두 RFC를 구현한 `StandardApiVersionDeprecationHandler`가 들어 있습니다. `configureVersion("1.0")`으로 폐기 버전을 지정하고, 돌려받은 `VersionSpec`에 날짜와 링크를 답니다.

```java
@Configuration
public class WebConfig implements WebMvcConfigurer {

    @Override
    public void configureApiVersioning(ApiVersionConfigurer configurer) {
        StandardApiVersionDeprecationHandler deprecation =
                new StandardApiVersionDeprecationHandler();
        deprecation.configureVersion("1.0")
                   .setDeprecationDate(ZonedDateTime.parse("2026-12-01T00:00:00Z"))
                   .setSunsetDate(ZonedDateTime.parse("2027-06-30T00:00:00Z"))
                   .setDeprecationLink(URI.create(
                           "https://api.example.com/docs/migrate-orders-v2"))
                   .setSunsetLink(URI.create(
                           "https://api.example.com/docs/orders-v1-retirement"));

        configurer.useRequestHeader("API-Version")
                  .addSupportedVersions("1.0", "1.1", "2.0")
                  .setDeprecationHandler(deprecation);
    }
}
```

`VersionSpec`에는 `setRequestPredicate(...)`도 있어서, 폐기 헤더를 모든 요청이 아니라 특정 요청(예: `GET`만)에만 보내도록 좁힐 수 있습니다. 프로퍼티 설정만으로는 폐기 핸들러를 붙일 수 없으므로, 폐기를 쓰는 애플리케이션은 Java 설정으로 `configureApiVersioning`을 한 곳에서 관리하는 편이 깔끔합니다.

### 4.3 버전 수명주기와 지표

```mermaid
flowchart TD
  A["Active — 모든 클라이언트가 사용"] -->|"공지·변경 로그 + Deprecation 헤더"| B["Deprecated — 기존 동작 유지<br/>호출량 추적·마이그레이션 안내"]
  B -->|"Sunset 도래"| C["Sunset — 410 Gone<br/>또는 게이트웨이 차단"]
  C --> D["Removed — supported 목록에서 제거"]
```

운영에서 지킬 순서는 이렇습니다.

1. **공지와 헤더를 같은 시점에 켠다.** 변경 로그, 개발자 문서, 주요 파트너에게 직접 연락과 함께 모든 응답에 `Deprecation`·`Sunset`·`Link`를 붙입니다. 한 엔드포인트에만 붙이면 그 엔드포인트를 안 쓰는 클라이언트는 모릅니다. 폐기 정책은 API 홈 문서에 `rel="deprecation"` 링크로 걸어 둘 수 있습니다.
2. **버전별 호출량을 지표로 본다.** 필터나 인터셉터에서 요청 버전을 읽어 Micrometer 카운터에 `version` 태그로 남기고, 가능하면 API 키·OAuth `client_id`·`User-Agent`로 클라이언트를 구분합니다. "아직 v1을 쓰는 클라이언트 목록"이 있어야 종료 시점을 결정할 수 있습니다. 카디널리티가 커지지 않도록 버전처럼 값이 적은 축만 태그하고 클라이언트 식별자는 로그·로그 기반 집계로 보내는 편이 안전합니다([구조화 로깅과 메트릭 실무 설계](/posts/structured-logging-and-metrics-design/)).
3. **유예 기간을 둔다.** GitHub는 새 버전 발표 후 최소 24개월을 보장합니다. 사내 API라도 모바일 앱처럼 업데이트가 강제되지 않는 클라이언트가 있으면 앱 지원 기간보다 길게 잡습니다.
4. **Sunset 이후에는 410으로 구분한다.** 지원 목록에서 빼면 미지원 버전과 똑같이 `InvalidApiVersionException` → 400이 됩니다. "한때 유효했고 이제 없어졌다"를 더 분명히 말하려면 해당 버전에 `410 Gone`을 돌려주거나 게이트웨이에서 차단합니다. GitHub도 지원이 끝난 버전에 `410 Gone`을 돌려줍니다. 400(잘못된 요청)과 410(사라진 자원)을 나누면 클라이언트 입장에서 디버깅이 쉬워집니다.
5. **캐시 퍼지.** 폐기 헤더를 켜기 전에 CDN·프록시에 캐시된 응답에는 그 헤더가 없습니다. 폐기를 켤 때 해당 경로의 캐시를 퍼지하거나 TTL을 짧게 가져가야 클라이언트가 바로 볼 수 있습니다.

### 4.4 자주 밟는 함정

- **`default` 버전이 조용히 "선택"으로 만든다.** `spring.mvc.apiversion.default`을 넣으면 버전 없는 요청이 거부되지 않고 그 버전으로 처리됩니다. 외부 API에서 이걸 두면 새 클라이언트도 옛 버전에 머무릅니다. 버전은 필수로 두고, 클라이언트 라이브러리·게이트웨이가 헤더를 넣도록 하는 편이 낫습니다.
- **`required=false`는 최신 버전을 준다.** 기본 버전 없이 버전을 선택으로 두면 버전 없는 요청이 최신 버전으로 처리됩니다. 호환성 깨지는 변경을 이 상태에서 배포하면 헤더 없이 호출하던 클라이언트가 한 번에 넘어갑니다.
- **매핑을 배포하면 그 버전이 바로 열린다.** `detect-supported`가 기본 `true`라서 다음 버전 핸들러를 미리 배포해 두면 그 버전을 가진 클라이언트가 바로 접근합니다. 단계적으로 열려면 `detect-supported=false`와 명시적 `supported`를 씁니다.
- **경로 세그먼트와 다른 전략을 섞는다.** 경로 해석기는 null을 돌려줄 수 없어 다른 해석기로 넘어가지 않습니다. 경로 버저닝을 켜면 헤더·쿼리 해석은 함께 동작하지 않는다고 봐야 합니다.
- **마이너 버전에 breaking 변경을 넣는다.** `1.1 → 1.2`에 필드 삭제를 넣으면 버전 숫자가 커져도 계약은 깨집니다. 시맨틱 버저닝에서 breaking은 major입니다. 기준 버전(`1.2+`)은 "이 메서드가 1.2 이후를 모두 처리한다"는 약속이므로, 깨지는 변경은 반드시 새 major로 분리합니다.
- **날짜 기반 버전을 기본 파서에 맡긴다.** `SemanticApiVersionParser`는 날짜 문자열을 못 읽습니다. `setVersionParser(version -> LocalDate.parse(version))`로 바꾸고, 매핑에도 `version = "2026-12-01"`처럼 같은 표기를 씁니다.

## 5. 마무리 — 도입 전 체크리스트

- **계약을 먼저 분류한다** — 필수 필드 추가, 필드 삭제·이름·타입 변경, 유효성 강화, 상태 코드·경로 변경은 breaking이다. 가산적 변경은 새 버전 없이 낸다.
- **클라이언트를 관대하게 만든다** — 모르는 필드는 무시하고, 모르는 enum 값은 기본 분기로 처리하고, nullable·누락을 견디게 한다. 응답 새 필드·enum 확장이 안전한지는 서버가 아니라 이 태도가 결정한다.
- **바꿀 때는 Expand-Contract로** — 추가 → 병행 기록·백필 → 전환 → 제거. 무중단 스키마 마이그레이션과 같은 순서다.
- **CI에 계약 검사를 건다** — OpenAPI diff로 breaking 변경을 표시하고([온라인 OpenAPI Diff 도구](/online/openapi-diff/)), 소비자 주도 계약 테스트로 실제 기대를 고정한다.
- **전략은 하나만, 캐시·CORS까지 본다** — 헤더 버저닝이면 `Vary: API-Version`과 CORS 프리플라이트를, 경로 버저닝이면 문서·라우팅 중복 비용을 함께 설계한다.
- **버전 수를 관리한다** — 활성 major는 한두 개로 유지하고, 변경되지 않은 엔드포인트는 기준 버전(`1.2+`) 하나로 흡수한다.
- **폐기는 헤더와 지표로 끝낸다** — RFC 9745 `Deprecation`, RFC 8594 `Sunset`, `Link` 안내 → 버전별 호출량 확인 → 유예 후 410 또는 게이트웨이 차단.

버전 관리는 "URI에 `/v2`를 붙이는 규칙"이 아니라 **이미 나가 있는 클라이언트를 깨지 않으면서 API를 계속 바꾸기 위한 계약 관리**입니다. 어떤 변경이 깨지는지 먼저 정의하고, 그다음에 어디에 버전을 싣고, 마지막에 어떻게 끝낼지를 정하면 선택은 훨씬 단순해집니다. Spring Framework 7은 그중 버전 해석·검증·폐기 헤더를 프레임워크로 끌어내렸으니, 남은 결정은 역사적 맥락이 아니라 우리 API의 소비자에 맞춰 고르면 됩니다.

함께 보면 좋은 글: [HTTP 캐싱과 CDN 실무 설계](/posts/http-caching-cdn-design/), [Spring Boot 예외 처리와 RFC 9457 Problem Details](/posts/spring-boot-error-handling-problem-details/), [무중단 스키마 마이그레이션 실무 설계](/posts/zero-downtime-schema-migration/), [gRPC 실무 설계](/posts/grpc-production-design/), [API 멱등성 키 실무 설계](/posts/idempotency-key-design/), [구조화 로깅과 메트릭 실무 설계](/posts/structured-logging-and-metrics-design/).
