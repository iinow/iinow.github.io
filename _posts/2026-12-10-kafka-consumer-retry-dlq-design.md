---
layout: post
title: "Kafka 컨슈머 재시도와 DLQ 실무 설계 — Poison Pill, 순서 보장, KIP-848 리밸런싱까지"
summary: "재시도를 붙였더니 5분마다 리밸런스가 돌고, DLT에는 사람이 읽을 수 없는 바이트만 쌓입니다. 역직렬화 실패가 ErrorHandler에 닿지 못하는 이유, 블로킹 재시도와 논블로킹 재시도의 트레이드오프, Spring for Apache Kafka 4.x에서 조용히 바뀐 기본값, 그리고 Kafka 4.0으로 올렸는데도 KIP-848이 켜지지 않는 이유를 코드와 설정으로 정리합니다."
image: /img/og/kafka-consumer-retry-dlq-design.png
image_alt: "Kafka 컨슈머 재시도와 DLQ 실무 설계 — Poison Pill, 순서 보장, KIP-848 리밸런싱까지"
category: 개발
lang: ko
ref: kafka-consumer-retry-dlq-design
---

<dl class="facts">
  <div><dt>기본 재시도</dt><dd>10<small>회 (0ms 간격)</small></dd></div>
  <div><dt>max.poll.interval.ms</dt><dd>300000<small>5분</small></dd></div>
  <div><dt>@RetryableTopic</dt><dd>3<small>회 시도</small></dd></div>
  <div><dt>group.protocol</dt><dd>classic<small>클라이언트 기본</small></dd></div>
</dl>

## "재시도 붙였더니 5분마다 리밸런스가 돈다"

주문 이벤트 컨슈머가 가끔 실패합니다. 재고 서비스가 순간적으로 타임아웃을 내는 경우입니다. 그래서 재시도를 붙였습니다.

```java
factory.setCommonErrorHandler(new DefaultErrorHandler(
        new DeadLetterPublishingRecoverer(kafkaTemplate),
        new ExponentialBackOff(1000, 2.0)));   // 1초, 2초, 4초, 8초 …
```

배포 다음 날, 컨슈머 로그에 `Attempt to heartbeat failed` 대신 이런 줄이 5분마다 찍혔습니다.

```
Membership in group order-consumer has been lost, re-joining
```

원인은 두 가지가 겹쳐 있었습니다. 백오프가 커지면서 한 레코드에 머무는 시간이 `max.poll.interval.ms`(기본 300,000ms, 5분)를 넘었고, 그 사이 `poll()`이 한 번도 호출되지 않았습니다. 브로커는 그 컨슈머를 죽은 것으로 보고 그룹에서 빼 버립니다. 파티션은 다른 인스턴스로 옮겨 가고, 옮겨 간 인스턴스도 같은 레코드에서 같은 시간을 보내다 다시 쫓겨납니다. 재시도가 길어질수록 **리밸런스가 더 자주 도는** 구조입니다.

DLT도 깨끗하지 않았습니다. 거기 쌓인 레코드의 값은 JSON이 아니라 30바이트짜리 바이너리였습니다. 재처리하려고 열어 보니 사람이 읽을 수 없었습니다.

이 글은 그 두 가지를 포함해, Kafka 컨슈머 재시도를 실무에서 붙일 때 반복해서 마주치는 것들을 정리합니다.

앞선 글과 이어집니다. 재시도 정책 자체(횟수·간격·지터)의 계산은 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/), DLT로 실패를 미룬 뒤의 중복 처리 규칙은 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/), 실패를 잃지 않고 밀어내는 구조는 [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/)에서 다뤘습니다.

## 1. 실패는 두 곳에서 난다

재시도 설계를 시작하기 전에, 실패가 어디서 났는지를 먼저 나눠야 합니다. Kafka 컨슈머에서 예외는 두 지점에서 발생하고, 그 둘은 서로 다른 문으로 처리됩니다.

**첫째, `poll()` 안쪽.** 레코드의 바이트를 객체로 바꾸는 일은 `poll()`이 리턴하기 전에 끝납니다. 여기서 실패하면 리스너는 아예 호출되지 않고, `ErrorHandler`도 호출되지 않습니다. 예외가 `poll()`을 뚫고 나와 컨테이너 스레드에서 터지기 때문입니다.

**둘째, 리스너 안쪽.** 객체는 정상적으로 만들어졌지만 처리 로직이 실패한 경우. 이때는 예외가 리스너 → 컨테이너 → `ErrorHandler`로 전달되고, 우리가 아는 재시도·DLT 경로를 탑니다.

이 구분이 중요한 이유는, 첫 번째 경우에 재시도 설정을 아무리 정교하게 넣어도 **한 번도 실행되지 않는다**는 점입니다. 블로킹 재시도도 논블로킹 재시도도, 치명 예외 분류도 모두 리스너 뒤에 있기 때문입니다.

```mermaid
flowchart TB
  P["poll()"] --> D{"바이트를 객체로 바꿨나?"}
  D -->|"실패"| E["리스너 호출 없음<br/>예외가 poll() 밖으로"]
  E --> F["재시도 설정 전부 우회"]
  D -->|"성공"| L["리스너 실행"]
  L --> T{"예외 분류"}
  T -->|"치명 예외 6종"| F2["Recoverer로 직행<br/>재시도 없음"]
  T -->|"일시적 장애"| S{"재시도 방식"}
  S -->|"Blocking"| B["같은 파티션 seek<br/>스레드가 기다림"]
  S -->|"Non-Blocking"| N["-retry 토픽으로 전달<br/>오프셋은 커밋"]
  B --> R{"재시도 남았나?"}
  N --> R
  R -->|"남음"| L
  R -->|"소진"| F2
  F2 --> DL["DLT 발행"]
```

## 2. Poison Pill — 역직렬화 실패는 ErrorHandler에 닿지 않는다

