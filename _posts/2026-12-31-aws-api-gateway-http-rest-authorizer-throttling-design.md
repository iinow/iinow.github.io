---
layout: post
title: "AWS API Gateway 실무 설계 — HTTP vs REST, JWT·Lambda 인가, VPC Link v2, 스로틀링·스트리밍까지"
summary: "API Gateway의 HTTP·REST 선택과 요금, JWT·Lambda 인가 캐싱 함정, VPC Link v2, 스로틀링·29초 타임아웃, 응답 스트리밍, 2025~2026년 신기능까지 2026년 12월 공식 문서로 정리한 실무 설계 가이드입니다."
image: /img/og/aws-api-gateway-http-rest-authorizer-throttling-design.png
image_alt: "AWS API Gateway 실무 설계 — HTTP vs REST, JWT·Lambda 인가, VPC Link v2, 스로틀링·스트리밍까지"
category: 개발
lang: ko
ref: aws-api-gateway-http-rest-authorizer-throttling-design
---

<dl class="facts">
  <div><dt>HTTP API 100만 건</dt><dd>$1.00</dd></div>
  <div><dt>REST API 100만 건</dt><dd>$3.50</dd></div>
  <div><dt>REST 통합 타임아웃</dt><dd>29<small>초</small></dd></div>
  <div><dt>스트리밍 최대</dt><dd>15<small>분</small></dd></div>
</dl>

API Gateway는 처음 붙일 때 가장 쉽고, 운영에 들어가면 가장 자주 발목을 잡는 서비스입니다. `AWS_PROXY`로 Lambda 하나 연결하면 5분이면 끝나지만, 그다음부터 이런 질문이 쏟아집니다. HTTP API와 REST API 중 무엇을 고를까. JWT는 API Gateway에서 직접 검증할 수 있을까. VPC 안의 ALB는 어떻게 붙일까. 29초 타임아웃에 걸린 요청을 어떻게 끊지 않고 돌려보낼까. 갑자기 403이 뜨는 Lambda authorizer 캐시는 왜 그럴까.

2025년 11월에서 2026년 11월 사이에 이 서비스의 지형이 꽤 바뀌었습니다. 2025년 11월 19일 REST API **응답 스트리밍**과 강화 TLS 보안 정책이 나왔고, 11월 21일에는 NLB 없이 ALB에 직접 붙는 **VPC Link v2 기반 프라이빗 통합**이 REST API에 열렸습니다. 12월 2일에는 REST API 스테이지를 Amazon Bedrock AgentCore Gateway의 MCP 타깃으로 등록할 수 있게 됐고, 2026년 11월 17일에는 HTTP API 전용이던 **JWT Authorizer가 REST API에도** 들어왔습니다. 11월 23일에는 API를 자동으로 발견해 보안 태세를 점검하는 **API Portal**이 추가됐습니다.

