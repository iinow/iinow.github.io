---
layout: post
title: "Passkeys·WebAuthn Level 3 실무 설계 — Spring Security 7, Signals API, 계정 복구까지"
summary: "WebAuthn Level 3의 Signals API, BE/BS·signCount 정책, Spring Security 7.2.1(spring-security-webauthn·WebAuthn4J) 구현 함정, Conditional UI와 안전한 계정 복구까지 정리합니다."
image: /img/og/passkeys-webauthn-spring-security-design.png
image_alt: "Passkeys·WebAuthn Level 3 실무 설계 — Spring Security 7, Signals API, 계정 복구까지"
category: 개발
lang: ko
ref: passkeys-webauthn-spring-security-design
---

<dl class="facts">
  <div><dt>표준</dt><dd>Level 3</dd></div>
  <div><dt>Spring Security</dt><dd>7.2.1</dd></div>
  <div><dt>WebAuthn4J</dt><dd>0.31.11</dd></div>
  <div><dt>복제 탐지</dt><dd>BE/BS</dd></div>
</dl>

패스키(Passkey)는 비밀번호 대신 쓰는 **검색 가능(discoverable) WebAuthn 공개키 자격 증명**입니다. 개인키는 인증기(플랫폼·보안키·비밀번호 관리자)를 떠나지 않고, 서버(RP, 의존 당사자)는 공개키만 저장합니다. 자격 증명은 RP ID라는 도메인에 묶여 서명에 RP ID 해시가 들어가므로, 가짜 사이트에 입력해도 공격자가 쓸 수 없습니다. 2026년 8월 25일 WebAuthn Level 3가 W3C Recommendation이 되면서 Signals API, `getClientCapabilities()`, Client Hints, Related Origin Requests, BE/BS 백업 플래그가 표준으로 확정됐습니다. 서버 쪽 구현도 바뀌었습니다. Spring Security 7은 WebAuthn 지원을 별도 아티팩트 `spring-security-webauthn`으로 분리했고, 7.2.1(2026-12-18)은 Spring Boot 4.2.1과 WebAuthn4J 0.31.11.RELEASE를 기준으로 동작합니다.

"패스키 로그인 버튼을 붙였다"와 "운영에서 비밀번호를 패스키로 바꿨다" 사이에는 생각보다 많은 결정이 있습니다. 동기화 패스키와 기기 귀속 패스키 중 무엇을 허용할지, `signCount`가 줄어들 때 사용자를 잠글지, Spring Security의 기본 인메모리 저장소를 알고 쓸지, 마지막 패스키를 잃은 사용자를 어떤 경로로 복구할지가 모두 실제 장애와 계정 탈취로 이어집니다. 이 글은 Spring Boot 4.2.1·Spring Security 7.2.1·WebAuthn Level 3 기준으로 그 결정을 코드와 정책으로 정리합니다.

1. 왜 패스키인가 — 동기화 패스키와 기기 귀속 패스키, 위협 모델과 AAL 비교
2. WebAuthn Level 3(2026-08-25) — Signals API, `getClientCapabilities()`, Client Hints, Related Origin Requests
3. BE/BS 플래그와 `signCount` — 복제 탐지 정책을 어떻게 설계할 것인가
4. Spring Security 7 `spring-security-webauthn` 실무 구현과 함정 3가지
5. Conditional UI, 자격 증명 관리, 안전한 계정 복구
6. 도입·마이그레이션 전략, 운영 감사·로깅, 배포 전 체크리스트

## 1. 왜 패스키인가 — 동기화 패스키와 기기 귀속 패스키

### 1.1 공개키 인증이 없애는 것과 남기는 것

비밀번호·OTP·푸시 승인은 모두 **공유 비밀(shared secret)** 을 서버로 보내거나, 사용자가 코드를 읽어 입력하는 구조입니다. 피싱 사이트는 그 비밀을 그대로 받아 진짜 서비스로 중계할 수 있고, OTP는 실시간 중계(adversary-in-the-middle)에 취약합니다. NIST SP 800-63B-4 §3.2.5는 인증기 출력을 사용자가 직접 입력하는 OTP·아웃오브밴드 방식은 **피싱 저항성이 없다**고 명시합니다.

패스키는 서명 대상이 `authenticatorData`(RP ID 해시 포함)와 `clientDataJSON`의 해시(origin·challenge 포함)라서, 공격자가 다른 도메인에서 받은 서명을 재사용할 수 없습니다. 서버는 저장한 공개키로 서명을 검증하고, challenge가 그 세션에서 발급한 값인지, origin이 허용 목록에 있는지, RP ID 해시가 기대값인지 확인합니다. 이 조합이 **피싱 저항성·재전송 저항성·검증자 이름 바인딩**을 만듭니다.

하지만 패스키가 계정 보안 전체를 해결하지는 않습니다. OWASP Passkey Security Cheat Sheet가 먼저 짚는 한계는 이렇습니다.

- 이미 탈취된 **로그인 세션**에서 공격자가 자기 패스키를 추가하는 것은 막지 못합니다.
- **복구 경로**가 약하면 패스키를 우회할 수 있습니다.
- 서버에서 자격 증명 레코드를 다른 계정에 잘못 연결하면 그대로 계정 탈취입니다.
- 패스키 로그인 뒤의 인가·세션 관리·애플리케이션 취약점은 별개 문제입니다.

그래서 세션은 로그인 직후 회전하고(짧은 수명의 액세스 토큰과 회전하는 리프레시 토큰 설계는 [JWT 인증과 Refresh Token Rotation 실무 설계](/posts/jwt-refresh-token-design/) 참고), 패스키 추가·삭제 같은 민감한 변경은 최근 재인증과 권한 설계([권한 설계(RBAC·ABAC·ReBAC) 실무](/posts/authorization-rbac-abac-rebac-design/))로 묶어야 합니다.

### 1.2 동기화 패스키(BE=1)와 기기 귀속 패스키(BE=0)

WebAuthn은 패스키를 인증기의 백업 가능성으로 나눕니다. 인증기 데이터의 **BE(Backup Eligibility)** 플래그가 1이면 여러 기기로 복제·동기화될 수 있는 **멀티 디바이스 자격 증명**(iCloud 키체인, Google 비밀번호 관리자, 1Password 같은 동기화 패스키)이고, 0이면 개인키가 그 인증기를 떠나지 않는 **싱글 디바이스 자격 증명**(YubiKey 같은 보안키, TPM/보안칩에 묶인 Windows Hello·Android 기기 바운드 패스키)입니다.

두 종류는 보안 특성이 다릅니다.

| 항목 | 동기화 패스키 (BE=1) | 기기 귀속 패스키 (BE=0) |
|---|---|---|
| 개인키 위치 | 자격 증명 제공자의 동기화 저장소·기기 | 인증기 내부(보안 요소·보안키) |
| 편의성 | 기기를 잃어도 다른 기기에서 바로 로그인 | 잃으면 그 자격 증명은 끝. 여분 인증기 필요 |
| 주요 위협 | 제공자 계정 탈취, 기기 잠금 해제 우회, 동기화 저장소 침해 | 기기·보안키 분실, 물리적 탈취 후 PIN 추측 |
| `signCount` | 0이거나 비단조일 수 있음 | 대개 단조 증가 |
| `backupState`(BS) | 백업 설정에 따라 0↔1 전이 | 항상 0 |
| NIST AAL3 | **사용 불가**(내보낼 수 없는 키 요구) | 하드웨어 보호 + UV + 피싱 저항이면 가능 |

실무에서 공개 서비스가 동기화 패스키를 막을 이유는 거의 없습니다. 오히려 사용자가 기기를 잃어도 로그인할 수 있게 해 주는 것이 **복구 경로를 약하게 만들지 않는** 가장 좋은 방법입니다. 반면 금융·공공·내부 관리자처럼 높은 보증 수준(AAL3)이 필요한 경로는 기기 귀속 패스키와 하드웨어 attestation, UV 필수를 요구해야 합니다. OWASP도 동기화 패스키는 적용 가능한 보증 수준이 제한된다는 점을 분명히 적고 있습니다.

### 1.3 보증 수준(AAL) 비교와 선택 기준

