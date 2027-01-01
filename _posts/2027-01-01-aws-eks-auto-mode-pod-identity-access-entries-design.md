---
layout: post
title: "AWS EKS 실무 설계 — Auto Mode, Pod Identity, Access Entries, Capabilities와 업그레이드 비용까지"
summary: "EKS Auto Mode와 노드 선택, Pod Identity와 IRSA, Access Entries, Capabilities, Kubernetes 버전 지원과 연장 지원 과금까지 2026년 말 공식 문서 기준으로 정리한 실무 설계 가이드입니다."
image: /img/og/aws-eks-auto-mode-pod-identity-access-entries-design.png
image_alt: "AWS EKS 실무 설계 — Auto Mode, Pod Identity, Access Entries, Capabilities와 업그레이드 비용까지"
category: 개발
lang: ko
ref: aws-eks-auto-mode-pod-identity-access-entries-design
---

<dl class="facts">
  <div><dt>표준 지원 기간</dt><dd>14<small>개월</small></dd></div>
  <div><dt>연장 지원 시간당</dt><dd>$0.60</dd></div>
  <div><dt>Auto Mode 노드 수명</dt><dd>21<small>일</small></dd></div>
  <div><dt>IRSA OIDC 한도</dt><dd>100<small>개</small></dd></div>
</dl>

EKS 클러스터 하나를 처음 설계할 때 결정은 생각보다 많습니다. 노드는 누가 패치할지, 파드는 어떤 IAM 역할로 AWS를 호출할지, 사람은 `kubectl` 권한을 어디서 받을지, GitOps 컨트롤러는 어느 노드에서 돌릴지, 그리고 Kubernetes 버전은 언제까지 올리면 되는지를 정해야 합니다. 그런데 2025년 말부터 2026년 말까지 이 다섯 가지 영역이 모두 크게 바뀌었습니다. Auto Mode가 노드 계약 자체를 바꿨고, Capabilities로 Argo CD·ACK·kro가 클러스터 밖으로 나왔고, `aws-auth` ConfigMap은 deprecated가 됐고, Extended Support는 조용히 시간당 $0.60을 청구합니다.

