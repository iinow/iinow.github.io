---
layout: post
title: "소프트웨어 공급망 보안 실무 설계 — SBOM, Cosign v3, SLSA 1.2, Kyverno 검증까지"
summary: "CycloneDX 1.7·SPDX 3.0.1 SBOM과 크로스 스캐너 사각지대, Cosign v3.1.7 번들 서명과 SLSA v1.2 Source Track, GitHub Attestations, Kyverno 1.20 입구 검증까지 공급망 파이프라인을 설계한다."
image: /img/og/supply-chain-security-sbom-cosign-slsa-design.png
image_alt: "소프트웨어 공급망 보안 실무 설계 — SBOM, Cosign v3, SLSA 1.2, Kyverno 검증까지"
category: 개발
lang: ko
ref: supply-chain-security-sbom-cosign-slsa-design
---

<dl class="facts">
  <div><dt>cosign</dt><dd>3.1.7</dd></div>
  <div><dt>SBOM</dt><dd class="long">CycloneDX 1.7</dd></div>
  <div><dt>SLSA</dt><dd>v1.2</dd></div>
  <div><dt>정책 엔진</dt><dd class="long">Kyverno 1.20</dd></div>
</dl>

공급망 보안은 "이미지에 서명한다" 한 줄로 끝나지 않습니다. 서명할 이미지를 만든 소스가 맞는지, 이미지 안에 어떤 패키지가 들었는지, 그 패키지에 알려진 취약점이 있는지, 서명을 만든 워크플로가 우리가 신뢰하는 그 워크플로인지, 그리고 그 모든 것을 클러스터가 **실제로 확인하고 들여보내는지**가 한 줄로 이어져야 합니다. 어느 한 칸이 비면 나머지 칸은 "확인한 척"만 하게 됩니다. SBOM만 뽑고 스캐너를 바꿔 끼우면 OS 취약점 대부분이 조용히 사라지고, 서명만 붙이고 검증 정책이 없으면 서명 없는 이미지도 그대로 뜹니다.

이 글의 기준 버전은 **CycloneDX 1.7**(2025-10-21, ECMA-424 2판 2025-12-10), **SPDX 3.0.1**, **Trivy 0.78.0**(2026-12-14) / **Syft 1.58.0**(2026-12-16) / **Grype 0.124.0**(2026-12-17), **Cosign 3.1.7**(2026-12-17), **SLSA v1.2**(2025-11-24 Approved), GitHub **actions/attest@v4**, **Kyverno 1.20.0**(2026-11-11), **Sigstore Policy Controller 0.15.1**(2026-03-26)입니다. 이 중 최근 한 달 사이에 바뀐 것이 많아서 — Trivy의 SPDX 3.0 출력, Cosign의 검증 플래그 의미 변경, Kyverno 1.20의 legacy `ClusterPolicy` 제거 — 2025년에 쓴 튜토리얼을 그대로 따라 하면 명령이 실행되지 않거나 엉뚱하게 통과합니다.

이 글은 1장에서 위협 모델과 전체 파이프라인을 그리고, 2장 SBOM 표준과 크로스 스캐너 사각지대, 3장 Sigstore·Cosign v3 번들 서명, 4장 SLSA v1.2와 GitHub Artifact Attestations, 5장 Kubernetes 입구 검증(Kyverno·Policy Controller)의 함정, 6장 엔드투엔드 워크플로와 체크리스트 순서로 이어 갑니다. CI 워크플로 보안은 [GitHub Actions CI/CD 보안 최적화](/posts/github-actions-cicd-security-optimization/), 이미지 크기·레이어는 [Spring Boot 도커 이미지 최적화](/posts/spring-boot-docker-image-optimization/), 배포는 [GitOps와 Argo CD](/posts/gitops-argocd-production-design/), 파드 격리는 [Cilium 네트워크 정책](/posts/kubernetes-networkpolicy-cilium-ebpf-design/), 서명 신뢰의 뿌리가 되는 TLS는 [TLS 1.3·mTLS와 cert-manager](/posts/tls-mtls-cert-manager-production-design/)에 따로 정리해 두었습니다.

1. 위협 모델과 파이프라인 전체 그림 — 다섯 조각, 기준 버전, 무엇을 증명하고 무엇을 증명하지 않는가
2. SBOM 표준과 크로스 스캐너 사각지대 — CycloneDX 1.7 vs SPDX 3.0.1, Trivy 0.77·0.78 변화, 도구 혼합 스캔 누락 실측, VEX로 오탐 분리
3. Sigstore와 Cosign v3 — protobuf 번들 기본값, keyless vs KMS, v3.1.7 검증 임계치 플래그, legacy 번들 우회 취약점
4. SLSA v1.2와 GitHub Artifact Attestations — Build Track L0~L3, Source Track L1~L4, `actions/attest@v4`, `gh attestation verify`
5. Kubernetes 입구 검증 — Kyverno 1.20 `ImageValidatingPolicy`, Policy Controller 0.15.1의 정적 키 한계, Referrers API 없는 레지스트리 함정
6. 엔드투엔드 파이프라인과 운영 — 전체 워크플로, digest 고정, 단계별 도입, 증상별 대응, 체크리스트 12항목

## 1. 위협 모델과 파이프라인 전체 그림

### 1.1 무엇을 막으려는가

공급망 공격은 "우리 코드가 아닌 곳"에서 들어옵니다. 실무에서 자주 보는 다섯 가지로 추리면 이렇습니다.

- **의존성·베이스 이미지 변조**: 공개 패키지나 베이스 이미지의 태그가 같은데 내용이 바뀌는 경우. 태그는 가변이라 `nginx:1.25.0`이 어느 날 다른 digest를 가리킬 수 있습니다.
- **빌드 환경 오염**: CI 러너에서 도는 스크립트·플러그인이 빌드 산출물을 몰래 바꾸는 경우. PR 제목 하나가 셸 명령이 되는 pwn request도 여기에 듭니다.
- **신원 위조**: 다른 워크플로·다른 저장소·공격자의 키로 서명한 이미지를 "우리 것이 맞다"고 받아들이는 경우.
- **누락**: 스캔을 돌렸는데 도구 조합 때문에 취약점 대부분이 빠지는 경우. 가장 조용하고 가장 흔합니다.
- **배포 후 변조**: 레지스트리에 푸시된 뒤 digest가 아닌 태그로 배포되어 다른 이미지가 뜨는 경우.

이 다섯에 대응하는 수단이 SBOM, 취약점 스캔·VEX, 빌드 출처(provenance), 서명, 입구 정책입니다. 각각이 증명하는 것은 다릅니다.

### 1.2 다섯 조각 — 무엇을 증명하고 무엇을 증명하지 않는가

| 조각 | 대표 도구 | 증명하는 것 | 증명하지 **않는** 것 |
|---|---|---|---|
| SBOM | Syft 1.58.0, Trivy 0.78.0 | 이미지 안에 무엇이 들었는가(컴포넌트·버전·라이선스) | 취약한지, 안전한지 |
| 취약점 스캔 + VEX | Grype 0.124.0, Trivy, OpenVEX | 알려진 CVE와의 매칭, 해당 없음 판단 | 아직 알려지지 않은 취약점 |
| 빌드 출처 | SLSA v1.2, `actions/attest@v4` | 어느 저장소·워크플로·커밋이 어떤 플랫폼에서 빌드했는가 | 코드 품질, 무취약점 |
| 서명 | Cosign 3.1.7, Sigstore | 이 digest를 누가(어느 신원이) 서명했는가 | 서명자가 선의인지 |
| 입구 정책 | Kyverno 1.20, Policy Controller 0.15.1 | 위 조건을 만족하지 않는 이미지를 **막는지** | 정책이 모든 경로에 걸리는지(그건 네트워크 정책 등 다른 층) |

표의 마지막 두 열이 이 글의 핵심입니다. 흔한 오해가 "provenance(빌드 영수증)가 있으니 안전하다"인데, GitHub 문서도 명시하듯 provenance는 **출처(origin) 증명이지 코드 품질이나 무취약점 증명이 아닙니다.** 빌드 출처는 "이 이미지가 우리가 지정한 워크플로에서 나왔는지"를 확인해 주고, 취약점은 별개로 스캔해야 하며, 서명은 "그 출처의 결과물을 어느 신원이 승인했는지"를 묶어 줍니다.

### 1.3 기준 버전과 최근 변화

