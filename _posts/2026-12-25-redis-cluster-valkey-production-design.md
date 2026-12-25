---
layout: post
title: "Redis Cluster와 Valkey 실무 운영 설계 — Sentinel 비교, Hash Slot, CoW 메모리, Lettuce 설정까지"
summary: "Redis 8.12.2·Valkey 9.2.2 기준으로 Sentinel과 Cluster 선택, 16,384 해시 슬롯과 리샤딩, 비동기 복제의 쓰기 유실 창, fork CoW 메모리와 forkless, Lettuce 7.8 설정을 정리합니다."
image: /img/og/redis-cluster-valkey-production-design.png
image_alt: "Redis Cluster와 Valkey 실무 운영 설계 — Sentinel 비교, Hash Slot, CoW 메모리, Lettuce 설정까지"
category: 개발
lang: ko
ref: redis-cluster-valkey-production-design
---

<dl class="facts">
  <div><dt>Redis</dt><dd class="long">8.12.2</dd></div>
  <div><dt>Valkey</dt><dd class="long">9.2.2</dd></div>
  <div><dt>해시 슬롯</dt><dd class="long">16,384</dd></div>
  <div><dt>node-timeout</dt><dd class="long">15,000<small>ms</small></dd></div>
</dl>

캐시와 세션, 분산 락, Rate Limiter가 하나의 Redis 인스턴스에 몰리면 두 가지 벽에 부딪힙니다. 메모리와 쓰기 처리량이 한 노드에 갇히고, 그 노드가 죽는 순간 서비스 전체가 함께 멈춥니다. 이때 선택지는 대체로 셋입니다. Sentinel로 마스터 하나를 지키거나, Redis Cluster(또는 Valkey Cluster)로 16,384개의 해시 슬롯을 여러 마스터에 나눠 데이터와 부하를 쪼개거나, 데이터가 한 노드에 들어가는 동안은 단일 인스턴스로 버티는 것입니다.

Cluster를 고르는 순간 운영의 성격이 달라집니다. 다중 키 명령과 Lua 스크립트가 같은 슬롯 안에서만 동작하고, 클라이언트는 `MOVED`·`ASK` 리다이렉션을 따라 토폴로지를 갱신해야 하며, 쓰기는 비동기 복제로 전파되는 동안 페일오버가 나면 유실될 수 있습니다. 그리고 BGSAVE나 AOF 재작성 때마다 `fork()`가 만든 자식이 Copy-on-Write로 메모리를 최대 두 배까지 키울 수 있어서, `maxmemory`만 맞춰 두면 컨테이너가 OOMKilled로 죽습니다.

2026년 12월 기준 Redis Open Source는 `8.12.2`(2026-12-08, SECURITY)가 최신이고, Valkey는 `9.2.2`(2026-12-09, SECURITY)가 최신입니다. 두 프로젝트 모두 12월 첫째·둘째 주에 보안 패치를 쏟아냈고, 특히 **Sentinel hello 메시지를 통한 설정 주입** 취약점이 양쪽에 함께 들어 있습니다. Valkey 9.2에는 `fork()` 없이 RDB 저장과 전체 동기화를 하는 **forkless operations**이, Redis 8.4에는 원자적 슬롯 이관(`CLUSTER MIGRATION`)이 새로 들어와 리샤딩과 메모리 운영 방식도 조금씩 바뀌고 있습니다.

이 글은 **Redis Open Source 8.12.2, Valkey 9.2.2, Spring Boot 4.2.1 / Spring Data Redis 4.2.1 / Lettuce 7.8.0**을 기준으로, Cluster를 운영에 올리기 전에 정해야 할 설계를 여섯 갈래로 정리합니다.

1. Redis와 Valkey의 현재, 그리고 Standalone·Sentinel·Cluster 선택 기준
2. 16,384 Hash Slot — Hash Tag, `CROSSSLOT`, `MOVED`·`ASK`, 무중단 리샤딩
3. 쓰기 안전성과 Split-Brain — `cluster-node-timeout`, `cluster-require-full-coverage`, `min-replicas-to-write`
4. CoW 메모리와 Linux 튜닝, Valkey 9.2 Forkless, Hot Key·Big Key
5. Spring Boot 4.2 · Lettuce 7.8 실무 설정 — 토폴로지 리프레시, `SocketOptions`, 워밍업, `ReadFrom`
6. 운영 장애 대응과 체크리스트 12항목

## 1. Redis와 Valkey, Standalone·Sentinel·Cluster 선택

### 1.1 2026년 12월 기준 버전과 보안 패치

Redis Open Source는 2026년에 8.2 → 8.4 → 8.6 → 8.8 → 8.10 → 8.12로 마이너 라인을 빠르게 늘렸고, 지금은 여섯 라인(8.2·8.4·8.6·8.8·8.10·8.12)이 동시에 패치됩니다. `8.12.0`은 2026-11-22에, `8.6.0`은 2026-02-10에 나왔습니다. 가장 최근 패치는 이렇습니다.

| 날짜 | 버전 | 고친 것 |
|---|---|---|
| 2026-12-08 | `8.12.2` (SECURITY) | `SCRIPT DEBUG` I/O가 실행 중인 클라이언트가 아니라 전역 연결에 묶여 ACL 사용자 간 접근과 use-after-free가 가능했던 문제, Sentinel hello의 run ID·주소가 따옴표 없이 `sentinel.conf`에 기록돼 설정 주입으로 이어질 수 있던 문제, ACL 사용자를 삭제하거나 인증을 취소한 뒤에도 `MULTI`/`EXEC`에 큐잉됐거나 블록 해제된 명령이 `default` 사용자로 실행되던 문제, Vector Sets에 깊게 중첩된 JSON으로 서버가 죽던 문제 |
| 2026-12-08 | `8.10.5`·`8.8.6`·`8.6.10`·`8.4.10`·`8.2.13` (SECURITY) | 위 ACL 삭제·취소 뒤 권한 상승 문제 |
| 2026-12-04 | `8.12.1`·`8.10.4`·`8.8.5`·`8.6.9`·`8.4.9`·`8.2.12` (HIGH) | `#16307` TLS가 켜진 서버에서 연결이 1,024개를 넘으면 이벤트 루프의 범위 밖 읽기로 TLS 핸드셰이크가 멈추던 문제. `8.10.4`는 `key-memory-histograms`·`cluster-slot-stats-enabled`가 켜진 상태에서 같은 키로 `ZRANGESTORE`를 호출하면 use-after-free가 나던 `#16153`도 포함 |
| 2026-10-26 | `8.4.8` 등 | 클러스터 모드에서 4GB를 넘는 `PUBLISH`/`SPUBLISH`를 클러스터 버스로 전파할 때의 힙 버퍼 오버플로 |

Valkey는 BSD-3-Clause 라이선스로 Linux Foundation 아래에서 개발되며, `9.2.0`이 2026-11-18에, `9.2.1`이 11-26에, `9.2.2`가 2026-12-09에 나왔습니다. `9.2.2`(SECURITY)는 CVE-2026-125939부터 125947까지 여덟 건을 고쳤는데, 스크립트 디버거의 use-after-free와 힙 오버플로, `RESTORE`가 중복된 만료 필드를 가진 해시를 적재할 때의 use-after-free, 4GiB가 넘는 인자에서 터지는 `FUNCTION RESTORE` 인자 분할기 버퍼 오버플로, **Sentinel hello가 마스터 비밀번호를 노출하고 모니터링 대상을 공격자 주소로 바꾸는 문제와 hello 호스트명 개행을 통한 설정 주입**, `HSETEX` 필드 수 정수 오버플로, `CLUSTER REPLICATE NO ONE` 뒤 Lua 상태의 use-after-free가 포함됩니다. 같은 날 `9.1.5`·`9.0.9`·`8.1.13`·`8.0.14`·`7.2.17`도 함께 공개됐습니다.

두 프로젝트가 같은 주에 Sentinel hello 설정 주입을 고쳤다는 점은 실무적으로 중요합니다. Sentinel을 쓰는 팀이라면 클러스터로 갈지 말지를 떠나, **이 패치를 가장 먼저** 적용해야 합니다.

### 1.2 Redis 8.6과 Valkey 9.2에서 운영에 쓸 만한 변화

최신 라인에 새로 들어온 기능 중 Cluster 운영과 맞닿은 것만 골라 보면 이렇습니다.

