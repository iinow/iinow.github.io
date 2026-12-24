---
layout: post
title: "Kafka Schema Registry와 이벤트 스키마 진화 실무 설계 — Avro·Protobuf 호환성, Subject 전략, Spring Kafka까지"
summary: "Schema Registry 8.4.1과 Apicurio 3.4.1 기준으로 Wire Format, 호환성 모드 7종, Avro·Protobuf·JSON Schema 진화 규칙, Subject 전략, Spring Kafka 설정과 Data Contracts 마이그레이션을 정리합니다."
image: /img/og/kafka-schema-registry-evolution-design.png
image_alt: "Kafka Schema Registry와 이벤트 스키마 진화 실무 설계 — Avro·Protobuf 호환성, Subject 전략, Spring Kafka까지"
category: 개발
lang: ko
ref: kafka-schema-registry-evolution-design
---

<dl class="facts">
  <div><dt>Confluent SR</dt><dd class="long">8.4.1</dd></div>
  <div><dt>Apicurio</dt><dd class="long">3.4.1</dd></div>
  <div><dt>기본 호환성</dt><dd class="long">BACKWARD</dd></div>
  <div><dt>Wire 헤더</dt><dd class="long">5<small>B</small></dd></div>
</dl>

이벤트를 Kafka로 주고받는 순간, 스키마는 코드 안의 타입이 아니라 생산자와 소비자 사이의 계약이 됩니다. 그런데 이 계약을 관리하지 않으면 필드 이름 하나 바꾸는 배포가 소비자 전체를 멈추게 합니다. 역직렬화기가 예외를 던지는 레코드는 오프셋을 전진시키지 않아 파티션이 영원히 막히고, 예전 메시지와 새 메시지가 뒤섞인 토픽은 리플레이할 때마다 다른 형태로 읽힙니다. Schema Registry는 스키마에 버전과 전역 ID를 붙여 저장하고, 새 버전이 기존 소비자와 호환되는지 등록 시점에 검사하며, 직렬화기와 역직렬화기가 그 ID로 스키마를 찾게 해 주는 장치입니다.

2026년 12월 넷째 주 기준 버전은 이렇습니다. Confluent Platform은 `8.4.1`(2026-11, Kafka 4.4 기반)이 최신 GA이고, Schema Registry를 포함한 8.4에는 **Logical Types**(SQL 타입으로 스키마를 쓰면 Avro·Protobuf·JSON Schema로 변환), 새 **`LOGICAL` 호환성 정책**, 인라인 데이터 품질 규칙, **명시적 topic-subject association**이 들어왔습니다. GitHub에는 다음 라인 `8.5.0` 개발 빌드(`v8.5.0-933`, 2026-12-24)가 올라와 있습니다. 오픈소스 진영의 Apicurio Registry는 `3.4.1`(2026-12-14, Operator 권한 상승 CVE-2026-133354 수정)이 최신이며, 3.4.0(2026-12-10)에서 GitOps 스토리지가 실험 단계를 벗어나 정식 기능이 됐습니다.

이 글은 **Confluent Schema Registry 8.4.1, Apicurio Registry 3.4.1, Spring Boot 4.2.0 / Spring Kafka 4.2.x**를 기준으로, 스키마 진화를 운영에 올리기 전에 정해야 할 설계를 여섯 갈래로 정리합니다.

1. 왜 스키마 레지스트리가 필요한가 — Wire Format과 아키텍처, Confluent와 Apicurio 비교
2. 호환성 모드 7종과 포맷별 진화 규칙 — Avro·Protobuf·JSON Schema, `LOGICAL` 정책, 배포 순서
3. Subject 전략과 다중 이벤트 토픽 — `AssociatedNameStrategy`부터 Schema References, ksqlDB·Flink 트레이드오프
4. Spring Boot 4 / Spring Kafka 실전 설정 — 사전 등록, `use.latest.version` 조합, `ErrorHandlingDeserializer`와 DLT
5. 깨지는 변경을 다루는 법 — Data Contracts의 Domain·Migration Rules vs Inter-topic 마이그레이션
6. 운영 장애 대응과 체크리스트 12항목

## 1. 왜 스키마 레지스트리가 필요한가 — Wire Format과 아키텍처

### 1.1 스키마를 레지스트리 밖에서 관리하면

Kafka 브로커는 메시지의 값을 그대로 바이트로 저장합니다. 프로듀서가 Avro로 직렬화했든 JSON 문자열을 넣었든 브로커는 관여하지 않고, 소비자가 같은 규칙으로 읽어야만 데이터가 의미를 가집니다. 여기서 스키마를 코드·위키·배포 노트에만 두면 세 가지가 무너집니다.

- **호환성 검증이 없다.** 누군가 `customerId` 필드를 `customer_id`로 바꿔 배포하면 등록 단계에서 막아 줄 곳이 없습니다. 소비자는 새 메시지에서 필드를 찾지 못하거나(기본값이 없으면 예외), 구 메시지에서 새 필드를 읽지 못합니다.
- **메시지마다 스키마를 실어야 한다.** 스키마를 페이로드에 넣으면 메시지 크기가 커지고, 쓰지 않으면 소비자가 어느 버전으로 읽어야 할지 알 수 없습니다. 스키마 진화의 원칙(Avro의 Schema Resolution, Protobuf의 필드 번호)은 "쓰인 스키마"와 "읽는 스키마"를 알아야 성립합니다.
- **이력과 소유권이 없다.** 어떤 토픽이 어떤 스키마를 거쳤는지, 누가 바꿨는지, 예전 메시지를 어떤 스키마로 읽어야 하는지 알 수 없습니다. 장애가 나면 로그를 뒤져 추측해야 합니다.

Schema Registry는 세 가지를 제공합니다. **subject**라는 이름으로 스키마 버전 이력을 관리하고, 각 버전에 전역 고유한 **schema ID**를 부여하며, 새 버전이 등록될 때 subject에 설정된 **호환성 규칙**을 검사합니다. 메시지에는 스키마 전체 대신 5바이트(또는 ID 하나)만 들어가고, 소비자는 그 ID로 레지스트리에서 스키마를 꺼내 역직렬화합니다. 메시지 브로커와 큐 선택의 큰 그림은 [메시지 큐 비교 — Kafka·RabbitMQ·SQS 실무 설계](/posts/message-queue-kafka-rabbitmq-sqs-design/)에서 이어서 볼 수 있습니다.

### 1.2 Wire Format — 매직 바이트 `0x00` + 4바이트 Schema ID

Confluent 직렬화기의 기본 와이어 포맷은 5바이트 접두사로 시작합니다.

| 바이트 | 영역 | 내용 |
|---|---|---|
| 0 | 매직 바이트 | 포맷 버전. 현재는 항상 `0x00` |
| 1~4 | Schema ID | 레지스트리가 부여한 부호 없는 4바이트 정수, 빅엔디언 |
| 5~ | Payload | Avro 바이너리, Protobuf, JSON Schema 등 포맷별 본문 |

