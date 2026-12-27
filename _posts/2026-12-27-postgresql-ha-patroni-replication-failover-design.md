---
layout: post
title: "PostgreSQL 고가용성(HA)과 자동 장애 조치 설계 — Patroni 5.0, etcd, Split-Brain 방어까지"
summary: "PostgreSQL 스트리밍 복제 위에 Patroni 5.0.0과 etcd 3.7.5로 자동 장애 조치를 설계한다. 동기·쿼럼 모드, pg_rewind, Watchdog·failsafe_mode, HAProxy 라우팅과 5.0 업그레이드 체크리스트까지."
image: /img/og/postgresql-ha-patroni-replication-failover-design.png
image_alt: "PostgreSQL 고가용성(HA)과 자동 장애 조치 설계 — Patroni 5.0, etcd, Split-Brain 방어까지"
category: 개발
lang: ko
ref: postgresql-ha-patroni-replication-failover-design
---

<dl class="facts">
  <div><dt>Patroni</dt><dd>5.0.0</dd></div>
  <div><dt>etcd</dt><dd>3.7.5</dd></div>
  <div><dt>기본 TTL</dt><dd>30<small>s</small></dd></div>
  <div><dt>Watchdog</dt><dd class="long">softdog</dd></div>
</dl>

PostgreSQL을 두 대 이상 띄워 두면 "고가용성"이 생길 것 같지만, 스트리밍 복제는 데이터를 복사할 뿐입니다. 보조 서버가 살아 있는지, 어느 노드가 쓰기를 받아야 하는지, 주 서버가 죽었을 때 누가 승격할지, 승격한 노드를 나머지가 어떻게 따라갈지, 그리고 구 주 서버가 돌아왔을 때 이미 갈라진 타임라인을 어떻게 맞출지는 아무도 대신 결정해 주지 않습니다. 그 결정을 **합의된 리더 락** 위에서 자동으로 내리고, 클라이언트 트래픽을 안전한 노드로 돌리고, 최악의 경우 쓰기를 멈추는 것까지가 HA 설계입니다.

이 글의 기준 버전은 **Patroni 5.0.0**(2026-12-16), 유지보수 라인 **4.1.6 / 4.0.12**(2026-12-14), **etcd v3.7.5 / v3.6.18 / v3.5.37**(2026-12-15), **PostgreSQL 19**(2026-11-19) / 18 / 17입니다. Patroni 5.0.0은 `synchronous_mode_strict`의 `*` 폴백 제거, PG 17+ 논리 슬롯 정리, `promoted` 역할 표시, 사이트 인지 클러스터 관리(`site`), `manage_synchronized_standby_slots`처럼 운영 동작을 바꾸는 변경이 여럿 들어 있어, 4.x 예제를 그대로 쓰면 경고 없이 다르게 동작할 수 있습니다. etcd 3.7.5·3.6.18·3.5.37은 같은 날 RBAC 권한 범위 우회와 rafthttp 타임아웃 누락을 고친 보안 패치라서, etcd를 Patroni용으로 따로 돌리고 있어도 업그레이드 이유가 분명합니다.

이 글은 1장에서 왜 복제만으로 부족한지와 전체 구조를 그리고, 2장 스트리밍·동기·쿼럼 복제 설계, 3장 Patroni + etcd의 리더 선출과 `pg_rewind` 재참여, 4장 Split-Brain 방어와 Watchdog·`failsafe_mode`, 5장 REST API·HAProxy·PgBouncer·Kubernetes 프로브, 6장 5.0·etcd 3.7 업그레이드와 장애 대응 체크리스트 순서로 이어 갑니다. 백업과 PITR은 [PostgreSQL 백업·PITR과 재해 복구](/posts/postgresql-backup-pitr-dr-design/), 읽기/쓰기 분리와 복제 지연은 [DB Read/Write 분리와 PgBouncer](/posts/database-read-write-split-pgbouncer-design/), 논리 복제 슬롯과 CDC는 [CDC·Debezium과 PostgreSQL 논리적 복제](/posts/cdc-debezium-postgresql-production-design/), 장애 조치 중에도 깨지지 않는 격리는 [트랜잭션 격리와 MVCC](/posts/transaction-isolation-mvcc-design/), 커넥션 풀과 타임아웃은 [타임아웃과 커넥션 풀 설계](/posts/timeout-and-connection-pool-design/)에 따로 정리해 두었습니다.

1. 왜 단순 PostgreSQL 복제만으로는 부족한가 — HA 스택의 네 계층, 실패 모드, 기준 버전
2. Streaming Replication과 동기·비동기·쿼럼 모드 설계 — `synchronous_commit`, `FIRST` vs `ANY`, Patroni `synchronous_mode`, v5.0 센티넬
3. Patroni + etcd 합의와 리더 선출·페일오버 — 타이밍 기본값, DCS 키, 타임라인 분기와 `pg_rewind`
4. Split-Brain 방어 — Watchdog 시간 예산, Fencing, `failsafe_mode`, 5.0 사이트 인지 모드
5. 트래픽 라우팅과 운영 설정 — REST API 엔드포인트, HAProxy, PgBouncer, Kubernetes 프로브
6. Patroni 5.0·etcd 3.7 업그레이드 체크리스트와 장애 대응 12항목

## 1. 왜 단순 PostgreSQL 복제만으로는 부족한가

### 1.1 복제는 데이터 평면이고, 가용성은 결정 평면이다

PostgreSQL의 물리 스트리밍 복제는 훌륭한 데이터 평면입니다. 주 서버가 WAL을 보내고 보조 서버가 받아서 재생합니다. 하지만 복제 자체에는 "지금 누가 주 서버인가"를 정의하는 장부가 없습니다. 두 대가 모두 살아 있을 때 어느 쪽이 쓰기를 받아야 하는지, 주 서버가 10초 동안 응답하지 않을 때 기다려야 하는지 아니면 바로 승격해야 하는지, 승격한 노드가 확실히 모든 커밋을 가지고 있는지 — 이 판단은 복제 바깥에서 해야 합니다.

운영에서 수동으로 하던 이 판단을 자동화한 것이 Patroni입니다. Patroni는 각 PostgreSQL 노드 옆에서 에이전트로 돌면서 **etcd**(또는 ZooKeeper·Consul·Kubernetes API)의 리더 락을 갱신하고, 리더가 사라지면 후보 중 가장 앞선 노드를 승격합니다. 재참여가 필요한 옛 리더는 `pg_rewind`로 공통 지점까지 되감아 다시 보조로 붙입니다. 이 세 가지 — **리더 선출, 승격, 재참여** — 를 합의 저장소의 리스(lease) 위에서 하기 때문에, 어느 순간에도 리더 락을 가진 노드는 하나뿐입니다.

```mermaid
flowchart TB
  APP["애플리케이션<br/>PgJDBC multi-host"] --> POOL["PgBouncer<br/>transaction pooling"]
  POOL --> HA["HAProxy<br/>primary / replica 분리"]
  HA -->|"쓰기 · GET /primary"| P1["PostgreSQL primary<br/>노드 A"]
  HA -->|"읽기 · GET /replica?lag=1MB"| P2["PostgreSQL replica<br/>노드 B"]
  HA -->|"읽기"| P3["PostgreSQL replica<br/>노드 C"]
  P1 -->|"WAL 스트리밍"| P2
  P1 -->|"WAL 스트리밍"| P3
  subgraph DCS["합의 계층 · etcd 3.7.5"]
    E1["etcd-1"]
    E2["etcd-2"]
    E3["etcd-3"]
  end
  PA1["Patroni 5.0.0<br/>노드 A"] -->|"lease 갱신 · CAS"| DCS
  PA2["Patroni 5.0.0<br/>노드 B"] --> DCS
  PA3["Patroni 5.0.0<br/>노드 C"] --> DCS
  PA1 -.->|"로컬 제어"| P1
  PA2 -.-> P2
  PA3 -.-> P3
  WD["Linux softdog<br/>/dev/watchdog"] -.->|"TTL 만료 전 강제 재부팅"| P1
```

### 1.2 HA 스택의 네 계층

| 계층 | 하는 일 | 대표 구성요소 | 없으면 생기는 일 |
|---|---|---|---|
| 데이터 평면 | WAL 전송·재생, 복제 슬롯, 동기 확인 | PostgreSQL 19 스트리밍 복제, `synchronous_standby_names` | 보조가 있어도 최신 데이터인지 보장 못 함 |
| 합의 평면 | 리더 락, 클러스터 설정, 동기 후보 목록 | etcd 3.7.5 (또는 ZooKeeper·Consul·K8s API) | 두 노드가 모두 리더라고 주장하는 Split-Brain |
| 결정 평면 | 헬스체크, 선출, 승격, 재참여, 라우팅 상태 노출 | Patroni 5.0.0 에이전트 + `patronictl` + REST API | 장애 조치가 사람 손에 남는다 |
| 데이터 경로 | 쓰기는 리더로, 읽기는 복제본으로 | HAProxy, PgBouncer 1.26.2, Kubernetes Service | 승격한 노드로 트래픽이 안 가 쓰기 장애가 길어진다 |
| 커널 펜싱 | 리더 락 만료 전에 구 리더 프로세스·호스트를 확실히 멈춤 | Linux watchdog(`softdog`), 전원 펜싱 | Patroni가 멈추거나 호스트가 얼면 옛 리더가 계속 커밋한다 |

마지막 줄이 자주 빠집니다. Patroni가 정상 동작할 때는 리더 락 갱신에 실패하면 PostgreSQL을 바로 강등합니다. 그런데 Patroni 프로세스가 OOM으로 죽거나, VM이 하이퍼바이저에 의해 멈추거나, PostgreSQL 종료가 `ttl`보다 오래 걸리면 강등은 일어나지 않고, 그 사이 다른 노드가 리더가 되어 두 곳에서 쓰기가 받아집니다. Watchdog은 이 "소프트웨어가 못 멈춘 경우"를 위한 마지막 겹입니다.

### 1.3 실패 모드별로 무엇이 막아 주는가