| 부품 | 기준 버전 | 날짜 | 이 글에서 중요한 변화 |
|---|---|---|---|
| CycloneDX | 1.7 / ECMA-424 2판 | 2025-10-21 / 2025-12-10 | CBOM·citations·TLP·특허·외부 컴포넌트 |
| SPDX | 3.0.1 | 2024-12-17 | JSON-LD `@graph`, 프로필, Security Profile |
| Trivy | 0.78.0 | 2026-12-14 | 0.71.0부터 CycloneDX 1.7, 0.77.0 다중 다이제스트·암호 자산 검사 |
| Syft / Grype | 1.58.0 / 0.124.0 | 2026-12-16 / 2026-12-17 | Grype 0.124.0 아키텍처 인식·검색 규칙 |
| Cosign | 3.1.7 | 2026-12-17 | P-384, `--rekor-threshold`·`--timestamp-threshold` |
| SLSA | v1.2 | 2025-11-24 | Source Track 추가(L1~L4) |
| actions/attest | v4 | — | 3가지 모드(provenance·SBOM·custom) |
| Kyverno | 1.20.0 | 2026-11-11 | legacy `ClusterPolicy` 제거, CEL 정책만 |
| Policy Controller | 0.15.1 | 2026-03-26 | cosign v3 의존성, 정적 키 번들 한계 유지 |

Trivy는 0.78.0이 최신 안정판이고, 0.78.1이나 0.79.0은 2026-12-26 기준 아직 나오지 않았습니다. 아래에서 다루는 `spdx3-json` 출력과 SPDX 3.0 취약점 기록은 main에 병합된 뒤라 다음 릴리스부터 들어갑니다.

### 1.4 한 줄로 이어지는 파이프라인

```mermaid
flowchart TB
  A["GitHub Actions 워크플로<br/>reusable workflow"] --> B["이미지 빌드<br/>digest 생성"]
  B --> C["SBOM 생성<br/>Syft 또는 Trivy"]
  C --> D["취약점 스캔 + VEX<br/>같은 생태계 짝으로"]
  D --> E["provenance attest<br/>actions/attest@v4"]
  E --> F["Cosign 서명·attest<br/>protobuf bundle"]
  F --> G["OCI Registry<br/>digest 고정 · Referrers"]
  G --> H["Kyverno IVPol<br/>신원·attestation 검증"]
  H --> I["Pod 실행<br/>digest 이미지"]
```

왼쪽 위에서 오른쪽 아래로 흐르지만 실패 지점은 두 군데입니다. 하나는 3~4단계 사이 — SBOM 생성기와 스캐너가 다른 생태계면 OS 취약점이 사라집니다. 다른 하나는 7~8단계 사이 — 레지스트리에 서명이 보이지 않거나 정책이 정적 키 번들을 이해하지 못하면, 서명은 멀쩡한데 admission이 거부하거나(과잉 차단) 정책이 우회됩니다(과소 차단).

### 1.5 신뢰의 출발점은 digest

태그는 사람이 읽기 위한 별명이고, digest(`sha256:...`)가 내용의 신원입니다. 파이프라인의 모든 단계 — attest의 subject, 서명 대상, Kyverno의 매칭 키, 배포 매니페스트 — 를 **digest 기준**으로 맞춥니다. Kyverno `ImageValidatingPolicy`의 `validationConfigurations.mutateDigest: true`(기본값)는 태그 참조 파드를 digest로 바꿔 주지만, 그것만 믿지 말고 Helm values·Kustomize image digest도 빌드 산출 digest로 고정합니다. [Kubernetes Probe와 리소스 설계](/posts/k8s-probes-and-resources-design/)처럼 배포 매니페스트 자체를 코드로 다루는 습관이 여기서 도움이 됩니다.

## 2. SBOM 표준과 크로스 스캐너 사각지대

### 2.1 CycloneDX 1.7과 SPDX 3.0.1

두 표준 모두 "이미지 안의 컴포넌트 목록"을 적는 형식이지만 설계 철학이 다릅니다. CycloneDX는 보안(BOM) 중심으로 빠르게 진화했고, SPDX는 라이선스·컴플라이언스에서 출발해 3.x에서 프로필 구조로 확장했습니다.

| 항목 | CycloneDX 1.7 | SPDX 3.0.1 |
|---|---|---|
| 표준화 | OWASP → Ecma TC54, **ECMA-424 2판**(2025-12-10) | Linux Foundation, ISO/OMG 제출 |
| 직렬화 | JSON·XML·Protobuf | JSON-LD(`@context`+평면 `@graph`), JSON, Turtle 등 |
| 문서 구조 | `metadata`·`components`·`dependencies`·`vulnerabilities`·`compositions` | 노드 + 관계 그래프(패키지·파일·관계·주석이 모두 `@graph` 원소) |
| 보안 표현 | `vulnerabilities`(VEX 포함), CBOM, ML BOM | **Security Profile**: `security_Vulnerability`, CVSS v2/v3/v4·EPSS·KEV·SSVC·VEX assessment 관계 |
| 1.x/3.x 신규 | citations, TLP, 특허, 외부 컴포넌트, 라이선스 상세 | 프로필(Core·Software·Security·Licensing·Build·AI·Dataset·Lite·Extension) |
| 도구 생태계 | Syft·Trivy·Grype·Dependency-Track·Cosign attest(`cyclonedx`) | Trivy(`spdx`·`spdx-json`=2.3, `spdx3-json`=3.0 실험), 대기업·규제 보고 |

실무 판단은 단순합니다. **소비자가 요구하는 형식이 있으면 그것을 내고, 없으면 생성기·스캐너·attest가 가장 매끄럽게 연결되는 CycloneDX 1.7을 기본으로** 합니다. Trivy는 `--format spdx`·`spdx-json`을 여전히 SPDX 2.3으로 출력하고, SPDX 3.0은 2026-12-21 병합된 PR `#11846`부터 `spdx3-json`이라는 새 실험적 형식으로만 나옵니다. SPDX 3.1은 `3.1-rc1` 태그가 있는 단계라 3.0.1이 기준입니다.

SPDX 3.0의 Security Profile은 CVSS·EPSS·KEV·SSVC·VEX를 각각 관계 클래스로 표현합니다. 예를 들어 CVE는 `security_Vulnerability` 원소가 되고, `security_CvssV3VulnAssessmentRelationship`이 점수·등급·벡터를, `security_VexNotAffectedVulnAssessmentRelationship`이 "영향 없음"을 `justificationType`이나 `impactStatement`로 담습니다. 숫자 필드는 JSON 문자열로 직렬화되고(예: `"score": "9.8"`), 속성 이름에 `security_` 접두사가 붙는 점이 소비자 구현에서 자주 걸립니다.

### 2.2 Trivy 0.77.0·0.78.0에서 바뀐 것

Trivy 0.71.0(2026-06-01)이 CycloneDX 1.7 읽기·쓰기를 넣었고, 0.77.0(2026-12-01)과 0.78.0(2026-12-14)은 다음을 더했습니다.

- **다중 패키지 다이제스트**: 한 패키지에 여러 해시와 그 출처를 기록합니다(`rpm-sigmd5`, `dpkg-available-sha256`, `file-content` 등). JSON 보고서에 `Digests` 필드가 생겼고, 기존 `Digest`는 0.77.0에서 유지되지만 최소 2027-06-01 이후 제거 예정입니다. CycloneDX에서는 `aquasecurity:trivy:SourcedDigest` 속성으로 나갑니다. Trivy JSON을 파싱하는 소비자는 `Digests`로 옮겨야 합니다.
- **암호 자산 검사(실험적)**: SHA-1 서명 인증서(`CRYPTO-0001`), 2048비트 미만 RSA(`CRYPTO-0002`), P-192 같은 약한 곡선(`CRYPTO-0003`), 만료 인증서(`CRYPTO-0004`), 추측 가능한 작은 EC 개인키(`CRYPTO-0005`). CycloneDX 출력에는 CBOM으로만 들어가고, `.trivyignore.yaml`로 규칙 ID를 억제합니다.
- **0.78.0**: Amazon Linux 2027 식별, ML-KEM·SLH-DSA 키·서명 알고리즘 서술, Terraform 루트 모듈 기준 경로 해석, Python `uv` 다중 버전 잠금 해석 등 버그 수정.
- **SPDX 3.0(실험적, 다음 릴리스 예정)**: `#11846`(2026-12-21 병합)이 `spdx3-json` 출력과 `trivy sbom`의 SPDX 3.0.0/3.0.1 읽기를 넣었고, `#11892`(2026-12-25 병합)가 `--scanners vuln`일 때 Security Profile로 취약점(`security_Vulnerability`, CVSS assessment, affected/underInvestigation VEX)을 기록합니다. `#11887`은 SPDX 3.0 attestation 읽기, `#11989`는 재스캔 시 취약점–컴포넌트 연결 수정입니다. 0.78.0(2026-12-14)에는 아직 없으므로 `--format spdx3-json`은 지금 main 기준 빌드나 다음 릴리스에서 동작합니다.

