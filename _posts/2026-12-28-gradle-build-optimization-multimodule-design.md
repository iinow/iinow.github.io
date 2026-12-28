---
layout: post
title: "Gradle 9.9 빌드 최적화와 멀티모듈 실무 설계 — Configuration Cache, Isolated Projects, build-logic, CI 튜닝까지"
summary: "Gradle 9.9.4 기준으로 Configuration Cache와 Build Cache의 차이, Isolated Projects 제약과 마이그레이션, Version Catalog·build-logic 멀티모듈 설계, CI JVM 튜닝과 의존성 잠금·검증까지 정리합니다."
image: /img/og/gradle-build-optimization-multimodule-design.png
image_alt: "Gradle 9.9 빌드 최적화와 멀티모듈 실무 설계 — Configuration Cache, Isolated Projects, build-logic, CI 튜닝까지"
category: 개발
lang: ko
ref: gradle-build-optimization-multimodule-design
---

<dl class="facts">
  <div><dt>Gradle</dt><dd>9.9.4</dd></div>
  <div><dt>Isolated Projects</dt><dd class="long">Incubating · 9.7+</dd></div>
  <div><dt>Configuration Cache</dt><dd class="long">Gradle 10 기본</dd></div>
  <div><dt>Foojay resolver</dt><dd class="long">1.0.0</dd></div>
</dl>

`./gradlew build` 한 줄이 끝날 때까지 Gradle은 세 단계를 지납니다. 초기화(settings·init 스크립트 평가), 구성(모든 프로젝트의 빌드 스크립트 평가와 태스크 그래프 계산), 실행(태스크 수행)입니다. 모듈이 서른 개를 넘고, 빌드 스크립트마다 플러그인과 `subprojects {}` 블록이 얽히기 시작하면 체감 빌드 시간의 대부분은 **구성 단계**와 **캐시가 깨진 태스크**에서 나옵니다. 코드를 한 줄 고치지 않았는데 CI가 8분씩 걸리는 이유도 대개 이 둘입니다.

2026년 하반기 Gradle 9.7~9.9.4 릴리스는 이 문제를 정면으로 다룹니다. **Isolated Projects**가 9.7.0(2026-08-06)에서 experimental을 벗어나 incubating이 됐고, **Configuration Cache**는 "Gradle 10에서 기본 활성화"를 예고한 상태이며, 9.9.0(2026-11-06)에는 **Kotlin DSL 스크립트 증분 컴파일**이 들어와 `buildSrc`나 included build 시그니처가 바뀌었을 때의 스크립트 재컴파일이 최대 65% 빨라졌습니다. 동시에 10월 7일~12월 10일 사이에 보안 권고 13건(Critical 2·High 10·Medium 1)이 공개돼, 최신 패치로 올리는 일 자체가 빌드 보안 작업이 됐습니다.

기준 버전은 **Gradle 9.9.4**(2026-12-10, SHA-256 `b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b`)입니다. 8.x는 **8.14.9**(2026-12-10)가 Gradle 10 전까지 유지보수만 받는 마지막 마이너입니다. 1장에서 9.7~9.9.4 변경점과 보안 패치를, 2장에서 Configuration Cache와 Build Cache를, 3장에서 Isolated Projects와 마이그레이션을, 4장에서 Version Catalog·`build-logic`·included build 멀티모듈 설계를, 5장에서 JVM·Daemon·GitHub Actions 튜닝을, 6장에서 의존성 잠금·검증과 체크리스트 12항목을 다룹니다. 관련 글로는 [Spring Boot Docker 이미지 최적화](/posts/spring-boot-docker-image-optimization/), [Spring Boot 테스트 실무 전략](/posts/spring-boot-testing-strategy/), [GitHub Actions CI/CD 보안·최적화](/posts/github-actions-cicd-security-optimization/), [JVM 메모리와 GC 실무 튜닝](/posts/jvm-gc-memory-tuning-design/), [공급망 보안(SBOM·Cosign·SLSA)](/posts/supply-chain-security-sbom-cosign-slsa-design/), [Spring Boot 4 OpenAPI Gradle 플러그인](/posts/spring-boot-4-openapi-gradle/), [Spring Modulith 모듈형 모놀리스 설계](/posts/spring-modulith-modular-monolith-design/)를 이어 두었습니다.

## 1. Gradle 9.7 ~ 9.9.4 — 2026년 하반기 릴리스와 보안 패치

### 1.1 릴리스 연표와 기준 버전

빌드 최적화 글에서 릴리스 연표를 먼저 보는 이유는, Configuration Cache·Isolated Projects 관련 기본값과 속성 이름이 최근 3~4개 마이너에서 계속 바뀌었기 때문입니다. 블로그나 스택오버플로의 예전 예제가 9.9.4에서 그대로 동작하지 않는 경우가 많습니다.

| 버전 | 날짜 | 핵심 변경 |
|---|---|---|
| 9.7.0 | 2026-08-06 | Isolated Projects experimental → **incubating**. `org.gradle.isolated-projects`·`--isolated-projects`가 정식 이름이 되고 `org.gradle.unsafe.isolated-projects.*`는 deprecated(별칭으로 동작). 첫 위반에서 즉시 실패가 기본, 진단(diagnostics)·위험 감수 무시(dangerously-ignore-problems) 모드 추가. `-x`/`--exclude-tasks`가 Isolated Projects에서도 지원 |
| 9.8.0 | 2026-09-24 | **Java 27**을 데몬과 툴체인에서 지원. Maven mirror 설정 재사용(`org.gradle.mirror.maven.settings=true`). Maven Publish 플러그인이 up-to-date 체크에 참여(`GenerateMavenPom` 재생성 안 함). `Copy`·`Sync`에 지연 `destinationDirectory` |
| 9.9.0 | 2026-11-06 | **Kotlin DSL 스크립트 증분 컴파일**(Kotlin Build Tools API 기반, `buildSrc`·included build 변경 후 재컴파일 최대 65% 단축). 메서드가 아닌 JUnit Platform 테스트(ArchUnit `@ArchTest`·Spek)에도 `--tests` 필터 적용. `wrapper` 태스크가 사용자 지정 속성 유지. Problems API 11개 루트 그룹(`Compilation > Java` 등). Eclipse Buildship에서 Isolated Projects 지원. User Manual Markdown 제공 + 빌드 보안 챕터 추가 |
| 9.9.1 | 2026-11-10 | 보안 3건: Version catalog 코드 인젝션(Critical 9.3, 8.14.7 동시 수정), 데몬 레지스트리 신뢰(High 8.6), 오래된 레지스트리 항목(포트 점유, High 7.0) |
| 9.9.2 | 2026-11-19 | 보안 4건: SFTP 호스트 키 미검증(High 8.9), transitive snapshot 의존성 검증 누락(High 8.8), TestKit 임시 디렉터리 예측 가능(High 7.0), 데몬 레지스트리 생성 경합(High 7.0) |
| 9.9.3 | 2026-11-27 | `GRADLE_USER_HOME`이 ImDisk RAM 디스크일 때 시작 실패 수정 |
| 9.9.4 | 2026-12-10 | 보안 2건: **Kotlin DSL 플러그인 accessor 코드 인젝션(Critical 9.3)**, repository content filter `includeModule` 정규식 매칭(High 8.9, 8.1부터 이 동작). Commons Codec 1.23.0·Apache MINA SSHD 2.20.1·dd-plist 1.31 업그레이드 |
| 8.14.9 | 2026-12-10 | Gradle 8 마지막 마이너(유지보수 전용). 9.9.4와 함께 위 13건 전부 수정 |

호환 범위는 분명히 해 둡니다. 9.9.4는 **Java 17~27에서 실행**되고(JVM 28 이상 미지원), 임베디드 Kotlin은 2.4.21(9.9.0 기준)이며, Kotlin 2.0.0~2.5.0-Beta1과 테스트됩니다. Android Gradle Plugin은 9.0~9.5.0-alpha10 범위입니다. Java 25·26·27은 데몬과 툴체인 모두에서 9.1.0·9.4.0·9.8.0부터 지원되므로, 최신 JDK로 빌드하려면 9.9.4가 가장 안전한 선택입니다.

### 1.2 9.9.1·9.9.2·9.9.4 보안 패치 — 무엇이 문제였나

Gradle 팀은 2026-12-11 블로그에서 10월 7일~12월 10일 사이에 공개한 권고 13건을 정리했습니다. 9.9.4와 8.14.9가 13건을 모두 누적 수정한 버전입니다. 빌드 스크립트를 쓰는 사람에게 직접 와닿는 것만 추리면 다음과 같습니다.

| 권고 | 등급(CVSS v4) | 노출 조건 | 수정 버전 |
|---|---|---|---|
| Kotlin DSL 플러그인 accessor 코드 인젝션 | Critical 9.3 | `buildSrc` 또는 `kotlin-dsl`을 적용한 included build의 **precompiled script plugin**. 컴파일 클래스패스의 아무 jar나 `META-INF/gradle-plugins/*.properties`의 `implementation-class` 값을 통해 코드 실행 | 8.14.9, 9.9.4 |
| Version catalog accessor 코드 인젝션 | Critical 9.3 | 게시된 version catalog를 import하는 빌드. 버전·좌표·플러그인 ID에 `*/`나 `\u`가 들어가 생성 Java 소스 밖으로 빠져나감 | 8.14.7, 9.9.1 |
| `includeModule` 정규식 매칭 | High 8.9 | 덜 신뢰하는 저장소를 `includeModule`로 거르는 빌드. 8.1부터 인자를 정규식으로 다뤄 `com.acme.foo`의 점이 임의 문자와 매칭 | 8.14.9, 9.9.4 |
| SFTP 저장소 호스트 키 미검증 | High 8.9 | `sftp://` 저장소를 선언한 빌드 | 8.14.8, 9.9.2 |
| transitive snapshot 의존성 검증 누락 | High 8.8 | 의존성 검증을 쓰면서 snapshot을 제공하는 저장소에서 해석 | 8.14.8, 9.9.2 |
| 데몬 관련 5건(레지스트리 신뢰·포트 점유·레지스트리 경합·인증 전 메시지 역직렬화 등) | High 8.6~7.0 | 공유 멀티유저 빌드 호스트, 또는 신뢰하지 않는 저장소를 체크아웃해 IDE로 열거나 Gradle 실행 | 8.14.6~8.14.8, 9.8.1~9.9.2 |

