---
layout: post
title: "Saga 패턴과 분산 트랜잭션 실무 설계 — Choreography·Orchestration, 보상 트랜잭션, Temporal까지"
summary: "Saga 패턴 실무 설계. 2PC의 한계와 ACD, Choreography·Orchestration 선택 기준, 보상 트랜잭션 3원칙, 격리성 부재 6대 대책, Temporal Java SDK 1.42.0과 Spring Boot 4.2 적용까지."
image: /img/og/saga-pattern-distributed-transaction-design.png
image_alt: "Saga 패턴과 분산 트랜잭션 실무 설계 — Choreography·Orchestration, 보상 트랜잭션, Temporal까지"
category: 개발
lang: ko
ref: saga-pattern-distributed-transaction-design
---

<dl class="facts">
  <div><dt>원전</dt><dd>1987</dd></div>
  <div><dt>격리성</dt><dd>ACD</dd></div>
  <div><dt>대책</dt><dd>6가지</dd></div>
  <div><dt>SDK</dt><dd>1.42.0</dd></div>
</dl>

## 주문 하나가 네 서비스를 건드릴 때

주문 서비스가 주문을 만들고, 재고 서비스가 재고를 예약하고, 결제 서비스가 카드를 승인하고, 배송 서비스가 배송을 생성합니다. 앞의 셋은 커밋됐는데 마지막 배송 생성이 실패하면 어떻게 될까요? 주문은 살아 있고, 재고는 빠졌고, 카드값은 나갔는데 택배는 없습니다. 서비스 하나 안이라면 `@Transactional` 하나로 끝날 일입니다. 트랜잭션이 서비스를 넘는 순간, 데이터베이스가 대신해 주던 원자성·격리성은 애플리케이션의 몫이 됩니다. `@Transactional` 자체의 함정은 [Spring @Transactional 실무 함정](/posts/spring-transactional-pitfalls/)에서 따로 정리했습니다.

분산 트랜잭션을 다루는 길은 크게 둘입니다. 모두가 동의할 때까지 락을 잡고 함께 커밋하는 **2PC(XA)**, 그리고 각 단계를 로컬 트랜잭션으로 커밋한 뒤 실패하면 앞선 결과를 의미적으로 되돌리는 **Saga**입니다. 1987년 논문에서 시작된 Saga가 2026년에 다시 Temporal·Spring Boot 4.2와 함께 이야기되는 이유는, 2PC가 답하지 못하는 영역이 그만큼 넓어졌기 때문입니다.

이 글은 왜 2PC 대신 Saga를 고르는지(그리고 언제 굳이 Saga를 쓰지 말아야 하는지), Choreography와 Orchestration을 무엇으로 가르는지, 보상 트랜잭션과 3단계 트랜잭션 분류, 격리성 부재(ACD)가 만드는 이상 현상과 6가지 대책, 마지막으로 Temporal Java SDK 1.42.0과 Spring Boot 4.2로 주문 Saga를 구현하는 방법까지 정리합니다.

## 1. 왜 2PC(XA) 대신 Saga인가

### 1.1 2PC(XA)가 무너지는 세 지점

2PC(Two-Phase Commit)는 Prepare와 Commit 두 국면으로 나뉩니다. 코디네이터(트랜잭션 매니저)가 참여자 모두에게 Prepare를 보내고, 전원이 “가능”이라고 답하면 Commit을 보냅니다. 데이터베이스 안에서는 잘 동작하지만 서비스 경계를 넘는 순간 세 가지가 걸립니다.

- **코디네이터 단일 장애점과 블로킹** — 코디네이터가 Prepare 이후 Commit 직전에 멈추면 참여자들은 이미 잡은 락을 쥔 채 “in-doubt” 상태로 기다립니다. 2PC는 대표적인 블로킹 프로토콜이고, 준비된 트랜잭션은 코디네이터가 복구될 때까지 풀리지 않습니다. 참여자가 하나라도 응답하지 않으면 전체가 커밋도 롤백도 못 합니다.
- **락 장기 점유와 가용성 결합** — Prepare 시점부터 Commit까지 행 잠금이 유지됩니다. 결제 승인처럼 외부 API를 기다리는 구간이 끼면 잠금 시간이 그대로 길어지고, 참여 서비스 하나가 내려가도 진행 중인 모든 트랜잭션이 멈춥니다. Chris Richardson은 이 점을 2PC의 “tight runtime coupling”이라고 부릅니다. ACID의 단순함을 얻는 대신, 모든 참여자가 동시에 살아 있어야 커밋할 수 있는 구조입니다.
- **이기종 리소스의 XA 미지원** — XA는 `XAResource`를 구현한 리소스 매니저(JDBC 드라이버, JMS 브로커 등)를 전제로 합니다. Kafka, Redis, MongoDB 같은 NoSQL 저장소와 메시지 브로커 대부분은 XA 트랜잭션 참여자를 제공하지 않습니다. 주문 DB·재고 DB·Kafka 토픽·S3를 함께 묶는 요즘 흐름에서는 2PC로 덮을 수 있는 범위 자체가 좁습니다.

물론 2PC가 사라진 것은 아닙니다. 같은 데이터베이스 제품을 쓰는 두 리소스, 또는 XA를 지원하는 메시지 브로커와 DB 사이처럼 경계가 작고 리소스가 동일 계열이면 여전히 유효한 선택입니다. 문제는 **서비스와 저장소가 실제로 나뉜 경계**에서 2PC를 기본값으로 두는 것입니다.

### 1.2 모듈러 모놀리스라면 Saga를 쓰지 않는다

Saga를 모든 분산 흐름의 정답처럼 소개하는 글이 많지만, 원작자 쪽 조언은 반대에 가깝습니다. Chris Richardson은 2023년 연재 “How modular can your monolith go?” 6편(2023-11-13)에서 모듈러 모놀리스의 트랜잭션 관리를 세 가지로 나눕니다.

1. **명령 하나 = ACID 트랜잭션 하나** — 가장 단순하고, 데이터베이스가 원자성과 격리성을 보장합니다.
2. **도메인 하나당 트랜잭션 하나** — 여러 도메인에 걸친 명령을 Saga로 구현합니다. 복잡도가 크게 올라갑니다.
3. **명령 하나에 여러 트랜잭션** — 결국 뒤의 두 가지와 같은 문제로 돌아옵니다.

