---
layout: post
title: "분산 ID 생성 실무 설계 — UUID v4의 B-Tree 단편화부터 UUID v7, TSID, Snowflake, PostgreSQL 18까지"
summary: "UUID v4의 B-Tree 단편화에서 출발해 RFC 9562 UUID v7의 비트 구조와 단조 증가, TSID·Snowflake의 시계·워커 함정, PostgreSQL 18·19 uuidv7()와 MySQL BINARY(16), Hibernate 7.4 적용까지 정리합니다."
image: /img/og/distributed-id-uuidv7-tsid-snowflake-design.png
image_alt: "분산 ID 생성 실무 설계 — UUID v4의 B-Tree 단편화부터 UUID v7, TSID, Snowflake, PostgreSQL 18까지"
category: 개발
lang: ko
ref: distributed-id-uuidv7-tsid-snowflake-design
---

<dl class="facts">
  <div><dt>UUID v7</dt><dd>RFC 9562</dd></div>
  <div><dt>TSID</dt><dd>64<small>bit</small></dd></div>
  <div><dt>PostgreSQL</dt><dd>18+</dd></div>
  <div><dt>Hibernate</dt><dd>7.4</dd></div>
</dl>

테이블의 기본 키(PK)를 무엇으로 고르느냐는 초기 스키마 설계에서 한 번 정하고 거의 다시 만지지 않는 결정입니다. 그런데 이 결정이 쓰기 성능, 인덱스 크기, 파티셔닝, 외부 API의 보안, 그리고 서비스 간 데이터 통합까지 십 년 넘게 따라옵니다. 단일 데이터베이스에 `AUTO_INCREMENT`나 `BIGSERIAL`만 쓰던 시절에는 대부분 문제가 없었습니다. 지금은 서로 다른 서비스와 리전에서 행을 만들고, 이벤트를 Kafka나 웹훅으로 주고받고, Kubernetes에서 Pod가 수시로 교체됩니다. ID를 "DB가 붙여 주는 번호"로 두면 이 환경에서 병목과 충돌이 금방 드러납니다.

2026년 12월 기준으로 선택지는 꽤 정리되었습니다. RFC 9562(2024년 5월)가 UUID v7을 표준으로 정의했고, PostgreSQL 18(2025-09-25)은 네이티브 `uuidv7()`를 들여왔으며, 19(2026-11-19)는 `uuid`와 `bytea` 캐스트, 정렬을 보존하는 `base32hex` 인코딩을 더했습니다. Java 진영에서는 Hibernate ORM 7.4.18.Final(2026-12-07, Spring Boot 4.2.1이 관리)이 `UuidGenerator.Style.VERSION_7`을 제공하고, 64비트 정수형이 필요하면 TSID와 Snowflake가 여전히 강력한 대안입니다. 이 글은 그 선택지를 **왜** 고르고 **어디서** 깨지는지, 실제 설정과 코드를 곁들여 여섯 부분으로 정리합니다.

1. DB PK·ID 선택이 성능과 운영을 좌우하는 이유 — AUTO_INCREMENT의 한계, UUID v4의 B-Tree 단편화, 비교 표
2. RFC 9562 UUID v7 — 비트 구조와 같은 밀리초 안의 단조 증가 3가지 방법, 보안·프라이버시
3. Snowflake와 TSID — 64비트 정수형 ID의 시계 역행·워커 ID 함정, ULID와의 비교
4. PostgreSQL 18·19 `uuidv7()`과 MySQL 저장 전략 — `BINARY(16)`, `UUID_TO_BIN`, 파티셔닝
5. Java·Spring Boot·Hibernate 7 실전 적용 — `VERSION_7`, uuid-creator, TSID, JSON 직렬화, `Persistable` 함정
6. 선택 의사결정 가이드, 마이그레이션, 운영 체크리스트

값을 직접 만들어 보거나 붙여 넣어 분석해 보려면 사이트의 [UUID v7 생성기](/online/uuid-v7/)와 [TSID 생성기](/online/tsid/)를 쓰면 됩니다. 둘 다 브라우저 안에서만 계산하고 입력을 서버로 보내지 않습니다.

## 1. DB PK·ID 선택이 왜 성능·운영을 좌우하는가

### 1.1 `AUTO_INCREMENT`·`BIGSERIAL`의 한계

순차 정수 PK는 여전히 많은 워크로드에서 가장 좋은 선택입니다. 8바이트로 작고, 값이 단조 증가해서 B-Tree 삽입이 오른쪽 끝에서만 일어나고, 사람이 읽기 쉽습니다. 문제는 이 값이 **단일 데이터베이스의 시퀀스**라는 전제에 있을 때 생깁니다.

- **분산 환경의 단일 병목**: 시퀀스는 한 DB 인스턴스가 소유합니다. 여러 서비스가 같은 번호 체계를 쓰려면 중앙 DB나 별도 ID 서비스에 매번 물어봐야 하고, 이 왕복이 쓰기 경로에 들어갑니다. 시퀀스 캐시(`CACHE`)나 Hi/Lo 블록 할당으로 왕복을 줄일 수는 있지만, 이제 "블록을 나눠 가진 참여자 목록"이라는 운영 상태가 늘고 재시작 시 번호 구멍이 생깁니다.
- **다중 DB·샤딩 통합 충돌**: 서로 다른 DB에서 각자 `BIGSERIAL`을 쓰면 같은 번호가 양쪽에 생깁니다. 나중에 데이터를 합치거나 분석 저장소에 모을 때 PK 충돌을 피하려면 오프셋을 수동으로 나누거나(샤드 ID를 상위 비트에 민다) 별도 매핑 테이블이 필요합니다.
- **순번·규모 노출과 IDOR**: URL에 `/orders/1001`이 보이면 시스템 규모와 생성 순서를 알 수 있고, 다음 값(`1002`)을 추측해 접근을 시도할 수 있습니다. **IDOR(부적절한 직접 객체 참조)**는 정확히 이 지점에서 시작합니다. 인가 검사가 없으면 번호를 하나 바꾸는 것만으로 남의 주문을 열게 됩니다. PK를 감추는 것이 인가를 대신할 수는 없지만, 순차 번호는 추측과 대량 열거를 너무 쉽게 만듭니다.
- **트랜잭션 롤백·캐시로 생기는 구멍**: 시퀀스는 트랜잭션과 무관하게 소진됩니다. `CACHE 100`을 쓰고 재시작하면 100개가 통째로 비고, 실패한 insert도 번호를 씁니다. "번호가 곧 건수"라는 가정이 깨집니다.

정리하면, 단일 DB·단일 서비스·외부에 노출되지 않는 내부 ID라면 `BIGINT` 시퀀스가 가장 단순하고 좋습니다. 그 전제가 하나라도 깨지면 다른 후보를 봐야 합니다.

### 1.2 랜덤 `UUID v4`의 B-Tree 단편화

UUID v4는 122비트가 모두 무작위입니다. 그래서 어느 노드에서 만들어도 충돌은 사실상 없고, 생성 시각이나 순서를 알아낼 수 없습니다. 대신 **정렬성이 전혀 없습니다**. 새 행의 키가 인덱스 전체에 무작위로 흩어지고, 이것이 B-Tree에 다음과 같은 비용을 만듭니다.

**MySQL InnoDB — 클러스터드 인덱스가 곧 테이블**

InnoDB는 PK 순서대로 행을 **클러스터드 인덱스**(B+Tree)에 저장하고, 세컨더리 인덱스의 리프에는 PK 값을 함께 저장합니다. 무작위 PK로 삽입하면:

- 매번 인덱스의 임의 리프 페이지에 들어가고, 페이지가 가득 차면 **페이지 분할(page split)**이 일어납니다. 분할된 두 페이지는 대략 반만 차고, 이후 그 여유 공간은 잘 채워지지 않습니다. 같은 행 수라도 페이지 수가 늘어 테이블 파일이 커지고, 버퍼 풀에 올려야 할 페이지가 많아져 캐시 미스가 늘어납니다.
- 삽입할 때마다 어떤 리프 페이지를 디스크에서 읽고 다시 써야 해서 **쓰기 증폭**이 커지고, 세컨더리 인덱스도 같은 순서로 무작위 삽입됩니다. 세컨더리 인덱스마다 16바이트 PK가 함께 복제되므로, PK가 8바이트 정수일 때보다 인덱스 하나하나가 더 커집니다.
- 순차 PK라면 삽입이 오른쪽 끝 페이지에서만 일어나 페이지 분할도 오른쪽 끝에서만 생기고, 페이지 채움률이 훨씬 높습니다. 이 차이는 대량 insert 벤치마크에서 테이블 크기가 거의 두 배까지 벌어지는 것으로 흔히 확인됩니다.

