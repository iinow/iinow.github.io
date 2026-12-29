---
layout: post
title: "AWS IAM 최소 권한과 교차 계정 보안 실무 설계 — 정책 평가 순서, SCP·RCP, Permission Boundary, STS·Outbound Federation까지"
summary: "AWS IAM 최소 권한은 정책 한 장으로 끝나지 않습니다. 정책 평가 순서와 SCP·RCP, Permission Boundary, STS AssumeRole, 새 Outbound Federation까지 교차 계정 보안 설계를 정리합니다."
image: /img/og/aws-iam-least-privilege-policy-evaluation-sts-design.png
image_alt: "AWS IAM 최소 권한과 교차 계정 보안 실무 설계 — 정책 평가 순서, SCP·RCP, Permission Boundary, STS·Outbound Federation까지"
category: 개발
lang: ko
ref: aws-iam-least-privilege-policy-evaluation-sts-design
---

<dl class="facts">
  <div><dt>AssumeRole 최대</dt><dd class="long">12<small>시간</small></dd></div>
  <div><dt>Role chaining</dt><dd class="long">1<small>시간</small></dd></div>
  <div><dt>Outbound JWT</dt><dd class="long">300<small>초</small></dd></div>
  <div><dt>체크리스트</dt><dd class="long">12<small>항목</small></dd></div>
</dl>

`AccessDenied`는 정책을 잘못 쓴 순간보다, 정책을 잘 썼다고 믿는 순간에 더 자주 나옵니다. 역할 하나에 `AdministratorAccess`를 붙여 두면 당장은 아무 문제가 없어 보이지만, 그 역할의 액세스 키나 세션 하나가 유출되는 순간 계정 전체가 함께 열립니다. 반대로 최소 권한을 너무 좁히면 배포 파이프라인이 멈추고, 며칠 안에 누군가가 다시 `*`를 붙입니다. 최소 권한은 "정책 한 장을 짧게 쓰는 일"이 아니라 **여러 겹의 정책이 어떻게 합쳐지고 어디서 거부되는지 이해하는 설계 작업**입니다.

최근 1년 사이 AWS IAM의 바깥 경계도 꽤 바뀌었습니다. 2025년 11월 19일에는 장기 액세스 키 없이 외부 서비스에 인증하는 **IAM outbound identity federation**(`sts:GetWebIdentityToken`)이 나왔고, 2026년 11월 9일에는 같은 토큰으로 상용·중국·GovCloud·유럽 주권 클라우드 파티션 사이를 오가는 교차 파티션 연동이 열렸습니다. 이 글은 2026년 12월 기준 공식 문서로 정책 평가 순서부터 SCP·RCP, Permission Boundary와 세션 정책, STS AssumeRole, Outbound Federation, IAM Access Analyzer까지 실무 순서대로 정리합니다.

1. 정책 평가 로직 — 정책 한 장이 아니라 겹으로 결정된다
2. AWS Organizations SCP와 RCP — 주체 상한과 리소스 상한
3. Permission Boundary와 Session Policy — 권한을 주지 않는 상한선
4. STS AssumeRole와 교차 계정 보안 — 만료, 체인, confused deputy
5. Outbound Identity Federation — 장기 액세스 키를 걷어내는 새 경로
6. IAM Access Analyzer, 점검 명령, 트러블슈팅, 체크리스트 12항목

## 1. 정책 평가 로직 — 정책 한 장이 아니라 겹으로 결정된다

### 1.1 평가 순서 일곱 단계

요청이 들어오면 AWS는 그 요청 컨텍스트에 적용되는 모든 정책을 한 번에 펼쳐 놓고, 정해진 순서로 확인합니다. 출발점은 **암묵적 거부(implicit deny)** 입니다. 루트 사용자를 제외하면 어떤 정책에도 Allow가 없으면 거부가 기본값이고, 어느 정책에서든 **명시적 거부(explicit deny)** 가 하나라도 걸리면 그 자리에서 최종 결정은 거부입니다. 이 순서를 외우는 것보다 중요한 것은 각 단계가 **권한을 주는지, 상한만 씌우는지**를 구분하는 일입니다.

| 순서 | 확인하는 정책 | 하는 일 | 통과하지 못하면 |
|---|---|---|---|
| 1 | 명시적 거부 | SCP·RCP·리소스 정책·ID 정책·경계·세션 정책의 모든 `Deny` 문 | 즉시 거부 |
| 2 | Organizations RCP | 리소스 소유 계정에 붙은 RCP의 `Allow`(기본 `RCPFullAWSAccess`) | 암묵적 거부 |
| 3 | Organizations SCP | 주체 계정에 붙은 SCP의 `Allow`(기본 `FullAWSAccess`) | 암묵적 거부 |
| 4 | 리소스 기반 정책 | 대상 리소스에 붙은 정책의 `Allow`. 같은 계정에서는 유형에 따라 단독 허용 가능 | 계속 진행 |
| 5 | 자격 증명 기반 정책 | 사용자·그룹·역할에 붙은 정책의 `Allow` | 암묵적 거부 |
| 6 | Permission Boundary | 엔티티에 붙은 상한 정책의 `Allow` | 암묵적 거부 |
| 7 | Session Policy | AssumeRole 등에 넘긴 세션 정책의 `Allow`(없으면 허용) | 암묵적 거부 |

```mermaid
flowchart TB
  A["요청"] --> B{"명시적 Deny?"}
  B -->|"있음"| D["거부"]
  B -->|"없음"| C{"RCP·SCP 허용?"}
  C -->|"아니오"| D
  C -->|"예"| E{"리소스 정책이<br/>세션 ARN 직접 허용?"}
  E -->|"예 (같은 계정)"| G["허용"]
  E -->|"아니오"| F{"ID 정책·Boundary·<br/>세션 정책 모두 허용?"}
  F -->|"예"| G
  F -->|"아니오"| D
```

SCP와 RCP는 권한을 주지 않는 **상한 정책**입니다. 그래서 SCP·RCP를 켜는 순간 `FullAWSAccess`와 `RCPFullAWSAccess`가 루트·OU·계정에 자동으로 붙어 기존 권한을 그대로 통과시키고, 관리자가 새 `Deny` 문을 덧붙이는 순간에만 동작이 달라집니다. 반대로 자격 증명 기반 정책과 리소스 기반 정책만이 **실제로 권한을 부여**합니다. "허용은 모든 관문을 통과해야 하고, 거부는 어느 한 곳에서도 이긴다"가 이 표 전체를 한 문장으로 줄인 것입니다. IAM 정책과 별개로 애플리케이션 안의 인가 모델은 [인가(Authorization) 실무 설계](/posts/authorization-rbac-abac-rebac-design/)에서 다루니, 두 층을 함께 설계할 때 같이 보면 좋습니다.

### 1.2 같은 계정은 합집합, 교차 계정은 양쪽 모두

같은 계정 안에서 SCP·RCP·경계·세션 정책이 없다면 권한은 **ID 정책과 리소스 정책의 합집합**입니다. 어느 한쪽에 Allow가 있으면 허용됩니다. 다만 예외가 두 가지 있습니다. **IAM 역할의 신뢰 정책과 KMS 키 정책**은 주체를 명시적으로 허용해야 하고, 일반적으로 호출자 쪽 ID 정책에도 해당 API 권한이 있어야 합니다. 서비스마다 요구가 조금 다르니 리소스 기반 정책을 설계할 때 그 서비스 문서를 확인해야 합니다.

교차 계정 요청은 평가가 두 번 일어납니다. 호출자 계정(신뢰하는 쪽)에서는 ID 정책과 그 상한 정책을, 리소스 계정(신뢰받는 쪽)에서는 리소스 정책과 RCP를 봅니다. **두 평가가 모두 Allow를 돌려줘야** 최종 허용입니다. 그래서 "버킷 정책에는 분명히 추가했는데 상대가 403을 받는다"는 상황의 절반은 호출자 계정의 ID 정책이 `s3:GetObject`를 허용하지 않아서 생깁니다.