| 실패 모드 | 감지 | 방어 | 남는 위험 |
|---|---|---|---|
| 주 서버 프로세스 크래시 | Patroni HA 루프, etcd 리더 lease 만료 | `ttl` 경과 후 자동 페일오버 | 비동기 복제면 최근 커밋 유실 |
| 주 서버 호스트 전원 OFF | lease 만료 | 위와 같음 | 위와 같음 |
| 네트워크 분할로 주 서버가 etcd·복제본과 단절 | 리더 락 갱신 실패(`retry_timeout` 초과) | 리더 강등 후 스스로 재시작, 새 리더 선출 | `failsafe_mode`를 켰다면 모든 멤버 확인에 성공할 때만 유지 |
| 호스트는 살아 있는데 Patroni가 멈춤·지연 | 아무도 감지 못 함 | Watchdog 타임아웃으로 강제 재부팅 | Watchdog 미설정이면 Split-Brain |
| 주 서버가 느려서 쿼리는 응답하지만 etcd 통신 불가 | lease 갱신 실패 | `failsafe_mode`로 전 멤버 REST 확인, 실패 시 강등 | DCS 전체 장애와 진짜 분할을 구분 못 함 |
| 보조 서버가 뒤처짐 | `pg_stat_replication` 랙, Patroni `maximum_lag_on_failover` | 동기 모드에서 승격 후보 제한 | 비동기에선 랙 큰 후보가 승격되지 않게 설정 필요 |
| 승격한 노드가 실패 | 새 lease 만료 | 다음 후보 승격 | 동기 모드에선 후보가 없으면 쓰기 중단 |
| etcd 쿼럼 상실 | Patroni DCS 오류 | 새 리더 선출 불가, 기존 리더는 리더 락 갱신 불가 | `failsafe_mode` 없으면 쓰기 중단 |
| 구 리더 복귀 | 타임라인 분기 | `pg_rewind` 또는 `pg_basebackup` 재구축 | `pg_rewind` 불가 설정(체크섬·`wal_log_hints`)이면 전체 재구축 |

### 1.4 기준 버전 표

| 구성요소 | 기준 버전 | 날짜 | 이 글에서 중요한 점 |
|---|---|---|---|
| Patroni | **5.0.0** | 2026-12-16 | strict 동기 센티넬, PG 17+ 슬롯 정리, `promoted`, `site`, `manage_synchronized_standby_slots` |
| Patroni 유지보수 | 4.1.6 / 4.0.12 | 2026-12-14 | PG 19 완전 호환, `pg_hosts.conf`, 원자적 설정 파일 쓰기, `pg_stat_get_recovery()` 타임라인 감지 |
| etcd | **v3.7.5** / v3.6.18 / v3.5.37 | 2026-12-15 | RBAC 범위 우회 수정, rafthttp read/write 타임아웃, lease keepalive 지연 축소, bbolt·Go 1.26.12 |
| PostgreSQL | **19** (18, 17) | 2026-11-19 | 스트리밍·동기 복제, `pg_rewind`, PG 18부터 `initdb` 데이터 체크섬 기본 |
| PgBouncer | 1.26.2 | 2026-12-15 | 트랜잭션 풀링 제약과 보안 패치는 [Read/Write 분리 글](/posts/database-read-write-split-pgbouncer-design/) 참고 |
| HAProxy | 2.8+ / 3.x | — | `option httpchk` + Patroni REST 8008, `on-marked-down shutdown-sessions` |

## 2. Streaming Replication과 동기·비동기·쿼럼 모드 설계

### 2.1 스트리밍 복제의 최소 조건

물리 스트리밍 복제는 주 서버가 `wal_level = replica`(기본) 이상, `max_wal_senders`(기본 10)를 열어 두고, 보조 서버가 `standby.signal` 파일과 `primary_conninfo`로 주 서버의 `replication` 의사 데이터베이스에 접속하는 구조입니다. 보조 서버는 핫 스탠바이로 읽기 쿼리를 받을 수 있습니다. Patroni는 이 배선을 직접 관리합니다. `postgresql.pg_hba`에 복제 접속 줄을 넣고, `use_slots: true`(PG 9.4+ 기본)로 노드별 물리 복제 슬롯을 만들고, `primary_conninfo`의 `application_name`을 노드 이름으로 맞춥니다. 동기 복제에서 `synchronous_standby_names`가 가리키는 이름이 바로 이 `application_name`입니다.

복제 슬롯은 WAL 보존을 보장하지만 그 대가가 있습니다. 보조가 오래 끊겨 있으면 주 서버의 `pg_wal`이 그만큼 커집니다. PostgreSQL 13+의 `max_slot_wal_keep_size`(기본 `-1`, 무제한)는 슬롯이 보존할 WAL 상한을 정하고, 초과하면 슬롯을 무효화해 주 서버를 살립니다. PostgreSQL 18의 `idle_replication_slot_timeout`(초 단위, 기본 0 = 비활성)은 비활성 슬롯을 체크포인트 때 무효화합니다. Patroni는 노드가 내려가도 `member_slots_ttl`(기본 30분) 동안 슬롯을 남겨 두었다가 정리합니다. 논리 복제 슬롯의 WAL 폭주와 `idle_replication_slot_timeout`은 [CDC 글](/posts/cdc-debezium-postgresql-production-design/)에서 자세히 다뤘습니다.

### 2.2 `synchronous_commit` 다섯 단계

동기 복제에서 "커밋이 어디까지 갔을 때 성공을 돌려주는가"를 정하는 값이 `synchronous_commit`입니다. 기본값은 `on`입니다.

| 값 | 성공 응답 시점 | 유실 가능성 | 지연 |
|---|---|---|---|
| `remote_apply` | 동기 보조가 커밋 레코드를 **받고, 디스크에 쓰고, 재생해 조회 가능**할 때까지 | 주 서버와 동기 보조 동시 손실 외 없음 | 가장 큼(재생 시간 포함) |
| `on` (기본) | 동기 보조가 커밋 레코드를 **받아 flush**까지 마쳤을 때 | 주 서버와 동기 보조 스토리지 동시 손상 시 | 중간 |
| `remote_write` | 동기 보조가 **받아서 파일시스템에 write**했을 때 | 보조 OS 크래시 시 유실 | `on`보다 작음 |
| `local` | 주 서버 로컬 flush만 | 보조가 못 받았으면 유실 | 낮음 |
| `off` | 응답 후 비동기 flush | 크래시 시 최대 `3 × wal_writer_delay` 구간 유실 | 가장 낮음 |

이 값은 트랜잭션마다 바꿀 수 있습니다. `SET LOCAL synchronous_commit TO OFF`처럼 특정 트랜잭션만 비동기로 커밋할 수 있고, 반대로 대부분의 트랜잭션은 `on`이어도 "쓴 직후 내가 바로 읽어야 하는" 핵심 경로만 `remote_apply`로 올릴 수도 있습니다. 읽기 복제본에서 방금 쓴 값을 바로 읽어야 하는 요구는 [Read/Write 분리 글](/posts/database-read-write-split-pgbouncer-design/)의 LSN 워터마크·`remote_apply`·Primary 폴백과 함께 설계해야 합니다.

### 2.3 `synchronous_standby_names`: `FIRST`와 `ANY`

PostgreSQL 19 문서의 문법은 세 가지입니다.

```ini
-- 우선순위 기반: 앞의 두 이름이 최우선 후보 (FIRST 생략 가능)
synchronous_standby_names = 'FIRST 2 (s1, s2, s3)'
-- 쿼럼 기반: 나열된 노드 중 아무거나 2대가 확인하면 커밋 성공
synchronous_standby_names = 'ANY 2 (s1, s2, s3)'
-- 9.6 이전 문법, FIRST 1 (s1, s2)와 같음
synchronous_standby_names = 's1, s2'
```

- **`FIRST n`**: 목록 앞쪽 n대가 동기 보조이고, 앞쪽이 끊기면 다음 우선순위가 즉시 대체합니다. AZ별로 우선순위를 두고 "같은 AZ → 인접 AZ → 먼 AZ" 순으로 쓴다면 이 방식이 맞습니다. 대신 먼 AZ의 보조가 절대 동기 확인에 참여하지 않으므로, 그 AZ가 죽어도 쓰기 지연은 변하지 않습니다.
- **`ANY n`**: 나열된 후보 중 n대 이상이 확인하면 커밋이 성공합니다. 네트워크가 느린 한 대 때문에 커밋 지연이 튀는 것을 다른 보조가 흡수합니다. 대신 승격 시 "누가 최신 커밋을 가지고 있는가"를 따로 확인해야 합니다(쿼럼). Patroni가 이 확인을 `synchronous_mode: quorum`으로 자동화합니다.
- `*`는 아무 보조나 동기 이름으로 맞습니다. 문서상 유효하지만, Patroni의 `synchronous_mode_strict`에서는 **5.0.0부터 이 `*` 폴백이 사라졌습니다**(2.5절).

### 2.4 Patroni `synchronous_mode` 세 가지와 `/sync` 키

Patroni는 `synchronous_standby_names`를 사람이 아니라 리더 Patroni가 동적으로 씁니다. 설정은 DCS의 `/config`에 있는 동적 설정(`synchronous_mode`, `synchronous_node_count`, `synchronous_mode_strict`)입니다.

| `synchronous_mode` | PG 설정 | 동기 후보 | 보조가 하나도 없을 때 | 커밋 유실 |
|---|---|---|---|---|
| `off` (기본) | 손대지 않음(비동기) | 없음 | 쓰기 계속 | `maximum_lag_on_failover` + 최근 `ttl`초 구간 |
| `on` | `FIRST n (후보...)` | `synchronous_node_count`대(기본 1) | 동기를 끄고 쓰기 계속 | 동기 보조가 받은 커밋은 승격 전 확인 |
| `quorum` | `ANY n (후보...)` | 동기 후보 전원이 투표권, `quorum` 수만 일치하면 승격 | 동기를 끄고 쓰기 계속 | 표가 갈려도 최신 커밋을 가진 노드가 승격 시 확인됨 |

Patroni는 동기 상태를 DCS의 `/sync` 키에 둡니다. 예를 들어 `synchronous_mode: quorum`, `synchronous_node_count: 2`에 보조가 3대면 `/sync`는 이렇게 됩니다.

```json
{
  "leader": "node0",
  "sync_standby": "node1,node2,node3",
  "quorum": 1
}
```

PostgreSQL에는 `ANY 2 (node1,node2,node3)`가 들어갑니다. 주 서버(node0)가 죽으면 node1,node2,node3 중 두 대가 최신 커밋을 받았지만 어느 둘인지는 모릅니다. node1이 최신인지 확인하려면 node2,node3 중 **적어도 한 대**(`quorum: 1`)와 node1의 LSN을 비교하면 됩니다. node1이 그중 하나보다 뒤지지 않았다면 데이터 손실 없이 승격할 수 있습니다.

```mermaid
flowchart TB
  S["커밋 하나도 잃을 수 없다 · RPO 0"] --> Q{"Patroni synchronous_mode"}
  Q -->|"on"| F["FIRST N 우선순위 동기 복제<br/>synchronous_standby_names"]
  Q -->|"quorum"| A["ANY N 쿼럼 동기 복제<br/>/sync에 quorum 기록"]
  F --> FS{"보조가 모두 불능?"}
  A --> FS
  FS -->|"strict false"| ASYNC["비동기로 강등<br/>쓰기는 계속"]
  FS -->|"strict true"| BLK["마지막 /sync 노드 또는<br/>placeholder로 커밋 차단"]
  T["약간의 유실 허용"] --> AS2["비동기 복제<br/>maximum_lag_on_failover로 후보 제한"]
```

