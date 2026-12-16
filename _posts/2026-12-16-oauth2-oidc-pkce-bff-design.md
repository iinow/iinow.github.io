---
layout: post
title: "OAuth 2.0과 OIDC 실무 설계 — PKCE, state·nonce·iss 방어, BFF 패턴과 Spring Security 7까지"
summary: "소셜 로그인을 붙인 다음 날 남의 계정으로 로그인되는 문의가 왔습니다. OAuth 2.1이 바꾼 기본값, 코드가 새도 토큰이 되지 않게 하는 PKCE, 공격별 방어 4겹, RFC 10017 BFF와 CSRF 함정, Spring Security 7 기본값까지 정리합니다."
image: /img/og/oauth2-oidc-pkce-bff-design.png
image_alt: "OAuth 2.0과 OIDC 실무 설계 — PKCE, state·nonce·iss 방어, BFF 패턴과 Spring Security 7까지"
category: 개발
lang: ko
ref: oauth2-oidc-pkce-bff-design
---

<dl class="facts">
  <div><dt>PKCE</dt><dd>S256</dd></div>
  <div><dt>verifier</dt><dd class="long">43~128</dd></div>
  <div><dt>방어</dt><dd>4<small>겹</small></dd></div>
  <div><dt>쿠키</dt><dd class="long">__Host-</dd></div>
</dl>

## “제 계정에 남의 주문이 보여요”

구글 로그인을 붙인 다음 날 고객센터로 문의가 왔습니다. “로그인했더니 다른 사람 주문 내역이 보여요.” 세션은 정상이었고, 토큰도 정상이었고, 로그에도 오류가 없었습니다. 사용자는 **공격자의 계정으로 로그인된 상태**였습니다.

원인은 `state` 파라미터였습니다. 콜백에서 `code`만 꺼내 토큰으로 바꾸고, `state`는 아예 보내지 않았습니다. 공격자는 자기 브라우저에서 로그인을 시작해 받은 `code`를 피해자에게 보냈고, 피해자의 브라우저가 그 코드를 교환해 공격자의 계정으로 로그인했습니다. 피해자가 주문을 넣으면 공격자 계정에 쌓입니다. OWASP가 말하는 **로그인 CSRF**이고, OAuth 2.0 초기 구현에서 지금도 가장 자주 나오는 결함입니다.

같은 주에 세 가지가 더 있었습니다.

1. **Implicit Grant로 받은 액세스 토큰이 브라우저 히스토리에 남았습니다.** `response_type=token`은 2026년 기준으로 이미 표준에서 제거된 흐름입니다.
2. **리다이렉트 URI 검증이 접두사 비교였습니다.** `https://app.example.com/callback.evil.com`이 통과했습니다.
3. **BFF 프록시가 클라이언트가 준 URL을 그대로 호출했습니다.** 사내 주소를 넣어 보니 그대로 응답이 돌아왔습니다.

세 가지 모두 “OAuth를 붙였다”가 아니라 “OAuth를 붙인 것처럼 보이게 만들었다”에 가깝습니다. 이 글은 **2026년의 기준선**에서 다시 정리합니다.

1. **OAuth 2.1과 RFC 9700·RFC 10017이 바꾼 기본값** (1장)
2. **Authorization Code + PKCE** (2장)
3. **공격 4종과 방어 4겹 — PKCE·state·nonce·iss** (3장)
4. **브라우저 앱 구조: SPA 토큰 보관 vs BFF** (4장)
5. **BFF의 쿠키와 CSRF 함정** (5장)
6. **Spring Boot 4.0 + Spring Security 7.0 실무** (6장)
7. **소셜 로그인·계정 통합 함정** (7장)
8. **운영 체크리스트** (8장)

## 1. OAuth 2.1과 RFC 9700·RFC 10017이 바꾼 기본값

2026년 12월 기준 OAuth 2.0의 최신 초안은 `draft-ietf-oauth-v2-1-18`입니다. 이 초안은 실무에서 쌓인 모범 관행을 흡수해서, **2.0에서 “쓸 수 있었던 것” 상당수를 “할 수 없는 것”으로** 바꿨습니다. 그 근거가 된 문서가 둘 있습니다.

- **RFC 9700 — OAuth 2.0 Security Best Current Practice.** OAuth 2.0 스펙 자체는 그대로 두고, 보안 관점의 필수·권장 사항을 BCP로 정리했습니다. Implicit·ROPC 제거, 리다이렉트 URI 정확 일치, PKCE 필수화가 여기서 옵니다.
- **RFC 10017 — OAuth 2.0 for Browser-Based Applications** (2026년 8월, BCP 212). 브라우저에서 도는 앱이 토큰을 어떻게 다뤄야 하는지를 처음으로 표준 문서로 정리했고, **BFF(Backend for Frontend)를 표준 아키텍처로 명시**했습니다.

| 항목 | OAuth 2.0 (RFC 6749) | 2026년 기준 (2.1 / RFC 9700) |
|---|---|---|
| Implicit Grant (`response_type=token`) | 허용 | **제거** (RFC 9700 §2.1.2) |
| ROPC (`grant_type=password`) | 허용 | **제거** (RFC 9700 §2.4) |
| PKCE | public client의 선택 사항 | **모든 클라이언트 필수**, `S256`만 |
| `code_challenge_method=plain` | 허용 | **명시적 금지** |
| `redirect_uri` 매칭 | 등록값과 “비교” | **정확 문자열 일치** (RFC 9700 §4.1.3) |
| 토큰 요청의 `redirect_uri` | 필수 | **제거** (인가 요청에만) |
| 쿼리 스트링 Bearer 토큰 (`?access_token=`) | 허용 | **금지** (`Authorization` 헤더만) |
| Refresh Token 회전 | 선택 | public client **필수** (RFC 9700 §4.14.2) |

