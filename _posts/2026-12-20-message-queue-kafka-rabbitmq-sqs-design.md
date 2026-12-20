---
layout: post
title: "메시지 큐 실무 선택과 설계 — Kafka vs RabbitMQ vs AWS SQS, 전달 보장부터 순서·지연·DLQ까지"
summary: "Kafka 4.4 Share Groups, RabbitMQ 4.4 Quorum Queue 지연 패턴, AWS SQS FIFO·가시성 타임아웃·부분 배치 실패까지 — 세 메시지 큐의 선택 기준과 전달 보장·순서·DLQ 설계를 정리합니다."
image: /img/og/message-queue-kafka-rabbitmq-sqs-design.png
image_alt: "메시지 큐 실무 선택과 설계 — Kafka vs RabbitMQ vs AWS SQS, 전달 보장부터 순서·지연·DLQ까지"
category: 개발
lang: ko
ref: message-queue-kafka-rabbitmq-sqs-design
---

<dl class="facts">
  <div><dt>Kafka</dt><dd>4.4.0</dd></div>
  <div><dt>RabbitMQ</dt><dd>4.4.2</dd></div>
  <div><dt>SQS 대기</dt><dd>12<small>시간</small></dd></div>
  <div><dt>Share Group</dt><dd>KIP-932</dd></div>
</dl>

## 메시지 큐는 "무엇을 고르느냐"보다 "무엇을 보장하느냐"가 먼저다

"Kafka와 RabbitMQ 중 뭐가 좋아요?"라는 질문에는 좋은 답이 없습니다. 둘은 같은 문제를 푸는 도구가 아닙니다. Kafka는 **이벤트 로그**를 오래 보관하고 여러 컨슈머 그룹이 각자 위치(offset)부터 다시 읽게 하는 시스템이고, RabbitMQ는 **브로커가 라우팅한 메시지를 컨슈머가 처리하고 ACK하는 큐**를 중심에 두며, AWS SQS는 그 큐를 **관리형 API**로 제공합니다. 셋 다 "비동기로 일을 넘긴다"는 겉모습은 같지만, 전달 보장·순서·재처리·지연을 설계하는 방법은 서로 다릅니다.

실무에서 장애는 대개 "큐를 잘못 골라서"보다 **보장을 잘못 가정해서** 생깁니다. "큐니까 한 번만 온다", "순서대로 온다", "ACK 전에 죽으면 다시 온다", "DLQ에 넣으면 끝난다" 같은 가정이 실제 제품 동작과 어긋날 때 중복 결제, 순서 뒤집힘, 무한 재시도, 큐 적체가 터집니다.

2026년 12월 기준으로 세 제품의 최신 기준선은 이렇습니다.

- **Apache Kafka 4.4.0** (2026-10-22) — 4.0부터 ZooKeeper가 제거된 KRaft 전용이며, 새 컨슈머 그룹 프로토콜 **KIP-848**이 GA로 자리 잡았습니다. **KIP-932 Queues for Kafka(Share Groups)**는 4.2(2026-02-17)에서 프로덕션 준비 완료가 되었고, 4.4.0에서는 **KIP-1191 Share Group DLQ**가 추가되었습니다.
- **RabbitMQ 4.4.2** (2026-12-14) — 4.0에서 클래식 큐 미러링이, 4.3.0에서 CQv1 스토리지가 제거되었습니다. 표준 아키텍처는 Raft 기반 **Quorum Queue**이며, 4.3의 delayed retry·consumer timeout에 이어 4.4에서 **Delayed Messages**·**Deferred Messages**·**AZ-aware 멤버 배치**가 들어왔습니다.
- **Amazon SQS** — Standard·FIFO 두 종류에 High Throughput FIFO 모드, Lambda 부분 배치 응답(`ReportBatchItemFailures`), 최대 12시간 가시성 타임아웃이라는 명확한 경계가 있습니다.

이 글은 여섯 부분으로 나눠 운영에서 바로 손대는 것들을 정리합니다.

1. 로그 vs 브로커 vs 관리형 큐 — 아키텍처와 선택 기준
2. Apache Kafka 4.4 — 이벤트 스트리밍과 KIP-932 Share Groups
3. RabbitMQ 4.4 — Quorum Queue와 3가지 메시지 지연 패턴
4. AWS SQS — Standard·FIFO, 가시성 타임아웃과 부분 배치 실패
5. 전달 보장, 멱등성, 순서, DLQ 설계 패턴
6. 실무 트러블슈팅과 선택 체크리스트

Kafka 컨슈머의 재시도·DLQ 세부 구현은 [Kafka 컨슈머 재시도와 DLQ 실무 설계](/posts/kafka-consumer-retry-dlq-design/)에서, 이벤트를 DB 트랜잭션과 함께 내보내는 방법은 [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)에서 더 깊게 다뤘습니다.

## 1. 로그 vs 브로커 vs 관리형 큐 — 아키텍처와 선택 기준

### 1.1 세 제품 핵심 비교

| 항목 | Apache Kafka 4.4 | RabbitMQ 4.4 | Amazon SQS |
|---|---|---|---|
| 중심 모델 | 파티션된 append-only 로그 | 브로커 라우팅 + 큐 | 관리형 분산 큐(Pull API) |
| 메시지 수명 | 보존 기간·크기까지 남음(재생 가능) | ACK되면 사라짐(Streams는 별도) | 삭제하면 사라짐(재생 불가) |
| 소비 단위 | 컨슈머 그룹·파티션 offset / Share Group은 레코드 단위 락 | 큐·컨슈머 프리페치, 메시지별 ACK | 메시지별 ReceiptHandle·가시성 타임아웃 |
| 순서 | 파티션(키) 내 보장 | 단일 큐 FIFO, 재전달 시 순서 흐트러질 수 있음 | Standard는 최선 노력, FIFO는 MessageGroupId 내 보장 |
| 전달 보장 | 기본 at-least-once(트랜잭션으로 EOS 선택) | at-least-once(수동 ACK 기준) | Standard at-least-once, FIFO 그룹 내 순서 보장 |
| 지연·예약 | 기본 없음(별도 토픽·스케줄러 조합) | 4.3 delayed retry, 4.4 delayed·deferred messages | DelaySeconds(최대 15분), 가시성 타임아웃 |
| 라우팅 | 토픽 구독, 키 해시 파티셔닝 | exchange(직접·토픽·팬아웃·헤더) | 큐 단위, 라우팅 없음 |
| 운영 부담 | 브로커·KRaft·파티션·리밸런스 운영 | Erlang 클러스터·큐·정책 운영 | AWS 관리, IAM·쿼터·DLQ 설정 |
| 잘 맞는 일 | 이벤트 스트리밍, 로그 수집, 재생·분석 파이프라인 | 작업 분배, 복잡한 라우팅, 예약·순서 제어 | AWS 네이티브 비동기 작업, 서버리스 연결 |