`synchronous_mode: on`은 "커밋 성공을 돌려준 트랜잭션은 승격 노드가 반드시 가진다"를 보장하지만, 보조가 아예 없을 때 동기를 꺼 버리고 주 서버가 계속 쓰기를 받습니다. 그 상태에서 주 서버가 죽으면 동기 보조가 없으니 아무도 승격하지 못하고, 살아남은 보조가 기다리다가 옛 주 서버가 돌아와야 복구됩니다. "쓰기는 가능하지만 1대만 남았을 때의 유실은 허용"하는 게 이 모드의 의미이고, 2노드 클러스터에서도 쓸 수 있게 설계된 이유입니다.

보조가 받는지와 무관하게 **모든 쓰기를 두 노드 이상에 남겨야 한다면** `synchronous_mode_strict: true`를 함께 켭니다. 그런데 이때 보조가 하나도 없으면 리더는 `synchronous_standby_names`를 어떻게 써야 할까요.

### 2.5 Patroni 5.0.0의 strict 동기 센티넬 — `*`가 사라졌다

4.x까지는 strict 모드에서 유효한 동기 보조가 없으면 `synchronous_standby_names = '*'`로 폴백하는 경우가 있었습니다. `*`는 "이름이 무엇이든 아무 보조나"라는 뜻이므로, 자격 없는 노드(예: `nosync` 태그, 지연된 복제본, `pg_receivewal --synchronous` 같은 외부 수신자)가 동기 확인을 만족시켜 버릴 수 있었습니다. 5.0.0은 이 폴백을 없앴고, 대신 우선순위를 이렇게 정합니다.

1. `/sync`에 마지막으로 알려진 동기 노드가 있으면 그 이름들을 그대로 유지합니다. 예를 들어 `/sync`가 `leader=node1, sync_standby=node2,node3`이고 `synchronous_node_count: 2`면 두 보조가 모두 끊겨도 `synchronous_standby_names = '2 (node2,node3)'`를 유지하고, 둘 중 하나가 다시 붙으면 그 노드만 남기도록 줄입니다. 쿼럼 모드에서는 `ANY N (node2,node3)` 형태이고 `N`은 `/sync`의 `sync_standby` 수에서 `quorum`을 뺀 값입니다.
2. `/sync`가 비어 있으면(예: strict를 막 켰거나 보조가 아직 없는 새 클러스터) 내장 센티넬 **`__patroni_strict_sync_replica_placeholder__`**를 넣습니다. 어느 실제 노드 이름과도 일치하지 않으므로 모든 쓰기가 차단됩니다.
3. 이 값은 Patroni 예약어입니다. `patroni.yaml`의 `name`에 이 문자열을 쓰면 Patroni가 시작을 거부합니다.

strict 모드가 켜져 있는 동안 Patroni는 `"No active replication connections from Patroni members and synchronous_mode_strict is requested. Commits will be delayed."` 경고를 활성화 시점마다 한 번씩 남깁니다. 이 메시지가 로그에 보인다면 애플리케이션 쓰기가 `INSERT`/`UPDATE`에서 멈춰 있는 것이고, 원인은 보조 단절·동기 후보 자격 상실·`synchronous_cross_site` 필터일 수 있습니다.

또 하나 실무에서 놓치기 쉬운 한계가 있습니다. PostgreSQL 동기 복제는 백엔드가 동기 확인을 기다리는 도중 클라이언트 타임아웃·백엔드 실패로 취소되면, 그 트랜잭션의 변경이 **다른 백엔드에는 이미 보이지만 복제되지는 않은** 상태가 될 수 있습니다. 문서에도 "strict 모드에서도 트랜잭션이 유실될 가능성이 있다"고 명시되어 있습니다. 진짜 RPO 0이 필요하면 커밋 후 복제 확인(예: LSN 워터마크)이나 전용 장치·동기 대기 설계가 추가로 필요합니다.

### 2.6 실무 설정: 3노드 + `ANY` 쿼럼이 기본값이 되는 이유

가장 흔한 프로덕션 형태는 서로 다른 AZ(또는 데이터센터)에 PostgreSQL 3대 + Patroni 3개 + etcd 3개(또는 5개)입니다. 3대면 `synchronous_node_count: 2` + `synchronous_mode: quorum`으로 한 대가 죽어도 쓰기가 살아 있고, 어느 한 대가 승격해도 쿼럼 확인으로 최신 커밋을 보장합니다.

```yaml
# patroni.yml — 3노드 중 node0 예시 (bootstrap.dcs는 클러스터 최초 부트스트랩 때만 적용)
scope: pg-prod
namespace: /pg
name: pg-node-0
site: az-a                    # Patroni 5.0.0 사이트 인지 모드, 모든 노드에 동일하게 설정

restapi:
  listen: 0.0.0.0:8008
  connect_address: 10.0.1.10:8008
  # authentication: {username: patroni, password: ...}

etcd3:
  hosts: 10.0.3.11:2379,10.0.3.12:2379,10.0.3.13:2379
  ttl: 30

bootstrap:
  initdb:
    - encoding: UTF8
    - data-checksums        # pg_rewind 필수 조건
  dcs:
    ttl: 30
    loop_wait: 10
    retry_timeout: 10
    synchronous_mode: quorum
    synchronous_node_count: 2
    synchronous_mode_strict: false   # true면 보조 0대일 때 쓰기 차단
    maximum_lag_on_failover: 1048576
    failsafe_mode: true
    manage_synchronized_standby_slots: true   # PG 17+, 논리 슬롯 동기화 연동
    postgresql:
      use_pg_rewind: true
      use_slots: true
      parameters:
        wal_level: replica
        hot_standby: "on"
        max_wal_senders: 10
        max_replication_slots: 10
        hot_standby_feedback: "on"
  pg_hba:
    - host replication replicator 10.0.0.0/16 scram-sha-256
    - host all all 10.0.0.0/16 scram-sha-256

postgresql:
  listen: 0.0.0.0:5432
  connect_address: 10.0.1.10:5432
  data_dir: /var/lib/postgresql/19/data
  authentication:
    replication: {username: replicator, password: ...}
    superuser: {username: postgres, password: ...}
    rewind: {username: rewind_user, password: ...}
  parameters:
    unix_socket_directories: /var/run/postgresql

watchdog:
  mode: required
  device: /dev/watchdog
  safety_margin: 5

tags:
  nofailover: false
  clonefrom: true
  nostream: false
```

`site`는 5.0.0의 새 기능이라 5.0.0 미만 노드가 섞여 있으면 설정하면 안 됩니다(6.1절). `manage_synchronized_standby_slots: true`는 PG 17+에서만 의미가 있고, 같은 논리 슬롯을 동기 스탠바이에도 동기화하려는 CDC·논리 구독자용 장치입니다. 쿼럼 모드에서는 동기 후보 **전원**을 `synchronized_standby_slots`에 넣기 때문에, 한 후보가 영구적으로 지연되면 논리 슬롯 진행도 멈출 수 있다는 점을 PostgreSQL·Patroni 문서 모두 경고합니다. CDC를 같은 클러스터에서 돌린다면 [CDC 글](/posts/cdc-debezium-postgresql-production-design/)의 슬롯 failover와 함께 검토하세요.

`maximum_lag_on_syncnode`(기본 `-1`, 비활성)는 동기 보조가 뒤처지기 시작하면 건강한 비동기 보조로 교체할 임계값입니다. 0 이하이면 교체하지 않으며, 트래픽이 많을 때 잦은 교체가 일어나지 않도록 충분히 큰 값으로 잡아야 합니다.

## 3. Patroni + etcd 합의와 리더 선출·페일오버 동작

### 3.1 HA 루프 타이밍 기본값

Patroni의 모든 동작은 HA 루프 하나에서 나옵니다. 기본값과 최소값, 그리고 반드시 지켜야 할 부등식이 있습니다.

| 파라미터 | 기본값 | 최소값 | 의미 |
|---|---|---|---|
| `loop_wait` | 10초 | 1초 | HA 루프가 한 바퀴 돌고 쉬는 시간 |
| `ttl` | 30초 | 20초 | 리더 락(etcd lease)의 수명. 장애 조치 시작까지의 최대 대기 |
| `retry_timeout` | 10초 | 3초 | DCS·PostgreSQL 작업 재시도 타임아웃. 이보다 짧은 네트워크 장에는 강등하지 않음 |
| `primary_start_timeout` | 300초 | — | 주 서버 장애에서 자동 페일오버까지 허용하는 복구 시간. 0이면 즉시 |
| `maximum_lag_on_failover` | 예시 1MiB | — | 이 바이트 수 이상 뒤진 보조는 자동 승격 후보에서 제외 |
| `maximum_lag_on_syncnode` | -1 | — | 동기 보조 교체 임계값, -1이면 교체 안 함 |
| `primary_race_backoff` | 0 (5.0.0 신규) | — | 리더 키가 사라져도 WAL 스트림이 전진하는 동안 리더 경쟁을 미루는 시간 |
| `member_slots_ttl` | 30분 | — | 내려간 멤버의 물리 슬롯 유지 시간 |
| `synchronous_node_count` | 1 | — | 동기 보조 수, 후보가 부족하면 자동 축소 |
| `failsafe_mode` | false | — | DCS 장애 시 전 멤버 REST 확인으로 리더 유지 |

부등식은 **`loop_wait + 2 × retry_timeout ≤ ttl`**입니다. 기본값으로 10 + 20 = 30 ≤ 30입니다. 이 규칙을 깨면 "아직 재시도 중인데 리더 락이 먼저 만료"되거나, 승격한 노드가 확정되기 전에 다른 노드가 경쟁하는 상황이 생깁니다. `ttl`을 줄여 장애 조치를 빠르게 하고 싶다면 `loop_wait`과 `retry_timeout`도 함께 줄여야 하고, 그만큼 네트워크 지터에 민감해집니다.

### 3.2 DCS에 남는 키

Patroni는 etcd의 `/<namespace>/<scope>/` 아래에 몇 개의 키만 씁니다.

| 키 | 누가 쓰나 | 내용 |
|---|---|---|
| `/leader` | 리더만 | 임기(`leader`), 리더 이름, 리더의 마지막 WAL 위치(`last_leader_operation` 등). etcd lease의 TTL이 `ttl` |
| `/status` | 리더 | 클러스터 상태, 타임라인, 리더 사이트(`current_site`, 5.0) 등 |
| `/config` | `patronictl edit-config` 등 | 동적 설정(2.6절의 `ttl`·`synchronous_mode`·`failsafe_mode`·`slots` 등) |
| `/sync` | 리더 | 동기 모드에서 최신 leader·`sync_standby`·`quorum` |
| `/history` | 승격한 노드 | 타임라인 이력 항목. `max_timelines_history: 0`이면 전체 보존 |
| `/failsafe` | 리더 | failsafe 모드에서 클러스터 전 멤버 목록 |
| `/members/<name>` | 각 노드 | 노드의 REST API 주소·역할·상태. 노드별 lease |
| `/initialize` | 부트스트랩한 노드 | 클러스터 초기화 완료 표시 |

