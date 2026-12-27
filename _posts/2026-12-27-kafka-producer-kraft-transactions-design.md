---
layout: post
title: "Kafka Producer·KRaft·트랜잭션 실무 설계 — acks=all, 멱등성, KIP-890 EOS와 Spring Kafka 4.2까지"
summary: "Kafka 4.4 Producer의 acks=all·멱등성·배치·압축 기본값부터 ISR 내구성 조건, KRaft 4.x 변경점, KIP-890 트랜잭션과 Spring Kafka 4.2까지 정리합니다."
image: /img/og/kafka-producer-kraft-transactions-design.png
image_alt: "Kafka Producer·KRaft·트랜잭션 실무 설계 — acks=all, 멱등성, KIP-890 EOS와 Spring Kafka 4.2까지"
category: 개발
lang: ko
ref: kafka-producer-kraft-transactions-design
---

<dl class="facts">
  <div><dt>Kafka</dt><dd>4.4.0</dd></div>
  <div><dt>Spring Kafka</dt><dd>4.2.1</dd></div>
  <div><dt>트랜잭션</dt><dd class="long">KIP-890</dd></div>
  <div><dt>기본 acks</dt><dd class="long">acks=all</dd></div>
</dl>

`kafkaTemplate.send()` 한 줄 뒤에는 파티셔너, 배치 버퍼, Sender 스레드, 리더와 ISR 팔로워, 그리고 트랜잭션 코디네이터가 줄지어 있습니다. Kafka 4.x로 오면서 이 줄의 기본값이 몇 군데 바뀌었습니다. Java 클라이언트는 3.0부터 `acks=all`과 `enable.idempotence=true`가 기본이고, 4.0에서는 `linger.ms` 기본값이 0에서 5ms로 올라갔으며(KIP-1030), 트랜잭션 프로토콜도 KIP-890 서버 측 방어가 기본으로 켜졌습니다. ZooKeeper 모드는 4.0에서 제거되어 4.4는 KRaft만 지원합니다.

기본값이 좋아졌다고 해서 "그냥 쓰면 exactly-once"가 되는 것은 아닙니다. `min.insync.replicas`는 여전히 1이 기본이라 `acks=all`만 걸면 리더 한 대만 살아 있어도 성공을 돌려주고, 멱등성 프로듀서는 프로듀서 세션 하나와 파티션 하나의 중복만 막을 뿐 애플리케이션 재시도나 DB 쓰기까지 책임지지 않습니다. 이 글의 기준 버전은 **Apache Kafka 4.4.0**(2026-10-22, 25 KIPs·963 commits), **4.3.2**(2026-10-23), **Spring for Apache Kafka 4.2.1**(2026-12-17 태그, 12-24 Maven Central 공지, `kafka-clients` 4.4.0·Spring Framework 7.1), **Spring Boot 4.2.1**입니다.

1장에서 프로듀서 전송 경로와 4.4.0 기본값을, 2장에서 `acks=all`·`min.insync.replicas`·ISR이 만드는 내구성 조건을, 3장에서 배치·압축·파티셔닝의 교환을, 4장에서 KRaft 4.x 운영 변경점을, 5장에서 KIP-890 트랜잭션과 Spring Kafka 4.2 설정을, 6장에서 지표·장애 대응·체크리스트 12항목을 다룹니다. 컨슈머 쪽 재시도는 [Kafka 컨슈머 재시도와 DLQ 실무 설계](/posts/kafka-consumer-retry-dlq-design/), 스키마 호환성은 [Kafka Schema Registry와 이벤트 스키마 진화](/posts/kafka-schema-registry-evolution-design/), DB와의 원자성은 [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/)과 [CDC·Debezium 프로덕션 설계](/posts/cdc-debezium-postgresql-production-design/), 재시도 설계는 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/), 큐 자체의 선택은 [메시지 큐 실무 선택과 설계](/posts/message-queue-kafka-rabbitmq-sqs-design/)에 이어 두었습니다.

## 1. 프로듀서 전송 경로와 기본값 — 무엇이 기본으로 보장되고 무엇이 아닌가

### 1.1 `send()`에서 응답까지

프로듀서는 `send()`가 돌려주는 `Future<RecordMetadata>`가 완료되기까지 꽤 긴 경로를 지납니다. 호출 스레드는 직렬화와 파티션 선택까지만 하고, 실제 전송은 별도 Sender 스레드가 배치 단위로 합니다.

```mermaid
flowchart TB
  APP["send()<br/>KafkaTemplate · KafkaProducer"] --> SER["직렬화<br/>key · value Serializer"]
  SER --> PART["파티션 결정<br/>키가 있으면 해시<br/>없으면 sticky 배치"]
  PART --> ACC["RecordAccumulator<br/>파티션별 배치 버퍼 · buffer.memory 32MiB"]
  ACC -->|"batch.size 도달<br/>또는 linger.ms 5ms"| SND["Sender 스레드<br/>파티션별 ProduceRequest"]
  SND --> LDR["리더 브로커<br/>로그 append"]
  LDR --> ISR["ISR 팔로워 복제<br/>replica.lag.time.max.ms 30초"]
  ISR -->|"acks=all"| CB["응답 · RecordMetadata<br/>오프셋 반환 · 콜백"]
  LDR -->|"acks=0 · acks=1"| CB
```

세 단계가 각각 다른 타임아웃과 기본값을 가집니다. 호출 스레드는 메타데이터를 기다리거나 버퍼가 빌 때까지 `max.block.ms`(60초)만큼 막히고, Sender 스레드는 각 요청에 `request.timeout.ms`(30초)를 두고, `send()` 호출부터 성공·실패 보고까지의 전체 상한은 `delivery.timeout.ms`(120초)입니다. 문서는 `delivery.timeout.ms`가 `request.timeout.ms`와 `linger.ms`의 합보다 크거나 같아야 한다고 명시합니다. 120초, 30초, 5ms 조합은 여유가 있지만 `request.timeout.ms`를 60초로 올리거나 `linger.ms`를 크게 잡으면 이 부등식부터 확인해야 합니다.

### 1.2 Java 클라이언트 4.4.0 기본값

| 설정 | 기본값 | 의미와 주의점 |
|---|---|---|
| `acks` | `all` | 리더가 ISR 전체의 확인을 기다립니다. 3.0부터 기본 |
| `enable.idempotence` | `true` | PID·시퀀스 번호로 재시도 중복을 막습니다. 3.0부터 기본 |
| `max.in.flight.requests.per.connection` | `5` | 브로커가 프로듀서당 최대 5개 배치를 기억하므로 5를 넘기면 순서 보장이 깨질 수 있습니다 |
| `retries` | `2147483647` | 사실상 무한. 문서는 `delivery.timeout.ms`로 재시도 상한을 관리하라고 권합니다 |
| `delivery.timeout.ms` | `120000` (2분) | `send()` 이후 성공·실패 보고까지의 전체 상한 |
| `request.timeout.ms` | `30000` (30초) | 요청 하나의 응답 대기 시간 |
| `max.block.ms` | `60000` (1분) | `send()`·`partitionsFor()`·트랜잭션 메서드가 막히는 한도 |
| `linger.ms` | `5` | 4.0(KIP-1030)에서 0에서 5로 변경 |
| `batch.size` | `16384` | 파티션별 배치 상한(바이트) |
| `buffer.memory` | `33554432` (32MiB) | 전체 배치 버퍼. 부족하면 `max.block.ms`까지 막힙니다 |
| `compression.type` | `none` | 브로커·토픽 쪽 기본은 `producer`(프로듀서 코덱 유지) |
| `max.request.size` | `1048576` (1MiB) | 요청 하나의 상한. 토픽 `max.message.bytes`(기본 1048588)와 함께 봅니다 |
| `partitioner.adaptive.partitioning.enable` | `true` | 느린 파티션을 피해 배치를 보냅니다. 균등 분배가 필요하면 `false` |
| `metadata.max.age.ms` / `metadata.max.idle.ms` | `300000` (5분) | 메타데이터 갱신·유휴 토픽 메타데이터 만료 |
| `retry.backoff.ms` / `retry.backoff.max.ms` | `100` / `1000` | 재시도 백오프 시작값과 상한(±20% 지터) |
| `connections.max.idle.ms` | `540000` (9분) | 유휴 연결 정리 |
| `transactional.id` | `null` | 지정하면 멱등성이 암묵 활성화됩니다. 기본 트랜잭션은 브로커 3대 이상 필요 |