| 보증 수준 | NIST SP 800-63B-4 요구 | 패스키로 맞추는 방법 |
|---|---|---|
| AAL1 | 단일 요소 | 패스키 단독(UP만)도 가능. 비밀번호보다 나은 기본값이지만 MFA는 아님 |
| AAL2 | 다중 요소. 동기화 인증기 허용 | 패스키 + UV(생체·PIN)로 요구하고, 여러 인증기·복구 코드를 함께 등록 |
| AAL3 | 내보낼 수 없는 개인키의 하드웨어 보호, 피싱 저항, 인증 의도 | BE=0 기기 귀속 키 + UV 필수. 동기화 패스키는 AAL3 불가 |

```mermaid
flowchart TD
  A["계정의 보증 수준과 복구 정책 정하기"] --> B{"AAL3 같은<br/>하드웨어 보증이 필요한가"}
  B -->|"예"| C["기기 귀속 패스키만 허용<br/>BE=0, UV 필수, 보안키·TPM"]
  B -->|"아니요"| D["동기화 패스키 허용<br/>BE=1, iCloud·Google 비밀번호 관리자"]
  C --> E["여분 보안키 2개 이상 등록<br/>attestation·제조사 정책 확인"]
  D --> F["여러 기기·제공자 등록 유도<br/>복구 코드·다중 패스키 필수"]
  E --> G["signCount·BS는 참고 신호만<br/>복구 경로를 인증과 같은 강도로"]
  F --> G
```

판단 기준은 세 가지입니다. 첫째, 이 계정에서 뚫렸을 때의 피해가 얼마나 큰가(AAL 요구). 둘째, 사용자가 무엇을 잃을 수 있는가(기기 분실·제공자 계정 탈취). 셋째, 잃었을 때 어떤 경로로 돌아올 수 있는가(복구). 첫 번째가 높다고 나머지를 건너뛰면, 강한 패스키를 달아 두고도 약한 이메일 복구 링크로 계정이 뚫립니다.

### 1.4 도입 전에 정해야 하는 RP ID와 origin

패스키를 처음 설계할 때 가장 되돌리기 어려운 결정은 **RP ID**입니다. RP ID는 자격 증명이 묶이는 도메인이고, `example.com`으로 등록한 패스키는 `app.example.com` 같은 하위 도메인에서도 쓸 수 있지만 그 반대는 안 됩니다. OWASP는 의도하지 않은 서브도메인과 자격 증명을 공유하지 않도록 **의도한 애플리케이션을 모두 덮는 가장 좁고 안정적인 도메인**을 쓰라고 권합니다. RP ID 범위 안의 한 origin이 침해되면 그 범위 전체가 영향을 받기 때문입니다.

- 서버는 등록과 인증에서 **같은 기대 RP ID**를 써야 하고, origin은 스킴·호스트·포트를 포함한 **정확한 문자열 허용 목록**으로 검증해야 합니다. 요청 헤더(`Host`, `Origin`을 가공한 값)로 기대 origin을 만들면 안 됩니다.
- 네이티브 앱에서 오는 origin은 플랫폼마다 다릅니다. Apple은 `https://<RP ID>` 형태, Android는 `android:apk-key-hash:<해시>` 형태이며, 두 플랫폼 모두 `/.well-known/assetlinks.json`(Android)과 `/.well-known/apple-app-site-association`의 `webcredentials`(Apple)로 앱-도메인 연결을 확인합니다. 이 파일들도 origin 허용 목록과 같은 변경 관리 대상으로 다뤄야 합니다.
- HTTPS는 필수입니다(WebAuthn은 보안 컨텍스트에서만 동작). 인증서 갱신·도메인 회전은 [TLS 1.3·mTLS와 cert-manager 실무 설계](/posts/tls-mtls-cert-manager-production-design/)의 자동화 패턴을 따릅니다.

## 2. WebAuthn Level 3 — W3C Recommendation(2026-08-25)의 주요 변화

### 2.1 Level 2에서 Level 3으로

WebAuthn Level 3는 2026년 8월 25일에 W3C Recommendation이 됐고, 2026년 5월 26일 Candidate Recommendation Snapshot 이후 실질 변경은 없었습니다. 이전 버전은 2021년 4월 8일 Recommendation이었던 Level 2입니다. Level 3가 더한 주요 기능은 다음과 같습니다.

- **JSON 직렬화 메서드**: `credential.toJSON()`, `PublicKeyCredential.parseCreationOptionsFromJSON()`, `parseRequestOptionsFromJSON()`. 서버 JSON을 그대로 WebAuthn API로 옮길 수 있어 base64url 변환 코드가 줄어듭니다.
- **조건부 중재(conditional mediation)**: 인증(`get`)과 등록(`create`) 모두에서 사용자 이름 입력창의 자동완성에 패스키를 띄울 수 있습니다(5장).
- **`getClientCapabilities()`**: 클라이언트가 어떤 기능을 지원하는지 RP가 미리 물어볼 수 있습니다.
- **Signals API**: 서버가 인증기 로컬 목록에서 지워진 자격 증명·바뀐 사용자 이름 정보를 맞출 수 있습니다.
- **`PublicKeyCredentialHint`**: `security-key`, `client-device`, `hybrid` 힌트.
- **Related Origin Requests**: 하나의 RP ID에 여러 도메인 origin을 연결하는 `/.well-known/webauthn`.
- **BE/BS 플래그**: 백업 가능성·현재 백업 상태가 사양으로 확정됐습니다(3장).
- **`topOrigin`**, `hybrid` 전송, Attestation Formats, PRF 확장 등.

한 가지 주의할 점은 Level 3의 deprecation입니다. 등록 옵션의 `publicKey.rp.name`, `publicKey.user.name`, `publicKey.user.displayName`은 deprecated로 표시됐고, `tokenBinding`은 예약입니다. `pubKeyCredParams`에 `-9`(ESP256), `-51`(ESP384), `-52`(ESP512), `-19`(Ed25519)를 쓰지 말라는 권고도 추가됐습니다.

### 2.2 Signals API — 서버와 인증기의 자격 증명 상태 맞추기

사용자가 서비스 화면에서 패스키를 지워도, 인증기(브라우저·OS·비밀번호 관리자)의 로컬 목록에는 그 자격 증명이 남아 있습니다. 다음 로그인에서 사용자가 지운 패스키를 선택하면 서버는 모르는 자격 증명이라며 거절하고, 사용자는 "왜 안 되지"를 반복합니다. 반대로 사용자가 이메일을 바꿔도 인증기 자동완성에는 옛 이름이 표시됩니다. Signals API는 이 불일치를 서버가 인증기에 알려 주는 메서드 세 개입니다.

| 메서드 | 언제 부르나 | 입력 | 프라이버시 |
|---|---|---|---|
| `signalUnknownCredential` | 로그인 실패: 서버가 자격 증명을 모를 때 | `{ rpId, credentialId }` | 미인증 컨텍스트에서 호출 가능. 전체 목록·user handle을 넘기지 않아 계정 열거를 유발하지 않음 |
| `signalAllAcceptedCredentials` | 인증된 세션에서 자격 증명을 삭제·변경한 뒤 | `{ rpId, userId, allAcceptedCredentialIds }` | 전체 목록을 넘기므로 **인증된 상태에서만**. 스펙은 인증된 경우 이 메서드를 `signalUnknownCredential`보다 우선하라고 권함 |
| `signalCurrentUserDetails` | 인증된 세션에서 이름·표시 이름을 바꾼 뒤 | `{ rpId, userId, name, displayName }` | 인증된 상태 전용. 인증기의 `otherUI`를 갱신 |

세 메서드는 모두 `Promise<undefined>`를 반환합니다. 인증기가 실제로 목록을 수정했는지 여부는 돌려주지 않고, base64url 디코딩 오류나 RP ID 검증 실패 같은 입력 오류만 거절합니다. 그래서 "fire-and-forget"으로 부르되, 실패가 사용자 흐름을 막지 않게 합니다. 무엇보다 **서버 쪽 폐기가 먼저**입니다. Signals는 인증기 로컬 상태를 맞추는 보조 수단이지 서버의 자격 증명 무효화를 대신하지 않습니다.