### 1.1 Implicit이 사라진 이유는 “토큰을 못 숨겨서”다

Implicit은 리다이렉트 응답의 `#` 프래그먼트에 액세스 토큰을 담아 보냅니다. 프래그먼트는 서버로 전송되지 않으니 “안전해 보이지만”, 브라우저 안에서는 전부 노출됩니다. 히스토리에 남고, `window.location`을 읽는 모든 스크립트가 볼 수 있고, 확장 프로그램·화면 녹화·브라우저 동기화 기록에도 남습니다. 액세스 토큰을 브라우저 JS가 반드시 읽어야 하는 구조라면, 그 구조 자체를 바꾸는 게 답입니다(4장 BFF).

현재는 프래그먼트로 토큰을 받는 흐름 대신 **Authorization Code + PKCE**를 씁니다. 코드는 한 번만 쓸 수 있고, 코드만으로는 토큰이 되지 않습니다.

### 1.2 `redirect_uri`는 “정확히 같아야” 통과한다

문자열 비교의 함정은 부분 일치입니다. RFC 9700 §4.1.3은 등록된 URI와 요청 URI가 **정확히 일치**해야 한다고 못 박습니다. 경로 접두사 비교, 와일드카드, 서브도메인 허용은 모두 열린 리다이렉트로 이어집니다.

| 등록값 | 요청값 | 결과 |
|---|---|---|
| `https://app.example.com/callback` | `https://app.example.com/callback` | 통과 |
| `https://app.example.com/callback` | `https://app.example.com/callback/../evil` | **거부** (정확 일치 아님) |
| `https://app.example.com/callback` | `https://app.example.com/callback.evil.com` | **거부** (접두사 비교를 하면 통과해 버린다) |
| `https://app.example.com/callback` | `https://app.example.com/callback?x=1` | 거부 (쿼리까지 일치해야 한다) |
| `https://app.example.com` | `https://app.example.com/anything` | 거부 (`/`까지 명시한다) |

운영에서 흔히 맞는 함정이 하나 더 있습니다. **프록시·로드밸런서 뒤에서 애플리케이션이 자기 주소를 `http`로 인식**하는 경우입니다. 인가 서버에는 `https://...`로 등록했는데 앱은 `http://...`로 `redirect_uri`를 만들면 정확 일치에서 떨어집니다. 6장에서 다룹니다.

### 1.3 토큰 요청에서 `redirect_uri`가 빠졌다

OAuth 2.0에서는 토큰 엔드포인트에도 `redirect_uri`를 함께 보내야 했습니다. 2.1은 이 파라미터를 토큰 요청에서 **제거**했습니다. 인가 요청에서 이미 검증했고, 토큰 요청에 또 넣으면 인가 서버 구현마다 요구가 갈려 클라이언트가 깨지기 때문입니다. 오래된 라이브러리가 계속 보내고 있다면, 인가 서버가 무시할 수도 있고 400을 줄 수도 있습니다. 통합 테스트에서 한 번 확인해 두세요.

## 2. Authorization Code + PKCE

PKCE(Proof Key for Code Exchange, RFC 7636)는 한 문장으로 이렇습니다. **인가 요청 때 비밀값의 해시만 보내고, 토큰 요청 때 원본을 보내서 코드와 같은 클라이언트를 묶는다.**

```mermaid
sequenceDiagram
  autonumber
  participant B as 브라우저
  participant C as 클라이언트 또는 BFF
  participant AS as 인가 서버
  Note over C: code_verifier 32바이트 난수 생성<br/>code_challenge = BASE64URL(SHA256(verifier))<br/>state·nonce 생성 후 세션에 저장
  B->>C: 로그인 시작
  C-->>B: 302 인가 요청<br/>client_id·redirect_uri·state·nonce·code_challenge
  B->>AS: 인가 요청
  AS-->>B: 로그인·동의 화면
  B->>AS: 사용자 인증
  AS-->>B: 302 콜백<br/>code·state·iss 전달
  B->>C: 콜백 처리
  C->>C: state 를 세션 값과 비교
  C->>C: iss 를 메타데이터 issuer 와 문자열 비교
  C->>AS: 토큰 요청<br/>code + code_verifier + 클라이언트 인증
  AS->>AS: 저장한 challenge 와 SHA256(verifier) 비교
  AS-->>C: access_token·id_token·refresh_token
  C->>C: id_token 검증<br/>서명·iss·aud·exp·nonce
  C-->>B: __Host- 세션 쿠키만 발급
```

### 2.1 `code_verifier`는 43~128자, 32바이트 난수에서 시작한다

스펙의 규칙은 단순합니다.

- `code_verifier`는 `[A-Za-z0-9-._~]` 문자 43~128자
- `code_challenge = BASE64URL(SHA256(ASCII(code_verifier)))`
- `code_challenge_method`는 `S256` (2.1에서는 `plain` 금지)

32바이트를 CSPRNG로 뽑아 base64url로 인코딩하면 패딩 없이 정확히 43자가 됩니다. 권장 길이의 하한이 여기서 나옵니다.