### 2.3 가장 조용한 함정 — SBOM 생성기와 스캐너를 섞으면 OS 취약점이 사라진다

SBOM을 Syft로 뽑고 취약점은 `trivy sbom`으로 스캔하거나, Trivy로 뽑고 Grype로 스캔하는 조합은 둘 다 "CycloneDX 1.7 JSON을 읽었다"고 성공을 보고하지만 **OS 패키지 취약점 대부분을 건너뜁니다.** 2026-12-06 공개된 한 실측이 `nginx:1.25.0`(Debian 11.7, linux/amd64) 이미지로 이 차이를 수치로 보여 줬습니다(trivy 0.77.0, syft 1.57.2, grype 0.122.1 기준).

| 스캔 경로 | 총 발견 | 고유 CVE | `libssl1.1` 발견 | 비고 |
|---|---:|---:|---:|---|
| `trivy image nginx:1.25.0` (직접) | 1,028 | 610 | 61 | 기준선 |
| `trivy sbom` (Trivy가 뽑은 SBOM) | 1,028 | 610 | 61 | `aquasecurity:trivy:SrcName=openssl` 유지 |
| `trivy sbom` (Syft가 뽑은 SBOM) | 255 | 255 | 0 | **75.2% 누락** |
| `grype sbom:` (Syft가 뽑은 SBOM) | 659 | 413 | 32 | `upstream=openssl` PURL qualifier |
| `grype sbom:` (Trivy가 뽑은 SBOM) | 140 | 140 | 0 | **78.8% 누락** |

원인은 Debian·Ubuntu 자문이 **소스 패키지 이름**(`openssl`)으로 매칭된다는 점입니다. 이미지 안에서 보이는 것은 바이너리 패키지(`libssl1.1`)이고, 이를 소스 패키지에 연결하는 메타데이터를 도구마다 다른 자리에 씁니다.

- Trivy는 CycloneDX 컴포넌트 `properties`에 `aquasecurity:trivy:SrcName=openssl`·`SrcVersion`을 적고, `trivy sbom`은 이 속성만 소스 패키지명으로 읽습니다.
- Syft는 PURL qualifier `upstream=openssl`과 `syft:metadata:source`에 적습니다.
- 즉 `trivy sbom`은 Syft SBOM의 `upstream=`을 소스 패키지로 매핑하지 않아 `libssl1.1`을 61건에서 0건으로 떨어뜨리고, Grype는 Trivy SBOM에 `upstream=`이 없어 32건을 0건으로 떨어뜨립니다.

이 문제는 2024년부터 Trivy 토론 `#7850`에 알려져 있었고, Alpine만의 문제가 아니라 Debian 계열 전반(22개 공개 이미지 중 14개에서 유의미한 손실)에 걸칩니다. 규칙은 하나입니다. **OS 패키지가 스코프에 들어가면 SBOM 생성기와 취약점 스캐너를 같은 생태계로 짝을 맞춥니다.** Syft ↔ Grype, Trivy image ↔ `trivy sbom`.

```mermaid
flowchart TB
  S["이미지 스캔 시작"] --> G{"SBOM 생성기"}
  G -->|"Syft"| T1{"취약점 스캐너"}
  G -->|"Trivy"| T2{"취약점 스캐너"}
  T1 -->|"Grype"| OK1["정상 매칭<br/>upstream= PURL qualifier"]
  T1 -->|"trivy sbom"| BAD1["OS 소스 패키지 누락<br/>nginx 예 75.2% 누락"]
  T2 -->|"trivy sbom"| OK2["정상 매칭<br/>SrcName 속성 유지"]
  T2 -->|"Grype"| BAD2["OS 소스 패키지 누락<br/>nginx 예 78.8% 누락"]
```

언어 패키지(npm·Maven·Go)만 보는 SBOM에서는 세 스캐너가 대체로 같은 결론을 냅니다. 문제는 컨테이너 이미지처럼 OS 패키지가 섞인 대상입니다. 그래서 컨테이너 스캔은 한 도구 생태계로 끝까지 가고, 언어 의존성은 빌드 플러그인(예: Gradle CycloneDX 플러그인, `cyclonedx-npm`)으로 따로 뽑아 **합치거나** 최소한 어느 쪽이 어떤 범위를 담는지 기록합니다.

### 2.4 SPDX로 뽑으면 OS 자체가 사라지는 함정

CycloneDX 조합도 조심해야 하지만 SPDX는 더합니다. Syft가 뽑은 SPDX-JSON을 `trivy sbom`으로 스캔하면 Trivy가 OS 패밀리를 `none`으로 판정하고 OS 패키지 분석을 통째로 건너뛰어 **취약점 0건**을 보고합니다(Trivy 토론 `#11140`, 2026-08). 같은 tar에서 Syft CycloneDX는 137건, Syft SPDX는 1개 패키지만 인식하고 0건이었습니다. `debian:bookworm-slim`도 마찬가지로 89개 패키지 대신 0건이 나왔습니다.

이유는 Trivy가 SPDX에서 OS를 `SPDXRef-OperatingSystem-` 접두사로만 찾기 때문입니다. Trivy가 직접 쓴 SPDX에는 그 항목이 있지만 Syft는 운영체제를 SPDX에 적지 않아, 배포판 정보가 PURL qualifier(`distro=debian-12`)에만 남습니다. CycloneDX에는 `"type": "operating-system"` 컴포넌트가 있어 읽히지만 SPDX에는 없습니다. 응급 처치로 `trivy sbom --distro debian/12`처럼 배포판을 수동 지정하면 OS 패키지가 돌아오지만, 소스 패키지 매핑은 여전히 잃으므로 **Trivy로 스캔할 SBOM은 CycloneDX로** 뽑는 것이 정석입니다.

### 2.5 같은 생태계 짝으로 명령 정리

```bash
# 짝 A — Syft로 뽑고 Grype로 스캔 (OS·언어 모두)
syft scan "registry:ghcr.io/acme/orders@${DIGEST}" -o cyclonedx-json=sbom.cdx.json
grype "sbom:sbom.cdx.json" --fail-on high --only-fixed -o sarif=grype.sarif

# 짝 B — Trivy로 뽑고 Trivy로 스캔 (OS·언어 모두, 직접 스캔과 같은 결과)
trivy image --format cyclonedx --output sbom.cdx.json "ghcr.io/acme/orders@${DIGEST}"
trivy sbom --severity HIGH,CRITICAL --exit-code 1 sbom.cdx.json
```

`syft scan`의 `registry:`·`sbom:` 접두사와 Trivy의 `--exit-code 1`은 CI에서 종료 코드로 게이트를 걸기 위한 것입니다. Grype는 기본적으로 `--fail-on`에 걸리면 종료 코드 2로 끝납니다. SBOM 파일은 이미지와 같은 run의 산출물로 남기고, `actions/attest`(4장)나 `cosign attest`(3장)로 이미지 digest에 묶습니다.

### 2.6 오탐은 억제 목록이 아니라 VEX로 분리한다

스캔 결과는 0건이 되지 않습니다. 베이스 이미지에서 올라온 CVE가 수백 건인데 그중 상당수는 "코드 경로에 닿지 않음", "해당 컴포넌트가 이미지에 없음" 같은 오탐입니다. `.trivyignore`로 CVE 번호만 지우면 **왜** 지웠는지가 사라지고 다음 사람이 다시 들여보게 됩니다. VEX(Vulnerability Exploitability eXchange)는 취약점별 판단을 문서로 남기는 형식입니다.

OpenVEX 예시는 이렇습니다.

```json
{
  "@context": "https://openvex.dev/ns/v0.2.0",
  "author": "security@acme.example",
  "timestamp": "2026-12-26T09:00:00Z",
  "version": 1,
  "statements": [
    {
      "vulnerability": { "name": "CVE-2025-00000" },
      "products": [
        {
          "@id": "pkg:oci/orders@sha256:1111...?repository_url=ghcr.io/acme/orders",
          "subcomponents": [{ "@id": "pkg:deb/debian/libxml2" }]
        }
      ],
      "status": "not_affected",
      "justification": "vulnerable_code_not_in_execute_path",
      "impact_statement": "libxml2의 해당 함수는 XML 파싱 경로에서 호출되지 않음"
    }
  ]
}
```