```js
async function hasCapability(key) {
  if (typeof PublicKeyCredential.getClientCapabilities !== "function") return false;
  const caps = await PublicKeyCredential.getClientCapabilities();
  return caps[key] === true;
}

// 로그인이 거절된 직후: 서버가 모르는 자격 증명이라고 알려 준다
async function signalUnknownCredential(credentialId) {
  if (!(await hasCapability("signalUnknownCredential"))) return;
  await PublicKeyCredential.signalUnknownCredential({
    rpId: "example.com",
    credentialId, // base64url
  });
}

// 인증된 자격 증명 관리 화면에서 패스키를 지운 뒤: 남은 목록 전체를 보낸다
async function syncAcceptedCredentials(userId, remainingCredentialIds) {
  if (!(await hasCapability("signalAllAcceptedCredentials"))) return;
  await PublicKeyCredential.signalAllAcceptedCredentials({
    rpId: "example.com",
    userId, // base64url user handle
    allAcceptedCredentialIds: remainingCredentialIds,
  });
}

// 이름 변경 뒤
async function syncUserDetails(userId, name, displayName) {
  if (!(await hasCapability("signalCurrentUserDetails"))) return;
  await PublicKeyCredential.signalCurrentUserDetails({
    rpId: "example.com",
    userId,
    name,
    displayName,
  });
}
```

```mermaid
sequenceDiagram
  participant B as 브라우저
  participant RP as 의존 당사자 서버
  participant A as 인증기
  B->>RP: 패스키로 로그인 시도
  RP-->>B: 모르는 credentialId라 거절
  Note over B,RP: 미인증 상태에서도 signalUnknownCredential 호출 가능
  B->>A: signalUnknownCredential rpId credentialId
  A-->>A: 로컬 목록에서 해당 패스키 숨김
  Note over B,A: 처리 성공 여부는 돌려주지 않음
  B->>RP: 로그인 후 자격 증명 관리 화면에서 삭제
  RP-->>B: 남은 자격 증명 목록 전체
  B->>A: signalAllAcceptedCredentials rpId userId 목록
  A-->>A: 목록에 없는 자격 증명 제거
  B->>A: signalCurrentUserDetails 이름 변경 반영
```

### 2.3 `getClientCapabilities()` — 기능 탐지와 점진적 향상

`PublicKeyCredential.getClientCapabilities()`는 인자 없이 호출하고, 기능 키를 불리언으로 담은 레코드를 반환합니다. 키는 사전순 정렬되고, **키가 아예 없으면 "모름"** 을 뜻합니다(false와 다릅니다). 클라이언트는 9개 `ClientCapability` 값에 더해, 구현한 확장마다 `extension:<확장 ID>` 키를 `true`로 넣는 것이 권장됩니다.

| 기능 키 | 지원한다는 뜻 | UI에 쓰는 법 |
|---|---|---|
| `conditionalGet` | 인증의 조건부 중재(자동완성 로그인) | `autocomplete="username webauthn"` 입력창에 패스키 표시 |
| `conditionalCreate` | 등록의 조건부 중재 | 비밀번호 로그인 후 패스키 승격 유도 |
| `hybridTransport` | 휴대폰을 이용한 하이브리드 전송 | 데스크톱에서 "휴대폰으로 로그인" 안내 |
| `passkeyPlatformAuthenticator` | 플랫폼 인증기 패스키(로컬·하이브리드) | 기본 패스키 로그인 버튼 노출 |
| `userVerifyingPlatformAuthenticator` | UV 가능한 플랫폼 인증기 | 생체·PIN 기반 패스키 안내 |
| `relatedOrigins` | Related Origin Requests 지원 | 멀티 도메인 흐름 노출 |
| `signalAllAcceptedCredentials` | Signals API 지원 | 삭제 후 동기화 호출 |
| `signalCurrentUserDetails` | Signals API 지원 | 이름 변경 동기화 호출 |
| `signalUnknownCredential` | Signals API 지원 | 로그인 실패 후 정리 호출 |

```js
const caps = (await PublicKeyCredential.getClientCapabilities?.()) ?? {};
if (caps.conditionalGet) {
  startConditionalPasskeyLogin(); // 5.1절: 자동완성에 패스키 띄우기
} else {
  showPasskeyButton();             // 일반 패스키 로그인 버튼으로 폴백
}
```

기능 탐지는 "있으면 좋은 것"을 켜는 데 씁니다. 패스키 로그인 자체의 보안 검증은 클라이언트가 무엇을 보고했든 서버에서 같아야 합니다.

### 2.4 Client Hints — `security-key`, `client-device`, `hybrid`

Level 3는 RP가 사용자 에이전트에 "어떤 방식으로 인증하는 게 가장 자연스러운지" 알려 주는 `hints` 배열을 추가했습니다. 값은 `security-key`(물리 보안키), `client-device`(이 기기의 플랫폼 인증기), `hybrid`(휴대폰을 이용한 하이브리드) 세 가지입니다.

- 힌트는 **요구 사항이 아니고** 사용자 에이전트를 강제하지 않습니다. 선호도가 높은 순서대로 보내고, 서로 모순되면 **첫 번째가 이깁니다**. 더 구체적인 힌트를 덜 구체적인 것보다 앞에 둡니다.
- 힌트는 `transports`·`authenticatorAttachment`와 충돌할 수 있고, 충돌하면 **힌트가 우선**합니다. `transports`는 검색 가능한 자격 증명에서 비어 있을 수 있어, 힌트가 유일한 표현 수단이 되는 경우도 있습니다.
- 힌트를 모르는 구형 브라우저는 이 필드를 무시합니다. 구형 브라우저에서도 의도가 통하도록 `authenticatorSelection.authenticatorAttachment`(`platform`/`cross-platform`)를 함께 두는 편이 안전합니다.

```js
const publicKey = {
  ...optionsFromServer,
  hints: ["client-device", "hybrid"], // 내장 인증기 → 휴대폰 순
};
await navigator.credentials.get({ publicKey });
```

기준 버전인 Spring Security 7.2.1의 옵션 빌더에는 `hints` 필드가 없습니다. 힌트를 쓰려면 프런트엔드에서 서버가 준 옵션 객체에 `hints`를 채워 넣거나 자체 옵션 엔드포인트를 두면 됩니다.

### 2.5 Related Origin Requests — 여러 도메인에서 같은 패스키

WebAuthn은 기본적으로 호출 origin의 effective domain을 RP ID로 씁니다. `www.example.com`과 `login.example.com`처럼 여러 도메인에서 같은 패스키를 쓰려면 예전에는 상위 도메인(`example.com`)을 RP ID로 두고 모든 하위 도메인이 같은 RP ID를 공유하는 수밖에 없었습니다. Level 3의 **Related Origin Requests**는 대신 RP ID 도메인에 작은 JSON 파일을 두고 다른 origin을 명시적으로 나열하는 방법을 제공합니다.

`https://example.com/.well-known/webauthn`:

```json
{
  "origins": [
    "https://app.example.com",
    "https://login.example.com"
  ]
}
```

- 클라이언트는 `https://<rpId>/.well-known/webauthn`을 **자격 증명·리퍼러 없이 HTTPS로** 가져와야 하고, 리디렉션 후 상태 코드가 200, `Content-Type`이 `application/json`, 본문이 `origins` 문자열 배열을 가진 JSON 객체여야 합니다. 어긋나면 `SecurityError`입니다.
- 클라이언트 정책에 따라 등록 가능 도메인 라벨 수(`maxLabels`) 제한이 있습니다. 클라이언트가 Related Origin Requests를 지원하지 않으면, 호출 origin과 다른 RP ID를 지정한 요청은 `SecurityError`로 거절됩니다.
- 서버 쪽에서는 `origin`이 여전히 **정확한 허용 목록**에 있어야 합니다. Spring Security에서는 `webAuthn((webAuthn) -> webAuthn.allowedOrigins("https://app.example.com", "https://login.example.com"))`처럼 그 origin들을 넣습니다. `/.well-known/webauthn`이 남용되지 않도록 파일 자체를 변경 관리 대상으로 두고, 필요 이상으로 넓히지 않습니다.

## 3. BE/BS 플래그와 `signCount` — 복제 탐지 정책 설계

### 3.1 authenticator data 구조와 플래그 비트

인증 응답의 `authenticatorData`는 37바이트 이상의 이진 구조입니다.

| 필드 | 길이 | 내용 |
|---|---|---|
| `rpIdHash` | 32바이트 | 자격 증명이 묶인 RP ID의 SHA-256 해시 |
| `flags` | 1바이트 | 아래 비트 표 |
| `signCount` | 4바이트 | 서명 카운터(32비트 부호 없는 빅엔디언) |
| `attestedCredentialData` | 가변 | `AT`(bit 6)가 1일 때만(등록) |
| `extensions` | 가변 | `ED`(bit 7)가 1일 때만 |

