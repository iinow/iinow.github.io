---
layout: post
title: "Kubernetes NetworkPolicy와 Cilium(eBPF) 실무 설계 — 기본 거부, ClusterNetworkPolicy, DNS·L7, Hubble까지"
summary: "Cilium 1.20.6 기준으로 기본 거부 설계와 DNS egress, ClusterNetworkPolicy 계층 평가, toFQDNs와 L7 정책의 함정, Hubble 드롭 진단과 점진 도입을 정리합니다."
image: /img/og/kubernetes-networkpolicy-cilium-ebpf-design.png
image_alt: "Kubernetes NetworkPolicy와 Cilium(eBPF) 실무 설계 — 기본 거부, ClusterNetworkPolicy, DNS·L7, Hubble까지"
category: 개발
lang: ko
ref: kubernetes-networkpolicy-cilium-ebpf-design
---

<dl class="facts">
  <div><dt>Cilium</dt><dd>1.20.6</dd></div>
  <div><dt>CNP API</dt><dd class="long">v1beta1</dd></div>
  <div><dt>정책 계층</dt><dd class="long">L3·L4·L7</dd></div>
  <div><dt>Hubble 메트릭</dt><dd>:9965</dd></div>
</dl>

NetworkPolicy는 YAML을 적용하는 순간 끝나는 설정이 아닙니다. 네임스페이스에 기본 거부를 걸면 그 순간 CoreDNS로 가는 53번 질의가 막혀 모든 파드의 이름 해석이 멈추고, egress까지 좁히면 외부 API·오브젝트 스토리지·모니터링 스크래퍼가 줄줄이 끊깁니다. 정책 자체는 단순한 허용 목록이지만, **어느 CNI가 어떻게 집행하고, 기본 거부가 어느 시점에 켜지고, 거부된 패킷을 어디서 볼 수 있는지**를 모르면 배포마다 장애를 만듭니다.

2026년 12월 기준 Cilium의 최신 안정판은 `v1.20.6`(2026-12-17)이고, `v1.20.0`(2026-07-29 GA)에서 쿠버네티스의 클러스터 단위 정책 API인 **ClusterNetworkPolicy(KCNP)** 를 공식 지원하기 시작했습니다. 같은 흐름에서 업스트림 `network-policy-api`는 `v0.3.1`(2026-11-19)을 내며 `ClusterNetworkPolicy`를 `v1beta1`로 올렸습니다. 즉 지금은 "네임스페이스 NetworkPolicy만 쓰던 시절"과 "플랫폼 팀이 클러스터 가드레일을 `Admin`·`Baseline` tier로 선언하는 시절" 사이의 전환점입니다.

이 글은 **Cilium 1.20.6, `policy.networking.k8s.io/v1beta1`(network-policy-api v0.3.1)** 을 기준으로, NetworkPolicy를 프로덕션에 올리기 전에 정해야 할 설계를 여섯 갈래로 정리합니다.

1. eBPF 기반 네트워킹과 Cilium 1.20 현황 — identity, netkit, 정책 형식 비교
2. 계층형 평가 모델 — `ClusterNetworkPolicy`의 `Admin` → `NetworkPolicy` → `Baseline`과 `Accept`·`Deny`·`Pass`
3. 방향별 Default-Deny 실무 설계 — DNS, kubelet 프로브, 네임스페이스 격리 YAML
4. `toFQDNs`와 L7 DNS·HTTP 정책 설계 — 다섯 가지 함정, 신뢰 경계, 성능 트레이드오프
5. Hubble 관측성과 드롭 원인 진단 — `hubble observe`, 메트릭, `POLICY_DENIED` 대 conntrack
6. 점진적 도입 전략과 프로덕션 체크리스트 12항목

## 1. eBPF 기반 네트워킹과 Cilium 1.20 현황

### 1.1 정책이 집행되는 자리 — eBPF와 identity

Kubernetes의 NetworkPolicy 오브젝트에는 집행 엔진이 없습니다. API 서버는 YAML을 저장할 뿐이고, 실제로 패킷을 허용하거나 버리는 쪽은 CNI입니다. Cilium은 정책을 각 엔드포인트(파드)의 네트워크 장치에 붙인 eBPF 프로그램과 **엔드포인트별 BPF 정책 맵**으로 컴파일합니다. 패킷이 들어오면 먼저 ipcache에서 상대 IP의 **보안 identity**(라벨에서 계산한 숫자)를 찾고, 그 identity·방향·프로토콜·포트로 정책 맵을 한 번 조회해 허용/거부를 결정합니다. iptables 체인을 선형으로 훑는 방식이 아니라 맵 조회 한 번이라, 파드가 늘어도 정책 판정 비용이 급격히 늘지 않습니다.

identity는 파드 라벨뿐 아니라 `host`(로컬 노드), `remote-node`(다른 노드), `world`(클러스터 밖), `cluster`, `health`, `init`, `kube-apiserver` 같은 예약 identity에도 붙습니다. 1.20에서는 메시 전체를 가리키는 `cluster-mesh` 엔티티가 추가돼, 여러 클러스터에 걸친 정책을 더 짧게 쓸 수 있습니다. 서비스 로드밸런싱도 eBPF에서 처리하므로 `kubeProxyReplacement=true`로 kube-proxy를 대체할 수 있고, 이때 소켓 수준 로드밸런싱과 Maglev(가중치 `service.cilium.io/weight` 포함)를 씁니다.

정책 형식은 넷입니다. 표준 `NetworkPolicy`(L3·L4), 쿠버네티스 `ClusterNetworkPolicy`(클러스터 단위, L3·L4), 확장 CRD인 `CiliumNetworkPolicy`(L3–L7), 그리고 네임스페이스가 없는 `CiliumClusterwideNetworkPolicy`입니다. 이들을 동시에 쓸 수는 있지만, 어느 규칙이 어느 트래픽을 허용하는지 사람이 추적하지 못하게 되면 의도치 않은 허용이 생깁니다. 관측(Hubble) 없이 여러 형식을 섞지 않는 것이 원칙입니다.

### 1.2 Cilium 1.20과 1.20.6에서 운영과 맞닿은 변화

| 버전 | 날짜 | 운영과 맞닿은 변화 |
|---|---|---|
| `v1.20.0` | 2026-07-29 GA | KCNP 공식 지원(`Admin`·`Baseline` tier), `bpf.datapathMode=auto`(지원 커널이면 netkit, 기본값은 veth), IPv6 egress 정책 거부 시 ICMPv6 Destination Unreachable 응답(IPv4는 1.19), `cluster-mesh` 정책 엔티티, Gateway API v1.6.1·Kubernetes v1.36·Envoy v1.37.x 기준 |
| `v1.20.6` | 2026-12-17 | FQDN 서브시스템 성능 수정(다수 호스트명이 소수 IP에 매핑될 때 stall), `TRACE_REASON_ENCRYPTED` 구분, `/var/run/cilium` 읽기 권한 축소, 정책 포트 범위 검증(Envoy NACK 방지), Hubble 흐름 로그 exporter의 이전 L7 필드 잔존 수정, netkit 잔여 `lxc*`/`tmp*` 링크 수정 |

1.20.0에는 KCNP `matchExpressions`가 엔드포인트 선택에서 무시되던 문제(`In`이 아무것도 선택하지 않고 `NotIn`이 전부 선택)의 수정도 포함됐습니다. KCNP는 이제 막 들어온 기능이므로, 실무에서는 **패치 버전을 고정하고 알려진 이슈를 같이 보는 것**이 중요합니다.

1.20에서 정책과 직결되는 나머지 변화는 이렇습니다.