- **Redis 8.6 (8.6.0, 2026-02-10)**: Stream `XADD` 멱등성(`IDMP`/`IDMPAUTO`, 기본값 `stream-idmp-duration`·`stream-idmp-maxsize`), 새 축출 정책 `volatile-lrm`·`allkeys-lrm`(least recently modified), 핫 키 탐지 명령 `HOTKEYS`, TLS 인증서 CN을 ACL 사용자 이름에 자동 매핑하는 `tls-auth-clients-user`(기본 `off`), 슬롯별 자원 통계를 켜는 `cluster-slot-stats-enabled`(`cpu`·`net`·`mem`, `mem`은 기동 시에만), 데이터 타입별 메모리 히스토그램 `key-memory-histograms`, 디스크리스 복제에서 RDB 압축을 끄는 `#14575`, `repl-diskless-load`의 `flushdb` 옵션(`#14596`). `8.6.7`(2026-09-17)에는 클러스터 버스 포트가 인증되지 않은 채 열려 있으면 경고하는 `cluster-bus-port-protected-mode`(기본 `no`, `yes`면 `tls-cluster` 없이는 기동 거부)가 추가됐습니다.
- **Redis 8.4.0**: 원자적 슬롯 이관 `CLUSTER MIGRATION`(`IMPORT`·`STATUS`·`CANCEL`). Redis 8.2.0에는 슬롯별 통계 명령 `CLUSTER SLOT-STATS`가 들어왔습니다.
- **Valkey 9.0**: 원자적 슬롯 이관 `CLUSTER MIGRATESLOTS`·`CLUSTER GETSLOTMIGRATIONS`·`CLUSTER CANCELSLOTMIGRATIONS`.
- **Valkey 9.2 (9.2.0, 2026-11-18)**: forkless save와 forkless full sync, 서버 측 핫 키 탐지(`hotkeys-top-k`와 `HOTKEYS GET`/`RESET`), RDB 압축 `rdbcompression lz4`·Zstd, 복제 스트림 LZ4 압축(`repl-compression`, 복제본별 협상), 뒤처진 복제본을 끊지 않도록 쓰기를 늦추는 `repl-throttling-enabled`, 관리용 연결을 예약하는 `priority-subnets`·`maxclients-reserved`, 자동 페일오버에서 복제본 우선순위를 정하는 `cluster-replica-priority`, 데이터를 한 번도 받지 않은 복제본이 페일오버하지 않게 하는 `cluster-replica-no-failover if-empty`, 클러스터 버스 인바운드 패킷 16MB 상한(Pub/Sub·모듈 메시지 제외), `nodes.conf`를 백그라운드 스레드로 저장하는 `cluster-config-save-behavior`의 best-effort 모드.

### 1.3 Standalone·Sentinel·Cluster 비교

| 항목 | Standalone | Sentinel | Cluster |
|---|---|---|---|
| 샤딩·확장 | 없음(단일 노드) | 없음(마스터 1대) | 16,384 슬롯을 마스터 여럿에 분할 |
| 페일오버 | 없음 | Sentinel 쿼럼 투표로 복제본 승격 | 마스터 과반 투표로 복제본 승격 |
| 최소 구성 | 1대 | 마스터 1 + 복제본 1 + Sentinel 3(홀수) | 마스터 3 + 복제본 3 권장 |
| 클라이언트 | 일반 연결 | Sentinel에 마스터 주소를 묻는다 | 클러스터 인식(`MOVED`·`ASK`, 토폴로지 갱신) |
| 다중 키·Lua | 제한 없음 | 제한 없음 | 같은 슬롯만(Hash Tag), DB 0만(`SELECT` 불가) |
| 운영 부담 | 낮음 | 중간 | 높음(리샤딩·슬롯 통계·노드 교체) |
| Spring Boot 설정 | `spring.data.redis.host` | `spring.data.redis.sentinel.master`·`nodes` | `spring.data.redis.cluster.nodes` |
| 맞는 곳 | 개발·소규모·단일 노드에 들어가는 데이터 | 읽기 확장과 HA, 데이터가 한 노드에 들어감 | 큰 데이터·높은 쓰기 처리량·HA |

### 1.4 Sentinel의 동작과 한계

Sentinel은 마스터와 복제본, 다른 Sentinel을 감시하다가 `down-after-milliseconds`(기본 30,000ms) 동안 응답이 없는 노드를 주관적 장애(SDOWN)로 표시하고, `quorum` 이상의 Sentinel이 동의하면 객관적 장애(ODOWN)로 올립니다. 이어서 Sentinel들끼리 과반 투표로 페일오버를 집행할 리더를 뽑고, `replica-priority` 등을 따져 복제본 하나를 마스터로 승격한 뒤 `+switch-master` Pub/Sub 이벤트로 알립니다. 애플리케이션은 `spring.data.redis.sentinel.master`와 `spring.data.redis.sentinel.nodes`를 주면 Lettuce가 Sentinel에 물어 마스터 주소를 찾고, 페일오버 뒤에는 새 주소로 붙습니다.

한계는 분명합니다. **쓰기와 데이터 크기가 마스터 한 대에 갇히고, 샤딩이 없습니다.** Sentinel은 프록시가 아니므로 클라이언트가 Sentinel을 이해해야 하고, 비동기 복제이므로 페일오버 순간 마스터가 확인해 준 쓰기는 유실될 수 있습니다. 데이터가 단일 노드 메모리에 들어가고 읽기 확장·가용성이 목표라면 Sentinel이 Cluster보다 단순하고 장애 반경도 작습니다. Spring Boot는 Sentinel 없이 `spring.data.redis.masterreplica.nodes`로 마스터/복제본을 직접 지정하는 방식도 지원합니다.

### 1.5 Cluster의 기본 구조

Cluster 노드는 두 개의 TCP 포트를 엽니다. 클라이언트용 데이터 포트(예: 6379)와, 데이터 포트에 10000을 더한 **클러스터 버스 포트**(예: 16379, `cluster-port`로 변경 가능)입니다. 버스는 노드 간 장애 감지·설정 전파·페일오버 투표·Slot 마이그레이션을 실어 나르므로, 각 노드에서 양쪽 포트가 모든 노드와 클라이언트에 열려 있어야 합니다. NAT로 주소나 포트가 바뀌는 환경(일반적인 Docker 포트 매핑)은 지원하지 않아 호스트 네트워크 모드가 필요합니다.

최소 동작 구성은 마스터 3대이고, 운영에서는 **마스터 3 + 복제본 3의 6노드**를 권장합니다. 페일오버에는 마스터 과반의 투표가 필요하므로 마스터가 2대뿐이면 한 대가 죽는 순간 과반이 사라져 자동 페일오버가 불가능합니다. 노드는 각자 `nodes.conf`(`cluster-config-file`)에 클러스터 상태를 저장하며, 이 파일은 손으로 편집하지 않습니다. 클라이언트는 `CLUSTER SHARDS`로 슬롯-노드 맵을 받아 캐시합니다(`CLUSTER SLOTS`는 deprecated). 노드가 광고하는 주소는 `cluster-preferred-endpoint-type`에 따라 정해지며 기본값은 `ip`입니다. 복제본에서 읽으려면 클라이언트가 `READONLY`를 보내야 하고, 그 대가는 뒤처진 데이터를 읽을 수 있다는 점입니다. Cluster는 데이터베이스 0만 지원해 `SELECT`가 허용되지 않습니다.

### 1.6 배포 형태 선택 흐름

```mermaid
flowchart TB
  Q["데이터와 쓰기 처리량이<br/>한 노드에 들어가나?"]
  Q -->|"예"| HA{"가용성이 필요한가?"}
  Q -->|"아니오"| C{"샤딩이 필요한가?"}
  HA -->|"아니오"| S["Standalone<br/>가장 단순 · SPOF"]
  HA -->|"예"| SE["Sentinel<br/>마스터 1 + 복제본<br/>+ 감시 3대"]
  C -->|"아니오"| SE
  C -->|"예"| CL["Redis/Valkey Cluster<br/>16,384 슬롯<br/>마스터 3대 이상"]
  CL --> CL1["클러스터 인식 클라이언트<br/>MOVED·ASK<br/>같은 슬롯 다중 키"]
```

## 2. 16,384 Hash Slot과 무중단 리샤딩

### 2.1 해시 슬롯 계산

Cluster는 일관성 해싱 대신 키를 **해시 슬롯**에 매핑합니다. 슬롯은 16,384개고, 계산식은 단순합니다.

```
HASH_SLOT = CRC16(key) mod 16384
```

