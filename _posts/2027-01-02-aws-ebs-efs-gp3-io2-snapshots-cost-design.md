---
layout: post
title: "AWS EBS·EFS 실무 설계 — gp3·io2 Block Express, Adaptive Volumes(gp3a·io2a), TRIM, EFS Archive·Elastic Throughput까지"
summary: "gp3·io2의 2025~2026 확장, Adaptive Volumes(gp3a·io2a)와 TRIM·Multi-AZ, 서울·버지니아 실제 단가, EFS Archive·Elastic Throughput 설계까지 공식 문서로 정리합니다."
image: /img/og/aws-ebs-efs-gp3-io2-snapshots-cost-design.png
image_alt: "AWS EBS·EFS 실무 설계 — gp3·io2 Block Express, Adaptive Volumes(gp3a·io2a), TRIM, EFS Archive·Elastic Throughput까지"
category: 개발
lang: ko
ref: aws-ebs-efs-gp3-io2-snapshots-cost-design
---

<dl class="facts">
  <div><dt>gp3 최대 용량</dt><dd>64<small>TiB</small></dd></div>
  <div><dt>gp3 최대 IOPS</dt><dd class="long">80,000</dd></div>
  <div><dt>TRIM 처리 단위</dt><dd>512<small>KiB</small></dd></div>
  <div><dt>서울 gp3 단가</dt><dd class="long">$0.0912</dd></div>
</dl>

EBS 비용이 새는 곳은 대개 성능이 아니라 **프로비저닝한 크기와 스냅샷**입니다. 1 TiB로 잡아 두고 300 GiB만 쓰는 볼륨, 지워진 데이터까지 그대로 담기는 스냅샷, 30일 뒤 IA로 내려가지 않는 EFS 파일이 매달 그대로 청구됩니다. 반대로 성능을 잘못 잡으면 장애가 나고, 최적화하려고 볼륨을 옮기다가 새벽에 복구 시간을 잃기도 합니다.

2025년부터 2026년 사이 Amazon EBS와 EFS는 꽤 크게 바뀌었습니다. EBS는 **gp3 한도 확대**(2025-09-26, 64 TiB·80,000 IOPS·2,000 MiB/s), **io2 Block Express 전면 적용**, **Elastic Volumes 24시간 4회**, **Volume Clones**, **Recycle Bin의 볼륨 지원**이 들어왔고, 2026-11-30에는 **Adaptive Volumes(gp3a·io2a)**, **TRIM 전 볼륨 타입 지원**, **Multi-AZ volumes**가 같은 날 나왔습니다. EFS는 **액세스 포인트 10,000개**(2025-02-10), **서울을 포함한 11개 리전의 Elastic Throughput 60 GiB/s 읽기**(2025-05-02), 그리고 **2026년 12월부터 신규 파일 시스템 자동 암호화**가 적용됐습니다.

