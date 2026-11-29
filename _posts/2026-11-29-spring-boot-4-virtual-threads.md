---
layout: post
title: "Spring Boot 4 가상 스레드 — 한 줄로 켜기 전에 봐야 할 것들"
summary: "spring.threads.virtual.enabled=true 한 줄이면 톰캣 요청부터 @Async, @Scheduled 까지 가상 스레드로 바뀝니다. 다만 스레드가 싸지는 순간 병목은 HikariCP 커넥션과 다운스트림으로 옮겨 갑니다. Java 25에서 사라진 핀(pinning)과 남은 핀, 커넥션 풀 크기, Semaphore 로 동시성 제한하기, JFR 로 핀 찾기까지 코드와 표로 정리했습니다."
image: /img/og/spring-boot-4-virtual-threads-ko.png
image_alt: "Spring Boot 4 가상 스레드 — 한 줄로 켜기 전에 봐야 할 것들"
category: 개발
lang: ko
ref: spring-boot-4-virtual-threads
---

<dl class="facts">
  <div><dt>Spring Boot</dt><dd>4.2.0</dd></div>
  <div><dt>Java</dt><dd>25<small> LTS</small></dd></div>
  <div><dt>켜는 설정</dt><dd>1<small>줄</small></dd></div>
  <div><dt>캐리어 스레드</dt><dd>CPU<small> 코어 수</small></dd></div>
</dl>

## 한 줄이면 켜진다

```yaml
spring:
  threads:
    virtual:
      enabled: true
```

이게 전부입니다. Java 21 이상이면 동작하고, 공식 문서는 **Java 24 이상을 강하게 권장**합니다. 이유는 아래 핀(pinning) 절에서 설명합니다. Spring Boot 4.2.0 은 Java 17 부터 25 까지를 지원하므로, 이미 Java 25 로 올려 두었다면 설정 한 줄만 남습니다.

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant T as 톰캣 (커넥터)
  participant V as 가상 스레드 (요청마다 하나)
  participant P as 캐리어 플랫폼 스레드
  participant D as DB · 외부 API
  C->>T: HTTP 요청
  T->>V: 요청을 새 가상 스레드에 맡김
  V->>P: 실행을 잠깐 얹음
  V->>D: 조회 (I/O 대기)
  Note over V,P: 대기하는 동안 V 는 P 에서 내려오고<br/>P 는 다른 요청을 실행
  D-->>V: 응답
  V->>P: 다시 얹혀서 마저 실행
  V-->>C: HTTP 응답
```

핵심은 마지막에서 두 번째 줄입니다. **I/O 를 기다리는 동안 OS 스레드를 붙잡고 있지 않습니다.** 플랫폼 스레드 200개로 버티던 서버가, 같은 하드웨어에서 수천 개의 동시 요청을 받을 수 있게 되는 이유입니다.

## 켜면 무엇이 바뀌나

프로퍼티 하나로 바뀌는 것은 **Spring Boot 가 직접 만드는 스레드**입니다. 공식 문서(4.2) 기준으로 정리하면 이렇습니다.

| 무엇 | 켜기 전 | 켜면 |
|---|---|---|
| 톰캣 요청 처리 | `http-nio-8080-exec-N` 플랫폼 스레드 풀 (기본 최대 200) | 요청마다 가상 스레드 |
| `@Async` 의 `applicationTaskExecutor` | `ThreadPoolTaskExecutor` | 가상 스레드를 쓰는 `SimpleAsyncTaskExecutor` |
| `@Scheduled` 의 `taskScheduler` | `ThreadPoolTaskScheduler` | `SimpleAsyncTaskScheduler` |
| MVC 비동기 요청, GraphQL `Callable`, WebSocket 채널, JPA 부트스트랩 | 위 실행기 | 위와 같은 가상 스레드 실행기 |

```mermaid
flowchart LR
  A["spring.threads.virtual.enabled=true"] --> B["톰캣 요청 스레드"]
  A --> C["applicationTaskExecutor<br/>@Async · MVC 비동기 · JPA 부트스트랩"]
  A --> D["taskScheduler<br/>@Scheduled"]
  E["내가 만든 ExecutorService"] -.->|"그대로"| F["플랫폼 스레드"]
  G["라이브러리가 만든 풀"] -.->|"그대로"| F
