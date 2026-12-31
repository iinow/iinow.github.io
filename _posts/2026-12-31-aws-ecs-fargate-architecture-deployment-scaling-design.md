---
layout: post
title: "AWS ECS Fargate 실무 설계 — 태스크 사이징, 내장 Blue/Green, ALB 드레이닝, Managed Instances까지"
summary: "ECS Fargate의 컴퓨트 옵션(Managed Instances·Express Mode), 태스크 사이징·과금, 내장 Blue/Green·Canary, ALB 드레이닝과 SIGTERM, 오토스케일링을 2026년 12월 공식 문서로 정리합니다."
image: /img/og/aws-ecs-fargate-architecture-deployment-scaling-design.png
image_alt: "AWS ECS Fargate 실무 설계 — 태스크 사이징, 내장 Blue/Green, ALB 드레이닝, Managed Instances까지"
category: 개발
lang: ko
ref: aws-ecs-fargate-architecture-deployment-scaling-design
---

<dl class="facts">
  <div><dt>태스크 CPU</dt><dd class="long">0.25–32<small>vCPU</small></dd></div>
  <div><dt>기본 임시 스토리지</dt><dd class="long">20<small>GiB</small></dd></div>
  <div><dt>stopTimeout 상한</dt><dd class="long">120<small>초</small></dd></div>
  <div><dt>Spot 최대 할인</dt><dd class="long">70<small>%</small></dd></div>
</dl>

ECS Fargate는 "서버 없이 컨테이너를 돌리는 실행 환경"입니다. 서버를 고르지 않고 태스크에 vCPU와 메모리만 적으면 AWS가 알아서 띄우고, 쓰는 동안만 초 단위로 과금합니다. 시작은 간단하지만 운영에 들어가면 대부분의 문제가 **설정의 경계**에서 나옵니다. 태스크 크기를 얼마로 잡을지, 배포 중에 생기는 502를 어떻게 없앨지, Fargate Spot이 2분 경고를 보냈을 때 애플리케이션이 무엇을 해야 하는지가 전부 문서 곳곳의 기본값과 제한 시간 싸움입니다.

2025년 말에서 2026년 사이 ECS의 바깥 환경은 꽤 달라졌습니다. **2025년 9월 30일**에는 EC2 인스턴스의 성능과 Fargate의 관리 편의를 합친 **Amazon ECS Managed Instances**가 나왔고, **2025년 11월 21일**에는 이미지·역할 두세 개만 넣으면 ALB와 HTTPS URL까지 만들어 주는 **Amazon ECS Express Mode**가 나왔습니다. 배포 쪽에서는 2025년 7월 17일 **CodeDeploy 없이 쓰는 내장 Blue/Green**이, 10월 30일에는 **Canary와 Linear 전략**이 추가됐고, 2025년 5월 5일에는 **1-click 롤백(`StopServiceDeployment`)**이, 2026년 7월 1일에는 **임계값을 바꿀 수 있는 Deployment Circuit Breaker**가 들어왔습니다.

이 글은 2026년 12월 기준 공식 AWS 문서(`docs.aws.amazon.com/AmazonECS/latest/developerguide/`, API 레퍼런스, Fargate·ECS 요금 페이지)를 기준으로 컴퓨트 옵션 선택부터 태스크 사이징·과금, 무중단 배포, ALB 드레이닝과 SIGTERM, 오토스케일링, 관측성·트러블슈팅까지 실무 순서대로 정리합니다. 달러 가격은 특별한 언급이 없으면 미국 동부(버지니아 북부, us-east-1) 기준입니다.

1. 컴퓨트 옵션 선택 — Fargate vs ECS Managed Instances vs EC2, 그리고 Express Mode
2. Fargate 태스크 사이징·스토리지·과금 — CPU·메모리 조합, 20 GiB, Graviton, Savings Plans·Spot
3. 무중단 배포 — 내장 Blue/Green·Canary·Linear, 라이프사이클 훅, Circuit Breaker
4. ALB Connection Draining과 Graceful Shutdown — 502를 없애는 종료 순서
5. 오토스케일링과 Capacity Provider Strategy — base·weight, Target Tracking
6. 관측성·디버깅, 증상별 트러블슈팅, 체크리스트 12항목

## 1. 컴퓨트 옵션 선택 — Fargate vs ECS Managed Instances vs EC2, 그리고 Express Mode

### 1.1 세 가지 컴퓨트 옵션과 2025~2026년의 변화

ECS의 컴퓨트는 "컨테이너가 실제로 어디서 도는가"입니다. 선택지는 세 가지입니다. **Fargate**는 AWS가 관리하는 서버리스 컴퓨트로 태스크 단위 vCPU·메모리만 정합니다. **ECS Managed Instances**는 2025년 9월 30일 발표된 옵션으로, 고객 계정 안에 EC2 인스턴스를 두되 프로비저닝·패칭·스케일링을 AWS가 맡습니다. **EC2 직접 관리**는 인스턴스 유형과 수를 직접 고르고 오토스케일링 그룹과 capacity provider를 운영하는 전통적인 방식입니다.

| 항목 | Fargate | ECS Managed Instances | EC2 (자체 관리) |
|---|---|---|---|
| 추상화 단위 | 태스크(vCPU·GiB) | 태스크 요구량 → EC2 인스턴스 | EC2 인스턴스 |
| 과금 | vCPU·메모리·추가 스토리지, 초 단위(최소 1분) | EC2 요금 + 인스턴스 유형별 관리 수수료 | EC2 요금 |
| 인스턴스 선택 | 없음 | AWS가 비용 최적 유형을 자동 선택, 유형·속성 지정 가능 | 직접 선택 |
| 패치 | AWS | AWS, 기본 14일 주기(드레이닝으로 실제 수명은 더 길 수 있음), EC2 event window로 유지보수 시각 지정 | 직접 AMI·패치 파이프라인 운영 |
| GPU·네트워크 최적화 | 미지원 | 지원 | 지원 |
| Spot | Fargate Spot(최대 70% 할인) | EC2 Spot(최대 90% 할인, `capacityOptionType`) + 관리 수수료 | EC2 Spot |
| 약정 할인 | Compute Savings Plans(vCPU·메모리) | EC2 부분에 RI·Savings Plans 자동 적용, 관리 수수료는 별도 | RI·Savings Plans |
| 적합한 경우 | 간단한 웹 서비스, 변동 트래픽, 소규모 팀 | GPU·특수 인스턴스·상시 고부하, EC2 할인을 살리면서 운영 부담을 줄일 때 | 세밀한 제어, 비용 최적화를 직접 할 때 |

Managed Instances는 "관리형이지만 내 계정에 있는 EC2"입니다. 인스턴스는 내 계정에 보이고, EC2 구매 옵션(On-Demand, RI, Compute Savings Plans, Spot, Capacity Reservations)을 그대로 씁니다. 대신 **인스턴스 단위 관리 수수료**가 붙습니다. ECS 요금 페이지의 오리건(us-west-2) 예시에서는 `c6a.2xlarge` $0.306/h에 관리 수수료 $0.037/h, `c6a.4xlarge` $0.612/h에 $0.073/h처럼 대략 **온디맨드 EC2 요금의 12% 안팎**이 더해집니다. 수수료는 EC2 구매 옵션과 무관하게 발생하므로, RI·Savings Plans로 EC2 비용을 아껴도 수수료만큼은 그대로 냅니다.

Managed Instances는 출시 당시 Spot을 지원하지 않았는데 **2025년 12월 18일**에 EC2 Spot(최대 90% 할인)이 추가됐습니다. capacity provider를 만들 때 `capacityOptionType`을 `ON_DEMAND`(기본) 또는 `SPOT`으로 정하고, Spot이어도 관리 수수료는 동일하게 붙습니다. 이미 만든 capacity provider의 구매 모델은 바꿀 수 없어 새로 만들어야 합니다. 패치는 기본 **14일 주기**로 시작되고(인스턴스 커넥션 드레이닝 때문에 실제 인스턴스 수명은 더 깁니다), EC2 event window로 유지보수 시각을 잡을 수 있습니다. 2026년 11월에는 유휴 인스턴스를 묶어 재배치하는 **cross-instance·Spot consolidation**이 추가돼 좁은 인스턴스 유형 집합에서도 비용을 더 줄입니다.

