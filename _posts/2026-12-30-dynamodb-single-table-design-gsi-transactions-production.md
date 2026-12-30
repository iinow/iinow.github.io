---
layout: post
title: "AWS DynamoDB 단일 테이블 설계와 실무 최적화 — 파티션 키, GSI, 트랜잭션, Global Tables MRSC까지"
summary: "DynamoDB 단일 테이블 설계를 파티션 키와 핫 파티션, GSI·LSI, 트랜잭션, TTL·Streams, Global Tables MRSC까지 공식 문서 기준으로 정리한 실무 최적화 가이드입니다."
image: /img/og/dynamodb-single-table-design-gsi-transactions-production.png
image_alt: "AWS DynamoDB 단일 테이블 설계와 실무 최적화 — 파티션 키, GSI, 트랜잭션, Global Tables MRSC까지"
category: 개발
lang: ko
ref: dynamodb-single-table-design-gsi-transactions-production
---

<dl class="facts">
  <div><dt>파티션당 쓰기</dt><dd class="long">1,000<small>WCU</small></dd></div>
  <div><dt>GSI 최대</dt><dd class="long">20<small>개</small></dd></div>
  <div><dt>트랜잭션 상한</dt><dd class="long">4<small>MB</small></dd></div>
  <div><dt>MRSC 리전</dt><dd class="long">15<small>개</small></dd></div>
</dl>

DynamoDB를 쓰다가 성능이 무너지는 순간은 대개 대용량 트래픽이 아니라 **테이블을 설계할 때 정한 키 하나**에서 시작됩니다. 파티션 키 하나에 쓰기가 몰리면 테이블 전체 용량이 남아 있어도 그 파티션은 1,000 WCU에서 막히고, GSI 키를 아무 생각 없이 붙이면 베이스 테이블의 쓰기까지 백프레셔로 멈춥니다. 반대로 "DynamoDB는 테이블 하나에 다 넣어야 한다"는 말만 믿고 단일 테이블을 고집하면, 백업·암호화·수명주기가 다른 데이터까지 한 덩어리에 묶이게 됩니다. DynamoDB 설계는 테이블 개수를 정하는 일이 아니라 **접근 패턴을 키와 인덱스로 번역하는 일**입니다.

최근 2년 사이 DynamoDB의 바깥 조건도 꽤 바뀌었습니다. 2024년 11월 14일에는 온디맨드 처리량 가격을 50%, Global Tables 가격을 최대 67% 내렸고(11월 1일 적용), 2025년 6월 30일에는 **Multi-Region Strong Consistency(MRSC)** 가 정식 출시됐습니다. 2025년 11월 19일에는 GSI에 최대 8개 속성의 복합 키가 추가됐고, 2026년 2월 3일에는 계정을 넘어 복제하는 **multi-account global tables**가 나왔습니다. 이 글은 2026년 12월 기준 공식 문서를 바탕으로 단일 테이블 모델링부터 파티션·GSI·용량 모드·트랜잭션·TTL·Streams·Global Tables·운영 체크리스트까지 실무 순서대로 정리합니다.

1. 단일 테이블 vs 다중 테이블 — 모델링의 출발점
2. 파티션 키와 핫 파티션 — Adaptive Capacity, Split for Heat, Write Sharding
3. GSI·LSI·Sparse Index·GSI Overloading — 두 번째 키를 고르는 법
4. 용량 모드·Warm Throughput·Table Class — 비용을 정하는 세 가지 스위치
5. 트랜잭션과 조건부 쓰기 — ACID가 유효한 경계
6. TTL·Streams·Global Tables·운영 — 자동 정리, 복제, 모니터링, 체크리스트 12항목

## 1. 단일 테이블 vs 다중 테이블 — 모델링의 출발점

### 1.1 서비스당 테이블 하나와 Item Collection

AWS 공식 문서는 DynamoDB 스키마의 출발점으로 **단일 테이블 설계(single table design)** 와 **다중 테이블 설계(multi table design)** 두 가지를 제시합니다. 단일 테이블 설계는 여러 엔티티 타입을 테이블 하나에 저장하되, 같은 파티션 키를 가진 아이템 묶음인 **item collection** 안에 관련 데이터를 모아 두고 정렬 키(SK)로 구분하는 패턴입니다. 같은 item collection의 아이템은 물리적으로 가까이 저장되므로, 주문 헤더와 주문 품목처럼 함께 조회하는 데이터를 **한 번의 `Query`로** 읽을 수 있습니다. 문서가 말하는 이 이점은 조인을 애플리케이션이 아니라 키 설계로 미리 해 두는 **머터리얼라이즈드 조인**입니다.

공식 문서가 꼽는 단일 테이블의 장단점은 다음과 같습니다.

| 구분 | 내용 |
|---|---|
| 장점 — 데이터 지역성 | 여러 엔티티를 한 번의 조회로 읽어 왕복 지연을 줄임. 4KB 이하 두 아이템을 한 번에 읽으면 최종 일관성 0.5 RCU, 두 번 조회하면 1 RCU |
| 장점 — 운영 단순화 | IAM 정책·암호화 키·CloudWatch 알람·용량 관리 대상이 테이블 하나로 줄어듦 |
| 장점 — 트래픽 평활화 | 성격이 다른 여러 사용 패턴이 한 테이블에 합쳐져 소비 패턴이 고르게 됨. 프로비저닝 모드의 이용률이 올라감 |
| 단점 — 학습 곡선 | 관계형 모델과 반대로 설계해야 해서 익숙해지기 어려움 |
| 단점 — 공유 제약 | 백업이 all-or-nothing, 암호화가 테이블 전체 공유, Streams에 모든 변경이 흘러감. 항목별 요구가 다르면 불리 |
| 단점 — 클래스·도구 | 콜드 데이터와 핫 데이터가 섞이면 Standard-IA 절감 효과가 줄고, GraphQL 리졸버나 Enhanced Client처럼 엔티티를 클래스로 매핑하는 도구는 같은 응답에 여러 타입이 섞여 다루기 어려움 |

출발점은 명확합니다. 관계형 DB처럼 정규화된 모델을 먼저 만들고 쿼리를 나중에 붙이는 순서가 아니라, **"이 테이블에 물을 질문 목록(접근 패턴)을 먼저 쓰고, 그 질문마다 한 번의 조회로 답할 수 있는 키를 설계"** 해야 합니다. 같은 원리는 [커서 기반 페이지네이션](/posts/cursor-pagination-design/)처럼 DynamoDB의 `LastEvaluatedKey`를 그대로 다음 페이지 커서로 쓰는 패턴에서도 반복됩니다.

### 1.2 언제 다중 테이블이 정답인가

공식 문서는 다중 테이블이 오히려 낫다고 말합니다. **함께 조회할 일이 거의 없는 엔티티**라면 테이블을 나누는 편이 단순하고 안전합니다. 단일 테이블은 만능이 아니라 접근 패턴이 강하게 얽힌 경우의 최적화입니다.

| 상황 | 추천 | 이유 |
|---|---|---|
| 여러 엔티티를 한 번에 조회(주문+품목, 사용자+프로필) | 단일 테이블 | item collection 안에서 한 번의 `Query`로 조인 효과 |
| 분석·집계(OLAP) | 다중 테이블 또는 별도 저장소 | DynamoDB `Scan`은 분석용이 아님. S3 내보내기, Redshift zero-ETL, OpenSearch로 보냄 |
| 엔티티마다 수명주기·보존 기간이 다름 | 다중 테이블 | 테이블별 Standard-IA 적용, 백업·삭제 범위 분리 |
| 팀·보안 경계, 테넌트별 CMK가 다름 | 다중 테이블 | 테이블 단위 IAM·KMS·리소스 정책 경계 |
| 단순 CRUD, 접근 패턴이 적음 | 다중 테이블 | 엔티티당 테이블 하나가 읽고 유지하기 쉬움. GraphQL 리졸버도 1:1 매핑 |
| 접근 패턴이 자주 바뀜 | 다중 테이블 검토 | 키 변경은 데이터 재적재, GSI 추가는 백필. 경계를 좁게 유지 |
| 테이블 하나에 핫 데이터와 콜드 데이터가 섞임 | 분리 검토 | Standard-IA의 절감을 콜드 테이블에만 적용할 수 있음 |

```mermaid
flowchart TB
  A["접근 패턴 정의"] --> B{"여러 엔티티를<br/>한 번에 조회?"}
  B -->|"예"| C{"생명주기와<br/>보안 경계 동일?"}
  B -->|"아니오"| D["다중 테이블 설계"]
  C -->|"예"| E["단일 테이블<br/>+ GSI 오버로딩"]
  C -->|"아니오"| D
  D --> F["엔티티별 테이블<br/>+ 필요한 GSI만"]
```