```

점선 두 개가 함정입니다. **내가 `@Bean` 으로 만든 `ThreadPoolTaskExecutor` 나 라이브러리 내부 풀은 바뀌지 않습니다.** "켰는데 스레드 덤프에 `pool-1-thread-3` 이 그대로 보인다"면 대개 이 경우입니다.

## 스레드가 싸지면 병목이 옮겨 간다

가상 스레드는 공짜가 아니라 **값이 싼** 것입니다. 요청을 받아 주는 쪽이 싸졌으니, 이제 줄이 서는 곳은 그 뒤에 있는 자원입니다.

```mermaid
flowchart LR
  R["동시 요청 5,000"] --> T["톰캣<br/>가상 스레드 5,000"]
  T --> H["HikariCP<br/>커넥션 10"]
  H --> DB[("PostgreSQL")]
  T --> A["외부 API<br/>초당 50건 제한"]
```

| 자원 | 기본값 | 어디서 정하나 |
|---|---|---|
| 톰캣이 받는 연결 수 | `max-connections` 8,192 / `accept-count` 100 | `server.tomcat.*` |
| JDBC 커넥션 | HikariCP `maximumPoolSize` 10, `connectionTimeout` 30초 | `spring.datasource.hikari.*` |
| 외부 API 커넥션 풀 | 클라이언트 라이브러리마다 다름 | 각 클라이언트 설정 |
| 다운스트림 처리량 | 서비스가 정한 초당 한도 | 상대 서버 |

이 표에서 가장 작은 숫자가 **실제 동시성 상한**입니다. HikariCP 기본값이 10 이라면, 가상 스레드가 5,000개 있어도 DB 로 들어가는 쿼리는 동시에 10개뿐입니다. 나머지 4,990개는 커넥션을 기다리며 **park** 상태로 쌓입니다. 메모리는 버티지만, 응답 시간은 커넥션 대기 시간만큼 늘어납니다.

여기서 흔한 실수를 합니다. "동시 요청이 5,000개니까 풀도 500으로 올리자." HikariCP 문서가 오래전부터 말하는 답은 반대입니다.

- DB 는 커넥션마다 서버 메모리·락 경합·컨텍스트 스위치를 치릅니다. **작은 풀을 꽉 채우고 나머지는 기다리게** 하는 편이 처리량이 높습니다.
- 출발점은 `코어 수 × 2 + 유효 디스크 수` 정도이고, 실측으로 좁힙니다. 4코어 서버면 10 근처가 나옵니다.
- 풀을 늘려야 한다면 **DB 가 감당할 수 있는 만큼만** 늘립니다. 애플리케이션 사정으로 늘리면 DB 가 먼저 죽습니다.

## 기다리는 시간을 줄이는 세 가지

### 1. 커넥션 대기 상한을 짧게

```yaml
spring:
  datasource:
    hikari:
      maximum-pool-size: 10        # DB 가 감당하는 만큼
      connection-timeout: 3000     # 30초 대신 3초에 실패
      leak-detection-threshold: 20000
```

30초를 기다린 뒤 실패하면, 사용자는 30초를 버리고 500 을 받습니다. 게다가 그 30초 동안 가상 스레드와 톰캣 연결이 계속 붙잡혀 있습니다. **빨리 실패하고, 실패를 드러내는 편**이 낫습니다.

### 2. 동시성은 스레드 풀이 아니라 Semaphore 로 제한

가상 스레드는 풀에 넣지 않습니다. 동시에 실행되는 개수를 제한해야 한다면, 보호할 자원 바로 앞에 `Semaphore` 를 둡니다.

```java
@Component
public class ReportClient {