### 1.2 ECS Express Mode — 세 개의 입력으로 HTTPS 서비스까지

**Amazon ECS Express Mode**는 2025년 11월 21일 발표된 ECS의 기능(별도 제품이 아님)으로, Fargate 기반 웹 서비스를 만들 때 필요한 주변 인프라를 한 번에 만들어 줍니다. 입력은 세 가지입니다.

- 컨테이너 이미지
- 태스크 실행 역할(execution role: ECR pull, CloudWatch Logs, Secrets Manager 읽기)
- 인프라 역할(infrastructure role: ECS가 ALB·타깃 그룹·보안 그룹·오토스케일링을 만들 권한)

`create-express-gateway-service` 한 번이면 default 클러스터(없으면 생성), 태스크 정의, Fargate 서비스, HTTPS(443) 리스너를 가진 ALB, 최소 권한 보안 그룹, Application Auto Scaling 타깃 추적 정책, 그리고 `https://<서비스>.ecs.<region>.on.aws` 형태의 AWS 제공 URL이 만들어집니다. 추가 요금은 없고 만들어진 리소스(Fargate, ALB, CloudWatch, 데이터 전송)만 과금됩니다.

| Express Mode 기본값 | 값 | 비고 |
|---|---|---|
| 태스크 크기 | 문서 페이지 1 vCPU·2 GiB, API 레퍼런스 256 CPU·512 MiB | 문서가 서로 다르게 적혀 있으니 `--cpu`·`--memory`를 명시하는 편이 안전 |
| 아키텍처·OS | `X86_64`, Linux, `FARGATE` | `ARM64` 선택 가능 |
| 오토스케일링 | CPU 60% 목표, 최소 1·최대 20 태스크 | 지표는 `AVERAGE_CPU`·`AVERAGE_MEMORY`·`REQUEST_COUNT_PER_TARGET` |
| 헬스 체크 경로 | `/ping` | `--health-check-path`로 변경 |
| ALB 공유 | 최대 25개 서비스 | 호스트 헤더 기반 리스너 규칙으로 ALB 비용 분담 |
| 업데이트 배포 | Canary 5% → 3분 bake → 100% | ALB 4xx+5xx 비율이 3분 중 2개 데이터포인트에서 1% 초과 시 자동 롤백 |

Express Mode 서비스는 일반 ECS 서비스입니다. 콘솔에서 태스크 정의를 열어 사이드카를 붙이거나 리소스 한도를 고치고, `update-service`로 canary 설정을 바꿀 수 있습니다. 다만 실제 운영에서 트래픽 분산·보안 그룹·오토스케일링을 직접 다뤄야 한다면 처음부터 표준 ECS 서비스로 만드는 편이 추적하기 쉽습니다. Express Mode는 프로토타입과 사내 도구, 그리고 "ALB와 HTTPS부터 빨리 붙여야 하는" 서비스에 잘 맞습니다.

```bash
aws ecs create-express-gateway-service \
  --service-name orders-web \
  --execution-role-arn arn:aws:iam::111122223333:role/ecsTaskExecutionRole \
  --infrastructure-role-arn arn:aws:iam::111122223333:role/ecsInfrastructureRole \
  --primary-container '{"image":"111122223333.dkr.ecr.ap-northeast-2.amazonaws.com/orders-web:1.0.0","containerPort":8080}' \
  --cpu 1024 --memory 2048 --cpu-architecture ARM64 \
  --health-check-path /actuator/health/readiness \
  --scaling-target '{"minTaskCount":2,"maxTaskCount":10,"autoScalingMetric":"AVERAGE_CPU","autoScalingTargetValue":60}'
```

자체 태스크 정의를 쓰려면 컨테이너 이름이 `Main`이고 TCP 포트 매핑이 하나여야 하며, `taskDefinitionArn`을 주는 경우 `primaryContainer`·`cpu`·`memory` 등은 함께 지정할 수 없습니다.

### 1.3 어떤 컴퓨트를 고를까

```mermaid
flowchart TB
  A["ECS 워크로드"] --> B{"GPU·특수 인스턴스<br/>또는 고정 성능이 필요한가?"}
  B -->|"예"| C["ECS Managed Instances<br/>EC2 요금 + 관리 수수료"]
  B -->|"아니오"| D{"상시 부하가 크고<br/>RI·Savings Plans가 있는가?"}
  D -->|"예"| E["Managed Instances 또는 EC2<br/>약정 할인 + 운영 부담 비교"]
  D -->|"아니오"| F{"ALB·HTTPS·오토스케일링을<br/>빨리 붙여야 하는가?"}
  F -->|"예"| G["Express Mode<br/>Fargate · 추가 요금 없음"]
  F -->|"아니오"| H["표준 Fargate 서비스<br/>크기·전략 직접 설계"]
```

판단 기준은 단순합니다. 간헐적이거나 예측하기 어려운 트래픽, 작은 팀, 운영 인력이 없다면 Fargate가 낫습니다. 24시간 거의 일정하게 돌고 RI·Savings Plans 할인을 이미 갖고 있거나 GPU·네트워크 최적화 인스턴스가 필요하면 Managed Instances가 Fargate의 다음 선택지입니다. 인스턴스 수준의 튜닝(커널 파라미터, 호스트 볼륨, 데몬)이 필요하면 EC2를 직접 관리합니다. 네트워크 경로(VPC·NAT·PrivateLink)는 Fargate와 Managed Instances 모두 같은 `awsvpc` 모델을 쓰므로 [VPC·NAT·PrivateLink 설계](/posts/aws-vpc-nat-gateway-privatelink-networking-design/)가 그대로 적용됩니다. 작업 역할과 실행 역할을 나누는 IAM 설계는 [IAM 최소 권한 설계](/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)를 참고하세요.

## 2. Fargate 태스크 사이징·스토리지·과금 — CPU·메모리 조합, 20 GiB, Graviton, Savings Plans·Spot

### 2.1 태스크 CPU·메모리 조합과 플랫폼 버전

Fargate는 태스크 정의의 **태스크 수준** `cpu`와 `memory`로 크기를 정합니다. 컨테이너 수준 `cpu`는 태스크 CPU를 컨테이너끼리 나누는 값이고, 지원 조합은 정해져 있습니다.

| CPU | 메모리 | OS |
|---|---|---|
| 256 (0.25 vCPU) | 512 MiB, 1 GB, 2 GB | Linux |
| 512 (0.5 vCPU) | 1~4 GB, 1 GB 단위 | Linux |
| 1024 (1 vCPU) | 2~8 GB, 1 GB 단위 | Linux, Windows |
| 2048 (2 vCPU) | 4~16 GB, 1 GB 단위 | Linux, Windows |
| 4096 (4 vCPU) | 8~30 GB, 1 GB 단위 | Linux, Windows |
| 8192 (8 vCPU) | 16~60 GB, 4 GB 단위 | Linux, 플랫폼 1.4.0+ |
| 16384 (16 vCPU) | 32~120 GB, 8 GB 단위 | Linux, 플랫폼 1.4.0+ |
| 32768 (32 vCPU) | 60 GB, 120 GB, 244 GB | Linux, 플랫폼 1.4.0+ |

Linux 플랫폼의 `LATEST`는 **1.4.0**이고, 1.3.0은 2026년 6월 15일 지원 종료(deprecation)됐습니다. 8 vCPU 이상, 20 GiB를 넘는 임시 스토리지, SOCI 이미지 지연 로딩은 모두 1.4.0 이상이 필요합니다. Windows 컨테이너는 CPU가 최소 1 vCPU이고 4 vCPU(30 GB)까지입니다. 태스크 정의에서 Fargate가 지원하지 않는 파라미터도 분명합니다 — `privileged`, `gpu`, `ipcMode`, `links`, `extraHosts`, `dnsServers`, `dnsSearchDomains`, `dockerSecurityOptions`, `maxSwap`, `swappiness`, `placementConstraints`, `disableNetworking`은 쓸 수 없고, 네트워크 모드는 항상 `awsvpc`입니다. `volumes`는 bind mount만 되고 `dockerVolumeConfiguration`은 안 됩니다.