CRC16은 XMODEM(ZMODEM, CRC-16/ACORN) 변형입니다. 다항식 `0x1021`, 초기값 `0x0000`, 입력·출력 반사 없음, XOR 상수 `0x0000`이고 `"123456789"`의 출력은 `0x31C3`입니다. 16비트 중 14비트만 써서 16384로 나눈 나머지를 슬롯으로 삼습니다. `CLUSTER KEYSLOT user:1000`으로 키의 슬롯을 바로 확인할 수 있습니다. 슬롯 소유권은 마스터 노드에만 있고, 복제본은 자기 마스터의 슬롯을 대신 읽어 줄 뿐입니다.

### 2.2 Hash Tag로 같은 슬롯에 묶기

키에 `{...}` 패턴이 있으면 괄호 안의 문자열만 해시합니다. 규칙은 정확히 이렇습니다. 키에 `{`가 있고, 그 **오른쪽에 `}`가 있으며**, 첫 `{`와 첫 `}` 사이에 **한 글자 이상**이 있을 때만 그 사이의 문자열을 해시합니다. 그 외에는 키 전체를 해시합니다.

| 키 | 해시되는 부분 | 비고 |
|---|---|---|
| `user:{1000}:profile` | `1000` | `user:{1000}:account`와 같은 슬롯 |
| `{user1000}.following` | `user1000` | `{user1000}.followers`와 같은 슬롯 |
| `foo{}{bar}` | 키 전체 `foo{}{bar}` | 첫 `{`와 `}` 사이가 비어 태그가 아니다 |
| `foo{` + `{bar` + `}}zap` | `{bar` | 첫 `{`부터 첫 `}`까지를 해시한다 |

이 덕분에 `MSET {user:1000}.name Angela {user:1000}.surname White`처럼 다중 키 명령을 한 슬롯에 모을 수 있습니다. 반대로 **해시 태그를 너무 굵게 잡으면 핫 슬롯이 됩니다.** `{orders}:...`처럼 모든 주문 키를 하나의 태그로 묶으면 16,384분의 1 슬롯에 전체 트래픽이 몰려 한 마스터만 뜨겁게 달아오릅니다. 태그는 `{user:1000}`처럼 카디널리티가 충분한 값으로 잡고, 같은 슬롯에 있어야 하는 키 묶음(예: Rate Limiter의 카운터와 메타 키)에만 씁니다.

### 2.3 CROSSSLOT — 다중 키 명령이 깨지는 곳

Cluster에서 다중 키 명령과 트랜잭션, Lua 스크립트의 모든 키가 같은 슬롯에 있어야 합니다. `MGET`·`MSET`, `SUNION`·`SINTER`, `ZUNIONSTORE`, `PFMERGE`, `RENAME`·`COPY`, `EVAL`/`EVALSHA`, `MULTI`/`EXEC`가 서로 다른 슬롯의 키를 건드리면 서버는 `-CROSSSLOT Keys in request don't hash to the same slot`으로 거절합니다. Valkey 9.2의 조건부 `EXEC`(`IFEQ`/`IFNE`/`NX`/`XX`)처럼 여러 키를 다루는 새 명령도 같은 제약을 받습니다.

해결은 세 가지입니다. ① 키에 공통 Hash Tag를 붙여 한 슬롯에 모은다. ② 다중 키 명령을 키별 명령으로 나눠 클라이언트에서 조합한다. ③ Lua 스크립트를 쓴다면 스크립트가 건드리는 모든 키에 같은 태그를 붙인다. [API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/)에서 Token Bucket 카운터와 메타 키에 해시 태그를 붙이는 이유, [분산 락 실무 설계](/posts/distributed-lock-design/)에서 락 키는 단일 키라 제약이 없다는 점과 이어집니다.

### 2.4 MOVED vs ASK, 그리고 TRYAGAIN

| 리다이렉션 | 언제 오나 | 클라이언트가 해야 할 일 |
|---|---|---|
| `MOVED <slot> <host:port>` | 슬롯 소유권이 다른 노드로 영구히 넘어갔다(페일오버·리샤딩 완료) | 슬롯-노드 맵을 갱신하고 타깃으로 명령을 다시 보낸다 |
| `ASK <slot> <host:port>` | 슬롯이 이관 중이고 이 키는 이미 타깃에 있다 | 맵은 그대로 두고, 타깃에 `ASKING`을 보낸 뒤 명령을 한 번만 다시 보낸다 |
| `-TRYAGAIN` | 이관 중 다중 키 명령의 키가 소스와 타깃에 나뉘어 있거나 아직 없다 | 잠시 뒤 재시도한다(백오프) |

`ASKING`은 **바로 다음 명령 한 번**에만 효력을 냅니다. 리샤딩 중에는 키가 소스에 남아 있으면 소스가 정상 처리하고, 이미 옮겨진 키나 없는 키는 `ASK`로 타깃을 가리킵니다. 그래서 클라이언트가 `ASK`를 `MOVED`처럼 맵 갱신 신호로 오해하면 리샤딩 내내 맵이 흔들립니다. Lettuce 같은 클러스터 인식 클라이언트는 이 구분을 내부에서 처리하고, `ClusterClientOptions`의 `maxRedirects`(기본 5)만큼 리다이렉트를 따라갑니다.

### 2.5 레거시 리샤딩과 원자적 슬롯 이관

**레거시 방식(`CLUSTER SETSLOT`)**은 슬롯을 소스에 `MIGRATING`, 타깃에 `IMPORTING`으로 표시한 뒤 키를 하나씩 `MIGRATE`로 옮기고 마지막에 모든 마스터에 `NODE`를 전파합니다.

```bash
# 소스 A(7000)의 슬롯 866을 타깃 B(7001)로 옮기는 준비
redis-cli -p 7000 CLUSTER SETSLOT 866 MIGRATING <B-node-id>
redis-cli -p 7001 CLUSTER SETSLOT 866 IMPORTING <A-node-id>

# 키 목록을 받아 배치로 MIGRATE (실무에서는 redis-cli --cluster reshard 가 대신 해 준다)
redis-cli -p 7000 CLUSTER GETKEYSINSLOT 866 100
redis-cli -p 7000 MIGRATE 127.0.0.1 7001 "" 0 5000 KEYS k1 k2 k3

# 옮기기가 끝나면 모든 마스터에 소유권을 알린다
redis-cli -p 7000 CLUSTER SETSLOT 866 NODE <B-node-id>
redis-cli -p 7001 CLUSTER SETSLOT 866 NODE <B-node-id>
```

실무에서는 `redis-cli --cluster reshard 127.0.0.1:7000 --cluster-from <id> --cluster-to <id> --cluster-slots 1000 --cluster-yes`, `--cluster rebalance`, `--cluster check`를 주로 씁니다. 이 방식은 이관 중 슬롯이 소스와 타깃에 걸쳐 있어 `ASK`와 `TRYAGAIN`이 발생하고, 다중 키 명령이 잠시 실패할 수 있습니다.

**원자적 슬롯 이관**은 이 기간을 없앱니다. Redis 8.4는 타깃에서 `CLUSTER MIGRATION IMPORT <start> <end>`로 시작하고 `CLUSTER MIGRATION STATUS`·`CANCEL`로 다룹니다. Valkey 9.0은 소스에서 `CLUSTER MIGRATESLOTS SLOTSRANGE <start> <end> NODE <target-id>`를 보내고 `CLUSTER GETSLOTMIGRATIONS`로 진행을 봅니다. 내부적으로는 이관 전용 연결로 스냅샷을 보내고 그동안의 변경을 따라잡다가, 남은 차이가 임계값 아래로 내려오면 **잠깐 쓰기를 멈추고** 슬롯 소유권을 넘깁니다. Redis는 이 쓰기 정지가 `cluster-slot-migration-write-pause-timeout`(기본 10,000ms) 안에 끝나야 하고, 전환 시점은 `cluster-slot-migration-handoff-max-lag-bytes`(기본 1mb)가 정합니다. Valkey는 이관 중인 슬롯을 타깃의 `KEYS`·`SCAN`·`DBSIZE`·`FLUSHDB`에서 숨기고, 이관 도중 `FLUSHDB`/`FLUSHALL`이 실행되면 이관을 실패시킵니다.

