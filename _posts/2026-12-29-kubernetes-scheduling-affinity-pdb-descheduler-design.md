---
layout: post
title: "쿠버네티스 스케줄링과 고가용성 배치 설계 — Affinity, Topology Spread, PDB, Descheduler까지"
summary: "Kubernetes 1.38 기준으로 kube-scheduler 배치 순서, Taints와 Node Affinity, Pod Anti-Affinity·Topology Spread, PDB·EvictionRequest, 선점, Descheduler v0.37을 정리합니다."
image: /img/og/kubernetes-scheduling-affinity-pdb-descheduler-design.png
image_alt: "쿠버네티스 스케줄링과 고가용성 배치 설계 — Affinity, Topology Spread, PDB, Descheduler까지"
category: 개발
lang: ko
ref: kubernetes-scheduling-affinity-pdb-descheduler-design
---

<dl class="facts">
  <div><dt>Kubernetes</dt><dd class="long">v1.38</dd></div>
  <div><dt>Descheduler</dt><dd class="long">v0.37.0</dd></div>
  <div><dt>PDB API</dt><dd class="long">policy/v1</dd></div>
  <div><dt>체크리스트</dt><dd class="long">12<small>항목</small></dd></div>
</dl>

파드가 어느 노드에 뜨는지는 스케줄러의 한순간 결정처럼 보이지만, 장애 조치와 노드 점검, 오토스케일까지 포함하면 일은 두 갈래로 나뉩니다. **처음 놓는 일**(kube-scheduler)과 **이미 놓인 것을 다시 고르게 놓는 일**(Descheduler), 그리고 **내려보내는 동안 가용성을 지키는 일**(PodDisruptionBudget과 eviction)입니다. 세 가지를 따로 배우면 각각은 쉬워 보이는데, 같이 쓰면 서로를 망가뜨리는 조합이 자주 나옵니다. 예를 들어 anti-affinity로 한 노드에 파드를 하나씩만 놓았는데 PDB의 `maxUnavailable: 0` 때문에 배수구가 막히고, Topology Spread로 맞춰 둔 균형이 노드를 하나 늘리자마자 무너지고, 1.38에서 바뀐 `labelSelector: {}` 처리 때문에 클러스터 기본 제약의 의미가 달라지는 식입니다.

기준 버전은 **Kubernetes v1.38**(2026-12-16 릴리스, 코드명 "The Lotus of the Heart", 개선 69건 — Stable 12·Beta 28·Alpha 29)과 **Descheduler v0.37.0**(2026-10-04, Helm 차트 0.37.0)입니다. v1.38은 스케줄링 영역에서 `EvictionRequest` API(KEP-4563, `lifecycle.k8s.io/v1alpha1`)를 Alpha로, Workload-Aware Scheduling(WAS) 코어를 Beta로 올렸고, Pod 수준 리소스(`PodLevelResources`)를 Stable로 마무리했습니다. 이 글은 공식 문서와 릴리스 노트를 대조해 다음 일곱 가지를 실무 순서대로 정리합니다.

1. kube-scheduler가 파드를 놓는 순서 — Filter·Score·Bind와 `percentageOfNodesToScore`
2. Taints·Tolerations와 Node Affinity — "어디에 놓을 수 있는가"
3. Pod Anti-Affinity와 Topology Spread Constraints — "얼마나 고르게 놓을 것인가"
4. PodDisruptionBudget과 EvictionRequest API — "내려가는 동안 가용성을 지키는 법"
5. PriorityClass와 선점, 그리고 1.38의 Workload-Aware Scheduling
6. Descheduler v0.37.0 — 만들어 둔 배치를 다시 고르게
7. 실무 조합표, 증상별 진단 런북, 체크리스트 12항목

## 1. kube-scheduler가 파드를 놓는 순서

### 1.1 Filter → Score → Bind, 그리고 큐

kube-scheduler는 `nodeName`이 비어 있는 파드를 감시하다가 하나씩 꺼내 **적합한 노드 찾기(Filter)**, **점수 매기기(Score)**, **바인딩(Bind)** 순으로 처리합니다. Filter는 하드 제약입니다. 리소스가 모자라거나, 파드가 감당하지 못하는 taint가 있거나, required node affinity·required pod anti-affinity·`DoNotSchedule` 토폴로지 제약을 위반하는 노드를 걸러냅니다. 남은 노드가 없으면 파드는 **Pending**으로 남고 `FailedScheduling` 이벤트가 기록됩니다. 이때 PostFilter 단계에서 **선점(Preemption)** 이 시도됩니다. 남는 노드가 여러 개면 Score가 preferred 규칙·리소스 균형·토폴로지 분산 같은 소프트 제약을 점수로 합산하고, 동점이면 무작위로 하나를 고릅니다.

파드는 하나의 큐에서 우선순위(`spec.priority`) 순으로 정렬됩니다. `PriorityClass`를 쓰지 않으면 우선순위는 0입니다(5장). 스케줄링 프로파일의 플러그인은 `QueueSort → PreFilter → Filter → PostFilter → PreScore → Score → Reserve → Permit → PreBind → Bind → PostBind` 확장 지점에 끼어들며, 이 글에서 다루는 모든 제약은 각각 다른 지점에서 평가됩니다.

```mermaid
flowchart TB
  A["Pod 생성<br/>spec.nodeName 비어 있음"] --> B["스케줄링 큐<br/>우선순위 순 정렬"]
  B --> C["Filter<br/>Taint · NodeAffinity<br/>ResourceFit · PodAffinity<br/>TopologySpread"]
  C -->|"적합 노드 없음"| D["PostFilter<br/>기본 선점 시도"]
  D -->|"선점 불가"| E["Pending<br/>FailedScheduling 이벤트"]
  D -->|"낮은 우선순위 Pod 축출"| C
  C -->|"적합 노드 N개"| F["Score<br/>weight 합산 · 분산 점수"]
  F --> G["Bind<br/>Pod.spec.nodeName 기록"]
  G --> H["kubelet이 컨테이너 기동"]
```

대규모 클러스터에서는 Score 단계 자체가 병목이 됩니다. `percentageOfNodesToScore`(기본 0 = 자동)는 100개 노드에서 50%, 5,000개 노드에서 10%가 되도록 선형으로 줄어들고 하한은 5%입니다. 적합 노드가 100개 미만이면 어차피 전부 검사합니다. 기본값을 억지로 낮추면 "어차피 아무 노드나 괜찮다"는 전제에서는 빨라지지만, 분산·친화도 점수가 중요한 클러스터에서는 좋은 노드를 놓칩니다. 1.35부터 Beta(기본 활성)인 **Opportunistic Batching**은 비슷한 제약을 가진 파드가 연달아 들어올 때 Filter·Score 결과를 재사용하고, 다음 파드가 같은 노드에 맞지 않으면 rescoring 후 캐시를 비우는 방식으로 반복 계산을 줄입니다.

### 1.2 배치 결정에 관여하는 제약 계층 한눈에 보기

| 계층 | 주로 쓰는 필드 | 강제력 | 언제 평가되나 | 다시 평가되나 |
|---|---|---|---|---|
| Taint·Toleration | 노드 `taints`, 파드 `tolerations` | `NoSchedule` 하드, `PreferNoSchedule` 소프트, `NoExecute` 기존 파드 축출 | Filter·Score, kubelet | `NoExecute`만 계속 감시 |
| Node Affinity | `nodeSelector`, `affinity.nodeAffinity` | required(하드) / preferred(가중치 1~100) | Filter·Score | 라벨이 바뀌어도 다시 안 봄 |
| Pod Affinity·Anti-Affinity | `affinity.podAffinity·podAntiAffinity` | required / preferred | Filter·Score | 다시 안 봄 |
| Topology Spread | `topologySpreadConstraints` | `DoNotSchedule`(기본) / `ScheduleAnyway` | Filter·Score | 다시 안 봄 |
| 우선순위·선점 | `priorityClassName`, `preemptionPolicy` | 큐 순서, PostFilter 축출(PDB는 best effort) | 큐·PostFilter | 파드가 뜰 때마다 |
| PodDisruptionBudget | `policy/v1 PodDisruptionBudget` | eviction API만 제한 | 파드 축출 시점 | 축출할 때마다 |
| EvictionRequest | `spec.evictionResponders`, `lifecycle.k8s.io/v1alpha1` | 1.38 Alpha, 기본 비활성 | 축출 조율 시점 | 조율하는 동안 |

표에 "다시 안 봄"이 많은 것이 이 글의 핵심입니다. 스케줄러는 **파드가 생성되는 순간의 클러스터 상태**만 봅니다. 노드 라벨이 바뀌고, 노드가 추가되고, 장애에서 돌아온 노드에 파드가 몰려도 스케줄러는 아무것도 하지 않습니다. 그 빈자리를 메우는 것이 6장의 Descheduler이고, 내려가는 순간의 예산을 정하는 것이 4장의 PDB입니다.

### 1.3 자주 쓰는 진단 명령

```bash
# 왜 Pending인가 — Events의 FailedScheduling 메시지가 Filter 실패 이유를 그대로 말해 준다
kubectl describe pod payments-api-7d9c8f6b5-4xk2p | sed -n '/Events/,$p'

# 스케줄링 실패 이벤트만 모아 보기
kubectl get events -A --field-selector reason=FailedScheduling \
  --sort-by=.lastTimestamp | tail -20

# 토폴로지 도메인과 라벨 확인
kubectl get nodes -L topology.kubernetes.io/zone,topology.kubernetes.io/region,kubernetes.io/hostname

# 필드 기본값을 문서에서 바로 확인
kubectl explain pod.spec.topologySpreadConstraints
```

## 2. Taints·Tolerations와 Node Affinity — "어디에 놓을 수 있는가"

### 2.1 taint effect 세 가지와 toleration 매칭 규칙

**Taint**는 노드가 파드를 밀어내는 표시이고, **Toleration**은 파드가 그 표시를 감당하겠다는 선언입니다. Toleration은 "여기 놓여도 된다"를 허용할 뿐 스케줄을 보장하지 않습니다. 노드에 붙이는 형식은 `key=value:Effect`입니다.

