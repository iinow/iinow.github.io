---
layout: post
title: "데이터 암호화와 비밀번호 해싱 실무 설계 — Argon2id, Envelope Encryption, KMS 키 회전, Blind Index까지"
summary: "OWASP 최소치와 RFC 9106, Spring Security 7 Argon2 기본값의 함정, AES-256-GCM Envelope Encryption, KMS 키 회전의 오해와 재래핑·재암호화, Blind Index까지 정리합니다."
image: /img/og/data-encryption-argon2id-kms-envelope-design.png
image_alt: "데이터 암호화와 비밀번호 해싱 실무 설계 — Argon2id, Envelope Encryption, KMS 키 회전, Blind Index까지"
category: 개발
lang: ko
ref: data-encryption-argon2id-kms-envelope-design
---

<dl class="facts">
  <div><dt>OWASP 최소</dt><dd class="long">19 MiB</dd></div>
  <div><dt>Spring 기본</dt><dd class="long">16 MiB</dd></div>
  <div><dt>KMS 회전</dt><dd class="long">365일</dd></div>
  <div><dt>AES-GCM</dt><dd class="long">96-bit</dd></div>
</dl>

비밀번호와 개인정보를 보호하는 일은 둘 다 "암호화"라고 불리지만 **알고리즘도, 키 관리도, 실패 방식도 완전히 다릅니다**. 비밀번호는 한 번 해시하면 되돌릴 필요가 없으므로 Argon2id 같은 메모리 하드 단방향 함수로 저장하고, 주소·전화번호·이름처럼 다시 보여 줘야 하는 개인정보는 키가 있어야만 복호화되는 대칭 암호화로 저장합니다. 이 둘을 섞으면 비밀번호를 복호화 가능한 형태로 저장하거나, 검색해야 하는 개인정보를 해시로 바꿔 버리는 흔한 실수가 생깁니다.

2026년 12월 기준으로 기준 문서는 분명합니다. 비밀번호 해싱은 **OWASP Password Storage Cheat Sheet**와 **RFC 9106(Argon2)**, 대칭 암호화는 **NIST SP 800-38D(AES-GCM)**, 키 관리는 **AWS KMS 키 회전 문서**가 사실상의 기준입니다. 다만 각 문서의 수치를 그대로 프레임워크 기본값에 맡기면 함정이 생깁니다. Spring Security 7의 `Argon2PasswordEncoder.defaultsForSpringSecurity_v5_8()`은 메모리 16 MiB로, OWASP 최소치인 19 MiB보다 **작습니다**. AWS KMS의 자동 키 회전은 키 재질만 바꿀 뿐 **기존 DEK나 데이터를 재암호화하지 않습니다**.

이 글은 운영에 올리기 전에 정해야 할 설계를 여섯 갈래로 다룹니다.

1. 비밀번호 해싱과 데이터 암호화의 차이, 위협 모델
2. Argon2id 파라미터와 Spring Security 7 `PasswordEncoder` 설계
3. AES-256-GCM Envelope Encryption과 AAD 바인딩, PostgreSQL 스키마
4. AWS KMS 키 회전의 실제 동작과 재래핑·전체 재암호화
5. Blind Index로 정확 일치 검색하기, 정규화·절단·키 회전
6. 운영·장애 대응·체크리스트와 함께 보면 좋은 글

## 1. 비밀번호 해싱과 데이터 암호화는 다른 문제다

### 1.1 해시는 되돌릴 수 없고, 암호화는 열쇠가 있어야 되돌아간다

비밀번호 저장의 목표는 "원래 비밀번호를 모르면서도 같은 비밀번호인지 확인"하는 것입니다. 그래서 검증은 저장된 해시에 입력 비밀번호를 같은 방식으로 해시해 비교합니다. 원래 값을 꺼낼 수 없어야 하고, 꺼낼 수 있다면 그 자체가 취약점입니다. OWASP는 비밀번호에 한해서만큼은 복호화 가능한 암호화를 쓰지 말라고 못 박고, 정말로 원문이 필요한 예외(외부 시스템에 비밀번호를 그대로 넘겨야 하는 경우)만 암호화를 허용합니다.

반대로 개인정보 암호화의 목표는 "권한 있는 애플리케이션은 다시 읽을 수 있지만, DB 덤프나 백업을 손에 넣은 공격자는 읽을 수 없게" 하는 것입니다. 여기서는 복호화가 정상 동작이므로 키를 어디에 두고 어떻게 회전하며, 애플리케이션이 침해당했을 때 무엇까지 노출되는지를 설계해야 합니다.

| 항목 | 비밀번호 해싱 | 개인정보 암호화 |
|---|---|---|
| 목적 | 원문 없이 일치 여부만 확인 | 원문을 다시 읽어야 함 |
| 알고리즘 | Argon2id, scrypt, bcrypt, PBKDF2 | AES-256-GCM (AEAD) |
| 키·솔트 | 사용자마다 랜덤 솔트, 해시에 파라미터 포함 | KMS의 KEK + 행·주체별 DEK |
| 유출 시 | 오프라인 크래킹 비용으로 지연 | 키가 없으면 복호화 불가 |
| 회전 | 다음 로그인 때 재해싱 | KEK 재래핑, 필요 시 전체 재암호화 |
| 검색 | 불가(원리상) | Blind Index로 정확 일치만 가능 |

### 1.2 위협 모델부터 정한다

암호화는 "무엇으로부터 지키는가"에 따라 설계가 달라집니다. 같은 AES-256-GCM이라도 키를 어디에 두느냐에 따라 막을 수 있는 공격이 다릅니다.

- **DB 덤프·백업 유출**: SQL 인젝션, 스냅샷 공유 사고, 백업 테이프 분실. 해시와 Envelope Encryption이 직접 막는 대상입니다.
- **애플리케이션 서버 침해**: 환경 변수·메모리·설정 파일을 읽힐 수 있습니다. KMS를 쓰면 KEK는 빠져나가지 않지만, **실행 중인 애플리케이션은 복호화 권한을 갖고 있으므로** 그 순간 데이터를 읽을 수 있습니다. 테넌트별·주체별 키로 피해 범위를 좁히고, KMS 권한과 CloudTrail 감사를 함께 설계해야 합니다.
- **내부자(DBA·운영자)**: DB만 접근하고 KMS 권한이 없으면 암호문만 봅니다. 반대로 KMS `kms:Decrypt` 권한이 넓으면 내부자도 복호화할 수 있습니다.
- **물리 디스크·스토리지 탈취**: TDE·디스크 암호화가 막지만, 애플리케이션 계층 침해나 SQL 인젝션은 막지 못합니다. DB 암호화만으로 개인정보 보호가 끝났다고 보면 안 됩니다.