가장 흔한 실무 사고입니다. 누군가 토픽에 스키마가 다른 메시지를 하나 흘려보냅니다. 프로듀서 버그일 수도 있고, 다른 팀이 같은 토픽에 붙었을 수도 있고, Avro 스키마가 진화하는 중일 수도 있습니다.

일반 `JacksonJsonDeserializer`를 그대로 쓰면 이런 일이 벌어집니다.

1. `poll()`이 그 레코드를 꺼낸다.
2. 디시리얼라이저가 `SerializationException`을 던진다.
3. `KafkaConsumer`가 이것을 `RecordDeserializationException`으로 감싸 `poll()` 밖으로 던진다.
4. **오프셋은 전진하지 않는다.** 다음 `poll()`이 같은 레코드를 다시 꺼낸다.
5. 2번으로 돌아간다.

컨테이너는 죽지 않습니다. 로그만 반복해서 찍습니다. 이게 더 나쁩니다. 그 파티션은 그 오프셋에 영원히 머물고, 뒤에 쌓인 정상 메시지는 하나도 처리되지 않습니다. 컨슈머 랙 그래프는 우상향하고, 알림이 안 걸려 있으면 하루 뒤에 알게 됩니다.

### 2.1 ErrorHandlingDeserializer로 예외를 데이터로 바꾼다

해법은 디시리얼라이저를 한 겹 감싸는 것입니다. `ErrorHandlingDeserializer`는 위임 디시리얼라이저가 실패하면 **예외를 던지지 않고**, `null` 값을 담은 레코드와 함께 원인과 원본 바이트를 헤더에 넣어 정상 리턴합니다.

```yaml
spring:
  kafka:
    consumer:
      bootstrap-servers: localhost:9092
      key-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      value-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      properties:
        "[spring.deserializer.key.delegate.class]": org.apache.kafka.common.serialization.StringDeserializer
        "[spring.deserializer.value.delegate.class]": org.springframework.kafka.support.serializer.JacksonJsonDeserializer
        "[spring.json.value.default.type]": com.example.order.OrderEvent
        "[spring.json.trusted.packages]": com.example
```

이제 `poll()`은 성공합니다. 레코드 리스너라면 컨테이너가 그 레코드의 헤더를 보고 **리스너를 호출하지 않고** 바로 `ErrorHandler`로 넘깁니다. `ErrorHandler`는 `DeserializationException`을 치명 예외로 분류하므로 재시도 없이 Recoverer(=DLT)로 보냅니다. 같은 레코드를 붙잡고 있던 파티션도 다음 오프셋으로 넘어갑니다.

여기서 한 가지를 기억해야 합니다. **`null` 값이 리스너에 들어오는 경우가 있다**는 점입니다. 배치 리스너가 그렇습니다.

### 2.2 DLT에 원본 바이트를 보내려면 직렬화기를 갈라야 한다

`DeadLetterPublishingRecoverer`는 실패한 레코드를 거의 그대로 발행합니다. 디시리얼라이즈에 실패한 레코드라면 `value()`가 `byte[]`입니다. 그런데 DLT용 `KafkaTemplate`에 일반 JSON 직렬화기만 등록해 두면, 이 `byte[]`를 JSON으로 바꾸려다 깨지거나 `SerializationException`이 납니다.

그래서 DLT/retry 토픽을 발행하는 템플릿은 **타입별로 직렬화기를 고르는** 구조여야 합니다.

```java
@Bean
ProducerFactory<String, Object> dlqProducerFactory(KafkaProperties props) {
    return new DefaultKafkaProducerFactory<>(
            props.buildProducerProperties(),
            new StringSerializer(),
            new DelegatingByTypeSerializer(Map.of(
                    byte[].class, new ByteArraySerializer(),          // 역직렬화 실패 원본
                    OrderEvent.class, new JacksonJsonSerializer<>()    // 정상 객체
            ), true));
}

@Bean
KafkaTemplate<String, Object> dlqKafkaTemplate(ProducerFactory<String, Object> pf) {
    return new KafkaTemplate<>(pf);
}
```

`DelegatingByTypeSerializer`의 두 번째 인자(`true`)는 매칭되는 타입이 없을 때 `instanceof`로 판단하라는 뜻입니다. 정확한 클래스만 등록하면 하위 타입·프록시 객체에서 매칭이 빗나갑니다.

템플릿의 제네릭 값 타입은 반드시 `Object`여야 합니다. `KafkaTemplate<String, OrderEvent>`로 선언해 두면 `byte[]`를 넣을 자리가 없습니다. 그리고 DLT 레코드의 값은 `byte[]`이므로, DLT를 읽는 컨슈머는 `ByteArrayDeserializer`로 읽고 애플리케이션에서 판단해야 합니다. JSON으로 읽으려 들면 DLT 안에서 같은 역직렬화 실패를 다시 만듭니다.

### 2.3 YAML에서 점이 든 키는 대괄호로 감싼다

Spring Boot 설정에서 위임 클래스를 지정하는 키(`spring.deserializer.value.delegate.class`)는 **점이 들어 있습니다.** YAML에서 이대로 쓰면 Spring이 `spring` → `deserializer` → `value` … 로 중첩 맵을 만들려 하고, 마지막 `class`가 리스트 원소로 해석되면서 `Cannot bind property` 오류가 납니다.

```yaml
# 잘못된 예 — 중첩 키로 쪼개진다
spring.deserializer.value.delegate.class: org.springframework.kafka.support.serializer.JacksonJsonDeserializer

# 맞는 예
properties:
  "[spring.deserializer.value.delegate.class]": org.springframework.kafka.support.serializer.JacksonJsonDeserializer
```