열린 파일 한도는 기본 soft·hard 모두 **65535**이고 `ulimits`의 `nofile`로 최대 **1048576**까지 올릴 수 있습니다. HTTP 서버의 동시 연결이 많다면 이 값을 먼저 의심하세요. 컨테이너 이미지는 [Spring Boot Docker 이미지 최적화](/posts/spring-boot-docker-image-optimization/)처럼 레이어와 크기를 줄이고, 1.4.0에서는 SOCI 인덱스를 같은 ECR 저장소에 올려 두면 Fargate가 이미지 전체를 기다리지 않고 컨테이너를 먼저 시작합니다(ECR private, gzip 또는 무압축 이미지만, zstd 미지원, SOCI Index Manifest v2 권장).

### 2.2 임시 스토리지 20 GiB와 그 너머

플랫폼 1.4.0 이상의 Linux Fargate 태스크는 기본 **20 GiB**의 임시(bind mount) 스토리지를 받습니다. 필요하면 태스크 정의의 `ephemeralStorage.sizeInGiB`로 **21~200 GiB**까지 늘릴 수 있고, 20 GiB 초과분만 GB-시간으로 과금됩니다.

- **컨테이너 이미지가 포함됩니다.** 내려받은 압축 이미지와 풀려서 확장된 이미지가 모두 이 공간에 저장되므로, 실제 쓸 수 있는 용량은 할당량에서 이미지 크기를 뺀 값입니다.
- 2020년 5월 28일 이후 시작된 태스크(1.4.0+)는 **AES-256**으로 암호화되고, AWS 소유 키 또는 고객 관리 KMS 키를 쓸 수 있습니다.
- 2022년 11월 18일 이후 태스크는 사용량이 Task Metadata Endpoint v4와 Container Insights에 `ephemeralStorage` 지표로 보고됩니다.
- Fargate가 예약해 두는 공간은 과금되지 않고 지표에도 잡히지 않지만 `df`에는 보입니다.
- 영속 스토리지가 필요하면 같은 ECS의 **EBS 볼륨**(블록 스토리지)이나 **EFS**(공유 파일 시스템)를 붙입니다. 임시 스토리지는 태스크가 멈추면 사라집니다.

Windows 컨테이너는 임시 스토리지 확장을 지원하지 않습니다.

### 2.3 Fargate 요금 구조 — 초 단위 과금과 Graviton 20%

Fargate 요금은 **요청한 vCPU, 메모리, OS, 아키텍처, 추가 스토리지** 다섯 축으로 계산합니다. 과금은 **컨테이너 이미지 내려받기 시작부터 태스크 종료까지** 초 단위로 올림 계산하고, Linux는 최소 1분, Windows는 최소 5분입니다. 즉 앱이 뜨기 전 이미지 pull 시간도 과금되고, 짧은 배치 작업도 1분은 냅니다.

| 항목 (us-east-1, 2026-12) | Linux/X86 | Linux/ARM (Graviton) | 비고 |
|---|---|---|---|
| vCPU | $0.04048 / vCPU-시간 | $0.03238 / vCPU-시간 | ARM이 약 20% 저렴 |
| 메모리 | $0.004445 / GB-시간 | $0.00356 / GB-시간 | ARM이 약 20% 저렴 |
| Windows CPU | $0.0915 / vCPU-시간 | — | Windows는 X86만 |
| Windows OS 라이선스 | $0.046 / vCPU-시간 | — | CPU와 별도 축 |
| Windows 메모리 | $0.01 / GB-시간 | — | — |
| 추가 임시 스토리지 | $0.00011088 / GB-시간 | 같음 | 20 GiB 초과분만 |

같은 1 vCPU·2 GB 서비스를 한 달(730시간) 내내 돌린다고 해보면 Linux/X86은 `(0.04048 + 2×0.004445) × 730 ≈ $36.04`, ARM은 `(0.03238 + 2×0.00356) × 730 ≈ $28.84`입니다. 4 vCPU·8 GB로 키우면 X86은 약 $144.15, ARM은 약 $115.36으로 벌어집니다. ARM은 같은 태스크 정의에서 `cpuArchitecture: ARM64`와 arm64 이미지만 바꾸면 되고, 네이티브 라이브러리·JNI가 있는 Java 이미지는 의존성을 arm64로 다시 빌드해야 합니다.

별도로 태스크에 **퍼블릭 IPv4 주소**를 붙이면 시간당 요금이 추가되고, CloudWatch Logs·데이터 전송·ALB 같은 다른 서비스 요금도 붙습니다. 프라이빗 서브넷 + NAT 또는 ECR·S3 Interface/Gateway 엔드포인트 조합이 퍼블릭 IP보다 싼 경우가 많습니다.

### 2.4 Savings Plans와 Fargate Spot

Fargate 비용을 줄이는 수단은 두 가지이고, 함께 쓸 수 있습니다.

| 수단 | 할인 | 적용 범위 | 주의점 |
|---|---|---|---|
| Compute Savings Plans (1년) | 약 17~26% | EC2·Lambda·Fargate의 vCPU·메모리, 리전·패밀리 무관 | 시간당 달러 약정. 약정을 다 쓰지 못하면 남는 만큼 손해 |
| Compute Savings Plans (3년) | 최대 약 52% | 같음 | ECS 요금 페이지는 52%, Fargate 요금 페이지는 "최대 50%"로 적고 있음 |
| Fargate Spot | 최대 70% | Linux/X86·ARM, **Amazon ECS 전용** | 2분 전 종료 경고, 용량 부족 시 태스크가 대기·재시도. Spot 사용량에는 Savings Plans 미적용 |

Savings Plans는 **Fargate vCPU와 메모리 요금에만** 적용되고 Windows OS 라이선스 요금은 할인되지 않습니다. Fargate Spot 할인은 태스크 전체 비용에 적용됩니다. 그래서 "기본 용량은 Savings Plans, 몰릴 때 늘어나는 용량은 Fargate Spot"처럼 겹쳐 쓰는 것이 일반적입니다. 다만 Spot 용량이 부족하면 Fargate는 온디맨드로 대체하지 않습니다. 서비스는 Spot 용량이 생길 때까지 태스크를 재시도하고, 태스크가 하나뿐인 서비스는 그동안 멈춰 있습니다. Spot을 섞을 때는 용량 여유를 둔 온디맨드 `base`를 함께 잡으세요(5.1절).

### 2.5 태스크 크기 정하기 — JVM과 사이드카

Fargate 사이징의 기준은 "CPU 사용률"이 아니라 **피크 때의 메모리와 지연**입니다. 메모리는 하드 상한이라 넘으면 OOM Kill로 태스크가 `STOPPED`(exit code 137)가 되고, CPU는 태스크 상한 안에서 컨테이너 요청 비율대로 나눠 씁니다.

- Java 21+는 컨테이너 인식(`UseContainerSupport`)이 기본이라 `-XX:MaxRAMPercentage=70~75` 정도로 힙을 잡고 나머지를 메타스페이스·스레드 스택·다이렉트 버퍼에 둡니다. `-Xmx`를 고정 값으로 박으면 태스크 크기를 바꿀 때마다 이미지를 다시 만들어야 합니다.
- 사이드카(로그 라우터, Envoy 프록시, OTel 컬렉터)가 있으면 그 메모리와 CPU도 같은 태스크 안에서 나눕니다. FireLens Fluent Bit 사이드카만 해도 128~256 MiB를 잡아 두는 것이 안전합니다.
- 0.25·0.5 vCPU 태스크는 JVM이 뜨기에 작습니다. Spring Boot 서비스는 최소 1 vCPU·2 GiB에서 시작해 Container Insights의 `MemoryUtilization` 최대값을 보고 줄이세요.
- Container Insights(6.2절)의 태스크별 `MemoryUtilization`·`CpuUtilization`을 2주 정도 모은 뒤 p95를 태스크 크기의 70% 안에 두는 것이 실용적인 목표입니다.

## 3. 무중단 배포 — 내장 Blue/Green·Canary·Linear, 라이프사이클 훅, Circuit Breaker

### 3.1 배포 전략 네 가지

ECS 서비스의 배포 컨트롤러는 `ECS`(기본)와 `EXTERNAL`(CodeDeploy)이 있습니다. 2025~2026년에 추가된 내장 전략은 모두 `ECS` 컨트롤러에서 `deploymentConfiguration.strategy`로 고릅니다.