### 1.3 어떤 보호를 쓸지 결정하는 흐름

```mermaid
flowchart TB
  D["저장할 값"] --> Q1{"되돌려서<br/>읽어야 하나?"}
  Q1 -->|"아니오 · 비밀번호"| H["Argon2id<br/>단방향 해시"]
  Q1 -->|"예 · 개인정보"| E["AES-256-GCM<br/>Envelope Encryption"]
  E --> Q2{"정확 일치로<br/>검색하나?"}
  Q2 -->|"예"| B["Blind Index<br/>HMAC-SHA-256 · 별도 키"]
  Q2 -->|"아니오"| N["암호문만 저장<br/>복호화 후 처리"]
  B --> R["복호화 후<br/>정규화 재검증"]
```

## 2. 비밀번호 해싱 — Argon2id와 Spring Security 7

### 2.1 Argon2id 파라미터와 OWASP·RFC 9106 기준

Argon2는 2015년 Password Hashing Competition의 우승 알고리즘이고, 그중 Argon2id가 부채널 공격과 GPU 기반 공격의 균형을 맞춘 변형입니다. 파라미터는 세 가지입니다. 메모리 `m`(KiB), 반복 횟수 `t`, 병렬도 `p`입니다. `p`를 늘린다고 메모리가 곱해지거나 반복처럼 비용이 늘어나는 것은 아니므로, 서버에서 실제로 감당할 수 있는 메모리와 시간을 벤치마크해 정해야 합니다. OWASP는 계산 한 번에 1초 미만이 걸리도록 맞추라고 권합니다.

OWASP Password Storage Cheat Sheet가 제시하는 Argon2id 최소 조합은 다음과 같습니다. 다섯 조합은 방어 수준이 같고, CPU와 RAM 사용량만 다릅니다.

| 메모리 m | 반복 t | 병렬 p | 비고 |
|---|---|---|---|
| 47,104 KiB (46 MiB) | 1 | 1 | Argon2i에는 사용 금지 |
| 19,456 KiB (19 MiB) | 2 | 1 | Argon2i에는 사용 금지 · 기본 권장 |
| 12,288 KiB (12 MiB) | 3 | 1 | CPU 비중이 조금 더 큼 |
| 9,216 KiB (9 MiB) | 4 | 1 | |
| 7,168 KiB (7 MiB) | 5 | 1 | 메모리가 가장 작음 |

RFC 9106 §4의 권고는 더 무겁습니다. 1순위가 `m=2^21`(2 GiB), `t=1`, `p=4`, 128비트 솔트, 256비트 태그이고, 2순위가 `m=2^16`(64 MiB), `t=3`, `p=4`입니다. 이는 범용 권고이고, 웹 로그인 서버에서 2 GiB를 요청마다 쓰기는 어렵습니다. 실무에서는 OWASP 최소치를 **하한선**으로 두고, 19~64 MiB 사이에서 로그인 지연과 서버 메모리를 측정해 올리는 편이 현실적입니다.

다른 알고리즘과 비교하면 선택 기준이 또렷해집니다.

| 알고리즘 | OWASP 최소 설정 | 장점 | 주의점 |
|---|---|---|---|
| Argon2id | 19 MiB, t=2, p=1 (또는 위 다섯 조합) | 메모리 하드, 최신 권장 | 구현·튜닝 필요, 대용량 메모리 |
| scrypt | N=2^17, r=8, p=1 (128 MiB) | Argon2id가 없을 때 차선 | 메모리 요구가 큼 |
| bcrypt | cost ≥ 10 | 오래된 시스템 호환 | **입력 72바이트 제한**, 레거시 |
| PBKDF2-HMAC-SHA-256 | 600,000회 | FIPS-140 요구 충족 | GPU 공격에 상대적으로 약함 |

- **bcrypt의 72바이트 제한**은 긴 패스프레이즈나 멀티바이트 문자에서 잘림을 만듭니다. OWASP는 bcrypt를 레거시로만 두고 72바이트 제한을 명시합니다.
- **PBKDF2**는 FIPS-140 규제가 있을 때의 선택지이고, OWASP 기준은 600,000회입니다. Spring Security의 `Pbkdf2PasswordEncoder.defaultsForSpringSecurity_v5_8()` 기본값은 SHA-256 310,000회로, OWASP 기준보다 낮습니다.
- **Pepper**는 솔트 위에 애플리케이션 비밀로 한 번 더 HMAC하는 심층 방어입니다. DB와 분리된 KMS·Secrets Manager에 두어야 의미가 있고, 단독으로 보안성을 보장하지 않습니다. 교체하려면 사용자 비밀번호를 알아야 하므로 전원 비밀번호 재설정이 필요합니다.

### 2.2 동시 로그인 메모리 계산과 로그인 엔드포인트 보호

Argon2id의 비용은 CPU만이 아니라 **메모리 대역폭**입니다. 동시에 검증이 몰리면 서버가 메모리를 다 써 버립니다.

- 19 MiB 설정에서 동시 검증 50개면 약 **950 MiB**
- 64 MiB 설정에서 동시 검증 50개면 약 **3.1 GiB**
- 파라미터를 올릴수록 같은 공격 표면이 로그인 DoS로 바뀝니다

그래서 로그인 엔드포인트에는 반드시 동시 검증 상한과 속도 제한을 둡니다. Spring에서는 `Semaphore`나 Resilience4j Bulkhead로 인스턴스당 동시 검증 수를 제한하고, 대기 시간이 길면 빠르게 거절합니다. 가상 스레드를 켜 두었더라도 Argon2 검증은 메모리 집약적이므로 제한 없는 요청마다 실행하지 않습니다. IP·계정 기준 속도 제한과 실패 지연, 계정 잠금 정책은 [API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/)에서 다룬 패턴을 그대로 적용합니다.

### 2.3 Spring Security 7 — `Argon2PasswordEncoder` 기본값의 함정

Spring Security 7의 `Argon2PasswordEncoder` javadoc을 보면 두 가지를 바로 확인해야 합니다.

첫째, `defaultsForSpringSecurity_v5_8()`은 **솔트 16바이트, 해시 32바이트, 병렬도 1, 메모리 `1 << 14`(16,384 KiB = 16 MiB), 반복 2회**입니다. OWASP 최소치 19 MiB(19,456 KiB)보다 작습니다. 생성자 `(saltLength, hashLength, parallelism, memory, iterations)`의 네 번째 인자가 **KiB 단위**라는 점도 기억해야 합니다.