테이블을 나누는 기준은 "엔티티 개수"가 아니라 **함께 읽히는가(access correlation)** 와 **운영 요구가 같은가** 입니다. 같은 계정 안의 여러 테이블에 최소 권한 정책을 나눠 붙여야 한다면 [AWS IAM 최소 권한과 교차 계정 보안](/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)의 리소스 단위 정책 패턴이 그대로 적용됩니다.

### 1.3 이커머스·SaaS PK/SK 모델링 예시

단일 테이블 하나로 테넌트·사용자·주문·품목·상품·결제를 담는 전형적인 모델을 보겠습니다. `PK`/`SK`가 기본 키이고, `GSI1PK`/`GSI1SK`는 여러 엔티티가 나눠 쓰는 **오버로드된 GSI**입니다.

| 엔티티 | PK | SK | GSI1PK | GSI1SK | 대표 조회 |
|---|---|---|---|---|---|
| 테넌트 | `TENANT#t1` | `META` | – | – | 테넌트 설정 |
| 사용자 | `TENANT#t1` | `USER#u1` | `USER#u1` | `PROFILE` | 테넌트 사용자 목록 |
| 주문 | `ORDER#o1` | `META` | `TENANT#t1` | `ORDER#2026-12-30#o1` | 주문 헤더+품목 |
| 주문 품목 | `ORDER#o1` | `ITEM#i1` | `PRODUCT#p1` | `ORDER#o1` | 상품별 주문 이력 |
| 상품 | `PRODUCT#p1` | `META` | `CATEGORY#books` | `PRODUCT#p1` | 카테고리별 상품 목록 |
| 결제 | `ORDER#o1` | `PAYMENT#v1` | – | – | 주문의 결제 이력 |

이 설계에서 자주 쓰는 접근 패턴은 세 가지입니다.

- **주문 헤더 + 품목**: `Query` `PK = "ORDER#o1"` 한 번으로 `META`와 `ITEM#…`이 정렬 키 순서대로 돌아옵니다.
- **테넌트의 주문 목록**: `GSI1`에서 `GSI1PK = "TENANT#t1"` `begins_with(GSI1SK, "ORDER#")`. 날짜 범위는 `BETWEEN`으로 좁힙니다.
- **상품별 주문 이력**: 같은 `GSI1`에서 `GSI1PK = "PRODUCT#p1"`. 테넌트·상품·카테고리 세 엔티티가 인덱스 하나를 나눠 씁니다.

SK는 단순 접미사가 아니라 **계층이 되는 복합 정렬 키**로 설계합니다. `ORDER#2026-12-30#o1`처럼 상위 구분과 날짜를 앞에 두면 `begins_with`로 "12월 주문" 같은 범위를 문자가 아닌 키 정렬로 읽을 수 있습니다. 아래는 주문 헤더 아이템을 `PutItem`으로 쓸 때의 DynamoDB JSON입니다.

```json
{
  "TableName": "AppTable",
  "Item": {
    "PK": { "S": "ORDER#o1" },
    "SK": { "S": "META" },
    "GSI1PK": { "S": "TENANT#t1" },
    "GSI1SK": { "S": "ORDER#2026-12-30#o1" },
    "entity": { "S": "Order" },
    "status": { "S": "CREATED" },
    "total": { "N": "59000" },
    "version": { "N": "1" },
    "updatedAt": { "S": "2026-12-30T09:00:00Z" }
  },
  "ConditionExpression": "attribute_not_exists(PK)"
}
```

`entity` 속성은 Enhanced Client나 운영 도구가 아이템 타입을 구분할 때 쓰는 보조 필드입니다. 아이템 하나의 최대 크기는 **400 KB**(속성 이름 포함)이고, 속성 이름은 64 KB까지, 중첩 깊이는 32단계까지 허용됩니다. 이 한도가 넘는 문서·이미지·로그 본문은 테이블에 넣지 말고 S3에 두고 키만 저장합니다.

## 2. 파티션 키와 핫 파티션 — Adaptive Capacity, Split for Heat, Write Sharding

### 2.1 파티션 하나의 한계

DynamoDB는 데이터를 **파티션**에 저장하고, 파티션마다 읽기·쓰기 처리량과 크기 상한이 있습니다. 테이블의 프로비저닝 용량이 충분해도 요청이 한 파티션에 몰리면 그 파티션은 `KeyRangeThroughputExceeded`로 제한됩니다. 반대로 읽기와 쓰기는 파티션별로 독립적으로 제한되므로, 같은 파티션이라도 읽기만 막히고 쓰기는 계속 통과할 수 있습니다.

| 항목 | 상한 | 비고 |
|---|---|---|
| 파티션당 읽기 | 3,000 RCU/초 | 최종 일관성 읽기 2회는 1 RCU, 강한 일관성 1회는 1 RCU(4KB 기준) |
| 파티션당 쓰기 | 1,000 WCU/초 | 1 WCU = 1KB 쓰기 1회/초. 트랜잭션 쓰기는 2배 |
| 파티션 크기 | 약 10 GB | 가득 차면 자동 분할 |
| 아이템 크기 | 400 KB | 속성 이름 포함 |
| 파티션 키 / 정렬 키 | 2,048 / 1,024 바이트 | 최소 1바이트 |
| `Query` 응답 크기 | 1 MB | 넘치면 `LastEvaluatedKey`로 이어 읽기 |
| 아이템 컬렉션 크기 | 10 GB | LSI가 있는 테이블에만 적용. LSI가 없으면 여러 파티션으로 분할 |
| 테이블 수 | 리전당 2,500개 | 요청 시 최대 10,000개, 그 이상은 계정 분리 |

아이템 크기는 읽기 단위에 그대로 곱해집니다. 예를 들어 평균 20KB 아이템을 강한 일관성으로 읽으면 한 번에 **5 RCU**를 쓰므로, 파티션 하나에서 동시에 처리할 수 있는 읽기는 초당 약 600회입니다. 400KB짜리 아이템을 핫 파티션에 두면 읽기 1회에 100 RCU가 들어가 30회/초 만에 3,000 RCU 상한에 닿습니다. "작게 자주"가 DynamoDB의 기본 원칙입니다.

### 2.2 Adaptive Capacity와 Split for Heat

파티션 간 트래픽이 고르지 않으면 DynamoDB의 **Adaptive Capacity**가 자동으로 동작합니다. 활성화 설정이 없고 비용도 없습니다. Adaptive Capacity는 두 가지 일을 합니다. 첫째, 핫 파티션에 순간적으로 더 많은 용량을 배분하고(버스트 용량), 둘째, 특정 파티션의 부하가 지속되면 **Split for Heat**로 그 파티션을 둘로 나눠 각각에 용량을 할당합니다. 분할된 파티션에 아이템이 다시 모이지는 않으며, 파티션은 **분할만 되고 병합되지 않습니다**. 오래 높은 용량으로 프로비저닝했다가 낮춘 테이블은 나뉜 파티션을 그대로 유지합니다.

Split for Heat에는 중요한 제약이 두 가지 있습니다.

- **LSI가 있으면 아이템 컬렉션을 쪼갤 수 없습니다.** LSI는 베이스 테이블과 같은 파티션 키를 공유하므로, 같은 PK 아이템들이 물리적으로 한 파티션에 묶여야 합니다. 공식 블로그는 LSI 대신 같은 파티션 키를 가진 GSI를 쓰라고 권합니다.
- **단조 증가하는 정렬 키는 분할이 무의미합니다.** 파티션 키 하나에 타임스탬프처럼 계속 커지는 SK로 쓰면, 어디를 잘라도 새 쓰기는 전부 뒤쪽 파티션으로 갑니다. Split for Heat은 이 패턴을 감지하고 분할하지 않으므로, 그 파티션 키의 쓰기는 영원히 **1,000 WCU** 상한에 묶입니다. GSI도 같아서, 카디널리티 낮은 GSI 파티션 키에 증가하는 SK를 두면 GSI 쓰기 제한이 베이스 테이블 쓰기로 전파됩니다.

공식 블로그의 표현처럼, 파티션 키에 임의의 정렬 키를 쓰면 그 파티션 키가 사실상 무제한 WCU를 낼 수 있습니다. 반대로 시간순 키는 분할 이득이 없습니다.

```mermaid
flowchart TB
  A["한 파티션에 쓰기 집중"] --> B{"Split for Heat<br/>분할 이득?"}
  B -->|"있음"| C["파티션 분할<br/>용량 2배"]
  B -->|"없음"| D["1,000 WCU 상한 유지"]
  D --> E["Write Sharding<br/>접미사 #0~#9"]
  E --> F["Scatter-Gather<br/>N개 Query 후 병합"]
```

### 2.3 Write Sharding 패턴

쓰기 핫 키를 분산하는 정석은 **Write Sharding**입니다. 파티션 키(또는 GSI 파티션 키) 뒤에 0부터 N-1까지의 샤드 접미사를 붙여 하나의 논리 키를 N개의 물리 파티션으로 나눕니다.

