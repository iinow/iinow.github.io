---
layout: post
title: "AWS Lambda 실무 설계 — 콜드 스타트, SnapStart·Java 25, SQS 동시성, RDS Proxy, Managed Instances까지"
summary: "Lambda 콜드 스타트와 동시성, SQS 이벤트 소스 매핑, RDS Proxy 연결 풀을 공식 문서로 정리합니다. Java 25 AOT cache·SnapStart·Provisioned Concurrency와 2025년 나온 Managed Instances까지 비교합니다."
image: /img/og/aws-lambda-cold-start-concurrency-rds-proxy-design.png
image_alt: "AWS Lambda 실무 설계 — 콜드 스타트, SnapStart·Java 25, SQS 동시성, RDS Proxy, Managed Instances까지"
category: 개발
lang: ko
ref: aws-lambda-cold-start-concurrency-rds-proxy-design
---

<dl class="facts">
  <div><dt>vCPU 1개</dt><dd class="long">1,769<small>MB</small></dd></div>
  <div><dt>SQS 기본 한도</dt><dd class="long">1,250<small>동시</small></dd></div>
  <div><dt>Proxy 연결 수명</dt><dd class="long">24<small>시간</small></dd></div>
  <div><dt>관리 수수료</dt><dd class="long">15<small>%</small></dd></div>
</dl>

Lambda 함수는 호출마다 실행 환경을 하나 만들고, 그 안에서 핸들러 하나만 돌립니다. 그래서 처음에는 설정이 거의 없어 보입니다. 그런데 운영에 들어가면 느린 응답의 대부분이 핸들러 코드 밖에서 나옵니다. 새 실행 환경이 JVM을 올리고, 스프링 컨텍스트를 만들고, DB 커넥션을 맺는 시간 — 흔히 말하는 **콜드 스타트**입니다. 공식 문서는 콜드 스타트가 전체 호출의 1% 미만이고 100ms 미만에서 1초 이상까지 다양하다고 적습니다. 평균은 작아도, 트래픽이 몰리는 순간에 갈리는 p99는 그 나머지 1%가 만듭니다.

2025년 말에서 2026년 사이 Lambda의 바깥 조건도 많이 바뀌었습니다. **2025년 11월 14일**에는 **Java 25 관리형 런타임**이 정식 출시되면서 CDS가 프로젝트 Leyden의 **AOT cache**로 바뀌었고, SnapStart와 Provisioned Concurrency에서는 tiered compilation의 C1 정지도 풀렸습니다. 같은 해 11월 30일(re:Invent 2025)에는 **AWS Lambda Managed Instances**가 발표돼 VPC 안의 EC2 인스턴스 위에서 다중 동시성으로 함수를 돌릴 수 있게 됐습니다. 2026년 10월에는 Lambda Web Functions가 나오면서 기존 Lambda가 문서에서 "Event Function"으로 불리기 시작했습니다 — 이 글의 "Lambda"는 그 Event Function입니다. SQS 이벤트 소스 매핑에는 **프로비저닝 모드**(`ProvisionedPollerConfig`)가 생겼고, RDS Proxy는 연결 수명 24시간 같은 고정 한도와 liveness 체크 함정이 그대로 남아 있습니다.

이 글은 2026년 12월 기준 공식 AWS 문서(`docs.aws.amazon.com/lambda/`, Lambda 요금 페이지, `docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy-*`)를 기준으로 실행 모델부터 SQS 동시성, RDS Proxy 연결 풀, 비용·점검까지 실무 순서대로 정리합니다. 달러 가격은 특별한 언급이 없으면 미국 동부(버지니아 북부, us-east-1) 기준입니다.

1. 실행 환경과 콜드 스타트 — Init·Invoke·Shutdown, 1,769MB = 1 vCPU, Arm64
2. Java 25와 SnapStart vs Provisioned Concurrency — AOT cache, Uniqueness, 과금
3. AWS Lambda Managed Instances — 다중 동시성, EC2 과금 + 관리 수수료
4. 동시성과 SQS 이벤트 소스 매핑 — 기본 1,250, 프로비저닝 모드 100,000, 부분 배치 실패
5. VPC와 RDS Proxy 연결 풀 설계 — Hyperplane ENI, Pinning, 타임아웃 엔벨로프
6. 비용·모니터링·트러블슈팅, 체크리스트 12항목

## 1. 실행 환경과 콜드 스타트 — Init·Invoke·Shutdown, 1,769MB = 1 vCPU, Arm64

### 1.1 실행 환경 생명주기와 세 가지 제한 시간

Lambda는 호출을 실행 환경(execution environment)이라는 격리된 공간에서 처리합니다. 실행 환경의 생명주기는 **Init → Invoke → Shutdown** 세 단계이고, 호출이 끝나면 사라지지 않고 **얼려(freeze) 둔 채** 다음 호출을 기다립니다. 다시 호출이 오면 얼렸던 환경을 깨워 재사용하는 것이 **웜 스타트**입니다.

| 단계 | 하는 일 | 제한 시간 |
|---|---|---|
| Init | 확장 초기화, 런타임 부트스트랩, 핸들러 밖 정적 코드 실행 | 온디맨드 10초. Provisioned Concurrency·SnapStart·Managed Instances는 최대 15분 |
| Invoke | 핸들러 실행. 함수 타임아웃이 이 단계 전체를 제한 | 기본 3초, 최대 900초(Managed Instances 비동기·ESM은 5,400초) |
| Shutdown | 등록된 외부 확장 정리 후 종료, 타임아웃 시 SIGKILL | 확장 없음 0ms, 내부 확장 500ms, 외부 확장 2,000ms |

Init 단계가 온디맨드에서 10초를 넘기면 Lambda는 그 초기화를 버리고 첫 호출 시점에 함수 타임아웃만큼 다시 시도합니다. 로그에는 `INIT_REPORT Init Duration: ... Phase: init Status: timeout` 같은 줄이 남습니다. 반대로 Provisioned Concurrency, SnapStart, Managed Instances는 초기화에 15분까지 줄 수 있습니다 — 정확한 식은 **최대 130초 또는 설정된 함수 타임아웃(길어도 900초 상한) 중 큰 값**입니다. JVM과 스프링 부트를 올리는 Java 함수에 이 여유가 중요합니다.

호출이 끝난 실행 환경은 몇 시간에 한 번씩 Lambda가 강제로 회수해 런타임 패치를 적용합니다. 그래서 "웜 환경이 계속 살아 있다"고 가정하면 안 됩니다. 핸들러 밖 전역 변수는 재사용되지만, 그 환경이 사라지면 다시 만들어집니다. `/tmp`는 512MB에서 10,240MB까지 설정할 수 있고 같은 실행 환경의 다음 호출에서도 내용이 남습니다. 상수·클라이언트·커넥션 풀은 핸들러 밖에 두되, 남은 시간이나 호출별 상태는 핸들러 안에 두는 것이 기본형입니다.

콜드 스타트는 "코드 다운로드·환경 준비·초기화 코드 실행"이 모두 끝나기까지의 지연이고, 이 시간도 과금됩니다. 초기화 코드가 핸들러 밖에 있으면 그 시간이 `Duration`에 잡히고, `INIT_REPORT`의 Init Duration이 별도로 찍힙니다. 그래서 핸들러가 20ms만 쓰는 함수라도 콜드 스타트가 2초면 그 호출은 2초 넘게 청구됩니다.

### 1.2 메모리 비례 CPU와 Arm64(Graviton) 비용

Lambda의 CPU는 따로 고르지 않고 **메모리에 비례해서** 할당됩니다. 메모리는 128MB에서 10,240MB까지 1MB 단위로 정할 수 있고, **1,769MB에서 vCPU 1개** 수준이 되며 최대 6 vCPU까지 커집니다. CPU가 병목인 함수라면 메모리를 올려 단위 작업을 줄이는 편이 더 싸게 끝나는 경우가 많습니다. 반대로 메모리만 쓰고 CPU는 안 쓰는 함수에 1,769MB를 주면 그만큼 과금이 늘어납니다.

아키텍처는 **x86_64**와 **arm64** 중에서 고릅니다. arm64는 AWS Graviton 프로세서 위에서 돌고, 요청 요금은 같지만 GB-초당 단가가 x86보다 **20% 낮습니다**. AWS는 Graviton2 공개 당시 "같은 작업을 최대 19% 더 빠르게, 20% 더 싸게, 최대 34% 나은 가격 대비 성능"이라고 소개했습니다. 문서는 Lambda가 특정 Graviton 세대를 보장하지 않고 리전 하드웨어 상황에 따라 여러 세대에서 돌 수 있다고 적습니다 — 코드는 arm64(AArch64) 호환성만 지키면 됩니다. 네이티브 바이너리가 있는 의존성·레이어·확장·컨테이너 이미지는 arm64용으로 다시 빌드해야 합니다.

| 항목(us-east-1, 2026-12) | x86_64 | arm64(Graviton) | 메모 |
|---|---|---|---|
| 요청 | $0.20 / 100만 | $0.20 / 100만 | 비동기 이벤트는 256KB 초과분 64KB마다 요청 1건 추가 |
| Duration(첫 구간) | $0.0000166667 / GB-초 | $0.0000133334 / GB-초 | arm64가 20% 낮음 |
| Provisioned Concurrency | $0.0000041667 / GB-초 | $0.0000033334 / GB-초 | 설정한 시간만큼 과금 |
| Provisioned Concurrency 실행 중 Duration | $0.0000097222 / GB-초 | $0.0000077778 / GB-초 | 요청 요금은 별도 |
| 임시 스토리지 | 512MB 무료, 초과분 $0.0000000309 / GB-초 | 같음 | 512MB~10,240MB |
| 무료 티어 | 월 100만 요청 + 400,000 GB-초 | 같음 | 요청·GB-초 합산 |

