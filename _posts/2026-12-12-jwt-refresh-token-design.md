---
layout: post
title: "JWT 인증과 Refresh Token Rotation 실무 설계 — 토큰 저장 위치, 재사용 탐지, 즉시 무효화, Spring Security 7까지"
summary: "Refresh Token을 localStorage에 두면 XSS 한 번으로 세션이 통째로 넘어갑니다. __Host- 쿠키 격리, RFC 9700의 회전·재사용 탐지, Redis 즉시 무효화, JWKS 무중단 키 회전, Spring Security 7 검증기 함정까지 정리합니다."
image: /img/og/jwt-refresh-token-design.png
image_alt: "JWT 인증과 Refresh Token Rotation 실무 설계 — 토큰 저장 위치, 재사용 탐지, 즉시 무효화, Spring Security 7까지"
category: 개발
lang: ko
ref: jwt-refresh-token-design
---

<dl class="facts">
  <div><dt>Access Token</dt><dd>10<small>분</small></dd></div>
  <div><dt>Refresh Token</dt><dd>14<small>일</small></dd></div>
  <div><dt>clockSkew 기본</dt><dd>60<small>초</small></dd></div>
  <div><dt>RFC 9700</dt><dd>2025.01</dd></div>
</dl>

## "로그아웃했는데 그 토큰은 30일 동안 살아 있었다"

로그아웃 기능을 배포한 팀이 있었습니다. 버튼은 잘 동작했습니다. 누르면 화면이 즉시 로그인 페이지로 돌아갔고, 새로고침해도 다시 들어가지지 않았습니다.

그런데 그 로그아웃은 **그 브라우저의 화면과 저장소만** 지웠습니다. 이미 발급된 Access Token은 `exp`까지 유효했고, Refresh Token은 30일짜리 수명을 그대로 누리고 있었습니다. 토큰이 새어 나간 경로가 있다면 로그아웃은 아무것도 막지 못한 셈입니다.

JWT를 쓰는 시스템에서 실제로 사고가 나는 지점은 서명 검증이 아닙니다. 대부분 다음 세 가지입니다.

1. **어디에 저장했는가** — XSS 한 줄로 Access·Refresh가 동시에 넘어가는 구조인가
2. **회전과 재사용을 보는가** — 훔친 Refresh Token이 조용히 계속 쓰이고 있는가
3. **끊을 수 있는가** — 로그아웃·비밀번호 변경·기기 분실 순간에 이미 발급된 토큰을 죽일 수 있는가

이 글은 그 세 가지를 순서대로 다룹니다. 이어서 무중단 키 회전(JWKS·`kid`), 그리고 Spring Security 7에서 문서 예시를 그대로 따라 하면 검증기가 조용히 빠지는 함정까지 정리합니다. 캐시 무효화는 [Redis 캐시 실무 설계](/posts/redis-cache-design/), 재시도와 중복 요청은 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/), 재발급 엔드포인트 보호는 [API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/)에서 더 자세히 다뤘습니다.

## 1. 저장 위치가 공격 면을 정한다

### 1.1 localStorage는 세션을 통째로 맡기는 선택이다

가장 흔한 구현은 이렇습니다.

```javascript
// 흔한 구현
localStorage.setItem('accessToken', accessToken);
localStorage.setItem('refreshToken', refreshToken);
```

`localStorage`와 `sessionStorage`는 같은 출처(same-origin)의 **모든 JavaScript가 읽을 수 있습니다**. 즉 XSS 취약점이 하나라도 있으면:

- 공격자는 `localStorage.getItem('refreshToken')` 한 줄로 14일짜리 열쇠를 얻습니다.
- Access Token은 10분이면 만료되지만, Refresh Token이 있으면 공격자는 14일 동안 10분짜리 토큰을 무한히 새로 발급받습니다.
- 탭을 닫아도, 브라우저를 재시작해도 남습니다.

여기서 자주 나오는 반론이 "우리는 CSP를 건다"입니다. CSP는 훌륭한 방어지만, 저장 위치를 잘못 고른 것을 상쇄하는 장치가 아닙니다. **XSS가 한 번이라도 성립하면 세션이 넘어가는 구조**를 먼저 없애고, CSP는 그 위에 얹는 층으로 두는 편이 순서에 맞습니다.

### 1.2 쿠키로 옮기면 CSRF가 새로 생긴다

Refresh Token을 쿠키에 넣으면 JavaScript가 읽을 수 없게 만들 수 있습니다. 대신 브라우저가 **자동으로** 쿠키를 실어 보내기 때문에, 다른 사이트가 사용자의 브라우저를 시켜 요청을 보내는 CSRF가 열립니다.

그래서 쿠키로 옮기는 결정은 "XSS를 막는 대신 CSRF를 관리한다"는 교환입니다. 관리 방법은 조합으로 만듭니다.

```http
Set-Cookie: __Host-rt=8f3c...; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=1209600
```

- `HttpOnly` — `document.cookie`로 읽을 수 없습니다. 탈취(exfiltration)를 막습니다.
- `Secure` — HTTPS에서만 전송됩니다.
- `SameSite=Lax` — 크로스 사이트 `POST`에는 실리지 않습니다. `Strict`보다 실용적인 이유는 외부 링크로 들어왔을 때도 로그인 상태가 유지되기 때문입니다.
- `__Host-` 접두사 — `Secure` + `Path=/` + `Domain` 없음 + HTTPS에서 설정, 네 조건을 모두 만족해야 브라우저가 쿠키를 받아 줍니다. 하위 도메인이 쿠키를 덮어쓰는 **cookie tossing**을 막는 실질적인 장치입니다.
- `Max-Age` — 브라우저가 쿠키를 버리는 시점. 서버의 Refresh Token 만료와 별개이므로 둘 다 관리해야 합니다.

