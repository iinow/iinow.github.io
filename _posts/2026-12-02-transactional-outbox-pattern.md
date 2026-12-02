---
layout: post
title: "Transactional Outbox 패턴 실무 설계 — 이중 쓰기부터 SKIP LOCKED 폴링, Debezium CDC, 파티션 정리까지"
summary: "주문은 커밋됐는데 이벤트만 사라지는 이중 쓰기 문제를 DB 한 곳에만 쓰는 방식으로 없애는 Transactional Outbox를, PostgreSQL 파티션 테이블·부분 인덱스·FOR UPDATE SKIP LOCKED 폴링 릴레이·Debezium 3.7.1.Final EventRouter CDC 두 갈래로 설계합니다. 같은 애그리거트의 순서 보장, 독약 메시지와 DLQ, 최소 1회 전달 뒤 컨슈머 멱등성, 복제 슬롯 WAL 누적과 파티션 DROP 정리까지 운영 기준으로 정리했습니다."
image: /img/og/transactional-outbox-pattern.png
image_alt: "Transactional Outbox 패턴 실무 설계 — 이중 쓰기부터 SKIP LOCKED 폴링, Debezium CDC, 파티션 정리까지"
category: 개발
lang: ko
ref: transactional-outbox-pattern
---

<dl class="facts">
  <div><dt>폴링 배치</dt><dd>200<small>건</small></dd></div>
  <div><dt>전달 보장</dt><dd>최소 1회<small> at-least-once</small></dd></div>
  <div><dt>CDC 기준판</dt><dd>3.7.1<small>.Final</small></dd></div>
  <div><dt>정리 방식</dt><dd>DROP<small> PARTITION</small></dd></div>
</dl>

## 두 개의 저장소에 한 번에 쓰려 할 때

주문 API 하나를 생각해 봅시다. 주문을 `orders` 테이블에 넣고, 같은 일이 일어났다는 사실을 카프카에 이벤트로 내보내야 합니다. 코드는 이렇게 생겼습니다.

```java
orderRepository.save(order);              // 1. DB 커밋
kafkaTemplate.send("order-created", ev);  // 2. 브로커 발행
```

이 두 줄 사이에는 항상 틈이 있습니다. 그 틈에서 무엇이 실패하느냐에 따라 서로 다른 거짓말이 생깁니다.

- **1은 성공, 2는 실패**: 주문은 있는데 이벤트가 없습니다. 재고·배송·정산 서비스는 이 주문을 영원히 모릅니다. 로그를 뒤져 수동으로 다시 쏘기 전까지는요.
- **2는 성공, 1은 실패**: 세상에는 주문이 없는데 "주문이 생성됐다"는 이벤트가 돌아다닙니다. 컨슈머가 없는 주문을 조회하다 실패하거나, 더 나쁘게는 자기가 주문을 만들기 시작합니다.

여기에 세 번째도 있습니다. **1과 2가 모두 성공했는데 응답만 유실된 경우**입니다. 이때 클라이언트가 재시도하면 이벤트가 두 개 나갑니다.

이 문제를 "이중 쓰기(Dual Write)"라고 부릅니다. 해결하려고 분산 트랜잭션(2PC)을 떠올리기 쉽지만, 브로커가 XA를 지원하더라도 2PC는 커밋 구간 동안 참여자를 붙잡고, 코디네이터가 죽으면 참여자들이 잠긴 채 남습니다. 결제 몇 건 처리하려고 도입할 물건이 아닙니다.

답은 방향을 바꾸는 것입니다. **두 곳에 쓰지 말고, 한 곳에만 씁니다.** 업무 데이터와 "이 이벤트를 보내야 한다"는 사실을 **같은 로컬 트랜잭션**에 넣고, 브로커 발행은 커밋 이후에 별도 프로세스가 맡습니다. DB가 원자성을 보장하고, 발행 실패는 재시도로 흡수됩니다.

```mermaid
flowchart LR
  subgraph DW["이중 쓰기 · 두 개의 저장소"]
    A1["DB 커밋 성공"] --> A2["브로커 발행"]
    A2 -. "발행 실패" .-> A3["이벤트 유실<br/>주문만 남는다"]
    A4["브로커 발행 성공"] --> A5["DB 커밋"]
    A5 -. "커밋 실패" .-> A6["유령 이벤트<br/>주문은 없다"]
  end
  subgraph OB["Outbox · 한 개의 저장소"]
    B1["업무 데이터 변경"] --> B2["같은 트랜잭션에 outbox INSERT"]
    B2 --> B3["커밋 (원자적)"]
    B3 --> B4["릴레이가 커밋 이후 발행"]
    B4 --> B5["최소 1회 전달 + 재시도"]
  end
```

