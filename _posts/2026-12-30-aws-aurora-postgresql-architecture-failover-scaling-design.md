---
layout: post
title: "AWS Aurora PostgreSQL 실무 설계 — 6복제 스토리지, Serverless 0 ACU, 페일오버, Blue/Green, Limitless·DSQL까지"
summary: "Aurora PostgreSQL의 6복제 분리 스토리지와 쿼럼, Serverless 0 ACU 자동 일시정지, 페일오버·RDS Proxy·JDBC Wrapper, Blue/Green, Limitless·DSQL을 2026년 12월 공식 문서로 정리합니다."
image: /img/og/aws-aurora-postgresql-architecture-failover-scaling-design.png
image_alt: "AWS Aurora PostgreSQL 실무 설계 — 6복제 스토리지, Serverless 0 ACU, 페일오버, Blue/Green, Limitless·DSQL까지"
category: 개발
lang: ko
ref: aws-aurora-postgresql-architecture-failover-scaling-design
---

<dl class="facts">
  <div><dt>스토리지 복제</dt><dd>6<small>복제</small></dd></div>
  <div><dt>auto-pause 하한</dt><dd>0<small>ACU</small></dd></div>
  <div><dt>페일오버(보통)</dt><dd>30<small>초</small></dd></div>
  <div><dt>읽기 복제본 상한</dt><dd>15<small>개</small></dd></div>
</dl>

Aurora PostgreSQL은 "관리형 PostgreSQL"이라기보다 **스토리지와 컴퓨트를 분리해 다시 만든 데이터베이스**입니다. Writer는 데이터 페이지를 공유 디스크에 쓰지 않고 리두 로그만 스토리지 계층으로 보내고, 스토리지 노드가 10 GiB 세그먼트를 3개 AZ에 6복제로 유지하면서 쿼럼(쓰기 4/6, 읽기 3/6)으로 일관성을 지킵니다. Reader는 최대 15개까지 같은 볼륨을 공유하기 때문에 복제본을 추가해도 테이블을 복사하지 않고, Writer가 죽으면 그중 하나가 30초 안팎에 승격됩니다. 이 구조를 이해하지 못하면 비용(Standard vs I/O-Optimized), Serverless의 0 ACU 일시정지, 페일오버 때의 DNS·커넥션 풀 문제가 모두 따로따로 외워야 할 설정처럼 보입니다.

2026년 한 해 동안 바뀐 것도 적지 않습니다. **2026년 4월**에 Aurora Serverless v2가 **Aurora serverless**로 이름을 바꿨고, 새 플랫폼 버전과 엔진 버전에서는 용량 범위가 **0~384 ACU**로 넓어졌습니다(구 버전은 0~256 ACU). Aurora PostgreSQL 메이저 18은 2026년 6월(18.3)에 들어왔고 12월 23일 18.7이 나왔습니다. **Aurora DSQL**은 2025년 5월 GA 이후 2026년에 PL/pgSQL(11월), 트리거(12월 17일), 트랜잭션당 1,000개 스키마, PITR(최대 35일), 3리전 피어 클러스터(12월 17일)까지 빠르게 기능을 채웠습니다 — "트리거·확장 미지원"이라는 옛 설명은 더 이상 맞지 않습니다.

이 글은 2026년 12월 30일 기준 AWS 공식 문서(`docs.aws.amazon.com/AmazonRDS/latest/AuroraUserGuide/`, `docs.aws.amazon.com/aurora-dsql/`, Aurora 요금 페이지, AWS 가격 파일)를 기준으로 스토리지 구조부터 비용, Serverless, 페일오버, Blue/Green, 쓰기 확장(Limitless·DSQL)까지 실무 순서대로 정리합니다. 달러 가격은 특별한 언급이 없으면 미국 동부(버지니아 북부, us-east-1) 기준입니다.

1. 분리형 스토리지 — 10 GiB 세그먼트, 6복제, 4/6·3/6 쿼럼, 자가 치유
2. 비용 구조 — Aurora Standard vs I/O-Optimized, 손익분기와 전환 규칙
3. Aurora serverless — 0 ACU auto-pause, 0~384 ACU, 일시정지를 막는 조건
4. 고가용성과 페일오버 — 우선순위 tier, CNAME·DNS, RDS Proxy, Advanced JDBC Wrapper
5. Blue/Green Deployments — 논리 복제 스테이징, 스위치오버, PostgreSQL 제약
6. 쓰기 확장 — Global Database·Limitless·DSQL, 트러블슈팅, 체크리스트 12항목

## 1. 분리형 스토리지 — 10 GiB 세그먼트, 6복제, 4/6·3/6 쿼럼, 자가 치유

### 1.1 로그 기반 스토리지와 쿼럼

Aurora의 **클러스터 볼륨(cluster volume)** 은 SSD 위의 하나의 가상 볼륨이지만, 실제 데이터는 리전 안 **3개 AZ에 걸쳐 6개의 스토리지 노드**에 복제됩니다. 문서는 "Writer에 데이터가 쓰이면 Aurora가 6개 스토리지 노드로 동기 복제한다"고 적습니다. 중요한 점은 이 복제가 **DB 인스턴스 수와 무관**하다는 것입니다 — Writer·Reader가 몇 대든 데이터는 항상 6복제이고, Reader를 추가해도 데이터를 새로 복사하지 않습니다.

Aurora 스토리지는 **로그 구조(log-structured)** 입니다. 일반 PostgreSQL은 페이지를 디스크에 쓰고 WAL을 따로 남기지만, Aurora의 DB 인스턴스는 **리두 로그 레코드만** 스토리지 계층에 보내고, 스토리지 노드가 로그에서 데이터 페이지를 만들어 냅니다. 그래서 Writer 쪽에는 페이지 I/O도, 체크포인트 I/O도 없습니다. 문서 표현으로는 "I/O 정지(freeze)를 없애고 백업 중 지연 급등을 최소화한다"입니다.

볼륨은 **10 GiB 세그먼트**로 나뉘고, 세그먼트마다 6복제를 하나의 보호 그룹(protection group)으로 묶습니다. AWS 데이터베이스 블로그(2017)의 설명을 보면 6개 복제 중 3개는 데이터 페이지와 로그를 함께 가진 full 세그먼트, 3개는 로그만 가진 tail 세그먼트입니다(AZ마다 full 1개·tail 1개). 세그먼트 하나가 **10 Gbps 링크에서 10초**면 복구된다는 계산 덕분에, 장애가 나도 수리 시간(MTTR)이 짧아 이중 장애 확률이 크게 낮아집니다.

일관성은 쿼럼으로 지킵니다. 6개 복제에 모두 쓰기를 보내고 **4개만 응답하면 커밋**하고(쓰기 쿼럼 4/6), 읽기는 **3개 중 하나**(3/6)만 있으면 성립합니다. 결과는 다음과 같습니다.

| 요소 | 값 | 보장 · 의미 |
|---|---|---|
| 세그먼트 | 10 GiB | 독립적인 보호 그룹 단위. 장애·복구도 세그먼트 단위 |
| 복제 | 6개 · 3 AZ(AZ당 2개) | AZ 하나가 통째로 나가도 쓰기 지속(AZ+1 내구성) |
| 쓰기 쿼럼 | 4/6 | 복제 2개 손실까지 쓰기 가용성 유지 |
| 읽기 쿼럼 | 3/6 | 복제 3개 손실까지 읽기 유지. 쿼럼 재구성에 사용 |
| 자가 치유 | 자동 스캔·복구 | 블록·디스크 오류를 계속 검사해 다른 복제로 재구성 |
| 볼륨 상한 | 256 TiB(버전별) | PG 17.5+·16.9+·15.13+는 256 TiB, 그 이전은 128 TiB |

Readers도 이 볼륨을 공유하므로, Reader의 복제 지연은 별도 디스크에 데이터를 재생하는 지연이 아니라 **Reader의 페이지 캐시가 Writer보다 얼마나 뒤처졌는지**를 뜻합니다. CloudWatch `ReplicaLag`(Aurora PostgreSQL)와 `AuroraReplicaLag` 지표가 이를 보여 주고, SQL로는 `aurora_replica_status()` 함수로 확인합니다.

