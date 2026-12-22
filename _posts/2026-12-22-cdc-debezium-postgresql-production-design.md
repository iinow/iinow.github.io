---
layout: post
title: "CDC·Debezium과 PostgreSQL 논리적 복제 실무 설계 — WAL 폭주, 페일오버 슬롯, Outbox EventRouter까지"
summary: "Debezium 3.8.0.Final과 PostgreSQL 15~19 기준으로 논리적 복제 원리, WAL 폭주 3중 방어, 페일오버 슬롯과 pg_upgrade, Outbox EventRouter의 실무 설정과 함정을 정리합니다."
image: /img/og/cdc-debezium-postgresql-production-design.png
image_alt: "CDC·Debezium과 PostgreSQL 논리적 복제 실무 설계 — WAL 폭주, 페일오버 슬롯, Outbox EventRouter까지"
category: 개발
lang: ko
ref: cdc-debezium-postgresql-production-design
---

<dl class="facts">
  <div><dt>Debezium</dt><dd class="long">3.8.0</dd></div>
  <div><dt>지원 버전</dt><dd class="long">PG 15–19</dd></div>
  <div><dt>유휴 슬롯 상한</dt><dd class="long">PG 18+</dd></div>
  <div><dt>출력 플러그인</dt><dd class="long">pgoutput</dd></div>
</dl>

CDC(Change Data Capture)는 데이터베이스가 이미 남기는 로그를 읽어 변경 이벤트를 흘려보내는 방식입니다. PostgreSQL에서는 WAL(Write-Ahead Log)을 **논리적 디코딩(logical decoding)** 으로 풀어내고, 그 결과를 Kafka 같은 브로커로 내보냅니다. Debezium의 PostgreSQL 커넥터는 이 계층 위에서 동작하며, **2026년 12월 17일 Debezium 3.8.0.Final**이 GA로 나왔습니다. PostgreSQL 19와 SQL Server 2025를 지원하고, PostgreSQL 커넥터에는 셧다운 중 복제 스트림을 비워 내는 옵션과 `pgoutput` 문자열 디코딩 최적화가 들어왔습니다.

운영에서 CDC를 어렵게 만드는 것은 "변경을 잡아 카프카로 보낸다"는 본체보다 **그 바깥의 실패 모드**입니다. 슬롯을 만든 뒤 커넥터가 멈추면 WAL이 무한정 쌓여 프라이머리 디스크가 차고, 반대로 슬롯을 무효화하면 다시 스냅샷을 떠야 합니다. 프라이머리를 넘기면 논리 슬롯이 사라지고, 오래된 outbox 테이블을 다시 스냅샷하면 이미 보낸 이벤트가 다시 나갑니다. 이 글은 **Debezium 3.8.0.Final과 PostgreSQL 15~19**를 기준으로, CDC를 운영에 올리기 전에 정해야 할 것들을 코드와 SQL로 정리합니다.

1. CDC 아키텍처와 논리적 복제 원리 — WAL, 슬롯, 발행, 스냅샷
2. Debezium 3.8.0.Final 주요 변화와 PostgreSQL 15~19 호환성
3. WAL 폭주 원인과 3중 방어 — `max_slot_wal_keep_size` · `idle_replication_slot_timeout` · `heartbeat.action.query`
4. Failover Slots와 무중단 `pg_upgrade`, 스냅샷 전략
5. Outbox EventRouter SMT 실무 설정과 흔한 함정
6. 운영 모니터링 SQL, 장애 대응 런북, 배포 전 체크리스트

## 1. CDC 아키텍처와 논리적 복제 원리

### 1.1 WAL을 읽는 CDC의 세 부품

PostgreSQL의 모든 변경은 테이블 페이지에 바로 덮어쓰이기 전에 **WAL**에 먼저 기록됩니다. 논리적 디코딩은 이 물리 로그를 읽어 "어느 테이블의 어느 행이 어떻게 바뀌었는가"라는 논리적 메시지로 바꾸는 기능이고, 이 과정에 세 가지 부품이 필요합니다.

- **출력 플러그인(output plugin)**: WAL 레코드를 소비자가 읽을 형식으로 바꿉니다. PostgreSQL이 기본으로 내장한 것이 `pgoutput`이고, PostgreSQL 자신의 논리적 복제도 이것을 씁니다. Debezium은 `pgoutput` 또는 커뮤니티 관리형 `decoderbufs`를 지원하며, `plugin.name`의 **기본값은 `decoderbufs`** 라서 `pgoutput`을 쓸 때는 반드시 명시해야 합니다.
- **복제 슬롯(replication slot)**: 디코딩 시작 위치와 아직 소비되지 않은 WAL 위치를 기억하는 영속 객체입니다. 슬롯이 살아 있는 한 PostgreSQL은 그 위치 이전의 WAL과 디코딩에 필요한 시스템 카탈로그 행을 지우지 않습니다. 슬롯 이름은 클러스터 전체에서 유일해야 하고, 한 시점에 하나의 소비자만 끌어갈 수 있습니다.
- **발행(publication)**: `pgoutput`에게 "어느 테이블의 변경을 내보낼지" 알려 주는 객체입니다. `CREATE PUBLICATION cdc_pub FOR TABLE public.orders, public.order_items;`처럼 테이블을 나열하거나 `FOR ALL TABLES`로 전체를 포함합니다. 발행이 `FOR ALL TABLES`인데 커넥터의 `table.include.list`가 작으면, 슬롯은 여전히 모든 테이블 변경을 디코딩합니다. 필터를 커넥터에만 맡기지 말고 발행에도 반영하는 편이 안전합니다.

여기에 `REPLICA IDENTITY`가 붙습니다. `UPDATE`와 `DELETE` 이벤트의 `before` 값은 PK 또는 `REPLICA IDENTITY`로 지정한 컬럼으로 만들어집니다. PK 없는 테이블은 `REPLICA IDENTITY FULL`을 쓰거나 CDC 대상에서 빼는 것이 낫습니다. PK 없는 테이블의 `REPLICA IDENTITY FULL`은 WAL 크기를 크게 늘립니다.

```mermaid
flowchart TD
  A["애플리케이션 트랜잭션<br/>INSERT · UPDATE · DELETE"] --> B["PostgreSQL WAL<br/>wal_level = logical"]
  B --> C["논리 디코딩 pgoutput<br/>발행(publication) 필터"]
  C --> D["복제 슬롯<br/>restart_lsn<br/>confirmed_flush_lsn"]
  D --> E["Debezium 커넥터<br/>스냅샷 · 오프셋 · 스키마 이력"]
  E --> F["Kafka 토픽<br/>topic.prefix.schema.table"]
  F --> G["다운스트림 컨슈머<br/>인박스 중복 제거"]
```

### 1.2 슬롯이 기억하는 두 LSN과 최소 1회 전달

슬롯 화면(`pg_replication_slots`)에서 가장 먼저 볼 컬럼은 두 LSN입니다.

| 컬럼 | 뜻 | 운영에서 읽는 법 |
|---|---|---|
| `restart_lsn` | 이 슬롯을 위해 PostgreSQL이 **아직 지우지 못한 가장 오래된 WAL**의 위치 | `pg_current_wal_lsn()`과의 차이가 곧 슬롯이 붙잡고 있는 WAL 크기다 |
| `confirmed_flush_lsn` | 소비자가 **여기까지 받았다고 확인한** 위치 | `restart_lsn`과 벌어져 있으면 슬롯은 전진했지만 디코딩·재전송이 진행 중이거나 `restart_lsn` 정리가 늦은 것 |
| `active` / `inactive_since` | 지금 스트리밍 중인가, 언제부터 유휴인가 | `active=false`가 오래 지속되면 커넥터 장애·중지 또는 방치된 슬롯 |
| `wal_status` | `reserved`, `extended`, `unreserved`, `lost` | `unreserved`는 다음 체크포인트에 WAL이 지워질 수 있다는 경고, `lost`는 사용 불가 |
| `safe_wal_size` | `lost`가 되지 않고 더 쓸 수 있는 WAL 바이트 | `max_slot_wal_keep_size`가 `-1`이거나 슬롯이 `lost`면 `NULL` |

