---
layout: post
title: "AWS WAF와 Shield 실무 설계 — 2027년 2월 요금 개편, Rate-Based 규칙, Bot·AI 보안, Anti-DDoS까지"
summary: "2027년 2월 1일 AWS WAF 요금 개편과 2,500 WCU, Rate-Based 규칙, Bot·API·AI Security, Anti-DDoS 규칙 그룹, Shield Advanced, 로그 마스킹 설계를 공식 문서로 정리합니다."
image: /img/og/aws-waf-shield-bot-control-rate-limiting-design.png
image_alt: "AWS WAF와 Shield 실무 설계 — 2027년 2월 요금 개편, Rate-Based 규칙, Bot·AI 보안, Anti-DDoS까지"
category: 개발
lang: ko
ref: aws-waf-shield-bot-control-rate-limiting-design
---

<dl class="facts">
  <div><dt>보호 리소스(월)</dt><dd>$7.30</dd></div>
  <div><dt>기본 요청 100만</dt><dd>$0.60</dd></div>
  <div><dt>프리미엄 100만</dt><dd>$5.60</dd></div>
  <div><dt>포함 WCU</dt><dd>2,500</dd></div>
</dl>

AWS WAF는 이름만 보면 방화벽이지만, 운영에서 실제로 다루게 되는 것은 규칙 목록이 아니라 두 가지 질문입니다. 이 요청은 어느 규칙에서 끝나는가, 그리고 그 요청에는 얼마가 붙는가. 같은 요청이라도 앞단 규칙에서 차단되면 요금이 0이 되거나 프리미엄 요금이 붙지 않고, 프리미엄 규칙 그룹 뒤에 두느냐 앞에 두느냐에 따라 월 청구서가 몇 배씩 달라집니다.

2026년 11월 23일 AWS는 **AWS WAF simplified pricing**을 발표했습니다. 2027년 2월 1일 사용량부터 적용되는 새 모델은 web ACL·규칙·규칙 그룹·용량·바디 검사·CAPTCHA·Challenge 요금을 없애고 **보호 리소스, 기본 요청, 프리미엄 요청** 세 축으로 과금합니다. 같은 날 **API Security**와 **AI Security** 관리형 규칙 그룹, 그리고 API Gateway의 **API Portal**이 정식 출시(GA)됐습니다. 그보다 앞서 2025년 6월에는 **Anti-DDoS 관리형 규칙 그룹(Anti-DDoS AMR)** 이 나왔고, 2026년 6월 15일에는 AI 봇에게 402 요금을 요구하는 **AI traffic monetization**이 추가됐습니다. AWS Shield Advanced는 2026년 7월 27일부터 Anti-DDoS AMR을 자동 적용해 왔고, 기존 L7 자동 대응은 **2027년 1월 29일** 종료 예정입니다.

