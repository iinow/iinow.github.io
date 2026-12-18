---
layout: post
title: "Kubernetes Gateway API 실무 설계 — Ingress-NGINX 은퇴부터 HTTPRoute, 카나리, TLS, Envoy Gateway까지"
summary: "Gateway API 실무 설계. GatewayClass·Gateway·HTTPRoute 3계층 역할 분리, v1.4~v1.7 Standard 기능, 카나리·타임아웃·재시도·TLS 패턴, Ingress-NGINX 마이그레이션 5대 함정, Envoy Gateway 정책까지."
image: /img/og/kubernetes-gateway-api-design.png
image_alt: "Kubernetes Gateway API 실무 설계 — Ingress-NGINX 은퇴부터 HTTPRoute, 카나리, TLS, Envoy Gateway까지"
category: 개발
lang: ko
ref: kubernetes-gateway-api-design
---

<dl class="facts">
  <div><dt>Ingress-NGINX</dt><dd>2026.03</dd></div>
  <div><dt>Gateway API</dt><dd>v1.7</dd></div>
  <div><dt>Retry</dt><dd>v1.7</dd></div>
  <div><dt>ReferenceGrant</dt><dd>v1</dd></div>
</dl>

## “2026년 3월, Ingress-NGINX는 보안 패치를 멈춥니다”

클러스터를 열어 보면 십중팔구 `ingress-nginx` 파드가 떠 있습니다. 쿠버네티스 초기부터 인그레스의 사실상 표준이었고, 수많은 매니지드 쿠버네티스 플랫폼이 이 컨트롤러를 애드온으로 제공해 왔습니다.

2025년 11월 12일, Kubernetes SIG Network와 Security Response Committee는 Ingress NGINX의 은퇴를 공식 발표했습니다.

> Best-effort maintenance will continue until March 2026. Afterward, there will be no further releases, no bugfixes, and no updates to resolve any security vulnerabilities that may be discovered.

핵심은 **이미 배포된 Ingress-NGINX는 그대로 계속 동작한다**는 점입니다. Helm 차트와 컨테이너 이미지도 남습니다. 그래서 은퇴하는 날 아무 일도 일어나지 않고, 직접 확인하지 않으면 은퇴한 줄 모른 채 지나가기 쉽습니다. 2026년 1월 29일 Steering Committee와 Security Response Committee는 다시 공동 성명을 내고 “약 50%의 클라우드 네이티브 환경이 이 도구에 의존한다”(Datadog 조사 인용)며 “준비할 시간이 두 달 남았다”고 못 박았습니다.

내 클러스터가 해당하는지는 명령 한 줄로 확인합니다.

```bash
kubectl get pods --all-namespaces \
  --selector app.kubernetes.io/name=ingress-nginx
```

이름이 비슷한 **F5의 NGINX Ingress**는 별개 프로젝트입니다. 쿠버네티스 커뮤니티가 은퇴시키는 것은 **Ingress-NGINX** 하나뿐이고, 둘은 데이터플레인으로 NGINX를 쓸 뿐 서로 무관합니다. 클라우드 벤더가 별도 지원 기간을 두기도 합니다 — 예를 들어 AKS의 애플리케이션 라우팅 애드온은 2026년 11월까지 치명적인 보안 패치만 지원한다고 밝혔습니다. 다만 그건 프로젝트의 수명을 벤더 쪽에서 잠시 늘려 줄 뿐, 오픈소스 프로젝트가 보안 패치를 멈추는 사실 자체를 바꾸지는 않습니다.

이 글은 그 이후의 설계입니다. Gateway API가 왜 Ingress의 후속으로 불리는지(3계층 역할 분리), v1.4부터 v1.7까지 무엇이 Standard로 올라왔는지, HTTPRoute로 카나리·타임아웃·재시도·TLS를 어떻게 쓰는지, Ingress-NGINX에서 옮길 때 반드시 밟게 되는 다섯 가지 함정과 Ingress2Gateway 1.0, 마지막으로 구현체 비교와 Envoy Gateway의 확장 정책까지 정리합니다. 무중단 종료 순서는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/), 파드 상태 점검은 [쿠버네티스 Probe와 리소스 제한](/posts/k8s-probes-and-resources-design/)에서 이어집니다.

## 1. 왜 지금 Gateway API인가 — Ingress-NGINX 은퇴와 3계층 역할 분리

### 1.1 2026년 3월, 유지보수가 끝난다

공지가 말하는 종료의 내용은 분명합니다. 2026년 3월까지는 베스트 에포트 유지보수가 이어지고, 그 뒤로는 새 릴리스도 버그 수정도 보안 취약점 대응도 없습니다. GitHub 저장소는 읽기 전용으로 남고, 이미 배포한 환경과 Helm 차트·이미지는 계속 쓸 수 있습니다. Ingress-NGINX를 대체하려던 후속 컨트롤러 InGate 역시 충분히 성숙하지 못해 함께 은퇴합니다.

유지보수가 무너진 이유로 공지는 두 가지를 듭니다. 하나는 오랫동안 한두 명이 퇴근 후·주말에 유지보수를 해 왔다는 인력 문제, 다른 하나는 유연함이 만들어 낸 기술 부채입니다.

