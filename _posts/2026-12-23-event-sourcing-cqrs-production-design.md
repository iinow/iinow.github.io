---
layout: post
title: "Event Sourcing과 CQRS 실무 설계 — 이벤트 스토어, 갭 문제, 프로젝션, 스키마 업캐스팅까지"
summary: "KurrentDB 26.2·Axon 5.4·Marten 10 기준으로 PostgreSQL 이벤트 스토어와 낙관적 동시성, 시퀀스 갭과 High-Water Mark, 프로젝션 리빌드, 업캐스팅과 GDPR 대응까지 정리합니다."
image: /img/og/event-sourcing-cqrs-production-design.png
image_alt: "Event Sourcing과 CQRS 실무 설계 — 이벤트 스토어, 갭 문제, 프로젝션, 스키마 업캐스팅까지"
category: 개발
lang: ko
ref: event-sourcing-cqrs-production-design
---

<dl class="facts">
  <div><dt>KurrentDB</dt><dd class="long">26.2.3</dd></div>
  <div><dt>Axon</dt><dd class="long">5.4.3</dd></div>
  <div><dt>동시성</dt><dd class="long">UNIQUE</dd></div>
  <div><dt>체크포인트</dt><dd class="long">HWM</dd></div>
</dl>

Event Sourcing은 현재 상태만 저장하지 않고 **상태를 바꾼 사실(이벤트)을 모두 순서대로 저장**하는 설계입니다. 상태는 필요할 때 이벤트를 처음부터 적용(fold)해 다시 만들고, 조회용 화면은 프로젝션이라는 별도 읽기 모델이 맡습니다. 쓰기 모델과 읽기 모델을 나누는 이 구조가 CQRS입니다. "무엇이 왜 그렇게 됐는지"를 데이터로 남길 수 있다는 점이 가장 큰 장점이고, 그만큼 이벤트 스토어·프로젝션·스키마 진화라는 운영 부담이 따라옵니다.

2026년 12월 기준 이 영역의 도구는 세 갈래입니다. 전용 이벤트 스토어인 **KurrentDB**(옛 EventStoreDB)는 `26.2.3`(2026-10-19)이 최신이고, `26.2`(2026-09-30)에서 라이선스 모델을 바꿔 **단일 노드에서는 유료 기능까지 무료**로 풀었습니다. Java 진영의 **Axon Framework**는 `5.4.3`(2026-12-08)이고, .NET 진영의 **Marten**은 PostgreSQL을 이벤트 저장소로 쓰면서 `10.6.0`(2026-12-22)까지 나왔습니다. 직접 PostgreSQL 테이블 위에 구현하는 선택지도 여전히 가장 흔하고, 갭 문제 같은 함정을 직접 다뤄야 합니다.

이 글은 운영에 올리기 전에 정해야 할 설계를 여섯 갈래로 다룹니다.

1. Event Sourcing과 CQRS가 맞는 곳과 피해야 할 곳, 2026년 도구 생태계
2. PostgreSQL 이벤트 스토어 스키마와 낙관적 동시성
3. 시퀀스 갭(Gap) 문제와 High-Water Mark 체크포인트
4. 스냅샷, 프로젝션, 블루-그린 리빌드
5. 이벤트 스키마 진화(Upcasting)와 GDPR·개인정보 대응
6. 실무 도입 체크리스트와 기존 글 연결

## 1. Event Sourcing과 CQRS가 맞는 곳과 피해야 할 곳

### 1.1 이벤트가 상태의 원천이다

CRUD 시스템에서 `orders` 테이블의 한 행은 지금 이 순간의 주문 상태입니다. Event Sourcing에서는 그 행을 지우고, `OrderPlaced`·`OrderLineAdded`·`OrderShipped` 같은 이벤트를 append-only 로그에 쌓습니다. 주문의 현재 상태는 그 스트림의 이벤트를 순서대로 적용한 결과이고, 따로 어딘가에 "정본"으로 저장되지 않습니다.

쓰기 요청은 애그리거트가 현재 상태를 이벤트로부터 복원한 뒤 새 이벤트를 만들어 스토어에 추가하는 식으로 처리됩니다. 이때 "내가 읽은 버전이 그대로일 때만 써라"는 낙관적 동시성 검사가 같이 일어나야 하고, 저장된 이벤트는 수정하거나 삭제하지 않는 것이 원칙입니다. 잘못된 사실이 있었다면 정정 이벤트를 새로 추가합니다.

읽기는 프로젝션이 이벤트를 소비해 필요한 모양의 테이블(목록, 집계, 검색 인덱스)로 다시 적재합니다. 같은 이벤트 로그에서 여러 읽기 모델을 얼마든지 만들 수 있고, 새 요구가 생기면 처음부터 다시 계산할 수 있습니다. 쓰기 모델은 일관성을 지키는 데만, 읽기 모델은 조회 성능에만 집중할 수 있는 것이 CQRS의 분리 효과입니다.

```mermaid
flowchart TB
  C["쓰기 요청<br/>Command"] --> A["애그리거트<br/>상태 = 이벤트 fold"]
  A --> V{"기대 버전<br/>일치?"}
  V -->|"예"| ES[("이벤트 스토어<br/>append-only")]
  V -->|"아니오"| R["409 Conflict<br/>다시 읽고 재시도"]
  ES --> P["프로젝션<br/>멱등 소비 · 체크포인트"]
  ES --> S["스냅샷<br/>N개마다 저장"]
  S --> A
  P --> RM[("읽기 모델<br/>조회용 테이블")]
  Q["읽기 요청<br/>Query"] --> RM
```

### 1.2 CRUD, Transactional Outbox, 복식부기 원장과 비교

Event Sourcing을 도입할지 고민한다면 먼저 "이미 있는 다른 패턴으로 충분한가"를 봐야 합니다. 네 가지 접근은 목적이 겹치는 부분이 있지만 원천이 다릅니다.

| 접근 | 저장하는 것 | 조회 | 잘 맞는 곳 | 비용·한계 |
|---|---|---|---|---|
| CRUD | 현재 상태 한 벌 | 도메인 테이블 직접 | 단순한 마스터 데이터, 강한 즉시 일관성 | 이력·감사는 별도 테이블, 변경 이유는 사라짐 |
| Transactional Outbox | 현재 상태 + 발행할 메시지 | 도메인 테이블 | 기존 시스템에서 외부 통합 이벤트를 안전하게 발행 | 상태의 원천은 여전히 테이블, 과거 상태 재구성은 불가 |
| 복식부기 원장 | 차변·대변 분개(append) | 잔액 뷰·원장 | 금액 정합성·감사가 핵심인 결제·정산 | 금액·계정 모델에 특화, 모든 도메인에 쓰기엔 과함 |
| Event Sourcing + CQRS | 모든 상태 변화 이벤트 | 프로젝션 읽기 모델 | 복잡한 도메인, 전체 이력, 재처리·다중 읽기 모델 | 스키마 진화, 프로젝션 운영, 리빌드 비용 |