- **status**: `not_affected`, `affected`, `fixed`, `under_investigation` 네 가지.
- **justification**: `component_not_present`, `vulnerable_code_not_present`, `vulnerable_code_not_in_execute_path`, `vulnerable_code_cannot_be_controlled_by_adversary`, `inline_mitigations_already_exist`. `not_affected`에는 justification이나 impact statement 중 하나가 반드시 있어야 합니다.
- **도구**: `vexctl create`로 생성하고, Trivy는 `--vex vex/`(파일·디렉터리)로 OpenVEX·CSAF·CycloneDX VEX를 모두 읽은 뒤 `not_affected`를 보고서에서 빼고 `--exit-code` 계산에서도 제외합니다. 무엇이 빠졌는지는 `--show-suppressed`로 확인합니다.
- **OCI 첨부(실험적)**: `cosign attest --predicate vex.json --type openvex <IMAGE>`로 이미지에 VEX attestation을 붙이면 `trivy image --vex oci`가 자동으로 찾아 씁니다. 다만 Trivy 공식 문서는 `--vex oci`가 attestation 서명을 **검증하지 않으므로** 이미지 저장소에 푸시 권한이 있는 사람이 억제 VEX를 붙일 수 있다고 경고합니다. 신뢰하는 레지스트리에서만 쓰고, 제품 purl이 Trivy가 생성한 purl과 정확히 같아야 적용됩니다.

VEX는 SBOM의 대체가 아니라 SBOM에 대한 판정 기록입니다. 판단 근거를 티켓 번호와 함께 남기고, 주기적으로 재검토합니다.

## 3. Sigstore와 Cosign v3 — 번들 포맷으로 옮겨 간 서명

### 3.1 Keyless와 키 기반 서명

| 방식 | 서명 재료 | 신원 확인 | 장점 | 단점 |
|---|---|---|---|---|
| Keyless | OIDC 토큰 → Fulcio 단기 인증서(약 10분) | 인증서 SAN과 `--certificate-identity`, `--certificate-oidc-issuer` | 회전·보관할 개인 키 없음, 워크플로 신원에 묶임 | Fulcio·Rekor 의존, 신원 문자열을 정확히 고정해야 함 |
| KMS | AWS·GCP·Azure KMS, HashiCorp Vault Transit | 공개 키(또는 KMS URI) | 인터넷 없이도 검증 가능, 자체 통제 | 키 회전·권한·감사 따로 관리 |
| 정적 PEM 키 | 파일·시크릿 | 공개 키 | 가장 단순 | 유출 시 치명적, 신원·워크플로 구분 불가 |

GitHub Actions에서 keyless로 서명하면 인증서의 subject는 **서명 스텝을 실제로 실행한 워크플로**(`job_workflow_ref`)입니다. 그래서 호출 워크플로가 아니라 재사용 워크플로의 경로로 신원이 정해지고, 나중에 이 점이 Kyverno 정책 설계(4.6절)와 맞물립니다.

### 3.2 Cosign v3의 기본값 세 가지

Cosign v3.0.0은 v2.6의 새 기능을 **기본으로** 켰습니다. 이 글 기준 최신은 v3.1.7입니다.

1. **protobuf 번들 포맷 기본**: 서명·인증서·투명성 로그 항목·타임스탬프를 한 오브젝트로 묶는 표준 Sigstore 번들(`application/vnd.dev.sigstore.bundle.v0.3+json`, v0.3)이 기본 출력·입력입니다. `--new-bundle-format`은 deprecated지만 여전히 끌 수 있습니다.
2. **TUF 서명 설정 기본**: 서명할 때 서비스 URL(Fulcio·Rekor·TSA)을 TUF의 public-good signing config에서 가져옵니다. 검증은 `--trusted-root`(또는 자동 TUF)로 신뢰 루트를 받습니다.
3. **OCI 1.1 Referrers 저장 기본**: 컨테이너 서명·attestation이 `.sig`·`.att` 태그가 아니라 **referring artifact**로 저장됩니다. `cosign tree`로 보면 subject digest 아래 referrer로 보입니다.

v3.1.7(2026-12-17)의 변화는 세 가지입니다. 앞선 Sigstore 공개 인스턴스가 ECDSA P-384로 옮길 준비로 **P-384 키 지원**(sigstore-go 1.4.2, `#5323`·`#5324`·`#5327`)을 넣었고, Azure credential helper 수정을 백포트했으며, `#5230`으로 검증 플래그 **`--rekor-threshold`·`--timestamp-threshold`** 를 추가했습니다. 둘 다 기본값 1입니다.

- `--rekor-threshold=N`: 검증된 투명성 로그 항목이 최소 N개여야 통과. `0`이면 로그 검증을 건너뜁니다.
- `--timestamp-threshold=N`: 검증된 RFC 3161 타임스탬프가 최소 N개여야 통과. 명시하지 않으면 "Rekor v2 항목만 있고 v1이 없는 번들"에만 타임스탬프를 요구합니다.
- 기존 `--insecure-ignore-tlog=true` → `--rekor-threshold=0`, `--use-signed-timestamps=true` → `--timestamp-threshold=1`로 이름이 바뀌었는데 **의미가 엄격해졌습니다.** 예전 `--use-signed-timestamps`는 "타임스탬프가 있으면 검증"이었는데 `--timestamp-threshold=1`은 "최소 1개 필수"입니다. 그래서 안내 메시지를 따라 그대로 바꾸면 전날 통과하던 비번들(legacy) 서명이 `signed timestamp threshold not met: 0 < 1`로 실패할 수 있습니다. 비번들 서명은 로그 항목·타임스탬프를 각각 하나만 담을 수 있어 `--rekor-threshold=2` 같은 값도 거부됩니다.

보안 수정도 잦았습니다. v3.1.5(2026-11-24)·v3.1.6(2026-11-25)과 v2.6.6(2026-12-03)이 11~12월 권고(GHSA-2x42-5f92-cm4x, GHSA-vv3j-mww7-7h5p, GHSA-m887-h3mp-ww97, GHSA-8984-84r5-8mvx)를 고쳤으므로 **3.1.7 이상**을 쓰고, CI에서는 인스톨러 버전과 `cosign version` 출력을 모두 로그에 남깁니다. v4는 아직 정식 릴리스가 없고(Go 모듈에 v4 개발 빌드만 존재), v3.1.2 릴리스 노트는 "v4에서 deprecated 기능을 제거할 것"이라고 예고했습니다.

### 3.3 v4를 준비하며 정리해야 할 deprecated 플래그

v4 준비 이슈 `#4696`과 삭제 작업 PR `#4959`가 정리한 목록입니다. v3.x에서는 경고와 함께 동작하지만 파이프라인이 이 플래그에 기대면 v4에서 깨집니다.

| 지금 쓰는 flag | 대체 |
|---|---|
| `--new-bundle-format` | 항상 번들. 끄지 않음 |
| `--output-signature`·`--output`·`--output-certificate`·`--output-payload`·`--b64`·`--signature` | 번들에 포함, 파일로 분리하려면 `--bundle` |
| `--rekor-url` | 번들 안의 투명성 로그 항목, 서명은 `--signing-config` |
| `--attachment`·`--attachment-tag-prefix`·`--replace`·`--experimental-oci11` | OCI 1.1 Referrers(항상 켬) |
| `--ca-roots`·`--ca-intermediates`·`--certificate`·`--certificate-chain`·`--timestamp-certificate-chain` | `--trusted-root` |
| `--sct`·`--record-creation-timestamp`·`--rfc3161-timestamp` | 번들에 포함 |
| `--signature-digest-algorithm`·`--sign-container-identity` | 번들·Referrers로 대체(전자는 번들에 포함, 후자는 Referrers에 정보 없음) |
| `--private-infrastructure` | `--insecure-ignore-tlog` |
| `--fulcio-url`·`--oidc-issuer`·`--timestamp-server-url` | `--signing-config`(TUF 또는 파일) |

실무에서는 `cosign sign --yes <image>@<digest>`와 `cosign verify <image>@<digest> --certificate-identity ... --certificate-oidc-issuer ...` 두 줄 외에 아무것도 붙이지 않는 것이 목표입니다.

### 3.4 legacy 번들 검증 우회 — GHSA-fx35-mq7g-6g98