> What were once considered helpful options have sometimes come to be considered serious security flaws, such as the ability to add arbitrary NGINX configuration directives via the “snippets” annotations. Yesterday's flexibility has become today's insurmountable technical debt.

`configuration-snippet`처럼 NGINX 설정을 그대로 끼워 넣는 annotation은 강력했지만, 이제는 보안 결함으로 분류됩니다. 공지의 권고는 명확합니다. Ingress를 계속 써야 한다면 다른 컨트롤러로, 그렇지 않다면 **“Ingress의 현대적 대체”인 Gateway API로** 옮기라는 것입니다.

### 1.2 하나의 Ingress에 얹힌 annotation vs 세 겹의 역할 분리

Ingress API는 단순합니다. 대신 구현체는 그 단순함을 비틀어 자기만의 기능을 **annotation과 ConfigMap, CRD**로 밀어 넣었습니다. rewrite, regex, 타임아웃, 본문 크기, CORS가 전부 `nginx.ingress.kubernetes.io/...` 같은 문자열 키가 됐고, 키 하나가 호스트 전체에 부수 효과를 내는 일도 생겼습니다(4.1절의 함정들입니다).

Gateway API는 이 문제를 **역할을 쪼개서** 풉니다.

- **`GatewayClass`** — 인프라 제공자의 몫입니다. 어떤 컨트롤러(데이터플레인)가 이 클래스를 처리하는지 정의합니다. Ingress의 `ingressClassName`에 해당하지만, 클러스터 관리자가 한 번 선언하고 끝나는 클러스터 수준 리소스입니다.
- **`Gateway`** — 클러스터 운영자(플랫폼 팀)의 몫입니다. 리스너(포트·프로토콜·호스트 이름), TLS 인증서, 외부 주소, 어떤 네임스페이스의 라우트를 붙일지(`allowedRoutes`)를 정합니다.
- **Route 리소스** — 애플리케이션 개발자의 몫입니다. `HTTPRoute`·`GRPCRoute`·`TLSRoute`(v1.5에서 v1)와 `TCPRoute`·`UDPRoute`(v1.6에서 v1)가 경로·헤더 매칭과 필터, 백엔드 가중치를 담습니다.

```mermaid
flowchart TD
  GC["GatewayClass<br/>인프라 제공자 · 컨트롤러"] --> GW["Gateway<br/>플랫폼 팀 · 리스너 · TLS · 주소"]
  GW --> HR["HTTPRoute<br/>앱 팀 · 경로 · 헤더 매칭"]
  GW --> GR["GRPCRoute<br/>gRPC 라우팅"]
  GW --> TR["TLSRoute<br/>SNI Passthrough"]
  HR --> SVC["Service<br/>앱 네임스페이스"]
  GR --> SVC
  TR --> SVC
  RG["ReferenceGrant<br/>교차 네임스페이스 허용"] -.-> HR
  RG -.-> GW
```

교차 네임스페이스 참조는 **`ReferenceGrant`**로 명시적으로 허용합니다. 예를 들어 `app-ns`의 `HTTPRoute`가 `backend-ns`의 Service를 가리키려면, **참조를 받는 쪽(`backend-ns`) 네임스페이스에** ReferenceGrant를 둡니다. 누가(어느 네임스페이스의 어떤 종류가) 내 리소스를 참조해도 되는지를 리소스 소유자가 결정하는 구조입니다.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: ReferenceGrant
metadata:
  name: allow-app-routes
  namespace: backend-ns        # 참조받는 Service의 네임스페이스
spec:
  from:
  - group: gateway.networking.k8s.io
    kind: HTTPRoute
    namespace: app-ns
  to:
  - group: ""
    kind: Service
    name: orders-api