**PostgreSQL — 힙은 무순이지만 인덱스는 순서가 있다**

PostgreSQL은 테이블(힙)에 행을 물리적 순서 없이 덧붙이므로 테이블 자체의 페이지 분할 문제는 InnoDB보다 훨씬 작습니다. 그러나 PK 제약이 만드는 유니크 B-Tree 인덱스의 리프에 무작위 키가 들어가므로, 인덱스 페이지 분할·캐시 미스는 똑같이 일어납니다. 여기에 더해:

- 무작위 위치의 인덱스 페이지를 수정하면 **WAL 기록량**이 늘고, 체크포인트 직후 첫 수정에는 페이지 전체를 기록하는 **full page writes**가 붙어 WAL이 더 커집니다.
- 잦은 무작위 갱신과 페이지 분할은 인덱스 블로트를 만들고, `REINDEX`/`VACUUM`으로 회수해야 할 공간을 남깁니다.
- `uuid` 키는 16바이트로 `bigint` 8바이트의 두 배이고, 모든 B-Tree 인덱스 엔트리가 그만큼 커집니다. 범위 스캔이나 페이지 분할 시 정렬·비교 비용도 커집니다.

반대로 말하면, **PK로 하는 일이 항상 단일 행 조회(`WHERE id = ?`)뿐이고 쓰기량이 적다면** UUID v4도 충분합니다. 문제는 시간 범위 조회, 최신순 정렬, 대량 쓰기, 인덱스 크기 보전입니다. 이 글의 나머지는 그 문제를 해결하는 방법들입니다.

### 1.3 분산 ID에 실제로 필요한 것

후보를 비교하기 전에 요구사항을 정리해 두면 좋습니다.

| 요구사항 | 뜻 | 깨졌을 때 |
|---|---|---|
| 전역 유일성 | 조정 없이 여러 노드·리전에서 만든 ID가 겹치지 않는다 | PK 충돌, 데이터 유실 |
| 시간 정렬성(k-sorted) | 생성 시각 순서와 저장 순서가 거의 같다 | 인덱스 단편화, 최신순 정렬 비용 |
| 저장 크기 | 8~16바이트, 인덱스에 복제돼도 부담이 적다 | 테이블·인덱스 비대 |
| 추측 불가능성 | 외부에 보여도 다음 값·규모를 알기 어렵다 | 열거·IDOR 시도 |
| 운영 가능성 | 시계가 어긋나도 중복·역순 없이 실패한다 | 데이터 정합성 붕괴 |

마지막 줄이 가장 자주 잊히는 부분입니다. UUID v7과 Snowflake는 모두 **시계에 의존**하므로, 시계가 뒤로 가거나 같은 밀리초에 발급이 몰릴 때의 동작을 반드시 설계해야 합니다. 그리고 "전부 다 만족하는 ID"는 없으므로, 실무에서는 **내부 PK와 외부 공개 ID를 분리**하는 패턴이 자주 쓰입니다. 예를 들어 조인과 외래 키에는 8바이트 `BIGINT`(또는 TSID)를 쓰고, API 응답과 URL에는 추측 불가능한 공개 ID(`public_id uuid`)를 따로 두는 것입니다. 이 패턴을 쓰면 내부 정렬성·크기와 외부 비노출을 각각 최적화할 수 있습니다.

### 1.4 후보 비교

| 후보 | 크기 | 시간 정렬 | 유일성 확보 | 주요 함정 |
|---|---|---|---|---|
| `BIGINT` IDENTITY / BIGSERIAL | 8바이트 | 예 | DB 시퀀스(중앙) | 단일 DB 병목, 샤딩·다중 DB 충돌, 순번 노출 |
| UUID v4 | 16바이트 | 아니요 | 난수 122비트 | B-Tree 단편화, 인덱스 비대, 시간 정렬 불가 |
| UUID v7 | 16바이트 | 예(ms) | 난수 + 선택 카운터 | 시각 노출, 같은 ms 정렬은 구현에 의존 |
| ULID | 16바이트(26자) | 예(ms) | 난수 80비트 | RFC 표준 아님, DB 네이티브 타입·함수 약함 |
| TSID | 8바이트(13자) | 예(ms) | 노드 ID + 카운터 | 2020년 epoch, 노드 ID 할당 운영 필요 |
| Snowflake | 8바이트 | 예(ms) | 워커 ID + 시퀀스 | 시계 역행, 워커 ID 할당·오토스케일 함정 |
| DB Hi/Lo·시퀀스 캐시 | 8바이트 | 예 | DB 블록·중앙 협조 | DB 의존, 참여자 관리, 순번 노출 |

비교 표는 대략적인 성격을 보여 주지만, 실제 선택은 DB 종류, 발급량, 외부 노출 여부에 따라 크게 달라집니다. 6장에서 흐름도로 정리합니다. 인덱스 설계 일반론은 [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/), 정렬 키를 커서로 쓰는 방법은 [커서 기반 페이지네이션 실무 설계](/posts/cursor-pagination-design/)에서 더 다룹니다.

## 2. RFC 9562 UUID v7의 비트 구조와 단조 증가 설계

### 2.1 RFC 9562 — 2024년의 UUID 재정비

RFC 9562(2024년 5월, Standards Track)는 RFC 4122를 대체하며 UUID v6, v7, v8을 새로 정의했습니다. v1·v6는 그레고리력 100나노초 타임스탬프라 다루기 불편하고, v4는 시간 정렬이 안 됩니다. v7은 **Unix 에폭 기준 밀리초 타임스탬프 48비트를 맨 앞에** 두고 나머지를 난수와 선택적 카운터로 채워, 바이트 순서 비교가 곧 시간 순서가 되게 했습니다.

자바에서 한 가지 짚을 점: JDK의 `java.util.UUID`는 버전 7 생성기를 제공하지 않습니다. `randomUUID()`(v4), `nameUUIDFromBytes()`(v3), `fromString()`뿐입니다. v7이 필요하면 라이브러리나 DB 함수를 써야 합니다(5장).

### 2.2 비트 레이아웃

RFC 9562 §5.7의 UUIDv7 필드 배치는 이렇습니다.

```mermaid
flowchart TD
  A["unix_ts_ms 48비트<br/>Unix 에폭 기준 밀리초"] --> B["ver 4비트<br/>0111 = 7"]
  B --> C["rand_a 12비트<br/>난수 또는 하위 밀리초·카운터"]
  C --> D["var 2비트<br/>10 = RFC 9562 변형"]
  D --> E["rand_b 62비트<br/>난수 또는 단조 카운터"]
  E --> F["합계 128비트<br/>48비트 ms는 약 10889년까지 표현"]
```

텍스트로 쓴 UUID에서는 하이픈을 뺀 13번째 16진수가 버전(`7`), 17번째가 변형(`8`·`9`·`a`·`b`)입니다. 예를 들어 PostgreSQL 문서의 예시 `019535d9-3df7-79fb-b466-fa907fa17f9e`는:

- 앞 12자리 `019535d93df7`(16진수) = `1740365184503`ms → **2025-02-24 02:46:24.503 UTC**
- 13번째 자리 `7` = 버전 7
- 17번째 자리 `b` = 변형 `10xx`

48비트 밀리초는 `2^48`ms ≈ 8,919년이라 1970년부터 약 10889년까지 표현할 수 있습니다. 이 값은 어디까지나 **타임스탬프**이고, 밀리초 정밀도만으로는 같은 밀리초에 만든 UUID의 순서를 보장하지 않습니다. 1밀리초에 1,000개를 넘게 만들면 앞의 48비트가 전부 같아집니다.

### 2.3 같은 밀리초 안의 단조 증가 — RFC 9562 §6.2 세 방법

RFC 9562는 버전·변형 비트를 뺀 74비트를 세 가지 방법으로 채워 같은 밀리초 안에서도 값이 커지게 할 수 있다고 설명합니다. 필요할 때 골라 쓰고, 조합할 수도 있습니다.