```java
byte[] bytes = new byte[32];
new SecureRandom().nextBytes(bytes);
String verifier = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes); // 43자
String challenge = Base64.getUrlEncoder().withoutPadding().encodeToString(
    MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII)));
```

Spring Security를 쓰면 이 코드를 직접 쓰지 않아도 됩니다. 6장에서 보듯 **Spring Security 7.0은 모든 `authorization_code` 클라이언트에 PKCE를 기본으로 켭니다.**

### 2.2 PKCE가 막는 것과 못 막는 것

PKCE는 코드 탈취를 “코드가 쓸모없게” 만들어 막습니다. 공격자가 `code`를 가로채도 `code_verifier`를 모르면 토큰 요청이 실패합니다.

하지만 PKCE가 만능은 아닙니다.

- **세션에 묶는 역할은 하지 않습니다.** 공격자가 자기 `code`와 자기 `verifier`를 피해자 브라우저에 주입하면(코드 인젝션), PKCE 검증은 통과합니다. 그건 `nonce`가 잡습니다.
- **인가 서버가 PKCE를 실제로 검증해야 합니다.** 오래된 인가 서버는 `code_challenge`를 받고도 무시하는 경우가 있습니다. 통합할 때 “challenge 없이 코드를 교환하면 실패하는지”를 한 번 확인해야 합니다.

### 2.3 실무 함정 셋

1. **매 인가 요청마다 새 `verifier`.** 재사용하면 한 번 새어 나간 verifier가 이후 모든 흐름에 유효해집니다.
2. **세션(또는 서명된 쿠키)에 묶어 저장.** verifier를 `localStorage`에 두면 XSS 앞에서 PKCE의 이점이 사라집니다. 서버 세션이나 `__Host-` 쿠키에 넣고, 콜백에서 한 번 쓰고 지웁니다.
3. **실패를 조용히 넘기지 않기.** `code_verifier` 불일치는 400 `invalid_grant`로 옵니다. 이걸 “로그인 실패”로 뭉뚱그리면 설정 오류를 몇 달째 못 찾습니다.

## 3. 공격 4종과 방어 4겹 — PKCE·state·nonce·iss

네 파라미터는 비슷해 보이지만 **막는 공격이 다르고, 검증하는 주체와 시점도 다릅니다.** 이걸 구분하지 않으면 “PKCE 넣었으니 state는 빼도 되겠지” 같은 판단이 나옵니다.

| 공격 | 무엇을 노리나 | 방어 | 검증 주체 · 시점 |
|---|---|---|---|
| **Authorization Code Interception** | 리다이렉트에서 `code`를 가로채 토큰으로 교환 | **PKCE** (`S256`) | 인가 서버 · 토큰 발급 전 |
| **Authorization Code Injection** | 공격자 `code`를 피해자 세션에 주입 | **PKCE**(AS 선차단) + **`nonce`**(클라이언트 사후) | AS · 클라이언트(ID Token 수신 후) |
| **Login CSRF** | 피해자를 공격자 계정으로 로그인시켜 입력을 훔침 | **`state`** 세션 트랜잭션 바인딩 | 클라이언트 · 콜백에서 코드 교환 전 |
| **Mix-up Attack** | 다중 인가 서버 환경에서 code를 다른 AS로 보냄 | **`iss`** (RFC 9207) | 클라이언트 · 콜백에서 |

```mermaid
flowchart TB
  A["공격자가 노리는 것"] --> B{"무엇을 훔치나"}
  B -->|"리다이렉트의 code"| C["PKCE<br/>verifier 없이는 교환 실패"]
  B -->|"공격자 자신의 code"| D["세션에 묶인 state<br/>+ nonce 사후 검증"]
  B -->|"사용자의 로그인 상태"| E["state 트랜잭션 바인딩<br/>로그인 CSRF 차단"]
  B -->|"다중 AS 사이의 code"| F["RFC 9207 iss<br/>메타데이터 issuer 와 비교"]
  C --> G["인가 서버가 선차단"]
  D --> H["클라이언트가 ID Token 에서 nonce 확인"]
  E --> I["콜백에서 state 불일치면 400"]
  F --> J["iss 문자열 비교 후 교환"]
```

### 3.1 `state` — 로그인 CSRF의 유일한 방어

`state`는 **인가 요청과 콜백을 같은 트랜잭션으로 묶는 값**입니다. 규칙은 세 가지입니다.

- 요청마다 새 난수(128비트 이상)를 만들고, 사용자 세션(또는 서명된 쿠키)에 저장합니다.
- 콜백에서 **코드를 교환하기 전에** 비교합니다. 교환 뒤에 비교하면 늦습니다.
- 비교는 상수 시간으로, 실패하면 400으로 끝냅니다. “무시하고 진행”이 있으면 `state`가 없는 것과 같습니다.

`state`에는 **평문 민감 정보를 넣지 마세요.** 돌아올 경로(`returnTo=/orders/42`) 정도는 괜찮지만, 그 경로도 서버에서 화이트리스트 검증해야 열린 리다이렉트가 되지 않습니다. `scope`도 마찬가지입니다. 클라이언트가 `scope`를 조작해 권한을 넓히려는 시도(`scope` 변조)는 인가 서버가 막아야 하지만, 클라이언트도 받은 토큰의 `scope`를 확인해야 합니다.

### 3.2 `nonce` — OIDC에서만, 그리고 사후 검증