    private final Semaphore permits = new Semaphore(20);   // 외부 API 가 감당하는 동시 호출 수
    private final RestClient restClient;

    public ReportClient(RestClient.Builder builder) {
        this.restClient = builder.baseUrl("https://reports.example.com").build();
    }

    public Report fetch(long id) {
        if (!permits.tryAcquire(Duration.ofMillis(500))) {
            throw new ReportBusyException(id);              // 줄 세우지 말고 거절
        }
        try {
            return restClient.get().uri("/reports/{id}", id).retrieve().body(Report.class);
        } finally {
            permits.release();
        }
    }
}
```

`tryAcquire` 에 시간을 주는 것이 포인트입니다. `acquire()` 로 무한정 기다리면, 풀을 없앤 자리에 **끝없는 큐**를 만든 셈이 됩니다. HikariCP 처럼 이미 세마포어 역할을 하는 풀 앞에 또 세마포어를 겹치지도 않습니다.

`@Async` 쪽은 Boot 가 제공하는 설정이 있습니다.

```yaml
spring:
  task:
    execution:
      simple:
        concurrency-limit: 32     # 가상 스레드 실행기의 동시 실행 상한
```

### 3. 모든 외부 호출에 타임아웃

```yaml
spring:
  http:
    clients:
      connect-timeout: 1s
      read-timeout: 3s
```

타임아웃이 없으면 느린 다운스트림 하나가 세마포어 허가와 커넥션을 계속 붙잡습니다. 가상 스레드는 그 대기를 **싸게** 만들어 줄 뿐, 없애 주지 않습니다.

## 핀(pinning): Java 24 에서 synchronized 문제는 끝났다

가상 스레드가 캐리어에서 내려오지 못하는 상태를 핀(pinned)이라고 합니다. Java 21 에서는 `synchronized` 블록 안에서 I/O 를 기다리면 무조건 핀됐고, 그래서 "가상 스레드를 쓰려면 `synchronized` 를 다 `ReentrantLock` 으로 바꿔라"는 조언이 돌았습니다. **JDK 24 의 JEP 491 이 이 원인을 없앴습니다.** Java 25 는 그 수정을 그대로 물려받습니다.

| JDK | `synchronized` 안에서 블로킹 | `Object.wait()` | 네이티브(JNI·FFM) 프레임 |
|---|---|---|---|
| 21 (LTS) | 핀됨 | 핀됨 | 핀됨 |
| 22 · 23 | 핀됨 | 핀됨 | 핀됨 |
| 24 | **핀 안 됨** | **핀 안 됨** | 핀됨 |
| 25 (LTS) | **핀 안 됨** | **핀 안 됨** | 핀됨 |

```mermaid
flowchart LR
  A["블로킹 발생"] --> B{"어디서 블로킹하나"}
  B -->|"synchronized · Object.wait"| C["JDK 24+ 에서는<br/>캐리어를 놓는다"]
  B -->|"네이티브 코드 안"| D["여전히 핀<br/>JFR 로 확인"]
  B -->|"클래스 초기화 static 블록"| D
```

즉 이미 Java 25 로 올렸다면 **`synchronized` 를 기계적으로 고치는 작업은 하지 않는 편이 좋습니다.** 검증된 동기화 코드를 건드려 `finally` 없는 `ReentrantLock` 같은 버그를 만드는 쪽이 더 위험합니다. 라이브러리(JPA 구현체, JDBC 드라이버, 캐시 클라이언트) 안의 `synchronized` 도 마찬가지로 걱정하지 않아도 됩니다.

남은 핀은 좁습니다.

- **네이티브 프레임**: JNI 나 FFM 으로 들어간 C 코드가 다시 Java 로 콜백하는데 그 안에서 블로킹할 때
- **클래스 초기화**: `static { }` 안에서 블로킹할 때

이 둘은 애플리케이션 코드보다 라이브러리에서 나옵니다. 의심되면 JFR 로 봅니다. `-Djdk.tracePinnedThreads` 는 JDK 24 에서 사라졌으니 예전 블로그의 그 옵션은 이제 아무 일도 하지 않습니다.

```bash
# 60초 동안 기록
jcmd <pid> JFR.start name=pinning settings=profile duration=60s filename=pinning.jfr