예를 들어 schema ID가 10이면 메시지 앞 5바이트는 `00 00 00 00 0A`가 됩니다. Protobuf는 여기에 더해 스키마 ID와 본문 사이에 **메시지 인덱스 목록**(하나의 스키마 파일 안 여러 메시지 중 어느 것인지 가리키는 varint 목록)을 끼워 넣습니다. 소비자는 첫 바이트가 `0x00`인지 확인하고, 다음 4바이트에서 ID를 읽어 `GET /schemas/ids/{id}`로 스키마를 가져온 뒤(캐시) 역직렬화합니다.

최근에는 접두사를 쓰지 않는 **헤더 방식**도 생겼습니다. Confluent Cloud와 최신 클라이언트(Java `8.1.1`+, Python·Go·.NET `2.13.0`+, JavaScript `1.8.0`+)에서 `value.schema.id.serializer`를 `HeaderSchemaIdSerializer`로 바꾸면, 페이로드는 그대로 두고 `__value_schema_id` 헤더에 `0x01` + 16바이트 스키마 GUID를 씁니다. 디시리얼라이저(`DualSchemaIdDeserializer` 기본값)는 헤더를 먼저 보고 없으면 접두사로 폴백하므로, **컨슈머를 먼저 올리고 프로듀서를 나중에 바꾸면** 무중단으로 전환할 수 있습니다. 기존 5바이트 포맷을 완전히 대체하는 것은 아니고, 레거시 소비자가 많은 토픽에 점진적으로 도입하는 옵션입니다.

### 1.3 직렬화와 역직렬화 흐름

```mermaid
sequenceDiagram
  participant P as Producer
  participant SR as Schema Registry
  participant K as Kafka Broker
  participant C as Consumer
  P->>SR: 스키마 등록 요청
  SR-->>P: 호환성 검사 통과 후 schema ID 반환
  P->>P: 0x00 + 4바이트 ID + 페이로드 직렬화
  P->>K: 메시지 전송
  K-->>C: 메시지 배달
  C->>C: 매직 바이트 확인 후 ID 추출
  C->>SR: GET /schemas/ids/id
  SR-->>C: 스키마 반환
  C->>C: 스키마로 역직렬화
```

여기서 중요한 특성이 두 가지 있습니다. 첫째, **스키마 ID는 subject가 아니라 전역입니다.** 같은 스키마 내용을 두 subject에 등록하면 같은 ID를 공유합니다. 둘째, **스키마 조회는 캐시됩니다.** 한 번 받은 스키마는 클라이언트가 메모리에 들고 있으므로 레지스트리가 잠시 죽어도 이미 캐시된 스키마로는 메시지를 주고받을 수 있습니다. 대신 새 버전 등록, 캐시에 없는 ID 조회, 새로운 프로듀서·컨슈머 기동은 레지스트리가 필요합니다. 레지스트리를 Kafka와 같은 클러스터 안에 두더라도 가용성과 타임아웃, 캐시 TTL을 별도로 설계해야 하는 이유입니다.

### 1.4 Confluent Schema Registry vs Apicurio Registry

| 항목 | Confluent Schema Registry 8.4.1 | Apicurio Registry 3.4.1 |
|---|---|---|
| 라이선스 | Confluent Community License. 기본 기능은 무료, RBAC·Schema Linking·브로커 Schema ID Validation·Data Contracts는 Enterprise | Apache 2.0 |
| 저장 단위 | subject (`<topic>-value` 등) | artifact(group + artifactId), ccompat API에서 subject로 노출 |
| API | 자체 REST(`/subjects`, `/schemas/ids/{id}`, `/config`) | v3 네이티브 API + Confluent 호환 API `/apis/ccompat/v7`·`/v8` 정식 지원 |
| 기본 와이어 포맷 | `0x00` + 4바이트 schema ID + 페이로드 | 페이로드 `0x00` + 4바이트 contentId(`apicurio.registry.headers.enabled` 기본 false). Avro는 Confluent와 호환되지만 Protobuf는 기본이 type reference라 `send-type-ref=false`, `send-indexes=true`를 줘야 Confluent와 호환 |
| 기본 호환성 | `BACKWARD`, 등록 시 항상 강제 | ccompat 호환성 검사 엔드포인트 기본 `BACKWARD`. 등록 시에는 `PUT /config`로 규칙을 명시하기 전까지 강제하지 않음 |
| 최근 변화 | 8.4: Logical Types, `LOGICAL` 정책, 인라인 데이터 품질 규칙, 명시적 topic-subject association | 3.4.0: GitOps 스토리지 정식화, compatibility group 실제 적용(이전에는 무시), JSON Schema 2019-09·2020-12 검사 |

Apicurio의 **GitOps 스토리지**(3.4.0에서 실험 해제)는 데이터를 Git 저장소의 `*.registry.yaml` 파일로 선언하고 사이드카가 로컬 클론을 갱신하면 레지스트리가 주기적으로 감지해 비활성 인메모리 DB에 적재·검증한 뒤 blue-green으로 원자적 교체합니다. 데이터는 Git에서 레지스트리로 한 방향으로만 흐르고 변경 API 호출은 `409`로 거절됩니다. 스키마 변경을 PR 리뷰와 CI를 거치게 하고 싶고 외부 DB를 운영하지 않으려는 팀에 맞습니다. 다만 데이터 포맷 `v0`는 deprecated이고 `v1`이 현재 형식이며, 검색 인덱싱·일부 API 동등성은 아직 제한이 남아 있습니다.

### 1.5 브로커 검증과 클라이언트 직렬화의 역할

스키마 강제는 두 지점에서 일어나고, 서로 대체하지 않습니다.

- **클라이언트 직렬화 시점**: 직렬화기가 스키마를 등록하거나 조회하고, 등록 시 레지스트리가 호환성을 검사합니다. 잘못된 데이터 품질 규칙(Data Contracts)도 이때 실행됩니다.
- **브로커 Schema ID Validation**: Confluent Server(Enterprise, 30일 체험 가능)에서 토픽별로 `confluent.value.schema.validation=true` / `confluent.key.schema.validation=true`를 켜면 브로커가 메시지의 와이어 포맷에서 schema ID를 읽어, 해당 토픽의 subject 전략에 맞는 유효한 subject 아래에 그 ID가 있는지 확인합니다. **페이로드 내용 자체는 검사하지 않습니다.** null 키나 값(tombstone)은 통과하고, 배치에서 하나라도 잘못되면 배치 전체를 버립니다. 최대 schema ID와의 격차 허용 범위 `confluent.missing.id.query.range` 기본값은 `200`이며, 기본 전략은 `AssociatedNameStrategy`(연결이 없으면 `TopicNameStrategy`)입니다.

