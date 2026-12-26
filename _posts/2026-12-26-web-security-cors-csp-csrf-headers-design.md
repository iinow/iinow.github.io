---
layout: post
title: "웹 보안 헤더 실무 설계 — CORS, CSP, CSRF(Fetch Metadata), COOP·COEP와 Spring Security 7까지"
summary: "Spring Security 7.2.1 기본 헤더 7종부터 CORS 허용 목록, CSP nonce·strict-dynamic, Fetch Metadata와 CSRF 토큰 이중 방어, SameSite·CHIPS 쿠키, COOP·COEP·CORP 격리, Nginx 설정과 체크리스트까지."
image: /img/og/web-security-cors-csp-csrf-headers-design.png
image_alt: "웹 보안 헤더 실무 설계 — CORS, CSP, CSRF(Fetch Metadata), COOP·COEP와 Spring Security 7까지"
category: 개발
lang: ko
ref: web-security-cors-csp-csrf-headers-design
---

<dl class="facts">
  <div><dt>기준 버전</dt><dd>7.2.1</dd></div>
  <div><dt>기본 헤더</dt><dd>7종</dd></div>
  <div><dt>CSRF 방어</dt><dd class="long">2단 검증</dd></div>
  <div><dt>CSP 배포</dt><dd class="long">단계 적용</dd></div>
</dl>

보안 헤더는 설정 목록을 복사해 붙이는 일이 아닙니다. `Content-Security-Policy` 한 줄은 브라우저가 페이지 안에서 어떤 스크립트를 실행할지 정하고, `Access-Control-Allow-Origin` 한 줄은 다른 출처의 스크립트가 응답을 읽을 수 있는지를 정하며, `Strict-Transport-Security` 한 줄은 사용자의 브라우저를 앞으로 몇 달 동안 HTTPS로만 보내겠다고 약속합니다. 세 줄 모두 **브라우저 쪽에서 강제되는 계약**이라, 서버가 아무리 잘 검증해도 헤더가 빠지면 그 보호는 사람 손에 달리게 됩니다.

기준선은 **Spring Security 7.2.1**(2026-12-18)과 Spring Boot 4.2.1, Spring Framework 7.1.1입니다. 7.2.0이 Spring Boot 4.2.0과 함께 2026-11-20에 나왔으니 이번 패치는 한 달 뒤 보안·문서 수정 위주입니다. Spring Security는 `EnableWebSecurity` 기본 생성자를 쓰면 헤더 7종을 자동으로 붙입니다. 반면 CSP는 앱의 스크립트 구성을 알아야 해서 **기본으로 넣지 않습니다.** CSRF는 unsafe 메서드에 대해 기본으로 켜져 있습니다. 이 차이를 모르고 "기본값이 다 해 주겠지" 하고 지나가면, 정작 중요한 CSP와 교차 출처 정책이 비어 있는 채로 운영에 나갑니다.

이 글은 1장에서 헤더 전체 지도와 기본값, 2장 CORS와 함정, 3장 CSP Level 3·`strict-dynamic`·Trusted Types, 4장 Fetch Metadata와 CSRF 토큰 이중 방어, 5장 쿠키(`SameSite`·CHIPS)와 COOP·COEP·CORP 격리, 6장 Spring Security 7·Nginx 실무 설정과 체크리스트 순서로 이어 갑니다. 인증 토큰 저장 위치는 [JWT 인증과 Refresh Token Rotation](/posts/jwt-refresh-token-design/), 로그인 흐름의 CSRF는 [OAuth 2.0과 OIDC, BFF](/posts/oauth2-oidc-pkce-bff-design/), 피싱 방어는 [Passkeys·WebAuthn](/posts/passkeys-webauthn-spring-security-design/), 캐시 정책은 [HTTP 캐싱과 CDN](/posts/http-caching-cdn-design/), TLS 종료 지점은 [TLS 1.3·mTLS와 cert-manager](/posts/tls-mtls-cert-manager-production-design/)에 따로 정리해 두었으니 겹치는 부분은 그쪽을 참고하면 됩니다.

1. 브라우저 보안 모델과 기본 헤더 전체 그림 — 위협→헤더 지도, Spring Security 기본 7종, 헤더 소유권, 중복·상속 함정
2. CORS 실무와 함정 — 단순 요청·사전 요청, 정확 일치 허용 목록, `Vary: Origin`, `PreFlightRequestHandler`
3. CSP Level 3 — `default-src` 함정, `nonce`+`strict-dynamic`, Report-Only 롤아웃, Trusted Types
4. CSRF 방어 — Fetch Metadata 4헤더, Origin 검증, 동기화 토큰·서명된 더블 서브밋, Spring Security 7 설정
5. 쿠키와 교차 출처 격리 — `SameSite`, `__Host-`, CHIPS `Partitioned`, COOP·COEP·CORP
6. Spring Security 7·Nginx 실무 설정과 체크리스트 12항목

## 1. 브라우저 보안 모델과 기본 헤더 전체 그림

### 1.1 헤더는 브라우저 쪽 강제 규칙이다

서버는 모든 요청을 검증해야 하지만, 그 검증만으로 막히지 않는 공격이 있습니다. 사용자 브라우저가 **사용자의 세션으로** 공격자가 원하는 요청을 보내거나(CSRF), 다른 출처 스크립트가 응답을 읽거나(CORS), 페이지에 삽입된 스크립트가 쿠키를 훔치거나(XSS), 남의 페이지 안에 내 화면을 끼워 넣는(클릭재킹) 문제입니다. 보안 헤더는 이런 위협 중 **브라우저가 대신 집행할 수 있는 부분**을 선언하는 수단입니다.

정리하면 응답 헤더 하나하나가 "무엇을 제한하는가"로 나뉩니다.

- **실행 제한**: `Content-Security-Policy`(스크립트·스타일·이미지·연결 대상), `require-trusted-types-for`(DOM 주입 sink)
- **읽기 제한**: `Access-Control-Allow-Origin` 계열(CORS), `Cross-Origin-Resource-Policy`(다른 출처에서의 무CORS 로드 차단)
- **포함 제한**: `X-Frame-Options`·`frame-ancestors`, `Cross-Origin-Opener-Policy`(창 참조 분리), `Cross-Origin-Embedder-Policy`(임베드 리소스 조건)
- **자격 증명 전송 제한**: `Set-Cookie`의 `SameSite`·`Secure`·`__Host-`·`Partitioned`
- **전송 보호**: `Strict-Transport-Security`(HTTPS 강제)
- **해석·유출 제한**: `X-Content-Type-Options: nosniff`(MIME 스니핑 차단), `Referrer-Policy`(다른 사이트로 보내는 주소 최소화), `Permissions-Policy`(카메라·위치·결제 등 기능 제한)

### 1.2 위협에서 헤더로 — 전체 지도

```mermaid
flowchart TB
  subgraph S1["스크립트 실행"]
    A1["XSS·DOM 주입"] --> B1["CSP nonce·strict-dynamic<br/>Trusted Types"]
  end
  subgraph S2["요청 위조"]
    A2["CSRF"] --> B2["SameSite·Fetch Metadata<br/>CSRF 토큰"]
  end
  subgraph S3["출처 경계"]
    A3["iframe·창 참조·교차 읽기"] --> B3["frame-ancestors·COOP·CORP<br/>CORS 허용 목록"]
  end
  S1 --> Z["전송과 응답: HTTPS·HSTS·nosniff<br/>Referrer-Policy·Permissions-Policy"]
  S2 --> Z
  S3 --> Z
```

지도의 왼쪽 세 덩어리가 서로 다른 장에서 다뤄지는 이유가 있습니다. XSS는 **페이지 안에서 코드가 도는 문제**라 CSP가 주력이고, CSRF는 **쿠키가 딸려 가는 요청**의 문제라 `SameSite`와 Fetch Metadata·토큰이 주력이며, 출처 경계는 **페이지가 다른 페이지·창·서버와 관계 맺는 방식**의 문제라 COOP·COEP·CORP와 CORS가 맡습니다. 아랫줄 네 헤더는 어느 공격에도 한 겹씩 붙는 공통 방어입니다.

### 1.3 Spring Security 7이 기본으로 붙이는 헤더 7종

`@EnableWebSecurity`를 쓰면 `HeadersConfigurer`가 기본으로 다음을 응답에 씁니다. 값은 그대로 외우지 말고, 우리 앱에 맞게 바꿀 것만 바꾸면 됩니다.