# 핀 이벤트만 뽑아 본다 (기본 임계값 20ms)
jfr print --events jdk.VirtualThreadPinned pinning.jfr
```

이벤트가 찍히면 스택에 네이티브 프레임이나 클래스 초기화가 보입니다. 캐리어 수는 기본이 CPU 코어 수이고, `jdk.virtualThreadScheduler.parallelism` 으로 조정할 수 있지만 **먼저 핀을 없애는 쪽**이 순서입니다.

## MDC와 ThreadLocal

요청 하나가 가상 스레드 하나를 끝까지 쓰기 때문에, 요청 스코프의 `ThreadLocal` 은 예전처럼 동작합니다. Logback 의 MDC 도 `ThreadLocal` 이라 요청 로그에 traceId 가 그대로 찍힙니다.

달라지는 것은 **"스레드에 붙여 재사용"하던 습관**입니다.

```java
// 나쁘지 않음: 요청 안에서만 쓰는 값
MDC.put("traceId", traceId);

// 위험: 스레드마다 비싼 자원을 캐시해서 재사용하던 코드
private static final ThreadLocal<ByteBuffer> BUFFER =
    ThreadLocal.withInitial(() -> ByteBuffer.allocateDirect(1024 * 1024));
```

두 번째는 플랫폼 스레드 200개면 200MB 였지만, 가상 스레드는 **태스크마다 새 스레드**라 요청 수만큼 버퍼가 생깁니다. JEP 444 가 경고하는 바로 그 지점입니다. 이런 캐시는 풀이나 일반 캐시로 옮깁니다.

`@Async` 로 넘어가는 순간 MDC 는 자동으로 따라가지 않습니다. 실행기에 `TaskDecorator` 를 붙입니다.

```java
@Bean
AsyncTaskExecutor applicationTaskExecutor(SimpleAsyncTaskExecutorBuilder builder) {
    return builder.taskDecorator(runnable -> {
        Map<String, String> context = MDC.getCopyOfContextMap();
        return () -> {
            if (context != null) MDC.setContextMap(context);
            try {
                runnable.run();
            } finally {
                MDC.clear();
            }
        };
    }).build();
}
```

값을 넘기는 더 나은 방법도 나왔습니다. **JDK 25 에서 `ScopedValue`(JEP 506)가 정식이 됐습니다.** 불변 값을 스레드에 묶어 넘기고, 블록을 벗어나면 자동으로 사라집니다. 다만 **구조적 동시성(Structured Concurrency)은 JDK 25 에서도 아직 프리뷰(JEP 505)** 라서, 쓰려면 `--enable-preview` 가 필요합니다.

## 켜기 전에 재고, 켠 뒤에 잰다

가상 스레드는 **스레드 풀이 병목이던 서비스**에서 효과가 큽니다. 이미 DB 커넥션이나 외부 API 가 병목이었다면 처리량은 그대로이고, 대기 줄만 길어집니다. 그래서 켜기 전에 두 가지를 확인합니다.

1. 지금 톰캣 스레드 풀이 자주 차 있는가 (in-flight 요청 수 대비 풀 크기)
2. 가장 먼저 포화되는 다운스트림은 무엇인가 (커넥션 풀·타임아웃)

켠 뒤에는 같은 부하로 이 표를 비교합니다.

| 재는 것 | 왜 |
|---|---|
| in-flight 요청 수 | 실제 동시 처리량 |
| Hikari active / pending | 커넥션 대기가 늘었는지 |
| p99 응답 시간 | 대기열이 지연으로 바뀌었는지 |
| CPU 사용률, GC | 스레드 수 증가의 대가 |
| `jdk.VirtualThreadPinned` 이벤트 | 핀이 처리량을 깎는지 |

설정이 실제로 먹었는지는 요청을 처리한 스레드의 `isVirtual()` 을 돌려주는 엔드포인트 하나로 확인할 수 있습니다.

```java
@GetMapping("/thread")
Map<String, Object> thread() {
    Thread t = Thread.currentThread();
    return Map.of("virtual", t.isVirtual(), "name", t.getName());
}
```

```json
{"virtual": true, "name": "tomcat-handler-0"}
```

이 값을 테스트로 고정해 두면, 누군가 커스텀 `Executor` 를 끼워 넣어 설정이 무력화되는 날 바로 드러납니다.

```java
@SpringBootTest(webEnvironment = RANDOM_PORT)
class ThreadModeTest {