### 1.3 기본값이 바뀐 지점과 클라이언트 차이

최근 몇 년 사이 기본값이 바뀐 곳을 정리해 두면 기존 코드를 읽을 때 덜 헷갈립니다.

- **`enable.idempotence=true`·`acks=all`**: Kafka 3.0부터 Java 클라이언트 기본값입니다. 2.x에서 올라온 코드에 `acks=1`이나 `retries=0`이 남아 있으면 멱등성은 조용히 꺼집니다. 문서 그대로, **충돌하는 설정이 있고 `enable.idempotence`를 명시하지 않으면 멱등성이 비활성화**되고, 명시적으로 `true`를 넣었는데 충돌하면 `ConfigException`으로 기동이 실패합니다.
- **`linger.ms` 0→5**: Kafka 4.0의 KIP-1030입니다. 문서는 "배치가 커져 효율이 오르고 지연은 비슷하거나 낮아진다"고 설명하지만, 지연에 민감한 서비스라면 `linger.ms=0`을 명시해야 3.x와 같은 동작이 됩니다.
- **Java가 아닌 클라이언트**: librdkafka 기반 클라이언트(`confluent-kafka` 2.x, Go, Node.js `node-rdkafka` 등)는 `enable.idempotence=false`, `max.in.flight.requests.per.connection=1000000`, `batch.size=1000000`, `delivery.timeout.ms=300000`(5분)이 기본입니다. `acks`는 `all`이 기본이지만 `max.in.flight`가 1,000,000이라 재시도 시 순서가 깨질 수 있으므로 `enable.idempotence=true`를 **명시**해야 합니다. 참고로 Confluent의 Python Client 4.4 Preview(Rust 코어)는 Java 클라이언트 이름과 기본값(`enable.idempotence=true`, `batch.size=16384`, `max.in.flight.requests.per.connection=5`)을 따른다고 문서에 적혀 있습니다. 또 librdkafka의 `isolation.level` 기본값은 `read_committed`인데 Java 클라이언트는 `read_uncommitted`라, 언어를 섞어 쓰면 컨슈머 기본값부터 다릅니다(5.3절).

### 1.4 멱등성 프로듀서가 보장하는 범위

| 보장 | 범위 | 범위 밖 |
|---|---|---|
| 브로커 중복 쓰기 | 같은 프로듀서 세션(PID)·같은 파티션에서 재시도로 생기는 중복과 순서 뒤바뀜을 시퀀스 번호로 제거 | 애플리케이션이 직접 다시 `send()` 호출, 컨슈머 리밸런스 후 재처리 |
| 순서 | `max.in.flight.requests.per.connection ≤ 5`일 때 파티션 내 순서 유지 | 키가 다르면 다른 파티션 → 전체 순서는 없음 |
| 트랜잭션 | `transactional.id`로 여러 파티션·`__consumer_offsets`까지 한 트랜잭션으로 커밋·롤백 | DB 쓰기, HTTP 호출, 이메일 발송 |

정리하면 멱등성 프로듀서는 "같은 세션의 재시도"를 지워 주는 장치이고, exactly-once 처리는 여기에 트랜잭션과 멱등한 사이드 이펙트(또는 Outbox)가 더해졌을 때 성립합니다. 이 구분은 5.5절에서 다시 짚습니다.

## 2. `acks=all`·`min.insync.replicas`·ISR — 내구성의 실제 조건

### 2.1 `acks` 세 값

| 값 | 리더의 동작 | 유실 가능성 | 언제 쓰나 |
|---|---|---|---|
| `0` | 응답을 기다리지 않고 소켓 버퍼에 쓰고 끝 | 브로커 장애·네트워크 단절 시 유실, 오프셋은 항상 -1 | 로그·메트릭 같은 유실 허용 데이터 |
| `1` | 리더 로그에만 쓰고 응답 | 리더가 응답 직후 죽고 팔로워가 복제 못 하면 유실 | 지연 민감·유실 허용 |
| `all` (= `-1`) | ISR 전체가 확인해야 응답 | ISR에 적어도 하나가 살아 있으면 유실 없음 | 기본값, 금전·주문 등 모든 업무 데이터 |

`acks=all`은 "모든 복제본"이 아니라 "현재 ISR 전체"의 확인을 기다립니다. 그래서 복제본 3개 중 하나가 이미 ISR에서 빠졌다면 나머지 2개가 확인하는 순간 성공입니다. 여기서 `min.insync.replicas`가 다음 조건을 만듭니다.

### 2.2 `min.insync.replicas` 기본 1의 함정

`min.insync.replicas`는 `acks=all`일 때 성공에 필요한 최소 ISR 수이고, **토픽·브로커 기본값은 1**입니다. 복제본 3개 토픽에서 팔로워 둘이 모두 이탈해 ISR이 리더 하나만 남아도, `min.insync.replicas=1`이면 `acks=all` 쓰기는 그대로 성공합니다. 그 리더마저 죽으면 그 사이의 데이터는 사라집니다. 운영 표준은 복제본 3개 + `min.insync.replicas=2` + `acks=all` 조합입니다. Kafka 공식 문서도 이 조합을 "과반의 복제본이 쓰기를 보관해야 프로듀서가 성공을 보고하고 컨슈머에 보인다"고 설명합니다.

`min.insync.replicas`가 지키는 것은 두 가지입니다. 첫째, 쓰기 성공 조건입니다. 둘째, `acks` 설정과 무관하게 **컨슈머에게 보이기 전에 ISR 전체와 `min.insync.replicas` 조건이 충족되어야** 합니다. 그리고 Kafka 4.x에서 Eligible Leader Replicas(ELR)를 켜면 이 설정의 의미가 달라진다고 문서가 명시하므로, ELR을 쓰는 클러스터는 별도 문서를 확인해야 합니다.

ISR은 리더가 판단합니다. 팔로워가 `replica.lag.time.max.ms`(기본 30000ms, 30초) 동안 fetch를 보내지 않거나 리더의 LEO까지 따라오지 못하면 ISR에서 빠집니다. `replica.fetch.wait.max.ms`(기본 500ms)는 이보다 훨씬 짧아야 저트래픽 토픽에서 ISR이 불필요하게 흔들리지 않습니다.

### 2.3 실패 두 가지: `NotEnoughReplicas` vs `NotEnoughReplicasAfterAppend`

`acks=all` + `min.insync.replicas=2` 조합에서 ISR이 1개로 줄면 프로듀서는 재시도 끝에 예외를 받습니다. 문서는 `NotEnoughReplicas`와 `NotEnoughReplicasAfterAppend` 두 가지를 구분해 적습니다.

```mermaid
flowchart TB
  W["acks=all ProduceRequest 도착"] --> ISR{"현재 ISR 수 ≥<br/>min.insync.replicas?"}
  ISR -->|"아니오"| E1["NotEnoughReplicas<br/>기록 전 거부 · 재시도 후 TimeoutException"]
  ISR -->|"예"| AP["리더 append 후 ISR 복제 대기"]
  AP --> OK{"복제를 마치기 전<br/>ISR이 기준 아래로?"}
  OK -->|"아니오"| S["성공 응답 · RecordMetadata"]
  OK -->|"예"| E2["NotEnoughReplicas<br/>AfterAppend<br/>레코드가 남아 있을 수 있음"]
```

`NotEnoughReplicasAfterAppend`는 리더가 레코드를 append한 뒤 응답하기 전에 ISR이 기준 아래로 내려간 경우입니다. 프로듀서 관점에서는 실패지만 레코드가 리더 로그에 남아 있어 나중에 커밋될 수 있습니다. 이 때문에 재시도하거나, "실패 = 기록 안 됨"을 전제로 다른 경로를 타면 중복이 생길 수 있습니다. 이 두 예외 모두 재시도 가능한 일시적 오류이므로 `retries`(기본 2147483647)와 `delivery.timeout.ms`(120초) 안에서 재시도하고, 결국 `TimeoutException`으로 끝납니다. 재시도 여유를 늘리려고 `retries`를 줄일 이유는 없고, `delivery.timeout.ms`와 ISR 회복 속도를 봐야 합니다.

### 2.4 `unclean.leader.election.enable`과 KRaft