| 헤더 | Spring Security 7 기본값 | 비고 |
|---|---|---|
| `Cache-Control` | `no-cache, no-store, max-age=0, must-revalidate` | 인증 응답 캐시 금지. 정적 리소스는 앱에서 덮어쓴다 |
| `Pragma` | `no-cache` | HTTP/1.0 호환 |
| `Expires` | `0` | 위와 함께 |
| `X-Content-Type-Options` | `nosniff` | MIME 스니핑 차단 |
| `Strict-Transport-Security` | `max-age=31536000 ; includeSubDomains` | **HTTPS(보안) 요청에만** 추가 |
| `X-Frame-Options` | `DENY` | 클릭재킹 차단 |
| `X-XSS-Protection` | `0` | 레거시 XSS 감사기를 오히려 끈다 |

눈여겨볼 점이 셋 있습니다. 첫째, `X-XSS-Protection: 0`은 "보호를 껐다"가 아니라 **브라우저 내장 XSS 감사기가 오히려 취약점을 만들기 때문에** 현대 브라우저에서는 그 감사기를 끄라는 뜻입니다. 둘째, HSTS는 요청이 보안 채널로 판정될 때만 나갑니다. TLS를 Nginx나 ALB에서 종료한다면 앱이 `X-Forwarded-Proto: https`를 신뢰하도록 `server.forward-headers-strategy=framework` 같은 설정을 해 두어야 HSTS가 조용히 사라지지 않습니다. 셋째, CSP·Referrer-Policy·Permissions-Policy·COOP·COEP·CORP는 **기본값이 없으므로** 클릭재킹을 `frame-ancestors`로 덮으려면 직접 켜야 합니다.

### 1.4 누가 어떤 헤더를 소유할 것인가

흔한 장애가 "앱과 Nginx가 같은 헤더를 서로 다르게 보내는" 경우입니다. 헤더마다 **한 곳만 소유자**를 정하는 것이 운영의 기본입니다.

| 헤더 | 소유 지점 | 이유 |
|---|---|---|
| `Content-Security-Policy` | 앱(Spring) | 요청마다 바뀌는 nonce를 HTML과 같은 요청에서 만들어야 한다 |
| CORS 계열 | 앱(Spring Security) | 경로·메서드·허용 출처를 API 정의와 함께 관리 |
| `Set-Cookie` 속성 | 앱 | 세션 쿠키 생성 지점 |
| `Cache-Control`(인증 응답) | 앱 | 응답 성격을 아는 곳 |
| `Strict-Transport-Security` | 엣지(Nginx/CDN) | TLS 종료 지점. 모든 응답에 `always`로 |
| `X-Content-Type-Options`·`Referrer-Policy`·`Permissions-Policy` | 엣지(정적 포함 전체) | 정적 파일과 오류 응답에도 일괄 적용 |
| `X-Frame-Options`·`Cross-Origin-*` | 앱 또는 엣지 중 하나 | 중복 시 값이 다르면 브라우저가 더 엄격한 쪽을 따른다 |

### 1.5 헤더는 겹치면 합쳐진다 — 중복·상속 함정

- **CSP는 두 헤더가 오면 교집합**으로 동작합니다. Nginx와 Spring이 각각 다른 정책을 보내면 둘 다 만족해야 해서, nonce가 없는 정책이 하나라도 섞이면 인라인 스크립트가 전부 차단됩니다. CSP는 한 곳에서만 보냅니다.
- **Nginx의 `add_header`는 상속되지 않습니다.** 현재 블록(`server`·`location`)에 `add_header`가 하나라도 있으면 상위 블록의 `add_header`는 전부 무시됩니다. 공통 스니펫을 한 레벨에서만 `include`하는 식으로 관리합니다.
- **오류 응답에는 `add_header ... always`** 를 붙여야 4xx·5xx에도 헤더가 나갑니다. `always`가 없으면 502 같은 응답에서 HSTS·nosniff가 빠집니다.
- **리버스 프록시 뒤에서 앱이 붙이는 `X-Frame-Options`** 와 엣지가 붙이는 값이 다르면(`DENY` vs `SAMEORIGIN`) 브라우저마다 해석이 갈립니다. `proxy_hide_header`로 한쪽을 지우고 한쪽만 남깁니다.

## 2. CORS 실무와 함정

### 2.1 CORS가 지키는 것과 지키지 않는 것

CORS(Cross-Origin Resource Sharing)는 출처가 다른 스크립트가 읽을 수 있는지를 서버가 헤더로 알려 주는 프로토콜입니다. OWASP CORS Security Cheat Sheet의 첫 문장이 핵심입니다 — **CORS는 접근 제어가 아닙니다.** 브라우저가 스크립트의 응답 읽기만 막을 뿐이고, 서버 입장에서는 CORS 헤더가 없어도 교차 출처 요청이 **이미 처리된 뒤**입니다.

그래서 두 가지가 따라옵니다.

1. CORS는 CSRF를 막지 못합니다. `<form method="post">`나 `fetch`의 단순 요청은 사전 요청(preflight) 없이 전송되어 서버가 그대로 처리합니다. 응답을 공격자 스크립트가 못 읽을 뿐입니다.
2. 서버는 "CORS가 없다"는 전제로 요청마다 인증·인가를 해야 합니다. `Origin` 헤더는 브라우저 스크립트가 바꿀 수 없는 금지 헤더지만, 브라우저가 아닌 클라이언트는 아무 값이나 보낼 수 있습니다.

### 2.2 단순 요청과 사전 요청

```mermaid
flowchart TD
  A["브라우저 요청<br/>Origin 헤더 포함"] --> Q1{"단순 요청인가<br/>메서드·헤더·Content-Type"}
  Q1 -->|"예: GET·form POST"| P1["사전 요청 없이 전송<br/>서버가 먼저 처리"]
  Q1 -->|"아니오"| O1["OPTIONS 사전 요청<br/>본 요청은 보류"]
  O1 --> Q2{"Origin이 허용 목록과<br/>정확히 일치하나"}
  Q2 -->|"아니오"| X["Access-Control-Allow-* 없음<br/>브라우저가 차단"]
  Q2 -->|"예"| E["Allow-Origin에 Origin 반사<br/>Vary: Origin · Max-Age"]
  E --> P1
  P1 --> Q3{"자격 증명 포함인가"}
  Q3 -->|"예"| R1["Allow-Credentials: true<br/>와일드카드 불가"]
  Q3 -->|"아니오"| R2["공개 응답이면 * 허용 가능"]
  R1 --> S["서버는 CORS와 무관하게<br/>인증·인가 수행"]
  R2 --> S
```

단순 요청은 메서드가 `GET`·`HEAD`·`POST`이고, 헤더가 CORS 안전 목록(예: `Accept`·`Content-Language`·`Content-Type` 값이 `application/x-www-form-urlencoded`, `multipart/form-data`, `text/plain`일 때)에 머물고, 읽기 차단 같은 부수 효과가 없는 경우입니다. 사전 요청은 `OPTIONS`로 먼저 허용 여부를 묻고, 허용되면 본 요청을 보냅니다. 사전 요청 결과는 `Access-Control-Max-Age`만큼 캐시됩니다.

### 2.3 허용 출처 검사 — 정확 일치가 전부다

CORS 취약점 대부분은 `Origin` 검사 한 줄에서 나옵니다. OWASP 권고를 규칙으로 정리하면 이렇습니다.

- **고정 허용 목록과 정확 일치**(scheme + host + port) 비교하고, 일치할 때만 그 값을 `Access-Control-Allow-Origin`에 돌려줍니다.
- **요청 `Origin`을 검증 없이 반사하지 않습니다.** `Access-Control-Allow-Credentials: true`와 겹치면 어느 사이트든 인증된 응답을 읽을 수 있게 됩니다.
- **접두사·접미사·느슨한 정규식 금지.** `example.com`으로 끝나는지 보면 `attackerexample.com`이, 시작하는지 보면 `example.com.attacker.net`이 통과합니다. 정규식을 쓴다면 점을 이스케이프하고 양 끝을 고정합니다.
- **`null` 허용 금지.** 샌드박스 iframe, `data:`·`file:` 문서가 `Origin: null`을 보내고, 누구나 그런 문서를 만들 수 있습니다.
- **HTTPS 출처만 허용.** `http://` 출처를 허용하면 그 출처에 콘텐츠를 주입할 수 있는 네트워크 공격자가 응답을 읽습니다.
- **서브도메인 전체 신뢰는 지양.** 허용한 출처의 XSS 하나가 곧 내 응답 읽기 권한이 됩니다. 필요한 출처만 개별 나열합니다.

