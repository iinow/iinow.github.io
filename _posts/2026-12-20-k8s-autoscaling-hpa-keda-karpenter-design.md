---
layout: post
title: "쿠버네티스 오토스케일링 실무 설계 — HPA, KEDA, Karpenter, VPA 조합과 스케일링 함정까지"
summary: "쿠버네티스 오토스케일링 실무 설계. HPA v2 behavior와 1.37 tolerance·scale-to-zero, KEDA 2.21 이벤트 스케일링과 보안 수정, Karpenter 1.15 노드 프로비저닝, VPA 1.8 In-Place와 충돌 회피 조합까지 정리합니다."
image: /img/og/k8s-autoscaling-hpa-keda-karpenter-design.png
image_alt: "쿠버네티스 오토스케일링 실무 설계 — HPA, KEDA, Karpenter, VPA 조합과 스케일링 함정까지"
category: 개발
lang: ko
ref: k8s-autoscaling-hpa-keda-karpenter-design
---

<dl class="facts">
  <div><dt>Kubernetes</dt><dd>v1.37</dd></div>
  <div><dt>KEDA</dt><dd>v2.21.2</dd></div>
  <div><dt>Karpenter</dt><dd>v1.15.3</dd></div>
  <div><dt>VPA</dt><dd>v1.8.1</dd></div>
</dl>

## 오토스케일링은 컴포넌트 하나를 켜는 일이 아니다

쿠버네티스 클러스터를 운영하다 보면 부하가 몰릴 때 항상 세 곳에서 병목이 생깁니다. 첫째는 파드 수가 모자라는 것, 둘째는 파드가 올라갈 노드가 모자라는 것, 셋째는 파드에 잡아 둔 CPU·메모리 요청이 실제 사용량과 어긋나는 것입니다. HPA만 켜 두면 첫 번째 병목은 풀리지만 둘째와 셋째에서 다시 막히고, KEDA를 붙이면 이벤트 기반으로 0까지 줄일 수 있지만 파티션 수와 노드 용량이라는 천장이 그대로 남습니다. 오토스케일링은 "무엇을 늘릴지"를 나누는 설계 작업이지, 오토스케일러 하나를 설치하는 일이 아닙니다.

2026년 12월 기준으로 이 네 부품은 모두 최근 버전을 냈습니다.

- **Kubernetes v1.37** (2026-08-26) — HPA의 메트릭별 `tolerance` 필드가 GA(`HPAConfigurableTolerance`, v1.33 알파 도입)가 됐고, `minReplicas: 0` 스케일 투 제로(`HPAScaleToZero`)가 베타로 기본 활성화됐습니다.
- **KEDA v2.21.2** (2026-12-16) — 보안 수정 3건이 들어간 보안 릴리스입니다. 같은 2.21 계열의 v2.21.0(2026-09-23)이 임계 등급 CVE-2026-77524를 고쳤습니다.
- **Karpenter v1.15.3** (2026-12-15) — v1.15 계열의 최신 패치입니다(1.15.0은 2026-10-10).
- **VPA v1.8.1** (2026-10-21) — 1.8.0(2026-09-23)에 이은 패치로, Kubernetes 1.36~1.38을 지원합니다.

이 글은 버전 소개가 아니라 운영 중인 클러스터에서 바로 손대는 여섯 가지를 다룹니다.

1. 네 오토스케일러의 역할 분담과 전체 루프
2. HPA v2 — `behavior` 기본값, 1.37 `tolerance`, `minReplicas: 0`과 플래핑 방지
3. KEDA 2.21 — `ScaledObject`·`ScaledJob`, Kafka·Prometheus 트리거, 2.21.0~2.21.2 보안 주의점
4. Karpenter 1.15 — `NodePool`, `Balanced` 통합 정책, Disruption Budgets, Graceful Shutdown
5. VPA 1.8 — 다섯 가지 `updateMode`, In-Place Resize, HPA와의 충돌 회피 조합
6. 실무 트러블슈팅과 체크리스트

Probe와 리소스 제한, OOMKilled·CPU 스로틀링의 기본기는 [쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/)에서, 파드 종료 중 502를 막는 종료 순서는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)에서 먼저 읽는 게 좋습니다. 이 글은 그 위에서 "몇 개를, 언제, 무엇을 보고 늘릴 것인가"를 다룹니다.

## 1. 네 오토스케일러의 역할 분담과 전체 루프

### 1.1 조정하는 축이 모두 다르다

이름이 비슷해서 헷갈리기 쉽지만, 네 도구는 서로 다른 객체를 조정합니다.

- **HPA(HorizontalPodAutoscaler)** — Deployment·StatefulSet 같은 워크로드의 `replicas`를 조정합니다. 핵심 API(`autoscaling/v2`)에 들어 있어 별도 설치가 필요 없습니다. CPU·메모리 같은 리소스 메트릭이나 커스텀·외부 메트릭을 보고 개수를 늘리거나 줄입니다.
- **KEDA** — 이벤트 소스(Kafka lag, 메시지 큐 길이, Prometheus 쿼리 결과 등)를 읽어 0↔1 전환을 스스로 처리하고, 1↔N은 내부적으로 만든 HPA에 맡깁니다. HPA가 다루지 못하는 "파드가 0개일 때의 신호"를 외부 메트릭으로 끌어오는 것이 핵심 역할입니다.
- **Karpenter** — 파드가 아니라 **노드**를 조정합니다. 스케줄되지 못한 파드를 보고 필요한 노드를 프로비저닝하고, 남는 노드를 통합(consolidation)·드리프트·만료·교체로 정리합니다.
- **VPA(VerticalPodAutoscaler)** — 파드의 `requests`·`limits`를 조정합니다. 개수를 늘리는 대신 "파드 하나에 얼마를 줄지"를 과거 사용량으로 다시 계산합니다.

### 1.2 한눈에 비교

| 항목 | HPA | KEDA | Karpenter | VPA |
|---|---|---|---|---|
| 조정 대상 | 워크로드 `replicas` | 워크로드 `replicas`와 Job | 노드(`NodeClaim`) | 컨테이너 `requests`·`limits` |
| 입력 신호 | CPU·메모리, 커스텀·외부 메트릭 | 60종 이상 스케일러(Kafka·Prometheus·큐 등) | 스케줄되지 못한 파드, 노드 가격·용량 | 과거 CPU·메모리 사용량, OOM 이벤트 |
| 방향·범위 | 1↔N(1.37부터 제한적 0↔N) | 0↔1은 KEDA, 1↔N은 HPA | 노드 수 증감·교체 | requests·limits 상향·하향 |
| 적용 시점 | 15초 동기화 주기, 안정화 윈도 | `pollingInterval` 기본 30초, `cooldownPeriod` 기본 300초 | 프로비저닝은 수십 초~수 분 | 추천은 상시, 적용은 모드에 따라 다름 |
| 핵심 제약 | 요청(request)이 없으면 utilization 미정의 | 파티션 수·`maxReplicaCount` 천장 | NodePool `limits`, 인스턴스 가용성, PDB | 같은 리소스 메트릭의 HPA와 동시 적용 금지 |
| 대표 실패 | 플래핑, 느린 스케일 업, 메모리 스케일링 오해 | 파티션 수에서 멈춤, 0에서 못 깨어남 | Pending 방치, PDB가 통합 차단 | 추천 변경으로 파드 재시작, HPA와 추격전 |

### 1.3 전체 루프

```mermaid
flowchart TD
  T["트래픽·이벤트 소스 (HTTP, Kafka, 큐)"] --> K["KEDA (외부 메트릭·0↔1 활성화)"]
  T --> MS["메트릭 서버 (CPU·메모리 사용량)"]
  K --> H["HPA (1↔N·behavior)"]
  MS --> H
  H --> R["Deployment replicas 변경"]
  R --> PP["파드 늘어남 → 용량 부족 시 Pending"]
  PP --> KP["Karpenter (NodePool·NodeClass)"]
  KP --> N["노드 프로비저닝·통합"]
  N --> MS
  V["VPA 추천 (requests 조정)"] --> R
  V -.->|"같은 CPU 메트릭 금지"| H
```

- **위쪽 절반(파드 수)** — KEDA가 이벤트 신호를 외부 메트릭으로 노출하고 0↔1을 맡으면, 1↔N은 HPA가 `behavior` 규칙에 따라 결정합니다.
- **아래쪽 절반(노드)** — HPA가 늘린 파드가 기존 노드에 안 들어가면 Pending이 되고, Karpenter가 NodePool 요구사항에 맞는 노드를 새로 띄웁니다. 부하가 빠지면 HPA가 replica를 줄이고, 빈 노드·과소 활용 노드를 Karpenter가 정리합니다.
- **오른쪽(requests)** — VPA가 조정한 requests는 파드 스펙을 바꾸고, 그 순간 HPA가 보는 utilization의 분모가 달라집니다. 그래서 VPA 점선은 HPA와 교차하지 않도록 그어 두었습니다.

### 1.4 연결 지점에서 생기는 지연과 제약

