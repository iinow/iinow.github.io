---
layout: post
title: "분산 스케줄러 실무 설계 — @Scheduled 함정부터 ShedLock, Quartz, K8s CronJob까지"
summary: "파드 3개에서 새벽 정산이 세 번 돌았습니다. 단일 스레드·fixedRate 버스트·가상 스레드 함정부터 ShedLock 7, Quartz 클러스터, K8s CronJob, 멱등성 설계까지 정리합니다."
image: /img/og/distributed-scheduler-design.png
image_alt: "분산 스케줄러 실무 설계 — @Scheduled 함정부터 ShedLock, Quartz, K8s CronJob까지"
category: 개발
lang: ko
ref: distributed-scheduler-design
---

<dl class="facts">
  <div><dt>스케줄 기본 스레드</dt><dd>1</dd></div>
  <div><dt>락 최대 유지</dt><dd>10m</dd></div>
  <div><dt>misfire 기준</dt><dd>60초</dd></div>
  <div><dt>동시 실행 정책</dt><dd class="long">Forbid</dd></div>
</dl>

## “파드 3개에서 정산 배치가 세 번 돌았습니다”

월요일 새벽 3시, 정산 메일이 한 통만 가야 하는데 세 통이 갔습니다. 파드가 3개로 늘어난 뒤였고, 코드에는 아무 변경이 없었습니다. 각 파드가 `@Scheduled(cron = "0 0 3 * * *")`를 그대로 들고 있었으니까요.

`@Scheduled`는 애플리케이션 인스턴스 안에서만 스케줄을 지킵니다. 인스턴스가 하나면 문제가 없지만, 쿠버네티스에서 2개 이상으로 늘리는 순간 같은 작업이 인스턴스 수만큼 실행됩니다. 반대로 파드는 멀쩡한데 배치가 한 번도 안 돌았다면, 기본 스케줄 스레드 하나에 느린 작업이 걸려 다른 작업이 굶었거나, 예외가 조용히 로그만 남기고 삼켜졌을 가능성이 있습니다.

이 글은 아래 순서로 정리합니다.

1. **`@Scheduled`의 실행 의미론과 함정** (1장)
2. **ShedLock 7로 중복 실행 막기** (2장)
3. **Quartz JDBC 클러스터링과 동적 스케줄** (3장)
4. **Kubernetes CronJob** (4장)
5. **선택 기준 비교 표와 아키텍처 패턴** (5장)
6. **실무 체크리스트** (6장)

## 1. `@Scheduled`의 실행 의미론과 함정

`@Scheduled`는 간단해 보이지만 기본값이 운영에서 그대로 사고가 됩니다. 분산 환경으로 넘어가기 전에, 인스턴스 하나에서도 드러나는 함정 네 가지를 먼저 정리합니다.

### 1.1 기본 스레드는 하나다

Spring Boot는 `@EnableScheduling`이 있으면 `ThreadPoolTaskScheduler`를 자동 구성합니다. `spring.task.scheduling.pool.size`의 기본값은 **1**입니다. 스케줄된 작업이 모두 **스레드 하나**를 나눠 씁니다.

```properties
spring.task.scheduling.pool.size=4
```

1번 작업이 10분 걸리면 그 10분 동안 2, 3번 작업은 차례를 못 얻고 기다립니다. cron 작업 여러 개를 한 클래스에 몰아 둔 프로젝트에서 “어떤 작업은 어제부터 안 돌아요” 하는 원인의 대부분입니다.

`fixedRate`와 `fixedDelay`의 차이도 여기서 드러납니다.

| 방식 | 기준 시각 | 실행이 밀리면 |
|---|---|---|
| `fixedRate` | 이전 실행 **시작** 시각 + 주기 | 밀린 tick을 건너뛰지 않고, 앞 실행이 끝나는 대로 **연속 버스트(back-to-back)**로 실행 |
| `fixedDelay` | 이전 실행 **종료** 시각 + 대기 | 다음 실행을 종료 후 대기만큼 뒤로 미룸. 누적되지 않음 |
| `cron` | 달력 시각(초·분·시…) | 그 시각이 지나면 다음 tick을 기다림 |

`fixedRate`의 버스트는 자주 겪는 함정입니다. 1분 주기로 `fixedRate = 60000`을 걸어 두고 작업이 5분 걸린다고 해 봅시다.

```java
@Scheduled(fixedRate = 60_000)  // 1분마다
void syncOrders() {
    // 실제로는 5분 걸리는 작업
}
```