```mermaid
flowchart TD
  A["UUID v7 생성 요청"] --> B{"이전 UUID와 같은 밀리초인가"}
  B -->|"아니요"| C["새 타임스탬프와 새 시드로 초기화"]
  B -->|"예"| D["같은 ms 안의 단조 증가 보장"]
  D --> E["Method 1: rand_a 12비트<br/>고정 카운터<br/>최상위 비트 0은 롤오버 가드"]
  D --> F["Method 2: rand_b 62비트<br/>랜덤 시드 카운터<br/>랜덤 정수만큼 증가"]
  D --> G["Method 3: rand_a 12비트에<br/>1/4096 ms 시각 분수 저장"]
  E --> H{"카운터 롤오버"}
  F --> H
  H -->|"예"| I["다음 ms까지 대기하거나<br/>타임스탬프를 진행하고 재초기화"]
```

**Method 1 — 고정 비트 길이 전용 카운터(Fixed Bit-Length Dedicated Counter)**

`rand_a` 12비트(필요하면 `rand_b` 왼쪽 비트까지 확장)를 카운터로 씁니다. 타임스탬프가 같으면 카운터를 1씩 올리고, 새 밀리초가 되면 카운터를 난수로 다시 시드합니다. 이때 **최상위 비트 하나를 0으로 두어 롤오버 가드**로 쓰는 것이 일반적입니다. 그러면 실질 카운터는 11비트, 같은 밀리초에 2,048개까지 순서를 보장하고, 그 이상 필요하면 `rand_b` 앞쪽 비트를 카운터로 더 씁니다. RFC는 카운터 길이를 보통 12비트 이상 42비트 이하로 권합니다. 카운터가 넘치면 RFC는 **카운터를 얼리고(고정하고) 다음 타임스탬프를 기다리거나**, 타임스탬프를 1ms 이상 앞당기고 카운터를 재초기화하라고 합니다. 중복을 알면서 돌려쓰면 안 됩니다.

**Method 2 — 단조 랜덤(Monotonic Random)**

`rand_b` 62비트 전체를 "랜덤 시드 카운터"로 봅니다. 새 밀리초마다 62비트 난수로 새로 시드하고, 같은 밀리초가 반복되면 **0보다 큰 정수만큼 더합니다**. 1씩 더하면 추측하기 쉬우므로, 추측 불가능성이 중요한 시스템은 난수 증분을 권합니다(예: 1~2^32). 롤오버 가드는 같은 원리로 맨 왼쪽 비트를 남겨 두거나, 증분의 최대 크기를 난수 영역보다 작게 잡아 처리합니다.

**Method 3 — 증가한 시계 정밀도(Increased Clock Precision)**

`rand_a` 12비트에 밀리초 **아래** 시각을 분수로 넣습니다. 현재 타임스탬프의 밀리초 미만 부분(0~1)에 4096을 곱하고 내림합니다. RFC 예시처럼 `.4567`ms이면 `0.4567 × 4096 = 1870` → `0x74E`가 `rand_a`에 들어갑니다. 나노초·마이크로초 해상도 시계가 있는 플랫폼에서는 별도 카운터 없이도 같은 밀리초 안 값이 시간 순으로 커집니다. 이 방법은 Method 1·2와 조합할 수 있고, 그때는 시각 분수 뒤에 카운터가 이어집니다.

세 방법 공통으로 **단조 오류 검사(Monotonic Error Checking)**가 중요합니다. 방금 만든 UUID가 직전 UUID보다 큰지 확인하고, 그렇지 않으면 시계 역행·카운터 롤오버·윤초 처리 문제로 보고 예외를 내라, 또는 최소한 다음 값이 더 커지게 고치라고 RFC는 권합니다. 이 검사를 빼먹으면 시계가 한 번 뒤로 간 순간부터 정렬 순서가 깨진 채 조용히 돌아갑니다.

| 방법 | 쓰는 비트 | 장점 | 한계 |
|---|---|---|---|
| Method 1 | `rand_a` 12비트(+ `rand_b` 앞부분) | 구현이 단순, 같은 ms 순서를 보장 | 카운터 길이·롤오버 설계 필요, ms당 상한 |
| Method 2 | `rand_b` 62비트 | 카운터를 길게 잡아 상한이 큼 | 랜덤 증분 검증·재시드 로직 필요 |
| Method 3 | `rand_a` 12비트 | 시계 정밀도를 그대로 씀, 카운터 불필요 | 시계 해상도에 의존, 초당 약 409.6만 개 상한 |

### 2.4 보안과 프라이버시 — 타임스탬프 노출을 어떻게 볼 것인가

UUID v7은 앞 48비트에 생성 시각이 들어갑니다. 이건 기능이자 위험입니다. ID를 받은 사람은 `uuid_extract_timestamp()`나 간단한 파싱으로 **생성 시각을 밀리초까지** 알 수 있고, 같은 ms에 값이 여러 개면 난수 부분의 분포로 발급량도 짐작할 수 있습니다.

- **타임스탬프 자체가 민감한 경우**(가입 시각, 결제 시각, 내부 이벤트 발생 시각을 숨겨야 하는 경우)에는 외부에 UUID v7을 그대로 노출하지 않습니다. 공개 ID는 별도 난수 값(`public_id`)으로 두거나, 타임스탬프를 섞은 값을 쓰고, 내부 PK로만 v7/TSID를 씁니다.
- UUID v7을 **비밀 토큰**처럼 쓰지 않습니다. 세션 토큰, 비밀번호 재설정 링크처럼 추측 불가능성이 보안의 전제인 값에는 128비트 이상 CSPRNG 난수가 필요하고, v7의 앞 48비트는 고정된 시간이라 실질 엔트로피가 줄어듭니다.
- **카운터 증분을 1로 두면** 연속된 ID의 난수 부분이 거의 같아 보여 순번·발급량이 노출됩니다. 외부에 보이는 ID라면 Method 2의 랜덤 증분이나 `rand_b` 62비트 난수를 그대로 쓰는 편이 낫습니다.
- 반대로, 이미 공개되는 생성 시각(게시글 작성 시각 등)이라면 타임스탬프 노출은 부담이 되지 않습니다.

### 2.5 Java에서 UUID v7 — 라이브러리 선택

JDK에 없으므로 라이브러리를 씁니다. 대표적으로 `com.github.f4b6a3:uuid-creator`가 RFC 9562를 따르며 세 방법을 각각 제공합니다(5.3절에서 API와 버전을 다룹니다). Hibernate 7의 `@UuidGenerator(style = VERSION_7)`도 Method 3 기반 생성기를 내장합니다(5.2절). 어느 쪽을 쓰든 **프로세스 안의 단조성**과 **여러 인스턴스 사이의 유일성**을 구분해서 이해해야 합니다. UUID v7은 난수 부분이 넓기 때문에 노드 간 유일성은 안전하지만, 여러 인스턴스의 ID를 모아 시간 순으로 정확히 정렬하는 것은 각 인스턴스 안에서만 보장됩니다.

## 3. Snowflake와 TSID — 64비트 정수형 분산 ID의 설계와 운영 함정

### 3.1 Snowflake의 전통 레이아웃

Twitter가 공개한 Snowflake는 64비트 signed 정수를 이렇게 나눕니다.

| 필드 | 비트 | 내용 |
|---|---|---|
| 부호 | 1 | 항상 0 (음수가 되지 않게) |
| 타임스탬프 | 41 | 커스텀 에폭 기준 밀리초. Twitter 에폭은 `1288834974657`(2010-11-04 01:42:54.657 UTC) |
| 머신 ID | 10 | 데이터센터 5비트 + 워커 5비트, 최대 1,024대 |
| 시퀀스 | 12 | 같은 밀리초에 노드당 최대 4,096개 |

41비트 밀리초는 `2^41`ms ≈ **69.7년**입니다. 노드 하나의 이론적 상한은 ms당 4,096개, 즉 초당 약 409.6만 개입니다. 64비트 signed 정수는 `BIGINT`에 그대로 들어가고 8바이트라 인덱스에 부담이 적습니다. epoch을 언제로 두느냐로 수명이 정해지므로, 서비스 수명보다 넉넉하게 잡아야 합니다.

Snowflake의 진짜 어려움은 비트 배치가 아니라 **시계와 워커 ID**입니다.

### 3.2 시계 역행(Clock Skew / Rollback)