이 글은 2026년 12월 말 기준 공식 문서(`docs.aws.amazon.com/eks/latest/userguide/`, 가격 페이지, What's New, Auto Mode 릴리스 노트)를 확인해, 실무에서 순서대로 마주치는 다섯 가지 결정을 정리합니다. 달러 금액은 특별한 말이 없으면 미국 동부(버지니아 북부, `us-east-1`)의 온디맨드 기준이고, Auto Mode 요금 예시만 가격 페이지 예시를 그대로 따릅니다.

1. 컴퓨트 선택 — EKS Auto Mode vs Managed Node Group/Karpenter vs Fargate, Auto Mode 비용과 2026년 타임라인
2. Pod Identity vs IRSA — 신뢰 정책, 세션 태그 ABAC, 교차 계정 Target IAM Role
3. 클러스터 접근 제어 — Access Entries와 `aws-auth` ConfigMap 마이그레이션, IAM Identity Center
4. EKS Capabilities — 관리형 Argo CD·ACK·kro와 시간당 요금
5. Kubernetes 버전 라이프사이클 — 표준 14개월·연장 12개월, $0.60/h 함정과 롤백
6. 네트워킹·보안·트러블슈팅·체크리스트 12항목

## 1. 컴퓨트 선택 — Auto Mode, Managed Node Group + Karpenter, Fargate

### 1.1 세 선택지 한눈에 비교

EKS의 컴퓨트는 하나만 고르는 것이 아니라 클러스터 안에서 섞을 수 있습니다. 다만 기본값은 하나여야 하니, 관리 범위와 비용, 포기하는 자유를 먼저 표로 정리합니다.

| 항목 | EKS Auto Mode | Managed Node Group + Karpenter | Fargate |
|---|---|---|---|
| 노드 관리 | AWS가 AMI·패치·교체·스케일링까지 운영 | AMI·패치·노드 그룹은 내가, 오토스케일러는 MNG ASG 또는 Karpenter 직접 운영 | 노드 없음. 파드 단위 과금·격리 |
| 추가 요금 | EC2 요금 + 인스턴스 유형별 관리 수수료 | 없음(EC2 요금만) | vCPU·메모리 초당 과금, 최소 1분 |
| OS·AMI | AWS 고정 AMI(Bottlerocket 계열), 커스텀 AMI 불가 | AL2023·Bottlerocket·커스텀 AMI 가능 | AWS 관리형 마이크로VM |
| 노드 접속 | SSH·SSM 불가, 읽기 전용 루트, SELinux | 가능 | 노드 없음 |
| Windows | 지원 안 함 | 지원 | 지원 안 함 |
| GPU·EFA | 지원(NVIDIA·Trainium, DRA는 1.36+) | 지원 | 지원 안 함 |
| Spot·예약 용량 | 기본 풀은 온디맨드, 커스텀 풀에서 Spot·ODCR·Capacity Blocks | 지원 | Spot·Savings Plans로 할인 |
| DaemonSet | 가능(호스트 변경 가정은 검증 필요) | 가능 | 불가 |
| 강한 제약 | 노드 접속·커스텀 AMI·특권 호스트 도구 불가, 노드 최대 수명 21일 | 운영 부담이 나에게 | DaemonSet·GPU·특권 컨테이너·`hostPath` 불가 |

정리하면 Auto Mode는 “노드를 신뢰할 수 있는 어플라이언스로 쓰는 대신 운영을 넘기는” 선택입니다. 노드 OS를 직접 만지거나, Windows나 커스텀 AMI가 필요하거나, 호스트 레벨 보안 에이전트가 `hostPath`·커널 모듈을 요구한다면 Managed Node Group이나 Karpenter가 답입니다. 상시 떠 있고 노드 개념이 필요 없는 작은 서비스라면 Fargate가 가장 단순하지만, DaemonSet·GPU·특권 컨테이너가 없는 경우로 한정됩니다. 오토스케일링 자체(Karpenter·HPA·KEDA의 동작)는 [쿠버네티스 오토스케일링 설계](/posts/k8s-autoscaling-hpa-keda-karpenter-design/)에서 더 깊게 다뤘습니다.

### 1.2 Auto Mode가 실제로 관리하는 것 — 클러스터 밖과 노드 안

Auto Mode를 이해할 때 가장 중요한 구분은 “컨트롤러가 어디서 도는가”입니다. Karpenter(컴퓨트 오토스케일링), AWS Load Balancer Controller, EBS CSI 드라이버, EKS Pod Identity Agent, Node Monitoring Agent는 EKS 컨트롤 플레인과 AWS 소유 인프라에서 돕니다. 우리 클러스터에서 `kubectl get pods`로 보이는 것은 Metrics Server 파드 정도이고, 이 컨트롤러들의 로그를 직접 볼 수 없어 문제가 생기면 AWS Support 케이스로 가야 합니다. 반면 VPC CNI, CoreDNS, kube-proxy, GPU 드라이버·플러그인은 각 노드에서 시스템 프로세스로 돕니다.

그래서 Auto Mode 클러스터에서는 VPC CNI, `kube-proxy`, CoreDNS, EBS CSI, Pod Identity Agent 애드온이 중복이라 설치할 필요가 없습니다. 반대로 Auto Mode 노드와 Managed Node Group을 섞은 클러스터라면 다른 컴퓨트를 위해 이 애드온들이 여전히 필요합니다. AWS가 추가한 안티 어피니티 덕분에 애드온 파드는 지원되는 컴퓨트에만 뜨고, `DescribeAddonVersions`로 애드온·버전별 지원 컴퓨트 유형을 확인할 수 있습니다.

노드의 계약도 일반 EC2와 다릅니다. AMI는 불변으로 취급되고 SELinux 강제 모드와 읽기 전용 루트 파일시스템을 씁니다. SSH·SSM 접속은 막혀 있고, 인스턴스 IAM 역할 변경·루트 볼륨 교체·추가 ENI 연결도 할 수 없습니다. 대신 Spot 중단 알림, EC2 상태 검사 실패, 예약된 유지보수 이벤트를 Auto Mode가 감지해 노드를 자동으로 교체하고(2026년 6월 9일부터 `DescribeInstanceStatus` 폴링 추가), 노드 최대 수명은 **21일**입니다. 이 21일은 보안 패치 주기이자, “노드에 무언가를 수동으로 남겨 둘 수 없다”는 뜻이기도 합니다.

기본으로 두 개의 NodePool(`general-purpose`, `system`)이 생기고, 둘 다 인스턴스 계열을 C·M·R로 제한하고 5세대 이상, 온디맨드만 씁니다. 대신 리소스 `limits`는 걸려 있지 않아서, 버스트가 큰 워크로드는 커스텀 NodePool에 `limits`를 걸어 비용 상한을 두는 편이 안전합니다. 또 Auto Mode는 Access Entries가 필수이고 Access Entries를 끌 수 없습니다. EKS가 자동으로 만드는 `AWSServiceRoleForAmazonEKS` access entry에는 `eks:managed` 그룹이 붙어 있어(2026년 8월 17일 문서화), 관리형 컨트롤러에 추가 RBAC이 필요하면 이 그룹에 `RoleBinding`을 걸어 좁게 부여할 수 있습니다.

커스텀 `NodeClass`를 만들면 노드 역할(IAM Role)도 직접 정합니다. 이때 그 역할로 `EC2` 타입 access entry를 만들고 `AmazonEKSAutoNodePolicy`를 연결해야 노드가 클러스터에 조인합니다. 기본 노드 클래스와 기본 풀을 쓸 때는 이 access entry를 EKS가 알아서 만져 줍니다.

```yaml
apiVersion: eks.amazonaws.com/v1
kind: NodeClass
metadata:
  name: gpu-inference
spec:
  role: eks-node-gpu            # 이 역할로 EC2 타입 access entry + AmazonEKSAutoNodePolicy 필요
  subnetSelectorTerms:
    - tags:
        kubernetes.io/role/internal-elb: "1"
  securityGroupSelectorTerms:
    - tags:
        aws:eks:cluster-name: prod-cluster
  kmsKeyID: arn:aws:kms:ap-northeast-2:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab
  advancedNetworking:
    associatePublicIPAddress: false
---
apiVersion: karpenter.sh/v1
kind: NodePool
metadata:
  name: gpu-inference
spec:
  template:
    spec:
      nodeClassRef:
        group: eks.amazonaws.com
        kind: NodeClass
        name: gpu-inference
      requirements:
        - key: eks.amazonaws.com/instance-category
          operator: In
          values: ["g"]
        - key: karpenter.sh/capacity-type
          operator: In
          values: ["on-demand", "spot"]
  disruption:
    consolidationPolicy: Balanced
  limits:
    cpu: "200"
    memory: 800Gi
```

### 1.3 비용 — EC2 요금 위에 얹히는 관리 수수료

Auto Mode 비용은 세 층입니다. 첫 번째는 다른 EKS 클러스터와 같은 클러스터 요금(표준 지원 버전 시간당 `$0.10`), 두 번째는 EC2 인스턴스 요금, 세 번째가 Auto Mode 관리 수수료입니다. 관리 수수료는 **초 단위 과금·최소 1분**이고, 인스턴스 유형에 따라 다릅니다. 온디맨드·1년/3년 RI·Compute Savings Plans·Spot 같은 EC2 구매 옵션은 EC2 부분에만 적용되고, 관리 수수료는 구매 옵션과 무관하게 부과됩니다. 조직 전체에서 150노드를 넘겨 쓸 계획이면 계정 팀에 문의하라고 안내합니다.

미국 서부(오리건) 가격 페이지 예시를 보면 관리 수수료는 해당 인스턴스 온디맨드 요금의 약 12% 수준입니다.

| 인스턴스 | EC2 시간당 | Auto Mode 시간당 |
|---|---|---|
| c6a.2xlarge | $0.306 | $0.03672 |
| c6a.4xlarge | $0.612 | $0.07344 |
| m5a.2xlarge | $0.344 | $0.04128 |
| m5a.xlarge | $0.172 | $0.02064 |
| 합계 | $1.434 | $0.17208 |

2026년 7월 1일부터 GPU·가속 인스턴스의 관리 수수료가 내렸습니다. G 계열은 35%, P 계열과 AWS Trainium은 60% 인하이며 모든 Auto Mode 클러스터에 자동 적용됩니다(What's New 2026-07-07). GPU 학습·추론을 Auto Mode로 돌리고 있다면 재계산할 이유가 생긴 셈이고, 인하 후에는 같은 예시 기준 12%보다 낮은 비율이 됩니다. 정확한 유형별 단가는 가격 페이지와 Price List API로 확인하는 것이 좋습니다.

Managed Node Group과 오픈소스 Karpenter는 관리 수수료가 없습니다. 컨트롤러·AMI 패치·노드 교체를 직접 운영하는 인건비와 비교해야 합니다. Fargate는 vCPU `$0.04048`·메모리 GB `$0.004445` 시간당(서울 등 리전은 별도 단가), 이미지 pull 시작부터 청구되고 최소 1분입니다. 어느 쪽이든 노드→컨트롤 플레인 교차 AZ 트래픽, NAT 게이트웨이, EBS, 퍼블릭 IPv4, 컨트롤러가 만든 ALB/NLB 요금은 별도로 붙습니다.

### 1.4 Auto Mode 2025~2026년 변경 타임라인

| 날짜 | 변경 |
|---|---|
| 2025-11-19 | G·P·Trn 로컬 NVMe 인스턴스에 SOCI 병렬 풀·압축 해제, 정적 용량 Node Pool |
| 2025-12-19 | Secondary IP 모드(`ipv4PrefixSize: "32"`) — 노드당 16 IP 예약 대신 파드당 1 IP |
| 2026-02-10 | 관리형 컴포넌트 로그를 CloudWatch Logs·S3·Firehose로 전달 |
| 2026-06-03 | Interruptible Capacity Reservations 지원(2분 경고 후 드레인) |
| 2026-07-01 | GPU 관리 수수료 인하 — G 35%, P·Trainium 60% |
| 2026-07-21 | NodeClass 정적 네트워크 인터페이스(EFA) 구성 |
| 2026-10-01 | 신규 1.37 NodePool 기본 `consolidationPolicy: Balanced` |
| 2026-10-12 | `advancedCompute` — kubelet 설정·커널 sysctl·hugepages |
| 2026-10-26 | Gateway API 지원(`HTTPRoute`·`GRPCRoute`·`TCPRoute`·`UDPRoute`) |
| 2026-11-09 | DRA for NVIDIA GPU·EFA, Nitro Sandboxes(`isolated-sandbox`·`confidential-sandbox`) |
| 2026-11-11 | 파드별 Security Groups(`SecurityGroupPolicy`, `eks.amazonaws.com/v1`) |
| 2026-11-17 | Resource Optimization 프리뷰(`ClusterResourceOptimizationPolicy`) |
| 2026-11-23 | EC2 G7(RTX PRO 4500 Blackwell) 지원 |
| 2026-12-14 | Auto Mode 노드 CoreDNS Corefile 커스터마이즈 |

이 중에서 실무에 바로 닿는 세 가지를 짚습니다. 첫째, 1.37부터 새 NodePool의 기본 통합 정책이 `Balanced`입니다. `WhenEmptyOrUnderutilized`는 시간당 1센트라도 절약되면 파드를 쫓아내지만, `Balanced`는 파드 방해 비용과 시간당 절감액을 견줘 남는 경우에만 교체합니다. GitOps 매니페스트에 `consolidationPolicy`를 비워 두면 클러스터에는 `Balanced`가 보이는데 Git에는 값이 없는 상태가 되고, 리소스를 지웠다 다시 만들면 조용히 `Balanced`로 바뀝니다. 명시적으로 적는 편이 안전합니다. 기본 NodePool 두 개는 EKS가 매시간 재조정하므로 필드를 덮어쓸 수 없습니다.

둘째, Resource Optimization(프리뷰)은 K8s 1.36+ Auto Mode 클러스터에서 `ClusterResourceOptimizationPolicy`를 만들면 동작합니다. 기본 `Recommend`는 추천만 만들고, `Apply`는 파드를 **제자리에서(in-place)** 리사이즈하며 Deployment/StatefulSet 템플릿은 건드리지 않아 Argo CD·Flux가 drift를 감지하지 않습니다. CPU는 관측 95백분위가 요청의 약 87%, 메모리는 약 70%가 되게 잡고, 컨테이너당 약 12시간 이력이 필요합니다. 서울(`ap-northeast-2`)을 포함한 7개 리전, 추가 비용 없음, 자동 롤백 없음이 프리뷰의 조건이므로 운영에서는 `Recommend`로 먼저 추천을 보고 `Apply`로 올립니다.

셋째, Security Groups for Pods(2026-11-11)는 `SecurityGroupPolicy`로 파드 라벨·서비스 어카운트 단위로 보안 그룹을 붙입니다. K8s 1.36+, 추가 비용 없음, Auto Mode 전 리전. 다만 API 그룹이 `eks.amazonaws.com/v1`이라 비-Auto Mode 클러스터의 `vpcresources.k8s.aws/v1beta1` `SecurityGroupPolicy`와 스펙이 호환되지 않습니다.

### 1.5 컴퓨트 선택 flowchart

```mermaid
flowchart TB
  S["클러스터 컴퓨트 선택"] --> Q1{"Windows 노드가 필요한가"}
  Q1 -->|"예"| M["Managed Node Group"]
  Q1 -->|"아니오"| Q2{"GPU·EFA 추론·학습인가"}
  Q2 -->|"예"| A1["Auto Mode 커스텀 NodePool"]
  Q2 -->|"아니오"| Q3{"SSH·커스텀 AMI·호스트 제어"}
  Q3 -->|"예"| K["MNG·Karpenter 직접 운영"]
  Q3 -->|"아니오"| Q4{"운영 인력·버스트 예측"}
  Q4 -->|"여유 있음"| A2["Auto Mode 기본 NodePool"]
  Q4 -->|"단순 상시 서비스"| F["Fargate 검토"]
```

## 2. Pod Identity vs IRSA

### 2.1 무엇이 다른가 — 표로 먼저 비교

파드에 AWS 권한을 주는 두 방법은 “누가 역할을 신뢰하는가”에서 갈립니다. IRSA는 클러스터마다 OIDC 공급자를 만들고 그 주체를 역할의 신뢰 정책에 적습니다. Pod Identity는 AWS 서비스 주체 `pods.eks.amazonaws.com` 하나를 역할이 신뢰하고, 어떤 클러스터·네임스페이스·서비스 어카운트에 연결할지는 EKS의 연결(association)이 정합니다.

| 항목 | EKS Pod Identity | IRSA |
|---|---|---|
| 신뢰 정책 주체 | `pods.eks.amazonaws.com`, `sts:AssumeRole`·`sts:TagSession` | 클러스터별 OIDC 공급자 ARN |
| 클러스터 확장 | OIDC 공급자 없음. 계정당 OIDC 100개 한도 무관 | IAM OIDC 공급자 계정당 기본 100개 |
| 역할 재사용 | 신뢰 정책 한 번 설정 후 모든 클러스터에서 재사용 | 클러스터마다 신뢰 정책에 OIDC 주체 추가 |
| 신뢰 정책 크기 | 서비스 어카운트별 조건을 적지 않음 | 기본 2048자 → 보통 4개, 늘려도 최대 8개 관계 |
| 자격 증명 경로 | Pod Identity Agent → EKS Auth `AssumeRoleForPodIdentity` | 파드 SDK가 STS `AssumeRoleWithWebIdentity` 직접 호출 |
| STS 스로틀링 | 파드가 STS를 부르지 않음 | SDK 로직에 따라 호출이 늘고 스로틀링 가능 |
| 세션 태그·ABAC | 6종 세션 태그 자동 부착 | 세션 태그 미지원 |
| 사용 환경 | Amazon EKS 전용 | EKS, EKS Anywhere, ROSA, EC2 자체 관리 K8s |

공식 문서는 가능하면 Pod Identity를 쓰라고 권합니다. 다만 EKS 밖 클러스터(온프레미스·다른 클라우드·ROSA)와 자격 증명을 공유해야 하거나, 아직 Pod Identity를 지원하지 않는 SDK·에이전트가 있다면 IRSA가 남습니다.

### 2.2 Pod Identity는 어떻게 자격 증명을 나눠 주나

서비스 어카운트에 연결(association)을 만들면 EKS가 파드 매니페스트에 환경 변수 두 개(`AWS_CONTAINER_CREDENTIALS_FULL_URI=http://169.254.170.23/v1/credentials`, `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE`)와 프로젝션 토큰 볼륨을 자동으로 넣습니다. 프로젝션 토큰은 audience가 `pods.eks.amazonaws.com`이고 만료가 24시간(86400초)입니다. 노드에서 도는 Pod Identity Agent DaemonSet이 그 토큰을 받아 EKS Auth API의 `AssumeRoleForPodIdentity`를 호출하고, EKS Auth가 IAM STS로 역할을 대신 수임해 노드 단위로 자격 증명을 캐시해 각 파드 SDK에 넘깁니다. 파드 하나하나가 STS를 호출하던 IRSA와 달리 호출량이 노드 단위로 줄어듭니다.

```mermaid
sequenceDiagram
  participant SDK as 파드 AWS SDK
  participant Agent as Pod Identity Agent
  participant Auth as EKS Auth API
  participant STS as IAM STS
  SDK->>Agent: GET /v1/credentials 169.254.170.23
  Agent->>Auth: AssumeRoleForPodIdentity
  Auth->>STS: AssumeRole + TagSession
  STS-->>Auth: 임시 자격 증명
  Auth-->>Agent: 자격 증명 + 만료 시각
  Agent-->>SDK: AccessKey·Secret·Token
```

운영에서 알아야 할 제약이 몇 가지 있습니다. 클러스터당 연결은 최대 5,000개이고, 서비스 어카운트 하나에는 클러스터와 **같은 계정**의 역할 하나만 연결할 수 있습니다. 연결은 결국적 일관성(수 초 지연)이 있어 기동 경로에서 만들지 말고, 프록시를 쓰는 파드는 `no_proxy`에 `169.254.170.23`(IPv6는 `fd00:ec2::23`)을 넣어야 합니다. Agent는 호스트 네트워크로 80·2703 포트를 쓰고, Auto Mode 클러스터에는 Agent를 따로 설치할 필요가 없습니다. Nitro Sandboxes 안에서도 자격 증명 엔드포인트가 그대로 동작합니다.

### 2.3 ABAC 세션 태그 6종과 `PackedPolicyTooLarge`

Pod Identity가 IRSA와 가장 크게 갈리는 지점은 세션 태그입니다. 역할을 수임할 때 여섯 개의 세션 태그가 자동으로 붙습니다 — `eks-cluster-arn`, `eks-cluster-name`, `kubernetes-namespace`, `kubernetes-service-account`, `kubernetes-pod-name`, `kubernetes-pod-uid`. 정책에서는 `${aws:PrincipalTag/kubernetes-namespace}`처럼 참조합니다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject"],
      "Resource": "arn:aws:s3:::team-data/*",
      "Condition": {
        "StringEquals": {
          "s3:ExistingObjectTag/kubernetes-namespace": "${aws:PrincipalTag/kubernetes-namespace}"
        }
      }
    }
  ]
}
```

이 태그들은 전이성이 있어서 파드가 다른 계정의 역할로 `AssumeRole`을 할 때도 그대로 넘어갑니다. 그래서 역할 하나를 여러 서비스 어카운트가 공유하면서 태그 조건으로 권한을 갈라 쓸 수 있습니다. 반대로 Pod Identity가 임의의 커스텀 세션 태그를 더 붙일 수는 없고, 연결 리소스의 태그는 최대 50개, STS 세션 태그도 세션당 최대 50개입니다. 세션 태그가 역할 태그와 키가 겹치면 세션 태그가 이깁니다.

함정은 크기 제한입니다. AWS STS는 인라인 세션 정책, 관리형 정책 ARN, 세션 태그를 모두 압축한 이진 형식으로 받는데 여기에 별도 상한이 있어서, 세션 태그 여섯 개까지 더하면 정책이 큰 역할에서 `PackedPolicyTooLarge` 오류가 납니다. 해결책은 연결에서 세션 태그를 끄는 것입니다(`disableSessionTags`, CLI는 `--disable-session-tags`). 2026년 3월 추가된 연결별 세션 정책(`policy`)을 쓰려면 세션 태그와 함께 쓸 수 없습니다(같은 이유로 STS 크기 제한). 즉 `policy`를 지정하는 순간 `--disable-session-tags`가 필수이고, 이 조합을 빠뜨리면 API 호출 단계에서 `PackedPolicyTooLarge`로 거절됩니다. 세션 정책은 역할 권한과 교집합으로 동작해, 공용 역할을 쓰면서 서비스별로 권한을 더 좁힐 때 유용합니다.

### 2.4 교차 계정 — Target IAM Role과 역할 체인

다른 계정의 S3·RDS에 접근해야 할 때 Pod Identity는 **Target IAM Role**을 지원합니다. 연결에 두 역할을 넣습니다. `roleArn`은 클러스터와 같은 계정의 역할이어야 하고(IAM `PassRole`은 전달하는 주체와 역할이 같은 계정에 있어야 함), `targetRoleArn`은 같은 계정이든 다른 계정이든 됩니다. EKS는 먼저 `roleArn`을 수임하고, 그 자격 증명으로 다시 `targetRoleArn`을 수임하는 역할 체인을 한 번에 처리합니다.

대상 계정의 Target Role 신뢰 정책은 원본 계정 루트를 신뢰하되, `sts:AssumeRole`·`sts:TagSession`에 조건을 겁니다. 세션 태그가 켜져 있으면 `aws:RequestTag/eks-cluster-arn`, `aws:RequestTag/kubernetes-namespace`, `aws:RequestTag/kubernetes-service-account`와 `aws:PrincipalARN`으로 좁힙니다. 세션 태그를 껐다면 대신 `sts:ExternalId`가 `리전/계정/클러스터/네임스페이스/서비스어카운트` 형식으로 설정됩니다. 원본 역할에는 대상 역할 ARN을 리소스로 `sts:AssumeRole`·`sts:TagSession` 권한을 추가해야 합니다. 연결에 세션 정책도 함께 걸면 그 정책은 원본 역할이 아니라 **대상 역할** 권한에만 적용됩니다.

```bash
# 원본 계정(클러스터 계정)에서 실행 — 역할 체인 연결 하나로 교차 계정 접근
aws eks create-pod-identity-association \
  --cluster-name prod-cluster \
  --namespace payments \
  --service-account payments-api \
  --role-arn arn:aws:iam::111122223333:role/eks-pod-identity-primary \
  --target-role-arn arn:aws:iam::222233334444:role/eks-pod-identity-data \
  --region ap-northeast-2

