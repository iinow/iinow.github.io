---
layout: post
title: "PostgreSQL 백업·PITR과 재해 복구 실무 설계 — 논리/물리 백업, 증분 백업, pgBackRest, 복구 훈련까지"
summary: "PostgreSQL 19의 WAL 아카이빙과 PITR, 네이티브 증분 백업과 pg_combinebackup, pgBackRest 2.60, CloudNativePG 1.31과 Barman Cloud Plugin까지 — RPO/RTO 설계부터 복구 훈련 체크리스트까지 정리합니다."
image: /img/og/postgresql-backup-pitr-dr-design.png
image_alt: "PostgreSQL 백업·PITR과 재해 복구 실무 설계 — 논리/물리 백업, 증분 백업, pgBackRest, 복구 훈련까지"
category: 개발
lang: ko
ref: postgresql-backup-pitr-dr-design
---

<dl class="facts">
  <div><dt>PostgreSQL</dt><dd>19</dd></div>
  <div><dt>pgBackRest</dt><dd>2.60.1</dd></div>
  <div><dt>CNPG</dt><dd>1.31.0</dd></div>
  <div><dt>Barman</dt><dd>0.16.0</dd></div>
</dl>

## 백업이 있는 것과 복구할 수 있는 것은 다르다

PostgreSQL을 오래 운영하다 보면 "백업은 매일 돌고 있다"는 말과 "어제 12시 55분 상태로 되돌려 달라"는 요구 사이에는 큰 간격이 있다는 걸 알게 됩니다. `pg_dump`로 받아 둔 덤프는 테이블 하나를 되살리는 데는 좋지만 특정 시각으로 되돌릴 수 없고, `pg_basebackup`으로 받은 물리 백업은 그 자체로는 백업이 끝난 시점까지만 복구됩니다. 두 사이를 잇는 것이 완료된 WAL 세그먼트를 계속 쌓아 두는 **연속 아카이빙**이고, 이것이 **PITR(Point-in-Time Recovery)**의 토대입니다. PostgreSQL 19 문서는 이 점을 못 박아 둡니다. "`pg_dump`와 `pg_dumpall`은 파일 시스템 수준 백업이 아니며 WAL 재생에 쓸 만큼의 정보를 담지 않는다." PostgreSQL 19의 REPACK·`pg_plan_advice` 같은 기능 변화는 [PostgreSQL 19 실무 정리](/posts/postgresql-19/)에서 다뤘고, 이 글은 그 위에서 "무엇을, 어디에, 얼마나 자주, 그리고 정말 복구되는지 어떻게 확인할 것인가"를 다룹니다.

2026년 12월 기준으로 이 영역의 최신 기준선은 이렇습니다.

- **PostgreSQL 19** — `pg_basebackup --incremental`과 WAL 요약(`summarize_wal`), `pg_combinebackup`으로 이어지는 네이티브 증분 백업이 자리를 잡았습니다.
- **pgBackRest v2.60.1** (2026-11-16) — v2.60.0(2026-10-18)에서 페이지 체크섬 오류를 기본 오류로 바꾼 `checksum-page-error`가 들어왔고, v2.59.3(2026-10-04)은 약한 암호화 서브키 생성 버그를 긴급 수정했습니다.
- **CloudNativePG 1.31.0** (2026-12-10) — PostgreSQL 19와 Kubernetes 1.37을 지원합니다. 인트리 Barman Cloud 백업을 지원하는 마지막 마이너 릴리스입니다(1.32.0에서 제거 예정).
- **Barman Cloud Plugin v0.16.0** (2026-11-09) — CNPG에서 오브젝트 스토리지 백업을 담당하는 CNPG-I 플러그인입니다.

이 글은 여섯 부분으로 나눠 운영에서 바로 손대는 것들을 정리합니다.

1. 백업 전략과 RPO/RTO 설계 — 논리·물리·연속 아카이빙 비교, 3-2-1-1-0
2. WAL 아카이빙과 PITR 동작 원리 — `archive_command` vs `archive_library`, 복구 타깃 5종, `recovery_target_action` 함정
3. PostgreSQL 네이티브 증분 백업과 합성 — `pg_basebackup --incremental`, `pg_combinebackup`, `pg_verifybackup`
4. pgBackRest 2.60 실무 설정 — stanza, full/diff/incr, S3 저장소·보존 정책, PITR 복구
5. Kubernetes: CloudNativePG 1.31 + Barman Cloud Plugin 0.16 — 인트리 전환, `ObjectStore`, `ScheduledBackup`, PITR
6. 복구 훈련과 장애 진단 체크리스트

## 1. 백업 전략과 RPO/RTO 설계

### 1.1 논리·물리·연속 아카이빙 비교

PostgreSQL에서 고를 수 있는 백업은 크게 세 층입니다. 어느 하나가 다른 하나를 대체하지 않으며, 세 층을 각각 다른 목적으로 함께 두는 것이 정상입니다.

| 항목 | 논리 백업 (`pg_dump`) | 물리 백업 (`pg_basebackup`) | 물리 + WAL 아카이빙(PITR) |
|---|---|---|---|
| 범위 | 데이터베이스·객체 선택 가능 | 클러스터 전체 | 클러스터 전체 |
| 형식 | SQL 스크립트 또는 사용자 정의 형식(`-Fc`·`-Fd`·`-Ft`) | 데이터 파일 복사 + `backup_manifest` | 베이스 백업 + 완료된 WAL 세그먼트 |
| 복구 시점 | 덤프가 본 일관 스냅샷 시점 | 백업 종료 시점(또는 `-X stream`으로 포함한 WAL까지) | 아카이브에 있는 임의의 시점 |
| PITR | 불가(공식 문서가 명시) | WAL 아카이브를 함께 두면 가능 | 본래 목적 |
| 복구 속도 | 느림(적재·인덱스 재생성) | 빠름 | 베이스 복원 + WAL 재생량에 비례 |
| 버전·아키텍처 이식 | 다른 메이저 버전·아키텍처로 가능 | 같은 메이저 버전·아키텍처 | 같은 메이저 버전·아키텍처 |
| 대표 용도 | 부분 복구, 버전 업그레이드 점검, 감사 스냅샷 | 주기적 풀 백업, 스탠바이 시드 | 분 단위 이하 RPO를 요구하는 재해 복구 |

- **`pg_dump`**는 MVCC 스냅샷을 읽어 일관된 논리 덤프를 만듭니다. `-Fd`(디렉터리 형식)와 `-j`를 함께 쓰면 테이블 단위로 병렬 덤프·복원할 수 있습니다. 하지만 파일 시스템 수준 백업이 아니라 WAL 재생에는 쓸 수 없고, 복원할 때 인덱스를 다시 만들어야 해서 대용량에서는 RTO가 길어집니다.
- **`pg_basebackup`**은 복제 프로토콜로 클러스터 전체를 파일 수준에서 복사합니다. 백업 중 자동으로 백업 모드를 들고 나며, 결과에는 파일 체크섬을 담은 `backup_manifest`가 함께 남습니다(기본 체크섬 알고리즘 `CRC32C`). 백업 자체는 온라인으로 뜨지만, 복구한 뒤 일관된 상태로 열려면 백업 중·후에 생성된 WAL이 필요합니다(`-X stream`은 그 WAL을 백업에 함께 넣습니다).
- **연속 아카이빙(PITR)**은 완료된 WAL 세그먼트(기본 16MB)를 아카이브에 계속 쌓아, 베이스 백업 시점부터 임의의 시점까지 재생할 수 있게 합니다. 제약도 분명합니다. 클러스터 전체만 복구할 수 있고 부분 복구는 안 되며, 베이스 백업의 시작 시점까지 거슬러 올라가는 연속된 WAL이 있어야 합니다. 아카이브 스토리지는 WAL 생성량만큼 계속 늘어납니다.

### 1.2 RPO/RTO로 고르는 조합

RPO(Recovery Point Objective)는 "얼마나 많은 데이터를 잃을 수 있는가", RTO(Recovery Time Objective)는 "얼마나 빨리 서비스로 돌아와야 하는가"입니다. 백업 도구를 먼저 고르지 말고 이 두 숫자를 먼저 정한 뒤 조합을 고릅니다.