둘째, 기본 `PasswordEncoderFactories.createDelegatingPasswordEncoder()`의 매핑을 보면 `argon2`는 오래된 `defaultsForSpringSecurity_v5_2()`(메모리 `1 << 12` = 4 MiB, 3회)에 연결돼 있습니다. `argon2@SpringSecurity_v5_8`이 16 MiB이고, 인코딩 기본값은 여전히 `bcrypt`입니다. 기본 팩터리를 그대로 쓰면 "Argon2를 쓴다"고 생각했는데 실제로는 4 MiB Argon2이거나 bcrypt로 인코딩되는 일이 생깁니다.

또 하나, javadoc이 직접 경고하듯 Spring Security의 Argon2 구현은 **Bouncy Castle** 기반이라 공격자가 쓰는 병렬화·SIMD 최적화를 똑같이 활용하지 못합니다. 방어자와 공격자 사이에 비대칭이 생긴다는 뜻이므로, 로컬 벤치마크로 파라미터를 정해야 합니다.

```java
@Bean
PasswordEncoder passwordEncoder() {
    // OWASP 최소치: 19 MiB, t=2, p=1
    // 생성자 순서: saltLength, hashLength, parallelism, memory(KiB), iterations
    PasswordEncoder argon2 = new Argon2PasswordEncoder(16, 32, 1, 19_456, 2);

    Map<String, PasswordEncoder> encoders = Map.of(
        "argon2", argon2,
        "bcrypt", new BCryptPasswordEncoder(12),
        "pbkdf2@SpringSecurity_v5_8", new Pbkdf2PasswordEncoder(
            "", 16, 600_000,
            Pbkdf2PasswordEncoder.SecretKeyFactoryAlgorithm.PBKDF2WithHmacSHA256)
    );
    // 새 해시는 argon2로, 기존 {bcrypt}·{pbkdf2@...} 해시는 해당 인코더로 검증
    return new DelegatingPasswordEncoder("argon2", encoders);
}
```

`DelegatingPasswordEncoder`는 해시 앞에 `{argon2}`·`{bcrypt}` 같은 `{id}` 접두어를 붙여 알고리즘을 구분합니다. 이 값이 저장된 해시에 파라미터(`$argon2id$v=19$m=19456,t=2,p=1$...`)까지 담기 때문에, 나중에 파라미터를 올려도 기존 해시를 검증할 수 있습니다. `{id}`가 없는 레거시 해시는 매핑을 찾지 못해 `IllegalArgumentException`이 나므로, 배포 전에 SQL로 접두어를 붙이거나 `setDefaultPasswordEncoderForMatches()`로 기본 매처를 지정합니다.

```sql
-- 접두어 없는 옛 bcrypt 해시에 {bcrypt} 를 붙여 DelegatingPasswordEncoder가 읽게 한다
UPDATE users
SET password_hash = '{bcrypt}' || password_hash
WHERE left(password_hash, 1) <> '{';
```

파라미터를 올린 뒤에는 로그인 성공 시 자동으로 재해싱합니다. `upgradeEncoding()`은 저장된 해시가 현재 인코더 설정보다 약하면 `true`를 돌려줍니다.

```java
public boolean login(String rawPassword, User user) {
    if (!passwordEncoder.matches(rawPassword, user.passwordHash())) {
        return false;
    }
    if (passwordEncoder.upgradeEncoding(user.passwordHash())) {
        userRepository.updatePasswordHash(user.id(), passwordEncoder.encode(rawPassword));
    }
    return true;
}
```

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant A as 로그인 API
  participant S as 동시 검증 제한
  participant P as PasswordEncoder
  participant DB as users
  C->>A: 이메일과 비밀번호
  A->>S: 세마포어 acquire
  S->>P: matches(raw, stored)
  P-->>S: 일치 여부
  S-->>A: release
  A->>P: upgradeEncoding(stored)
  P-->>A: true 또는 false
  alt 파라미터가 낮음
    A->>P: encode(raw)
    A->>DB: 새 해시 저장
  end
  A-->>C: 세션 쿠키 발급