그의 결론은 분명합니다. “a modular monolith, an operation that spans multiple domains should be implemented as a single ACID transaction”이고, Saga·Transactional Outbox·Idempotent Receiver 같은 패턴의 복잡도와 오버헤드를 피하라고 합니다. 글의 마지막 문장은 “Life's too short. Keep things simple as possible. Solve actual business problems.”입니다. 같은 글에서 그는 이렇게 덧붙입니다. 굳이 eventual consistency를 택하겠다면 보상 트랜잭션이 필요 없는 구조 — 첫 단계가 가장 위험한 규칙을 모두 처리하는 피벗이 되고 나머지는 재시도만 하면 되는 구조 — 를 짜라고 권합니다.

정리하면 판단 기준은 **데이터가 실제로 어디에 있는지**입니다. 단일 DB 안에서 여러 모듈이 함께 쓴다면 로컬 ACID 트랜잭션이 더 단순하고 안전합니다. 서비스의 DB가 분리돼 있거나, 다른 시스템(결제 대행사, 물류사, 메시지 브로커)의 상태를 함께 바꿔야 한다면 그때 Saga를 꺼냅니다. 모놀리스에서도 `@Transactional`의 전파·롤백 규칙을 잘못 쓰면 데이터가 어긋나는데, 그 내용은 [Spring @Transactional 실무 함정](/posts/spring-transactional-pitfalls/)에 정리해 두었습니다.

### 1.3 Saga의 원전 — 1987년, ACD

Saga는 Hector Garcia-Molina과 Kenneth Salem이 1987년 SIGMOD Record 논문 “Sagas”에서 제안한 개념입니다. 당시의 문제는 **Long Lived Transaction(LLT)**이었습니다. 은행 월별 명세서 생성, 보험 청구 처리처럼 오래 걸리는 트랜잭션이 락을 오래 쥐면 짧은 트랜잭션들이 줄줄이 막힙니다. 이들은 긴 트랜잭션을 잘게 쪼개어 **중간에 다른 트랜잭션이 끼어들 수 있게** 하고, 부분 실행을 되돌릴 **보상 트랜잭션(compensating transaction)**을 각 단계에 붙였습니다.

- Saga는 로컬 트랜잭션의 수열 `T1, T2, …, Tn`과 각 단계에 대응하는 보상 `C1, …, Cn-1`로 이뤄집니다.
- 보장하는 실행 결과는 둘 중 하나입니다. 모두 성공한 `T1 … Tn`, 또는 중간 `j`에서 멈추고 `T1 … Tj, Cj … C1`로 되돌린 결과입니다.
- 보상은 **의미적 되돌리기**입니다. 항공권 예약을 취소하고, 카드 승인을 취소하고, 예약 수량을 되돌립니다. 다른 트랜잭션이 그 사이에 끼어들었을 수 있으므로 데이터베이스를 과거 시점의 바이트 그대로 복원하는 것은 아닙니다.
- 그래서 Saga는 **ACD**입니다. 원자성(전부 또는 보상), 일관성, 지속성은 남지만 **격리성(Isolation)이 없습니다**. 다른 트랜잭션이 다른 Saga의 중간 커밋을 볼 수 있습니다.

```mermaid
sequenceDiagram
  participant O as 주문 서비스
  participant I as 재고 서비스
  participant P as 결제 서비스
  O->>I: 재고 예약
  I-->>O: 예약 ID
  O->>P: 결제 승인
  P-->>O: 한도 초과 실패
  Note over O,P: 피벗 실패 · 보상 시작
  O->>I: 예약 취소
  I-->>O: 취소 완료
  Note over O,I: 앞선 커밋을 의미적으로 되돌림
```

이 그림에서 재고 서비스는 “예약됨” 상태를 먼저 커밋했습니다. 결제가 거절되자 보상 트랜잭션이 예약을 취소합니다. 재고가 다시 풀리기 전까지 다른 사용자는 그 재고가 예약된 것으로 보이는 중간 상태를 목격합니다. 그 시간을 줄이고 안전하게 다루는 것이 설계의 본론입니다.

## 2. Choreography vs Orchestration — 누가 다음 단계를 결정하는가

Saga를 실행하는 방식은 크게 두 가지, 도메인 이벤트가 다음 서비스를 깨우는 **Choreography**와 중앙 오케스트레이터가 커맨드를 보내는 **Orchestration**입니다. 차이는 “흐름에 대한 지식이 코드 어디에 있는가”입니다.

### 2.1 Choreography — 이벤트로 이어지는 흐름

Choreography에서는 각 서비스가 자기 로컬 트랜잭션을 끝내고 **도메인 이벤트**를 발행합니다. 다음 서비스는 그 이벤트를 구독해 반응하고, 실패하면 보상 이벤트를 발행합니다. 중앙에서 순서를 지휘하는 컴포넌트가 없습니다.

예를 들어 `OrderCreated` → 재고 서비스가 `StockReserved` → 결제 서비스가 `PaymentAuthorized` → 배송 서비스가 `ShipmentCreated`를 발행하는 식입니다. 결제가 `PaymentDeclined`를 발행하면 재고 서비스가 그 이벤트를 보고 예약을 해제합니다.

장점은 결합도입니다. 각 서비스는 앞뒤 서비스의 API를 모르고 이벤트 계약만 알면 됩니다. 참여자가 두세 개이고 흐름이 단순하면 코드도 짧습니다. 하지만 참여자가 늘어나면 문제가 드러납니다.

- **전체 흐름을 아무도 모릅니다** — “주문이 어디까지 갔지?”라는 질문의 답이 여러 서비스의 구독 목록과 핸들러 코드에 흩어져 있습니다. 새로 합류한 개발자는 이벤트 정의를 전부 따라가야 흐름을 그릴 수 있습니다.
- **순환 의존과 타임아웃 관리** — 서비스 A의 이벤트가 B를 깨우고, B가 다시 A의 다른 이벤트를 기다리는 순환이 생기기 쉽습니다. “재고는 잡혔는데 결제 응답이 30분째 없다” 같은 상황을 눈치채고 보상을 시작할 감독자가 없어서, 별도의 타임아웃 스케줄러나 워치독을 만들어야 합니다.
- **보상 순서가 흩어집니다** — 어느 시점에 어떤 보상이 이미 실행됐는지 확인하려면 여러 서비스의 상태를 조합해야 합니다. 부분 실패가 겹치면 “중복 보상”이나 “빠진 보상”이 생기기 쉽습니다.
- **이벤트 인프라의 숙제를 떠안습니다** — DB 갱신과 이벤트 발행이 쪼개지지 않도록 [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/)이 필요하고, 중복 전달을 견디도록 컨슈머가 멱등해야 하며, 재시도와 DLQ 설계도 각 서비스가 따로 지고 가야 합니다([Kafka 컨슈머 재시도와 DLQ 실무 설계](/posts/kafka-consumer-retry-dlq-design/)).