```sql
SELECT server_id,
       CASE WHEN session_id = 'MASTER_SESSION_ID' THEN 'writer' ELSE 'reader' END AS role,
       replica_lag_in_msec AS lag_ms,
       cur_replay_latency_in_usec
FROM aurora_replica_status()
ORDER BY replica_lag_in_msec NULLS FIRST;
```

### 1.2 볼륨 크기와 읽기 복제본

볼륨 상한은 엔진 버전에 따라 다릅니다. **Aurora PostgreSQL 17.5·16.9·15.13 이상**은 최대 **256 TiB**이고, 그 이전 버전은 128 TiB입니다(2025년 6월 30일에 128 TiB에서 두 배로 늘었습니다). PostgreSQL 테이블 하나의 최대 크기는 32 TiB이므로, 큰 테이블은 파티셔닝과 함께 봐야 합니다. 볼륨은 데이터가 늘면 자동으로 커지고, `DROP TABLE`·`TRUNCATE`로 데이터를 지우면 할당 공간도 함께 줄어듭니다(예전 버전은 한 번 커진 공간이 줄지 않았습니다). 남은 공간은 `AuroraVolumeBytesLeftTotal`, 사용량은 `VolumeBytesUsed`로 봅니다.

읽기는 **최대 15개의 Aurora Replica(Reader)** 로 확장합니다. Reader는 같은 볼륨을 읽으므로 추가할 때 테이블 복사가 없어 수 분 안에 붙고, 장애 시 승격 대상이기도 합니다. 애플리케이션은 **Cluster endpoint**(항상 현재 Writer)와 **Reader endpoint**(Reader 로드밸런싱)로만 붙고, 개별 인스턴스 엔드포인트는 진단용으로만 씁니다. 인스턴스 크기가 다른 Reader를 섞는다면 **Custom endpoint**로 서브셋을 묶을 수 있습니다.

### 1.3 구조 한눈에 보기

```mermaid
flowchart TB
  C["애플리케이션"] --> E["Cluster Endpoint<br/>현재 Writer CNAME"]
  E --> W["Writer 인스턴스"]
  W -->|"리두 로그만 전송"| Q["6개 스토리지 노드<br/>3 AZ × 2복제"]
  Q -->|"쓰기 4/6 · 읽기 3/6 쿼럼"| P["10 GiB 세그먼트 자가 치유<br/>로그에서 페이지 재생성"]
  E -.->|"페일오버 시 CNAME 전환"| R["Reader 최대 15개<br/>우선순위 tier로 승격"]
  R --> Q
```

### 1.4 RDS Multi-AZ·직접 구축(Patroni)과 비교

| 항목 | Aurora PostgreSQL | RDS for PostgreSQL · 직접 구축 |
|---|---|---|
| 스토리지 복제 | 3 AZ 6복제, 쿼럼. 인스턴스 수와 무관 | Multi-AZ: 동기 대기 1대(또는 읽기 가능 대기 2대). 직접 구축: 스트리밍 복제 + Patroni |
| 페일오버 | Reader 승격. 보통 30초 안팎, 60초 미만 | Multi-AZ 보통 60~120초(읽기 가능 대기 2대는 35초 이내). 직접 구축은 DCS·리더 선출 설계 |
| 읽기 확장 | 최대 15개, 같은 볼륨 공유 | 리드 리플리카 최대 15개(별도 스토리지·복제 지연). 직접 구축은 스탠바이 활용 제한 |
| 용량 | 최대 256 TiB(버전별) | RDS는 EBS 기반, 직접 구축은 디스크 직접 |
| 운영 부담 | AWS 관리(패치·백업·복구) | 직접 구축은 백업·페일오버·스위치오버 운영 부담 |

직접 구축한 고가용성(Patroni 5.0·etcd·PgBouncer·HAProxy)의 설계는 [PostgreSQL 고가용성과 자동 장애 조치 설계](/posts/postgresql-ha-patroni-replication-failover-design/)에서 다뤘습니다. Aurora로 넘어오면 스트리밍 복제·쿼럼 멤버십·승격 스크립트를 AWS가 대신하지만, 반대로 **DNS 전환·커넥션 풀·재시도**는 여전히 애플리케이션 몫입니다(4장).

## 2. 비용 구조 — Aurora Standard vs I/O-Optimized, 손익분기와 전환 규칙

### 2.1 두 가지 클러스터 스토리지 구성

Aurora는 클러스터 단위로 **Aurora Standard**와 **Aurora I/O-Optimized** 중 하나를 고릅니다. 둘의 차이는 I/O 요금을 따로 내느냐, 인스턴스·스토리지 단가가 조금 더 비싼 대신 I/O가 무료냐입니다.

| 항목 | Aurora Standard | Aurora I/O-Optimized |
|---|---|---|
| 스토리지(us-east-1) | $0.10 / GB-월 | $0.225 / GB-월 |
| I/O 요청 | $0.20 / 100만 건 | 무료 |
| 프로비저닝 인스턴스 | 기본 단가 | 약 30% 높음 (db.r7g.xlarge $0.553 → $0.719/시간) |
| Aurora serverless | $0.12 / ACU-시간 | $0.16 / ACU-시간 |
| 적합한 부하 | I/O 비중이 작은 워크로드 | I/O 비용이 전체 Aurora 비용의 **25% 이상**. 최대 40% 절감 |
| 전환 규칙 | I/O-Optimized로 **30일에 1회** 전환 가능 | Standard로는 **언제든** 전환 가능 |
| 전환 시 | NVMe 기반 인스턴스(Optimized Reads 등)는 재시작 필요. Serverless·non-NVMe는 무중단 | 같음 |

문서의 판단 기준은 간단합니다 — **I/O 지출이 전체 Aurora 지출의 25%를 넘으면 I/O-Optimized가 유리**하고, 그 미만이면 Standard가 유리합니다. 전환은 클러스터 전체에 적용되며, 30일 제한 때문에 대략적인 계산을 먼저 하고 켜야 합니다. AWS는 "I/O-Optimized로 전환한 지 한 달이 지나지 않으면 `StorageTypeNotAvailableFault`"를 돌려주고, 다음 전환 가능 시각은 `IOOptimizedNextAllowedModificationTime`으로 확인합니다.

### 2.2 us-east-1 단가(2026년 12월)

| 클래스 · 용량 | Aurora Standard | Aurora I/O-Optimized |
|---|---|---|
| db.t4g.medium | $0.073 / 시간 | $0.095 / 시간 |
| db.r7g.large | $0.276 / 시간 | $0.359 / 시간 |
| db.r7g.xlarge | $0.553 / 시간 | $0.719 / 시간 |
| db.r7g.2xlarge | $1.106 / 시간 | $1.437 / 시간 |
| Aurora serverless 1 ACU | $0.12 / 시간 | $0.16 / 시간 |

스토리지는 단일 논리 사본에 대해서만 과금하고(문서: "세 AZ에 분산된 6복제지만 한 사본 값만 낸다") Storage·I/O는 앞 표의 단가를 따릅니다. 자동 백업은 최신 볼륨 크기(`VolumeBytesUsed`)만큼 무료이고, 보존 기간(1~35일) 안의 스냅샷도 무료입니다. 그 밖의 수동 스냅샷과 보존 기간을 넘긴 백업은 GB-월로 과금됩니다.

### 2.3 손익분기 계산과 CLI 전환

예를 들어 Writer·Reader 각 1대(`db.r7g.xlarge` 2대), 1,000 GB 볼륨이라고 합시다. I/O-Optimized로 바꾸면 먼저 이만큼이 매달 더 나갑니다.