요금이 낮아도 호출 자체가 늘면 이야기가 달라집니다. 1,000만 호출, 평균 200ms, 1GB 기준으로 계산하면 x86은 약 $28.47, arm64는 약 $23.13입니다. arm64 전환은 대개 설정 한 줄에 가깝지만, 컨테이너 이미지나 JNI를 쓰는 Java 함수는 의존성 재빌드가 필요합니다.

### 1.3 콜드 스타트를 줄이는 세 갈래

콜드 스타트를 다루는 공식 수단은 세 가지입니다.

```mermaid
flowchart TB
  A["Lambda 콜드 스타트 대응"] --> B{"트래픽이 예측 가능한<br/>상시 고볼륨인가?"}
  B -->|"예"| C["Lambda Managed Instances<br/>EC2 요금 + 15% 수수료"]
  B -->|"아니오"| D{"응답 지연 p99가<br/>엄격한가?"}
  D -->|"예"| E["Provisioned Concurrency<br/>GB-초 과금 · 즉시 응답"]
  D -->|"아니오"| F{"Java 11+ · Python 3.12+<br/>.NET 8+ 인가?"}
  F -->|"예"| G["SnapStart<br/>Java는 추가 비용 없음"]
  F -->|"아니오"| H["기본 Lambda<br/>Init 최적화 · arm64"]
```

- **Provisioned Concurrency**: 미리 초기화한 실행 환경을 항상 대기시킵니다. 지연이 가장 낮고 대신 GB-초 과금이 붙습니다.
- **SnapStart**: 함수 버전을 게시할 때 초기화된 실행 환경의 메모리·디스크 스냅샷을 떠 두고, 호출 시 스냅샷에서 복원합니다. Java 관리형 런타임은 추가 비용이 없습니다.
- **Managed Instances**: VPC 안 EC2 인스턴스에 실행 환경을 미리 띄워 두고 여러 호출을 동시에 처리합니다. 콜드 스타트가 없고, 예측 가능한 상시 부하에서 EC2 요금 모델을 씁니다.

그 앞에 기본 최적화가 있습니다. 스프링 부트의 지연 초기화, SDK 클라이언트의 관심 서비스만 로드, 초기화 코드에서의 불필요한 원격 호출 제거가 먼저입니다. 아래 장에서 각 수단의 실제 조건과 함정을 봅니다.

## 2. Java 25와 SnapStart vs Provisioned Concurrency — AOT cache, Uniqueness, 과금

### 2.1 Java 25 관리형 런타임 — AOT cache와 tiered compilation 변화

Java 25 런타임(`java25`)은 2025년 11월 14일 정식 출시됐습니다. 배포는 관리형 런타임과 컨테이너 베이스 이미지 둘 다 가능하고, 기반은 Amazon Corretto(OpenJDK)입니다. 이번 버전의 핵심은 콜드 스타트를 겨냥한 JVM 기본값 변화 세 가지입니다.

1. **CDS → AOT cache(프로젝트 Leyden)**: Java 21까지는 `-Xshare:on -XX:SharedArchiveFile=/var/lang/lib/server/runtime.jsa`로 CDS 아카이브를 썼습니다. Java 25는 런타임 인터페이스 클라이언트(RIC)용 AOT cache를 `-XX:AOTCache=/var/lang/app.aot`로 기본 탑재하고, AWS 벤치마크에서 CDS보다 빠른 콜드 스타트를 보였다고 합니다. AOT cache와 CDS는 함께 쓸 수 없고, CDS를 켜면 AOT cache가 꺼집니다.
2. **관리형 런타임에서 커스텀 AOT cache는 권장하지 않음**: AOT cache는 JVM 빌드에 종속됩니다. Lambda가 정기 패치로 런타임을 올리면 내가 구운 커스텀 cache는 무효화되거나 이상 동작할 수 있어, AWS는 "관리형 런타임에서 커스텀 AOT cache를 쓰지 말 것"을 강하게 권고합니다. 컨테이너 이미지는 불변이므로 여기서는 직접 AOT cache를 쓸 수 있습니다 — `JAVA_TOOL_OPTIONS`에 `-XX:AOTCache=/path/to/app.aot`를 넘깁니다(CDS를 쓰려면 `-Xshare:on -XX:SharedArchiveFile=...`).
3. **tiered compilation C1 정지 해제**: Java 17·21은 JIT를 C1에서 멈추도록 기본 설정돼 있었습니다. Java 25도 기본은 같지만, **SnapStart·Provisioned Concurrency·Managed Instances**를 쓰는 함수에서는 C1 정지를 풀고 JVM 기본 tiered compilation을 씁니다. 이 세 경우에는 JIT 컴파일이 호출 경로 바깥(스냅샷 전 초기화, 또는 사전 프로비저닝 시점)에서 일어나므로 콜드 스타트 벌점이 없습니다. 그래서 이 세 경우에는 초기화 단계에서 자주 쓰는 코드 경로를 미리 실행해 두는 **프라이밍(priming)**이 효과를 냅니다.

Java 25 관리형 런타임의 기본 JVM 옵션은 표로 정리됩니다. `JAVA_TOOL_OPTIONS`는 기본값에 옵션을 더하는 방식이고, Java 25에서만 지원되는 `AWS_LAMBDA_JAVA_TOOL_OPTIONS`는 Lambda 기본값을 **전부 대체**하는 방식입니다.

| Java 25 기본 옵션 | 언제 붙나 | 건너뛰려면 `JAVA_TOOL_OPTIONS`에 |
|---|---|---|
| `-XX:MaxHeapSize=계산값` | 모든 함수(메모리로 계산) | 관리형 런타임에서는 끌 수 없음. Managed Instances만 `-Xmx` 허용 |
| `-XX:+UseSerialGC` | `JAVA_TOOL_OPTIONS`가 다른 GC를 고르지 않을 때 | `-XX:+UseParallelGC`, `-XX:+UseG1GC` 등 |
| `-XX:AOTCache=/var/lang/app.aot` | SnapStart·Provisioned Concurrency·Managed Instances를 **안 쓸 때** | `-XX:AOTCache=`, `-XX:AOTCacheOutput`, `-XX:SharedArchiveFile=` 등 |
| `-XX:+TieredCompilation -XX:TieredStopAtLevel=1` | 위 세 가지를 **안 쓸 때** | `-XX:+TieredCompilation` 또는 `-XX:-TieredCompilation` |

주의할 함정이 하나 있습니다. `AWS_LAMBDA_JAVA_TOOL_OPTIONS`를 설정하면 Lambda가 기본으로 넣던 RIC AOT cache(`-XX:AOTCache=/var/lang/app.aot`)와 tiered compilation 옵션도 빠집니다. 남기고 싶은 기본값은 이 변수 안에 직접 다시 적어야 합니다. 또 `-XX:TieredStopAtLevel`만 단독으로 넣으면 효력이 없고 `-XX:+TieredCompilation`을 함께 적어야 합니다. Java 25에서는 로그4j Log4Shell 패치 에이전트도 더 이상 붙지 않습니다.

### 2.2 SnapStart — 게시 시점 초기화와 복원

SnapStart는 함수 **버전을 게시할 때** Init 단계를 실행하고, 초기화된 실행 환경의 메모리와 디스크 상태를 Firecracker MicroVM 스냅샷으로 떠서 암호화·캐시합니다. 호출이 오면 처음부터 초기화하지 않고 이 스냅샷에서 실행 환경을 복원(Restore)합니다.

```mermaid
flowchart TB
  A["함수 버전 게시<br/>java25 + SnapStart"] --> B["Init 최대 15분<br/>초기화 코드<br/>+ beforeCheckpoint"]
  B --> C["MicroVM 스냅샷<br/>메모리·디스크 암호화"]
  C --> D["첫 호출·스케일 아웃<br/>Restore 단계"]
  D --> E["런타임 로드 + afterRestore<br/>10초 제한 · 초과 시 오류"]
  E --> F["Invoke 핸들러<br/>웜과 같은 경로"]
```

- SnapStart는 **게시된 버전과 버전을 가리키는 별칭**에만 씁니다. 게시되지 않은 `$LATEST`에는 켤 수 없습니다.
- 복원(Restore) 단계는 런타임 로드와 `afterRestore` 훅까지 **10초** 안에 끝나야 합니다. 초과하면 `SnapStartTimeoutException`이 나고, 이 단계는 과금됩니다. 로그에는 `RESTORE_REPORT`가 찍힙니다.
- Init 제한(15분, 130초 또는 함수 타임아웃 상한 900초 중 큰 값)에는 `beforeCheckpoint` 훅의 실행 시간도 포함됩니다.
- 스냅샷은 여러 사본으로 유지되고 Lambda가 런타임 보안 패치를 자동 적용합니다. 패치 적용을 위해 초기화 코드를 다시 돌릴 때는 그 시간만큼 과금됩니다.
- SnapStart를 켠 버전은 게시 시점의 런타임 업데이트 모드를 물려받고, 게시된 버전에서는 바꿀 수 없습니다. 바꾸려면 `$LATEST`를 바꾸고 코드나 설정을 고쳐 새 버전을 게시해야 합니다.

### 2.3 SnapStart가 지원하지 않는 것과 과금

| 구분 | 내용 |
|---|---|
| 지원 런타임 | Java 11+, Python 3.12+, .NET 8+, 그리고 대응 Lambda 베이스 이미지(ZIP·컨테이너 모두) |
| 미지원 런타임 | Node.js, Ruby, OS 전용 런타임. .NET Annotations을 쓴다면 `Amazon.Lambda.Annotations` 1.6.0 이상 |
| 함께 쓸 수 없는 것 | **Provisioned Concurrency, Amazon EFS, Amazon S3 Files, 512MB 초과 임시 스토리지** |
| 리전 | 상용 리전 대부분. 아시아 태평양(뉴질랜드)·아시아 태평양(타이베이)은 미지원 |
| 과금(Java 관리형 런타임) | **추가 비용 없음**. 요청·Duration·메모리 요금 그대로 |
| 과금(Python·.NET 등) | 버전이 살아 있는 동안 스냅샷 캐시를 GB-초로 과금(최소 **3시간**, 이후 ms 단위) + 복원 1회당 GB당 요금 |