이 글은 그 "별도 프로세스"를 두 가지 방식으로 설계합니다. 앱 안에서 도는 **폴링 릴레이**와, WAL을 읽는 **Debezium CDC**입니다. 둘은 테이블 모양부터가 다르고, 순서 보장을 얻는 방법도 다릅니다. 마지막에 어떤 상황에서 무엇을 고를지 정리합니다.

## 1. 테이블 설계 — 파티션과 부분 인덱스

Outbox 테이블은 **큐**입니다. 초당 수백 건이 들어오고, 보관 기간이 지나면 통째로 사라져야 합니다. PostgreSQL에서 이 두 요구를 동시에 만족하는 구조는 파티션 테이블입니다.

```sql
CREATE TABLE outbox (
    id             uuid        NOT NULL,
    aggregate_type text        NOT NULL,   -- order, payment, shipment
    aggregate_id   text        NOT NULL,   -- 주문번호 등. 순서의 단위
    event_type     text        NOT NULL,   -- OrderCreated, OrderCancelled
    payload        jsonb       NOT NULL,
    headers        jsonb       NOT NULL DEFAULT '{}'::jsonb,
    created_at     timestamptz NOT NULL DEFAULT now(),
    available_at   timestamptz NOT NULL DEFAULT now(),   -- 백오프 후 재시도 시각
    attempts       smallint    NOT NULL DEFAULT 0,
    locked_until   timestamptz,                          -- 배치를 잡은 릴레이의 임대
    delivered_at   timestamptz,
    last_error     text,
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

-- 주 단위 파티션. 오래된 파티션은 DROP 으로 통째로 지운다.
CREATE TABLE outbox_2026w48 PARTITION OF outbox
    FOR VALUES FROM ('2026-11-23') TO ('2026-11-30');

-- 미전송 건만 담는 부분 인덱스. 배치 조회가 여기에 걸린다.
CREATE INDEX outbox_pending_idx ON outbox (created_at)
    WHERE delivered_at IS NULL;

-- 같은 애그리거트의 순서를 지키기 위한 조회용
CREATE INDEX outbox_aggregate_idx ON outbox (aggregate_id, created_at)
    WHERE delivered_at IS NULL;
```

설계에서 짚고 갈 점이 다섯 가지입니다.

**`PRIMARY KEY`에 `created_at`이 들어가는 이유.** PostgreSQL은 파티션 테이블의 유니크 제약에 파티션 키가 반드시 포함되기를 요구합니다. `PRIMARY KEY (id)`만 걸면 `there is no unique constraint matching given keys for referenced table` 오류가 납니다. 그래서 PK는 `(id, created_at)`이고, 릴레이도 행을 지목할 때 두 값을 함께 씁니다. `id`는 UUID v7처럼 시간순으로 정렬되는 값을 쓰면 인덱스 지역성이 좋아집니다.

**부분 인덱스가 성능의 핵심.** Outbox는 대부분의 행이 "이미 전달됨"입니다. 전체 인덱스는 그 죽은 행까지 담아 커지고, 배치 조회는 그중 살아 있는 0.01%를 찾느라 헤맵니다. `WHERE delivered_at IS NULL` 조건을 인덱스 정의에 넣으면 인덱스 크기가 **현재 밀린 양**에 비례합니다. 정상 상태에서는 몇 MB로 유지되고, 장애로 밀리기 시작하면 그때 커집니다.

**`DELETE` 대신 `DROP TABLE`.** 전달이 끝난 행을 `DELETE`로 지우면 죽은 튜플이 쌓여 `VACUUM`이 따라가야 합니다. 초당 수백 건이면 `VACUUM`이 영원히 밀립니다. 파티션을 `DROP`하면 파일이 사라질 뿐 튜플 정리가 필요 없습니다. 보관 기간(예: 7일)이 지난 파티션을 일 단위로 떨어내는 배치 하나면 정리가 끝납니다.