```

스펙은 “교차 네임스페이스 Gateway–라우트 연결을 제외한 모든 교차 네임스페이스 참조에는 ReferenceGrant가 필요하다”고 규정합니다. 허용이 없으면 구현체는 참조를 거부해야 하고, Grant가 지워지면 이미 허용했던 접근도 회수해야 합니다. Gateway나 HTTPRoute가 다른 네임스페이스의 Secret(인증서)이나 Service를 가리킬 때도 마찬가지입니다. ReferenceGrant는 v1.5에서 `v1`으로 승격돼 `apiVersion: gateway.networking.k8s.io/v1`로 씁니다.

## 2. Gateway API v1.4 ~ v1.7 — Standard 채널에서 무엇이 바뀌었나

Gateway API는 두 채널로 배포됩니다. **Standard**는 GA 채널로, 여기 올라온 API는 하위 호환을 깨는 변경을 하지 않는다는 약속을 따릅니다. **Experimental**은 `v1alpha2` 같은 버전으로 더 자주 바뀝니다. v1.4 이후 1년 남짓 동안 Standard에 올라온 것들이 실무 선택지를 크게 바꿨습니다.

### 2.1 버전별 승격 타임라인

| 버전 | 시점 | Standard 승격 |
|---|---|---|
| v1.4 | 2025-10-06 | `BackendTLSPolicy`, `supportedFeatures`, Route rule `name` |
| v1.5 | 2026-02-27 | `TLSRoute` v1, `ListenerSet`, CORS 필터, `ReferenceGrant` v1 |
| v1.6 | 2026-06-29 | `TCPRoute`·`UDPRoute` v1, 실험 API 그룹 분리 |
| v1.7 | 2026-10-29 | HTTPRoute `retry` (`codes`·`attempts`·`backoff`) |

예전 글에서 본 `apiVersion: gateway.networking.k8s.io/v1beta1`은 낡은 스펙입니다. v1으로 올라온 리소스는 `v1`을 씁니다. 또 구현체보다 CRD를 먼저 올리면 컨트롤러가 모르는 리소스를 조용히 무시할 수 있으므로, 업그레이드 전에 양쪽 버전을 맞추고 `GatewayClass.status.supportedFeatures`로 실제 지원 여부를 확인합니다.

### 2.2 v1.4 — Gateway에서 백엔드까지 TLS, BackendTLSPolicy

v1.4(2025-10-06)의 가장 큰 변화는 **`BackendTLSPolicy`**가 Standard로 올라온 것입니다. 그전까지 Gateway API에는 Gateway에서 백엔드까지의 구간을 암호화하는 표준 API가 없었습니다.

- 대상은 `targetRefs`로 가리킨 Service이고, **Service와 같은 네임스페이스**에 있어야 합니다(네임스페이스 경계를 넘는 신뢰 공유를 막으려는 의도입니다).
- `validation.hostname`은 Gateway가 백엔드에 연결할 때 **SNI**로 쓰이면서, 기본적으로는 인증서 검증에도 쓰입니다.
- `subjectAltNames`를 지정하면 `hostname`은 SNI로만 쓰이고 검증은 SAN 목록으로 합니다. SAN은 최대 **5개**이며 Hostname·URI 타입을 쓸 수 있습니다. `hostname` 값 자체를 검증 대상에 넣으려면 SAN에 함께 적어야 합니다.
- CA는 `caCertificateRefs`(v1.4에서 최대 8개, v1.6에서 16개로 확대)나 `wellKnownCACertificates: System` 중 하나로 지정합니다.

같은 릴리스에서 **`GatewayClass.status.supportedFeatures`**도 Standard가 됐습니다. 구현체가 어떤 기능을 지원하는지 상태에 선언하면, 컨포먼스 테스트가 그 목록에 맞춰 돌아갑니다. “이 구현체가 `HTTPRouteRetryCodes`를 지원하나?” 같은 질문을 문서가 아니라 클러스터 상태로 확인할 수 있습니다.

```bash
kubectl get gatewayclass <이름> \
  -o jsonpath='{.status.supportedFeatures}'
```

세 번째는 라우트 규칙의 **`name`** 필드입니다(v1.4에서 `HTTPRouteRule`·`HTTPRouteMatch`에 추가, v1.7부터 Standard 채널에서 이름 유일성 검증). 상태 메시지·로그·정책의 `sectionName`이 특정 규칙을 가리킬 수 있어서, 규칙이 여러 개인 라우트에서 이름을 붙여 두면 운영이 편해집니다.

### 2.3 v1.5 — ReferenceGrant v1, TLSRoute v1, ListenerSet, CORS

v1.5(2026-02-27)는 실험 단계 기능을 한꺼번에 GA로 올린 릴리스입니다. Standard로 승격된 여섯 가지는 `ListenerSet`, `TLSRoute`, HTTPRoute CORS 필터, 클라이언트 인증서 검증, Gateway TLS 발원 인증서 선택, `ReferenceGrant`입니다.

- **`TLSRoute` v1** — 클라이언트가 TLS 핸드셰이크에서 보내는 **SNI**를 보고 백엔드로 흘려보냅니다. 리스너의 TLS 모드는 `Passthrough`와 `Terminate` 두 가지입니다. Passthrough에서는 암호화된 바이트 스트림을 그대로 넘겨 Gateway가 개인 키도 평문도 보지 못합니다. 서로 인증서를 직접 검증하는 상호 TLS, 또는 인증서를 Gateway에 둘 수 없는 환경에 맞습니다. TLSRoute의 CEL 검증은 쿠버네티스 1.31 이상이 필요합니다.
- **`ListenerSet`** — Gateway에 붙이는 리스너 묶음입니다. Gateway 하나에 64개까지만 리스너를 둘 수 있었던 한계를 넘길 수 있고, 리스너별 소유권을 앱 팀에 나눠 줄 수 있습니다. 단, 부모 Gateway가 `allowedListeners`로 허용해야 하며 **기본값은 불허**입니다. Gateway에 붙인 ReferenceGrant는 자식 ListenerSet에 상속되지 않습니다.
- **HTTPRoute CORS 필터** — `allowOrigins`(와일드카드 `*`·`https://*.bar.com` 같은 준지정 가능), `allowMethods`, `allowHeaders`, `exposeHeaders`, `allowCredentials`, `maxAge`를 라우트 규칙 필터로 선언합니다. Ingress 시절 `enable-cors` annotation을 별도 도구로 흉내 내던 일이 사라집니다.
- **클라이언트 인증서 검증(GEP-91)** 과 **Gateway TLS 발원 인증서 선택(GEP-3155)** 도 Standard가 됐습니다.