중요한 성질이 하나 있습니다. **슬롯의 현재 위치는 체크포인트에서만 디스크에 기록됩니다.** 그래서 서버가 크래시하면 슬롯이 직전 체크포인트 위치로 돌아갈 수 있고, 그 사이의 변경이 다시 전송됩니다. 여기에 Kafka Connect 오프셋 커밋과 WAL 스트리밍 사이의 간극이 더해지므로, Debezium CDC는 **최소 1회(at-least-once)** 전달입니다. 중복은 정상이며, 컨슈머가 이벤트 `id`나 업무 키로 멱등 처리를 해야 합니다. 이벤트 소비 쪽의 인박스 패턴과 재시도·DLQ 설계는 [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)와 [Kafka 컨슈머 재시도와 DLQ 실무 설계](/posts/kafka-consumer-retry-dlq-design/)에서 다뤘습니다.

### 1.3 운영 전에 정해야 할 PostgreSQL 설정과 권한

`wal_level`은 서버 시작 시에만 바뀌고(재시작 필요), 슬롯·발신자 수는 여유 있게 잡아야 합니다. **PostgreSQL 19부터는 예외**가 있습니다. `wal_level=replica`여도 논리 슬롯이 하나 생기면 서버가 `effective_wal_level`을 `logical`로 자동으로 올리고, 마지막 논리 슬롯이 삭제·무효화되면 다시 `replica`로 내려갑니다. 이때 스탠바이에 동기화된 논리 슬롯이 무효화될 수 있으니, 스탠바이를 쓰는 클러스터라면 프라이머리에 `wal_level=logical`을 명시하는 편이 안전합니다.

```sql
-- postgresql.conf (wal_level 변경은 재시작 필요, 나머지는 reload로 반영)
wal_level = logical
max_wal_senders = 20          -- 스탠바이 + 커넥터 + 재연결 여유
max_replication_slots = 20    -- 물리 슬롯 + 논리 슬롯 + 교체용 여유
max_slot_wal_keep_size = '20GB'      -- 슬롯이 붙잡을 수 있는 WAL 상한 (초과 시 무효화)
idle_replication_slot_timeout = '3d' -- PostgreSQL 18+, 비활성 슬롯 시간 상한 (초과 시 무효화)
```

```sql
-- 전용 복제 계정: 애플리케이션 계정과 분리한다
CREATE ROLE debezium LOGIN PASSWORD :'debezium_password';
ALTER ROLE debezium WITH REPLICATION;
GRANT USAGE ON SCHEMA public TO debezium;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO debezium;
GRANT EXECUTE ON FUNCTION pg_logical_emit_message(boolean, text, text) TO debezium;

-- 발행은 커넥터에 맡기지 말고 미리 만든다 (커넥터 계정에 superuser가 필요 없도록)
CREATE PUBLICATION cdc_pub FOR TABLE public.orders, public.order_items, public.outbox;
```

`pg_logical_emit_message`는 기본으로 `PUBLIC`에 실행 권한이 열려 있지만, 권한을 회수해 하드닝한 클러스터라면 위 `GRANT EXECUTE`가 필요합니다. 커넥터가 발행을 직접 만들게 두면 `pgoutput`에서 `CREATE` 권한이나 superuser가 필요해지므로, 운영에서는 발행을 미리 만들고 `publication.autocreate.mode=disabled`로 기동 실패를 일찌감치 드러내는 편이 낫습니다.

### 1.4 스냅샷과 WAL 스트리밍의 경계

커넥터는 처음 시작할 때 `REPEATABLE READ` 수준의 일관된 시점에서 테이블을 읽어 **스냅샷** 이벤트(`op=r`)를 내보내고, 그 시점의 LSN부터 WAL 스트리밍을 이어 붙입니다. 스냅샷이 중간에 실패하면 오프셋에 완료가 기록되지 않으므로 다시 시작할 때 스냅샷을 처음부터 다시 합니다. 그래서 스냅샷이 긴 큰 테이블은 끝까지 가는지, 그 사이 WAL이 얼마나 쌓이는지(1.2절의 LSN 차이)를 반드시 지켜봐야 합니다. 스냅샷 모드별 선택과 함정은 4.3절에서 정리합니다.

## 2. Debezium 3.8.0.Final 주요 변화와 PostgreSQL 15~19 호환성

### 2.1 릴리스 기준선: 3.8.0.Final (2026-12-17)

2026년 12월 22일 기준으로 확인한 Debezium 3.8의 테스트 매트릭스는 다음과 같습니다.