1. **스케일 업은 즉시 일어나지 않는다.** HPA는 15초마다 판단하고, 새 파드는 스케줄·이미지 풀·기동·Probe 통과를 거쳐야 트래픽을 받습니다. 노드까지 새로 떠야 하면 Karpenter 프로비저닝에 수십 초에서 수 분이 더해집니다. 그래서 지연에 민감한 서비스는 `minReplicas`를 여유 있게 두거나, 여유 노드/일시정지 파드(pause pod)로 헤드룸을 확보합니다. 이미지가 커서 기동이 느리면 이 지연이 그대로 커지므로, 이미지 크기를 줄이는 방법은 [Spring Boot Docker 이미지 최적화 실무 설계](/posts/spring-boot-docker-image-optimization/)를 참고합니다.
2. **HPA만으로는 CPU·메모리로 0까지 줄일 수 없다.** 파드가 0개가 되면 CPU·메모리 메트릭을 낼 주체가 없기 때문입니다. v1.37의 `minReplicas: 0`도 Object·External 메트릭이 있을 때만 동작합니다. 이 영역이 KEDA의 주무대입니다.
3. **VPA의 추천은 노드 크기의 영향을 받는다.** VPA가 아무리 큰 requests를 추천해도 가장 큰 인스턴스의 allocatable을 넘으면 파드는 Pending이 됩니다. `maxAllowed`로 상한을 걸고, Karpenter NodePool의 인스턴스 제약과 함께 봐야 합니다.
4. **Karpenter의 통합(consolidation)은 파드를 다시 띄운다.** 비용을 줄이는 대신 파드를 축출하므로, PDB와 종료 유예 시간이 받쳐 주지 않으면 통합이 막히거나 가용성이 흔들립니다.

## 2. HPA v2 실무 설정 — behavior, tolerance, scale-to-zero

### 2.1 계산식과 기본 동작

HPA 컨트롤러는 기본적으로 현재 메트릭 값과 목표 값의 비율로 원하는 replica 수를 계산합니다.

`desiredReplicas = ceil(currentReplicas × currentMetricValue / desiredMetricValue)`

예를 들어 목표가 `100m`인데 현재 파드당 평균 사용량이 `200m`이면 비율이 2.0이라 replica를 두 배로 늘리고, `50m`이면 0.5라 절반으로 줄입니다. 다만 비율이 1.0에 충분히 가까우면(기본 허용 오차 10%, 즉 0.9~1.1) 아무것도 하지 않습니다. 이 허용 오차를 클러스터 전체 기본값으로 바꾸는 플래그가 kube-controller-manager의 `--horizontal-pod-autoscaler-tolerance`입니다.

실무에서 놓치기 쉬운 세부 동작이 있습니다.

- **동기화 주기** — `--horizontal-pod-autoscaler-sync-period` 기본 15초마다 메트릭을 읽고 판단합니다.
- **내려갈 때의 안정화** — 별도로 지정하지 않으면 `--horizontal-pod-autoscaler-downscale-stabilization` 기본 5분 동안의 추천 값 중 **가장 높은 값**을 씁니다. 순간적인 부하 하락으로 바로 줄지 않는다는 뜻입니다. (v2의 `behavior.scaleDown.stabilizationWindowSeconds`를 지정하면 그 값이 우선합니다.)
- **뜨는 중인 파드와 메트릭 누락** — CPU 메트릭 기준으로 아직 Ready가 아닌 파드는 스케일 업 계산에서 0%를 쓰는 것으로 보수적으로 처리합니다. 관련 플래그는 `--horizontal-pod-autoscaler-initial-readiness-delay`(기본 30초)와 `--horizontal-pod-autoscaler-cpu-initialization-period`(기본 5분)입니다. JVM처럼 기동 중 CPU를 많이 쓰는 앱은 `startupProbe`로 이 구간을 덮어주지 않으면 기동하자마자 HPA가 과하게 늘립니다.
- **메트릭이 여러 개일 때** — 각 메트릭으로 계산한 desiredReplicas 중 **가장 큰 값**을 택합니다. 어떤 메트릭을 못 가져왔을 때 다른 메트릭이 축소를 제안하면 축소는 건너뛰고, 확대 제안은 그대로 받아들입니다.
- **요청(request)이 없으면 utilization은 정의되지 않는다.** 파드(또는 파드 수준 requests가 없으면 모든 일반·사이드카 컨테이너 합)에 해당 리소스 요청이 없으면 그 메트릭은 무시되고, CPU만 있는 HPA라면 아무 동작도 하지 않습니다. `kubectl describe hpa`에 `unknown`이나 `FailedGetResourceMetric`이 보이면 먼저 requests부터 봅니다.

### 2.2 behavior 기본값 — 15초인가 60초인가

`autoscaling/v2`의 `behavior`를 비워 두면 컨트롤러는 다음 기본값을 씁니다.

| 방향 | `stabilizationWindowSeconds` | 기본 `policies` | 기본 `selectPolicy` |
|---|---|---|---|
| `scaleUp` | 0(안정화 없음) | 15초당 최대 4개 **또는** 15초당 최대 100% 중 큰 쪽 | `Max` |
| `scaleDown` | 300 | 15초당 100%(minReplicas까지 축소 가능) | `Max` |

여기에 문서 간 불일치가 하나 있습니다. Kubernetes API 레퍼런스의 `HorizontalPodAutoscalerBehavior` 설명에는 scaleUp 기본값이 "60초당 4개 또는 60초당 두 배"로 적혀 있지만, 같은 페이지의 `HPAScalingRules` 설명은 "15초 창에서 4개 또는 두 배"라고 하고, 개념 문서의 기본 behavior 예시와 컨트롤러 기본값도 `periodSeconds: 15`입니다. 실제 동작을 계산할 때는 **15초**를 기준으로 삼아야 합니다.

아래는 운영에서 자주 쓰는 형태입니다.

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: order-api
  namespace: prod
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: order-api
  minReplicas: 3
  maxReplicas: 40
  metrics:
  - type: Resource
    resource:
      name: cpu
      target:
        type: Utilization
        averageUtilization: 60
  behavior:
    scaleUp:
      stabilizationWindowSeconds: 0
      tolerance: 0.05          # 5% — v1.37 GA
      selectPolicy: Max
      policies:
      - type: Percent
        value: 100
        periodSeconds: 15
      - type: Pods
        value: 4
        periodSeconds: 15
    scaleDown:
      stabilizationWindowSeconds: 300
      tolerance: 0.1           # 10%
      selectPolicy: Max
      policies:
      - type: Percent
        value: 100
        periodSeconds: 15
```

- `selectPolicy: Max`는 정책 중 **가장 많이 바꿀 수 있는** 쪽을 고릅니다. `Min`으로 두면 더 보수적인 정책이 적용되고, `Disabled`는 그 방향의 스케일링을 멈춥니다.
- `policies`는 꼭 두 개가 아니어도 됩니다. "15초에 4개씩만"처럼 절대량으로 묶고 싶으면 `Pods` 정책 하나만 두면 됩니다. 트래픽이 급증할 때 4개씩만 늘어나는 게 답답하다면 `Percent`를 함께 두고 `Max`로 둡니다.
- `stabilizationWindowSeconds`는 최대 3600초까지, `periodSeconds`는 최대 1800초까지 지정할 수 있습니다.

### 2.3 Kubernetes v1.37 — 메트릭별 tolerance GA

v1.37(2026-08-26)에서 KEP-4951의 `HPAConfigurableTolerance`가 GA가 됐습니다. v1.33에서 알파로 들어온 기능이라 1.33~1.36 클러스터에서는 피처 게이트를 켜야 했지만, 이제 잠겨서 끄거나 옵트아웃할 수 없습니다(게이트를 명시적으로 적어도 Kubernetes는 무시하고, 오류도 내지 않습니다).

- `spec.behavior.scaleUp.tolerance`와 `scaleDown.tolerance`에 방향별 허용 오차를 지정할 수 있습니다. 타입은 `Quantity`이고 `0.05`는 5%, `0.1`은 10%를 뜻하며 0 이상이어야 합니다.
- 지정하지 않으면 클러스터 전체 기본값 10%(`--horizontal-pod-autoscaler-tolerance`)가 적용됩니다.
- 예를 들어 메모리 목표를 100Mi로 두고 scaleUp tolerance를 5%(0.05)로 정하면, 사용량이 105Mi를 넘을 때만 스케일 업합니다.

용도는 명확합니다. 지연에 민감한 서비스는 `scaleUp.tolerance`를 0.02~0.05로 조여 부하가 오를 때 빠르게 반응하게 하고, `scaleDown.tolerance`는 0.1~0.2로 넓혀 잔물결에 흔들리지 않게 합니다. 메트릭 자체가 시끄러운 워크로드는 양쪽을 넓게 잡아 플래핑을 줄입니다. 다만 허용 오차는 결국 "목표 대비 얼마나 벗어나면 행동할지"이므로, 0으로 두면 미세한 변동에도 매 주기 스케일링이 일어날 수 있습니다.

### 2.4 minReplicas: 0 — HPA만으로 0까지

v1.37에서 `HPAScaleToZero`가 베타로 올라가 기본 활성화됐습니다(v1.16부터 알파). 이제 HPA에 `minReplicas: 0`을 줄 수 있지만 조건이 있습니다.

- **Object 또는 External 메트릭이 최소 하나는 있어야 합니다.** API 서버는 리소스 메트릭(CPU·메모리)만 가진 HPA에 `minReplicas: 0`을 거부합니다. 파드가 0개면 CPU·메모리를 잴 파드도 없기 때문입니다.
- **`ScaledToZero` 상태 조건**으로 HPA가 0으로 줄인 것인지, 운영자가 수동으로 0으로 멈춘 것인지 구분합니다. HPA가 1개 이상에서 0으로 줄이면 `ScaledToZero=True`를 기록하고 이후에도 메트릭을 계속 평가합니다. 다시 올리면 `ScaledToZero=False`(`NotScaledToZero`)로 바뀝니다. `ScaledToZero=True`가 없이 replica가 0이면 수동 일시정지로 보고 HPA가 깨우지 않습니다.
- **HTTP 서비스는 버퍼가 필요합니다.** Kubernetes Service는 Ready 파드가 없을 때 요청을 잠시 쌓아 두지 않으므로, 큐·대기열이 있는 컨슈머나 배치, GPU 작업처럼 "일이 쌓이면 나중에 처리해도 되는" 워크로드가 적합합니다. HTTP API라면 앞단에 큐나 버퍼 계층을 두거나 `minReplicas`를 1 이상으로 유지합니다.
- **콜드 스타트 비용** — 메트릭이 도착한 뒤에야 파드를 띄우고 기동하므로, 1개까지 깨어나는 데 걸리는 시간이 곧 추가 지연입니다. HPA의 기본 `scaleDown` 안정화 5분도 그대로 적용됩니다.

외부 메트릭 HPA의 예시는 다음과 같습니다. Prometheus Adapter 같은 어댑터가 External Metrics API(`external.metrics.k8s.io`)로 `queue_consumer_lag`를 노출한다고 가정합니다.

```yaml
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: queue-worker
  namespace: prod
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: queue-worker
  minReplicas: 0
  maxReplicas: 10
  metrics:
  - type: External
    external:
      metric:
        name: queue_consumer_lag
        selector:
          matchLabels:
            name: worker_tasks
      target:
        type: Value
        value: "30"