Snowflake 계열 생성기는 "현재 시각이 직전 시각보다 크거나 같다"는 가정에 기대고 있습니다. 그런데 시스템 시계는 뒤로 갈 수 있습니다. NTP가 오프셋이 크다고 판단해 시계를 한 번에 앞뒤로 **스텝(step)** 조정할 때, VM을 라이브 마이그레이션하거나 절전에서 깨어날 때, 윤초를 처리할 때 일어납니다. 시계가 5ms 뒤로 가면 그 5ms 구간의 타임스탬프를 이미 썼기 때문에, 평소 로직대로면 같은 (타임스탬프, 워커, 시퀀스) 조합이 다시 나와 **중복 ID**가 생깁니다.

```mermaid
sequenceDiagram
  participant G as ID 생성기
  participant C as 시스템 시계 chrony
  participant M as 모니터링과 알림
  G->>C: 현재 시각 읽기
  C-->>G: now가 lastTimestamp보다 작음 (역행 감지)
  alt 역행 폭이 작음 (예 10ms 이하)
    G->>G: 다음 밀리초까지 대기 후 재시도
    G-->>G: 단조 증가 유지
  else 역행 폭이 큼
    G->>M: ClockMovedBackwards 예외와 알림
    G-->>G: 발급 실패 (중복과 역순 방지)
  end
  Note over G,C: 타임스탬프를 미래로 선점하거나 현재 시각으로 고정하지 않는다
```

실무 대응 원칙은 세 가지입니다.

1. **폭이 작으면 기다린다.** 예를 들어 10ms 이하의 역행은 지난 타임스탬프 시점이 될 때까지 재우고 다시 시도하는 방식이 흔합니다. 논문 *Stateless Snowflake*(arXiv:2512.11643, 2025-12-12)도 10ms 이하 역행은 대기하고, 큰 역행은 `ClockMovedBackwardsException`으로 빠르게 실패하게 설계했습니다. 무한정 기다리면 요청이 묶이고, 상한을 두고 그보다 크면 실패·알림이 안전합니다.
2. **타임스탬프를 미래로 선점하거나 과거로 고정하지 않는다.** "한 번 쓰면 다음 값은 무조건 +1ms"로 시계를 앞으로 밀면, 재시작 후나 다른 노드와 섞였을 때 현재 시각과의 간격이 벌어져 결국 시계가 따라오기 전까지 발급이 막힙니다. 현재 시각으로 클램핑(clamping)하면 과거 타임스탬프가 다시 나와 중복이 생깁니다. RFC 9562가 카운터 롤오버에서 "타임스탬프를 살짝 진행 후 재초기화"를 허용하는 것과 같은 맥락이지만, 그 폭은 1ms 수준으로 제한해야 합니다.
3. **시계 동기화는 `chrony`로 슬루(slew)하게 둔다.** NTP 데몬이 큰 오차를 스텝하지 않도록 `makestep`은 부팅 직후에만 허용하고, 평상시에는 조금씩 밀어 맞추게(`maxslewrate`) 둡니다. VM 라이브 마이그레이션 후 시간 점프, 윤초 스미어링도 점검 항목입니다. 시계 역행 횟수·offset을 메트릭으로 내보내고 알림을 겁니다.

### 3.3 워커 ID 할당 운영 함정

Snowflake/TSID의 노드(워커) ID가 겹치면 두 노드가 같은 밀리초에 같은 시퀀스를 써서 **충돌**할 수 있습니다. 컨테이너 시대에 이 할당은 의외로 까다롭습니다.

- **Kubernetes Deployment·오토스케일**: Pod가 몇 개 떠 있을지 미리 알 수 없고, 새 Pod는 임의의 이름으로 뜹니다. 워커 ID를 `random(0, 1023)`으로 고르면 Pod 수가 늘수록 생일 문제(birthday problem)로 충돌 확률이 올라갑니다. 예를 들어 100개 노드면 한 쌍이 겹칠 확률이 대략 99%에 가깝습니다. 겹쳐도 같은 ms에 충돌하지 않으면 살아남지만, 그건 안전 설계가 아닙니다.
- **StatefulSet ordinal의 한계**: `pod-0`, `pod-1`의 순번을 워커 ID로 쓰면 Deployment보다는 낫지만, 스케일링 상한이 ordinal 범위에 묶이고, Pod가 동시에 같은 ordinal을 두 개 띄우는 일은 없어도 롤링 업데이트 중 구/신 Pod가 같은 ordinal을 잠깐 공유하는지(대개 순차 교체라 안 겹침)와 재시작 순서를 따로 확인해야 합니다. 또한 오토스케일러가 임의 순번을 요구하는 환경과 잘 맞지 않습니다.
- **임대(lease) 방식 — DB/Redis/etcd**: 노드가 시작할 때 `worker_id`를 하나 잡고 **TTL이 있는 임대**를 갱신합니다. 임대가 만료된 ID만 새 노드에 배정하고, 임대에 **fencing 토큰(단조 증가 버전)**을 붙여 "이전 임대 소유자가 아직 살아 있어도 새 소유자의 쓰기만 유효"하게 만듭니다. DB로는 `INSERT ... ON CONFLICT`·조건부 `UPDATE ... WHERE expires_at < now()`로 원자적으로 잡고, 주기적으로 heartbeat로 연장합니다. Redis라면 TTL 키 + Lua CAS, etcd라면 lease를 씁니다. 이 방식의 함정은 **GC 일시정지나 네트워크 단절로 임대를 갱신하지 못해 ID가 회수될 때**입니다. 이전 노드가 멈춰 있다가 깨어나 같은 워커 ID로 발급하면 겹칩니다. 그래서 임대를 잃으면 즉시 발급을 멈추고(fail-closed), 새 소유자는 이전 소유자가 쓴 시퀀스·타임스탬프 다음부터 시작하도록 fencing을 확인합니다.
- **네트워크 기반(Stateless Snowflake)**: Pod에 이미 유일하게 배정되는 **사설 IPv4의 마지막 16비트**를 워커 ID로 쓰는 논문(arXiv:2512.11643)은 임대 서비스를 없앱니다. 비트 배치는 1-41-16-6로, 워커 16비트·시퀀스 6비트(ms당 64개)입니다. 같은 서브넷 안에서 IP가 유일하고 동시에 같은 IP를 두 Pod에 주지 않는다면 충돌 확률이 0이라는 주장입니다. 다만 (1) /16 이상 서브넷을 전제로 하고, (2) ms당 64개라 상한이 낮으며, (3) **다중 NIC·IPv6·다른 CNI/IP 대역 분할**에서는 네트워크 팀과 확인해야 하고, (4) IP가 재사용된 뒤 시계가 이전 사용자보다 정확히 앞선다는 보장이 필요합니다. 워크로드가 단순하고 Pod IP가 안정적일 때만 쓸 만한 대안입니다.

결국 워커 ID는 "겹치지 않게 배정하는 문제"가 아니라 "겹쳤을 때도 중복 ID가 나오지 않게 하는 문제"로 봐야 합니다. 시퀀스는 노드 안에서만 증가하므로, 노드 간 정렬은 타임스탬프가 담당한다는 점을 기억해야 합니다.

### 3.4 TSID — Time-Sorted Unique Identifier

TSID는 Twitter Snowflake와 ULID의 아이디어를 합쳐 2018년대 후반에 제안된 64비트 ID 형식입니다. 기본 배치는:

| 필드 | 비트 | 내용 |
|---|---|---|
| 타임스탬프 | 42 | **2020-01-01 00:00:00 UTC** 기준 밀리초 |
| 노드 | 10 | 기본값. 0~20비트로 조정 |
| 카운터 | 12 | 기본값. 노드 비트를 늘리면 줄어듦(노드 + 카운터 = 22비트) |

- 42비트 밀리초는 unsigned로 약 **139년**, 부호 있는 64비트(`BIGINT`)에 넣으면 맨 앞 1비트를 부호로 써서 약 **69년**입니다. 2020년 에폭 기준으로 signed `BIGINT`에서도 2089년까지 쓸 수 있습니다.
- 기본 노드 10비트(1,024개)·카운터 12비트(ms당 4,096개)이고, 노드 비트를 0~20 사이에서 조정하면 그만큼 카운터 비트가 늘거나 줍니다. 카운터는 밀리초마다 새 난수로 초기화됩니다.
- 노드는 라이브러리 환경 변수(`TSID_NODE`·`TSID_NODE_COUNT` 등)나 시스템 속성으로 주거나, 지정하지 않으면 **무작위**로 고릅니다. Snowflake와 마찬가지로 노드 ID의 유일성이 동작의 전제입니다.
- 문자열 표현은 **Crockford Base32 13자**입니다. URL 안전, 대소문자 구분 없음, 하이픈 없음이라 UUID(36자)나 ULID(26자)보다 짧습니다. 예: `01226N0640J7Q`. JavaScript처럼 2^53을 넘는 정수를 정확히 다루지 못하는 환경에서는 이 문자열을 쓰면 됩니다.
- `f4b6a3/tsid-creator`는 유지보수 모드(새 기능 없이 유지만)이고, Vlad Mihalcea의 `io.hypersistence:hypersistence-tsid`가 Hibernate 통합을 위해 포크한 라이브러리입니다(2.1.4, 2025-02-13). 최신 기능이 필요하면 둘 중 어느 쪽을 쓰는지 명확히 하고 의존성을 고정해야 합니다.