```

### 2.4 Pepper와 비밀번호 없는 인증으로의 전환

Pepper를 쓴다면 **후처리(post-hashing)** 방식이 단순합니다. Argon2id로 만든 해시 문자열을 KMS HMAC 키나 Secrets Manager 비밀로 HMAC-SHA-256 한 번 더 감싸 저장하고, 검증 때 같은 계산을 반복합니다. 비밀번호 원문을 알 필요가 없고 DB에는 HMAC 결과만 남습니다. 다만 pepper가 유출되면 전원 비밀번호 재설정이 필요하고, pepper를 DB와 같은 곳에 두면 의미가 없습니다. 비밀 교체와 애플리케이션 재시작 없이 다시 읽는 방법은 [Spring AWS Secrets Manager 재시작 없이 다시 읽기](/posts/spring-aws-secrets-manager-reload/)를 참고하세요.

장기적으로는 비밀번호 자체를 없애는 [Passkeys와 WebAuthn 실무 설계](/posts/passkeys-webauthn-spring-security-design/)로 옮기는 것이 가장 강한 해법입니다. 다만 전환 기간에는 비밀번호 해싱 설계가 그대로 필요하고, [OAuth 2.0·OIDC·PKCE·BFF 실무 설계](/posts/oauth2-oidc-pkce-bff-design/)나 [JWT와 Refresh Token Rotation 실무 설계](/posts/jwt-refresh-token-design/)와 함께 인증 전체의 토큰·세션 설계도 맞춰야 합니다.

## 3. Envelope Encryption — AES-256-GCM과 KMS

### 3.1 키 두 층: DEK와 KEK

Envelope Encryption은 데이터를 직접 암호화하는 **DEK(Data Encryption Key)**와, DEK를 감싸는 **KEK(Key Encryption Key)**를 분리합니다.

- **KEK**: AWS KMS 고객 관리형 키(대칭 암호화). 키 재질은 FIPS 140-3 Level 3 HSM 안에 있고 암호화되지 않은 채로 KMS를 빠져나오지 않습니다.
- **DEK**: 256비트 랜덤 키. 행마다(또는 테넌트·주체마다) 새로 만들고, 로컬 `SecureRandom`으로 생성하거나 KMS `GenerateDataKey`로 받습니다. 데이터는 DEK로 AES-256-GCM 암호화하고, DEK는 KMS `Encrypt`로 감싸(`wrapped DEK`) 데이터와 함께 저장합니다.
- **왜 두 층인가**: KMS `Encrypt`는 평문 4 KB까지만 받고 행마다 KMS를 호출하면 비용과 쿼터가 듭니다. DEK를 쓰면 KMS 호출은 래핑·언래핑에만 쓰고, 데이터는 로컬에서 빠르게 암호화할 수 있습니다. KMS 키가 유출되지 않는 한 DB에는 `wrapped DEK`와 암호문만 남습니다.

키 분리 원칙도 지킵니다. KEK·DEK·Blind Index용 HMAC 키는 서로 다른 키여야 합니다. 한 키가 노출돼도 다른 보호가 무너지지 않게 하기 위해서입니다.

### 3.2 AES-256-GCM: nonce, 태그, AAD

AES-256-GCM은 기밀성과 무결성을 함께 제공하는 AEAD 모드입니다. 구현에서 지켜야 할 규칙은 세 가지입니다.

- **96비트(12바이트) 랜덤 nonce**: NIST SP 800-38D는 96비트 IV를 권장합니다. 같은 키에서 같은 nonce가 두 번 쓰이면 기밀성과 인증 모두 깨질 수 있습니다. 랜덤 96비트 nonce를 쓰는 경우 NIST SP 800-38D §8.3은 키당 총 호출 수를 **2^32회 이하**로 제한합니다. 행마다 DEK를 새로 만들면 한 키가 암호화하는 횟수가 몇 번 수준이라 여유가 큽니다. 결정적 구성(고정 필드 + 카운터)을 쓰면 이 한도 자체가 사라집니다.
- **128비트 인증 태그**: Java `GCMParameterSpec(128, nonce)`로 지정합니다. 태그가 맞지 않으면 `AEADBadTagException`이 나고, 복호화 결과를 절대 반환하지 않습니다.
- **AAD(Associated Data)**: 암호화되지는 않지만 인증 태그 계산에 포함됩니다. `table + column + row_id + tenant_id`를 묶으면, 공격자가 다른 행의 암호문을 복사해 넣어도 태그가 맞지 않아 복호화가 실패합니다.

KMS 쪽에도 별도의 바인딩이 있습니다. KMS `Encrypt`/`Decrypt`의 **EncryptionContext**는 KMS가 무결성을 검사하는 키-값 쌍으로, 암호문을 만들 때와 복호화할 때 같은 값이어야 합니다. 비밀이 아니며 CloudTrail 로그에 남으므로 테넌트 ID·용도(`purpose=profile-dek`)처럼 감사에 유용한 값을 넣습니다. AES-GCM의 AAD가 행·컬럼 단위를, KMS EncryptionContext가 테넌트·용도 단위를 묶는 이중 방어입니다.

### 3.3 PostgreSQL 스키마

컬럼별로 암호문과 nonce를 두고, 행마다 DEK 하나를 래핑해 저장하는 최소 스키마입니다.

```sql
CREATE TABLE customer_profiles (
  id                uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id         uuid NOT NULL,

  -- 정확 일치 검색용 Blind Index (정규화 후 HMAC-SHA-256, 16바이트로 절단)
  email_bidx        bytea NOT NULL,
  phone_bidx        bytea,

  -- 컬럼별 AES-256-GCM 암호문 + 96비트 nonce
  name_ct           bytea NOT NULL,
  name_nonce        bytea NOT NULL CHECK (octet_length(name_nonce) = 12),
  phone_ct          bytea,
  phone_nonce       bytea CHECK (phone_nonce IS NULL OR octet_length(phone_nonce) = 12),

  -- 행 DEK를 KEK로 감싼 값과 키 식별자
  wrapped_dek       bytea NOT NULL,
  kek_key_id        text NOT NULL,
  key_version       smallint NOT NULL DEFAULT 1,
  blind_key_version smallint NOT NULL DEFAULT 1,

  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX customer_profiles_email_bidx_idx
  ON customer_profiles (tenant_id, email_bidx);

CREATE INDEX customer_profiles_phone_bidx_idx
  ON customer_profiles (tenant_id, phone_bidx)
  WHERE phone_bidx IS NOT NULL;
```

- `uuidv7()`은 PostgreSQL 18의 기본 함수입니다. 이전 버전이거나 애플리케이션에서 ID를 만들어야 한다면 [분산 ID 생성 실무 설계](/posts/distributed-id-uuidv7-tsid-snowflake-design/)의 UUIDv7 구현을 씁니다. **행 ID가 AAD에 들어가므로 암호화 전에 ID를 확정해야 합니다.**
- `kek_key_id`와 `key_version`은 나중에 재래핑·재암호화 배치가 어디까지 진행됐는지 판별하는 기준입니다.
- `email_bidx`에는 유니크 인덱스를 걸지 않습니다. 절단한 Blind Index는 충돌이 가능하고, 충돌한 두 사용자가 서로 다른 정상 값일 수 있기 때문입니다. 조회 후 복호화·재검증으로 걸러냅니다.
- 테이블이 커지면 [PostgreSQL 파티셔닝과 데이터 보관 실무 설계](/posts/postgresql-partitioning-retention-design/)처럼 보관 기간별 파티션과 함께 설계하고, 컬럼 추가·전환은 [무중단 스키마 마이그레이션 실무 설계](/posts/zero-downtime-schema-migration/)의 Expand-Contract 절차를 따릅니다.

### 3.4 Java 구현 — AES-GCM 암호화와 KMS 래핑

```java
public final class ProfileCrypto {
    private static final int NONCE_BYTES = 12;
    private static final int TAG_BITS = 128;

    private final SecureRandom random = new SecureRandom();
    private final KmsClient kms;
    private final String kekId;

    public record Sealed(byte[] ciphertext, byte[] nonce, byte[] wrappedDek) {}

    public Sealed seal(String table, String column, UUID rowId, UUID tenantId, byte[] plaintext) {
        byte[] dek = new byte[32];
        random.nextBytes(dek);
        try {
            byte[] nonce = new byte[NONCE_BYTES];
            random.nextBytes(nonce);

            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(dek, "AES"),
                        new GCMParameterSpec(TAG_BITS, nonce));
            cipher.updateAAD(aad(table, column, rowId, tenantId));
            byte[] ct = cipher.doFinal(plaintext);

            EncryptRequest wrap = EncryptRequest.builder()
                .keyId(kekId)
                .plaintext(SdkBytes.fromByteArray(dek))
                .encryptionContext(Map.of(
                    "purpose", "profile-dek",
                    "tenant", tenantId.toString()))
                .build();
            byte[] wrapped = kms.encrypt(wrap).ciphertextBlob().asByteArray();
            return new Sealed(ct, nonce, wrapped);
        } finally {
            Arrays.fill(dek, (byte) 0);
        }
    }

    public byte[] open(String table, String column, UUID rowId, UUID tenantId,
                       byte[] ciphertext, byte[] nonce, byte[] wrappedDek)
            throws GeneralSecurityException {
        DecryptRequest unwrap = DecryptRequest.builder()
            .ciphertextBlob(SdkBytes.fromByteArray(wrappedDek))
            .encryptionContext(Map.of(
                "purpose", "profile-dek",
                "tenant", tenantId.toString()))
            .build();
        byte[] dek = kms.decrypt(unwrap).plaintext().asByteArray();
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(dek, "AES"),
                        new GCMParameterSpec(TAG_BITS, nonce));
            cipher.updateAAD(aad(table, column, rowId, tenantId));
            return cipher.doFinal(ciphertext);
        } finally {
            Arrays.fill(dek, (byte) 0);
        }
    }

    private static byte[] aad(String table, String column, UUID rowId, UUID tenantId) {
        return ("v1|" + table + "|" + column + "|" + rowId + "|" + tenantId)
                .getBytes(StandardCharsets.UTF_8);
    }
}
```

- AAD 앞의 `v1|`은 AAD 스키마 버전입니다. 나중에 묶는 필드를 바꿀 때 버전을 올려 기존 행과 새 행을 구분합니다.
- `finally`에서 DEK 바이트 배열을 0으로 채웁니다. JVM 메모리의 복사본까지 완전히 지우는 것은 아니지만, 참조를 오래 붙들지 않는 기본 위생입니다.
- KMS `Encrypt` 대신 `GenerateDataKey`로 DEK 평문과 암호문을 한 번에 받는 선택지도 있습니다. 어느 쪽이든 `EncryptionContext`는 래핑과 언래핑에 똑같이 넣어야 합니다.

```mermaid
flowchart TB
  K["KMS KEK<br/>HSM 밖으로 나가지 않음"] --> W["KMS Encrypt<br/>EncryptionContext 바인딩"]
  P["평문<br/>이름 · 전화번호"] --> G["AES-256-GCM<br/>DEK · 96비트 nonce · AAD"]
  DEK["DEK 생성<br/>256비트 · 행마다"] --> G
  DEK --> W
  G --> CT["암호문 + 128비트 태그"]
  W --> WDEK["wrapped DEK"]
  CT --> DB[("customer_profiles<br/>암호문 · nonce · wrapped DEK")]
  WDEK --> DB
  DB --> U["KMS Decrypt<br/>같은 EncryptionContext"]
  K --> U
  U --> D2["DEK 복원"]
  D2 --> O["AES-GCM 복호화<br/>AAD 불일치 시 실패"]
  O --> P2["평문"]