# 세션 정책으로 대상 역할 권한을 더 좁힐 때 (세션 태그는 꺼야 한다)
aws eks update-pod-identity-association \
  --cluster-name prod-cluster \
  --association-id a1b2c3d4-0000-0000-0000-000000000000 \
  --policy '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":"s3:GetObject","Resource":"arn:aws:s3:::partner-data/*"}]}' \
  --disable-session-tags \
  --region ap-northeast-2
```

### 2.5 IRSA에서 Pod Identity로 옮기는 순서

기본 자격 증명 체인에서 기존 자격 증명(예: 노드 역할)이 더 앞에 있으면 Pod Identity 연결을 만들어도 당분간은 기존 자격 증명이 쓰입니다. 그래서 안전한 이전 순서는 “연결을 먼저 만들고, 기존 자격 증명을 나중에 치우는” 방식입니다.

1. 역할 신뢰 정책에 `pods.eks.amazonaws.com` 주체와 `sts:AssumeRole`·`sts:TagSession`을 추가합니다(기존 OIDC 주체는 일단 남겨 둡니다).
2. 서비스 어카운트와 같은 네임스페이스·이름으로 Pod Identity 연결을 만듭니다.
3. 파드를 재시작해 `AWS_CONTAINER_CREDENTIALS_FULL_URI` 환경 변수가 들어갔는지, CloudTrail에 `AssumeRoleForPodIdentity`가 찍히는지 확인합니다.
4. 서비스 어카운트의 `eks.amazonaws.com/role-arn` 어노테이션을 제거하고, 신뢰 정책에서 OIDC 주체를 지웁니다.
5. 클러스터들에서 IRSA가 완전히 빠지면 그 클러스터의 IAM OIDC 공급자를 정리합니다(계정 한도 100개 회수).

## 3. 클러스터 접근 제어 — Access Entries vs `aws-auth` ConfigMap

### 3.1 인증 모드는 앞으로만 간다

클러스터에는 세 가지 인증 모드가 있습니다. `CONFIG_MAP`은 `aws-auth` ConfigMap만, `API_AND_CONFIG_MAP`은 둘 다, `API`는 Access Entries만 씁니다. `aws-auth` ConfigMap 기반 접근 관리는 deprecated이고, EKS 모범 사례 문서도 CAM(Cluster Access Management) API로 대체하라고 적습니다.

- Access Entries를 한 번 켜면 **끌 수 없습니다.** `API`로 바꾸면 `API_AND_CONFIG_MAP`이나 `CONFIG_MAP`으로 되돌아갈 수 없습니다.
- 반대로 ConfigMap 방식은 클러스터 생성 시에만 켤 수 있고, 생성 때 껐다면 나중에 켤 수 없습니다.
- Auto Mode 클러스터는 Access Entries가 필수이고 끌 수 없으며, ConfigMap은 선택적으로 켤 수 있습니다.
- Auto Mode가 쓰는 access entry는 EKS가 자동 구성하며 사용자가 수정할 수 없습니다.

### 3.2 같은 주체가 양쪽에 있으면 Access Entry가 이긴다

`API_AND_CONFIG_MAP` 모드에서 같은 IAM 주체(역할)의 매핑이 `aws-auth` ConfigMap과 Access Entry 양쪽에 있으면 **Access Entry의 매핑이 인증에 쓰입니다.** 두 저장소는 별개라 CLI로 Access Entry를 만들어도 ConfigMap은 갱신되지 않습니다. 그래서 마이그레이션 중에는 같은 IAM 역할에 두 개의 서로 다른 그룹이 걸려 있지 않은지, 그리고 EKS가 Managed Node Group·Fargate 프로필용으로 ConfigMap에 자동으로 넣은 엔트리를 지울 때는 동등한 Access Entry가 있는지 반드시 확인해야 합니다. 후자를 안 확인하고 지우면 클러스터가 망가집니다.

### 3.3 Access Entry의 구조와 예약 접두사

Access Entry는 IAM 주체 하나와 일대일입니다. 한 IAM 주체는 Access Entry 두 개에 들어갈 수 없고, 만든 뒤에는 IAM 주체(ARN)와 타입을 바꿀 수 없습니다. 타입은 권한이 아니라 “무엇을 위한 주체인가”를 나타냅니다.

| 타입 | 용도 | 자동 사용자 이름 |
|---|---|---|
| `STANDARD` | 일반 사용자·역할(기본값). 다른 계정 ARN도 가능 | 역할이면 `arn:aws:sts::…:assumed-role/역할/세션이름` |
| `EC2_LINUX` | Linux·Bottlerocket 자체 관리 노드 역할 | `system:node:` + 프라이빗 DNS 이름 |
| `EC2_WINDOWS` | Windows 자체 관리 노드 역할 | `system:node:` + 프라이빗 DNS 이름 |
| `EC2` | Auto Mode 커스텀 NodeClass, 인스턴스 ID를 노드 이름으로 쓰는 자체 관리 노드 | `system:node:` + 세션 이름 |
| `FARGATE_LINUX` | Fargate 프로필 | `system:node:` + 세션 이름 |
| `HYBRID_LINUX` | 하이브리드 노드 | `system:node:` + 세션 이름 |

Managed Node Group과 Fargate 프로필용 Access Entry는 만들 필요가 없습니다. EKS가 알아서 만들거나 갱신합니다. 그리고 Access Entry의 사용자 이름과 그룹 이름은 `system:`, `eks:`, `aws:`, `amazon:`, `iam:`으로 시작할 수 없습니다. 예전 `aws-auth`의 `system:masters` 그룹을 그대로 옮길 수 없는 이유가 이것이고, 관리자는 `STANDARD` 타입에 그룹 없이 `AmazonEKSClusterAdminPolicy`를 연결하고, 노드 역할은 `EC2_LINUX`·`EC2_WINDOWS`(Auto Mode 커스텀 노드는 `EC2`) 타입으로 만듭니다. 사용자 이름에 `SessionName` 자리표시자를 넣으려면 앞에 콜론이 있어야 합니다. Access Entry는 서비스 연결 역할(ARN에 `aws-service-role`이 들어간 역할)을 주체로 받지 않으며, IAM 주체를 지웠다가 같은 ARN으로 다시 만들면 `roleID`가 달라져 그 엔트리는 동작하지 않으므로 함께 지우는 것이 원칙입니다.

### 3.4 Access Policy — 여섯 개의 이름과 세 가지 함정

Access Policy는 IAM 정책이 아니라 쿠버네티스 권한 묶음입니다. API로 내용을 볼 수 없고 내용을 수정하거나 새로 만들 수도 없습니다. 대표적인 것들은 이렇습니다.

| 정책 | 권한 범위 | 전형적 범위 |
|---|---|---|
| `AmazonEKSClusterAdminPolicy` | 클러스터 관리자(`*` 리소스·`*` 동작) | 클러스터 |
| `AmazonEKSAdminPolicy` | 특정 네임스페이스 관리자 | 네임스페이스 |
| `AmazonEKSEditPolicy` | 리소스 편집(읽기·쓰기) | 네임스페이스 |
| `AmazonEKSViewPolicy` | 대부분의 리소스 조회 | 네임스페이스 |
| `AmazonEKSAdminViewPolicy` | 모든 리소스 조회 — **Secret 포함** | 네임스페이스·클러스터 |
| `AmazonEKSAutoNodePolicy` | Auto Mode 노드 컴포넌트(kube-proxy·ipamd·coredns·EBS CSI 등) | 클러스터 |

함정이 셋 있습니다. 첫째, `kubectl auth can-i --list`는 Access Policy로 받은 권한을 보여 주지 않습니다. 권한이 없다고 오해하지 말고 `aws eks list-associated-access-policies`로 확인합니다. 둘째, 쿠버네티스의 RBAC 권한 상승 방지 검사는 RBAC으로 받은 권한만 세기 때문에, Access Policy만 가진 주체는 자기가 가진 권한을 부여하는 `Role`·`ClusterRole`·바인딩을 만들지 못합니다(`AmazonEKSClusterAdminPolicy`는 `escalate`·`bind`을 포함해 예외). RBAC 객체를 관리하게 하려면 Access Entry에 그룹 이름을 지정해 RBAC으로 권한을 주어야 합니다. 셋째, `kubectl --as`로 다른 사용자를 사칭하면 RBAC만 평가되어 Access Policy 권한이 사라집니다.

정책 범위는 클러스터 전체 아니면 네임스페이스 목록이며, 네임스페이스에는 `dev-*` 같은 와일드카드를 쓸 수 있습니다. IAM 정책에서 `eks:namespaces` 조건 키로 범위를 좁힐 때는 거부 목록이 아니라 허용 목록을 써야 합니다(값을 문자열 그대로 비교하므로 `kube-system` 거부가 `kube-*`나 클러스터 범위를 막지 못합니다).

### 3.5 `aws-auth` ConfigMap에서 옮기는 절차

```mermaid
flowchart TB
  S["aws-auth ConfigMap 사용 중"] --> E["eksctl get iamidentitymapping"]
  E --> F["eksctl migrate-to-access-entry"]
  F --> T{"대상 인증 모드"}
  T -->|"API_AND_CONFIG_MAP"| P["ConfigMap 유지·양쪽 병행"]
  T -->|"API"| D["ConfigMap 삭제"]
  P --> N["노드 역할: EC2_LINUX 타입"]
  D --> N
  N --> A["관리자: STANDARD + 정책"]
  A --> V["kubectl auth can-i로 검증"]