### 2.4 자격 증명 포함 요청 — 와일드카드 금지와 `Vary: Origin`

`Access-Control-Allow-Credentials: true`는 교차 출처 스크립트가 쿠키·TLS 클라이언트 인증서·HTTP 인증이 딸린 요청의 **응답을 읽게** 해 줍니다. 이 상태에서는 `Access-Control-Allow-Origin: *`가 브라우저에서 거부되므로 서버가 출처를 이름으로 지정해야 하는데, 그걸 편하게 하려고 요청 `Origin`을 그대로 반사하는 것이 가장 흔한 고위험 실수입니다.

- 자격 증명은 **그게 필요한 엔드포인트와 출처에만** 켜고, 공개 API는 따로 분리합니다.
- `Access-Control-Allow-Origin: *`는 자격 증명 없는 진짜 공개 데이터에는 괜찮지만, 사용자의 네트워크 위치에 따라 응답이 달라지는 엔드포인트에는 쓰면 안 됩니다.
- `Access-Control-Allow-Origin`이 요청 `Origin`에 따라 달라지면 **`Vary: Origin`을 반드시** 붙입니다. 없으면 중간 캐시가 A 출처용 CORS 헤더를 B 출처에 배달하는 캐시 오염이 생깁니다.
- 브라우저 스크립트가 기본으로 읽을 수 있는 응답 헤더는 몇 개뿐이라, `X-Total-Count` 같은 헤더는 `Access-Control-Expose-Headers`에 적어야 보입니다.

### 2.5 사전 요청을 인가로 착각하지 말 것

사전 요청(`OPTIONS`)은 **인가 절차가 아닙니다.** 세션·클라이언트 인증서를 요구하지 않고 응답해야 하며, 사전 요청에서 어떤 동작도 실행하면 안 됩니다. 실제 요청에서 인가합니다. 다만 모든 브라우저가 이 규칙을 똑같이 따르지는 않습니다. Chromium 계열은 사전 요청에 TLS 클라이언트 인증서를 함께 보내고(Chromium 이슈 40089326), Firefox는 `network.cors_preflight.allow_client_cert` 환경 설정을 켜면 그렇게 동작합니다. mTLS를 쓰는 API라면 사전 요청 처리를 따로 점검해야 합니다.

캐시 길이도 브라우저 상한이 있습니다. `Access-Control-Max-Age`는 Chromium에서 최대 2시간(7,200초), Firefox에서 최대 24시간(86,400초)으로 잘리고, 헤더가 없으면 5초입니다. 정책을 바꿨는데 사전 요청 응답이 계속 옛날 값이면 브라우저 캐시가 원인입니다. 값은 정책 변경이 반영될 만큼 짧게 잡습니다.

내부 서비스도 예외가 아닙니다. `localhost`나 사내망 서비스가 `Access-Control-Allow-Origin: *`로 답하면, 공격자 사이트가 사용자의 브라우저를 시켜 그 서비스에 요청을 보내고 응답을 읽을 수 있습니다. Local Network Access 같은 제안이 있지만 그것에 기대지 말고, 내부 서비스에도 인증을 걸고 CORS 헤더를 남발하지 않습니다.

### 2.6 Spring Security 7 CORS 설정

Spring Security 자동 설정은 컨텍스트에 `UrlBasedCorsConfigurationSource` 빈이 있을 때만 CORS를 붙입니다. `CorsConfigurer`가 고르는 우선순위는 **`CorsFilter` 빈 → `CorsConfigurationSource` 빈 → Spring MVC의 CORS 설정** 순입니다. 빈이 두 개 이상이면 어느 것을 쓸지 정할 수 없어 자동 설정을 하지 않으므로, 필터 체인마다 `.cors(...)`로 직접 지정합니다.

```java
@Configuration
@EnableWebSecurity
public class CorsSecurityConfig {

  @Bean
  SecurityFilterChain apiChain(HttpSecurity http) throws Exception {
    http
      .securityMatcher("/api/**")
      .authorizeHttpRequests(auth -> auth
        .requestMatchers("/api/public/**").permitAll()
        .anyRequest().authenticated())
      .cors(cors -> cors.configurationSource(apiCorsSource()))
      .csrf(csrf -> csrf.disable()); // Bearer 토큰만 쓰는 무상태 API의 경우에만
    return http.build();
  }

  UrlBasedCorsConfigurationSource apiCorsSource() {
    CorsConfiguration configuration = new CorsConfiguration();
    configuration.setAllowedOrigins(List.of(
        "https://app.example.com",
        "https://admin.example.com"));
    configuration.setAllowedMethods(List.of("GET", "POST", "PUT", "PATCH", "DELETE"));
    configuration.setAllowedHeaders(List.of("Authorization", "Content-Type", "X-CSRF-TOKEN"));
    configuration.setExposedHeaders(List.of("X-Total-Count"));
    configuration.setAllowCredentials(true);
    configuration.setMaxAge(1800L); // 초. 브라우저 상한은 Chromium 7,200초

    UrlBasedCorsConfigurationSource source = new UrlBasedCorsConfigurationSource();
    source.registerCorsConfiguration("/api/**", configuration);
    return source;
  }
}
```

Spring Framework 7과 Spring Security는 사전 요청을 `CorsFilter` 밖에서 처리하는 **`PreFlightRequestHandler` / `PreFlightRequestFilter`** 도 제공합니다. `CorsConfigurer`가 필터 체인에 `PreFlightRequestHandler`를 선택하면 `CorsFilter` 앞에 `PreFlightRequestFilter`가 등록됩니다. 핸들러는 `.cors(cors -> cors.preFlightRequestHandler(handler))`로 직접 넘기거나, cors가 켜져 있고 그 체인에 `CorsConfigurationSource`·`CorsFilter`가 없을 때 `PreFlightRequestHandler` 빈으로 등록합니다. **같은 `CorsConfigurer`에 `configurationSource`와 `preFlightRequestHandler`를 둘 다 설정하면 시작 시 오류**가 납니다.

한 가지 더: `allowedOrigins`는 정확 일치만 받습니다. 자격 증명을 켠 상태에서 패턴이 꼭 필요하면 `allowedOriginPatterns`를 쓸 수 있지만, 패턴은 허용 출처를 넓히는 문이므로 `allowedOrigins`만큼 좁게 유지해야 합니다.

### 2.7 CORS 함정 표

| 함정 | 결과 | 대응 |
|---|---|---|
| `Origin` 무검증 반사 + `Allow-Credentials: true` | 어느 사이트든 인증 응답 읽기 | 고정 허용 목록 정확 일치 |
| 접미사/정규식 느슨한 매칭 | `attackerexample.com` 통과 | 점 이스케이프 + 양 끝 고정 |
| `Origin: null` 허용 | 샌드박스 iframe 악용 | `null` 거부 |
| `Vary: Origin` 누락 | 캐시가 다른 출처에 CORS 헤더 배달 | 동적 ACAO면 항상 붙인다 |
| 사전 요청에서 세션/인증서 요구 | preflight 401·403, 브라우저 CORS 오류 | 사전 요청은 무인증 통과 |
| `Max-Age` 너무 길다 | 정책 변경 미반영 | 짧게(수 분~30분) |
| 사내 서비스 `*` 허용 | 브라우저 경유 내부 API 응답 유출 | 인증 필수, 허용 목록 |
| CORS를 CSRF 방어로 착각 | form POST 그대로 처리됨 | 4장의 CSRF 방어 적용 |

## 3. CSP Level 3·strict-dynamic·Trusted Types

### 3.1 정책 문법과 기본값 — `default-src`가 다 덮지 않는다

CSP는 지시어(directive)마다 허용 출처를 나열하는 정책입니다. `default-src`가 모든 fetch 지시어의 폴백이지만 **전부는 아닙니다.** `frame-ancestors`, `base-uri`, `form-action`, `sandbox`, `report-to`는 `default-src`로 대체되지 않으므로 직접 적어야 합니다.

```http
Content-Security-Policy: default-src 'self';
  script-src 'self' 'nonce-{nonce}' 'strict-dynamic';
  style-src 'self';
  img-src 'self' data:;
  connect-src 'self' https://api.example.com;
  object-src 'none'; base-uri 'none'; form-action 'self';
  frame-ancestors 'none'; upgrade-insecure-requests;
  report-uri /csp-report; report-to csp-endpoint
```