- **샤드 번호 계산**: `hash(대상 ID) % N` 또는 무작위. 같은 사용자의 이벤트 목록처럼 나중에 모아 봐야 하는 데이터는 해시 기반, 단순 카운터는 무작위로 충분합니다.
- **쓰기**: 각 요청은 샤드 하나(`SHARD#3` 등)로 들어가기 때문에 파티션 하나당 쓰기 양이 N분의 1로 줄어듭니다.
- **읽기(Scatter-Gather)**: N개 샤드를 각각 `Query`한 뒤 애플리케이션에서 병합합니다. N번의 쿼리가 각각 RCU를 쓰고, 프로비저닝 모드에서는 순간 병렬 읽기를 받을 용량이 필요합니다. 문서는 병렬 실행 시 프로비저닝 용량과 비용 영향을 확인하라고 권합니다.
- **트레이드오프**: 샤드를 늘리면 쓰기 상한이 올라가지만 읽기 호출 수와 비용이 함께 늘어납니다. 기본값 10개 정도에서 시작해 쓰기 지표를 보고 조정합니다.

```json
{
  "TableName": "AppTable",
  "Item": {
    "PK": { "S": "USER#u1" },
    "SK": { "S": "EVENT#2026-12-30T09:00:00Z#e-8f21" },
    "GSI1PK": { "S": "EVENT_SHARD#3" },
    "GSI1SK": { "S": "2026-12-30T09:00:00Z#e-8f21" },
    "type": { "S": "ORDER_PAID" },
    "shard": { "N": "3" }
  }
}
```

위 예시는 `GSI1PK = hash(userId) % 10`으로 정한 샤드에 이벤트를 적재하고, "최근 1시간 이벤트"를 조회할 때 10개 샤드를 `GSI1PK = EVENT_SHARD#n AND GSI1SK BETWEEN :from AND :to`로 병렬 조회해 합칩니다. 인기 상품의 재고·조회수 카운터처럼 단일 아이템에 쓰기가 몰리는 경우도 같은 방법을 씁니다. 카운터 아이템 10개에 나눠 더하고, 정확한 합계는 주기적으로 계산하거나 Streams로 집계합니다.

### 2.4 핫 파티션 신호와 대응

CloudWatch에서 `WriteKeyRangeThroughputThrottleEvents`(또는 `ReadKeyRangeThroughputThrottleEvents`)가 올라가고 `ThrottledRequests`의 `ThrottlingReason`이 `KeyRangeThroughputExceeded`라면 파티션 단위 제한입니다. 테이블 전체 `ConsumedWriteCapacityUnits`가 한도에 닿지 않았는데 쓰기가 튕기면 이 신호를 먼저 봅니다. Split for Heat이 몇 분 안에 자동으로 해결하는 경우도 있으므로, 일시적 스로틀링이 짧게 끝나는지 먼저 확인하고 지속되면 아래 대응 중 하나를 고릅니다.

| 핫 파티션 원인 | 증상 | 대응 |
|---|---|---|
| 시간순·자동 증가 키로 쓰기 집중 | 한 파티션에 1,000 WCU 고정 상한 | Write Sharding, 무작위 접미사 |
| 카디널리티 낮은 파티션 키(`STATUS#OPEN` 등) | GSI 쓰기 스로틀, 베이스까지 백프레셔 | 키에 날짜·샤드·테넌트 조합 |
| 인기 아이템 하나에 트래픽 집중 | 특정 PK만 스로틀 | 샤드 카운터, 아이템 분할 |
| LSI가 있는 테이블 | 아이템 컬렉션 분할 불가, 10GB 제한 | LSI를 GSI로 교체 |
| 너무 큰 아이템(수십~수백 KB) | 적은 요청으로 RCU/WCU 소진 | 속성 분리, S3 오프로드, 압축 |
| 프로비저닝 과다 후 축소 | 파티션 수가 줄지 않음 | 처음부터 예상치에 맞게 프로비저닝 |

## 3. GSI·LSI·Sparse Index·GSI Overloading — 두 번째 키를 고르는 법

### 3.1 GSI vs LSI 비교

보조 인덱스는 기본 키 외의 속성으로 조회하기 위한 구조입니다. **GSI(Global Secondary Index)** 는 베이스 테이블과 다른 파티션 키·정렬 키를 가질 수 있고, **LSI(Local Secondary Index)** 는 베이스 테이블과 같은 파티션 키에 다른 정렬 키 하나를 붙입니다. 실무에서는 LSI를 피하고 GSI를 쓰는 것이 거의 항상 맞습니다.

| 항목 | GSI | LSI |
|---|---|---|
| 개수 기본 쿼터 | 테이블당 20개(요청 시 조정) | 테이블당 5개(조정 불가) |
| 생성 시점 | 테이블 생성 후 온라인 추가 가능 | 테이블 생성 시에만 |
| 키 구성 | 파티션 키 + 선택 정렬 키(자유) | 베이스와 같은 파티션 키 + 다른 정렬 키 1개 |
| 읽기 일관성 | 최종 일관성만 | 강한 일관성 지원 |
| 프로젝션 안 된 속성 | GSI에서 베이스 테이블 조회 불가 | 베이스 테이블에서 자동 fetch(지연·비용 증가) |
| 용량 | 인덱스 별도 RCU/WCU, 쓰기 백프레셔 존재 | 베이스 테이블 용량 공유 |
| 아이템 컬렉션 크기 제한 | 해당 없음 | PK당 10 GB 제한 |
| Split for Heat | 지원 | 아이템 컬렉션 분할을 막음 |
| MRSC Global Tables | 지원(GSI 읽기는 최종 일관성) | 미지원 |
| 저장 비용 | 인덱스 아이템 별도 과금 | 베이스와 함께 과금 |

GSI는 데이터 동기화가 **비동기·최종 일관성**입니다. 베이스 테이블에 쓰면 보통 1초 미만에 반영되지만 장애 시 지연될 수 있으므로, GSI 조회 결과가 최신이 아닐 수 있다고 가정해야 합니다. GSI 조회는 `Query`와 `Scan`만 되고 `GetItem`·`BatchGetItem`은 쓸 수 없습니다. 인덱스 키 속성은 최상위 `String`/`Number`/`Binary`만 가능하고, 베이스 테이블에 쓸 때 인덱스 키 속성의 타입이 스키마와 다르면 `ValidationException`이 납니다.

프로젝션은 `KEYS_ONLY`·`INCLUDE`·`ALL` 중 고릅니다. 기본 키와 인덱스 키는 항상 포함되고, `INCLUDE`로 지정한 비키 속성은 테이블의 모든 보조 인덱스 합계 **100개**를 넘을 수 없습니다(같은 이름을 두 인덱스에 넣으면 2개로 셉니다). `ALL`은 저장·쓰기 비용이 가장 큽니다.

### 3.2 Sparse Index와 GSI Overloading

**Sparse Index**는 GSI의 기본 동작을 그대로 이용한 패턴입니다. 아이템에 인덱스 키 속성이 없으면 그 아이템은 인덱스에 기록되지 않습니다. 그래서 인덱스 키 속성을 **조건을 만족하는 아이템에만** 넣어 두면 인덱스 크기와 쓰기·읽기 비용을 크게 줄일 수 있습니다. 공식 문서의 예가 "미배송 주문"입니다. 주문에 `isOpen` 속성을 두고 출고할 때 삭제하면, `isOpen`을 키로 가진 인덱스에는 열린 주문만 남습니다.

**GSI Overloading**은 하나의 인덱스에 서로 다른 엔티티의 키 값을 섞어 넣는 패턴입니다. 1.3절의 `GSI1PK`/`GSI1SK`가 그대로 오버로딩입니다. `TENANT#t1`은 주문 목록을, `PRODUCT#p1`은 상품별 주문 이력을, `CATEGORY#books`는 카테고리 상품을 돌려줍니다. 엔티티 타입마다 GSI를 따로 만들지 않아도 되므로 인덱스 수와 쓰기 비용을 아낍니다.

```json
{
  "TableName": "AppTable",
  "Item": {
    "PK": { "S": "ORDER#o1" },
    "SK": { "S": "META" },
    "GSI1PK": { "S": "OPEN#TENANT#t1" },
    "GSI1SK": { "S": "2026-12-30T09:00:00Z#o1" },
    "status": { "S": "OPEN" }
  }
}
```

`status`가 `SHIPPED`로 바뀔 때 `UpdateExpression`으로 `REMOVE GSI1PK, GSI1SK`를 실행하면 이 주문은 "열린 주문" 인덱스에서 사라집니다. `GSI1PK = "OPEN#TENANT#t1"` 조회는 열린 주문만, 최근 순으로 돌려줍니다. 인덱스 크기가 작아진 만큼 인덱스 쓰기 WCU와 조회 RCU가 함께 줄어듭니다.