### 3.5 ULID와 UUID v7, TSID 비교

ULID는 128비트(48비트 ms + 80비트 난수)를 Crockford Base32 26자로 표현합니다. 버전·변형 비트가 없고, 같은 밀리초 안에서는 보통 난수 부분이 단조 증가하도록 구현합니다. UUID v7과 비트 배치가 유사하지만 다른 점이 있습니다.

| 항목 | ULID | UUID v7 | TSID |
|---|---|---|---|
| 크기 | 128비트(16B) | 128비트(16B) | 64비트(8B) |
| 문자열 | Crockford Base32 26자 | 36자(하이픈 포함) / 32자(하이픈 제거) | Crockford Base32 13자 |
| 타임스탬프 | 48비트 ms | 48비트 ms | 42비트 ms(2020 에폭) |
| 나머지 | 난수 80비트 | `rand_a` 12 + `rand_b` 62비트 | 노드 + 카운터 22비트 |
| 표준 | 커뮤니티 스펙 | **RFC 9562 표준** | 커뮤니티 라이브러리(사실상 표준) |
| DB 지원 | 타입·함수 거의 없음 | PostgreSQL 18+ `uuid`, `uuidv7()` | `BIGINT`로 저장 |
| 노드 개념 | 없음(노드 간 단조성 없음) | 없음(같은 ms 정렬은 구현별) | 있음(노드 ID 필요) |
| 어울리는 곳 | 128비트 난수·문자열 ID | 표준 UUID 타입을 쓰는 DB·API | 8바이트 PK·정렬·Hibernate |

ULID는 80비트 난수가 전부 무작위이고 노드 ID가 없어서, 같은 밀리초에 여러 서버가 만든 값의 순서는 보장되지 않습니다. UUID v7은 표준이고 PostgreSQL이 네이티브로 지원하며, TSID는 8바이트로 인덱스에 가장 가볍습니다. 어느 쪽이든 **시간 정렬은 같은 노드 안에서만** 보장된다는 공통점이 있습니다.

## 4. PostgreSQL 18·19 `uuidv7()`과 MySQL 저장 전략

### 4.1 PostgreSQL 18의 네이티브 `uuidv7()`

PostgreSQL 18(2025-09-25)은 `uuidv7()`와 `uuidv4()`를 추가했습니다.

| 함수 | 설명 |
|---|---|
| `uuidv7()` | RFC 9562 UUID v7 생성 |
| `uuidv7(shift interval)` | 현재 시각을 `shift`만큼 이동한 타임스탬프로 v7 생성(백필용). 무한대·범위 밖 이동은 18.6부터 오류 |
| `uuidv4()` | `gen_random_uuid()`의 별칭 |
| `uuid_extract_timestamp(uuid)` | v1·v7의 타임스탬프 추출. v7 지원은 18부터(함수 자체는 17에 v1용으로 등장) |
| `uuid_extract_version(uuid)` | RFC 9562 변형의 버전 추출(17부터) |

구현은 **RFC 9562 Method 3**입니다. `rand_a` 12비트에 1/4096ms 해상도의 하위 밀리초 분수를 넣고, 백엔드(세션) 안에서 `get_real_time_ns_ascending()`이 직전 타임스탬프보다 최소 한 스텝(`SUBMS_MINIMAL_STEP_NS`) 큰 시각을 돌려주게 해서, **같은 백엔드 안에서는 시계가 뒤로 가거나 발급이 몰려도 단조 증가**를 보장합니다. 초당 이론 상한은 약 409.6만 개입니다.

플랫폼별 차이도 있습니다. macOS와 MSVC 빌드는 실시간 시계가 마이크로초 해상도라 하위 밀리초 정보가 10비트(1/1024ms)뿐입니다. PostgreSQL은 이 경우에도 12비트 필드를 쓰되 **하위 2비트를 CSPRNG 난수와 섞습니다**(`uuid->data[7] ^= uuid->data[8] >> 6`). 단조성을 유지하면서 난수를 보태는 방식입니다.

```sql
-- PostgreSQL 18+
CREATE TABLE orders (
    id          uuid PRIMARY KEY DEFAULT uuidv7(),
    customer_id uuid NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);

SELECT uuid_extract_version(id)   AS version,      -- 7
       uuid_extract_timestamp(id) AS generated_at
FROM orders
ORDER BY id DESC
LIMIT 10;
```

**주의할 점 두 가지.** 첫째, 단조성은 **같은 백엔드 프로세스 안에서만** 보장됩니다. 여러 커넥션이나 여러 인스턴스(PgBouncer 트랜잭션 풀링, 읽기/쓰기 분리, 복제본)에서 만든 UUID를 합치면 같은 밀리초 안의 순서는 뒤섞일 수 있습니다. 전역 정렬이 필요하면 애플리케이션에서 시퀀스를 강제하거나, `created_at`을 함께 보고 정렬해야 합니다([DB 읽기·쓰기 분리와 PgBouncer 실무 설계](/posts/database-read-write-split-pgbouncer-design/) 참고). 둘째, `uuidv7(interval)`은 백필에 유용하지만 **interval의 day 단위 계산이 세션 타임존을 타고**, 서로 다른 shift를 섞으면 정렬이 깨질 수 있습니다. 18.6 이전 마이너 버전은 범위를 벗어난 shift를 조용히 감싸 잘못된 UUID를 만들었으므로, 백필 전에 마이너 버전을 확인하고 `SET TimeZone = 'UTC'`로 고정하는 편이 안전합니다.

### 4.2 PostgreSQL 19의 변화

PostgreSQL 19(2026-11-19)의 UUID 함수 자체는 18과 같습니다. 대신 **저장·전송 형식**이 편해졌습니다.

- `uuid` ↔ `bytea` 캐스트가 추가됐습니다. 예전에는 `uuid::text`를 거쳐야 했습니다.
- `encode()`·`decode()`가 **`base32hex`** 와 `base64url`을 지원합니다. UUID v7의 16바이트를 `base32hex`로 인코딩하면 26자(패딩 `=` 포함 32자, `rtrim`으로 제거)가 되고, **`C` 컬레이션에서 정렬 순서를 그대로 보존**합니다. UUID 문자열 36자보다 짧아 로그·외부 키에 쓰기 좋습니다.

```sql
-- PostgreSQL 19+
SELECT encode(uuidv7()::bytea, 'base32hex');                      -- 26자 + '=' 패딩
SELECT rtrim(encode(uuidv7()::bytea, 'base32hex'), '=');           -- 패딩 제거
SELECT decode(rtrim(encode(uuidv7()::bytea, 'base32hex'), '='), 'base32hex');
```

다만 이 문자열은 **UUID 타입이 아닌 텍스트**이고 비교는 컬레이션에 따라 달라집니다. 정렬을 유지하려면 `COLLATE "C"`를 고정하고, 저장은 여전히 `uuid` 컬럼에 하세요.

### 4.3 인덱스·파티셔닝·조회 패턴

UUID v7 PK의 장점은 **삽입이 오른쪽 끝에서만 일어난다**는 것입니다. `ORDER BY id`가 곧 생성 시각 순서라 커서 페이지네이션의 정렬 키로도 쓸 수 있습니다. 다만 시간 범위 조회에는 함정이 있습니다.