첫 실행이 5분 뒤 끝나면, 그동안 밀린 4번의 tick이 **건너뛰어지지 않고 연달아** 실행됩니다. 다음 날 아침까지 밀린 버스트가 끝나지 않고 계속 도는 일이 생깁니다. 주기보다 오래 걸릴 수 있는 작업에는 `fixedDelay`(이전 종료 후 대기)나 `cron`을 쓰는 편이 안전합니다.

### 1.2 가상 스레드를 켜면 스케줄러가 바뀐다

`spring.threads.virtual.enabled=true`(Java 21+)를 켜면 Boot는 `@Scheduled`용 스케줄러로 `SimpleAsyncTaskScheduler`를 자동 구성합니다. 이때 `spring.task.scheduling.pool.size` 같은 **풀 관련 프로퍼티는 무시**됩니다.

Framework 문서는 이 스케줄러를 “**스케줄러 스레드 하나**를 쓰되, 스케줄된 작업 실행마다 **새 스레드를 띄우는**” 방식이라고 설명합니다. 그래서:

- `cron`·`fixedRate` 작업은 실행마다 새 가상 스레드를 띄웁니다. 느린 작업의 tick이 밀리면 **같은 작업의 실행이 서로 겹칠 수 있습니다**(이전 실행이 끝나기 전에 다음 실행이 시작).
- **`fixedDelay` 작업은 단일 스케줄러 스레드에서 실행**됩니다. 서로 다른 `fixedDelay` 작업 두 개가 있어도 **병렬로 돌지 않고 순서대로** 실행됩니다.