```

메트릭이 어댑터를 통해 실제로 보이는지 먼저 확인해야 합니다.

```bash
kubectl get --raw \
  '/apis/external.metrics.k8s.io/v1beta1/namespaces/prod/queue_consumer_lag?labelSelector=name%3Dworker_tasks'
```

이 값이 안 나오면 HPA를 만들어도 0에서 깨어나지 못합니다. 어댑터가 응답하지 않으면 `ScalingActive=False`(`FailedGetExternalMetric` 등)가 되고, 그때는 메트릭 파이프라인을 먼저 복구하거나 수동으로 replica를 올려야 합니다.

### 2.5 플래핑 방지 조합

플래핑은 "늘렸다 줄였다"를 반복하며 비용과 가용성을 둘 다 망치는 현상입니다. 막는 장치는 네 가지이고, 서로 역할이 다릅니다.

1. **`stabilizationWindowSeconds`** — 최근 창 안의 추천 중 어떤 값을 쓸지 결정합니다. 축소 쪽은 창 안의 최댓값을 쓰므로, 잠깐 비었다고 바로 줄지 않습니다.
2. **`tolerance`** — 목표 대비 편차가 허용 범위 안이면 아예 행동하지 않습니다. 1.37부터 방향별로 다르게 줄 수 있습니다.
3. **`policies`** — 한 주기에 바꿀 수 있는 최대량을 제한합니다. 급증에 빠르게 대응하려면 상한을 확인하고, 안정이 우선이면 상한을 조입니다.
4. **측정 자체를 깨끗하게** — `startupProbe`·`readinessProbe`를 제대로 두고, 기동 중 CPU를 많이 쓰는 언어 런타임(JVM 등)의 워밍업을 `cpu-initialization-period`나 Probe로 덮습니다. 사이드카가 있는 파드라면 `type: ContainerResource`로 주 컨테이너만 보는 것도 방법입니다.

반대로 scaleUp에 큰 안정화 윈도를 걸면 부하 급증에 늦게 반응합니다. 기본값 0을 유지하고, 늘린 파드가 Ready가 될 때까지의 시간을 `minReadySeconds`·Probe·`stabilizationWindowSeconds`로 조절하는 편이 낫습니다.

## 3. KEDA v2.21 이벤트 기반 스케일링

### 3.1 KEDA가 HPA 위에 얹는 것

KEDA는 크게 operator와 metrics server(metrics adapter) 두 컴포넌트로 동작합니다. `ScaledObject`를 만들면 KEDA는 그 대상에 대한 HPA 객체(`keda-hpa-<이름>`)를 만들고, 스케일러가 읽은 메트릭을 외부 메트릭 API로 노출합니다. 역할 분담은 다음과 같습니다.

- **0↔1(활성화)** — KEDA가 스케일러의 `IsActive` 결과를 보고 직접 처리합니다. `activationThreshold`를 넘을 때만 0에서 1로 올립니다(기본 0이면 값이 1 이상일 때 활성). 활성화 값은 항상 0보다 커야 하고, 활성화 임계값이 스케일 임계값보다 우선합니다.
- **1↔N(스케일링)** — KEDA가 만든 HPA가 처리합니다. `threshold`가 목표 값이 되고, `advanced.horizontalPodAutoscalerConfig.behavior`로 2장의 `behavior` 필드를 그대로 지정할 수 있습니다.
- **`minReplicaCount`가 1 이상이면** 스케일러는 항상 활성 상태로 간주되어 `activationThreshold`가 무시됩니다. HPA가 전부 처리합니다.

주요 기본값은 `pollingInterval` 30초, `cooldownPeriod` 300초, `minReplicaCount` 0, `maxReplicaCount` 100입니다. `cooldownPeriod`는 마지막으로 활성 상태를 본 뒤 **0으로 내리는** 데까지 기다리는 시간이고, 1↔N은 HPA가 맡습니다. `pollingInterval`은 0개일 때 KEDA가 폴링하는 주기이자, HPA가 메트릭을 다시 요구했을 때 캐시에 없는 값을 KEDA가 읽는 주기입니다. 외부 API 호출이 잦은 스케일러라면 `useCachedMetrics`를 켜는 것이 도움이 되지만, CPU·메모리·cron 스케일러에는 지원되지 않습니다.

안정화 중에는 `autoscaling.keda.sh/paused`, `paused-replicas`, `paused-scale-in`, `paused-scale-out`, `force-activation` 같은 어노테이션으로 스케일링을 잠시 멈추거나 방향을 막을 수 있어, 점검이나 배포 중 실수로 0까지 내려가는 일을 피할 수 있습니다. 여러 스케일러 값을 공식으로 합쳐야 할 때는 `advanced.scalingModifiers.formula`를 씁니다.

### 3.2 ScaledObject vs ScaledJob

| 항목 | `ScaledObject` | `ScaledJob` |
|---|---|---|
| 대상 | Deployment·StatefulSet·`/scale` 서브리소스를 가진 CR | Kubernetes `Job`을 처리할 때마다 생성 |
| 파드 수명 | 오래 유지되는 컨슈머 | Job 하나가 이벤트 하나(또는 일감 하나)를 끝까지 처리하고 종료 |
| 스케일링 방식 | KEDA 0↔1 + HPA 1↔N | 대기열 길이·이벤트 수만큼 Job 생성, 최대 `maxReplicaCount` |
| 적합한 작업 | 지속적인 HTTP·컨슈머 서비스, Kafka 컨슈머 그룹 | 오래 걸리는 일감, 배치·내보내기, 일회성 실행 |
| 주요 설정 | `minReplicaCount`, `maxReplicaCount`, `cooldownPeriod`, `advanced` | `jobTargetRef`, `maxReplicaCount`, `scalingStrategy`, `successfulJobsHistoryLimit`, `failedJobsHistoryLimit` |

`ScaledJob` 예시입니다. 완료·실패 Job 이력은 기본이 각각 100개라 클러스터에 Job 객체가 쌓이지 않도록 줄여 두는 편이 좋습니다.

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledJob
metadata:
  name: report-export
  namespace: prod
spec:
  jobTargetRef:
    backoffLimit: 3
    template:
      spec:
        restartPolicy: Never
        containers:
        - name: export
          image: registry.example.com/report-export:1.4.2
  pollingInterval: 30
  maxReplicaCount: 20
  successfulJobsHistoryLimit: 3
  failedJobsHistoryLimit: 5
  scalingStrategy:
    strategy: accurate
  triggers:
  - type: prometheus
    metadata:
      serverAddress: http://prometheus.monitoring.svc:9090
      query: sum(report_export_queue_depth)
      threshold: "1"
```

`scalingStrategy.strategy`는 `default`, `accurate`, `eager`, `custom` 중 하나입니다. 지금 처리 중인 Job까지 고려해 과하게 띄우지 않으려면 `accurate`가 무난합니다.

### 3.3 Kafka 트리거 — lag로 늘리되 파티션 수를 기억한다

Kafka는 KEDA에서 가장 많이 쓰는 트리거입니다. 핵심 파라미터는 다음과 같습니다.