| 구성요소 | 3.8.0.Final 기준 | 메모 |
|---|---|---|
| Java | 17+ (커넥터), 21+ (Server·Operator·Outbox·Quarkus 익스텐션) | AI 의사결정 SMT 등 일부 기능은 21+ |
| Kafka Connect | 3.1 이상 | |
| PostgreSQL | **15, 16, 17, 18, 19** | PostgreSQL 14는 2026-11-12 업스트림 EOL로 매트릭스에서 제외(dbz#3178) |
| 출력 플러그인 | `pgoutput`, `decoderbufs` | `pgoutput`은 PostgreSQL 내장 |
| PostgreSQL JDBC | `42.7.15` | 보안 릴리스 |

이번 릴리스의 다른 축은 Elasticsearch 싱크 커넥터 신설, JDBC 싱크의 공용 싱크 프레임워크 기본화, Oracle 트랜잭션 버퍼 재작성 등입니다. 이 글의 관심사인 PostgreSQL 커넥터와 그 주변만 짚으면 이렇습니다.

### 2.2 PostgreSQL 커넥터의 주요 변화

| 변화 | 기본값·조건 | 운영에 미치는 영향 |
|---|---|---|
| `database.shutdown.drain.timeout.ms` | `0` (비활성) | 서버가 fast shutdown으로 일반 연결을 끊어도 남은 복제 스트림을 제한 시간까지 비워 내고 마지막 처리 커밋 LSN을 확인합니다(dbz#2951). PG 17+ `pg_upgrade`가 논리 슬롯을 옮기려면 모든 변경이 확인돼 있어야 하므로, 무중단에 가깝게 올리려면 켭니다 |
| `pgoutput` 문자열 디코딩 최적화 | 항상 | 길이 접두사 문자열 1.4~2배, null 종료 문자열 최대 4.6배 처리량 향상, GC 부담 감소(dbz#2710) |
| `include.schema.comments` | `false` | 켜면 스냅샷·스키마 갱신 시 읽은 컬럼 코멘트를 이벤트 스키마 문서에 실어 보냅니다(dbz#2534) |
| 슬롯·오프셋 불일치 경고 | 항상 | 시작 시 슬롯과 저장된 오프셋이 어긋나면 경고하고, WAL을 기다리는 동안 주기적으로 `offset.mismatch.strategy`를 검토하라는 경고를 남깁니다(dbz#1337) |
| `text[]`·`varchar[]` 기본값 | 수정 | `DEFAULT '{}'` 같은 배열 기본값이 스키마에 반영됩니다(dbz#1269) |
| `ENUM` 배열의 `NULL` 원소 | 스키마 변경 | `ARRAY['plain', NULL]`이 보존됩니다. 요소 스키마가 required에서 optional로 바뀌어 Avro·Schema Registry에서 새 스키마 버전이 생깁니다(dbz#2771) |
| `VARBIT(1)` 매핑 | 스키마 변경 | boolean이 아니라 `io.debezium.data.Bits`(BYTES)로 내보냅니다. `BIT(1)`은 여전히 boolean입니다(dbz#2772) |
| PostgreSQL 19 지원 | — | `pgoutput`·`decoderbufs` 모두 PostgreSQL 19로 테스트했고 `quay.io/debezium/postgres:19` 이미지가 제공됩니다(dbz#2228) |

Beta1에서는 **무효화된 슬롯을 무한히 재시도하면서 태스크가 `RUNNING`으로 남던 문제**도 수정됐습니다. 3.7 이하에서 슬롯이 `lost`가 됐는데 커넥터 화면이 초록색으로 보였다면, 3.8에서는 실패로 드러납니다. 모니터링에서 슬롯 상태를 직접 보는 것이 여전히 필요한 이유입니다.

### 2.3 업그레이드 전에 확인할 것 — JDBC 드라이버와 다운스트림 계약

- **JDBC 42.7.15**: `sslmode`를 설정하지 않은 채 드라이버 `ssl` 속성에 잘못된 값을 넘기면 드라이버가 이를 거부합니다. 커넥터나 JDBC 싱크에 드라이버 속성을 직접 넘기고 있다면 `sslmode`를 명시하세요.
- **PostgreSQL 14**: 지원 매트릭스에서 빠졌습니다. 14를 쓰고 있다면 15~19로 올리는 계획과 함께 Debezium 3.8로 올리는 것이 순서입니다.
- **스키마 계약**: `ENUM` 배열 요소 스키마(optional 전환), `VARBIT(1)`(BOOLEAN→BYTES)은 다운스트림 역직렬화를 깨뜨릴 수 있습니다. Schema Registry 호환성 규칙과 컨슈머 코드를 먼저 점검합니다.
- **JDBC 싱크**: 레거시 모드가 제거되고 `buffer.mode` 기본값 `deduplication`(같은 키의 최신 이벤트만 기록)으로 동작이 바뀌었습니다. 모든 이벤트를 쓰려면 `buffer.mode=passthrough`로 지정합니다.
- **Debezium Server**: Kafka 싱크의 `wait.message.delivery.timeout.ms` 기본값이 `0`이 되어 프로듀서 `delivery.timeout.ms`에 맡깁니다. 30초를 가정했다면 명시적으로 설정합니다.

### 2.4 기준 커넥터 설정

Kafka Connect REST로 등록할 기준 설정입니다. `plugin.name`을 빼면 기본값 `decoderbufs`가 쓰이므로 `pgoutput`을 명시하는 것이 첫 번째 체크포인트입니다.

```json
{
  "name": "commerce-cdc",
  "config": {
    "connector.class": "io.debezium.connector.postgresql.PostgresConnector",
    "tasks.max": "1",
    "database.hostname": "pg-primary.internal",
    "database.port": "5432",
    "database.user": "debezium",
    "database.password": "${file:/opt/kafka/secrets/pg.properties:debezium_password}",
    "database.dbname": "commerce",
    "topic.prefix": "commerce",
    "plugin.name": "pgoutput",
    "slot.name": "debezium_commerce",
    "slot.drop.on.stop": "false",
    "publication.name": "cdc_pub",
    "publication.autocreate.mode": "disabled",
    "table.include.list": "public.orders,public.order_items,public.outbox",
    "schema.history.internal.kafka.bootstrap.servers": "kafka-1:9092,kafka-2:9092",
    "schema.history.internal.kafka.topic": "schema-changes.commerce",
    "heartbeat.interval.ms": "10000",
    "heartbeat.action.query": "SELECT pg_logical_emit_message(false, 'heartbeat', now()::varchar)",
    "status.update.interval.ms": "10000",
    "database.shutdown.drain.timeout.ms": "120000",
    "provide.transaction.metadata": "false"
  }
}
```

`tasks.max`는 PostgreSQL 커넥터에서 1입니다. `topic.prefix`는 바꾸지 말아야 할 값이고, 스키마 이력 토픽(`schema.history.internal.kafka.topic`)은 압축(compact) 토픽이어야 합니다. `slot.drop.on.stop`은 기본값 `false`이며, Debezium 문서도 이 옵션을 테스트 전용으로 못 박고 있습니다.

## 3. WAL 폭주 원인과 3중 방어

### 3.1 슬롯이 WAL을 붙잡는 전형적인 장면

WAL은 클러스터 전체에 하나이고, 슬롯은 **데이터베이스 단위**입니다. 이 비대칭이 대부분의 사고를 만듭니다.

- **같은 인스턴스의 다른 데이터베이스가 바쁠 때**: CDC 대상 데이터베이스가 조용하면 슬롯은 아무 변경도 받지 못해 `confirmed_flush_lsn`이 멈춥니다. 그동안 다른 데이터베이스가 만든 WAL까지 이 슬롯이 붙잡습니다.
- **대상 테이블에는 변경이 없는데 나머지 테이블이 바쁠 때**: 발행이 `FOR ALL TABLES`이거나 커넥터가 모든 테이블 변경을 디코딩하면서 `table.include.list`에서 걸러 내는 구조라면, 커넥터는 이벤트를 거의 내보내지 않아 오프셋 커밋과 LSN 확인이 드물어집니다.
- **커넥터가 중지·실패·삭제됐을 때**: 기본값 `slot.drop.on.stop=false`라 슬롯이 남습니다. 커넥터를 지우고 슬롯을 지우지 않으면 WAL은 영원히 쌓입니다.
- **검증용 슬롯이 방치됐을 때**: 테스트 차트나 다른 도구가 만든 슬롯이 남아 있는 경우입니다. `pg_replication_slots`를 먼저 봐야 하는 이유입니다.
- **긴 스냅샷**: 스냅샷이 도는 동안 스트리밍은 스냅샷 시작 LSN에 머물러 있습니다.

증상은 `pg_wal` 디렉터리 증가, `pg_replication_slots.wal_status`가 `extended`→`unreserved`로 내려가는 경고, 그리고 결국 디스크 부족입니다. `unreserved`가 되면 다음 체크포인트에 WAL이 지워지고 슬롯은 `lost`가 됩니다.

### 3.2 1차 방어 — 저트래픽에서도 슬롯을 전진시킨다: `heartbeat.action.query`

가장 먼저 할 일은 슬롯이 전진할 이유를 만들어 주는 것입니다. `heartbeat.interval.ms`만 켜면 Debezium이 **커넥터 쪽 하트비트 레코드**(기본 토픽 `__debezium-heartbeat.<topic.prefix>`)를 내보내지만, **PostgreSQL에 WAL 레코드를 만들지는 않습니다**. 새 변경이 없으면 확인할 새 LSN도 없으므로 슬롯은 그대로입니다. 그래서 `heartbeat.action.query`를 함께 설정해 주기적으로 실제 변경을 WAL에 씁니다. 두 가지 방법이 있습니다.

**방법 A — 테이블 없는 메시지 (PostgreSQL 14+, `pgoutput` 전용)**

```json
"heartbeat.interval.ms": "10000",
"heartbeat.action.query": "SELECT pg_logical_emit_message(false, 'heartbeat', now()::varchar)"
```

`pg_logical_emit_message`는 WAL에 논리적 디코딩 메시지를 직접 씁니다. Debezium은 이를 `op: "m"` 메시지 이벤트로 읽고, 기본적으로 `<topic.prefix>.message` 토픽으로 내보냅니다. 테이블·권한·발행 등록이 필요 없고, `message.prefix.include.list`/`message.prefix.exclude.list`로 다른 메시지 접두사와 함께 거를 수 있습니다.

**방법 B — 하트비트 테이블 갱신**

```sql
CREATE TABLE public.debezium_heartbeat (
    id         int PRIMARY KEY,
    updated_at timestamptz NOT NULL
);
INSERT INTO public.debezium_heartbeat (id, updated_at) VALUES (1, now())
ON CONFLICT (id) DO NOTHING;
ALTER PUBLICATION cdc_pub ADD TABLE public.debezium_heartbeat;
GRANT SELECT, INSERT, UPDATE ON public.debezium_heartbeat TO debezium;
```

```json
"heartbeat.interval.ms": "10000",
"heartbeat.action.query": "INSERT INTO public.debezium_heartbeat (id, updated_at) VALUES (1, now()) ON CONFLICT (id) DO UPDATE SET updated_at = excluded.updated_at"
```

하트비트 테이블은 **반드시 발행에 포함**되어야 합니다. 테이블이 발행에 없으면 WAL 레코드는 생겨도 커넥터가 소비하지 못해 슬롯이 전진하지 않습니다. 테이블이 생기면 그 변경도 Kafka 토픽으로 흘러가므로, `table.include.list`에 넣되 컨슈머가 무시하게 하거나, 별도 커넥터·필터로 정리합니다. 어느 방법이든 주기는 10~30초면 충분하고, `message.prefix.exclude.list=heartbeat`나 SMT predicate로 다운스트림 토픽을 깔끔하게 유지합니다.

추가로 `lsn.flush.mode` 옵션을 알아 둡니다. 기본값 `connector`는 변경 이벤트를 처리할 때마다 LSN을 확인합니다. `connector_and_driver`는 변경 이벤트가 없을 때도 JDBC 드라이버의 keep-alive가 서버가 보고한 LSN을 확인해, 모니터링 대상이 아닌 WAL 활동(`CHECKPOINT`, `VACUUM`, `pg_switch_wal()`)까지 슬롯이 따라가게 합니다. 다만 슬롯이 저장된 오프셋보다 앞서 갈 수 있으므로 `offset.mismatch.strategy`를 `trust_slot`이나 `trust_greater_lsn`으로 맞춰야 하고, `heartbeat.interval.ms=0`·`provide.transaction.metadata=false`이면 커넥터가 하트비트를 10분(600000ms)으로 자동 설정합니다.

### 3.3 2·3차 방어 — 시간 상한과 크기 상한

하트비트는 예방이고, 사고가 났을 때 **프라이머리를 지키는** 장치가 상한 두 개입니다. PostgreSQL 18부터는 크기와 시간, 두 축의 상한을 모두 걸 수 있습니다.

| | 크기 상한 `max_slot_wal_keep_size` | 시간 상한 `idle_replication_slot_timeout` |
|---|---|---|
| 도입 버전 | PostgreSQL 13+ | **PostgreSQL 18+** |
| 기본값 | `-1` (무제한) | `0` (비활성) |
| 단위 | 지정 없으면 MB | 지정 없으면 초 |
| 재는 대상 | `restart_lsn`이 현재 LSN보다 얼마나 뒤처졌는가 | `pg_replication_slots.inactive_since`로부터 얼마나 유휴였는가 |
| 무효화 시점 | 체크포인트 | 체크포인트(수동 `CHECKPOINT`로 즉시 유도 가능) |
| `invalidation_reason` | `wal_removed` | `idle_timeout` |
| 제외 대상 | — | WAL을 예약하지 않은 슬롯, 스탠바이에서 `synced=true`인 슬롯 |

크기 상한은 **디스크를 지키고 CDC를 버리는** 선택입니다. 한도를 넘으면 다음 체크포인트에 슬롯이 무효화되고 WAL은 지워집니다. 프라이머리는 살지만 커넥터는 다시 스냅샷을 떠야 합니다. 한도는 디스크 여유와 WAL 아카이브·스탠바이 요구량을 뺀 값보다 작게 잡고, 그보다 먼저 경고가 울리게 모니터링을 걸어야 합니다. `max_slot_wal_keep_size`를 설정하면 `pg_replication_slots.safe_wal_size`에 남은 여유가 보입니다.

시간 상한은 **저트래픽 DB에서 크기 상한이 늦게 걸리는 문제**를 잡습니다. 트래픽이 적은 DB의 슬롯은 WAL을 조금만 붙잡은 채 오래 멈춰 있을 수 있는데, 이때 `catalog_xmin`이 고정되어 카탈로그와 테이블 bloat, 심하면 트랜잭션 ID 랩어라운드 방어선까지 밀어 올립니다([PostgreSQL VACUUM과 Autovacuum 실무 튜닝](/posts/postgresql-vacuum-autovacuum-tuning/) 참고). 시간 상한은 이런 슬롯을 `idle_timeout`으로 정리합니다. 무효화된 슬롯은 사라지지 않고 `pg_replication_slots`에 남아 있으므로 직접 `pg_drop_replication_slot()`으로 지웁니다. 서버 로그에는 `invalidating obsolete replication slot`이 남습니다.

시간 상한에는 미묘한 함정이 있습니다. **`inactive_since`는 서버 재시작 시 현재 시각으로 다시 초기화됩니다.** 방치된 슬롯이 있어도 재시작 한 번이면 유예 기간을 처음부터 다시 받습니다. 또한 값은 `postgresql.conf`에서 바꾸고 reload로 반영되며(설정은 `sighup`), 체크포인트 때만 검사하므로 `checkpoint_timeout`만큼 늦게 걸릴 수 있습니다. 운영 중인 커넥터를 일시 중지했다가 3일 뒤 재개하면 슬롯이 이미 무효화돼 있을 수 있다는 뜻이기도 합니다.

```mermaid
flowchart TD
  A["슬롯이 붙잡은 WAL 증가<br/>pg_replication_slots 확인"] --> B{"heartbeat.action.query로<br/>저트래픽 DB에 WAL을 만드는가"}
  B -->|"예"| C["슬롯이 계속 전진<br/>catalog_xmin 고정 해소"]
  B -->|"아니요"| D{"PG 18+이고<br/>idle_replication_slot_timeout 설정했는가"}
  D -->|"예"| E["유예 시간 뒤 idle_timeout<br/>슬롯 무효화 · 재스냅샷"]
  D -->|"아니요"| F{"max_slot_wal_keep_size<br/>설정했는가"}
  F -->|"예"| G["상한 초과 시 wal_removed<br/>슬롯 무효화 · 프라이머리 보호"]
  F -->|"아니요"| H["pg_wal이 디스크를 채움<br/>프라이머리 장애"]
  C --> I["모니터링: safe_wal_size · inactive_since<br/>재스냅샷 런북 준비"]
  E --> I
  G --> I
```

### 3.4 세 겹을 한 설정에 담기

```ini
# postgresql.conf — ALTER SYSTEM + pg_reload_conf()로 반영(단, wal_level은 재시작)
wal_level = logical
max_slot_wal_keep_size = '20GB'
idle_replication_slot_timeout = '3d'   # PostgreSQL 18+
checkpoint_timeout = '5min'            # 무효화 검사 주기 — 짧을수록 빨리 걸린다
```

```properties
# 커넥터 — 슬롯이 전진할 이유를 만들고, 셧다운 때 비워 낸다
heartbeat.interval.ms=10000
heartbeat.action.query=SELECT pg_logical_emit_message(false, 'heartbeat', now()::varchar)
message.prefix.exclude.list=heartbeat
status.update.interval.ms=10000
offset.flush.interval.ms=60000
database.shutdown.drain.timeout.ms=120000
```

`database.shutdown.drain.timeout.ms`는 `offset.flush.interval.ms`(기본 60초)와 `status.update.interval.ms`(기본 10초)의 합보다 길게 잡는 것이 Debezium 문서의 권고입니다. 기본값 60초 + 10초에 남은 변경을 처리할 시간을 더해 120초로 두었습니다. `lsn.flush.mode=manual`이면 이 옵션은 무시됩니다.

세 겹의 역할을 정리하면 이렇습니다. **하트비트**는 슬롯이 멈추지 않게 하고, **시간 상한**은 멈춘 슬롯이 오래된 `catalog_xmin`을 붙잡지 못하게 하며, **크기 상한**은 그 사이 WAL이 디스크를 넘지 못하게 막습니다. 크기 상한만 있으면 저트래픽 DB의 bloat를 놓치고, 시간 상한만 있으면 쓰기 폭주를 놓칩니다. 둘 다 설정하는 것이 핵심입니다.

## 4. Failover Slots와 무중단 `pg_upgrade`, 스냅샷 전략

### 4.1 프라이머리를 넘기면 슬롯이 사라진다 — Failover Slots (PostgreSQL 17+)

논리 슬롯은 원래 프라이머리에만 있었습니다. 스탠바이를 승격하면 슬롯이 없어 커넥터가 이어 갈 위치가 사라지고, 다시 스냅샷을 뜨거나 그 사이의 변경을 잃습니다. PostgreSQL 17의 **페일오버 슬롯(failover slots)** 은 `failover=true`로 만든 논리 슬롯을 스탠바이에 주기적으로 동기화해, 승격 후에도 같은 LSN에서 이어 가게 합니다.

설정은 프라이머리·스탠바이·커넥터 세 곳에 나뉩니다.

- **커넥터**: `slot.failover=true` (Debezium 3.0.5+, PostgreSQL 17+ 프라이머리에 연결할 때만 실제로 적용). 커넥터가 슬롯을 자동 생성하므로 기존 슬롯이 있다면 새로 만들어야 합니다.
- **스탠바이(`postgresql.conf`)**: `primary_slot_name`으로 물리 슬롯을 쓰고, `hot_standby_feedback=on`, `sync_replication_slots=on`, 그리고 `primary_conninfo`에 **`dbname=`을 포함**합니다. `dbname`은 슬롯 동기화에만 쓰입니다.
- **프라이머리(`postgresql.conf`)**: `synchronized_standby_slots='standby_a'`(스탠바이의 물리 슬롯 이름). 논리 WAL 발신자가 스탠바이가 WAL을 받았다고 확인할 때까지 기다리므로, 컨슈머가 스탠바이보다 앞서 나가 승격 직후 데이터가 비는 일을 막습니다.

```sql
-- 프라이머리: 슬롯이 failover=true인지 확인
SELECT slot_name, failover, synced, active, wal_status
FROM pg_replication_slots
WHERE slot_name = 'debezium_commerce';

-- 스탠바이: 승격 전에 failover 준비가 됐는지 확인하는 식
SELECT slot_name, (synced AND NOT temporary AND invalidation_reason IS NULL) AS failover_ready
FROM pg_replication_slots
WHERE slot_name = 'debezium_commerce';

-- 수동 동기화가 필요할 때 (자동 slotsync가 권장, 수동은 테스트·디버깅용)
SELECT pg_sync_replication_slots();
```

```mermaid
sequenceDiagram
  participant P as 프라이머리 (PG 17+)
  participant S as 스탠바이
  participant D as Debezium 커넥터
  D->>P: slot.failover=true 논리 슬롯으로 스트리밍
  Note over S: primary_slot_name<br/>sync_replication_slots=on<br/>hot_standby_feedback=on · dbname 포함
  P->>S: WAL 스트리밍 (물리 슬롯 standby_a)
  S->>S: slotsync 워커가 failover 슬롯 동기화
  Note over P: synchronized_standby_slots=standby_a<br/>컨슈머가 스탠바이보다 앞서지 못함
  Note over P: 프라이머리 장애
  S->>S: 프로모션 (synced=true · 임시 슬롯 아님)
  D->>S: 커넥터 database.hostname을 새 프라이머리로 변경
  S-->>D: 같은 LSN에서 스트리밍 재개
```

승격 후 대응은 Debezium 문서의 절차를 따릅니다. **슬롯을 지우거나 다시 만들지 말고**, 커넥터를 잠시 멈춰 슬롯이 온전한지 확인한 뒤 연결 호스트를 새 프라이머리로 바꾸고 재개합니다. 스탠바이에 동기화된 슬롯은 승격 전에 영속(`synced=true`·`temporary=false`) 상태였어야만 쓸 수 있고, 승격과 동시에 임시 슬롯이었다면 사라집니다. 승격 전에 위 `failover_ready` 확인을 습관으로 삼아야 합니다.

PostgreSQL 19에서는 이 동기화가 더 다뤄지기 쉬워졌습니다. `pg_sync_replication_slots()`가 스탠바이에 아직 WAL이 부족해 영속화하지 못한 슬롯을 스스로 재시도하고, `pg_stat_replication_slots.slotsync_skip_count`·`slotsync_last_skip`과 `pg_replication_slots.slotsync_skip_reason`(`wal_not_flushed`, `wal_or_rows_removed`, `no_consistent_snapshot`, `slot_invalidated`)으로 건너뛴 이유를 SQL로 볼 수 있습니다. 슬롯 동기화가 조용히 밀리는 경우를 로그 대신 뷰에서 확인할 수 있다는 뜻입니다.

### 4.2 `pg_upgrade`와 논리 슬롯 보존

`pg_upgrade`는 **옛 클러스터가 17.0 이상일 때만** 논리 슬롯을 새 클러스터로 옮겨 줍니다. 그 이전 버전의 슬롯은 조용히 무시됩니다. 이전 조건은 PostgreSQL 문서에 명시돼 있습니다.

- 새 클러스터의 `wal_level`이 `replica` 또는 `logical`이어야 합니다.
- 새 클러스터의 `max_replication_slots`가 옛 클러스터의 슬롯 수 이상이어야 합니다.
- 옛 클러스터의 슬롯이 쓰는 출력 플러그인이 새 실행 파일 디렉터리에 있고 `output_plugin_libraries`에 포함돼야 합니다.
- **옛 클러스터가 모든 트랜잭션과 논리적 디코딩 메시지를 구독자에게 전달(확인)했어야 합니다.** 슬롯이 따라잡지 못한 WAL이 남아 있으면 실패합니다.
- 모든 슬롯이 사용 가능(`conflicting=false`, 무효화되지 않음)해야 합니다.
- 새 클러스터에는 영구 논리 슬롯이 없어야 합니다(임시 슬롯만 허용).

단계별로 정리하면 이렇습니다.

1. **사전 점검**: 옛 클러스터가 17.0 이상인지, 모든 슬롯이 무효화되지 않았는지(`conflicting=false`), `output_plugin_libraries`가 맞는지 확인합니다.
2. **drain 준비**: 커넥터에 `database.shutdown.drain.timeout.ms`를 켜고 모든 슬롯이 WAL을 따라잡을 때까지 기다립니다.
3. **커넥터 정상 종료**: Kafka Connect가 오프셋을 커밋하게 정상 종료합니다. 슬롯은 남겨 둡니다(`slot.drop.on.stop`은 쓰지 않습니다).
4. **`pg_upgrade` 실행**: `--link` 또는 `--copy`로 업그레이드하고 새 클러스터를 기동합니다.
5. **검증·재개**: 새 클러스터에서 `pg_replication_slots`의 슬롯과 LSN을 확인한 뒤 커넥터를 재개합니다. 호스트가 바뀌었으면 연결 정보를 다시 등록합니다.

이 흐름에서 Debezium 3.8의 `database.shutdown.drain.timeout.ms`가 역할을 합니다. 서버가 fast shutdown으로 일반 연결을 끊더라도 커넥터가 제한 시간 동안 복제 스트림을 읽어 남은 변경을 확인하고 마지막 처리 커밋 LSN을 확인합니다. 시간은 `offset.flush.interval.ms`(60초) + `status.update.interval.ms`(10초) + 남은 변경 처리 시간보다 길게 잡습니다. 다만 **슬롯을 지우는 옵션(`slot.drop.on.stop`)은 업그레이드에 쓰지 않습니다.** Debezium 문서가 테스트 전용이라고 명시한 옵션입니다. PostgreSQL 19에서는 `pg_upgrade`의 "슬롯이 따라잡았는가" 검사가 데이터베이스마다 가장 뒤처진 슬롯 하나만 확인하도록 최적화돼, 슬롯이 많은 클러스터에서 점검 시간이 줄었습니다. 업그레이드 전 백업·PITR 시점을 잡는 방법은 [PostgreSQL 백업·PITR과 DR 설계](/posts/postgresql-backup-pitr-dr-design/), PostgreSQL 19의 전체 변화는 [PostgreSQL 19 정리](/posts/postgresql-19/)에서 이어서 볼 수 있습니다.

### 4.3 스냅샷 전략 — `snapshot.mode`와 증분 스냅샷 시그널

`snapshot.mode`는 커넥터가 언제 테이블 전체를 읽을지 정합니다. 기본값을 잘못 알면 재시작마다 토픽에 같은 데이터가 다시 쌓입니다.

| `snapshot.mode` | 언제 스냅샷을 뜨나 | 쓰는 곳 |
|---|---|---|
| `initial` (기본) | 오프셋이 없을 때 한 번 | 첫 도입. 이후 재시작은 저장된 LSN에서 스트리밍 |
| `initial_only` | 한 번 뜨고 스트리밍 없이 종료 | 초기 적재 전용(예: Debezium Engine) |
| `no_data` | 스냅샷 없음. 오프셋이 없으면 슬롯이 만들어진 시점부터 스트리밍 | WAL에 관심 데이터가 모두 남아 있다고 확신할 때만. 신규 테이블 과거 데이터는 못 가져온다 |
| `when_needed` | 오프셋이 없거나 저장된 LSN을 서버에서 찾을 수 없을 때 | 슬롯이 무효화됐거나 LSN이 사라진 뒤 복구용 |
| `always` | 시작할 때마다 전체 스냅샷 | **운영 기본값으로 쓰면 안 됨.** 재시작마다 과거 행이 `op=r`로 다시 나간다 |

`always`의 함정은 중복만이 아닙니다. 커넥터를 재시작할 때마다 큰 테이블을 다시 읽고, 그 사이 스트리밍이 밀리며, outbox 테이블이 스냅샷에 포함되면 이미 발행한 이벤트가 다시 나갑니다(5.3절). 신규 테이블의 과거 데이터가 필요할 때는 `always` 대신 **증분 스냅샷 시그널**을 씁니다.

```sql
-- 시그널 테이블: id, type, data 3개 컬럼이 기본형
CREATE TABLE public.debezium_signal (
    id   varchar(42) PRIMARY KEY,
    type varchar(32) NOT NULL,
    data varchar(2048)
);

-- orders 테이블의 과거 데이터를 스트리밍을 멈추지 않고 다시 읽게 한다
INSERT INTO public.debezium_signal (id, type, data)
VALUES ('backfill-orders-20261222', 'execute-snapshot',
        '{"data-collections": ["public.orders"], "type": "incremental"}');
```

시그널 테이블은 발행에 포함하고 커넥터에 `signal.data.collection=public.debezium_signal`을 설정합니다(기본 채널 `signal.enabled.channels=source`). 3.8에서는 `signal.data.collection`을 설정 검증 단계에서 확인해, 존재 여부·형식·컬럼 필터 적용 후 컬럼이 3개 이상인지를 기동 시점에 알려 줍니다(dbz#2633). 다만 `signal.data.collection.validation.enabled`는 기본 `false`이므로, 검증을 강제하려면 이 값을 `true`로 둡니다. 시그널 테이블도 일반 테이블처럼 변경 이벤트를 만들므로 `table.include.list`에 넣지 않거나, 넣더라도 컨슈머·SMT가 무시하게 해야 합니다.

## 5. Outbox EventRouter SMT 실무 설정과 흔한 함정

### 5.1 EventRouter가 하는 일과 기본 컬럼

**Transactional Outbox 패턴**은 업무 데이터와 발행할 이벤트를 같은 DB 트랜잭션에 쓰고, 그 outbox 테이블을 CDC로 흘려보내 "DB 커밋은 됐는데 이벤트는 안 나가는" 간극을 없앱니다. Debezium의 `io.debezium.transforms.outbox.EventRouter` SMT는 outbox 테이블의 한 행을 Kafka 메시지 하나로 바꿉니다. 기본 테이블 모양과 옵션은 이렇습니다.

| outbox 컬럼(기본값) | SMT 옵션 | 하는 일 |
|---|---|---|
| `id` | `table.field.event.id` | 이벤트 식별자를 메시지 헤더 `id`로 넣는다. 컨슈머 중복 제거 키 |
| `aggregateid` | `table.field.event.key` | 메시지 **키**가 된다. 같은 키는 같은 파티션으로 가 순서가 유지된다 |
| `aggregatetype` | `route.by.field` | 토픽 이름 조각으로 쓰인다 |
| `type` | `table.fields.additional.placement`로 헤더·엔벨로프에 추가 | 이벤트 종류(예: `OrderCreated`) |
| `payload` | `table.field.event.payload` | 메시지 값. 기본은 JSON 문자열, 확장 옵션을 켜면 JSON 객체 |

토픽 이름은 `route.topic.replacement`의 기본값 `outbox.event.${routedByValue}`에서 `${routedByValue}`가 `aggregatetype` 값으로 치환됩니다. `aggregatetype`이 `order`면 `outbox.event.order` 토픽으로 갑니다. `table.expand.json.payload=true`는 이스케이프된 JSON 문자열을 진짜 JSON으로 펼치고, 이때 `value.converter`를 `JsonConverter`로 두고 `value.converter.schemas.enable=false`를 권장합니다.

### 5.2 실무 설정 — predicate로 outbox에만 적용한다

커넥터는 outbox 말고도 다른 테이블, 하트비트, 논리 메시지 이벤트를 같은 SMT 파이프라인으로 보냅니다. EventRouter를 전역으로 켜면 outbox 모양이 아닌 레코드까지 변환하려 들어 오류가 나거나 조용히 사라집니다. 반드시 **predicate로 outbox 토픽에만 적용**합니다.

```properties
# outbox 테이블에만 EventRouter를 적용한다
transforms=outbox
transforms.outbox.type=io.debezium.transforms.outbox.EventRouter
transforms.outbox.predicate=isOutbox
transforms.outbox.route.by.field=aggregatetype
transforms.outbox.route.topic.replacement=outbox.event.${routedByValue}
transforms.outbox.table.field.event.id=id
transforms.outbox.table.field.event.key=aggregateid
transforms.outbox.table.field.event.payload=payload
transforms.outbox.table.expand.json.payload=true
transforms.outbox.table.fields.additional.placement=type:header:eventType,occurred_at:header:occurredAt,traceparent:header:traceparent
transforms.outbox.table.op.invalid.behavior=fatal
transforms.outbox.table.field.additional.missing=fatal

predicates=isOutbox
predicates.isOutbox.type=io.debezium.transforms.predicates.TopicNameMatches
predicates.isOutbox.pattern=.*\.outbox

value.converter=org.apache.kafka.connect.json.JsonConverter
value.converter.schemas.enable=false
```

predicate의 `pattern`은 변환 전 레코드의 토픽 이름(기본 `topic.prefix.schema.table`, 예 `commerce.public.outbox`)에 매칭됩니다. `table.fields.additional.placement=컬럼:위치[:별칭]`에서 위치는 `header`, `envelope`, `partition` 중 하나입니다. `envelope`에 둔 필드는 메시지 값이 payload 단독이 아니라 `payload`와 추가 필드를 감싼 봉투가 되므로, 컨슈머 계약을 먼저 정합니다. `source.lsn`과 `txId`는 기본적으로 메시지에 실리지 않으므로, 순서 추적이나 추적 전파가 필요하면 `occurred_at`·`traceparent` 같은 **컬럼을 outbox 테이블에 두고** 위처럼 헤더로 내보냅니다.

### 5.3 흔한 함정 — 삭제, 갱신, 스냅샷 재발행

```mermaid
sequenceDiagram
  participant A as 주문 서비스
  participant P as PostgreSQL
  participant D as Debezium + EventRouter
  participant K as Kafka
  participant C as 컨슈머
  A->>P: BEGIN
  A->>P: INSERT orders
  A->>P: INSERT outbox (type OrderCreated)
  A->>P: COMMIT
  P-->>D: WAL 스트림 (public.outbox)
  D->>D: predicate 확인 후 EventRouter 변환
  D->>K: outbox.event.order (key aggregateid)
  Note over K: 헤더 id · eventType / 본문 payload JSON
  K-->>C: 파티션 순서대로 전달
  C->>C: 인박스 INSERT ON CONFLICT DO NOTHING
```

- **`DELETE`는 자동으로 걸러집니다.** Outbox 정리로 행을 지워도 이벤트가 나가지 않습니다. 또한 tombstone도 기본은 만들지 않습니다(`route.tombstone.on.empty.payload=false`). 정리는 행 단위 `DELETE` 대신 파티션 `DROP`이 낫습니다. 파티션 DDL은 행 이벤트가 아니라 CDC를 타지 않습니다.
- **`UPDATE`는 이벤트가 되지 않습니다.** `table.op.invalid.behavior` 기본값 `warn`은 경고만 남기고 넘어가고, `error`는 로그만, `fatal`은 커넥터를 멈춥니다. 운영에서는 `fatal`로 두어 실수로 outbox를 갱신하는 코드를 조기에 드러내는 편이 좋습니다. 폴링 릴레이처럼 `published_at`을 `UPDATE`하는 방식과 한 테이블에서 혼용할 수 없다는 뜻입니다.
- **스냅샷(`op=r`)은 통과합니다.** EventRouter는 스냅샷 행도 이벤트로 재발행합니다. `snapshot.mode=always`, 재스냅샷, 증분 스냅샷, 새 커넥터의 최초 스냅샷에 오래된 outbox 행이 남아 있으면 이미 보낸 이벤트가 다시 나갑니다. 재스냅샷 전에 보관 기간이 지난 파티션을 `DROP`해 outbox를 비워 두거나, outbox를 별도 커넥터로 분리해 스냅샷 대상에서 빼는 방법을 씁니다.
- **하트비트·메시지 이벤트는 predicate 밖입니다.** `pg_logical_emit_message`가 만든 `op=m` 메시지(`<topic.prefix>.message`)와 `__debezium-heartbeat.<topic.prefix>` 하트비트가 EventRouter로 흘러가지 않게 predicate로 막습니다. `message.prefix.exclude.list=heartbeat`도 함께 쓰면 토픽이 깔끔해집니다.
- **컨슈머는 여전히 최소 1회를 견뎌야 합니다.** 메시지 헤더 `id`를 컨슈머 인박스 테이블의 기본 키로 두고 `INSERT ... ON CONFLICT DO NOTHING`으로 같은 트랜잭션에서 처리합니다. 이벤트 순서가 중요한 집계는 `aggregateid` 키의 파티션 순서에 기대고, 서비스 간 보상·사가가 필요하면 [사가 패턴과 분산 트랜잭션 설계](/posts/saga-pattern-distributed-transaction-design/)를 함께 봅니다. HTTP 재시도의 중복은 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)의 계층입니다.

```sql
-- 파티션 outbox: 파티션 키가 PK에 포함되어야 함
CREATE TABLE public.outbox (
    id            uuid        NOT NULL,
    aggregatetype varchar(64) NOT NULL,
    aggregateid   varchar(128) NOT NULL,
    type          varchar(128) NOT NULL,
    payload       jsonb       NOT NULL,
    occurred_at   timestamptz NOT NULL,
    traceparent   text,
    created_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);
```

`traceparent` 컬럼은 [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)에서 다룬 것처럼 outbox에 이미 심어 둔 추적 컨텍스트를 Kafka 헤더로 옮기는 자리입니다. 파티션 생성과 정리 주기는 [PostgreSQL 파티셔닝과 보관 주기 설계](/posts/postgresql-partitioning-retention-design/)를 참고하세요.

## 6. 운영 모니터링 SQL, 장애 대응 런북, 배포 전 체크리스트

### 6.1 슬롯과 WAL을 보는 SQL

대시보드에는 슬롯별로 네 가지를 올립니다. **남은 WAL 크기(`safe_wal_size`)**, **유휴 시간(`inactive_since`)**, **`wal_status`·`invalidation_reason`**, 그리고 **커넥터 지연(`confirmed_flush_lsn`과 현재 LSN의 차이)** 입니다.

```sql
-- 논리 슬롯 상태 한눈에 보기
SELECT
    slot_name,
    active,
    wal_status,
    safe_wal_size,
    pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn))          AS retained_wal,
    pg_size_pretty(pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn))  AS unconsumed_wal,
    inactive_since,
    now() - inactive_since                                AS idle_for,
    invalidation_reason,
    failover,
    synced
FROM pg_replication_slots
WHERE slot_type = 'logical'
ORDER BY pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn) DESC NULLS LAST;
```

```sql
-- pg_wal 디렉터리 크기와 파일 수
SELECT count(*) AS wal_files, pg_size_pretty(sum(size)) AS wal_total
FROM pg_ls_waldir();

-- 슬롯별 디코딩 작업량 (PG 14+, 스필이 크면 디코딩이 메모리를 넘고 있다는 신호)
SELECT slot_name, total_txns, total_bytes, spill_txns, spill_count,
       pg_size_pretty(spill_bytes) AS spilled
FROM pg_stat_replication_slots;
```

경보 기준은 팀마다 다르지만, 최소한 다음은 알림으로 걸어야 합니다. `wal_status`가 `unreserved`이거나 `invalidation_reason`이 `NULL`이 아니면 즉시, `safe_wal_size`가 임계값(예: 5GB) 아래로 내려가면 경고, 정상 운영 중이어야 하는 슬롯의 `inactive_since`가 5분을 넘으면 경고, `unconsumed_wal`이 지속적으로 커지면 경고입니다. `pg_wal`이 차지하는 디스크 사용률도 함께 봅니다. Debezium 쪽에서는 Kafka Connect의 커넥터 `state`(`RUNNING`/`FAILED`)와 태스크 `trace`를 봐야 합니다. 3.8에서 무효화된 슬롯이 `RUNNING`으로 위장하던 문제가 고쳐졌지만, "RUNNING인데 이벤트가 없다"는 별개의 신호입니다.

### 6.2 장애 대응 런북

| 증상 | 원인 | 대응 |
|---|---|---|
| `wal_status=unreserved`, `safe_wal_size`가 급감 | 커넥터 지연·중지, 저트래픽 DB, 오래된 스냅샷 | 커넥터 상태·`heartbeat.action.query` 확인. 무효화가 임박했으면 재스냅샷 계획을 먼저 세운다 |
| `invalidation_reason=wal_removed` / `idle_timeout` | 크기·시간 상한 초과 | 슬롯은 이미 사용 불가. `pg_drop_replication_slot()`으로 지우고 커넥터를 `snapshot.mode=when_needed`로 재시작하거나 오프셋을 초기화해 새 스냅샷을 뜬다. 이 사이 변경은 토픽에 다시 나가므로 컨슈머 중복을 전제로 한다 |
| 슬롯이 `lost`인데 커넥터가 계속 재시도 | 3.7 이하의 무한 재시도 | 3.8로 올리면 태스크가 실패로 드러난다. 슬롯을 지우고 재스냅샷 |
| `pg_wal`이 디스크를 거의 채움 | 상한 미설정·슬롯 방치 | 원인 슬롯을 `pg_replication_slots`에서 찾아 `pg_drop_replication_slot()`, 긴급하면 디스크 증설. 이후 `max_slot_wal_keep_size` 설정 |
| 시작 시 슬롯·오프셋 불일치 경고 | 수동 `pg_replication_slot_advance()`, `lsn.flush.mode=connector_and_driver`, 슬롯 재생성, 오프셋 유실 | `offset.mismatch.strategy` 검토. 데이터 유실 감지가 목적이면 `trust_offset`, 슬롯을 신뢰하면 `trust_slot`/`trust_greater_lsn` |
| 커넥터 `RUNNING`, 이벤트 없음 | 발행에 테이블 누락, `table.include.list` 불일치, `REPLICA IDENTITY` 문제, 하트비트 미설정 | `pg_publication_tables`로 발행 내용 확인, 슬롯 `active`·`confirmed_flush_lsn` 확인, 커넥터 로그 확인 |
| 스트림이 갑자기 끊김 | 프라이머리 장애 후 승격 | 승격된 서버에 슬롯이 `synced=true`·비임시로 존재하는지 확인. 있으면 호스트만 바꿔 재개, 없으면 재스냅샷 |
| 업그레이드 후 커넥터 실패 | `pg_upgrade`가 슬롯을 옮기지 못함(옛 클러스터 17 미만, 따라잡기 실패, `output_plugin_libraries` 누락) | 슬롯 상태 확인 후 새 슬롯 생성·재스냅샷. 재시도 전에 4.2절 조건을 다시 확인 |

프라이머리 장애에서 복구 순서를 다시 정리하면 이렇습니다. 먼저 커넥터를 멈추고, 승격된 클러스터에서 `pg_replication_slots`를 확인해 `failover=true`, `synced=true`, `temporary=false`, `invalidation_reason IS NULL`인 슬롯이 있는지 봅니다. 있으면 커넥터의 `database.hostname`을 새 프라이머리로 바꾸고 재개합니다. 슬롯이 임시였다면 승격과 함께 사라졌으므로, `when_needed`나 증분 스냅샷으로 따라잡습니다. 읽기 복제본으로 부하를 나누는 구성과 PgBouncer 풀링은 [읽기/쓰기 분리와 PgBouncer 실무 설계](/posts/database-read-write-split-pgbouncer-design/)를 참고하세요.

### 6.3 배포 전 체크리스트

- [ ] 프라이머리에 `wal_level=logical`을 설정한다. PG 19의 `effective_wal_level` 자동 전환에 의존하지 않고, 스탠바이가 있으면 프라이머리를 `logical`로 고정한다.
- [ ] `max_wal_senders`·`max_replication_slots`를 스탠바이·커넥터·교체 여유까지 더해 잡는다.
- [ ] 전용 복제 계정에 `REPLICATION`·`SELECT`·`pg_logical_emit_message` 실행 권한을 준다. 발행은 미리 만들고 `publication.autocreate.mode=disabled`로 기동한다.
- [ ] `plugin.name=pgoutput`을 명시한다(기본값은 `decoderbufs`).
- [ ] 슬롯별 `slot.name`을 유일하게 정하고 `slot.drop.on.stop=false`를 유지한다.
- [ ] `max_slot_wal_keep_size`를 디스크 여유보다 작게 잡고, PG 18+에서는 `idle_replication_slot_timeout`을 정한다. 둘 다 체크포인트에서만 무효화되며 서버 재시작이 유휴 시계를 초기화한다는 점을 팀에 공유한다.
- [ ] `heartbeat.interval.ms`와 `heartbeat.action.query`를 함께 설정한다. `pg_logical_emit_message`(PG 14+·pgoutput) 또는 발행에 포함된 하트비트 테이블.
- [ ] 하트비트·메시지 토픽(`__debezium-heartbeat.<topic.prefix>`, `<topic.prefix>.message`)의 보관·필터 정책을 정한다.
- [ ] `status.update.interval.ms`와 `offset.flush.interval.ms`를 확인하고, `database.shutdown.drain.timeout.ms`를 그 합보다 길게 잡는다. `lsn.flush.mode=manual`이면 drain이 무시된다.
- [ ] `lsn.flush.mode`와 `offset.mismatch.strategy`를 문서화한다. `connector_and_driver`를 쓰면 슬롯 신뢰(`trust_slot`/`trust_greater_lsn`) 전제를 확인한다.
- [ ] PG 17+에서 `slot.failover=true`, 스탠바이 `sync_replication_slots=on`·`hot_standby_feedback=on`·`primary_slot_name`·`primary_conninfo`의 `dbname`, 프라이머리 `synchronized_standby_slots`를 맞추고 `failover_ready` 쿼리로 승격 전 점검한다.
- [ ] `pg_upgrade` 전에 옛 클러스터 17.0+ 여부, 슬롯 따라잡기, `output_plugin_libraries`, 무효화된 슬롯 없음, 새 클러스터 영구 슬롯 없음을 확인한다.
- [ ] `snapshot.mode`는 `initial`을 기본으로 하고 `always`를 쓰지 않는다. 신규 테이블·백필은 시그널 테이블의 증분 스냅샷으로 처리하고 검증한다.
- [ ] EventRouter에 predicate(`TopicNameMatches`)를 걸고, `table.expand.json.payload=true`·`JsonConverter`·`schemas.enable=false`, `table.op.invalid.behavior=fatal`을 확인한다.
- [ ] 스냅샷 재실행 전에 오래된 outbox 파티션을 지워 재발행을 막는다. `occurred_at`·`traceparent`처럼 추적·정렬용 컬럼을 outbox에 둔다.
- [ ] 모니터링: `wal_status`, `safe_wal_size`, `inactive_since`, `invalidation_reason`, `unconsumed_wal`, `pg_wal` 크기, 커넥터·태스크 상태 경보를 건다.
- [ ] Debezium 3.8 업그레이드 전 `ENUM` 배열 스키마, `VARBIT(1)`→BYTES, JDBC 42.7.15의 `ssl`/`sslmode` 변경을 스테이징에서 확인한다.
- [ ] 컨슈머는 최소 1회 전달을 전제로 헤더 `id` 인박스 중복 제거를 구현한다.

---

CDC는 PostgreSQL이 이미 가진 WAL을 읽는 일이라 도입은 쉽지만, 운영은 **슬롯이라는 영속 약속을 얼마나 잘 관리하느냐**로 갈립니다. 하트비트로 슬롯이 전진할 이유를 만들고, 시간과 크기 두 상한으로 프라이머리를 보호하고, PG 17+ 페일오버 슬롯과 3.8의 drain 옵션으로 승격·업그레이드를 넘기고, outbox는 predicate와 스냅샷 정리로 재발행을 막는 것. 이 네 가지가 갖춰지면 Debezium 3.8은 PostgreSQL 15~19 어디에서도 예측 가능한 이벤트 파이프라인이 됩니다. 남은 변경 소비는 인박스와 멱등성, 보상 흐름은 사가 패턴으로 이어서 설계하시길 권합니다.