- `object-src 'none'`은 플러그인·`<object>`·`<embed>` 경로를 닫습니다. `default-src 'none'`을 쓰기 어려운 앱이면 최소 이 지시어라도 켜는 것이 CSP의 원래 출발점이었습니다.
- `base-uri 'none'`은 `<base>` 주입으로 상대 경로 스크립트를 다른 도메인으로 돌리는 공격을 막습니다.
- `frame-ancestors 'none'`은 `X-Frame-Options: DENY`의 현대적 대체이자 보강입니다. 오래된 브라우저 호환을 위해 둘 다 보냅니다.
- `upgrade-insecure-requests`는 페이지 안의 `http://` 리소스를 HTTPS로 바꿔 요청합니다.

CSP Level 3 명세(2026-12-08판)와 MDN 문서(2026-12-21 갱신) 기준으로, 지시어 표기는 더 이상 "허용 목록만 나열"하는 모델이 아닙니다. `nonce`·`hash`·`strict-dynamic`이 들어오면 **호스트 출처 목록은 무시되고** 신뢰의 기반이 "정책에 값이 박힌 스크립트에서 시작한 실행"으로 옮겨 갑니다.

### 3.2 `nonce`와 `strict-dynamic`

`'nonce-<값>'`은 요청마다 서버가 만든 난수(최소 128비트)를 `<script nonce="...">`와 정책 양쪽에 같은 값으로 넣는 방식입니다. 값이 요청마다 바뀌므로 공격자가 스크립트에 nonce를 추측해 넣을 수 없습니다.

`'strict-dynamic'`은 여기에 **전파 규칙**을 더합니다.

- `script-src`에 `nonce`/`hash`가 하나라도 있으면 그 정책의 호스트 출처(`https://cdn.example.com`, `'self'`)와 `'unsafe-inline'`은 **무시**됩니다. 옛 브라우저 호환용으로 남겨 둔 `'self'`가 새 브라우저에서는 아무 역할도 하지 않는다는 뜻입니다.
- nonce가 붙은(또는 hash가 맞는) 스크립트는 **비 parser-inserted 스크립트**(`document.createElement('script')`로 만들고 `src`를 넣어 DOM에 붙인 스크립트)를 자유롭게 불러오고, 그 스크립트가 다시 불러오는 스크립트에도 신뢰가 전파됩니다.
- 반대로 `document.write('<script src=...>')`처럼 파서가 만드는 스크립트는 nonce가 없으면 차단됩니다. 동적으로 로더를 넣는 레거시 스크립트가 첫 삽질 지점입니다.
- 인라인 이벤트 핸들러(`onclick="..."`)는 nonce로 허용되지 않습니다. `addEventListener`로 옮기는 것이 전제입니다.

예를 들어 Next.js·Webpack처럼 부트스트랩 스크립트가 청크를 동적으로 불러오는 SPA는 "부트스트랩 `<script>` 하나에만 nonce를 주고 나머지는 `strict-dynamic`이 따라가게" 하는 형태가 표준입니다.

### 3.3 Report-Only로 시작하는 단계 배포

CSP는 한 번에 켜면 반드시 페이지가 깨집니다. `Content-Security-Policy-Report-Only`는 위반을 **차단하지 않고 보고만** 하므로, 현재 페이지가 어떤 지시어에 걸리는지 먼저 모읍니다.

```mermaid
flowchart TD
  A["인라인 스크립트·eval·이벤트 핸들러 목록화"] --> B["Report-Only + Reporting-Endpoints<br/>위반 보고 수집"]
  B --> C{"모든 페이지 정리 완료?"}
  C -->|"아니오: 수정·재수집"| B
  C -->|"예"| D["요청마다 nonce 발급<br/>strict-dynamic로 전환"]
  D --> E["정책 적용: default-src 'self'<br/>object-src 'none' · base-uri 'none'"]
  E --> F["Trusted Types 적용<br/>require-trusted-types-for 'script'"]
```

보고는 두 경로로 받습니다. 최신 브라우저는 `Reporting-Endpoints: csp-endpoint="/csp-report"`와 `report-to csp-endpoint`를 쓰고, 보고 본문은 `type: "csp-violation"` 객체의 **배열**입니다. `report-uri`는 예전 형식(`{"csp-report": {...}}`)을 보내는 구형 브라우저용입니다. MDN에 따르면 두 지시어가 한 정책에 함께 있으면 `report-to`를 지원하는 브라우저는 `report-uri`를 **무시**하므로, 둘 다 적어 두고 수집기가 두 형식을 모두 받게 합니다. 보고 엔드포인트는 요청 본문 크기를 제한하고(예: 64KB), 사용자가 넣은 URL이 로그에 그대로 남지 않도록 마스킹합니다.

Report-Only 기간에 보고를 `directive`·`blocked-uri`·`document-uri`별로 집계해, 0건이 되거나 남은 위반이 "허용해도 되는 외부 스크립트"뿐일 때 정책을 적용(enforce)으로 바꿉니다. 그 뒤에도 `report-to`는 남겨 두어 회귀를 잡습니다.

### 3.4 Trusted Types — DOM sink를 잠근다

CSP가 "스크립트를 어디서 불러오는가"를 다루면, XSS의 절반은 **이미 실행 중인 코드가 `innerHTML`에 문자열을 넣는** DOM 기반 주입에서 옵니다. Trusted Types는 문자열이 들어가면 위험한 DOM 주입 지점(sink)에 **타입이 붙은 값만** 받도록 잠급니다.

```http
Content-Security-Policy: require-trusted-types-for 'script'; trusted-types default dompurify
```

```javascript
// 허용한 정책 이름만 만들 수 있다. sanitize를 거치지 않은 문자열은 sink에 닿지 못한다.
const policy = trustedTypes.createPolicy('dompurify', {
  createHTML: (input) => DOMPurify.sanitize(input, { RETURN_TRUSTED_TYPE: true }),
});

container.innerHTML = policy.createHTML(userInput); // 통과
container.innerHTML = userInput;                     // TypeError, 차단
```

- `trusted-types` 지시어로 만들 수 있는 정책 이름을 제한하고, 라이브러리가 자체 정책(`default`)을 쓰면 그 이름도 허용합니다.
- 브라우저 내장 새니타이저(`Element.setHTML()` 등)를 거치는 경로도 있습니다. 어느 쪽이든 **문자열을 정리하는 지점을 한 곳으로 모으는 것**이 목적입니다.
- 기존 라이브러리가 `innerHTML`에 문자열을 직접 넣고 있으면 먼저 Report-Only(`require-trusted-types-for 'script'` + `Content-Security-Policy-Report-Only`)로 어떤 sink가 걸리는지 확인합니다.

### 3.5 Spring·Nginx에서 CSP 붙이기

정적 정책이면 Spring Security DSL로 충분합니다.

```java
http.headers(headers -> headers
    .contentSecurityPolicy(csp -> csp
        .policyDirectives("default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        .reportOnly())); // 단계 배포 중에는 Report-Only
```

nonce는 요청마다 바뀌므로 `policyDirectives`의 고정 문자열로는 다룰 수 없습니다. nonce 필터를 하나 두고 Spring Security의 CSP 헤더와 **겹치지 않게** 한쪽만 쓰는 것이 단순합니다.

```java
public final class CspNonceFilter extends OncePerRequestFilter {

  private static final SecureRandom RANDOM = new SecureRandom();

  @Override
  protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
      FilterChain chain) throws ServletException, IOException {
    byte[] bytes = new byte[16];
    RANDOM.nextBytes(bytes);
    String nonce = Base64.getEncoder().encodeToString(bytes);

    request.setAttribute("cspNonce", nonce); // 템플릿에서 <script nonce="${cspNonce}">로 사용
    response.setHeader("Content-Security-Policy",
        "default-src 'self'; script-src 'self' 'nonce-" + nonce + "' 'strict-dynamic'; "
        + "style-src 'self'; object-src 'none'; base-uri 'none'; "
        + "frame-ancestors 'none'; report-to csp-endpoint; report-uri /csp-report");
    response.setHeader("Reporting-Endpoints", "csp-endpoint=\"/csp-report\"");
    chain.doFilter(request, response);
  }
}
```