프로퍼티 파일(`.properties`)에서는 대괄호가 필요 없습니다. 같은 값을 YAML과 properties에 번갈아 쓰다 보면 이 함정에 빠집니다. 이 키 하나가 바인딩되지 않으면 위임 클래스가 `null`이 되고, `ErrorHandlingDeserializer`는 위임 없이 모든 레코드를 실패로 처리합니다. 증상은 "모든 메시지가 DLT로 간다"입니다.

## 3. 블로킹 재시도 — 순서를 지키는 대신 파티션을 세운다

리스너 안에서 난 예외를 다루는 기본 도구는 `DefaultErrorHandler`입니다. 별도 설정이 없으면 `FixedBackOff(0L, 9)`로 동작합니다. **총 10회 시도, 간격 0ms**. 즉시 9번 더 때려 보고, 그래도 안 되면 Recoverer(기본값은 ERROR 로그)로 넘깁니다.

동작 방식은 이렇습니다. 컨테이너는 에러 핸들러를 부르기 전에 **실패 레코드 앞까지의 오프셋을 커밋**합니다. 에러 핸들러는 실패한 오프셋으로 seek하고, 같은 레코드(와 그 뒤 레코드)가 다음 `poll()`에서 다시 내려옵니다. 리스너 입장에서는 "같은 레코드가 다시 왔다"로 보입니다.

이 구조의 장점은 분명합니다. **파티션 안의 순서가 유지됩니다.** 3번 레코드가 재시도되는 동안 4·5번 레코드는 처리되지 않습니다. 같은 주문의 생성 → 결제 → 배송 이벤트가 한 파티션에 순서대로 들어 있다면, 이 성질이 없으면 안 됩니다.

대가는 지연입니다. 재시도하는 동안 그 컨슈머 스레드는 그 파티션(정확히는 그 컨테이너의 파티션들)을 붙잡고 있습니다. 다른 파티션까지 같은 스레드에 배정돼 있으면 그것들도 함께 멈춥니다. 그리고 실패한 레코드 하나가 뒤의 모든 메시지를 막습니다. **Head-of-Line Blocking**입니다.

### 3.1 백오프 총합이 max.poll.interval.ms를 넘으면 리밸런스가 온다

컨슈머는 `max.poll.interval.ms`(기본 300,000ms) 안에 `poll()`을 다시 호출해야 합니다. 블로킹 재시도는 그 사이에 `poll()`을 하지 않습니다. 기본값 `FixedBackOff(0L, 9)`는 간격이 0이라 문제가 없지만, 지수 백오프를 넣는 순간 계산이 달라집니다.

| 백오프 | 시도 | 최대 누적 대기 |
|---|---|---|
| `FixedBackOff(1000, 9)` | 10회 | 약 9초 |
| `ExponentialBackOff(1000, 2.0)` (maxInterval 기본 30초) | 10회 | 약 2분 30초 |
| `ExponentialBackOff(2000, 2.0)` (같은 상한) | 15회 | 약 5분 30초 → 리밸런스 |

5분을 넘기면 브로커는 이 컨슈머를 그룹에서 제거합니다. 제거 → 재할당 → 다시 같은 레코드에서 5분 → 다시 제거. 인스턴스가 여러 대면 재할당된 인스턴스가 같은 일을 반복하며, 로그에는 `Membership in group ... has been lost`와 `Rebalance`가 계속 찍힙니다. 재시도 중이던 오프셋은 커밋되지 않았으므로 유실되지는 않지만, 그동안 **그룹 전체의 처리량은 0에 가깝습니다.**

### 3.2 컨테이너를 pause하면 세션을 유지할 수 있다

`ContainerPausingBackOffHandler`는 백오프 동안 스레드를 재우는 대신 **컨테이너를 pause**하고, 백오프가 끝나면 resume합니다. pause 상태에서도 컨테이너는 빈 `poll()`을 계속 돌리므로 `max.poll.interval.ms`가 지켜집니다. 하트비트도 정상입니다.

```java
@Bean
DefaultErrorHandler errorHandler(KafkaTemplate<String, Object> dlqKafkaTemplate,
                                 ListenerContainerRegistry registry,
                                 TaskScheduler scheduler) {
    var handler = new DefaultErrorHandler(
            new DeadLetterPublishingRecoverer(dlqKafkaTemplate),
            new ExponentialBackOff(2000, 2.0));         // maxInterval 기본 30초
    handler.setBackOffHandler(new ContainerPausingBackOffHandler(
            new ListenerContainerPauseService(registry, scheduler)));
    return handler;
}
```

`TaskScheduler`는 pause를 풀어 줄 스케줄러입니다. Spring Boot에는 기본 `TaskScheduler`가 있지만, `@EnableScheduling` 없이 쓰려면 직접 빈으로 두는 편이 확실합니다.

여기서 놓치기 쉬운 함정이 하나 있습니다. **`DefaultErrorHandler`의 재시도 횟수는 오로지 `BackOff`가 정합니다.** 기본 `FixedBackOff(0L, 9)`가 10회인 이유가 그것이고, 대신 `ExponentialBackOff`를 넣으면 그 객체의 상한이 곧 재시도 상한이 됩니다. `ExponentialBackOff`는 최대 경과 시간(`maxElapsedTime`)을 정하지 않으면 사실상 무한히 재시도합니다(`FixedBackOff.UNLIMITED_ATTEMPTS`와 같은 상태). 지수 백오프를 쓰려면 최대 경과 시간을 함께 정하고, 횟수로 자르고 싶으면 `FixedBackOff(2000, 9)`처럼 명시하세요. 무한 재시도는 그 자체로 파티션 정지이고, 컨테이너를 멈추기 전까지 DLT에도 가지 않습니다.

주의할 점이 두 가지 있습니다.