### 3.3 GSI 쓰기 비용과 온라인 인덱스 생성

GSI는 읽기 비용만 늘리는 게 아니라 **베이스 테이블 쓰기 경로에 직접 얹힙니다**. 베이스 테이블에 아이템을 쓰면 해당 GSI에도 함께 쓰이고, GSI 쓰기 용량이 부족하면 그 백프레셔가 베이스 테이블 쓰기를 스로틀합니다. 공식 문서는 프로비저닝 모드에서 GSI의 쓰기 용량을 베이스 테이블의 쓰기 용량과 **같거나 크게** 잡으라고 권합니다.

| 쓰기 동작 | GSI 쓰기 횟수 |
|---|---|
| 새 아이템에 인덱스 키 속성이 있음 | 1회 추가 |
| 인덱스 키 속성 값이 A에서 B로 변경 | 2회(삭제 + 추가) |
| 인덱스 키 속성 삭제 | 1회(삭제) |
| 인덱스 키 속성은 그대로, 프로젝션 속성만 변경 | 1회(갱신) |
| 인덱스 키도 프로젝션 속성도 아님 | 0회 |
| 인덱스에 없는 아이템에 키가 다시 생김 | 1회 추가 |

인덱스 아이템 저장 크기는 베이스 기본 키 + 인덱스 키 + 프로젝션 속성 + **아이템당 100바이트 오버헤드**입니다. 인덱스 아이템이 1KB를 넘으면 쓰기 WCU도 비례해 커집니다. 키를 바뀌는 속성으로 잡으면 같은 업데이트가 GSI에 2회 쓰기로 과금된다는 점도 기억해야 합니다.

기존 테이블에 GSI를 추가할 때는 DynamoDB가 베이스 테이블을 읽으며 백필을 수행합니다. 온라인으로 진행되어 테이블을 멈추지 않지만, 백필 동안 쓰기 용량을 소비하고 스로틀될 수 있습니다. 콘솔·CloudWatch의 `OnlineIndexPercentageProgress`, `OnlineIndexConsumedWriteCapacity`, `OnlineIndexThrottleEvents`로 진행 상황과 영향을 봅니다. 기본 쿼터로는 베이스 테이블이 **50 TB**를 넘으면 allowlist 없이 GSI를 만들 수 없습니다. 테이블의 쓰기 용량이 크거나 핫 파티션이 있는 상태라면 백필 전에 GSI 쓰기 용량을 먼저 올려 둡니다.

```mermaid
flowchart TB
  A["PutItem · UpdateItem"] --> B["베이스 테이블 쓰기"]
  B --> C{"GSI 키 속성<br/>존재?"}
  C -->|"아니오"| D["GSI 쓰기 없음<br/>Sparse Index"]
  C -->|"예"| E["GSI에 비동기 쓰기<br/>키 변경 시 2회"]
  E --> F{"GSI 쓰기 용량<br/>충분?"}
  F -->|"예"| G["완료 · 수백 ms 내 반영"]
  F -->|"아니오"| H["베이스 쓰기까지<br/>백프레셔로 제한"]
```

### 3.4 멀티 속성 GSI 키와 최근 변화

2025년 11월 19일부터 GSI는 파티션 키와 정렬 키에 각각 최대 4개 속성, 합계 최대 **8개 속성**의 복합 키를 쓸 수 있습니다. 예를 들어 파티션 키를 `(tenantId, region)`, 정렬 키를 `(round, bracket, matchId)`로 정의하면 `TOURNAMENT#WINTER#SEASON#NA` 같은 합성 문자열을 직접 만들지 않아도 됩니다. 조회할 때는 파티션 키 속성을 모두 equality로 지정하고, 정렬 키 속성은 정의 순서대로 앞에서부터 건너뛰지 않고 씁니다. 이미 존재하는 속성으로 인덱스를 만들 수 있어 별도 백필 값 생성이 줄고, 추가 요금은 없습니다.

이 밖에 최근 DynamoDB 기능 변화는 설계 선택에 영향을 줍니다.

| 시점 | 변화 | 설계에 미치는 영향 |
|---|---|---|
| 2024-11-14 | 온디맨드 처리량 50%·Global Tables 최대 67% 가격 인하(11-01 적용) | 대부분 워크로드에서 온디맨드가 기본 선택이 됨 |
| 2025-06-30 | Global Tables MRSC 정식 출시 | 리전 간 강한 일관성이 필요한 테이블의 선택지 |
| 2025-11-19 | GSI 멀티 속성 복합 키(최대 8속성) | 합성 키 문자열·백필 없이 자연 속성으로 인덱스 |
| 2026-02-03 | multi-account global tables(MREC 전용) | 계정 격리·DR 경계로 복제 |
| 2026-08-05 | 벡터 검색 정식 출시(`SearchVectors`, 벡터 인덱스) | 임베딩을 같은 테이블에 두고 유사도 검색 |
| 2026-11-05 | Bulk Put Items(S3 → 기존 테이블) | 대량 적재를 애플리케이션 쓰기와 분리 |

벡터 인덱스는 테이블당 기본 5개(요청 시 최대 20개)이고 GSI 쿼터를 함께 사용합니다. 차원은 최대 4,096, `SearchVectors`의 `TopK`는 최대 100입니다. 기존 DynamoDB 애플리케이션에 임베딩 컬럼을 하나 더하는 정도라면 별도 벡터 저장소를 두지 않아도 됩니다.

## 4. 용량 모드, Warm Throughput, Table Class — 비용을 정하는 세 가지 스위치

### 4.1 On-Demand vs Provisioned

DynamoDB의 과금과 확장은 **용량 모드(capacity mode)** 에서 출발합니다. 공식 문서는 온디맨드를 기본이자 대부분의 워크로드에 권장되는 옵션으로 설명합니다.

| 항목 | On-Demand | Provisioned |
|---|---|---|
| 과금 | 요청 단위: RRU(4KB 읽기), WRU(1KB 쓰기) | 시간당 프로비저닝한 RCU·WCU |
| 기본 테이블 쿼터 | 40,000 RRU + 40,000 WRU | 40,000 RCU + 40,000 WCU |
| 기본 계정 쿼터 | 해당 없음 | 80,000 RCU + 80,000 WCU |
| 새 테이블 초기 성능 | 초당 12,000 읽기, 4,000 쓰기 | 프로비저닝 값에 따라 |
| 확장 특성 | 직전 피크의 2배까지 즉시 수용. 30분 안에 2배를 넘으면 스로틀 가능 | Auto Scaling, 증가는 빠르고 감소는 시간당 제한 |
| 최대 상한 설정 | `OnDemandMaxReadRequestUnits`·`WriteRequestUnits`로 테이블별 상한 지정 가능 | 프로비저닝 값 자체가 상한 |
| 전환 | Provisioned → On-Demand는 24시간 롤링 창에 4회까지 | On-Demand → Provisioned는 언제든 |
| 최소 단위 | – | 테이블·GSI당 1 RCU / 1 WCU |

용량 단위 계산은 두 모드가 같습니다.

- **읽기**: 1 RCU(또는 RRU) = 4KB 이하 아이템 1회 강한 일관성 읽기/초, 또는 2회 최종 일관성 읽기/초. 4KB를 넘으면 올림 배수.
- **쓰기**: 1 WCU(또는 WRU) = 1KB 이하 아이템 1회 쓰기/초. 1KB를 넘으면 올림 배수.
- **트랜잭션**: 읽기·쓰기 모두 **2배**를 소비합니다. 실패해 취소된 트랜잭션도 시도한 아이템만큼 소비합니다.
- **GSI 읽기**: 최종 일관성만 가능하므로 4KB당 0.5 RCU.

새 온디맨드 테이블은 초당 12,000 읽기·4,000 쓰기에서 시작하고, 트래픽이 늘면 직전 피크의 2배까지 즉시 받습니다. 예를 들어 피크가 초당 50,000 강한 읽기였던 테이블은 다음에는 100,000까지 바로 받습니다. 다만 피크를 넘어서는 증가가 **30분 안에** 일어나면 스로틀될 수 있으므로, 예정된 대규모 행사는 Warm Throughput으로 미리 예열하거나 트래픽 증가를 30분 이상에 걸쳐 올립니다.

프로비저닝 모드의 감소는 하루 단위로 제한됩니다. 하루(UTC 기준)를 4회의 감소로 시작해 매시간 1회씩 추가되며, 최대 보유량은 4회입니다. 즉 온전한 하루에 최대 27회까지 감소할 수 있고, 테이블과 GSI의 감소 한도는 분리되어 있지만 한 요청에서 둘 다 줄이다가 하나라도 한도를 넘으면 요청 전체가 거부됩니다.

### 4.2 Warm Throughput