- **`created_at`을 함께 두고 시간 조건은 그쪽에 건다.** `uuid_extract_timestamp(id)`는 함수라 인덱스를 쓰기 어렵습니다(함수 기반 인덱스를 만들 수는 있지만 `created_at` 컬럼이 더 단순합니다).
- **UUID 경계로 범위를 잡을 때는 반열린 경계가 아닌 ms 경계를 인식한다.** `WHERE id >= uuidv7(INTERVAL '-1 day')`는 하루 전 같은 밀리초의 난수 UUID를 경계로 쓰는 것이라, 그 **1ms 안의 값은 일부 빠지거나 들어갈 수 있습니다.** 대략적인 필터로는 괜찮지만 정확한 경계는 `created_at`으로 잘라야 합니다.
- **파티셔닝은 `created_at` 기준 RANGE가 무난하다.** UUID v7의 해시 파티셔닝은 시간 순서 이점을 버리고, `id` 기준 RANGE 파티셔닝은 새 파티션의 경계를 `uuidv7(...)`로 잡을 수 있지만 사람이 읽기 어렵고 백필 시 경계가 흔들립니다. `created_at` 기준으로 월별·일별 파티션을 두고 오래된 파티션을 `DROP`하면 보관 기간 관리가 단순해집니다([PostgreSQL 파티셔닝과 보관 기간 설계](/posts/postgresql-partitioning-retention-design/) 참고).

```sql
CREATE TABLE events (
    id         uuid        NOT NULL DEFAULT uuidv7(),
    created_at timestamptz NOT NULL DEFAULT now(),
    payload    jsonb       NOT NULL,
    PRIMARY KEY (id, created_at)
) PARTITION BY RANGE (created_at);

-- 오래된 파티션을 통째로 떼어내는 보관 전략
-- ALTER TABLE events DETACH PARTITION events_2026_11;
-- DROP TABLE events_2026_11;
```

PK를 `(id, created_at)` 복합 키로 둔 이유는 PostgreSQL의 파티션 제약 때문입니다. 파티션 키(`created_at`)가 PK에 포함되지 않으면 PK를 만들 수 없습니다. 이때 `id` 단독 유니크 제약은 파티션을 넘어선 전역 유니크를 보장하지 않으므로, `id`는 파티션 안에서만 유일하고 전역 중복은 UUID v7의 난수성에 기대게 됩니다. 엄격한 전역 유니크가 PK 수준으로 필요하면 `(id, created_at)` 조합으로 조회·참조하는 규약을 정해야 합니다.

### 4.4 MySQL 8.4 — `BINARY(16)`과 `UUID_TO_BIN`

MySQL 8.4에는 UUID v7 생성 함수가 없습니다(내장 `UUID()`는 v1, MariaDB 11.7은 `UUID_v7()`를 추가). 그래서 v7은 **애플리케이션에서 만들어** 넣습니다.

```sql
CREATE TABLE orders (
    id          BINARY(16) NOT NULL PRIMARY KEY,
    created_at  DATETIME(3) NOT NULL,
    total_cents BIGINT NOT NULL
) ENGINE = InnoDB;

-- 앱에서 만든 UUID v7: swap 없이(0) 16바이트 그대로 저장
INSERT INTO orders (id, created_at, total_cents)
VALUES (UUID_TO_BIN('019535d9-3df7-79fb-b466-fa907fa17f9e', 0), NOW(3), 4200);

SELECT BIN_TO_UUID(id, 0) AS id, created_at
FROM orders
WHERE id >= UUID_TO_BIN('019535d9-3df7-79fb-b466-fa907fa17f9e', 0)
ORDER BY id DESC
LIMIT 10;
```

- **`BINARY(16)`을 쓰세요.** `CHAR(36)`은 utf8mb4 기준 최대 144바이트를 잡아먹고, 비교는 문자열 콜레이션으로 느리며, 세컨더리 인덱스마다 복제됩니다.
- **v7에는 `UUID_TO_BIN(uuid, 0)`.** 두 번째 인자 `1`(swap)은 **v1**의 `time_low`와 `time_high`를 맞바꿔 시간을 앞으로 모으는 용도입니다. v7에 `1`을 주면 `019535d9-3df7-...`가 `79fb019535d9...`처럼 뒤바뀌어 **시간 정렬이 깨집니다.** 읽을 때도 같은 플래그를 써야 합니다.
- `BINARY(16)`의 바이트 순서는 UUID 바이트 순서와 같으므로 v7은 그대로 정렬됩니다. MySQL의 `BINARY` 비교는 바이트 단위라 콜레이션을 타지 않습니다.
- InnoDB의 클러스터드 인덱스에서 PK가 v7이면 삽입이 오른쪽 끝에서만 일어나 v4의 페이지 분할·쓰기 증폭 문제가 사라집니다. PK 순서와 세컨더리 인덱스의 관계는 [MySQL InnoDB 락과 데드락 실무 설계](/posts/mysql-innodb-locks-and-deadlocks/)에서 이어집니다.
- 시간 기반 조회와 파티셔닝은 `created_at DATETIME(3)`을 기준으로 두는 편이 사람에게 읽히고 인덱스에도 낫습니다.

## 5. Java·Spring Boot·Hibernate 7 실전 적용

### 5.1 기준선

2026년 12월 기준으로 확인한 버전입니다.

| 구성 요소 | 버전 | 비고 |
|---|---|---|
| Spring Boot | 4.2.1 (2026-12-18) | Jackson 3가 기본 |
| Hibernate ORM | 7.4.18.Final (2026-12-07) | Boot 4.2.1이 관리. 8.0.0.CR3(2026-12-11) 개발 중 |
| uuid-creator | 6.1.1 (2025-04-13) | `com.github.f4b6a3:uuid-creator` |
| hypersistence-tsid | 2.1.4 (2025-02-13) | `io.hypersistence:hypersistence-tsid` |
| hypersistence-utils | 3.16.1 (2026-12-14) | Hibernate 7.4·7.3은 `hypersistence-utils-hibernate-73` |
| PostgreSQL JDBC | 42.7.15 | Boot 4.2.1이 관리 |

### 5.2 Hibernate `@UuidGenerator(style = VERSION_7)` — 7.0부터, 아직 `@Incubating`

Hibernate 7.0에서 `UuidGenerator.Style`에 `VERSION_6`과 `VERSION_7`이 추가됐습니다(6.5·6.6에는 없음). 사용법은 한 줄입니다.

```java
import jakarta.persistence.*;
import org.hibernate.annotations.UuidGenerator;

@Entity
@Table(name = "orders")
public class Order {

    @Id
    @UuidGenerator(style = UuidGenerator.Style.VERSION_7) // @Incubating (Hibernate 7.0+)
    private UUID id;

    @Column(nullable = false)
    private UUID customerId;

    @Column(nullable = false)
    private Instant createdAt;
}
```

구현 클래스 `UuidVersion7Strategy`는 **Method 3**(`rand_a` 12비트에 1/4096ms 하위 밀리초)과 **62비트 유사난수 시퀀스**를 조합합니다. 같은 밀리초에 난수 시퀀스가 직전 값보다 크면 그대로 쓰고, 작거나 같으면 **타임스탬프를 245나노초 앞당깁니다**(1/4096ms를 확실히 넘기는 최소 나노초). 그래서 같은 전략 인스턴스 안에서는 단조 증가가 유지됩니다. 다만 이 클래스는 Javadoc에 `@Incubating`으로 표시되어 있고, 위 동작은 7.4 소스 기준이므로 **버전 업그레이드 때 테스트를 다시 돌려야** 합니다. RFC Method 1·2처럼 명시적 카운터를 원하거나 DB(PostgreSQL 18+)에서 생성하는 방식과 비교해 정하세요.

참고로 `@UuidGenerator`의 기본(`AUTO`→`RANDOM`)과 `@GeneratedValue(strategy = GenerationType.UUID)`는 v4입니다. `@UuidGenerator(style = TIME)`은 v1 계열(IP 기반 노드)이라 v7과 다릅니다.

### 5.3 uuid-creator 6.1.1

RFC 9562를 완전하게 구현한 라이브러리로, v7의 세 가지 변형을 각각 제공합니다.

```java
import com.github.f4b6a3.uuid.UuidCreator;

UUID a = UuidCreator.getTimeOrderedEpoch();       // Method 1: 48b 시간 + 26b 카운터(+1) + 48b 난수
UUID b = UuidCreator.getTimeOrderedEpochPlus1();  // Method 2: 74b 단조 랜덤, +1씩
UUID c = UuidCreator.getTimeOrderedEpochPlusN();  // Method 2: 74b 단조 랜덤, 1~2^32 랜덤 증분
UUID d = UuidCreator.getTimeOrderedEpochFast();   // ThreadLocalRandom 사용(로그 등 비보안 용도)
UUID e = UuidCreator.getTimeOrderedEpoch(Instant.parse("2026-01-01T00:00:00Z")); // 특정 시각
```