이 동작은 Spring Framework 이슈 [#31900](https://github.com/spring-projects/spring-framework/issues/31900)(6.1.2/Boot 3.2.1)으로 문서화됐고, 공식 문서도 가상 스레드 환경에서는 `fixedRate`·`cron`을 권장합니다. `fixedDelay`를 여러 개 둔 가상 스레드 서비스에서 “왜 작업이 한 줄로 서지?” 하는 의문이 들면 이 기본값을 떠올리면 됩니다. (가상 스레드 설정 자체는 [Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/) 글에서 다뤘습니다.)

```mermaid
flowchart TD
  A["@Scheduled 등록"] --> B{"실행 방식"}
  B -->|"cron · fixedRate"| C["스케줄러 스레드가 실행 위임<br/>가상 스레드면 실행마다 새 스레드"]
  B -->|"fixedDelay"| D["이전 실행 종료 후 delay만큼 대기<br/>같은 스케줄러 스레드에서 다음 실행"]
  C --> E["pool.size가 1이면 느린 작업 하나에<br/>나머지 작업이 기아 · fixedRate는 밀린 tick을 버스트로 실행"]
  D --> F["가상 스레드에서도 단일 스케줄러 스레드를 나눠 씀<br/>서로 다른 fixedDelay 작업도 직렬 실행 (#31900)"]
```

### 1.3 예외는 로깅 후 삼켜진다

`@Scheduled` 메서드에서 던진 예외는 Spring이 `TaskUtils.LOG_AND_SUPPRESS_ERROR_HANDLER`로 감싸 **로깅하고 삼킵니다**. `ScheduledExecutorService`에 직접 작업을 맡겼다면 첫 예외 뒤 그 작업의 스케줄이 중단되지만, `@Scheduled`는 **스케줄이 살아 있는 채 조용히 계속 실패**합니다.

3일 전부터 매시간 `NullPointerException`을 로그에 찍으면서 아무도 모르는 상황이 됩니다. 그래서 `@Scheduled`에는 **성공·실패·소요 시간 메트릭과 실패 알람**이 선택이 아니라 기본입니다. 실패를 밖으로 드러내야 한다면 작업 안에서 예외를 잡아 메트릭을 기록하고 다시 던지거나, 실행 결과를 별도 테이블·카운터에 남기세요.

### 1.4 cron 표기와 타임존

Spring의 cron은 **6필드**(초 분 시 일 월 요일)입니다. UNIX crontab의 5필드와 다르니 헷갈리지 말아야 합니다. 일·요일에는 `?`를 쓸 수 있고, 범위·목록·스텝(`0 0 9-18 * * MON-FRI`)을 지원합니다.

```java
@Scheduled(cron = "0 0 3 * * *", zone = "Asia/Seoul")  // 매일 03:00 KST
```

`zone`을 생략하면 **JVM(서버)의 기본 타임존**으로 해석됩니다. 컨테이너 이미지는 보통 UTC로 돌기 때문에, KST로 적어 둔 03:00이 실제로는 **낮 12시**에 도는 일이 생깁니다. 현장에서는 `zone = "Asia/Seoul"`을 명시하거나, 스케줄은 UTC로 두고 작업 안에서 비즈니스 타임존을 다루는 쪽을 권합니다. 설정 파일의 `spring.jackson.time-zone`은 Jackson 직렬화에만 쓰이지 스케줄러 타임존을 바꾸지 않습니다.

서머타임(DST)이 있는 지역의 타임존을 쓰면, 전환 시각에 스케줄이 **건너뛰거나 같은 시각이 두 번** 실행될 수 있습니다. 한국(`Asia/Seoul`)은 DST가 없지만 글로벌 서비스라면 UTC 기준으로 스케줄하고 비즈니스 날짜 경계에서 변환하는 편이 예측 가능합니다.

## 2. ShedLock — 분산 락으로 중복 실행 막기

인스턴스가 여러 개일 때 가장 적은 변경으로 중복 실행을 막는 방법은 **ShedLock**입니다. 2026-12 기준 최신은 **7.12.0**(2026-11-27, Maven Central)이고, Java 17 이상에서 Spring Boot 4.x/3.5 및 Framework 7.0/6.2와 함께 테스트돼 있습니다.

### 2.1 ShedLock은 분산 스케줄러가 아니다

README의 첫 문장이 핵심입니다.

> “if one task is already being executed on one node, execution on other nodes does not wait, it is simply skipped.”
> “ShedLock is not and will never be full-fledged scheduler, it's just a lock.”

다른 노드의 작업은 **대기하지 않고 건너뜁니다(skip)**. 따라서:

- 같은 작업이 동시에 두 번 실행되는 것은 막아 줍니다.
- 하지만 **스케줄 자체를 조율하지는 않습니다.** 작업이 실행 중일 때 온 실행은 그냥 사라지고, 보상 실행도 없습니다.
- **여러 번 실행돼도 안전한(멱등) 작업**에 맞습니다. 실행 중 크래시로 락이 풀린 뒤 다른 노드가 다시 실행해도 결과가 같아야 합니다.
- 락은 시간 기반이라 **노드 간 시계가 동기화**돼 있다고 가정합니다.

ShedLock은 실행을 조율하는 스케줄러가 아니라, 겹침을 막는 안전망입니다. 정확히 한 번 실행 보장, 재시도, 실행 이력이 필요하면 3장의 Quartz나 db-scheduler·JobRunr 같은 분산 스케줄러를 봐야 합니다.

```mermaid
sequenceDiagram
  participant P1 as 파드 1
  participant P2 as 파드 2
  participant DB as shedlock 테이블
  P1->>DB: UPDATE shedlock SET lock_until = ... WHERE name = ... AND lock_until <= now
  DB-->>P1: 1 row updated
  P2->>DB: 같은 UPDATE 시도
  DB-->>P2: 0 rows updated
  Note over P2: 락을 못 잡으면 대기하지 않고 건너뜀
  P1->>P1: 작업 실행 후 락 해제
```

### 2.2 의존성과 기본 설정

```xml
<dependency>
    <groupId>net.javacrumbs.shedlock</groupId>
    <artifactId>shedlock-spring</artifactId>
    <version>7.12.0</version>
</dependency>
<dependency>
    <groupId>net.javacrumbs.shedlock</groupId>
    <artifactId>shedlock-provider-jdbc-template</artifactId>
    <version>7.12.0</version>
</dependency>
```

```java
@Configuration
@EnableScheduling
@EnableSchedulerLock(defaultLockAtMostFor = "PT10M")
class SchedulingConfig {

    @Bean
    LockProvider lockProvider(DataSource dataSource) {
        return new JdbcTemplateLockProvider(
            JdbcTemplateLockProvider.Configuration.builder()
                .withJdbcTemplate(new JdbcTemplate(dataSource))
                .usingDbTime()   // DB 서버 시계(UTC)를 사용
                .build()
        );
    }
}
```

```java
@Component
class SettlementJob {

    @Scheduled(cron = "0 0 3 * * *", zone = "Asia/Seoul")
    @SchedulerLock(name = "settlementJob",
                   lockAtMostFor = "PT10M",
                   lockAtLeastFor = "PT30S")
    void settle() {
        LockAssert.assertLocked();   // 락 없이 실행되면 즉시 실패
        // ...
    }
}
```

`@EnableScheduling`만 있고 **`@EnableSchedulerLock`을 빠뜨리면** `@SchedulerLock`은 조용히 아무 일도 하지 않습니다. 설정이 빠지면 메서드가 그냥 실행됩니다. `LockAssert.assertLocked()`를 메서드 첫 줄에 두면 이 실수를 시작 시점에 잡을 수 있습니다(테스트에서는 `LockAssert.TestHelper.makeAllAssertsPass(true)`로 끌 수 있습니다).

### 2.3 PROXY_METHOD 모드와 final·public 함정

ShedLock 4.0.0부터 Spring 통합의 기본 모드는 **`PROXY_METHOD`** — 스케줄된 메서드를 AOP 프록시로 감싸 락을 잡습니다. 장점은 다른 프레임워크(예: OpenTelemetry)의 `TaskScheduler` 계측과 충돌하지 않고, **스케줄러를 거치지 않고 메서드를 직접 호출해도 락이 적용**된다는 점입니다.

대신 **`final` 메서드와 `public`이 아닌 메서드는 프록시되지 않아 락이 걸리지 않습니다.** 스케줄 메서드는 `public` 비-`final`로 두세요. Kotlin이라면 `open` 클래스나 Spring 컴파일러 플러그인의 open 처리(`@Component`가 붙은 클래스)가 필요합니다. `TaskScheduler` 프록시 모드(`PROXY_SCHEDULER`)로 바꿀 수 있지만 deprecated이고 계측 라이브러리와 잘 맞지 않습니다.

### 2.4 lockAtMostFor와 lockAtLeastFor

두 파라미터는 이름이 비슷하지만 역할이 정반대입니다.

| 파라미터 | 의미 | 잘못 정하면 |
|---|---|---|
| `lockAtMostFor` | 락을 **최대** 이만큼 유지. 노드가 죽었을 때 풀리는 안전장치 | 실행 시간보다 짧으면 작업이 끝나기 전에 락이 풀려 **두 노드가 동시에 실행** |
| `lockAtLeastFor` | 락을 **최소** 이만큼 유지 | 작업이 짧고 노드 간 시계 오차가 크면 **중복 실행** 가능 |

README의 표현 그대로 `lockAtMostFor`는 “**노드가 죽은 경우를 위한 안전망**”이므로 정상 최대 실행 시간보다 **훨씬 크게** 잡아야 합니다. 15분 주기 작업이라면 `lockAtMostFor = "14m"`, `lockAtLeastFor = "14m"`처럼 짝지어 “15분에 최대 한 번”을 보장하는 예시가 공식 문서에 있습니다.

실행이 `lockAtMostFor`보다 길어지면 락이 풀려 다른 노드가 같은 작업을 다시 시작할 수 있습니다. **락 시간을 늘리는 것으로 해결하지 말고**, 작업을 쪼개거나 오래 걸리는 처리는 별도 배치(예: [Spring Batch 6](/posts/spring-batch-large-scale-design/))로 옮기세요.

### 2.5 테이블, usingDbTime, 그리고 스키마

JDBC 락 프로바이더는 `shedlock` 테이블 한 개를 씁니다. `name`이 **기본 키**여야 합니다.

```sql
-- PostgreSQL
CREATE TABLE shedlock(
  name       VARCHAR(64)  NOT NULL,
  lock_until TIMESTAMP    NOT NULL,
  locked_at  TIMESTAMP    NOT NULL,
  locked_by  VARCHAR(255) NOT NULL,
  PRIMARY KEY (name)
);
```

- `usingDbTime()`은 DB 서버 시계를 UTC로 써서 **노드 간 클록 스큐를 피합니다**. README는 “강력히 권장”하며, DB 엔진별 SQL로 INSERT 충돌까지 막아 준다고 설명합니다. 이 옵션을 빼면 애플리케이션 서버 시계를 씁니다.
- 커스텀 스키마는 테이블 이름에 점 표기로 넘깁니다: `new JdbcTemplateLockProvider(dataSource, "my_schema.shedlock")`. `search_path`에 기댄 unqualified 이름은 배포 환경에 따라 엉뚱한 스키마를 보게 됩니다.
- **락 행을 손으로 DELETE하지 마세요.** ShedLock이 기존 락 행을 메모리에 캐시하므로, 행을 지우면 앱을 재시작할 때까지 다시 만들어지지 않습니다.
- JDBC 프로바이더는 기본적으로 락 연산을 새 트랜잭션에서 실행합니다. 표준이 아닌 트랜잭션 매니저를 쓴다면 `withTransactionManager(...)`로 명시합니다.
- 모니터링은 `shedlock-micrometer` 의존성과 `MicrometerLockingTaskExecutorListener` 빈으로 붙입니다. `shedlock.lock.attempts`·`acquired`·`not.acquired`·`execution.duration`·`execution.active`(태그 `lock.name`)가 나옵니다. “다른 노드가 잡고 있어서 건너뛴 횟수”를 `not.acquired`로 볼 수 있습니다.

## 3. Quartz JDBC 클러스터 — 동적 스케줄과 장애 복구

Quartz가 필요한 순간은 명확합니다. 스케줄을 **코드 배포 없이 DB에서 바꾸고**, 일시정지·재개·즉시 실행 같은 관리 기능이 필요하거나, 노드가 죽으면 실행 중이던 작업을 다른 노드가 이어서 해야 할 때입니다. 2026-12 기준 최신은 **2.5.2**(Maven Central), Spring Boot 4는 `spring-boot-starter-quartz`로 통합합니다.

### 3.1 클러스터 설정

```properties
spring.quartz.job-store-type=jdbc
spring.quartz.jdbc.initialize-schema=never   # 운영에서는 Flyway/Liquibase로 관리
spring.quartz.properties.org.quartz.scheduler.instanceId=AUTO
spring.quartz.properties.org.quartz.jobStore.class=org.quartz.impl.jdbcjobstore.JobStoreTX
spring.quartz.properties.org.quartz.jobStore.driverDelegateClass=org.quartz.impl.jdbcjobstore.PostgreSQLDelegate
spring.quartz.properties.org.quartz.jobStore.isClustered=true
spring.quartz.properties.org.quartz.jobStore.clusterCheckinInterval=15000
spring.quartz.properties.org.quartz.jobStore.misfireThreshold=60000
```

- `org.quartz.jobStore.isClustered=true`와 `org.quartz.scheduler.instanceId=AUTO`로 노드마다 고유한 인스턴스 ID를 자동 부여합니다. 클러스터의 모든 노드는 같은 `quartz.properties`를 써야 합니다(허용되는 차이는 스레드 풀 크기와 instanceId뿐).
- **비클러스터 인스턴스를 같은 테이블에 연결하면 안 됩니다.** 문서는 “심각한 데이터 손상”과 기이한 동작을 경고합니다.
- **노드 간 시계는 1초 이내로 동기화(NTP)** 돼 있어야 합니다. Quartz 문서의 명시 요구입니다.
- 운영 스키마는 `spring.quartz.jdbc.initialize-schema=never`로 두고 마이그레이션 도구로 관리합니다. Boot 기본은 내장 DB에서만 스키마를 초기화합니다.

### 3.2 락과 처리량 — 3~4대를 넘기면

Quartz 클러스터는 **QRTZ_LOCKS 테이블의 행 락**으로 트리거 실행을 조율합니다. 기본 SQL은 `SELECT * FROM QRTZ_LOCKS WHERE SCHED_NAME = ? AND LOCK_NAME = ? FOR UPDATE`이고, 트리거를 집어 올 때 `TRIGGER_ACCESS` 행에 락을 겁니다. 트리거 시각이 되면 **가장 먼저 락을 잡은 노드 하나만** 실행합니다.

이 구조 때문에 **클러스터 전체가 하나의 락에 직렬화**됩니다. 공식 문서는 “클러스터 전역 락을 쓰기 때문에 노드가 **3대를 넘어가면** DB 성능에 따라 처리량이 떨어진다”고 적고 있습니다. 짧은 작업이 수천 개라면 노드를 늘리는 대신 스케줄러를 여러 개로 **파티셔닝**하라고 권합니다.

주요 기본값은 이렇습니다.

| 설정 | 기본값 | 의미 |
|---|---|---|
| `misfireThreshold` | `60000` ms | 다음 실행 시각을 60초 넘겨야 misfire로 간주 |
| `maxMisfiresToHandleAtATime` | `20` | 한 패스에서 처리하는 misfire 상한. 많으면 다른 트리거 실행이 막힘 |
| `clusterCheckinInterval` | **`7500` ms** (소스) | 다른 노드에 체크인하는 주기. 죽은 노드 감지 속도에 영향 |

`clusterCheckinInterval`은 2.5.x 문서의 설정 표에 **15000ms**로 적혀 있지만, 2.5.2 `JobStoreSupport` 소스의 필드 기본값은 **7500ms**입니다. 설정 파일에 값을 직접 적어 의도가 드러나게 두는 편이 안전합니다.

### 3.3 장애 복구와 동시 실행

Quartz의 장점은 장애 복구입니다. `JobDetail`에 **`requestsRecovery`(“requests recovery”)** 를 켜 두면, 실행 중이던 노드가 죽었을 때 남은 노드가 그 작업을 이어서 다시 실행합니다. 복구가 필요 없는 작업은 다음 트리거 시각까지 해제만 됩니다.

같은 Job이 겹쳐 돌지 않게 하려면 Job 클래스에 **`@DisallowConcurrentExecution`** 을 붙입니다. 이게 없으면 트리거가 겹칠 때 Quartz가 같은 Job을 동시에 실행할 수 있습니다.

Spring Boot에서 Job 등록은 `JobDetail` 빈과 `Trigger` 빈(`JobBuilder`·`TriggerBuilder`·`CronScheduleBuilder`)으로 합니다. 기본 스키마 테이블 접두사는 `QRTZ_`이고, `spring.quartz.overwrite-existing-jobs`·`spring.quartz.wait-for-jobs-to-complete-on-shutdown` 같은 옵션도 있습니다. 종료 시 실행 중인 Job을 기다리는 예산은 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)로 이어집니다.

