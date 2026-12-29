---
layout: post
title: "AWS VPC 네트워킹과 비용 최적화 실무 설계 — Regional NAT Gateway, PrivateLink, Transit Gateway, EKS IP 고갈까지"
summary: "10 TB S3 읽기 한 번에 약 $550가 청구된 사례로 시작해 Regional NAT Gateway, Gateway·Interface Endpoint, Transit Gateway·VPC Lattice, EKS IP 고갈 대응까지 AWS VPC 네트워킹 비용 설계를 정리합니다."
image: /img/og/aws-vpc-nat-gateway-privatelink-networking-design.png
image_alt: "AWS VPC 네트워킹과 비용 최적화 실무 설계 — Regional NAT Gateway, PrivateLink, Transit Gateway, EKS IP 고갈까지"
category: 개발
lang: ko
ref: aws-vpc-nat-gateway-privatelink-networking-design
---

<dl class="facts">
  <div><dt>실측 청구</dt><dd>$550</dd></div>
  <div><dt>Gateway EP</dt><dd>$0</dd></div>
  <div><dt>RNAT AZ 확장</dt><dd class="long">60<small>분</small></dd></div>
  <div><dt>AZ당 IP</dt><dd class="long">32<small>개</small></dd></div>
</dl>

VPC 네트워킹 비용은 장애처럼 보이지 않습니다. 요청은 전부 성공하고 지연도 정상이며 알람도 울리지 않습니다. 그런데 며칠 뒤 Cost Explorer에 평소와 다른 사용 유형이 보입니다. 2026-12-22 AWS Public Sector Blog에 올라온 사례가 이 전형을 잘 보여 줍니다. 온프레미스에서 AWS로 옮긴 대규모 워크로드가 **S3에서 10 TB를 읽은 작업 한 번으로 약 $550의 네트워킹 요금**을 냈습니다. 애플리케이션 코드도, 작업 정의도 바꾸지 않았고, 고친 것은 **라우트 테이블 하나와 NAT Gateway의 위치**뿐이었습니다.

이 글은 그 청구서를 출발점으로 AWS VPC의 비용 경로와 연결 설계를 실무 순서대로 정리합니다. 기준은 2026년 12월 현재 공식 문서와 요금 페이지, 그리고 최근 발표된 Regional NAT Gateway 문서입니다. 가격은 특별한 언급이 없으면 미국 동부(버지니아 북부, us-east-1) 기준이며, 서울 리전은 리전별 가격 페이지의 값을 따로 봐야 합니다.

1. 10 TB S3 읽기 한 번에 $550 — 무엇이 청구됐고 왜 아무도 몰랐나
2. Regional NAT Gateway vs Zonal NAT Gateway — 자동 확장의 조건과 한계
3. Gateway Endpoint vs Interface Endpoint — PrivateLink 요금·쿼터·Private DNS 분기 패턴
4. VPC 간 연결 선택지 — Peering, Transit Gateway, VPC Lattice, Cloud WAN
5. EKS 서브넷 설계와 IP 고갈 방어 — Custom Networking, Prefix Delegation, IPv6
6. 비용·라우팅 점검 명령, 증상별 트러블슈팅, 체크리스트 12항목

## 1. 10 TB S3 읽기 한 번에 $550 — 무엇이 청구됐고 왜 아무도 몰랐나

### 1.1 청구서를 뜯어 보면 두 줄이다

해당 사례의 청구 내역은 단순합니다. S3 Files(Amazon S3를 NFS로 마운트해 쓰는 공유 파일 시스템)를 도입한 팀이 한 번의 작업에서 S3로부터 10 TB를 읽었고, 그 트래픽이 두 가지 요금을 만들었습니다.

| 사용 유형 | 금액 | 데이터량 | 원인 |
|---|---|---|---|
| `NatGateway-Bytes` | $450 | 10 TB | S3 트래픽이 Gateway Endpoint가 아니라 NAT Gateway를 경유($0.045/GB) |
| `DataTransfer-Regional-Bytes` | $100 | 10 TB | 컴퓨트와 다른 AZ에 있는 NAT Gateway를 경유($0.01/GB) |
| 합계 | 약 $550 | 10 TB | 두 설정 오류가 같은 10 TB에 겹쳐 쌓임 |

간단한 곱셈입니다. 10 TB는 10,240 GB이므로 NAT 처리 요금만 `10,240 × $0.045 ≈ $460`, 교차 AZ 요금은 `10,240 × $0.01 ≈ $102`입니다. 두 설정을 고친 뒤 같은 10 TB 작업의 네트워킹 요금은 사실상 0에 가까워졌고, 표준 S3 GET 요청 요금만 남았다고 합니다.

중요한 것은 **두 번째 줄이 첫 번째 줄 위에 얹힌 구조**라는 점입니다. S3 트래픽이 NAT Gateway로 새면(첫 번째 실수) 그 트래픽이 다른 AZ의 NAT로까지 건너가면(두 번째 실수) GB당 $0.045 위에 $0.01이 더해집니다. 한 번의 누락이 두 배로 청구되는 셈입니다.

### 1.2 새 서브넷은 Gateway Endpoint 연결을 물려받지 않는다

원인은 더 구체적입니다. 원래 프라이빗 서브넷의 IP가 부족해지자 팀은 **보조 CIDR(RFC 6598, `100.64.0.0/10` 대역)**을 VPC에 붙이고 새 서브넷을 만들어 워크로드를 옮겼습니다. 워크로드는 정상 동작했고 S3도 계속 읽혔습니다. 문제는 새 서브넷의 라우트 테이블에 **S3 Gateway Endpoint의 prefix list 경로(`pl-xxxxxxxx`)가 없었다**는 것입니다.

Gateway Endpoint는 VPC 전체에 자동으로 적용되는 기능이 아닙니다. **엔드포인트에 연결(associate)된 라우트 테이블**을 쓰는 서브넷에서만 동작합니다. 새 서브넷은 새 라우트 테이블을 받거나 기존 라우트 테이블에 연결되는데, 그 테이블에 prefix list 경로가 없으면 S3행 트래픽은 아무 경고 없이 기본 경로(`0.0.0.0/0`)를 따라 NAT Gateway로 흘러갑니다.