- **정밀도는 `pollTimeout`에 좌우됩니다.** 컨테이너가 `poll()`에서 기다리는 시간(기본 5초)만큼 실제 백오프가 늘어날 수 있습니다. 초 단위 백오프를 정확히 맞추려는 설계라면 이 값을 함께 봐야 합니다.
- **pause는 파티션 단위가 아니라 컨테이너 단위입니다.** 같은 컨테이너의 다른 파티션도 멈춥니다. 파티션 하나만 세우고 싶으면 `ListenerContainerPauseService.pausePartition(...)`을 쓰는 별도 백오프 핸들러가 필요합니다.

그래도 백오프가 분 단위로 길어지거나, 한 파티션의 실패가 다른 메시지를 오래 막는 게 싫다면 답은 논블로킹 재시도입니다.

## 4. 논블로킹 재시도 — 순서를 포기하고 처리량을 얻는다

`@RetryableTopic`은 실패한 레코드를 **별도 토픽으로 넘기고** 메인 파티션의 오프셋을 커밋합니다. 메인 컨슈머는 곧바로 다음 레코드로 진행합니다.

```java
@RetryableTopic(
        attempts = "4",
        backOff = @BackOff(delay = 1000, multiplier = 2.0, maxDelay = 10_000),
        dltTopicSuffix = "-dlt")
@KafkaListener(topics = "order-events", groupId = "order-consumer")
public void onOrderEvent(OrderEvent event) {
    inventoryService.reserve(event);
}

@DltHandler
public void onDeadLetter(OrderEvent event,
                         @Header(KafkaHeaders.DLT_EXCEPTION_CAUSE_FQCN) String cause,
                         @Header(KafkaHeaders.DLT_ORIGINAL_OFFSET) long originalOffset) {
    deadLetterRepository.save(event, cause, originalOffset);
}
```

이동 경로는 단순하지 않습니다. 프레임워크가 리스너 대신 실패를 받아 다음 목적지 토픽으로 발행하고, 그 토픽의 컨슈머가 **헤더에 적힌 시각까지 파티션을 pause**했다가 resume합니다.

```mermaid
sequenceDiagram
    participant M as 메인 컨슈머
    participant T as order-events-retry-1000
    participant D as order-events-dlt
    M->>T: 처리 실패 → attempts=1, backoff-timestamp=now+1s
    Note over M: 실패 레코드 오프셋 커밋 (다음 레코드로 진행)
    T->>T: due 시각까지 파티션 pause
    T->>T: resume 후 재처리 (attempt 1)
    T->>T: 다시 실패 → attempts=2, now+2s
    T->>T: resume 후 재처리 (attempt 2)
    T->>D: attempts 소진 → DLT 발행
    Note over D: DltHandler 또는 기본 로깅 컨슈머
```

지연은 헤더 `retry_topic-backoff-timestamp`로 전달됩니다. 재시도 컨슈머는 그 시각이 되기 전까지 해당 파티션을 읽지 않으므로, 스레드가 자는 게 아니라 **메시지가 토픽에서 기다리는** 구조입니다. 그래서 백오프가 10분이어도 `max.poll.interval.ms`와 무관하고, 다른 레코드는 계속 흐릅니다.

### 4.1 기본값은 생각보다 짧다

`@RetryableTopic`의 기본값은 `attempts = "3"`, `backOff = @BackOff` (고정 1000ms)입니다. **최초 1회 + 재시도 2회**이고, 총 대기는 2초입니다. 순간적인 타임아웃을 흡수하기에는 부족한 경우가 많습니다. 명시적으로 늘려 잡으세요.

토픽 이름도 버전에 따라 다릅니다. Spring for Apache Kafka **4.1부터** 같은 간격의 재시도는 **하나의 토픽을 재사용**하는 것이 기본입니다(`sameIntervalTopicReuseStrategy = SINGLE_TOPIC`). 그래서 기본 설정으로 만들면 `order-events-retry`, `order-events-dlt` 두 개만 생깁니다.

지수 백오프를 쓰면 간격마다 토픽이 갈립니다(`-retry-1000`, `-retry-2000`, `-retry-4000` …). 각 간격마다 토픽을 따로 만들고 싶으면 `sameIntervalTopicReuseStrategy = MULTIPLE_TOPICS`를 지정합니다. 어느 쪽이든 기본 발행은 **원본과 같은 파티션 번호**로 가므로, retry·dlt 토픽의 파티션 수를 원본과 맞춰 두는 편이 좋습니다(적으면 경고와 함께 프로듀서가 파티션을 고릅니다).

### 4.2 논블로킹이 깨는 것들

- **순서.** 파티션 0의 3번이 재시도 토픽으로 빠지는 사이, 4·5번은 메인 토픽에서 먼저 처리됩니다. 재시도가 성공하면 3번은 5번보다 늦게 반영됩니다. 같은 키의 이벤트 순서가 중요하면 이 방식을 쓸 수 없습니다. (같은 파티션에 순서대로 들어오는데도 순서가 깨집니다. 이게 블로킹과 논블로킹의 근본적인 차이입니다.)
- **배치 리스너.** `@RetryableTopic`은 배치 리스너와 함께 쓸 수 없습니다. 배치에서 DLT가 필요하면 `DefaultErrorHandler` + `DeadLetterPublishingRecoverer` 조합에 `BatchListenerFailedException`을 던집니다.
- **컨테이너 트랜잭션.** `@RetryableTopic`은 컨테이너 트랜잭션과 결합할 수 없습니다.
- **그룹 ID.** `groupId`를 명시하지 않으면 재시도 토픽 컨슈머들이 같은 그룹에 묶여, 재시도 토픽의 리밸런스가 메인 토픽까지 흔듭니다. `groupId`를 반드시 주고, 재시도 토픽 컨슈머는 `<groupId>-retry-1000` 같은 별도 그룹이 되게 두세요.
- **템플릿.** `kafkaTemplate`을 지정하지 않으면 `defaultRetryTopicKafkaTemplate` 빈을 이름으로 찾습니다. 없으면 애플리케이션이 뜨지 않습니다. 앞서 본 `DelegatingByTypeSerializer` 구성이 여기에도 필요합니다.