## 4. Kubernetes CronJob — 앱 밖에서 스케줄링

애플리케이션과 스케줄을 분리하는 방법도 있습니다. CronJob은 `batch/v1`(1.21부터 Stable)로, 정해진 시각에 **Job 객체를 만들고**, Job이 다시 **Pod를 만듭니다**.

```yaml
apiVersion: batch/v1
kind: CronJob
metadata:
  name: settlement-job
spec:
  schedule: "0 3 * * *"          # K8s 크론은 5필드 — 초가 없다
  timeZone: "Asia/Seoul"          # 1.27부터 Stable. 생략하면 컨트롤러 노드 로컬 타임존
  concurrencyPolicy: Forbid       # 이전 Job이 안 끝났으면 새 실행을 건너뜀
  startingDeadlineSeconds: 300
  successfulJobsHistoryLimit: 3
  failedJobsHistoryLimit: 1
  jobTemplate:
    spec:
      backoffLimit: 2
      activeDeadlineSeconds: 3600
      template:
        spec:
          restartPolicy: Never
          terminationGracePeriodSeconds: 60
          containers:
            - name: settlement
              image: registry.example.com/settlement:1.0.0
```

### 4.1 concurrencyPolicy

| 값 | 동작 |
|---|---|
| `Allow` (기본) | 이전 Job이 끝나지 않았어도 새 Job을 만듦 |
| `Forbid` | 이전 Job이 아직 실행 중이면 새 실행을 **건너뜀** |
| `Replace` | 이전 Job을 **교체**하고 새로 시작 |