업그레이드할 때 걸리는 지점도 있습니다. v1.5 Standard CRD를 v1.4 이전 Experimental 위에 설치하면 기존 Experimental `TLSRoute`(`v1alpha2`)를 쓸 수 없습니다. 또한 v1.5는 **`safe-upgrades.gateway.networking.k8s.io`** ValidatingAdmissionPolicy를 함께 배포해 두 가지를 막습니다. ① Standard CRD 위에 Experimental CRD 설치, ② v1.5 이상 설치 후 v1.5 미만으로의 다운그레이드. 의도적으로 하려면 이 VAP를 먼저 지워야 한다고 릴리스 노트가 안내합니다.

### 2.4 v1.6 ~ v1.7 — 재시도가 Standard로

v1.6(2026-06-29)은 L4로 범위를 넓혔습니다. `TCPRoute`와 `UDPRoute`가 `v1`으로 GA가 되고, 앞으로 나올 실험 리소스는 `gateway.networking.k8s.io` 그룹에 버전만 다른 형태가 아니라 **`gateway.networking.x-k8s.io` 그룹과 `X` 접두사**(`XBackend`, `XMesh`)로 분리됩니다. `BackendTLSPolicy`의 CA 참조 상한도 8개에서 16개로 늘었습니다.

v1.7(2026-10-29)에서는 마침내 **HTTPRoute `retry`가 Standard**가 됐습니다. 필드는 `codes`, `attempts`, `backoff` 셋입니다.

- `codes` — 재시도할 HTTP 상태 코드. `500`, `502`, `503`, `504`는 항상 지원되고 그 밖의 코드는 구현체 지원에 따릅니다.
- `attempts` — **초기 요청 이후**의 최대 재시도 횟수입니다. 기본값 1, `2`면 최대 총 3번 요청합니다. v1.6에서 최소값이 1로 조여졌다가 v1.7에서 다시 0을 허용하도록 낮아져, `0`이면 그 규칙의 재시도를 끕니다.
- `backoff` — 재시도 사이 간격의 **기준값**입니다(`100ms`, `1s`). 실제 곡선과 지터는 구현체가 정하고, 즉시 재시도하는 구현체는 이 필드를 지원한다고 광고할 수 없습니다. 스펙은 지수 백오프와 지터를 흔한 구현으로 소개합니다.

재시도할 연결 오류의 범위도 스펙이 나눠 둡니다. 연결 자체가 안 됐거나(연결 타임아웃·연결 거부·TLS 핸드셰이크 실패), 백엔드가 **처리 전에** 거절한 경우(HTTP/2 `REFUSED_STREAM`, gRPC `UNAVAILABLE`)에는 재시도하도록 권장하고, 요청이 이미 처리됐을 수 있는 실패(요청 전송 후 연결 리셋 등)는 기본적으로 재시도하지 말라고 합니다 — 비멱등 요청에 안전하지 않기 때문입니다. 이 동작은 컨포먼스 기능 `HTTPRouteRetryCodes`·`HTTPRouteRetryConnectionError`로 나뉘어 있어, 구현체의 `supportedFeatures`에서 확인할 수 있습니다.

## 3. 실전 HTTPRoute 패턴 — 카나리, 타임아웃·재시도, TLS

### 3.1 weight로 카나리, 헤더로 사전 검증

트래픽 분할은 `backendRefs`의 `weight`로 합니다. 가중치는 비율이 아니라 **비례값**이고, 생략하면 1이며, 백엔드가 하나뿐이면 weight와 무관하게 100%를 받습니다. 헤더 매칭 규칙을 하나 더 두면 “먼저 테스트 트래픽만 신버전으로” 보낸 뒤 가중치를 올리는 카나리 순서를 그대로 표현할 수 있습니다. 매칭이 구체적일수록 우선순위가 높으므로 `x-canary: true` 요청은 weight 규칙보다 헤더 규칙에 먼저 걸립니다.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: orders-canary
  namespace: app-ns
spec:
  parentRefs:
  - name: prod-gateway
    sectionName: https
  hostnames:
  - orders.example.com
  rules:
  - name: canary-header
    matches:
    - headers:
      - name: x-canary
        value: "true"
    backendRefs:
    - name: orders-v2
      port: 8080
  - name: weighted-split
    matches:
    - path:
        type: PathPrefix
        value: /v1/orders
    filters:
    - type: RequestMirror
      requestMirror:
        backendRef:
          name: orders-v2-shadow
          port: 8080
    backendRefs:
    - name: orders-v1
      port: 8080
      weight: 90
    - name: orders-v2
      port: 8080
      weight: 10
```

`RequestMirror` 필터는 같은 요청을 복제해 다른 백엔드로 보내되 응답은 무시합니다. v1.2부터는 `percent`(정수)나 `fraction`으로 일부 비율만 미러링할 수 있어, 신버전에 운영 트래픽의 일부만 흘려 오류율·지연을 비교하기 좋습니다. 미러링은 어디까지나 부수 효과이므로 응답 지연에 영향을 주지 않지만, 복제된 요청이 백엔드 쓰기를 두 번 일으키지 않도록 `GET`처럼 읽기 전용 경로에만 거는 편이 안전합니다.

### 3.2 timeouts와 retry — 예산은 요청 전체에 걸고, 시도는 짧게

`timeouts`는 v1.2부터 Standard입니다. `request`는 클라이언트 요청에 응답하기까지의 전체 시간, `backendRequest`는 Gateway에서 백엔드로 나가는 **개별 시도**의 시간입니다. `backendRequest`는 `request`보다 클 수 없고, `0s`는 해당 타임아웃을 끄겠다는 뜻입니다.

```yaml
    timeouts:
      request: 2s
      backendRequest: 500ms
    retry:
      codes: [503, 504]
      attempts: 2
      backoff: 100ms