ISR에 없는 팔로워를 리더로 올려 쓰기를 재개하는 설정이 `unclean.leader.election.enable`이고, 기본값은 `false`입니다. 이 값이 `false`면 과반이 없을 때 그 파티션은 읽기·쓰기를 멈춥니다(가용성 손실). `true`면 가용성은 살아나지만 ISR 밖 복제본에 없던 데이터가 유실됩니다. 금전·주문 데이터에서는 `false`를 유지하는 편이 안전합니다.

KRaft 관련 주의점이 문서에 적혀 있습니다. **KRaft 모드에서 이 설정을 동적으로 켜면** 불결 리더 선출 스레드가 주기(기본 5분)로 돌 때까지 기다려야 하고, 즉시 선출하려면 `kafka-leader-election.sh`의 `unclean` 옵션을 실행해야 합니다. ZooKeeper 시절처럼 즉시 반영된다고 가정하면 장애 대응 중 시간을 잃습니다.

관련 기본값도 함께 봅니다. `producer.id.expiration.ms`는 기본 86400000(1일)이고, 문서는 "`delivery.timeout.ms`와 같거나 크게 잡으면 재시도 중 만료와 그로 인한 중복을 막는 데 도움이 된다"고 적습니다. 프로듀서가 오랫동안 아무것도 쓰지 않다가 재시도하는 드문 경로가 의심되면 이 값도 봅니다.

### 2.5 토픽 생성과 확인

운영에서는 `min.insync.replicas`를 토픽마다 명시합니다. Kafka 4.3부터는 `num.partitions`와 `default.replication.factor`의 적용 경로가 정리되었지만(KIP-1211), 둘 다 기본값이 1이라 토픽 생성 시 값이 -1(자동)이 아니면 명시하는 편이 좋습니다.

```bash
bin/kafka-topics.sh --bootstrap-server localhost:9092 --create --topic orders.incoming \
  --partitions 12 --replication-factor 3 \
  --config min.insync.replicas=2 --config compression.type=producer

bin/kafka-configs.sh --bootstrap-server localhost:9092 --entity-type topics \
  --entity-name orders.incoming --alter --add-config min.insync.replicas=2
```

이미 만든 토픽의 설정을 확인할 때는 `kafka-topics.sh --describe`나 `kafka-configs.sh --describe`를 씁니다. `min.insync.replicas`는 동적 변경이 가능하므로 토픽 기본값을 2로 올려 두고 예외 토픽만 낮추는 방식이 관리하기 쉽습니다.

## 3. 배치·압축·파티셔닝 — 처리량과 지연의 교환

### 3.1 `linger.ms`·`batch.size`·`delivery.timeout.ms` 예산

`linger.ms`와 `batch.size`는 "얼마나 모아서 한 번에 보낼지"를 정합니다. 배치 하나가 `batch.size`에 도달하면 `linger.ms`를 기다리지 않고 바로 나가고, 덜 찼으면 `linger.ms`까지 기다립니다. 4.0에서 `linger.ms` 기본값이 5ms가 되면서 별도 설정 없이도 작은 배치가 어느 정도 뭉칩니다. 지연 예산이 빡빡하면 `linger.ms=0`으로 두고 `batch.size`를 키우는 대신, 초당 요청 수와 브로커 부하를 함께 봅니다.

호출 스레드가 막히는 곳은 두 군데입니다. 첫째, `buffer.memory`(32MiB)가 가득 차서 Sender가 비워 줄 때까지 기다리는 구간입니다. 둘째, 메타데이터가 없을 때 기다리는 구간입니다. 둘 다 `max.block.ms`(60초)로 묶이고, 넘으면 `BufferExhaustedException`이나 `TimeoutException`이 납니다. 프로듀서 인스턴스를 많이 띄우거나 레코드가 크면 `buffer.memory`를 늘리거나 `batch.size`를 키워 요청 수를 줄입니다.

`flush()`는 남은 배치를 즉시 내보내지만, 공유 프로듀서를 쓰는 다른 스레드의 지연을 키웁니다. 요청마다 즉시 확인이 필요하면 `send()`의 `Future.get(timeout)`을 쓰고, 스레드마다 프로듀서가 필요하면 Spring Kafka에서는 `producerPerThread`를 봅니다(5.4절).

### 3.2 압축 코덱

`compression.type`은 **배치 단위**로 적용됩니다. 배치가 작으면 압축률도 떨어집니다. 프로듀서 기본값은 `none`이고, 토픽 기본값은 `producer`라 프로듀서가 고른 코덱을 그대로 보관합니다. 브로커·토픽에서 다른 값으로 강제하면 브로커가 재압축하므로 왕복 비용이 듭니다.

| 코덱 | 기본 레벨 | 특징 | 쓰기 좋은 곳 |
|---|---|---|---|
| `none` | — | CPU 0, 네트워크·디스크 최대 | 사설망이고 용량이 충분하며 지연만 중요한 경우 |
| `gzip` | `compression.gzip.level` `-1` (기본 레벨) | 호환성 좋음, 느림, 압축률 중상 | 다른 도구가 gzip만 받을 때 |
| `snappy` | — | 빠르지만 압축률은 낮음 | 레거시 호환 |
| `lz4` | `compression.lz4.level` `9` (1~17) | 속도와 압축률의 균형 | 지연 민감한 고처리량 |
| `zstd` | `compression.zstd.level` `3` (-131072~22) | 압축률·속도 균형이 좋아 3.x 이후 사실상 기본 선택 | JSON 이벤트 스트림, 비용 절감 |

`zstd` 레벨은 `3`이 기본이고, 음수 범위(-131072~22)는 속도 우선 매핑에 쓰입니다. `lz4` 기본 레벨이 `9`(허용 1~17)라는 점도 기억해 둡니다. JSON 이벤트처럼 반복이 많은 페이로드는 `zstd`로 배치 압축만 걸어도 저장·전송량이 크게 줄고, 압축률은 프로듀서 지표 `compression-rate-avg`(압축 후 / 압축 전)로 확인합니다.

### 3.3 파티셔너

| 선택 | 동작 | 주의점 |
|---|---|---|
| 기본(키 있음) | `murmur2` 해시로 파티션 선택 | 같은 키 = 같은 파티션 = 파티션 내 순서 유지. 키가 쏠리면 파티션도 쏠림 |
| 기본(키 없음) | sticky 배치: 한 파티션에 `batch.size` 바이트가 쌓일 때까지 보내고 다음 파티션으로 이동 | 전체 순서 없음. 라운드로빈보다 배치가 크고 브로커 부하가 분산됨 |
| `RoundRobinPartitioner` | 키와 무관하게 순서대로 한 건씩 | 알려진 불균형 이슈(KAFKA-9965). 새 코드에는 기본 sticky를 권장 |
| `partitioner.ignore.keys=true` | 키가 있어도 해시를 쓰지 않음 | 같은 키의 순서 보장이 사라짐 |
| `partitioner.rack.aware=true` + `client.rack` | 같은 랙 리더의 파티션에 sticky 배치 | 랙 간 트래픽 절감. 키가 있는 레코드는 해시 경로 |

`partitioner.adaptive.partitioning.enable`은 기본 `true`이고, 응답이 느린 브로커의 파티션에 덜 보내도록 배치를 조절합니다. 파티션 간 균등 분배가 계약 조건이면 이 값을 `false`로 두고, 대신 느린 브로커의 영향을 감수합니다.

파티션 수는 나중에 늘릴 수 있지만 키-파티션 매핑이 바뀝니다. 파티션 수를 바꾸면 같은 키가 다른 파티션으로 가서 순서가 끊기므로, 키 기반 토픽은 처음에 파티션 수를 여유 있게 잡습니다.

### 3.4 워크로드별 설정 예

```properties
# Kafka 4.4.0 Java 클라이언트 — 기본값에서 바꿀 것만
bootstrap.servers=kafka-1:9092,kafka-2:9092,kafka-3:9092
acks=all
enable.idempotence=true
linger.ms=20
batch.size=32768
compression.type=zstd
delivery.timeout.ms=120000
request.timeout.ms=30000
max.block.ms=60000
buffer.memory=67108864
max.in.flight.requests.per.connection=5
```