두 방식 모두 **스냅샷을 뜰 때 `fork()`를 씁니다.** Valkey 9.2에서 forkless를 켜 두어도 슬롯을 받는 중인 타깃 노드는 이관이 끝날 때까지 `fork()`로 폴백합니다(`forkless_fallbacks_slot_import`).

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant A as 소스 노드 A
  participant B as 타깃 노드 B
  C->>A: GET user:{1000}:profile
  A-->>C: ASK 866 10.0.0.12:6379
  C->>B: ASKING
  C->>B: GET user:{1000}:profile
  B-->>C: 값 반환
  A->>A: 나머지 키 MIGRATE 완료
  A-->>C: 이후 요청에 MOVED 866 10.0.0.12:6379
```

### 2.6 리샤딩 운영 절차와 주의점

- **큰 키를 먼저 쪼갭니다.** `MIGRATE`는 키 하나를 직렬화해 옮기므로 수십 MB 해시나 리스트가 있으면 소스 이벤트 루프가 멈추고, 원자적 이관에서는 쓰기 정지 시간이 길어집니다.
- **트래픽이 낮을 때, 슬롯을 나눠서** 옮깁니다. `redis-cli --cluster reshard`에는 `--cluster-pipeline`(기본 10)이 있어 한 번에 이동할 키 수를 조절합니다.
- **이관 중 메모리**를 봅니다. 타깃의 복제 버퍼와 소스의 클러스터 링크 송신 버퍼가 커질 수 있습니다. `cluster-link-sendbuf-limit`은 기본 `0`(무제한)이라 필요하면 상한을 둡니다.
- **진행과 상태 확인**은 `CLUSTER INFO`(`cluster_state:ok`, `cluster_slots_assigned:16384`, `cluster_size`), `CLUSTER SHARDS`, `CLUSTER NODES`, `redis-cli --cluster check`로 합니다. 슬롯별 부하는 `CLUSTER SLOT-STATS ORDERBY CPU DESC LIMIT 10`처럼 봅니다. 기본으로는 `key-count`만 기록되고, Redis 8.6에서 `cluster-slot-stats-enabled "cpu net"`(또는 `mem`, `mem`은 기동 시에만)을 켜야 CPU·네트워크·메모리 통계가 쌓입니다.

## 3. 쓰기 안전성과 Split-Brain

### 3.1 비동기 복제가 남기는 쓰기 유실 창

Redis Cluster는 강한 일관성을 보장하지 않습니다. 공식 문서 표현 그대로 "특정 조건에서 클라이언트에 확인해 준 쓰기가 유실될 수 있습니다." 마스터가 클라이언트에 `OK`를 돌려준 뒤에야 복제본으로 전파하므로, 마스터가 전파 전에 죽고 복제본이 승격되면 이미 확인한 쓰기가 사라집니다. 마스터가 장애로 완전히 사라진 경우보다, **파티션 중인 마스터에 붙은 클라이언트가 그 마스터에 쓴 쓰기**가 더 큰 창을 가집니다. 과반 쪽에서 복제본이 승격되면, 파티션 기간 동안 소수 쪽 마스터가 받은 쓰기는 모두 잃습니다. 그래서 소수 쪽 마스터는 `cluster-node-timeout`이 지나면 아예 쓰기를 거부합니다.

### 3.2 과반 파티션과 소수 파티션

노드가 `cluster-node-timeout` 동안 마스터 과반과 통신하지 못하면 장애 상태로 들어가고, 복제본은 같은 시간 동안 자기 마스터가 응답하지 않으면(Fail) 투표를 요청해 마스터 과반의 동의를 얻어 승격합니다. 승격은 타임아웃 뒤 보통 1~2초 안에 끝납니다. 이 구조에서 기억할 두 가지는 이렇습니다.

- **과반 쪽도 공짜는 아닙니다.** 승격 전 창에서 확인한 쓰기는 유실될 수 있고, 승격이 끝나기 전까지 그 슬롯은 응답하지 않습니다.
- **돌아온 옛 마스터는 데이터를 버립니다.** "마지막 페일오버가 이긴다"는 원칙이라, 옛 마스터가 다시 붙으면 새 마스터의 복제본이 되어 전체 동기화를 받고 자기 데이터를 지웁니다. 복구 전에 구버전 라우팅 맵으로 옛 마스터에 쓰던 클라이언트가 있었다면 그 쓰기도 사라집니다.

### 3.3 클러스터 타임아웃과 안전 설정

| 설정 | 기본값 | 의미와 주의점 |
|---|---|---|
| `cluster-node-timeout` | `15000` ms | 이 시간 동안 응답 없으면 장애로 본다. 너무 짧으면 GC 일시 정지·네트워크 지터에도 페일오버가 난다. 애플리케이션의 p99.9 지연과 GC 최대 정지 시간 위로 잡는다 |
| `cluster-replica-validity-factor` | `10` | 복제본이 `node-timeout × factor + repl-ping-replica-period`(기본 10초)보다 오래 끊겨 있었으면 페일오버를 시도하지 않는다. `0`은 항상 시도 |
| `cluster-migration-barrier` | `1` | 복제본이 하나도 없는 마스터로 여분 복제본이 이주할 때, 원래 마스터에 남아야 하는 최소 복제본 수 |
| `cluster-allow-replica-migration` | `yes` | 여분 복제본의 자동 이주 허용 |
| `cluster-require-full-coverage` | `yes` | 슬롯 일부가 서비스 불가면 클러스터 전체가 요청을 거부한다. 아래 3.4 참고 |
| `cluster-allow-reads-when-down` | `no` | 장애 상태(`cluster_state:fail`)의 노드가 읽기라도 서비스할지. 켜면 일관되지 않은 데이터를 읽을 수 있다 |
| `cluster-replica-no-failover` | `no` | `yes`면 복제본이 자동 페일오버에 참여하지 않는다. Valkey 9.2는 `if-empty`(한 번도 동기화하지 않은 복제본은 거부)도 지원 |
| `min-replicas-to-write`·`min-replicas-max-lag` | `0`·`10`초 | 온라인 복제본이 N개 미만이거나 지연이 M초를 넘으면 마스터가 쓰기를 거부한다. `0`이면 비활성 |
| `repl-backlog-size` | `1mb` | 복제본이 잠시 끊겨도 증분 재동기화가 가능한 버퍼. 4.4에서 산정 |
| `cluster-bus-port-protected-mode` | `no` | Redis 8.6.7+. `yes`면 `tls-cluster`로 버스가 인증되지 않은 노드는 기동하지 않는다 |

### 3.4 cluster-require-full-coverage와 가용성

기본값 `yes`에서 Cluster는 **모든 16,384 슬롯을 서비스할 수 있어야** 정상(`cluster_state:ok`)으로 동작합니다. 마스터 하나가 죽었는데 복제본이 없거나 유효성 조건을 못 채워 페일오버가 안 되면, 남은 슬롯이 커버되지 않아 클러스터 전체가 `CLUSTERDOWN`으로 요청을 거부합니다. 데이터는 멀쩡한데 전체 장애가 되는 셈입니다. `no`로 바꾸면 커버되는 슬롯만 정상 서비스하고 나머지는 `CLUSTERDOWN Hash slot not served`로 거절합니다. 가용성은 올라가지만 `SCAN`·`KEYS`가 일부 노드만 보게 되고, 빠진 슬롯의 키를 쓰는 명령은 실패합니다. 마스터가 1~2대뿐이라 자동 페일오버 자체가 불가능한 구성이 아니라면 기본값 `yes`를 유지하는 편이 일관됩니다.

### 3.5 min-replicas-to-write와 WAIT·WAITAOF의 한계

`min-replicas-to-write 1`, `min-replicas-max-lag 10`처럼 두면 마스터가 최소 한 대의 복제본이 10초 이내 지연으로 붙어 있을 때만 쓰기를 받습니다. 하지만 문서가 분명히 말하듯 이 설정은 **쓰기 유실 창을 줄이는 장치이지 강한 일관성 보장이 아닙니다.** 복제본이 실제로 저장을 받았다는 뜻이 아니기 때문입니다.

명령 단위로 동기화를 기다리려면 `WAIT numreplicas timeout`(복제본 N대가 받을 때까지 대기)이나 `WAITAOF numlocal numreplicas timeout`(로컬 AOF와 복제본 AOF의 fsync 대기, Redis 7.0+)를 씁니다. 둘 다 그 명령의 대기일 뿐, 복잡한 장애에서 과반 투표로 데이터가 더 뒤처진 복제본이 승격되는 가능성 자체는 남습니다. 정합성이 돈·재고처럼 되돌릴 수 없는 것이라면 Redis에 기대지 말고 [분산 락 실무 설계](/posts/distributed-lock-design/)의 Fencing Token처럼 저장소의 조건부 UPDATE·유니크 제약으로 최종 판정을 두어야 합니다. Redis는 그 앞의 캐시·속도 계층으로 둡니다.

### 3.6 페일오버·Split-Brain·빈 데이터셋 재시작

- **수동 페일오버**는 복제본에서 `CLUSTER FAILOVER`로 합니다. 기본 모드는 마스터와 협조해 복제본이 따라잡을 때까지 기다렸다가 쓰기를 잠시 멈추고 승격하므로 데이터 손실이 없습니다. `FORCE`는 마스터에 닿지 않을 때, `TAKEOVER`는 다른 노드와 합의 없이 승격하므로 더 뒤처진 복제본이 마스터가 될 수 있어 최후의 수단입니다.
- **Split-Brain**은 마스터 과반과 통신이 끊긴 쪽 노드가 `cluster-node-timeout`까지 쓰기를 받다가 거부하는 형태로 드러납니다. 이 시간은 짧게 가져가되, 애플리케이션 지연·GC로 인한 오탐 페일오버가 나지 않게 타임아웃을 실제 지연 분포에 맞춥니다.
- **빈 데이터셋으로 재시작**한 노드가 가장 위험합니다. Kubernetes에서 `emptyDir`이나 볼륨 클레임을 잃은 채 마스터가 다시 올라오면, 노드 ID와 슬롯 소유권은 그대로인데 데이터가 비어 있습니다. 이 노드를 복제본들이 전체 동기화로 따라가면서 슬롯의 데이터가 사라집니다. `appendonly yes`와 영구 볼륨을 쓰고, 데이터가 빈 마스터가 클러스터에 합류하기 전에 막아야 합니다. Valkey 9.2의 `cluster-replica-no-failover if-empty`는 한 번도 동기화하지 않은 복제본의 페일오버를 막아 이 사고를 줄입니다. 컨테이너 메모리 한도와 OOMKilled는 [쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/)에서 이어집니다.
- **클러스터 버스 보안**: 버스는 `tls-cluster yes`가 아니면 인증이 없습니다. 버스 포트에 닿을 수 있는 호스트는 클러스터에 합류를 시도할 수 있으니, 버스 포트는 노드 간 사설망으로만 열고, Redis 8.6.7+라면 `cluster-bus-port-protected-mode yes`를 검토합니다. Valkey 9.2는 인바운드 버스 패킷을 16MB로 제한합니다.

```mermaid
flowchart TB
  P["네트워크 파티션 발생"] --> M{"마스터 과반과<br/>통신 가능?"}
  M -->|"예 · 과반"| W["정상 서비스 유지<br/>node-timeout 뒤 복제본 승격"]
  M -->|"아니오 · 소수"| R["node-timeout 경과 후<br/>쓰기 거부"]
  W --> F["승격 전 창의 쓰기 유실 가능<br/>옛 마스터는 복귀 시<br/>전체 동기화"]
