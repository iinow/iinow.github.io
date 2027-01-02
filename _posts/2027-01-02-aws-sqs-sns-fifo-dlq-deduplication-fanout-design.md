---
layout: post
title: "AWS SQS와 SNS 실무 설계 — Fair Queue, 1 MiB 페이로드, FIFO 고처리량, DLQ Redrive, 팬아웃·필터까지"
summary: "SQS Fair Queue와 1 MiB 페이로드, FIFO 고처리량·중복 제거, DLQ Redrive, SNS 팬아웃·필터·요금까지 공식 문서로 정리합니다."
image: /img/og/aws-sqs-sns-fifo-dlq-deduplication-fanout-design.png
image_alt: "AWS SQS와 SNS 실무 설계 — Fair Queue, 1 MiB 페이로드, FIFO 고처리량, DLQ Redrive, 팬아웃·필터까지"
category: 개발
lang: ko
ref: aws-sqs-sns-fifo-dlq-deduplication-fanout-design
---

<dl class="facts">
  <div><dt>SQS 최대 페이로드</dt><dd>1<small>MiB</small></dd></div>
  <div><dt>중복 제거 창</dt><dd>5<small>분</small></dd></div>
  <div><dt>Fair 요청 단가</dt><dd>$0.10</dd></div>
  <div><dt>서울 FIFO 한도</dt><dd class="long">2,400<small>TPS</small></dd></div>
</dl>

메시지 큐 장애의 상당수는 처리량이 부족해서가 아니라 **기본값과 전제가 어긋난 상태**에서 시작됩니다. FIFO 큐를 만들었는데 서울 리전 고처리량 한도가 2,400 TPS라서 병목이 생기고, 표준 큐에 테넌트 하나가 몰려 다른 테넌트의 dwell time이 치솟고, DLQ를 붙였지만 보존 기간이 원 큐보다 짧아 메시지가 먼저 사라지고, 256 KiB를 넘는 페이로드를 S3로 우회하려고 클라이언트 라이브러리를 붙였는데 2025년 이후 기본 상한이 1 MiB로 올라간 것을 모르는 식입니다.

2025년부터 2026년 사이 Amazon SQS와 SNS는 꽤 크게 바뀌었습니다. SQS에는 **Fair Queue**(2025-07-21)와 **1 MiB 페이로드**(2025-08-04)가 들어왔고, SNS에는 **FIFO 고처리량 모드**(2025-01-21), **표준 토픽의 Fair Queue 연동**(2025-07-31), **새 필터 연산자 3종**(2025-07-31), **1 MiB 페이로드 옵트인**(2026-09-18)이 추가됐습니다. 그 사이 SNS Message Data Protection은 신규 고객에게 닫혔고(2026-04-30), EventBridge도 1 MiB를 지원하기 시작했습니다(2026-01-29).