### 1.2 모델 차이 — Pull 로그, Push/ACK 큐, 관리형 Pull

**Kafka는 "로그"입니다.** 프로듀서가 레코드를 파티션 끝에 덧붙이고, 컨슈머는 자기 오프셋부터 읽습니다. 브로커는 "누가 어디까지 읽었는지"를 컨슈머 그룹 단위 오프셋으로만 관리할 뿐, 개별 메시지의 ACK를 추적하지 않습니다. 그래서 같은 토픽을 여러 컨슈머 그룹이 각자 처음부터 다시 읽을 수 있고, 보존 기간 안이면 언제든 재생할 수 있습니다. 대신 **파티션 수가 병렬성의 상한**이고, 한 파티션 안에서는 느린 레코드 하나가 뒤의 레코드를 막습니다.

**RabbitMQ는 "브로커가 밀어 주는 큐"입니다.** 프로듀서는 exchange로 발행하고, exchange는 바인딩 규칙에 따라 큐로 라우팅합니다. 큐에 쌓인 메시지는 컨슈머에게 전달(prefetch 한도 내)되고, 컨슈머가 `basic.ack`해야 비로소 큐에서 빠집니다. ACK 없이 연결이 끊기거나 타임아웃이 나면 다시 전달됩니다. 메시지는 큐에 머무는 동안만 존재하므로 "어제 보낸 메시지를 다시 읽는다"는 용도에는 맞지 않습니다(그 용도는 Streams나 Kafka로 갑니다). 이 모델은 **exchange·바인딩·우선순위·TTL·DLX·지연** 같은 세밀한 제어와, 컨슈머별 prefetch를 통한 자연스러운 배압에 강합니다.

**Amazon SQS는 "관리형 Pull 큐"입니다.** 컨슈머가 `ReceiveMessage`로 가져가면 그 순간부터 **가시성 타임아웃** 동안 다른 컨슈머에게 보이지 않습니다. 처리를 끝내고 `DeleteMessage`를 호출해야 메시지가 사라지고, 타임아웃 안에 지우지 못하거나 크래시하면 자동으로 다시 보입니다. 즉 "가시성 타임아웃이 곧 ACK 리스"입니다. 소비자가 가져가서 지우는 구조라 브로커 주도의 push 배압은 없고, 폴링·Lambda 이벤트 소스 매핑으로 당겨 갑니다.

### 1.3 선택 결정

```mermaid
flowchart TD
  A["메시지를 나중에 다시 읽거나 재생해야 하는가?"] -->|"예"| B["여러 컨슈머가 독립적으로 읽는 이벤트 스트림인가?"]
  B -->|"예"| K["Apache Kafka"]
  B -->|"아니오, 작업 큐다"| C["복잡한 라우팅·지연·우선순위·예약이 필요한가?"]
  A -->|"아니오"| C
  C -->|"예"| R["RabbitMQ Quorum Queue"]
  C -->|"아니오"| D["AWS 관리형과 운영 부담 최소화가 우선인가?"]
  D -->|"예"| S["Amazon SQS"]
  D -->|"아니오"| R
```

실무에서 자주 하는 실수는 **Kafka를 작업 큐처럼 쓰는 것**과 **SQS를 이벤트 저장소처럼 쓰는 것**입니다. Kafka 토픽에 메시지를 넣고 "한 번만 처리"를 기대하면 컨슈머 그룹 오프셋 커밋 시점에 따라 중복이 나고, 느린 메시지 하나가 파티션 전체를 막습니다. 반대로 SQS에 "다시 처리할 수 있어야 하는 이벤트"를 넣으면 보존 기간이 지나거나 삭제된 메시지는 되살릴 수 없습니다. 2026년의 Kafka는 KIP-932 Share Groups로 **레코드 단위 병렬 처리**라는 큐에 가까운 모델을 제공하지만, 여전히 파티션·보존·오프셋이라는 로그 모델 위에 얹혀 있다는 점을 이해하고 써야 합니다.

또 하나, **전송과 소비의 경계에서 발생하는 이중 쓰기**는 어느 제품을 골라도 똑같이 남습니다. DB 커밋과 메시지 발행을 한 트랜잭션으로 묶지 못하면 outbox 패턴으로 발행 책임을 분리해야 합니다(자세한 내용은 [Transactional Outbox](/posts/transactional-outbox-pattern/)). 재시도 폭풍과 장애 전파는 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)에서 다룬 원칙을 그대로 큐 소비자에 적용합니다.

## 2. Apache Kafka 4.4 — 이벤트 스트리밍과 KIP-932 Share Groups

### 2.1 Kafka 4.4.0 기준선

Apache Kafka 4.4.0은 2026-10-22에 릴리스되었습니다(4.3.0 이후 25개 KIP, 963개 커밋). 최신 지원 라인은 4.4 / 4.3.2 / 4.2.2입니다.

| 항목 | 내용 |
|---|---|
| 4.4.0 릴리스 | 2026-10-22, 25개 KIP |
| 4.3.2 릴리스 | 2026-10-23, tiered storage 크기 보존·타임 인덱스 절단 관련 데이터 유실 버그 2건 수정 |
| ZooKeeper | 4.0부터 제거, KRaft 전용 |
| Java 요구 버전 | 브로커·Connect Java 17 이상, 클라이언트 Java 11 이상, Java 25 지원 |
| 새 컨슈머 그룹 프로토콜 | KIP-848, 4.0 GA. 브로커가 할당을 계산하는 증분·협조적 리밸런스 |
| Share Groups | KIP-932, 4.2에서 프로덕션 준비 완료. 4.4.0에서 KIP-1191 DLQ 추가 |

### 2.2 기존 Consumer Group의 파티션 단위 병렬성 한계

전통적인 Kafka Consumer Group에서 병렬성은 **파티션 수**로 고정됩니다. 12개 파티션에 20개 컨슈머를 붙여도 8개는 놀게 됩니다. 반대로 파티션이 12개인데 레코드가 특정 키(예: 대형 고객사 ID)로 몰리면 한 파티션만 뜨겁고 나머지는 유휴합니다. 파티션 안에서는 오프셋 순서대로 처리하므로, 한 레코드가 재시도로 오래 붙잡히면 그 뒤의 레코드들도 같은 컨슈머에서 기다립니다. 이 한계는 파티션 키를 바꾸거나, 파티션 수를 늘리거나, 재시도 토픽·DLQ로 우회해 왔습니다([Kafka 컨슈머 재시도와 DLQ 실무 설계](/posts/kafka-consumer-retry-dlq-design/)).

