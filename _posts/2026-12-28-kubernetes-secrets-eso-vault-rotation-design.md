---
layout: post
title: "쿠버네티스 시크릿 관리 실무 설계 — KMS v2, ESO v3, Vault·OpenBao, 무중단 로테이션까지"
summary: "Kubernetes Secret의 etcd 암호화(KMS v2)부터 ESO v3.0의 v1beta1 제거와 RBAC 변경, EKS Pod Identity·IRSA 인증 경계, Vault·OpenBao 전달 방식, Reloader 기반 무중단 로테이션까지 정리합니다."
image: /img/og/kubernetes-secrets-eso-vault-rotation-design.png
image_alt: "쿠버네티스 시크릿 관리 실무 설계 — KMS v2, ESO v3, Vault·OpenBao, 무중단 로테이션까지"
category: 개발
lang: ko
ref: kubernetes-secrets-eso-vault-rotation-design
---

<dl class="facts">
  <div><dt>Secret 암호화</dt><dd class="long">KMS v2</dd></div>
  <div><dt>ESO</dt><dd class="long">v3.0</dd></div>
  <div><dt>Reloader</dt><dd class="long">v1.4.25</dd></div>
  <div><dt>체크리스트</dt><dd class="long">12<small>항목</small></dd></div>
</dl>

쿠버네티스 Secret은 기본 설정에서 etcd에 아무렇게나 저장됩니다. API 서버가 `--encryption-provider-config` 없이 뜨면 제공자는 `identity` 하나뿐이고, Secret의 `data` 값은 Base64 문자열 그대로 etcd에 들어갑니다. Base64는 인코딩이라 암호화가 아니고, etcd에 닿을 수 있거나 Secret을 읽을 권한이 있는 사람에게는 값이 그대로 보입니다. 게다가 Secret을 쓰는 Pod를 만들 수 있는 사람은 직접 읽기 권한이 없어도 그 값을 꺼내 볼 수 있습니다.

2026년 12월의 릴리스 흐름을 보면 이 영역이 한창 바뀌고 있습니다. Kubernetes 1.38이 12월 16일 나왔고, External Secrets Operator(ESO)는 12월 18일 **v3.0.0**에서 `external-secrets.io/v1beta1`을 완전히 걷어냈습니다. Sealed Secrets는 10월 26일 `v0.41.2`가 최신이고, HashiCorp Vault는 2.2.3(12월 21일), OpenBao는 2.7.2(10월 26일)입니다. Vault Secrets Operator(VSO)는 2.0.0(11월 12일)에서 사이드카를 뺐고, Stakater Reloader는 안정판 `v1.4.25`(Helm 차트 2.2.21)와 Operator SDK로 다시 쓴 v2 베타가 함께 돌고 있습니다.

이 글은 **Kubernetes 1.38 · ESO v3.0.0 · Vault 2.2.3 / OpenBao 2.7.2 · Reloader v1.4.25 기준**으로, 시크릿을 저장하고 전달하고 갈아 끼우는 일을 여섯 갈래로 정리합니다.

1. 왜 기본 Kubernetes Secret만으로 부족한가 — etcd 저장과 KMS v2 봉투 암호화
2. 시크릿 전달 패턴 비교 — Sealed Secrets·SOPS·ESO·Vault Agent·CSI 드라이버·VSO
3. ESO v3 실무 설계 — `external-secrets.io/v1`, `v1beta1` 제거, store 권한 경계
4. EKS Pod Identity vs IRSA — 인증 경계와 ESO의 함정
5. 무중단 로테이션 파이프라인 — Reloader, 파일 마운트 vs 환경 변수, 앱 리로드
6. 보안·운영 트러블슈팅 표와 실무 체크리스트 12항목

## 1. 왜 기본 Kubernetes Secret만으로 부족한가 — KMS v2 Envelope Encryption

### 1.1 etcd에 평문으로 앉는 Secret

Secret이 위험해지는 지점은 세 군데입니다. **저장**, **접근**, **전달과 회전**입니다. 먼저 저장부터 봅니다.

- `identity` 제공자는 Secret을 변환 없이 저장합니다. Kubernetes 공식 문서는 "기본적으로 API 서버는 리소스의 평문 표현을 etcd에 저장한다"고 못 박습니다.
- `data` 필드의 Base64는 전송·표기용 인코딩입니다. 문서도 "Base64 인코딩은 암호화 방법이 아니며 평문보다 기밀성이 조금도 늘지 않는다"고 적습니다.
- etcd 백업, 스냅샷, 노드의 디스크, 클러스터 밖으로 복사된 `kubectl get secret -o yaml` 출력이 모두 평문 유출 경로가 됩니다.

접근 통제에서도 알아 둘 공식 경고가 있습니다. Kubernetes의 "Good practices for Kubernetes Secrets"는 **"Secret을 사용하는 Pod를 만들 수 있는 사용자는 그 Secret의 값을 볼 수 있다"**고 말합니다. 직접 `get secret` 권한을 주지 않았더라도, 그 네임스페이스에 Pod를 만들 수 있으면 Secret을 마운트한 Pod를 띄워 값을 읽을 수 있다는 뜻입니다. 같은 문서는 **`list` 권한이 암묵적으로 Secret 내용 조회를 허용한다**고도 적습니다. 네임스페이스 경계를 나누고, 사람에게는 `get`·`watch`·`list`를 최소만 주고, etcd 접근은 클러스터 관리자만 허용하는 이유입니다.

### 1.2 EncryptionConfiguration — 제공자 선택

`EncryptionConfiguration`의 `providers`는 순서 있는 목록입니다. 첫 번째 제공자가 새 쓰기를 암호화하고, 읽을 때는 목록을 순서대로 시도해 맞는 것으로 복호화합니다. Kubernetes 1.38 문서 기준으로 고를 수 있는 제공자는 이렇습니다.

| 제공자 | 방식 | 회전·주의 | 상태 |
|---|---|---|---|
| `identity` | 변환 없음(평문) | 없음 | 기본값, 기밀성 보호 없음 |
| `aescbc` | AES-CBC + PKCS#7 | 패딩 오라클 취약점 때문에 비권장 | 키는 컨트롤 플레인 호스트 파일에 있음 |
| `aesgcm` | AES-GCM, 무작위 논스 | **20만 회 쓰기마다 회전 필수**, 자동 회전 없으면 비권장 | 컨트롤 플레인 파일에 키 저장 |
| `secretbox` | XSalsa20 + Poly1305 | 키는 컨트롤 플레인 파일에 있음 | 강도는 높지만 검토 요건에 따라 부적합 |
| `kms` v1 | 봉투 암호화, 리소스마다 DEK | 1.28 Deprecated, **1.29부터 기본 비활성**(`--feature-gates=KMSv1=true`) | 사용 권장 안 함 |
| `kms` v2 | 봉투 암호화, API 서버 시드 기반 1회용 DEK | KEK 회전 시 시드 회전, **1.29 Stable** | 운영 기본 선택 |

로컬 키(`aescbc`·`aesgcm`·`secretbox`)는 etcd가 통째로 유출되는 상황은 막아도 호스트가 뚫리면 막지 못합니다. 키가 `EncryptionConfiguration` 파일에 함께 있기 때문입니다. 원격 KMS에 KEK를 두는 `kms` v2가 실무 기본값인 이유이고, 애플리케이션 레벨 봉투 암호화와 어떻게 역할을 나누는지는 [Argon2id와 KMS 봉투 암호화 설계](/posts/data-encryption-argon2id-kms-envelope-design/)에서 이어서 볼 수 있습니다.

### 1.3 KMS v2 — API 서버 시드에서 1회용 DEK

KMS v2는 gRPC 플러그인을 컨트롤 플레인 호스트의 유닉스 도메인 소켓에 두고, `kube-apiserver`가 그 플러그인을 통해 원격 KMS의 KEK로 봉투 암호화를 합니다. v1과 가장 큰 차이는 DEK를 만드는 방식입니다.