**`locked_until`은 임대(lease).** 배치를 잡은 릴레이가 발행 도중 죽으면 그 행들은 영원히 잡힌 채로 남습니다. `locked_until`이 지난 행은 다른 릴레이가 다시 가져갈 수 있게 합니다.

**`available_at`은 백오프.** 실패한 행을 즉시 다시 집어 가면 독약 메시지 하나가 배치 전체를 계속 실패시킵니다. 다음 시도 시각을 행에 적어 두고 그 전에는 건너뜁니다.

> 파티션을 쓴다는 것은 **조회 쿼리에 `created_at` 조건을 넣어야 한다**는 뜻이기도 합니다. 파티션 프루닝이 안 되면 매번 모든 파티션을 훑습니다. 배치 조회는 `delivered_at IS NULL AND created_at >= now() - interval '7 days'`처럼 범위를 명시하세요.

## 2. 릴레이 1 — 폴링 + `FOR UPDATE SKIP LOCKED`

가장 손이 적게 가는 방식입니다. 앱 안에 스케줄러를 하나 두고, 짧은 트랜잭션으로 배치를 잡아 발행합니다.

핵심은 **`SKIP LOCKED`**입니다. `FOR UPDATE`만 쓰면 두 번째 릴레이가 첫 번째가 잠근 행에서 **대기**합니다. 배치 하나가 200건을 처리하는 동안 다른 인스턴스는 아무 일도 못 하고, 처리량을 늘리려고 인스턴스를 늘릴수록 대기만 늘어납니다. `SKIP LOCKED`는 잠긴 행을 건너뛰고 다음 행부터 가져갑니다. 여러 릴레이가 같은 테이블을 경합 없이 나눠 먹는 구조가 이 한 단어로 완성됩니다.

```sql
WITH batch AS (
    SELECT id, created_at
      FROM outbox
     WHERE delivered_at IS NULL
       AND available_at <= now()
       AND (locked_until IS NULL OR locked_until < now())
       AND created_at >= now() - interval '7 days'
     ORDER BY created_at
     LIMIT 200
       FOR UPDATE SKIP LOCKED
)
UPDATE outbox o
   SET locked_until = now() + interval '60 seconds',
       attempts     = o.attempts + 1
  FROM batch b
 WHERE o.id = b.id AND o.created_at = b.created_at
RETURNING o.id, o.created_at, o.aggregate_type, o.aggregate_id,
          o.event_type, o.payload, o.headers, o.attempts;
```

한 문장으로 "잡기 + 임대 표시 + 시도 횟수 증가"를 끝냅니다. 이 문장이 커밋되면 행은 잠금에서 풀리고, 다른 릴레이는 `locked_until` 덕분에 그 행을 건너뜁니다.

발행과 마킹은 트랜잭션 밖에서 합니다. **발행을 트랜잭션 안에서 하면 안 됩니다** — 브로커에 이벤트가 나간 뒤 DB가 롤백되면 유령 이벤트가 생깁니다. 우리가 없애려던 그 문제가 그대로 돌아옵니다.