`nonce`는 OIDC의 파라미터입니다. 인가 요청에 넣으면 인가 서버가 **ID Token의 `nonce` 클레임에 그대로 되돌려** 줍니다. 클라이언트는 ID Token을 받은 뒤 서명을 검증하고, `nonce`가 자기 세션 값과 같은지 확인합니다.

PKCE와의 차이가 중요합니다. **PKCE는 인가 서버가 토큰을 발급하기 전에 막고, `nonce`는 클라이언트가 토큰을 받은 뒤에 막습니다.** 그래서 코드 인젝션처럼 “이미 발급된 정상 토큰이 엉뚱한 세션에 들어오는” 공격에는 `nonce`의 사후 검증이 필요합니다. `nonce`는 한 번 쓰고 지웁니다.

`nonce`는 `openid` 스코프가 있을 때만 의미가 있습니다. 순수 OAuth 2.0(스코프에 `openid` 없음)에는 ID Token이 없으니 `nonce`도 없습니다. 그 경우 코드 인젝션 방어는 PKCE와 세션 바인딩에 의존합니다.

### 3.3 `iss` — 다중 인가 서버에서의 mix-up

Mix-up 공격은 **인가 서버가 두 개 이상**일 때 성립합니다. 예를 들어 사내 IdP와 외부 IdP를 함께 지원하는 앱에서, 공격자가 피해자의 흐름을 자기 IdP 쪽으로 섞어 code를 다른 AS에 전달하게 만듭니다.

RFC 9207은 인가 응답에 **`iss` 파라미터**를 넣도록 정의합니다. 클라이언트는 메타데이터의 `issuer` 값과 **단순 문자열 비교**로 확인하면 됩니다. 인가 서버가 지원하는지는 메타데이터의 `authorization_response_iss_parameter_supported: true`로 확인합니다.

```json
{
  "issuer": "https://idp.example.com",
  "authorization_endpoint": "https://idp.example.com/oauth2/authorize",
  "token_endpoint": "https://idp.example.com/oauth2/token",
  "authorization_response_iss_parameter_supported": true
}
```

지원하지 않는 인가 서버만 쓴다면 `iss` 검증은 건너뛰되, **그 사실을 설정에 남기세요.** 나중에 IdP를 하나 더 붙이는 순간이 위험해집니다.

## 4. 브라우저 앱 구조 — SPA 토큰 보관 vs BFF

여기서부터는 “어떤 파라미터를 검증하나”가 아니라 **토큰을 어디에 두나**의 문제입니다. RFC 10017이 이 논의를 정리했습니다.

### 4.1 RFC 10017이 BFF에 준 세 가지 책임

BFF는 프론트엔드의 일부로 서버에서 도는 컴포넌트입니다. 표준 문서가 정리한 책임은 셋입니다(§6.1).

1. **Confidential Client로 인가 서버와 통신한다.** 클라이언트 자격 증명을 서버가 갖고, 브라우저는 흐름을 시작만 한다.
2. **액세스·리프레시 토큰을 쿠키 세션에 묶어 보관하고, 브라우저에 노출하지 않는다.**
3. **리소스 서버로 요청을 프록시할 때 세션 쿠키를 제거하고, 액세스 토큰을 붙여 전달한다.**

이 구조에서 XSS가 나도 토큰은 없다는 점이 핵심입니다. 공격자는 여전히 사용자 브라우저에서 BFF로 요청을 보낼 수 있지만, `HttpOnly` 쿠키는 읽을 수 없으므로 “클라이언트 하이재킹”에서 “세션 하이재킹”으로 확대되지 않습니다.

```mermaid
flowchart TB
  A["브라우저 SPA<br/>토큰 없음"] -->|"fetch /api/orders<br/>+ __Host- 세션 쿠키"| B["BFF<br/>Confidential Client"]
  B --> C{"세션 유효한가"}
  C -->|"아니오"| D["401 + 로그인 시작"]
  C -->|"예"| E["세션 쿠키 제거<br/>Authorization Bearer 추가"]
  E --> F{"아웃바운드 화이트리스트<br/>호스트·경로·메서드"}
  F -->|"불일치"| G["403 거부"]
  F -->|"일치"| H["리소스 서버"]
  H -->|"200"| B
  B -->|"응답 본문만"| A
  C -->|"토큰 만료"| I["refresh_token 으로 재발급<br/>실패하면 세션 폐기"]
  I --> E
```

### 4.2 세 가지 저장 위치 비교

| | `localStorage` | 메모리 + 쿠키 | BFF |
|---|---|---|---|
| XSS 발생 시 토큰 | 즉시 탈취 | 탭이 살아 있는 동안 노출 | **토큰 자체가 없음** |
| 새로고침 유지 | 쉬움 | 어려움(재로그인·조용한 갱신) | 쉬움 |
| CSRF 노출 | 없음(쿠키 미사용) | 있음 | **있음 — 설계로 막아야 함** |
| 다중 탭·다중 기기 | 쉬움 | 어려움 | 쉬움 |
| 백엔드 비용 | 없음 | 없음 | 프록시 계층 하나 추가 |
| 리소스 서버 CORS | 필요 | 필요 | **불필요**(같은 출처) |

표의 마지막 줄이 실무에서 BFF를 고르는 이유이기도 합니다. BFF를 두면 브라우저는 자기 출처의 `/api/*`만 호출하고, 리소스 서버는 CORS를 열 필요가 없습니다. 대신 **프록시가 공격 표면**이 되고(5장), CSRF 방어를 직접 설계해야 합니다.

### 4.3 BFF를 고르지 않아도 되는 경우