## 5. 둘 중 무엇을 고를까

| | Blocking (`DefaultErrorHandler`) | Non-Blocking (`@RetryableTopic`) |
|---|---|---|
| 재시도가 일어나는 곳 | 같은 파티션, 같은 컨슈머 | 별도 토픽(`-retry`) |
| 파티션 내 순서 | **유지** | 깨짐 |
| 실패 동안 다른 레코드 | 같은 컨테이너 파티션은 대기 | 계속 처리 |
| 오프셋 | 실패 레코드 앞까지 커밋 | 실패 레코드도 즉시 커밋 |
| 긴 지연(분 이상) | `max.poll.interval.ms` 제약 | 제약 없음 |
| 지연 정밀도 | `pollTimeout` 영향 | `pollTimeout` 영향 |
| 배치 리스너 | 지원 | 미지원 |
| 트랜잭션 | `DefaultAfterRollbackProcessor` | 미지원 |
| DLT | Recoverer로 발행 | `-dlt` 토픽 + `@DltHandler` |
| 설정 부담 | 에러 핸들러 빈 하나 | 어노테이션 + 토픽 자동 생성 |

선택 기준은 간단합니다.

- **순서가 계약이면 블로킹.** 최대 백오프를 `max.poll.interval.ms` 안에 두고, 길어질 것 같으면 `ContainerPausingBackOffHandler`를 붙입니다. 백오프 상한을 30초~1분으로 두면 대부분 해결됩니다.
- **순서가 계약이 아니고 실패가 잦으면 논블로킹.** 결제 알림, 검색 색인 갱신, 외부 API 연동처럼 "늦게라도 한 번" 이면 되는 일이 여기 해당합니다.
- **둘 다 필요하면 토픽을 나눕니다.** 순서가 중요한 이벤트와 그렇지 않은 이벤트를 같은 토픽에 섞으면 어느 쪽도 제대로 못 합니다.

## 6. 설정해도 조용히 지나가는 것들

### 6.1 치명 예외 6종은 재시도하지 않는다

`DefaultErrorHandler`는 아래 예외를 **재시도 불가(fatal)** 로 분류하고, 첫 실패에 바로 Recoverer로 보냅니다.

`DeserializationException`, `MessageConversionException`, `ConversionException`, `MethodArgumentResolutionException`, `NoSuchMethodException`, `ClassCastException`

재시도해도 결과가 달라지지 않는 예외들이라 합리적입니다. 다만 `ClassCastException`이 여기 들어 있다는 점은 자주 잊힙니다. 리스너 파라미터 타입을 잘못 잡아 생긴 `ClassCastException`은 재시도 없이 곧장 DLT로 갑니다. DLT를 뒤져 보니 원인이 배포된 코드의 타입 불일치인 경우가 여기입니다.

반대로 내 도메인의 "영구 실패"를 재시도에서 빼고 싶으면 직접 등록합니다.

```java
handler.addNotRetryableExceptions(OrderAlreadyCancelledException.class);
```

### 6.2 Error를 상속한 예외는 에러 핸들러를 통째로 우회한다

`DefaultErrorHandler`는 `RuntimeException` 계열만 처리합니다. `Error`를 상속한 예외(직접 만든 `AssertionError` 계열 포함)는 에러 핸들러에 닿지 않고 **컨슈머를 즉시 종료**시킵니다. 커넥션을 닫고, 재시도도 복구도 없습니다.

더 나쁜 건 이 상태가 "애플리케이션은 살아 있는데 그 컨슈머만 죽은" 모양이라는 점입니다. 헬스 체크는 통과하고, 랙만 조용히 늘어납니다. 예외 클래스를 만들 때 `extends Error`가 아니라 `extends RuntimeException`인지 확인하세요.

### 6.3 DLT 파티션 수가 원본보다 적을 때

`DeadLetterPublishingRecoverer`의 기본 목적지는 `<원본토픽>-dlt`, **원본과 같은 파티션 번호**입니다. DLT 파티션이 3개인데 원본이 12개면 9개 파티션은 존재하지 않습니다.

Spring for Apache Kafka 2.7부터는 발행 전에 그 파티션이 있는지 확인하고, 없으면 **WARN을 남기고 프로듀서가 파티션을 고르게** 합니다(`verifyPartition`, 기본 켜짐). 그래서 요즘은 실패하지 않습니다. 다만 이 검사에는 DLT 토픽 메타데이터를 읽을 권한이 필요하고, `verifyPartition=false`로 끄면 그때는 실제로 발행에 실패합니다. 그리고 DLT의 기본 접미사는 3.3에서 `.DLT` → `-dlt`로 바뀌었습니다. 3.2 이하에서 올라오는 애플리케이션은 설정을 손대지 않아도 **다른 토픽으로 쓰기 시작**합니다. 대신 DLT 안에서 원본 파티션과의 대응이 흐트러지고, 경고 로그가 레코드마다 찍힙니다. 원본 파티션과 1:1로 대응시키고 싶으면 DLT도 같은 파티션 수로 만들고, 굳이 번호를 맞출 필요가 없으면 리졸버를 직접 지정합니다.

```java
new DeadLetterPublishingRecoverer(template,
        (record, ex) -> new TopicPartition(record.topic() + "-dlt", -1));   // -1 = 프로듀서가 선택
```

논블로킹 재시도의 retry 토픽도 같은 문제를 갖습니다. 이쪽은 `DeadLetterPublishingRecovererFactory.setPartitionResolver((cr, nextTopic) -> null)`로 해결합니다.

### 6.4 배치 리스너에서는 아무것도 자동이 아니다

배치 리스너는 레코드 하나가 실패해도 배치 전체가 한 번에 리스너로 들어옵니다. 그래서 프레임워크가 "몇 번째가 실패했는지"를 알 방법이 없습니다. 직접 알려야 합니다.