```

## 4. CoW 메모리, Linux 튜닝, Valkey 9.2 Forkless, Hot Key

### 4.1 fork와 Copy-on-Write

RDB 저장(`BGSAVE`), AOF 재작성, 마스터에서 복제본으로의 디스크리스 전체 동기화는 `fork()`로 자식을 만듭니다. 자식은 부모의 페이지 테이블을 복사해 같은 물리 메모리를 공유하고, 부모가 그동안 쓰기를 받아 페이지를 바꾸면 그 페이지만 따로 복사됩니다(Copy-on-Write). 문제는 저장이 길어지고 쓰기가 데이터 전체에 퍼질수록 CoW가 커진다는 점입니다. 극단적으로는 데이터가 두 배(최대 2×)까지 늘어납니다.

`maxmemory`는 Redis가 관리하는 데이터 메모리이고, fork 자식의 CoW 메모리는 그 계산 밖입니다. 컨테이너 메모리 한도를 `maxmemory`와 같게 잡아 두면, BGSAVE가 도는 순간 RSS가 한도를 넘어 커널에 OOMKilled로 죽습니다. `maxmemory`를 낮추고 `maxmemory-policy`를 정하는 문제는 [Redis 캐시 실무 설계](/posts/redis-cache-design/)에서 다뤘으니, 여기서는 **한도 = 데이터 + CoW 피크 + 버퍼·단편화 여유**로 잡는 것이 핵심입니다. 측정 없이 안전하게 가려면 메모리 한도를 데이터의 2배 이상으로 잡거나, `maxmemory`를 한도의 절반 이하로 두고 4.3의 CoW 지표를 감시합니다.

### 4.2 Linux 커널 설정 — overcommit_memory와 THP

| 설정 | 권장 값 | 이유 |
|---|---|---|
| `vm.overcommit_memory` | `1` | 기본값 `0`(휴리스틱)에서는 CoW로 필요해질 가상 메모리를 미리 잡지 못해 `fork: Cannot allocate memory`로 실패할 수 있다. 예를 들어 3GB 데이터셋에 여유 RAM이 2GB뿐인데 BGSAVE가 시작되면 fork가 거부된다. Redis는 `overcommit_memory`가 0이면 로그에 경고를 찍는다 |
| Transparent Huge Pages | `never` | THP가 켜지면 CoW가 4KB가 아닌 2MB 단위로 일어나 메모리가 훨씬 빨리 불어나고 지연 스파이크가 생긴다. 부팅 스크립트에서 `/sys/kernel/mm/transparent_hugepage/enabled`를 `never`로 고정한다(최소한 `madvise`). Redis·Valkey는 기본 `disable-thp yes`로 프로세스 단위 비활성을 시도하지만, 호스트 전역 설정이 더 확실하다 |
| swap | 끄거나 `vm.swappiness`를 `1` 수준으로 | 페이징은 지연을 예측할 수 없게 만든다. `overcommit_memory=1`이면 swap 없이도 fork가 실패하지 않는다 |
| `ulimit -n`·`net.core.somaxconn` | `maxclients`+여유, 511 이상 | 기본 파일 디스크립터 1,024에 부딪히면 연결이 거절되고, `somaxconn`이 작으면 연결 큐가 넘친다 |

### 4.3 CoW 관측 — INFO persistence

CoW는 예측이 어려우니 지표로 봅니다. `INFO persistence`와 `INFO stats`에서 확인할 필드는 이렇습니다.

| 필드 | 의미 |
|---|---|
| `rdb_last_cow_size` | 마지막 RDB 저장이 쓴 CoW 바이트 |
| `aof_last_cow_size` | 마지막 AOF 재작성이 쓴 CoW 바이트 |
| `current_cow_size`·`current_cow_peak` | 진행 중인 저장의 현재 CoW와 최대 CoW |
| `current_cow_size_age`·`current_fork_perc` | 현재 CoW 측정 경과 초와 진행률 |
| `latest_fork_usec` (`INFO stats`) | 마지막 fork에 걸린 시간(마이크로초) |
| `rdb_last_bgsave_status`·`aof_last_bgrewrite_status` | `ok`/`err`. `stop-writes-on-bgsave-error yes`(기본)면 RDB 저장 실패 시 쓰기까지 거부된다 |

`current_cow_peak`가 노드 여유 메모리에 가까워지면 알림을 띄우고, `rdb_last_bgsave_status:err`는 바로 에스컬레이션합니다. 알림은 [SLO와 알림 실무 설계](/posts/slo-alerting-burn-rate-alertmanager-design/)의 버짓 알림과 함께 두면 좋습니다.

### 4.4 maxmemory·리플리케이션 백로그·출력 버퍼 산정

- **메모리 한도**: `한도 ≥ maxmemory + CoW 피크 + 복제 백로그 + 클라이언트 출력 버퍼 + 단편화(1.2~1.5)`. 컨테이너를 쓴다면 이 합이 cgroup 한도 안에 들어와야 합니다. `maxmemory` 초과 시 동작(`noeviction` 기본, 캐시는 `allkeys-lru` 등)은 용도별로 정합니다.
- **리플리케이션 백로그**: `repl-backlog-size` 기본은 `1mb`로 작습니다. **초당 쓰기 바이트 × 예상 최대 단절 시간 × 여유 2배**로 잡습니다. 예를 들어 10MB/s로 쓰고, 복제본이 60초까지 끊길 수 있다고 보면 600MB, 여유를 둬 1GB입니다. 백로그가 부족하면 끊긴 복제본은 전체 동기화로 돌아가고, 그때 다시 `fork()`와 CoW가 발생합니다. 복제본이 하나도 없으면 `repl-backlog-ttl`(기본 3600초) 뒤 백로그를 해제합니다.
- **복제본 출력 버퍼**: `client-output-buffer-limit replica 256mb 64mb 60`이 기본입니다. 64MB를 60초 넘게 넘기면 소프트 한도, 256MB를 넘기면 즉시 연결을 끊습니다. 끊기면 다시 전체 동기화라 느린 복제본이 있을 때 전체 동기화가 무한 반복될 수 있습니다. 일반 클라이언트는 `normal 0 0 0`으로 무제한이라, 큰 `HGETALL` 결과를 받는 클라이언트가 버퍼를 키우면 `maxmemory-clients`(기본 0, 예: `5%`나 `1g`)로 축출을 걸어야 합니다.
- **디스크리스 복제**: 기본 `repl-diskless-sync yes`이고 `repl-diskless-load`는 기본 `disabled`입니다. Redis 8.6은 디스크리스 복제에서 RDB 압축을 끄고(`#14575`), `repl-diskless-load flushdb`로 적재 전 데이터셋을 항상 비우는 옵션을 추가했습니다. `swapdb` 모드는 적재 중 연결된 클라이언트가 예전 데이터를 계속 보는 동안 메모리가 양쪽에 존재할 수 있어 메모리 여유가 더 필요합니다.