핵심은 두 가지입니다. 첫째, **version catalog와 플러그인 디스크립터는 데이터인데 코드처럼 취급되던 구멍**이었습니다. 9.9.1·8.14.7은 카탈로그 항목에 `*/`나 `\u`가 있으면 로딩 시점에 빌드를 실패시키고, 9.9.4·8.14.9는 잘못된 플러그인 디스크립터를 건너뛰며 경고를 남깁니다.

```text
In version catalog libs, on alias 'example' version '…' contains '*/', which is not allowed
Ignoring 1 plugin descriptor(s) with an invalid plugin id or implementation class in '<path to the jar>'.
```

둘째, **의존성 검증(dependency verification)은 이 공격을 막아 주지 않습니다.** 검증은 "기록한 그 jar를 받았는가"를 보는 장치이지, "그 jar가 무해한가"를 보는 장치가 아닙니다. 플러그인 accessor 인젝션은 `compileOnly`나 transitive 의존성, 심지어 클래스가 하나도 없는 jar로도 가능했습니다. 이미 의심되는 저장소를 썼다면 생성 소스를 직접 확인하는 포렌식 방법이 권고에 안내돼 있습니다.

```bash
grep -rnE 'plugin implemented by \[.*\*/' --include=PluginSpecBuilders.kt .
```

이 파일은 precompiled script plugin이 있는 프로젝트의 `build/generated-sources/kotlin-dsl-external-plugin-spec-builders/PluginSpecBuilders.kt`에 있습니다. 다만 추적 흔적이 없다고 공격이 없었다고 단정할 수는 없다고 권고가 명시합니다.

### 1.3 빌드 세 단계와 최적화 지점

Configuration Cache·Build Cache·Isolated Projects가 각각 어느 단계를 건드리는지 한 장으로 정리하면 헷갈리지 않습니다. **초기화는 항상 실행**되고, Configuration Cache는 **구성 단계를 통째로 건너뛰며**, Isolated Projects는 그 구성 단계를 **프로젝트 단위로 병렬화**하고, Build Cache는 **실행 단계의 태스크 출력을 재사용**합니다.

```mermaid
flowchart TD
  START["gradlew build"] --> INIT["초기화<br/>init · settings 스크립트 평가"]
  INIT --> HIT{"Configuration Cache<br/>항목과 입력 일치?"}
  HIT -->|"히트"| LOAD["직렬화된 태스크 그래프 로드"]
  HIT -->|"미스"| CONF["구성<br/>Isolated Projects면 프로젝트 병렬 평가"]
  CONF --> STORE["그래프 직렬화 후 다시 로드<br/>미스여도 로드 경로로 실행"]
  STORE --> LOAD
  LOAD --> EXEC["실행<br/>태스크 실행"]
  EXEC --> BCHIT{"Build Cache<br/>태스크 입력 일치?"}
  BCHIT -->|"히트"| FROM["FROM-CACHE<br/>이전 출력 재사용"]
  BCHIT -->|"미스"| RUN["태스크 직접 실행"]
```

Configuration Cache가 미스여도 방금 쓴 캐시를 다시 읽어 실행한다는 점이 눈에 띄지 않는 중요한 특성입니다. 히트와 미스가 같은 실행 경로를 쓰게 해서, 직렬화 문제가 나중 빌드가 아니라 **첫 빌드에서** 드러나게 하려는 설계입니다. 덕분에 미스에서도 태스크 병렬 실행의 이점은 그대로 받습니다.

### 1.4 9.9.4로 올리는 순서

업그레이드는 wrapper부터 바꾸는 것이 안전합니다. 9.9.0부터 `wrapper` 태스크가 기존 `gradle-wrapper.properties`의 사용자 지정 속성(배포 타입 `bin`/`all`, 네트워크 타임아웃·재시도, 경로 등)을 보존하므로, `gradlew wrapper --gradle-version 9.9.4`로 올려도 손으로 넣었던 설정이 사라지지 않습니다. 단, `distributionUrl`은 다시 생성되므로 사내 미러 호스트를 쓰고 있었다면 수동으로 되돌려야 합니다.

```bash
# 신뢰하는 Gradle에서, 배포판 체크섬과 함께 wrapper 생성
gradle wrapper --gradle-version 9.9.4 \
  --distribution-type bin \
  --gradle-distribution-sha256-sum=b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b

./gradlew --version
```

`gradle/wrapper/gradle-wrapper.properties`에 `distributionSha256Sum`을 넣어 두면 wrapper가 받을 배포판 체크섬을 검증합니다. 공식 보안 문서는 이 값을 `gradle.org/release-checksums`에서 가져오라고 못 박습니다(방금 다운로드한 파일에서 계산하면 변조를 잡을 수 없습니다). wrapper JAR은 배포마다 바뀔 수 있으므로, CI에서 wrapper 검증도 켜 둡니다. `gradle/actions/setup-gradle`은 v4부터 wrapper 검증을 기본으로 수행합니다(현재 최신은 v6).

업그레이드 직후 깨질 수 있는 부분은 권고 글에 정리된 두 가지입니다. SFTP 저장소를 쓴다면 호스트가 OpenSSH known hosts에 등록될 때까지 빌드가 실패하고(그 실패가 수정이 동작하는 증거입니다), 의존성 검증과 snapshot을 함께 쓴다면 `verification-metadata.xml`이 snapshot을 덮을 때까지 검증 실패가 납니다.

## 2. Configuration Cache와 Build Cache — 무엇을, 언제 아끼는가

### 2.1 두 캐시의 차이

이름이 비슷해 자주 섞이지만 건드리는 단계와 데이터가 다릅니다. 공식 문서의 비교표를 기준으로 정리하면 다음과 같습니다.

| 구분 | Build Cache | Configuration Cache |
|---|---|---|
| 저장 대상 | 태스크 출력과 artifact transform 출력 | 구성 단계의 결과 — 태스크 그래프, 각 태스크의 구성 상태, 의존성 정보 |
| 캐시 키 | 각 태스크의 선언된 입력(소스, 클래스패스, 액션 구현) | 빌드 로직과 환경(빌드 스크립트, init 스크립트, 구성 시 읽은 환경 변수·속성 등) |
| 회피하는 단계 | 태스크 실행(이전 출력 재사용) | 구성 단계 전체(히트 시 스크립트·플러그인 재평가 안 함) |
| 병렬성과의 관계 | 병렬성과 직교. `--parallel`과 함께 교차 프로젝트 병렬 실행 | 같은 프로젝트 안의 태스크까지 포함해 병렬 실행을 가능하게 함 |
| 저장 위치 | 로컬 `GRADLE_USER_HOME`의 build-cache 디렉터리, 설정 시 원격 캐시 | 빌드 루트의 `.gradle/configuration-cache/` |
| 기본값(9.9.4) | 꺼짐 (`org.gradle.caching=true`로 켬) | 꺼짐 (`org.gradle.configuration-cache=true`로 켬). Gradle 10에서 기본 활성화 예고 |

Configuration Cache는 Gradle 9.0.0부터 "선호하는 실행 모드(preferred mode of execution)"로 설명되지만, 아직 한계가 있습니다. 일부 코어 플러그인의 지원이 부분적이고, 빌드와 플러그인이 요구사항을 지켜야 하며, **IDE import·sync는 아직 Configuration Cache를 쓰지 않습니다**(이 영역은 Isolated Projects가 채웁니다). CI 지원도 계속 바뀌고 있습니다.

### 2.2 켜는 방법과 옵션

명령줄과 `gradle.properties` 양쪽에서 켤 수 있습니다. 자주 쓰는 옵션만 표로 정리했습니다.

| 옵션 | 명령줄 | `gradle.properties` | 메모 |
|---|---|---|---|
| 켜기 | `--configuration-cache` | `org.gradle.configuration-cache=true` | `--no-configuration-cache`로 일시 해제 |
| 문제를 경고로 | `--configuration-cache-problems=warn` | `org.gradle.configuration-cache.problems=warn` | 마이그레이션·일시 진단용. 경고 모드는 문제가 있어도 캐시 항목을 저장해 **조용히 틀린 결과**가 나올 수 있음. 권장 대안은 문제 태스크에 `notCompatibleWithConfigurationCache()` 표시 후 기본 `fail` 유지 |
| 최대 문제 수 | `-Dorg.gradle.configuration-cache.max-problems=5` | `org.gradle.configuration-cache.max-problems=5` | 기본 512. `problems=fail`이면 첫 문제에서 멈춤 |
| 병렬 저장 | `-Dorg.gradle.configuration-cache.parallel=true` | `org.gradle.configuration-cache.parallel=true` | incubating. 읽기는 원래 병렬, 저장이 기본 순차. `--parallel`과 함께여야 효과가 큼. `ConcurrentModificationException`이 흔한 비호환 증상 |
| 읽기 전용 | `-Dorg.gradle.configuration-cache.read-only=true` | `org.gradle.configuration-cache.read-only=true` | incubating. 임시 CI처럼 디스크가 유지되지 않는 환경용. 미스 시 직렬화를 건너뛰므로 실행 시점 위반을 검출하지 못함 |
| 무결성 검사 | `-Dorg.gradle.configuration-cache.integrity-check=true` | `org.gradle.configuration-cache.integrity-check=true` | 8.14+. 트러블슈팅 전용. 항목이 커지고 느려짐 |

경고 모드의 위험은 문서가 특히 강하게 경고합니다. "경고 모드를 켜면 문제가 있어도 캐시 항목을 저장하고, 히트 시 불완전하거나 잘못된 상태를 역직렬화해 실행하므로 조용히 틀린 결과나 이해하기 어려운 오류가 생길 수 있다"는 것입니다. `STABLE_CONFIGURATION_CACHE` 기능 미리보기(`enableFeaturePreview("STABLE_CONFIGURATION_CACHE")`)를 일찍 켜 두면, 빌드 리스너 등록처럼 나중에 기본이 될 엄격한 검증을 Configuration Cache를 켜지 않은 상태에서도 경고로 먼저 만나게 됩니다.

수동 무효화는 `.gradle/configuration-cache` 디렉터리를 지우면 됩니다. Gradle은 24시간에 한 번 이하로 미사용 항목을 점검하고, **7일 이상 쓰지 않은 항목은 자동 삭제**합니다.

### 2.3 히트와 미스 — 판정 흐름