**Warm Throughput**은 테이블과 GSI가 "지금 즉시" 받을 수 있는 읽기·쓰기 양입니다. 모든 테이블과 GSI에 기본으로 제공되고, 과거 사용량에 따라 DynamoDB가 자동으로 조정하므로 조회와 자동 증가에는 비용이 없습니다. 새 온디맨드 테이블의 기본선은 초당 4,000 WCU·12,000 RCU 수준이고, 프로비저닝 테이블은 프로비저닝 값에 따라 달라집니다. Warm Throughput을 수동으로 올리는 것을 **사전 예열(pre-warming)** 이라 합니다.

| 항목 | 내용 |
|---|---|
| 과금 시점 | 기본값은 무료. 수동으로 올릴 때만 현재 값과 새 값의 차이에 대해 1회성 요금 |
| 요율(us-east-1 예) | 읽기 1단위당 $0.00013(RCU 요율), 쓰기 1단위당 $0.00065(WCU 요율) |
| 계산 예 | 12,000 → 100,000 읽기 단위로 올리면 88,000 × $0.00013 = **$11.44** |
| 되돌리기 | 한 번 올린 Warm Throughput은 내릴 수 없음 |
| Global Tables | 설정이 모든 복제본에 동기화되고 **모든 리전에서 각각 과금** |
| Witness 리전 | rWCU·저장·복제 전송 요금 없음 |
| 적용 클래스 | Standard와 Standard-IA 모두 동일 |

예를 들어 12,000 RCU·4,000 WCU인 테이블을 100,000 RCU·40,000 WCU로 예열하면 추가분 88,000 RCU와 36,000 WCU에 대해 us-east-1 기준 약 $11.44 + $23.40 = $34.84의 1회성 요금이 붙습니다(리전 요율과 실제 차이에 따라 달라짐). 런치나 세일처럼 수십 배의 순간 트래픽이 예고된 경우에만 쓰고, 평소 트래픽은 온디맨드 자동 확장에 맡기는 편이 비용이 낮습니다. Global Tables에서는 한 리전에서 예열해도 모든 복제본이 같은 값으로 예열되고 각 리전에서 과금되므로 리전 수를 곱해 계산해야 합니다.

### 4.3 Table Class — Standard vs Standard-IA

**Table Class**는 저장 비용과 처리량 비용 사이의 비율을 바꾸는 스위치입니다. 새 테이블의 기본값은 **DynamoDB Standard**입니다.

| 항목 | DynamoDB Standard | DynamoDB Standard-IA |
|---|---|---|
| 저장 비용 | 기준 | 약 **60% 낮음** |
| 읽기·쓰기 비용 | 기준(IA보다 약 20% 낮음) | 약 **25% 높음** |
| 성능·내구성 | 동일 | 동일 |
| 전환 | 30일당 2회 | 30일당 2회 |
| 예약 용량 | 지원 | 미지원 |
| 리전 | 모든 리전 | 중국 리전·GovCloud 제외 |
| 적합한 경우 | 저장 비용이 월 비용의 약 50% 이하 | 저장 비용이 월 비용의 약 50% 이상, 쓰기·읽기보다 보관이 중심 |

판단 기준은 간단합니다. 월 비용에서 저장이 절반을 넘고 갱신·조회 빈도가 낮으면 Standard-IA가 이깁니다. 애플리케이션 로그, 오래된 주문 이력, 지난 시즌 데이터가 대표적입니다. 반대로 갱신이 잦은 운영 테이블에 IA를 적용하면 처리량 비용 25% 증가가 저장 절감을 덮습니다. 단일 테이블 하나에 핫 데이터와 콜드 데이터를 섞어 두면 IA의 이점을 살리기 어렵다는 점도 공식 문서가 짚는 단일 테이블의 단점입니다. 비용 최적화 전반은 [AWS VPC 네트워킹과 비용 최적화](/posts/aws-vpc-nat-gateway-privatelink-networking-design/)처럼 서비스별 트래픽 경로를 같이 보는 편이 좋습니다.

## 5. 트랜잭션과 조건부 쓰기 — ACID가 유효한 경계

### 5.1 조건부 쓰기의 기본

조건부 쓰기는 DynamoDB에서 정합성을 지키는 가장 값싼 도구입니다. `PutItem`·`UpdateItem`·`DeleteItem`에 `ConditionExpression`을 붙이면 조건이 참일 때만 쓰기가 실행되고, 거짓이면 `ConditionalCheckFailedException`(HTTP 400)이 납니다. 이 실패는 `ConditionalCheckFailedRequests` 지표에 잡히지만 `UserErrors`에는 포함되지 않습니다.

- **삽입 전용(insert-only)**: `attribute_not_exists(PK)`로 같은 키를 두 번 만들지 못하게 합니다. 결제 요청이나 웹훅 처리의 기본 방어선입니다.
- **낙관적 잠금(optimistic locking)**: 아이템에 `version` 속성을 두고 `SET version = version + :one ... ConditionExpression: version = :expected`로 갱신합니다. 동시에 같은 아이템을 수정한 두 요청 중 뒤늦은 하나는 실패하고 재시도합니다. 읽고-수정하고-쓰기의 경합을 다루는 방법으로는 분산 락([분산 락 설계](/posts/distributed-lock-design/))보다 DynamoDB에서는 이 패턴이 비용·지연 모두 유리합니다.
- **조건 실패 이유 확인**: 트랜잭션에서는 `CancellationReasons`에 아이템별 사유가 오고, 일반 `ConditionalCheckFailedException`에서 실패한 아이템의 이전 값을 보려면 `ReturnValuesOnConditionCheckFailure = ALL_OLD`를 지정합니다.

아래는 주문 생성 시 같은 주문 ID를 다시 만들지 못하게 하는 `PutItem` 요청입니다.

```json
{
  "TableName": "AppTable",
  "Item": {
    "PK": { "S": "ORDER#o1" },
    "SK": { "S": "META" },
    "entity": { "S": "Order" },
    "status": { "S": "CREATED" },
    "version": { "N": "1" },
    "total": { "N": "59000" }
  },
  "ConditionExpression": "attribute_not_exists(PK)",
  "ReturnValuesOnConditionCheckFailure": "ALL_OLD"
}
```

### 5.2 TransactWriteItems·TransactGetItems 규칙

DynamoDB 트랜잭션은 `TransactWriteItems`(최대 100개 `Put`·`Update`·`Delete`·`ConditionCheck`)와 `TransactGetItems`(최대 100개 `Get`)로 구성됩니다. 공식 문서의 제약을 그대로 정리하면 다음과 같습니다.

| 항목 | 규칙 |
|---|---|
| 아이템 수 | 트랜잭션당 최대 **100개**의 서로 다른 아이템 |
| 요청 크기 | 요청 본문 최대 **4 MB**. 조건 실패 시 실패 아이템의 저장 크기 합도 4MB를 넘으면 `TransactionCanceledException` 대신 `ValidationException` |
| 같은 아이템 중복 | 같은 트랜잭션에서 같은 아이템에 두 액션 불가(`ConditionCheck` + `Update` 불가) |
| 범위 | 같은 AWS 계정·같은 리전의 테이블만. 리전을 넘는 트랜잭션 불가 |
| 인덱스 | 트랜잭션에서 인덱스 대상은 지정 불가 |
| 격리 수준 | 트랜잭션 간, 그리고 트랜잭션과 단건 `PutItem`·`UpdateItem`·`DeleteItem`·`GetItem` 사이는 직렬화 가능(serializable). `BatchGetItem`·`Query`·`Scan`과는 read-committed |
| 충돌 | 다른 트랜잭션과 충돌하면 `TransactionCanceledException` + `CancellationReasons`. 일반 쓰기가 진행 중 트랜잭션과 충돌하면 `TransactionConflictException`. `TransactionConflict` 지표가 증가 |
| 재시도 | SDK는 `TransactionCanceledException`을 자동 재시도하지 않음. `TransactionInProgressException`은 기본 재시도 |
| 용량 | 각 아이템에 준비·커밋 2회 쓰기/읽기 → **2배 소비**. 조건 실패로 취소된 트랜잭션도 시도한 만큼 소비 |
| 멱등성 | `ClientRequestToken`은 요청 완료 후 **10분**까지 유효. 10분 뒤 같은 토큰은 새 요청으로 처리. 창 안에 다른 파라미터로 같은 토큰을 쓰면 `IdempotentParameterMismatch` |
| Streams | 같은 트랜잭션의 레코드가 서로 다른 시점에 도착하고 다른 트랜잭션 레코드와 섞일 수 있음. 소비자가 원자성을 가정하면 안 됨 |
| 백업·내보내기 | 전파 중에 백업·내보내기를 하면 트랜잭션 일부만 담길 수 있음 |
| DAX | 지원. `TransactWriteItems`는 DAX를 통과하고, 응답 후 캐시 채우기용 `TransactGetItems`가 추가 RCU를 소비 |