이것이 "장애"가 아니라 "비용 경로 악화"라서 발견이 늦습니다. 보안 그룹 오설정처럼 연결을 막는 것이 아니라 연결은 되지만 비싼 길로 가기 때문입니다. 변경은 IaC에서 새 서브넷 라우트 테이블 생성 코드에 엔드포인트 연결을 넣는 방식으로 막아야 합니다([Terraform·OpenTofu IaC 실무 설계](/posts/terraform-opentofu-iac-production-design/)의 모듈 경계와 같은 이야기입니다).

무료 Gateway Endpoint는 2026년 현재 세 가지입니다. 셋 다 동일한 방식으로 동작하고, 서비스별로 따로 만들고 각각 라우트 테이블에 연결해야 합니다.

| 서비스 | 엔드포인트 서비스 이름 | 용도 |
|---|---|---|
| Amazon S3 | `com.amazonaws.<region>.s3` | S3 API(GET·PUT·LIST) 트래픽을 비공개 경로로 라우팅 |
| Amazon DynamoDB | `com.amazonaws.<region>.dynamodb` | DynamoDB API 트래픽 |
| Amazon S3 Express One Zone | `com.amazonaws.<region>.s3express` | S3 Express One Zone 디렉터리 버킷 트래픽 |

```mermaid
flowchart TB
  A["프라이빗 서브넷의 컴퓨트"] --> B{"대상이 S3·DynamoDB<br/>계열인가?"}
  B -->|"아니오"| C["NAT Gateway 경유<br/>처리 $0.045/GB"]
  B -->|"예"| D{"서브넷의 라우트 테이블에<br/>Gateway Endpoint 연결?"}
  D -->|"없음"| C
  D -->|"있음"| E["Gateway Endpoint 경유<br/>추가 비용 $0"]
  C --> F{"NAT Gateway가<br/>같은 AZ인가?"}
  F -->|"다른 AZ"| G["DataTransfer-Regional<br/>+$0.01/GB"]
  F -->|"같은 AZ"| H["인터넷 아웃바운드<br/>$0.09/GB"]
  G --> H
  E --> I["S3 GET 요청 요금만"]
```

### 1.3 AZ 이름이 아니라 AZ ID로 같은 위치인지 확인한다

두 번째 실수는 NAT Gateway의 AZ 어긋남이었습니다. AWS는 **AZ 경계를 넘는 데이터 전송에 방향당 $0.01/GB**를 청구합니다. 같은 AZ 안의 두 서브넷은 CIDR이나 라우트 테이블이 달라도 교차 AZ 요금이 붙지 않습니다. 비싼 것은 서브넷이 아니라 AZ 경계를 넘는 순간입니다. 예외가 하나 있습니다. **Interface Endpoint로 가는 교차 AZ 전송에는 AWS가 요금을 부과하지 않습니다.** 다만 한 AZ 장애에 묶이지 않도록 엔드포인트는 워크로드가 도는 AZ마다 두는 것이 일반적입니다.

여기에 흔한 함정이 하나 있습니다. `us-east-1a` 같은 **AZ 이름은 계정마다 다른 물리 위치를 가리킬 수 있습니다.** 같은 물리 AZ가 어떤 계정에서는 `us-east-1a`, 다른 계정에서는 `us-east-1c`로 보일 수 있습니다. IaC로 "같은 AZ끼리"를 강제하려면 AZ 이름이 아니라 **AZ ID(`use1-az1` 같은 값)**로 비교해야 합니다.

| 리소스 | AZ마다 두는 것 | 그 AZ에 없으면 |
|---|---|---|
| NAT Gateway | AZ마다 하나, 각 서브넷은 자기 AZ NAT로 라우팅 | 인터넷행 트래픽이 교차 AZ($0.01/GB) + NAT 처리($0.045/GB) |
| 파일 시스템 마운트 타깃(S3 Files·EFS·FSx) | 컴퓨트가 마운트하는 AZ마다 하나 | NFS 트래픽이 교차 AZ(방향당 $0.01/GB) |

### 1.4 라우팅이 실제로 어느 길을 타는지 확인하는 명령

```bash
# 서브넷 라우트 테이블에 S3 prefix list 경로가 있는지 확인
aws ec2 describe-route-tables \
  --filters Name=association.subnet-id,Values=subnet-0abc1234 \
  --query 'RouteTables[].Routes[].{prefix:DestinationPrefixListId, gw:GatewayId, nat:NatGatewayId}'

# VPC의 Gateway Endpoint와 연결된 라우트 테이블 목록
aws ec2 describe-vpc-endpoints \
  --filters Name=vpc-id,Values=vpc-0abc1234 Name=vpc-endpoint-type,Values=Gateway \
  --query 'VpcEndpoints[].{svc:ServiceName, rts:RouteTableIds}'

# 비용 점검 — Cost Explorer에서 사용 유형별로 나눠 보기
#   NatGateway-Bytes / DataTransfer-Regional-Bytes / DataTransfer-Out-Bytes
```

Cost Explorer에서는 사용 유형으로 나눠 보는 것이 가장 빠릅니다. `NatGateway-Bytes`가 S3 사용량과 같은 기울기로 늘고 있으면 S3 트래픽이 NAT를 타고 있다는 신호입니다.

## 2. Regional NAT Gateway vs Zonal NAT Gateway

### 2.1 자동 확장이 들어오면서 달라진 것

2025-11-19에 발표된 **Regional NAT Gateway**는 "AZ마다 NAT를 만들고 라우트를 편집하고 공용 서브넷을 관리한다"는 반복 작업을 없애는 서비스입니다. VPC 단위 리소스로 하나만 만들어 두면 워크로드(ENI)가 있는 AZ를 감지해 그 AZ로 자동으로 확장하고, 워크로드가 사라진 AZ에서는 축소합니다. 1.1절의 "다른 AZ의 NAT로 샌 트래픽" 같은 실수가 구조적으로 줄어듭니다.

