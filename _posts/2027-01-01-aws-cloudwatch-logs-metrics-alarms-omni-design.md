---
layout: post
title: "AWS CloudWatch 실무 설계 — 로그 비용·Essentials·필드 인덱스, OTel 메트릭·알람, S3 Tables·Omni까지"
summary: "CloudWatch 로그 클래스(Standard·Essentials)와 Intelligent Tiering, 필드 인덱스, OTel 메트릭·PromQL, 알람, Transaction Search, S3 Tables, Omni까지 공식 문서로 정리한 실무 설계 가이드입니다."
image: /img/og/aws-cloudwatch-logs-metrics-alarms-omni-design.png
image_alt: "AWS CloudWatch 실무 설계 — 로그 비용·Essentials·필드 인덱스, OTel 메트릭·알람, S3 Tables·Omni까지"
category: 개발
lang: ko
ref: aws-cloudwatch-logs-metrics-alarms-omni-design
---

<dl class="facts">
  <div><dt>Standard 수집</dt><dd>$0.50</dd></div>
  <div><dt>Essentials 수집</dt><dd>$0.25</dd></div>
  <div><dt>Insights 스캔</dt><dd class="long">$0.005</dd></div>
  <div><dt>OTel 메트릭</dt><dd>$0.50</dd></div>
</dl>

CloudWatch 청구서에서 가장 큰 줄은 대개 로그 수집입니다. 그런데 2025년 말부터 2026년 말까지 로그와 메트릭을 다루는 방식이 꽤 많이 바뀌었습니다. Infrequent Access 클래스는 **Essentials**로 이름이 바뀌었고, 2026년 7월 15일에는 접근 패턴에 따라 저장 단가를 낮춰 주는 **Intelligent Tiering**이 나왔습니다. 11월 9일에는 계정 전체에 보존 기간을 걸 수 있는 **계정 수준 보존 정책**이 추가됐고, 로그는 데이터 소스·타입 단위로 관리하는 통합 데이터 관리(2025년 12월 2일)와 **S3 Tables** 연동, **S3 서버 액세스 로그**의 CloudWatch 직접 전달(2026년 6월 29일)로 범위가 넓어졌습니다.

메트릭 쪽에서는 OpenTelemetry(OTLP) 메트릭과 PromQL이 신규 워크로드의 권장 경로가 됐고, 알람에는 **벽시계 평가 창**(2026년 7월)과 **워밍업 기간**(2026년 8월)이 더해졌습니다. 9월 23일에는 AI 에이전트 평가까지 다루는 **CloudWatch Omni**가 정식 출시됐고, 10월 19일에는 8개 리전이 추가됐습니다.