매 호출이 시작될 때 Gradle은 요청한 태스크·인자·환경 정보로 캐시 키를 만들고, 같은 키의 항목이 있으면 현재 구성 입력과 항목에 기록된 **핑거프린트**(구성 준비 시 발견한 입력과 그 값)를 비교합니다. 모든 기록 입력이 그대로면 히트, 하나라도 바뀌거나 항목이 없으면 미스입니다. 판정 입력에는 `GRADLE_USER_HOME`, Gradle 버전, 빌드 스크립트·init 스크립트 내용, 구성 시 읽은 환경 변수·시스템 속성·Gradle 속성, `buildSrc`와 included build의 빌드 로직, 파일 시스템에서 읽은 값 등이 포함됩니다.

히트 시에는 구성 단계 전체 — init 스크립트 실행, settings 스크립트, `buildSrc` 빌드, 빌드 스크립트와 플러그인 적용, 태스크 그래프 계산 — 가 생략됩니다. 그래서 **구성 시점 콜백은 히트에서 다시 실행되지 않습니다.** `BuildListener`, `Gradle.beforeProject`, `Gradle.afterProject`, `Gradle.taskGraph.whenReady`가 여기에 해당합니다. 태스크 실행에 반응하는 로직은 `OperationCompletionListener`로 등록한 Build Service로 옮겨야 합니다.

### 2.4 실행 시간에 `Project`를 참조하면 안 되는 이유

Configuration Cache는 태스크 필드와 태스크 액션(`@TaskAction`, `doFirst {}`, `doLast {}`)을 직렬화해 캐시에 넣습니다. 직렬화할 수 없는 타입이 있으면 "Configuration Cache 문제"로 빌드가 실패합니다. 자주 걸리는 타입은 세 무리입니다.

- **실시간 JVM 상태**: `ClassLoader`, `Thread`, `OutputStream`, `Socket`, 그리고 `java.util.concurrent`·`java.util.concurrent.locks`의 동시성 기본요소(`Lock`, `Semaphore`, `CountDownLatch`, `CyclicBarrier` 등). `synchronized` 블록도 마찬가지로 태스크 간 동기화에 쓸 수 없습니다(이 경우는 Gradle이 자동 감지하지 못합니다). 태스크 간 상태 공유는 공유 Build Service로 합니다.
- **Gradle 모델 타입**: `Gradle`, `Settings`, `Project`, `SourceSet`, `Configuration` 등. 실행 시간에 `project.version`을 읽는 대신 값을 `Property<String>` 입력으로 선언합니다.
- **의존성 관리 타입**: `Configuration` 대신 `FileCollection`, `SourceDirectorySet` 대신 `FileTree`를 씁니다. 해석 결과(`ResolvedArtifact` 등)를 직접 참조하지 말고 `ResolutionResult.getRootComponent()`가 주는 `Provider`나 `ArtifactCollection.getResolvedArtifacts()`를 씁니다.

대표적인 나쁜 패턴과 고친 패턴입니다.

```kotlin
// 나쁨: doLast가 실행 시간에 Project 모델을 참조한다
tasks.register("writeVersionStamp") {
    val output = layout.buildDirectory.file("version.txt")
    outputs.file(output)
    doLast {
        output.get().asFile.writeText(project.version.toString())
    }
}

// 좋음 1: providers.provider {}로 값을 지연 캡처한다
tasks.register("writeVersionStamp") {
    val versionProvider = providers.provider { project.version.toString() }
    val output = layout.buildDirectory.file("version.txt")
    outputs.file(output)
    doLast {
        output.get().asFile.writeText(versionProvider.get())
    }
}

// 좋음 2: 입력을 타입으로 선언한 태스크 클래스 — up-to-date 체크도 자동으로 얻는다
abstract class WriteVersionStampTask : DefaultTask() {
    @get:Input
    abstract val version: Property<String>

    @get:OutputFile
    abstract val output: RegularFileProperty

    @TaskAction
    fun run() {
        output.get().asFile.writeText(version.get())
    }
}
```

실행 시간에 `project.copy {}`를 쓰는 태스크는 서비스를 주입받아 바꿉니다. `FileSystemOperations`, `ExecOperations`, `ArchiveOperations`, `ObjectFactory`, `ProjectLayout`, `ProviderFactory`가 대표적입니다. 자주 쓰는 치환은 `project.logger` → `task.logger`, `project.file(path)` → `layout.projectDirectory.file(path)`(값을 지역 변수로 캡처), `project.exec {}` → `ExecOperations.exec {}`, `project.files()` → `ObjectFactory.fileCollection()`입니다.

한 가지 주의할 점은 9.9.4 기준으로 **커스텀 컬렉션·맵 서브타입**(예: `class MyList : ArrayList<String>()`)을 태스크 필드에서 참조하는 것이 deprecated이고 Gradle 10에서 오류가 된다는 것입니다. 표준 컬렉션 타입으로 바꾸고 추가 데이터는 별도 필드로 분리합니다. `Console`·`Project` 같은 모델 타입 대신 서비스 주입을 쓰는 이유도 같습니다.

### 2.5 Kotlin DSL 스크립트 변수 캡처 함정

Kotlin DSL에서는 스크립트 최상위 `val`·`var`가 빌드 스크립트 클래스의 프로퍼티로 컴파일됩니다. 그래서 `doLast {}` 안에서 최상위 변수를 참조하면 람다가 직렬화 불가능한 **빌드 스크립트 객체**를 통째로 캡처합니다. Groovy DSL과 달리 Kotlin DSL에서 유독 자주 걸리는 함정입니다.

```kotlin
val outputFile = layout.buildDirectory.file("output.txt")

tasks.register("produce") {
    outputs.file(outputFile)
    doLast {
        outputFile.get().asFile.writeText("Hello")   // 빌드 스크립트 객체 캡처
    }
}

// 고침: 태스크 구성 블록 안에서 지역 변수로 섀도잉한다
tasks.register("produce") {
    val reportFile = layout.buildDirectory.file("report.txt")
    outputs.file(reportFile)
    doLast {
        reportFile.get().asFile.writeText("Hello")
    }
}
```

같은 맥락에서 Groovy DSL에서 `version` 같은 프로젝트 프로퍼티를 `doLast`에서 그냥 참조하면 프로젝트 스코프 전체를 캡처합니다. 태스크 구성 블록 안에서 `val projectVersion = version`처럼 먼저 지역 변수에 담아야 합니다. 타입 확대(type widening)로 인해 인터페이스 타입 변수가 직렬화 불가 객체를 참조하는 경우도 같은 원인입니다.

### 2.6 Build Service, ValueSource, 비밀 값

Configuration Cache 친화적인 코드의 원칙은 "구성 시점에 외부 세계를 읽지 말고, 값과 서비스를 선언적으로 연결한다"입니다.

- 환경 변수·시스템 속성·Gradle 속성은 `providers.environmentVariable()`, `providers.systemProperty()`, `providers.gradleProperty()`로 읽습니다. `Project.findProperty()` 같은 동적 조회는 Isolated Projects에서도 위반으로 잡힙니다.
- 외부 파일·명령·네트워크처럼 Gradle이 추적하지 못하는 입력은 `ValueSource`로 감싸 핑거프린트에 포함시킵니다.
- 자격 증명은 `providers.credentials(…)`나 환경 변수 프로바이더로 **실행 시점에** 해석합니다. 구성 시점에 해석해 태스크 입력에 넣으면 캐시 파일에 값이 직렬화됩니다. 문서는 디스크의 Configuration Cache를 암호화하지만 "민감한 값만 선택적으로 제외하는 기능은 아직 없음"이라며, 캐시 디렉터리를 공유 네트워크 마운트에 두거나 버전 관리에 커밋하지 말라고 안내합니다. `GRADLE_ENCRYPTION_KEY` 환경 변수로 암호화 키를 공급할 수 있습니다.
- 태스크 그래프 완료 후처리는 `taskGraph.afterTask`·`buildFinished` 대신 Build Service(`OperationCompletionListener`)나 Dataflow Action으로 옮깁니다.

## 3. Isolated Projects — 구성 단계를 병렬로

### 3.1 9.7에서 incubating으로

Isolated Projects는 "설정이 끝난 프로젝트들이 서로의 가변 상태를 건드리지 못하게" 막고, 그 덕에 프로젝트 구성을 병렬로 돌리는 성능 기능입니다. 9.7.0에서 experimental에서 incubating으로 올라갔고, 그때 정해진 규칙은 다음과 같습니다.

- 켜는 방법: `org.gradle.isolated-projects=true`(`gradle.properties`) 또는 `--isolated-projects`. IDE sync에 쓰려면 `gradle.properties`에 있어야 합니다.
- 기존 `org.gradle.unsafe.isolated-projects*` 이름은 계속 별칭으로 동작하지만 deprecated입니다. 둘 중 하나라도 명시적 `false`면 기능이 꺼집니다.
- 기본 동작은 **첫 위반에서 즉시 실패**입니다. 한 번에 최대한 많은 위반을 모으려면 `org.gradle.isolated-projects.diagnostics=true`(진단 모드)를 함께 켭니다.
- 위반을 고치기 전에 성능 이득을 먼저 재 보고 싶으면 `org.gradle.isolated-projects.dangerously-ignore-problems=true`를 씁니다. 이름 그대로 **위험한** 모드라 출력이 틀릴 수 있고, 빌드 산출물을 만드는 데 쓰면 안 됩니다. 시작·종료 시 배너로 이 모드가 켜졌음을 알려 줍니다.
- Configuration Cache 호환이 전제 조건입니다. Isolated Projects를 켜면 Configuration Cache도 켜진 것으로 취급됩니다.

### 3.2 초기화는 순차, 프로젝트 구성은 병렬

| 단계 | Isolated Projects의 효과 |
|---|---|
| 초기화(init 스크립트, settings 평가) | 그대로 순차. 상대적으로 이미 빠른 단계 |
| 구성(프로젝트별 스크립트 컴파일·평가) | **병렬**. 형제 프로젝트가 동시에 구성되고 스크립트도 병렬 컴파일. 병렬도는 `org.gradle.workers.max`(기본 CPU 코어 수)가 제한 |
| 태스크 그래프 탐색 | 순차. `./gradlew check`처럼 모든 프로젝트에 걸친 태스크는 이 단계가 병목이 될 수 있음 |
| 그래프 저장·로드 | 저장(Configuration Cache)이 병렬이 됨. 로드는 원래 병렬 |
| 실행 | 영향 없음 |