- **이력을 남기고 싶은 것뿐이라면** Outbox나 CDC면 충분합니다. Outbox의 안전한 발행·폴링·정리 패턴은 [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)에서, 데이터베이스 변경 자체를 이벤트로 흘려보내는 방법은 [CDC·Debezium과 PostgreSQL 논리적 복제 실무 설계](/posts/cdc-debezium-postgresql-production-design/)에서 다룹니다.
- **돈의 정합성만이 목적이라면** 복식부기 원장이 더 직접적인 도구입니다. 스키마·락 순서·3자 대사는 [복식부기 원장과 결제 정산 실무 설계](/posts/double-entry-ledger-payment-design/)에 정리해 두었습니다.
- **상태 자체를 이벤트로 재구성하고, 과거 시점 기준으로 다시 계산하고, 여러 읽기 모델을 파생시켜야 한다면** Event Sourcing이 맞습니다.

### 1.3 맞는 곳과 피해야 할 곳

Event Sourcing이 잘 맞는 조건은 이렇습니다.

- **감사와 설명 가능성이 요구사항**: 규제 산업, 정산, 재고, 예약처럼 "누가, 언제, 왜"를 사후에 재현해야 하는 도메인
- **시간 여행과 재처리**: 버그가 있던 프로젝션을 고치고 이벤트를 처음부터 다시 적용해야 하는 일이 실제로 생기는 도메인
- **읽기 모델이 여러 개이거나 자주 바뀜**: 목록·집계·검색·대시보드를 같은 로그에서 파생
- **외부 시스템에 일어난 사실을 전달**: 커맨드 결과를 이벤트로 남겨 다른 서비스가 소비

반대로 아래 상황에서는 비용이 이득을 넘기기 쉽습니다.

- **단순 CRUD 마스터 데이터**: 이력 요구가 없고 테이블 하나로 충분한 곳
- **강한 즉시 일관성이 본질**: 쓰자마자 같은 트랜잭션에서 읽어야 하는 복잡한 조회(이런 요구는 국소적으로만 인정하고 나머지는 프로젝션으로 풀어야 함)
- **운영 준비가 없는 팀**: 갭·프로젝션 지연·리빌드·스키마 진화를 감당할 도구와 사람이 없으면 CRUD + Outbox가 낫습니다
- **개인정보가 이벤트에 자연스럽게 섞이는 도메인**이면서 삭제 요구가 강한 경우(5장 참고)
- **이벤트 볼륨과 보관 비용이 큰데 보존 기간이 짧은 경우**: append-only 로그는 지우기 어렵고, 보관 정책을 먼저 설계해야 합니다

### 1.4 2026년 12월 구현 선택지

| 선택지 | 저장소 | 최신 버전 | 이 글에서 중요한 점 |
|---|---|---|---|
| 직접 구현 | PostgreSQL | PG 18·19 | 제어권 최대. 갭·체크포인트·업캐스팅·리빌드를 직접 설계 |
| KurrentDB | 전용 이벤트 스토어 | `26.2.3`(2026-10-19), LTS `26.0` | 26.2부터 단일 노드는 유료 기능까지 무료, 다중 노드는 Enterprise |
| Axon Framework | JPA·JDBC·PostgreSQL·Axon Server | `5.4.3`(2026-12-08) | 5.4에서 saga·deadline을 레거시 모듈로 되살리고, 5.4.3에 스냅샷 변환 |
| Marten | PostgreSQL | `10.6.0`(2026-12-22), `9.64.2` 유지보수 | 비동기 프로젝션과 High-Water Mark 검출을 라이브러리가 제공 |

**KurrentDB 26.x**: `26.2`(2026-09-30)는 단기 지원(STS) 릴리스로, 라이선스가 단순해졌습니다. 단일 노드에서는 커넥터, Arrow Flight SQL, OAuth·LDAP, 정책 기반 인가, OpenTelemetry, 자동 스캐빈지까지 라이선스 키 없이 열립니다. 반대로 **다중 노드 배포(클러스터·읽기 전용 복제본)와 아카이빙, 저장 암호화는 Enterprise 라이선스**가 필요합니다. 새로 들어온 **Kontrol Plane**은 리더 선출을 맡는 선택적 Raft 기반 계층으로, 기본은 꺼져 있고 기존 선출 방식이 그대로 기본입니다. 사용자 정의 인덱스가 여러 필드를 가질 수 있게 됐고, 웹 UI가 하나로 합쳐졌고, persistent subscription의 parked 메시지를 버리는 truncate API, TLS만 끄는 `DisableTls` 옵션, 최대 청크 60만 개(약 150TB)도 추가됐습니다. 업그레이드 시 주의할 점은 **transient projection이 제거되고 SQL 기반 인덱스 조회로 대체**된 것입니다. 패치로는 `26.2.2`(2026-10-07)에서 gRPC 스트리밍 메모리 누수가 고쳐지고 구독이 따라가지 못할 때 `FellBehind` 알림을 옵트인으로 받게 됐고, `26.2.3`(2026-10-19)에서 구독 종료 로그가 정리됐습니다. `26.1`(2026-05-04)에서 들어온 실험적 **Projections V2**는 파티션 병렬 처리와 원자적 체크포인트를 제공하지만 V1과 체크포인트·상태 형식이 호환이 아닙니다(4장 참고).

**Axon Framework 5.4**: `5.4.0`(2026-10-12)은 5.x에서 없앴던 Saga와 Deadline을 Axoniq의 `axoniq-legacy` 모듈로 되살렸고, Spring Boot 호환성 매트릭스도 추가했습니다(5.0.3+는 Boot 3·4, 4.13은 Boot 2·3·4 지원). `5.4.2`(2026-11-16)는 Spring Cloud Connector의 Spring Boot 4 예제와, 스냅샷 이후 소싱할 때 JPA 이벤트 스토리지 엔진의 Consistency Marker 위치가 틀어지던 문제(`#5256`)에 대한 수정이 들어갔습니다. `5.4.3`(2026-12-08)은 스냅샷 스토어가 예외를 던질 때 소싱이 실패하지 않게 하고(`#5363`), 이름과 허용 버전으로 스냅샷을 찾게 하는 수정을 담았으며, 같은 날 Axoniq Framework 5.4.3에는 기존 스냅샷을 새 형식으로 옮기는 **Snapshot Transformation**이 들어왔습니다.

