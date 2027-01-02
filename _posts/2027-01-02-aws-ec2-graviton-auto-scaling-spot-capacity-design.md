---
layout: post
title: "AWS EC2·Auto Scaling 실무 설계 — Graviton4·5, Spot·Mixed Instances, Warm Pool·ReplaceRootVolume, IMDSv2·용량 예약까지"
summary: "Graviton4·5의 서울 단가와 손익분기, Mixed Instances·Warm Pool·ReplaceRootVolume, Spot 인터럽트 대응, Interruptible 용량 예약, IMDSv2 강제까지 공식 문서로 정리합니다."
image: /img/og/aws-ec2-graviton-auto-scaling-spot-capacity-design.png
image_alt: "AWS EC2·Auto Scaling 실무 설계 — Graviton4·5, Spot·Mixed Instances, Warm Pool·ReplaceRootVolume, IMDSv2·용량 예약까지"
category: 개발
lang: ko
ref: aws-ec2-graviton-auto-scaling-spot-capacity-design
---

<dl class="facts">
  <div><dt>Graviton5 성능</dt><dd>+25<small>%</small></dd></div>
  <div><dt>서울 m9g.large</dt><dd class="long">$0.1203</dd></div>
  <div><dt>48xlarge EBS</dt><dd>72<small>Gbps</small></dd></div>
  <div><dt>Spot 경고</dt><dd>2<small>분</small></dd></div>
</dl>

Graviton 세대 교체와 Auto Scaling의 새 기능은 **비용 계산과 배포 절차를 동시에** 바꿉니다. Graviton5 M9g는 시간당 단가가 M8g보다 9% 높은데 최대 25% 성능을 내세우고, Warm Pool은 이제 혼합 인스턴스 정책에서도 쓸 수 있지만 Spot과 인스턴스 가중치는 여전히 막혀 있습니다. ReplaceRootVolume은 인스턴스를 종료하지 않고 OS를 갈아 끼우는 대신 ELB·Warm Pool과 함께 쓸 수 없고, Interruptible Capacity Reservation은 남는 예약을 나눠 쓰는 대신 회수 통지 2분 뒤 무조건 종료됩니다.

2025년부터 2026년 사이 Amazon EC2와 EC2 Auto Scaling은 꽤 크게 바뀌었습니다. Graviton5(`M9g`·`C9g`·`R9g`·`T9g`)가 2026년에 상용화됐고, Graviton4는 로컬 NVMe(`8gd`), 600 Gbps 네트워크(`8gn`), EBS 최적화(`8gb`), 스토리지 최적화(`I8ge`)로 넓어졌습니다. Auto Scaling은 **혼합 인스턴스 정책의 Warm Pool**(2025-11-04), **Instance Refresh의 `ReplaceRootVolume` 전략**과 **Instance Lifecycle Policy**(2025-11-20), **Instance Refresh 강제 취소**(2025-09-24), **reservations-then-balanced AZ 분배**(2026-06-30), **Distribution Segments**(2026-08)가 들어왔고, EC2는 **Interruptible Capacity Reservation**(2025-11-24)과 **계정·조직 단위 IMDSv2 기본값·강제**(2024-03-25 이후)를 계속 밀고 있습니다.