| 목표 | 필요한 것 | 현실적 수단 |
|---|---|---|
| RPO 24시간, RTO 수 시간 | 하루 1회 풀 백업 | `pg_dump` 또는 `pg_basebackup` 일일 실행 |
| RPO 수 분, RTO 수십 분~수 시간 | 주 1회~일 1회 물리 풀 + WAL 아카이브 | `pg_basebackup`·pgBackRest 풀 + `archive_timeout` 60초 내외 |
| RPO 0(동기 복제), RTO 분 | 동기 스탠바이 + 별도 아카이브 백업 | `synchronous_commit`·동기 스탠바이 + 오브젝트 스토리지 백업 |
| 리전 소실 대비 | 오프사이트 오브젝트 스토리지 베이스·WAL | 다른 리전 S3 버킷, 버전 관리·Object Lock |

RPO를 실제로 결정하는 것은 `archive_timeout` 하나가 아닙니다. `min(archive_timeout, WAL 생성 속도, 아카이브 파이프라인 지연)` 중 가장 느린 쪽이 RPO입니다. `archive_timeout`을 60초로 두어도 아카이브 명령이 10분째 실패하고 있으면 그 순간의 RPO는 10분을 넘습니다. RTO는 베이스 백업 크기, 복원 대역폭, 재생해야 할 WAL 양, 승격·트래픽 전환 시간의 합입니다. 주 1회 풀 백업과 일 1회 풀 백업 중 무엇을 택할지는 RPO보다 재생해야 할 WAL 양(즉 RTO)과 아카이브 보존 비용을 보고 정합니다. 읽기 확장과 장애 조치 설계는 [DB 읽기/쓰기 분리와 PgBouncer 실무 설계](/posts/database-read-write-split-pgbouncer-design/)와 함께 보면 좋습니다.

### 1.3 3-2-1-1-0 규칙

백업 사본을 세는 규칙으로 널리 쓰이는 **3-2-1-1-0**을 PostgreSQL 운영에 그대로 옮기면 이렇습니다.

| 숫자 | 뜻 | PostgreSQL에서의 구현 |
|---|---|---|
| 3 | 데이터 사본 3개 이상 | 프라이머리 + 스탠바이 + 별도 저장소의 백업 |
| 2 | 서로 다른 매체 2종 이상 | 로컬 블록 스토리지(스탠바이) + 오브젝트 스토리지 |
| 1 | 오프사이트 사본 1개 이상 | 다른 리전·다른 계정의 버킷 |
| 1 | 오프라인 또는 불변(immutable) 사본 1개 | S3 Object Lock·버전 관리 잠금, 또는 보관 후 분리된 매체 |
| 0 | 복구 검증 오류 0건 | 정기 복구 훈련으로 실제 복원·기동·정합성 확인 |

마지막 0이 핵심입니다. 랜섬웨어나 운영자 실수로 삭제·덮어쓰기가 일어나는 시나리오를 막으려면 불변 사본이 필요하고, 그 사본이 실제로 복구되는지 확인하지 않으면 나머지 숫자는 장식에 그칩니다. 오브젝트 스토리지의 수명 주기와 파티션 단위 삭제 정책은 [PostgreSQL 파티셔닝과 보존 설계](/posts/postgresql-partitioning-retention-design/)의 보존 개념과 함께 설계합니다.

### 1.4 전체 백업·복구 흐름

```mermaid
flowchart TD
  A["프라이머리 PostgreSQL"] -->|"스트리밍 복제"| B["스탠바이 (핫 스탠바이)"]
  A -->|"pg_basebackup / pgBackRest full·diff·incr"| C["베이스 백업 저장소"]
  A -->|"완료된 WAL 세그먼트 (기본 16MB)"| D["WAL 아카이브 (S3·오브젝트 스토리지)"]
  C --> E["복구 대상 (격리된 인스턴스·네임스페이스)"]
  D --> E
  E --> F["pg_combinebackup·pg_verifybackup 검증"]
  F --> G{"복구 타깃 도달?"}
  G -->|"일시정지 (pause)"| H["SELECT로 데이터 확인 후 pg_wal_replay_resume()"]
  G -->|"승격 (promote)"| I["새 타임라인으로 서비스 복귀"]
  H --> I
```

- **왼쪽 가지(스탠바이)**는 가용성과 짧은 RTO를 담당합니다. 하지만 스탠바이는 프라이머리의 실수를 그대로 복제하므로(실수로 `DELETE`를 커밋하면 스탠바이에도 반영됩니다) 백업을 대신하지 못합니다.
- **가운데·아래 가지(베이스 + WAL)**가 PITR의 재료입니다. 베이스 백업은 특정 시점의 출발점이고, WAL 아카이브는 그 뒤의 모든 변경을 재생할 재료입니다.
- **복구 대상**은 반드시 운영과 격리된 곳에서 먼저 검증합니다. `pause`로 멈춰 읽기 쿼리로 원하는 시점인지 확인한 뒤 `pg_wal_replay_resume()`으로 마무리하는 흐름이 안전합니다.

## 2. WAL 아카이빙과 PITR 동작 원리

### 2.1 WAL 아카이빙 설정 — wal_level, archive_mode, archive_command vs archive_library

WAL 아카이빙은 "완료된" 세그먼트에만 동작합니다. 세그먼트가 16MB만큼 차거나 강제 스위치가 일어나야 아카이브 명령이 호출됩니다. 관련 설정을 정리하면 이렇습니다.

| 설정 | 값 | 메모 |
|---|---|---|
| `wal_level` | `replica`(기본) 이상, 논리 디코딩이면 `logical` | `minimal`에서는 `archive_mode`를 켤 수 없음. 서버 시작 시에만 변경 |
| `archive_mode` | `off` / `on` / `always` | 서버 시작 시에만 변경. `always`는 복구·스탠바이 중에도 아카이브 |
| `archive_command` | 셸 명령, `%p`(경로)·`%f`(파일명) 치환 | 성공했을 때만 종료 코드 0. 설정 파일 재적재로 변경 가능 |
| `archive_library` | C 아카이브 모듈 이름 | `archive_command`와 **둘 다** 설정하면 오류 |
| `archive_timeout` | 보통 60초 내외 | 저트래픽 구간에서 강제 스위치. 세그먼트는 그대로 16MB |

- **`archive_mode = always`**는 복구 중이거나 스탠바이인 서버에서도 아카이브를 켭니다. 스탠바이에서 받은 WAL을 다시 아카이브하거나, 스탠바이에서 백업을 뜨는 구성에서 씁니다. `on`과 `always`는 정상 운영 중에는 차이가 없습니다.
- **`archive_command`와 `archive_library`**는 배타적입니다. 둘 다 설정하면 서버가 오류를 냅니다. `archive_mode`를 `on`으로 두고 `archive_command`를 빈 문자열(`''`)로 두면 아카이빙이 일시 중지된 상태가 되어 WAL이 `pg_wal/`에 계속 쌓입니다(디스크가 차면 PostgreSQL은 PANIC으로 내려갑니다).
- **`/bin/true` 같은 우회는 금물**입니다. 문서는 "아무것도 하지 않고 true만 반환하는 명령은 아카이빙을 사실상 끄는 것이지만, 아카이브 복구에 필요한 WAL 파일의 연속성(체인)을 끊는다"라고 경고합니다. 성공할 때만 0을 반환해야 하고, 이미 있는 파일을 덮어쓰지 않도록 `test ! -f`를 앞에 두는 패턴이 기본입니다.
- 아카이브 명령이 시그널(서버 종료용 SIGTERM 제외)이나 125보다 큰 종료 코드(명령을 찾을 수 없음 등)로 끝나거나 `ERROR`/`FATAL`을 내면 아카이버 프로세스가 중단되고 postmaster가 다시 띄웁니다. 이 경우는 `pg_stat_archiver`에 실패로 집계되지 않으니 로그도 함께 봐야 합니다.
- 서버가 크래시 후 같은 WAL 파일을 다시 아카이브하려 할 수 있습니다. 이때 기존 아카이브와 내용이 같고 완전히 기록된 상태라면 0(또는 `true`)을, 내용이 다르면 0이 아닌 값을 반환해야 합니다.