    @LocalServerPort
    int port;

    @Test
    void 요청은_가상_스레드에서_처리된다() {
        Map<?, ?> body = RestClient.create()
            .get().uri("http://localhost:" + port + "/thread")
            .retrieve().body(Map.class);

        assertThat(body.get("virtual")).isEqualTo(true);
    }
}
```

## 자주 걸리는 것들

- **`@Scheduled` 만 있는 앱이 시작하자마자 죽는다.** 가상 스레드는 데몬 스레드라, 남은 스레드가 전부 데몬이면 JVM 이 종료됩니다. 공식 문서가 권하는 해결책은 `spring.main.keep-alive=true` 입니다.
- **스레드 풀 프로퍼티를 계속 만진다.** `server.tomcat.threads.max`, `spring.task.execution.pool.*` 은 가상 스레드가 켜지면 **효과가 없습니다.** 풀이 없으니까요. 대신 `spring.task.execution.simple.concurrency-limit` 을 봅니다.
- **직접 만든 실행기는 그대로다.** `new ThreadPoolTaskExecutor()` 는 플랫폼 스레드입니다. `Executors.newVirtualThreadPerTaskExecutor()` 로 바꿉니다.
- **CPU 바운드 작업에 기대한다.** 암호화, 대용량 JSON 직렬화, 이미지 처리처럼 CPU 를 쓰는 작업은 캐리어 수(코어 수)가 상한이라 빨라지지 않습니다. 오히려 캐리어를 오래 붙잡아 다른 요청을 막습니다.
- **톰캣 연결 상한을 잊는다.** `max-connections`·`accept-count` 는 스레드와 별개로 여전히 유효합니다.
- **커넥션을 늘려서 대응한다.** 동시 요청이 늘었다고 풀을 같이 늘리면 DB 가 먼저 무너집니다. 풀은 DB 기준으로, 초과분은 세마포어로 거절합니다.

## 정리

```mermaid
flowchart LR
  A["Java 25 + Boot 4.2"] --> B["spring.threads.virtual.enabled=true"]
  B --> C["스레드 풀 프로퍼티 정리<br/>keep-alive 확인"]
  C --> D["Hikari · HTTP 타임아웃 ·<br/>Semaphore 로 상한 고정"]
  D --> E["같은 부하로 전후 비교<br/>JFR 로 핀 확인"]
```

- 켜는 데는 한 줄이면 충분하고, **Java 24 이상**이면 `synchronized` 핀 걱정은 접어도 됩니다.
- 효과는 스레드 풀이 병목이던 서비스에서 나옵니다. 병목은 HikariCP 커넥션과 다운스트림으로 옮겨 가므로, **그쪽 상한을 먼저 정하고** 켭니다.
- 동시성 제한은 스레드 풀이 아니라 `Semaphore`·짧은 커넥션 타임아웃·외부 호출 타임아웃으로 만듭니다.
- 데몬 스레드라 JVM 이 죽는 문제, 직접 만든 실행기는 그대로라는 점, CPU 바운드에는 도움이 안 된다는 점을 기억해 두면 운영에서 놀랄 일이 줄어듭니다.