| 목적 | 바꾸는 값 | 이유 |
|---|---|---|
| 저지연(주문·결제 API) | `linger.ms=0`, `batch.size=16384`, `compression.type=lz4` | 배치 대기를 없애고 요청 하나의 작은 지연을 줄입니다. 호출 스레드에서 `send()`만 하고 결과는 비동기 콜백이나 `Future`로 받습니다 |
| 고처리량(로그·이벤트) | `linger.ms=20~50`, `batch.size=65536~262144`, `buffer.memory=64~128MiB`, `compression.type=zstd` | 요청 수를 줄여 브로커 CPU·네트워크를 절약합니다 |
| 내구성 최우선 | `acks=all` + 토픽 `min.insync.replicas=2`·RF 3, `delivery.timeout.ms` 유지 | 2장 조합. `retries`는 기본(무한)을 둡니다 |
| 트랜잭션 | `transactional.id` 고유 값, `transaction.timeout.ms=60000` | 5장 참조. `max.block.ms` 안에서 코디네이터를 기다립니다 |

## 4. KRaft 4.x 운영 변경점 — 4.0에서 4.4까지

### 4.1 릴리스 연표

| 버전 | 날짜 | 이 글과 관련된 변경 |
|---|---|---|
| 4.0.0 | 2025-03-18 | ZooKeeper 제거(KRaft 전용), KIP-890 트랜잭션 프로토콜 v2 기본 활성, `linger.ms` 5(KIP-1030) |
| 4.1.0 | 2025-09-02 | Share groups(KIP-932) 프리뷰, 정적 쿼럼 → 동적 쿼럼 전환 지원 |
| 4.2.0 | 2026-02-17 | Share groups GA(KIP-932), RENEW ack 타입·share 컨슈머 지표 등 |
| 4.2.1 | 2026-05-30 | Share group 경로 데드락 수정(KAFKA-20505) |
| 4.2.2 | 2026-09-29 | 4.2 라인 패치(33건) |
| 4.3.0 | 2026-05-22 | KIP-1211(파티션·복제 인자 적용 일관화), KIP-1219(KRaft Fetch 바이트 상한), KIP-1235(`remote.log.metadata.topic.min.isr`) |
| 4.3.1 | 2026-06-25 | Streams RocksDB 네이티브 메모리 누수 수정(KAFKA-20616) |
| 4.3.2 | 2026-10-23 | 티어드 스토리지 데이터 유실 수정 2건(KAFKA-20732, KAFKA-20979), CVE 패치 |
| 4.4.0 | 2026-10-22 | 25 KIPs·963 commits. `bootstrap.resolve.timeout.ms`, `TxnOffsetCommit` v6, 컨트롤러 해지, `broker.id` deprecated 등 |

### 4.2 4.4.0의 실무 관련 변경

| KIP | 내용 | 운영에서 의미 |
|---|---|---|
| KIP-1232 | `broker.id` deprecated | `node.id`를 사용합니다. 5.0에서 제거 예정이고, 티어드 스토리지 플러그인에도 `node.id`가 추가됩니다 |
| KIP-1170 | `kafka-storage` 포맷 디렉터리의 전방 호환 제거 | 디렉터리를 포맷한 도구보다 브로커가 **같거나 새 버전**이어야 합니다. `--release-version`과 무관합니다 |
| KIP-909 | `bootstrap.resolve.timeout.ms`(기본 0) | 0은 기존 동기 해석, 양수는 비동기 해석입니다. 생성자가 즉시 반환하고 실패는 나중에 `BootstrapResolutionException`으로 드러납니다. Streams·Connect는 아직 미지원이고, 이 기능은 evolving 단계입니다 |
| KIP-1319 | `TxnOffsetCommit` v6 | 토픽 이름 대신 토픽 ID, `GenerationId` → `GenerationIdOrMemberEpoch`, `GROUP_ID_NOT_FOUND`·`STALE_MEMBER_EPOCH`·`UNKNOWN_TOPIC_ID`처럼 세분화된 오류 코드 |
| KIP-1312 | 컨트롤러 해지 | `kafka-cluster.sh unregister-controller`, `kafka-metadata-quorum.sh remove-controller --unregister`. 오류 코드 `CONTROLLER_ID_NOT_REGISTERED`(136), 메타데이터 4.4-IV2 필요 |
| KIP-1220 | `kafka-cluster.sh api-versions` | `--bootstrap-server`와 `--bootstrap-controller`를 모두 받습니다. `kafka-broker-api-versions.sh`는 deprecated이고 다음 메이저에서 제거됩니다 |
| KIP-1241 | 티어드 스토리지 지연 업로드 | `remote.copy.lag.bytes`(기본 -1, `local.retention.bytes`에서 유도)와 `remote.copy.lag.ms`(기본 0=즉시 업로드 가능)으로 중복 업로드를 줄입니다 |
| KIP-1191 | Share groups DLQ | `share.version=2`로 기능을 올린 뒤 `errors.deadletterqueue.topic.name`, `errors.deadletterqueue.*` 설정을 씁니다. 기본 DLQ 접두사는 `dlq.` |
| KIP-1242 | 잘못 라우팅된 연결 감지 | 클라이언트가 클러스터·노드 정보를 보냅니다. `metadata.cluster.check.enable` 기본 `true`, 브로커가 4.4 미만이면 검사하지 않습니다 |
| KIP-1291 | `/proc/self/io` 7개 지표 JMX 노출 | `linux-disk-rchar`·`-wchar`·`-syscr`·`-syscw`·`-cancelled-write-bytes` 추가로 페이지 캐시 적중률·쓰기 증폭을 계산할 수 있습니다 |
| KIP-892 | Kafka Streams 트랜잭션 스테이트 스토어 | `enable.transactional.statestores` 기본 `false`. 켜면 오류 시 스토어를 통째로 비우지 않고 미커밋 쓰기만 되돌립니다 |

업그레이드 노트에는 이 밖에 프로토콜 메시지 디코딩 상한(배열·컬렉션 1,000,000개, 태그 필드 10,000개 초과는 할당 전 거부), OAUTHBEARER JWT 검증기의 fail-fast(JWKS URL이 있는데 `sasl.oauthbearer.expected.audience`·`expected.issuer`가 없으면 기동 실패, 우회가 필요하면 `sasl.oauthbearer.allow.unverified.audience`·`issuer`를 `true`로), ACL 호스트 패턴의 CIDR 표기(KIP-1276, 4.4-IV1)가 있습니다. OAUTHBEARER를 쓰는 클러스터는 4.4로 올리기 전에 설정 두 개를 먼저 확인해야 합니다.

### 4.3 동적 컨트롤러 쿼럼과 도구 변경

Kafka 4.x는 KRaft만 지원하므로 컨트롤러 쿼럼은 곧 클러스터의 가용성 한계입니다. 쿼럼 구성은 두 가지입니다.

- **정적 쿼럼**(`kraft.version=0`): 모든 브로커·컨트롤러 설정에 `controller.quorum.voters`로 컨트롤러 전체의 호스트·포트를 적습니다. 컨트롤러를 추가·제거하려면 전 노드 설정을 고쳐야 합니다.
- **동적 쿼럼**(`kraft.version=1`): 투표자 집합이 메타데이터 로그와 스냅샷에 저장되고, 노드는 `controller.quorum.bootstrap.servers`로 리더를 찾습니다. `bootstrap.servers`처럼 "몇 개만 적어도 되는" 목록입니다. Kafka 4.1에서 정적 쿼럼을 동적 쿼럼으로 전환할 수 있고, 이때 `controller.quorum.voters`를 제거하고 `controller.quorum.bootstrap.servers`를 전 노드에 넣습니다. 4.4에서는 KIP-1312로 해지한 컨트롤러를 메타데이터에서 지울 수 있게 됐습니다.

새 클러스터를 포맷할 때 `controller.quorum.voters`가 없고 `--standalone`, `--initial-controllers`, `--no-initial-controllers` 중 하나를 쓰면 동적 쿼럼으로 포맷됩니다. `kraft.version`은 `kafka-features.sh --bootstrap-controller ... describe`에서 `FinalizedVersionLevel`로 확인합니다. 0이면 정적, 1 이상이면 동적입니다.

```bash
# 4.4 업그레이드 확정 (롤링 재시작이 끝난 뒤)
bin/kafka-features.sh --bootstrap-server localhost:9092 upgrade --release-version 4.4
# 동적 쿼럼 전환이 필요하면 kraft.version만 올린다
bin/kafka-features.sh --bootstrap-server localhost:9092 upgrade --feature kraft.version=1
```

### 4.4 업그레이드 순서와 KRaft CLI