us-east-1 기준 Python·.NET SnapStart 요금은 캐시 $0.0000015046/GB-초, 복원 $0.0001397998/GB입니다. AWS 예시(1GB 함수, 한 버전을 한 달간 유지, 호출의 1%가 복원)로는 캐시 $4.03, 복원 $10.40이 붙었습니다. 쓰지 않는 버전을 지우지 않으면 캐시 요금이 계속 나가므로 `ListVersionsByFunction`으로 버전을 확인하고 정리해야 합니다. Java 관리형 런타임에서는 이 캐시·복원 요금이 아예 적용되지 않습니다.

SnapStart는 실행 환경을 만드는 시간을 줄이는 수단이지, 호출 빈도가 낮은 함수의 초기화 비용을 없애 주는 도구가 아닙니다. 문서도 "SnapStart는 규모 있게 호출되는 함수와 잘 맞는다"고 적습니다. 호출이 드물면 한 번의 콜드 스타트가 큰 비율을 차지하니 오히려 Provisioned Concurrency나 기본 최적화가 맞을 수 있습니다.

### 2.4 Uniqueness — 스냅샷이 복제하는 것들

SnapStart의 가장 위험한 부분은 성능이 아니라 정확성입니다. 스냅샷 하나로 여러 실행 환경을 복원하므로, **Init 단계에서 만든 고유값이 모든 실행 환경에서 같아집니다**. 고유 ID, 난수 시드, 캐시해 둔 시크릿·토큰, 초기화에서 연 네트워크 연결이 대표적입니다.

| Init에 남기면 위험한 것 | 대응 |
|---|---|
| UUID·인스턴스 식별자 | 핸들러 안에서 만들거나 `afterRestore`에서 다시 만든다 |
| 난수(Pseudo-random) 시드 | CSPRNG를 쓴다. Java는 `new SecureRandom()`(NativePRNG)만 보장된다. `SecureRandom.getInstance("DRBG")`·`SHA1PRNG`는 복원 후 고유성을 보장하지 않는다. Python은 `random.SystemRandom`, .NET은 `RandomNumberGenerator` |
| 캐시해 둔 시크릿·만료되는 임시 자격 증명·타임스탬프 | 핸들러에서 사용 직전에 갱신한다 |
| Init에서 연 DB·TCP 연결 | 복원 후 상태를 보장할 수 없다. 훅에서 닫고 다시 열거나 지연 연결한다. AWS SDK 연결은 대부분 자동 복구된다 |

복원 시 커널 RNG는 `/dev/random`·`/dev/urandom`에서 새 엔트로피로 다시 시드됩니다. 문제는 커널이 아니라, 이미 메모리에 올라가 있던 RNG 객체의 상태와 버퍼입니다. 그래서 Java는 CRaC(Coordinated Restore at Checkpoint) 훅을 씁니다. `org.crac.Resource`를 구현해 `beforeCheckpoint()`(등록 역순 실행)와 `afterRestore()`(등록 순 실행)를 정의하고, `Core.getGlobalContext().register(this)`로 등록합니다. `Context`는 **약한 참조(WeakReference)**만 들고 있어서, 객체가 GC되면 훅이 조용히 실행되지 않습니다 — 강한 참조를 유지해야 합니다. Java에 한해 정적 분석으로 고유값 가정을 찾아 주는 오픈소스 SnapStart 스캐너도 있습니다.

```java
public class OrderHandler implements RequestHandler<SQSEvent, SQSBatchResponse>, Resource {
  private static HikariDataSource dataSource;          // static 참조로 유지해야 훅이 실행된다

  public OrderHandler() {
    dataSource = createPool();                         // Init 단계
    Core.getGlobalContext().register(this);            // CRaC 전역 Context에 등록
  }

  @Override
  public void beforeCheckpoint(org.crac.Context<? extends Resource> context) {
    dataSource.close();                                // 스냅샷에 열린 커넥션을 남기지 않는다
    dataSource = null;
  }

  @Override
  public void afterRestore(org.crac.Context<? extends Resource> context) {
    dataSource = createPool();                         // Restore 10초 제한 안에 끝내야 한다
  }

  @Override
  public SQSBatchResponse handleRequest(SQSEvent event, Context ctx) {
    try (Connection c = dataSource.getConnection()) {
      return process(event, c);
    }
  }
}
```

운영 팁으로, afterRestore에서 커넥션을 다시 여는 것보다 첫 핸들러 호출까지 지연(lazy)하는 편이 낫습니다. afterRestore는 복원 10초 예산 안에 들어가야 하고 그 시간이 과금되기 때문에, 풀 생성만 하고 실제 연결은 첫 쿼리에서 맺게 할 수도 있습니다. 어느 쪽이든 "스냅샷에 미리 열어 둔 소켓은 믿지 않는다"가 규칙입니다.

### 2.5 Provisioned Concurrency와 선택 기준

Provisioned Concurrency는 실행 환경을 미리 초기화해 요청을 두 자릿수 밀리초에 응답하게 합니다. 값은 **버전이나 별칭**에만 붙고 `$LATEST`에는 붙지 않으며, Application Auto Scaling으로 시간대별 스케일을 자동화할 수 있습니다.

- **상한**: 계정의 미예약 동시성(unreserved) − 100까지입니다. 계정 한도가 1,000이고 아무것도 예약하지 않았다면 한 함수에 최대 900까지 붙습니다. 100단위는 예약을 쓰지 않는 함수 몫으로 남겨야 하기 때문입니다.
- **Reserved concurrency와의 관계**: 둘을 같은 함수에 함께 설정할 수 있지만 **Provisioned Concurrency ≤ Reserved concurrency**여야 합니다. 버전별로도 함수의 예약 동시성에서 다른 버전의 프로비저닝 동시성을 뺀 만큼만 줄 수 있습니다.
- **과금**: 설정한 GB-초 × 켠 시간. 켜고 끄는 시점까지 **5분 단위 올림**이고, 무료 티어는 적용되지 않습니다. 프로비저닝 동시성이 켜져 있고 그 위에서 실행되는 동안의 Duration 요금은 온디맨드보다 낮은 단가($0.0000097222 x86, $0.0000077778 arm)로 청구됩니다. 프로비저닝을 넘는 초과 트래픽은 온디맨드 요금으로 나갑니다.
- **초과 여부 확인**: 실행 환경의 `AWS_LAMBDA_INITIALIZATION_TYPE` 환경 변수 값이 `provisioned-concurrency`인지 `on-demand`인지로 구분합니다. 환경이 사는 동안 값은 바뀌지 않습니다.
- **사이징**: 공식 권고는 예상 동시성에 **10% 버퍼**를 더하는 것입니다. 예를 들어 피크가 200 동시성이면 220을 잡습니다. CloudWatch `ConcurrentExecutions`의 최댓값을 기준으로 하고, `ProvisionedConcurrencySpilloverInvocations`가 0이 아니면 프로비저닝이 부족했다는 뜻입니다.
- **함정**: 프로비저닝 동시성을 붙인 함수라도 이벤트 소스가 다른 버전·별칭을 가리키면 그 환경을 쓰지 못합니다. 콜드 스타트가 계속 보이면 별칭과 트리거가 같은지 먼저 봅니다.

| 기준 | SnapStart | Provisioned Concurrency |
|---|---|---|
| 무엇을 줄이나 | Init에서 복원으로 시작 지연 | 초기화를 아예 호출 경로 밖으로 이동 |
| 지연 | 수백 ms 이하(복원 10초 한도) | 두 자릿수 ms |
| 과금 | Java 관리형 런타임 무료, Python·.NET은 캐시 최소 3시간 + 복원 | GB-초 × 시간, 5분 올림, 무료 티어 없음 |
| 지원 | Java 11+, Python 3.12+, .NET 8+ | 모든 런타임 |
| 제약 | EFS·S3 Files·Provisioned Concurrency·512MB 초과 `/tmp` 불가, 게시 버전만 | `$LATEST` 불가, 예약 동시성 이하, 계정 한도 −100 |
| 어울리는 부하 | 초기화가 무거운 서비스, 스케일 아웃이 잦은 함수 | p99 지연이 엄격한 대화형 API, 일정 시간 집중 트래픽 |

둘을 비교하면, Java 25로 서비스를 옮긴 팀이 가장 먼저 볼 선택지는 "SnapStart + 별칭"입니다. 추가 비용이 없고, 복원 시간이 수백 ms 아래로 떨어지기 때문입니다. 대화형 API에서 두 자릿수 ms가 계약 조건이라면 Provisioned Concurrency를 붙이고, 트래픽 패턴에 맞춰 스케줄합니다. 처리량이 크고 예측 가능한 상시 부하라면 3장의 Managed Instances가 후보가 됩니다.

## 3. AWS Lambda Managed Instances — 다중 동시성, EC2 과금 + 관리 수수료

### 3.1 동작 방식 — capacity provider와 다중 동시성

**AWS Lambda Managed Instances**는 2025년 11월 30일(현지 시각, re:Invent 2025) AWS What's New에 올라온 기능입니다. AWS가 고객 계정의 VPC 안에 **EC2 인스턴스를 직접 띄워 관리**하고, 그 위에서 Lambda 이벤트 함수를 돌립니다. 런타임별로 다른 최신 CPU·GPU·네트워크 최적화 인스턴스를 고를 수 있고, 인스턴스 수명주기·OS·런타임 패치·라우팅·로드밸런싱·오토스케일링은 Lambda가 합니다.