```java
@KafkaListener(id = "batch-deser", topics = "orders", containerFactory = "batchFactory")
public void listen(List<ConsumerRecord<String, OrderEvent>> records) {
    for (int i = 0; i < records.size(); i++) {
        var record = records.get(i);
        if (record.value() == null) {                 // ErrorHandlingDeserializer가 남긴 흔적
            throw new BatchListenerFailedException("Deserialization", record);
        }
        try {
            process(record.value());
        } catch (Exception e) {
            throw new BatchListenerFailedException("Processing", e, i);
        }
    }
}
```

`BatchListenerFailedException`을 던지면 컨테이너는 **그 인덱스 앞까지 커밋**하고, 실패 레코드부터 재시도합니다. 재시도가 소진되면 **실패한 레코드 하나만** DLT로 보내고 나머지는 계속 처리합니다. 예외를 그냥 던지면 배치 전체가 재시도 대상이 됩니다.

`null` 체크를 빠뜨리면 어떻게 될까요. `value()`가 `null`인 레코드가 그대로 `process(null)`로 들어가 `NullPointerException`이 나고, 원인은 `DeserializationException`이 아니라 NPE로 기록됩니다. DLT를 조사할 때 진짜 원인을 놓치게 됩니다.

## 7. Spring for Apache Kafka 4.x에서 바뀐 것

버전별로 정리합니다. 각 버전의 GA 날짜와 Kafka 클라이언트 버전을 함께 적습니다.

### 7.1 4.0 — Spring Retry가 사라졌다 (2025-11-18, kafka-clients 4.1.1)

가장 큰 변화는 의존성입니다. **Spring Retry에 대한 의존이 제거**되고, Spring Framework 7의 코어 `BackOff`(`org.springframework.util.backoff`)로 통합됐습니다. 이건 소스 호환성이 깨지는 변경입니다.

```java
// 3.x
@RetryableTopic(attempts = "5", backoff = @Backoff(delay = 2000, multiplier = 2))
// 4.x
@RetryableTopic(attempts = "5", backOff = @BackOff(delay = 2000, multiplier = 2))
```

- 어노테이션 이름이 `@Backoff` → `@BackOff`로 바뀌고, `@RetryableTopic`의 속성도 `backoff` → `backOff`가 됐습니다. 대소문자 하나입니다.
- 문자열 속성이 `Duration` 포맷(`"2s"`, `"500ms"`)을 받고, SpEL·프로퍼티 플레이스홀더를 지원합니다(`delayString = "${order.retry.delay}"`).
- `RetryTopicConfigurationBuilder.uniformRandomBackoff()`는 deprecated가 되고 jitter로 대체됐습니다.
- `BinaryExceptionClassifier` → `ExceptionMatcher`.
- `RetryingDeserializer`의 `RecoveryCallback`이 `RetryException`(예외 + 시도 횟수)을 받습니다.
- Jackson 3(`tools.jackson`) 지원이 들어왔습니다. `JsonSerializer`/`JsonDeserializer`는 `JacksonJsonSerializer`/`JacksonJsonDeserializer`로 대체되고, Jackson 2 계열은 deprecated입니다.

`spring-kafka`가 `spring-retry`를 끌고 오지 않으므로, 애플리케이션이 `RetryTemplate`을 직접 쓰고 있었다면 이제 그것도 Framework 7 API로 옮겨야 합니다.

### 7.2 4.1 — 같은 간격은 토픽 하나 (2026-06-09, kafka-clients 4.2.1)

`@RetryableTopic`은 3.2부터 이미 `SINGLE_TOPIC`이 기본이었지만, `RetryTopicConfigurationBuilder`(프로그래밍 방식)는 `MULTIPLE_TOPICS`였습니다. 4.1부터 양쪽 기본값이 `SINGLE_TOPIC`으로 통일됐습니다.

운영에서는 이게 **토픽 이름 변경**으로 보입니다. 빌더로 고정 간격 2초, 5회 시도를 구성했다면 3.x에서는 `-retry-0`, `-retry-1` … (고정 간격에서는 지연값 대신 인덱스가 붙습니다)이었을 것이, 4.1부터는 `-retry` 하나가 됩니다. 업그레이드할 때는 기존 retry 토픽에 남은 메시지를 다 비운 뒤에 올려야 합니다. 안 그러면 새 코드가 옛 토픽을 구독하지 않아 그 안의 메시지가 조용히 방치됩니다.

