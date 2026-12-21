---
layout: post
title: "TLS 1.3·mTLS와 cert-manager 실무 설계 — 45일 인증서, ARI 자동 갱신, Spring Boot 무중단 리로드, CoreDNS까지"
summary: "인증서 수명 100일·47일 시대의 실무 설계. ACME Profiles와 ARI 갱신, cert-manager 1.22 운영 패치, TLS 1.3·mTLS CA 회전, Spring Boot 핫 리로드, CoreDNS·ECH 함정까지 정리합니다."
image: /img/og/tls-mtls-cert-manager-production-design.png
image_alt: "TLS 1.3·mTLS와 cert-manager 실무 설계 — 45일 인증서, ARI 자동 갱신, Spring Boot 무중단 리로드, CoreDNS까지"
category: 개발
lang: ko
ref: tls-mtls-cert-manager-production-design
---

<dl class="facts">
  <div><dt>tlsserver</dt><dd>45<small>일</small></dd></div>
  <div><dt>shortlived</dt><dd>160<small>h</small></dd></div>
  <div><dt>cert-manager</dt><dd>v1.22.0</dd></div>
  <div><dt>CoreDNS</dt><dd>ndots:5</dd></div>
</dl>

TLS 인증서 운영이 몇 년 만에 가장 크게 바뀌고 있습니다. CA/Browser Forum Baseline Requirements가 공개 신뢰 인증서의 최대 유효기간을 단계적으로 줄이고, Let's Encrypt는 기본 프로필을 90일에서 64일(2027-02-10), 다시 45일(2028-02-16)로 옮깁니다. 이미 `tlsserver` 프로필은 45일 인증서를, `shortlived` 프로필은 160시간(약 6일) 인증서를 발급합니다. "만료 30일 전에 cron으로 갱신"하던 스크립트는 더 이상 맞지 않고, 45일 인증서에 60일 주기를 쓰면 다음 갱신 때 이미 만료된 뒤입니다.

수명이 짧아지면 인증서가 전달되는 모든 구간이 같이 바뀌어야 합니다. ACME 클라이언트의 갱신 시점, Kubernetes에서 발급·저장을 맡는 cert-manager의 버전과 패치, 서비스 간 통신을 지키는 TLS 1.3과 mTLS의 CA 회전, 애플리케이션의 무중단 리로드, 그리고 그 인증서를 꺼내 가려는 DNS 조회까지입니다.

이 글은 2026년 12월 기준으로 **cert-manager v1.22.0**(2026-12-17), **Let's Encrypt 프로필 문서**(2026-12-15 갱신), **Java 25·Spring Boot 4.2.1**(2026-12-18)을 축으로 여섯 부분을 정리합니다.

1. 인증서 수명 단축 — BR 일정, Let's Encrypt 45일·6일 프로필, 운영 영향
2. ACME Profiles와 ARI 자동 갱신 — RFC 9773, cert-manager의 갱신 시점 계산, IP·short-lived 인증서 설계
3. cert-manager v1.22·v1.21·v1.20 — 업그레이드 체크, 보안 패치, 리소스 체인과 관측성
4. TLS 1.3과 mTLS — NGINX·Envoy 설정, 인증서 용도와 신원, 루트 CA 4단계 무중단 회전
5. Spring Boot `SslBundles` — `reload-on-update`, 아웃바운드 커넥션 풀 함정, Principal 매핑과 인가
6. CoreDNS·ECH — `ndots:5`, Negative Caching, TTL, Encrypted Client Hello 진단과 체크리스트

Kubernetes Gateway API 리스너에 TLS를 붙이는 방법은 [Kubernetes Gateway API 실무 설계](/posts/kubernetes-gateway-api-design/)에서, 인증서 교체·재배포 중 연결이 끊기지 않게 하는 종료 절차는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)에서 이어집니다. mTLS 인증서로 확인한 신원을 사람 인증과 연결하는 방법은 [OAuth 2.0과 OIDC 실무 설계](/posts/oauth2-oidc-pkce-bff-design/)를 함께 보면 좋습니다.

## 1. 인증서 수명 단축 — 200일에서 100일·47일로

### 1.1 CA/Browser Forum 일정과 Let's Encrypt 타임라인

Baseline Requirements는 공개된 인증서의 최대 유효기간을 이미 398일에서 200일로 낮췄고(2026-03-15부터 적용), 앞으로 두 번 더 줄입니다. Let's Encrypt 프로필 문서 기준으로 최대 유효기간은 **2027-03-15부터 100일**, **2029-03-15부터 47일**입니다. 도메인 인증서 재사용(Authorization Reuse) 기간도 200일 → 100일(2027-03-15) → 10일(2029-03-15)로 함께 줄어듭니다.

Let's Encrypt는 이 일정을 자기 기본 프로필에 조금 앞서 반영합니다. 2025-12-02 공지와 2026-10-07 공지에 따르면 타임라인은 이렇습니다.

| 시점 | BR 최대 유효기간 | Let's Encrypt 기본(`classic`) | 비고 |
|---|---|---|---|
| 지금 (2026-12) | 200일 | 90일, 인증서 재사용 30일 | 옵트인 `tlsserver`는 2026-05-13부터 45일 |
| 2027-02-10 | 200일 | **64일**, 인증서 재사용 10일 | 마지막 90일 인증서는 2027-05-11 만료 |
| 2027-03-15 | **100일** | 64일 | BR 단계 적용 |
| 2028-02-16 | 100일 | **45일**, 인증서 재사용 7시간 | `tlsserver`와 같은 수명 |
| 2029-03-15 | **47일** | 45일 | BR 단계 적용 |

- `shortlived` 프로필(160시간)은 2026-01-15 GA로, 옵트인입니다. Let's Encrypt는 당분간 기본값으로 바꿀 계획이 없다고 밝히고 있습니다.
- 갱신은 요금제가 아니라 rate limit의 문제인데, Let's Encrypt 공지(2026-02-24)는 **기존 인증서의 갱신이 New Orders rate limit에서 면제**된다고 못 박습니다. 도메인 이름이 새로 추가되는 발급만 New Orders per Account(3시간당 300건)에 걸립니다. 수명이 절반으로 줄어도 정상적인 갱신이 한도에 부딪히지는 않는다는 뜻입니다.
- 90일이던 시절의 "만료 30일 전 갱신"이나 60일·80일·83일 고정 주기는 더 이상 안전하지 않습니다. Let's Encrypt는 **수명의 약 2/3 지점에 갱신**하거나 ARI를 쓰라고 권장합니다.

### 1.2 Let's Encrypt 프로필 비교

2026-12-15 갱신된 프로필 문서와 ACME 디렉터리(`meta.profiles`) 기준입니다. 현재 프로덕션 디렉터리는 `classic`, `tlsserver`, `shortlived` 세 가지를 광고합니다.

| 속성 | `classic` (기본) | `tlsserver` | `shortlived` |
|---|---|---|---|
| 유효기간 | 90일 (2027-02-10부터 64일, 2028-02-16부터 45일) | **45일** | **160시간(약 6.8일)** |
| Pending Authorization 수명 | 7일 | 1시간 | 1시간 |
| Authorization 재사용 | 30일 (2027년 10일 → 2028년 7시간) | 7시간 | 7시간 |
| Order 수명 | 7일 | 8시간 | 8시간 |
| Common Name | 예 | 아니요 | 아니요 |
| Key Encipherment KU | RSA만 | 아니요 | 아니요 |
| Subject Key ID | 예 | 아니요 | 아니요 |
| 폐기 정보 | CRL | CRL | CRL (Short-Lived로 BR상 폐기 정보 불필요, 현재는 URL 포함) |
| 최대 이름 수 | 100 | 25 | 25 |
| 식별자 | DNS | DNS | DNS, **IP** |

읽는 법은 세 가지입니다.

1. **`tlsserver`는 "작고 자동화된" 서버 인증서**입니다. CN·Key Encipherment·SKI를 빼서 인증서가 작아지고, 업계가 47일 상한을 향해 가는 방향을 미리 따릅니다. CAA 재확인을 피하려고 재사용 기간을 7시간으로 줄였기 때문에, 챌린지를 1시간 안에 끝내는 자동화가 전제입니다.
2. **`shortlived`는 자동화를 완전히 신뢰할 때만** 고릅니다. 재사용 7시간, Order 8시간, 수명 160시간이라 하루에 몇 번씩 갱신이 돌아가고, 모니터링이 깨지면 며칠 안에 만료됩니다. 대신 폐기 목록(CRL)에 기대지 않아도 되고 인증서가 가장 작습니다.
3. `tlsclient` 프로필은 2026-07-08 종료됐습니다. Let's Encrypt로 공개 신뢰 클라이언트 인증서를 받던 구성이 있다면 다른 CA나 사설 CA로 옮겨야 합니다. Kubernetes 내부 mTLS는 공개 CA가 아니라 cert-manager CA Issuer·Vault·SPIFFE로 서명합니다(4장).

### 1.3 운영에 미치는 영향

수명이 45일이 되면 "인증서를 갱신한다"는 일은 "인증서를 계속 회전한다"는 일이 됩니다. 바로 점검해야 할 것은 이렇습니다.

