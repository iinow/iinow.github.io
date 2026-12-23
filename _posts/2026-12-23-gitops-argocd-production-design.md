---
layout: post
title: "GitOps와 Argo CD 실무 설계 — ApplicationSet, Sync Wave, 시크릿 관리, 보안 패치까지"
summary: "Argo CD 3.6.7 기준으로 저장소 분리, ApplicationSet, Sync Wave와 훅, Server-Side Apply, 시크릿 관리, 2026년 12월 CVSS 9.9 보안 패치까지 정리합니다."
image: /img/og/gitops-argocd-production-design.png
image_alt: "GitOps와 Argo CD 실무 설계 — ApplicationSet, Sync Wave, 시크릿 관리, 보안 패치까지"
category: 개발
lang: ko
ref: gitops-argocd-production-design
---

<dl class="facts">
  <div><dt>최신 안정</dt><dd class="long">3.6.7</dd></div>
  <div><dt>긴급 패치</dt><dd class="long">CVSS 9.9</dd></div>
  <div><dt>내장 Helm</dt><dd class="long">4.3.3</dd></div>
  <div><dt>시크릿 주입</dt><dd class="long">ESO v1</dd></div>
</dl>

GitOps는 클러스터의 원하는 상태를 Git에 두고, 그 상태와 실제 클러스터를 계속 대조하며 맞춰 나가는 운영 방식입니다. Argo CD는 이 대조 루프를 쿠버네티스 컨트롤러로 구현한 도구로, Application이라는 커스텀 리소스에 배포 대상을 정의하면 `argocd-application-controller`가 Git에서 렌더한 매니페스트와 라이브 상태를 비교해 동기화합니다. 클러스터 안의 컨트롤러가 저장소를 당겨 오는 pull 모델이라, CI 파이프라인은 클러스터 자격 증명 없이 이미지를 빌드하고 매니페스트를 커밋하는 일까지만 맡습니다.

2026년 12월 15일, Argo CD는 `3.6.7`·`3.5.13`·`3.4.19`를 내며 repo-server 원격 코드 실행 두 건(`GHSA-43vj-mr2c-f2gw`, `GHSA-32j2-vqvw-hj3m`, 둘 다 CVSS 9.9)을 고쳤습니다. 두 취약점 모두 `applications,get` 권한만 있거나 추적 저장소에 푸시할 수 있으면 성립할 만큼 조건이 낮았고, 패치는 이 세 릴리스에만 들어갔습니다. 그보다 앞서 12월 10일 `3.6.6`은 내장 Helm을 4.3.3으로 올려 `values.schema.json`의 외부 `$ref` 문제(`GHSA-93vf-7wpc-3qjq`)를 막았고, 12월 16일에는 `3.7.0-rc1`이 나왔습니다. 지원 정책상 마지막 세 마이너(3.4·3.5·3.6)만 패치를 받기 때문에 3.3은 3.6 GA(2026-11-03)와 함께 지원 창 밖으로 밀려났고, 2.x에는 패치가 나오지 않았습니다.

이 글은 **Argo CD 3.4.19 / 3.5.13 / 3.6.7 기준**으로, 운영에 올리기 전에 정해야 할 설계를 여섯 갈래로 정리합니다.

1. GitOps와 Argo CD 3.x 아키텍처 — pull 대조 루프, 3.x의 기본값 변화, 저장소 분리
2. App-of-Apps vs ApplicationSet — 생성기, 실무 폴더 구조, 템플릿 변경 주의
3. Sync Policy·Phase·Hook·Wave — 실행 순서, 프룬 역순, 마이그레이션 Job과 스모크 테스트
4. Diffing·Drift·Server-Side Apply — `ignoreDifferences`와 `RespectIgnoreDifferences`, HPA 충돌
5. 시크릿 관리 전략 — ESO `external-secrets.io/v1`, Sealed Secrets, CSI, 생성 시점 주입의 위험
6. RBAC·AppProject·2026년 12월 보안 패치 — 두 건의 CVSS 9.9, Helm `$ref`, 업그레이드 체크리스트

## 1. GitOps와 Argo CD 3.x 아키텍처

### 1.1 Pull 기반 대조 루프

Argo CD를 이루는 구성요소는 역할이 분명합니다. `argocd-repo-server`는 Application이 가리키는 Git 저장소를 받아 Kustomize·Helm·컨피그 관리 플러그인으로 매니페스트를 렌더하고, 결과를 Redis 캐시에 둡니다. `argocd-application-controller`는 이 렌더 결과와 클러스터의 라이브 상태를 비교해 `Synced`/`OutOfSync`를 판정하고, 동기화가 필요하면 Sync 작업(단계·웨이브·훅)을 실행합니다. `argocd-server`는 UI·CLI·gRPC/REST API를 제공하며, SSO는 Dex나 OIDC 제공자에 붙습니다. 배포 권한이 CI가 아니라 클러스터 안의 컨트롤러에 있는 구조라서, CI는 레지스트리 푸시와 매니페스트 커밋까지만 하면 됩니다.

대조 주기는 기본 120초에 최대 60초의 지터를 더한 값(`timeout.reconciliation: 120s`, `timeout.reconciliation.jitter: 60s`)입니다. 저장소 푸시 웹훅을 받으면 대조를 바로 깨울 수 있고, 3.6은 Bitbucket Server·Harbor·DockerHub 웹훅도 지원합니다. 저장소가 크면 `argocd.argoproj.io/manifest-generate-paths` 어노테이션으로 해당 경로가 바뀐 커밋에만 대조를 돌립니다.

```mermaid
flowchart TD
  A["개발자 · CI<br/>이미지 빌드 후 매니페스트 커밋"] --> B["배포 매니페스트 Git 저장소<br/>원하는 상태"]
  B --> C["argocd-repo-server<br/>Kustomize · Helm · 플러그인 렌더"]
  C --> D["argocd-application-controller<br/>라이브 상태와 비교 · OutOfSync 판정"]
  E["대상 클러스터 API 서버<br/>라이브 상태"] --> D
  D -->|"동기화 필요"| F["Sync 실행<br/>Phase → Wave → Kind → Name 순"]
  F --> E
  C --> G["Redis 캐시<br/>렌더된 매니페스트"]
  H["argocd-server<br/>UI · CLI · API"] --> D
```

### 1.2 3.x에서 달라진 것

3.0은 "위험이 낮은 업그레이드"를 표방했지만, 운영자에게 체감되는 기본값이 몇 가지 바뀌었습니다. 3.5의 Helm 4 전환과 3.6에서 들어온 RBAC·어노테이션·템플릿 기능까지 묶으면 이렇습니다.