이 릴리스에는 비동기(suspend) 리스너의 재시도 버그 수정도 들어 있습니다. 4.1.0-M2/RC1에서 `suspend @KafkaListener` + `DefaultErrorHandler` 조합이 재시도를 소진한 뒤에도 같은 레코드를 **무한히 재전달**하고, `DeadLetterPublishingRecoverer`가 붙어 있으면 매 사이클마다 DLT 사본을 찍어 냈습니다(spring-kafka #4465). 4.1.0 GA에 수정이 들어갔습니다.

### 7.3 4.2 — 복구 실패를 멈추는 손잡이 (2026-11-19, kafka-clients 4.4.0)

실무에서 가장 반가운 추가는 `DefaultErrorHandler`의 `maxRecoveryFailures`입니다. Recoverer가 계속 실패할 때(예: DLT 토픽이 없거나 권한이 없을 때) 레코드를 무한히 재전달하지 않고, n번째 실패에서 ERROR 로그를 남기고 지나갑니다. 기본값은 "제한 없음"이라, 필요하면 직접 켜야 합니다.

```java
handler.setMaxRecoveryFailures(3);
```

그 밖에 배치 리스너의 복구에도 DLT 파티션 존재 검사가 적용되고, `awaitAsyncResultsOnStop`으로 종료 시 진행 중인 비동기 리스너 결과를 기다렸다가 오프셋을 커밋할 수 있게 됐습니다.

보안 패치도 이 영역을 건드립니다. 4.1.1·4.0.7에서 **`DeadLetterPublishingRecovererFactory`의 헤더 검증 누락으로 poison pill 루프를 유발할 수 있는 문제**(CVE-2026-59317), 4.1.0에서 **위조된 `retry_topic-attempts` 헤더로 재시도 라우팅과 백오프를 조작할 수 있는 문제**(CVE-2026-41727)가 고쳐졌습니다. DLT/retry 토픽을 외부에서 메시지를 넣을 수 있는 경로에 두고 있다면 이 버전들은 최소 기준입니다.

## 8. KIP-848 — 클러스터를 올려도 켜지지 않는다

Kafka 4.0(2025-03-18 GA)에서 KIP-848, 새 컨슈머 리밸런스 프로토콜이 GA가 됐습니다. JoinGroup/SyncGroup의 stop-the-world 리밸런스 대신, 브로커 코디네이터가 목표 할당을 계산하고 각 멤버가 하트비트로 조금씩 따라가는 방식입니다.

여기서 가장 흔한 오해가 있습니다. **브로커를 4.0으로 올렸다고 그룹이 옮겨 가지 않습니다.**

- 브로커 쪽 기본값은 바뀌었습니다. `group.coordinator.rebalance.protocols`가 `[classic]` → `[classic, consumer]`가 되어, 새 프로토콜을 받아들일 준비가 된 상태입니다.
- 클라이언트 쪽 기본값은 그대로입니다. `ConsumerConfig.DEFAULT_GROUP_PROTOCOL`은 여전히 `classic`입니다. 애플리케이션이 명시하지 않으면 그룹은 2019년과 똑같이 JoinGroup/SyncGroup을 합니다.

켜는 방법은 한 줄입니다.

```yaml
spring:
  kafka:
    consumer:
      properties:
        "[group.protocol]": consumer
```

켠 뒤에 달라지는 것들을 알아야 합니다.

- **클라이언트 설정 세 개가 무시됩니다.** `heartbeat.interval.ms`, `session.timeout.ms`, `partition.assignment.strategy`는 새 프로토콜에서 지원되지 않습니다. 하트비트·세션은 브로커가 정하고(`group.consumer.heartbeat.interval.ms` 기본 5000ms, `group.consumer.session.timeout.ms` 기본 45000ms), 할당은 브로커의 `group.consumer.assignors`(기본 `uniform,range`)가 합니다.
- **커스텀 할당자는 동작하지 않습니다.** `spring.kafka.consumer.partition-assignment-strategy`를 지정해 두었다면 무시되고 경고가 남습니다. 할당자를 바꾸려면 `group.remote.assignor`로 브로커 쪽 할당자를 고르거나, `group.protocol=classic`으로 남아야 합니다.
- **`onPartitionsAssigned`가 여러 번 불립니다.** 증분 리밸런싱이라 작은 파티션 집합으로 여러 번 호출될 수 있습니다. "리밸런스는 한 번"이라고 가정한 초기화 코드(예: 캐시 전체 리셋)가 있으면 여기서 깨집니다.
- **지원하지 않는 브로커에 켜면 즉시 실패합니다.** `UnsupportedVersionException`과 함께 "이 클러스터는 새 CONSUMER 그룹 프로토콜을 지원하지 않는다, `group.protocol=classic`으로 되돌리라"는 메시지가 나옵니다. 브로커를 먼저 올리고, 애플리케이션을 나중에 올리세요.

재시도 설계와 겹치는 지점이 하나 있습니다. **KIP-848에서도 파티션을 오래 붙잡은 멤버는 펜싱됩니다.** 리밸런스 중 자기 파티션을 넘겨주지 못한 멤버는 `rebalance.timeout.ms`(= `max.poll.interval.ms`)가 지나면 `failed to transition from epoch N`으로 밀려납니다. 즉 3장의 백오프 예산 문제는 프로토콜을 바꿔도 사라지지 않습니다. 오히려 리밸런스가 잦지 않아 증상이 늦게 드러날 뿐입니다.

```mermaid
flowchart TB
  Q["Kafka 4.x 클러스터로 업그레이드"] --> B["브로커 기본<br/>group.coordinator.rebalance.protocols = classic, consumer"]
  B --> C{"애플리케이션이<br/>group.protocol을 지정했나?"}
  C -->|"아니오 (기본 classic)"| K["JoinGroup / SyncGroup<br/>그대로 동작"]
  C -->|"consumer"| N["브로커 주도 증분 할당<br/>session·heartbeat·assignor는 브로커 설정"]
  N --> L{"파티션을 제때 넘겼나?"}
  L -->|"아니오"| F["rebalance.timeout.ms 후 펜싱<br/>failed to transition from epoch"]
  L -->|"예"| OK["다른 파티션은 영향 없음"]
  K --> OLD["정지 리밸런스<br/>그룹 전체 일시 정지"]
```

## 9. 운영 — DLT는 쓰레기통이 아니라 작업 큐다

DLT를 만들고 아무것도 하지 않으면, 6개월 뒤에는 아무도 열어 보지 않는 토픽이 됩니다. 처음부터 **읽고 다시 넣는 경로**를 함께 만들어야 합니다.

### 9.1 DLT 헤더가 알려 주는 것

Spring이 DLT 레코드에 붙이는 헤더는 다음과 같습니다.

| 헤더 | 내용 |
|---|---|
| `kafka_dlt-original-topic` | 원본 토픽 |
| `kafka_dlt-original-partition` / `-offset` | 원본 위치 |
| `kafka_dlt-original-timestamp` / `-timestamp-type` | 원본 시각 |
| `kafka_dlt-original-consumer-group` | 실패한 그룹 |
| `kafka_dlt-exception-fqcn` / `-cause-fqcn` | 예외 클래스(보통 `ListenerExecutionFailedException`과 그 원인) |
| `kafka_dlt-exception-message` | 예외 메시지 |
| `kafka_dlt-exception-stacktrace` | 전체 스택 트레이스 |

여기에 **시도 횟수는 없습니다.** 기대하기 쉬운데 없습니다. 블로킹 재시도의 횟수는 `kafka_deliveryAttempt`(컨테이너 `deliveryAttemptHeader`를 켰을 때), 논블로킹 재시도의 횟수는 `retry_topic-attempts`에 각각 따로 있습니다. DLT에 그 값을 남기고 싶으면 헤더 함수로 직접 붙여야 합니다.

스택 트레이스 헤더는 수 KB입니다. 같은 레코드가 여러 번 실패하면 헤더가 계속 커집니다. `stripPreviousExceptionHeaders`(기본 true)가 이전 예외 헤더를 지우고, `appendOriginalHeaders`가 원본 정보를 누적합니다. 토픽의 `max.message.bytes`와 프로듀서의 `max.request.size`를 함께 봐야 하는 이유입니다.

### 9.2 다시 넣을 때의 규칙

```mermaid
flowchart TB
  A["DLT 레코드"] --> B["원인 분류<br/>cause-fqcn + 메시지"]
  B --> C{"고칠 수 있나?"}
  C -->|"코드 버그"| D["수정 배포 후 재주입"]
  C -->|"데이터 오류"| E["업무 담당자가 원본 데이터 교정"]
  C -->|"외부 시스템 장애"| F["외부 복구 확인 후 재주입"]
  D --> G["Replay 도구<br/>원본 토픽으로 발행"]
  E --> G
  F --> G
  G --> H["멱등성 키로 중복 흡수"]
  H --> I["처리 결과 기록 후 DLT 오프셋 커밋"]
```

재처리에서 지켜야 할 것들입니다.

- **원본 토픽으로 되돌려 넣습니다.** DLT에서 직접 처리하지 마세요. 원본 토픽에 넣어야 정상 경로·순서·모니터링을 그대로 다시 탑니다.
- **키를 보존합니다.** 키가 같아야 원본과 같은 파티션으로 갑니다. DLT에서 키를 잃으면 순서도 잃습니다.
- **멱등성을 전제로 합니다.** 실패한 레코드가 사실은 **부분 성공**했을 수 있습니다(DB 커밋은 됐는데 응답만 실패). 재처리는 적어도 한 번 다시 실행된다고 보고, 업무 키나 [멱등성 키](/posts/idempotency-key-design/)로 중복을 흡수해야 합니다.
- **무한 루프를 막습니다.** DLT 레코드가 실패해서 다시 DLT로 가면 그게 순환입니다. DLT 컨슈머의 실패는 DLT로 보내지 말고 별도 보관(오브젝트 스토리지, 별도 토픽)으로 보내고, 원본 재주입 횟수를 헤더에 남겨 상한을 둡니다.
- **재주입도 감사 대상입니다.** 누가 언제 어떤 레코드를 다시 넣었는지 남기지 않으면, 두 달 뒤 같은 레코드가 두 번 처리된 이유를 아무도 설명하지 못합니다.

### 9.3 지표로 만들어야 하는 것

재시도는 **로그가 아니라 숫자로** 봐야 합니다.

- **재시도 횟수 분포.** 재시도가 1회에서 끝나는 비율이 대부분이어야 정상입니다. 9회에 몰려 있으면 그건 일시적 장애가 아니라 구조적 문제입니다.
- **DLT 유입 건수와 원인별 비율.** `cause-fqcn` 기준으로 묶으면 대부분이 한두 클래스에 몰립니다. 그게 다음에 고칠 버그입니다.
- **재시도 소요 시간과 컨슈머 랙의 상관.** 백오프가 길어질 때 랙이 함께 치솟으면 블로킹 재시도가 파티션을 세우고 있는 것입니다.
- **리밸런스 빈도.** `Membership in group ... has been lost`가 주기적으로 보이면 3.1절의 예산을 다시 계산해야 합니다.

## 10. 정리 — 순서대로 결정하기

1. **디시리얼라이저를 먼저 감쌉니다.** `ErrorHandlingDeserializer` 없이는 어떤 재시도 설정도 poison pill 앞에서 무력합니다. DLT 템플릿에는 `DelegatingByTypeSerializer`를 붙입니다.
2. **순서가 계약인지 정합니다.** 계약이면 블로킹, 아니면 논블로킹입니다. 이 하나로 나머지 설계가 갈립니다.
3. **블로킹이면 백오프 총합을 `max.poll.interval.ms` 안으로** 넣고, 길어지면 `ContainerPausingBackOffHandler`를 붙입니다. 백오프 상한을 두지 않는 지수 백오프는 그 자체로 리밸런스 유발 장치입니다.
4. **논블로킹이면 기본값을 의심합니다.** `attempts = 3`은 대부분 부족하고, 4.1부터 토픽 이름이 달라집니다. `groupId`와 템플릿 이름을 명시합니다.
5. **DLT를 읽는 코드를 같은 스프린트에 만듭니다.** 헤더 보존, 원본 재주입, 멱등성, 재주입 이력까지. DLT는 실패의 저장소가 아니라 **아직 처리하지 못한 작업 목록**입니다.
6. **클러스터 버전과 클라이언트 설정을 따로 봅니다.** Kafka 4.x로 올렸다는 사실은 KIP-848을 켰다는 뜻이 아닙니다. 그리고 프로토콜을 바꿔도 `max.poll.interval.ms` 예산은 그대로 적용됩니다.

재시도 설계에서 가장 어려운 건 횟수와 간격을 정하는 일이 아닙니다. **"이 실패는 다시 하면 되는 실패인가"를 코드로 구분하는 일**입니다. 그 구분이 없으면 재시도는 장애를 늦추고 로그를 늘릴 뿐입니다. 반대로 구분이 서 있으면, 재시도 횟수는 조정 가능한 숫자에 불과합니다.