그래서 Choreography는 **참여 2~3개, 짧고 단순한 흐름, 이벤트 중심 조직**에 어울립니다. 이를 넘어가면 흐름을 한눈에 보여 주는 곳이 필요해집니다.

### 2.2 Orchestration — 중앙 오케스트레이터가 커맨드로 지휘

Orchestration에서는 **오케스트레이터(process manager)**가 Saga의 상태를 들고 있다가 각 서비스에 커맨드를 보내고 결과를 받습니다. “재고를 예약하라”, 결과가 오면 “결제를 승인하라”, 실패하면 “예약을 해제하라”를 오케스트레이터가 순서대로 결정합니다.

- **흐름 가시성** — 분기·순서·타임아웃·보상 규칙이 한 곳에 있어 읽고 고치기 쉽습니다. 지금 어느 단계에 있고 무엇을 기다리는지 묻는 질문에도 한 곳에서 답할 수 있습니다.
- **보상 순서 제어** — 어느 단계까지 성공했는지 오케스트레이터가 정확히 알기 때문에 보상도 역순으로 빠짐없이 지시할 수 있습니다. 분기나 병렬 단계가 섞여도 관리하기 쉽습니다.
- **타임아웃·재시도 정책의 일원화** — 각 호출에 기한을 걸고, 실패 종류에 따라 재시도할지 보상할지 오케스트레이터가 정합니다. 서킷 브레이커·재시도 자체의 설계는 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)를 참고하면 됩니다.
- **주의할 점** — 오케스트레이터가 흐름뿐 아니라 도메인 규칙까지 떠안으면 “모든 것을 아는 신(god service)”이 됩니다. 오케스트레이터는 **흐름과 상태**만 책임지고, 재고·결제 같은 비즈니스 규칙은 각 서비스에 남겨야 합니다. 또한 오케스트레이터 자체가 장애가 나도 Saga가 이어지도록 상태를 영속화해야 하는데, 이걸 직접 상태 테이블과 타이머 폴러로 만들다 보면 워크플로 엔진을 반쯤 재구현하게 됩니다. 이 지점에서 Durable Execution 엔진(Temporal 등)이 등장합니다(5장).

### 2.3 비교와 선택 기준

| 항목 | Choreography | Orchestration |
|---|---|---|
| 결합도 | 낮음 — 이벤트 계약만 공유 | 오케스트레이터와 참여자 사이 결합 |
| 흐름 가시성 | 구독 그래프에 분산 | 한 곳에서 보임 |
| 알맞은 규모 | 참여 2~3개, 단순 흐름 | 참여 4개 이상, 분기·병렬·긴 흐름 |
| 타임아웃·보상 제어 | 서비스별 워치독 필요 | 오케스트레이터가 중앙 제어 |
| 실패 추적·디버깅 | 이벤트 로그를 이어 붙여야 함 | Saga 상태·이력이 한 곳에 남음 |
| 흐름 변경 | 관련 서비스 여러 곳 수정 | 오케스트레이터 수정 중심 |
| 대표 구현 | Kafka·SNS/SQS·이벤트 스토어 | Temporal, AWS Step Functions, 상태 머신 |

```mermaid
flowchart TD
  Q["흐름이 여러 서비스의 DB를 바꾸나?"] -->|"아니오 · 한 DB"| L["로컬 ACID 트랜잭션"]
  Q -->|"예"| A{"참여 서비스가 2~3개이고<br/>이벤트 구독으로 충분한가?"}
  A -->|"예"| C["Choreography<br/>도메인 이벤트 · Outbox"]
  A -->|"아니오 · 4개 이상"| B{"장기 실행 · 타이머 ·<br/>보상 순서 제어가 필요한가?"}
  B -->|"예"| T["Orchestration + Durable Execution<br/>Temporal · Step Functions"]
  B -->|"아니오"| O["경량 Orchestrator<br/>상태 머신 + Outbox"]
```

## 3. 보상 트랜잭션과 3단계 트랜잭션 분류

### 3.1 Compensatable → Pivot → Retriable

Chris Richardson은 *Microservices Patterns*에서 Saga의 단계를 **피벗(pivot)**을 기준으로 세 종류로 나눕니다. 이 분류가 Saga 설계의 뼈대입니다.

| 단계 | 의미 | 실패하면 | 예 |
|---|---|---|---|
| Compensatable | 피벗 앞의 단계. 커밋 후 되돌릴 보상이 반드시 있어야 함 | 뒤 단계가 실패하면 보상 실행 | 주문 생성(`PENDING`), 재고 예약 |
| Pivot | 비즈니스 규칙 위반으로 실패할 수 있는 **마지막** 단계. Go/No-Go 경계 | 앞의 compensatable 단계를 보상 | 결제 승인(신용 한도 예약) |
| Retriable | 피벗 뒤의 단계. 반드시 성공해야 하며 일시적 기술 장애만 재시도 | 보상 없음. 성공할 때까지 재시도(forward recovery) | 주문 승인, 배송 요청, 알림 발송 |

피벗은 **보상이 필요 없는 경계**입니다. 결제 승인이 성공했다면 그 뒤에 배송 요청이 일시적으로 실패하는 것은 “비즈니스 실패”가 아니라 “기술 실패”이므로, 결제를 되돌리는 대신 배송 요청을 재시도해야 합니다. 반대로 결제 승인이 실패하면 그때까지의 모든 compensatable 단계를 뒤에서부터 보상합니다. 설계할 때 “가장 위험한 비즈니스 검증을 어느 단계에 둘 것인가”를 먼저 정하고, 그 앞뒤로 단계를 배치하면 보상 범위가 자연스럽게 정해집니다.