### 2.3 KIP-932 Queues for Kafka — Share Groups

Share Group은 같은 토픽을 **파티션이 아니라 레코드 단위로 나눠 처리**합니다. 12개 파티션에 Share Consumer 20개를 붙여도 놀지 않습니다. 핵심 동작은 다음과 같습니다.

- **레코드 단위 락(acquisition lock)**: 컨슈머가 `poll`로 받은 레코드는 일정 시간 동안 다른 컨슈머에게 보이지 않습니다. 기본 락 시간은 30초(`group.share.record.lock.duration.ms`, 클라이언트는 `share.record.lock.duration.ms`로 요청, 브로커의 min/max 범위 안에서 조정)입니다.
- **명시적 ACK 3종**: 처리 결과에 따라 `ACCEPT`(성공, 아카이브), `RELEASE`(일시 오류, 재전달 대상), `REJECT`(영구 오류, 재전달하지 않음) 중 하나를 반환합니다. 기본은 `share.acknowledgement.mode=implicit`이고, 레코드별로 제어하려면 `explicit`로 두고 모든 레코드를 ACK해야 합니다.
- **전달 횟수 제한**: 락이 만료되거나 RELEASE된 레코드는 다시 Available로 돌아가며 전달 횟수(delivery count)가 증가합니다. 기본 한도는 `group.share.delivery.count.limit=5`(최소 2, 최대 10)이고, 이를 넘으면 Archive되어 더 이상 전달되지 않습니다. 이 값은 근사치이며 정확한 재전달 횟수를 보장하지 않습니다.
- **SPSO(Share Partition Start Offset)**: 파티션마다 아직 완료되지 않은 가장 낮은 오프셋을 가리키며, 레코드가 완료되면 전진합니다. 그래서 Share Group은 **키 순서 보장을 하지 않습니다**. 같은 키의 이벤트 순서가 필요하면 여전히 일반 Consumer Group + 파티션 키를 써야 합니다.
- **4.2의 프로덕션 준비 완료**: 4.0 EA → 4.1 프리뷰를 거쳐 4.2(2026-02-17)에서 프로덕션 준비 완료가 되었습니다. 4.2에는 락 갱신 **RENEW**(KIP-1222), 배치 최적화/레코드 한도 취득 모드 `ShareAcquireMode`(KIP-1206), Share Group lag 메트릭(KIP-1226)이 포함되었습니다.

| 항목 | Consumer Group | Share Group(4.2+) |
|---|---|---|
| 처리 단위 | 파티션 단위 할당 | 레코드 단위 락 |
| 병렬성 상한 | 파티션 수 | 컨슈머 수·파티션 수와 무관하게 레코드 단위 |
| 순서 보장 | 파티션 내 오프셋 순서 | 없음(동시 처리, 완료 순서 무관) |
| 재전달 | 오프셋 커밋 전 장애·`seek` | 락 만료·RELEASE 시 자동 재전달 |
| Poison Pill 처리 | 재시도 토픽·DLT(Spring Kafka 등) | REJECT, 전달 한도 초과, 4.4의 DLQ |
| 적합한 일 | 이벤트 소싱, 순서 있는 스트림 처리, CDC | 대량 작업 큐, 느린 작업 혼재, 파티션 핫스팟 완화 |

### 2.4 KIP-1191 — Share Group DLQ (Kafka 4.4.0)

4.4.0의 Share Group DLQ는 **거부(REJECT)되었거나 최대 전달 횟수를 넘은 레코드**를 별도 DLQ 토픽으로 보냅니다. 활성화하고 쓰는 방법은 크게 다섯 가지입니다.

- 클러스터 기능 `share.version`을 **2로 업그레이드**해야 DLQ가 활성화됩니다.
- Share Group 동적 설정 `errors.deadletterqueue.topic.name`에 DLQ 토픽 이름을 지정합니다(기본 `""`, 비활성이면 비어 있음).
- DLQ 토픽 이름은 클러스터 동적 설정 `errors.deadletterqueue.topic.name.prefix`(기본 `dlq.`)로 시작해야 합니다.
- DLQ 토픽을 직접 만들었다면 그 토픽의 동적 설정 `errors.deadletterqueue.group.enable`을 `true`로 둬야 합니다. 클러스터 설정 `errors.deadletterqueue.auto.create.topics.enable`(기본 `false`)을 켜면 자동 생성됩니다.
- 기본적으로 DLQ 레코드에는 그룹·토픽·파티션·오프셋·전달 횟수 같은 **원본 메타데이터만** 담깁니다. 원본 레코드 본문까지 복사하려면 `errors.deadletterqueue.copy.record.enable`을 `true`로 둡니다.

명시적 ACK를 쓰는 Java 클라이언트 예시는 이런 모양입니다.

```java
Properties props = new Properties();
props.put("bootstrap.servers", "broker1:9092,broker2:9092");
props.put("group.id", "order-work-share");
props.put("share.acknowledgement.mode", "explicit");
props.put("key.deserializer", "org.apache.kafka.common.serialization.StringDeserializer");
props.put("value.deserializer", "org.apache.kafka.common.serialization.StringDeserializer");

try (KafkaShareConsumer<String, String> consumer =
         new KafkaShareConsumer<>(props, new StringDeserializer(), new StringDeserializer())) {
    consumer.subscribe(List.of("orders.work"));
    while (true) {
        ConsumerRecords<String, String> records = consumer.poll(Duration.ofSeconds(1));
        for (ConsumerRecord<String, String> record : records) {
            try {
                process(record);                                  // 멱등하게 작성
                consumer.acknowledge(record, AcknowledgeType.ACCEPT);
            } catch (TransientException e) {
                consumer.acknowledge(record, AcknowledgeType.RELEASE); // 나중에 재전달
            } catch (PermanentException e) {
                consumer.acknowledge(record, AcknowledgeType.REJECT);  // DLQ 대상
            }
        }
        consumer.commitAsync();
    }
}
```

Share Group 운영은 `kafka-share-groups.sh`로 확인합니다.

```bash
kafka-share-groups.sh --bootstrap-server broker1:9092 --describe --group order-work-share
```

### 2.5 KIP-848과 Spring 설정 예시

KIP-848은 브로커가 멤버 할당을 계산하고 클라이언트는 증분 업데이트만 받는 새 컨슈머 그룹 프로토콜입니다. Kafka 4.0(2025-03-18)에서 GA가 되었고, 이후 기존 classic 프로토콜 대비 리밸런스가 훨씬 조용합니다. 다만 클라이언트 기본값은 여전히 `classic`이므로 쓰려면 명시적으로 켜야 합니다.