필터 등록은 `http.addFilterBefore(new CspNonceFilter(), HeaderWriterFilter.class)`처럼 보안 필터 체인의 헤더 기록보다 먼저 두고, 이 앱에서는 `headers.contentSecurityPolicy(...)`를 끕니다(또는 `StaticHeadersWriter`로 nonce 필터가 만든 헤더만 쓰게 합니다). Nginx에서는 CSP를 `add_header`로 또 보내지 않습니다. 두 정책이 오면 교집합이 되어 nonce 정책이 무력화됩니다.

### 3.6 CSP 함정 표

| 함정 | 증상 | 대응 |
|---|---|---|
| `'self'`만 남김 | 동적 로더가 부르는 청크 차단 | nonce + `strict-dynamic` |
| 인라인 `onclick` | 위반 보고만 쏟아짐 | `addEventListener`로 이전 |
| `frame-ancestors` 누락 | `default-src`가 덮어 주지 않음 | 지시어 직접 명시 |
| `style-src`에 nonce + `'unsafe-inline'` | `unsafe-inline`이 무시되어 인라인 스타일 차단 | 스타일 인라인 정리 또는 hash |
| `document.write` 로더 | 파서 삽입 스크립트 차단 | DOM API 기반 로더로 교체 |
| `report-uri`만 사용 | 최신 브라우저 보고 누락·형식 혼선 | `report-to` + `report-uri` 병행 |
| Nginx·앱 이중 CSP | 교집합으로 차단 | 소유 지점 하나 |
| `eval`·`new Function` | 차단 | 빌드·라이브러리 설정 점검 |

## 4. CSRF 방어: Fetch Metadata와 토큰 이중 전략

### 4.1 CSRF는 왜 아직 살아 있나 — `SameSite`가 다 막지 못하는 이유

CSRF는 사용자가 로그인한 사이트에 대해 **공격자 사이트가 사용자의 브라우저로 상태 변경 요청을 보내는** 공격입니다. 브라우저는 쿠키를 자동으로 붙이므로, 서버가 "이 요청이 정말 사용자 의도인지"를 증명받지 못하면 요청은 정당해 보입니다.

`SameSite=Lax`가 양변기 역할을 하지만 만능은 아닙니다.

- 같은 사이트(형제 서브도메인)에서 오는 요청은 `SameSite`로 막히지 않습니다. `auth.example.com`과 `app.example.com`은 same-site입니다.
- 최상위 GET 내비게이션은 `Lax`에서도 쿠키가 실립니다. 상태를 바꾸는 GET이 하나라도 있으면 그대로 뚫립니다.
- 속성을 **지정하지 않은** 쿠키는 최신 브라우저에서 기본 `Lax`로 다뤄지지만, Chrome 계열은 `Set-Cookie` 직후 **2분 동안** 최상위 교차 사이트 POST에도 쿠키를 보내는 "Lax-allowing-unsafe" 예외가 있습니다. 로그인 직후 2분 안에 CSRF가 들어오면 막히지 않습니다.

그래서 OWASP는 토큰(Fetch Metadata 포함)을 1차, `SameSite`·Origin 검증·커스텀 헤더를 심층 방어로 두는 **다층 전략**을 권합니다.

### 4.2 Fetch Metadata 4헤더와 서버 정책

Fetch Metadata는 브라우저가 요청마다 붙이는 **금지 요청 헤더**(스크립트가 바꿀 수 없음) 묶음입니다.

| 헤더 | 값 | 뜻 |
|---|---|---|
| `Sec-Fetch-Site` | `same-origin` / `same-site` / `cross-site` / `none` | 요청한 출처와 대상의 관계. `none`은 주소창 입력처럼 사용자가 직접 시작한 요청 |
| `Sec-Fetch-Mode` | `navigate` / `cors` / `no-cors` / `same-origin` | 요청 종류 |
| `Sec-Fetch-Dest` | `document` / `script` / `image` / `empty` 등 | 받으려는 리소스 종류 |
| `Sec-Fetch-User` | `?1` | 사용자 활성화(클릭 등)로 시작됐는지 |

- 2023년 3월 이후 주요 브라우저가 모두 지원합니다(MDN Baseline "Widely available", Can I use 기준 전 세계 사용률 96.9%).
- **잠재적으로 신뢰할 수 있는 URL(HTTPS·WSS·`localhost`)로 보내는 요청에만** 붙습니다. 사내 HTTP 구간이나 HTTP 개발 서버에는 아예 오지 않습니다.
- 중간 프록시·게이트웨이가 헤더를 지울 수 있으므로, **헤더가 없을 때의 폴백**을 반드시 둡니다.

서버 정책은 이렇게 잡습니다.

1. **unsafe 메서드(`POST`·`PUT`·`PATCH`·`DELETE`) + `Sec-Fetch-Site: cross-site` → 403.** 공격자는 브라우저가 아닌 클라이언트로 헤더를 위조할 수 있지만, 그 클라이언트는 사용자의 쿠키도 없으므로 의미가 없습니다.
2. **`same-site`는 형제 서브도메인을 신뢰하는지에 따라 보수적으로.** 신뢰하는 형제 도메인이 없다면 cross-site와 같이 403으로 막고, 있다면 `Origin`이 그 목록에 있는지 확인합니다.
3. **`same-origin`·`none` → 통과**시키되, CSRF 토큰 검증은 그대로 유지합니다(이중 방어). 만약 무상태 상태 변경 API이고 인증이 `Authorization: Bearer`뿐이라면 CSRF 자체가 성립하지 않으므로 Fetch Metadata 필터도 필요 없습니다.
4. **GET을 포함한 안전 메서드의 최상위 내비게이션은 허용**하되, 상태를 바꾸는 GET은 만들지 않습니다.
5. **헤더가 없는 요청**은 `Origin`(또는 `Referer`) 검증과 CSRF 토큰으로 폴백합니다.

### 4.3 `Origin`·`Referer` 검증

`Sec-Fetch-Site`가 없을 때의 폴백이자 보강입니다. unsafe 메서드 요청의 `Origin` 헤더를 허용 출처 목록과 정확히 비교합니다. `Origin`이 없으면 `Referer`의 출처 부분을 비교하되, `Referer`는 정책에 따라 비어 있을 수 있으므로 **없으면 거부(fail-closed)** 가 기본입니다. `Origin: null`도 거부합니다. `Origin` 검증은 브라우저 밖 클라이언트에는 통하지 않으므로, 쿠키 기반 브라우저 요청에 대한 방어로만 봅니다.

### 4.4 토큰 — 동기화 토큰과 서명된 더블 서브밋

- **동기화 토큰 패턴**: 서버가 세션에 토큰을 저장하고, 페이지의 폼 hidden 필드나 `X-CSRF-TOKEN` 헤더로 받아 비교합니다. 세션 단위로 생성하고, 로그인 시 새로 발급합니다. 토큰을 GET URL·Referer·로그에 싣지 않습니다.
- **서명된 더블 서브밋 쿠키**: 서버 상태를 두기 어려우면 토큰에 세션 의존 값(세션 ID·JWT `jti` 등)을 결합해 HMAC-SHA-256으로 서명한 값을 쿠키와 요청 헤더/파라미터 양쪽에 보내게 하고, 서버는 **쿠키 값과 요청 값을 함께** 검증합니다. OWASP는 서명 없는 순진한 더블 서브밋을 "권장하지 않음"으로 내렸습니다 — 서브도메인·HTTP 쿠키 주입으로 위조될 수 있기 때문입니다.
- 쿠키에는 `Secure`와 `__Host-` 접두사를 붙이고, **쿠키 값만으로는 인정하지 않습니다.** 반드시 헤더나 폼 파라미터로 온 값과 대조합니다.

Spring Security의 기본은 이렇습니다.

- unsafe 메서드는 기본으로 보호됩니다(`CsrfFilter`). 기본 저장소는 `HttpSessionCsrfTokenRepository`이고, 쿠키 기반 SPA면 `CookieCsrfTokenRepository.withHttpOnlyFalse()`가 쿠키 이름 `XSRF-TOKEN`과 헤더 `X-XSRF-TOKEN`·파라미터 `_csrf`를 씁니다.
- `CsrfToken`은 기본으로 **지연 로딩**되어, unsafe 메서드가 아니고 토큰을 렌더하지 않는 요청에서는 세션을 읽지 않습니다.
- 토큰 마스킹은 기본 **`XorCsrfTokenRequestAttributeHandler`** 가 맡습니다. 요청마다 난수를 섞어(요청마다 값이 바뀜) 응답 크기 기반 BREACH 공격을 막습니다. 클라이언트가 보낸 헤더 `X-CSRF-TOKEN` / `X-XSRF-TOKEN` 또는 파라미터 `_csrf`의 값을 디코딩해 저장된 토큰과 비교합니다.
- BREACH 보호를 끄려면 `CsrfTokenRequestAttributeHandler`를 쓰지만, 기본값을 굳이 끌 이유는 없습니다.
- SPA에서 쿠키 저장소를 쓸 때는 주의가 하나 있습니다. JS는 쿠키의 **평문 토큰**만 볼 수 있고 마스킹된 값은 보지 못하므로, 응답으로 내보낼 때는 Xor 핸들러, 요청에서 해석할 때는 평문 핸들러를 쓰는 커스텀 `CsrfTokenRequestHandler`가 필요합니다.