```

### 3.5 암호문 바꿔치기(ciphertext swapping)와 AAD

AAD가 없으면 DB에 쓰기 권한이 있는 공격자(또는 버그 있는 배치 작업)가 **다른 행의 암호문과 nonce를 그대로 옮겨** 넣을 수 있습니다. 예를 들어 공격자 계정 행에 피해자의 `phone_ct`와 `phone_nonce`를 복사하면, 서버는 정상적으로 복호화해 피해자의 전화번호를 보여 줍니다. 암호화 자체는 멀쩡했지만 접근 통제가 무너진 것입니다.

AAD에 `table|column|row_id|tenant_id`를 묶으면 이 복사본은 인증 태그가 맞지 않아 `AEADBadTagException`으로 거절됩니다. `wrapped_dek`까지 함께 복사해도 KMS EncryptionContext의 `tenant`가 다르면 KMS `Decrypt`가 실패합니다. 두 층 모두 있어야 "암호문은 진짜지만 다른 자리에 놓인" 경우를 막을 수 있습니다.

또한 `encryptionContext`와 AAD에 평문 개인정보를 넣지 않습니다. EncryptionContext는 CloudTrail에 그대로 기록됩니다. 로그·예외 메시지에도 복호화된 값과 DEK를 남기지 않습니다.

## 4. KMS 키 회전 — 자동 회전이 재암호화가 아니다

### 4.1 AWS KMS 자동 회전의 실제 동작

AWS KMS 문서는 자동 키 회전의 범위를 명확히 정해 둡니다.

- **기본 주기 365일**, 고객 관리형 키에서 `RotationPeriodInDays`로 **90~2,560일** 사이를 지정할 수 있습니다. `kms:RotationPeriodInDays` 조건 키로 허용 범위를 제한할 수 있습니다.
- 자동 회전은 **대칭 암호화 고객 관리형 키 중 키 재질을 AWS KMS가 생성한 것(`AWS_KMS` origin)**에만 지원됩니다. 비대칭 키, HMAC 키, 가져온 키(`EXTERNAL` origin), 커스텀 키 스토어의 키는 자동 회전 대상이 아니고 수동(새 키 생성)으로 옮겨야 합니다. 온디맨드 회전은 `AWS_KMS`에 더해 `EXTERNAL` origin 대칭 키도 지원합니다.
- 회전해도 키 ID·ARN·정책·권한은 그대로입니다. KMS는 이전 키 재질을 보관하며, 복호화할 때 **암호문을 만든 재질을 자동으로 골라** 복호화합니다. 애플리케이션 코드를 바꿀 필요가 없습니다.
- 그런데 문서의 핵심 문장은 이것입니다. **"Key rotation has no effect on the data that the KMS key protects. It does not rotate the data keys that the KMS key generated or re-encrypt any data protected by the KMS key."** 즉 자동 회전은 KMS 키가 생성한 DEK도, 그 DEK로 암호화한 데이터도 건드리지 않으며, **유출된 데이터 키의 피해를 줄여 주지도 않습니다**.

| 작업 | 바뀌는 것 | KMS 호출 | 비용 | 언제 |
|---|---|---|---|---|
| 같은 KMS 키 자동 회전 | KEK의 키 재질만 (키 ID 그대로) | 없음 | 회전 월 요금(1~2회차까지 과금) | 정기 규정·모범 사례 |
| 새 KEK 키로 재래핑 | `wrapped_dek`, `kek_key_id` | 행마다 `ReEncrypt` | O(행) | 키 교체·침해 의심·리전/계정 이전 |
| 전체 재암호화 | DEK, nonce, 암호문, 버전 | 래핑(행마다) | O(행), 배치 부하 | DEK 노출 의심·정책 변경·crypto-shredding |

### 4.2 두 가지 회전 작업을 분리한다

**① KEK 회전과 DEK 재래핑(re-wrap)**. 같은 KMS 키의 자동 회전은 KMS가 투명하게 처리하므로 재래핑할 것이 없습니다. 반면 새 KMS 키로 옮기거나(수동 교체, 계정·리전 이전, 키 침해 의심) EncryptionContext를 바꿀 때는 저장된 `wrapped_dek`를 새 KEK로 다시 감싸야 합니다. 이때 데이터를 복호화해 다시 암호화할 필요는 없습니다. KMS `ReEncrypt`가 소스 키 복호화와 대상 키 암호화를 KMS 안에서 한 번에 처리하므로 **평문 DEK가 애플리케이션으로 나오지 않습니다**. `kms:ReEncryptFrom`·`kms:ReEncryptTo` 권한이 필요하고, 대상 키의 EncryptionContext를 새로 지정할 수 있습니다.

**② 전체 재암호화(full re-encryption)**. KEK가 아닌 **DEK가 노출됐을 가능성**이 있거나, DEK 수명을 정책상 짧게 유지하거나, AAD 스키마·테넌트 키 구조를 바꿀 때는 데이터 자체를 새 DEK와 새 nonce로 다시 암호화해야 합니다. 이 작업은 행당 한 건씩 암호문을 다시 만들고, 멱등·재개 가능한 배치로 돌려야 합니다.

읽을 때마다 재암호화하는 **lazy(읽기 시) 전환**은 매력적이지만 주의합니다. 읽기 복제본에서 실행되면 다른 복제본에 반영되지 않을 수 있고, 한 번도 읽히지 않는 콜드 데이터는 영원히 전환되지 않으며, 읽기 경로에 쓰기 부하와 잠금 경합이 붙습니다. 전환은 별도 배치 잡으로 돌리고, 진행률·검증 쿼리로 확인하는 편이 안전합니다. 기존 [Event Sourcing과 CQRS 실무 설계](/posts/event-sourcing-cqrs-production-design/) 글에서 crypto-shredding과 주체별 키를 다룬 것처럼, 삭제 요청 대응이 목적이면 주체별 DEK를 두고 래핑된 DEK를 파기하는 방식이 재암호화보다 단순할 때가 많습니다.

### 4.3 재래핑·재암호화 절차와 SQL

재래핑은 키셋(cursor) 페이지로 나눠 처리하고, 각 행을 **CAS(compare-and-swap) 업데이트**합니다. 작업이 중간에 죽거나 두 번 돌아도 같은 행을 두 번 갱신하지 않습니다.

```sql
-- 새 KEK로 아직 옮기지 않은 행을 키셋 순서로 읽는다
SELECT id, tenant_id, wrapped_dek, kek_key_id
FROM customer_profiles
WHERE kek_key_id = :old_kek_id
  AND id > :last_id