```bash
# GPU 노드에 taint 추가 — 이 toleration이 없는 파드는 뜨지 않는다
kubectl taint nodes gpu-pool-01 dedicated=gpu:NoSchedule

# 같은 taint 제거 (끝에 '-'를 붙인다)
kubectl taint nodes gpu-pool-01 dedicated=gpu:NoSchedule-
```

| Effect | 새 파드 | 이미 떠 있는 파드 | tolerationSeconds |
|---|---|---|---|
| `NoSchedule` | toleration이 없으면 스케줄되지 않음 | 그대로 둠 | 의미 없음 |
| `PreferNoSchedule` | 소프트하게 회피 | 그대로 둠 | 의미 없음 |
| `NoExecute` | toleration이 없으면 스케줄되지 않음 | toleration이 없으면 즉시 축출, `tolerationSeconds`가 있으면 그 시간 뒤 축출 | 이 effect에서만 유효 |

Toleration 매칭 규칙은 문서 그대로입니다. 키와 effect가 같고, `operator: Equal`(기본값)이면 값까지 같아야 하며, `operator: Exists`면 값을 적지 않습니다. 특수한 경우가 둘 있습니다. **키가 비어 있으면 `operator`가 반드시 `Exists`**이고(모든 키·값과 매칭, effect는 여전히 맞아야 함), **effect가 비어 있으면 그 키의 모든 effect와 매칭**됩니다. 노드에 taint가 여러 개면 각각에 대해 toleration을 걸러 낸 뒤, 남은 taint 중 `NoSchedule`이 하나라도 있으면 스케줄하지 않고, 없고 `PreferNoSchedule`이 있으면 회피하며, `NoExecute`가 있으면 기존 파드를 축출합니다.

```yaml
spec:
  tolerations:
    - key: "dedicated"
      operator: "Equal"
      value: "gpu"
      effect: "NoSchedule"
    # taint에 effect가 걸린 경우가 아니면 아래처럼 "값 없음" 범용 허용도 쓸 수 있다
    # - key: "node.kubernetes.io/not-ready"
    #   operator: "Exists"
    #   effect: "NoExecute"
    #   tolerationSeconds: 600
```

여기서 자주 놓치는 함정이 하나 있습니다. 파드에 `spec.nodeName`을 직접 적으면 **스케줄러를 통째로 우회**하므로 `NoSchedule` taint가 있는 노드에도 그대로 바인딩됩니다. 다만 그 노드에 `NoExecute` taint가 붙어 있고 toleration이 없으면 kubelet은 기존 파드와 마찬가지로 파드를 내보냅니다.

1.35에서 Alpha로 들어온 `TaintTolerationComparisonOperators` 게이트를 켜면 `operator: Gt`/`Lt`로 숫자 taint 값을 비교할 수 있습니다. 예를 들어 SLA 레벨 `950` taint를 `Gt 900` toleration으로 매칭하는 식입니다. 양쪽 값이 모두 유효한 부호 있는 64비트 정수여야 하고(앞에 0이 붙은 `0550` 같은 값은 불가), 노드 taint 값은 등록 시 검증되지 않으므로 숫자가 아닌 값이면 매칭되지 않습니다.

### 2.2 기본 taint와 taint 기반 축출

노드 컨트롤러는 노드 상태에 따라 내장 taint를 자동으로 붙입니다. `node.kubernetes.io/not-ready`(Ready=False), `unreachable`, `memory-pressure`, `disk-pressure`, `pid-pressure`, `network-unavailable`, `unschedulable`, 그리고 외부 클라우드 제공자에서 초기화 전 노드에 붙는 `node.cloudprovider.kubernetes.io/uninitialized`입니다. **스케줄러는 노드 컨디션이 아니라 taint를 봅니다.** 그래서 DiskPressure가 켜지면 컨트롤 플레인이 `disk-pressure` taint를 붙이고, 새 파드는 그 노드에 가지 않습니다. 반대로 `memory-pressure` toleration은 BestEffort가 아닌 파드에 자동으로 붙어서, Burstable·Guaranteed 파드는 메모리 압박 중에도 참습니다.

**Taint 기반 축출**은 1.18부터 Stable입니다. `not-ready`와 `unreachable`에는 기본으로 `NoExecute` effect가 붙고, Kubernetes는 사용자나 컨트롤러가 명시하지 않은 파드에 이 두 taint용 toleration을 **`tolerationSeconds=300`**으로 자동 부착합니다. 노드 장애 후 파드가 5분간 붙어 있는 이유입니다. DaemonSet 파드는 이 두 taint에 대해 `tolerationSeconds` 없는 `NoExecute` toleration으로 만들어져 축출되지 않습니다. 1.29부터는 축출 로직이 노드 컨트롤러에서 분리된 `taint-eviction-controller`가 맡고, `--controllers=-taint-eviction-controller`로 끌 수 있습니다. 노드가 여러 개 한꺼번에 끊기면 한 번에 쏟아지는 축출을 막기 위해 컨트롤 플레인이 taint 부착 속도를 제한합니다.

실무에서 자주 쓰는 패턴은 **전용 노드**입니다. `dedicated=team-a:NoSchedule` taint로 남의 파드를 막고, 같은 이름의 라벨과 node affinity를 함께 걸어야 "그 팀만 쓰면서, 다른 노드도 쓰지 않게" 됩니다. taint만 걸면 허용만 되고, affinity만 걸면 다른 파드가 같은 노드에 섞입니다. 전용 노드의 격리 경계는 [Kubernetes NetworkPolicy와 Cilium 실무 설계](/posts/kubernetes-networkpolicy-cilium-ebpf-design/)처럼 네트워크 쪽에서도 따로 닫아야 합니다.

### 2.3 Node Affinity — required, preferred, operator와 가중치

Node Affinity는 `nodeSelector`보다 표현력이 높은 노드 라벨 기반 제약입니다. 타입은 두 가지이고 이름이 곧 의미입니다.

- `requiredDuringSchedulingIgnoredDuringExecution` — 규칙을 만족하는 노드가 없으면 파드가 뜨지 않습니다.
- `preferredDuringSchedulingIgnoredDuringExecution` — 만족하는 노드에 **가중치(weight, 1~100)** 점수를 더하되, 없으면 다른 적합 노드에 뜹니다.

뒤의 `IgnoredDuringExecution`은 "스케줄된 뒤 노드 라벨이 바뀌어도 파드를 쫓아내지 않는다"는 뜻입니다. 이 부분이 운영에서 자주 사고를 냅니다. 2.2절에서 본 대로 축출은 taint만 맡으므로, 노드 라벨이 바뀌어 required affinity가 깨진 파드는 그대로 남습니다. 이 빈틈을 채우는 것이 Descheduler의 `RemovePodsViolatingNodeAffinity`입니다(6장).

| 항목 | required | preferred |
|---|---|---|
| 평가 단계 | Filter | Score |
| 만족 노드가 없을 때 | Pending | 가능한 다른 노드에 배치 |
| 가중치 | 없음 | 1~100, 규칙마다 합산 |
| 노드 라벨 변경 시 | 파드 유지(무시) | 파드 유지(무시) |

연산자는 `In`, `NotIn`, `Exists`, `DoesNotExist`, `Gt`, `Lt`입니다. `NotIn`과 `DoesNotExist`로 노드 anti-affinity와 비슷한 효과를 낼 수 있습니다. 조합 규칙은 이렇습니다.

- `nodeSelector`와 `nodeAffinity`를 둘 다 적으면 **둘 다** 만족해야 합니다.
- `nodeSelectorTerms`가 여러 개면 **OR**(하나라도 만족).
- 한 term 안의 `matchExpressions`가 여러 개면 **AND**(전부 만족).

```yaml
spec:
  affinity:
    nodeAffinity:
      requiredDuringSchedulingIgnoredDuringExecution:
        nodeSelectorTerms:
          - matchExpressions:
              - key: topology.kubernetes.io/zone
                operator: In
                values: ["ap-northeast-2a", "ap-northeast-2c"]
              - key: kubernetes.io/arch
                operator: In
                values: ["amd64"]
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 50
          preference:
            matchExpressions:
              - key: node.kubernetes.io/instance-type
                operator: In
                values: ["m7g.large"]
        - weight: 10
          preference:
            matchExpressions:
              - key: workload-tier
                operator: In
                values: ["general"]
```

보안에서 하나 더 알아 둘 점은 **노드 라벨을 누가 바꿀 수 있나**입니다. 격리 목적으로 라벨을 쓰면 kubelet이 스스로 바꿀 수 없는 키를 골라야 합니다. `NodeRestriction` 어드미션 플러그인은 kubelet이 `node-restriction.kubernetes.io/` 접두사가 붙은 라벨을 만들거나 고치지 못하게 막습니다. 예를 들어 `example.com.node-restriction.kubernetes.io/pci-dss=true` 같은 라벨로 PCI 범위 노드를 표시하고 node affinity로만 그 노드에 뜨게 합니다.

멀티 스케줄러를 쓴다면 프로파일별 `NodeAffinity` 플러그인의 `addedAffinity`(Beta 1.20)로 그 프로파일의 모든 파드에 추가 규칙을 걸 수 있습니다. 다만 사용자 눈에 보이지 않는 제약이므로 프로파일 이름과 라벨이 명확히 대응하도록 두어야 합니다. DaemonSet은 커스텀 프로파일을 지원하지 않습니다.

## 3. Pod 배치의 균형 — Pod Anti-Affinity와 Topology Spread Constraints

### 3.1 Pod affinity·anti-affinity의 동작과 한계

**Inter-pod affinity**는 노드 라벨이 아니라 **이미 떠 있는 파드의 라벨**을 기준으로 "이 파드가 X(노드·랙·존 같은 토폴로지 도메인)에 있어야/있지 말아야 한다"를 표현합니다. `topologyKey`가 도메인을 정하고, `labelSelector`와 `namespaces`(기본은 자기 네임스페이스)로 상대 파드를 고릅니다. `namespaceSelector`(1.24 Stable)로 네임스페이스 라벨을 고를 수 있고, 빈 `namespaceSelector: {}`는 **모든 네임스페이스**를 뜻합니다. `matchLabelKeys`·`mismatchLabelKeys`는 1.33부터 Stable이며, 들어오는 파드의 라벨 값을 `labelSelector`에 AND로 합칩니다. Deployment에서 흔히 쓰는 `pod-template-hash`를 키로 넣어 **롤링 업데이트 중인 새 리비전 파드끼리만** affinity를 계산하게 하는 패턴이 대표적입니다.