```mermaid
flowchart TB
  M["업그레이드 계획"] --> ZK{"ZooKeeper 모드?"}
  ZK -->|"예"| MIG["KRaft로 마이그레이션<br/>3.9.x 경유"]
  ZK -->|"아니오"| VER["현재 기능 버전 확인<br/>kafka-features.sh describe"]
  MIG --> VER
  VER --> ROLL["브로커 한 대씩 롤링 재시작<br/>4.4.0 바이너리 교체"]
  ROLL --> FMT["업그레이드 확정<br/>kafka-features.sh upgrade<br/>--release-version 4.4"]
  FMT --> KRAFT{"kraft.version ≥ 1?"}
  KRAFT -->|"아니오"| DYN["동적 쿼럼 전환<br/>controller.quorum.<br/>bootstrap.servers"]
  KRAFT -->|"예"| DONE["완료<br/>4.4 기능 · 메타데이터 버전 사용"]
  DYN --> DONE
```

4.4.0 업그레이드 노트의 조건을 그대로 옮기면 이렇습니다. 4.4는 KRaft 모드만 지원하고 ZooKeeper 클러스터는 먼저 KRaft로 마이그레이션해야 합니다. 소프트웨어·메타데이터 버전이 3.3.x 이상이어야 하며, 3.3.x 미만 KRaft 클러스터는 3.9.x를 거칩니다. 브로커를 한 대씩 올려 동작을 확인한 뒤 `kafka-features.sh upgrade --release-version 4.4`로 확정합니다. 이 버전은 메타데이터 변경이 있으므로(`IBP_4_4_IV2`) **메타데이터 다운그레이드는 지원되지 않습니다**.

| 할 일 | 명령 |
|---|---|
| 기능·메타데이터 버전 확인 | `bin/kafka-features.sh --bootstrap-controller localhost:9093 describe` |
| 쿼럼 상태·리더·하이워터마크 | `bin/kafka-metadata-quorum.sh --bootstrap-server localhost:9092 describe --status` |
| 브로커·컨트롤러 API 버전(4.4+) | `bin/kafka-cluster.sh api-versions --bootstrap-server localhost:9092` |
| 컨트롤러 해지(4.4+) | `bin/kafka-cluster.sh unregister-controller` |
| 업그레이드 확정 | `bin/kafka-features.sh --bootstrap-server localhost:9092 upgrade --release-version 4.4` |

4.3.2에서 고친 두 건도 운영에서 기억할 만합니다. `KAFKA-20732`는 리더 선출 직후 `highestOffsetInRemoteStorage`가 -1로 남아 있는 사이에 크기 기반 보존이 로컬·원격 양쪽에서 보존 기간 안의 데이터를 지우던 문제이고, `KAFKA-20979`는 브로커 재시작 사이에 시간 인덱스가 잘려 시간 기반 보존이 삭제하면 안 될 세그먼트를 지우던 문제입니다. 티어드 스토리지를 쓰고 `retention.bytes`를 토픽 상한 가까이 두고 있다면 4.3.2·4.4.0 이상으로 올려야 합니다.

## 5. 트랜잭션·EOS·KIP-890과 Spring Kafka 4.2

### 5.1 트랜잭션 경로와 기본값

트랜잭션 프로듀서는 `transactional.id`로 식별됩니다. 같은 `transactional.id`를 쓰는 프로듀서가 새로 시작하면 코디네이터가 이전 인스턴스를 펜싱(밀어냄)하므로, 좀비 인스턴스가 뒤늦게 보낸 레코드는 `ProducerFencedException`으로 거부됩니다. `transactional.id`를 지정하면 `enable.idempotence`가 암묵적으로 켜지고, 기본값으로는 브로커 3대 이상이 필요합니다(`transaction.state.log.replication.factor` 기본 3).

| 항목 | 기본값 | 메모 |
|---|---|---|
| `transaction.timeout.ms` | `60000` (1분) | 첫 파티션이 트랜잭션에 추가된 시점부터 계산. 코디네이터가 이 시간이 지나면 트랜잭션을 강제 중단 |
| `transaction.max.timeout.ms` | `900000` (15분) | 브로커 설정. 클라이언트 요청이 더 크면 `InvalidTxnTimeoutException` |
| `transactional.id.expiration.ms` | `604800000` (7일) | 트랜잭션 상태 갱신이 없을 때 `transactional.id`를 만료. 진행 중인 트랜잭션은 만료되지 않음. 읽기 전용 설정 |
| `transaction.remove.expired.transaction.cleanup.interval.ms` | `3600000` (1시간) | 만료된 트랜잭션 정리 주기 |
| `transaction.state.log.num.partitions` | `50` | `__transaction_state` 파티션 수. 배포 후 변경하지 않음 |
| `transaction.state.log.replication.factor` | `3` | 클러스터가 이 값보다 작으면 내부 토픽 생성이 실패 |
| `transaction.state.log.min.isr` | `2` | 브로커 기본값. 개발용 `config/server.properties`는 1로 낮춰 둠 |
| `transaction.two.phase.commit.enable` | `false` | 프로듀서 설정. `true`면 브로커가 해당 트랜잭션을 만료시키지 않음 |

`transactional.id.expiration.ms` 기본값이 **7일**이라는 점이 자주 틀리는 부분입니다. 1일은 `producer.id.expiration.ms`(프로듀서 ID 만료)의 기본값이고, 트랜잭션 ID 만료 기본값은 7일입니다. Spring Kafka의 `maxAge`를 고를 때 기준으로 삼는 값이 이 7일입니다(5.4절).

```mermaid
sequenceDiagram
  participant P as Producer
  participant TC as Transaction Coordinator
  participant L as Partition Leader
  participant C as read_committed Consumer
  P->>TC: InitProducerId(transactional.id)
  TC-->>P: producerId · epoch
  P->>P: beginTransaction()
  P->>L: Produce(epoch · records)
  L->>TC: 첫 Produce 시 파티션을 트랜잭션에 암묵 추가
  TC-->>L: 추가 완료
  L-->>P: acks=all 응답
  P->>TC: TxnOffsetCommit(소비 오프셋)
  TC-->>P: 오프셋 커밋 예약
  P->>TC: EndTxn(commit)
  TC->>L: WriteTxnMarkers(commit marker)
  TC-->>P: 다음 epoch 부여
  L-->>C: LSO 전진 · 레코드 노출
```

트랜잭션 마커는 각 파티션 로그에 실제로 기록되는 컨트롤 레코드입니다. 오프셋을 하나 소비하지만 컨슈머에는 전달되지 않습니다. 그래서 트랜잭션을 쓰는 파티션은 오프셋이 연속되지 않고, 오프셋 차이로 레코드 수를 세면 개수가 틀어집니다. `__consumer_offsets`도 같은 로그라서 이 주의점이 그대로 적용됩니다.

### 5.2 KIP-890 서버 측 방어 — epoch 증가와 암묵적 파티션 추가

Kafka 4.0부터 **Transactions Server-Side Defense(KIP-890)** 가 서버에서 기본 활성화됩니다. 옛 프로토콜의 두 구멍을 서버가 막습니다.

- **매 트랜잭션 epoch 증가**: 커밋·어보트 마커를 쓸 때마다 프로듀서 epoch를 올립니다. 트랜잭션을 `(producerId, epoch)`로 유일하게 식별하므로, 네트워크 지연으로 뒤늦게 도착한 이전 트랜잭션의 레코드나 `EndTxn`이 다음 트랜잭션에 섞이지 않습니다. 이전 epoch의 패킷은 펜싱됩니다.
- **암묵적 파티션 추가**: 새 클라이언트는 `AddPartitionsToTxn`을 명시적으로 보내지 않습니다. 트랜잭션의 첫 `Produce`가 파티션을 트랜잭션에 암묵적으로 추가합니다. 파티션 추가 전에 쓰다가 행 걸린 트랜잭션(hanging transaction)을 만드는 버그성 클라이언트를 없앱니다.

구버전 클라이언트는 어떻게 되나요. KIP-890은 3단계로 설계되었습니다. 1단계는 트랜잭션 상태 레코드의 flexible 필드와 KIP-360 프로듀서 ID 작업, 2단계가 epoch 증가와 암묵적 파티션 추가(4.0+ 클라이언트), 3단계가 구버전 클라이언트용 검증입니다. 구버전 클라이언트의 Produce를 받은 리더는 트랜잭션이 진행 중인지 코디네이터에 `AddPartitionsToTxn`의 `verifyOnly` 모드로 확인한 뒤 기록합니다. 이 요청 버전은 서버 내부 전용으로 `CLUSTER` 권한이 필요해 클라이언트가 직접 쓸 수 없습니다.