```json
{
  "TransactItems": [
    {
      "Update": {
        "TableName": "AppTable",
        "Key": {
          "PK": { "S": "ORDER#o1" },
          "SK": { "S": "META" }
        },
        "UpdateExpression": "SET #s = :paid, version = version + :one",
        "ConditionExpression": "version = :expected AND #s = :created",
        "ExpressionAttributeNames": { "#s": "status" },
        "ExpressionAttributeValues": {
          ":paid": { "S": "PAID" },
          ":created": { "S": "CREATED" },
          ":one": { "N": "1" },
          ":expected": { "N": "1" }
        }
      }
    },
    {
      "Put": {
        "TableName": "AppTable",
        "Item": {
          "PK": { "S": "ORDER#o1" },
          "SK": { "S": "PAYMENT#v1" },
          "status": { "S": "APPROVED" },
          "amount": { "N": "59000" }
        },
        "ConditionExpression": "attribute_not_exists(SK)"
      }
    },
    {
      "ConditionCheck": {
        "TableName": "AppTable",
        "Key": {
          "PK": { "S": "ORDER#o1" },
          "SK": { "S": "STOCK#p1" }
        },
        "ConditionExpression": "available >= :qty",
        "ExpressionAttributeValues": { ":qty": { "N": "1" } }
      }
    }
  ],
  "ClientRequestToken": "pay-order-o1-20261230"
}
```

같은 작업을 AWS SDK for Java 2.x로 옮기면 다음과 같습니다. `ClientRequestToken`을 넘기고 `TransactionCanceledException`에서 `CancellationReasons`를 직접 분기하는 부분이 핵심입니다.

```java
import java.util.List;
import java.util.Map;
import software.amazon.awssdk.services.dynamodb.DynamoDbClient;
import software.amazon.awssdk.services.dynamodb.model.AttributeValue;
import software.amazon.awssdk.services.dynamodb.model.Put;
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItem;
import software.amazon.awssdk.services.dynamodb.model.TransactWriteItemsRequest;
import software.amazon.awssdk.services.dynamodb.model.TransactionCanceledException;
import software.amazon.awssdk.services.dynamodb.model.Update;

public class OrderPayment {
  private final DynamoDbClient ddb = DynamoDbClient.create();

  public void markPaid(String orderId, int expectedVersion) {
    var orderKey = Map.of(
        "PK", AttributeValue.fromS("ORDER#" + orderId),
        "SK", AttributeValue.fromS("META"));

    var updateOrder = TransactWriteItem.builder().update(Update.builder()
        .tableName("AppTable")
        .key(orderKey)
        .updateExpression("SET #s = :paid, version = version + :one")
        .conditionExpression("version = :expected AND #s = :created")
        .expressionAttributeNames(Map.of("#s", "status"))
        .expressionAttributeValues(Map.of(
            ":paid", AttributeValue.fromS("PAID"),
            ":created", AttributeValue.fromS("CREATED"),
            ":one", AttributeValue.fromN("1"),
            ":expected", AttributeValue.fromN(Integer.toString(expectedVersion))))
        .build()).build();

    var putPayment = TransactWriteItem.builder().put(Put.builder()
        .tableName("AppTable")
        .item(Map.of(
            "PK", AttributeValue.fromS("ORDER#" + orderId),
            "SK", AttributeValue.fromS("PAYMENT#v" + expectedVersion),
            "status", AttributeValue.fromS("APPROVED")))
        .conditionExpression("attribute_not_exists(SK)")
        .build()).build();

    try {
      ddb.transactWriteItems(TransactWriteItemsRequest.builder()
          .clientRequestToken("pay-" + orderId + "-" + expectedVersion)
          .transactItems(List.of(updateOrder, putPayment))
          .build());
    } catch (TransactionCanceledException e) {
      // SDK does not retry this. Inspect CancellationReasons and decide.
      throw new IllegalStateException("cancelled: " + e.cancellationReasons(), e);
    }
  }
}
```

### 5.3 BatchWriteItem vs TransactWriteItems

이름이 비슷해 자주 헷갈리지만 동작은 전혀 다릅니다. `BatchWriteItem`은 대량 적재용이고, `TransactWriteItems`는 업무 정합성용입니다.

| 항목 | BatchWriteItem | TransactWriteItems |
|---|---|---|
| 원자성 | 없음. 일부만 성공할 수 있고 실패분은 `UnprocessedItems`로 반환 | all-or-nothing |
| 허용 동작 | `Put`·`Delete`만. `UpdateItem` 불가 | `Put`·`Update`·`Delete`·`ConditionCheck` |
| 조건식 | 지원하지 않음 | 아이템별 조건식 |
| 상한 | 25개 요청, 16 MB | 100개 아이템, 4 MB |
| 용량 | 일반 쓰기와 같음 | 2배 |
| 실패 처리 | `UnprocessedItems`를 지수 백오프로 재시도 | `TransactionCanceledException`은 재시도 금지, 사유를 보고 직접 분기 |
| 용도 | 대량 적재, 벌크 백오프 | 주문-결제-재고처럼 함께 커밋해야 하는 업무 |

### 5.4 Global Tables와 트랜잭션 경계

트랜잭션의 ACID 보장은 **쓰기를 호출한 리전 안에서만** 유효합니다. 공식 문서는 Global Tables에서 리전 간 트랜잭션을 지원하지 않는다고 명시합니다. 예를 들어 us-east-2와 us-west-2 복제본이 있는 Global Table에 us-east-1에서 `TransactWriteItems`를 하면, 변경은 소스 리전에서 커밋된 뒤 복제되므로 다른 리전에서는 **일부만 반영된 중간 상태**가 보일 수 있습니다. 여러 아이템의 일관된 스냅샷이 필요하면 `TransactGetItems`로 함께 읽어야 합니다.

특히 MRSC Global Tables는 **트랜잭션 자체를 지원하지 않습니다**. `TransactWriteItems`·`TransactGetItems`를 호출할 수 없고, TTL과 LSI도 지원하지 않습니다. MRSC를 선택하기 전에 이 제약을 기능 요구와 대조해야 합니다.

트랜잭션 밖의 정합성 문제도 함께 설계합니다. 요청 재시도에 대한 멱등성은 `ClientRequestToken`이 10분만 유효하므로 그보다 긴 창이 필요하면 별도 멱등성 레코드를 테이블에 남깁니다([멱등성 키 설계](/posts/idempotency-key-design/)). 트랜잭션 커밋 뒤 외부 시스템에 알림·발송·인덱싱을 해야 한다면 Streams를 이벤트 소스로 삼아 [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/)으로 함께 묶습니다.

## 6. TTL·Streams·Global Tables·운영 — 자동 정리, 복제, 모니터링, 체크리스트 12항목

### 6.1 TTL 규칙과 함정

**TTL(Time to Live)** 은 아이템에 만료 시각을 둬서 수명이 지난 데이터를 자동으로 지우는 기능입니다.

- 만료 시각 속성은 **Number 타입의 Unix epoch 초**여야 합니다. 문자열이나 다른 타입이면 TTL은 그 아이템을 무시합니다.
- 만료된 아이템은 보통 **며칠 안에**(API 문서는 일반적으로 이틀 이내) 비동기로 삭제되며, 이 삭제는 **WCU를 소비하지 않습니다**. 다만 즉시 지워지는 것이 아닙니다.
- 만료 시각이 지났지만 아직 삭제되지 않은 아이템은 `GetItem`·`Query`·`Scan`에 **그대로 반환**됩니다. 조회 결과에서 걸러내려면 `FilterExpression`으로 `ttl > now`를 걸어야 합니다. `FilterExpression`은 읽은 뒤에 걸러지므로 RCU는 걸러지기 전 양 기준으로 과금됩니다.
- 삭제 대기 중인 만료 아이템도 갱신할 수 있습니다. TTL 속성을 미래로 바꾸거나 지우면 그 아이템은 더 이상 만료 대상이 아닙니다.
- TTL을 켜고 끄는 `UpdateTimeToLive`는 **테이블당 1시간에 한 번**입니다. 활성화 후 완전히 반영되기까지 약 1시간이 걸리고, 그 사이 같은 테이블에 다시 호출하거나, TTL이 이미 켜진 테이블에 다른 속성명으로 다시 켜려 해도 `ValidationException`이 납니다. 이미 켜졌다는 오류는 설정이 되어 있다는 확인으로 처리합니다.
- TTL을 끄면 약 30분 동안 삭제가 계속될 수 있고, 백업에서 복원한 테이블은 TTL을 다시 설정해야 합니다. 속성명은 대소문자를 구분합니다.
- **MRSC Global Tables는 TTL을 지원하지 않습니다.** MREC Global Table에서 TTL 삭제가 발생하면 원본 리전 삭제는 WCU를 쓰지 않지만, 복제된 삭제는 다른 복제본 리전에서 rWCU(프로비저닝) 또는 rWRU(온디맨드)로 과금됩니다.