### 4.5 Fetch Metadata + 토큰을 겹친 필터 흐름

```mermaid
flowchart TD
  A["상태 변경 요청<br/>POST·PUT·PATCH·DELETE"] --> B{"Sec-Fetch-Site<br/>헤더 존재?"}
  B -->|"없음: 프록시 제거·구형 브라우저"| O{"Origin 또는 Referer<br/>허용 출처와 일치?"}
  B -->|"cross-site"| X["403 거부"]
  B -->|"same-site"| S{"형제 서브도메인<br/>신뢰 대상인가?"}
  B -->|"same-origin · none"| T{"CSRF 토큰<br/>일치?"}
  S -->|"아니오"| X
  S -->|"예"| T
  O -->|"아니오 · 없음"| X
  O -->|"예"| T
  T -->|"아니오"| X
  T -->|"예"| OK["컨트롤러 진행"]
```

### 4.6 Spring Security 7 CSRF 설정과 Fetch Metadata 필터

Spring Security에는 Fetch Metadata를 다루는 내장 필터가 없으므로 `CsrfFilter` 앞에 작은 필터를 하나 둡니다. **토큰 검증(`CsrfFilter`)은 끄지 않고 그대로 둡니다.**

```java
public final class FetchMetadataFilter extends OncePerRequestFilter {

  private static final Set<String> SAFE_METHODS = Set.of("GET", "HEAD", "OPTIONS", "TRACE");

  private final Set<String> trustedOrigins; // 형제 서브도메인 포함 허용 출처

  public FetchMetadataFilter(Set<String> trustedOrigins) {
    this.trustedOrigins = trustedOrigins;
  }

  @Override
  protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
      FilterChain chain) throws ServletException, IOException {
    if (SAFE_METHODS.contains(request.getMethod()) || isAllowed(request)) {
      chain.doFilter(request, response);
      return;
    }
    response.sendError(HttpStatus.FORBIDDEN.value(), "cross-site request blocked");
  }

  private boolean isAllowed(HttpServletRequest request) {
    String site = request.getHeader("Sec-Fetch-Site");
    if (site == null) {
      return originMatches(request);          // 구형 브라우저·프록시 제거 시 폴백
    }
    return switch (site) {
      case "same-origin", "none" -> true;     // 토큰 검증은 CsrfFilter가 이어서 수행
      case "same-site" -> originMatches(request);
      default -> false;                       // cross-site
    };
  }

  private boolean originMatches(HttpServletRequest request) {
    String origin = request.getHeader("Origin");
    if (origin == null) {
      String referer = request.getHeader("Referer");
      return referer != null && trustedOrigins.stream().anyMatch(referer::startsWith);
    }
    return trustedOrigins.contains(origin);
  }
}
```

`Referer`는 `startsWith`로 비교하면 `https://app.example.com.evil.com`이 통과할 수 있으니, 실제 코드에서는 `URI.create(referer)`로 origin(`scheme://host:port`)만 뽑아 정확히 비교합니다. `same-origin`·`none`을 통과시킨 뒤에는 `CsrfFilter`가 토큰을 확인하고, `same-site`는 `Origin`이 신뢰 목록에 있을 때만 통과시킨 뒤 역시 토큰을 확인합니다.

```java
@Bean
SecurityFilterChain webChain(HttpSecurity http) throws Exception {
  http
    .authorizeHttpRequests(auth -> auth.anyRequest().authenticated())
    .csrf(csrf -> csrf
        .csrfTokenRepository(CookieCsrfTokenRepository.withHttpOnlyFalse())
        .csrfTokenRequestHandler(new SpaCsrfTokenRequestHandler()))
    .addFilterBefore(new FetchMetadataFilter(Set.of(
        "https://app.example.com", "https://auth.example.com")), CsrfFilter.class)
    .headers(headers -> headers.frameOptions(frame -> frame.sameOrigin()));
  return http.build();
}

/** 응답으로 내보낼 때는 Xor, 헤더로 받을 때는 평문으로 해석한다. */
final class SpaCsrfTokenRequestHandler implements CsrfTokenRequestHandler {

  private final CsrfTokenRequestHandler plain = new CsrfTokenRequestAttributeHandler();
  private final CsrfTokenRequestHandler xor = new XorCsrfTokenRequestAttributeHandler();

  @Override
  public void handle(HttpServletRequest request, HttpServletResponse response,
      Supplier<CsrfToken> csrfToken) {
    this.xor.handle(request, response, csrfToken);
    csrfToken.get(); // 지연 토큰을 지금 로드해 쿠키에 내보낸다
  }

  @Override
  public String resolveCsrfTokenValue(HttpServletRequest request, CsrfToken csrfToken) {
    String headerValue = request.getHeader(csrfToken.getHeaderName());
    return (StringUtils.hasText(headerValue) ? this.plain : this.xor)
        .resolveCsrfTokenValue(request, csrfToken);
  }
}
```

### 4.7 CSRF 함정 표

| 함정 | 결과 | 대응 |
|---|---|---|
| 상태를 바꾸는 GET | `SameSite=Lax`·CSRF 토큰 우회 | 상태 변경은 unsafe 메서드만 |
| `csrf().disable()`을 SPA 전체에 | 쿠키 세션 인증이면 CSRF 노출 | Bearer 무상태 API에만 해제 |
| `SameSite` 미지정 | Chrome 2분 Lax-allowing-unsafe | 항상 명시 지정 |
| 자바스크립트가 `XSRF-TOKEN` 쿠키를 헤더로 복사하는데 Xor 핸들러 | 토큰 불일치 403 | `SpaCsrfTokenRequestHandler` |
| 형제 서브도메인을 same-site라며 전부 허용 | 서브도메인 XSS→CSRF | `Origin` 허용 목록 + 토큰 |
| 프록시가 `Sec-Fetch-*` 제거 | 헤더 없음 → 정책 미동작 | `Origin` + 토큰 폴백 |
| 로그인 폼 CSRF 미보호 | 로그인 CSRF(세션 고정) | `login` 요청에도 토큰 |
| CSRF 토큰을 URL에 포함 | Referer·로그 유출 | 헤더·hidden 필드만 |

## 5. 쿠키(SameSite·CHIPS)·COOP·COEP·CORP 격리

### 5.1 쿠키 속성 한 장 정리

| 속성 | 값 | 규칙 |
|---|---|---|
| `Secure` | — | HTTPS에서만 전송. `SameSite=None`이면 필수 |
| `HttpOnly` | — | JS에서 `document.cookie`로 안 보임. 세션·CSRF 쿠키의 기본 |
| `SameSite` | `Strict` / `Lax` / `None` | `None`은 `Secure` 필수. 항상 명시 |
| `Path` | `/` | `__Host-` 접두사면 반드시 `/` |
| `Domain` | 미지정 | 지정하면 모든 서브도메인에 공유. 세션 쿠키엔 **미지정** |
| `Max-Age` / `Expires` | 초 / 날짜 | 세션 쿠키는 생략 |
| `Partitioned` | — | CHIPS. 호스트 + 최상위 사이트로 이중 키. `Secure` 필수 |
| 접두사 | `__Host-` | `Secure` + `Path=/` + `Domain` 없음. 가장 강한 범위 제한 |
| 접두사 | `__Secure-` | `Secure` 필수 |

`Domain`을 생략하면 호스트 전용(host-only) 쿠키가 되어, 서브도메인에 같은 이름의 쿠키를 심어도 섞이지 않습니다. 그래서 세션 쿠키는 `__Host-session=...; Path=/; Secure; HttpOnly; SameSite=Lax`처럼 `Domain` 없이 쓰는 것이 기본입니다. Spring Boot에서는 `server.servlet.session.cookie.secure=true`, `http-only=true`, `same-site=lax`(또는 `strict`)로 명시합니다. 기본값에 맡기면 `SameSite`가 비어 브라우저 기본 동작(Chrome의 2분 예외 포함)에 의존하게 됩니다.