이 정책은 **같은 CronJob이 만든 Job에만** 적용됩니다. 다른 CronJob끼리는 제약이 없습니다. `Forbid`를 쓸 때는 이전 실행이 끝난 뒤에도 `startingDeadlineSeconds`가 여전히 적용되므로, 늦게 끝나면 그 회차가 실행될 수 있다는 점을 기억해야 합니다.

### 4.2 startingDeadlineSeconds와 놓친 실행

`startingDeadlineSeconds`는 스케줄 시각을 놓쳤을 때 **얼마까지 늦게 시작해도 되는지**를 정합니다. 생략하면 기한이 없습니다.

- 이 값이 **10초 미만이면 스케줄이 아예 안 될 수 있습니다.** CronJob 컨트롤러가 **10초마다** 확인하기 때문입니다.
- 값이 설정되어 있으면 컨트롤러는 `startingDeadlineSeconds` 구간 안에서 놓친 횟수만 셉니다.
- 마지막 확인 이후 **100회를 넘게** 놓치면 `TooManyMissedTimes` 경고 이벤트를 남기고, **가장 최근의 놓친 한 번만** 실행합니다. 나머지는 다시 실행되지 않습니다.

```text
too many missed start times. Set or decrease .spec.startingDeadlineSeconds or check clock skew
```