### 3.2 Backward Recovery vs Forward Recovery

1987년 논문은 부분 실행을 다루는 두 방법을 구분합니다.

- **Backward recovery(후진 복구)** — 실패한 지점 `Tj+1` 앞의 커밋들을 `Cj, Cj-1, …, C1` 순서로 보상합니다. 일반적인 “롤백”에 해당합니다.
- **Forward recovery(전진 복구)** — 세이브포인트까지 되돌린 뒤 다시 실행하거나, 실패한 단계를 성공할 때까지 재시도해 끝까지 진행합니다. 피벗 뒤의 Retriable 단계가 전진 복구입니다.

실무에서 이 구분은 **오류의 성격**으로 이어집니다. 타임아웃·일시적 5xx·워커 크래시는 기술 실패이므로 재시도로 넘기고, 잔여 한도 초과·품절 같은 비즈니스 실패는 재시도해 봐야 결과가 바뀌지 않으므로 보상을 시작해야 합니다. Temporal에서는 이 구분이 코드로 드러납니다. Activity는 기본 RetryOptions가 **최대 시도 무제한**(`maximumAttempts = 0`), 초기 간격 1초, 배급 계수 2.0, 최대 간격 100초라서 기술 실패는 자동으로 계속 재시도됩니다. 그런데 비즈니스 실패까지 일반 예외로 던지면 Activity가 영원히 재시도하고 Saga는 보상 단계로 넘어가지 못합니다. 그래서 비즈니스 실패는 재시도 불가 예외로 구분해야 합니다.

```java
throw ApplicationFailure.newNonRetryableFailure(
    "잔여 한도를 초과했습니다", "INSUFFICIENT_CREDIT");
```

### 3.3 보상 트랜잭션 3원칙

보상 트랜잭션이 실제로 동작하려면 세 가지를 지켜야 합니다. 하나라도 빠지면 “보상했는데 데이터가 더 어긋나는” 상황이 생깁니다.

#### ① 멱등성 — 두 번 실행돼도, 한 번도 안 했어도 안전하게

보상은 최소 한 번은 중복 실행될 수 있고, 아예 실행되지 않은 앞 단계에 대해서도 호출될 수 있습니다. Temporal의 Activities는 워커가 결과를 보고하기 전에 죽으면 다시 실행되는 at-least-once 의미론이고, 보상 등록을 forward 호출 **직전**에 하면 “호출 자체가 타임아웃되어 성공 여부를 모르는” 경우에도 보상이 불립니다. 그래서 보상은 “지금 상태가 어떤가”를 확인한 뒤 그에 맞게 행동해야 합니다.

```sql
-- 보상: 예약이 남아 있을 때만 해제하고, 없으면 조용히 성공으로 끝낸다
UPDATE inventory_reservation
   SET status = 'RELEASED', released_at = now()
 WHERE order_id = :orderId
   AND status = 'RESERVED';
-- 영향 행 수가 0이면 이미 해제됐거나 애초에 예약되지 않은 것 → no-op
```

호출 쪽에서는 보상마다 고유 키(주문 ID, 예약 ID, 요청 ID)를 넘겨 중복 요청을 걸러냅니다. 멱등성 키의 전체 설계 — 헤더 표준, 저장·잠금·만료 — 는 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)에서 다룹니다.

#### ② Outbox 원자성 — 상태 저장과 메시지 발행을 쪼개지 않는다

“로컬 트랜잭션을 커밋하고, 그다음에 이벤트를 발행한다”는 코드는 커밋 직후 프로세스가 죽으면 이벤트가 사라지거나, 발행 직후 죽으면 중복 발행됩니다. Saga의 다음 단계(또는 보상 단계)는 이벤트로 이어지므로, 이중 쓰기는 그대로 “빠진 보상”이 됩니다. 상태 변경과 outbox 행 삽입을 **같은 로컬 트랜잭션**에 넣고, 별도 릴레이(폴링 또는 Debezium CDC)가 outbox를 읽어 발행하는 [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/)이 기본입니다. 오케스트레이터도 마찬가지입니다 — 오케스트레이터의 상태 전이와 다음 커맨드 발행이 같은 원자 단위에 있어야 장애 후 재시작해도 흐름이 이어집니다.

#### ③ 보상 자체의 실패를 대비한다

보상도 평범한 원격 호출입니다. 환불 API가 내려가 있을 수도, 재고 DB가 잠겨 있을 수도 있습니다. 그래서 보상에는 다음을 함께 설계합니다.

- **재시도 예산과 백오프** — 보상 Activity에도 forward와 같은 RetryOptions(간격·횟수·기한)를 둡니다.
- **끝까지 실패했을 때의 경로** — 재시도를 다 써도 실패하면 DLQ·알림·수동 처리 큐로 보내고, 주문을 `COMPENSATION_PENDING` 같은 상태로 남겨 운영자가 볼 수 있게 합니다. Kafka 기반이라면 [Kafka 컨슈머 재시도와 DLQ 실무 설계](/posts/kafka-consumer-retry-dlq-design/)의 DLT·재처리 규칙을 그대로 씁니다.
- **보상 중 일부만 실패해도 나머지를 계속한다** — Temporal의 `Saga.Options`에서는 `continueWithError(true)`로 순차 보상 중 하나가 실패해도 다음 보상을 이어 갑니다. 실패한 보상은 기록해 두고, 원래의 비즈니스 실패를 그대로 보고합니다.
- **Saga 이력이 곧 진실** — 어느 보상을 언제 등록했고 어디까지 실행했는지 남아야 합니다. Temporal은 워크플로 이력이 그 역할을 하고, 직접 만들면 saga log 테이블이 필요합니다.

## 4. 격리성 부재(ACD)의 이상 현상과 6가지 실무 대책

### 4.1 어떤 이상이 생기나 — Dirty Read · Lost Update · Non-repeatable Read

Saga는 격리성을 제공하지 않으므로, 다른 Saga나 조회가 중간 상태를 볼 수 있습니다. 익숙한 세 가지 이상이 Saga 단위로 나타납니다.