TTL 삭제를 Streams로 받아 아카이브·정산에 쓰는 패턴도 흔합니다. 이때 TTL 삭제 레코드는 사용자 삭제와 구분하도록 `userIdentity.type = "Service"`, `userIdentity.principalId = "dynamodb.amazonaws.com"`이 설정됩니다. 단, Global Table에서는 TTL이 실행된 리전의 레코드에만 `userIdentity`가 붙고 복제된 다른 리전에서는 이 필드로 식별할 수 없습니다. Lambda 이벤트 소스 매핑에 거는 필터는 다음과 같습니다.

```json
{
  "Filters": [
    {
      "Pattern": "{\"userIdentity\":{\"type\":[\"Service\"],\"principalId\":[\"dynamodb.amazonaws.com\"]}}"
    }
  ]
}
```

Streams 자체의 유지 범위는 **24시간**이고, 레코드는 아이템 단위로 순서가 보장됩니다. Lambda는 기본적으로 열린 샤드마다 함수 인스턴스 하나가 순서대로 처리하고, `ParallelizationFactor`(최대 10)로 동시성을 올려도 같은 아이템의 순서는 유지합니다. 단일 리전 비-글로벌 테이블은 샤드당 동시 리더 2개까지 설계할 수 있지만, 글로벌 테이블은 샤드당 리더를 1개로 제한하도록 공식 문서는 권합니다.

### 6.2 Global Tables — MREC vs MRSC

Global Tables의 현재 버전은 `2019.11.21 (Current)`이고, 99.999% 가용성 SLA를 제공하는 멀티 리전 액티브-액티브 복제입니다. 일관성 모드는 **MREC(멀티 리전 최종 일관성)** 와 **MRSC(멀티 리전 강한 일관성)** 두 가지이며, 기본값은 MREC입니다. 한 Global Table에 서로 다른 모드의 복제본을 섞을 수 없고, 모드를 제자리에서 바꿀 수도 없습니다. 다른 모드로 가려면 복제본을 단일 리전 테이블로 되돌린 뒤 새로 만들어야 합니다.

| 항목 | MREC | MRSC |
|---|---|---|
| 복제 방식 | 비동기, 백그라운드 | 각 아이템 변경을 **다른 리전 하나에 동기 복제**한 뒤 쓰기 성공 응답 |
| 충돌 해결 | last-writer-wins | 같은 아이템 동시 수정 시 `ReplicatedWriteConflictException`, 재시도 |
| 읽기 일관성 | 다른 리전 읽기는 최종 일관성 | 기본은 최종 일관성, `ConsistentRead=true`로 강한 일관성. 조건식도 최신 버전 기준 |
| RPO | 0보다 큼 | 승인된 쓰기 기준 **RPO 0** |
| 참여 리전 | 2개 이상, 리전 제약 없음 | **정확히 3개** 리전(복제본 3개 또는 복제본 2개 + Witness), 2026-09 기준 15개 리전 중 선택 |
| 지연 | 쓰기·강한 읽기 지연 낮음 | 리전 간 통신만큼 쓰기·강한 읽기 지연 증가 |
| TTL | 지원(복제 삭제는 rWCU/rWRU 과금) | **미지원** |
| 트랜잭션 | 리전 안에서만, 리전 간 불가 | **미지원** |
| LSI | 지원(복제 쓰기 단위 소비) | 미지원 |
| GSI | 지원 | 지원(읽기는 최종 일관성) |
| Streams | 복제에 사용 | 복제에 사용하지 않음. 활성화 시 같은 아이템 갱신 순서는 복제본 간 일치 |
| `ReplicationLatency` 지표 | 발행 | 발행하지 않음 |
| 가용성 동작 | 복제 지연만큼 최신성 차이 | 다른 참여 리전(복제본 또는 Witness) 하나와 통신 가능할 때만 쓰기·강한 읽기. 아니면 최종 일관성 읽기만 |
| 계정 | 동일 계정 / 멀티 계정(MREC) | 동일 계정만 |
| Witness 비용 | – | Witness는 rWCU·저장·복제 전송 요금 없음 |

MRSC의 지원 리전은 2026년 9월 23일 확대되어 15개입니다: us-east-1, us-east-2, us-west-2, ca-central-1, eu-west-1, eu-west-2, eu-west-3, eu-central-1, eu-north-1, eu-south-2, ap-northeast-1(도쿄), ap-northeast-2(서울), ap-northeast-3(오사카), ap-south-1(뭄바이), ap-southeast-1(싱가포르). 이 중 **임의의 3개**를 고를 수 있고, 대륙을 넘는 조합도 허용됩니다. Witness 리전은 계정에 테이블로 나타나지 않고 `DescribeTable`의 `GlobalTableWitnesses`·`ReplicaStatus`로 상태를 확인합니다.

복제본이 3개든 2개+Witness든, MRSC의 가용성 단위는 **과반이 아닌 "다른 참여 리전 하나"** 입니다. 활성 복제본은 다른 참여 리전(복제본 또는 Witness) 하나와 통신할 수 있으면 쓰기와 강한 읽기를 계속 처리하고, 고립되면 최종 일관성 읽기만 제공합니다. 장애 리전이 돌아오면 자동으로 따라잡으며, 따라잡기가 끝나기 전까지 그 복제본의 쓰기·강한 읽기는 재시도 가능한 서버 오류로 실패하고 최종 일관성 읽기만 데이터를 돌려줍니다. 리전 격리 장애를 미리 시험하려면 AWS Fault Injection Service의 DynamoDB Global Tables 동작을 사용합니다. 이 실험 중에는 최종 일관성 읽기는 가능하지만 요금 모드·용량 변경 같은 테이블 설정 갱신은 막힙니다.

단일 리전 테이블을 MRSC로 바꾸는 것은 데이터가 있어도 가능합니다. 원본 리전에서 `UpdateTable`에 `MultiRegionConsistency=STRONG`과 새 복제본 2개(또는 복제본 1개+Witness)를 지정하면 DynamoDB가 원본을 유지한 채 복제본을 만들고 데이터를 복사합니다. 요청 후 몇 분 안에 원본 테이블이 MRSC 수준의 쓰기·강한 읽기 지연을 갖게 되며, 이 지연은 전환이 끝난 뒤에도 유지됩니다. 데이터 복사는 테이블 크기에 따라 몇 시간 걸릴 수 있고, 그동안 원본은 비트랜잭션 읽기·쓰기를 계속 처리합니다. 새 복제본이 `ACTIVE`가 되기 전에는 장애 조치 대상으로 쓰면 안 됩니다. 진행 중인 전환은 새 복제본이 `CREATING`일 때만 되돌릴 수 있고, 완료된 MRSC에는 복제본을 추가하거나 하나만 삭제할 수 없습니다.

가격 면에서는 2024년 11월 1일부터 멀티 리전 복제 쓰기 요금이 단일 리전 쓰기와 같아졌습니다. 복제 쓰기 단위 **rWCU/rWRU는 단일 리전 WCU/WRU와 같은 가격**이고, Global Table 복제 사이의 리전 간 데이터 전송 요금은 따로 붙지 않습니다. rWCU/rWRU 요금은 복제본이 있는 **모든 리전에 각각** 부과됩니다. MRSC와 MREC의 복제 쓰기 단위 요금 구조는 같고, Witness 리전만 면제됩니다. 2026년 2월 3일 출시된 **multi-account global tables**는 각 복제본을 서로 다른 계정과 리전에 두는 모델로, MREC만 지원합니다. 복제본마다 `GlobalTableSettingsReplication`을 `ENABLED`로 두고, 리소스 기반 정책으로 다른 계정의 합류를 허용합니다. `ReplicationLatency` 지표도 발행합니다.

```mermaid
flowchart TB
  A["다중 리전 필요"] --> B{"RPO 0과<br/>강한 읽기?"}
  B -->|"아니오"| C["MREC<br/>비동기 · LWW"]
  B -->|"예"| D{"TTL·트랜잭션<br/>사용?"}
  D -->|"예"| E["MRSC 불가<br/>단일 리전 유지"]
  D -->|"아니오"| F["MRSC<br/>정확히 3개 리전"]
  F --> G["복제본 3개 또는<br/>복제본 2개 + Witness"]
```

### 6.3 모니터링 지표와 진단

DynamoDB는 CloudWatch로 테이블·GSI·Global Table 지표를 보냅니다. 아래 지표들은 1분 단위로 집계됩니다: `ConditionalCheckFailedRequests`, `ConsumedReadCapacityUnits`, `ConsumedWriteCapacityUnits`, `ReadThrottleEvents`, `WriteThrottleEvents`, `ThrottledRequests`, `TransactionConflict`, `SystemErrors`, `UserErrors`, `SuccessfulRequestLatency`, `TimeToLiveDeletedItemCount` 등.