```yaml
# application.yml (Spring Kafka 4.x + kafka-clients 4.4.0)
spring:
  kafka:
    bootstrap-servers: broker1:9092,broker2:9092
    consumer:
      group-id: order-consumer
      enable-auto-commit: false
      auto-offset-reset: earliest
      properties:
        group.protocol: consumer          # KIP-848 새 프로토콜
        # share 그룹은 group.protocol 대신 KafkaShareConsumer API로 구독한다
    listener:
      ack-mode: record
      concurrency: 6
```

- `group.protocol=consumer`로 켠 그룹은 `group.consumer.session.timeout.ms`(기본 45000), `group.consumer.heartbeat.interval.ms`(기본 5000), `group.consumer.assignors`로 동작합니다.
- Share Group과 일반 Consumer Group은 같은 토픽을 구독할 수 있지만, **같은 그룹 ID를 섞어 쓸 수는 없습니다**. 작업 큐로 쓸 토픽은 Share Group 전용 그룹으로 분리하세요.
- 순서가 중요한 이벤트(주문 상태 전이 등)는 Share Group이 아니라 키 기반 파티셔닝과 Consumer Group으로 처리합니다.
- 리밸런스·재시도 함정은 [Kafka 컨슈머 재시도와 DLQ 실무 설계](/posts/kafka-consumer-retry-dlq-design/)를, 추적 전파는 [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)를 참고하세요.

## 3. RabbitMQ 4.4 — Quorum Queues와 3가지 메시지 지연 패턴

### 3.1 4.x 이후 표준 아키텍처 — Quorum Queue

RabbitMQ 4.x는 오래된 클래식 큐 고가용성 기능을 정리했습니다.

- **클래식 큐 미러링은 4.0에서 제거**되었습니다. 복제 고가용성이 필요하면 Quorum Queue를 씁니다.
- **CQv1 스토리지가 4.3.0에서 제거**되었습니다. `x-queue-mode`를 어떤 값으로 두든, `x-queue-version`을 `1`로 두든 큐 선언이 실패합니다. 4.2에서 CQv2로 올라간 기존 클래식 큐는 계속 동작합니다.
- 4.3.0부터 `transient_nonexcl_queues`(비영속·비독점 클래식 큐)는 기본 비활성입니다.
- **4.4.x의 최소 Erlang/OTP는 27.0**이며, 4.4는 Erlang 28·29를 지원합니다(Erlang 29에서는 포스트 양자 TLS 1.3 그룹 `x25519mlkem768`이 기본 선호됩니다).

**Quorum Queue는 Raft 합의 기반의 복제 큐**입니다. 기본 그룹은 3멤버이고 과반(2개)이 살아 있어야 쓰기와 소비가 됩니다. 리더가 받은 메시지는 과반에 복제된 뒤 확인됩니다. 그래서 노드 하나가 죽어도 큐가 살아 있고, 메시지 손실 없이 리더가 교체됩니다. 단점은 Raft 복제·fsync 비용 때문에 클래식 큐보다 지연이 크고, 멤버 수만큼 저장 공간을 쓴다는 점입니다.

### 3.2 Quorum Queue를 쓸 때와 피할 때

| 구분 | 기준 |
|---|---|
| 적합 | 내구성이 필요한 작업 큐, 순서·우선순위·지연이 필요한 비즈니스 메시지, DLX로 Poison Pill 격리 |
| 멤버 수 | 기본 3. 5노드 클러스터에서 5멤버는 쓰기 지연·비용이 커져 보통 3멤버를 권장 |
| 큐 수 | 5,000개를 크게 넘는 Quorum Queue는 권장하지 않음(멤버·Raft 상태 오버헤드) |
| 부적합 | 임시적인 초저지연 작업, 500만 건 이상 백로그 상시 적재, 대규모 팬아웃 |
| 대안 | 위 부적합 사례는 Streams, 또는 파티션·보존이 필요한 경우 Kafka |

4.3부터 Quorum Queue는 **delivery-limit**(기본 20)을 초과한 재전달 메시지를 DLX로 보내거나 삭제할 수 있고, **consumer timeout**으로 ACK 없이 오래 붙잡힌 메시지를 회수할 수 있습니다. 4.4.0부터는 기존 큐에도 `delivery-limit` 정책 변경이 반영되고, 정책을 제거하면 기본값 20으로 돌아갑니다. 음수 값은 "무제한"입니다.

### 3.3 3가지 지연 패턴 — Delayed Message vs Delayed Retry vs Deferred Message

RabbitMQ 4.4의 Quorum Queue는 지연을 세 가지 다른 의미로 다룹니다. 이름이 비슷해 헷갈리기 쉽지만 목적이 다릅니다.

| 패턴 | 도입 버전 | 지정 방법 | 동작 | 맞는 문제 |
|---|---|---|---|---|
| Delayed Message(발행 지연) | 4.4 | `x-opt-delivery-time`(Unix ms) | 발행 즉시 라우팅·복제되지만 지정 시각까지 컨슈머에게 전달되지 않음 | "15분 뒤에 처리", 예약 실행, 쿨다운 |
| Delayed Retry(재전달 지연) | 4.3 | `x-delayed-retry-type`, `-min`, `-max` 또는 `x-opt-delivery-time` 재전달 지정 | 거부·nack·반환된 메시지를 큐 안 지연 상태로 두고 선형 백오프 후 재전달 | 일시적 실패 재시도(하류 장애·속도 제한) |
| Deferred Message(보류·재정렬) | 4.4 | AMQP 1.0 `modified` outcome의 `x-opt-deferral-token` + `x-opt-delivery-time` | 선행 조건이 안 되면 토큰을 붙여 보류하고, 조건이 되면 토큰으로 즉시 꺼내 처리 | 순서 역전 재정렬(Resequencer), 의존 작업 대기 |