```conf
# postgresql.conf
wal_level = replica
archive_mode = on
archive_command = 'test ! -f /archive/wal/%f && cp %p /archive/wal/%f'
archive_timeout = 60
```

```sql
SELECT archived_count, failed_count,
       last_archived_wal, last_archived_time,
       last_failed_wal, last_failed_time
FROM pg_stat_archiver;
```

`failed_count`가 늘거나 `last_archived_time`이 현재 시각에서 멀어지면 즉시 확인해야 합니다. `pg_wal/` 디렉터리 크기도 함께 감시하면 아카이버가 멈춘 상태에서 디스크가 차는 일을 미리 막을 수 있습니다.

### 2.2 archive_timeout과 스토리지 비용

`archive_timeout`은 트래픽이 뜸한 시간대에 "아직 채워지지 않은 세그먼트"가 아카이브되지 않아 RPO가 길어지는 것을 막습니다. 값이 0보다 크면 마지막 세그먼트 스위치 이후 그 시간이 지나고 데이터베이스 활동(체크포인트 포함)이 있었을 때 새 세그먼트로 강제 전환합니다. 문제는 **강제로 닫힌 세그먼트도 꽉 찬 세그먼트와 같은 16MB 크기**라는 점입니다. 아카이브 용량은 다음과 같이 계산됩니다.

`하루 최대 세그먼트 수 = 86,400 ÷ archive_timeout(초)`, `하루 최대 용량 = 세그먼트 수 × 16MiB`

| `archive_timeout` | 하루 최대 세그먼트 | 하루 최대 용량(강제 스위치만) |
|---|---|---|
| 30초 | 2,880개 | 약 45GiB |
| 60초 | 1,440개 | 약 22.5GiB |
| 300초(5분) | 288개 | 약 4.5GiB |
| 900초(15분) | 96개 | 약 1.5GiB |

- 60초는 문서가 말하는 "1분 정도가 보통 합리적"인 범위이자, 저트래픽 구간에서도 RPO를 1분 이내로 묶는 값입니다. 다만 7일 보존이면 강제 스위치만으로 약 157GiB가 쌓입니다. 실제 WAL 생성량이 이보다 크면 그쪽이 상한이 됩니다.
- 용량이 부담되면 `archive_timeout`을 늘리거나(대신 저트래픽 구간 RPO가 늘어남), 오브젝트 스토리지 수명 주기로 보존을 관리하고 pgBackRest 같은 도구의 압축을 씁니다. 더 짧은 RPO가 꼭 필요하면 아카이빙 대신 스트리밍 복제(동기 스탠바이)를 씁니다.
- 스토리지 비용을 계산할 때는 세그먼트 원본 크기(비압축)와 실제 저장 크기(압축·수명 주기·버전 관리)를 나눠 봅니다. 버전 관리나 Object Lock이 켜져 있으면 삭제한 객체도 과금될 수 있습니다.

### 2.3 복구 타깃 다섯 가지

기본 동작은 WAL 끝까지 복구하는 것입니다. 더 이른 지점에서 멈추려면 다음 파라미터 중 **최대 하나만** 지정합니다. 둘 이상을 설정 파일에 적으면 서버가 오류를 냅니다. 모두 서버 시작 시에만 설정됩니다.

| 설정 | 기준 | 쓰임 |
|---|---|---|
| `recovery_target = 'immediate'` | 일관된 상태에 도달하는 즉시(온라인 백업이면 백업이 끝난 시점) | 백업 자체가 열리는지 확인하는 복구 |
| `recovery_target_name` | `pg_create_restore_point()`로 만든 이름 있는 복원 지점 | 배포·마이그레이션 직전 지점을 애플리케이션이 미리 표시 |
| `recovery_target_time` | 타임스탬프. 타임존 오프셋(`+09`) 또는 IANA 이름(`Asia/Seoul`), 타임존 약어는 불가 | 오조작이 일어난 시각(예: `2026-12-20 12:55:00+09`) |
| `recovery_target_lsn` | `pg_lsn` 값(예: `0/16B3748`) | 정확한 WAL 위치, CDC·복제 지점 기준 |
| `recovery_target_xid` | 32비트 또는 64비트 XID(64비트는 하위 32비트만 사용, 3 이상) | 특정 트랜잭션 직전·직후 |

- **`recovery_target_inclusive`**(기본 `on`)는 `time`·`lsn`·`xid`에 정확히 걸린 트랜잭션을 포함할지 정합니다. `off`면 타깃 바로 직전에서 멈춥니다.
- **`recovery_target_timeline`**(기본 `latest`)은 어느 타임라인을 따라갈지 정합니다. `current`는 베이스 백업을 뜬 시점의 타임라인, `0x11`처럼 `0x`를 붙인 16진수는 특정 타임라인 ID입니다.
- 이름 있는 복원 지점은 배포 파이프라인에서 미리 찍어 두면 편합니다. 예를 들어 스키마 마이그레이션 전에 `SELECT pg_create_restore_point('pre-migration-20261220');`를 실행해 두면, 잘못된 배포를 `recovery_target_name`으로 정확히 되돌릴 수 있습니다. 마이그레이션 자체의 안전한 순서는 [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/)에서 다룹니다.

### 2.4 recovery_target_action 함정 — pause·promote·shutdown

복구 타깃에 도달했을 때 서버가 할 일은 `recovery_target_action`로 정합니다.

| 값 | 동작 | 주의 |
|---|---|---|
| `pause` (기본) | 재생을 멈추고 읽기 쿼리를 허용. `pg_wal_replay_resume()`을 호출하면 복구 종료 | `hot_standby`가 꺼져 있으면 `shutdown`처럼 동작. 승격이 진행 중이면 `promote`처럼 동작. 원하는 지점이 아니면 서버를 끄고 타깃을 더 늦춰 재시작 |
| `promote` | 복구를 끝내고 쓰기를 허용, 새 타임라인으로 넘어감 | 자동화된 복구·훈련에 적합 |
| `shutdown` | 타깃에서 서버를 종료 | **`recovery.signal`이 자동으로 삭제되지 않습니다.** 설정을 바꾸거나 시그널 파일을 직접 지우지 않고 다시 기동하면 곧바로 종료됩니다 |

- 복구 모드는 데이터 디렉터리의 시그널 파일로 결정합니다. `recovery.signal`이 있으면 지정한 타깃까지의 복구(타깃이 없으면 아카이브 끝까지), `standby.signal`이 있으면 스탠바이 모드입니다. **둘 다 있으면 `standby.signal`이 우선**합니다. 정상적으로 복구가 끝나면 서버가 `recovery.signal`을 지워 다시 복구 모드로 들어가지 않게 합니다.
- 타깃을 지정했는데 아카이브가 타깃에 닿기 전에 끝나면 서버는 FATAL 오류로 종료합니다. "복구가 성공한 것처럼 보이는데 원하는 시점보다 이르다"는 상황은 조용히 넘어가지 않습니다.
- `recovery_target_action`은 타깃이 없으면 효과가 없습니다.
- `restore_command`는 아카이브에서 WAL 세그먼트를 가져오는 명령이고, 아카이브에 없는 파일을 요청받으면 0이 아닌 값을 반환해야 합니다. `%f`(파일명), `%p`(대상 경로), `%r`(마지막 유효 재시작점 파일명)이 치환됩니다.

```conf
# 복구 시점의 postgresql.conf (복구 후 제거하거나 recovery 기본값으로 되돌린다)
restore_command = 'pgbackrest --stanza=app archive-get %f "%p"'
recovery_target_time = '2026-12-20 12:55:00+09'
recovery_target_inclusive = on
recovery_target_timeline = 'latest'
recovery_target_action = 'promote'
```

### 2.5 타임라인 분기

복구한 서버가 `promote`로 쓰기를 시작하거나 스탠바이가 승격하면, PostgreSQL은 지금까지의 타임라인을 이어 가지 않고 **타임라인 ID(TLI)를 하나 올린 새 타임라인**을 시작합니다. 이때 아카이브에는 `00000002.history` 같은 히스토리 파일이 남아, 어느 지점에서 이전 타임라인과 갈라졌는지 기록됩니다. 같은 원본에서 두 번 승격하면 타임라인은 1 → 2와 1 → 2′처럼 갈라질 수 있고, 아카이브에는 여러 타임라인의 WAL이 섞입니다.