etcd를 쓰는 이유는 이 키들에 조건부 일관성을 제공하기 때문입니다. 리더 락은 lease와 compare-and-swap(CAS, `compare` + `create` 트랜잭션)으로만 획득합니다. etcd v3는 lease가 만료되면 그 lease에 묶인 키를 자동 삭제하므로, 주 서버가 죽으면 `/leader` 키 자체가 사라지고, 그때부터 다른 노드들이 CAS로 락을 가져갑니다. "누가 리더인지"의 원천이 단일 노드의 기억이 아니라 합의된 음성 저장소(etcd 쿼럼 과반)라는 점이 핵심입니다.

### 3.3 자동 페일오버 순서

```mermaid
sequenceDiagram
  participant P as primary 노드 A
  participant R as replica 노드 B
  participant R2 as replica 노드 C
  participant D as etcd 3노드
  participant L as HAProxy
  P->>D: leader lease TTL 30s 갱신, loop_wait 10s마다
  R->>D: /members · /sync · /config 감시
  Note over P: 프로세스 정지 또는 호스트 다운
  D-->>D: lease 만료 후 /leader 키 삭제
  L->>P: GET /primary 503
  L->>R: GET /primary 200 전환 시도
  R->>D: /leader CAS 획득 시도
  R2->>D: /leader CAS 획득 시도
  D-->>R: 가장 앞선 WAL 노드가 락 획득
  R->>R: pg_ctl promote 승격
  R->>D: /status에 promoted 기록
  R->>R2: POST /wakeup 새 리더 추종
  Note over P: 복구 후 타임라인 분기 감지
  P->>R: pg_rewind로 공통 지점까지 되감기
```

순서를 풀어 보면 이렇습니다.

1. 리더 Patroni는 `loop_wait`마다 `/leader` 키의 lease를 갱신합니다. 갱신이 `retry_timeout` 안에 성공하지 못하면 리더는 즉시 PostgreSQL을 강등합니다. 이 "락을 잃으면 먼저 강등" 규칙이 정상 경로의 Split-Brain을 막습니다.
2. 리더가 죽어 lease가 만료되면 `/leader`가 사라집니다. 보조 Patroni들은 다음 HA 루프에서 이를 보고 리더 경쟁에 나섭니다.
3. 경쟁에 나서기 전 후보 자격을 확인합니다. `nofailover`·`nostream` 태그, `maximum_lag_on_failover`, `pg_isready`, 그리고 Watchdog 활성화 가능 여부(`mode: required`면 필수)입니다. 동기 모드라면 "마지막 리더 또는 `/sync`에 있는 동기 보조"만 참여할 수 있습니다.
4. 후보들은 서로의 REST API(`GET /patroni`)로 WAL 위치를 비교합니다. 가장 앞선 후보가 `/leader`를 CAS로 가져가고 `pg_ctl promote`로 승격합니다.
5. 5.0.0부터 승격이 끝나 PostgreSQL이 읽기/쓰기 모드로 올라오기 전까지 `/cluster`와 `patronictl list`는 이 노드를 `leader`가 아니라 **`promoted`**로 표시합니다. 이 짧은 구간에는 `patronictl --role primary` 필터가 이 노드를 매칭하지 않습니다. 승격 상태를 모니터링·자동화가 읽는다면 `promoted`를 고려해야 합니다.
6. 새 리더는 스트리밍이 가능한 멤버에게 `POST /wakeup`을 보내 더 빨리 추종하게 합니다(5.0.0). `primary_race_backoff`(5.0.0, 기본 0)를 켜면 보조들은 리더 키가 사라진 뒤 처음 `loop_wait`초 동안 리더 경쟁을 건너뛰고, WAL 스트림이 계속 전진하는 동안 최대 이 값까지 경쟁을 미룹니다. 잠깐 멈춘 Patroni 때문에 불필요한 페일오버가 나는 것을 줄이는 장치입니다.
7. 옛 리더가 돌아오면 자신의 데이터 디렉터리는 새 타임라인과 갈라져 있습니다. Patroni는 보조로 재참여시키기 위해 `pg_rewind`를 시도하고, 불가능하면 `pg_basebackup`으로 새로 받습니다.

자동 페일오버의 최악 대기 시간은 문서 기준 `loop_wait + primary_start_timeout + loop_wait`이고, `primary_start_timeout`이 0이면 `loop_wait`입니다. 기본 300초는 "주 서버가 잠깐 느려졌을 때 성급하게 넘기지 않는다"는 뜻이라, 장애 조치 RTO를 1분 안으로 맞추려면 이 값을 줄이되 비동기 모드에서 생길 수 있는 커밋 유실과 교환해야 합니다.

### 3.4 타임라인 분기와 `pg_rewind`

PostgreSQL은 승격할 때마다 타임라인 번호를 올립니다(예: 1 → 2). 옛 리더가 1번 타임라인에서 계속 생성한 WAL과 새 리더의 2번 타임라인은 갈라지고, 옛 리더가 그대로 따라가려 하면 `requested timeline 2 is not in the WAL archive` 같은 오류가 납니다. `pg_rewind`는 두 클러스터의 타임라인 이력을 비교해 갈라진 지점(공통 체크포인트)을 찾고, 그 시점 이후 **타깃에서 바뀐 데이터 블록만** 소스(새 리더)에서 다시 복사합니다. 전체 백업을 다시 받는 `pg_basebackup`보다 훨씬 빠르고 WAL 재생도 적습니다.

`pg_rewind`가 동작하려면 조건이 있습니다.

- 타깃 클러스터가 `initdb` 때 **데이터 체크섬**을 켰거나 `wal_log_hints = on`이어야 합니다. PostgreSQL 18부터 `initdb`의 데이터 체크섬이 기본으로 켜지므로(`--no-data-checksums`로 끌 수 있음) 새 클러스터는 추가 설정 없이 쓸 수 있습니다. 다만 PG 17 이하에서 올라왔거나 체크섬을 끄고 만든 클러스터라면 `wal_log_hints = on`이 필요한데, 이 값은 재시작이 필요하고 그 전까지 쌓인 WAL에는 힌트 비트가 없습니다.
- `full_page_writes`가 `on`이어야 합니다(기본값 `on`).
- 타깃의 `pg_wal`에 갈라진 지점까지의 WAL이 남아 있어야 합니다. 오래 전에 갈라져 WAL이 이미 지워졌다면 아카이브에서 복사하거나 `-c`/`--restore-target-wal`로 아카이브를 검색해야 합니다.
- Patroni에서는 `postgresql.use_pg_rewind: true`가 필요하고, 변경 블록을 복사할 위치를 정하기 위해 타깃 `pg_wal`을 스캔합니다. 5.0.0은 `postgresql.rewind`로 `pg_rewind` 추가 옵션을 넘기고, `postgresql.rewind.progress: true`·`postgresql.basebackup.progress: true`로 실행 로그를 남길 수 있습니다. 5.0.0은 `pg_rewind`를 못 쓰는 이유(체크섬도 `wal_log_hints`도 없음 등)를 `DEBUG` 로그로 설명합니다.

가능하면 `use_pg_rewind: true`를 켜고 위 조건을 미리 갖추는 편이 좋습니다. 조건이 없으면 Patroni는 옛 리더를 `pg_basebackup`으로 완전히 새로 받는데, 데이터가 TB 단위라면 재참여가 오래 걸리고 그동안 클러스터 이중화는 한 대 줄어 있는 상태가 됩니다.

### 3.5 etcd 3.7.5와 Patroni의 etcd3 연동

Patroni는 etcd v3 API를 `etcd3` 섹션으로 설정합니다. 문서에 따르면 Patroni는 etcd의 gRPC-gateway(프록시)를 통해 V3 API와 통신하므로, TLS 클라이언트 인증서의 CN을 사용자 이름으로 쓰는 인증 방식은 쓸 수 없습니다.

```yaml
etcd3:
  hosts: 10.0.3.11:2379,10.0.3.12:2379,10.0.3.13:2379
  # ttl: 30            # 생략하면 dynamic ttl 사용
  # username: patroni
  # password: ...
  # protocol: https
  # cafile / certfile / keyfile
  # verify: true       # 5.0.0 신규: 체인 검증
  # verify_hostname: true  # 5.0.0 신규: 호스트 이름 검증
```

5.0.0에서 etcd/etcd3 백엔드에 `verify`·`verify_hostname`·`hostname_checks_common_name`이 추가되었습니다. `verify: false`는 인증서 체인과 호스트 이름 검증을 **둘 다** 끄므로(`verify_hostname: true`여도 무시) 사설망 테스트가 아니면 쓰지 않는 게 좋습니다.

etcd 3.7.5 / 3.6.18 / 3.5.37(2026-12-15)은 같은 세 가지 줄에 같은 수정을 넣은 보안 릴리스입니다. Patroni DCS를 노리는 관점에서 봐야 할 항목은 다음과 같습니다.