- 기본 `getTimeOrderedEpoch()`는 **Method 1**로, 타임스탬프가 같으면 카운터를 1씩 올리고 새 밀리초에는 난수로 다시 시드합니다. 무작위성이 필요한 외부 노출 ID라면 `PlusN`(랜덤 증분)이 추측을 어렵게 합니다.
- `getTimeOrderedEpochFast()`는 `ThreadLocalRandom`이라 암호학적으로 안전하지 않습니다. 문서에도 로그 등에 쓰라고 적혀 있습니다.
- 라이브러리는 2025-04 이후 새 릴리스가 없고, README에도 "어떤 조직의 지원·유지보수를 받지 않는다"고 적혀 있습니다. 의존성 고정과 함께 내부 래퍼로 감싸 교체 지점을 남겨 두는 편이 안전합니다.
- PostgreSQL 18+에서는 DB의 `uuidv7()`가 있으므로, 정렬·단조 증가가 같은 백엔드에서 보장돼도 되는지는 4.1절을 참고해 정합니다.

### 5.4 TSID — `hypersistence-tsid`와 Hibernate 통합

64비트 `BIGINT` PK가 필요하면 TSID가 좋은 선택입니다. 라이브러리는 두 층으로 나뉩니다.

- `io.hypersistence:hypersistence-tsid:2.1.4` — TSID 생성 코어(`TSID.Factory`, `TSID`).
- `io.hypersistence:hypersistence-utils-hibernate-73:3.16.1` — Hibernate 7.4·7.3용 `@Tsid` 어노테이션과 `TsidGenerator`(Hibernate 8는 `hypersistence-utils-hibernate-80`).

```java
import io.hypersistence.utils.hibernate.id.Tsid;
import jakarta.persistence.*;

@Entity
@Table(name = "orders")
public class Order {

    @Id
    @Tsid
    private Long id;          // Long, String, TSID 타입 모두 지원

    @Column(nullable = false)
    private String status;
}
```

노드를 명시하려면 `Supplier<TSID.Factory>`를 만들어 `@Tsid(CustomTsidSupplier.class)`로 넘기거나, 생성기를 직접 등록합니다.

```java
import io.hypersistence.tsid.TSID;

// 노드 ID는 환경 변수나 시스템 속성으로 주입하고, 없으면 고정값 대신 명시적으로 실패시킨다
int node = Integer.parseInt(System.getenv().getOrDefault("TSID_NODE", "0"));
TSID.Factory factory = TSID.Factory.builder()
        .withNode(node)
        .build();

long id    = factory.generate().toLong();     // BIGINT PK
String ext = factory.generate().toString();   // Crockford Base32 13자 (예: 0J3T8RZ2K9Q5A)
```

- 기본 노드 비트는 10비트, 카운터는 12비트(ms당 4,096개)입니다. 노드 수가 1,024를 넘거나 Pod IP를 워커에 쓰려면 `withNodeBits(...)`로 비트를 나누고, 그만큼 카운터가 줄어드는 대가를 계산해야 합니다.
- 노드를 지정하지 않으면 라이브러리가 **무작위**로 고릅니다. 운영에서는 `TSID_NODE`를 반드시 주입하고, Pod마다 유일하게 배정되도록 3.3절의 임대 방식을 보탭니다.
- `TsidGenerator`가 `id`를 persist 시점에 채우므로, 애플리케이션이 ID를 미리 만들지 않습니다. 그래서 `save()`가 `persist()`로 가는 이점이 있습니다(5.6절).

### 5.5 64비트 ID의 JSON 직렬화 — JavaScript `Number.MAX_SAFE_INTEGER`

Snowflake·TSID의 값은 64비트 정수 전체를 씁니다. 2026년의 TSID도 이미 약 `9.2 × 10^17` 수준으로, JavaScript `Number`가 정확히 표현하는 최대 정수 **`Number.MAX_SAFE_INTEGER = 2^53 − 1 = 9,007,199,254,740,991`**을 훌쩍 넘습니다. JSON은 정수를 그대로 숫자로 보내고, `JSON.parse()`는 조용히 반올림합니다.

```javascript
JSON.parse('{"id":923001893683204096}').id
// 923001893683204100  ← 끝자리가 이미 다르다
```

같은 ID로 조회했는데 다른 값이 되니, 캐시·키 충돌·404가 재현하기 어려운 방식으로 터집니다. **64비트 ID는 응답에서 문자열로 직렬화**하는 것이 정답입니다.

```java
import com.fasterxml.jackson.annotation.JsonFormat;

public record OrderResponse(
        @JsonFormat(shape = JsonFormat.Shape.STRING) Long id,  // "923001893683204096"
        String status
) {}
```

- `@JsonFormat`은 Jackson 2·3에서 모두 같은 패키지(`com.fasterxml.jackson.annotation`)를 씁니다. Spring Boot 4의 기본은 Jackson 3라 `ToStringSerializer`는 `tools.jackson.databind.ser.std.ToStringSerializer`에 있습니다.
- **전역으로** 새는 것을 막으려면 Boot 4의 `JsonMapperBuilderCustomizer`로 `Long`/`long`에 문자열 직렬화기를 등록합니다. 다만 기존 클라이언트 계약을 바꾸는 변경이므로, 공개 ID 필드부터 적용하거나 API 버전을 나눠 배포합니다.
- OpenAPI 문서에도 `type: string`을 명시해야 클라이언트 생성기가 `number`로 만들지 않습니다.
- 더 간단한 선택은 **처음부터 문자열 ID를 쓰는 것**입니다. TSID의 Crockford Base32 13자나 UUID v7 문자열을 필드 타입으로 두면 이 문제가 아예 없습니다.

### 5.6 JPA `Persistable<ID>` 함정 — 애플리케이션이 ID를 미리 채우면 `merge()`가 SELECT를 부른다

Spring Data JPA의 `save()`는 인자가 새 엔티티인지 판정해서 새것이면 `persist()`, 아니면 `merge()`를 부릅니다. 기본 판정은 "id가 null이면 새것"입니다. 그런데 UUID v7이나 TSID를 **생성자·정적 팩토리에서 미리 채우면** id가 이미 있는 상태라, 엔티티에 `@Version`이 없는 한 새 행이어도 `merge()`로 가고, Hibernate는 행 존재 여부를 확인하려고 **`SELECT ... WHERE id = ?`를 한 번 실행**한 뒤 INSERT 합니다. 실측 벤치마크에서 `saveAll()` 100건에 SELECT가 100번 나온 사례가 이를 그대로 보여 줍니다([JPA N+1과 페치 전략](/posts/jpa-n-plus-one-and-fetch-strategy/)의 지연 로딩 SELECT와 증상은 비슷하지만 원인이 다릅니다).

해결책은 세 가지입니다.

1. **ID 생성을 Hibernate에 맡긴다.** `@UuidGenerator(style = VERSION_7)`나 `@Tsid`를 쓰면 persist 전까지 id가 null이라 `persist()`로 갑니다. SELECT가 0이 됩니다.
2. **`Persistable<ID>`를 구현한다.** ID를 꼭 미리 만들어야 하면, 엔티티가 새것인지 직접 답하게 합니다.

```java
import jakarta.persistence.*;
import org.springframework.data.domain.Persistable;

@Entity
public class Order implements Persistable<UUID> {

    @Id
    private UUID id;               // 생성 시점에 UUID v7로 채움

    @Transient
    private boolean isNew = true;

    @Override
    public UUID getId() { return id; }

    @Override
    public boolean isNew() { return isNew; }

    @PostLoad
    @PostPersist
    void markNotNew() { this.isNew = false; }
}
```

3. **박싱 `@Version Long version;` 필드를 둔다.** 새 엔티티는 `version == null`이라 Spring Data가 새것으로 판정합니다. 대신 낙관적 락 컬럼이 추가됩니다.

ID를 생성자에서 채우는 코드(예: `new Order(UuidCreator.getTimeOrderedEpoch(), ...)`)는 테스트에서 편하지만, 위 비용을 모르고 쓰면 모든 insert에 SELECT가 붙습니다. SQL 로그에서 `select ... where id=?` 다음에 `insert ...`가 찍히는지 한 번 확인해 보세요.