```

```bash
# 1) 현재 매핑 확인 — system:node·관리자·사용자 매핑이 전부 보인다
eksctl get iamidentitymapping --cluster prod-cluster

# 2) 한 번에 마이그레이션 (eksctl 0.215.0+)
#    --target-authentication-mode API 면 ConfigMap까지 삭제, API_AND_CONFIG_MAP 이면 보존
eksctl utils migrate-to-access-entry \
  --cluster prod-cluster \
  --target-authentication-mode API_AND_CONFIG_MAP

# 3) 관리자 역할: STANDARD + 클러스터 관리자 정책
aws eks create-access-entry --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/EKS-prod-cluster-Admins \
  --type STANDARD

aws eks associate-access-policy --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/EKS-prod-cluster-Admins \
  --policy-arn arn:aws:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy \
  --access-scope type=cluster

# 4) Auto Mode 커스텀 노드 역할: EC2 타입 + AmazonEKSAutoNodePolicy
aws eks create-access-entry --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/eks-node-custom --type EC2
aws eks associate-access-policy --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/eks-node-custom \
  --policy-arn arn:aws:eks::aws:cluster-access-policy/AmazonEKSAutoNodePolicy \
  --access-scope type=cluster
```

`eksctl utils migrate-to-access-entry --target-authentication-mode API`는 ConfigMap에 다음 제약이 하나라도 있으면 인증 모드를 `API`로 바꾸지 않습니다. 계정 수준 아이덴티티 매핑(노드 역할 전체를 한 번에 매핑하는 방식), `system:masters`·`system:bootstrappers`·`system:nodes`를 뺀 `system:` 접두사 그룹에 매핑된 주체, 서비스 연결 역할 매핑입니다. 이런 매핑이 있으면 먼저 정리하거나, `API_AND_CONFIG_MAP` 상태로 두고 하나씩 옮깁니다.

### 3.6 IAM Identity Center 연동

사람의 접근은 IAM Identity Center(옛 AWS SSO) 권한 세트 역할로 통일하는 것이 요즘 표준입니다. Identity Center는 사용자·그룹을 권한 세트에 매핑하고, 사용자는 그 권한 세트 역할을 Assume해 AWS CLI 프로필로 로그인합니다. EKS에서는 그 역할의 ARN을 Access Entry의 주체로 넣으면 됩니다. 이때 **역할 ARN에서 경로를 빼고** 넣는 것이 핵심입니다. `arn:aws:iam::111122223333:role/aws-reserved/sso.amazonaws.com/ap-northeast-2/AWSReservedSSO_PlatformAdmin_0a1b...`라면 `arn:aws:iam::111122223333:role/AWSReservedSSO_PlatformAdmin_0a1b...`로 적습니다. Access Entry는 경로가 있는 ARN 자체는 받지만, Identity Center 사용자가 도구에서 들고 오는 ARN이 경로 없는 형태라 둘이 어긋나면 매핑이 안 됩니다.

```bash
# Identity Center 프로필로 kubeconfig 생성 → 인증 모드 확인
aws eks update-kubeconfig --name prod-cluster --profile platform-admin
aws eks describe-cluster --name prod-cluster \
  --query 'cluster.accessConfig.authenticationMode' --output text