### 5.2 `SameSite`의 빈틈

- **`Strict`** 는 same-site 요청에만 쿠키를 보냅니다. 외부 링크를 눌러 들어오는 최상위 내비게이션에도 쿠키가 빠져 로그인 상태가 안 보이므로, 결제·계정 설정처럼 민감한 경로에만 쓰거나, 짧은 기간의 재진입 링크를 따로 둡니다.
- **`Lax`** 는 same-site + 최상위 GET 내비게이션에 쿠키를 보냅니다. 일반 웹 앱의 기본값입니다.
- **`None`** 은 교차 사이트 요청에도 보냅니다. `Secure` 필수이고, 서드파티 위젯·임베드에서만 씁니다. 브라우저 추적 제한 정책 때문에 `SameSite=None` 쿠키가 서드파티 iframe에서 사라지는 경우가 많으므로, 임베드용 세션은 CHIPS `Partitioned`를 함께 검토합니다.
- **미지정**은 최신 브라우저에서 `Lax`로 다뤄지지만, Chrome 계열은 `Set-Cookie` 후 **2분간** 최상위 교차 사이트 POST에도 쿠키를 보냅니다. "기본값이 Lax니 안전"이라는 말은 성립하지 않습니다.

### 5.3 CHIPS `Partitioned` 쿠키

CHIPS(Cookies Having Independent Partitioned State)는 쿠키를 **호스트 키 + 최상위 사이트**의 이중 키로 저장합니다. `https://widget.example`이 `https://shop-a.example` 페이지 안의 iframe에서 설정한 쿠키는 `(widget.example, shop-a.example)` 아래에만 저장되고, 같은 위젯이 `https://shop-b.example`에 임베드되면 다른 파티션의 쿠키를 봅니다. 교차 사이트 추적을 막으면서 임베드 위젯의 상태는 유지하는 절충입니다.

```http
Set-Cookie: widget_session=abc123; Secure; HttpOnly; SameSite=None; Path=/; Partitioned
```

- `Partitioned`는 **`Secure` 필수**이고, 교차 사이트 iframe에서 쓰려면 `SameSite=None`을 함께 적는 것이 권장됩니다.
- MDN 기준 Baseline 2025년 12월 진입. 최상위 문서에서도 설정할 수 있지만, 의도는 서드파티 임베드 상태 유지입니다.
- 파티션이 나뉘므로 한 사용자가 사이트 A와 사이트 B에서 각각 로그인 상태를 따로 갖습니다. "임베드 위젯에서 로그인 한 번으로 모든 사이트에 적용" 같은 설계는 성립하지 않습니다.
- CSRF 관점에서는 교차 사이트 임베드에서도 쿠키가 실릴 수 있으므로 4장의 토큰·Fetch Metadata 방어를 그대로 유지합니다.

### 5.4 COOP·COEP·CORP와 교차 출처 격리

| 헤더 | 값 | 효과 |
|---|---|---|
| `Cross-Origin-Opener-Policy` | `unsafe-none`(기본) | 창 참조 분리 없음 |
| | `same-origin` | 같은 출처 문서만 같은 브라우징 컨텍스트 그룹(BCG) 공유. `window.opener` 참조 차단 |
| | `same-origin-allow-popups` | 같은 출처는 공유하되, `window.open()`으로 연 교차 출처 팝업(`unsafe-none`)은 같은 BCG에 허용 |
| | `noopener-allow-popups` | 같은 출처라도 열린 문서와 참조를 끊음 |
| `Cross-Origin-Embedder-Policy` | `unsafe-none`(기본) | 제한 없음 |
| | `require-corp` | 페이지가 불러오는 모든 교차 출처 리소스가 CORP 헤더나 CORS를 제공해야 함 |
| | `credentialless` | 자격 증명 없는 교차 출처 요청으로 허용(조건부) |
| `Cross-Origin-Resource-Policy` | `same-origin` / `same-site` / `cross-origin` | 이 응답을 다른 출처 문서가 `<img>`·`<script>` 등으로 불러올 수 있는지 |

- **COOP는 창 참조를 끊어 XS-Leak(교차 출처 창 핸들로 상태를 추론하는 공격)을 막습니다.** `same-origin`은 `window.open`으로 연 문서와 `window.opener` 참조를 모두 끊습니다. OAuth·결제 팝업이 `window.opener.postMessage`로 결과를 돌려주는 구조라면 `same-origin`에서는 메시지가 끊기므로 **`same-origin-allow-popups`** 를 씁니다. [OAuth 2.0·OIDC와 BFF](/posts/oauth2-oidc-pkce-bff-design/)의 리다이렉트 흐름과 겹치는 지점입니다.
- **교차 출처 격리(cross-origin isolated)** 는 `COOP: same-origin` + `COEP: require-corp`(또는 `credentialless`) 조합으로 켜지고, `Permissions-Policy: cross-origin-isolated=(self)` 허용 목록(기본 `self`)이 이 노출을 제어합니다. 이 상태에서만 `SharedArrayBuffer`와 고정밀 `Performance.now()`(해상도 제한 해제) 같은 기능을 쓸 수 있습니다. [분산 ID 글](/posts/distributed-id-uuidv7-tsid-snowflake-design/)에서 다룬 UUID v7·TSID 생성기를 브라우저에서 돌리는 것과는 무관하지만, WASM·오디오·동영상 편집기처럼 `SharedArrayBuffer`가 필요한 도구는 이 조합이 전제입니다.
- **`COEP: require-corp`는 페이지를 깨뜨리기 쉽습니다.** 교차 출처 CDN 이미지·폰트·스크립트가 `Cross-Origin-Resource-Policy: cross-origin`을 보내거나 CORS를 허용하지 않으면 로드가 막힙니다. 그래서 필요한 경로(예: `/editor/`)에만 격리를 켜고, 그 경로가 쓰는 CDN 리소스에 CORP 헤더를 다는 순서로 배포합니다.
- **CORP는 `no-cors` 로드 자체를 막는 헤더**입니다. `same-origin`이면 다른 출처의 `<img>`·`<script>`가 이 응답을 읽지 못합니다. CORS로 허용된 fetch 요청에는 영향이 없습니다. API 응답에는 `same-origin`, 공개 CDN 자산에는 `cross-origin`을 명시합니다.

### 5.5 배포 순서와 함정

1. `nosniff`·`X-Frame-Options`·`Referrer-Policy`·`HSTS` → 깨지는 것 없음, 먼저.
2. CORS 허용 목록 정리와 `Vary: Origin` → 브라우저 콘솔 오류 모니터링.
3. CSP Report-Only → 위반 집계 → nonce+`strict-dynamic` 적용.
4. `COOP: same-origin-allow-popups` → OAuth·결제 팝업 점검.
5. `CORP` → 교차 출처 임베드가 필요한 응답만 `cross-origin`.
6. `COEP: require-corp` → 필요한 경로에만, 리소스 CORP 확인 후.

## 6. Spring Security 7·Nginx 실무 설정과 체크리스트

### 6.1 한 화면 설정 예시 — `SecurityFilterChain`