- **capacity provider**가 실행 기반입니다. VPC·서브넷·보안 그룹, 선택적 인스턴스 요구사항, 스케일링 설정을 담습니다. 함수를 capacity provider에 붙이고 **버전을 게시**하면 그 버전이 `ACTIVE`가 됩니다.
- 게시 시 AZ 이중화를 위해 **기본 3개 인스턴스**를 띄우고 실행 환경 3개를 먼저 준비합니다. 이미 다른 함수가 도는 capacity provider에 붙으면 남는 용량을 재사용할 수 있습니다.
- 격리는 Firecracker MicroVM이 아니라 **EC2 Nitro 인스턴스 위 컨테이너**입니다. 보안 경계는 capacity provider이고, 인스턴스는 Lambda가 관리하므로 콘솔·API 기본 목록에서 숨겨지며 직접 종료할 수 없습니다(`aws:lambda:capacity-provider` 태그, `DescribeInstances`의 `Operator` 필드로 확인). 지우려면 capacity provider를 삭제합니다.
- **다중 동시성(multiconcurrency)**: 실행 환경 하나가 여러 호출을 동시에 처리합니다. 기본 Lambda가 "실행 환경 1개 = 동시 호출 1개"인 것과 가장 큰 차이입니다. I/O가 많은 웹 서비스·배치에 유리하지만, 코드는 스레드 안전해야 합니다. 공유 가변 객체를 피하고, 호출별 데이터는 스레드 로컬이나 메서드 지역 변수에 두며, `/tmp` 파일 이름은 호출마다 겹치지 않게 만듭니다.
- **생명주기**: 실행 환경이 호출 사이에 얼지 않고 계속 활성 상태입니다. 런타임 워커 여러 개가 호출을 나눠 처리하고, 타임아웃이 난 호출 하나 때문에 환경 전체가 죽지 않습니다. 대신 타임아웃된 코드가 백그라운드에서 계속 돌 수 있으므로 `Context`의 남은 시간을 보고 스스로 멈추는 처리가 필요합니다.
- **스케일링**: 호출 경로에서 실행 환경을 만드는 대신 CPU 사용률과 동시성 포화를 보고 비동기로 확장합니다. 콜드 스타트가 없고, 트래픽이 없어도 0으로 줄지 않습니다(설정한 최소 실행 환경까지). 문서는 기본으로 트래픽 증가를 **5분 안에 두 배까지** 따라간다고 적습니다. 출시 블로그는 기본 설정으로 50% 스파이크까지는 확장 없이 흡수하고, 최대 용량에 닿으면 429로 조절한다고 설명합니다. CloudWatch에는 `CPUThrottles`·`MemoryThrottles`·`DiskThrottles`·`ConcurrencyThrottles` 중 어느 자원이 병목인지 알려 주는 세부 지표가 함께 나옵니다.
- **제한**: 지금은 Lambda **이벤트 함수만** 지원합니다. 비동기 호출과 이벤트 소스 매핑 호출(Amazon MQ·DocumentDB 제외)은 함수 타임아웃을 최대 **5,400초(90분)**까지 늘릴 수 있습니다. 파일 디스크립터 한도는 4,096으로 기본 Lambda(1,024)보다 높습니다. 출시 리전은 미국 동부(버지니아 북부·오하이오), 미국 서부(오리건), 아시아 태평양(도쿄), 유럽(아일랜드)입니다.

### 3.2 과금 — 요청 + EC2 + 관리 수수료

Managed Instances 요금은 세 가지입니다.

1. **요청 요금**: 100만 요청당 **$0.20**. 기본 Lambda와 같습니다.
2. **EC2 인스턴스 요금**: capacity provider가 띄운 인스턴스에 일반 EC2 요금이 붙습니다. Compute Savings Plans·EC2 Instance Savings Plans·Reserved Instances 할인을 그대로 받습니다.
3. **관리 수수료**: EC2 온디맨드 가격 기준으로 **CPU 인스턴스는 15%**, **GPU G 시리즈는 9.75%**를 더합니다. 주의할 점은 할인이 EC2 컴퓨트에만 적용되고 관리 수수료에는 적용되지 않는다는 것입니다.

기본 Lambda와 달리 **요청별 Duration 과금이 따로 없습니다**. 다만 EC2 할인은 컴퓨트 요금에만 적용되고 관리 수수료는 온디맨드 가격 기준이라, Savings Plan 할인율이 커도 관리 수수료는 그만큼 줄지 않습니다. 프로비저닝 이벤트 폴러(EPU)를 쓰는 Kafka·SQS 이벤트 소스는 EPU 요금이 따로 붙습니다.

AWS의 예시를 그대로 보면 규모가 잡힙니다. 월 1억 요청, 평균 200ms API 서비스를 `m7g.xlarge`(4 vCPU, 16GB, Graviton3)로 돌리고 3년 Compute Savings Plan(72% 할인)을 쓴다고 합시다.

| 항목 | 계산 | 월 요금 |
|---|---|---|
| 요청 | 100M ÷ 1M × $0.20 | $20.00 |
| EC2 인스턴스 | 약 2,000시간 × $0.0457(할인 후) | $91.40 |
| 관리 수수료 | 2,000시간 × ($0.1632 × 15% = $0.02448) | $48.96 |
| 합계 | | **$160.36** |

같은 부하를 기본 Lambda로 돌리는 것과 단순 비교하기는 어렵습니다. 기본 Lambda의 온디맨드 단가(1GB 기준 200ms × 1억 회 = 20,000,000 GB-초 × $0.0000166667 ≈ $333)와 비교하면 Managed Instances가 훨씬 싸 보이지만, 다중 동시성이 실제로 인스턴스를 얼마나 채우는지에 따라 인스턴스 시간이 달라집니다. 계산은 AWS 요금 계산기의 "Lambda Managed Instances vs Lambda vs EC2" 비교 도구로 하고, 일정한 상시 부하가 있는지부터 확인합니다.

### 3.3 기본 Lambda vs Managed Instances vs ECS/EKS

| 기준 | Lambda(기본) | Lambda Managed Instances | ECS/EKS(Fargate·EC2) |
|---|---|---|---|
| 격리 단위 | Firecracker MicroVM, 멀티테넌트 공유 함대 | 고객 계정 EC2 Nitro 위 컨테이너 | 컨테이너(태스크·Pod) |
| 동시성 모델 | 실행 환경 1개 = 호출 1개 | 실행 환경 1개 = 여러 호출 동시 | 컨테이너 안 스레드·프로세스 |
| 콜드 스타트 | 있음(Init + Invoke) | 없음(사전 프로비저닝) | 태스크·Pod 기동 시간 |
| 0으로 축소 | 예 | 아니오(최소 실행 환경 유지) | 설정에 따라 |
| 과금 | 요청 + GB-초 | 요청 + EC2 + 관리 수수료 | vCPU·메모리 초 또는 EC2 |
| 하드웨어 선택 | x86_64/arm64, 메모리 | 최신 EC2 인스턴스 유형·GPU | EC2 유형·GPU·Fargate |
| 운영 부담 | 최소 | 인스턴스 관리 없음, capacity provider만 | 오케스트레이션·배포·패치 직접 |
| 어울리는 부하 | 간헐적·버스트, 0으로 축소되는 워크로드 | 예측 가능한 상시 고볼륨, EC2 할인·하드웨어 필요 | 장시간 프로세스, 사이드카, 세밀한 네트워킹 |

선택 기준은 세 줄로 줄어듭니다. 트래픽이 들쭉날쭉하고 0으로 줄어야 하면 기본 Lambda입니다. 상시 고볼륨이고 EC2 약정 할인을 받고 싶거나 특별한 하드웨어·네트워크가 필요하면 Managed Instances입니다. 컨테이너 오케스트레이션·사이드카·장시간 연결 같은 요구가 함수 모델 밖이면 ECS/EKS입니다.

## 4. 동시성과 SQS 이벤트 소스 매핑 — 기본 1,250, 프로비저닝 모드 100,000, 부분 배치 실패

### 4.1 계정 쿼터 1,000과 세 가지 동시성 제어

Lambda 동시성의 출발점은 **리전당 계정 기본 1,000**입니다. 신규 계정은 더 낮게 시작해 사용량에 따라 자동으로 올라갑니다. 동시성은 `평균 초당 요청 수 × 평균 요청 시간(초)`로 계산하고, 동시성 1이면 동기 호출은 초당 최대 10건까지 처리합니다. 함수별 확장 속도 한도는 10초마다 실행 환경 1,000개입니다.

헷갈리기 쉬운 제어가 네 가지입니다. 서로 다른 계층이라는 점이 핵심입니다.

| 제어 | 무엇을 정하나 | 범위·기본 | 요금 | 함정 |
|---|---|---|---|---|
| Reserved concurrency | 함수가 쓸 수 있는 동시성의 **상한이자 하한** | 계정 미예약 − 100까지. 0으로 두면 함수 정지 | 무료 | 다른 함수 몫을 잠식. SQS 최대 동시성 합계보다 작으면 스로틀 |
| Provisioned Concurrency | 미리 초기화해 둘 실행 환경 수 | 미예약 − 100, 예약 동시성 이하 | GB-초 | `$LATEST` 불가, 트리거가 다른 버전을 보면 무용 |
| SQS `MaximumConcurrency` | 이벤트 소스가 호출할 수 있는 최대 동시성 | 2~1,000, 이벤트 소스별 | 무료 | 프로비저닝 모드와 **함께 못 씀**. 예약 동시성보다 크면 안 됨 |
| SQS 프로비저닝 모드 poller | 전용 폴러의 최소·최대 수 | 최소 2~200, 최대 2~10,000 | 유료(EPU) | `MaximumConcurrency`와 상호 배타, 폴러 수가 곧 동시성 |