동작 규칙에서 기억할 것은 세 가지입니다.

- **required**는 Filter, **preferred**(가중치 1~100)는 Score에서 평가됩니다.
- 이미 떠 있는 파드의 preferred 규칙은 새 파드를 스케줄할 때 **무시**됩니다.
- required anti-affinity는 `LimitPodHardAntiAffinityTopology` 어드미션 컨트롤러가 `topologyKey`를 `kubernetes.io/hostname`으로 제한합니다.

그리고 공식 문서의 경고가 아주 분명합니다. **"Inter-pod affinity와 anti-affinity는 상당한 계산을 요구해 대규모 클러스터의 스케줄링을 크게 느리게 만들 수 있다. 수백 노드 이상의 클러스터에서는 사용을 권장하지 않는다."** 또한 required anti-affinity는 **모든 노드에 `topologyKey` 라벨이 일관되게 붙어 있어야** 합니다. 라벨이 없는 노드가 섞이면 의도하지 않은 배치가 납니다.

```yaml
# 예전에 많이 쓰던 "같은 앱은 한 존에 한 개씩" — 소프트 anti-affinity
spec:
  affinity:
    podAntiAffinity:
      preferredDuringSchedulingIgnoredDuringExecution:
        - weight: 100
          podAffinityTerm:
            labelSelector:
              matchExpressions:
                - key: app.kubernetes.io/name
                  operator: In
                  values: ["payments-api"]
            topologyKey: topology.kubernetes.io/zone
```

파드가 자기 자신과의 affinity를 걸었는데 클러스터에 아무 파드도 없는 첫 번째 경우에는, 그 파드가 자기 규칙을 만족하고 다른 매칭 파드가 없으면 스케줄이 허용됩니다. 이는 모든 파드가 자기 자신에게 affinity를 걸었을 때 데드락을 막기 위한 규칙입니다.

### 3.2 Topology Spread Constraints — maxSkew 계산

`spec.topologySpreadConstraints`는 "도메인 간 파드 수 차이를 `maxSkew` 안으로 유지한다"는 선언적 제약입니다. anti-affinity가 "한 도메인에 하나만"처럼 개수 쪽을 조절한다면, topology spread는 **비율과 균형**을 다룹니다. 그래서 노드가 3대든 30대든, 레플리카가 2개든 15개든 같은 규칙이 동작합니다.

| 필드 | 기본값 | 의미와 주의 |
|---|---|---|
| `maxSkew` | 필수, 1 이상 | `DoNotSchedule`이면 대상 도메인과 전역 최솟값의 최대 허용 차이, `ScheduleAnyway`이면 skew를 줄이는 도메인에 더 높은 점수 |
| `minDomains` | 1처럼 동작 | 적합 도메인이 이 수보다 적으면 전역 최솟값을 0으로 본다. `DoNotSchedule`에서만 쓸 수 있고 1.30부터 GA(게이트 기본 활성은 1.28부터) |
| `topologyKey` | 필수 | 같은 라벨 값을 가진 노드가 한 도메인 |
| `whenUnsatisfiable` | `DoNotSchedule` | 위반 시 스케줄하지 않음 vs `ScheduleAnyway`로 스케줄하되 점수로 유도 |
| `labelSelector` | 필수(사실상) | 같은 네임스페이스에서 매칭되는 파드를 센다. 빈 `{}`는 네임스페이스 전체 파드와 매칭 |
| `matchLabelKeys` | 없음 | 들어오는 파드의 라벨 값을 `labelSelector`에 병합. `labelSelector` 없이 단독 사용 불가, 같은 키가 양쪽에 있으면 거부 |
| `nodeAffinityPolicy` | `Honor` | 파드의 `nodeSelector`·`nodeAffinity`를 만족하는 노드만 계산에 포함 |
| `nodeTaintsPolicy` | `Ignore` | `Honor`면 taint 없는 노드와 파드가 toleration을 가진 tainted 노드만 포함 |

여기서 **실무자가 가장 자주 당하는 함정이 `nodeAffinityPolicy`와 `nodeTaintsPolicy`의 기본값이 서로 반대**라는 점입니다. node affinity는 기본적으로 존중(`Honor`)하는데, node taint는 기본적으로 무시(`Ignore`)합니다. 그래서 GPU 노드처럼 `NoSchedule` taint가 붙은 노드의 zone까지 "적합 도메인"으로 세어지고, 그 zone의 파드 수가 0으로 잡혀 나머지 zone에 파드가 몰리는 계산이 나옵니다. taint로 노출 제어를 하는 클러스터라면 대부분 `nodeTaintsPolicy: Honor`를 명시해야 합니다. 두 필드 모두 1.26 Beta, 1.33 GA(`NodeInclusionPolicyInPodTopologySpread`)입니다.

계산 규칙은 이렇습니다. 전역 최솟값은 "매칭 파드가 가장 적은 적합 도메인의 수"이고, 적합 도메인 수가 `minDomains`보다 적으면 0입니다. 대상 도메인에 파드를 놓았을 때의 수에서 전역 최솟값을 뺀 값이 skew이며, 이것이 `maxSkew` 이하여야 합니다. 공식 문서의 예를 줄이면 이렇습니다. 4노드·2존(zoneA에 node1·node2, zoneB에 node3·node4)에 `foo: bar` 파드가 node1·node2·node3에 하나씩(존별 2·1) 있을 때 `maxSkew: 1`, `topologyKey: zone`, `DoNotSchedule`이라면 새 파드는 zoneB에만 놓을 수 있습니다. zoneA에 놓으면 3·1이 되어 skew가 2가 되기 때문입니다.

```mermaid
flowchart TB
  A["topologySpreadConstraints<br/>평가"] --> B["적합 도메인 수집<br/>topologyKey 라벨 보유 노드<br/>nodeAffinityPolicy<br/>nodeTaintsPolicy 적용"]
  B --> C{"적합 도메인 수가<br/>minDomains보다 적은가"}
  C -->|"예"| D["전역 최솟값 = 0"]
  C -->|"아니오"| E["전역 최솟값 =<br/>가장 적은 매칭 Pod 수"]
  D --> F["대상 도메인에 놓은 뒤의 수<br/>− 전역 최솟값 = skew"]
  E --> F
  F --> G{"skew ≤ maxSkew 인가"}
  G -->|"예"| H["DoNotSchedule이면<br/>후보 유지<br/>ScheduleAnyway면<br/>점수 가산"]
  G -->|"아니오"| I["DoNotSchedule이면<br/>후보 제외<br/>ScheduleAnyway면<br/>점수만 낮춤"]
```

제약을 여러 개 걸면 **AND로 결합**됩니다. 같은 `(topologyKey, whenUnsatisfiable)` 조합은 하나만 허용됩니다. 예를 들어 zone 제약과 hostname 제약을 함께 걸면 "각 존에 고르게, 그리고 각 노드에도 고르게"를 동시에 만족하는 노드만 남습니다. 아래는 운영에서 실제로 쓰는 형태입니다.

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: payments-api
spec:
  replicas: 6
  selector:
    matchLabels:
      app.kubernetes.io/name: payments-api
  template:
    metadata:
      labels:
        app.kubernetes.io/name: payments-api
    spec:
      topologySpreadConstraints:
        - maxSkew: 1
          minDomains: 3
          topologyKey: topology.kubernetes.io/zone
          whenUnsatisfiable: DoNotSchedule
          labelSelector:
            matchLabels:
              app.kubernetes.io/name: payments-api
          matchLabelKeys:
            - pod-template-hash
          nodeAffinityPolicy: Honor
          nodeTaintsPolicy: Honor
        - maxSkew: 1
          topologyKey: kubernetes.io/hostname
          whenUnsatisfiable: ScheduleAnyway
          labelSelector:
            matchLabels:
              app.kubernetes.io/name: payments-api
          matchLabelKeys:
            - pod-template-hash
      containers:
        - name: api
          image: registry.example.com/payments-api:1.42.0
          ports:
            - containerPort: 8080
