---
layout: post
title: "AWS S3 실무 설계와 비용 최적화 — 스토리지 클래스, Lifecycle, 조건부 쓰기, S3 Tables·Vectors까지"
summary: "S3 비용과 안전을 좌우하는 스토리지 클래스·Lifecycle 전환 함정(128KB 규칙, 최소 보관), 조건부 쓰기·삭제와 Bucket Keys, S3 Metadata·Tables V3·Vectors까지 공식 문서 기준으로 정리한 실무 설계 가이드입니다."
image: /img/og/aws-s3-storage-classes-lifecycle-security-optimization.png
image_alt: "AWS S3 실무 설계와 비용 최적화 — 스토리지 클래스, Lifecycle, 조건부 쓰기, S3 Tables·Vectors까지"
category: 개발
lang: ko
ref: aws-s3-storage-classes-lifecycle-security-optimization
---

<dl class="facts">
  <div><dt>전환 최소 크기</dt><dd class="long">128<small>KB</small></dd></div>
  <div><dt>Bucket Key 절감</dt><dd class="long">99<small>%</small></dd></div>
  <div><dt>인덱스당 벡터</dt><dd class="long">20<small>억</small></dd></div>
  <div><dt>Deep Archive</dt><dd class="long">180<small>일</small></dd></div>
</dl>

S3는 켜는 데 설정이 거의 필요 없습니다. 버킷을 만들고 `aws s3 cp`로 올리면 그 순간부터 11개의 9(99.999999999%) 내구성과 밀리초 지연을 얻습니다. 그래서 대부분의 팀이 스토리지 클래스를 "콘솔의 드롭다운 하나"로 생각합니다. 그런데 S3 청구서에서 예상 밖의 숫자가 나오는 자리는 저장 용량 한 줄이 아니라 그 옆의 줄들입니다. 7일 전에 끊긴 멀티파트 업로드의 파트가 몇 달째 저장 요금을 만들고, 100KB짜리 로그 수백만 개가 전환 요청 요금과 128KB 미만 기본 규칙에 걸리고, SSE-KMS 버킷에서 객체마다 KMS 호출이 발생하고, 두 워커가 같은 키에 동시에 써서 한쪽 결과가 경고 없이 덮입니다.

2024년에서 2026년 사이 S3의 바깥 조건도 많이 바뀌었습니다. 저장 클래스 전환의 기본값이 2024년 9월에 바뀌어 **128KB 미만 객체는 어떤 클래스로도 전환되지 않게** 됐고, 2024년 11월에는 `If-Match` 조건부 쓰기와 버킷 정책 강제 조건 키가 들어왔습니다. 2025년 9월 16일에는 일반 버킷에 **조건부 삭제**가 추가됐고, 같은 해 12월에는 벡터 저장·검색을 위한 **S3 Vectors**가 정식 출시됐습니다. 2026년 9월 30일에는 **S3 Tables가 Apache Iceberg V3 데이터 타입 전체**를 지원하면서 삭제 벡터와 행 단위 계보가 S3 안으로 들어왔습니다. 이 글은 2026년 12월 기준 공식 문서를 바탕으로 클래스 선택, Lifecycle, 조건부 요청, 암호화·Bucket Keys, 데이터·AI 기능, 운영 점검까지 실무 순서대로 정리합니다.

1. 스토리지 클래스 선택 — 8개 클래스, 최소 보관·최소 과금 크기, Intelligent-Tiering
2. Lifecycle 전환 함정 — 128KB 기본 규칙, 최소 보관 기간, 태그 재평가, 규칙 JSON
3. 조건부 쓰기와 조건부 삭제 — If-None-Match·If-Match, 상태 코드, 버킷 정책 강제, Java SDK v2
4. 보안과 암호화 — Block Public Access, SSE-KMS Bucket Keys, 키 정책·CloudTrail 변화
5. 데이터·AI 플랫폼 기능 — S3 Metadata, S3 Tables Iceberg V3, S3 Vectors 한도
6. 비용 함정·모니터링·진단, 체크리스트 12항목

## 1. 스토리지 클래스 선택 — 8개 클래스, 최소 보관·최소 과금 크기, Intelligent-Tiering

### 1.1 클래스별 최소 보관 기간과 최소 과금 크기

S3 저장 클래스는 크게 자주 읽는 데이터(Standard, Express One Zone), 패턴을 모르는 데이터(Intelligent-Tiering), 덜 읽는 데이터(Standard-IA, One Zone-IA), 장기 보관(Glacier Instant Retrieval, Glacier Flexible Retrieval, Glacier Deep Archive)으로 나뉩니다. 단가만 보고 고르면 안 되는 이유는 **최소 보관 기간, 최소 과금 크기, 메타데이터 오버헤드, 검색 요금**이 클래스마다 다르기 때문입니다.

| 클래스 | 최소 보관 | 최소 과금 크기 | 특징 |
|---|---|---|---|
| Standard | 없음 | 없음 | 기본 클래스. 3개 이상 AZ, 99.99% 가용성 설계(99.9% SLA) |
| Intelligent-Tiering | 없음 | 128 KB | 미접근 30일·90일 자동 이동. 128 KB 미만은 모니터링 안 함 |
| Express One Zone | 1시간 | 없음 | 디렉터리 버킷, 단일 AZ, 한 자릿수 ms, 최대 200만 요청/초 |
| Standard-IA | 30일 | 128 KB | 밀리초 읽기, GB당 검색 요금, 3개 이상 AZ |
| One Zone-IA | 30일 | 128 KB | 단일 AZ, Standard-IA보다 약 20% 저렴. 재생성 가능한 데이터 |
| Glacier Instant Retrieval | 90일 | 128 KB | 아카이브이면서 밀리초 읽기. 검색 요금 있음 |
| Glacier Flexible Retrieval | 90일 | 40 KB 메타데이터 | 분~시간 내 복원(1분~12시간), 32 KB 인덱스 추가 |
| Glacier Deep Archive | 180일 | 40 KB 메타데이터 | 12시간 내 복원, 가장 낮은 저장 단가 |

표의 두 열이 실제 청구서를 만듭니다. **Standard-IA·One Zone-IA·Glacier Instant Retrieval은 128KB보다 작은 객체도 128KB로 과금**하고, 최소 보관 기간 전에 삭제·덮어쓰기·다른 클래스로 전환하면 **남은 기간만큼 일할로 조기 삭제 요금**이 붙습니다. Glacier Flexible Retrieval과 Glacier Deep Archive는 객체마다 **8KB는 Standard 요율, 32KB는 해당 아카이브 요율**로 메타데이터가 추가 과금됩니다. 객체가 10KB인 로그 수백만 개를 Deep Archive로 보내면 저장하는 데이터보다 메타데이터 요금이 더 커질 수 있습니다.