`flags` 비트(LSB가 bit 0)는 이렇습니다.

| 비트 | 이름 | 의미 |
|---|---|---|
| 0 | UP | 사용자가 존재함(터치·생체 확인 등). 인증에 필수 |
| 1 | RFU1 | 예약 |
| 2 | UV | 사용자가 인증기에서 본인 확인(생체·PIN)을 마침 |
| 3 | BE | **Backup Eligibility** — 이 자격 증명이 백업·동기화될 수 있는지 |
| 4 | BS | **Backup State** — 지금 실제로 백업되어 있는지 |
| 5 | RFU2 | 예약 |
| 6 | AT | attested credential data 포함(등록) |
| 7 | ED | extension data 포함 |

UP와 UV는 다릅니다. UP는 "사람이 인증기를 만졌다"는 뜻이고, UV는 "인증기가 사용자를 PIN·생체로 확인했다"는 뜻입니다. OWASP가 강조하듯 UV를 요구하지 않고 UV 비트를 검증하지 않으면, 패스키는 소유 단일 요소(UP만)일 뿐입니다. WebAuthn Level 3는 인증기 데이터의 이진 배치는 유지하면서 BE·BS 비트를 표준 필드로 확정했습니다.

### 3.2 BE/BS 조합과 전이 — 불변 플래그와 가변 상태

스펙이 허용하는 조합은 네 가지 중 세 가지뿐입니다.

| BE | BS | 의미 | RP가 할 일 |
|---|---|---|---|
| 0 | 0 | 싱글 디바이스 자격 증명(기기 귀속) | 기기를 잃으면 자격 증명이 사라진다. 추가 인증기 등록·복구 경로를 준비하게 안내 |
| 0 | 1 | **허용되지 않음** | 위변조·버그 신호. 인증 실패 처리 |
| 1 | 0 | 멀티 디바이스(백업 가능)지만 지금은 백업 전 | 정보성 |
| 1 | 1 | 멀티 디바이스이고 지금 백업됨 | 편의성·복구 관점에서 유리. 비밀번호 제거 승격을 검토할 수 있음 |

중요한 규칙은 **BE는 자격 증명을 만든 시점에 정해지고 바뀌지 않는다(MUST NOT change)** 는 점입니다. 반면 BS는 사용자가 백업을 켜고 끄거나 백업 서비스에 오류가 생기면 정상적으로 바뀝니다.

- **BE 0→1 전이**: 불변 값이 바뀐 것이므로 강한 위변조·복제 신호입니다. 해당 자격 증명을 신뢰할 수 없다고 보고 조사·재등록을 요구합니다.
- **BS 0→1**: "이 자격 증명이 이제 기기 분실에 견딘다"는 신호입니다. 스펙은 RP가 계정 보안 승격(예: 비밀번호 제거)을 안내해도 된다고 적습니다.
- **BS 1→0**: 백업이 꺼졌거나 백업 서비스에 문제가 생긴 신호입니다. 스펙은 RP가 다른 인증 요소를 확인하고, 없다면 추가 인증기 등록을 안내하라고 권합니다.

WebAuthn4J는 인증 시 저장된 BE 값과 제시된 BE 값이 다르면 `BadBackupEligibleFlagException`을 던지고, 등록·인증에서 `BE=0, BS=1` 조합을 `IllegalBackupStateException`으로 거부합니다. 이 검증은 기본으로 켜져 있습니다.

### 3.3 `signCount` — 동기화 패스키에서 무조건 거부하면 안 된다

`signCount`는 원래 복제된 인증기를 찾기 위한 보조 신호입니다. 스펙의 규정은 이렇게 정리됩니다.

- 카운터를 구현하지 않는 인증기는 `signCount`를 항상 0으로 보냅니다.
- RP는 마지막으로 검증한 값을 저장하고, **둘 중 하나라도 0이 아니고 새 값이 저장값보다 작거나 같으면** 복제·오작동·순서 역전 가능성을 알려 주는 신호로 봅니다.
- 스펙은 "복제 탐지는 증거가 아니라 신호"라고 명시합니다. RP가 이 경우 카운터를 갱신할지, 인증을 실패시킬지는 **RP 정책**입니다.
- 동기화 패스키는 여러 인증기 인스턴스에서 쓰이므로 카운터가 엄격히 단조롭지 않을 수 있습니다. OWASP는 카운터 이상만으로 모든 사용자를 자동으로 잠그지 말고 다른 위험 신호와 함께 평가하라고 권합니다.

그래서 실무 정책은 BE 값에 따라 갈라야 합니다.

| 저장된 카운터 | 새 카운터 | BE | 해석 | 정책 |
|---|---|---|---|---|
| 0 | 0 | 무관 | 카운터 없는 인증기, 동기화 패스키의 0/0 | 정상. 카운터 검증 생략 |
| S | > S | 무관 | 정상 증가 | 정상. 저장값을 새 값으로 갱신 |
| S(>0) | ≤ S 또는 0 | 1 | 동기화·복원·다중 기기에서 비단조 가능 | **거부 금지.** 정보성 이벤트 로그·위험 점수만 반영 |
| S(>0) | ≤ S(작지만 0이 아님) | 0 | 복제·오작동·응답 순서 역전 가능 | 위험 이벤트 기록. 정책에 따라 재인증 요구·알림·일시 제한 |
| 0 | 0 | 0 | 카운터를 구현하지 않은 보안키 | 정상 |
| — | BE 0→1 전이 | — | 불변 플래그 위변조 | 강한 복제 신호. 자격 증명 신뢰 중단·조사 |

```java
enum CounterDecision { OK, UPDATE, ANOMALY }

CounterDecision checkCounter(long stored, long presented, boolean backupEligible) {
    if (presented == 0 && stored == 0) {
        return CounterDecision.OK; // 카운터 없는 인증기, 동기화 패스키의 0/0
    }
    if (presented > stored) {
        return CounterDecision.UPDATE;
    }
    if (backupEligible) {
        // BE=1: 동기화·백업 복원·다중 기기 사용으로 비단조가 정상일 수 있다
        return CounterDecision.OK; // 거부하지 말고 이상 신호로만 기록
    }
    // BE=0, 저장된 카운터가 있는데 새 값이 줄거나 같다: 복제·오작동·순서 역전 가능
    return CounterDecision.ANOMALY;
}
```

순서 역전도 흔한 원인입니다. 같은 자격 증명으로 두 요청이 거의 동시에 들어와 늦게 도착한 요청이 먼저 처리되면 카운터가 작아 보입니다. 자격 증명 단위로 처리를 직렬화하거나, 이상이 감지되면 잠그지 말고 최근 인증 이력과 함께 판단합니다.

### 3.4 Spring Security 7.2.1·WebAuthn4J의 기본 동작과 조정 지점

기준 버전의 동작을 정확히 알아 두면 정책을 어디서 바꿔야 하는지가 보입니다.

- Spring Security의 `Webauthn4JRelyingPartyOperations`는 기본으로 `WebAuthnManager.createNonStrictWebAuthnManager()`를 씁니다. 여기서 "non-strict"는 **attestation 검증을 느슨하게** 한다는 뜻이고, 카운터 검증은 엄격합니다.
- WebAuthn4J의 `AuthenticationDataVerifier`는 `presentedSignCount > 0 || storedSignCount > 0`이고 새 값이 저장값보다 작거나 같으면 기본 핸들러(`DefaultCoreMaliciousCounterValueHandler`)가 `MaliciousCounterValueException`을 던져 **인증을 실패**시킵니다. 즉 기본값은 위 표의 "BE=1, 비단조" 행에서도 거부합니다. 다만 동기화 패스키가 늘 0을 보내는 0/0은 이 조건에 걸리지 않아 통과합니다.
- 완화 정책을 쓰려면 `WebAuthnManager`의 검증기를 바꿉니다. `manager.getAuthenticationDataVerifier().setMaliciousCounterValueHandler(...)`에 던지지 않는 핸들러를 넣고, 그 매니저를 `Webauthn4JRelyingPartyOperations#setWebAuthnManager(...)`로 넘깁니다.
- 또 하나, 7.2.1의 `authenticate()`는 인증 성공 후 저장소에 **`lastUsed`와 `signatureCount`만** 갱신합니다. WebAuthn4J 내부에서는 BS·UV 초기화 값도 갱신되지만 Spring Security가 그 값을 다시 저장하지는 않습니다. BS 전이(1→0, 0→1)를 정책에 쓰려면 `WebAuthnRelyingPartyOperations`를 감싸는 데코레이터에서 `request.getResponse().getAuthenticatorData()`의 33번째 바이트(`flags`)를 읽어 BE·BS 비트를 직접 저장·비교하면 됩니다.