| 변경 | 버전 | 운영에 미치는 영향 |
|---|---|---|
| 로그 RBAC 기본 강제 | 3.0 | `logs, get` 권한이 없으면 파드 로그 탭이 보이지 않습니다. `server.rbac.log.enforce.enable` 플래그는 제거됐고, `policy.default: role:readonly`·`role:admin` 사용자는 영향이 없습니다 |
| Application `update`/`delete` 세밀 권한 분리 | 3.0 | `update`·`delete`는 Application 자체에만 적용되고 하위 리소스에는 전파되지 않습니다. 하위 리소스는 `update/*`·`delete/*` 패턴을 따로 부여해야 하고, `server.rbac.disableApplicationFineGrainedRBACInheritance: "false"`로 2.x 동작을 되돌릴 수 있습니다 |
| 내장 Helm 4 | 3.5 (Helm 4.2.0) | 3.4의 Helm 3.19.4와 렌더 결과가 달라질 수 있습니다. 특히 차트 기본값이 `null`인 키의 병합 규칙이 바뀌어 일부 차트가 업그레이드 직후 `OutOfSync`가 됩니다 |
| 리소스 단위 `argocd.argoproj.io/ignore-differences` 어노테이션 | 3.6 (#29616) | Application `spec.ignoreDifferences`를 고치지 않고도 리소스 매니페스트에 JSON Pointer 무시 규칙을 선언할 수 있습니다 |
| ApplicationSet `tpl` 함수 | 3.6 (#16302) | 생성기 파라미터 값을 문자열 안에서 Go 템플릿으로 한 번 더 렌더합니다 |
| `rollback` 권한 분리 | 3.6 (#28924) | Application 롤백을 별도 RBAC 권한으로 다룹니다 |
| OCI 생성기 | 3.6 (#26121) | OCI 아티팩트의 디렉터리·파일 구조로 Application을 생성합니다 |
| `SkipHealthCheck=true` 동기화 옵션 | 3.7.0-rc1 (#29623) | 웨이브가 리소스의 `Healthy`를 기다리지 않고 바로 다음 웨이브로 넘어갑니다. 3.6 브랜치가 잘린 뒤 머지돼 3.6.7에는 없습니다 |

지원 라인은 이렇게 정리됩니다.

| 라인 | 최신 패치 | 기준 |
|---|---|---|
| 3.6 | `3.6.7` (2026-12-15) | 내장 Helm 4.3.3, 12월 보안 패치 포함 |
| 3.5 | `3.5.13` (2026-12-15) | Helm 4.2 계열, 12월 보안 패치 포함 |
| 3.4 | `3.4.19` (2026-12-15) | Helm 3.19.4, 12월 보안 패치 포함 |
| 3.3 | `3.3.19` (2026-11-02) | 3.6 GA(2026-11-03)와 함께 지원 창 밖 |
| 3.7 | `3.7.0-rc1` (2026-12-16) | 프리릴리스, GA 일정은 2027-02-02 |

Argo CD 보안 정책은 "가장 최근 세 마이너만 보안·버그 패치를 받는다"고 못 박고 있습니다. 3.6이 GA가 된 순간 3.3은 패치 대상에서 빠졌고, 2.x는 받을 수 있는 패치가 없습니다. 12월 15일 패치도 `3.4.19`·`3.5.13`·`3.6.7` 세 릴리스에만 들어갔습니다.

### 1.3 애플리케이션 저장소와 배포 매니페스트 저장소

운영에서 첫 번째로 정할 것은 저장소 경계입니다. 애플리케이션 코드가 있는 저장소와 클러스터에 적용할 매니페스트가 있는 저장소를 나누고, Argo CD가 보는 것은 뒤쪽 하나로 두는 편이 안전합니다.

| 저장소 | 담는 것 | 쓰는 주체 | Argo CD의 접근 |
|---|---|---|---|
| 앱 소스 저장소 | 애플리케이션 코드, Dockerfile, 단위 테스트 | 개발자와 앱 CI | 읽지 않음 |
| 이미지 레지스트리 | 빌드된 이미지 태그 | 앱 CI | 렌더링 대상 아님 |
| 배포 매니페스트 저장소 | Kustomize·Helm 값, Application·ApplicationSet·AppProject | CI 봇과 플랫폼 팀 | `sourceRepos`로 허용된 것만 읽기 |
| 시크릿 | ExternalSecret·SealedSecret 같은 참조 매니페스트 | 플랫폼 팀 | 참조만 읽고 비밀값은 읽지 않음 |

이유는 다섯 가지입니다.

- **CI 무한 루프 방지**: 앱 저장소의 CI가 매니페스트를 커밋하고, 그 커밋이 다시 CI를 깨우면 루프가 됩니다. 배포 저장소를 분리하면 Argo CD만 그 저장소를 보고, CI는 한 방향으로만 씁니다.
- **권한 최소화**: 앱 CI에는 레지스트리 푸시와 배포 저장소 쓰기 권한만 주고, Argo CD에는 배포 저장소 읽기만 줍니다. 개발자는 클러스터 자격 증명을 받지 않습니다.
- **감사와 롤백**: 배포는 배포 저장소의 커밋 하나이고, 되돌리기는 커밋 되돌리기(revert)입니다. 누가 무엇을 언제 바꿨는지가 Git 이력에 남습니다.
- **repo-server의 영향 범위 축소**: repo-server는 추적하는 모든 저장소를 같은 사용자 권한으로 복제하고, 클론 안에 저장소 자격 증명과 Redis 비밀번호 같은 환경을 안고 돕니다. 12월 취약점 두 건이 모두 "repo-server에서 임의 명령 실행"이었던 이유이기도 합니다. Argo CD가 닿는 저장소를 배포 저장소로 좁히면 사고가 났을 때 읽힐 수 있는 것도 줄어듭니다.
- **repo-server 부하**: 렌더링할 매니페스트만 받으면 클론이 작고 렌더 시간이 짧습니다. 큰 모노레포를 쓴다면 ApplicationSet의 Git 디렉터리 생성기와 경로 기반 웹훅으로 범위를 나누고, CI가 최종 매니페스트를 렌더해 배포 저장소에 커밋하는 "Rendered Manifests" 패턴도 선택지입니다.

CI와 저장소 권한을 어떻게 나누는지는 [GitHub Actions CI/CD 보안과 최적화](/posts/github-actions-cicd-security-optimization/), 배포 저장소를 Terraform·OpenTofu 같은 IaC와 함께 관리하는 방법은 [Terraform·OpenTofu IaC 실무 설계](/posts/terraform-opentofu-iac-production-design/)에서 이어서 볼 수 있습니다.

## 2. App-of-Apps vs ApplicationSet

### 2.1 App-of-Apps의 한계와 쓰임새

App-of-Apps는 Application을 정의한 매니페스트 디렉터리를 또 하나의 Application이 가리키게 하는 패턴입니다. 루트 Application이 디렉터리의 Application 리소스를 동기화하면, 자식 Application들이 각자의 Git 경로를 동기화합니다. 부트스트래핑에는 여전히 유용합니다. AppProject와 ApplicationSet 컨트롤러 설정을 먼저 웨이브 0에 두고, 서비스 Application은 뒤 웨이브에 두는 식으로 의존 순서를 만들 수 있습니다.

하지만 Application 하나마다 YAML 한 장이 필요하고, 클러스터·환경마다 이름만 다른 매니페스트가 복제됩니다. 클러스터가 열 개를 넘어가면 Parameter를 사람이 맞춰 넣다가 실수가 생기고, 새 클러스터를 추가할 때 사람이 YAML을 여러 장 고쳐야 합니다.

### 2.2 ApplicationSet — 생성기와 Go 템플릿

ApplicationSet 컨트롤러는 Argo CD 2.3부터 기본 포함됐습니다. 생성기(generator)가 파라미터를 만들고, `template`이 파라미터를 받아 Application 리소스를 렌더하면, 컨트롤러가 그 Application을 만들고 갱신하고 필요 없는 것은 지웁니다. 생성기는 열 가지 남짓 있습니다.

| 생성기 | 파라미터 출처 | 전형적인 용도 |
|---|---|---|
| List | 리터럴 목록 | 소수의 고정 대상 |
| Cluster | Argo CD에 등록된 클러스터 | 레이블로 고른 클러스터 전체에 같은 애드온 배포 |
| Git (디렉터리·파일) | 저장소의 디렉터리 구조 또는 JSON/YAML 값 | 모노레포의 서비스별 Application |
| Matrix | 두 생성기의 모든 조합 | 서비스 × 클러스터 |
| Merge | 두 생성기의 값 병합 | 기본값 위에 환경별 값을 덮어쓰기 |
| SCM Provider·Pull Request | GitHub·GitLab API | 조직 저장소 전체, PR 미리보기 환경 |
| Cluster Decision Resource | 외부 커스텀 리소스 | Open Cluster Management 같은 외부 스케줄러 연동 |
| Plugin·OCI | HTTP RPC, OCI 아티팩트 | 사내 카탈로그, 버전 고정 아티팩트 |

실무에서 가장 많이 쓰는 조합은 Git 디렉터리 생성기와 Cluster 생성기의 Matrix입니다. `goTemplate: true`와 `goTemplateOptions: ["missingkey=error"]`를 함께 끄면 파라미터 이름을 잘못 썼을 때 빈 문자열이 아니라 오류로 드러납니다.

{% raw %}
```yaml
apiVersion: argoproj.io/v1alpha1
kind: ApplicationSet
metadata:
  name: services
  namespace: argocd
spec:
  goTemplate: true
  goTemplateOptions: ["missingkey=error"]
  generators:
    - matrix:
        generators:
          - git:
              repoURL: https://github.com/iinow/deploy-config.git
              revision: HEAD
              directories:
                - path: workloads/*
          - clusters:
              selector:
                matchLabels:
                  argocd.argoproj.io/secret-type: cluster
  template:
    metadata:
      name: '{{.path.basename}}-{{.name}}'
    spec:
      project: '{{index .metadata.labels "environment"}}'
      source:
        repoURL: https://github.com/iinow/deploy-config.git
        targetRevision: HEAD
        path: '{{.path.path}}'
      destination:
        server: '{{.server}}'
        namespace: '{{.path.basename}}'
      syncPolicy:
        syncOptions:
          - CreateNamespace=true
        automated:
          selfHeal: true
```
{% endraw %}

`{% raw %}{{.path.basename}}{% endraw %}`은 서비스 이름, `{% raw %}{{.name}}{% endraw %}`은 클러스터 이름입니다. 3.6에서 추가된 `tpl` 함수를 쓰면 생성기 값 안에 들어 있는 템플릿을 렌더할 수 있지만, 값이 데이터인지 템플릿인지 섞이므로 꼭 필요할 때만 씁니다.

```mermaid
flowchart TD
  A["Git 디렉터리 생성기<br/>workloads/*"] --> C["Matrix 생성기<br/>모든 조합 계산"]
  B["Cluster 생성기<br/>environment 레이블"] --> C
  C --> D["파라미터 조합<br/>path.basename × 클러스터 이름"]
  D --> E["템플릿 렌더<br/>Application CR 생성 · 갱신"]
  E --> F["staging Application"]
  E --> G["production Application"]
  F --> H["Application 컨트롤러<br/>Sync · Wave · Hook"]
  G --> H
```

### 2.3 실무 폴더 구조

배포 저장소는 이렇게 나누면 App-of-Apps와 ApplicationSet을 같은 원칙 위에 올릴 수 있습니다.

```text
deploy-config/
  apps/
    root.yaml                # App-of-Apps 루트 Application (projects → applicationsets 순서)
  projects/
    platform.yaml            # AppProject
  applicationsets/
    services.yaml            # Git Directory × Cluster Matrix
    addons.yaml              # Cluster 생성기 전용
  workloads/
    service-a/
      base/
      overlays/staging/
      overlays/production/
  clusters/
    staging/values.yaml
    production/values.yaml
  secrets/
    service-a/externalsecret.yaml
```

루트 Application은 `projects/`와 `applicationsets/`를 먼저 동기화하고, ApplicationSet이 만든 자식 Application은 각자 `workloads/` 아래 경로를 동기화합니다. 규모가 작으면 App-of-Apps 하나로, 클러스터·서비스가 늘어나면 루트 App-of-Apps가 ApplicationSet을 설치하는 혼합형이 안정적입니다.

### 2.4 템플릿 변경과 삭제를 다루는 법

ApplicationSet의 `template`을 바꾸면 그 변경이 만들어 둔 모든 Application에 전파됩니다. `automated`가 켜져 있으면 모든 서비스가 한꺼번에 동기화됩니다. 이때 쓸 수 있는 안전장치가 세 가지입니다.

- **`spec.syncPolicy.applicationsSync`**: `sync`(기본)는 생성·갱신·삭제 모두 허용합니다. `create-only`는 생성만, `create-update`는 갱신까지, `create-delete`는 삭제까지 허용합니다. 템플릿을 실험할 때는 `create-only`나 `create-update`가 유용합니다.
- **`preserveResourcesOnDeletion: true`**: ApplicationSet을 지워도 Application이 배포한 클러스터 리소스는 남깁니다. 기본은 `false`라 ApplicationSet을 지우면 Application에 붙은 `resources-finalizer.argocd.argoproj.io`가 함께 동작해 배포된 리소스까지 지워집니다. `kubectl delete --cascade=orphan`으로 ApplicationSet만 지워도 Application의 finalizer는 남아 있어 리소스는 결국 지워집니다.
- **점진적 동기화**: `strategy.type: RollingSync`와 `matchExpressions`로 레이블이 붙은 Application을 묶어 그룹 단위로 `maxUpdate`만큼만 갱신합니다. 카나리아·블루/그린이나 플래그 기반 배포와 함께 쓰는 패턴은 [Feature Flag와 점진적 배포 실무 설계](/posts/feature-flags-progressive-delivery-design/)에서 이어서 볼 수 있습니다.

## 3. Sync Policy·Phase·Hook·Wave

### 3.1 자동 동기화 정책

`spec.syncPolicy.automated`는 세 필드를 받습니다. `prune`은 Git에서 사라진 리소스를 자동으로 지우고, `selfHeal`은 클러스터에서 누군가 바꾼 리소스를 Git 상태로 되돌리며, `allowEmpty`는 렌더 결과가 비었을 때 프룬까지 허용합니다. 셋 다 기본값은 `false`입니다. `automated.enabled`를 명시해 켜고 끌 수도 있는데, `enabled`가 `null`이면 `automated: {}`와 같은 의미입니다.

| 필드 | 기본값 | 켰을 때의 동작 | 운영 메모 |
|---|---|---|---|
| `prune` | `false` | Git에서 사라진 리소스를 지운다 | 프로덕션에서는 `Prune=confirm`·`PruneLast=true`와 함께 쓴다 |
| `selfHeal` | `false` | 라이브 드리프트를 되돌린다 | HPA나 오퍼레이터가 쓰는 필드는 `ignoreDifferences`로 먼저 정리한다 |
| `allowEmpty` | `false` | 렌더 결과가 비었을 때도 프룬한다 | 경로 오타 한 번으로 전체가 지워지지 않게 신중히 켠다 |
| `retry.limit`·`backoff` | 없음 | 실패한 Sync를 지수 백오프로 재시도한다 | `limit: -1`은 무한 재시도라 프로덕션에서는 위험하다 |

자동 프룬을 켠 시스템에서는 네임스페이스처럼 중요한 리소스에 `argocd.argoproj.io/sync-options: Prune=confirm`을 걸어 두는 편이 좋습니다. 삭제가 실행되기 전에 UI·CLI 또는 `argocd.argoproj.io/deletion-approved` 어노테이션으로 확인을 받습니다. `PruneLast=true`는 프룬을 마지막 암묵적 웨이브로 미루고, `PrunePropagationPolicy`는 `foreground`(기본)·`background`·`orphan` 중 전파 정책을 고릅니다.

### 3.2 단계, 훅, 웨이브

Sync는 거친 순서를 **단계(phase)** 로, 같은 단계 안의 세부 순서를 **웨이브(wave)** 로 정합니다. 훅은 `argocd.argoproj.io/hook` 어노테이션으로 지정합니다.

| 훅 | 실행 시점 | 용도 |
|---|---|---|
| `PreSync` | 매니페스트 적용 전 | DB 마이그레이션, 사전 점검 |
| `Sync` | 모든 `PreSync` 성공 후, 매니페스트와 함께 | 초기화 작업 |
| `PostSync` | 모든 `Sync`가 성공하고 리소스가 `Healthy`인 뒤 | 스모크 테스트, 알림 |
| `SyncFail` | Sync 실패 시 | 정리, 실패 알림 |
| `PreDelete` | Application이 삭제되기 전 | 백업, 외부 자원 정리 (일반 Sync·프룬에서는 실행되지 않음) |
| `PostDelete` | Application 리소스가 모두 삭제된 뒤 | 잔여 자원 정리 (v2.10+) |
| `Skip` | 적용하지 않음 | 조건부로 빼고 싶은 매니페스트 |

훅은 선택적 동기화(selective sync)에서는 실행되지 않습니다. 훅 정리는 `argocd.argoproj.io/hook-delete-policy`로 정하는데, `HookSucceeded`, `HookFailed`, `BeforeHookCreation`(지정하지 않으면 기본)이 있습니다. 훅 Job에는 `ttlSecondsAfterFinished`를 쓰지 않는 편이 좋습니다. Argo CD가 Job을 읽어 성공 여부를 판단하는데, 쿠버네티스가 먼저 지워 버리면 없는 훅을 기다리다 Sync가 멈출 수 있습니다.

웨이브는 `argocd.argoproj.io/sync-wave` 어노테이션에 정수를 적습니다. 기본은 0이고 음수도 됩니다. Argo CD는 **단계 → 웨이브 → 종류(Kind) → 이름** 순으로 정렬합니다. 웨이브 사이에는 기본 2초의 지연이 있고 `ARGOCD_SYNC_WAVE_DELAY` 환경 변수로 바꿉니다. 각 웨이브는 리소스가 `Healthy`가 돼야 다음 웨이브로 넘어가는데, 영원히 건강해지지 않는 리소스가 있으면 뒤 웨이브가 모두 막힙니다. 3.7.0-rc1의 `SkipHealthCheck=true`는 이 대기를 건너뛰는 옵션이고, 3.6.7에는 없습니다. `argocd.argoproj.io/ignore-healthcheck`는 Application 상태 집계에서만 빠질 뿐 웨이브 대기에는 영향이 없습니다.

프룬은 생성 순서의 역순입니다. 높은 웨이브의 리소스부터 지우고, 한 웨이브에서 실패하면 더 낮은 웨이브는 처리하지 않습니다.

### 3.3 DB 마이그레이션 Job과 스모크 테스트

가장 흔한 조합은 `PreSync` 웨이브 -1의 마이그레이션 Job과 `PostSync`의 스모크 테스트 Job입니다. 마이그레이션은 애플리케이션이 새 스키마를 기대하기 전에 끝나야 하고, 스모크 테스트는 모든 웨이브가 건강해진 뒤에 돌아야 합니다.

```yaml
apiVersion: batch/v1
kind: Job
metadata:
  name: db-migrate
  namespace: payment
  annotations:
    argocd.argoproj.io/hook: PreSync
    argocd.argoproj.io/hook-delete-policy: HookSucceeded
    argocd.argoproj.io/sync-wave: "-1"
spec:
  backoffLimit: 1
  activeDeadlineSeconds: 600
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: migrate
          image: ghcr.io/iinow/payment-migrator:1.42.0
          args: ["migrate", "--to", "latest"]
---
apiVersion: batch/v1
kind: Job
metadata:
  name: smoke-test
  namespace: payment
  annotations:
    argocd.argoproj.io/hook: PostSync
    argocd.argoproj.io/hook-delete-policy: HookSucceeded
    argocd.argoproj.io/sync-wave: "5"
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 300
  template:
    spec:
      restartPolicy: Never
      containers:
        - name: smoke
          image: ghcr.io/iinow/payment-smoke:1.42.0
          args: ["--base-url", "http://payment-api.payment.svc.cluster.local"]
```

여기서 짚어 둘 점이 있습니다. Argo CD는 훅 Job이 **0으로 끝났는지**만 봅니다. 마이그레이션이 0으로 끝났는데 DB 상태가 애플리케이션 기대와 다르면 Argo CD는 그냥 다음 웨이브로 넘어갑니다. 마이그레이션 자체의 멱등성과 사전 점검, 롤백 가능성을 도구(Flyway·Liquibase·goose 등)에 맡기고, 스키마 변경은 확장-수축(expand-contract) 순서로 나눠야 합니다. 헬스 체크 종류와 리소스 요청·제한은 [Kubernetes Probe와 리소스 설계](/posts/k8s-probes-and-resources-design/)에서 이어서 정리했고, Pod가 종료되는 동안 연결을 정리하는 순서는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)를 참고하세요.

```mermaid
sequenceDiagram
  participant C as Argo CD 컨트롤러
  participant K as 대상 클러스터
  participant J as PreSync 마이그레이션 Job
  participant S as PostSync 스모크 테스트 Job
  C->>J: PreSync · 웨이브 -1 적용
  J-->>C: Job 완료 exit 0
  C->>K: Sync 웨이브 0 Namespace · ConfigMap
  K-->>C: Healthy 확인 후 다음 웨이브
  C->>K: Sync 웨이브 1 Deployment · Service
  K-->>C: Healthy 확인
  C->>S: PostSync 스모크 테스트 적용
  S-->>C: Job 완료 exit 0
  Note over C: 실패하면 SyncFail 훅 실행 · 프룬은 웨이브 역순
```

## 4. Diffing·Drift·Server-Side Apply

### 4.1 동기화 직후에 다시 `OutOfSync`가 되는 이유

방금 Sync를 마쳤는데 `OutOfSync`가 뜨는 경우는 대개 버그가 아니라 의도된 동작을 Argo CD가 모르는 경우입니다. 매니페스트에 스펙에 없는 필드가 있어 쿠버네티스가 버리는 경우, 뮤테이팅 웹훅이나 컨트롤러가 필드를 바꾸는 경우, Helm의 `randAlphaNum`처럼 렌더마다 값이 달라지는 경우, HPA가 `spec.metrics` 순서를 바꾸는 경우(kubernetes#74099) 등입니다. 이 필드들은 `ignoreDifferences`로 대조에서 빼거나, HPA처럼 소유자가 분명한 필드는 관리자(manager) 단위로 무시합니다.

### 4.2 `ignoreDifferences`와 `RespectIgnoreDifferences`

`spec.ignoreDifferences`는 `jsonPointers`(RFC 6902 JSON Pointer), `jqPathExpressions`(JQ), `managedFieldsManagers`를 받습니다. 경로에 `/`가 있으면 `~1`로 바꿔 씁니다. 예를 들어 `node-role.kubernetes.io/worker` 레이블은 `/metadata/labels/node-role.kubernetes.io~1worker`입니다.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: payment-api
  namespace: argocd
spec:
  ignoreDifferences:
    - group: apps
      kind: Deployment
      jsonPointers:
        - /spec/replicas
    - group: '*'
      kind: '*'
      managedFieldsManagers:
        - kube-controller-manager
  syncPolicy:
    syncOptions:
      - RespectIgnoreDifferences=true
```

기본적으로 `ignoreDifferences`는 **Diff 계산에만** 쓰입니다. Sync 단계에서 Argo CD는 원하는 상태를 그대로 적용하고, 패치는 라이브 상태·원하는 상태·`last-applied-configuration`의 3방향 병합으로 계산됩니다. 그래서 Git에 적힌 `spec.replicas: 3`이 HPA가 5로 키워 둔 값을 다시 3으로 덮어쓸 수 있습니다. `RespectIgnoreDifferences=true`를 켜면 무시 필드를 Sync 직전에 원하는 상태에서 빼고 적용합니다. 단, 이 옵션은 리소스가 클러스터에 이미 있을 때만 동작합니다. 처음 만드는 리소스는 원하는 상태 그대로 적용됩니다.

3.6에서는 리소스 매니페스트에 직접 `argocd.argoproj.io/ignore-differences` 어노테이션을 붙일 수 있게 됐습니다. 이 어노테이션은 `jsonPointers`만 지원하고, 같은 리소스·종류에 걸린 `spec.ignoreDifferences` 항목과 병합되며 겹치면 더 넓은 규칙이 이깁니다. ApplicationSet이 만든 Application 중 일부에만 규칙을 걸고 싶을 때 유용합니다.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: payment-api
  annotations:
    argocd.argoproj.io/ignore-differences: |
      jsonPointers:
      - /spec/replicas
```

### 4.3 HPA 충돌 방지

HPA는 `Deployment`·`StatefulSet`의 `spec.replicas`를 직접 씁니다. Argo CD가 이 필드를 Git 값과 계속 비교하면 앱이 영원히 `OutOfSync`로 보이고, `selfHeal`이 켜져 있으면 HPA가 올린 레플리카를 Git 값으로 되돌리며 서로 싸웁니다. 두 가지를 함께 거는 것이 정석입니다.

- `ignoreDifferences`에 `Deployment`와 `StatefulSet`의 `/spec.replicas`를 넣고,
- `RespectIgnoreDifferences=true`로 Sync 때도 그 필드를 덮어쓰지 않게 합니다.

`managedFieldsManagers: [kube-controller-manager]`로 HPA가 소유한 필드를 통째로 무시하는 방법도 있지만, 같은 관리자가 쓰는 다른 필드까지 함께 빠질 수 있어 범위가 넓습니다. `spec.replicas`를 명시적으로 지정하는 쪽이 읽기 쉽습니다. HPA와 KEDA·Karpenter의 동작, `spec.metrics` 정렬 문제는 [Kubernetes 오토스케일링 실무 설계](/posts/k8s-autoscaling-hpa-keda-karpenter-design/)에서 다뤘습니다.

### 4.4 Server-Side Apply, Replace, Force

적용 방식도 운영에서 자주 부딪히는 선택입니다.

| 옵션 | 실행되는 명령 | 쓰는 시점 | 주의 |
|---|---|---|---|
| 기본 | `kubectl apply` (클라이언트 사이드) | 일반 리소스 | `last-applied-configuration` 어노테이션이 262144바이트를 넘으면 실패 |
| `ServerSideApply=true` | `kubectl apply --server-side --force-conflicts` | 큰 CRD·CR, 다른 도구와 필드 소유권을 나눠 관리할 때 | 필드 소유자가 `argocd-controller`로 기록됨. 부분 매니페스트는 `Validate=false` 필요 |
| `Replace=true` | `kubectl replace` 또는 `kubectl create` | 어노테이션 한계를 넘는 큰 리소스의 대안 | 리소스가 재생성돼 장애가 날 수 있음. **`ServerSideApply=true`보다 우선함** |
| `Force=true` | `kubectl delete` 후 `create` | Job처럼 매번 다시 만들어야 할 때 | `Replace=true`와 함께 쓰거나 클라이언트 사이드 적용에서만 동작. `ServerSideApply`에서는 무시되고 `--force-conflicts`만 적용됨 |

Server-Side Apply는 `kubectl.kubernetes.io/last-applied-configuration` 어노테이션을 쓰지 않으므로 262144바이트 한계가 사라집니다. Gateway API 같은 큰 CRD나 대형 CR을 다룰 때 사실상 필수이고, 클라이언트 사이드 적용에서 넘어올 때는 `ClientSideApplyMigration`(기본 켜짐)이 기존 관리자의 필드 소유권을 `argocd-controller`로 옮겨 줍니다. 다만 `ServerSideApply`는 `--force-conflicts`로 적용하므로, 다른 컨트롤러와 같은 필드를 다투면 조용히 빼앗을 수 있습니다. HPA의 `spec.replicas`처럼 소유자가 다른 필드는 4.3절처럼 `ignoreDifferences`로 먼저 정리해야 합니다. 큰 CRD를 다루는 예는 [Kubernetes Gateway API 실무 설계](/posts/kubernetes-gateway-api-design/)에서 확인할 수 있습니다.

```yaml
spec:
  syncPolicy:
    syncOptions:
      - ServerSideApply=true
      - RespectIgnoreDifferences=true
      - PruneLast=true
```

## 5. 시크릿 관리 전략

### 5.1 Argo CD 공식 권고 — 목적지 클러스터에서 주입한다

Argo CD 문서는 시크릿을 채우는 방식을 두 갈래로 나누고, **목적지 클러스터에서 주입하는 쪽을 강력히 권장**합니다. External Secrets Operator, Sealed Secrets, Secrets Store CSI Driver, Vault Secrets Operator가 여기에 속합니다. 반대로 argocd-vault-plugin(AVP)이나 KSOPS처럼 매니페스트 생성 시점에 Argo CD가 비밀값을 끼워 넣는 방식은 권장하지 않습니다. 이유는 보안과 사용성 두 가지입니다.

1. **보안**: 목적지 주입이면 Argo CD가 비밀값에 접근할 필요가 없습니다. 반면 생성 시점 주입은 Argo CD가 비밀값을 다뤄야 하고, Argo CD는 **렌더된 매니페스트를 Redis 캐시에 평문으로 저장**하며 그 결과가 repo-server의 gRPC API로도 노출됩니다. Redis나 repo-server에 접근할 수 있는 사람은 비밀값도 읽습니다.
2. **사용성**: 목적지 주입은 비밀값 갱신이 앱 Sync와 분리됩니다. 생성 시점 주입은 시크릿이 바뀔 때마다 매니페스트가 바뀌어, 상관없는 릴리스에 Secret 변경이 섞여 적용될 수 있습니다.

생성 시점 주입을 피할 수 없다면 Argo CD 문서는 Redis와 repo-server에 대한 NetworkPolicy로 직접 접근을 막고, Argo CD를 다른 앱이 없는 전용 클러스터에 두라고 권합니다. "Rendered Manifests" 패턴과도 맞지 않는다는 점도 기억해 둡니다.

```mermaid
flowchart TD
  A["시크릿을 어디서 주입할까"] --> B{"클러스터 밖에<br/>비밀 저장소가 있는가"}
  B -->|"예"| C["External Secrets Operator<br/>external-secrets.io/v1"]
  B -->|"아니요"| D{"암호문을 Git에 두고<br/>클러스터에서 복호화할까"}
  D -->|"예"| E["Sealed Secrets<br/>또는 Secrets Store CSI Driver"]
  D -->|"아니요"| F{"매니페스트 생성 시점 주입이<br/>꼭 필요한가"}
  F -->|"예"| G["AVP · KSOPS 사용<br/>Redis 평문 캐시 · NetworkPolicy 필수"]
  F -->|"아니요"| H["비밀값은 Git 밖에서 관리<br/>매니페스트는 참조만"]
```

### 5.2 External Secrets Operator — `external-secrets.io/v1`

ESO는 Vault·AWS Secrets Manager·GCP Secret Manager 같은 외부 저장소의 값을 클러스터 안 `Secret`으로 동기화하는 오퍼레이터입니다. `v1.0.0`이 2025-11-07 GA가 됐고, 2026-12-18 `v3.0.0`이 나오며 `v1beta1`을 완전히 제거했습니다. 이제 매니페스트는 `external-secrets.io/v1`만 써야 합니다. Argo CD는 `ExternalSecret`이라는 참조 매니페스트만 관리하고, 비밀값이 담긴 `Secret`은 대상 클러스터의 ESO가 만듭니다.

```yaml
apiVersion: external-secrets.io/v1
kind: ClusterSecretStore
metadata:
  name: vault-backend
spec:
  provider:
    vault:
      server: https://vault.internal
      path: kv
      version: v2
      auth:
        kubernetes:
          mountPath: kubernetes
          role: external-secrets
          serviceAccountRef:
            name: external-secrets
            namespace: external-secrets
---
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: payment-db
  namespace: payment
spec:
  refreshInterval: 1h
  secretStoreRef:
    name: vault-backend
    kind: ClusterSecretStore
  target:
    name: payment-db-credentials
    creationPolicy: Owner
  data:
    - secretKey: password
      remoteRef:
        key: payment/db
        property: password
```

`refreshInterval`마다 ESO가 외부 저장소를 다시 읽어 `Secret`을 갱신합니다. `target.creationPolicy: Owner`는 ESO가 만든 `Secret`을 ExternalSecret이 소유하게 해 ExternalSecret을 지우면 `Secret`도 정리되게 합니다. `Application` 입장에서는 ExternalSecret 매니페스트만 Sync하면 되므로 매니페스트 생성 시점 주입과 달리 Argo CD 캐시에 비밀값이 남지 않습니다. Sync 순서는 PreSync 훅이나 웨이브로 맞추되, ESO가 `Secret`을 만드는 데 걸리는 시간은 Argo CD의 훅 완료 판정과 별개라는 점을 기억해야 합니다.

### 5.3 Sealed Secrets와 Secrets Store CSI Driver

**Sealed Secrets**는 컨트롤러의 공개 키로 비밀값을 암호화해 `SealedSecret` 리소스로 Git에 커밋하고, 클러스터 안 컨트롤러가 개인 키로 풀어 `Secret`을 만듭니다. 외부 저장소가 없어도 되고 Git에 커밋할 수 있는 암호문이 남는다는 장점이 있습니다. 대신 컨트롤러 개인 키를 잃으면 복호화할 수 없고, 키를 교체하면 기존 `SealedSecret`을 다시 암호화해야 하며, 범위(strict·namespace-wide·cluster-wide)를 좁게 잡아야 다른 네임스페이스로 옮겨 쓰지 못합니다. 최신 릴리스는 `v0.41.2`(2026-10-26)입니다.

**Secrets Store CSI Driver**는 외부 저장소의 비밀값을 파드 볼륨으로 마운트합니다. 기본은 쿠버네티스 `Secret` 객체를 만들지 않고, `syncSecret.enabled=true`일 때만 `Secret`도 함께 만듭니다. `rotationPollInterval`로 갱신을 폴링하며, 각 노드의 node plugin이 저장소에 접근합니다. TLS 인증서 파일이나 자격 증명 파일처럼 파일로 읽는 값에 잘 맞고, 환경 변수로 받는 앱이라면 `syncSecret`을 켜야 합니다. 인증서 회전과 mTLS는 [TLS·mTLS·cert-manager 실무 설계](/posts/tls-mtls-cert-manager-production-design/)에서 이어서 볼 수 있습니다.

### 5.4 생성 시점 주입 플러그인과 SOPS의 트레이드오프

AVP(argocd-vault-plugin)는 Application에 붙인 어노테이션을 보고 플러그인이 렌더 시점에 Vault 값을 치환합니다. KSOPS는 SOPS로 암호화된 파일을 플러그인이 렌더 시점에 복호화합니다. 둘 다 편리하지만 결과물이 평문 매니페스트로 Redis에 캐시되고 repo-server API로 노출된다는 구조적 위험이 남습니다. 이 방식을 유지한다면 최소한 다음은 해야 합니다.

- Redis와 repo-server(그리고 Source Hydrator를 쓴다면 commit-server)에 NetworkPolicy로 직접 접근을 막습니다.
- Argo CD를 다른 워크로드가 없는 전용 클러스터에 둡니다.
- 매니페스트·로그에 비밀값이 남지 않게 하고, 플러그인이 쓰는 저장소 토큰을 주기적으로 회전합니다.

SOPS(age·KMS)로 Git 파일 자체를 암호화하는 방식은 "비밀값이 Git에 있지만 암호문"이라는 점에서 Sealed Secrets와 비슷합니다. 그러나 Argo CD에서 복호화하는 순간 평문 매니페스트가 Redis로 들어갑니다. Git diff에서 값이 암호문이라 리뷰가 어렵고, age 키나 KMS 권한을 어느 클러스터·팀에 줄지도 정해야 합니다. 반대로 목적지 클러스터에서 ESO가 KMS·Vault에서 직접 읽게 하면 Argo CD는 암호문조차 다루지 않습니다. 시크릿 갱신은 대개 파드 재시작이나 롤링 업데이트를 부릅니다. 환경 변수로 받는 값은 재시작 전까지 바뀌지 않으므로, 무중단 교체 순서는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)를 기준으로 잡습니다.

| 방식 | 비밀값 저장 위치 | Argo CD가 평문을 보나 | 갱신 | 잘 맞는 경우 |
|---|---|---|---|---|
| ESO (`external-secrets.io/v1`) | Vault·클라우드 저장소 | 아니요 | `refreshInterval` | 외부 비밀 저장소가 있는 표준 구성 |
| Sealed Secrets | Git의 `SealedSecret` | 아니요 | 새 `SealedSecret` 커밋 | 외부 저장소 없이 Git만 쓸 때 |
| Secrets Store CSI Driver | 외부 저장소 (볼륨 마운트) | 아니요 | `rotationPollInterval` | 파일로 읽는 인증서·자격 증명 |
| AVP·KSOPS | Vault 또는 Git의 SOPS 파일 | 예 (Redis 캐시) | 매니페스트 변경 시 | 마이그레이션이 끝날 때까지의 한시적 선택 |

## 6. RBAC·AppProject·2026년 12월 보안 패치

### 6.1 AppProject로 경계를 만든다

모든 Application은 하나의 AppProject에 속합니다. 지정하지 않으면 `default` 프로젝트인데, 이 프로젝트는 생성 시점에 `sourceRepos: ['*']`, 모든 클러스터·네임스페이스, 모든 종류의 리소스를 허용합니다. `default`는 고치되 삭제는 할 수 없으므로, 프로덕션에서는 팀·서비스별 AppProject를 만들고 `default`의 권한을 비우거나 최소화합니다.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AppProject
metadata:
  name: payments
  namespace: argocd
spec:
  sourceRepos:
    - https://github.com/iinow/deploy-config.git
  destinations:
    - server: https://kubernetes.default.svc
      namespace: payments-*
  clusterResourceWhitelist: []
  namespaceResourceBlacklist:
    - group: rbac.authorization.k8s.io
      kind: RoleBinding
  roles:
    - name: deployer
      policies:
        - p, proj:payments:deployer, applications, get, payments/*, allow
        - p, proj:payments:deployer, applications, sync, payments/*, allow
```

`sourceRepos`는 `*`(한 경로 세그먼트)와 `**`(하위 경로 전체) 글롭을 지원하고 `!`로 제외할 수 있습니다. 모든 저장소를 허용하는 `*`는 피하고, 저장소 URL과 브랜치·경로를 가능한 한 구체적으로 적습니다. `clusterResourceWhitelist`를 비우면 클러스터 범위 리소스(ClusterRole, CRD, Namespace 등)는 아예 만들 수 없습니다. `namespaceResourceBlacklist`로 RoleBinding·ServiceAccount처럼 권한 상승에 쓰일 수 있는 종류를 막습니다. AppProject의 `roles`는 그 프로젝트 안에서만 유효한 RBAC 역할을 만듭니다.

### 6.2 `argocd-rbac-cm`과 검증 명령

인증된 사용자에게 기본으로 주는 권한은 `policy.default`로 정합니다. **`policy.default: role:readonly`** 를 기본값으로 두는 편이 안전합니다. 기본 정책으로 주어진 권한은 `deny` 규칙으로 막을 수 없기 때문에, 넓게 열어 두면 좁히기가 어렵습니다. 권한은 `policy.csv`에 `p, <주체>, <리소스>, <액션>, <객체>, <효과>` 형식으로 적습니다. `deny`는 같은 대상을 허용하는 규칙이 있어도 우선합니다.

3.0 이후의 변화를 RBAC 문법에 반영하면 이렇습니다.

- `applications`의 `update`·`delete`는 Application 자체에만 적용됩니다. 그 Application이 만든 하위 리소스의 수정·삭제는 `update/*/Deployment/payments/payment-api`처럼 `<액션>/<그룹>/<종류>/<네임스페이스>/<이름>` 패턴으로 따로 부여합니다.
- `logs, get`은 3.0부터 기본으로 강제됩니다. 파드 로그를 보게 하려면 역할에 `logs, get`을 명시합니다.
- 3.6은 롤백을 별도 권한으로 분리했습니다. `sync` 권한만으로는 롤백하지 못하게 하려면 이 분리를 활용합니다.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: argocd-rbac-cm
  namespace: argocd
data:
  policy.default: role:readonly
  policy.csv: |
    g, iinow:platform, role:platform-admin
    p, role:platform-admin, applications, get, */*, allow
    p, role:platform-admin, applications, sync, */*, allow
    p, role:platform-admin, applications, create, payments/*, allow
    p, role:platform-admin, applications, update, payments/*, allow
    p, role:platform-admin, applications, update/*, payments/*, allow
    p, role:platform-admin, logs, get, payments/*, allow
    p, role:payments-deployer, applications, get, payments/*, allow
    p, role:payments-deployer, applications, sync, payments/*, allow
```

정책을 적용하기 전에 `argocd admin settings rbac validate`로 문법을 검사하고, `argocd admin settings rbac can`으로 특정 주체의 권한을 확인합니다. 이 명령은 로컬 파일이나 클러스터의 `argocd-rbac-cm`을 그대로 읽을 수 있어, 권한 변경을 CI에서 검증하는 데도 쓸 수 있습니다.

```bash
argocd admin settings rbac validate \
  --policy-file argocd-rbac-cm.yaml

argocd admin settings rbac can iinow:platform sync applications 'payments/payment-api' \
  --namespace argocd

argocd admin settings rbac can iinow:platform delete applications 'payments/payment-api' \
  --namespace argocd
```

### 6.3 2026년 12월 보안 패치 두 건과 Helm `$ref`

2026년 12월 15일 공개된 두 취약점은 모두 repo-server(Source Hydrator를 쓰면 commit-server까지)에서 임의 명령을 실행할 수 있는 경로였습니다. 공통점은 "저장소에 파일을 넣을 수 있거나 Application 조회 권한이 있으면 시도할 수 있다"는 것입니다.

| 항목 | `GHSA-43vj-mr2c-f2gw` | `GHSA-32j2-vqvw-hj3m` |
|---|---|---|
| 심각도 | Critical, CVSS 9.9 | Critical, CVSS 9.9 |
| 무엇이 뚫리나 | Kustomize `helmCharts`의 `releaseName`을 `--post-renderer=/bin/sh`로 보내 `helm template`에 인자로 주입합니다. Helm 3가 셸을 후처리기로 실행하고 렌더된 차트를 표준 입력으로 넘기면, 차트 템플릿의 명령 치환이 실행됩니다 | 저장소 안 `.git`을 가리키는 심볼릭 링크를 커밋합니다. repo-server가 `kustomization.yaml`·Helm 의존성 마커를 다시 쓰거나 commit-server가 하이드레이션 파일을 쓸 때 링크를 따라 `.git`의 `HEAD`·`config`를 덮어씁니다. 그러면 Git이 클론을 bare 저장소로 오인하고 커밋된 설정의 명령을 다음 fetch에서 실행합니다 |
| 조건 | `kustomize.buildOptions`의 `--enable-helm`, 렌더러 Helm 3, Application 하나에 대한 `applications,get` 권한(예: `role:readonly`). `GetManifestsWithFiles`로 업로드한 파일로 매니페스트 생성 중에 실행되며 Sync는 필요 없습니다 | 1.8.0 이상. Kustomize 경로(Application 조회 + 추적 저장소 아무 브랜치에 푸시), Helm 경로(Helm 소스를 쓰는 Application 둘이 같은 저장소를 추적할 때 경쟁), Source Hydrator 경로(하이드레이션 브랜치에 푸시, 베타 기능이고 기본 꺼짐) |
| 영향 범위 | v2.1.0 이상(2.x는 패치 없음), 3.0.0~3.4.18 / 3.5.0~3.5.12 / 3.6.0~3.6.6 | v1.8.0 이상(v1.7.14 이하 영향 없음), 3.0.0~3.4.18 / 3.5.0~3.5.12 / 3.6.0~3.6.6 |
| 패치 | 3.4.19, 3.5.13, 3.6.7 — kustomize용 helm 래퍼가 `--post-renderer`·`--post-renderer-args`를 거부하고 release 이름을 검증합니다 | 3.4.19, 3.5.13, 3.6.7 — Git이 명시적으로 지정된 bare 저장소만 쓰도록 설정하고 이미지의 시스템 gitconfig에도 반영합니다 |
| 우회 | `--enable-helm`을 빼거나, Kustomize 5.8.2 이상으로 교체. Helm 4는 실행 파일을 post-renderer로 받지 않고 플러그인 이름만 받으므로 3.5+ 기본 구성은 이 경로가 성립하지 않습니다. 3.4는 Helm 3.19.4를 포함합니다 | repo-server와 commit-server의 `/etc/gitconfig`에 `[safe] bareRepository = explicit` 설정을 마운트합니다. Git LFS 필터가 있으면 기존 설정을 유지합니다 |

두 취약점 모두 패치를 적용하지 않으면 "한 번의 push"나 "읽기 전용 계정"으로도 성립합니다. 반대로 얘기하면, 저장소에 쓰는 사람과 Application을 조회하는 사람의 범위를 좁히는 것만으로도 영향은 줄어듭니다. 다만 근본 해결은 패치이고, 3.4.19·3.5.13·3.6.7이 이 두 건을 모두 고친 릴리스입니다.

세 번째 패치는 Helm 자체의 문제였습니다. `GHSA-93vf-7wpc-3qjq`(Medium)는 `values.schema.json`의 외부 `$ref`(`http://`, `https://`, `file://`)를 해석하면서 메모리가 고갈되거나 제한적인 블라인드 SSRF가 가능한 문제입니다. Helm v4 4.3.2 이하와 v3 3.22.1 이하가 영향을 받고, Helm 4.3.3·3.22.2에서 외부 `$ref` 자체를 거부하도록 막혔습니다. Argo CD는 12월 10일 `3.6.6`에서 내장 Helm을 4.3.2에서 4.3.3으로 올려 이 수정을 가져왔습니다. 이 때문에 차트 스키마가 외부 URL을 참조하고 있었다면 매니페스트 생성이 `external schema $ref resolution is not supported: <url>`로 실패할 수 있습니다. 차트에 정의를 포함시키는 것이 정답이고, 차트를 고칠 수 없을 때만 `spec.source.helm.skipSchemaValidation: true`를 쓰는데 이는 외부 참조뿐 아니라 차트 값 스키마 검증 전체를 끕니다.

### 6.4 업그레이드·운영 체크리스트

- [ ] `argocd version`으로 서버·CLI 버전과 번들된 Helm·Kustomize 버전을 확인한다. 3.6.7, 3.5.13, 3.4.19 중 하나가 아니라면 지금 올린다.
- [ ] 업그레이드는 매니페스트 전체를 `kubectl apply -n argocd --server-side --force-conflicts -f ...`로 적용한다. Argo CD CRD가 커서 클라이언트 사이드 적용 한계를 넘기 때문이다.
- [ ] 바로 올릴 수 없다면 임시 조치를 한다. `kustomize.buildOptions`에서 `--enable-helm`을 빼고, repo-server와 commit-server에 `safe.bareRepository = explicit` gitconfig를 마운트하고, 추적 저장소에 푸시할 수 있는 계정과 `applications,get` 권한을 좁힌다.
- [ ] 직접 빌드한 Helm·Kustomize 바이너리나 `kustomize.path.<version>` 설정이 있는지 확인한다. 있으면 패치된 버전(Helm 4.3.3·3.22.2, Kustomize 5.8.2 이상)으로 바꾼다.
- [ ] `values.schema.json`에 외부 `$ref`를 쓰는 차트를 3.6.6 이상으로 올리기 전에 `helm template`으로 미리 검증한다.
- [ ] `default` AppProject의 권한을 비우고, 팀·서비스별 AppProject에 `sourceRepos`·`destinations`·`clusterResourceWhitelist`를 명시한다.
- [ ] `argocd-rbac-cm`에 `policy.default: role:readonly`를 두고, `update`·`delete`·`logs`·`rollback`을 필요한 역할에만 따로 부여한 뒤 `argocd admin settings rbac can`으로 확인한다.
- [ ] repo-server와 Redis에 NetworkPolicy를 걸고, 가능하면 Argo CD 전용 관리 클러스터를 분리한다.
- [ ] 시크릿은 목적지 클러스터 주입(ESO `external-secrets.io/v1`, Sealed Secrets, CSI)으로 옮긴다. AVP·KSOPS를 유지한다면 5.4절의 완화 조치를 적용한다.
- [ ] HPA가 쓰는 `spec.replicas` 등은 `ignoreDifferences`와 `RespectIgnoreDifferences=true`로 Sync 단계까지 보호한다.
- [ ] 큰 CRD·CR은 `ServerSideApply=true`로 적용하고, `Replace=true`가 `ServerSideApply`보다 우선한다는 점을 팀에 공유한다.
- [ ] 배포 전에는 DB 마이그레이션을 `PreSync` Job으로, 스모크 테스트를 `PostSync` Job으로 두고, 훅 Job에 `ttlSecondsAfterFinished`를 쓰지 않는다.
- [ ] ApplicationSet을 쓸 때는 `goTemplateOptions: ["missingkey=error"]`와 `applicationsSync`·`preserveResourcesOnDeletion` 정책을 정하고, 템플릿 변경이 모든 서비스에 전파된다는 점을 안다.

---

GitOps의 가치는 "클러스터에 무엇이 적용됐는지가 Git 이력으로 설명된다"는 데 있습니다. 그 약속을 지키려면 저장소와 권한의 경계를 먼저 그리고, ApplicationSet과 웨이브로 배포 순서를 선언하고, 드리프트는 `ignoreDifferences`와 Server-Side Apply로 다스려야 합니다. 그리고 2026년 12월의 두 건처럼 조건이 낮은 repo-server 취약점은 패치가 공개된 뒤 며칠 안에 공격 코드가 나올 수 있으므로, `3.6.7`·`3.5.13`·`3.4.19`로 올리는 일을 다른 무엇보다 먼저 끝내야 합니다. 시크릿을 Argo CD의 렌더 경로에서 빼내 목적지 클러스터로 옮기는 것은 그다음으로 큰 위험 감소입니다.