### 4.5 Valkey 9.2 forkless save·full sync

Valkey 9.2는 `fork()` 없이 프로세스 안(백그라운드 스레드)에서 스냅샷을 떠 RDB 저장과 복제본 전체 동기화를 수행합니다. CoW로 메모리가 최대 두 배 늘어나는 대신, **쓰기가 잠깐 기다리고 지연이 조금 올라가는** 트레이드오프를 택했습니다. 기본은 꺼져 있습니다.

- `forkless-infrastructure-enabled yes` — 기동 시에만 설정 가능. 키마다 4바이트 메타데이터를 더 쓴다.
- `forkless-policy prefer-forkless` — `require-fork`(기본)에서 런타임에 바꿀 수 있고, 인프라 플래그가 켜져 있어야 한다.
- **폴백 조건**: forkless를 지원하지 않는 모듈이 하나라도 로드돼 있으면(`forkless_fallbacks_module`), 노드가 원자적 슬롯 이관으로 슬롯을 받는 중이면(`forkless_fallbacks_slot_import`), 복제본이 9.2 미만이거나 `repl-diskless-load swapdb`를 쓰는 디스크리스 동기화·모듈 미지원 복제본이면(`forkless_fallbacks_missing_inband_repl`), `repl-compression`이 켜져 있으면(`forkless_fallbacks_compression`), 함수만 담은 RDB 요청이면(`forkless_fallbacks_exclude_data`) `fork()`로 돌아갑니다.
- **취소**: `FLUSHDB`는 forkless 저장을 취소합니다(디스크리스 동기화 중에는 비운 DB가 키의 절반을 넘을 때만). 슬롯 이관 수신 시작도 forkless 전체 동기화를 취소합니다.
- **클라이언트 영향**: 쓰기가 잠깐 기다릴 수 있고, 키가 클수록 확률과 대기가 커집니다. 512바이트 이하 문자열은 보통 영향이 없고, 읽기는 내부적으로 데이터를 바꾸는 `PFCOUNT` 같은 명령을 빼면 기다리지 않습니다. 그래서 **큰 키를 자주 쓰는 워크로드가 가장 불리**하며, 큰 컬렉션을 쪼개는 것이 forkless의 전제 조건에 가깝습니다.
- **여전히 fork를 쓰는 것**: AOF 재작성과 원자적 슬롯 이관.
- **관측**: `INFO persistence`의 `rdb_current_bgsave_type`(`fork`/`forkless`/`none`), `rdb_last_bgsave_type`, `forkless_estimated_seconds_remaining`(-1이면 진행 없음), `INFO debug`의 `forkless_fallbacks_*` 카운터. 서버 로그에 매 저장·전체 동기화 방식과 폴백 사유가 남습니다.

```mermaid
flowchart TB
  S["BGSAVE · AOF 재작성<br/>전체 동기화"] --> D{"forkless 사용 가능?<br/>Valkey 9.2 prefer-forkless"}
  D -->|"예"| FL["프로세스 내 스냅샷<br/>쓰기 잠깐 대기 · CoW 없음"]
  D -->|"아니오 · 폴백"| FK["fork() + CoW<br/>메모리 최대 2배"]
  FK --> M{"여유 RAM과<br/>overcommit_memory=1?"}
  M -->|"부족"| E["fork 실패 · 저장 실패<br/>stop-writes-on-bgsave-error"]
  M -->|"충분"| O["current_cow_peak 감시"]
  FL --> O
```

### 4.6 Hot Key·Big Key 탐지와 완화

**탐지 도구**

- `redis-cli --hotkeys`: LFU 정책(`allkeys-lfu`·`volatile-lfu`)에서만 동작하고, 아니면 오류를 냅니다. `redis-cli --bigkeys`는 `SCAN`으로 타입별 최대 키를, `--memkeys`는 키별 메모리를 보여줍니다.
- `MEMORY USAGE <key> SAMPLES 5`, `OBJECT ENCODING <key>`, `SLOWLOG GET`, `LATENCY LATEST`로 개별 키와 지연을 봅니다.
- Redis 8.6의 `HOTKEYS`: `HOTKEYS START METRICS 2 CPU NET COUNT 10 DURATION 60 SAMPLE 10`으로 추적을 시작하고 `HOTKEYS GET`으로 결과를, `HOTKEYS STOP`·`HOTKEYS RESET`으로 세션을 정리합니다(동시에 한 세션만). Valkey 9.2는 `hotkeys-top-k`를 켜면 `HOTKEYS GET`/`HOTKEYS RESET`으로 조회합니다.
- 슬롯 단위로는 `CLUSTER SLOT-STATS ORDERBY CPU DESC LIMIT 10`(Redis 8.6에서 `cluster-slot-stats-enabled "cpu net"`을 켜면 CPU·네트워크 포함).

**완화**

- **핫 키 분산**: 카운터를 `hot:{0}`~`hot:{9}`처럼 여러 슬롯으로 나눠 합산합니다. 하나의 해시 태그로 묶으면 분산이 사라지므로 주의합니다.
- **로컬 L1 캐시**: 읽기 편중 키는 [Redis 캐시 실무 설계](/posts/redis-cache-design/)의 Caffeine L1 + Pub/Sub 무효화처럼 애플리케이션 메모리에서 흡수합니다.
- **복제본 읽기 분산**: 5.5의 `ReadFrom.REPLICA_PREFERRED`로 읽기를 복제본에 넘깁니다. 최신성이 중요하면 `MASTER`로 둡니다.
- **큰 키는 쪼개고, 통째로 읽지 않습니다**: `HGETALL`·`SMEMBERS`·`LRANGE 0 -1` 대신 `HSCAN`·범위 읽기를 쓰고, 삭제는 `UNLINK`(비동기 해제)와 `lazyfree-lazy-user-del yes`로 합니다. 해시 필드 단위 만료(`HEXPIRE`, 7.4+)를 쓰면 거대한 해시 하나가 통째로 만료되는 순간을 피할 수 있습니다.
- **출력 버퍼 보호**: 큰 결과를 받는 클라이언트는 `maxmemory-clients`로 상한을 둡니다.

## 5. Spring Boot 4.2 · Lettuce 7.8 실무 설정

### 5.1 버전 기준

2026년 12월 기준 최신은 Spring Boot `4.2.1`(2026-12-18), Spring Data Redis `4.2.1`(2026-12-18)이며, 기본 클라이언트인 Lettuce는 `7.8.0.RELEASE`, Jedis는 `8.0.2`입니다(Spring Boot `4.2.0`은 2026-11-20, Spring Framework 7.1·Spring Data 2026.1.0 기반). `4.2.1`은 Cluster에서 `RENAME`으로 슬롯을 넘길 때 TTL이 사라지던 문제(`#3476`·`#3481`·`#3483`)와 `MIGRATE` 옵션이 무시되던 `#3467`을 고쳤으니 이 버전 이상을 씁니다. `4.2.0`의 변경 하나도 기억할 만합니다. 예전에는 `spring.data.redis.database`가 `spring.data.redis.masterreplica.nodes`를 쓸 때 조용히 무시되고 DB 0만 썼는데, 이제 설정한 DB가 적용됩니다. Cluster는 여전히 DB 0만 지원합니다.

### 5.2 application.yml 예시