```mermaid
sequenceDiagram
  participant P as 원본 프라이머리
  participant A as WAL 아카이브
  participant R as 복구 서버
  P->>A: 타임라인 1 WAL 00000001000000000000000A
  Note over P: 12:00 장애로 승격 발생
  P->>A: 00000002.history 기록 후 타임라인 2 시작
  P->>A: 타임라인 2 WAL 00000002000000000000000B
  R->>A: recovery_target_time 11:55 요청 (타임라인 1)
  A-->>R: 타임라인 1 WAL 재생 후 정지
  Note over R: 승격 시 새 타임라인 3으로 분기
```

- `recovery_target_timeline = 'latest'`(기본)는 아카이브에서 찾은 가장 최신 타임라인을 따릅니다. 스탠바이가 승격된 뒤 따라가는 데는 좋지만, 장애 이전 시점을 확인하려는 복구에서는 의도와 다른 타임라인을 고를 수 있습니다.
- 장애 이전 타임라인에서 멈추고 싶으면 `current` 또는 16진수 ID(`0x11`)를 명시합니다. CNPG에서는 같은 역할을 `recoveryTarget.targetTLI`가 합니다.
- 타임라인이 갈라진 뒤에는 어느 쪽이 운영의 정답인지 아카이브만으로는 알 수 없습니다. 복구한 서버의 타임라인 번호와 히스토리 파일, `pg_controldata`의 최신 체크포인트 타임라인을 함께 기록해 두는 것이 좋습니다.

## 3. PostgreSQL 네이티브 증분 백업과 합성

### 3.1 WAL 요약(summarize_wal)

PostgreSQL의 네이티브 증분 백업은 "이전 백업 이후 어떤 블록이 바뀌었는가"를 서버가 WAL 요약 파일로 계산해 주는 방식입니다. 요약 파일은 `pg_wal/summaries` 디렉터리에 쌓이고, 증분 백업에는 **이전 백업의 시작 LSN부터 현재 백업의 시작 LSN까지**를 덮는 요약 파일이 모두 있어야 합니다.

```conf
# postgresql.conf — summarize_wal은 서버 재시작이 필요하다
wal_level = replica
summarize_wal = on
wal_summary_keep_time = '30d'
```

- `summarize_wal` 기본값은 `off`입니다. 프라이머리든 스탠바이든 켤 수 있지만, `wal_level = minimal`인 서버에서는 `summarize_wal = on`으로 시작할 수 없습니다(서버 시작 후 바꾸면 요약기는 돌지만 `minimal` WAL에 대한 요약은 만들지 않습니다).
- `wal_summary_keep_time` 기본값은 10일(분 단위 설정)입니다. 증분 백업을 받는 간격보다 넉넉히 크게 잡아야 합니다. 요약 파일이 지워졌거나 요약기가 따라가지 못하면 증분 백업은 실패합니다. 서버는 현재 백업의 시작 LSN을 정한 직후 필요한 요약 파일을 찾으므로, 방금 만든 요약이 디스크에 아직 없으면 나타날 때까지 기다립니다. 하지만 이미 지워졌다면 기다려도 소용없습니다.
- 요약 파일이 필요한 LSN 범위가 연속적이어야 하므로, 증분 백업 기반 백업을 중간에 건너뛰거나 다른 서버의 매니페스트를 섞으면 안 됩니다.

### 3.2 `pg_basebackup --incremental`

증분 백업은 이전 백업의 매니페스트(`backup_manifest`)를 서버에 넘겨 받는 방식입니다. 매니페스트는 백업 디렉터리 루트에 있습니다.

```bash
# 1) 기준 풀 백업
pg_basebackup -h pg-primary -U repl -D /backup/base/20261220-full \
  -F plain -X stream -c fast -l "full-20261220" -P

# 2) 첫 증분: 이전(풀) 백업의 backup_manifest를 넘긴다
pg_basebackup -h pg-primary -U repl -D /backup/base/20261220-incr1 \
  -F plain -X stream -c fast -l "incr1-20261220" -P \
  --incremental=/backup/base/20261220-full/backup_manifest

# 3) 다음 증분: 바로 이전 증분의 매니페스트를 넘긴다 (체인)
pg_basebackup -h pg-primary -U repl -D /backup/base/20261220-incr2 \
  -F plain -X stream -c fast -l "incr2-20261220" -P \
  --incremental=/backup/base/20261220-incr1/backup_manifest
```

- 결과 백업에서 관계(테이블·인덱스) 파일이 아닌 파일은 전부 복사되고, 일부 관계 파일은 이전 백업 이후 바뀐 블록과 메타데이터만 담은 증분 파일로 대체됩니다.
- 이전 백업은 서버의 더 이른 타임라인에 있어도 되지만, 서버가 그 타임라인에서 벗어난 시점 이후의 WAL을 요구해서는 안 됩니다. 그렇지 않으면 다른 이전 백업을 고르거나 새 풀 백업을 받아야 합니다.
- **체크포인트 제약**: 증분 백업은 이전 백업보다 늦은 체크포인트에서 재생을 시작할 수 있을 때만 가능합니다. 프라이머리에서는 각 백업이 새 체크포인트를 일으키므로 항상 충족됩니다. 스탠바이에서는 가장 최근 재시작점(restartpoint)에서 재생을 시작하므로, 이전 백업 이후 활동이 적으면 새 재시작점이 생기지 않아 증분 백업이 실패할 수 있습니다. 스탠바이에서 증분을 뜬다면 그 사이에 재시작점이 만들어지도록 활동이나 체크포인트 간격을 확인합니다.
- `-c fast`는 백업 시작 시 빠른 체크포인트를 요청합니다. 기본값은 다음 예약 체크포인트까지 기다리는 `spread`입니다.

### 3.3 pg_combinebackup과 pg_verifybackup

증분 백업은 **직접 기동할 수 없습니다.** 풀 백업부터 최신 증분까지 의존 사슬 전체를 모아 합성 풀 백업(synthetic full)을 만든 뒤에야 서버를 띄울 수 있습니다.

```bash
# 오래된 것부터 최신 순서로 나열해야 한다
pg_combinebackup -o /restore/20261220-synthetic \
  /backup/base/20261220-full \
  /backup/base/20261220-incr1 \
  /backup/base/20261220-incr2

# 합성 결과를 매니페스트 기준으로 검증
pg_verifybackup /restore/20261220-synthetic
```

- 인수는 **가장 오래된 풀 백업부터 최신 증분 순서**입니다. 출력 디렉터리는 `-o`로 반드시 지정합니다. 합성 결과는 다시 증분의 기준으로 쓸 수 있으므로, 오래된 체인을 합성본으로 접어(또는 새 풀처럼 다뤄) 체인을 짧게 유지할 수 있습니다.
- `pg_combinebackup`은 입력들이 서로 올바른 체인을 이루는지만 검증합니다. 개별 백업이 온전한지는 확인하지 않으므로, 파일 무결성은 `pg_verifybackup`으로 따로 확인합니다.
- 복사를 빠르게 하려면 `-k`(하드 링크), `--clone`(Btrfs·XFS·APFS의 reflink), `--copy-file-range`(Linux·FreeBSD)를 씁니다. `-k`는 입력과 출력이 같은 파일 시스템에 있어야 하고, 출력 디렉터리를 수정하면(서버를 띄우는 등) 입력 백업까지 영향을 받으므로 원본을 정리할 때만 씁니다. 테이블스페이스 위치는 `-T old=new`로 옮깁니다.
- **체크섬 주의**: `pg_combinebackup`은 페이지 체크섬을 다시 계산하지 않습니다. 체크섬이 꺼진 클러스터에서 받은 백업과 체크섬이 켜진 백업을 합치면 결과에 잘못된 체크섬 페이지가 섞일 수 있습니다. `pg_checksums`로 체크섬 상태를 바꿨다면 새 풀 백업을 받는 것이 안전합니다.

### 3.4 제약과 보존 체인 관리

