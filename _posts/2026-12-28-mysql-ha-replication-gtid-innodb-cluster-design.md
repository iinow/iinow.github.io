---
layout: post
title: "MySQL 8.4·9.7 고가용성(HA)과 복제 실무 설계 — GTID, Semi-Sync, InnoDB Cluster, Router·ProxySQL까지"
summary: "MySQL 8.4.13.1·9.7.4.1 LTS 기준으로 GTID·Semi-Sync·병렬 복제·Clone, InnoDB Cluster와 Router·ProxySQL·Orchestrator 비교, 장애 조치 30초의 내역과 Split-Brain 방어, 운영 체크리스트 12항목을 정리."
image: /img/og/mysql-ha-replication-gtid-innodb-cluster-design.png
image_alt: "MySQL 8.4·9.7 고가용성(HA)과 복제 실무 설계 — GTID, Semi-Sync, InnoDB Cluster, Router·ProxySQL까지"
category: 개발
lang: ko
ref: mysql-ha-replication-gtid-innodb-cluster-design
---

<dl class="facts">
  <div><dt>MySQL 8.4 LTS</dt><dd class="long">8.4.13.1</dd></div>
  <div><dt>MySQL 9.7 LTS</dt><dd class="long">9.7.4.1</dd></div>
  <div><dt>expelTimeout 기본</dt><dd>5<small>초</small></dd></div>
  <div><dt>실측 장애 조치</dt><dd class="long">24~31<small>초</small></dd></div>
</dl>

레플리카를 한 대 붙여 두면 "고가용성"이 생길 것 같지만, 비동기 복제는 바이너리 로그를 보내고 재생할 뿐입니다. 주 서버가 멈추는 순간 누가 새 주 서버가 될지, 클라이언트가 그 사실을 언제 알게 될지, 멈춘 주 서버가 돌아왔을 때 이미 다른 노드가 주 서버가 되어 있다면 그 쓰기를 어떻게 막을지는 복제 바깥의 문제입니다. MySQL에서는 이 결정을 **Group Replication(합의)** 과 **MySQL Router·ProxySQL(라우팅)**, 또는 **Orchestrator(토폴로지 관리)** 가 나눠 맡습니다.

숫자 하나로 감을 잡아 보겠습니다. 2026년 12월 공개된 3노드 InnoDB Cluster 실측에서, 기본 설정(MySQL 8.4.13, Router 8.4.10)의 PRIMARY를 동결했을 때 쓰기는 **24~31초** 멈췄고, 그중 9건은 그룹이 이미 새 PRIMARY를 뽑은 뒤에 실패한 쓰기였습니다. 설정 두 개(`expelTimeout=0`, Router `connect_timeout=1`)를 바꾸면 같은 조건에서 **약 7.5초**까지 줄어듭니다. 다만 그 설정에는 "6초짜리 네트워크 순단에도 멤버가 추방된다"는 대가가 붙습니다. 이 글은 그 30초가 어디서 나오고, 무엇을 바꿀 수 있으며, 무엇을 바꾸면 안 되는지를 기준으로 MySQL HA 설계를 정리합니다.

기준 버전은 **MySQL 8.4.13.1 LTS**(2026-11-24)와 **MySQL 9.7.4.1 LTS**(2026-11-24), **MySQL Router 26.10.0**, **MySQL Shell 26.10.0.1**, **ProxySQL 3.0.13**(2026-11-28), **Orchestrator 4.32.1**(2026-11-20)입니다. 1장에서 2026년 말 버전 트랙과 11월 긴급 보안 패치를, 2장에서 GTID·Semi-Sync·병렬 복제·Clone을, 3장에서 InnoDB Cluster와 Group Replication 기본값을, 4장에서 Router·ProxySQL·Orchestrator를 비교하고, 5장에서 장애 조치 지연·Split-Brain·트러블슈팅을, 6장에서 InnoDB 튜닝과 운영 체크리스트 12항목을 다룹니다.

1. 2026년 말 MySQL 버전 지도와 HA에 영향을 주는 변경점 — 8.4·9.7 LTS, 26.10 Innovation, 11월 CSPU, 9.7이 Community Edition에 내려 준 컴포넌트
2. GTID·Semi-Sync·병렬 복제·Clone — 복제 평면 설계와 기본값
3. InnoDB Cluster와 Group Replication 설계 — 일관성 수준, 흐름 제어, 분산 복구, 제약
4. MySQL Router vs ProxySQL·Orchestrator — 트래픽 라우팅과 페일오버 비교
5. 장애 조치 지연·Split-Brain·트러블슈팅 — 30초의 내역과 ERROR 3100·1290
6. InnoDB 튜닝·모니터링·운영 체크리스트 12항목

복제 지연과 읽기/쓰기 분리의 애플리케이션 쪽 설계는 [DB Read/Write 분리와 PgBouncer 실무 설계](/posts/database-read-write-split-pgbouncer-design/), 다른 엔진의 같은 문제는 [PostgreSQL 고가용성과 자동 장애 조치 설계](/posts/postgresql-ha-patroni-replication-failover-design/), InnoDB 락과 데드락은 [MySQL InnoDB 락과 데드락 실무](/posts/mysql-innodb-locks-and-deadlocks/), 격리 수준은 [트랜잭션 격리와 MVCC](/posts/transaction-isolation-mvcc-design/), 무중단 스키마 변경은 [무중단 스키마 마이그레이션](/posts/zero-downtime-schema-migration/), 커넥션 풀과 타임아웃은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/), 종료 순서는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)에 이어 두었습니다.

## 1. 2026년 말 MySQL 버전 지도와 HA에 영향을 주는 변경점

### 1.1 지금 운영 중인 버전은 어디에 있나

2026년 10월 20일 릴리스와 11월 24일 긴급 보안 패치를 기준으로 보면, 지원 중인 라인은 세 개입니다. LTS인 **8.4**와 **9.7**, 그리고 Innovation 라인인 **26.10**입니다. 8.0은 2026년 4월에 Extended Support가 끝나 Oracle Sustaining Support만 남았고, Innovation 라인 26.7은 26.10이 나오면서 대체되었습니다.

| 라인 | GA · 최신 패치 (2026-12) | Premier / Extended | 비고 |
|---|---|---|---|
| MySQL 8.4 LTS | 2024-04-30 · 8.4.13.1 (2026-11-24) | 2029-04 / 2032-04 | `mysql_native_password` 기본 비활성 |
| MySQL 9.7 LTS | 2026-04-21 · 9.7.4.1 (2026-11-24) | 2031-04 / 2034-04 | 9.7.0에서 Enterprise 전용 복제 컴포넌트 4종을 CE로 이동 |
| MySQL 26.10 Innovation | 2026-10-20 · 26.10.0.1 (2026-11-24) | 다음 Innovation까지 | CalVer 트랙, Health Monitor CE 추가 |
| MySQL 8.0 | 2018-04 · 8.0.46 | 종료 (Premier 2025-04) | Extended 2026-04 종료, Sustaining Support만 |
| MySQL 26.7 Innovation | 2026-07-28 · 26.7.1 (2026-08-18) | 종료 | 26.10으로 대체 |

8.4의 Premier Support는 2029년 4월이니 당장 급해 보이지 않지만, 9.7 LTS가 나온 이상 신규 클러스터는 9.7로 가는 것이 자연스럽습니다. 9.7은 8.4보다 지원 기간이 2년 더 길고, 아래 1.3절에서 보듯 HA 운영에 필요했던 관찰성 컴포넌트가 Community Edition에 포함됩니다. 반대로 이미 8.4로 표준화된 조직이라면 9.7.4.1까지 올린 뒤 9.7 LTS로 넘어가는 경로가 안전합니다.

### 1.2 2026년 11월 CSPU — 서버 밖의 취약점이 더 컸다

Oracle은 2026-11-17에 11월 Critical Security Patch Update(CSPU)를 발표했고, MySQL 소스와 바이너리는 2026-11-24에 공개됐습니다. MySQL 관련 수정은 10건이며, 그중 셋은 계정 없이 네트워크로 악용할 수 있습니다.

| CVE | CVSS 3.1 | 구성 요소 | 프로토콜 | 영향 범위 |
|---|---|---|---|---|
| CVE-2026-115557 | 9.8 | MySQL Shell Core Client (내장 Python) | HTTP | MySQL Shell 26.10.0 |
| CVE-2026-114952 | 9.1 | MySQL Server 클라이언트 프로그램 | MySQL Protocol | 8.4.0~8.4.13, 9.7.0~9.7.4, 26.10 |
| CVE-2026-92392 | 8.1 | 패키징된 curl | HTTP/2 | 8.4.0~8.4.13, 9.7.0~9.7.4, 26.10 |
| 나머지 7건 | 2.5~7.2 | 서버(Replication·Optimizer·Logging·GIS 등) | MySQL Protocol | 인증된 계정 필요 |

여기서 흔히 인용되는 "최고 CVSS 9.1"은 **서버 쪽 기준**입니다. CSPU 전체에서 가장 높은 점수는 서버가 아니라 MySQL Shell에 번들된 Python의 9.8(CVE-2026-115557)이고, 이는 서버를 올리는 것만으로는 닫히지 않습니다. MySQL Shell로 AdminAPI를 돌리고 있다면 Shell도 26.10.0.1로 함께 올려야 합니다. 같은 패치는 Percona Server for MySQL(8.4.13-13, 9.7.4-4)과 Percona XtraDB Cluster에도 2026-12-23까지 반영됐습니다.