- **BPF 정책 맵 인코딩 최적화**: `remote-node`·`world`에 의미적 와일드카드 identity를 써서 큰 클러스터의 정책 맵 부담을 줄였습니다.
- **정책 거부 응답**(`--policy-deny-response=icmp`, 실험적): egress 거부 시 조용히 버리는 대신 ICMP Destination Unreachable을 돌려줘 애플리케이션이 타임아웃 대신 즉시 실패를 받게 합니다. IPv4·IPv6 egress 파드 트래픽에만 적용되고, 응답을 받으려면 ICMP ingress가 정책에 허용돼 있어야 합니다.
- **ConfigMap 드리프트 감지**: ConfigMap 변경 뒤 재시작이 필요한 에이전트를 지표로 알 수 있습니다.
- **ztunnel identity 관리**: 내부 CA 또는 SPIRE 발급 신원으로 파드 간 트래픽을 암호화합니다(내부 CA/SPIRE, 같은 노드 파드 간 포함).
- **업그레이드 시 주의**: `.spec.ingress[].toPorts[].rules`의 `kafka`·`l7`·`l7proto` 필드를 쓰는 정책은 제거해야 하고, `spec`과 `specs`를 모두 비운 빈 `CiliumNetworkPolicy`·`CiliumClusterwideNetworkPolicy`는 이제 admission에서 거부됩니다. `CiliumEnterprise` 수준의 레거시 상호 인증(Mutual Auth)은 deprecated입니다.

### 1.3 netkit과 kube-proxy 대체

1.20의 `bpf.datapathMode=auto`는 커널 6.8 이상과 eBPF host-routing이 갖춰진 노드에서 **netkit**(L3 모드)을 자동 선택하고, 아니면 veth로 폴백합니다. 기본값은 여전히 `veth`입니다. 주의할 점이 있습니다.

- netkit은 **eBPF host-routing이 필수**이고, `bpf.tproxy=true`와 호환되지 않습니다. `auto`에 tproxy가 켜져 있으면 netkit이 가능해도 veth로 내려가고, netkit을 명시한 채 tproxy를 켜면 에이전트가 시작되지 않습니다.
- 기존 veth 파드가 있는 클러스터에서 `auto`로 바꿨는데 netkit이 감지되면, CNI가 생성된 파드의 장치를 바꿀 수 없어 **에이전트가 오류로 멈춥니다**. 노드를 drain하고 교체하거나, 새로 합류하는 노드에만 per-node 설정으로 켜야 합니다. 상태 확인은 `cilium status`의 Device Mode(configured/operational)로 합니다.

### 1.4 정책 형식 비교

| 항목 | NetworkPolicy | ClusterNetworkPolicy | CiliumNetworkPolicy·CCNP |
|---|---|---|---|
| 범위 | 네임스페이스 | 클러스터 | 네임스페이스 / 클러스터(CCNP) |
| 계층 | 없음 | `Admin`·`Baseline` | 없음 |
| 동작 | 허용 목록 | `Accept`·`Deny`·`Pass` | 허용 + `ingressDeny`·`egressDeny` |
| 기본 거부 | 선택된 방향 자동 | 없음(암묵 격리 없음) | 선택된 방향 자동(`enableDefaultDeny`) |
| L7 | 없음 | 없음 | HTTP·DNS |
| 피어 | 파드·네임스페이스·CIDR | 파드·네임스페이스(수신), +노드·CIDR·도메인(송신) | 파드·CIDR·엔티티·FQDN |
| 버전 | `networking.k8s.io/v1` | `policy.networking.k8s.io/v1beta1` | `cilium.io/v2` |

세 형식 모두 라벨로 피어를 고르고, Service의 ClusterIP가 아니라 **목적지 파드**에 대해 판정합니다. 다른 점은 "규칙을 누가 쓸 수 있나"(네임스페이스 소유자냐 플랫폼 팀이냐), "거부를 명시할 수 있나", "L7까지 볼 수 있나"입니다.

## 2. 계층형 평가 모델 — ClusterNetworkPolicy와 Accept·Deny·Pass

### 2.1 AdminNetworkPolicy에서 ClusterNetworkPolicy로

네임스페이스 소유자가 쓰는 `NetworkPolicy`만으로는 플랫폼 팀이 보장해야 하는 가드레일 — 클라우드 메타데이터 서비스(`169.254.169.254`) 차단, 테넌트 간 통신 금지, 모니터링 스크레이프 상시 허용 — 을 표현할 수 없습니다. 처음 나온 것이 `v1alpha1`의 `AdminNetworkPolicy`와 `BaselineAdminNetworkPolicy`였고, 최신 `v1alpha1`은 `v0.1.7`로 유지보수 중입니다.

업스트림은 이 둘을 **단일 CRD + `tier` 필드**로 합쳤습니다. `v0.2.0`(2026-04-21)에서 `v1alpha2` `ClusterNetworkPolicy`가 소개되며 `Allow` 동작이 `Accept`로, `ports` 필드가 `protocols`로 바뀌었고 규칙·피어 상한은 100에서 25로 줄었습니다. `v0.3.0`(2026-11-06)에서 `v1beta1`로 승격돼 **storage version**이 됐고, `v1alpha2`는 호환을 위해 계속 served 상태입니다(스키마가 같아 변환 웹훅이 필요 없습니다). `v0.3.1`(2026-11-19)은 `cnp` 단축 이름을 제거했습니다 — 이제 `kubectl get cnp`는 통하지 않고 `kubectl get clusternetworkpolicy`를 써야 합니다.

### 2.2 평가 순서와 우선순위

정책은 세 계층을 순서대로 통과합니다.

- **Admin tier**: 클러스터 관리자가 설정한 보안 규칙으로, 네임스페이스 정책을 포함한 다른 어떤 정책으로도 덮어쓸 수 없습니다. `Accept`나 `Deny`로 최종 결정이 나면 평가가 끝납니다.
- **NetworkPolicy tier**: 표준 `NetworkPolicy`(그리고 Cilium 구현에서는 `CiliumNetworkPolicy`·`CiliumClusterwideNetworkPolicy`)가 여기서 평가됩니다. 표준 `NetworkPolicy`는 해당 방향으로 자기가 선택한 파드에 대해 **항상 최종 결정**을 내리며, 어떤 `NetworkPolicy`도 선택하지 않은 파드만 `Baseline`으로 내려갑니다.
- **Baseline tier**: 네임스페이스 `NetworkPolicy`가 덮어쓸 수 있는 클러스터 기본값입니다. 클러스터 전체의 기본 자세를 뒤집을 때 씁니다.

```mermaid
flowchart TB
  S["연결 · 방향별 평가"] --> A["Admin tier<br/>ClusterNetworkPolicy<br/>priority 낮은 순 · 규칙 순서"]
  A -->|"Accept 또는 Deny"| F1["최종 결정"]
  A -->|"Pass 또는 일치 없음"| N["NetworkPolicy tier<br/>NetworkPolicy · CiliumNetworkPolicy"]
  N -->|"표준 NetworkPolicy가<br/>이 방향을 선택"| F2["최종 결정"]
  N -->|"아무 정책도<br/>선택하지 않음"| B["Baseline tier<br/>ClusterNetworkPolicy<br/>priority 낮은 순 · 규칙 순서"]
  B -->|"Accept 또는 Deny"| F3["최종 결정"]
  B -->|"일치 없음"| F4["기본 허용<br/>(모든 파드 통신 가능)"]
```