```yaml
spring:
  data:
    redis:
      cluster:
        nodes: redis-0.redis:6379,redis-1.redis:6379,redis-2.redis:6379
      timeout: 2s
      connect-timeout: 2s
      client-name: order-api
      lettuce:
        read-from: replica-preferred
        shutdown-timeout: 200ms
        cluster:
          refresh:
            period: 30s
            dynamic-refresh-sources: true
        pool:
          enabled: true
          max-active: 16
          max-idle: 16
          min-idle: 4
```

`pool`은 commons-pool2가 클래스패스에 있을 때만 동작하고, 켜지 않으면 Lettuce가 연결 하나를 공유(멀티플렉싱)합니다. 기본 풀 값은 `max-active 8`·`max-idle 8`·`max-wait -1`입니다. Lettuce 자체는 스레드 안전하게 연결을 공유하므로, 블로킹 명령(`BLPOP` 등)이나 Pub/Sub 연결이 섞일 때만 풀을 따로 두는 편이 낫습니다. `timeout`은 명령 타임아웃이고 `connect-timeout`은 TCP 연결 타임아웃입니다. 계층별 타임아웃 예산은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)와 맞춥니다.

### 5.3 토폴로지 리프레시 — Lettuce 7에서 바뀐 기본값

Cluster 클라이언트는 슬롯 맵이 낡으면 `MOVED`를 맞고, 맵을 갱신할 때까지 매 요청이 리다이렉트를 탑니다. Lettuce의 `ClusterTopologyRefreshOptions`는 두 종류의 갱신을 가집니다.

- **주기 갱신(periodic)**: 기본 비활성(`DEFAULT_PERIODIC_REFRESH_ENABLED = false`). 켜면 기본 주기는 60초이고,也是 `spring.data.redis.lettuce.cluster.refresh.period`로 정합니다.
- **적응형 갱신(adaptive)**: `MOVED_REDIRECT`·`ASK_REDIRECT`·`PERSISTENT_RECONNECTS`·`UNCOVERED_SLOT` 네 트리거에 반응합니다. **Lettuce 7.0부터 모든 트리거가 기본으로 켜져 있고**, 속도 제한 창(`adaptiveRefreshTriggersTimeout`)의 기본값은 5초입니다. Lettuce 6.x 시절 문서에 있던 "기본 비활성"과 `enableAllAdaptiveRefreshTriggers()`는 이제 해당하지 않습니다(이 메서드는 7.0에서 deprecated, 호출해도 효과 없음).

Spring Boot 4.2.1의 자동 설정이 노출하는 것은 `spring.data.redis.lettuce.cluster.refresh.period`와 `dynamic-refresh-sources`(기본 `true`) 둘뿐입니다. 예전 Boot 문서나 예제에 있던 `...cluster.refresh.adaptive` 속성은 4.2.1의 `DataRedisProperties`에 없습니다. 속도 제한 창이나 트리거를 바꾸려면 `LettuceClientOptionsBuilderCustomizer`로 `ClusterTopologyRefreshOptions`를 직접 설정합니다. `ClusterClientOptions`의 기본값은 `maxRedirects 5`, `validateClusterNodeMembership false`, `dynamicRefreshSources true`입니다.

```java
@Configuration
class RedisClusterClientConfig {

  @Bean
  LettuceClientOptionsBuilderCustomizer clusterClientOptions() {
    return builder -> {
      if (builder instanceof ClusterClientOptions.Builder cluster) {
        cluster.topologyRefreshOptions(ClusterTopologyRefreshOptions.builder()
                .enablePeriodicRefresh(Duration.ofSeconds(30))
                .adaptiveRefreshTriggersTimeout(Duration.ofSeconds(15))
                .dynamicRefreshSources(true)
                .build())
            .maxRedirects(5);
      }
      builder.socketOptions(SocketOptions.builder()
              .connectTimeout(Duration.ofSeconds(2))
              .keepAlive(KeepAliveOptions.builder()
                  .enable()
                  .idle(Duration.ofSeconds(30))
                  .interval(Duration.ofSeconds(10))
                  .count(3)
                  .build())
              .tcpUserTimeout(TcpUserTimeoutOptions.builder()
                  .enable()
                  .tcpUserTimeout(Duration.ofSeconds(30))
                  .build())
              .build())
          .timeoutOptions(TimeoutOptions.enabled(Duration.ofSeconds(5)));
    };
  }
}
```

### 5.4 SocketOptions와 타임아웃 — Boot 자동 설정을 덮어쓰는 함정

Lettuce `SocketOptions`의 기본값은 `connectTimeout 10초`, TCP keepalive 켜짐(idle 13초·interval 13초·count 3), `tcpUserTimeout` 꺼짐(기본 지속 시간은 idle + interval × count = 52초), `tcpNoDelay true`입니다. `tcpUserTimeout`은 상대가 죽어 ACK를 안 보낼 때 커널이 연결을 끊기까지의 시간입니다. NAT·로드밸런서 뒤에서 keepalive만으로는 유휴 연결이 먼저 끊기는 경우가 있어 함께 켜 둡니다.

함정은 Boot의 `connect-timeout` 처리입니다. Boot는 `spring.data.redis.connect-timeout`이 있으면 `SocketOptions.builder().connectTimeout(...).build()`로 **SocketOptions를 통째로 교체**합니다. 그래서 `connect-timeout` 속성만 쓰면 keepalive 기본값(true)과 `tcpUserTimeout` 꺼짐이 그대로 남고, 반대로 커스터마이저에서 `SocketOptions`를 다시 만들면 `connectTimeout`을 꼭 포함해야 합니다. 커스터마이저는 Boot가 자기 설정을 마친 뒤 실행되므로 마지막에 설정한 값이 이깁니다. 명령 타임아웃은 `spring.data.redis.timeout`이 `commandTimeout`으로 들어가고(지정하지 않으면 Lettuce 기본 60초), Boot는 항상 `TimeoutOptions.enabled()`를 켭니다. `shutdown-timeout` 기본값은 100ms입니다.

| 계층 | Boot/Lettuce 설정 | 기본값 | 실무 권장 |
|---|---|---|---|
| TCP 연결 | `spring.data.redis.connect-timeout` | 10초 | 1~3초, 로드밸런서·노드 장애 시 빨리 다른 경로로 |
| TCP keepalive | `SocketOptions.keepAlive` | 켜짐(13s/13s/3) | 유지. LB idle timeout보다 짧게 |
| TCP user timeout | `SocketOptions.tcpUserTimeout` | 꺼짐 | 켜고 20~30초. 죽은 연결을 커널이 정리 |
| 명령 타임아웃 | `spring.data.redis.timeout` | Lettuce 60초 | 1~2초. 상위 HTTP 타임아웃보다 짧게 |
| 토폴로지 갱신 | `lettuce.cluster.refresh.period` | 비활성 | 30초 주기 + adaptive 기본값 유지 |
| 종료 대기 | `lettuce.shutdown-timeout` | 100ms | 100~500ms |

### 5.5 ReadFrom.REPLICA_PREFERRED와 신선도

`spring.data.redis.lettuce.read-from: replica-preferred`로 두면 읽기를 복제본에서 먼저 처리하고, 복제본이 없으면 마스터로 올라옵니다(Boot가 값을 `REPLICA_PREFERRED`로 정규화합니다). `replica`는 복제본만, `any-replica`는 아무 복제본만, `master-preferred`는 마스터를 먼저 보고 마스터가 없을 때만 복제본으로, `nearest`는 토폴로지 탐색 때 측정한 지연이 가장 낮은 노드를 씁니다. 쓰기 명령은 설정과 무관하게 마스터로 갑니다.

대가는 신선도입니다. Lettuce는 복제본의 복제 지연을 검사하지 않으므로, 마스터에 쓴 직후 복제본에서 읽으면 옛 값을 볼 수 있습니다. 읽기 후 바로 쓰기로 이어지는 흐름, 락·카운터처럼 최신 값이 필요한 흐름, `@Transactional` 안의 읽기는 `MASTER`로 두거나 복제본 읽기를 쓰지 않도록 분리합니다. 노드가 여러 AZ에 흩어져 있고 읽기 비중이 높을 때 읽기 지연과 마스터 부하를 줄이는 용도로 쓰는 것이 맞습니다.

### 5.6 연결 워밍업과 준비 상태 확인

Lettuce의 ClusterClient는 첫 명령이 올 때까지 토폴로지를 다 불러오지 않습니다. 배포 직후 첫 트래픽이 토폴로지 탐색과 연결 수립을 떠안으면 p99가 튑니다. 애플리케이션 기동 직후 `RedisClusterConnection`으로 노드 목록을 불러 토폴로지를 채우고 각 마스터에 `PING`을 보내 두면 좋습니다.