| 항목 | Zonal NAT Gateway | Regional NAT Gateway |
|---|---|---|
| 위치와 전제 | 단일 AZ, 공용 서브넷에 호스팅 | VPC 단위, 공용 서브넷 불필요 |
| AZ 확장 | AZ마다 직접 생성하고 서브넷 라우트·공용 라우트 편집 | ENI 감지로 자동 확장·축소(자동 모드) |
| 라우트 테이블 | 사용자가 직접 관리 | 전용 라우트 테이블 자동 생성(인터넷 게이트웨이 경로 포함) |
| AZ당 IP | 8 | 32 |
| AZ 추가 반영 시간 | 생성 시 즉시 | 평균 15~20분, 최대 60분 |
| Private NAT | 지원 | 미지원(Zonal 사용) |
| 요금 | 시간당 + $0.045/GB | 활성 AZ당 시간당 + $0.045/GB |

AZ 확장은 공짜가 아닙니다. **활성 AZ 수만큼 시간당 요금이 붙고, 데이터 처리 $0.045/GB와 인터넷 아웃바운드 $0.09/GB는 그대로입니다.** 즉 Regional NAT Gateway는 정상 상태의 단가를 낮추는 기능이 아니라, AZ 누락·라우트 누락 같은 운영 실수를 줄이는 기능입니다. 3개 AZ에서 한 시간 돌면 `$0.045 × 3 = $0.135`가 시간당 붙습니다. 부분 시간도 1시간으로 청구하며, 워크로드가 떠나 NAT가 AZ 지원을 제거하면 그 AZ 과금은 자동으로 멈춥니다.

### 2.2 자동 모드와 수동 모드, 그리고 60분의 공백

Regional NAT Gateway는 두 모드로 동작합니다.

- **Automatic 모드(권장)** — AWS가 IP 주소와 AZ 확장을 모두 관리합니다. ENI가 감지되면 그 AZ로 자동 확장하고 EIP도 자동 할당·연결합니다. 자체 IP를 쓰려면 VPC IPAM 정책으로 공개 IPv4 할당 전략을 지정합니다.
- **Manual 모드** — AZ별 EIP 할당·연결과 AZ 확장·축소를 사용자가 직접 관리합니다. EIP 연결은 수동 모드에서만 가능합니다. 이 모드에서 NAT가 켜지지 않은 AZ에 워크로드가 있으면 인터넷행 트래픽이 **켜져 있는 AZ 중 한 곳으로 무작위 라우팅**되어 교차 AZ 요금이 붙습니다.

자동 모드에도 공백이 있습니다. 새 AZ에 ENI가 생기면 감지까지 포함해 **평균 15~20분, 최대 60분**이 걸립니다. 확장이 끝나기 전까지 그 리소스의 인터넷행 트래픽은 기존 AZ의 Regional NAT Gateway가 교차 처리합니다. 오토스케일링으로 새 AZ에 노드를 한꺼번에 올리는 워크로드라면 이 창 동안 교차 AZ 요금이 잠깐 생길 수 있습니다. 급한 배포가 예약되어 있다면 수동 모드로 AZ를 미리 열어 두는 선택도 있습니다.

```mermaid
flowchart TB
  A["VPC에 Regional NAT<br/>자동 모드로 생성"] --> B["전용 라우트 테이블 자동 생성<br/>IGW 경로 포함"]
  B --> C["프라이빗 서브넷 라우트<br/>0.0.0.0/0 → RNAT ID"]
  C --> D["새 AZ에 ENI 생성"]
  D --> E["ENI 감지 후 자동 확장<br/>평균 15~20분 · 최대 60분"]
  E --> F["완료 전에는 기존 AZ가<br/>교차 처리"]
  E --> G["AZ당 최대 32개 IP<br/>IP당 동시 연결 55,000"]
  G --> H{"동일 목적지 연결<br/>4만 초과?"}
  H -->|"예"| I["IP 추가 (약 5분)"]
  H -->|"아니오"| J["2만 미만 1시간 지속 시<br/>IP 축소"]
  J --> K["ENI 없는 AZ는<br/>자동 축소 · 과금 중단"]
```

포트 고갈 방어도 달라졌습니다. IP 하나당 **동일 목적지(대상 IP·포트·프로토콜 조합)로 동시 연결 55,000개**를 지원하고, AZ당 최대 32개 IP까지 스케일업합니다. 같은 목적지로의 동시 연결이 약 **40,000개를 넘으면 약 5분 내에 IP를 추가**하고, **20,000개 미만으로 약 1시간** 내려가면 IP를 줄입니다. Zonal NAT Gateway의 AZ당 8개 IP와 비교하면 기본 한도가 4배입니다.

### 2.3 만들기 — CLI와 Terraform

```bash
# 자동 모드 Regional NAT Gateway (퍼블릭)
aws ec2 create-nat-gateway \
  --vpc-id vpc-0abc1234 \
  --availability-mode regional \
  --connectivity-type public \
  --tag-specifications 'ResourceType=natgateway,Tags=[{Key=Name,Value=rnat-prod}]'

# 상태와 자동 생성된 라우트 테이블 확인
aws ec2 describe-nat-gateways --nat-gateway-ids nat-0abc1234 \
  --query 'NatGateways[0].{state:State, mode:AvailabilityMode, routeTable:RouteTableId}'
```

Terraform AWS provider(2026-12-03 기준 6.75.0)는 `availability_mode`와 `availability_zone_address` 블록을 지원합니다. `availability_zone_address`를 **생략하면 자동 모드**, 지정하면 EIP를 AZ별로 넣어야 하는 수동 모드가 됩니다.

```hcl
# 자동 모드: availability_zone_address를 생략하면 AWS가 AZ와 EIP를 관리한다
resource "aws_nat_gateway" "regional" {
  vpc_id            = aws_vpc.main.id
  availability_mode = "regional"
  connectivity_type = "public"
}

# 프라이빗 서브넷 라우트는 AZ와 무관하게 같은 RNAT ID를 가리킨다
resource "aws_route" "private_default" {
  route_table_id         = aws_route_table.private.id
  destination_cidr_block = "0.0.0.0/0"
  nat_gateway_id         = aws_nat_gateway.regional.id
}
```