계층 안에서는 **priority가 낮을수록 먼저**이고(0~1000), 한 정책 안에서는 **위에 쓴 규칙이 먼저**입니다. 같은 tier에서 두 정책의 priority가 같고 둘 다 연결에 일치하면 어느 쪽이 적용될지 정의되지 않으므로, 넓게 일치하는 정책일수록 priority를 고유하게 줘야 합니다. 한 정책에 ingress 규칙 25개, egress 규칙 25개까지 넣을 수 있습니다.

중요한 성질이 하나 있습니다. **ClusterNetworkPolicy는 명시한 규칙만 평가하며, 암묵적 격리(implicit deny)를 만들지 않습니다.** `NetworkPolicy`는 선택한 순간 그 방향을 기본 거부로 바꾸지만, CNP의 `Deny`는 그 규칙에 일치하는 트래픽만 버립니다. 어느 계층에서도 허용·거부가 정해지지 않은 연결은 기본 허용입니다(단, 그 파드를 표준 `NetworkPolicy`가 선택했다면 그 tier에서 최종 거부됩니다).

### 2.3 Admin tier — 덮어쓸 수 없는 가드레일

가장 흔한 두 가지 가드레일이 메타데이터 서비스 차단과 모니터링 허용입니다.

```yaml
apiVersion: policy.networking.k8s.io/v1beta1
kind: ClusterNetworkPolicy
metadata:
  name: admin-deny-cloud-metadata
spec:
  tier: Admin
  priority: 10
  subject:
    namespaces: {}
  egress:
    - name: deny-imds
      action: Deny
      to:
        - networks: ["169.254.169.254/32"]
```

`subject.namespaces: {}`는 모든 네임스페이스의 파드를 선택합니다(hostNetwork 파드는 subject에 포함되지 않습니다). 우선순위 10번인 이 `Deny`는 어떤 네임스페이스 정책이 `Accept`로 열려 해도 무시합니다. `to.networks`는 CIDR 밖의 개체를 겨냥한 것이지만 **클러스터 내부 트래픽도 함께 검사**되므로, `0.0.0.0/0`을 Deny하면 파드 간 IPv4 통신까지 막힙니다. 그런 넓은 규칙을 쓰려면 앞에 파드 트래픽을 `Pass`하는 규칙을 둡니다.

다음은 모니터링 스크레이프를 상시 허용하고, 파드 간 트래픽은 네임스페이스 정책에 위임하는 Admin 정책입니다.

```yaml
apiVersion: policy.networking.k8s.io/v1beta1
kind: ClusterNetworkPolicy
metadata:
  name: admin-scrape-and-delegate
spec:
  tier: Admin
  priority: 20
  subject:
    namespaces: {}
  ingress:
    - name: accept-monitoring-scrape
      action: Accept
      from:
        - namespaces:
            matchLabels:
              kubernetes.io/metadata.name: monitoring
      protocols:
        - tcp:
            destinationPort:
              number: 9090
    - name: pass-pod-to-pod
      action: Pass
      from:
        - pods:
            namespaceSelector: {}
```

`Accept`는 상대가 응답하고 관련 ICMP를 주고받는 것까지 허용하며, 목적지의 ingress 규칙은 여전히 따로 적용됩니다. `Pass`는 현재 tier의 나머지 규칙을 건너뛰고 다음 tier로 넘깁니다. Admin tier의 `Pass`는 "이 트래픽은 네임스페이스 소유자가 정하게 두겠다"는 선언이고, 정책 안에서 규칙 순서가 우선순위이므로 더 구체적인 예외를 위에 두고 넓은 위임을 아래에 둡니다.

### 2.4 Baseline tier — 클러스터 기본 자세 뒤집기

Baseline tier의 대표적인 용도는 위임받은 것 외의 파드 간 통신을 기본으로 거부하는 것입니다. 공식 사용자 스토리(Story 5)의 예시도 ingress를 `Deny`하는 형태입니다.

```yaml
apiVersion: policy.networking.k8s.io/v1beta1
kind: ClusterNetworkPolicy
metadata:
  name: baseline-default-deny
spec:
  tier: Baseline
  priority: 1000
  subject:
    namespaces: {}
  ingress:
    - name: deny-all-ingress
      action: Deny
      from:
        - namespaces: {}
  egress:
    - name: deny-all-egress
      action: Deny
      to:
        - namespaces: {}
        - networks: ["0.0.0.0/0", "::/0"]
```

동작을 정확히 이해해야 합니다. `v1beta1`의 ingress 피어는 `namespaces`·`pods`만 고를 수 있어서(네트워크 CIDR 피어는 egress에만 있습니다) 이 정책의 ingress 차단은 **파드에서 오는 트래픽**에 적용됩니다. egress 쪽은 CIDR까지 덮어 외부로 나가는 트래픽과 파드 간 트래픽을 모두 막습니다. 그리고 네임스페이스 소유자가 그 파드에 대한 `NetworkPolicy`를 하나라도 만들면, 그 파드는 `NetworkPolicy` tier에서 최종 결정을 받으므로 Baseline은 그 파드에 적용되지 않습니다. 즉 "NetworkPolicy를 쓰지 않은 파드는 서로 못 통신하고, 통신이 필요한 팀은 자기 NetworkPolicy로 허용한다"는 화이트리스트 체계가 됩니다.

다만 `v1beta1`의 ingress 피어가 CIDR을 지원하지 않으므로, "클러스터 밖에서 들어오는 모든 트래픽 차단"까지 Baseline CNP 하나로 표현되지는 않습니다. 그런 경계는 Cilium `CiliumClusterwideNetworkPolicy`의 `fromEntities: [world]` 같은 형식이나 게이트웨이 계층 정책과 함께 설계합니다.

### 2.5 Cilium 1.20에서 KCNP 켜기와 함정

Cilium 1.20에서 KCNP는 **옵트인**입니다. 에이전트 플래그 `--enable-k8s-cluster-network-policy`(Helm `k8sClusterNetworkPolicy.enabled=true`)를 켜고, CRD를 직접 설치해야 합니다. `v0.3.1` CRD는 `v1alpha2`와 `v1beta1`을 함께 served하고 스키마가 같으므로 Cilium 1.20(문서상 `v1alpha2` 구현)과 함께 써도 호환됩니다. (1.21 개발 문서 기준으로는 `k8sClusterNetworkPolicy.enabled`와 CRD 설치가 기본 활성화될 예정입니다.)

