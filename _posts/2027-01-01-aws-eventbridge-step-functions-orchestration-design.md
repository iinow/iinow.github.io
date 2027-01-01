---
layout: post
title: "AWS EventBridge와 Step Functions 실무 설계 — 2026년 신규 커스텀 버스, Pipes·Scheduler, JSONata·TestState까지"
summary: "2026년 신규 EventBridge Custom Event Bus와 Classic, Pipes·Scheduler, Step Functions Standard·Express, Distributed Map, JSONata, TestState를 공식 문서로 정리한 실무 설계 가이드입니다."
image: /img/og/aws-eventbridge-step-functions-orchestration-design.png
image_alt: "AWS EventBridge와 Step Functions 실무 설계 — 2026년 신규 커스텀 버스, Pipes·Scheduler, JSONata·TestState까지"
category: 개발
lang: ko
ref: aws-eventbridge-step-functions-orchestration-design
---

<dl class="facts">
  <div><dt>신규 버스 보관</dt><dd>365<small>일</small></dd></div>
  <div><dt>Classic 재시도</dt><dd>185<small>회</small></dd></div>
  <div><dt>100만 전환</dt><dd>$25</dd></div>
  <div><dt>Pipes 100만 요청</dt><dd>$0.40</dd></div>
</dl>

2026년 9월 24일, Amazon EventBridge에 오랜만에 큰 변화가 생겼습니다. 기존 커스텀 버스 곁에 **enhanced Custom event bus**(이하 신규 Custom Event Bus)가 추가되고, 기존 버스는 `Custom event bus - classic`으로 이름이 바뀌었습니다. 새 버스는 AWS RAM으로 계정 여러 개에 공유되고, 이벤트를 1~365일 보관하며, `EventGroupId` 안에서 순서를 보장하고, 게시 시점에 중복을 제거합니다. CLI가 `aws events`에서 `aws eventsv2`로 갈라졌다는 점도 마이그레이션에서 자주 걸리는 부분입니다.

같은 시기 Step Functions 쪽도 실무 감각을 바꾼 기능이 쌓였습니다. JSONata와 워크플로 변수(2024년 11월 공개)는 상태 사이 데이터 전달을 단순하게 만들었고, 2025년 11월 20일 강화된 **TestState API**는 배포 없이 상태와 오류 처리를 단위 테스트할 수 있게 했습니다. Pipes와 Scheduler는 2026년 5월 SDK API 액션 619개를 더하며 "글루 코드와 cron Lambda"를 줄이는 방향으로 넓어졌습니다.