- **v1**은 리소스를 쓸 때마다 DEK를 새로 만들고, 복호화할 때마다 그 DEK를 KMS로 풀었습니다. 그래서 KMS 호출이 잦고 느렸습니다.
- **v2**는 API 서버가 가진 시크릿 시드와 난수로 KDF를 돌려 **1회용 DEK를 파생**합니다. 시드는 KEK가 회전할 때 함께 회전합니다. 한 번 풀어 본 DEK는 API 서버 메모리에 평문 캐시되어 KMS를 다시 부르지 않고 계속 복호화할 수 있습니다.
- 그래서 v2 설정에는 `cachesize`가 **없습니다**. 문서는 "KMS v2는 `cachesize` 속성을 지원하지 않는다"고 적고, 언랩된 DEK가 메모리에 캐시되어 지속적으로 복호화에 쓰인다고 설명합니다.
- 플러그인 응답 대기 시간 `timeout`의 기본값은 **3초**입니다.

플러그인은 `Status` 호출로 호환 버전과 `key_id`(현재 KEK 이름)를 알리고, API 서버는 정상일 때 **약 1분마다**, 비정상일 때 **10초마다** 이를 폴링합니다. `key_id`가 바뀌면 KEK가 회전한 것으로 보고 기존 데이터를 stale로 표시합니다. 폴링 주기 때문에 KEK 회전은 즉시 반영되지 않고, API 서버는 마지막 유효 상태로 **약 3분**을 버팁니다. 플러그인 구현에서 지켜야 할 규칙이 몇 가지 있습니다.

- `Status`가 돌려준 `key_id`와 `EncryptRequest` 응답의 `key_id`가 달라지면 그 응답은 버려지고 플러그인이 비정상으로 간주됩니다.
- 키 회전 중에 `key_id`가 두 값 사이를 오가면 안 되고, 예전 KEK로 되돌아가더라도 **쓴 적 있는 `key_id`를 재사용하면 안 됩니다**(`A_001` 같은 파생 값이나 새 값을 씁니다).
- 쓰기 횟수를 Kubernetes가 통제할 수 없으므로 공식 문서는 **KEK를 최소 90일마다 회전**하라고 권고합니다.
- 플러그인은 `EncryptRequest`를 100ms 미만, `DecryptRequest`를 10ms 미만에 끝내도록 권고합니다. API 서버가 기동하며 watch 캐시를 채울 때 수천 번의 `DecryptRequest`를 보낼 수 있기 때문입니다. 1.38 기준 v2beta1 API도 함께 지원되지만 안정 버전은 `v2`입니다.

etcd에 들어간 Secret은 제공자 이름이 박힌 접두사로 시작합니다. KMS v2라면 `k8s:enc:kms:v2:`입니다.

```bash
# 시크릿이 실제로 어떤 제공자로 암호화되었는지 etcd에서 직접 확인
etcdctl get /registry/secrets/default/my-secret | head -c 300
```

```mermaid
flowchart TB
  subgraph CP["컨트롤 플레인"]
    A["kubectl apply<br/>Secret 매니페스트"] --> B["kube-apiserver<br/>EncryptionConfiguration<br/>첫 제공자 = kms v2"]
    B -->|"gRPC · 유닉스 소켓"| C["KMS 플러그인<br/>timeout 기본 3초"]
    C <-->|"Encrypt · Decrypt<br/>Status 1분 폴링"| D["원격 KMS<br/>KEK · key_id"]
    B -->|"시드와 난수로 DEK 파생<br/>AES-GCM 암호화"| E["etcd<br/>k8s:enc:kms:v2: 접두사"]
  end
  F["기본값 identity<br/>Base64일 뿐 평문 저장"] -.-> E
  G["automatic-reload<br/>설정 파일을 1분마다 확인"] -.-> B
```

### 1.4 키를 바꿀 때 — 자동 리로드와 재암호화

`kube-apiserver`는 기본적으로 `--encryption-provider-config` 파일을 시작할 때 한 번만 읽습니다. `--encryption-provider-config-automatic-reload=true`를 켜면 파일 변경을 **1분마다 폴링**해 API 서버를 재시작하지 않고도 키를 바꿀 수 있습니다. 반영 시점은 `apiserver_encryption_config_controller_automatic_reload_last_timestamp_seconds` 메트릭으로 확인합니다.

키를 추가하고 기존 Secret을 새 키로 다시 쓰는 순서는 다음과 같습니다.

```yaml
apiVersion: apiserver.config.k8s.io/v1
kind: EncryptionConfiguration
resources:
  - resources:
      - secrets
    providers:
      - kms:
          apiVersion: v2
          name: my-kms-provider
          endpoint: unix:///var/run/kms-plugin/kms.sock
          timeout: 3s
      - identity: {}
```

1. 새 키를 `EncryptionConfiguration`에 추가하고(새 키가 첫 번째), 키 설정을 안전하게 백업합니다.
2. 모든 API 서버에 설정을 반영합니다(재시작 또는 자동 리로드 대기).
3. 기존 Secret을 새 키로 다시 씁니다.

```bash
# 모든 네임스페이스의 Secret을 현재 첫 제공자로 다시 저장
kubectl get secrets --all-namespaces -o json | kubectl replace -f -
```

4. `etcdctl`로 접두사가 새 제공자(`k8s:enc:kms:v2:`)인지 확인한 뒤에야 `identity` 항목을 설정에서 제거합니다. `identity`를 먼저 지우면 아직 평문으로 남은 Secret을 읽을 수 없습니다.
5. 키를 잃으면 그 키로 암호화된 리소스는 API로 읽을 수 없게 됩니다. 문서는 유일한 복구 수단이 etcd에서 해당 항목을 직접 지우는 것이라고 경고합니다.

### 1.5 접근 경계 — RBAC와 etcd

저장 암호화를 켜도 접근 통제가 헐거우면 소용없습니다. 운영에서 지키는 선은 이렇습니다.

- 사람에게 Secret `get`·`watch`·`list`는 예외적으로만 줍니다. **`list`는 내용 조회와 같습니다**.
- Secret을 쓰는 Pod를 만들 수 있는 사용자는 사실상 그 Secret을 읽을 수 있습니다. Pod 생성 권한이 있는 팀의 네임스페이스에는 어떤 Secret이 들어가는지가 곧 보안 경계입니다.
- etcd 접근(읽기 전용 포함)은 클러스터 관리자만 갖습니다. etcd 백업과 스냅샷도 같은 등급으로 다룹니다.
- 장기 토큰을 담는 `kubernetes.io/service-account-token` Secret 대신 1.22부터 권장되는 `TokenRequest` 단기 토큰(투영 볼륨)을 씁니다.
- 여러 Secret을 짧은 시간에 연달아 읽는 행위처럼, 유출 정황을 잡을 감사(audit) 규칙을 둡니다.

## 2. 시크릿 전달 패턴 비교 — Sealed Secrets·SOPS·ESO·Vault Agent·CSI·VSO

Secret을 어디에 두고 파드까지 어떻게 가져오는지에 따라 도구가 갈립니다. 실무에서 마주치는 여섯 가지를 비교하면 이렇습니다.