이 글은 2026년 12월 말~2027년 1월 초 공식 문서(`docs.aws.amazon.com/ebs/`, `efs/`, Amazon EC2 API Reference, What's New)와 AWS Price List 파일(`AmazonEC2` us-east-1·ap-northeast-2 2026-12-01 발행, `AmazonEFS` 2026-12-10 발행)을 확인해 실무 설계 순서대로 정리합니다. 달러 금액은 서울(`ap-northeast-2`)과 버지니아(`us-east-1`) 온디맨드, 30일=720시간 기준이고, 1 GiB·MiB·GiB/s는 표기 그대로 1024 기반입니다.

1. EBS vs EFS vs S3 — 무엇을 어디에 둘까
2. EBS 볼륨 타입과 2025~2026 업데이트 — gp3·io2·Adaptive Volumes·TRIM
3. 무중단 운영 — Elastic Volumes, Multi-AZ, Volume Clones, Recycle Bin
4. 요금 — 서울·버지니아 실제 단가와 계산 예제
5. 스냅샷·초기화·Multi-Attach — FSR, Provisioned Rate, DLM
6. EFS 실무 설계 — 스토리지 클래스, Lifecycle, 처리량 모드, 마운트
7. 실무 코드·모니터링·트러블슈팅·체크리스트 12항목

## 1. EBS vs EFS vs S3 — 무엇을 어디에 둘까

### 1.1 세 스토리지 한눈에

| 항목 | EBS · EFS · S3 |
|---|---|
| 접근 방식 | EBS는 EC2에 붙이는 **블록 디바이스**(NVMe, 파일 시스템은 직접), EFS는 **NFSv4.1 공유 파일**(POSIX 권한·잠금), S3는 **객체**(HTTP API, 디렉터리 없음) |
| 범위 | EBS는 한 AZ(2026-11-30부터 Multi-AZ로 두 AZ 선택 가능), EFS Regional은 여러 AZ, S3는 리전의 3개 AZ 이상에 자동 복제 |
| 동시 연결 | EBS는 인스턴스 1대(io1·io2·io2a는 Multi-Attach로 같은 AZ 16대), EFS는 수천 클라이언트, S3는 사실상 무제한 |
| 크기 조절 | EBS는 Elastic Volumes로 확장, EFS는 페타바이트까지 자동 증감, S3는 사실상 무제한 |
| 내구성 | EBS gp3·gp3a 99.8~99.9%, io2·io2a 99.999%, Multi-AZ gp3 99.9999%·io2 99.99999999%, EFS·S3 11 nines |
| 지연 | EBS gp3 한 자릿수 ms, io2·io2a 16 KiB I/O 평균 500μs 미만, EFS Standard 약 1ms(읽기)·2.7ms(쓰기), IA·Archive 수십 ms, S3 수십 ms |
| 요금 축 | EBS는 프로비저닝 GiB(Adaptive는 실사용량) + IOPS·처리량 + 스냅샷, EFS는 저장 GB + 전송 GB + IA·Archive 접근, S3는 저장 GB + 요청 + 전송 |
| 전형적 용도 | EBS는 데이터베이스·부팅 볼륨·컨테이너 PVC, EFS는 여러 인스턴스가 공유하는 업로드 파일·ML 데이터셋·홈 디렉터리, S3는 정적 파일·백업·레이크하우스·이미지 |

핵심 차이는 **동시에 쓸 수 있는 주체의 수**와 **데이터가 사는 AZ의 수**입니다. 한 인스턴스가 소유하는 파일 시스템과 낮은 지연이 필요하면 블록(EBS), 여러 인스턴스가 같은 디렉터리 트리를 봐야 하면 POSIX 공유 파일(EFS), 파일을 경로가 아니라 키로 읽고 쓰면 객체(S3)입니다.

### 1.2 선택 흐름

```mermaid
flowchart TB
  Q1{"공유 파일이 필요한가?"}
  Q1 -- "예" --> Q2{"객체로 충분한가?"}
  Q2 -- "예" --> S3["S3 + 수명 주기 정책"]
  Q2 -- "아니오" --> EFS["EFS Regional + Elastic"]
  Q1 -- "아니오" --> Q3{"블록 디바이스인가?"}
  Q3 -- "예" --> Q4{"지연 민감·고IOPS?"}
  Q4 -- "예" --> IO2["io2a · io2"]
  Q4 -- "아니오" --> Q5{"미사용 공간 250GiB 초과?"}
  Q5 -- "예" --> GP3A["gp3a"]
  Q5 -- "아니오" --> GP3["gp3"]
  Q3 -- "아니오" --> S3B["S3 또는 EFS"]
```

### 1.3 AZ 경계가 비용과 가용성을 가른다

- **EBS는 AZ에 갇힙니다.** 볼륨은 한 AZ에 있고, 다른 AZ로 옮기려면 스냅샷(리전 저장)이나 Volume Clone(같은 AZ만 가능)을 씁니다. 2026-11-30의 Multi-AZ volumes는 같은 리전의 두 AZ에 동기 복제하고 `FailoverVolumes` API로 전환하지만, gp3·io2만 지원하고 비용이 2배입니다.
- **EFS Regional은 여러 AZ에 데이터를 복제**하고, 마운트 타깃을 AZ마다 하나씩 둡니다. One Zone은 단일 AZ에만 있어 AZ 손실 시 데이터를 잃을 수 있고, 서울은 `apne2-az1`·`apne2-az2`·`apne2-az3`에서만 만들 수 있습니다.
- **S3는 리전 단위**라 AZ 장애에서 자동으로 버팁니다. 교차 리전 복제(CRR)를 걸면 리전 장애까지 대비합니다.

## 2. EBS 볼륨 타입과 2025~2026 업데이트

### 2.1 볼륨 타입 한눈에

| 볼륨 | 스펙과 쓰임 |
|---|---|
| `gp3` | 1 GiB~64 TiB, 3,000 IOPS·125 MiB/s 기본 포함, 최대 80,000 IOPS(500 IOPS/GiB, 160 GiB 이상)·2,000 MiB/s(8,000 IOPS 이상·16 GiB 이상), 한 자릿수 ms, 99.8~99.9%, 부팅 볼륨 가능 |
| `gp3a` | gp3와 같은 성능·내구성, **실사용량 과금**, 무료 기본 성능 없음(최소 1,000 IOPS·125 MiB/s 프로비저닝), TRIM 기본 켜짐, Multi-AZ 불가 |
| `io2` | Block Express, 4 GiB~64 TiB, 최대 256,000 IOPS(1,000:1, 256 GiB 이상)·4,000 MiB/s(0.256 MiB/s per IOPS, 16,000 IOPS 이상), 16 KiB I/O 평균 500μs 미만, 99.999%, Multi-Attach |
| `io2a` | io2와 같은 아키텍처·성능·내구성, 실사용량 과금, 최소 100 IOPS, TRIM 기본 켜짐, Multi-Attach, Multi-AZ 불가 |
| `io1` | 이전 세대 프로비저닝 IOPS(최대 64,000 IOPS·1,000 MiB/s, 16 TiB). io2로 무중단 전환 권장 |
| `gp2` | 3 IOPS/GiB, 최대 16,000 IOPS, 버스트 크레딧, gp3보다 GiB당 20% 비쌈 |
| `st1`·`sc1` | HDD, 125 GiB~16 TiB, 최대 500·250 IOPS와 500·250 MiB/s, 부팅 볼륨 불가, 순차 대용량 |
| `standard` | 마그네틱 이전 세대, 1 GiB~1 TiB |

### 2.2 2025~2026 변경 타임라인

| 날짜 | 변경과 실무 의미 |
|---|---|
| 2025-02-10 EFS | 파일 시스템당 액세스 포인트 1,000 → **10,000** (증가 요청도 가능) |
| 2025-04-30 EBS | 신규·기존 모든 `io2` 볼륨이 Block Express 아키텍처로. 256,000 IOPS·4,000 MiB/s·64 TiB |
| 2025-05-02 EFS | Elastic Throughput 최대 읽기 20 → **60 GiB/s** (서울, 뭄바이, 시드니, 런던). 쓰기는 5 GiB/s |
| 2025-05-06 EBS | **Provisioned Rate for Volume Initialization** GA. 100~300 MiB/s로 스냅샷 복원 속도 지정 |
| 2025-07-16 EBS | 볼륨 초기화 상태 가시화. `describe-volume-status`의 진행률·예상 완료 시간 |
| 2025-07-22 EBS | io2 Block Express가 중국 제외 전 상용·GovCloud 리전으로 확대 |
| 2025-09-26 EBS | **gp3 한도 확대**: 16 → 64 TiB, 16,000 → 80,000 IOPS, 1,000 → 2,000 MiB/s |
| 2025-10-14 EBS | **Volume Clones** GA. 같은 AZ에서 즉시 시점 복사, EBS CSI 드라이버 지원 |
| 2025-11-20 EBS | **Recycle Bin이 EBS 볼륨 지원**. 삭제한 볼륨을 1~7일 보관 후 즉시 복구 |
| 2026-01-15 EBS | **Elastic Volumes 24시간 내 최대 4회**. 이전 변경이 끝나면 즉시 다음 변경 가능 |
| 2026-11-30 EBS | **Adaptive Volumes(gp3a·io2a)**, **TRIM 전 볼륨 타입**, **Multi-AZ volumes** 동시 출시 |
| 2026-12-14 EFS | 신규 파일 시스템 **자동 암호화**. `Encrypted=false`여도 암호화 생성 |

### 2.3 gp3 대확장과 io2 Block Express

**gp3(2025-09-26).** 최대 크기가 16 TiB에서 64 TiB로 4배, IOPS가 16,000에서 80,000으로 5배, 처리량이 1,000에서 2,000 MiB/s로 2배가 됐습니다. 한도가 서로 묶여 있습니다.

- IOPS 상한은 **GiB당 500 IOPS**입니다. 80,000 IOPS를 채우려면 160 GiB 이상이 필요합니다(500 × 160 = 80,000).
- 처리량 상한은 **프로비저닝 IOPS당 0.25 MiB/s**입니다. 2,000 MiB/s를 채우려면 8,000 IOPS 이상과 16 GiB 이상이 필요합니다.
- 기본 3,000 IOPS·125 MiB/s는 스토리지 가격에 포함이고, 초과분만 IOPS·처리량 과금입니다.
- Outposts의 gp3만 예외로 16 TiB·16,000 IOPS·1,000 MiB/s 상한이 그대로입니다.
- 컨테이너처럼 여러 볼륨을 RAID로 묶기 어려운 환경에서, 64 TiB io2 한 대와 같은 크기의 테스트 볼륨을 gp3 한 대로 만들 수 있게 된 것이 실무 효과입니다.

**io2 Block Express.** 2025-04-30부터 기존 io2 볼륨도 전부 Block Express 아키텍처로 올라갔고, 2025-07-22에 전 상용·GovCloud 리전으로 확대됐습니다. SRD(Scalable Reliable Datagram) 네트워크를 쓰는 Nitro 인스턴스와 통신하며, 4 GiB~64 TiB, 최대 256,000 IOPS(1,000 IOPS/GiB, 256 GiB 이상), 최대 4,000 MiB/s(0.256 MiB/s per IOPS, 16,000 IOPS 이상)입니다. 설계 지표는 **16 KiB I/O 평균 지연 500μs 미만**, 99.999% 내구성(AFR 0.001% 이하)이고, 800μs를 넘는 아웃라이어 I/O가 gp3보다 10배 이상 적습니다. io1은 `ModifyVolume`로 무중단 전환할 수 있고, 같은 스토리지 가격에 IOPS·처리량이 최대 4배입니다.

### 2.4 Adaptive Volumes — gp3a·io2a, 프로비저닝이 아니라 쓴 만큼

2026-11-30에 나온 **Amazon EBS Adaptive Volumes**는 과금 기준을 바꿉니다. 볼륨 크기는 여전히 지정하지만(OS·파일 시스템이 보는 최대 용량), 청구는 **실제 저장된 데이터 양**을 기준으로 합니다. 실사용량은 CloudWatch 지표 **`VolumeConsumedBytes`**로 볼 수 있고, 지우고 OS가 TRIM해 회수하면 그만큼 청구가 줄어듭니다.

- **단가 구조.** 실사용량 단가는 gp3·io2와 같은 GiB당 단가에서 시작해, 볼륨의 실사용량이 **500 GiB를 넘으면 자동으로 낮은 단가**가 적용됩니다. 서울 기준 gp3a $0.0912 → 500 GiB 초과분 $0.0684, io2a $0.1278 → 500 GiB 초과분 $0.1026입니다. AWS 발표는 gp3 대비 최대 50%, io2 대비 최대 25% 절감, 500 GiB 초과 단가는 최대 28% 낮다고 말합니다(리전마다 단가가 달라 서울의 500 GiB 초과 단가는 각각 약 25%, 약 20% 인하).
- **gp3a는 기본 성능이 없습니다.** gp3의 무료 3,000 IOPS·125 MiB/s가 빠지고, 최소 **1,000 IOPS·125 MiB/s**부터 별도 과금입니다. io2a는 최소 100 IOPS이고 io2와 같은 Block Express 성능·내구성(99.999%, 500μs 미만)입니다.
- **TRIM이 기본으로 켜집니다.** 실사용량 과금이라 TRIM이 곧 청구액을 줄입니다.
- **가용성·제약.** AWS는 "대부분 리전"이라고 발표했지만 사용자 가이드는 **모든 상용 리전과 GovCloud**(UAE·바레인·유럽 주권 클라우드 독일·중국 제외)이라고 적습니다. Outposts·Local Zones·Wavelength에서는 지원하지 않고, **Multi-AZ 구성도 불가**합니다. 프로비저닝 용량도 리전 쿼터를 차지합니다(서울 gp3a 50 TiB, io2a 20 TiB, 증가 요청 가능).
- **전환.** Elastic Volumes로 `gp3 → gp3a`, `io2 → io2a`를 무중단 전환합니다. 전환된 볼륨은 `TrimOnAttach`가 자동으로 켜지지만, TRIM은 한 번 detach/reattach해야 적용됩니다.
- **예측 가능성.** Adaptive Volumes는 볼륨 초기화, Elastic Volumes 변경, 스냅샷 생성 같은 데이터 서비스 작업 시간이 옮기는 데이터 양에 비례해 예측 가능해졌다고 합니다. io2a가 gp3a보다 빠릅니다.

공식 선택 가이드는 단순합니다.

| 조건 | 선택 |
|---|---|
| 프로비저닝 크기 250 GiB 미만(부팅 볼륨 등) | `gp3` |
| 프로비저닝 크기 1.5 TiB 초과 | `gp3a` |
| 미사용 공간이 보통 250 GiB 초과 | `gp3a` |
| 그 외 | `gp3` |
| Provisioned IOPS 워크로드 | `io2` 대신 `io2a` |

```mermaid
flowchart TB
  A["볼륨 타입 점검"] --> B{"지연 민감·고IOPS?"}
  B -- "예" --> C["io2a · io2"]
  B -- "아니오" --> D{"1.5TiB 초과?"}
  D -- "예" --> E["gp3a"]
  D -- "아니오" --> F{"미사용 250GiB 초과?"}
  F -- "예" --> E
  F -- "아니오" --> G["gp3"]
  C --> H["Elastic Volumes로 무중단 전환"]
  E --> H
  G --> H
```

"미사용 공간 250 GiB" 기준은 계산에서 나옵니다. gp3a는 기본 성능이 빠져 3,000 IOPS·125 MiB/s를 따로 사야 하는데, 서울 기준 월 $17.10 + $5.70 = $22.80입니다. 이 비용은 gp3 스토리지 약 250 GiB($0.0912 × 250 = $22.80)와 같아서, 쓰지 않는 공간이 250 GiB를 넘어야 gp3a가 이득이 됩니다. 프로비저닝이 1.5 TiB를 넘으면 500 GiB 초과 단가 덕분에 가득 채워도 gp3a가 쌉니다.

### 2.5 TRIM — 지운 블록을 스냅샷과 청구에서 뺀다

2026-11-30부터 EBS는 **모든 볼륨 타입**에서 TRIM을 지원합니다. OS가 파일을 지우며 NVMe deallocate(TRIM)를 보내면, EBS는 그 이후에 찍는 스냅샷에서 해당 블록을 빼고, Adaptive Volumes에서는 실사용량도 줄입니다. 기존 스냅샷은 바뀌지 않습니다.

- 기본값은 **gp3a·io2a만 켜짐**, `gp2`·`gp3`·`io1`·`io2`·`st1`·`sc1`·`standard`는 꺼짐입니다. 볼륨 속성 `TrimOnAttach`로 생성·수정 시 켜고 끄며, 실제 연결에 적용된 값은 읽기 전용 `TrimState`로 확인합니다. 이미 연결된 볼륨은 `ModifyVolume`로 속성을 바꾼 뒤 **detach/reattach**해야 반영됩니다.
- 처리 단위는 **512 KiB**입니다. 경계에 맞지 않는 TRIM은 부분 블록을 변경된 것으로 보고 다음 스냅샷에 담습니다.
- **Nitro 인스턴스에 붙은 볼륨만** 지원합니다. Local Zones·Wavelength·Outposts, 중동(UAE·바레인), 유럽 주권 클라우드(독일), 중국 리전, **Multi-AZ 볼륨**, `trn2`·`trn2u`·`p6e-gb300` 인스턴스는 지원하지 않습니다.
- TRIM은 쓰기와 같이 **프로비저닝 IOPS·처리량을 소모**합니다. 공식 문서는 `discard` 마운트 옵션으로 매 삭제마다 보내는 연속 TRIM보다, `fstrim.timer` 같은 **주기 TRIM**을 저부하 시간대·정기 스냅샷 직전에 돌리는 것을 권장합니다.
- 효과가 큰 워크로드는 페이지를 컴팩트하거나 임시 테이블을 drop하는 데이터베이스입니다. 반대로 미리 공간을 잡아 두는(preallocate) 데이터베이스는 행을 지워도 공간을 반환하지 않아 효과가 없습니다.
- 확인 방법은 세 가지입니다: 새 스냅샷 크기 변화, `VolumeConsumedBytes` 하락, EBS 상세 성능 통계의 `trim_ops`.

## 3. 무중단 운영 — Elastic Volumes·Multi-AZ·Volume Clones·Recycle Bin

### 3.1 Elastic Volumes — 24시간 롤링 4회

2026-01-15부터 볼륨은 **롤링 24시간 안에 최대 4회** 수정할 수 있고, 이전 수정이 `completed`가 되면 곧바로 다음 수정을 시작할 수 있습니다(과거의 6시간 쿨다운은 없어졌습니다). 조건은 볼륨이 `in-use` 또는 `available`이고 이전 수정이 모두 끝났을 때입니다. 한도를 넘기면 `VolumeModificationRateExceeded`와 함께 다음 가능 시각이 오류 메시지에 찍힙니다.

- 크기 증가는 `optimizing` 상태가 되는 순간(보통 몇 초) 반영되고, 성능은 수정이 `completed`가 돼야 온전히 나옵니다. 1 TiB 볼륨은 최대 6시간까지 걸릴 수 있고, 초기화가 안 끝난 볼륨은 더 오래 걸립니다.
- 요금은 수정을 시작한 시점부터 새 구성 기준으로 과금되고, 시작한 수정은 취소할 수 없습니다.
- 실무 규칙은 "한 번에 목표 스펙으로"입니다. 여러 번 조금씩 올리면 4회 한도를 일찍 소진합니다. 야간 배치와 주간 피크처럼 반복 패턴이 있으면 배치 전에 올리고 끝나면 내리는 스케줄이 가능해졌습니다(AWS 블로그 예시는 이 방식으로 월 약 30% 절감).

### 3.2 Multi-AZ volumes — 같은 리전 두 AZ에 동기 복제

2026-11-30에 나온 Multi-AZ volumes는 하나의 볼륨 ID로 활성 AZ와 대기 AZ 두 곳에 데이터를 **동기 복제**합니다. 쓰기는 두 복제본에 모두 저장된 뒤 애플리케이션에 확인되므로 **RPO 0**입니다. 대기 AZ에 인스턴스를 미리 붙여 둘 수는 있지만, 페일오버 전까지 읽기·쓰기·마운트는 되지 않습니다.

- **전환.** `FailoverVolumes` API 한 번으로 대기 복제본을 활성으로 올립니다. 99%의 경우 10초 미만에 끝나도록 설계됐고, 자동 페일오버는 없습니다.
- **내구성.** gp3 Multi-AZ 99.9999%(6 nines), io2 Multi-AZ 99.99999999%(10 nines)입니다.
- **지원 범위.** gp3·io2만, 부팅·데이터 볼륨 모두 가능, 인스턴스당 최대 64개까지 붙일 수 있습니다. 볼륨은 **생성할 때만** Multi-AZ로 정할 수 있고 `ModifyVolume`로 단일 AZ 볼륨을 바꿀 수 없습니다(스냅샷을 떠서 새로 만들어야 합니다). 스냅샷과 AMI는 Multi-AZ 구성을 유지하지 않습니다.
- **제약.** Multi-Attach, Fast Snapshot Restore, Volume Clone, Spot Instances, Auto Scaling 그룹, 루트 볼륨 교체, 볼륨 복사(Copy volume), EC2 관리형 인스턴스, NVMe 예약, TRIM을 지원하지 않습니다. 미국 서부(캘리포니아), 바레인, UAE, GovCloud, 중국 리전에는 없습니다.
- **지연·비용.** 읽기 지연은 단일 AZ와 비슷하지만 쓰기는 AZ 간 왕복이 더해집니다. 가격은 gp3·io2 모두 스토리지·IOPS·처리량이 2배입니다(서울 gp3 $0.1824/GiB, IOPS $0.0114, 처리량 $0.0912).
- **권한.** `ec2:MultiAzConfigurationType` 조건 키(`multi-az-1`)로 생성·연결·수정·스냅샷·페일오버를 제어하고, `ec2:AvailabilityZone`·`ec2:AvailabilityZoneId`에는 활성·대기 두 AZ가 모두 들어갑니다. AZ 단위로 권한을 좁혀 둔 정책은 검토가 필요합니다.

### 3.3 Volume Clones — 같은 AZ에서 즉시 시점 복사

2025-10-14에 나온 Volume Clones는 같은 AZ의 볼륨을 **한 번의 API 호출**로 즉시 복사합니다. 복사본은 몇 초 안에 붙여 쓸 수 있고, 데이터는 백그라운드로 복사됩니다.

- **조건.** 같은 계정·같은 AZ, **암호화된 원본만**, 복사본 크기는 원본 이상이어야 하고, 볼륨 타입·크기·IOPS·처리량은 바꿀 수 있습니다. 모든 볼륨 타입을 지원하고 EBS CSI 드라이버로 EKS PVC 복제에도 씁니다.
- **일관성.** 스냅샷과 같은 **crash-consistent** 복사입니다. 애플리케이션 일관성이 필요하면 I/O를 멈추거나(PostgreSQL `pg_start_backup()`, XFS `xfs_freeze`) 먼저 해야 합니다.
- **성능.** 초기화가 끝날 때까지는 3,000 IOPS·125 MiB/s, 원본 프로비저닝 성능, 복사본 프로비저닝 성능 중 **가장 낮은 값**이 나옵니다. 초기화 중에도 원본 성능에는 영향이 없습니다.
- **요금.** 원본 데이터 1 GiB당 한 번 요금(서울 $0.000912/GiB, 버지니아 $0.0008/GiB)과 복사본 표준 볼륨 요금입니다.
- **백업 대체 아님.** AZ·리전 장애 대비는 스냅샷이 담당합니다. Volume Clones는 테스트·개발 환경용입니다. 볼륨 복사에는 FSR과 Provisioned Rate for Volume Initialization을 쓸 수 없습니다.

### 3.4 Recycle Bin — 삭제한 볼륨을 1~7일 되살린다

2025-11-20부터 Recycle Bin이 EBS 볼륨을 지원합니다. 실수로 지운 볼륨을 스냅샷 복원 없이 바로 되살릴 수 있어, 마지막 스냅샷과 삭제 시점 사이의 데이터 손실이 없습니다.

- 볼륨 보관 기간은 **1~7일**, 스냅샷·AMI는 1~365일입니다. 리전당 규칙 250개, 규칙당 태그 쌍 50개, 리전 수준 규칙의 제외 태그 최대 5쌍입니다.
- 복구한 볼륨은 태그·권한·암호화 설정을 그대로 유지하고 **기다림 없이 전체 성능**으로 씁니다.
- 추가 수수료는 없지만 보관 중인 볼륨·스냅샷은 일반 요금으로 과금됩니다.
- 규칙은 잠글 수 있고, 잠그면 해제 대기 기간(7~30일)이 지나야 수정·삭제할 수 있습니다.
- 아카이브 스냅샷도 규칙에 걸리면 Recycle Bin에 보관되며 아카이브 요금으로 과금됩니다.

## 4. 요금 — 서울과 버지니아 실제 단가

아래 표는 AWS Price List 파일에서 확인한 온디맨드 단가입니다(EC2 2026-12-01 유효, EFS 2026-12-10 발행). 달러는 USD, 월은 30일 기준입니다.

### 4.1 EBS 단가

| 항목 | 서울(ap-northeast-2) / 버지니아(us-east-1) |
|---|---|
| gp3 스토리지 | $0.0912 / $0.08 per GiB-mo |
| gp3 IOPS(3,000 초과분) | $0.0057 / $0.005 per IOPS-mo |
| gp3 처리량(125 MiB/s 초과분) | $0.0456 / $0.04 per MiBps-mo |
| gp3a 실사용량 | ≤500 GiB $0.0912 / $0.08, 초과분 $0.0684 / $0.06 per GiB-mo |
| gp3a IOPS·처리량 | gp3와 동일($0.0057, $0.0456 / $0.005, $0.04) |
| io2 스토리지 | $0.1278 / $0.125 per GiB-mo |
| io2 IOPS | $0.0666 / $0.065, 32,001~64,000 $0.0466 / $0.0455, 64,000 초과 $0.0326 / $0.0319 per IOPS-mo |
| io2a 실사용량 | ≤500 GiB $0.1278 / $0.125, 초과분 $0.1026 / $0.09 per GiB-mo |
| io2a IOPS | io2와 동일 |
| gp2 / st1 / sc1 | $0.114 / $0.10, $0.051 / $0.045, $0.0174 / $0.015 per GiB-mo |
| 스냅샷 Standard / Archive | $0.05 / $0.05, $0.0125 / $0.0125 per GiB-mo |
| 아카이브 복원 / 90일 전 조기 삭제 | $0.03 / $0.03 per GB, $0.0125 / $0.0125 per GiB-mo |
| Fast Snapshot Restore | $0.855 / $0.75 per 스냅샷·AZ·시간 |
| Volume Clone(1회) | $0.000912 / $0.0008 per GiB |
| 초기화 프로비저닝 레이트 | 100~200 MiB/s $0.0027 / $0.0024, 201~300 MiB/s $0.0041 / $0.0036 per GiB |
| Multi-AZ gp3 | $0.1824 / $0.16 per GiB-mo, IOPS $0.0114 / $0.010, 처리량 $0.0912 / $0.08 |
| Multi-AZ io2 | $0.2556 / $0.25 per GiB-mo, IOPS $0.1332 / $0.13(32,001~64,000 $0.0932 / $0.091, 초과 $0.0653 / $0.0637) |

### 4.2 EFS 단가

| 항목 | 서울 / 버지니아 |
|---|---|
| Standard 스토리지 | $0.33 / $0.30 per GiB-mo |
| Infrequent Access(IA) | $0.0272 / $0.025 per GiB-mo(Elastic Throughput 파일 시스템은 $0.02 / $0.016) |
| Archive | $0.01 / $0.008 per GiB-mo |
| IA 읽기·쓰기(전환 포함) | $0.011 / $0.01 per GB |
| Archive 읽기·쓰기(티어링 포함) | $0.033 / $0.03 per GB |
| Elastic Throughput 읽기 / 쓰기 | 읽기 $0.03 / $0.03, 쓰기 $0.07 / $0.06 per GB |
| Provisioned Throughput | $6.60 / $6.00 per MiBps-mo |
| One Zone / One Zone IA | $0.176 / $0.16, $0.0145 / $0.0133 per GiB-mo |

### 4.3 계산 예제 (서울)

**EBS gp3 vs gp3a — 1,000 GiB 볼륨, 3,000 IOPS·125 MiB/s.**

| 시나리오 | 월 비용 |
|---|---|
| gp3 1,000 GiB(기본 성능 포함) | 1,000 × $0.0912 = **$91.20** |
| gp3a 1,000 GiB 프로비저닝, 실사용 300 GiB | 300 × $0.0912 = $27.36 + 3,000 × $0.0057 = $17.10 + 125 × $0.0456 = $5.70 → **$50.16** |
| gp3a, 실사용 800 GiB | 500 × $0.0912 = $45.60 + 300 × $0.0684 = $20.52 + $22.80 → **$88.92** |
| gp3a, 실사용 1,000 GiB(가득 참) | $45.60 + 500 × $0.0684 = $34.20 + $22.80 → $102.60(이 크기에서는 gp3가 저렴) |

1,000 GiB 볼륨이라면 실사용량이 약 **830 GiB** 아래일 때 gp3a가 gp3보다 쌉니다. 1,500 GiB를 가득 채우면 gp3a는 $45.60 + 1,000 × $0.0684 = $68.40 + $22.80 = $136.80으로 gp3($136.80)와 같아지고, 그보다 큰 볼륨은 가득 채워도 gp3a가 쌉니다. 이 계산이 공식 가이드의 "1.5 TiB 초과 → gp3a"와 맞습니다.

**EBS io2 vs io2a — 1,000 GiB, 10,000 IOPS.**

| 시나리오 | 월 비용 |
|---|---|
| io2 | 1,000 × $0.1278 = $127.80 + 10,000 × $0.0666 = $666.00 → **$793.80** |
| io2a, 실사용 400 GiB | 400 × $0.1278 = $51.12 + $666.00 → **$717.12** |
| io2a, 실사용 800 GiB | 500 × $0.1278 = $63.90 + 300 × $0.1026 = $30.78 + $666.00 → **$760.68** |

io2a는 io2와 단가가 같고 실사용량으로만 청구되므로, 500 GiB를 넘겨 쓰지 않는 한 항상 io2 이하입니다.

**EFS — 1,000 GiB, 서울.**

| 시나리오 | 월 비용(접근·티어링 별도) |
|---|---|
| 전부 Standard | 1,000 × $0.33 = **$330.00** |
| Standard 100 + IA 800 + Archive 100 | $33.00 + 800 × $0.0272 = $21.76 + 100 × $0.01 = $1.00 → **$55.76** |

여기에 일회성 티어링 요금(IA로 800 GiB → $0.011 × 800 = $8.80, Archive 100 GiB → $0.033 × 100 = $3.30)과 실제 읽기 요금이 붙습니다. 전부 Standard로 둘 때보다 약 83% 싸지만, 자주 읽는 데이터를 IA로 내리면 읽기 $0.011/GB가 붙으므로 30일 규칙을 실제 접근 패턴과 맞춰야 합니다.

### 4.4 단가에서 나오는 판단

- **gp3a의 손익분기점은 "안 쓰는 공간 250 GiB"**입니다. 프로비저닝이 크고 사용률이 낮을수록 이득이 커지고, 100% 가까이 쓰면서 1.5 TiB 미만이면 gp3가 낫습니다.
- **io2는 무조건 io2a로 바꿀 후보**입니다. 같은 성능·내구성·단가에 실사용량 과금이고, AWS도 io2 대신 io2a를 쓰라고 권고합니다.
- **FSR은 켜 둔 시간이 비용**입니다. 버지니아 $0.75/시간, 서울 $0.855/시간이므로 스냅샷 1개·AZ 1개를 한 달 켜 두면 $540 / $615.60입니다. 하루 이틀 대량 기동이 끝나면 꺼야 합니다.
- **스냅샷 아카이브는 90일 이상 보관용**입니다. Standard $0.05 → Archive $0.0125로 75% 싸지만, 꺼낼 때 $0.03/GB와 최대 72시간이 걸리고 90일 전 삭제에는 남은 기간 요금이 붙습니다. 월·분기·연간 스냅샷에만 쓰고, 매일 찍는 증분 스냅샷은 Standard에 둡니다(아카이브는 항상 전체 스냅샷이라 더 큽니다).
- **Multi-AZ는 2배 가격**입니다. AZ 장애 때 RPO 0과 10초 페일오버가 꼭 필요한 워크로드에만 쓰고, 그렇지 않으면 교차 AZ 복제나 스냅샷 복원으로 충분합니다.

## 5. 스냅샷·초기화·Multi-Attach

### 5.1 스냅샷 동작과 비용

EBS 스냅샷은 S3에 저장되는 **증분** 백업입니다. 첫 스냅샷은 전체 블록이고, 이후 스냅샷은 변경된 블록만 새로 저장합니다. 스냅샷을 지울 때는 그 스냅샷에만 있는 블록만 지워지므로 비용은 "볼륨 크기 × 스냅샷 수"가 아니라 실제 변경량에 가깝습니다. TRIM을 켠 볼륨에서는 지운 블록이 새 스냅샷에 빠집니다.

- **보관 정책은 DLM(Data Lifecycle Manager)**으로 만듭니다. 스냅샷 수명 주기 정책(보존 기간, 아카이브 티어 전환, 교차 리전 복사, FSR 활성화), AMI 수명 주기 정책, 이벤트 기반 정책이 있고, 2026년에는 Multi-AZ 볼륨용 스냅샷 정책도 추가됐습니다.
- **아카이브 스냅샷의 제약**을 기억해야 합니다. 아카이브 스냅샷은 항상 **전체 스냅샷**이라 증분 스냅샷보다 큽니다. Standard로 복원하기 전에는 볼륨 생성·공유·복사에 쓸 수 없고, 복원에 최대 72시간이 걸립니다. 90일 최소 보관이며, 임시 복원(temporary restore) 중에는 Standard 사본과 Archive 원본에 **이중 과금**됩니다.
- 아카이브 스냅샷은 `RestoreSnapshotTier`로 Standard로 올리며, 복원 후에는 Standard 요금($0.05/GiB-mo)이 붙습니다.

### 5.2 새 볼륨이 느린 이유 — 초기화 전략 4가지

스냅샷에서 만든 볼륨은 모든 블록이 S3에서 볼륨으로 내려오기 전까지 성능이 출렁입니다. 빈 볼륨은 생성 즉시 최대 성능이 나오지만, 스냅샷 복원은 그렇지 않습니다.

| 방법 | 특징과 쓸 때 |
|---|---|
| 기본(lazy) | 첫 접근 블록을 그때그때 내려받음. 지연이 튀고 완료 시간 예측이 어려움. 민감하지 않은 소량 복원 |
| Fast Snapshot Restore(FSR) | 스냅샷·AZ 조합을 미리 활성화. 16 TiB 이하, 최대 64,000 IOPS·1,000 MiB/s까지 즉시 성능. 리전당 5개(증가 요청 가능), 켜 둔 시간만큼 과금. 자주 대량 기동하는 AMI·DR에 |
| Provisioned Rate for Volume Initialization(PRVI) | 생성 시 100~300 MiB/s를 지정하고 **스냅샷 데이터 크기** 기준으로 일회성 과금(서울 100~200 MiB/s $0.0027/GiB, 201~300 $0.0041/GiB). 리전 합계 5,000 MiB/s 한도. 예측 가능한 대량 기동, 16 TiB 초과, 일회성 복원에 |
| Volume Clone | 같은 AZ 즉시 사용, 백그라운드 복사. 테스트·개발 환경에 |

PRVI는 100 GiB짜리 스냅샷 데이터를 300 MiB/s로 지정하면 약 341초(100 GiB / 300 MiB/s) 만에 끝나고 비용은 $0.41입니다. 같은 복원을 FSR로 하려면 스냅샷을 미리 여러 AZ에 켜 두어야 하므로, **한 번 쓰고 마는 복원은 PRVI, 하루에도 여러 번 대량으로 만들면 FSR**이 맞습니다. FSR이 켜진 스냅샷에 PRVI 속도를 지정하면 PRVI가 우선합니다. PRVI는 스냅샷 데이터 크기 기준이고, 요청이 실패하면 과금되지 않지만 생성을 시작한 뒤 볼륨을 지워도 요금은 청구됩니다. 평균 속도는 지정값의 10% 안에 99%의 시간 동안 들어오도록 제공됩니다.

### 5.3 초기화 상태 확인

2025-07-16부터 `describe-volume-status`로 초기화 진행률을 볼 수 있습니다. `InitializationStatusDetails`에 초기화 유형(`default`·`provisioned-rate`·`volume-copy`), 진행률 0~100, 초기화 상태(`initializing`·`completed`)가 나오고, PRVI로 만든 볼륨은 예상 남은 시간(`EstimatedTimeToCompleteInSeconds`)도 표시됩니다. 정보 갱신은 최대 5분 늦을 수 있고, FSR로 만든 볼륨은 생성 직후 100%로 표시됩니다. 초기화가 끝나면 EventBridge 이벤트가 5분 안에 발행되므로, 애플리케이션 기동을 이 이벤트나 `initialization-state=completed`에 걸면 됩니다.

```mermaid
sequenceDiagram
  participant App as 애플리케이션
  participant API as EC2 API
  participant Vol as 새 볼륨
  App->>API: CreateVolume(rate 300)
  API->>Vol: 생성·active
  App->>API: describe-volume-status
  API-->>App: initializing 40%·남은 90초
  Vol->>Vol: S3에서 블록 다운로드
  API-->>App: completed + EventBridge
  App->>Vol: 마운트·트래픽 투입
```

### 5.4 Multi-Attach — 여러 인스턴스가 같은 볼륨을

Multi-Attach는 하나의 볼륨을 **같은 AZ의 Nitro 인스턴스 최대 16대**에 동시에 붙이는 기능입니다. `io1`·`io2`·`io2a`만 지원하고(Windows는 `io2`·`io2a`만), 추가 요금은 없습니다.

- 모든 인스턴스가 읽기·쓰기 권한을 가지므로, **XFS·EXT4 같은 일반 파일 시스템은 쓰면 안 됩니다.** 여러 서버가 동시에 쓰도록 설계된 클러스터 파일 시스템(GFS2, OCFS2 등)을 쓰고, NVMe 예약(`nvme resv-*`)으로 I/O 펜싱을 걸어야 합니다. 펜싱과 쓰기 순서는 애플리케이션이 책임집니다.
- 부팅 볼륨은 안 되고, 인스턴스 시작 시에 켤 수 없으며(볼륨을 만든 뒤 활성화), 인스턴스당 블록 디바이스 매핑 하나에만 붙습니다.
- CloudWatch 지표는 연결된 모든 인스턴스 합산으로만 나옵니다. 개별 인스턴스 성능은 볼 수 없습니다.
- TRIM 명령도 쓰기와 같은 쓰기 순서·펜싱 규칙을 따르고, 연결마다 `TrimState`가 따로 있습니다.
- 마지막 인스턴스가 종료될 때의 delete-on-termination 설정이 볼륨 삭제를 결정하므로, 모든 인스턴스에 같은 설정을 두는 것이 안전합니다.
-Multi-Attach 볼륨끼리는 `io1`·`io2`·`io2a` 사이에서만 볼륨 타입을 바꿀 수 있습니다. 다른 타입으로는 바꿀 수 없습니다.

## 6. EFS 실무 설계

### 6.1 파일 시스템 유형과 스토리지 클래스

EFS는 NFSv4.1(과 v4.0) 프로토콜의 공유 파일 스토리지로, Windows 인스턴스는 지원하지 않습니다.

- **Regional**(권장)은 여러 AZ에 데이터를 복제하고 가용성 SLA 99.99%, 내구성 11 nines입니다. **One Zone**은 단일 AZ에만 저장해 AZ 손실 시 데이터를 잃을 수 있고 SLA는 99.9%이며, One Zone 파일 시스템은 AWS Backup으로 자동 백업됩니다. 서울은 `apne2-az1·2·3`에서 One Zone을 만들 수 있습니다.
- **스토리지 클래스**는 Standard, Infrequent Access(IA), Archive 세 가지입니다. 새 데이터는 항상 Standard에 먼저 쓰이고, Lifecycle Management가 마지막 접근 시각을 기준으로 IA·Archive로 내립니다.

| 클래스 | 지연·최소 과금·특징 |
|---|---|
| Standard | 첫 바이트 1ms 미만(읽기 약 1ms, 쓰기 약 2.7ms), 최소 과금 없음. 활성 데이터, SSD 지연 |
| Infrequent Access | 첫 바이트 수십 ms, 파일당 128 KiB 최소 과금. 분기에 몇 번 접근하는 데이터, 읽기·쓰기 GB 과금 |
| Archive | 첫 바이트 수십 ms, 파일당 128 KiB·90일 최소 보관. 1년에 몇 번 접근, **Elastic Throughput 전용** |

- **Lifecycle 기본값**은 "30일 미접근 → IA", "90일 미접근 → Archive"이고, "Standard로 되돌리기"는 기본값이 **꺼짐**입니다. 자주 다시 읽는 파일이 있으면 Intelligent-Tiering의 "첫 접근에 Standard로" 정책을 켜야 합니다. 켜지 않으면 IA·Archive에 남아 계속 읽기 요금이 붙습니다.
- Archive 정책을 쓰는 파일 시스템은 **Bursting·Provisioned 처리량 모드로 바꿀 수 없습니다**(Elastic 고정). Archive는 수명 주기 정책의 파일 단위 전환이고 파일 시스템 설정이 아닙니다.
- **접근 시 타이머가 초기화**되고, 메타데이터(이름·소유자·디렉터리 구조)는 항상 Standard에 있습니다. IA·Archive 파일에 대한 쓰기는 Standard에 먼저 쓰이고 24시간이 지나야 다시 내려갈 수 있습니다. 전환은 Standard와 IA 사이에서 파일 단위로 일어나며, 파일 시스템 전체에 적용됩니다.
- **128 KiB 최소 과금**이 함정입니다. 작은 파일이 수만 개면 IA·Archive에 내려도 표에 보이는 GB보다 청구가 커지고, 티어링(쓰기)과 읽기 요금까지 붙습니다. 작은 파일 위주 데이터셋은 IA 전환에서 제외하는 것이 낫습니다.

### 6.2 처리량 모드 — Elastic·Provisioned·Bursting

| 모드 | 특징과 쓸 때 |
|---|---|
| Elastic(기본·권장) | 활동량에 맞춰 자동 확장, 전송한 GB만 과금(서울 읽기 $0.03, 쓰기 $0.07). 버스트 크레딧 없음. 예측 어려운 워크로드나 평균:피크 비율 5% 이하 |
| Provisioned | 지정한 MiB/s를 보장($6.60/MiBps-mo). Standard 저장량에서 나오는 기본 처리량 초과분만 과금. 평균:피크 비율 5% 이상의 일정한 고부하 |
| Bursting | Standard 저장량 1 GiB당 50 KiB/s 기본, 크레딧이 있으면 TiB당 100 MiB/s(최소 100 MiB/s)까지 버스트, 없으면 TiB당 50 MiB/s(최소 1 MiB/s). 처리량 요금 없음 |

- **파일 시스템 상한(Elastic, Regional).** 서울을 포함한 11개 리전(오하이오, 버지니아, 오리건, 뭄바이, 서울, 싱가포르, 시드니, 도쿄, 프랑크푸르트, 아일랜드, 런던)은 읽기 **60 GiB/s**, 쓰기 **5 GiB/s**이고, 나머지 리전은 읽기 20 GiB/s, 쓰기 1 GiB/s입니다. Provisioned는 읽기 3~10 GiB/s·쓰기 1~3.33 GiB/s, Bursting은 읽기 3~5 GiB/s·쓰기 1~3 GiB/s입니다.
- **클라이언트당 상한.** Elastic은 `amazon-efs-utils` 2.0 이상이나 EFS CSI 드라이버로 마운트하면 읽기·쓰기 합쳐 1,500 MiB/s, 그 밖에는 500 MiB/s입니다. Provisioned·Bursting은 500 MiB/s입니다. 이 차이 때문에 대용량 노드를 쓸 때는 `amazon-efs-utils` 버전을 확인해야 합니다.
- **IOPS.** Elastic Regional은 기본적으로 자주 읽는 데이터 읽기 250,000, 드물게 읽는 데이터 읽기 90,000, 쓰기 50,000이고 최대 10배까지 증가 요청이 가능합니다. Provisioned는 읽기 55,000·쓰기 25,000, Bursting과 One Zone은 읽기 35,000·쓰기 7,000입니다. NFS 요청은 실제 크기와 4 KiB 중 큰 값으로 처리량에 계산됩니다.
- **성능 모드.** General Purpose가 기본이고 가장 낮은 지연을 줍니다. Max I/O는 이전 세대 모드로 지연이 더 높고 One Zone·Elastic과 함께 쓸 수 없으므로, 공식 문서도 General Purpose를 권장합니다.

### 6.3 마운트·액세스 포인트·보안

- **액세스 포인트**는 파일 시스템당 최대 **10,000개**입니다(2025-02-10에 1,000에서 확대, 증가 요청 가능). 액세스 포인트마다 POSIX 사용자(UID/GID)와 루트 디렉터리를 강제해 애플리케이션별로 권한과 데이터를 격리할 수 있습니다. EKS에서는 EFS CSI 드라이버가 PVC마다 액세스 포인트를 만듭니다.
- **마운트.** `amazon-efs-utils`로 `-o tls`(전송 암호화), `-o iam`(NFS 클라이언트 IAM 인가), `accesspoint=` 옵션을 씁니다. `/etc/fstab`에는 `_netdev,nofail,noresvport,tls,iam`을 넣어 부팅 순서와 네트워크 끊김에 대비합니다. 보안 그룹은 NFS용 TCP 2049를 열고, 마운트 타깃은 각 AZ에 하나씩 둡니다.
- **IAM 인가.** `elasticfilesystem:ClientMount` 등으로 NFS 클라이언트 접근을 IAM으로 제어할 수 있습니다. `-o iam` 마운트와 함께 쓰면 인스턴스 프로파일이 곧 파일 접근 권한이 됩니다.
- **암호화.** 2026년 12월부터 **모든 신규 파일 시스템이 자동으로 암호화**됩니다(2026-12-14 문서 반영). API에 `Encrypted=false`를 보내도 암호화되고, 기본 KMS 키는 AWS 관리형 `aws/elasticfilesystem`이며 고객 관리형 키를 지정할 수도 있습니다. 생성 후에는 암호화 설정을 바꿀 수 없으므로, 기존 비암호화 파일 시스템은 복제(Replication)로 새 암호화 파일 시스템을 만들어 옮겨야 합니다. 신규 생성에 한해 `elasticfilesystem:Encrypted` 조건 키는 항상 `true`로 평가됩니다.

### 6.4 EFS 선택 흐름

```mermaid
flowchart TB
  A{"평균:피크 5% 이상?"}
  A -- "예" --> P["Provisioned Throughput"]
  A -- "아니오" --> E["Elastic Throughput"]
  E --> T{"AZ 하나면 충분한가?"}
  T -- "예" --> OZ["One Zone"]
  T -- "아니오" --> R["Regional"]
  E --> L{"오래 안 쓴 파일 많은가?"}
  L -- "아니오" --> S["Standard 유지"]
  L -- "예" --> C{"작은 파일이 대부분인가?"}
  C -- "예" --> S2["IA 전환 제외"]
  C -- "아니오" --> IA["30일 IA → 90일 Archive"]
```

## 7. 실무 코드·모니터링·트러블슈팅·체크리스트

### 7.1 AWS CLI — gp3a·TRIM·초기화·아카이브·Recycle Bin

```bash
# 1) gp3a 볼륨 생성: 크게 잡고 3,000 IOPS·125 MiB/s만 프로비저닝(TRIM은 기본 켜짐)
aws ec2 create-volume \
  --availability-zone ap-northeast-2a \
  --size 2048 --volume-type gp3a --iops 3000 --throughput 125 \
  --trim-on-attach enabled

# 2) 기존 gp3 → gp3a 무중단 전환. TRIM은 완료 후 한 번 detach/reattach해야 적용된다
aws ec2 modify-volume --volume-id vol-0123456789abcdef0 \
  --volume-type gp3a --iops 3000 --throughput 125
aws ec2 describe-volumes-modifications --volume-ids vol-0123456789abcdef0

# 3) TRIM 속성·상태 확인
aws ec2 describe-volumes --volume-ids vol-0123456789abcdef0 \
  --query 'Volumes[0].{type:VolumeType,trimOnAttach:TrimOnAttach,trimState:TrimState}'

# 4) 스냅샷에서 300 MiB/s 초기화로 생성하고 진행률 확인
aws ec2 create-volume --availability-zone ap-northeast-2a \
  --snapshot-id snap-0123456789abcdef0 --volume-type gp3 \
  --size 500 --iops 16000 --throughput 1000 \
  --volume-initialization-rate 300
aws ec2 describe-volume-status --volume-ids vol-0123456789abcdef0 \
  --query 'VolumeStatuses[0].InitializationStatusDetails'

# 5) 오래된 스냅샷을 아카이브 티어로(90일 최소 보관)
aws ec2 modify-snapshot-tier --snapshot-id snap-0123456789abcdef0 --storage-tier archive

# 6) 삭제한 볼륨을 7일 보관하는 리전 수준 Recycle Bin 규칙
aws rbin create-rule --resource-type EBS_VOLUME \
  --retention-period RetentionPeriodValue=7,RetentionPeriodUnit=DAYS \
  --description "EBS volume 7-day recycle bin"
```

### 7.2 Linux — fstrim과 EFS 마운트

```bash
# NVMe가 discard를 지원하는지 확인(DISC-GRAN·DISC-MAX가 0이 아니면 TRIM 가능)
lsblk --discard /dev/nvme1n1

# 주기 TRIM 권장. discard 마운트 옵션은 삭제 폭주 때 프로비저닝 IOPS를 잡아먹는다
sudo systemctl enable --now fstrim.timer
systemctl list-timers fstrim.timer

# EFS: amazon-efs-utils + TLS + IAM + 액세스 포인트
sudo mount -t efs -o tls,iam,accesspoint=fsap-0123456789abcdef0 \
  fs-0123456789abcdef0:/ /mnt/efs

# /etc/fstab
# fs-0123456789abcdef0:/ /mnt/efs efs _netdev,nofail,noresvport,tls,iam,accesspoint=fsap-0123456789abcdef0 0 0
```

### 7.3 Terraform — EFS Lifecycle과 액세스 포인트

```hcl
resource "aws_efs_file_system" "data" {
  throughput_mode = "elastic"
  encrypted       = true

  lifecycle_policy {
    transition_to_ia                    = "AFTER_30_DAYS"
    transition_to_archive               = "AFTER_90_DAYS"
    transition_to_primary_storage_class = "AFTER_1_ACCESS"
  }
}

resource "aws_efs_access_point" "app" {
  file_system_id = aws_efs_file_system.data.id

  posix_user {
    uid = 1000
    gid = 1000
  }

  root_directory {
    path = "/app"
    creation_info {
      owner_uid   = 1000
      owner_gid   = 1000
      permissions = "755"
    }
  }
}
```

### 7.4 모니터링 지표

| 대상 | 지표와 의미 |
|---|---|
| EBS 성능 | `VolumeReadOps`·`VolumeWriteOps`, `VolumeQueueLength`(대기 중 I/O), `VolumeReadLatency`·`VolumeWriteLatency`(Nitro, 1분), `VolumeThroughputPercentage`·`VolumeConsumedReadWriteOps`(io1·io2·io2a) |
| EBS 버스트·용량 | `BurstBalance`(gp2·st1·sc1), `VolumeConsumedBytes`(Adaptive 실사용량), 상세 성능 통계 `trim_ops`(TRIM 트래픽) |
| EFS 처리량·IOPS | `MeteredIOBytes`(Elastic 과금 GB), `BurstCreditBalance`(Bursting), `PercentIOLimit`(IOPS 한도 근접도) |
| EFS 용량·연결 | `StorageBytes`(StorageClass 차원별 Standard·IA·Archive), `ClientConnections`, 복제 시 `TimeSinceLastSync` |

### 7.5 증상별 트러블슈팅

| 증상 | 원인과 해결 |
|---|---|
| gp3 80,000 IOPS로 설정이 거부됨 | 볼륨이 160 GiB 미만(500 IOPS/GiB). 크기를 늘리거나 io2a로 전환 |
| gp3 2,000 MiB/s 설정이 거부됨 | IOPS 8,000 미만이거나 16 GiB 미만(0.25 MiB/s per IOPS). IOPS를 함께 올림 |
| gp3a로 바꿨는데 청구가 그대로 | `VolumeConsumedBytes` 확인. 전환 볼륨은 detach/reattach 전까지 TRIM 미적용, OS의 `fstrim.timer` 동작 여부, DB preallocate 여부 확인 |
| TRIM을 켰는데 스냅샷이 그대로 큼 | 기존 스냅샷은 불변. TRIM 이후 **새로 찍은** 스냅샷부터 빠짐. 512 KiB 경계 정렬도 확인 |
| TRIM이 켜지지 않음 | Xen 인스턴스, Local Zones·Wavelength·Outposts, Multi-AZ 볼륨, 중동·중국·유럽 주권 클라우드, `trn2`·`trn2u`·`p6e-gb300`은 미지원 |
| fstrim을 돌린 뒤 서비스가 느려짐 | TRIM이 프로비저닝 IOPS·처리량을 소모. 새벽 저부하에 주기 실행하고 `discard` 마운트 옵션은 제거 |
| Elastic Volumes 수정이 `VolumeModificationRateExceeded` | 롤링 24시간 4회 한도. 오류에 찍힌 시각까지 기다리고, 여러 번 나누지 말고 목표 스펙으로 한 번에 |
| Multi-AZ로 바꾸려니 실패 | `ModifyVolume`로는 불가. 스냅샷을 떠서 Multi-AZ로 새로 생성. 지원 리전·IAM `ec2:MultiAzConfigurationType` 확인 |
| Multi-AZ 쓰기 지연이 커짐 | AZ 간 왕복이 더해짐. 대표 워크로드로 벤치마크하고 큐 깊이를 늘리거나 단일 AZ + 앱 복제로 전환 |
| Multi-Attach에서 파일 시스템이 깨짐 | XFS·EXT4는 다중 서버 동시 쓰기 불가. 클러스터 파일 시스템과 NVMe 예약 펜싱을 적용 |
| 스냅샷 복원 볼륨이 처음에 느림 | 초기화 중. `describe-volume-status` 확인, PRVI(100~300 MiB/s)나 FSR 사용 |
| FSR 비용이 예상보다 큼 | 스냅샷×AZ×시간 과금(서울 $0.855/시간, 월 $615.60). 대량 기동 기간에만 켜고 끝나면 끔 |
| 아카이브 스냅샷으로 볼륨 생성 실패 | 먼저 Standard로 복원(최대 72시간, $0.03/GB). 90일 전 삭제·복원은 남은 기간 요금 |
| EFS가 갑자기 느려짐 | Bursting이면 `BurstCreditBalance` 소진 → Elastic 전환. `PercentIOLimit` 확인, 클라이언트당 1,500 MiB/s는 `amazon-efs-utils` 2.0 이상 필요 |
| EFS IA 비용이 Standard보다 커짐 | 파일당 128 KiB 최소 과금과 전환·읽기 GB 요금. 작은 파일은 IA 전환에서 제외 |
| Archive 정책 뒤 처리량 모드를 못 바꿈 | Archive가 있는 파일 시스템은 Elastic 고정(Bursting·Provisioned 전환 불가) |
| EFS 마운트가 타임아웃 | 보안 그룹 TCP 2049, AZ별 마운트 타깃, DNS, `-o iam` 사용 시 IAM 권한 확인 |
| 새 EFS가 원치 않게 암호화됨 | 2026년 12월부터 신규 파일 시스템은 항상 암호화. 기존 비암호화는 변경 불가 → 복제로 이전 |

### 7.6 실무 체크리스트 12항목

1. 데이터 모양으로 스토리지를 골랐는가. 한 인스턴스의 블록 I/O는 EBS, 여러 인스턴스가 공유하는 파일 트리는 EFS, 키로 읽고 쓰는 데이터는 S3다.
2. gp3 한도(64 TiB·80,000 IOPS·2,000 MiB/s)와 조건(160 GiB, 8,000 IOPS·16 GiB, Outposts 예외)을 확인했는가. RAID 없이 한 볼륨으로 해결되는지 검토했는가.
3. 볼륨의 프로비저닝 크기와 실사용량을 비교했는가(Compute Optimizer). 미사용 공간 250 GiB 초과·1.5 TiB 초과면 gp3a, 부팅 볼륨은 gp3다.
4. gp3a는 무료 기본 성능이 없다는 점(3,000 IOPS·125 MiB/s에 월 $22.80, 서울)을 예산에 넣었는가. io2는 io2a로 바꿀 후보로 봤는가.
5. TRIM을 켰는가. gp3a·io2a는 기본, 그 외는 `TrimOnAttach=enabled` 후 detach/reattach. OS에 `fstrim.timer`를 켜고 정기 스냅샷 전에 돌리는가.
6. Elastic Volumes는 롤링 24시간 4회 한도이고, 완료 즉시 다음 변경이 가능하다는 것을 운영 절차에 넣었는가. 수정은 한 번에 목표 스펙으로 하는가.
7. Multi-AZ는 RPO 0이 필요한 곳에만 쓰는가. 2배 가격, 쓰기 지연 증가, in-place 전환 불가, Multi-Attach·FSR·TRIM 미지원, 지원 리전을 확인했는가.
8. 스냅샷은 DLM으로 보존 기간을 정하고, 90일 이상 보관분만 Archive로 내리는가. 아카이브는 전체 스냅샷·복원 72시간·$0.03/GB를 감안했는가.
9. 실수 삭제 대비로 Recycle Bin 볼륨 규칙(1~7일)을 걸었는가. 보관 중에도 일반 요금이 붙는다는 것을 알고 있는가.
10. 초기화 전략을 골랐는가. 일회성 복원은 PRVI(100~300 MiB/s), 반복 대량 기동은 FSR, 같은 AZ 테스트는 Volume Clone이다.
11. Multi-Attach는 클러스터 파일 시스템과 NVMe 예약 펜싱이 있을 때만 쓰는가. 부팅 볼륨·단일 인스턴스 지표·delete-on-termination 설정을 확인했는가.
12. EFS는 Regional + Elastic Throughput + Lifecycle(30일 IA, 90일 Archive, 첫 접근 시 Standard)을 기본으로 하고, 128 KiB 최소 과금·작은 파일 제외·Archive 고정·기본 암호화(2026-12)·TLS+IAM 마운트·액세스 포인트 격리를 적용했는가.

### 7.7 마무리

EBS와 EFS 설계는 결국 **"쓴 만큼 내는가, 잡아 둔 만큼 내는가"**와 **"데이터를 언제 꺼내야 하는가"**로 수렴합니다. 블록 I/O가 필요하면 gp3(또는 낮은 사용률·큰 볼륨은 gp3a)와 io2a를 쓰고, TRIM과 스냅샷 정책으로 쓸모없는 데이터를 청구에서 빼며, 초기화는 PRVI·FSR·Clone 중 빈도에 맞게 고릅니다. 여러 인스턴스가 같은 파일을 봐야 하면 EFS Regional에 Elastic Throughput을 기본으로 두고, Lifecycle로 30일 IA·90일 Archive를 내리되 작은 파일과 자주 읽는 데이터의 함정을 피합니다. 2026-11-30에 함께 나온 Adaptive Volumes·TRIM·Multi-AZ는 "크게 잡고 조금 쓰는" 볼륨과 AZ 장애 대비를 모두 바꿔 놓았으니, 다음 비용 점검 때 `VolumeConsumedBytes`와 스냅샷 크기부터 보는 것이 빠릅니다.

이 글의 연결로는, 객체 스토리지의 수명 주기와 비용 설계는 [S3 스토리지 클래스·수명 주기·보안](/posts/aws-s3-storage-classes-lifecycle-security-optimization/), 데이터베이스의 가용성 설계는 [Aurora PostgreSQL 아키텍처와 페일오버](/posts/aws-aurora-postgresql-architecture-failover-scaling-design/), 스토리지가 걸린 네트워크 경로는 [VPC·NAT 게이트웨이·PrivateLink](/posts/aws-vpc-nat-gateway-privatelink-networking-design/), EKS에서의 볼륨은 [EKS Auto Mode·Pod Identity·Access Entries](/posts/aws-eks-auto-mode-pod-identity-access-entries-design/), 관측은 [CloudWatch Logs·Metrics·Alarms](/posts/aws-cloudwatch-logs-metrics-alarms-omni-design/), 서버리스 스토리지 접근은 [Lambda 콜드 스타트·동시성·RDS Proxy](/posts/aws-lambda-cold-start-concurrency-rds-proxy-design/)를 참고하면 좋습니다.