- **갱신 주기 하드코딩 제거**: cron·wrapper 스크립트·runbook에서 83, 80, 60 같은 숫자를 찾아 ARI 또는 수명의 2/3 갱신으로 바꿉니다. 클라이언트가 ARI를 지원하지 않으면 `renewBeforePercentage`처럼 **실제 발급된 수명 기준**으로 계산해야 합니다(2.2절).
- **리로드·재시작 자동화**: 갱신 성공은 절반입니다. nginx·Envoy·Spring Boot가 새 인증서를 실제로 집어 들어야 합니다(4·5장).
- **알림**: `status.notAfter` 기준 남은 시간이 수명의 1/3 미만이거나, 갱신 시각을 넘기고도 `Ready`가 아닐 때 알림을 띄웁니다. 수동 점검 주기로는 6일 인증서를 따라갈 수 없습니다.
- **폐기 메커니즘 재점검**: Let's Encrypt는 2025-05-07 인증서에서 OCSP URL을 뺐고, 2025-08-06 OCSP 응답기를 종료했습니다. `ssl_stapling`으로 OCSP를 기대하거나 OCSP Must-Staple을 요청하던 설정은 실패합니다. 남은 것은 CRL과 짧은 수명입니다. nginx는 `ssl_crl` 파일을 **설정을 다시 읽을 때만** 적재하므로 CRL·신뢰 번들 갱신도 리로드 경로에 넣어야 합니다.

## 2. ACME Profiles와 ARI 자동 갱신, IP·Short-lived 인증서

### 2.1 프로필 선택과 ARI 갱신 흐름

ACME 클라이언트는 디렉터리 객체의 `meta.profiles`를 읽어 서버가 제공하는 프로필을 확인한 뒤 Order에 `profile`을 실어 보냅니다(IETF `draft-aaron-acme-profiles`). Let's Encrypt 디렉터리는 이 글을 쓰는 시점에 `classic`, `tlsserver`, `shortlived`를 광고하고 있으며, `renewalInfo` 엔드포인트도 함께 노출합니다.

클라이언트마다 지정 방법이 다릅니다.

- **cert-manager (v1.18.0 이상)**: `Issuer`/`ClusterIssuer`의 `spec.acme.profile`에 프로필 이름을 적습니다(예: `profile: tlsserver`). 서버가 프로필을 모르거나 그런 프로필이 없으면 `CertificateRequest`에 오류가 납니다. 기본값은 서버의 기본 프로필(`classic`)입니다.
- **certbot**: `--preferred-profile tlsserver` 또는 `--preferred-profile shortlived`.
- 프로필을 지정하지 않으면 서버 기본값을 쓰므로, 지금의 `classic` 구성은 2027-02-10(64일)과 2028-02-16(45일) 변화를 ARI 또는 갱신 계산으로 따라가야 합니다.

ARI(ACME Renewal Information)는 RFC 9773(2025-06, Proposed Standard)으로, CA가 "언제 갱신하면 좋은지"를 제안하는 창(`suggestedWindow`)을 내려 주는 확장입니다. CA가 대량 폐기나 키 교체 때 갱신 시점을 앞당겨 트래픽을 분산할 수 있게 하고, 클라이언트가 수명을 하드코딩하지 않게 합니다.

```mermaid
sequenceDiagram
  participant C as ACME client
  participant S as ACME server
  participant D as Deployment
  C->>S: newOrder (profile tlsserver)
  S-->>C: authorization + challenge
  C->>S: challenge response (http-01 or dns-01)
  S-->>C: authorization valid
  C->>S: finalize order (CSR)
  S-->>C: certificate (45 days)
  C->>S: GET renewalInfo/AKI.serial
  S-->>C: suggestedWindow + Retry-After
  Note over C: pick uniform random time in window
  C->>S: newOrder with replaces old cert
  S-->>C: renewed certificate
  C->>D: write PEM files or Secret
  D->>D: hot reload or rolling restart
```

ARI의 세부 규칙은 문제를 줄이는 데 꽤 중요합니다.

- `renewalInfo` 식별자는 인증서 **Authority Key Identifier(AKI)의 base64url + `.` + Serial Number DER의 base64url**입니다(끝의 `=` 제거).
- 응답의 `suggestedWindow.start`/`end` 사이에서 **균등 랜덤한 시각**을 골라 그때 갱신하는 것이 권장 알고리즘입니다. 이미 지난 시각이면 즉시 시도하고, 그렇지 않으면 `Retry-After`에 맞춰 다시 확인합니다.
- 클라이언트는 발급 직후 한 번 ARI를 조회하고, 인증서가 만료되거나 교체된 뒤에는 더 조회하면 안 됩니다. 새 인증서 요청에는 `replaces`로 교체 대상 인증서를 알려 줍니다.
- `explanationURL`은 폐기 사유나 운영자 안내를 가리킵니다. 알림에 함께 노출해 두면 좋습니다.
- CA가 ARI를 지원하지 않거나 응답이 없으면 기존 `renewBefore` 계산으로 폴백합니다.

### 2.2 cert-manager의 갱신 시점 계산과 ARI 지원

cert-manager는 발급된 인증서의 **실제 수명**으로 갱신 시각을 계산합니다. `spec.duration`을 90일(2160h)로 요청해도 Let's Encrypt가 45일 인증서를 주면 실제 수명 45일을 기준으로 계산합니다.

- 기본값은 **수명의 2/3 지점**(남은 1/3 지점), 즉 `renewBefore`를 비우면 수명의 1/3 전에 갱신합니다.
- `spec.renewBefore`는 절대 시간(최소 5분, `spec.duration`보다 짧아야 함), `spec.renewBeforePercentage`는 실제 수명 기준 백분율(1~99)입니다. CA 수명이 바뀌는 시기에는 **`renewBeforePercentage: 33`**처럼 상대값을 쓰는 편이 안전합니다. `renewBefore: 720h`처럼 수명보다 긴 값을 두면 갱신 루프에 빠집니다.
- v1.21에서 `spec.renewal.policy`(`RenewBefore` 또는 `Disabled`)와 `spec.renewal.windows`(5필드 cron, `timezone`, `windowDuration`)가 추가됐습니다. 갱신을 업무 시간·정비 창 안으로 몰 수 있지만, 계산된 갱신 시각과 만료 사이에 유효한 창이 없으면 상태에 오류를 남기고 `desiredRenewalTime`에 그대로 갱신합니다.
- v1.22 웹훅은 `renewBeforePercentage`와 실제 `renewBefore`를 대조해 **유효 `renewBefore`가 5분 미만이면 거부**하고, `windowDuration <= 0`도 거부합니다.

ARI 지원은 아직 알파입니다.

- v1.21.0부터 `ACMEUseARI` 피처 게이트(알파, 기본 꺼짐) 뒤에 RFC 9773 지원이 들어왔습니다. v1.22.0 기준 소스에서도 `ACMEUseARI: {Default: false, PreRelease: Alpha}`입니다.
- v1.22.0은 ACME Issuer에 `renewalInformationSource` 필드를 더했습니다. 기본값은 `ARI`, Issuer 단위로 끄려면 `None`입니다(게이트가 꺼져 있으면 ARI를 조회하지 않음).
- `status.acme.ari`에 `suggestedWindow`, `explanationURL`, `lastChecked`, `nextCheck`, `lastError`, `certID`가 기록됩니다. `certID`는 v1.22.0에서 추가됐는데, 이전 인증서의 낡은 ARI 창이 재발급을 반복해 rate limit까지 가던 루프를 막기 위해서입니다.
- 게이트를 켜면 ARI 창이 `renewBefore`/`renewBeforePercentage`보다 우선하고, `renewal.windows`는 그 위에 적용됩니다. v1.21.4·v1.22.0에는 Issuer를 바꿨을 때 이전 Issuer의 ARI 정보를 쓰지 않는 수정과, 교체 대상 인증서가 다른 계정에서 발급됐다는 `unauthorized` 거절 시 `replaces` 없이 재시도하는 수정이 들어갔습니다.
- ARI는 알파이므로 프로덕션에서는 게이트를 켜지 않고 `renewBeforePercentage`로 안전하게 가다가, 스테이징에서 먼저 검증하는 편을 권합니다.

### 2.3 IP 인증서와 6일(160시간) 인증서 설계

Let's Encrypt는 2026-01-15부터 짧은 수명 인증서와 **IP 주소 인증서**를 GA로 제공합니다. 규칙이 일반 DNS 인증서와 다릅니다.