2026-08-06 공개된 High(7.4, CWE-295·347) 권고입니다. `cosign verify-blob` 또는 `cosign verify-blob-attestation`에 **legacy JSON 번들**(`cert` 필드가 있는 `LocalSignedPayload`)을 주면, `cert`가 X.509 인증서로 파싱되지 않을 때 Cosign이 이를 조용히 **raw 공개 키**로 폴백해 `co.SigVerifier`를 채웁니다. `SigVerifier`가 설정되면 인증서 체인 검증과 `CheckCertificatePolicy`가 건너뛰어져, `--certificate-identity`·`--certificate-oidc-issuer`가 무시되고 서명이 cryptographically 유효하기만 하면 exit code 0 `Verified OK`가 나옵니다. `--key`로 신뢰 키를 줬는데 번들 안의 공개 키가 그것을 덮어쓰는 문제도 있었습니다.

- **영향**: `cosign verify-blob`·`cosign verify-blob-attestation` + legacy 번들. 최대 v3.1.2, v2.6.4.
- **미영향**: `cosign verify`·`cosign verify-attestation`(OCI 이미지), 새 protobuf 번들.
- **패치**: v3.1.3, v2.6.5.
- **확인과 전환**: 번들의 `mediaType`으로 형식을 확인하고(`application/vnd.dev.sigstore.bundle+json`이면 새 형식), legacy는 `cosign bundle create`로 새 번들로 바꿉니다. 파이프라인에 "잘못된 신원으로 검증 시 반드시 실패"하는 negative test를 넣으면 이런 우회가 다시 생겼을 때 테스트가 먼저 붉어집니다.

```bash
# 저장소·스크립트에서 blob 검증 사용처 찾기
grep -rEn "verify-blob(-attestation)?" .github scripts Makefile 2>/dev/null

# 번들 형식 확인
jq -r '.mediaType // "no mediaType (legacy)"' artifact.bundle.json

# legacy 번들을 새 번들로 변환 (설치 버전의 --help로 flag 확인)
cosign bundle create --bundle old.bundle.json --artifact release.tar.gz --out release.sigstore.json
```

### 3.5 실제 서명·검증 명령

```bash
# GitHub Actions 안 keyless 서명 (워크플로에 id-token: write, packages: write)
cosign sign --yes ghcr.io/acme/orders@sha256:1111...

# 검증 — 신원과 이슈어를 둘 다 고정
cosign verify ghcr.io/acme/orders@sha256:1111... \
  --certificate-identity "https://github.com/acme/orders/.github/workflows/release.yml@refs/heads/main" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com"

# KMS 키 서명과 검증
cosign sign --key awskms:///alias/cosign-orders ghcr.io/acme/orders@sha256:1111...
cosign verify --key awskms:///alias/cosign-orders ghcr.io/acme/orders@sha256:1111...

# SBOM·provenance attestation 붙이고 확인
cosign attest --yes --predicate sbom.cdx.json --type cyclonedx ghcr.io/acme/orders@sha256:1111...
cosign attest --yes --predicate provenance.json --type slsaprovenance1 ghcr.io/acme/orders@sha256:1111...
cosign verify-attestation --type cyclonedx \
  --certificate-identity "https://github.com/acme/orders/.github/workflows/release.yml@refs/heads/main" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
  ghcr.io/acme/orders@sha256:1111...

# 이미지에 붙은 서명·attestation·SBOM 나열
cosign tree ghcr.io/acme/orders@sha256:1111...
```

GitHub Actions 서명 스텝의 최소 구성은 이렇습니다.

```yaml
permissions:
  contents: read
  id-token: write
  packages: write
steps:
  - uses: sigstore/cosign-installer@v4
  - run: cosign version
  - run: cosign sign --yes ghcr.io/acme/orders@{% raw %}${{ steps.build.outputs.digest }}{% endraw %}
```

`cosign-installer@v4`는 2026-11 말 기준 cosign 3.1.5를 기본으로 묶지만 릴리스마다 바뀌므로, 로그에 `cosign version`을 찍어 실제 버전을 남깁니다. 검증 쪽에서도 `--certificate-identity-regexp`보다 **정확한 `--certificate-identity`** 를 쓰고, `--insecure-ignore-tlog`류 플래그는 지연(latency) 대책이 아니라 신뢰를 포기하는 선택이라는 점을 분명히 합니다.

### 3.6 keyless 서명·검증 흐름

```mermaid
sequenceDiagram
  participant CI as GitHub Actions
  participant OIDC as GitHub OIDC
  participant F as Fulcio
  participant R as Rekor
  participant REG as OCI Registry
  participant K as Kyverno
  CI->>OIDC: id-token 요청 (워크플로 신원)
  OIDC-->>CI: OIDC JWT
  CI->>F: JWT로 단기 인증서 발급 요청
  F-->>CI: 10분짜리 인증서
  CI->>REG: 이미지 푸시 후 digest 확정
  CI->>R: 서명 항목 기록
  R-->>CI: 투명성 로그 항목 포함 번들
  CI->>REG: 서명 번들 referrer 업로드
  K->>REG: referrer 조회 (Referrers API 또는 폴백 태그)
  K->>R: 로그 항목과 신뢰 루트 확인
  K-->>K: 신원·이슈어 일치 시 승인
```

인증서는 10분 뒤 만료되지만, 검증 시점에 인증서가 살아 있을 필요는 없습니다. Rekor 항목(또는 RFC 3161 타임스탬프)이 "서명 시점에는 인증서가 유효했다"는 시간 증거를 제공하기 때문입니다. 그래서 keyless에서는 `--rekor-threshold=0`으로 로그를 끄면 만료된 인증서를 검증할 근거가 함께 사라집니다. `--timestamp-threshold`를 켤 거면 Rekor v2·TSA 환경을 먼저 확인합니다.

## 4. SLSA v1.2와 GitHub Artifact Attestations

### 4.1 SLSA v1.2 — Build Track과 Source Track

SLSA v1.2는 2025-11-24 Approved로 공개됐고 v1.1과 역호환입니다. 가장 큰 변화는 **Source Track**이 들어온 것입니다. Build Environment Track과 Dependency Track은 아직 개발 중입니다.

**Build Track**(L0~L3):

| 레벨 | 요구사항 | 초점 |
|---|---|---|
| L0 | 없음 | 없음 |
| L1 | 빌드 방법을 적은 provenance 존재 | 실수 방지, 문서화 |
| L2 | 호스팅 빌드 플랫폼이 provenance를 생성·서명 | 빌드 후 변조 방지 |
| L3 | 강화된 빌드 플랫폼(실행 간 격리, 서명 재료가 사용자 빌드 스텝에 노출되지 않음) | 빌드 중 변조 방지 |

**Source Track**(L1~L4):

| 레벨 | 요구사항 | 초점 |
|---|---|---|
| L1 | 버전 관리 시스템 사용 | 정확한 소스 리비전 소비 |
| L2 | 변경 이력 보존 + Source Provenance 생성(연속·불변 이력, 각 리비전에 대한 attestation) | 강제된 통제와 증거를 통한 신뢰할 수 있는 이력 |
| L3 | 조직의 기술적 통제를 특정 Named Reference에 지속적으로 강제 | 소비자가 보장된 기술 통제를 알 수 있음 |
| L4 | 보호 브랜치의 모든 변경에 2인 리뷰 | 내부자 위협·단독 변경 저항 |

실무에서 "우리는 SLSA L2다"라고 말할 때는 **어느 트랙의 몇 레벨인지**를 붙여야 합니다. GitHub의 Artifact Attestations는 Build Track 기준으로, 기본 설정이 Build L2이고 재사용 워크플로로 옮기면 Build L3를 노립니다. Source Track은 저장소 보호 규칙·브랜치 보호·필수 리뷰·ruleset으로 별도로 올려야 합니다.

### 4.2 provenance는 출처 증명이지 안전 증명이 아니다

GitHub 문서의 문장을 그대로 인용하면 이렇습니다 — "artifact attestation은 산출물이 안전하다는 보장이 아닙니다. 산출물을 만든 소스 코드와 빌드 지시로 연결해 줄 뿐입니다." provenance가 확인해 주는 것은 "이 digest가 우리가 정한 저장소·브랜치·워크플로·러너에서 나왔다"는 사실입니다. 의존성 취약점, 빌드 스크립트 안의 악성 코드, 워크플로에 권한이 과하게 걸린 문제는 provenance로 잡히지 않습니다. 그래서 2장의 스캔과 VEX, 5장의 입구 정책이 따로 필요합니다.

### 4.3 actions/attest@v4 — 세 가지 모드와 권한

| 모드 | 사용 조건 | 만드는 것 |
|---|---|---|
| Provenance | `sbom-path`·predicate 입력 없음 | 기본 **SLSA build provenance**(`https://slsa.dev/provenance/v1`) |
| SBOM | `sbom-path` 제공 | CycloneDX·SPDX SBOM attestation |
| Custom | `predicate-type`/`predicate`/`predicate-path` 제공 | 사용자 정의 predicate |