- 인스턴스 차이: 2대 × ($0.719 − $0.553) = $0.332/시간 × 730시간 ≈ **$242**
- 스토리지 차이: 1,000 GB × ($0.225 − $0.10) = **$125**
- 합계 증가: 약 **$367/월** → Standard의 I/O 단가 $0.20/100만 건으로 나누면 약 **18.4억 I/O/월**이 손익분기입니다.

즉 I/O 요청이 한 달에 10억 건을 넘는다면 I/O-Optimized를 진지하게 계산해 볼 값어치가 있고, 1억 건 수준이면 Standard가 훨씬 쌉니다. 실제 결정은 Cost Explorer의 RDS 비용 내역에서 "I/O 요청" 줄의 비중을 보고, 전환 전후 예상액을 계산한 뒤 30일 제한을 감안해 한 번에 결정합니다.

```bash
# Aurora Standard → I/O-Optimized (30일에 1회)
aws rds modify-db-cluster \
  --db-cluster-identifier prod-orders \
  --storage-type aurora-iopt1 \
  --apply-immediately

# I/O-Optimized → Aurora Standard (언제든)
aws rds modify-db-cluster \
  --db-cluster-identifier prod-orders \
  --storage-type aurora \
  --apply-immediately
```

## 3. Aurora serverless — 0 ACU auto-pause, 0~384 ACU, 일시정지를 막는 조건

### 3.1 이름과 용량 범위

**Aurora Serverless v2는 2026년 4월에 "Aurora serverless"로 이름이 바뀌었습니다.** API의 `ServerlessV2ScalingConfiguration` 같은 이름은 그대로 남았고, 예전 Serverless v1은 폐기된 별개 제품입니다. 용량 단위는 **ACU(Aurora Capacity Unit)** 이고 **1 ACU ≈ 2 GiB 메모리 + 그에 맞는 CPU·네트워크**입니다. 스케일링은 **0.5 ACU 단위**로 일어나며, 새 플랫폼 버전과 엔진 버전에서는 **0~384 ACU**, 그 전 버전에서는 0~256 ACU(오토스케일 최초 버전은 0.5~128 ACU)입니다.

| 용량 범위(ACU) | Aurora PostgreSQL 최소 버전 | Aurora MySQL 최소 버전 |
|---|---|---|
| 0.5–128 | 13.6+ · 14.3+ · 15.2+ · 16.1+ | 3.02.0+ |
| 0.5–256 | 13.13+ · 14.10+ · 15.5+ · 16.1+ | 3.06.0+ |
| 0–256 (0 ACU 포함) | 13.15+ · 14.12+ · 15.7+ · 16.3+ · 17.4+ · 18.3+ | 3.08.0+ |
| 0–384 (0 ACU 포함) | 14.23+ · 15.18+ · 16.14+ · 17.10+ · 18.4+ | 3.14.0+ · 8.4.10+ |

범위는 엔진 버전과 **플랫폼 버전** 중 더 낮은 쪽이 결정합니다. 플랫폼 버전은 1(0–128), 2(0–256), 3(0–256, 2보다 최대 30% 빠름), 4(0–384, 3보다 최대 30% 빠름)이고, 플랫폼 버전 4는 서울을 포함한 26개 리전에서 쓸 수 있습니다. 클러스터가 어느 플랫폼 버전인지는 `ServerlessV2PlatformVersion`으로 확인합니다. 2026년 AWS 문서는 serverless의 다운스케일이 이전 대비 "최대 15배 빠르다"고 소개하며, 용량이 클수록 증감 폭도 커집니다.

주의할 점은 **클러스터 안의 Writer와 Reader가 각자 자기 ACU를 가진다**는 것입니다. 총 용량은 `인스턴스 수 × ACU`이고, 실제 과금은 그 시점에 쓰고 있는 ACU-시간의 합입니다. `ServerlessDatabaseCapacity`와 `ACUUtilization` 지표로 Writer·Reader 각각의 용량을 봅니다.

### 3.2 0 ACU auto-pause — 언제 멈추고 얼마나 걸리나

최소 용량을 **0 ACU**로 두면 그 클러스터는 **auto-pause**가 켜집니다. 사용자 연결이 일정 시간 없으면 인스턴스가 자동으로 일시정지하고, 다음 연결이 오면 자동으로 깨어납니다. 정지한 동안의 **인스턴스 요금은 0**이고(스토리지·백업 요금은 계속), `ServerlessV2Usage` 지표는 0이 됩니다. 인스턴스 상태는 "available" 그대로이고 `CPUUtilization`·`ACUUtilization`가 0으로 보고됩니다.

- **유휴 타이머**: `ServerlessV2ScalingConfiguration`의 `SecondsUntilAutoPause`. **최소 300초(5분), 최대 86,400초(24시간)**, 지정하지 않으면 **300초**입니다.
- **재개 시간**: 보통 **약 15초**. 그래서 공식 문서는 `connectTimeout`·`sslResponseTimeout` 같은 클라이언트 타임아웃을 15초보다 길게 잡으라고 권고합니다.
- **24시간 넘게 멈춰 있으면** Aurora가 더 깊은 절전에 들어가 재개에 **30초 이상**(인스턴스 재부팅 수준)이 걸릴 수 있습니다. 하루 이상 유휴가 흔한 환경이면 연결 타임아웃을 30초 이상으로 잡습니다.
- **자격 증명이 틀린 연결도 인스턴스를 깨웁니다.** 그리고 깨어나기 전에 많은 연결이 몰리면 일부는 실패할 수 있으니, 연결 재시도(예: 3회)를 넣습니다.
- **정지 중 동작**: Data API 요청, 파라미터 그룹 변경, 클러스터 수정, 백트래킹, 엔진 업그레이드는 인스턴스를 깨웁니다. 스냅샷 생성·삭제와 클론은 깨우지 않습니다(클론은 원본 Writer를 깨웁니다). `pg_cron` 같은 엔진 스케줄 작업은 **정지 중이면 실행되지 않고 건너뜁니다.**

```bash
# 새 클러스터: 0~32 ACU, 10분 유휴 후 일시정지
aws rds create-db-cluster \
  --db-cluster-identifier dev-orders \
  --engine aurora-postgresql \
  --engine-version 18.7 \
  --serverless-v2-scaling-configuration MinCapacity=0,MaxCapacity=32,SecondsUntilAutoPause=600

# 기존 클러스터: 0~64 ACU, 1시간 유휴 후 일시정지
aws rds modify-db-cluster \
  --db-cluster-identifier dev-orders \
  --serverless-v2-scaling-configuration MinCapacity=0,MaxCapacity=64,SecondsUntilAutoPause=3600
```

최소 용량을 0.5 이상으로 바꾸면 auto-pause가 꺼지고 `SecondsUntilAutoPause` 속성도 사라집니다. 다시 0으로 바꿀 때는 유휴 시간을 새로 지정합니다.

### 3.3 auto-pause가 되지 않는 조건

문서는 "호환되지 않는 기능을 함께 쓰면 **오류 없이** 일시정지만 안 된다"고 경고합니다. 클러스터가 0 ACU로 안 내려간다면 아래를 먼저 봅니다.

| 조건 | 이유 · 결과 |
|---|---|
| 최소 용량이 0.5 ACU 이상 | auto-pause 자체가 꺼져 있음 |
| 사용자 연결이 열려 있음 | 패치·업그레이드 중에도 멈추지 않음. Aurora 내부 상태 확인 연결은 활동으로 세지 않음 |
| **RDS Proxy** 연결 | 프록시가 클러스터의 각 인스턴스에 연결을 유지해 영원히 깨어 있음 |
| **Global Database** | 기본 리전의 Writer(tier 0·1 Reader 포함)는 계속 활동. 보조 리전의 인스턴스는 자동 일시정지가 아예 없음 |
| PostgreSQL **논리 복제** 활성화 | 복제 연결 상태를 확인하느라 Writer와 tier 0·1 Reader가 깨어 있음. tier 2~15 Reader는 따로 멈출 수 있음 |
| Redshift **zero-ETL** 통합 | Writer와 tier 0·1 Reader가 깨어 있음 |
| **Babelfish** 사용 | T-SQL 포트의 연결·활동도 인스턴스를 깨움 |
| 유지보수·업그레이드 | 작업 중 깨우고, 작업 뒤 최소 20분은 다시 멈추지 않음 |