- **Dirty Read** — Saga A가 재고를 “예약됨”으로 커밋했지만 결제 실패로 곧 보상할 예정입니다. 그 사이 Saga B가 재고를 읽고 “이미 예약됐다”고 판단해 주문을 거절합니다. B는 곧 사라질 중간 결과를 읽은 것입니다.
- **Lost Update** — 주문 생성 Saga가 `PENDING` 주문을 만든 직후, 주문 취소 요청이 들어옵니다. 취소 Saga가 아직 `PENDING`인 주문을 취소하지 못하고 지나가 버린 뒤 생성 Saga가 주문을 `APPROVED`로 바꿉니다. 사용자는 주문을 취소했다고 생각하지만 주문은 살아 있고, 신용 한도는 예약된 채 남습니다.
- **Non-repeatable Read** — 같은 Saga 안에서 재고를 두 번 읽었는데 그 사이 다른 Saga가 수량을 바꿔 값이 달라집니다. “읽었을 때는 1개 남았는데 승인 직전에는 품절” 같은 상황입니다.

```mermaid
sequenceDiagram
  participant C as 주문 생성 Saga
  participant O as 주문 DB
  participant X as 주문 취소 Saga
  C->>O: INSERT 주문 PENDING
  X->>O: SELECT 주문 상태
  O-->>X: PENDING · 취소 불가
  X->>O: 취소 포기
  C->>O: UPDATE 주문 APPROVED
  Note over C,X: 취소 요청이 사라진 Lost Update
```

### 4.2 6가지 대책 (Countermeasures)

*Microservices Patterns*는 이 이상을 줄이기 위한 애플리케이션 수준의 설계 기법을 정리합니다. 데이터베이스 격리를 흉내 내는 것과, 비즈니스 위험을 낮추는 것으로 나뉩니다.

| 대책 | 하는 일 | 주로 막는 이상 | 구현 예 |
|---|---|---|---|
| Semantic Lock | 처리 중인 데이터에 “대기 중” 표시를 남김 | Dirty Read, Lost Update, Non-repeatable Read | `status = 'PENDING'` / `APPROVAL_PENDING` |
| Commutative Updates | 순서가 바뀌어도 같은 결과가 나오게 연산을 설계 | Lost Update | `reserved = reserved + :delta` |
| Pessimistic View | 위험한 단계의 순서를 바꿔 위험 노출을 줄임 | Dirty Read의 사업적 영향 | 위험한 단계를 뒤로/앞으로 재배치 |
| Reread Value | 덮어쓰기 직전에 다시 읽어 변경 여부 확인 | Lost Update, Dirty Read | 낙관적 락 `WHERE version = :v` |
| Version File | 요청에 버전·순서를 기록해 나중에 정렬 실행 | 순서 역전으로 인한 오류 | 요청 로그 저장 후 순서대로 처리 |
| By Value | 위험도에 따라 메커니즘을 고름 | 비용·위험 균형 | 고가 거래는 2PC/강한 격리, 저가 거래는 Saga |

#### Semantic Lock — 상태 플래그로 보이지 않는 락 만들기

가장 널리 쓰이는 대책입니다. Saga가 데이터를 건드리는 동안 그 행에 `PENDING`, `APPROVAL_PENDING`, `RESERVED` 같은 상태를 표시합니다. 다른 Saga나 조회는 이 상태를 보고 “아직 확정되지 않았구나”를 알고 기다리거나 거절합니다. 보상이 끝나면 `REJECTED`·`CANCELLED`로 바꾸고, 성공하면 `APPROVED`로 바꿉니다.

중요한 차이는 이 락이 **데이터베이스 락이 아니라 애플리케이션 상태**라는 점입니다. 트랜잭션이 끝나면 DB 락은 사라지지만 `PENDING` 플래그는 남아, 다음 트랜잭션에서도 보입니다. 다만 Saga가 장애로 중간에 멈추면 플래그가 영원히 `PENDING`으로 남을 수 있으므로 만료·정리 규칙(타임아웃 후 재확인, 운영자 해제)이 함께 필요합니다. DB 락·조건부 UPDATE·임대(lease) 기반의 일반적인 분산 락 설계는 [분산 락 실무 설계](/posts/distributed-lock-design/)에 정리해 두었습니다.

#### Commutative Updates — 순서에 상관없는 연산으로 바꾸기

잔액을 “10,000원으로 설정”하는 대신 “2,000원 차감”, “2,000원 복원”처럼 **가감하는 연산**으로 설계하면 순서가 바뀌어도 결과가 같습니다. 재고 예약도 `reserved = reserved + 1`과 `reserved = reserved - 1`이 서로 상쇄되므로, 보상이 다른 예약을 덮어쓰지 않습니다. 반대로 “현재 값을 읽어 새 값으로 덮어쓰기”는 다른 Saga의 커밋을 지울 수 있어 Lost Update에 취약합니다.

#### Pessimistic View — 위험한 단계를 재배치하기

비즈니스 위험을 낮추는 대책입니다. 예를 들어 신용 한도를 늘리는 단계의 결과가 곧바로 다른 주문 승인에 쓰일 수 있다면, 그 단계를 Saga의 뒤쪽에 두어 앞 단계가 보상될 가능성이 사라진 뒤에만 드러나게 합니다. Richardson의 예시는 “한도 복원을 너무 일찍 커밋해 다른 Saga가 그 한도를 보고 주문을 승인했는데, 원래 취소가 실패해 한도가 다시 차감되는” 상황입니다. 단계 순서를 바꿔 이런 Dirty Read의 사업적 피해를 줄입니다.

#### Reread Value — 덮어쓰기 직전에 다시 확인하기

업데이트 직전에 행을 다시 읽고 그사이 바뀌지 않았는지 확인합니다. 낙관적 락(`@Version`, `WHERE version = :expected`)이나 조건부 UPDATE(`WHERE status = 'PENDING'`)로 구현합니다. 위의 취소 예시라면 “주문을 `APPROVED`로 바꾸는 UPDATE”에 `status = 'PENDING'` 조건을 붙이고, 취소가 먼저 바꿨다면 영향 행 수 0으로 감지해 보상을 시작합니다.

#### Version File — 요청 순서를 기록해 나중에 정렬하기

순서가 뒤바뀐 요청을 받았을 때, 이전 요청이 아직 도착하지 않았으면 버려야 할까요? Version File은 각 요청에 버전(순번)을 붙여 저장해 두고, 앞선 요청이 도착하면 그때 순서대로 실행합니다. 순서에 민감한 비가환 연산(예: “취소”가 “생성”보다 먼저 도착하는 경우)을 다루는 방법이지만, 지연이 늘고 복잡도가 올라가므로 꼭 필요한 곳에만 씁니다.