### 5.7 생성기 검증 — 단조성과 유일성 테스트

어떤 생성기를 쓰든 아래 두 가지는 단위 테스트로 고정해 두는 편이 좋습니다.

```java
@Test
void tsidIsUniqueAndIncreasing() {
    TSID.Factory factory = TSID.Factory.builder().withNode(7).build();
    long prev = Long.MIN_VALUE;
    Set<Long> seen = new HashSet<>();
    for (int i = 0; i < 100_000; i++) {
        long id = factory.generate().toLong();
        assertTrue(id > prev, "단조 증가 실패: " + id + " <= " + prev);
        assertTrue(seen.add(id), "중복: " + id);
        prev = id;
    }
}
```

UUID v7은 같은 밀리초에 값이 몰릴 때의 순서(단조성)와, 스레드 여러 개가 동시에 만들 때의 유일성을 함께 봅니다. 생성기를 교체할 때는 테스트가 아니라 **실제 생성기 설정**(노드 ID, 타임존, Hibernate 버전)으로 다시 돌려야 합니다.

## 6. 선택 의사결정 가이드, 마이그레이션, 체크리스트

### 6.1 워크로드별 선택 흐름도

```mermaid
flowchart TD
  A["새 테이블의 PK·ID 설계"] --> B{"외부 URL·API에 ID가 노출되는가"}
  B -->|"예"| C["공개 ID는 추측 불가능하게<br/>내부 PK는 BIGINT·TSID·UUID v7로 분리"]
  B -->|"아니요"| D{"PostgreSQL 18+ 인가"}
  D -->|"예"| E["uuidv7() 기본값<br/>초당 수백만 발급이면 TSID·앱 생성 검토"]
  D -->|"아니요"| F{"64비트 정수 ID가 필요한가"}
  F -->|"예"| G["TSID (노드 10비트·카운터 12비트)<br/>대규모 워커·커스텀 에폭은 Snowflake + lease"]
  F -->|"아니요"| H["애플리케이션에서 UUID v7 생성<br/>Hibernate VERSION_7 또는 uuid-creator"]
```

- **외부에 노출되는 ID가 있다면** 먼저 공개 ID와 내부 PK를 분리할지 결정합니다. 이 결정 하나가 보안·정렬·크기 문제 대부분을 정리해 줍니다.
- **PostgreSQL 18+의 단일 서비스**라면 `uuid DEFAULT uuidv7()`가 가장 적은 코드로 표준 UUID와 시간 정렬성을 얻는 방법입니다.
- **8바이트 PK, 모바일·외부 API로 64비트 정수를 문자열로 내보내기 싫다면** TSID가 자연스럽습니다. Hibernate 통합도 성숙했습니다.
- **초당 수백만 발급·여러 데이터센터·커스텀 epoch**이면 Snowflake류가 필요한데, 이때 진짜 작업은 워커 ID 임대와 시계 동기화 운영입니다.

### 6.2 마이그레이션 — UUID v4 → v7, BIGSERIAL → TSID/UUID v7

PK 교체는 "컬럼 타입 변경"이 아니라 **새 식별자 체계로의 전환**입니다. 핫 테이블의 PK를 제자리에서 바꾸면 락과 FK 연쇄로 무중단이 깨집니다. 안전한 순서는 [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/)의 Expand-Contract 패턴을 따릅니다.

1. **신규 행부터 새 ID를 쓴다.** 기존 `BIGSERIAL`은 그대로 두고, `id_v7 uuid`(또는 `tsid bigint`) 컬럼을 nullable로 추가해 새 행부터 채웁니다. dual-write나 트리거로 두 값을 함께 유지합니다.
2. **백필은 배치로, 시간을 넣어서.** PostgreSQL 18.6+라면 `uuidv7(created_at - clock_timestamp())`로 행의 원래 시각을 UUID v7에 새길 수 있습니다. `SET TimeZone = 'UTC'`, 배치 크기 제한, 중단·재개 가능한 커서를 두고, 백필 중에도 새 행이 계속 들어오므로 경계를 기록합니다. 오래된 ID를 다시 매기면 외부 링크가 깨지므로 **외부에 이미 노출된 ID는 바꾸지 않습니다**.
3. **조회 경로 전환 후 스왑.** FK·유니크 인덱스를 새 컬럼으로 옮기고, API 응답이 새 ID 형식을 내보내는 기간을 둡니다. 외부 클라이언트가 숫자로 파싱하지 않도록 ID는 처음부터 문자열로 내보냅니다.
4. **기존 UUID v4와 v7의 정렬은 섞이지 않는다는 점을 받아들인다.** v4는 타임스탬프가 없어서 v7과 같은 타임라인에 놓이지 않습니다. 시간 정렬·범위 조회는 `created_at`을 기준으로 하고, `id` 정렬은 새 행 구간에서만 의미가 있습니다.
5. **BIGSERIAL → TSID**로 옮기면 값 대역이 완전히 달라집니다(양수·큰 값). 외부에 `BIGINT`를 노출했다면 반드시 문자열로 바꾸고, JavaScript 클라이언트부터 배포합니다.

### 6.3 운영 체크리스트

- **시계 동기화**: `chrony`/NTP가 평상시 슬루하는지, `makestep`이 부팅 직후로 제한됐는지 확인합니다. VM 라이브 마이그레이션·스냅숏 복원·절전 후 시계를 점검하고, 노드별 offset을 메트릭으로 봅니다.
- **시계 역행 처리**: 작은 역행은 대기, 큰 역행은 예외·알림으로 실패하는지 테스트합니다. 타임스탬프를 함부로 미래로 선점하지 않습니다.
- **워커·노드 ID**: 임대(TTL + fencing), 재시작·오토스케일 때 ID 재사용, 노드 수 상한(TSID 10비트=1,024)을 확인합니다. 중복 ID가 의심되면 같은 ms·같은 노드 조합을 먼저 봅니다.
- **카운터 상한**: 같은 밀리초 발급량이 시퀀스(4,096개/ms, 노드당)나 UUID v7 카운터 상한을 넘지 않는지, 넘었을 때 대기·실패하는지 확인합니다.
- **JSON 직렬화**: 64비트 ID가 응답에서 문자열인지, OpenAPI·클라이언트 생성기도 문자열로 맞는지 봅니다. 로그·트레이스 속성에서도 ID를 숫자로 다루지 않습니다.
- **`Persistable`·`save()` SELECT**: SQL 로그에서 insert 앞에 `select ... where id = ?`가 붙지 않는지 확인합니다.
- **인덱스 크기·블로트**: UUID v4→v7 전환 후 `pg_stat_user_indexes`·`pgstatindex`·InnoDB의 페이지 채움률로 인덱스 크기와 분할이 줄었는지 측정합니다. 시간 범위 조회는 `created_at` 인덱스를 씁니다.
- **파티셔닝·보관**: `created_at` RANGE 파티션과 오래된 파티션 DROP으로 보관 기간을 관리합니다.
- **프라이버시**: UUID v7·TSID의 타임스탬프 노출이 민감한 데이터인지 검토하고, 민감하면 공개 ID를 난수로 분리합니다. UUID v7을 비밀 토큰으로 쓰지 않습니다.
- **이벤트·아웃박스**: 이벤트 ID·멱등성 키도 같은 원칙을 따릅니다. [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/)과 [Idempotency-Key 설계](/posts/idempotency-key-design/)에서 ID 생성 전략이 메시지 중복·순서와 어떻게 얽히는지 다룹니다.

---

분산 ID는 "충돌 없는 값"을 만드는 문제에서 시작하지만, 실제로 운영을 좌우하는 것은 **정렬성(인덱스)**, **시계와 워커(유일성)**, **노출(보안)** 세 축입니다. PostgreSQL 18+의 `uuidv7()`와 Hibernate 7.4의 `VERSION_7` 덕분에 이제는 표준 UUID 타입 그대로 시간 정렬성을 얻을 수 있고, 8바이트가 필요하면 TSID가 좋은 대안입니다. 어느 쪽을 고르든 같은 밀리초·시계 역행·노드 ID·JSON 숫자 범위에서 생기는 함정은 똑같이 확인해야 합니다. 직접 생성해 보려면 [UUID v7 생성기](/online/uuid-v7/)와 [TSID 생성기](/online/tsid/)를, PostgreSQL 19의 다른 변화는 [PostgreSQL 19](/posts/postgresql-19/) 글을 참고하세요.