이 글은 2026년 12월 말~2027년 1월 초 공식 문서(EventBridge 사용자 가이드·요금 페이지·What's New, Step Functions 개발자 가이드·요금 페이지, Scheduler 가이드)를 교차 확인해, 실무에서 순서대로 마주치는 여섯 가지 결정을 정리합니다. 달러 금액은 특별한 말이 없으면 미국 동부(버지니아 북부, `us-east-1`) 기준이고, 신규 버스는 출시 리전에 서울이 없으므로 CLI 예제는 도쿄(`ap-northeast-1`)를 씁니다.

1. 버스 4종과 2026년 9월 신규 Custom Event Bus — 요금·쿼터·출시 리전
2. 신규 버스 실전 패턴 — PutRawEvents, 필터, FIFO, 중복 제거, JSONata 변환, DLQ
3. Classic 버스의 한도와 Archive & Replay, 교차 계정 타깃
4. Pipes와 Scheduler — 언제 쓰고 어디서 과금되는가
5. Step Functions — Standard vs Express, Distributed Map, Saga, JSONata·변수, TestState
6. 안티패턴·진단 명령·트러블슈팅 12행·체크리스트 12항목

## 1. 버스 4종과 2026년 9월 신규 Custom Event Bus

### 1.1 버스 네 개를 구분하는 기준

EventBridge에는 이제 이벤트 버스가 네 종류입니다. 이름이 비슷한 "Custom event bus"와 "Custom event bus - classic"이 가장 큰 함정이므로, 콘솔 표시 이름·CLI·라우팅 단위부터 정리합니다.

| 버스 | 라우팅 단위와 특징 |
|---|---|
| 신규 Custom Event Bus | Subscriber 1개 → 타깃 1개. 조직 공용 이벤트 백본. AWS RAM 공유, 1~365일 보관, FIFO, 중복 제거. CLI `aws eventsv2`, 콘솔 이름 `Custom Event Bus` |
| Custom Event Bus - Classic | Rule → 타깃 최대 5개. 2019년부터 쓰던 커스텀 버스. 아카이브·리플레이, 교차 계정 직접 타깃. CLI `aws events` |
| Default 버스 | Rule. 모든 계정에 존재. AWS 서비스 상태 변경(관리) 이벤트 수신. 적재 무료 |
| Partner 버스 | Rule. SaaS 파트너 이벤트 수신 |

신규 버스는 2026년 9월 24일 발표되었고, 기존 API(`aws events`)는 그대로 남아 있습니다. 두 버스는 한 계정·리전에서 나란히 운영할 수 있습니다. 신규 버스는 IAM 이름 공간(`events:`)과 서비스 주체(`events.amazonaws.com`)를 그대로 쓰지만, 리소스 ARN은 `event-busv2/...` 형태이고 버스·구독자 ARN 끝에 EventBridge가 만든 식별자가 붙으므로 **이름이 아니라 ARN 전체를 저장**해야 합니다.

### 1.2 신규 버스가 바꾼 것 — Classic과의 차이

| 기능 | 신규 Custom Event Bus | Custom Event Bus - Classic |
|---|---|---|
| 교차 계정 | AWS RAM으로 버스 공유. 소비 계정이 자기 구독자를 직접 생성 | 버스 정책으로 허용하거나 다른 계정 버스로 전달 |
| 보관 | 버스에 내장. 1~365일(생략 시 1일) | 없음. 보관하려면 Archive 생성 |
| 순서 | 구독자 단위, 이벤트 그룹(`EventGroupId`) 안에서 FIFO | 없음 |
| 리플레이 | 구독자의 시작 위치(`starting position`)로 과거 이벤트 재전달 | Archive에서 Replay |
| 게시 API | `PutEvents`(JSON), `PutRawEvents`(JSON·Avro·Protobuf·원시 바이트) | `PutEvents`(JSON)만 |
| 중복 제거 | 게시 시점. 내용 기반 또는 `DeduplicationId`, 5분 창 | 없음 |
| 라우팅 단위 | 구독자 1개당 필터·변환·타깃 1개 | 규칙 1개당 타깃 최대 5개 |
| 필터 | 스코프 `DATA`·`METADATA`·`SYSTEM_METADATA`, 와일드카드 미지원 | 이벤트 패턴(와일드카드 제한적 지원) |
| 과금 | 전송 데이터량(GB) 기준 | 이벤트 수(64KB 청크) 기준 |

신규 버스에는 **Event source** 리소스도 있습니다. AWS 서비스, SaaS 파트너, 또는 HTTPS로 이벤트를 보내는 외부 시스템(Webhook event source)에서 버스로 이벤트를 끌어옵니다. 외부 웹훅을 받을 때 서명 검증과 재전송 설계는 [웹훅 실무 설계](/posts/webhook-design/)에서 따로 다뤘습니다.

```mermaid
flowchart TD
  Q1{"AWS 서비스 이벤트를 받나?"} -->|"예"| DEF["Default 버스 + 규칙"]
  Q1 -->|"아니오, SaaS 파트너"| PART["Partner 버스 + 규칙"]
  Q1 -->|"아니오, 내 애플리케이션"| Q2{"계정 공유·순서·보관이 필요?"}
  Q2 -->|"예, 지원 리전"| NEW["신규 Custom Event Bus<br/>aws eventsv2"]
  Q2 -->|"아니오 또는 서울 리전"| CLS["Custom Event Bus - Classic<br/>aws events"]
  NEW --> SUB["Subscriber → 타깃 1개"]
  CLS --> RULE["Rule → 타깃 최대 5개"]
```

### 1.3 출시 리전 — 서울은 아직 없다

신규 버스는 출시 시점에 **14개 리전**에서만 제공됩니다. 미국(버지니아 북부·오하이오·오리건), 유럽(아일랜드·프랑크푸르트·스톡홀름·스페인), 아시아 태평양(도쿄·싱가포르·시드니·말레이시아·태국·뭄바이·홍콩)입니다. **서울(`ap-northeast-2`)은 출시 리전에 포함되지 않았습니다.** 서울에서 이벤트 백본을 새로 설계한다면 2027년 1월 기준으로는 Classic 버스나 다른 리전의 신규 버스를 선택해야 합니다. 리전별 제공 여부는 EventBridge 기능 가용성 페이지에서 확인하는 것이 정확합니다.

### 1.4 신규 버스 요금 — 이벤트 수가 아니라 데이터량

신규 버스는 이벤트 건수가 아니라 **전송 데이터량**으로 과금됩니다. 이벤트는 1KB 단위로 **올림**합니다. 300바이트 이벤트도 1KB로 계산합니다.

| 항목 | 단가(us-east-1) | 비고 |
|---|---|---|
| 신규 버스 ingress | 첫 5TB/월 `$0.18`/GB | 5~25TB `$0.12`, 25~125TB `$0.08`, 125TB 초과 `$0.05` |
| 신규 버스 egress | `$0.05`/GB | 구독자마다 과금. 실패 재시도도 다시 과금 |
| 신규 버스 보관 | 첫 24시간 포함, 초과분 `$0.08`/GB-월 | 최대 365일. 보관 연장 비용은 버스 소유자가 부담 |
| 이벤트 평가 | `$0.15`/100만 이벤트 | 내용 기반 중복 제거, JSONata 변환. 64KB 청크 계량. 설정한 경우에만 |
| Classic 커스텀·파트너 이벤트 | `$1.00`/100만 | 64KB 청크당 1이벤트 |
| Classic 관리 이벤트 | 적재 무료 | 다른 계정 서비스로 전달 시 `$1.00`/100만 |
| Classic 교차 계정 전달 | `$1.00`/100만 | 같은 계정 서비스 전달은 무료 |
| Archive 처리·보관 | `$0.10`/GB · `$0.023`/GB-월 | 리플레이는 커스텀 이벤트 요금(`$1.00`/100만) |
| Pipes | `$0.40`/100만 요청 | 64KB 청크당 1요청. 필터 통과분만 |
| Scheduler | 월 1,400만 호출 무료, 초과분 `$1.00`/100만 | 무료 구간은 모든 리전 합산( GovCloud 제외) |
| API destinations | `$0.20`/100만 | 공개·프라이빗(PrivateLink) 동일 |

공식 예시가 이해에 도움이 됩니다. 2KB 이벤트 100만 건을 구독자 2개에 전달하면 ingress 2GB, egress 4GB이므로 `(2GB × $0.18) + (4GB × $0.05) = $0.56`입니다. 같은 예시로 초당 1,000건(월 25.92억 건, 2KB)을 7일 보관·구독자 2개(하나는 JSONata 변환)·전달 실패 1%·기본 재시도 5회 조건에 넣으면 ingress `$922`, egress `$518`, 재시도 egress `$26`, 이벤트 평가 `$778`, 보관 `$83`으로 월 약 **`$2,327`**이 나옵니다. 이벤트 평가(중복 제거 `$0.15`/100만 + JSONata 변환 `$0.15`/100만)가 커지는 구조라서, **중복 제거는 내용 기반 대신 `DeduplicationId`를 쓰고, 변환은 꼭 필요한 구독자에만 거는 것**이 비용 설계의 핵심입니다.

### 1.5 신규 버스 쿼터와 고정 한도

| 항목 | 기본값·한도 |
|---|---|
| 계정·리전당 버스(소유분) | 5개(조정 가능). 공유받은 버스는 미포함 |
| 계정·리전당 이벤트 소스 | 200개(조정 가능) |
| 버스당 구독자 | 10,000개(조정 가능). 공유한 모든 계정 합산 |
| 버스당 이벤트/초 | 500,000(고정). 모든 소스·계정 합산 |
| 이벤트 그룹당 초당 적재 | 1,500(고정). 이벤트 수 + 총 KB 합산 |
| 리소스 정책 크기 | 20,480바이트(조정 가능) |
| 보관 기간 | 1~365일(기본 1일) |
| 구독자 재시도 | 0~185회(기본 5), 최대 이벤트 나이 60~86,400초(기본 300) |
| 배치 | 1~500건, 배치 윈도우 0~300초(기본 0) |
| 타깃 호출 타임아웃 | 1~30초(기본 30). Lambda·Step Functions·API Gateway |
| 게시 요청 | 요청당 엔트리 1~100개, 전체 크기 1MB(초과 시 요청 전체 거부) |
| 중복 제거 창 | 300초(고정) |
| JSONata 식 길이 | 변환식 8,192자, 유니버설 타깃 `Input` 262,144자 |
| 필터 | 최대 3개(스코프당 1개), 합계 4,096바이트, `$or` 조합 1,000개 |
| 운영 한도 | 구독자 필터 변경 24회/24시간, 버스당 동시 생성·삭제 1건, 과거 위치 리플레이 구독자 5개/버스 |

표의 마지막 줄이 실무에서 자주 걸립니다. `CreateSubscriber`·`DeleteSubscriber`는 버스 전체에서 한 번에 하나만 진행되므로 두 번째 호출은 `ConcurrentModificationException`을 받습니다. 인프라 코드로 구독자를 여러 개 한꺼번에 만들 때는 순차 생성과 재시도가 필요합니다. 과거 위치에서 리플레이하는 구독자는 버스당 5개까지만 동시에 존재할 수 있고, 초과하면 `LimitExceededException`이 납니다.

같은 1,500/초 공식을 오해하지 않아야 합니다. **이벤트 수 + 이벤트 크기(KB)** 를 합산한 값이라서, 2KB 이벤트라면 초당 약 500건이 그룹 한도입니다. 고객 ID처럼 잘게 나눈 `EventGroupId`는 문제가 없지만, "전체 순서"를 위해 그룹 하나로 몰면 금방 한도에 닿습니다.

### 1.6 버스 만들기와 구독자 붙이기

신규 버스는 생성 직후 `CREATING` 상태이고, `DescribeEventBus`가 `ACTIVE`를 반환한 뒤에 게시와 구독자 생성을 해야 합니다. 버스 생성 시 보관 기간과 KMS 키를 정합니다.

```bash
BUS_ARN=$(aws eventsv2 create-event-bus \
  --name orders-bus \
  --storage-configuration RetentionPeriodInDays=7 \
  --region ap-northeast-1 \
  --query EventBusArn --output text)

aws eventsv2 wait event-bus-active \
  --event-bus-arn "$BUS_ARN" --region ap-northeast-1
```

구독자는 필터·변환·타깃 하나를 묶은 리소스입니다. 아래는 금액 500 이상 주문만 SQS FIFO 큐로 보내고, 24시간·185회 재시도 후 실패분을 DLQ로 보내는 FIFO 구독자입니다. 큐의 `MessageGroupId`와 `MessageDeduplicationId`는 이벤트의 시스템 메타데이터에서 JSONata 식으로 채웁니다.

{% raw %}
```bash
aws eventsv2 create-subscriber \
  --name orders-to-fifo \
  --event-bus-arn "$BUS_ARN" \
  --type FIFO \
  --filter-configuration '{
    "Filters": [
      { "Scope": "DATA", "Pattern": "{\"detail\":{\"total\":[{\"numeric\":[\">=\",500]}]}}" }
    ]
  }' \
  --invoke-configuration '{
    "TargetArn": "arn:aws:sqs:ap-northeast-1:111122223333:orders.fifo",
    "RoleArn": "arn:aws:iam::111122223333:role/EventBusDeliveryRole",
    "SqsParameters": {
      "MessageGroupId": "{% $events.SystemMetadata.EventGroupId %}",
      "MessageDeduplicationId": "{% $events.SystemMetadata.DeduplicationId %}"
    }
  }' \
  --retry-policy '{"MaxRetryAttempts":185,"MaxEventAgeInSeconds":86400}' \
  --on-failure-configuration '{"Arn":"arn:aws:sqs:ap-northeast-1:111122223333:orders-dlq"}'
```
{% endraw %}

> 위 코드 블록은 Jekyll의 Liquid가 JSONata 구분자를 먼저 해석하지 않도록 raw 블록으로 감쌌습니다. 페이지에는 원래 식이 그대로 보입니다.

## 2. 신규 버스 실전 패턴 — 게시, 필터, 순서, 중복, 변환

### 2.1 PutEvents vs PutRawEvents — 페이로드 모양이 필터와 변환을 결정한다

신규 버스에는 게시 API가 두 개 있습니다. 어느 쪽을 고르느냐가 **구독자 필터와 변환식 작성법을 영구히 결정**하므로 첫 구독자를 쓰기 전에 정해야 합니다.

| 항목 | PutEvents | PutRawEvents |
|---|---|---|
| 페이로드 필드 | `Detail`(JSON 문자열) | `Data`(모든 형식의 바이트) |
| 엔트리 필수 필드 | `Source`, `DetailType` | `Data`, `SystemMetadata.ContentType` |
| 콘텐츠 타입 | EventBridge가 `application/eventbridge+json`으로 설정 | `application/json`·`avro`·`protobuf`·`octet-stream` 중 직접 지정 |
| 사용자 메타데이터 | 없음 | `Metadata` 맵(최대 100키) |
| 순서·중복 입력 | `SystemMetadata.EventGroupId`, `DeduplicationId` | 동일 |
| 쓰는 경우 | JSON이고 Classic과 같은 봉투가 필요할 때 | 원본 페이로드를 그대로 전달하거나 CloudEvents·바이너리를 보낼 때 |

`PutEvents`는 내부적으로 `PutRawEvents` 위의 편의 API입니다. EventBridge가 `Source`·`DetailType`·`Detail`로 JSON 봉투를 만들어 `application/eventbridge+json`으로 저장하므로, 구독자가 보는 필드는 `Data.detail` 아래에 들어갑니다. 반대로 `PutRawEvents`로 구조화 모드 CloudEvents를 보내면 봉투 전체가 `Data`가 되고, 필터는 최상위 `type`·`source`와 `data` 안쪽 필드를 그대로 읽습니다.

{% raw %}
```bash
ENCODED=$(base64 < cloudevent.json | tr -d '\n')

aws eventsv2 put-raw-events \
  --event-bus-arn "$BUS_ARN" \
  --entries "[{
    \"Data\": \"$ENCODED\",
    \"Metadata\": {\"tenant\": \"acme\"},
    \"SystemMetadata\": {
      \"ContentType\": \"application/json\",
      \"EventGroupId\": \"order-42\",
      \"DeduplicationId\": \"evt-001\"
    }
  }]" \
  --region ap-northeast-1
```
{% endraw %}

CloudEvents 내용은 예를 들어 `{"specversion":"1.0","id":"evt-001","source":"/shop/orders","type":"com.shop.order.placed","time":"2027-01-01T04:00:00Z","data":{"orderId":"order-42","total":820}}` 형태입니다. CloudEvents 배열 하나를 한 엔트리로 보내면 라우팅·필터·과금이 이벤트 1건으로 처리되므로, 여러 이벤트는 반드시 엔트리를 나눠 보내야 합니다.

두 API 모두 요청당 1~100개 엔트리를 받고 **엔트리별 결과**(`SuccessCode` 또는 `ErrorCode`)를 순서대로 돌려줍니다. HTTP 200만 보고 넘기면 일부 엔트리 실패를 놓칩니다. `SuccessCode`는 `PUBLISHED` 또는 `DEDUPLICATED`이고, 후자는 중복으로 억제되었다는 뜻이지 오류가 아닙니다. 예외가 하나 있습니다. 요청 전체 크기가 1MB를 넘으면 `InvalidInputException`으로 **요청의 모든 엔트리가 거부**됩니다. 압축해 보내도 디코딩 크기로 세므로 주의해야 합니다.

### 2.2 필터 — 스코프 세 개, AND 결합, 와일드카드 없음

구독자의 `FilterConfiguration`은 필터 목록을 갖고, 각 필터는 `Pattern`(EventBridge 이벤트 패턴 문법의 JSON 문자열)과 `Scope` 하나로 이뤄집니다. 스코프당 필터는 최대 1개, 전체 필터는 **AND**로 결합됩니다. `FilterConfiguration`을 아예 생략하면 버스의 모든 이벤트를 받습니다.

| 스코프 | 검사 대상 | 제약 |
|---|---|---|
| `DATA` | 이벤트 데이터. `PutEvents`면 `detail` 아래 봉투, `PutRawEvents`면 보낸 페이로드 | 와일드카드를 제외한 모든 패턴 연산자 지원 |
| `METADATA` | 게시자가 `PutRawEvents`의 `Metadata`로 넣은 키-값 | 정확 일치만. 배열 값 형태, `prefix`·`numeric`·`exists`·`$or` 불가 |
| `SYSTEM_METADATA` | EventBridge가 채운 필드 | 와일드카드 제외 연산자 지원 |

시스템 메타데이터 필터가 읽을 수 있는 필드는 `ContentType`, `DeduplicationId`, `EventGroupId`, `aws:EventId`, `aws:IngestionTime`, `aws:DeliveryType`입니다. `aws:DeliveryType`은 실시간 전달이면 `LIVE`, 과거 보관분에서 읽으면 `REPLAY`라서, 리플레이 중 멱등성 분기에 쓸 수 있습니다.

Classic 버스와의 차이가 하나 있습니다. **신규 버스 구독자 필터는 와일드카드 매칭을 지원하지 않습니다.** Classic에서 `{"source":[{"prefix":"com.shop."}]}` 같은 패턴으로 규칙을 만들던 팀은 `source`·`detail-type` 목록을 명시하거나, `DATA` 필터의 `prefix` 연산자(와일드카드가 아닌 문자열 연산자)로 바꿔야 합니다. `METADATA` 필터는 `PutEvents` 이벤트에 메타데이터가 없으므로 절대 매칭되지 않습니다.

### 2.3 순서(FIFO)와 중복 제거 — 게시 시점과 전달 시점이 다르다

순서는 **구독자의 속성**이고, 중복 제거는 **게시 시점**에 일어납니다. 이 둘은 설정하는 위치도, 보장하는 범위도 다릅니다.

구독자 `Type`은 `UNORDERED`(기본값, 병렬 전달로 처리량 최대) 또는 `FIFO`입니다. FIFO 구독자는 게시할 때 `SystemMetadata.EventGroupId`로 지정한 그룹 안에서 게시 순서대로 전달합니다. 이벤트 그룹은 **게시한 계정에 속한** 개념이라, 같은 공유 버스에 두 계정이 같은 `EventGroupId`로 게시해도 서로 다른 그룹이 되어 상대 순서는 보장되지 않고 처리량 한도도 공유하지 않습니다.

FIFO 구독자의 함정은 실패할 때 드러납니다. 공식 문서에 따르면 **FIFO 구독자에서 실패한 전달은 그 그룹만이 아니라 모든 이벤트 그룹의 전달을 막습니다**. 한 번의 타깃 호출이 여러 그룹의 이벤트를 담을 수 있고, 그 호출이 실패하면 EventBridge가 담긴 모든 이벤트를 재시도하며 그동안 구독자는 버스에서 다음 이벤트를 읽지 않습니다. "그룹이 다르면 다른 그룹은 계속 흐른다"는 설명은 공식 문서와 다릅니다. 그래서 FIFO 구독자는 재시도 한도(`RetryPolicy`)와 DLQ를 반드시 함께 정하고, Lambda 타깃이면 `InvocationType`을 `REQUEST_RESPONSE`로 둬야 합니다. `EVENT`(비동기 호출)는 Lambda의 비동기 큐에 넘기는 순간까지만 순서가 유지됩니다.

중복 제거는 두 방법 중 하나입니다. 요청에 `DeduplicationConfiguration: {"DeduplicationType":"CONTENT_BASED"}`를 붙이면 EventBridge가 각 엔트리의 내용을 해시해 이미 받은 해시를 억제합니다. 대신 `SystemMetadata.DeduplicationId`에 프로듀서가 이미 가진 멱등성 키를 넣으면 그 키로 억제합니다. 어느 쪽이든 **5분(300초)** 창 안의 중복만 억제하고, 범위는 계정이며 `EventGroupId`가 있으면 그룹 단위입니다. 억제된 엔트리는 `SuccessCode: DEDUPLICATED`로 성공 응답됩니다.

내용 기반 중복 제거에는 두 가지 주의가 있습니다. 첫째, **`Data`와 사용자 `Metadata`가 모두 같아야** 중복으로 봅니다. `Metadata`에 오프셋이나 타임스탬프처럼 엔트리마다 다른 값을 넣으면 모든 엔트리가 고유해져 아무것도 억제되지 않습니다. 둘째, 내용 기반 중복 제거는 **이벤트 평가로 별도 과금**됩니다(`$0.15`/100만). 프로듀서에 키가 이미 있다면 `DeduplicationId`가 더 싸고 정확합니다. 5분 창은 소비자 멱등성을 대신하지 못합니다. 재시도·리플레이·구독자 이전 중에는 같은 이벤트가 다시 전달될 수 있으므로, 소비자 쪽 멱등성 키 설계는 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)를 참고하세요.