모든 서비스에 BFF가 필요한 건 아닙니다.

- **토큰을 서버에서만 쓰는 전통적 웹 앱**(세션 쿠키 + 서버 사이드 렌더링)은 이미 그 구조입니다.
- **토큰 수명이 매우 짧고 범위가 좁은 공개 API 호출**은 브라우저에서 직접 호출해도 됩니다. 다만 그때도 PKCE와 정확한 리다이렉트 URI는 필수입니다.
- **모바일 앱**은 브라우저가 아니라 OS의 보안 저장소를 씁니다. RFC 8252(네이티브 앱)의 영역이라 이 글의 범위 밖입니다.

판단 기준은 하나입니다. **그 토큰이 새면 무엇을 할 수 있는가.** 결제·개인정보·관리자 기능이 걸려 있으면 BFF를 기본으로 두고, 정적 콘텐츠 조회 정도면 SPA 직접 호출도 선택지입니다.

## 5. BFF의 쿠키와 CSRF 함정

BFF는 토큰을 브라우저에서 없앤 대신 **세션 쿠키**를 브라우저에 둡니다. 그 쿠키가 곧 인증이므로, 쿠키 보안이 곧 인증 보안입니다.

### 5.1 쿠키 속성 (§6.1.3.2)

| 속성 | 값 | 이유 |
|---|---|---|
| `Secure` | **MUST** | 평문 HTTP 전송 차단 |
| `HttpOnly` | **MUST** | JS에서 읽지 못하게 |
| `SameSite` | `Strict` (SHOULD) | 크로스사이트 요청에 쿠키 미전송 |
| `Path` | `/` (SHOULD) | 경로별 누락 방지 |
| `Domain` | **설정하지 않음** (SHOULD NOT) | 서브도메인과 공유하지 않음 |
| 이름 접두사 | `__Host-` 권장 | 서브도메인이 덮어쓰지 못하게 |
| 클라이언트 사이드 세션 | **암호화** 권장 | 토큰이 쿠키에 평문으로 남지 않게 |

`Domain`을 비우고 `__Host-` 접두사를 쓰면, 쿠키는 그 호스트에만 묶입니다. 서브도메인 하나가 뚫려도(`foo.example.com`의 XSS) 세션 쿠키를 덮어쓰거나 읽을 수 없습니다. 서버 사이드 세션이 아니라 **토큰을 쿠키에 담는 클라이언트 사이드 세션**을 쓴다면 쿠키 암호화는 선택이 아니라 기본으로 두세요.

### 5.2 `SameSite=Strict`가 뚫리는 조건

`SameSite`는 “사이트”를 **eTLD+1**(등록 가능 도메인)로 판단합니다. `example.com`과 `app.example.com`은 같은 사이트입니다. 그래서 **같은 eTLD+1 안에 다른 앱이 있으면** `Strict` 쿠키가 그 앱의 요청에 실려 나갑니다.

- `marketing.example.com`에 XSS가 있으면 `app.example.com`의 BFF로 쿠키가 실린 POST를 보낼 수 있습니다.
- 서브도메인을 고객별로 나눠 주는 SaaS라면 이 위험이 상시적입니다.
- 사내 위키·블로그를 같은 도메인에 두는 구성도 같은 문제를 만듭니다.

RFC 10017 §6.1.3.3은 그래서 **`Strict` 하나로 끝내지 말고 CSRF 방어를 별도로 구현**하라고 요구합니다.

### 5.3 CORS만 믿으면 bodyless POST가 통과한다

CORS를 CSRF 방어로 쓰는 발상은 그럴듯합니다. 크로스 오리진 요청은 preflight를 거치고, 서버가 승인하지 않으면 브라우저가 막습니다. 문제는 **preflight가 생략되는 요청**입니다.

- 메서드가 `GET`·`HEAD`·`POST`
- 헤더가 CORS-safelisted(`Accept`, `Content-Type`의 일부 값 등)
- `Content-Type`이 `application/x-www-form-urlencoded`·`multipart/form-data`·`text/plain`

이 조건을 만족하면 브라우저는 **요청을 그냥 보내고**, 응답만 스크립트에 안 넘깁니다. 서버 입장에서는 요청이 이미 실행된 뒤입니다. 예를 들어 `POST /api/logout`이나 `POST /api/orders/42/cancel`이 본문 없이 동작한다면, 공격자는 `<form>` 하나로 그 요청을 보낼 수 있습니다.

대응은 두 가지를 함께 쓰는 것입니다.

1. **커스텀 요청 헤더를 강제한다.** `X-Requested-With: XMLHttpRequest` 같은 헤더를 모든 요청에 요구하면, 그 헤더를 붙이는 크로스 오리진 요청은 **항상 preflight**를 발생시킵니다. BFF는 이 헤더가 없는 요청을 거부해야 합니다(헤더 이름은 자유지만, 반드시 검사).
2. **CSRF 토큰을 병행한다.** Spring Security의 `CookieCsrfTokenRepository`처럼 토큰을 발급하고 검증합니다. 폼 기반 흐름이 섞여 있다면 이쪽이 확실합니다.

```java
http
  .csrf(csrf -> csrf
      .csrfTokenRepository(CookieCsrfTokenRepository.withHttpOnlyFalse())
      .ignoringRequestMatchers("/actuator/**"))
  .authorizeHttpRequests(a -> a
      .requestMatchers("/api/**").authenticated()
      .anyRequest().permitAll());
```