| 구분 | 허용 조건 | 대표 예외·함정 |
|---|---|---|
| 같은 계정 | ID 정책 ∪ 리소스 정책 중 하나만 허용해도 허용 | 역할 신뢰 정책·KMS 키 정책은 명시적 Allow 필요 |
| 같은 계정 + 리소스 정책 | 세션 ARN·사용자 ARN을 직접 허용하면 ID 정책·경계·세션 정책의 암묵적 거부가 결과에 영향을 주지 않음 | 역할 ARN이나 와일드카드 `aws:PrincipalArn` 허용은 경계·세션 정책이 제한 |
| 교차 계정 | 호출자 계정과 리소스 계정 양쪽에서 각각 Allow | 각 계정의 SCP·RCP·경계·세션 정책도 따로 적용 |

아래 정책은 `AllowAllS3Read`로 버킷 전체 읽기를 허용하면서, 두 번째 문에서 MFA가 없는 요청의 `contracts/*` 접근만 명시적으로 거부합니다. Allow가 넓어도 Deny 하나가 이깁니다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowAllS3Read",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:ListBucket"],
      "Resource": ["arn:aws:s3:::example-data", "arn:aws:s3:::example-data/*"]
    },
    {
      "Sid": "DenyContractsWithoutMfa",
      "Effect": "Deny",
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::example-data/contracts/*",
      "Condition": {
        "BoolIfExists": { "aws:MultiFactorAuthPresent": "false" }
      }
    }
  ]
}
```

### 1.3 리소스 기반 정책의 ARN 한 글자 차이

같은 계정 안에서도 리소스 기반 정책의 `Principal`에 무엇을 적느냐가 Permission Boundary와 세션 정책을 통과시키느냐를 가릅니다. 역할을 사용해 API를 호출할 때 요청 주체는 역할 ARN(`arn:aws:iam::111122223333:role/AppReader`)이 아니라 **역할 세션 ARN**(`arn:aws:sts::111122223333:assumed-role/AppReader/release-1`)이라는 점이 출발점입니다.

- 리소스 기반 정책이 **역할 ARN**을 허용하면, Permission Boundary나 세션 정책의 암묵적 거부가 여전히 그 허용을 제한합니다. `Principal`에 역할 ARN을 적든, `aws:PrincipalArn` 조건 키로 역할 ARN을 가리키든 같습니다.
- 리소스 기반 정책이 **세션 ARN**을 직접 허용하면, 그 허용은 ID 정책·경계·세션 정책의 암묵적 거부에 영향을 받지 않고 최종 허용까지 갑니다. AWS STS 페더레이션 사용자 세션과 IAM 사용자 ARN도 같은 규칙입니다.
- 다만 `Principal`에 `*`를 두고 `aws:PrincipalArn`을 **와일드카드**로 매칭하면 경계·세션 정책이 그 허용을 제한하지 않습니다. 단, ID 정책에 명시적 `Deny`가 있으면 여전히 거부됩니다.

이 차이는 "경계를 붙였는데 왜 그대로 접근되나"라는 보안 리뷰 질문의 단골 원인입니다. 경계로 막아야 하는 리소스는 리소스 정책이 세션 ARN을 직접 가리키지 않게 하고, 가능하면 계정 전체가 아니라 역할 ARN과 조건 키로 좁혀야 합니다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowRoleArnBoundaryStillApplies",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/AppReader" },
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::example-data/*"
    }
  ]
}
```

위 정책의 `Principal`을 `arn:aws:sts::111122223333:assumed-role/AppReader/release-1`로 바꾸면 경계와 세션 정책이 무력화되므로, 계정 간 소유가 섞인 버킷일수록 이 한 줄을 특히 조심해야 합니다.

### 1.4 정책 크기와 쿼터 — 설계 한계로 먼저 알아 둘 값

정책을 잘게 쪼개는 설계는 크기 한도와 맞닥뜨립니다. 아래 값은 조정 요청이 가능한 쿼터와 불가능한 고정 한도가 섞여 있으니 구분해서 기억합니다.

| 항목 | 기본값 | 최대값 |
|---|---|---|
| 고객 관리형 정책 1개 크기 | 6,144자 | 조정 불가(공백 미포함) |
| 인라인 정책 합계(역할 / 사용자 / 그룹) | 10,240 / 2,048 / 5,120자 | 조정 불가 |
| 역할 신뢰 정책 길이 | 2,048자 | 8,192자 |
| 역할당 관리형 정책 수 | 20개 | 25개 |
| 사용자당 관리형 정책 수 | 10개 | 20개 |
| 관리형 정책 버전 수 | 5개 | 조정 불가 |
| 계정당 역할 수 | 1,000개 | 10,000개 |

특히 역할 신뢰 정책의 기본 2,048자는 계정 ARN을 서너십 개 나열하면 금방 찹니다. 그래서 계정 목록을 길게 쓰는 대신 `aws:PrincipalOrgID` 같은 조건 키로 조직 단위를 표현하는 편이 낫습니다.

### 1.5 평가를 손으로 확인하는 방법

`AccessDenied`가 났을 때 CloudTrail의 `errorMessage`에는 어느 단계에서 막혔는지가 영어 문장으로 적힙니다. 예를 들어 "because no identity-based policy allows the iam:CreateRole action"은 ID 정책에 Allow가 없다는 뜻이고, "with an explicit deny in a service control policy"는 SCP의 Deny, "explicit deny in a permissions boundary"는 경계, "explicit deny in a session policy"는 세션 정책이 원인입니다. 교차 계정이면 "because no resource-based policy allows the ..."도 자주 보입니다. 이 문장만 읽어도 원인을 절반은 좁힐 수 있습니다.

```bash
# 특정 역할이 특정 리소스에 대해 이 동작을 할 수 있는지 시뮬레이션
aws iam simulate-principal-policy \
  --policy-source-arn arn:aws:iam::111122223333:role/AppReader \
  --action-names s3:GetObject \
  --resource-arns arn:aws:s3:::example-data/report.csv \
  --context-entries ContextKeyName=aws:MultiFactorAuthPresent,ContextKeyValues=true,ContextKeyType=boolean

# STS가 돌려준 인코딩된 AuthorizationError 메시지 해독
aws sts decode-authorization-message --encoded-message "<EncodedMessage>"
```

정책 시뮬레이터는 ID 정책, 경계, 세션 정책, 사용자가 넘긴 리소스 정책, 그리고 **SCP**까지 평가합니다. 다만 **RCP는 아직 지원하지 않고**, VPC 엔드포인트 정책·역할 체인·한 리소스에 붙은 여러 리소스 정책 같은 고급 구성에서는 실제 동작과 달라질 수 있습니다. 시뮬레이터 결과가 실제와 다른 경우의 대표적인 예가 RCP와 역할 체인입니다.

## 2. AWS Organizations SCP와 RCP — 주체 상한과 리소스 상한

### 2.1 SCP 기본 동작

SCP는 멤버 계정의 IAM 사용자와 역할, 즉 **주체**에 최대 권한 상한을 씌우는 Organizations 정책입니다. SCP 자체는 어떤 권한도 부여하지 않습니다. 알아 둘 규칙은 다음 다섯 가지입니다.

- SCP를 켜면 `FullAWSAccess` 관리형 정책이 루트·OU·계정에 자동 부착됩니다. 허용은 루트부터 OU를 거쳐 계정까지 **모든 경로에서 명시적 Allow**가 있어야 하고, 거부는 경로 위 **어느 한 수준에서든 Deny** 하나면 됩니다.
- `FullAWSAccess`를 지우고 다른 정책으로 바꾸지 않으면 그 아래 계정의 모든 요청이 실패합니다.
- SCP는 **관리 계정**의 사용자·역할에는 적용되지 않습니다. 위임된 관리자로 지정된 멤버 계정에는 적용되니, 관리 계정에 워크로드 리소스를 두지 않는 것이 중요한 이유가 여기 있습니다.
- **서비스 연결 역할(service-linked role)** 은 SCP의 영향을 받지 않습니다.
- SCP는 리소스 기반 정책 자체를 직접 제한하지 않습니다. 조직 밖 계정 주체가 내 리소스에 들어오는 길은 SCP가 아니라 RCP가 다룹니다.

### 2.2 RCP — 2024년 11월 13일 GA, 거부 전용

RCP(Resource Control Policy)는 2024년 11월 13일 출시된 Organizations 정책으로, 멤버 계정의 **리소스**에 최대 권한 상한을 씌웁니다. 출시 당시 지원 서비스는 S3, STS, KMS, SQS, Secrets Manager 5종이었고, 이후 ECR·OpenSearch Serverless·CloudWatch Logs·Cognito와 2026년 2월 12일 추가된 DynamoDB 등을 포함해 2026년 12월 문서 목록에는 80개가 넘는 서비스 접두사가 올라 있습니다. Lambda·RDS·API Gateway처럼 아직 RCP가 지원되지 않는 서비스도 있으므로 데이터 경계를 설계할 때는 지원 여부부터 확인해야 합니다.

- RCP는 요청 주체가 조직 안이든 밖이든, 루트 사용자든 상관없이 **리소스를 기준으로** 평가됩니다. 서비스 연결 역할의 호출과 관리 계정의 리소스에는 적용되지 않습니다.
- 사용자가 만든 RCP의 `Effect`는 `Deny`만 가능하고, `Allow`가 허용되는 정책은 자동 부착되어 분리할 수 없는 `RCPFullAWSAccess`뿐입니다.
- RCP의 `Principal`에는 `*`만 쓸 수 있고, 주체는 조건 키로 좁힙니다.
- 쿼터는 RCP당 5,120자, 루트·OU·계정당 최대 5개 부착, 조직당 최대 1,000개 생성입니다.

| 항목 | SCP | RCP |
|---|---|---|
| 대상 | 주체(IAM 사용자·역할) | 리소스 |
| 붙는 곳 | 루트·OU·계정 | 루트·OU·계정 |
| 기본 정책 | `FullAWSAccess` | `RCPFullAWSAccess` |
| Allow 문 | 허용 목록 패턴으로 쓸 수 있음 | `RCPFullAWSAccess` 외에는 불가(Deny 전용) |
| 관리 계정 | 주체에 영향 없음 | 관리 계정의 리소스에 영향 없음 |
| 서비스 연결 역할 | 예외 | 예외 |
| 서비스 범위 | 모든 AWS 서비스 | RCP 지원 서비스만 |

### 2.3 데이터 경계를 조건 키로 만든다

SCP와 RCP의 진짜 값은 전역 조건 키와 만났을 때 나옵니다. "조직 밖 주체는 내 리소스에 못 들어온다"(신원 경계)와 "내 주체는 조직 밖 리소스에 못 나간다"(리소스 경계), "예상한 네트워크에서만 오간다"(네트워크 경계)를 정책 한두 장으로 표현할 수 있습니다.

| 경계(정책) | 목표 | 주로 쓰는 조건 키 |
|---|---|---|
| 신원 경계 · RCP | 조직 밖 주체의 내 리소스 접근 차단 | `aws:PrincipalOrgID`, `aws:PrincipalOrgPaths`, `aws:PrincipalAccount`, `aws:SourceAccount`, `aws:SourceOrgID` |
| 리소스 경계 · SCP | 내 주체의 조직 밖 리소스 접근 차단 | `aws:ResourceOrgID`, `aws:ResourceOrgPaths`, `aws:ResourceAccount` |
| 네트워크 경계 · SCP·RCP | 예상 네트워크에서만 요청 허용 | `aws:SourceIp`, `aws:SourceVpc`, `aws:SourceVpce`, `aws:ViaAWSService` |

아래 RCP는 조직 ID가 없는 주체의 S3 접근을 거부합니다. `aws:PrincipalIsAWSService`가 `false`일 때만 거부하도록 해 AWS 서비스 주체(예: CloudTrail이 버킷에 로그를 쓰는 호출)는 통과시킵니다. 이 예외를 빠뜨리면 조직 전체에 RCP를 붙인 날 로그 전송이 조용히 멈출 수 있습니다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyNonOrgPrincipalsToS3",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "s3:*",
      "Resource": "*",
      "Condition": {
        "StringNotEquals": { "aws:PrincipalOrgID": "o-abc1234567" },
        "Bool": { "aws:PrincipalIsAWSService": "false" }
      }
    }
  ]
}
```

반대 방향은 SCP로 막습니다. 아래 문은 주체가 조직 밖 계정의 S3·DynamoDB·SQS 리소스에 접근하는 것을 거부합니다. `${aws:PrincipalOrgID}`처럼 정책 변수로 요청 주체의 조직 ID를 그대로 비교하면 조직 ID를 한 곳에서만 관리할 수 있습니다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyResourcesOutsideOrg",
      "Effect": "Deny",
      "Action": ["s3:*", "dynamodb:*", "sqs:*"],
      "Resource": "*",
      "Condition": {
        "StringNotEquals": { "aws:ResourceOrgID": "${aws:PrincipalOrgID}" }
      }
    }
  ]
}
```

```mermaid
flowchart TB
  A["요청: 계정 A →<br/>계정 B 리소스"] --> B{"명시적 Deny?"}
  B -->|"있음"| X["거부"]
  B -->|"없음"| C{"B의 RCP가 허용?"}
  C -->|"아니오"| X
  C -->|"예"| D{"A의 SCP가 허용?"}
  D -->|"아니오"| X
  D -->|"예"| E{"B 리소스 정책 허용?"}
  E -->|"아니오"| X
  E -->|"예"| F{"A 호출자 ID 정책 허용?"}
  F -->|"아니오"| X
  F -->|"예"| G["허용"]
```

### 2.4 RCP·SCP를 안전하게 켜는 순서

1. Organizations가 "모든 기능(All features)" 모드여야 SCP·RCP를 켤 수 있습니다.
2. `RCPFullAWSAccess`와 `FullAWSAccess`는 유지하고, 새 `Deny` 정책을 따로 만들어 **테스트 OU 또는 테스트 계정**에 먼저 붙입니다.
3. 조직 전체에 붙이기 전에 CloudTrail에서 거부 이벤트와 서비스 통합(CloudTrail 로그 전송, EventBridge, Config 등)의 실패를 확인합니다.
4. 허용 목록을 만들고 싶다면 RCP는 `Deny` + `StringNotLike`로, SCP는 `FullAWSAccess`를 허용 목록 정책으로 교체하는 방식으로 표현합니다.
5. 관리 계정과 서비스가 쓰는 위임 계정은 SCP·RCP 바깥이라는 점을 전제로 권한을 따로 점검합니다.

## 3. Permission Boundary와 Session Policy — 권한을 주지 않는 상한선

### 3.1 Permission Boundary

Permission Boundary는 IAM 사용자나 역할 **하나에 하나만** 붙일 수 있는 고객 관리형 정책입니다. ID 정책과의 **교집합**으로 동작하며, 권한을 더하지는 않고 "여기까지"만 정합니다. 경계 자체도 관리형 정책이므로 6,144자 한도 안에 들어야 합니다. 리소스 기반 정책과의 관계는 1.3절에서 본 그대로입니다. 역할 ARN을 허용한 리소스 정책은 경계가 제한하고, 세션 ARN을 직접 허용한 리소스 정책은 경계가 제한하지 못합니다. 어느 경우든 경계의 명시적 `Deny`는 유효합니다.

### 3.2 위임 셀프서비스 역할 생성 — `iam:PermissionsBoundary`

개발팀이나 CI 파이프라인에 역할 생성 권한을 주면, 그들이 만든 역할에 `AdministratorAccess`를 붙이는 일이 반드시 생깁니다. 이때 `iam:PermissionsBoundary` 조건 키로 "이 경계를 붙인 요청만 허용"하게 만들면, 생성 권한을 넘기면서도 최대 권한을 고정할 수 있습니다. 역할 이름을 `/app/` 같은 전용 경로로 묶고, 경계를 떼어내는 `DeleteRolePermissionsBoundary`·`PutRolePermissionsBoundary`는 조건 밖이면 거부하도록 함께 둡니다. `iam:PassRole`에는 `iam:PassedToService`로 역할을 넘길 수 있는 AWS 서비스를 제한합니다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "CreateRoleOnlyWithBoundary",
      "Effect": "Allow",
      "Action": [
        "iam:CreateRole",
        "iam:AttachRolePolicy",
        "iam:DetachRolePolicy",
        "iam:PutRolePolicy",
        "iam:DeleteRolePolicy"
      ],
      "Resource": "arn:aws:iam::111122223333:role/app/*",
      "Condition": {
        "StringEquals": {
          "iam:PermissionsBoundary": "arn:aws:iam::111122223333:policy/AppDeveloperBoundary"
        }
      }
    },
    {
      "Sid": "DenyBoundaryChange",
      "Effect": "Deny",
      "Action": [
        "iam:DeleteRolePermissionsBoundary",
        "iam:PutRolePermissionsBoundary"
      ],
      "Resource": "arn:aws:iam::111122223333:role/app/*",
      "Condition": {
        "StringNotEquals": {
          "iam:PermissionsBoundary": "arn:aws:iam::111122223333:policy/AppDeveloperBoundary"
        }
      }
    },
    {
      "Sid": "PassRoleOnlyToApprovedServices",
      "Effect": "Allow",
      "Action": "iam:PassRole",
      "Resource": "arn:aws:iam::111122223333:role/app/*",
      "Condition": {
        "StringEquals": {
          "iam:PassedToService": [
            "lambda.amazonaws.com",
            "ecs-tasks.amazonaws.com"
          ]
        }
      }
    }
  ]
}
```

```bash
aws iam create-role \
  --role-name app-payment-worker \
  --path /app/ \
  --assume-role-policy-document file://trust-lambda.json \
  --permissions-boundary arn:aws:iam::111122223333:policy/AppDeveloperBoundary
```

이 패턴의 장점은 역할을 만드는 사람이 아니라 **경계 정책을 관리하는 사람**이 최대 권한을 쥔다는 점입니다. 새 역할에 넓은 정책을 붙여도 경계 밖 동작은 `AccessDenied`로 끝납니다.

### 3.3 Session Policy

세션 정책은 `AssumeRole` 같은 자격 증명 발급 API를 호출할 때 `Policy`(인라인 JSON) 또는 `PolicyArns`(관리형 정책 ARN, 최대 10개)로 넘기는 정책입니다. 결과 세션의 권한은 역할의 ID 정책과 세션 정책의 **교집합**이고, 세션 정책으로 권한을 더할 수는 없습니다. 인라인과 관리형을 합친 평문이 2,048자를 넘을 수 없고, 세션 정책을 넘기지 않으면 "전부 허용" 기본 세션 정책이 적용되어 역할의 ID 정책이 그대로 나옵니다.

세션 정책은 긴 수명 공용 역할에서 작업 단위로 권한을 좁힐 때 유용합니다. 예를 들어 배포 역할이 평소에는 넓게 유지되더라도, 특정 릴리스 작업은 30분짜리 세션에 `s3:PutObject` 한 동작만 허용하는 세션 정책으로 발급받아 실행합니다.

```bash
aws sts assume-role \
  --role-arn arn:aws:iam::111122223333:role/DeployRole \
  --role-session-name release-20261229 \
  --duration-seconds 1800 \
  --policy '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Action":["s3:PutObject"],"Resource":"arn:aws:s3:::artifacts/releases/*"}]}'
```

### 3.4 세 가지 상한 비교

| 항목 | Permission Boundary | Session Policy | SCP |
|---|---|---|---|
| 붙는 곳 | IAM 사용자·역할(엔티티당 1개) | AssumeRole 등으로 발급한 세션 | Organizations 루트·OU·계정 |
| 누가 정하나 | 계정 관리자·IAM 위임자 | 자격 증명을 요청하는 주체 | Organizations 관리자 |
| 크기·개수 | 관리형 정책 6,144자 | 인라인+관리형 합계 2,048자, 관리형 최대 10개 | 정책당 5,120자, 수준별 최대 5개 |
| 권한 부여 | 불가(상한만) | 불가(상한만) | 불가(상한만) |
| 리소스 정책 직접 허용 | 세션·사용자 ARN 직접 허용은 제한 못 함, 역할 ARN 허용은 제한 | 같음 | 리소스 정책을 직접 제한하지 않음 |

## 4. STS AssumeRole와 교차 계정 보안

### 4.1 자격 증명 발급 API와 만료 한도

STS에는 목적이 다른 자격 증명 발급 API가 일곱 가지 있습니다. 최소 권한을 설계할 때 먼저 볼 것은 "누가 호출하고, 최대 얼마나 오래 살 수 있는가"입니다.

| API | 호출 주체 | DurationSeconds 범위(기본값) |
|---|---|---|
| `AssumeRole` | IAM 사용자·역할·페더레이션 세션 | 900–43,200초(역할 `MaxSessionDuration` 이하), 기본 3,600초 |
| `AssumeRoleWithSAML` | SAML 자격 증명 공급자 | 900–43,200초, 기본 3,600초 |
| `AssumeRoleWithWebIdentity` | OIDC 자격 증명 공급자 | 900–43,200초, 기본 3,600초 |
| `GetFederationToken` | IAM 사용자(장기 키) | 900–129,600초(루트는 최대 3,600초), 기본 43,200초 |
| `GetSessionToken` | IAM 사용자(장기 키) | 900–129,600초(루트는 최대 3,600초), 기본 43,200초 |
| `CreateSession`(IAM Roles Anywhere) | X.509 인증서 워크로드 | 900–43,200초, 기본 3,600초 |
| `GetWebIdentityToken`(Outbound) | IAM 주체 | 60–3,600초, 기본 300초 |

역할의 `MaxSessionDuration`은 1시간부터 12시간까지 설정할 수 있고 기본은 1시간입니다. 요청한 `DurationSeconds`가 이 값보다 크면 `AssumeRole`은 실패합니다.

### 4.2 역할 체인(Role Chaining)의 1시간 벽

이미 역할 A로 받은 세션 자격 증명으로 역할 B를 다시 `AssumeRole`하면 **역할 체인**입니다. 문서와 API 어디에나 `DurationSeconds` 최대값이 43,200초로 적혀 있지만, 체인에서는 **요청 값이 3,600초를 넘으면 실패**합니다. 역할의 `MaxSessionDuration`을 12시간으로 올려 두어도 체인 세션은 최대 1시간입니다. 멀티 계정 구조에서 역할을 두세 단계로 엮은 설계가 1시간 뒤 조용히 끊기는 전형적인 이유입니다.

해결책은 세 가지입니다. 신뢰 관계를 계정 간에 한 번만 두어 체인 깊이를 줄이거나, 체인 중간에서 세션을 갱신하는 로직을 넣거나, AWS 밖 워크로드라면 IAM Roles Anywhere처럼 체인 대신 다른 신뢰 경로를 씁니다. 체인을 넘어 세션 태그를 전파하려면 `transitive` 태그여야 하고, `aws:SourceIdentity`는 체인을 넘어 전파되므로 CloudTrail에서 원 요청자를 추적하는 데 쓸 수 있습니다.

### 4.3 신뢰 정책과 confused deputy 방어

역할 신뢰 정책은 "누가 이 역할을 맡을 수 있는가"를 정하는 리소스 기반 정책입니다. 교차 계정 역할을 만들 때는 다음 방어를 조합합니다.

- **서드파티 SaaS(교차 계정)에는 `sts:ExternalId`**: 서드파티가 고객마다 고유한 ExternalId를 발급하고, 신뢰 정책은 `StringEquals`로 그 값을 요구합니다. AWS는 ExternalId를 비밀로 취급하지 않는다고 명시하니, 계정 ID와 함께 조건으로 쓰고 ExternalId 없이 `AssumeRole`이 되는지 먼저 검증합니다.
- **AWS 서비스 주체에는 `aws:SourceAccount`와 `aws:SourceArn`**: 서비스가 여러 고객 대신 내 리소스에 접근할 때, 대상 계정과 리소스 ARN을 조건으로 고정합니다. 조직 단위라면 `aws:SourceOrgID`, `aws:SourceOrgPaths`도 쓸 수 있습니다.
- **조직 내 교차 계정에는 `aws:PrincipalOrgID`·`aws:PrincipalAccount`**: 계정 ID를 길게 나열하는 대신 조직 경계로 좁힙니다.
- **`Principal`에 계정 루트(`arn:aws:iam::222233334444:root`)를 적어도 그 계정의 모든 주체가 자동으로 맡는 것은 아닙니다.** 교차 계정에서는 호출자 계정의 ID 정책이 `sts:AssumeRole`을 허용해야 합니다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "ThirdPartyWithExternalId",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::222233334444:root" },
      "Action": "sts:AssumeRole",
      "Condition": {
        "StringEquals": { "sts:ExternalId": "a1b2c3d4-5e6f-7a8b-9c0d-1e2f3a4b5c6d" }
      }
    },
    {
      "Sid": "ServicePrincipalScopedToAccount",
      "Effect": "Allow",
      "Principal": { "Service": "lambda.amazonaws.com" },
      "Action": "sts:AssumeRole",
      "Condition": {
        "StringEquals": { "aws:SourceAccount": "111122223333" },
        "ArnLike": { "aws:SourceArn": "arn:aws:lambda:ap-northeast-2:111122223333:function:reports-*" }
      }
    }
  ]
}
```

```mermaid
sequenceDiagram
  participant W as 워크로드 계정 A
  participant STS as AWS STS
  participant B as 역할 계정 B
  W->>STS: AssumeRole(RoleArn, ExternalId, 3600)
  STS->>STS: 신뢰 정책과 ExternalId 확인
  STS-->>W: 임시 자격 증명
  W->>B: 리소스 API 호출
  B-->>W: 교차 계정 평가 후 응답
  W->>STS: 체인 AssumeRole(7200 요청)
  STS-->>W: 거부 — 체인 최대 3600초
```

### 4.4 IAM Roles Anywhere — 외부 워크로드에 X.509로 임시 자격 증명

온프레미스 서버, 다른 클라우드, 자체 CI 러너처럼 AWS 밖에서 도는 워크로드는 IAM 사용자 액세스 키를 넣기 쉬운 자리입니다. IAM Roles Anywhere는 이 워크로드가 **X.509 인증서**로 `CreateSession`을 호출해 STS 임시 자격 증명을 받게 합니다. 신뢰 앵커(AWS Private CA 또는 외부 CA), 역할과 세션 정책을 묶는 프로파일, 인증서 폐기 목록(CRL)으로 구성하고, 신뢰 정책의 `Principal`에는 `rolesanywhere.amazonaws.com` 서비스 주체를 두고 `aws:SourceArn`·`aws:SourceAccount`로 특정 신뢰 앵커·프로파일만 맡을 수 있게 좁힙니다.

```bash
aws rolesanywhere create-session \
  --profile-arn arn:aws:rolesanywhere:ap-northeast-2:111122223333:profile/1b2c3d4e-5f60-7a8b-9c0d-1e2f3a4b5c6d \
  --role-arn arn:aws:iam::111122223333:role/OnPremWorkerReadOnly \
  --trust-anchor-arn arn:aws:rolesanywhere:ap-northeast-2:111122223333:trust-anchor/1b2c3d4e-5f60-7a8b-9c0d-1e2f3a4b5c6d \
  --role-session-name onprem-batch-01 \
  --duration-seconds 7200
```

세션 수명은 `CreateSession`의 `durationSeconds`와 프로파일에 설정한 `profileDurationSeconds` 중 **작은 값**(`min(profileDurationSeconds, createSessionDurationSeconds)`)으로 정해지고, 요청에 `durationSeconds`를 빼면 프로파일 값이 그대로 쓰입니다. 범위는 900–43,200초(2024년 3월 25일부터 최대 12시간)이고 기본은 3,600초이며, 계산된 값이 역할의 `MaxSessionDuration`을 넘으면 오류가 납니다. 실무에서는 온프레미스 서버나 컨테이너에 Roles Anywhere credential helper나 AWS SDK 플러그인을 붙여 씁니다.

### 4.5 교차 계정 접근의 함정 네 가지

- **KMS 키 정책은 예외입니다.** 같은 계정에서는 키 정책이나 ID 정책 어느 한쪽에 `kms:*`가 있으면 통과할 수 있지만, 교차 계정에서는 키 정책이 상대 계정 주체를 명시적으로 허용해야 하고, 호출자 계정의 ID 정책에도 `kms:Decrypt` 같은 해당 동작이 있어야 합니다. 봉투 암호화와 키 정책 설계는 [데이터 암호화와 비밀번호 해싱 실무 설계](/posts/data-encryption-argon2id-kms-envelope-design/)에서 더 자세히 다뤘습니다.
- **엔드포인트 정책이 중간에 있습니다.** S3·DynamoDB·KMS 같은 서비스에 VPC 엔드포인트로 접근한다면 엔드포인트 정책도 허용해야 합니다. 엔드포인트 경로와 비용 설계는 [AWS VPC 네트워킹과 비용 최적화 실무 설계](/posts/aws-vpc-nat-gateway-privatelink-networking-design/)를 참고합니다.
- **STS 엔드포인트 리전**: AWS 계정은 기본으로 일부 리전의 STS 엔드포인트만 활성화되어 있습니다. 리전별 STS 엔드포인트를 쓰려면 계정 설정에서 활성화해야 하며, `GetWebIdentityToken`은 아예 글로벌 STS 엔드포인트에서 호출할 수 없습니다.
- **CI에서 OIDC로 역할을 맡는 경우**: GitHub Actions처럼 OIDC 공급자를 쓰는 워크로드는 `AssumeRoleWithWebIdentity`의 신뢰 정책에 `aud`·`sub` 조건을 거는 것이 기본입니다. [GitHub Actions CI/CD 실무 설계](/posts/github-actions-cicd-security-optimization/)와 [OAuth 2.0과 OIDC 실무 설계](/posts/oauth2-oidc-pkce-bff-design/)에서 신뢰 조건 설계를 이어서 볼 수 있습니다.

## 5. Outbound Identity Federation — 장기 액세스 키를 걷어내는 새 경로

### 5.1 `sts:GetWebIdentityToken` 한 번으로 외부 SaaS 인증

지금까지 외부 SaaS(관측성 플랫폼, 다른 클라우드 스토리지 등)에 AWS 워크로드의 신원을 알리려면 API 키나 장기 액세스 키를 애플리케이션 환경 변수에 넣어야 했습니다. 2025년 11월 19일 출시된 **IAM outbound identity federation**은 AWS STS가 서명한 단기 JWT를 발급해 이 문제를 없앱니다. Lambda 함수나 ECS 태스크는 자기 역할 자격 증명으로 `sts:GetWebIdentityToken`을 호출하고, 외부 서비스는 토큰의 `iss`(계정 고유 issuer URL, 예: `https://abc123-def456.tokens.sts.global.api.aws`) 아래 `/.well-known/openid-configuration`과 `/.well-known/jwks.json`에서 공개 키를 받아 서명을 검증합니다.

기능은 계정 단위로 먼저 켭니다. 콘솔의 IAM → 계정 설정 또는 `aws iam enable-outbound-web-identity-federation`을 쓰고, `aws iam get-outbound-web-identity-federation-info`로 issuer URL과 활성 상태를 확인합니다. 주요 요청 파라미터와 제약은 다음과 같습니다.

| 항목 | 내용 |
|---|---|
| `Audience`(필수) | 수신 서비스 식별자, 1~10개. 토큰 `aud` 클레임에 들어감 |
| `SigningAlgorithm`(필수) | `ES384`(권장) 또는 `RS256` |
| `DurationSeconds` | 60~3,600초, 기본 300초. 호출 세션의 남은 수명을 넘길 수 없음 |
| `Tags`(선택) | 최대 50개. `request_tags` 커스텀 클레임으로 들어감 |
| `SubjectMode` | 기본 `AWSIdentity`(sub는 호출 주체 ARN), `OriginIdentity`는 TIP 컨텍스트가 있는 세션에서만 |
| `Scope` | `OriginIdentity`이고 audience가 정확히 하나일 때만 가능 |
| `TokenType` | 기본 `AWSIdentity`, `JWT_SVID`는 에이전트·워크로드 아이덴티티 프리뷰 기능 |

```bash
TOKEN=$(aws sts get-web-identity-token \
  --region us-east-1 \
  --endpoint-url https://sts.us-east-1.amazonaws.com \
  --audience "https://api.example.com" \
  --signing-algorithm ES384 \
  --duration-seconds 300 \
  --tags Key=team,Value=platform Key=environment,Value=prod \
  --query WebIdentityToken --output text)
```

토큰에는 표준 OIDC 클레임(`iss`, `aud`, `sub`, `iat`, `exp`, `jti`)과 `https://sts.amazonaws.com/` 네임스페이스 아래 `aws_account`, `source_region`, `org_id`, `ou_path`, `principal_tags`, `request_tags`, `principal_id` 같은 클레임이 들어갑니다. 외부 서비스는 `sub`이 기대한 역할 ARN인지, `aud`가 자기 것인지, `org_id`가 조직과 맞는지로 권한을 정할 수 있습니다.

권한은 IAM 정책으로 고정합니다. audience 누락을 막으려면 `ForAllValues:StringEquals`에 `Null: false`를 함께 넣는 것이 공식 문서의 권장 패턴입니다. `Scope`를 쓰면 `sts:GetWebIdentityToken`과 별도로 `sts:SetWebIdentityTokenScope`가 추가로 필요하고, 태그를 넣으면 `sts:TagGetWebIdentityToken`이 추가로 필요합니다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowScopedOutboundJwt",
      "Effect": "Allow",
      "Action": ["sts:GetWebIdentityToken", "sts:TagGetWebIdentityToken"],
      "Resource": "*",
      "Condition": {
        "ForAllValues:StringEquals": {
          "sts:IdentityTokenAudience": ["https://api.example.com"]
        },
        "Null": { "sts:IdentityTokenAudience": "false" },
        "NumericLessThanEquals": { "sts:DurationSeconds": 300 },
        "StringEquals": { "sts:SigningAlgorithm": "ES384" }
      }
    }
  ]
}
```

| 조건 키·액션 | 용도 |
|---|---|
| `sts:IdentityTokenAudience` | 허용할 audience 목록 제한 |
| `sts:DurationSeconds` | 최대 토큰 수명 제한(`NumericLessThanEquals`) |
| `sts:SigningAlgorithm` | `ES384`·`RS256` 중 허용 알고리즘 고정 |
| `sts:SubjectMode`·`sts:TokenType` | `AWSIdentity`·`OriginIdentity`·`JWT_SVID` 선택 제한 |
| `sts:IdentityTokenScope` | Scope 값 제한(다중값, `ForAllValues:StringEquals`) |
| `sts:TagGetWebIdentityToken`·`sts:SetWebIdentityTokenScope` | 태그·Scope가 포함된 요청에 필요한 추가 권한 |

운영에서 자주 걸리는 것들도 정리해 둡니다. 기능이 꺼져 있으면 `OutboundWebIdentityFederationDisabled`(403)가, 토큰 수명이 남은 세션보다 길면 `SessionDurationEscalationException`(403)이, 태그가 많아 페이로드가 커지면 `JWTPayloadSizeExceeded`(400)가 납니다. 서명 키는 계정마다 다르고 자동으로 회전합니다. 새 키의 공개 키가 먼저 JWKS에 게시된 뒤 서명에 쓰이고 이전 키도 기존 토큰이 만료될 때까지 남으므로, 외부 서비스는 `kid`를 모르는 토큰을 만나면 JWKS를 다시 받아야 합니다. 기능을 껐다가 다시 켜면 계정에 새 키가 발급되어 외부 서비스의 캐시가 만료되기까지 몇 시간 검증이 실패할 수 있습니다.

### 5.2 교차 파티션 연동 — 2026년 11월 9일 확장

AWS 파티션(상용 `aws`, 중국 `aws-cn`, GovCloud `aws-us-gov`, 유럽 주권 `aws-eusc`)은 IAM 인스턴스까지 분리된 경계라, 다른 파티션의 역할을 `AssumeRole`로 맡거나 리소스 정책에 상대 파티션 주체를 적는 것이 원래 불가능했습니다. 2026년 11월 9일부터는 outbound federation 토큰을 이용해 이 벽을 넘습니다. 원본 파티션에서 `GetWebIdentityToken`으로 JWT를 받고, 대상 파티션의 STS에 `AssumeRoleWithWebIdentity`로 넘겨 임시 자격 증명을 받습니다.

- 대상 역할은 **반드시 다른 파티션**에 있어야 합니다. 같은 파티션이면 기존 `AssumeRole`을 씁니다. 토큰의 audience는 **정확히 하나**여야 합니다.
- 대상 계정에는 원본 계정 issuer URL로 OIDC 자격 증명 공급자를 만들고, 공급자의 클라이언트 ID 목록에 그 audience를 넣어야 합니다.
- 신뢰 정책은 `Principal.Federated`에 공급자 ARN(`arn:aws-cn:iam::111122223333:oidc-provider/<issuer-host>`)을 두고 `issuer-host:sub`, `issuer-host:aud`, `issuer-host:source_region`, `issuer-host:org_id` 조건으로 좁힙니다. EC2 인스턴스나 Lambda로 범위를 좁히려면 `issuer-host:ec2_source_instance_arn`, `issuer-host:lambda_source_function_arn`을 씁니다.
- 통제 키는 `aws:FederatedProvider`(공급자·파티션)와 `aws:CrossPartitionSourceRegion`(토큰이 발급된 원본 리전)입니다. RCP·SCP에서 명시적 `Deny`로 허용 목록을 표현하고, 정책이 전파되면 이미 발급된 세션의 다음 API 호출부터 막힙니다.
- `aws:CrossPartitionSourceRegion`은 체인 세션에 전이되지 않고 신뢰 정책 평가 시점에는 없으므로, 신뢰 정책에서는 `issuer-host:source_region` 조건을 씁니다.

| 파티션 | issuer host 접미사 |
|---|---|
| `aws` | `tokens.sts.global.api.aws` |
| `aws-us-gov` | `tokens.sts.us-gov.api.aws` |
| `aws-cn` | `tokens.sts.global.api.amazonwebservices.com.cn` |
| `aws-eusc` | `tokens.sts.global.api.amazonwebservices.eu` |

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Principal": {
        "Federated": "arn:aws-cn:iam::111122223333:oidc-provider/a1d2b0fd-1177-4468-9351-2fEXAMPLE723.tokens.sts.global.api.aws"
      },
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Condition": {
        "StringEquals": {
          "a1d2b0fd-1177-4468-9351-2fEXAMPLE723.tokens.sts.global.api.aws:sub": "arn:aws:iam::123456789012:role/SourceWorkloadRole",
          "a1d2b0fd-1177-4468-9351-2fEXAMPLE723.tokens.sts.global.api.aws:aud": "your-audience",
          "a1d2b0fd-1177-4468-9351-2fEXAMPLE723.tokens.sts.global.api.aws:source_region": "us-east-1"
        }
      }
    }
  ]
}
```

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "EnforceSourcePartitionAllowlist",
      "Effect": "Deny",
      "Principal": "*",
      "Action": "sts:AssumeRoleWithWebIdentity",
      "Resource": "*",
      "Condition": {
        "StringLike": {
          "aws:FederatedProvider": "arn:*:iam::*:oidc-provider/*.tokens.sts.*"
        },
        "StringNotLike": {
          "aws:FederatedProvider": "arn:*:iam::*:oidc-provider/*.tokens.sts.global.api.aws"
        }
      }
    }
  ]
}
```

```bash
# 원본 파티션(aws)에서 토큰 발급
TOKEN=$(aws sts get-web-identity-token --region us-east-1 \
  --endpoint-url https://sts.us-east-1.amazonaws.com \
  --audience "your-audience" --signing-algorithm ES384 --duration-seconds 300 \
  --query WebIdentityToken --output text)

# 대상 파티션(aws-cn)에서 임시 자격 증명으로 교환
aws sts assume-role-with-web-identity --region cn-north-1 --no-sign-request \
  --role-arn arn:aws-cn:iam::111122223333:role/DestinationWorkloadRole \
  --role-session-name cross-partition-session \
  --web-identity-token "$TOKEN"
```

```mermaid
sequenceDiagram
  participant W as 워크로드 aws 파티션
  participant S1 as STS 원본 파티션
  participant S2 as STS 대상 파티션
  participant R as 리소스 aws-cn 계정
  W->>S1: GetWebIdentityToken(aud, ES384, 300초)
  S1-->>W: 서명된 JWT
  W->>S2: AssumeRoleWithWebIdentity(JWT, RoleArn)
  S2->>S2: JWKS 조회·서명 검증·신뢰 정책 평가
  S2-->>W: 임시 자격 증명
  W->>R: 대상 파티션 API 호출
  R-->>W: 응답
```

### 5.3 무엇을 언제 쓰나

아래 표의 방식은 모두 장기 액세스 키 없이 단기 자격 증명만 씁니다. 예외는 `GetFederationToken`으로, IAM 사용자의 장기 키로 호출해야 합니다.

| 상황 | 방법 | 최대 수명 |
|---|---|---|
| 같은 파티션 교차 계정 | `AssumeRole`(+ExternalId·조건 키) | 역할 설정에 따라 최대 12시간(체인 1시간) |
| AWS 밖 워크로드(온프레미스·타 클라우드) | IAM Roles Anywhere(X.509) | 12시간 |
| GitHub Actions·EKS 등 OIDC IdP | `AssumeRoleWithWebIdentity` | 12시간 |
| 외부 SaaS·서드파티 인증 | Outbound Federation(`GetWebIdentityToken`) | 1시간(기본 5분) |
| 다른 AWS 파티션 | Outbound Federation + `AssumeRoleWithWebIdentity` | 대상 역할 `MaxSessionDuration` |
| 사내 프록시가 대신 발급 | `GetFederationToken`(IAM 사용자 키 필요) | 36시간 |

### 5.4 운영에서 자주 걸리는 것

- 외부 서비스는 `iss`가 계정 고유 issuer URL과 **정확히** 일치하는지 확인하고, `aud`가 자기 것인지, `exp`가 지나지 않았는지 검증해야 합니다. JWKS 캐시는 `kid`를 모르는 토큰이 오면 즉시 갱신합니다.
- `SubjectMode`를 `OriginIdentity`로 쓰면 세션에 TIP(신뢰할 수 있는 아이덴티티 전파) 컨텍스트의 `aws:OriginIdentity/Subject`가 있어야 합니다. `sub`은 `arn:`으로 시작할 수 없고 앞뒤 공백이나 제어 문자도 안 됩니다.
- `Scope`는 `OriginIdentity`이고 audience가 하나일 때만 지정할 수 있습니다. `scope` 클레임은 AWS STS가 해석하지 않고 그대로 복사하는 값이라, 어떤 권한을 뜻하는지는 외부 서비스가 정의합니다.
- `TokenType`의 `JWT_SVID`는 에이전트·워크로드 아이덴티티 프리뷰 기능이라 운영 의존은 신중하게 결정합니다.

## 6. IAM Access Analyzer, 점검 명령, 트러블슈팅, 체크리스트

### 6.1 자동 추론으로 접근 경로를 검증한다

정책이 여러 겹이 되면 머리로 평가하기 어려워집니다. IAM Access Analyzer는 이 겹을 기계적으로 따져 봅니다. **외부 접근 분석**은 S3 버킷·역할·KMS 키 등이 계정이나 조직 밖에 열려 있는지 보고하고 추가 요금은 없습니다. 2025년 6월 17일 re:Inforce에서 나온 **내부 접근 분석기(internal access analyzer)** 는 자동 추론(automated reasoning)으로 ID 정책, 리소스 정책, SCP, RCP를 함께 평가해 **조직 안의 어떤 사용자·역할이 내 S3 버킷, DynamoDB 테이블, RDS 리소스에 접근할 수 있는지**를 매일 찾아냅니다. 신뢰 구역(조직 또는 계정)을 고르고, 분석 결과는 허용 동작과 조건, 적용된 SCP·RCP의 영향까지 보여 주며, EventBridge로 새 결과를 알림받아 교정할 수 있습니다. 요금은 모니터링하는 리소스 수 기준입니다.

**미사용 접근 분석기(unused access analyzer)** 는 일정 기간(기본 90일) 쓰이지 않은 권한·역할·자격 증명을 찾아 최소 권한으로 줄이는 재료를 줍니다. CI에서는 정책 검사 API를 붙여 정책 변경 전에 검증하는 편이 확실합니다. `validate-policy`는 문법과 모범 사례를, `check-no-new-access`는 기존 정책 대비 새 접근이 생기는지를, `check-access-not-granted`는 허용되면 안 되는 동작이 포함됐는지를 확인합니다. CloudTrail 기반 정책 생성(`start-policy-generation`)으로 최소 권한 초안을 만들 수도 있습니다.

```bash
# 1) 정책 문법·모범 사례 검증
aws accessanalyzer validate-policy \
  --policy-document file://policy.json --policy-type IDENTITY_POLICY

# 2) 변경이 새로운 접근을 만드는지
aws accessanalyzer check-no-new-access \
  --existing-policy-document file://old.json \
  --new-policy-document file://new.json --policy-type IDENTITY_POLICY

# 3) 허용되면 안 되는 동작이 포함됐는지
aws accessanalyzer check-access-not-granted \
  --policy-document file://policy.json --policy-type IDENTITY_POLICY \
  --access actions="s3:DeleteBucket","s3:PutBucketPolicy"
```

### 6.2 운영 점검 명령

```bash
# 호출자와 계정 확인
aws sts get-caller-identity

# 역할별 최대 세션 시간(체인·장시간 세션 설계)
aws iam list-roles \
  --query 'Roles[].{name:RoleName, max:MaxSessionDuration}' --output table

# 자격 증명 보고서와 액세스 키 마지막 사용 시각
aws iam generate-credential-report
aws iam get-credential-report --query Content --output text | base64 -d | head -2
aws iam get-access-key-last-used --access-key-id AKIAIOSFODNN7EXAMPLE

# 루트 MFA·루트 액세스 키 존재 여부
aws iam get-account-summary \
  --query 'SummaryMap.{RootMFA:AccountMFAEnabled, RootKeys:AccountAccessKeysPresent}'

# 조직의 SCP·RCP 목록
aws organizations list-policies --filter SERVICE_CONTROL_POLICY \
  --query 'Policies[].{name:Name, id:Id, arn:Arn}' --output table
aws organizations list-policies --filter RESOURCE_CONTROL_POLICY \
  --query 'Policies[].{name:Name, id:Id, arn:Arn}' --output table

# Access Analyzer 분석기와 검색 결과
aws accessanalyzer list-analyzers \
  --query 'analyzers[].{name:name, type:type, status:status}' --output table
aws accessanalyzer list-findings --analyzer-arn <analyzer-arn> \
  --query 'findings[].{id:id, resource:resource, status:status}' --output table

# 조직 SCP가 허용하는 서비스 기준의 서비스 마지막 접근 보고서
aws iam generate-organizations-access-report \
  --entity-path o-abc1234567/r-ab12/ou-ab12-11111111/123456789012
```

Kubernetes에서 도는 워크로드의 자격 증명이라면 파드에 붙는 역할과 시크릿 회전을 함께 봐야 합니다. 시크릿이 Kubernetes에 들어오는 경로는 [쿠버네티스 시크릿 관리 실무 설계](/posts/kubernetes-secrets-eso-vault-rotation-design/)에서 다뤘습니다.

### 6.3 증상별 트러블슈팅

| 증상 | 원인 | 확인 | 해결 |
|---|---|---|---|
| ID 정책에 Allow가 있는데 거부 | SCP·RCP·경계·세션 정책의 암묵적 거부 | CloudTrail `errorMessage`, 시뮬레이터 | 막은 상한 정책을 찾아 조정 |
| 리소스 정책을 추가했는데 교차 계정에서 403 | 호출자 계정 ID 정책에 Allow 없음 | 양쪽 계정 CloudTrail | 호출자 ID 정책에 리소스 ARN Allow 추가 |
| 경계를 붙였는데 버킷 접근이 그대로 | 버킷 정책이 세션 ARN을 직접 허용 | 정책의 `Principal`·`aws:PrincipalArn` | 역할 ARN 기준으로 바꾸고 경계로 상한 |
| KMS만 `AccessDenied` | 키 정책이 교차 계정 주체를 허용하지 않음 | `aws kms get-key-policy` | 키 정책에 Principal·동작 추가 + 호출자 ID 정책 |
| `DurationSeconds exceeds the MaxSessionDuration` | 요청 수명이 역할 설정보다 큼 | `list-roles`의 `MaxSessionDuration` | 요청 값을 낮추거나 역할 설정 변경(최대 12시간) |
| 체인 `AssumeRole`만 실패 | 역할 체인 1시간 제한 | 요청한 `DurationSeconds` | 3,600초 이하로, 체인 깊이 축소 |
| `CreateRole`이 거부 | `iam:PermissionsBoundary` 조건 불일치 | 정책 조건과 요청 파라미터 | 지정 경계 ARN을 붙여 요청 |
| `OutboundWebIdentityFederationDisabled` | 계정에서 기능 미활성 | `get-outbound-web-identity-federation-info` | 콘솔 또는 `enable-outbound-web-identity-federation` |
| `GetWebIdentityToken` 호출 실패 | 글로벌 STS 엔드포인트 사용 | 호출한 endpoint | 리전 STS 엔드포인트로 호출 |
| `SessionDurationEscalationException` | 토큰 수명이 남은 세션보다 김 | 현재 세션 만료 시각 | `DurationSeconds`를 남은 세션 안으로 |
| `OriginIdentity`·`Scope`에서 `ValidationException` | TIP 컨텍스트 없음, audience 2개 이상 | 요청 파라미터 | TIP 세션 사용, audience 하나로 |
| 교차 파티션 `AssumeRoleWithWebIdentity` 실패 | audience 2개, 같은 파티션, OIDC 공급자 client ID 누락 | 대상 신뢰 정책·공급자 | audience 하나, 공급자 등록, `issuer-host` 조건 확인 |
| RCP 적용 뒤 조직 안 서비스 호출이 거부 | `aws:PrincipalOrgID`가 없는 서비스 주체 호출 | CloudTrail과 RCP 조건 | `aws:PrincipalIsAWSService` 예외 명시 |
| `JWTPayloadSizeExceeded` | 토큰 태그 과다 | 요청 태그 수 | 태그 줄이기(최대 50개) |

### 6.4 체크리스트 12항목

1. 사람·CI·워크로드에 장기 액세스 키가 남아 있지 않은가? (`get-credential-report`, `get-access-key-last-used`)
2. 조직의 `FullAWSAccess`와 `RCPFullAWSAccess`를 유지하고, 필요한 거부를 별도 정책으로 덧붙였는가?
3. 관리 계정에 워크로드 리소스를 두지 않았는가? (SCP·RCP가 관리 계정에는 적용되지 않음)
4. RCP 지원 서비스 범위를 확인하고, 지원되지 않는 서비스는 리소스 정책·SCP로 보완했는가?
5. 신원 경계(`aws:PrincipalOrgID`)와 리소스 경계(`aws:ResourceOrgID`)를 둘 다 적용했는가?
6. 서비스 주체 호출에 `aws:SourceArn`·`aws:SourceAccount`(조직이면 `aws:SourceOrgID`)를 걸었는가?
7. 서드파티 역할에 고유한 `sts:ExternalId`를 요구하고, ExternalId 없이 `AssumeRole`이 되는지 검증했는가?
8. 위임된 역할 생성에 `iam:PermissionsBoundary` 조건과 경계 변경 거부를 함께 걸었는가?
9. 역할의 `MaxSessionDuration`과 역할 체인 1시간 제한을 워크로드 수명에 맞췄는가?
10. Outbound Federation을 쓴다면 audience·수명(300초 이하)·알고리즘(ES384)을 정책 조건으로 고정하고, 외부 서비스의 JWKS 캐시 갱신을 확인했는가?
11. 교차 파티션 연동은 허용 공급자·파티션과 `aws:CrossPartitionSourceRegion`을 RCP·SCP로 좁혔는가?
12. Access Analyzer 내부·외부 접근 분석을 켜고, `validate-policy`·`check-no-new-access`를 CI에 넣었는가?

### 6.5 마무리

이 글의 결론은 세 가지입니다.

첫째, **평가는 겹으로 일어난다.** 거부는 어느 정책에서라도 이기고, 허용은 ID 정책·리소스 정책·경계·세션 정책·SCP·RCP를 모두 통과해야 합니다. `AccessDenied`를 만나면 먼저 CloudTrail의 문장으로 어느 단계가 막았는지 읽고, RCP와 역할 체인을 제외하면 시뮬레이터로 확인합니다.

둘째, **상한 정책은 권한을 주지 않는다.** SCP·RCP·Permission Boundary·세션 정책은 모두 최대치만 정합니다. 권한은 ID 정책과 리소스 정책에만 있고, 세션 ARN을 직접 허용한 리소스 정책은 경계와 세션 정책을 통과한다는 점을 기억해야 합니다. 위임된 역할 생성에는 `iam:PermissionsBoundary` 조건과 경계 변경 거부를 함께 겁니다.

셋째, **장기 키를 걷어내는 경로가 넓어졌다.** AWS 밖 워크로드는 Roles Anywhere, 외부 SaaS는 Outbound Federation, 다른 AWS 파티션은 Outbound Federation과 `AssumeRoleWithWebIdentity` 조합으로 단기 자격 증명만 쓸 수 있습니다. 교차 계정 `AssumeRole`은 여전히 중심이고, `sts:ExternalId`·`aws:SourceAccount`·`aws:SourceArn`과 역할 체인 1시간 제한을 전제로 설계해야 합니다.