### 3.4 auto-pause와 고가용성 설계

auto-pause는 "SLO가 엄격하지 않은 개발·테스트, 내부 도구, 에이전트처럼 유휴가 긴 워크로드"를 겨냥한 기능입니다. 운영에서 쓰려면 Reader의 **페일오버 우선순위(failover priority)** 를 활용합니다.

- Writer와 **우선순위 0·1** Reader는 **함께 멈추고 함께 깨어납니다**. Multi-AZ로 빠른 페일오버가 필요하면서 유휴 때는 둘 다 0 ACU로 내리고 싶다면 이 구성입니다.
- **우선순위 2~15** Reader는 따로 멈출 수 있습니다. Writer와 tier 0·1 Reader는 계속 살아 있고, 자주 안 쓰는 Reader만 0 ACU로 내리는 혼합 설계가 됩니다.
- Reader 엔드포인트로 연결하면 Aurora가 멈춰 있는 Reader를 깨우고, **Writer를 먼저 깨웁니다**(Reader가 살아 있으려면 Writer가 있어야 하므로).
- 일시정지 중에 페일오버가 일어나면 Aurora가 인스턴스를 깨우면서 그 인스턴스를 승격할 수 있고, 깨어나자마자 Writer가 될 수도 있습니다.
- 자격 증명이 만료되는 IAM 인증·Secrets Manager를 쓴다면, 깨어나는 시간(15~30초)을 토큰·커넥션 타임아웃 설계에 반영합니다.

### 3.5 비용 감각

us-east-1 기준 Standard 요금 $0.12/ACU-시간으로 한 달(730시간)을 계산하면, 평균 **4 ACU**는 $350.40, **2 ACU**는 $175.20, **0.5 ACU**는 $43.80입니다. 참고로 같은 리전에서 프로비저닝 `db.r7g.large`(2 vCPU·16 GiB)는 $0.276 × 730 ≈ $201/월, `db.r7g.xlarge`(4 vCPU·32 GiB)는 약 $404/월입니다. 트래픽이 들쭉날쭉하거나 밤에 완전히 멈추는 워크로드라면 0 ACU 정지가 요금을 크게 줄이고, 항상 일정한 부하라면 프로비저닝 인스턴스나 I/O-Optimized가 더 싸질 수 있습니다.

## 4. 고가용성과 페일오버 — 우선순위 tier, CNAME·DNS, RDS Proxy, Advanced JDBC Wrapper

### 4.1 페일오버 동작과 소요 시간

Writer에 문제가 생기면 Aurora는 **Reader를 새 Writer로 승격**하거나(Reader가 있을 때), **같은 AZ에 새 인스턴스를 복구**합니다(Reader가 없을 때).

- Reader 승격: "서비스가 보통 **60초 미만**, 자주 **30초 미만**에 복구"됩니다. 중단 동안 읽기·쓰기는 예외로 실패하며, 애플리케이션은 재시도해야 합니다.
- 단일 인스턴스 복구: 같은 AZ에서 호스트를 복구하며 **보통 10분 미만**이 걸립니다. 승격보다 훨씬 느립니다.
- Cluster endpoint는 현재 Writer를 가리키는 **CNAME**이고, 페일오버 때 새 Writer로 전환됩니다. Reader 엔드포인트는 승격 직후 잠시 새 Writer로 연결될 수 있습니다.
- 가용성을 위해 **서로 다른 AZ에 Reader를 최소 1개 이상** 두는 것을 문서가 권고합니다.

**승격 순서는 우선순위(failover priority / promotion tier) 0~15**로 정합니다. 숫자가 작을수록 우선순위가 높습니다. 같은 우선순위에 여러 Reader가 있으면 **가장 큰 인스턴스**, 크기까지 같으면 임의의 Reader가 승격됩니다. 우선순위는 언제든 바꿀 수 있고 바꿔도 페일오버가 일어나지 않습니다. 문서가 놓치기 쉬운 단서를 하나 붙입니다 — **페일오버 시도가 5번 실패하면 그 뒤로는 우선순위 tier를 고려하지 않습니다.** tier 0에 큰 Reader를 두고, tier 1에는 다른 AZ의 Reader를 두는 구성이 일반적입니다.

### 4.2 페일오버 타임라인

```mermaid
sequenceDiagram
  participant App as 애플리케이션
  participant EP as Cluster Endpoint
  participant W as Writer
  participant R as Reader 승격 대상
  App->>EP: 연결 (CNAME 조회)
  EP->>W: 연결
  W-->>App: 장애로 연결 끊김
  Note over W,R: RDS가 우선순위 tier로 Reader 선택
  R->>R: 새 Writer로 승격
  Note over EP: CNAME을 새 Writer로 전환
  App->>EP: 재연결 재시도
  EP->>R: 새 Writer로 연결
  R-->>App: 정상 응답 (보통 30초 전후)
```

### 4.3 애플리케이션이 준비해야 하는 것 — DNS·TCP·재시도

페일오버 시간의 절반은 DB가 아니라 **클라이언트가 옛 주소를 붙잡고 있는 시간**입니다. 공식 "Fast failover with Aurora PostgreSQL" 문서가 권고하는 항목입니다.

- **JVM DNS 캐시**: Java는 기본적으로 DNS 결과를 캐시합니다. `networkaddress.cache.ttl`을 **1초**, 실패 조회용 `networkaddress.cache.negative.ttl`을 **3초**로 낮춥니다. 그렇지 않으면 CNAME이 바뀌어도 JVM이 옛 IP로 계속 접속합니다.
- **TCP keepalive**: `tcp_keepalives_idle=1`, `tcp_keepalives_interval=1`, `tcp_keepalives_count=5` 같은 공격적인 설정으로 죽은 연결을 수 초 안에 감지합니다. JDBC URL에는 `tcpKeepAlive=true`를 켭니다.
- **짧은 연결 타임아웃**: `loginTimeout=2`, `connectTimeout=2`, `cancelSignalTimeout=2`, `socketTimeout=60`처럼 짧게 잡아 한 호스트에서 오래 기다리지 않게 합니다. 다만 Serverless auto-pause의 재개(약 15초)를 고려해 Serverless 클러스터는 이 값을 더 길게 잡습니다.
- **다중 호스트 URL**: pgJDBC는 호스트 목록과 `targetServerType=primary`를 지원합니다. `jdbc:postgresql://cluster:5432,cluster-ro:5432/db?targetServerType=primary&loginTimeout=2&connectTimeout=2&socketTimeout=60&tcpKeepAlive=true`처럼 쓰면 Cluster endpoint와 Reader endpoint를 함께 시도해 새 Writer를 찾습니다.
- **재시도와 멱등성**: 페일오버 중 진행 중이던 트랜잭션은 실패합니다. 커밋 결과를 모르는 경우를 위해 요청 ID 기반 멱등성 처리를 둡니다.
- **Cluster Cache Management(CCM)**: Aurora PostgreSQL은 `apg_ccm_enabled=1`로 **tier 0 Reader의 버퍼 캐시를 Writer와 동기화**해 두어, 승격 직후 콜드 캐시로 인한 성능 저하를 줄입니다. Writer와 **같은 인스턴스 클래스**의 Reader 하나를 tier 0으로 두고, 그 Reader에는 **업무 부하를 보내지 않아야** 합니다. Global Database의 보조 클러스터에서는 지원하지 않습니다.

```java
public final class AuroraDnsDefaults {
  static {
    // 페일오버 후 새 Writer를 빨리 찾도록 JVM DNS 캐시를 짧게
    java.security.Security.setProperty("networkaddress.cache.ttl", "1");
    java.security.Security.setProperty("networkaddress.cache.negative.ttl", "3");
  }
  private AuroraDnsDefaults() {}
}
```