```java
@Component
public class OutboxPoller {

    private static final int BATCH = 200;
    private static final int MAX_ATTEMPTS = 10;

    private final JdbcClient jdbc;
    private final KafkaTemplate<String, String> kafka;

    @Scheduled(fixedDelayString = "${outbox.poll-interval:500}")
    public void poll() {
        var rows = jdbc.sql("""
                WITH batch AS (
                    SELECT id, created_at
                      FROM outbox
                     WHERE delivered_at IS NULL
                       AND available_at <= now()
                       AND (locked_until IS NULL OR locked_until < now())
                       AND created_at >= now() - interval '7 days'
                     ORDER BY aggregate_id, created_at
                     LIMIT :limit
                       FOR UPDATE SKIP LOCKED
                )
                UPDATE outbox o
                   SET locked_until = now() + interval '60 seconds',
                       attempts     = o.attempts + 1
                  FROM batch b
                 WHERE o.id = b.id AND o.created_at = b.created_at
                RETURNING o.id, o.created_at, o.aggregate_type, o.aggregate_id,
                          o.event_type, o.payload::text AS payload, o.headers::text AS headers,
                          o.attempts
                """)
            .param("limit", BATCH)
            .query(OutboxRow.class)
            .list();

        String currentAggregate = null;
        for (OutboxRow row : rows) {
            // 같은 애그리거트의 앞 이벤트가 실패하면 뒤 이벤트는 내보내지 않는다.
            if (row.aggregateId().equals(currentAggregate)) break;

            try {
                var record = new ProducerRecord<>(
                        "outbox.event." + row.aggregateType(),
                        row.aggregateId(),                       // 파티션 키 = 순서 단위
                        row.payload());
                record.headers().add("id", row.id().toString().getBytes(StandardCharsets.UTF_8));
                record.headers().add("type", row.eventType().getBytes(StandardCharsets.UTF_8));
                kafka.send(record).get(5, TimeUnit.SECONDS);      // acks=all 확인까지 기다린다

                jdbc.sql("UPDATE outbox SET delivered_at = now(), last_error = NULL " +
                         "WHERE id = :id AND created_at = :createdAt")
                    .param("id", row.id()).param("createdAt", row.createdAt())
                    .update();
            } catch (Exception e) {
                backoffOrPark(row, e);
                currentAggregate = row.aggregateId();             // 이 애그리거트는 여기서 멈춘다
            }
        }
    }

    private void backoffOrPark(OutboxRow row, Exception e) {
        if (row.attempts() >= MAX_ATTEMPTS) {
            jdbc.sql("""
                    UPDATE outbox
                       SET delivered_at = NULL, locked_until = NULL,
                           last_error = :err, available_at = 'infinity'
                     WHERE id = :id AND created_at = :createdAt
                    """)
                .param("err", abbreviate(e)).param("id", row.id()).param("createdAt", row.createdAt())
                .update();
            return;
        }
        jdbc.sql("""
                UPDATE outbox
                   SET locked_until = NULL,
                       available_at = now() + (interval '1 second' * power(2, attempts))
                                      + (random() * interval '1 second'),
                       last_error = :err
                 WHERE id = :id AND created_at = :createdAt
                """)
            .param("err", abbreviate(e)).param("id", row.id()).param("createdAt", row.createdAt())
            .update();
    }
}
```

전체 흐름은 이렇게 됩니다.

```mermaid
sequenceDiagram
  autonumber
  participant R as 릴레이 인스턴스
  participant P as PostgreSQL
  participant K as Kafka
  R->>P: 배치 잡기 (FOR UPDATE SKIP LOCKED)
  P-->>R: 200건 + locked_until 60초, 커밋
  loop 배치의 각 이벤트
    R->>K: produce (key 는 aggregate_id)
    K-->>R: acks all 확인
    R->>P: UPDATE outbox SET delivered_at = now()
  end
  Note over R,P: ack 와 마킹 사이에 죽으면 다음 주기에 같은 이벤트가 다시 나간다
  Note over R,K: 그래서 Outbox 는 최소 1회 전달이다
```

`delivered_at`을 먼저 쓰고 발행하는 순서로 바꾸면 반대 문제가 생깁니다. 발행 전에 죽으면 **이벤트가 영원히 사라집니다.** Outbox가 막으려는 바로 그 실패입니다. 그래서 순서는 반드시 **발행 → 확인 → 마킹**이고, 그 대가로 중복이 생깁니다. 중복은 컨슈머에서 지울 수 있지만(뒤에서 다룹니다) 유실은 지울 수 없습니다.

### 같은 애그리거트의 순서

`ORDER BY aggregate_id, created_at`과 `break`의 조합은 "순서를 지키는 가장 싼 방법"입니다. 배치가 애그리거트별로 정렬돼 있으니, 어떤 애그리거트의 이벤트가 실패하는 순간 그 뒤 이벤트는 이번 주기에 보내지 않고 다음 주기로 미룹니다. 실패한 이벤트가 백오프로 밀리는 동안 뒤 이벤트가 앞질러 나가는 일이 없습니다.

여기에 함정이 하나 있습니다. **`created_at`은 트랜잭션 시작 시각(`now()`)**이라는 점입니다. 트랜잭션 A가 10:00:00에 시작해 10:00:05에 커밋하고, B가 10:00:01에 시작해 10:00:02에 커밋하면, B의 이벤트가 DB에는 먼저 반영됐는데 `created_at`은 A가 더 이릅니다. 같은 애그리거트를 두 트랜잭션이 동시에 건드리면 폴링은 순서를 **거꾸로** 낼 수 있습니다.

현실적인 대응은 세 가지입니다.