필요한 권한은 `id-token: write`(OIDC 토큰 → Sigstore 서명 인증서), `attestations: write`(attestation 저장), `artifact-metadata: write`(아티팩트 저장 기록 생성)이고, 체크아웃·패키지 푸시를 위해 `contents: read`·`packages: write`를 더합니다. 공개 저장소는 Sigstore 공개 인스턴스, 비공개/내부 저장소는 **GitHub의 비공개 Sigstore 인스턴스**를 씁니다. GitHub 문서 기준으로 Artifact Attestations는 Free·Pro·Team 요금제에서는 공개 저장소에만 쓸 수 있고, 비공개 저장소는 GitHub Enterprise Cloud가 필요합니다.

### 4.4 빌드·SBOM·서명을 한 워크플로로

```yaml
name: release
on:
  push:
    tags: ["v*"]

permissions:
  contents: read
  id-token: write
  attestations: write
  artifact-metadata: write
  packages: write

jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: docker/setup-buildx-action@v4
      - id: build
        uses: docker/build-push-action@v7
        with:
          push: true
          tags: ghcr.io/acme/orders:release
      - name: Install scanners
        run: |
          curl -sSfL https://raw.githubusercontent.com/anchore/syft/main/install.sh | sh -s -- -b /usr/local/bin v1.58.0
          curl -sSfL https://raw.githubusercontent.com/anchore/grype/main/install.sh | sh -s -- -b /usr/local/bin v0.124.0
      - name: SBOM and scan
        run: |
          DIGEST="{% raw %}${{ steps.build.outputs.digest }}{% endraw %}"
          syft scan "registry:ghcr.io/acme/orders@${DIGEST}" -o cyclonedx-json=sbom.cdx.json
          grype "sbom:sbom.cdx.json" --fail-on high --only-fixed
      - name: Attest provenance
        uses: actions/attest@v4
        with:
          subject-name: ghcr.io/acme/orders
          subject-digest: "{% raw %}${{ steps.build.outputs.digest }}{% endraw %}"
          push-to-registry: true
      - name: Attest SBOM
        uses: actions/attest@v4
        with:
          subject-name: ghcr.io/acme/orders
          subject-digest: "{% raw %}${{ steps.build.outputs.digest }}{% endraw %}"
          predicate-type: https://cyclonedx.org/bom
          predicate-path: sbom.cdx.json
          push-to-registry: true
      - uses: sigstore/cosign-installer@v4
      - run: cosign sign --yes "ghcr.io/acme/orders@{% raw %}${{ steps.build.outputs.digest }}{% endraw %}"
```

이 워크플로는 한 job에서 빌드·attest·서명을 하므로 **Build L2**입니다. `push-to-registry: true`면 attestation이 OCI 레지스트리에도 저장되어 Kyverno가 레지스트리에서 직접 읽을 수 있고, 아니면 GitHub attestations API에만 남습니다. SBOM은 `syft scan`으로 뽑았으니 취약점 스캔도 같은 생태계인 Grype로 해야(2.3절) OS 취약점을 잃지 않습니다.

### 4.5 Build L3 — 재사용 워크플로로 서명 경계를 분리한다

Build L3의 요구는 "빌드 실행끼리 서로 영향을 주지 못하고, provenance 서명 재료가 사용자 빌드 스텝에 노출되지 않는다"입니다. GitHub에서는 빌드 로직을 **재사용 워크플로**(`workflow_call`)로 옮겨 호출 워크플로와 분리하고, 호출·재사용 양쪽에 같은 권한을 주는 방식으로 맞춥니다. 서명은 사용자 스텝이 아니라 재사용 워크플로의 `attest` 스텝에서 일어나므로 인증서의 subject가 재사용 워크플로 경로로 고정됩니다.

```yaml
# .github/workflows/reusable-build.yml — 조직 공용 빌드
on:
  workflow_call:
    inputs:
      image:
        required: true
        type: string

permissions:
  contents: read
  id-token: write
  attestations: write
  artifact-metadata: write
  packages: write

jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: docker/setup-buildx-action@v4
      - id: build
        uses: docker/build-push-action@v7
        with:
          push: true
          tags: "{% raw %}${{ inputs.image }}{% endraw %}:release"
      - uses: actions/attest@v4
        with:
          subject-name: "{% raw %}${{ inputs.image }}{% endraw %}"
          subject-digest: "{% raw %}${{ steps.build.outputs.digest }}{% endraw %}"
          push-to-registry: true
```

```yaml
# 호출 워크플로
jobs:
  release:
    uses: acme/platform/.github/workflows/reusable-build.yml@main
    with:
      image: ghcr.io/acme/orders
    permissions:
      contents: read
      id-token: write
      attestations: write
      artifact-metadata: write
      packages: write
```

검증은 `gh attestation verify`로 합니다. `--repo` 또는 `--owner`는 attestation을 어디서 가져올지와 서명한 워크플로가 속한 곳을 알려 주고, `--signer-workflow`는 서명 워크플로 파일을 정확히 고정합니다.

```bash
# 컨테이너 이미지의 provenance 검증
gh attestation verify "oci://ghcr.io/acme/orders@${DIGEST}" \
  --repo acme/orders \
  --signer-workflow acme/platform/.github/workflows/reusable-build.yml \
  --predicate-type https://slsa.dev/provenance/v1

# 바이너리 산출물
gh attestation verify ./dist/orders.jar --owner acme \
  --signer-workflow acme/platform/.github/workflows/reusable-build.yml
```

다른 저장소의 재사용 워크플로라면 `--signer-repo`도 함께 줍니다. 인증서 subject는 **서명 스텝을 실행한 워크플로**를 가리키므로, 호출 저장소 이름이 아니라 재사용 워크플로 경로로 고정해야 합니다.

### 4.6 신원은 하나로 모은다

Kyverno의 Sigstore 번들 검증 경로는 **attestor당 신원을 하나만** 받습니다(여러 identity를 넣으면 `unsupported: multiple identities are not supported at this time`). 그래서 조직 전체가 하나의 재사용 워크플로를 공용으로 쓰면 모든 저장소의 attestation이 같은 신원으로 서명되어 단일 정책으로 받을 수 있습니다. 다만 그 신원은 그 워크플로를 호출할 수 있는 누구나 공유하므로, 정책은 "어느 워크플로가 서명했는가"에 더해 **provenance 안의 호출 저장소·소유자·러너 환경**까지 확인해야 합니다. 공개 저장소의 재사용 워크플로는 누구나 호출할 수 있어 특히 중요합니다.

## 5. Kubernetes 입구 검증 — Kyverno 1.20과 Policy Controller

### 5.1 Kyverno의 세대 교체: 1.17 → 1.20

| Kyverno | 날짜 | 이미지 검증에서 바뀐 것 |
|---|---|---|
| 1.17 | — | Cosign v3 지원은 `ClusterPolicy`가 아니라 `ImageValidatingPolicy`(CEL)에서 시작(`#15327`) |
| 1.18 | — | `ImageValidatingPolicy`·`NamespacedImageValidatingPolicy` 안정화 |
| 1.19 | — | `ClusterPolicy`·`Policy`·legacy `PolicyException` deprecated, CEL 정책이 기능 동등 |
| 1.20.0 | 2026-11-11 | legacy 엔진 제거. `ClusterPolicy`·`verifyImages`는 더 이상 실행되지 않음 |
| 1.20.1-rc.2 / 1.19.3-rc.2 | 2026-12-23 | RC만 나온 상태, 2026-12-26 기준 안정판은 1.20.0 |

1.20.0은 `ImageValidatingPolicy`에 여러 기능을 더했습니다. 비공개 Sigstore 배포(자체 Fulcio·Rekor)와 **GitHub artifact attestations** 검증, Fulcio 인증서의 `additionalExtensions` 매칭, cosign v2·v3 주석 동시 처리와 최신 attestation 평가, 검증되지 않은 referrer 거부(실패 시 차단), 캐시를 검증한 내용·attestor에 묶는 처리, 네임스페이스 정책의 레지스트리 자격 증명 격리입니다. 1.19에서 정책을 마이그레이션하지 않았다면 업그레이드 전에 반드시 CEL 정책으로 옮겨야 합니다. Helm 차트는 legacy 정책이 남아 있으면 업그레이드를 막는 게이트를 기본으로 겁니다.

### 5.2 ImageValidatingPolicy로 서명과 SBOM attestation을 함께 요구하기