```

## 4. EKS Capabilities — 관리형 Argo CD, ACK, kro

### 4.1 클러스터 밖에서 도는 플랫폼 기능

EKS Capabilities는 2025년 11월 30일 GA된 기능으로, Argo CD(CD), ACK(AWS 리소스 관리), kro(Kube Resource Orchestrator)를 클러스터 노드 밖 AWS가 소유한 인프라에서 돌려 줍니다. 흔히 “컨트롤러를 클러스터에서 밖으로 뺀 것”으로 설명합니다. AWS가 스케일링·패치·업그레이드를 맡기고, 필요한 CRD를 클러스터에 자동으로 설치합니다. 워커 노드 CPU·메모리·IP를 쓰지 않아 용량 계획에서 빠집니다.

- 클러스터당 **타입별로 하나**만 만들 수 있습니다(Argo CD 하나, ACK 하나, kro 하나). 셋은 독립이고 골라서 켭니다.
- EKS가 제공되는 모든 상용 리전(서울 포함)에서 쓸 수 있고, GovCloud·중국 리전은 제외입니다.
- 각 capability는 IAM Capability Role(신뢰 주체 `capabilities.eks.amazonaws.com`, `sts:AssumeRole`·`sts:TagSession`)을 가지고, 클러스터 안 권한은 Kubernetes RBAC과 EKS access policy가 맡습니다. IAM과 RBAC이 “한쪽씩” 나눠 가진 구조입니다.
- 작업을 만들 때 `--delete-propagation-policy RETAIN`이 필수입니다. capability를 지워도 클러스터의 Application과 배포된 워크로드는 남습니다.

### 4.2 세 가지 기능 비교

| 항목 | Argo CD | ACK | kro |
|---|---|---|---|
| 하는 일 | Git 저장소를 소스로 Application 동기화·드리프트 교정, 멀티클러스터 | 50개 이상 AWS 서비스(200+ CRD)를 쿠버네티스 CR로 관리 | `ResourceGraphDefinition`으로 여러 리소스를 묶은 커스텀 API 생성 |
| 인증·권한 | IAM Identity Center 필수, 전역 역할 ADMIN·EDITOR·VIEWER + 프로젝트 역할 | Capability IAM Role + Kubernetes RBAC | Capability IAM Role은 신뢰 전용, 리소스 권한은 access entry 정책 |
| 주요 한도 | capability당 Application 3,000개, 원격 클러스터 100개, Application당 리소스 150개, Identity Center 신원 1,000개 | 관리하는 리소스 수만큼 과금, 서비스별 CRD | RGD당 리소스 64개 |
| 특징 | 로컬 클러스터도 등록 필요, UI·CLI·API 제공 | 교차 계정·교차 리전, 읽기 전용 리소스와 read-only adoption | CEL 식·조건부 리소스·DAG 의존성 자동 추론 |

Argo CD는 Identity Center로만 로그인할 수 있고 로컬 사용자는 없습니다. 전역 역할(ADMIN·EDITOR·VIEWER)은 Argo CD 자체에 대한 권한이라, EDITOR와 VIEWER는 프로젝트 역할을 따로 매핑하지 않으면 Application을 보지 못합니다. 하나의 Argo CD 인스턴스에서 여러 클러스터에 배포하려면 대상 클러스터마다 클러스터 시크릿을 등록하고, 그 클러스터에 Argo CD 역할의 access entry를 만들어 권한을 줍니다. 원격 클러스터의 access entry는 자동이 아니라 수동으로 만들어야 합니다.

kro는 2026년 11월 기준 `kro.run/v1alpha1`의 `ResourceGraphDefinition`(RGD) 하나를 주요 리소스로 씁니다. RGD를 만들 때 CEL 문법, 스키마 타입, 필드 존재, 순환 의존성을 생성 시점에 검증하고, 리소스 간 참조로 의존성 DAG를 자동 추론해 위상 순서대로 만들고 역순으로 지웁니다. `includeWhen`으로 조건부 리소스를 켜고 끌 수 있지만 `schema.spec` 필드만 참조할 수 있습니다. kro는 선언적이지 않은 런타임 로직이 필요하거나, 리소스가 하나뿐이거나 의존성이 없는 경우에는 권하지 않습니다. 또 RGD에 내장 버전 관리가 없어 호환되지 않는 변경은 이름을 바꾼 새 RGD로 만들고 인스턴스를 옮겨야 하며, RGD당 64개 리소스라는 천장이 있습니다. capability를 만들면 EKS가 `AmazonEKSKROPolicy`가 붙은 access entry를 자동으로 만들어 주지만, RGD가 Deployment·Service·ACK 리소스를 실제로 만들 권한은 최소 권한 원칙에 따라 따로 줘야 합니다(개발 편의로 `AmazonEKSClusterAdminPolicy`를 붙이는 것은 프로덕션에 쓰면 안 됩니다).

### 4.3 Capabilities 요금 — 기본 시간당 + 리소스 시간당

Capabilities 요금은 두 축입니다. capability가 켜져 있는 시간에 대한 기본 요금과, 그 capability가 관리하는 리소스 수에 비례하는 사용 요금입니다. 모두 시간 단위로 과금되고 최소 약정이나 선불이 없습니다. 가격 페이지 예시(`us-east-1`, 730시간/월) 기준 단가는 이렇습니다.

| Capability | 기본 시간당 | 사용 시간당 | 월 예시(730h) |
|---|---|---|---|
| Argo CD | $0.03 | Application당 $0.0015 | 앱 100개면 $21.90 + $109.50 = $131.40 |
| ACK | $0.005 | AWS 리소스당 $0.00005 | 리소스 1,000개면 $3.65 + $36.50 = $40.15 |
| kro | $0.005 | RGD 인스턴스당 $0.00005 | RGD 1,000개면 $3.65 + $36.50 = $40.15 |

셋을 다 켜고 위 규모로 쓰면 월 `$211.70`입니다. Argo CD Application은 **대상 클러스터 배포마다** 하나로 셉니다. Application 하나를 클러스터 5개에 배포하면 5개로 과금되고, ApplicationSet이 만들어 내는 Application도 각각 셉니다. 리소스 수가 곧 비용이므로, 커스텀 컨트롤러를 직접 운영할 때의 노드·인건비와 비교하되 “관리 개체가 많아질수록 관리형이 비싸진다”는 점을 염두에 둡니다. Capabilities 비용은 Cost Explorer와 CUR에서 태그로 클러스터 요금과 따로 추적할 수 있습니다.

### 4.4 예제 — Argo CD capability와 kro RGD

```bash
# 1) capability 역할 신뢰 정책 → 역할 생성
cat > argocd-trust-policy.json <<'EOF'
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Principal": { "Service": "capabilities.eks.amazonaws.com" },
    "Action": ["sts:AssumeRole", "sts:TagSession"]
  }]
}
EOF
aws iam create-role --role-name ArgoCDCapabilityRole \
  --assume-role-policy-document file://argocd-trust-policy.json