Regional NAT Gateway의 라우트 테이블에는 **AWS Transit Gateway도 유효한 경로**로 지원됩니다. 반면 **Private NAT는 지원하지 않으므로** CIDR이 겹치는 네트워크를 사설 NAT로 연결하는 용도라면 Zonal NAT Gateway를 써야 합니다. 제약된 AZ(로컬 영역 등)에서도 지원되지 않습니다.

### 2.4 Zonal을 남겨야 하는 경우

- Private NAT가 필요할 때 — CIDR이 겹치는 VPC·온프레미스를 사설 NAT로 태워 Transit Gateway로 보내는 패턴.
- 파트너 방화벽의 IP 허용 목록을 고정해야 할 때 — 자동 모드는 연결이 늘면 EIP를 최대 32개까지 추가하므로 허용 목록이 흔들립니다. 이럴 때는 수동 모드로 EIP를 고정하거나 Zonal NAT를 씁니다.
- 제약된 AZ나 EIP를 AZ별로 직접 통제해야 할 때.

## 3. Gateway Endpoint vs Interface Endpoint — PrivateLink

### 3.1 두 방식의 차이

| 항목 | Gateway Endpoint | Interface Endpoint(AWS PrivateLink) |
|---|---|---|
| 대상 | S3, DynamoDB, S3 Express One Zone | 대부분의 AWS 서비스와 자체·파트너 서비스 |
| 비용 | 추가 비용 $0 | AZ별 시간당 요금 + 데이터 처리 요금 |
| 동작 방식 | 라우트 테이블의 prefix list 경로 | 지정 서브넷에 엔드포인트 ENI를 만들고 DNS로 연결 |
| VPC 밖 확장 | 불가 — VPN·Direct Connect·Peering·Transit Gateway에서 쓸 수 없음 | 가능 — 온프레미스, 다른 VPC·리전, 서비스 공개 |
| DNS | 필요 없음(라우트가 처리) | Private DNS로 공개 엔드포인트 이름을 그대로 사설 IP로 해석 |
| 대역폭·MTU | VPC 라우팅을 따름 | 엔드포인트당 AZ별 10 Gbps에서 최대 100 Gbps로 자동 확장, MTU 8,500바이트 |

Interface Endpoint는 지정한 **서브넷마다 ENI를 만들고 서브넷 IP를 하나씩 소비**합니다. 서브넷 IP가 빠듯한 EKS 환경에서는 엔드포인트 수 × AZ 수만큼 IP가 먼저 빠진다는 점을 사이징에 넣어야 합니다.

### 3.2 PrivateLink 데이터 처리 요금

Interface Endpoint는 AZ별 시간당 요금이 별도로 붙고, 데이터 처리 요금은 **리전 안 모든 Interface Endpoint의 월 합산 처리량**으로 구간이 나뉩니다.

| 월 리전 합산 처리량 | GB당 데이터 처리 요금 |
|---|---|
| 첫 1 PB | $0.01 |
| 다음 4 PB | $0.006 |
| 5 PB 초과분 | $0.004 |

이 구간 요금은 2021-07부터 적용된 것으로, 대용량 데이터 서비스(S3, Kinesis 등)를 Interface Endpoint로 읽는 워크로드를 전제로 설계되어 있습니다. 그렇다고 S3를 Interface Endpoint로 읽는 것이 Gateway Endpoint보다 싸지는 않습니다. Gateway Endpoint는 처리량과 무관하게 $0이므로, **VPC 안에서 S3를 읽는 트래픽은 언제나 Gateway Endpoint가 가장 싼 경로**입니다.

### 3.3 S3는 Gateway + Interface를 같이 두고 Private DNS를 분기한다

온프레미스에서도 S3를 사설로 쓰고 싶다면 Interface Endpoint가 필요합니다. 그런데 Interface Endpoint에 Private DNS를 켜면 **VPC 안의 S3 트래픽까지 전부 유료 Interface Endpoint로 가게 되어** 공짜 Gateway 경로를 잃습니다. AWS가 문서로 안내하는 해법은 조합입니다.

- VPC 안의 애플리케이션은 **Gateway Endpoint**(무료)로 S3에 접근합니다.
- 온프레미스 애플리케이션은 **Interface Endpoint**(Resolver 인바운드 엔드포인트 경유)로 접근합니다.

이 동작을 켜는 설정이 **"Private DNS only for inbound Resolver endpoint"**(`PrivateDnsOnlyForInboundResolverEndpoint`)입니다. Interface Endpoint의 Private DNS 옵션으로 이 값을 켜면 VPC 내부 트래픽은 Gateway Endpoint로, 온프레미스 트래픽만 Interface Endpoint로 갑니다.

주의할 점이 두 가지 있습니다.

1. 이 옵션은 **Gateway와 Interface를 둘 다 지원하는 서비스, 즉 S3 Interface Endpoint에서만** 설정할 수 있습니다.
2. **VPC에 같은 서비스의 Gateway Endpoint가 먼저 있어야** 합니다. 없으면 `InvalidParameter: To set PrivateDnsOnlyForInboundResolverEndpoint to true, the VPC ... must have a Gateway endpoint for the service.` 오류로 생성이 실패합니다.