```java
@Configuration
@EnableWebSecurity
public class SecurityConfig {

  @Bean
  SecurityFilterChain web(HttpSecurity http) throws Exception {
    http
      .authorizeHttpRequests(auth -> auth
        .requestMatchers("/css/**", "/js/**", "/img/**").permitAll()
        .anyRequest().authenticated())
      .cors(cors -> cors.configurationSource(corsConfigurationSource()))
      .csrf(csrf -> csrf
        .csrfTokenRepository(CookieCsrfTokenRepository.withHttpOnlyFalse())
        .csrfTokenRequestHandler(new SpaCsrfTokenRequestHandler()))
      .addFilterBefore(new FetchMetadataFilter(Set.of("https://app.example.com")),
        CsrfFilter.class)
      .headers(headers -> headers
        .contentSecurityPolicy(csp -> csp
          .policyDirectives("default-src 'self'; script-src 'self'; style-src 'self'; "
              + "img-src 'self' data:; connect-src 'self'; object-src 'none'; "
              + "base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
          .reportOnly())                    // 3장의 단계 배포 중에는 Report-Only
        .frameOptions(frame -> frame.sameOrigin())
        .httpStrictTransportSecurity(hsts -> hsts
          .includeSubDomains(true)
          .preload(false)
          .maxAgeInSeconds(63072000))       // 2년. preload는 서브도메인 전부 HTTPS 확인 후
        .referrerPolicy(ref -> ref.policy(
          ReferrerPolicyHeaderWriter.ReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN))
        .permissionsPolicy(perms -> perms
          .policy("camera=(), microphone=(), geolocation=(), payment=()"))
        .crossOriginOpenerPolicy(coop -> coop.policy(
          CrossOriginOpenerPolicyHeaderWriter.CrossOriginOpenerPolicy.SAME_ORIGIN_ALLOW_POPUPS))
        .crossOriginResourcePolicy(corp -> corp.policy(
          CrossOriginResourcePolicyHeaderWriter.CrossOriginResourcePolicy.SAME_ORIGIN)));
    return http.build();
  }

  UrlBasedCorsConfigurationSource corsConfigurationSource() {
    CorsConfiguration config = new CorsConfiguration();
    config.setAllowedOrigins(List.of("https://app.example.com"));
    config.setAllowedMethods(List.of("GET", "POST", "PUT", "PATCH", "DELETE"));
    config.setAllowedHeaders(List.of("Content-Type", "X-CSRF-TOKEN"));
    config.setAllowCredentials(true);
    config.setMaxAge(1800L);
    UrlBasedCorsConfigurationSource source = new UrlBasedCorsConfigurationSource();
    source.registerCorsConfiguration("/api/**", config);
    return source;
  }
}
```

여기서 `crossOriginEmbedderPolicy`는 일부러 넣지 않았습니다. `require-corp`는 교차 출처 리소스가 CORP를 안 보내면 페이지를 깨뜨리므로, `SharedArrayBuffer`가 필요한 경로에만 별도 설정으로 켭니다.

### 6.2 `application.yml` — 프록시 뒤 HSTS와 세션 쿠키

```yaml
server:
  forward-headers-strategy: framework   # X-Forwarded-Proto를 신뢰해 request.isSecure()가 true가 된다
  servlet:
    session:
      cookie:
        name: __Host-SESSION
        secure: true
        http-only: true
        same-site: lax                  # 브라우저 기본에 맡기지 말고 명시
        path: /
        # domain은 비워 둔다 (__Host- 접두사는 Domain 미지정 필수)
```

`forward-headers-strategy`를 빼먹으면 TLS를 프록시에서 종료한 뒤 앱이 `request.isSecure()`를 false로 판정해 Spring Security의 HSTS 헤더가 나가지 않고, `Secure` 쿠키 설정과 리다이렉트 URL 생성도 어긋납니다. [TLS 1.3·mTLS 글](/posts/tls-mtls-cert-manager-production-design/)의 프록시 구성과 함께 확인할 부분입니다.

### 6.3 Nginx 헤더 설정

```nginx
# /etc/nginx/snippets/security-headers.conf
# 주의: add_header는 현재 블록에 하나라도 있으면 상위 블록 값을 상속하지 않는다.
add_header Strict-Transport-Security "max-age=63072000; includeSubDomains" always;
add_header X-Content-Type-Options "nosniff" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;

server {
    listen 443 ssl;
    http2 on;
    server_name api.example.com;
    server_tokens off;

    # 앱이 보내는 같은 헤더는 숨겨 중복을 막는다 (엣지 소유 헤더만)
    proxy_hide_header X-Content-Type-Options;
    proxy_hide_header X-Frame-Options;

    location / {
        include /etc/nginx/snippets/security-headers.conf;
        proxy_pass http://app:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}

server {
    listen 80;
    server_name api.example.com;
    return 301 https://$host$request_uri;
}
```

- HSTS는 HTTPS 서버 블록에만 둡니다. HTTP 응답에 HSTS를 보내도 브라우저는 무시합니다.
- `always`가 없으면 4xx·5xx 응답에서 헤더가 빠집니다.
- CSP는 앱이 nonce와 함께 만들므로 Nginx에서 `add_header Content-Security-Policy`를 추가하지 않습니다.
- 정적 사이트처럼 앱이 없는 경우에만 Nginx가 CSP를 직접 붙입니다. 그때는 `default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'` 정도의 정적 정책이면 충분합니다.
- CDN 뒤라면 CDN이 헤더를 덮어쓰지 않는지 함께 확인합니다. [Kubernetes Gateway API](/posts/kubernetes-gateway-api-design/)의 HTTPRoute 필터처럼 게이트웨이 레벨에서 헤더를 조작하는 계층이 하나 더 끼어드는 경우가 있습니다.

### 6.4 배포 순서와 검증 명령

```bash
# 응답 헤더 한눈에 보기 (리다이렉트 추적)
curl -sSIL https://api.example.com/ | grep -iE '^(HTTP/|content-security|strict-transport|x-frame|x-content-type|referrer-policy|permissions-policy|cross-origin)'

# 사전 요청이 인증 없이 통과하는지
curl -sS -i -X OPTIONS https://api.example.com/api/orders \
  -H 'Origin: https://app.example.com' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type,x-csrf-token'

# 교차 사이트 상태 변경 요청이 막히는지 (브라우저에서 재현)
# DevTools 콘솔: fetch('https://api.example.com/api/orders', {method:'POST', credentials:'include', mode:'no-cors'})
```

- 응답에 `Vary: Origin`이 있는지, 사전 요청에 `Access-Control-Allow-Origin`과 `Access-Control-Allow-Credentials`가 정확한 출처 값으로 오는지 확인합니다.
- CSP 위반은 브라우저 콘솔과 `/csp-report` 수집기 양쪽에서 봅니다.
- 배포 후에는 보안 헤더 검사 도구로 점수를 매기기보다, **우리 정책 표와 응답이 한 줄씩 같은지** 비교합니다.

### 6.5 실무 체크리스트 12항목

1. 위협 모델과 헤더 **소유 지점**(앱 vs 엣지)을 정하고 중복 헤더를 없앴다.
2. Spring Security 기본 헤더 7종을 유지하고, 정적 리소스만 `Cache-Control`을 덮어쓴다.
3. TLS 프록시 뒤에서 `server.forward-headers-strategy=framework`로 HSTS가 빠지지 않게 했다.
4. HSTS는 `max-age` 1년 이상 + `includeSubDomains`, `preload`는 모든 서브도메인이 HTTPS일 때만.
5. CORS는 고정 허용 목록 정확 일치 + `Vary: Origin`, 반사·`null`·느슨한 패턴 금지.
6. 자격 증명 요청에 `*`를 쓰지 않고, `allowedOriginPatterns`를 쓴다면 `allowedOrigins`만큼 좁게.
7. CSP는 Report-Only로 위반을 모은 뒤 `nonce` + `strict-dynamic`으로 적용했다.
8. CSP에 `object-src 'none'`·`base-uri 'none'`·`frame-ancestors 'none'`을 직접 적었다.
9. 상태 변경 요청에 Fetch Metadata 차단 + `Origin` 폴백 + CSRF 토큰을 겹쳤고, 쿠키 세션이면 `csrf`를 끄지 않았다.
10. 쿠키는 `Secure; HttpOnly; SameSite`를 명시하고 세션은 `__Host-` 접두사, 교차 사이트 임베드는 `Partitioned`.
11. COOP는 팝업 흐름에 맞춰 `same-origin-allow-popups`, COEP는 필요한 경로에만, CORP는 응답별로 지정.
12. 헤더 회귀 검사(curl·검사 스크립트)와 CSP 보고 알림을 CI·모니터링에 넣었다.

### 6.6 마무리

보안 헤더는 한 번 붙이면 끝나는 설정이 아니라, 앱이 커질 때마다 함께 다시 봐야 하는 계약입니다. 새 CDN을 붙이면 CSP의 `connect-src`와 CORP가 따라가야 하고, OAuth 팝업을 넣으면 COOP 값이 바뀌고, SPA로 옮기면 CSRF 토큰 핸들러가 필요해집니다. 그래서 순서는 늘 같습니다 — **위협 모델 → 헤더 소유 지점 → Report-Only로 관측 → 적용 → 회귀 검사**. [웹훅 서명 검증](/posts/webhook-design/)이나 [HTTP 캐싱](/posts/http-caching-cdn-design/), [에러 응답의 Problem Details](/posts/spring-boot-error-handling-problem-details/)처럼 이 글의 헤더들과 맞물리는 주제는 각각의 글에서 이어서 다룹니다.