- `bootstrapServers`, `consumerGroup`, `topic` — 토픽을 생략하면 컨슈머 그룹이 구독한 모든 토픽의 lag 합을 봅니다.
- `lagThreshold` — 전체 파티션 lag 합이 이 값을 넘으면 스케일링을 시작합니다(기본 10).
- `activationLagThreshold` — 0↔1 활성화 기준(기본 0). `lagThreshold`보다 작게 두어, lag이 조금 생기면 먼저 1개를 깨운 뒤 늘리게 하는 게 일반적입니다.
- `offsetResetPolicy` — 새 컨슈머의 초기 위치. 기본 `latest`입니다.
- `allowIdleConsumers` — 기본 `false`. **이 값이 false면 replica 수는 토픽의 파티션 수를 넘지 않습니다.** 파티션보다 많은 컨슈머는 어차피 유휴 상태이기 때문입니다. `topic`을 생략하면 컨슈머 그룹의 전체 토픽 파티션 수 합이 상한이 됩니다.
- `limitToPartitionsWithLag` — `true`면 lag이 0보다 큰 파티션 수를 넘지 않습니다(`topic` 필수, `allowIdleConsumers`와 동시에 못 씀).
- `ensureEvenDistributionOfPartitions` — 파티션을 컨슈머에 고르게 나누도록 replica 수를 맞춥니다.
- `fullMetadata` — 기본 `true`. 큰 클러스터에서 메모리를 줄이려면 `false`로 두고 `topic`을 반드시 지정합니다.
- `partitionLimitation`, `sasl`, `tls`, `version` 등.

```yaml
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: order-consumer
  namespace: prod
spec:
  scaleTargetRef:
    name: order-consumer
  minReplicaCount: 0
  maxReplicaCount: 24
  pollingInterval: 15
  cooldownPeriod: 300
  triggers:
  - type: kafka
    metadata:
      bootstrapServers: kafka.prod.svc:9093
      consumerGroup: order-consumer
      topic: order.events
      lagThreshold: "1000"
      activationLagThreshold: "1"
      offsetResetPolicy: latest
      sasl: scram_sha512
      tls: enable
    authenticationRef:
      name: kafka-auth
---
apiVersion: keda.sh/v1alpha1
kind: TriggerAuthentication
metadata:
  name: kafka-auth
  namespace: prod
spec:
  secretTargetRef:
  - parameter: username
    name: kafka-credentials
    key: username
  - parameter: password
    name: kafka-credentials
    key: password
  - parameter: ca
    name: kafka-credentials
    key: ca
```

한 가지 함정이 있습니다. 컨슈머 그룹이 한 번도 offset을 커밋하지 않았고 `minReplicaCount`가 0이면, lag이 0으로 보여 0까지 줄어든 뒤 토픽을 자동으로 찾지 못해 깨어나지 못할 수 있습니다. 해결은 `minReplicaCount`를 1 이상으로 두거나, `topic`을 명시한 트리거를 하나 더 두는 것입니다. 그리고 `maxReplicaCount`를 파티션 수보다 크게 잡아도 `allowIdleConsumers: true`가 아니면 파티션 수에서 멈춥니다. 이 동작은 6장에서 다시 다룹니다.

### 3.4 Prometheus 트리거 — 쿼리는 단일 벡터여야 한다

Prometheus 트리거는 임의의 PromQL 쿼리 결과 하나로 스케일링합니다. `query`는 **요소가 하나인 벡터 또는 스칼라**를 반환해야 하고, `threshold`가 목표 값, `activationThreshold`가 활성화 기준입니다. `ignoreNullValues` 기본값은 `true`라 결과가 비면 무시하지만, Prometheus 타깃이 사라졌을 때 오류로 드러나게 하려면 `false`로 둡니다. 인증은 `authModes`(`bearer`, `basic`, `tls`, `custom` 등)와 `TriggerAuthentication`으로 붙입니다.

```yaml
apiVersion: keda.sh/v1alpha1
kind: TriggerAuthentication
metadata:
  name: prom-auth
  namespace: prod
spec:
  secretTargetRef:
  - parameter: bearerToken
    name: prom-token
    key: token
---
apiVersion: keda.sh/v1alpha1
kind: ScaledObject
metadata:
  name: invoice-renderer
  namespace: prod
spec:
  scaleTargetRef:
    name: invoice-renderer
  minReplicaCount: 1
  maxReplicaCount: 30
  pollingInterval: 30
  cooldownPeriod: 180
  triggers:
  - type: prometheus
    metadata:
      serverAddress: http://prometheus.monitoring.svc:9090
      query: sum(pending_invoice_jobs{namespace="prod"})
      threshold: "50"
      activationThreshold: "1"
      ignoreNullValues: "false"
      authModes: bearer
    authenticationRef:
      name: prom-auth
```