```mermaid
sequenceDiagram
  participant P as 주문 서비스
  participant B as 신규 버스
  participant S as FIFO 구독자
  participant L as 정산 Lambda
  participant D as DLQ
  P->>B: PutEvents EventGroupId order-42 DeduplicationId
  B-->>P: PUBLISHED 또는 DEDUPLICATED
  B->>S: DATA 필터 일치 이벤트
  S->>S: JSONata 변환 후 그룹 순서대로 전달
  S->>L: REQUEST_RESPONSE 호출
  L-->>S: Lambda TooManyRequestsException
  S->>L: 재시도 기본 5회 300초
  L-->>S: 재시도 한도 소진
  S->>D: OnFailureConfiguration SQS로 이동
  D-->>S: 실패 원인 기록 errorMessage
```

### 2.4 JSONata 변환 — 변환 오류는 전달 실패다

구독자의 `Transformer.Type`은 `RAW`(기본, 페이로드만), `WITH_METADATA`(이벤트 전체), `JSONATA` 중 하나입니다. JSONata 변환은 `JsonataConfiguration.Expression`에 식을 쓰고, 이벤트 전체는 `$events`로 접근합니다. 식은 최대 8,192자입니다.

중요한 동작은 **구문 검사는 구독자 생성 시, 평가는 전달 시**라는 점입니다. 문법 오류는 생성 때 걸러지지만, 실행 중 예외가 나거나 값을 만들지 못하면 그 이벤트의 **전달이 실패**하고 재시도·DLQ 경로로 갑니다. 실제 이벤트로 미리 시험해 보지 않고 의존하면 안 됩니다. 변환도 이벤트 평가로 과금되므로 모든 구독자가 아니라 변환이 꼭 필요한 구독자에만 붙이는 것이 좋습니다.

### 2.5 구독자의 재시도와 DLQ — 기본값이 Classic과 다르다

마이그레이션에서 가장 위험한 차이는 재시도 기본값입니다. Classic 규칙 타깃은 **24시간·185회**를 기본으로 재시도했지만, 신규 버스 구독자는 **300초·5회**가 기본입니다. 공식 마이그레이션 문서도 "소비자가 장애 중 하루치 재시도를 기대한다면 구독자마다 `MaxEventAgeInSeconds: 86400`, `MaxRetryAttempts: 185`를 설정하고 DLQ를 붙이라"고 경고합니다. 그대로 두면 5분 넘게 실패한 이벤트는 늦게라도 전달되지 않고 DLQ(또는 DLQ가 없으면 유실)로 갑니다.

`OnFailureConfiguration.Arn`으로 지정하는 DLQ는 **Amazon SQS 표준 큐**만 지원합니다. DLQ 레코드의 `errorMessage`는 1,024자로 잘리므로 원인 문자열 전체를 기대하면 안 됩니다. 재시도 한도는 `MaxRetryAttempts` 0~185, `MaxEventAgeInSeconds` 60~86,400초이고 `RetryStrategy`는 기본 `ALL`입니다.

### 2.6 Classic에서 신규 버스로 옮길 때의 매핑