ORDER BY id
LIMIT 500;

-- ReEncrypt 결과를 조건부로 반영한다
UPDATE customer_profiles
SET wrapped_dek = :new_wrapped_dek,
    kek_key_id  = :new_kek_id,
    updated_at  = now()
WHERE id = :id
  AND kek_key_id = :old_kek_id;
```

```java
ReEncryptResponse res = kms.reEncrypt(ReEncryptRequest.builder()
    .ciphertextBlob(SdkBytes.fromByteArray(wrappedDek))
    .sourceKeyId(oldKekArn)
    .sourceEncryptionContext(Map.of("purpose", "profile-dek", "tenant", tenantId.toString()))
    .destinationKeyId(newKekArn)
    .destinationEncryptionContext(Map.of("purpose", "profile-dek", "tenant", tenantId.toString()))
    .build());
byte[] newWrappedDek = res.ciphertextBlob().asByteArray();
```

전체 재암호화는 `WHERE key_version < :target_version`인 행을 같은 키셋 방식으로 읽어, ① 기존 DEK로 복호화하고 ② 새 DEK·새 nonce로 다시 암호화하며 ③ `WHERE id = :id AND key_version = :old_version` 조건으로 갱신합니다. 마지막으로 처리한 `id`를 체크포인트로 남기고, 전환된 행 수·실패 수·남은 행 수를 지표로 봅니다. 새 AAD 버전으로 바꾸는 경우에는 한 행의 모든 컬럼을 같은 버전으로 함께 옮겨야 합니다.

이전 키 폐기는 서두르지 않습니다. 옛 `wrapped_dek`가 모두 사라졌는지, 백업·스냅샷·PITR 보관 기간이 지났는지 확인한 뒤에 KMS 키 삭제를 예약합니다. KMS 키 삭제 대기 기간은 7~30일(기본 30일)이고, 삭제하면 그 키로 감싼 DEK는 영원히 복호화할 수 없습니다.

### 4.4 데이터 키 캐싱 — AWS Encryption SDK Caching CMM

행마다 KMS를 호출하면 비용과 초당 요청 한도가 부담이 됩니다. AWS Encryption SDK의 **Caching CMM**은 데이터 키를 로컬 캐시에 두고 재사용합니다. 다만 임계치를 반드시 설정해야 합니다.

- **최대 수명(maxAge)**: 필수 입력이고 기본값이 없습니다. 짧게 잡아 키 회전·정책 변경을 반영합니다.
- **최대 메시지 수(maxMessages)**: 1~2^32, 기본값 2^32.
- **최대 바이트(maxBytes)**: 0~2^63−1, 기본값 2^63−1.

캐시한 키는 호출마다 임계치를 검사하고, 하나라도 넘으면 그 항목을 버리고 새 키를 받습니다. 문서는 "비용·성능 목표를 달성하는 최소한만 캐시하라"고 권합니다. 크기를 모르는 스트림 데이터는 캐시하지 않는 것이 안전하고, Java SDK 3.x의 Caching CMM은 레거시 마스터 키 제공자 인터페이스에서만 동작하므로 최신 키링을 쓴다면 **AWS KMS Hierarchical keyring** 같은 대안을 검토합니다.

```mermaid
flowchart TB
  R["회전 필요"] --> Q{"어떤 회전인가?"}
  Q -->|"같은 KMS 키<br/>자동 회전"| A1["KMS가 키 재질만 교체<br/>기존 wrapped DEK는 그대로<br/>추가 작업 없음"]
  Q -->|"새 KEK 키로 이전"| A2["ReEncrypt로 wrapped DEK<br/>다시 감싸기 · O(행)"]
  A2 --> Q2{"데이터도<br/>재암호화?"}
  Q2 -->|"아니오"| DONE["완료<br/>이전 키는 보관"]
  Q2 -->|"예 · DEK 노출 의심"| A3["새 DEK로 배치 재암호화<br/>키셋 페이징 · CAS · 재개"]
  A3 --> DONE2["검증 후 이전 키 폐기<br/>백업 보존 기간 확인"]