```

이 예시에서 `matchLabelKeys: [pod-template-hash]`는 롤링 업데이트 중인 새 리비전과 구 리비전을 따로 세게 합니다. 문서는 `matchLabelKeys`를 **파드에서 직접 바꿀 수 있는 라벨과 함께 쓰지 말라**고 경고합니다. 파드 라벨을 직접 고쳐도 kube-apiserver가 이미 병합해 둔 `labelSelector`에 반영되지 않기 때문입니다. 1.34부터는 이 병합이 명시적으로 바뀌었고(`MatchLabelKeysInPodTopologySpreadSelectorMerge`, Beta, 기본 활성), 이전 동작이 필요하면 kube-apiserver에서 그 게이트를 끕니다.

또 하나, 1.38의 변경이 있습니다. 예전에는 `labelSelector: {}`(빈 selector)가 **조용히 무시**되어 제약이 아무 일도 하지 않았는데, PR #141340(2026-09-01 머지) 이후로는 **네임스페이스 전체 파드와 매칭**됩니다. 클러스터 기본 제약(default constraints)은 `labelSelector`가 비어 있는 형태이므로, 애드온이나 오퍼레이터가 빈 selector로 제약을 만들고 있었다면 1.38에서 갑자기 모든 파드를 세기 시작할 수 있습니다.

### 3.3 지켜야 할 암묵적 규칙

공식 문서가 적어 둔, 모르면 디버깅이 안 되는 규칙들입니다.

- **같은 네임스페이스의 파드만** 매칭 후보가 됩니다.
- 스케줄러는 제약에 적힌 **모든 `topologyKey`를 가진 노드만** 고려합니다. 키가 하나라도 빠진 노드는 우회되고, 그 노드에 있는 파드는 skew 계산에서 빠집니다.
- 들어오는 파드의 라벨이 자기 제약의 `labelSelector`와 맞지 않으면 **고스트 파드**가 됩니다. 자기를 세지 않으니 같은 도메인에 여러 개가 쌓여도 skew가 변하지 않습니다.
- **파드가 제거될 때 제약이 유지된다는 보장이 없습니다.** 스케일 다운하면 균형이 깨질 수 있고, 공식 문서는 Descheduler로 다시 맞추라고 안내합니다.
- 오토스케일링 클러스터에서 노드 풀이 0대로 줄어든 도메인은 **노드가 하나 생기기 전까지 도메인으로 인식되지 않습니다.** 토폴로지 제약을 아는 오토스케일러(예: Karpenter 계열)와 함께 써야 합니다. 오토스케일링 자체는 [Kubernetes 오토스케일링 실무 설계](/posts/k8s-autoscaling-hpa-keda-karpenter-design/)에서 다뤘습니다.
- tainted 노드에 있는 파드는 매칭된다는 알려진 이슈(#80921)가 있고, 위의 `nodeTaintsPolicy: Honor`가 이를 완화합니다.

### 3.4 Pod Anti-Affinity vs Topology Spread Constraints 비교

| 항목 | podAntiAffinity | topologySpreadConstraints |
|---|---|---|
| 질문 | "이 파드와 같은 도메인에 있지 말아라" | "도메인 간 파드 수 차이를 maxSkew 이내로 두어라" |
| 제어하는 것 | 특정 파드·그룹과의 거리 | 도메인별 개수의 균형 |
| 강제 수준 | required(하드) / preferred(가중치) | `DoNotSchedule`(기본) / `ScheduleAnyway` |
| minDomains 같은 "빈 도메인" 규칙 | 없음 | `minDomains`(1.30 GA) |
| 노드 affinity·taint 반영 | 별도 규칙 없음 | `nodeAffinityPolicy: Honor`, `nodeTaintsPolicy`(기본 Ignore) |
| 롤링 업데이트 고립 | `matchLabelKeys`(1.33 Stable) | `matchLabelKeys`(1.27 Beta, 1.34 병합 변경) |
| 성능 | 수백 노드 넘으면 비권장 | 대규모에 유리 |
| 레플리카 변화 | 개수 규칙은 잘 적응 | 비율 계산이라 잘 적응 |
| 축소·노드 변화 후 재균형 | 안 됨 | 안 됨 (Descheduler 필요) |
| 대표 용도 | 데이터베이스·캐시 같은 특정 서비스와 분리, 동일 앱 한 노드 1개 보장 | 웹 API·마이크로서비스의 존·노드 분산과 비용 균형 |

요즘 신규 설계는 **웹 워크로드에 topology spread**를 기본으로 쓰고, "이 서비스와 같은 노드에 두면 안 된다" 같은 특정 관계는 anti-affinity(대개 preferred)로 남기는 편이 일반적입니다. 다만 "한 노드에 같은 앱 파드가 절대 2개 있으면 안 된다"처럼 강한 보장이 필요하면 `topologyKey: kubernetes.io/hostname`의 `DoNotSchedule` spread로도 표현할 수 있습니다. 노드 라벨이 일관된다면 spread 쪽이 성능과 비율 적응 면에서 낫습니다.

### 3.5 클러스터 기본 제약과 대규모 클러스터

클러스터 차원의 기본 제약을 따로 설정하지 않으면, kube-scheduler는 1.24부터 Stable인 내장 기본값을 적용합니다. `kubernetes.io/hostname`에 `maxSkew: 3`, `topology.kubernetes.io/zone`에 `maxSkew: 5`, 둘 다 `ScheduleAnyway`입니다. 이 기본값은 "노드와 존 라벨이 둘 다 있는 클러스터"를 전제로 하므로, 그렇지 않다면 아예 자기 제약을 정의하는 편이 낫습니다. `PodTopologySpread` 플러그인은 제약에 적힌 토폴로 키가 없는 노드에 점수를 주지 않기 때문입니다.

기본값을 끄거나 바꾸려면 스케줄러 프로파일의 `PodTopologySpread` 플러그인 설정을 씁니다. `defaultConstraints`가 적용되는 파드는 **자기 제약이 없으면서** Service·ReplicaSet·StatefulSet·ReplicationController에 속한 파드뿐이고, 기본 제약의 `labelSelector`는 비워 두고 컨트롤러가 셀렉터를 계산합니다. 내장 기본값을 없애려면 `defaultingType: List`에 `defaultConstraints: []`를 주면 됩니다.

```yaml
apiVersion: kubescheduler.config.k8s.io/v1
kind: KubeSchedulerConfiguration
profiles:
  - schedulerName: default-scheduler
    pluginConfig:
      - name: PodTopologySpread
        args:
          defaultingType: List
          defaultConstraints:
            - maxSkew: 2
              topologyKey: topology.kubernetes.io/zone
              whenUnsatisfiable: ScheduleAnyway
```

대규모 클러스터에서 topology spread를 쓰면 **모든 노드의 라벨이 일관돼야** 계산이 맞습니다. `zone` 라벨이 빠진 노드에 파드가 늘어나면 그 파드는 계산에서 빠지고, 그 노드는 영원히 후보에서 우회됩니다. 또한 `PodTopologySpread` 필터는 후보 노드마다 도메인별 매칭 파드 수를 세므로, 파드가 많을수록 비용이 커집니다. 파드 라벨을 너무 세분화해 셀렉터가 넓어지지 않게(예: `app.kubernetes.io/name` 수준에서 멈추고 인스턴스별 라벨은 넣지 않게) 유지하고, 필요한 제약만 남기는 것이 좋습니다.

## 4. 내려가는 순간의 가용성 — PodDisruptionBudget과 EvictionRequest API

### 4.1 자발적 장애와 비자발적 장애, 그리고 Eviction API

장애는 두 종류로 나뉩니다. **비자발적 장애**(involuntary disruption)는 하드웨어 고장, 커널 패닉, VM 소실, 네트워크 파티션, 노드 리소스 부족에 의한 축출처럼 피할 수 없는 것입니다. **자발적 장애**(voluntary disruption)는 노드 drain, 업그레이드, 오토스케일러의 노드 축소, 파드 템플릿 변경에 따른 롤아웃처럼 사람이나 자동화가 일으키는 것입니다. PDB는 **자발적 장애만** 제한합니다.

PDB는 Deployment 삭제, 파드 직접 삭제, 롤링 업데이트를 막지 않습니다. 문서는 "Deployment나 파드를 삭제하는 것은 PDB를 우회한다"고 못 박습니다. 롤링 업데이트는 워크로드 스펙(`maxUnavailable`·`maxSurge`)이 다스립니다. PDB가 작동하는 유일한 지점은 **Eviction API**(`pods/<name>/eviction` 서브리소스)이고, `kubectl drain`은 이 API를 써서 축출이 모두 끝나거나 타임아웃에 이를 때까지 재시도합니다. 비자발적 장애도 PDB가 막지는 못하지만, 예산 계산에는 그대로 반영됩니다.

Eviction API의 응답은 세 가지입니다. `200 OK`면 축출이 허용되어 파드에 deletionTimestamp가 붙고 `terminationGracePeriodSeconds`만큼 유예한 뒤 종료됩니다. `429 Too Many Requests`면 PDB 때문에 **지금은** 허용되지 않는다는 뜻이고, 나중에 다시 시도하면 됩니다(클라이언트 요청 속도 제한 때문에 429가 올 수도 있습니다). `500 Internal Server Error`면 **여러 PDB가 같은 파드에 매칭되는데 설정에 막혀** 축출이 거부되는 것입니다. PDB가 하나도 없는 파드는 항상 200입니다.

`kubectl drain` 한 번이 거치는 흐름을 시퀀스로 그리면 이렇습니다.

```mermaid
sequenceDiagram
  participant O as 운영자 · kubectl drain
  participant A as kube-apiserver
  participant P as PodDisruptionBudget
  participant K as ReplicaSet · StatefulSet
  O->>A: pods/db-0/eviction POST
  A->>P: 예산 확인 · disruptionsAllowed
  alt 예산이 남음
    A-->>O: 200 OK · deletionTimestamp 부여
    A-->>K: 파드 종료 감지
    K->>A: 대체 파드 생성 요청
  else 예산 소진
    A-->>O: 429 Too Many Requests
    O->>O: 재시도 · 타임아웃까지 대기
  else PDB가 중복 매칭
    A-->>O: 500 Internal Server Error
  end
```

### 4.2 minAvailable과 maxUnavailable — 어느 쪽을 퍼센트로 쓰면 안 되나

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: payments-api-pdb
  namespace: payments
spec:
  maxUnavailable: 1
  unhealthyPodEvictionPolicy: AlwaysAllow
  selector:
    matchLabels:
      app.kubernetes.io/name: payments-api
```

| 필드 | 뜻 | 쓰면 좋은 곳 | 주의 |
|---|---|---|---|
| `minAvailable` | 축출 후에도 **남아 있어야 하는** 수/비율 | 쿼럼이 있는 Stateful 워크로드(예: 5대 중 3대) | 레플리카가 줄면 비율 해석이 바뀐다 |
| `maxUnavailable` | 축출 후 **내려가도 되는** 수/비율 | 레플리카 수가 변하는 Deployment | 기본 워크로드(레플리카를 아는 컨트롤러)에만 쓸 수 있다 |

둘은 **동시에 쓸 수 없습니다**. 퍼센트의 **올림 규칙**이 실무 함정입니다. 파드가 7개이고 `minAvailable: 50%`면 3.5 → **4개**가 남아야 합니다. `maxUnavailable`을 퍼센트로 쓰면 **축출 가능한 수**를 올림하므로, `maxUnavailable: 30%`는 파드가 7개일 때 2.1 → 3개까지 허용되어 설정한 비율을 넘길 수 있습니다. 더 위험한 경우는 레플리카가 1개일 때입니다. `maxUnavailable: 30%`는 0.3 → 1개를 허용해 **가용성이 100% 사라지는 것**을 허락합니다. 문서는 이 동작을 명시적으로 적고 있습니다. 레플리카가 적은 워크로드라면 퍼센트보다 정수를 쓰는 편이 안전합니다.