- **RBAC 권한 범위 우회 수정**: 특정 단일 키에만 권한을 준 사용자가 `range_end`가 null이 아닌 0길이 값(`\x00` 등)을 보내면 "끝이 열린 범위"로 취급되어 그 키 이후의 모든 키를 읽을 수 있던 문제입니다(v3.7.5 PR #23024, v3.6.18 PR #22867, v3.5.37 PR #23026). Patroni가 etcd 인증(`username`/`password`)으로 `/<namespace>/...` 키만 쓰는 최소 권한 계정을 쓴다면, 이 경계가 실제 보안 경계였습니다.
- **rafthttp read/write 타임아웃 미적용 수정**: peer 간 연결에 read/write 타임아웃이 적용되지 않던 문제(PR #23079, #23080, #23081). 느린 피어 하나가 etcd 멤버를 붙잡는 상황이 줄어듭니다.
- **lease keepalive 지연 축소**: Raft가 리더 상실을 감지하면 read-index 대기를 건너뛰어 lease keepalive가 늦어지는 것을 줄였습니다(PR #23099, #23100, #23101). Patroni 리더 lease 갱신이 늦어져 불필요한 강등이 나는 경우와 직접 관련이 있습니다.
- **의존성**: Go 1.26.12로 빌드, bbolt 1.5.1(3.6.18은 1.4.4, 3.5.37은 1.3.13), `golang.org/x/net` 0.64.0, OpenTelemetry 1.47.0 등 CVE 대응.
- **etcd 3.7의 파괴적 변경**: v2 API(`client/v2`·v2discovery·apply_v2.go)가 제거되었습니다. Patroni는 `etcd3` 섹션을 쓰면 되지만, 같은 etcd를 구형 도구가 `etcdctl v2` 명령으로 읽고 있다면 3.7로 올리기 전에 정리해야 합니다.

etcd 자체의 운영 기준은 변하지 않았습니다. 3대 또는 5대의 홀수 멤버, 각 멤버는 서로 다른 장애 도메인(AZ), 과반이 살아 있어야 쓰기 가능, DCS 전용으로 충분한 디스크 IOPS, 그리고 정기 스냅샷입니다. etcd의 지연이 Patroni의 `retry_timeout`을 넘기기 시작하면, PostgreSQL이 멀쩡해도 리더가 강등됩니다. etcd와 PostgreSQL workload를 같은 디스크에 두지 말아야 하는 이유입니다. Patroni 클러스터와 etcd 사이의 네트워크는 [Cilium 네트워크 정책](/posts/kubernetes-networkpolicy-cilium-ebpf-design/)처럼 최소 허용으로 잠그되, 2379/2380과 Patroni REST 8008을 서로 열어 두어야 합니다.

## 4. Split-Brain 방어 — Watchdog, Fencing, `failsafe_mode`

### 4.1 Split-Brain은 어떤 모양으로 오는가

Split-Brain은 두 PostgreSQL이 동시에 primary로 쓰기를 받는 상태입니다. 이때 생기는 문제는 "잠깐 두 곳에 쓰였다" 수준이 아니라, 두 노드가 서로 다른 타임라인을 가진 별개의 세계가 되어 어느 쪽을 살려도 다른 쪽 커밋이 사라진다는 점입니다. 현실에서 이 상태를 만드는 건 대개 네트워크가 아니라 **멈춘 프로세스**입니다.

- Patroni가 버그·OOM·실수로 죽었는데 PostgreSQL은 계속 살아 있는 경우.
- VM이 하이퍼바이저에 의해 몇십 초 얼었다가(GC pause·live migration·스토리지 지연) 깨어난 경우.
- `ttl`이 지나는 동안 PostgreSQL 종료가 느려서 백엔드가 계속 커밋을 받은 경우.
- 네트워크가 분할되어 옛 리더는 etcd를 못 보고, 새 리더 쪽이 과반을 이뤄 승격한 경우. 이때 옛 리더가 자기를 강등하지 못하면 두 리더가 됩니다.

Patroni의 기본 방어는 "리더 락 갱신에 실패하면 `retry_timeout` 안에 강등"입니다. 이건 소프트웨어가 정상 실행될 때만 유효합니다. 그래서 방어는 겹으로 쌓습니다.

### 4.2 네 겹 방어

1. **리스와 강등**: etcd 리더 lease(TTL `ttl`)와 Patroni의 `retry_timeout` 강등. 네트워크 분할의 정상 경로를 막습니다.
2. **Watchdog(커널 펜싱)**: 리더 Patroni가 승격 전에 `/dev/watchdog`을 켜고, HA 루프에서 주기적으로 keepalive를 보냅니다. Patroni가 멈추거나 호스트가 얼면 커널이 `ttl`보다 먼저 시스템을 리셋합니다.
3. **외부 펜싱**: 클라우드 API로 인스턴스 종료, PDU/IPMI 전원 차단, 또는 SAN·네트워크 스위치 포트 차단. Watchdog을 못 쓰는 가상화 환경에서 IP 기반 STONITH를 둘 수 있습니다. 단, 펜싱 대상이 진짜 옛 리더인지가 합의로 결정되어야 하므로 1번과 결합해야 합니다.
4. **`failsafe_mode`와 사이트 인지**: DCS 자체가 장애일 때 "분할인지 전체 DCS 장애인지"를 구분할 수 없으므로, 전 멤버 REST 확인으로 쓰기 유지 여부를 결정합니다. 클러스터가 여러 사이트에 걸쳐 있으면 5.0의 `site`로 "같은 사이트에서 먼저 승격"하게 해 사이트 간 분할의 피해를 줄입니다.

### 4.3 Watchdog 시간 예산

Patroni의 Watchdog 문서는 기본값으로 어떤 예산을 잡는지 명확히 적어 둡니다. `ttl=30`, `loop_wait=10`, `retry_timeout=10`, `safety_margin=5`(기본)일 때입니다.

```mermaid
flowchart TB
  T0["t = 0s<br/>리더 락 마지막 갱신 · watchdog keepalive"] --> T1["t = 10s<br/>loop_wait 다음 HA 루프"]
  T1 --> T2["t = 20s<br/>retry_timeout 종료<br/>DCS 장애 확정"]
  T2 --> T3["t = 25s<br/>watchdog 타임아웃<br/>ttl 30 - safety_margin 5"]
  T3 --> T4["t = 30s<br/>leader 키 만료<br/>새 리더 선출 가능"]
  T2 -.-> T5["그 사이에 primary 강등<br/>남은 5s로 클라이언트 연결 종료"]
```

- Watchdog 만료 시각은 `ttl - safety_margin` = 25초입니다. `ttl`보다 5초 먼저 시스템을 리셋해, 옛 리더가 리더 락 만료(30초) 이후에도 살아남는 창을 없앱니다.
- HA 루프가 작업을 마칠 수 있는 예산은 `ttl - safety_margin - loop_wait` = 15초입니다.
- DCS가 타임아웃으로 실패했을 때 클라이언트 연결을 정리할 시간은 `ttl - safety_margin - loop_wait - retry_timeout` = 5초입니다.
- `safety_margin`을 `-1`로 두면 Watchdog 만료 시각이 `ttl // 2` = 15초가 됩니다. "리더 락 갱신 확인 직후 keepalive를 보내기 직전에 프로세스가 얼면 `safety_margin`만큼은 Watchdog이 늦게 울릴 수 있다"는 문서의 경고를 없애려면 이 설정을 써야 합니다. 대신 HA 루프 예산이 `ttl - ttl//2 - loop_wait` = 5초로 줄어드니 `ttl`을 늘리거나 `loop_wait`·`retry_timeout`을 줄여야 합니다.

Watchdog은 `watchdog.mode`로 켭니다. `off`(비활성), `automatic`(장치가 있으면 쓰고 없으면 무시), `required`(장치를 켜지 못하면 리더가 되지 않음) 중 하나입니다. 운영에서는 `required`를 권합니다. `automatic`은 장치가 사라진 호스트에서 조용히 보호 없이 리더가 될 수 있습니다.

```yaml
watchdog:
  mode: required
  device: /dev/watchdog
  safety_margin: 5
```

Linux 소프트웨어 watchdog은 커널 모듈 `softdog`로 켭니다. Patroni 공식 문서의 절차는 다음과 같습니다.

```bash
modprobe softdog
chown postgres /dev/watchdog      # Patroni 실행 사용자
# 테스트할 때는 재부팅 대신 커널 로그만 남기도록
modprobe softdog soft_noboot=1    # dmesg에만 기록
```

Patroni는 승격 전에 Watchdog을 활성화하고, 활성화에 실패하면 `mode: required`일 때 리더가 되지 않습니다. 수동 페일오버 등으로 강등하면 Watchdog을 다시 끕니다. 리더 락을 잃었지만 승격 전(`pre_promote` 스크립트 실패 등)일 때도 끄고, pause 상태에서도 끕니다. 강등 중에는 PostgreSQL 종료가 시작되고 사용자 백엔드가 모두 빠지면 남은 종료 작업을 기다리지 않고 Watchdog을 끌 수 있습니다.

Watchdog이 한 번 울리면 호스트가 재부팅됩니다. 그래서 이 기능은 "가끔 재부팅해도 되는" 상태 저장소가 없는 노드에서 효과가 크고, 재부팅 지연이 서비스 가용성에 미치는 영향(부팅 시간, PostgreSQL 기동, 복제 재참여)을 함께 계산해야 합니다. 스토리지 펜싱이나 인스턴스 종료로 같은 보장을 얻을 수 있으면 그쪽이 더 조용합니다.

### 4.4 `failsafe_mode` — DCS가 죽었을 때 쓰기를 유지할 것인가

etcd가 전체적으로 장애가 나면, 살아 있는 리더도 리더 락을 갱신할 수 없습니다. 이때 Patroni는 기본적으로 "네트워크 분할을 가정"하고 리더를 강등합니다. 그러면 PostgreSQL은 멀쩡한데 쓰기만 멈추는 상태가 됩니다. `failsafe_mode`는 이 경우를 위한 선택지입니다(기본 `false`).

동작은 이렇습니다.

- DCS에 영구 키 `/failsafe`가 생기고, 현재 리더가 클러스터의 모든 멤버 목록을 유지합니다.
- 리더 락 갱신이 **버전·값·인덱스 불일치가 아닌 이유**(DCS 연결 불가 등)로 실패하면, 리더는 `/failsafe`에 있는 모든 멤버의 REST API에 `POST /failsafe`를 보냅니다.
- **모든** 멤버가 응답하면 리더는 PostgreSQL을 primary로 유지합니다. 한 명이라도 응답하지 않으면 강등합니다.
- 복제본들은 들어오는 `POST /failsafe`를 "리더가 살아 있다"는 신호로 받아 `ttl`초 동안 캐시합니다.
- 리더 경쟁에 참여하려면 `/failsafe`에 자기가 있어야 합니다. `/failsafe`에 없는 새로 만든 멤버는 DCS가 없을 때 승격할 수 없습니다.

왜 과반이 아니라 **전원**일까요. 문서의 설명이 정확합니다. etcd 멤버는 AZ에 고르게 배치되지만 Patroni 노드는 그런 강제가 없고, 분할된 네트워크의 "진 쪽"에 Patroni 과반(리더 포함)이 있고 "이긴 쪽"에 소수가 있을 수 있습니다. 과반만 확인하면 리더가 자기 편 과반을 보고 계속 쓰겠다고 결정해 버리지만, 실제로는 소수 쪽에 새 리더가 설 수 있는 경우가 있습니다. 전원 확인은 이 경우까지 걸러 냅니다.

`failsafe_mode`는 트레이드오프가 있습니다.

- **켜는 쪽**: etcd 장애 중에도 리더가 살아 있고 모든 노드 네트워크가 연결되어 있으면 쓰기가 계속됩니다. 대신 DCS가 죽은 동안에는 페일오버도 불가능하고, 멤버 하나라도 응답하지 않으면(노드 종료 포함) 리더는 DCS가 복구될 때까지 강등된 채로 남습니다. `failsafe_mode`를 켜기 전에 모든 멤버를 최신 Patroni로 올려야 합니다(문서 요구).
- **끄는 쪽**: DCS 장애가 곧 쓰기 중단입니다. etcd를 Patroni 전용으로 3대 이상 두면 이 확률이 낮다고 Patroni 문서는 말하지만, "DCS가 죽으면 DB도 멈춘다"는 의존성을 받아들이는 것입니다.

5.0.0은 etcd3 인증 오류(예: 비밀번호 만료·인증서 문제)를 DCS 장애로 취급해 `failsafe_mode`가 동작하게 했고, `patroni_failsafe_mode_enabled`·`patroni_failsafe_member` Prometheus 메트릭을 추가했습니다. `failsafe_mode`가 켜져 있는데 이 지표가 0에서 1로 바뀌었다면 지금 DCS 장애를 우회 중이라는 뜻입니다.

### 4.5 Patroni 5.0.0 사이트 인지 모드(`site`)

여러 사이트(AZ·리전)에 걸친 클러스터에서 "자동 페일오버는 되지만 되도록 원래 사이트에서" 하고 싶을 때 5.0.0의 사이트 인지 모드를 씁니다. 모든 멤버에 `site`(또는 환경변수 `PATRONI_SITE`)를 같은 값으로 지정하면, Patroni는 사이트를 승격·복제 소스 선택·동기 후보 선택에 반영합니다.

- **자동 페일오버**: 표준 건강 검사(WAL 위치, `nofailover`, `maximum_lag_on_failover`, Watchdog 등)를 먼저 통과한 후보 중 가장 앞선 그룹이 **이전 리더의 사이트**에 있으면 그 사이트 멤버만 리더 경쟁에 나서고, 없으면 다른 사이트로 교차 페일오버합니다. 사이트 선호는 **WAL 위치를 이기지 못합니다**. 다른 사이트 노드가 더 많은 WAL을 받았으면 데이터 손실을 줄이기 위해 그 노드가 승격됩니다. 동률 후보들 사이에서는 사이트 필터 뒤에 `failover_priority`를 비교합니다.
- **복제 소스 선택**: 부트스트랩·`patronictl reinit` 때 같은 사이트의 `clonefrom` 멤버를 우선하고, 없으면 같은 사이트의 리더, 그것도 없으면 전체 클러스터로 넓힙니다.
- **수동 스위치오버**: `patronictl switchover --site dc2` 또는 `POST /switchover`의 `"site"` 필드로 "dc2의 아무 건강한 멤버"로 넘길 수 있습니다. `--candidate`와 `--site`는 동시에 쓸 수 없고, 요청 본문에 `candidate`가 있으면 `site`는 무시됩니다. `patronictl failover --site`는 대화형 프롬프트의 후보를 좁힐 뿐이고 failover는 여전히 명시적 후보가 필요합니다. 동기 모드에서는 동기 보조만 승격할 수 있으므로 요청한 사이트에 동기 보조가 있어야 합니다.
- **교차 사이트 동기 복제**: 동적 설정 `synchronous_cross_site`로 `any`(기본) / `local_only` / `remote_only` / `prefer_local` / `prefer_remote` / `balanced` 중 선택합니다. `local_only`는 같은 사이트 복제본만 동기 확인에 참여시키므로, 같은 사이트에 보조가 없으면 비동기로 떨어지고 `synchronous_mode_strict`면 쓰기가 막힙니다. `balanced`는 사이트별로 라운드로빈으로 고르지만 쿼럼 모드에서 "확인이 서로 다른 사이트에서 온다"는 것까지 보장하지는 않습니다.

설정 시 주의할 점이 문서에 명시되어 있습니다. `site`는 **모든 멤버에 설정하거나 아예 모든 멤버에 설정하지 않아야** 합니다. 일부만 `site`가 있으면 그 노드들은 다른 멤버의 "같은 사이트"로 취급되지 않아 승격·복제 소스·동기 후보에서 예측하기 어렵게 빠지고, 리더에 `site`가 없으면 `synchronous_cross_site`가 무시됩니다. 또한 5.0.0 미만 노드가 섞인 상태에서 `site`를 쓰면 안 되고(5.0.0 업그레이드 경고), `site` 변경은 Patroni 재시작이 필요합니다.

### 4.6 Split-Brain을 의심할 때 확인할 것

| 확인 | 정상 | Split-Brain 의심 신호 |
|---|---|---|
| `patronictl list` | 노드 하나만 `Leader`(승격 중이면 `promoted`) | 두 노드가 각각 자기가 리더라고 보이거나, 아무도 리더가 아님 |
| 각 노드 `SELECT pg_is_in_recovery()` | 리더만 `false` | 두 노드 모두 `false` |
| etcd `etcdctl get --prefix /pg/pg-prod/leader` | 키가 하나, 값이 한 노드 | 키가 없는데 두 노드가 쓰기를 받음(= lease 없이 쓰는 중) |
| 각 노드 `pg_stat_replication` | 리더에 송신자들이 보임, 보조에 WAL stream 수신 | 두 노드의 타임라인 번호가 다름 |
| Watchdog 활성화 로그 | 리더에서 활성화 성공 로그 | `mode: required`인데 활성화 실패 로그 |
| `dmesg` | — | softdog가 호스트를 리셋한 기록 |

의심되는 상황에서 가장 먼저 할 일은 **두 노드 중 하나를 쓰기 경로에서 빼는 것**입니다. HAProxy 백엔드에서 제외하거나 방화벽으로 5432를 막고, 어느 노드가 리더 락을 가지고 있는지 etcd에서 확인한 뒤 나머지 한쪽을 `pg_rewind`·재구축으로 되돌립니다.

## 5. 트래픽 라우팅과 운영 설정 — Patroni REST API, HAProxy, PgBouncer, Kubernetes 프로브

### 5.1 Patroni REST API 헬스 체크 엔드포인트

Patroni는 각 노드의 8008 포트(설정 값)에서 REST API를 엽니다. HAProxy·Kubernetes·모니터링이 "이 노드가 지금 어떤 역할을 안전하게 받을 수 있는가"를 묻는 창구입니다. 5.0.0 문서 기준으로 정리했습니다.

| 엔드포인트 | 200을 주는 조건 | 쓰임 |
|---|---|---|
| `/`, `/primary`, `/read-write` | 리더 락을 가진 primary로 실행 중 | 쓰기 백엔드 헬스 체크 |
| `/leader` | 리더 락을 가짐(primary인지 standby_leader인지 무관) | 리더 락 보유 여부 확인 |
| `/standby-leader` | 대기 클러스터의 리더 | 재해 복구 사이트 |
| `/replica` | 상태 `running`, 역할 replica, `noloadbalance` 태그 아님 | 읽기 백엔드 기본 체크 |
| `/replica?lag=1MB` | 위 조건 + 리더 대비 랙이 지정 값 미만 | 읽기 백엔드 랙 제한 |
| `/read-only` | replica이거나 primary | 읽기 전용 트래픽(승격 중에도 허용) |
| `/sync`(`/synchronous`) | 동기 보조로 실행 중 | 동기 보조로만 라우팅 |
| `/async`(`/asynchronous`) | 비동기 보조로 실행 중, `?lag=` 지원 | 비동기 읽기 백엔드 |
| `/quorum` | 리더의 `synchronous_standby_names`에 쿼럼 노드로 있음 | 쿼럼 동기 후보 |
| `/readiness?lag=&mode=apply\|write` | 리더이거나, PG가 살아 있고 복제 중이며 랙이 허용 범위 | Kubernetes `readinessProbe` |
| `/liveness` | HA 루프가 정상(마지막 루프가 primary는 `ttl`, replica는 `2×ttl` 이내) | Kubernetes `livenessProbe` |
| `/health` | PostgreSQL이 실행 중이기만 하면 200 | **라우팅·liveness에 쓰지 말 것** |
| `/patroni` | 노드 상태 JSON(리더 경쟁용과 같은 문서) | 모니터링·디버깅 |
| `/metrics` | Prometheus 형식 | `patroni_failover_priority`(5.0), `patroni_failsafe_*`, REST 인증서 만료 등 |

여기서 실수하기 쉬운 것이 두 가지입니다.

- **`/health`를 HAProxy 라우팅에 쓰면 안 됩니다.** `/health`는 PostgreSQL이 실행 중인지만 봅니다. 보조 서버도 200, 승격 직후 아직 복구 중인 노드도, 리더 락이 없는 노드도 200입니다. 이를 쓰기 백엔드에 붙이면 트래픽이 복제본으로 가 모든 쓰기가 `cannot execute INSERT in a read-only transaction`으로 실패합니다. `/primary`(쓰기)와 `/replica`(읽기)를 쓰세요.
- **`/liveness`를 쓰기 라우팅에 쓰지도, `/readiness`를 liveness에 쓰지도 마세요.** `/liveness`는 "Patroni 루프가 돌고 있는가"만 봅니다. PostgreSQL이 멈췄어도 루프가 돌면 200일 수 있습니다(그 경우 Patroni가 재시작을 시도함). 반대로 `/readiness`는 랙이 크면 503이 되는데, 이걸 liveness로 쓰면 뒤처진 복제본을 재시작해 더 나쁜 루프를 만듭니다.

5.0.0은 `/replica`·`/read-only`·`/sync`·`/async`·`/quorum`에 `replication_state=<상태>` 필터를 추가했습니다. 예를 들어 `GET /replica?replication_state=streaming`은 스트리밍이 끊기고 아카이브 복구 중(`in archive recovery`)인 보조를 백엔드에서 뺍니다. `/readiness`의 `lag` 기본값은 `maximum_lag_on_failover`, `mode`는 `apply`(재생 완료 기준)이고, `mode=write`는 WAL을 받기만 해도 200을 돌려줍니다. 읽기 트래픽이 "내가 쓴 값을 읽는" 요구를 만족하려면 `apply`로 두는 편이 안전합니다.

### 5.2 HAProxy 설정 — primary와 replica 백엔드 분리

Patroni가 제공하는 공식 `haproxy.cfg`는 `option httpchk`, `http-check expect status 200`, `default-server inter 3s fall 3 rise 2 on-marked-down shutdown-sessions`, `server ... check port 8008`을 씁니다. 여기에 primary/replica 분리를 더한 실무형 예시입니다.

```haproxy
global
    maxconn 1000

defaults
    log global
    mode tcp
    retries 2
    timeout client 30m
    timeout connect 4s
    timeout server 30m
    timeout check 5s

listen stats
    mode http
    bind *:7000
    stats enable
    stats uri /

# 쓰기: Patroni REST /primary가 200인 노드만
listen postgres-primary
    bind *:5000
    option httpchk
    http-check send meth GET uri /primary ver HTTP/1.1 hdr Host localhost
    http-check expect status 200
    default-server inter 3s fall 3 rise 2 on-marked-down shutdown-sessions
    server pg-node-0 10.0.1.10:5432 maxconn 100 check port 8008
    server pg-node-1 10.0.1.11:5432 maxconn 100 check port 8008
    server pg-node-2 10.0.1.12:5432 maxconn 100 check port 8008

# 읽기: /replica?lag=1MB, 스트리밍 중인 복제본만
listen postgres-read
    bind *:5001
    option httpchk
    http-check send meth GET uri "/replica?lag=1MB&replication_state=streaming" ver HTTP/1.1 hdr Host localhost
    http-check expect status 200
    default-server inter 3s fall 3 rise 2 on-marked-down shutdown-sessions
    server pg-node-0 10.0.1.10:5432 maxconn 100 check port 8008
    server pg-node-1 10.0.1.11:5432 maxconn 100 check port 8008
    server pg-node-2 10.0.1.12:5432 maxconn 100 check port 8008
```

포인트는 다음과 같습니다.

- `on-marked-down shutdown-sessions`가 없으면 노드가 헬스 체크에서 빠져도 **이미 맺어진 커넥션은 살아 있어** 강등된 노드로 계속 쿼리가 갑니다. Patroni 공식 예시도 이 옵션을 꼭 넣습니다. 강등 시점에 세션을 끊어 재연결을 새 리더로 유도합니다.
- 헬스 체크는 `check port 8008`으로 PostgreSQL 포트가 아니라 Patroni REST 포트를 봅니다. HAProxy에서 `option pgsql-check`로 5432를 직접 보면 "PostgreSQL이 살아 있는가"만 알 뿐 "리더인가"를 모릅니다.
- `timeout client`/`server` 30분은 유휴 커넥션 유지용입니다. 애플리케이션이 트랜잭션을 열어 둔 채 오래 있는 워크로드라면 더 길게, 아니라면 `idle_client_timeout`과 서버 `statement_timeout`·`idle_in_transaction_session_timeout`으로 짧게 가져가는 편이 낫습니다([타임아웃 글](/posts/timeout-and-connection-pool-design/)).
- 체크 간격 `inter 3s fall 3 rise 2`는 "약 9초 연속 실패하면 빼고, 6초 성공하면 되돌린다"는 뜻입니다. `ttl` 30초·페일오버 10~20초보다 짧아야 새 리더로의 전환이 느려지지 않습니다.
- 읽기 백엔드에 primary도 포함하고 싶으면 `/read-only?lag=...`를 쓰고, `/read-only`는 primary에서 0 랙으로 계산됩니다.

### 5.3 PgBouncer와 함께 놓을 때

트래픽 경로는 앱 → PgBouncer → HAProxy → PostgreSQL이든, 앱 → HAProxy → PgBouncer(노드별) → PostgreSQL이든 둘 다 가능합니다. 중요한 것은 **헬스 체크가 PgBouncer를 통과하지 않는다**는 점입니다. HAProxy의 `check port 8008`은 PostgreSQL 호스트의 Patroni REST로 직접 가므로, PgBouncer를 앞에 두어도 라우팅 판단은 영향받지 않습니다. PgBouncer를 HAProxy 뒤에 둔다면 쓰기·읽기 pool을 분리하고 `pool_mode = transaction`을 쓸 때의 제약(SET·세션 advisory lock·`LISTEN`·PREPARE 등)을 지켜야 합니다. PgBouncer 1.26.2의 CVE 10건과 `max_prepared_statements`·`RECONNECT`·prepared statement 함정은 [Read/Write 분리 글](/posts/database-read-write-split-pgbouncer-design/)에 정리해 두었습니다.

애플리케이션 쪽에서는 PgJDBC multi-host URL의 `targetServerType=primary`(쓰기) / `targetServerType=secondary`(읽기) / `loadBalanceHosts=true`로 HAProxy·DNS 장애를 우회할 수 있습니다. 다만 PgJDBC가 직접 호스트를 고르는 경로와 HAProxy 라우팅이 중첩되면 장애 조치 중 오래된 커넥션을 더 오래 붙잡을 수 있으니, "진입점은 HAProxy 하나, 앱은 HAProxy만 본다"를 기본으로 하고 multi-host는 HAProxy 자체가 이중화일 때만 씁니다.

### 5.4 Kubernetes 프로브

Patroni 문서의 기본 예시는 8008 포트의 `/readiness`와 `/liveness`를 씁니다.

```yaml
readinessProbe:
  httpGet:
    scheme: HTTP
    path: /readiness
    port: 8008
  initialDelaySeconds: 3
  periodSeconds: 10
  timeoutSeconds: 5
  successThreshold: 1
  failureThreshold: 3
livenessProbe:
  httpGet:
    scheme: HTTP
    path: /liveness
    port: 8008
  initialDelaySeconds: 3
  periodSeconds: 10
  timeoutSeconds: 5
  successThreshold: 1
  failureThreshold: 3
```

- `/readiness`는 "리더이거나, PG가 살아 있고 복제 중이며 `maximum_lag_on_failover` 이내"일 때만 200입니다. 그래서 새로 뜬 Pod는 리더를 따라잡아야 Ready가 되고, PodDisruptionBudget과 함께 쓰면 롤링 재시작 때 리더를 너무 일찍 내리지 않게 됩니다. 뒤처진 복제본이 읽기 트래픽을 받지 않게도 해 줍니다.
- `/liveness`는 `initialDelaySeconds: 3`·`periodSeconds: 10`·`failureThreshold: 3`이면 약 30초 안에 실패하기 시작합니다. `ttl` 30초 시점에 리더 키가 만료되는 것과 맞물려 "Patroni가 죽은 노드"를 kubelet이 재시작합니다.
- 프로브가 파드 안의 PostgreSQL을 재시작하는 것과 Patroni가 승격·강등하는 것은 별개 동작입니다. liveness 실패로 컨테이너가 재시작되면 `/dev/watchdog`(컨테이너에서는 보통 쓸 수 없음) 대신 Kubernetes가 펜싱 역할을 합니다.
- 프로브 설정 자체와 OOM·CPU 스로틀링·PDB는 [쿠버네티스 Probe와 리소스 제한](/posts/k8s-probes-and-resources-design/)에 따로 정리했습니다. Patroni를 직접 운영하지 않고 CloudNativePG 같은 오퍼레이터를 쓴다면 그 안에 Patroni가 들어가 있으므로, 이 글의 타이밍·동기 모드·failsafe·watchdog 개념은 그대로 적용됩니다. 백업·PITR과 CloudNativePG 1.31.0의 변경은 [PostgreSQL 백업·PITR 글](/posts/postgresql-backup-pitr-dr-design/)에 있습니다.

### 5.5 무엇을 모니터링할 것인가

| 신호 | 어디서 | 왜 |
|---|---|---|
| `patronictl list`의 Role·State·Lag in MB | 1분 주기 스크립트 또는 exporter | `promoted`에 오래 머무는 노드, 리더 없음, 랙 급증 |
| `/primary`·`/replica` 응답 코드 | HAProxy stats, Blackbox exporter | 라우팅 가능한 노드 수가 기대와 다른지 |
| `patronictl failover` 로그·승격 이벤트 | Patroni 로그, `patroni_primary_...` 메트릭 | 잦은 페일오버(네트워크·etcd 지연·watchdog 문제) |
| etcd `etcd_server_leader_changes_seen_total`, `etcd_disk_wal_fsync_duration_seconds`, DB 크기 | etcd `/metrics` | etcd 리더 변경·디스크 지연이 Patroni 강등으로 이어짐 |
| `patroni_failsafe_mode_enabled`, `patroni_failsafe_member`(5.0) | Patroni `/metrics` | DCS 장애 우회 중인지 |
| `patroni_restapi_certificate_expiry`(5.0) | Patroni `/metrics` | REST API TLS 인증서 만료 |
| `pg_stat_replication`의 `write_lag`·`flush_lag`·`replay_lag` | PostgreSQL | 동기 모드에서 커밋 지연 원인 |
| `pg_replication_slots.wal_status`·`safe_wal_size` | PostgreSQL | 슬롯 WAL 폭주로 주 서버 디스크가 차는지 |
| Watchdog 활성화/리셋 로그 | `dmesg`, Patroni 로그 | watchdog이 실제로 켜졌는지 |

랙과 가용성 목표는 [SLO·알림 설계](/posts/slo-alerting-burn-rate-alertmanager-design/)의 번 레이트 알림과 연결해, 페일오버 1회는 기록하되 알림은 "5분 내 2회 이상"처럼 소진율로 잡는 편이 좋습니다. 복제본 읽기 일관성이 깨지는지 여부는 [부하 테스트 설계](/posts/load-testing-k6-gatling-design/) 같은 시나리오로 장애 조치 중 트래픽을 흘려 보며 확인할 수 있습니다.

## 6. Patroni 5.0·etcd 3.7 업그레이드 체크리스트 & 실무 장애 대응 체크리스트 12항목

### 6.1 Patroni 4.x → 5.0.0 업그레이드 순서

Patroni 5.0.0 릴리스 노트의 경고가 곧 업그레이드 절차입니다.

1. **모든 멤버를 5.0.0으로 먼저 올립니다.** 그 전에는 `site`를 설정하지 말고, Citus를 쓴다면 `citus.database`를 `citus.databases`로 바꾸지 말아야 합니다. 구버전 멤버는 `database` 없는 Citus 섹션을 거부하고 조용히 Citus를 끄며 DCS 키까지 바꿉니다.
2. **ZooKeeper X.509 ACL 주체 이름에 콜론이 있으면 `x509:` 접두사를 붙입니다.** 없으면 첫 콜론 앞부분이 스킴으로 해석되어 ZooKeeper가 ACL을 거부하고 znode 생성이 막힙니다.
3. **strict 동기 모드 동작 확인**: `synchronous_mode_strict`에서 `*` 폴백이 없어졌습니다. 보조가 모두 끊겼을 때 커밋이 차단되는 것이 의도된 동작입니다. `nosync` 보조나 `pg_receivewal --synchronous`에 기대 동기를 만족시키던 구성이 있었다면 더 이상 만족하지 못합니다. 또 `name: __patroni_strict_sync_replica_placeholder__`를 쓰는 노드가 있으면 시작이 거부됩니다.
4. **PG 17+ 논리 슬롯 정리 주의**: 업그레이드 후 첫 HA 사이클에서 스탠바이의 비활성·비임시 논리 슬롯 중 `failover=true`·`synced=false`인 것이 자동으로 삭제될 수 있습니다. 활성 슬롯은 지우지 않지만 `ignore_slots`와 pause 모드도 무시합니다. CDC·논리 복제 슬롯을 스탠바이에 직접 관리하고 있었다면 업그레이드 전에 확인해야 합니다([CDC 글](/posts/cdc-debezium-postgresql-production-design/)).
5. **`promoted` 표시**: 승격 직후 `/cluster`와 `patronictl list`가 `leader` 대신 `promoted`를 반환합니다. 대시보드·자동화가 Role 문자열을 파싱한다면 이 값을 추가해야 합니다.
6. **`site` 설정 시 재시작 필요**: 업그레이드가 끝난 뒤 모든 멤버에 `site`를 넣고 Patroni를 재시작합니다. 동적 설정이 아니라 로컬 YAML/환경변수라 reload로는 반영되지 않습니다.
7. **새 동적 설정 검토**: `primary_race_backoff`(기본 0), `synchronous_cross_site`(기본 `any`), `manage_synchronized_standby_slots`(기본 false, `synchronous_mode` + `use_slots` 필요), `postgresql.rewind`·`postgresql.basebackup`의 `progress` 옵션.
8. **역할별 설정**: `parameters_primary`·`pg_hba_replica`·`pg_hosts_standby_leader`처럼 `_primary`/`_replica`/`_standby_leader` 접미사로 역할별 설정을 덮어쓸 수 있습니다. `parameters`는 개별 항목 덮어쓰기, `pg_hba`/`pg_ident`/`pg_hosts`는 **전체 교체**입니다. 다른 설정에 붙인 접미사는 무시됩니다.
9. **failsafe 메트릭**: `patroni_failsafe_mode_enabled`·`patroni_failsafe_member`가 추가되었으니 알림 규칙에 연결합니다.
10. **Patroni 4.1.6/4.0.12(2026-12-14)의 PG 19 호환**: PG 19로 업그레이드하려면 최소 이 버전이 필요합니다. `pg_hosts.conf`를 `postgresql.pg_hosts`로 관리하고, PG 19의 `CHECKPOINT (FLUSH_UNLOGGED)`·보조 백엔드 처리·`pg_waldump` LSN 파싱·`pg_stat_get_recovery()`로 스탠바이 타임라인 감지가 들어 있습니다.

### 6.2 etcd 3.7.5 업그레이드 체크리스트

1. 세 줄(3.7.5·3.6.18·3.5.37) 모두 RBAC `range_end` 우회와 rafthttp 타임아웃 문제를 고쳤으니, 쓰는 줄의 릴리스로 올리고 다시 넘어가기(rolling restart)를 합니다.
2. etcd 3.7로 올린다면 **v2 API 제거**를 확인합니다. `etcdctl v2` 명령, v2 discovery, v2 클라이언트를 쓰는 스크립트가 없는지 봅니다. Patroni는 `etcd3` 섹션이면 됩니다.
3. etcd에서 Patroni 전용 계정을 `username`/`password`로 쓰고 있다면, RBAC 패치 전에는 그 계정의 키 범위가 실질적 보안 경계가 아니었을 수 있으니 etcd 감사 로그·액세스 범위를 점검합니다.
4. 멤버별로 `etcdctl endpoint health`·`endpoint status`를 확인하고, `etcd_server_leader_changes_seen_total`·WAL fsync 지연을 업그레이드 전후로 비교합니다.
5. etcd 데이터 디렉터리 스냅샷을 먼저 떠 둡니다(`etcdctl snapshot save`). Patroni 클러스터는 스냅샷 없이도 다시 만들 수 있지만, 업그레이드 실패 시 원복이 느려집니다.
6. Patroni의 etcd3 TLS 설정을 열어 두었다면 5.0.0의 `verify`·`verify_hostname`이 기존 동작(클라이언트 기본값)을 유지하는지 확인하고, 필요하면 명시적으로 설정합니다.
7. etcd 멤버를 옮기거나 재구축할 때는 Patroni 클러스터를 pause하지 말고, lease가 유지되도록 etcd 쿼럼을 한 번에 깨지 않게 합니다.

### 6.3 PostgreSQL 19로 올릴 때 함께 볼 것

- **데이터 체크섬**: PostgreSQL 18부터 `initdb` 기본이 체크섬 ON입니다. `pg_upgrade`는 클러스터 간 체크섬 설정이 같아야 하므로, 17 이하에서 체크섬 없이 만든 클러스터를 18/19로 업그레이드할 때는 `pg_upgrade` 전에 `pg_checksums --enable`(오프라인)이나 `--no-data-checksums`로 새 클러스터를 만드는 선택이 필요합니다. 체크섬이 있으면 `pg_rewind`를 쓸 수 있어 HA 재참여에도 좋습니다.
- **Patroni 4.1.6 이상**: PG 19 GUC 검증, `pg_hosts.conf` 관리, `pg_stat_get_recovery()` 타임라인 감지가 들어간 버전이어야 PG 19에서 안전합니다.
- **업그레이드 전 백업**: 논리 슬롯·물리 슬롯·복구 지점은 [PostgreSQL 백업·PITR 글](/posts/postgresql-backup-pitr-dr-design/)의 절차로 미리 검증하고, `pg_upgrade`는 스탠바이와 함께 올리는 순서를 문서화합니다.
- **스키마 변경 잠금**: 업그레이드와 별개로, HA 중에도 `ALTER TABLE`은 [무중단 스키마 마이그레이션](/posts/zero-downtime-schema-migration/) 규칙을 지켜야 리더 교체와 겹쳐도 락 대기가 길어지지 않습니다.

### 6.4 증상별 장애 대응

| 증상 | 원인 후보 | 대응 |
|---|---|---|
| 쓰기가 갑자기 멈추고 `INSERT`가 대기 | `synchronous_mode_strict`에서 동기 보조 없음, `synchronous_cross_site` 필터, 보조 `nosync` | `patronictl list`·`/sync` 확인, `synchronous_standby_names`가 placeholder인지, 보조 스트리밍·태그 확인 |
| `patronictl list`에 리더가 없음 | etcd 쿼럼 상실, `failsafe_mode`로 리더가 강등됨, lease 갱신 실패 | etcd `endpoint health`, 리더 로그의 retry·failsafe 메시지, 네트워크 확인 |
| 승격 직후 Role이 `promoted`에서 안 바뀜 | PostgreSQL 승격 실패·복구 지연, `restore_command` 대기 | 새 리더 PostgreSQL 로그, `pg_is_in_recovery()`, 동기 보조 부족 |
| 옛 리더가 복귀하지 못함 | `pg_rewind` 조건 미충족(체크섬·`wal_log_hints` 없음), 필요한 WAL 없음 | Patroni `DEBUG` 로그의 rewind 불가 사유, `pg_rewind -c` 또는 `pg_basebackup` 재구축 |
| `requested timeline ... is not in the WAL archive` | 타깃 타임라인 이력이 끊김 | 아카이브에서 WAL 복원, 또는 재구축 |
| 복제본이 계속 뒤처짐 | 네트워크·디스크·`max_wal_senders` 포화, `hot_standby_feedback`로 bloat | `pg_stat_replication`의 lag, `pg_stat_activity`의 recovery conflict, [VACUUM 글](/posts/postgresql-vacuum-autovacuum-tuning/) |
| 페일오버가 반복됨 | etcd 지연, Watchdog 오작동, `loop_wait`·`ttl` 불균형, 네트워크 지터 | etcd 지표, Patroni 로그, `loop_wait + 2 × retry_timeout ≤ ttl` 재확인 |
| 쓰기 라우팅이 복제본으로 감 | HAProxy가 `/health`를 쓰거나 `check port` 미설정 | `/primary`로 변경, `check port 8008`, `on-marked-down shutdown-sessions` 확인 |
| `failsafe` 모드가 계속 켜짐 | etcd 장애 또는 멤버 한 대에 REST 단절 | etcd 복구, 8008 방화벽·REST 주소(`connect_address`) 확인 |
| Watchdog 리셋이 잦음 | `safety_margin: -1`·짧은 `ttl`·긴 `loop_wait`, 호스트 과부하 | 시간 예산 재계산, `soft_noboot=1`로 테스트 후 조정 |

### 6.5 실무 체크리스트 12항목

1. PostgreSQL은 최소 3대, Patroni 3개, etcd는 3대 이상 홀수로 서로 다른 장애 도메인에 배치했다.
2. `ttl`·`loop_wait`·`retry_timeout`가 `loop_wait + 2 × retry_timeout ≤ ttl`을 만족한다(기본 10 + 20 ≤ 30).
3. RPO 요구에 맞춰 `synchronous_mode`(`on`/`quorum`)와 `synchronous_node_count`를 정하고, "보조 0대일 때 쓰기를 막을지"(`synchronous_mode_strict`)를 명시적으로 결정했다.
4. Patroni 5.0.0에서 strict 모드 센티넬 `__patroni_strict_sync_replica_placeholder__`를 노드 이름으로 쓰지 않았고, `nosync`·외부 수신자에 기대는 동기 구성이 없는지 확인했다.
5. `use_pg_rewind: true`이고, 모든 클러스터가 데이터 체크섬(PG 18+ `initdb` 기본) 또는 `wal_log_hints = on`을 갖췄다.
6. Watchdog은 `mode: required`·`/dev/watchdog`·`safety_margin`으로 켰고, `softdog` 활성화와 `ttl` 예산(`ttl - safety_margin - loop_wait`)을 검증했다.
7. `failsafe_mode`를 켤지 결정하고, 켰다면 모든 멤버의 Patroni를 5.0으로 올렸으며 `/failsafe`·`patroni_failsafe_*` 메트릭을 모니터링한다.
8. 사이트 인지 모드 `site`는 전 멤버에 동일하게 설정했고(또는 전혀 안 했고), `synchronous_cross_site`의 폴백·strict 동작을 이해했다.
9. HAProxy는 `/primary`(쓰기)와 `/replica?lag=...&replication_state=streaming`(읽기)을 쓰고, `check port 8008`·`on-marked-down shutdown-sessions`를 넣었다. `/health`는 라우팅에 쓰지 않는다.
10. Kubernetes 환경이면 `/readiness`·`/liveness` 프로브와 PDB를 설정했고, `promoted` 역할과 `ttl`에 맞는 `failureThreshold`를 검토했다.
11. etcd는 3.7.5/3.6.18/3.5.37 이상으로 올려 RBAC `range_end` 우회와 rafthttp 타임아웃 수정을 반영했고, v2 API 제거를 확인했다.
12. `patronictl list`·`/metrics`·etcd 지표·watchdog 로그를 잇는 모니터링과, 증상별 대응표(6.4절)를 온콜 문서에 넣었다.

### 6.6 마무리

PostgreSQL HA는 "복제 두 대 띄우기"가 아니라 **합의된 리더 하나, 그 리더가 죽었을 때의 승격 순서, 그리고 옛 리더가 계속 쓰지 못하게 하는 시간 예산**을 설계하는 일입니다. Patroni 5.0.0은 strict 동기의 `*` 폴백을 센티넬로 바꾸고, 사이트 인지 승격과 `manage_synchronized_standby_slots`를 더해 멀티 사이트·CDC가 섞인 클러스터를 다루기 쉬워졌습니다. etcd 3.7.5는 Patroni DCS를 겨냥할 수 있는 RBAC 범위 우회를 닫았습니다. 그래서 순서는 늘 같습니다 — **타이밍 부등식 → 복제·동기 모드 → etcd와 리더 락 → Watchdog·failsafe → 라우팅·프로브 → 업그레이드·장애 대응표**.

[PostgreSQL 19](/posts/postgresql-19/)의 새 기능, [백업·PITR](/posts/postgresql-backup-pitr-dr-design/)의 복구 훈련, [Read/Write 분리와 PgBouncer](/posts/database-read-write-split-pgbouncer-design/)의 복제 지연 처리, [CDC·Debezium](/posts/cdc-debezium-postgresql-production-design/)의 슬롯 failover, [분산 락](/posts/distributed-lock-design/)의 etcd revision·fencing 개념과 함께 놓으면, 장애가 나도 "어느 노드가 진짜 리더였는지"를 데이터로 설명할 수 있는 클러스터가 됩니다.