SQS 이벤트 소스의 `MaximumConcurrency`는 함수의 예약 동시성과 **독립**입니다. 그래서 문서는 이렇게 경고합니다 — 여러 SQS 이벤트 소스가 한 함수를 가리킬 때 각 소스의 최대 동시성 합계 ≤ 함수의 예약 동시성이어야 합니다. 그렇지 않으면 Lambda가 메시지를 스로틀합니다. 반대로 최대 동시성만 설정하고 예약 동시성을 크게 잡지 않으면 다른 소스·다른 함수와 계정 쿼터를 다툽니다.

### 4.2 SQS 표준 모드 스케일링 한계

SQS 표준 큐 이벤트 소스 매핑의 기본(표준) 모드는 Lambda가 메시지 양을 보고 폴러를 늘립니다. 확장 규칙은 다음과 같습니다.

- 메시지가 있으면 **동시 호출 5개**로 시작해, 분당 최대 **300개**씩 늘어 **최대 1,250개**까지 갑니다.
- 트래픽이 줄면 5개까지 내려가고, 최대 동시성을 설정하지 않았을 때는 **2개까지** 최적화해 SQS 호출 비용을 줄입니다.
- 계정 한도를 10,000으로 올려도 이 소스 하나가 동시에 처리할 수 있는 것은 1,250개입니다. 더 필요하면 프로비저닝 모드입니다.
- FIFO 큐는 같은 메시지 그룹 ID 안에서 순서를 지키므로, 함수가 오류를 내면 그 그룹의 재시도를 마친 뒤에야 다음 메시지를 받습니다. 띄울 수 있는 동시성은 `메시지 그룹 수`와 `MaximumConcurrency` 중 작은 쪽입니다.

배치 설정도 확장 한도와 함께 봅니다. 표준 큐의 배치 크기는 **최대 10,000레코드**, 배치 윈도우는 **0~300초**입니다. 배치 크기를 10보다 크게 잡으면 윈도우를 최소 1초로 둬야 합니다. FIFO 큐의 배치 크기는 기본 10이고, **10,000과 배치 윈도우는 프로비저닝 모드에서만** 쓸 수 있습니다. 한 배치의 총량은 동기 호출 페이로드 한도(6MB)를 넘을 수 없고, SQS 메타데이터도 이 안에 들어갑니다.

가시성 타임아웃은 가장 자주 틀리는 값입니다. 문서는 원본 큐의 가시성 타임아웃을 **함수 타임아웃의 최소 6배**로 잡으라고 합니다. 배치 윈도우가 0보다 크면 **6 × 함수 타임아웃 + `MaximumBatchingWindowInSeconds`**로 잡습니다. Lambda는 이벤트 소스 매핑을 만들거나 고칠 때만 함수 타임아웃 ≤ 가시성 타임아웃을 검사하므로, 나중에 함수 타임아웃만 올리면 아무 경고 없이 같은 메시지가 두 번 처리될 수 있습니다. 재시도 한도는 원본 큐의 재드라이브 정책 `maxReceiveCount`를 최소 5로 두는 것이 권고입니다.

### 4.3 프로비저닝 모드 — ProvisionedPollerConfig

프로비저닝 모드는 이벤트 소스 매핑에 **전용 이벤트 폴러**를 할당합니다. `UpdateEventSourceMapping`의 `ProvisionedPollerConfig`로 최소·최대 폴러 수를 정합니다.

```bash
aws lambda update-event-source-mapping \
  --uuid "a1b2c3d4-5678-90ab-cdef-EXAMPLE11111" \
  --provisioned-poller-config '{"MinimumPollers": 10, "MaximumPollers": 200}' \
  --function-response-types "ReportBatchItemFailures"
```

| 항목 | 값 | 메모 |
|---|---|---|
| `MinimumPollers` | 2~200, 기본 2 | 상시 유지하는 전용 폴러 |
| `MaximumPollers` | 2~10,000, 기본 200 | `MaximumPollers` ≥ `MinimumPollers` |
| 폴러 1개 처리량 | 최대 1 MB/s, 동시 호출 10개, SQS 폴링 API 초당 10회 | 롱 폴링이라 폴러마다 SQS API 요금이 붙음 |
| 확장 | 분당 최대 동시 호출 1,000개 추가 | 문서 표현으로 기본 모드보다 3배 빠른 확장 |
| 최대 동시 호출 | 최대 100,000개 | 기본 모드 상한 1,250의 80배 |
| FIFO | 배치 10,000개, 윈도우 300초 | 프로비저닝 모드에서만 허용 |
| `MaximumConcurrency` | **함께 쓸 수 없음** | 동시성은 최대 폴러 수로 제어 |

폴러 수는 다음 식으로 어림합니다.

```
폴러당 EPS = min(
  ceil(1024 / 평균 이벤트 크기 KB),
  ceil(10 / 평균 함수 실행 시간(초)) × 배치 크기,
  min(100, 10 × 배치 크기)
)
필요 최소 폴러 = 피크 이벤트/초 ÷ 폴러당 EPS
```

문서 예시를 보면 배치 10, 평균 3KB, 100ms 함수에서 폴러 하나가 초당 약 100건을 처리해 초당 1,000건을 감당하려면 최소 폴러 10개입니다. 같은 큐라도 함수가 1초 걸리면 폴러당 10건으로 줄어 최소 100개가 필요합니다. 배치 크기를 10 이상으로 유지하는 것이 폴러 효율에 좋습니다. FIFO 큐에서 프로비저닝 모드를 끌려면 `MaximumBatchingWindowInSeconds`를 0, `BatchSize`를 10 이하로 맞추는 것을 같은 요청에 넣어야 합니다.

비용이 있으니 "느린 큐"라고 무조건 켜지 마세요. SQS가 쌓이는 이유가 동시성 부족이 아니라 다운스트림(예: RDS) 포화라면 폴러만 늘려 스로틀과 비용이 커집니다. 먼저 `ConcurrentExecutions`·`Throttles`·함수 `Duration`을 보고, 계정 쿼터·예약 동시성·다운스트림 중 어디가 병목인지 확인합니다.

### 4.4 부분 배치 실패 응답 ReportBatchItemFailures

기본 동작은 배치 하나에서 한 건만 실패해도 **성공한 메시지까지 전부** 가시성 타임아웃 뒤에 다시 보이는 것입니다. 부분 배치 응답을 켜면 실패한 메시지만 다시 노출합니다. 이벤트 소스 매핑에 `FunctionResponseTypes: ["ReportBatchItemFailures"]`를 지정하고, 함수는 실패한 메시지 ID를 `batchItemFailures`의 `itemIdentifier`로 돌려줍니다.

```json
{
  "batchItemFailures": [
    { "itemIdentifier": "id2" },
    { "itemIdentifier": "id4" }
  ]
}
```

다섯 메시지(id1~id5) 중 id1·id3·id5를 처리했다면 위처럼 id2·id4만 반환합니다. Lambda는 이 두 메시지를 가시성 타임아웃 뒤 다시 보이게 합니다. 동작 규칙에서 자주 놓치는 것들입니다.

- 함수가 `batchItemFailures`를 **반환**하면 Lambda는 백오프를 적용하지 않습니다. 실패가 일정량 있어도 처리 속도를 줄이지 않으니, 실패를 반환할지 예외를 던질지 정책적으로 고릅니다. 예외를 던지거나 타임아웃이 나면 **배치 전체가 실패**로 처리되고 백오프·동시성 축소가 일어납니다.
- **FIFO 큐**에서는 첫 실패 이후 처리를 멈추고, 실패한 메시지와 아직 처리하지 않은 메시지를 **모두** `batchItemFailures`에 넣어야 순서가 지켜집니다.
- 부분 응답을 켜지 않았거나 응답에 실패가 없으면 Lambda는 배치 전체를 성공으로 보고 삭제합니다. 핸들러가 예외를 삼키고 빈 목록을 반환하면 메시지가 조용히 사라집니다.
- 배치 전체가 실패하는 경우를 줄이려면 항목별로 `try/catch`를 두고, 배치를 한 트랜잭션으로 묶지 않습니다. Powertools for AWS Lambda의 Batch Processor가 이 로직을 대신해 줍니다.

```java
// 의존성: com.amazonaws:aws-lambda-java-events, com.amazonaws:aws-lambda-java-core
public class OrderBatchHandler implements RequestHandler<SQSEvent, SQSBatchResponse> {

  @Override
  public SQSBatchResponse handleRequest(SQSEvent event, Context context) {
    List<SQSBatchResponse.BatchItemFailure> failures = new ArrayList<>();
    List<SQSEvent.SQSMessage> records = event.getRecords();
    for (int i = 0; i < records.size(); i++) {
      SQSEvent.SQSMessage message = records.get(i);
      try {
        process(message, context);            // 멱등하게 처리한다
      } catch (Exception e) {
        failures.add(new SQSBatchResponse.BatchItemFailure(message.getMessageId()));
        // FIFO라면 이 지점에서 남은 메시지까지 모두 failures에 넣고 break
      }
    }
    return new SQSBatchResponse(failures);
  }
}
```

```mermaid
flowchart TB
  A["SQS 배치 수신<br/>Standard 최대 10,000건"] --> B["Lambda 호출"]
  B --> C{"배치 처리 결과"}
  C -->|"모두 성공 · 실패 목록 비어 있음"| D["배치 메시지 삭제"]
  C -->|"ReportBatchItemFailures<br/>실패 itemIdentifier만 반환"| E["실패 메시지만 재노출<br/>백오프 없음"]
  C -->|"예외 · 타임아웃"| F["배치 전체 실패 + 백오프<br/>동시성 축소"]
  E --> G{"maxReceiveCount 초과?"}
  F --> G
  G -->|"예"| H["DLQ · OnFailure 목적지"]
  G -->|"아니오"| A
```

### 4.5 비동기 호출 — 재시도 2회와 OnFailure Destination

S3·SNS·EventBridge·Step Functions 같은 서비스가 Lambda를 부를 때, 또는 SDK의 `InvocationType=Event`로 부를 때는 **비동기 호출**입니다. Lambda는 이벤트를 내부 큐에 넣고 `202`를 돌려줍니다. 처리에 실패하면 기본 정책은 다음과 같습니다.

