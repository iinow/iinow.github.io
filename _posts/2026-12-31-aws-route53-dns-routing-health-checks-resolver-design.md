---
layout: post
title: "AWS Route 53 실무 설계 — Alias·CNAME, 라우팅 정책, 헬스 체크·ARC, Resolver와 2026년 신기능까지"
summary: "Route 53의 Alias·CNAME과 과금, 2026년 AZ affinity와 라우팅 정책, 헬스 체크·ARC, Resolver·Private Hosted Zone, DNS Firewall과 Advanced Hosted Zone까지 공식 문서로 정리한 실무 설계 가이드입니다."
image: /img/og/aws-route53-dns-routing-health-checks-resolver-design.png
image_alt: "AWS Route 53 실무 설계 — Alias·CNAME, 라우팅 정책, 헬스 체크·ARC, Resolver와 2026년 신기능까지"
category: 개발
lang: ko
ref: aws-route53-dns-routing-health-checks-resolver-design
---

<dl class="facts">
  <div><dt>표준 쿼리 100만 건</dt><dd>$0.40</dd></div>
  <div><dt>Alias 쿼리</dt><dd>무료</dd></div>
  <div><dt>AWS 헬스 체크</dt><dd>50<small>개 무료</small></dd></div>
  <div><dt>AZ affinity 쿼리</dt><dd>$2.40</dd></div>
</dl>

Route 53은 이름만 들어 보면 "도메인 하나 사서 A 레코드 하나 붙이는 곳"입니다. 그런데 운영에 들어가면 금방 이런 질문이 쏟아집니다. apex에 CNAME을 못 쓰는데 ALB를 어떻게 붙이지. A 레코드만 만들었는데 왜 100만 건당 요금이 두 배 가까이 나오지. 가중치 라우팅에서 weight를 0으로 두면 정말 트래픽이 빠지는가. 헬스 체크가 다 죽으면 Route 53은 아무것도 안 주는가. 온프레미스 DNS가 프라이빗 호스팅 존을 못 찾는 이유는 뭔가. 그리고 2025년 말부터 2026년 말 사이에 이 서비스에는 꽤 많은 것이 새로 붙었습니다.

2025년 11월 26일에는 `us-east-1`이 흔들려도 공개 DNS 레코드를 계속 바꿀 수 있는 **Accelerated Recovery**가 나왔고, 2026년 3월 9일에는 30개 리전 anycast로 어디서든 해석하는 **Route 53 Global Resolver**가 정식 출시(GA)됐습니다. 4월 14일에는 Resolver 인바운드 엔드포인트의 **DNS64**와 아웃바운드 엔드포인트의 **IPv6 인터넷 포워딩**이 열렸고, 11월 12일 **Record set protection**, 11월 17일 **DNS Firewall Automated Allowlists**와 **Infoblox 파트너 규칙(프리뷰)**, 11월 20일에는 **Advanced Hosted Zones·Change Guardrails·Public DNS fallback·AZ-affinity 라우팅**이 한꺼번에 들어왔습니다.