| Classic | 신규 Custom Event Bus |
|---|---|
| 규칙 + 타깃 1개 | 구독자 1개 |
| 규칙 하나에 타깃 5개 | 같은 버스에 구독자 5개 |
| 규칙의 이벤트 패턴 | 스코프 `DATA` 필터(와일드카드 미지원) |
| Input transformer | `Transformer.Type: JSONATA` |
| 타깃 DLQ | 구독자 `OnFailureConfiguration` |
| 타깃 재시도 정책(24시간·185회) | `RetryPolicy`(기본 5회·300초, 명시 설정 필요) |
| Archive와 Replay | 버스 보관 기간 + 구독자 시작 위치 |
| 버스 소유자가 소비자별 규칙 작성 | 소비 계정이 자기 구독자 직접 생성 |
| `events:PutEvents` | `PutEvents` + 비JSON용 `PutRawEvents` |

## 3. Classic 버스의 한도와 Archive & Replay, 교차 계정 타깃

### 3.1 Classic 버스의 주요 한도

신규 버스가 서울에 없고, 기존 워크로드가 대부분 Classic에 있으므로 Classic의 한도는 여전히 실무 기준입니다.

| 항목 | 값 |
|---|---|
| 버스당 규칙 | 300개(af-south-1·eu-south-1만 100개). 조정 가능 |
| 규칙당 타깃 | 5개(고정) |
| 와일드카드 포함 규칙 | 버스당 30개(고정) |
| 계정·리전당 이벤트 버스 | 100개 |
| 이벤트 패턴 크기 | 2,048자 |
| `PutEvents` 초당 한도(서울) | 600 TPS(us-east-1·us-west-2 10,000 TPS) |
| Invocation 초당 한도(서울) | 1,100/s(us-east-1·us-west-2 18,750/s) |
| 타깃 실패 시 재시도 | 기본 24시간·185회, 지수 백오프와 지터 |
| 타깃 DLQ | SQS 큐. `DeadLetterConfig`로 지정 |

서울 리전의 `PutEvents` 한도가 600 TPS로 다른 리전보다 낮다는 점은 부하 테스트에서 자주 드러납니다. 한도에 닿으면 호출이 스로틀링되고 이벤트가 지연되므로, 초당 게시량을 설계할 때 리전별 표를 먼저 확인해야 합니다.

### 3.2 Archive & Replay — 순서는 보장되지 않는다

Classic 버스는 이벤트를 보관하지 않으므로, 과거 이벤트 재처리가 필요하면 **Archive**를 따로 만듭니다. 아카이브는 이벤트 패턴으로 대상을 거를 수 있고, 보관 기간을 정하지 않으면 사실상 무기한 보관합니다. 아카이브당 원본 버스 하나만 연결할 수 있고, 만든 뒤에는 원본 버스를 바꿀 수 없습니다.

리플레이는 같은 계정·리전에서 **동시 10개**까지입니다. 리플레이는 이벤트의 **발생 시각(이벤트 타임)** 기준으로 **1분 간격**으로 처리하며, 아카이브에 들어온 원래 도착 순서를 보장하지 않습니다. 20분 구간을 리플레이하면 첫 1분의 이벤트를 모두 처리한 뒤 다음 분으로 넘어가는 식입니다. 그리고 버스에 도착한 이벤트가 아카이브에 들어가기까지 지연이 있으므로, AWS는 **최소 10분을 기다린 뒤 리플레이**하라고 권장합니다. 방금 끝난 장애 구간을 곧바로 리플레이하면 마지막 이벤트 몇 건이 조용히 빠질 수 있습니다.

리플레이된 이벤트에는 `replay-name` 메타데이터가 붙습니다. 아카이브는 이 필드가 없는 이벤트만 받도록 관리 규칙을 자동으로 만들어 리플레이가 아카이브로 다시 흘러들지 않게 합니다. 리플레이 기록은 90일 뒤 삭제되고, 리플레이해도 아카이브의 이벤트는 지워지지 않습니다. 리플레이는 커스텀 이벤트 게시 요금으로 청구됩니다.

### 3.3 교차 계정 직접 타깃과 IPv6

2025년 1월 21일부터 Classic 버스 규칙은 다른 계정의 SQS·Lambda·Kinesis Data Streams·SNS·API Gateway를 **중간 버스나 Lambda 없이 직접** 타깃으로 삼을 수 있습니다. 조건은 양쪽의 신뢰입니다. 원본 계정 규칙 타깃에는 전달용 IAM 실행 역할이 필요하고, 대상 계정의 리소스에는 그 실행 역할을 허용하는 리소스 기반 정책이 필요합니다. 리소스 정책을 지원하는 타깃만 가능합니다.

2025년 7월 31일부터는 EventBridge 전 서비스(버스, Pipes, Scheduler, Schemas)에 IPv6 듀얼스택 엔드포인트(`events.region.api.aws` 등)가 생겼습니다. 다만 글로벌 엔드포인트는 듀얼스택을 지원하지 않고, SDK를 듀얼스택으로 설정하면 `PutEvents`가 존재하지 않는 주소로 나가 오류가 난다는 문서 주의가 있으니 실제 설정 전에 확인해야 합니다.

## 4. Pipes와 Scheduler — 글루 코드와 cron Lambda 줄이기

### 4.1 EventBridge Pipes — 1:1 포인트 투 포인트

Pipes는 소스 하나에서 타깃 하나로 가는 파이프라인에 **필터 → 보강(선택) → 변환(선택)** 을 붙이는 리소스입니다. 소스는 DynamoDB Streams, Kinesis, Amazon MQ, Amazon MSK, SQS, 셀프 관리형 Apache Kafka(Confluent Cloud, CloudKarafka, Redpanda 포함)입니다. 여러 소비자에 팬아웃해야 하면 버스를, 정해진 시각에 호출하려면 Scheduler를 씁니다.

| 소스 | 파이프 하나의 기본 최대 동시 실행 |
|---|---|
| SQS | 1,250 |
| DynamoDB Streams·Kinesis | `ParallelizationFactor`(1~10) × 샤드 수 |
| Apache Kafka·MSK | 파티션 수(최대 1,000) |
| Amazon MQ | 5 |

파이프 실행 하나는 보강과 타깃 처리를 포함해 **최대 5분**이고 늘릴 수 없습니다. 배치 크기는 소스와 타깃 중 더 작은 쪽을 따릅니다. 예를 들어 Kinesis 소스는 최대 10,000레코드지만 SQS 타깃은 배치 10건이 최대라서, Kinesis→SQS 파이프의 배치 크기는 10을 넘을 수 없습니다. CloudWatch Logs 타깃 10,000, EventBridge 버스 타깃 10, Firehose·Kinesis 타깃 500, SNS·SQS 타깃 10, Lambda와 Step Functions는 고객 정의입니다.

SQS·Kinesis·DynamoDB 소스는 **부분 배치 실패 처리**를 지원해, 배치 일부만 실패하면 남은 부분만 재처리합니다. DLQ는 소스에 따라 다릅니다. SQS 소스는 파이프가 아니라 **소스 큐의** DLQ(redrive policy)로 보내고, `maxReceiveCount`를 5 이상으로 두라고 권장합니다. 스트림 소스는 파이프에 DLQ를 붙일 수 있고 대상은 SQS 표준 큐나 SNS 토픽이며 FIFO DLQ는 지원하지 않습니다. MSK와 셀프 관리형 Kafka 소스는 파이프 DLQ를 지원하지 않습니다. SQS 소스의 가시성 타임아웃은 파이프 보강·타깃 실행 시간 합의 **6배 이상**으로 잡아야 재시도 여유가 생깁니다.

쿼터는 계정·리전당 동시 파이프 실행 1,000개(us-east-1·us-west-2·eu-west-1은 3,000개), 파이프 1,000개입니다. 요금은 필터를 통과한 요청 기준 100만 건당 `$0.40`이고 64KB 청크를 1요청으로 셉니다. 필터에서 버려진 레코드는 과금되지 않습니다(SQS 소스는 필터에서 걸러진 메시지가 큐에서 삭제됩니다).

```bash
aws pipes create-pipe \
  --name orders-sqs-to-sfn \
  --role-arn arn:aws:iam::111122223333:role/PipesExecutionRole \
  --source arn:aws:sqs:ap-northeast-2:111122223333:orders-queue \
  --source-parameters '{"SqsQueueParameters":{"BatchSize":10,"MaximumBatchingWindowInSeconds":20}}' \
  --filter-criteria '{"Filters":[{"Pattern":"{\"type\":[\"OrderPlaced\"]}"}]}' \
  --target arn:aws:states:ap-northeast-2:111122223333:stateMachine:order-workflow \
  --target-parameters '{"StepFunctionStateMachineParameters":{"InvocationType":"REQUEST_RESPONSE"}}'
```

### 4.2 EventBridge Scheduler — cron과 타임존, 유연한 시간 창

Scheduler는 2022년 11월 10일 출시된 별도 서비스로, 이벤트 버스 없이 **타깃 API를 직접 호출**합니다. Classic 버스의 예약 규칙은 레거시로 문서화되어 있고, 시간 기반 호출에는 Scheduler가 권장됩니다. 2025년 7월 16일부터 GovCloud를 포함한 **모든 AWS 리전**에서 쓸 수 있고, 2026년 5월 12일에는 13개 서비스의 **SDK API 액션 619개**가 추가되어 Lambda Managed Instances의 `PutFunctionScalingConfig` 같은 액션도 일정에 따라 직접 호출할 수 있게 됐습니다(총 270개 이상 서비스, 6,000개 이상 API 액션).