# 2) Argo CD capability 생성 — Identity Center 인스턴스와 RBAC 매핑 필수
aws eks create-capability \
  --cluster-name prod-cluster \
  --capability-name prod-argocd \
  --type ARGOCD \
  --role-arn arn:aws:iam::111122223333:role/ArgoCDCapabilityRole \
  --delete-propagation-policy RETAIN \
  --configuration '{
    "argoCd": {
      "namespace": "argocd",
      "awsIdc": {
        "idcInstanceArn": "arn:aws:sso:::instance/ssoins-0123456789abcdef0",
        "idcRegion": "ap-northeast-2"
      },
      "rbacRoleMappings": [{
        "role": "ADMIN",
        "identities": [{ "id": "a1b2c3d4-5678-90ab-cdef-0123456789ab", "type": "SSO_GROUP" }]
      }]
    }
  }'

# 3) 상태가 ACTIVE인지 확인
aws eks describe-capability --cluster-name prod-cluster \
  --capability-name prod-argocd --query 'capability.status' --output text
```

```yaml
apiVersion: kro.run/v1alpha1
kind: ResourceGraphDefinition
metadata:
  name: webapplication
spec:
  schema:
    apiVersion: v1alpha1
    kind: WebApplication
    group: kro.run
    spec:
      name: string | required=true
      image: string | default="nginx:latest"
      replicas: integer | default=3
  resources:
    - id: deployment
      template:
        apiVersion: apps/v1
        kind: Deployment
        metadata:
          name: ${schema.spec.name}
        spec:
          replicas: ${schema.spec.replicas}
          selector:
            matchLabels:
              app: ${schema.spec.name}
          template:
            metadata:
              labels:
                app: ${schema.spec.name}
            spec:
              containers:
                - name: app
                  image: ${schema.spec.image}
                  ports:
                    - containerPort: 80
    - id: service
      template:
        apiVersion: v1
        kind: Service
        metadata:
          name: ${schema.spec.name}
        spec:
          selector:
            app: ${schema.spec.name}
          ports:
            - port: 80
              targetPort: 80
```

## 5. Kubernetes 버전 라이프사이클과 Extended Support 비용 함정

### 5.1 표준 14개월, 연장 12개월 — 그리고 $0.60/h

EKS는 마이너 버전마다 첫 릴리스 뒤 **14개월 표준 지원**, 이어서 **12개월 연장 지원**을 줍니다. 표준 지원은 클러스터 시간당 `$0.10`, 연장 지원은 시간당 `$0.60`(표준 `$0.10` + 연장 `$0.50`)입니다. 가격 페이지 예시대로 한 버전에 26개월을 머물면 첫 14개월 $0.10, 남은 12개월 $0.60으로 평균 시간당 `$0.33`이 됩니다. 연장 지원이 끝나기 전까지 업그레이드하지 않으면 클러스터는 **현재 지원 중인 가장 오래된 연장 버전으로 자동 업그레이드**됩니다.

연장 지원 비용은 작지 않습니다. 클러스터 하나만 봐도 월 730시간 기준 `$438`(0.60 × 730)로, 표준 `$73`의 6배입니다. 클러스터가 여러 개면 이 차이는 그대로 곱해집니다.

### 5.2 2027년 1월 1일 기준 공식 릴리스 캘린더

공식 문서의 표(UTC+0 기준)를 2027년 1월 1일 시점의 상태와 함께 정리했습니다.

| 버전 | EKS 릴리스 | 표준 지원 종료 | 연장 지원 종료 | 2027-01-01 상태 |
|---|---|---|---|---|
| `1.37` | 2026-10-01 | 2027-12-01 | 2028-12-01 | 표준 |
| `1.36` | 2026-06-02 | 2027-08-02 | 2028-08-02 | 표준 |
| `1.35` | 2026-01-27 | 2027-03-27 | 2028-03-27 | 표준(3개월 남음) |
| `1.34` | 2025-10-02 | 2026-12-02 | 2027-12-02 | **연장 — 과금 중** |
| `1.33` | 2025-05-29 | 2026-07-29 | 2027-07-29 | 연장 |
| `1.32` | 2025-01-23 | 2026-03-23 | 2027-03-23 | 연장 — **3월 23일 종료 임박** |

2027년 1월 1일 지금, `1.34` 클러스터를 아직 올리지 않았다면 이미 12월 2일부터 연장 지원 과금 구간입니다. `1.32`는 연장 지원 종료가 2027년 3월 23일이라, 그 전에 올리지 않으면 지원 중인 가장 오래된 연장 버전으로 자동 업그레이드됩니다. `1.35`도 3월 27일에 표준이 끝납니다.

### 5.3 가장 흔한 함정 — 생성 경로마다 다른 기본 `supportType`

새 클러스터의 업그레이드 정책 기본값이 생성 방법에 따라 다릅니다. 콘솔에서 만들면 기본이 `STANDARD`(연장 지원 비활성)이고, **API·CLI·CloudFormation으로 만들면서 정책을 지정하지 않으면 기본이 `EXTENDED`**입니다. 즉 IaC로 만든 클러스터는 표준 지원이 끝나는 순간부터 아무도 모르게 시간당 $0.60으로 넘어갑니다.

```bash
# 현재 업그레이드 정책 확인
aws eks describe-cluster --name prod-cluster \
  --query 'cluster.upgradePolicy.supportType' --output text