이 글은 2026년 12월 말~2027년 1월 초 공식 문서(`docs.aws.amazon.com/sqs/`, `sns/`, AWS General Reference, 요금 페이지, AWS 가격 목록 파일 SQS 2026-12-10·SNS 2026-12-15, What's New)를 확인해 실무 설계 순서대로 정리합니다. 달러 금액은 서울(`ap-northeast-2`)과 `us-east-1`을 가격 목록으로 직접 비교했고, 문서끼리 숫자가 다른 곳은 둘 다 적었습니다.

1. 2025~2026 변화와 선택 기준 — SQS Standard·FIFO·Fair Queue, SNS Standard·FIFO
2. SQS Fair Queue — 노이지 네이버 감지, 조용한 테넌트 우선, SNS 표준 토픽 연동
3. FIFO 고처리량·중복 제거·파티셔닝 — 리전별 TPS, 5분 중복 제거 창, SNS FIFO
4. 1 MiB 페이로드 — SQS·SNS·EventBridge의 조건 차이와 청크 과금
5. Visibility Timeout, DLQ, Redrive, Lambda ESM
6. SNS 팬아웃·필터 정책·요금·트러블슈팅·체크리스트 12항목

## 1. 2025~2026 변화와 선택 기준

### 1.1 2025~2026 변경 타임라인

| 날짜 · 서비스 | 변경과 실무 의미 |
|---|---|
| 2025-01-21 SNS | FIFO 토픽 고처리량 모드 `FifoThroughputScope=MessageGroup` 도입. 기본은 그룹당 300 MPS·토픽당 3,000 MPS(또는 20 MB/s) |
| 2025-07-17 SNS | 교차 리전 전달 확대. 옵트인 리전 간 SQS·Lambda 전달, 기본 리전→옵트인 리전 Lambda 전달 추가 |
| 2025-07-21 SQS | Fair Queue 출시. 표준 큐 메시지에 `MessageGroupId`를 넣으면 노이지 네이버를 감지해 조용한 테넌트에게 우선권 |
| 2025-07-31 SNS | 표준 토픽의 `MessageGroupId`가 구독 SQS 표준 큐의 Fair Queue를 활성화. 같은 날 필터 연산자 wildcard·anything-but wildcard·anything-but prefix 추가 |
| 2025-08-04 SQS | 최대 메시지 크기 256 KiB → 1 MiB. 표준·FIFO 모두, Lambda 이벤트 소스 매핑(ESM)도 1 MiB 지원 |
| 2026-01-29 EventBridge | 이벤트 버스 최대 페이로드 256 KB → 1 MB |
| 2026-04-30 SNS | Message Data Protection이 신규 고객에게 종료. 기존 정책은 계속 동작, 대안은 Lambda + Amazon Bedrock Guardrails |
| 2026-09-18 SNS | `MaximumMessageSize` 토픽 속성 옵트인으로 최대 1 MiB. 256 KiB를 넘기면 구독 프로토콜과 구독 수 제한이 붙음 |

### 1.2 무엇을 고를까

| 선택지 | 핵심과 쓰는 경우 |
|---|---|
| SQS 표준 | 순서 보장 없음, 거의 무제한 처리량. 작업 분산·버퍼링의 기본값 |
| SQS 표준 + Fair Queue | 표준 큐에 `MessageGroupId`를 붙여 테넌트별 dwell time을 보호. 순서는 보장하지 않음 |
| SQS FIFO | 메시지 그룹 단위 엄격한 순서와 5분 중복 제거. 기본 300 TPS/API 동작, 고처리량 모드로 확장 |
| SNS 표준 토픽 | 하나의 이벤트를 여러 SQS·Lambda·HTTP·SMS로 팬아웃. 구독별 필터 정책과 DLQ |
| SNS FIFO 토픽 | SQS 큐로만 전달(FIFO·표준 큐 모두 구독 가능). 순서·중복 제거. 이메일·SMS·HTTP 직접 구독 불가 |

처음 던지는 질문은 세 가지입니다. **순서가 필요한가**(FIFO), **같은 큐를 여러 테넌트가 공유하는가**(Fair Queue), **하나의 이벤트를 여러 소비자에게 보내는가**(SNS 팬아웃)입니다. 세 질문에 모두 "아니오"라면 SQS 표준 단일 큐가 가장 단순하고 저렴합니다.

```mermaid
flowchart TB
  A["메시지 전달 설계"] --> B{"순서 보장이 필요한가?"}
  B -->|"예"| C{"한 그룹에 처리량이 큰가?"}
  C -->|"예"| D["SQS FIFO + 고처리량 모드"]
  C -->|"아니오"| E["SQS FIFO 기본 모드"]
  B -->|"아니오"| F{"테넌트별 dwell time 공정성?"}
  F -->|"예"| G["SQS Standard + Fair Queue"]
  F -->|"아니오"| H{"여러 구독자에게 팬아웃?"}
  H -->|"예"| I["SNS 토픽 + 구독 필터"]
  H -->|"아니오"| J["SQS Standard 단일 큐"]
```

## 2. SQS Fair Queue — 노이지 네이버를 in-flight 분포로 감지

### 2.1 동작 원리

Fair Queue는 여러 테넌트가 공유하는 표준 큐에서 한 테넌트가 큐를 막아 다른 테넌트의 **dwell time**(큐 도착부터 처리 완료까지 머문 시간)을 늘리는 문제를 자동으로 완화합니다. 프로듀서가 테넌트 식별자를 `MessageGroupId`에 실어 보내면, SQS가 처리 중인 **in-flight 상태의 분포**를 감시해 노이지 네이버를 판별하고 다른 테넌트의 메시지 전달을 우선합니다.

- **켜는 방법은 `MessageGroupId` 하나뿐입니다.** 모든 SQS 표준 큐에서 `MessageGroupId`가 있는 메시지에 자동 적용되고, 컨슈머 코드 변경·API 지연 영향·처리량 제한이 없습니다. `MessageGroupId`가 없는 메시지는 각자 별도 테넌트로 취급되므로, 공정성을 원하면 모든 메시지에 테넌트 ID(고객 ID, 클라이언트 ID, 요청 유형)를 붙이는 것이 권장됩니다.
- **감지는 두 지표로 합니다.** ① 동시성 점유율(concurrency share): 그 테넌트의 in-flight 메시지가 큐 전체의 **10%를 넘고 자기 메시지가 30건 이상**일 때. ② 처리 시간 점유율(processing time share): 메시지는 적어도 처리 시간이 길어 최근 소비자 처리 시간의 **10%를 넘을 때**입니다. 둘 중 하나만 넘어도 노이지 네이버로 표시되며, 분산 시스템이라 임계값은 근사치입니다.
- **우선순위만 바꿉니다.** 노이지 테넌트의 메시지를 버리거나 스로틀하지 않습니다. 조용한 테넌트 메시지가 대기 중이면 그것을 먼저 전달하고, 없으면 노이지 테넌트 메시지도 평소처럼 전달합니다. 노이지 테넌트가 여럿이면 in-flight가 가장 적은 쪽부터 줍니다.
- **해제 조건**은 그 테넌트의 백로그가 다 소비되거나, **5분 연속으로 in-flight가 없을 때**입니다.
- **테넌트별 소비율 제한은 없습니다.** 테넌트 수 제한도 없고, 처리량도 표준 큐처럼 거의 무제한입니다. 그래서 "공정성"은 보장된 몫을 나눠 주는 것이 아니라, 조용한 테넌트의 지연을 지켜 주는 방향으로 동작합니다.
- **동시성이 너무 낮으면 감지가 약해집니다.** 동시성 점유율이 임계값 아래면 처리 시간 점유율만으로 감지되므로, 컨슈머의 동시 처리량을 충분히 크게 잡아야 합니다. Lambda ESM이면 함수 동시성과 배치 크기가 in-flight 수를 결정하므로 함께 봅니다.

```mermaid
flowchart TB
  P["프로듀서가 테넌트 ID 부여"] --> Q["SQS Standard 큐"]
  Q --> D{"노이지 네이버 감지"}
  D -->|"점유율 > 10% · 30건 이상"| N["노이지 그룹으로 표시"]
  D -->|"처리 시간 점유율 > 10%"| N
  D -->|"해당 없음"| R["조용한 그룹 우선 전달"]
  N --> R
  R --> C["컨슈머 — 코드 변경 없음"]
```

### 2.2 SNS Standard에서의 Fair Queue

2025-07-31부터 SNS 표준 토픽에 게시할 때도 `MessageGroupId`를 지정할 수 있습니다. 그룹 ID는 **구독된 SQS 표준 큐에만 전달**되어 구독 큐의 Fair Queue를 켜고, 다른 엔드포인트 유형(HTTP, 이메일, Lambda 등)에는 쓰이거나 전달되지 않습니다. 값 검증은 FIFO 토픽과 같습니다(최대 128자, 영숫자와 지정 문장부호). SNS 표준 토픽은 순서를 보장하지 않으므로, 여기서 `MessageGroupId`는 순서가 아니라 공정성 식별자로만 취급해야 합니다.

### 2.3 모니터링과 과금

Fair Queue는 일반 큐 지표 위에 **조용한 그룹 기준 지표**를 따로 발행합니다. 노이지 테넌트 때문에 큐 전체 지표가 나빠져도, quiet 그룹 지표는 조용한 테넌트가 영향을 받지 않았는지 보여 줍니다.

| 지표 | 의미 |
|---|---|
| `ApproximateNumberOfNoisyGroups` | 노이지로 판정된 메시지 그룹 수 |
| `ApproximateNumberOfMessagesVisibleInQuietGroups` | 노이지 그룹을 제외한 가시 메시지 수(진짜 백로그) |
| `ApproximateNumberOfMessagesNotVisibleInQuietGroups` | 노이지 그룹을 제외한 in-flight 메시지 수 |
| `ApproximateNumberOfMessagesDelayedInQuietGroups` | 노이지 그룹을 제외한 지연 메시지 수 |
| `ApproximateAgeOfOldestMessageInQuietGroups` | 노이지 그룹을 제외한 가장 오래된 메시지 나이 |

특정 테넌트가 원인인지 찾으려면 CloudWatch Contributor Insights로 상위 N 기여자를 보는 것이 고카디널리티 지표 비용을 줄입니다.

과금은 **표준 요청 요금에 Fair queue 요청 요금을 더한 이중 과금**입니다. 메시지 송신·수신·삭제·가시성 변경 요청에 `MessageGroupId`가 있는 메시지가 최소 1건 포함되면 Fair queue 요율($0.10/100만 요청, 서울·버지니아 동일)이 붙고, 나머지 API는 표준 요율만 붙습니다. 즉 테넌트 ID를 붙이는 순간 그 큐의 핵심 API 비용이 25% 오릅니다(`$0.40 → $0.50`/100만).

```bash
aws sqs send-message \
  --queue-url https://sqs.ap-northeast-2.amazonaws.com/123456789012/events-queue \
  --message-body '{"eventId":"evt-1042","tenantId":"tenant-42"}' \
  --message-group-id tenant-42
```

```java
SqsClient sqs = SqsClient.builder().region(Region.AP_NORTHEAST_2).build();

// 표준 큐 + Fair Queue: MessageGroupId = 테넌트 ID (순서 보장 없음)
sqs.sendMessage(SendMessageRequest.builder()
    .queueUrl(queueUrl)
    .messageBody(body)
    .messageGroupId("tenant-" + tenantId)
    .build());

// FIFO: 그룹 ID + 중복 제거 ID
sqs.sendMessage(SendMessageRequest.builder()
    .queueUrl(fifoQueueUrl)
    .messageBody(body)
    .messageGroupId("order-" + orderId)
    .messageDeduplicationId(eventId)
    .build());
```

## 3. FIFO 고처리량·중복 제거·파티셔닝

### 3.1 기본 모드와 고처리량 모드

FIFO 큐는 기본 모드에서 **API 동작(SendMessage·ReceiveMessage·DeleteMessage)당 300 TPS**, 배치 10건이면 3,000 메시지/초입니다. 고처리량 모드는 큐 속성 두 개를 바꿔 켭니다.

- `DeduplicationScope=messageGroup` — 중복 제거 범위를 큐 전체에서 메시지 그룹 단위로.
- `FifoThroughputLimit=perMessageGroupId` — 처리량 한도를 큐가 아니라 메시지 그룹 ID 단위로.

콘솔에서는 "Enable high throughput FIFO" 하나로 두 속성이 함께 설정됩니다. 둘 중 하나라도 바꾸면 일반 처리량 모드로 돌아가고, 중복 제거는 지정한 범위대로 동작합니다. SQS는 FIFO 데이터를 내부 **파티션**에 저장하며, `MessageGroupId`를 해시해 어느 파티션에 넣을지 정합니다. 파티션당 배치 3,000 메시지/초(비배치 300 TPS)이고, 트래픽이 파티션 한도에 가까워지면 리전 쿼터까지 자동으로 파티션이 늘고, 사용률이 낮으면 줄어듭니다. 그래서 그룹 ID를 다양하게 나눌수록 병렬성이 올라갑니다.

| 리전 그룹 | 비배치 TPS | 배치 메시지/초 |
|---|---|---|
| 버지니아 · 오리건 · 아일랜드 | 70,000 | 700,000 |
| 오하이오 · 프랑크푸르트 | 19,000 (일반 참조는 18,000) | 190,000 (일반 참조는 180,000) |
| 뭄바이 · 싱가포르 · 시드니 · 도쿄 · 스페인 | 9,000 | 90,000 |
| 런던 · 상파울루 | 4,500 | 45,000 |
| 그 밖의 모든 리전(서울 포함) | 2,400 | 24,000 |

같은 표가 문서 두 곳에서 다릅니다. SQS 메시지 쿼터(Developer Guide)는 오하이오·프랑크푸르트를 19,000 TPS·190,000 MPS, 스페인을 9,000 그룹에 넣고, AWS General Reference의 서비스 쿼터 표는 18,000·180,000에 스페인 없이 적혀 있습니다. **서울(`ap-northeast-2`)은 두 문서 모두 "그 밖의 리전"으로 2,400 TPS·24,000 MPS**이므로, 서울에서 고처리량 FIFO를 쓸 때는 이 한도와 메시지 그룹 수를 먼저 계산해야 합니다.

배치 API를 쓸 때는 같은 `MessageGroupId`끼리 묶는 것이 좋고, 삭제는 한 번의 `ReceiveMessage`(`MaxNumberOfMessages=10`)로 받은 영수증 핸들끼리 `DeleteMessageBatch`로 묶는 것이 파티션 활용에 유리합니다. FIFO 큐의 in-flight 한도는 큐당 **120,000건**이고, 이 한도에 닿아도 오류를 내지 않고 처리에 영향만 줄 수 있어 AWS Support로 증설을 요청해야 합니다.

### 3.2 중복 제거 — 5분 창

| 항목 | 내용 |
|---|---|
| 중복 제거 창 | 5분. 이 안에 같은 `MessageDeduplicationId`로 다시 보내면 큐에 새로 들어가지 않음 |
| 명시 ID | `MessageDeduplicationId`를 보내면 그 값이 기준. 재시도에도 같은 ID를 쓰면 순서를 깨지 않고 중복도 생기지 않음 |
| 내용 기반 | `ContentBasedDeduplication=true`면 메시지 **본문**의 SHA-256 해시 사용. 메시지 속성은 해시에 포함되지 않음 |
| 고처리량 범위 | `DeduplicationScope=messageGroup`이면 그룹마다 5분 창, 기본은 큐 전체 하나의 창 |
| SNS FIFO | 게시 시 중복 제거 ID가 필수이며 구독 SQS FIFO 큐로 그대로 전달됨. 본문 기반도 속성 제외, 명시 ID가 있으면 명시 ID 우선 |
| 필터와 함께 | SNS FIFO 토픽에 메시지 필터를 걸면 최대 1회(at-most-once) 전달이 됨 |

FIFO 큐의 "정확히 한 번" 처리는 조건부입니다. 같은 그룹의 메시지는 앞 메시지가 삭제되거나 가시성 제한 시간이 만료될 때까지 다음 메시지가 보이지 않고, 그룹 안에서만 순서가 지켜집니다. 프로듀서가 5분 안에 같은 중복 제거 ID로 재시도하면 중복이 생기지 않지만, 컨슈머가 처리 후 삭제하기 전에 가시성 시간이 끝나면 다시 받을 수 있으므로 멱등성은 여전히 애플리케이션 몫입니다. SNS FIFO의 exactly-once도 구독 SQS FIFO 큐 존재·권한, 가시성 시간 안 삭제, 필터 없음, 네트워크 단절 없음 네 조건이 모두 맞을 때만 성립합니다.

### 3.3 SNS FIFO 고처리량과 전달 규칙

SNS FIFO 토픽은 기본이 `FifoThroughputScope=Topic`이고, 이때 중복 제거는 토픽 전체, 처리량은 **토픽당 3,000 MPS 또는 20 MB/s 중 먼저 걸리는 쪽**입니다. `MessageGroup`으로 바꾸면 중복 제거가 그룹 단위가 되고 처리량은 리전 계정 쿼터까지 올라갑니다. 이 값은 한 번 바꾸면 `Topic`으로 되돌릴 수 없어 생성 시에 정하는 것이 권장됩니다.

- **리전별 게시 한도(계정당)**: 버지니아 30,000 MPS, 오리건·아일랜드 9,000 MPS, 오하이오·북캘리포니아·뭄바이·**서울**·싱가포르·시드니·도쿄·프랑크푸르트는 표준 1,500 MPS·FIFO 3,000 MPS, 그 밖의 리전은 표준 300·FIFO 3,000 MPS입니다.
- **그룹당 상한은 300 MPS**입니다. 고처리량 모드에서도 메시지 그룹 하나는 300 MPS를 넘지 못하므로, 처리량을 올리려면 그룹 ID를 많이 만들어야 합니다.
- **급증 시 일시 스로틀**이 생길 수 있고, 토픽이 확장될 때까지 중복 제거 창만큼 이어질 수 있습니다. 그래서 `MessageGroup`은 토픽 생성 시에 켜는 편이 좋습니다.
- **구독 큐도 같이 올려야 합니다.** 고처리량 SNS FIFO 토픽에 구독된 SQS FIFO 큐가 있으면 그 큐에도 고처리량 모드를 켜는 것이 권장됩니다.
- **전달 대상**: SNS FIFO 토픽은 SQS FIFO 큐(순서·중복 제거 유지)와 SQS 표준 큐(순서 비보장, 중복 가능)로 전달할 수 있습니다. 이메일·SMS·모바일 푸시·HTTP(S) 같은 고객 관리 엔드포인트는 구독 자체가 오류가 나고, Lambda는 SQS 큐를 경유해야 합니다.
- **교차 리전 FIFO**는 리전 간 지연 때문에 같은 그룹 안에서 처리량이 줄 수 있습니다.

```bash
aws sqs create-queue --queue-name orders.fifo \
  --attributes '{
    "FifoQueue":"true",
    "ContentBasedDeduplication":"false",
    "DeduplicationScope":"messageGroup",
    "FifoThroughputLimit":"perMessageGroupId",
    "VisibilityTimeout":"60",
    "MessageRetentionPeriod":"345600",
    "ReceiveMessageWaitTimeSeconds":"20"
  }'

aws sns create-topic --name order-events.fifo \
  --attributes FifoTopic=true,FifoThroughputScope=MessageGroup
```

## 4. 1 MiB 페이로드 — 서비스마다 조건이 다르다

### 4.1 상한 비교

| 서비스 | 최대 크기와 조건 |
|---|---|
| SQS | 기본·최대 **1 MiB**(1,048,576바이트, 속성 포함). 2025-08-04부터. 그보다 크면 Extended Client의 S3 포인터로 2 GB(Java·Python, 동기 클라이언트만) |
| SNS | 기본 256 KiB. `MaximumMessageSize`를 1,024~1,048,576으로 올려야 1 MiB. 256 KiB 초과 시 SQS·Firehose·Lambda 구독만, 토픽당 구독 100개 이하 |
| EventBridge | 1 MiB(2026-01-29, 일부 신규 리전 제외) |
| Lambda | 비동기 호출 1 MiB(SQS ESM 포함). 동기 호출은 6 MB이고, SQS 배치 이벤트 전체 크기도 이 6 MB 상한을 넘을 수 없음 |

### 4.2 SQS 1 MiB — 기본값이 올라갔다

SQS는 표준·FIFO 모두 최대 메시지 크기가 **1 MiB**이고, `MaximumMessageSize`도 1,024~1,048,576바이트 범위에서 정할 수 있습니다. 크기 제한에는 본문뿐 아니라 메시지 속성의 이름·타입·값도 포함됩니다. 배치 하나(1~10건)의 **총 페이로드도 1 MiB**를 넘지 않아야 하고, Lambda ESM도 1 MiB 페이로드를 그대로 받습니다. AWS General Reference의 SQS 쿼터 표에는 아직 `Message Size 256 KB`로 적힌 곳이 있지만, Developer Guide의 메시지 쿼터·`SendMessage` API·요금 페이지가 모두 1 MiB를 기준으로 하므로 문서가 덜 갱신된 쪽으로 보입니다.

- **요금 함정**: SQS 요청은 페이로드 **64 KB 청크마다 1요청**으로 과금됩니다. 1 MiB 메시지 하나는 **16요청**, 200 KB 메시지는 4요청입니다. 256 KiB 시절에는 4요청이던 메시지가 1 MiB로 커지면서 요청료가 16배가 되니, 큰 페이로드를 그대로 보내기 전에 비용을 계산해야 합니다.
- **더 큰 메시지**: SQS Extended Client Library(Java·Python)가 S3에 본문을 두고 참조만 SQS에 넣어 최대 2 GB까지 보낼 수 있습니다. 이 라이브러리는 동기 클라이언트에서만 동작합니다.
- 1 MiB 상한은 설정으로 켜는 것이 아니라 새 큐와 기존 큐에 자동 적용됩니다. 예전에 `MaximumMessageSize`를 256 KiB로 명시해 둔 큐만 값을 다시 올려야 합니다.

```bash
aws sqs set-queue-attributes \
  --queue-url https://sqs.ap-northeast-2.amazonaws.com/123456789012/orders-queue \
  --attributes MaximumMessageSize=1048576
```

### 4.3 SNS 1 MiB — 옵트인과 대가

SNS의 기본 상한은 여전히 **256 KiB**(262,144바이트)입니다. 토픽 속성 `MaximumMessageSize`를 1,024~1,048,576바이트 사이로 올려야 1 MiB를 받습니다. 2026-09-18에 모든 리전에 들어왔고, 256 KiB를 넘기려면 다음 조건을 **토픽이 만족해야** 합니다. 하나라도 어기면 `InvalidParameter`가 납니다.

| 조건 | 256 KiB 초과 시 |
|---|---|
| 구독 프로토콜 | Amazon SQS, Amazon Data Firehose, AWS Lambda만. HTTP(S)·이메일·SMS·모바일 푸시는 불가 |
| 구독 수 | 토픽당 **100개 이하**(기존 토픽을 올릴 때도 이미 100개 이하면 되고, 미지원 구독이 하나라도 있으면 거부) |
| 크기 검증 | 본문 + 메시지 속성 합계를 `MaximumMessageSize`와 비교. 초과 시 `InvalidParameter` |
| `PublishBatch` | 배치에 담긴 **모든 메시지 합계**를 토픽의 `MaximumMessageSize`와 비교. 1 MiB 메시지 여러 건은 배치 불가 |
| SQS 구독 | 구독한 SQS 큐의 `MaximumMessageSize`는 적용되지 않고 **토픽의 `MaximumMessageSize`**가 실효 상한 |
| Firehose 구독 | 레코드 상한이 1,000 KiB(1,024,000바이트)이고 SNS 메타데이터가 포함되므로, Firehose가 있으면 토픽 상한을 그보다 낮게 |
| Lambda 구독 | 비동기 호출 상한 1 MiB. 추가 설정 없음 |

- **요금 함정**: SNS 표준 토픽은 게시 데이터 **64 KB 청크마다 1요청**이므로 1 MiB 게시는 16요청입니다. 반면 FIFO 토픽은 1 KB~최대 1 MiB를 **메시지 1건(최소 1 KB)**으로 세고, 별도로 GB당 페이로드 요금이 붙습니다.
- **더 큰 메시지**: SNS Extended Client Library(Java)는 S3 포인터로 최대 2 GB, 표준·FIFO 토픽 모두 지원합니다.

```bash
aws sns set-topic-attributes \
  --topic-arn arn:aws:sns:ap-northeast-2:123456789012:order-events \
  --attribute-name MaximumMessageSize \
  --attribute-value 1048576
```

### 4.4 인라인 vs 클레임 체크 — 1 MiB가 생겼다고 다 담지 말 것

| 방식 | 쓰는 경우와 비용 |
|---|---|
| 인라인(≤1 MiB) | 단순하고 소비자 코드 변경이 없음. 64 KB 청크당 요청 과금, 소비자 메모리·처리 시간 증가 |
| S3 포인터(Extended Client, 2 GB) | 1 MiB 초과, 여러 소비자가 같은 데이터를 재사용, 감사·추적이 필요. S3 저장·요청 요금 별도, 동기 클라이언트만 |
| 압축(gzip 등) | 1 MiB 안에 더 담을 수 있지만 CPU 오버헤드와 압축률 예측이 필요 |
| 데이터 분할 | 이벤트를 작은 단위로 나눠 순서를 직접 관리. 복잡도가 가장 큼 |

1 MiB가 기본이 됐어도, **소비자 여러 곳이 같은 큰 데이터를 읽는 경우**나 감사·재현이 중요한 경우에는 claim check(S3 포인터)가 여전히 낫습니다. 큰 페이로드를 인라인으로 옮기면 Lambda 메모리와 실행 시간이 함께 늘어나므로 부하 테스트를 다시 해야 합니다.

## 5. Visibility Timeout, DLQ, Redrive, Lambda ESM

### 5.1 가시성 제한 시간과 Long Polling

| 항목 | 기본값·범위·주의 |
|---|---|
| 가시성 제한 시간 | 기본 30초, 0~12시간. `ChangeMessageVisibility`로 연장·단축, 0이면 즉시 다른 컨슈머에게 노출 |
| 하트비트 | 처리 시간이 긴 작업은 주기적으로 연장. 최대 12시간 상한은 넘을 수 없음 |
| 긴 폴링 | `WaitTimeSeconds` 1~20초. 큐 기본값은 `ReceiveMessageWaitTimeSeconds`, 0이면 짧은 폴링 |
| 메시지 보존 | 기본 4일, 60초~14일 |
| 지연 전달 | `DelaySeconds` 0~15분 |
| 배치 | 요청당 최대 10건, 배치 전체 1 MiB |
| 표준 in-flight | 약 120,000건. 한도에서 짧은 폴링은 `OverLimit` 오류, 긴 폴링은 오류 없이 새 메시지를 안 돌려줌 |
| FIFO in-flight | 큐당 120,000건(오류 없이 처리 영향, 증설은 Support 요청). 그룹 병렬성은 `ApproximateNumberOfGroupsWithInflightMessages`로 확인 |

짧은 폴링은 서버 일부만 표본으로 조회해 메시지가 없어도 바로 빈 응답을 돌려주고, 긴 폴링은 모든 서버를 조회해 메시지가 생길 때까지 최대 20초 기다립니다. 빈 응답도 요청으로 과금되므로, 컨슈머가 노는 시간이 긴 서비스는 `ReceiveMessageWaitTimeSeconds=20`이 기본값처럼 되어야 합니다. `ChangeMessageVisibility`를 0으로 보내 받은 메시지를 처리하지 않고 바로 되돌리는 것도 재시도 지연을 줄이는 방법입니다.

### 5.2 DLQ와 Redrive Policy

| 항목 | 내용 |
|---|---|
| 계정·리전·타입 | DLQ는 원 큐와 같은 계정·리전, 같은 타입이어야 함. FIFO 원 큐는 FIFO DLQ만 |
| `maxReceiveCount` | 1~1,000. 이 횟수만큼 받고 삭제하지 않으면 DLQ로 이동 |
| 표준 큐 재정렬 | `maxReceiveCount > 3`이면 3회 이상 수신·미삭제 메시지를 큐 뒤로 이동. `ApproximateAgeOfOldestMessage`는 이 기준을 넘지 않은 다음 메시지의 나이를 보여 줌 |
| 보존 함정(표준) | DLQ로 옮겨도 **원래 enqueue 타임스탬프 유지**. DLQ 보존 기간이 원 큐보다 짧으면 먼저 만료됨 |
| 보존 함정(FIFO) | DLQ로 옮길 때 **enqueue 타임스탬프를 초기화** |
| 순서 | 순서가 중요한 FIFO에는 DLQ를 쓰지 말라고 공식 문서가 권고(순서가 깨질 수 있음) |
| `RedriveAllowPolicy` | DLQ에 붙는 정책. `allowAll`(기본), `byQueue`(원 큐 ARN 최대 10개), `denyAll` |
| DLQ 알람 | 자동 이동은 `NumberOfMessagesSent`에 잡히지 않음. `ApproximateNumberOfMessagesVisible`로 알람 |
| 보존 기간 권장 | DLQ 보존을 원 큐보다 길게, 가능하면 14일 |

### 5.3 DLQ Redrive — 메시지를 되돌리는 API

| API | 역할 |
|---|---|
| `StartMessageMoveTask` | DLQ에서 대상 큐로 비동기 이동 시작. 기본 대상은 원 큐, 같은 타입이면 다른 큐도 가능 |
| `ListMessageMoveTasks` | 해당 DLQ의 최근 작업 최대 10개 조회 |
| `CancelMessageMoveTask` | `RUNNING` 상태 작업 취소. 이미 옮긴 메시지는 남음 |
| 필요 권한 | DLQ에 Receive·Delete·GetQueueAttributes·Start(취소는 Cancel), 대상 큐에 SendMessage, SSE면 KMS Decrypt·GenerateDataKey |

Redrive는 한 번에 최대 **36시간**, 계정당 활성 작업 **100개**까지이고, 콘솔에서 지정하는 사용자 속도 상한은 **500 메시지/초**입니다. 이동 중 메시지 필터링·수정은 지원하지 않습니다. Redrive한 메시지는 **새 메시지로 취급**되어 보존 기간이 초기화되고 새 `messageId`·`enqueueTime`이 붙습니다. FIFO 큐에서 FIFO DLQ로 갈 때는 중복 제거 ID가 원 메시지 ID로 바뀌어, 같은 중복 제거 ID를 쓰던 독립 메시지 둘이 DLQ에서 합쳐지지 않게 합니다. Redrive된 메시지는 새 프로듀서의 메시지와 도착 순서대로 섞여 들어가므로, 순서에 의존하는 소비자는 속도를 낮춰 천천히 올리고 멱등성을 확인해야 합니다.

```bash
aws sqs start-message-move-task \
  --source-arn arn:aws:sqs:ap-northeast-2:123456789012:orders-dlq.fifo \
  --destination-arn arn:aws:sqs:ap-northeast-2:123456789012:orders.fifo \
  --max-number-of-messages-per-second 50

aws sqs list-message-move-tasks \
  --source-arn arn:aws:sqs:ap-northeast-2:123456789012:orders-dlq.fifo
```

### 5.4 Lambda ESM과 SQS

| 설정 | 권장·제한 |
|---|---|
| 가시성 제한 | 함수 타임아웃의 **최소 6배**. 배치 창이 0보다 크면 `6 × 타임아웃 + 배치 창` |
| 함수 타임아웃 | 큐 가시성 제한 시간 이하여야 함(ESM 생성·수정 때 검증, 함수 타임아웃만 바꿀 때는 검증 안 함) |
| `maxReceiveCount` | 최소 5 권장 |
| 배치 크기 | 표준 최대 10,000, FIFO 10(프로비저닝 모드 10,000). 10건 초과면 배치 창 ≥1초 |
| 배치 창 | 0~300초. FIFO는 프로비저닝 모드에서만 설정 가능 |
| 부분 배치 실패 | `ReportBatchItemFailures`로 실패 항목만 재시도. 없으면 배치 전체가 다시 보임 |
| 프로비저닝 모드 | 폴러 최소 2~200(기본 2), 최대 2~10,000(기본 200). 폴러당 1 MB/s·동시 호출 10·폴링 10/s, 최대 100,000 동시 호출. 추가 요금 |
| 기본 확장 | 5개 배치로 시작, 분당 300개씩 늘어 최대 1,250 동시 호출. 예약 동시성을 쓰면 최소 5 |
| 페이로드 | 배치 이벤트 전체가 동기 호출 6 MB 상한 이하 |

Lambda가 SQS 메시지를 처리하다 실패하면 기본은 배치 전체를 큐로 돌려보내고, 가시성 시간이 지나면 다시 받습니다. 부분 배치 응답을 쓰지 않으면 성공한 메시지까지 다시 처리되므로 `ReportBatchItemFailures`를 켜고, 함수 타임아웃을 키울 때는 큐 가시성 제한을 먼저 올려야 같은 메시지를 두 번 처리하는 일을 막습니다.

### 5.5 SNS 구독 DLQ

SNS의 DLQ는 토픽이 아니라 **구독**에 붙습니다. 구독과 DLQ는 같은 계정·리전이어야 하고, FIFO 토픽 구독은 FIFO 큐, 표준 토픽 구독은 표준 큐를 씁니다. AWS 관리 엔드포인트(SQS·Lambda)로의 서버 오류는 최대 100,015회·23일에 걸쳐 재시도하고, HTTP·SMTP·SMS·모바일 푸시는 50회·6시간입니다. 클라이언트 오류(엔드포인트 삭제, 권한 변경 등)는 재시도하지 않습니다. 암호화된 SQS를 DLQ로 쓰려면 SNS 서비스 프린시펄에 KMS 권한을 주는 사용자 관리 키 정책이 필요하고, DLQ 알람은 SQS DLQ와 마찬가지로 `ApproximateNumberOfMessagesVisible`로 겁니다.

## 6. SNS 팬아웃·필터·요금·운영

### 6.1 필터 정책과 새 연산자

SNS 구독 필터 정책은 JSON 객체로, `FilterPolicyScope`에 따라 메시지 **속성**(`MessageAttributes`, 기본값)이나 메시지 **본문**(`MessageBody`, 잘 형성된 JSON이어야 함)의 키를 평가합니다. 정책에 적은 모든 키가 맞아야 하고(AND), 한 키 안에서는 나열한 값 중 하나만 맞으면 됩니다(OR). 정책에 없는 키는 무시합니다.

| 연산자 | 예 |
|---|---|
| 정확 일치 | `"eventType": ["order.created"]` |
| anything-but | `"region": [{"anything-but": ["test", "staging"]}]` |
| prefix · suffix | `"orderId": [{"prefix": "ord-"}], "file": [{"suffix": ".json"}]` |
| anything-but prefix | `"tenant": [{"anything-but": {"prefix": "test-"}}]` (2025-07-31) |
| wildcard | `"eventType": [{"wildcard": "order.*"}]` (2025-07-31) |
| anything-but wildcard | `"path": [{"anything-but": {"wildcard": "*.tmp"}}]` (2025-07-31) |
| numeric | `"amount": [{"numeric": [">=", 100, "<", 500]}]` |
| IP · 대소문자 무시 · exists | CIDR 주소, `{"equals-ignore-case": "..."}`, `{"exists": false}` |

```json
{
  "eventType": [{"wildcard": "order.*"}],
  "amount": [{"numeric": [">=", 100]}],
  "tenant": [{"anything-but": {"prefix": "test-"}}]
}
```

필터 정책은 토픽당 200개, 계정당 10,000개까지이고, 정책을 추가·변경하면 전파에 최대 **15분**이 걸립니다. 속성 기반 필터링은 무료이지만, 본문 기반 필터링은 구독별로 스캔한 아웃바운드 데이터 GB당 과금되며 **매칭된 메시지와 필터에서 떨어진 메시지 모두** 계산되고 메시지당 최소 1 KB가 붙습니다.

| 설정 | 동작과 주의 |
|---|---|
| `FilterPolicyScope=MessageAttributes` | 기본값. 메시지 속성만 평가, 무료 |
| `FilterPolicyScope=MessageBody` | JSON 본문 평가. GB당 스캔 요금, 메시지당 최소 1 KB |
| `RawMessageDelivery=true` | SQS·Firehose는 SNS 봉투를 벗겨 본문만 전달. HTTP는 `x-amz-sns-rawdelivery: true` 헤더, 속성은 미전송 |
| Raw + SQS 속성 | 원시 전달 켠 SQS 구독은 속성 최대 100개. 넘으면 폐기되고 클라이언트 오류로 취급 |
| Raw + FIFO | 순서 번호 등 SNS 메타데이터가 사라짐 |
| SNS FIFO + 필터 | 필터링이 켜지면 at-most-once. exactly-once 조건에서 벗어남 |

### 6.2 팬아웃 구조와 교차 리전 전달

가장 흔한 팬아웃은 SNS 토픽 하나에 SQS 큐 여러 개를 구독시키고, 구독마다 필터 정책·원시 전달·DLQ를 따로 두는 구조입니다. 발행자는 토픽 하나만 알면 되고, 소비자별 버퍼·재시도·백로그를 큐 단위로 분리할 수 있습니다. FIFO 토픽이면 구독 큐도 FIFO로 두어야 순서와 중복 제거가 유지됩니다.

```mermaid
sequenceDiagram
  participant P as Producer
  participant T as SNS Topic
  participant Q1 as Billing Queue
  participant Q2 as Search Queue
  participant D as Billing DLQ
  P->>T: Publish eventType, amount, tenant
  T->>T: Evaluate each subscription filter
  T->>Q1: Match - deliver with raw body
  Note over Q2: No match - no delivery
  Q1->>Q1: Consumer retries until maxReceiveCount
  Q1->>D: Move after maxReceiveCount
  D-->>Q1: StartMessageMoveTask redrive
```

SNS 교차 리전 전달은 SQS 큐와 Lambda 함수로만 지원합니다. 기본 활성화 리전끼리는 `sns.amazonaws.com`, **옵트인 리전**이 끼면 구독 리소스 정책의 서비스 프린시펄을 `sns.<리전>.amazonaws.com`으로 바꿔야 합니다. 옵트인 리전은 2019-03-20 이후 생긴 리전(홍콩, 자카르타, 바레인, 밀란, 케이프타운 등)이고 서울은 기본 활성화 리전입니다. 2025-07-17 확대로 옵트인↔옵트인 SQS·Lambda 전달과 기본 리전→옵트인 Lambda 전달이 추가됐습니다. 같은 계정이 아니어도 구독은 가능하지만 확인 절차와 큐 정책이 필요합니다.

```hcl
resource "aws_sqs_queue" "orders_dlq" {
  name                      = "orders-dlq.fifo"
  fifo_queue                = true
  message_retention_seconds = 1209600
  sqs_managed_sse_enabled   = true
}

resource "aws_sqs_queue" "orders" {
  name                        = "orders.fifo"
  fifo_queue                  = true
  content_based_deduplication = false
  deduplication_scope         = "messageGroup"
  fifo_throughput_limit       = "perMessageGroupId"
  visibility_timeout_seconds  = 60
  receive_wait_time_seconds   = 20
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.orders_dlq.arn
    maxReceiveCount     = 5
  })
}

resource "aws_sqs_queue_redrive_allow_policy" "orders_dlq" {
  queue_url = aws_sqs_queue.orders_dlq.url
  redrive_allow_policy = jsonencode({
    redrivePermission = "byQueue"
    sourceQueueArns   = [aws_sqs_queue.orders.arn]
  })
}
```

### 6.3 요금 — 서울과 버지니아를 직접 비교

SQS 가격 목록(2026-12-10) 기준입니다. Tier1은 월 1,000억 요청까지이고, 무료 티어로 월 100만 요청이 모든 리전 합산으로 공제됩니다.

| 항목 | 서울 · us-east-1 |
|---|---|
| 표준 요청 Tier1 | `$0.40`/100만 (두 리전 동일) |
| 표준 요청 Tier2 · Tier3 | 서울 `$0.35` · `$0.32`, 버지니아 `$0.30` · `$0.24` |
| FIFO 요청 Tier1 | `$0.50`/100만 (두 리전 동일) |
| FIFO 요청 Tier2 · Tier3 | 서울 `$0.47` · `$0.43`, 버지니아 `$0.40` · `$0.35` |
| Fair queue 요청 | `$0.10`/100만 (두 리전 동일). 표준 요율에 가산 |
| 페이로드 청크 | 64 KB마다 1요청. 1 MiB = 16요청 |
| 청구 구분 | FIFO 큐의 송·수신·삭제·가시성 변경만 FIFO 요율, 나머지 API는 표준 요율 |

SNS 가격 목록(2026-12-15) 기준입니다. 표준과 FIFO가 서로 다른 구조이고, 서울은 FIFO의 여러 항목이 버지니아보다 20%가량 비쌉니다.

| 항목 | 서울 · us-east-1 |
|---|---|
| 표준 게시 요청 | `$0.50`/100만(월 100만 무료, 두 리전 동일) |
| 표준 페이로드 기반 필터 | 서울 `$0.11`/GB, 버지니아 `$0.09`/GB. 매칭·비매칭 모두, 메시지당 최소 1 KB. 속성 필터는 무료 |
| FIFO 게시 요청 | 서울 `$0.36`/100만, 버지니아 `$0.30`/100만 |
| FIFO 인그레스 페이로드 | 서울 `$0.0204`/GB, 버지니아 `$0.017`/GB |
| FIFO 구독자 메시지 | 서울 `$0.012`/100만, 버지니아 `$0.010`/100만(게시 수 × 구독 수) |
| FIFO 이그레스 | 서울 `$0.0012`/GB, 버지니아 `$0.001`/GB |
| FIFO 필터 스캔 | 서울 `$0.11`/GB, 버지니아 `$0.09`/GB |
| FIFO 아카이브 | 저장 서울 `$0.025`/GB-월·버지니아 `$0.023`, 처리 서울 `$0.13`/GB·버지니아 `$0.10` |
| 전달 · 청크 | SQS·Lambda 전달 요금 없음. SNS에서 나가는 데이터 전송은 인터넷 데이터 전송 요율. 표준 게시는 64 KB마다 1요청(1 MiB = 16요청), FIFO는 1 KB~1 MiB를 메시지 1건(최소 1 KB)으로 계산 |

간단한 계산 몇 가지입니다.

- **표준 큐 2,000만 건/월, 20 KB**: 건당 1요청이므로 요청 2,000만 − 무료 100만 = 1,900만 × `$0.40`/100만 = **`$7.60`**. 같은 트래픽에 Fair Queue를 붙이면 2,000만 × `$0.10`/100만 = `$2.00`이 더해져 **`$9.60`**입니다.
- **같은 2,000만 건을 FIFO로**: (2,000만 − 100만) × `$0.50`/100만 = **`$9.50`**. 표준보다 비싸지만 순서·중복 제거가 붙은 가격입니다.
- **1 MiB 메시지 100만 건(표준)**: 건당 16요청 → 1,600만 − 100만 = 1,500만 × `$0.40`/100만 = **`$6.00`**. 같은 2,000만 건 20 KB 예시($7.60)보다 데이터는 많지만 요청 수가 적어 싸게 나올 수 있습니다.
- **SNS FIFO 100만 게시, 10 KB, FIFO 구독 큐 3개**: 게시 `$0.36` + 인그레스 약 10 GB × `$0.0204` = `$0.204` + 구독자 메시지 300만 × `$0.012`/100만 = `$0.036` + 이그레스 약 30 GB × `$0.0012` = `$0.036` → **약 `$0.64`/월**입니다.

### 6.4 보안과 종료된 기능

- **SQS 암호화**: SSE-SQS(SQS 관리 키) 또는 SSE-KMS. SSE 큐에 대한 모든 요청은 HTTPS와 SigV4를 써야 하고, 익명 요청은 거부됩니다. SSE-KMS의 데이터 키 재사용 기간은 기본 300초(60~86,400초)이고 KMS 호출 요금은 별도입니다.
- **DLQ로 옮길 때 암호화 상태**: 암호화된 원 큐에서 암호화되지 않은 DLQ로 옮겨도 메시지는 암호화된 채로 남고, 반대 방향은 암호화되지 않은 채로 남습니다. DLQ에도 SSE를 켜는 것이 안전합니다.
- **SNS FIFO 암호화**: SNS FIFO도 KMS 키로 SSE를 지원합니다.
- **Message Data Protection**: 2026-04-30부터 신규 고객은 쓸 수 없습니다. 기존 정책은 계속 동작하지만 기능 개선은 없고 보안 업데이트만 제공됩니다. 공식 대안은 인바운드 SNS → Lambda(Amazon Bedrock Guardrails로 LOG·BLOCK·REDACT) → 아웃바운드 SNS 구조입니다.
- **fifo API 요청**: SNS API 요청 중 `CreateTopic`·`SetTopicAttributes` 등은 표준 요율이고, FIFO 토픽에 게시하는 `Publish`·`PublishBatch`만 FIFO 요율입니다.

### 6.5 증상별 트러블슈팅

| 증상 | 원인과 해결 |
|---|---|
| 특정 테넌트만 지연 | 표준 큐에 `MessageGroupId`가 없어 Fair Queue가 꺼져 있음. 모든 메시지에 테넌트 ID를 붙이고 `QuietGroups` 지표 확인 |
| 공정성이 안 보임 | 동시 in-flight가 적어 동시성 점유율이 감지되지 않음. 컨슈머 동시성·배치를 키우고 처리 시간 점유율 지표도 확인 |
| FIFO가 300 TPS에서 멈춤 | 기본 모드. `DeduplicationScope=messageGroup`·`FifoThroughputLimit=perMessageGroupId`를 켜고, 서울은 2,400 TPS·24,000 MPS 한도와 그룹 수 확인 |
| 특정 그룹만 밀림 | 그룹 하나에 트래픽이 몰려 파티션 하나만 사용. 주문 ID처럼 그룹을 더 잘게 나눠 파티션 분산 |
| 같은 메시지가 반복 처리됨 | 가시성 시간이 처리 시간보다 짧거나 부분 배치 실패 미구현. 하트비트·`ChangeMessageVisibility`, Lambda는 6×타임아웃과 `ReportBatchItemFailures` |
| 중복 메시지가 쌓임 | 내용 기반 해시는 본문만 봄(속성 제외). 안정적인 `MessageDeduplicationId`를 보내고 5분 창을 확인 |
| SNS 1 MiB 설정이 거부됨 | 구독이 100개 초과이거나 HTTP·이메일 구독이 남아 있음. SQS·Firehose·Lambda만 남기고 100개 이하로 |
| SNS `PublishBatch`만 실패 | 배치에 담긴 모든 메시지 합계가 `MaximumMessageSize`를 넘음. 메시지를 나눠 게시 |
| SQS 1 MiB로 바꿨더니 요청료가 16배 | 64 KB 청크당 1요청. 자주 읽는 큰 페이로드는 S3 포인터·압축 검토 |
| DLQ가 비었는데 메시지가 사라짐 | 표준 큐는 원래 enqueue 시각이 유지되어 DLQ 보존이 원 큐보다 짧으면 먼저 만료. DLQ 보존 14일로 |
| DLQ Redrive 후 순서가 뒤섞임 | Redrive는 보존·messageId를 초기화하고 새 메시지와 섞임. 속도 상한으로 천천히, 소비자 멱등성 확인 |
| 긴 폴링인데 `OverLimit` | 표준 큐 in-flight 약 120,000건 접근. 삭제 지연·누락 확인, 큐 분리 |
| 3회 받은 메시지가 뒤로 밀림 | 표준 큐 `maxReceiveCount > 3`의 재정렬 동작. 가시성 시간·DLQ 임계값 조정 |
| 필터를 바꿨는데 15분간 옛 규칙 | 필터 정책 전파 최대 15분. 속성 필터는 무료, 본문 필터는 GB 과금 |
| SNS FIFO에 이메일·Lambda 직접 구독 실패 | FIFO 토픽은 SQS 구독만 가능. Lambda는 SQS 큐를 경유 |
| FIFO에 DLQ를 붙였더니 순서가 깨짐 | 공식 문서도 순서가 중요한 FIFO의 DLQ를 경고. DLQ 재처리 순서와 그룹 ID를 따로 설계 |

### 6.6 실무 체크리스트 12항목

1. 순서·중복 제거가 필요한지로 FIFO를 고르고, 아니면 표준 큐에 Fair Queue가 필요한지(테넌트 공유·dwell time) 판단했는가. 셋 다 아니면 표준 큐 하나가 답이다.
2. 표준 큐의 모든 메시지에 테넌트 `MessageGroupId`를 붙였는가. Fair Queue는 순서를 보장하지 않고, 요청 요금 `$0.10`/100만이 가산된다는 것을 예산에 넣었는가.
3. Fair Queue의 `ApproximateNumberOfNoisyGroups`·`...InQuietGroups` 지표로 조용한 테넌트의 백로그와 나이를 모니터링하는가.
4. FIFO 고처리량은 두 속성을 모두 켰는가. 서울은 2,400 TPS·24,000 MPS 한도이고 메시지 그룹 수가 병렬성을 결정한다는 것을 반영했는가.
5. 중복 제거는 5분 창이고 내용 기반 해시는 속성을 보지 않는다는 점을 알고, 재시도에도 안정적인 `MessageDeduplicationId`를 쓰는가.
6. SNS FIFO는 `FifoThroughputScope=MessageGroup`을 생성 시 정했는가(되돌릴 수 없음). 구독 SQS FIFO 큐도 고처리량으로 켰는가.
7. SQS 1 MiB는 기본, SNS 1 MiB는 `MaximumMessageSize` 옵트인이며 256 KiB 초과 시 SQS·Firehose·Lambda·100 구독 제한이 붙는다는 것을 확인했는가. Firehose가 있으면 상한을 1,000 KiB 아래로 잡았는가.
8. 64 KB 청크 과금(1 MiB = 16요청), 배치 전체 1 MiB, SNS `PublishBatch` 합계 검증까지 요금·한도를 계산했는가.
9. 가시성 제한 시간을 실제 처리 시간에 맞추고 하트비트로 연장하는가. 최대 12시간을 넘지 않는가.
10. 긴 폴링 20초를 기본으로 켰는가. 표준 in-flight 약 120,000건의 `OverLimit`·무응답 동작과 FIFO 그룹 단위 병렬성을 이해했는가.
11. DLQ는 원 큐와 같은 타입·리전이고 보존 기간이 원 큐보다 긴가. 표준은 원 타임스탬프 유지·FIFO는 초기화, Redrive는 36시간·100 작업·500 msg/s·필터 불가·새 메시지 취급을 알고 있는가.
12. Lambda ESM은 6×타임아웃(+배치 창) 가시성, `ReportBatchItemFailures`, `maxReceiveCount ≥ 5`, 프로비저닝 모드 요금까지 맞췄는가. SNS 구독 DLQ와 필터 전파 15분도 운영 절차에 넣었는가.

### 6.7 마무리

SQS와 SNS 설계는 결국 **세 가지 질문과 기본값**으로 수렴합니다. 순서가 필요하면 FIFO(서울 고처리량은 2,400 TPS, 그룹당 중복 제거 5분), 테넌트 공유 큐의 지연을 지키려면 표준 큐에 `MessageGroupId`(Fair Queue, 요청당 `$0.10`/100만 추가), 여러 소비자에게 나눠 보내려면 SNS 토픽과 구독 필터(본문 필터는 GB 과금)입니다. 여기에 1 MiB 페이로드가 SQS에는 기본, SNS에는 옵트인과 100 구독 제한으로 들어왔고, DLQ는 보존 기간·타임스탬프·Redrive 규칙을 모르면 조용히 메시지를 잃거나 순서를 깨뜨립니다.

이 글의 연결로는, 큐·브로커를 한눈에 비교하려면 [메시지 큐 실무 설계](/posts/message-queue-kafka-rabbitmq-sqs-design/), 컨슈머 재시도·DLQ 패턴은 [Kafka 컨슈머 재시도와 DLQ](/posts/kafka-consumer-retry-dlq-design/), 이중 쓰기를 없애는 발행 패턴은 [Transactional Outbox](/posts/transactional-outbox-pattern/), 재시도 중복을 막는 키 설계는 [API 멱등성 키](/posts/idempotency-key-design/), 이벤트 버스·오케스트레이션과의 비교는 [EventBridge·Step Functions](/posts/aws-eventbridge-step-functions-orchestration-design/), Lambda 동시성·타임아웃은 [Lambda 콜드 스타트와 동시성](/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/), DLQ 알람·지표는 [CloudWatch Logs·메트릭·알람](/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/), 뒤단 로드 밸런서와 건강 검사는 [ALB·NLB 실무 설계](/posts/aws-alb-nlb-elb-routing-tls-mtls-design/)에서 이어집니다.