커스텀 컨트롤러나 맨 파드처럼 `scale` 서브리소스가 없는 워크로드에는 **정수 `minAvailable`만** 쓸 수 있습니다. 이들 워크로드에서는 "전체 레플리카 수"를 구할 수 없어 퍼센트와 `maxUnavailable`이 의미를 가지지 못합니다. 문서는 레플리카 수가 변하는 Deployment에는 `maxUnavailable`을 권장합니다.

### 4.3 배수구를 막는 설정 — 그리고 그 해법

| 설정 | 결과 | 피하는 법 |
|---|---|---|
| `maxUnavailable: 0`, `minAvailable: 100%`(또는 레플리카 수) | 파드가 하나라도 있으면 drain이 **영원히 끝나지 않는다** | 정기 점검 도구가 있다면 이 PDB를 지우거나 EvictionRequest를 쓴다 |
| 같은 파드에 PDB가 2개 매칭 | eviction API가 축출을 거부(500) | 셀렉터가 겹치지 않게 한다. 마이그레이션 중 잠깐은 허용되지만 지속 운영 형태로는 미지원 |
| `unhealthyPodEvictionPolicy` 기본값 `IfHealthyBudget` + CrashLoopBackOff 파드 | Running이지만 Ready가 아닌 파드가 예산이 이미 소진된 상태에서 축출되지 않아 drain이 멈춘다 | `AlwaysAllow`를 명시한다 |
| 비자발적 장애·직접 삭제 | PDB가 막지 못한다 | 워크로드 이중화와 토폴로지 분산으로 따로 대비 |

**`unhealthyPodEvictionPolicy`**는 1.31부터 Stable이고 게이트가 제거되었습니다. 값은 `IfHealthyBudget`(기본)과 `AlwaysAllow`입니다. 상태가 `Pending`·`Succeeded`·`Failed`인 파드는 정책과 무관하게 항상 축출 대상이고, 정책이 가르는 것은 **Running이지만 아직 Ready가 아닌 파드**입니다. `IfHealthyBudget`에서는 애플리케이션이 이미 예산을 소진(`currentHealthy < desiredHealthy`)한 경우 그런 파드를 축출할 수 없습니다. CrashLoopBackOff에 빠진 파드가 남아 있으면 drain이 그 파드에서 막힙니다. `AlwaysAllow`는 이런 파드를 예산과 상관없이 축출하고, 대신 "돌고 있지만 망가진 파드가 다시 건강해질 기회"를 포기합니다. 공식 문서와 `kubectl drain` 문서 모두 **`AlwaysAllow`를 설정하도록 권장**합니다. 건강 여부는 파드의 `Ready` 컨디션이 `True`인지로 판정하고, `kubectl get pdb`의 `ALLOWED DISRUPTIONS`가 0이 아니면 컨트롤러가 파드를 세었다는 뜻입니다. 상세 상태는 `kubectl get pdb <name> -o yaml`에서 `currentHealthy`·`desiredHealthy`·`disruptionsAllowed`·`expectedPods`로 봅니다.

쿼럼 기반 워크로드라면 `minAvailable`로 쿼럼을 직접 적는 편이 읽기 쉽습니다. 예를 들어 5대짜리 etcd·ZooKeeper라면 3대가 살아 있어야 쿼럼이므로 `minAvailable: 3`(문서 예시: 5대에 3) 또는 `maxUnavailable: 1`입니다. 레플리카가 늘었다 줄었다 하는 애플리케이션이라면 `maxUnavailable: 1`이 유지보수성이 좋습니다. 상태 저장 워크로드의 스토리지·배포 제약은 [쿠버네티스 스토리지·PVC·StatefulSet 실무 설계](/posts/kubernetes-storage-pvc-statefulset-csi-design/)에서 이어집니다.

### 4.4 EvictionRequest API — 1.38의 Alpha

`kubectl drain`이 쓰는 API-initiated eviction은 애플리케이션을 몰라서 그저 종료시킵니다. 하지만 데이터 마이그레이션·체크포인트·"대체 파드를 먼저 띄운 뒤 원래 파드를 내리기" 같은 일은 애플리케이션이나 오퍼레이터만 할 수 있습니다. Kubernetes 1.38은 이 조율을 API로 만든 **`EvictionRequest` API**(KEP-4563)를 `EvictionRequestAPI` 게이트 뒤에 Alpha로 넣었습니다.

- API 그룹은 **`lifecycle.k8s.io/v1alpha1`**이며 `EvictionRequest`와 `Eviction` 두 종류입니다. `policy/v1`의 `Eviction`(API-initiated eviction)과는 다른 종류입니다.
- 파드에 **`.spec.evictionResponders`**(최대 10개, 생성 시에만 설정, 이후 불변)를 둡니다. 각 responder는 이름과 우선순위를 갖고 **높은 우선순위부터 차례로** 실행됩니다. 예를 들어 데이터베이스 오퍼레이터는 15000, ReplicaSet 컨트롤러처럼 저수준 컨트롤러는 10000, 기본 responder `imperative-eviction.k8s.io/evictor`는 **100**입니다.
- requester(예: 노드 유지보수 도구)는 파드의 이름과 **UID**를 지정해 `EvictionRequest`를 만들고(`spec.requester: node-maintenance.example.com/drainer`, `spec.intent: Eviction`) `TargetEvicted`·`Failed` 컨디션을 본 뒤 요청을 지웁니다. `.spec.intent`를 바꾸거나 요청을 지워 철회할 수도 있습니다.
- `evictionrequest-controller`가 요청을 검증해 파드당 최대 하나의 `Eviction`을 만들거나 재사용하고, requester·responder 이름을 Eviction의 라벨(`이름: requester|responder|requester-responder`)로 붙여 서로 찾을 수 있게 합니다. 활성 responder는 `heartbeatTime`을 주기적으로 갱신하며, **20분 동안 갱신이 없으면 `Interrupted`**로 간주되어 다음 우선순위로 넘어갑니다.
- 커스텀 responder가 파드를 종료하지 않거나 없으면 기본 responder가 API-initiated eviction으로 넘어가며, 이때 **PDB를 존중**합니다. 반대로 `.spec.evictionResponders`는 PodGroup(`.spec.schedulingGroup`)에 속한 파드에는 쓸 수 없습니다.

```yaml
# 파드에 오퍼레이터 responder를 등록
apiVersion: v1
kind: Pod
metadata:
  name: db-0
spec:
  evictionResponders:
    - name: database.example.com/operator
      priority: 15000
  containers:
    - name: db
      image: registry.example.com/postgres:19
---
# requester는 EvictionRequest로 축출을 요청한다
apiVersion: lifecycle.k8s.io/v1alpha1
kind: EvictionRequest
metadata:
  name: drain-db-54qh7
spec:
  requester: node-maintenance.example.com/drainer
  intent: Eviction
  target:
    pod:
      name: db-0
      uid: 6a2e7f0c-3c55-4f43-9d0b-1f2a5c8e7b11
```

중요한 단서가 있습니다. **1.38의 `kubectl drain`은 여전히 기존 API-initiated eviction을 쓰고 EvictionRequest의 responder를 따르지 않습니다.** 문서가 `kubectl drain uses API-initiated eviction and does not respect the responders of the EvictionRequest API`라고 명시합니다. 그래서 지금 이 API는 직접 EvictionRequest를 만드는 도구(유지보수 플랫폼, descheduler 변형, 오퍼레이터)에서만 의미가 있고, 파드마다 responder를 구현하지 않았다면 그냥 폴백 responder가 PDB를 보며 축출합니다. 단일 레플리카 애플리케이션의 무중단 이동 같은 용도로 기획된 기능이므로, 지금은 설계 방향을 읽고 도입 시점을 정하는 단계가 맞습니다.

| 방식 | 누가 트리거하나 | 파드별 커스텀 처리 | PDB | 성숙도 |
|---|---|---|---|---|
| API-initiated eviction(`kubectl drain`, descheduler) | 도구·운영자 | 없음(그냥 종료) | 존중 | 오래된 표준 |
| PodDisruptionBudget | 직접 트리거하지 않음 | 없음 | 기준 자체 | 1.21 Stable |
| EvictionRequest API | requester(도구) | responder 체인, 최대 20분 하트비트 | 폴백 responder가 존중 | 1.38 Alpha, 기본 비활성 |

## 5. 우선순위와 선점 — PriorityClass, preemptionPolicy, 그리고 1.38의 Workload-Aware Scheduling

### 5.1 PriorityClass 값 범위와 예약 클래스

`PriorityClass`는 네임스페이스가 없는 오브젝트로, 이름과 32비트 정수 `value`를 매핑합니다. 값이 클수록 우선순위가 높습니다. 범위는 **`-2147483648`부터 `1000000000`**까지이고, 이름은 DNS 서브도메인이어야 하며 `system-` 접두사는 쓸 수 없습니다. 그 위는 내장 클래스용으로 예약돼 있습니다.

| 클래스 | 값 | 용도 |
|---|---|---|
| `system-cluster-critical` | `2000000000` | 클러스터 전체에 중요한 애드온 |
| `system-node-critical` | `2000001000` | 노드 단위로 중요한 컴포넌트 |
| 사용자 클래스 | `-2147483648` ~ `1000000000` | 워크로드별 우선순위 |

`globalDefault: true`인 클래스는 **하나만** 존재할 수 있고, 없으면 `priorityClassName`이 빈 파드의 우선순위는 0입니다. `globalDefault`를 나중에 바꿔도 이미 떠 있는 파드의 우선순위는 바뀌지 않습니다. `priorityClassName`이 존재하지 않으면 어드미션 단계에서 파드가 거부됩니다. 신뢰하지 않는 사용자가 있는 클러스터에서는 `ResourceQuota`로 높은 우선순위 클래스 사용을 제한해야 합니다(문서의 경고 그대로입니다). 클래스를 지워도 기존 파드는 그대로지만 새 파드는 만들 수 없습니다.