프로토콜 활성화는 `transaction.version` 기능 플래그로 합니다. Kafka 4.0부터 서버에서 자동으로 켜지고, 켜려면 `transaction.version=2`로 올립니다. 4.0 이상 프로듀서 클라이언트는 서버가 켜져 있으면 새 프로토콜을 쓰고, 클라이언트를 재시작하지 않아도 다음 연결(또는 재연결) 시 동적으로 올라갑니다. 단, 트랜잭션 중간에는 올라가지 않고 다음 트랜잭션부터 적용됩니다. 다운그레이드도 안전하고 같은 방식으로 동작합니다.

성능 특성도 달라집니다. 예전에는 클라이언트가 `AddPartitionsToTxn`을 보내고 서버가 검증하는 두 번의 호출이었는데, 새 프로토콜은 서버가 한 번만 추가하면 됩니다. 대신 `endTransaction`이 비동기라 클라이언트가 마커 기록 전에 다음 트랜잭션의 파티션을 추가하기 시작하면 서버가 `CONCURRENT_TRANSACTIONS`를 받습니다. 서버가 이 오류를 `add.partitions.to.txn.retry.backoff.ms`(기본 20ms)부터 `add.partitions.to.txn.retry.backoff.max.ms`(기본 100ms)까지 재시도한 뒤에도 남으면 클라이언트에 돌려줍니다. 이 두 설정은 읽기 전용 브로커 설정이고, 전체 트랜잭션 지연이 늘어나는 대신 일부 Produce의 지연으로 옮겨가는 구조입니다. 구버전 클라이언트 검증 경로는 `kafka.server:type=AddPartitionsToTxnManager`의 `VerificationFailureRate`·`VerificationTimeMs`로 관측합니다.

Kafka 4.4.0의 KIP-1319는 이 흐름의 오프셋 커밋 API인 `TxnOffsetCommit`을 v6으로 올립니다. 토픽 이름이 토픽 ID로 바뀌고, `GenerationId`가 `GenerationIdOrMemberEpoch`로 이름이 바뀌며, `ILLEGAL_GENERATION` 하나로 뭉뚱그리던 오류가 `GROUP_ID_NOT_FOUND`, `STALE_MEMBER_EPOCH`, `UNKNOWN_TOPIC_ID`처럼 갈라집니다. 트랜잭션 프로듀서가 컨슈머 그룹 오프셋을 커밋하는 read-process-write 경로에서 원인을 구분하기 쉬워집니다.

### 5.3 컨슈머의 `isolation.level`과 LSO

트랜잭션 프로듀서가 커밋한 레코드만 보려면 컨슈머 `isolation.level`을 `read_committed`로 두어야 합니다. **Java 컨슈머 기본값은 `read_uncommitted`**라서, 같은 토픽을 읽는 기본 컨슈머는 어보트된 트랜잭션의 레코드까지 그대로 받습니다.

- `read_committed`에서 `poll()`은 **LSO(Last Stable Offset)** 까지만 반환합니다. LSO는 열린 첫 트랜잭션의 오프셋보다 하나 작은 값(또는 진행 중 트랜잭션이 없으면 하이워터마크)이고, 진행 중 트랜잭션 뒤에 있는 레코드도 트랜잭션이 끝날 때까지 보류됩니다. 진행 중 트랜잭션이 있으면 하이워터마크까지 읽을 수 없습니다.
- `read_committed`에서 `seekToEnd()`도 하이워터마크가 아니라 **LSO**를 반환합니다. 그래서 트랜잭션이 열려 있는 동안 "끝까지 따라잡기" 지점이 LSO에 머뭅니다.
- 오래 열린 트랜잭션 하나가 그 파티션의 `read_committed` 컨슈머 전체를 멈춥니다. `transaction.timeout.ms`(기본 60초)와 `transaction.max.timeout.ms`(기본 15분)가 상한이지만, 좀비 프로듀서·코디네이터 장애·마커 팬아웃 지연이 있으면 LSO가 오래 고정될 수 있습니다. LSO 고정은 "컨슈머가 느리다"로 오진하기 쉬운 장애입니다.
- `read_uncommitted`(기본)로 읽는 컨슈머는 LSO를 무시하고 어보트된 레코드도 받습니다. 같은 토픽을 읽는 소비자 중 하나라도 `read_uncommitted`면 트랜잭션의 원자성이 그 소비자에게는 사라집니다.

언어별 기본값 차이도 있습니다. librdkafka 계열 컨슈머는 `isolation.level` 기본값이 `read_committed`입니다(Confluent Python Client 2.x·4.4 Preview 문서). "Java 컨슈머는 기본이 `read_uncommitted`라 위험하다"는 말은 Java 클라이언트 이야기이고, 컨슈머를 섞어 쓰는 팀은 클라이언트별 기본값을 확인해야 합니다.

### 5.4 Spring Kafka 4.2 트랜잭션 설정