# 표준 지원으로 낮추기(연장 지원에 들어가기 전에만 가능)
aws eks update-cluster-config --name prod-cluster \
  --upgrade-policy supportType=STANDARD

# 버전별 표준·연장 종료일 확인
aws eks describe-cluster-versions --query \
  'clusterVersions[].[clusterVersion,status,endOfStandardSupportDate,endOfExtendedSupportDate]' \
  --output table
```

중요한 제약이 있습니다. **연장 지원에 한 번 들어간 클러스터는 연장 지원을 비활성화할 수 없습니다.** 비활성화는 표준 지원 중인 클러스터에만 가능합니다. 그리고 업그레이드 직후 7일 이내에는 이전 마이너 버전으로 롤백할 수 있는데, 롤백 대상이 연장 지원 버전이면 먼저 업그레이드 정책을 `EXTENDED`로 바꿔야 하고, 그 순간부터 연장 과금이 다시 붙습니다. 연장 지원이 끝나 자동 업그레이드된 클러스터는 롤백할 수 없습니다.

### 5.4 업그레이드 순서와 Auto Mode 롤백

버전 업그레이드는 컨트롤 플레인을 먼저 올리고, 노드·애드온을 나중에 맞춥니다. 컨트롤 플레인 API가 노드보다 앞선 skew를 허용하지만 반대는 허용하지 않기 때문입니다. Auto Mode는 노드 패치와 교체를 AWS가 맡으므로, 컨트롤 플레인 버전을 올리면 노드도 따라서 갱신됩니다. Auto Mode 클러스터를 롤백할 때는 AWS가 **컨트롤 플레인을 되돌리기 전에 워커 노드를 먼저 롤백**하며, 사용자가 설정한 PDB·NodePool disruption budget을 지킵니다. PDB가 0개 중단을 강제하면 노드 교체가 진행되지 않을 수 있으니, 업그레이드 전에 어떤 PDB가 막고 있는지 확인합니다. 스케줄링·PDB 설계는 [쿠버네티스 스케줄링과 PDB](/posts/kubernetes-scheduling-affinity-pdb-descheduler-design/)에서 이어집니다.

```mermaid
flowchart TB
  V["현재 Kubernetes 버전"] --> S{"표준 지원 기간인가"}
  S -->|"예"| A["14개월 경과 전 업그레이드"]
  S -->|"아니오"| E["연장 지원 $0.60/h"]
  E --> C{"생성 경로"}
  C -->|"콘솔"| C1["기본 STANDARD"]
  C -->|"API·CLI·CFN"| C2["기본 EXTENDED = 과금"]
  E --> N{"26개월 지나기 전인가"}
  N -->|"예"| R["롤백 7일 · 연장이면 과금 재개"]
  N -->|"아니오"| U["자동 업그레이드"]
```

## 6. 네트워킹·보안·트러블슈팅·체크리스트

### 6.1 Auto Mode의 파드 IP 고갈 — 프리픽스 대 할당량

Auto Mode의 VPC CNI는 기본으로 **프리픽스 위임(`/28`)** 을 씁니다. 노드 하나에 `/28` 하나(16개 IP)를 미리 잡아 두고, 파드가 16개를 넘으면 `/28`을 하나 더 붙입니다. 파드가 노드에 드문드문 뜨는 워크로드(GPU·ML, 강한 안티 어피니티)에서는 노드마다 최소 16개 IP가 예약되므로, AZ당 수백 노드 규모가 되면 `/20` 서브넷이 금방 바닥납니다. 이때는 `advancedNetworking.ipv4PrefixSize: "32"`로 **Secondary IP 모드**를 켜서 파드당 1개 IP만 쓰게 합니다(노드당 ENI IP 한도가 상한). 기본 `general-purpose`·`system` 풀은 자동 생성된 `default` NodeClass를 쓰므로, 이 설정을 바꾸려면 커스텀 NodeClass와 NodePool을 만들어야 합니다.

노드와 파드의 서브넷·보안 그룹을 분리하려면 `podSubnetSelectorTerms`와 `podSecurityGroupSelectorTerms`를 **함께** 지정합니다. 노드의 기본 ENI에는 노드 IP만 두고, 파드는 별도 서브넷의 보조 ENI에서 `/28`(연속 블록이 없으면 `/32` 폴백)로 IP를 받습니다. 파드 서브넷의 보안 그룹은 VPC 내부 트래픽에만 적용되고, VPC 밖으로 나갈 때는 기본 `snatPolicy: Random`에 따라 노드 ENI IP로 SNAT되어 노드 보안 그룹이 적용됩니다. IPv6 클러스터는 노드당 `/80` 프리픽스 하나를 받고, 파드 최대 수를 모든 인스턴스 유형에서 110개로 잡습니다(2026년 12월 7일부터, NodeClass `maxPods`가 더 작으면 그 값). `associatePublicIPAddress`로 노드의 퍼블릭 IP 할당을 막고, `kmsKeyID`로 루트·데이터 볼륨 암호화 키를 정할 수 있습니다. VPC 설계(NAT·엔드포인트·CIDR)는 [AWS VPC 네트워킹 설계](/posts/aws-vpc-nat-gateway-privatelink-networking-design/)와 함께 봅니다.

### 6.2 Auto Mode 보안 그룹 세 갈래와 DRA

같은 이름의 “SecurityGroupPolicy”가 세 가지라 헷갈리기 쉽습니다.

| 방식 | API 그룹 | 동작 |
|---|---|---|
| NodeClass `podSecurityGroupSelectorTerms` | `eks.amazonaws.com/v1` | 같은 NodeClass의 모든 파드에 같은 보안 그룹 |
| `SecurityGroupPolicy`(Auto Mode, 1.36+) | `eks.amazonaws.com/v1` | 파드 라벨·서비스 어카운트별로 다른 보안 그룹 |
| `SecurityGroupPolicy`(VPC CNI, 비-Auto Mode) | `vpcresources.k8s.aws/v1beta1` | 비-Auto Mode 클러스터의 파드별 보안 그룹. 스펙 비호환 |

Auto Mode의 `SecurityGroupPolicy`는 정책마다 노드에 트렁크 ENI의 브랜치 ENI를 하나 만들고 그 위로 파드 트래픽을 보냅니다. 같은 노드의 같은 정책 파드끼리 오가는 트래픽도 보안 그룹으로 검사하므로, 자기 참조 인바운드 규칙이 없으면 같은 정책끼리도 통신이 막힙니다. IMDS, Pod Identity Agent, kubelet 프로브, CoreDNS로 가는 노드 로컬 트래픽은 예외로 검사하지 않습니다. 파드가 두 정책에 동시에 매칭되면 Admission에서 거부되고, 노드당 정책은 5개 이하가 스케줄러 성능에 좋습니다. 추가 비용은 없으며 K8s 1.36+입니다.

2026년 11월 9일부터는 GPU·EFA에 DRA(Dynamic Resource Allocation)를 쓸 수 있습니다. NVIDIA DRA 드라이버와 EFA DRA 드라이버(DRANET)가 노드 런타임에 내장되어 따로 설치·업그레이드하지 않으며, 모델·아키텍처·같은 PCIe 루트 같은 속성으로 할당하고 오토스케일링이 그 요구에 맞춰 인스턴스를 고릅니다. DRA를 쓰는 파드와 디바이스 플러그인을 쓰는 파드는 같은 종류의 디바이스에 대해 한 노드에서 섞이지 않습니다. 다만 **DRA를 통한 GPU 공유(time-slicing·MIG)는 Auto Mode에서 지원되지 않습니다.**

### 6.3 진단 명령

```bash
# 클러스터·인증 모드·업그레이드 정책 한 번에
aws eks describe-cluster --name prod-cluster --query \
  'cluster.{version:version,auth:accessConfig.authenticationMode,support:upgradePolicy.supportType}' \
  --output json