```

## 5. Blind Index — 암호화한 값으로 정확 일치 검색하기

### 5.1 단순 해시를 인덱스로 쓰면 안 되는 이유

전화번호·이메일·주민등록번호처럼 값의 공간이 좁은 필드는 **비키 해시(SHA-256 등)로 인덱스를 만들면 몇 분 안에 전수 대입으로 원문이 드러납니다**. 한국 휴대폰 번호는 010으로 시작하는 8자리 조합 수준이고, 흔한 이메일 도메인까지 알면 탐색 공간은 더 줄어듭니다. 솔트를 붙이면 같은 값끼리도 다른 해시가 나와 검색 인덱스로 쓸 수 없습니다.

해법은 **별도의 키로 계산하는 결정적 HMAC-SHA-256**입니다. 키가 없으면 공격자는 후보를 계산할 수 없고, 같은 입력에는 항상 같은 출력이 나와 동등 비교(`=`, `IN`) 검색에 쓸 수 있습니다.

- **키는 분리합니다.** KMS HMAC 키(`GenerateMac`·`VerifyMac` 전용)를 Blind Index용으로 따로 만들거나, Secrets Manager에 둔 애플리케이션 비밀을 씁니다. KMS HMAC 키는 키 재질이 KMS를 떠나지 않고, 메시지는 최대 4,096바이트이며, **자동 키 회전을 지원하지 않습니다**(온디맨드 회전도 없음). 애플리케이션 키는 KMS 호출이 없다는 장점이 있지만 노출 범위가 넓어집니다.
- **DEK·KEK와 다른 키를 씁니다.** 키 하나가 유출돼도 암호문과 인덱스가 동시에 무너지지 않게 합니다.
- **테넌트별 키**를 쓰면 테넌트 간 같은 값의 인덱스를 비교할 수 없어 교차 상관 공격을 줄입니다.

### 5.2 정규화가 먼저다

Blind Index는 **정규화한 값**에 계산합니다. "홍길동 "과 "홍길동", "010-1234-5678"과 "+82 10 1234 5678", "User@Example.com"과 "user@example.com"이 서로 다른 인덱스를 가지면 검색이 실패합니다. 쓰기와 조회가 같은 정규화 함수를 타야 하고, 정규화 규칙을 바꾸면 인덱스 전체를 다시 만들어야 하므로 `norm_version`을 함께 저장하는 것이 좋습니다.

```java
public static String normalizeEmail(String raw) {
    return Normalizer.normalize(raw.trim(), Normalizer.Form.NFKC)
                     .toLowerCase(Locale.ROOT);
}

public byte[] blindIndex(String hmacKeyId, String normalized) {
    GenerateMacRequest req = GenerateMacRequest.builder()
        .keyId(hmacKeyId)
        .macAlgorithm(MacAlgorithmSpec.HMAC_SHA_256)
        .message(SdkBytes.fromByteArray(normalized.getBytes(StandardCharsets.UTF_8)))
        .build();
    byte[] full = kms.generateMac(req).mac().asByteArray(); // 32바이트
    return Arrays.copyOf(full, 16);                         // 128비트로 절단
}
```

- 전화번호는 라이브러리(예: libphonenumber)로 **E.164 형식**으로 바꾼 뒤 HMAC합니다. 숫자만 남기는 자체 정규식은 국가번호·선행 0 처리에서 틀리기 쉽습니다.
- 이름처럼 원문 형태가 다양한 값은 정규화 규칙이 어긋나기 쉬우므로, Blind Index를 걸지 않고 다른 조회 키(이메일·회원번호)로 찾는 편이 낫습니다.

조회는 인덱스로 후보를 찾고, **복호화한 원문을 정규화해 다시 비교**합니다.

```sql
SELECT id, email_ct, email_nonce, wrapped_dek, kek_key_id, tenant_id
FROM customer_profiles
WHERE tenant_id = :tenant_id
  AND email_bidx = :bidx;