- **Delayed Message**는 별도 플러그인 없이 Quorum Queue에서 동작합니다. 라우팅과 복제는 즉시 되고 큐 확인(confirm)도 복제가 끝난 시점에 나지만, 소비 가능 시각만 미래로 미뤄집니다. 지연 중인 메시지도 **큐 길이 제한에 포함**됩니다. AMQP 1.0은 메시지 애노테이션 `x-opt-delivery-time`(timestamp 또는 정수), AMQP 0-9-1은 `long` 헤더로 지정합니다. 기존 `rabbitmq_delayed_message_exchange` 플러그인과 달리 exchange를 바꿀 필요가 없습니다.
- **Delayed Retry**는 4.3의 기능입니다. 지연은 `min(delayed-retry-min × delivery_count, delayed-retry-max)` 선형 백오프로 계산됩니다. `x-delayed-retry-type`은 `disabled`(기본), `all`, `failed`, `returned` 중 하나입니다. 주의할 점은 4.3부터 `delivery-limit`이 `delivery-count`(실패한 전달 시도)를 세므로, AMQP 0-9-1 `basic.nack(requeue=true)`나 consumer timeout 같은 반환은 한도에 포함되지 않아 **횟수 제한 없이 무한 재전달**될 수 있다는 것입니다. 재시도 횟수 제한이 필요하면 `failed` 성격의 반환(`basic.reject`, AMQP 1.0 `modified`의 `delivery_failed=true`)을 쓰거나 DLX·TTL 기반 재시도 토픽을 조합해야 합니다.
- **Deferred Message**는 "지금 처리할 수 없지만 버리지도 못하는" 메시지를 위한 4.4 기능입니다. AMQP 1.0 컨슈머가 메시지를 `modified` outcome으로 정산하면서 `message-annotations`에 `x-opt-deferral-token`(최대 256 UTF-8 바이트 문자열)과 `x-opt-delivery-time`(마감 시각)을 넣습니다. 이후 같은 큐의 어떤 컨슈머든 `flow` performative에 `rabbitmq:deferral-tokens` 링크 속성으로 토큰 목록을 실어 보내면, 해당 메시지가 백로그보다 **먼저** 전달됩니다. 마감 시각이 지나도록 아무도 가져가지 않으면 보류가 풀려 모든 컨슈머에게 다시 공개됩니다. RabbitMQ AMQP 1.0 Java 클라이언트 1.7.0 이상에서는 `context.defer("order-42", Duration.ofHours(1))`와 `consumer.claimDeferred("order-42")`로 쓸 수 있습니다. 연결 복구 후에는 미완료 claim을 다시 요청해야 합니다.

```mermaid
sequenceDiagram
  participant P as Publisher
  participant Q as Quorum Queue
  participant C1 as Consumer A
  participant C2 as Consumer B
  P->>Q: 메시지 발행, x-opt-delivery-time 15분 뒤 지정
  Q->>C1: 전달
  Note over C1: 선행 주문이 아직 끝나지 않음
  C1->>Q: modified 정산, deferral-token order-42와 마감 시각 기록
  Q->>C2: 다른 메시지 계속 전달
  C1->>Q: flow 요청에 deferral-tokens order-42 지정
  Q-->>C1: 보류 메시지를 백로그보다 먼저 전달
  C1->>Q: accepted 정산
  Note over Q: 마감 시각까지 미청구면 모든 컨슈머에게 다시 공개
```

AMQP 1.0 Java 클라이언트로 발행 지연과 보류를 쓰는 예시입니다.

```java
// 발행 지연: 15분 뒤 전달
Message delayed = publisher.message(body)
    .annotation("x-opt-delivery-time", Instant.now().plus(Duration.ofMinutes(15)).toEpochMilli())
    .build();
publisher.publish(delayed, ctx -> { /* confirm 처리 */ });

// 보류: 선행 조건이 안 되면 1시간 마감으로 보류, 조건이 되면 즉시 회수
context.defer("order-42", Duration.ofHours(1));
// 선행 주문 완료 후
consumer.claimDeferred("order-42");
```

### 3.4 AZ-aware 멤버 배치 (RabbitMQ 4.4.0)

기본 Quorum Queue 멤버 배치는 가용 영역(AZ)을 모릅니다. 3개 AZ에 노드가 흩어져 있어도 멤버 3개가 한 AZ에 몰릴 수 있고, 그 AZ가 죽으면 큐 전체가 내려갑니다. 4.4는 노드 태그로 AZ를 선언하고 멤버를 AZ별로 고르게 배치합니다.

```conf
# rabbitmq.conf — 모든 노드에 같은 키, 값만 노드의 AZ로 다르게
node_tags.az = az1
quorum_queue.member_placement_tag = az
```

```bash
# 정책으로 특정 큐에만 적용할 수도 있다 (우선순위: 정책 > 큐 인자 > 설정 파일)
rabbitmqctl set_policy qq-az-aware "^orders\." \
  '{"member-placement-tag":"az","delivery-limit":10,"delayed-retry-type":"failed","delayed-retry-min":5000,"delayed-retry-max":60000}' \
  --apply-to queues
```

- 세 가지 지정 방법이 있습니다: `rabbitmq.conf`의 `quorum_queue.member_placement_tag`, 정책/오퍼레이터 정책의 `member-placement-tag`, 큐 인자 `x-member-placement-tag`. 우선순위는 정책 > 큐 인자 > 설정 파일입니다.
- 7노드(az1 3대, az2 2대, az3 2대) 클러스터라면 3멤버 큐마다 각 AZ에 하나씩 배치됩니다. 노드 태그가 하나도 없으면 경고를 남기고 기본 배치로 폴백합니다. 태그가 없는 노드는 별도 그룹으로 취급됩니다.
- AZ-aware 배치에서는 큐를 선언한 클라이언트가 연결된 노드가 멤버가 아닐 수 있습니다. `queue-leader-locator`는 그대로 리더 선택에 쓰입니다. `rabbitmq-queues quorum_status` 출력에 AZ 열이 추가됩니다.
- 4.4.0에는 NATIVE STOMP(STOMP가 더 이상 AMQP 0-9-1 위에 얹히지 않음), AMQP 1.0 Connection Uniqueness("sole connection" 배타 소유, `rabbitmqctl sole_connection_status`), 서버 생성 큐 이름 접두사 `x-name-prefix`도 추가되었습니다.

## 4. AWS SQS — Standard·FIFO, 가시성 타임아웃과 부분 배치 실패

### 4.1 Standard vs FIFO vs High Throughput FIFO

| 항목 | Standard | FIFO | High Throughput FIFO |
|---|---|---|---|
| 순서 | 최선 노력(보장 없음) | MessageGroupId 내 엄격한 순서 | MessageGroupId 내 엄격한 순서 |
| 처리량 | 거의 무제한(자동 확장) | 기본 파티션당 초당 300 TPS(API 작업별). 배치 시 초당 3,000 메시지 | 리전 쿼터(예: us-east-1 70,000 TPS, 도쿄 9,000 TPS). 배치 시 최대 10배 |
| 중복 제거 | 없음(at-least-once) | 5분 중복 제거 ID, 기본 큐 단위 | 중복 제거 범위 `Message group`, 처리량 한도 `Per message group ID` |
| in-flight 상한 | — | 120,000개 | 120,000개 |
| DelayedDelivery | `DelaySeconds` 최대 15분 | `DelaySeconds` 최대 15분(그룹 순서에 영향) | 최대 15분 |
| 잘 맞는 일 | 대량 병렬 작업, 알림 | 순서가 중요한 주문·재고 이벤트 | 순서를 지키면서 대량 처리 |