리전별 가격은 다르므로 여기서는 us-east-1 공개 요금표(2026-12-14 게시본, 첫 50TB 구간)를 기준으로 감만 잡아 보겠습니다.

| 클래스 | 저장(GB-월) | 메모 |
|---|---|---|
| Standard | $0.023 | 자주 읽는 데이터의 기준선 |
| Intelligent-Tiering | Frequent $0.023 / IA $0.0125 / Archive Instant $0.004 | 1,000객체당 월 $0.0025 모니터링 요금 |
| Standard-IA | $0.0125 | GB당 검색 요금·최소 30일 |
| One Zone-IA | $0.01 | 단일 AZ |
| Glacier Instant Retrieval | $0.004 | 검색 $0.03/GB |
| Glacier Flexible Retrieval | $0.0036 | 복원 속도별 요금 |
| Glacier Deep Archive | $0.00099 | 최소 180일 |

단가 차이만 보면 100배가 넘지만, 청구서는 `저장 단가 × GB + 요청·전환·검색 요금 + 최소 보관·최소 크기 보정`의 합입니다. 그래서 "오래된 건 다 Glacier로" 가 아니라 **객체 수와 크기 분포를 먼저 보고** 클래스를 고릅니다.

### 1.2 Intelligent-Tiering의 접근 티어와 128KB 경계

S3 Intelligent-Tiering은 접근 패턴을 알 수 없거나 바뀌는 데이터에 쓰는 클래스입니다. 객체를 자동으로 아래 티어 사이에서 옮기고, 이동에 추가 요금이나 검색 요금이 없습니다.

| 티어 | 이동 조건 | 저장 단가(us-east-1) | 비고 |
|---|---|---|---|
| Frequent Access | 업로드·전환 직후의 기본 티어 | $0.023 | 128 KB 미만 객체는 항상 여기 |
| Infrequent Access | 연속 30일 미접근 | $0.0125 | 약 40% 절감, 읽으면 Frequent로 복귀 |
| Archive Instant Access | 연속 90일 미접근 | $0.004 | 약 68% 절감, 밀리초 읽기 유지 |
| Archive Access(선택) | 연속 90일 미접근 | $0.0036 | 비동기, `RestoreObject` 복원 필요 |
| Deep Archive Access(선택) | 연속 180일 미접근 | $0.00099 | 비동기, 최대 95% 절감 |

`PutBucketIntelligentTieringConfiguration`으로 Archive Access와 Deep Archive Access 티어를 활성화할 수 있고, 이 두 티어의 객체에는 Glacier Flexible Retrieval·Deep Archive와 같은 40KB 메타데이터 오버헤드가 붙습니다. **128KB 미만 객체는 모니터링 대상이 아니라 자동 티어링이 되지 않고 Frequent Access 요율로만 과금**되며, 모니터링 요금도 붙지 않습니다. 작은 객체가 대부분인 버킷이라면 Intelligent-Tiering을 켜도 절감이 거의 없습니다.

### 1.3 어떤 클래스를 고를지

```mermaid
flowchart TB
  A["객체 접근 패턴"] --> B{"한 달 안에<br/>다시 읽나?"}
  B -->|"예"| C["S3 Standard"]
  B -->|"아니오"| D{"패턴을<br/>예측할 수 있나?"}
  D -->|"아니오"| E["Intelligent-Tiering<br/>128KB 이상만"]
  D -->|"예"| F{"실시간 읽기가<br/>필요한가?"}
  F -->|"예"| G["Standard-IA · One Zone-IA"]
  F -->|"아니오"| H{"몇 시간 안에<br/>읽으면 되나?"}
  H -->|"예"| I["Glacier Flexible<br/>Retrieval"]
  H -->|"아니오"| J["Glacier Deep Archive"]
```

선택 기준을 정리하면 이렇습니다.

- **한 달 안에 여러 번 읽는다**: Standard. 요청 요금과 검색 요금이 없는 기준선입니다.
- **읽을지 말지 모르고, 객체가 128KB 이상이다**: Intelligent-Tiering. 수명주기 규칙 없이도 30일·90일 뒤 자동으로 내려갑니다.
- **30일 이상 보관하고 가끔 읽는다**: Standard-IA. 사본이라면 One Zone-IA, 단 **단일 AZ 손실을 견뎌야 하는 데이터는 Standard-IA**입니다.
- **아카이브지만 가끔 즉시 읽어야 한다**: Glacier Instant Retrieval. 검색 요금이 붙으므로 분기·연 단위로 읽는 데이터에 맞습니다.
- **복원에 몇 시간이 걸려도 된다**: Glacier Flexible Retrieval이나 Deep Archive. 객체가 작으면 40KB 메타데이터 오버헤드를 먼저 계산합니다.
- **지연에 민감한 핫 데이터**: Express One Zone(디렉터리 버킷). 일반 버킷과 같은 버킷에 섞을 수 없고 Lifecycle 전환도 지원하지 않습니다.

이 클래스 선택과 별개로, 읽은 데이터를 자주 돌려 쓰는 경로라면 캐시 계층을 앞에 두는 편이 낫습니다. CDN 캐시 설계는 [HTTP 캐싱·CDN 실무 설계](/posts/http-caching-cdn-design/)와 [Presigned URL 대용량 업로드 설계](/posts/presigned-url-file-upload-design/)에서 다뤘습니다. 이 글에서는 업로드·다운로드의 기본 Mechanics가 아니라 그 뒤에 남는 저장·비용·안전 문제에 집중합니다.

## 2. Lifecycle 전환 함정 — 128KB 기본 규칙, 최소 보관 기간, 태그 재평가, 규칙 JSON

### 2.1 2024년 9월에 바뀐 128KB 기본 규칙

Lifecycle 규칙으로 가장 많이 하는 실수가 "30일 뒤 Glacier로 보내기"를 붙였는데 작은 파일이 그대로 남아 있는 것입니다. 2024년 9월부터 S3 Lifecycle의 기본 동작은 **128KB보다 작은 객체를 어떤 스토리지 클래스로도 전환하지 않습니다**. 전환 요청은 객체당 과금이므로 작은 객체는 전환 비용이 절감액보다 커지기 때문입니다.

| 구분 | 2024-09 이전 동작 | 2024-09 이후 기본 |
|---|---|---|
| 128KB 미만 → Standard-IA·One Zone-IA·Glacier Instant | 전환 안 함 | 전환 안 함 |
| 128KB 미만 → Glacier Flexible·Deep Archive | 전환 허용 | **전환 안 함** |