```yaml
apiVersion: policies.kyverno.io/v1
kind: ImageValidatingPolicy
metadata:
  name: verify-orders
spec:
  validationActions: [Deny]
  failurePolicy: Fail
  matchConstraints:
    resourceRules:
      - apiGroups: [""]
        apiVersions: [v1]
        operations: [CREATE, UPDATE]
        resources: [pods]
  matchImageReferences:
    - glob: "ghcr.io/acme/orders*"
  attestors:
    - name: release
      cosign:
        keyless:
          identities:
            - subject: "https://github.com/acme/platform/.github/workflows/reusable-build.yml@refs/heads/main"
              issuer: "https://token.actions.githubusercontent.com"
          ctlog:
            url: "https://rekor.sigstore.dev"
  attestations:
    - name: sbom
      intoto:
        type: "https://cyclonedx.org/bom"
  validations:
    - expression: >-
        images.containers.map(image,
          verifyImageSignatures(image, [attestors.release])).all(e, e > 0)
      message: "신뢰하는 릴리스 워크플로의 서명이 필요합니다."
    - expression: >-
        images.containers.map(image,
          verifyAttestationSignatures(image, attestations.sbom, [attestors.release])).all(e, e > 0)
      message: "CycloneDX SBOM attestation이 필요합니다."
  validationConfigurations:
    mutateDigest: true
    verifyDigest: true
    required: true
```

포인트는 세 가지입니다. 첫째, `matchImageReferences`는 우리 이미지 glob만 잡고 나머지는 통과시킵니다. 클러스터 전체 이미지에 같은 정책을 걸면 노드·시스템 파드가 막히므로 범위를 좁힙니다. 둘째, `identity`는 4.5절의 재사용 워크플로 경로를 정확히 적습니다. 셋째, `mutateDigest: true`로 태그 참조를 digest로 바꿔 admission과 실행이 같은 digest를 보게 합니다. `verifyDigest: true`는 이미지 이름이 tag가 아니라 digest인지 확인하고, `required: true`는 레지스트리 응답이 불확실할 때 통과하지 않고 대기·실패하게 합니다.

### 5.3 정책은 Audit로 먼저 켠다

새 정책을 `Deny`로 바로 켜면 기존 파드 교체·재스케줄이 막힙니다. `validationActions: [Audit]`로 먼저 돌려 PolicyReport에서 어떤 이미지가 왜 거부되는지 모은 뒤 `Deny`로 올립니다. `failurePolicy: Fail`은 webhook이 응답하지 않을 때 통과(fail-open)가 아니라 차단(fail-closed)이라는 뜻이라, Kyverno 가용성(최소 3레플리카·PDB)과 webhook 타임아웃을 먼저 점검합니다. [Kubernetes Probe와 리소스 설계](/posts/k8s-probes-and-resources-design/)에서 다룬 readiness probe가 여기서도 Kyverno 파드가 트래픽을 받을 준비가 됐는지 판단하는 기준이 됩니다. 서비스가 TLS 종료 지점 없이 직접 통신한다면 [TLS 1.3·mTLS와 cert-manager](/posts/tls-mtls-cert-manager-production-design/)처럼 신뢰 루트 배포도 별도 계획이 필요합니다.

### 5.4 Sigstore Policy Controller 0.15.1의 정적 키 한계

Sigstore의 Policy Controller는 0.15.0(2026-03-26)에서 cosign v2를 v3로 올렸고, 0.15.1이 최신입니다. 여기서 자주 걸리는 문제가 이슈 `#1958`(2026-04-02 공개, 2026-12-04 갱신 시점까지 open)입니다. `ClusterImagePolicy`의 authority에 정적 공개 키(Vault Transit·KMS 포함)나 PEM 키를 쓰고 `signatureFormat: bundle`을 지정하면, Cosign v3가 서명한 이미지를 **거부**합니다.

```
creating CheckOpts: when using the new bundle format, the authority must be keyless
```

`pkg/webhook/validator.go`가 "새 번들 포맷은 keyless authority만 지원"으로 막고 있기 때문입니다. `signatureFormat`을 비우면 기본이 `legacy`라서 Cosign v3의 기본 번들 서명을 못 찾아 `no signatures found`가 됩니다. 즉 Policy Controller 0.15.1에서는 **정적 키 authority + Cosign v3 기본 번들**이 조합 자체로 맞지 않습니다. PR `#1968`은 새 번들 포맷의 keyless와 RFC 3161 타임스탬프 authority를 추가하는 작업이지만 정적 키 authority를 허용하지는 않습니다.

| 상황 | Policy Controller 0.15.1 | Kyverno 1.20 IVPol |
|---|---|---|
| keyless(Cosign v3 번들 기본 포맷) | 가능 | 가능 |
| 정적 키·KMS + 번들 포맷 | **불가**(`must be keyless`) | 가능(1.20 기준) |
| 정적 키 + legacy 포맷(`--new-bundle-format=false`) | 가능 | 가능 |
| 비공개 Sigstore trusted root | 별도 설정 | `keyless.trustedRoot`(CEL) |

선택지는 셋입니다. 클러스터 입구 검증을 Kyverno로 옮기거나, keyless 서명으로 전환하거나, 당분간 legacy 포맷으로 서명합니다. 셋째는 v4에서 legacy가 사라질 예정이므로 임시 조치로만 둡니다.

### 5.5 Referrers API를 지원하지 않는 레지스트리 함정

Cosign v3는 서명을 OCI 1.1 **Referrers**로 저장합니다. 레지스트리가 `/v2/<repo>/referrers/<digest>`를 구현하면 간단하지만, 구현하지 않으면 클라이언트는 **폴백 태그** `sha256-<digest>`에 인덱스를 하나 만들어 거기에 referrer를 나열합니다. 문제는 그 인덱스의 멤버 descriptor `artifactType`이 `application/vnd.oci.empty.v1+json`으로 비어 있는 경우가 있다는 점입니다. 실제 artifact type은 참조되는 매니페스트 쪽에만 있습니다.

Kyverno 이슈 `#16664`(2026-07-19)가 이 사례입니다. 레지스트리가 Referrers API에 404를 주면 `go-containerregistry`가 폴백 태그를 읽는데, Kyverno 1.18.2의 `fetchBundles`가 descriptor의 `artifactType`이 `application/vnd.dev.sigstore.bundle`로 시작하는지만 보고 필터링해 모두 버렸습니다. 결과는 `no signatures found`이고, 같은 이미지를 `cosign verify`로 직접 검증하면 성공합니다. 이후 댓글에 따르면 cosign v3.1.4는 폴백 인덱스 항목에 `application/vnd.dev.sigstore.bundle.v0.3+json`을 채워 넣어 이 문제가 재현되지 않았고, PR `#16754`가 `oci.empty`인 항목만 매니페스트를 한 번 더 읽도록 고칩니다. 다만 Kyverno 1.19.0의 `ImageValidatingPolicy`로 `dhi.io`(Referrers API 404)를 검증하면 여전히 실패한다는 `#17343`이 남아 있습니다.

| 레지스트리 | Referrers API | 확인 포인트 |
|---|---|---|
| ACR | 구현(이슈 `#17363` 본문) | 별도 조치 없음 |
| GHCR | 이슈 `#16664` 시점 404 | 폴백 태그·Kyverno 버전 확인 |
| `dhi.io` | 이슈 `#17343` 기준 404 | Kyverno IVPol 실패 사례 있음 |
| 일반 `registry:2` | 없음(폴백 태그) | cosign 3.1.4+·Kyverno 1.19.2에서 통과 보고 |

배포 전에 직접 확인하는 것이 빠릅니다.

```bash
curl -sI -H "Accept: application/vnd.oci.image.index.v1+json" \
  "https://ghcr.io/v2/acme/orders/referrers/sha256:1111..."
# 200 → Referrers API 있음
# 404 → 폴백 태그 확인
curl -s -H "Accept: application/vnd.oci.image.index.v1+json" \
  "https://ghcr.io/v2/acme/orders/manifests/sha256-1111..." | jq '.manifests[].artifactType'
```

`artifactType`이 `application/vnd.oci.empty.v1+json`으로 나오면 Kyverno 정책이 서명을 못 찾을 수 있습니다. 레지스트리 업그레이드·cosign 3.1.4 이상 재서명·Kyverno 패치 버전 적용 중 하나로 해결합니다.

### 5.6 admission 판정 흐름