- **함수 오류**(코드 예외, 타임아웃): 기본 **2회 재시도**. 첫 두 시도 사이 **1분**, 두 번째와 세 번째 사이 **2분**입니다. `MaximumRetryAttempts` 0~2로 줄일 수 있습니다.
- **스로틀(429)·시스템 오류(500번대)**: 이벤트를 큐로 돌려 **최대 6시간**까지 지수 백오프(1초에서 최대 5분)로 재시도합니다.
- 이벤트 보관 상한은 `MaximumEventAgeInSeconds` 60~21,600초(6시간)입니다.
- 재시도를 다 쓰거나 나이가 지난 이벤트는 버려집니다. 버리기 전에 남기려면 **OnFailure 목적지**나 DLQ를 붙입니다. 목적지는 Lambda 함수, 표준 SQS 큐, 표준 SNS 토픽, EventBridge 버스, 그리고 OnFailure에 한해 S3 버킷입니다(SQS FIFO·SNS FIFO는 목적지로 쓸 수 없습니다). 실패 이벤트를 쌓아 둘 S3 버킷의 수명주기·암호화는 [AWS S3 스토리지 클래스·Lifecycle 설계](/posts/aws-s3-storage-classes-lifecycle-security-optimization/)에서 다뤘습니다.

```mermaid
flowchart TB
  A["비동기 호출 Event"] --> B["Lambda 내부 이벤트 큐"]
  B --> C["Invoke 1회차"]
  C -->|"성공"| D["OnSuccess 목적지"]
  C -->|"함수 오류"| E["재시도 1 · 1분 뒤"]
  E --> F["재시도 2 · 2분 뒤"]
  F -->|"실패"| G["OnFailure 목적지 · DLQ"]
  C -.->|"스로틀 429 · 시스템 오류 500"| H["최대 6시간 지수 백오프<br/>1초에서 5분"]
  H --> C
```

```bash
# 재시도 2회를 유지하면서 실패 이벤트를 SQS DLQ로 보낸다
aws lambda update-function-event-invoke-config \
  --function-name orders-async \
  --maximum-retry-attempts 2 \
  --maximum-event-age-in-seconds 3600 \
  --destination-config '{"OnFailure":{"Destination":"arn:aws:sqs:ap-northeast-2:123456789012:orders-dlq"}}'
```

비동기 호출은 내부 큐가 최종 일관적이므로 성공한 호출도 같은 이벤트를 두 번 받을 수 있습니다. 또 큐가 길면 이벤트가 나이를 먹고 버려질 수 있습니다. 그래서 비동기 함수와 SQS 소스 매핑 함수 모두 **멱등성**이 전제입니다. `FunctionResponseTypes`로 실패를 좁혀 반환했는데 다운스트림 쓰기가 중복되면 부분 배치 응답의 의미가 없습니다. 멱등성 키 설계는 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)에서 다뤘고, 조건부 쓰기로 중복을 막는 구현은 [DynamoDB 단일 테이블 설계](/posts/dynamodb-single-table-design-gsi-transactions-production/)에 있습니다. 비동기 이벤트의 동시성·나이 지표는 `AsyncEventAge`·`AsyncEventsDropped`·`DestinationDeliveryFailures`로 봅니다.

## 5. VPC와 RDS Proxy 연결 풀 설계 — Hyperplane ENI, Pinning, 타임아웃 엔벨로프

### 5.1 Hyperplane ENI와 VPC 연결의 지연 지점

Lambda 함수가 VPC 안 RDS에 붙으려면 VPC 설정을 해야 합니다. 이때 Lambda는 직접 ENI를 만들지 않고 **Hyperplane ENI**라는 관리형 네트워크 인터페이스를 씁니다. 같은 서브넷·보안 그룹 조합을 쓰는 함수들은 ENI 하나를 공유하고, ENI 하나가 **최대 65,000개 연결(포트)**을 처리합니다. 한도를 넘으면 Lambda가 트래픽과 동시성에 맞춰 ENI를 늘립니다.

VPC와 관련해 운영에서 걸리는 지점은 "콜드 스타트"보다 ENI의 생명주기입니다.

- 새 함수에 ENI를 만드는 동안 함수는 `Pending` 상태로 남고 호출할 수 없습니다. 문서는 수 분이 걸릴 수 있다고 적습니다. 함수가 `Active`가 된 뒤에야 호출됩니다.
- 14일 동안 호출이 없는 함수는 Lambda가 Hyperplane ENI를 회수하고 함수를 `Inactive`로 바꿉니다. 다음 호출은 실패하고, ENI를 다시 만드는 동안 `Pending`에 머뭅니다. VPC 설정을 뺄 때는 ENI 정리에 최대 20분이 걸립니다.
- 실행 역할에는 `ec2:CreateNetworkInterface`·`DescribeNetworkInterfaces`·`DescribeSubnets`·`DeleteNetworkInterface`·`AssignPrivateIpAddresses`·`UnassignPrivateIpAddresses`가 필요합니다(관리형 정책 `AWSLambdaVPCAccessExecutionRole`). 이 권한은 함수 코드에도 그대로 주어지므로, 최소 권한을 지키려면 `lambda:SourceFunctionArn` 조건으로 함수 코드의 EC2 호출을 거부하는 정책을 붙입니다. 최소 권한 정책 평가는 [AWS IAM 최소 권한 설계](/posts/aws-iam-least-privilege-policy-evaluation-sts-design/)에서 다뤘습니다.
- VPC에 붙은 함수는 기본적으로 인터넷에 나가지 못합니다. 프라이빗 서브넷에서 NAT Gateway를 거치거나, S3·DynamoDB는 Gateway Endpoint, 나머지 AWS API는 Interface Endpoint(PrivateLink)를 씁니다. NAT 경유 GB당 요금과 S3 Gateway Endpoint 무료 차이는 [AWS VPC 네트워킹 설계](/posts/aws-vpc-nat-gateway-privatelink-networking-design/)에 정리했습니다.
- VPC 안에서 Lambda가 동시에 1,000개로 늘면 ENI당 포트와 서브넷 IP도 함께 써야 합니다. RDS Proxy를 앞에 두는 이유의 절반은 이 동시 연결 수 때문입니다.

### 5.2 RDS Proxy 핵심 파라미터

Lambda는 실행 환경 하나가 한 번에 호출 하나만 처리합니다. 동시 호출이 500개면 최대 500개의 실행 환경이 생기고, 각자 DB 커넥션을 하나씩 열면 DB의 `max_connections`를 곧바로 넘습니다. **Amazon RDS Proxy**는 이 사이에서 클라이언트 연결을 받아 소수의 백엔드 DB 커넥션에 다중화(multiplexing)하는 풀입니다. 자격 증명은 Secrets Manager에서 읽고, TLS와 IAM 인증을 지원하며, 페일오버 때 애플리케이션 연결을 유지합니다. Lambda가 프록시에 붙으려면 프록시와 같은 VPC에 있어야 합니다.

| 파라미터 | 기본값 | 범위 | 실무 메모 |
|---|---|---|---|
| `IdleClientTimeout` | 1,800초(30분) | **1분~8시간**(1~28,800초) | 클라이언트 연결이 진짜 유휴일 때만 닫는다 |
| `MaxConnectionsPercent` | 100 | 1(MaxIdleConnectionsPercent와 1 중 작은 값)~100 | DB `max_connections` 대비 상한. 피크 사용량의 30% 머리 위 여유 |
| `MaxIdleConnectionsPercent` | `MaxConnectionsPercent`의 50% (SQL Server는 5%) | 0~`MaxConnectionsPercent` | 백엔드 연결이 5분간 무활동이면 유휴로 본다 |
| `ConnectionBorrowTimeout` | 120초(2분) | 0~5분 | 풀이 최대이거나 페일오버 중 대기. **0은 비권장** |
| 클라이언트 연결 최대 수명 | **24시간** | 변경 불가 | 앱 풀의 max lifetime을 24시간보다 짧게 |
| 초기화 쿼리(init query) | 없음 | SQL 문 여러 개 | 새 백엔드 연결마다 실행. 세션 설정을 여기로 옮기면 핀닝이 준다 |

- **24시간 최대 수명**은 변경할 수 없는 고정 한도입니다. 프록시가 30분 유휴 타임아웃보다 먼저 24시간에 연결을 끊을 수 있으므로, 애플리케이션 커넥션 풀의 최대 수명은 24시간보다 짧게 둡니다. 프록시는 쓰지 않는 백엔드 연결도 24시간이 지나면 닫습니다.
- **`MaxConnectionsPercent`의 30% 여유**는 권고가 아니라 운영에서 자주 부딪히는 요구입니다. 프록시가 여러 노드에 연결 쿼터를 분배하며 내부 용량이 바뀔 때 여유가 없으면 `DatabaseConnectionsBorrowLatency`가 튀고 쿼리 지연이 늘어납니다. 여러 프록시가 같은 DB를 볼 때는 합계가 100%를 넘지 않아야 합니다.
- **`ConnectionBorrowTimeout`이 0**이면 풀에 이미 놀고 있는 커넥션이 없을 때 바로 오류를 냅니다. 최대 용량 미만이라 새로 열 수 있어도 그렇습니다. 풀이 커질 기회를 스스로 막으므로 0이 아닌 값을 씁니다.
- **프로비저닝 프리워밍**: 풀은 최대치만큼 커져 있지 않습니다. 급증 대비가 중요하면 `MaxIdleConnectionsPercent`를 높여 유휴 커넥션을 남깁니다.
- RDS Proxy는 백엔드 연결에 주기적으로 ping을 보내므로 DB 쪽 유휴 타이머는 프록시 기준과 다르게 움직입니다. DB의 `idle_in_transaction_session_timeout` 같은 값은 프록시의 유휴 처리와 별개로 봅니다.