| 전략 | 트래픽 전환 | 롤백 | 배포 중 자원 | 쓰기 좋은 경우 |
|---|---|---|---|---|
| `ROLLING` (기본) | 새 태스크를 띄우고 구 태스크를 하나씩 교체 | 실패한 태스크를 다시 띄우거나 `ROLLBACK` 요청 | 최대 `maximumPercent`(기본 200%)까지 | 대부분의 일반 서비스, 단순함 |
| `BLUE_GREEN` | Blue·Green을 동시에 띄우고 전환. 테스트 리스너로 검증 가능 | bake time 안이면 Blue로 즉시 되돌림 | 두 배(순간 최대 200%) | 무중단과 즉시 롤백, 배포 전 테스트 트래픽 검증 |
| `CANARY` | 일정 비율(기본 5%)만 Green으로 보내고 bake 뒤 100% | 알람·훅 실패 시 자동 롤백 | 두 배 | 소수 사용자에게 먼저 노출해 위험을 줄일 때 |
| `LINEAR` | 같은 비율(기본 10%)씩 여러 단계로 나눠 100%까지 | 단계별 bake 중 실패 시 롤백 | 두 배 | 부하가 고른 서비스에서 천천히 전환 |

내장 Blue/Green은 2025년 7월 17일 출시돼 **CodeDeploy 없이** ECS 서비스 안에서 동작하고 추가 요금이 없습니다. ALB·NLB·ECS Service Connect·VPC Lattice를 쓰는 서비스에서 동작하고, 롤링은 `minHealthyPercent`(기본 100%)와 `maximumPercent`(기본 200%)로 교체 속도를 제어합니다. 롤링 기본값 `minimumHealthyPercent=100`은 "새 태스크가 건강해질 때까지 구 태스크를 멈추지 않는다"는 뜻이라 무중단이지만, 그만큼 잠시 200% 용량을 씁니다. 비용을 아끼려고 `maximumPercent=100`, `minimumHealthyPercent=50`으로 두면 배포 중 용량이 절반으로 줄어드는 시간이 생깁니다.

### 3.2 내장 Blue/Green — 6단계와 라이프사이클 훅

Blue/Green은 서비스 리비전을 불변으로 두고 Green 리비전을 따로 띄웁니다. 트래픽은 ALB(또는 NLB·Service Connect·Lattice)가 옮기고, ECS는 다음 여섯 단계로 진행합니다.

1. **Preparation** — Blue 옆에 Green 환경을 만들고 준비합니다.
2. **Deployment** — Green 리비전으로 새 태스크를 띄웁니다(Blue는 100% 트래픽 유지).
3. **Testing** — 테스트 리스너·테스트 트래픽으로 Green을 검증합니다.
4. **Traffic shift** — Canary·Linear·All-at-once 방식으로 Green에 프로덕션 트래픽을 옮깁니다.
5. **Monitoring(bake)** — bake time 동안 Blue·Green을 함께 두고 지표·알람·훅을 봅니다. 문제가 보이면 Blue로 롤백합니다.
6. **Completion** — Blue 태스크를 정리합니다.

```mermaid
flowchart TB
  A["PRE_SCALE_UP<br/>훅 · 검증"] --> B["SCALE_UP<br/>Green 태스크 기동<br/>헬스 체크"]
  B --> C["POST_SCALE_UP<br/>훅"]
  C --> D["TEST_TRAFFIC_SHIFT<br/>테스트 리스너로 검증"]
  D --> E["PRE/PRODUCTION_TRAFFIC_SHIFT<br/>Blue → Green 전환"]
  E --> F["BAKE_TIME<br/>Blue·Green 동시 운영"]
  F -->|"알람·훅 실패"| G["롤백 → Blue 유지"]
  F -->|"정상"| H["CLEAN_UP<br/>Blue 종료"]
```

각 단계에는 **라이프사이클 훅**을 붙일 수 있습니다. 훅은 두 종류입니다. **Lambda 훅**은 지정한 Lambda를 호출해 스모크 테스트·메트릭 조회·승인 호출 같은 검증 코드를 돌리고, 실패하면 배포를 실패 처리해 롤백합니다. **Pause 훅**은 배포를 멈추고 사람이 `ContinueServiceDeployment`를 호출할 때까지 기다립니다.

| 라이프사이클 단계 | 의미 | 훅 |
|---|---|---|
| `RECONCILE_SERVICE` | 활성 리비전이 2개 이상일 때 새 배포 시작 전 정리 | 가능 |
| `PRE_SCALE_UP` | Green 시작 전, Blue만 100% 트래픽 | 가능 |
| `SCALE_UP` | Green 태스크 기동 | 불가 |
| `POST_SCALE_UP` | Green 기동 완료, 트래픽은 아직 Blue | 가능 |
| `TEST_TRAFFIC_SHIFT` | 테스트 트래픽을 Green으로 | Lambda만 |
| `POST_TEST_TRAFFIC_SHIFT` | 테스트 트래픽 전환 완료 | 가능 |
| `PRE_PRODUCTION_TRAFFIC_SHIFT` | 각 프로덕션 전환 직전(Canary·Linear에서는 매 단계) | 가능 |
| `PRODUCTION_TRAFFIC_SHIFT` | 프로덕션 트래픽 전환 | Lambda만 |
| `POST_PRODUCTION_TRAFFIC_SHIFT` | 프로덕션 전환 완료 | 가능 |
| `BAKE_TIME` | Blue·Green 동시 운영 | 불가 |
| `CLEAN_UP` | Blue 정리 완료 | 불가 |

시간 제한도 알아 두세요. 각 단계는 최대 **24시간**, pause 훅은 최대 **20,160분(14일)**, 전체 배포는 **30일**입니다. CloudFormation으로 배포하면 전체 36시간 제한이 추가로 붙습니다. NLB를 쓰는 Blue/Green은 `TEST_TRAFFIC_SHIFT`와 `PRODUCTION_TRAFFIC_SHIFT`에 각각 **10분**이 더해집니다. Blue/Green은 배포 중 두 리비전이 동시에 떠 있어 Fargate 비용이 순간적으로 두 배가 되고, Blue 리비전은 `CLEAN_UP`까지 정리되지 않습니다.

### 3.3 Canary와 Linear — 2025년 10월 30일 추가

2025년 10월 30일 ECS에 **Canary**와 **Linear**가 내장되면서 CodeDeploy가 하던 트래픽 분할을 ECS만으로 할 수 있게 됐습니다. 설정은 `deploymentConfiguration`의 `canaryConfiguration`·`linearConfiguration`에 넣습니다.

| 항목 | Canary | Linear |
|---|---|---|
| 비율 | `canaryPercent`(0.1~100, 0.1 단위, 기본 **5.0**) | `stepPercent`(3.0~100, 0.1 단위, 기본 **10.0**) |
| 대기 | `canaryBakeTimeInMinutes`(0~1440분, 기본 **10분**) | `stepBakeTimeInMinutes`(0~1440분, 기본 **6분**), 100% 도달 후에는 미적용 |
| 전환 방식 | 비율만큼 보낸 뒤 한 번에 100% | 같은 비율씩 100%까지 반복 |
| 훅 호출 | `PRODUCTION_TRAFFIC_SHIFT`·`PRE_PRODUCTION_TRAFFIC_SHIFT`가 매 전환 단계마다 호출 | 같음 |
| Express Mode 기본값 | 5%, 3분 bake | — |

```bash
aws ecs update-service --cluster prod --service orders-api \
  --task-definition orders-api:42 \
  --deployment-configuration '{
    "strategy":"CANARY",
    "canaryConfiguration":{"canaryPercent":5.0,"canaryBakeTimeInMinutes":10},
    "alarms":{"alarmNames":["orders-api-5xx","orders-api-p99-latency"],"rollback":true}
  }'
```

Canary는 "5%에게 10분 보여 주고 문제없으면 전부"라 소수 사용자에게 먼저 노출하는 위험을 줄입니다. Linear는 "10% → 20% → … → 100%"처럼 부하를 고르게 나눠 전환하므로, 피크 트래픽이 크고 태스크마다 처리량이 다른 서비스에 잘 맞습니다. 두 전략 모두 `deploymentController`가 `ECS`여야 하고 롤백은 알람·훅·`StopServiceDeployment`로 합니다.

### 3.4 Deployment Circuit Breaker — 2026년 7월 1일부터 임계값을 바꾼다