High Throughput FIFO는 콘솔·API에서 세 옵션을 함께 켜야 합니다. `DeduplicationScope=messageGroup`, `FifoThroughputLimit=perMessageGroupId`입니다. 이때 처리량 한도는 큐 전체가 아니라 **MessageGroupId별**로 걸리므로, 그룹 ID를 얼마나 잘게 나누느냐가 처리량을 결정합니다. 배치를 쓸 때는 같은 `MessageGroupId`의 메시지를 한 배치에 묶고, `ReceiveMessage`는 `MaxNumberOfMessages=10`으로 받아 그 receipt handle로 `DeleteMessageBatch`·`ChangeMessageVisibilityBatch`를 묶는 것이 권장됩니다. 참고로 Standard 큐에서도 `MessageGroupId`를 쓰면 공정 큐(fair queues)로 동작합니다.

### 4.2 Visibility Timeout — 30초 기본값과 12시간 천장

SQS의 가시성 타임아웃은 "이 메시지를 내가 처리 중이니 다른 컨슈머에게 보여 주지 마라"는 리스입니다.

- 기본값은 **30초**이고, 큐 수준에서 바꾸거나 `ChangeMessageVisibility`로 메시지별로 바꿀 수 있습니다.
- **최초 수신 시점부터 최대 12시간(43,200초)**입니다. `ChangeMessageVisibility`로 계속 연장해도 이 12시간 한도는 리셋되지 않습니다. 남은 시간보다 큰 값을 요청하면 오류가 납니다. 12시간 안에 끝나지 않는 작업은 여러 단계로 나누거나 Step Functions 같은 다른 오케스트레이션으로 넘겨야 합니다.
- 타임아웃이 만료되면 메시지는 다시 보이고, **이전 ReceiptHandle은 무효**가 됩니다. 만료 후 그 handle로 `DeleteMessage`·`ChangeMessageVisibility`를 호출하면 실패할 수 있습니다.
- `ChangeMessageVisibility`로 바꾼 값은 메시지에 영구 저장되지 않습니다. 삭제하지 않은 메시지를 다음 번 받을 때는 큐의 원래 타임아웃이 적용됩니다.
- **FIFO**에서는 같은 `MessageGroupId`의 메시지가 in-flight인 동안 그 뒤 메시지가 보이지 않습니다. 앞 메시지가 삭제되거나 타임아웃으로 다시 보이게 되어야 다음 메시지가 나옵니다. 그래서 한 메시지가 12시간을 꽉 채우면 그 그룹 전체가 그만큼 막힙니다.
- 처리를 그만두고 다른 컨슈머에게 넘기려면 `ChangeMessageVisibility`에 `0`을 주어 즉시 다시 보이게 합니다.

### 4.3 Heartbeat로 가시성 연장하기

처리 시간이 들쭉날쭉하면 처음부터 긴 타임아웃을 잡기보다, **처리 중에 주기적으로 연장**하는 편이 장애 시 재전달을 빠르게 합니다. AWS 문서는 가시성 타임아웃을 처리 시간에 맞추고, 길어질 수 있으면 heartbeat로 연장하라고 권장합니다.

```mermaid
sequenceDiagram
  participant W as 워커 Lambda
  participant Q as SQS FIFO
  participant H as Heartbeat 루프
  W->>Q: ReceiveMessage 최대 10개
  Q-->>W: 메시지 배치와 ReceiptHandle 반환
  Note over Q: 가시성 타임아웃 시작, 예 30초
  loop 처리 중 20초마다
    H->>Q: ChangeMessageVisibility 연장
    Q-->>H: 타임아웃 갱신, 최초 수신 기준 12시간 한도
  end
  alt 정상 완료
    W->>Q: DeleteMessageBatch
  else 워커 크래시
    Note over Q: 연장 중단 후 타임아웃 만료
    Q->>W: 다른 컨슈머에게 재전달, 중복 처리 가능
  end
```

- **타임아웃은 처리 최대 시간보다 길어야** 합니다. 처리에 40초가 걸리는데 가시성 타임아웃이 30초면 다른 컨슈머가 같은 메시지를 다시 받아 **동시에 두 번 처리**합니다.
- 반대로 12시간을 넘겨 잡을 수는 없고, 길게 잡으면 워커가 죽었을 때 재전달이 그만큼 늦어집니다. heartbeat 연장이 두 위험을 모두 줄입니다.
- Lambda 이벤트 소스 매핑에서는 함수 타임아웃을 가시성 타임아웃보다 짧게 두는 것이 기본입니다. Lambda는 자기 타임아웃만큼 처리할 수 있어야 하기 때문입니다.

### 4.4 Lambda 부분 배치 응답과 스노볼 방지

Lambda가 SQS에서 한 번에 최대 10개를 받아 처리할 때, 기본 동작은 **배치 안 하나가 실패하면 성공한 것까지 전부 큐에 다시 보이는 것**입니다. 이미 결제한 메시지까지 다시 처리하지 않으려면 이벤트 소스 매핑에 `ReportBatchItemFailures`를 켜고, 함수가 실패한 메시지 ID만 반환합니다.

```java
// FunctionResponseTypes = ["ReportBatchItemFailures"] 가 설정된 이벤트 소스 매핑
public Map<String, Object> handle(SQSEvent event) {
    List<Map<String, String>> failures = new ArrayList<>();
    for (SQSEvent.SQSMessage msg : event.getRecords()) {
        try {
            process(msg);                       // 멱등성 키로 중복 처리 방어
        } catch (Exception e) {
            failures.add(Map.of("itemIdentifier", msg.getMessageId()));
            // FIFO: 첫 실패 이후 메시지는 처리하지 않고 모두 실패로 반환해 순서를 지킨다
            if (isFifo) {
                for (SQSEvent.SQSMessage rest : remainingAfter(event, msg)) {
                    failures.add(Map.of("itemIdentifier", rest.getMessageId()));
                }
                break;
            }
        }
    }
    return Map.of("batchItemFailures", failures);
}
```