### 4.3 at-least-once와 멱등성

Kubernetes 문서는 CronJob이 “스케줄 시각마다 대략 한 번” Job을 만든다고 말합니다. **두 개가 만들어지거나 아예 안 만들어질 수 있는 경우**가 있고, 문서는 “Jobs that you define should be idempotent”라고 직접 적고 있습니다.

- `startingDeadlineSeconds`가 크거나 비어 있고 `concurrencyPolicy: Allow`면 **적어도 한 번(at least once)** 실행됩니다.
- v1.32부터 생성된 Job에 **`batch.kubernetes.io/cronjob-scheduled-timestamp`** 어노테이션이 붙습니다(RFC3339). 원래 스케줄됐던 시각을 알 수 있어 감사·로그에 쓸 수 있습니다.
- 재시도는 Job의 `backoffLimit`(기본 6)과 `activeDeadlineSeconds`로 제한합니다.
- `suspend: true`는 이후 실행을 멈춥니다. 정지 중에 해당했던 스케줄은 놓친 실행으로 집계되고, `startingDeadlineSeconds`가 없으면 정지 해제 직후 가장 최근 한 번이 즉시 실행됩니다.
- `successfulJobsHistoryLimit` 기본 3, `failedJobsHistoryLimit` 기본 1입니다.