Spring for Apache Kafka 4.2.0(2026-11-19)은 `kafka-clients` 4.4.0과 Spring Framework 7.1을 기준으로 하고, 4.2.1(태그 2026-12-17, Maven Central 공지 12-24)은 `ExceptionMatcher`의 지수적 원인 체인 탐색(CVE-2026-59498)을 선형으로 고치고 하루를 넘는 retry topic 백오프가 건너뛰어지던 버그를 고쳤습니다. 프로듀서·트랜잭션 쪽에서 볼 변경은 4.2.0의 "`InvalidPidMappingException` 뒤 멱등 비트랜잭션 프로듀서 재생성"(#4907)입니다.

트랜잭션을 켜는 가장 짧은 방법은 `spring.kafka.producer.transaction-id-prefix`를 지정하는 것입니다. Spring Boot가 이 속성을 보면 `KafkaTransactionManager` 빈을 자동 구성하고 리스너 컨테이너에 연결합니다.

| 설정·동작 | 값·규칙 | 주의점 |
|---|---|---|
| `spring.kafka.producer.transaction-id-prefix` | 인스턴스마다 고유한 값 | `transactional.id`는 `prefix + n`(n은 0부터). 인스턴스 간에 겹치면 서로를 펜싱합니다 |
| `spring.kafka.template.allow-non-transactional` | 기본 `false` (4.1 추가) | 트랜잭션 템플릿을 트랜잭션 밖에서 호출하면 기본은 `IllegalStateException`. `true`면 비트랜잭션 프로듀서로 보냅니다 |
| `DefaultKafkaProducerFactory.maxAge` | `transactional.id.expiration.ms`(기본 7일)보다 짧게 | 2.5.8+. 유휴 트랜잭션 프로듀서가 만료된 뒤 `ProducerFencedException`(리밸런스 없이) 나는 것을 막습니다 |
| `setProducerPerThread(true)` | 기본 `false` | 2.3+. 스레드마다 프로듀서를 두려면 스레드 종료 시 `closeThreadBoundProducer()`를 직접 호출해야 합니다. `destroy()`·`reset()`은 닫지 않습니다 |
| `TransactionIdSuffixStrategy` | `DefaultTransactionIdSuffixStrategy(maxCache)` | 3.2+. 범위를 다 쓰면 `NoProducerAvailableException`. `KafkaTransactionManager`와 `ConcurrentMessageListenerContainer`를 쓰면 `maxCache ≥ concurrency` |
| `KafkaTemplate.executeInTransaction` | 콜백이 정상 종료하면 커밋, 예외면 롤백 | 진행 중인 트랜잭션이 있으면 그것을 쓰지 않고 새 중첩 트랜잭션을 만듭니다 |
| 컨테이너 트랜잭션 + Non-blocking retry | 함께 쓸 수 없음 | 리스너가 예외를 던지면 컨테이너 트랜잭션은 커밋되고 레코드는 retry topic으로 갑니다 |
| `KafkaTransactionManager`의 동기화 | 기본적으로 꺼짐 | `DataSourceTransactionManager`와 같이 쓸 때 둘 다 동기화를 켜면 안 됩니다 |
| `ChainedKafkaTransactionManager` | 2.7부터 deprecated | 컨테이너에 `KafkaTransactionManager`를 두고 리스너 메서드에 `@Transactional`을 붙이는 방식으로 대체 |

`KafkaTransactionManager`는 `PlatformTransactionManager` 구현이지만 XA 트랜잭션을 제공하지 못합니다. DB 트랜잭션과 "동기화"하는 방식은 커밋 순서를 정해 주는 베스트에포트일 뿐입니다. 문서의 예제를 그대로 옮기면, `@Transactional`(DB 트랜잭션 관리자) 안에서 `kafkaTemplate.send()`를 호출하면 DB 트랜잭션이 먼저 커밋되고 Kafka 트랜잭션이 뒤따릅니다. Kafka를 먼저 커밋하고 싶으면 바깥 메서드가 DB 관리자, 안쪽 `@Transactional` 메서드가 `KafkaTransactionManager`를 쓰게 중첩합니다. 동기화된 트랜잭션의 커밋이 실패하면(주 트랜잭션이 이미 커밋된 뒤) 2.5.17·2.6.12·2.7.9·2.8.0부터는 예외를 호출자에게 던집니다. 이전에는 디버그 로그만 남기고 삼켰습니다.

```yaml
spring:
  kafka:
    bootstrap-servers: kafka-1:9092,kafka-2:9092,kafka-3:9092
    producer:
      acks: all
      compression-type: zstd
      batch-size: 32KB
      transaction-id-prefix: order-producer-${HOSTNAME}-
      properties:
        linger.ms: 20
    template:
      observation-enabled: true
    consumer:
      isolation-level: read_committed
      enable-auto-commit: false
```

Spring Boot 4.2의 `KafkaProperties.Producer`는 `acks`·`batchSize`·`bufferMemory`·`compressionType`·`retries`·`transactionIdPrefix`·`properties` 필드를 가집니다. `enable.idempotence`·`linger.ms`처럼 전용 필드가 없는 값은 `spring.kafka.producer.properties.*`로 넘깁니다. `spring.kafka.template.observation-enabled`는 기본 `false`라, 트레이스·관측을 붙이려면 켜야 합니다([OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)).

```java
@Configuration
class KafkaTxConfig {

    @Bean
    ProducerFactory<String, String> producerFactory() {
        Map<String, Object> config = new HashMap<>();
        config.put(ProducerConfig.BOOTSTRAP_SERVERS_CONFIG, "kafka-1:9092,kafka-2:9092,kafka-3:9092");
        config.put(ProducerConfig.KEY_SERIALIZER_CLASS_CONFIG, StringSerializer.class);
        config.put(ProducerConfig.VALUE_SERIALIZER_CLASS_CONFIG, StringSerializer.class);
        config.put(ProducerConfig.ACKS_CONFIG, "all");
        config.put(ProducerConfig.ENABLE_IDEMPOTENCE_CONFIG, true);
        config.put(ProducerConfig.COMPRESSION_TYPE_CONFIG, "zstd");

        DefaultKafkaProducerFactory<String, String> factory = new DefaultKafkaProducerFactory<>(config);
        factory.setTransactionIdPrefix("order-producer-" + instanceId + "-");
        factory.setMaxAge(Duration.ofHours(6)); // < transactional.id.expiration.ms (기본 7일)
        return factory;
    }

    @Bean
    KafkaTransactionManager<String, String> kafkaTransactionManager(ProducerFactory<String, String> pf) {
        return new KafkaTransactionManager<>(pf);
    }

    @Bean
    KafkaTemplate<String, String> kafkaTemplate(ProducerFactory<String, String> pf) {
        KafkaTemplate<String, String> template = new KafkaTemplate<>(pf);
        template.setAllowNonTransactional(false);
        return template;
    }
}
```

리스너에서 read-process-write를 할 때는 컨테이너 트랜잭션이 시작한 트랜잭션에 `kafkaTemplate.send()`가 자동으로 참여합니다. 컨슈머 오프셋도 같은 트랜잭션으로 커밋되므로, 리스너가 예외를 던지면 보낸 레코드와 오프셋이 함께 롤백됩니다.

```java
@KafkaListener(topics = "orders.incoming", groupId = "order-processor")
public void process(String order) {
    kafkaTemplate.send("orders.validated", order); // 컨테이너 트랜잭션에 참여
}
```

주의할 점이 하나 더 있습니다. 위 리스너 안에서 DB에 쓰면 Kafka 트랜잭션과 DB 트랜잭션은 별개입니다. 리스너가 DB에 쓰고 나서 예외를 던지면 Kafka는 롤백하지만 DB에는 이미 쓴 행이 남습니다. 이 경계가 5.5절의 주제입니다.

### 5.5 Exactly-once의 경계 — DB는 Kafka 트랜잭션 밖

Kafka 트랜잭션으로 묶을 수 있는 것은 Kafka 파티션과 `__consumer_offsets`(컨슈머 오프셋)뿐입니다. DB 쓰기, HTTP 호출, 이메일 발송은 같은 트랜잭션에 넣을 수 없고 Kafka와 DB 사이에는 2PC/XA가 없습니다. 문서에도 `KafkaTransactionManager`가 XA를 제공하지 못한다고 적혀 있습니다. 그래서 "Kafka exactly-once + DB 쓰기" 조합은 세 가지로 풉니다.

1. **Transactional Outbox**: DB 트랜잭션 안에서 업무 테이블과 outbox 테이블에 함께 쓰고, 별도 릴레이(SKIP LOCKED 폴링 또는 Debezium CDC)가 Kafka로 보냅니다. DB 커밋과 발행 사이의 이중 쓰기 문제를 없앱니다([Transactional Outbox 패턴](/posts/transactional-outbox-pattern/), [CDC·Debezium 프로덕션 설계](/posts/cdc-debezium-postgresql-production-design/)).
2. **멱등 컨슈머**: Kafka 트랜잭션은 그대로 두고 DB 쓰기를 멱등하게 만듭니다. 이벤트 ID나 `(topic, partition, offset)` 유니크 제약, 또는 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)의 키 기반 처리를 씁니다.
3. **쿼리 기반 보상**: DB를 먼저 커밋하고 Kafka 발행 실패 시 재시도·보상 작업을 둡니다. 구현이 단순한 대신 보상 누락을 모니터링해야 합니다.

DB와 Kafka를 함께 `@Transactional`로 묶고 `KafkaTransactionManager`의 동기화를 켜는 방법은 커밋 순서만 정해 줄 뿐 원자성을 주지 않습니다. 커밋 도중 장애가 나면 둘 중 하나만 커밋된 상태가 남습니다. 이 한계를 받아들이고 1~3 중 하나로 설계하는 편이 정직합니다.

## 6. 관측·장애 대응·체크리스트

### 6.1 봐야 할 지표

| 계층 | 지표 | 무엇을 보는가 |
|---|---|---|
| 프로듀서 | `record-send-rate`·`record-error-rate`·`record-retry-rate` | 처리량, 오류율, 재시도율. `record-retry-rate`가 `record-send-rate` 대비 오르면 ISR·브로커·네트워크를 봅니다 |
| 프로듀서 | `request-latency-avg`·`request-latency-max` | Produce 요청 왕복. 30초 근처면 `request.timeout.ms`·ISR을 봅니다 |
| 프로듀서 | `batch-size-avg`·`records-per-request-avg`·`compression-rate-avg` | 배치가 의도대로 뭉치는지, 압축이 효과가 있는지 |
| 프로듀서 | `bufferpool-wait-ratio`·`bufferpool-wait-time-ns-total`·`record-queue-time-avg` | `buffer.memory` 부족과 배치 대기. 느리게 늘면 `BufferExhaustedException` 전조 |
| 브로커 | `UnderReplicatedPartitions`·`UnderMinIsrPartitionCount`·`AtMinIsrPartitionCount` | ISR 축소. `UnderMinIsrPartitionCount > 0`이면 `acks=all` 프로듀서가 실패하기 시작합니다 |
| 브로커 | `OfflinePartitionsCount`·`ActiveControllerCount` | 리더가 없는 파티션, 컨트롤러 선출 상태(정상이면 클러스터 합계 1) |
| KRaft | `kafka.server:type=raft-metrics`의 `Current Leader`·`High Watermark`·`Log End Offset`·`Average Commit Latency` | 쿼럼 리더·커밋 지연. `Current Leader=-1`이 지속되면 쿼럼 상실 |
| 트랜잭션 | `kafka.server:type=transaction-coordinator-metrics,name=partition-load-time-avg`·`AddPartitionsToTxnManager,name=VerificationFailureRate` | 트랜잭션 상태 로딩 시간, 구버전 클라이언트 검증 실패율 |
| 컨슈머 | 그룹 랙, `records-lag-max`, LSO 고정 여부 | `read_committed` 컨슈머가 하이워터마크가 아닌 LSO에 머무는지 |