1. **애그리거트 단위 직렬화**: 같은 주문에 대한 변경을 한 트랜잭션씩 처리합니다(비관적 락, 또는 파티션 키 기반 큐). 순서 문제를 원천에서 없앱니다.
2. **버전 필드**: `payload`에 `aggregate_version`을 넣고, 컨슈머가 "지금 버전보다 낮은 이벤트"를 버립니다. 순서가 뒤집혀도 최종 상태가 맞습니다.
3. **버킷 분할**: `hashtext(aggregate_id) % N = worker_idx`로 애그리거트를 릴레이 N대에 고정 배정합니다. 인스턴스마다 자기 버킷만 처리하므로 같은 애그리거트가 두 릴레이에서 동시에 나가지 않습니다. 대신 릴레이를 늘리거나 줄일 때 버킷 재배치가 필요합니다.

```sql
-- 릴레이 3대 중 1번이 맡을 애그리거트만 고르기
AND hashtext(aggregate_id) % 3 = 1
```

## 3. 독약 메시지와 DLQ

실패는 두 종류로 나눠야 합니다. **일시적 실패**(브로커 리더 선출, 타임아웃)는 재시도로 풀립니다. **영구적 실패**(레코드가 브로커의 `max.message.bytes`보다 큼, 스키마 직렬화 오류)는 몇 번을 재시도해도 같은 결과입니다. 이 둘을 구분하지 않으면 독약 메시지 하나가 릴레이를 영원히 붙잡습니다.

- `attempts`를 행에 두고 매 시도마다 증가시킵니다.
- 실패 시 `available_at`을 지수 백오프로 미룹니다(위 코드에서 `2^attempts`초 + 지터).
- `attempts`가 한도(예: 10회)를 넘으면 **`available_at = 'infinity'`**로 격리하고 알람을 띄웁니다. 정상 배치 조회에서 영원히 빠지고, 원인을 고친 뒤 사람이 `available_at = now()`로 되돌리면 다시 흐릅니다.

별도의 DLQ 테이블을 두는 팀도 많습니다. 장점은 "격리된 메시지"를 목록으로 보고 건별로 재투입할 수 있다는 것이고, 단점은 테이블이 둘이 되어 트랜잭션 경계가 하나 늘어난다는 것입니다. 저는 **같은 테이블의 `available_at = 'infinity'`**로 시작하고, 수동 재처리가 잦아지면 DLQ 테이블로 분리하는 순서를 권합니다.

메시지 생애주기는 상태도 하나로 정리됩니다.

```mermaid
stateDiagram-v2
  state "대기" as PENDING
  state "발행 중" as CLAIMED
  state "전달 완료" as DELIVERED
  state "재시도 대기" as BACKOFF
  state "격리 (DLQ)" as DEAD
  [*] --> PENDING: 업무 트랜잭션과 같은 커밋
  PENDING --> CLAIMED: SKIP LOCKED 배치 획득
  CLAIMED --> DELIVERED: 브로커 확인 + delivered_at
  CLAIMED --> BACKOFF: 발행 실패
  BACKOFF --> CLAIMED: available_at 도달
  BACKOFF --> DEAD: attempts 한도 초과
  DEAD --> PENDING: 원인 수정 후 수동 재투입
  DELIVERED --> [*]: 보관 기간 경과 후 파티션 DROP
```

## 4. 릴레이 2 — Debezium CDC의 EventRouter

폴링은 단순하지만 **테이블을 계속 훑습니다**는 대가가 있습니다. 트래픽이 적을 때는 폴링 주기만큼 지연되고, 많을 때는 배치 `UPDATE`가 인덱스에 부담을 줍니다. 이 부담을 DB 밖으로 옮기는 방법이 CDC입니다. PostgreSQL이 WAL에 이미 적어 둔 변경을 Debezium이 읽어 카프카로 흘려보냅니다. 별도 릴레이 코드도, `delivered_at` 마킹도, `UPDATE`도 없습니다.

준비는 DB 쪽 세 가지입니다.

```sql
-- 1. 논리 디코딩 활성화 (재시작 필요)
ALTER SYSTEM SET wal_level = 'logical';
-- postgresql.conf 의 max_replication_slots, max_wal_senders 도 여유 있게

-- 2. outbox 테이블을 발행 대상으로 등록
CREATE PUBLICATION iinow_outbox_pub FOR TABLE outbox;

-- 3. Debezium 계정에 복제 권한과 읽기 권한
ALTER ROLE debezium WITH REPLICATION;
GRANT SELECT ON outbox TO debezium;
```