이미 만들어 둔 구성은 규칙을 만들거나 수정하거나 삭제하기 전까지 예전 동작을 유지합니다. 기존 규칙을 건드리는 순간 새 기본값으로 바뀝니다. 예전처럼 작은 객체를 Glacier Flexible Retrieval·Deep Archive로 보내야 한다면 `PutBucketLifecycleConfiguration` 요청에 `x-amz-transition-default-minimum-object-size` 헤더를 써서 기본값을 되돌릴 수 있습니다. 반대로 특정 크기 이상만 전환하고 싶다면 규칙 필터에 `ObjectSizeGreaterThan`(또는 `ObjectSizeLessThan`)을 직접 넣습니다.

### 2.2 최소 보관 기간과 단일 규칙 제약

전환 규칙을 설계할 때 두 번째 함정은 최소 보관 기간입니다. 클래스마다 최소 보관 기간이 있고, 그 기간 전에 객체를 삭제·덮어쓰기·다른 클래스로 전환하면 **남은 기간의 일할 요금**이 청구됩니다. 이건 "삭제하면 요금이 멈춘다"는 직관과 어긋나므로, Lifecycle 일정 자체가 최소 보관 기간과 맞물려야 합니다.

또 하나, **하나의 Lifecycle 규칙 안에서 최소 보관 기간보다 짧은 간격으로 다음 클래스로 전환할 수 없습니다**. 공식 문서의 예가 명확합니다. Glacier Instant Retrieval(최소 90일)로 4일 만에 보내고, 20일 뒤 Glacier Deep Archive로 보내는 규칙은 만들 수 없습니다. 이 경우 Deep Archive 전환은 적어도 94일(90일 + 4일) 뒤여야 합니다. 규칙을 두 개로 쪼개면 만들 수는 있지만, 최소 보관 기간의 일할 요금은 그대로 냅니다.

```mermaid
flowchart TB
  A["Lifecycle 규칙 평가<br/>태그 필터는 하루 1회"] --> B{"객체 크기<br/>128KB 이상?"}
  B -->|"아니오"| X["기본은 전환 안 함<br/>ObjectSizeGreaterThan 필요"]
  B -->|"예"| C{"최소 보관 기간<br/>지났나?"}
  C -->|"아니오"| Y["일할 조기 삭제 요금<br/>+ 규칙 위반"]
  C -->|"예"| D["비동기 전환 실행"]
  D --> E["실행 시점 태그 재평가<br/>태그가 없으면 취소"]
```

### 2.3 지원되는 전환 경로

S3 Lifecycle 전환은 물줄기처럼 한 방향으로만 흐릅니다.

| 출발 클래스 | 전환 가능한 대상 |
|---|---|
| Standard | Standard-IA, Intelligent-Tiering, One Zone-IA, Glacier Instant, Glacier Flexible, Glacier Deep Archive |
| Standard-IA | Intelligent-Tiering, One Zone-IA, Glacier Instant, Glacier Flexible, Glacier Deep Archive |
| Intelligent-Tiering | Frequent·Infrequent → One Zone-IA, Glacier Instant, Glacier Flexible, Deep Archive. Archive Instant → Glacier Instant·Flexible·Deep Archive. Archive Access → Glacier Flexible·Deep Archive. Deep Archive Access → Glacier Deep Archive |
| One Zone-IA | Glacier Flexible, Glacier Deep Archive |
| Glacier Instant Retrieval | Glacier Flexible, Glacier Deep Archive |
| Glacier Flexible Retrieval | Glacier Deep Archive뿐 |
| Glacier Deep Archive | 없음(복원 후 복사로만 바꿈) |

One Zone-IA에서 Glacier Instant Retrieval로는 갈 수 없고, Glacier Flexible Retrieval에서 다른 클래스로 나가려면 복원한 임시 사본을 복사해 덮어써야 합니다. 버전 관리가 켜진 버킷에서는 복제 상태가 `Pending`이나 `Failed`인 객체를 전환할 수 없습니다.

### 2.4 태그 필터는 실행 시점에 다시 평가된다

태그 기반 전환 필터는 **하루 한 번** 평가되고, 일치한 객체는 비동기 대기열에 들어갑니다. 실행 시점에 S3가 **객체의 현재 태그를 다시 확인**하고, 트리거가 된 태그가 그때 없으면 전환을 진행하지 않습니다. 평가와 실행 사이의 시간이 일정하지 않으므로 **태그를 떼도 즉시 취소된다는 보장이 없습니다**. 전환을 막아야 한다면 규칙을 비활성화하기보다 태그를 떼는 편이 빠릅니다(규칙 정책 변경은 전파까지 최대 15분이 걸립니다). 전환이 실제로 끝난 뒤 안전하게 태그를 떼려면 Lifecycle 이벤트 알림으로 완료를 확인하고 나서 뗍니다.

### 2.5 실무 Lifecycle 규칙 JSON

자주 쓰는 세 가지 규칙을 한 구성에 담았습니다. 미완료 멀티파트 업로드 정리, 128KB 이상 로그의 단계 전환과 만료, 비현재 버전 정리입니다. 전환 일정은 Glacier Instant Retrieval 진입(90일) 뒤 90일 이상 더 있어야 Deep Archive로 갈 수 있다는 규칙을 지키도록 잡았습니다.

```json
{
  "Rules": [
    {
      "ID": "abort-incomplete-multipart-uploads",
      "Status": "Enabled",
      "Filter": { "Prefix": "" },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 7 }
    },
    {
      "ID": "logs-tiering-and-expiration",
      "Status": "Enabled",
      "Filter": {
        "And": {
          "Prefix": "logs/",
          "ObjectSizeGreaterThan": 131072
        }
      },
      "Transitions": [
        { "Days": 30, "StorageClass": "STANDARD_IA" },
        { "Days": 90, "StorageClass": "GLACIER_IR" },
        { "Days": 180, "StorageClass": "DEEP_ARCHIVE" }
      ],
      "Expiration": { "Days": 365 }
    },
    {
      "ID": "expire-old-noncurrent-versions",
      "Status": "Enabled",
      "Filter": { "Prefix": "uploads/" },
      "NoncurrentVersionExpiration": {
        "NoncurrentDays": 30,
        "NewerNoncurrentVersions": 3
      }
    }
  ]
}
```

`ObjectSizeGreaterThan`는 바이트 단위이므로 128KB는 131072로 적습니다. 버킷에 붙이는 명령은 다음과 같습니다.

```bash
aws s3api put-bucket-lifecycle-configuration \
  --bucket demo-bucket \
  --lifecycle-configuration file://lifecycle.json

# 붙인 규칙 확인
aws s3api get-bucket-lifecycle-configuration --bucket demo-bucket
```

만료(`Expiration`)는 Deep Archive 진입 180일 뒤 365일에 삭제하므로 Deep Archive의 최소 180일을 넘습니다. 버전 관리 버킷에서 `NoncurrentVersionExpiration`을 쓰면 최신 3개 버전은 남기고 오래된 비현재 버전만 30일 뒤 정리합니다. 버전 관리를 켜 두고 이 규칙을 빼면 삭제할 때마다 delete marker만 쌓이고 저장량은 그대로입니다.