**Marten**: PostgreSQL 기반 .NET 이벤트 스토어로, 비동기 프로젝션 데몬과 High-Water Mark 검출을 라이브러리가 직접 관리합니다. `10.6.0`(2026-12-22)이 최신이고 `9.64.2`가 9.x 유지보수 라인입니다. 이 글의 3장은 2026년 7월 Marten이 공개한 High-Water Mark 검출 하드닝(V9.16.1, PR #4977)의 내용을 PostgreSQL 직접 구현에 응용할 수 있게 풀어 씁니다.

## 2. PostgreSQL 이벤트 스토어 스키마와 낙관적 동시성

### 2.1 최소 스키마 — streams와 events

이벤트 스토어의 핵심은 두 테이블입니다. `streams`는 스트림 단위의 현재 버전과 종류를, `events`는 실제 이벤트를 담습니다.

```sql
CREATE TABLE streams (
  stream_id   uuid PRIMARY KEY,
  stream_type text   NOT NULL,
  version     bigint NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE events (
  global_position bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  stream_id       uuid   NOT NULL REFERENCES streams(stream_id),
  sequence_number bigint NOT NULL,                 -- 스트림 안의 1부터 시작하는 번호
  event_type      text   NOT NULL,                 -- 'OrderPlaced' 같은 과거형 이름
  schema_version  integer NOT NULL DEFAULT 1,      -- 업캐스팅 기준 버전
  payload         jsonb  NOT NULL,
  metadata        jsonb  NOT NULL DEFAULT '{}'::jsonb,
  idempotency_key text,                            -- 선택: 중복 커맨드 방어
  txid            xid8   NOT NULL DEFAULT pg_current_xact_id(),
  recorded_at     timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT events_stream_seq_unique UNIQUE (stream_id, sequence_number)
);

CREATE UNIQUE INDEX events_idempotency_unique
  ON events (stream_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX events_type_position_idx ON events (event_type, global_position);
```

설계 포인트는 이렇습니다.

- **`(stream_id, sequence_number)` UNIQUE 제약**이 낙관적 동시성을 데이터베이스가 강제하는 최종 방어선입니다. 같은 스트림에 같은 번호를 두 번 넣을 수 없습니다.
- **`global_position`은 편의를 위한 전체 순서**입니다. `IDENTITY`든 `BIGSERIAL`이든 시퀀스에서 번호를 받으므로, 트랜잭션이 커밋하기 전에 번호가 확정되고 커밋 순서와 어긋날 수 있습니다. 3장의 갭 문제가 여기서 옵니다.
- **`payload`는 JSONB**로 두되, 이벤트 이름과 `schema_version`은 컬럼으로 꺼내 둡니다. 인덱스와 업캐스팅 체인이 이 두 값으로 동작하기 때문입니다.
- **`txid`(xid8)**는 나중에 "이 이벤트를 쓴 트랜잭션이 이미 끝났는가"를 MVCC 정보로 판정할 때 씁니다.
- **`metadata`**에는 상관관계 ID, 사용자 ID, 추적 ID처럼 이벤트 본문과 별개인 맥락을 넣습니다. 개인정보는 넣지 않습니다.

### 2.2 append SQL과 낙관적 동시성

스트림 버전 검사와 이벤트 삽입은 한 문장으로 처리할 수 있습니다. 기대 버전이 맞을 때만 `streams.version`을 올리고, 그 버전을 그대로 `sequence_number`로 사용합니다.

```sql
-- $1 stream_id, $2 stream_type, $3 expected_version, $4 event_type,
-- $5 schema_version, $6 payload, $7 metadata, $8 idempotency_key
WITH appended AS (
  INSERT INTO streams (stream_id, stream_type, version)
  VALUES ($1, $2, 1)
  ON CONFLICT (stream_id) DO UPDATE
    SET version = streams.version + 1
    WHERE streams.version = $3
  RETURNING version
)
INSERT INTO events (stream_id, sequence_number, event_type, schema_version,
                    payload, metadata, idempotency_key)
SELECT $1, version, $4, $5, $6::jsonb, $7::jsonb, $8
FROM appended;
```

새 스트림이면 `expected_version = 0`으로 보냅니다. 다른 작성자가 먼저 같은 스트림에 커밋했다면 `ON CONFLICT ... WHERE streams.version = $3`가 아무 행도 갱신하지 못하고, CTE `appended`가 비면서 이벤트도 0건 삽입됩니다. 애플리케이션은 0 rows affected를 보고 `409 Conflict`로 응답하거나, 스트림을 다시 읽어 명령을 재적용합니다.

**전역 advisory lock으로 append를 직렬화하지 마세요.** 스트림마다 독립적으로 쓰면 서로 다른 스트림의 append는 경합 없이 동시에 진행됩니다. Marten의 High-Water Mark 하드닝 글도 전역 advisory lock 방식이 애플리케이션 성능을 망가뜨린다고 짚고 있습니다.

```mermaid
sequenceDiagram
  participant W1 as 작성자 A
  participant W2 as 작성자 B
  participant DB as PostgreSQL
  W1->>DB: 스트림 조회 · version 7
  W2->>DB: 스트림 조회 · version 7
  W1->>DB: UPDATE streams SET version = 8 WHERE version = 7
  DB-->>W1: 1행 갱신 · INSERT seq 8
  W1->>DB: COMMIT
  W2->>DB: UPDATE streams SET version = 8 WHERE version = 7
  DB-->>W2: 0행 갱신 · 기대 버전 불일치
  W2->>DB: ROLLBACK 후 재조회 · 재시도
```

여러 이벤트를 한 번에 append할 때는 기대 버전과 개수만큼 번호를 미리 계산해 `UNIQUE (stream_id, sequence_number)`가 중복을 막게 합니다. 트랜잭션 안에서 명령을 처리하고 밖으로 나가는 부수 효과(메일, 메시지 발행)는 [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)처럼 같은 트랜잭션에 outbox 행을 남겨 처리합니다.

### 2.3 멱등성 키 — 재시도가 이벤트를 두 번 만들지 않게

네트워크 타임아웃으로 클라이언트가 같은 명령을 다시 보내는 일은 흔합니다. 이때 이벤트를 두 번 append하면 스트림에 중복 사실이 생깁니다. `idempotency_key`에 부분 유니크 인덱스를 두면 데이터베이스가 한 번만 받아 줍니다.

```sql
-- 같은 키로 들어온 이벤트가 이미 있으면 아무것도 하지 않는다
INSERT INTO events (stream_id, sequence_number, event_type, schema_version,
                    payload, metadata, idempotency_key)
VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)
ON CONFLICT (stream_id, idempotency_key) WHERE idempotency_key IS NOT NULL
DO NOTHING
RETURNING global_position;
```

0건이 돌아오면 같은 키의 기존 이벤트를 읽어 그 결과를 돌려줍니다. `ON CONFLICT DO NOTHING`은 유니크 위반을 예외로 올리지 않으므로 남은 트랜잭션을 이어서 쓸 수 있지만, 앞의 CTE로 `streams.version`을 이미 올렸다면 그 갱신은 함께 롤백해야 합니다. 그래서 실제 구현에서는 2.2의 append 문 전체를 저장점(savepoint)이나 별도 트랜잭션으로 두고, 유니크 위반(예외 코드 `23505`)을 잡아 기존 이벤트를 조회하는 쪽이 더 단순합니다. 키의 범위·보관 기간·지문 비교 같은 일반 원칙은 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)와 같습니다.