Outbox 테이블은 EventRouter가 기대하는 기본 컬럼 이름을 써야 합니다. 컬럼명이 다르면 SMT 옵션으로 매핑하면 되지만, 처음이라면 기본값을 따르는 편이 문서와 예제를 그대로 쓸 수 있어 낫습니다.

```sql
CREATE TABLE outbox (
    id            uuid        NOT NULL,
    aggregatetype varchar(255) NOT NULL,   -- 토픽 이름 조각
    aggregateid   varchar(255) NOT NULL,   -- 메시지 키 = 파티션 키
    type          varchar(255) NOT NULL,   -- 이벤트 종류
    payload       jsonb,
    created_at    timestamptz NOT NULL DEFAULT now()
) PARTITION BY RANGE (created_at);
```

커넥터 설정은 이렇게 됩니다.

```properties
connector.class=io.debezium.connector.postgresql.PostgresConnector
plugin.name=pgoutput
slot.name=iinow_outbox
publication.name=iinow_outbox_pub
table.include.list=public.outbox

# outbox 테이블에만 변환을 적용한다
transforms=outbox
transforms.outbox.type=io.debezium.transforms.outbox.EventRouter
transforms.outbox.route.by.field=aggregatetype
transforms.outbox.route.topic.replacement=outbox.event.${routedByValue}
transforms.outbox.table.expand.json.payload=true

# 복제 슬롯이 WAL을 계속 붙잡지 않도록
heartbeat.interval.ms=30000
heartbeat.action.query=SELECT pg_logical_emit_message(false, 'outbox_heartbeat', now()::varchar)
```

동작을 풀어 보면 이렇습니다. `aggregatetype`이 `order`인 행은 `outbox.event.order` 토픽으로, `payment`인 행은 `outbox.event.payment`로 갑니다(`route.topic.replacement`의 `${routedByValue}`가 `route.by.field` 값으로 치환). `aggregateid`는 **카프카 메시지 키**가 되고, 키가 같으면 같은 파티션으로 가므로 같은 주문의 이벤트 순서가 유지됩니다. `id`는 메시지 헤더로 들어가 컨슈머의 중복 제거 키가 됩니다. `table.expand.json.payload=false`(기본)이면 `payload`가 JSON **문자열로 이스케이프**되어 나가므로, 컨슈머가 파싱을 한 번 더 해야 합니다. `true`로 켜면 진짜 JSON 객체가 나갑니다.

```mermaid
sequenceDiagram
  autonumber
  participant A as 주문 서비스
  participant P as PostgreSQL
  participant D as Debezium 커넥터
  participant K as Kafka
  participant C as 컨슈머
  A->>P: BEGIN
  A->>P: INSERT orders
  A->>P: INSERT outbox (aggregatetype=order)
  A->>P: COMMIT
  P-->>D: WAL 스트림 (pgoutput)
  D->>D: EventRouter SMT 변환
  D->>K: outbox.event.order (key 는 aggregateid)
  K-->>C: 파티션 순서대로 전달
```

여기서 폴링 설계와 갈리는 점이 **정리**입니다. EventRouter는 `DELETE` 이벤트를 자동으로 걸러 내고, `UPDATE`는 기본 설정에서 경고만 남기고 무시합니다(`table.op.invalid.behavior`). Outbox 테이블은 **추가만 하는 큐**라는 전제입니다. 그래서 `delivered_at`을 찍어 지우는 방식과 맞지 않습니다. 정리는 역시 **파티션 `DROP`**입니다. DDL은 행 이벤트를 만들지 않으므로 CDC 경로에 아무것도 흘러가지 않습니다.

## 5. 둘을 고르는 기준