- IP 주소 인증서는 **반드시 `shortlived` 프로필(160시간)** 이어야 하고, IPv4·IPv6를 모두 지원합니다.
- 검증은 **`http-01` 또는 `tls-alpn-01`만** 가능합니다. IP 주소에는 DNS-01을 쓸 수 없습니다. 즉 80/443 포트가 외부에서 그 IP로 닿아야 하고, 리다이렉트·방화벽·NAT를 매 갱신마다 확인해야 합니다.
- Certbot은 5.3.0에서 `--ip-address`(standalone·manual)를, 5.4.0에서 webroot 지원을 추가했습니다. 아직 nginx/apache 설치 플러그인은 IP 인증서를 지원하지 않으므로 **`--deploy-hook`으로 서버가 파일을 다시 읽게** 해야 합니다.
- 10일 미만 인증서에 대한 Certbot의 기본 규칙은 **남은 수명이 절반일 때 갱신**입니다. 160시간이면 약 80시간 지점, 연 45회 이상 갱신입니다.
- IP 리터럴에는 SNI가 없습니다(RFC 6066). 클라이언트가 IP로 접속하면 SNI를 보내지 않으므로 서버는 **기본(default) 인증서**를 보여 줍니다. IP 인증서를 여러 개 끼웠다면 어떤 것이 기본인지 확인해야 합니다.
- IP가 바뀌면 인증서도 바뀝니다. 유동 IP·오토스케일링 환경이라면 DNS 이름 인증서가 낫습니다.

설계 판단은 이렇게 합니다.

- **공개 DNS 이름이 있으면 `tlsserver`(45일)가 기본 선택**입니다. 2027년 64일, 2028년 45일 전환을 미리 겪는 것과 같습니다.
- **`shortlived`는 모니터링과 재시도가 강할 때만**. 6일 인증서는 갱신 작업이 조용히 멈추면 일주일 안에 장애가 됩니다. 갱신 실패 알림, `notAfter` 기준 대시보드, 배포 훅 성공 확인을 먼저 갖춥니다.
- **IP 인증서는 DNS 이름을 쓸 수 없는 공개 엔드포인트**(리졸버, 캡티브 포털, anycast VIP 등)에만. 내부 서비스 간 IP 통신은 사설 CA로 서명한 짧은 수명 인증서가 훨씬 유연합니다.

## 3. cert-manager v1.22·v1.21·v1.20 운영과 보안 패치

### 3.1 릴리스 현황

2026-12-17 기준 최신은 `v1.22.0`과 `v1.21.4`이고, 1.20 계열은 `v1.20.5`입니다. GitHub 릴리스 날짜와 핵심 변경을 정리했습니다.

| 버전 | 게시일 | 핵심 |
|---|---|---|
| `v1.22.0` | 2026-12-17 | ECDSA 기본 곡선 P-384, ECDSA/Ed25519 `key encipherment` 제거, ML-DSA 알파, ARI `renewalInformationSource`·`certID`, 검증 강화 |
| `v1.21.4` | 2026-12-17 | v1.22에서 롤백할 때 P-384 키 수용, ARI 버그 수정, `net/http` CVE-2026-97054 |
| `v1.21.3` | 2026-10-23 | eMudhra 손상 CA 신뢰 제거 |
| `v1.21.0` | 2026-07-08 | ARI 알파(`ACMEUseARI`), 갱신 정책·창, Helm RBAC/메트릭 값 변경 |
| `v1.20.5` | 2026-10-28 | eMudhra 제거(Debian 13 베이스), Go 1.26.10, HTTP/2 5건 |
| `v1.20.3` | 2026-06-25 | `GHSA-8rvj-mm4h-c258`(HIGH) 수정 |
| `v1.20.0` | 2026-03-10 | Gateway API `ListenerSet` 알파(`XListenerSets`), Azure Private DNS, NetworkPolicy Helm 옵션 |

### 3.2 v1.22.0 업그레이드 전에 확인할 것

v1.22.0은 기능보다 **기본값과 검증 강화**로 기존 구성을 깨뜨릴 수 있는 릴리스입니다. 릴리스 노트의 "Major Themes"가 그대로 체크리스트입니다.