Deployment Circuit Breaker는 새 태스크가 건강한 상태에 도달하지 못하면 배포를 `FAILED`로 표시하고(롤백 옵션을 켜면) 마지막 성공 배포로 되돌립니다. 판단은 두 단계입니다. **1단계**는 새 태스크가 `RUNNING` 상태로 넘어가는지, **2단계**는 `RUNNING`인 태스크가 ELB 헬스 체크·Cloud Map 헬스 체크·컨테이너 헬스 체크를 통과하는지 봅니다.

2026년 7월 1일부터 실패를 세는 방식과 임계값을 정할 수 있게 됐습니다.

| 설정 | 값 | 의미 |
|---|---|---|
| `resetOnHealthyTask` | `true`(기본) | consecutive 모델. 태스크가 healthy가 되면 실패 카운트를 0으로 되돌림 |
| | `false` | cumulative 모델. healthy 태스크가 중간에 떠도 실패가 누적 |
| `thresholdConfiguration.type` | `BOUNDED_PERCENT`(기본) | `value% × desiredCount`, 결과를 **3~200** 사이로 보정 |
| | `UNBOUNDED_PERCENT` | 상한·하한 없이 비율 적용(값 1~100), 큰 서비스용 |
| | `COUNT` | 원하는 태스크 수와 무관하게 고정 실패 횟수 |
| `value` | 기본 50 | `BOUNDED_PERCENT`·`UNBOUNDED_PERCENT`면 %, `COUNT`면 횟수 |

즉 기본값(`BOUNDED_PERCENT` 50, consecutive)은 desired count가 1이어도 **3번 실패해야** 트리거됩니다. 개발·스테이징처럼 빨리 롤백하고 싶으면 `COUNT` 2 + cumulative로 낮추고, 기동이 불안정한 앱은 기본값이나 더 높은 값으로 두세요.

```bash
aws ecs create-service --cluster prod --service-name orders-api --desired-count 4 \
  --deployment-configuration \
    "deploymentCircuitBreaker={enable=true,rollback=true,resetOnHealthyTask=false,thresholdConfiguration={type=COUNT,value=3}}" \
  --task-definition orders-api:42 --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[subnet-aaa,subnet-bbb],securityGroups=[sg-ccc],assignPublicIp=DISABLED}"
```

수동 롤백은 **2025년 5월 5일** 추가된 `StopServiceDeployment`(`stop-service-deployment --stop-type ROLLBACK`)로 합니다. 알람도 서킷 브레이커도 잡지 못한 실패(응답만 틀리는 버그 등)를 콘솔의 "Roll back" 버튼 한 번으로 마지막 steady state 리비전까지 되돌립니다. 롤백 설정을 안 켠 서비스에서도 동작하고, 상태는 `ROLLBACK_REQUESTED → ROLLBACK_IN_PROGRESS → ROLLBACK_SUCCESSFUL`로 흐릅니다. 헬스 체크와 시작 지연의 기본기는 [Kubernetes Probe·리소스 설계](/posts/k8s-probes-and-resources-design/)와 원리가 같습니다.

## 4. ALB Connection Draining과 Graceful Shutdown — 502를 없애는 종료 순서

### 4.1 태스크가 멈추는 순서

Fargate 태스크의 생명주기는 `RUNNING → DEACTIVATING → STOPPING → STOPPED`입니다. 서비스가 태스크를 멈출 때 ECS는 먼저 **DEACTIVATING**에서 ALB 타깃 그룹 해지(deregister)를 하고, 타깃이 `draining → unused`가 될 때까지 기다립니다. 드레이닝이 끝나면 **STOPPING**으로 넘어가 컨테이너에 `STOPSIGNAL`(기본 `SIGTERM`)을 보내고, `stopTimeout` 동안 기다린 뒤 `SIGKILL`을 보냅니다.

```mermaid
sequenceDiagram
  participant ECS as ECS 서비스
  participant TG as ALB 타깃 그룹
  participant App as 컨테이너
  ECS->>TG: 타깃 해지 요청
  Note over TG: draining 상태 · 새 요청은 다른 태스크로
  TG-->>App: 기존 연결과 진행 중 요청은 계속 처리
  TG-->>ECS: unused 도달 (deregistration delay 경과)
  ECS->>App: SIGTERM 전송
  App-->>App: 그레이스풀 종료 · 최대 stopTimeout
  ECS->>App: SIGKILL 전송 (미종료 시)
  Note over ECS: STOPPED
```

핵심은 **드레이닝이 SIGTERM보다 먼저**라는 점입니다. 그래서 앱이 SIGTERM을 받았을 때는 이미 ALB가 새 요청을 보내지 않습니다. 그런데도 배포 중 502가 난다면 대개 다음 셋 중 하나입니다 — 타깃 하나가 `unused`가 되기 전에 앱이 죽었거나(드레이닝 시간이 너무 짧음), 태스크가 SIGTERM을 받고 진행 중 요청을 버린 채 종료했거나, 새 태스크가 헬스 체크를 통과하지 못한 상태에서(또는 통과 직후 실패해서) 트래픽을 받았을 때입니다.

### 4.2 두 개의 타이머 — deregistration delay와 stopTimeout

| 파라미터 | 위치 | 기본 | 범위 | 비고 |
|---|---|---|---|---|
| `deregistration_delay.timeout_seconds` | ALB 타깃 그룹 | **300초** | 0~3600초 | 진행 중 요청·활성 연결이 없으면 해지는 즉시 완료되지만 상태 표시는 타임아웃까지 `draining` |
| `stopTimeout` | 컨테이너 정의 | **30초** | 2~120초(Fargate) | `SIGTERM` 후 `SIGKILL`까지. Linux 플랫폼 1.3.0+ |
| `healthCheckGracePeriodSeconds` | ECS 서비스 | 0 | — | 새 태스크의 헬스 체크 실패를 무시하는 시작 유예 시간 |
| 헬스 체크 간격·타임아웃·임계값 | ALB 타깃 그룹 | 30초·5초·5회(healthy)·2회(unhealthy) | 타깃 그룹 설정 | JVM 첫 응답이 5초를 넘으면 실패가 쌓임 |
| `idle_timeout.timeout_seconds` | ALB | 60초 | 1~4000초 | ALB가 유휴 keep-alive 연결을 닫는 시간 |

두 타이머는 순서대로 적용됩니다. 최악의 경우 태스크 종료에 걸리는 시간은 **드레이닝(deregistration delay) + stopTimeout**이고, 드레이닝은 "진행 중 요청이 끝날 때까지"라서 드레이닝이 끝나면 앱에 남은 요청은 사실상 없습니다. 그래서 `stopTimeout`은 "드레이닝 뒤에 남은 정리 작업(SIGTERM 처리, 커넥션 풀 닫기, 로그 flush)"에 쓸 시간으로 잡으면 됩니다.

실무 설정은 서비스 성격에 따라 이렇게 나뉩니다.

- **일반 API**(응답 p99 1~2초): 드레이닝 30~60초, `stopTimeout` 30초, 앱의 graceful timeout 20~25초. 기본 300초는 배포가 느려지기만 하니 줄이세요.
- **긴 요청·업로드·스트리밍**(수 분~수십 분): 드레이닝을 가장 긴 요청 시간보다 길게(예: 600초). 이 경우 Fargate Spot은 쓸 수 없습니다(4.3절).
- **빠른 응답만 있는 내부 API**: 드레이닝은 짧게(10~30초) 두되, AWS 문서가 경고하는 5초 같은 값은 긴 요청에서 500대로 이어지므로 주의합니다.

### 4.3 Fargate Spot의 2분 경고 — SIGTERM이 곧 셧다운

Fargate Spot 태스크가 회수될 때는 **2분 전 종료 경고**가 EventBridge 태스크 상태 변경 이벤트로 오고, 동시에 태스크의 컨테이너에 `SIGTERM`이 갑니다. 이 `SIGTERM`은 "드레이닝이 끝난 뒤"가 아니라 **경고와 함께 바로** 옵니다. 게다가 Fargate Spot 태스크는 타깃 그룹 해지가 `STOPPED` 시점까지 보장되지 않을 수 있다는 안내가 남아 있습니다. 그래서 온디맨드 태스크와 같은 순서를 기대하면 안 됩니다.