- 응답 형식은 `{"batchItemFailures":[{"itemIdentifier":"id2"},{"itemIdentifier":"id4"}]}`입니다. 여기에 담긴 메시지만 가시성 타임아웃 후 다시 보입니다.
- **FIFO에서는 첫 실패에서 처리를 중단하고, 실패 메시지와 아직 처리하지 않은 뒤 메시지를 모두 `batchItemFailures`에 넣어야** 합니다. 뒤 메시지를 먼저 성공 처리하면 순서가 깨집니다.
- `ReportBatchItemFailures`를 켜고 응답을 반환하면 Lambda는 **백오프를 적용하지 않습니다**. 예외를 던지거나 타임아웃될 때만 백오프합니다. 그래서 "실패는 응답으로 돌려주고, 의도치 않은 전체 실패만 예외로" 나누는 것이 좋습니다.
- **스노볼(snowball) 안티패턴**: 실패한 메시지가 계속 재전달되는데 DLQ나 재시도 한도가 없으면, 그 메시지가 매번 새 배치 앞자리에 섞여 들어와 뒤의 정상 메시지까지 함께 재처리하게 만듭니다. 실패 하나가 눈덩이처럼 배치 전체를 끌고 가는 구조입니다. 큐에 **DLQ와 `maxReceiveCount`(리드라이브 정책)** 를 반드시 두고, 실패 메시지는 한도에 닿으면 격리해야 합니다. 재시도 사이에 지연을 두려면 실패 항목의 가시성 타임아웃을 짧게 조정하거나 backoff를 직접 설계합니다.

## 5. 전달 보장, 멱등성, 순서, DLQ 설계 패턴

### 5.1 세 제품의 중복·순서·Poison Pill 대응 비교

| 관심사 | Kafka 4.4 | RabbitMQ 4.4 Quorum Queue | Amazon SQS |
|---|---|---|---|
| 기본 전달 보장 | at-least-once. consume-process-produce를 트랜잭션으로 묶으면 EOS | at-least-once(수동 ACK, 재전달 가능) | Standard at-least-once. FIFO는 순서 보장, 전달은 여전히 at-least-once |
| 중복이 생기는 곳 | 오프셋 커밋 전 크래시, Share Group 락 만료, 재시도 토픽 | ACK 전 연결 끊김, consumer timeout, nack, 지연 재시도 | 가시성 타임아웃 만료, 부분 배치 재전달, 긴 처리 |
| 순서 | 파티션 내. Share Group은 순서 미보장 | 단일 큐 기본 FIFO. 4.3부터 32단계 strict priority. 재전달·우선순위·지연이 섞이면 전역 순서는 깨질 수 있음 | Standard 미보장. FIFO는 MessageGroupId 내 보장 |
| Poison Pill | Consumer Group은 기본 DLT 없음 → 재시도 토픽·Spring Kafka `DefaultErrorHandler`+`DeadLetterPublishingRecoverer`. Share Group은 REJECT·전달 한도 후 4.4 KIP-1191 DLQ | DLX(dead-letter-exchange) + `delivery-limit`(기본 20), `x-delayed-retry`로 재시도 | 리드라이브 정책 `maxReceiveCount` + DLQ, 부분 배치 응답 |
| 재처리 도구 | 별도 replay 컨슈머(오프셋 지정), DLQ 토픽 재발행 | DLQ(shovel·관리 UI)에서 원 큐로 재발행 | DLQ에서 원 큐로 재발행(콘솔·CLI), MessageMoveTask |

- **중복은 정상 동작의 일부**라고 가정하는 것이 출발점입니다. 세 제품 모두 최소 한 번(at-least-once)을 기본으로 하고, 정확히 한 번은 비즈니스 키 수준의 **멱등성**으로 달성합니다. `Idempotency-Key` 헤더 표준과 DB 유니크 제약·조건부 UPDATE 설계는 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)에서 다뤘습니다.
- **순서가 필요한 범위를 먼저 줄이세요.** "전체 순서"가 정말 필요한 경우는 드뭅니다. 주문별·사용자별 순서만 필요하면 그 ID를 파티션 키(Kafka), MessageGroupId(SQS), 라우팅 키(RabbitMQ)로 쓰고, 범위 밖의 병렬성은 포기하지 않습니다.
- **DLQ는 종착지가 아니라 대기실**입니다. DLQ에 쌓기만 하고 알림·재처리 도구·원인 수정 절차가 없으면 그냥 보이지 않는 데이터 묶음이 됩니다.

### 5.2 공통 패턴 — Outbox, 멱등성 키, DLQ 격리

메시지 큐를 도입하면 다음 네 가지를 세트로 설계하는 것이 안전합니다.

1. **Transactional Outbox** — 업무 트랜잭션과 같은 DB 트랜잭션에서 outbox 테이블에 이벤트를 쓰고, 폴러나 CDC가 큐로 발행합니다. 이중 쓰기를 없애고 "커밋됐는데 발행 안 됨"을 막습니다([Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)).
2. **멱등성 키** — 메시지에 고유 키(이벤트 ID·요청 ID)를 담고, 소비자는 같은 키를 두 번 처리해도 결과가 한 번과 같도록 만듭니다. DB 유니크 제약 `ON CONFLICT DO NOTHING`, Redis `SET NX`, 상태 전이 조건부 UPDATE를 조합합니다([API 멱등성 키 실무 설계](/posts/idempotency-key-design/)).
3. **재시도 예산과 DLQ 격리** — 일시 오류만 제한된 횟수·백오프로 재시도하고, 영구 오류·한도 초과는 원본 메타데이터(토픽/큐, 파티션/그룹 ID, 오프셋, delivery count, 예외 FQCN·메시지, trace ID)와 함께 DLQ로 격리합니다. 외부 수신자는 [웹훅(Webhook) 실무 설계](/posts/webhook-design/)의 서명·재전송 설계와 같은 원칙으로 다룹니다.
4. **관측과 종료** — 컨슈머 지연(lag)·재시도 횟수·DLQ 유입량을 지표로 보고, 배포 시에는 처리 중인 배치를 끝내고 오프셋을 커밋한 뒤 종료합니다([Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/), [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)). 컨슈머 수는 지연과 파티션 수를 보고 조정합니다([Kubernetes 오토스케일링 실무 설계](/posts/k8s-autoscaling-hpa-keda-karpenter-design/)).

```mermaid
flowchart TD
  A["컨슈머가 메시지 수신"] --> B["업무 로직 실행, 멱등성 키 확인"]
  B --> C{"성공?"}
  C -->|"예"| D["ACK, 오프셋 커밋, DeleteMessage"]
  C -->|"아니오"| E{"일시적 오류이고 재시도 한도 미만인가?"}
  E -->|"예"| F["지연 후 재전달 (가시성 해제, delayed retry, 재시도 토픽)"]
  F --> B
  E -->|"아니오 또는 한도 초과"| G["DLQ로 격리 (원본 메타데이터, 예외, trace 첨부)"]
  G --> H["알림과 지표 기록, 원인 수정"]
  H --> I["재처리 도구로 별도 큐·토픽에 제한된 속도로 재발행"]
  I --> A
```