# Access Entries와 연결된 정책(사람이 쓰는 주체)
aws eks list-access-entries --cluster-name prod-cluster --output table
aws eks list-associated-access-policies --cluster-name prod-cluster \
  --principal-arn arn:aws:iam::111122223333:role/EKS-prod-cluster-Admins --output table

# Pod Identity 연결과 세션 태그 설정
aws eks list-pod-identity-associations --cluster-name prod-cluster --output table
aws eks describe-pod-identity-association --cluster-name prod-cluster \
  --association-id a1b2c3d4-0000-0000-0000-000000000000

# Access Policy 목록과 Capability 상태
aws eks list-access-policies --output table
aws eks describe-capability --cluster-name prod-cluster --capability-name prod-argocd \
  --query 'capability.status' --output text

# 파드에서 Pod Identity 엔드포인트가 보이는지(프록시 no_proxy 확인용)
kubectl exec deploy/payments-api -- env | grep -E 'AWS_CONTAINER|NO_PROXY'
```

### 6.4 증상별 트러블슈팅

| 증상 | 흔한 원인 | 해결 |
|---|---|---|
| Pod Identity 호출이 `PackedPolicyTooLarge` | 세션 태그 6개 + 큰 정책·세션 정책 | 연결에서 세션 태그 끄기(`--disable-session-tags`). 세션 정책을 쓰면 특히 필수 |
| 세션 정책을 넣었는데 API가 거절 | 세션 태그가 켜진 상태 | 세션 태그와 세션 정책은 함께 못 씀. 태그를 끄고 다시 update |
| `aws-auth`에서 옮긴 주체가 `AccessDenied` | Access Entry가 같은 주체의 ConfigMap 매핑을 덮어씀, 또는 노드 역할을 `STANDARD`로 만듦 | Access Entry가 우선임을 확인. 노드 역할은 `EC2_LINUX`·`EC2_WINDOWS`(Auto Mode `EC2`)로 재생성 |
| `API` 모드로 바꾼 뒤 ConfigMap으로 못 돌아감 | Access Entries 활성화는 되돌릴 수 없음 | 되돌리지 말고 Access Entry·Access Policy로 관리. 전환 전에 `API_AND_CONFIG_MAP`에서 검증 |
| 청구서에 시간당 `$0.60` | API·CLI·CFN 생성 클러스터의 기본 `EXTENDED`, 또는 연장 버전 롤백 | `describe-cluster`로 `supportType` 확인. 표준 지원 중이면 `supportType=STANDARD`로 변경 후 업그레이드 |
| 연장 지원을 끄려는데 거절 | 이미 연장 지원에 진입 | 비활성화 불가. 다음 버전으로 업그레이드하는 것만 답 |
| Auto Mode 노드가 클러스터에 안 붙음 | 커스텀 `NodeClass` 노드 역할에 access entry가 없음 | `EC2` 타입 access entry + `AmazonEKSAutoNodePolicy` 연결 |
| 파드가 `Pending`인데 노드가 안 늘어남 | NodePool `limits` 도달, 또는 PDB·`do-not-disrupt`가 통합을 막음 | `kubectl describe pod` 이벤트 확인, NodePool `limits` 상향, 불필요한 `do-not-disrupt` 제거 |
| 파드가 `Pending`이고 IP 부족 | `/28` 프리픽스 16개 예약으로 서브넷 고갈 | `ipv4PrefixSize: "32"` 커스텀 NodeClass 또는 `podSubnetSelectorTerms`로 파드 서브넷 추가 |
| `SecurityGroupPolicy` 파드가 거부됨 | 두 정책에 동시 매칭, 또는 같은 정책끼리 통신 불가 | 파드 라벨·서비스 어카운트 중복 제거, 같은 정책용 자기 참조 인바운드 규칙 추가 |
| 파드를 재시작했는데 예전 requests로 돌아감 | Resource Optimization `Apply`가 남긴 값은 정책을 지워도 유지 | 정책을 `Recommend`로 내리거나 옵트아웃한 뒤 `kubectl rollout restart` |
| Argo CD capability가 Application을 못 모음 | 전역 역할만 매핑(EDITOR·VIEWER는 프로젝트 역할 필요), 원격 클러스터 access entry 누락 | 프로젝트 역할 매핑, 원격 클러스터 등록·access entry 생성 |
| Access Entry를 다시 만들었는데 인증 실패 | IAM 주체를 지웠다 다시 만들어 `roleID`가 달라짐 | Access Entry도 지우고 새로 만든다 |

### 6.5 실무 체크리스트 12항목

1. 컴퓨트 선택을 워크로드 제약(Windows·커스텀 AMI·특권 호스트 도구·GPU) 기준으로 먼저 정하고, Auto Mode·MNG/Karpenter·Fargate를 섞을 곳을 문서화했는가.
2. Auto Mode를 쓴다면 커스텀 NodePool마다 `limits` 비용 상한과 `consolidationPolicy` 명시(`Balanced` 또는 `WhenEmptyOrUnderutilized`)가 있는가.
3. 노드 최대 수명 21일과 SSH·SSM 불가 전제로 장애 대응 절차(ephemeral debug 컨테이너, Support 케이스)를 바꿨는가.
4. Pod Identity를 기본으로 하고, 세션 태그 6종·`PackedPolicyTooLarge`·세션 정책 제약을 알고 있는가.
5. 교차 계정은 `targetRoleArn` 역할 체인으로 설계하고, Target Role 신뢰 정책에 `aws:RequestTag` 또는 `ExternalId` 조건을 걸었는가.
6. 시간당 `$0.10`·관리 수수료·컨트롤 플레인 교차 AZ 트래픽·LB·NAT까지 포함해 비용을 계산했는가.
7. Access Entries를 켤 때 `API_AND_CONFIG_MAP`에서 먼저 검증하고, 되돌릴 수 없음을 팀에 공지했는가.
8. `aws-auth` 마이그레이션에서 노드 역할은 `EC2_LINUX`·`EC2_WINDOWS`·`EC2`, 관리자는 `STANDARD` + `AmazonEKSClusterAdminPolicy`로 옮겼는가.
9. Access Policy만으로 권한을 받은 주체는 RBAC 객체를 만들지 못한다는 점을 알고, 필요한 곳에만 그룹 RBAC을 부여했는가.
10. 사람 계정은 IAM Identity Center 권한 세트 + Access Entry(경로 없는 역할 ARN)로 통일했는가.
11. Kubernetes 버전은 콘솔이 아닌 경로로 만든 클러스터의 `supportType`이 `EXTENDED`일 수 있음을 알고, `describe-cluster-versions`로 다음 업그레이드 시점을 달력에 박아 두었는가.
12. Capabilities를 켰다면 Application·ACK 리소스·RGD 수를 비용 지표로 보고, 인증은 최소 권한(RBAC·세션 정책)으로 좁혔는가.

### 6.6 마무리

EKS 설계에서 어려운 것은 기능 목록이 아니라 기본값입니다 — Auto Mode의 21일 노드 수명과 노드 밖 컨트롤러, Pod Identity의 세션 태그와 `PackedPolicyTooLarge`, Access Entry가 ConfigMap을 덮어쓰는 우선순위와 되돌릴 수 없는 인증 모드, Capabilities가 리소스 수만큼 붙는 시간당 요금, 그리고 생성 경로에 따라 갈리는 `EXTENDED` 기본값과 시간당 `$0.60`입니다. 이 다섯 가지를 먼저 이해하면 2026년에 추가된 Resource Optimization·Security Groups for Pods·DRA·`Balanced` 통합 같은 기능들이 어디에 끼워지는지가 자연스럽게 보입니다.

권한을 최소로 좁히는 IAM 정책 평가와 STS는 [AWS IAM 최소 권한 설계](/posts/aws-iam-least-privilege-policy-evaluation-sts-design/), 클러스터 DNS와 CoreDNS 동작은 [쿠버네티스 DNS·CoreDNS](/posts/kubernetes-dns-coredns-nodelocal-design/), 파드 네트워크 정책은 [쿠버네티스 NetworkPolicy](/posts/kubernetes-networkpolicy-cilium-ebpf-design/), 시크릿 회전은 [쿠버네티스 시크릿과 외부 시크릿](/posts/kubernetes-secrets-eso-vault-rotation-design/)에서 이어집니다. ECS 쪽의 대응 설계는 [AWS ECS Fargate 실무 설계](/posts/aws-ecs-fargate-architecture-deployment-scaling-design/)와 비교해 보면 좋습니다.