```java
WebAuthnManager manager = WebAuthnManager.createNonStrictWebAuthnManager();
manager.getAuthenticationDataVerifier().setMaliciousCounterValueHandler((authenticationObject) -> {
    long stored = authenticationObject.getAuthenticator().getCounter();
    long presented = authenticationObject.getAuthenticatorData().getSignCount();
    // BE/BS를 함께 보고 정책을 적용한다. 여기서는 기록만 하고 통과시킨다.
    log.warn("non-increasing signCount stored={} presented={}", stored, presented);
});

Webauthn4JRelyingPartyOperations operations = new Webauthn4JRelyingPartyOperations(
        userEntities, userCredentials, rpEntity, allowedOrigins);
operations.setWebAuthnManager(manager);
```

## 4. Spring Security 7 `spring-security-webauthn` 실무 구현과 함정 3가지

### 4.1 버전 기준선과 의존성

2026년 12월 22일 기준으로 확인한 버전은 다음과 같습니다.

| 구성요소 | 버전 | 날짜 | 메모 |
|---|---|---|---|
| WebAuthn | Level 3 (W3C Recommendation) | 2026-08-25 | 2026-05-26 CR 이후 실질 변경 없음 |
| Spring Boot | `4.2.1` | 2026-12-18 | Spring Security 7.2.1·Framework 7.1.1 관리 |
| Spring Security | `7.2.1` | 2026-12-18 | `spring-security-webauthn` 아티팩트 |
| WebAuthn4J | `0.31.11.RELEASE` | 2026-10-02 | Spring Security 7.2.1이 관리하는 버전 |
| WebAuthn4J 최신 | `0.32.1.RELEASE` | 2026-11-30 | 필요하면 명시적으로 버전을 올려 검증 |

Spring Security 7.0부터 WebAuthn 클래스가 `spring-security-web`에서 별도 모듈 `spring-security-webauthn`으로 분리됐습니다(패키지명은 `org.springframework.security.web.webauthn.*` 그대로). 의존성을 추가합니다.

```xml
<dependency>
  <groupId>org.springframework.security</groupId>
  <artifactId>spring-security-webauthn</artifactId>
</dependency>
```

Spring Boot에는 WebAuthn용 자동 구성 프로퍼티(`spring.security.webauthn.*`)가 **없습니다**. Boot 4.2.1의 자동 구성 메타데이터를 확인해도 webauthn 관련 키가 하나도 없습니다. Java DSL과 빈으로만 설정하며, `UserDetailsService` 빈이 필수입니다(없으면 `Missing UserDetailsService Bean` 예외로 기동에 실패).

### 4.2 최소 설정 — Java DSL과 기본 엔드포인트 6개

```java
@Bean
SecurityFilterChain filterChain(HttpSecurity http) {
    http
        .authorizeHttpRequests((authorize) -> authorize
            .requestMatchers("/login", "/webauthn/authenticate/options", "/login/webauthn").permitAll()
            .requestMatchers("/webauthn/register/**").authenticated()
            .anyRequest().authenticated())
        .formLogin(withDefaults())
        .webAuthn((webAuthn) -> webAuthn
            .rpId("example.com")
            .rpName("Example")
            .allowedOrigins("https://example.com", "https://app.example.com"));
    return http.build();
}

@Bean
UserDetailsService userDetailsService(UserRepository users) {
    return (username) -> users.findByEmail(username)
        .map((user) -> User.withUsername(user.getEmail())
            .password(user.getPasswordHash())
            .roles("USER")
            .build())
        .orElseThrow(() -> new UsernameNotFoundException(username));
}
```

`webAuthn(...)` DSL이 등록하는 기본 엔드포인트는 여섯 개입니다.

| 메서드·경로 | 필터 | 하는 일 |
|---|---|---|
| `POST /webauthn/register/options` | `PublicKeyCredentialCreationOptionsFilter` | 로그인한 사용자의 등록 옵션 생성. challenge는 기본으로 `HttpSession`에 저장 |
| `POST /webauthn/register` | `WebAuthnRegistrationFilter` | attestation 검증 후 자격 증명 저장 |
| `DELETE /webauthn/register/{id}` | `WebAuthnRegistrationFilter` | 소유자 확인(`CredentialRecordOwnerAuthorizationManager`) 후 삭제 |
| `POST /webauthn/authenticate/options` | `PublicKeyCredentialRequestOptionsFilter` | 인증 옵션(challenge·`allowCredentials`) 생성 |
| `POST /login/webauthn` | `WebAuthnAuthenticationFilter` | assertion 검증. 성공 시 `{"authenticated": true, "redirectUrl": "/"}` |
| `GET /webauthn/register` | `DefaultWebAuthnRegistrationPageGeneratingFilter` | 기본 등록 관리 페이지. `disableDefaultRegistrationPage(true)`로 끈다 |

기본 생성 옵션은 `userVerification: preferred`, `residentKey: required`(검색 가능 자격 증명), `attestation: none`, `pubKeyCredParams`는 EdDSA(`-8`)·ES256(`-7`)·RS256(`-257`), `timeout` 5분, `extensions.credProps: true`입니다. 등록과 인증 흐름은 다음 순서로 지나갑니다.

```mermaid
sequenceDiagram
  participant B as 브라우저
  participant S as Spring Security 필터
  participant W as WebAuthn4J
  participant DB as JDBC 저장소
  B->>S: POST /webauthn/register/options
  S->>W: 등록 옵션 생성
  W-->>B: challenge rpId pubKeyCredParams
  B->>S: POST /webauthn/register attestationObject
  S->>W: challenge origin rpIdHash UP UV 검증
  W->>DB: user_entities user_credentials 저장
  B->>S: POST /webauthn/authenticate/options
  S-->>B: challenge allowCredentials
  B->>S: POST /login/webauthn assertion
  S->>W: 서명 signCount BE BS 검증
  W->>DB: signature_count last_used 갱신
  S-->>B: 200 authenticated true + FACTOR_WEBAUTHN
```

인증에 성공하면 `WebAuthnAuthenticationProvider`가 `UserDetails`의 권한에 `FactorGrantedAuthority.WEBAUTHN_AUTHORITY`(`FACTOR_WEBAUTHN`)를 더해 줍니다. 패스키로만 들어갈 수 있는 경로나 step-up을 이 권한으로 보호할 수 있습니다.

```java
.authorizeHttpRequests((authorize) -> authorize
    .requestMatchers("/admin/security/**")
        .hasAuthority(FactorGrantedAuthority.WEBAUTHN_AUTHORITY)
    .anyRequest().authenticated())
```

`WebAuthnConfigurer`는 `FACTOR_WEBAUTHN`이 없는 인증에 대해 403 대신 `/login`으로 보내는 기본 진입점을 연결해 둡니다(비밀번호로 로그인한 사용자는 패스키 인증을 거치도록 유도).

### 4.3 함정 ① 기본 저장소는 인메모리다 — 재시작하면 자격 증명이 사라진다

`webAuthn(...)`만 설정하면 Spring Security는 `MapPublicKeyCredentialUserEntityRepository`와 `MapUserCredentialRepository`를 만듭니다. 기동은 정상이고 경고 로그도 없지만, **서버를 재시작할 때마다 등록된 자격 증명이 전부 사라집니다.** 배포만 하면 사용자가 패스키를 다시 등록해야 하는데, 이 함정은 테스트에서 잘 드러나지 않아 운영 첫 배포에서 터집니다.

JDBC 저장소 빈 두 개를 등록합니다.

```java
@Bean
PublicKeyCredentialUserEntityRepository userEntities(JdbcOperations jdbc) {
    return new JdbcPublicKeyCredentialUserEntityRepository(jdbc);
}

@Bean
UserCredentialRepository userCredentials(JdbcOperations jdbc) {
    return new JdbcUserCredentialRepository(jdbc);
}
```