```yaml
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: platform-critical
value: 1000000
globalDefault: false
description: "플랫폼 공통 애드온(인그레스 컨트롤러, 메트릭 수집기)용"
---
apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: batch-nonpreempting
value: 500000
preemptionPolicy: Never
globalDefault: false
description: "높은 순서로 큐에 서지만 다른 파드를 축출하지 않는 배치·ML 작업용"
```

### 5.2 선점은 어떻게 일어나고, 어디서 실패하나

우선순위가 높은 파드 P가 적합한 노드를 못 찾으면 PostFilter의 선점 로직이 "이 노드에서 P보다 낮은 우선순위 파드 몇 개를 제거하면 P가 들어갈 수 있는가"를 따집니다. 가능한 노드를 찾으면 낮은 우선순위 파드를 축출하고 P의 `status.nominatedNodeName`에 그 노드를 기록합니다. 축출된 파드는 **유예 시간(기본 30초)** 동안 종료되고, 그 사이 스케줄러는 다른 파드도 계속 스케줄합니다. 그래서 선점과 실제 배치 사이에 시차가 생기고, 그동안 더 높은 우선순위 파드가 나타나면 그 노드를 가져가고 P의 `nominatedNodeName`은 지워집니다.

선점의 한계는 네 가지를 기억해 두면 충분합니다.

- **PDB는 best effort**입니다. 스케줄러는 PDB 위반이 없는 피해자를 찾으려 하지만, 없으면 PDB를 어기고서라도 선점합니다.
- **낮은 우선순위 파드와의 inter-pod affinity가 있으면 그 노드에서 선점하지 않습니다.** 피해자를 지우면 P의 affinity도 만족할 수 없기 때문입니다. 문서는 "inter-pod affinity는 같거나 더 높은 우선순위 파드에만 거는 것이 권장 해법"이라고 적습니다.
- **노드 간 선점(cross-node preemption)은 하지 않습니다.** 다른 노드의 파드를 지워야 P가 들어갈 수 있는 경우(존 단위 anti-affinity 등) 그 노드는 선점 대상으로 보지 않습니다.
- **preferred anti-affinity·preferred affinity는 선점 계산에 크게 개입하지 않습니다.** 필수 제약이 피해자 제거 후에도 만족되는지가 기준입니다.

**비선점 PriorityClass**(`preemptionPolicy: Never`, 1.24 Stable)는 큐에서 낮은 우선순위 파드보다 **앞서** 스케줄을 시도하지만 다른 파드를 축출하지 않습니다. 자원이 자연스럽게 비면 그때 들어갑니다. 대기 중에도 일반 파드처럼 백오프를 겪고, 다른 더 높은 우선순위 파드에게 선점당할 수는 있습니다. 데이터 사이언스·배치 작업에 "먼저 들어가되 남의 일을 끊지 않는다"는 요구를 표현할 때 씁니다.

QoS 클래스와 우선순위는 직교 개념입니다. 스케줄러의 선점은 QoS를 보지 않습니다. kubelet의 노드 압박 축출만 무엇을 먼저 내보낼지 정할 때 우선순위를 씁니다. 그리고 노드 압박 축출은 **요청량을 초과해 쓰는 파드만** 내보내므로, 요청량을 지키는 낮은 우선순위 파드는 대상이 아닙니다. 리소스 요청과 Probe 설정은 [쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/), 정상 종료 순서는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)에서 이어집니다.

### 5.3 1.38의 변화 — Workload-Aware Scheduling 코어 Beta와 선점 비용

AI/ML 학습처럼 여러 파드가 **함께** 떠야 하고 가까이 있어야 하는 워크로드가 늘면서, Kubernetes는 스케줄러에 워크로드 단위 개념을 넣어 왔습니다. Workload-Aware Scheduling(WAS)은 1.35부터 단계적으로 들어왔고, 1.38에서 **코어 전체가 Beta**가 되었습니다. 다만 전부 **옵트인**이며 관련 기능 게이트는 기본 비활성입니다.

| 영역 | KEP | 1.38 상태 | 게이트 |
|---|---|---|---|
| Gang scheduling, Workload·PodGroup API | KEP-4671 | Beta 유지 | `GenericWorkload` |
| Workload-aware preemption | KEP-5710 | Beta 유지 | `GenericWorkload` |
| Topology-aware scheduling | KEP-5732 | Alpha → **Beta** | `TopologyAwareWorkloadScheduling` |
| CompositePodGroup API | KEP-6012 | Alpha → **Beta** (`v1beta1`) | `CompositePodGroup` |
| 컨트롤러 통합 API | KEP-6089 | Alpha → **Beta** (`scheduling.k8s.io/v1`) | 자체 게이트 없음 |
| Job 컨트롤러 통합 | KEP-5547 | Alpha → **Beta** (`spec.scheduling`) | `WorkloadWithJob` |
| Deployment 컨트롤러 통합 | KEP-6276 | **Alpha 신규** | `WorkloadWithDeployment` |

GA는 v1.39로 미뤄졌습니다. 이번 릴리스의 초점은 새 개념보다 **신뢰성**입니다. `kube-apiserver`와 `kube-scheduler`가 워크로드의 모든 계층에서 같은 일관성 규칙을 강제하고, 스케줄링 실패를 사용자가 먼저 보는 오브젝트에 보고하고, **선점이 더 싼 피해자를 고르도록** 바뀌었습니다. 예전에는 미래의 피해자를 모두 제거한 시뮬레이션에서 모든 노드가 똑같이 비어 보여서 비싼 피해자가 있는 노드에 파드가 흩어졌는데, 이제 `DefaultPreemption`이 노드를 선점 비용 순으로 정렬합니다. PDB 위반이 적은 노드, 더 낮은 우선순위의 피해자, 같은 우선순위에서는 수가 적은 쪽, 개별 Pod → PodGroup(`all`) → CompositePodGroup → 큰 그룹 순으로 뒤로 밀립니다. 이를 위해 `DefaultPreemption`이 `Reserve` 확장 지점을 구현합니다.

토폴로지 인식 스케줄링(TAS)에는 `percentageOfPlacementsToScore`가 생겼습니다. 후보 배치가 500개 있으면 값을 30으로 뒀을 때 150개를 찾는 즉시 멈추고 그 안에서 점수를 매깁니다. 설정하지 않거나 0이면 문제 크기에 맞춰 **100%에서 시작해 생성된 배치에 노드가 5,000개일 때 10%까지 선형으로 줄고, 하한은 5%**입니다. 최소한 하나의 적합 배치는 항상 찾으려고 시도합니다.

1.38에는 스케줄링과 맞물린 다른 변화도 있습니다. **제자리 파드 리사이즈 선점**(`InPlacePodVerticalScalingSchedulerPreemption`)이 Alpha(1.37)에서 **Beta(기본 활성)**로 오르며, 노드 용량 부족으로 `Deferred`된 제자리 리사이즈 요청에 대해 스케줄러가 낮은 우선순위 파드를 선점할 수 있습니다. 특정 노드에서 이 선점만 끄려면 노드 스펙의 `spec.podPreemptionPolicy.disableResizePreemption`에 최대 20개의 라벨 키를 적습니다. **DRA 선점**(`DRAPreemption`)은 Alpha로 새로 들어왔고, `DRAPartitionableDevices`는 Stable이 되어 `DRAPartitionableDevices` 게이트가 잠깁니다. `PodLevelResources`도 Stable이 되었습니다.

이 기능들은 지금 당장 모놀리식 웹 서비스에 쓸 기능은 아닙니다. 그러나 ML 플랫폼이나 배치 시스템을 설계한다면, "gang scheduling이 없다"는 이유로 외부 스케줄러를 얹기 전에 1.38의 WAS-Beta와 1.39의 GA 계획을 확인해 보는 편이 낫습니다.

## 6. 만들어 둔 배치를 다시 고르게 — Descheduler v0.37.0

### 6.1 왜 스케줄러만으로는 부족한가

kube-scheduler는 **파드가 생성되는 시점에만** 노드를 고릅니다. 그래서 다음 상황에서 배치가 어긋납니다.

- 노드를 추가했는데 기존 파드가 그대로 남아 새 노드가 비어 있다.
- 오토스케일러가 클러스터를 줄였다가 다시 늘려 토폴로지 도메인 비율이 깨졌다.
- 노드 장애 중 다른 노드에 중복 파드가 생겼고, 장애 노드가 돌아와도 그대로다.
- 노드 라벨이 바뀌어 required node affinity나 anti-affinity가 깨졌다.
- 장기 실행 파드가 낡은 리비전으로 오래 떠 있다.

Descheduler는 이런 파드를 **evict 서브리소스로 축출**해 기본 스케줄러가 다시 배치하게 합니다. 스스로 스케줄하지는 않습니다. 기준 버전은 **v0.37.0**(2026-10-04, Helm 차트 0.37.0)이며, 직전 v0.36.0은 2026-05-20, v0.35.0은 2026-02-19입니다. 호환성 표에서 v0.37은 Kubernetes v1.37에 대해 테스트됐고, 문서의 일반 원칙은 "최신 3개 마이너까지 테스트"입니다. 정책 API는 **`descheduler/v1alpha2`**이고, `profiles` 아래 `deschedule` 플러그인과 `balance` 플러그인으로 나뉩니다. `deschedule`은 파드를 하나씩 보며 순서대로 판단하고, `balance`는 파드 그룹 전체를 보고 균형을 맞추는 데 필요한 최소한만 축출합니다.

```mermaid
flowchart TB
  A["CronJob · --leader-elect<br/>동시에 하나만 실행"] --> B["DeschedulerPolicy<br/>deschedule · balance<br/>플러그인"]
  B --> C["DefaultEvictor 필터<br/>nodeFit · podProtections<br/>priorityThreshold"]
  C --> D["플러그인이 축출 후보 선정<br/>LowNodeUtilization<br/>TopologySpread · Duplicates"]
  D --> E{"다시 놓일 자리가 있나<br/>nodeFit<br/>topologyBalanceNodeFit"}
  E -->|"아니오"| F["축출 보류"]
  E -->|"예"| G["eviction 서브리소스 호출<br/>PDB 존중 · 429면 건너뜀"]
  G --> H["kube-scheduler가<br/>새 노드에 재배치"]
```