### 4.4 Pod 기동 오버헤드와 종료 예산

CronJob은 매번 Pod를 처음부터 띄웁니다. JVM과 Spring 컨텍스트가 뜨는 데만 수 초~수십 초가 걸리고, 5초짜리 작업을 1분마다 돌린다면 오버헤드가 작업 시간보다 커집니다.

- **자주(1분 이하)·짧은 작업**은 앱 내장 스케줄러(`@Scheduled`+ShedLock)가 낫습니다.
- **드물고(시간·일 단위) 무거운 작업, 독립적인 격리가 필요한 작업**은 CronJob이 낫습니다.
- 종료 시에는 `terminationGracePeriodSeconds`(Pod 기본 30초) 안에서 강제 종료(SIGKILL)가 오기 전에 작업을 정리해야 합니다. `terminationGracePeriodSeconds: 60`처럼 늘리고 애플리케이션의 graceful shutdown 예산과 맞추세요([Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)).
- 리소스 request·limit과 `/actuator/health` 프로브는 [쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/) 기준으로 잡습니다.
- 수십만 건을 청크로 처리하는 대용량 배치는 CronJob이 **Spring Batch 6** 애플리케이션을 깨우는 형태로 분리합니다([Spring Batch 6 대용량 배치 실무 설계](/posts/spring-batch-large-scale-design/)).

## 5. 선택 기준 — 비교 표와 아키텍처 패턴

### 5.1 한눈에 비교

| 방식 | 중복 실행 방지 | 스케줄 변경 | 장애 복구 | 맞는 경우 |
|---|---|---|---|---|
| `@Scheduled` (단일 인스턴스) | 없음 | 코드 배포 | 없음 | 로컬·개발, 1대뿐인 서비스 |
| `@Scheduled` + ShedLock | 분산 락, 다른 노드는 **skip** | 코드 배포 | 다음 tick (놓친 회차 보상 없음) | 멱등하고 드문 작업, 인앱 유지 |
| Quartz JDBC 클러스터 | DB 행 락, 노드 하나만 실행 | **DB에서 동적 변경** | misfire 처리, `requestsRecovery` | 동적 스케줄·관리 UI·장애 복구, 노드 3~4대 이하 |
| db-scheduler · JobRunr | DB 락·큐 기반 | DB·코드 | 재시도·복구 내장 | 경량 분산 스케줄러가 필요할 때 |
| K8s CronJob | 컨트롤러가 Job 하나 생성 (드물게 중복 → 멱등성 필수) | 매니페스트·`kubectl` | Job `backoffLimit`·재시도 | 격리된 배치, 무겁거나 드문 작업 |
| CronJob + Spring Batch 6 | 위와 같음 + 청크 재시작 | 매니페스트 | Job 재시작·Step 재시작 | 대용량 데이터 처리 |

```mermaid
flowchart TD
  Q1["스케줄을 DB에서 동적으로<br/>바꿔야 하나?"] -->|"예"| QZ["Quartz JDBC 클러스터<br/>또는 db-scheduler · JobRunr"]
  Q1 -->|"아니오"| Q2["작업이 무겁거나<br/>독립된 파드로 격리할까?"]
  Q2 -->|"예"| CJ["K8s CronJob<br/>+ 멱등성 보장"]
  Q2 -->|"아니오"| Q3["여러 인스턴스에서<br/>중복 실행을 막아야 하나?"]
  Q3 -->|"예"| SL["@Scheduled + ShedLock"]
  Q3 -->|"아니오"| SC["@Scheduled 단일 인스턴스"]
```

### 5.2 스케줄러는 깨우기만, 실제 일은 멱등하게

어떤 도구를 골라도 안전한 구조는 같습니다. **트리거는 여러 번 올 수 있다(at-least-once)**고 가정하고, 실행 자체를 멱등하게 만듭니다.

```mermaid
flowchart TD
  T["트리거<br/>@Scheduled + ShedLock 또는 CronJob"] --> R["실행 기록<br/>job_run(job_name, scheduled_for) UNIQUE"]
  R -->|"INSERT 성공"| B["실제 작업<br/>Spring Batch 6 · 멱등 처리"]
  R -->|"이미 존재"| S["건너뜀 · 기록만 남김"]
  B --> M["성공 · 실패 · 소요 시간 메트릭"]
  B --> H["성공 시 Heartbeat 전송"]
  H --> D["Dead Man's Switch<br/>하트비트가 없으면 알람"]
```