`withHttpOnlyFalse()`를 쓰는 이유는 SPA가 토큰 쿠키를 읽어 헤더로 되돌려 보내야 하기 때문입니다. 그 쿠키에는 세션이 아니라 **CSRF 토큰만** 들어가야 합니다.

### 5.4 동적 프록시는 SSRF 그 자체다

BFF의 세 번째 책임이 “리소스 서버로 프록시”인데, 이를 **클라이언트가 준 URL로 수행하면** BFF가 곧 SSRF 도구가 됩니다.

- `GET /api/proxy?url=http://169.254.169.254/latest/meta-data/` — 클라우드 메타데이터
- `GET /api/proxy?url=http://localhost:8080/actuator/env` — 내부 관리 엔드포인트
- `GET /api/proxy?url=http://10.0.0.5:5432` — 내부 네트워크 스캔

RFC 10017도 “아웃바운드 요청을 엄격히 통제하고, 전달 전에 목적지 호스트를 검증하라”고 요구합니다. 구현 규칙은 이렇습니다.

1. **클라이언트는 경로만 준다.** 베이스 URL은 서버 설정에서 온다(`/api/orders/**` → `https://orders.internal`).
2. **라우트 단위 화이트리스트**를 둔다. 호스트·경로 접두사·메서드를 함께 검증한다.
3. **리다이렉트를 따라가지 않는다.** 3xx를 받으면 그대로 502로 돌려준다. 따라가면 화이트리스트가 무의미해진다.
4. **요청에서 쿠키를 제거하고, 허용 헤더만 전달한다.** 클라이언트의 `Cookie`가 리소스 서버로 새면 세션 고정이 된다.
5. **응답 헤더도 검사한다.** `Set-Cookie`를 그대로 흘리면 리소스 서버 쿠키가 BFF 출처에 심긴다.

```java
record Route(String baseUrl, List<String> pathPrefixes, Set<HttpMethod> methods) {}

String resolve(Route route, String path, HttpMethod method) {
    if (!route.methods().contains(method)) throw new ForbiddenException();
    if (route.pathPrefixes().stream().noneMatch(path::startsWith)) throw new ForbiddenException();
    if (path.contains("..") || path.contains("//")) throw new ForbiddenException();
    return route.baseUrl() + path;   // 호스트는 절대 클라이언트 입력에서 오지 않는다
}
```

## 6. Spring Boot 4.0 + Spring Security 7.0 실무

### 6.1 스타터 이름이 바뀌었다

Spring Boot 4.0에서 OAuth2 클라이언트 스타터가 개명됐습니다.

| Boot 3.x | Boot 4.0 |
|---|---|
| `spring-boot-starter-oauth2-client` | **`spring-boot-starter-security-oauth2-client`** |
| `spring-boot-starter-oauth2-resource-server` | `spring-boot-starter-security-oauth2-resource-server` |

새 스타터는 `spring-boot-starter-security`와 `spring-boot-security-oauth2-client`를 포함합니다. 의존성을 그대로 두고 부트만 올리면 “클래스가 없다”가 아니라 **자동 설정이 조용히 빠진 채 앱이 뜹니다.** 업그레이드 체크리스트에 넣어 두세요.

### 6.2 `requireProofKey`의 기본값이 `true`가 됐다

Spring Security 7.0의 변화 중 이 글에서 가장 실무적인 항목입니다(이슈 `#17507`). **모든 `authorization_code` 클라이언트에 `ClientRegistration.ClientSettings.requireProofKey`의 기본값이 `true`** 로 바뀌었습니다. Confidential Client도 예외가 아닙니다.

의미는 이렇습니다.

- 설정을 아무것도 하지 않아도 **PKCE(`S256`)가 자동으로 붙습니다.**
- PKCE를 지원하지 않는 구형 인가 서버에 붙이면 **로그인이 즉시 깨집니다.** 인가 서버가 `code_challenge`를 무시하거나, 토큰 요청의 `code_verifier`를 거부하기 때문입니다.
- 그때는 다음처럼 **코드로** 꺼야 합니다. `application.yaml`에 대응하는 단순 프로퍼티는 없습니다.

```java
ClientRegistration legacy = ClientRegistration.withRegistrationId("legacy-idp")
    .clientId(props.clientId())
    .clientSecret(props.clientSecret())
    .authorizationGrantType(AuthorizationGrantType.AUTHORIZATION_CODE)
    .redirectUri("{baseUrl}/login/oauth2/code/{registrationId}")
    .authorizationUri("https://legacy.example.com/oauth/authorize")
    .tokenUri("https://legacy.example.com/oauth/token")
    .clientSettings(ClientRegistration.ClientSettings.builder()
        .requireProofKey(false)      // 구형 인가 서버용 탈출구
        .build())
    .build();
```

`requireProofKey(false)`는 **임시 조치**로만 쓰세요. 그 인가 서버를 교체할 계획을 티켓으로 남기고, 가능하면 `S256`을 지원하도록 요청하는 편이 낫습니다. OAuth 2.1 기준으로 PKCE 없는 `authorization_code`는 더 이상 안전한 흐름이 아닙니다.

### 6.3 `nonce`는 스코프에 `openid`가 있을 때 자동으로 붙는다

`DefaultOAuth2AuthorizationRequestResolver`는 **요청 스코프에 `openid`가 포함되어 있으면** `nonce`를 자동으로 생성해 인가 요청에 넣고, 해시를 세션에 저장합니다. 콜백에서는 ID Token의 `nonce` 클레임을 그 값과 비교합니다.