### 6.2 플러그인 지도

| 플러그인 | 분류 | 하는 일 | 핵심 파라미터 |
|---|---|---|---|
| `LowNodeUtilization` | balance | 과부하 노드에서 여유 노드로 파드를 옮긴다 | `thresholds`, `targetThresholds`, `useDeviationThresholds`, `numberOfNodes`, `evictionLimits.node`, `metricsUtilization` |
| `HighNodeUtilization` | balance | 저사용 노드의 파드를 축출해 적은 노드에 압축한다(MostAllocated 스코어와 함께) | `thresholds` |
| `RemoveDuplicates` | balance | 같은 컨트롤러(RS·RC·STS·Job)의 파드가 한 노드에 2개 이상 있으면 축출 | `excludeOwnerKinds` |
| `RemovePodsViolatingTopologySpreadConstraint` | balance | `maxSkew`를 넘는 도메인에서 최소한의 파드를 축출 | `constraints`, `topologyBalanceNodeFit` |
| `RemovePodsViolatingInterPodAntiAffinity` | deschedule | anti-affinity를 위반하는 파드를 축출 | `namespaces`, `labelSelector` |
| `RemovePodsViolatingNodeAffinity` | deschedule | 노드 라벨 변화로 node affinity를 위반한 파드를 축출 | `nodeAffinityType` |
| `RemovePodsViolatingNodeTaints` | deschedule | toleration이 맞지 않는 `NoSchedule` taint 위반 파드를 축출 | `excludedTaints`, `includedTaints`, `includePreferNoSchedule` |
| `RemovePodsHavingTooManyRestarts` | deschedule | 재시작이 많은 파드를 다른 노드로 옮긴다 | `podRestartThreshold`, `includingInitContainers`, `states` |
| `PodLifeTime` | deschedule | 오래된 파드나 특정 상태·컨디션의 파드를 축출 | `maxPodLifeTimeSeconds`, `states`, `conditions`, `ownerKinds`, `exitCodes` |
| `RemoveFailedPods` | deschedule | 실패 상태 파드를 이유·종료 코드로 골라 축출 | `reasons`, `exitCodes`, `minPodLifetimeSeconds`, `excludeOwnerKinds` |

`LowNodeUtilization`은 요청량(requests) 기준이 기본입니다. kube-scheduler와 같은 기준으로 계산해 결과가 예측 가능하기 때문입니다. `thresholds`는 "이 비율보다 낮으면 저사용", `targetThresholds`는 "이 비율보다 높으면 과부하"이고, 두 값 사이는 적정 사용으로 보고 건드리지 않습니다. 리소스 종류(`cpu`·`memory`·`pods`, 확장 리소스)를 `thresholds`와 `targetThresholds`에 **같은 종류로** 적어야 하고, 값을 생략한 기본 리소스는 100%로 간주됩니다. `useDeviationThresholds: true`면 기준이 평균 사용량 대비 편차가 됩니다(평균에서 `thresholds`를 뺀 값보다 낮으면 저사용, `targetThresholds`를 더한 값보다 높으면 과부하). 실제 사용량 기준으로 판단하려면 `metricsUtilization.source`를 `KubernetesMetrics` 또는 `Prometheus`로 지정하고 최상위 `metricsProviders`를 함께 설정해야 합니다(Prometheus 쿼리는 노드별 0~1 실수 벡터를 돌려줘야 합니다). 이 경우 사이클당 과부하 노드에서 최대 1개 파드만 축출합니다.

`RemovePodsViolatingTopologySpreadConstraint`는 `minDomains`를 **지원하지 않습니다**. `constraints`를 적지 않으면 `DoNotSchedule` 제약만 봅니다. `topologyBalanceNodeFit`은 기본 `true`이고, 밸런싱 단계에서 파드가 다른 노드에 실제로 들어갈 수 있는지(`nodeFit`과 같은 필터)를 확인합니다. 이 플러그인의 `labelSelector`는 균형 계산이 아니라 **축출할지 결정할 때만** 적용됩니다.

`RemovePodsViolatingNodeTaints`는 이름과 달리 `NoSchedule` taint 위반을 다루며, `includedTaints`/`excludedTaints`(키 또는 `key=value`)로 범위를 좁힙니다. `includePreferNoSchedule`을 켜면 소프트 taint도 봅니다.

### 6.3 DefaultEvictor — 안전장치와 v0.37의 podProtections

모든 플러그인의 앞에는 `DefaultEvictor`가 필터와 축출 직전 필터로 붙습니다. 안전장치들이 기본값으로 켜져 있는데, v0.37 문서는 예전 불리언 플래그들이 **`podProtections`로 대체되고 deprecated**됐다고 적습니다.

| 설정 | 기본값 | 뜻 |
|---|---|---|
| `nodeFit` | `false` | **켜야 한다.** 파드가 다른 노드에 들어갈 수 있을 때만 축출한다 |
| `minReplicas` | `0` | 소유자의 레플리카가 이 값보다 적으면 축출하지 않는다 |
| `minPodAge` | `0` | 이 기간 안에 만들어진 파드는 건드리지 않는다 |
| `priorityThreshold` | 없음 | 이 우선순위보다 낮은 파드만 축출한다 |
| `labelSelector`·`namespaceLabelSelector` | 없음 | 대상 파드·네임스페이스 제한 |
| `noEvictionPolicy` | `Preferred` | `descheduler.alpha.kubernetes.io/prefer-no-eviction` 주석을 존중할지(`Mandatory`면 제외) |
| `podProtections.defaultDisabled` | 비어 있음 | 기본 보호를 끈다: `PodsWithLocalStorage`, `DaemonSetPods`, `SystemCriticalPods`, `FailedBarePods` |
| `podProtections.extraEnabled` | 비어 있음 | 추가 보호를 켠다: `PodsWithPVC`, `PodsWithoutPDB`, `PodsWithResourceClaims` |