### 5.3 Pinning — 연결 재사용을 막는 것들

RDS Proxy의 다중화는 트랜잭션이 끝나면 백엔드 커넥션을 다른 클라이언트에게 돌려주는 방식입니다. 그런데 세션 상태를 바꾸는 구문을 만나면 프록시는 그 클라이언트 연결을 특정 백엔드 연결에 **고정(pinning)**합니다. 고정된 세션은 끝날 때까지 같은 DB 커넥션을 쓰고, 다른 세션은 그 커넥션을 재사용할 수 없습니다. 거의 모든 연결이 고정되면 프록시는 "커넥션 풀 비용을 낸 대로" 쓰지 못합니다.

| 엔진 | 핀닝을 일으키는 것 | 핀닝하지 않는 것 |
|---|---|---|
| **모든 엔진** | **16KB를 넘는 문장 텍스트** | 16KB 이하 문장 |
| PostgreSQL | `SET`(명시적 트랜잭션 블록 안의 `SET LOCAL`은 예외, `set_config(name, value, true)`는 핀닝), `PREPARE`·`DEALLOCATE`·`EXECUTE`·`DISCARD`, 임시 테이블·시퀀스·뷰, 커서 선언, `LISTEN`, 모듈 로드, `nextval`·`setval`을 함수로 조작, `pg_advisory_lock`·`pg_try_advisory_lock`, `DISCARD ALL`을 리셋 쿼리로 쓰는 커넥션 풀 | 트랜잭션 수준 advisory 락(`pg_advisory_xact_lock` 계열) |
| MySQL·MariaDB | 임시 테이블, prepared statement(SQL 텍스트든 바이너리 프로토콜이든), 사용자·시스템 변수 변경(`EXCLUDE_VARIABLE_SETS` 핀닝 필터로 일부 예외, 이 필터는 MySQL에만 있음), `GET_LOCK`, `LOCK TABLES`, `ROW_COUNT`·`FOUND_ROWS`(가끔), `/*! ... */` 실행 주석 | `SET LOCAL`, 저장 프로시저 호출(단, 프로시저 내부 세션 상태 변경은 프록시가 못 본다) |
| SQL Server | MARS, 분산 트랜잭션(DTC), 임시 테이블·커서·prepared statement, 일부 `SET` 문 | 추적되는 `SET` 문(ANSI_NULLS 등) |

운영에서 가장 많이 걸리는 것은 세 가지입니다.

1. **pgJDBC의 서버 측 prepared statement**: pgJDBC는 기본 `prepareThreshold=5`로, 같은 구문을 5번 실행하면 서버 측 prepared statement를 만듭니다. PostgreSQL 프록시는 `PREPARE`·`EXECUTE`를 핀닝으로 처리하므로, JDBC URL에 `prepareThreshold=0`을 붙이거나 `preferQueryMode=simple`로 바꾸는 것이 흔한 처방입니다. Spring의 JPA도 같은 커넥션 풀을 쓰므로 이 설정 하나로 핀닝 비율이 크게 달라집니다.
2. **16KB 넘는 문장**: 대량 `INSERT ... VALUES` 묶음, 거대한 `IN` 목록, JSON을 넣은 한 문장이 16KB를 넘으면 그 세션이 고정됩니다. 배치 인서트는 16KB 아래로 나눕니다. `reWriteBatchedInserts=true`를 쓰더라도 프록시가 보는 문장 크기를 확인합니다.
3. **`DISCARD ALL` 리셋 쿼리**: PgBouncer 스타일로 연결 반환 시 `DISCARD ALL`을 보내는 커넥션 풀은 PostgreSQL에서 해제 시점에 핀닝을 일으킵니다. HikariCP는 기본적으로 `DISCARD ALL`을 보내지 않습니다.

장시간 세션 상태가 꼭 필요하면 프록시 타깃 그룹의 **초기화 쿼리**에 `SET` 문들을 넣어 새 백엔드 연결마다 한 번만 실행되게 합니다. 핀닝 빈도는 CloudWatch `DatabaseConnectionsCurrentlySessionPinned` 지표로 확인합니다.

### 5.4 liveness 체크와 타임아웃 엔벨로프

`IdleClientTimeout`에서 자주 오해가 생깁니다. 공식 문서는 **연결이 진짜 유휴여야** 이 타이머가 작동하고, `SELECT 1` 같은 간단한 상태 확인이나 MySQL의 `COM_PING` 같은 프로토콜 핑만 보내도 유휴가 아니라고 못 박습니다. 애플리케이션 커넥션 풀이 스스로 하는 liveness 체크는 이 타임아웃을 깨워서, 프록시가 닫아야 할 연결을 계속 붙잡게 만듭니다. 고정된 유휴 연결이 DB 커넥션을 차지하면 다른 클라이언트가 못 씁니다.

- HikariCP의 `keepaliveTime`은 일정 간격으로 연결에 ping을 보내는 기능입니다. RDS Proxy 앞에서는 `0`(비활성)으로 두거나, 프록시의 `IdleClientTimeout`보다 훨씬 짧게 잡은 풀의 `idleTimeout`에 맡깁니다.
- 앱 풀의 `idleTimeout`은 프록시의 `IdleClientTimeout`보다 **짧게** 잡습니다. 앱이 먼저 닫고, 프록시의 타임아웃은 백스톱입니다.
- 앱 풀의 `maxLifetime`은 24시간보다 짧게 잡습니다. HikariCP는 `maxLifetime`이 30초 이상 남지 않으면 커넥션을 쓰지 않는 정책이 있어, 24시간에 너무 가깝게 잡지 말고 20분~55분처럼 짧게 가져갑니다.
- `ConnectionBorrowTimeout`은 앱이 커넥션을 기다리는 시간보다 길게 둡니다. HikariCP의 `connectionTimeout` 기본 30초 < 프록시 `ConnectionBorrowTimeout` 120초가 이 관계입니다. 앱이 먼저 타임아웃해 장애를 빨리 알리고, 프록시는 페일오버 같은 일시 정지를 버텨 줍니다.

전체 원칙은 계층별 타임아웃을 **봉투(envelope)**처럼 맞추는 것입니다 — 상위(클라이언트) 설정 ≤ 하위(프록시) 설정 ≤ 그 아래(DB) 설정이고, 경계마다 몇 초의 여유를 둡니다. 문서 표현으로 `client timeout < proxy timeout < database timeout`입니다. 계층별 타임아웃과 HikariCP·pgJDBC 세부는 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)에서 다뤘습니다.

| 계층 | 설정 | 예시 값 | 관계 |
|---|---|---|---|
| 앱 풀 대여 | Hikari `connectionTimeout` | 15초 | < `ConnectionBorrowTimeout` |
| 프록시 대여 | `ConnectionBorrowTimeout` | 120초 | 기본값 |
| 앱 풀 유휴 종료 | Hikari `idleTimeout` | 5분 | < `IdleClientTimeout` |
| 프록시 유휴 종료 | `IdleClientTimeout` | 30분 | 기본값, 1분~8시간 |
| 앱 풀 최대 수명 | Hikari `maxLifetime` | 20~55분 | < 24시간 |
| 프록시 최대 수명 | 고정 | 24시간 | 변경 불가 |
| Lambda 함수 타임아웃 | 핸들러 전체 | 쿼리 예산보다 큼 | 가시성 타임아웃 ≥ 6배 |

### 5.5 Java 25·Spring 구성 예제

Lambda 안에서 RDS Proxy를 쓸 때의 Java 설정은 세 가지가 핵심입니다. 엔드포인트는 RDS 인스턴스가 아니라 **프록시 엔드포인트**를 씁니다. 풀 크기는 실행 환경 1개가 동시 호출 1개라는 전제로 **작게**(2~4) 둡니다 — 커넥션 총량은 실행 환경 수 × 풀 크기지만, 프록시가 다중화하므로 커넥션 대여가 병목이 아닌 한 풀을 키울 필요가 없습니다. 그리고 prepared statement 핀닝을 피하는 JDBC 옵션(`prepareThreshold=0`)을 넣습니다.

```java
@Configuration
class RdsProxyDataSourceConfig {

  @Bean
  DataSource dataSource() {
    HikariConfig config = new HikariConfig();
    // RDS 인스턴스가 아니라 RDS Proxy 엔드포인트
    config.setJdbcUrl("jdbc:postgresql://orders-proxy.proxy-abcd1234.ap-northeast-2.rds.amazonaws.com:5432/orders"
        + "?prepareThreshold=0");            // 서버 측 prepared statement를 만들지 않는다 (핀닝 방지)
    config.setUsername("lambda_orders");      // 자격 증명은 Secrets Manager·IAM 인증과 함께 운영
    config.setMaximumPoolSize(2);            // 실행 환경 1개 = 동시 호출 1개
    config.setConnectionTimeout(15_000);     // ConnectionBorrowTimeout(120초)보다 짧게
    config.setIdleTimeout(300_000);          // IdleClientTimeout(30분)보다 짧게
    config.setMaxLifetime(1_200_000);        // 프록시 강제 종료 24시간보다 훨씬 짧게
    config.setKeepaliveTime(0);              // SELECT 1 liveness가 유휴 타이머를 깨우지 않게
    return new HikariDataSource(config);
  }
}
```

IAM 인증을 쓸 때는 연결을 맺을 때마다 15분 만료의 IAM 인증 토큰을 생성해야 하고, 토큰이 만료된 뒤에는 기존 연결이 고정(pinned)되어 있지 않다면 재인증이 정상 동작합니다. 정적 비밀번호가 부담이라면 RDS Proxy의 IAM 인증과 `DefaultAuthScheme=IAM_AUTH`(프록시에서 DB까지 IAM 인증) 조합을 검토합니다.

## 6. 비용·모니터링·트러블슈팅, 체크리스트 12항목