함정이 하나 있습니다. **토픽에 설정한 subject 전략은 클라이언트로 전파되지 않습니다.** 브로커 검증용 `confluent.value.subject.name.strategy`와 프로듀서·컨슈머의 `value.subject.name.strategy`를 따로 맞춰야 하고, 브로커는 association 결과를 `confluent.association.cache.ttl.sec`(기본 300초)만큼 캐시하므로 association을 나중에 바꾸면 최대 5분 뒤에 반영됩니다. 브로커 검증을 켜지 않았더라도 소비자 쪽에서 역직렬화 예외가 파티션을 막지 않도록 `ErrorHandlingDeserializer`와 DLT를 준비하는 것은 [Kafka 컨슈머 재시도와 DLQ 실무 설계](/posts/kafka-consumer-retry-dlq-design/)의 주제입니다.

## 2. 호환성 모드 7종과 포맷별 진화 규칙

### 2.1 호환성 모드 7종

호환성 모드는 "새 스키마로 읽을 수 있는 데이터의 범위"를 정합니다. Confluent Schema Registry의 기본값은 **`BACKWARD`**이며 `BACKWARD_TRANSITIVE`가 아닙니다.

| 모드 | 새 스키마가 읽을 수 있는 데이터 | 통과하는 대표 변경 | 클라이언트 배포 순서 |
|---|---|---|---|
| `BACKWARD` | 새 스키마 ← 직전 버전이 쓴 데이터 | 필드 삭제, 기본값 있는 필드 추가 | 컨슈머 먼저 |
| `BACKWARD_TRANSITIVE` | 새 스키마 ← 모든 이전 버전이 쓴 데이터 | 위 변경을 전체 이력에 대해 | 컨슈머 먼저 |
| `FORWARD` | 직전 버전 스키마 ← 새 스키마가 쓴 데이터 | 필드 추가, 필드 삭제(기본값 있는 경우) | 프로듀서 먼저 |
| `FORWARD_TRANSITIVE` | 모든 이전 버전 스키마 ← 새 스키마가 쓴 데이터 | 위 변경을 전체 이력에 대해 | 프로듀서 먼저 |
| `FULL` | 양방향(직전 버전 기준) | 기본값 있는 선택 필드 추가·삭제 | 어느 쪽이든 |
| `FULL_TRANSITIVE` | 양방향(모든 이전 버전 기준) | 위 변경을 전체 이력에 대해 | 어느 쪽이든 |
| `NONE` | 검사 안 함 | 모두 | 제약 없음 |

Confluent 문서가 기본값을 `BACKWARD`로 두는 이유는 **컨슈머를 토픽 처음까지 되감아 다시 읽을 수 있어야** 하기 때문입니다. `FORWARD`는 "앞으로 생길 모든 변경"을 미리 예상해야 하고, 실제로 Protobuf에서는 새 메시지 타입 추가가 forward-compatible하지 않아 문서는 Protobuf에 `BACKWARD_TRANSITIVE`를 권장합니다. Kafka Streams는 `BACKWARD`만 지원합니다.

`*_TRANSITIVE`는 언제 쓰나. 소비자가 리플레이를 하거나, 여러 소비자가 서로 다른 버전 뒤처져 있거나, 한 번에 여러 버전을 건너뛰는 배포가 가능하다면 직전 버전만 비교하는 모드로는 부족합니다. 새 스키마가 "직전 버전과는 호환되는데 3버전 전 데이터는 못 읽는" 경우가 생기기 때문입니다. 반대로 모든 이력과 비교하면 사소한 필드 삭제도 누적되어 진화가 막힐 수 있어, 변경 이력이 짧고 리플레이가 없는 토픽은 `BACKWARD`도 충분합니다.

### 2.2 Avro 진화 규칙

| 허용 변경 | BW | FW | Full |
|---|---|---|---|
| 선택(optional) 필드 추가 | ✔ | ✔ | ✔ |
| 선택 필드 삭제 | ✔ | ✔ | ✔ |
| 필수(required) 필드 추가 | | ✔ | |
| 필수 필드 삭제 | ✔ | | |
| union 분기 추가 | ✔ | | |
| union 분기 삭제 | | ✔ | |
| 스칼라 타입 확장(int→long→float→double, string↔bytes) | ✔ | | |
| 스칼라 타입 축소 | | ✔ | |

Avro는 reader 스키마와 writer 스키마를 대조해 필드를 해석합니다(Schema Resolution). **"선택 필드"는 기본값이 있거나 null을 허용하는 필드**입니다. 필드를 추가할 때는 기본값을 주거나 union의 첫 번째 분기와 `default`를 일치시켜야 합니다.

```json
{
  "name": "couponCode",
  "type": ["null", "string"],
  "default": null
}
```

`["null", "string"]`에서 `default`가 `null`이면 null이 첫 번째 분기라 유효하지만, `["string", "null"]`에 `"default": null`을 주면 Avro가 "기본값이 첫 번째 분기와 맞지 않는다"며 스키마를 거부합니다. 필수 필드를 기본값 없이 추가하면 새 스키마로 옛 데이터를 읽을 수 없어 **Backward 불가, Forward만 가능**합니다. 반대로 필수 필드를 삭제하면 옛 데이터에만 있는 값을 새 스키마가 무시하므로 Backward는 되지만, 옛 소비자가 새 데이터에서 그 필드를 찾지 못해 Forward는 아닙니다.

이름도 계약의 일부입니다. Avro 네임스페이스나 레코드 이름 변경은 완전히 다른 스키마로 취급되며, `specific.avro.reader=true`로 생성 클래스를 쓰는 컨슈머에서는 클래스 매핑도 깨집니다. 이름을 바꿔야 한다면 Avro `aliases`를 함께 맞추고, 생성 클래스의 패키지도 같이 배포할 계획을 세웁니다.

### 2.3 Protobuf 진화 규칙

| 허용 변경 | BW | FW | Full |
|---|---|---|---|
| 선택 필드 추가(`optional` 등) | ✔ | ✔ | ✔ |
| 선택 필드 삭제 | ✔ | ✔ | ✔ |
| 필수 필드 추가 | | | |
| 필수 필드 삭제 | ✔ | | |
| oneof 분기 추가 | ✔ | | |
| oneof 분기 삭제 | | ✔ | |
| 스칼라 타입 확장 | ✔ | ✔ | ✔ |
| 스칼라 타입 축소 | ✔ | ✔ | ✔ |

Protobuf의 정체성은 필드 이름이 아니라 **필드 번호**입니다. 이름 변경은 와이어에 영향이 없지만, 번호를 바꾸거나 삭제된 번호를 재사용하면 옛 데이터가 다른 필드로 해석됩니다. 삭제한 필드는 번호와 이름을 `reserved`로 묶어 두는 것이 Protobuf 공식 문서의 권고입니다. Confluent Schema Registry는 transitive 검사를 할 수 있어 삭제 시 `reserved`를 요구하지는 않지만, 다른 도구가 같은 스키마를 보거나 transitive 모드를 쓰지 않는다면 `reserved`가 안전장치가 됩니다.