### 2.4 인덱스와 파티셔닝

- **스트림 읽기**는 `UNIQUE (stream_id, sequence_number)` 인덱스가 그대로 커버합니다. `WHERE stream_id = $1 ORDER BY sequence_number`가 인덱스 순서로 나옵니다.
- **타입별 구독**이 필요하면 `(event_type, global_position)` 인덱스를 둡니다. 모든 이벤트를 순서대로 읽는 프로젝션은 PK(`global_position`)를 따라갑니다.
- **인덱스는 최소로** 유지합니다. append-only 테이블이라도 모든 인덱스가 INSERT 비용과 VACUUM 부담을 늘립니다. 인덱스 설계 원칙은 [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/)에서, VACUUM·Bloat 관리는 [PostgreSQL VACUUM과 Autovacuum 실무 튜닝](/posts/postgresql-vacuum-autovacuum-tuning/)에서 더 다룹니다.
- **보관 기간이 있는 이벤트**는 `recorded_at` 기준 RANGE 파티셔닝을 고려합니다. 다만 이벤트 로그를 정말 지워도 되는지는 5장의 GDPR·보존 정책과 함께 결정해야 합니다. 파티션 운영은 [PostgreSQL 파티셔닝과 데이터 보관 실무 설계](/posts/postgresql-partitioning-retention-design/)를 참고하세요.
- **이벤트 ID는 자연 키가 아니라 대리 키**를 씁니다. 외부에 노출할 식별자가 필요하면 [분산 ID 생성 실무 설계](/posts/distributed-id-uuidv7-tsid-snowflake-design/)의 UUID v7·TSID처럼 시간 정렬되는 값을 씁니다.

## 3. 시퀀스 갭(Gap) 문제와 High-Water Mark 체크포인트

### 3.1 왜 갭이 생기는가

시퀀스(`IDENTITY`, `BIGSERIAL`)는 **트랜잭션과 무관하게** 번호를 내줍니다. 그래서 전역 순서 번호인 `global_position`에는 구멍이 생길 수 있습니다.

1. **커밋 순서 역전**: 트랜잭션 A가 1000을 받고 아직 커밋하지 않았는데, 트랜잭션 B가 1001을 받아 먼저 커밋합니다. 이 순간 커밋된 이벤트는 `…999, 1001, 1002`이고 1000은 비어 보입니다.
2. **롤백**: 1000을 받은 트랜잭션이 롤백되면 1000은 영원히 비어 있습니다.
3. **긴 트랜잭션**: 커밋까지 몇 초가 걸리는 트랜잭션이 느린 커밋을 만듭니다.

스트림 안의 `sequence_number`는 `streams.version`에서 나오므로 이런 갭이 없습니다. 갭은 **여러 스트림을 전역 순서로 읽는 프로젝션·구독자**에게만 문제입니다.

### 3.2 High-Water Mark를 넘어서 건너뛰는 사고

프로젝션은 `checkpoints(projection_name, last_position)`에 어디까지 처리했는지 저장합니다. 프로젝터가 `last_position = 999`에서 다음 이벤트를 읽는데 1001, 1002만 보인다면 두 가지 선택이 있습니다.

- 1000이 아직 커밋되지 않았으니 **999에서 기다린다**(올바른 동작).
- "1000은 롤백됐겠지" 하고 **1001, 1002를 처리하고 체크포인트를 1002로 올린다**(사고).

두 번째 선택을 하면 나중에 1000이 커밋돼도 이미 체크포인트 아래로 내려가 영원히 프로젝션되지 않습니다. 이벤트는 이벤트 스토어에 분명히 있는데 읽기 모델에만 빠지는 조용한 데이터 유실입니다. **High-Water Mark(HWM)**는 "커밋됐으면서 구멍 없는 연속 구간의 마지막 위치"이고, 프로젝션은 HWM까지만 진행해야 합니다.