## 3. 조건부 쓰기와 조건부 삭제 — If-None-Match·If-Match, 상태 코드, 버킷 정책 강제, Java SDK v2

### 3.1 If-None-Match: * — 같은 키가 없을 때만 쓴다

조건부 쓰기의 첫 번째 형태는 HTTP `If-None-Match` 헤더입니다. 값은 `*` 하나이고, **같은 키의 현재 버전이 없을 때만** 쓰기가 성공합니다. `PutObject`, `CompleteMultipartUpload`, `CopyObject`에서 지원하며 `s3:PutObject` 권한이 필요합니다. SigV4 서명이 필수입니다.

- 키가 없으면 `200 OK`, 있으면 `412 Precondition Failed`입니다.
- 버전 관리 버킷에서는 현재 버전이 없거나 현재 버전이 delete marker이면 성공합니다.
- 같은 키에 여러 조건부 쓰기가 동시에 오면 **먼저 끝난 쓰기가 성공**하고 나머지는 `412`가 됩니다.
- 쓰기 도중 다른 요청이 그 객체를 삭제하면 `409 Conflict`를 받을 수 있습니다. `PutObject`는 `409`를 받으면 재시도할 수 있지만, `CompleteMultipartUpload`는 `409`를 받으면 `CreateMultipartUpload`부터 **멀티파트 업로드를 새로 시작**해야 합니다.

### 3.2 If-Match: ETag — 읽은 내용이 그대로일 때만 쓴다

두 번째 형태는 낙관적 동시성 제어에 쓰는 `If-Match` 헤더입니다. 객체의 현재 ETag를 비교해 **일치할 때만** 쓰기를 수행합니다. `s3:PutObject`와 함께 `s3:GetObject` 권한이 필요합니다.

- ETag가 일치하면 `200 OK`, 다르면 `412 Precondition Failed`입니다.
- 그 사이 다른 요청이 객체를 삭제해 키가 없으면 `404 Not Found`입니다. 다시 업로드해야 합니다.
- 동시 요청 경합에서는 `409 Conflict`도 가능합니다.
- **진행 중인 멀티파트 업로드는 조건부 쓰기의 비교 대상이 아닙니다.** 클라이언트 A가 멀티파트로 올리는 중에 클라이언트 B가 같은 키로 조건부 쓰기를 성공할 수 있고, 나중에 A의 `CompleteMultipartUpload`가 `412`로 실패합니다.

### 3.3 조건부 삭제 — 2025년 9월 16일 추가

2025년 9월 16일부터 일반 버킷에서 **조건부 삭제**가 지원됩니다. `DeleteObject`와 `DeleteObjects`에 `If-Match` 헤더를 붙여, 객체가 그대로일 때만(또는 존재할 때만) 지웁니다. 추가 요금은 없고 모든 리전에서 쓸 수 있습니다.

| 조건 | 헤더 값 | 필요한 권한 | 성공 | 불일치 |
|---|---|---|---|---|
| 내용이 바뀌지 않았을 때만 삭제 | `If-Match: <ETag>` | `s3:DeleteObject` + `s3:GetObject` | `204 No Content` | `412 Precondition Failed` |
| 존재할 때만 삭제 | `If-Match: *` | `s3:DeleteObject` | `204 No Content` | `412`(delete marker이거나 없음) |

`DeleteObjects`(배치)에서는 XML 본문의 각 객체 `ETag` 요소에 값을 넣고, 응답은 `200 OK`와 함께 객체별 결과를 `<Deleted>`·`<Error>`로 돌려줍니다. 조건부 삭제도 **현재 버전만 평가**하며, 삭제·쓰기 요청이 먼저 끝나는 경합에서는 `409 Conflict`나 `404 Not Found`가 날 수 있습니다.

```mermaid
flowchart TB
  A["조건부 쓰기·삭제 요청"] --> B{"어떤 헤더인가?"}
  B -->|"If-None-Match: *"| C{"같은 키의<br/>현재 버전 있음?"}
  C -->|"아니오"| OK1["200 · 새 객체"]
  C -->|"예"| E1["412 Precondition Failed"]
  B -->|"If-Match: ETag"| D{"ETag 일치?"}
  D -->|"예"| OK2["200 · 교체 또는 204 삭제"]
  D -->|"아니오"| E2["412 · 다시 읽고 재시도"]
  D -->|"동시 삭제 우선"| E3["404 Not Found"]
  B -->|"경합 중 삭제 완료"| E4["409 Conflict"]
```

### 3.4 버킷 정책으로 조건부 요청을 강제한다