`oneof`에는 별도 규칙이 있습니다. oneof에서 필드를 제거하는 것은 backward-incompatible이고, 기존 필드를 oneof 안으로 옮기는 것도 새 oneof에 단일 필드만 옮기는 경우가 아니면 backward-incompatible입니다. proto3의 `optional`은 명시적 존재(presence)를 표현하므로 "선택 필드"에 해당하며, 추가와 삭제가 모두 Full 호환입니다. 참고로 다른 구현체 중에는 Protobuf에서 `FORWARD`·`FORWARD_TRANSITIVE`를 검증하지 않는 곳도 있으므로, Confluent 기준 표 하나만 기억하기보다 "Protobuf는 `BACKWARD_TRANSITIVE`"를 기본으로 잡는 편이 안전합니다.

### 2.4 JSON Schema 진화 규칙과 정책

JSON Schema는 다른 정책과 콘텐츠 모델 조합에 따라 규칙이 달라집니다. 정책은 `compatibilityPolicy`로 `STRICT`(기본) 또는 `LENIENT`를, 콘텐츠 모델은 `additionalProperties`로 엽니다(`true` 또는 생략) / 닫습니다(`false`).

| 허용 변경 | LENIENT | STRICT + open | STRICT + closed |
|---|---|---|---|
| 선택 필드 추가 | BW·FW·Full | FW | BW |
| 선택 필드 삭제 | BW·FW·Full | BW | FW |
| 필수 필드 추가 | FW | FW | 불가 |
| 필수 필드 삭제 | BW | BW | 불가 |
| union/oneof 분기 추가 | BW | BW | BW |
| union/oneof 분기 삭제 | FW | FW | FW |
| 스칼라 타입 확장 | BW | BW | BW |
| 스칼라 타입 축소 | FW | FW | FW |

이유는 콘텐츠 모델의 비대칭성입니다. **열린 모델**은 프로듀서가 모르는 속성을 보낼 수 있으므로 선택 필드 추가는 Forward만 되고, **닫힌 모델**은 정의에 없는 속성을 거부하므로 선택 필드 추가는 Backward만 됩니다. 그래서 JSON Schema는 Avro·Protobuf처럼 선택 필드 추가·삭제를 동시에 Full로 만들기 어렵습니다. `LENIENT` 정책은 "프로듀서는 스키마를 닫힌 모델처럼, 컨슈머는 열린 모델처럼 동작한다"는 견고성 원칙(Robustness Principle)을 가정해 선택 필드 추가·삭제를 Full로 허용하지만, union 분기 추가는 여전히 Full이 아닙니다.

Confluent Platform 8.4에서는 세 번째 정책 **`LOGICAL`**이 추가됐습니다. JSON Schema에서는 `STRICT` 규칙을 적용하고, Avro·Protobuf·JSON Schema 모두에 Flink나 Iceberg가 스키마를 SQL 타입으로 매핑할 때 데이터를 망가뜨리는 변경을 추가로 막습니다(예: Avro `long`→`double`, Protobuf `int32`→`int64` 확장을 `FULL`에서 거부, JSON Schema `integer`→`number`, self-referencing 타입 거부). `LOGICAL`은 `FORWARD`·`FORWARD_TRANSITIVE`와 항상 충돌하고(첫 등록 뒤 모든 새 버전 거부), `NONE`과 결합하면 오류 코드 `42203`으로 거부됩니다. 전역으로 켜기 전에 `GET /config/{subject}?defaultToGlobal=true`로 상속받는 subject를 확인해, 각 subject의 `compatibilityPolicy`를 지금 상속받는 정책으로 명시해 두어야 합니다. 호환성 정책과 함께 API 버전 관리의 원칙은 [API 버전 관리와 하위 호환성 실무 설계](/posts/api-versioning-backward-compatibility-design/)와 [gRPC 실무 설계](/posts/grpc-production-design/)에서 같은 맥락으로 이어집니다.

### 2.5 호환성 모드별 배포 순서

```mermaid
flowchart TB
  subgraph BW["BACKWARD · 새 스키마가 옛 데이터를 읽음"]
    direction TB
    A1["1. CI에서 새 스키마 등록"] --> A2["2. 컨슈머를 새 스키마로 배포"] --> A3["3. 프로듀서를 새 스키마로 배포"]
  end
  subgraph FW["FORWARD · 옛 스키마가 새 데이터를 읽음"]
    direction TB
    C1["1. CI에서 새 스키마 등록"] --> C2["2. 프로듀서를 새 스키마로 배포"] --> C3["3. 컨슈머를 새 스키마로 배포"]
  end
  subgraph FULL["FULL · 양방향 호환"]
    direction TB
    D1["1. CI에서 새 스키마 등록"] --> D2["2. 프로듀서·컨슈머<br/>어느 쪽부터 배포해도 됨"]
  end
```

배포 순서를 틀리면 스키마는 호환되는데도 장애가 납니다. `BACKWARD`에서 프로듀서를 먼저 올리면 구 스키마 컨슈머가 새 데이터를 읽어야 하는데, `BACKWARD`는 그 방향을 보장하지 않습니다. 반대로 `FORWARD`에서 컨슈머를 먼저 올리면 새 스키마 컨슈머가 옛 데이터를 읽지 못할 수 있고요. 호환성 모드 변경은 `PUT /config`(전역) 또는 `PUT /config/{subject}`로 하며, REST 호출은 설정 파일의 전역 값을 덮어씁니다.

## 3. Subject 전략과 다중 이벤트 토픽

### 3.1 Subject와 스키마 ID

**subject**는 호환성 검사와 버전 이력의 단위입니다. 새 스키마가 등록되면 subject 안에서 버전이 1씩 올라가고 새 schema ID를 받습니다. 설정은 subject별로 덮어쓸 수 있어, 전역은 `BACKWARD`로 두고 특정 토픽만 `FULL_TRANSITIVE`로 운영하는 식이 가능합니다. 토픽 이름과 subject 이름을 어떻게 연결할지는 **Subject Name Strategy**가 정합니다.

### 3.2 네 가지 Subject Name Strategy

| 전략 | subject 이름 | 호환성 검사 범위 | 특징 |
|---|---|---|---|
| `AssociatedNameStrategy` | 토픽에 명시적으로 연결한 subject. 연결이 없으면 fallback(기본 `TopicNameStrategy`) | 연결된 subject | 8.3.0+ Java 클라이언트 기본. 연결이 subject 삭제를 막아 줌 |
| `TopicNameStrategy` | `<topic>-key`, `<topic>-value` | 토픽 전체(모든 레코드 타입) | 기본 fallback. 토픽당 스키마 1개 전제 |
| `RecordNameStrategy` | 정규화된 레코드 이름(FQN) | 같은 레코드 이름의 모든 토픽 | 토픽에 여러 이벤트 타입, 토픽 간 격리 없음 |
| `TopicRecordNameStrategy` | `<topic>-<정규화된 레코드 이름>` | 토픽 안 레코드 타입별 | 토픽에 여러 이벤트 타입, 토픽마다 독립 진화 |