"코어가 N개면 N배 빨라진다"는 기대는 버려야 합니다. 문서가 직접 예를 듭니다. 구성 단계가 전체 빌드 시간의 40%라면 Isolated Projects로 줄일 수 있는 상한도 40%입니다. 대규모 빌드에서는 몇 퍼센트만 줄어도 분 단위라 의미가 있지만, 측정 도구(`--profile`이나 Build Scan)로 구성 단계 비율을 먼저 확인해야 합니다.

현재 구현의 한계도 표로 정리할 수 있습니다.

- 모든 프로젝트가 항상 구성되고 Configuration on Demand는 무시됩니다.
- 하위 프로젝트는 상위 프로젝트 구성이 끝나야 시작할 수 있어 병렬성이 제한됩니다.
- 병렬로 더 많은 일을 하므로 구성 단계 메모리가 더 필요할 수 있습니다.
- **included build의 변경은 관련 없는 캐시 결과까지 모두 무효화**합니다.
- Tooling model 캐싱은 로컬만 지원하고 사용자 홈 간·원격 공유는 없습니다.
- Isolated Projects 위반은 Configuration Cache 문제로 보고됩니다.
- IDE 병렬 모델 빌드는 IntelliJ IDEA 2026.1.1+, Android Studio Electric Eel(2022.1.1)+에서 자동. 9.9.0부터 Eclipse Buildship에서도 Isolated Projects 빌드를 sync할 수 있습니다.

### 3.3 허용되는 것과 금지되는 것

Isolated Projects 제약은 네 범주입니다. 위반은 **런타임**에 탐지되고, 하나라도 있으면 빌드가 실패합니다.

| 제약 | 방향 | 대표 예 | 금지되는 가변 상태 |
|---|---|---|---|
| Cross-project access | 프로젝트 → 다른 프로젝트 | `rootProject.version`, `project(":other").tasks` | `description`, `group`, `version`, `status`, `buildDir`, `tasks`, `dependencies`, `configurations`, `artifacts`, `repositories`, `components`, `plugins`, `extensions`, `ext`, `layout`, `providers`, `objects`, `dependencyFactory` |
| Project-to-build access | 프로젝트 → 빌드 | 프로젝트 스크립트에서 `gradle.extensions` 접근, `apply(plugin = ...)` | `addListener`, `beforeProject`·`afterProject`·`lifecycle`, `apply`·`plugins`·`pluginManager`, `extensions`, `sharedServices.registrations`의 `findByName` 외 메서드 |
| Cross-build access | 빌드 → 다른 빌드 | `gradle.parent` | 명시적으로 아직 완전히 강제되지 않음 |
| Build-to-project access | 빌드 → 프로젝트 | 콜백이 빌드 스코프의 가변 상태를 캡처 | 명시적으로 아직 완전히 강제되지 않음 |

반대로 **허용되는 것**도 정확히 알아 두면 불필요한 리팩터링을 줄입니다.

- 다른 프로젝트의 **불변** 정보: `name`, `displayName`, `path`, `buildTreePath`, `depth`, `projectDir`, `buildFile`, `rootDir`. 단 `group`·`version`은 가변이라 금지, `buildDir`·`layout`도 가변이라 금지입니다.
- 프로젝트 계층 탐색 자체: `rootProject`, `parent`, `project(...)`, `childProjects`, `subprojects()`, `allprojects()` 오버로드, `isolated: IsolatedProject`.
- 빌드의 불변 정보: `gradleVersion`, `gradleUserHomeDir`, `gradleHomeDir`, `buildPath`, `includedBuilds`, `includedBuild(name)`, `providers`, `startParameter`.
- Build Service는 `gradle.sharedServices.registerIfAbsent(...) { parameters { ... } }`로 등록하는 것은 안전합니다. 단 등록 후 파라미터를 밖에서 변경하면 공유 가변 상태가 되므로 피해야 합니다.

9.6.0에서 상위 프로젝트의 프로퍼티·메서드 암묵 조회가 deprecated가 됐고, Isolated Projects에서는 아예 일어나지 않습니다. `Project.findProperty()`는 관대하게 조회하므로 오류 없이 **다른 값**을 돌려줄 수 있어 더 위험합니다. `enableFeaturePreview("NO_IMPLICIT_LOOKUP_IN_PARENT_PROJECTS")`를 켜 두면 두 모드의 동작을 미리 맞출 수 있습니다.

### 3.4 마이그레이션 절차

문서가 권하는 순서는 "진단 모드로 모으기 → 위반을 패턴별로 리팩터링 → IDE sync → 나머지 워크플로"입니다. 권장 순서는 **convention plugin → 상태 격리 라이프사이클 콜백 → `IsolatedProject` → (최후 수단) 가드**입니다.

```mermaid
flowchart TD
  A["Configuration Cache 호환 먼저 확인"] --> B["help 태스크를 diagnostics 모드로 실행<br/>위반 목록 수집"]
  B --> C{"위반 패턴"}
  C -->|"allprojects · subprojects<br/>다른 프로젝트를 구성"| D["convention plugin으로 전환<br/>각 프로젝트가 스스로 적용"]
  C -->|"rootProject 값을 읽음"| E["gradle.lifecycle.beforeProject<br/>또는 isolated.rootProject"]
  C -->|"다른 프로젝트 상태 조회"| F["IsolatedProject API 사용<br/>isolatedProject()"]
  D --> G["diagnostics 끄고<br/>org.gradle.isolated-projects=true"]
  E --> G
  F --> G
  G --> H["병렬 구성 활성화<br/>프로파일로 이득 측정"]
```

진단 모드는 프로젝트 구성을 순차로 돌리고 Configuration Cache 저장도 순차로 하며, 프로젝트별 모델 재사용을 끄고 Configuration on Demand를 무시해 **최대한 많은 위반을 한 번에** 보여 줍니다. 대신 느리므로 버전 관리에 커밋하지 말고 마이그레이션 중에만 씁니다. 진단 모드에서 깨끗했다고 전체 호환이 보장되지는 않습니다. 지연 구성(lazy configuration) 뒤에 숨은 위반은 다른 태스크를 실행할 때 드러납니다.

### 3.5 Convention plugin > lifecycle callback > IsolatedProject

가장 흔한 위반은 `allprojects {}`·`subprojects {}`로 다른 프로젝트를 구성하는 것입니다. 정답은 각 프로젝트가 자기 자신에게 convention plugin을 적용하는 것입니다. 그러면 제약을 위반하지 않으면서 같은 일을 합니다.

```kotlin
// settings.gradle.kts — 빌드 전체에 한 번
pluginManagement {
    includeBuild("build-logic")
}
```

그래도 "한곳에서 모든 프로젝트에 공통 설정"이 필요할 때가 있습니다. 이때는 `gradle.lifecycle.beforeProject`·`afterProject`를 **settings 스크립트나 settings convention plugin에서** 등록합니다. 각 프로젝트에 사설 격리 컨텍스트에서 실행됩니다.

```kotlin
// settings.gradle.kts
include("sub1")
include("sub2")

gradle.lifecycle.beforeProject {
    apply(plugin = "base")
    repositories {
        mavenCentral()
    }
    group = "org.example.app"
    version = providers.fileContents(
        isolated.rootProject.projectDirectory.file("version.txt")
    ).asText.get()
}
```

여기서 `isolated.rootProject`가 `IsolatedProject`이고, 다른 프로젝트의 안전한 정보만 노출합니다. 다른 프로젝트의 값을 읽어야 할 때는 `isolatedProject()`로 받은 `IsolatedProject`를 쓰는 것이 `Project`를 직접 만지는 것보다 안전합니다.

주의할 현재 한계가 하나 있습니다. `gradle.lifecycle.beforeProject` 콜백은 **이미 프로젝트 플러그인 클래스패스에 올라온 플러그인만 적용**할 수 있습니다. `pluginManagement.includeBuild("build-logic")`의 convention plugin이나 저장소의 서드파티 플러그인처럼 지연 해석되는 플러그인은 콜백에서 `apply(plugin = "...")`하면 `Plugin with id '...' not found`로 실패합니다. 해결책은 두 가지입니다.

1. **settings convention plugin에서 `beforeProject`를 등록**(권장): `build-logic`에 프로젝트용 convention plugin과 settings용 convention plugin을 둘 다 두고, settings 쪽에서 `gradle.lifecycle.beforeProject { it.apply(plugin = "my.convention") }`를 등록한 뒤 `settings.gradle.kts`의 `plugins {}`로 그 settings 플러그인을 적용합니다.
2. **settings의 `plugins {}`에서 `apply false`로 미리 해석**: `id("my.convention") apply false`를 선언해 클래스패스를 모든 프로젝트로 내보낸 뒤 `beforeProject`에서 적용합니다.

`buildSrc`에 둔 convention plugin은 eager하게 빌드돼 모든 프로젝트 클래스패스에 노출되므로 이 제한이 적용되지 않습니다. 하지만 이 제한을 피하려고 빌드 로직을 `buildSrc`로 옮기는 것은 권장되지 않습니다. Gradle의 모범 사례는 `buildSrc`보다 `build-logic` composite build를 선호합니다.

### 3.6 없애야 하는 패턴

| 지금 코드 | 문제 | 바꿀 곳 |
|---|---|---|
| 루트의 `subprojects { apply(plugin = "x") }` | 다른 프로젝트 구성 → 즉시 위반 | convention plugin `x-conventions`를 각 모듈 `plugins {}`에서 적용 |
| 모듈에서 `rootProject.version` 읽기 | 교차 프로젝트 가변 상태 | version catalog 또는 `gradle.lifecycle.beforeProject`에서 설정 |
| `project(":other").tasks.getByName(...)` | 다른 프로젝트 가변 상태 | 프로젝트 의존성(`implementation(project(":other"))`)이나 outgoing variant로 표현 |
| `allprojects { repositories { ... } }` | 교차 프로젝트 구성 + 저장소 분산 | `dependencyResolutionManagement { repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS }` |
| 모듈 스크립트에서 `gradle.extensions`·`apply(plugin)` | project-to-build 위반 | settings의 `gradle.lifecycle.beforeProject` 또는 settings plugin |
| 상위 프로젝트 extra 프로퍼티 암묵 조회 | 9.6 deprecated, Isolated Projects에서 다른 값 | 현재 프로젝트에 선언하거나 `providers.gradleProperty()` |

## 4. 멀티모듈 구조 설계 — Version Catalog, build-logic, Included Builds

### 4.1 Version Catalog — `gradle/libs.versions.toml`