- **멱등성 키**는 스케줄 시각이나 업무 날짜 같은 자연 키로 만듭니다(예: `settlement-2026-12-16`). 실행 기록 테이블에 `UNIQUE(job_name, scheduled_for)`를 걸고, 이미 있으면 건너뜁니다.
- **스케줄러는 깨우기만** 하고 실제 처리는 큐·워커·배치에 맡기면 스케줄러 노드 장애와 작업 부하를 분리할 수 있습니다.
- **성공·실패·실행 시간·건너뜀**을 메트릭으로 남깁니다. `@Scheduled`는 예외를 삼키므로(1.3절) 실패가 로그에만 남지 않게 해야 합니다.
- **Dead Man's Switch / Heartbeat**: 성공할 때마다 외부 모니터(또는 중앙 헬스 서버)에 신호를 보내고, 정해진 시간 안에 신호가 없으면 알람을 받습니다. “실행이 안 됐다”는 **부재의 신호**는 서버 내부 메트릭만으로는 감지하기 어렵습니다.
- 락을 쓰는 경우 **락 획득 실패(skip) 횟수**도 메트릭으로 봅니다. ShedLock은 `shedlock.lock.not.acquired`가 그 역할을 합니다.

## 6. 실무 체크리스트

- [ ] `spring.task.scheduling.pool.size` 기본값 1을 알고 있는가. 느린 작업 하나가 다른 작업을 굶게 하지 않는가.
- [ ] `fixedRate` 작업이 주기보다 오래 걸릴 수 있는가. 그렇다면 `fixedDelay`나 `cron`으로 바꿨는가.
- [ ] 가상 스레드를 켰다면 `fixedDelay` 작업들이 단일 스케줄러 스레드에서 직렬화된다는 점을 확인했는가.
- [ ] `@Scheduled`의 예외가 로깅 후 삼켜진다는 것을 메트릭·알람으로 보완했는가.
- [ ] cron에 `zone = "Asia/Seoul"`을 명시했는가. 컨테이너가 UTC로 도는 것을 잊지 않았는가.
- [ ] 인스턴스가 2개 이상인 서비스에서 `@Scheduled` 작업에 ShedLock(또는 다른 조율 장치)이 걸려 있는가.
- [ ] `@EnableSchedulerLock`을 빠뜨리지 않았는가. `LockAssert.assertLocked()`로 확인하는가.
- [ ] `lockAtMostFor`가 최대 실행 시간보다 충분히 긴가. `lockAtLeastFor`를 짧은 작업에 설정했는가.
- [ ] `usingDbTime()`을 켰는가. `shedlock` 테이블의 `name`이 기본 키인가.
- [ ] Quartz를 쓴다면 `isClustered=true`·`instanceId=AUTO`이고, 노드 간 시계가 1초 이내인가.
- [ ] CronJob에 `concurrencyPolicy`·`startingDeadlineSeconds`·`timeZone`을 명시했는가. `startingDeadlineSeconds`가 10초 이상인가.
- [ ] 트리거가 중복돼도 안전하도록 멱등성 키와 실행 기록 테이블을 두었는가.
- [ ] 실행 시간·성공/실패·skip 횟수 메트릭과 Dead Man's Switch(하트비트) 알람이 있는가.

## 마무리

처음의 정산 메일 세 통은 `@Scheduled`가 인스턴스 단위라는 한 줄에서 시작했습니다. 그 한 줄을 고치는 방법은 네 가지이고, 선택 기준은 요구 사항에 있습니다.

1. **인스턴스 하나에서도 함정이 있다.** 스레드 기본값 1, `fixedRate` 버스트, 가상 스레드의 `fixedDelay` 직렬화, 삼켜지는 예외, UTC 타임존.
2. **중복 실행만 막으면 되고 작업이 멱등하다면 `@Scheduled` + ShedLock.** 가장 적은 변경, 다른 노드는 skip.
3. **스케줄을 DB에서 바꾸고 장애 복구가 필요하면 Quartz JDBC 클러스터.** 노드 3~4대 이상에서는 락 경합을 의심합니다.
4. **앱 밖에서 격리해 돌리거나 대용량이면 K8s CronJob(+ Spring Batch 6).** at-least-once를 전제로 멱등하게.

스케줄러를 무엇으로 바꾸든, 마지막 안전선은 **멱등성 키와 실행 기록, 그리고 하트비트 알람**입니다.

같이 보면 좋은 글: [분산 락 실무 설계](/posts/distributed-lock-design/), [Spring Batch 6 대용량 배치 실무 설계](/posts/spring-batch-large-scale-design/), [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/), [쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/), [Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/).