**`AssociatedNameStrategy`**는 Confluent Platform 8.4의 **명시적 topic-subject association**을 쓰는 전략입니다. 토픽 설정 `confluent.value.association` / `confluent.key.association`으로 subject를 직접 연결하면, 새 토픽이 기존 subject의 스키마를 재사용할 수 있고 토픽이 그 subject를 쓰는 동안 subject 삭제가 막힙니다. 지원 클라이언트(Java Confluent 직렬화기 8.3.0+, 패치 버전 8.0.4·8.1.2·8.2.2, `kafka-clients` 4.1.0+, Python/Go 2.14.0+, Node.js 1.9.0+, .NET 2.14.0+)에서는 이 전략이 기본값이고, 연결이 없으면 `subject.name.strategy.fallback.type`에 따라 `TOPIC`(기본)·`RECORD`·`TOPIC_RECORD`·`NONE`으로 폴백합니다. 함정은 **구버전 클라이언트**입니다. 8.3.0 미만 Java 클라이언트는 association을 읽지 않고 토픽 이름으로 subject를 만들어, 예컨대 연결된 subject `Customer` 대신 `customer-signups-value`를 새로 등록해 같은 스키마의 subject가 두 개로 갈라집니다.

`TopicNameStrategy`는 가장 단순하고 ksqlDB가 유일하게 지원하는 전략입니다. `RecordNameStrategy`는 레코드 타입이 다른 이벤트를 한 토픽에 모을 수 있지만 "토픽에는 이 타입만"이라는 제약이 사라져 이벤트 타입이 무한정 늘 수 있고, 같은 레코드 이름이면 모든 토픽이 같은 버전 이력을 공유합니다. `TopicRecordNameStrategy`는 그 제약을 토픽 안으로 좁혀 토픽마다 다른 버전을 허용합니다. Replicator로 토픽 이름을 바꿔 복제할 때 `RecordNameStrategy`만 기존 subject를 재사용할 수 있다는 차이도 있습니다.

### 3.3 Strategy 선택 구조

```mermaid
flowchart TB
  V["value.subject.name.strategy"] --> T["TopicNameStrategy<br/>subject = topic-value"]
  V --> R["RecordNameStrategy<br/>subject = com.shop.OrderCreated"]
  V --> TR["TopicRecordNameStrategy<br/>subject = orders-com.shop.OrderCreated"]
  T --> T1["토픽당 스키마 1개<br/>ksqlDB · 기본 파이프라인"]
  R --> R1["레코드명 전역으로 호환성 검사<br/>토픽에 여러 이벤트 타입"]
  TR --> TR1["토픽 안에서 레코드별 검사<br/>토픽마다 다른 버전 허용"]
```

### 3.4 다중 이벤트 토픽과 Schema References

한 토픽에 `OrderCreated`, `OrderShipped`처럼 여러 이벤트를 담는 설계는 이벤트 소싱·도메인 이벤트 스트림에서 흔합니다([이벤트 소싱과 CQRS 실무 설계](/posts/event-sourcing-cqrs-production-design/)). 선택지는 세 가지입니다.

1. **RecordNameStrategy / TopicRecordNameStrategy** — 이벤트 타입별로 독립 진화. 토픽-타입 제약이 사라지므로 토픽에 어떤 타입이든 들어갈 수 있고, 다운스트림 도구가 subject 이름을 알아야 합니다.
2. **Schema References + 래퍼 스키마** — 공통 래퍼 레코드가 이벤트 레코드들을 참조(union 또는 oneof)하고, `TopicNameStrategy` 하나로 토픽-스키마 제약을 유지합니다. Schema References는 Confluent Platform 5.5.0+와 Confluent Cloud에서 Avro·Protobuf(`import`)·JSON Schema(`$ref`) 모두 지원합니다. 이벤트 타입이 유한하고 ksqlDB·Flink가 소비한다면 이 방법이 안전합니다. 다만 Avro·JSON Schema 직렬화기에서는 최상위 union·oneof에 대해 자동 등록이 안 되므로 `auto.register.schemas=false`와 `use.latest.version=true`가 필요합니다.
3. **토픽당 단일 이벤트** — 가장 단순하고 도구 호환이 좋습니다.

**ksqlDB**는 `TopicNameStrategy`만 쓰고 토픽 안 여러 스키마를 지원하지 않습니다. **Flink SQL**은 Schema References + `TopicNameStrategy`를 가장 권장하며, `RecordNameStrategy`·`TopicRecordNameStrategy` 토픽은 처음에 `VARBINARY` 테이블로 추론되므로 `ALTER TABLE ... SET ('value.format'='avro-registry', 'value.avro-registry.subject-names'='com.example.OrderEvent;com.example.ShipmentEvent')`처럼 subject 이름 목록을 직접 지정해야 합니다. 이때 각 항목은 등록된 subject 이름이자 스키마 안 정규화된 레코드 이름과 정확히 일치해야 하고, `TopicRecordNameStrategy`라면 토픽 이름 접두사까지 붙여야 합니다.

### 3.5 어떤 전략을 고를까

기본은 `TopicNameStrategy`입니다. 8.3.0+ 클라이언트와 8.4 레지스트리에서는 기본값이 `AssociatedNameStrategy`지만 association이 없는 토픽에서는 `TopicNameStrategy`로 폴백하므로 동작이 같습니다. 여기에 명시적 association을 추가하면 subject 삭제 보호와 subject 재사용을 얻을 수 있으니, 새로 쓰는 토픽은 association을 만드는 것을 권합니다. 토픽 하나에 이벤트 타입이 여러 개라면 ksqlDB·Flink 호환이 필요한지 먼저 확인해 references + 래퍼를 우선 고려하고, 아니면 `TopicRecordNameStrategy`를 씁니다.

## 4. Spring Boot 4 / Spring Kafka 실전 설정과 함정

### 4.1 버전과 의존성

2026년 12월 기준 Spring Boot `4.2.0`(2026-11-19), Spring for Apache Kafka `4.2.0`(2026-11-19, `kafka-clients` 4.4.0, Spring Framework 7.1)과 패치 `4.2.1`이 최신 라인입니다. **Confluent 직렬화기는 Spring Boot에 포함되지 않습니다.** `io.confluent:kafka-avro-serializer`(또는 `kafka-protobuf-serializer`, `kafka-json-schema-serializer`)를 별도 의존성으로 넣고 레지스트리 8.4.x와 버전을 맞춥니다. Spring Boot의 Kafka 자동 구성은 `spring.kafka.properties`(공통)와 `spring.kafka.producer.properties` / `spring.kafka.consumer.properties`를 그대로 Kafka 클라이언트 설정에 넘기므로, Confluent 속성도 이 아래에 둡니다.

### 4.2 application.yml 예시