- **의존 관계를 PostgreSQL이 추적하지 않습니다.** 공식 문서는 "PostgreSQL에는 나중 증분 백업을 복원하는 데 어떤 백업이 필요한지 스스로 알아내는 기능이 없다. 풀 백업과 증분 백업의 관계를 스스로 기록하고, 뒤의 증분을 복원할 때 필요할 수 있는 이전 백업을 지우지 않도록 해야 한다"라고 명시합니다. 네이티브 증분을 쓰는 순간 백업 카탈로그(풀 → 증분 1 → 증분 2, 생성 시각, 매니페스트 경로, 만료 예정일)를 직접 관리해야 합니다.
- **증분은 큰 데이터베이스에서 의미 있습니다.** 문서는 "대부분의 데이터가 바뀌지 않거나 천천히 바뀌는 비교적 큰 데이터베이스"에 맞고, 작은 DB라면 풀 백업이 관리하기 더 단순하며, 전체가 자주 바뀌는 큰 DB에서는 증분이 풀보다 조금 작은 정도라고 설명합니다.
- **보존 규칙**: 풀 백업을 지우기 전에 그 풀에 의존하는 증분을 먼저 정리합니다. 체인을 합성본으로 접었다면 새 기준으로 매니페스트를 다시 기록합니다. 만료 정책이 백업 체인과 WAL 아카이브 보존(베이스 백업 시작 시점부터)을 모두 덮는지 확인합니다.
- **백업 이력 파일**: 베이스 백업을 뜨면 아카이브에 `0000000100001234000055CD.007C9330.backup` 같은 이력 파일이 남습니다. 이 파일이 필요로 하는 WAL 세그먼트보다 앞선 세그먼트는 그 베이스 백업 복구에 더 이상 필요 없습니다. 다만 여러 백업 세트를 유지할 때는 가장 오래된 백업 기준으로만 정리합니다.

pgBackRest처럼 diff/incr 체인과 만료를 도구가 관리해 주는 제품과 비교하면 이렇습니다.

| 항목 | PostgreSQL 네이티브 증분 | pgBackRest 2.60 |
|---|---|---|
| 체인·만료 관리 | 직접 (의존 관계 미추적) | 도구가 full/diff/incr 의존 관계를 유지하며 expire |
| 저장소 | 파일 시스템 중심 | S3·GCS·Azure·SFTP·로컬, 번들·블록 증분 |
| 암호화·압축 | 백업 도구 몫 | `repo1-cipher-type`, `zstd` 등 내장 |
| 병렬 처리 | `-j`(압축·전송) | `process-max`, `repo1-block` |
| 적합한 경우 | 표준 도구만으로 증분이 필요할 때, 외부 의존 최소화 | 운영 백업 전반(보존·검증·오브젝트 스토리지) |

## 4. pgBackRest 2.60 실무 설정

### 4.1 stanza-create와 백업 종류

pgBackRest에서 stanza는 클러스터 하나의 백업 설정 단위입니다. 먼저 PostgreSQL이 pgBackRest의 아카이브 명령을 쓰도록 설정합니다.

```conf
# postgresql.conf
wal_level = replica
archive_mode = on
archive_command = 'pgbackrest --stanza=app archive-push %p'
```

```bash
# stanza 생성과 연결 점검
pgbackrest --stanza=app stanza-create
pgbackrest --stanza=app check

# 풀 / 차등(diff: 마지막 풀 이후) / 증분(incr: 마지막 아무 백업 이후)
pgbackrest --stanza=app --type=full backup
pgbackrest --stanza=app --type=diff backup
pgbackrest --stanza=app --type=incr backup

# 저장소 현황(JSON으로 내보내 대시보드·알림에 쓰기 좋다)
pgbackrest --stanza=app info --output=json
```

- **full**은 전체 백업, **diff**는 마지막 풀 백업 이후 바뀐 것, **incr**은 마지막 백업(풀·diff·incr 무관) 이후 바뀐 것입니다. incr은 체인이 길어질수록 복구 시 읽어야 할 백업이 늘어나므로 보통 주말 풀 + 평일 incr, 월 1회 diff 같은 조합을 씁니다.
- `repo1-block=y`(블록 증분)는 큰 파일의 바뀐 블록만 저장하고, `repo1-bundle=y`는 작은 파일 여러 개를 묶어 오브젝트 스토리지 요청 수를 줄입니다. 둘 다 오브젝트 스토리지에서 효과가 큽니다.
- `pgbackrest check`는 아카이브 명령이 실제로 동작하는지, 저장소에 접근할 수 있는지, WAL 아카이브에 구멍이 없는지 확인합니다. 스케줄러로 주기적으로 돌립니다.

### 4.2 pgbackrest.conf — S3 저장소·보존 정책·병렬 처리

```ini
[global]
repo1-type=s3
repo1-path=/pg-backup
repo1-s3-bucket=acme-pg-backups
repo1-s3-region=ap-northeast-2
repo1-s3-endpoint=s3.ap-northeast-2.amazonaws.com
repo1-s3-uri-style=auto
repo1-storage-verify-tls=y

# 저장 방식: 작은 파일 번들 + 큰 파일 블록 증분
repo1-bundle=y
repo1-block=y
repo1-block-size=4

# 암호화: 암호는 설정 파일에 평문으로 두지 말고
# PGBACKREST_REPO1_CIPHER_PASS 환경 변수(시크릿 매니저 주입)로 넘긴다
repo1-cipher-type=aes-256-cbc

# 보존: 풀 4개(개수 기준), diff 2개, 아카이브는 풀 기준으로 만료
repo1-retention-full=4
repo1-retention-full-type=count
repo1-retention-diff=2
repo1-retention-archive=4

# 압축·병렬·아카이빙
compress-type=zst
compress-level=3
process-max=4
start-fast=y
archive-async=y
archive-push-queue-max=8GiB
spool-path=/var/spool/pgbackrest

[global:archive-push]
process-max=2

[app]
pg1-path=/var/lib/postgresql/19/main
pg1-port=5432
pg1-user=postgres
```

- **보존**: `repo1-retention-full=4`는 풀 백업을 4개까지 남깁니다(`repo1-retention-full-type=count`, 시간 기준이면 지정한 기간). `repo1-retention-diff=2`는 diff 백업을 2개까지, `repo1-retention-archive`는 아카이브를 어느 풀 백업 기준까지 남길지 정합니다. 기본값은 풀 보존 설정을 따르며, 이보다 짧게 두면 가장 오래된 풀 백업으로의 복구가 불가능해집니다.
- **병렬 처리**: `process-max`는 백업·복구 시 파일을 병렬로 처리하는 프로세스 수입니다. `[global:archive-push]`에서 따로 낮춰 두면 백업이 바쁠 때 WAL 아카이빙이 자원 경쟁으로 밀리지 않습니다.
- **`start-fast=y`**는 백업 시작 시 빠른 체크포인트를 강제해 백업이 예약 체크포인트를 기다리지 않게 합니다. `archive-async=y`는 아카이브 푸시를 비동기로 돌려 PostgreSQL의 `archive_command` 호출을 빨리 돌려보냅니다. 이때 스풀 경로(`spool-path`) 용량을 함께 봅니다.
- **`archive-push-queue-max`**는 가장 위험하면서도 꼭 알아야 할 옵션입니다. 큐가 한도를 넘으면 pgBackRest는 PostgreSQL에 "아카이브 성공"이라고 알려 주고 WAL을 **버립니다.** 그 순간부터 아카이브 로그 스트림이 끊어져 그 이후 시점으로의 PITR이 불가능해지고 새 백업이 필요합니다. 한도를 크게 잡되 `pg_wal`이 들어갈 디스크 여유와 함께 산정하고, 이 경고가 로그에 나오면 즉시 대응합니다.
- `repo1-cipher-pass`는 예시처럼 설정 파일에 적지 말고 환경 변수나 파일 권한 제한으로 주입합니다. S3 접근은 장기 키 대신 IRSA·역할 기반 자격 증명을 쓰는 편이 안전합니다.

### 4.3 2.60 릴리스 주의점