실제 사례가 있습니다. Marten은 2026년 7월 공개한 글("Never Skip an Event")에서 자사 High-Water Mark 검출기가 **READ COMMITTED에서 문장마다 스냅샷이 달라지면서** 커밋 중인 트랜잭션의 번호를 건너뛰던 문제를 공개했습니다. 선두 갭 확인, 내부 갭 확인, `max()` 폴백을 한 번에 실행했는데, 중간에 커밋이 끼어들어 세 문장이 서로 다른 시점을 보고 판단한 결과입니다. 수정은 검출기를 **단일 문장 = 단일 스냅샷**으로 바꾸는 것이었고(V9.16.1, PR #4977), 건너뛰기 판단도 벽시계 추측 대신 트랜잭션 생존 증거를 보는 `GapLivenessProbe`로 바뀌었습니다.

```mermaid
sequenceDiagram
  participant TA as 트랜잭션 A
  participant TB as 트랜잭션 B
  participant DB as events
  participant P as 프로젝터
  TA->>DB: INSERT 1000 · 미커밋
  TB->>DB: INSERT 1001 · 1002
  TB-->>DB: COMMIT
  P->>DB: High-Water Mark 계산
  DB-->>P: 확정 지점 999 · 1000은 미확정
  Note over P: 1000이 커밋될 때까지 999에서 대기
  TA-->>DB: COMMIT
  P->>DB: 다시 계산
  DB-->>P: 확정 지점 1002
  P->>DB: 1000부터 1002까지 순서대로 처리
```

### 3.3 갭을 다루는 전략 비교

| 전략 | 동작 | 장점 | 위험 |
|---|---|---|---|
| 벽시계 타임아웃 스킵 | 갭이 N초 이상 비면 건너뛴다 | 구현이 간단 | 느린 커밋을 롤백으로 오인해 이벤트를 잃는다. 임계값이 짧으면 더 잦음 |
| settle-then-process / txid low-watermark | `txid < xmin`인 행 중 최대 위치까지 진행 | 추측 없음. 끝난 트랜잭션의 롤백 구멍은 안전하게 지나감 | 오래 열린 트랜잭션(읽기 포함)이 xmin을 붙잡아 정체 |
| 트랜잭션 생존 증거(Marten GapLivenessProbe) | `pg_locks`·`pg_stat_activity`·`pg_snapshot_xip`로 갭을 채울 트랜잭션이 살아 있는지 확인 후, 죽은 갭만 건너뜀 | 안전하면서도 롤백 구멍에서 풀려남 | 구현 복잡도, 관찰·로그 필요 |
| 전역 advisory lock으로 직렬 append | 갭 자체가 없음 | 단순 | 쓰기 처리량 직렬화, 확장 불가 |
| 스트림별 순서만 보장 | 스트림별 버전으로 프로젝션 | 전역 순서 불필요한 경우 가장 단순 | 스트림 간 순서가 필요한 프로젝션에는 부적합 |

여기서 `xmin`은 스냅샷의 `pg_snapshot_xmin(pg_current_snapshot())` 값입니다. 전체 표현식과 쿼리는 3.4절에 있습니다.

### 3.4 PostgreSQL에서 HWM 계산하기

가장 단순한 HWM은 "`last_position + 1`부터 커밋된 이벤트가 연속으로 이어지는 마지막 위치"입니다. 한 문장 안에서 `lag` 윈도 함수로 첫 갭을 찾으면 단일 스냅샷으로 일관된 판단을 할 수 있습니다.

```sql
WITH cp AS (
  SELECT last_position FROM projection_checkpoints WHERE projection_name = $1
),
batch AS (
  SELECT e.global_position,
         lag(e.global_position, 1, (SELECT last_position FROM cp))
           OVER (ORDER BY e.global_position) AS prev_position
  FROM events e
  WHERE e.global_position > (SELECT last_position FROM cp)
  ORDER BY e.global_position
  LIMIT 1000
)
SELECT COALESCE(
  (SELECT prev_position FROM batch
    WHERE global_position > prev_position + 1
    LIMIT 1),
  (SELECT max(global_position) FROM batch),
  (SELECT last_position FROM cp)
) AS high_water_mark;
```

첫 갭을 만나면 그 직전 확정 위치(`prev_position`)에서 멈추고, 갭이 없으면 이번에 읽은 범위의 끝까지 전진합니다. 이 계산은 다음 폴링에서도 다시 하므로, 느린 트랜잭션이 커밋되면 HWM이 자연스럽게 따라 올라갑니다.

**롤백으로 생긴 영구 구멍**은 이 계산만으로는 지나갈 수 없습니다. 이때 `txid` 기반 low-watermark가 유용합니다.

```sql
-- xmin보다 작은 txid의 행은 커밋됐거나 롤백으로 사라진 트랜잭션의 것이다
SELECT COALESCE(max(global_position), 0) AS settled_position
FROM events
WHERE txid < pg_snapshot_xmin(pg_current_snapshot());
```

`pg_snapshot_xmin`은 아직 진행 중인 트랜잭션 중 가장 작은 xid입니다. 그보다 작은 `txid`를 가진 행은 이미 결말이 난 트랜잭션의 것이므로, 커밋된 행은 가시적이고 롤백된 번호는 영원히 비어 있습니다. 그래서 이 값까지는 안전하게 전진할 수 있습니다. 대신 `idle_in_transaction_session_timeout`을 짧게 걸어 **쓰기를 하지 않는 오래 열린 트랜잭션**이 xmin을 붙잡지 않게 해야 합니다(예: 30초~1분, 배치·리포팅 세션은 분리).

Marten의 `GapLivenessProbe`는 여기에 한 단계를 더합니다. 갭이 생긴 시점을 기준으로 `pg_locks`(이벤트 테이블 계열에 잡힌 RowExclusiveLock), `pg_stat_activity`(관찰 시점 이전에 시작한 열린 트랜잭션), `pg_snapshot_xip`(관찰 시점의 스냅샷 xmax 미만의 진행 중 쓰기 xid)를 확인해 **살아 있을 가능성의 증거가 하나라도 있으면 기다리고, 죽었다고 증명된 갭만** 건너뜁니다. 건너뛰는 범위도 갭을 처음 본 시점의 예약 상한(reserved ceiling)을 넘지 않게 하고, 모든 건너뛰기를 `Warning` 로그로 남깁니다. 기본값은 `ProjectionOptions.UseTransactionEvidenceForGapSkipping = true`이고, `SkipStaleGapsDespiteLiveTransactionsAfter`는 기본 `null`(살아 있는 작성자를 알면서 건너뛰지 않음)입니다. 직접 구현한다면 이 세 신호와 "처음 본 시점 기준 경과 시간"을 그대로 본뜨는 것이 안전합니다.

### 3.5 운영 관측 포인트

- **HWM과 체크포인트 차이**(lag), **가장 오래된 갭의 경과 시간**, **건너뛴 구간 수**를 메트릭으로 내보냅니다. 건너뛴 구간은 경보 대상입니다.
- 갭이 오래 머물면 `pg_stat_activity`에서 `idle in transaction` 세션과 장기 트랜잭션을 먼저 찾습니다. 대부분의 정체는 여기서 나옵니다.
- 프로젝터가 여러 개면 `FOR UPDATE SKIP LOCKED`나 어드바이저리 락으로 **한 프로젝션의 배치를 한 워커만** 잡게 하되, append 쪽 전역 락과 혼동하지 않습니다.
- 건너뛴 구간은 `skipped_ranges(projection_name, from_position, to_position, reason, skipped_at)` 같은 표에 남겨 사후에 "여기가 왜 비었는지" 답할 수 있게 합니다.

## 4. 스냅샷, 프로젝션, 리빌드 운영

### 4.1 스냅샷 — 읽기 비용을 줄이는 폐기 가능한 캐시

스트림의 이벤트가 수천 개를 넘으면 매번 처음부터 fold하는 비용이 커집니다. **스냅샷**은 N개 이벤트(보통 100~500개)마다 애그리거트의 현재 상태를 직렬화해 저장해 두고, 복원할 때 스냅샷을 읽은 뒤 그 이후 이벤트만 적용하는 장치입니다.

- 스냅샷에는 **스트림 버전, 스키마 버전, 직렬화 형식 버전**을 함께 저장합니다. 이벤트 스키마를 바꿨거나 업캐스터를 고쳤다면 기존 스냅샷은 무효로 보고 삭제합니다.
- **스냅샷은 언제든 버릴 수 있어야 합니다.** 스냅샷이 깨졌거나 없으면 전체 이벤트로 폴백합니다. Axon 5.4.3이 "스냅샷 스토어가 예외를 던져도 소싱이 실패하지 않게" 고친 것(`#5363`)도 이 원칙을 반영한 것입니다.
- 스냅샷을 굳이 변환하는 이유는 이벤트 수가 아주 많은 엔티티의 재구성 비용 때문입니다. Axoniq Framework 5.4.3은 기존 스냅샷을 새 형식으로 옮기는 **Snapshot Transformation**을 추가했습니다. 다만 일반적으로는 변환 코드를 유지하기보다 스냅샷을 새로 만들 수 있게 두는 편이 단순합니다.

### 4.2 프로젝션 체크포인트와 멱등 적용

프로젝션은 **이벤트 적용과 체크포인트 갱신을 한 트랜잭션**으로 묶습니다. 그래야 읽기 모델만 앞서 나가거나 체크포인트만 앞서 나가는 일이 없습니다.

```sql
BEGIN;

-- 읽기 모델 갱신은 이벤트 ID 기준으로 멱등하게
INSERT INTO order_summary (order_id, status, total_minor, last_position)
VALUES ($1, $2, $3, $4)
ON CONFLICT (order_id) DO UPDATE
  SET status = EXCLUDED.status,
      total_minor = EXCLUDED.total_minor,
      last_position = EXCLUDED.last_position
  WHERE order_summary.last_position < EXCLUDED.last_position;

-- 체크포인트는 느린 워커가 뒤로 돌리지 못하게 CAS로
UPDATE projection_checkpoints
   SET last_position = $4, updated_at = now()
 WHERE projection_name = 'order_summary'
   AND last_position < $4;

COMMIT;
```

읽기 모델을 `last_position`으로 비교·갱신하거나 `processed_events(projection_name, global_position)` 유니크로 걸러내면, 최소 한 번(at-least-once) 전달이어도 결과는 한 번 적용과 같아집니다. 핸들러에서 외부 API를 부르거나 메일을 보내는 부수 효과는 프로젝션 트랜잭션 밖으로 빼고 outbox를 쓰는 편이 안전합니다.

### 4.3 블루-그린 리빌드

읽기 모델의 모양을 바꾸거나 버그가 있던 프로젝션을 고칠 때는 **지금 쓰는 테이블을 지우지 말고** 새 테이블에 다시 만듭니다.

1. 새 읽기 모델 테이블(`order_summary_v2`)과 새 프로젝션 이름(`order_summary_v2`)을 만듭니다.
2. `global_position = 0`부터 배치 단위로 이벤트를 재생합니다. 이벤트가 많으면 몇 시간이 걸릴 수 있으니 배치 크기와 sleep으로 DB 부하를 조절합니다.
3. 체크포인트가 최신 HWM에 따라잡으면 두 테이블의 행 수·합계·샘플 행을 대조합니다.
4. 조회 코드·뷰를 `v2`로 전환합니다. 문제가 생기면 `v1`으로 되돌릴 수 있게 한동안 `v1`을 남겨 둡니다.
5. 안정되면 `v1` 프로젝션과 테이블을 정리합니다.

```mermaid
flowchart TB
  ES[("이벤트 스토어")] --> P1["프로젝션 v1<br/>읽기 모델 A"]
  ES --> P2["프로젝션 v2<br/>읽기 모델 B (신규)"]
  P2 --> CMP{"체크포인트가<br/>HWM에 따라잡았나?"}
  CMP -->|"아니오"| W["행 수 · 합계 · 샘플 비교"]
  W --> CMP
  CMP -->|"예"| SW["조회 코드 · 뷰 전환<br/>읽기 모델 B"]
  SW --> DROP["읽기 모델 A · v1 프로젝션 정리"]
```

리빌드가 가능한 구조인지가 Event Sourcing을 선택하는 큰 이유입니다. 반대로 말하면 **리빌드 시간을 정기적으로 측정**해 두지 않으면 장애 때 복구 시간을 가늠할 수 없습니다. 프로젝션 스키마 자체를 바꿀 때는 [무중단 스키마 마이그레이션 실무 설계](/posts/zero-downtime-schema-migration/)의 Expand-Contract 순서를 따르는 것이 안전합니다.

### 4.4 최종적 일관성과 UX

프로젝션은 비동기이므로 "주문을 만들었는데 목록에 안 보인다"는 창이 생깁니다. 사용자가 방금 한 동작의 결과를 바로 봐야 하는 화면에서는 **읽기 모델에 버전을 요구**합니다.

- 쓰기 응답에 처리한 스트림 버전이나 `global_position`을 돌려줍니다.
- 조회 시 "이 버전 이상으로 프로젝션됐는지"를 확인하고, 아니면 짧게 폴링하거나 요청을 잠시 기다립니다(예: 300ms 간격 최대 2초).
- 기다려도 안 되면 목록 대신 방금 만든 항목을 응답의 값으로 먼저 보여 주고, 화면에 "반영 중"을 표시합니다.
- 긴 실시간 화면이라면 프로젝션 완료 이벤트를 SSE/WebSocket으로 알려 줄 수 있습니다. 브라우저 연결 유지 비용은 [SSE vs WebSocket 실무 설계](/posts/sse-vs-websocket-realtime-design/)를 참고하세요.

### 4.5 KurrentDB Projections V2와 직접 폴링

KurrentDB를 쓴다면 프로젝션을 두 가지 방식으로 만들 수 있습니다.

| 방식 | 동작 | 장점 | 주의점 |
|---|---|---|---|
| 서버 내장 프로젝션(JS) | KurrentDB 안에서 JS 핸들러가 이벤트를 처리 | 별도 프로세스 없이 스트림 변환·파생 스트림 생성 | V2는 실험적, `outputState()` 결과 스트림·`trackEmittedStreams`·bi-state 미지원 |
| $all 구독 + 직접 체크포인트 | 클라이언트가 `$all`을 읽고 읽기 모델 DB에 기록 | 읽기 모델·트랜잭션·리빌드를 PostgreSQL에서 통제 | 갭·체크포인트·중복 처리를 직접 구현 |

- **Projections V2**(26.1, 실험적): `engineversion=2`로 **생성 시에만** 고릅니다. 파티션을 병렬로 처리(기본 4개 슬롯)하고, 체크포인트를 단일 다중 스트림 쓰기로 원자적으로 기록합니다. 대신 체크포인트 이벤트 형식(`$ProjectionCheckpoint.V2`)과 상태 형식이 V1과 비호환이라 자동 이전이 없습니다. V1 프로젝션을 중지→삭제→V2로 재생성하는 절차가 필요하고, 기존 `outputState()` 결과 스트림·`trackEmittedStreams`·bi-state(`$initShared`)는 V2에서 지원되지 않습니다. V1이 기본이고 V2는 프로젝션별 옵트인입니다.
- **26.2의 변경**: transient projection이 제거되어 SQL 질의와 보조·사용자 정의 인덱스로 대체됐습니다. Arrow Flight SQL(26.1)과 SQL 인덱스는 26.2부터 단일 노드에서 무료이고, 여러 필드를 인덱싱하는 사용자 정의 인덱스도 26.2에서 들어왔습니다.
- **직접 폴링**은 읽기 모델이 이미 PostgreSQL에 있고 트랜잭션·리빌드·배포를 같은 도구로 관리하고 싶을 때 여전히 현실적입니다. KurrentDB의 persistent subscription은 서버가 소비자 위치를 관리해 주므로 `$all`을 쓸 때보다 체크포인트 부담이 줄지만, 읽기 모델 DB의 트랜잭션과는 별개라 멱등성은 여전히 필요합니다.

## 5. 이벤트 스키마 진화(Upcasting)와 GDPR·개인정보 대응

### 5.1 불변 로그와 스키마 변경

이벤트 스토어의 이벤트는 이미 일어난 사실이므로 지우거나 고치지 않습니다. 그런데 시간이 지나면 `OrderPlaced`에 `currency`를 넣어야 하고, `shippingAddress` 필드를 나눠야 하고, 이름을 바꿔야 합니다. 저장된 과거 이벤트는 옛 모양 그대로인데 새 코드는 새 모양을 기대합니다. 이 간극을 메우는 방법은 네 가지입니다.

### 5.2 네 가지 전략 비교

| 전략 | 방법 | 다시 쓰나 | 장점 | 단점 |
|---|---|---|---|---|
| Weak schema | 역직렬화를 관대하게(없는 필드는 기본값, 모르는 필드는 무시) | 아니오 | 구현·배포가 가장 간단 | 의미 변화를 표현하기 어렵고, 기본값이 틀리면 조용히 잘못된 상태가 됨 |
| Upcasting | 읽을 때 버전별 변환기 체인으로 최신 모양으로 변환 | 아니오 | 저장 데이터 불변 유지, 변환 이력이 코드로 남음 | 변환기를 삭제할 수 없고(과거 이벤트가 계속 있음), 조회 때 비용 |
| 새 이벤트 타입 | `OrderShippedV2`를 새로 정의하고 새로 쓰는 이벤트부터 사용 | 아니오 | 의미 변화가 타입에 드러남, 이벤트별 처리 버전이 명확 | 구독자·핸들러가 두 타입을 모두 처리해야 함 |
| Copy-and-transform | 이벤트를 새 스트림·새 타입으로 다시 적재 | 예 | 대규모 정리, Breaking change 해결 | 비용 크고, 전환 기간 동안 이중 기록·이중 구독 관리 |

실무에서는 보통 **추가·기본값 변경은 Weak schema, 의미 있는 변환은 Upcasting, 정말 다른 사건이면 새 이벤트 타입**을 조합합니다. Copy-and-transform은 정말 필요할 때만 쓰고, 그전에 새 이벤트 타입·업캐스팅으로 해결할 수 없는지 먼저 봅니다.

### 5.3 단일 단계 업캐스터 체인

업캐스터는 "v1 → v2", "v2 → v3"처럼 **한 단계씩** 변환하고, 읽을 때 여러 단계를 최신 버전까지 이어 붙입니다. 저장된 이벤트는 건드리지 않습니다.

```java
public interface EventUpcaster {
    String eventType();
    int fromVersion();                 // 이 버전의 payload를 받아
    JsonNode upcast(JsonNode payload); // fromVersion + 1 모양으로 돌려준다
}

public final class UpcasterChain {
    private final Map<String, Map<Integer, EventUpcaster>> steps;

    public UpcasterChain(List<EventUpcaster> upcasters) {
        this.steps = upcasters.stream().collect(
            Collectors.groupingBy(EventUpcaster::eventType,
                Collectors.toMap(EventUpcaster::fromVersion, Function.identity())));
    }

    public StoredEvent upcast(StoredEvent event) {
        JsonNode payload = event.payload();
        int version = event.schemaVersion();
        while (true) {
            EventUpcaster step = steps
                .getOrDefault(event.eventType(), Map.of())
                .get(version);
            if (step == null) break;
            payload = step.upcast(payload);
            version++;
        }
        return new StoredEvent(event.eventType(), version, payload, event.metadata());
    }
}

// OrderPlaced v1 -> v2: currency 추가 (기본 KRW)
// OrderPlaced v2 -> v3: shippingAddress 하나를 street · city · zipCode로 분리
```

- **`schema_version`은 이벤트마다 저장**하고, 새로 쓰는 이벤트는 항상 최신 버전으로 씁니다. 읽을 때 체인을 다 돌면 최신 버전이 됩니다.
- 업캐스터는 **순수 함수**로 만들고, 과거 payload 샘플로 단위 테스트를 둡니다. 외부 API나 현재 시각에 의존하면 같은 이벤트가 다른 상태를 만들게 됩니다.
- 업캐스터를 추가하는 배포는 **읽기 먼저, 쓰기 나중**입니다. 새 버전을 쓰는 코드가 먼저 배포되면 새 버전을 모르는 구독자가 이벤트를 만나 의미를 잃습니다.
- 프로젝션 리빌드도 업캐스터를 통과하므로, 업캐스터를 고치면 그 핸들러의 프로젝션은 리빌드 대상이라고 표시해 둡니다.
- 스냅샷은 업캐스터 변경 시 무효화합니다(4.1절).

### 5.4 GDPR과 개인정보 — 이벤트에 넣지 않는 것이 먼저다

이벤트 로그는 지우기 어렵고 오래 남습니다. **가장 좋은 대응은 이벤트 payload에 직접 식별 정보를 넣지 않는 것**입니다.

- 이벤트에는 `customer_id` 같은 **참조 ID**만 넣고, 이름·이메일·전화번호·주소·카드 정보는 별도 테이블(또는 별도 암호화 저장소)에 둡니다.
- 개인정보 저장소는 **주체(사용자)별 키**로 필드를 암호화해 둡니다.
- 삭제 요청이 오면 **그 사용자의 키를 파기**(crypto-shredding)해 이벤트 안의 개인정보를 읽을 수 없게 만듭니다. 이벤트 스트림 자체는 무결하게 남습니다.

| 대응 | 하는 일 | 강점 | 주의점 |
|---|---|---|---|
| PII 분리 | 이벤트엔 참조 ID만, PII는 별도 저장소 | 로그는 그대로, 삭제·정정이 쉬움 | 이벤트 해석에는 조인 필요, 저장소 접근 통제 필수 |
| Crypto-shredding | 주체별 키를 파기해 암호문을 복호화 불가로 | 이벤트 불변성 유지, 스트림 삭제 없음 | **암호화된 개인정보도 식별 가능성이 남으면 개인정보로 볼 수 있음** — DPA·법무 검토 필요. 키가 백업·KMS에 남지 않게 해야 함 |
| 스트림 삭제·절단 | 해당 스트림을 삭제·스캐빈지·truncate | 물리적으로 제거 | 다른 이벤트·프로젝션 정합성, 백업·PITR 복사본과 WAL에 남는 문제 |
| Copy-and-transform 정정 | PII가 들어간 이벤트를 뺀 새 스트림으로 재작성 | 점진적 정리 가능 | 재작성 기간·비용, 원본 스트림 보관 정책 |

- **Crypto-shredding의 법적 해석**: GDPR Recital 26은 익명정보에는 규칙이 적용되지 않는다고 하면서도, 추가 정보로 다시 식별할 수 있으면 개인정보로 본다고 명시합니다. 암호화된 값은 키가 남아 있는 한 가명정보에 가깝습니다. 키를 정말로 파기했는지, 백업·KMS·키 로테이션 이력에 남지 않았는지, 집계·파생 읽기 모델에도 원본이 남지 않았는지까지 확인해야 합니다.
- **프로젝션 쪽도 함께 지워야 합니다.** 이벤트가 crypto-shredded여도 읽기 모델에 복호화된 이름이 남아 있으면 소용없습니다. 삭제 요청 시 읽기 모델·검색 인덱스·캐시·백업 정책을 모두 조사합니다.
- **부정 확정이 아니라 정정 이벤트**로 바로잡습니다. `AddressChanged`·`OrderCorrected` 같은 보완 이벤트로 사실을 수정하고, 잘못 적힌 PII만 5.4의 방법으로 제거합니다.
- **보관 기간과 파티셔닝**: 보관 기간이 지나면 파티션을 DROP하거나 기록을 파기합니다. 백업·PITR 보관 기간도 같은 정책을 따르도록 [PostgreSQL 백업·PITR과 재해 복구 실무 설계](/posts/postgresql-backup-pitr-dr-design/)와 함께 설계합니다.

## 6. 실무 도입 체크리스트와 기존 글 연결

### 6.1 도입 전 질문

- [ ] 이 시스템의 상태를 **이벤트로 재구성**해야 하는가? 이력·감사만 필요하면 Outbox·CDC·원장으로 충분하지 않은가?
- [ ] 읽기 모델이 하나를 넘거나 자주 바뀌는가? 프로젝션을 여러 개 운영할 사람이 있는가?
- [ ] 스트림 ID는 무엇이고, 한 스트림의 일관성 경계는 어디까지인가? 트랜잭션이 두 스트림을 동시에 바꿔야 하는 경우가 있는가?
- [ ] 이벤트에 PII가 들어가는가? 들어간다면 키 관리·삭제 절차를 설계했는가?
- [ ] 이벤트 볼륨(일 수, 보관 기간, DB 크기)과 인덱스·VACUUM·파티셔닝 계획이 있는가?
- [ ] 스키마 버전·업캐스터 규칙과 배포 순서(읽기 먼저, 쓰기 나중)가 문서화됐는가?
- [ ] 리빌드에 걸리는 시간과 리빌드 중 DB 부하를 측정했는가?
- [ ] KurrentDB·Axon·Marten 같은 프레임워크를 쓸 경우, 버전·라이선스(예: KurrentDB 26.2는 다중 노드에 라이선스)를 확인했는가?

### 6.2 장애 대응 포인트

| 증상 | 먼저 볼 것 | 대응 |
|---|---|---|
| 프로젝션 지연(lag) 증가 | 체크포인트와 HWM 차이, 워커 수·배치 크기 | 병렬화, 배치 크기 조정, 핸들러의 외부 호출 제거 |
| 체크포인트가 한 곳에서 멈춤 | 갭 경과 시간, `pg_stat_activity`의 `idle in transaction` | 장기 트랜잭션 종료·`idle_in_transaction_session_timeout`, 생존 증거 확인 후에만 스킵 |
| 읽기 모델에 특정 이벤트 누락 | 건너뛴 구간 로그·`skipped_ranges`, 이벤트 스토어 원본 존재 여부 | HWM을 안전한 지점으로 되돌리거나 해당 스트림만 재적용·리빌드 |
| 핸들러 예외로 배치 반복 실패 | 독성(poison) 이벤트, deserialization 오류 | 이벤트 격리 테이블·DLQ로 이동, 업캐스터 수정 후 재적용 |
| 스냅샷과 이벤트 불일치 | 스냅샷 스키마·버전, 최근 업캐스터 변경 | 스냅샷 무효화 후 전체 이벤트로 폴백 |
| append 409 급증 | 같은 스트림에 대한 경합, 재시도 정책 | 스트림 설계 재검토(경계가 너무 좁은지), 제한된 재시도·지터 |
| 프로젝션 리빌드가 너무 오래 걸림 | 이벤트 수, 배치 크기, 인덱스·부하 | 블루-그린 리빌드 병렬화, 리빌드 전용 워커, 시간 측정을 정기 훈련 |

### 6.3 함께 보면 좋은 글

- 이벤트 발행의 안전한 패턴: [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)
- 사가·보상 트랜잭션: [Saga 패턴 분산 트랜잭션 실무 설계](/posts/saga-pattern-distributed-transaction-design/)
- 금액 정합성과 원장: [복식부기 원장과 결제 정산 실무 설계](/posts/double-entry-ledger-payment-design/)
- DB 변경을 이벤트로: [CDC·Debezium과 PostgreSQL 논리적 복제 실무 설계](/posts/cdc-debezium-postgresql-production-design/)
- 장기 실행 오케스트레이션: [Temporal과 Durable Execution 실무 설계](/posts/temporal-durable-execution-spring-boot-design/)
- 재시도와 중복 방어: [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)
- 인덱스·VACUUM·파티셔닝: [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/) · [PostgreSQL VACUUM과 Autovacuum 실무 튜닝](/posts/postgresql-vacuum-autovacuum-tuning/) · [PostgreSQL 파티셔닝과 데이터 보관 실무 설계](/posts/postgresql-partitioning-retention-design/)
- 이벤트 ID와 정렬 가능한 식별자: [분산 ID 생성 실무 설계](/posts/distributed-id-uuidv7-tsid-snowflake-design/)
- 브라우저로 프로젝션 결과 흘려보내기: [SSE vs WebSocket 실무 설계](/posts/sse-vs-websocket-realtime-design/)
- 무중단 스키마 변경: [무중단 스키마 마이그레이션 실무 설계](/posts/zero-downtime-schema-migration/)

Event Sourcing은 "이벤트를 저장한다"는 아이디어보다 **그 이벤트를 안전하게 읽고, 다시 계산하고, 진화시키는 운영 규칙**이 성패를 가릅니다. 낙관적 동시성을 데이터베이스 제약에 맡기고, High-Water Mark를 넘어서 건너뛰지 않게 하며, 프로젝션을 언제든 다시 만들 수 있게 두고, 이벤트 스키마와 개인정보 정책을 처음부터 설계하면 Event Sourcing의 이점을 오래 유지할 수 있습니다.