2026-12-14에 보고된 버그(#8482)도 짚어 둘 만합니다. 2.21.1까지의 Prometheus 스케일러는 샘플 값을 타입 단언 `val.(string)`으로 꺼내는데, 호환 서버가 값을 JSON 숫자로 돌려주면 패닉이 나고 스케일 루프에 복구가 없어 **keda-operator 전체가 종료**됐습니다. 이 수정(#8485, 2.21 브랜치 체리픽 #8494)이 v2.21.2(2026-12-16)에 들어갔으니, Prometheus 트리거를 쓴다면 2.21.2 이상으로 올립니다. 스케일러가 오류 상태일 때를 대비해 `fallback`(`failureThreshold`, `replicas`)을 설정해 두면 메트릭 소스 장애 중에도 최소한의 용량을 유지할 수 있습니다(CPU·메모리 트리거 제외, `ScaledObject`만 지원).

### 3.5 TriggerAuthentication vs ClusterTriggerAuthentication

- `TriggerAuthentication`은 `ScaledObject`와 **같은 네임스페이스**에 있어야 합니다. 시크릿·Pod Identity·Vault 등 인증 정보를 스케일링 리소스에서 분리하고, 필요하면 다른 팀이 관리하게 할 수 있습니다.
- `ClusterTriggerAuthentication`은 클러스터 범위 리소스로, 여러 네임스페이스의 `ScaledObject`가 공유합니다. `authenticationRef`에 `kind: ClusterTriggerAuthentication`을 지정합니다.

2.21.2에서 이 구분이 동작에 영향을 줍니다. 멀티테넌트 하드닝 옵션 `KEDA_RESTRICT_SECRET_ACCESS=true`(Helm `permissions.operator.restrict.secret`)를 켠 클러스터에서는 이제 Secret이 **`ClusterTriggerAuthentication` 또는 KEDA 네임스페이스에 있는 `TriggerAuthentication`**에 대해서만 조회됩니다. 다른 네임스페이스의 `TriggerAuthentication`이 Secret을 참조하면 동작하지 않으므로, 그런 설정은 `ClusterTriggerAuthentication`으로 옮겨야 합니다. 이 옵션을 켜지 않은 클러스터는 영향이 없습니다.

### 3.6 2.21.0~2.21.2 보안 수정 — 꼭 올려야 하는 이유

KEDA는 테넌트가 만든 CRD(`ScaledObject`, `TriggerAuthentication`)를 operator가 읽어 처리합니다. 그래서 보안 권고는 대부분 "ScaledObject를 만들 수 있는 사용자가 operator 권한을 이용할 수 있는가"라는 형태입니다. 최근 패치는 다음 네 가지를 고칩니다.

| 버전 | 권고 | 내용 | 업그레이드 시 달라지는 점 |
|---|---|---|---|
| 2.21.0 | CVE-2026-77524 (GHSA-637c-6jxx-4rwm, Critical) | 네임스페이스 관리자가 `TriggerAuthentication`으로 operator의 ServiceAccount 토큰(클러스터 전역 Secret 읽기 권한)을 공격자 URL로 보내게 할 수 있었음 | `operator.serviceAccountTokens.mode: enforce-audience`가 기본. Vault Kubernetes 인증과 `boundServiceAccountToken`을 쓰는 모든 인증(Metrics API·Prometheus·Loki·Datadog Cluster Agent 등)에 audience 매핑이 필요 |
| 2.21.2 | GHSA-g2j2-cwr8-7p65 (High) | MySQL 스케일러의 `connectionString`에 `allowAllFiles=true`가 있으면 operator 파드의 임의 파일을 읽을 수 있었음(1.2.0~2.21.1 영향) | `allowAllFiles=true`를 포함한 연결 문자열은 거부됨(`connectionString must not set 'allowAllFiles'`). 끄는 옵션은 없음 |
| 2.21.2 | GHSA-cq2x-jhr2-mfr4 (High) | `KEDA_RESTRICT_SECRET_ACCESS=true`에서 다른 네임스페이스의 `TriggerAuthentication`이 KEDA 네임스페이스 Secret을 읽을 수 있었음(2.13.0~2.21.1) | 위 3.5절의 동작 변경 |
| 2.21.2 | GHSA-3873-j865-m24m (Moderate) | operator와 metrics server 사이 gRPC mTLS가 시스템 CA 저장소의 어떤 CA가 발급한 인증서도 신뢰함(2.10.0~2.21.1) | `ca.crt`에 `tls.crt` 발급 CA가 포함돼야 함. `KEDA_SERVICE_TRUST_SYSTEM_CA_POOL=true`를 양쪽 컴포넌트에 두면 예전 동작으로 되돌릴 수 있지만 권장하지 않음 |

2.21.0에서 함께 바뀐 것도 있습니다. Temporal 스케일러의 폐기된 `buildId`, `selectAllActive`, `selectUnversioned` 설정이 제거되어 이를 포함한 `ScaledObject`·`ScaledJob`은 메타데이터 파싱에 실패합니다(버전 워커는 `workerDeploymentName`·`workerDeploymentBuildId`로, 비버전 워커는 해당 설정 삭제). Azure Pipelines 스케일러는 할당된 미완료 Job을 기본으로 포함하고(`scaleOnInFlight: true`), Liiklus 스케일러는 유지보수 중단으로 폐기 예고됐습니다.

CVE-2026-77524의 마이그레이션은 Helm 값으로 정리됩니다. `enforce-audience` 모드에서는 `permissions.operator.restrict.serviceAccountTokenCreationRoles`에 `name`·`namespace`·`audience`를 갖춘 항목을 넣어 정확한 ServiceAccount에만 토큰 발급을 허용하고, `audience`는 Kubernetes API 서버가 받아들이지 않는 값(예: `vault`, `metrics-api`)으로 고릅니다. 토큰 수신자 쪽도 그 audience를 받아들이도록 설정해야 합니다. `TriggerAuthentication`/`ClusterTriggerAuthentication`이 audience를 직접 고를 수는 없습니다. 또 하나, 클러스터가 멀티테넌트라면 `ScaledObject`·`ScaledJob`·`TriggerAuthentication`을 만들 수 있는 RBAC을 신뢰하는 사용자로 좁히는 것이 이런 권고들의 공통 전제 조건입니다.

## 4. Karpenter v1.15 노드 프로비저닝과 Disruption

### 4.1 NodePool과 NodeClass

Karpenter는 `karpenter.sh/v1`의 `NodePool`과 클라우드 사업자별 NodeClass(예: AWS의 `karpenter.k8s.aws/v1` `EC2NodeClass`)로 설정합니다. `v1beta1` API는 Karpenter 1.1.0부터 제거됐으므로 업그레이드 전에 마이그레이션이 필요합니다. NodePool이 노드의 템플릿(요구사항·taint·수명)과 정책(한도·disruption)을 정하고, NodeClass가 서브넷·보안 그룹·AMI·IAM 역할 같은 실제 인프라 세부를 정합니다.

```yaml
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: general
spec:
  template:
    spec:
      nodeClassRef:
        group: karpenter.k8s.aws
        kind: EC2NodeClass
        name: general
      requirements:
      - key: karpenter.k8s.aws/instance-category
        operator: In
        values: ["c", "m", "r"]
      - key: karpenter.k8s.aws/instance-generation
        operator: Gte
        values: ["6"]
      - key: kubernetes.io/arch
        operator: In
        values: ["arm64", "amd64"]
      - key: karpenter.sh/capacity-type
        operator: In
        values: ["spot", "on-demand"]
      - key: topology.kubernetes.io/zone
        operator: In
        values: ["ap-northeast-2a", "ap-northeast-2b", "ap-northeast-2c"]
      expireAfter: 720h
      terminationGracePeriod: 2h
  limits:
    cpu: "200"
    memory: 800Gi
  disruption:
    consolidationPolicy: Balanced
    consolidateAfter: 1m
    budgets:
    - nodes: "10%"
    - nodes: "0"
      schedule: "0 0 * * mon-fri"
      duration: 9h
      reasons: ["Underutilized"]
---
apiVersion: karpenter.k8s.aws/v1
kind: EC2NodeClass
metadata:
  name: general
spec:
  role: KarpenterNodeRole-prod
  amiSelectorTerms:
  - alias: al2023@latest
  subnetSelectorTerms:
  - tags:
      karpenter.sh/discovery: prod
  securityGroupSelectorTerms:
  - tags:
      karpenter.sh/discovery: prod
  kubelet:
    kubeReserved:
      cpu: 200m
      memory: 100Mi
    systemReserved:
      cpu: 100m
      memory: 100Mi
```

- `requirements`는 인스턴스 계열·세대·아키텍처·용량 타입·AZ를 제한합니다. `minValues`(알파)를 쓰면 스케줄러가 여러 인스턴스 계열을 고려하도록 최소 개수를 강제할 수 있습니다.
- `limits`는 NodePool 전체의 상한(cpu·memory·nodes)입니다. 여기에 걸리면 Karpenter는 새 노드를 만들지 않습니다.
- `expireAfter` 기본값은 `720h`(30일)이고 `Never`로 끌 수 있습니다. `terminationGracePeriod`는 드레인에 허용되는 최대 시간으로, 기존 노드의 값을 바꾸면 NodeClaim 드리프트가 일어납니다.
- `weight`(높을수록 우선), `replicas`(고정 노드 수를 유지하는 정적 NodePool), `startupTaints`(초기화용 taint) 등도 있습니다.
- EC2NodeClass에서는 `subnetSelectorTerms`와 `securityGroupSelectorTerms`가 필수이고, `role` 또는 `instanceProfile` 중 하나가 노드 IAM 자격 증명으로 필요합니다. `amiSelectorTerms`의 `alias: al2023@latest`처럼 alias 항목은 다른 term과 섞을 수 없습니다. NodeClass가 `Ready`가 아니면 조건(`ValidationSucceeded` 등)을 확인하기 전까지 노드는 하나도 뜨지 않습니다.

### 4.2 통합(Consolidation) 정책 세 가지

같은 `consolidationPolicy` 값이라도 비용 절감과 파드 중단 사이의 태도가 다릅니다.

| 정책 | 고려하는 노드 | 언제 고르나 |
|---|---|---|
| `WhenEmpty` | disruption 비용이 0인 파드(DaemonSet, 사용자 오버라이드, cheap으로 표시한 파드)만 남은 "빈" 노드 | 가장 보수적. 파드를 축출하지 않고 빈 노드만 정리 |
| `Balanced` | 비용 절감이 실행 중 파드의 중단 비용보다 큰 노드 | `WhenEmptyOrUnderutilized`의 절감 대부분을 얻되, 한계적인 통합으로 인한 churn을 줄이고 싶을 때 |
| `WhenEmptyOrUnderutilized` (기본) | 비용을 줄일 수 있는 모든 노드 | 최저 비용을 원하고 그에 따른 파드 중단을 감수할 때 |

`Balanced`는 각 통합 동작을 점수로 매깁니다.

`score = (savings / nodepool_total_cost) / (disruption_cost / nodepool_total_disruption_cost)`

동작은 `score >= 1/k`일 때 승인되고, 기본 `k = 2`라 임계값은 0.5입니다. 파드마다 기본 disruption 비용이 1.0 붙고, `pod.spec.priority`가 높거나 disruption 비용 어노테이션이 붙은 파드는 가중치가 커져 그 노드가 통합 대상에서 밀려납니다. Karpenter v1.15에서는 `karpenter.sh/disruption-cost` 어노테이션으로 이를 조정하고, 기존 `controller.kubernetes.io/pod-deletion-cost`는 폐기 예고됐습니다(알파인 `PodDeletionCostManagement` 게이트가 꺼져 있을 때만 폴백). 승인된 동작은 Node·NodeClaim(단일 노드) 또는 NodePool(다중 노드)에 `ConsolidationApproved` 이벤트를 남기고, `karpenter_consolidation_score`·`karpenter_consolidation_moves_total` 메트릭과 디버그 로그로 점수를 확인할 수 있습니다.

여기서 흔히 잘못 알려진 것이 하나 있습니다. `Balanced`는 **v1.15에서 처음 생긴 것이 아니라 v1.14.0**(2026-07-11, #2962)에서 도입됐고, v1.15에서도 그대로 제공됩니다. v1.15.3(2026-12-15)은 통합 후보 정렬 순서를 disruption cost 기준으로 되돌린 수정(#3459 백포트)을 담은 패치입니다.

`consolidateAfter`는 파드가 추가·삭제된 뒤 그 노드를 통합 후보로 보기까지 기다리는 시간입니다. 기본값은 `0s`이고 `Never`로 통합을 끌 수 있습니다(1.14부터는 목적지 노드에도 적용). 너무 짧으면 출렁이는 워크로드를 바로 합치려 들어 churn이 커지므로, `Balanced`와 함께 1~5분 정도를 두는 편이 안정적입니다.

v1.15에서 주목할 변화도 있습니다. Node Auto Repair가 예전의 강제 삭제 방식에서 **자발적 disruption 방법**으로 바뀌어 Disruption Budget의 `Unhealthy` 사유로 제한되며, 20% 임계값을 넘으면 해당 NodePool의 복구를 멈춥니다(v1.1.0 알파, `NodeRepair` 게이트). 재부팅(`RebootForRepair` AWS 게이트, 알파)과 용량 제약 NodePool을 위한 terminate-first 드리프트·복구(`TerminateFirstDrift`, `TerminateFirstRepair` 게이트)도 알파로 추가됐습니다.

### 4.3 Disruption Budgets 계산식

`disruption.budgets`를 생략하면 Karpenter는 `nodes: 10%` 예산 하나를 기본으로 둡니다. 예산은 Drift·Consolidation·Node Auto Repair 같은 자발적 disruption에만 적용되고, **강제 방식인 만료(Expiration)와 중단(Interruption)은 막지 못합니다.**

- `reasons`에는 `Drifted`, `Underutilized`, `Empty`, `Unhealthy` 중 원하는 것을 적습니다. 비워 두면 모든 사유에 적용됩니다. 같은 사유에 적용되는 예산이 여러 개면 **가장 작은 값**이 쓰입니다.
- 노드 수 기준은 "초기화가 끝난 노드"에서 Karpenter가 지금 삭제·재부팅 중인 노드와 NotReady 노드를 뺀 값입니다(초기화 중이거나 이미 종료 중인 인스턴스는 아예 세지 않음).
- 비율 예산의 공식은 `allowed_disruptions = roundup(total × percentage) - total_deleting - total_notready`입니다. `Unhealthy` 사유만은 복구 대상인 NotReady 노드를 빼지 않습니다(`- total_notready` 생략).
- 예를 들어 노드 10개, 그중 2개가 NotReady이고 `10%` 예산이면 복구는 `roundup(10 × 0.1) - 0 = 1`개까지 허용되고, 다른 사유의 disruption은 없습니다. 올림(roundup)이라 노드가 있는 NodePool에서는 0이 아닌 비율이면 최소 1개는 허용됩니다.
- `schedule`은 UTC 기준 cron(타임존 미지원, `@daily` 같은 매크로 지원)이고, `duration`은 `10h5m`처럼 분·시간을 합쳐 쓸 수 있습니다. 둘은 함께 지정해야 합니다.

### 4.4 Graceful Shutdown과 PDB

Karpenter는 노드와 NodeClaim에 finalizer를 걸어 두고, 삭제가 요청되면 Termination Controller가 다음 순서로 정리합니다.

1. `karpenter.sh/disrupted:NoSchedule` taint를 붙여 새 파드가 스케줄되지 않게 합니다.
2. Kubernetes Eviction API로 파드를 축출합니다. 이때 **PDB를 존중**하고, 정적 파드·taint를 tolerate하는 파드·성공/실패 파드는 건너뜁니다. 노드가 완전히 드레인될 때까지 기다립니다.
3. 드레인 가능한 파드들의 `VolumeAttachment`가 지워졌는지 확인합니다.
4. 클라우드에서 NodeClaim을 종료합니다.
5. 노드 finalizer를 제거해 노드 객체를 삭제합니다.

`terminationGracePeriod`(NodePool `spec.template.spec`)를 설정하면 드레인 시작 후 그 시간이 지나면 남은 파드를 강제 삭제하고 인스턴스를 종료합니다. 이 값이 있으면 PDB나 `karpenter.sh/do-not-disrupt` 어노테이션으로 막힌 파드가 있어도 Drift는 노드를 드리프트시킬 수 있고, 종료 시각에 맞춰 파드를 미리 삭제합니다. 반대로 파드의 `terminationGracePeriodSeconds`가 노드의 값보다 크면 노드 쪽에 맞춰 더 일찍 삭제될 수 있습니다. 종료 예산을 다룰 때는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)의 예산 계산을 그대로 노드 계층에 옮겨 적용하면 됩니다.

PDB가 너무 빡빡하면 통합이 막힙니다. 예를 들어 `minAvailable: 100%`이거나 `maxUnavailable: 0`, 또는 replica 1개에 PDB가 걸려 있으면 파드를 축출할 수 없습니다. Karpenter는 통합이 막힌 노드에 `Unconsolidatable` 이벤트를 남깁니다(`pdb default/inflate-pdb prevents pod evictions`, `can't replace with a lower-priced node` 등). 이 이벤트가 보이면 PDB 설정을 의심해야 합니다. 반대로 통합이 자주 일어나 애플리케이션 오류가 난다면 `karpenter.sh/do-not-disrupt` 어노테이션이나 `consolidateAfter` 조정을 고려합니다. 선호 안티 어피니티·토폴로지 스프레드도 통합을 제한할 수 있습니다.

### 4.5 Disruption 방법 한눈에 보기

| 방법 | 트리거 | 예산 사유 | 성격 |
|---|---|---|---|
| Consolidation | 통합 정책 | `Underutilized`, `Empty` | 자발적(예산·PDB 준수) |
| Drift | NodePool·NodeClass 변경 | `Drifted` | 자발적. `weight`·`limits`·`disruption.*` 같은 행동 필드는 드리프트 원인이 아님 |
| Node Auto Repair | 노드 상태 조건(예: Ready=False 30분) | `Unhealthy` | 자발적(v1.15, 20% 차단기) |
| Expiration | `expireAfter`(기본 720h) | 적용 안 됨 | 강제. 즉시 드레인 시작 |
| Interruption | 스팟 중단 예고, 유지보수 이벤트 | 적용 안 됨 | 강제에 가까움. 미리 드레인·대체 노드 준비 |

### 4.6 Disruption 결정 흐름

```mermaid
flowchart TD
  A["Disruption 신호 (Drift·Consolidation·Repair)"] --> B["후보 노드 선별 (축출 불가 파드 확인)"]
  B --> C{"NodePool Disruption Budget 여유 있음?"}
  C -->|"아니오"| W["DisruptionBlocked·대기"]
  C -->|"예"| D["스케줄링 시뮬레이션·대체 노드 미리 기동"]
  D --> E["karpenter.sh/disrupted:NoSchedule<br/>taint"]
  E --> F["Eviction API로 파드 축출 (PDB 준수)"]
  F --> G["볼륨 연결 정리 후 NodeClaim 종료"]
  G --> H["노드 삭제·finalizer 제거"]
```

## 5. VPA v1.8과 In-Place Resize

### 5.1 VPA의 구성과 추천

VPA는 CSR이 아니라 CRD(`autoscaling.k8s.io/v1`)로 설치하는 컴포넌트이고, 세 부분으로 나뉩니다.

- **recommender** — 과거 사용량과 OOM 이벤트를 분석해 target, lower bound, upper bound 세 가지 추천을 `.status.recommendation`에 기록합니다.
- **updater** — 현재 파드의 requests와 추천이 크게 다르면 `updateMode`에 따라 파드를 축출하거나 제자리에서 바꿉니다.
- **admission controller** — 새 파드가 만들어질 때 추천의 target 값을 requests로 채워 넣는 뮤테이팅 웹훅입니다.

Metrics Server(`metrics.k8s.io`)가 필요하고, PDB를 존중합니다. v1.8.x는 Kubernetes 1.36~1.38을 지원합니다. v1.8.1(2026-10-21)은 InPlace에서 며칠 전 `lastState` OOM을 새 OOM으로 오인하던 버그(#10385)와 DaemonSet replica 수를 `DesiredNumberScheduled`로 보도록 고친 것(#10373)을 수정했고, v1.8.0(2026-09-23)은 admission 요청 크기를 5MB로 제한해 413을 돌려주는 보호(#9690), `controlledResources` 값 검증(#9951), 체크포인트 로딩 수정(#10045)을 넣었습니다.

### 5.2 다섯 가지 updateMode (+ 폐기된 Auto)

| 모드 | 추천을 적용하는 시점 | 파드 중단 | 특징 |
|---|---|---|---|
| `Off` | 적용 안 함 | 없음 | 추천만 `.status`에 기록. 수동 반영·드라이런용 |
| `Initial` | 파드 생성 시에만 | 없음 | 실행 중 파드는 바꾸지 않음 |
| `Recreate` (기본값) | 파드를 축출·재생성 | 있음 | PDB 존중. 가장 오래된 방식 |
| `InPlaceOrRecreate` | 제자리 업데이트 우선, 불가 시 축출 | 제자리 우선 | VPA 1.6.0 GA. K8s 1.33+ `InPlacePodVerticalScaling` 필요 |
| `InPlace` | 제자리 업데이트만 시도 | 없음(축출 안 함) | VPA 1.7.0 알파. VPA `InPlace` 피처 게이트 필요 |
| `Auto` (폐기) | — | 있음 | VPA 1.4.0부터 폐기, 현재는 `Recreate` 별칭 |

주의할 점이 있습니다. API 문서와 `types.go`상 `updateMode`를 생략했을 때의 기본값은 **`Recreate`**입니다("The default is 'Recreate'"). 추천만 받아 보고 싶다면 `updateMode: Off`를 반드시 명시해야 합니다. 그냥 `VerticalPodAutoscaler` 객체만 만들면 updater가 파드를 축출할 수 있습니다.

### 5.3 In-Place 업데이트와 재생성 폴백

`InPlaceOrRecreate`는 컨테이너 리소스를 제자리에서 바꾸는 기능을 먼저 시도하고, 안 되면 축출로 폴백합니다. 업데이트를 시도하는 조건은 다음과 같습니다.

- 컨테이너 requests가 추천의 하한·상한 밖에 있을 때
- 빠른 OOM이 발생했을 때
- 12시간 넘게 실행 중인 파드에서 추천이 10% 넘게 달라졌을 때

폴백 조건은 명시돼 있습니다. 제자리 업데이트가 불가능하고(노드 자원 부족 등), 업데이트가 5분 넘게 지연되고, 진행 중인 업데이트가 1시간을 넘기고, QoS 클래스가 바뀌게 되거나, `resizePolicy: PreferNoRestart`인 컨테이너의 메모리 limit을 낮춰야 하는 경우입니다. 그 외의 제약도 있습니다.

- 파드 안의 **모든 컨테이너가 함께** 바뀝니다(부분 업데이트 없음).
- 제자리 업데이트는 파드의 QoS 클래스를 바꾸게 되면 실패합니다.
- 기본적으로 PDB(축출 여유, 최소 replica)를 제자리 업데이트에도 확인합니다. 모든 컨테이너가 CPU·메모리 모두 `NotRequired`이거나 resizePolicy가 없어 재시작이 필요 없는 경우에만 `--in-place-skip-disruption-budget`(기본 `false`)으로 건너뛸 수 있습니다.
- `InPlace` 모드(알파)는 축출을 절대 하지 않고, 불가능한 업데이트를 기록해 두었다가 추천이 더 낮아졌을 때만 다시 시도합니다. 이 기록은 메모리에 있어 updater가 재시작되면 한 번은 다시 시도합니다.
- 모니터링 지표는 `vpa_updater_in_place_updated_pods_total`, `vpa_updater_failed_in_place_update_attempts_total` 등이 있습니다.

기반이 되는 Kubernetes의 In-Place Pod Resize는 1.35에서 GA가 됐고(파드 수준 리소스·in-place는 1.36 베타), VPA 1.8은 최소 1.33+ 클러스터에서 이 피처 게이트를 전제로 합니다. 제자리 업데이트 중에는 파드가 `PodResizePending`(Infeasible/Deferred) 상태를 거칠 수 있으니, `kubectl get pod`의 조건과 이벤트를 함께 보는 습관이 필요합니다.

### 5.4 VPA 설정 예시

```yaml
apiVersion: autoscaling.k8s.io/v1
kind: VerticalPodAutoscaler
metadata:
  name: order-api-vpa
  namespace: prod
spec:
  targetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: order-api
  updatePolicy:
    updateMode: InPlaceOrRecreate
  resourcePolicy:
    containerPolicies:
    - containerName: "*"
      controlledResources: ["memory"]
      controlledValues: RequestsAndLimits
      minAllowed:
        memory: 256Mi
      maxAllowed:
        memory: 2Gi
```

- `controlledResources`를 생략하면 CPU·메모리를 둘 다 관리합니다. `["memory"]`처럼 일부만 관리하게 할 수 있고, v1.8.0부터 잘못된 값이 들어오면 경고가 납니다.
- `controlledValues`는 `RequestsAndLimits`(기본, 원래 request:limit 비율을 유지) 또는 `RequestsOnly`(requests만 조정)입니다.
- `minAllowed`·`maxAllowed`로 추천 범위를 묶습니다. VPA 추천이 가장 큰 노드의 allocatable을 넘으면 파드가 Pending이 되므로, 상한을 현실적으로 잡고 Karpenter NodePool의 인스턴스 제한과 함께 봅니다. 클러스터 전체 상한은 recommender의 `--container-recommendation-max-allowed-cpu`·`--container-recommendation-max-allowed-memory` 플래그로도 걸 수 있습니다.
- 특정 컨테이너만 빼려면 `containerPolicies`에 그 컨테이너와 `mode: "Off"`를 둡니다.

### 5.5 HPA와 VPA 충돌 — 같은 리소스 메트릭에 동시에 걸지 않는다

VPA 공식 문서의 알려진 제한은 명확합니다. **VPA는 같은 리소스 메트릭(CPU 또는 메모리)에 HPA와 함께 쓰면 안 됩니다.** 다만 서로 다른 리소스 메트릭(VPA는 메모리, HPA는 CPU)이나 HPA가 커스텀·외부 메트릭을 쓰는 경우에는 함께 쓸 수 있습니다.

이유는 계산식에 있습니다. HPA의 utilization은 `usage / request`입니다. VPA가 CPU request를 올리면 같은 사용량이라도 utilization이 내려가 HPA가 축소를 결정하고, 축소로 파드당 사용량이 다시 오르면 HPA가 증설합니다. VPA는 분모를, HPA는 분자를 움직이면서 같은 CPU를 두고 서로 추격합니다.

```mermaid
sequenceDiagram
  participant M as 메트릭 서버
  participant H as HPA
  participant V as VPA
  participant P as 파드
  P->>M: CPU 사용량 보고
  M->>H: 평균 utilization 65% (목표 60%)
  H->>P: replicas 증가
  V->>P: CPU request 상향 (제자리 또는 재생성)
  P->>M: 같은 사용량, request 증가
  M->>H: utilization 40%로 하락
  H->>P: replicas 축소
  Note over H,V: request는 분모, 사용량은 분자라 같은 CPU를 두고 서로 밀어냄
```

현실적인 조합은 세 가지입니다.

| 패턴 | VPA | HPA | 사용 시점 |
|---|---|---|---|
| A. 추천만 받기 | `updateMode: Off` | CPU utilization | 처음 도입할 때, 분기별 right-sizing. 추천을 보고 수동으로 requests를 고침 |
| B. 리소스 분리 | `controlledResources: ["memory"]`, `InPlaceOrRecreate` 권장 | CPU utilization | 메모리 사용이 들쭉날쭉한 API 서비스 |
| C. 축 분리 | CPU·메모리 | KEDA·커스텀·외부 메트릭(큐 길이, RPS) | 이벤트 기반·대기열 컨슈머 |

- **패턴 B**는 VPA가 메모리만 조정하므로 HPA의 CPU utilization 분모(CPU request)를 건드리지 않습니다. 다만 `Recreate` 모드면 메모리 추천이 바뀔 때마다 파드가 재생성되므로, `InPlaceOrRecreate`로 재시작 없이 바꾸는 편이 낫습니다.
- **패턴 C**는 HPA의 목표가 CPU·메모리 비율과 무관하므로 VPA가 CPU·메모리를 둘 다 관리해도 충돌하지 않습니다.
- HPA를 `averageUtilization` 대신 평균 사용량(`averageValue`)으로 두면 request 변화에 덜 민감해지지만, request가 목표 사용량보다 낮아진 경우 스로틀링으로 증설 신호가 늦어질 수 있다는 지적이 이슈 트래커에 있습니다. 공식 문서가 권하는 방향은 어디까지나 메트릭 분리입니다.
- 패턴 B·C 모두에서 VPA와 HPA가 같은 Deployment를 가리키는지, `kubectl describe vpa`·`hpa`의 이벤트에 `FailedGetResourceMetric`이 없는지 주기적으로 확인합니다.

## 6. 실무 트러블슈팅과 체크리스트

### 6.1 파드가 Pending인데 노드가 늘지 않는다

HPA가 replica를 늘렸는데 파드가 `Pending`에 머물고 노드가 생기지 않으면 Karpenter 쪽을 봅니다.

1. **NodePool 요구사항과 파드 요구사항이 겹치는가** — 파드의 `nodeSelector`·affinity·toleration이 NodePool의 `requirements`·taint와 맞지 않으면 Karpenter는 그 NodePool로 노드를 만들지 않습니다. `kubectl get nodepool`의 상태와 `kubectl describe pod` 이벤트를 봅니다.
2. **`limits`(cpu·memory·nodes)에 걸렸는가** — NodePool 상태의 `nodes`와 `resources`를 확인합니다.
3. **NodeClass가 Ready인가** — 서브넷·보안 그룹·AMI 셀렉터가 비었거나 검증에 실패하면 노드는 하나도 뜨지 않습니다. `kubectl get ec2nodeclass <이름> -o jsonpath='{.status.conditions}'`로 `SubnetsReady`·`SecurityGroupsReady`·`AMIsReady`·`ValidationSucceeded`를 봅니다.
4. **인스턴스 가용성** — 스팟 용량 부족·인스턴스 타입 제한이면 `karpenter` 로그와 NodeClaim 이벤트에 `InsufficientCapacity` 계열 메시지가 남습니다. `kubectl get nodeclaims`로 어떤 NodeClaim이 실패했는지 봅니다.
5. **요청 자체가 너무 큰가** — 파드 하나의 CPU·메모리 요청이 NodePool이 허용하는 가장 큰 인스턴스의 allocatable을 넘으면 영원히 Pending입니다. VPA의 `maxAllowed`나 requests를 줄입니다.

### 6.2 Kafka 컨슈머가 파티션 수에서 멈춘다

KEDA Kafka 트리거는 기본적으로 replica 수를 토픽 파티션 수(토픽을 생략하면 컨슈머 그룹 전체 토픽의 파티션 수 합)로 제한합니다. 파티션보다 많은 컨슈머는 유휴 상태가 되기 때문입니다. lag이 쌓여도 파드가 파티션 수를 넘지 않으면 다음을 확인합니다.

- `allowIdleConsumers: true`를 켜면 파티션 수를 넘을 수 있지만, 유휴 컨슈머가 늘어나므로 처리량이 아니라 다른 이유(예: 각 파드의 처리 한도)로 늘려야 할 때만 씁니다.
- `limitToPartitionsWithLag: true`는 lag이 0보다 큰 파티션 수를 상한으로 삼아 불필요한 증설을 막습니다.
- 정말 처리량이 모자라면 토픽 파티션을 늘립니다. 다만 같은 키를 쓰는 메시지의 순서가 파티션 증가 시점을 기준으로 갈라질 수 있으므로, [Kafka 컨슈머 재시도와 DLQ 실무 설계](/posts/kafka-consumer-retry-dlq-design/)의 파티션·키 설계와 함께 판단합니다.
- `ensureEvenDistributionOfPartitions: true`로 파티션이 고르게 나뉘게 하고, 큰 클러스터에서는 `fullMetadata: false`로 메타데이터 비용을 줄입니다.

### 6.3 메모리 기반 스케일링에 대한 오해

HPA 메트릭으로 메모리를 쓰면 "파드를 늘리면 메모리 사용량도 나뉠 것"이라고 기대하기 쉽습니다. 하지만 많은 워크로드(커널·JVM 힙·커넥션 풀·캐시)는 파드를 늘려도 파드당 메모리가 잘 줄지 않고, GC나 축출이 일어나기 전까지는 상한 근처에 머뭅니다. 그 결과 메모리 HPA는 한 방향으로만 늘고 잘 줄지 않아 maxReplicas에 붙기 쉽습니다.

- 메모리는 VPA(패턴 A·B)나 requests 조정의 영역으로 두고, HPA는 CPU·RPS·큐 길이 같은 "부하에 따라 변하는" 메트릭을 쓰는 편이 안전합니다.
- 꼭 메모리 HPA를 써야 하면 `scaleDown.stabilizationWindowSeconds`와 `tolerance`를 넉넉히 잡고, 새 파드가 캐시를 채우느라 처음에는 메모리를 적게 쓰는 워밍업을 고려합니다.
- 컨테이너별 메모리 limit이 requests보다 크게 잡혀 있으면 utilization이 낮게 보여도 실제로는 한 파드가 메모리를 더 쓰고 있을 수 있습니다.

### 6.4 PDB가 Consolidation을 막는다

`kubectl describe node`에 `Unconsolidatable` 이벤트가 `pdb ... prevents pod evictions`로 보이면 PDB가 원인입니다.

- `minAvailable: 100%`, `maxUnavailable: 0`, replica 1개에 PDB — 파드를 하나도 축출할 수 없습니다. `maxUnavailable: 1`이나 `minAvailable: replicas - 1`처럼 최소 1개는 내보낼 수 있게 합니다.
- `karpenter.sh/do-not-disrupt` 어노테이션이 붙은 파드는 통합·드리프트가 건너뜁니다. 꼭 필요한 파드에만 붙이고, 언제 해제할지도 정합니다.
- 선호 안티 어피니티·토폴로지 스프레드 때문에 Karpenter가 모은 파드를 다른 노드에 다시 배치하지 못하는 경우도 있습니다.
- 통합을 아예 끄거나 Drift만 허용하려면 `consolidationPolicy: WhenEmpty`, `consolidateAfter: Never`, 또는 사유별 예산으로 `Underutilized: 0`을 둡니다.
- Karpenter의 예산(`disruption.budgets`)과 PDB는 **둘 다** 통과해야 파드가 옮겨집니다. 한쪽만 넉넉하게 잡아도 소용없습니다.

### 6.5 CPU 스로틀링과 request 미설정

- **requests가 없으면 HPA가 멈춘다.** CPU utilization 메트릭은 requests 기준이라, requests가 없는 파드는 utilization이 미정의가 되고 HPA는 동작하지 않습니다. limit만 있고 request가 없는 컨테이너는 admission에서 request가 limit으로 채워질 수 있으니, 의도한 request를 명시합니다.
- **limit이 낮으면 utilization이 낮아도 스로틀링이 난다.** utilization은 request 대비 사용량입니다. request=limit으로 촘촘히 잡아 두고 버스트가 들어오면 HPA가 목표(예: 60%)에 닿기 전에도 CFS 쿼터에 걸려 지연이 늘 수 있습니다. `cpu.stat`의 `nr_throttled`·`throttled_usec`나 `container_cpu_cfs_throttled_periods_total`을 함께 봅니다.
- **request가 너무 낮으면 일찍 늘고, 너무 높으면 늦게 는다.** request를 실제 사용량보다 훨씬 낮게 잡으면 utilization이 항상 높게 보여 HPA가 과하게 늘리고, 반대로 높게 잡으면 부하가 몰려도 utilization이 목표에 못 미쳐 늘지 않습니다. 최소 며칠의 사용량 분포로 목표 utilization과 request를 함께 조정합니다. 자세한 내용은 [쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/)의 스로틀링·QoS 부분을 참고합니다.

### 6.6 진단 흐름

```mermaid
flowchart TD
  A["스케일링이 기대와 다르다"] --> B{"파드가 Pending인가?"}
  B -->|"예"| C["NodePool limits·requirements·NodeClass 상태 확인"]
  B -->|"아니오"| D{"HPA 이벤트에 unknown·FailedGetResourceMetric인가?"}
  D -->|"예"| E["requests 누락·메트릭 서버·어댑터 확인"]
  D -->|"아니오"| F{"CPU 스로틀링이 높은가?"}
  F -->|"예"| G["limit과 request 비율·CFS 쿼터 확인"]
  F -->|"아니오"| H{"Kafka 컨슈머가 파티션 수에서 멈췄는가?"}
  H -->|"예"| I["파티션 수·allowIdleConsumers 확인"]
  H -->|"아니오"| J["VPA·PDB·stabilizationWindow·tolerance 확인"]
```

### 6.7 체크리스트

**HPA**

- 모든 컨테이너에 requests가 설정돼 있고, 목표 utilization이 실측 부하의 50~70% 수준에 놓여 있는가
- `behavior`의 `stabilizationWindowSeconds`·`policies`·`tolerance`를 명시했는가(기본값을 알고 쓰는가)
- 기동이 느린 앱은 `startupProbe`·`readinessProbe`로 기동 구간을 덮었는가
- 사이드카가 있으면 `ContainerResource` 메트릭으로 주 컨테이너만 보는가
- 같은 CPU·메모리 메트릭에 VPA를 함께 걸지 않았는가

**KEDA**

- `minReplicaCount: 0`을 쓸 만큼 콜드 스타트가 허용되는 워크로드인가(HTTP는 버퍼가 있는가)
- `activationThreshold` < `threshold`이고 `pollingInterval`·`cooldownPeriod`가 SLO와 맞는가
- Kafka라면 파티션 수·`allowIdleConsumers`·`limitToPartitionsWithLag`를 확인했는가
- 시크릿은 `TriggerAuthentication`/`ClusterTriggerAuthentication`으로 분리했고, `ScaledObject` 생성 RBAC을 제한했는가
- v2.21.2 이상이고, BSAT을 쓴다면 audience 매핑과 `enforce-audience` 마이그레이션을 끝냈는가
- `fallback.replicas`를 정해 메트릭 소스 장애 중 최소 용량을 보장하는가

**Karpenter**

- 워크로드 등급별 NodePool이 서로 겹치지 않거나 `weight`로 우선순위가 정해져 있는가
- `limits`와 `expireAfter`·`terminationGracePeriod`가 정해져 있는가
- `consolidationPolicy`(특히 `Balanced`)와 `consolidateAfter`를 의식적으로 골랐는가
- `disruption.budgets`를 사유별로 나누고, UTC 일정을 확인했는가
- PDB가 최소 1개 축출을 허용하는가, `Unconsolidatable` 이벤트를 모니터링하는가
- NodeClass 조건(`Ready`)을 확인하고, AMI 변경 시 Drift 예산을 작게 시작하는가

**VPA**

- `updateMode`를 명시했는가(생략 시 `Recreate`라는 점을 기억하는가)
- 첫 도입은 `Off`로 추천을 관찰한 뒤 적용했는가
- `minAllowed`·`maxAllowed`와 `controlledResources`로 범위를 제한했는가
- HPA와 같은 리소스 메트릭을 쓰지 않는가(메모리만 VPA, 또는 HPA는 커스텀·외부 메트릭)
- In-Place를 쓴다면 `vpa_updater_in_place_*` 메트릭과 `PodResizePending` 상태를 보고 있는가

오토스케일링 설정은 한 번 맞춰 두면 끝나는 값이 아닙니다. 트래픽 패턴, 인스턴스 가격, 애플리케이션 기동 시간이 바뀌면 목표 utilization과 안정화 윈도도 함께 바뀝니다. HPA 이벤트, KEDA 스케일러 오류, Karpenter의 `DisruptionBlocked`·`Unconsolidatable` 이벤트, VPA 추천 변화를 대시보드에 올려 두고 분기마다 한 번씩 다시 보는 것이 가장 확실한 운영 방법입니다. 배포 단계의 점진적 트래픽 전환은 [기능 플래그와 점진적 배포 실무 설계](/posts/feature-flags-progressive-delivery-design/), 노드·파드 간 타임아웃 예산은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/), 클러스터 진입 트래픽 제어는 [Kubernetes Gateway API 실무 설계](/posts/kubernetes-gateway-api-design/)에서 이어서 볼 수 있습니다. 오토스케일링 지표를 추적하려면 [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)와 함께 보세요.