```

`retry`와 함께 쓸 때의 규칙이 중요합니다. **`request`가 설정돼 있으면 초기 요청과 모든 재시도가 그 시간 안에 끝나야 합니다.** 남아 있는 재시도는 취소되고 Gateway는 타임아웃 오류를 돌려줍니다. `backendRequest`는 재시도마다 따로 적용돼, 500ms 안에 응답이 없으면 그 시도를 끊고 다음 시도를 보냅니다.

숫자를 계산해 보면 이 조합은 500ms × 3번(초기 1 + 재시도 2) = 1.5s에 백오프 2번 200ms를 더해 1.7s, `request` 2s 안에 딱 맞게 들어갑니다. 공식 가이드의 예시(`request: 2s`, `backendRequest: 500ms`, `attempts: 3`)는 계산대로면 500ms × 4번 = 2.0s라 백오프가 끼어들 자리가 없습니다. 재시도를 넣을 때는 **“시도 횟수 × backendRequest + 백오프 합 < request”**를 직접 계산해 규칙을 정하는 편이 좋습니다.

비멱등 요청(멱등성 키 없는 `POST`)에 대해서는 `retry`를 신중해야 합니다. 스펙은 요청이 처리됐을 수 있는 실패를 기본으로 재시도하지 말라고 하지만, 연결 오류 재시도나 구현체 설정에 따라 중복 요청이 생길 수 있습니다. 결제·주문 경로라면 Gateway 재시도에 기대지 말고 [멱등성 키](/posts/idempotency-key-design/)나 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)의 원칙을 애플리케이션 쪽에 함께 두는 것이 안전합니다. 계층별 예산 설계는 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)와 함께 보면 좋습니다.

### 3.3 TLS 세 가지 모델 — Terminate, Passthrough, Re-encryption

Gateway API에서 TLS는 세 가지 모델로 정리됩니다.

```mermaid
flowchart TD
  C["클라이언트 TLS 연결"] --> Q{"Gateway가<br/>복호화하나?"}
  Q -->|"예 · 인증서는 Gateway"| T["Terminate<br/>Edge 종료"]
  Q -->|"아니오 · SNI만 본다"| P["TLSRoute Passthrough<br/>End-to-End 암호화"]
  T --> B{"백엔드까지<br/>다시 암호화?"}
  B -->|"아니오"| H["HTTP 백엔드 통신"]
  B -->|"예 · BackendTLSPolicy"| R["Re-encryption<br/>종료 후 재암호화"]
```

**Edge Terminate**는 가장 흔한 방식입니다. Gateway 리스너가 `mode: Terminate`로 인증서를 내려받고 복호화한 뒤, HTTP로 백엔드에 넘깁니다.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: prod-gateway
  namespace: infra
spec:
  gatewayClassName: envoy-gateway
  listeners:
  - name: https
    protocol: HTTPS
    port: 443
    hostname: orders.example.com
    tls:
      mode: Terminate
      certificateRefs:
      - kind: Secret
        name: orders-tls
    allowedRoutes:
      namespaces:
        from: Selector
        selector:
          matchLabels:
            gateway-access: "true"
```

**End-to-End Passthrough**는 Gateway가 인증서를 갖지 않고 SNI만 보고 `TLSRoute`로 넘기는 방식입니다. 리스너에 `mode: Passthrough`를 두고 `TLSRoute`를 붙입니다.

**Re-encryption**은 앞의 둘을 섞습니다. Gateway에서 한 번 복호화(`Terminate`)한 뒤, 백엔드 구간을 다시 암호화합니다. 이때 구간 설정을 담당하는 것이 2.2절의 `BackendTLSPolicy`입니다.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: BackendTLSPolicy
metadata:
  name: orders-upstream-tls
  namespace: app-ns             # Service와 같은 네임스페이스
spec:
  targetRefs:
  - group: ""
    kind: Service
    name: orders-api
  validation:
    hostname: orders-api.app-ns.svc.cluster.local
    wellKnownCACertificates: System