주의할 점이 두 가지 있습니다. 첫째, `__Host-`는 `Path=/`를 강제하므로 "`/auth/refresh`에만 실리게" 좁힐 수 없습니다. 쿠키 `Path`는 보안 경계가 아니라 전송 범위 힌트라서, 좁히는 것보다 `__Host-`로 호스트에 고정하는 쪽이 이득이 큽니다. 둘째, `SameSite`를 지정하지 않았을 때 `Lax`를 기본으로 쓰는 브라우저는 **쿠키를 설정한 지 2분 이내의 크로스 사이트 `POST`에는 쿠키를 실어 보냅니다**(Lax-allowing-unsafe). 재발급 응답 직후 2분은 CSRF 창이 남는다는 뜻이므로, 재발급 엔드포인트에는 `Origin` 검증을 따로 두는 편이 안전합니다.

```java
// 재발급 엔드포인트에서 Origin을 직접 확인한다
@Component
class RefreshOriginFilter extends OncePerRequestFilter {

    private final Set<String> allowed = Set.of("https://app.example.com");

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        if ("POST".equals(req.getMethod()) && "/auth/refresh".equals(req.getRequestURI())) {
            String origin = req.getHeader("Origin");
            if (origin != null && !allowed.contains(origin)) {
                res.sendError(HttpServletResponse.SC_FORBIDDEN);
                return;
            }
        }
        chain.doFilter(req, res);
    }
}
```

브라우저가 붙이는 `Sec-Fetch-Site: cross-site`도 같은 판단에 쓸 수 있습니다. 다만 `Sec-Fetch-*`는 브라우저가 보내는 값이라 신뢰 경계 밖 클라이언트(모바일 앱, 서버 간 호출)에는 없습니다. **브라우저용 경로와 API 클라이언트용 경로를 분리**하고, 브라우저 경로에만 쿠키와 `Origin` 검증을 적용하는 구성이 깔끔합니다.

### 1.3 세 가지 조합 비교

| | Access: 메모리<br>Refresh: `localStorage` | Access: 메모리<br>Refresh: `__Host-` 쿠키 | BFF<br>(토큰은 서버에) |
|---|---|---|---|
| XSS로 Refresh 탈취 | 가능 | 불가(읽기 기준) | 불가 |
| XSS로 요청 위조 | 가능 | 가능 | 가능 |
| CSRF | 없음 | `SameSite` + `Origin` 검증 필요 | 세션 쿠키와 동일 |
| 새로고침 후 로그인 유지 | 재발급 호출 | 재발급 호출(쿠키 자동) | 세션 유지 |
| 다중 탭 동시 갱신 | 탭마다 따로 | 쿠키 공유 → 경합 발생 | 서버 세션 |
| 모바일 앱·서버 간 호출 | 그대로 사용 | 부적합 | 부적합 |
| 구현 비용 | 낮음 | 중간 | 높음 |

권장은 두 번째입니다. Access Token은 **메모리(변수)에만** 두고, 페이지를 새로 열면 Refresh 쿠키로 조용히 재발급합니다. XSS가 나면 여전히 메모리의 Access Token은 훔칠 수 있지만, **수명이 10분으로 끊기고 갱신 수단은 HttpOnly 쿠키에 있어 JavaScript로 복제되지 않습니다.** XSS 자체를 없애는 것은 CSP·출력 이스케이프·의존성 관리의 몫이고, 토큰 설계는 XSS가 났을 때 **피해의 크기와 기간**을 줄이는 층입니다.

> `HttpOnly`는 "읽기"를 막을 뿐 "사용"을 막지 않습니다. XSS가 실행 중인 페이지는 여전히 `/auth/refresh`를 호출해 새 Access Token을 받아낼 수 있습니다. 그래서 브라우저에서 토큰을 아예 보이지 않게 하려면 BFF(Backend for Frontend)로 넘어가야 하고, 그때는 CSRF 방어가 세션 쿠키 수준으로 돌아옵니다.

## 2. Refresh Token Rotation과 재사용 탐지

### 2.1 RFC 9700이 바꾼 기본값

2025년 1월에 나온 [RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html)(OAuth 2.0 보안 모범 현행 관행)은 이 주제의 기준선을 바꿨습니다.