`gradle/libs.versions.toml`은 자동으로 import되는 기본 카탈로그(`libs`)입니다. `[versions]`, `[libraries]`, `[bundles]`, `[plugins]` 네 섹션으로 쓰고, 별칭의 `-`·`_`는 타입 안전 accessor에서 점으로 바뀝니다(`ktor-client-core` → `libs.ktor.client.core`). Spring Boot 4.2.1(2026-12-17)·Gradle 9.9.4 기준 예시입니다.

```toml
[versions]
springBoot = "4.2.1"
springDependencyManagement = "1.1.7"
junit = "6.1.3"
archunit = "1.5.1"

[libraries]
spring-boot-starter-web = { module = "org.springframework.boot:spring-boot-starter-web" }
spring-boot-starter-test = { module = "org.springframework.boot:spring-boot-starter-test" }
junit-jupiter = { module = "org.junit.jupiter:junit-jupiter", version.ref = "junit" }
archunit-junit5 = { module = "com.tngtech.archunit:archunit-junit5", version.ref = "archunit" }

[bundles]
test-core = ["spring-boot-starter-test", "junit-jupiter", "archunit-junit5"]

[plugins]
spring-boot = { id = "org.springframework.boot", version.ref = "springBoot" }
spring-dependency-management = { id = "io.spring.dependency-management", version.ref = "springDependencyManagement" }
```

카탈로그의 성질 중 실무에서 오해하기 쉬운 것들입니다.

- **요청(requested) 버전일 뿐 강제가 아닙니다.** 카탈로그에 적은 버전은 충돌 해결·플랫폼·제약으로 다른 버전이 선택될 수 있습니다. 강제는 constraints·platform으로 합니다.
- **좌표만 담습니다.** classifier, artifact type(`@aar`·`@zip`), exclude, capability는 TOML에 못 적습니다. classifier가 필요하면 사용하는 쪽에서 `variantOf(libs.my.lib) { classifier("linux-x86_64") }`로 감쌉니다.
- 스프링 부트처럼 BOM으로 버전을 맞추는 경우 `[libraries]`에 버전을 비워 두고(플랫폼이 채움) 쓰는 편이 낫습니다. 플러그인 버전은 `[plugins]`에 두고 `alias(libs.plugins.spring.boot) apply false`처럼 씁니다.
- 9.9.1·8.14.7부터 카탈로그 값에 `*/`나 `\u`가 있으면 빌드가 실패합니다(1.2절).
- 버전 카탈로그는 빌드에 정의된 것이고, **included build(예: `build-logic`)의 빌드 시점에는 어떤 카탈로그가 적용될지 알 수 없으므로** 타입 안전 accessor `libs`가 자동으로 생기지 않습니다. 4.3절에서 다룹니다.

### 4.2 build-logic convention plugin

`build-logic`은 `settings.gradle.kts`의 `pluginManagement { includeBuild("build-logic") }`로 들이는 별도 Gradle 빌드입니다. 구조는 다음과 같습니다.

```text
.
├── build-logic/
│   ├── settings.gradle.kts
│   ├── build.gradle.kts
│   └── src/main/kotlin/
│       └── my.spring-boot-conventions.gradle.kts
├── gradle/libs.versions.toml
├── settings.gradle.kts
├── api/build.gradle.kts
└── worker/build.gradle.kts
```

루트 `settings.gradle.kts`에서 저장소를 중앙화하고 프로젝트별 저장소 선언을 막습니다.

```kotlin
pluginManagement {
    includeBuild("build-logic")
    repositories {
        gradlePluginPortal()
        mavenCentral()
    }
}

dependencyResolutionManagement {
    repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS
    repositories {
        mavenCentral()
    }
}

rootProject.name = "my-platform"
include("api", "worker")
```

`build-logic`은 자기 빌드이므로 자기 settings가 필요합니다. 루트 카탈로그를 그대로 쓰려면 파일을 가리킵니다.

```kotlin
// build-logic/settings.gradle.kts
rootProject.name = "build-logic"

dependencyResolutionManagement {
    repositories {
        gradlePluginPortal()
        mavenCentral()
    }
    versionCatalogs {
        create("libs") {
            from(files("../gradle/libs.versions.toml"))
        }
    }
}
```

```kotlin
// build-logic/build.gradle.kts
plugins {
    `kotlin-dsl`
}

dependencies {
    // 여기서는 libs 접근자가 동작한다 (build-logic 빌드 스크립트)
    implementation(libs.spring.boot.gradle.plugin)
}
```

convention plugin은 `src/main/kotlin/<plugin-id>.gradle.kts`에 두면 파일 이름이 곧 플러그인 ID가 됩니다(`my.spring-boot-conventions.gradle.kts` → `my.spring-boot-conventions`).

```kotlin
// build-logic/src/main/kotlin/my.spring-boot-conventions.gradle.kts
plugins {
    java
    id("org.springframework.boot")
}

java {
    toolchain {
        languageVersion = JavaLanguageVersion.of(25)
    }
}

tasks.named<Test>("test") {
    useJUnitPlatform()
    maxParallelForks = (Runtime.getRuntime().availableProcessors() / 2).coerceAtLeast(1)
}

tasks.named<JavaCompile>("compileJava") {
    options.release = 25
    options.compilerArgs.addAll(listOf("-Xlint:all", "-Werror"))
}
```

모듈은 이제 짧습니다.

```kotlin
// api/build.gradle.kts
plugins {
    id("my.spring-boot-conventions")
}

dependencies {
    implementation(libs.spring.boot.starter.web)
    testImplementation(libs.bundles.test.core)
}
```

### 4.3 build-logic 안에서 `libs`를 쓰는 문제 — #15383은 아직 열려 있다

위 예제에는 함정이 하나 있습니다. `build-logic/build.gradle.kts`에서는 `libs` 접근자가 동작하지만, **precompiled script plugin 안**(`my.spring-boot-conventions.gradle.kts`의 본문)에서는 `libs.spring.boot.starter.web`처럼 쓰면 `Unresolved reference: libs`가 납니다. 이유는 카탈로그가 플러그인을 **적용하는** 빌드에 정의되므로, 플러그인을 **빌드하는** `build-logic` 입장에서는 어떤 카탈로그가 있을지 알 수 없기 때문입니다.