MySQL 8.4에서 `mysql_native_password`는 이미 기본 비활성이고 9.0에서 제거되었으며, 기본 인증은 8.4부터 `caching_sha2_password`입니다. HA 구성에서 추가되는 복제·라우터·모니터 계정도 예외가 아니어서, 예전 절차서의 `IDENTIFIED WITH mysql_native_password`는 9.7에서 그대로 실패합니다. Router 26.10.0은 `caching_sha2_password`로 전체 인증이 필요한 `COM_CHANGE_USER` 경로에서 TLS 조합에 따라 1045가 나던 버그(#40022146)를 고쳤으니, Shell과 Router 모두 최신 패치로 맞추는 것이 좋습니다.

### 1.3 MySQL 9.7 LTS가 Community Edition에 내려 준 HA 도구

9.7.0(2026-04-21)의 가장 큰 변화는 Enterprise Edition 전용이던 복제 컴포넌트 네 개와 Telemetry가 Community Edition에 들어온 것입니다. HA 운영에서 이 네 가지가 차지하는 의미는 분명합니다. "복제가 왜 느린지, 그룹이 왜 조이고 있는지, 누가 PRIMARY가 될지"를 SQL로 볼 수 있게 됩니다.

| 컴포넌트 | URN | 제공하는 것 |
|---|---|---|
| Replication Applier Metrics | `file://component_replication_applier_metrics` | `performance_schema.replication_applier_metrics`, `replication_applier_progress_by_worker` 테이블. 대기 횟수·시간, 커밋·이벤트·바이트 수, 워커별 진행 |
| Group Replication Flow Control Statistics | `file://component_group_replication_flow_control_stats` | `Gr_flow_control_throttle_count`, `Gr_flow_control_throttle_active_count`, `Gr_flow_control_throttle_time_sum`, `Gr_flow_control_throttle_last_throttle_timestamp` 상태 변수 |
| Group Replication Resource Manager | 플러그인 컴포넌트 | 멤버별 applier·recovery 채널 지연과 메모리 사용을 감시해 과도한 멤버를 추방하고 조건이 나아지면 재합류 |
| Group Replication Primary Election | `file://component_group_replication_elect_prefers_most_updated` | 페일오버 시 백로그가 가장 적은(가장 최신인) 세컨더리를 PRIMARY로 선호 |
| Telemetry | — | OpenTelemetry·Prometheus로 메트릭 전송 (WL #17224) |

설치와 사용은 간단합니다. Applier Metrics는 `INSTALL COMPONENT 'file://component_replication_applier_metrics';`로 설치하고, `replica_parallel_workers`가 0이면 동작하지 않으므로 병렬 복제가 켜져 있어야 합니다. Primary Election은 컴포넌트를 모든 멤버에 설치한 뒤 각 멤버에서 `group_replication_elect_prefers_most_updated.enabled=ON`으로 켭니다. 공통으로 맞추지 않으면 기존의 가중치·UUID 순 선택으로 돌아갑니다. 관찰용 상태 변수는 `Gr_latest_primary_election_by_most_uptodate_members_trx_delta`(새 PRIMARY와 가장 앞선 세컨더리의 트랜잭션 차이)와 `Gr_latest_primary_election_by_most_uptodate_member_timestamp`입니다.

9.7에서는 복제 버전 정책도 바뀌었습니다. **`replica_allow_higher_version_source`**(9.7.0, WL #17202)는 기본값 `ON`이고, `OFF`로 두면 레플리카가 더 높은 버전의 소스에 연결하는 것을 거부합니다. 단, 같은 LTS 시리즈 안의 패치 차이(예: 소스 9.7.5, 레플리카 9.7.1)는 허용합니다. 무중단 업그레이드 중 "새 버전 소스가 옛 버전 레플리카에 붙는" 실수를 막고 싶을 때 켜는 스위치입니다.

반대로 9.7.2에서는 `group_replication_communication_stack`과 `group_replication_ip_allowlist`가 deprecated 되었습니다(WL #17300). 전자는 XCom 스택과 MySQL 통신 스택 중 무엇을 쓸지 고르는 변수이고, InnoDB Cluster에서는 기본값이 이미 `MYSQL`입니다. 독립 Group Replication을 XCom으로 운영하던 환경이라면 9.7에서 이 두 변수가 사라질 예정이므로 MySQL 통신 스택(인증·네트워크 네임스페이스 지원)으로의 전환을 계획해야 합니다.

### 1.4 Router·ProxySQL·Orchestrator·Shell — 도구 트랙

서버와 달리 라우팅·관리 도구는 릴리스 모델이 다릅니다. MySQL Shell과 MySQL Router는 26.7(2026-07-28)부터 **단일 버전 릴리스 모델**로 바뀌어, 8.4·9.7 시리즈가 단종되고 최신 릴리스가 8.4·9.7·26.10 서버를 모두 지원합니다. 서버 버전 번호에 맞춰 Router 버전을 고르는 습관은 버려야 합니다.

| 도구 | 최신 버전 (날짜) | HA에 관련된 변경 |
|---|---|---|
| MySQL Router | 26.10.0 (2026-10-20), 26.10.0.1 (2026-11-24) | TLS 인증서·CA를 재시작 없이 비동기 리로드(`--reload-tls`, SIGHUP). DHE 계열 기본 암호 스위트 제거. 일시 장애 후 라우트격리(quarantine) 때문에 6446 포트가 다시 열리지 않던 버그(#38256424), 재시작 직후 6446 RW 리스너가 닫히던 버그(#39215253) 수정 |
| MySQL Router 26.7 | 26.7.0 (2026-07-28) | `[http_server]`에 `max_http_connections` 1024, `max_request_body_size`·`max_response_body_size` 16MiB 상한 신설 (이전 무제한) |
| MySQL Shell | 26.10.0.1 (2026-11-24) | AdminAPI(`dba.createCluster`, `cluster.setOption`) 제공. 26.10.0.1은 내장 Python 취약점 수정 |
| ProxySQL | 3.0.13 Stable (2026-11-28) | REST API·Prometheus `/metrics` HTTPS(`admin-restapi_use_ssl`), MySQL만 또는 PostgreSQL만 기동, MySQL 패킷 처리 메모리 손상(GHSA-w9p8-gf9c-hffr) 수정, `transaction_persistent`에서 실패한 문장 뒤 SELECT가 라우팅을 벗어나던 버그(#6618) 수정. 3.1.13 Innovative와 4.0.13 Plugin Chassis는 프리릴리스 |
| Orchestrator | 4.32.1 (2026-11-20) | ProxySQL이 2026-04(`4.30.0`)부터 유지보수. 재시작 시 Raft 상태 복원 전 캐시 초기화 버그, 캐스케이딩 복제에서 잘못된 errant GTID 판정 수정. ProxySQL 호스트그룹 자동 갱신 훅 내장 |

ProxySQL 3.0.13은 Stable 라인의 보안·버그 수정 릴리스지만, 실무에서는 `mysql-monitor_read_only_interval` 같은 감시 주기 기본값을 문서와 다르게 아는 것이 더 잦은 실수입니다. ProxySQL은 바이너리 내장 기본값(예: read_only 확인 1000ms)과 패키지 `/etc/proxysql.cnf`가 처음에 넣는 값(1500ms)이 다릅니다. 뒤에서 정리합니다.

### 1.5 전형적인 InnoDB Cluster 스택

이 글의 기준 구성은 세 노드 InnoDB Cluster(Group Replication single-primary) 앞에 MySQL Router를 두는 형태입니다. 애플리케이션은 Router의 쓰기 포트(6446)와 읽기 포트(6447), 또는 읽기/쓰기 자동 분리 포트(6450)에 접속하고, Router는 메타데이터 캐시(기본 ttl 0.5초)로 어느 노드가 지금 PRIMARY인지 따라갑니다.

```mermaid
flowchart TB
  APP["애플리케이션 · HikariCP<br/>2013 · 2003 · 1290 재시도"] --> RT["MySQL Router 26.10<br/>ttl 0.5초 메타데이터 캐시"]
  RT -->|"6446 · 6450 쓰기"| P["PRIMARY<br/>MySQL 8.4.13.1"]
  RT -->|"6447 읽기"| S1["SECONDARY 1<br/>MySQL 8.4.13.1"]
  RT -->|"6447 읽기"| S2["SECONDARY 2<br/>MySQL 8.4.13.1"]
  P -->|"합의 · 인증"| S1
  P -->|"합의 · 인증"| S2
  S1 -->|"합의 · 인증"| S2
  DBA["DBA · MySQL Shell 26.10<br/>AdminAPI"] -.->|"상태 · 전환"| P
```

이 구조에서 데이터 평면은 Group Replication이고, 결정 평면은 Group Replication의 합의(누가 PRIMARY인가)와 Router의 캐시(어디로 보낼 것인가)로 나뉩니다. 그 사이에 끼어드는 시간, 즉 **의심 → 추방 → 선출 → Router 반영**이 5장에서 다루는 30초의 정체입니다. 반대로 비동기 복제(source + replica 2대)를 쓰고 Orchestrator + ProxySQL을 얹는 전통 구조도 여전히 유효하며, 4장에서 둘을 같은 기준으로 비교합니다.

## 2. GTID·Semi-Sync·병렬 복제·Clone — 복제 평면 설계

### 2.1 GTID 기반 복제로 켜는 순서

MySQL 8.4의 기본값은 `gtid_mode=OFF`, `enforce_gtid_consistency=OFF`입니다. GTID를 쓰겠다면 온라인 전환이 필요하며, 한 단계씩만 넘어갈 수 있습니다. `enforce_gtid_consistency=ON`을 먼저 켜야 `gtid_mode=ON`으로 갈 수 있다는 점을 순서에서 빠뜨리기 쉽습니다.

```sql
-- 1) 모든 서버에서: GTID 안전문만 허용
SET PERSIST enforce_gtid_consistency = ON;
-- 2) 모든 서버에서: 새 트랜잭션은 아직 anonymous, 복제 트랜잭션만 GTID 허용
SET PERSIST gtid_mode = OFF_PERMISSIVE;
-- 3) 모든 서버에서: 새 트랜잭션에 GTID 부여
SET PERSIST gtid_mode = ON_PERMISSIVE;
-- 4) anonymous 트랜잭션이 모두 사라졌는지 확인 (0이 되어야 함)
SELECT @@GLOBAL.gtid_executed;
SHOW STATUS LIKE 'Ongoing_anonymous_transaction_count';
-- 5) 모든 서버에서
SET PERSIST gtid_mode = ON;
```

| `gtid_mode` | 새 트랜잭션 | 복제된 트랜잭션 | 언제 쓰나 |
|---|---|---|---|
| `OFF` | anonymous | anonymous만 | 기본값, GTID 미사용 |
| `OFF_PERMISSIVE` | anonymous | anonymous 또는 GTID | 전환 1단계. GTID 복제를 이미 받아들이기 시작 |
| `ON_PERMISSIVE` | GTID | anonymous 또는 GTID | 전환 2단계. 구버전 소스의 anonymous를 마저 소화 |
| `ON` | GTID만 | GTID만 | 목표 상태. `SOURCE_AUTO_POSITION=1` 사용 가능 |

전환이 끝나면 레플리카는 `CHANGE REPLICATION SOURCE TO ... SOURCE_AUTO_POSITION=1`로 파일·위치 대신 GTID 집합을 기준으로 연결합니다. GTID를 쓰면 페일오버 때 "어느 바이너리 로그 파일의 몇 번째 바이트부터"를 사람이 계산할 필요가 없고, `gtid_purged`가 레플리카 보유 집합을 넘어서면 `ERROR 1236`(required GTID가 소스 빈로그에서 purge됨)으로 즉시 드러납니다. Group Replication은 GTID 기반 복제 위에 서 있으므로 InnoDB Cluster를 쓸 계획이면 GTID는 선택이 아닙니다.

```ini
# /etc/my.cnf - 공통 (source / replica)
[mysqld]
server-id                = 1
log_bin                  = mysql-bin
binlog_format            = ROW
gtid_mode                = ON
enforce_gtid_consistency = ON
log_replica_updates      = ON
binlog_expire_logs_seconds = 604800   # 기본 2592000(30일) → 7일로 단축
sync_binlog              = 1
innodb_flush_log_at_trx_commit = 1
```

`log_bin`은 MySQL 8.4에서 기본 ON입니다(`--initialize`로 수동 초기화한 경우만 OFF). `binlog_expire_logs_seconds` 기본값은 2592000초(30일), `binlog_expire_logs_auto_purge`는 기본 `ON`입니다. Clone이나 새 레플리카 프로비저닝을 자주 하는 환경이라면 빈로그 보관 기간이 곧 "얼마나 오래된 레플리카까지 증분으로 따라잡을 수 있는지"이므로, 30일 기본값을 그대로 두고 디스크를 압박받기보다는 보관 기간과 디스크를 함께 계산해야 합니다.

### 2.2 Semi-Sync — 커밋 경로와 AFTER_SYNC vs AFTER_COMMIT

Semi-Sync는 **비동기 복제 토폴로지**에서 "소스가 레플리카 한 대 이상의 ACK를 받은 뒤 클라이언트에 커밋 성공을 돌려주는" 모드입니다. Group Replication은 자체 합의(과반수 인증)로 같은 문제를 풀기 때문에, InnoDB Cluster에서 Semi-Sync 플러그인을 따로 쓸 필요가 없습니다.

```sql
-- 소스
INSTALL PLUGIN rpl_semi_sync_source SONAME 'semisync_source.so';
-- 레플리카
INSTALL PLUGIN rpl_semi_sync_replica SONAME 'semisync_replica.so';
-- 양쪽 모두 my.cnf 또는 SET GLOBAL
-- rpl_semi_sync_source_enabled = ON
-- rpl_semi_sync_replica_enabled = ON
```

| 변수 | 기본값 | 의미 |
|---|---|---|
| `rpl_semi_sync_source_enabled` | `OFF` | 소스에서 Semi-Sync 활성 |
| `rpl_semi_sync_replica_enabled` | `OFF` | 레플리카가 ACK를 보내도록 활성 |
| `rpl_semi_sync_source_timeout` | `10000`ms | ACK 대기 상한. 넘기면 비동기로 강등 |
| `rpl_semi_sync_source_wait_for_replica_count` | `1` | 트랜잭션당 필요한 ACK 수 |
| `rpl_semi_sync_source_wait_no_replica` | `ON` | 대기 중 레플리카 수가 부족해져도 타임아웃까지 계속 기다림 |
| `rpl_semi_sync_source_wait_point` | `AFTER_SYNC` | ACK를 기다리는 시점 |

```mermaid
sequenceDiagram
  participant A as 애플리케이션
  participant S as SOURCE
  participant B as 바이너리 로그
  participant R as REPLICA
  A->>S: COMMIT
  S->>B: 트랜잭션 기록 후 fsync
  S->>R: 이벤트 전송
  R->>R: 릴레이 로그 기록 후 ACK
  R-->>S: ACK 수신
  S->>S: InnoDB 커밋 후 클라이언트에 OK
  Note over S,R: AFTER_SYNC 기본값, ACK 전에는 커밋이 다른 클라이언트에 보이지 않음
```

| 항목 | `AFTER_SYNC` (기본) | `AFTER_COMMIT` |
|---|---|---|
| ACK 대기 시점 | 빈로그 fsync 후, InnoDB 커밋 전 | InnoDB 커밋 후, 클라이언트 응답 전 |
| 다른 클라이언트 가시성 | ACK 후 커밋이 공개 → 모든 클라이언트가 동시에 봄 | 커밋 직후 ACK 전에 다른 클라이언트가 먼저 볼 수 있음 |
| 소스 장애 시 유실 | ACK받은 트랜잭션은 레플리카 릴레이 로그에 있음 → 무손실 | ACK 못 받은 커밋은 다른 클라이언트가 봤는데도 유실 가능 (팬텀 읽기) |
| 장애 후 소스 재사용 | 커밋 안 된 빈로그 트랜잭션 때문에 충돌 위험 → 소스는 폐기 | — |
| 대기 시간 | ACK 대기만큼 커밋 레이턴시 증가 | 동일 |

운영에서 가장 자주 놓치는 부분은 **타임아웃 강등**입니다. 레플리카가 느려지거나 끊겨 10초를 기다리게 되면 소스는 비동기로 돌아가고, 그 뒤의 커밋은 유실 가능성이 생깁니다. `Rpl_semi_sync_source_status`가 1이면 반응 있는 레플리카를 기다리는 중, 0이면 비활성 또는 강등 상태입니다. `Rpl_semi_sync_source_no_tx`는 Semi-Sync로 커밋되지 않은 트랜잭션 수이고, `Rpl_semi_sync_source_yes_tx`는 ACK를 받은 수입니다. 이 세 값을 모니터링하지 않으면 "Semi-Sync를 켰다"는 말과 실제 보장이 다른 순간을 놓칩니다.

### 2.3 병렬 복제 — 8.4의 기본값은 이미 멀티스레드다

MySQL 8.4는 레플리카 기본값이 `replica_parallel_workers=4`, `replica_preserve_commit_order=ON`, `replica_parallel_type=LOGICAL_CLOCK`입니다. 즉 아무것도 켜지 않아도 멀티스레드로 적용합니다. `replica_parallel_workers=0`은 deprecated이며 경고를 내고, 단일 스레드를 원하면 1을 써야 합니다. `replica_preserve_commit_order=ON`은 워커가 릴레이 로그 순서대로 커밋하도록 막아, "가장 최근 실행 트랜잭션 이후는 다 실행됐다"는 가정이 깨지지 않게 합니다. 이 값이 OFF면 커밋 순서가 뒤바뀌어 빈로그·복구 시 갭이 생길 수 있습니다.

| 변수 | MySQL 8.4 기본값 | 실무 메모 |
|---|---|---|
| `replica_parallel_workers` | `4` | `0`은 deprecated. 1이면 단일 스레드(coordinator + worker 1개, 순서 보존 자동) |
| `replica_preserve_commit_order` | `ON` | `LOGICAL_CLOCK`이어야만 켤 수 있음 |
| `replica_parallel_type` | `LOGICAL_CLOCK` | deprecated. `DATABASE` 병렬화는 제거 예정 |
| `binlog_transaction_dependency_tracking` | 없음 | 8.4.0에서 제거. 서버가 항상 WRITESET 방식으로 의존성 기록 |
| `replica_allow_higher_version_source` | `ON` (9.7.0+) | `OFF`면 상위 버전 소스 거부(같은 LTS 패치는 허용) |

`binlog_transaction_dependency_tracking`이 8.4.0에서 제거된 것은 예전 my.cnf를 그대로 쓰면 서버가 아예 시작하지 않는다는 뜻입니다(제거된 변수를 설정하면 오류). 이제는 서버가 항상 WRITESET 방식으로 트랜잭션 의존성을 빈로그에 적고, 레플리카는 그 정보를 근거로 병렬화합니다. 9.7에서는 Applier Metrics 컴포넌트로 "워커가 작업을 못 받아 기다린 시간(WAITS_FOR_AVAILABLE_WORKER)"과 "의존 트랜잭션의 커밋을 기다린 시간(WAITS_COMMIT_SCHEDULE_DEPENDENCY)"을 구분해 볼 수 있으니, 복제 지연이 소스 과부하인지 레플리카 디스크인지 판단하는 근거가 생깁니다.

### 2.4 Semi-Sync와 병렬화, 그리고 내구성 기본값

복제 지연을 줄이는 가장 확실한 방법은 레플리카가 같은 순간에 적용할 수 있는 트랜잭션을 늘리는 것입니다. InnoDB에서는 트랜잭션이 커밋되는 순간 의존성 정보가 정해지므로, 애플리케이션이 짧은 트랜잭션을 자주 커밋할수록 병렬화에 유리합니다. 반대로 한 트랜잭션이 수십만 행을 바꾸면 레플리카는 그 트랜잭션 하나를 단일 워커에서 끝낼 때까지 아무것도 못 합니다. 이는 3.6절의 Group Replication 트랜잭션 크기 제한과 같은 뿌리입니다.

내구성 기본값은 `innodb_flush_log_at_trx_commit=1`, `sync_binlog=1`입니다. 이 두 값을 낮추면(예: `2`와 `0`) 커밋당 fsync를 줄여 처리량이 오르지만, OS가 죽을 때 1초 안의 커밋이 사라질 수 있고 Semi-Sync의 "무손실" 보장도 깨집니다. Semi-Sync `AFTER_SYNC`는 빈로그 fsync 이후 ACK를 기다리므로, 레플리카에 사본이 있다는 것과 소스의 InnoDB에 반영됐다는 것은 별개입니다. 장애 조치 후 옛 소스를 다시 쓰지 않는다는 전제가 이 모드의 핵심입니다.

### 2.5 Clone Plugin — 새 레플리카와 그룹 멤버의 프로비저닝

새 레플리카나 Group Replication 멤버를 붙일 때 빈 데이터 디렉터리로 시작하면 수억 건의 트랜잭션을 다시 재생해야 합니다. Clone 플러그인은 도너의 물리 데이터를 통째로 복사하면서 복제 좌표도 함께 옮겨, "이 시점 이후부터 따라가면 된다"는 출발선을 만들어 줍니다.

```sql
-- 도너와 수신자 모두
INSTALL PLUGIN clone SONAME 'mysql_clone.so';
-- 도너에 허용 목록 지정 (수신자 호스트 포함)
SET GLOBAL clone_valid_donor_list = 'db1.internal:3306';
-- 수신자에서 실행 (수신자의 데이터 디렉터리는 비워지고 재시작됨)
CLONE INSTANCE FROM 'clone_user'@'db2.internal':3306
  IDENTIFIED BY '***'
  DATA DIRECTORY = '/var/lib/mysql';
-- 진행 확인
SELECT STATE, ERROR_NO, BINLOG_FILE, BINLOG_POSITION, GTID_EXECUTED
FROM performance_schema.clone_status;
```

| 항목 | 내용 |
|---|---|
| 전송되는 것 | InnoDB 데이터·시스템 테이블, 복제 메타데이터(`mysql.slave_master_info` 등), 빈로그 위치(`BINLOG_FILE`, `BINLOG_POSITION`), `gtid_executed` 집합 |
| 전송되지 않는 것 | 빈로그 파일과 릴레이 로그 파일 자체 |
| 그래서 필요한 것 | 도너의 빈로그가 purge 되기 전에 레플리카를 붙여야 함. 아니면 핸드셰이크 오류. "복사 직후 즉시 합류"가 원칙 |
| 수신자 주의 | 데이터 디렉터리를 지우고 덮어쓴다. 백업 필수. `RESTART` 단계가 포함되어 서버가 재시작됨 |
| 진행 단계 | `DROP DATA` → `FILE COPY` → `PAGE COPY` → `REDO COPY` → `FILE SYNC` → `RESTART` → `RECOVERY` (`performance_schema.clone_progress`) |

Group Replication에는 이 Clone이 분산 복구에 내장되어 있습니다. 조인하는 멤버와 도너의 트랜잭션 격차가 `group_replication_clone_threshold`를 넘거나, 필요한 빈로그가 이미 purge 되어 증분 상태 전송이 불가능하면 자동으로 원격 Clone을 수행합니다. 다만 **기본값은 `9223372036854775807`(최대값)** 이라서 기본 설정으로는 "거의 항상 빈로그 증분"을 시도하고, Clone은 증분이 불가능할 때만 발동합니다. `group_replication_start_on_boot=ON`이어야 Clone 후 재시작까지 그룹이 자동으로 처리합니다. 임계값을 낮게 두면 Clone 도중 새 트랜잭션이 임계값을 넘어 무한히 다시 Clone하는 함정이 있으니(문서의 경고), 운영에서는 기본값을 유지하고 빈로그 보관 기간으로 증분 가능성을 확보하는 편이 안전합니다.

| 방식 | 속도 | 정합성 출발점 | 쓰기 부하 | 적합한 상황 |
|---|---|---|---|---|
| Clone | 물리 복사, 가장 빠름 | 빈로그 위치 + GTID | 도너 디스크 읽기 | 새 레플리카, 오래된 멤버 재합류, 지연 큰 복구 |
| `mysqldump --single-transaction`/`mysqlpump` | 데이터 크기에 비례 | 일관 스냅숏 + 좌표 | 도너 CPU·IO | 소규모, 필터링·논리 이관 |
| 빈 인스턴스로 복제 재생 | 가장 느림 | GTID 자동 위치 | 도너 빈로그 읽기 | 갭이 작을 때, 이력이 짧을 때 |

## 3. InnoDB Cluster와 Group Replication 설계

### 3.1 3노드 클러스터 생성과 포트

InnoDB Cluster는 Group Replication + MySQL Shell AdminAPI + 메타데이터 스키마(`mysql_innodb_cluster_metadata`)의 묶음입니다. 노드마다 인스턴스를 준비하고 클러스터를 만든 뒤 세컨더리를 추가합니다. 기본 포트는 MySQL 3306, X Protocol 33060, 그룹 통신(`group_replication_local_address`) 33061입니다. 그룹 통신 포트는 호스트 간에 열려 있어야 하고, 하나의 그룹은 최대 9 멤버입니다(문서 기준 안전 경계).

```javascript
// MySQL Shell (JavaScript) - 노드 준비
dba.configureInstance('admin@db1:3306', {
  clusterAdmin: 'clusteradmin',
  restart: true
});

// 클러스터 생성 (8.4 기준 기본 consistency = BEFORE_ON_PRIMARY_FAILOVER)
var cluster = dba.createCluster('shop', {
  localAddress: 'db1:33061',
  expelTimeout: 5
});

// 세컨더리 추가 - 자동 복구 방식 선택
cluster.addInstance('admin@db2:3306', { recoveryMethod: 'clone' });
cluster.addInstance('admin@db3:3306', { recoveryMethod: 'clone' });

cluster.status({ extended: 2 });
```

`cluster.addInstance()`의 `recoveryMethod`는 `auto`, `clone`, `incremental` 중 하나입니다. `auto`는 격차를 보고 결정하며, Clone이 필요하면 수신자 인스턴스를 재시작합니다. 3노드 이상이면 세컨더리 중 하나가 Clone 도너가 되므로 도너의 빈로그·디스크 부하를 함께 고려해야 합니다.

### 3.2 Group Replication 기본값 — 8.4가 바꾼 것

MySQL 8.4는 Group Replication의 두 가지 기본값을 바꿨습니다. `group_replication_consistency`가 `EVENTUAL`에서 **`BEFORE_ON_PRIMARY_FAILOVER`** 로, `group_replication_exit_state_action`이 `READ_ONLY`에서 **`OFFLINE_MODE`** 로 바뀌었습니다. 둘 다 "장애 조치 직후의 이상한 읽기·쓰기"를 기본으로 막아 주는 방향입니다.

| 변수 | 8.4 기본값 | 의미 |
|---|---|---|
| `group_replication_single_primary_mode` | `ON` | 쓰기를 받는 PRIMARY 한 대, 나머지는 SECONDARY |
| `group_replication_consistency` | `BEFORE_ON_PRIMARY_FAILOVER` | 새 PRIMARY의 백로그를 다 적용할 때까지 새 트랜잭션을 붙잡음 |
| `group_replication_exit_state_action` | `OFFLINE_MODE` | 의도치 않게 그룹을 떠나면 `offline_mode=ON` + `super_read_only=ON` |
| `group_replication_member_expel_timeout` | `5`초 | 의심 생성 후 추방까지 추가 대기(초기 감지 5초는 별도) |
| `group_replication_autorejoin_tries` | `3` | 추방 후 자동 재합류 시도 3회, 회당 5분 간격 |
| `group_replication_unreachable_majority_timeout` | `0` | 과반수에 닿지 못하는 소수 파티션은 무한 대기 |
| `group_replication_transaction_size_limit` | `150000000`바이트(약 143MiB) | 초과 트랜잭션은 롤백되고 그룹에 방송되지 않음 |
| `group_replication_message_cache_size` | `1073741824`(1GiB) | 추방 대기 중 재합류 멤버에게 밀린 메시지를 보관 |
| `group_replication_flow_control_certifier_threshold` | `25000` | 인증 큐 대기 트랜잭션이 임계치를 넘으면 흐름 제어 |
| `group_replication_flow_control_applier_threshold` | `25000` | 적용 큐 대기 트랜잭션 임계치 |
| `group_replication_communication_stack` | `XCOM` (GR 단독) / `MYSQL` (InnoDB Cluster) | 9.7.2에서 deprecated |
| `group_replication_auto_increment_increment` | `7` | 멀티프라이머리 자동 증가 간격(최대 9멤버 고려) |

`group_replication_member_expel_timeout`을 해석할 때 주의할 점은 "초기 감지 5초"가 앞에 붙는다는 것입니다. 문서 표현대로 기본값 5는 **"5초 감지 후 의심이 생기고, 다시 5초를 더 기다린 뒤 추방"** 이라는 뜻입니다. 게다가 실제 추방·선출에는 구현상의 추가 시간이 붙습니다. 5장의 실측에서 `expelTimeout=1`과 `5`가 똑같이 21초대 선출을 보인 이유이기도 합니다.

### 3.3 트랜잭션 일관성 수준 — 무엇을 보장하고 무엇을 지불하는가

Group Replication은 비동기 복제와 달리 쓰기 자체를 그룹 과반수의 인증(certification)을 거쳐 확정합니다. 그러나 "PRIMARY가 커밋한 트랜잭션이 SECONDARY에 언제 보이는가"는 `group_replication_consistency`가 정합니다. 8.4 기본값은 `BEFORE_ON_PRIMARY_FAILOVER`입니다.

| 수준 | 쓰기 지연 | 읽기 지연 | 보장 |
|---|---|---|---|
| `EVENTUAL` | 없음 | 없음 | 결국 일치. 페일오버 직후 새 PRIMARY에서 옛 데이터를 읽을 수 있음 |
| `BEFORE_ON_PRIMARY_FAILOVER` (기본) | 없음 | 페일오버 시에만 | 새 PRIMARY가 백로그를 다 적용할 때까지 새 트랜잭션을 대기. 평상시 읽기는 그대로 빠름 |
| `BEFORE` | 이전 트랜잭션 완료 대기 | 이전 트랜잭션 완료 대기 | 어떤 멤버에서 읽어도 앞선 커밋이 반영됨 |
| `AFTER` | 다른 멤버 적용까지 대기 | 없음 | 이 트랜잭션이 끝나면 모든 멤버가 그 변경을 봄. 읽기 위주 그룹에 적합 |
| `BEFORE_AND_AFTER` | 양쪽 대기 | 이전 완료 대기 | 가장 강한 보장, 가장 높은 비용 |

실무 기본값은 `BEFORE_ON_PRIMARY_FAILOVER`로 두고, "내가 쓴 것을 즉시 다시 읽어야 한다"는 특정 요청만 세션 단위로 `SET SESSION group_replication_consistency = 'BEFORE';`처럼 올리는 방식이 비용 대비 효과가 큽니다. `AFTER`는 읽기 위주 그룹에서만 권장되며, 쓰기 비중이 높은 OLTP에서는 커밋 레이턴시가 크게 늘어납니다.

### 3.4 흐름 제어와 9.7의 관찰성

그룹 안의 느린 멤버는 전체를 끌고 갑니다. 한 멤버의 적용 큐(또는 인증 큐)가 임계치 25000을 넘으면 Group Replication은 빠른 멤버의 쓰기를 조여(throttle) 느린 멤버가 따라올 시간을 줍니다. 이것이 흐름 제어(flow control)이고, 운영자가 "왜 갑자기 쓰기 지연이 늘었지"라고 느끼는 순간의 상당수가 여기입니다.

MySQL 9.7 Community Edition에서는 이 흐름 제어를 상태 변수로 직접 볼 수 있습니다.

```sql
INSTALL COMPONENT 'file://component_group_replication_flow_control_stats';
SELECT VARIABLE_NAME, VARIABLE_VALUE
FROM performance_schema.global_status
WHERE VARIABLE_NAME LIKE 'Gr_flow_control%';
-- Gr_flow_control_throttle_active_count  현재 조이고 있는 트랜잭션 수
-- Gr_flow_control_throttle_count         누적 조임 횟수
-- Gr_flow_control_throttle_time_sum      누적 조임 시간(마이크로초)
-- Gr_flow_control_throttle_last_throttle_timestamp  마지막 조임 시각
```

이 변수들은 멤버 스코프이고 서버 재시작, 그룹 부트스트랩, 새 멤버 합류 시 초기화됩니다. 즉 "최근에 멤버가 합류한 뒤로 얼마나 조였는가"를 보는 지표입니다. `throttle_time_sum`이 계속 증가하면 느린 멤버의 디스크·CPU 또는 네트워크를 먼저 의심해야 하고, 동시에 9.7에서 CE로 내려온 Resource Manager가 과도한 지연 멤버를 추방·재합류시키는 동작을 이해해야 합니다. Resource Manager가 멤버를 추방하면 그 멤버는 `ERROR` 상태가 되고, 재합류 과정에서 Clone 또는 빈로그 상태 전송이 일어납니다.

### 3.5 Clone 기반 분산 복구와 재합류

멤버가 추방되거나 오래 꺼져 있다가 돌아오면 그룹은 분산 복구(distributed recovery)를 시작합니다. 먼저 `group_replication_recovery` 채널로 도너의 빈로그를 따라가고(증분), 불가능하거나 격차가 `group_replication_clone_threshold`를 넘으면 Clone을 수행합니다. Clone이 일어나면 그 멤버의 기존 데이터 사전과 errant 트랜잭션은 사라지고 도너의 스냅숏으로 대체됩니다. 그래서 "복구 후 데이터가 맞는가"를 걱정하기 전에 "Clone이 일어났는가"를 먼저 확인하는 습관이 좋습니다.

```sql
-- 멤버 상태와 채널 상태
SELECT MEMBER_HOST, MEMBER_PORT, MEMBER_STATE, MEMBER_ROLE, MEMBER_VERSION
FROM performance_schema.replication_group_members;

SELECT CHANNEL_NAME, SERVICE_STATE, LAST_ERROR_MESSAGE
FROM performance_schema.replication_connection_status;

SELECT CHANNEL_NAME, WORKER_ID, APPLYING_TRANSACTION, LAST_APPLIED_TRANSACTION, APPLYING_TRANSACTION_ORIGINAL_COMMIT_TIMESTAMP
FROM performance_schema.replication_applier_status_by_worker
WHERE CHANNEL_NAME = 'group_replication_applier';
```

### 3.6 Group Replication의 제약과 우회

Group Replication은 만능이 아닙니다. 문서에 명시된 제약을 운영 설계에 반영하지 않으면 장애 조치 순간이나 대량 작업에서 바로 문제가 됩니다.

| 제약 | 내용 | 대응 |
|---|---|---|
| 스토리지 엔진 | InnoDB만. 임시 테이블 포함 MEMORY 등은 오류 가능 | `disabled_storage_engines="MyISAM,BLACKHOLE,FEDERATED,ARCHIVE,MEMORY"` |
| 기본 키 | 모든 테이블에 PK 또는 non-null 유니크 키 필요 | 마이그레이션 단계에서 PK 누락 테이블 정리. `sql_require_primary_key=ON` 검토 |
| 트랜잭션 크기 | 기본 150,000,000바이트(약 143MiB) 초과 시 롤백, `ERROR 3100`으로 보일 수 있음 | 배치를 청크로 분할. 일시적으로 제한 상향은 가능하나 메모리·네트워크 부담 |
| 멤버 수 | 최대 9 | 3·5·7 홀수. 5개 이상은 WAN 지연 고려 |
| 멀티프라이머리 | `SERIALIZABLE` 트랜잭션 거부, `CASCADE` 외래 키 거부(`enforce_update_everywhere_checks=ON`일 때), `SELECT ... FOR UPDATE` 교착, 갭 락 미반영 | 단일 PRIMARY 기본. 멀티프라이머리는 `READ COMMITTED`와 제약을 감수하고 제한적 사용 |
| DDL | 멀티프라이머리에서 서로 다른 멤버의 동시 DDL 미감지 | DDL은 PRIMARY에서만, 배포 창구 단일화 |
| 대형 DDL·잠금 | DDL도 그룹 인증을 거침. 오래 걸리는 DDL은 흐름 제어·타임아웃 유발 | [무중단 스키마 마이그레이션](/posts/zero-downtime-schema-migration/)의 expand-contract 패턴 |

## 4. MySQL Router vs ProxySQL·Orchestrator — 트래픽 라우팅과 페일오버 비교

### 4.1 MySQL Router 26.10 — 포트, 메타데이터 캐시, 설정

Router는 InnoDB Cluster 메타데이터를 읽어 PRIMARY와 SECONDARY를 구분하고, 연결을 알맞은 노드로 넘깁니다. `--bootstrap`으로 설정을 만들면 아래 포트가 기본으로 생깁니다.

| 포트 | 프로토콜 · 대상 | 비고 |
|---|---|---|
| 6446 | Classic · PRIMARY | 읽기/쓰기 공용, `first-available` |
| 6447 | Classic · SECONDARY | 읽기 전용, `round-robin-with-fallback` |
| 6448 | X Protocol · PRIMARY | 문서 저장·X DevAPI |
| 6449 | X Protocol · SECONDARY | |
| 6450 | Classic · PRIMARY + SECONDARY | 읽기/쓰기 분리 라우트(`[routing:read_write_split]`, `access_mode=auto`, `connection_sharing=1`) |

6450 포트는 bootstrap 시 기본으로 만들고 `--disable-rw-split`으로 끌 수 있습니다. 세션 단위로 `ROUTER SET access_mode='read_write'` 또는 `query_attribute router.access_mode read_write`를 던져 동작을 바꿀 수 있고, `wait_for_my_writes=1`이면 읽기 쿼리가 "이 세션이 마지막으로 쓴 트랜잭션"이 반영될 때까지 기다립니다(대기 상한 `wait_for_my_writes_timeout` 기본 1초, 넘으면 PRIMARY로 폴백). 다만 "읽고 나서 쓰는" 트랜잭션의 갱신 손실까지는 막지 못하므로, 읽기 후 쓰기가 같은 트랜잭션에서 이뤄지는 경로는 6446/6450 중 하나로 명시하는 편이 낫습니다.

```ini
# /etc/mysqlrouter/mysqlrouter.conf - bootstrap 후 손볼 부분
[DEFAULT]
connect_timeout=5          # bootstrap이 쓰는 기본값. 동일 DC면 1~2 검토
max_idle_server_connections=64

[metadata_cache:shop]
cluster_type=gr
router_id=1
user=mysql_router1_xxxx
metadata_cluster=shop
ttl=0.5                    # 기본 0.5초. --conf-use-gr-notifications면 ttl=60
auth_cache_ttl=-1
auth_cache_refresh_interval=2
use_gr_notifications=0

[routing:shop_rw]
bind_address=0.0.0.0
bind_port=6446
destinations=metadata-cache://shop/?role=PRIMARY
routing_strategy=first-available
protocol=classic

[routing:shop_ro]
bind_address=0.0.0.0
bind_port=6447
destinations=metadata-cache://shop/?role=SECONDARY
routing_strategy=round-robin-with-fallback
protocol=classic

[routing:read_write_split]
bind_port=6450
destinations=metadata-cache://shop/?role=PRIMARY_AND_SECONDARY
routing_strategy=round-robin
access_mode=auto
protocol=classic
connection_sharing=1
```

`use_gr_notifications=1`(bootstrap에서 `--conf-use-gr-notifications`)을 쓰면 멤버가 X Protocol 포트로 멤버십 변경을 밀어 주므로 `ttl`을 60처럼 크게 둘 수 있습니다. 반대로 기본(`use_gr_notifications=0`, `ttl=0.5`)이면 Router는 0.5초마다 메타데이터를 확인하고, 장애 시에는 PRIMARY가 응답하지 않을 때마다 `connect_timeout`(기본 5초)을 기다립니다. 5장의 30초는 이 두 시간이 겹쳐 만든 결과입니다.

Router 26.10.0의 실무 변경 두 가지는 기억할 가치가 있습니다. 첫째, TLS 인증서·CA·CRL을 재시작 없이 `mysqlrouter --reload-tls` 또는 `systemctl reload mysqlrouter.service`로 다시 읽습니다(파일 경로·TLS 모드·암호 목록은 바뀌지 않음). 둘째, 일시적 네트워크 장애로 모든 목적지가 격리(quarantine)되어 6446 리스너가 닫히고 백엔드가 돌아와도 영구히 열리지 않던 버그(#38256424)가 고쳐졌습니다. 이 버그에 걸리면 "노드는 다 살아 있는데 Router가 아무것도 안 보내는" 상태가 되므로, 26.10 이하를 쓴다면 업그레이드 이유가 됩니다.

### 4.2 ProxySQL 3.0.13 — 호스트그룹 모델과 모니터링 기본값

ProxySQL은 MySQL Router와 달리 "호스트그룹(writer 10, reader 20, offline 30 등)"이라는 규칙 기반으로 트래픽을 나눕니다. Group Replication용 테이블 `mysql_group_replication_hostgroups`와 비동기 복제용 `mysql_replication_hostgroups`가 따로 있습니다. GR 멤버십을 모니터링하는 기능은 ProxySQL 3.0.2(2025-08-06)부터 MySQL 8.4·9.x를 지원하므로, 8.4/9.7 서버와 함께 쓸 때는 3.0.13 이상이 안전합니다.

```sql
-- ProxySQL Admin (admin:6032)
INSERT INTO mysql_group_replication_hostgroups
  (writer_hostgroup, backup_writer_hostgroup, reader_hostgroup, offline_hostgroup,
   active, max_writers, writer_is_also_reader, max_transactions_behind, comment)
VALUES (10, 40, 20, 50, 1, 1, 0, 100, 'innodb cluster shop');

INSERT INTO mysql_servers (hostgroup_id, hostname, port) VALUES
  (10, 'db1.internal', 3306),
  (20, 'db2.internal', 3306),
  (20, 'db3.internal', 3306);

INSERT INTO mysql_users (username, password, default_hostgroup, transaction_persistent)
VALUES ('app', '***', 10, 1);

INSERT INTO mysql_query_rules (rule_id, active, match_digest, destination_hostgroup, apply) VALUES
  (1, 1, '^SELECT.*FOR UPDATE', 10, 1),
  (2, 1, '^SELECT', 20, 1);

LOAD MYSQL SERVERS TO RUNTIME;
LOAD MYSQL USERS TO RUNTIME;
LOAD MYSQL QUERY RULES TO RUNTIME;
SAVE MYSQL SERVERS TO DISK;
SAVE MYSQL USERS TO DISK;
SAVE MYSQL QUERY RULES TO DISK;
```

아래 표의 변수는 모두 `mysql-monitor_` 접두사를 붙이며, 기본값 칸은 `내장 기본값 / 패키지 proxysql.cnf` 순서입니다.

| 변수 (`mysql-monitor_` 접두사) | 내장 기본값 / 패키지 | 의미 |
|---|---|---|
| `read_only_interval` | 1000ms / 1500ms | `read_only` 확인 주기 |
| `read_only_timeout` | 800ms / 500ms | 확인 1회 타임아웃 |
| `ping_interval` | 8000ms / 10000ms | 핑 주기 |
| `ping_timeout` | 1000ms / 500ms | 핑 타임아웃 |
| `ping_max_failures` | 3 / 3 | 연속 실패 시 노드 제거·연결 종료 |
| `groupreplication_healthcheck_interval` | 5000ms / 5000ms | GR 상태 확인 주기 |
| `groupreplication_max_transactions_behind_count` | 3 / 3 | `max_transactions_behind` 초과가 몇 번 연속이면 SHUNNED |

여기서 자주 오해되는 것이 "ProxySQL 기본 폴링 1500ms"입니다. 바이너리 자체의 기본값은 1000ms이고 1500ms는 패키지 설정 파일이 처음 생성 시 넣는 값입니다(패키지 `/etc/proxysql.cnf`는 ping 10000ms, read_only timeout 500ms 등도 함께 바꿉니다). 운영 문서에는 둘 중 어느 값이 적용 중인지 `SELECT * FROM runtime_global_variables WHERE variable_name LIKE 'mysql-monitor_read_only%';`로 확인해 적어 두는 것이 정확합니다.

ProxySQL을 Group Replication 앞에 둘 때의 핵심 지연은 **read_only 확인 주기**입니다. 새 PRIMARY로 승격된 노드는 `read_only=0`이 되고, 옛 PRIMARY는 `super_read_only=1`이 됩니다. ProxySQL은 승격 사실을 다음 read_only 폴링에서야 알고 writer 호스트그룹으로 옮깁니다. 그 사이(기본 1000~1500ms + 타임아웃)에 옛 writer로 간 쓰기는 **`ERROR 1290`**(super-read-only)으로 거부됩니다. 애플리케이션이 1290을 짧은 백오프로 재시도하도록 해 두면 이 창은 대부분 흡수됩니다. `transaction_persistent=1`은 트랜잭션 안의 SELECT가 reader로 새는 것을 막지만, 3.0.13에서 "실패한 INSERT 뒤의 SELECT가 writer로 유지되지 않던" 버그(#6618)가 고쳐졌으니 이 설정을 쓴다면 업그레이드가 필요합니다.

### 4.3 Orchestrator 4.32.1 — 비동기 토폴로지의 자동 페일오버

InnoDB Cluster가 없는 전통 구조(source 1대 + replica N대)에서는 Orchestrator가 같은 역할을 합니다. Orchestrator는 토폴로지를 주기적으로 탐색해 상태를 저장하고, Raft 합의(3노드 권장)로 리더를 뽑아 자동 복구(failover)를 수행합니다. 2026년 4월부터 ProxySQL이 유지보수를 맡으면서 ProxySQL 호스트그룹을 직접 갱신하는 훅이 내장되었습니다(Pre-failover: 옛 master를 ProxySQL에서 `OFFLINE_SOFT`로 배수, Post-failover: writer/reader 호스트그룹 재배치).

| 항목 | Orchestrator + ProxySQL | InnoDB Cluster + Router |
|---|---|---|
| 복제 방식 | 비동기(또는 Semi-Sync) source-replica | Group Replication 합의 |
| 데이터 유실 | 비동기면 유실 가능. Semi-Sync로 완화 | 과반수 인증으로 사실상 무손실(단, 소수 파티션은 쓰기 거부) |
| 페일오버 판단 | Orchestrator(Raft 리더) | 그룹 멤버 자체 |
| Split-Brain 방어 | `super_read_only`, 펜싱 훅, errant GTID 검사 | 과반수 없으면 `ERROR 3100` · OFFLINE_MODE |
| 트래픽 라우팅 | ProxySQL(별도 설치) | MySQL Router(공식, 클러스터 메타데이터 캐시) |
| 운영 부담 | 구성 요소 2종 + Raft | 구성 요소 1종(GR 내장) + Router |
| 적합한 상황 | 기존 비동기 토폴로지, 읽기 확장 중심, PG까지 같은 도구로 | 신규 서비스, 강한 일관성·자동 페일오버 우선 |

Orchestrator의 `PreFailoverProcesses` 훅은 페일오버 직전에 옛 master를 펜싱하는 자리입니다. 여기서 `SET GLOBAL super_read_only=ON`이나 ProxySQL의 `OFFLINE_SOFT` 전환을 걸어 두지 않으면, 옛 master가 살아 있는데도 새 master가 승격되는 순간 이중 쓰기가 가능해집니다. 4.32.1은 캐스케이딩 복제에서 중간 서버의 `Master_UUID`를 ancestry에 포함하지 않아 정상 트랜잭션을 errant GTID로 오판하던 문제를 고쳤습니다. Raft 멤버가 재시작 때 상태 복원 전 캐시를 초기화하지 않아 죽던 문제도 함께 고쳤으니, 4.32.x 미만이라면 업그레이드가 권장됩니다.

### 4.4 Router vs ProxySQL — 어떤 기준으로 고를까

| 기준 | MySQL Router 26.10 | ProxySQL 3.0.13 |
|---|---|---|
| 설치·설정 | `--bootstrap` 한 번으로 클러스터 메타데이터 연결 | Admin 테이블에 서버·호스트그룹·쿼리 규칙을 직접 입력 |
| 클러스터 인식 | InnoDB Cluster 메타데이터 직접 읽음 | GR를 폴링(read_only·멤버 상태·지연)해 호스트그룹 재배치 |
| 읽기/쓰기 분리 | 6447(읽기 전용), 6450(자동 분리) | 쿼리 규칙(`^SELECT`)으로 라우팅 |
| 페일오버 반영 | metadata ttl 0.5초 + connect_timeout | read_only 폴링 주기(1~1.5초) |
| 쿼리 캐시·멀티플렉싱·방화벽 | 없음 | 쿼리 캐시, 연결 멀티플렉싱, 쿼리 방화벽, 미러링 |
| 프로토콜 | Classic, X Protocol | MySQL, PostgreSQL(3.x) |
| 운영 관측 | 로그 + Router REST API(8443) | Admin 통계 테이블, Prometheus(3.0.13 HTTPS) |
| 대표 실패 모드 | 메타데이터 갱신 중 `connect_timeout` 대기 | 승격 반영 지연 중 `ERROR 1290` |
| 라이선스 | GPL (Oracle 공식) | GPLv3 + 오픈소스 |

정리하면, **InnoDB Cluster를 쓴다면 Router가 기본값**입니다. 별도 설치 없이 클러스터 메타데이터를 그대로 따라가고, 6450 포트의 읽기/쓰기 분리와 `wait_for_my_writes`까지 제공합니다. ProxySQL은 비동기 토폴로지이거나, 쿼리 캐시·라우팅 규칙·멀티플렉싱 같은 ProxySQL 고유의 기능이 필요할 때 선택합니다. 둘 다 쓸 필요는 없으며, 오히려 두 겹의 캐시·폴링이 장애 조치 지연을 두 번 더하게 만듭니다. Orchestrator는 Router·ProxySQL과 경쟁 관계가 아니라 비동기 토폴로지에서 "누가 승격할지"를 결정하는 페일오버 컨트롤러입니다.

### 4.5 라우팅 설계에서 저지르기 쉬운 실수

1. **6446과 6447을 각각 별도 풀로 쓰면서 읽기 후 쓰기를 기대한다.** 6447에서 읽은 값이 최신이 아닐 수 있고, 트랜잭션 안에서 읽고 쓰는 경우 지연이 꼬입니다.
2. **6450의 `wait_for_my_writes`를 만능으로 본다.** 자기 세션의 마지막 쓰기만 기다리며, 동시 갱신 손실은 막지 못합니다. 갱신 손실이 걸린 경로는 6446으로 보냅니다.
3. **ProxySQL에서 `writer_is_also_reader`의 의미를 모른다.** 기본 0이면 PRIMARY는 reader 호스트그룹에 들어가지 않아, 노드 1대 장애 시 읽기 용량이 예상보다 크게 줄어듭니다. 읽기 용량이 필요하면 `1`(writer도 reader) 또는 `2`(backup writer만 reader)를 검토합니다.
4. **애플리케이션이 장애 중 에러를 재시도하지 않는다.** Router 장애 조치 중에는 `ERROR 2013`(연결 유실), `ERROR 2003`(연결 거부), ProxySQL 앞에서는 `ERROR 1290`이 납니다. 짧은 백오프로 이 셋을 재시도하도록 커넥션 풀 또는 래퍼를 설정하지 않으면, HA가 있어도 장애는 곧 에러 응답이 됩니다.

## 5. 장애 조치 지연·Split-Brain·트러블슈팅

### 5.1 30초의 내역 — 실측 타임라인

2026년 12월 1일에 공개된 3노드 InnoDB Cluster 실측(MySQL 8.4.13, Router 8.4.10)은 "기본값이지만 장애 조치는 느리다"는 말의 근거를 숫자로 보여 줍니다. PRIMARY(db1)를 동결하고 0.2초마다 주문을 쓰는 클라이언트로 측정한 결과입니다.

| 시각 | 사건 | 비고 |
|---|---|---|
| 0초 | PRIMARY 동결 | TCP 연결은 수락되고 MySQL 인사말만 오지 않는 frozen 상태 |
| 5초 | 다른 멤버들이 의심 생성 | 초기 감지 기간 5초 |
| 15.7초 | Router가 새 연결을 db1로 보내기를 중단 | Router가 metadata를 다시 읽을 때 db1을 먼저 만나 `connect_timeout` 5초를 기다림. 6446 리스너가 닫히고 클라이언트는 `ERROR 2003` |
| 21.6초 | 추방 완료 · 새 PRIMARY(db2) 선출 | `member_expel_timeout=5`인데도 21초대가 걸림. 재확인 주기 때문으로 보이며 문서화되어 있지 않음 |
| 30.8초 | Router 6446 재개, 첫 쓰기 성공 | Router가 새 PRIMARY를 따라가는 데 8~9초가 더 걸림 |

기본값에서 쓰기 중단은 24~31초였습니다(db1이 동결되면 30.8초·30.4초, db2가 동결되면 24.2초 — Router가 db1에서 먼저 답을 받기 때문). 그룹이 이미 새 PRIMARY를 뽑은 뒤에도 실패한 쓰기가 9건 있었습니다. 원인은 Router가 6446 리스너를 닫아 두었기 때문입니다.

여기서 줄일 수 있는 것은 두 가지입니다. 실험에서 `cluster.setOption('expelTimeout', 0)`은 선출 시각을 6.3초로 앞당겼고(`1`은 `5`와 같은 21.4초), Router `[DEFAULT]`의 `connect_timeout=1`은 Router가 db1로 보내기를 15.7초에서 7.6초로 앞당겼습니다. 둘 다 적용하는 db2 동결 시나리오에서는 **7.5초**에 쓰기가 재개됐고 6446 포트는 닫히지 않았습니다.

```mermaid
flowchart TB
  T0["0초<br/>PRIMARY 동결 · TCP는 연결됨"] --> T1["5초<br/>다른 멤버가 의심 생성"]
  T1 --> T2["15.7초<br/>Router 메타데이터 갱신 실패<br/>6446 LISTEN 중단 · 연결 정리"]
  T2 --> T3["21.6초<br/>추방 완료 · 새 PRIMARY 선출"]
  T3 --> T4["30.8초<br/>Router 6446 재개 · 첫 쓰기 성공"]
  T1 -.-> T5["expelTimeout 0<br/>선출 6.3초"]
  T5 -.-> T6["connect_timeout 1 함께 적용<br/>쓰기 재개 약 7.5초"]
```

| 설정 | 기본값 | 튜닝 | 줄어드는 구간 | 대가 |
|---|---|---|---|---|
| `expelTimeout` | 5초 | 0초 | 의심 후 추방·선출 21초대 → 6.3초 | 6초짜리 네트워크 순단에도 멤버가 추방됨. 8.0.21 이전 기본값은 0이었음 |
| Router `connect_timeout` | 5초 | 1초 | Router가 죽은 PRIMARY를 기다리는 시간 15.7 → 7.6초 | 동일 IDC에서는 여유가 있지만 리전 간에는 너무 짧음 |
| `autorejoin_tries` | 3 | 0~1 | (복구 시간 아님) 오추방 후 재합류 대기 5분×3을 줄임 | 재합류 자동화 포기 |
| Router `ttl` / notifications | 0.5초 / off | 60초 / on | 메타데이터 폴링 부하 감소 | 알림 지연·X Protocol 포트 의존 |

표에서 `expelTimeout`은 AdminAPI 옵션인 `group_replication_member_expel_timeout`, `autorejoin_tries`는 `group_replication_autorejoin_tries`의 줄임 표기입니다.

주의할 점은 이 수치가 한 실험 환경(동일 네트워크, Linux, 8.4.13)의 값이라는 것입니다. 특히 `expelTimeout=1`과 `5`가 똑같이 21초대였다는 결과는 "expel timeout을 조금 줄이는 것은 효과가 없다"는 뜻이므로, 시간을 줄이려면 0 또는 충분히 큰 값(예: 10~30초, 순단 tolerance 목적) 중 하나를 의식적으로 고르는 편이 낫습니다. 네트워크가 불안정한 환경에서 오추방을 막으려면 0은 피하고, 반대로 "30초 안에 넘겨준다"는 RTO 목표가 있으면 `expelTimeout=0`과 Router `connect_timeout` 튜닝을 함께 가져가되 오추방 후 Clone·재합류 비용을 감수해야 합니다.

### 5.2 Router 설정으로 줄이는 방법

Router 쪽에서 손볼 수 있는 값은 세 가지입니다.

- `[DEFAULT] connect_timeout`: bootstrap이 5를 씁니다. 같은 네트워크라면 1~2초로 낮춰 죽은 노드에 대한 대기를 줄입니다.
- `[metadata_cache] ttl`: 기본 0.5초. 멤버가 X Protocol로 변경을 밀어 주는 `--conf-use-gr-notifications`(`use_gr_notifications=1`)를 쓰면 ttl을 60으로 키워 폴링 부하를 줄일 수 있습니다. 단 알림이 오지 않는 상태(예: X Protocol 포트 차단)에서는 ttl 동안 옛 정보를 씁니다.
- `[routing:*] routing_strategy`: 읽기 라우트는 `round-robin-with-fallback`이라 SECONDARY가 모두 죽으면 PRIMARY로 폴백합니다. 읽기 부하가 PRIMARY로 몰리는 것을 원치 않으면 폴백을 전제로 용량을 설계해야 합니다.

애플리케이션 쪽에서는 커넥션 풀(HikariCP 등)의 `connectionTimeout`이 Router의 장애 조치보다 짧으면 풀 획득이 먼저 실패합니다. 풀 획득 타임아웃은 장애 조치 예상 시간보다 길게(예: 30초 이상) 잡거나, 재시도 래퍼로 `2013`·`2003`·`1290`을 짧은 백오프로 다시 시도하도록 합니다. 커넥션 풀과 타임아웃 예산은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)의 계층별 예산을 그대로 적용합니다.

### 5.3 Split-Brain 방어 — ERROR 3100과 1290

Split-Brain은 "네트워크가 갈라져 양쪽이 각자 PRIMARY라고 믿는" 상태입니다. Group Replication은 합의 쿼럼(과반수)으로 이를 막습니다. 3노드에서 한 노드가 고립되면 그 노드는 과반수가 없어 어떤 트랜잭션도 인증받을 수 없습니다.

```mermaid
flowchart TB
  W["구 PRIMARY에 쓰기 도착<br/>read_only OFF"] --> Q{"과반수에 닿는가"}
  Q -->|"예"| OK["인증 통과<br/>정상 커밋"]
  Q -->|"아니오"| E3100["before_commit 옵저버 실패<br/>ERROR 3100 · 롤백"]
  E3100 --> EXIT["추방되면 OFFLINE_MODE<br/>연결 종료<br/>super_read_only ON"]
  EXIT --> E1290["이후 쓰기는 ERROR 1290<br/>또는 OFFLINE_MODE 거부"]
  E1290 --> RETRY["클라이언트 재시도<br/>Router ttl 0.5초 후 새 PRIMARY"]
  RETRY --> NEW["새 PRIMARY<br/>일관성 기본값 유지<br/>백로그 적용 후 재개"]
```

- **`ERROR 3100 (HY000): Error on observer while running replication hook 'before_commit'.`** 과반수를 잃은 멤버가 커밋 직전 옵저버 훅에서 실패한 것입니다. 8.4 기본 `exit_state_action=OFFLINE_MODE`가 적용되면 `offline_mode=ON`과 `super_read_only=ON`이 함께 걸리고, 일반 클라이언트 연결은 다음 요청에서 끊기며 새 연결은 거부됩니다. `CONNECTION_ADMIN` 권한 계정만 들어갈 수 있습니다.
- **`ERROR 1290 (HY000): The MySQL server is running with the --super-read-only option so it cannot execute this statement`** 이미 SECONDARY나 추방된 멤버로 라우팅된 연결에 쓰기가 도착했을 때 납니다. Router의 ttl 0.5초나 ProxySQL의 폴링 주기(1~1.5초) 동안 옛 PRIMARY로 간 쓰기가 이 오류로 거부되는 정상 방어입니다.
- **`group_replication_unreachable_majority_timeout`** 기본값 0은 "소수 파티션은 영원히 기다린다"는 뜻입니다. 이 상태에서 소수 파티션 멤버는 상태를 유지하고 쓰기만 거부합니다. 운영자가 `cluster.forceQuorumUsingPartitionOf(...)`로 쿼럼을 강제로 만들 수 있지만, 이는 다른 쪽 파티션을 그룹에서 밀어내는 위험한 작업입니다. 강제 쿼럼 전에 남은 파티션이 스스로 물러나도록 과반수 노드에 `group_replication_unreachable_majority_timeout`(예: 30초)과 `exit_state_action=ABORT_SERVER`를 미리 걸어 두는 패턴이 권장됩니다.
- **서버 시작 시 `super_read_only=ON`** 문서가 권장하는 방어입니다. Group Replication이 PRIMARY로 정상 기동한 뒤에 OFF로 바꿉니다. `group_replication_start_on_boot=ON`인데 그룹 합류에 실패한 노드가 쓰기를 받는 사고를 막습니다.
- **errant GTID** 복구된 옛 PRIMARY에 그룹에 없는 트랜잭션이 남아 있으면 재합류가 거부되거나 Clone으로 덮어씌워집니다. 재합류 전 `SELECT @@GLOBAL.gtid_executed`와 `performance_schema.replication_group_members`를 비교해 errant 유무를 확인합니다.

### 5.4 증상별 트러블슈팅

| 증상 | 가장 흔한 원인 | 확인 | 조치 |
|---|---|---|---|
| 쓰기가 `ERROR 3100` | 과반수 상실, `before_commit` 옵저버 실패 | `performance_schema.replication_group_members`에서 ONLINE 수 | 과반수 회복 후 재합류. 트랜잭션 크기 초과(150MB)도 같은 에러로 보일 수 있음 |
| 쓰기가 `ERROR 1290` | SECONDARY로 라우팅됨, 옛 PRIMARY가 read_only | `@@read_only`, `@@super_read_only`, Router/ProxySQL 로그 | Router ttl·ProxySQL 폴링 확인, 클라이언트 1290 재시도 |
| Router 6446 연결 거부(`2003`) | Router가 메타데이터 갱신 중, 리스너 닫힘 | Router 로그 `metadata_cache`, `routing` | `connect_timeout` 낮춤, 26.10 이상(quarantine 버그 수정) |
| 진행 중 쿼리 `2013` | 장애 조치로 Router가 연결 정리 | Router 로그 `got request to disconnect` | 풀에서 연결 재생성, 2013 재시도 |
| 멤버 `UNREACHABLE` 반복 | 네트워크 순단, `expelTimeout` 0의 오추방 | `replication_group_members`, 네트워크 지연 | `expelTimeout` 올리고 `message_cache_size` 확인 |
| 멤버 `ERROR` · `OFFLINE` | 추방·자동 재합류 실패, applier 오류 | `SHOW REPLICA STATUS FOR CHANNEL 'group_replication_applier'` | `cluster.rejoinInstance()`. applier 오류는 Clone으로 복구 |
| 복제 지연·쓰기 지연 동시 상승 | 흐름 제어 조임 | `Gr_flow_control_throttle_count`, `replication_group_member_stats` | 느린 멤버 디스크·CPU 점검, 대형 트랜잭션 분할 |
| `ERROR 1236` GTID required | 필요 빈로그가 purge됨 | `SHOW REPLICA STATUS`의 `Last_Error` | Clone으로 재프로비저닝. `binlog_expire_logs_seconds` 재검토 |
| Clone 실패 | 도너 허용 목록 누락, 디스크 부족 | `performance_schema.clone_status`의 `ERROR_NO`/`ERROR_MESSAGE` | `clone_valid_donor_list`, 수신자 디스크 확보 |
| Router에서 `caching_sha2_password` 인증 실패 | 26.10 이하의 `COM_CHANGE_USER` 버그 | Router 로그, 클라이언트 오류 1045 | Router 26.10.0 이상, TLS 일관성 확인 |

### 5.5 페일오버 런북

```javascript
// 1) 상태 확인 (MySQL Shell)
var cluster = dba.getCluster();
cluster.status({ extended: 2 });

// 2) 계획된 스위치오버 (무중단 목적)
cluster.setPrimaryInstance('db2:3306');

// 3) 추방된 멤버 재합류 - 격차가 크면 Clone
cluster.rejoinInstance('db1:3306');

// 4) 특정 노드가 다시 그룹에 들어갈 수 있는지 점검
cluster.checkInstanceState('db1:3306');
```

장애 조치 후에는 새 PRIMARY의 `group_replication_consistency`가 `BEFORE_ON_PRIMARY_FAILOVER`인지, 옛 PRIMARY가 `OFFLINE_MODE`로 물러났는지, Router의 6446이 다시 열렸는지, 애플리케이션 풀이 새 연결을 만들었는지를 순서대로 확인합니다. 계획된 스위치오버(`setPrimaryInstance`)는 `group_replication_consistency`와 Router ttl 때문에 잠깐의 쓰기 거부가 있을 수 있으므로, 배포 창구와 함께 실행하는 편이 낫습니다.

## 6. InnoDB 튜닝·모니터링·운영 체크리스트 12항목

### 6.1 메모리

InnoDB의 메모리 예산은 버퍼 풀이 대부분입니다. 전용 호스트(MySQL만 도는 서버)에서는 물리 RAM의 **60~70%** 를 `innodb_buffer_pool_size`로 잡고, 나머지는 OS 페이지 캐시·연결 버퍼·메타데이터·Clone/백업 작업 여유로 남깁니다. 컨테이너·Kubernetes에서는 cgroup 메모리 한도의 50~60%로 보수적으로 잡고 `innodb_buffer_pool_size` 변경이 재시작을 부른다는 점(동적 변경은 chunk 단위)을 배포 계획에 넣습니다.

| 변수 | MySQL 8.4 기본값 | 권장·해석 |
|---|---|---|
| `innodb_buffer_pool_size` | 128MiB | 전용 호스트 RAM의 60~70% |
| `temptable_max_ram` | 전체 메모리의 3% (1~4GiB 범위) | 8.4에서 1GiB 고정 → 비율 기반으로 변경. 3%가 1GiB 미만이면 1GiB. 디스크 temptable(`temptable_max_mmap` 기본 0)로 넘어갈 때 IO 급증 |
| `innodb_log_buffer_size` | 64MiB | 대형 트랜잭션·LOB이 많으면 증액 |
| `innodb_io_capacity` | 10000 | 8.4에서 SSD/NVMe 기준으로 상향. HDD면 낮춰야 함 |
| `innodb_adaptive_hash_index` | OFF | 8.4에서 기본 OFF. 경합이 적은 고정 패턴에서만 켜기 |
| `innodb_flush_method` | Linux `O_DIRECT`(지원 시), 아니면 `fsync` | 8.4에서 기본이 O_DIRECT로 바뀜. 파일시스템이 지원하지 않으면 자동으로 fsync |
| `innodb_use_fdatasync` | ON | fsync 계열 호출을 fdatasync로 대체 |

8.4의 기본값 변화는 그대로 두는 편이 낫습니다. `innodb_flush_method=O_DIRECT`가 기본이 되면서 파일시스템 캐시와 버퍼 풀의 이중 캐싱이 줄었고, `temptable_max_ram`이 비율 기반이 되면서 내부 임시 테이블이 RAM에서 처리될 여지가 커졌습니다. 8.0 시절 my.cnf를 그대로 옮기며 `innodb_io_capacity=200` 같은 값을 유지하면 NVMe에서 불필요하게 느려질 뿐입니다.

### 6.2 I/O와 내구성

`innodb_flush_log_at_trx_commit=1`과 `sync_binlog=1`은 Semi-Sync·Group Replication의 보장과 함께 움직입니다. 이 둘을 2와 0으로 낮추면 커밋당 fsync가 사라져 처리량이 오르지만, 전원 손실 시 최대 1초의 커밋이 사라질 수 있습니다. "장애 조치에서 데이터를 잃지 않는다"는 목표가 있다면 이 둘은 그대로 두고, 병목이 disk fsync라면 NVMe·배터리 지원 캐시·redo 용량(`innodb_redo_log_capacity`)으로 해결합니다. 내구성을 낮추는 선택을 할 때는 반드시 애플리케이션의 재처리(멱등성 키)와 RPO를 함께 문서화합니다.

### 6.3 모니터링 — 무엇을 보고 어떻게 보는가

```sql
-- 1) 클러스터 멤버 상태 (ONLINE 3명이 정상)
SELECT CHANNEL_NAME, MEMBER_HOST, MEMBER_PORT, MEMBER_STATE, MEMBER_ROLE, MEMBER_VERSION
FROM performance_schema.replication_group_members;

-- 2) 그룹 트랜잭션 통계 (Membership 정족수, 대기 중 트랜잭션)
SELECT MEMBER_HOST, COUNT_TRANSACTIONS_IN_QUEUE, COUNT_TRANSACTIONS_CHECKED,
       COUNT_CONFLICTS_DETECTED, COUNT_TRANSACTIONS_REMOTE_IN_APPLIER_QUEUE,
       COUNT_TRANSACTIONS_REMOTE_APPLIED
FROM performance_schema.replication_group_member_stats;

-- 3) 복제 채널과 지연
SHOW REPLICA STATUS\G
SELECT CHANNEL_NAME, WORKER_ID, STATE, LAST_ERROR_MESSAGE
FROM performance_schema.replication_applier_status_by_worker
WHERE CHANNEL_NAME LIKE 'group_replication%';

-- 4) Semi-Sync 강등 감지 (비동기 토폴로지)
SHOW STATUS LIKE 'Rpl_semi_sync_source_status';
SHOW STATUS LIKE 'Rpl_semi_sync_source_no_tx';
SHOW STATUS LIKE 'Rpl_semi_sync_source_yes_tx';

-- 5) 9.7 Applier Metrics (컴포넌트 설치 후)
SELECT CHANNEL_NAME, TRANSACTIONS_PENDING_COUNT, TRANSACTIONS_COMMITTED_COUNT,
       WAITS_FOR_AVAILABLE_WORKER_COUNT, WAITS_COMMIT_SCHEDULE_DEPENDENCY_COUNT
FROM performance_schema.replication_applier_metrics;

-- 6) Clone 진행과 결과
SELECT STATE, ERROR_NO, BINLOG_FILE, BINLOG_POSITION, GTID_EXECUTED
FROM performance_schema.clone_status;
```

| 지표 | 임계 기준(예) | 의미·대응 |
|---|---|---|
| `replication_group_members.MEMBER_STATE` | `ONLINE`이 아닌 멤버 존재 | `UNREACHABLE`은 일시, `ERROR`는 개입 필요 |
| `COUNT_CONFLICTS_DETECTED` | 지속 증가 | 멀티프라이머리 충돌, 단일 PRIMARY에서도 비정상 쓰기 확인 |
| `COUNT_TRANSACTIONS_REMOTE_IN_APPLIER_QUEUE` | 수천 이상 지속 | SECONDARY 적용 지연 → 읽기 제외 고려 |
| `Gr_flow_control_throttle_count` | 증가 추세 | 느린 멤버 원인 조사 |
| `Rpl_semi_sync_source_status` | 0으로 떨어짐 | Semi-Sync 강등 → 유실 가능 상태 |
| `Seconds_Behind_Source` | 5초 초과(SLA에 따라) | 레플리카 지연 알림 |
| Router 6446 포트 헬스 | 연결 거부 | 장애 조치 중이거나 Router 비정상 |

알림은 "노드가 죽었을 때"보다 "보장이 깨졌을 때" 울리도록 설계합니다. 예를 들어 Semi-Sync가 켜져 있는데 `Rpl_semi_sync_source_status=0`이거나, 3노드 클러스터에서 `ONLINE`이 2명인 상태가 1분 이상 지속되면 알림을 냅니다. 반대로 장애 조치 중 1분 이내의 `UNREACHABLE`은 노이즈가 될 수 있으므로 지속 시간으로 판단합니다.

### 6.4 9.7로 올린 뒤 관찰할 것

9.7로 올리면 처음으로 `Gr_flow_control_*` 상태 변수와 `replication_applier_metrics`가 보이기 시작합니다. 업그레이드 직후에는 이 값들의 기준선을 1~2주 수집해 두고, 9.7 CE 컴포넌트(Flow Control Statistics·Applier Metrics·Primary Election)를 켰을 때 지연이나 조임이 늘지 않는지 확인합니다. `group_replication_communication_stack`을 `XCOM`으로 두고 있었던 독립 GR 환경은 9.7.2에서 deprecated 되었으므로 `MYSQL` 전환을 미리 계획합니다. `replica_allow_higher_version_source=OFF`는 무중단 업그레이드 중 사고를 막는 데 유용하지만, 업그레이드 순서(레플리카 먼저, 소스 나중)를 정한 뒤에 켜야 합니다.

### 6.5 실무 체크리스트 12항목

1. **버전 고정**: 서버 8.4.13.1 또는 9.7.4.1, Router 26.10.0 이상, Shell 26.10.0.1, ProxySQL 3.0.13 — CSPU 2026-11의 CVE-2026-114952(서버)·CVE-2026-115557(Shell)을 모두 닫았는가.
2. **인증 정리**: `mysql_native_password` 사용 계정 0건, 복제·라우터·모니터 계정 모두 `caching_sha2_password` + TLS인가.
3. **GTID**: 모든 노드 `gtid_mode=ON`, `enforce_gtid_consistency=ON`, `SOURCE_AUTO_POSITION=1`. `Ongoing_anonymous_transaction_count=0`.
4. **빈로그 보관**: `binlog_expire_logs_seconds`와 디스크가 Clone·재합류 시간을 감당하는가. auto_purge를 끄지 않았는가.
5. **Semi-Sync(비동기 토폴로지)**: `rpl_semi_sync_source_enabled=ON`, 타임아웃 10000ms 강등 여부를 모니터링하는가. GR에서는 Semi-Sync를 켜지 않았는가.
6. **병렬 복제**: `replica_parallel_workers`(기본 4)와 `replica_preserve_commit_order=ON` 확인. 0으로 두지 않았는가.
7. **GR 기본값 확인**: `consistency=BEFORE_ON_PRIMARY_FAILOVER`, `exit_state_action=OFFLINE_MODE`, `member_expel_timeout`을 의식적으로 골랐는가(5 기본 vs 0).
8. **Split-Brain 방어**: 시작 시 `super_read_only=ON`, 과반수 상실 시 동작(`unreachable_majority_timeout`)과 강제 쿼럼 절차를 문서화했는가.
9. **Router 설정**: `connect_timeout`, `ttl`(또는 `use_gr_notifications`), 6450 사용 여부, 26.10 이상 여부.
10. **클라이언트 재시도**: `2013`·`2003`·`1290`(ProxySQL)에 대한 짧은 백오프 재시도와 커넥션 풀 타임아웃 예산이 있는가.
11. **Clone·복구 훈련**: Clone과 `cluster.rejoinInstance()`를 실제로 한 번 수행했는가. `clone_valid_donor_list`와 수신자 디스크 여유를 확인했는가.
12. **관측·알림**: `replication_group_members`, `replication_group_member_stats`, `Gr_flow_control_*`(9.7), `Rpl_semi_sync_source_status`(비동기)에 대한 대시보드와 알림이 있는가.

### 6.6 마무리

MySQL의 HA는 "레플리카를 띄우는 일"이 아니라 "결정의 시간을 설계하는 일"입니다. GTID로 복제 좌표를 없애고, Semi-Sync나 Group Replication 합의로 무엇을 잃지 않을지 정하고, Router·ProxySQL로 트래픽이 따라오는 시간을 계산하고, Split-Brain에서 쓰기를 거부하는 기본값을 신뢰하되 강제 쿼럼 같은 예외 절차를 문서화하는 것 — 이 네 가지가 30초와 7.5초를 가르는 지점입니다. 2026년 말 기준으로는 9.7 LTS가 HA 관찰성을 Community Edition에 내려 주었으니, 신규 클러스터는 9.7.4.1을 기준선으로 두고 시작하는 편이 좋습니다.

점검 목록은 6.5절의 12항목을 장애 조치 훈련 때마다 그대로 사용하고, 관련 글의 락·격리 수준·스키마 변경·타임아웃·종료 순서와 함께 읽으면 HA 구성을 한 바퀴 점검할 수 있습니다.