- **§2.2.2** — Public 클라이언트의 Refresh Token은 **송신자 제약(sender-constrained)**이거나 **Refresh Token Rotation**을 써야 합니다(MUST). 송신자 제약은 mTLS([RFC 8705](https://www.rfc-editor.org/rfc/rfc8705.html))나 DPoP([RFC 9449](https://www.rfc-editor.org/rfc/rfc9449.html))로 구현합니다.
- **§4.14.2** — 회전을 쓸 때 이전 토큰은 무효화하되 **관계 정보를 보관**합니다. 탈취된 토큰이 공격자와 정상 클라이언트 양쪽에서 쓰이면 한쪽은 반드시 폐기된 토큰을 제시하게 되고, 서버는 유출을 알게 됩니다. 이때 **어느 쪽이 폐기된 토큰을 냈는지는 알 수 없으므로** 활성 Refresh Token을 폐기하고 정상 클라이언트는 재로그인합니다.

"어느 쪽인지 알 수 없다"는 문장이 설계의 출발점입니다. 그래서 회전은 **정상 사용자를 로그아웃시키는 것을 전제로** 안전을 얻습니다.

### 2.2 무엇을 남길 것인가 — Token Family

회전을 구현할 때 필요한 것은 "지금 유효한 토큰" 하나가 아니라 **계보(family)**입니다. 최초 로그인에서 시작해 회전할 때마다 자식 토큰이 붙고, 하나라도 폐기된 토큰이 다시 나타나면 그 계보 전체를 끊습니다.

```sql
CREATE TABLE refresh_token (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  family_id       uuid        NOT NULL,               -- 최초 로그인 단위
  user_id         bigint      NOT NULL,
  token_hash      bytea       NOT NULL,               -- SHA-256(원문 토큰)
  parent_id       bigint      REFERENCES refresh_token (id),
  replaced_by     bigint      REFERENCES refresh_token (id),
  issued_at       timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,               -- 절대 수명(Family 고정)
  idle_expires_at timestamptz NOT NULL,               -- 마지막 사용 후 유휴 만료
  revoked_at      timestamptz,
  revoked_reason  text
);

CREATE UNIQUE INDEX refresh_token_hash_uk ON refresh_token (token_hash);
CREATE INDEX refresh_token_family_idx ON refresh_token (family_id, issued_at DESC);
CREATE INDEX refresh_token_expiry_idx ON refresh_token (expires_at);
```

설계 결정 몇 가지를 짚습니다.

- **원문 토큰을 저장하지 않습니다.** DB가 유출되면 저장된 값으로 세션을 탈취당하기 때문입니다. 토큰은 256비트 난수로 만들고 `SHA-256` 해시만 저장합니다. 조회는 `token_hash` 유니크 인덱스로 한 번에 끝나므로 해시 비용도 문제가 되지 않습니다.
- **`expires_at`은 회전해도 늘리지 않습니다.** 회전할 때마다 `now() + 14일`로 다시 잡으면 계속 쓰는 사용자의 세션은 영원히 살아 있습니다. 회전 시에는 `LEAST(now() + interval '14 days', family_expires_at)`처럼 **Family의 절대 수명**을 상한으로 둡니다.
- **`idle_expires_at`을 따로 둡니다.** 아무도 쓰지 않는 세션은 절대 수명 전에 끊는 편이 안전합니다. 요청이 올 때마다 갱신하되, 갱신 자체가 쓰기 부하가 되므로 1시간 단위로 반올림해도 충분합니다.

### 2.3 재발급 트랜잭션

핵심은 **"제시된 토큰을 잠그고, 상태를 보고, 회전 또는 계보 폐기를 한 트랜잭션에서 결정"**하는 것입니다. 읽고 나서 쓰기까지의 틈이 있으면 동시 요청 두 개가 같은 토큰으로 각각 새 토큰을 받아 갑니다.

```sql
BEGIN;

-- 1) 제시된 토큰 행을 잠근다. 없으면 곧바로 실패(추측 공격).
SELECT id, family_id, user_id, replaced_by, revoked_at, expires_at, idle_expires_at
  FROM refresh_token
 WHERE token_hash = $1
   FOR UPDATE;

-- 2a) 이미 회전된 토큰이 다시 왔다 → 재사용 탐지. 계보 전체를 끊는다.
UPDATE refresh_token
   SET revoked_at = now(), revoked_reason = 'reuse_detected'
 WHERE family_id = $2
   AND revoked_at IS NULL;

-- 2b) 정상 회전 — 새 토큰을 만들고 이전 토큰을 즉시 폐기한다.
INSERT INTO refresh_token (family_id, user_id, token_hash, parent_id, expires_at, idle_expires_at)
VALUES ($2, $3, $4, $1, LEAST(now() + interval '14 days', $6), now() + interval '7 days')
RETURNING id;

UPDATE refresh_token
   SET replaced_by = $5, revoked_at = now(), revoked_reason = 'rotated'
 WHERE id = $1;

COMMIT;
```

응답은 항상 `200 OK`가 아니라 실패 사유를 구분해 돌려줍니다.

| 상황 | 응답 | 클라이언트가 할 일 |
|---|---|---|
| 토큰 없음 | `400 invalid_grant` | 재로그인 |
| 만료(절대·유휴) | `400 invalid_grant` | 재로그인 |
| 이미 폐기(회전됨) | `400 invalid_grant` | 재로그인, 계보 전체 폐기됨 |
| 계보 폐기 상태 | `400 invalid_grant` | 재로그인 |
| 정상 | `200` + 새 Access/Refresh | 새 Refresh로 교체 |

재사용 탐지가 났을 때 **사용자 전체 세션을 끊지 않는 것**이 중요합니다. 계보 단위로 끊으면 노트북 세션은 살아 있고 분실한 휴대폰 세션만 죽습니다. 사용자 전체를 끊는 것은 비밀번호 변경 같은 사건의 몫이고, 그건 3장에서 다룹니다.

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant S as 인증 서버
  participant A as 공격자
  C->>S: POST /token grant_type=refresh_token, RT1
  S->>S: RT1 폐기, RT2 발급, replaced_by 기록
  S-->>C: RT2
  Note over A: RT1을 미리 훔쳐 둔 상태
  A->>S: POST /token grant_type=refresh_token, RT1
  S->>S: 폐기된 토큰 재사용 감지
  S->>S: Family 전체 폐기
  S-->>A: invalid_grant
  C->>S: POST /token grant_type=refresh_token, RT2
  S-->>C: invalid_grant, 재로그인 필요
```

### 2.4 동시 요청과 응답 유실 — 세 가지 경합 정책

회전을 켜면 바로 다음 문제가 옵니다. **정상 사용자가 폐기된 토큰을 보내는 경우**입니다.

- 탭 두 개가 같은 Refresh 쿠키를 공유합니다. 둘 다 만료를 감지하고 동시에 재발급을 호출합니다. 한 요청이 이기고 다른 요청은 폐기된 토큰을 들고 옵니다.
- 모바일에서 재발급 응답이 유실되면, 서버는 이미 회전을 커밋했는데 클라이언트는 옛 토큰을 들고 있습니다. 다음 요청은 재사용으로 보입니다.

정책을 정하지 않으면 "정상 사용자가 자꾸 로그아웃된다"는 장애로 돌아옵니다. 실무에서 고르는 세 가지입니다.

| 정책 | 폐기된 토큰이 다시 왔을 때 | 응답 유실 | 다중 탭 | 보안 |
|---|---|---|---|---|
| `strict` | 즉시 Family 전체 폐기 | 재로그인 | 재로그인 | 가장 강함 |
| `refuse` | 유예 창 안이면 `invalid_grant`만, Family 유지 | 재로그인(유예 초과 시) | 클라이언트 락으로 해결 | 강함 |
| `reuse-window` | 유예 창 안이면 **재발급 허용** | 자동 복구 | 자동 복구 | 유예 창만큼 약함 |

- **`strict`** — 구현이 가장 단순하고 보안이 가장 강합니다. 다중 탭이 있는 웹 앱에서는 정상 사용자 로그아웃이 잦아집니다. 모바일 앱처럼 재발급 동시성이 낮은 곳에 적합합니다.
- **`refuse`** — "직전 토큰이고 N초 이내"면 계보를 건드리지 않고 `invalid_grant`만 돌려줍니다. 클라이언트가 락으로 재발급을 직렬화하면 애초에 경합이 사라지므로, 웹에서는 이 조합이 현실적입니다. 응답 유실은 복구되지 않으니 재로그인을 받아들입니다.
- **`reuse-window`** — 유예 창 안에서 이전 토큰으로도 새 토큰을 발급합니다. 사용자 경험이 가장 좋고 응답 유실에 강하지만, **탈취 직후 공격자가 유예 창 안에서 쓰면 탐지되지 않습니다.** 창을 5초로 두든 60초로 두든, 그만큼은 조용히 지나갑니다.

어느 쪽을 고르든 **결정을 코드에 남기고** 로그에 `rotation_policy`·`family_id`·`elapsed_ms`를 남기세요. "로그아웃이 잦다"는 제보가 왔을 때 정책을 바꿀지, 클라이언트 락을 고칠지 판단할 근거가 됩니다.

### 2.5 클라이언트 쪽에서 경합을 줄이는 법

서버 정책이 `strict`·`refuse`라면 클라이언트가 재발급을 **한 번만** 하도록 만드는 것이 정답에 가깝습니다.

```javascript
// 탭 사이에서 재발급을 하나로 모은다
async function refreshOnce() {
  if (navigator.locks) {
    return navigator.locks.request('token-refresh', async () => {
      const cached = sessionStorage.getItem('refreshedAt');
      if (cached && Date.now() - Number(cached) < 1000) return;   // 방금 다른 탭이 갱신
      const res = await fetch('/auth/refresh', { method: 'POST', credentials: 'include' });
      if (res.ok) sessionStorage.setItem('refreshedAt', String(Date.now()));
    });
  }
  // Web Locks가 없는 환경: 메모리 single-flight
  return inFlight ??= doRefresh().finally(() => { inFlight = null; });
}
```

`navigator.locks`(Web Locks API)는 같은 출처의 탭 사이에서 락을 공유합니다. 지원하지 않는 브라우저에서는 탭별 single-flight만으로도 같은 탭 안의 중복 호출은 막힙니다. 서버가 `refuse` 정책이면 이 정도로 충분하고, `strict`라면 락이 실패했을 때의 재로그인 흐름을 UX로 받아들여야 합니다.

### 2.6 회전이 막지 못하는 것

회전은 **1회성 유출(one-time leak)**을 탐지하는 장치입니다. 다음 상황은 막지 못합니다.

- 공격자가 XSS로 페이지를 장악해 **매번 새로 발급되는 토큰을 계속 훔치는** 경우. 정상 클라이언트처럼 보이므로 재사용이 일어나지 않습니다.
- Refresh Token이 아니라 **Access Token만** 유출된 경우. 회전 대상이 아닙니다.
- 사용자가 만료될 때까지 로그아웃하지 않는 경우.

그래서 회전만 켜고 끝내지 않고, **절대 수명**(예: 14일)과 **유휴 만료**(예: 7일 미사용), 그리고 3장의 **강제 무효화**를 함께 둡니다. 회전은 "훔친 열쇠를 다시 쓰면 들킨다"이고, 절대 수명은 "들키지 않아도 영원히는 못 쓴다"입니다.

## 3. 즉시 무효화 — Stateless JWT의 빈 곳을 메우기

### 3.1 수명을 짧게 잡는 것만으로는 부족하다

Access Token을 10분으로 줄이면 유출 피해의 최대 기간이 10분이 됩니다. 그런데 다음 요구는 10분을 기다려 주지 않습니다.

- 로그아웃 — 지금 이 기기에서 즉시
- 비밀번호 변경 — **모든 기기**에서 즉시
- 권한 강등·퇴사 — 다음 요청부터 차단
- 기기 분실 — 그 세션만 즉시

JWT는 서명 검증만으로는 "아직 유효한가"를 알 수 없습니다. 그래서 **검증 경로에 작은 상태 조회를 하나 넣는** 방식으로 해결합니다. 두 가지 방법이 있고, 목적이 다릅니다.

### 3.2 방법 A — `jti` 블랙리스트

Access Token에 `jti`(고유 ID)를 넣고, 무효화할 때만 Redis에 표시합니다. TTL은 **그 토큰의 남은 수명**으로 두면 저장소가 토큰 수명 이상으로 자라지 않습니다.

```java
@Component
class JtiRevocationStore {

    private final StringRedisTemplate redis;

    JtiRevocationStore(StringRedisTemplate redis) {
        this.redis = redis;
    }

    /** 토큰 하나만 죽인다. TTL이 지나면 키가 사라지므로 정리 작업이 필요 없다. */
    void revoke(String jti, Instant expiresAt) {
        Duration ttl = Duration.between(Instant.now(), expiresAt);
        if (ttl.isNegative() || ttl.isZero()) {
            return;   // 이미 만료된 토큰은 넣어 봐야 아무 효과가 없다
        }
        redis.opsForValue().set("rev:jti:" + jti, "1", ttl);
    }

    boolean isRevoked(String jti) {
        return Boolean.TRUE.equals(redis.hasKey("rev:jti:" + jti));
    }
}
```

검증기로 붙입니다.

```java
class RevokedJtiValidator implements OAuth2TokenValidator<Jwt> {

    private final JtiRevocationStore store;

    RevokedJtiValidator(JtiRevocationStore store) {
        this.store = store;
    }

    @Override
    public OAuth2TokenValidatorResult validate(Jwt jwt) {
        if (jwt.getId() == null) {
            return failure("jti 클레임이 없습니다");   // 무효화할 수 없는 토큰은 받지 않는다
        }
        if (store.isRevoked(jwt.getId())) {
            return failure("폐기된 토큰입니다");
        }
        return OAuth2TokenValidatorResult.success();
    }

    private static OAuth2TokenValidatorResult failure(String reason) {
        return OAuth2TokenValidatorResult.failure(
                new OAuth2Error(OAuth2ErrorCodes.INVALID_TOKEN, reason, null));
    }
}
```

주의할 점은 **모든 요청이 Redis를 한 번 더 본다**는 것입니다. 이 구조는 "완전한 stateless"를 포기하는 대신 즉시 차단을 얻습니다. 다음을 함께 두세요.

- Redis 장애 시 정책을 정합니다. **fail-open**(차단 못 하면 통과)은 가용성을, **fail-closed**(조회 실패면 거부)는 보안을 택합니다. 금융·관리자 경로는 fail-closed, 일반 조회는 fail-open처럼 경로별로 나누는 구성도 가능합니다.
- Redis 지연이 곧 API 지연이 되므로 타임아웃을 짧게(수십 ms) 두고, 부하가 큰 경로는 짧은 TTL의 로컬 캐시를 앞에 둡니다. 이때 캐시 TTL이 곧 "무효화가 늦게 반영되는 최대 시간"이 됩니다.

### 3.3 방법 B — 사용자 단위 `token_version` / `revoked_before`

"이 사용자의 모든 토큰을 지금부터 무효화"는 토큰별 표시보다 **사용자에 기준점 하나**를 두는 쪽이 훨씬 가볍습니다.

```sql
ALTER TABLE app_user ADD COLUMN token_version bigint NOT NULL DEFAULT 0;

-- 비밀번호 변경·전체 로그아웃·권한 강등
UPDATE app_user SET token_version = token_version + 1 WHERE id = $1;
```

발급 시 `ver` 클레임에 현재 값을 넣고, 검증에서 캐시된 값과 비교합니다.

```java
class TokenVersionValidator implements OAuth2TokenValidator<Jwt> {

    private final UserTokenVersionCache versions;   // Caffeine(L1) + Redis(L2)

    @Override
    public OAuth2TokenValidatorResult validate(Jwt jwt) {
        Long issued = jwt.getClaim("ver");
        Long current = versions.currentVersion(jwt.getSubject());
        if (issued == null || current == null || issued < current) {
            return failure("토큰 버전이 오래됐습니다");
        }
        return OAuth2TokenValidatorResult.success();
    }
}
```

버전 값을 캐시하면 조회 비용은 사용자당 한 번으로 떨어지지만, **캐시가 남아 있는 동안은 무효화가 늦게 반영**됩니다. 그래서 버전을 올린 쪽이 Redis Pub/Sub으로 무효화 메시지를 보내고 각 인스턴스가 L1을 비우는 구조를 함께 둡니다([Redis 캐시 실무 설계](/posts/redis-cache-design/)의 무효화 패턴과 같습니다).

타임스탬프 방식(`revoked_before`)을 쓸 때는 `iat` 비교의 정밀도를 봐야 합니다. JWT의 `iat`는 **초 단위**라서, 같은 초에 발급된 토큰은 `iat < revoked_before`에 걸리지 않고 남습니다. 1초 유예로 보고 넘어가거나, 그 1초를 문제로 보는 경로(관리자 권한 회수)에는 `jti` 블랙리스트를 병행하세요. 또 `iat`가 없는 토큰은 이 방식으로 막을 수 없으므로 **`iat` 필수**로 발급하는 편이 좋습니다.

**Refresh Token 쪽도 같은 검사를 해야 합니다.** Access Token만 막으면 재발급 경로로 새 Access Token이 나옵니다. 재발급 트랜잭션에서 `token_version`을 함께 확인하거나, 그 사용자의 활성 계보 전체를 폐기합니다.

```mermaid
flowchart TB
  E["로그아웃 · 비밀번호 변경 · 권한 강등 · 기기 분실"] --> Q{"무엇을 끊어야 하나"}
  Q -->|"이 기기 세션만"| A1["해당 Refresh Token 폐기<br/>계보는 유지"]
  A1 --> A2["남은 Access Token은<br/>jti 블랙리스트로 차단"]
  Q -->|"사용자 전체"| B1["token_version 증가<br/>또는 revoked_before 갱신"]
  B1 --> B2["Redis에 새 값 기록"]
  B2 --> B3["Pub/Sub로 인스턴스에 알림"]
  B3 --> B4["L1 캐시 비우고<br/>다음 요청부터 새 값과 비교"]
```

### 3.4 두 방법 비교

| | `jti` 블랙리스트 | `token_version` / `revoked_before` |
|---|---|---|
| 무효화 범위 | 토큰 1개 | 사용자 전체 |
| 저장량 | 무효화한 토큰 수 × 남은 TTL | 사용자당 값 1개 |
| 조회 비용 | 요청마다 1회(캐시 가능) | 사용자당 1회(캐시 강함) |
| 반영 지연 | 즉시 | 캐시 TTL만큼 |
| 적합한 사건 | 로그아웃, 기기 분실, 의심 세션 | 비밀번호 변경, 전체 로그아웃, 권한 강등 |
| 약점 | Redis 의존, 요청당 조회 | 초 단위 `iat`, 캐시 전파 |

실무 조합은 **짧은 Access Token(10분) + RTR + `token_version`** 이고, 기기 단위 차단이 필요한 경로에만 `jti`를 더합니다. 여기에 재발급 엔드포인트의 Rate Limiting을 얹으면 "훔친 토큰으로 대량 재발급" 시도가 비용을 치르게 됩니다([API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/)).

## 4. 서명 알고리즘과 무중단 키 회전

### 4.1 HS256은 한 대일 때만 편하다

| | HS256 | RS256 | ES256 | EdDSA(Ed25519) |
|---|---|---|---|---|
| 키 종류 | 대칭(비밀) | 비대칭(RSA) | 비대칭(EC P-256) | 비대칭(Ed25519) |
| 검증자에게 주는 것 | **같은 비밀키** | 공개키 | 공개키 | 공개키 |
| 서명 크기 | 작음 | 256바이트 | 64바이트 | 64바이트 |
| 검증 속도 | 가장 빠름 | 느린 편 | 빠름 | 빠름 |
| 키 회전 | 모든 서비스 동시 교체 | `kid`로 점진 | 점진 | 점진 |
| 검증자가 토큰을 위조할 수 있나 | **가능** | 불가 | 불가 | 불가 |

검증 서비스가 하나뿐이고 그 서비스가 발급도 한다면 HS256은 합리적입니다. 문제는 검증자가 둘 이상이 되는 순간입니다. 비밀키를 나눠 주는 모든 서비스가 **토큰을 만들 수 있게** 되고, 키를 바꾸려면 모든 서비스를 동시에 재배포해야 합니다. 그래서 검증자가 늘어나는 순간 `RS256`·`ES256`·`EdDSA`로 옮기고, 공개키는 `/.well-known/jwks.json`으로 배포합니다.

### 4.2 `kid`와 3단계 무중단 회전

JWT 헤더의 `kid`는 "이 토큰은 어느 키로 서명했는가"를 가리킵니다. 검증자는 JWKS에서 그 `kid`의 공개키를 골라 검증합니다. 이 구조 덕분에 키를 **동시에 갈아치우지 않고** 점진적으로 옮길 수 있습니다.

```mermaid
flowchart TB
  K1["1단계 · 새 공개키를 JWKS에 추가<br/>서명은 아직 구 키"] --> K2["검증 서버가 JWKS를 다시 읽을 때까지 대기<br/>캐시 수명 + 여유"]
  K2 --> K3["2단계 · 발급 서버를 새 kid로 전환"]
  K3 --> K4["3단계 · 구 키 제거<br/>기존 Access Token 최대 수명 + clockSkew 경과 후"]
  K4 --> K5["구 kid 토큰이 더 이상<br/>들어오지 않는지 확인"]
```

순서를 뒤집으면 그 사이에 발급된 토큰이 검증되지 않습니다. 3단계의 대기 시간은 **"이미 발급된 토큰이 모두 만료될 때까지"**이므로 `Access Token 최대 수명 + clockSkew`입니다. Refresh Token은 서명 검증 대상이 아니라 저장소 조회로 처리하므로(2장) 여기 영향이 없습니다.

### 4.3 Spring에서의 JWKS 재조회 — 캐시와 레이트 리밋

`NimbusJwtDecoder.withJwkSetUri(...)`는 Nimbus의 `JWKSource`로 JWKS를 가져와 캐시합니다. 모르는 `kid`가 오면 JWKS를 다시 받아 오는데, Spring Security 7.0.x 소스에서 이 부분은 이렇게 구성됩니다.

```java
JWKSourceBuilder.create(new SpringJWKSource<>(this.restOperations, this.cache, jwkSetUri))
        .refreshAheadCache(false)
        .rateLimited(false)          // Nimbus의 재조회 제한을 끈다
        .cache(this.cache instanceof NoOpCache)
        .build();
```

운영에서 문제가 되는 지점은 세 가지입니다.

1. **재조회에 레이트 리밋이 없습니다.** 임의의 `kid`를 가진 토큰을 계속 보내면 매번 JWKS 엔드포인트를 때립니다. 검증자 쪽에서 `kid` 형식을 검사하거나, 게이트웨이에서 인증 경로 요청 수를 제한하세요.
2. **재조회는 `ReentrantLock`으로 직렬화됩니다.** 한 스레드가 JWKS를 가져오는 동안 나머지는 기다립니다. JWKS 조회의 기본 타임아웃은 **connect 30초·read 30초**라, 발급 서버가 느려지면 검증 스레드가 그만큼 묶입니다. 타임아웃 예산은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)에서 다룬 계층 설계를 그대로 적용하세요.
3. **캐시를 인스턴스 간 공유하지 않으면** 인스턴스 수만큼 JWKS를 가져옵니다. `cache(Cache)`로 Spring Cache를 넘기면 공유할 수 있습니다.

> 키 회전을 자동화할 때는 1단계(새 공개키 배포)를 **먼저**, 충분한 대기 후에 2단계(서명 전환)를 하세요. 배포 스크립트가 두 단계를 한 커밋에 넣으면, JWKS 캐시가 남아 있는 검증 서버에서 새 토큰이 `kid` 미스로 거부되는 창이 생깁니다.

## 5. Spring Security 7 실무 함정

### 5.1 스타터 이름이 바뀌었다

Spring Boot 4.0.0(2025-11-20 GA)에서 리소스 서버 스타터는 이름이 바뀌었습니다. 기존 `spring-boot-starter-oauth2-resource-server`의 POM 설명은 "deprecated in favor of `spring-boot-starter-security-oauth2-resource-server`"입니다.

```xml
<dependency>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-security-oauth2-resource-server</artifactId>
</dependency>
```

기존 이름도 계속 동작하지만, 새 프로젝트라면 새 이름으로 시작하는 편이 좋습니다.

### 5.2 `clockSkew` 기본 60초 — 그리고 문서 예시의 함정

`JwtTimestampValidator`의 기본 허용 오차는 **60초**입니다(`DEFAULT_MAX_CLOCK_SKEW = Duration.of(60, ChronoUnit.SECONDS)`). 서버 간 시계 오차가 이보다 크면 정상 토큰이 `Jwt expired at ...`로 거부됩니다. 그런데 이 값을 바꾸려고 공식 문서의 예시를 그대로 쓰면 다른 것이 함께 사라집니다.

```java
// 문서에 실려 있는 예시 (그대로 쓰면 위험)
@Bean
JwtDecoder jwtDecoder() {
    NimbusJwtDecoder jwtDecoder = (NimbusJwtDecoder) JwtDecoders.fromIssuerLocation(issuerUri);

    OAuth2TokenValidator<Jwt> withClockSkew = new DelegatingOAuth2TokenValidator<>(
            new JwtTimestampValidator(Duration.ofSeconds(60)),
            new JwtIssuerValidator(issuerUri));

    jwtDecoder.setJwtValidator(withClockSkew);   // 기본 검증기를 통째로 덮어쓴다
    return jwtDecoder;
}
```

`setJwtValidator(...)`는 **덮어쓰기**입니다. Boot 자동 구성이 넣는 `JwtValidators.createDefaultWithIssuer(...)` 안에는 `X509CertificateThumbprintValidator`, `JwtTypeValidator`, `JwtTimestampValidator`가 들어 있는데, 위 코드는 그중 타임스탬프와 발급자만 남기고 나머지를 지웁니다. 게다가 `JwtDecoders.fromIssuerLocation(...)`으로 디코더를 새로 만들기 때문에 `spring.security.oauth2.resourceserver.jwt.jwk-set-uri`·`jws-algorithms` 설정도 함께 무시됩니다.

이 문제는 [spring-security#18230](https://github.com/spring-projects/spring-security/issues/18230)("Setting clock-skew according to documentation disables security features", 2025-11-27 등록, 2026-12 기준 open)으로 보고돼 있습니다. Boot 4.0에는 `clock-skew` 프로퍼티가 없어서(속성 클래스에 해당 필드가 없습니다) 지금은 코드로 처리해야 합니다. 안전한 방법은 **기본 검증기를 유지한 채 목록에 더하는** 것입니다.

```java
@Bean
JwtDecoder jwtDecoder(OAuth2ResourceServerProperties props) {
    var jwt = props.getJwt();

    NimbusJwtDecoder decoder = NimbusJwtDecoder
            .withJwkSetUri(jwt.getJwkSetUri())
            .jwsAlgorithms(algs -> algs.add(SignatureAlgorithm.ES256))
            .build();

    List<OAuth2TokenValidator<Jwt>> validators = new ArrayList<>();
    validators.add(new JwtTimestampValidator(Duration.ofSeconds(30)));   // 이 값만 바꾼다
    validators.add(new JwtIssuerValidator(jwt.getIssuerUri()));
    validators.add(new JwtClaimValidator<List<String>>(JwtClaimNames.AUD,
            aud -> aud != null && aud.contains("my-api")));

    decoder.setJwtValidator(JwtValidators.createDefaultWithValidators(validators));
    return decoder;
}
```

`createDefaultWithValidators(...)`(6.3부터)는 넘긴 목록에 없는 기본 검증기(`X509CertificateThumbprintValidator`, `JwtTimestampValidator`, `JwtTypeValidator`)를 **앞에 채워** 넣습니다. 즉 목록에 직접 넣은 `JwtTimestampValidator`만 내 설정을 쓰고, 나머지 기본 검증은 그대로 유지됩니다.

### 5.3 `exp`가 없는 토큰이 통과한다

Spring Security 7.0의 `JwtTimestampValidator`에는 `allowEmptyExpiryClaim`이 생겼고 **기본값이 `true`** 입니다. `exp`가 없는 토큰은 타임스탬프 검증을 그냥 통과합니다. `nbf`도 마찬가지(`allowEmptyNotBeforeClaim` 기본 `true`)입니다.

```java
var timestamp = new JwtTimestampValidator(Duration.ofSeconds(30));
timestamp.setAllowEmptyExpiryClaim(false);   // exp 없는 토큰은 거부
timestamp.setAllowEmptyNotBeforeClaim(false);
```

발급 서버를 직접 운영한다면 항상 `exp`를 넣겠지만, 외부 IdP나 사내 다른 팀이 발급한 토큰을 받는 입장이라면 이 기본값을 알고 있어야 합니다. "만료 없는 토큰"은 무효화 설계 전체를 무력화합니다.

### 5.4 `typ: at+jwt` 토큰이 기본 검증기에서 거부된다

RFC 9068(JWT 프로파일)을 따르는 Access Token은 헤더에 `typ: at+jwt`를 씁니다. 그런데 `createDefaultWithIssuer(...)`·`createDefaultWithValidators(...)`가 넣는 `JwtTypeValidator.jwt()`는 **`JWT` 또는 헤더 없음**만 허용합니다. 즉 RFC 9068 토큰은 기본 설정에서 `typ` 검증에 걸립니다.

`JwtValidators.createAtJwtValidator()`가 정답처럼 보이지만, 이 빌더는 `client_id` 검증을 **필수**로 요구합니다(`client_id must be validated`). 리소스 서버 입장에서는 맞지 않는 요구입니다. 이 불일치는 [spring-security#19115](https://github.com/spring-projects/spring-security/issues/19115)(2026-04-20 등록, open)로 보고돼 있고, 문서의 `.validateTypes(false)`는 실제 API(`validateType`, 단수)와 다르며 `withIssuerLocation` 경로에는 없습니다.

현실적인 우회는 `withJwkSetUri` 빌더에서 타입 검증을 끄고, 허용 타입을 직접 지정하는 것입니다.

```java
NimbusJwtDecoder decoder = NimbusJwtDecoder
        .withJwkSetUri(jwkSetUri)
        .validateType(false)                       // 빌더 기본 타입 검증 끄기
        .build();

decoder.setJwtValidator(JwtValidators.createDefaultWithValidators(List.of(
        new JwtTypeValidator("at+jwt", "application/at+jwt"),
        new JwtTimestampValidator(Duration.ofSeconds(30)),
        new JwtIssuerValidator(issuerUri))));
```

### 5.5 알고리즘은 기본이 `RS256` 하나다

Boot 4의 `OAuth2ResourceServerProperties.Jwt#jwsAlgorithms` 기본값은 `["RS256"]`입니다. `ES256`이나 `EdDSA`로 서명한 토큰을 받으려면 명시해야 합니다. 그리고 `alg` 헤더를 그대로 믿지 마세요.

- 검증에 쓸 알고리즘을 **명시적으로 허용 목록**으로 고정합니다(Boot는 `jws-algorithms`, 코드는 `jwsAlgorithms(...)`).
- `alg: none`은 어떤 경로에서도 허용하지 않습니다.
- HS256과 RS256을 같은 엔드포인트에서 함께 받지 않습니다. 공개키를 HMAC 비밀키로 오인하게 만드는 **키 혼동 공격**의 통로가 됩니다.

### 5.6 `aud`를 확인하지 않으면 다른 서비스의 토큰이 통과한다

같은 발급 서버를 쓰는 서비스가 둘 이상이면, A 서비스용 토큰이 B 서비스에서도 유효합니다. `aud` 검증은 선택이 아니라 **신뢰 경계**입니다. Boot는 `audiences` 프로퍼티로, 코드는 `JwtClaimValidator`나 `JwtAudienceValidator`로 확인합니다.

## 6. 체크리스트와 안티패턴

### 6.1 안티패턴

| 안티패턴 | 왜 위험한가 | 대응 |
|---|---|---|
| Refresh Token을 `localStorage`에 | XSS 한 번으로 14일짜리 열쇠 유출 | `__Host-` + `HttpOnly` 쿠키, Access는 메모리 |
| Access Token 수명 24시간+ | 유출 시 하루 종일 유효, 무효화 수단 없음 | 5~15분, 필요 시 `jti`/버전 검증 |
| 회전 없이 같은 Refresh Token 재사용 | 유출돼도 영원히 조용함 | RTR + Family 폐기 |
| 회전은 하지만 계보를 안 남김 | 재사용을 탐지할 수 없음 | `family_id`·`replaced_by` 보관 |
| `reuse-window`를 길게 | 탈취 직후 재사용을 놓침 | 유예는 초 단위, 로그로 관측 |
| 로그아웃 = 클라이언트 저장소 삭제 | 서버 토큰은 그대로 살아 있음 | Family 폐기 + `jti`/버전 무효화 |
| 비밀번호 변경 후 기존 토큰 유지 | 탈취자가 계속 접근 | `token_version` 증가, Refresh도 검사 |
| HS256 비밀키를 여러 서비스에 배포 | 검증자가 토큰을 위조할 수 있음 | 비대칭키 + JWKS |
| 키 회전 시 구 키를 즉시 삭제 | 발급 중 토큰이 검증 실패 | 3단계(배포 → 전환 → 제거) |
| `alg` 헤더 신뢰 | `none`·키 혼동 공격 | 허용 알고리즘 고정 |
| payload에 민감정보 | 서명은 무결성일 뿐, 암호화가 아님 | 최소 클레임만, 필요하면 JWE |
| 변동 잦은 권한을 토큰에 적재 | 권한 회수가 만료까지 안 됨 | 토큰은 최소 권한, 상세는 조회 |
| `aud` 미검증 | 다른 서비스 토큰으로 접근 | `audiences` 명시 |
| 재발급 엔드포인트 무제한 | 훔친 토큰으로 대량 시도 | Rate Limiting + 실패 로그 |
| `exp` 없는 토큰 허용 | 만료·무효화 설계가 무의미 | `allowEmptyExpiryClaim=false` |

### 6.2 배포 전 체크리스트

- [ ] Refresh Token이 JavaScript에서 읽히지 않는가(`HttpOnly`), HTTPS에서만 오가는가
- [ ] 쿠키 이름이 `__Host-`이고 `Domain`이 없는가
- [ ] 재발급 엔드포인트에 `SameSite` + `Origin` 검증이 있는가
- [ ] 회전이 켜져 있고, 폐기된 토큰 재사용 시 Family가 폐기되는가
- [ ] 절대 수명과 유휴 만료가 Family 단위로 고정돼 있는가
- [ ] 로그아웃·비밀번호 변경이 서버 상태를 바꾸는가(저장소 삭제만이 아닌가)
- [ ] Refresh Token 원문이 DB에 없는가(해시만 저장)
- [ ] `aud`·`iss`·`exp`를 모두 검증하는가, `exp` 없는 토큰을 거부하는가
- [ ] 허용 알고리즘이 명시돼 있고 `alg: none`이 불가능한가
- [ ] 키 회전 절차에 "새 공개키 먼저, 서명 전환은 그다음"이 있는가
- [ ] JWKS 조회 타임아웃과 실패 시 동작이 정해져 있는가
- [ ] 재발급 실패·재사용 탐지가 로그와 지표로 보이는가

### 6.3 마무리

JWT 인증에서 어려운 것은 서명 검증 코드가 아니라 **"이 토큰을 지금 끊을 수 있는가"** 입니다. 저장 위치를 정할 때 XSS와 CSRF 중 무엇을 어떻게 관리할지 정하고, 회전을 켤 때 정상 사용자가 로그아웃되는 조건을 정하고, 무효화 수단을 검증 경로에 하나 넣어 두면 대부분의 사고 시나리오가 "피해 기간이 짧은 사건"으로 끝납니다.

토큰 수명을 짧게 잡는 것은 그 자체로 답이 아니라, 위험을 **관측 가능한 시간 창**으로 줄이는 일입니다. 그 창 안에서 무슨 일이 일어났는지 볼 수 있게 로그와 지표를 붙여 두세요. 다음 글이 다룰 서비스 간 인증도 결국 같은 질문에서 출발합니다.