#### By Value — 위험도에 따라 고르기

모든 Saga에 같은 대책을 쓰는 대신, 거래 금액·위험도에 따라 다른 메커니즘을 고릅니다. 예를 들어 고액 주문은 2PC나 강한 격리, 소액 주문은 Saga로 처리하는 식입니다. 다만 Richardson은 2판(MEAP)에서 이 선택지를 현대 마이크로서비스에는 권하지 않는 쪽으로 소개합니다. 운영 복잡도가 두 배가 되기 때문입니다. 표에 함께 적어 두었지만 기본 선택은 “Semantic Lock + 멱등한 보상 + 조건부 UPDATE” 조합으로 두고, By Value는 정말 비용 차이가 클 때만 검토하는 편이 낫습니다.

## 5. Temporal Java SDK 1.42.0 + Spring Boot 4.2 실전 Orchestration

### 5.1 직접 만든 오케스트레이터 vs Temporal vs Step Functions

오케스트레이터를 직접 만들면 상태 테이블, 재시도, 타이머(예: “결제 응답 5분 지나면 보상”), 중복 커맨드 방지, 장애 후 재개를 모두 손으로 짜야 합니다. 이걸 제대로 만들면 그게 워크플로 엔진입니다. Temporal은 **워크플로 코드와 이벤트 이력**으로 이 문제를 다룹니다. 워크플로를 자바 코드로 쓰면, Temporal 서버가 그 실행 과정을 이력에 기록하고, 워커가 죽으면 이력을 재생(replay)해 정확히 같은 지점에서 이어 갑니다. 외부 세계와의 통신은 Activity로 분리해 재시도·타임아웃·멱등성의 대상으로 만듭니다.

| 항목 | Kafka + Outbox 직접 구축 | Temporal | AWS Step Functions |
|---|---|---|---|
| 운영 부담 | 상태 테이블·타이머·재시도까지 직접 운영 | 서버(셀프 호스트) 또는 Temporal Cloud | 관리형 서비스 |
| 흐름 표현 | 상태 머신 + 컨슈머 코드 | 자바 워크플로 코드 | JSON 기반 상태 머신(ASL) |
| 테스트 | 통합 테스트 위주 | 인메모리 테스트 서버로 워크플로 단위 테스트 | 상태 머신 실행·모의 통합 |
| 장기 실행·타이머 | 직접 폴러 구현 | `Workflow.sleep`, 타이머·시그널 | Wait 상태·콜백 패턴 |
| 비즈니스 로직 | 서비스·오케스트레이터에 분산 | Java 서비스 코드와 같은 언어 | Lambda·SDK 통합 |
| 종속성 | Kafka 생태계 | Temporal 서버·SDK | AWS 생태계 |

### 5.2 의존성과 Spring Boot 4.2 설정

Temporal Java SDK 최신 버전은 **1.42.0**(2026-12-08 릴리스, Maven Central 배포 2026-12-10)이고, Spring Boot 통합 스타터 `io.temporal:temporal-spring-boot-starter`도 같은 1.42.0을 낸다. Temporal 문서는 Spring Boot 2.x·3.x·4.x를 지원한다고 밝히고 있어 Spring Boot 4.2에서도 그대로 쓸 수 있습니다. 1.42.0 릴리스 노트에서 눈여겨볼 변화는 다음과 같습니다.

- `io.temporal:temporal-spring-ai`가 SDK BOM(`io.temporal:temporal-bom:1.42.0`)에서 빠졌습니다. 1.41.0·1.41.1의 relocation POM을 거쳐 분리된 것으로, 별도 통합을 쓸 때는 `io.temporal:spring-ai`에 명시적 버전을 적습니다. Spring AI 1 / Spring Boot 3 애플리케이션은 `io.temporal:temporal-spring-ai:1.40.x`에 머무릅니다.
- gRPC Java가 1.76.0에서 1.86.0으로 올라갔습니다.
- Spring Boot 자동 구성이 루트·비루트 네임스페이스용 `ActivityClient`와 `NexusClient` 빈을 제공합니다.

```groovy
dependencies {
    implementation(platform("io.temporal:temporal-bom:1.42.0"))
    implementation("io.temporal:temporal-spring-boot-starter")
}
```

`application.yml`에서는 연결 대상·네임스페이스·워커·자동 탐색 패키지를 지정합니다. `@WorkflowImpl(taskQueues = "order-saga")`가 붙은 구현과 `@ActivityImpl(workers = "order-saga")`가 붙은 빈을 패키지 스캔으로 찾아 워커에 등록합니다.

```yaml
spring:
  temporal:
    connection:
      target: ${TEMPORAL_ADDRESS:127.0.0.1:7233}
      namespace: ${TEMPORAL_NAMESPACE:default}
    workers:
      - task-queue: order-saga
        capacity:
          max-concurrent-activity-task-pollers: 8
    workers-auto-discovery:
      packages:
        - com.example.ordersaga
```

테스트는 인메모리 Java Test Server로 바꿔 끼울 수 있습니다. 이 설정을 켜면 `TestWorkflowEnvironment` 빈이 연결 설정을 대신합니다.

```yaml
# src/test/resources/application.yml
spring:
  temporal:
    test-server:
      enabled: true
```

### 5.3 주문 Saga 워크플로 — 보상 등록과 분리 스코프

다음은 주문 생성 Saga를 Temporal Java SDK로 쓴 코드입니다. 재고 예약 → 결제 승인 → 배송 생성 순서이고, 각 단계 직전에 보상을 등록합니다.

```java
public interface OrderSagaWorkflow {
    String placeOrder(OrderRequest request);
}
```