| 버전 | 날짜 | 핵심 변경 |
|---|---|---|
| v2.60.1 | 2026-11-16 | `annotate`가 기본 저장소가 아닌 저장소의 백업을 주석 처리할 때 기본 저장소의 `backup.info`를 덮어써 암호화 키를 잃고 백업을 복구할 수 없게 되던 버그 수정. SFTP에서 블록 증분 복구 실패(파일 핸들 누수), 재연결 후 use-after-free, 메모리 과다 사용, OpenSSL TLS 최소 버전·오류 보고 수정 |
| v2.60.0 | 2026-10-18 | `checksum-page-error` 옵션 도입, GCS Workload Identity Federation(`repo-gcs-key-type=web-id`), 오브젝트 스토리지 multi-file/range prefetch(`repo-storage-prefetch` 기본 3, `repo-storage-read-over` 기본 64KiB) |
| v2.59.3 | 2026-10-04 | OpenSSL이 시스템 난수에 실패해도 무시해 약한 암호화 서브키·솔트를 만들던 버그 긴급 수정(이제 오류로 보고) |
| v2.59.2 | 2026-09-27 | PostgreSQL 19beta4/rc1/rc2 지원 |

- **`checksum-page-error`의 동작 변화가 운영에 직접 영향을 줍니다.** v2.60.0부터 `backup`은 파일마다 경고하고 마지막에 총 경고 수를 보고하며(기본은 경고), `restore`와 `expire`는 기본이 **오류**입니다. 복구 중 잘못된 페이지 체크섬이 있는 파일을 만나면 복구가 중단되고 클러스터는 미완성이라 기동할 수 없습니다. `expire`는 가장 오래된 보존 백업에 체크섬 오류가 있으면 만료를 거부하고, 그 저장소의 아카이브 만료도 함께 막힙니다.
- 이 변화는 "조용히 손상된 데이터를 복구하던" 동작을 막는 의도된 설계이지만, 손상된 페이지가 하나 끼어 있으면 보존 정책이 멈춰 스토리지가 계속 늘어납니다. 체크섬 경고가 보이면 먼저 어느 파일·블록인지 확인하고 원인(디스크·메모리·복사 과정)을 조사합니다. 경고만 받고 만료를 진행해야 하는 상황이면 `checksum-page-error=n`을 쓰고, 손상 가능성이 남아 있다면 새 풀 백업을 받아 체인을 새로 시작합니다.
- **v2.59.3 이전 버전을 암호화 저장소와 함께 쓰고 있다면 즉시 올려야 합니다.** 시스템 난수 획득에 실패했을 때 그 오류를 무시하고 메모리의 비무작위 값으로 서브키와 솔트를 만들 수 있었던 버그입니다.
- v2.60.1은 암호화된 저장소를 쓰는 환경에서 `annotate` 한 번으로 기본 저장소의 복구 키를 잃을 수 있는 버그를 고쳤으므로, 가능하면 2.60.1 이상을 쓰는 것이 좋습니다.

### 4.4 PITR 복구 절차

```bash
# 1) 빈 대상 디렉터리에 지정 시각으로 복구한다
pgbackrest --stanza=app restore \
  --type=time --target="2026-12-20 12:55:00+09" \
  --target-action=promote \
  --destination=/restore/pgdata \
  --delta

# 2) 대상 디렉터리의 소유·권한을 확인하고 기동한다
pg_ctl -D /restore/pgdata -l /restore/postgres.log start

# 3) 복구 결과 확인
psql -h /restore -c "SELECT pg_is_in_recovery(), pg_last_xact_replay_timestamp();"
```

- `--type`은 `default`(아카이브 끝까지), `immediate`, `time`, `lsn`, `xid`, `name`, `standby` 중 고릅니다. `--target`에 시각을 쓸 때는 타임존 오프셋을 붙입니다. `--target-action`은 `pause`(기본), `promote`, `shutdown`이고 `--target-exclusive`로 타깃 직전에서 멈출 수 있습니다.
- `--set`으로 특정 백업 세트를 고르지 않으면 타깃에 맞는 가장 적합한 백업 세트(풀 + 종속 diff·incr)를 도구가 고릅니다. `--delta`는 대상에 이미 있는 파일과 다른 파일만 복원합니다.
- `--type=immediate`나 특정 시각은 백업 세트가 확인되면 빠르게, `--type=name`·`xid`는 아카이브 전체를 스캔할 수 있어 느려질 수 있습니다. 훈련에서 이 차이를 실측해 둡니다.

```mermaid
flowchart TD
  A["복구 요청 (시각·LSN·이름)"] --> B["pgbackrest restore --type=time"]
  B --> C["타깃에 맞는 풀 백업 + diff·incr 체인 복원"]
  C --> D["restore_command로 WAL 아카이브 재생"]
  D --> E{"복구 타깃에 도달했는가?"}
  E -->|"아니오 — 세그먼트 누락"| F["누락 세그먼트·타임라인 확인 후 중단"]
  E -->|"예"| G{"target-action"}
  G -->|"pause"| H["검증 쿼리 후 pg_wal_replay_resume()"]
  G -->|"promote"| I["새 타임라인으로 승격·서비스 투입"]
  G -->|"shutdown"| J["정확한 시점에서 종료, recovery.signal 확인"]
  H --> I
```

## 5. Kubernetes 환경: CloudNativePG 1.31 + Barman Cloud Plugin 0.16

### 5.1 인트리에서 플러그인으로

CloudNativePG는 1.26부터 인트리 Barman Cloud 백업(`spec.backup.barmanObjectStore`)을 단계적으로 폐기해 왔고, **1.31이 그것을 지원하는 마지막 마이너 릴리스**입니다. 1.32.0부터 네이티브 지원이 제거되므로 이 글을 쓰는 시점(1.31.0, 2026-12-10)에 1.32로 올릴 계획이 있다면 먼저 플러그인으로 옮겨야 합니다.

| 항목 | 인트리 `spec.backup.barmanObjectStore` | Barman Cloud Plugin |
|---|---|---|
| 상태 | 1.26부터 deprecated, 1.31이 마지막 지원, 1.32.0에서 제거 | 권장. CNPG 1.30+ 및 cert-manager·mTLS 인증서 필요, operator와 같은 네임스페이스에 설치 |
| 설정 위치 | `Cluster.spec.backup` | `ObjectStore` CR(`barmancloud.cnpg.io/v1`) + `Cluster.spec.plugins` |
| 보존 정책 | `Cluster.spec.backup.retentionPolicy` | `ObjectStore.spec.retentionPolicy` |
| 백업 실행 | `Backup`·`ScheduledBackup`의 `method: barmanObjectStore` | `method: plugin` + `pluginConfiguration.name: barman-cloud.cloudnative-pg.io` |
| 외부 클러스터 | `externalClusters[].barmanObjectStore` | `externalClusters[].plugin` |
| 메트릭 | `cnpg_collector_last_failed_backup_timestamp` 등 | `barman_cloud_cloudnative_pg_io_last_failed_backup_timestamp` 등으로 이름 변경 |
| 기존 백업 호환 | — | 인트리 백업과 호환되어 무손실로 전환 가능 |

- 전환 순서는 이렇습니다. ① 플러그인 설치 → ② 기존 `barmanObjectStore` 내용을 그대로 옮긴 `ObjectStore` 생성(보존 정책은 `Cluster`에서 `ObjectStore.spec.retentionPolicy`로 이동) → ③ `Cluster`에서 `spec.backup`을 제거하고 `plugins`에 `barman-cloud.cloudnative-pg.io`(`isWALArchiver: true`)를 추가하는 **한 번의 원자적 변경**(이때 롤링 업데이트 발생) → ④ `ScheduledBackup`을 `method: plugin`으로 변경 → ⑤ `externalClusters`의 `barmanObjectStore`를 `plugin`으로 변경 → ⑥ 메트릭 이름 교체.
- `ObjectStore`의 `serverName`은 인트리 API 호환을 위해 남아 있는 필드라 **비워 두어야 합니다.** 서버 이름이 필요하면 `Cluster`의 플러그인 파라미터(`parameters.serverName`)로 넘깁니다.
- **CNPG 1.31.0**은 PostgreSQL 19를 지원하고, 새 클러스터의 기본 이미지가 `19.0-system-trixie`입니다. Kubernetes 1.37 지원, CNCF Incubating 승격 이후 첫 마이너 릴리스이며, `GHSA-725c-v6f3-3fwv`(initdb import의 `monolith` 방식에서 `roles`가 비어 있지 않으면 원본 역할의 비밀번호 검증자를 로그에 남기던 문제)를 수정했습니다. 1.29.x·1.30.3에도 백포트됐습니다.
- 업그레이드 시 한 번의 롤링 업데이트가 일어나고, 인스턴스 파드의 `automountServiceAccountToken`이 꺼지며, 부트스트랩이 Job에서 init 컨테이너로 바뀝니다. 온라인 볼륨 스냅샷 백업이 별도 WAL 볼륨을 더 이상 포함하지 않으므로 스냅샷 복구에도 WAL 아카이브가 필요합니다. 새 클러스터 인증서는 ECDSA P-384이고, operator가 만든 데이터베이스에서 `PUBLIC`의 `CONNECT`가 회수됩니다.
- **Barman Cloud Plugin v0.16.0** (2026-11-09)은 인스턴스 파드 옆에 사이드카로 붙어 WAL 아카이빙·베이스 백업·복구를 수행합니다. 기반 `barman-cloud`의 v0.7.0에서 베이스 백업 `zstd` 압축·`s3AddressingStyle`·SSE-C(고객 제공 키)가, v0.13.0에서 `lz4` 압축이 들어왔습니다. CNPG 문서가 말하듯 **오브젝트 스토리지 백업은 증분·차등 복사를 지원하지 않습니다.** 증분을 원하면 물리 백업을 직접 운용하거나 볼륨 스냅샷(스토리지 클래스 지원 여부에 따름)을 함께 봅니다. WAL 아카이브를 구성하면 CNPG가 기본으로 RPO 5분 이내를 보장한다고 안내합니다.