이 글은 2026년 12월 말~2027년 1월 초 공식 문서(`docs.aws.amazon.com/ec2/`, `autoscaling/`, `savingsplans/`, AWS News Blog, What's New, EC2 Instance Types Guide)와 AWS Price List(`AmazonEC2` ap-northeast-2·us-east-1 2026-12-29 발행)를 확인해 실무 설계 순서대로 정리합니다. 달러 금액은 서울(`ap-northeast-2`)과 버지니아(`us-east-1`) 온디맨드 Linux/Shared 시간당 단가이고, 리전 지원 여부는 같은 가격표의 인스턴스 제공 목록과 리전별 인스턴스 유형 문서를 대조했습니다.

1. Graviton4·5 세대 선택 — 스펙, 서울 리전 제공 여부, 단가와 손익분기
2. Auto Scaling 설계 — Mixed Instances Policy, 배포·갱신 전략, Warm Pool, 예약 우선 분배
3. Spot Instances 운영 — 풀, 인터럽트 신호, 과금, Capacity Rebalancing
4. 용량 예약 — ODCR, Capacity Blocks, Interruptible Capacity Reservation
5. 보안 — IMDSv2 기본값·강제, Organizations Declarative Policy, 안전한 전환
6. 실무 코드 — CLI·JSON 예제와 운영 명령
7. 모니터링·트러블슈팅·체크리스트 12항목

## 1. Graviton4·5 세대 선택 — 스펙, 서울 리전 제공 여부, 단가와 손익분기

### 1.1 Graviton4와 Graviton5 한눈에

| 세대 | 내용 |
|---|---|
| Graviton4 (2024~) | Arm 기반 자체 설계 CPU로 Graviton3 대비 최대 30% 컴퓨트 향상(웹 30%, DB 40%, 대형 Java 45%). 2024-07-09 `R8g`, 2024-09-25 `C8g`·`M8g` GA. 최대 192 vCPU·1.5 TiB(`R8g`), 최대 50 Gbps 네트워크·40 Gbps EBS. `8gd`(로컬 NVMe 최대 11.4 TB), `C8gn`·`R8gn`·`M8gn`(최대 600 Gbps), `R8gb`·`C8gb`·`M8gb`(EBS 최적화 150~300 Gbps), 3세대 Nitro SSD를 쓰는 `I8g`·`I8ge`(최대 45 TB·120 TB) |
| Graviton5 (2025~2026) | 192코어, L3 캐시 5배, 코어 간 지연 최대 33% 감소, DDR5-8800 메모리, PCIe Gen6, 6세대 Nitro System과 **Nitro Isolation Engine**(형식 검증으로 격리 보장). Graviton4 대비 최대 25% 컴퓨트, 35% 웹, 35% ML 추론, 30% DB 향상. 네트워크 평균 15%·EBS 평균 20% 향상(48xlarge 100 Gbps·72 Gbps EBS). `M9g`·`M9gd` 2026-06-09 GA, `C9g`·`C9gd` 2026-06-30, `R9g`·`R9gd` 2026-08-31, 버스트형 `T9g` 2026-11-20 GA |

Graviton5의 대표 문구를 그대로 옮기면 "AI가 질문에 답하는 단계에서 도구를 쓰고 여러 단계 작업을 조율하는 단계로 넘어가면서 CPU 수요가 커졌다"는 것입니다. 실무 관점에서는 **캐시 5배·DDR5-8800·더 큰 네트워크/EBS 대역폭**이 Java·Go·컨테이너 서버, 캐시, 중소형 데이터베이스에 곧바로 걸리는 변화입니다.

### 1.2 Graviton5 — M9g·C9g·R9g·T9g와 새 기능

- **M9g·M9gd(2026-06-09 GA, 블로그 06-10)**. 2025-12-04 re:Invent에서 프리뷰로 먼저 공개됐습니다. medium(1 vCPU·4 GiB)부터 48xlarge(192 vCPU·768 GiB)·metal-48xl까지입니다. 48xlarge 기준 네트워크 100 Gbps, EBS 72 Gbps로 8g의 두 배입니다. M9gd는 로컬 NVMe를 최대 3×3,800 GB(약 11.4 TB) 붙이고, M8gd보다 최대 30% 높은 스토리지 성능과 IOPS를 냅니다.
- **C9g·C9gd(2026-06-30 GA)**. C8g 대비 vCPU당 최대 25% 향상, 패킷 처리 최대 3배, DDR5-8800·L3 캐시 5배입니다. 48xlarge·metal-48xl은 192 vCPU·384 GiB, 네트워크 100 Gbps, EBS 72 Gbps입니다.
- **R9g·R9gd(2026-08-31 GA)**. 192 vCPU·1,536 GiB로 R8g 대비 vCPU당 최대 25% 향상, DDR5-5600 → 8800 MT/s입니다. 서울 리전은 아직 없습니다.
- **T9g(2026-11-20 GA)**. Graviton5를 쓰는 저가 버스트형으로 nano·micro·small·medium(모두 2 vCPU, 최대 4 GiB) 4종입니다. T4g 대비 최대 45% 가성비, 최대 2.3배 컴퓨트·1.5배 네트워크·2.8배 EBS 대역폭이고 CPU 크레딧(Standard·Unlimited) 방식은 T4g와 같습니다. micro·small은 프리 티어 대상이지만 서울 리전은 아직 제공되지 않습니다.
- **Instance Bandwidth Configuration(IBC)**. 인스턴스의 EBS·VPC 대역폭 배분을 25%까지 조정합니다. `ebs-1`은 EBS 기준 대역폭을 25% 올리고 VPC 몫을 같은 절대량만큼 줄이며, `vpc-1`은 반대입니다. **둘의 합은 변하지 않고**, PPS·EBS IOPS 수치도 그대로입니다. M8g·M9g·M8gd·M9gd·C8g·C9g·R8g·R9g·R8gd·R9gd·I8i·M8i·C8i 등에서 지원하고, 런치 시 지정하거나 `Stopped` 상태에서 `modify-instance-network-performance-options`로 바꿉니다. 추가 요금은 없습니다.
- **로컬 NVMe 상세 성능 통계**. Nitro 인스턴스의 NVMe 인스턴스 스토어에서 1초 단위 통계(누적 카운터, 큐 길이, I/O 크기별 지연 히스토그램 11종)를 무료로 제공합니다. 2025-09-16부터 모든 상용·중국 리전 Nitro 인스턴스에 기본 제공되고, Graviton5 로컬 NVMe도 같은 통계를 냅니다. `nvme-cli`(`sudo nvme amzn stats --details /dev/nvme1n1`)나 CloudWatch 에이전트로 읽으며, 통계는 인스턴스 중지·재시작을 넘어 보존되지 않습니다.
- **Nitro Isolation Engine**. M9g·C9g·R9g·T9g에 들어간 6세대 Nitro의 새 보증으로, 형식 검증으로 인스턴스 간·운영자와의 격리를 수학적으로 보장한다고 AWS는 설명합니다.

### 1.3 2025~2026 인스턴스 타임라인

| 날짜 | 변경과 의미 |
|---|---|
| `2025-04-21` | `C8gd`·`M8gd`·`R8gd` GA. Graviton4 + 로컬 NVMe 최대 11.4 TB(6×1,900 GB), 12개 크기, 50 Gbps 네트워크·40 Gbps EBS, IBC ±25% |
| `2025-06-30` | `C8gn` GA. 6세대 Nitro 카드, 최대 600 Gbps 네트워크·60 Gbps EBS, 192 vCPU·384 GiB |
| `2025-08-29` | `I8ge` GA. 3세대 Nitro SSD, 최대 120 TB(16×7,500 GB), 300 Gbps, 1,536 GiB, Im4gn 대비 최대 60% 컴퓨트 |
| `2025-09-15` | `R8gn` GA. 네트워크 최적화 메모리 패밀리, 최대 600 Gbps·1,536 GiB |
| `2025-09-16` | 모든 Nitro 인스턴스의 로컬 NVMe에 1초 단위 상세 성능 통계 무료 제공 |
| `2025-09-23` | `R8gb` GA. EBS 최적화 최대 150 Gbps EBS·200 Gbps 네트워크(출시 당시 24xlarge) |
| `2025-12-04` | `M9g` 프리뷰(re:Invent). Graviton5 첫 공개 |
| `2025-12-10` | `C8gb` GA. EBS 최적화 최대 150 Gbps, 24xlarge |
| `2025-12-17` | `M8gn`·`M8gb` GA. 6세대 Nitro 카드, `M8gn` 최대 600 Gbps·`M8gb` EBS 최적화 |
| `2026-02-25` | `M8gn`·`M8gb` 베어메탈(`metal-24xl`·`metal-48xl`) |
| `2026-02-26` | `I8g.metal-48xl` GA. 45 TB NVMe, 100 Gbps·60 Gbps EBS |
| `2026-04-14` | `C8gn`·`M8gn`·`R8gn`의 48xlarge·metal-48xl EBS 성능 상향 |
| `2026-06-09` | `M9g`·`M9gd` GA(블로그 06-10). Graviton5, 192 vCPU·768 GiB, 100 Gbps·72 Gbps EBS |
| `2026-06-30` | `C9g`·`C9gd` GA. C8g 대비 vCPU당 최대 25% 향상 |
| `2026-08-31` | `R9g`·`R9gd` GA. 192 vCPU·1,536 GiB |
| `2026-10-09` | `C9g`·`C9gd` 서울·싱가포르·말레이시아 리전 추가 |
| `2026-11-20` | `T9g` GA. Graviton5 버스트형, T4g 대비 최대 45% 가성비 |
| `2026-11-25` | `M9g`·`M9gd` 서울·캘리포니아·캐나다·상파울루 등 추가 리전 |

### 1.4 서울 리전에서 지금 살 수 있는 것

2026-12-29 발행 가격표(`ap-northeast-2`)와 리전별 인스턴스 유형 문서를 대조한 결과입니다. 가격표에 인스턴스 유형이 없으면 그 리전에서 판매하지 않는다는 뜻입니다.

| 패밀리 | 서울(`ap-northeast-2`) | 메모 |
|---|---|---|
| `M9g`·`M9gd` | 있음(2026-11-25) | Graviton5 범용. `m9g.large` $0.12028/h |
| `C9g`·`C9gd` | 있음(2026-10-09) | Graviton5 컴퓨트. `c9g.xlarge` $0.19568/h |
| `R9g`·`R9gd` | 없음 | 가격표·리전 목록 기준. 버지니아·오하이오·오리건·프랑크푸르트만 |
| `T9g` | 없음 | 도쿄·싱가포르·시드니·말레이시아 등 12개 리전 |
| `M8g`·`C8g`·`C8gd`·`R8g`·`R8gd` | 있음 | Graviton4. `M8gd`는 서울 없음 |
| `C8gn` | 있음 | Graviton4 네트워크형 600 Gbps |
| `M8gn`·`M8gb`·`C8gb`·`R8gb`·`R8gn` | 없음 | 버지니아·오리건 중심 |
| `I8g`·`I8ge` | 있음 | `I8g.metal-48xl` 포함. 스토리지 최적화 |

서울에서 Graviton5를 쓰려면 **M9g·M9gd·C9g·C9gd 중에서 고르면 됩니다**. R9g가 꼭 필요하면 리전을 옮기거나 R8g(서울 있음)로 남아야 합니다.

```mermaid
flowchart TB
  Q0{"x86 전용 바이너리인가?"}
  Q0 -- "예" --> X86["M7i · C7i · M8i"]
  Q0 -- "아니오" --> Q1{"서울 리전에 있나?"}
  Q1 -- "예" --> Q2{"Graviton5 이득이 9% 이상인가?"}
  Q2 -- "예" --> G5["M9g · C9g"]
  Q2 -- "아니오" --> G4["M8g · C8g · R8g"]
  Q1 -- "없음 (R9g · T9g)" --> Q3{"다른 리전 허용?"}
  Q3 -- "예" --> OTHER["그 리전의 Graviton5"]
  Q3 -- "아니오" --> G4B["R8g · M8g"]
```

### 1.5 단가와 손익분기 — Graviton5는 9% 비싸다

서울·버지니아 온디맨드 Linux/Shared 시간당 단가(2026-12-29 가격표)입니다.

| 인스턴스 | vCPU | 서울 | 버지니아 |
| --- | --- | --- | --- |
| `m8g.large` | 2 | $0.11034 | $0.08976 |
| `m9g.large` | 2 | $0.12028 | $0.09784 |
| `c8g.xlarge` | 4 | $0.17952 | $0.15952 |
| `c9g.xlarge` | 4 | $0.19568 | $0.17388 |
| `r8g.xlarge` | 4 | $0.28424 | $0.23564 |
| `r9g.xlarge` | 4 | — | $0.25684 |
| `m8g.48xlarge` | 192 | $10.59264 | $8.61696 |
| `m9g.48xlarge` | 192 | $11.54688 | $9.39264 |
| `m7g.xlarge` | 4 | $0.20060 | $0.16320 |
| `m7i.xlarge` | 4 | $0.24780 | $0.20160 |
| `m8i.xlarge` | 4 | $0.26018 | $0.21168 |
| `i8g.2xlarge` | 8 | $0.80520 | $0.68640 |
| `c8gn.4xlarge` | 16 | $1.07090 | $0.94800 |

서울 기준 vCPU당 시간 단가는 `m8g.large` $0.05517, `m9g.large` $0.06014, `c8g.xlarge` $0.04488, `c9g.xlarge` $0.04892, `r8g.xlarge` $0.07106입니다.

- **세대 프리미엄은 정확히 9%입니다.** `m9g.large ÷ m8g.large` = 0.12028 ÷ 0.11034 ≈ 1.090, 버지니아 0.09784 ÷ 0.08976 ≈ 1.090입니다. `c9g.xlarge ÷ c8g.xlarge` = 0.19568 ÷ 0.17952 ≈ 1.090, `r9g.xlarge ÷ r8g.xlarge`(버지니아) = 0.12842 ÷ 0.11782 ≈ 1.090으로 같습니다. Graviton5의 "최대 25%"는 **가격 인상 9%를 넘어야** 이득입니다.
- **손익분기 계산.** 처리량이 25% 늘면 1.25 ÷ 1.09 ≈ 1.147로 단위 작업 비용이 약 15% 낮아집니다. 15%만 빨라도 1.15 ÷ 1.09 ≈ 1.055(5.5% 이득), 10%면 1.10 ÷ 1.09 ≈ 1.009로 사실상 본전입니다. "최대 25%"는 벤치마크 조건이 붙은 수치이므로, 전환 전에 대표 워크로드로 9% 이상 이득이 나오는지 먼저 재야 합니다.
- **세대 간 비교.** Graviton4는 Graviton3보다 vCPU당 단가가 약 10% 높고(`m8g.large` 0.05517 vs `m7g.xlarge` 0.05015) 최대 30% 빠르므로 최대 약 18%(1.30 ÷ 1.10) 가성비 향상입니다. 같은 4 vCPU xlarge 기준 서울에서 `m8g.xlarge` $0.22068, `m8i.xlarge` $0.26018, `m7i.xlarge` $0.24780로 **M8g가 Intel M8i보다 시간당 15% 이상 쌉니다**(0.26018 ÷ 0.22068 ≈ 1.179).
- **리전 프리미엄이 더 큽니다.** Graviton에서 서울은 버지니아보다 약 23% 비쌉니다(0.11034 ÷ 0.08976 ≈ 1.229). 같은 워크로드라면 세대 선택(+9%)보다 리전 선택(+23%)이 비용에 더 크게 작용하므로, 데이터 위치·지연 요구가 없는 작업은 리전부터 봐야 합니다.
- **할인 수단.** AWS Decision Guide(2026-06-22)·Savings Plans 문서 기준으로 Compute Savings Plans는 최대 66%, EC2 Instance Savings Plans는 최대 72%(특정 리전·패밀리 약정), Database Savings Plans 35%, SageMaker AI Savings Plans 64%입니다. Spot은 최대 90% 할인이며 **Savings Plans는 Spot 사용량에 적용되지 않습니다**. Savings Plans·Regional RI 할인은 Capacity Reservation에도 적용되며(사용 중인 인스턴스에 먼저 적용, 남는 할인은 미사용 예약에 적용), 여러 약정이 겹치면 RI → EC2 Instance SP → Compute SP 순서로 적용됩니다. 약정은 중도 해지가 됩니다.

## 2. Auto Scaling 설계 — Mixed Instances Policy, 배포·갱신 전략, Warm Pool, 예약 분배

### 2.1 Mixed Instances Policy 핵심 필드

| 필드 | 기본값과 의미 |
|---|---|
| `LaunchTemplate.Overrides` | 인스턴스 유형 목록과 `WeightedCapacity`(가중치) 또는 `InstanceRequirements`(속성 기반: vCPU·메모리 범위 등). 속성 기반은 새로 나온 유형을 자동으로 포함합니다 |
| `OnDemandBaseCapacity` | 기본 0. 그룹이 커질 때 **먼저 온디맨드로 채우는 최소 수량**입니다. 가중치 단위를 쓰면 같은 단위로 적어야 합니다 |
| `OnDemandPercentageAboveBaseCapacity` | 기본 100(0~100). 베이스 초과분 중 온디맨드 비율입니다. 20이면 초과분의 20% 온디맨드·80% Spot |
| `OnDemandAllocationStrategy` | `prioritized`(속성 기반이 아닐 때 기본, Overrides 순서) 또는 `lowest-price`(속성 기반일 때 기본) |
| `SpotAllocationStrategy` | **기본 `lowest-price`(비권장)**. `price-capacity-optimized` 권장, `capacity-optimized`, `capacity-optimized-prioritized`, `lowest-price` |
| `SpotInstancePools` | `lowest-price`일 때만 유효. 1~20, 기본 2 |
| `SpotMaxPrice` | 기본은 없음(온디맨드 가격이 상한). 지정하면 인터럽트가 잦아져 권장하지 않습니다. 기존 값 제거는 빈 문자열 `""` |
| `CapacityRebalance` | 그룹 최상위 속성. `true`면 Rebalance Recommendation을 받은 위험 인스턴스를 선제 교체합니다 |
| `DistributionSegments` | 예약 유형 우선순위(ODCR→Capacity Block→Interruptible CR→온디맨드). Spot은 아직 대상이 아닙니다 |

할당 전략을 바꿔도 **이미 실행 중인 인스턴스에는 소급되지 않고** 다음 런치부터 적용됩니다.

### 2.2 Spot 할당 전략 4종

| 전략 | 쓰임 |
|---|---|
| `price-capacity-optimized` | **권장.** 가격과 실시간 용량을 함께 보고 중단 가능성이 가장 낮으면서 가격이 낮은 풀을 고릅니다. 신규 도입 기본값 |
| `capacity-optimized` | 실시간 용량 데이터로 가장 여유 있는 풀을 고릅니다. 중단 비용이 큰(체크포인트가 비싼) 워크로드에 |
| `capacity-optimized-prioritized` | 용량 우선에 Overrides 순서 우선순위를 최선 노력으로 반영. `InstanceRequirements`와 함께 쓸 수 없습니다 |
| `lowest-price` | AZ별 최저가 풀 `SpotInstancePools`개에서 고릅니다. 중단 위험이 가장 커 권장하지 않으며 CLI에서만 지정합니다 |

참고로 AMD SEV-SNP를 켠 Spot 인스턴스는 온디맨드 시간당 요금의 10%가 추가 과금되지만, **가격을 입력으로 쓰는 할당 전략은 이 요금을 계산에 넣지 않습니다**.

### 2.3 온디맨드·Spot 비율 설계

비율은 "베이스 + 나머지의 퍼센트"로 정해집니다. `OnDemandBaseCapacity=2`, `OnDemandPercentageAboveBaseCapacity=30`, 희망 용량 20이면 먼저 2대가 온디맨드로 채워지고, 나머지 18대의 30%는 온디맨드·70%는 Spot으로 채워집니다. 상시 트래픽을 받는 최소 규모는 온디맨드 베이스로, 급한 스파이크는 Spot으로 두는 식입니다.

```json
"InstancesDistribution": {
  "OnDemandBaseCapacity": 2,
  "OnDemandPercentageAboveBaseCapacity": 30,
  "OnDemandAllocationStrategy": "prioritized",
  "SpotAllocationStrategy": "price-capacity-optimized"
}
```

Spot을 섞는 순간 **중단 대응이 함께 설계되어야** 합니다(3장). 인스턴스 유형은 최소 10종 이상, 가능하면 `InstanceRequirements`(예: 4 vCPU·16 GiB, arm64)로 자동으로 넓히는 편이 Spot 풀을 찾기 쉽습니다.

### 2.4 2025~2026 Auto Scaling 변경 타임라인

| 날짜 | 변경과 의미 |
|---|---|
| `2025-09-24` | **Instance Refresh 강제 취소.** `CancelInstanceRefresh`에 `WaitForTransitioningInstances=false`(CLI `--no-wait-for-transitioning-instances`)를 주면 진행 중인 런치·종료를 기다리지 않고 즉시 `Cancelled`로 바꿉니다. 전 리전·GovCloud |
| `2025-11-04` | **혼합 인스턴스 정책의 Warm Pool.** 여러 온디맨드 인스턴스 유형(수동 목록·속성 기반 모두)을 쓰는 그룹에 Warm Pool을 붙일 수 있습니다. 전 퍼블릭·GovCloud |
| `2025-11-20` | **Instance Refresh `ReplaceRootVolume` 전략.** 인스턴스를 중지·종료하지 않고 루트 EBS 볼륨만 새 AMI로 바꿉니다. 출시 리전은 버지니아·오리건·아일랜드·싱가포르 |
| `2025-11-20` | **Instance Lifecycle Policy.** 종료 라이프사이클 훅이 `ABANDON`되거나 타임아웃되면 인스턴스를 `Retained` 상태로 남겨 수동 조치를 기다립니다. 출시 리전은 같은 4개 |
| `2025-11-20` | **Overrides의 `ImageId` 지원.** 혼합 인스턴스 정책 Overrides에 AMI를 지정할 수 있게 됐고, `AutoScalingServiceRolePolicy`에 `ec2:CreateReplaceRootVolumeTask`가 추가·`events:DescribeRule` 제거 |
| `2026-06-30` | **reservations-then-balanced AZ 분배.** Capacity Reservation을 먼저 채우고 남은 용량을 AZ에 균등 배분합니다. 전 상용 리전, 추가 요금 없음 |
| `2026-08-13` | `TerminateInstanceInAutoScalingGroup`에 `InstanceIds` 추가. 여러 인스턴스를 한 번에 종료하고 Activity 목록을 돌려줍니다 |
| `2026-08-25` | **Distribution Segments.** ODCR·Capacity Block·Interruptible CR·온디맨드를 우선순위 순서로 소비합니다 |

### 2.5 Instance Refresh 두 전략 — Rolling vs ReplaceRootVolume

| 전략 | 하는 일과 제약 |
|---|---|
| `Rolling`(기본) | 배치별로 기존 인스턴스를 종료하고 새 인스턴스를 론칭합니다. `MinHealthyPercentage=100`이면 새 인스턴스를 먼저 띄우고 종료합니다. ELB가 붙은 그룹도 쓸 수 있고, 용량이 부족하면 론칭 실패(`ICE`)를 만납니다 |
| `ReplaceRootVolume` | 실행 중 인스턴스의 **루트 EBS 볼륨만** 새 AMI로 교체합니다. 네트워크 인터페이스·IP, 비루트 EBS, 인스턴스 스토어 데이터, 보안 그룹, IAM 역할을 그대로 유지합니다. 원본 루트 볼륨은 교체 성공 후 자동 삭제되고, 실패한 인스턴스는 종료 대상이 되어 새 인스턴스로 대체됩니다 |

`ReplaceRootVolume` 요구 사항과 제한입니다.

- 그룹이 **Mixed Instances Policy**를 써야 하고, **모든 Override에 `ImageId`**가 있어야 하며, AMI는 **단일 루트 볼륨**만 가져야 합니다.
- 모든 인스턴스가 그룹의 론치 템플릿 구성과 일치해야 하고, 새로고침의 desired configuration에 `ImageId` Overrides가 있는 혼합 인스턴스 정책이 있어야 합니다.
- 론치 템플릿 버전은 `$Latest`·`$Default`가 아니라 **명시적 버전**이어야 합니다.
- 그룹 안에 혼합 정책에 없는 인스턴스 유형이 있으면 시작할 수 없고, 진행 중에는 desired configuration에 있는 유형만 붙일 수 있습니다.
- **Warm Pool이 있는 그룹에서는 시작할 수 없고**, 진행 중인 그룹에 Warm Pool을 추가할 수도 없습니다.
- **Root volume replacement doesn't support Elastic Load Balancing**이라는 문서 문구 그대로, **ELB가 붙은 그룹에는 쓸 수 없습니다**. 다중 볼륨 AMI도 지원하지 않습니다.
- 앱은 원래 인스턴스에서 계속 돌다가 루트 볼륨을 맞바꾸는 시점에 **재부팅**됩니다(문서의 훅 사용 예: "루트 볼륨이 교체되고 인스턴스가 재부팅되기 전에 앱을 정상 종료"). 무중단은 아니므로 유지보수 창이나 훅을 함께 설계합니다.

인스턴스 상태 전이는 `ReplacingRootVolume` → `ReplacingRootVolume:Wait`(종료 훅이 있으면) → `ReplacingRootVolume:Proceed` → `RootVolumeReplaced`입니다. 교체 뒤 론칭 훅이 있으면 인스턴스는 `Pending:Wait`에서 멈추고, 훅 알림의 `Action` 필드는 `ReplaceRootVolume`입니다. 새 볼륨 교체 후 Auto Scaling이 헬스 체크를 하고, 실패하면 해당 인스턴스를 종료·대체합니다.

```mermaid
flowchart TB
  Q1{"ELB가 붙어 있나?"}
  Q1 -- "예" --> R["Rolling"]
  Q1 -- "아니오" --> Q2{"OS·AMI만 바꾸나?"}
  Q2 -- "예" --> Q3{"Warm Pool 있나?"}
  Q3 -- "예" --> R
  Q3 -- "아니오" --> RRV["ReplaceRootVolume"]
  Q2 -- "아니오 · 인스턴스 교체" --> R
```

```json
{
  "AutoScalingGroupName": "web-asg",
  "Strategy": "ReplaceRootVolume",
  "DesiredConfiguration": {
    "MixedInstancesPolicy": {
      "LaunchTemplate": {
        "LaunchTemplateSpecification": { "LaunchTemplateId": "lt-0123456789abcdef0", "Version": "3" },
        "Overrides": [
          { "InstanceType": "m8g.xlarge", "ImageId": "ami-0123456789abcdef0" },
          { "InstanceType": "m7g.xlarge", "ImageId": "ami-0123456789abcdef1" }
        ]
      }
    }
  },
  "Preferences": { "InstanceWarmup": 60, "MinHealthyPercentage": 90, "AutoRollback": true }
}
```

```bash
aws autoscaling start-instance-refresh --cli-input-json file://rrv-refresh.json
```

### 2.6 새로고침 기본값과 Instance Maintenance Policy

CLI·SDK 기준 기본값입니다. 콘솔과 다른 값은 함께 적었습니다.

| 설정 | 기본값 |
|---|---|
| `AutoRollback` | `false`(비활성) |
| `BakeTime` | 0초 |
| `Checkpoints`·`CheckpointDelay` | 비활성, 기본 지연 3600초(1시간) |
| `InstanceWarmup` | 그룹 기본 인스턴스 워밍업, 없으면 헬스 체크 유예 기간 |
| `MaxHealthyPercentage` | Instance Maintenance Policy 값, 없으면 100(null) |
| `MinHealthyPercentage` | 정책 값, 없으면 90 |
| `SkipMatching` | CLI `false`(콘솔은 켜짐) |
| `ScaleInProtectedInstances` | CLI `Wait`(콘솔 `Ignore`) |
| `StandbyInstances` | CLI `Wait`(콘솔 `Ignore`) |

`Wait`는 1시간을 기다리고 그래도 해제되지 않으면 새로고침을 실패로 끝냅니다. Instance Maintenance Policy는 `MinHealthyPercentage` 0~100·`MaxHealthyPercentage` 100~200을 **둘 다** 정해야 하고 차이는 100을 넘을 수 없습니다(둘 다 -1이면 해제). 정책이 없을 때 기본 동작은 헬스 체크 실패·인스턴스 새로고침·최대 수명 도래가 "종료 후 론칭", 리밸런싱이 "론칭 후 종료"입니다. **Spot 강제 인터럽트는 정책의 최소 임계값을 무시**하고 그대로 종료되므로, 최소 정상 비율을 100%로 둬도 Spot 중단은 막지 못합니다.

### 2.7 Warm Pool — 긴 부팅 시간을 줄이는 대신 비용과 제약

Warm Pool은 그룹 옆에 미리 초기화한 인스턴스를 두고, 스케일 아웃 때 꺼내 쓰는(웜 스타트) 기능입니다. 꺼낸 인스턴스는 희망 용량에 포함됩니다.

- **상태.** `Stopped`(기본, 볼륨·Elastic IP만 과금), `Running`, `Hibernated`(`HibernationOptions` 필요). 루트가 EBS여야 하며 인스턴스 스토어 루트는 중지·최대 절전할 수 없습니다.
- **크기.** 기본은 `최대 용량 − 희망 용량`이고, `MaxGroupPreparedCapacity`를 주면 그 값 − 희망 용량이 됩니다. `MinSize` 기본 0. 둘을 같게 두면 풀 크기가 고정됩니다. 희망 용량이 `MaxGroupPreparedCapacity`보다 크면 풀은 0입니다.
- **재사용.** `ReuseOnScaleIn=true`일 때만 스케일 인된 인스턴스가 풀로 돌아갑니다(기본은 종료).
- **훅.** Warm Pool에 넣는 순간 Auto Scaling은 유저 데이터가 끝나기를 기다리지 않고 중지·최대 절전하므로, **론치 라이프사이클 훅**으로 초기화가 끝날 때까지 기다려야 합니다. 훅이 없으면 초기화 전 인스턴스가 서비스에 들어갈 수 있습니다.
- **혼합 정책에서.** 풀에 있는 인스턴스 유형을 먼저 웜 스타트하고, 실패하면 혼합 인스턴스 정책의 전체 유형으로 콜드 스타트합니다.
- **제한.** 가중치가 있는 혼합 인스턴스 그룹은 Warm Pool을 못 씁니다. **Spot 인스턴스도 지원하지 않습니다**(온디맨드만). Availability Zone 용량 부족이나 풀 소진 시 콜드 스타트가 일어나고, 풀에 있다가 초기화에 실패한 인스턴스는 실패한 론치로 보고 종료됩니다. ECS 클러스터에서는 에이전트가 먼저 등록될 수 있어 에이전트 설정 변수를 따로 넣어야 합니다. Distribution Segments와도 함께 쓸 수 없고, Instance Maintenance Policy의 정상 비율은 그룹과 Warm Pool에 **따로** 적용됩니다.

### 2.8 예약 용량 타깃팅 — reservations-then-balanced와 Distribution Segments

Auto Scaling은 `CapacityReservationSpecification`으로 예약을 소비합니다. 기본 설정은 `default`(론치 템플릿·열린 예약 사용), `capacity-reservations-only`(예약 없으면 론칭 실패), `capacity-reservations-first`(예약 우선, 없으면 온디맨드), `none`(예약 사용 안 함)입니다. 대상은 개별 CR ID, **Capacity Reservation Resource Group ARN**, 열림(대상 미지정), 론치 템플릿 중 하나이고 **CR ID 하나 또는 그룹 ARN 하나만** 지정할 수 있습니다.

- **reservations-then-balanced(2026-06-30).** `AvailabilityZoneDistribution.CapacityDistributionStrategy`로 지정합니다. 그룹에 연결된 Capacity Reservation을 먼저 채우고, 남는 용량을 AZ에 균등하게 배분합니다. **ODCR·Capacity Blocks·Interruptible CR**을 지원하고 전 상용 리전에서 추가 요금이 없습니다. 이 전략을 쓰려면 CR 그룹 ARN이나 CR ID로 대상을 반드시 지정해야 합니다. 스케일 인에서는 예약 밖 인스턴스를 먼저 줄이고, 그래도 남으면 예약 인스턴스를 **예약이 가장 많은 AZ부터** 줄입니다. AZ 균등보다 예약 활용이 우선인 전략이라 GPU·HPC·ML 비용 민감 워크로드에 맞다고 문서가 말합니다.
- **Distribution Segments(2026-08).** `InstancesDistribution.DistributionSegments`에 `TargetCapacityTypes`를 우선순위대로 나열합니다: `on-demand-capacity-reservation`, `capacity-block`, `interruptible-capacity-reservation`, `on-demand`. 그룹당 **세그먼트 1개**만 지원하고, `on-demand`를 넣으면 **맨 마지막**이어야 하며 빼면 예약이 부족할 때 론칭이 실패합니다. Spot은 대상이 아닙니다. Capacity Reservation preference는 `default`만, On-Demand 할당 전략은 `prioritized`만 지원하고 Warm Pool과 함께 쓸 수 없습니다. 스케일 인은 우선순위의 **역순**(온디맨드 → Interruptible → Capacity Block → ODCR)으로 종료합니다.

```json
"InstancesDistribution": {
  "DistributionSegments": [
    {
      "TargetCapacityTypes": [
        "on-demand-capacity-reservation",
        "capacity-block",
        "interruptible-capacity-reservation",
        "on-demand"
      ]
    }
  ]
}
```

## 3. Spot Instances 운영 — 풀, 인터럽트 신호, 과금, Capacity Rebalancing

### 3.1 Spot 풀과 가격

**Spot capacity pool은 인스턴스 유형과 Availability Zone이 같은 미사용 용량 묶음**입니다. 풀마다 가격이 다르고, Spot 가격은 경매로 정해지지 않고 장기 수급에 따라 EC2가 점진적으로 조정합니다. 인터럽트는 필요할 때 EC2가 회수하며, 온디맨드 대비 **최대 90%** 할인입니다. 현재 가격을 확인할 수는 있지만 미래의 중단률까지 보장하지는 않습니다.

Spot 모범 사례 문서는 유연성을 강조합니다.

- **인스턴스 유형·AZ 유연성.** 한 워크로드에 인스턴스 유형을 **최소 10종 이상** 포함하고 모든 AZ를 쓰는 것이 좋은 경험칙입니다. 세로 확장이 가능하면 큰 크기도, 가로 확장만 가능하면 구형 세대도 후보로 넣습니다.
- **속성 기반 인스턴스 유형 선택.** vCPU·메모리 같은 속성만 정하고 EC2 Auto Scaling이 맞는 유형을 고르게 하면 새로 나온 유형까지 자동으로 후보가 됩니다.
- **Spot placement score.** 리전·AZ별 성공 가능성 점수(1~10)를 미리 조회할 수 있지만 그 시점의 추천일 뿐입니다.
- **부적합한 워크로드.** 유연하지 않거나 상태가 있거나 내결함성이 없거나 노드 간 결합이 강한 작업에는 쓰지 않습니다. Spot 중단 시 온디맨드로 페일오버하는 설계도 권장하지 않습니다. 온디맨드 수요 급증을 부르고, 같은 유형·AZ의 온디맨드까지 얻기 어려워질 수 있기 때문입니다.

### 3.2 인터럽트 신호와 동작

- **2분 인터럽트 통지.** Spot 인스턴스가 중지·종료되기 2분 전에 EventBridge 이벤트(`detail-type`: `EC2 Spot Instance Interruption Warning`, `detail.instance-action`: `hibernate`·`stop`·`terminate`)와 인스턴스 메타데이터(`/latest/meta-data/spot/instance-action`)로 알립니다. 5초마다 확인하라고 권장하며, 통지는 최선 노력(best effort)이라 미리 보장되지 않습니다. 휴지(hibernate) 동작은 통지가 아니라 2분 전 경고 없이 즉시 시작됩니다.
- **Rebalance Recommendation.** 중단 위험이 높아졌다는 신호로, 2분 통지보다 먼저 오기도 하고 같은 시점에 오기도 합니다. EventBridge의 `EC2 Instance Rebalance Recommendation` 이벤트와 메타데이터 `/latest/meta-data/events/recommendations/rebalance`(`noticeTime`)로 노출됩니다. 2020-11-05 이후 런치한 Spot 인스턴스가 대상입니다.
- **인터럽트 동작 3종.** `terminate`(기본), `stop`(persistent 요청·론치 그룹 없음, 같은 AZ·같은 유형 용량이 생기면 EC2가 자동 재개, 중지 중에는 보존된 EBS 요금만), `hibernate`(최대 절전 전제 조건 필요, `HibernationOptions.Configured=true`면 자동으로 `hibernate`).
- **Auto Scaling.** Spot이 종료되면 Auto Scaling은 희망 용량을 유지하려고 새 Spot을 계속 요청합니다. 최대 가격을 지정하지 않았으면 온디맨드 가격이 상한으로 동작합니다.

```mermaid
sequenceDiagram
  participant Spot as EC2 Spot
  participant EB as EventBridge
  participant App as Instance
  participant ASG as Auto Scaling
  Spot->>ASG: Rebalance recommendation
  ASG->>ASG: Launch replacement first
  Spot->>EB: Interruption Warning
  EB->>App: Two-minute notice
  App->>App: Checkpoint and drain
  Spot->>App: Stop or terminate after 2 min
  ASG->>ASG: Replace if capacity drops
```

### 3.3 인터럽트 과금

| 상황 | 과금 |
|---|---|
| EC2가 첫 1시간 안에 중단(Windows·Linux, SUSE 제외) | **무료** |
| EC2가 1시간 이후에 중단(Windows·Linux) | 사용한 초 단위로 과금 |
| 사용자가 중지·종료 | 사용한 초 단위로 과금(SUSE는 첫 시간 전체 등 별도 규칙) |
| 중지된 Spot 인스턴스 | 보존된 EBS 볼륨 요금만 |
| Savings Plans | Spot 사용량에 적용되지 않음 |

SUSE는 규칙이 달라, EC2가 중단하면 첫 시간은 무료이고 이후에는 사용한 전체 시간에 대해 과금하되 중단된 부분 시간은 과금하지 않습니다.

### 3.4 중단 신호를 EventBridge와 메타데이터로 받기

```bash
aws events put-rule --name spot-interruption-warning \
  --event-pattern '{"source":["aws.ec2"],"detail-type":["EC2 Spot Instance Interruption Warning"]}'
```

인스턴스 안에서는 같은 내용을 메타데이터로 확인합니다. 404면 아직 통지가 없는 것입니다.

```bash
TOKEN=$(curl -s -X PUT "http://169.254.169.254/latest/api/token" \
  -H "X-aws-ec2-metadata-token-ttl-seconds: 60")
curl -s -H "X-aws-ec2-metadata-token: $TOKEN" \
  http://169.254.169.254/latest/meta-data/spot/instance-action
```

Spot 종료 처리(Lambda·Systems Manager·컨테이너 라이프사이클 훅)는 **2분 안에 끝내야** 합니다. Capacity Rebalancing을 쓰면 새 인스턴스를 미리 띄워 두므로, 통지 시점에는 새 인스턴스가 이미 준비되어 있고 기존 인스턴스에서 체크포인트·드레인만 하면 됩니다.

### 3.5 Capacity Rebalancing

Mixed Instances Policy에서 `CapacityRebalance=true`로 켜면 Auto Scaling이 Rebalance Recommendation을 받은 Spot 인스턴스를 **선제적으로 교체**합니다.

- 새 Spot 인스턴스가 헬스 체크를 통과한 다음에야 기존 인스턴스를 종료합니다. 최대 용량 근처여도 교체할 수 있도록 **희망 용량의 최대 10%까지 최대 크기를 넘어설 수 있습니다**.
- 새 인스턴스는 기존 인스턴스와 **같거나 더 나은 가용성**일 때만 띄웁니다. 위험도가 더 높으면 기다렸다가 가용성이 좋아질 때 띄웁니다.
- 활성화해도 Spot 인터럽트율 자체가 오르지는 않지만, 미리 교체하므로 교체되는 인스턴스 수는 늘어날 수 있습니다.
- 스케일 인 보호가 걸린 인스턴스는 리밸런싱 교체 대상이 아닙니다(보호는 Spot 인터럽트 종료를 막지 못합니다).
- 모든 상용 리전에서 되지만 중동(UAE) 리전은 예외입니다. `lowest-price`보다 `price-capacity-optimized`와 함께 쓸 때 교체 인스턴스까지 위험도가 낮아집니다.

## 4. 용량 예약 — ODCR, Capacity Blocks, Interruptible CR

### 4.1 On-Demand Capacity Reservation(ODCR) 기본

Capacity Reservation은 특정 AZ에 원하는 기간 동안 용량을 잡아 두는 기능입니다. 속성은 **Availability Zone, 인스턴스 유형, 플랫폼(OS), 테넌시** 네 가지이고, 이 속성이 맞는 인스턴스만 예약 안에서 실행됩니다.

- **Open vs Targeted.** Open은 속성이 맞는 새·기존 인스턴스가 자동으로 예약 안에서 돕니다. Targeted는 명시적으로 그 예약을 지정한 인스턴스만 받습니다. 미래 날짜 예약은 Targeted만 가능하고, 활성화 뒤 Open으로 바꿀 수 있습니다.
- **과금.** 쓰든 안 쓰든 **동등한 온디맨드 요금**이 과금되고, 인스턴스가 예약 속성과 일치해 실행되면 그 인스턴스 요금만 냅니다. 초 단위 청구에 최소 60초입니다. 앞선 예: 20대 예약 중 15대를 쓰면 15대 요금 + 미사용 5대 요금입니다.
- **할인.** Savings Plans와 Regional RI 할인이 예약에도 적용됩니다(사용 인스턴스에 먼저 적용). Zonal RI는 적용되지 않습니다.
- **Capacity Reservation Resource Group.** 예약 그룹 ARN으로 묶으면 인스턴스 하나를 띄울 때는 여러 예약 유형을 함께 쓸 수 없고, EC2 Fleet이나 Auto Scaling 그룹으로 띄워야 합니다.

### 4.2 Interruptible Capacity Reservation(2025-11-24)

남는 ODCR을 다른 팀·계정에 잠시 빌려주고 필요할 때 언제든 회수하는 기능입니다. 추가 요금은 없습니다.

- **만들기(소유자).** 종료 날짜가 없는 `active` 상태의 ODCR에 미사용 용량이 있어야 하고, 원본 예약당 **인터럽트 할당은 1개**, 한 번에 최대 **1,000대**까지입니다. 만드는 즉시 원본에서 할당분이 빠져 새 인터럽트 예약으로 옮겨지고, 둘 사이의 연결이 유지됩니다.
- **회수.** 소유자가 할당을 줄이면 남은 인스턴스(먼저 미사용분, 다음 실행분)가 회수 대상이 됩니다. 실행 중 인스턴스는 **EventBridge로 2분 통지를 받고**, 통지가 끝나면 종료된 뒤 용량이 원본 예약으로 돌아와 바로 쓸 수 있습니다. 회수에는 인스턴스 유형·종료 시간에 따라 몇 분이 걸릴 수 있고, 원본 예약의 `interruptibleCapacityAllocation`에서 `instance-count`·`target-instance-count`·`status`(`updating` → `active`)를 봅니다.
- **소비자.** 인터럽트 예약은 기본이 Targeted라 **론치할 때 직접 지정**해야 합니다. **Capacity Reservation Group에는 넣을 수 없고**, 소유자가 회수하면 **온디맨드·Spot으로 폴백 없이 종료**됩니다. 그래서 중단 가능한(체크포인트 가능한) 워크로드에만 씁니다. RAM으로 계정·OU·조직에 공유할 수 있습니다.
- **직접 수정 불가.** 인터럽트 예약은 직접 수정·취소할 수 없고 원본 예약의 할당을 통해서만 바꿉니다. 소유자는 조회·론치·태그·공유·과금 배정 정도만 할 수 있습니다. 할당을 0으로 줄이면 기본은 예약이 취소되고, `zero-size-preference retain`이면 0대 상태로 남아 있다가 나중에 다시 할당할 수 있습니다.

**청구 구조.** 원본 예약은 `전체 − 할당`, 인터럽트 예약은 `할당분`에 대해 별도 예약으로 청구됩니다. 소유자는 할당분 중 남는 미사용분을 계속 부담하고, 소비자는 실제로 실행한 인스턴스에 대해 온디맨드 요율로 냅니다. 60대 중 30대를 4시간 쓰는 예라면 소비자는 30 × 4 = 120 인스턴스-시간, 소유자는 남은 미사용분을 냅니다.

**관측.** EventBridge 이벤트가 두 종류입니다. 소비 인스턴스에는 2분 전 `EC2 Capacity Reservation Instance Interruption Warning`(`instance-id`, `instance-action: terminate`, `instance-termination-time`, `azId`), 소유자에게는 회수 완료 시 `EC2 Interruptible Capacity Reservation Allocation Reclamation Completed`가 옵니다. CloudTrail에는 `InterruptibleCapacityReservationCreated`·`...AllocationUpdated`·`...Cancelled`·`CapacityReservationModified`·`InterruptibleCapacityReservationInstancesTerminated`가 기록됩니다.

```bash
# 소유자: 미사용 10대를 인터럽트 예약으로 내놓기
aws ec2 create-interruptible-capacity-reservation-allocation \
  --capacity-reservation-id cr-1234567890abcdef0 --instance-count 10

# 소유자: 80대로 늘리기(회수 또는 추가 할당)
aws ec2 update-interruptible-capacity-reservation-allocation \
  --capacity-reservation-id cr-1234567890abcdef0 --target-instance-count 80

# 소비자: 대상 예약 지정은 일반 Capacity Reservation 대상과 같은 방식
aws ec2 run-instances --image-id ami-0123456789abcdef0 --instance-type r7i.4xlarge \
  --capacity-reservation-specification '{"CapacityReservationPreference":"capacity-reservations-only","CapacityReservationTarget":{"CapacityReservationIds":["cr-0interruptible123"]}}'
```

### 4.3 Capacity Blocks for ML

GPU·가속기 학습용으로 시작 시각을 최대 **8주 앞**까지 예약하는 블록입니다. 기간은 **1~14일** 또는 **7일 배수로 최대 182일**이고, 블록당 최대 64대·여러 블록 합쳐 256대까지입니다. 검색 시 인스턴스 유형 10종까지, API는 최대 6개·콘솔은 최대 10개의 제안을 이른 시작 순으로 보여 줍니다. **모든 블록은 11:30 UTC에 끝나고**, 가격은 예약 시점에 선불로 청구되며 예약 후에는 바뀌지 않습니다. Auto Scaling에서는 Distribution Segments의 `capacity-block`으로 소비합니다.

### 4.4 어떤 예약을 고를까

```mermaid
flowchart TB
  Q1{"중단돼도 되나?"}
  Q1 -- "예" --> Q2{"GPU 학습 예약인가?"}
  Q2 -- "예" --> CB["Capacity Block"]
  Q2 -- "아니오" --> Q3{"빌려줄 ODCR 있나?"}
  Q3 -- "예" --> ICR["Interruptible CR"]
  Q3 -- "아니오" --> SPOT["Spot<br/>price-capacity-optimized"]
  Q1 -- "아니오" --> Q4{"용량 보장 필요?"}
  Q4 -- "예" --> ODCR["ODCR Targeted"]
  Q4 -- "아니오" --> OD["On-Demand + Savings Plans"]
```

## 5. 보안 — IMDSv2 기본값·강제와 안전한 전환

### 5.1 IMDSv2 동작

IMDSv2는 세션 토큰 방식입니다. `PUT http://169.254.169.254/latest/api/token`에 `X-aws-ec2-metadata-token-ttl-seconds`(1~21,600초, 최대 6시간)를 붙여 토큰을 받고, 모든 `GET`에 `X-aws-ec2-metadata-token`을 넣습니다. 토큰이 없거나 만료되면 `401 Unauthorized`입니다. 토큰은 인스턴스마다 다르고 다른 인스턴스로 옮겨 쓸 수 없습니다. `GET`·`HEAD`만 허용되고, `X-Forwarded-For` 헤더가 있는 `PUT`은 거절됩니다. 기본 hop limit은 1이라 컨테이너 안에서 쓰려면 2로 올려야 합니다. IPv6 듀얼스택 서브넷의 Nitro 인스턴스는 `fd00:ec2::254`로도 접근합니다.

### 5.2 기본값·강제·조직 정책 세 계층

| 수단 | 하는 일 |
|---|---|
| 계정·리전 기본값(2024-03-25) | 새 인스턴스가 `HttpTokens=required`·hop limit 2로 시작합니다. **기존 인스턴스는 바꾸지 않고**, 런치 시 재정의할 수 있습니다. 리전마다 따로 설정 |
| 계정·리전 강제(`HttpTokensEnforced=enabled`) | 우선순위 평가 결과가 `required`가 아니면 **론칭이 실패**합니다. 기존 인스턴스의 IMDS 버전은 안 바꾸지만, IMDSv1이 꺼진 인스턴스에서 다시 켜는 것은 막습니다 |
| Organizations Declarative Policy | `ec2_attributes.instance_metadata_defaults`의 `http_tokens`·`http_put_response_hop_limit`·`http_endpoint`·`instance_metadata_tags`·`http_tokens_enforced`를 계정·리전 전체에 적용합니다. 적용 중에는 계정에서 직접 바꿀 수 없고 `ManagedBy`가 `declarative-policy`로 표시됩니다 |
| AMI 속성(`imds-support=v2.0`) | 그 AMI로 띄운 인스턴스를 IMDSv2 전용·hop limit 2로 시작합니다 |
| 런치 템플릿·런치 옵션 | 가장 우선합니다. 여기서 `optional`을 주면 강제 설정과 충돌해 론칭이 실패합니다 |

우선순위는 **인스턴스(런치 템플릿) → 계정 설정 → AMI** 순이고, 옵션마다 따로 평가됩니다. 강제 설정은 이 우선순위 결과를 마지막에 검사합니다. 계정 기본값이 `required`여도 런치 파라미터가 `optional`이면 그 값이 이기고, 강제가 켜져 있으면 실패합니다. 값이 없으면 계정 기본값을 따라 성공합니다.

### 5.3 안전한 전환 절차

1. **현황 파악.** IMDSv2를 쓰지 않는 인스턴스와 IMDSv1 호출량을 먼저 봅니다. 계정 기본값을 이미 `required`로 바꿨다면 CloudWatch 지표 **`MetadataNoTokenRejected`**가 거절된 IMDSv1 호출 횟수를 인스턴스별로 보여 줍니다.
2. **기본값 켜기.** 계정·리전 기본값을 `required`로 바꿉니다. 새 인스턴스부터 IMDSv2 전용(hop 2)이 되고 기존 인스턴스는 그대로입니다.
3. **기존 인스턴스 전환.** 개별 인스턴스는 `modify-instance-metadata-options --http-tokens required`로 바꾸고, Auto Scaling은 새 런치 템플릿 + Instance Refresh로 갈아 끼웁니다.
4. **강제 켜기.** 거절 지표가 0이 되면 `http_tokens_enforced=enabled`로 강제합니다. 조직 단위라면 Declarative Policy로 한 번에 내립니다. `ModifyInstanceMetadataDefaults`·`ModifyInstanceMetadataOptions`를 IAM 정책으로 막아 되돌리지 못하게 합니다.

```bash
# 계정·리전 기본값과 강제 설정
aws ec2 modify-instance-metadata-defaults --region ap-northeast-2 \
  --http-tokens required --http-tokens-enforced enabled
aws ec2 get-instance-metadata-defaults --region ap-northeast-2
```

```json
{
  "ec2_attributes": {
    "instance_metadata_defaults": {
      "http_tokens": { "@@assign": "required" },
      "http_put_response_hop_limit": { "@@assign": "2" },
      "http_endpoint": { "@@assign": "enabled" },
      "http_tokens_enforced": { "@@assign": "enabled" }
    }
  }
}
```

```bash
TOKEN=$(curl -X PUT "http://169.254.169.254/latest/api/token" \
  -H "X-aws-ec2-metadata-token-ttl-seconds: 21600")
curl -H "X-aws-ec2-metadata-token: $TOKEN" \
  http://169.254.169.254/latest/meta-data/instance-id
```

IAM에서는 `ec2:MetadataHttpTokens`·`ec2:MetadataHttpPutResponseHopLimit`·`ec2:MetadataHttpEndpoint` 조건 키로 런치 템플릿이 `optional`을 쓰지 못하게 막을 수 있습니다([IAM 최소 권한·정책 평가·STS](/posts/aws-iam-least-privilege-policy-evaluation-sts-design/) 참고).

## 6. 실무 코드 — CLI·JSON 예제와 운영 명령

### 6.1 Mixed Instances Policy로 ASG 만들기

```json
{
  "AutoScalingGroupName": "web-asg",
  "MinSize": 3,
  "MaxSize": 30,
  "DesiredCapacity": 6,
  "VPCZoneIdentifier": "subnet-0aaa1111,subnet-0bbb2222,subnet-0ccc3333",
  "CapacityRebalance": true,
  "AvailabilityZoneDistribution": { "CapacityDistributionStrategy": "balanced-best-effort" },
  "MixedInstancesPolicy": {
    "InstancesDistribution": {
      "OnDemandBaseCapacity": 2,
      "OnDemandPercentageAboveBaseCapacity": 30,
      "OnDemandAllocationStrategy": "prioritized",
      "SpotAllocationStrategy": "price-capacity-optimized"
    },
    "LaunchTemplate": {
      "LaunchTemplateSpecification": { "LaunchTemplateName": "web-arm64", "Version": "5" },
      "Overrides": [
        { "InstanceType": "m8g.xlarge" },
        { "InstanceType": "m7g.xlarge" },
        { "InstanceType": "c8g.xlarge" },
        { "InstanceType": "r8g.xlarge" },
        { "InstanceType": "m9g.xlarge" },
        { "InstanceType": "c9g.xlarge" }
      ]
    }
  }
}
```

```bash
aws autoscaling create-auto-scaling-group --cli-input-json file://web-asg.json
```

### 6.2 Warm Pool과 라이프사이클 훅

```bash
aws autoscaling put-lifecycle-hook \
  --lifecycle-hook-name warm-init \
  --auto-scaling-group-name web-asg \
  --lifecycle-transition autoscaling:EC2_INSTANCE_LAUNCHING \
  --heartbeat-timeout 600 --default-result ABANDON

aws autoscaling put-warm-pool \
  --auto-scaling-group-name web-asg \
  --pool-state Stopped \
  --min-size 1 \
  --max-group-prepared-capacity 20 \
  --instance-reuse-policy ReuseOnScaleIn=true
```

Warm Pool은 Spot과 가중치가 없는 온디맨드 혼합 인스턴스 그룹에서만 됩니다. 초기화 스크립트가 끝나면 `complete-lifecycle-action`으로 인스턴스를 풀에 넣습니다.

### 6.3 Instance Lifecycle Policy로 종료 훅 실패 시 보존

```json
{ "RetentionTriggers": { "TerminateHookAbandon": "retain" } }
```

```bash
aws autoscaling put-lifecycle-hook \
  --lifecycle-hook-name graceful-drain \
  --auto-scaling-group-name web-asg \
  --lifecycle-transition autoscaling:EC2_INSTANCE_TERMINATING \
  --heartbeat-timeout 300 --default-result ABANDON

aws autoscaling update-auto-scaling-group --auto-scaling-group-name web-asg \
  --instance-lifecycle-policy file://lifecycle-policy.json
```

`Retained` 상태 인스턴스는 희망 용량에 포함되지 않아 Auto Scaling이 대체 인스턴스를 먼저 띄우고, 인스턴스·볼륨 요금은 계속 나갑니다. Instance Refresh와 최대 인스턴스 수명 계산에서도 빠집니다. 조치가 끝나면 `terminate-instance-in-auto-scaling-group`으로 종료하는데, 이때 종료 훅이 **다시** 호출되므로 `CONTINUE`로 완료해야 실제로 종료됩니다.

### 6.4 Instance Refresh 운영 명령

```bash
# 진행 상황
aws autoscaling describe-instance-refreshes --auto-scaling-group-name web-asg \
  --query 'InstanceRefreshes[0].[Status,PercentageComplete]' --output text

# 기본 취소는 진행 중 론치·종료를 기다린다
aws autoscaling cancel-instance-refresh --auto-scaling-group-name web-asg

# 긴급 롤포워드: 기다리지 않고 즉시 취소(진행 중 작업은 백그라운드에서 계속)
aws autoscaling cancel-instance-refresh --auto-scaling-group-name web-asg \
  --no-wait-for-transitioning-instances

# 취소는 롤백하지 않는다. 되돌리려면 롤백 API
aws autoscaling rollback-instance-refresh --auto-scaling-group-name web-asg

# 예약 우선 분배 예시
aws autoscaling update-auto-scaling-group --auto-scaling-group-name web-asg \
  --availability-zone-distribution '{"CapacityDistributionStrategy":"reservations-then-balanced"}' \
  --capacity-reservation-specification '{"CapacityReservationPreference":"capacity-reservations-first","CapacityReservationTarget":{"CapacityReservationResourceGroupArns":["arn:aws:resource-groups:ap-northeast-2:123456789012:group/cr-web"]}}'
```

## 7. 모니터링·트러블슈팅·체크리스트

### 7.1 모니터링 지표와 확인 명령

| 대상 | 지표·명령 |
|---|---|
| 그룹 상태 | `GroupDesiredCapacity`·`GroupInServiceInstances`·`GroupPendingInstances`·`GroupTerminatingInstances`, `describe-scaling-activities` |
| 새로고침 | `describe-instance-refreshes`의 `Status`·`PercentageComplete`, Instance Refresh EventBridge 이벤트 |
| Spot | `EC2 Spot Instance Interruption Warning`·`EC2 Instance Rebalance Recommendation` 이벤트, 메타데이터 `spot/instance-action`, `get-spot-placement-scores` |
| 예약 | `describe-capacity-reservations`의 `interruptibleCapacityAllocation`, 회수 완료 이벤트, CloudTrail |
| IMDS | `MetadataNoTokenRejected`(거절된 IMDSv1 호출), `describe-instances`의 `MetadataOptions` |
| 인스턴스 스토어 | `nvme amzn stats` 1초 통계, CloudWatch 사용자 지정 지표 |

### 7.2 증상별 트러블슈팅

| 증상 | 원인과 해결 |
|---|---|
| 서울에서 `r9g`·`t9g` 론치 실패 | 2026-12-29 가격표·리전 목록 기준 미제공. M9g·C9g로 대체하거나 다른 리전으로. `describe-instance-type-offerings`로 확인 |
| Graviton에서 `Exec format error` | x86 바이너리. arm64 빌드·멀티아치 컨테이너 이미지, Java·Go·Rust 크로스 컴파일 확인 |
| M9g로 바꿨는데 비용만 늘었다 | 단가가 +9%라 처리량 이득이 9%를 넘어야 함. 대표 워크로드로 9% 이상 여유 확인 |
| Warm Pool 생성 거부 | 혼합 정책에서 Spot·가중치를 쓰거나 Distribution Segments를 쓰는 경우. 온디맨드 전용·가중치 없음으로 |
| Warm Pool 인스턴스가 초기화 전에 서비스됨 | 론치 라이프사이클 훅 누락. 유저 데이터 완료 전에 중지·최대 절전됨 |
| `ReplaceRootVolume` 새로고침 시작 실패 | Warm Pool 있음, `$Latest`·`$Default` 버전, `ImageId` 없는 Override, 다중 볼륨 AMI, ELB 연결 중 하나 |
| 루트 볼륨 교체 뒤 서비스가 끊김 | 교체 시점에 인스턴스가 재부팅됨. 유지보수 창·종료 훅으로 정상 종료·재기동 시간 확보 |
| `cancel-instance-refresh`가 오래 `Cancelling` | 기본은 진행 중 론치·종료 대기. `--no-wait-for-transitioning-instances`로 즉시 `Cancelled` |
| 취소했는데 이전 구성이 남아 있다 | 취소는 롤백하지 않음. `rollback-instance-refresh` 또는 AutoRollback·CloudWatch 알람 사용 |
| Spot 중단률이 갑자기 높다 | `lowest-price` 사용·풀 부족·`SpotMaxPrice` 지정. `price-capacity-optimized`, 유형 10종 이상·모든 AZ, 최대 가격 제거 |
| Spot 종료 뒤 새 인스턴스가 안 뜬다 | 희망 용량 대비 가능한 풀 부족. 속성 기반 선택으로 범위 확대, Capacity Rebalancing·Rebalance Recommendation 대응 확인 |
| 종료 훅 타임아웃 뒤 인스턴스가 사라짐 | Instance Lifecycle Policy 미설정. `TerminateHookAbandon: retain` + 종료 훅 `default-result ABANDON` |
| 보존된 인스턴스 요금이 계속 나온다 | `Retained` 인스턴스는 희망 용량 밖이고 일반 EC2 요금이 붙음. 조치 후 수동 종료 |
| Interruptible CR 소비 인스턴스가 설명 없이 죽음 | 소유자 회수 시 폴백 없이 종료. 2분 통지에 체크포인트·드레인을 맞춘다 |
| ODCR 비용이 사용량과 무관하게 크다 | 미사용 예약도 온디맨드 요금. Open 예약이 다른 인스턴스를 자동으로 흡수하는지 확인, Targeted 전환·해제 |
| IMDSv1 호출이 401 | IMDSv2 `required` 상태. 코드를 토큰 방식으로, 컨테이너는 hop limit 2 | 
| IMDSv2 강제 뒤 인스턴스 론치 실패 | 런치 템플릿·AMI가 `optional`. `HttpTokens=required`로 고치거나 강제를 잠시 해제 |
| `Retained` 인스턴스를 종료했는데 또 훅에 걸림 | `TerminateInstanceInAutoScalingGroup`이 종료 훅을 다시 호출. `CONTINUE`로 완료 |

### 7.3 실무 체크리스트 12항목

1. Graviton5로 갈 준비가 됐는가. 서울 제공 패밀리(M9g·M9gd·C9g·C9gd), R9g·T9g 미제공, 단가 +9%·손익분기 +9% 처리량, arm64 빌드·이미지가 확인됐는가.
2. 손익분기·리전 프리미엄을 실제 단가로 계산했는가. 서울 Graviton은 버지니아보다 약 23% 비싸고 Intel M8i보다는 M8g가 약 15% 싸다.
3. Mixed Instances Policy에 인스턴스 유형 10종 이상·모든 AZ를 넣었는가. 가능하면 `InstanceRequirements` 속성 기반으로 신규 유형을 자동 포함시켰는가.
4. `OnDemandBaseCapacity`·`OnDemandPercentageAboveBaseCapacity`가 상시 트래픽과 Savings Plans 약정 커버리지에 맞는가.
5. `SpotAllocationStrategy`가 `price-capacity-optimized`인가. `SpotMaxPrice`를 지웠는가. `CapacityRebalance`를 켰는가.
6. Spot 중단 대응이 2분 안에 끝나는가. EventBridge 통지·메타데이터 `spot/instance-action`·체크포인트·드레인·종료 훅 타임아웃을 확인했는가.
7. 약정은 상시 베이스에만 쓰는가. Compute SP(최대 66%)·EC2 Instance SP(최대 72%)·RI 적용 순서, Spot 미적용, ODCR 할인 적용을 이해했는가.
8. Warm Pool이 정말 필요한가(긴 부팅). Spot·가중치·Distribution Segments와 함께 못 쓰는 제약, 라이프사이클 훅, 중지 상태 과금을 확인했는가.
9. Instance Refresh에 AutoRollback·CloudWatch 알람·BakeTime·체크포인트를 붙였는가. `MinHealthyPercentage` 100(무중단)과 Instance Maintenance Policy를 이해했는가.
10. `ReplaceRootVolume`은 ELB가 없고 혼합 정책·`ImageId` Override·명시적 LT 버전·Warm Pool 없음 조건을 만족할 때만 쓰는가. 재부팅 시간을 운영 창에 넣었는가.
11. 용량 예약은 Targeted와 Open을 구분해 쓰고, `reservations-then-balanced`·Distribution Segments 우선순위를 확인했는가. Interruptible CR은 폴백이 없다는 전제로 중단 가능한 작업에만 쓰는가.
12. IMDSv2는 기본값 → `MetadataNoTokenRejected` 확인 → 강제 순서로 갔는가. Organizations Declarative Policy, 컨테이너 hop limit 2, `ModifyInstanceMetadataDefaults` IAM 차단, 기존 인스턴스는 별도 전환이 필요하다는 점을 확인했는가.

### 7.4 마무리

EC2 설계는 결국 **"같은 일을 얼마에, 얼마나 오래 버티게 하느냐"**로 수렴합니다. Graviton5는 시간당 9% 더 비싸므로 처리량이 9%를 넘는 워크로드에만, 나머지는 Graviton4를 쓰고, 서울에서 R9g·T9g가 필요하면 리전부터 다시 봅니다. Spot은 `price-capacity-optimized`와 Capacity Rebalancing, 2분 안에 끝나는 중단 처리로 쓰고, 긴 부팅은 Warm Pool(온디맨드 전용)이나 `ReplaceRootVolume`(ELB 없음) 중 조건에 맞는 쪽만 고릅니다. 용량 보장이 필요하면 ODCR과 `reservations-then-balanced`, 남는 예약은 Interruptible CR로 나눠 쓰고, IMDSv2는 계정 기본값·강제·조직 정책으로 굳힙니다.

이 글의 연결로는, 그룹 앞단의 로드밸런서 설계는 [ALB·NLB·ELB 라우팅·TLS·mTLS](/posts/aws-alb-nlb-elb-routing-tls-mtls-design/), 인스턴스에 붙는 스토리지·스냅샷 비용은 [EBS·EFS gp3·io2와 스냅샷 비용](/posts/aws-ebs-efs-gp3-io2-snapshots-cost-design/), 컨테이너로 옮길 때의 배포·스케일링은 [ECS Fargate 아키텍처와 배포·스케일링](/posts/aws-ecs-fargate-architecture-deployment-scaling-design/), 쿠버네티스 노드는 [EKS Auto Mode·Pod Identity·Access Entries](/posts/aws-eks-auto-mode-pod-identity-access-entries-design/), 지표·알람은 [CloudWatch Logs·Metrics·Alarms](/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/), 최소 권한은 [IAM 최소 권한·정책 평가·STS](/posts/aws-iam-least-privilege-policy-evaluation-sts-design/), 네트워크 경로는 [VPC·NAT 게이트웨이·PrivateLink](/posts/aws-vpc-nat-gateway-privatelink-networking-design/), 서버리스는 [Lambda 콜드 스타트·동시성·RDS Proxy](/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)를 참고하면 좋습니다.