따라서 두 가지를 확인해야 합니다.

- **`scope`에 `openid`를 넣었는가.** `profile email`만 넣으면 OIDC가 아니라 OAuth 2.0으로 동작하고, `nonce`도 ID Token 검증도 일어나지 않습니다.
- **`OidcUserService`와 `DefaultOAuth2UserService`를 구분했는가.** `openid` 스코프가 있으면 `OidcUserService`가 ID Token을 검증하고, 없으면 `DefaultOAuth2UserService`가 `userinfo` 엔드포인트를 호출합니다. 두 경우에 꺼내는 속성 이름이 다릅니다(`sub` vs `id`).

```yaml
spring:
  security:
    oauth2:
      client:
        registration:
          google:
            client-id: ${GOOGLE_CLIENT_ID}
            client-secret: ${GOOGLE_CLIENT_SECRET}
            scope: openid, profile, email
            redirect-uri: "{baseUrl}/login/oauth2/code/{registrationId}"
        provider:
          google:
            issuer-uri: https://accounts.google.com
server:
  forward-headers-strategy: framework
```

### 6.4 프록시 뒤에서 `redirect_uri`가 어긋날 때

로드밸런서·인그레스 뒤에서 애플리케이션이 `http://internal-host:8080`을 자기 주소로 인식하면, `{baseUrl}`이 그 값으로 채워져 `redirect_uri`가 등록값과 달라집니다. 정확 일치 검증에서는 곧바로 `redirect_uri_mismatch`입니다.

```mermaid
flowchart TB
  A["GET /oauth2/authorization/google"] --> B["OAuth2AuthorizationRequestRedirectFilter"]
  B --> C["DefaultOAuth2AuthorizationRequestResolver<br/>openid 스코프면 nonce 생성·해시 저장"]
  C --> D["code_challenge 자동 생성<br/>requireProofKey 기본 true"]
  D --> E["302 인가 서버<br/>redirect_uri = baseUrl 기준"]
  E --> F["GET /login/oauth2/code/google<br/>code·state 수신"]
  F --> G{"state 가 세션 값과 같은가"}
  G -->|"불일치"| H["OAuth2AuthorizationRequestNotFound<br/>400"]
  G -->|"일치"| I["토큰 교환<br/>code_verifier 첨부"]
  I --> J{"스코프에 openid 가 있나"}
  J -->|"예"| K["OidcUserService<br/>서명·iss·aud·exp·nonce 검증"]
  J -->|"아니오"| L["DefaultOAuth2UserService<br/>userinfo 호출"]
  K --> M["SecurityContext + 세션 저장"]
  L --> M
```

해결은 두 줄입니다. `server.forward-headers-strategy=framework`로 프록시 헤더를 신뢰하고, 프록시가 `X-Forwarded-Proto`와 `X-Forwarded-Host`를 실제로 넘기게 하세요. 헤더를 넘기지 않으면 설정만 바꿔도 그대로입니다. 여러 단계 프록시라면 `server.tomcat.remoteip.internal-proxies`도 함께 확인하세요. 헤더를 아무나 위조할 수 있는 구간이 있으면 오히려 열린 리다이렉트가 됩니다.

## 7. 소셜 로그인·계정 통합 함정

토큰이 안전해도 **계정을 잘못 합치면** 보안 사고가 됩니다.

### 7.1 이메일로 자동 병합하지 마세요

“구글에서 온 이메일이 기존 계정과 같으니 합치자”는 편리해 보이지만 위험합니다.

- 인가 서버가 이메일을 **검증하지 않았을 수 있습니다.** 어떤 IdP는 가입 직후 미검증 이메일을 `email` 클레임에 넣어 줍니다.
- 사용자가 이메일 주소를 바꿀 수 있는 IdP도 있습니다. 검증 없이 병합하면 **계정 탈취**가 됩니다.
- 회사 테넌트에서 도메인 이메일을 재할당하는 경우, 전 직원 계정이 새 직원 계정으로 이어집니다.

자동 병합을 하려면 최소 두 가지를 확인하세요.

1. **`email_verified: true`** (또는 IdP별 동등한 클레임)가 명시되어 있는가.
2. **기존 계정의 이메일도 검증된 상태**인가. 한쪽만 검증됐으면 병합하지 마세요.

검증되지 않은 이메일이면 병합하지 않고, **“이미 가입된 이메일입니다. 그 계정으로 로그인한 뒤 연결하세요”** 로 안내하는 편이 안전합니다.

### 7.2 `(provider, provider_user_id)` 유니크 키로 설계한다

계정 연결의 기준은 이메일이 아니라 **인가 서버가 주는 불변 식별자**입니다(`sub` 또는 provider별 user id).

```sql
CREATE TABLE user_identities (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id          bigint NOT NULL REFERENCES users (id),
  provider         text    NOT NULL,           -- google, kakao, github ...
  provider_user_id text    NOT NULL,           -- sub / id
  email            text,
  email_verified   boolean NOT NULL DEFAULT false,
  linked_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_user_identities_provider_user UNIQUE (provider, provider_user_id)
);

CREATE INDEX ix_user_identities_user ON user_identities (user_id);
```

이 설계의 장점은 세 가지입니다.

- 한 사용자에 여러 provider를 붙일 수 있습니다(1:N).
- 같은 provider에서 같은 사람이 두 번 가입할 수 없습니다(유니크 제약).
- 이메일은 **표시·검색용**일 뿐, 병합 판단의 근거가 아니게 됩니다.