```java
@Component
class RedisClusterWarmup implements ApplicationRunner {

  private final RedisConnectionFactory connectionFactory;

  RedisClusterWarmup(RedisConnectionFactory connectionFactory) {
    this.connectionFactory = connectionFactory;
  }

  @Override
  public void run(ApplicationArguments args) {
    RedisClusterConnection cluster = connectionFactory.getClusterConnection();
    try (cluster) {
      for (RedisClusterNode node : cluster.clusterGetNodes()) {
        if (node.isMaster()) {
          cluster.ping(node);
        }
      }
    }
  }
}
```

준비 상태(readiness)는 Actuator의 `RedisHealthIndicator`가 노드에 `INFO`를 보내 확인합니다. `cluster_state:fail`이나 과반 상실이면 헬스가 내려가고, Kubernetes가 트래픽을 빼 주기를 기대할 수 있습니다. 다만 전체 노드가 아니라 자기가 붙은 노드 하나만 보므로, 클러스터 상태는 `CLUSTER INFO` 지표와 함께 봅니다.

### 5.7 자주 만나는 클라이언트 함정

- **`CROSSSLOT`**: Spring Data Redis의 다중 키 연산, `@Cacheable`의 여러 키, `RedisTemplate.execute`의 파이프라인이 슬롯을 넘으면 실패합니다. 태그를 맞추거나 연산을 키별로 나눕니다.
- **`RENAME`·`COPY`의 슬롯 이동**: 4.2.1에서 슬롯이 다른 `RENAME`의 TTL 보존이 고쳐졌습니다. 구버전이라면 슬롯이 다른 이름 변경을 피합니다.
- **`READONLY`로 시작하는 문제**: Cluster 복제본에 쓴다? 쓰기는 자동으로 마스터로 가지만, `RedisClusterConnection`으로 노드를 직접 지정해 호출하면 라우팅을 직접 다뤄야 합니다.
- **`database` 설정**: Cluster에서 `spring.data.redis.database`를 0이 아닌 값으로 두면 안 됩니다(`SELECT` 불가).
- **토폴로지 갱신 폭주**: 적응형 갱신은 트리거마다 새로 토폴로지를 받아오므로, `adaptiveRefreshTriggersTimeout`을 너무 낮추면 클러스터가 흔들릴 때 모든 클라이언트가 동시에 `CLUSTER SHARDS`를 때립니다.

## 6. 운영 장애 대응과 체크리스트

### 6.1 자주 만나는 장애와 대응

| 증상 | 흔한 원인 | 대응 |
|---|---|---|
| `CROSSSLOT` 오류 | 다중 키·Lua·트랜잭션 키가 다른 슬롯 | Hash Tag 적용, 명령 분리, 슬롯 확인(`CLUSTER KEYSLOT`) |
| `MOVED`가 계속 온다 | 토폴로지 맵이 낡음, 적응형·주기 갱신 비활성 | `spring.data.redis.lettuce.cluster.refresh.period` 설정, 커스터마이저 확인 |
| 리샤딩 중 `TRYAGAIN` | 다중 키 명령이 이관 중 슬롯에 걸침 | 짧은 백오프 재시도, 원자적 이관(`CLUSTER MIGRATION`·`CLUSTER MIGRATESLOTS`) 검토 |
| `CLUSTERDOWN` | 슬롯 미할당, 마스터 과반 상실, `cluster_state:fail` | `CLUSTER INFO`·`CLUSTER NODES` 확인, 복제본 승격 여부, `cluster-require-full-coverage` 검토 |
| BGSAVE 뒤 서버가 OOMKilled | CoW를 메모리 한도에서 빼고 산정 | 한도 ≥ 데이터 + CoW 피크, `variable overcommit_memory=1`, THP `never` |
| `fork: Cannot allocate memory` | `overcommit_memory=0`, 여유 메모리 부족 | `vm.overcommit_memory=1`, `maxmemory` 하향 |
| 복제본이 계속 끊겼다 전체 동기화 | `client-output-buffer-limit` 초과, 백로그 부족, 큰 키 | 버퍼·`repl-backlog-size` 상향, 큰 키 분할 |
| 재시작한 노드가 빈 데이터로 마스터 복귀 | 영구 볼륨·AOF 미설정, 장애 복구 절차 미비 | PV·`appendonly yes`, 빈 노드 격리 후 복구, `cluster-replica-no-failover if-empty` |

### 6.2 실무 체크리스트 12항목

- [ ] 데이터 크기와 쓰기 처리량이 단일 노드에 들어가는지 계산했고, Sentinel과 Cluster 중 무엇을 왜 고르는지 문서화했다.
- [ ] Sentinel을 쓴다면 12월 보안 패치(Sentinel hello 설정 주입)를 최우선으로 적용했다.
- [ ] 마스터 3대 이상(운영은 3+3), 양쪽 포트(데이터·버스)를 노드 간에 열고 NAT 환경이 아님을 확인했다.
- [ ] 클러스터 버스는 사설망으로 격리하고, `tls-cluster` 또는 `cluster-bus-port-protected-mode yes`(Redis 8.6.7+)를 검토했다.
- [ ] 다중 키·Lua 키의 Hash Tag를 정했고, 태그가 핫 슬롯이 되지 않을 만큼 카디널리티를 확보했다.
- [ ] `cluster-node-timeout`을 애플리케이션 p99.9 지연과 GC 정지 시간보다 크게 잡았다.
- [ ] `cluster-require-full-coverage`·`min-replicas-to-write`·`cluster-replica-validity-factor`의 트레이드오프를 정하고, 강한 일관성은 저장소 제약으로 보강했다.
- [ ] `vm.overcommit_memory=1`, THP `never`, swap 비활성(또는 낮은 swappiness), 파일 디스크립터·`somaxconn`을 설정했다.
- [ ] 메모리 한도를 `maxmemory` + CoW 피크 + 백로그·버퍼·단편화로 산정했고, `current_cow_peak`·`rdb_last_cow_size`·`rdb_last_bgsave_status`를 감시한다.
- [ ] `repl-backlog-size`를 쓰기량 × 최대 단절 시간으로 잡고, `client-output-buffer-limit`·`maxmemory-clients`를 조정했다.
- [ ] 큰 키를 쪼개고 `UNLINK`·`HSCAN`·`HEXPIRE`를 적용했으며, slot stats나 `HOTKEYS`로 핫 키를 주기적으로 점검한다.
- [ ] Spring Boot 4.2.1+에서 토폴로지 갱신·`SocketOptions`(keepalive·tcpUserTimeout)·타임아웃을 명시했고, 기동 워밍업과 재시작 시 빈 데이터 노드 차단 절차가 있다.

### 6.3 관련 글

- [Redis 캐시 실무 설계 — Cache-Aside 정합성부터 스탬피드, Spring Data Redis 4 함정까지](/posts/redis-cache-design/)
- [분산 락 실무 설계 — Redis SET NX와 Redisson Watchdog, Fencing Token까지](/posts/distributed-lock-design/)
- [타임아웃과 커넥션 풀 실무 설계 — 연쇄 장애를 막는 계층별 타임아웃과 HikariCP 사이징](/posts/timeout-and-connection-pool-design/)
- [API Rate Limiting 실무 설계 — Token Bucket, Sliding Window, GCRA와 Redis Lua까지](/posts/api-rate-limiting-design/)
- [쿠버네티스 Probe와 리소스 제한 실무 설계 — Liveness·Readiness·Startup, CPU 스로틀링, OOMKilled, Spring Boot 4까지](/posts/k8s-probes-and-resources-design/)
- [SLO와 알림 실무 설계 — Error Budget, Multi-Burn-Rate, Prometheus 3.17, Alertmanager까지](/posts/slo-alerting-burn-rate-alertmanager-design/)

---

Cluster 운영의 핵심은 "Redis를 여러 대 띄우는 것"이 아니라, **슬롯과 복제와 메모리가 어디서 깨지는지 알고 그 지점에 설정과 알림을 미리 두는 것**입니다. Hash Tag로 다중 키를 한 슬롯에 모으고, `cluster-node-timeout`과 `min-replicas-to-write`의 한계를 이해하고, CoW를 메모리 예산에 넣고, Lettuce 7의 기본값과 `SocketOptions`를 명시해 두면 Cluster는 장애가 아니라 확장의 도구가 됩니다.