| 패턴 | 파드가 받는 형태 | 회전 처리 | 저장소·운영 부담 |
|---|---|---|---|
| Sealed Secrets | 컨트롤러가 복호화한 Kubernetes Secret | sealing key는 30일마다 갱신, 실제 값 로테이션은 별도 | 암호문(SealedSecret)만 Git에 커밋 가능 |
| SOPS(+age·KMS) | 배포 시점에 복호화된 Secret | 렌더 시점 복호화뿐, 자동 회전 없음 | 암호화 파일을 Git에 두지만 렌더 경로에 평문이 생김 |
| ESO v3.0 | `ExternalSecret`이 동기화한 Kubernetes Secret | `refreshInterval`마다 외부 저장소에서 다시 읽음 | 참조 매니페스트만 Git에, 컨트롤러 권한이 넓음 |
| Vault Secrets Operator 2.0 | Vault·OpenBao 비밀을 동기화한 Kubernetes Secret | CRD `refreshAfter`·`rolloutRestartTargets` | Vault 전용, 네이티브 Secret이라 Reloader와 잘 맞음 |
| Vault Agent Injector | 사이드카가 렌더한 파일 `/vault/secrets`(tmpfs) | 리스 갱신(2/3 시점), 정적 값 5분 | 파드마다 사이드카, Vault 가용성에 의존 |
| Secrets Store CSI Driver v1.6.2 | tmpfs 볼륨 마운트(+선택적 Secret 동기화) | 자동 회전은 **alpha**, `RequiresRepublish` | 데몬셋(특권), SecretProviderClass 관리 |

```mermaid
flowchart TB
  A["시크릿의 원본은 어디에 있나"] --> B{"Git 저장소만으로<br/>관리하나"}
  B -->|"예 · 오프라인 kubeseal"| C["Sealed Secrets<br/>sealing key 30일 갱신"]
  B -->|"예 · age · KMS"| D["SOPS + age · KMS<br/>Argo CD KSOPS · AVP"]
  B -->|"아니오 · 외부 저장소"| E{"파드에 Kubernetes<br/>Secret으로 주입하나"}
  E -->|"예"| F["ESO v3 · VSO 2.0<br/>ExternalSecret → Secret<br/>Reloader로 롤아웃"]
  E -->|"아니오 · 파일 마운트"| G{"사이드카를<br/>용인하나"}
  G -->|"예"| H["Vault Agent Injector<br/>tmpfs /vault/secrets"]
  G -->|"아니오"| I["Secrets Store CSI Driver<br/>SecretProviderClass<br/>회전은 alpha"]
```

### 2.1 Sealed Secrets v0.41.2 — sealing key 갱신과 CVE-2026-59341

Sealed Secrets는 `kubeseal`로 만든 `SealedSecret`을 클러스터 안 컨트롤러가 복호화해 Secret으로 바꿉니다. 공개 저장소에 암호문을 커밋할 수 있는 게 장점이지만, "암호문을 Git에 커밋한다"는 특성상 **한 번 커밋된 암호문은 기록에서 지울 수 없다**고 봐야 합니다.

10월 23일 `v0.41.0`, 10월 26일 `v0.41.2`(최신)가 나오며 컨트롤러 동작이 몇 가지 바뀌었습니다.