이 글은 2026년 12월 기준 공식 문서(`docs.aws.amazon.com/Route53/`, 가격 페이지, What's New)를 확인해, 실무에서 순서대로 마주치는 결정을 정리합니다. 달러 금액은 특별한 말이 없으면 미국 동부(버지니아 북부, `us-east-1`) 요금입니다.

1. 레코드와 호스팅 존 — Alias vs CNAME, TTL·과금, SOA·네거티브 캐싱, DNSSEC
2. 라우팅 정책 — 아홉 정책 비교, Weighted·Failover 함정, 2026년 AZ-affinity
3. 헬스 체크·장애 조치·ARC — 18% 규칙, fail-open, 프라이빗 엔드포인트 헬스 체크
4. VPC Resolver·Private Hosted Zone — 엔드포인트, Profiles, Global Resolver
5. 보안·거버넌스 — DNS Firewall, Change Guardrails, Hosted Zone Tiers, Record set protection, Accelerated Recovery
6. 클라이언트 캐싱·트러블슈팅·체크리스트 12항목

## 1. 레코드와 호스팅 존 — Alias vs CNAME, TTL·과금, SOA·DNSSEC

### 1.1 Alias와 CNAME은 같은 "별칭"이 아니다

둘 다 "다른 이름을 가리키는 레코드"지만 제약과 요금이 정반대입니다. 공식 비교 문서를 실무 기준으로 줄이면 다음과 같습니다.

| 항목 | Alias 레코드 | CNAME 레코드 |
|---|---|---|
| 가리킬 수 있는 대상 | AWS 리소스(ELB·CloudFront·API Gateway·S3 웹사이트 엔드포인트·VPC 엔드포인트·App Runner·AppSync·OpenSearch·Lightsail·Global Accelerator·VPC Lattice) 또는 같은 호스팅 존의 레코드(NS·SOA 제외) | 어느 DNS 이름이든 |
| 존 에이펙스(`example.com`) | 만들 수 있음. 단 apex에서 같은 존의 **CNAME 레코드**를 가리키는 Alias는 불가 | 만들 수 없음 |
| 레코드 타입 | AWS 리소스 대상은 A·AAAA, 같은 존 레코드 대상은 NS·SOA를 뺀 모든 타입 | CNAME |
| TTL | 설정 불가. AWS 리소스 대상은 대상의 기본값(ALB 60초), 같은 존 레코드 대상은 대상 레코드의 TTL | 직접 지정 |
| 쿼리 과금 | 아래 11개 AWS 서비스를 가리키는 A/AAAA는 무료. 같은 존의 비-Alias 레코드를 가리키면 표준 요금 | 조회할 때마다 과금. Route 53 존의 이름을 가리키면 쿼리 2건 |
| 값 갱신 | 대상 AWS 리소스의 IP 변경을 Route 53이 자동 추적 | 대상 이름만 반환 |

Alias는 DNS 표준이 아니라 Route 53만의 확장입니다. 쿼리가 들어오면 Route 53이 대상 리소스의 **현재** 주소를 그 자리에서 돌려주므로, ELB나 CloudFront의 주소가 바뀌어도 레코드를 고칠 필요가 없습니다. 같은 이유로 TTL을 직접 정할 수 없습니다(대상이 정한 값을 따릅니다). 반대로 같은 존의 다른 레코드를 가리키는 Alias는 그 레코드의 타입과 TTL을 그대로 물려받고, NS·SOA만 아니면 어떤 타입이든 쓸 수 있습니다.

무료 Alias 대상은 공식 가격 페이지가 나열하는 11가지입니다 — Elastic Load Balancing, CloudFront, Elastic Beanstalk, API Gateway, VPC 엔드포인트, S3 웹사이트 엔드포인트, App Runner, AppSync, OpenSearch, Lightsail, Global Accelerator. 여기에 2025년 6월 25일 **VPC Lattice 서비스 도메인** Alias가 추가됐습니다(커스텀 도메인이 있는 Lattice 서비스에 한해, `Evaluate target health`는 No 권장).

```mermaid
flowchart TB
  Q["클라이언트 A·AAAA 조회"] --> P{"레코드 종류"}
  P -->|"Alias"| D["AWS 리소스로 직접 응답"]
  P -->|"같은 존 Alias"| S["대상 레코드 TTL·값 사용"]
  P -->|"CNAME"| C1["대상 이름 재조회"]
  C1 --> C2["두 번째 쿼리 과금"]
  D --> F["ELB·CloudFront·API Gateway"]
  S --> F
```

### 1.2 과금과 TTL 함정 — A만 만들면 AAAA가 돈다

쿼리 단가는 라우팅 정책에 따라 다릅니다. 공개 호스팅 존의 표준 쿼리가 100만 건당 `$0.40`(월 10억 건 초과분 `$0.20`), Latency-based `$0.60`(`$0.30`), Geolocation·Geoproximity `$0.70`(`$0.35`), IP-based `$0.80`(`$0.40`), AZ affinity `$2.40`(볼륨 티어 없음)입니다. Alias라도 다음 세 경우는 무료가 아닙니다.

- **Alias 체인이 같은 존의 비-Alias 레코드에서 끝나면** 표준 쿼리 요금이 붙습니다. Alias → Alias → ELB처럼 마지막이 AWS 리소스면 체인 전체가 무료입니다.
- **이름은 맞는데 타입이 다르면** 표준 요금입니다. A 레코드만 있고 AAAA가 없는데 브라우저가 AAAA를 보내면 그 쿼리는 과금됩니다. 요즘 브라우저는 A와 AAAA를 함께 보내므로, IPv6를 안 쓸 때도 **AAAA Alias를 같이 만들어 두는 것**이 요금과 지연 모두에 이득입니다.
- **없는 이름(NXDOMAIN)과 타입 없는 이름(NODATA)** 도 표준 쿼리로 과금됩니다. 네거티브 응답도 요금이 나온다는 뜻입니다.

CNAME은 조회할 때마다 과금되고, Route 53 호스팅 존의 이름을 가리키는 CNAME은 **쿼리 2건**으로 청구됩니다. Route 53이 CNAME 이름을 먼저 돌려주고, 리졸버가 그 이름을 다시 조회하기 때문입니다. 다른 DNS 사업자 이름을 가리키면 Route 53 기준으로는 1건입니다. 같은 이유로 "apex → www"를 CNAME이 아니라 Alias로 만들면 apex에 도달한 쿼리 하나만 과금되고, www까지 Alias로 이어 두면 그 쿼리도 무료가 됩니다.

TTL에서 자주 밟는 함정은 세 가지입니다.

- 헬스 체크와 함께 쓰는 레코드는 TTL을 **60초 이하**로 두기를 문서가 권장합니다. 장애 감지 시간이 `TTL + (interval × threshold)`이기 때문입니다.
- 같은 이름·타입의 Weighted 레코드는 **모든 레코드의 TTL이 같아야** 합니다. ELB Alias(60초)와 섞는다면 비-Alias 레코드도 60초로 맞추는 편이 가중치가 의도대로 동작합니다.
- Alias는 TTL을 적을 수 없게 콘솔·API가 막아 주므로, CloudFormation·Terraform에서 `ttl`을 함께 적으면 오류가 납니다.

### 1.3 SOA와 네거티브 캐싱 — 방금 만든 레코드가 NXDOMAIN일 때

Route 53은 공개 호스팅 존을 만들 때 NS 레코드와 함께 SOA 레코드를 자동으로 만듭니다. 기본값은 대략 이런 모양입니다.

```text
ns-2048.awsdns-64.net. hostmaster.example.com. 1 7200 900 1209600 86400
```

여기서 마지막 값(MINIMUM, 86400초)과 SOA 레코드 자체의 TTL(기본 **900초**) 중 **작은 값**이 네거티브 캐싱 시간이 됩니다. 기본값이면 15분입니다. 즉 레코드를 잘못 지웠다가 1분 만에 다시 만들어도, 그 사이 조회한 리졸버는 최대 15분 동안 NXDOMAIN을 계속 돌려줍니다. 반대 방향도 위험합니다. 레코드를 만들기 **전에** 누군가 이름을 조회했다면, 레코드를 만든 뒤에도 그 리졸버는 15분을 더 기다려야 합니다.

- 배포 파이프라인에서 레코드를 지우고 다시 만들지 말고 `UPSERT`로 값만 바꾸세요.
- 서비스 오픈 전에 이름을 미리 조회해 두지 말고, 레코드를 먼저 만들어 두세요.
- 네거티브 TTL을 줄이면 오타·삭제의 회복은 빠르지만, 없는 이름을 반복 조회하는 트래픽의 쿼리 요금이 늘어납니다.

### 1.4 DNSSEC — 서명은 공개 존만, 검증은 VPC 단위

DNSSEC 서명은 **공개 호스팅 존 전용**입니다. 프라이빗 호스팅 존에는 KSK를 만들거나 서명을 켤 수 없고, VPC에서의 서명 검증은 별도로 **VPC 단위 DNSSEC validation**을 켭니다.

- **키 구조**: KSK는 사용자가 소유한 AWS KMS **비대칭 고객 관리형 키**(키 스펙 `ECC_NIST_P256`, 키 용도 sign and verify, `us-east-1`에 있어야 함)를 기반으로 만들고, 키 정책에 `dnssec-route53.amazonaws.com`의 `DescribeKey`·`GetPublicKey`·`Sign` 권한을 줍니다. ZSK는 Route 53이 관리합니다. KSK는 존당 최대 2개입니다.
- **TTL 상한**: 서명을 켜면 존의 TTL이 최대 **1주일**로 제한됩니다. 1주일보다 큰 TTL을 적어도 오류는 안 나지만 Route 53이 1주일로 강제합니다.
- **신뢰 체인**: 서명을 켠 뒤 부모 존(또는 도메인 등록기관)에 **DS 레코드**를 넣어야 검증 리졸버가 서명을 확인합니다. Route 53 등록기관이면 콘솔에서 키 타입·알고리즘(ECDSAP256SHA256, 타입 13)·다이제스트(SHA-256, 타입 2)·공개 키를 넣습니다. 문서는 켜기 전에 존 최대 TTL을 1시간으로 낮추고, DS TTL을 5분(300초)으로 두기를 권합니다.
- **운영 알람**: `DNSSECInternalFailure`와 `DNSSECKeySigningKeysNeedingAction`을 CloudWatch 알람으로 걸어 두세요. 서명 관련 오류가 나면 존 전체가 해석 불가가 될 수 있습니다.
- **VPC 검증**: VPC의 DNSSEC validation을 켜면 VPC Resolver가 공개 서명 이름을 검증하고, 서명이 틀리면 `SERVFAIL`을 돌려줍니다. 켜고 끄는 데 몇 분이 걸리고, 공개 레코드 해석에 영향을 줄 수 있으므로 먼저 테스트 VPC에서 확인합니다. VPC Resolver는 DO(EDNS) 비트와 CD 비트를 무시하므로 DNSSEC 레코드를 돌려주지 않고 AD 비트도 세우지 않습니다.

```bash
# KSK 생성 → 서명 활성화 → DS 레코드 값 확인 (us-east-1 기준)
aws route53 create-key-signing-key \
  --hosted-zone-id Z1D633PJN98FT9 \
  --key-management-service-arn arn:aws:kms:us-east-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab \
  --name prod-ksk-2026 --status ACTIVE --caller-reference prod-ksk-2026-12

aws route53 enable-hosted-zone-dnssec --hosted-zone-id Z1D633PJN98FT9
aws route53 get-dnssec --hosted-zone-id Z1D633PJN98FT9 --query 'KeySigningKeys[].Dnskey'

# VPC 단위 검증 켜기
aws route53resolver update-resolver-dnssec-config --resource-id vpc-0abc1234 --validation ENABLE
```

## 2. 라우팅 정책 — 아홉 정책 비교, Weighted·Failover, AZ-affinity

### 2.1 정책 한눈에 비교

Route 53이 지원하는 라우팅 정책은 2026년 11월 기준 아홉 가지입니다. Private Hosted Zone에서 쓸 수 있는지(문서 기준)와 단가를 함께 정리했습니다.

| 정책 | 응답을 고르는 기준 | PHZ | 쿼리 100만 건 | 주 용도 |
|---|---|---|---|---|
| Simple | 레코드 하나(값 여러 개 가능) | 예 | $0.40 | 단일 엔드포인트, 라운드로빈 IP |
| Weighted | 가중치 합에 비례해 무작위 | 예 | $0.40 | 카나리·블루/그린 |
| Latency-based | 리전 간 지연이 가장 낮은 곳 | 예 | $0.60 | 멀티 리전 액티브-액티브 |
| Failover | PRIMARY / SECONDARY | 예 | $0.40 | 액티브-패시브 DR |
| Geolocation | 사용자의 국가·대륙 | 예 | $0.70 | 규제·콘텐츠 지역 제한 |
| Geoproximity | 리소스 위치 + bias | 예 | $0.70 | 리전 간 트래픽 비율 조정 |
| Multivalue answer | healthy 레코드 최대 8개 무작위 | 예 | $0.40 | 간단한 클라이언트 분산 |
| IP-based | 클라이언트 IP가 속한 CIDR | 아니오 | $0.80 | ISP·사내망별 응답 |
| AZ-affinity (2026-11-20) | 쿼리가 출발한 AZ·Zone Group·리전 | 예 | $2.40 | 같은 AZ 리소스로 고정 |

IP-based는 계정당 CIDR 컬렉션 5개, 컬렉션당 1,000 블록까지이며, 저장하는 CIDR 블록 1,000개까지는 무료입니다. 초과분은 블록당 월 `$0.0015`입니다. AZ affinity는 볼륨 티어가 없고 공개·프라이빗 호스팅 존 모두 쿼리마다 과금됩니다(상용 리전만).

같은 이름·타입에 만들 수 있는 레코드 수는 정책마다 다릅니다. Weighted·Latency·Geolocation·Multivalue·IP-based는 100개, Geoproximity는 30개가 기본 한도이고, 한 레코드 세트에 들어가는 값은 400개까지입니다.

### 2.2 Weighted와 Failover에서 자주 틀리는 것

**Weighted**는 가중치 합을 분모로 비율을 정합니다. 자주 쓰는 패턴과 함정은 이렇습니다.

- **weight 0**은 응답 후보에서 빠집니다. 헬스 체크는 계속 돌기 때문에 그 레코드가 healthy로 돌아오는지 관찰할 수 있고, 다시 weight를 올리면 바로 합류합니다. 배포 drain에 좋습니다.
- 같은 이름·타입의 Weighted 레코드는 **TTL이 전부 같아야** 합니다. 그리고 Alias로 ELB를 가리키면 TTL이 60초로 고정되므로, 같은 그룹의 비-Alias 레코드도 60초로 맞추세요. 문서가 명시하는 이유는 TTL이 다르면 weight로 의도한 비율이 흐트러지기 때문입니다.
- Weighted 레코드 하나에 헬스 체크를 걸지 않으면 Route 53은 그 레코드를 **항상 healthy**로 봅니다. 가중치가 큰 레코드에 헬스 체크를 빠뜨리면 장애 시 우회가 되지 않습니다.

**Failover**는 두 레코드(`PRIMARY`·`SECONDARY`)의 조합입니다. 규칙은 네 줄로 정리됩니다.

- primary가 healthy면 secondary 상태와 무관하게 primary만 응답합니다.
- primary가 unhealthy고 secondary가 healthy면 secondary를 응답합니다.
- **둘 다 unhealthy면 primary를 응답합니다**(fail-open).
- secondary에 헬스 체크를 안 붙이면 primary가 unhealthy일 때 secondary를 무조건 응답합니다.

Failover Alias 레코드는 `EvaluateTargetHealth`를 반드시 `true`로 둬야 합니다. Alias 레코드에 헬스 체크를 **직접** 붙이는 것은 권장되지 않고, 붙이면서 `EvaluateTargetHealth`도 Yes로 두면 **둘 다 healthy여야** 응답합니다. Alias가 같은 존의 비-Alias 레코드(예: Weighted 레코드 묶음)를 가리키면 그 레코드들에도 헬스 체크를 걸어야 합니다.

`EvaluateTargetHealth`가 실제로 운영 이득을 주는 대상은 ELB와 로드밸런서가 붙은 Elastic Beanstalk입니다. S3, VPC 인터페이스 엔드포인트, API Gateway, Global Accelerator, OpenSearch, VPC Lattice처럼 고가용성으로 설계된 리소스는 이 값으로 얻는 이득이 없으므로, 장애 조치가 필요하면 Route 53 헬스 체크를 따로 씁니다.

```hcl
# 공개 존 + apex Alias + Weighted 레코드 + 헬스 체크
resource "aws_route53_zone" "main" {
  name    = "example.com"
  comment = "prod public zone"
}

# apex → ALB. Alias에는 ttl을 적지 않는다(대상 기본값 60초)
resource "aws_route53_record" "apex" {
  zone_id = aws_route53_zone.main.zone_id
  name    = "example.com"
  type    = "A"

  alias {
    name                   = aws_lb.app.dns_name
    zone_id                = aws_lb.app.zone_id
    evaluate_target_health = true
  }
}

resource "aws_route53_health_check" "blue" {
  fqdn              = "blue.example.com"
  port              = 443
  type              = "HTTPS"
  resource_path     = "/healthz"
  failure_threshold = 3      # 기본 3, 1~10
  request_interval  = 30     # 10을 쓰면 fast interval 옵션 요금
  search_string     = "ok"   # 문자열 매칭 옵션 요금
}

resource "aws_route53_record" "app_blue" {
  zone_id         = aws_route53_zone.main.zone_id
  name            = "app.example.com"
  type            = "A"
  ttl             = 60
  records         = [aws_eip.blue.public_ip]
  set_identifier  = "blue"
  health_check_id = aws_route53_health_check.blue.id

  weighted_routing_policy {
    weight = 100
  }
}

# private hosted zone — VPC 연결
resource "aws_route53_zone" "internal" {
  name = "internal.example.com"
  vpc {
    vpc_id = aws_vpc.app.id
  }
}
```

### 2.3 AZ-affinity — 2026년 11월 20일 추가된 라우팅

AZ-affinity는 **VPC 안에서 출발한 쿼리**를 같은 가용 영역(AZ)의 리소스로 보내는 정책입니다. 목적은 두 가지입니다 — 같은 AZ 안에서 통신해 지연을 줄이고, AZ를 넘는 데이터 전송 비용을 피합니다. 기존에는 Latency-based나 Geoproximity로 비슷한 효과를 냈지만, AZ를 정확히 고정하지는 못했습니다.

동작 순서는 가장 구체적인 위치에서 가장 넓은 위치로 내려가는 5단계입니다.

1. **Availability Zone** — 쿼리가 출발한 AZ. AZ 이름(`us-east-1a`)이 아니라 **AZ ID**(`use1-az1`)를 적습니다. AZ 이름은 계정마다 다른 AZ를 가리킬 수 있기 때문입니다.
2. **Zone Group** — 그 AZ가 속한 그룹(`us-east-1-zg-1`).
3. **Region** — 리전 코드(`us-east-1`).
4. **Partition** — 파티션 이름(`aws`). 인터넷이 아닌 AWS 내부 쿼리의 최후 폴백.
5. **Global** — 인터넷 등 나머지 모든 쿼리(`global`).

레코드가 없는 단계는 건너뜁니다. 쿼리가 어느 AZ에서 왔는지는 VPC Resolver가 Route 53에 알려 주며, 이는 공개·프라이빗 호스팅 존 모두에 적용됩니다. 반대로 VPC Resolver를 거치지 않은 쿼리(인터넷, 네임서버로 직접 보낸 쿼리)는 **Global 레코드에만** 매칭됩니다. Global 레코드가 없으면 Route 53은 NOERROR에 답이 없는 **NODATA**를 돌려주므로, Global 레코드를 하나는 만들어 두기를 권장합니다.

```mermaid
flowchart TB
  Q["VPC Resolver 조회"] --> L1{"AZ 레코드 정상?"}
  L1 -->|"예"| A1["같은 AZ 리소스"]
  L1 -->|"아니오"| L2{"Zone Group 정상?"}
  L2 -->|"예"| A2["Zone Group 리소스"]
  L2 -->|"아니오"| L3{"Region 정상?"}
  L3 -->|"예"| A3["Region 리소스"]
  L3 -->|"아니오"| L4{"Partition 정상?"}
  L4 -->|"예"| A4["Partition 리소스"]
  L4 -->|"아니오"| A5["Global 레코드"]
```

운영에서 알아 둘 제약은 이렇습니다.

- **헬스 체크를 꼭 붙이세요.** 헬스 체크가 없는 AZ-affinity 레코드는 Route 53이 항상 healthy로 보므로, 그 AZ가 죽어도 상위 위치로 폴백하지 않습니다. 모든 레코드가 unhealthy면 가장 구체적인 레코드를 그대로 돌려줍니다.
- 같은 이름·타입에 AZ-affinity가 아닌 레코드를 섞을 수 없고, 레코드마다 `SetIdentifier`가 필요합니다(가중치 등 다른 라우팅 요소와 함께 쓸 수 없음).
- Local Zones, Wavelength Zones, Outposts는 위치 타입으로 지원하지 않습니다. 위치 ID는 소문자로 적습니다.
- **접근 제어가 아닙니다.** 어느 레코드를 답할지만 고르지, 특정 클라이언트만 받게 하지는 않습니다.
- Traffic Flow 정책에서는 지원하지 않습니다. 콘솔의 DNS 확인 도구와 `TestDNSAnswer` API도 AZ-affinity를 지원하지 않으므로, AZ마다 EC2에서 `dig`로 **VPC Resolver에** 질의해 확인합니다.

```bash
# AZ ID와 Zone Group 확인
aws ec2 describe-availability-zones --region us-east-1 \
  --filters Name=zone-type,Values=availability-zone \
  --query "AvailabilityZones[].[ZoneId,GroupName]" --output text

# AZ-affinity 레코드 (SetIdentifier 필수, AZAffinity 블록 사용)
aws route53 change-resource-record-sets \
  --hosted-zone-id Z1D633PJN98FT9 \
  --change-batch '{
    "Changes": [{
      "Action": "UPSERT",
      "ResourceRecordSet": {
        "Name": "api.example.com",
        "Type": "A",
        "SetIdentifier": "use1-az1",
        "TTL": 30,
        "ResourceRecords": [{"Value": "10.0.1.10"}],
        "HealthCheckId": "hc-use1-az1",
        "AZAffinity": {"LocationType": "AvailabilityZone", "LocationId": "use1-az1"}
      }
    }]
  }'
```

### 2.4 정책 선택은 이렇게 좁힙니다

- 단일 엔드포인트(또는 한 레코드에 여러 IP) → **Simple**.
- 멀티 리전 액티브-액티브 → **Latency-based** + 모든 레코드에 헬스 체크(리전 Alias는 `EvaluateTargetHealth = Yes`).
- 배포 비율 조절·카나리 → **Weighted**. weight 0 drain과 함께 쓰면 롤백이 빠릅니다.
- 액티브-패시브 DR → **Failover** + (**ARC routing control**로 수동 전환 경로를 따로 확보).
- 같은 AZ 안에서 트래픽을 묶고 싶다 → **AZ-affinity**. 단 쿼리 단가가 `$2.40`으로 표준의 6배이므로, AZ 간 전송료 절감이 단가를 상회하는 규모에서만 씁니다.
- 데이터 레지던시·콘텐츠 제약 → **Geolocation**. ISP·사내망 단위 분기는 **IP-based**(PHZ 불가).

## 3. 헬스 체크·장애 조치·ARC

### 3.1 헬스 체크 다섯 가지

| 유형 | 대상을 어떻게 보나 | 핵심 규칙 |
|---|---|---|
| 공개 엔드포인트 | 인터넷에서 IP 또는 도메인으로 HTTP·HTTPS·TCP 요청 | 간격 30초(기본) 또는 10초(fast), 연속 실패 `failure_threshold`(기본 3, 1~10) |
| 계산형(calculated) | 다른 헬스 체크 최대 255개 | AND / OR / "y개 중 x개" 조합 |
| CloudWatch 알람 | 알람의 데이터 스트림 | 표준 해상도만, 지표 수식·M-of-N 불가, 같은 계정만, `ALARM` 상태를 기다리지 않고 판정 |
| 프라이빗 엔드포인트 | VPC 안 헬스 체크 소스에서 사설 IP·도메인으로 | 소스는 3개 AZ의 서브넷 3개(버지니아 북부는 2개), 소스당 헬스 체크 200개, 계정당 소스 5개 |
| ARC routing control | routing control의 on/off 상태 | `RECOVERY_CONTROL` 타입, failure threshold 미지원 |

공개 엔드포인트 판정은 "하나라도 응답하면 healthy"가 아닙니다. 전 세계 헬스 체커의 **18% 초과**가 healthy라고 보고해야 Route 53이 healthy로 봅니다. 이 값은 어떤 리전의 체커만 네트워크 단절로 실패해도 전체가 unhealthy가 되지 않게 하려는 설계입니다. 개별 체커의 기준은 다음과 같습니다.

- HTTP/HTTPS: TCP 연결 4초 이내, 연결 후 2초 이내에 2xx 또는 3xx 응답. HTTPS는 **인증서를 검증하지 않습니다**(만료·자체 서명이어도 통과).
- TCP: 연결 10초 이내.
- 문자열 매칭: 응답 본문의 **첫 5,120바이트** 안에 문자열이 있어야 합니다. 헤더는 RFC 7230 형식이어야 하고 총 16,384바이트를 넘으면 안 됩니다.
- 새로 만든 헬스 체크는 판정할 데이터가 쌓일 때까지 healthy로 간주합니다(상태 반전 옵션을 켰으면 unhealthy로 간주).

프라이빗 엔드포인트 헬스 체크는 2026년 11월에 추가된 유형입니다. VPC 안에 **헬스 체크 소스**를 만들고, 그 소스가 사설 IP·도메인으로 요청을 보냅니다. 인터넷에 아무것도 노출하지 않고 내부 ALB·EC2·온프레미스(Direct Connect·VPN 경유) 상태를 DNS 장애 조치에 연결할 수 있습니다.

### 3.2 비용 — 50개까지는 AWS 엔드포인트 무료

- 같은 계정에 있거나 계정에 연결된 **AWS 엔드포인트 헬스 체크는 최대 50개 무료**입니다. 계산형·CloudWatch 알람 기반 헬스 체크도 AWS 엔드포인트 헬스 체크로 청구됩니다. ELB와 S3 웹사이트 엔드포인트 헬스 체크는 AWS가 자동으로 만들고 무료입니다.
- 50개를 넘으면 기본 헬스 체크가 AWS 엔드포인트 월 `$0.50`, 비-AWS 엔드포인트 월 `$0.75`입니다.
- 선택 기능은 **기능마다** 월 `$1.00`(비-AWS는 `$2.00`)입니다 — HTTPS, 문자열 매칭, fast interval(10초), 지연 측정.
- 프라이빗 엔드포인트 헬스 체크는 **헬스 체크 소스의 AZ당 시간당 `$0.125`(최소 3개 AZ)** 에 기본 헬스 체크 월 `$0.50`, 선택 기능 월 `$1.00`이 더해집니다. 소스 하나가 AZ 3개면 시간당 `$0.375`, 월 약 `$274`가 소스 비용만으로 나옵니다.
- 기본 한도는 활성 헬스 체크 200개, 헬스 체크 소스 5개, 소스당 헬스 체크 200개입니다.

### 3.3 fail-open — 다 죽으면 다 살려서 보낸다

문서에서 가장 중요한 문장은 "**헬스 체크가 없는 레코드는 항상 healthy**", "**모두 unhealthy면 모두 healthy로 간주**"입니다.

- 같은 이름·타입 그룹에서 헬스 체크가 없는 레코드는 항상 응답 후보에 들어갑니다. Alias에 `EvaluateTargetHealth = No`를 두고 헬스 체크도 없으면 대상이 죽어도 healthy로 봅니다.
- 그룹의 모든 레코드가 unhealthy면 Route 53은 아무 근거 없이 고를 수 없으므로 **모든 레코드를 healthy로 되돌려** 정책(가중치 등)대로 응답합니다. Failover면 primary를 돌려주고, Multivalue면 최대 8개의 unhealthy 레코드를 돌려줍니다.
- 이 fail-open은 "헬스 체크 설정 오류나 과부하로 정상 엔드포인트까지 빠지는" 연쇄 장애를 막는 장치입니다. 반대로, 엔드포인트가 정말 다 죽었을 때도 Route 53은 답을 주므로 클라이언트는 연결 거부·503을 보게 됩니다. 여기서 상태 코드를 제대로 돌려주는 앱과, DNS TTL·커넥션 풀 타임아웃을 짧게 가져가는 설계가 중요합니다.

장애 조치 시간은 근사적으로 이렇게 계산합니다.

```text
failover ≈ TTL + (request_interval × failure_threshold)
예: TTL 60초 + 10초 × 3회 = 90초 (30초 간격이면 60 + 90 = 150초)
```

여기에 리졸버 캐시, 클라이언트(JVM 30초 등) 캐시, 열려 있는 TCP 커넥션의 수명이 더해집니다.

```mermaid
sequenceDiagram
  participant HC as Route 53 헬스 체커
  participant EP as 앱 엔드포인트
  participant DNS as Route 53 DNS
  participant C as 클라이언트
  HC->>EP: 30초마다 HTTPS /healthz
  EP-->>HC: 503 응답
  HC->>HC: 연속 3회 실패 → unhealthy
  C->>DNS: app.example.com A 조회
  DNS-->>C: SECONDARY 레코드 반환
  Note over HC,DNS: healthy 체커 18% 이하이면 unhealthy · TTL 60초 뒤 모든 리졸버에 전파
```

### 3.4 ARC routing control — 수동 페일오버 스위치

헬스 체크가 자동으로 넘겨 주는 것과 별개로, "사람이 지금 넘긴다"는 결정을 API로 내려야 할 때가 있습니다. **Amazon Application Recovery Controller(ARC)의 routing control**이 그 스위치입니다.

- routing control은 켜고 끄는 **on/off 스위치**이고, Route 53의 특별한 헬스 체크(`RECOVERY_CONTROL` 타입)와 연결됩니다. Failover 레코드의 헬스 체크로 이 SW를 걸어 두면, 상태를 Off로 바꾸는 순간 DNS가 다음 레코드로 넘어갑니다.
- **데이터 플레인**은 고객마다 만드는 클러스터가 **5개 리전**의 독립 엔드포인트로 구성됩니다. 상태 변경은 5개 중 쿼럼으로 전파되고, 평균 5초·최대 15초 안에 일관됩니다. 항상 5개 중 3개 이상 엔드포인트에 접근할 수 있고, 클러스터는 단일 테넌트입니다.
- **컨트롤 플레인**(클러스터·컨트롤 패널·routing control 생성)은 `us-west-2`의 Recovery Control Configuration API이고 고가용성이 아닙니다. 장애 중에는 데이터 플레인의 Recovery Cluster API/CLI로 상태만 바꿉니다.
- **safety rules**로 사고를 막습니다. Assertion rule은 "이 묶음에서 최소 하나는 On"처럼 조건을 어기면 상태 변경을 거부하고(전체 On을 꺼 버리는 fail-open 방지), Gating rule은 상위 스위치가 On일 때만 하위 routing control을 바꾸게 합니다.

같은 테이블에 있던 **readiness check**는 새 고객 접수를 중단했습니다(2026년 4월 30일). 기존 고객은 계속 쓸 수 있지만, 새 설계라면 AWS가 안내하는 **ARC Region switch**(계획 평가 기능 포함)로 옮겨야 합니다. readiness check는 애플리케이션 건강 상태나 페일오버 트리거가 아니라 "대기 리전의 용량·쿼터·라우팅 설정이 운영과 같은가"를 감시하는 기능이라는 점도 기억해 둘 만합니다.

## 4. VPC Resolver·Private Hosted Zone·Global Resolver

### 4.1 VPC Resolver(.2)와 프라이빗 호스팅 존

모든 VPC에는 VPC Resolver가 있고, VPC CIDR의 **+2 주소**가 그 끝입니다(AZ마다 하나). VPC 안의 인스턴스는 이 주소로 쿼리를 보내고, VPC Resolver는 (1) VPC 내부의 EC2 이름, (2) VPC에 연결된 프라이빗 호스팅 존의 레코드, (3) 공개 도메인에 대한 재귀 조회를 답합니다.

- **프라이빗 호스팅 존(PHZ)** 은 이름 공간과 레코드를 VPC에만 보이게 합니다. 한 존에 VPC를 최대 300개까지 연결할 수 있고(그 이상은 Route 53 Profiles 권장), 다른 계정의 VPC를 연결하려면 소유 계정이 authorization을 만들어야 합니다(한도 1,000).
- 이름이 겹치는 PHZ(`example.com`과 `accounting.example.com`)가 있으면 그 이름에 대해 권한이 있는, **더 구체적인 존**이 응답합니다.
- **포워딩 규칙이 PHZ보다 우선합니다.** 같은 도메인에 Resolver forwarding rule이 있으면 그 규칙으로 쿼리가 나가므로, PHZ를 만들었는데 응답이 이상하면 VPC에 연결된 규칙을 의심하세요.
- **PHZ는 도메인 전체에 권한을 가집니다.** PHZ에 `www.example.com`만 있고 공개 DNS에는 `partner.example.com`이 있어도, VPC에서는 후자가 NXDOMAIN입니다. 이 문제를 없애는 기능이 2026년 11월 20일 추가된 **Public DNS fallback**입니다.

**Public DNS fallback**은 `ADVANCED` 티어의 프라이빗 호스팅 존에서 켜는 설정입니다. PHZ에 이름이 없으면 NXDOMAIN을 돌려주는 대신 공개 DNS에 다시 질의합니다. 단, 다음 이름은 NXDOMAIN이 아니라서 폴백하지 않습니다.

- 존 에이펙스(`example.com`) — SOA·NS가 항상 있어 존재하는 이름으로 보입니다. apex에 필요한 A·MX 등은 PHZ에도 만들어야 합니다.
- 와일드카드 레코드에 매칭되는 이름(`*.example.com`).
- NS 위임된 서브도메인 — 리퍼럴이 가므로 VPC Resolver delegation rule이 필요합니다.

설정을 바꾸면 60초 안에 전파되지만, 이미 캐시된 NXDOMAIN은 기본 SOA 기준 최대 15분 남습니다. 포워딩 규칙이 같은 도메인을 덮으면 폴백은 적용되지 않고, DNS Firewall 규칙은 폴백 쿼리에도 그대로 적용됩니다.

### 4.2 Resolver 엔드포인트 — 하이브리드 DNS의 표준 경로

온프레미스나 다른 VPC의 DNS와 프라이빗 이름을 주고받으려면 **Resolver 엔드포인트**를 만듭니다. 각 엔드포인트 주소마다 ENI가 하나씩 생기고, ENI는 **최소 2개(최대 20개)**, 서로 다른 AZ에 두기를 권합니다.

| 구분 | 하는 일 | 비고 |
|---|---|---|
| Inbound 엔드포인트 | 온프레미스 DNS가 이 주소로 포워딩하면 VPC Resolver가 PHZ·공개 이름을 답함 | Do53·DoH·DoH-FIPS(인바운드만), IPv4·IPv6·dual-stack |
| Outbound 엔드포인트 | VPC Resolver가 조건부 포워딩 규칙에 따라 온프레미스 DNS로 쿼리를 내보냄 | Do53·DoH, 대상 DoH 서버는 공인 CA 인증서 필요 |
| Inbound delegation 엔드포인트 | 온프레미스가 Route 53 PHZ의 서브도메인에 대한 권한을 위임받음(2025-06-24) | Do53만 |

- **요금**: ENI당 시간당 `$0.125`(엔드포인트당 최소 2개 ≈ 월 `$180`), 엔드포인트를 통과한 쿼리 100만 건당 `$0.40`(월 10억 건 초과분 `$0.20`). VPC 안에서 로컬로 해석되는 쿼리는 무료입니다.
- **VPC CIDR +2 주소로 직접 포워딩하지 마세요.** 온프레미스나 다른 VPC의 DNS 서버가 VPC의 +2 주소로 프라이빗 이름을 직접 질의하는 것은 지원되지 않고 불안정할 수 있습니다. 반드시 Inbound 엔드포인트를 씁니다.
- Inbound 엔드포인트는 **재귀 쿼리만** 받습니다. 온프레미스 서버가 권한 질의를 보내면 해석이 실패합니다.
- 보안 그룹이 TCP/UDP 53을 허용해야 하고, 보안 그룹의 연결 추적(connection tracking)이 켜지면 인바운드 ENI IP당 처리량이 최대 **1,500 QPS** 수준까지 떨어질 수 있습니다. 문서는 untracked connections 구성을 권합니다.
- **DNS64와 IPv6**: 2026년 4월 14일부터 Inbound 엔드포인트에서 DNS64를 켤 수 있습니다. IPv4만 있는 이름에 `64:ff9b::/96` 접두사를 붙인 AAAA를 합성해, IPv6 전용 온프레미스 클라이언트가 NAT64와 함께 IPv4 서비스에 닿게 합니다. 같은 날 Outbound 엔드포인트는 인터넷 게이트웨이를 통해 **공개 IPv6 네임서버로** 포워딩할 수 있게 됐습니다(기본은 꺼짐, egress-only IGW·보안 그룹·NACL로 보호).
- Outposts 랙의 Local Network Interface가 켜진 서브넷은 Resolver 엔드포인트와 호환되지 않습니다.

```bash
# Inbound 엔드포인트 (서로 다른 AZ의 서브넷 2개)
aws route53resolver create-resolver-endpoint \
  --name inbound-hybrid --direction INBOUND \
  --ip-addresses '[{"SubnetId":"subnet-aaa","Ip":"10.0.1.10"},{"SubnetId":"subnet-bbb","Ip":"10.0.2.10"}]' \
  --security-group-ids sg-0123456789abcdef0

# 조건부 포워딩 규칙 — corp.example.com을 온프레미스 DNS로
aws route53resolver create-resolver-rule \
  --creator-request-id corp-rule-2026-12 \
  --rule-type FORWARD --domain-name corp.example.com \
  --resolver-endpoint-id rslvr-out-0123456789abcdef0 \
  --target-ips '[{"Ip":"10.10.0.53","Port":53}]'
```

```mermaid
flowchart TB
  OP["온프레미스 DNS"] --> IE["Inbound 엔드포인트"]
  IE --> R["VPC Resolver .2"]
  VPC["VPC 워크로드"] --> R
  R --> PHZ["Private Hosted Zone"]
  R --> FW["DNS Firewall 규칙 그룹"]
  FW --> PUB["공개 DNS 재귀 조회"]
  R --> OE["Outbound 엔드포인트"]
  OE --> CORP["온프레미스 권한 서버"]
```

### 4.3 Route 53 Profiles — 2026년 11월 9일부터 VPC당 프로필 2개

VPC가 많아지면 프라이빗 호스팅 존 연결, Resolver 규칙, DNS Firewall 규칙 그룹, 인터페이스 VPC 엔드포인트, 쿼리 로깅 설정을 VPC마다 반복해 붙이는 일이 병목이 됩니다. **Route 53 Profiles**는 이 조합을 하나로 묶어 여러 VPC와 계정(RAM 공유)에 한 번에 적용합니다. 프로필 자체에 직접 정하는 설정도 있습니다 — Resolver 규칙의 역방향 DNS 조회, DNS Firewall failure mode, DNSSEC validation.

2026년 11월 9일부터는 **한 VPC에 프로필을 최대 2개** 연결할 수 있습니다. 팀이 다르면(보안팀은 Firewall, 네트워크팀은 PHZ·포워딩 규칙) 프로필을 나눠 각자 최소 권한으로 관리하고, VPC에는 우선순위를 매깁니다.

- 우선순위는 **100~9900**이고 숫자가 **작을수록** 높습니다. 프로필이 하나뿐이면 생략할 수 있고 기본 100입니다. 이전에 만든 연결도 100입니다.
- **Resolver 규칙·PHZ**: 우선순위가 가장 높은 프로필 중 **도메인에 매칭되는 규칙이 있는 첫 프로필**이 이깁니다. 뒤 프로필은 더 구체적인 규칙이 있어도 **평가하지 않습니다**. 그다음 로컬 VPC 설정과 비교해 더 구체적인 이름이 이기고, 같으면 로컬 VPC가 이깁니다.
- **DNS Firewall**: VPC에 직접 연결한 규칙 그룹과, 매칭되는 규칙이 있는 가장 높은 우선순위 프로필의 규칙 그룹만 함께 평가합니다. 규칙 그룹 우선순위가 같으면 VPC 직접 연결이 이깁니다.
- **쿼리 로깅**: 연결된 모든 프로필의 로깅 설정으로 모두 기록합니다(우선순위 무관).
- 프로필 수준 설정(역방향 조회·Firewall failure mode·DNSSEC 검증)은 그 설정을 정한 가장 높은 우선순위 프로필을 따릅니다.
- **요금**: 계정·리전 단위로 시간당 `$0.75`(모든 프로필 합쳐 VPC 연결 100개까지), 100개 초과분은 연결당 시간당 `$0.0014`입니다. 프로필 소유 계정이 RAM 수혜 계정의 연결까지 냅니다.

### 4.4 Global Resolver — 2026년 3월 9일 GA, 30개 리전 anycast

**Route 53 Global Resolver**는 VPC 밖(지사·데이터센터·재택)의 클라이언트가 공인 anycast IP로 접속해 공개 도메인과 Route 53 프라이빗 호스팅 존을 함께 해석하는 리졸버입니다. 2025년 12월 preview(11개 리전)를 거쳐 2026년 3월 9일 **30개 리전**(서울 포함)에서 GA됐고, IPv4·IPv6 쿼리 트래픽을 모두 받습니다.

- **접속 프로토콜**: Do53·DoH·DoT. 클라이언트는 IP 허용 목록 또는 토큰(만료·폐기 가능)으로 인증해야 합니다. 배포마다 고객 전용 공인 anycast IPv4 주소 2개가 주어지고, 가장 가까운 선택 리전으로 라우팅됩니다.
- **DNS view**: 클라이언트 그룹별로 어떤 PHZ와 어떤 필터링 규칙을 적용할지 나눌 수 있습니다.
- **필터링**: DNS Firewall과 같은 기능(관리형 목록, 사용자 목록, DGA·DNS tunneling·Dictionary DGA)입니다. **Dictionary DGA** 탐지는 GA와 함께 들어왔습니다.
- **프라이빗 연결**: 2026년 11월 17일 Cloud WAN 기반 프라이빗 연결(Direct Connect·VPN)이, 12월 1일에는 Cloud WAN **core network endpoint**가 추가됐습니다(글로벌 리졸버당 1개, core network 정책 버전 `2026.10` 필요).
- **관측**: 2026년 10월 1일부터 CloudWatch 메트릭 필터·Contributor Insights·Logs Insights로 쿼리 로그를 분석할 수 있습니다.
- **요금**: 리전 시간 요금과 쿼리 요금의 2부제입니다. 처음 2개 리전은 필터링 포함 시간당 `$5.00`(미포함 `$4.50`), 추가 리전은 리전당 시간당 `$1.50`(`$0.75`), 배포당 월 10억 건 초과 쿼리는 100만 건당 `$1.50`입니다. 신규 고객은 30일 무료 체험(필터링 포함 2개 리전, 10억 쿼리까지)이 있습니다.

## 5. 보안·거버넌스 — DNS Firewall, Change Guardrails, Tiers, Accelerated Recovery

### 5.1 Resolver DNS Firewall

DNS Firewall은 VPC Resolver가 밖으로 내보내는 쿼리를 도메인 이름 기준으로 검사하는 장치입니다. 규칙 그룹을 VPC에 직접 연결하거나 Profiles·Firewall Manager·RAM으로 배포하고, 규칙은 우선순위가 낮을수록 먼저 평가되며 첫 매칭에서 멈춥니다. 동작은 `ALLOW`, `BLOCK`, `ALERT` 세 가지이고, `BLOCK` 응답은 NXDOMAIN·NODATA·지정 응답 중에서 고를 수 있습니다. 도메인 목록 규칙은 쿼리 타입(예: MX)을 예외로 허용할 수도 있습니다.

| 구분 | 과금 | 내용 |
|---|---|---|
| Foundational | 쿼리 100만 건당 `$0.60`(월 10억 건 초과분 `$0.40`), 사용자 도메인 목록의 도메인당 월 `$0.0005` | 관리형 도메인 목록은 무료, 목록에 매칭된 쿼리는 과금 |
| Advanced | Advanced 규칙이 하나 이상 있는 규칙 그룹에 대해 VPC 연결당 **시간당 `$0.16`** | DGA, DNS tunneling, Dictionary DGA(2025-11-17), 신뢰도 High/Medium/Low |
| Automated Allowlists | Advanced 요금에 포함(추가 비용 없음) | 2026년 11월 16일. 1시간~7일 관찰 창으로 VPC가 실제 조회한 도메인 목록을 만들고 새 도메인을 표시 |
| 파트너 규칙(Infoblox) | 프리뷰 동안 Infoblox 구독 무료, DNS Firewall Advanced 요금 적용 | 2026년 11월 17일 프리뷰. Marketplace 구독 후 규칙 그룹에 추가 |

- Advanced 규칙에는 `ALLOW`가 없습니다. 예외 도메인은 별도 사용자 목록에 `ALLOW` 규칙을 더 높은 우선순위로 두는 방식입니다.
- **Network Firewall resolved IP validation**(2026년 10월 21일): 목적지 IP가 VPC Resolver가 방금 돌려준 주소인지 Network Firewall이 검증합니다. 도메인 필터링을 IP 기반으로 우회하는 CNAME·직접 IP 접속을 막고, SFTP·SSH 같은 프로토콜까지 보호를 넓힙니다.
- **DNS Firewall은 도메인만 봅니다.** IP로 풀어서 차단하지 않고, HTTPS·SSH·TLS·FTP 같은 다른 프로토콜은 필터링하지 않습니다. CNAME을 따라가는 쿼리도 과금됩니다.
- 실패 모드는 VPC Resolver 설정 또는 Profiles의 **DNS Firewall failure mode**로 정합니다. 규칙 그룹 조회 자체가 실패할 때 열지 닫을지(Fail open/closed)의 선택입니다.

### 5.2 Change Guardrails와 Hosted Zone Tiers (2026-11-20)

2026년 11월 20일 한 번에 들어온 DNS 거버넌스 기능은 "실수로 삭제했을 때 도메인이 죽는" 사고를 Route 53이 직접 막아 주는 방향입니다. 한 호스팅 존은 한 번에 **STANDARD** 또는 **ADVANCED** 티어 하나만 가집니다.

| 기능 | 기본 | 설명(티어) |
|---|---|---|
| NS 형식 검사 | ON* | STANDARD·ADVANCED. Route 53처럼 보이지만 아닌 NS 값 거부 |
| 위임 권한 검사 | ON* | STANDARD·ADVANCED. 권한 없는 Route 53 NS로의 위임 거부(공개 존) |
| 이름 가림 검사 | OFF | STANDARD·ADVANCED. 위임이 가리는 레코드, 레코드가 가리는 위임 거부 |
| Alias 대상 검사 | OFF | ADVANCED 전용. Alias가 가리키는 레코드 삭제 거부 |
| 활성 레코드 검사 | OFF | ADVANCED 전용. 아직 쿼리를 받는 레코드 삭제 거부 |
| 활성 위임 검사 | OFF | ADVANCED 전용. 리졸버가 아직 쓰는 위임 삭제 거부 |
| Public DNS fallback | OFF | ADVANCED 전용. PHZ에 없는 이름을 공개 DNS로 해석 |
| Change History | ON* | ADVANCED 전용. 누가 무엇을 언제 바꿨는지 365일 보관 |
| Accelerated Recovery | OFF | STANDARD·ADVANCED. `us-east-1` 장애 시 60분 내 DNS 변경 재개 |

API·CLI에서 쓰는 가드레일 식별자는 `NS_FORMAT_CHECK`, `NS_DELEGATION_AUTHORITY_CHECK`, `NS_OCCLUSION_CHECK`(이상 STANDARD 포함), `ALIAS_TARGET_CHECK`, `ACTIVE_RECORD_CHECK`, `ACTIVE_DELEGATION_CHECK`(이상 ADVANCED 전용)입니다. `ON*`은 항상 켜져 있고 끌 수 없습니다.

- **티어 요금**: Standard는 월 `$0.50`(첫 25개, 이후 개당 `$0.10`), Advanced는 여기에 **월 `$5.00`** 를 더합니다(시간 단위 일할). 한 호스팅 존에 레코드 10,000개까지 포함이고, 초과분은 레코드당 월 `$0.0015`입니다. 12시간 안에 지우는 테스트 존은 월 요금이 면제됩니다(쿼리 요금은 부과).
- **강등 함정**: ADVANCED에서 STANDARD로 바꾸려면 `ALIAS_TARGET_CHECK`·`ACTIVE_RECORD_CHECK`·`ACTIVE_DELEGATION_CHECK`·Public DNS fallback을 먼저 끄고, Public DNS fallback을 끄지 않으면 요청이 실패합니다. Change History는 꺼지고, 다시 ADVANCED로 올려도 예전 이력은 돌아오지 않습니다.
- CloudFront 정액제 요금제에 연결된 호스팅 존은 티어를 바꿀 수 없습니다.
- Change History는 `ListHostedZoneChangeBatches`, `GetHostedZoneChangeBatch`, `ListResourceRecordSetChanges` API와 콘솔에서 봅니다.
- Change Guardrail은 콘솔·API·CLI·SDK·CloudFormation 모두에 적용되고, 하나라도 걸리면 `InvalidChangeBatch`로 **배치 전체를 거부**합니다. 오류 메시지에 걸린 레코드와 가드레일, 해결 방법이 나옵니다.

### 5.3 Record set protection — 레코드 단위 잠금 (2026-11-12)

가드레일과 별개로, "이 이름·타입은 아무도 못 바꾸게" 하는 정적 잠금이 **Record set protection**입니다.

- 호스팅 존 안의 **이름 + 타입** 단위로 겁니다. 예를 들어 `www.example.com` A에 걸면 set identifier가 다른 Weighted 레코드 3개를 모두 보호합니다. 일부만 보호할 수는 없습니다.
- **`route53:*` 권한을 가진 사용자·역할도** 보호된 레코드는 `CREATE`·`UPDATE`·`DELETE`·`UPSERT`가 거부됩니다(`InvalidChangeBatch`, HTTP 400). 값이 똑같은 UPSERT처럼 아무것도 바꾸지 않는 요청은 통과합니다.
- 레코드가 **아직 없는 이름·타입에도** 걸 수 있습니다. 그 이름은 예약되어 보호를 지울 때까지 만들 수 없습니다.
- 보호를 지울 수 있는 것은 `route53:DeleteResourceRecordSetProtections` 권한을 가진 주체입니다. 이 권한을 소수 관리자에게만 주고 SCP로 나머지를 막으라고 문서는 권합니다. 요청당 최대 100개, 존당 쿼터는 10,000개입니다.
- 보호가 남아 있는 호스팅 존은 삭제할 수 없고, CloudFormation·CLI·SDK로 바꿔도 같은 오류가 납니다. 보호에는 최대 256자 주석을 달 수 있고, 거부 메시지에 그 주석이 그대로 나옵니다.

```bash
# apex A·MX 레코드를 보호 — 주석은 변경 거부 메시지에 그대로 노출된다
aws route53 create-resource-record-set-protections \
  --hosted-zone-id Z1D633PJN98FT9 \
  --protections '[{"RecordName":"example.com","RecordType":"A","Comment":"Production apex. DNS team approval required."},{"RecordName":"example.com","RecordType":"MX"}]'
```

### 5.4 Accelerated Recovery — `us-east-1` 장애에도 레코드를 바꾼다

Route 53의 DNS 조회 데이터 플레인은 전 세계에 분산돼 100% 가용성 SLA를 내지만, **레코드를 만들고 바꾸는 컨트롤 플레인은 `us-east-1`** 에만 있습니다. 2025년 10월의 `us-east-1` 장애 때 조회는 됐지만 레코드 변경이 막혔던 일이 그 예입니다. 2025년 11월 26일 추가된 **Accelerated Recovery**는 공개 호스팅 존을 `us-west-2`에 복제해, `us-east-1`이 오래 불통이면 **60분 안에** 컨트롤 플레인을 오리건으로 페일오버합니다.

- **공개 호스팅 존 전용**이고, 비용은 없습니다. STANDARD 티어에 포함됩니다.
- **미리 켜야 합니다.** 장애가 시작된 뒤에는 켤 수 없고, 켜는 데 호스팅 존 크기에 따라 몇 시간이 걸릴 수 있으며 마지막에 몇 분간 변경이 거부됩니다.
- 페일오버 전에 `us-east-1`이 접수했지만 복제되지 못한 변경은 **stranded change**가 됩니다. `GetChange`가 `PENDING`을 주다가 페일오버가 끝나면 `NoSuchChange`가 되며, 이 변경은 다시 제출해야 합니다. CloudFormation도 `INSYNC`가 될 때까지 기다리므로 같은 작업을 재시도합니다.
- 페일오버 중에는 호스팅 존 생성·삭제, DNSSEC 서명 켜기·끄기, PrivateLink 링크가 동작하지 않고, CloudFront 정액제 요금제는 지원되지 않습니다. Accelerated Recovery가 켜진 존은 끄기 전까지 삭제할 수 없습니다.
- 복구 후에는 `us-east-1`로 자동 페일백되며, 이때는 stranded change가 생기지 않습니다.

### 5.5 관측 — 쿼리 로그와 CloudWatch

- **공개 DNS 쿼리 로그**: 호스팅 존별로 CloudWatch Logs(로그 그룹은 반드시 **`us-east-1`**)로 보냅니다. Route 53 자체는 로그 요금을 받지 않고 CloudWatch 요금만 냅니다. 리졸버가 캐시한 쿼리는 로그에 안 나오므로 수천 건 중 한 건만 보일 수 있습니다. 로그 스트림은 엣지 로케이션마다 하나씩(`hosted-zone-id/edge`) 만들어집니다.
- **VPC Resolver 쿼리 로그**: CloudWatch Logs, S3, Firehose 중 하나로 보냅니다. Route 53 요금은 없고 대상 서비스 요금만 부과됩니다. 어떤 클라이언트가 어떤 이름을 조회했는지 보려면 이쪽을 켭니다.
- **CloudWatch 메트릭**: 헬스 체크 상태(`HealthCheckStatus`), 호스팅 존 쿼리 수, DNSSEC 알람(`DNSSECInternalFailure`, `DNSSECKeySigningKeysNeedingAction`). 2026년 10월 1일부터 Global Resolver와 DNS Firewall도 CloudWatch 메트릭 필터·Contributor Insights와 콘솔 Analytics 탭을 제공합니다.

### 5.6 2025~2026년 변경 타임라인

| 날짜 | 변경 | 실무 의미 |
|---|---|---|
| 2025-06-25 | VPC Lattice 서비스 도메인 Alias | Lattice 커스텀 도메인을 apex에서도 Alias로 붙임 |
| 2025-11-21 | Route 53 API 듀얼스택 엔드포인트 `route53.global.api.aws` | IPv6·듀얼스택 클라이언트가 API 호출 |
| 2025-11-26 | Accelerated Recovery | `us-east-1` 장애 시 60분 RTO로 레코드 변경 |
| 2026-03-09 | Global Resolver GA(30개 리전) | 지사·원격 클라이언트용 anycast DNS + 필터링 |
| 2026-04-14 | Inbound DNS64, Outbound IPv6 인터넷 포워딩 | IPv6 전용 하이브리드 클라이언트 |
| 2026-04-30 | ARC readiness check 신규 고객 접수 종료 | 신규 설계는 ARC Region switch로 |
| 2026-10-01 | Global Resolver·DNS Firewall CloudWatch 분석 | 차단 쿼리 알람·Contributor Insights |
| 2026-10-21 | Network Firewall resolved IP validation | 도메인 필터링을 IP·SFTP·SSH까지 확장 |
| 2026-11-09 | VPC당 Route 53 Profiles 최대 2개 | 팀별 프로필 분리, 우선순위 100~9900 |
| 2026-11-12 | Record set protection | 이름·타입 단위 정적 잠금 |
| 2026-11-17 | Automated Allowlists, Infoblox 프리뷰, Global Resolver over Cloud WAN | 허용 목록 자동 생성, 파트너 위협 피드, 프라이빗 연결 |
| 2026-11-19 | 프라이빗 엔드포인트 헬스 체크(SDK 공개) | 인터넷 노출 없이 내부 엔드포인트 상태로 DNS 장애 조치 |
| 2026-11-20 | Advanced Hosted Zones·Change Guardrails·Public DNS fallback·AZ-affinity | 거버넌스 3종과 AZ 고정 라우팅 |
| 2026-12-01 | Global Resolver Cloud WAN core network endpoint | Cloud WAN 세그먼트를 접근 소스로 |

## 6. 클라이언트 DNS 캐싱·트러블슈팅·체크리스트

### 6.1 TTL 사슬 — 레코드 TTL만 짧게 해서는 안 된다

장애 조치가 "빠르게" 되지 않는 이유는 대개 DNS 밖에 있습니다. 쿼리 한 번은 이런 캐시를 차례로 만납니다.

1. **Route 53 레코드 TTL** — 헬스 체크를 붙인 레코드는 60초 이하.
2. **리졸버 캐시** — ISP·VPC Resolver가 TTL만큼 캐시. 네거티브 응답은 SOA 기준 최대 15분.
3. **OS·클라이언트 캐시** — glibc는 기본적으로 캐시하지 않지만, systemd-resolved·nscd·컨테이너 DNS는 캐시합니다.
4. **JVM 캐시** — `networkaddress.cache.ttl` 기본 **30초**, `networkaddress.cache.negative.ttl` 기본 **10초**. 컨테이너에서는 `ndots:5`와 함께 검색 도메인 질의가 겹치므로 [쿠버네티스 DNS·CoreDNS 글](/posts/kubernetes-dns-coredns-nodelocal-design/)의 NodeLocal DNSCache·ndots 설정도 같이 봅니다.
5. **커넥션 풀** — DNS TTL이 지나도 열려 있는 HTTP/2·keep-alive 커넥션은 그대로 살아 있습니다. 로드밸런서의 드레이닝 타임아웃과 클라이언트의 유휴 커넥션 정리도 함께 설계해야 합니다.

JVM에서 가장 많이 하는 실수는 캐시 TTL을 **`-D` 시스템 프로퍼티**로 넘기는 것입니다. `networkaddress.cache.ttl`은 보안 프로퍼티라서 `-Dnetworkaddress.cache.ttl=5`나 `System.setProperty`가 아니라 `java.security` 파일 또는 `Security.setProperty`로 설정해야 합니다.

```java
@Configuration
public class DnsCacheConfig {

  static {
    // 첫 InetAddress 조회 이전에 실행돼야 한다. InetAddressCachePolicy 는
    // 클래스 초기화 때 이 보안 프로퍼티를 읽는다.
    Security.setProperty("networkaddress.cache.ttl", "5");
    Security.setProperty("networkaddress.cache.negative.ttl", "1");
  }
}
```

컨테이너 이미지에 `java.security`를 굽기 어렵다면, 파일을 하나 만들고 시작 옵션으로 넘기는 편이 더 안전합니다.

```text
# /etc/app/dns.security
networkaddress.cache.ttl=5
networkaddress.cache.negative.ttl=1
```

```bash
# 기본 java.security 를 이 파일로 덮어쓴다 (같은 키만 교체)
java -Djava.security.properties=/etc/app/dns.security -jar app.jar
```

Spring Boot 4 기준으로는 `HttpClient`의 커넥션 풀 수명과 커넥트·리드 타임아웃을 짧게(예: connect 1~2초, read 2~3초) 잡아, 죽은 엔드포인트로 간 커넥션이 빠르게 실패하고 다른 주소로 다시 붙게 하는 편이 DNS TTL을 당기는 것보다 효과가 큽니다. 장애 조치·JVM 캐시 관점은 [Aurora PostgreSQL 페일오버 글](/posts/aws-aurora-postgresql-architecture-failover-scaling-design/)에서도 다뤘습니다.

### 6.2 진단 명령

```bash
# 권한 네임서버에 직접 질의해 캐시를 우회
dig +norec @ns-2048.awsdns-64.net www.example.com A

# 기본 리졸버 응답과 TTL 비교
dig www.example.com A

# 헬스 체크의 현재 상태와 최근 관측
aws route53 get-health-check-status --health-check-id abc12345-6789-4abc-9def-0123456789ab

# VPC Resolver 쿼리 로그가 켜진 확인 (CloudWatch Logs Insights 등)
aws route53resolver list-resolver-query-log-config-associations --vpc-id vpc-0abc1234
```

`TestDNSAnswer` API와 콘솔의 DNS 확인 도구는 AZ-affinity 레코드를 지원하지 않습니다. AZ-affinity를 시험할 때는 AZ마다 EC2 인스턴스를 띄워 **VPC Resolver(기본 DNS 서버)** 주소로 `dig`를 보내야 합니다.

### 6.3 증상별 트러블슈팅

| 증상 | 흔한 원인 | 해결 |
|---|---|---|
| 방금 만든 레코드가 NXDOMAIN | 네거티브 캐싱(SOA 기본 900초), 또는 잘못된 NS | `dig @ns-…`로 권한 NS 확인. 레코드를 지우지 말고 UPSERT, 미리 레코드부터 생성 |
| 쿼리 요금이 예상의 두 배 | A만 있고 AAAA Alias 없음(브라우저가 A·AAAA 둘 다 질의) | A와 AAAA Alias를 함께 생성 |
| 장애가 나도 트래픽이 넘어가지 않음 | 헬스 체크 미연결 레코드는 항상 healthy / Alias `EvaluateTargetHealth = No` | 모든 레코드에 헬스 체크, Alias는 Yes. 같은 존 레코드 대상이면 대상 레코드에도 체크 |
| 모든 엔드포인트가 죽었는데도 응답이 옴 | fail-open(모두 unhealthy면 모두 healthy) | 정상 동작. 앱이 503을 돌려주고 커넥션·TTL을 짧게 설계 |
| 레코드 삭제·변경이 `InvalidChangeBatch` | Record set protection 또는 Change Guardrail | 오류 메시지의 보호 주석·가드레일 확인, 필요하면 `DeleteResourceRecordSetProtections` |
| 한 배치의 다른 변경까지 실패 | 가드레일·보호가 배치 전체를 거부 | 실패하는 변경을 분리해 별도 배치로 |
| PHZ에 없는 공개 이름이 VPC에서 NXDOMAIN | PHZ가 도메인 전체에 권한 | ADVANCED 티어 + Public DNS fallback, 또는 레코드 복제(apex·와일드카드는 폴백 안 됨) |
| 온프레미스에서 PHZ 조회 실패 | inbound 엔드포인트 미구성, +2 주소로 직접 포워딩, NS에만 질의 | Inbound 엔드포인트 사용, 재귀 쿼리만, 보안 그룹·NACL 53 허용 |
| VPC에서 포워딩 규칙이 안 먹음 | DHCP 옵션에 커스텀 DNS 서버 지정(.2로 안 감), 또는 PHZ가 규칙보다 우선으로 오해 | VPC DNS를 AmazonProvidedDNS로, 규칙은 도메인별 가장 구체적인 것이 이김, 규칙이 PHZ를 덮음 |
| Resolver 엔드포인트 처리량이 낮음 | 보안 그룹 연결 추적, 단일 AZ·적은 ENI | untracked connections, AZ 분산, ENI 추가 |
| `us-east-1` 장애 중 레코드 변경 불가 | Route 53 컨트롤 플레인이 `us-east-1` | 미리 Accelerated Recovery 활성화, 수동 전환은 ARC routing control |
| DNSSEC 켠 뒤 SERVFAIL | 부모 DS 불일치, KSK용 KMS 키 비활성·권한 부족 | `get-dnssec`와 KMS 키 상태 확인, `DNSSECKeySigningKeysNeedingAction` 알람 확인 |
| 헬스 체크가 unhealthy인데 앱은 정상 | 보안 그룹이 헬스 체커 차단, Host·경로 오류, 문자열이 5,120바이트 밖 | 헬스 체크 경로·Host·문자열 수정, 체커 IP 허용 |
| TTL을 5초로 줄였는데도 옛 IP로 붙음 | JVM 캐시 30초·커넥션 풀·클라이언트 캐시 | `networkaddress.cache.ttl`을 `java.security`/`Security.setProperty`로 설정, 커넥션 수명 단축 |

### 6.4 실무 체크리스트 12항목

1. apex·`www` 모두 **A와 AAAA** Alias를 만들었는가(요금·IPv6).
2. 헬스 체크를 붙이는 레코드의 TTL은 **60초 이하**이고, Weighted 그룹의 TTL은 전부 같은가.
3. 모든 레코드에 헬스 체크가 있고, Alias는 `EvaluateTargetHealth = Yes`인가(ELB 계열).
4. 장애 조치 시간을 `TTL + (간격 × 임계값)`으로 계산해 문서화했는가. 리졸버·JVM·커넥션 캐시까지 포함했는가.
5. fail-open과 18% 규칙을 이해하고, "다 죽었을 때" 앱이 503으로 반응하는가.
6. 액티브-패시브 DR이면 **ARC routing control + safety rule**로 수동 전환 경로를 따로 만들었는가.
7. `us-east-1` 컨트롤 플레인 의존을 알고 **Accelerated Recovery**(공개 존) 또는 ARC를 켰는가.
8. PHZ가 도메인 전체에 권한을 가진다는 점을 알고, 필요하면 **ADVANCED + Public DNS fallback**이나 레코드 복제를 했는가.
9. 하이브리드 DNS는 **Inbound/Outbound 엔드포인트(2 AZ 이상)** 를 쓰고, VPC +2 주소 직접 포워딩·권한 질의는 하지 않았는가. DoH·DNS64·IPv6 포워딩 필요 여부는 확인했는가.
10. **DNS Firewall**(Foundational + 필요 시 Advanced, Automated Allowlists)을 ALERT부터 켜고 BLOCK으로 올렸는가.
11. **Change Guardrails·Record set protection·Change History**로 실수 삭제를 막고, `DeleteResourceRecordSetProtections` 권한은 최소화했는가.
12. 쿼리 로그(공개 존은 `us-east-1` CloudWatch Logs, VPC는 Resolver 쿼리 로그)와 헬스 체크·DNSSEC 알람을 CloudWatch에 걸어 두었는가.

### 6.5 마무리

Route 53을 어렵게 만드는 것은 기능이 아니라 기본값입니다 — 헬스 체크 없는 레코드는 항상 healthy, 모두 죽으면 모두 살려 보내는 fail-open, PHZ가 도메인 전체에 권한을 갖는 동작, `us-east-1`에만 있는 컨트롤 플레인, 그리고 JVM의 30초 캐시요. 이 다섯 기본값을 알고 나면 2026년에 추가된 AZ-affinity·Change Guardrails·Public DNS fallback·Record set protection·Accelerated Recovery가 어디에 쓰이는지가 자연스럽게 정리됩니다.

DNS 앞단의 CDN·오리진 보안은 [CloudFront 실무 설계](/posts/aws-cloudfront-caching-oac-edge-functions-design/), API Gateway 커스텀 도메인은 [API Gateway 실무 설계](/posts/aws-api-gateway-http-rest-authorizer-throttling-design/), Resolver 엔드포인트가 놓이는 VPC·NAT·PrivateLink는 [AWS VPC 네트워킹](/posts/aws-vpc-nat-gateway-privatelink-networking-design/), 레코드 보호 권한을 IAM으로 좁히는 방법은 [AWS IAM 최소 권한 설계](/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)에서 이어집니다.