```mermaid
flowchart TB
  P["Pod 생성 요청"] --> M{"matchImageReferences 일치"}
  M -->|"아니오"| A["정책 통과"]
  M -->|"예"| R["레지스트리에서 서명 번들 조회"]
  R --> F{"Referrers API 응답"}
  F -->|"404"| T["폴백 태그 sha256-digest 조회"]
  F -->|"200"| V["번들 파싱 · 서명 검증"]
  T --> V
  V --> S{"신원·이슈어 일치"}
  S -->|"아니오"| D["거부 (Deny)"]
  S -->|"예"| AT{"attestation 조건 통과"}
  AT -->|"아니오"| D
  AT -->|"예"| OK["승인 · digest 고정"]
```

이 흐름에서 실패는 대부분 세 군데에서 납니다 — 레지스트리에서 번들을 못 찾거나(5.5절), 번들은 찾았는데 신원이 어긋나거나(4.6절), attestation predicate type이 다르거나. 정책 거부 메시지를 이 세 갈래로 나눠 두면 운영 중 원인 찾기가 빨라집니다.

## 6. 엔드투엔드 파이프라인과 운영

### 6.1 저장소 구조

```text
.github/workflows/
  release.yml          # 태그 푸시 시 호출
  reusable-build.yml   # 빌드·스캔·attest·서명 (Build L3 경계)
deploy/
  kyverno/
    verify-orders.yaml # ImageValidatingPolicy (Audit → Deny)
policy/
  vex/
    orders.openvex.json
```

빌드 로직은 재사용 워크플로 하나에 모으고, 각 저장소 워크플로는 호출만 합니다. 정책과 VEX는 앱 저장소가 아니라 플랫폼 저장소에서 관리해, 새 서비스가 추가될 때 정책 복사 없이 glob만 늘리도록 합니다.

### 6.2 도입은 네 단계로 나눈다

1. **관측**: SBOM 생성(Syft 또는 Trivy)과 같은 생태계 스캔을 CI에 넣고 결과를 저장합니다. 게이트는 아직 걸지 않거나 `HIGH` 이상만 경고합니다. 이 단계에서 "도구를 바꿨더니 CVE가 75% 줄었다"는 착시가 없는지 직접 스캔 결과와 대조합니다.
2. **출처와 서명**: `actions/attest@v4`(provenance·SBOM)와 `cosign sign`을 켭니다. 재사용 워크플로로 옮겨 Build L3를 만들고, `gh attestation verify`·`cosign verify`를 CI와 릴리스 체크리스트에 넣습니다. `cosign verify-blob`을 쓰는 스크립트가 있으면 번들 포맷과 3.1.7 이상인지 먼저 점검합니다(3.4절).
3. **감사 모드 입구 정책**: Kyverno 1.20 `ImageValidatingPolicy`를 `Audit`로 켜고 PolicyReport에서 거부 사유를 분류합니다. Referrers API 유무, 신원 문자열, predicate type을 이 단계에서 정리합니다. Policy Controller를 쓰고 있다면 정적 키 + 번들 조합이 거부되는지(5.4절) 확인합니다.
4. **차단과 회귀 방지**: `Deny` + `failurePolicy: Fail`로 올리고, 정책·워크플로·스캐너 버전을 테스트로 고정합니다(잘못된 신원은 반드시 실패, 오래된 digest는 거부, VEX 없는 CVE는 차단). 스캐너·cosign·Kyverno 업그레이드는 이 테스트를 통과할 때만 머지합니다.

### 6.3 증상별 대응

| 증상 | 원인 | 대응 |
|---|---|---|
| Kyverno `no signatures found` | 레지스트리 Referrers API 없음 + 폴백 태그 descriptor가 `oci.empty` | cosign 3.1.4+ 재서명, Kyverno 패치(1.20 반영 확인), 레지스트리 업그레이드 |
| Policy Controller `authority must be keyless` | 정적 키·KMS authority + `signatureFormat: bundle` | Kyverno IVPol로 이동, keyless 전환, 또는 legacy 포맷 서명 |
| SBOM 스캔 결과가 직접 스캔보다 훨씬 적음 | 생성기·스캐너 생태계 혼합(Trivy↔Syft) | Syft↔Grype 또는 Trivy↔`trivy sbom` |
| `trivy sbom`이 SPDX에서 0건 | Syft SPDX에 OS 항목 없음 | CycloneDX로 추출, 또는 `--distro` 수동 지정 |
| `--timestamp-threshold=1` 후 비번들 서명 실패 | 플래그 의미가 "있으면 검증"에서 "필수"로 엄격 | 번들 포맷으로 전환, 또는 `--use-signed-timestamps` 유지 |
| `cosign verify-blob`이 잘못된 신원으로도 통과 | 3.1.2 이하 legacy 번들 우회(GHSA-fx35-mq7g-6g98) | 3.1.7 이상, 새 번들로 전환, negative test 추가 |
| attestation 검증이 계속 비어 있음 | predicate type 불일치(SBOM `https://cyclonedx.org/bom` vs GitHub attest 기본 provenance) | `cosign tree`·`gh attestation verify --predicate-type`로 실제 타입 확인 |
| `failurePolicy: Fail`에서 파드가 대기 | Kyverno webhook 타임아웃·가용성 | Kyverno 레플리카·PDB·타임아웃 점검, 정책 범위 축소 |

### 6.4 체크리스트 12항목

1. SBOM 생성기와 취약점 스캐너를 **같은 생태계**로 짝지었고(Trivy면 `trivy sbom`, Syft면 Grype), 직접 스캔 결과와 대조했다.
2. Trivy를 쓴다면 CycloneDX 1.7 출력과 `Digests` 필드(기존 `Digest` 제거 예정)를 반영했다.
3. VEX로 오탐을 분리하고, `not_affected`에는 justification이나 impact statement를 남겼다. `--vex oci`는 신뢰 레지스트리에서만 쓴다.
4. Cosign은 **3.1.7 이상**이고, CI 로그에 실제 버전을 남긴다. `verify-blob`에 legacy 번들이 없는지 확인했다.
5. 서명·검증 모두 digest를 대상으로 하고, `--certificate-identity`와 `--certificate-oidc-issuer`를 정확히 고정했다.
6. 번들 포맷 기본값과 deprecated 플래그(`--output-signature`, `--rekor-url`, `--attachment` 등) 제거 계획을 세웠다.
7. 검증 임계치 플래그(`--rekor-threshold`·`--timestamp-threshold`)를 바꿀 때 비번들 서명이 깨지지 않는지 테스트했다.
8. `actions/attest@v4`에 필요한 권한(`id-token`, `attestations`, `artifact-metadata`)만 주고, 비공개 저장소면 Enterprise Cloud 요금제를 확인했다.
9. 빌드를 재사용 워크플로로 옮겨 Build L3를 만들고, `gh attestation verify --signer-workflow`로 검증했다. Source Track은 브랜치 보호·필수 리뷰로 별도 올린다.
10. provenance를 "출처 증명"으로만 해석하고, 취약점 스캔·VEX·서비스 격리를 따로 유지한다.
11. Kyverno는 1.20 `ImageValidatingPolicy`로 옮겼고(legacy `ClusterPolicy`는 1.20에서 실행되지 않음), `Audit` → `Deny` 순서로 켰다.
12. 대상 레지스트리의 Referrers API 응답을 확인했고, 폴백 태그 descriptor·정적 키 authority·신원 불일치를 증상별로 분류하는 거부 메시지를 갖췄다.

### 6.5 마무리

공급망 보안은 다섯 부품을 **같은 digest**로 꿰는 작업입니다. SBOM은 무엇이 들었는지, VEX는 그중 무엇이 실제 문제인지, provenance는 어디서 만들어졌는지, 서명은 누가 승인했는지 말해 주고, admission 정책이 그 약속을 깨는 이미지를 막습니다. 각 부품은 최근 1년 사이에 기본 포맷과 기본값이 바뀌었고 — protobuf 번들, SPDX 3.0, SLSA Source Track, Kyverno CEL — 오래된 예제를 그대로 쓰면 조용히 약해집니다. 그래서 순서는 늘 같습니다 — **생태계 맞추기 → digest 고정 → 출처·서명 → 감사 모드 → 차단 → 회귀 테스트**. [GitHub Actions CI/CD 보안 최적화](/posts/github-actions-cicd-security-optimization/)의 토큰 권한·pwn request 방어, [GitOps와 Argo CD](/posts/gitops-argocd-production-design/)의 배포 동기화, [Cilium 네트워크 정책](/posts/kubernetes-networkpolicy-cilium-ebpf-design/)의 런타임 격리, [Kubernetes Gateway API](/posts/kubernetes-gateway-api-design/)의 외부 진입 통제와 함께 놓으면 빌드부터 실행까지 한 줄이 완성됩니다.