주요 기능은 다음과 같습니다.

- **표현식**: `at()`(1회성), `rate()`, `cron()`. IANA 타임존(`Asia/Seoul` 등)과 일광 절약 시간(DST)을 지원합니다. 타임존을 생략하면 UTC입니다.
- **유연한 시간 창**: `OFF`면 정해진 분에 바로, `FLEXIBLE`이면 지정한 창(예: 15분) 안에 분산 호출해 신뢰성을 높입니다. 이 값은 필수로 지정해야 합니다.
- **전달 보장**: 최소 한 번(at-least-once)입니다. 재시도 기본값은 24시간·185회(범위 60~86,400초, 0~185회)이고, DLQ는 Amazon SQS **표준 큐**입니다. DLQ 레코드에는 어떤 한도에 걸렸는지(`EXHAUSTED_RETRY_CONDITION`: `MaximumRetryAttempts` 또는 `MaximumEventAgeInSeconds`)가 담깁니다.
- **정리**: 1회성 일정과 종료일이 있는 반복 일정은 `ActionAfterCompletion: DELETE`로 마지막 실행 뒤 자동 삭제할 수 있습니다. `at()` 일정은 실행이 끝나도 계정에 남아 일정 쿼터를 차지합니다.
- **입력**: 타깃 `Input`은 최대 256KB이고, `<aws.scheduler.scheduled-time>`·`<aws.scheduler.execution-id>`·`<aws.scheduler.attempt-number>` 같은 컨텍스트 속성을 넣을 수 있습니다.
- **구성**: 스케줄 그룹은 계정당 500개까지이고, 태그로 비용·소유자를 나눕니다. 타깃은 템플릿 타깃(SQS, Lambda, Step Functions 등)과 유니버설 타깃(`arn:aws:scheduler:::aws-sdk:서비스:API액션`)이 있습니다.
- **쿼터**: 리전당 일정 10,000,000개(조정 가능), `CreateSchedule` 요청률 서울 250 TPS(주요 10개 리전 5,000 TPS), 호출 스로틀 서울 500 TPS(주요 리전 1,000 TPS), 일정 하나당 읽기·쓰기 10 TPS.
- **요금**: 월 1,400만 호출까지 무료, 초과분 `$1.00`/100만. 무료 구간은 모든 리전 합산이고 이월되지 않습니다.

```bash
aws scheduler create-schedule \
  --name reopen-check-2027q1 \
  --schedule-expression 'at(2027-01-02T09:00:00)' \
  --schedule-expression-timezone 'Asia/Seoul' \
  --flexible-time-window '{"Mode":"OFF"}' \
  --action-after-completion DELETE \
  --target '{
    "Arn": "arn:aws:lambda:ap-northeast-2:111122223333:function:send-report",
    "RoleArn": "arn:aws:iam::111122223333:role/SchedulerRole",
    "Input": "{\"job\":\"report\",\"scheduledTime\":\"<aws.scheduler.scheduled-time>\"}",
    "RetryPolicy": {"MaximumRetryAttempts": 10, "MaximumEventAgeInSeconds": 3600},
    "DeadLetterConfig": {"Arn": "arn:aws:sqs:ap-northeast-2:111122223333:scheduler-dlq"}
  }'
```

Scheduler도 at-least-once이므로 같은 일정이 두 번 호출될 수 있습니다. 타깃 작업은 일정 이름과 예약 시각을 키로 멱등하게 만드는 것이 안전합니다. 반대로 "정확히 한 번"이 필요하면 Scheduler가 아니라 Step Functions Standard나 소비자 멱등성 설계로 가야 합니다.

### 4.3 버스·Pipes·Scheduler·Step Functions 선택

| 도구 | 이럴 때 쓴다 |
|---|---|
| EventBridge 버스 | 여러 소비자가 같은 이벤트를 구독(팬아웃), 이벤트 종류별 필터·변환, 소비자 격리 |
| EventBridge Pipes | 소스 1개 → 타깃 1개. 큐·스트림에서 꺼내 필터·보강·변환해 넘기는 글루 코드 제거 |
| EventBridge Scheduler | 정해진 시각·주기·타임존 기반 API 호출. cron을 돌리는 Lambda 제거 |
| Step Functions | 여러 단계, 분기, 장기 대기(최대 1년), 보상(사가), 대량 병렬 처리, 감사 가능한 이력 |

```mermaid
flowchart TD
  Q0["요구사항"] --> Q1{"정해진 시각에 API 호출?"}
  Q1 -->|"예"| SCH["EventBridge Scheduler"]
  Q1 -->|"아니오"| Q2{"소스 1개 → 타깃 1개 글루?"}
  Q2 -->|"예"| PIPES["EventBridge Pipes"]
  Q2 -->|"아니오"| Q3{"여러 단계·분기·보상?"}
  Q3 -->|"예, 5분 초과·정확히 한 번"| SFN["Step Functions Standard"]
  Q3 -->|"예, 5분 이내 대량"| SFNE["Step Functions Express"]
  Q3 -->|"아니오, 다수 소비자 팬아웃"| BUS["EventBridge 버스"]
```

## 5. Step Functions — 워크플로 타입부터 JSONata·TestState까지

### 5.1 Standard vs Express — 타입은 만든 뒤 바꿀 수 없다

Step Functions 상태 머신은 생성할 때 `Type`을 `Standard`(기본) 또는 `Express`로 정하고, **생성 후에는 바꿀 수 없습니다**. 그래서 첫 설계에서 실행 시간·실행 보장·과금을 함께 봐야 합니다.

| 항목 | Standard | Express |
|---|---|---|
| 최대 실행 시간 | 1년 | 5분 |
| 실행 보장 | 정확히 한 번(exactly-once) | 비동기: 최소 한 번, 동기: 최대 한 번 |
| 실행 이력 | Step Functions API·콘솔에서 90일 보관 | Step Functions가 저장하지 않음. CloudWatch Logs 활성화 필요 |
| 실행 이력 크기 | 25,000 이벤트 | 사실상 무제한(5분 내에서) |
| `.sync`·`.waitForTaskToken` | 지원 | 미지원 |
| Distributed Map | 지원 | 미지원 |
| Activities | 지원 | 미지원 |
| 시작 멱등성 | 실행 이름이 같으면 자동으로 멱등 응답 | 자동 관리 없음. 같은 이름도 동시 실행 |
| 과금 | 상태 전환 수 | 요청 수 + 실행 시간×메모리 |

정확히 한 번이 필요한 결제·클러스터 시작 같은 비멱등 작업은 Standard가 정답입니다. 반대로 IoT 데이터 변환·스트림 처리·모바일 백엔드처럼 짧고 대량인 작업은 Express가 적합합니다. 참고로 콘솔에서 동기 Express를 실행하면 `StartSyncExecution` 요청이 **60초 후 만료**되므로, 5분짜리 동기 Express를 시험하려면 SDK나 CLI를 써야 합니다.

### 5.2 요금과 실제 계산

| 구분 | 단가(us-east-1) | 비고 |
|---|---|---|
| Standard 상태 전환 | `$0.000025` | 월 4,000 전환 무료(영구). 재시도·Distributed Map 자식 시작도 전환 1회 |
| Express 요청 | `$1.00`/100만 | 콘솔 테스트도 요청으로 셈 |
| Express 기간(첫 1,000 GB-시간) | `$0.06000`/GB-시간 | = `$0.00001667`/GB-초 |
| Express 기간(다음 4,000 GB-시간) | `$0.03000`/GB-시간 | 그 이상은 `$0.01642`/GB-시간 |
| 청구 단위 | 100ms 올림, 메모리 64MB 청크 | 메모리 추정: 50MB + 정의 크기 + (데이터 크기 × Map·Parallel 단계 수) |

공식 예시 두 개가 감을 잡게 합니다. 정의 10KB·Map 없음이면 메모리는 64MB로 청구되고, 100만 건을 평균 30초 돌리면 요청 `$1.00` + 기간 `$31.26` = **`$32.26`**입니다. Distributed Map 예시(같은 글의 5번)는 S3 객체 100만 개를 Express 자식(30초, 64MB)으로 처리하면서 Standard 부모가 전환 1,000,005회를 씁니다. 계산은 Standard 전환 `$24.90`(무료 4,000 제외) + Express 요청 `$1.00` + Express 기간 520.83 GB-시간 × `$0.06` = `$31.25`, 합계 **`$57.15`**입니다. "Express 자식 100만 건이 `$57.15`"가 아니라 **부모 Standard 전환이 대부분($24.90)을 차지**한다는 점이 포인트입니다. 자식 수가 많은 Distributed Map에서는 부모의 시작 전환도 과금되므로, `ItemBatcher`로 자식 수를 줄이면 전환 비용이 같이 줄어듭니다.

### 5.3 서비스 쿼터

| 항목 | 값 |
|---|---|
| 상태 머신 정의 크기 | 1MB(고정) |
| API 요청 크기 | 1MB |
| 입력·출력(태스크·상태·실행) | 256KiB |
| 실행 이력 | 25,000 이벤트(초과 시 실행 실패) |
| Standard 동시 열린 실행 | 계정·리전당 1,000,000 |
| Standard 상태 전환 토큰 버킷 | us-east-1·us-west-2·eu-west-1 5,000/s, 그 외 리전(서울 포함) 800/s. 조정 가능 |
| Express 상태 전환 | 한도 없음 |
| 리드라이브 가능 기간 | 완료 후 14일 |
| 게시 버전·별칭 | 상태 머신당 1,000개·100개 |
| Distributed Map 열린 Map Run | 1,000개. 리드라이브 1,000회 |