1. **드레이닝을 120초보다 짧게** — 타깃 그룹의 `deregistration_delay.timeout_seconds`를 60~90초로 둡니다. 2분 안에 해지와 종료가 모두 끝나야 합니다.
2. **SIGTERM 핸들러에서 타깃 해지 보장** — 앱의 SIGTERM 핸들러가 `DeregisterTargets`를 한 번 호출하거나, EventBridge의 태스크 상태 변경 이벤트(`StopCode=TerminationNotice`)로 Lambda를 돌려 해지합니다. 그 뒤 드레이닝 시간만큼 기다렸다가 서버를 닫습니다.
3. **`stopTimeout`은 120초 이하** — Fargate의 상한이 120초라, 경고 시각부터 계산하면 전체 2분 안에 끝내야 합니다.
4. **`base`에 온디맨드 최소 수를 둡니다** — 서비스가 Spot만 쓰면 용량이 부족할 때 태스크가 하나도 안 뜰 수 있습니다(5.1절).

### 4.4 Spring Boot 4와 컨테이너 — SIGTERM이 앱까지 닿게

EC2에서도 마찬가지지만, 컨테이너에서는 **SIGTERM이 Java 프로세스까지 전달되는지**가 먼저입니다.

- **exec form ENTRYPOINT**: `ENTRYPOINT ["java","-jar","/app/app.jar"]`처럼 JSON 배열로 씁니다. 셸 형식(`ENTRYPOINT java -jar ...`)은 `/bin/sh -c`가 PID 1이 되어 SIGTERM을 자식에게 넘기지 않는 경우가 있습니다. `STOPSIGNAL SIGTERM`(기본값)을 그대로 두면 됩니다.
- **Spring Boot 설정**: `server.shutdown: graceful`과 `spring.lifecycle.timeout-per-shutdown-phase: 25s`를 켭니다. 이 값은 `stopTimeout`(예: 30초)보다 짧아야 SIGKILL에 잘리지 않습니다.
- **Tomcat keep-alive와 ALB idle timeout**: Tomcat의 keep-alive 시간이 ALB `idle_timeout`(기본 60초)보다 짧으면, ALB가 재사용하려는 연결을 Tomcat이 이미 닫은 뒤라 간헐적 502가 납니다. `server.tomcat.keep-alive-timeout: 65s`처럼 ALB보다 길게 두거나 ALB idle timeout을 줄이세요.
- **시작 유예**: JVM 기동에 30~60초가 걸리면 `healthCheckGracePeriodSeconds`를 그보다 길게 두고, 헬스 체크는 readiness 경로(`/actuator/health/readiness`)로 엽니다. ALB 헬스 체크는 `healthyThreshold`만큼 연속 성공해야 정상이 되므로, 유예 시간은 "기동 + 헬스 체크 성공"까지를 덮어야 합니다.

```yaml
server:
  shutdown: graceful
  tomcat:
    keep-alive-timeout: 65s
spring:
  lifecycle:
    timeout-per-shutdown-phase: 25s
management:
  endpoint:
    health:
      probes:
        enabled: true
  endpoints:
    web:
      exposure:
        include: health,info,prometheus
```

| 502가 나는 순간 | 확인할 것 | 조치 |
|---|---|---|
| 배포 중 구 태스크에서만 | 드레이닝이 요청보다 짧음, SIGTERM 처리 없음 | 드레이닝 늘리기, graceful shutdown 켜기 |
| 새 태스크가 뜬 직후 | 헬스 체크 경로·유예 시간·안정 임계값 | `healthCheckGracePeriodSeconds`, `healthyThreshold` 조정 |
| 평상시 간헐적 | keep-alive 타임아웃 불일치, 앱이 요청 도중 연결 종료 | Tomcat keep-alive > ALB idle timeout |
| 특정 타깃만 계속 실패 | 컨테이너가 `127.0.0.1`만 listen, 포트 매핑 오류 | `0.0.0.0` 바인딩, 대상 그룹 포트 확인 |
| 배포 중 일부만 | `maximumPercent`·`minimumHealthyPercent`로 용량 부족 | `minHealthyPercent` 100 유지, `maximumPercent` 200 |

## 5. 오토스케일링과 Capacity Provider Strategy — base·weight, Target Tracking

### 5.1 Capacity Provider Strategy — base와 weight

Fargate 클러스터에는 기본으로 `FARGATE`와 `FARGATE_SPOT` capacity provider가 있습니다. 서비스에 적용하는 **capacity provider strategy**는 각 provider에 `base`와 `weight`를 줍니다.

| 필드 | 의미 | 기본값 |
|---|---|---|
| `capacityProvider` | `FARGATE`, `FARGATE_SPOT`, 또는 Managed Instances capacity provider ARN | — |
| `base` | 이 provider에 **최소한** 항상 띄울 태스크 수. `base`가 먼저 채워짐 | 0 |
| `weight` | `base`를 채우고 남은 태스크를 provider끼리 가중치 비율로 분배 | 0 |

예를 들어 `desiredCount=10`에 `FARGATE base=2 weight=1`, `FARGATE_SPOT weight=3`을 주면 태스크 2개는 무조건 온디맨드, 나머지 8개는 1:3으로 나뉘어 온디맨드 2개·Spot 6개가 됩니다. `base`가 있는 provider는 항상 그 수만큼 유지되므로, Spot이 비어도 핵심 용량은 살아 있습니다.

```json
[
  { "capacityProvider": "FARGATE", "base": 2, "weight": 1 },
  { "capacityProvider": "FARGATE_SPOT", "weight": 3 }
]
```

```bash
aws ecs create-service --cluster prod --service-name orders-api \
  --task-definition orders-api:42 --desired-count 10 \
  --capacity-provider-strategy \
    capacityProvider=FARGATE,base=2,weight=1 capacityProvider=FARGATE_SPOT,weight=3 \
  --network-configuration "awsvpcConfiguration={subnets=[subnet-aaa,subnet-bbb],securityGroups=[sg-ccc]}"
```

Terraform에서는 `aws_ecs_service`의 `capacity_provider_strategy` 블록을 반복합니다.

```hcl
resource "aws_ecs_service" "orders" {
  name            = "orders-api"
  cluster         = aws_ecs_cluster.prod.id
  task_definition = aws_ecs_task_definition.orders.arn
  desired_count   = 10

  capacity_provider_strategy {
    capacity_provider = "FARGATE"
    base              = 2
    weight            = 1
  }
  capacity_provider_strategy {
    capacity_provider = "FARGATE_SPOT"
    weight            = 3
  }
}
```

주의할 점은 세 가지입니다. ① `launchType`과 `capacityProviderStrategy`를 **함께** 줄 수 없습니다. ② `base`는 `weight`보다 우선하고, `base`만 있고 `weight=0`인 provider는 초과 태스크를 받지 않습니다. ③ 클러스터 수준의 기본 전략(`defaultCapacityProviderStrategy`)을 두면 서비스마다 반복하지 않아도 되고, Managed Instances를 섞을 때는 그 capacity provider를 클러스터에 연결한 뒤 전략에 넣습니다.

### 5.2 Service Auto Scaling — Target Tracking

ECS 서비스의 오토스케일링은 **Application Auto Scaling**이 합니다. 확장 대상은 `ecs:service:DesiredCount`이고, 최소·최대 태스크 수를 등록한 뒤 타깃 추적(Target Tracking) 정책을 붙입니다.

| 지표 | PredefinedMetricType | 쓰기 좋은 경우 | 주의점 |
|---|---|---|---|
| 서비스 평균 CPU | `ECSServiceAverageCPUUtilization` | CPU가 병목인 일반 서비스 | 메모리 병목은 못 잡음 |
| 서비스 평균 메모리 | `ECSServiceAverageMemoryUtilization` | GC·캐시로 메모리 사용이 높은 JVM | 메모리는 늘어나도 잘 안 줄어듦 |
| 타깃당 요청 수 | `ALBRequestCountPerTarget` | IO 대기 위주라 CPU가 낮은 서비스 | `ResourceLabel`을 `app/<ALB>/<타깃그룹>` 형식으로 정확히 지정 |