### 4.4 RDS Proxy와 AWS Advanced JDBC Wrapper

페일오버를 애플리케이션에서 흡수하는 방법은 세 가지입니다.

| 방식 | 무엇을 줄여 주나 | 주의점 |
|---|---|---|
| Cluster endpoint만 | CNAME 전환이 자동 | DNS TTL·JVM 캐시·짧은 타임아웃·재시도를 직접 구현. 보통 30~60초 |
| **RDS Proxy** | DNS 캐시를 우회하고 **애플리케이션 연결을 유지**해 페일오버 시간을 **최대 66% 단축** | 연결을 유지하므로 Serverless **auto-pause가 꺼짐**. 핀닝·유휴 타임아웃 함정, DB vCPU 기준 과금 |
| **Advanced JDBC Wrapper** | 토폴로지를 백그라운드에서 관리하고 `failover2` 플러그인으로 새 Writer에 재연결 | 앱에 래퍼 JAR 추가·JDBC URL 변경. RDS API(IAM) 또는 토폴로지 조회 권한 필요 |

**AWS Advanced JDBC Wrapper**는 최신 **4.8.0**(2026년 12월 8일)이 나와 있고, 기반 드라이버로 pgJDBC 42.7.15를 씁니다. `wrapperPlugins`를 지정하지 않으면 **Failover Plugin v2(`failover2`)** 가 기본으로 켜집니다. v2는 연결마다 따로 감시하지 않고 **별도 스레드의 토폴로지 모니터**가 새 Writer를 확인한 뒤 대기 중인 연결들을 깨웁니다. 새 Writer를 찾은 뒤 30초 동안은 더 빠른 주기로 토폴로지를 갱신합니다.

| 파라미터 | 기본값 · 동작 |
|---|---|
| `wrapperPlugins` | `failover2` (미지정 시 기본 활성) |
| `failoverMode` | `strict-writer` — Writer를 따라 새 Writer로 연결. 읽기 전용 엔드포인트면 `reader-or-writer` |
| `failoverTimeoutMs` | `300000`(5분) — 페일오버 후 재연결을 시도하는 최대 시간 |
| `clusterTopologyRefreshRateMs` | `30000` — 평소 토폴로지 갱신 주기 |
| `clusterTopologyHighRefreshRateMs` | `100` — 새 Writer 감지 후 30초 동안의 고속 갱신 주기 |
| `failoverReaderHostSelectorStrategy` | `random` — Reader로 장애 조치할 때 고르는 전략(2.4.0+) |
| `clusterInstanceHostPattern` | CNAME·커스텀 도메인으로 붙을 때 필수. 없으면 인스턴스 호스트를 만들지 못함 |

RDS Proxy의 핀닝·유휴 타임아웃·`SELECT 1` 함정은 [AWS Lambda 실무 설계 — RDS Proxy 연결 풀](/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)에서 자세히 다뤘고, 계층별 타임아웃을 맞추는 원칙은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)에 있습니다.

### 4.5 Spring·HikariCP 구성 예제

```java
@Configuration
class AuroraDataSourceConfig {

  @Bean
  DataSource dataSource() {
    HikariConfig config = new HikariConfig();
    config.setJdbcUrl(
        "jdbc:aws-wrapper:postgresql://prod-orders.cluster-xxxx.ap-northeast-2.rds.amazonaws.com:5432/orders"
            + "?wrapperPlugins=failover2"
            + "&failoverMode=strict-writer"
            + "&failoverTimeoutMs=300000"
            + "&clusterTopologyRefreshRateMs=30000"
            + "&connectTimeout=5&socketTimeout=60&tcpKeepAlive=true");
    config.setUsername("orders_app");
    config.setPassword(System.getenv("DB_PASSWORD"));  // 운영에서는 Secrets Manager·IAM 인증
    config.setMaximumPoolSize(20);
    config.setConnectionTimeout(5_000);   // 기본 30초 대신 5초: 죽은 연결을 빨리 버린다
    config.setValidationTimeout(2_000);
    config.setMaxLifetime(1_800_000);     // 30분: 커넥션을 주기적으로 새로 맺는다
    config.setKeepaliveTime(300_000);     // 5분: 끊긴 커넥션을 미리 감지
    return new HikariDataSource(config);
  }
}
```

HikariCP의 `connectionTimeout`은 "풀에서 커넥션을 빌릴 때 기다리는 시간"이라 짧게 두면 페일오버 중 요청이 빨리 실패하고 재시도 루프로 넘어갑니다. `maxLifetime`은 페일오버·엔드포인트 변경 후 오래된 커넥션이 남지 않게 짧게(20~30분) 유지하고, `keepaliveTime`은 `maxLifetime`보다 짧게 둡니다. 다만 **Serverless auto-pause**를 쓰는 클러스터는 `connectionTimeout`을 재개 시간(15초, 24시간 이상 유휴는 30초)보다 길게 잡아야 깨어나는 중에 연결을 포기하지 않습니다.

## 5. Blue/Green Deployments — 논리 복제 스테이징, 스위치오버, PostgreSQL 제약

### 5.1 Blue/Green이 하는 일

**Aurora Blue/Green Deployments**는 운영 환경(Blue)을 별도의 동기화된 스테이징 환경(Green)으로 복제해 두고, Green에서 메이저·마이너 엔진 업그레이드나 파라미터 그룹 변경을 미리 해 보는 기능입니다. Aurora는 **운영 볼륨을 클론**해 Green을 만들고, Green 볼륨에는 Green에 생긴 증분 변경만 저장합니다. Aurora PostgreSQL은 이 동기화에 **논리 복제(logical replication)** 를 사용합니다. 준비가 끝나면 **switchover**로 Green을 새 운영 환경으로 승격하고, 이때 다운타임은 **보통 1분 미만**입니다. Blue/Green은 Aurora MySQL·Aurora PostgreSQL·Aurora Global Database에서 지원됩니다.

### 5.2 스위치오버 절차와 타임아웃

스위치오버는 Green을 수동으로 "Promote"하는 것과 다릅니다. Promote하면 복제가 끊어지고 배포가 `Invalid configuration`이 됩니다. 정식 스위치오버는 다음 순서로 진행됩니다.

1. **가드레일 검사** — Green의 복제 상태·지연(타임아웃 대비 허용 범위)·활성 쓰기·Kerberos, Blue의 외부 복제·장기 쓰기·장기 DDL·지원하지 않는 PostgreSQL 변경(DDL·large object) 확인
2. 두 환경 모두 **새 쓰기 중지**
3. 두 환경의 **연결 끊고 새 연결 차단**
4. Green의 복제가 따라잡을 때까지 대기
5. **이름 교체** — Green 클러스터·인스턴스·엔드포인트가 Blue의 이름을 가져가고, Blue에는 `-old1` 같은 접미사가 붙음
6. 두 환경에 연결 허용
7. 새 운영 환경에 쓰기 허용

- **타임아웃**: `--switchover-timeout`은 **30~3,600초**, 기본값 **300초(5분)** 입니다. 제한 시간을 넘기거나 도중에 멈추면 **양쪽 환경에 아무 변경 없이 롤백**됩니다.
- 스위치오버 후 Blue는 **읽기 전용**이 되고, Blue/Green 배포를 삭제할 때까지 쓰기가 막혀 있습니다. 롤백이 필요하면 Blue를 다시 승격하는 대신 새 배포를 만들어야 합니다.
- **PITR 이력이 초기화됩니다.** Green은 자기 리소스 ID를 유지하므로, 새 운영 클러스터의 복구 가능 시점은 **Green을 만든 시점**부터입니다. 스위치오버 이전으로 돌아가려면 `-old1`이 된 Blue 클러스터를 복구 기간만큼 남겨 둬야 합니다(남겨 둔 동안 요금은 계속).
- RDS Proxy를 쓰면 프록시가 전환을 감지해 Green으로 자동 라우팅하며, 스위치오버 중 Blue가 읽기 전용이 되는 사이 PostgreSQL은 `AdminShutdown: terminating connection due to administrator command` 오류를 돌려줍니다. 애플리케이션 재시도가 필요합니다.