```yaml
spring:
  kafka:
    bootstrap-servers: kafka:9092
    properties:
      schema.registry.url: http://schema-registry:8081
    producer:
      key-serializer: org.apache.kafka.common.serialization.StringSerializer
      value-serializer: io.confluent.kafka.serializers.KafkaAvroSerializer
      properties:
        auto.register.schemas: false
        use.latest.version: true
        latest.compatibility.strict: true
    consumer:
      group-id: order-events
      auto-offset-reset: earliest
      key-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      value-deserializer: org.springframework.kafka.support.serializer.ErrorHandlingDeserializer
      properties:
        spring.deserializer.key.delegate.class: org.apache.kafka.common.serialization.StringDeserializer
        spring.deserializer.value.delegate.class: io.confluent.kafka.serializers.KafkaAvroDeserializer
        specific.avro.reader: true
```

### 4.3 `auto.register.schemas`·`use.latest.version`·`latest.compatibility.strict` 조합

세 설정은 함께 봐야 합니다. Confluent 문서의 동작 표를 운영 관점으로 정리하면 이렇습니다.

| `auto.register.schemas` | `use.latest.version` | `latest.compatibility.strict` | 동작 |
|---|---|---|---|
| `true`(기본) | 아무 값 | 아무 값 | 객체에서 스키마를 유도해 등록 시도. 다른 두 설정을 덮어씀 — 개발 환경용 |
| `false` | `true` | `false` | subject의 최신 버전을 그대로 써서 직렬화. 호환성 검사 없음 |
| `false` | `true` | `true`(기본) | 최신 버전이 객체 스키마와 backward 호환인지 검사하고, 실패하면 예외 |
| `false` | `false`(기본) | 아무 값 | 객체에서 유도한 스키마로 기존 ID를 조회. 클라이언트 스키마가 등록본과 미세하게 다르면 `Schema not found` |

운영 권장 조합은 **CI/CD 사전 등록 + `auto.register.schemas=false`**입니다. 프로듀서가 런타임에 새 스키마를 만들어 등록하지 못하게 막으면, 호환성 검사는 빌드 파이프라인에서 실패하고 배포가 막힙니다. 이때 `use.latest.version=true`로 두면 직렬화기가 객체 스키마 대신 subject의 최신 등록본을 사용합니다. `latest.compatibility.strict`를 `false`로 낮추는 것은 문서가 권하는 특수한 경우(예: Protobuf의 `google.protobuf.Timestamp`가 클라이언트에서 `.google.protobuf.Timestamp`로 앞 점이 붙어 다르게 만들어지는 미세 차이, Schema References 조합)에 한정하고, 이유를 주석이나 ADR에 남깁니다.

### 4.4 CI/CD에서 호환성 검사와 사전 등록

배포 전에 호환성 검사만 하고 등록은 별도 단계로 두면 실패가 깔끔합니다.

```bash
# 등록하지 않고 호환성만 검사한다
curl -sS -X POST \
  -H "Content-Type: application/vnd.schemaregistry.v1+json" \
  --data '{"schemaType":"AVRO","schema":"..."}' \
  'http://schema-registry:8081/compatibility/subjects/orders-value/versions/latest?verbose=true'
```

응답의 `is_compatible`가 `false`면 `messages`에 위반 사유가 들어옵니다. Confluent Schema Registry Maven 플러그인의 `schema-registry:test-compatibility` 골과 `schema-registry:register` 골로 같은 검사를 빌드에 넣을 수도 있습니다. 통과한 뒤 `POST /subjects/{subject}/versions`로 등록합니다. 프로듀서 애플리케이션에는 등록 권한을 주지 않고, CI만 등록하게 하는 것이 핵심입니다. 검사 대상 버전도 함께 봅니다. 호환성은 `.../versions/latest`(최신 1개) 또는 `.../versions`(전체 이력, transitive) 중 어느 쪽으로 검사할지가 모드와 맞아야 합니다.

### 4.5 역직렬화 함정과 DLT

- **`specific.avro.reader=true`** — 기본값은 `false`라서 `GenericRecord`가 반환됩니다. `@KafkaListener` 파라미터를 생성 클래스로 받으면 `ClassCastException`이 납니다. Protobuf는 `specific.protobuf.value.type`(또는 JSON Schema의 구체 타입)을 지정합니다.
- **`ErrorHandlingDeserializer`** — 실패한 레코드를 `null` 값과 `springDeserializerExceptionValue` 헤더로 바꿔 `poll`을 계속 진행시킵니다. 레코드 리스너는 이 헤더를 보고 리스너 메서드를 부르지 않고 에러 핸들러로 넘깁니다. 배치 리스너에서는 실패 레코드가 리스트 안에 `null` 값으로 들어오므로 직접 확인해야 합니다.
- **DLT와 바이트 페이로드** — `DefaultErrorHandler` + `DeadLetterPublishingRecoverer`로 `<topic>.DLT`(Spring Kafka 3.3부터 기본 접미사 `-dlt`)로 보낼 때, 역직렬화 실패 레코드의 값은 `byte[]`입니다. DLT 프로듀서의 밸류 직렬화기가 원본 바이트를 통과시키도록 `DelegatingByTypeSerializer` 등을 쓰지 않으면 DLT 기록 자체가 실패합니다. 자세한 구성은 [Kafka 컨슈머 재시도와 DLQ 실무 설계](/posts/kafka-consumer-retry-dlq-design/)에 정리해 두었습니다.
- **스키마 ID 삭제** — 역직렬화기는 `use.latest.version=true`여도 메시지에 박힌 schema ID를 먼저 조회합니다. 문서가 명시하듯 그 ID가 삭제됐으면 `Schema not found`로 역직렬화가 실패합니다. 보존 중인 토픽의 subject·스키마를 하드 삭제하지 마세요.
- **레지스트리 장애** — 스키마는 클라이언트에 캐시되므로 이미 캐시된 조회는 버팁니다. 새 프로듀서·컨슈머 기동, 새 버전 등록, 캐시 TTL(`latest.cache.ttl.sec`) 만료 후 재조회는 레지스트리를 기다립니다. 레지스트리 지연이 애플리케이션 기동을 막지 않도록 타임아웃과 재시도를 따로 봅니다.

### 4.6 Spring Kafka 4.2에서 챙길 변화

DLT·재시도와 직접 겹치는 것으로 `DefaultErrorHandler`·`DefaultAfterRollbackProcessor`에 `maxRecoveryFailures`가 생겨 recoverer가 계속 예외를 던질 때(예: DLT 토픽 사용 불가) 무한 재전달을 멈출 수 있습니다. 종료 시 비동기 결과를 `shutdownTimeout`까지 기다렸다가 오프셋을 커밋하는 `awaitAsyncResultsOnStop` 컨테이너 속성도 추가됐습니다. 또 배치·비배치 리스너 관측 지표의 태그가 같아져 기존 Prometheus 대시보드·기록 규칙의 태그를 조정해야 할 수 있습니다.

## 5. 깨지는 변경을 다루는 법 — Data Contracts vs Inter-topic 마이그레이션

### 5.1 호환성 모드로 감당할 수 없는 변경