```

### 5.3 절단과 빈도 분석 — 절단이 만능은 아니다

Blind Index를 16바이트(128비트)로 절단하면 저장 공간과 인덱스 크기가 줄고, 우연한 충돌(무작위 값 100만 개쯤에서도 확률이 매우 낮음)이 생겨 빈도 분포가 조금 흐려집니다. 하지만 **절단이 빈도 분석의 근본 대책은 아닙니다**. DB를 통째로 가진 공격자는 인덱스 값들의 출현 빈도 자체를 보고 "가장 많은 값은 010-0000-0000" 같은 추측을 여전히 할 수 있습니다. 충돌을 일부러 늘리면 잡음은 늘지만, 정확도가 떨어져 복호화 후 재검증 비용이 커지는 대가가 따릅니다.

빈도 분석을 줄이는 실질적인 방법은 다음과 같습니다.

- **테넌트별 HMAC 키**: 테넌트를 넘어 같은 값의 분포를 모을 수 없게 합니다.
- **인덱스 대상 최소화**: 정말 자주 정확 일치로 찾는 필드만 Blind Index로 만듭니다.
- **암호문과 인덱스의 접근 분리**: 인덱스 테이블과 암호문을 분리하고 권한을 나눠, 한쪽만 유출돼도 바로 연결되지 않게 합니다.
- **분포가 뭉친 필드**: 전화번호처럼 분포가 뭉친 필드는 값 자체를 저장하지 않거나 토큰화하는 편이 낫습니다.

| Blind Index로 되는 것 | 안 되는 것 |
|---|---|
| `=`, `IN` 같은 정확 일치 검색 | 범위(`BETWEEN`), 대소 비교, 정렬 |
| 테넌트·복합 조건과의 조합 | `LIKE '010%'` 같은 접두·부분 검색 |
| 절단 시 충돌 후보 추림 + 복호화 재검증 | 그룹별 집계·통계 노출 최소화 |

### 5.4 Blind Index 키 회전과 재구축

Blind Index 키를 바꾸면 인덱스 전체를 다시 계산해야 합니다. 인덱스 값에서 새 인덱스를 유도할 수 없고, **복호화해서 정규화한 원문으로 다시 HMAC**해야 하기 때문입니다. HMAC 키는 KMS에서 나오지도 않습니다. 그래서 재암호화 작업과 함께 계획하는 것이 좋습니다.

1. 새 HMAC KMS 키를 만들고 `blind_key_version`을 올립니다.
2. 새 컬럼(`email_bidx_v2`)을 추가하고, 쓰기 경로에서 두 컬럼에 **이중 쓰기**합니다.
3. 기존 행을 키셋 배치로 읽어 복호화 → 정규화 → 새 HMAC → 갱신합니다.
4. 새 컬럼으로 읽기를 전환하고 검증한 뒤 옛 컬럼과 옛 키를 정리합니다.

KMS HMAC 키도 자동 회전이 없으므로, 이 절차를 문서화해 두고 정기적으로 돌립니다. 평문을 복호화해야 하므로 작업 잡에만 복호화 권한을 주고, 로그에 원문을 남기지 않습니다.

## 6. 운영·장애 대응·체크리스트

### 6.1 권한과 관측 가능성

- **권한 최소화**: 애플리케이션 역할에는 KEK에 대한 `kms:Encrypt`·`kms:Decrypt`, Blind Index 키에 대한 `kms:GenerateMac`만 줍니다. 회전 작업용 역할에만 `kms:ReEncryptFrom`·`kms:ReEncryptTo`를 주고, `kms:ScheduleKeyDeletion`·정책 변경 권한은 운영자에게 둡니다. KMS 조건 키(`kms:EncryptionContext:tenant` 등)로 테넌트 단위 제한을 걸 수 있습니다.
- **감사**: CloudTrail의 KMS `Decrypt`·`Encrypt`·`GenerateMac`·`ReEncrypt` 이벤트로 누가 언제 어떤 키에 접근했는지 추적합니다. EncryptionContext는 로그에 남지만 평문 데이터·DEK는 남기지 않습니다.
- **가용성**: KMS가 응답하지 않을 때 **평문으로 폴백하지 않습니다**. 복호화 실패는 실패로 반환하고, 짧게 캐시한 DEK가 있다면 수명을 제한해 사용합니다. KMS 스로틀링은 재시도 지터와 배치로 흡수합니다.
- **삭제와 crypto-shredding**: KMS 키 삭제는 7~30일 대기 후 영구 삭제입니다. 개인정보 삭제 요청에는 래핑된 DEK를 파기해 데이터를 읽을 수 없게 만드는 방법을 쓸 수 있지만, **백업·스냅샷·PITR에 남은 `wrapped_dek`와 KMS 키 이력까지** 함께 정리해야 합니다. [PostgreSQL 백업·PITR과 재해 복구 실무 설계](/posts/postgresql-backup-pitr-dr-design/)와 보존 정책을 맞추세요.

### 6.2 장애 대응 표

| 증상 | 먼저 볼 것 | 대응 |
|---|---|---|
| 로그인 지연·CPU 급등 | Argon2 동시 검증 수, 메모리 대역폭, 속도 제한 | 세마포어·요청 제한 강화, 파라미터 재벤치마크 |
| `AEADBadTagException` | AAD 변경(행 이동·스키마 변경), nonce, 키 버전 | AAD 구성·마이그레이션 확인, 복구 절차 점검 |
| KMS `ThrottlingException` | 행마다 래핑 호출하는지, 캐시·배치 유무 | Caching CMM·배치화, 쿼터 상향, 지터 재시도 |
| KMS `DisabledException`·`KMSInvalidStateException` | 키 비활성화·삭제 예약 | 키 재활성화·삭제 취소, 백업 복구 경로 확인 |
| Blind Index 검색 누락 | 정규화 버전 불일치, 키 버전, 절단 충돌 | `norm_version`·`blind_key_version` 확인, 재구축 |
| 옛 계정 로그인 실패 | `{id}` 접두어 없음, 매핑 누락 | 접두어 마이그레이션, `setDefaultPasswordEncoderForMatches()` |
| 재암호화 배치가 멈춤 | 체크포인트·CAS 충돌·KMS 쿼터 | 마지막 `id`부터 재개, 지표로 잔여 행 확인 |

### 6.3 체크리스트 12항목

- [ ] 비밀번호는 Argon2id(또는 scrypt·bcrypt·PBKDF2)로만 저장하고, 복호화 가능한 암호화는 쓰지 않는다.
- [ ] Argon2id 파라미터를 OWASP 최소치(19 MiB, t=2, p=1 이상)로 명시하고, Spring Security 기본값(16 MiB)에 의존하지 않는다.
- [ ] 로그인 엔드포인트에 동시 검증 상한(세마포어·속도 제한)과 실패 지연·잠금 정책이 있다.
- [ ] `DelegatingPasswordEncoder`의 인코딩 기본값과 `{id}` 없는 레거시 해시 마이그레이션 절차가 있다.
- [ ] `upgradeEncoding()`으로 로그인 성공 시 새 파라미터로 자동 재해싱한다.
- [ ] 개인정보는 AES-256-GCM Envelope Encryption으로 저장하고, nonce는 96비트 랜덤이며 키·nonce를 재사용하지 않는다.
- [ ] AAD에 table·column·row_id·tenant_id를 묶어 암호문 바꿔치기를 막고, KMS EncryptionContext도 용도·테넌트로 묶는다.
- [ ] KEK·DEK·Blind Index용 HMAC 키를 서로 다른 키로 분리했다.
- [ ] KMS 자동 회전이 기존 DEK·데이터를 재암호화하지 않는다는 점을 이해하고, KEK 재래핑과 전체 재암호화 절차를 따로 설계했다.
- [ ] 회전 작업은 멱등·재개 가능한 키셋 배치와 CAS 업데이트로 구현하고, 진행률·검증 쿼리를 갖췄다.
- [ ] Blind Index는 정규화 후 HMAC-SHA-256으로 만들고, 검색 결과를 복호화해 재검증하며, 범위·정렬·LIKE 검색에는 쓰지 않는다.
- [ ] KMS 키 비활성화·삭제·권한 축소·백업 보존과 crypto-shredding이 문서화되고, 복호화 실패 시 평문으로 폴백하지 않는다.

### 6.4 함께 보면 좋은 글

- 비밀번호 없는 인증으로의 전환: [Passkeys와 WebAuthn 실무 설계](/posts/passkeys-webauthn-spring-security-design/)
- 로그인·토큰 인증 전체 설계: [OAuth 2.0·OIDC·PKCE·BFF 실무 설계](/posts/oauth2-oidc-pkce-bff-design/) · [JWT와 Refresh Token Rotation 실무 설계](/posts/jwt-refresh-token-design/)
- 삭제 요청과 crypto-shredding: [Event Sourcing과 CQRS 실무 설계](/posts/event-sourcing-cqrs-production-design/)
- Pepper·시크릿 재로딩: [Spring AWS Secrets Manager 재시작 없이 다시 읽기](/posts/spring-aws-secrets-manager-reload/)
- 식별자·UUIDv7 PK: [분산 ID 생성 실무 설계](/posts/distributed-id-uuidv7-tsid-snowflake-design/)
- 스키마 전환과 백업: [무중단 스키마 마이그레이션 실무 설계](/posts/zero-downtime-schema-migration/) · [PostgreSQL 백업·PITR과 재해 복구 실무 설계](/posts/postgresql-backup-pitr-dr-design/)
- 로그인 속도 제한: [API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/)

비밀번호 해싱과 데이터 암호화는 알고리즘이 아니라 **운영 규칙**이 성패를 가릅니다. OWASP 최소치와 RFC 9106 중 어디에 설 것인지 정하고, 프레임워크 기본값이 그 기준보다 낮다는 것을 확인하고, AAD로 암호문의 자리를 묶고, KMS 자동 회전과 데이터 재암호화를 별개의 작업으로 다루고, Blind Index는 정확 일치용으로만 쓰면 — DB가 유출되더라도 비밀번호와 개인정보를 지킬 수 있는 설계가 됩니다.