서울 리전의 Standard 상태 전환 리필이 800/s라는 점은 대량 오케스트레이션에서 먼저 닿는 벽입니다. 새 계정은 전환 쿼터가 더 낮게 시작해 사용량에 따라 자동으로 올라간다는 점도 문서에 적혀 있습니다.

### 5.4 Distributed Map — 10,000 병렬 자식과 실패 허용 임계값

Map 상태에는 두 모드가 있습니다. Inline Map은 부모 실행 안에서 반복하며 최대 40 동시 실행, 부모의 25,000 이력과 256KiB 입력 한도를 공유합니다. Distributed Map은 반복마다 **별도 자식 실행**을 만들어 최대 **10,000개**를 병렬로 돌리고, 입력을 S3에서 직접 읽을 수 있습니다(CSV·JSON 등, 입력 파일 최대 10GB). Map Run 하나에서 자식을 디스패치하는 속도는 Express 1,000 TPS, Standard 100 TPS입니다.

| 항목 | Inline Map · Distributed Map |
|---|---|
| 동시 반복 | Inline 최대 40 · Distributed 최대 10,000 |
| 입력 | Inline JSON 배열 · Distributed JSON 배열 또는 S3 객체 |
| 실행 이력 | Inline 부모와 공유 · Distributed 자식별 별도 |
| 자식 과금 | Inline 없음 · Distributed 자식 시작마다 부모 1회 |
| 실패 허용 | Inline 없음(전체 실패) · Distributed `ToleratedFailurePercentage`·`Count` |
| 배치 | Inline 없음 · Distributed `ItemBatcher`(최대 256KiB) |

`MaxConcurrency`를 생략하거나 0으로 두면 Step Functions는 10,000 병렬을 제한 없이 돌립니다. 다운스트림이 Lambda라면 계정 동시성(기본 1,000)과 함수 예약 동시성을 넘겨 스로틀링이 쌓입니다. Lambda 쪽 동시성 계산과 SQS 배치는 [AWS Lambda 실무 설계](/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)에 정리해 두었습니다. 실패 허용 임계값을 넘으면 `States.ExceedToleratedFailureThreshold`로 Map Run이 실패하지만, 임계값을 넘긴 직후에도 이미 시작한 자식이 잠시 계속될 수 있습니다. Express 자식은 최소 한 번 실행이므로 자식 작업은 멱등하게 만들어야 합니다.

```json
{
  "Type": "Map",
  "Label": "ChargeOrders",
  "ItemReader": {
    "Resource": "arn:aws:states:::s3:getObject",
    "ReaderConfig": {"InputType": "CSV", "HeaderRow": true},
    "Parameters": {"Bucket": "orders-import", "Key": "2027-01-01/orders.csv"}
  },
  "ItemBatcher": {"MaxItemsPerBatch": 100},
  "ItemSelector": {"order": "$$.Map.Item.Value", "index": "$$.Map.Item.Index"},
  "MaxConcurrency": 200,
  "ToleratedFailurePercentage": 1,
  "ItemProcessor": {
    "ProcessorConfig": {"Mode": "DISTRIBUTED", "ExecutionType": "EXPRESS"},
    "StartAt": "Charge",
    "States": {
      "Charge": {
        "Type": "Task",
        "Resource": "arn:aws:states:::lambda:invoke",
        "Parameters": {"FunctionName": "charge-order", "Payload.$": "$"},
        "End": true
      }
    }
  },
  "End": true
}
```

위 예시는 JSONPath 상태 머신 기준입니다. JSONata 상태 머신에서는 `Parameters` 대신 `Arguments`를 쓰고, `Payload.$` 대신 `Payload`에 `$states.input`을 식으로 넘깁니다. 같은 워크플로 안에서 상태별로 `QueryLanguage`를 따로 둘 수 있지만, 한 상태 안에서 JSONPath 필드와 JSONata 필드를 섞으면 정의가 거부됩니다.

### 5.5 실패 처리와 Saga — 재시도할 것과 보상할 것을 나눈다

Step Functions의 오류 처리는 `Retry`와 `Catch` 두 축입니다. `Retry`는 일시적 오류(스로틀, 타임아웃, 서비스 예외)에 지수 백오프와 **전체 지터**(`JitterStrategy: FULL`)를 붙이고, `Catch`는 재시도가 소진되거나 비즈니스 오류일 때 보상·대체 경로로 보냅니다.

- `States.ALL`은 `ErrorEquals` 배열에 **단독으로, 마지막** retrier·catcher에만 쓸 수 있습니다. `States.Runtime`과 `States.DataLimitExceeded`는 `States.ALL`로도 잡히지 않는 종료 오류입니다.
- 재시도 1회도 상태 전환 1회로 과금됩니다. `MaxAttempts`를 크게 잡고 `MaxDelaySeconds`를 두지 않으면 실패가 길게 늘어나 비용과 지연이 함께 커집니다. `JitterStrategy` 기본값은 `NONE`이라 명시하지 않으면 지터가 없습니다.
- Lambda 비동기 실패는 `Lambda.Unknown` 또는 `Sandbox.Timedout`으로 올 수 있어 `Lambda.TooManyRequestsException`, `Lambda.ServiceException`, `States.TaskFailed`를 함께 잡는 편이 안전합니다.

주문 사가를 예로 들면 각 단계는 "재고 예약 → 결제 승인"이고, 결제가 실패하면 "재고 해제"라는 보상 단계로 갑니다. 보상 API는 여러 번 호출돼도 안전하도록 멱등하게(예: `orderId` 기준 해제) 만들어야 합니다. 사가의 상태 저장과 이벤트 발행을 트랜잭션으로 묶는 방법은 [Saga 패턴 실무 설계](/posts/saga-pattern-distributed-transaction-design/)와 [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/)에서 다뤘고, 이벤트를 여러 소비자에게 흘리며 최종 일관성을 검증하는 전체 그림은 [이벤트 소싱·CQRS](/posts/event-sourcing-cqrs-production-design/)에 있습니다. 큐 기반 재시도·DLQ와의 차이는 [메시지 큐 비교](/posts/message-queue-kafka-rabbitmq-sqs-design/)를 참고하세요.

```mermaid
flowchart TD
  A["API Gateway 주문 요청"] --> B["Standard: 주문 검증"]
  B --> C["재고 예약 Task"]
  C --> D["결제 승인 Task"]
  D -->|"성공"| F["Distributed Map:<br/>Express 자식 100만 건"]
  D -->|"실패"| E["Catch: 재고 해제 보상"]
  F --> G["정산·알림 Task"]
  E --> H["실패 응답 + DLQ"]
```

### 5.6 JSONata와 워크플로 변수

2024년 11월 공개된 JSONata와 워크플로 변수는 상태 사이 데이터 전달 방식을 바꿨습니다. 기존 JSONPath 상태는 `InputPath`·`Parameters`·`ResultSelector`·`ResultPath`·`OutputPath` 다섯 필드를 썼지만, JSONata 상태는 **`Arguments`와 `Output` 두 필드**로 줄고 JSONata 식은 중괄호와 퍼센트 기호로 감싼 문자열로 씁니다. JSONata는 2.0.6 명세 기반이고, `$eval`만 빠져 있어 `$parse`를 씁니다.

| 항목 | JSONPath | JSONata |
|---|---|---|
| I/O 필드 | `InputPath`·`Parameters`·`ResultSelector`·`ResultPath`·`OutputPath` | `Arguments`·`Output` |
| 키 표기 | `Payload.$` 같은 `.$` 접미사 | 식 안에서 `$states.input.x` |
| 전환 방식 | 상태 머신 전체 또는 상태별 `QueryLanguage`로 선택. 기본은 `JSONPath` | 상태별 점진 전환 가능 |
| 혼용 | JSONata 필드를 JSONPath 상태에 쓰면 오류 | JSONPath 필드를 JSONata 상태에 쓰면 오류 |
| 변환 시점 | `Arguments`(호출 전), `Output`(호출 후) | 동일. `Assign`과 `Output`은 병렬 평가 |

변수는 `Assign`에 `{"변수명": 값}` 형태로 넣고 `$변수명`으로 참조합니다. `Pass`·`Task`·`Map`·`Parallel`·`Choice`·`Wait` 상태가 지원하고, `Succeed`·`Fail`에는 최상위 `Assign`이 없습니다. `Choice` 규칙 안과 `Catch` 안에도 `Assign`을 둘 수 있습니다. 변수에는 부분 할당(`x.y`, `x[2]`)이 안 됩니다.

실무에서 자주 틀리는 규칙은 네 가지입니다.

1. **평가는 상태 진입 시점 값으로 전부 먼저**, 할당은 나중입니다. 같은 `Assign`에서 `x`에 `$a`를, `nextX`에 기존 `$x`를 할당하면 `nextX`에는 이전 `$x` 값이 들어가고, 새 `x` 값은 **다음 상태**부터 보입니다. 한 상태의 `Assign`과 `Output`은 병렬로 처리되므로 그 상태의 `Assign` 결과가 `Output`에 자동으로 반영되지 않습니다.
2. **크기 한도**: 변수 하나 256KiB, 한 `Assign` 합계 256KiB, 실행 전체 변수 합계 10MiB입니다. 256KiB를 넘는 데이터는 S3에 두고 키만 넘기는 편이 안전합니다.
3. **스코프**: `Parallel` 갈래와 `Map` 반복은 자기 스코프를 만들고 바깥 변수는 읽을 수 있지만, 다른 갈래·반복의 변수는 못 봅니다. 바깥 스코프에 있는 이름과 **같은 이름을 안쪽에서 할당할 수 없습니다**. Map·Parallel이 끝나면 내부 변수는 사라지므로 결과는 `Output`으로 넘깁니다. `Catch`의 `Assign`은 예외적으로 바깥 스코프에 씁니다.
4. **Distributed Map의 예외**: Distributed Map은 바깥 스코프 변수를 읽지 못합니다. `ItemSelector`에서 바깥 값을 자식 입력으로 넘겨야 하고, 바깥 변수와 같은 이름을 안쪽에서 쓰면 "이미 상위 스코프에 정의됨" 오류가 납니다.