이 글은 2026년 12월 말~2027년 1월 초 공식 문서(CloudWatch 사용자 가이드·CloudWatch Logs 사용자 가이드·요금 페이지·Price List API·What's New)를 교차 확인해, 실무에서 순서대로 마주치는 여섯 가지 결정을 정리합니다. 달러 금액과 쿼터는 특별한 말이 없으면 미국 동부(버지니아 북부, `us-east-1`) 기준이며, 리전마다 단가가 다르다는 점을 먼저 밝혀 둡니다.

1. 로그 클래스 — Standard·Essentials·Delivery, Intelligent Tiering, 계정 수준 보존 정책
2. 로그 조회와 비용 — 통합 데이터 관리, S3 Tables, 필드 인덱스, Logs Insights 스캔 비용
3. 메트릭 — Classic vs OTel(OTLP) vs Metric Streams, EMF와 고카디널리티
4. 알람 — M-of-N, 결측 데이터, 벽시계 창·워밍업, 복합 알람, 이상 탐지
5. 애플리케이션 관측 — Transaction Search, Application Signals, CloudWatch Omni
6. 안티패턴·진단 명령·트러블슈팅 13행·체크리스트 12항목

## 1. 로그 클래스 — Standard·Essentials·Delivery와 2026년 비용 구조

### 1.1 클래스 세 개와 이름 변경

로그 그룹을 만들 때 고르는 `logGroupClass`는 세 가지입니다. 이 값은 **생성 후 바꿀 수 없습니다**. 그래서 클래스를 먼저 정하고, 나중에 기능이 필요해지면 새 로그 그룹을 만들어 프로듀서를 옮겨야 합니다.

| 클래스 | 쓰임과 특징 |
|---|---|
| Standard | 기본값. 실시간 모니터링·잦은 조회용. 메트릭 필터·구독 필터·필드 인덱스·Live Tail·EMF·이상 탐지를 모두 지원합니다 |
| Essentials (구 Infrequent Access) | 비용 효율적 통합 보관. 수집 단가가 절반입니다. 조회는 Logs Insights·PPL·SQL 위주로 하고, 실시간 필터링 기능은 빠집니다 |
| Delivery | Lambda 로그를 S3나 Amazon Data Firehose로 보낼 때만 씁니다. 보존이 짧고 고정이며 Logs Insights 같은 기능이 없습니다 |

이름 변경이 실무에서 걸리는 지점이 있습니다. 공식 문서는 **Infrequent Access 클래스를 Essentials로 개명**했다고 밝히며, 생성 API에서는 `INFREQUENT_ACCESS`와 `ESSENTIALS`를 둘 다 받고 앞으로도 계속 지원한다고 합니다. 다만 **2026년 12월부터 `DescribeLogGroups`·`ListLogGroups` 같은 읽기 API가 `logGroupClass`로 `ESSENTIALS`를 돌려줍니다**. 기능과 가격 변화는 없습니다. 기존 코드가 문자열 `INFREQUENT_ACCESS`를 정확히 비교하거나 IaC에서 그 값만 허용한다면, 이름 변경만으로도 필터·검증이 깨질 수 있으니 두 값을 함께 받도록 고쳐 두는 편이 안전합니다.

한 가지 문서 불일치도 짚어 둡니다. Delivery 클래스의 로그 보존 기간은 로그 클래스 문서가 **2일 고정**이라고 적고, `CreateLogGroup` API 레퍼런스는 **1일**이라고 적습니다. 둘 다 바꿀 수 없다는 점은 같으므로, 이 클래스를 쓸 때는 콘솔에서 실제 보존을 확인하는 것이 좋습니다.

### 1.2 기능 차이 — Essentials에서 무엇이 빠지나

Essentials는 "수집만 싸고 나머지는 그대로"가 아닙니다. 알람을 만들기 위한 재료가 대부분 빠집니다. 공식 기능 표를 실무 관점으로 묶으면 아래와 같습니다.

| 기능 | Standard · Essentials |
|---|---|
| Logs Insights QL 명령 | 대부분 지원 · `pattern`·`diff`·`filterIndex`·`unmask`는 제외 |
| PPL·SQL, 예약 쿼리, S3 내보내기, S3 Tables, Pipelines, 데이터 보호 마스킹 | 둘 다 지원 |
| Facets, 자연어 쿼리 보조, 이전 기간 비교 | Standard만 |
| 로그 이상 탐지, Live Tail, 필드 인덱스 | Standard만 |
| 메트릭 필터, 구독 필터, Container Insights·Lambda Insights 로그 수집, EMF | Standard만 |
| `GetLogEvents`·`FilterLogEvents` | Standard만. Essentials는 Logs Insights로 조회 |

정리하면 Essentials는 "사후 조사용 창고"입니다. 실시간 알람, 대시보드용 메트릭 추출, 외부로의 스트리밍, Live Tail이 필요한 로그는 반드시 Standard로 만들어야 하고, 클래스는 되돌릴 수 없으므로 판단을 한 번 잘못하면 새 로그 그룹으로 이사해야 합니다. Lambda 로그라면 [AWS Lambda 실무 설계](/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)에서 다룬 로그 전달 옵션(Delivery 클래스·S3·Firehose)도 함께 비교해 보십시오.

### 1.3 요금 — 수집·저장·조회 3단 구조

CloudWatch Logs 요금은 수집(Ingest)·저장(Store)·조회(Query)로 나뉩니다. Standard와 Essentials의 차이는 **수집 단가뿐**이고 저장과 Logs Insights 스캔 단가는 같습니다.

| 항목 | 단가(us-east-1) |
|---|---|
| 표준 로그 수집(Standard) | `$0.50`/GB |
| Essentials 로그 수집 | `$0.25`/GB |
| 보관 저장(Standard 티어) | `$0.03`/GB-월, 압축된 바이트 기준 |
| 보관 저장(Intelligent Tiering, 30일 미접근) | `$0.018`/GB-월 |
| 보관 저장(Intelligent Tiering, 90일 미접근) | `$0.006`/GB-월 |
| Logs Insights 스캔 | `$0.005`/GB |
| Live Tail | `$0.01`/분, 월 1,800분 무료 |
| 데이터 보호(민감 정보 스캔·마스킹) | `$0.12`/GB 스캔 |
| 중앙화 추가 복사(교차 계정·리전) | `$0.05`/GB, 첫 복사는 무료 |

압축률은 AWS 요금 예시에서 흔히 **0.15**(30 GB가 6 GB로 압축)를 가정하고, Omni 요금 예시도 4,000 GB × 0.15 × `$0.03`으로 계산합니다. 다만 무료 티어는 로그 5 GB(수집·보관·Insights 스캔을 합산)와 Live Tail 1,800분/월입니다.

AWS 서비스가 대신 전달하는 **벤디드 로그(Vended Logs)**는 볼륨 구간 요금을 씁니다. 2025년 5월 1일부터 Lambda 로그가 벤디드 로그에 포함됐고, 구간은 서비스별이 아니라 **지불자 계정·리전·월 단위로 합산**해 적용되며 매달 초기화됩니다.

| 월 수집량 구간 | Standard | Essentials |
|---|---|---|
| 첫 10 TB | `$0.50`/GB | `$0.25`/GB |
| 다음 20 TB | `$0.25`/GB | `$0.15`/GB |
| 다음 20 TB | `$0.10`/GB | `$0.075`/GB |
| 50 TB 초과 | `$0.05`/GB | `$0.05`/GB |

VPC Flow Logs나 Route 53 Resolver 쿼리 로그([AWS Route 53 실무 설계](/posts/aws-route53-dns-routing-health-checks-resolver-design/))처럼 벤디드 로그를 여러 개 쓰더라도 합산 볼륨으로 구간이 내려갑니다. 72 TB 벤디드 로그를 Standard로 받는 AWS 예시는 `$13,414.40`(수집) + `$921.60`(30 TB 압축 저장) = `$14,336`입니다.

### 1.4 저장비 — Intelligent Tiering(2026년 7월 15일)

로그 클래스가 로그 그룹 단위의 **수집** 결정이라면, 저장 티어는 계정·리전 단위의 **저장** 최적화입니다. 2026년 7월 15일 출시된 Intelligent Tiering은 접근 패턴을 보고 데이터를 세 티어 사이에서 자동으로 옮깁니다.

| 저장 티어 | 단가 | 조건 |
|---|---|---|
| Standard(기본) | `$0.030`/GB-월 | 새로 수집됐거나 최근 30일 안에 접근됨 |
| Infrequent Access | `$0.018`/GB-월 | 30일 동안 접근이 없었던 데이터(31~90일) |
| Archive Instant Access | `$0.006`/GB-월 | 90일 동안 접근이 없었던 데이터(91일 이상) |

세 티어 모두 쿼리 지연은 같습니다. 아래 세 동작이 데이터를 읽으면 그 데이터는 다시 Standard 티어로 올라가 **30일** 동안 머무릅니다. 이 타이머는 접근할 때마다 초기화됩니다.

- `StartQuery`·`CreateScheduledQuery`로 Logs Insights 조회나 로그 알람 설정
- `FilterLogEvents`·`GetLogEvents`로 로그 읽기
- `CreateExportTask`로 S3 내보내기

여기서 중요한 구분이 있습니다. **Infrequent Access 저장 티어와 Infrequent Access(=Essentials) 로그 클래스는 다른 개념**입니다. 로그 클래스는 생성 시 정하고 수집 단가에 영향을 주며, 저장 티어는 계정 전체에 자동 적용되고 수집 클래스와 무관합니다. 켜는 것은 리전별 계정 정책 한 줄이고, 활성화·전환 비용은 없습니다. 중동(바레인)·중동(UAE) 리전은 지원하지 않습니다. 모니터링용으로는 `AWS/Logs`의 `StoredBytes` 지표가 `StorageType` 차원(`Standard`, `Infrequent_Access`, `Archival_Instant_Access`)과 함께 하루 한 번 게시됩니다.

```bash
aws logs put-storage-tier-policy --storage-tier INTELLIGENT_TIERING
aws logs get-storage-tier-policy
aws logs put-storage-tier-policy --storage-tier STANDARD   # 되돌리기
```

### 1.5 보존 — 기본은 영원히 보관, 계정 정책으로 막는다

새 로그 그룹의 보존은 기본이 **Never Expire(영구 보관)**입니다. 이게 CloudWatch 청구서가 조용히 커지는 가장 흔한 이유입니다. 로그 그룹 단위로는 `put-retention-policy`로 1일에서 10년(3,653일) 사이 값을 정합니다. 이 값 목록은 1·3·5·7·14·30·60·90·120·150·180·365·400·545·731·1096·1827·2192·2557·2922·3288·3653일입니다.

2026년 11월 9일에는 **계정 수준 보존 정책**(`PutAccountPolicy`의 `RETENTION_POLICY`)이 추가됐습니다. 계정 전체 또는 로그 그룹 이름 접두사로 범위를 잡고, 기존 로그 그룹에도 소급(`RETROACTIVE`)하거나 새 로그 그룹에만(`NEW_ONLY`) 적용할 수 있습니다. 실무에서 조심할 규칙은 다음과 같습니다.

- 계정·리전당 최대 20개 정책이며, 다른 계정 정책과 달리 선택 기준이 **겹칠 수 있습니다**. 겹치면 **가장 긴 보존**이 이기고, `NEVER_EXPIRE`가 가장 깁니다.
- 최소 보존 기간은 **30일**입니다. 값은 30·60·90·120·150·180·365·400·545·731·1096·1827·2192·2557·2922·3288·3653일 또는 `NEVER_EXPIRE`입니다.
- 계정 정책은 로그 그룹에 직접 설정한 값보다 우선합니다. 10년으로 둔 로그 그룹에 90일 정책이 걸리면 90일이 넘은 데이터가 **삭제됩니다**.
- 적용까지 **24시간**이 걸리고, 만들기 전에 `dryRun`으로 영향받는 로그 그룹 수를 미리 볼 수 있습니다. 추가 요금은 없습니다.

그래서 실무에서는 ① 로그 그룹을 만드는 코드·모듈에서 보존을 같이 정하고, ② 계정 수준 정책으로 누락을 막고(긴 예외는 접두사 정책으로), ③ AWS Config 규칙 `cw-loggroup-retention-period-check`로 되돌아간 그룹을 잡거나, [EventBridge](/posts/aws-eventbridge-step-functions-orchestration-design/)에서 `CreateLogGroup` 이벤트를 받아 Lambda로 보존을 채우는 조합을 씁니다.

```bash
# Essentials 로그 그룹 생성 + 즉시 보존 설정
aws logs create-log-group --log-group-name /app/orders --log-group-class ESSENTIALS
aws logs put-retention-policy --log-group-name /app/orders --retention-in-days 30

# 계정 전체 기본 90일, 기존 그룹에도 소급
aws logs put-account-policy --policy-name baseline-90d --policy-type RETENTION_POLICY \
  --policy-document '{"retentionInDays":90,"enforcementMode":"RETROACTIVE"}'

# 감사용은 더 길게 (겹치면 긴 쪽이 이긴다)
aws logs put-account-policy --policy-name audit-1y --policy-type RETENTION_POLICY \
  --selection-criteria 'LogGroupNamePrefix=/security' \
  --policy-document '{"retentionInDays":365,"enforcementMode":"RETROACTIVE"}'
```

### 1.6 클래스 선택 flowchart

```mermaid
flowchart TB
  S["실시간 알람·구독이 필요한가"] -->|"예"| ST["Standard"]
  S -->|"아니오"| D{"S3·Firehose 전용인가"}
  D -->|"예"| DL["Delivery"]
  D -->|"아니오"| E["Essentials"]
```

## 2. 로그 조회와 비용 — 통합 데이터 관리, S3 Tables, 필드 인덱스

### 2.1 데이터 소스 단위 관리 — Unified Data Management(2025년 12월 2일)

2025년 12월 2일 공개된 통합 데이터 관리는 로그를 **로그 그룹 이름**이 아니라 **데이터 소스 이름·타입** 단위로 다루게 합니다. 콘솔의 Log Management 화면에서 AWS 서비스 로그(CloudTrail, VPC Flow, WAF, Route 53 Resolver 등)와 서드파티(Okta, CrowdStrike, O365, GitHub 등)가 자동으로 분류되고, 필드 인덱스 정책·파이프라인·S3 Tables 연동을 데이터 소스 단위로 겁니다. 쿼리 언어도 하나로 좁히지 않습니다. Logs Insights QL 외에 OpenSearch **PPL**과 **SQL**을 같은 화면에서 쓰고, Facets 패널로 소스·계정·리전·로그 타입을 눌러가며 좁힙니다(자연어 쿼리 보조는 Standard 클래스만).

이 중 비용과 직결되는 것이 **CloudWatch Pipelines**입니다. 완전 관리형 수집·변환 파이프라인으로, OCSF 같은 표준 형식으로 정규화하거나 Grok으로 파싱하고 필드를 지우거나 이름을 바꿉니다.

- 파이프라인은 소스 1개, 프로세서(순차 적용), 싱크로 이뤄집니다. 로그 파이프라인은 프로세서를 **최대 100개**(출시 당시 발표 자료의 19개에서 늘어난 현재 문서 값), 조건부 라우팅용 `cloudwatch_logs` 싱크를 최대 10개까지 쓸 수 있습니다. 메트릭 파이프라인은 프로세서 20개, 싱크 1개이며 OTLP 경로만 받습니다.
- 계정당 로그 파이프라인 330개(CloudWatch Logs 소스 300 + 기타 소스 30), 메트릭 파이프라인 300개입니다. 변환 중 이벤트가 512 KB를 넘으면 변환하지 않고 원본을 그대로 흘려보냅니다.
- **파이프라인 처리 요금은 없습니다**. 표준 수집·저장 요금만 냅니다. 과금 시점은 소스에 따라 다릅니다. AWS 서비스 소스와 이미 CloudWatch Logs에 있는 로그는 파이프라인 전 원본 볼륨으로, 서드파티 소스는 처리 후 볼륨을 벤디드 단가로, S3 커스텀 소스는 처리 후 볼륨을 커스텀 단가로 과금합니다. 싱크가 여러 로그 그룹이어도 수집 과금은 한 번입니다.
- 프로세서가 이벤트를 바꾸므로 **원본 로그는 남지 않습니다**. 파이프라인 정의에는 비밀번호·API 키 같은 민감 정보를 넣지 말라고 문서가 경고합니다. 서울 리전을 포함해 지원됩니다.

### 2.2 S3 Tables 연동과 S3 서버 액세스 로그(2026년 6월 29일)

**S3 Tables 연동**은 CloudWatch Logs의 로그를 관리형 테이블 버킷 `aws-cloudwatch`에 **Apache Iceberg** 형식으로 자동 전달합니다. Athena, Redshift, SageMaker Unified Studio, Spark, Trino 같은 Iceberg 호환 도구로 SQL을 돌리고 CloudWatch 밖의 데이터와 조인할 수 있습니다.

- 계정에 테이블 버킷 하나가 생기고, **데이터 소스 이름·타입**을 연동에 연결하면 그 소스의 새 이벤트만 전달됩니다. **과거 데이터는 채워 주지 않습니다(forward-only)**.
- **추가 저장·테이블 유지 비용은 없습니다**. 로그 수집·저장 요금만 내고, 쿼리는 S3 Tables·Athena 요금을 냅니다. 테이블 압축 같은 유지 작업도 AWS가 합니다.
- 보존은 로그 그룹 정책을 그대로 따릅니다. 로그 그룹을 지우면 Iceberg 데이터도 지워집니다. 그래서 S3 Tables 복사본은 **독립 아카이브가 아닙니다**.
- 읽기 권한은 따로 줍니다. S3 콘솔에서 테이블 버킷의 애널리틱스 통합을 켜고, Lake Formation에서 읽을 IAM 주체에 `SELECT`·`DESCRIBE`를 부여해야 Athena 등에서 보입니다.
- 고객 관리 KMS 키로 로그를 암호화한다면 키 정책에 `systemtables.cloudwatch.amazonaws.com`과 `maintenance.s3tables.amazonaws.com`의 사용을 허용해야 합니다. 서비스 역할에는 `logs:integrateWithS3Table` 권한이 필요합니다.

**S3 서버 액세스 로그**는 2026년 6월 29일부터 CloudWatch Logs 벤디드 로그 소스로 직접 전달할 수 있습니다. 기존의 "S3 버킷에 공백 구분 텍스트로 무료 전달"은 그대로 남았고, 그 옆에 선택지가 생긴 셈입니다. CloudWatch Logs로 받으면 구조화 JSON으로 파싱돼 몇 초 안에 Logs Insights로 조회되고, KMS 암호화·교차 계정·교차 리전 집계·메트릭 필터와 알람이 붙습니다. 조직 전체에 텔레메트리 활성화 규칙으로 한 번에 켤 수도 있습니다. 다만 서버 액세스 로그 자체가 **best-effort**이고 전달까지 수 시간이 걸릴 수 있다는 점은 기존과 같습니다. S3 쪽 비용·수명주기는 [AWS S3 실무 설계](/posts/aws-s3-storage-classes-lifecycle-security-optimization/)에서 더 다뤘습니다.

### 2.3 필드 인덱스 — 순서와 대소문자를 지키는 20개

필드 인덱스는 `=`와 `IN` 같은 **동등 비교**에만 쓰이는 색인입니다. 쿼리가 인덱스 필드를 쓰면 CloudWatch Logs는 그 값을 가질 수 없는 로그 이벤트를 건너뛰어 스캔 볼륨을 줄입니다. 대상은 **JSON과 서비스 로그의 구조화 형식**뿐이고, **대소문자를 구분**합니다(`requestId` 인덱스는 `RequestId`와 맞지 않음). 정책을 만든 **뒤에 수집된 이벤트만** 인덱싱되고, 각 이벤트는 수집 시각부터 **30일** 동안 인덱싱됩니다. 지워지면 다시 인덱싱되지 않으므로 오래된 데이터만 훑는 사후 조사에서는 효과가 없습니다.

- 정책 하나에 필드를 **최대 20개** 넣습니다. 필드 이름은 100자까지입니다. `@`로 시작하는 커스텀 필드를 인덱싱하려면 `@@userId`처럼 `@`를 하나 더 붙입니다.
- 계정 수준 정책은 최대 **40개**(로그 그룹 이름 접두사 기준 20개 + 데이터 소스 이름·타입 기준 20개)이고, 접두사가 서로 겹칠 수 없습니다. 로그 그룹 수준 정책(`PutIndexPolicy`)을 만들면 그 그룹은 계정의 로그 그룹 기준 정책을 무시합니다.
- **기본 인덱스**는 Standard 클래스 모든 로그 그룹에 공짜로 있고, 20개 할당량에 포함되지 않습니다. `@logStream`, `@aws.region`, `@aws.account`, `@source.log`, `@data_source_name`, `@data_source_type`, `@data_format`, `traceId`, `severityText`, `attributes.session.id`입니다. 여기에 VPC Flow(`action`, `logStatus`, `region`, `flowDirection`, `type`), Route 53 Resolver(`query_type`, `transport`, `rcode`), WAF(`action`, `httpRequest.country`), CloudTrail(`eventSource`, `eventName`, `awsRegion`, `userAgent`, `errorCode` 등) 기본 인덱스가 데이터 소스별로 붙습니다.
- 2026년 9월 29일부터 **자동 인덱싱**이 추가됐습니다. 쿼리에서 `=`·`IN`으로 자주 거르는 필드를 CloudWatch Logs가 스스로 인덱싱하며, 20개 할당량에 포함되지 않고 30일 동안 유지됩니다. 계속 유지하려면 정책으로 승격합니다.
- **`filterIndex`** 명령은 인덱스가 있는 로그 그룹만 골라 스캔합니다. 한 쿼리에서 상업용 리전 기준 **최대 15,000개 로그 그룹**을 훑을 수 있고, 이름 접두사 최대 5개 또는 로그 그룹 이름 최대 50개로 고릅니다. 선택이 15,000개를 넘으면 실패하지 않고 **먼저 찾은 15,000개만** 쿼리하므로, `ListLogGroupsForQuery`로 실제 포함된 그룹을 확인해야 합니다. Essentials에는 필드 인덱스 자체가 없습니다.
- `FieldsV2`로 필드를 **FACET**으로 지정하면 콘솔에서 값 분포를 쿼리 없이 볼 수 있습니다(Standard·Essentials 중 Facets는 Standard만).

```bash
aws logs put-index-policy --log-group-identifier /app/orders \
  --policy-document '{"Fields":["requestId","tenantId"],"FieldsV2":{"statusCode":{"type":"FACET"},"route":{"type":"FACET"}}}'
```

```sql
-- 인덱스가 있는 로그 그룹만 골라 스캔
fields @timestamp, @message
| filterIndex requestId = "req-7f3c2a"
| filter severityText = "ERROR"
| sort @timestamp desc
| limit 50
```

### 2.4 Logs Insights 비용과 한도 — 스캔한 GB로 낸다

Logs Insights 요금은 결과 행 수가 아니라 **스캔한 데이터량**입니다. `$0.005`/GB이며 Standard와 Essentials가 같습니다. 즉 Essentials로 수집비를 절반으로 줄여도 조회를 많이 하면 요금은 그대로입니다. 한도는 아래와 같습니다.

| 항목 | 값 |
|---|---|
| 스캔 단가 | `$0.005`/GB(두 클래스 동일) |
| 기본 반환 행 수 | 10,000행, `limit`으로 최대 100,000행(QL만) |
| `limit any N` | N건을 찾는 즉시 스캔을 멈춰 스캔량을 줄임 |
| 쿼리 제한 시간 | 60분 |
| 동시 쿼리 | QL 100개, PPL·SQL은 각 15개 |
| 결과 보존 | 7일 |
| 한 쿼리의 로그 그룹 | 최대 15,000개(상업용 리전), 이름 50개 또는 접두사 5개 |
| 쿼리 문자열 | 최대 10,000자, 데이터 소스 최대 10개 |

스캔량이 곧 돈이므로 순서를 정해 둘 만합니다. ① 시간 범위를 먼저 좁히고, ② `filterIndex`와 기본 인덱스 필드(`traceId`, `severityText`, `@logStream`)로 거르고, ③ 필요한 필드만 `fields`로 꺼내고, ④ 정렬·집계 전에 행을 줄이고, ⑤ 표본만 필요하면 `limit any`를 씁니다. 2026년 7월 22일에는 쿼리를 실행하지 않고 **스캔 예상 바이트만 돌려주는 `estimate` 명령**이 추가됐고 과금되지 않습니다. 같은 기간 두 시점을 비교하는 기능과 `pattern`·`diff`는 Standard 전용이며 그 자체가 스캔 요금을 냅니다. 예를 들어 1 TB를 스캔하는 쿼리는 `1,024 × $0.005 = $5.12`이고, 하루 한 번 30일 돌리면 `$153.60`입니다. 수십 TB 로그에 이런 쿼리를 반복해야 한다면, S3 Tables 연동 뒤 Athena로 옮기는 편이 쌉니다.

```sql
-- 라우트별 5xx 건수와 p99 지연 (집계 전에 시간·상태로 좁힌다)
fields @timestamp, route, statusCode, durationMs
| filter statusCode >= 500
| stats count() as errors, pct(durationMs, 99) as p99 by route
| sort errors desc
| limit 20
```

## 3. 메트릭 — Classic vs OTel(OTLP) vs Metric Streams

### 3.1 두 메트릭 모델 — OTel이 권장 경로가 됐다

CloudWatch는 지금 두 메트릭 모델을 모두 지원하지만, 공식 문서는 **신규 워크로드에 OpenTelemetry(OTLP) 메트릭**을 권장합니다. 이름·라벨·조회 언어가 모두 오픈 표준이라는 점과, 과금 단위가 "시리즈 수"가 아니라 "수집한 GB"라는 점이 가장 큰 차이입니다.

| 항목 | OTel 메트릭(권장) | Classic 메트릭 |
|---|---|---|
| 식별 | 메트릭 이름 + 라벨 최대 150개 | 네임스페이스 + 이름 + 차원 최대 30개 |
| 유형 | Gauge·Sum·Histogram·Exponential Histogram | 단일 값, 통계 세트 |
| 수집 | OTLP 엔드포인트(SDK·Collector) | `PutMetricData`·EMF |
| 조회 | PromQL API | `GetMetricData`·Metrics Insights |
| 알람 | PromQL 기반 알람 | 표준 알람 |
| 과금 | 수집 GB당 `$0.50` | 지표당 월 `$0.30`부터 |
| 보관 | 15개월 포함 | 최대 15개월(자동 롤업) |

중요한 제약이 하나 있습니다. `GetMetricData`, `GetMetricStatistics`, `ListMetrics`, Metrics Insights는 **Classic 메트릭에만** 동작하고, OTel 메트릭은 PromQL API와 Query Studio로만 봅니다. 기존 대시보드·알람·통합이 Classic API에 묶여 있다면 그대로 두고, 새 서비스부터 OTel로 가는 것이 현실적인 전환법입니다.

### 3.2 Classic 요금 — 지표 수와 API 요청을 따로 낸다

Classic 커스텀 메트릭은 **지표당 월 과금**이고, CloudWatch는 이름이 같아도 **차원 조합이 다르면 각각 별도 지표**로 셉니다. 요금은 시간 단위로 비례 청구되고, 그 시간에 지표가 게시된 경우에만 과금됩니다. 무료 티어는 커스텀·세부 모니터링 지표 10개와 API 요청 100만 건입니다.

| 구간(월) | 지표당 요금 |
|---|---|
| 첫 10,000개 | `$0.30` |
| 다음 240,000개 | `$0.10` |
| 다음 750,000개 | `$0.05` |
| 100만 개 초과 | `$0.02` |

여기에 `PutMetricData` 요청 요금이 따로 붙습니다. 여기서 **공식 문서가 서로 다른 숫자를 적고 있다는 점**을 짚어야 합니다. 요금 페이지 본문은 "`PutMetricData` ... `$0.01/M requests`"라고 쓰지만, 같은 페이지의 계산 예시(Example 6)는 `439,640,000/1,000 × $0.01 = $4,396.40`으로 **1,000건당 `$0.01`**을 적용하고, Price List API의 `CW:Requests` 항목도 `$0.01 per 1,000 requests`입니다. 본문의 `/M`이 오기로 보이므로 예산은 **1,000건당 `$0.01`**로 잡는 편이 안전합니다. AWS 예시대로 51,000대가 5분마다 5개 지표를 게시하면 지표 255,000개의 `$27,250`에 요청 `$4,396.40`이 더해져 월 `$31,646.40`이 됩니다.

고카디널리티 함정은 계산으로 보면 분명합니다. 지표 1개에 파드 100개 × 라우트 3개 × 테넌트 20개를 차원으로 달면 시리즈는 6,000개이고, 첫 구간 단가로 월 **`$1,800`**입니다. 같은 데이터를 OTel로 보내면 라벨이 붙은 데이터포인트의 바이트 합계로 과금되므로, 파드 이름 같은 라벨을 늘리면 비용이 완만하게 오르는 대신 시리즈 수 때문에 계단식으로 뛰지는 않습니다. 구조화 로깅과 메트릭 설계는 [구조화 로깅과 메트릭 실무 설계](/posts/structured-logging-and-metrics-design/)에서 이어집니다.

**EMF(Embedded Metric Format)**는 로그 이벤트 안에 `_aws` 블록을 넣어 보내면 CloudWatch가 메트릭을 꺼내 주는 방식입니다. `logs:PutLogEvents` 권한만 있으면 되고 `cloudwatch:PutMetricData`는 필요 없습니다. 비동기·최소 한 번 전달이라 중복 지표가 가끔 생길 수 있고, 이벤트 하나에 메트릭 정의는 100개까지, 타임스탬프는 과거 14일·미래 2시간 안이어야 합니다. 과금은 **로그 수집·저장과 차원 조합별 커스텀 메트릭**(비용 탐색기의 `MetricStorage:AWS/Logs-EMF`)이 함께 붙습니다. Essentials에서는 EMF가 지원되지 않습니다. 메트릭 필터(`MetricStorage:AWS/CloudWatchLogs`)도 같은 구조이고 로그 그룹당 100개까지입니다.

```json
{
  "_aws": {
    "Timestamp": 1798765200000,
    "CloudWatchMetrics": [
      {
        "Namespace": "OrdersApi",
        "Dimensions": [["Service", "Env", "Route"]],
        "Metrics": [{ "Name": "RequestLatency", "Unit": "Milliseconds", "StorageResolution": 60 }]
      }
    ]
  },
  "Service": "orders-api",
  "Env": "prod",
  "Route": "POST /orders",
  "RequestLatency": 142
}
```

위 예시에서 `requestId`나 `userId`를 차원에 넣지 않은 것이 핵심입니다. 넣는 순간 차원 조합 수가 요청 수만큼 늘어납니다. EMF로 추출에 실패한 이벤트는 `AWS/Logs` 네임스페이스의 지표로 확인합니다.

### 3.3 OTel 메트릭 — GB 과금, 시리즈 수 무관, 15개월 보관

OTel 메트릭은 **비압축 OTLP 페이로드 크기**로 `$0.50`/GB를 과금하고, **15개월 보관**이 포함되며, 시리즈 수·API 호출·별도 보관 요금이 없습니다. 라벨은 데이터포인트당 최대 150개까지 붙습니다. 속성이 10~15개인 일반적인 데이터포인트 하나가 **300~600바이트**이므로, 100만 데이터포인트가 대략 0.3~0.6 GB입니다. 같은 볼륨이면 Classic 커스텀 메트릭보다 대개 싸지만, **내보내는 주기를 절반으로 줄이면 볼륨이 대략 두 배**가 되므로 60초 간격이 기준입니다.

- 엔드포인트: `https://monitoring.{region}.amazonaws.com/v1/metrics` (예: 서울 `monitoring.ap-northeast-2.amazonaws.com`)
- 인증: AWS SigV4(서비스 이름 `monitoring`, `cloudwatch:PutMetricData` 권한) 또는 베어러 토큰. 인터넷 없는 VPC는 인터페이스 VPC 엔드포인트 `com.amazonaws.{region}.monitoring`을 씁니다.
- 첫 데이터는 보통 1~2분 뒤 Query Studio에 보입니다. 히스토그램은 네이티브로 저장되어 `_bucket`·`le` 라벨 없이 메트릭 이름으로 바로 `histogram_quantile`을 씁니다.
- 조회: 콘솔(Query Studio·대시보드)의 PromQL은 무료, **PromQL API는 스캔한 샘플 100만 개당 `$0.01`**입니다. 샘플은 특정 시점의 한 시리즈 값 하나입니다. **PromQL 알람은 기본 알람 요금에 평가마다 스캔 샘플 요금이 더해집니다.**
- **벤디드 메트릭 보강**: EC2·RDS·ELB 같은 AWS 지표를 OTel 형식으로 바꾸고 리소스 태그·계정 메타데이터를 붙여 PromQL로 함께 조회하는 기능도 `$0.50`/GB입니다. 태그가 많을수록 바이트가 커집니다.
- EKS Container Insights의 OTel 수집은 30초 세분화·라벨 150개까지로 `$0.08`/GB이고 API·저장·시리즈 요금이 없습니다. EKS 쪽 구성은 [AWS EKS 실무 설계](/posts/aws-eks-auto-mode-pod-identity-access-entries-design/)와 함께 보십시오.

```yaml
receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 0.0.0.0:4317
      http:
        endpoint: 0.0.0.0:4318
processors:
  batch:
    send_batch_size: 200
    timeout: 10s
exporters:
  otlphttp:
    metrics_endpoint: https://monitoring.ap-northeast-2.amazonaws.com/v1/metrics
    auth:
      authenticator: sigv4auth
extensions:
  sigv4auth:
    service: monitoring
    region: ap-northeast-2
service:
  extensions: [sigv4auth]
  pipelines:
    metrics:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlphttp]
```

`sigv4auth` 인증자는 OpenTelemetry Collector의 AWS 인증 컴포넌트(`awsauth`)에서 제공합니다. Spring Boot·Micrometer에서 보낸다면 OTLP 레지스트리를 등록하고 `management.otlp.metrics.export.url`을 같은 엔드포인트로 지정하면 되며, 인증은 기본 AWS 자격 증명 체인을 따릅니다. 트레이스 쪽 설정은 [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)에서 다뤘습니다.

```promql
# 라우트별 초당 요청 수
sum by (route) (rate(http_server_request_duration_seconds_count[5m]))

# p95 지연 — 네이티브 히스토그램이라 _bucket·le 없이 바로 계산
histogram_quantile(0.95, sum by (service) (rate(http_server_request_duration_seconds[5m])))

# 5xx 비율
sum(rate(http_server_request_duration_seconds_count{http_response_status_code=~"5.."}[5m]))
  / sum(rate(http_server_request_duration_seconds_count[5m]))
```

### 3.4 Metric Streams — 밖으로 밀어내는 메트릭

CloudWatch 밖(데이터 레이크·관측 도구)으로 지표를 실시간 전달하는 기능입니다. Firehose 전송 스트림으로 밀고, 형식은 **JSON·OpenTelemetry 1.0.0·OpenTelemetry 0.7.0** 중 고릅니다. 0.7.0과 1.0.0은 속성 인코딩(`StringKeyValue` vs `KeyValue`)이 달라 파서를 다시 만들어야 합니다.

- 스트림마다 필터를 **최대 1,000개**까지 넣을 수 있고, 포함(`Include`)과 제외(`Exclude`)를 섞지 못합니다. 스트림을 만든 뒤 조건에 맞는 새 메트릭이 생기면 자동으로 포함됩니다. 스트림 수·업데이트 수 제한은 없습니다.
- 항상 `Minimum`·`Maximum`·`SampleCount`·`Sum` 4개 통계를 보냅니다. 추가 통계는 스트림당 최대 100개 메트릭에 각 20개까지 지정할 수 있고, 요청한 통계 5개마다 메트릭 업데이트 1건으로 더 청구됩니다. OTel 형식에서는 `p90`·`p99` 같은 백분위만 추가할 수 있습니다.
- 요금은 **1,000 메트릭 업데이트당 `$0.003`**에 Firehose 요금(수집, 필요하면 Parquet 변환·교차 리전 전송)이 더해집니다. 10,000 업데이트/분이면 월 4억 3,200만 건으로 `$1,296`입니다.
- 단, PromQL 계열 알람·조회는 CloudWatch 안에서 OTel 메트릭으로 하는 것이 정석이고, Metric Streams는 외부 저장소로의 실시간 복제용으로 이해하는 편이 좋습니다.

```bash
aws cloudwatch put-metric-stream \
  --name prod-ec2-metrics \
  --firehose-arn arn:aws:firehose:ap-northeast-2:111122223333:deliverystream/obs-metrics \
  --role-arn arn:aws:iam::111122223333:role/CWStreamRole \
  --output-format opentelemetry1.0 \
  --include-filters Namespace=AWS/EC2
```

### 3.5 메트릭 경로 선택 flowchart

```mermaid
flowchart TB
  Q{"새 워크로드이고 PromQL인가"} -->|"예"| O["OTel 메트릭 (OTLP·PromQL)"]
  Q -->|"아니오"| Q2{"AWS 지표를 외부로 보내는가"}
  Q2 -->|"예"| MS["Metric Streams + Firehose"]
  Q2 -->|"아니오"| Q3{"로그에서 메트릭을 뽑는가"}
  Q3 -->|"예"| EMF["EMF (Standard 클래스)"]
  Q3 -->|"아니오"| CL["Classic PutMetricData"]
```

## 4. 알람 — M-of-N, 결측 데이터, 벽시계 창·워밍업, 복합, 이상 탐지

### 4.1 평가 설정 — Period, Evaluation Periods, Datapoints to Alarm

알람은 `Period`마다 데이터포인트를 하나 만들고, 최근 **Evaluation Periods(N)** 개 중 **Datapoints to Alarm(M)** 개가 기준을 넘으면 `ALARM`이 됩니다. M과 N이 다르면 이른바 **M-of-N** 알람이고, 넘는 데이터포인트가 연속이 아니어도 됩니다. 예를 들어 `Period` 1분, N 5, M 3이면 5분 평가 구간에서 3분만 넘어도 울립니다.

| 설정 | 의미 |
|---|---|
| Period | 데이터포인트 하나의 길이. 고해상도는 10·20·30초, 표준은 60초부터 |
| Evaluation Periods(N) | 평가할 최근 데이터포인트 수 |
| Datapoints to Alarm(M) | 그중 기준을 넘어야 하는 수. 연속일 필요 없음 |
| 평가 구간 | Period × N |
| 고해상도 요금 | Period가 60초 미만이면 알람 메트릭당 `$0.30`(표준은 `$0.10`) |

M-of-N은 순간 스파이크와 일시 결측을 걸러 주는 가장 값싼 방법입니다. 5분에 3번 중 2번 넘을 때만 울리게 하면 배포 직후 한 번 튀는 값이나 한 번의 수집 실패로 온콜이 깨지지 않습니다. 해상도를 10초로 낮추면 탐지가 빨라지지만 요금이 3배가 되고, 고해상도 알람은 벽시계 평가 창을 쓸 수 없습니다.

### 4.2 결측 데이터 처리 — 기본값 `missing`이 만드는 조용한 실패

모니터링이 멈추거나 지표가 원래 간헐적으로만 올 때, 알람은 네 가지 방식 중 하나로 결측을 해석합니다. 기본값은 `missing`입니다.

| 설정 | 결측을 어떻게 보나 | 어울리는 지표 |
|---|---|---|
| `missing`(기본) | 평가 범위가 전부 결측이면 `INSUFFICIENT_DATA` | 상태만 보는 알람. EC2 지표 알람에 권장 |
| `notBreaching` | 정상(임계값 안)으로 봄 | 오류가 날 때만 데이터가 생기는 지표(예: DynamoDB `ThrottledRequests`) |
| `breaching` | 기준 초과로 봄 | 계속 보고해야 하는 지표. 롤백 알람처럼 침묵이 곧 장애일 때 |
| `ignore` | 현재 알람 상태를 유지 | `AWS/DynamoDB` 네임스페이스 알람의 기본값 |

동작을 정확히 알면 함정이 보입니다. 기본 슬라이딩 창 알람은 N개보다 **더 넓은 평가 범위**에서 데이터를 가져와 결측을 뒤쪽 데이터로 메웁니다. 범위 안의 실제 데이터가 N개 이상이면 결측 처리 설정은 쓰이지 않고, 부족할 때만 최소한으로 채웁니다. 또 가장 오래된 넘침 데이터포인트가 M만큼 오래됐고 그 뒤가 모두 넘침 또는 결측이면, 실제 데이터가 M개보다 적어도 `ALARM`으로 갑니다. 지표가 멈춘 직후에는 마지막 구간을 반복 평가해 알람이 다시 울릴 수 있으므로 Period를 짧게 두는 편이 낫습니다. EC2처럼 드물게 결측이 생기는 지표는 AWS도 `missing`으로 두고 `ALARM` 상태에서만 동작하도록 권합니다.

2026년 8~9월에는 **워밍업 기간**(`WarmUpConfiguration`)이 추가됐습니다. 새 서비스와 알람을 CI/CD에서 함께 만들면 지표가 아직 안 올라온 동안 결측 설정이 곧바로 평가되어 알림이 터지는데, 이를 막습니다. 1~2,880분(2일)을 지정하면 그동안 알람은 `INSUFFICIENT_DATA`, 평가 상태는 `IN_WARM_UP`으로 남고 액션을 실행하지 않습니다. 기본 동작은 평가 창이 데이터로 차는 즉시 워밍업을 끝내는 것이고, `OnlyStartEvaluatingAfterWarmUpPeriodEnds`를 `true`로 두면 정해진 시간을 꽉 채웁니다. 메트릭 알람과 로그 알람 모두에서 쓸 수 있고 추가 요금은 없습니다.

```bash
aws cloudwatch put-metric-alarm \
  --alarm-name orders-5xx-high \
  --namespace OrdersApi --metric-name Http5xx --statistic Sum \
  --period 60 --evaluation-periods 5 --datapoints-to-alarm 3 \
  --threshold 10 --comparison-operator GreaterThanThreshold \
  --treat-missing-data breaching \
  --warm-up-configuration '{"WarmUpPeriodDurationInMinutes":60,"OnlyStartEvaluatingAfterWarmUpPeriodEnds":false}' \
  --alarm-actions arn:aws:sns:ap-northeast-2:111122223333:ops-alerts
```

### 4.3 슬라이딩 창 vs 벽시계 창(2026년 7~8월)

`PutMetricAlarm`의 `EvaluationWindow`로 평가 창의 경계를 고릅니다. 기본은 `SlidingWindow`이고, 2026년 7월(What's New 8월 7일)에 `WallClockWindow`가 추가됐습니다. 벽시계 창은 매시간 정각, 자정, 주 시작(월요일 00:00)처럼 **달력 경계에 맞춰** 창을 자릅니다. 시간대는 IANA 식별자(`Asia/Seoul`, `America/New_York`)나 UTC 오프셋(5분 배수)으로 지정하고, 생략하면 UTC이며, IANA 시간대는 서머타임 전환을 자동으로 처리합니다.

| 항목 | SlidingWindow(기본) | WallClockWindow |
|---|---|---|
| 창의 경계 | 평가할 때마다 굴러감 | 1분·5분·1시간·1일·1주 경계에 정렬 |
| 세밀도 제한 | 없음 | 1분·5분·1시간·1일·1주만. 고해상도·복합·PromQL 알람 불가 |
| 탐지 시점 | 넘치자마자 | 해당 기간이 **끝난 뒤** 반영 |
| 어울리는 곳 | 성능·지연·자동 확장 | 일간 백업·배치·주간 리포트·컴플라이언스 |

예를 들어 매일 밤 백업 알람을 슬라이딩 창으로 두면, 백업이 하루 30분씩 늦어지는 순간 24시간 창이 비어 `ALARM`이 울립니다. 벽시계 창은 하루하루를 독립으로 평가하므로 이 오탐이 사라집니다. 대신 기간이 끝나야 값을 보므로 **자동 확장 알람에는 쓰지 말라고** 문서가 권합니다. 평가 빈도 자체는 슬라이딩과 같습니다(1시간 창이면 매분 평가하되 가장 최근에 끝난 정시를 봄). Metrics Insights 알람은 3시간 상한에서 한 주기를 더 예약하므로 벽시계 창이면 평가 주기가 하나 줄어듭니다.

### 4.4 복합 알람 — AND·OR·NOT·AT_LEAST

복합 알람은 다른 알람들의 상태를 불리언 식으로 묶어 서비스 단위 건강 상태를 만듭니다. 식에는 `ALARM()`·`OK()`·`INSUFFICIENT_DATA()`·`TRUE`·`FALSE`, 연산자 `AND`·`OR`·`NOT`, 그리고 2025년 11월 11일 추가된 **`AT_LEAST`** 함수를 씁니다. `AT_LEAST(M, STATE_CONDITION, (alarm1, alarm2, ...))`에서 M은 개수나 백분율(`50%`)이고 상태는 `ALARM`·`OK`·`INSUFFICIENT_DATA` 또는 `NOT ...`입니다.

- 복합 알람 하나에 하위 알람 **최대 100개**, 알람 하나를 참조하는 복합 알람은 **최대 150개**입니다. 식 요소는 500개, 식 길이는 10,240자까지입니다.
- 하위 알람은 반드시 같은 계정·같은 리전이어야 합니다. 교차 계정 관측 모니터링 계정의 복합 알람만 예외적으로 다른 소스 계정의 지표를 보는 하위 알람을 가질 수 있습니다.
- 복합 알람이 할 수 있는 액션은 **SNS 알림, Lambda 호출, Systems Manager OpsCenter OpsItem, Incident Manager 인시던트** 네 가지뿐입니다. EC2 중지·자동 확장 액션은 붙일 수 없습니다.
- 노이즈를 줄이는 정석은 **하위 알람에는 액션을 달지 않고** 복합 알람에만 온콜 액션을 다는 것입니다. 요금은 복합 알람 하나에 월 `$0.50`이고 하위 알람은 각자 요금이 붙습니다. AWS 예시로 표준 알람 4개 + 복합 1개는 `$0.40 + $0.50 = $0.90`입니다.

```bash
aws cloudwatch put-composite-alarm \
  --alarm-name orders-service-down \
  --alarm-rule 'AT_LEAST(2, ALARM, (orders-az1-5xx, orders-az2-5xx, orders-az3-5xx)) AND NOT ALARM(deploy-in-progress)' \
  --alarm-actions arn:aws:sns:ap-northeast-2:111122223333:oncall-pager
```

위 식은 가용 영역 3개 중 2개 이상에서 5xx 알람이 울리고 배포 중이 아닐 때만 서비스 장애로 판정합니다. 알림을 서비스·팀 단위로 접는 방법과 SLO 기반의 다중 창 다중 번레이트 알람은 [SLO와 알림 실무 설계](/posts/slo-alerting-burn-rate-alertmanager-design/)에서 더 다뤘습니다.

### 4.5 이상 탐지 — 두 주기 학습과 밴드 폭

정적 임계값을 정하기 어려운 지표에는 **이상 탐지**를 씁니다. CloudWatch가 지표의 과거 데이터로 시간대별·요일별 패턴을 학습해 "정상 범위" 밴드를 만들고, 알람은 값이 밴드 위·아래 또는 양쪽을 벗어날 때 울립니다.

- 학습에는 최근 **2주** 데이터를 쓰지만, 데이터가 2주가 안 돼도 켤 수 있습니다. 기존 모델의 밴드는 최대 15분, 새 모델의 밴드는 최대 **3시간** 뒤에 그려지고, 학습이 진행되며 정확해집니다.
- 밴드 폭은 `ANOMALY_DETECTION_BAND(m1, 2)`의 두 번째 인자(표준편차 배수)이고 기본값은 2입니다. 숫자는 소수여도 됩니다. 통계(`Average` 등)마다 모델이 따로 만들어집니다.
- 이상 탐지 알람의 Period는 **1분 이상**이어야 합니다. 운영 이벤트(배포·장애·휴일) 기간은 모델 학습에서 제외할 수 있고, 서머타임이 있는 시간대는 모델 시간대로 지정합니다.
- 갑자기 수준이 바뀌면 모델이 적응하는 데 보통 수 시간이 걸리고 그동안 오탐이 날 수 있습니다. 트래픽이 급증한 뒤라면 밴드 폭을 넓히거나 제외 기간으로 잡아 주는 것이 좋습니다.
- 과금은 지표 1개 + 위·아래 밴드 2개, 즉 표준 알람 **3개분 `$0.30`**입니다.

```bash
aws cloudwatch put-anomaly-detector --single-metric-anomaly-detector \
  '{"Namespace":"OrdersApi","MetricName":"RequestLatency","Stat":"p95"}'

aws cloudwatch put-metric-alarm --alarm-name orders-latency-anomaly \
  --comparison-operator LessThanLowerOrGreaterThanUpperThreshold \
  --evaluation-periods 2 --datapoints-to-alarm 2 --threshold-metric-id ad1 \
  --metrics '[
    {"Id":"m1","MetricStat":{"Metric":{"Namespace":"OrdersApi","MetricName":"RequestLatency"},"Period":300,"Stat":"p95"},"ReturnData":true},
    {"Id":"ad1","Expression":"ANOMALY_DETECTION_BAND(m1, 3)","ReturnData":true}
  ]' \
  --alarm-actions arn:aws:sns:ap-northeast-2:111122223333:ops-alerts
```

### 4.6 알람 요금과 설계 flowchart

| 알람 유형 | 요금(us-east-1, 월) |
|---|---|
| 표준 해상도 메트릭 알람 | 알람 메트릭당 `$0.10` |
| 고해상도(60초 미만) | 알람 메트릭당 `$0.30` |
| 복합 알람 | 알람당 `$0.50` |
| 이상 탐지 알람 | 메트릭 3개분(표준 `$0.30`) |
| 로그 쿼리 알람 | 기본 알람 + 스캔 `$0.005`/GB |
| PromQL 알람 | 기본 알람 + 스캔 샘플 100만 개당 `$0.01` |
| Metrics Insights 알람 | 기본 알람 + 분석된 지표 수만큼 |
| 무료 티어 | 표준 알람 메트릭 10개(메트릭을 직접 나열하는 알람만) |

```mermaid
flowchart TB
  A["지표가 있다"] --> B{"미리 아는 임계값인가"}
  B -->|"예"| C{"달력 경계가 중요한가"}
  C -->|"예"| D["WallClockWindow + 결측 설정"]
  C -->|"아니오"| E["M-of-N + TreatMissingData"]
  B -->|"아니오"| F["이상 탐지 밴드 알람"]
  E --> G{"알람을 묶어 노이즈를 줄이나"}
  F --> G
  D --> G
  G -->|"예"| H["복합 알람 (AT_LEAST·NOT)"]
  G -->|"아니오"| I["개별 알람 → SNS"]
  H --> J["SNS → 온콜"]
```

## 5. 애플리케이션 관측 — Transaction Search, Application Signals, CloudWatch Omni

### 5.1 Transaction Search — 모든 스팬을 로그로

Transaction Search는 X-Ray로 들어온 **모든 스팬**을 `aws/spans` 로그 그룹에 구조화 로그(OTel 시맨틱 컨벤션, W3C 트레이스 ID)로 적재합니다. 헤드 샘플링만 100%로 두면 모든 요청의 스팬을 남기고, 로그이므로 스팬 속성·이벤트까지 Logs Insights로 검색·집계합니다. 트레이스 하나는 **최대 10,000개 스팬**까지 시각화합니다.

- 인덱싱: 적재한 스팬의 **1%가 무료**로 X-Ray 트레이스 요약으로 인덱싱되고, 그 이상이면 인덱싱된 스팬 100만 개당 `$0.75`입니다. 비율은 `aws xray update-indexing-rule --name "Default" --rule '{"Probabilistic": {"DesiredSamplingPercentage": 5}}'`로 올립니다(계정 전체 규칙).
- 적재 요금: 스팬 데이터 `$0.35`/GB(첫 10 TB), 다음 20 TB `$0.20`/GB, 30 TB 초과 `$0.15`/GB. 스팬으로 들어온 로그에는 별도 로그 수집 요금이 붙지 않습니다. 무료 체험은 계정당 3개월 또는 100 GB·인덱싱 스팬 100만 개 중 먼저 닿는 쪽까지입니다.
- OTLP 트레이스 엔드포인트는 `https://xray.{region}.amazonaws.com/v1/traces`입니다. 요청당 스팬 10,000개, 요청 크기 비압축 20 MB(일부 리전 5 MB), 스팬 시각은 미래 2시간·과거 14일 안이어야 합니다.
- `aws/spans`에서는 메트릭 필터, 구독, 로그 이상 탐지, Contributor Insights를 쓸 수 있지만 `PutLogEvents`로 스팬을 직접 넣거나 스팬 데이터를 가공·보강하는 것은 안 됩니다.
- Transaction Search를 켜면 스팬이 검색에 보이기까지 **약 10분**이 걸립니다. `aws/spans`는 기본 암호화되고, 고객 관리 KMS 키는 그룹이 없을 때만 자동 적용되므로, 이미 있으면 활성화 후 로그 그룹에 키를 연결해야 합니다.

### 5.2 Application Signals — 골든 시그널과 SLO

Application Signals는 CloudWatch Agent·ADOT 자동 계측으로 서비스의 골든 시그널(지연, 오류, 처리량, 포화), 의존성 맵, SLO를 만듭니다. 스팬 기반 모드와 시그널(요청·SLO) 기반 모드의 과금이 다릅니다.

| 항목 | 요금(us-east-1) |
|---|---|
| Application Signals(골든 시그널·SLO) | 시그널 100만 개당 첫 1억 개 `$1.50`, 다음 9억 개 `$0.75`, 10억 초과 `$0.30` |
| Transaction Search 포함 모드(모든 스팬) | 스팬 `$0.35`/GB부터(구간별) |
| SLO 신호 | SLO마다 SLI 기간당 시그널 2개(1분 SLO면 분당 2개) |
| 기본 X-Ray 샘플링 | Application Signals 적용 시 5% |
| 무료 체험 | 3개월 또는 100 GB·시그널 1억 개 |

SLO 요금을 계산할 때 "SLO 하나"가 아니라 **SLI 기간마다 2개**가 붙는 점을 잊기 쉽습니다. 1분 SLI SLO 10개면 월 `10 × 2 × 43,800분 / 1분 = 876,000` 시그널이 SLO만으로 생깁니다. AWS 예시(분당 인바운드 25,000건 + 아웃바운드 의존성 2건 = 월 32억 8,500만 시그널)는 시그널 요금만 `$1,510.84`입니다.

### 5.3 CloudWatch Omni — 콘솔 밖의 AI 관측 환경(2026년 9월 23일 정식 출시)

**CloudWatch Omni**는 CloudWatch의 진화형으로, 애플리케이션과 AI 에이전트를 함께 관측하는 AI 기반 환경입니다. OpenTelemetry를 기반으로 하며, 두 가지 표면으로 제공됩니다.

- **독립 웹 UI**: 조직 전용 URL로 열고 SSO로 로그인합니다. AWS Management Console 밖에서 동작하며 콘솔이 필요 없습니다.
- **IDE 확장**: VS Code, Cursor, Kiro용 무료 확장입니다. 에이전트를 로컬에서 계측·디버그·평가할 수 있고, **로컬 모드는 AWS 계정이 필요 없습니다**(모델 자격 증명은 별도). 클라우드에 연결하면 로컬 트레이스와 운영 트레이스를 나란히 조회합니다.

기능적으로는 ① 스페이스를 만들어 여러 AWS 계정·리전과 다른 클라우드(Azure, GCP)의 텔레메트리를 한곳에서 보고(데이터는 선택한 리전에 저장), ② 서비스·의존성 토폴로지와 골든 지표(RED)를 자동 발견하고, ③ 채팅·자연어·클릭·Agent Toolkit for AWS 어느 쪽으로도 조회하며, ④ 근본 원인 조사는 **AWS DevOps Agent**가 돕습니다. ⑤ 에이전트 관측은 평가 주도(eval-driven) 워크플로를 갖춰 LangGraph, CrewAI, OpenAI Agents SDK, Vercel AI SDK, Strands를 지원하고, 정확성·일관성·검색 품질·도구 선택 같은 **17개 기본 평가자**로 점수를 매기고, 프롬프트 버전 비교·운영 트레이스에서 데이터셋 만들기·실험·회귀 감지를 합니다.

리전은 처음에 us-east-1·us-west-2·eu-west-1 세 곳이었고, **2026년 10월 19일 8개 리전이 추가**돼 현재 12개 리전입니다(오하이오, 캐나다 중부, 상파울루, 뭄바이, 싱가포르, 시드니, 도쿄, 프랑크푸르트, 런던 포함). **서울 리전은 아직 없습니다.** 다른 리전의 텔레메트리는 지원 리전 스페이스로 중앙화할 수 있습니다. Observations는 프리뷰이며 위 12개 리전에서 제공됩니다.

요금은 수집·저장은 기존 CloudWatch 요금 그대로이고, 분석에서만 추가 과금이 생깁니다.

| 차원 | 요금 |
|---|---|
| 수집 | 기존 CloudWatch 요금(앱 로그 `$0.50`/GB, OTel 메트릭 `$0.50`/GB, 스팬 `$0.35`/GB부터, 벤디드 로그 구간) |
| 저장 | 압축 바이트 기준, Intelligent Tiering 시 `$0.030`·`$0.018`·`$0.006`/GB-월 |
| 로그·트레이스 쿼리 | `$0.005`/GB 스캔. 월간 **로그+스팬 수집량의 5배**까지 무료 |
| PromQL | Omni UI는 무료, API는 샘플 100만 개당 `$0.01` |
| 대시보드·알림·조사 에이전트 | 쿼터 안에서 포함 |
| 에이전트 평가 | Amazon Bedrock AgentCore Evaluations 요금 |
| 무료 체험 | `$1,000` 크레딧 30일, OTLP(OTel) 수집에만 적용, 조직당 최대 10개 계정 |

쿼리 무료 한도는 **지불자 계정 아래 모든 계정의 로그·스팬 수집량을 합산**해 5배로 계산하고, 메트릭과 중앙화 복사본은 한도에 포함되지 않습니다. 10 TB 로그 + 2 TB 스팬이면 월 60 TB까지 쿼리가 무료입니다. AWS 예시(앱 로그 3 TB + OTel 메트릭 1 TB + 스팬 1 TB, 한 달 보관)는 `$1,500 + $500 + $350 + $18 + $25 = $2,393`입니다.

### 5.4 무엇을 언제 쓰나

| 필요한 것 | 도구 |
|---|---|
| 모든 스팬을 로그처럼 검색하고 트레이스 10,000개까지 보기 | Transaction Search(`aws/spans`) |
| 서비스 골든 시그널·SLO·의존성 맵을 자동으로 | Application Signals |
| 앱·에이전트를 토폴로지·채팅·평가로 함께 관측 | CloudWatch Omni |
| 에이전트 응답 품질을 점수로 비교·회귀 감지 | Omni 평가자(+ AgentCore Evaluations 과금) |

```mermaid
sequenceDiagram
  participant App as OTel SDK·Collector
  participant CW as CloudWatch
  participant TS as Transaction Search·Signals
  participant OM as CloudWatch Omni
  App->>CW: OTLP metrics /v1/metrics
  App->>CW: OTLP logs
  App->>TS: OTLP traces (X-Ray 엔드포인트)
  TS->>CW: aws/spans 로그 그룹 적재
  CW->>OM: 같은 텔레메트리 (복사 없음)
  OM->>OM: 토폴로지·골든 지표·평가
  OM-->>App: 조사 결과·평가 점수
```

## 6. 안티패턴·진단 명령·트러블슈팅·체크리스트

### 6.1 2026년에 자주 보는 안티패턴

- **Essentials를 업무 로그 전체에 일괄 적용**: 메트릭 필터·구독 필터·필드 인덱스·Live Tail·EMF가 빠져 알람을 못 만들고, 클래스는 되돌릴 수 없습니다. 사후 조사용 로그와 디버그 로그에만 씁니다.
- **보존 정책 없는 로그 그룹**: 기본이 Never Expire입니다. create-log-group 코드에 보존을 넣고 계정 정책으로 누락을 막습니다.
- **인덱스 없이 수십 TB를 `filter`로 훑기**: 동등 비교 필드 20개를 인덱스로 만들고 `filterIndex`로 조회합니다. `filter`는 인덱스가 없는 그룹도 전부 스캔합니다.
- **과거 로그도 인덱싱될 거라는 기대**: 정책 생성 이후 수집분만, 30일 동안만 인덱싱됩니다.
- **대소문자가 다른 필드명 인덱스**: `requestId`를 인덱싱했는데 로그는 `RequestId`이면 아무 효과가 없습니다.
- **Classic 메트릭 차원에 요청 ID·사용자 ID 넣기**: 차원 조합마다 월 `$0.30`이 붙어 비용이 폭발합니다. OTel이어도 라벨 카디널리티는 절제합니다.
- **`PutMetricData` 단가를 `$0.01/M` 문구만 믿기**: Price List API와 계산 예시는 1,000건당 `$0.01`입니다. 요금 페이지 본문이 서로 다르니 Price List를 기준으로 봅니다.
- **Essentials에 EMF·메트릭 필터를 기대**: 지원되지 않습니다. EMF는 로그 수집·저장과 차원 조합별 커스텀 메트릭을 양쪽으로 과금합니다.
- **결측 기본값(`missing`)으로 오류성 지표 알람**: 데이터가 없으면 `INSUFFICIENT_DATA`로만 남아 알림이 안 갑니다. 이벤트성 지표는 `notBreaching`이 맞습니다.
- **워밍업 없는 신규 서비스 알람**: 배포 직후 결측으로 알림이 터집니다. `WarmUpConfiguration`을 CI/CD 템플릿에 넣습니다.
- **PromQL 알람도 콘솔처럼 공짜라 기대**: 평가마다 스캔 샘플 요금이 붙습니다. 무료는 콘솔·대시보드 조회뿐입니다.
- **Transaction Search를 켜고 인덱싱 비율을 방치**: 1% 초과 인덱싱은 100만 스팬당 `$0.75`이고 적재는 `$0.35`/GB부터입니다. 헤드 샘플링 100%와 함께 비용을 계산합니다.

### 6.2 진단 명령

```bash
# 로그 클래스·보존·저장량 한눈에
aws logs describe-log-groups \
  --query 'logGroups[].[logGroupName,logGroupClass,retentionInDays,storedBytes]' --output table

# 계정 정책과 저장 티어
aws logs describe-account-policies --policy-type RETENTION_POLICY
aws logs describe-index-policies --log-group-identifiers /app/orders
aws logs get-storage-tier-policy

# 알람 상태·이력
aws cloudwatch describe-alarms --state-value ALARM \
  --query 'MetricAlarms[].[AlarmName,StateReason]' --output table
aws cloudwatch describe-alarm-history --alarm-name orders-5xx-high \
  --history-item-type StateUpdate --max-items 10

# Transaction Search 인덱싱 규칙
aws xray get-indexing-rules

# 최근 Logs Insights 쿼리가 실제로 포함한 로그 그룹
aws logs list-log-groups-for-query --query-id "$QUERY_ID"
```

### 6.3 증상별 트러블슈팅

| 증상 | 원인 | 조치 |
|---|---|---|
| Essentials 그룹에서 `GetLogEvents`가 실패 | 클래스가 지원하지 않는 API | Logs Insights QL·PPL·SQL로 조회 |
| Essentials에서 메트릭 필터를 못 만듦 | 미지원 기능 | Standard 새 그룹으로 이전하거나 앱에서 OTel·EMF로 직접 게시 |
| 인덱스를 만들었는데 `filterIndex` 결과가 없음 | 정책 이전 데이터, 대소문자 불일치, Essentials | 정책 이후 수집분만 인덱싱됨. 필드명 정확히, 클래스 확인 |
| `filterIndex`가 일부 로그 그룹을 놓침 | 한 쿼리 15,000개 상한 | 접두사 5개로 좁히거나 쿼리 분할, `ListLogGroupsForQuery` 확인 |
| 보존이 계정 정책과 다름 | 계정 정책이 그룹 설정을 덮음, 적용 24시간 지연 | `dryRun`으로 미리 확인, `retentionPolicyName` 조회 |
| 저장비가 예상보다 큼 | Intelligent Tiering 미설정, 조회로 Standard 승격 반복 | `put-storage-tier-policy`, `StoredBytes`의 `StorageType` 확인 |
| 알람이 계속 `INSUFFICIENT_DATA` | 결측 + 기본 `missing`, 워밍업 중 | `TreatMissingData` 조정, 평가 상태 `IN_WARM_UP` 확인 |
| 알람이 늦게 울림 | `WallClockWindow`는 기간이 끝나야 반영 | 실시간 탐지는 슬라이딩 창, 자동 확장에도 슬라이딩 |
| 복합 알람이 안 울림 | 다른 리전·계정, 하위 알람 상태, `AT_LEAST` 문법 | 같은 계정·리전 확인, `AT_LEAST(M, ALARM, (...))` 형식 점검 |
| 이상 탐지 알람이 급증 후 계속 울림 | 모델 적응에 수 시간, 새 밴드 최대 3시간 | 제외 기간 설정, 밴드 폭(표준편차 배수) 조정 |
| 커스텀 메트릭 요금이 큼 | 차원 조합 폭발 | 차원 축소 또는 OTel로 전환, Cost Explorer `MetricMonitorUsage` 확인 |
| EMF 지표가 안 보임 | Essentials, 이벤트당 100개 초과, 타임스탬프 범위 밖 | Standard 확인, 페이로드 크기·차원 점검, `AWS/Logs` 실패 지표 확인 |
| Transaction Search에 스팬이 안 보임 | 활성화 직후 10분 대기, 인덱싱 비율 0 | 10분 뒤 재조회, `aws/spans`와 인덱싱 규칙 확인 |

### 6.4 실무 체크리스트 12항목

- [ ] 로그 그룹마다 클래스(Standard·Essentials·Delivery)를 근거와 함께 정하고 IaC에 고정했는가
- [ ] 생성 즉시 보존을 설정하고, 계정 수준 보존 정책을 `dryRun`으로 검토한 뒤 적용했는가
- [ ] 리전별로 Intelligent Tiering을 켜고 30일·90일 미접근 데이터의 저장 단가를 낮췄는가
- [ ] 자주 거르는 필드를 20개 이내 인덱스 정책(또는 계정 정책)으로 만들었는가
- [ ] 쿼리에 `filterIndex`, 시간 범위 축소, `limit any`를 적용하고 `estimate`로 스캔량을 확인하는가
- [ ] S3 Tables 연동이 필요하면 데이터 소스 연결, Lake Formation `SELECT`, KMS 키 정책을 확인했는가
- [ ] 신규 워크로드는 OTel(OTLP·PromQL)로 가고, 기존 Classic 통합의 지표 수·요청 수를 예산에 넣었는가
- [ ] EMF·메트릭 필터를 쓰는 로그 그룹이 Standard 클래스인가
- [ ] 알람마다 `TreatMissingData`, `WarmUpConfiguration`, M-of-N을 명시했는가
- [ ] 일간·주간 배치 알람은 `WallClockWindow`와 시간대를 지정했는가
- [ ] 복합 알람(`AT_LEAST`·`NOT`)으로 온콜 알림을 서비스 단위로 묶고, 하위 알람에는 액션을 달지 않았는가
- [ ] Transaction Search 인덱싱 비율·샘플링, Application Signals·Omni 도입 여부를 비용 견적으로 확인했는가

### 6.5 마무리

2026년의 CloudWatch는 "로그를 모으고 지표로 알람을 건다"에서 "데이터 소스 단위로 로그를 관리하고, 오픈 표준 메트릭·스팬 위에서 알람과 AI 조사를 얹는다"로 넘어갔습니다. 바뀐 것이 많아 보이지만 실무에서 순서는 단순합니다. 먼저 로그 그룹의 클래스와 보존을 IaC로 못 박고, 인덱스와 스캔 범위로 조회비를 잡고, 새 메트릭은 OTel로 보내고, 알람에는 결측·워밍업·복합 규칙을 붙입니다. 그 위에서 Transaction Search와 Omni가 필요할 때 비용을 계산해 얹으면 됩니다.