```

정리하면, **경로 라우팅이 필요하면 Terminate(+선택적 BackendTLSPolicy)**, **종단 간 암호화를 유지해야 하거나 Gateway에 키를 둘 수 없으면 Passthrough**입니다. 사내 CA·스템프 인증서를 쓰는 서비스 메시와 연동한다면 [gRPC 실무 설계](/posts/grpc-production-design/)에서 다룬 것처럼 TLS 종료 지점과 로드밸런싱 계층을 함께 봐야 합니다.

## 4. Ingress-NGINX 마이그레이션 5대 함정과 Ingress2Gateway 1.0

### 4.1 다섯 가지 함정 — 변환표가 맞아도 동작이 다르다

Ingress에서 HTTPRoute로 옮길 때 가장 위험한 것은 YAML이 잘못된 것이 아니라 **같은 YAML이 다른 동작을 하는 것**입니다. 쿠버네티스 공식 블로그(“Before You Migrate: Five Surprising Ingress-NGINX Behaviors You Need to Know”, 2026-02-27)가 정리한 다섯 가지를 순서대로 봅니다.

**① 정규식은 prefix + 대소문자 무시다**

Ingress-NGINX의 정규식 매칭은 기본이 **접두사 매칭이고 대소문자를 가리지 않습니다**. `/[A-Z]{3}`라는 패턴을 `use-regex: "true"`와 함께 넣으면 `/uuid`나 `/uuid/other`처럼 세 글자로 시작하는 모든 경로가 매칭됩니다. 반면 Istio·Envoy Gateway·Kgateway 같은 Envoy 계열 구현체의 `RegularExpression` 매칭은 **전체 문자열 대소문자 구분**입니다. 같은 패턴을 그대로 옮기면 `/uuid`는 매칭되지 않아 404가 납니다. 동작을 유지하려면 `(?i)/[a-z]{3}.*`처럼 명시해야 합니다.

**② `use-regex: "true"`는 같은 호스트의 모든 경로에 전파된다**

어떤 Ingress 하나에 `use-regex: "true"`가 붙으면, 그 호스트를 쓰는 **모든 Ingress의 모든 경로**가 정규식으로 취급됩니다. `Exact`로 적어 둔 `/Header`(오타)도 대소문자 무시 접두사 정규식이 되고, `/headers` 요청이 매칭됩니다. Gateway API는 `Exact`·`Prefix`를 정규식으로 조용히 해석하지 않으므로, 그대로 옮기면 `/headers`가 404가 됩니다. 의도적으로 유지하려면 `RegularExpression`과 `(?i)/Header`로 바꾸거나, 오타를 고쳐 `Exact` `/headers`로 둡니다.

**③ `rewrite-target`은 정규식을 암묵적으로 켠다**

`nginx.ingress.kubernetes.io/rewrite-target`이 있는 Ingress가 호스트에 하나라도 있으면, `use-regex`를 적지 않았어도 **그 호스트 전체가 정규식으로** 취급됩니다. Gateway API의 `URLRewrite` 필터는 그런 암묵적 전환을 하지 않으므로, Ingress-NGINX에서 우연히 매칭되던 오타 경로가 HTTPRoute에서는 404가 됩니다.

**④ 끝에 슬래시가 없는 요청은 자동으로 301 리다이렉트된다**

`/my-path/`를 `Exact`로 둔 Ingress에 `/my-path`로 요청이 오면, Ingress-NGINX는 404 대신 301로 `/my-path/`로 보냅니다. 적합한(conformant) Gateway API 구현체는 이런 리다이렉트를 **조용히 만들지 않습니다**. 클라이언트가 이 301에 의존한다면, HTTPRoute에 `RequestRedirect` 필터로 명시해야 합니다.

```yaml
  rules:
  - matches:
    - path:
        type: Exact
        value: /my-path
    filters:
    - type: RequestRedirect
      requestRedirect:
        statusCode: 301
        path:
          type: ReplaceFullPath
          replaceFullPath: /my-path/
  - matches:
    - path:
        type: Exact
        value: /my-path/
    backendRefs:
    - name: my-service
      port: 8000
```

**⑤ URL 정규화는 구현체마다 다르다**

Ingress-NGINX는 매칭 전에 **URL을 정규화**합니다. `.` 세그먼트 제거, `..`가 앞 세그먼트를 지우기, 연속 슬래시(`//`) 합치기입니다(RFC 3986 §6.2). Gateway API는 URL 정규화를 표준으로 정하지 않으며, Istio·Envoy Gateway·Kgateway는 `.`·`..`를 기본으로 정규화하지만 세부 동작은 구현체마다 다릅니다. `//` 합치기와 같이 구현체 기본값이 다른 항목은 구현체 문서를 확인하고, 실제 요청(`..`·`//`·`.` 포함)으로 직접 테스트해야 합니다.

다섯 가지 모두의 공통점은 **에러 없이 조용히 다르게 동작한다**는 것입니다. 마이그레이션 전에 같은 `curl` 목록을 Ingress-NGINX와 새 Gateway에 각각 던져 상태 코드·`Location` 헤더를 비교하는 절차가 필수입니다.

### 4.2 Ingress2Gateway 1.0 — 변환은 자동, 판단은 수동

앞의 함정들을 1번부터 직접 맞서지 않도록 SIG Network가 만든 변환 도구가 **Ingress2Gateway**입니다. 2026년 3월 20일 공개된 1.0은 Ingress-NGINX 지원을 크게 늘렸습니다. 1.0 이전에는 세 개만 변환했지만, 1.0은 CORS·백엔드 TLS·정규식·경로 rewrite 등 **30개 넘는 annotation**을 변환합니다. 각 annotation 조합에 대해 실제 Ingress-NGINX 컨트롤러와 여러 Gateway API 컨트롤러를 살려 라우팅·리다이렉트·rewrite 동작이 같은지 비교하는 컨트롤러 수준 통합 테스트도 포함합니다.

```bash
ingress2gateway print --providers=ingress-nginx --all-namespaces > gwapi.yaml
# 구현체 확장까지 같이 뽑으려면
ingress2gateway print --providers=ingress-nginx --namespace my-api \
  --emitter envoy-gateway > gwapi.yaml
```