아래는 JSONata와 변수로 주문 사가 한 상태 머신을 쓴 예시입니다. `Catch`에 `ResultPath`를 쓰지 않은 점에 주목하세요. JSONata 상태에서는 `ResultPath`가 비활성이고, 오류 정보는 `$states.errorOutput`으로 읽습니다.

{% raw %}
```json
{
  "QueryLanguage": "JSONata",
  "StartAt": "Init",
  "States": {
    "Init": {
      "Type": "Pass",
      "Assign": {
        "orderId": "{% $states.input.orderId %}",
        "itemCount": "{% $count($states.input.items) %}"
      },
      "Output": {
        "orderId": "{% $orderId %}",
        "items": "{% $states.input.items %}"
      },
      "Next": "CheckAmount"
    },
    "CheckAmount": {
      "Type": "Choice",
      "Choices": [
        { "Condition": "{% $states.input.total >= 500 %}", "Next": "ReserveStock" }
      ],
      "Default": "ReserveStock"
    },
    "ReserveStock": {
      "Type": "Task",
      "Resource": "arn:aws:states:::lambda:invoke",
      "Arguments": {
        "FunctionName": "reserve-stock",
        "Payload": {
          "orderId": "{% $orderId %}",
          "items": "{% $states.input.items %}"
        }
      },
      "Assign": {
        "reservationId": "{% $states.result.Payload.reservationId %}"
      },
      "Output": "{% $states.result.Payload %}",
      "Retry": [
        {
          "ErrorEquals": ["Lambda.TooManyRequestsException", "Lambda.ServiceException"],
          "IntervalSeconds": 1,
          "MaxAttempts": 4,
          "BackoffRate": 2,
          "MaxDelaySeconds": 30,
          "JitterStrategy": "FULL"
        }
      ],
      "Catch": [
        { "ErrorEquals": ["States.ALL"], "Next": "ReleaseStock" }
      ],
      "Next": "ChargePayment"
    },
    "ChargePayment": {
      "Type": "Task",
      "Resource": "arn:aws:states:::lambda:invoke",
      "Arguments": {
        "FunctionName": "charge-payment",
        "Payload": {
          "orderId": "{% $orderId %}",
          "reservationId": "{% $reservationId %}",
          "idempotencyKey": "{% $orderId & '-pay' %}"
        }
      },
      "Output": "{% $states.result.Payload %}",
      "Catch": [
        { "ErrorEquals": ["States.ALL"], "Next": "ReleaseStock" }
      ],
      "End": true
    },
    "ReleaseStock": {
      "Type": "Task",
      "Resource": "arn:aws:states:::lambda:invoke",
      "Arguments": {
        "FunctionName": "release-stock",
        "Payload": {
          "orderId": "{% $orderId %}",
          "reservationId": "{% $reservationId %}",
          "reason": "{% $states.errorOutput.Cause %}"
        }
      },
      "Output": {
        "status": "COMPENSATED",
        "orderId": "{% $orderId %}"
      },
      "End": true
    }
  }
}
```
{% endraw %}

### 5.7 TestState API — 배포 없이 상태를 단위 테스트한다

2025년 11월 20일 강화된 TestState API는 상태 머신을 배포하지 않고 상태 정의 하나(또는 전체 정의의 특정 상태)를 실행해 결과를 검증합니다. AWS CLI와 SDK로 모든 리전에서 쓸 수 있고, Jest·pytest·JUnit 같은 아무 테스트 프레임워크에서 HTTP 호출로 부를 수 있어 CI/CD 파이프라인에 넣기 좋습니다.

| 옵션 | 의미 |
|---|---|
| `mock.result` / `mock.errorOutput` | 성공 결과 또는 오류를 모킹. 한 호출에 둘 다 넣으면 검증 오류 |
| `fieldValidationMode` | 모킹 응답을 AWS API 모델과 대조. `STRICT`(기본)·`PRESENT`·`NONE` |
| `roleArn` | 모킹을 지정하면 선택. 지정하지 않고 모킹으로 상태 로직만 시험 가능 |
| `stateName` | 전체 상태 머신 정의에서 특정 상태만 시험. `definition`은 완성된 상태 머신이어야 함 |
| `inspectionLevel` | `INFO`(기본, 최종 출력)·`DEBUG`(입출력 처리 포함)·`TRACE`(HTTP 태스크 요청·응답 포함) |
| `stateConfiguration.retrierRetryCount` | 그 Retry에서 이미 몇 번 재시도한 상태인지 지정 |
| `stateConfiguration.errorCausedByState` | Map·Parallel에서 오류를 낸 자식 상태 이름 |
| `stateConfiguration.mapIterationFailureCount` | Map 반복 중 실패한 개수 |
| `stateConfiguration.mapItemReaderData` | Distributed Map의 `ItemReader`가 읽은 데이터 |
| `variables` | 테스트 상태에 미리 심을 변수 값 |

모킹은 `Task`·`Map`·`Parallel` 상태에만 지정할 수 있고, `Map`·`Parallel`·`Activity`·`.sync`·`.waitForTaskToken`을 시험하려면 모킹이 **필수**입니다. 모킹 응답의 계약 검증은 HTTP Task, API Gateway, EKS Call, EKS RunJob 통합에는 지원되지 않습니다. 응답의 `status`는 성공·`RETRIABLE`·`CAUGHT_ERROR` 등이고, `inspectionData.errorDetails`가 어떤 Retry가 걸렸는지(`retryIndex`), 백오프가 몇 초인지(`retryBackoffIntervalSeconds`), 어떤 Catch가 잡았는지(`catchIndex`)를 알려 줍니다. `nextState`로 다음 상태도 바로 검증합니다.

{% raw %}
```bash
aws stepfunctions test-state \
  --definition '{
    "Type": "Task",
    "Resource": "arn:aws:states:::lambda:invoke",
    "Arguments": {"FunctionName": "charge-payment", "Payload": {"orderId": "{% $orderId %}"}},
    "Retry": [{"ErrorEquals": ["Lambda.TooManyRequestsException"], "IntervalSeconds": 2, "MaxAttempts": 3, "BackoffRate": 2}],
    "End": true
  }' \
  --input '{"orderId": "order-42"}' \
  --variables '{"orderId": "order-42"}' \
  --state-configuration '{"retrierRetryCount": 1}' \
  --mock '{"errorOutput": {"error": "Lambda.TooManyRequestsException", "cause": "Rate exceeded"}}' \
  --inspection-level DEBUG
```
{% endraw %}

이 호출은 `status: RETRIABLE`, `retryIndex: 0`, `retryBackoffIntervalSeconds: 4`(2초 × 2^1)를 돌려줍니다. 같은 테스트를 pytest로 쓰면 아래와 같습니다.

{% raw %}
```python
import json
import boto3

sfn = boto3.client("stepfunctions", region_name="ap-northeast-2")
DEFN = json.load(open("statemachine/order.asl.json"))

def test_payment_throttling_backoff():
    res = sfn.test_state(
        definition=json.dumps(DEFN["States"]["ChargePayment"]),
        input=json.dumps({"orderId": "order-42"}),
        variables=json.dumps({"orderId": "order-42", "reservationId": "rsv-7"}),
        stateConfiguration={"retrierRetryCount": 1},
        mock={"errorOutput": {"error": "Lambda.TooManyRequestsException", "cause": "Rate exceeded"}},
        inspectionLevel="DEBUG",
    )
    assert res["status"] == "RETRIABLE"
    details = res["inspectionData"]["errorDetails"]
    assert details["retryIndex"] == 0
    assert details["retryBackoffIntervalSeconds"] == 4
```
{% endraw %}

TestState는 "정의의 문법"이 아니라 "오류 처리의 실제 경로"를 검증해 주는 도구입니다. `stateConfiguration.retrierRetryCount`를 0, 1, 2, 3으로 돌려 각 재시도 백오프와 소진 후 `nextState`가 보상 상태인지 CI에서 확인해 두면, `Catch` 순서나 `JitterStrategy`를 바꾸다 생기는 회귀를 배포 전에 잡을 수 있습니다. 이벤트를 주고받는 경계(버스·Pipes·Scheduler·API Gateway)는 [Amazon API Gateway 실무 설계](/posts/aws-api-gateway-http-rest-authorizer-throttling-design/)와 함께 보면 연결이 자연스럽습니다.

## 6. 안티패턴·진단 명령·트러블슈팅·체크리스트

### 6.1 2026년에 자주 보는 안티패턴