이 요청(이슈 gradle/gradle#15383, "Make generated type-safe version catalogs accessors accessible from precompiled script plugins")은 2020-12-01에 열려 2026년 6월까지 댓글 171개가 달린 채 **여전히 open**입니다. 9.9.4에서도 기본 제공되지 않으며, 공식 해법과 우회 두 가지가 있습니다.

1. **공식 방식 — 문자열 API**: `versionCatalogs.named("libs").findLibrary("commons-text").orElseThrow()`처럼 `VersionCatalogsExtension`으로 찾습니다. 타입 안전성은 잃지만 정식 API입니다.
2. **널리 쓰이는 우회 — accessor를 플러그인 클래스패스에 실어 오기**: `build-logic/build.gradle.kts`에 다음 의존성을 추가하고, 플러그인에서 `val libs = the<LibrariesForLibs>()`로 받습니다.

```kotlin
// build-logic/build.gradle.kts
dependencies {
    implementation(files(libs.javaClass.superclass.protectionDomain.codeSource.location))
}
```

```kotlin
// build-logic/src/main/kotlin/my.spring-boot-conventions.gradle.kts
import org.gradle.accessors.dm.LibrariesForLibs

val libs = the<LibrariesForLibs>()

dependencies {
    implementation(libs.spring.boot.starter.web)
}
```

우회는 동작하지만 Gradle 내부 구현(`libs.javaClass.superclass`)에 기대는 코드라 마이너 업그레이드에서 깨질 수 있습니다. 개인적으로는 convention plugin에서 라이브러리 버전을 직접 다루지 않고, 모듈 스크립트에서 `libs.*`를 쓰게 두는 편이 유지보수에 낫다고 봅니다. convention plugin이 의존성 버전을 강제해야 하는 경우(플랫폼·BOM·제약)에만 공식 문자열 API나 우회를 쓰고, 이슈 #15383을 구독해 두는 것을 권합니다.

### 4.4 buildSrc vs build-logic vs includeBuild

| 구분 | `buildSrc` | `build-logic` (included build) | 일반 `includeBuild` |
|---|---|---|---|
| 인식 방식 | 루트에 있으면 Gradle이 자동 포함 | `pluginManagement { includeBuild(...) }`로 명시 | `includeBuild(...)`로 명시 |
| 빌드 시점 | 모든 빌드 스크립트 평가 전에 **eager** 컴파일 | 필요할 때 컴파일, 결과는 캐시 | 독립 빌드로 필요할 때 컴파일 |
| 클래스패스 노출 | 모든 프로젝트에 자동 노출 | `plugins {}`로 적용한 프로젝트에만 | 의존성으로 선언한 곳에만 |
| 변경 시 영향 | 구성 단계 무효화 + **모든 태스크 재실행** | 해당 플러그인을 쓰는 프로젝트 | 그 빌드 산출물에 의존하는 프로젝트 |
| 개수 제한 | 루트에 하나만 | 여러 개 가능 | 여러 개 가능 |
| 적합한 용도 | 아주 작은 공통 로직, 테스트 | 조직의 convention plugins | 큰 모노레포의 독립 서비스·라이브러리, 스택 공존 |

문서는 `buildSrc`보다 `build-logic` composite build를 모범 사례로 권합니다. "included build의 설정이 `settings.gradle.kts`에 드러나고 플러그인이 의존성처럼 버전 관리되며" 신뢰 경계가 더 분명하다는 이유입니다. 반면 `buildSrc`는 자동으로 컴파일·적용되므로 변경이 모든 프로젝트에 즉시 퍼지고, 보안상 검토 대상에서 빠지기 쉽습니다.

### 4.5 build-logic을 쓰지 말아야 할 때

convention plugin은 공짜가 아닙니다. 빌드 로직도 코드이고, Kotlin DSL 컴파일·테스트·문서화 비용이 듭니다. 다음에 해당하면 쓰지 않는 편이 낫습니다.

| 상황 | 판단 | 대안 |
|---|---|---|
| 모듈이 1~2개 | 오버헤드가 이득보다 큼 | 루트 `build.gradle.kts` 하나, 또는 모듈 스크립트 간단 복사 |
| 공유되는 내용이 의존성 버전뿐 | 카탈로그만으로 충분 | `gradle/libs.versions.toml` + `BOM`(platform) |
| 공유 라이브러리가 실제로 게시·배포돼야 함 | 빌드 로직이 아니라 제품 코드 | 별도 라이브러리 모듈/저장소로 publish |
| 한 번만 쓰는 특수 설정 | 재사용 이득 없음 | 해당 모듈 스크립트에 직접 |
| 팀이 Kotlin DSL 빌드 로직을 유지할 여력이 없음 | convention이 오히려 블랙박스가 됨 | 공개 플러그인(Plugin Portal)을 그대로 사용 |
| 프로젝트마다 요구가 크게 다름 | 조건문 범벅 convention plugin이 됨 | 플러그인을 기능 단위로 잘게 나누거나 `if` 대신 별도 플러그인 |

개인 기준은 "같은 설정이 3개 이상 모듈에서 반복되고, 바뀔 때 한 곳만 고치고 싶을 때"입니다. 그 전에는 카탈로그와 BOM으로 버틸 수 있습니다.

### 4.6 모노레포 includeBuild 점진 마이그레이션

저장소가 수십~수백 개 서비스로 커지고 Gradle·Spring Boot·Kotlin 버전이 갈리기 시작하면, 단일 멀티프로젝트 빌드는 한 번에 다 올리기 어려워집니다. 이때 composite build(`includeBuild`)로 **스택이 다른 빌드를 공존**시킬 수 있습니다. 각 included build는 자기 `settings.gradle.kts`, 자기 버전, 자기 CI를 가질 수 있고, 루트는 필요한 것만 합칩니다.

```kotlin
// 루트 settings.gradle.kts — 공용 빌드 로직과 일부 서비스만 포함
pluginManagement {
    includeBuild("platform/build-logic")
    repositories { gradlePluginPortal(); mavenCentral() }
}

includeBuild("services/orders")     // 자체 Gradle 9.9.4·Boot 4.2
includeBuild("services/billing")    // 아직 Gradle 8.14.9·Boot 3.5, 점진 이관 중
```

실무 유의점입니다.

- included build는 독립 빌드라 **검증 메타데이터가 공유되지 않습니다.** 루트의 `gradle/verification-metadata.xml`이 기준이고 included build의 파일은 무시됩니다(6.2절). 새 빌드를 포함하면 루트 메타데이터에 그 산출물 체크섬을 추가해야 합니다.
- Isolated Projects에서 **included build의 변경은 모든 캐시 결과를 무효화**합니다. 자주 바뀌는 빌드를 루트에 include하면 캐시 효율이 떨어집니다.
- included build의 플러그인은 버전 관리되는 의존성처럼 다뤄지므로, 점진 이관 중에는 이전 빌드와 새 빌드가 같은 convention plugin의 다른 버전을 쓸 수 있습니다.
- `buildSrc`에서 `build-logic`으로 옮기는 중이라면 두 곳에 같은 로직이 잠시 공존할 수 있습니다. 한 모듈씩 `plugins { id(...) }`로 바꿔 나가고, 마지막에 `buildSrc`를 지웁니다.

## 5. JVM·Daemon·CI 튜닝 — GitHub Actions 16GB 기준

### 5.1 JVM은 네 개 이상 뜬다

"Gradle 빌드"라고 하나의 JVM만 보면 OOM의 원인을 잘못 짚습니다. 실제로는 다음이 각각 따로 뜹니다.

| 프로세스 | 무엇을 하는가 | 메모리 설정 | 기본값(9.9.4 기준) |
|---|---|---|---|
| Gradle client VM | 명령줄 입출력, 데몬에 연결 | `GRADLE_OPTS` | 가벼움. 보통 건드리지 않음 |
| Gradle Daemon | 구성·실행 조율, 대부분의 빌드 로직 | `org.gradle.jvmargs`(gradle.properties) | `-Xmx512m -XX:MaxMetaspaceSize=384m`. 유휴 3시간(`org.gradle.daemon.idletimeout=10800000`) 후 종료 |
| Kotlin Daemon | Kotlin 컴파일 | `kotlin.daemon.jvmargs`, `kotlin { kotlinDaemonJvmArgs }` | Gradle 데몬의 `-Xmx`·`-XX:MaxMetaspaceSize`·`-XX:ReservedCodeCacheSize`를 상속(코드 캐시 미지정 시 320m). Gradle 데몬과 같은 JDK 사용. Kotlin 컴파일이 없으면 2시간 유휴 후 종료 |
| Forked Test Worker | `Test` 태스크의 테스트 JVM | `test { maxHeapSize; maxParallelForks; forkEvery }` | `maxHeapSize` null(기본 힙), `maxParallelForks` 1, `forkEvery` 0(제한 없음) |
| 빌드 워커·TestKit 등 | 워커 프로세스 | `org.gradle.workers.max`·`--max-workers` | 기본 CPU 프로세서 수 |

`maxParallelForks`는 `max-workers`를 넘을 수 없고, 모든 `Test` 태스크를 합쳐 시작하는 테스트 프로세스 수도 제한됩니다. `org.gradle.parallel`은 기본 `false`이고, 켜면 최대 `org.gradle.workers.max`개의 프로젝트를 병렬 실행합니다. `forkEvery`는 0이 아닌 낮은 값으로 두면 테스트 성능을 크게 해칠 수 있어 보통 건드리지 않습니다.

### 5.2 GitHub Actions 러너 사양 — public과 private가 다르다

문서에 적힌 러너 사양에서 가장 많이 놓치는 사실은 **같은 `ubuntu-latest` 라벨이 저장소 공개 여부에 따라 절반 크기**라는 점입니다.

| 러너 라벨 | public 저장소 | private 저장소 | SSD |
|---|---|---|---|
| `ubuntu-latest`, `ubuntu-24.04`, `ubuntu-26.04`, `ubuntu-22.04` | 4 vCPU, 16 GB | **2 vCPU, 8 GB** | 14 GB |
| `ubuntu-24.04-arm` 등 arm64 | 4 vCPU, 16 GB | 2 vCPU, 8 GB | 14 GB |
| `ubuntu-slim` | 1 vCPU, 5 GB | 1 vCPU, 5 GB | 14 GB |

public 저장소는 무료·무제한이고 16GB를 받지만, private으로 전환하거나 처음부터 private이면 8GB(2코어)입니다. 공개 프로젝트에서 통과하던 JVM 메모리 설정이 private 저장소에서 갑자기 OOM으로 죽는 주된 이유입니다. `-latest`는 GitHub이 관리하는 별칭이라 OS 마이너 버전이 바뀔 수 있으니, 재현성이 중요하면 `ubuntu-24.04`처럼 버전을 박습니다.

### 5.3 16GB 러너 메모리 예산 — 데몬 힙 4GB vs 3GB vs 2.5GB

16GB·4 vCPU(public 러너)를 기준으로, 빌드에 쓰는 메모리는 데몬 힙만이 아닙니다. 데몬의 메타스페이스·코드 캐시·다이렉트 버퍼·스레드 스택, Kotlin 데몬, 테스트 워커들, OS와 페이지 캐시가 모두 16GB 안에 들어가야 합니다. 아래 표는 "고정 정답"이 아니라 프로젝트 규모에 따라 고르는 **시작값의 트레이드오프**입니다. 실측은 `--profile`, `jcmd GC.heap_info`, `VM.native_memory summary`(NMT)로 하면 됩니다.

| Gradle 데몬 `-Xmx` | 장점 | 단점·위험 | 어울리는 빌드 |
|---|---|---|---|
| 4GB (`-XX:MaxMetaspaceSize=768m`) | 큰 태스크 그래프·많은 프로젝트에서 GC 빈도 낮음. humongous 할당 여유 | Kotlin 데몬(2GB)·테스트 워커(2×1GB)까지 합치면 10GB 안팎. 8GB private 러너에서는 못 씀 | 모듈 100개+, Kotlin/Android 혼합, 큰 heap dump |
| 3GB (`-XX:MaxMetaspaceSize=512m`) | 대부분의 서버 멀티모듈에서 균형. 테스트 워커·Kotlin 데몬에 여유 | 아주 큰 구성 그래프에서는 GC 시간이 늘 수 있음 | 일반 Spring Boot 멀티모듈 30~80모듈 |
| 2.5GB (`-XX:MaxMetaspaceSize=512m`) | 8GB private 러너·2 vCPU에도 넣기 좋음 | 큰 빌드에서 `GC overhead limit`·humongous로 인한 Full GC 위험. Kotlin 데몬도 함께 줄여야 함 | 8GB 러너, 모듈 10~30개 |
| 기본 512m | 아무것도 안 했을 때 | 중간 규모 이상에서 메타스페이스·힙 OOM이 잦음 | 아주 작은 프로젝트만 |

16GB 러너의 한 예산안(모듈 30~60개, Kotlin+Java, 테스트 2포크)은 이렇습니다. OS·페이지 캐시 3GB, Gradle 데몬 힙 3GB + 메타스페이스 512m + 코드 캐시 240m + 다이렉트 버퍼 512m ≈ 4.3GB, Kotlin 데몬 `-Xmx1536m` + 코드 캐시 320m ≈ 2GB, 테스트 워커 2×768m ≈ 1.5GB, 나머지 약 5GB는 페이지 캐시·스파이크 여유. 합이 16GB를 넘지 않게 유지해야 합니다.

```properties
# gradle.properties (CI와 로컬 공통, 16GB public 러너 기준 예시)
org.gradle.jvmargs=-Xms512m -Xmx3g -XX:MaxMetaspaceSize=512m -XX:+UseG1GC -Dfile.encoding=UTF-8
kotlin.daemon.jvmargs=-Xmx1536m -XX:ReservedCodeCacheSize=320m
org.gradle.parallel=true
org.gradle.caching=true
org.gradle.configuration-cache=true
org.gradle.workers.max=4
```

G1 얘기를 조금 더 하면, G1은 힙을 약 2048개 리전으로 나누고(리전 크기는 1~32MB), **객체나 배열이 리전 크기의 절반 이상**이면 humongous 객체로 보고 Old 영역에 바로 할당합니다. 힙이 2GB면 리전이 1MB라 512KB 넘는 `byte[]`·문자열 버퍼가 humongous가 되기 쉽습니다. humongous 할당이 이어지면 Old가 차서 Full GC가 잦아집니다. 데몬 힙을 무작정 줄이면 리전도 작아져 humongous가 더 생기는 역효과가 날 수 있습니다. 상세한 GC·메모리 진단은 [JVM 메모리와 GC 실무 튜닝](/posts/jvm-gc-memory-tuning-design/)에 정리해 두었습니다.

### 5.4 OOM 메시지로 원인 구분하기

CI 로그에 `OutOfMemoryError`가 하나 보였다고 데몬 힙만 늘리면 엉뚱한 곳을 고치게 됩니다. 오류 메시지와 종료 코드로 원인을 먼저 가릅니다.

| 증상 | 원인 영역 | 대응 |
|---|---|---|
| `java.lang.OutOfMemoryError: Java heap space` | 데몬(또는 테스트 워커) 힙 부족 | `-Xmx` 증설 또는 workers 축소. `jcmd GC.class_histogram`으로 큰 객체 확인 |
| `... Metaspace` / `... Compressed class space` | 클래스 메타데이터·플러그인 로딩 | `-XX:MaxMetaspaceSize` 상향(데몬·Kotlin 데몬 각각) |
| `... Direct buffer memory` | NIO·Netty·파일 매핑 등 오프힙 버퍼 | `-XX:MaxDirectMemorySize` 설정(기본값은 최대 힙과 같음). 스레드별 버퍼 누수 확인 |
| `... unable to create native thread` | 스레드 스택·프로세스 수 한도 | `--max-workers`·테스트 포크 수 축소, 컨테이너 `pids`/`ulimit -u` 확인 |
| 로그 없이 프로세스가 **exit 137** | cgroup OOM killer(SIGKILL = 128+9) | 컨테이너/러너 메모리 상한 대비 데몬+워커+테스트 합계를 줄임. JVM OOM 메시지가 안 남는 게 특징 |
| `GC overhead limit exceeded` | 힙이 거의 꽉 차 GC에 시간 대부분 소모 | 힙 증설 또는 빌드 분할. 힙을 줄이면 악화 |

### 5.5 CI 워크플로 예시

아래는 PR 빌드는 캐시를 **읽기만** 하고, `main` 머지 빌드만 캐시에 **쓰는** GitHub Actions 예시입니다. `gradle/actions/setup-gradle` v6은 Gradle 사용자 홈 캐싱과 wrapper 검증(기본 켜짐)을 함께 해 줍니다. 기본값도 `main` 외 브랜치는 `cache-read-only: true`이지만, 의도를 분명히 하려고 조건을 직접 적었습니다.

{% raw %}
```yaml
name: build

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  build:
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: "25"
      - uses: gradle/actions/setup-gradle@v6
        with:
          # PR·포크 빌드 상태는 복원만 하고 저장하지 않는다
          cache-read-only: ${{ github.ref != 'refs/heads/main' }}
          # wrapper JAR 체크섬 검증 (v4부터 기본값 true)
          validate-wrappers: true
      - name: Build
        env:
          # Configuration Cache 파일 암호화 키 (없어도 동작하지만 두는 편이 안전)
          GRADLE_ENCRYPTION_KEY: ${{ secrets.GRADLE_ENCRYPTION_KEY }}
        run: |
          ./gradlew build --configuration-cache --parallel --max-workers=4
      - name: Upload test reports
        if: failure()
        uses: actions/upload-artifact@v4
        with:
          name: test-reports
          path: "**/build/reports/tests/**"
```
{% endraw %}

실패했을 때만 테스트 리포트를 올리면 artifact 용량과 디스크 사용을 줄일 수 있습니다. 러너 SSD는 14GB이고, job이 끝나면 VM이 버려집니다.

### 5.6 원격 Build Cache 보안

Gradle 9.9.0 User Manual에 새로 생긴 "Securing the Build Tool" 챕터는 원격 캐시를 이렇게 규정합니다. **원격 캐시는 태스크 입력을 키로 출력을 저장하는데, 쓰기 권한을 가진 공격자는 컴파일·패키징·테스트 태스크의 "출력"에 임의 바이트를 주입할 수 있습니다.** 즉 원격 캐시 쓰기 권한은 곧 코드 실행 권한입니다. Gradle의 Build Cache는 캐시 항목에 서명하거나 검증하지 않으며, 신뢰는 전적으로 **쓰기 측 ACL**에 달려 있습니다.

```mermaid
flowchart TD
  PR["PR · 포크 빌드<br/>신뢰하지 않는 코드"] -->|"읽기만"| CACHE[("원격 Build Cache")]
  MAIN["main 머지 · 릴리스 빌드<br/>신뢰된 작성자"] -->|"읽기 · 쓰기"| CACHE
  DEV["개발자 로컬 빌드"] -->|"읽기"| CACHE
  CACHE --> RULE["쓰기 권한 = 코드 실행 권한<br/>HTTPS · 인증 · 남용 네임스페이스 분리"]
```

가이드라인 네 가지입니다.

1. **쓰기 권한은 신뢰된 빌드만**: 보통 `main`·릴리스 CI만 push합니다. 개발자 빌드와 PR CI는 pull만 합니다. `isPush = System.getenv().containsKey("CI")` 같은 무분별한 조건은 PR CI까지 writer로 만듭니다.
2. **인증을 요구**: `HttpBuildCache`는 HTTP Basic 자격 증명을 지원합니다. 익명 읽기·쓰기는 열어 두지 않습니다.
3. **HTTPS로만 제공**: HTTP는 다운그레이드입니다.
4. **네임스페이스 분리**: 프로덕션 빌드와 신뢰하지 않는 브랜치 빌드가 같은 캐시 네임스페이스를 쓰지 않게 합니다. fork PR이 캐시에 쓰고 릴리스 빌드가 그것을 읽는 경로가 대표적인 캐시 포이즈닝입니다.

Develocity를 쓴다면 2026.4 문서의 **Trusted Artifact Isolation**이 이 경로를 닫아 줍니다. 캐시 키를 trusted/untrusted 두 항목으로 나눠 신뢰된 워크로드만 trusted에 쓰고, 릴리스 빌드는 trusted만 읽게 하는 기능입니다(기본은 꺼져 있고 OIDC 워크로드 아이덴티티 자격 증명에만 적용). Configuration Cache와 관련해서는 캐시 파일이 디스크에서 암호화되지만 민감 값의 선택적 제외는 아직 없으므로, 자격 증명은 구성 시점에 잡지 말고 `providers.credentials(…)`로 실행 시점에 해석합니다. 데몬은 JVM 인자·Java 버전·Gradle 버전으로 키가 잡히므로, 신뢰하지 않는 프로젝트를 빌드한 뒤에는 `./gradlew --stop`으로 데몬을 내리거나 CI에서는 `--no-daemon`을 쓰거나 job마다 별도 `GRADLE_USER_HOME`을 줍니다.

### 5.7 Toolchain, Foojay, Daemon JVM criteria

빌드가 도는 JDK를 고정하는 방법은 세 겹입니다.

- **프로젝트 툴체인**: `java { toolchain { languageVersion = JavaLanguageVersion.of(25) } }`. 컴파일·테스트 JDK를 고정합니다. Gradle은 기본으로 시스템 JDK를 자동 감지(`org.gradle.java.installations.auto-detect=true`)하고 없으면 자동 다운로드(`auto-download=true`)하는데, 다운로드 저장소가 없으면 경고가 납니다. 공식 **Foojay resolver convention** 플러그인 최신판은 **1.0.0**(2025-05, Java 17+·Gradle 7.6+)입니다.

```kotlin
// settings.gradle.kts
plugins {
    id("org.gradle.toolchains.foojay-resolver-convention") version "1.0.0"
}
```

- **Daemon JVM criteria**: `./gradlew updateDaemonJvm --jvm-version=25`가 `gradle/gradle-daemon-jvm.properties`를 만들고 버전 관리에 넣습니다. wrapper처럼 데몬 JVM을 고정하며, 있으면 `JAVA_HOME`·`org.gradle.java.home`보다 우선합니다. 이 과정은 툴체인 다운로드 저장소(Foojay 등)가 설정돼 있어야 합니다.
- **Wrapper**: 1.4절의 9.9.4 + `distributionSha256Sum`.

9.8.0부터 Java 27이 데몬·툴체인에서 모두 지원되므로, 최신 JDK로 빌드하면서 Gradle 자체는 Java 25 LTS에서 돌리는 조합도 가능합니다. 툴체인 언어 버전과 Gradle 실행 JVM을 분리해 두면 JDK 업그레이드가 Gradle 업그레이드와 엮이지 않습니다.

## 6. 의존성 잠금·검증과 재현 가능한 빌드

### 6.1 Dependency locking

동적 버전(`1.+`, `[1.0,2.0)`)은 어느 시점에 빌드하느냐에 따라 해석 결과가 바뀝니다. 의존성 잠금은 해석된 버전을 `gradle.lockfile`에 적어 두고 다음 빌드에서 같은 결과를 강제합니다.

```kotlin
// 루트 build.gradle.kts (또는 convention plugin)
dependencyLocking {
    lockAllConfigurations()
    // lockMode = LockMode.STRICT  // 선택
}
```

```bash
./gradlew dependencies --write-locks                 # 잠금 상태 생성·갱신
./gradlew dependencies --update-locks org.apache.commons:commons-lang3,org.slf4j:slf4j-api
```

- 잠금 파일은 각 프로젝트 루트의 `gradle.lockfile`(빌드스크립트용은 `buildscript-gradle.lockfile`)이고, 버전 관리에 커밋합니다. `lockAllConfigurations()`는 프로젝트 구성을 잠그지만 buildscript 클래스패스는 잠그지 않으므로, 플러그인 버전까지 잠그려면 `buildscript { configurations.classpath { resolutionStrategy.activateDependencyLocking() } }`를 추가합니다.
- 잠금은 해석 시 자동으로 `strictly` 제약을 주입합니다. 직접 선언한 버전이 잠금보다 **높으면** 충돌로 빌드가 실패합니다(잠금보다 낮거나 같은 require는 잠금 버전으로 해석). "잠금 파일이 오래돼서 빌드가 깨진다"면 이 동작을 의심합니다.
- `LockMode`: **기본 모드**는 잠금 불일치·누락·여분 모듈을 모두 오류로 합니다. **`STRICT`**는 여기에 더해 잠긴 구성에 잠금 상태 자체가 없으면 실패합니다. **`LENIENT`**는 동적 버전만 고정하고 의존성 추가·제거·전이 버전 이동은 오류로 보지 않습니다. 야간·snapshot 빌드를 실험할 때 씁니다.
- **`-SNAPSHOT` 같은 changing version에는 잠금이 무의미합니다.** 좌표는 같은데 내용이 바뀌므로 잠금 파일이 막지 못하고, Gradle은 잠금 상태를 저장할 때 경고를 냅니다. 특히 9.9.2 이전에는 transitive snapshot 의존성이 의존성 검증에서 빠지는 High 등급 버그가 있었습니다(1.2절).
- 잠금을 쓰지 않고도 재현성을 강제하려면 각 구성에 `resolutionStrategy.failOnNonReproducibleResolution()`(6.1+)을 겁니다. `failOnDynamicVersions()`와 `failOnChangingVersions()`를 합친 것과 같습니다. 잠금과 함께 쓰면 "새 동적 버전이 몰래 들어오는 것"을 조기에 잡습니다.
- 특정 그룹만 잠금에서 빼려면 `dependencyLocking { ignoredDependencies.add("com.example:*") }`(`*:*`는 불허). 잠금은 source dependency에는 적용되지 않습니다.

### 6.2 의존성 검증 — `gradle/verification-metadata.xml`

`gradle/verification-metadata.xml` 파일이 있으면 Gradle은 매 빌드마다 모든 다운로드 산출물(아티팩트·POM/Gradle 모듈 메타데이터·플러그인)의 체크섬과 선택적으로 PGP 서명을 검증합니다.

```bash
# 1차: 현재 저장소를 신뢰한다는 전제로 기준선 생성
./gradlew --write-verification-metadata sha256,pgp
```

| 항목 | 내용 |
|---|---|
| 체크섬 | `MD5`·`SHA1`·`SHA-256`·`SHA-512` 지원. 현대에는 **SHA-256·SHA-512만** 안전. SHA-1은 충돌이 알려져 있고 MD5는 쓰지 않음 |
| 서명 | ASCII-armored PGP(`.asc`)만 지원. 신뢰 키와 `pgp` 값은 **40자 전체 지문**을 요구(짧은 ID는 충돌이 쉽게 가능) |
| 범위 | **전역**. 루트·모든 서브프로젝트·`buildSrc`에 같은 파일이 적용됩니다. included build가 자기 `verification-metadata.xml`을 가져도 **무시**되고 바깥 빌드 파일이 기준입니다. 새 included build를 넣으면 바깥 메타데이터를 갱신해야 합니다 |
| 모드 | `strict`(기본), `lenient`, `off`. `--dependency-verification lenient` 또는 `-Dorg.gradle.dependency.verification=lenient`. 로컬은 lenient, CI는 strict 같은 운용이 가능 |
| 부트스트랩 주의 | `--write-verification-metadata`는 현재 저장소 내용을 그대로 신뢰해 기록합니다. 이미 오염된 의존성이 있으면 그 체크섬이 기록되므로 **생성 파일을 검토**해야 합니다 |
| sources/javadoc | IDE가 자동 다운로드하는 `-sources.jar`·`-javadoc.jar`는 `<trusted-artifacts>` 정규식으로 신뢰할 수 있습니다(변조 탐지는 못 하게 됨) |
| 실패 보고 | 기본은 요약 + HTML 리포트. CI에서는 `org.gradle.dependency.verification.console=verbose`로 콘솔에 자세히 출력 |
| 이번 패치의 성질 | 9.9.2에서 transitive snapshot 검증 누락이 고쳐졌고, 9.9.4의 플러그인 accessor 인젝션은 검증으로 막히지 않습니다(기록한 jar가 무해한지 보장하지 않음) |

정리하면 **잠금은 "버전"을, 검증은 "받은 파일의 무결성·출처"를, Wrapper 체크섬은 "Gradle 자체"를 지킵니다.** 셋은 대체가 아니라 서로 보완 관계입니다.

### 6.3 증상별 트러블슈팅

| 증상 | 원인 | 해결 |
|---|---|---|
| `Configuration cache problems found ... cannot serialize object of type 'org.gradle.api.Project'` | 태스크 필드·액션이 `Project`를 참조 | 값을 typed `Property`/`RegularFileProperty`로 캡처, 서비스 주입(`FileSystemOperations` 등). 최후 수단으로 `notCompatibleWithConfigurationCache()` |
| `Index 4 out of bounds for length 3` 같은 원인 불명 오류 | 캐시 직렬화가 깨졌는데 최소 무결성 검사만 수행 | `-Dorg.gradle.configuration-cache.integrity-check=true`로 문제 태스크·필드를 지목 |
| `Project ':app' cannot access 'Project.version' functionality on another project ':'` | Isolated Projects 교차 프로젝트 가변 상태 | 루트 값을 읽지 말고 version catalog·convention plugin·`gradle.lifecycle.beforeProject`로 |
| beforeProject 콜백에서 `Plugin with id 'my.conventions' not found` | 지연 해석 플러그인은 콜백에서 못 적용 | settings convention plugin에서 `beforeProject` 등록, 또는 settings `plugins {}`에 `apply false`로 미리 해석 |
| `Unresolved reference: libs`(precompiled script plugin) | version catalog 접근자가 included build 플러그인에 자동 생성되지 않음(#15383, 아직 open) | `VersionCatalogsExtension` 공식 API 또는 `files(libs.javaClass.superclass.protectionDomain.codeSource.location)` 우회 |
| `No matching toolchains found for requested specification: {languageVersion=25}` | JDK 없음 + 다운로드 저장소 미설정 | Foojay resolver 1.0.0 적용 또는 `org.gradle.java.installations.paths` |
| `OutOfMemoryError: Metaspace` / `Compressed class space` | 데몬 또는 Kotlin 데몬 메타스페이스 부족 | 각각 `-XX:MaxMetaspaceSize`·`-XX:CompressedClassSpaceSize` 상향 |
| `OutOfMemoryError: Direct buffer memory` | 오프힙 다이렉트 버퍼 초과 | `-XX:MaxDirectMemorySize` 설정, 버퍼 누수 확인 |
| `java.lang.OutOfMemoryError: unable to create native thread` | 스레드·프로세스 한도 | `--max-workers`·`maxParallelForks` 축소, `ulimit -u`·컨테이너 pids 확인 |
| 로그 없이 `exit 137` | cgroup OOM killer | 컨테이너·러너 상한 대비 총메모리 축소. JVM OOM 메시지가 없는 게 단서 |
| `... which is not part of the dependency lock state` / 잠금 불일치 | 의도한 변경 후 `--write-locks` 안 함, 또는 직접 버전이 잠금보다 높음 | 의도 확인 후 `--write-locks` 또는 `--update-locks` |
| `Dependency verification failed for ...` 체크섬 불일치 | 새 버전·다른 출처, 또는 snapshot 재게시 | 버전·출처 검토 후 메타데이터 갱신. snapshot은 서명 검증 또는 trusted artifact |
| `ConcurrentModificationException`(구성 중) | `configuration-cache.parallel=true` 비호환 빌드 | 병렬 저장 끄기. 호환 빌드(예: 디커플드 멀티프로젝트)에서만 켬 |

### 6.4 실무 도입 체크리스트 12항목

1. Wrapper를 **9.9.4**로 올리고 `distributionSha256Sum`을 넣는다. CI에서 wrapper 검증을 켠다.
2. `org.gradle.configuration-cache=true`를 켜고 `problems=fail`을 유지한다. 문제 태스크는 `notCompatibleWithConfigurationCache()`로 표시하고 경고 모드에 기대지 않는다.
3. `org.gradle.caching=true`와 원격 캐시를 켠다. **push는 main·릴리스 CI만**, PR·로컬은 read-only. 신뢰 경계마다 네임스페이스를 분리한다.
4. `org.gradle.parallel=true`, `org.gradle.workers.max`를 러너 코어 수에 맞춘다.
5. Isolated Projects를 진단 모드로 돌려 위반을 0으로 만든 뒤 `org.gradle.isolated-projects=true`를 켠다.
6. `libs.versions.toml` 하나로 버전·라이브러리·번들·플러그인을 관리한다. 강제가 필요한 버전은 constraints·platform으로.
7. `build-logic` convention plugin으로 공통 로직을 모으고 `subprojects {}`·`allprojects {}`를 없앤다. `repositoriesMode = RepositoriesMode.FAIL_ON_PROJECT_REPOS`.
8. `build-logic` 안의 `libs` 접근은 공식 `VersionCatalogsExtension`이나 합의된 우회를 쓰고, 이슈 #15383을 추적한다.
9. 프로젝트 툴체인 + Foojay resolver **1.0.0** + `updateDaemonJvm`으로 빌드·데몬 JDK를 고정한다.
10. 데몬·Kotlin 데몬·테스트 워커 메모리를 러너 사양(public 16GB vs private 8GB)에 맞춰 합계로 관리한다. CI는 `--no-daemon` 또는 job별 `GRADLE_USER_HOME`.
11. `dependencyLocking { lockAllConfigurations() }` + `failOnNonReproducibleResolution()` + `gradle/verification-metadata.xml`(sha256,pgp)을 커밋하고 갱신 절차를 정한다.
12. 구성 시점에 비밀·환경을 읽지 않는다(`providers.credentials`·`environmentVariable`). `.gradle/configuration-cache`는 커밋하지 않는다.

## 요약

Gradle 9.9.4에서 빌드 시간을 줄이는 순서는 놀랄 만큼 단순합니다. **Configuration Cache**로 구성 단계를 건너뛰고, **Isolated Projects**로 구성 단계를 병렬화하고, **Build Cache**로 태스크 출력을 재사용합니다. 그 위에서 `build-logic` convention plugin과 Version Catalog가 멀티모듈의 구조를 잡고, JVM·데몬 메모리 예산과 원격 캐시 권한이 CI의 안정성을 지탱합니다. 마지막으로 의존성 잠금·검증과 함께 패치된 9.9.4로 올리는 일이 2026년 하반기 보안 권고 13건을 한 번에 닫는 길입니다.

바꾸는 순서는 사람이 겪는 불편이 큰 것부터가 아니라, 호환성의 바닥부터 쌓는 것이 안전합니다. Configuration Cache 호환 → Isolated Projects 진단·해소 → 구조(카탈로그·build-logic) 정리 → JVM·CI 튜닝 → 잠금·검증. 이 다섯 단계를 거치면 `./gradlew build`가 "무엇을 다시 계산할지 고민하는 시간"이 아니라 "바뀐 것만 계산하는 시간"으로 줄어듭니다.