필드 이름 변경, 의미가 달라진 타입 변경, 이벤트 분할·병합처럼 호환성 규칙으로는 통과시킬 수 없는 변경이 있습니다. 여기서는 버전을 올리고 **구·신 소비자가 같은 토픽을 동시에 읽게** 하거나 **토픽 자체를 새로** 만드는 두 갈래를 고릅니다.

### 5.2 Inter-topic 마이그레이션

새 토픽(`orders.v2`)을 만들고 구 토픽의 데이터를 변환해 채운 뒤, 소비자를 새 토픽의 정확한 오프셋으로 옮기는 방식입니다. 브리지 구현은 두 가지가 일반적입니다.

- **애플리케이션 이중 쓰기 또는 Outbox**: 구·신 스키마로 둘 다 발행합니다. 이중 쓰기 원자성은 [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)의 outbox 테이블과 릴레이로 해결합니다.
- **CDC로 데이터 원천에서 새 토픽으로**: 데이터베이스 변경을 [CDC Debezium PostgreSQL 실무 설계](/posts/cdc-debezium-postgresql-production-design/)로 읽어 새 토픽에 변환 적재합니다.

어려운 부분은 전환 시점입니다. 두 토픽의 오프셋을 대응시켜 소비자가 누락 없이 정확히 같은 지점에서 새 토픽을 시작하게 하고, 문제가 생기면 같은 지점으로 되돌아갈 수 있어야 합니다. 완전히 격리되는 대신 운영 부담과 전환 위험이 큽니다. 어떤 레지스트리를 쓰든, 심지어 레지스트리가 없어도 쓸 수 있는 방법입니다.

### 5.3 Data Contracts의 Migration Rules와 Domain Rules

Confluent Schema Registry의 **Data Contracts**는 7.4+에서 같은 토픽 안에서 깨지는 변경을 선언적으로 옮기는 **Migration Rules**를 제공합니다. 요구 사항이 분명합니다. **Confluent Enterprise 또는 Confluent Cloud의 Stream Governance Advanced 패키지**에서만 동작하고, Community 에디션에는 없습니다. 셀프매니지드에서는 Schema Registry 속성에 `resource.extension.class=io.confluent.kafka.schemaregistry.rulehandler.RuleSetResourceExtension`을 추가해야 합니다.

절차는 이렇습니다.

1. subject 설정에 `compatibilityGroup`을 지정합니다. 예를 들어 스키마 `metadata.properties`에 임의의 키 `application.major.version`을 두고 `compatibilityGroup`을 그 키로 설정하면, 호환성 검사는 같은 값끼리만 비교합니다.
2. 새 메이저 버전 스키마를 `application.major.version: "2"` 메타데이터와 함께 등록합니다. 1→2는 호환되지 않아도 통과합니다.
3. 새 스키마에 `migrationRules`를 붙입니다. `UPGRADE`는 새 컨슈머가 옛 메시지를 읽을 때, `DOWNGRADE`는 옛 컨슈머가 새 메시지를 읽을 때, `UPDOWN`은 둘 다 실행됩니다. 버전이 두 단계 이상 떨어져 있으면 1→2→3처럼 transitive로 적용됩니다.
4. 소비자를 그룹에 고정합니다. `use.latest.with.metadata=application.major.version=2`, `latest.cache.ttl.sec=300`을 주면 해당 그룹의 최신 스키마만 보게 됩니다.

```json
{
  "ruleSet": {
    "migrationRules": [
      {
        "name": "changeSsnToSocialSecurityNumber",
        "kind": "TRANSFORM",
        "type": "JSONATA",
        "mode": "UPGRADE",
        "expr": "$merge([$sift($, function($v, $k) {$k != 'ssn'}), {'socialSecurityNumber': $.'ssn'}])"
      },
      {
        "name": "changeSocialSecurityNumberToSsn",
        "kind": "TRANSFORM",
        "type": "JSONATA",
        "mode": "DOWNGRADE",
        "expr": "$merge([$sift($, function($v, $k) {$k != 'socialSecurityNumber'}), {'ssn': $.'socialSecurityNumber'}])"
      }
    ]
  }
}
```

JSONata 실행기는 `io.confluent:kafka-schema-rules` 의존성을 추가하면 `JSONATA` 타입으로 등록됩니다. Avro·Protobuf·JSON Schema 모두 JSON 표현으로 변환해서 규칙을 적용하는 방식이라, 변환이 없는 포맷도 JSON 수준에서 필드를 옮깁니다. 업그레이드를 모두 끝낸 뒤에는 `DOWNGRADE` 규칙을 뺄 수 있습니다.

**Domain Rules**는 스키마 자체의 품질·변환 규칙입니다. `kind`는 `CONDITION` 또는 `TRANSFORM`, `mode`는 직렬화 시 `WRITE`·역직렬화 시 `READ`·양쪽 `WRITEREAD`입니다. `type`은 공통 표현식 언어 CEL(`CEL`, 필드 단위 `CEL_FIELD`)이나 JSONata 등이고, `onSuccess`·`onFailure`는 기본이 `NONE`·`ERROR`, `WRITEREAD`처럼 두 모드면 쉼표로 두 동작을 적습니다(예: `"NONE,ERROR"`). 메시지 수준 CEL 규칙에는 `message` 변수가 전달되고, 민감 필드는 `confluent:tags: ["PII"]`처럼 태그를 붙여 정책과 연결합니다. 8.4에서는 스키마 본문 안에 인라인 데이터 품질 규칙을 넣을 수 있고, 이 규칙은 클라이언트가 `validation.rules.execution`을 설정했을 때 직렬화 시점에만 실행되며 참조된 스키마에도 적용됩니다(일반 규칙은 루트 스키마에만 실행). 8.4에서 `CEL`·`CEL_FIELD` 실행기에 Decimal·timestamp·Variant 함수도 추가됐습니다.

제약도 알아야 합니다. 규칙은 일반적으로 루트 스키마에만 실행되고(인라인 규칙 예외), Confluent Cloud의 Kafka Connect는 규칙 실행을 지원하지 않습니다. Flink SQL과 ksqlDB는 두 제품 모두 규칙 실행을 지원하지 않고, 비자바 클라이언트는 `DLQ` 동작을 아직 지원하지 않으며 JavaScript·.NET은 Protobuf 마이그레이션 규칙을 지원하지 않습니다. Control Center의 스키마 화면에는 메타데이터·규칙이 표시되지 않습니다.

### 5.4 같은 토픽 안 마이그레이션 흐름

```mermaid
sequenceDiagram
  participant P as Producer v2
  participant T as 같은 토픽 orders
  participant C1 as 구 컨슈머 v1
  participant C2 as 신 컨슈머 v2
  P->>T: v2 스키마로 기록
  T-->>C1: v2 메시지 전달
  C1->>C1: DOWNGRADE 규칙으로 v1 변환
  T-->>C2: 기존 v1 메시지 전달
  C2->>C2: UPGRADE 규칙으로 v2 변환
```

### 5.5 오픈소스·대안 전략 비교