스키마 DDL은 `spring-security-web` 아티팩트에 파일로 들어 있습니다. PostgreSQL용은 `org/springframework/security/user-credentials-schema-postgres.sql`, 공통은 `user-credentials-schema.sql`, 사용자 엔티티는 `user-entities-schema.sql`입니다. 테이블은 `user_entities`와 `user_credentials` 두 개이며, PostgreSQL 기준 DDL은 이렇습니다.

```sql
create table user_entities (
    id           varchar(1000) not null,
    name         varchar(100)  not null,
    display_name varchar(200),
    primary key (id)
);

create table user_credentials (
    credential_id                varchar(1000) not null,
    user_entity_user_id          varchar(1000) not null,
    public_key                   bytea         not null,
    signature_count              bigint,
    uv_initialized               boolean,
    backup_eligible              boolean       not null,
    backup_state                 boolean       not null,
    authenticator_transports     varchar(1000),
    public_key_credential_type   varchar(100),
    attestation_object           bytea,
    attestation_client_data_json bytea,
    created                      timestamp,
    last_used                    timestamp,
    label                        varchar(1000) not null,
    primary key (credential_id)
);

-- findByUserId는 user_entity_user_id로 조회하는데 기본 DDL에는 인덱스가 없다
create index idx_user_credentials_user on user_credentials (user_entity_user_id);
```

몇 가지 실무 메모를 덧붙입니다. `JdbcUserCredentialRepository.save()`는 먼저 `UPDATE`를 시도하고 0건이면 `INSERT`를 합니다(원자적 upsert는 아니므로 드문 동시 등록은 PK 제약으로 실패할 수 있습니다). 기본 DDL에는 `user_entity_user_id` 인덱스가 없어 계정별 자격 증명 조회가 풀 스캔이 되므로 위 인덱스를 추가합니다. `credential_id`가 `varchar(1000)` 기본 키라 DB에 따라 인덱스 키 길이 제한에 걸릴 수 있으니, 운영 DB에서는 기본 DDL을 그대로 배포하기 전에 제약을 확인하고 자체 구현(`UserCredentialRepository` 빈)으로 해시 키나 `BYTEA` 기본 키를 쓰는 것도 검토합니다.

### 4.4 함정 ② `WebAuthnRelyingPartyOperations` 빈을 정의하면 DSL의 rpId·rpName·allowedOrigins가 무시된다

`WebAuthnConfigurer`는 `WebAuthnRelyingPartyOperations` 타입의 빈이 있는지 먼저 찾고, 있으면 **그 빈을 그대로 쓰며** DSL에 적은 `rpId`·`rpName`·`allowedOrigins`로 새 인스턴스를 만들지 않습니다. 커스터마이징(예: UV 필수, 카운터 정책)을 위해 이 빈을 정의했다면, 같은 설정을 빈 안에도 직접 넘겨야 합니다.

```java
@Bean
WebAuthnRelyingPartyOperations relyingPartyOperations(
        PublicKeyCredentialUserEntityRepository userEntities,
        UserCredentialRepository userCredentials) {
    // 주의: 이 빈이 있으면 webAuthn((w) -> w.rpId(...).allowedOrigins(...))는 쓰이지 않는다
    PublicKeyCredentialRpEntity rp = PublicKeyCredentialRpEntity.builder()
            .id("example.com")
            .name("Example")
            .build();
    return new Webauthn4JRelyingPartyOperations(
            userEntities, userCredentials, rp,
            Set.of("https://example.com", "https://app.example.com"));
}
```

빈을 정의하지 않고 DSL만 쓰면 앞의 기본값이 그대로 적용되고, 빈을 정의하는 순간 위 세 값이 조용히 빠집니다. 배포 전에 실제 응답의 `rp.id`와 `origin` 검증을 확인하는 테스트를 두는 것이 안전합니다.

### 4.5 함정 ③ 기본값이 만드는 보안 격차 — UV preferred, residentKey required, attestation none

기본값은 "데모가 바로 돌아가게" 맞춰져 있습니다. 운영 정책과 다른 부분은 이렇습니다.

- **`userVerification: preferred`**: RP가 UV를 선호하지만 실패시키지는 않습니다. 인증기 확인 단계에서 UV 비트를 **검사하지 않으므로** 패스키는 소유 단일 요소가 됩니다. MFA나 AAL2 이상이 필요하면 `required`로 바꾸고 UV 비트를 검증해야 합니다.
- **`residentKey: required`**: 검색 가능 자격 증명을 요구해 사용자 이름 없는(usernameless) 로그인과 Conditional UI가 동작합니다. 원치 않으면 `discouraged`·`preferred`로 바꿀 수 있지만, 그 경우 `allowCredentials`를 채워 주는 흐름이 필요합니다.
- **`attestation: none`**: 대부분의 공개 서비스에는 맞습니다(OWASP도 명확한 규제·기업 요구가 없으면 attestation을 최소화하라고 권합니다). 기업·관리자 경로에서 기기 종류를 제한해야 한다면 별도 정책으로 다룹니다.
- **`pubKeyCredParams`**: EdDSA·ES256·RS256이 기본입니다. OWASP Passkey Security Cheat Sheet는 자격 증명별 서명 알고리즘을 저장하고, 등록 알고리즘 목록(`pubKeyCredParams`)을 설정 가능하게 두며, 지원되는 곳에서는 ML-DSA(COSE `-48`, `-49`, `-50`)와 ES384(`-35`)를 우선하고 EdDSA(`-8`)는 퇴역 절차를 밟는 2026년 12월 권고를 싣고 있습니다. 알고리즘 정책은 새 등록에만 적용되므로, 각 자격 증명에 저장된 알고리즘을 기록해 두고 교체 여부를 판단해야 합니다.

DSL에는 `userVerification`을 바꾸는 메서드가 없습니다. 권장 경로는 `Webauthn4JRelyingPartyOperations`의 옵션 커스터마이저를 쓰는 것입니다.

```java
Webauthn4JRelyingPartyOperations operations = new Webauthn4JRelyingPartyOperations(
        userEntities, userCredentials, rp, allowedOrigins);

operations.setCustomizeCreationOptions((options) -> options
        .authenticatorSelection(AuthenticatorSelectionCriteria.builder()
                .residentKey(ResidentKeyRequirement.REQUIRED)
                .userVerification(UserVerificationRequirement.REQUIRED)
                .build())
        .attestation(AttestationConveyancePreference.NONE));

operations.setCustomizeRequestOptions((options) -> options
        .userVerification(UserVerificationRequirement.REQUIRED));
```

이 인스턴스를 `WebAuthnRelyingPartyOperations` 빈으로 등록하면 4.4의 함정도 함께 적용됩니다. rp와 origin을 빈에 직접 넘기고, DSL의 `rpId`·`allowedOrigins`에 의존하지 않아야 합니다.

한 가지 더, 비밀번호 로그인 직후 패스키를 조건부 생성으로 승격하는 흐름(Conditional Create)은 스펙상 `mediation: "conditional"`일 때 `requireUserPresence`·`requireUserVerification`을 **둘 다 false**로 할 수 있습니다. 그런데 Spring Security 7.2.1의 `Webauthn4JRelyingPartyOperations`는 등록 검증에서 `userPresenceRequired = true`를 고정으로 넘깁니다. 조건부 생성을 구현하려면 `RegistrationParameters`의 이 플래그를 직접 다루는 커스텀 `WebAuthnRelyingPartyOperations`가 필요합니다.

### 4.6 Jackson 3·Safari 보안키 함정과 7.0.4 수정