도구의 진짜 가치는 변환 결과보다 **경고 로그**에 있습니다. `configuration-snippet`은 지원하지 않는다고 WARN을 남기고, `proxy-body-size`는 표준 Gateway API에 대응 필드가 없다고 알려 줍니다. `proxy-read-timeout`·`proxy-send-timeout`은 `timeouts.request`로 최선의 변환(best effort)을 했다는 경고가 붙습니다. 정규식 경로는 `(?i)/users/(\d+).*`처럼 Ingress-NGINX의 대소문자 무시 접두사 의미를 보존한 패턴이 나오는데, “대소문자 무시 정규식을 쓰고 있으니 바꾸고 싶을 수 있다”는 INFO 메시지가 함께 붙습니다. 대부분의 조직은 `(?i)`와 끝의 `.*`를 떼어 정확한 대소문자 구분 매칭으로 바꾸는 편이 낫다고 공식 블로그는 조언합니다. URL 정규화는 Gateway API가 표준으로 지원하지 않는다는 경고도 나옵니다.

전환 자체는 한 번에 하지 않습니다. Gateway API 사용자 가이드는 Ingress-NGINX를 지우지 않고 **Gateway를 나란히 띄워 서로 다른 외부 IP를 받은 뒤**, 검증이 끝난 호스트부터 가중치 DNS로 트래픽을 옮기라고 권합니다.

```mermaid
flowchart TD
  A["인그레스 인벤토리<br/>annotation 전수 조사"] --> B["ingress2gateway print<br/>--providers=ingress-nginx"]
  B --> C["경고 검토<br/>지원 안 되는 annotation"]
  C --> D["HTTPRoute 손질<br/>regex · rewrite · redirect"]
  D --> E["병행 배포<br/>Ingress · Gateway 별도 LB IP"]
  E --> F["가중치 DNS로<br/>트래픽 점진 전환"]
  F --> G["차이 확인 후<br/>Ingress 제거"]
```

## 5. 주요 구현체 비교와 Envoy Gateway 확장 정책

### 5.1 네 가지 구현체 한눈에

Gateway API는 API일 뿐 데이터플레인은 구현체가 정합니다. 실무에서 자주 비교되는 네 가지는 이렇습니다.

- **Envoy Gateway** — Envoy Proxy 기반입니다. `BackendTrafficPolicy`·`SecurityPolicy` 같은 자체 CRD로 요청 제한·서킷 브레이커·재시도·JWT/OIDC를 **선언적으로** 다룹니다. 정책 API가 가장 촘촘한 구현체로 꼽힙니다.
- **Cilium Gateway** — Cilium CNI 안에 들어 있는 eBPF 기반 구현체입니다. 커널에서 L3/L4/L7을 함께 처리해 고성능이고 네트워크 정책과 붙여 쓰기 좋습니다. 단, **`kubeProxyReplacement=true`**(과 `l7Proxy=true`)가 전제이고, HTTP 요청 제한(Rate Limiting)은 지원되지 않아(이슈 #33500) 별도 구현이 필요합니다.
- **NGINX Gateway Fabric** — NGINX(F5)가 내놓은 공식 Gateway API 구현체입니다. NGINX 운영 경험이 있는 팀에 친숙하지만, Ingress-NGINX와는 다른 프로젝트이므로 annotation이 그대로 통하지 않습니다.
- **Istio Gateway** — Envoy 기반이지만 Istio 컨트롤 플레인과 결합해 자동 mTLS·트래픽 관리·서비스 메시를 함께 쓸 수 있습니다. 서비스 메시 없이 게이트웨이로만 써도 됩니다.

### 5.2 Envoy Gateway 확장 정책 — targetRefs·targetSelectors와 mergeType

정책이 필요할 때 가장 먼저 눈에 들어오는 구현체가 Envoy Gateway입니다. 정책 CRD의 설계가 Gateway API의 attached policy 패턴을 잘 따릅니다.

- **`BackendTrafficPolicy`** — `rateLimit`(`local`/`global` 규칙), `circuitBreaker`(`maxConnections`·`maxPendingRequests`·`maxParallelRequests`·`maxParallelRetries` 기본값 1024, `retryBudget`), 재시도 등을 라우트·게이트웨이·백엔드에 붙입니다.
- **`SecurityPolicy`** — JWT/OIDC 인증, 외부 인증(ext-authz), 클라이언트 IP 허용·차단, CORS 등을 담당합니다. TCPRoute·UDPRoute에는 요청이 없으므로 IP 기반 인증만 적용됩니다.
- **대상 지정** — `targetRefs`(직접 참조)와 `targetSelectors`(라벨 선택) 두 방법을 지원하며 **둘 중 하나라도 맞으면 적용**됩니다. 대상은 `Gateway`, `ListenerSet`, `HTTPRoute`, `GRPCRoute`, `TCPRoute`, `UDPRoute`, `TLSRoute`입니다. 정책과 대상은 **같은 네임스페이스**에 있어야 합니다.
- **정책 병합(`mergeType`)** — `StrategicMerge`(전략적 병합) 또는 `JSONMerge`(RFC 7396). 플랫폼 팀이 Gateway 수준에 기본값을 두고 앱 팀이 라우트 수준에 자기 값을 더하는 계층 구조를 만들 수 있습니다. `mergeType`은 **라우트 같은 자식 리소스 대상에만** 쓸 수 있고 `Gateway`·`ListenerSet` 대상에는 못 씁니다. 비워 두면 병합 없이 가장 구체적인 정책 하나만 적용됩니다. 같은 기능이 양쪽에 있으면 자식 쪽이 이깁니다. 또 Gateway 리스너와 ListenerSet 리스너는 형제 범위라, ListenerSet을 거쳐 붙은 라우트 정책은 Gateway 리스너 정책과 합쳐지지 않습니다.

```yaml
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: BackendTrafficPolicy
metadata:
  name: orders-route-policy
  namespace: app-ns
spec:
  targetRefs:
  - group: gateway.networking.k8s.io
    kind: HTTPRoute
    name: orders-canary
  mergeType: StrategicMerge
  rateLimit:
    local:
      rules:
      - limit:
          requests: 100
          unit: Second
  circuitBreaker:
    maxConnections: 1024
    maxPendingRequests: 1024
    maxParallelRequests: 1024
```

`rateLimit`의 설계는 [API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/)와, `circuitBreaker`·재시도는 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)의 원칙을 그대로 선언적으로 옮긴 것입니다. 다만 정책은 Gateway API 표준이 아니라 구현체 확장이므로, 구현체를 바꾸면 정책 CRD도 다시 써야 합니다. 공통 부분(라우팅·가중치·타임아웃·재시도)은 표준 리소스에 두고, 차이 나는 부분만 확장 CRD에 두는 것이 이식성을 지키는 방법입니다.