이 글은 2026년 12월 말~2027년 1월 초 공식 문서(`docs.aws.amazon.com/waf/`, 요금 페이지, What's New, Security Blog)를 확인해 실무 설계 순서대로 정리합니다. 새 요금은 모든 리전에서 같고, 이전 요금과 Shield Advanced 요금은 리전별로 다르므로 달러 금액은 따로 적지 않으면 미국 동부(버지니아 북부, `us-east-1`) 기준입니다.

1. 2027년 2월 요금 개편 — 3축 과금, 계산 예시, 함정
2. Protection pack(web ACL)과 WCU — 평가 순서, 용량 예산, 바디 검사 한도
3. Rate-Based 규칙 — 집계 키, 평가 창, Bot Control과의 차이
4. 관리형 규칙 — Bot Control, Fraud Control, API Security, AI Security
5. AWS Shield와 Anti-DDoS AMR — 무엇을 사고 무엇이 무료인가
6. 로그·데이터 보호·관측, 트러블슈팅, 체크리스트 12항목

## 1. 2027년 2월 1일 요금 개편 — 3축 과금과 계산 함정

### 1.1 세 가지 요금 축

2027년 2월 1일 사용량부터 월 청구서는 세 항목의 합입니다. 2월 청구서가 새 요금의 첫 청구서이고, 고객이 따로 바꿔야 하는 설정은 없습니다.

| 요금 축 | 단가와 기준 |
|---|---|
| 보호 리소스 | 리소스당 시간당 `$0.01`(시간 비례, 730시간 기준 월 약 `$7.30`) |
| 기본 요청 | WAF가 검사한 요청 100만 건당 `$0.60`(차단·허용·CAPTCHA 등 결과와 무관) |
| 프리미엄 요청 | 프리미엄 규칙 그룹이 검사한 요청 100만 건당 `$5.00`(기본 요청료에 추가, 합계 `$5.60`) |

**보호 리소스**는 web ACL에 연결된 리소스 하나하나입니다. CloudFront 배포, Application Load Balancer, API Gateway REST API 스테이지, AppSync GraphQL API, Cognito 사용자 풀, App Runner 서비스, Verified Access 인스턴스, Amplify 앱이 여기 들어가고, CloudFront SaaS Manager의 멀티테넌트 배포와 테넌트별 WebACL 오버라이드도 각각 별도 보호 리소스로 셉니다. **web ACL 하나에 리소스 10개를 연결하면 보호 리소스 10개**이고, 리소스가 web ACL에 연결돼 있던 시간만큼만 과금합니다.

기본 요금 축에 포함되는 것은 다음과 같습니다.

- web ACL·규칙·규칙 그룹 무제한(사용자 정의 규칙, rate-based 규칙, IP set, 정규식 패턴 set 포함)
- 프리미엄이 아닌 모든 AWS Managed Rules 규칙 그룹 — Core rule set, IP reputation, Known bad inputs, **Bot Control common 수준**
- **Anti-DDoS 관리형 규칙 그룹**의 L7 DDoS 보호
- CAPTCHA와 Challenge 액션
- 리소스 유형이 지원하는 최대 크기까지의 요청 바디 검사
- web ACL당 최대 **2,500 WCU**
- 요청 100만 건당 CloudWatch Logs(Standard·Infrequent Access 표기)와 Vended Logs 수집 500MB

프리미엄 요청료는 다섯 규칙 그룹에만 붙습니다 — **Bot Control targeted 수준, Fraud Control ATP, Fraud Control ACFP, API Security, AI Security**입니다. 구독료는 없고, 프리미엄 규칙 그룹 하나 이상이 요청을 검사하면 `$5.00`이 붙습니다. **여러 프리미엄 규칙 그룹이 같은 요청을 검사해도 프리미엄 요금은 요청당 한 번**만 붙습니다. Bot Control targeted, API Security, AI Security가 모두 검사한 요청도 `$5.60`입니다.

반대로, 앞선 규칙이 허용하거나 차단한 요청, 또는 scope-down 문이 제외한 요청은 프리미엄 규칙 그룹이 검사하지 않으므로 프리미엄 요금이 붙지 않습니다. 예를 들어 커스텀 규칙이 먼저 차단한 요청은 `$0.60`만 냅니다. 그래서 프리미엄 규칙 그룹은 다른 규칙 뒤에 두고 로그인·가입·`/api/*`·`/v1/chat/*` 같은 경로로 좁히라고 문서가 권합니다.

또 하나의 예외는 **DDoS 보호 관리형 규칙 그룹이 차단한 요청**입니다. 이 요청은 AWS WAF 요청으로 청구되지 않으므로, Anti-DDoS 규칙 그룹은 규칙 목록 맨 위에 두기를 권합니다. 단, Count 모드일 때는 차단하지 않으므로 이 제외가 적용되지 않습니다.

### 1.2 2027년 1월 31일까지의 요금과 비교

기존 요금은 2027년 1월 31일까지의 사용량에 적용됩니다. 새 모델에서 없어지는 항목과 비교하면 정리하기 쉽습니다.

| 항목 | 2027년 1월 31일까지(기존) |
|---|---|
| Web ACL | 월 `$5.00`(시간 비례) |
| 규칙·규칙 그룹·관리형 규칙 그룹 | 각 월 `$1.00`(시간 비례) |
| 요청 | 100만 건당 `$0.60` + 기본 1,500 WCU 초과 500 WCU마다 `$0.20` + 기본 바디 한도 초과 16KB마다 `$0.30` |
| CAPTCHA·Challenge | CAPTCHA 1,000회 시도당 `$0.40`, Challenge 응답 100만 건당 `$0.40` |
| Bot Control Common | web ACL당 월 `$10.00` + 100만 건당 `$1.00`(첫 1,000만 건 무료) |
| Bot Control Targeted | web ACL당 월 `$10.00` + 100만 건당 `$10.00`(첫 100만 건 무료, Common 포함) |
| Fraud Control ATP·ACFP | 규칙 그룹당 web ACL당 월 `$10.00` + 첫 200만 건 `$1,000`/100만 → 다음 300만 `$700` → 다음 1,000만 `$400` → 다음 1,500만 `$200` → 다음 1,000만 `$50` |
| API·AI Security | 100만 건당 `$5.00`(구독료 없음, 기본 요금에 추가) |
| Marketplace 관리형 규칙 그룹 | 판매자 별도 요금 |

바뀌는 것은 가격표만이 아닙니다. 컨설팅·설계 습관도 바뀝니다. 예전에는 web ACL을 하나 더 만들면 월 `$5`, 규칙을 하나 더 넣으면 월 `$1`, WCU를 1,500 넘게 쓰면 요청당 할증이 붙었습니다. 이제는 **리소스 개수가 비용을 좌우**하고, 규칙·용량·바디 크기는 요청 단가에 영향을 주지 않습니다. 대신 프리미엄 규칙에 들어가는 트래픽 비율이 곧 비용입니다.

### 1.3 계산 예시와 함정

공식 요금 페이지의 예시와 같은 계산입니다(월 730시간).

| 시나리오 | 월 요금 |
|---|---|
| ALB 1대, 월 2,000만 요청, web ACL 1개 | `$7.30 + $12.00 = $19.30` |
| ALB 50대가 공유하는 web ACL 1개, 월 200만 요청 | `$7.30 × 50 + $1.20 = $366.20` |
| web ACL 3개(각 리소스 1개) 3,500만 요청, Bot Control targeted이 전부 검사 | `$21.90 + $21.00 + $175.00 = $217.90` |
| 같은 트래픽, 앞단 규칙이 80%를 처리하고 targeted은 20%만 검사 | `$21.90 + $21.00 + $35.00 = $77.90` |
| 월 4,000만 요청, 로그인(ATP)·가입(ACFP) 페이지 320만 요청만 프리미엄 검사 | `$7.30 + $24.00 + $16.00 = $47.30` |
| 월 5,000만 요청에 기본 요청료만(프리미엄 없음) | `$7.30 + $30.00 = $37.30` |

여기서 자주 틀리는 지점을 짚어 보겠습니다.

- **리소스 수를 세지 않으면 예상이 빗나갑니다.** ALB 50대를 한 web ACL에 묶어도 보호 리소스는 50개입니다. 반대로 CloudFront를 앞에 두고 오리진 ALB는 CloudFront에서만 접근하도록 잠갔다면, web ACL을 CloudFront에만 연결해 리소스 수를 줄일 수 있습니다. Shield Advanced 문서도 CloudFront 뒤의 ELB가 CloudFront 트래픽만 받으면 CloudFront만 보호하면 된다고 안내합니다.
- **프리미엄 요금은 검사된 요청에만 붙습니다.** Bot Control targeted을 모든 요청에 걸어 두면 전 요청이 `$5.60`이 됩니다. 같은 트래픽이라도 앞단에서 차단·허용된 요청을 빼고 20%만 targeted에 보내면 `$77.90` 수준으로 내려갑니다.
- **scope-down은 비용과 정확도를 동시에 깎습니다.** API Security는 scope-down으로 제외한 트래픽을 기준선 학습에서도 빼기 때문에, 보호할 엔드포인트를 샘플링하지 말고 전체를 좁게 지정하라고 문서가 강조합니다.
- **WCU와 바디 크기는 요청 단가에 영향이 없습니다.** 2,500 WCU까지는 포함이고, 그 이상은 Service Quotas로 증설 요청을 하며 요청 단가는 그대로입니다. 바디 검사 한도를 64KB로 올려도 추가 요청료가 없습니다.
- **로그 500MB는 "요청 100만 건당"입니다.** 로그를 많이 남기면 CloudWatch Logs·S3·Firehose 목적지 요금이 따로 붙습니다. 2027년 2월 이전에는 로그 요금이 WAF 요금과 완전히 별도였습니다.
- **Marketplace 관리형 규칙 그룹과 AI traffic monetization**은 논외입니다. Marketplace 규칙은 판매자 요금이 추가되고, AI traffic monetization은 별도 요금 없이 CloudFront 연결 web ACL에서만 동작합니다.

### 1.4 Shield Advanced와 CloudFront 정액제는 그대로

요금 개편의 범위를 헷갈리기 쉬운 부분이 Shield Advanced와 CloudFront입니다.

- **Shield Advanced 가입자는 가격과 권한이 바뀌지 않습니다.** Shield Advanced 구독에 포함된 보호 리소스에 대해 web ACL당 최대 1,500 WCU, DDoS 보호 관리형 규칙 그룹과 월 최대 **500억 건**(전 지불자 계정 조직 합산)의 AWS WAF 요청이 계속 무료입니다. 프리미엄 요청만 추가 요금으로 붙습니다 — Common Bot은 구독료와 100만 건당 `$1.00`, Targeted Bot은 구독료와 `$10.00`, AI·API Security는 `$5.00`입니다.
- **CloudFront 정액제 요금제**는 AWS WAF를 고정 월 요금에 포함합니다. 트래픽이 적은 CloudFront 배포를 여러 개 보호한다면 정액제와 비교해 보라고 요금 페이지가 안내합니다. 정액제 플랜은 CloudFront 실무 설계 글에서 정리했으니 그 글의 플랜별 WAF 규칙 수·Web ACL 제약을 함께 봅니다.
- **AI traffic monetization**은 AWS WAF 고객에게 추가 요금 없이 제공됩니다. 다만 CloudFront 연결 web ACL에서만, 그리고 Bot Control(Common 또는 Targeted)이 켜져 있어야 동작합니다.

```mermaid
flowchart TB
  T["월 요청 3,500만"] --> R{"프리미엄 검사 비율"}
  R -->|"100%"| X["전부 검사 시 $217.90"]
  R -->|"20%"| Y["20%만 검사 시 $77.90"]
  X --> Z["앞단 규칙으로 비율 축소"]
  Y --> Z
```

### 1.5 과금 인벤토리 명령

요금 개편 전에 해 둘 일은 "우리 계정에 web ACL이 몇 개이고, 리소스가 몇 개 붙어 있으며, 프리미엄 규칙이 어디에 있는지" 세는 것입니다. 계정이 여러 개라면 조직 단위로 돌립니다.

```bash
# 리전별 web ACL 목록(CloudFront용 global web ACL은 us-east-1에서 조회)
aws wafv2 list-web-acls --scope REGIONAL --region ap-northeast-2 \
  --query 'WebACLs[].[Name,ARN]' --output table

# web ACL에 연결된 리소스 수 → 보호 리소스 요금(시간당 $0.01)
aws wafv2 list-resources-for-web-acl \
  --web-acl-arn arn:aws:wafv2:ap-northeast-2:111122223333:regional/webacl/prod-edge/EXAMPLE1 \
  --query 'ResourceArns' --output json

# web ACL 본문에서 WCU·규칙 구성 확인
aws wafv2 get-web-acl --name prod-edge --scope REGIONAL \
  --id EXAMPLE1 --region ap-northeast-2 \
  --query 'WebACL.{Capacity:Capacity, Rules:Rules[].{Name:Name,Priority:Priority,Statement:Statement.ManagedRuleGroupStatement.Name}}'
```

CloudFront용 global web ACL은 `--scope CLOUDFRONT --region us-east-1`로 조회합니다. Shield Advanced의 월 `$3,000`과 데이터 전송 아웃 요금, 1년 약정, Business·Enterprise Support 요구 조건은 5장에서 이어서 정리합니다.

## 2. Protection pack(web ACL)과 WCU — 평가 순서, 용량 예산, 바디 검사

### 2.1 규칙은 우선순위 순서대로, 종료 액션에서 멈춘다

공식 문서는 web ACL을 **protection pack(web ACL)** 이라고 부릅니다. 이름만 바뀐 것이 아니라 "보호 묶음"이라는 관점이 새 요금 모델과 맞습니다. web ACL 안의 규칙과 규칙 그룹은 **우선순위 숫자가 작은 것부터** 평가됩니다.

- `Block`·`Allow`·`CAPTCHA`·`Challenge` 등 종료 액션이 나오면 그 요청의 평가가 끝납니다. `Count`는 기록만 하고 다음 규칙으로 넘어갑니다.
- 관리형 규칙 그룹 안의 규칙 하나가 종료 액션을 내면 그 그룹의 나머지 규칙과 web ACL의 뒤 규칙은 평가되지 않습니다. 규칙 그룹에서 Count로 오버라이드한 규칙은 "매칭됐지만 통과"로 기록되고 계속 진행합니다.
- 앞선 규칙이 붙인 **라벨**은 뒤 규칙에서 매칭할 수 있습니다. Bot Control이 `awswaf:managed:aws:bot-control:bot:category:...` 라벨을 붙이면, 그 뒤의 라벨 매칭 규칙이나 rate-based 규칙의 `LabelNamespace` 키가 이 라벨을 사용합니다.
- 아무 규칙에도 걸리지 않은 요청은 web ACL의 **기본 액션**(Allow 또는 Block)을 받습니다.

운영에서 권장하는 순서는 이렇습니다. ① 꼭 필요한 Allow 규칙(허용 IP, 헬스 체크 경로) ② **Anti-DDoS 규칙 그룹** ③ 커스텀 IP 차단·허용 ④ rate-based 규칙 ⑤ Core rule set·Known bad inputs·IP 평판 같은 기본 규칙 ⑥ Bot Control·Fraud Control·API Security·AI Security 같은 프리미엄 규칙(경로별 scope-down) 순입니다. Anti-DDoS를 맨 위에 두는 이유는 트래픽 기준선을 가장 많이 관찰하게 하기 위해서이고, 프리미엄 규칙을 뒤에 두는 이유는 비용 때문입니다.

```mermaid
flowchart TB
  REQ["클라이언트 요청"] --> ALLOW["허용 IP·경로 규칙"]
  ALLOW -->|"Allow"| ORG["오리진 전달"]
  ALLOW --> ADD["Anti-DDoS 규칙 그룹"]
  ADD -->|"Block"| B403["403 차단"]
  ADD --> RB["Rate-Based 규칙"]
  RB -->|"한도 초과"| B429["429·차단"]
  RB --> BASE["Core·IP 평판 규칙"]
  BASE --> PREM["Bot·API·AI 규칙"]
  PREM --> ORG
  PREM -->|"Block"| B403
```

### 2.2 WCU 예산 — 5,000은 한도, 2,500은 포함 용량

WCU(web ACL capacity units)는 규칙과 규칙 그룹이 실행에 쓰는 용량을 계량한 값입니다. 계정·리전마다 기본 quota는 web ACL 100개, 규칙 그룹 100개, IP set 100개, 정규식 패턴 set 10개이고, web ACL당 초당 요청 수는 100,000(CloudFront는 CloudFront 한도)입니다. **web ACL과 규칙 그룹 하나의 WCU 상한은 5,000으로 고정**이라 증설할 수 없습니다.

| 규칙·규칙 그룹 | WCU |
|---|---|
| Core rule set (`AWSManagedRulesCommonRuleSet`) | 700 |
| Known bad inputs (`AWSManagedRulesKnownBadInputsRuleSet`) | 200 |
| Admin protection | 100 |
| Amazon IP reputation list | 25 |
| Anonymous IP list | 50 |
| Bot Control (`AWSManagedRulesBotControlRuleSet`) | 50 |
| Fraud Control ATP / ACFP | 각&nbsp;50 |
| Anti-DDoS (`AWSManagedRulesAntiDDoSRuleSet`) | 50 |
| API Security (`AWSManagedRulesAPISecurityRuleSet`) | 500 |
| AI Security (`AWSManagedRulesAISecurityRuleSet`) | 400 |
| Rate-Based 규칙 | 2+30/키 |

예를 들어 Core 700 + Known bad inputs 200 + IP 평판 25 + Anonymous IP 50 + Bot Control 50 + Anti-DDoS 50 + rate-based 두 개(커스텀 키 2개씩 → 62 × 2) + ATP 50 + API Security 500 + AI Security 400을 모두 한 web ACL에 넣으면 약 2,150 WCU입니다. 2,500 포함 용량 안에 들어오지만, 여기에 커스텀 규칙과 정규식 매칭이 붙으면 금방 2,500을 넘습니다. 새 요금에서는 2,500 초과분도 Service Quotas 증설로 쓸 수 있고 요청 단가는 오르지 않지만, 5,000 절대 상한은 그대로입니다.

두 가지 규칙은 예산을 짤 때 기억해야 합니다. **사용자 정의 규칙 그룹의 capacity는 생성 시에 정하고 나중에 바꿀 수 없습니다.** 규칙을 나중에 더할 계획이라면 여유 있게 잡아야 합니다. 그리고 규칙 그룹이 web ACL에서 차지하는 WCU는 안에 든 규칙 합계가 아니라 **생성할 때 정한 capacity 설정값**입니다. 규칙 목록의 WCU 합계는 `CheckCapacity` API로 미리 계산할 수 있습니다.

```bash
aws wafv2 check-capacity --scope REGIONAL --region ap-northeast-2 \
  --rules file://waf-rules.json --cli-binary-format raw-in-base64-out
```

### 2.3 바디 검사 한도 — 기본 8KB·16KB, 최대 64KB

WAF는 요청 전체를 보지 않습니다. 호스트 서비스가 WAF로 넘겨주는 양에 한도가 있습니다.

| 리소스 | 기본 → 최대 |
|---|---|
| AppSync | 8&nbsp;KB(고정) |
| Application Load Balancer | 8&nbsp;→&nbsp;64&nbsp;KB |
| CloudFront, API Gateway REST, Cognito, App Runner, Verified Access, AgentCore Gateway, ELB for Envoy | 16&nbsp;→&nbsp;64&nbsp;KB |
| 헤더 / 쿠키 | 8&nbsp;KB·200&nbsp;개 |

- **올리는 단위**: ALB는 8·16·32·48·64 KB, CloudFront 등은 16·32·48·64 KB입니다. 헤더·쿠키는 8 KB·200개까지이고, 단일 헤더를 지정하면 이 제한 없이 전체 값을 검사합니다.
- **gRPC 트래픽은 바디 검사 규칙을 무시합니다.** CloudFront나 ALB의 web ACL에 바디 검사 규칙을 켜 두어도 gRPC 요청에는 적용되지 않고, 다른 규칙만 적용됩니다.
- **오버사이즈 처리**는 규칙 문마다 `Continue`(한도 안의 내용만 보고 계속), `Match`(매칭으로 간주), `No match`(매칭 아님으로 간주) 중 고릅니다. 콘솔에서는 반드시 고르게 되어 있고, API·CLI 기본값은 `Continue`입니다. Block 규칙에 `Match`를 쓰면 한도를 넘은 요청이 차단됩니다.
- ALB의 HTTP/2 타깃 그룹에는 **WAF HTTP/2 검사 시점** 설정이 있습니다. 기본은 `Inspect immediately`이고, 응답을 먼저 기다리는 양방향 스트리밍이 아니라면 `Inspect after sufficient data`가 표준 요청-응답 앱에 권장됩니다.

```hcl
resource "aws_wafv2_web_acl" "edge" {
  name  = "prod-edge"
  scope = "CLOUDFRONT"

  default_action { allow {} }

  # 바디 검사 한도를 64KB로 올린다 (2027-02 이후 추가 요청료 없음)
  association_config {
    request_body {
      cloudfront {
        default_size_inspection_limit = "KB_64"
      }
      api_gateway {
        default_size_inspection_limit = "KB_64"
      }
      alb {
        default_size_inspection_limit = "KB_64"
      }
    }
  }

  rule {
    name     = "anti-ddos"
    priority = 10
    override_action { none {} }
    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesAntiDDoSRuleSet"
        vendor_name = "AWS"
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "anti-ddos"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "aws-core"
    priority = 50
    override_action { none {} }
    statement {
      managed_rule_group_statement {
        name        = "AWSManagedRulesCommonRuleSet"
        vendor_name = "AWS"
        rule_action_override {
          name = "SizeRestrictions_BODY" # 8KB 넘는 업로드 허용
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "aws-core"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "login-rate"
    priority = 100
    action {
      block {
        custom_response {
          response_code = 429
          custom_response_body_key = "too-many"
          response_header {
            name  = "Retry-After"
            value = "60"
          }
        }
      }
    }
    statement {
      rate_based_statement {
        limit              = 30
        evaluation_window_sec = 300
        aggregate_key_type = "CUSTOM_KEYS"
        custom_key {
          forwarded_ip { }
        }
        custom_key {
          uri_path { }
        }
        scope_down_statement {
          byte_match_statement {
            search_string         = "/api/login"
            positional_constraint = "EXACTLY"
            field_to_match { uri_path {} }
            text_transformation {
              priority = 0
              type     = "NONE"
            }
          }
        }
      }
    }
    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "login-rate"
      sampled_requests_enabled   = true
    }
  }

  custom_response_body {
    key          = "too-many"
    content      = "{\"error\":\"too_many_requests\"}"
    content_type = "APPLICATION_JSON"
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "prod-edge"
    sampled_requests_enabled   = true
  }
}
```

`rule_action_override`에 `action_to_use`를 주지 않으면 Count로 오버라이드됩니다. 위 예처럼 Core rule set의 `SizeRestrictions_BODY`(8KB 초과 바디 차단)를 Count로 바꾸면, 바디 한도를 64KB로 올린 뒤 큰 JSON·파일 업로드가 413이 아니라 정상 처리됩니다.

### 2.4 그 밖에 자주 걸리는 quota

- 문자열 매칭·정규식 패턴당 200자, 규칙 문당 텍스트 변환 10개, IP set당 CIDR 10,000개
- 커스텀 응답 바디 정의당 4KB, web ACL·규칙 그룹당 커스텀 응답 바디 합계 50KB, 커스텀 헤더 10개
- web ACL당 리소스 연결은 리소스 유형별 100개(ALB·API Gateway REST·Cognito·AppSync·App Runner·Verified Access·Amplify·AgentCore Gateway·ELB for Envoy)
- 계정·리전당 web ACL 100개, 규칙 그룹 100개. 조직 전체에서 `ListResourcesForWebACL`을 자주 부르면 조직 쿼터(리전별 초당 6~12건)에 걸립니다

## 3. Rate-Based 규칙 — 집계 키, 평가 창, Bot Control과의 차이

### 3.1 한도와 동작 방식

Rate-Based 규칙은 "같은 집계 인스턴스의 요청이 한도보다 빠르게 들어오는가"를 봅니다.

| 항목 | 값 |
|---|---|
| web ACL당 최대 개수 / 규칙 그룹당 최대 개수 | 10 / 4 |
| 최소 한도 값 | 10(최대 20억) |
| 규칙당 속도 제한 가능한 고유 IP | 10,000 |
| 평가 창(`EvaluationWindowSec`) | 60·120·300(기본)·600초 |
| 계산 주기 | 약 10초마다 |
| 집계 유형(`AggregateKeyType`) | `IP`, `FORWARDED_IP`, `CONSTANT`, `CUSTOM_KEYS` |
| 사용자 집계 키 | 최대 5개, 키마다 +30 WCU(기본 2 WCU) |
| 액션 | Block, Count, CAPTCHA, Challenge (Allow 불가) |

문서에서 놓치기 쉬운 동작은 이렇습니다.

- **Rule을 중첩할 수 없습니다.** Rate-Based 문은 web ACL 또는 규칙 그룹에 직접 넣어야 하고, `NotStatement`·`OrStatement` 안에 넣을 수 없습니다.
- **한 가지 집계 키가 결여된 요청은 평가에서 빠집니다.** 예를 들어 헤더 키를 쓰는데 그 헤더가 없는 요청, 또는 Forwarded IP를 쓰는데 지정 헤더가 없는 요청은 계산되지 않고 규칙도 적용되지 않습니다. `ForwardedIPConfig`의 `FallbackBehavior`(`MATCH`/`NO_MATCH`)는 "헤더는 있는데 IP로 읽을 수 없을 때"의 처리를 정합니다. 헤더 자체가 없으면 규칙이 적용되지 않습니다.
- **설정을 바꾸면 카운트가 초기화됩니다.** 사용 중인 규칙의 한도·집계 키·평가 창을 바꾸면 최대 1분 정도 속도 제한이 멈출 수 있습니다. 배포 시간을 잡을 때 고려합니다.
- **반응까지 30~50초, 길면 몇 분**이 걸립니다. 문서 비교표 기준이고, CloudFront·ALB 앞단에서 체감하는 차단은 계산 주기(약 10초)와 함께 이보다 짧을 수 있습니다.
- **CAPTCHA·Challenge는 유효한 토큰이 있으면 통과**시킵니다. 한도 초과 상태에서도 유효 토큰이 붙은 요청은 Count처럼 다음 규칙으로 넘어갑니다. 그래서 브라우저 사용자는 계속 쓰고 봇만 막는 데 쓸 수 있습니다.
- **IP·Forwarded IP만 집계하면** 현재 속도 제한 중인 IP 목록을 `GetRateBasedStatementManagedKeys`로 조회할 수 있습니다. 커스텀 키 조합에서는 이 API를 쓸 수 없습니다.

### 3.2 집계 키 종류

`CUSTOM_KEYS`에서 고를 수 있는 키는 다음과 같습니다. IP·Forwarded IP를 커스텀 키로 쓰면 다른 키를 하나 이상 함께 지정해야 합니다(단독 IP는 `IP`·`FORWARDED_IP` 집계 유형).

| 키 | 집계 단위 |
|---|---|
| `IP` / `ForwardedIP` | 출발지 IP / 지정 헤더의 첫 IP |
| `Header` / `Cookie` | 지정한 헤더·쿠키의 값 |
| `QueryArgument` / `QueryString` | 지정한 쿼리 인자 값 / 전체 쿼리 문자열 |
| `UriPath` / `HTTPMethod` | URI 경로 / HTTP 메서드 |
| `JA3Fingerprint`, `JA4Fingerprint` | TLS 지문 |
| `LabelNamespace` | 앞선 규칙이 붙인 라벨 이름(네임스페이스별) |
| `ASN` | 출발지·전달 IP의 자율 시스템 번호 |
| `CONSTANT`(별도 집계 유형) | scope-down에 맞는 모든 요청을 하나로 집계 |

`JA3Fingerprint`·`JA4Fingerprint`는 클라이언트 IP를 바꿔 가며 들어오는 분산 봇을 하나로 묶을 때, `ASN`은 클라우드 사업자 대역 전체를 묶을 때 씁니다. `LabelNamespace`는 Bot Control이 붙인 라벨과 조합할 수 있어, 예를 들어 "unverified 봇 라벨이 붙은 요청만 세션당 제한" 같은 규칙을 만들 수 있습니다.

### 3.3 CUSTOM_KEYS 예시 — 로그인 경로를 IP+경로로 제한

```json
{
  "Name": "login-rate",
  "Priority": 100,
  "Action": { "Block": {} },
  "Statement": {
    "RateBasedStatement": {
      "Limit": 30,
      "EvaluationWindowSec": 300,
      "AggregateKeyType": "CUSTOM_KEYS",
      "CustomKeys": [
        { "ForwardedIP": {} },
        { "UriPath": {} }
      ],
      "ForwardedIPConfig": {
        "HeaderName": "X-Forwarded-For",
        "FallbackBehavior": "NO_MATCH"
      },
      "ScopeDownStatement": {
        "ByteMatchStatement": {
          "SearchString": "/api/login",
          "FieldToMatch": { "UriPath": {} },
          "TextTransformations": [{ "Priority": 0, "Type": "NONE" }],
          "PositionalConstraint": "EXACTLY"
        }
      }
    }
  }
}
```

`ForwardedIPConfig`는 ALB·CloudFront 뒤처럼 앞단 프록시가 `X-Forwarded-For`를 붙이는 환경에서 진짜 클라이언트 IP로 집계하려고 씁니다. 이때 프록시가 헤더를 덮어쓰는지(덮어씌우지 않으면 클라이언트가 값을 조작할 수 있음)를 반드시 확인합니다. CloudFront는 `CloudFront-Viewer-Address` 헤더로 클라이언트 IP를 제공합니다.

### 3.4 실무 패턴

- **로그인·가입은 IP+경로로 좁게.** IP당 5분에 30회 정도로 잡고, 초과 시 `429`와 `Retry-After`를 돌려줍니다. IP가 아니라 계정을 노리는 공격은 Fraud Control ATP가 맡습니다.
- **검색·목록 API는 API 키나 경로 인자로.** `Header`(`x-api-key`) + `UriPath` 조합으로 키당 한도를 걸면, 같은 IP를 공유하는 사내 NAT 뒤 여러 클라이언트를 구분할 수 있습니다.
- **먼저 Count, 라벨과 로그로 확인.** Count 액션으로 한도를 넘는 요청에 라벨을 붙이고 CloudWatch 지표를 보다가 Block으로 올립니다. 한도 값은 정상 트래픽의 P99를 기준으로 잡습니다.
- **분산 공격은 IP 규칙 하나로 못 막습니다.** IP당 제한이 10,000개 IP까지라서, 봇넷은 Bot Control targeted의 토큰 기반 제한이나 Anti-DDoS AMR에 맡깁니다.

### 3.5 Rate-Based와 Bot Control targeted 비교

문서의 비교표를 실무 기준으로 줄이면 이렇습니다.

| 항목 | Rate-Based 규칙 · Bot Control targeted |
|---|---|
| 기준선 | Rate-Based는 과거 기준선 없음. Bot Control은 최근 5분 동적 임계값 사용 |
| 차단 지연 | Rate-Based 보통 30~50초(길면 몇 분). Bot Control 보통 10초 미만 |
| 대상 | Rate-Based는 IP·헤더·경로 등 설정 가능. Bot Control은 IP와 클라이언트 세션 |
| 낮은 트래픽 탐지 | Rate-Based는 최소 10건까지. Bot Control은 느린 스크래퍼 같은 패턴 탐지에 적합 |
| 임계값 조정 | Rate-Based 가능. Bot Control 불가 |
| 기본 액션 | Rate-Based는 콘솔 기본 Block(API는 필수 지정). Bot Control은 토큰 없음 Challenge, 세션 고볼륨 CAPTCHA |
| 분산 공격 대응 | Rate-Based는 IP 10,000개 상한. Bot Control은 IP·토큰 합계 50,000개 |
| 요금 | Rate-Based는 기본 요청료에 포함. Bot Control targeted은 프리미엄 요청료 |

## 4. 관리형 규칙 — Bot Control, Fraud Control, API Security, AI Security

### 4.1 규칙 그룹 선택표

| 규칙 그룹 | WCU·과금 |
|---|---|
| Core rule set, Known bad inputs, Admin protection | 700·200·100, 기본 포함 |
| Amazon IP reputation, Anonymous IP list | 25·50, 기본 포함 |
| Bot Control Common | 50, 기본 포함 |
| Bot Control Targeted | 50, 프리미엄 요청 `$5.00`/100만 |
| Fraud Control ATP, ACFP | 각 50, 프리미엄 요청 `$5.00`/100만 |
| Anti-DDoS | 50, 기본 포함(단, 차단한 요청은 요청료 제외) |
| API Security | 500, 프리미엄 요청 `$5.00`/100만 |
| AI Security | 400, 프리미엄 요청 `$5.00`/100만 + Bedrock Guardrails 호출 요금 |

### 4.2 Bot Control — Common과 Targeted

Bot Control은 두 수준이 있습니다. **Common**은 스크래핑 프레임워크·검색 엔진·자동화 브라우저처럼 스스로를 밝히는 봇을 정적 요청 분석으로 탐지해 라벨을 붙이고, 검증할 수 없는 봇을 차단합니다. **Targeted**는 Common을 포함하고 `TGT_` 접두사 규칙으로 브라우저 심문, 핑거프린팅, 행동 휴리스틱, 머신러닝(`TGT_ML_`)을 더합니다.

- **동적 속도 제한**: 토큰을 쓰는 targeted 규칙은 최근 5분 기준선으로 임계값을 정하고, 보통 10초 미만 안에 반응합니다. 토큰이 없으면 `Challenge`, 한 세션에서 고볼륨이면 `CAPTCHA`가 기본입니다.
- **라벨**: 봇 이름(`bot:name:googlebot`), 카테고리(`bot:category:search_engine`), 운영자(`bot:organization:openai`, `bot:vendor:openai`), 검증 상태(`bot:verified`, `bot:unverified`), Web Bot Auth 결과(`web_bot_auth:verified|failed|expired|unknown_bot`), AI 봇 의도(`bot:intent:train_ai|search|ai_assistant|content_optimization`, 버전 4.1+), 토큰 출처 불일치(`token_provenance:ip_category_mismatch:...`) 등입니다.
- **AI 에이전트 구분**: `bot:intent:train_ai`(학습 수집), `bot:intent:search`(검색 색인), `bot:intent:ai_assistant`(사용자 대신 가져오는 어시스턴트·브라우저 에이전트), `bot:intent:content_optimization`을 라벨로 구분할 수 있어, 검색 봇은 허용하고 학습 봇만 요금을 매기거나 차단하는 규칙을 만들 수 있습니다.
- **AI traffic monetization**은 이 라벨 위에 동작합니다. Bot Control이 켜진 CloudFront 연결 web ACL에서 `MONETIZE` 액션을 쓰면, 결제 인증이 없는 AI 에이전트에게 HTTP `402 Payment Required`와 x402 형식 가격표(USDC, Base·Solana 등)를 돌려줍니다. 사람 브라우저는 이 402를 처리하지 못하므로 반드시 봇 라벨과 조합해 써야 합니다.

Targeted은 비용이 붙는 대신 스스로를 숨기는 봇과 느린 스크래퍼를 잡아 주고, Common은 무료 요청료에 들어가므로 먼저 Common으로 시작해 로그를 본 뒤 Targeted을 경로별로 좁히는 것이 새 요금 모델에 맞습니다.

### 4.3 Fraud Control ATP·ACFP — 로그인과 가입

- **ATP(Account Takeover Prevention)** 는 로그인 엔드포인트 경로와 사용자명·비밀번호 필드 위치를 설정해 로그인 요청을 검사합니다. 유출 자격 증명 데이터베이스와 대조하고 IP·세션 단위로 이상 로그인을 묶습니다. CloudFront 배포에서는 응답 검사도 하며(비동기라 지연을 더하지 않음, HTTP/3 제외), 로그인 실패율로 세션·IP를 일시 차단할 수 있습니다. **Cognito 사용자 풀에는 쓸 수 없습니다.**
- **ACFP(Account Creation Fraud Prevention)** 는 가입·계정 생성 엔드포인트를 대상으로 토큰으로 수집한 브라우저·상호작용 정보, IP·세션·전화번호·주소 집계, 유출 자격 증명으로 불량 가입을 막습니다.
- 두 규칙 모두 WCU 50이고 scope-down을 지원합니다. 프리미엄 요청료 `$5.00`/100만이 붙으므로 로그인·가입 경로로 반드시 좁힙니다.

### 4.4 API Security — JWT 구조와 행위 기준선

2026년 11월 23일 정식 출시된 `AWSManagedRulesAPISecurityRuleSet`(WCU 500)은 서명이 없는 정상적인 API 호출을 노리는 공격 — **BOLA(객체 수준 권한 우회), 자격 증명 스터핑·토큰 위조, API 정찰·열거** — 를 잡습니다.

- **결정론적 규칙(단일 요청, 학습 없음)**: `Authorization` 헤더의 JWT 구조에서 `alg: none`, 빈 시그니처, 토큰에 키·인증서 체인이 박힌 경우, 원격 키 URL(`jku`), `kid` 인젝션 같은 공격 구성을 봅니다. 서명 자체는 검증하지 않습니다 — 서명 검증은 앱의 몫입니다. 토큰은 `Authorization` 헤더에서만 읽고, 쿠키·바디·암호화된 토큰은 보지 않습니다.
- **행위 탐지**: 클라이언트 활동을 보호 리소스별 기준선과 비교해 BOLA, 열거, `Authorization` 헤더 기반 자격 증명 스터핑, 경로·파라미터 퍼징을 찾습니다. 기준선은 보통 하루의 정상 트래픽이 필요하고 1~2주에 걸쳐 정확해집니다. 기준선은 12시간마다(고트래픽은 더 자주) 갱신되고, 약 2주가 지난 트래픽은 기준선에서 빠집니다.
- **신뢰도**: 행위 탐지는 여러 독립 증거가 일치해야 나옵니다. High는 기본 Block, Medium·Low는 기본 Count입니다. **High 신뢰도는 클라이언트를 IP 외에 식별할 수 있어야** 나옵니다(AWS WAF는 출발지 IP와 `Authorization` 헤더 해시로 클라이언트를 식별). 인증하지 않는 클라이언트는 IP만으로 식별되므로 아무리 의심스러워도 Medium까지만 올라가고 차단되지 않습니다.
- **행위자 라벨**: 한 엔드포인트에서 탐지가 걸리면 `awswaf:managed:aws:api-security:<stage>:actor_identity:<tier>` 라벨이 약 5분 슬라이딩 윈도로 그 클라이언트의 이후 모든 요청에 붙습니다. `APISecurityActorIdentityHigh` 규칙이 High 행위자 라벨이 붙은 요청을 web ACL 전체에서 차단합니다.
- **라벨 형식**: `awswaf:managed:aws:api-security:<stage>:<finding>:<confidence>`(행위) 또는 `<stage>:<check>[:<location>]`(결정론적)이고, stage는 `attack`·`recon`·`warning`입니다. `attack:alg_none:jwt_header`처럼 단일 요청 탐지에는 confidence가 없습니다.
- **지원 리소스**: CloudFront, ALB, API Gateway REST API만. REST만 지원하고 WebSocket·스트리밍은 지원하지 않습니다. **Firewall Manager의 AWS WAF 정책에서는 지원하지 않습니다.**
- **API Portal**: API Gateway의 새 기능(2026-11-23 GA, 32개 리전)으로, CloudFront·ALB·API Gateway 뒤의 API를 트래픽 로그와 설정에서 자동으로 찾아 목록·분류하고 좀비·섀도 API와 AI 엔드포인트(LLM·MCP·A2A)를 식별합니다. WAF의 탐지 이벤트도 각 API 상세 페이지에 모입니다.

운영 순서는 이렇습니다. 행위 탐지를 Count로 두고 기준선이 쌓이게 한 뒤(약 하루), 탐지 결과를 보고 High만 Block으로 올립니다. scope-down으로 범위를 좁히되, 보호할 엔드포인트 전체를 지정합니다.

### 4.5 AI Security — LLM·MCP·A2A와 Bedrock Guardrails

`AWSManagedRulesAISecurityRuleSet`(WCU 400, 버전 1.0)은 LLM 추론, MCP, A2A 트래픽을 인식해 프로토콜 위반을 막고, 설정을 켜면 내용을 Amazon Bedrock Guardrails로 검사합니다.

**1단계 — 트래픽 인식**: 요청을 `traffic:recognized_llm`, `traffic:recognized_mcp`, `traffic:recognized_a2a`, `traffic:not_recognized`로 라벨링합니다. LLM은 OpenAI(`chat_completions`, `responses`, `completions`, `images_edits`, `images_generations`, `audio_speech` 등), Anthropic(`messages`, `complete`), Google Gemini, Ollama의 추론 호출을 인식합니다. 임베딩·이미지 변형·오디오 전사 등은 인식만 하고 검사하지 않습니다. **Amazon Bedrock 자체 런타임 API(`Converse`, `InvokeModel`)는 인식하지 않습니다.** 이 API들은 Bedrock Guardrails가 원래 보호하므로 가드레일을 직접 붙입니다.

**2단계 — 프로토콜 검사**: MCP는 `2025-06-18`, `2025-11-25`, `2026-07-28` 버전을 인식하고(2024-11-05·2025-03-26은 미인식), A2A는 버전 1.0만 인식합니다. 검사는 두 수준입니다.

| 수준 | 기본 동작과 예 |
|---|---|
| Baseline | **Block**. MCP 루트가 JSON 객체가 아님, `Mcp-Method` 헤더와 바디 `method` 불일치, 프로토콜 버전 불일치, A2A `role` 값 오류 등 |
| Strict | **Count**. `jsonrpc`가 `2.0`이 아님, `method`·`Mcp-Method`·`Mcp-Name` 누락, `tools/call`에 이름 없음, A2A 필수 필드·task id 누락 등 |

**3단계 — 내용 검사(선택)**: 규칙 그룹 구성 `ManagedRuleGroupConfigs`에 `AWSManagedRulesAISecurityRuleSet.BedrockGuardrails`를 넣어야 합니다. 세 멤버 중 정확히 하나를 고릅니다 — `Disable`(내용 검사 끔, 프로토콜 검사는 계속), `ProtectRequestOnly`(요청만), `ProtectRequestAndResponse`(요청+응답). IAM 역할을 주면 AWS WAF가 그 역할로 Bedrock의 `InvokeGuardrailChecks` API를 호출합니다. 별도 guardrail 리소스는 만들지 않고, 정해진 검사·카테고리는 바꿀 수 없습니다.

- **검사 항목과 기본 동작**: 프롬프트 공격(탈옥·프롬프트 인젝션·시스템 프롬프트 유출)은 High가 **Block**, 내용 필터(폭력·혐오·성적·비행·모욕)는 요청의 LLM·A2A에만, 민감 정보(비밀번호·AWS 키·이메일·카드 번호 등 9종)는 응답에만 적용되고 Count가 기본입니다.
- **점수 구간**: Bedrock 점수를 High(0.8 이상), Medium(0.6 이상), Low(0보다 큼), 무발견(0)으로 나눕니다. 응답의 민감 정보는 최대 1,000개 엔티티까지만 돌려주고, 넘으면 `response:guardrails:sensitive_information:truncated` 라벨이 붙습니다.
- **응답 검사 주의**: `ProtectRequestAndResponse`에서 응답 검사 경로에 내부 오류가 나면 클라이언트는 앱 응답 대신 오류를 받습니다. 규칙 오버라이드로 통과시킬 수 없습니다. 응답 단계의 Block은 403이고 커스텀 응답을 무시하며, 응답 단계 라벨은 CloudWatch 지표에만 보이고 내 규칙·로그에는 보이지 않습니다.
- **리전**: 이 규칙 그룹은 버지니아 북부, 오하이오, 오리건, 런던, 스톡홀름, 도쿄, 시드니와 CloudFront에서만 쓸 수 있습니다(Bedrock `InvokeGuardrailChecks` 제공 리전). CloudFront 연결 web ACL은 가장 가까운 지원 리전으로 내용을 보내며 어느 리전으로 갈지는 고를 수 없습니다. 서울 리전 web ACL에는 넣을 수 없습니다.
- **비용**: 프리미엄 요청료 `$5.00`/100만에 더해, AWS WAF가 내 역할로 호출하는 Amazon Bedrock 요금과 quota가 내 계정에 붙습니다. 실패하면 `guardrails:call_failed`(`access_denied`, `throttling`, `service_unavailable`), 검사할 내용이 없으면 `guardrails:not_assessed`가 붙고 기본은 Count(통과)입니다. 차단하려면 `Guardrails_CallFailed`를 Block으로 오버라이드합니다.
- **역할 정책**: `bedrock:InvokeGuardrailChecks`(Resource `*`)만 허용하면 되고, 신뢰 정책은 `wafv2.amazonaws.com`에 `aws:SourceAccount`·`aws:SourceArn` 조건을 답니다. 호출자에게는 `iam:PassRole`이 필요하고, 다른 계정의 역할은 `Cross-account pass role is not allowed`로 거부됩니다.
- **지원 리소스와 한도**: CloudFront, ALB, API Gateway REST만. 바디 검사 한도 안의 내용만 검사합니다(ALB 기본 8KB, CloudFront·API Gateway 기본 16KB, 최대 64KB). Firewall Manager에서는 지원하지 않습니다.

```json
{
  "Name": "AI-Security",
  "Priority": 200,
  "Statement": {
    "ManagedRuleGroupStatement": {
      "VendorName": "AWS",
      "Name": "AWSManagedRulesAISecurityRuleSet",
      "ManagedRuleGroupConfigs": [
        {
          "AWSManagedRulesAISecurityRuleSet": {
            "BedrockGuardrails": {
              "ProtectRequestAndResponse": {
                "RoleArn": "arn:aws:iam::111122223333:role/AWSWAFAISecurityRole"
              }
            }
          }
        }
      ],
      "ScopeDownStatement": {
        "ByteMatchStatement": {
          "SearchString": "/v1/chat/",
          "FieldToMatch": { "UriPath": {} },
          "TextTransformations": [{ "Priority": 0, "Type": "NONE" }],
          "PositionalConstraint": "STARTS_WITH"
        }
      }
    }
  },
  "OverrideAction": { "None": {} }
}
```

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant W as AWS WAF
  participant B as Bedrock Guardrails
  participant O as 오리진 LLM·MCP
  C->>W: POST /v1/chat/completions
  W->>W: 트래픽 인식과 프로토콜 검사
  W->>B: InvokeGuardrailChecks 호출
  B-->>W: 점수 반환 (0~1)
  W-->>C: 403 차단 또는 통과
  W->>O: 통과한 요청만 전달
  O-->>W: 응답
  W->>B: 응답 검사 (옵션)
```

### 4.6 관리형 규칙은 Count로 시작하고 버전을 고정한다

문서가 반복해서 강조하는 절차는 "테스트·튜닝 후 운영"입니다.

- 먼저 규칙 전체를 Count로 두거나 규칙 액션 오버라이드로 Count를 켜서 로그·지표·샘플링 요청을 봅니다.
- 오탐이 있는 규칙만 오버라이드하고, scope-down으로 경로를 좁힙니다.
- 관리형 규칙 그룹은 **버전을 고정**(static version)해 둘 수 있습니다. AWS가 새 규칙을 내면 버전을 올리기 전까지 동작이 바뀌지 않아, 규칙 변경을 배포 일정에 맞춰 검증할 수 있습니다. 단, 새 CVE·봇 대응이 늦어지므로 검증 주기를 정해 둡니다.
- 프리미엄 규칙(API Security·AI Security·Bot Control targeted)은 버전 1.0 출시 직후라 행위 탐지·오탐 특성이 바뀔 수 있습니다. Count 기간을 넉넉히 잡습니다.

## 5. AWS Shield와 Anti-DDoS AMR — 무엇을 사고 무엇이 무료인가

### 5.1 Shield Standard와 Shield Advanced

| 항목 | Shield Standard · Shield Advanced |
|---|---|
| 요금 | Standard 무료(자동 적용) · Advanced 월 `$3,000`(지불자 계정당) + 데이터 전송 아웃 사용료 |
| 약정·지원 | Standard 없음 · Advanced 1년 약정, Business·Enterprise Support 필요 |
| 보호 계층 | Standard L3/L4 네트워크·전송 DDoS · Advanced L3/L4/L7, 자동 대응, 상세 이벤트 가시성 |
| 보호 리소스 | Standard 모든 AWS 리소스 · Advanced EC2, ELB, CloudFront, Global Accelerator, Route 53 호스팅 존 |
| 대응 팀 | Standard 없음 · Advanced Shield Response Team(SRT) 24/7 |
| 비용 보호 | Standard 없음 · Advanced DDoS 비용 보호 |
| 포함 WAF | Standard 없음 · Advanced 보호 리소스 web ACL당 1,500 WCU, Anti-DDoS MRG, 월 500억 건까지 WAF 요청 |

Shield Advanced는 지불자 계정 단위로 월 `$3,000`이 한 번 청구되고, 별도로 데이터 전송 아웃 사용료가 붙습니다(리전 전송 `$0.050`/GB, CloudFront `$0.025`/GB). 구독은 매년 자동 갱신이며 갱신일 30일 전부터 5일 전 사이에 해지 의사를 밝힐 수 있습니다. Shield Advanced에는 AWS Shield network security director가 포함되지 않습니다.

### 5.2 Shield Advanced에 포함된 WAF 사용량

- WAF 포함 한도는 **조직 전체 지불자 ID 기준 월 500억 건**이고, **월 500억 건을 넘는 요청**은 100만 건당 `$0.15`입니다. Shield Advanced가 DDoS로 탐지한 요청은 500억 건 계산에 들어가지 않습니다.
- 포함 범위는 web ACL당 1,500 WCU까지의 web ACL·규칙·요청 요금입니다. 1,500 WCU를 넘기면 초과 500 WCU마다 100만 건당 `$0.20` 같은 기존 할증이 붙습니다(예: 600억 건·2,000 WCU는 `$3,000 + $12,000 = $15,000`).
- 프리미엄 규칙은 포함되지 않습니다. Common Bot은 구독료와 100만 건당 `$1.00`, Targeted Bot은 구독료와 `$10.00`, AI·API Security는 `$5.00`이 추가됩니다.

### 5.3 Anti-DDoS 관리형 규칙 그룹

2025년 6월 출시된 `AWSManagedRulesAntiDDoSRuleSet`(WCU 50)은 L7 DDoS 대응을 관리형 규칙으로 옮긴 것입니다. Shield Advanced의 기존 애플리케이션 계층 자동 대응이 쓰던 150 WCU에서 50 WCU로 줄었습니다.

- **Soft mitigation — Challenge**: 공격 중에 `ChallengeAllDuringEvent`(기본 Challenge)와 `ChallengeDDoSRequests`가 조용한 브라우저 챌린지를 보냅니다. `ChallengeDDoSRequests`는 앞 규칙 `ChallengeAllDuringEvent`를 Count로 오버라이드했을 때만 평가됩니다.
- **Hard mitigation — Block**: `DDoSRequests`가 설정한 Block 민감도 이상인 요청을 차단합니다. 민감도는 Low(High 의심 라벨만), Medium(Medium+High), High(세 라벨 전부)입니다. Block과 Challenge 민감도는 따로 정합니다.
- **Challenge 제외 URI**: Challenge는 HTML을 기대하는 클라이언트만 처리할 수 있습니다. 정규식은 **호스트 + 정규화된 경로**(스킴·쿼리 제외)에 매칭되므로 `^/api/`처럼 경로 시작에 고정한 패턴은 매칭되지 않습니다. Challenge 라벨은 `GET` 요청에만 붙습니다.
- **scope-down은 쓰지 않습니다.** 범위를 좁히면 트래픽 기준선이 부정확해져 이벤트 탐지가 약해집니다. 문서는 허용 규칙(Allow) 뒤, 다른 모든 규칙 앞에 두기를 권합니다.
- **라벨**: 이벤트 중이면 모든 요청에 `awswaf:managed:aws:anti-ddos:event-detected`, 공격 가담이 의심되면 `ddos-request`와 `low-suspicion-ddos-request`·`medium-suspicion-ddos-request`·`high-suspicion-ddos-request`가 붙습니다. 라벨 매칭 규칙으로 직접 처리할 수도 있습니다.
- **요금**: Shield Advanced 가입자는 조직 합산 월 500억 건까지 포함입니다. **차단한 DDoS 요청은 Block 또는 Challenge 모드일 때만** AWS WAF 요청료·Anti-DDoS 요청료·Shield Advanced 요청료 계산에서 빠집니다. Count 모드로 두면 보호도 없고 요금 혜택도 없습니다.
- **2027년 2월 이후**에는 DDoS 보호 관리형 규칙 그룹이 차단한 요청이 AWS WAF 요청으로 아예 청구되지 않습니다.

Shield Advanced 전환 일정은 2026년 9월 14일 공지로 조정됐습니다.

| 날짜 | 내용 |
|---|---|
| 2025년 6월 | Anti-DDoS 관리형 규칙 그룹 출시 |
| 2026년 6월 15일 | AI traffic monetization 출시(CloudFront·Bot Control 필요) |
| 2026년 7월 27일~8월 7일 | Shield Advanced 대상 web ACL에 Count 모드로 롤아웃, 무료 지표·라벨 |
| 2026년 7월 27일~10월 24일 | 무료 평가 기간(자동 등록 web ACL은 요금 면제) |
| 2026년 10월 25일 | 자동 업그레이드 시작(당초 10월 1일 → 연기). 민감도 Low, Challenge 꺼진 상태로 전환 |
| 2026년 7월 27일~2027년 1월 28일 | 가이드 마이그레이션 기간 |
| 2027년 1월 29일 | Shield Advanced L7 자동 대응 종료(당초 2026년 12월 31일 → 연기) |
| 2026년 11월 23일 | WAF 요금 개편 발표, API Security·AI Security·API Portal GA |
| 2027년 2월 1일 | 새 WAF 요금 적용 |

```mermaid
flowchart TB
  A["공개 L7 워크로드"] --> B{"Shield Advanced 구독"}
  B -->|"아니오"| C["Shield Standard 무료"]
  C --> D["Anti-DDoS 직접 추가"]
  B -->|"예"| E["Anti-DDoS 자동 포함"]
  E --> F["민감도·Challenge 점검"]
  D --> F
  F --> G["Count 후 Block 전환"]
```

### 5.4 무엇을 고를까

- L3/L4 공격이 가끔 있고 비용 보호·전담 대응 팀이 필요 없다 → **Shield Standard + WAF Anti-DDoS AMR**.
- 트래픽 규모가 커서 월 WAF 요청료가 `$3,000`에 육박하거나, DDoS 비용 보호·SRT·이벤트 가시성이 필요하다 → **Shield Advanced**. 월 500억 건까지 WAF 요청이 포함되므로, 순수 WAF 요청료만으로 월 `$3,000`(50억 건 × `$0.60`)을 넘는 규모라면 Shield Advanced가 비용상 유리해질 수 있습니다. 다만 1년 약정과 Support 비용을 함께 계산합니다.
- Shield Advanced를 쓰더라도 프리미엄 규칙(Bot Control targeted, Fraud Control, API Security, AI Security)은 별도 과금이므로 scope-down을 그대로 적용합니다.

## 6. 로그·데이터 보호·관측, 트러블슈팅, 체크리스트

### 6.1 로그 목적지와 설정

web ACL 로그는 CloudWatch Logs 로그 그룹, S3 버킷, Firehose 전송 스트림 중 하나로 보냅니다. 목적지 이름은 반드시 **`aws-waf-logs-`** 로 시작해야 하고, web ACL당 하나만 연결할 수 있습니다.

- **리전**: 로그 그룹은 web ACL과 같은 계정·리전에 있어야 합니다. CloudFront용 global web ACL은 **`us-east-1`** 에 만듭니다. 로그 스트림 이름은 `리전_web-acl-이름_번호` 형식입니다.
- **권한**: 로그를 켜면 AWS WAF가 CloudWatch Logs 리소스 정책, S3 버킷 정책, Firehose용 서비스 연결 역할을 만듭니다.
- **요금**: 목적지 서비스 요금(CloudWatch Vended Logs 전달, S3, Firehose)이 붙습니다. 2027년 2월 1일부터는 요청 100만 건당 500MB까지 로그 수집이 WAF 요금에 포함됩니다.
- **보고서**: CloudWatch 지표(`AllowedRequests`, `BlockedRequests`, `CountedRequests`, `CAPTCHA`·`Challenge` 관련 지표)와 라벨 지표가 함께 제공되고, 콘솔의 샘플링 요청과 Logging insights 탭에서 최근 요청을 볼 수 있습니다. Shield Advanced는 `DDoSAttackRequests` 지표와 트래픽 개요 대시보드를 더합니다.

### 6.2 필드 마스킹, 로그 필터, 데이터 보호

비밀번호·API 키·토큰이 WAF 로그에 그대로 남지 않게 하는 방법은 세 가지이고, 범위가 다릅니다.

| 수단 | 범위와 한계 |
|---|---|
| 필드 마스킹(`RedactedFields`) | `UriPath`, `QueryString`, `SingleHeader`, `Method`만 가능. 값이 `REDACTED`로 남고, 규칙 매칭 상세·rate-based 커스텀 키 값도 함께 마스킹. **요청 바디는 마스킹 불가**, 요청 샘플링·Security Lake에는 영향 없음 |
| 로그 필터(`LoggingFilter`) | 라벨·규칙 액션(`ALLOW`·`BLOCK`·`COUNT`·`CAPTCHA`·`CHALLENGE`·`MONETIZE`·`EXCLUDED_AS_COUNT`)으로 로그를 남기거나 버림. 여러 필터는 위에서부터 평가, 기본 동작은 KEEP 또는 DROP |
| 데이터 보호(`DataProtectionConfig`) | web ACL 수준이면 로그·샘플링·Security Lake·대시보드 등 모든 출력에 적용, 로그 전용으로도 설정 가능. `SUBSTITUTION`(`REDACTED`) 또는 `HASH`(계정 번호 + 내용 앞 64바이트의 SHA-256 → Base64). 헤더·쿠키·쿠리 인자·바디 등 지정 필드에 적용 |

데이터 보호 해시는 같은 계정 안에서 같은 값이면 출처(헤더·쿠키·쿼리)가 달라도 같은 해시가 되어 추적은 가능하지만, 암호화·토큰화를 대체할 용도는 아니라고 문서가 안내합니다. 로그 필터로 `BLOCK`만 남기면 로그 비용을 크게 줄일 수 있고, 화이트리스트 봇 검증처럼 라벨이 붙은 요청만 남기는 것도 가능합니다.

```bash
aws wafv2 put-logging-configuration --logging-configuration '{
  "ResourceArn": "arn:aws:wafv2:ap-northeast-2:111122223333:regional/webacl/prod-edge/EXAMPLE1",
  "LogDestinationConfigs": [
    "arn:aws:logs:ap-northeast-2:111122223333:log-group:aws-waf-logs-prod-edge"
  ],
  "RedactedFields": [
    { "SingleHeader": { "Name": "cookie" } },
    { "SingleHeader": { "Name": "authorization" } },
    { "QueryString": {} }
  ],
  "LoggingFilter": {
    "Filters": [
      {
        "Behavior": "KEEP",
        "Requirement": "MEETS_ANY",
        "Conditions": [
          { "ActionCondition": { "Action": "BLOCK" } },
          { "ActionCondition": { "Action": "CAPTCHA" } },
          { "ActionCondition": { "Action": "CHALLENGE" } }
        ]
      }
    ],
    "DefaultBehavior": "DROP"
  }
}'
```

`DefaultBehavior`를 `DROP`으로 두고 차단·챌린지 요청만 남기는 구성입니다. 전체 요청을 분석하려면 `DefaultBehavior`를 `KEEP`으로 두거나 필터를 빼면 됩니다. 데이터 보호는 web ACL 본문 `DataProtectionConfig`에 `Field`·`Action`(`SUBSTITUTION` 또는 `HASH`)·`ExcludeRuleMatchDetails`·`ExcludeRateBasedDetails`로 넣습니다.

### 6.3 Logs Insights로 보는 법

WAF 로그는 필드가 많아 Logs Insights로 바로 세는 편이 빠릅니다. 자주 쓰는 쿼리 세 가지입니다.

```sql
-- 1) 최근 1시간 차단 상위 규칙
fields @timestamp, terminatingRuleId, httpRequest.clientIp, httpRequest.uri, labels
| filter action = "BLOCK"
| stats count() as blocked by terminatingRuleId
| sort blocked desc
| limit 20