### 7.3 실무에서 자주 나오는 상황

- **provider별로 이메일이 다름.** 같은 사람이 구글은 회사 메일, 깃허브는 개인 메일을 씁니다. 이메일 유니크 제약을 `users`에 걸어 두면 두 번째 가입이 실패합니다.
- **provider가 `sub`를 바꿈.** 원칙적으로 불변이지만, 앱을 삭제 후 재등록하면 바뀌는 IdP가 있습니다. “로그인이 안 된다”는 문의의 원인이 되므로, `sub` 변경 시 재연결 절차를 문서로 남기세요.
- **탈퇴 후 재가입.** 탈퇴 시 `user_identities` 행을 지우면 같은 `sub`로 다시 가입할 수 있습니다. 반대로 “탈퇴 후 30일 재가입 금지” 정책이 있다면 행을 남기고 상태로 관리해야 합니다.
- **계정 연결 해제.** 마지막 로그인 수단을 지우면 잠깁니다. 연결 해제 전에 남은 수단이 하나 이상인지 확인하세요.

## 8. 운영 체크리스트

- [ ] 인가 요청에 **`state`**를 넣고, 콜백에서 **코드 교환 전에** 비교하는가. 실패는 400인가.
- [ ] **PKCE(`S256`)** 를 모든 클라이언트에서 쓰는가. `plain`이 남아 있지 않은가.
- [ ] `code_verifier`를 매 요청 새로 만들고, 세션(또는 `__Host-` 쿠키)에 묶었는가.
- [ ] **`openid` 스코프**를 넣어 `nonce` 검증이 실제로 도는가. ID Token의 `nonce`를 확인하는가.
- [ ] 다중 인가 서버라면 **RFC 9207 `iss`** 를 검증하는가. 미지원이면 그 사실이 설정에 남아 있는가.
- [ ] `redirect_uri`가 **정확 문자열 일치**인가. 접두사·와일드카드 비교가 없는가.
- [ ] 프록시 뒤에서 `{baseUrl}`이 `https`로 만들어지는가(`forward-headers-strategy`).
- [ ] 토큰이 브라우저 스토리지에 없거나, 있다면 이유와 만료가 명확한가.
- [ ] BFF 쿠키가 `Secure`·`HttpOnly`·`SameSite=Strict`·`Path=/`·`Domain` 미지정·`__Host-` 접두사인가.
- [ ] `SameSite`만 믿지 않고 **CSRF 토큰 또는 커스텀 헤더**를 검증하는가.
- [ ] 동적 프록시에 **호스트·경로·메서드 화이트리스트**가 있고 리다이렉트를 따라가지 않는가.
- [ ] Spring Boot 4로 올렸다면 **스타터 이름**과 **`requireProofKey` 기본값**을 확인했는가.
- [ ] 리프레시 토큰이 **회전**하고, 재사용 탐지 시 패밀리를 폐기하는가.
- [ ] 계정 병합이 **`email_verified`** 를 확인하는가. `(provider, provider_user_id)` 유니크 제약이 있는가.
- [ ] 로그아웃이 **인가 서버 세션까지** 끝내는가(RP-initiated logout), 아니면 BFF 세션만 지우는지 문서화했는가.

## 마무리

OAuth 사고의 대부분은 암호가 약해서가 아니라 **검증을 하나 빠뜨려서** 생깁니다. 이 글의 사고도 그랬습니다. `state` 한 줄을 안 보냈고, `redirect_uri`를 접두사로 비교했고, 프록시가 클라이언트 URL을 그대로 호출했습니다. 셋 다 코드 한 줄에서 시작합니다.

2026년 기준선은 이렇게 정리됩니다.

1. **코드는 코드일 뿐이다.** PKCE가 없으면 코드 하나가 곧 토큰입니다.
2. **PKCE는 인가 서버가 막고, `nonce`는 클라이언트가 막는다.** 둘은 대체재가 아닙니다.
3. **`state`는 세션에 묶어야 의미가 있다.** 검증하지 않는 `state`는 없는 것과 같습니다.
4. **브라우저에 토큰을 두지 않는 것이 가장 강한 XSS 방어다.** RFC 10017이 BFF를 표준으로 정리한 이유입니다.
5. **BFF는 공짜가 아니다.** 쿠키 보안, CSRF, 프록시 화이트리스트를 함께 설계해야 합니다.

여기까지 하면 “로그인이 된다”가 아니라 “로그인이 안전하게 된다”가 됩니다. 그 다음에 붙이는 것이 리프레시 토큰 회전과 무효화입니다. 이 글의 흐름은 [JWT 인증과 Refresh Token Rotation 실무 설계](/posts/jwt-refresh-token-design/)에서 이어지고, 인증 실패 응답은 [RFC 9457 Problem Details](/posts/spring-boot-error-handling-problem-details/)로 정리하면 일관성이 생깁니다. BFF가 외부로 나가는 요청을 만든다면 [웹훅 실무 설계](/posts/webhook-design/)의 SSRF 절도 같이 보세요.

같이 보면 좋은 글: [JWT 인증과 Refresh Token Rotation](/posts/jwt-refresh-token-design/), [Spring Boot 예외 처리와 RFC 9457 Problem Details](/posts/spring-boot-error-handling-problem-details/), [웹훅 실무 설계](/posts/webhook-design/), [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/), [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/), [쿠버네티스 Probe와 리소스 제한](/posts/k8s-probes-and-resources-design/).