| 전략 | 레지스트리 | 전환 위험 | 비용 | 맞는 경우 |
|---|---|---|---|---|
| Inter-topic 마이그레이션 | 아무거나 | 중간(오프셋 대응·되돌리기) | 구축·운영 부담 큼 | 규칙 실행 기능이 없는 Apicurio·오픈소스 조합, 토픽을 완전히 분리하고 싶음 |
| Migration Rules | Confluent Enterprise·Cloud Advanced 7.4+ | 낮음 | 라이선스 | 구·신 컨슈머가 같은 토픽을 병존하며 순차 전환 |
| 컨슈머 업캐스팅 | 아무거나 | 낮음 | 애플리케이션 코드 | 이벤트 수가 적고 변환이 단순. [이벤트 소싱과 CQRS 실무 설계](/posts/event-sourcing-cqrs-production-design/)의 업캐스터와 같은 접근 |
| 새 토픽 병행 발행(Outbox) | 아무거나 | 낮음 | 토픽·브리지 관리 | 장기간 병존하고 되돌리기가 쉬워야 함 |

Apicurio Registry 3.4.1에는 `VALIDITY`·`COMPATIBILITY`·`INTEGRITY`·`GOVERNANCE` 콘텐츠 규칙과, 3.4부터 실제로 비교에 적용되는 compatibility group이 있습니다. 다만 Confluent의 JSONata·CEL 마이그레이션 규칙 실행기처럼 메시지를 버전 간 변환해 주는 기능은 없으므로, 오픈소스로 간다면 inter-topic 마이그레이션이나 컨슈머 업캐스팅이 현실적인 선택입니다.

## 6. 운영 장애 대응과 체크리스트

### 6.1 자주 만나는 장애와 대응

| 증상 | 흔한 원인 | 대응 |
|---|---|---|
| 직렬화 시 `Schema not found` | `auto.register.schemas=false`인데 클라이언트가 유도한 스키마가 등록본과 미세하게 다름(Protobuf 앞 점, 참조 버전) | `use.latest.version=true`, 필요하면 `latest.compatibility.strict=false`, 생성 디스크립터 정렬 |
| 등록 시 `409 Conflict` | 호환성 위반 | `?verbose=true`로 위반 메시지 확인, 모드·변경 재검토 |
| 컨슈머 파티션 정지, 같은 예외 반복 | 매직 바이트가 깨졌거나 삭제된 schema ID를 가진 poison pill | `ErrorHandlingDeserializer` + DLT, 경고 알림 |
| 구 컨슈머가 새 메시지에서 실패 | Backward 모드에서 프로듀서를 먼저 배포, 필수 필드 삭제 | 모드별 배포 순서 준수, transitive 검토 |
| 같은 스키마의 subject가 두 개 생김 | 구버전 클라이언트가 association을 읽지 못함 | 지원 버전(Java 8.3.0+ 등)으로 업그레이드, 중복 subject 정리 |
| 리플레이가 깨짐 | subject·스키마 하드 삭제 | 삭제 정책 제한, association으로 삭제 보호 |
| 레지스트리 장애로 기동·등록 실패 | 캐시에 없는 ID 조회, 새 버전 등록 | 레지스트리 가용성·타임아웃·재시도, `latest.cache.ttl.sec` 점검 |

### 6.2 실무 체크리스트 12항목

- [ ] 토픽마다 이벤트 계약(스키마, 소유자, 호환성 모드)을 정하고, 기본값 `BACKWARD`를 그대로 쓸지 명시했다.
- [ ] 리플레이·다중 소비자 지연이 있는 토픽은 `BACKWARD_TRANSITIVE` 또는 `FULL_TRANSITIVE`를 검토했고, Protobuf는 `BACKWARD_TRANSITIVE`를 기본으로 잡았다.
- [ ] Subject 전략을 정하고, 클라이언트를 `AssociatedNameStrategy` 지원 버전(Java 8.3.0+ 등)으로 맞췄다.
- [ ] 운영 프로듀서는 `auto.register.schemas=false`이며 스키마 등록은 CI/CD에서만 한다.
- [ ] CI에서 `/compatibility/subjects/{subject}/versions/latest?verbose=true`나 Maven `test-compatibility`로 검사를 통과해야 배포된다.
- [ ] `use.latest.version`과 `latest.compatibility.strict` 조합을 의도적으로 골랐고, `strict=false`를 쓰는 이유를 문서화했다.
- [ ] 컨슈머를 `ErrorHandlingDeserializer`로 감쌌고 `specific.avro.reader=true`(또는 Protobuf 구체 타입)를 확인했으며, 역직렬화 실패는 DLT로 보낸다.
- [ ] 모드별 배포 순서(Backward는 컨슈머 먼저, Forward는 프로듀서 먼저)를 릴리스 절차에 적었다.
- [ ] 보존 중인 메시지가 참조하는 subject·schema ID를 삭제하지 않도록 삭제 정책과 association 보호를 정했다.
- [ ] 브로커 Schema ID Validation을 쓴다면 Enterprise 라이선스, `confluent.value.schema.validation`, 브로커와 클라이언트의 subject 전략 일치를 확인했다.
- [ ] JSON Schema는 `STRICT`·`LENIENT` 정책과 `additionalProperties`를 정했고, `LOGICAL`을 전역으로 켜기 전에 상속 subject를 확인했다.
- [ ] 깨지는 변경은 inter-topic 마이그레이션·Migration Rules·컨슈머 업캐스팅 중 하나로 처리 계획을 정했고, 레지스트리 장애·캐시 TTL·모니터링을 점검했다.

### 6.3 관련 글

- [Kafka 컨슈머 재시도와 DLQ 실무 설계](/posts/kafka-consumer-retry-dlq-design/)
- [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)
- [CDC Debezium PostgreSQL 실무 설계](/posts/cdc-debezium-postgresql-production-design/)
- [이벤트 소싱과 CQRS 실무 설계](/posts/event-sourcing-cqrs-production-design/)
- [메시지 큐 비교 — Kafka·RabbitMQ·SQS 실무 설계](/posts/message-queue-kafka-rabbitmq-sqs-design/)
- [API 버전 관리와 하위 호환성 실무 설계](/posts/api-versioning-backward-compatibility-design/)
- [gRPC 실무 설계](/posts/grpc-production-design/)

---

스키마 진화의 핵심은 "스키마를 잘 쓰는 것"이 아니라 **바꿀 때 무엇이 깨지는지 등록 시점에 기계가 판단하게 하는 것**입니다. Confluent Schema Registry 8.4.1이든 Apicurio Registry 3.4.1이든, Wire Format과 schema ID, subject별 호환성 모드, 배포 순서라는 원리는 같습니다. 운영 프로듀서의 자동 등록을 끄고 CI에서 호환성 검사를 통과시킨 뒤, 클라이언트를 `AssociatedNameStrategy` 지원 버전으로 맞추고, 깨지는 변경은 Migration Rules나 inter-topic 마이그레이션으로 분리해 두면 스키마 변경이 장애가 아니라 배포 절차의 일부가 됩니다.