- **이름 함정**: 콘솔의 `Custom Event Bus`와 `Custom Event Bus - Classic`을 혼동해 `aws events`로 신규 버스를 만들려 하거나, 반대로 `aws eventsv2`로 Classic 규칙을 조회합니다. CLI·ARN·콘솔 이름을 함께 확인해야 합니다.
- **DLQ 없이 구독자·타깃 배치**: Classic은 24시간·185회 뒤, 신규 구독자는 **5분·5회** 뒤 실패 이벤트를 버립니다. DLQ 없이 재시도만 믿으면 장애 후 이벤트가 조용히 사라집니다.
- **Classic 재시도 기본값을 신규 구독자에 그대로 기대**: 기본값이 300초·5회로 다릅니다. 마이그레이션 때 `MaxRetryAttempts: 185`, `MaxEventAgeInSeconds: 86400`을 명시하고 DLQ를 붙여야 합니다.
- **FIFO 구독자에 Lambda `EVENT` 호출**: 순서가 Lambda 비동기 큐까지밖에 유지되지 않습니다. `REQUEST_RESPONSE`를 쓰고, 함수 타임아웃을 호출 타임아웃(최대 30초) 안에 두어야 합니다.
- **FIFO 구독자에 DLQ·재시도 정책 누락**: 한 번의 실패가 모든 이벤트 그룹을 막습니다. 재시도 소진 시 DLQ로 보내야 구독자가 멎지 않습니다.
- **와일드카드 필터 기대**: 신규 버스 구독자 필터는 와일드카드를 지원하지 않습니다. Classic 패턴을 그대로 옮기면 매칭되지 않습니다.
- **내용 기반 중복 제거 + 매번 다른 `Metadata`**: 오프셋·타임스탬프가 들어가면 아무것도 억제되지 않습니다. `DeduplicationId`를 쓰거나 `Metadata`를 중복 간 동일하게 맞춥니다.
- **Distributed Map `MaxConcurrency` 미설정**: 자식 10,000개가 Lambda 동시성(기본 1,000)을 넘겨 스로틀링·DLQ가 쏟아집니다. 다운스트림 한도에 맞춰 명시합니다.
- **Express에 비멱등 결제 처리**: Express 비동기는 최소 한 번 실행이라 결제가 두 번 될 수 있습니다. 정확히 한 번이 필요하면 Standard를 씁니다.
- **JSONPath·JSONata 필드 혼용**: 한 상태에 두 문법을 섞으면 정의가 거부됩니다. 상태별 `QueryLanguage`로 점진 전환하고, `ResultPath`는 JSONata에서 쓰지 않습니다.
- **Retry 과금 폭탄**: 재시도도 상태 전환 과금입니다. `MaxAttempts`·`MaxDelaySeconds`·`JitterStrategy`를 정하고, 재시도해도 안 되는 비즈니스 오류는 `MaxAttempts: 0`으로 끕니다.
- **1회성 Scheduler 일정 방치**: `at()` 일정은 실행 후에도 남아 일정 쿼터를 차지합니다. `ActionAfterCompletion: DELETE`를 붙입니다.

### 6.2 진단 명령

```bash
# 신규 버스와 구독자
aws eventsv2 describe-event-bus --event-bus-arn "$BUS_ARN"
aws eventsv2 list-subscribers --event-bus-arn "$BUS_ARN"
aws eventsv2 describe-subscriber --subscriber-arn "$SUB_ARN"

# Classic 버스의 규칙·타깃·아카이브
aws events list-rules --event-bus-name orders-classic
aws events list-targets-by-rule --rule orders-to-queue --event-bus-name orders-classic
aws events describe-archive --archive-name orders-archive
aws events describe-replay --replay-name orders-replay-0101

# Pipes·Scheduler
aws pipes describe-pipe --name orders-sqs-to-sfn
aws scheduler get-schedule --name reopen-check-2027q1

# Step Functions 실행과 상태 시험
aws stepfunctions describe-execution --execution-arn "$EXEC_ARN"
aws stepfunctions get-execution-history --execution-arn "$EXEC_ARN" --max-items 20
aws stepfunctions test-state --definition file://state.json --input '{"orderId":"order-42"}' --inspection-level DEBUG
```

Classic 타깃이 `FailedInvocations`를 올리면 DLQ에 쌓인 `errorCode`·`errorMessage`를 먼저 보고, "전달 실패"인지 "권한·타깃 오류(code 4xx)"인지 나눕니다. 신규 버스는 CloudTrail 데이터 이벤트와 구독자 로그(`LogConfiguration`)로 전달 실패를 확인합니다. Step Functions는 실행 이력의 `TaskFailed`·`TaskTimedOut` 이벤트와 재시도 횟수로 `Retry`·`Catch` 구성을 검증합니다.

### 6.3 증상별 트러블슈팅

| 증상 | 원인 | 조치 |
|---|---|---|
| `aws eventsv2` 명령이 버스를 못 찾음 | 서울 등 미출시 리전이거나 Classic 버스 | 지원 리전 확인, Classic은 `aws events` 사용 |
| 구독자 필터에 맞는 이벤트가 안 옴 | 신규 필터는 와일드카드 미지원, 스코프 불일치 | `DATA` 패턴을 목록·Inequality로 작성. `SYSTEM_METADATA`로 분리 |
| `CreateSubscriber`가 `ConcurrentModificationException` | 구독자 생성·삭제는 버스 전체에서 한 번에 1건만 가능 | 순차 생성으로 바꾸고 충돌 시 백오프 재시도 |
| 게시했는데 `DEDUPLICATED`만 옴 | 같은 `DeduplicationId`·같은 내용을 5분 안에 재게시 | 정상 동작. `SuccessCode`별로 건수 분리 집계 |
| 구독자가 여럿인데 일부만 받음 | 요청 1MB 초과로 요청 전체 거부, 엔트리별 `ErrorCode` 미확인 | 엔트리 개수·크기 줄이고 응답의 엔트리별 `ErrorCode` 확인 |
| Classic 타깃이 계속 재시도 | 4xx 영구 오류도 24시간 재시도 | 타깃 DLQ, `RetryPolicy` 조정, `errorCode`로 영구/일시 오류 구분 |
| 아카이브에 마지막 이벤트가 없음 | 아카이브 반영 지연 | 리플레이 전 최소 10분 대기. 1분 단위·이벤트 타임 기준 처리 인지 |
| Scheduler 일정이 실행 안 됨 | `FLEXIBLE` 창 미지정 오류, 실행 역할 신뢰 정책 문제 | `FlexibleTimeWindow` 필수 지정, `scheduler.amazonaws.com` 신뢰·권한 확인 |
| Pipes가 타깃을 못 호출 | 배치 크기가 타깃 상한 초과, 5분 실행 제한, 동시성 부족 | 타깃 배치 상한 확인, 실행 시간 축소·동시성 증설 |
| Step Functions가 `States.DataLimitExceeded` | 상태 입출력 256KiB 초과 | S3에 본문 저장, 키만 전달. 변수 256KiB 한도도 확인 |
| Standard가 `ExecutionLimitExceeded` | 계정·리전 열린 실행 100만 초과 또는 이력 25,000 초과 | Map을 Distributed로, 또는 실행 분할 |
| Distributed Map에서 Lambda 스로틀 | `MaxConcurrency` 미설정으로 10,000까지 확장 | 다운스트림 동시성에 맞춘 `MaxConcurrency`, `ItemBatcher`로 자식 수 축소 |

### 6.4 실무 체크리스트 12항목

- [ ] 버스 종류(신규 Custom·Classic·Default·Partner)와 리전 가용성(서울 여부)을 확인했는가
- [ ] ARN 전체를 설정·코드에 저장하고 이름 변경·재생성을 고려했는가
- [ ] 신규 구독자의 재시도(`MaxRetryAttempts`·`MaxEventAgeInSeconds`)와 SQS DLQ를 명시했는가
- [ ] Classic 타깃에 DLQ와 재시도 정책을 두고 4xx 영구 오류를 분리했는가
- [ ] `PutEvents` 응답의 엔트리별 `SuccessCode`·`ErrorCode`를 확인하고 1MB 요청 한도를 지키는가
- [ ] 필터 스코프(`DATA`·`METADATA`·`SYSTEM_METADATA`)와 와일드카드 미지원을 반영했는가
- [ ] FIFO 구독자는 그룹 키(`EventGroupId`)·재시도·DLQ·Lambda `REQUEST_RESPONSE`를 갖췄는가
- [ ] 중복 제거는 `DeduplicationId` 우선, 내용 기반이면 `Metadata`를 고정하고 요금을 계산했는가
- [ ] JSONata 변환은 필요한 구독자에만, 식 실패 시 DLQ로 가는 것을 테스트했는가
- [ ] Step Functions 타입(Standard·Express)을 실행 시간·보장·과금으로 정하고 바꿀 수 없음을 문서화했는가
- [ ] Distributed Map `MaxConcurrency`·`ItemBatcher`·실패 허용 임계값이 다운스트림 한도에 맞는가
- [ ] TestState를 CI에 넣어 Retry·Catch 경로를 배포 전에 검증하는가

### 6.5 마무리

2026년의 EventBridge·Step Functions는 "이벤트를 받아 Lambda를 부르는" 수준을 넘어, 버스가 보관·순서·중복 제거를 갖고 워크플로가 테스트 가능한 오류 처리와 대량 병렬을 제공하는 방향으로 갔습니다. 바뀐 것이 많아 보이지만 선택 기준은 단순합니다. **소비자가 여럿이면 버스, 1:1 글루면 Pipes, 시각이 있으면 Scheduler, 단계·보상·대기가 있으면 Step Functions**입니다. 그리고 그 위에 버스 종류·재시도 기본값·DLQ·동시성·멱등성 다섯 가지를 먼저 못 박아 두면, 2027년에 새 리전·새 기능이 추가돼도 설계를 흔들지 않아도 됩니다.