| | 폴링 + `SKIP LOCKED` | Debezium CDC + EventRouter |
|---|---|---|
| 지연 | 폴링 주기(보통 200ms~2s) | 수십~수백 ms (WAL 스트리밍) |
| DB 부하 | 주기적 인덱스 스캔 + 배치 `UPDATE` | WAL 디코딩 + 슬롯 유지 |
| 추가 인프라 | 없음 (앱 안 스케줄러) | Kafka Connect 또는 Debezium Server, Kafka |
| 순서 보장 | 직접 설계(정렬·break·버킷) | WAL 커밋 순서 + `aggregateid` 키 |
| 장애 복구 | `attempts`·백오프·격리 직접 구현 | 커넥터 오프셋, 재시작 시 재전송 |
| 정리 | `delivered_at` + 파티션 `DROP` | 파티션 `DROP` (`DELETE`는 자동 필터) |
| 테이블 모양 | 자유 (마킹 컬럼 추가) | EventRouter 기본 컬럼명 권장 |
| 시작 난이도 | 낮음 | 중간~높음 |
| 잘 맞는 상황 | 서비스 1~2개, 팀에 Kafka 운영 인력 없음 | 이미 Kafka·Connect를 쓰고 컨슈머가 여럿 |

제 판단은 이렇습니다. **처음 도입한다면 폴링으로 시작하세요.** 코드 100줄이면 되고, 실패 모드가 전부 우리 테이블 안에서 보입니다. 폴링 주기 때문에 지연이 문제가 되거나, `UPDATE` 부하가 실제로 측정되거나, 컨슈머 팀이 늘어나 토픽 계약을 중앙에서 관리해야 할 때 CDC로 옮기면 됩니다. 테이블을 파티션으로 만들어 두면 이전은 **컬럼 이름과 마킹 컬럼을 정리하는 마이그레이션** 한 번이면 됩니다.

반대 방향도 가능합니다. 이미 Kafka Connect가 돌고 있고 슬롯을 관리할 사람이 있다면 굳이 폴링 코드를 새로 쓸 이유가 없습니다.

## 6. 최소 1회 전달, 그리고 컨슈머의 몫

Outbox는 **최소 1회(at-least-once)**를 보장합니다. 정확히 한 번이 아닙니다.

- 폴링: 발행 성공과 `delivered_at` 마킹 사이에 죽으면 그 이벤트는 다시 나갑니다.
- CDC: 컨슈머 오프셋 커밋 전에 죽으면 커넥터가 같은 WAL 위치부터 다시 읽습니다.

그래서 **컨슈머가 중복을 견뎌야** 합니다. 표준적인 방법은 "처리 기록을 같은 트랜잭션에 남기기"입니다.

```sql
CREATE TABLE consumed_event (
    consumer    text        NOT NULL,   -- 서비스·핸들러 이름
    event_id    uuid        NOT NULL,
    consumed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (consumer, event_id)
);

-- 처리와 기록을 한 트랜잭션에
INSERT INTO consumed_event (consumer, event_id) VALUES ('shipping', :eventId)
ON CONFLICT (consumer, event_id) DO NOTHING;
-- 0행이면 이미 처리한 이벤트 → 커밋하고 오프셋만 넘긴다
```

이 패턴을 인박스(Inbox)라고 부릅니다. `consumed_event`도 무한정 쌓이므로 outbox처럼 보관 기간을 두고 파티션으로 정리해야 합니다. 보관 기간은 **"그 이벤트가 다시 올 수 있는 최대 시간"**보다 길어야 합니다. CDC 재처리 창과 브로커의 보관 기간 중 긴 쪽이 기준입니다.

HTTP 요청 수준의 중복은 다른 문제이고, 그건 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)에서 다뤘습니다. Outbox가 푸는 것은 **"커밋과 발행 사이의 간극"**이고, 멱등성 키가 푸는 것은 **"클라이언트 재시도"**입니다. 같은 단어를 쓰지만 다른 계층의 도구입니다.

## 7. 운영 지표 — 세는 것보다 나이를 봐라

대시보드에 "미전송 건수"를 올리면 판단이 어려워집니다. 트래픽이 몰리면 정상 상태에서도 1만 건이 쌓이고, 트래픽이 없으면 장애인데도 3건입니다. 봐야 할 것은 **나이**입니다.

```sql
-- 1. 가장 오래된 미전송 행의 나이 (초). 이게 알람 기준이다.
SELECT coalesce(max(extract(epoch FROM now() - created_at)), 0) AS oldest_seconds
  FROM outbox
 WHERE delivered_at IS NULL
   AND available_at <> 'infinity';

-- 2. 격리된(독약) 행 수
SELECT count(*) AS poisoned
  FROM outbox
 WHERE available_at = 'infinity';
```