### 6.1 요금 비교

| 항목(us-east-1, 2026-12) | 단가 | 메모 |
|---|---|---|
| 요청 | $0.20 / 100만 | x86·Arm 동일. 스로틀된 요청은 과금 안 됨 |
| Duration x86 | $0.0000166667 / GB-초 | 첫 월 60억 GB-초 구간 |
| Duration arm64 | $0.0000133334 / GB-초 | x86보다 20% 낮음 |
| Provisioned Concurrency | $0.0000041667 / GB-초(x86) · $0.0000033334(Arm) | 켠 시간만큼 5분 올림, 무료 티어 없음 |
| PC 켜진 동안 실행 | $0.0000097222 / GB-초(x86) · $0.0000077778(Arm) | 요청 요금 별도 |
| SnapStart 캐시(Python·.NET) | $0.0000015046 / GB-초 | 최소 3시간. **Java 관리형 런타임은 무료** |
| SnapStart 복원(Python·.NET) | $0.0001397998 / GB | 복원 1회당 |
| Managed Instances | 요청 $0.20/100만 + EC2 요금 + 관리 수수료 15%(GPU 9.75%) | 요청별 Duration 과금 없음 |
| 임시 스토리지 | 512MB 무료, 초과분 $0.0000000309/GB-초 | 512MB~10,240MB |
| SQS 프로비저닝 모드 | EPU(이벤트 폴러) 요금 별도 | 폴러마다 SQS 폴링 API 요금도 |

청구서를 키우는 함정은 다섯 가지입니다. 첫째, **Init 시간도 Duration으로 과금**됩니다 — 메모리를 키운 Java 함수의 콜드 스타트는 호출당 수백 ms~수 초가 그대로 청구됩니다. 둘째, **Provisioned Concurrency는 켜 둔 시간 전부**를 과금하므로 스케줄을 안 끄면 밤에도 돈이 나갑니다. 셋째, Python·.NET **SnapStart 버전을 지우지 않으면** 캐시 요금이 계속 붙습니다. 넷째, **메모리를 CPU 대용으로 올리기**만 하면 I/O 대기 함수는 손해입니다. 다섯째, VPC 안 NAT 경유 트래픽과 CloudWatch Logs 저장 비용은 Lambda 요금표 밖에서 커집니다.

### 6.2 모니터링 지표

| 영역 | 지표 | 보는 법 |
|---|---|---|
| 콜드 스타트 | `INIT_REPORT`의 Init Duration, `RESTORE_REPORT` | `Duration`에는 콜드 스타트 시간이 포함되지 않으므로 로그의 Init Duration과 `Duration` p99를 같이 본다 |
| 동시성 | `ConcurrentExecutions`, `Throttles`, `UnreservedConcurrentExecutions`, `ClaimedAccountConcurrency` | `Throttles`가 0이 아니면 예약 동시성·계정 쿼터·다운스트림 중 병목 확인 |
| 프로비저닝 | `ProvisionedConcurrentExecutions`, `ProvisionedConcurrencyUtilization`, `ProvisionedConcurrencySpilloverInvocations` | 이용률이 낮으면 과잉, 스필오버가 있으면 부족 |
| 비동기 | `AsyncEventsReceived`, `AsyncEventAge`, `AsyncEventsDropped`, `DestinationDeliveryFailures` | 이벤트 나이가 쌓이면 재시도·스로틀 확인 |
| SQS ESM | `ProvisionedPollers`, 큐의 대략 가시 메시지 수, `Errors` | 프로비저닝 모드에서 폴러가 최대치에 붙어 있으면 확장 한계 |
| Managed Instances | `Throttles`와 `CPUThrottles`·`MemoryThrottles`·`DiskThrottles`·`ConcurrencyThrottles` | 스로틀 원인이 어느 자원인지 세부 지표로 구분 |
| RDS Proxy | `DatabaseConnections`, `MaxDatabaseConnectionsAllowed`, `DatabaseConnectionsBorrowLatency`, `DatabaseConnectionsCurrentlySessionPinned`, `ClientConnections` | 핀닝 수치가 `DatabaseConnections`에 가깝다면 5.3절 원인 확인 |

### 6.3 증상별 트러블슈팅

| 증상 | 흔한 원인 | 확인·조치 |
|---|---|---|
| 간헐적 p99 급등 | 콜드 스타트(Init·JVM·스프링) | 로그 `INIT_REPORT`의 Init Duration 확인. Java 25 + SnapStart, 또는 PC·Managed Instances 검토 |
| 동기 호출이 계속 429 | 계정 동시성 1,000 소진, 예약 동시성 부족 | `Throttles`·`ClaimedAccountConcurrency` 확인. 계정 한도 증설 또는 예약 동시성 재배분 |
| SQS가 쌓여도 동시성이 안 늘어남 | 표준 모드 상한 1,250, `MaximumConcurrency` 상한 | 최대 동시성·예약 동시성 확인, 필요하면 프로비저닝 모드 |
| 같은 메시지가 반복 처리됨 | 가시성 타임아웃 < 6× 함수 타임아웃, 부분 배치 미설정, 비동기 재시도 | 가시성 타임아웃·`ReportBatchItemFailures`·멱등성 확인 |
| RDS 연결 부족 | 실행 환경 수 × 앱 풀 크기 > `max_connections` | RDS Proxy 앞단 배치, `MaxConnectionsPercent`의 30% 여유 확인 |
| 프록시 대여 지연 증가 | 핀닝, `MaxIdleConnectionsPercent` 낮음, `ConnectionBorrowTimeout` 0 | `DatabaseConnectionsCurrentlySessionPinned`·`DatabaseConnectionsBorrowLatency` 확인 |
| 유휴 연결이 안 끊김 | `SELECT 1`·keepalive·`COM_PING`이 타이머를 깨움 | 풀 keepalive 끄기, 앱 `idleTimeout` < `IdleClientTimeout` |
| VPC 함수 첫 호출 실패 | ENI `Pending`·14일 유휴로 `Inactive` | 함수 상태 확인, 호출로 깨우고 재시도 |
| `SnapStartTimeoutException` | Restore 10초 초과 | `afterRestore` 훅을 가볍게, 연결은 지연 초기화 |
| SnapStart 후 고유값 중복 | Init에서 만든 UUID·난수 시드·시크릿·연결 | CSPRNG·`afterRestore` 재생성·스캐너 |
| 관리 수수료만 예상보다 큼 | EC2 할인은 컴퓨트에만 적용 | 관리 수수료는 온디맨드 가격 기준 15%로 계산 |
| 비동기 이벤트 유실 | 재시도 소진·나이 초과 후 목적지 없음 | OnFailure 목적지·DLQ, `AsyncEventsDropped` 알림 |

### 6.4 실무 체크리스트 12항목

1. 함수의 메모리와 vCPU 관계(1,769MB = 1 vCPU)를 알고, CPU·I/O 병목에 맞게 메모리를 정했다.
2. arm64 호환 여부를 확인하고, 가능한 함수는 arm64로 20% 낮은 Duration 단가를 쓴다.
3. 콜드 스타트 p99를 `INIT_REPORT`·Init Duration으로 측정하고, SnapStart·Provisioned Concurrency·Managed Instances 중 하나를 부하 특성에 맞게 골랐다.
4. Java 25 관리형 런타임에서는 커스텀 AOT cache를 쓰지 않고, `AWS_LAMBDA_JAVA_TOOL_OPTIONS`를 쓰면 기본 옵션을 직접 다시 적는다.
5. SnapStart를 켰다면 게시 버전·별칭에 붙였고, `$LATEST`나 Provisioned Concurrency와 섞지 않았다.
6. SnapStart의 Uniqueness(난수·UUID·시크릿·DB 연결)를 점검하고 `beforeCheckpoint`·`afterRestore`에 강한 참조로 등록했다.
7. Reserved concurrency와 계정 쿼터, SQS `MaximumConcurrency`의 합계 관계를 계산했다(합계 ≤ 예약 동시성).
8. SQS 가시성 타임아웃 ≥ 6 × 함수 타임아웃(+ 배치 윈도우), `maxReceiveCount` ≥ 5로 두었다.
9. `ReportBatchItemFailures`를 켜고, 실패 항목만 반환하며, FIFO는 첫 실패부터 남은 항목까지 반환한다.
10. 비동기 호출에 OnFailure 목적지·DLQ와 멱등성 처리를 붙이고, 재시도 횟수·보관 시간을 업무 SLA에 맞게 정했다.
11. RDS Proxy 앞에서는 `prepareThreshold=0`, 16KB 미만 문장, 초기화 쿼리로 핀닝을 줄이고, 앱 풀 maxLifetime < 24시간·keepalive 비활성으로 맞췄다.
12. 타임아웃을 봉투처럼 정렬했다 — Hikari connectionTimeout < ConnectionBorrowTimeout, Hikari idleTimeout < IdleClientTimeout, 클라이언트 < 프록시 < DB.

### 6.5 마무리

Lambda의 운영 문제는 대부분 "함수 코드 밖"에서 생깁니다. 실행 환경이 어떻게 만들어지고 얼고 사라지는지, 그 환경이 몇 개까지 늘어 DB에 연결을 몇 개나 열게 되는지, 그리고 그 연결이 프록시에서 언제 고정되는지를 알면 대부분의 함정은 예측 가능한 숫자가 됩니다. Java 25의 AOT cache와 SnapStart, SQS 프로비저닝 모드, Managed Instances는 모두 "콜드 스타트와 동시성 한계를 돈으로 바꾸는" 선택지이고, RDS Proxy는 그 동시성을 DB가 감당할 수 있는 만큼으로 눌러 주는 장치입니다. 오늘 바로 볼 것은 세 가지입니다 — `INIT_REPORT`의 Init Duration, `Throttles`와 `ConcurrentExecutions`, 그리고 `DatabaseConnectionsCurrentlySessionPinned`입니다.