- 재처리(리플레이)는 반드시 **별도 경로**로 합니다. DLQ 메시지를 원 큐에 그대로 넣으면 다시 같은 실패를 반복하거나 정상 트래픽과 섞입니다. 원인을 고친 뒤 별도 재처리 큐·토픽에 속도 제한을 두고 흘려보내거나, Kafka는 별도 컨슈머 그룹으로 DLQ 토픽을 읽어 재발행합니다.
- DLQ 메시지에는 **원본 위치와 추적 ID**를 함께 남기세요. Kafka DLT의 `kafka_dlt-original-topic/-partition/-offset` 헤더처럼, "어디서 왔고 어떤 예외였는지"가 없으면 재처리할 수 없습니다.
- DLQ 유입량은 알림 대상입니다. 0건이 정상이고, 갑자기 늘면 하류 장애나 배포로 인한 스키마 변경을 먼저 의심합니다.

## 6. 실무 트러블슈팅과 선택 체크리스트

### 6.1 자주 겪는 장애 6종

| 증상 | 원인 | 진단 | 대응 |
|---|---|---|---|
| Kafka 파티션 핫스팟 — 특정 파티션만 lag이 계속 증가 | 키 편중(대형 고객사·특정 ID), 파티션 수 부족 | 파티션별 `RecordsLagMax`·offset 차이 확인 | 키에 서브 키·해시 추가, 파티션 증설, 큐 성격이면 KIP-932 Share Group으로 전환 |
| Kafka 리밸런스 반복 — 컨슈머가 계속 그룹을 떠남 | `max.poll.interval.ms` 초과 처리(기본 5분), 배치 크기 과다, 느린 외부 호출 | 컨슈머 로그의 `LeaveGroup`·`MaxPollIntervalExceeded` | `max.poll.records` 축소, 처리 시간 분리, KIP-848 프로토콜 검토([Kafka 컨슈머 재시도와 DLQ](/posts/kafka-consumer-retry-dlq-design/)) |
| RabbitMQ 메모리 경보·퍼블리셔 블로킹 — 큐 적체 | 컨슈머 부재·prefetch 과소·ACK 누락, Quorum Queue의 디스크 사용 | `rabbitmq-diagnostics memory_breakdown`, `rabbitmqctl list_queues name messages messages_unacknowledged consumers`, `blocked` 상태 | prefetch 조정, 미ACK 원인 제거, TTL·max-length 정책, 대량 백로그는 Streams 검토 |
| RabbitMQ 무한 재전달 — `delivery-limit`이 작동하지 않음 | 4.3부터 `basic.nack` requeue·consumer timeout은 `delivery-count`에 포함되지 않음 | `rabbitmqctl list_queues`·정책의 `delivery-limit`, 메시지 재전달 패턴 확인 | 실패 반환은 `basic.reject`·`delivery_failed=true`로, DLX·지연 재시도 설계 재점검 |
| SQS 중복 처리 — 같은 메시지를 두 워커가 동시에 처리 | 가시성 타임아웃 < 처리 시간, heartbeat 미구현 | CloudWatch `ApproximateReceiveCount`가 2 이상, 처리 시간 로그 | 타임아웃을 처리 시간보다 크게, `ChangeMessageVisibility` heartbeat, 소비자 멱등성 |
| SQS 스노볼·FIFO 그룹 정지 — 한 실패 메시지가 계속 배치를 끌고 감 | DLQ·`maxReceiveCount` 미설정, FIFO에서 첫 실패 후 중단 안 함 | DLQ 비어 있음, 같은 메시지 ID 반복 실패, 해당 그룹 뒤 메시지 적체 | DLQ+리드라이브 정책, 부분 배치 응답에서 FIFO는 첫 실패 후 즉시 중단·미처리 항목 반환 |

### 6.2 선택 체크리스트

도입 전에 다음 질문에 순서대로 답해 보세요. 앞 질문의 답이 뒤 질문을 덮는 경우가 많습니다.

1. **재생이 필요한가?** — 보존 기간 동안 다시 읽어야 한다면 로그 모델(Kafka)입니다. SQS와 RabbitMQ는 ACK·삭제된 메시지를 되살리지 못합니다.
2. **순서가 필요한 범위는 어디까지인가?** — 전체 순서면 단일 파티션·단일 그룹·단일 큐로 병렬성을 포기해야 합니다. 대부분은 엔티티 ID 단위면 충분합니다.
3. **지연·예약·우선순위가 필요한가?** — RabbitMQ exchange·우선순위·4.3/4.4 지연 기능이 가장 세밀합니다. SQS는 `DelaySeconds` 15분 한도가 있고, Kafka는 지연이 기본 기능이 아닙니다.
4. **처리량과 파티션·그룹 키 분포는?** — Kafka는 파티션 수, SQS FIFO는 그룹 ID 수, RabbitMQ는 큐와 노드 수가 상한을 만듭니다.
5. **운영 역량과 비용은?** — Kafka·RabbitMQ는 클러스터 운영(Erlang, Raft, KRaft, 디스크·모니터링)이 필요하고, SQS는 AWS 관리형입니다. 팀이 실제로 운영할 수 있는 제품을 고르세요.
6. **재시도·DLQ·멱등성·관측은 설계되었는가?** — 어떤 제품이든 소비자 멱등성, DLQ와 알림, 리플레이 절차, 트레이스 전파가 없으면 운영에서 반드시 문제가 됩니다.

### 6.3 도입 전 체크리스트

- [ ] 메시지 키·파티션·그룹 ID의 카디널리티와 핫스팟 가능성을 확인했다
- [ ] 소비자 멱등성 키와 중복 처리 시나리오를 테스트로 검증했다
- [ ] 재시도 횟수·백오프·지연·DLQ와 리드라이브 한도를 정했다
- [ ] DLQ 모니터링 알림과 리플레이 도구·절차를 만들었다
- [ ] 컨슈머 종료 시 처리 중 배치를 끝내고 오프셋을 커밋하는지 확인했다
- [ ] 처리 시간 대비 가시성 타임아웃·consumer timeout·락 시간을 정하고 heartbeat를 넣었다
- [ ] 파티션·그룹·큐별 lag와 DLQ 유입량을 대시보드에 넣었다
- [ ] 스키마 변경 시 이전 버전 소비자 호환성을 확인했다

메시지 큐는 결국 **"실패해도 다시 할 수 있고, 두 번 해도 괜찮다"는 약속을 만드는 일**입니다. Kafka의 로그와 Share Group, RabbitMQ의 Quorum Queue와 지연 패턴, SQS의 가시성 타임아웃과 부분 배치 응답은 모두 그 약속을 각자 다른 방식으로 표현할 뿐입니다. 제품을 고르기 전에 어떤 약속이 정말 필요한지 먼저 적어 두면, 나머지 선택은 훨씬 쉬워집니다.