| 지표 | 의미와 주의점 |
|---|---|
| 소비 용량 | `ConsumedReadCapacityUnits`·`ConsumedWriteCapacityUnits`는 실제 소비한 용량입니다. `TableName` 차원에는 GSI가 빠지므로 GSI는 `GlobalSecondaryIndexName` 차원으로 따로 보고, 쓰기의 `Source` 차원으로 `Customer`와 `GlobalTable`(복제 쓰기)을 구분합니다 |
| 스로틀 요청 | `ThrottledRequests`는 스로틀된 요청 수입니다. `ThrottlingReason`으로 `KeyRangeThroughputExceeded`(파티션), 프로비저닝 한도, 온디맨드 최대 한도를 구분합니다 |
| 용량 한도 이벤트 | `ReadThrottleEvents`·`WriteThrottleEvents`는 용량 한도에 걸린 이벤트입니다. 파티션 단위는 `ReadKeyRangeThroughputThrottleEvents`·`WriteKeyRangeThroughputThrottleEvents`, 온디맨드 상한은 `ReadMaxOnDemandThroughputThrottleEvents`, 계정 한도는 `ReadAccountLimitThrottleEvents`입니다 |
| 조건 실패 | `ConditionalCheckFailedRequests`는 조건식이 거짓이었던 쓰기 수입니다. HTTP 400이지만 `UserErrors`에는 잡히지 않으므로 정상 흐름(중복 요청 차단)인지 오류인지 구분합니다 |
| 트랜잭션 충돌 | `TransactionConflict`는 트랜잭션 충돌로 실패한 아이템 단위 요청 수입니다. 증가하면 같은 아이템을 동시에 만지는 핫 키나 트랜잭션 범위를 줄입니다 |
| 복제 지연 | `ReplicationLatency`는 다른 리전 복제본에 도달하기까지의 지연입니다. MREC·multi-account에서 발행되고 **MRSC는 발행하지 않습니다** |
| 온라인 인덱스 | `OnlineIndexPercentageProgress`·`OnlineIndexThrottleEvents`는 GSI 생성 백필 진행률과 스로틀입니다. 기존 테이블에 인덱스를 추가할 때만 나옵니다 |
| TTL 삭제 | `TimeToLiveDeletedItemCount`는 TTL로 삭제된 아이템 수입니다. TTL이 실제로 동작하는지 확인합니다 |
| KDS 복제 | `AgeOfOldestUnreplicatedRecord`·`FailedToReplicateRecordCount`는 Kinesis Data Streams 복제 지연과 실패입니다. KDS 스트리밍을 쓸 때 봅니다 |
| 장애 주입 | `FaultInjectionServiceInducedErrors`는 AWS FIS 실험으로 유발된 오류입니다. 장애 시험 중 정상 오류와 구분합니다 |

DynamoDB의 진단은 "어느 한도에 걸렸는가"를 좁히는 순서가 빠릅니다. (1) `ThrottledRequests`와 `ThrottlingReason`에서 종류를 확인하고, (2) 파티션 단위라면 핫 파티션 해결책(2장)을, 프로비저닝 한도라면 용량 증설·Auto Scaling을, 온디맨드 상한이라면 `OnDemandMaxReadRequestUnits`·`WriteRequestUnits` 설정을 봅니다. (3) 조건 실패·트랜잭션 충돌은 오류율이 아니라 정상 흐름일 수 있으므로 호출자의 재시도 정책과 함께 봅니다. (4) Global Table은 `ReplicationLatency`와 `PendingReplicationCount`로 복제 상태를 봅니다(MRSC는 `ReplicationLatency`가 없으므로 요청 지연과 `FaultInjectionServiceInducedErrors`를 함께 봅니다).

### 6.4 안티패턴과 대안

| 안티패턴 | 증상 | 대안 |
|---|---|---|
| 목록 조회에 `Scan` + `FilterExpression` | 테이블 전체를 읽고 걸러 RCU 폭증 | 접근 패턴에 맞는 GSI·복합 키로 `Query` |
| 시간순·단조 증가 SK에 쓰기 집중 | 1,000 WCU 파티션 상한, Split for Heat 무력 | Write Sharding, 무작위 접미사, 샤드 카운터 |
| GSI를 엔티티마다 따로 만듦 | 20개 쿼터 압박, 쓰기 비용 배수 | Sparse Index + GSI Overloading |
| LSI 사용 | 10GB 아이템 컬렉션 제한, 분할 차단, MRSC 불가 | 같은 파티션 키의 GSI로 대체 |
| `ALL` 프로젝션 남발 | 인덱스 저장·쓰기 비용 큼 | `KEYS_ONLY`/`INCLUDE`, 꼭 필요한 속성만 |
| 트랜잭션을 크게 묶음 | 2배 용량·충돌·4MB 실패 | 꼭 함께 커밋해야 하는 아이템만, 나머지는 분리 |
| `BatchWriteItem`으로 정합성 기대 | 부분 성공·조건식 불가 | 업무 정합성은 `TransactWriteItems`, 대량은 `BatchWriteItem` + `UnprocessedItems` 재시도 |
| TTL을 즉시 삭제로 가정 | 만료 아이템이 조회에 계속 나옴 | `FilterExpression`으로 `ttl > now`, TTL 지연(며칠) 수용 |
| 400KB에 가까운 아이템 | 한 번의 읽기로 수십 RCU | 큰 속성 분리, S3 오프로드 |
| 프로비저닝을 크게 올렸다 내림 | 파티션이 병합되지 않아 비효율 유지 | 예상치 기반으로 적정 시작, Auto Scaling |
| MREC에 트랜잭션 정합성 기대 | 다른 리전에서 부분 반영 관측 | 리전 간 트랜잭션 불가 전제, `TransactGetItems` 스냅샷 |
| MRSC를 TTL·트랜잭션과 함께 설계 | 기능 미지원으로 재설계 | 6.2 비교표로 사전 확인 |

### 6.5 실무 체크리스트 12항목

| # | 확인 항목 |
|---|---|
| 1 | 접근 패턴 목록을 먼저 쓰고, 그 질문마다 한 번의 조회로 답하는 PK·SK를 정했는가 |
| 2 | 파티션 키 카디널리티와 최대 파티션 쓰기(1,000 WCU/초)를 계산했는가 |
| 3 | 단조 증가 정렬 키에 쓰기가 몰리지 않는가. 몰리면 Write Sharding을 적용했는가 |
| 4 | LSI를 쓰지 않고, 아이템 컬렉션 10GB 제약과 Split for Heat 차단을 피했는가 |
| 5 | GSI는 오버로딩·Sparse Index로 최소화했고, 기본 쿼터 20개 안에 있는가 |
| 6 | GSI 쓰기 용량이 베이스 테이블 이상이고, GSI 쓰기 스로틀의 베이스 백프레셔를 모니터링하는가 |
| 7 | 프로젝션을 `KEYS_ONLY`/`INCLUDE`로 최소화하고, 비키 속성 100개 합계 한도를 지켰는가 |
| 8 | 용량 모드(온디맨드 기본, 프로비저닝 필요 여부)와 전환 한도(24시간 4회)를 고려했는가 |
| 9 | 피크 행사는 Warm Throughput으로 예열했고, 1회성 비용(리전별·Global Table 복제본별)을 산정했는가 |
| 10 | 콜드 데이터 분리와 Standard-IA 적용(30일 2회 전환, 예약 용량 미지원)을 검토했는가 |
| 11 | 트랜잭션의 100개·4MB·2배 소비·같은 아이템 중복 불가를 지키고, `ClientRequestToken`과 `CancellationReasons` 분기를 넣었는가 |
| 12 | TTL 만료 조회 필터, TTL 삭제 식별(`userIdentity`), Streams 24시간 보존, 모니터링 지표와 알람을 갖췄는가 |

### 6.6 마무리

DynamoDB 단일 테이블 설계의 핵심은 "테이블 하나"가 아니라 **접근 패턴 → 키 → 파티션 분포 → 인덱스 → 비용**의 순서를 지키는 것입니다. 파티션당 1,000 WCU와 Split for Heat의 한계를 알고 키를 고르면 핫 파티션은 설계 단계에서 대부분 걸러집니다. GSI는 오버로딩과 Sparse Index로 줄이고, 용량 모드는 온디맨드를 기본으로 두고 예열과 테이블 클래스로 비용을 다듬습니다. 정합성이 필요한 곳에는 조건부 쓰기와 트랜잭션을 쓰되 2배 용량·4MB·리전 경계를 전제로 하고, 다중 리전이 필요하면 MREC와 MRSC의 기능 차이(TTL·트랜잭션·LSI 미지원, 정확히 3개 리전)를 먼저 표로 확인합니다. 이 순서만 지키면 DynamoDB는 "빠른 키-값 저장소"가 아니라 예측 가능한 비용과 지연을 내는 운영 데이터베이스로 쓸 수 있습니다.