- `--watch-for-secrets`를 켜면 sealing key Secret의 추가·수정·삭제를 **재시작 없이** 감지합니다(#2034).
- 관리 중인 Secret의 데이터나 타입을 사람이 손으로 고치면, 컨트롤러가 이를 감지해 SealedSecret 기준으로 **되돌립니다**(#2073). 이 복구는 `--skip-recreate`로 끌 수 있고, 레이블·어노테이션 변경은 복구를 유발하지 않습니다. 다만 기본 모드에서는 템플릿에 없는 레이블·어노테이션도 함께 정리됩니다.
- `--additional-namespaces`를 쓸 때 생기던 시작 크래시("concurrent map read and map write")를 고쳤습니다(#2046).

sealing key는 기본 **30일마다** 새로 만들어지고(`--key-renew-period`, `0`이면 끔), 예전 key는 지워지지 않습니다. 그래서 옛 SealedSecret도 계속 복호화됩니다. 여기서 흔한 오해가 하나 있습니다. **sealing key 갱신은 실제 시크릿 값의 로테이션이 아닙니다.** README는 "SealedSecret의 키 갱신과 재암호화는 실제 시크릿 값의 주기적 로테이션을 대체하지 못한다"고 못 박습니다. sealing key가 유출된 경우에는 먼저 `--key-cutoff-time`(또는 `SEALED_SECRETS_KEY_CUTOFF_TIME`)으로 새 key를 만든 뒤 실제 비밀번호를 바꾸고 다시 봉인해야 합니다. 순서를 바꾸면 공격자가 새 값까지 풀 수 있습니다.

보안 패치도 확인해야 합니다. **CVE-2026-59341**(CVSS 4.2, Medium, `GHSA-qj4p-m373-p2wg`)은 `v0.38.4` 이하에 영향을 줍니다. 컨트롤러의 인증 없는 `POST /v1/verify`·`/v1/rotate` 핸들러가 `Unseal()`로 Secret을 복호화한 뒤 `spec.template.data`의 Go 템플릿을 그 값으로 실행하는데, 템플릿이 실패하면 HTTP 409, 성공하면 200을 돌려주는 차이를 이용해 **한 글자씩 추측하는 복호화 오라클**이 됩니다. AEAD 레이블이 `spec.template.data`를 인증 대상에 묶지 않아 생긴 문제입니다. `v0.39.0`이 `/v1/verify`를, `v0.40.0`이 `/v1/rotate`를 고쳤고 지금 최신은 `v0.41.2`입니다. 바로 올릴 수 없다면 컨트롤러 8080 포트로 가는 인그레스를 막아야 하는데, 클러스터 안 어떤 파드든 접근할 수 있고 `kubectl port-forward`로도 우회되므로 근본 해결은 업그레이드입니다. NetworkPolicy로 컨트롤러 네임스페이스 경계를 좁히는 방법은 [Kubernetes NetworkPolicy와 Cilium 실무 설계](/posts/kubernetes-networkpolicy-cilium-ebpf-design/)에서 다뤘습니다.

### 2.2 SOPS와 age/KMS

SOPS는 YAML·JSON 값 단위로 암호화해 파일을 Git에 커밋합니다. Argo CD라면 KSOPS나 AVP(Argo Vault Plugin) 같은 플러그인으로 렌더 시점에 복호화합니다. 저장소에 평문이 없다는 장점이 있지만, 렌더 결과와 캐시(repo-server의 Redis 등)에 평문 Secret이 다시 생깁니다. 키 관리는 Git 작성자보다 배포 시스템에 두는 편이 낫고, 자동 로테이션은 없으므로 값 교체·재암호화·재커밋을 사람이 하거나 별도 파이프라인을 붙여야 합니다. GitOps 저장소 구조와 렌더 경로의 위험은 [GitOps와 Argo CD 실무 설계](/posts/gitops-argocd-production-design/) 5장에서 정리했습니다.

### 2.3 ESO v3 — 네이티브 Secret으로 당겨오기

External Secrets Operator는 `ExternalSecret`(또는 `ClusterExternalSecret`)이 `SecretStore`(또는 `ClusterSecretStore`)를 통해 AWS Secrets Manager·Vault·OpenBao 같은 외부 저장소에서 값을 읽어 **네이티브 Kubernetes Secret**으로 만듭니다. 파드 입장에서는 평범한 Secret이라 기존 마운트·Reloader·GitOps가 그대로 동작합니다. `refreshInterval`마다 외부 저장소를 다시 읽어 Secret을 갱신합니다. v3.0.0의 API·권한 변경은 3장에서 따로 다룹니다.

### 2.4 Vault Agent Injector — 사이드카와 tmpfs

Vault Agent Injector는 파드 `CREATE`·`UPDATE`를 가로채 `vault.hashicorp.com/agent-inject: "true"` 어노테이션이 있으면 파드 스펙을 바꿔 **init 컨테이너와 사이드카 컨테이너**를 넣습니다. 모든 컨테이너에는 공유 메모리 볼륨(tmpfs)이 `/vault/secrets`에 마운트되고, init 컨테이너가 시작 전에 값을 채우며 사이드카가 인증·렌더링을 이어 갑니다.

- `vault.hashicorp.com/agent-inject-secret-<name>: <경로>`로 값을 가져오고, `agent-inject-template-<name>`으로 Consul Template 문법의 렌더 형식을 정합니다.
- 리스가 붙은 값은 **수명의 2/3** 시점에 갱신합니다. 리스 없는 정적 값(KV v2)은 기본 **5분마다** 다시 읽고(`static_secret_render_interval`로 조정), 리스가 있지만 갱신 불가인 동적 값은 **TTL의 90%** 시점에 다시 읽습니다(`lease_renewal_threshold`, 기본 0.9). `rotation_period`가 있는 DB static role은 Vault에서 값이 바뀌면 따라갑니다.
- 파일이므로 앱은 파일 변경을 감시해야 합니다. Kubernetes Secret을 만들지 않으니 Reloader의 대상이 아닙니다.
- init 컨테이너가 Vault 응답을 기다리며 시작하므로 **파드 시작·오토스케일링이 Vault 가용성에 직접 의존**합니다. Vault가 느리거나 막히면 새 파드가 뜨지 못하고, 노드·파드마다 사이드카가 자원을 더 씁니다.

### 2.5 Secrets Store CSI Driver v1.6.2

Secrets Store CSI 드라이버는 각 노드의 kubelet이 부르는 데몬셋입니다. `SecretProviderClass`에 어떤 provider(Vault·AWS·Azure 등)에서 어떤 키를 가져올지 적고, 파드 볼륨으로 마운트하면 드라이버가 gRPC로 provider와 통신해 값을 가져와 **tmpfs 볼륨**(리눅스)에 씁니다. 노드 안에서는 마운트 작업을 위해 hostPath를 쓰고, 드라이버·provider 소켓도 hostPath에 둡니다. 드라이버 데몬셋은 `privileged`로 돌고, 윈도우 노드에서는 값이 노드 파일시스템에 쓰입니다.

- `syncSecret.enabled=true`로 같은 값을 Kubernetes Secret으로 동기화할 수 있습니다. 이때만 Reloader 같은 네이티브 도구의 대상이 됩니다.
- **자동 회전은 여전히 alpha**(`enableSecretRotation`)입니다. `v1.6.0`에서 전용 회전 컨트롤러를 지우고 CSI의 `RequiresRepublish` 방식으로 바꿨습니다. kubelet이 주기적으로 `NodePublishVolume`을 부르면 그때 드라이버가 다시 가져옵니다. `--rotation-poll-interval`(기본 2분)은 정확한 주기가 아니라 **최소 캐시 시간**이고, 회전 여부는 `SecretProviderClassPodStatus`에서 확인합니다. `v1.6.2`(11월 5일)는 동기화 Secret 복구·마운트 처리 버그를 고쳤습니다.
- 마운트된 값을 파일로 읽는 앱은 파일 변경을 감시해야 하고, 환경 변수로 쓰는 앱은 재시작이 필요합니다.

### 2.6 Vault Secrets Operator 2.0.0

VSO는 Vault용 Kubernetes 오퍼레이터로 `VaultStaticSecret`·`VaultDynamicSecret`·`VaultPKISecret`·`VaultAuth`·`VaultConnection` 같은 CRD로 Vault 비밀을 Kubernetes Secret으로 동기화합니다. ESO와 같은 "네이티브 Secret" 진영이라 Reloader·GitOps와 잘 맞습니다.

- `v2.0.0`(2026-11-12)은 배포에서 `kube-rbac-proxy` 사이드카를 뺐습니다. 이제 오퍼레이터가 `/metrics`를 HTTPS 8443에서 직접 내고 `TokenReview`·`SubjectAccessReview`로 인증·인가합니다. Prometheus 라벨이 `container="manager"`로 바뀌고, 잘못된 토큰에 500을 돌려주는 등 대시보드·알림 조정이 필요합니다.
- `v1.6.0`에서 Vault 이벤트 기반 즉시 갱신(`spec.syncConfig.instantUpdates`)이 들어왔고 HCP Vault Secrets 지원이 제거됐습니다.
- `rolloutRestartTargets`는 실제로 Secret 데이터가 바뀐 경우에만 Deployment 롤아웃을 다시 겁니다(v2.0.0에서 스펙만 바뀐 경우의 불필요한 재시작 수정). cert-manager `Certificate`가 만드는 Secret처럼 파일·Secret을 다시 쓰는 도구는 [TLS 1.3·mTLS와 cert-manager 실무 설계](/posts/tls-mtls-cert-manager-production-design/)를 참고하면 됩니다.

## 3. ESO v3 실무 설계 — v1 API, v1beta1 제거, SecretStore 경계

### 3.1 v3.0.0 릴리스 — `v1beta1` 완전 제거

2026년 12월 18일 공개된 ESO `v3.0.0`의 가장 큰 변화는 `#7395`로 **`external-secrets.io/v1beta1`을 코드·CRD·Go 패키지에서 통째로 지운 것**입니다. 대상은 `ExternalSecret`, `ClusterExternalSecret`, `SecretStore`, `ClusterSecretStore` 네 종류이고, 이제 남은 API 버전은 `v1`뿐입니다. Helm 차트 값 `crds.unsafeServeV1Beta1`도 없어져, 이 값이 `true`인 채로 3.0에 올리면 차트 설치가 실패합니다.

버전별 이력은 이렇게 이어집니다.

| 릴리스 | `v1beta1` 관련 변화 |
|---|---|
| v0.16.0 | `v1` 도입, 새·수정 객체는 etcd에 `v1`로 저장 |
| v0.17.0 | `v1beta1` Deprecated, 더 이상 served 되지 않음 |
| v1.3.0 | `crds.unsafeServeV1Beta1`로 `v1beta1`을 한시적으로 다시 서빙 |
| **3.0** | `v1beta1`과 `crds.unsafeServeV1Beta1` 제거 |

업그레이드 전에 클러스터마다 두 가지를 확인해야 합니다. 첫째, 아직 `v1beta1`을 서빙 중인가(차트에 `crds.unsafeServeV1Beta1: true`를 넣었는가). 둘째, etcd에 `v1beta1`로 저장된 객체가 남아 있는가(`status.storedVersions`에 남아 있는가). 둘 다 현재 2.x 위에서 해결하고 3.0으로 올립니다.

```bash
# 4개 CRD의 served/storage 버전과 storedVersions 확인
for crd in externalsecrets clusterexternalsecrets secretstores clustersecretstores; do
  kubectl get crd "${crd}.external-secrets.io" \
    -o jsonpath='{.metadata.name}{"\n"}{range .spec.versions[*]}  {.name}{" served="}{.served}{" storage="}{.storage}{"\n"}{end}  storedVersions={.status.storedVersions}{"\n"}'
done
```

`v1beta1`을 서빙했다면 매니페스트·Helm 릴리스·실제 트래픽을 모두 `v1`로 돌리고 `crds.unsafeServeV1Beta1`를 뺀 뒤 3.0으로 올립니다. 모든 `v1beta1` 필드는(alibaba·device42 provider 예외) `v1`에 그대로 있으므로 `apiVersion` 교체와 `kubectl apply --dry-run=server` 검증으로 충분합니다. 다만 이전 Helm 릴리스 매니페스트에 `v1beta1` 객체가 남아 있으면 3.0 차트로 업그레이드·삭제가 실패할 수 있어, 2.x 위에서 `v1`로 한 번 `helm upgrade` 해 둬야 합니다.

`storedVersions`에 `v1beta1`이 남아 있으면 3.0 CRD 적용 자체가 거부됩니다.

```
The CustomResourceDefinition "externalsecrets.external-secrets.io" is invalid:
status.storedVersions[0]: Invalid value: "v1beta1": missing from spec.versions ...
```

이때 **CRD를 지우면 안 됩니다.** CRD를 지우면 그 종류의 모든 객체와 소유된 Secret이 함께 가비지 컬렉션됩니다. 객체를 `v1`로 다시 쓰고 `storedVersions`를 정리합니다.

```bash
# 모든 객체를 현재 저장 버전(v1)으로 다시 쓰기
for kind in externalsecrets clusterexternalsecrets secretstores clustersecretstores; do
  kubectl get "${kind}.external-secrets.io" --all-namespaces -o json | kubectl replace -f -
done

# v1만 남았다고 API 서버에 알리기
for crd in externalsecrets clusterexternalsecrets secretstores clustersecretstores; do
  kubectl patch crd "${crd}.external-secrets.io" --subresource=status --type=merge \
    -p '{"status":{"storedVersions":["v1"]}}'
done
```

### 3.2 지원 정책 — 최신 마이너 하나만

ESO는 **가장 최신 마이너 버전 하나만** 지원합니다. 새 마이너가 나오는 순간 이전 마이너는 끝납니다. 2.x 시절 릴리스 간격이 2~4주였기 때문에 표의 EOL 날짜도 촘촘합니다.

| ESO | Kubernetes | 릴리스 | EOL |
|---|---|---|---|
| **3.0** | 1.37 | 2026-12-18 | 다음 릴리스까지 |
| 2.15 | 1.37 | 2026-11-10 | 2026-12-18 |
| 2.14 | 1.37 | 2026-10-16 | 2026-11-10 |
| 2.13 | 1.36 | 2026-10-16 | 2026-10-23 |

3.0이 공개된 날 2.15가 바로 EOL이 됐고, 3.0이 밀고 있는 Kubernetes 버전은 **1.37**입니다(클러스터 최신은 1.38이지만 ESO가 표에 올린 테스트 대상은 1.37입니다). 업그레이드는 한 마이너씩 차례로 올리는 것을 공식 권고로 둡니다. Helm 차트도 3.0.0으로 올라갔고 `kubeVersion` 요구는 `>= 1.30.0-0`입니다.

### 3.3 차트 RBAC 파괴적 변경 — store는 클러스터 관리자 자원

v3.0.0은 차트 기본 RBAC도 바꿨습니다(`#7463`). 기존에는 네임스페이스 `edit` 역할에 `SecretStore`·`ClusterSecretStore`·생성기 쓰기 권한이 집계되어 있었는데, ESO의 위협 모델상 **SecretStore와 생성기는 클러스터 관리자 자원**이므로 이 권한을 `platform-admin` 역할로 분리했습니다. 일반 편집자(edit)는 이제 `ExternalSecret`(그리고 설정에 따라 `PushSecret`)만 다룹니다.

- 업그레이드 후 edit 권한으로 `SecretStore`를 만들던 팀은 `external-secrets-platform-admin` 계열 역할을 따로 바인딩해야 합니다.
- 기존 ClusterRole 집계 레이블(`rbac.authorization.k8s.io/aggregate-to-edit` 등)이 새 권한을 의도치 않게 물려주는지 확인이 필요합니다.
- 같은 릴리스에서 TLS 1.0·1.1 지원 제거(#7427), kubeconfig의 로컬 자격 증명 필드 거부(#7410), Go 1.27.4 반영(CVE-2026-97054, #7337) 같은 보안 강화도 함께 들어왔습니다.

권한 경계 설계는 [인가(Authorization) 실무 설계](/posts/authorization-rbac-abac-rebac-design/)의 역할 분리와 같은 원칙입니다. 컨트롤러가 강한 권한을 가지는 만큼, 어떤 사용자가 어떤 store를 만들 수 있는지가 곧 그 클러스터에서 읽을 수 있는 외부 시크릿의 범위가 됩니다.

### 3.4 SecretStore vs ClusterSecretStore

| 항목 | `SecretStore` | `ClusterSecretStore` |
|---|---|---|
| 범위 | 한 네임스페이스 | 클러스터 전체 |
| 참조하는 ExternalSecret | 같은 네임스페이스만 | 조건(`spec.conditions`)으로 허용한 네임스페이스 |
| `serviceAccountRef` | 이름만 | **`namespace` 필수** |
| 위험 | 네임스페이스 편집자가 만들면 컨트롤러 신원을 씀 | 모든 네임스페이스에 열리면 테넌트 경계 붕괴 |

`ClusterSecretStore`의 `spec.conditions`에는 `namespaceSelector`(레이블 셀렉터), `namespaces`(이름 목록), `namespaceRegexes`(정규식)를 쓸 수 있습니다. 멀티테넌트 클러스터라면 이 조건으로 Store별 사용 가능 네임스페이스를 좁히고, `SecretStore` 생성 권한은 플랫폼 팀에만 두는 편이 안전합니다.

{% raw %}
```yaml
apiVersion: external-secrets.io/v1
kind: ClusterSecretStore
metadata:
  name: vault-kv
spec:
  conditions:
    - namespaceSelector:
        matchLabels:
          secrets.example.io/team: payments
  provider:
    vault:
      server: "https://vault.example.internal:8200"
      path: "kv"
      version: "v2"
      auth:
        kubernetes:
          mountPath: "kubernetes"
          role: "eso-payments"
          serviceAccountRef:
            name: "eso-payments"
            namespace: "payments"
```
{% endraw %}

### 3.5 ExternalSecret 계약 — 기본값과 생성기

`ExternalSecret`의 `target` 기본값은 `creationPolicy: Owner`, `deletionPolicy: Retain`입니다.

- `creationPolicy`는 `Owner`(ExternalSecret이 Secret을 소유), `Orphan`, `Merge`, `None`, 그리고 v3에 추가된 `CreateOrMerge`를 받습니다.
- `deletionPolicy`는 `Delete`(외부 값이 사라지면 Secret 삭제), `Merge`(키만 제거), `Retain`(Secret 유지)입니다.
- `refreshInterval: 0`이면 주기 동기화를 하지 않습니다. 빈도가 잦으면 외부 API 호출과 etcd 쓰기가 늘고, 반대로 길면 로테이션 반영이 늦어집니다.
- `spec.dataFrom[].sourceRef.generatorRef`로 쓰는 **생성기는 호출할 때마다 새 값을 만듭니다**. `refreshInterval`이 짧으면 매번 값이 바뀌어 Secret이 계속 갱신되고, Reloader가 붙어 있으면 롤아웃이 반복됩니다.
- `PushSecret`·`ClusterPushSecret`은 반대로 Kubernetes Secret을 외부 저장소로 밀어 넣는 리소스로 `v1alpha1`에 있습니다. `generators.external-secrets.io/v1alpha1` 그룹에는 19개 CRD가 있습니다 — `ECRAuthorizationToken`, `Password`, `VaultDynamicSecret`, `STSSessionToken` 등 17종 생성기와 `ClusterGenerator`, 그리고 v3에서 관리자 리소스로 문서화된 `GeneratorState`입니다.
- v3은 `generatorStatePolicy`에 문자열이 아닌 사용자 이름을 거부하는 검증(#7464)을 더했습니다.

{% raw %}
```yaml
apiVersion: external-secrets.io/v1
kind: ExternalSecret
metadata:
  name: payment-db
  namespace: payments
spec:
  refreshInterval: 1h
  secretStoreRef:
    kind: ClusterSecretStore
    name: vault-kv
  target:
    name: payment-db
    creationPolicy: Owner
    deletionPolicy: Retain
  data:
    - secretKey: password
      remoteRef:
        key: payments/database
        property: password
    - secretKey: jdbc-url
      remoteRef:
        key: payments/database
        property: url
```
{% endraw %}

## 4. EKS Pod Identity vs IRSA — 인증 경계와 함정

ESO가 AWS Secrets Manager·Parameter Store를 읽으려면 AWS 자격 증명이 필요합니다. 정적 키를 SecretStore에 넣는 방법도 있지만, EKS에서는 IRSA 또는 EKS Pod Identity를 씁니다. 둘은 자격 증명을 주는 방식이 다르고, **ESO에서 Pod Identity를 쓸 때는 함정이 하나** 있습니다.

### 4.1 IRSA — OIDC 페더레이션과 ServiceAccount 어노테이션

IRSA(IAM Roles for Service Accounts)는 클러스터의 OIDC 제공자를 IAM의 자격 증명 제공자로 등록하고, ServiceAccount에 `eks.amazonaws.com/role-arn` 어노테이션을 붙여 그 SA의 투영 토큰을 AWS에 제출해 역할을 맡깁니다. AWS SDK는 `AssumeRoleWithWebIdentity`로 자격 증명을 바꿉니다.

ESO에서는 `SecretStore`의 `spec.provider.aws.auth.jwt.serviceAccountRef`로 이 경로를 탑니다. `ClusterSecretStore`라면 `serviceAccountRef.namespace`를 반드시 적어야 합니다(어느 네임스페이스의 SA인지 Store만으로는 알 수 없기 때문). 역할의 신뢰 정책은 OIDC 제공자의 `sub`를 `system:serviceaccount:<namespace>:<sa>`로 좁히고 `aud`를 `sts.amazonaws.com`으로 제한합니다.

### 4.2 EKS Pod Identity — 노드 에이전트가 자격 증명을 넘긴다

EKS Pod Identity는 노드마다 도는 에이전트(Amazon EKS Pod Identity Agent)가 EKS Auth API의 `AssumeRoleForPodIdentity`로 임시 자격 증명을 받아 파드에 넘깁니다. 파드에는 링크 로컬 주소 `http://169.254.170.23/v1/credentials`와 토큰 파일(`/var/run/secrets/pods.eks.amazonaws.com/serviceaccount/eks-pod-identity-token`, audience `pods.eks.amazonaws.com`, 만료 86400초)이 주입되고, SDK의 컨테이너 자격 증명 제공자가 이를 사용합니다. OIDC 제공자 등록이 필요 없습니다.

역할의 신뢰 정책 주체는 `pods.eks.amazonaws.com`이고 `sts:AssumeRole`·`sts:TagSession`을 허용해야 합니다. 연결은 EKS API로 만듭니다.

```bash
aws eks create-pod-identity-association \
  --cluster-name my-cluster \
  --namespace external-secrets \
  --service-account external-secrets \
  --role-arn arn:aws:iam::111122223333:role/eso-secrets-reader
```

### 4.3 ESO의 함정 — `serviceAccountRef`는 Pod Identity와 함께 못 쓴다

EKS Pod Identity는 파드가 **자기 SA에 묶인 역할**로만 자격 증명을 받습니다. ESO 컨트롤러는 다른 SA를 사칭해 Pod Identity 자격 증명을 받아올 수 없으므로, Pod Identity를 쓰는 Store에 `serviceAccountRef`를 넣으면 `unable to create session: an IAM role must be associated with service account ...` 오류가 납니다. 이때 Store에는 `auth` 섹션 자체를 쓰지 않고, ESO 서비스어카운트(`external-secrets`)에 대한 연결 하나로 컨트롤러가 자격 증명을 얻습니다.

그런데 컨트롤러 하나가 모든 네임스페이스의 시크릿을 읽으면 네임스페이스 경계가 사라집니다. 이때 쓰는 패턴이 **역할 사슬**입니다.

1. 컨트롤러 역할(예: `eso-secrets-reader`)이 팀별 하위 역할을 `sts:AssumeRole` 할 수 있게 신뢰 정책을 열어 둡니다.
2. 각 Store에 `spec.provider.aws.role`로 그 팀의 하위 역할을 적습니다.
3. `spec.provider.aws.sessionTagsPolicy: Simple`을 켜면 ESO가 세션 태그 `esoNamespace`(ExternalSecret의 네임스페이스), `esoStoreName`, `esoStoreKind`를 자동으로 붙입니다.
4. 하위 역할의 신뢰 정책은 `aws:PrincipalTag/esoNamespace` 같은 조건으로 “이 네임스페이스의 ExternalSecret만 이 역할을 쓸 수 있다”를 강제합니다. `sts:TagSession` 권한이 필요합니다.

{% raw %}
```yaml
apiVersion: external-secrets.io/v1
kind: SecretStore
metadata:
  name: aws-payments
  namespace: payments
spec:
  provider:
    aws:
      service: SecretsManager
      region: ap-northeast-2
      role: arn:aws:iam::111122223333:role/payments-secrets-reader
      sessionTagsPolicy: Simple
```
{% endraw %}

저장소를 만들 수 있는 사람은 누구든 컨트롤러가 맡을 수 있는 역할 이름을 적어 넣을 수 있다는 점도 기억해야 합니다. `SecretStore` 생성 권한을 플랫폼 팀으로 좁히거나, 3.3절처럼 `ClusterSecretStore`를 `conditions`로 제한하고 세션 태그 조건을 함께 걸어야 합니다. `sessionTagsPolicy: Custom`으로 `customSessionTags`를 더할 수 있고, `sessionTags`·`transitiveTagKeys`로 역할 사슬을 넘어 유지할 태그를 지정할 수도 있습니다.

### 4.4 비교 — IRSA와 Pod Identity

| 항목 | IRSA | EKS Pod Identity |
|---|---|---|
| 신뢰 주체 | 클러스터 OIDC 제공자 | `pods.eks.amazonaws.com` |
| 설정 단위 | ServiceAccount 어노테이션 + IAM 신뢰 정책 | Pod Identity 연결(네임스페이스·SA·역할) |
| 자격 증명 경로 | `AssumeRoleWithWebIdentity` | 노드 에이전트 → `AssumeRoleForPodIdentity` |
| 파드 요구 | SA 투영 토큰(OIDC) | Pod Identity 에이전트(노드) |
| ESO 설정 | `auth.jwt.serviceAccountRef`(+ ClusterSecretStore는 `namespace`) | `auth` 없음, 필요 시 `role` + `sessionTagsPolicy` |
| 네임스페이스별 역할 | SA마다 다른 역할을 IRSA로 직접 연결 가능 | 컨트롤러는 SA 사칭 불가 → 하위 역할 사슬 + 세션 태그 조건 |
| 노드 밖·다른 클러스터 | OIDC가 있는 곳이면 동작 | EKS Pod Identity 에이전트가 있는 노드에서만 |

EKS에서 새로 설계한다면 Pod Identity가 설정이 적고 노드 단위 에이전트로 동작합니다. 다만 “Store가 임의의 SA를 지정하는” ESO 패턴과는 맞지 않으므로, 팀별 분리는 4.3절의 역할 사슬로 풀어야 합니다.

## 5. 무중단 로테이션 파이프라인 — Reloader, 파일 마운트, 앱 리로드

시크릿을 잘 보관하고 잘 가져와도, **값이 바뀐 순간 파드가 그 값을 쓰게 만드는 일**이 마지막 관문입니다.

### 5.1 환경 변수 vs 파일 마운트

Kubernetes Secret을 파드에 넣는 방법은 두 가지이고, 갱신 동작이 다릅니다.

| 주입 방식 | Secret을 바꾸면 | 앱이 새 값을 쓰려면 |
|---|---|---|
| 환경 변수(`env`, `envFrom`) | 실행 중 파드에는 **반영되지 않음** | 파드를 다시 만든다(롤아웃) |
| 볼륨 마운트 | kubelet이 추적해 볼륨을 갱신(최종 일관성) | 앱이 파일을 다시 읽거나 재시작 |
| `subPath` 마운트 | **자동 갱신되지 않음** | 롤아웃 |
| Vault Agent·CSI 사이드카/볼륨 | 파일이 주기적으로·이벤트로 갱신 | 앱이 파일 감시 |

볼륨 마운트도 즉시는 아닙니다. 공식 문서는 Secret이 갱신되어 파드에 새 키가 투영되기까지 걸리는 시간이 **kubelet 동기화 주기 + 캐시 전파 지연**(캐시 방식에 따라 watch 전파, 캐시 TTL, 또는 0)만큼 길 수 있다고 설명합니다. kubelet 동기화 주기 기본값은 1분입니다. 그나마 `subPath`로 마운트하면 자동 갱신에서 빠지므로, 갱신이 필요한 Secret은 `subPath` 없이 디렉터리째 마운트하고 앱이 `..data` 심볼릭 링크 교체를 따라 읽게 해야 합니다.

### 5.2 Reloader — v1.4.25가 안정판, v2는 베타

Stakater Reloader는 참조된 Secret·ConfigMap이 바뀌면 워크로드의 파드 템플릿을 패치해 롤링 재시작을 겁니다. 2026년 12월 기준으로 안정판은 **`v1.4.25`**(11월 20일), Helm 차트로는 **`2.2.21`**(11월 23일)입니다. 저장소는 v1 `master`를 기능 동결하고 보안·치명 버그만 고치며, Operator SDK로 다시 쓴 **v2는 아직 프리릴리스**(`v2.0.0-beta.3`, 11월 20일, 차트 `3.0.0-beta.6`)입니다. 프로덕션에 새로 넣는다면 `v1.4.25`를 고정하고 v2 전환은 따로 계획하는 편이 안전합니다. 차트 `2.2.21`에는 파드 템플릿의 제외 어노테이션 존중(#1274), 모니터 `namespaceSelector` 수정(#1275), `scoped` 모드의 `reloadOnCreate` 초기 목록 처리(#1283)가 들어 있습니다.

| 어노테이션 | 어디에 | 하는 일 |
|---|---|---|
| `reloader.stakater.com/auto: "true"` | 워크로드 | 참조된 모든 ConfigMap·Secret 변경 시 재시작 |
| `secret.reloader.stakater.com/auto: "true"` | 워크로드 | 참조된 Secret 변경에만 반응 |
| `secret.reloader.stakater.com/reload: "my-secret"` | 워크로드 | 참조하지 않아도 지정한 Secret을 감시 |
| `reloader.stakater.com/search: "true"` + `reloader.stakater.com/match: "true"` | 워크로드 + Secret/ConfigMap | 둘 다 표시된 것만 재시작(공유 Secret의 오발동 방지) |
| `reloader.stakater.com/ignore: "true"` | Secret/ConfigMap | 이 리소스는 어떤 워크로드도 깨우지 않음 |
| `secretproviderclass.reloader.stakater.com/auto: "true"` | 워크로드 | CSI의 SecretProviderClass 변경 시 재시작 |
| `reloader.stakater.com/rollout-strategy: "restart"` | Argo Rollouts | 템플릿 패치 대신 파드 삭제로 재시작(드리프트 회피) |

Helm 차트에 **`reloader.enableCSIIntegration: true`**(기본 `false`)를 켜면 CSI 마운트 Secret 변경도 감지합니다. `auto`와 `search`는 함께 쓸 수 없고 `auto`가 우선합니다. `auto: "false"`는 워크로드 단위로 재시작을 끕니다.

주의할 점도 있습니다. Reloader는 **Secret이 바뀔 때마다** 롤아웃을 겁니다. 만들 때마다 새 값을 내는 생성기(3.5절)나 몇 분마다 값이 바뀌는 단기 토큰 Secret에 `auto: "true"`를 걸면 롤아웃이 폭주합니다. 이런 Secret에는 `match: "true"`+`search: "true"`, `reload` 지정, 또는 `ignore`로 범위를 좁히고, `refreshInterval` 자체를 늘리는 편이 낫습니다. Argo CD와 함께 쓰면 Reloader가 바꾼 파드 템플릿이 `OutOfSync`로 보일 수 있으므로 `ignoreDifferences`로 그 필드를 무시하거나, Argo Rollouts라면 `rollout-strategy: "restart"`를 검토합니다([GitOps와 Argo CD 실무 설계](/posts/gitops-argocd-production-design/) 4장).

### 5.3 애플리케이션 리로드 — Spring Boot 4의 경우

파드가 새 Secret을 받아도 앱이 시작할 때 읽은 값을 계속 쓰면 소용없습니다. Spring Boot 4는 환경 변수도 시작 시점에 읽고, 파일로 주입한 값도 앱이 다시 읽지 않으면 그대로 남습니다.

- **Spring Cloud AWS의 Secrets Manager 리로드**를 쓰면 앱이 주기적으로 Secrets Manager를 다시 읽고, 값이 바뀌었을 때만 빈을 갈아 끼웁니다(기본 확인 주기 1분). Spring Boot 4.x + Spring Cloud AWS 4.2.2 기준의 설정 세 줄과 두 전략의 차이는 [Spring에서 AWS Secrets Manager 시크릿을 재시작 없이 다시 읽기](/posts/spring-aws-secrets-manager-reload/)에 정리해 두었습니다.
- DB 비밀번호처럼 커넥션 풀이 들고 있는 값이라면, 빈만 바꿔도 기존 커넥션이 옛 비밀번호로 남습니다. 파드 롤아웃으로 새 풀을 만들거나 `maxLifetime` 안에 새 자격 증명으로 다시 연결되게 해야 합니다.
- 롤아웃 중 무중단을 지키는 조건은 3가지입니다. Readiness Probe가 통과하기 전에는 트래픽을 받지 않고, SIGTERM 뒤 처리 중인 요청을 끝내고 종료하고, `maxUnavailable`·PDB로 한 번에 내려가는 파드 수를 제한합니다. Probe 기본값과 실패 문턱은 [쿠버네티스 Probe와 리소스 제한](/posts/k8s-probes-and-resources-design/), 종료 순서와 예산은 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)에서 확인할 수 있습니다.

### 5.4 로테이션 순서 — 두 자격 증명을 겹쳐 둔다

무중단 로테이션의 핵심은 **새 값이 유효해진 뒤에 옛 값을 폐기하는 것**입니다. DB 사용자·비밀번호, API 키처럼 교체 순간 옛 값이 바로 무효가 되는 자격 증명이라면, 저장소에서 “새 값 발급(옛 값 유지) → 전파·롤아웃 → 구 값 사용 중단 확인 → 옛 값 폐기” 순서를 만듭니다.

```mermaid
stateDiagram-v2
    state "Active 활성" as Active
    state "Grace 공존" as Grace
    state "Retired 폐기" as Retired
    [*] --> Active: 신규 자격 증명 발급
    Active --> Grace: 로테이션 주기 도래
    Grace --> Grace: 새 파드 Ready · 새 값 확인
    Grace --> Retired: 구 값 사용 파드 0
    Retired --> [*]: 구 자격 증명 삭제
```

ESO의 `refreshInterval`·VSO의 재조정·Vault Agent의 리스 갱신이 새 값을 만든 뒤, Reloader(또는 파일을 감시하는 앱)가 파드를 새 값으로 옮깁니다. 이 흐름을 시퀀스로 그리면 이렇습니다.

```mermaid
sequenceDiagram
  participant V as Vault · AWS Secrets Manager
  participant E as External Secrets Operator
  participant A as API 서버 · etcd
  participant R as Reloader
  participant P as 파드
  E->>V: refreshInterval마다 읽기
  V-->>E: 새 시크릿 값
  E->>A: Secret 갱신
  A-->>R: watch 이벤트
  R->>A: 파드 템플릿에 재시작 시각 기록
  A-->>P: RollingUpdate · 새 파드 기동
  P->>P: Readiness 통과 후 트래픽
  Note over P: 환경 변수 대신 파일 마운트면<br/>kubelet이 볼륨 갱신
```

옛 값 폐기 시점은 가장 오래 남는 소비자가 정합니다. 롤아웃이 끝나기 전에 띄워진 파드, 커넥션 풀의 `maxLifetime`, 배치 Job, 캐시된 토큰의 만료를 모두 지나야 합니다. 이 대기 시간을 “유예 창”으로 문서화하고, 그 전에 옛 값을 지우지 않습니다. 롤아웃·회전 시간을 메트릭으로 남기면(예: ExternalSecret `Ready` 상태, Reloader 재시작 횟수, 401·인증 오류율) 유예 창이 충분한지 데이터로 판단할 수 있습니다.

## 6. 보안·운영 트러블슈팅 표와 실무 체크리스트

### 6.1 자주 겪는 증상

| 증상 | 원인 | 해결 |
|---|---|---|
| etcd의 Secret이 `k8s:enc:` 없이 평문 | `--encryption-provider-config` 없음 또는 `identity`가 첫 제공자 | KMS v2를 첫 제공자로 설정하고 전체 Secret 재저장 |
| KMS v2 설정에 `cachesize`를 넣어 오류 | v2는 `cachesize` 미지원 | 항목을 지우고 메모리 캐시에 맡김 |
| KEK를 바꿨는데 옛 키로 계속 쓰임 | `Status` 폴링 1분 + 최대 3분 coast | 3+N+M분 기다리거나 전체 Secret 재저장 |
| `no matches for kind "ExternalSecret" in version "external-secrets.io/v1beta1"` | 매니페스트·GitOps 동기화가 아직 `v1beta1` | `apiVersion`을 `external-secrets.io/v1`로 바꾸고 `--dry-run=server` 검증 |
| Helm 업그레이드 실패: `crds.unsafeServeV1Beta1 was removed in 3.0` | 차트 값이 남아 있음 | 클라이언트를 `v1`로 옮긴 뒤 값을 제거 |
| CRD 적용 거부: `status.storedVersions[0] ... "v1beta1"` | etcd에 `v1beta1` 저장 객체가 남음 | 모든 객체를 `v1`로 `replace`, 그다음 `storedVersions` 패치. CRD 삭제 금지 |
| Helm 릴리스 업그레이드·삭제 불가 | 이전 리비전 매니페스트에 `v1beta1` 객체 | 2.x에서 `v1`로 한 번 업그레이드하거나 Helm 문서대로 릴리스 매니페스트 갱신 |
| 업그레이드 후 편집자가 `SecretStore` 생성 불가 | 차트 3.0 RBAC 변경(#7463) | `platform-admin` 계열 역할 별도 바인딩, 집계 레이블 확인 |
| `unable to create session: an IAM role must be associated with service account` | EKS Pod Identity + `serviceAccountRef` 조합 | Store에서 `auth` 제거, 컨트롤러 SA 연결 + `role` 사슬 사용 |
| `AssumeRole` 시 `AccessDenied`(세션 태그) | 신뢰 정책에 `sts:TagSession` 또는 `PrincipalTag` 조건 없음 | 신뢰 정책에 `sts:TagSession`과 `aws:PrincipalTag/esoNamespace` 조건 추가 |
| 로테이션 후에도 파드가 옛 값 사용 | 환경 변수 주입, `subPath` 마운트, kubelet 갱신 지연, 앱이 시작 값 고정 | 환경 변수 대신 볼륨 마운트, Reloader 롤아웃, 앱 파일 감시 |
| Secret이 바뀔 때마다 롤아웃 폭주 | 생성기·짧은 TTL Secret + `auto: "true"` | `search`+`match`, `reload` 지정, `ignore`, `refreshInterval` 조정 |
| CSI 마운트 값이 회전되지 않음 | `enableSecretRotation` 꺼짐(alpha), 캐시 시간 미경과, provider gRPC 미지원 | 회전 켜기, `rotationPollInterval`·`SecretProviderClassPodStatus` 확인 |
| Sealed Secrets가 수동 수정한 Secret을 되돌림 | v0.41의 자동 복구(#2073) | 의도한 것이면 `--skip-recreate` 검토, 레이블·어노테이션 변경은 복구 대상 아님 |

### 6.2 실무 체크리스트 12항목

- [ ] 모든 클러스터에서 `--encryption-provider-config`를 확인하고 첫 제공자가 `kms` v2인지 본다. `identity`가 첫 번째면 KMS v2로 바꾸고 전체 Secret을 재저장한 뒤 제거한다.
- [ ] KMS KEK를 최소 90일마다 회전한다. `--encryption-provider-config-automatic-reload=true`, 플러그인 HA, `Status`·`key_id` 안정성, `timeout` 3초를 함께 점검한다.
- [ ] 재저장 후 `etcdctl`로 접두사 `k8s:enc:kms:v2:`를 확인하고, 키 백업과 상실 시 영향(해당 리소스 읽기 불가)을 문서화한다.
- [ ] Secret RBAC을 최소화한다. 사람에게 `get`·`watch`·`list`는 예외만, **`list`는 내용 조회와 같고 Pod 생성 권한은 그 네임스페이스 Secret 읽기와 같다**는 점을 팀에 공유한다. etcd 접근·백업·감사(audit) 규칙도 함께 정한다.
- [ ] 시크릿 전달 패턴을 서비스별로 정하고 문서화한다(Sealed Secrets·SOPS·ESO·VSO·CSI·Vault Agent). GitOps 저장소에는 참조와 암호문만 넣는다.
- [ ] ESO를 v3.0.0으로 올린다. `external-secrets.io/v1beta1` 문자열이 매니페스트·차트에 0건인지, `storedVersions`가 `v1`뿐인지, Helm 값 `crds.unsafeServeV1Beta1`이 없는지 확인한다.
- [ ] ESO 차트 3.0 RBAC 변경을 반영한다. `SecretStore`·`ClusterSecretStore`·생성기 관리는 `platform-admin` 계열 역할로 분리하고, 기존 ClusterRole 집계 레이블이 새 권한을 물려주지 않는지 확인한다.
- [ ] `ClusterSecretStore`는 `spec.conditions`(`namespaceSelector`·`namespaces`·`namespaceRegexes`)로 허용 네임스페이스를 좁히고, Store 생성 권한은 플랫폼 팀에만 둔다.
- [ ] EKS 인증 경계를 정한다. Pod Identity면 컨트롤러 SA 연결 + `spec.provider.aws.role` + `sessionTagsPolicy: Simple` + `sts:TagSession`·`PrincipalTag` 신뢰 조건, IRSA면 SA별 역할과 `ClusterSecretStore`의 `serviceAccountRef.namespace`를 확인한다.
- [ ] `ExternalSecret`의 `refreshInterval`(0이면 주기 동기화 없음), 기본 `creationPolicy: Owner`·`deletionPolicy: Retain`, 생성기가 호출마다 새 값을 만든다는 점을 검토하고 값을 정한다.
- [ ] 무중단 로테이션을 갖춘다. 갱신이 필요한 값은 환경 변수·`subPath` 대신 볼륨 마운트로 주고, Reloader는 `auto` 또는 `search`+`match`로 범위를 좁히며, Readiness·preStop·PDB로 롤아웃 중 이탈을 막고, 새 자격 증명 발급 → 전파·롤아웃 → 유예 창 → 옛 값 폐기 순서를 지킨다.
- [ ] Sealed Secrets는 `v0.41.2` 이상으로 올려 CVE-2026-59341이 해결됐는지 확인하고, sealing key 갱신(30일)과 실제 값 로테이션을 **둘 다** 운영한다. Vault·OpenBao·VSO·CSI 드라이버·Reloader는 버전을 고정하고 릴리스·CVE를 정기적으로 확인한다.

---

시크릿 관리는 도구 하나를 고르는 문제가 아니라 경계를 층층이 쌓는 문제입니다. etcd 저장은 KMS v2로, 접근은 RBAC과 네임스페이스로, 전달은 ESO v3나 VSO처럼 네이티브 Secret으로, 파드 반영은 Reloader와 애플리케이션 리로드로, 교체 순서는 두 자격 증명 공존으로 풀어야 합니다. 그리고 2026년 12월의 변화 — ESO v3.0.0의 `v1beta1` 제거와 RBAC 변경, Sealed Secrets의 CVE-2026-59341 — 은 지금 바로 버전을 확인해야 할 이유입니다. 컨트롤러 이미지를 서명·SBOM으로 검증하는 방법은 [공급망 보안: SBOM·cosign·SLSA 실무 설계](/posts/supply-chain-security-sbom-cosign-slsa-design/)에서 이어집니다.