```mermaid
flowchart TB
  A["CloudWatch 지표 1분 수집<br/>CPU · 메모리 · 요청 수"] --> B{"타깃값 초과?"}
  B -->|"예"| C["스케일 아웃<br/>태스크 추가 · 쿨다운 없음"]
  B -->|"아니오"| D{"타깃보다 10% 이상 낮음?"}
  D -->|"예 · 스케일 인 쿨다운 경과"| E["스케일 인<br/>기본 쿨다운 300초"]
  D -->|"아니오"| F["유지"]
```

Target Tracking은 올릴 때는 공격적이고, 내릴 때는 보수적입니다. 지표가 타깃을 넘으면 필요한 만큼 바로 늘리지만, 내릴 때는 "한 태스크를 빼면 다시 타깃을 넘을 것 같으면" 줄이지 않고 지표가 타깃보다 **10% 이상 낮게** 유지될 때만 줄입니다. 쿨다운 기본값은 ECS 서비스 기준 **스케일 아웃·스케일 인 모두 300초**이고, 정책을 여러 개 붙이면 **하나라도 아웃 조건이면 아웃, 모두 인 조건이어야 인**합니다.

```bash
aws application-autoscaling register-scalable-target \
  --service-namespace ecs --resource-id service/prod/orders-api \
  --scalable-dimension ecs:service:DesiredCount \
  --min-capacity 4 --max-capacity 40

aws application-autoscaling put-scaling-policy \
  --policy-name orders-api-cpu --policy-type TargetTrackingScaling \
  --service-namespace ecs --resource-id service/prod/orders-api \
  --scalable-dimension ecs:service:DesiredCount \
  --target-tracking-scaling-policy-configuration '{
    "TargetValue": 60.0,
    "PredefinedMetricSpecification": {
      "PredefinedMetricType": "ECSServiceAverageCPUUtilization"
    },
    "ScaleOutCooldown": 60,
    "ScaleInCooldown": 300
  }'

aws application-autoscaling put-scaling-policy \
  --policy-name orders-api-alb --policy-type TargetTrackingScaling \
  --service-namespace ecs --resource-id service/prod/orders-api \
  --scalable-dimension ecs:service:DesiredCount \
  --target-tracking-scaling-policy-configuration '{
    "TargetValue": 800.0,
    "PredefinedMetricSpecification": {
      "PredefinedMetricType": "ALBRequestCountPerTarget",
      "ResourceLabel": "app/orders-alb/1234567890abcdef/targetgroup/orders-tg/abcdef1234567890"
    },
    "ScaleOutCooldown": 60,
    "ScaleInCooldown": 300
  }'
```

실무 팁은 이렇습니다.

- ECS는 1분 간격으로 지표를 보내고, 태스크가 오르는 시간(Fargate 기동 + JVM + 헬스 체크)이 보통 30~90초 걸립니다. 그래서 트래픽이 급하게 몰리면 타깃 추적의 반응이 늦을 수 있습니다. 피크 시각이 정해져 있으면 **Scheduled Scaling**으로 미리 올려 두세요.
- CPU 타깃은 50~60%가 무난합니다. 인스턴스 크기를 키우고 CPU 사용률이 낮게 나오면 `ALBRequestCountPerTarget`으로 지연·요청량 기준을 잡는 편이 정확합니다.
- 스케일 인 직후의 태스크가 잠깐 새 요청을 못 받거나, 긴 작업이 도는 태스크를 보호해야 한다면 `UpdateTaskProtection`(태스크 스케일 인 보호)을 씁니다. `expiresInMinutes`로 보호를 연장할 수 있고, 관리 작업이 끝나면 `ProtectionEnabled=false`로 해제합니다.
- `MinimumHealthyPercent`의 100% 기본값을 유지하면 배포 중 스케일 인과 겹쳐도 구 태스크를 다 남겨 둡니다.

### 5.3 스케일링과 배포·Spot의 상호작용

스케일링은 배포와 같은 `desiredCount`를 쓰기 때문에 서로 영향을 줍니다. `BOUNDED_PERCENT` 서킷 브레이커는 **배포 중 최신 desiredCount**로 임계값을 다시 계산하고(그래서 스케일 아웃 중에는 실패 허용치가 커짐), `maximumPercent`는 실행 중·대기 중인 태스크 수의 상한입니다. Fargate Spot 비중이 큰 서비스는 스케일 아웃할수록 Spot 용량을 더 요구하므로, `base`에 온디맨드 여유를 남기고 `maxCapacity`를 Spot 용량 한계보다 약간 높게 잡아 둡니다. 용량이 부족하면 ECS가 태스크를 PENDING으로 두고 재시도하며, 이 기간에도 CloudWatch `CPUUtilization`은 낮게 보일 수 있습니다.

## 6. 관측성·디버깅, 증상별 트러블슈팅, 체크리스트 12항목

### 6.1 로그 — awslogs와 FireLens

Fargate가 지원하는 로그 드라이버는 `awslogs`, `splunk`, `awsfirelens` 세 가지입니다. 가장 간단한 것은 `awslogs`(CloudWatch Logs)이고, 이름 규칙·필드 가공·여러 목적지 라우팅이 필요하면 **FireLens**(Fluent Bit 사이드카)를 씁니다.

```json
{
  "containerDefinitions": [
    {
      "name": "app",
      "image": "111122223333.dkr.ecr.ap-northeast-2.amazonaws.com/orders-api:42",
      "essential": true,
      "portMappings": [{ "containerPort": 8080 }],
      "stopTimeout": 30,
      "logConfiguration": {
        "logDriver": "awsfirelens",
        "options": {
          "Name": "cloudwatch",
          "region": "ap-northeast-2",
          "log_group_name": "/ecs/orders-api",
          "log_stream_prefix": "app/",
          "auto_create_group": "true"
        }
      }
    },
    {
      "name": "log_router",
      "image": "public.ecr.aws/aws-observability/aws-for-fluent-bit:stable",
      "essential": true,
      "firelensConfiguration": { "type": "fluentbit" },
      "memoryReservation": 128
    }
  ]
}
```

`awslogs`를 쓸 때는 `awslogs-group`, `awslogs-region`, `awslogs-stream-prefix`를 꼭 지정하고, 태스크 실행 역할에 `logs:CreateLogStream`·`logs:PutLogEvents` 권한이 있는지 확인합니다. 로그가 안 보이면 실행 역할 권한이나 로그 그룹 리전이 먼저입니다.

### 6.2 Container Insights와 서비스 지표

**CloudWatch Container Insights**를 켜면 클러스터·서비스·태스크 수준의 CPU·메모리·네트워크·스토리지 지표와 로그가 대시보드로 모입니다. Fargate는 태스크별 `CpuUtilization`, `MemoryUtilization`, `NetworkRxBytes`, `NetworkTxBytes`, `StorageReadBytes`, `StorageWriteBytes`를 내고, 2022년 11월 18일 이후 태스크는 임시 스토리지 예약·사용량도 보고합니다. 세밀한 컨테이너 단위 지표가 필요하면 enhanced observability 옵션(추가 비용)을 검토합니다.

서비스 오토스케일링에 쓰는 ECS 서비스 지표(`CPUUtilization`, `MemoryUtilization`)는 1분 간격으로 따로 게시됩니다. Container Insights가 꺼져 있어도 이 지표는 나오므로, 오토스케일링만 필요하면 Container Insights 전체를 켤 필요는 없습니다.

### 6.3 ECS Exec — SSH 없이 컨테이너 들어가기

**ECS Exec**은 AWS Systems Manager(SSM) 세션을 통해 실행 중인 컨테이너에 셸을 붙입니다. 태스크에 SSH나 배스천 호스트를 열지 않아도 되고, 세션 입출력을 S3나 CloudWatch Logs에 남길 수 있습니다. 조건은 세 가지입니다.

1. 서비스나 태스크에 `enableExecuteCommand`를 켭니다(`aws ecs update-service --enable-execute-command`). 이미 떠 있는 태스크에는 적용되지 않으므로 `--force-new-deployment`로 새 태스크를 띄워야 합니다.
2. 태스크 역할에 `ssmmessages:CreateControlChannel`, `ssmmessages:CreateDataChannel`, `ssmmessages:OpenControlChannel`, `ssmmessages:OpenDataChannel` 권한을 줍니다.
3. 로컬에 Session Manager 플러그인이 설치돼 있어야 합니다.

```bash
aws ecs execute-command --cluster prod --task 0a1b2c3d4e5f \
  --container app --interactive --command "/bin/sh"
```