```bash
# Blue/Green 배포 생성 (Green을 18.7 + 새 파라미터 그룹으로)
aws rds create-blue-green-deployment \
  --blue-green-deployment-name orders-pg18-upgrade \
  --source arn:aws:rds:ap-northeast-2:123456789012:cluster:prod-orders \
  --target-engine-version 18.7 \
  --target-db-cluster-parameter-group-name prod-orders-pg18

# 스위치오버 (타임아웃 600초, 기본 300초)
aws rds switchover-blue-green-deployment \
  --blue-green-deployment-identifier bgd-xxxx \
  --switchover-timeout 600
```

### 5.3 Aurora PostgreSQL 제약

Blue/Green의 복제는 PostgreSQL 논리 복제라서, **Blue에서 스키마를 바꾸면 Green 동기화가 깨집니다.** 문서는 이를 `Replication degraded` 상태라고 부르고, 이 상태가 되면 배포와 Green을 삭제하고 **다시 만들어야** 한다고 못 박습니다.

| 제약 | 동작 · 대응 |
|---|---|
| DDL(`CREATE TABLE`·`CREATE SCHEMA` 등) | Green으로 복제되지 않음 → `Replication degraded`, 스위치오버 차단. 배포 중 DDL 금지 |
| DCL(`GRANT`·`REVOKE` 등) | 같은 이유로 차단 |
| Large object | 시작 시점의 객체만 복사. 이후 생성·수정하면 `Replication degraded` |
| Sequence `NEXTVAL` | 동기화 안 됨. 스위치오버 때 Green 시퀀스를 Blue에 맞춰 올리며, 수십만 개면 타임아웃 가능 → 타임아웃 상향 |
| Materialized view | Green에서 자동 갱신 안 됨. 스위치오버 후 직접 `REFRESH`. 구버전(13.20·14.17·15.12·16.8·17.4 미만)은 Blue의 갱신을 DDL로 보아 차단 |
| PK 없는 테이블 | `UPDATE`·`DELETE` 복제 불가. PK를 두거나 `REPLICA IDENTITY FULL`(성능 저하) |
| 적용 스레드 | Green의 논리 복제 적용이 **단일 스레드**. 쓰기가 많은 워크로드는 지연·실패 가능 |
| Unlogged 테이블 | `rds.logically_replicate_unlogged_tables=1`일 때만 복제. 배포 후 값 변경 금지 |
| 확장 | `pg_partman`·`pglogical`·`pgactive`는 Blue에서 비활성, `pg_cron`은 Green에서 비활성, `apg_plan_mgmt` 기준선 캡처는 Green에서 `off` |
| 파티션 | 기존 파티션은 복제되지만 **새 파티션 생성은 지원 안 됨** |
| 자기관리 논리 복제 | Blue가 외부 논리 복제의 발행자·구독자면 차단 |
| 공통 | 중지·시작 불가, 마스터 암호 Secrets Manager 관리 미지원, Auto Scaling 정책은 복사 안 됨 |

### 5.4 어떤 변경에 무엇을 쓸까

```mermaid
flowchart TB
  A["운영 중 변경"] --> B{"무엇을 바꾸나?"}
  B -->|"메이저 버전 · 파라미터 그룹"| C["Blue/Green Deployment"]
  B -->|"스키마 DDL"| D["Expand-Contract<br/>무중단 마이그레이션"]
  C --> E{"배포 중 DDL · large object<br/>수정이 없는가?"}
  E -->|"예"| F["Green 동기화 · 검증<br/>저트래픽에 switchover"]
  E -->|"아니오"| G["제약 제거 후 다시 생성<br/>또는 다른 업그레이드 경로"]
  F --> H["스위치오버 보통 1분 미만<br/>실패 시 자동 롤백"]
```

메이저 버전 업그레이드처럼 **롤백이 어려운 변경**에는 Blue/Green이, 컬럼 추가·인덱스 교체처럼 **온라인으로 여러 단계에 나눠 하는 변경**에는 Expand-Contract가 맞습니다. 후자는 [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/)에서 다뤘습니다. 업그레이드 전 백업·PITR 설계는 [PostgreSQL 백업·PITR 실무 설계](/posts/postgresql-backup-pitr-dr-design/)에 있습니다. 참고로 Aurora PostgreSQL의 in-place 메이저 업그레이드도 있지만 업그레이드 중 쓰기 중단이 있고 Blue/Green처럼 미리 검증하기 어렵습니다.

## 6. 쓰기 확장 — Global Database·Limitless·DSQL, 트러블슈팅, 체크리스트 12항목

### 6.1 세 가지 선택지

Aurora의 기본 클러스터는 **Writer 1대**가 쓰기를 담당합니다. 쓰기가 더 필요하거나 리전을 넘어야 할 때 선택지는 세 가지입니다.

| 선택지 | 무엇을 해결하나 · 제약 |
|---|---|
| **Aurora Global Database** | 리전 간 복제·재해 복구·로컬 읽기. 보조 리전 최대 **10개**, 보조당 Reader 최대 16개. 쓰기는 기본 리전에만(또는 write forwarding) |
| **Aurora PostgreSQL Limitless Database** | 한 리전 안에서 **샤딩으로 쓰기·저장 한계 확장**. DB 샤드 그룹(라우터·샤드), 16~6144 ACU. PostgreSQL 16.4·16.6 전용 |
| **Aurora DSQL** | 서버리스·분산·Active-Active SQL. 다른 제품(PG 16 호환 와이어). OCC·트랜잭션당 3,000행·확장(extension) 미지원 |

### 6.2 Global Database — 리전 간 복제와 write forwarding

- **구성**: 기본 리전의 DB 클러스터 1개 + **최대 10개의 보조 리전 클러스터**. 복제는 DB 엔진이 아니라 **스토리지 계층**에서 일어나며 지연은 보통 **1초 미만**입니다. 기본 클러스터 성능에 미치는 영향이 작습니다.
- **읽기 확장**: 보조 클러스터는 최대 **16개**의 Reader를 둘 수 있습니다(단일 클러스터 한도 15개보다 하나 많음). 보조에서 Aurora serverless Reader를 쓰면 더 유연합니다.
- **Global writer endpoint**: 항상 기본 클러스터 Writer를 가리키고, switchover·failover 뒤 새 기본 리전으로 자동 전환됩니다.
- **Switchover(계획된 전환)**: 이전 이름은 "managed planned failover". 양쪽 동기화를 기다린 뒤 전환하므로 **RPO 0**입니다. Aurora PostgreSQL 16.8·15.12·14.17·13.20 이상에서는 읽기·쓰기 복구가 보통 **30초 미만**입니다. 같은 메이저·마이너 버전이 필요합니다(패치 수준은 허용 범위 있음).
- **Failover(비계획 장애)**: RPO는 **수 초** 단위이고, 실제 데이터 손실은 복제 지연만큼입니다. Aurora PostgreSQL은 `rds.global_db_rpo` 파라미터로 RPO 상한을 정하고 추적할 수 있지만, 값을 낮추면 기본 Writer의 트랜잭션 처리에 영향을 줄 수 있습니다. 기본·보조의 마이너 버전이 달라도 관리형 페일오버가 가능하고, 페일오버 뒤 다른 클러스터를 새 기본 버전에 맞춥니다.
- **Write forwarding**: 보조 클러스터에서 받은 쓰기를 기본 리전으로 전달합니다. **기본은 꺼져 있고** 보조 클러스터마다 켭니다(무중단). Aurora PostgreSQL은 16 이상 모든 마이너, 15.4+, 14.9+에서 지원합니다. 쓰기는 보조의 **Reader 엔드포인트**로 보내고, 읽기 후 쓰기 일관성이 필요한 경우를 위한 local write forwarding도 있습니다. `GlobalWriteForwardingStatus`가 `enabled`인지로 확인합니다.
- **모니터링**: `aurora_global_db_instance_status()`의 `visibility_lag_in_msec`와 CloudWatch `AuroraGlobalDBReplicationLag`로 리전 간 지연을 봅니다.