Spring Boot 4.2는 `KafkaMetricsAutoConfiguration`이 `MicrometerProducerListener`·`MicrometerConsumerListener`로 `KafkaClientMetrics`를 붙여 JMX 지표를 Micrometer 미터(`kafka.producer.*` 등, `spring.id` 태그)로 노출합니다. 직접 `ProducerFactory` 빈을 정의해 기본 자동 구성을 대체했다면 이 리스너가 빠질 수 있으니, `DefaultKafkaProducerFactoryCustomizer`를 주입해 `customize(factory)`를 호출하거나 리스너를 직접 붙입니다.

### 6.2 증상별 대응

| 증상 | 흔한 원인 | 대응 |
|---|---|---|
| `TimeoutException: Expiring N record(s)` | `delivery.timeout.ms`(120초) 안에 확인을 못 받음. ISR 부족·브로커 과부하·리더 이동 | `UnderReplicatedPartitions`·`UnderMinIsrPartitionCount`, `request-latency`, ISR 회복 시간 확인. `retries`는 이미 무한 |
| `NotEnoughReplicas` | `acks=all`인데 ISR < `min.insync.replicas` | 팔로워 지연(`replica.lag.time.max.ms` 30초) 원인 찾기. `unclean.leader.election.enable`을 켜서 우회하지 않기 |
| `NotEnoughReplicasAfterAppend` | append 후 응답 전에 ISR이 기준 아래로 | 레코드가 남아 있을 수 있음. 재시도·중복 처리 설계를 확인 |
| `BufferExhaustedException` / `max.block.ms` 초과 | `buffer.memory`(32MiB) 부족, 메타데이터 지연 | `batch.size`·프로듀서 수·`buffer.memory` 조정, 브로커 도달성 확인 |
| `RecordTooLargeException` | `max.request.size`(1MiB)·`max.message.bytes`(1048588) 초과 | 페이로드 분할·압축, 필요한 경우 토픽·프로듀서 상한을 함께 올림 |
| `ProducerFencedException`·`InvalidProducerEpochException` | 같은 `transactional.id`를 다른 인스턴스가 사용, 유휴 만료(7일) 뒤 재사용 | 인스턴스별 고유 prefix, `maxAge` < 7일 |
| `OutOfOrderSequenceException` | 멱등 프로듀서 상태 불일치(PID·시퀀스 손상) | 재시도로 풀리지 않는 치명적 오류. 프로듀서를 닫고 새로 만듭니다 |
| `CONCURRENT_TRANSACTIONS`가 잦음 | 이전 트랜잭션 마커 완료 지연, `EndTxn` 지연 | 일시적이면 정상. 잦으면 마커 팬아웃·코디네이터 부하·`transaction.timeout.ms` 확인 |
| `read_committed` 컨슈머가 멈춤 | 오래 열린 트랜잭션, 좀비 프로듀서 | LSO 고정 확인, 트랜잭션 타임아웃·코디네이터 상태 점검 |
| `InvalidTxnTimeoutException` | `transaction.timeout.ms` > `transaction.max.timeout.ms`(900000) | 클라이언트 타임아웃을 브로커 상한 아래로 |

### 6.3 진단 명령

```bash
# 토픽 ISR·설정 (min.insync.replicas, compression.type)
bin/kafka-topics.sh --bootstrap-server localhost:9092 --describe --topic orders.incoming
# 컨슈머 그룹 랙
bin/kafka-consumer-groups.sh --bootstrap-server localhost:9092 --describe --group order-processor
# 기능 버전 (metadata.version, transaction.version, share.version, kraft.version)
bin/kafka-features.sh --bootstrap-controller localhost:9093 describe
# KRaft 쿼럼 상태
bin/kafka-metadata-quorum.sh --bootstrap-server localhost:9092 describe --status
# 4.4+: 브로커·컨트롤러 API 버전
bin/kafka-cluster.sh api-versions --bootstrap-server localhost:9092
# 설정을 명시해 테스트 메시지 보내기
bin/kafka-console-producer.sh --bootstrap-server localhost:9092 \
  --topic orders.incoming --producer-property acks=all --producer-property enable.idempotence=true
```

### 6.4 체크리스트 12항목

1. **복제본 3 + `min.insync.replicas=2` + `acks=all`**을 업무 토픽 표준으로 정합니다. 기본 `min.insync.replicas=1`을 그대로 두지 않습니다.
2. **`unclean.leader.election.enable=false`**를 확인합니다. KRaft에서 동적으로 켜면 선출 스레드 주기(기본 5분)를 기다려야 하고, 즉시 선출은 `kafka-leader-election.sh`의 `unclean` 옵션으로 합니다.
3. **Java 클라이언트의 `enable.idempotence=true`·`acks=all` 기본값을 신뢰하되**, `acks`·`retries`·`max.in.flight`를 덮어쓴 코드가 없는지 봅니다. librdkafka 계열은 `enable.idempotence=true`를 명시합니다.
4. **`linger.ms`·`batch.size`·`compression.type`(zstd 기본 레벨 3)**을 지연·처리량 예산으로 정하고, `delivery.timeout.ms` ≥ `request.timeout.ms` + `linger.ms`를 지킵니다.
5. **`buffer.memory`(32MiB)와 `max.block.ms`(60초)**를 보고, `bufferpool-wait-ratio`·`record-queue-time-avg`에 경보를 겁니다.
6. **파티션 키는 엔티티 단위로** 정해 같은 키가 같은 파티션으로 가게 하고, 키가 있는 토픽은 파티션 수를 나중에 바꾸지 않습니다. 키 없는 이벤트는 sticky 기본 파티셔너를 씁니다.
7. **4.x 클러스터는 KRaft 상태·`metadata.version`·`kraft.version`**을 확인하고, 4.4 업그레이드 전에 `kafka-storage` 포맷 도구 버전(KIP-1170)과 OAUTHBEARER fail-fast 설정을 점검합니다.
8. **4.4의 `bootstrap.resolve.timeout.ms`는 0(동기)이 기본**입니다. 비동기로 바꾸면 `BootstrapResolutionException` 처리와 클라이언트 재생성 경로를 구현하고, Streams·Connect에서는 아직 지원되지 않음을 압니다.
9. **트랜잭션 프로듀서는 인스턴스마다 고유한 `transactional.id`(prefix)**, `transaction.timeout.ms`(60초) ≤ `transaction.max.timeout.ms`(900초), `transactional.id.expiration.ms`(7일)를 기준으로 프로듀서 수명을 정합니다.
10. **Spring Kafka**: `transaction-id-prefix` + `isolation-level: read_committed` + `enable-auto-commit: false`, `maxAge` < 7일, `allowNonTransactional`은 필요한 곳만. 컨테이너 트랜잭션과 non-blocking retry를 섞지 않습니다.
11. **DB와 함께 쓸 때는 Kafka 트랜잭션으로 DB를 묶을 수 없다**는 것을 전제로 Outbox·CDC 또는 멱등 컨슈머를 둡니다.
12. **지표와 알림**: 프로듀서 `record-error-rate`·`record-retry-rate`·`request-latency`·`bufferpool-wait-ratio`, 브로커 `UnderReplicatedPartitions`·`UnderMinIsrPartitionCount`·`OfflinePartitionsCount`·`ActiveControllerCount`, KRaft `Current Leader`, `read_committed` LSO 지연을 대시보드에 둡니다.

Kafka 프로듀서 설정은 대체로 "기본값이 이미 좋다"는 말이 맞습니다. 다만 그 기본값이 좋은 이유는 Kafka 3.0·4.0이 `acks=all`·멱등성·`linger.ms=5`·KIP-890 트랜잭션 프로토콜을 기본으로 바꿨기 때문이고, 그 기본값들이 전제하는 조건(`min.insync.replicas=2`, ISR, 고유한 `transactional.id`, DB 밖의 멱등성)은 여전히 운영자가 채워야 합니다. 위 12항목 중 1·3·9·10·11이 채워지면 다음 장애 때 "프로듀서가 느리다"와 "Kafka가 데이터를 잃었다"를 구분하는 데 오래 걸리지 않을 것입니다.