Spring Boot 4는 Jackson 3를 기본으로 씁니다. Spring Security 7.0.0~7.0.3에서 Safari가 FIDO2 보안키로 패스키 인증을 할 때 실패하는 버그가 있었습니다(#18643, 2026-02-05 보고, 2026-03-16 종료). Safari는 보안키 인증 시 요청하지 않은 `appid` 확장 결과를 `getClientExtensionResults()`에 넣어 보내는데, Jackson 3의 `DeserializationFeature.FAIL_ON_TRAILING_TOKENS`가 켜져 있는 상태에서 당시 `AuthenticationExtensionsClientOutputsDeserializer`가 알 수 없는 확장을 건너뛴 뒤 남은 토큰을 처리하지 못해 역직렬화가 실패했습니다.

7.0.4에서 이 디시리얼라이저에 `parser.skipChildren()`가 추가되며 해결됐고(7.0.3에는 없음), 7.2.1에도 포함됩니다. 같은 7.0.4에는 `WebAuthnAuthentication`용 Jackson Mixin(#18878)도 들어갔습니다. Spring Authorization Server와 `JdbcOAuth2AuthorizationService`를 함께 쓰는 구성에서 패스키 인증 객체를 직렬화할 때 필요했던 수정입니다. 패스키를 쓰는 서비스라면 7.0.4 이상(기준선 7.2.1)을 쓰고, Safari + YubiKey 같은 실제 조합으로 인증 테스트를 남겨 두세요.

## 5. Conditional UI, 자격 증명 관리, 안전한 계정 복구

### 5.1 Conditional UI — 자동완성에서 패스키로 로그인

Conditional UI는 사용자 이름 입력창에 포커스가 갈 때 브라우저 자동완성 목록에 패스키를 띄우는 기능입니다. 별도 "패스키로 로그인" 버튼을 누르지 않아도 되고, 비밀번호 입력창과 공존합니다. 서버 검증 정책은 같은 인증 절차를 그대로 탑니다.

```html
<form method="post" action="/login">
  <label for="username">이메일</label>
  <input id="username" name="username" type="text"
         autocomplete="username webauthn" autofocus>
  <button type="submit">로그인</button>
</form>
```

```js
async function startConditionalPasskeyLogin() {
  const caps = (await PublicKeyCredential.getClientCapabilities?.()) ?? {};
  if (!caps.conditionalGet) return; // 미지원: 일반 패스키 버튼만 노출

  const options = await fetch("/webauthn/authenticate/options", {
    method: "POST",
    headers: { "X-CSRF-TOKEN": csrfToken },
  }).then((res) => res.json());

  const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
  const controller = new AbortController();

  try {
    const credential = await navigator.credentials.get({
      publicKey,
      mediation: "conditional",
      signal: controller.signal,
    });
    await fetch("/login/webauthn", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-TOKEN": csrfToken },
      body: JSON.stringify(credential.toJSON()),
    });
  } catch (err) {
    if (err.name !== "AbortError") console.error(err);
  }
}
```

- `parseRequestOptionsFromJSON`·`parseCreationOptionsFromJSON`·`toJSON`은 Level 3의 JSON 메서드입니다. 지원하지 않는 브라우저에서는 `challenge`·`allowCredentials[].id`·`user.id`를 수동으로 base64url 디코딩하고 응답도 base64url로 인코딩해야 합니다.
- 로그인 페이지를 떠나거나 다른 흐름으로 바뀌면 `AbortController#abort()`로 조건부 요청을 끝냅니다.
- 검색 가능 자격 증명(`residentKey: required`, `allowCredentials` 비움)이어야 사용자 이름 없이 동작합니다. username을 먼저 받는 흐름에서는 `allowCredentials`에 그 계정의 자격 증명 ID만 넣고, 계정 존재 여부를 노출하지 않도록 일반화된 응답과 일관된 타이밍을 유지합니다.
- Conditional UI 자체는 문구 그대로 "같은 인증 절차의 다른 시작 방법"입니다. 별도 검증 정책을 두면 안 됩니다.

### 5.2 자격 증명 관리 화면 — 추가·삭제·이름 변경

패스키 등록은 민감한 계정 변경입니다. OWASP는 자격 증명 관리도 인증만큼 같은 수준으로 설계하라고 말합니다.

| 동작 | 통제 |
|---|---|
| 목록 표시 | 사용자가 붙인 라벨, 생성일, 마지막 사용일, 전송 방식(internal·hybrid·usb·nfc), BE/BS, 알고리즘을 보여 줍니다. **원본 credential ID와 user handle은 화면·URL·로그에 노출하지 않습니다** |
| 추가 | 최근 재인증(다시 로그인했거나 방금 패스키로 인증)을 요구합니다. 긴 세션 쿠키만으로는 부족합니다. CSRF 토큰을 검증하고, 새 자격 증명은 **서버 세션의 계정**에만 연결합니다(클라이언트가 보낸 계정 식별자 신뢰 금지) |
| 삭제 | 소유자 확인과 최근 재인증을 요구하고, 서버에서 즉시 폐기합니다. **마지막 수단인 경우** 경고하거나 복구 코드 발급·다른 인증기 추가를 먼저 안내합니다 |
| 이름 변경 | 소유자 확인과 감사 기록 |
| 알림 | 추가·삭제·이름 변경·복구를 기존 신뢰 채널(앱 내 알림, 이메일, 푸시)로 사용자에게 알립니다. 외부 웹훅 기반 알림을 붙인다면 [웹훅(Webhook) 실무 설계](/posts/webhook-design/)의 서명·SSRF·재전송 규칙을 따릅니다 |
| Signals 연동 | 삭제 뒤 `signalAllAcceptedCredentials`, 로그인 실패 뒤 `signalUnknownCredential`, 이름 변경 뒤 `signalCurrentUserDetails` |

`excludeCredentials`에 계정의 기존 자격 증명 ID를 넣으면 같은 인증기로 중복 등록하는 일을 줄일 수 있지만, 서버는 자격 증명 ID 유일성을 별도로 강제해야 합니다. 같은 자격 증명 ID가 다른 계정에 나타나면 오류로 보고 조사합니다.

### 5.3 안전한 계정 복구 — 가장 약한 경로가 전체 보안을 결정한다

패스키를 다 켜 두어도, 잊어버린 비밀번호를 이메일 링크로 되살리는 경로가 남아 있으면 공격자는 그 경로로 들어옵니다. OWASP와 NIST SP 800-63B-4는 복구를 다음 원칙으로 설계하라고 합니다.

- **다른 등록 패스키**가 있으면 그것으로 복구합니다(가장 강한 경로).
- 별도로 안전하게 보관한 **일회용 복구 코드**를 발급합니다. 해시로 저장하고, 한 번만 쓰고, 사용자가 재발급할 수 있게 합니다.
- 남은 것이 없으면 **사람이 검토하는 신원 확인**처럼 위험도에 맞는 고보증 절차를 씁니다. 지연·추가 확인·신뢰 채널 알림을 붙입니다.
- **패스키 실패 시 SMS/OTP로 조용히 폴백하지 않습니다.** NIST SP 800-63B-4 §3.2.5는 사용자가 직접 입력하는 OTP·아웃오브밴드 코드를 피싱 저항성이 없다고 봅니다. 폴백이 꼭 필요하면 기본 오류 처리에 숨기지 말고 **명시적·기록된·문서화된 경로**로 두고, 고위험 계정에서는 막습니다(MFA 다운그레이드 공격).
- 복구가 끝나면 세션을 회전하고, 의심스러우면 기존 자격 증명을 검토·폐기하고, 사용자에게 알립니다. 복구 직후에는 고영향 작업에 지연이나 추가 확인을 요구할 수 있습니다.
- 복구 시도에 레이트 리밋·위험 점수·추가 검토를 적용합니다([API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/)의 계층 키와 버킷 설계가 그대로 쓸모 있습니다).

```mermaid
flowchart TD
  A["패스키 로그인 실패"] --> B{"다른 등록 패스키가 있는가"}
  B -->|"예"| C["다른 패스키로 재시도<br/>세션 교체·알림"]
  B -->|"아니요"| D{"일회용 복구 코드가 있는가"}
  D -->|"예"| E["복구 코드 검증·1회 소비<br/>남은 자격 증명 검토·재발급"]
  D -->|"아니요"| F["사람이 검토하는 신원 확인<br/>지연·추가 확인·신뢰 채널 알림"]
  F --> G["로그인 후 새 패스키 등록 강제<br/>기존 세션·자격 증명 회전"]
  C --> H["SMS·OTP 자동 폴백 금지<br/>폴백이 있으면 명시적 경로로 기록"]
  E --> H
  G --> H
```

복구 코드는 80비트 이상의 난수로 만들고, 느린 해시로 저장하고, 검증과 소비를 한 트랜잭션에서 처리합니다.

```java
String issueRecoveryCode(Long accountId) {
    byte[] raw = new byte[10];                 // 80비트
    secureRandom.nextBytes(raw);
    String code = Base64.getUrlEncoder().withoutPadding().encodeToString(raw);
    String hash = passwordEncoder.encode(code); // Argon2id 등 느린 해시
    recoveryCodeRepository.save(new RecoveryCode(accountId, hash, Instant.now(), null));
    return code; // 응답으로 한 번만 보여 주고 DB·로그에 원문을 남기지 않는다
}

boolean consumeRecoveryCode(Long accountId, String code) {
    // SELECT ... FOR UPDATE 로 잠그고, used_at이 NULL일 때만 검증·갱신한다
    List<RecoveryCode> codes = recoveryCodeRepository.findUnusedForUpdate(accountId);
    for (RecoveryCode candidate : codes) {
        if (passwordEncoder.matches(code, candidate.hash())) {
            recoveryCodeRepository.markUsed(candidate.id(), Instant.now());
            return true; // 남은 코드는 재발급 시 모두 폐기한다
        }
    }
    return false;
}
```

## 6. 도입·마이그레이션 전략, 운영 감사·로깅, 체크리스트

### 6.1 단계적 도입 전략

한 번에 비밀번호를 없애는 대신, 사용자·운영 모두가 적응할 수 있게 단계를 나눕니다.

1. **0단계 — 설계**: RP ID(가장 좁고 안정적인 도메인), 정확한 origin 허용 목록, HTTPS·HSTS, 네이티브 앱 연결 파일(`assetlinks.json`, `apple-app-site-association`), `/.well-known/webauthn`(필요한 경우)을 정하고 변경 관리에 넣습니다.
2. **1단계 — 비밀번호 + 패스키 등록**: 로그인한 사용자가 자격 증명 관리 화면에서 패스키를 추가합니다(UV 필수, 최근 재인증). 첫 패스키 등록 직후 두 번째 패스키 등록을 유도하고, `BS`가 0→1로 바뀌면 비밀번호 제거 승격을 안내할 수 있습니다.
3. **2단계 — 패스키 로그인**: Conditional UI와 패스키 버튼을 함께 노출합니다. 관리자·결제처럼 민감한 경로는 `FACTOR_WEBAUTHN` 권한으로 보호해 패스키 step-up을 요구합니다. 비밀번호 로그인은 유지합니다.
4. **3단계 — 비밀번호 제거(선택)**: 복구 코드와 다중 패스키를 먼저 갖춘 사용자부터 비밀번호를 끕니다. 이메일·SMS 폴백을 남겨 두면 3단계의 의미가 없으므로 함께 정리합니다.

### 6.2 운영 감사·로깅 — 남길 것과 남기지 말 것

인증 실패와 복구 시도를 조사할 수 있을 만큼만 남기되, 비밀은 기록하지 않습니다.

| 남길 이벤트 | 필드 예 |
|---|---|
| 등록·삭제·이름 변경 | 시각, 계정 ID, 자격 증명 라벨, 전송 방식, BE/BS, 알고리즘, 요청 출처(정책에 따라 IP·UA) |
| 인증 성공·실패 | 결과, 일반화한 사유 코드, 계정 ID(검증된 경우), 자격 증명 라벨 |
| 카운터·BE 이상 | 저장·제시 `signCount`, BE/BS, 취한 조치 |
| Signals 호출 | 호출한 메서드와 결과(클라이언트 로그) |
| 복구 | 시도·성공·실패, 사용한 경로, 알림 발송 여부 |

**남기지 말 것**: challenge 값, `attestationObject`·`clientDataJSON`·`signature`·`authenticatorData` 원문, 세션 ID, 원본 credential ID·user handle(필요 이상으로), 복구 코드·비밀번호 원문.

### 6.3 배포 전 체크리스트

- [ ] RP ID를 하나로 정하고 등록·인증에서 같은 값을 쓴다. origin은 정확한 허용 목록으로 검증하며 요청 헤더로 만들지 않는다.
- [ ] HTTPS와 HSTS를 적용하고, 네이티브 앱 연결 파일을 origin 허용 목록과 같은 변경 관리로 다룬다.
- [ ] challenge를 CSPRNG로 16바이트 이상 만들고, 한 번만 쓰고, 만료·ceremony 종류·세션/계정·RP ID·UV 정책에 묶는다.
- [ ] 서버에서 `webauthn.create`/`webauthn.get` 타입, challenge, origin, RP ID 해시, UP, (요구 시) UV, user handle 일치, 서명, 허용 알고리즘을 검증한다.
- [ ] 자격 증명은 모든 검증이 끝난 뒤에만 저장하고, 서버 세션의 계정에 연결한다. credential ID 유일성을 강제한다.
- [ ] JDBC 저장소 두 개를 빈으로 등록하고(인메모리 기본값 탈출), DDL과 `user_entity_user_id` 인덱스를 마이그레이션에 넣는다.
- [ ] `WebAuthnRelyingPartyOperations` 빈을 직접 정의하면 rpId·rpName·allowedOrigins를 빈에 직접 넣는다(DSL 값은 무시됨).
- [ ] AAL2 이상 경로는 `userVerification: required`와 UV 비트 검증을 켠다. `FACTOR_WEBAUTHN` 권한으로 민감 경로를 보호한다.
- [ ] `signCount` 정책: BE=1의 비단조는 거부하지 않는다. BE=0·저장값>0에서 카운터가 줄면 기록·재인증 등 정책으로 처리한다. BE 0→1 전이는 위변조로 다룬다.
- [ ] Spring Security는 7.0.4 이상(기준선 7.2.1)을 쓴다. Safari + FIDO2 보안키 인증을 테스트에 포함한다.
- [ ] 다중 패스키 등록을 유도하고, 마지막 자격 증명 삭제를 막거나 복구 코드를 먼저 발급한다.
- [ ] 패스키 실패 시 SMS/OTP 자동 폴백을 두지 않는다. 복구는 다른 패스키 → 일회용 복구 코드 → 검토된 신원 확인 순서다.
- [ ] 자격 증명 추가·삭제·복구에는 최근 재인증과 신뢰 채널 알림, 구조화 감사 로그를 붙인다.
- [ ] 자격 증명 목록에서 원본 credential ID를 숨기고, challenge·서명·세션 ID를 로그에 남기지 않는다.
- [ ] 실패 응답은 계정·자격 증명 존재 여부를 구분하지 않게 일반화하고, 레이트 리밋을 적용한다([RFC 9457 Problem Details 설계](/posts/spring-boot-error-handling-problem-details/)로 오류 형식을 맞출 수 있습니다).
- [ ] 브라우저·플랫폼 매트릭스(iCloud 키체인 Safari, Chrome·Android Google 비밀번호 관리자, Windows Hello, YubiKey, 하이브리드 휴대폰)로 등록·인증·삭제·복구를 테스트한다([Spring Boot 테스트 전략](/posts/spring-boot-testing-strategy/)의 Testcontainers·MockMvc 패턴 활용).
- [ ] Signals API는 기능 탐지 후 호출하고, 서버의 자격 증명 폐기가 먼저 일어나게 한다.

---

패스키는 비밀번호보다 강한 인증 수단이지만, 운영에서 안전하게 굴러가게 만드는 것은 프로토콜 바깥의 결정들입니다. 동기화 패스키와 기기 귀속 패스키를 어느 경로에 허용할지, `signCount`·BE/BS를 신호로만 쓸지 정책으로 쓸지, Spring Security의 인메모리 기본값과 조용히 무시되는 DSL 설정을 피했는지, 그리고 복구 경로를 인증과 같은 강도로 만들었는지가 결과를 가릅니다. WebAuthn Level 3의 Signals API와 `getClientCapabilities()`는 인증기와 서버의 상태를 맞추는 도구를 주고, Spring Security 7.2.1은 JDBC 저장소와 `FACTOR_WEBAUTHN`까지 기본으로 갖췄습니다. 이제 남은 일은 기본값을 우리 정책으로 바꾸고, 사용자가 패스키를 잃어도 안전하게 돌아올 길을 만들어 두는 것입니다. 로그인 뒤 세션과 권한 관리는 [OAuth 2.0과 OIDC 실무 설계](/posts/oauth2-oidc-pkce-bff-design/), [JWT 인증과 Refresh Token Rotation 실무 설계](/posts/jwt-refresh-token-design/), [권한 설계(RBAC·ABAC·ReBAC) 실무](/posts/authorization-rbac-abac-rebac-design/)에서 이어서 볼 수 있습니다.