ECS Exec는 Fargate Linux 태스크에서 주로 쓰고, 프로덕션에서는 누가 언제 접속했는지 CloudTrail·세션 로그로 남겨 두는 것이 좋습니다.

### 6.4 Task Metadata Endpoint v4 — 컨테이너가 자기 정보를 읽는 법

Fargate 태스크 안에는 `ECS_CONTAINER_METADATA_URI_V4` 환경 변수가 있고, 이 주소(`http://169.254.170.2/v4/...`)로 태스크·컨테이너 정보를 읽습니다. 태스크 ID를 로그 상관관계 ID로 쓰거나, 임시 스토리지 사용량·리소스 한도를 앱이 직접 확인할 때 씁니다.

```bash
curl -s "$ECS_CONTAINER_METADATA_URI_V4/task" | jq '{TaskARN, Family, Revision, AvailabilityZone, Limits, containers: [.Containers[] | {Name, Limits, Health}]}'
curl -s "$ECS_CONTAINER_METADATA_URI_V4/task/stats" | jq '.ephemeralStorage'
```

응답에는 `TaskARN`, `Family`, `Revision`, `DesiredStatus`, `Limits`(CPU·메모리), `Containers`(이름·이미지·헬스·리밋), `AvailabilityZone` 등이 들어 있습니다. 이 엔드포인트는 태스크 내부에서만 접근할 수 있고 요청이 몰리면 `429`를 돌려주므로, 매 요청마다 부르지 말고 한 번 읽어 캐시하세요.

### 6.5 진단 명령

```bash
aws ecs describe-services --cluster prod --services orders-api \
  --query 'services[0].{desired:desiredCount,running:runningCount,pending:pendingCount,deployments:deployments[].{status:status,rollout:rolloutState,reason:rolloutStateReason}}'

aws ecs describe-tasks --cluster prod --tasks <task-arn> \
  --query 'tasks[0].{last:lastStatus,stop:stopCode,reason:stoppedReason,containers:containers[].{name:name,exit:exitCode,reason:reason,health:healthStatus}}'

aws elbv2 describe-target-health --target-group-arn <target-group-arn>
aws ecs list-service-deployments --cluster prod --service orders-api
aws logs tail /ecs/orders-api --follow --since 15m
```

### 6.6 증상별 트러블슈팅

| 증상 | 유력 원인 | 확인·조치 |
|---|---|---|
| 태스크 `STOPPED`, exit code 137 | 메모리 OOM Kill 또는 `stopTimeout` 후 SIGKILL | `MemoryUtilization` 최대값, `MaxRAMPercentage` 조정, 태스크 크기 확대 |
| 태스크 `STOPPED`, exit code 143 | SIGTERM으로 정상 종료 | 배포·스케일 인·Spot 회수 시각과 맞는지 확인 |
| 태스크 `STOPPED`, exit code 1 | 앱 기동 실패(설정·DB·환경 변수) | CloudWatch Logs에서 첫 예외 확인, `stoppedReason` |
| `ResourceInitializationError: unable to pull secrets or registry auth` | 실행 역할 부족, 프라이빗 서브넷에서 ECR·Secrets Manager·SSM 엔드포인트 또는 NAT 없음 | 실행 역할 정책과 VPC 엔드포인트 확인 |
| 태스크가 계속 `PENDING` | Fargate Spot 용량 부족, 서브넷 IP 고갈, ENI 한도 | 서비스 이벤트 확인, `base` 온디맨드 추가, 서브넷 CIDR 확인 |
| 배포 중에만 502 | 드레이닝·SIGTERM·헬스 체크 유예 | 4.2~4.4절의 타이머와 graceful shutdown 조정 |
| 평상시 간헐적 502 | keep-alive 타임아웃 불일치, 앱이 연결을 먼저 닫음 | Tomcat keep-alive > ALB idle timeout |
| 새 태스크가 ALB에서 unhealthy | 헬스 체크 경로·포트 불일치, 타임아웃 5초 초과 | `/actuator/health/readiness`, `healthCheckGracePeriodSeconds`, 타임아웃 조정 |
| 배포가 `FAILED`로 빠름 | 서킷 브레이커 임계값이 낮음, 태스크 기동 실패 | `rolloutStateReason`, `thresholdConfiguration` 조정 |
| 스케일 아웃이 안 됨 | 지표가 아직 없음, 쿨다운 300초, `ResourceLabel` 오류, `maxCapacity` 도달 | CloudWatch 지표와 `describe-scalable-targets`, 정책 확인 |
| `No space left on device` | 이미지 + 로그 + `/tmp`가 20 GiB 초과 | `ephemeralStorage` 증설(최대 200 GiB), 로그 로테이션, EFS |
| ECS Exec `TargetNotConnected` | 실행 명령이 태스크에 적용 안 됨, 태스크 역할 권한 부족 | `--force-new-deployment` 후 재시도, `ssmmessages` 권한 확인 |
| 로그가 비어 있음 | 로그 드라이버 옵션 누락, 실행 역할 권한 | `awslogs-group`·리전·스트림 접두사, `logs:PutLogEvents` |

### 6.7 실무 체크리스트 12항목

1. **태스크 크기**: 피크 메모리 p95의 70% 안에 들도록 vCPU·메모리를 정하고, JVM은 `MaxRAMPercentage`를 쓴다.
2. **아키텍처**: arm64(Graviton) 이미지가 있으면 ARM으로 전환해 vCPU·메모리 요금을 약 20% 줄인다.
3. **플랫폼 버전**: Linux `1.4.0` 이상을 쓰고, 1.3.0이 남아 있지 않은지 확인한다.
4. **임시 스토리지**: 이미지와 로그를 포함해 20 GiB로 충분한지 보고, 필요하면 `ephemeralStorage`를 200 GiB 한도 안에서 늘린다.
5. **배포 전략**: 무중단·즉시 롤백이 필요하면 `BLUE_GREEN`, 소수 노출이면 `CANARY`, 점진 전환이면 `LINEAR`를 쓴다.
6. **서킷 브레이커**: `enable=true`·`rollback=true`를 켜고, 서비스 성격에 맞게 `thresholdConfiguration`을 정한다.
7. **알람 롤백**: 배포 설정의 `alarms`에 5xx·지연 알람을 걸어 실패·성능 저하를 자동으로 되돌린다.
8. **드레이닝**: `deregistration_delay.timeout_seconds`를 요청 시간에 맞게(일반 API 30~60초) 조정한다.
9. **SIGTERM**: 컨테이너 `ENTRYPOINT`를 exec form으로, `stopTimeout` 30초·Spring graceful timeout 25초처럼 앱 종료 시간을 맞춘다.
10. **헬스 체크**: readiness 경로, `healthCheckGracePeriodSeconds`, `healthyThreshold`를 기동 시간에 맞춘다.
11. **용량 전략**: `FARGATE` `base` 2 + `FARGATE_SPOT` weight로 온디맨드 최소 수를 보장한다.
12. **관측성**: Container Insights, 로그 드라이버, 오토스케일링 지표(CPU·요청 수)와 5xx 알람을 붙이고, 필요하면 ECS Exec과 Task Metadata v4로 디버깅한다.

Fargate 운영에서 사고는 대개 "느린 배포"와 "배포 중 502"로 좁혀집니다. 태스크 크기와 과금(2~3장)은 한 번 정해 두면 잘 바뀌지 않지만, 배포 전략과 종료 타이머(3~4장)는 서비스가 바뀔 때마다 다시 봐야 합니다. 내장 Blue/Green과 Canary가 생긴 뒤로는 CodeDeploy를 따로 두지 않아도 ECS 안에서 롤백·검증·점진 전환을 끝낼 수 있으니, 새 서비스는 `BLUE_GREEN`이나 `CANARY`를 기본으로 두고 `stopTimeout`·드레이닝·헬스 체크 세 값을 먼저 맞춰 두는 것이 가장 안전한 출발점입니다. 관련 주제로는 [Graceful Shutdown 설계](/posts/graceful-shutdown-design/), [Lambda와 RDS Proxy 연결 설계](/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/), [Kubernetes 오토스케일링](/posts/k8s-autoscaling-hpa-keda-karpenter-design/), [Terraform·OpenTofu IaC](/posts/terraform-opentofu-iac-production-design/)가 이어집니다.