```java
@WorkflowImpl(taskQueues = "order-saga")
public class OrderSagaWorkflowImpl implements OrderSagaWorkflow {

    private static final Logger log = Workflow.getLogger(OrderSagaWorkflowImpl.class);

    private final InventoryActivities inventory = Workflow.newActivityStub(
        InventoryActivities.class,
        ActivityOptions.newBuilder()
            .setStartToCloseTimeout(Duration.ofSeconds(10))
            .setRetryOptions(RetryOptions.newBuilder()
                .setInitialInterval(Duration.ofSeconds(1))
                .setBackoffCoefficient(2.0)
                .setMaximumInterval(Duration.ofSeconds(30))
                .setMaximumAttempts(5)
                .build())
            .build());

    private final PaymentActivities payment = Workflow.newActivityStub(
        PaymentActivities.class, paymentOptions());
    private final ShippingActivities shipping = Workflow.newActivityStub(
        ShippingActivities.class, paymentOptions());

    @Override
    public String placeOrder(OrderRequest req) {
        Saga saga = new Saga(new Saga.Options.Builder()
            .setParallelCompensation(false)
            .setContinueWithError(true)
            .build());

        String orderId = req.orderId();
        try {
            // 1) 보상을 먼저 등록하고 forward 호출 — 호출이 타임아웃돼도 보상이 남는다
            String reservationId = Workflow.randomUUID().toString();
            saga.addCompensation(
                inventory::releaseReservation, orderId, reservationId);
            inventory.reserve(orderId, req.items(), reservationId);

            // 2) 피벗: 결제 승인. 비즈니스 실패는 NonRetryable로 던진다
            String paymentKey = Workflow.randomUUID().toString();
            saga.addCompensation(payment::refund, orderId, paymentKey);
            payment.authorize(orderId, req.amount(), paymentKey);

            // 3) 피벗 이후: retriable. 일시 장애는 Activity 재시도로 버틴다
            String shipmentId = Workflow.randomUUID().toString();
            saga.addCompensation(shipping::cancelShipment, orderId, shipmentId);
            shipping.createShipment(orderId, shipmentId);

            return "APPROVED";
        } catch (TemporalFailure e) {
            // 워크플로가 취소돼도 보상 Activity가 스케줄되도록 분리 스코프에서 실행
            Workflow.newDetachedCancellationScope(() -> {
                try {
                    saga.compensate();
                } catch (Saga.CompensationException ce) {
                    log.error("Compensation failed for " + orderId, ce);
                }
            }).run();
            throw e;   // 원래 실패를 워크플로 결과로 남긴다
        }
    }

    private static ActivityOptions paymentOptions() {
        return ActivityOptions.newBuilder()
            .setStartToCloseTimeout(Duration.ofSeconds(20))
            .setRetryOptions(RetryOptions.newBuilder()
                .setMaximumAttempts(5)
                .build())
            .build();
    }
}
```

코드에서 짚을 점이 다섯 가지 있습니다.

1. **`addCompensation`을 forward 호출 직전에 등록합니다.** 호출이 성공한 뒤에 등록하면, 호출은 실제로 실행됐는데 타임아웃으로 실패 응답을 받은 경우 보상이 등록되지 않아 그대로 남습니다. Temporal 문서의 Saga 예제도 같은 이유로 “Register compensation for Step 2 BEFORE execution”이라고 주석을 답니다. 대신 보상은 “실행되지 않았을 수도 있다”는 전제로 **no-op 안전**하게 씁니다(3.3절 ①).
2. **`Saga.Options` 기본값을 이해합니다.** `parallelCompensation`은 기본 `false`라서 보상이 등록의 **역순**으로 하나씩 실행됩니다. `continueWithError`는 기본 `false`이고 순차 보상에서만 의미가 있습니다. `true`로 두면 하나가 실패해도 다음 보상을 이어 갑니다. `parallelCompensation(true)`이면 모든 보상이 동시에 출발하며 `continueWithError`는 적용되지 않고, 실패한 예외들을 모아 `CompensationException`으로 던집니다.
3. **취소 스코프를 분리합니다.** 워크플로가 취소되면 루트 취소 스코프가 취소 표시되어 새 Activity 스케줄이 `CanceledFailure`로 거절됩니다. `Workflow.newDetachedCancellationScope(() -> saga.compensate()).run()`으로 감싸야 워크플로 취소 뒤에도 보상 Activity가 정상적으로 스케줄됩니다. `catch (TemporalFailure e)`로 받으면 `ActivityFailure`와 `CanceledFailure`를 함께 처리합니다.
4. **식별자는 `Workflow.randomUUID()`로 만듭니다.** 워크플로 코드는 재생(replay) 시 같은 값이 나와야 하는 결정적 코드입니다. `UUID.randomUUID()`나 `System.currentTimeMillis()`를 쓰면 재생 때마다 값이 달라져 이력이 어긋납니다. 워크플로에 허용된 API(`Workflow.randomUUID()`, `Workflow.currentTimeMillis()`, `Workflow.sleep()`)를 쓰거나, 외부 호출·난수는 Activity로 빼야 합니다.
5. **워크플로 로거와 재던지기.** 보상 실패는 `log.error`로 남기고 원래 예외를 다시 던져 워크플로가 실패한 원인을 보존합니다. Temporal UI의 워크플로 이력에서 어느 단계까지 성공했는지, 어느 보상이 실패했는지 그대로 추적할 수 있습니다.

```mermaid
flowchart TD
  S["placeOrder(orderId)"] --> A["재고 예약<br/>보상 먼저 등록"]
  A --> B["결제 승인<br/>보상 먼저 등록"]
  B --> C["배송 생성<br/>보상 먼저 등록"]
  C --> OK["APPROVED"]
  A -->|"재고 없음 · NonRetryable"| X["catch TemporalFailure"]
  B -->|"한도 초과 · NonRetryable"| X
  C -->|"재시도 후 실패"| X
  X --> D["newDetached<br/>CancellationScope<br/>saga.compensate()"]
  D --> E["역순 보상<br/>배송 취소 → 결제 환불 → 재고 해제"]
  E --> F["원래 예외 rethrow"]
```

### 5.4 WorkflowId로 중복 시작 막기

Temporal에서는 네임스페이스 안의 `WorkflowId`마다 **동시에 실행 중인 워크플로가 하나**만 존재할 수 있습니다. 그래서 주문 ID를 그대로 `WorkflowId`로 쓰면 같은 주문으로 들어온 중복 요청이 두 번째 Saga를 시작하지 못합니다. 다만 기본 정책을 알아야 합니다.