### 5.2 ObjectStore

```yaml
apiVersion: barmancloud.cnpg.io/v1
kind: ObjectStore
metadata:
  name: pg-prod-s3
  namespace: db
spec:
  configuration:
    destinationPath: s3://acme-pg-backups/prod
    endpointURL: https://s3.ap-northeast-2.amazonaws.com
    s3Credentials:
      accessKeyId:
        name: pg-prod-s3-creds
        key: ACCESS_KEY_ID
      secretAccessKey:
        name: pg-prod-s3-creds
        key: SECRET_ACCESS_KEY
    wal:
      compression: zstd
      maxParallel: 8
    data:
      compression: zstd
  retentionPolicy: "30d"
  instanceSidecarConfiguration:
    retentionPolicyIntervalSeconds: 1800
```

- `.spec.configuration`은 인트리 `barmanObjectStore`와 같은 형식입니다. `wal.maxParallel`은 복구 때 WAL을 병렬로 내려받아 복구 시간을 줄입니다.
- `spec.retentionPolicy: "30d"`는 인트리에서 `Cluster`에 두던 것을 옮긴 자리입니다. 백업 보존과 WAL 보존을 함께 관리하므로, PITR 가능 기간이 이 값보다 길어야 하면 값을 늘립니다.
- 운영에서는 정적 액세스 키 시크릿 대신 인스턴스의 서비스 어카운트와 IRSA·Workload Identity로 자격 증명을 주입하는 편이 안전합니다.
- `instanceSidecarConfiguration`은 그 오브젝트 스토어를 쓰는 모든 인스턴스의 사이드카에 적용되며, 바꾸면 다음 조정 때 클러스터 롤아웃이 일어날 수 있습니다.

### 5.3 Cluster와 ScheduledBackup

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: pg-prod
  namespace: db
spec:
  instances: 3
  imageName: ghcr.io/cloudnative-pg/postgresql:19.0-system-trixie
  storage:
    size: 100Gi
  walStorage:
    size: 10Gi
  plugins:
    - name: barman-cloud.cloudnative-pg.io
      isWALArchiver: true
      parameters:
        barmanObjectName: pg-prod-s3
```

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: ScheduledBackup
metadata:
  name: pg-prod-nightly
  namespace: db
spec:
  # 6필드 cron(맨 앞이 초). operator 파드 시간대(보통 UTC)로 해석되므로
  # UTC 17:30 = KST 02:30으로 적는다
  schedule: "0 30 17 * * *"
  backupOwnerReference: self
  cluster:
    name: pg-prod
  method: plugin
  pluginConfiguration:
    name: barman-cloud.cloudnative-pg.io
```

- `spec.plugins`의 `isWALArchiver: true`가 WAL 아카이빙을 켜고, `parameters.barmanObjectName`이 아카이브 대상 `ObjectStore`를 가리킵니다. 이 한 곳만 설정하면 베이스 백업도 같은 저장소를 씁니다.
- `ScheduledBackup.schedule`은 **초를 포함한 6필드 cron**(Go `cron` 패키지 형식)이라 Kubernetes CronJob의 5필드와 다릅니다. `spec.cluster`는 생성 후 변경할 수 없고, `backupOwnerReference: self`면 `ScheduledBackup`이 `Backup` 객체의 소유자가 되어 정리하기 쉽습니다. `suspend: true`로 예약만 멈출 수 있고, `immediate: true`면 생성 즉시 한 번 뜹니다.
- CNPG 문서는 "WAL 아카이브를 구성하면 지역을 넘어서도 기본으로 RPO 5분 이내를 제공한다"고 안내합니다. 여기서 5분은 아카이브 파이프라인이 정상일 때의 값이고, 실제 RPO는 `archive_timeout`(CNPG 기본값)과 오브젝트 스토리지 지연에 따라 달라집니다. 아카이브 지연·실패는 메트릭으로 감시합니다.
- CNPG가 만든 리소스를 GitOps로 관리한다면 [Terraform·OpenTofu IaC 실무 설계](/posts/terraform-opentofu-iac-production-design/)의 시크릿·상태 분리 원칙을 함께 적용합니다. 복구한 클러스터가 정상 기동하는지 보는 상태 확인은 [쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/)의 Probe 설계와 이어집니다.

### 5.4 PITR 복구 — bootstrap.recovery

CNPG에서 복구는 기존 클러스터를 제자리에서 되돌리는 것이 아니라 **베이스 백업에서 새 클러스터를 부트스트랩**하는 방식입니다.

```yaml
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: pg-prod-restore
  namespace: db
spec:
  instances: 3
  storage:
    size: 100Gi
  bootstrap:
    recovery:
      source: pg-prod-origin
      recoveryTarget:
        targetTime: "2026-12-20T03:55:00Z"   # 12:55 KST
        exclusive: false
  externalClusters:
    - name: pg-prod-origin
      plugin:
        name: barman-cloud.cloudnative-pg.io
        parameters:
          barmanObjectName: pg-prod-s3
          serverName: pg-prod
  plugins:
    - name: barman-cloud.cloudnative-pg.io
      isWALArchiver: true
      parameters:
        barmanObjectName: pg-prod-s3
```

- `bootstrap.recovery.source`가 `externalClusters`의 항목 이름과 이어지고, 그 항목의 `plugin.parameters.serverName`이 원본 클러스터의 백업 접두사를 가리킵니다.
- `recoveryTarget`에는 `targetTime`·`targetXID`·`targetName`·`targetLSN`·`targetImmediate` 중 하나만 씁니다. `targetTime`은 RFC 3339 형식이고, 시간대가 없는 타임스탬프는 UTC로 해석되므로 `Z`나 `+09:00`을 명시합니다. `exclusive: true`면 타깃 직전에서 멈춥니다. `targetTLI`로 타임라인을 고정할 수 있습니다.
- `targetTime`·`targetLSN`을 주면 operator가 타깃보다 먼저 완료된 가장 가까운 베이스를 자동으로 고릅니다. `targetName`·`targetXID`·`targetImmediate`는 자동 선택이 되지 않으므로 `backupID`(Barman 백업 ID, 예: `20261219T173000`)를 함께 지정해야 합니다.
- `recoveryTarget`을 생략하면 기본 타임라인(`latest`)의 최신 WAL까지 복구합니다. 복구가 끝나 승격되기 전까지는 카탈로그 변경·역할 재정의가 허용되지 않으며, 복구가 완료된 다음에야 `.spec.database`·`owner`·`secret` 설정이 적용됩니다.
- 복구용 클러스터에서 다시 WAL 아카이빙을 켜려면 `spec.plugins`를 함께 두고, 읽기 전용 원본 저장소와 쓰기용 저장소를 나눌 수도 있습니다. 복구 결과는 `kubectl cnpg status`·`kubectl get backups`로 확인합니다.