- **전체 적합성을 원하면 `policyCIDRMatchMode=pods,nodes`**: KCNP API는 CIDR 규칙이 파드·노드 IP에도 일치해야 한다고 규정합니다. Cilium의 기본 `ipBlock`은 클러스터 내부 IP와 일치하지 않으므로, Helm `policyCIDRMatchMode={pods,nodes}`(Beta)를 줘야 합니다. 다만 `pods`를 켜면 CIDR 규칙에 일치하는 파드마다 identity가 하나씩 더 생기므로 identity 압박을 함께 봐야 합니다.
- **Admin tier는 `CiliumClusterwideNetworkPolicy`보다 위**: Cilium 클러스터 가드레일을 `CiliumClusterwideNetworkPolicy`로 쓰고 있었다면, KCNP `Admin`으로 옮길 때 우선순위 관계를 반드시 확인합니다.
- **알려진 이슈를 같이 본다**: 1.20.0~1.20.1에는 `policyEnforcementMode=always`에서 어떤 ingress 정책도 선택하지 않은 파드의 kubelet 프로브(`reserved:host`)가 거부되는 회귀가 보고됐고(#48444), 1.20.5 이상에는 Admin tier `Pass` 규칙과 새로 생긴 identity가 만날 때 최대 우선순위 `Deny` 항목이 BPF 정책 맵에 생기는 문제가 열려 있습니다(#50859). KCNP는 도입 전에 실제 트래픽으로 반드시 검증합니다.

## 3. 방향별 Default-Deny 실무 설계

### 3.1 방향별로 켜지는 기본 거부

기본 거부는 정책이 아니라 **부수 효과**입니다. Cilium 문서의 표현을 그대로 옮기면 이렇습니다.

- 어떤 규칙이 엔드포인트를 선택하고 그 규칙에 ingress 섹션이 있으면, 엔드포인트는 ingress에 대해 기본 거부가 됩니다.
- egress 섹션이 있으면 egress에 대해 기본 거부가 됩니다.

두 방향은 독립적입니다. ingress 규칙 하나만 걸면 파드는 밖으로 마음껏 나갈 수 있고, egress 규칙 하나만 걸면 들어오는 트래픽은 그대로 통과합니다. 표준 `NetworkPolicy`에서 `policyTypes`를 생략하면 규칙 내용으로부터 추론되는데, egress 규칙이 하나라도 있으면 ingress와 egress 둘 다 영향받는 것으로 추론됩니다. 그래서 "egress만 좁히려고 만들었는데 ingress까지 막혔다"는 일이 생깁니다. `policyTypes`를 항상 명시합니다.

Cilium `CiliumNetworkPolicy`·`CiliumClusterwideNetworkPolicy`에는 이 부수 효과를 끄는 `enableDefaultDeny: {ingress: false, egress: false}`가 있습니다. DNS 가시성이나 감사용 정책을 클러스터 전체에 먼저 깔 때 유용합니다. 다만 **L7 규칙에는 이 필드가 적용되지 않습니다** — L7 허용을 포함하지 않는 HTTP·DNS 규칙은 기본 거부를 꺼 두어도 트래픽을 떨어뜨립니다.

### 3.2 DNS egress — 가장 먼저 깨지는 곳

egress 기본 거부를 걸고 가장 먼저 잃는 것이 이름 해석입니다. CoreDNS는 보통 `kube-system` 네임스페이스의 `k8s-app: kube-dns` 파드로 돌고, UDP 53과 TCP 53을 **둘 다** 허용해야 합니다. 응답이 커지면 DNS가 TCP로 넘어갑니다.

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: allow-dns-egress
  namespace: shop
spec:
  podSelector: {}
  policyTypes: [Egress]
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: kube-system
          podSelector:
            matchLabels:
              k8s-app: kube-dns
      ports:
        - protocol: UDP
          port: 53
        - protocol: TCP
          port: 53
```

`kubernetes.io/metadata.name`은 쿠버네티스가 모든 네임스페이스에 붙이는 라벨이라, 네임스페이스 이름으로 직접 고정할 수 있습니다. 한 `to` 항목 안에 `namespaceSelector`와 `podSelector`를 같이 쓰면 AND 조건입니다(둘을 별도 항목으로 나누면 OR가 되어 모든 네임스페이스가 열립니다).

**NodeLocal DNSCache**를 쓰는 클러스터라면 이야기가 다릅니다. 파드의 DNS 질의는 `kube-dns` Service가 아니라 노드 로컬 주소(예: `169.254.20.10`)로 가고, 이는 hostNetwork로 뜬 DaemonSet이 응답합니다. `namespaceSelector` 규칙만으로는 허용되지 않으니 노드 CIDR을 `ipBlock`으로 허용하거나, Cilium이면 `toEntities: [host]`·`remote-node` 규칙을 따로 둡니다.

### 3.3 kubelet 프로브와 host·remote-node — 흔한 오해

"ingress 기본 거부를 걸면 kubelet 프로브가 막혀 CrashLoopBackOff에 빠진다"는 말이 널리 돌아다닙니다. Cilium에서는 **기본적으로 사실이 아닙니다**. Cilium 문서는 "kubelet이 각 파드에 대해 헬스 체크를 실행할 수 있도록 기본적으로 로컬 호스트에서 각 파드로 들어오는 모든 ingress 트래픽을 항상 허용한다"고 명시합니다(에이전트 설정 `allow-localhost=auto`는 쿠버네티스에서 "항상 허용"으로 해석됩니다). `reserved:host` identity에서 오는 로컬 프로브가 기본 거부와 무관하게 통과합니다.

그래도 프로브를 잃는 경우는 있습니다.

- **`allow-localhost=policy`로 바꾼 클러스터**: 로컬 호스트도 예외가 아니게 됩니다. 이때는 `fromEntities: [host]`를 허용하는 정책이 필요합니다.
- **`policyEnforcementMode=always` + 1.20 초기 버전**: 아무 ingress 정책도 선택하지 않은 파드의 프로브가 거부되는 회귀가 #48444로 열려 있습니다. 전역 `always` 모드를 쓰고 있다면 프로브 실패를 의심합니다.
- **다른 노드나 hostNetwork 파드에서 오는 트래픽**: Prometheus를 hostNetwork 파드로 돌리거나, 노드익스포터·게이트웨이 컨트롤러를 hostNetwork로 띄우면 출발지가 파드가 아니라 노드(`reserved:host` 또는 `reserved:remote-node`)입니다. 표준 `NetworkPolicy`의 `podSelector`·`namespaceSelector`로는 hostNetwork 파드를 고를 수 없고, Cilium 정책에서는 `fromEntities: [host, remote-node]`로 다룹니다.

### 3.4 네임스페이스 격리 예제

`shop` 네임스페이스를 양방향 기본 거부로 시작해서 필요한 흐름만 여는 예입니다.

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: default-deny-all
  namespace: shop
spec:
  podSelector: {}
  policyTypes: [Ingress, Egress]
```

빈 규칙과 함께 `policyTypes: [Ingress, Egress]`를 주면 `shop`의 모든 파드가 양방향 기본 거부가 됩니다. 여기에 앞 절의 `allow-dns-egress`를 함께 적용하면 DNS가 살아납니다. NetworkPolicy는 **여러 정책의 합집합**으로 허용 목록을 만들기 때문에, `default-deny-all`과 `allow-dns-egress`가 함께 있다고 DNS가 다시 막히지 않습니다.

다음은 `storefront`에서 `orders-api`의 8080 포트로 들어오는 것만 허용하는 ingress 규칙과, `orders-api`에서 `data` 네임스페이스의 PostgreSQL 5432로 나가는 것만 허용하는 egress 규칙입니다.

```yaml
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: orders-api-ingress
  namespace: shop
spec:
  podSelector:
    matchLabels:
      app: orders-api
  policyTypes: [Ingress]
  ingress:
    - from:
        - podSelector:
            matchLabels:
              app: storefront
      ports:
        - protocol: TCP
          port: 8080
---
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata:
  name: orders-api-egress
  namespace: shop
spec:
  podSelector:
    matchLabels:
      app: orders-api
  policyTypes: [Egress]
  egress:
    - to:
        - namespaceSelector:
            matchLabels:
              kubernetes.io/metadata.name: data
          podSelector:
            matchLabels:
              app: postgres
      ports:
        - protocol: TCP
          port: 5432
```

`orders-api-ingress`의 `from`에 있는 `podSelector`는 같은 네임스페이스(`shop`)의 파드만 고릅니다. 다른 네임스페이스에서 오는 트래픽을 허용하려면 `namespaceSelector`를 함께 적습니다. 포트 `8080`은 **목적지 파드의 컨테이너 포트**입니다. Service가 `80`을 받아 `8080`으로 보내고 있어도 NetworkPolicy에는 `8080`을 적어야 합니다.

### 3.5 자주 밟는 함정

| 함정 | 증상 | 대응 |
|---|---|---|
| egress 기본 거부 후 CoreDNS 53 누락 | 모든 이름 해석 실패(`no such host`) | `kube-dns`로 UDP·TCP 53 허용, NodeLocal DNSCache면 그 주소도 |
| Service 포트를 적음 | 일부 연결이 거부되거나 엉뚱한 포트가 열림 | 목적지 파드의 컨테이너 포트로 적는다 |
| `ipBlock`이 파드 IP와 불일치 | 클러스터 내부 트래픽 허용이 안 됨 | Cilium 기본은 내부 IP 미일치. `policyCIDRMatchMode` 또는 파드 셀렉터 |
| `policyTypes` 생략 | egress 정책을 걸었는데 ingress도 막힘 | `policyTypes`를 명시한다 |
| hostNetwork 파드가 선택되지 않음 | 게이트웨이·스크레이퍼가 드롭 | `entities`(`host`·`remote-node`) 또는 노드 CIDR |
| CNI가 정책을 지원하지 않음 | 정책을 적용해도 통과 | 먼저 CNI의 NetworkPolicy 지원 여부를 확인한다 |

## 4. toFQDNs와 L7 DNS·HTTP 정책 설계

### 4.1 L7 정책이 필요한 순간

L3·L4 정책은 "어느 IP·포트로"만 말합니다. 하지만 실무 요구는 더 구체적입니다. "이 파드는 `api.stripe.com:443`에만 나가야 한다", "이름이 맞아도 `GET /public`만 허용한다", "DNS는 우리가 확인한 도메인만 질의하게 한다". `toFQDNs`와 L7 DNS·HTTP 규칙이 이 요구를 받습니다.

중요한 전제가 있습니다. L7 정책은 노드 로컬 **Envoy** 프록시(에이전트 내장 또는 DaemonSet)와 **DNS Proxy**를 거칩니다. L7 정책이 걸린 트래픽은 에이전트 가용성에 의존하고, 프록시 경유 비용이 붙습니다. 그래서 모든 트래픽을 L7로 올리지 말고 민감한 흐름에만 씁니다.

### 4.2 DNS Proxy와 toFQDNs 동작

`toFQDNs` 규칙은 IP 목록을 직접 쓰지 않고 도메인 이름으로 L3 허용을 만듭니다. 이 이름이 어떤 IP인지 알아내는 것은 **DNS Proxy**입니다. 에이전트에 있는 DNS Proxy가 파드의 egress DNS 질의를 가로채 응답에서 IP를 읽고, TTL을 지키며 캐시한 뒤, `toFQDNs` 셀렉터에 일치하는 IP를 `fqdn:<이름>` identity로 ipcache에 넣습니다. 그리고 그 IP에 대한 L3 허용 규칙(선택적으로 L4/L7 포함)이 정책 맵에 들어갑니다.

```mermaid
sequenceDiagram
  participant P as 파드 payments-api
  participant D as DNS Proxy (cilium-agent)
  participant K as CoreDNS kube-dns
  participant E as Envoy (cilium-agent)
  participant S as api.stripe.com
  P->>D: DNS 질의 api.stripe.com 53/UDP
  D->>D: rules.dns matchName 검사
  D->>K: 허용된 질의 전달
  K-->>D: 응답 IP 198.51.100.7 TTL 60
  D->>D: fqdn 캐시 적재 IP를 ipcache에 fqdn identity로 등록
  D-->>P: 응답 반환
  P->>E: HTTPS 443 연결 198.51.100.7
  E->>E: toFQDNs 일치 + L4·L7 규칙 평가
  E-->>S: 허용된 연결
  S-->>P: 응답
```

이 그림에서 두 규칙이 **따로 있어야** 합니다. DNS Proxy가 응답을 봐야 IP를 학습하고, 학습된 IP가 있어야 `toFQDNs`가 허용할 대상을 압니다. 문서는 "`toFQDNs` 규칙은 엔드포인트를 덮는 L7 DNS 규칙이 없으면 아무 일도 하지 않는다"고 못 박습니다.

### 4.3 올바른 YAML과 잘못된 YAML

올바른 예입니다. DNS 질의를 `kube-dns`로만 인터셉트하고 확인할 이름만 통과시킨 뒤, 별도 egress 규칙에서 443/TCP만 허용합니다.

```yaml
apiVersion: cilium.io/v2
kind: CiliumNetworkPolicy
metadata:
  name: payments-egress
  namespace: payments
spec:
  endpointSelector:
    matchLabels:
      app: payments-api
  egress:
    - toEndpoints:
        - matchLabels:
            k8s:io.kubernetes.pod.namespace: kube-system
            k8s:k8s-app: kube-dns
      toPorts:
        - ports:
            - port: "53"
              protocol: UDP
            - port: "53"
              protocol: TCP
          rules:
            dns:
              - matchName: "api.stripe.com"
              - matchPattern: "*.stripe.com"
    - toFQDNs:
        - matchName: "api.stripe.com"
        - matchPattern: "*.stripe.com"
      toPorts:
        - ports:
            - port: "443"
              protocol: TCP
```

잘못된 예는 `rules.dns` 없이 L4 53번만 허용하는 경우입니다.

```yaml
  egress:
    - toEndpoints:
        - matchLabels:
            k8s:io.kubernetes.pod.namespace: kube-system
            k8s:k8s-app: kube-dns
      toPorts:
        - ports:
            - port: "53"
              protocol: UDP
    - toFQDNs:
        - matchName: "api.stripe.com"
```

겉보기에는 DNS가 통과하고 443도 `toFQDNs`로 열려 있을 것 같지만, L7 DNS 규칙이 없으니 DNS Proxy가 응답을 보지 않아 IP를 학습하지 못합니다. 이름 해석은 성공하고, 그다음 TCP 연결이 정책에 막혀 타임아웃(`curl` exit 28)이나 연결 거부로 이어집니다. 증상만 보면 "DNS는 되는데 밖으로 못 나간다"로 보여서 원인을 찾기 어렵습니다.

또 다른 잘못된 형태는 `toFQDNs`와 다른 L3 피어를 한 egress 규칙에 섞는 것입니다. `toFQDNs` 규칙에는 `toEndpoints`·`toCIDRs` 같은 다른 L3 피어를 함께 넣을 수 없으므로, DNS 허용과 FQDN 허용은 반드시 별도 egress 항목으로 씁니다.

### 4.4 L7 HTTP 정책 — 거부는 패킷 드롭이 아니다

HTTP 규칙은 L4 규칙에 `rules.http`로 붙습니다. `method`·`path`·`host`·`headers`를 쓸 수 있고, `method`·`path`·`host`는 확장 POSIX 정규식입니다. 경로는 `/`로 시작해야 하고, 정규식은 묵시적으로 전체 일치가 아니므로 `$`로 끝을 고정하는 편이 안전합니다.

```yaml
apiVersion: cilium.io/v2
kind: CiliumNetworkPolicy
metadata:
  name: orders-http
  namespace: shop
spec:
  endpointSelector:
    matchLabels:
      app: orders-api
  ingress:
    - fromEndpoints:
        - matchLabels:
            k8s:io.kubernetes.pod.namespace: shop
            app: storefront
      toPorts:
        - ports:
            - port: "8080"
              protocol: TCP
          rules:
            http:
              - method: "GET"
                path: "/api/v1/orders/[0-9]+$"
              - method: "POST"
                path: "/api/v1/orders$"
```

L7 규칙은 L3·L4와 결정적으로 다릅니다. **위반해도 패킷을 버리지 않고 애플리케이션 프로토콜에 맞는 거부 응답을 돌려줍니다** — HTTP는 `403`, DNS는 `REFUSED`입니다. 그래서 Hubble에는 `http-request DROPPED`처럼 보여도 클라이언트는 HTTP 403을 받고, 패킷 드롭 메트릭(`hubble_drop_total`)에는 잡히지 않습니다. L7 거부를 드롭 알림으로 찾으려 하면 영원히 못 찾습니다.

주의할 함정도 있습니다. 같은 L4 규칙(같은 포트)이 정책에 L4 규칙과 L7 규칙으로 함께 있으면 **L7 규칙이 무효**가 됩니다. 위 예에서 `rules.http` 없는 8080/TCP 규칙을 하나 더 두면 그 순간 403 대신 모든 요청이 통과합니다. L7을 걸 포트에는 L7 규칙 하나만 둡니다. 또 L7 메트릭(HTTP 등)은 L7 가시성을 켠 파드에서만 나옵니다.

### 4.5 다섯 가지 함정

| 함정 | 증상 | 해결 |
|---|---|---|
| `rules.dns` 없이 `toFQDNs`만 사용 | DNS는 성공, 후속 연결 타임아웃 | L7 DNS 규칙으로 Proxy가 응답을 보게 한다 |
| 같은 egress 규칙에 `toFQDNs`와 `toEndpoints`·`toCIDRs` 혼용 | 정책이 의도대로 적용되지 않음 | L3 피어를 나눠 별도 egress 항목으로 둔다 |
| 같은 포트에 L4 규칙과 L7 규칙 공존 | L7이 무시되고 전부 허용 | L7 규칙 하나만 남긴다 |
| DNS `matchPattern: "*"` | 모든 응답을 캐시·identity 증가·에이전트 부하 | `matchName`을 우선하고 패턴은 꼭 필요할 때만 |
| `*.example.com`이 apex를 제외·검색 도메인 미허용 | `example.com` 질의 거부, `svc.cluster.local.` 조회 실패, musl 이미지 오류 | `matchName` 병기, `*.*.svc.cluster.local.` 명시, `ndots`·`nameError` 조정 |

와일드카드와 검색 경로는 따로 설명할 가치가 있습니다. `*.github.com`은 `sub.github.com`에 일치하지만 `github.com`에는 일치하지 않습니다(apex가 필요하면 `matchName`을 함께). `toFQDNs.matchPattern`에는 연쇄 서브도메인을 덮는 `**.cilium.io` 접두사가 따로 있습니다. 쿠버네티스에서 L7 DNS 정책을 쓰면 `service.namespace.svc.cluster.local.` 형태의 질의를 `*.*.svc.cluster.local.`처럼 **명시적으로** 허용해야 하고, `/etc/resolv.conf` 검색 목록에 기대어 짧은 이름으로 조회하는 클라이언트는 완성된 FQDN까지 허용해야 합니다. Alpine/musl 계열 이미지는 DNS `REFUSED`를 일반 실패로 취급해 검색 목록 탐색을 멈추므로, 에이전트 옵션 `--tofqdns-dns-reject-response-code=nameError`로 `NXDOMAIN`을 돌려주게 하거나 파드 `dnsConfig`의 `ndots`를 조정합니다.

### 4.6 신뢰 경계와 성능 트레이드오프

- **DNS 인터셉트는 클러스터 DNS로만**: Cilium 문서는 L7 DNS 정책을 쓸 때 질의를 `kube-dns` 같은 클러스터 DNS로만 가로채라고 강하게 권고합니다. 다른 리졸버까지 가로채면 덜 신뢰할 수 있는 DNS 서버가 `toFQDNs`가 학습하는 IP를 흔들 수 있어, DNS 기반 정책의 신뢰 경계 자체가 넓어집니다.
- **노드 안 파드들이 학습 결과를 공유**: 한 에이전트가 관리하는 모든 파드의 응답에서 본 IP가 정책에 쓰이므로, 같은 노드의 다른 파드가 질의한 이름의 IP도 허용됩니다. TTL이 지나면 캐시에서 빠지고, 새 IP는 다시 질의를 거쳐야 허용됩니다. IP 회전이 잦은 CDN·클라우드 서비스는 간헐적 실패로 나타납니다.
- **IP 하나에 이름이 여럿**: CDN처럼 여러 도메인이 같은 IP를 쓰면, 그 IP가 여러 `toFQDNs` 셀렉터의 라벨을 받을 수 있고 허용 범위가 IP를 따릅니다. 이름 단위 격리를 보장해야 하는 상대라면 FQDN 정책만으로는 부족합니다.
- **identity 증가**: `toFQDNs`에 일치하는 IP 조합마다 identity가 하나씩 생깁니다. `identity_label_sources{type="fqdn"}` 지표와 `fqdn_selectors` 지표로 개수를 감시합니다. 1.20.6의 FQDN 서브시스템 성능 수정은 "다수 호스트명이 소수 IP에 매핑"되는 경우의 stall을 고친 것입니다.
- **프록시 경유 비용**: L7 정책은 Envoy를 거치므로 지연·CPU가 늘고, 에이전트가 재시작되면 해당 L7 트래픽이 영향을 받습니다. L7이 필요한 흐름만 좁게 걸어 둡니다.

디버깅은 에이전트에서 `cilium-dbg fqdn cache list`로 학습된 이름·TTL·IP를, `cilium-dbg ip list | grep <IP>`로 `fqdn:<이름>` identity를 확인합니다.

## 5. Hubble 관측성과 드롭 원인 진단

### 5.1 Hubble의 구조와 observe 명령

각 노드의 `cilium-agent`에 Hubble이 내장돼 로컬 흐름을 관찰하고, **Hubble Relay**가 모든 노드의 에이전트를 모아 클러스터 전체 흐름을 보여 줍니다. Hubble UI와 `hubble observe` CLI는 Relay를 통해 전체를 보거나, 특정 에이전트 안에서 그 노드의 흐름만 볼 수 있습니다. 정책을 쓰기 전에 Hubble(Relay·UI·메트릭)을 먼저 켜는 이유가 여기에 있습니다 — 정책이 막은 트래픽의 근거가 Hubble 흐름뿐입니다.

```bash
hubble observe --namespace shop --verdict DROPPED --since 1m
```

출력은 이런 모양입니다.

```
Oct 31 15:02:11.419: shop/storefront:51234 <> shop/orders-api-7c9d8b6f5-x2k4p:8080 Policy denied DROPPED (TCP Flags: SYN)
```

같은 흐름을 JSON으로 보면 원인 코드와 정책 이름을 함께 읽을 수 있습니다.

```bash
hubble observe --namespace shop --verdict DROPPED --since 1m -o json | \
  jq '{src: .source.pod_name, dst: .destination.pod_name, verdict, reason: .drop_reason_desc}'
```
```json
{"src":"storefront","dst":"orders-api-7c9d8b6f5-x2k4p","verdict":"DROPPED","reason":"POLICY_DENIED"}
```

`policy-verdict:none INGRESS DENIED` 줄은 "어떤 규칙도 이 흐름을 허용하지 않았다"는 뜻이고, 이어지는 `Policy denied DROPPED` 줄이 실제 드롭입니다. 정책 감사 모드에서는 드롭 대신 `AUDITED` 판정이 남고, 1.20부터는 감사 판정에도 책임 정책 이름이 붙습니다(`--print-policy-names`).

### 5.2 어느 노드의 에이전트를 보느냐

정책 위반은 **정책이 집행되는 노드**에서 관찰됩니다. ingress 정책은 목적지 파드가 있는 노드의 에이전트가 판정하고, egress 정책은 출발지 파드가 있는 노드의 에이전트가 판정합니다. 그래서 노드 하나의 에이전트 안에서 `hubble observe`를 실행하면 반대쪽 노드에서 드롭된 흐름은 보이지 않습니다. Relay를 쓰면 모든 노드가 합쳐지지만, 특정 노드에서 직접 볼 때는 맞는 파드를 골라야 합니다.

```mermaid
flowchart TB
  C["출발지 파드<br/>노드 A"]
  D["목적지 파드<br/>노드 B"]
  C --> E1{"노드 A cilium-agent<br/>egress 정책 허용?"}
  E1 -->|"거부"| X1["노드 A에서 DROPPED<br/>drop_reason_desc POLICY_DENIED"]
  E1 -->|"허용"| T["노드 간 전달"]
  T --> E2{"노드 B cilium-agent<br/>ingress 정책 허용?"}
  E2 -->|"거부"| X2["노드 B에서 DROPPED<br/>drop_reason_desc POLICY_DENIED"]
  E2 -->|"허용"| OK["FORWARDED<br/>목적지에 전달"]
```

```bash
# 파드가 어느 노드에 있는지
kubectl -n shop get pod -o wide
# 그 노드의 Cilium 파드 이름을 찾아 직접 실행
kubectl -n kube-system get pod -l k8s-app=cilium -o wide
kubectl -n kube-system exec <cilium-pod-on-node> -c cilium-agent -- \
  hubble observe --verdict DROPPED --since 5m
```

`kubectl exec ds/cilium -- hubble observe`는 DaemonSet 파드 중 하나를 임의로 골라 실행하므로, 노드를 지정해야 하는 조사에는 쓰지 않습니다.

### 5.3 드롭 원인 구분

드롭이 모두 정책 때문은 아닙니다. `drop_reason_desc`를 먼저 읽고 볼 곳을 정합니다.

| `drop_reason_desc` (monitor 문구) | 뜻 | 볼 곳 |
|---|---|---|
| `POLICY_DENIED` (`Policy denied`, 133) | 정책이 허용하지 않은 흐름 | 그 방향을 선택한 정책·셀렉터·포트 |
| `POLICY_DENY` (`Policy denied by denylist`, 181) | `ingressDeny`·`egressDeny` 명시 규칙 | deny 규칙과 우선순위 |
| `UNSUPPORTED_L3_PROTOCOL` (`Unsupported L3 protocol`, 139) | IPv4 전용 클러스터의 IPv6 등 미지원 L3 | 정책이 아니라 트래픽·IP 모드 |
| `INVALID_SOURCE_IP` (`Invalid source ip`, 132) | 위조·비정상 출발지 IP | 라우팅·멀티홈·정책 아님 |
| `CT_MAP_INSERTION_FAILED` (`CT: Map insertion failed`, 155) | conntrack 맵 고갈 | `--conntrack-gc-interval`, `bpf-ct-global-*-max` |
| `STALE_OR_UNROUTABLE_IP` (`Stale or unroutable IP`, 151) | 사라진 파드 IP 등 낡은 목적지 | 엔드포인트 정리·ipcache |

`CT: Map insertion failed`는 정책과 무관한 자원 고갈입니다. `cilium-dbg monitor --type drop`에서 이 문구가 보이면 conntrack 테이블이 차고 있다는 뜻이므로, `--conntrack-gc-interval`을 낮추거나 `bpf-ct-global-tcp-max`·`bpf-ct-global-any-max`를 늘립니다(동적 GC 간격 `0`이 기본).

### 5.4 메트릭으로 드롭 추적 — 9965 포트

Hubble 메트릭은 각 에이전트의 `:9965/metrics`로 Prometheus 형식으로 노출됩니다(Helm `hubble.metrics.enabled`). `drop` 메트릭의 기본 라벨은 `reason`·`protocol`뿐이라 "누가 거부됐는지"는 알려 주지 않습니다. 컨텍스트 옵션을 붙여야 출발지·목적지 라벨이 생깁니다.

```yaml
hubble:
  enabled: true
  relay:
    enabled: true
  ui:
    enabled: true
  metrics:
    enabled:
      - dns
      - drop:sourceContext=pod;destinationContext=pod
      - flow
      - flows-to-world
```

`sourceContext=pod`는 `namespace/pod` 형식의 `source`·`destination` 라벨을 붙입니다(`namespace`, `workload`, `dns`, `ip` 등도 가능). 파드 단위 라벨은 시리즈 수를 빠르게 늘리므로, 큰 클러스터에서는 `namespace`로 시작해 필요할 때 좁히는 편이 좋습니다. `hubble.metrics.dynamic.enabled=true`의 동적 exporter를 쓰면 에이전트 재시작 없이 메트릭 구성을 바꿀 수 있습니다.

자주 쓰는 PromQL은 이렇습니다.

```promql
# 사유별 드롭 증가율
sum by (reason) (rate(hubble_drop_total[5m]))

# 네임스페이스 shop에서 정책으로 거부된 상대별 증가율
sum by (destination) (
  rate(hubble_drop_total{reason="POLICY_DENIED", source=~"shop/.*"}[5m])
)

# 세계(world)로 나가는 흐름의 거부
sum by (verdict) (rate(hubble_flows_to_world_total[5m]))
```

`hubble_flows_processed_total`은 `protocol`·`type`·`subtype`·`verdict` 라벨의 흐름 처리 수이고, `hubble_flows_to_world_total`은 목적지 identity에 `reserved:world`가 포함된 non-reply 흐름을 셉니다. 후자는 기본적으로 `Policy denied` 사유의 드롭만 포함하고, `any-drop` 옵션을 주면 모든 드롭을 셉니다. L7 계열 메트릭은 L7 가시성을 켠 파드에서만 나옵니다.

드롭 급증은 배포 직후 오류 예산 소진과 거의 같이 나타나므로, [SLO와 알림 실무 설계 — Error Budget, Multi-Burn-Rate, Prometheus 3.17, Alertmanager까지](/posts/slo-alerting-burn-rate-alertmanager-design/)에서 다룬 번레이트 알림과 같은 시각에 대시보드에 올려 둡니다.

### 5.5 정책 디버깅 순서

1. `cilium-dbg endpoint list`로 파드의 엔드포인트 ID와 정책 적용 상태를 확인합니다.
2. `cilium-dbg endpoint get <id>`로 그 엔드포인트에 걸린 규칙 라벨을, `cilium-dbg policy get <라벨>`로 해당 정책 원문을 확인합니다.
3. `hubble observe --pod <ns>/<pod> --verdict DROPPED --since 5m -o json`으로 `drop_reason_desc`와 출발지·목적지 identity를 봅니다.
4. FQDN 정책이면 `cilium-dbg fqdn cache list`와 `cilium-dbg ip list | grep <IP>`로 학습 여부를 확인합니다.
5. Hubble이 꺼져 있으면 맞는 노드에서 `cilium-dbg monitor --type drop`으로 대체합니다.

## 6. 점진적 도입 전략과 체크리스트

### 6.1 다섯 단계

```mermaid
flowchart TB
  S0["0. 관측 먼저<br/>Hubble Relay · UI<br/>drop 메트릭"]
  S1["1. Egress 기본 거부<br/>CoreDNS 53 허용<br/>감사 모드로 확인"]
  S2["2. 양방향 기본 거부<br/>명시 허용 규칙 추가"]
  S3["3. 민감 흐름만 L7<br/>DNS · toFQDNs<br/>HTTP 메서드·경로"]
  S4["4. 클러스터 가드레일<br/>Admin · Baseline CNP"]
  S0 --> S1 --> S2 --> S3 --> S4
```

- **0단계 — 관측**: 정책을 쓰기 전에 Hubble과 `drop`·`flow` 메트릭을 켭니다. 지금 어떤 흐름이 오가는지 모르는 상태에서 기본 거부를 걸면 장애만 만듭니다.
- **1단계 — egress부터**: ingress보다 egress 기본 거부가 영향 범위가 좁습니다. 네임스페이스 하나에서 egress 기본 거부 + DNS 허용을 적용하고, 정책 감사 모드나 Hubble에서 예상 못 한 드롭을 확인한 뒤 집행을 켭니다.
- **2단계 — 양방향으로 확장**: ingress 기본 거부를 추가하고, 서비스 간 호출을 명시적 허용 규칙으로 옮깁니다. 새 배포·새 의존성이 생길 때마다 허용 규칙이 빠지지 않도록 [GitOps와 Argo CD 실무 설계 — ApplicationSet, Sync Wave, 시크릿 관리, 보안 패치까지](/posts/gitops-argocd-production-design/)처럼 정책도 코드 리뷰를 거치게 합니다.
- **3단계 — L7은 민감한 곳만**: 외부 결제·사내 민감 API처럼 이름·메서드·경로를 좁혀야 하는 흐름에만 `rules.dns`·`toFQDNs`·`rules.http`를 씁니다.
- **4단계 — 클러스터 가드레일**: KCNP를 켜고(1.20은 옵트인) Admin tier에 메타데이터 차단·모니터링 허용·위임 `Pass`를, Baseline tier에 기본 거부를 둡니다. 그 전에 네임스페이스 정책이 충분히 정리돼 있어야 Baseline이 예상 밖의 트래픽을 끊지 않습니다.

### 6.2 정책 감사 모드

Cilium의 정책 감사 모드는 정책을 집행하지 않으면서 정책이 버렸을 연결을 기록합니다. Helm `policyAuditMode=true`(에이전트 `--policy-audit-mode=true`)는 데몬 전체에, 엔드포인트별 설정은 그 엔드포인트에만 적용됩니다. 감사 모드에서 Hubble은 `AUDITED` 판정을 남기며, `hubble observe --verdict AUDIT --print-policy-names`로 확인합니다. 문서가 주의하듯 감사 모드는 **L3·L4 정책만 감사**하고 L7 규칙은 그대로 동작하며, 켜 둔 동안 정책이 집행되지 않으므로 프로덕션에 상시 켜 두는 설정이 아닙니다. 네임스페이스를 온보딩하는 동안의 임시 창으로 씁니다.

### 6.3 운영 장애 대응

| 증상 | 흔한 원인 | 대응 |
|---|---|---|
| 기본 거부 직후 전 네임스페이스 DNS 실패 | CoreDNS egress 미허용, NodeLocal DNSCache 미고려 | `kube-dns` 53 UDP·TCP 허용, 노드 로컬 DNS 주소도 허용 |
| HTTP 403이 급증하는데 드롭 메트릭은 0 | L7 규칙 위반은 패킷 드롭이 아님 | Hubble HTTP 흐름과 `rules.http` 정규식 확인 |
| 새 파드에서만 연결 실패 | KCNP `Pass`와 새 identity(#50859, 1.20.5+) | 패치 릴리스 확인, 필요 시 명시 `Deny` 규칙으로 우회 |
| `CT: Map insertion failed` | conntrack 맵 고갈 | `--conntrack-gc-interval` 낮춤, `bpf-ct-global-*-max` 상향 |
| L7 적용 뒤 지연·CPU 상승 | Envoy 경유 트래픽 증가 | L7은 민감 흐름만, 포트·경로를 좁힘 |
| 프로브 실패로 재시작 반복 | `allow-localhost=policy`, `policyEnforcementMode=always` | `fromEntities: [host]` 허용, 전역 모드 점검 |

### 6.4 실무 체크리스트 12항목

- [ ] 클러스터 CNI가 지원하는 정책 형식과 버전을 확인했다(Cilium 1.20.6, KCNP는 `k8sClusterNetworkPolicy.enabled=true` + CRD `v0.3.1`).
- [ ] Hubble Relay와 `drop`·`flow` 메트릭을 기본 거부보다 먼저 켰다.
- [ ] 네임스페이스 기본 거부 전에 CoreDNS 53/UDP·TCP(필요 시 NodeLocal DNSCache 주소)를 허용했다.
- [ ] kubelet 로컬 프로브의 암묵 허용(`allow-localhost=auto`)을 확인하고, `policyEnforcementMode=always`·`allow-localhost=policy`에서 프로브가 드롭되지 않는지 점검했다.
- [ ] hostNetwork 파드·모니터링 스크레이퍼를 `host`·`remote-node` 엔티티나 Admin `Accept` 규칙으로 다뤘다.
- [ ] NetworkPolicy 포트가 Service 포트가 아닌 목적지 파드의 컨테이너 포트임을 확인했다.
- [ ] `policyTypes`와 `enableDefaultDeny`로 의도한 방향만 잠그게 했다.
- [ ] FQDN 정책은 `matchName`을 우선하고, `rules.dns`를 클러스터 DNS로만 한정했으며 와일드카드 `*`를 남용하지 않는다.
- [ ] `toFQDNs`·L7 함정(단일 egress 규칙 혼용, L4·L7 중복, apex 미포함, musl 검색 경로)을 점검했다.
- [ ] L7 거부는 HTTP 403·DNS REFUSED로 나타나며 패킷 드롭 메트릭에 잡히지 않는다는 점을 런북에 적었다.
- [ ] KCNP는 `Admin`(덮어쓸 수 없는 가드레일)과 `Baseline`(기본 자세)의 역할을 나누고, 정책마다 고유 priority를 줬다.
- [ ] `hubble_drop_total{reason="POLICY_DENIED"}` 급증과 `CT: Map insertion failed`를 알림에 연결했다.

### 6.5 관련 글

- [쿠버네티스 Probe와 리소스 제한 실무 설계 — Liveness·Readiness·Startup, CPU 스로틀링, OOMKilled, Spring Boot 4까지](/posts/k8s-probes-and-resources-design/)
- [Kubernetes Gateway API 실무 설계 — Ingress-NGINX 은퇴부터 HTTPRoute, 카나리, TLS, Envoy Gateway까지](/posts/kubernetes-gateway-api-design/)
- [TLS 1.3·mTLS와 cert-manager 실무 설계 — 45일 인증서, ARI 자동 갱신, Spring Boot 무중단 리로드, CoreDNS까지](/posts/tls-mtls-cert-manager-production-design/)
- [GitOps와 Argo CD 실무 설계 — ApplicationSet, Sync Wave, 시크릿 관리, 보안 패치까지](/posts/gitops-argocd-production-design/)
- [SLO와 알림 실무 설계 — Error Budget, Multi-Burn-Rate, Prometheus 3.17, Alertmanager까지](/posts/slo-alerting-burn-rate-alertmanager-design/)
- [구조화 로깅과 메트릭 실무 설계 — JSON 로그, PII 마스킹, AsyncAppender, High Cardinality까지](/posts/structured-logging-and-metrics-design/)

---

NetworkPolicy의 어려움은 규칙 문법이 아니라 "무엇이 언제 켜지고 어디서 보이는가"에 있습니다. 기본 거부는 방향별로 켜지고, DNS와 host 트래픽이 먼저 걸리며, L7 거부는 드롭이 아니라 응답으로 돌아옵니다. Hubble로 흐름을 먼저 보고, egress부터 좁히고, 민감한 흐름에만 L7을 걸고, 마지막에 `Admin`·`Baseline` 가드레일로 클러스터 기본 자세를 잡으면 정책은 장애 원인이 아니라 설계 도구가 됩니다.