-- 2) 프리미엄·관리형 규칙이 라벨을 붙인 요청 비율(오탐 점검)
fields @timestamp, terminatingRuleId, action, labels
| filter array_length(labels) > 0
| stats count() as hits by terminatingRuleId, action
| sort hits desc

-- 3) rate-based 규칙에 걸린 클라이언트 IP
fields @timestamp, terminatingRuleId, rateBasedRuleList, httpRequest.clientIp, httpRequest.uri
| filter terminatingRuleId = "login-rate"
| stats count() as hits by httpRequest.clientIp
| sort hits desc
| limit 50
```

CloudWatch 알람은 `BlockedRequests` 급증, 특정 규칙의 `CountedRequests` 급증, `DDoSAttackRequests`(Shield Advanced), 그리고 `guardrails:call_failed` 같은 라벨 지표에 걸어 둡니다.

### 6.4 증상별 트러블슈팅

| 증상 | 원인과 해결 |
|---|---|
| 정상 요청이 403으로 막힘 | 샘플링 요청의 `terminatingRuleId`·`ruleMatchDetails`를 확인. 관리형 규칙이면 Count로 오버라이드하고 scope-down·라벨 매칭으로 예외 처리 |
| 규칙에 맞는데도 WAF가 아무것도 안 함 | 규칙 우선순위·web ACL 기본 액션·관리형 규칙 버전 고정 여부 확인. 앞선 Allow 규칙이 먼저 종료 액션을 냈는지도 확인 |
| Rate-Based 규칙이 안 걸림 | 집계 키가 빠진 요청은 평가에서 빠짐(헤더·쿠키·쿼리 인자 누락). 뒤 프록시 환경에서는 `FORWARDED_IP`와 헤더 확인. 설정 변경 직후 최대 1분 카운트 초기화, 반응 30~50초 |
| 분산 봇이 IP 한도를 피해 감 | IP당 제한은 10,000개 IP까지. `JA4Fingerprint`·`ASN` 키나 Bot Control targeted의 토큰 기반 제한으로 전환 |
| 큰 JSON·파일 업로드가 413·403 | Core rule set `SizeRestrictions_BODY`(8KB 초과 차단)와 바디 검사 한도(ALB 8KB·CloudFront 16KB 기본) 확인. `association_config`로 64KB까지 올리고 해당 규칙만 오버라이드 |
| 바디 안의 공격 문자열이 통과됨 | 기본 바디 한도 초과분은 검사되지 않음. AppSync는 8KB 고정, gRPC는 바디 검사 자체가 무시됨. 오버사이즈 처리 `Continue`/`No match` 여부 확인 |
| API 클라이언트가 CAPTCHA·Challenge에서 막힘 | Challenge는 브라우저용. JSON API는 `403`으로 떨어짐. API는 Rate-Based와 API Security로 막고 Challenge·CAPTCHA는 HTML 경로에만 적용 |
| Bot Control 켠 뒤 결제·웹훅·파트너 연동 실패 | 비브라우저 클라이언트·검증된 봇이 targeted 규칙에 걸림. `bot:verified`·`bot:category` 라벨과 WBA 결과를 보고 예외 경로를 scope-down으로 분리 |
| ATP가 로그인 공격을 못 막음 | 로그인 경로·사용자명·비밀번호 필드 위치 설정 누락, Cognito 사용자 풀은 미지원, 응답 검사는 CloudFront만 지원. Count 로그에서 `awswaf:managed:aws:atp:` 라벨 확인 |
| API Security 행위 탐지가 안 나옴 | 기준선 학습에 약 하루 필요, IP만으로 식별되는 클라이언트는 High 불가, 토큰은 `Authorization` 헤더만 검사. scope-down을 과하게 좁히지 않았는지, Count 모드인지 확인 |
| AI Security가 요청을 못 잡음 | 미인식 트래픽(Bedrock `Converse`·`InvokeModel`, MCP 2024-11-05·2025-03-26, A2A 0.3)인지 `traffic:` 라벨 확인. 내용 검사는 `ManagedRuleGroupConfigs`와 IAM 역할이 필요하고, 서울 등 미지원 리전·Firewall Manager에서는 못 씀 |
| AI Security가 검사는 하는데 통과시킴 | 기본은 High 프롬프트 공격만 Block, 나머지는 Count. `guardrails:call_failed`면 역할의 `bedrock:InvokeGuardrailChecks`·신뢰 정책·Bedrock quota 확인, `guardrails:not_assessed`면 바디가 텍스트로 읽히는지·바디 한도 확인 |
| Shield Advanced 전환 후 차단이 느슨해짐 | 2026년 10월 25일 자동 업그레이드는 민감도 Low·Challenge 꺼짐으로 전환. Block·Challenge 민감도와 제외 URI 정규식을 앱에 맞게 조정, Count 모드에 머물지 않게 함 |
| 로그가 안 보임 | 목적지 이름 `aws-waf-logs-` 접두사, web ACL과 같은 리전(CloudFront는 `us-east-1`), 리소스 정책·서비스 연결 역할, `LoggingFilter`의 `DefaultBehavior` 확인 |
| WCU 한도 초과 오류 | web ACL·규칙 그룹 상한 5,000. 규칙 그룹 capacity는 생성 후 불변, `CheckCapacity`로 사전 계산. 2,500 초과분은 Service Quotas 증설 |
| 요금이 예상보다 큼 | 보호 리소스 수(연결 리소스마다 `$7.30`), 프리미엄 규칙이 검사하는 트래픽 비율, Anti-DDoS의 Count 모드 여부를 먼저 확인 |

### 6.5 실무 체크리스트 12항목

1. 보호 리소스 수를 셌는가 — web ACL에 연결된 리소스마다 월 `$7.30`, 불필요한 연결(CloudFront 뒤 오리진 등)은 줄였는가.
2. 프리미엄 규칙(Bot targeted, ATP, ACFP, API Security, AI Security)을 다른 규칙 **뒤**에 두고 경로별 scope-down을 걸었는가.
3. Anti-DDoS 규칙 그룹을 Allow 규칙 바로 뒤, 다른 규칙 앞에 두고 Count가 아닌 Block·Challenge 모드로 운영하는가.
4. web ACL WCU 예산을 계산했는가(2,500 포함, 5,000 상한), 규칙 그룹 capacity는 여유 있게 만들었는가.
5. 바디 검사 한도(ALB 8KB, CloudFront·API Gateway 16KB, 최대 64KB)를 업로드·JSON 크기에 맞게 올렸는가. gRPC·AppSync 한도도 확인했는가.
6. Rate-Based 규칙 한도와 평가 창을 정상 트래픽 P99 기준으로 정하고, 프록시 뒤에서는 `FORWARDED_IP`·`FallbackBehavior`를 맞췄는가.
7. IP 한도(10,000)를 넘는 분산 공격은 Bot Control targeted·Anti-DDoS·JA4 지문으로 막도록 설계했는가.
8. 모든 관리형 규칙을 Count로 검증한 뒤 필요한 규칙만 Block으로 올렸는가. 버전 고정과 검증 주기를 정했는가.
9. API Security는 기준선 학습(약 하루)과 High 신뢰도 조건(IP+`Authorization` 해시)을 알고, `Authorization` 헤더만 검사한다는 점을 문서화했는가.
10. AI Security는 지원 리전·리소스·바디 한도를 확인했고, IAM 역할(`bedrock:InvokeGuardrailChecks`, `wafv2.amazonaws.com` 신뢰, `aws:SourceArn`), `Disable`/`ProtectRequestOnly`/`ProtectRequestAndResponse` 선택, Bedrock 요금과 quota를 계산했는가.
11. 로그 목적지(`aws-waf-logs-`), 리전, 필드 마스킹·데이터 보호(바디는 마스킹 불가), 로그 필터, CloudWatch 알람(`BlockedRequests`, `DDoSAttackRequests`, `guardrails:call_failed`)을 갖췄는가.
12. Shield Standard와 Advanced를 비용·약정·Support까지 비교해 골랐는가. Shield Advanced를 쓴다면 1월 29일 L7 자동 대응 종료와 월 500억 건·1,500 WCU 포함 한도를 확인했는가.

### 6.6 마무리

AWS WAF를 어렵게 만드는 것은 규칙 문법이 아니라 **"어디서 끝나는가"와 "얼마가 붙는가"가 같은 순서에서 결정된다**는 점입니다. 2027년 2월 요금 개편은 이 관계를 오히려 단순하게 만듭니다 — 규칙·WCU·바디 크기는 요청 단가에서 빠지고, 보호 리소스 수와 프리미엄 규칙을 통과하는 트래픽 비율만 남습니다. 그래서 설계의 중심도 "규칙을 얼마나 켤까"에서 "요청을 어느 규칙에 통과시킬까"로 옮겨갑니다.

앞단의 CDN·오리진 보호는 [CloudFront 실무 설계](/posts/aws-cloudfront-caching-oac-edge-functions-design/), API 게이트웨이의 인가·스로틀링은 [API Gateway 실무 설계](/posts/aws-api-gateway-http-rest-authorizer-throttling-design/), 요청 한도의 애플리케이션 구현은 [API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/), JWT 검증은 [JWT 인증과 Refresh Token Rotation](/posts/jwt-refresh-token-design/), DNS 단계의 DDoS·헬스 체크는 [Route 53 실무 설계](/posts/aws-route53-dns-routing-health-checks-resolver-design/), 로그·지표·알람은 [CloudWatch 실무 설계](/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/), 오리진 VPC 격리는 [AWS VPC 네트워킹](/posts/aws-vpc-nat-gateway-privatelink-networking-design/), AI Security 역할의 최소 권한은 [AWS IAM 최소 권한 설계](/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)에서 이어집니다.