```bash
# 보조 클러스터(예: 도쿄)에서 write forwarding 켜기
aws rds modify-db-cluster \
  --db-cluster-identifier orders-tokyo \
  --enable-global-write-forwarding
```

### 6.3 Limitless Database — DB 샤드 그룹과 샤딩

**Aurora PostgreSQL Limitless Database**는 2024년 10월 31일 GA된 수평 확장(샤딩) 기능입니다. 일반 클러스터의 Writer·Reader 대신 **DB 샤드 그룹(DB shard group)** 이라는 컨테이너 안에 **라우터**와 **샤드**가 들어갑니다.

- **샤드**: 데이터의 일부를 저장하는 Aurora PostgreSQL 인스턴스. **라우터**: 클라이언트 연결을 받아 SQL을 파싱하고 샤드로 보낸 뒤 결과를 합치고 **분산 트랜잭션**을 관리하는 노드. 클라이언트는 클러스터 엔드포인트로만 접속합니다(기본 DB는 `postgres_limitless`).
- **용량**: 최소 **16 ACU**, 최대 **16~6144 ACU**(그 이상은 AWS에 요청). 최대 용량을 정하면 초기 라우터·샤드 수가 정해집니다 — 16~400 ACU는 2 라우터 + 2 샤드, 2301~6144 ACU는 8 라우터 + 16 샤드(총 24노드)입니다. 생성 후 최대 용량을 바꿔도 노드 수는 그대로이고, **샤드 분할과 라우터 추가**는 SQL 함수로 합니다(샤드 합치기는 불가).
- **제약**: 클러스터당 DB 샤드 그룹 1개, 리전당 최대 5개. **Aurora I/O-Optimized만** 지원합니다. Enhanced Monitoring·Performance Insights(보존 31일 이상)·CloudWatch Logs 내보내기가 필수입니다. RDS Proxy·Global Database·Blue/Green·Secrets Manager·AWS Backup·Data API 등은 지원하지 않습니다.
- **테이블 유형**: 기본인 **standard**(한 샤드에 저장, 분산되지 않음), **sharded**(샤드 키 해시로 분산, PK·유니크 키에 샤드 키가 반드시 포함), **reference**(모든 샤드에 전체 복사본, 코드·국가 같은 소형 기준 데이터), 그리고 같은 샤드 키로 명시적으로 묶는 **collocated** 테이블입니다. 샤드 키는 **UPDATE할 수 없습니다** — 바꾸려면 삭제 후 재생성입니다. 격리 수준은 serializable을 지원하지 않고 repeatable read·read committed·read uncommitted만 씁니다.

```sql
-- 샤드 그룹 구성 확인 (라우터·샤드)
SELECT * FROM rds_aurora.limitless_subclusters;

-- tenant_id로 해시 샤딩되는 주문 테이블 (PK에 샤드 키 포함)
BEGIN;
SET LOCAL rds_aurora.limitless_create_table_mode = 'sharded';
SET LOCAL rds_aurora.limitless_create_table_shard_key = '{"tenant_id"}';
CREATE TABLE orders (
  tenant_id bigint      NOT NULL,
  order_id  bigint      NOT NULL,
  total     numeric(12,2) NOT NULL,
  PRIMARY KEY (tenant_id, order_id)
);
COMMIT;

-- orders와 같은 샤드 키로 collocate해 샤드 안에서 조인
BEGIN;
SET LOCAL rds_aurora.limitless_create_table_mode = 'sharded';
SET LOCAL rds_aurora.limitless_create_table_shard_key = '{"tenant_id"}';
SET LOCAL rds_aurora.limitless_create_table_collocate_with = 'orders';
CREATE TABLE order_items (
  tenant_id bigint NOT NULL,
  order_id  bigint NOT NULL,
  sku       text   NOT NULL,
  qty       int    NOT NULL,
  PRIMARY KEY (tenant_id, order_id, sku)
);
COMMIT;

-- 모든 샤드에 복사되는 reference 테이블
BEGIN;
SET LOCAL rds_aurora.limitless_create_table_mode = 'reference';
CREATE TABLE countries (code char(2) PRIMARY KEY, name text NOT NULL);
COMMIT;
```

```bash
# DB 샤드 그룹 생성 (최대 1,000 ACU → 라우터 4 · 샤드 6)
aws rds create-db-shard-group \
  --db-shard-group-identifier prod-orders-shard \
  --db-cluster-identifier prod-orders-limitless \
  --max-acu 1000 \
  --min-acu 16
```

샤드 키 선택은 인덱스 설계와 같은 감각이 필요합니다 — 조인·트랜잭션이 샤드 키를 함께 쓰지 않으면 라우터가 샤드 사이를 오가야 해서 느려집니다. B-Tree 컬럼 순서·커버링 인덱스 원칙은 [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/)에 정리해 두었습니다.

### 6.4 Aurora DSQL — 서버리스 Active-Active SQL

**Aurora DSQL**은 Aurora 클러스터와 별개의 **서버리스 분산 SQL 서비스**입니다. PostgreSQL 16 호환 와이어 프로토콜(v3.0+)을 쓰므로 psql·pgJDBC·Hibernate 같은 기존 클라이언트가 연결됩니다. 2025년 5월 27일 GA, **서울 리전은 2025년 7월 3일**부터 쓸 수 있습니다. 2026년 12월 기준으로 빠르게 바뀐 부분을 표로 정리합니다.

| 항목 | 2026년 12월 기준 |
|---|---|
| 가용성 SLA | 단일 리전 **99.99%**, 멀티 리전 **99.999%** |
| 스토리지 | 클러스터당 최대 **256 TiB**(2025년 11월 19일 128 TiB에서 두 배) |
| 동시성 | **낙관적 동시성 제어(OCC)**, 격리 수준은 **Repeatable Read 고정**. 충돌 시 락 대기 대신 직렬화 오류 → **재시도 필요** |
| 트랜잭션 한도 | 트랜잭션당 **3,000행** 수정(`INSERT`·`UPDATE`·`DELETE`), DDL 1개, DDL과 DML은 다른 트랜잭션 |
| 연결·스키마 | 연결은 **1시간** 후 만료. 기본 DB `postgres` 하나, UTF-8, **C 콜레이션**, UTC. 스키마 최대 1,000개(2026년 12월 16일, 이전 10개) |
| SQL 기능 | PL/pgSQL(2026년 11월 19일), **트리거**(2026년 12월 17일), SAVEPOINT(12월 16일), 부분 인덱스(9월), 외래 키 지원. **확장(extension) 미지원**, 임시 테이블·`SERIAL` 미지원(`IDENTITY`·시퀀스 사용) |
| 운영 기능 | PITR 최대 **35일**(2026년 12월 10일, 기본 꺼짐), CDC→Kinesis GA(2026년 7월), 감사 로그(11월 18일), 3리전 피어 클러스터(12월 17일, witness 없음) |
| 성능 | 2026년 11월 19일 스토리지 계층 개선으로 **쓰기 처리량 최대 +50%**. 항상 증가하는 PK(타임스탬프·UUIDv7·ULID) 테이블에서 효과가 큼 |
| 요금 | us-east-1 **$8/100만 DPU**, 스토리지 $0.33/GB-월(서울은 $10/100만 DPU). 월 10만 DPU + 1 GB 무료. 유휴 시 0으로 축소 |

DSQL의 요금 단위 **DPU**는 `ComputeDPU + ReadDPU + WriteDPU`(+ 멀티 리전 쓰기 `MultiRegionWriteDPU`, CDC `StreamDPU`, 감사 `AuditDPU`)의 합입니다. 쓰기는 `max(바이트, 1,024) × 0.00004883`, 읽기는 `max(바이트, 2,048) × 0.00000183105`로 계산되고, 커밋이 실패한 트랜잭션도 과금됩니다. PK를 무작위 UUID로 둘수록 핫 파티션이 줄어 OCC 충돌과 비용이 함께 줄고, 2026년 11월 개선 이후에는 시간순 PK의 쓰기 처리량도 크게 올랐습니다.