Terraform AWS provider에는 관련 이슈가 있습니다. `dns_options` 블록을 생략하면 provider가 이 값을 **기본 true로 채워** Gateway Endpoint 없이 Interface Endpoint를 만들 때 실패하는 문제(#46404, 2026-02 등록·2026-03 갱신 기준 open)입니다. Terraform에서는 값을 명시하는 편이 안전합니다.

```hcl
# 1) 무료 Gateway Endpoint — VPC 내부 S3 트래픽용
resource "aws_vpc_endpoint" "s3_gateway" {
  vpc_id            = aws_vpc.main.id
  service_name      = "com.amazonaws.ap-northeast-2.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.private.id]
}

# 2) 온프레미스용 S3 Interface Endpoint — VPC 내부는 Gateway로 남긴다
resource "aws_vpc_endpoint" "s3_interface" {
  vpc_id              = aws_vpc.main.id
  service_name        = "com.amazonaws.ap-northeast-2.s3"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = aws_subnet.private[*].id
  security_group_ids  = [aws_security_group.endpoint.id]
  private_dns_enabled = true

  dns_options {
    private_dns_only_for_inbound_resolver_endpoint = true
  }
}
```

Gateway Endpoint의 라우트 연결은 **새 서브넷을 추가할 때마다** 다시 확인해야 합니다. 모듈에서 프라이빗 라우트 테이블을 만들 때 `route_table_ids`에 자동으로 넣도록 하고, `describe-vpc-endpoints`로 연결 목록을 주기적으로 대조하는 것이 안전합니다.

### 3.4 엔드포인트 쿼터와 대역폭

| 쿼터 | 기본값 |
|---|---|
| VPC당 Interface + Gateway Load Balancer 엔드포인트 | 50(조정 가능) |
| 리전당 Gateway 엔드포인트 | 20(조정 가능), VPC당 최대 255 |
| VPC당 Resource 엔드포인트 | 200(조정 가능) |
| VPC당 Service Network 엔드포인트 | 50(조정 가능) |
| 엔드포인트 정책 길이 | 20,480자(조정 불가) |
| 엔드포인트 대역폭 | AZ별 기본 10 Gbps, 자동으로 최대 100 Gbps |
| MTU | 8,500바이트 |

엔드포인트는 **MTU 8,500바이트를 넘는 패킷을 버리고 Path MTU Discovery를 지원하지 않습니다**(ICMP Fragmentation Needed를 생성하지 않음). 대신 MSS 클램핑을 수행하므로 TCP 트래픽은 대개 문제가 없지만, UDP 기반 프로토콜을 큰 패킷으로 쓴다면 MTU를 직접 맞춰야 합니다. 참고로 VPC Lattice Resource·Service Network 엔드포인트에는 대부분의 리전에서 AZ당 **500 Gbps** 대역폭이 제공됩니다.

## 4. VPC 간 연결 선택지 — Peering, Transit Gateway, VPC Lattice, Cloud WAN

### 4.1 한눈에 비교

| 항목 | VPC Peering | Transit Gateway | VPC Lattice | AWS Cloud WAN |
|---|---|---|---|---|
| 형태 | VPC 1:1 | 리전 허브 | L7 서비스 네트워크 | 멀티 리전 글로벌 백본 |
| 확장 단위 | 쌍마다 하나 | TGW당 어태치먼트 5,000 | 서비스·리소스 단위 | 정책·세그먼트 |
| CIDR 중복 | 불가 | 라우팅으로 격리 | 무관 | 무관 |
| 특징 | 비전이적, 같은 AZ 무료 | 라우트 테이블 분리·PBR | IAM 인증·가중치 라우팅 | 선언적 정책, 자동 수락 |
| 대역폭 | 쌍 단위 | VPC 어태치먼트·AZ당 최대 100 Gbps | Lattice 엔드포인트 AZ당 500 Gbps | 글로벌 |

### 4.2 VPC Peering — 가장 싸고 가장 빨리 복잡해진다

Peering은 1:1이고 **비전이적**입니다. A-B, B-C가 피어링돼 있어도 A는 C와 통하지 않습니다. CIDR이 겹치면 만들 수 없습니다. VPC가 늘면 연결 수가 제곱으로 늘어납니다. `n × (n − 1) / 2`이므로 **10개 VPC 풀메시면 45개**의 피어링이 필요합니다. 대신 같은 AZ 안의 피어링 트래픽은 요금이 $0이고 지연도 가장 낮습니다. **대용량을 주고받는 단일 쌍**(예: 데이터 레이크 VPC와 분석 VPC)에는 여전히 좋은 선택입니다.

### 4.3 Transit Gateway — 리전 허브의 표준

Transit Gateway(TGW)는 각 VPC를 허브에 한 번만 붙이고 라우트 테이블로 격리와 전달을 제어합니다. 2026년 12월 문서 기준 주요 수치는 이렇습니다.

- TGW당 **어태치먼트 5,000**(조정 가능), 계정·리전당 TGW 5개, VPC당 TGW 5개
- TGW당 라우트 테이블 20개(조정 가능), **정책 테이블 20개(조정 불가)**, 고객 관리 정책 항목 합계 200개
- TGW 하나의 모든 라우트 테이블 합산 라우트 10,000개
- VPC 어태치먼트당 **AZ별 최대 100 Gbps(방향별, 수신 100 + 송신 100)**, AZ별 초당 패킷 750만

라우팅은 기본적으로 목적지 기반이지만, **Policy-Based Routing(PBR)**이 추가되면서 **소스·대상 CIDR, 포트, 프로토콜**로 흐름을 분류해 다른 라우트 테이블로 보낼 수 있습니다. 정책 테이블은 첫 일치 규칙으로 라우트 테이블을 고르며 추가 요금은 없습니다. TGW는 AWS RAM으로 다른 계정·조직에 공유합니다. Regional NAT Gateway의 라우트 테이블에도 TGW를 경로로 넣을 수 있습니다.

### 4.4 VPC Lattice — L7 서비스 네트워크와 TCP 리소스

VPC Lattice는 네트워크가 아니라 **서비스 연결** 계층입니다.

- **Lattice 서비스**: HTTP·HTTPS·gRPC 서비스 네트워크. 서비스 간 호출에 **IAM 인증**, 가중치 라우팅, 리스너 규칙을 붙일 수 있고 CIDR 중복은 상관없습니다. 서비스당 AZ별 기본 대역폭은 10 Gbps입니다.
- **VPC Resources**: 데이터베이스, 온프레미스 엔드포인트, IP·DNS 이름·ARN·CIDR 범위를 공개하는 기능. **TCP만 지원하고 소비자 → 리소스 단방향**입니다. 리소스 게이트웨이가 제공자 VPC의 진입점이 되고, CIDR 유형은 터널 엔드포인트(GENEVE 캡슐화)로 접근합니다. Resource Configuration과 서비스 네트워크는 RAM으로 공유하며 CIDR 중복이 허용됩니다.

### 4.5 AWS Cloud WAN

Cloud WAN은 여러 리전의 VPC·VPN·Direct Connect를 하나의 **선언적 네트워크 정책**(코어 네트워크, 세그먼트, 어태치먼트 정책)으로 묶는 글로벌 백본입니다. 어태치먼트당 비용이 TGW보다 높지만 리전마다 같은 설정을 반복하지 않아도 됩니다.

```mermaid
flowchart TB
  S["VPC 간 · 온프레미스 연결 요구"] --> Q1{"AWS 서비스만<br/>필요한가?"}
  Q1 -->|"예"| Q2{"S3·DynamoDB<br/>계열인가?"}
  Q2 -->|"예"| G["Gateway Endpoint<br/>추가 비용 $0"]
  Q2 -->|"아니오"| I["Interface Endpoint<br/>AZ별 시간 요금 + GB당"]
  Q1 -->|"아니오"| Q3{"L7 HTTP·gRPC<br/>서비스 호출인가?"}
  Q3 -->|"예"| L["VPC Lattice<br/>IAM 인증 · 가중치 라우팅"]
  Q3 -->|"아니오"| Q4{"VPC가 2~3개인가?"}
  Q4 -->|"예"| P["VPC Peering<br/>1:1 · 비전이적"]
  Q4 -->|"아니오"| Q5{"멀티 리전 정책<br/>글로벌 백본인가?"}
  Q5 -->|"예"| CW["AWS Cloud WAN"]
  Q5 -->|"아니오"| T["Transit Gateway<br/>리전 허브 · 라우트 격리"]
```

### 4.6 고르는 순서

1. **AWS 서비스로만 가는 트래픽**이면 먼저 엔드포인트를 본다. S3·DynamoDB면 무료 Gateway Endpoint, 나머지는 Interface Endpoint.
2. **L7 서비스 간 호출**(HTTP·gRPC)이라면 VPC Lattice를 본다. IAM 인증과 가중치 라우팅이 필요 없다면 PrivateLink·Interface Endpoint로도 충분합니다.
3. **VPC가 두세 개**라면 Peering이 비용·지연 모두 유리합니다. CIDR이 겹치지 않는지가 전제입니다.
4. **VPC 수가 늘고 네트워크 격리가 필요**하면 Transit Gateway. CIDR이 겹치는 환경은 사설 NAT(Zonal) + TGW로 우회합니다.
5. **여러 리전을 같은 정책으로** 묶어야 하면 Cloud WAN.

## 5. EKS 서브넷 설계와 IP 고갈 방어

### 5.1 서브넷 크기 — /19와 컨트롤 플레인 X-ENI

EKS에서 IP 고갈은 노드가 아니라 **서브넷의 주소 공간**에서 먼저 옵니다. eksctl이 만드는 기본 서브넷은 `/19`로 8,192개 주소를 제공합니다. AWS는 모든 서브넷에서 5개(네트워크 주소, VPC 라우터, DNS, 예약, 브로드캐스트)를 예약하므로 실제 가용 주소는 **8,187개**입니다.

컨트롤 플레인도 주소를 씁니다. EKS는 클러스터를 만들 때 지정한 서브넷에 **X-ENI(교차 계정 ENI) 2~4개**를 만들고, 클러스터 업그레이드 때는 새 X-ENI를 만든 뒤 기존 것을 지웁니다. 문서 기준으로 클러스터 서브넷은 각각 최소 6개 IP가 필요하고 **최소 `/28`(16개)을 권장**합니다. 그래서 클러스터 서브넷은 워커 노드와 분리해 `/28` 이상으로 따로 두는 것이 좋습니다. EKS 1.38 환경의 Pod 리소스·Probe 설계는 [쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/), DNS는 [쿠버네티스 DNS와 CoreDNS 실무 설계](/posts/kubernetes-dns-coredns-nodelocal-design/)에서 이어집니다.

### 5.2 VPC CNI가 IP를 가져오는 네 가지 방법

기본 VPC CNI는 노드의 프라이머리 ENI가 속한 서브넷에서 **보조 IP를 하나씩** 가져와 Pod에 줍니다. 노드마다 붙일 수 있는 ENI 수와 ENI당 IP 수는 인스턴스 유형이 정하므로, 큰 인스턴스라도 Pod 밀도가 생각보다 낮습니다. 고갈을 막는 수단은 네 가지입니다.

- **Prefix Delegation** — `ENABLE_PREFIX_DELEGATION=true`. IPv4 클러스터는 VPC CNI **1.9.0 이상**, IPv6 클러스터는 1.10.1 이상이 필요하고 **AWS Nitro 기반 인스턴스**여야 합니다. 보조 IP 하나 대신 **`/28`(16개 IP) 프리픽스**를 ENI에 붙이고 Pod에는 그 안의 `/32`를 할당합니다. IPv6 클러스터는 `/80` 프리픽스를 쓰며 기본 활성입니다. Pod가 떠 있는 상태에서도 켜고 끌 수 있지만 kubelet `maxPods`는 노드 재시작·재생성이 필요합니다.
- **Enhanced Subnet Discovery** — `ENABLE_SUBNET_DISCOVERY`(VPC CNI 1.18.0+, **기본 true**). 노드가 있는 서브넷과 `kubernetes.io/role/cni` 태그가 붙은 서브넷 중 여유 IP가 가장 많은 서브넷을 골라 보조 ENI를 만듭니다. `false`거나 `DescribeSubnets` 권한이 없으면 노드 서브넷만 씁니다.
- **Custom Networking** — Pod를 노드와 다른 서브넷에 배치합니다. 보조 VPC CIDR로 **RFC 6598 `100.64.0.0/10` 대역**을 권장하며, `ENIConfig` CRD로 Pod용 서브넷과 보안 그룹을 지정합니다. 프라이머리 ENI는 호스트 네트워크 Pod와 SNAT를 담당하므로, 프리픽스 위임 없이 쓰면 노드당 Pod 수가 줄어듭니다. 기존 노드는 새 ENIConfig를 적용하려면 드레인·교체가 필요합니다.
- **IPv6 / Dual-stack** — 근본 해결책입니다. IPv6 클러스터는 `/80` 프리픽스 위임이 기본이어서 IPv4 주소 고갈 문제 자체가 사라집니다.

프리픽스 위임의 대표적인 실패는 **서브넷 단편화**입니다. 서브넷에 흩어진 보조 IP들 때문에 연속된 `/28` 블록이 없으면 ENI에 프리픽스를 붙이지 못하고 VPC CNI 로그에 아래 오류가 남습니다.

```text
InsufficientCidrBlocks: The specified subnet does not have enough free cidr blocks to satisfy the request
```

해결은 **Subnet CIDR Reservation**으로 프리픽스용 공간을 예약하거나, 프리픽스 전용 새 서브넷을 만들어 노드를 옮기는 것입니다. 예약 유형은 `prefix`이고, 예약한 공간은 IP가 풀려도 다른 용도로 재할당되지 않아 연속 블록이 유지됩니다.

```mermaid
flowchart TB
  A["Pod 생성 요청"] --> B{"IPv6·Dual-stack<br/>클러스터인가?"}
  B -->|"예"| C["/80 IPv6 프리픽스<br/>사실상 고갈 없음"]
  B -->|"아니오"| D{"프리픽스 위임<br/>활성화?"}
  D -->|"아니오"| E["보조 IP 1개씩 할당<br/>ENI 슬롯 한도에 막힘"]
  D -->|"예"| F["Nitro ENI에 /28 할당<br/>16 IP 단위"]
  F --> G{"서브넷에 연속 /28<br/>공간 있음?"}
  G -->|"아니오"| H["InsufficientCidrBlocks<br/>Subnet CIDR Reservation"]
  G -->|"예"| I["프리픽스에서 /32 추출<br/>Pod에 할당"]
  E --> J["서브넷 고갈 시<br/>Custom Networking<br/>100.64.0.0/10 보조 CIDR"]
  H --> J
  J --> K["노드와 Pod 서브넷 분리<br/>ENIConfig로 지정"]
```

### 5.3 설정 예시

```bash
# 1) 서브넷 CIDR 예약 — 프리픽스 위임용 연속 공간 확보
aws ec2 create-subnet-cidr-reservation \
  --subnet-id subnet-0abc1234 \
  --reservation-type prefix \
  --cidr 10.0.16.0/24

# 2) 프리픽스 위임 + 웜 풀 — MINIMUM으로 사전 확보, WARM은 작게
kubectl set env daemonset aws-node -n kube-system \
  ENABLE_PREFIX_DELEGATION=true \
  MINIMUM_IP_TARGET=30 \
  WARM_IP_TARGET=2

# 3) Enhanced Subnet Discovery 상태 확인 (1.18.0+ 기본 true)
kubectl describe ds aws-node -n kube-system | grep ENABLE_SUBNET_DISCOVERY
```

웜 풀 변수는 비용과 API 호출을 맞바꿉니다. 기본값은 `WARM_ENI_TARGET=1`로, **ENI 하나와 그 IP 전부**를 예열해 둡니다. `WARM_IP_TARGET`을 설정하면 `WARM_ENI_TARGET`은 무시됩니다. 문서가 권하는 조합은 **`MINIMUM_IP_TARGET`으로 기대 Pod 수만큼 미리 확보하고 `WARM_IP_TARGET`은 작게** 두는 것입니다. 예를 들어 노드당 30 Pod라면 `WARM_IP_TARGET=30`은 30개+30개=60개 IP를 쓰지만, `MINIMUM_IP_TARGET=30`+`WARM_IP_TARGET=2`는 32개로 거의 절반입니다. `WARM_IP_TARGET`을 너무 낮게 두면 EC2 API 호출이 늘어 스로틀링이 생기므로, 큰 클러스터에서는 `MINIMUM_IP_TARGET`과 함께 써야 합니다.

Custom Networking은 `ENIConfig`로 서브넷과 보안 그룹을 지정합니다.

```yaml
apiVersion: crd.k8s.amazonaws.com/v1alpha1
kind: ENIConfig
metadata:
  name: pods-a
spec:
  subnet: subnet-0podsubnet
  securityGroups:
    - sg-0podsg
```

```bash
kubectl set env daemonset aws-node -n kube-system \
  AWS_VPC_K8S_CNI_CUSTOM_NETWORK_CFG=true
# 이후 새 노드를 만들고 기존 노드는 드레인·교체
```

CIDR이 겹치는 온프레미스와 EKS를 연결해야 한다면 Transit Gateway 구간에 사설 NAT(Zonal)를 두는 패턴을 검토하게 되고, 이런 인프라는 [Terraform·OpenTofu IaC 실무 설계](/posts/terraform-opentofu-iac-production-design/)로 관리합니다. Pod 간 통신 제어는 [Kubernetes NetworkPolicy와 Cilium](/posts/kubernetes-networkpolicy-cilium-ebpf-design/)에서 다룹니다.

## 6. 점검 명령, 트러블슈팅, 체크리스트

### 6.1 운영 점검 명령

```bash
# 1) NAT Gateway 모드·상태·VPC
aws ec2 describe-nat-gateways \
  --query 'NatGateways[].{id:NatGatewayId, mode:AvailabilityMode, state:State, vpc:VpcId}' \
  --output table

# 2) 서브넷별 남은 IP — EKS 서브넷 고갈 감시
aws ec2 describe-subnets --filters Name=vpc-id,Values=vpc-0abc1234 \
  --query 'Subnets[].{id:SubnetId, az:AvailabilityZone, cidr:CidrBlock, free:AvailableIpAddressCount}' \
  --output table

# 3) VPC CNI 프리픽스·IP 할당 오류
kubectl logs -n kube-system -l k8s-app=aws-node --tail=200 \
  | grep -iE 'InsufficientCidrBlocks|failed to allocate|ENI'

# 4) Interface Endpoint의 Private DNS 옵션 확인
aws ec2 describe-vpc-endpoints \
  --filters Name=vpc-endpoint-type,Values=Interface \
  --query 'VpcEndpoints[].{svc:ServiceName, dns:DnsOptions.PrivateDnsOnlyForInboundResolverEndpoint, pdns:PrivateDnsEnabled}'
```

경로 자체가 의도대로인지 확인하려면 VPC Reachability Analyzer로 소스 ENI에서 대상(엔드포인트 ENI 또는 S3 prefix list)까지의 경로를 분석하거나, VPC Flow Logs에서 NAT Gateway ENI로 향하는 트래픽을 보는 방법이 있습니다. 성능 문제로 보일 때는 [리눅스 TCP와 커널 네트워크 튜닝](/posts/linux-tcp-kernel-tuning-production-design/)과 [타임아웃과 커넥션 풀](/posts/timeout-and-connection-pool-design/)을 함께 봅니다.

### 6.2 증상별 트러블슈팅

| 증상 | 원인 | 확인 | 해결 |
|---|---|---|---|
| S3 요금만 급증, 에러 없음 | 새 서브넷 라우트에 S3 prefix list 경로 누락 | `describe-route-tables` | 모든 프라이빗 라우트 테이블에 Gateway Endpoint 연결 |
| 인터넷 지연 + `DataTransfer-Regional-Bytes` | NAT Gateway가 다른 AZ | AZ ID 비교 | AZ별 Zonal NAT 또는 Regional NAT 자동 모드 |
| 새 AZ 배포 직후 교차 AZ 요금 | Regional NAT 확장 중(최대 60분) | `describe-nat-gateways`의 AZ 목록 | 확장 대기, 급하면 수동 모드로 미리 지정 |
| Regional NAT가 새 AZ로 안 넓어짐 | 수동 모드거나 제약 AZ | `AvailabilityMode` | 자동 모드 전환 또는 제약 AZ에 Zonal |
| Private NAT가 필요함 | Regional NAT는 미지원 | — | Zonal NAT Gateway로 Private NAT |
| S3 트래픽이 Interface Endpoint로 과금 | Private DNS를 전체로 켬 | `DnsOptions` | Gateway Endpoint + only inbound Resolver |
| Interface Endpoint 생성 실패 `InvalidParameter` | 같은 서비스 Gateway Endpoint 없음 | 에러 메시지 | Gateway Endpoint 먼저 생성 |
| 온프레미스에서 Gateway Endpoint 접근 불가 | Gateway는 VPC 전용 | — | Interface Endpoint + Resolver 인바운드·DX |
| Pod가 `InsufficientCidrBlocks`로 실패 | 서브넷 단편화 | aws-node 로그 | Subnet CIDR Reservation 또는 전용 서브넷 |
| 노드에 새 Pod가 안 뜸 | 서브넷 IP 여유 부족 | `AvailableIpAddressCount` | Enhanced Subnet Discovery·Custom Networking |
| Pod 수가 인스턴스 대비 적음 | ENI 슬롯 한도, 프리픽스 미설정 | `maxPods` | Prefix Delegation + kubelet `maxPods` 갱신 |
| 스케일아웃 때 EC2 API 스로틀링 | `WARM_IP_TARGET` 과소 | CNI 로그 | `MINIMUM_IP_TARGET` 병행 |
| `kubectl exec`·로그 스트리밍 실패 | 클러스터 서브넷 IP 부족(X-ENI) | 클러스터 서브넷 여유 IP | 클러스터 서브넷을 `/28` 이상 전용으로 분리 |

### 6.3 체크리스트 12항목

1. 모든 프라이빗 라우트 테이블(보조 CIDR의 새 서브넷 포함)에 S3·DynamoDB Gateway Endpoint 연결이 있는가? IaC로 강제하고 있는가?
2. 워크로드·마운트 타깃·NAT Gateway가 **AZ ID 기준**으로 같은 AZ에 있는가?
3. NAT Gateway를 AZ별로 하나씩 두었거나, Regional NAT Gateway 자동 모드를 쓰고 있는가?
4. Regional NAT의 AZ 확장 지연(평균 15~20분, 최대 60분)을 배포 계획에 반영했는가?
5. 수동 모드에서 NAT가 꺼진 AZ의 트래픽이 무작위 AZ로 라우팅된다는 점을 알고 있는가?
6. Private NAT·고정 EIP 허용 목록이 필요해 Zonal NAT를 남겨 둘 곳은 어디인가?
7. S3 Interface Endpoint에 "Private DNS only for inbound Resolver endpoint"를 켜고, 같은 서비스 Gateway Endpoint를 먼저 만들었는가?
8. Interface Endpoint를 2개 이상 AZ에 두고, 서브넷 IP·보안 그룹·엔드포인트 정책을 점검했는가?
9. 엔드포인트 쿼터(Interface 50/VPC, Gateway 20/리전)와 정책 20,480자 한도를 관리하고 있는가?
10. VPC 연결은 VPC 수·CIDR 중복·L7 요구를 기준으로 Peering/TGW/Lattice/Cloud WAN 중 무엇을 골랐는지 문서화했는가?
11. EKS 서브넷은 `/19` 이상이고, 클러스터 서브넷은 X-ENI용 `/28` 이상 전용인가?
12. Prefix Delegation·Enhanced Subnet Discovery·Custom Networking·웜 풀 튜닝을 적용했고, IPv6 전환 계획이 있는가?

### 6.4 마무리

이 글의 세 가지 결론은 단순합니다.

첫째, **S3·DynamoDB 트래픽은 라우트 테이블로 결정된다.** Gateway Endpoint를 만들었는지가 아니라, 트래픽이 나가는 서브넷의 라우트 테이블에 prefix list 경로가 있는지가 중요합니다. 새 서브넷을 만들 때마다 다시 확인해야 합니다.

둘째, **비용은 같은 AZ 안에서 시작한다.** 교차 AZ 요금은 AZ 경계를 넘는 순간부터 붙으므로, NAT·마운트 타깃·엔드포인트를 워크로드와 같은 AZ에 두고 AZ 이름이 아니라 AZ ID로 검증합니다. Regional NAT Gateway는 이 실수를 구조적으로 줄여 주지만, AZ 확장에 최대 60분이 걸리고 Private NAT는 지원하지 않습니다.

셋째, **VPC 연결과 EKS IP는 선택지를 먼저 좁히면 답이 나온다.** AWS 서비스면 엔드포인트, L7 서비스 호출이면 VPC Lattice, VPC가 두세 개면 Peering, 많으면 Transit Gateway, 멀티 리전 정책이면 Cloud WAN입니다. EKS는 `/19` 서브넷과 클러스터 서브넷 `/28` 분리, Prefix Delegation과 Subnet CIDR Reservation, Custom Networking, 마지막으로 IPv6까지 순서대로 겹쳐 쓰는 것이 현실적입니다.