- **`oldest_seconds`**: 60초 넘으면 경고, 5분 넘으면 심각. "이벤트가 흐르고 있는가"에 대한 직접적인 답입니다. 건수는 처리량, 나이는 건강 상태입니다.
- **`poisoned`**: 0이 아니면 사람이 봐야 합니다. 알람은 1건이라도 즉시.
- **`attempts` 분포**: 재시도가 늘고 있으면 브로커나 스키마에 문제가 있다는 신호입니다.

같은 원칙이 CDC 쪽에도 적용됩니다. 커넥터가 살아 있는지는 "메시지가 나오는가"로 알 수 없습니다(트래픽이 없을 때는 정상적으로도 안 나옵니다). 봐야 할 것은 **복제 슬롯이 WAL을 얼마나 붙잡고 있는가**입니다.

```sql
SELECT slot_name, active, wal_status,
       pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)) AS retained_wal,
       pg_size_pretty(safe_wal_size) AS headroom,
       now() - inactive_since        AS idle_for
  FROM pg_replication_slots
 WHERE slot_name = 'iinow_outbox';
```

`wal_status`가 `reserved` → `extended` → `unreserved` → `lost`로 흐르고, `unreserved`에 들어가면 다음 체크포인트에서 슬롯이 무효화될 수 있습니다. 슬롯이 `lost`가 되면 그 사이의 변경은 **다시 읽을 수 없습니다**. 재동기화가 필요합니다.

여기서 기본값을 반드시 확인하세요. **`max_slot_wal_keep_size`의 기본값은 `-1`, 즉 무제한입니다.** 커넥터가 멈춘 채 방치되면 슬롯이 WAL을 계속 붙잡아 디스크가 찹니다. 값을 정해 두면(예: `16GB`) 그 한도를 넘는 순간 슬롯이 무효화되어 **복제가 끊기는 대신 디스크가 살아남습니다**. 어느 쪽이 나은지는 서비스에 따라 다르지만, 정하지 않고 두는 것은 선택이 아닙니다. `safe_wal_size`는 `-1`일 때 `NULL`로 나옵니다. 그 `NULL`이 "얼마나 남았는지 알 수 없다"는 뜻이라는 점을 기억하세요.

PostgreSQL 18부터는 **`idle_replication_slot_timeout`**으로 이 상황을 자동 정리할 수 있습니다. 0(기본)이면 비활성이고, 값을 주면 그 시간 이상 쓰이지 않은 슬롯을 다음 체크포인트에서 무효화합니다. 커넥터가 오래 죽어 있을 때 디스크를 지키는 안전장치입니다.

## 8. 체크리스트

- [ ] 업무 데이터와 outbox 행이 **같은 트랜잭션**에 들어가는가? (서비스 안에서 `@Transactional` 하나로 묶였는가)
- [ ] 발행을 트랜잭션 **밖에서** 하는가? (커밋 후 발행)
- [ ] `PRIMARY KEY`에 파티션 키(`created_at`)가 포함됐는가?
- [ ] 미전송 조회가 **부분 인덱스**를 타는가? (`EXPLAIN`으로 확인)
- [ ] `SKIP LOCKED`를 쓰는가? 임대(`locked_until`) 만료를 되찾는 경로가 있는가?
- [ ] 순서: 같은 애그리거트가 동시에 두 릴레이에서 나가지 않는가? 아니면 `aggregate_version`으로 컨슈머가 방어하는가?
- [ ] 실패에 백오프가 있고, 한도 초과 시 격리·알람이 있는가?
- [ ] 컨슈머가 `event_id`로 중복을 제거하는가? 그 기록도 정리되는가?
- [ ] 보관 정리가 `DELETE`가 아니라 **파티션 `DROP`**인가?
- [ ] 알람이 **미전송 건수**가 아니라 **가장 오래된 미전송 행의 나이**인가?
- [ ] CDC라면 복제 슬롯 `wal_status`·`retained_wal` 감시와 `max_slot_wal_keep_size` 설정이 있는가?

Outbox 패턴은 새로운 인프라가 아니라 **테이블 하나와 순서 하나**에 대한 약속입니다. 업무 데이터와 이벤트를 같은 커밋에 넣고, 발행은 커밋 이후로 미루고, 중복은 컨슈머가 지운다. 이 세 줄이 지켜지면 이벤트 유실과 유령 이벤트는 사라집니다. 어느 하나를 "나중에 하자"고 미루면, 그 미룬 자리에서 조용히 데이터가 어긋나기 시작합니다.