```sql
CREATE TABLE orders (
  id          uuid PRIMARY KEY,
  customer_id uuid          NOT NULL,
  total       numeric(12,2) NOT NULL,
  created_at  timestamptz   NOT NULL DEFAULT now()
);

-- DSQL은 일반 CREATE INDEX 대신 비차단 비동기 인덱스 생성을 쓴다
CREATE INDEX ASYNC orders_customer_idx ON orders (customer_id);
```

### 6.5 쓰기 확장 의사결정

```mermaid
flowchart TB
  A["쓰기 처리량 · 리전 요구"] --> B{"단일 리전 Writer의<br/>쓰기 한계인가?"}
  B -->|"아니오"| C{"멀티 리전 읽기 ·<br/>재해 복구가 필요한가?"}
  B -->|"예"| D{"PostgreSQL 생태계<br/>제약을 감당할 수 있나?"}
  C -->|"예"| G["Aurora Global Database<br/>보조 리전 최대 10개"]
  C -->|"아니오"| H["Aurora PostgreSQL<br/>Writer 1 + Reader 15"]
  D -->|"예"| L["Limitless Database<br/>샤드 그룹 · 해시 샤딩"]
  D -->|"아니오"| S["Aurora DSQL<br/>OCC · 3,000행 · Active-Active"]
```

정리하면 이렇습니다. **리전 간 읽기·DR**이 목적이면 Global Database입니다(쓰기 확장은 write forwarding이지만 기본 리전을 거치므로 지연이 붙습니다). **한 리전의 쓰기 한계**를 넘어야 하고 PostgreSQL 16.x의 같은 생태계를 유지해야 하면 Limitless입니다. **새 서비스이고 스키마가 단순하며**(확장·임시 테이블·`SERIAL` 없이 설계 가능) 멀티 리전 Active-Active·무중단을 원하면 DSQL이 후보입니다.

### 6.6 증상별 트러블슈팅

| 증상 | 흔한 원인 · 조치 |
|---|---|
| 첫 연결이 15~30초 멈추고 성공 | Serverless auto-pause에서 재개 중. `connectTimeout`·`sslResponseTimeout`을 15초 이상(24시간 이상 유휴는 30초 이상)으로, 연결 재시도 3회 |
| Serverless가 0 ACU로 안 내려감 | RDS Proxy·Global Database·논리 복제·zero-ETL·Babelfish·최소 용량 >0. 최소 0 ACU와 타이머 확인 |
| 페일오버 후 계속 옛 Writer로 붙음 | JVM DNS 캐시(`networkaddress.cache.ttl`), 긴 TTL. 1초로 낮추고 Wrapper·Proxy 적용 |
| 페일오버가 1분 이상, 또는 10분 가까이 | Reader가 없어 단일 인스턴스 복구 중(보통 10분 미만), 또는 승격 5회 실패 후 tier 무시. AZ 분산 Reader 확인 |
| 페일오버 직후 성능 저하 | 승격된 Reader의 버퍼 캐시가 비어 있음. Cluster Cache Management(`apg_ccm_enabled=1`) 검토 |
| Blue/Green이 `Replication degraded` | 배포 중 DDL·DCL·large object 수정. 배포와 Green을 삭제하고 다시 생성 |
| 스위치오버 타임아웃 | 시퀀스가 수십만 개이거나 복제 지연. `--switchover-timeout` 상향 후 재시도 |
| I/O 요금이 급증 | I/O 비중이 25%를 넘었는지 확인 후 I/O-Optimized 검토(30일에 1회 전환 제한) |
| 볼륨이 차오름 | 256 TiB·테이블 32 TiB 한계. `AuroraVolumeBytesLeftTotal`·`VolumeBytesUsed` 확인, 큰 오브젝트 정리 |
| Limitless 쿼리가 느림 | 샤드 키가 없는 조인·집계. collocation·샤드 키 포함 조인으로 바꿈. 샤드 키 UPDATE 불가 |
| DSQL에서 serialization 오류 | OCC 충돌. 트랜잭션 재시도, 핫 키 분산(무작위 PK), 짧은 트랜잭션 |
| DSQL 트랜잭션 한도 오류 | 3,000행·DDL 1개 제한. 배치를 나눠 커밋. `CREATE INDEX ASYNC`·`DELETE` 사용 |

### 6.7 실무 체크리스트 12항목

1. Writer와 Reader를 **3개 AZ에 분산**하고, 서로 다른 AZ에 Reader를 최소 1개 이상 두었다.
2. 페일오버 우선순위(tier 0~15)를 역할별로 정했고, 동순위는 **큰 인스턴스**가 승격되고 5회 실패 후 tier가 무시된다는 점을 알고 있다.
3. 애플리케이션은 Cluster·Reader 엔드포인트만 쓰고 인스턴스 엔드포인트를 하드코딩하지 않았다.
4. JVM `networkaddress.cache.ttl=1`·`negative.ttl=3`, TCP keepalive, 5초 이하 connectTimeout으로 페일오버 재연결을 준비했다.
5. RDS Proxy 또는 Advanced JDBC Wrapper(`failover2`)로 페일오버를 흡수하고, 실패한 트랜잭션을 위한 **재시도·멱등성**을 갖췄다.
6. I/O 지출 비중을 보고 Standard/I/O-Optimized를 결정했고, **30일에 1회** 전환 제한과 NVMe 인스턴스 재시작 여부를 확인했다.
7. Serverless라면 최소 엔진·플랫폼 버전에서 원하는 ACU 범위(0~256 또는 0~384)가 나오는지 확인했다.
8. auto-pause를 켰다면 RDS Proxy·Global Database·논리 복제·zero-ETL·Babelfish처럼 **일시정지를 막는 기능**이 없는지 점검했다.
9. auto-pause 환경에서는 연결 타임아웃을 재개 시간보다 길게(15초 이상, 하루 이상 유휴는 30초 이상) 두고 연결 재시도를 넣었고, `pg_cron` 작업이 건너뛰어질 수 있음을 안다.
10. Serverless 최소 ACU는 워킹셋이 버퍼 풀에 남는 값으로 정하고(0 ACU는 SLO가 낮은 환경만), `ServerlessDatabaseCapacity`·`ACUUtilization`을 모니터링한다.
11. Blue/Green 전에 DDL·DCL·large object·시퀀스·`pg_partman`/`pg_cron` 제약을 확인했고, **PITR 이력이 Green 생성 시점부터 다시 시작**되므로 Blue를 복구 기간만큼 유지했다.
12. 멀티 리전·쓰기 한계에 따라 Global Database(보조 최대 10, switchover RPO 0) · Limitless(16~6144 ACU, 샤드 키가 PK에 포함) · DSQL(OCC, 3,000행, 확장 미지원) 중 하나를 제약과 함께 골랐다.

### 6.8 마무리

Aurora PostgreSQL의 운영 문제는 대부분 세 가지 숫자로 돌아갑니다 — **쿼럼(4/6·3/6)**, **페일오버 시간(보통 30초, 최대 60초 미만)**, 그리고 **ACU(0~384, 0 ACU면 15초 재개)** 입니다. 스토리지가 분리돼 있다는 사실을 알면 "Reader를 늘려도 복제가 빨리 붙는 이유"와 "단일 인스턴스가 죽으면 왜 10분이 걸리는지"가 이어지고, I/O-Optimized·auto-pause·Blue/Green·Limitless·DSQL의 조건도 각각 "무엇을 대신 지불하는가"로 읽힙니다. 오늘 바로 볼 지표는 `aurora_replica_status()`의 `replica_lag_in_msec`, `ACUUtilization`, 그리고 Cost Explorer의 I/O 요청 비중입니다.