- **이미 실행 중인 ID로 시작** — 기본 `WorkflowIdConflictPolicy`는 `FAIL`이라 `WorkflowExecutionAlreadyStarted`를 던집니다. 중복 요청에 기존 워크플로를 돌려주고 싶으면 `UseExisting`을 씁니다.
- **끝난 ID로 다시 시작** — 기본 `WorkflowIdReusePolicy`는 `AllowDuplicate`입니다. 즉 첫 Saga가 이미 끝났다면 같은 주문 ID로 두 번째 실행이 허용됩니다. 재시도된 HTTP 요청이 끝난 주문을 다시 시작하지 못하게 하려면 `REJECT_DUPLICATE`를 명시해야 합니다. 이 정책은 보존 기간(기본 30일) 안에 남아 있는 종료된 실행을 기준으로 판단합니다.

```java
OrderSagaWorkflow workflow = workflowClient.newWorkflowStub(
    OrderSagaWorkflow.class,
    WorkflowOptions.newBuilder()
        .setTaskQueue("order-saga")
        .setWorkflowId("order-" + command.orderId())
        .setWorkflowIdReusePolicy(
            WorkflowIdReusePolicy.WORKFLOW_ID_REUSE_POLICY_REJECT_DUPLICATE)
        .setWorkflowIdConflictPolicy(
            WorkflowIdConflictPolicy.WORKFLOW_ID_CONFLICT_POLICY_USE_EXISTING)
        .build());

try {
    WorkflowClient.start(workflow::placeOrder, command);
} catch (WorkflowExecutionAlreadyStarted e) {
    // 이미 시작된 주문 — 409로 응답하거나 기존 실행을 조회해 결과를 돌려준다
}
```

HTTP 계층의 `Idempotency-Key` 헤더와는 역할이 다릅니다. HTTP 멱등성 키는 “같은 요청의 재시도”를 요청 단위로 거르고([API 멱등성 키 실무 설계](/posts/idempotency-key-design/)), `WorkflowId`는 “주문 하나에 대한 Saga 인스턴스”를 유일하게 유지합니다. 둘을 함께 두면 클라이언트 재시도와 내부 재발행 모두에서 안전합니다.

### 5.5 운영에서 지키는 것

- **Task Queue 분리** — 워크플로 태스크와 Activity 태스크를 서로 다른 워커 풀로 나누면, 외부 API가 느려져도 워크플로 진행(타이머·보상 판단)이 막히지 않습니다. `spring.temporal.workers`의 `capacity`로 동시 폴러 수를 조절합니다.
- **워크플로 코드 변경과 버전 관리** — 실행 중인 워크플로의 이력은 새 코드로 재생됩니다. 단계를 중간에 끼워 넣으면 기존 이력이 중간부터 재생될 때 명령이 달라집니다. `Workflow.getVersion`(패치)이나 버전별 태스크 큐로 호환성을 관리합니다.
- **비즈니스 실패는 NonRetryable로** — 기본 재시도가 무제한이라는 점을 잊으면 “품절” 같은 비즈니스 실패에서 Activity가 영원히 재시도하며 보상이 시작되지 않습니다.
- **보상 실패 모니터링** — `CompensationException`, `COMPENSATION_PENDING` 상태 워크플로 수를 지표로 두고 알림을 붙입니다. Temporal은 Micrometer `MeterRegistry` 빈과 OpenTelemetry를 자동으로 연결합니다.
- **테스트** — `spring.temporal.test-server.enabled: true`로 인메모리 Test Server를 띄워, 보상이 역순으로 호출되는지, 비즈니스 실패 시 보상이 한 번씩만 실행되는지 단위 테스트로 검증합니다.

## 6. 마무리 — 도입 전 체크리스트

- **경계를 먼저 본다** — 단일 DB·모듈러 모놀리스 안이면 로컬 ACID 트랜잭션을 유지한다. 서비스·저장소가 실제로 나뉜 흐름에만 Saga를 꺼낸다.
- **2PC는 기본값이 아니다** — 코디네이터 장애·락 점유·이기종 리소스의 XA 미지원·가용성 결합 때문에 Kafka·NoSQL이 끼면 2PC로 덮기 어렵다.
- **참여 수로 갈래를 고른다** — 2~3개 단순 이벤트 흐름은 Choreography + Outbox + 멱등 컨슈머 + DLQ. 4개 이상·긴 흐름·타이머·보상 순서 제어가 필요하면 Orchestration. 오케스트레이터를 직접 만들 바엔 Temporal 같은 Durable Execution을 검토한다.
- **단계를 피벗 중심으로 배치한다** — Compensatable → Pivot → Retriable. 가장 위험한 비즈니스 규칙을 피벗에 모으고, 비즈니스 실패(재시도 불가)와 기술 실패(재시도)를 구분한다.
- **보상 3원칙** — 멱등하고 미실행에도 안전하게, 상태 저장과 메시지 발행은 Outbox로 원자적으로, 보상 자체의 실패는 재시도·DLQ·알림으로 다룬다.
- **격리성 부재를 설계에 적는다** — Dirty Read·Lost Update·Non-repeatable Read 사례를 먼저 적고, Semantic Lock(상태 플래그)·Commutative Updates·Reread Value(조건부 UPDATE)·재배치로 대응한다.
- **Temporal 실무 4종** — `addCompensation`은 forward 호출 직전에, 보상은 `newDetachedCancellationScope` 안에서, 식별자는 `Workflow.randomUUID()`로, `WorkflowId`에는 `REJECT_DUPLICATE`/`USE_EXISTING`을 명시한다.

Saga는 “분산 트랜잭션을 공짜로 주는 패턴”이 아니라 **격리성을 포기한 대신 가용성과 결합도 완화를 얻는 거래**입니다. 무엇을 잃는지(중간 상태 노출, 보상 코드, 멱등성, 관측)를 알고 나면 선택은 훨씬 단순해집니다. 로컬 트랜잭션으로 충분하면 그대로 두고, 정말 서비스 경계를 넘어야 한다면 피벗을 정하고, 보상을 멱등하게 만들고, 오케스트레이션은 Temporal에 맡기세요.

함께 보면 좋은 글: [Spring @Transactional 실무 함정](/posts/spring-transactional-pitfalls/), [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/), [API 멱등성 키 실무 설계](/posts/idempotency-key-design/), [분산 락 실무 설계](/posts/distributed-lock-design/), [Kafka 컨슈머 재시도와 DLQ 실무 설계](/posts/kafka-consumer-retry-dlq-design/), [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/).