- **ECDSA 기본 곡선이 P-256에서 P-384로** 바뀌었습니다(#9685). `spec.privateKey.algorithm: ECDSA`만 두고 `size`를 비운 Certificate가 대상입니다. 이미 저장된 P-256 키는 `size`가 없어도 계속 `Ready`로 남고 **재발급되지 않으며**, 다음 발급 때부터 P-384가 됩니다. P-256을 유지하려면 `size: 256`을 명시합니다. v1.22에서 롤백하려면 **v1.21.4 이상**으로 내려가야 P-384 키를 받아 줍니다.
- **ECDSA·Ed25519 인증서가 더 이상 `key encipherment`를 요청하지 않습니다** (#9599). `spec.usages`를 비워 두면 `digital signature`만 요청합니다. RFC 8813(RSA 외 키의 KU)과 RFC 8410(Ed25519)에 맞는 수정이지만, RFC 8410·인증서 KU를 검사하는 외부 Issuer(cert-manager 라이브러리의 `CertificateTemplate()`을 쓰는 issuer-lib 기반 Issuer 등, cert-manager/issuer-lib#572)는 업데이트 전까지 이 요청을 거부합니다. 그때까지는 `spec.usages`를 명시해야 합니다. Ingress·Gateway shim이 만든 인증서는 shim이 `spec.usages`를 채우므로 영향받지 않습니다. 기존 인증서는 다음 갱신 때 새 기본값이 적용됩니다.
- **검증이 더 엄격해졌습니다**: 중복 `dnsNames`·`ipAddresses` 거부(#9322), 유효 `renewBefore` 5분 미만 거부(#9129), `nameConstraints`의 잘못된 CIDR·`windowDuration <= 0` 거부(#9184, #9109), `acmeDNS`와 다른 DNS-01 provider 동시 지정 거부(#9623), PEM 블록 라벨이 틀리면 내용이 올바르더라도 거부(#9156), `spec.literalSubject`가 RFC 4514를 더 엄격히 따름(go-ldap 업그레이드, #9127). 마지막 항목은 **기존 인증서도 갱신 실패**할 수 있으니 업그레이드 전에 `literalSubject`를 쓰는 Certificate를 확인합니다.
- **ML-DSA(양자내성) 개인키 알파**: `MLDSAPrivateKeys` 게이트(기본 꺼짐) 뒤 SelfSigned·CA Issuer만 지원합니다(#9469).
- **ACME ARI**: `renewalInformationSource` 기본 `ARI`, `None`으로 Issuer별 비활성화, `status.acme.ari.certID` 추가. `ACMEUseARI`는 여전히 알파·기본 꺼짐입니다.
- **DNS-01 solver별 `nameservers` 필드**: 전역 `--dns01-recursive-nameservers`를 덮어쓸 수 있고, 일반 DNS(`<ip>:<port>`)와 DoH(`https://...`)를 받습니다(#8766). 스플릿 호라이즌 DNS에서 유용합니다.
- **와일드카드 CNAME**: `cnameStrategy: Follow`가 `*.example.com` 같은 와일드카드 레코드가 합성한 CNAME을 더 이상 따라가지 않습니다(#8639). 와일드카드로 위임했다면 `_acme-challenge.<domain>`에 별도 CNAME을 만듭니다.
- **HTTP-01 solver 로그 형식**: 컨트롤러가 JSON 같은 비기본 로그 형식이면 solver Pod에도 `--logging-format`을 넘기는데, v1.22 미만 solver 이미지에 `--acme-http01-solver-image`를 고정해 두면 **crash-loop**합니다(#9428).
- **Finalize 응답에 `Location`이 없는 ACME 서버**(Pebble v2.9.0 이상) 지원(#9430, #9463), 실험적 외부 Vault Issuer Helm 옵션 `externalIssuers.vault`(기본 false, 프로덕션 미준비), ServerSideApply 관련 수정(#8793, #9268), `kubectl get certificate -o wide`의 EXPIRATION 열(#9080), `certmanager_build_info` 메트릭(#9552).

### 3.3 v1.21·v1.20의 기능과 Helm 변경

**v1.21.0**은 Helm 차트에서 깨지는 변경이 셋 있습니다.

- 기본 `tokenrequest` Role/RoleBinding 제거: `serviceAccountRef.name`으로 컨트롤러 ServiceAccount를 가리키던 구성은 자기 Role을 만들거나 전용 ServiceAccount로 옮겨야 합니다.
- 메트릭 관련 Helm 값(`prometheus.servicemonitor.targetPort`, `prometheus.servicemonitor.path`, `prometheus.podmonitor.path`) 제거와 컨트롤러 메트릭 포트 이름 변경(`tcp-prometheus-servicemonitor` → `http-metrics`). 스키마가 `additionalProperties: false`라 남아 있으면 업그레이드가 실패합니다.
- `cert-manager-edit` 집계 ClusterRole의 Challenge/Order 권한 축소(3.4절).

v1.21.0에는 알려진 버그가 있어 **v1.21.1 이상**을 써야 합니다. `spec.renewal.policy: Disabled`에서 컨트롤러 패닉(#9031), ACME DNS-01 solver Secret을 Issuer보다 늦게 만들면 `InvalidSolver`에 고착(#9036), cert-manager 라벨이 없는 Secret 이벤트마다 로그가 쏟아지는 문제(#8994)가 v1.21.1에서 고쳐졌습니다.

**v1.20.0**의 실무 기능은 다음과 같습니다.

- Gateway API **`ListenerSet` 알파** 지원(`XListenerSets` 게이트, #8394). Gateway의 TLS 리스너 밖에 리스너를 더 붙이는 새 리소스입니다.
- **Azure Private DNS** 지원: `spec.acme.dns01.azureDNS.zoneType: AzurePrivateZone`(기본 `AzurePublicZone`, 실험적, #8494).
- 모든 컨테이너에 **NetworkPolicy**를 켜는 Helm 플래그(#8370), 임의 사이드카를 넣는 `extraContainers`(#8355), `startupapicheck`의 `imagePullSecrets`(#8186).
- Gateway API와 ACME를 쓸 때 `parentRefs`가 더 이상 필수가 아님, `OtherNames` 베타 승격, PEM 디코딩 크기 제한 설정(#7642), HTTP-01의 IPv6 Host 헤더 수정(#8424), DNS 응답 순서 캐시로 인한 컨트롤러 패닉(MODERATE) 수정(#8469).

### 3.4 반드시 적용할 보안 패치

| 패치 | 영향 버전 | 고친 버전 | 내용 |
|---|---|---|---|
| [`GHSA-8rvj-mm4h-c258`](https://github.com/cert-manager/cert-manager/security/advisories/GHSA-8rvj-mm4h-c258) (HIGH) | v1.20.3·v1.21.0 이전 | **v1.20.3**, v1.19.6, v1.21.0 | `cert-manager-edit` 집계 ClusterRole이 ACME `Challenge` 생성과 `Order` 생성·patch·update를 허용했습니다. 네임스페이스 사용자가 `ClusterIssuer`를 가리키는 `Challenge`를 직접 만들면 공격자가 고른 solver 설정으로 cert-manager가 `ClusterIssuer` 네임스페이스의 자격 증명을 읽게 되어 `dnsZones`·`dnsNames`·`matchLabels` 선택자를 우회할 수 있었고, `acme-dns`에서는 DNS 자격 증명이 공격자 엔드포인트로 유출될 수 있었습니다. Challenge `patch`·`update`는 낀 finalizer 제거용으로 남았고, Challenge/Order를 직접 만드는 도구가 있으면 권한을 명시적으로 부여해야 합니다. |
| eMudhra CA 손상 (CVE-2026-111943) | v1.20.5·v1.21.3 이전 | **v1.20.5**, **v1.21.3** | 손상된 중간 CA 아래의 **"emSign ECC Root CA - G3"**를 신뢰했습니다. v1.20.5·v1.21.3은 Debian 13 베이스 이미지로 옮겨 G3와 "AAA Certificate Services" 루트를 빼고, Go 1.26.10의 `crypto/x509`로 손상 중간 CA를 거치는 체인을 거부합니다. trust-manager **v0.26.0**(기본 CA 번들 교체, 이전 차트는 `defaultPackageImage.tag`를 `20250419-deb13u1.0` 이상으로), approver-policy v0.29.0, istio-csr v0.19.1, csi-driver v0.16.1, csi-driver-spiffe v0.15.1, google-cas-issuer v0.14.0, openshift-routes v0.12.0, cmctl v2.6.2도 함께 배포됐습니다. `useDefaultCAs: true`를 쓰는 `Bundle`이 있으면 trust-manager와 기본 CA 패키지를 함께 올려야 합니다. |
| HTTP/2·의존성 CVE 다수 | v1.20.4 이하 | **v1.20.5** | `golang.org/x/net` v0.60.0(CVE-2026-78669·78659·78660·78663·97032, HTTP/2 5건), `x/crypto` v0.57.0(CVE-2026-56855·78662), `go-jose` v4.1.6(CVE-2026-116587), OTel exporter 1.45.0 |
| `net/http` CVE-2026-97054 | v1.21.3 이하 | **v1.21.4** | Go 표준 라이브러리 `net/http`(GO-2026-6859). Go 모듈로 cert-manager v1.21을 import하는 프로젝트는 Go 1.27이 필요합니다. |

### 3.5 cert-manager → Secret → 워크로드 체인

cert-manager가 만드는 것은 결국 `kubernetes.io/tls` Secret 하나입니다. 그 Secret을 누가 어떻게 집어 가는지가 무중단 회전의 절반입니다.

```mermaid
flowchart TD
  ISS["Issuer / ClusterIssuer<br/>ACME · CA · Vault"] --> CR["CertificateRequest"]
  CR --> ORD["Order"]
  ORD --> CH["Challenge<br/>HTTP-01 / DNS-01"]
  CH --> SOL["solver Pod 또는 DNS 레코드"]
  CR --> ARI["renewalInfo (RFC 9773)<br/>ACMEUseARI 알파"]
  CR --> SEC["Secret<br/>tls.crt · tls.key · ca.crt"]
  SEC --> SHIM["Ingress / Gateway / ListenerSet shim"]
  SEC --> SB["Spring Boot PEM 번들<br/>reload-on-update"]
  SEC --> ENV["Envoy SDS 또는 watched_directory"]
  SEC --> NGN["NGINX + 리로더"]
  CA["trust-manager Bundle"] --> TM["ConfigMap / Secret<br/>ca.crt"]
  TM --> SB
  TM --> ENV
```

- **Ingress·Gateway·ListenerSet shim**은 TLS Secret을 참조하는 리소스에서 Certificate를 만들고, 컨트롤러(ingress-nginx 등)가 Secret 변경을 감시해 리로드합니다.
- **파일로 마운트하는 애플리케이션**(Spring Boot, Envoy, NGINX)은 셸이 없다면 Secret이 갱신돼도 직접 다시 읽어야 합니다. 5장에서 다룹니다.
- **신뢰 번들(CA 인증서)** 은 같은 Secret이 아니라 trust-manager `Bundle`로 배포합니다. `Bundle`은 클러스터 스코프이고, 소스는 trust-manager 네임스페이스의 Secret/ConfigMap·`inLine`·`useDefaultCAs`, 대상은 모든 네임스페이스의 ConfigMap(기본) 또는 옵트인한 Secret입니다.

### 3.6 관측성과 알림

- v1.19에서 추가된 `certmanager_certificate_challenge_status`로 Challenge 단계를 볼 수 있습니다(#7736).
- v1.19에서 ACME 클라이언트 메트릭의 `path` 레이블이 제거되고 **`action`** 레이블이 들어갔습니다(#8109). 대상은 `certmanager_http_acme_client_request_count`와 `certmanager_http_acme_client_request_duration_seconds`입니다. `path`를 쓰던 대시보드·알림은 빈 그래프가 되니 업그레이드 전에 `action`으로 바꿉니다. 값이 없는 요청은 `unnamed_action`입니다.
- v1.19에서 `CAInjectorMerging` 피처가 베타로 올라가 기본 활성입니다(#8017). `ca-injector`가 기존 `ca.crt`를 덮어쓰지 않고 병합합니다.
- v1.19.0은 업그레이드 직후 불필요한 재발급 버그가 있어 **v1.19.1 이상**을 써야 합니다(#8158).
- v1.22의 `certmanager_build_info`(#9552)로 컨트롤러·웹훅·cainjector 버전을 한눈에 확인할 수 있습니다.

알림은 세 가지를 봅니다. ① `Certificate`의 `Ready`가 `True`가 아닌 시간, ② `status.renewalTime`이 지났는데 `status.notAfter`가 갱신되지 않은 경우, ③ `status.notAfter`까지 남은 시간이 수명의 1/3 미만인 경우. ARI 게이트를 켰다면 `status.acme.ari.lastError`도 함께 봅니다.

## 4. TLS 1.3·mTLS와 무중단 CA 회전 런북

### 4.1 TLS 1.3 실무 설정

TLS 1.3은 핸드셰이크를 1-RTT로 줄이고 AEAD 암호 스위트 세 개만 씁니다. `TLS_AES_128_GCM_SHA256`, `TLS_AES_256_GCM_SHA384`, `TLS_CHACHA20_POLY1305_SHA256`이고, 제한 환경용 `TLS_AES_128_CCM_SHA256`이 있습니다. 키 교환은 X25519·P-256·P-384 등이며, 최신 브라우저와 OpenSSL 3.5 이상은 하이브리드 양자내성 키 교환(X25519MLKEM768)을 제안하는데 이 역시 TLS 1.3에서만 협상됩니다.

주의할 점은 **`ssl_ciphers`(NGINX)나 Envoy의 `cipher_suites`가 TLS 1.3에는 적용되지 않는다**는 것입니다. 둘 다 TLS 1.2 이하용입니다.

- **NGINX**: `ssl_protocols TLSv1.2 TLSv1.3;`(1.23.4부터 TLSv1.3이 기본 포함). TLS 1.3 스위트를 명시하려면 OpenSSL 명령을 넘기는 `ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256;`을 씁니다. TLS 1.2용 `ssl_ciphers`는 ECDHE + AEAD만 남깁니다.
- **세션 재개**: TLS 1.3의 재개는 세션 티켓(PSK) 위에 있습니다. `ssl_session_tickets off`는 티켓을 꺼서 재개를 막습니다(지연은 늘지만 티켓 키 관리 부담이 사라짐). 켜 둘 거라면 `ssl_session_ticket_key`로 키를 회전하고, `ssl_session_cache shared:SSL:10m`을 씁니다.
- **0-RTT 조기 데이터**: `ssl_early_data on`은 재전송 공격에 노출됩니다. 켠다면 `$ssl_early_data`를 보고 비멱등 요청에 `425 Too Early`를 반환합니다.
- **OCSP stapling 대신 CRL·짧은 수명**: 1.3절처럼 Let's Encrypt 인증서에는 OCSP URL이 없습니다. `ssl_stapling`은 다른 CA 인증서에만 의미가 있습니다. 클라이언트 인증서 폐기는 `ssl_crl`이며, nginx는 **CRL 파일을 설정을 읽을 때만** 적재합니다.
- **Envoy**: `tls_params.tls_minimum_protocol_version: TLSv1_3`으로 하한을 올립니다. `alpn_protocols: ["h2", "http/1.1"]`을 잊으면 HTTP/2가 협상되지 않습니다. 인증서는 SDS(`tls_certificate_sds_secret_configs`)로 받으면 핸드셰이크를 끊지 않고 교체되고, 파일을 쓰면 `DataSource`의 `watched_directory`로 변경을 감지하게 합니다.

### 4.2 mTLS 도입: 인증서 용도와 신원·인가

mTLS는 서버 인증서에 더해 **클라이언트 인증서**로 연결 상대의 신원을 확인합니다. 도입할 때 세 가지를 먼저 정합니다.

1. **누가 서명하는가**: Kubernetes 내부 통신은 공개 CA가 아니라 사설 CA입니다. cert-manager `ClusterIssuer`의 CA 타입(`spec.ca.secretName`에 루트/중간 CA의 `tls.crt`·`tls.key`)으로 중간 CA를 만들고, 워크로드 `Certificate`를 그것으로 서명합니다. 서비스 메시(Istio)를 쓴다면 워크로드 인증서를 컨트롤 플레인이 자동 발급·회전합니다(기본 TTL 24시간, `proxyMetadata.SECRET_TTL`로 조정, 최대 90일). SPIFFE/SPIRE도 같은 역할입니다.
2. **용도(Extended Key Usage·Key Usage)**: 서버 인증서는 `server auth`, 클라이언트 인증서는 `client auth`와 `digital signature`입니다. cert-manager v1.22부터 ECDSA·Ed25519에는 `spec.usages`를 비워도 `key encipherment`를 넣지 않으므로 RFC 8813·8410에 맞습니다. RSA 클라이언트 인증서에 `key encipherment`가 필요한 경우는 TLS 1.2의 RSA 키 교환을 쓰는 상대가 있을 때뿐입니다.
3. **신원을 어디서 읽는가**: CN은 레거시입니다. **SAN URI**(예: `spiffe://prod.example.com/ns/payments/sa/ledger`)나 SAN DNS 이름을 신원으로 쓰고, 애플리케이션은 체인 검증에 더해 **허용된 SAN URI·EKU**를 확인합니다. NGINX는 `$ssl_client_s_dn`, `$ssl_client_verify`, Envoy는 검증 결과와 `match_typed_subject_alt_names`로 SAN을 고정할 수 있습니다.

**인증 ≠ 인가**입니다. mTLS로 "이 연결은 payments/ledger 서비스다"까지 알았을 뿐, 그 서비스가 어떤 요청을 할 수 있는지는 별개의 정책입니다. Spring Security의 `hasAuthority`·OPA·RBAC로 리소스·메서드 단위 권한을 결정합니다(5.4절).

단계적 전환은 "요청하되 강제하지 않음"에서 시작합니다.

- NGINX: `ssl_verify_client optional;` + `ssl_client_certificate`로 클라이언트 인증서를 요청·검증하고, 애플리케이션이나 location에서 `$ssl_client_verify != SUCCESS`를 거절하는 식으로 옮깁니다. 그다음 `ssl_verify_client on;`으로 올립니다.
- Istio: `PeerAuthentication`을 `PERMISSIVE`(기본)로 두고 워크로드·네임스페이스별로 `STRICT`로 승격합니다(`portLevelMtls`로 특정 포트만 예외). 나가는 쪽은 기본 Auto mTLS가 있고, 명시하려면 `DestinationRule`의 `trafficPolicy.tls.mode: ISTIO_MUTUAL`입니다.
- `STRICT`가 되면 비-mesh 클라이언트나 인증서 없는 크론잡이 바로 끊깁니다. 먼저 메트릭·로그에서 비-mTLS 요청을 0으로 만든 뒤 올립니다.

### 4.3 NGINX·Envoy 설정 예제

**NGINX** — TLS 1.3, mTLS(전환 기간 `optional`), 업스트림 TLS 검증을 함께 둔 예입니다.

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name api.example.com;

    ssl_certificate     /etc/tls/server/tls.crt;
    ssl_certificate_key /etc/tls/server/tls.key;

    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-RSA-CHACHA20-POLY1305;
    ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256;
    ssl_prefer_server_ciphers off;
    ssl_session_tickets off;
    ssl_session_cache shared:SSL:10m;

    # 전환 기간: 요청하되 없어도 통과. 이후 on으로 전환
    ssl_client_certificate /etc/tls/clients/ca-bundle.crt;
    ssl_verify_client optional;
    ssl_verify_depth 3;
    ssl_crl /etc/tls/clients/ca.crl;

    location /internal/ {
        if ($ssl_client_verify != SUCCESS) { return 401; }
        proxy_pass https://ledger:8443;
        proxy_ssl_verify on;
        proxy_ssl_trusted_certificate /etc/tls/upstream/ca.crt;
        proxy_ssl_name ledger.internal;
        proxy_ssl_server_name on;
    }
}
```

`ssl_certificate`·`ssl_crl`·`ssl_client_certificate` 파일은 **nobody가 자동으로 다시 읽지 않습니다**. cert-manager Secret을 볼륨으로 마운트했다면 파일이 바뀐 뒤 `nginx -s reload`가 실행돼야 합니다. ingress-nginx 같은 컨트롤러는 Secret 감시로 이 리로드를 해 주지만, 직접 띄운 nginx는 리로더(예: stakater/reloader 같은 사이드카·에이전트)나 자체 감시 스크립트가 필요합니다.

**Envoy** — 하위(Downstream)는 TLS 1.3 + 클라이언트 인증서 필수, 상위(Upstream)는 SDS로 워크로드 인증서를 받는 예입니다.

```yaml
static_resources:
  listeners:
  - name: ingress
    filter_chains:
    - transport_socket:
        name: envoy.transport_sockets.tls
        typed_config:
          "@type": type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.DownstreamTlsContext
          require_client_certificate: true
          common_tls_context:
            tls_params:
              tls_minimum_protocol_version: TLSv1_3
              tls_maximum_protocol_version: TLSv1_3
            alpn_protocols: ["h2", "http/1.1"]
            tls_certificate_sds_secret_configs:
            - name: server-cert
              sds_config:
                resource_api_version: V3
                api_config_source:
                  api_type: GRPC
                  transport_api_version: V3
                  grpc_services:
                  - envoy_grpc:
                      cluster_name: sds_server
            validation_context:
              trusted_ca:
                filename: /etc/tls/clients/ca.crt
                watched_directory:
                  path: /etc/tls/clients
              match_typed_subject_alt_names:
              - san_type: URI
                matcher:
                  exact: "spiffe://prod.example.com/ns/payments/sa/ledger"
  clusters:
  - name: ledger
    transport_socket:
      name: envoy.transport_sockets.tls
      typed_config:
        "@type": type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.UpstreamTlsContext
        common_tls_context:
          tls_params:
            tls_minimum_protocol_version: TLSv1_3
          alpn_protocols: ["h2"]
          tls_certificate_sds_secret_configs:
          - name: client-cert
            sds_config:
              path: /etc/envoy/sds.yaml
          validation_context:
            trusted_ca:
              filename: /etc/tls/upstream/ca.crt
            watched_directory:
              path: /etc/tls/upstream
```

SDS(Secret Discovery Service)로 배포하면 인증서가 바뀔 때 Envoy가 핸드셰이크를 끊지 않고 새 비밀을 받습니다. 파일을 쓸 때는 `watched_directory`가 없으면 **설정을 다시 읽기 전까지 구 인증서를 계속 씁니다**. `validation_context`와 `validation_context_sds_secret_config`은 동시에 못 쓰고, 둘을 합치려면 `combined_validation_context`를 씁니다(동적 값이 단일 필드를 덮어쓰고, 반복 필드는 이어 붙이고, 불리언은 OR).

### 4.4 루트 CA 4단계 무중단 회전

내부 PKI는 보통 세 계층입니다. **워크로드(leaf) 인증서**(시간~일, Istio 24시간, 공개 인증서 45일), **중간 CA**(몇 달~몇 년), **루트 CA**(몇 년~10년). leaf와 중간 CA 회전은 서버가 체인에 중간 CA를 함께 보내면 대체로 투명합니다. 클라이언트가 루트만 신뢰하면 되기 때문입니다. 문제는 **루트 CA**입니다. 모든 클라이언트의 신뢰 저장소에 루트가 박혀 있어서, 루트를 바꾸려면 "새 루트를 모두가 신뢰하게 만든 다음"에야 "구 루트를 뺄 수" 있습니다.

```mermaid
flowchart TD
  S1["1. 이중 트러스트 번들 배포<br/>기존 루트 + 새 루트"] --> G1{"모든 신뢰 저장소에<br/>새 루트가 있나?"}
  G1 -- "아니요" --> S1
  G1 -- "예" --> S2["2. 새 루트로 서명한 중간 CA로 전환<br/>새 leaf 발급 시작"]
  S2 --> G2{"구 루트 체인이<br/>0이 됐나?"}
  G2 -- "아니요: leaf 최대 수명 이상 대기" --> S2
  G2 -- "예" --> S3["3. 구 루트를 뺀 번들 배포"]
  S3 --> G3{"핸드셰이크 오류 0,<br/>유예 기간 경과?"}
  G3 -- "아니요" --> S3
  G3 -- "예" --> S4["4. 구 루트 키 폐기<br/>롤백 번들 삭제"]
```

1. **이중 트러스트 번들 배포**: 새 루트 인증서를 기존 루트와 함께 모든 신뢰 저장소에 넣습니다. trust-manager `Bundle`의 `sources`에 구·신 루트 Secret을 모두 넣고 `target`으로 ConfigMap/Secret을 모든 네임스페이스에 동기화합니다. 소비자마다 반영 경로가 다릅니다. Spring Boot는 `reload-on-update`로 조용히 다시 읽고, Envoy는 SDS나 `watched_directory`, NGINX는 리로더, 외부 파트너는 변경 공지와 확인이 필요합니다. **모든 소비자가 새 루트 지문을 들고 있는지** `openssl` 지문 비교나 파일 해시로 확인한 뒤 다음 단계로 갑니다.
2. **중간 CA 전환**: 새 루트로 서명한 새 중간 CA를 만들고, 그 중간 CA로 leaf를 발급하기 시작합니다. 기존 leaf는 구 루트 체인으로 계속 유효합니다(1단계 덕분에 클라이언트가 구·신 루트를 모두 신뢰). 구 인증서를 폐기할 필요는 없습니다.
3. **대기와 확인**: **leaf 최대 수명 + 여유**만큼 기다려 구 루트 체인 leaf가 자연 만료되게 합니다. 공개 인증서면 47일 이상, Istio 워크로드면 24시간 이상입니다. 핸드셰이크 실패율, 인증서 검증 오류, `openssl s_client` 샘플링이나 메트릭으로 구 루트 체인 사용량이 0인지 확인합니다. 남아 있으면 장수명 연결·수동 설정 서버·크론잡을 찾습니다.
4. **구 루트 제거와 폐기**: 구 루트를 뺀 번들을 배포하고 유예 기간 동안 오류를 지켜봅니다. 그 뒤 구 루트 개인키와 롤백용 번들을 삭제합니다. 롤백이 필요할 때만 구 루트를 다시 넣을 수 있게 제거 전 번들을 따로 보관합니다.

- `Bundle` 예시는 이렇습니다.
  ```yaml
  apiVersion: trust.cert-manager.io/v1alpha1
  kind: Bundle
  metadata:
    name: internal-root-ca
  spec:
    sources:
    - secret:
        name: root-ca-old
        key: tls.crt
    - secret:
        name: root-ca-new
        key: tls.crt
    target:
      configMap:
        key: ca.crt
      additionalFormats:
        pkcs12:
          key: ca.p12
  ```
- `useDefaultCAs: true`를 쓰는 번들은 공개 루트까지 함께 배포됩니다. eMudhra처럼 공개 루트가 바뀌면 기본 CA 패키지 이미지도 올려야 합니다(3.4절).
- 중간 CA 회전은 루트가 그대로라 중간 CA를 체인에 함께 보내기만 하면 되므로, 신·구 중간 CA를 동시에 서명하는 기간을 두고 짧게 끝냅니다. 워크로드 leaf 회전은 SDS·`reload-on-update` 같은 자동 경로가 있는지가 전부입니다.

## 5. Spring Boot SslBundles 핫 리로드와 아웃바운드 풀 함정

### 5.1 SslBundles로 서버 mTLS 구성

Spring Boot는 `spring.ssl.bundle.*`로 PEM·JKS 번들을 정의하고, 내장 서버(Tomcat·Netty)·`RestClient`·Kafka·Redis 등에 이름으로 붙입니다.

```yaml
server:
  port: 8443
  ssl:
    bundle: web
    client-auth: need   # none | want | need
  http2:
    enabled: true

spring:
  ssl:
    bundle:
      pem:
        web:
          reload-on-update: true
          keystore:
            certificate: "file:/etc/tls/server/tls.crt"
            private-key: "file:/etc/tls/server/tls.key"
          truststore:
            certificate: "file:/etc/tls/clients/ca.crt"
        upstream:
          reload-on-update: true
          truststore:
            certificate: "file:/etc/tls/upstream/ca.crt"
```

- `keystore`는 서버가 내미는 인증서와 키, `truststore`는 클라이언트 인증서를 검증할 CA입니다. `server.ssl.client-auth: need`면 클라이언트 인증서를 요구하고, `want`면 있어도 없어도 받습니다.
- 값은 파일 경로(`file:`으로 시작), `classpath:`, `base64:`, 또는 `BEGIN`/`END`가 든 PEM 문자열 자체입니다. Kubernetes Secret을 마운트했다면 `file:/etc/tls/...`를 씁니다. jar 안의 `classpath:`는 회전되지 않습니다.
- 환경 변수로 번들 이름을 주면 이름이 소문자로 변환됩니다.
- `server.ssl.client-auth` 기본값은 `none`이고, `need`일 때 truststore가 없으면 시작 단계에서 검증이 실패합니다.

### 5.2 reload-on-update와 파일 감시

- `spring.ssl.bundle.pem.<name>.reload-on-update: true`를 켜면 파일 감시자가 그 번들 파일을 보고 있다가 바뀌면 번들을 다시 읽습니다. **조용한 기간(quiet period)** 은 `spring.ssl.bundle.watch.file.quiet-period`이고 기본값은 `10s`입니다. cert-manager·kubelet이 파일을 반쯤 쓰는 순간에 다시 읽지 않게 합니다.
- 공식 문서상 **재로드 호환 컴포넌트는 Tomcat과 Netty 내장 웹 서버 두 가지**입니다. 이미 열린 연결은 구 인증서를 계속 쓰고, **새 연결부터** 새 인증서를 씁니다.
- 파일 감시자는 symlink를 따라갑니다. certbot의 `/etc/letsencrypt/live/...`도, Kubernetes Secret 투영 볼륨의 `..data` symlink 교체도 이 경로로 감지됩니다. 다만 kubelet이 Secret을 디스크에 반영하는 주기(노드 동기화 주기)만큼 지연이 붙습니다.
- 재로드가 문서화된 것은 **내장 웹 서버**뿐입니다. 아웃바운드 클라이언트·Kafka·DB 커넥션 풀은 자동으로 다시 구성되지 않습니다(5.3절).

### 5.3 아웃바운드 연결의 함정

`SslBundles.getBundle("upstream")`은 현재 시점의 번들을 돌려주고, `createSslContext()`는 그 순간의 키·신뢰 저장소로 `SSLContext`를 만듭니다. 그래서 다음 패턴이 흔한 함정이 됩니다.

- **`SSLContext`를 필드에 캐시**: 시작 시 한 번 만들어 들고 있으면 번들이 재로드돼도 아웃바운드는 구 신뢰 저장소·구 클라이언트 인증서를 계속 씁니다.
- **커넥션 풀의 장기 연결**: JDK `HttpClient`·Apache HttpClient·Reactor Netty·HikariCP·Kafka 클라이언트·AWS SDK는 연결을 유지합니다. 협상된 TLS 세션은 연결이 닫힐 때까지 그대로입니다. 서버 인증서 회전이면 기존 연결은 만료 시각까지 유효하지만, **CA(신뢰 저장소) 회전**이면 새 연결을 만들 때 새 `SSLContext`를 쓰도록 클라이언트를 다시 만들거나 풀을 비워야 합니다. 이 주제는 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)에서 다룬 풀 수명·유휴 정리와 같은 문제입니다.
- **Spring이 대신 만들어 주는 클라이언트**: `RestClientSsl.fromBundle("upstream")`이나 `HttpClientSettings.ofSslBundle(sslBundles.getBundle("upstream"))`은 빌드 시점의 번들로 `ClientHttpRequestFactory`를 만듭니다. 번들이 나중에 바뀌어도 그 팩토리는 다시 만들어지지 않으니, 신뢰 저장소 회전은 재시작·롤아웃이나 클라이언트 재생성으로 반영합니다. 예시는 다음과 같습니다.

  ```java
  @Service
  public class LedgerClient {
      private final RestClient restClient;

      public LedgerClient(RestClient.Builder builder, SslBundles sslBundles) {
          HttpClientSettings settings = HttpClientSettings
              .ofSslBundle(sslBundles.getBundle("upstream"))
              .withReadTimeout(Duration.ofSeconds(2));
          ClientHttpRequestFactory factory =
              ClientHttpRequestFactoryBuilder.detect().build(settings);
          this.restClient = builder.baseUrl("https://ledger.internal:8443")
              .requestFactory(factory).build();
      }
  }
  ```

- **Kafka·Redis**: `spring.kafka.ssl.bundle`(Spring Boot 3.2+)와 `spring.data.redis.ssl.bundle`은 클라이언트 생성 시 번들을 적용합니다. 기존 프로듀서·컨슈머·커넥션은 `SSLContext`를 다시 만들지 않으므로, CA 회전은 롤링 재시작으로 반영합니다. [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)의 종료 순서와 [Spring Boot Docker 이미지 최적화](/posts/spring-boot-docker-image-optimization/)의 무상태 롤아웃이 안전망입니다.
- **검증**: 서버는 `openssl s_client -connect host:8443 -showcerts -tls1_3 </dev/null`로 실제 제시 인증서와 TLS 버전을 확인하고, 클라이언트는 `curl --cert client.crt --key client.key --cacert ca.crt https://host:8443/` 또는 JVM의 `-Djavax.net.debug=ssl:handshake`로 어느 번들이 쓰이는지 봅니다.

### 5.4 mTLS Principal 매핑과 인가

Tomcat이 클라이언트 인증서를 검증하면 `request.getAttribute("javax.servlet.request.X509Certificate")`(Jakarta)로 체인을 꺼낼 수 있고, Spring Security는 `http.x509(...)`로 이를 `X509Authentication`으로 바꿉니다.

```java
@Bean
SecurityFilterChain security(HttpSecurity http) throws Exception {
    return http
        .authorizeHttpRequests(auth -> auth
            .requestMatchers("/internal/ledger/**").hasAuthority("SCOPE_ledger.write")
            .anyRequest().denyAll())
        .x509(x -> x
            .subjectPrincipalRegex("^$") // CN이 아니라 아래 추출기로
            .x509PrincipalExtractor(new SanUriPrincipalExtractor()))
        .build();
}
```

- `subjectPrincipalRegex` 기본값은 CN을 읽습니다. CN은 레거시이고 중복될 수 있으므로, **SAN URI를 그대로 principal 이름**으로 꺼내는 `X509PrincipalExtractor`를 직접 둡니다.
- 검증된 인증서라도 곧 권한은 아닙니다. SAN의 서비스 이름을 권한(scope·role)으로 매핑하는 표를 두고 `hasAuthority`나 OPA로 검사합니다. 사람 사용자 인증은 [OAuth 2.0과 OIDC 실무 설계](/posts/oauth2-oidc-pkce-bff-design/)의 방식과 섞지 않습니다.
- 인증서 회전 중에는 구·신 클라이언트 인증서가 모두 유효해야 합니다. 신뢰 저장소가 이중 번들이고 서버 `client-auth: want`인 기간(4.4절 1~2단계)에는 둘 다 통과합니다.

## 6. CoreDNS·ECH 트러블슈팅과 체크리스트

### 6.1 ndots:5 — 외부 도메인 조회가 8번 나가는 이유

Kubernetes는 파드의 `/etc/resolv.conf`를 이렇게 씁니다.

```text
nameserver 10.96.0.10
search <namespace>.svc.cluster.local svc.cluster.local cluster.local
options ndots:5
```

`ndots:5`는 "점이 5개 미만이면 절대 이름(FQDN)보다 검색 도메인을 붙여 본다"는 뜻입니다. 외부 API `api.stripe.com`은 점이 2개뿐이라, 리졸버는 이 순서로 이름을 시도합니다.

1. `api.stripe.com.<namespace>.svc.cluster.local`
2. `api.stripe.com.svc.cluster.local`
3. `api.stripe.com.cluster.local`
4. `api.stripe.com.`

각 이름마다 A와 AAAA를 조회하면 **최대 8개 UDP 패킷**이 나가고, 앞의 세 개는 당연히 NXDOMAIN입니다. glibc 기본 `timeout:5 attempts:2`면 응답이 늦을 때 지연이 초 단위로 커집니다. 이 헛조회는 CoreDNS와 노드 conntrack·UDP 포트 소모까지 늘립니다.

해결은 세 가지입니다.

- **`dnsConfig`로 `ndots` 낮추기**: `options: [{name: ndots, value: "2"}]`. `api.stripe.com`(점 2개)은 바로 FQDN으로 조회해 2패킷으로 끝나고, `payments.svc`(점 1개)처럼 내부 서비스 이름은 검색 도메인을 먼저 붙여 여전히 찾을 수 있습니다. `ndots: 1`까지 내리면 `payments.svc`가 FQDN으로 먼저 조회돼 내부 이름 해석이 깨질 수 있으니, 앱이 쓰는 이름의 점 개수를 보고 2나 3을 고릅니다.
- **끝점을 FQDN으로**: HTTP 클라이언트의 베이스 URL을 `https://api.stripe.com./`처럼 끝점(`.`)을 붙이면 검색 확장을 건너뜁니다. 다만 Host/SNI에 끝점이 따라 붙어 인증서·가상 호스트가 거절하는 서버가 있으니 시험해 보고 씁니다.
- **NodeLocal DNSCache**: 각 노드에서 `169.254.20.10`(링크-로컬, 기본값)에 캐시 에이전트를 띄워 파드가 노드의 캐시로 바로 가게 합니다. ClusterIP DNAT·conntrack을 줄이고, 도입 차트는 대개 `ndots: 3`을 주입합니다.

### 6.2 Negative Caching과 TTL 불일치

RFC 2308에 따라 NXDOMAIN·NODATA 같은 부정 응답도 캐시됩니다. CoreDNS `cache` 플러그인의 기본값은 **정상 응답 최대 3600초, 부정 응답(denial) 최대 1800초, 최소 5초**입니다.

```corefile
. {
    cache 300 {
        denial 9984 60 5     # 부정 응답은 최대 60초만
        serve_stale 1h
        servfail 5s
    }
    forward . /etc/resolv.conf
}
```

- `cache 300`은 상한이고 최소값이 아닙니다. **TTL을 늘리지 않습니다**. 업스트림이 30초 TTL로 준 레코드는 `cache 600`에서도 30초만 캐시됩니다. 반대로 `MINTTL`(기본 5)은 짧은 TTL을 최소 5초까지 늘립니다.
- `servfail`은 기본 5초 캐시되고(최대 5분, 0이면 끔), `serve_stale`은 업스트림 장애 시 만료된 항목을 기본 1시간까지 내줍니다. 장애에는 좋지만 페일오버 중 구 주소를 계속 주는 원인이 됩니다.
- `keepttl`은 남은 TTL을 줄이지 않고 원래 TTL을 그대로 내보내는 옵션인데, CoreDNS가 권한 서버가 아닌 캐시 용도에서는 문서가 권하지 않습니다. 다운스트림 캐시가 낡은 답을 오래 들고 있게 됩니다.

여기서 자주 오해하는 점을 정리합니다. **CoreDNS 캐시 상한이 상위 권한 서버 TTL보다 커도 CoreDNS가 TTL을 늘려 캐시하지는 않습니다**. 레코드 TTL이 60초면 60초 캐시입니다. 페일오버·블루그린 전환 후 구 주소가 오래 남는 진짜 원인은 따로 있습니다.

1. `keepttl`, `serve_stale` 같은 CoreDNS 옵션.
2. **클라이언트 캐시**: JVM `InetAddress` 캐시는 기본 30초(성공), 실패는 10초입니다. `networkaddress.cache.ttl`을 `-1`로 둔 이미지도 있습니다. 커넥션 풀이 오래 살아 있으면 DNS TTL과 무관하게 구 IP로 계속 붙습니다.
3. 관리형 DNS·프록시·CDN의 캐시와, 레코드에 설정한 TTL 자체.

그래서 권한 레코드의 TTL은 원하는 페일오버 시간(예: 30~60초)으로 두고, 클라이언트가 다시 조회하도록 `networkaddress.cache.ttl`과 풀 유휴 시간을 맞춥니다. [Kubernetes Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/)의 `startupProbe`·`readinessProbe` 실패 문구에 `no such host`가 보이면 DNS가 먼저 의심 대상입니다.

**신규 레코드와 NXDOMAIN 캐시**도 같은 뿌리입니다. 와일드카드 `*.apps.example.com` DNS를 만들기 전에 새 파드가 먼저 떠서 startup probe가 `no such host`를 받으면, CoreDNS는 그 NXDOMAIN을 최대 1800초 캐시했습니다. DNS 레코드를 만든 뒤에는 새 파드가 정상인데도, 기존 파드나 노드 캐시가 그 NXDOMAIN을 들고 있어 실패하는 일이 생깁니다.

- 레코드를 **먼저** 만들고 워크로드를 띄웁니다. GitOps라면 DNS 리소스를 파드보다 앞선 sync wave에 둡니다.
- 자주 바뀌는 영역은 `denial` TTL을 60초 이하로 낮추거나 `disable denial <zone>`으로 부정 캐시를 끕니다.
- 블루그린·카나리처럼 리비전마다 이름이 바뀌는 배포는 이름을 새로 만들어 NXDOMAIN 캐시와 충돌하지 않게 합니다(예: [Kubernetes HPA·KEDA·Karpenter](/posts/k8s-autoscaling-hpa-keda-karpenter-design/)로 늘어나는 파드도 마찬가지).
- probe의 `failureThreshold`·`periodSeconds`가 DNS 전파 지연을 흡수하게 하고, DNS 실패를 "서비스 비정상"과 구분해 알림합니다.

### 6.3 ECH(Encrypted Client Hello) 함정

TLS 1.3은 핸드셰이크 대부분을 암호화하지만, **SNI는 평문**입니다. ECH는 RFC 9849(TLS Encrypted Client Hello)로 SNI와 ALPN 같은 민감한 필드를 암호화하는 확장입니다.

- 구조: 클라이언트는 실제 호스트 이름이 든 `ClientHelloInner`를 HPKE로 암호화해 `ClientHelloOuter` 안에 넣습니다. `ClientHelloOuter`의 SNI는 공개 이름(`publicName`)이고, 확장 타입 **`0xfe0d`**(`encrypted_client_hello`)가 평문으로 보입니다.
- 설정 배포: 서버는 `HTTPS` DNS 레코드(RFC 9460, 타입 65)의 `ech` SvcParameter로 ECHConfigList를 광고합니다. 클라이언트는 HTTPS 레코드·DoH/DoT/DoQ 같은 암호화 DNS로 이 설정을 받습니다. DNS를 평문으로 조회하면 공격자·감시자는 어차피 호스트 이름을 보므로, ECH는 암호화 DNS와 함께 써야 의미가 있습니다.
- 거절 처리: 서버가 ECH를 복호화하지 못하면 `ClientHelloOuter`로 핸드셰이크를 마칩니다(ECH 거절). 클라이언트는 갱신된 설정으로 다시 시도합니다.
- 익명성 집합: ECH는 같은 `publicName`·같은 IP·같은 TLS 설정을 공유하는 서버들 사이에서 대상을 숨깁니다. 목적지 IP는 숨기지 못합니다.

실무에서 부딪히는 문제는 "기능이 안 켜진다"보다 **중간 장비가 ECH를 보고 연결을 끊는 것**입니다. TCP/443 DPI 미들박스가 ClientHello에 `0xfe0d` 확장이 보이거나 outer SNI가 정책에 없으면 TCP RST를 주입하거나 TLS 경고를 내는 사례가 있습니다. QUIC/HTTP3는 ClientHello가 QUIC Initial 패킷 안에 들어가 UDP/443으로 가서 이런 미들박스를 우회하는 경우가 많습니다(QUIC Initial은 키가 연결 ID에서 파생되어 DPI도 파싱할 수 있지만, TCP용 DPI는 보통 UDP를 보지 않습니다).

진단 순서는 이렇습니다.

1. `HTTPS` 레코드와 `ech=` 값이 있는지 확인합니다. 없으면 서버가 ECH를 광고하지 않는 것입니다.
2. 클라이언트가 암호화 DNS(DoH 등)를 쓰는지, TLS 1.3을 협상하는지 확인합니다. ECH는 TLS 1.3 전용입니다.
3. TCP/443에서는 **ClientHello 직후 연결이 리셋**되는데 UDP/443(HTTP/3)에서는 되는지 비교합니다. 그렇다면 경로의 DPI·방화벽이 ECH를 막는 것입니다.
4. 차단 환경의 정책을 정합니다. ECH를 포기하고 SNI를 노출할지, HTTP/3를 우선할지, 사용자에게 네트워크 변경을 안내할지는 서비스 결정입니다. 클라이언트는 ECH 거절 시 ECH 없이 재시도하므로, 아예 RST가 오면 재시도 자체가 안 됩니다.
5. 서버 쪽에서는 `publicName` 인증서가 유효한지, ECHConfig의 `config_id`·키 회전 주기와 HTTPS 레코드 TTL이 맞는지 확인합니다. 키를 바꾸면서 DNS TTL이 길면 클라이언트가 낡은 설정으로 실패합니다.

### 6.4 진단 흐름

```mermaid
flowchart TD
  START["서비스 호출 실패"] --> Q1{"DNS 조회 실패?<br/>no such host"}
  Q1 -- "예" --> Q2{"외부 도메인인데<br/>검색 확장 조회가 보이나?"}
  Q2 -- "예" --> R1["dnsConfig ndots:2<br/>또는 FQDN 끝점 '.'"]
  Q2 -- "아니요" --> Q3{"신규 레코드인데<br/>NXDOMAIN이 캐시됐나?"}
  Q3 -- "예" --> R2["denial TTL 축소<br/>레코드 선생성·probe 여유"]
  Q3 -- "아니요" --> R3["CoreDNS forward·플러그인<br/>servfail 5초 캐시 확인"]
  Q1 -- "아니요" --> Q4{"TCP 443이<br/>ClientHello 직후 리셋?"}
  Q4 -- "예" --> Q5{"ClientHello에<br/>ECH 0xfe0d 확장이 있나?"}
  Q5 -- "예" --> R4["ECH 미들박스 차단<br/>HTTP/3 UDP 443과 비교"]
  Q5 -- "아니요" --> R5["SNI·인증서<br/>방화벽 정책 확인"]
  Q4 -- "아니요" --> R6["TLS 핸드셰이크 로그<br/>체인·알림·신뢰 번들 확인"]
```

### 6.5 도입·운영 체크리스트

**인증서 수명·ACME**

- [ ] 갱신 주기에서 60·80·83일 하드코딩을 없앴고, ARI 또는 수명의 약 2/3(`renewBeforePercentage: 33`)로 갱신한다.
- [ ] `spec.acme.profile`로 `tlsserver`·`shortlived` 중 무엇을 쓸지 정하고, Let's Encrypt 디렉터리의 `meta.profiles`와 대조했다.
- [ ] 2027-02-10(64일)·2027-03-15(100일)·2028-02-16(45일) 전환 캘린더를 모니터링·runbook에 넣었다.
- [ ] OCSP stapling·OCSP Must-Staple에 기대는 설정을 정리했고, CRL·짧은 수명 체계로 바꿨다.
- [ ] `notAfter`·갱신 시각 기준 알림과 갱신 실패 알림이 있다. 6일 인증서라면 갱신 실패가 곧 장애다.

**cert-manager**

- [ ] v1.20.5·v1.21.4·v1.22.0 중 하나이고, 1.21.0·1.19.0 같은 `.0` 버전을 그대로 쓰지 않는다.
- [ ] `cert-manager-edit`를 쓰는 네임스페이스 사용자와 Challenge/Order를 직접 만드는 도구를 점검했다(`GHSA-8rvj-mm4h-c258`).
- [ ] trust-manager와 `useDefaultCAs` 번들이 eMudhra 패치(v0.26.0 이상)를 반영했다.
- [ ] v1.22 업그레이드 전 ECDSA `size`·`spec.usages`·`literalSubject`·고정 solver 이미지·제거된 Helm 값을 점검했다.
- [ ] `path` → `action` 메트릭 레이블 변경을 대시보드·알림에 반영했다.
- [ ] `Ready`·`renewalTime`·`notAfter`·`status.acme.ari.lastError`를 본다.

**TLS 1.3·mTLS·CA 회전**

- [ ] TLS 1.3 하한과 ALPN(`h2`), TLS 1.2용 `ssl_ciphers`를 분리해 설정했다.
- [ ] 서버 인증서는 `server auth`, 클라이언트 인증서는 `client auth`·`digital signature`, SAN URI를 신원으로 쓴다.
- [ ] `optional`/`PERMISSIVE` → `on`/`STRICT` 전환 전에 비-mTLS 호출을 0으로 만들었다.
- [ ] 루트 CA 4단계(이중 번들 → 중간 CA 전환 → leaf 최대 수명 대기·구 체인 0 확인 → 구 루트 제거)와 롤백 번들을 준비했다.
- [ ] NGINX·Envoy·Spring Boot가 새 인증서·CRL을 실제로 읽는 경로(리로더·SDS·`watched_directory`·`reload-on-update`)를 확인했다.

**Spring Boot·DNS·ECH**

- [ ] `spring.ssl.bundle.pem.<name>.reload-on-update=true`, `quiet-period`를 설정하고 Tomcat/Netty가 새 인증서를 쓰는 것을 `openssl s_client`로 확인했다.
- [ ] 아웃바운드 `SSLContext` 캐시·장기 커넥션 풀·Kafka/Redis 클라이언트가 CA 회전을 반영하도록 롤아웃·재생성 절차가 있다.
- [ ] 외부 호출이 많은 파드에 `dnsConfig ndots` 조정 또는 FQDN·NodeLocal DNSCache를 적용했다.
- [ ] CoreDNS `denial` TTL·`serve_stale`·`keepttl` 설정과 JVM DNS 캐시(30초/10초)를 확인했다.
- [ ] ECH를 쓴다면 HTTPS 레코드·암호화 DNS·TLS 1.3·`publicName`·키 회전과 미들박스 차단 시 정책을 정했다.

TLS 운영의 방향은 분명합니다. 인증서는 짧아지고, 사람이 만지는 일은 줄고, 자동화가 끊기면 장애까지의 시간도 짧아집니다. cert-manager와 Let's Encrypt 프로필로 **발급과 갱신**을 자동화하고, TLS 1.3·SAN URI·단계적 mTLS로 **신원과 인가**를 분리하고, `reload-on-update`·SDS·리로더로 **전달**을 끊기지 않게 하고, DNS(`ndots:5`·negative caching)와 ECH 경로까지 점검하면 45일에서 47일로 가는 시기를 큰 변경 없이 지나갈 수 있습니다.