이 글은 2026년 12월 기준 공식 문서(`docs.aws.amazon.com/apigateway/`, 가격 페이지, What's New)를 확인해, 실무에서 순서대로 마주치는 결정을 정리합니다. 달러 금액은 특별한 말이 없으면 미국 동부(버지니아 북부, `us-east-1`) 요금입니다.

1. API 종류 선택과 요금 — HTTP vs REST, 계량 단위 함정, 2025~2026 타임라인
2. 인증·인가 — JWT Authorizer, Lambda Authorizer `REQUEST`/`TOKEN`, 캐시 403 함정
3. 프라이빗 통합과 VPC Link v2 — ALB 직결, 60일 `INACTIVE`, 제약
4. 스로틀링·쿼터·타임아웃 — 토큰 버킷, 29초 한계, 응답 스트리밍
5. 운영·보안 — 로그, 캐시, WAF, TLS 정책, API Portal, MCP 타깃
6. 트러블슈팅 표와 체크리스트 12항목

## 1. API 종류 선택과 요금 — HTTP vs REST, 계량 단위 함정, 2025~2026 타임라인

### 1.1 HTTP API와 REST API는 기능 목록이 다르다

둘 다 "RESTful API 제품"이지만 설계 철학이 반대입니다. HTTP API는 기능을 최소로 덜어내 가격을 낮췄고, REST API는 오래된 기능을 거의 다 들고 있습니다. 공식 비교표를 실무 기준으로 줄이면 다음과 같습니다.

| 항목 | HTTP API | REST API |
|---|---|---|
| 엔드포인트 유형 | Regional만 | Edge-optimized·Regional·Private |
| 엔드포인트 요금 | 첫 3억 건 `$1.00`/100만, 이후 `$0.90` | 첫 3.33억 건 `$3.50`/100만, 구간별 최저 `$1.51` |
| 계량 단위 | **512 KB 단위** | 요청 1건(응답 스트리밍은 10 MB 단위) |
| 인가 | IAM, JWT, Lambda, Cognito | IAM, JWT, Lambda, Cognito, **리소스 정책** |
| API 키·Usage Plan·클라이언트별 스로틀 | 없음 | 있음 |
| AWS WAF | 직접 지원 안 함 | 스테이지에 직접 연결 |
| 스테이지 캐시 | 없음 | 있음(시간당 과금) |
| 요청 검증·VTL 매핑 변환 | 없음 | 있음 |
| 배포 | 자동(`$default` 스테이지) | 수동 배포, Canary 배포 |
| 실행 로그·X-Ray | 없음 | 있음 |
| 프라이빗 통합 | ALB·NLB·**Cloud Map** | ALB·NLB(Cloud Map 없음) |
| 응답 스트리밍 | 없음 | 있음(2025-11-19) |
| 통합 타임아웃 | 30초 고정 | 50 ms~29초, Regional·Private은 증설 가능 |
| 페이로드 상한 | 10 MB | 10 MB |
| CORS | 내장 | 수동 설정 |

선택 기준은 단순합니다. **API 키로 고객별 한도를 나누거나, WAF를 API 앞에 직접 두거나, 프라이빗 엔드포인트나 스테이지 캐시가 필요하면 REST API**입니다. 그런 요구가 없고 공개 HTTPS API만 있으면 HTTP API가 3분의 1 가격입니다. WebSocket API는 대화형 양방향 연결용으로 따로 있고, 메시지 100만 건당 `$1.00`과 연결 분 100만 분당 `$0.25`로 과금하며 32 KB 단위로 계량합니다.

### 1.2 요금표와 계량 단위 함정

2026년 12월 가격 페이지 기준 `us-east-1` 단가입니다.

| 과금 항목 | HTTP API | REST API |
|---|---|---|
| 요청 첫 구간 | `$1.00`/100만(월 3억 건까지) | `$3.50`/100만(월 3.33억 건까지) |
| 요청 다음 구간 | `$0.90`/100만 | `$2.80`/100만(10억까지), `$2.38`/100만(200억까지), `$1.51`/100만(초과) |
| 계량 | 요청+응답 크기를 `512 KB` 단위로 올림 | 요청 1건 = 1건(크기 무관) |
| 응답 스트리밍 | 해당 없음 | 응답 크기를 `10 MB` 단위로 올림 |
| 데이터 전송 | `$0.09`/GB(미국·캐나다·멕시코 예시) | 같음. Private API는 전송료 없음, PrivateLink 별도 |
| 스테이지 캐시 | 없음 | 시간당(0.5 GB `$0.020` → 237 GB `$3.80`) |
| 무료 티어 | 월 100만 건, 신규 계정 12개월 | 월 100만 건, 신규 계정 12개월 |

가장 많이 밟는 함정은 HTTP API의 **512 KB 계량**입니다. AWS 가격 페이지 예제 그대로, 4.5 MB 문서를 한 번 올리면 `4.5 MB / 512 KB = 9건`으로 청구됩니다. 반대로 REST API는 요청 1건이 10 MB까지 같은 1건입니다. 그래서 4.5 MB 업로드가 월 100만 건이면 HTTP API는 900만 건 `$9.00`, REST API는 100만 건 `$3.50`으로 **REST API가 더 쌉니다**. "HTTP API가 항상 싸다"는 말은 작은 JSON 요청에서만 참입니다.

월 1억 건, 응답 5 KB인 API를 비교하면 이렇습니다.

| 시나리오 | HTTP API | REST API |
|---|---|---|
| 월 1억 건(응답 5 KB) 요청료 | `$100.00` | `$350.00` |
| 데이터 전송 477 GB | 약 `$42.9` | 약 `$42.9` |
| 합계 | 약 `$142.9` | 약 `$392.9` |
| 4.5 MB 업로드 월 100만 건 | `$9.00`(9건 계량) | `$3.50`(1건 계량) |
| 65 MB 응답 스트리밍 월 100만 건 | 지원 안 함 | 7건 계량 `$24.50` + 전송료 |

응답 스트리밍의 10 MB 계량도 공식 예제에서 확인됩니다. 5 KB 응답은 `5 KB / 10 MB = 0.00049`를 올림해 1건, 65 MB 응답은 `6.5`를 올림해 7건으로 청구합니다. 스트리밍 자체에는 추가 요금이 없지만, 큰 응답은 요청 건수로 곱해 과금됩니다.

캐시는 시간당 고정 비용이라 켜 둔 스테이지가 트래픽이 없어도 계속 나갑니다. 1.6 GB 캐시가 `$0.038`/시간이면 하루 `$0.912`, 한 달(730시간) 약 `$27.74`입니다. 전체 크기는 0.5 GB `$0.020`, 1.6 GB `$0.038`, 6.1 GB `$0.200`, 28.4 GB `$0.500`, 58.2 GB `$1.000`, 118 GB `$1.900`, 237 GB `$3.800`/시간입니다. 캐시는 무료 티어 대상도 아닙니다.

### 1.3 2025~2026년에 바뀐 것

| 날짜 | 변경 | 실무에서의 의미 |
|---|---|---|
| 2025-03-28 | REST·HTTP·WebSocket API와 커스텀 도메인 듀얼 스택(IPv4·IPv6) | IPv6 클라이언트 수용 |
| 2025-06-03 | REST API 커스텀 도메인 라우팅 규칙 | 헤더와 base path로 버전·A/B 라우팅 |
| 2025-08-19 | REST API SigV4a 지원 | 다중 리전 서명 |
| 2025-11-19 | REST API 응답 스트리밍 | 29초·10 MB 한계 우회, SSE·LLM 응답 |
| 2025-11-19 | 강화 TLS 보안 정책, API Gateway Portals | TLS 1.3 전용·FIPS·PFS·PQC 선택 가능 |
| 2025-11-21 | REST API ALB 프라이빗 통합(VPC Link v2) | NLB 없이 내부 ALB 직결 |
| 2025-12-02 | REST API를 Bedrock AgentCore Gateway MCP 타깃으로 | 기존 REST API를 에이전트 도구로 노출 |
| 2026-11-17 | REST API JWT Authorizer | OIDC·OAuth2 토큰을 게이트웨이에서 직접 검증 |
| 2026-11-23 | API Portal | REST API·ALB·CloudFront 탐색, 보안 태세, 문서 포털 |

```mermaid
flowchart TB
  A["Public HTTPS API"] --> B{"API keys, WAF,<br/>cache or private?"}
  B -->|"No"| C["HTTP API<br/>$1.00 per million"]
  B -->|"Yes"| D["REST API<br/>$3.50 per million"]
  D --> E{"Response over<br/>29 s or 10 MB?"}
  E -->|"Yes"| F["REST response streaming<br/>up to 15 min"]
  E -->|"No"| G["REST buffered<br/>29 s timeout"]
  C --> H{"Long-lived<br/>two-way socket?"}
  H -->|"Yes"| I["WebSocket API"]
```

## 2. 인증·인가 — JWT Authorizer, Lambda Authorizer, 캐시 403 함정

### 2.1 네 가지 인가 방식

| 방식 | HTTP API | REST API | 언제 쓰나 |
|---|---|---|---|
| JWT Authorizer | 지원 | 지원(2026-11-17~) | OIDC·OAuth2 토큰의 서명·만료·클레임만 검증 |
| Cognito user pool authorizer | JWT로 대체 가능 | 지원 | 풀의 모든 앱 클라이언트를 묶어 허용 |
| Lambda Authorizer | 지원 | 지원 | 커스텀 로직, 토큰 introspection, JWT 외 자격 |
| IAM 인가 | 지원 | 지원 | AWS 서비스 간 호출 |
| 리소스 정책 | 없음 | 지원 | VPC·IP·계정 단위 제한 |

핵심 원칙은 **토큰 검증만 필요하면 JWT Authorizer, 커스텀 판단이 들어가면 Lambda Authorizer**입니다. JWT Authorizer는 요청 경로에서 Lambda를 호출하지 않고 게이트웨이 안에서 검증하므로 지연과 비용, 운영 부담이 모두 줄어듭니다. HTTP API에는 2020년부터 있었고, REST API에는 2026년 11월 17일부터 Regional·edge-optimized·private REST API 모두에서 지원됩니다.

### 2.2 JWT Authorizer의 동작 순서와 제약

요청이 오면 API Gateway는 다음 순서로 검증하고, 첫 실패에서 멈춥니다.

1. 설정한 요청 헤더(identity source)에서 토큰을 읽는다. REST API에서는 `method.request.header.Authorization` 같은 **헤더 하나만** 지정할 수 있고, 쿼리스트링은 지원하지 않으며 기본값도 없다.
2. 토큰의 `iss` 클레임과 일치하는 발급자(issuer) 설정을 찾는다. 모르는 발급자는 네트워크 호출 전에 거부한다.
3. 허용한 서명 알고리즘인지 확인하고, OIDC discovery로 찾은 공개키(JWKS)로 서명을 검증한다.
4. `aud` 클레임을 설정한 audience와 비교한다. **Amazon Cognito 액세스 토큰은 `aud` 대신 `client_id` 클레임으로 검증**한다. 이어서 `exp`, `nbf`, `iat`를 현재 시각과 비교하며 **60초의 시계 오차(clock skew)**를 허용한다.
5. 발급자에 설정한 추가 클레임 규칙을 평가한다.
6. 메서드에 스코프가 걸려 있으면 토큰의 `scope` 또는 `scp` 클레임에 메서드 스코프가 **하나라도** 있는지 확인한다.
7. 통과하면 클레임을 통합 백엔드에 전달한다. 실패하면 토큰이 없거나 잘못됐거나 만료·미신뢰일 때는 `401`, 유효한 토큰이 스코프나 클레임 규칙을 못 맞추면 `403`입니다. `WWW-Authenticate` 헤더(RFC 6750)에 실패 사유가 담깁니다.

설정 한도와 동작 제약은 표로 정리해 둘 만합니다.

| 항목 | 값 |
|---|---|
| 발급자 수 | Authorizer당 1~10개(공급자 이전 중 병행 가능) |
| 발급자별 audience | 1~100개 |
| 발급자별 추가 클레임 규칙 | 최대 10개, 규칙당 기대값 1개, 정확히 일치·대소문자 구분 |
| Authorizer 설정 크기 | 최대 350 KB |
| API당 Authorizer 수 | 10개 |
| 서명 알고리즘 | `RS256`·`RS384`·`RS512`·`ES256`·`ES384`·`ES512` |
| 거부하는 토큰 | HMAC(`HS256` 등), `alg: none` |
| 토큰 헤더 | `kid` 필수(기본으로 생략하는 공급자는 별도 설정 필요) |
| JWKS 캐시 | 최대 1시간(최선 노력). 처음 보는 `kid`면 재조회 |
| 토큰 폐기 확인 | 하지 않음. `exp`까지 유효하므로 민감한 작업은 수명을 짧게 |

가장 자주 걸리는 부분은 **발급자의 OIDC discovery 문서(`/.well-known/openid-configuration`)와 키 세트가 private API여도 퍼블릭 인터넷에서 접근 가능해야 한다**는 점입니다. 사내 IdP라서 공인 접근이 막혀 있으면 Authorizer 생성이나 갱신 자체가 실패합니다. `issuer` 값은 토큰의 `iss`와 끝의 슬래시까지 정확히 같아야 합니다.

설정은 CLI로 이렇게 만듭니다.

```bash
cat > jwt-config.json <<'EOF'
{
  "issuers": [
    {
      "issuer": "https://id.example.com/",
      "audiences": ["orders-api"],
      "additionalClaims": [
        { "claimName": "department", "format": "SINGLE_STRING",
          "required": true, "expectedValues": ["eng"] }
      ]
    }
  ],
  "defaultAlgorithms": ["RS256", "ES256"]
}
EOF

AUTHORIZER_ID=$(aws apigateway create-authorizer \
  --rest-api-id a1b2c3d4e5 \
  --name orders-jwt \
  --type JWT \
  --identity-source method.request.header.Authorization \
  --jwt-configuration file://jwt-config.json \
  --query 'id' --output text)
```

검증된 클레임은 `$context.authorizer.claims.sub`처럼 매핑 템플릿에서 읽고, Lambda 프록시 통합에는 `event.requestContext.authorizer.claims`로 전달됩니다. 다만 **HTTP 프록시 통합은 클레임을 자동으로 넘기지 않으므로** `integration.request.header.x-caller`를 `context.authorizer.claims.sub`에 매핑하는 식으로 필요한 것만 헤더에 실어야 합니다. Authorizer를 배포하기 전에 콘솔의 Test authorizer나 `test-invoke-authorizer`로 시험할 수 있지만, 이 테스트는 메서드 스코프를 건너뛰므로 스코프까지 확인하려면 배포된 메서드를 호출해야 합니다.

### 2.3 Lambda Authorizer — REQUEST를 권장하는 이유

Lambda Authorizer는 두 종류입니다. AWS는 다중 신원 소스와 캐시 키 분리가 가능한 **`REQUEST` Authorizer를 권장**합니다.

| 항목 | `REQUEST` | `TOKEN` |
|---|---|---|
| 입력 | 헤더·쿼리·스테이지 변수·`$context` 조합 | 베어러 토큰 하나 |
| 캐시 키 | 지정한 신원 소스들을 순서대로 조합 | 토큰 헤더 값 |
| 토큰 정규식 사전 검증 | 없음 | `IdentityValidationExpression` 지원 |
| 신원 소스 누락 시 | 람다 호출 없이 `401` | 헤더 없으면 `401` |
| 주 용도 | 경로·메서드별 세밀한 정책 | 단순 토큰 검증 |

캐싱은 기본 **300초**, 최대 **3600초**(1시간)이고 API에서는 `authorizerResultTtlInSeconds`를 `0`으로 두면 꺼집니다(콘솔에서는 토글을 끄고 1~3600 사이 값을 씁니다). JWT Authorizer에는 이 설정이 아예 없습니다. Lambda Authorizer는 `principalId`, `policyDocument`(`execute-api:Invoke` Allow/Deny), 선택적 `context`를 돌려줘야 합니다.

### 2.4 403 "User is not authorized to access this resource" 캐싱 함정

Lambda Authorizer에 캐싱을 켜고 `{proxy+}` 같은 경로나 여러 메서드를 같은 Authorizer로 묶으면, 이런 일이 생깁니다. 첫 요청 `GET /prod/users`가 성공하면서 Authorizer는 `arn:aws:execute-api:...:api-id/prod/GET/users`처럼 **그 요청의 메서드·경로가 박힌 IAM 정책**을 돌려줍니다. 이 정책이 TTL 동안 캐시되고, 같은 토큰으로 `GET /prod/orders`나 `POST /prod/users`를 부르면 캐시된 정책의 Resource와 ARN이 맞지 않아 게이트웨이가 **람다를 다시 부르지도 않고 `403 User is not authorized to access this resource`**를 냅니다. CloudWatch 로그에도 별도 단서가 없습니다.

해결책은 세 가지입니다.

1. Authorizer가 `event.methodArn`에서 API ID만 뽑아 **와일드카드 `arn:aws:execute-api:region:account:api-id/*/*`**를 돌려주게 합니다. 캐싱을 켤 거면 공식 문서가 요구하는 방식입니다.
2. 캐시를 끄거나 TTL을 짧게 두고, 세밀한 정책이 필요하면 `REQUEST` Authorizer의 신원 소스에 경로·메서드를 넣어 **캐시 키를 분리**합니다.
3. 이미 캐시가 오염됐으면 `flush-stage-authorizers-cache`로 비웁니다(전파에 몇 초).

```javascript
// 캐싱을 켤 때는 첫 요청 ARN이 아니라 와일드카드로 정책을 만든다
const apiId = event.methodArn.split(":")[5].split("/")[0];
const resource = event.methodArn.split(":").slice(0, 5).join(":") + ":" + apiId + "/*/*";

return {
  principalId: claims.sub,
  policyDocument: {
    Version: "2012-10-17",
    Statement: [{ Action: "execute-api:Invoke", Effect: "Allow", Resource: resource }],
  },
  context: { tenant: claims.tenant, role: claims.role },
};
```

```mermaid
sequenceDiagram
  participant C as Client
  participant G as API Gateway
  participant I as IdP JWKS
  participant B as Integration
  C->>G: Bearer token and request
  G->>G: Match iss, alg and kid
  alt Key not cached
    G->>I: Fetch discovery and JWKS
    I-->>G: Public signing keys
  end
  G->>G: Verify signature, aud, exp
  alt Bad or missing token
    G-->>C: 401 Unauthorized
  else Scope or claim mismatch
    G-->>C: 403 Forbidden
  else Valid
    G->>B: Forward with claims
    B-->>G: Response
    G-->>C: 200 OK
  end
```

## 3. 프라이빗 통합과 VPC Link v2 — ALB 직결, 60일 INACTIVE

### 3.1 VPC Link v1과 v2

VPC 안의 ALB·NLB를 API Gateway에 붙이는 방법이 VPC Link입니다. V1과 V2의 차이는 한 줄로 **NLB를 거쳐야 하느냐**입니다.

| 항목 | VPC Link v1 | VPC Link v2 |
|---|---|---|
| 상태 | 레거시(지원하지만 신규 생성 비권장) | 현재 표준 |
| 대상 | Network Load Balancer만 | ALB·NLB 직접, HTTP API는 Cloud Map까지 |
| API 종류 | REST | REST·HTTP API 모두 |
| 사용 API | `apigateway`(v1) | `apigatewayv2` |
| 서브넷·보안 그룹 변경 | — | **생성 후 변경 불가(immutable)** |
| 계정 제약 | — | 로드밸런서·VPC Link·API가 **같은 AWS 계정** |

VPC Link v2는 ECS·EKS 서비스 앞의 내부 ALB에 바로 붙일 수 있어, NLB를 앞에 세워야 했던 구성을 하나 걷어냅니다. 2025년 11월 21일부터 **REST API도 VPC Link v2의 프라이빗 통합**을 지원합니다. HTTP API는 더 일찍부터 VPC Link v2를 썼고, ALB·NLB·Cloud Map을 모두 지원합니다(Cloud Map은 REST API에서 지원하지 않음).

### 3.2 운영 제약 — 60일 무트래픽이 만드는 장애

공식 문서에서 특히 눈여겨볼 문장은 이렇습니다.

- VPC Link를 만들면 API Gateway가 계정에 **ENI를 만들어 관리**합니다. `PENDING`에서 `AVAILABLE`까지 **몇 분** 걸립니다.
- **60일 동안 트래픽이 없으면 `INACTIVE`**로 바뀌고, 이때 **ENI를 모두 삭제**합니다. 이 상태에서는 VPC Link에 의존하는 요청이 **실패**합니다. 트래픽이 다시 오면 ENI를 다시 만들어 재활성화하는데 **몇 분**이 걸립니다.
- 서브넷과 보안 그룹은 생성 후 바꿀 수 없어서, 서브넷을 옮기려면 새 VPC Link를 만들어 API 통합을 바꿔야 합니다.
- 쿼터는 REST API가 계정·리전당 VPC Link **20개**, HTTP API가 **10개**이고 서브넷은 VPC Link당 10개(HTTP API)입니다. 모두 증설 가능합니다.
- VPC Link v2는 리전별로 지원 AZ가 정해져 있습니다. 서울(`ap-northeast-2`)은 `apne2-az1`·`az2`·`az3`입니다.

`INACTIVE`는 개발·스테이징에서 특히 자주 겪습니다. 몇 주 쉬었다가 첫 요청이 503/504로 실패하고, 몇 분 뒤 재시도하면 멀쩡해집니다. CloudWatch 알람으로 `VpcLink` 상태를 감시하거나, 단계별 배포 간격이 길면 헬스 체크 트래픽을 유지하는 편이 안전합니다.

### 3.3 REST API와 HTTP API의 설정 차이

같은 ALB를 붙여도 REST API와 HTTP API의 CLI 인자가 다릅니다. REST API는 **로드밸런서 ARN 전체**를 `integration-target`에 넣고, `uri`는 Host 헤더와 HTTPS 인증서의 SNI 검증에 씁니다. HTTP API는 **리스너 ARN**을 `integration-uri`에 넣습니다.

```bash
# 1) VPC Link v2 생성 (REST·HTTP 공통, apigatewayv2 API)
LINK_ID=$(aws apigatewayv2 create-vpc-link \
  --name orders-vpclink \
  --subnet-ids subnet-aaaa subnet-bbbb \
  --security-group-ids sg-12345678 \
  --query 'VpcLinkId' --output text)

# 2) REST API: ALB ARN을 integration-target으로, uri는 Host/SNI용
aws apigateway put-integration \
  --rest-api-id a1b2c3d4e5 \
  --resource-id aaa000 \
  --http-method GET \
  --type HTTP_PROXY \
  --integration-http-method GET \
  --connection-type VPC_LINK \
  --connection-id "$LINK_ID" \
  --integration-target 'arn:aws:elasticloadbalancing:ap-northeast-2:111122223333:loadbalancer/app/orders/1234567891011' \
  --uri 'https://orders.internal.example.com:443'

# 3) HTTP API: ALB 리스너 ARN을 integration-uri로
aws apigatewayv2 create-integration \
  --api-id abcdef \
  --integration-type HTTP_PROXY \
  --integration-method GET \
  --connection-type VPC_LINK \
  --connection-id "$LINK_ID" \
  --payload-format-version 1.0 \
  --integration-uri 'arn:aws:elasticloadbalancing:ap-northeast-2:111122223333:listener/app/orders/1234567891011/0467ef3c8400ae65'
```

프라이빗 통합의 기본 프로토콜은 HTTP입니다. HTTPS를 쓰려면 REST API는 `uri`에 `https://...` 보안 서버 이름을 넣고, HTTP API는 적절한 TLS 설정을 지정합니다. HTTP API의 프라이빗 통합은 요청 경로에 **스테이지 이름이 앞에 붙어** 백엔드로 갑니다(`test/route-path`). 백엔드가 스테이지 이름을 받지 않으면 파라미터 매핑으로 요청 경로를 `$request.path`로 덮어써야 합니다. REST API에서 VPC Link v1을 쓰고 있었다면 콘솔이나 `update-integration`으로 같은 VPC Link를 v2 ID로 바꾸고 재배포하면 됩니다.

```mermaid
flowchart TB
  A["Client outside VPC"] --> B["REST or HTTP API"]
  B --> C["Private integration<br/>HTTP_PROXY + VPC_LINK"]
  C --> D["VPC Link v2<br/>ENIs in chosen subnets"]
  D --> E["Internal ALB<br/>ECS or EKS service"]
  D --> F["Network Load Balancer"]
  D --> G["Cloud Map service<br/>HTTP API only"]
  B -.->|"60 days no traffic"| H["INACTIVE<br/>ENIs deleted"]
  H -.->|"minutes to reprovision"| D
```

## 4. 스로틀링·쿼터·타임아웃 — 토큰 버킷, 29초, 응답 스트리밍

### 4.1 스로틀링은 네 계층으로 적용된다

API Gateway는 토큰 버킷 알고리즘으로 요청을 제한하고, 초과하면 `429 Too Many Requests`를 돌려줍니다. 공식 문서는 스로틀과 쿼터가 **최선 노력(best-effort) 목표값**이지 보장된 상한이 아니라고 못 박습니다. 적용 순서는 좁은 범위에서 넓은 범위로 내려갑니다.

1. Usage Plan에 설정한 클라이언트별·메서드별 스로틀(API 키 기준)
2. 스테이지에 설정한 메서드별 스로틀
3. 계정·리전 단위 스로틀
4. AWS 리전 단위 상한(고객이 바꿀 수 없음)

| 계층 | 기본값 | 조정 |
|---|---|---|
| 계정·리전(HTTP·REST·WebSocket·콜백 합산) | **10,000 RPS**, 토큰 버킷 최대 **5,000** | Service Quotas로 증설 요청 가능 |
| 버스트 용량 | 5,000(위 RPS에 맞춰 AWS가 결정) | **고객이 변경 요청 불가** |
| 소규모 리전 13곳 | 2,500 RPS, 버스트 1,250 | 증설 요청 가능 |
| 스테이지·메서드 | 설정값(계정 상한 이하) | 가능 |
| Usage Plan 클라이언트별 | 설정값(계정 상한 이하) | 가능 |

2,500 RPS·1,250 버스트가 기본인 리전은 케이프타운, 밀라노, 자카르타, UAE, 하이데라바드, 멜버른, 스페인, 취리히, 텔아비브, 캘거리, 말레이시아, 태국, 멕시코 중부입니다. 통합 타임아웃을 29초 위로 올린 API는 짧은 타임아웃·작은 페이로드 API보다 계정 스로틀 증설 폭이 작아질 수 있다고 문서에 적혀 있습니다.

### 4.2 Usage Plan과 API 키 — REST API의 무기

HTTP API에는 없는 기능입니다. Usage Plan은 API 키별로 **스로틀(rate·burst)**과 **쿼터(일·주·월)**를 따로 걸 수 있어, 고객 등급별 한도를 나눌 때 씁니다. 관련 쿼터는 API 키 계정·리전당 10,000개, Usage Plan 계정·리전당 300개, 키당 Usage Plan 10개, 스테이지당 메서드별 스로틀 설정 20개입니다.

```bash
aws apigateway create-usage-plan --name partner-gold \
  --throttle burstLimit=200,rateLimit=100 \
  --quota limit=500000,period=MONTH --api-stages apiId=a1b2c3d4e5,stage=prod

aws apigateway create-api-key --name partner-a --enabled
aws apigateway create-usage-plan-key --usage-plan-id <plan-id> \
  --key-id <key-id> --key-type API_KEY
```

키가 새면 끄거나 플랜을 바꾸면 그만이지만, 키는 인증 수단이 아니라 **한도 식별자**입니다. 인가는 JWT나 Lambda Authorizer로 따로 걸어야 합니다.

### 4.3 타임아웃과 페이로드 한계

| 항목 | REST API | HTTP API |
|---|---|---|
| 페이로드 상한 | 10 MB(조정 불가) | 10 MB(조정 불가) |
| 통합 타임아웃 | 50 ms~**29초**(기본 29초) | **30초 고정** |
| 타임아웃 증설 | Regional·Private 가능, Edge 불가 | 불가 |
| 헤더 크기 | 합계 20,480바이트(private API 8,000) | 요청줄+헤더 10,240바이트 |
| 유휴 연결 타임아웃 | 310초 | — |
| 캐시 가능 응답 크기 | 1 MB(압축 후) | — |

Regional·Private REST API의 통합 타임아웃은 Service Quotas로 올릴 수 있지만, **리전 스로틀 쿼터를 줄여야 하는 비용**이 따를 수 있습니다. Edge-optimized REST API는 29초에서 끊습니다. Lambda 프록시 통합에서 Lambda 실행 시간이 30초여도 게이트웨이가 29초에 먼저 포기하면 클라이언트는 504를 봅니다.

### 4.4 응답 스트리밍 — 29초와 10 MB를 우회하는 방법

2025년 11월 19일 들어온 응답 스트리밍은 통합의 응답 전송 모드를 `STREAM`으로 바꾸면 켜집니다(기본값은 `BUFFERED`).

| 항목 | `BUFFERED`(기본) | `STREAM` |
|---|---|---|
| 지원 API | 모든 API | **REST API만** |
| 통합 유형 | 전체 | `HTTP_PROXY`, `AWS_PROXY`(Lambda 프록시, 프라이빗 HTTP 프록시 포함) |
| 최대 지속 시간 | 29초 | **최대 15분** |
| 유휴 타임아웃 | — | Regional·Private **5분**, Edge **30초** |
| 응답 크기 | 10 MB | 10 MB 초과 가능. 다만 **첫 10 MB 뒤는 2 MB/s로 제한** |
| 스테이지 캐시 | 지원 | **불가** |
| 콘텐츠 인코딩·VTL 응답 변환 | 지원 | **불가**(통합에서 직접 압축) |
| 요청 스트리밍 | — | 지원 안 함 |
| 바이너리 응답 | binaryMediaTypes 설정 필요 | 설정 없이 가능 |
| 과금 | 요청 1건 | 응답을 **10 MB 단위로 올림** |

쓸 만한 곳은 세 가지입니다. 생성형 AI 챗봇의 토큰 스트리밍(TTFB 개선), SSE로 진행률을 보내는 장시간 작업, S3 presigned URL 없이 큰 이미지·영상·음원을 내려보내기입니다. 다만 Edge-optimized 엔드포인트는 유휴 타임아웃이 30초라 스트림이 30초간 조용하면 끊깁니다. 이때는 Regional REST API를 쓰거나, Regional API 앞에 CloudFront를 두고 오리진 응답 타임아웃을 늘립니다.

`STREAM`으로 바꾸면 기존에 지정한 통합 타임아웃 값은 제거되고 기본 5분 스트리밍으로 동작합니다. 더 길게 하려면 `timeoutInMillis`를 최대 900000(15분)까지 다시 지정합니다. 응답 스트리밍은 응답 버퍼링을 전제로 하는 기능(엔드포인트 캐시, 콘텐츠 인코딩, VTL 응답 변환)과 함께 쓸 수 없습니다. 클라이언트나 Lambda 연결이 타임아웃으로 닫혀도 **Lambda 함수가 계속 실행될 수 있고**, HTTP 프록시 통합은 백엔드 헤더를 전부 받기 전까지 상태 코드와 헤더를 보내지 않는다는 점도 알아 둘 만합니다.

```bash
# 응답 전송 모드를 STREAM으로 전환 (재배포 필요)
aws apigateway update-integration \
  --rest-api-id a1b2c3d4e5 \
  --resource-id aaa111 \
  --http-method GET \
  --patch-operations "op='replace',path='/responseTransferMode',value=STREAM"

# Lambda 프록시라면 URI도 스트리밍 호출 경로로 바꾼다
# arn:aws:apigateway:ap-northeast-2:lambda:path/2021-11-15/functions/<function-arn>/response-streaming-invocations
```

```mermaid
flowchart TB
  A["Request arrives"] --> B["1. Usage plan throttle<br/>per client and method"]
  B --> C["2. Stage method throttle"]
  C --> D["3. Account bucket<br/>10,000 RPS, burst 5,000"]
  D -->|"No token"| E["429 Too Many Requests"]
  D -->|"Token granted"| F{"Over 29 s<br/>or over 10 MB?"}
  F -->|"No"| G["BUFFERED<br/>29 s timeout, 10 MB"]
  F -->|"Yes"| H["STREAM mode<br/>up to 15 min"]
```

## 5. 운영·보안 — 로그, 캐시, WAF, TLS 정책, API Portal, MCP

### 5.1 로그와 지표

REST API는 액세스 로그(CloudWatch Logs·Firehose), 실행 로그, X-Ray 추적을 지원하고 HTTP API는 액세스 로그(CloudWatch Logs)와 지표만 지원합니다. 실행 로그를 켜면 JWT Authorizer는 요청마다 **토큰 원문 없이 클레임 요약**을 남깁니다. 데이터 트레이스 로깅은 `Authorization` 헤더를 마스킹하지만 **커스텀 헤더는 가리지 않으므로**, 토큰을 `X-Token` 같은 헤더로 받는 API에서는 데이터 트레이스를 끄는 편이 안전합니다.

| 지표 | 지원 | 의미 |
|---|---|---|
| `Count` | 둘 다 | 요청 수 |
| `4XXError`·`5XXError` | 둘 다(HTTP API는 `4xx`·`5xx`) | 게이트웨이·통합 오류 |
| `Latency`·`IntegrationLatency` | 둘 다 | 전체 지연과 백엔드 지연 |
| `CacheHitCount`·`CacheMissCount` | REST API만 | 스테이지 캐시 적중 |

상세 지표(`DetailedMetricsEnabled`)는 비용이 추가되므로 기본은 스테이지 단위 지표로 시작하고, 필요한 스테이지만 켜는 편이 좋습니다.

### 5.2 REST API 캐시 — 기본 TTL 300초, 1 MB 한계

캐시는 스테이지 단위로 프로비저닝합니다. 기본 TTL은 **300초**, 최대 3600초, `0`이면 꺼집니다. 켜면 **GET 메서드만 기본으로 캐시**되고, 다른 메서드는 메서드 오버라이드로 따로 켜야 합니다. 캐시 가능한 응답은 **압축 후 1 MB**까지이며, 캐시 생성·삭제는 약 4분, 캐시 크기를 바꾸면 기존 캐시 데이터가 모두 삭제됩니다. 적중 여부는 `CacheHitCount`·`CacheMissCount`로 확인하고, CloudFront의 `X-Cache` 헤더로 판단하면 안 됩니다. 캐시 키에는 헤더·쿼리스트링·경로 파라미터를 지정할 수 있고, `Authorization` 헤더를 키에 넣지 않으면 사용자별 응답이 섞일 수 있습니다.

### 5.3 WAF, 리소스 정책, 상호 TLS

- **AWS WAF**는 REST API 스테이지에 직접 연결합니다. HTTP API는 WAF를 직접 지원하지 않으므로, 앞에 CloudFront를 두고 거기서 WAF를 적용해야 합니다.
- **리소스 정책**은 REST API 전용으로, VPC 엔드포인트·소스 IP·계정 단위로 호출을 제한합니다.
- **상호 TLS(mTLS)**는 REST·HTTP API 모두 지원하며, 신뢰 저장소에 최대 1,000개 인증서(총 1 MB)를 둘 수 있습니다.

### 5.4 커스텀 도메인, 라우팅 규칙, TLS 정책

2025년 6월 3일부터 REST API 커스텀 도메인에 **라우팅 규칙**을 쓸 수 있습니다. 요청 헤더(`version: v1`)와 base path(`/users`)를 조합해 특정 스테이지로 보내는 식이라, API 매핑 없이 버전 전환·A/B 테스트를 만들 수 있습니다. 규칙은 API 매핑보다 먼저 평가되고, 도메인당 라우팅 규칙은 50개(증설 가능)입니다. HTTP·WebSocket API는 라우팅 규칙의 대상이 아니고, REST와 HTTP API 매핑이 섞인 도메인에서는 라우팅 규칙을 쓸 수 없습니다. 듀얼 스택(IPv4·IPv6)은 2025년 3월 28일부터 API와 커스텀 도메인 모두 지원합니다.

TLS는 기본 정책부터 확인해야 합니다. 새로 만든 REST API의 기본 보안 정책은 Regional·Edge가 여전히 **`TLS_1_0`**, Private API는 `TLS_1_2`이고, 커스텀 도메인은 `TLS_1_2`입니다. 2025년 11월 19일 추가된 강화 정책은 이름이 `SecurityPolicy_`로 시작합니다.

정책 이름은 모두 `SecurityPolicy_` 접두사가 붙으며(예: `SecurityPolicy_TLS13_1_3_2025_09`), 아래 표에서는 접두사를 생략합니다.

| 정책 이름(`SecurityPolicy_` 생략) | 최소 TLS와 특징 |
|---|---|
| `TLS13_1_3_2025_09` | TLS 1.3 전용(TLS 1.2·1.0 거부) |
| `TLS13_1_3_FIPS_2025_09` | TLS 1.3, FIPS 140 검증 모듈 |
| `TLS13_1_2_PFS_PQ_2025_09` | TLS 1.2, 순방향 비밀성(PFS) + 양자 내성 하이브리드 키 교환 |
| `TLS13_1_2_FIPS_PFS_PQ_2025_09` | TLS 1.2, FIPS + PFS + PQ |
| `TLS13_1_2_2021_06` | TLS 1.2, 기존 강화 정책 |

`SecurityPolicy_` 정책을 쓰려면 **엔드포인트 액세스 모드**를 함께 지정해야 하고, `STRICT`는 요청이 같은 엔드포인트 유형에서 왔는지(Regional·Private은 SNI 호스트 일치, Edge는 CloudFront 도메인 프론팅 보호) 검사합니다. 정책 변경은 약 15분 걸리고, `TLS_1_0`에서 `TLS_1_2`로는 직접 바꿀 수 없습니다. HTTP·WebSocket API는 `TLS_1_2`만 지원하고, API Gateway에서 나가는(egress) 연결은 TLS 1.2만 지원합니다.

### 5.5 API Portal과 API Gateway Portals — 이름이 비슷한 두 제품

| 항목 | API Gateway Portals(2025-11-19) | API Portal(2026-11-23) |
|---|---|---|
| 목적 | 내 API를 고객용 개발자 포털로 게시 | 계정·조직의 API를 자동 발견·평가·문서화 |
| 대상 | API Gateway에 올린 제품 | REST API, ALB, CloudFront |
| 발견 | 없음(직접 구성) | 설정·트래픽 로그 기반, shadow API → managed |
| 보안 태세 | 없음 | 인증·요청 검증·스로틀·TLS·WAF 점검 |
| AI 엔드포인트 식별 | 없음 | MCP·A2A·LLM 기반 엔드포인트 식별 |
| 대상 제외 | — | HTTP·WebSocket API는 발견되지 않음 |
| 요금 | 월 `$125`(PortalProduct 10개, 각 40 엔드포인트 포함), 추가 제품 `$12.50` | 발견 월 `$40`(400개 포함) + 추가 `$0.10`, 문서 포털 월 `$125`(400개 포함) + 추가 `$0.30` |

API Portal은 서울 리전을 포함해 30개 이상 리전에서 쓸 수 있습니다. 첫 활성화 후 인벤토리가 차려지기까지 최대 24시간이 걸리고, 삭제·중단된 API는 약 30일 뒤에 목록에서 빠집니다. `ANY` 메서드나 `{proxy+}` 경로는 설정만으로는 발견되지 않고 실제 트래픽이 있어야 보입니다. 두 제품은 별개라 기존 API Gateway Portal에 게시한 API가 자동으로 API Portal의 managed API가 되지는 않습니다.

### 5.6 REST API를 MCP 도구로 — Bedrock AgentCore Gateway 타깃

2025년 12월 2일부터 REST API의 스테이지를 Amazon Bedrock AgentCore Gateway의 타깃으로 등록할 수 있습니다. AgentCore Gateway가 MCP 요청을 HTTP 요청으로 번역해 주므로, 에이전트는 `tools/list`로 문서를, `tools/call`로 실제 API를 호출합니다. 제약은 다음과 같습니다.

- **퍼블릭 REST API만** 지원하고, 기본 엔드포인트를 비활성화하면 안 됩니다.
- 모든 메서드에 `operationName`이 있거나, 타깃 등록 시 이름 오버라이드를 만들어야 합니다(그 이름이 도구 이름이 됨).
- 아웃바운드 인증은 `API_KEY`, `NO_AUTH`, `GATEWAY_IAM_ROLE`만 가능합니다.
- **Cognito 사용자 풀이나 Lambda Authorizer로 보호한 API는 MCP 클라이언트가 접근할 수 없습니다.**
- API와 AgentCore Gateway가 같은 계정·같은 리전에 있어야 합니다.

## 6. 트러블슈팅 표와 체크리스트

### 6.1 진단 명령

```bash
# Authorizer 테스트 (메서드 스코프는 건너뛴다)
aws apigateway test-invoke-authorizer --rest-api-id a1b2c3d4e5 \
  --authorizer-id <authorizer-id> --headers Authorization="Bearer <token>"

# Lambda Authorizer 캐시 비우기
aws apigateway flush-stage-authorizers-cache --rest-api-id a1b2c3d4e5 --stage-name prod

# VPC Link 상태 확인 (INACTIVE·AVAILABLE)
aws apigatewayv2 get-vpc-link --vpc-link-id <vpc-link-id> --query 'VpcLinkStatus'

# 계정 스로틀 설정 확인
aws apigateway get-account --query 'throttleSettings'

# 4XX·통합 지연 지표 조회
aws cloudwatch get-metric-statistics --namespace AWS/ApiGateway \
  --metric-name IntegrationLatency --dimensions Name=ApiName,Value=orders \
  --start-time 2026-12-31T00:00:00Z --end-time 2026-12-31T01:00:00Z \
  --period 60 --statistics p95
```

### 6.2 증상별 트러블슈팅

| 증상 | 원인 | 해결 |
|---|---|---|
| 다른 경로만 부르면 403 "not authorized to access this resource" | Lambda Authorizer 캐시에 첫 요청 ARN만 담긴 정책 | 와일드카드 `*/*` 정책 반환, 캐시 키 분리, 또는 `flush-stage-authorizers-cache` |
| Authorizer 생성·수정이 실패 | issuer의 discovery 문서에 공인 접근 불가 | `/.well-known/openid-configuration`과 JWKS를 퍼블릭 HTTPS로 노출 |
| 모든 토큰이 401 | `issuer` 설정과 `iss`의 끝 슬래시 불일치 | 토큰을 디코드해 `iss`를 그대로 복사 |
| 새로 발급한 토큰이 간헐적 401 | 클라이언트·게이트웨이 시계 차이 60초 초과 | NTP 동기화 |
| 키 교체 후 401 | `kid` 없음, `defaultAlgorithms`에 알고리즘 누락, 이전 키 즉시 삭제 | `kid` 포함, 알고리즘 추가, 이전 키는 토큰 만료까지 유지 |
| 유효한 토큰인데 403 | `scope`/`scp`에 메서드 스코프 없음, 추가 클레임 불일치(대소문자) | 토큰 디코드해 스코프·클레임 확인, `roles` 클레임은 별도 처리 |
| 토큰을 폐기했는데 계속 통과 | JWT Authorizer는 폐기 확인을 안 함 | 액세스 토큰 수명을 짧게, 필요하면 Lambda Authorizer |
| 간헐적 429 | 계정 10,000 RPS·버스트 5,000 초과, 스테이지·Usage Plan 한도 | 지수 백오프+지터, Service Quotas 증설, 클라이언트별 한도 분리 |
| 약 29초에 504 | 통합 지연이 29초 초과 | Regional·Private 타임아웃 증설 또는 비동기·응답 스트리밍 |
| 413 또는 응답 잘림 | 10 MB 페이로드 상한 | S3 presigned URL, 또는 REST 응답 스트리밍 |
| 스트림이 30초에 끊김 | Edge-optimized 유휴 타임아웃 30초 | Regional REST API 또는 CloudFront 응답 타임아웃 증설 |
| 오랜만에 프라이빗 통합이 503·504 | VPC Link가 `INACTIVE`, ENI 삭제됨 | 몇 분 기다려 재프로비저닝, 상태 알람 설정 |
| 프라이빗 통합 503 지속 | 다른 계정 리소스, 보안 그룹·NACL 미허용, 지원 AZ 밖 서브넷 | 같은 계정 확인, SG 인바운드·서브넷 AZ 점검 |
| HTTP API 프라이빗 통합 경로에 스테이지 이름이 붙음 | HTTP API가 스테이지 접두사를 포함해 전달 | 파라미터 매핑으로 요청 경로를 `$request.path`로 덮어쓰기 |
| 캐시를 켰는데 적중이 0 | GET이 아님, TTL 0, 키 파라미터·인증 헤더, 1 MB 초과 | 메서드 오버라이드 확인, TTL·캐시 키 재설계 |
| WAF 규칙을 HTTP API에 붙이려는데 연결 불가 | HTTP API는 WAF 미지원 | CloudFront를 앞에 두고 WAF를 CloudFront에 연결 |

### 6.3 실무 체크리스트 12항목

1. **요구사항으로 API 종류를 정했는가** — API 키·WAF·캐시·프라이빗 엔드포인트가 필요하면 REST, 아니면 HTTP API.
2. **계량 단위를 계산했는가** — HTTP API 512 KB, REST 응답 스트리밍 10 MB 단위 올림.
3. **토큰 검증만 필요하면 JWT Authorizer를 썼는가** — 커스텀 로직이 있을 때만 Lambda Authorizer.
4. **JWT 설정 값을 확인했는가** — issuer·audience·허용 알고리즘·`kid`·60초 스큐·JWKS 캐시 1시간.
5. **private API여도 OIDC discovery가 공인 접근 가능한가.**
6. **Lambda Authorizer 캐시를 켰다면 정책이 `*/*` 와일드카드인가.**
7. **VPC Link v2 서브넷·보안 그룹을 먼저 확정했는가** — 생성 후 변경 불가.
8. **VPC Link `INACTIVE`(60일 무트래픽)를 알람으로 감시하는가.**
9. **29초·10 MB 한계를 넘는 경로에 응답 스트리밍이나 비동기 패턴을 설계했는가.**
10. **스로틀을 계정 상한과 클라이언트별 한도로 나눴는가** — 버스트는 증설 요청 불가.
11. **REST API 기본 TLS 정책(`TLS_1_0`)을 강화 정책으로 바꿨는가** — 엔드포인트 액세스 모드 포함.
12. **로그·지표·알람(4XX·5XX·IntegrationLatency·VpcLink 상태)을 붙였는가.**

### 6.4 마무리

API Gateway의 결정은 대부분 "기능이 있느냐"보다 "어느 API 종류에서 그 기능이 동작하느냐"에서 갈립니다. JWT Authorizer는 이제 REST API에서도 쓸 수 있고, ALB 프라이빗 통합도 VPC Link v2로 NLB를 걷어냈고, 응답 스트리밍은 29초와 10 MB라는 벽을 열었습니다. 다만 그 기능들은 각자 요금·제약·캐시 함정을 하나씩 데리고 왔습니다. RDS Proxy와 Lambda 콜드 스타트 설계는 [Lambda 콜드 스타트·동시성·RDS Proxy 설계](/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)에서, CloudFront 캐시 키와 OAC는 [CloudFront 실무 설계](/posts/aws-cloudfront-caching-oac-edge-functions-design/)에서, VPC 안팎의 네트워크 비용은 [VPC·NAT Gateway·PrivateLink 설계](/posts/aws-vpc-nat-gateway-privatelink-networking-design/)에서, 인가 정책의 단계별 평가는 [IAM 최소 권한·STS 설계](/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)에서, 토큰 갱신 설계는 [JWT 리프레시 토큰 설계](/posts/jwt-refresh-token-design/)에서 더 깊게 다뤘습니다. 서비스 앞단의 부하를 나누는 설계는 [ECS Fargate 아키텍처 설계](/posts/aws-ecs-fargate-architecture-deployment-scaling-design/), 요청 한도 설계는 [API 속도 제한 설계](/posts/api-rate-limiting-design/), 스트리밍 연결 선택은 [SSE vs WebSocket](/posts/sse-vs-websocket-realtime-design/)와 이어서 읽으면 좋습니다.