### 5.3 선택 기준

```mermaid
flowchart TD
  Q["Gateway API 구현체 선택"] --> A{"서비스 메시를<br/>이미 쓰나?"}
  A -->|"예 · Istio"| I["Istio Gateway<br/>자동 mTLS · 메시 통합"]
  A -->|"아니오"| B{"Rate Limit · JWT 같은<br/>정책 CRD가 필요한가?"}
  B -->|"예"| E["Envoy Gateway<br/>BackendTrafficPolicy · SecurityPolicy"]
  B -->|"아니오"| C{"Cilium CNI의<br/>eBPF 계층을 쓰나?"}
  C -->|"예"| CI["Cilium Gateway<br/>kubeProxyReplacement 전제"]
  C -->|"아니오"| N["NGINX Gateway Fabric<br/>NGINX 운영 경험 활용"]
```

## 6. 마무리 — 도입 전 체크리스트

- **인벤토리** — `kubectl get pods -A -l app.kubernetes.io/name=ingress-nginx`로 사용 여부를 확인하고, 호스트·경로별 annotation(`use-regex`, `rewrite-target`, `configuration-snippet`, `proxy-*`)을 전수 조사한다.
- **역할 분리** — `GatewayClass`(인프라) / `Gateway`(플랫폼) / `HTTPRoute`·`GRPCRoute`·`TLSRoute`(앱)로 리소스를 나누고, 교차 네임스페이스 참조는 `ReferenceGrant`(v1)로 허용한다.
- **버전** — v1.5 이상이면 `ReferenceGrant`·`TLSRoute` `v1`·`ListenerSet`을 쓸 수 있고, `retry`는 v1.7부터 Standard다. CRD를 올리기 전에 구현체 릴리스 노트와 `GatewayClass.status.supportedFeatures`를 확인한다.
- **함정 테스트** — regex(접두사·대소문자), `use-regex` 전파, `rewrite-target`의 암묵적 정규식, 끝 슬래시 301, URL 정규화 다섯 가지를 같은 `curl` 목록으로 두 컨트롤러에서 비교한다.
- **도구** — `ingress2gateway print`로 옮기되 경고 로그를 다 읽는다. 병행 배포(별도 LB IP) 후 가중치 DNS로 호스트 단위 점진 전환한다.
- **TLS** — 라우팅이 필요하면 Terminate, 종단 간 암호화·키 미보관이 필요하면 TLSRoute Passthrough, 내부 재암호화는 같은 네임스페이스의 `BackendTLSPolicy`로 한다.
- **타임아웃·재시도** — `backendRequest ≤ request`, 재시도 전체가 `request` 안에 끝나도록 계산하고, 비멱등 요청은 멱등성 키와 함께 설계한다.
- **구현체** — 정책 CRD가 필요하면 Envoy Gateway, eBPF 성능·CNI 통합이면 Cilium Gateway, 메시 통합이면 Istio, NGINX 경험이면 NGINX Gateway Fabric을 검토한다.

Ingress-NGINX의 은퇴는 “컨트롤러 하나를 바꾸는 일”이 아니라 **네트워크 설정의 소유권을 역할별로 나누는 전환**입니다. Ingress 시절에는 한 리소스에 annotation으로 얹혀 있던 리다이렉트·정규식·타임아웃·TLS가, Gateway API에서는 각자 자기 자리를 가진 필드가 됩니다. 그 자리를 한 번 제대로 잡아 두면, 다음에 구현체를 바꿀 때도 옮겨야 하는 것은 표준 리소스뿐입니다. 함께 보면 좋은 글: [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/), [쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/), [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/), [API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/), [gRPC 실무 설계](/posts/grpc-production-design/).