## 6. 복구 훈련(Restore Drill)과 장애 진단 체크리스트

### 6.1 복구 가능성을 검증하는 자동화 루틴

백업을 검증하는 방법은 하나뿐입니다. 실제로 복구해서 서비스로 열어 보는 것입니다. 훈련은 다음 순서를 고정해 스케줄로 돌립니다.

1. **격리 복원** — 운영과 네트워크·자격 증명이 분리된 네임스페이스나 호스트에 최신 백업 체인(풀 + 종속 diff·incr)을 복원합니다. 운영 DB에 연결할 수 있는 권한은 주지 않습니다.
2. **무결성 검증** — `pg_verifybackup`(네이티브) 또는 pgBackRest 복구 로그와 `pgbackrest info`로 체인·체크섬을 확인합니다. 기동 후 `pg_is_in_recovery()`, `pg_last_xact_replay_timestamp()`, 타임라인을 확인하고, 행 수·최신 주문 시각·시퀀스 값 같은 애플리케이션 불변식을 쿼리로 검사합니다. 인덱스 무결성이 걸리면 `amcheck`의 `bt_index_check()`를 쓰고, 관련 원리는 [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/)를 참고합니다.
3. **RTO·RPO 실측** — 복원 시작부터 쿼리를 받을 때까지의 시간(RTO)과, 마지막으로 재생된 WAL 시각·LSN과 장애 가정 시각의 차이(RPO)를 기록합니다. 목표 RTO를 넘으면 원인을 백업 크기·네트워크·WAL 재생량·`process-max`에서 찾습니다.
4. **재백업 왕복 확인** — 복구한 클러스터에서 백업을 한 번 더 떠서 같은 절차로 다시 복구됩니다. 복구 후 백업이 깨지는 사례를 잡아냅니다.
5. **기록·정리** — 사용한 체인, 소요 시간, RPO·RTO, 실패 지점을 문서화하고 격리 자원을 정리합니다. 월 1회 이상 풀 복원, 주 1회 이상 증분 체인 복원을 기본 주기로 둡니다.

### 6.2 자주 겪는 실패 5가지

| 증상 | 원인 | 확인 | 대응 |
|---|---|---|---|
| 아카이브 지연 | `archive_command` 실패·느림, 스풀·디스크 부족, `archive-push-queue-max` 초과 | `pg_stat_archiver.failed_count`·`last_failed_wal`, `pg_wal` 크기, pgBackRest `archive-push` 로그 | 실패 원인(권한·네트워크·용량) 해결. 큐 초과로 WAL이 버려졌다면 그 이후 PITR은 불가하므로 새 풀 백업 |
| WAL 체인 단절 | `/bin/true` 우회, 기존 아카이브 덮어쓰기, 수동 삭제, 짧은 보존 정책이 필요한 WAL 만료 | 복구 로그의 `could not find file`, `pgbackrest info`의 WAL 범위, 누락 세그먼트 이름 | 아카이브는 덮어쓰지 않게(`test ! -f`), 보존 기간을 백업 체인과 지연 여유보다 길게, `pgbackrest check` 정기 실행 |
| 타임라인 불일치 | 승격으로 타임라인 분기, 아카이브에 여러 타임라인, `recovery_target_timeline=latest`가 의도와 다른 타임라인 선택 | `.history` 파일, WAL 파일명 앞 8자리(타임라인 ID), `pg_controldata`의 최신 체크포인트 타임라인 | 복구 시 `current` 또는 `0x..` 타임라인 명시. CNPG는 `recoveryTarget.targetTLI` |
| 증분 베이스 삭제 | 네이티브 증분에서 앞선 풀·증분을 먼저 만료, 종속 관계 무시한 수동 삭제, `pg_combinebackup` 체인 누락 | 백업 체인·매니페스트 목록, 복구 로그의 missing required backup | 체인 의존성 표 관리. pgBackRest는 의존성을 지키며 expire하므로 수동 삭제 금지. 네이티브는 풀 삭제 전 종속 증분부터 정리 |
| 체크섬 오류 | 디스크·전송 손상, `pg_checksums` 상태 변경 후 섞인 체인, pgBackRest 2.60.0 이후 restore·expire 기본 오류 | 백업·복구 로그의 체크섬 경고, `pg_verifybackup` | 손상 원인 조사 후 새 풀 백업. `checksum-page-error=n`은 경고만 받는 임시 조치이고, 만료 거부는 오래된 백업의 오류를 해소할 때까지 계속된다 |

### 6.3 진단 흐름

```mermaid
flowchart TD
  A["백업·복구 이상"] --> B{"복구가 실패했는가?"}
  B -->|"예"| C{"오류에 could not find file·missing WAL이 있는가?"}
  C -->|"예"| D["WAL 아카이브 누락·체인 단절 확인"]
  C -->|"아니오"| E{"타임라인 오류인가?"}
  E -->|"예"| F["히스토리 파일·타임라인 ID 확인 후 명시"]
  E -->|"아니오"| G{"체크섬 오류인가?"}
  G -->|"예"| H["손상 블록 조사 후 새 풀 백업"]
  G -->|"아니오"| I["pg_combinebackup 체인·증분 베이스 존재 확인"]
  B -->|"아니오 — 아카이브만 지연"| J{"pg_stat_archiver 실패·지연인가?"}
  J -->|"예"| K["아카이브 명령·자격 증명·용량·스풀 확인"]
  J -->|"아니오"| L["pg_wal 크기와 archive-push-queue-max 확인"]
```

### 6.4 운영 체크리스트

**백업 설정**

- `wal_level = replica` 이상, `archive_mode = on`(스탠바이 백업·재아카이브면 `always`), `archive_command`는 성공 시에만 0을 반환하고 기존 파일을 덮어쓰지 않는가
- `archive_timeout`을 60초 내외로 두고, 강제 스위치가 만드는 용량(60초면 하루 약 22.5GiB)을 포함해 보존 기간과 스토리지 비용을 산정했는가
- 보존 정책(풀 개수·기간)이 백업 체인과 WAL 아카이브를 모두 덮는가(가장 오래된 풀 백업 시작 시점까지 WAL이 남는가)
- 네이티브 증분을 쓴다면 `summarize_wal = on`(재시작 필요)이고 `wal_summary_keep_time`이 증분 간격보다 충분히 큰가, 체인 의존성 표를 관리하는가
- pgBackRest 2.60.1 이상인가, 암호화 저장소라면 2.59.3 이상인가, `archive-push-queue-max`와 `pg_wal` 디스크 여유를 함께 산정했는가
- CNPG 1.31에서 Barman Cloud Plugin으로 전환을 마쳤는가(1.32에서 인트리 제거), `ObjectStore.serverName`을 비웠는가, `retentionPolicy`를 `ObjectStore`로 옮겼는가

**모니터링·알림**

- `pg_stat_archiver.failed_count` 증가, `last_archived_time` 지연, `pg_wal` 크기 증가에 알림이 있는가
- pgBackRest `info` 기준 최신 풀·diff·incr의 나이와 백업 실패 알림이 있는가
- CNPG에서 `barman_cloud_cloudnative_pg_io_last_failed_backup_timestamp`·`..._last_available_backup_timestamp`·`..._first_recoverability_point`를 대시보드에 올렸는가
- 체크섬 경고와 만료 거부를 놓치지 않는가

**복구 훈련**

- 월 1회 이상 풀 + 최신 증분 체인으로 격리 환경 복구를 실제로 수행했는가
- RTO·RPO를 실측하고 목표 미달 시 원인을 기록했는가
- 복구 후 행 수·최신 시각·시퀀스·인덱스 등 정합성을 확인했는가
- 훈련 결과와 런북을 최신 상태로 유지했는가

백업은 "돌고 있다"는 상태가 아니라 "되돌릴 수 있다"는 사실로만 증명됩니다. `pg_stat_archiver`와 백업 저장소의 상태, 그리고 정기 복구 훈련의 기록을 같은 대시보드에 두고, 이 세 가지가 함께 초록불일 때만 백업이 살아 있다고 보는 편이 안전합니다. 이 지표들을 한곳에서 보는 방법은 [구조화 로그와 메트릭 실무 설계](/posts/structured-logging-and-metrics-design/)에서 이어서 볼 수 있습니다.