Top-level 설정도 있습니다. `maxNoOfPodsToEvictPerNode`·`maxNoOfPodsToEvictPerNamespace`·`maxNoOfPodsToEvictTotal`로 한 사이클의 상한을 걸고, `gracePeriodSeconds`(0이면 즉시 삭제, 미설정이면 파드 기본 유예 시간), `metricsProviders`를 정합니다. `maxNoOfPodsToEvictTotal`은 전체 합계 상한이라 초기 도입 때 잠그기에 좋습니다. v0.37 Helm 차트에는 PDB를 옵트인으로 만들 수 있는 값, `schedulerName`·`runtimeClassName`·`hostUsers` 옵트인 값, `revisionHistoryLimit` 설정이 추가됐습니다. 이번 릴리스에서 ClusterRole에서 불필요한 `pods delete` 권한이 빠지고(#1888), 백그라운드 축출의 메트릭 누락(#1880), Go `x/crypto`(CVE-2026-56855)·gRPC·cel-go 보안 업데이트가 반영됐습니다.

축출 규칙에서 꼭 알아야 하는 것들입니다. **system-critical 파드**(`system-cluster-critical`·`system-node-critical`)와 DaemonSet 파드, 로컬 스토리지 파드, `DeletionTimestamp`가 이미 있는 파드는 기본적으로 축출하지 않습니다. 컨트롤러가 없는 단독 파드(정적·미러 파드 포함)는 다시 만들어지지 않으므로 축출하지 않습니다. `descheduler.alpha.kubernetes.io/evict` 주석이 붙은 파드는 Descheduler 내부의 보호 검사를 통과해 축출 대상이 되지만, **eviction 서브리소스의 PDB 보호는 그대로 적용**됩니다. 축출은 결국 API-initiated eviction이므로 PDB를 위반하는 축출은 Descheduler가 건너뜁니다. 왜 어떤 파드가 축출되지 않았는지 로그로 보고 싶으면 `--v=4` 이상으로 실행합니다.

### 6.4 운영 예시 — CronJob과 정책

Descheduler는 한 번 돌고 끝나는 **CronJob**이나 15분 간격의 **Deployment**(리더 선출 `--leader-elect`, Helm `leaderElection.enabled=true`)로 운영합니다. 예전에는 프로덕션에 CronJob이 흔했습니다.

```yaml
apiVersion: descheduler/v1alpha2
kind: DeschedulerPolicy
maxNoOfPodsToEvictPerNode: 2
maxNoOfPodsToEvictTotal: 20
profiles:
  - name: default
    pluginConfig:
      - name: DefaultEvictor
        args:
          nodeFit: true
          priorityThreshold:
            value: 10000
          minPodAge: 5m
          podProtections:
            extraEnabled:
              - PodsWithoutPDB
      - name: LowNodeUtilization
        args:
          thresholds:
            cpu: 20
            memory: 20
          targetThresholds:
            cpu: 70
            memory: 70
          evictionLimits:
            node: 2
      - name: RemovePodsViolatingTopologySpreadConstraint
        args:
          constraints:
            - DoNotSchedule
          topologyBalanceNodeFit: true
      - name: RemoveDuplicates
        args:
          excludeOwnerKinds: ["ReplicaSet"]
    plugins:
      deschedule:
        enabled:
          - RemovePodsViolatingNodeTaints
      balance:
        enabled:
          - LowNodeUtilization
          - RemovePodsViolatingTopologySpreadConstraint
          - RemoveDuplicates
```

이 정책은 `priorityThreshold: 10000`으로 고우선순위와 시스템 파드를 제외하고, `minPodAge: 5m`으로 방금 만든 파드를 지켜 주며, `PodsWithoutPDB` 추가 보호로 PDB가 없는 파드는 건드리지 않습니다. `LowNodeUtilization`은 CPU·메모리 20% 미만 노드를 저사용, 70% 초과 노드를 과부하로 보고, 노드당 최대 2개만 축출합니다. 나머지 두 balance 플러그인은 `DoNotSchedule` 제약과 중복 파드를 정리합니다. 처음 도입할 때는 `deschedule`만 켜서 상한을 걸고(예: `maxNoOfPodsToEvictTotal: 5`), 로그(`--v=4`)와 메트릭(`pods_evicted_total`, `loop_duration_seconds`, `strategy_duration_seconds`, 기본 `https://localhost:10258/metrics`)을 보며 balance 플러그인을 하나씩 늘리는 편이 안전합니다.

Helm 차트로 설치한다면 Descheduler 파드 자체가 안정적으로 떠 있어야 합니다. `nodeFit: true`는 Descheduler 자신의 파드도 축출 대상으로 볼 수 있으므로, Descheduler 네임스페이스나 파드는 PDB 또는 라벨 셀렉터로 제외하고, 파드 스케줄링 자체는 위의 PDB·node affinity 규칙을 따릅니다. Descheduler를 DaemonSet으로 띄우는 패턴도 있다는 이야기가 있지만 v0.37 공식 문서는 Job·CronJob·Deployment·Helm·Kustomize 설치를 안내합니다. HA 모드를 켜지 않고 레플리카를 2개 이상 두면 같은 파드를 동시에 축출하려 하므로 반드시 `--leader-elect`를 켭니다.

## 7. 실무 조합표, 증상별 진단, 체크리스트 12항목

### 7.1 워크로드별 권장 조합

| 워크로드 | 배치 제어 | 가용성 제어 | 우선순위 | Descheduler |
|---|---|---|---|---|
| 무상태 웹 API | zone·hostname topology spread(`DoNotSchedule`/`ScheduleAnyway`), `nodeTaintsPolicy: Honor` | `maxUnavailable: 1` PDB + `AlwaysAllow`, Readiness Probe, `maxSurge`/`maxUnavailable` | 기본(0) 또는 낮은 사용자 클래스 | `LowNodeUtilization`(완만), `RemovePodsViolatingTopologySpreadConstraint` |
| 쿼럼 기반 Stateful(etcd·ZooKeeper·Patroni) | zone anti-affinity 또는 zone spread, PVC 있는 노드 제약(PV zone affinity) | `minAvailable: 쿼럼`(또는 `maxUnavailable: 1`), `AlwaysAllow` | 높은 사용자 클래스 | `RemovePodsViolatingTopologySpreadConstraint`, `PodLifeTime`은 신중히 |
| 단일 레플리카 데이터베이스·오퍼레이터 | 노드 전용 taint+affinity, 로컬 스토리지 제약 | `maxUnavailable: 0` PDB(점검 시 수동 삭제) 또는 1.38 EvictionRequest responder | 높음 | 제외(축출 대상에서 라벨로 뺀다) |
| 배치·ML 학습 Job | gang scheduling(WAS Beta, 옵트인), 존/랙 topology 제약 | PDB 없음(Job이 대체 파드를 만든다) | `preemptionPolicy: Never` 비선점 클래스 | `PodLifeTime`, `RemoveFailedPods` |
| 시스템 애드온(CoreDNS, CNI, 인그레스) | 전용 노드 taint+affinity, hostname spread | `maxUnavailable: 1` PDB, `system-cluster-critical` | 예약 클래스 | `priorityThreshold`로 제외 |

### 7.2 증상별 진단 런북

| 증상 | 우선 확인 | 흔한 원인 | 처방 |
|---|---|---|---|
| 파드가 `Pending`, `FailedScheduling: 0/12 nodes are available` | `kubectl describe pod` 이벤트의 Filter 이유 나열 | taint 미허용, required node affinity 불일치, 부족한 requests, `DoNotSchedule` spread 위반 | toleration·nodeAffinity·spread 재검토, `minDomains`·`nodeTaintsPolicy` 확인 |
| `drain`이 오래 멈춤 | `kubectl get pdb -A`, `kubectl get pods -o wide` | `maxUnavailable: 0`, `AlwaysAllow` 미설정으로 CrashLoopBackOff 파드가 예산을 막음, PDB 중복 매칭(500) | PDB 조정, `AlwaysAllow`, 겹친 셀렉터 정리 |
| eviction API가 `429` | PDB status `disruptionsAllowed` | 예산 소진(정상 동작), 새 파드가 Ready가 안 됨 | 대체 파드가 정상인지 확인, 최후에는 파드 직접 삭제(정책과 협의) |
| 노드 하나는 비고 다른 노드는 과부하 | `kubectl top nodes`, `kubectl get pods -o wide` | 스케줄러는 생성 시점만 봼 뿐, 오토스케일·장애 복구 후 재균형 없음 | Descheduler `LowNodeUtilization`, `nodeFit: true` |
| 롤링 업데이트 중 스큐 왜곡 | Descheduler `--v=4` 로그, 파드 라벨 | `matchLabelKeys` 없이 리비전이 섞여 셈, 라벨 직접 수정 | `matchLabelKeys: [pod-template-hash]` 추가, 파드 라벨 직접 수정 금지 |
| 한 노드에 같은 앱 파드 2개 | anti-affinity/spread 설정 | required anti-affinity의 topologyKey 라벨 누락, `ScheduleAnyway`, 고스트 파드 | 라벨 일관성, `DoNotSchedule`로 변경, 라벨 셀렉터가 파드 자신과 매칭인지 확인 |
| Pod가 다른 노드로 안 옮겨짐 | 노드 라벨·taint 변경 이력 | `IgnoredDuringExecution` 특성 | `RemovePodsViolatingNodeAffinity`·`RemovePodsViolatingNodeTaints` |
| 1.38 업그레이드 후 분산이 달라짐 | 클러스터 기본 제약·빈 selector 사용처 | `labelSelector: {}`가 이제 네임스페이스 전체 파드와 매칭(PR #141340) | 빈 selector 제약 점검, 명시적 셀렉터로 교체 |

### 7.3 실무 체크리스트 12항목

- [ ] 워크로드마다 **배치 의도**를 한 줄로 적는다 — "존 3개에 고르게, 노드당 하나, GPU 노드 제외". 제약은 그 문장을 옮긴 것만 남긴다.
- [ ] taint로 막는 노드 풀이 있다면 topology spread에 `nodeTaintsPolicy: Honor`를 명시한다(기본은 `Ignore`). node affinity는 기본 `Honor`라 비대칭이라는 점을 팀에 공유한다.
- [ ] spread 제약 작성 후 **파드 라벨이 자기 `labelSelector`와 매칭**되는지 확인한다(고스트 파드 방지). `matchLabelKeys`는 `pod-template-hash`처럼 불변 라벨에만 쓰고, 파드 라벨을 직접 고치지 않는다.
- [ ] `maxSkew`·`minDomains`를 계산해 본다. 적합 도메인이 `minDomains`보다 적을 때 전역 최솟값이 0이 되는 의미를 이해하고, 클러스터 기본 제약(hostname 3·zone 5, `ScheduleAnyway`)을 끌지·바꿀지 결정한다.
- [ ] `DoNotSchedule`로 강제할 제약과 `ScheduleAnyway`로 유도할 제약을 구분한다. 같은 `(topologyKey, whenUnsatisfiable)` 조합은 하나만 둘 수 있다.
- [ ] 노드 라벨의 일관성과 보호를 점검한다. 격리용 라벨은 `node-restriction.kubernetes.io/` 접두사 + `NodeRestriction` 어드미션으로 kubelet이 바꾸지 못하게 한다.
- [ ] 모든 레플리카 워크로드에 **PDB**가 있는지, 셀렉터가 워크로드와 정확히 같고 겹치지 않는지 확인한다. 퍼센트보다 정수를 우선하고, 단일 레플리카에 `maxUnavailable: 30%` 같은 설정을 쓰지 않는다.
- [ ] 모든 PDB에 `unhealthyPodEvictionPolicy: AlwaysAllow`를 명시한다(1.31 Stable). `maxUnavailable: 0`·`minAvailable: 100%` PDB는 점검 시 어떻게 다룰지(삭제 규칙, EvictionRequest) 문서화한다.
- [ ] PriorityClass를 소수만 정의하고 `globalDefault`는 신중히 쓴다. 사용자 값 범위와 예약 클래스 두 개를 기억하고, 비신뢰 사용자가 있으면 `ResourceQuota`로 높은 우선순위를 막는다. 배치·ML 잡에는 `preemptionPolicy: Never`를 검토한다.
- [ ] `preemptionPolicy: Never`·비선점 파드와 PDB의 관계를 팀에 설명한다 — 선점은 PDB를 best effort로만 존중하고, 낮은 우선순위 파드와의 inter-pod affinity·cross-node는 선점하지 않는다.
- [ ] Descheduler를 도입한다면 CronJob + `nodeFit: true` + `maxNoOfPodsToEvictTotal` 상한 + `priorityThreshold` + `PodsWithoutPDB` 보호로 시작하고, `--v=4` 로그와 `pods_evicted_total`·`loop_duration_seconds`를 보며 플러그인을 늘린다. Deployment면 `--leader-elect`를 켠다.
- [ ] 1.38 업그레이드 전후로 빈 `labelSelector: {}`를 쓰는 제약·`EvictionRequestAPI`·WAS 게이트(기본 비활성)와 `kubectl drain`이 responder를 따르지 않는다는 점을 확인한다.

---

배치 설계는 결국 "파드가 어디에 있어야 하는가"를 세 계층으로 나눠 적는 일입니다. **들어갈 수 있는 곳**은 taint와 node affinity로, **얼마나 고르게 둘 것인가**는 topology spread와 anti-affinity로, **빠질 때 무엇을 지킬 것인가**는 PDB와 eviction 정책으로 정합니다. 스케줄러는 그 규칙을 생성 시점에만 적용하므로, 노드가 늘고 줄고 장애에서 돌아오는 동안 균형을 되찾는 일은 Descheduler의 몫이고, 1.38의 EvictionRequest와 WAS Beta는 "파드를 내리고 옮기는 일"과 "여러 파드를 한 단위로 놓는 일"을 API로 끌어올리는 진행 중인 작업입니다. 이 글에서 다룬 내용과 이어지는 주제는 [분산 스케줄러 실무 설계](/posts/distributed-scheduler-design/), [Kubernetes 오토스케일링 실무 설계](/posts/k8s-autoscaling-hpa-keda-karpenter-design/), [쿠버네티스 시크릿 관리 실무 설계](/posts/kubernetes-secrets-eso-vault-rotation-design/)에서 더 볼 수 있습니다.