애플리케이션 코드가 조건부 헤더를 빠뜨리지 않게 하려면 버킷 정책으로 강제할 수 있습니다. S3는 `s3:if-none-match`와 `s3:if-match` 조건 키를 제공합니다. 값이 없는지 보는 `Null` 조건과 함께 쓰면 "헤더가 없으면 거부"가 됩니다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowConditionalPut",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/app-writer" },
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::demo-bucket/*",
      "Condition": { "Null": { "s3:if-none-match": "false" } }
    },
    {
      "Sid": "AllowMultipartObjectCreation",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/app-writer" },
      "Action": "s3:PutObject",
      "Resource": "arn:aws:s3:::demo-bucket/*",
      "Condition": { "Bool": { "s3:ObjectCreationOperation": "false" } }
    }
  ]
}
```

여기서 두 번째 문장이 핵심입니다. `CreateMultipartUpload`, `UploadPart`, `UploadPartCopy`는 조건부 헤더를 받지 않으므로, `s3:ObjectCreationOperation`을 `false`로 두는 조건으로 멀티파트 생성 단계를 예외 처리합니다. 조건부 삭제도 같은 방식으로 강제합니다. 아래 정책은 `s3:if-match` 헤더가 없는 삭제를 거부하며, ETag 값을 지정하는 조건부 삭제가 동작하도록 `s3:GetObject`를 함께 부여합니다.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowConditionalDeletes",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/app-writer" },
      "Action": "s3:DeleteObject",
      "Resource": "arn:aws:s3:::demo-bucket/*",
      "Condition": { "Null": { "s3:if-match": "false" } }
    },
    {
      "Sid": "AllowGetObjectForIfMatchEtag",
      "Effect": "Allow",
      "Principal": { "AWS": "arn:aws:iam::111122223333:role/app-writer" },
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::demo-bucket/*"
    }
  ]
}
```

조건부 쓰기를 버킷 정책으로 강제하면 부작용이 하나 있습니다. 정책이 걸린 버킷·접두사로는 **헤더 없는 `CopyObject`는 `403 Access Denied`, 헤더를 붙인 `CopyObject`는 `501 Not Implemented`**로 실패합니다. 복사 워크플로가 있는 버킷이라면 정책 적용 전에 테스트해야 합니다.

### 3.5 Java SDK v2로 조건부 쓰기·삭제 구현

요청 빌더에 `ifNoneMatch`·`ifMatch`가 있습니다. 애플리케이션에서는 사전 조건 실패를 예외 처리로 구분합니다.

```java
S3Client s3 = S3Client.builder()
        .region(Region.AP_NORTHEAST_2)
        .build();

String bucket = "demo-bucket";
String key = "orders/2026/12/30/order-1001.json";

// 1) 같은 키가 없을 때만 생성 (If-None-Match: *)
try {
    s3.putObject(PutObjectRequest.builder()
                    .bucket(bucket)
                    .key(key)
                    .contentType("application/json")
                    .ifNoneMatch("*")
                    .build(),
            RequestBody.fromString(payload));
} catch (S3Exception e) {
    if (e.statusCode() == 412) {
        // 이미 존재하는 키: 덮어쓰지 말고 존재 사실을 처리
    } else if (e.statusCode() == 409) {
        // 동시 삭제 경합: PutObject는 재시도 가능
    } else {
        throw e;
    }
}

// 2) 읽은 ETag가 그대로일 때만 교체 (If-Match)
HeadObjectResponse head = s3.headObject(b -> b.bucket(bucket).key(key));
String etag = head.eTag();

try {
    s3.putObject(PutObjectRequest.builder()
                    .bucket(bucket)
                    .key(key)
                    .ifMatch(etag)
                    .build(),
            RequestBody.fromString(updated));
} catch (S3Exception e) {
    if (e.statusCode() == 412) {
        // 다른 쓰기가 먼저 반영됨: 다시 읽어 병합 후 재시도
    } else if (e.statusCode() == 404) {
        // 그 사이 삭제됨: 새로 업로드
    } else {
        throw e;
    }
}

// 3) 읽은 ETag가 그대로일 때만 삭제 (조건부 삭제)
s3.deleteObject(DeleteObjectRequest.builder()
        .bucket(bucket)
        .key(key)
        .ifMatch(etag)
        .build());
```

`PutObject`의 `409`는 재시도가 가능하지만 `CompleteMultipartUpload`의 `409`는 업로드를 새로 시작해야 한다는 차이를 기억해 둡니다. 같은 원리는 [DynamoDB 조건부 쓰기](/posts/dynamodb-single-table-design-gsi-transactions-production/)의 `ConditionExpression`과도 통합니다. 저장소가 달라도 "사전 조건 불일치를 예외로 받아 다시 읽고 판단"하는 흐름은 같습니다.

## 4. 보안과 암호화 — Block Public Access, SSE-KMS Bucket Keys, 키 정책·CloudTrail 변화

### 4.1 버킷 기본 보안 자세

S3 버킷은 2023년 이후 기본값만으로도 꽤 안전합니다. 새 버킷은 ACL이 비활성화된 **Bucket owner enforced** 소유권 모델을 쓰고, 기본 암호화가 SSE-S3로 켜지며, Block Public Access가 계정·버킷 수준에서 공개 접근을 막습니다. 실무에서 추가로 확인할 것은 다음 다섯 가지입니다.

- **Block Public Access**: 정말 공개해야 하는 버킷이 아니면 계정 수준과 버킷 수준 모두 켭니다. 정적 웹 호스팅이나 CloudFront OAC를 쓸 때도 버킷 자체는 비공개로 둘 수 있습니다.
- **TLS 강제**: `aws:SecureTransport`가 `false`인 요청을 거부하는 문장을 버킷 정책에 둡니다.
- **버전 관리와 Object Lock**: 실수로 덮거나 지우는 사고를 막고, 규제 대상이면 WORM 보관(`Object Lock`)을 검토합니다.
- **최소 권한 IAM**: 버킷·접두사·동작 단위로 좁힙니다. 정책 평가 순서와 경계는 [AWS IAM 최소 권한과 교차 계정 보안](/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)에서 다뤘습니다.
- **VPC 엔드포인트 경유 강제**: 비공개 경로로만 S3에 닿아야 한다면 Gateway Endpoint 경유를 정책 조건으로 걸 수 있습니다. 라우트 테이블 연결 누락이 비용으로 이어지는 사례는 [AWS VPC 네트워킹 실무 설계](/posts/aws-vpc-nat-gateway-privatelink-networking-design/)에 있습니다.

### 4.2 서버 측 암호화 옵션 비교

| 옵션 | 키 관리 | Bucket Key | 특징 |
|---|---|---|---|
| SSE-S3 | S3 관리 키(AES-256) | – | 기본 암호화. 키 정책·요청 요금 없음 |
| SSE-KMS | KMS 고객 관리 키 또는 AWS 관리 키 | 지원 | CloudTrail 감사, 키 정책·권한 통제. KMS 요청 요금 |
| DSSE-KMS | KMS 키로 이중 계층 암호화 | **미지원** | 규제·컴플라이언스용 이중 계층 |
| SSE-C | 고객이 보내는 키 | – | HTTPS 필수, 키를 고객이 관리 |

SSE-KMS를 쓰면 객체마다 AWS KMS 호출이 발생합니다. 객체를 수백만 개 읽고 쓰는 워크로드에서는 **S3 저장 요금보다 KMS 요청 요금이 더 커질 수 있습니다**. 이때 켜는 것이 S3 Bucket Key입니다.

### 4.3 S3 Bucket Keys가 바꾸는 세 가지

Bucket Key를 켜면 S3가 KMS에서 **버킷 수준의 단기 키**를 받아 잠시 보관하고, 새 객체의 데이터 키를 그 키로 만듭니다. S3가 KMS에 보내는 요청이 크게 줄어 **SSE-KMS 요청 비용을 최대 99%** 절감합니다. DSSE-KMS에는 지원되지 않습니다. 켜기 전에 공식 문서가 강조하는 변화는 세 가지입니다.

| 변화 | 내용 | 대응 |
|---|---|---|
| encryption context | 객체 ARN → **버킷 ARN**으로 바뀜 | `kms:EncryptionContext`로 객체 ARN을 조건에 쓰던 IAM·키 정책을 버킷 ARN으로 수정 |
| 키 정책 재평가 | 캐시된 Bucket Key를 쓸 때 S3는 KMS를 호출하지 않고 **KMS 키 정책을 확인하지 않음** | 세션 태그·소스 아이덴티티·네트워크·시간 조건은 **S3 버킷 정책**에서 강제 |
| CloudTrail | KMS 이벤트에 객체 ARN 대신 **버킷 ARN**이 기록되고 이벤트 수가 줄어듦 | 객체 ARN 기준 탐지 룰·감사 쿼리를 조정 |

또한 Bucket Key는 **새 객체에만** 적용됩니다. 이미 버킷에 있는 객체는 자동으로 바뀌지 않고, 객체별로 `CopyObject`를 해서 다시 써야 Bucket Key를 씁니다. 요청자 단위로는 서로 다른 역할·계정·세션 정책마다 최소 한 번씩 키를 받아 가므로, 같은 역할의 세션 이름만 다른 경우에는 캐시된 키를 재사용합니다. 따라서 **요청자가 적고 같은 키로 여러 객체를 자주 읽을수록 절감이 커집니다**.

### 4.4 Bucket Key 설정 — CLI와 Java SDK v2

CLI로 버킷 기본 암호화를 SSE-KMS + Bucket Key로 설정합니다.

```bash
aws s3api put-bucket-encryption \
  --bucket demo-bucket \
  --server-side-encryption-configuration '{
    "Rules": [{
      "ApplyServerSideEncryptionByDefault": {
        "SSEAlgorithm": "aws:kms",
        "KMSMasterKeyID": "arn:aws:kms:ap-northeast-2:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab"
      },
      "BucketKeyEnabled": true
    }]
  }'
```

같은 설정을 Java SDK v2로 하면 이렇습니다. 개별 객체에서 `bucketKeyEnabled`를 `true`/`false`로 덮어쓸 수도 있습니다.

```java
s3.putBucketEncryption(PutBucketEncryptionRequest.builder()
        .bucket("demo-bucket")
        .serverSideEncryptionConfiguration(ServerSideEncryptionConfiguration.builder()
                .rules(ServerSideEncryptionRule.builder()
                        .applyServerSideEncryptionByDefault(ServerSideEncryptionByDefault.builder()
                                .sseAlgorithm(ServerSideEncryption.AWS_KMS)
                                .kmsMasterKeyID(kmsKeyArn)
                                .build())
                        .bucketKeyEnabled(true)
                        .build())
                .build())
        .build());

s3.putObject(PutObjectRequest.builder()
        .bucket("demo-bucket")
        .key("orders/2026/12/30/order-1001.json")
        .serverSideEncryption(ServerSideEncryption.AWS_KMS)
        .ssekmsKeyId(kmsKeyArn)
        .bucketKeyEnabled(true)
        .ifNoneMatch("*")
        .build(),
        RequestBody.fromString(payload));
```

KMS 키 정책과 IAM 정책에 encryption context 조건이 있다면, Bucket Key를 켠 뒤 예상치 못한 `AccessDenied`가 날 수 있으니 4.3절의 세 가지를 먼저 점검합니다. 봉투 암호화와 키 관리 전반은 [Argon2id·KMS 봉투 암호화 실무 설계](/posts/data-encryption-argon2id-kms-envelope-design/)에서 더 다뤘습니다.

## 5. 데이터·AI 플랫폼 기능 — S3 Metadata, S3 Tables Iceberg V3, S3 Vectors 한도

### 5.1 S3 Metadata — 객체 목록과 변경 이력을 SQL로

S3 Metadata는 일반 버킷의 객체 메타데이터를 **읽기 전용 Apache Iceberg 테이블**로 자동 유지해 주는 기능입니다. 버킷마다 메타데이터 테이블 구성을 하나 만들고, 그 안에 최대 세 개의 테이블을 둡니다.

| 테이블 | 필수 | 담는 것 | 갱신 |
|---|---|---|---|
| journal table | 필수 | 구성 생성 이후의 객체 변경 이벤트(업로드·삭제·메타데이터 수정·Lifecycle 전환 등, `PUT`·`DELETE` 기반) | 거의 실시간 |
| live inventory table | 선택 | 버킷의 모든 객체와 버전의 현재 상태 | 초기 백필 최소 15분~몇 시간, 이후 약 1시간 내 반영 |
| annotation table | 선택 | 객체 버전별 최신 주석 | 구성 시 활성화 |

메타데이터 테이블은 계정·리전마다 하나인 AWS 관리 테이블 버킷 `arn:aws:s3tables:region:account_id:bucket/aws-s3` 안의 `b_general-purpose-bucket-name` 네임스페이스에 저장됩니다. 기본 암호화는 SSE-S3이고, 첫 구성 이후 SSE-KMS로 바꿀 수 있습니다. Glue Data Catalog(Amazon SageMaker Lakehouse)와 통합하면 Athena·EMR·Redshift·Quick으로 바로 조회할 수 있고, Iceberg REST 엔드포인트로 Spark·Trino에서도 읽습니다.

live inventory table은 **백필에 요금이 붙고** 완료까지 시간이 걸리므로, "버킷에 어떤 클래스의 객체가 얼마나 있고, SSE-KMS로 암호화되지 않은 객체는 무엇인지"를 SQL로 찾는 용도에 맞습니다. journal table은 구성 이후 변경만 담으므로 과거 이력은 백필되지 않는다는 점을 기억해야 합니다.

### 5.2 S3 Tables — 자동 유지보수와 Iceberg V3

S3 Tables는 **테이블 버킷(table bucket)** 에 Apache Iceberg 테이블을 저장하는 별도 버킷 유형입니다. 일반 버킷보다 높은 TPS와 쿼리 처리량을 내도록 설계됐고, S3가 **컴팩션, 스냅샷 관리, 참조되지 않는 파일 제거**를 자동으로 수행합니다. 유지보수 설정은 테이블·테이블 버킷마다 바꿀 수 있습니다. 접근 제어는 `s3tables` 서비스 네임스페이스로 IAM·SCP를 따로 쓰고, 테이블 버킷의 Block Public Access는 **항상 켜져 있고 끌 수 없습니다**. Glue Data Catalog 통합으로 Athena·Redshift·Spark가 테이블을 바로 읽습니다.

2026년 9월 30일 S3 Tables는 Apache Iceberg V3 스펙의 데이터 타입을 모두 지원하게 됐습니다. V3 기능은 2025년 11월부터 삭제 벡터·행 계보 등이 먼저 들어왔고, 이번에 geometry·geography·unknown·나노초 타임스탬프와 컬럼 기본값이 더해졌습니다.

| V3 기능 | 내용 | 실무 포인트 |
|---|---|---|
| 삭제 벡터 | V2의 위치 기반 삭제 파일을 Puffin 기반 이진 형식으로 대체 | `write.delete.mode`·`write.update.mode`·`write.merge.mode`를 `merge-on-read`로 설정해야 쓰기 작업에 적용 |
| 행 계보(row lineage) | 각 행에 `_row_id`·`_last_updated_sequence_number` 자동 부여 | `_last_updated_sequence_number > :seq`로 증분 CDC 파이프라인 |
| 새 데이터 타입 | variant, 나노초 타임스탬프(tz 유무), geometry, geography, unknown | Spark 4.0+(Glue 6.0+·EMR 8.1+), **Parquet 테이블만** |
| 컬럼 기본값 | 새 컬럼을 기존 행에 백필 없이 채움 | 스키마 진화 시 유용 |

업그레이드는 `ALTER TABLE ... SET TBLPROPERTIES ('format-version' = '3')`로 데이터를 다시 쓰지 않고 원자적으로 할 수 있지만 **되돌릴 수 없습니다**. 업그레이드 전에 모든 엔진이 V3를 읽는지 확인해야 하고, 특히 **Athena는 V3 테이블을 읽지 못합니다**. 행 계보 필드는 업그레이드 후 첫 데이터 수정 시 초기화되고, 과거 이력을 백필하지 않습니다. variant·geometry·geography·나노초 타임스탬프 컬럼은 컴팩션 정렬 키에 넣을 수 없으며, 다른 타입 컬럼으로 정렬하는 정렬·Z-order 전략은 그대로 동작합니다. V3 지원 자체에 추가 요금은 없고 S3 Tables 표준 요금만 적용됩니다.

### 5.3 S3 Vectors — 인덱스당 20억 벡터

S3 Vectors는 2025년 12월 2일 정식 출시된 **벡터 저장·검색용 객체 저장소**입니다. 벡터 버킷과 벡터 인덱스에 임베딩을 저장하고 유사도 검색을 실행하며, 인프라 프로비저닝이 없고 강한 일관성을 제공합니다. 업로드·저장·쿼리 비용을 최대 90% 줄이고, 워밍 상태 쿼리 지연은 약 100ms 수준, 서브세컨드 응답을 목표로 합니다. Amazon Bedrock Knowledge Bases(RAG)와 OpenSearch Service(계층형 전략)가 네이티브로 연동됩니다.

| 항목 | 한도 |
|---|---|
| 인덱스당 벡터 수 | 최대 20억 |
| 버킷당 인덱스·벡터 | 인덱스 10,000개, 최대 20조 벡터 |
| 리전당 벡터 버킷 | 10,000개 |
| 벡터 차원 | 1~4,096 |
| PutVectors·DeleteVectors | 인덱스당 합계 1,000요청/초, 초당 2,500벡터, 최대 140MBps |
| 호출당 벡터 수 | PutVectors·DeleteVectors 500개, GetVectors 100개 |
| QueryVectors Top-K | 최대 10,000, 페이지당 결과 100개 |
| 벡터당 메타데이터 | ENHANCED 100KB / CLASSIC 40KB, 키 50개 |
| 필터 메타데이터·전문 검색 | 필터 ENHANCED 40KB / CLASSIC 2KB, 전문 검색 키 10개 |

`PutVectors` 요청 본문은 20MiB가 상한이고, `QueryVectors`의 필터 조건은 ENHANCED 인덱스에서 최대 100개, 전문 검색 필드 10개, 쿼리 텍스트는 항목당 1,024자입니다. **Top-K 상한이 10,000이지만 한 응답 페이지는 100개**이므로 결과가 많으면 페이지네이션을 붙여야 합니다.

S3 Vectors는 고QPS·저지연이 필요하지 않은 대규모 장기 벡터 데이터에 맞습니다. 실시간 고성능이 필요한 벡터는 OpenSearch Service에 두고, 자주 조회하지 않는 대용량 벡터는 S3 Vectors에 두는 계층형 구성이 공식 문서가 제안하는 방식입니다.

```mermaid
flowchart TB
  A["버킷에 쌓이는 데이터"] --> B{"무엇을<br/>하고 싶나?"}
  B -->|"객체·변경 이력<br/>SQL 조회"| C["S3 Metadata<br/>journal · inventory"]
  B -->|"대규모 분석<br/>테이블"| D["S3 Tables<br/>Iceberg V3"]
  B -->|"임베딩 검색<br/>RAG"| E["S3 Vectors<br/>인덱스당 20억 벡터"]
```

| 기능 | 관리 단위 | 언제 쓰나 |
|---|---|---|
| S3 Metadata | 일반 버킷 | 버킷 객체 목록·변경 이력 감사, 태그·암호화 상태 조회 |
| S3 Tables | 테이블 버킷 | 데이터 레이크 분석 테이블. 컴팩션·스냅샷 자동 관리 |
| S3 Vectors | 벡터 버킷·인덱스 | RAG, 에이전트 메모리, 대규모 의미 검색 |

## 6. 비용 함정·모니터링·진단, 체크리스트 12항목

### 6.1 청구서를 만드는 비용 함정

| 함정 | 왜 비싼가 | 대응 |
|---|---|---|
| 미완료 멀티파트 업로드 | 업로드된 파트가 완료 전까지 저장 요금을 계속 냄 | `AbortIncompleteMultipartUpload` 7일 규칙, `list-multipart-uploads` 주기 점검 |
| 128KB 미만 객체 전환 시도 | 전환 요청 요금이 객체당 과금되는데 절감은 거의 없음 | `ObjectSizeGreaterThan` 필터, 기본 128KB 규칙 유지 |
| 최소 보관 전 삭제·덮어쓰기·전환 | 남은 기간 일할 조기 삭제 요금 | 최소 보관 기간(30·90·180일)과 규칙 일정 정렬 |
| 버전 관리만 켜고 비현재 버전 방치 | 삭제할 때마다 delete marker만 쌓이고 저장량 그대로 | `NoncurrentVersionExpiration` + `NewerNoncurrentVersions` |
| SSE-KMS 객체마다 KMS 호출 | KMS 요청 요금이 저장 요금을 넘을 수 있음 | Bucket Key, 요청자 수·읽기 패턴 확인 |
| IA·Glacier 검색 요금 | 자주 읽으면 저장 절감이 검색 요금으로 상쇄 | Storage Class Analysis로 접근 빈도 확인, 뜨거운 데이터는 Standard |
| 전환 요청·검색 요청 요금 | 객체 수가 많을수록 요청 요금이 커짐 | 큰 객체로 합치기, 배치 전환, 수명주기 전에 요금 계산 |
| 리전 간 복제·전송 | CRR은 요청·전송 요금이 별도 | 복제 범위를 접두사·태그로 좁히기, 복제 필요성 재검토 |
| S3 Tables 모니터링 요금 | 테이블 버킷 객체당 모니터링 요금(us-east-1 1,000객체당 $0.025) | 컴팩션으로 작은 파일을 합쳐 객체 수 줄이기 |

### 6.2 모니터링 도구와 지표

- **S3 Storage Lens**: 조직 전체와 계정·버킷별 저장량·요청·암호화·수명주기 지표를 한눈에 봅니다. 무료 지표와 고급 지표가 있습니다.
- **S3 Inventory**: 하루 또는 주 단위로 객체 목록(크기, 저장 클래스, 암호화 상태, 복제 상태)을 Parquet·CSV·ORC로 만듭니다. 128KB 미만 객체 비율, 버전 누적, Bucket Key 미적용 객체를 SQL로 찾는 데 씁니다.
- **Storage Class Analysis**: Standard와 Standard-IA 사이의 전환 이득을 측정합니다. 관찰 기간이 필요하므로 바로 켜 둡니다.
- **CloudWatch 지표**: `BucketSizeBytes`, `NumberOfObjects`는 하루 한 번 갱신되고 `StorageType` 차원으로 클래스를 구분합니다. 요청 지표는 버킷별로 켜야 1분 단위로 나옵니다.
- **Cost Explorer**: `TimedStorage-INT-AIA-ByteHrs`, `EarlyDelete-SIA` 같은 사용 유형으로 어느 규칙이 조기 삭제 요금을 만들었는지 역추적합니다.

### 6.3 진단 명령

```bash
# 1) 미완료 멀티파트 업로드 확인
aws s3api list-multipart-uploads --bucket demo-bucket \
  --query 'Uploads[].[Key,Initiated]' --output table

# 2) 비현재 버전 누적 확인
aws s3api list-object-versions --bucket demo-bucket --prefix uploads/ \
  --query 'Versions[?IsLatest==`false`].[Key,Size,LastModified]' --output table

# 3) 수명주기·암호화·버전 관리·공개 차단 상태
aws s3api get-bucket-lifecycle-configuration --bucket demo-bucket
aws s3api get-bucket-encryption --bucket demo-bucket
aws s3api get-bucket-versioning --bucket demo-bucket
aws s3api get-public-access-block --bucket demo-bucket
```

### 6.4 증상별 트러블슈팅

| 증상 | 원인 | 대응 |
|---|---|---|
| Lifecycle 규칙을 붙였는데 작은 파일이 그대로 | 2024년 9월 이후 128KB 미만 기본 미전환 | `ObjectSizeGreaterThan` 필터 또는 `x-amz-transition-default-minimum-object-size` 헤더 |
| 전환 뒤 청구서가 오히려 늘음 | 최소 보관 전 전환·조기 삭제, 전환 요청 요금 | 규칙 일정 재계산, `EarlyDelete-*` 사용 유형 확인 |
| 객체를 지웠는데 저장량이 안 줄어듦 | 버전 관리의 비현재 버전·delete marker | `NoncurrentVersionExpiration`, `list-object-versions` 점검 |
| 동시 업로드에서 `412` | 다른 쓰기가 먼저 성공 | 최신 객체를 읽어 병합 후 `If-Match`로 재시도 |
| 업로드 중 `409` | 동시 삭제가 먼저 완료 | `PutObject`는 재시도, `CompleteMultipartUpload`는 업로드 새로 시작 |
| Bucket Key 켠 뒤 `AccessDenied` | encryption context가 버킷 ARN으로 변경 | KMS 키 정책·IAM 조건을 버킷 ARN으로 수정 |
| CloudTrail KMS 로그에서 객체 ARN이 사라짐 | Bucket Key 캐시 사용 시 버킷 ARN만 기록 | 버킷 정책으로 세션 조건 강제, 감사 쿼리 조정 |
| S3 Tables V3 업그레이드 후 Athena 조회 실패 | Athena는 V3 미지원 | Spark 4.0+·Glue 6.0+·EMR 8.1+ 엔진에서 조회 |
| S3 Vectors 쿼리 결과가 100개에서 끊김 | 페이지당 결과 100개 | 페이지네이션 또는 Top-K·필터 조정 |

### 6.5 실무 체크리스트 12항목

| # | 확인 항목 |
|---|---|
| 1 | 객체 크기 분포와 접근 빈도를 먼저 측정하고 클래스를 골랐는가 |
| 2 | 128KB 미만 객체에 대해 Lifecycle 기본 미전환 규칙과 `ObjectSizeGreaterThan` 필터를 반영했는가 |
| 3 | 클래스별 최소 보관 기간(30·90·180일)과 전환 일정이 규칙 한 개 안에서도 모순되지 않는가 |
| 4 | 미완료 멀티파트 업로드 7일 중단 규칙과 주기적 점검이 있는가 |
| 5 | 버전 관리 버킷에 `NoncurrentVersionExpiration`과 `NewerNoncurrentVersions`를 설정했는가 |
| 6 | 원본이 아닌 복제본에만 One Zone-IA를 쓰고, 단일 AZ 손실을 견뎌야 하는 데이터에 쓰지 않았는가 |
| 7 | 조건부 쓰기(`If-None-Match: *`)와 조건부 삭제(`If-Match`)를 애플리케이션에 넣고 `412`·`409`·`404` 분기를 처리했는가 |
| 8 | 버킷 정책으로 조건부 요청을 강제할 때 `s3:ObjectCreationOperation` 예외와 `CopyObject` 501 제약을 테스트했는가 |
| 9 | SSE-KMS 버킷에 Bucket Key를 켰고, encryption context·키 정책·CloudTrail 룰 변화를 반영했는가 |
| 10 | 기존 객체에 Bucket Key를 적용할 범위(`CopyObject` 재작성)와 비용을 산정했는가 |
| 11 | Block Public Access, TLS 강제, Object Lock·버전 관리, 최소 권한 IAM을 점검했는가 |
| 12 | Storage Lens·S3 Inventory·Cost Explorer 사용 유형으로 월별 저장·요청·전환·조기 삭제 요금을 추적하는가 |

### 6.6 마무리

S3의 비용 최적화는 저장 단가표에서 가장 싼 클래스를 고르는 일이 아닙니다. **객체 수와 크기 분포, 접근 빈도, 최소 보관 기간, 전환·검색·KMS 요청 요금**을 함께 놓고 계산해야 합니다. 2024년 9월의 128KB 기본 규칙과 2025년 9월의 조건부 삭제, Bucket Keys, 그리고 S3 Metadata·Tables V3·Vectors는 각각 비용·안전·거버넌스·AI 데이터라는 다른 문제를 풀지만, 공통점은 **기본값을 그대로 믿지 않고 버킷 단위 정책으로 명시적으로 정하는 편이 싸고 안전하다**는 것입니다.

오늘 할 일은 세 가지로 좁힐 수 있습니다. 버킷마다 `AbortIncompleteMultipartUpload` 규칙이 있는지 확인하고, SSE-KMS 버킷에 Bucket Key를 켜고 키 정책을 점검하고, 동시에 같은 키를 쓰는 경로에 `If-None-Match`·`If-Match`를 넣는 것입니다.
