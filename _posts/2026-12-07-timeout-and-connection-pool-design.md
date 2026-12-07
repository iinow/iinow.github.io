---
layout: post
title: "타임아웃과 커넥션 풀 실무 설계 — 연쇄 장애를 막는 계층별 타임아웃과 HikariCP 사이징"
summary: "느린 쿼리 하나가 Tomcat 워커 200개를 붙잡으면 뒤따르는 요청이 전부 504가 됩니다. LB부터 PostgreSQL까지 계층별 타임아웃 예산을 세우고 HikariCP 풀 크기를 계산합니다."
image: /img/og/timeout-and-connection-pool-design.png
image_alt: "타임아웃과 커넥션 풀 실무 설계 — 연쇄 장애를 막는 계층별 타임아웃과 HikariCP 사이징"
category: 개발
lang: ko
ref: timeout-and-connection-pool-design
---

<dl class="facts">
  <div><dt>Tomcat 워커</dt><dd>200<small>개</small></dd></div>
  <div><dt>Hikari 기본 connectionTimeout</dt><dd>30<small>초</small></dd></div>
  <div><dt>pgJDBC socketTimeout</dt><dd>0<small> 무제한</small></dd></div>
  <div><dt>권장 풀 크기</dt><dd>≈ 2×<small>물리 코어</small></dd></div>
</dl>

## "타임아웃 걸었는데 왜 504가 나죠"

금요일 오후, 주문 API의 p99가 300ms에서 12초로 뛰었습니다. 대시보드에는 `504 Gateway Timeout`이 쌓이고, 애플리케이션 로그에는 아무것도 없습니다. 원인은 인덱스 하나가 빠진 조회 쿼리 한 줄이었습니다. 그 쿼리는 10초씩 걸렸고, 그 10초 동안 커넥션을 잡은 Tomcat 워커는 다른 일을 하지 못했습니다.

여기서 흔한 처방이 `RestClient`에 read timeout을 거는 것입니다. 하지만 그 조회는 외부 HTTP 호출이 아니라 DB 쿼리였습니다. **타임아웃은 "어디에" 거느냐가 아니라 "어느 계층에" 거느냐의 문제입니다.** 요청 하나는 LB, 프록시, Tomcat, 컨트롤러, HTTP 클라이언트, 커넥션 풀, JDBC 드라이버, 데이터베이스를 차례로 지나갑니다. 이 중 한 계층이라도 무제한으로 기다리면, 그 계층이 병목이 되어 위쪽 계층의 타임아웃이 전부 의미를 잃습니다.

이 글은 그 계층을 하나씩 내려가며 기본값의 함정을 확인하고, 위에서 아래로 줄어드는 시간 예산을 세우고, HikariCP 풀 크기를 숫자로 계산합니다.

먼저 전체 그림입니다. 각 칸의 숫자는 이 글에서 함께 쓰는 예시 예산입니다.

```mermaid
flowchart TB
  LB["외부 LB · API Gateway<br/>30초 — 최종 안전망"]
  LB --> NG["Nginx · Ingress<br/>proxy_read_timeout 기본 60초"]
  NG --> TM["Embedded Tomcat<br/>worker 200개 · connection-timeout 60초<br/>요청 라인 대기일 뿐, 컨트롤러 타임아웃이 아님"]
  TM --> CT["Controller<br/>이 요청의 예산 5초"]
  CT --> HTTP["RestClient<br/>connect 500ms · read 1500ms<br/>재시도 1회"]
  CT --> HK["HikariCP<br/>connectionTimeout 2초"]
  HK --> PG["pgJDBC → PostgreSQL<br/>socketTimeout 5초 · statement_timeout 1초<br/>lock_timeout 300ms · transaction_timeout 3초"]
```

핵심 원칙은 두 줄입니다.

- **안쪽은 바깥쪽보다 반드시 짧아야 합니다.** 안쪽이 더 길면 바깥이 먼저 포기하고, 안쪽은 이미 아무도 듣지 않는 일을 계속합니다.
- **기다리는 시간은 어딘가에 쌓입니다.** 스레드, 커넥션, 큐 중 하나는 반드시 채워지고, 채워진 자리가 다음 요청을 막습니다.

## 1. 계층별 기본값 — 아무것도 설정하지 않았을 때

Spring Boot 프로젝트를 새로 만들고 아무것도 넣지 않으면, 아래 값들이 그대로 적용됩니다. 문제는 이 중 상당수가 "무제한"이거나 "예산보다 긴" 값이라는 점입니다.

| 계층 | 설정 | 기본값 | 이 글의 권장 시작값 | 넘겼을 때 보이는 것 |
|---|---|---|---|---|
| 외부 LB · API GW | 응답 타임아웃 | 제품별 30~60초 | 30초 (최종 안전망) | 504, 사용자는 이미 떠남 |
| Nginx · Ingress | `proxy_read_timeout` | 60초 | LB보다 길게 두지 않음 | 504, 앱 로그 없음 |
| Embedded Tomcat | `server.tomcat.threads.max` | 200 | Little's law로 산정 | 워커 고갈, 큐 대기 |
| Embedded Tomcat | `server.tomcat.connection-timeout` | 60초 (커넥터 기본) | 20초 | 느린 클라이언트가 연결 점유 |
| Spring MVC (동기) | 요청 처리 타임아웃 | 없음 | 서비스 계층 예산으로 관리 | 스레드가 영원히 블록 |
| Spring HTTP 클라이언트 | `spring.http.clients.read-timeout` | 미설정 → 라이브러리 기본(대개 무제한) | 1.5초 | 스레드가 응답을 무한 대기 |
| HikariCP | `connectionTimeout` | 30초 | 2초 | 풀 대기 30초, 그 사이 LB는 이미 504 |
| HikariCP | `leakDetectionThreshold` | 0 (꺼짐) | 5000ms | 반환 안 된 커넥션이 조용히 쌓임 |
| pgJDBC | `socketTimeout` | 0 (무제한) | 5초 | 좀비 쿼리에 소켓이 영원히 물림 |
| pgJDBC | `connectTimeout` | 10초 | 2초 | 네트워크 단절 시 10초 블록 |
| PostgreSQL | `statement_timeout` | 0 (꺼짐) | 1초 | 느린 쿼리가 서버에서 계속 실행 |
| PostgreSQL | `lock_timeout` | 0 (꺼짐) | 300ms | 락 대기가 statement_timeout까지 |
| PostgreSQL | `idle_in_transaction_session_timeout` | 0 (꺼짐) | 30~60초 | 트랜잭션 열린 채 방치된 세션 |
| PostgreSQL | `transaction_timeout` (17+) | 0 (꺼짐) | statement_timeout보다 김 | 트랜잭션 전체가 무한정 늘어남 |

표에서 눈에 띄는 것은 **DB 쪽 타임아웃이 전부 0**이라는 점입니다. PostgreSQL은 아무것도 끊지 않습니다. 클라이언트가 먼저 포기해도 서버는 그 쿼리를 계속 실행합니다. 그 쿼리가 CPU와 I/O를 잡고 있으면, 다음 요청도 느려집니다. 타임아웃을 걸지 않은 시스템은 실패하지 않고 **느려지면서 계속 비용을 씁니다.**

### 1.1 Tomcat의 connection-timeout은 컨트롤러 타임아웃이 아니다

가장 많이 오해되는 값입니다. `server.tomcat.connection-timeout`은 **TCP 연결을 맺은 뒤 요청 라인(`GET /orders HTTP/1.1`)이 도착하기까지** 기다리는 시간입니다. 컨트롤러가 언제까지 실행돼야 하는지와는 무관합니다.

여기에 널리 퍼진 숫자 오해가 하나 더 있습니다. "내장 Tomcat의 기본값은 20초"라는 설명을 자주 보는데, 정확히는 이렇습니다.

- Tomcat 커넥터의 `connectionTimeout` 기본값은 **60초(60000ms)** 입니다.
- Tomcat 배포판에 들어 있는 `server.xml`이 이 값을 **20초로 설정**해 둡니다. 그래서 단독 Tomcat에서는 20초로 체감됩니다.
- Spring Boot의 `server.tomcat.connection-timeout`은 **기본값이 비어 있습니다.** 내장 Tomcat은 배포판의 `server.xml`을 쓰지 않으므로, 결국 커넥터 기본값인 **60초**가 적용됩니다.

즉 아무것도 설정하지 않은 Spring Boot 애플리케이션은 느린 클라이언트 하나를 60초 동안 붙잡고 있을 수 있습니다. 값을 명시하는 편이 좋습니다.

```yaml
server:
  tomcat:
    connection-timeout: 20s   # 요청 라인 수신 대기. 컨트롤러 실행 시간과는 무관
```

더 중요한 것은 이 값이 **요청 처리 시간을 제한하지 않는다**는 사실입니다. 컨트롤러가 타임아웃 없는 DB 호출에서 멈추면, 그 워커는 계속 점유됩니다. 워커가 200개라면 200번째 요청까지는 그냥 기다리고, 201번째부터는 Tomcat의 `accept-count`(기본 100) 큐로 밀려납니다. 그 큐까지 차면 OS의 백로그로 가고, 거기서도 넘치면 연결이 거절됩니다.

Little's law로 계산하면 감이 잡힙니다.

```text
동시 처리량 = 워커 수 ÷ 요청 처리 시간
200 워커 ÷ 0.2초 = 1,000 rps   (정상)
200 워커 ÷ 10초  =    20 rps   (느린 쿼리 하나가 섞였을 때)
```

같은 서버가 쿼리 하나 때문에 1,000 rps에서 20 rps로 떨어집니다. 이때 워커를 400개로 늘리면 동시에 400개가 DB로 몰리고, 커넥션 풀 대기가 늘고, DB가 더 느려집니다. **워커를 늘리는 것은 병목을 옮기는 일이지 없애는 일이 아닙니다.**

### 1.2 Spring HTTP 클라이언트 — 4.0에서 이름이 바뀌었다

외부 API를 호출하는 쪽도 무제한이 기본입니다. JDK `HttpClient`는 read timeout을 지정하지 않으면 응답을 무한정 기다리고, Apache HttpClient의 socket timeout 기본값도 0(무제한)입니다. Spring Boot는 값을 강제하지 않습니다.

Spring Boot 4.0에서는 전역 설정 이름이 정리됐습니다.

| 버전 | 전역 설정 |
|---|---|
| 3.4 ~ 3.5 | `spring.http.client.connect-timeout`, `spring.http.client.read-timeout` |
| 4.0 이상 | `spring.http.clients.connect-timeout`, `spring.http.clients.read-timeout` |

4.0에서 옛 이름은 deprecated이고, `spring.http.clients.*`로 대체됐습니다. 서비스 그룹별로 다르게 주고 싶으면 `spring.http.serviceclient.<그룹>.connect-timeout`처럼 HTTP Service 인터페이스 단위로 덮어쓸 수 있습니다.

```yaml
spring:
  http:
    clients:
      connect-timeout: 500ms
      read-timeout: 1500ms
```

코드에서 직접 만들 때는 `HttpClientSettings`를 넘깁니다(Spring Boot 3.5부터).

```java
import java.time.Duration;
import org.springframework.boot.http.client.ClientHttpRequestFactoryBuilder;
import org.springframework.boot.http.client.HttpClientSettings;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.web.client.RestClient;

@Configuration
class HttpClientConfig {

    @Bean
    RestClient inventoryClient(RestClient.Builder builder) {
        return builder
                .baseUrl("https://inventory.internal")
                .requestFactory(ClientHttpRequestFactoryBuilder.detect()
                        .build(HttpClientSettings.defaults()
                                .withTimeouts(Duration.ofMillis(500), Duration.ofMillis(1500))))
                .build();
    }
}
```

`ClientHttpRequestFactoryBuilder.detect()`는 클래스패스에 있는 구현을 다음 순서로 고릅니다 — Apache HttpClient → Jetty → Reactor Netty → JDK `HttpClient` → `SimpleClientHttpRequestFactory`. 어떤 구현이 선택되든 `HttpClientSettings`가 같은 의미로 적용됩니다. 라이브러리를 바꿨더니 타임아웃이 안 먹는 일을 줄이려면, 시작 로그에서 실제 선택된 factory를 한 번 확인해 두는 편이 좋습니다.

### 1.3 HikariCP — 30초는 예산이 아니라 경고음이다

HikariCP의 `connectionTimeout` 기본값은 **30초**입니다(최소 250ms). "풀에서 커넥션을 빌릴 때까지 기다리는 시간"입니다.

문제는 이 값이 외부 LB 타임아웃과 같은 30초라는 점입니다. 느린 쿼리로 풀이 고갈되면 이런 순서가 됩니다.

1. 요청이 들어와 커넥션을 요청합니다.
2. 풀에 여유가 없어 30초를 기다립니다.
3. 30초가 지나 `SQLTransientConnectionException`이 납니다.
4. 그런데 그 요청의 클라이언트는 이미 30초에 504를 받고 떠났습니다.

즉 **결과를 아무도 보지 않는 계산을 30초 동안 하고, 그 사이 워커는 점유된 채**입니다. `connectionTimeout`은 "언제 포기할지"가 아니라 "언제 빨리 포기할지"로 읽어야 합니다. 실무에서는 2~3초가 무난합니다. 요청 예산이 5초라면, 4초를 기다려 커넥션을 얻어도 남은 1초로는 아무것도 못 하기 때문입니다.

같이 봐야 할 기본값이 더 있습니다. 아래 표는 공식 문서와 `HikariConfig` 소스를 기준으로 한 값입니다.

| 설정 | 기본값 | 주의점 |
|---|---|---|
| `maximumPoolSize` | 10 | 인스턴스 수 × 이 값이 DB `max_connections`를 넘지 않아야 함 |
| `minimumIdle` | `maximumPoolSize`와 같음 | 고정 크기 풀이 기본. 작게 두면 트래픽 급증 시 커넥션 생성 지연 |
| `connectionTimeout` | 30초 (최소 250ms) | 250ms 미만은 무시되고 30초로 되돌아감 |
| `validationTimeout` | 5초 | `connectionTimeout`보다 반드시 짧아야 함 |
| `idleTimeout` | 10분 (최소 10초) | `minimumIdle < maximumPoolSize`일 때만 동작 |
| `maxLifetime` | 30분 (최소 30초) | DB·방화벽 idle 끊김 시간보다 몇 초 짧게 |
| `keepaliveTime` | 2분 (최소 30초) | `maxLifetime`보다 짧아야 함. 유휴 커넥션을 주기적으로 검증 |
| `leakDetectionThreshold` | 0 (꺼짐) | 2000ms 이상. 반환 안 된 커넥션의 스택트레이스를 WARN으로 남김 |

`minimumIdle`이 `maximumPoolSize`와 같다는 점은 자주 놓칩니다. HikariCP의 기본은 "10개를 유지하는 동적 풀"이 아니라 **"10개 고정 풀"** 입니다. 그래서 `idleTimeout`을 아무리 짧게 잡아도, 두 값이 같으면 유휴 커넥션이 줄지 않습니다.

`maxLifetime`은 DB 쪽 끊김 시간과 함께 봐야 합니다. 클라우드 LB의 유휴 연결 정리(예: 350초), MySQL의 `wait_timeout`, PostgreSQL 앞단의 PgBouncer 설정이 커넥션을 먼저 끊으면, 풀은 죽은 커넥션을 들고 있다가 첫 쿼리에서 실패합니다. `maxLifetime`을 그 시간보다 몇 초 짧게 두면 풀이 먼저 교체합니다.

### 1.4 pgJDBC — socketTimeout 0이 가장 위험하다

JDBC 드라이버는 커넥션 풀 아래, 데이터베이스 바로 위에 있습니다. 여기서 무제한 대기가 걸리면 위의 모든 타임아웃이 무력해집니다.

| pgJDBC 속성 | 기본값 | 의미 |
|---|---|---|
| `connectTimeout` | 10초 | 소켓 연결 수립 제한 |
| `socketTimeout` | **0 (무제한)** | 소켓 읽기 제한. 네트워크 단절·좀비 쿼리에서 영원히 대기 |
| `cancelSignalTimeout` | 10초 | 취소 요청 자체의 연결·읽기 제한 |
| `loginTimeout` | 0 (무제한) | `DriverManager` 수준 연결 대기 |

`socketTimeout`이 0이면, 서버가 응답을 보내지 않는 한 애플리케이션은 계속 기다립니다. 방화벽이 조용히 연결을 끊은 경우(TCP half-open)가 대표적입니다. 요청은 보냈는데 응답이 오지 않고, 소켓은 닫히지도 않습니다. 이 상태에서 워커와 커넥션이 함께 묶입니다. **운영 환경에서 `socketTimeout`을 지정하지 않는 것은 선택이 아니라 사고 대기입니다.**

`socketTimeout`은 초 단위입니다. URL 파라미터로 넣는 것이 가장 확실합니다.

```text
jdbc:postgresql://db.internal:5432/app
  ?connectTimeout=2
  &socketTimeout=5
  &tcpKeepAlive=true
  &ApplicationName=order-api
```

`ApplicationName`을 넣어 두면 `pg_stat_activity`에서 어느 애플리케이션이 어떤 쿼리를 잡고 있는지 바로 보입니다. 장애 때 이 한 줄이 조사 시간을 크게 줄입니다.

## 2. PostgreSQL 쪽 타임아웃은 전부 꺼져 있다

서버 설정도 기본이 전부 비활성입니다. 뜻이 각각 다르므로 하나씩 봐야 합니다.

| 설정 | 기본값 | 언제 끊는가 |
|---|---|---|
| `statement_timeout` | 0 | 한 문장이 서버에 도착한 뒤 완료될 때까지의 시간 |
| `lock_timeout` | 0 | 락 획득을 기다리는 시간. 시도마다 따로 적용 |
| `idle_in_transaction_session_timeout` | 0 | 트랜잭션은 열려 있는데 쿼리를 보내지 않는 시간 |
| `transaction_timeout` (PG 17+) | 0 | 트랜잭션 전체(암시적 트랜잭션 포함)의 길이 |

`transaction_timeout`에는 문서에 명시된 함정이 있습니다. **이 값이 `statement_timeout`이나 `idle_in_transaction_session_timeout`보다 짧거나 같으면, 더 긴 쪽이 무시됩니다.** 트랜잭션 타임아웃을 500ms로 두고 statement 타임아웃을 2초로 두면, 실제로는 500ms에서 트랜잭션이 끊깁니다. 계층을 세울 때 순서를 반드시 지켜야 합니다.

권장 순서는 이렇습니다.

```text
lock_timeout (300ms)  <  statement_timeout (1s)  <  transaction_timeout (3s)  <  socketTimeout (5s)
```

`socketTimeout`을 가장 바깥에 두는 이유는, 그보다 안쪽 타임아웃이 먼저 걸려야 서버가 정상적으로 오류를 돌려주고 커넥션이 재사용 가능한 상태로 남기 때문입니다. 소켓이 먼저 끊기면 그 커넥션은 버려야 합니다.

설정은 세 곳에 둘 수 있고, 목적이 다릅니다.

```sql
-- 1) 서버 전체: 모든 세션에 적용. 분석 쿼리·배치까지 끊기므로 신중히
ALTER SYSTEM SET statement_timeout = '5s';

-- 2) 역할 단위: 애플리케이션 계정에만 적용. 가장 무난한 기본값
ALTER ROLE order_app SET statement_timeout = '1s';
ALTER ROLE order_app SET lock_timeout = '300ms';
ALTER ROLE order_app SET idle_in_transaction_session_timeout = '30s';
```

세 번째는 트랜잭션 단위입니다. 이게 가장 정확합니다.

```sql
BEGIN;
SET LOCAL lock_timeout = '300ms';
SET LOCAL statement_timeout = '1s';
SET LOCAL idle_in_transaction_session_timeout = '30s';
-- 이 트랜잭션 안의 쿼리만 위 설정으로 실행된다
SELECT ...
COMMIT;   -- 커밋과 동시에 설정이 사라진다
```

`SET LOCAL`은 트랜잭션이 끝날 때 자동으로 되돌아갑니다. 커넥션 풀처럼 커넥션을 재사용하는 환경에서 `SET`을 쓰면, 그 설정이 **다음 요청의 커넥션에 그대로 남습니다.** `SET LOCAL`을 써야 하는 이유가 이것입니다.

Spring에서는 같은 트랜잭션이 보장되는 지점에서 실행해야 합니다.

```java
@Service
class OrderQueryService {

    private final JdbcTemplate jdbc;

    OrderQueryService(JdbcTemplate jdbc) {
        this.jdbc = jdbc;
    }

    @Transactional
    public List<Order> recentOrders(long userId) {
        // 같은 커넥션에서 실행되므로 SET LOCAL이 이 트랜잭션에만 적용된다
        jdbc.execute("SET LOCAL lock_timeout = '300ms'");
        jdbc.execute("SET LOCAL statement_timeout = '1s'");
        jdbc.execute("SET LOCAL idle_in_transaction_session_timeout = '30s'");

        return jdbc.query("SELECT ... FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT 50",
                rowMapper, userId);
    }
}
```

`@Transactional(timeout = 1)`도 방법이지만 의미가 다릅니다. Spring의 트랜잭션 타임아웃은 JDBC `Statement.setQueryTimeout`으로 전달되고, pgJDBC는 그것을 타이머와 취소 요청(`cancelSignalTimeout` 사용)으로 구현합니다. 서버에 `statement_timeout`을 걸어 두는 것과 달리, 취소 요청이 네트워크에서 막히면 효과가 떨어질 수 있습니다. 둘은 대체가 아니라 보완입니다.

## 3. 예산은 위에서 아래로 줄여 나간다

이제 숫자를 정합니다. 순서가 중요합니다. **바깥에서 안으로 내려오면서 남은 예산을 나눠 줍니다.**

먼저 전체 상한을 정합니다. 외부 LB의 30초는 "사용자가 기다려 줄 시간"이 아니라 "최후의 안전망"입니다. 실제 예산은 그보다 훨씬 짧아야 합니다. API 응답 SLO가 p99 300ms라면, 타임아웃 결정 시점은 3~5초면 충분합니다.

```text
LB 30초 ────────────────────────────────── (최종 안전망, 손대지 않음)
  요청 예산 5초 ─────────────────────────── (컨트롤러가 이 안에 끝나야 함)
    DB 작업 1.5초 ─────────────            (statement_timeout 1초 + 여유)
      락 대기 300ms ───
    외부 호출 4.2초 ─────────────────      (connect 500ms + read 1500ms) × 2회 + 백오프 200ms
```

외부 호출 계산에서 재시도가 예산을 어떻게 먹는지 봐야 합니다.

```text
시도 1: connect 0.5초 + read 1.5초 = 2.0초
백오프: 0.2초
시도 2: connect 0.5초 + read 1.5초 = 2.0초
────────────────────────────────────
최악 4.2초
```

재시도를 2회로 늘리면 최악 6.4초가 되어 5초 예산을 넘습니다. 그러면 LB가 먼저 끊고, 앱은 끊긴 요청을 계속 처리합니다. **재시도 횟수는 예산에서 역산해야 합니다.** 재시도가 필요하면 개별 타임아웃을 줄이거나, 재시도에 전체 데드라인을 걸어 남은 시간이 없으면 시도하지 않아야 합니다.

```java
// 남은 예산을 넘겨주는 형태. 시간이 없으면 재시도하지 않는다
Instant deadline = Instant.now().plusMillis(4200);

for (int attempt = 1; attempt <= 2; attempt++) {
    Duration remaining = Duration.between(Instant.now(), deadline);
    if (remaining.isNegative() || remaining.isZero()) {
        throw new DeadlineExceededException("inventory call budget exhausted");
    }
    try {
        return callInventory(remaining);   // remaining을 read timeout으로 사용
    } catch (ResourceAccessException e) {
        if (attempt == 2) throw e;
        sleep(jitter(200));
    }
}
```

핵심은 **재시도 전체가 하나의 데드라인을 공유한다**는 것입니다. 시도마다 새 타임아웃을 주면, 재시도는 예산을 지키는 장치가 아니라 예산을 늘리는 장치가 됩니다.

이 예산을 설정 파일 한 곳에 모아 두면, 계층 사이의 순서가 깨졌을 때 리뷰에서 바로 보입니다.

```yaml
server:
  tomcat:
    threads:
      max: 200
      min-spare: 20
    accept-count: 100
    connection-timeout: 20s

spring:
  http:
    clients:
      connect-timeout: 500ms
      read-timeout: 1500ms
  datasource:
    url: jdbc:postgresql://db.internal:5432/app?connectTimeout=2&socketTimeout=5&tcpKeepAlive=true&ApplicationName=order-api
    hikari:
      maximum-pool-size: 10
      minimum-idle: 10          # 기본값과 같다. 고정 풀
      connection-timeout: 2s    # 기본 30초 → 2초
      validation-timeout: 1s    # connectionTimeout보다 짧게
      idle-timeout: 10m
      max-lifetime: 28m         # DB·LB idle 끊김보다 짧게
      keepalive-time: 2m
      leak-detection-threshold: 5s
```

`leak-detection-threshold`를 켜면 커넥션을 빌린 지 그 시간이 지나도록 반환하지 않은 코드의 스택트레이스가 WARN으로 찍힙니다. 오버헤드는 크지 않지만, 운영에서 5초짜리 임계값이면 정상적으로 오래 걸리는 배치가 걸릴 수 있으니, 배치용 데이터소스는 따로 두거나 값을 늘리세요.

## 4. 풀 크기는 감이 아니라 계산이다

이제 커넥션 풀입니다. 흔한 실수가 "트래픽이 늘었으니 풀을 키우자"입니다. 커넥션은 공짜 자원이 아닙니다. 각 커넥션은 DB 서버의 프로세스(또는 백엔드 슬롯)이고, 메모리와 컨텍스트 스위칭 비용을 씁니다.

### 4.1 공식

PostgreSQL 위키의 고전 공식이 지금도 출발점으로 쓸 만합니다.

```text
connections = (물리 코어 수 × 2) + effective_spindle_count
```

- **물리 코어 수**입니다. 하이퍼스레딩으로 보이는 논리 코어가 아닙니다. 4코어 8스레드 서버면 4입니다.
- **effective spindle count**는 동시에 처리할 수 있는 디스크 수입니다. SSD 한 개면 1, RAID면 그만큼. NVMe·캐시 히트가 높은 환경에서는 0~1로 보는 편이 낫습니다.
- 이 공식은 **DB 서버 기준**입니다. 앱 서버가 DB보다 훨씬 크다면 더 작은 쪽, 즉 DB의 코어 수로 계산합니다.

4코어 DB, SSD라면 `(4 × 2) + 1 = 9`입니다. 10개면 충분합니다. 그런데 대부분의 시스템에 50~100개가 설정되어 있습니다. 이 숫자가 나쁜 이유는 단순합니다.

- 커넥션 100개가 동시에 쿼리를 보내면 DB 코어 4개가 25배로 경합합니다. 컨텍스트 스위칭과 락 경합이 늘고, 처리량은 오히려 떨어집니다.
- 앱 입장에서는 "동시에 100개를 처리한다"는 착각이 생깁니다. 실제 처리량은 코어가 정합니다.
- 장애가 났을 때 복구가 느립니다. 100개 커넥션이 모두 같은 느린 쿼리를 잡고 있으면, 정상 쿼리도 들어갈 자리가 없습니다.

HikariCP 문서의 표현이 정확합니다. **"작은 풀에, 커넥션을 기다리는 스레드가 가득 찬 상태"** 가 목표입니다. 커넥션은 대기실이 아니라 작업대입니다. 작업대가 4개면 일꾼 100명이 줄을 서는 게 정상이고, 그 줄이 짧아야 처리량이 나옵니다.

### 4.2 인스턴스 수를 곱해야 한다

쿠버네티스에서 Pod 10개, 각 `maximumPoolSize=20`이면 DB에는 최대 **200개** 커넥션이 붙습니다. PostgreSQL `max_connections`가 100인 서버라면, 이미 100개를 넘겨서 새 커넥션은 `FATAL: sorry, too many clients already`로 실패합니다.

계산식은 이렇습니다.

```text
배포 인스턴스 수 × maximumPoolSize  <  DB max_connections − 관리용 여유
```

롤링 업데이트를 잊으면 안 됩니다. `maxSurge: 25%`로 10개를 12개까지 늘린다면, 12 × 10 = 120으로 계산해야 합니다. 여유는 마이그레이션·모니터링·운영자 접속 몫으로 10~20% 남겨 둡니다.

풀을 늘리는 대신 인스턴스를 늘리는 선택이 더 나은 경우가 많습니다. 같은 20개 커넥션으로 Pod 2개가 각각 10개를 쓰면, 장애 격리도 되고 롤링 배포도 됩니다.

### 4.3 Pool-locking — 한 요청이 커넥션을 두 개 잡을 때

풀 크기가 작으면 드물게 교착이 생깁니다. 한 스레드가 커넥션을 잡은 채 **또 다른 커넥션**을 필요로 하는 구조입니다. 예를 들어 바깥 트랜잭션이 열린 상태에서 `REQUIRES_NEW`로 새 트랜잭션을 시작하거나, 트랜잭션 안에서 별도 `DataSource`로 배치를 호출하는 경우입니다.

HikariCP 문서가 제시하는 최소 크기 공식이 있습니다.

```text
pool_size = Tn × (Cm − 1) + 1

Tn = 최대 동시 스레드 수
Cm = 한 스레드가 동시에 잡는 최대 커넥션 수
```

스레드 200개, 커넥션 2개라면 `200 × 1 + 1 = 201`입니다. 현실적인 풀 크기가 아닙니다. 이 계산이 201로 나오면 답은 "풀을 201로 늘려라"가 아니라 **"요청 하나가 커넥션 두 개를 잡는 구조를 고쳐라"** 입니다. 대부분은 트랜잭션 경계를 잘못 잡았거나, 같은 트랜잭션 안에서 다른 커넥션을 쓰고 있는 경우입니다.

### 4.4 가상 스레드를 켜면 풀이 그대로 드러난다

`spring.threads.virtual.enabled: true`를 켜면 Tomcat 워커 제한이 사라집니다. 요청마다 가상 스레드가 생기고, 블로킹 중에는 캐리어 스레드를 놓아 줍니다. "스레드 고갈" 문제가 사라지는 것처럼 보입니다.

하지만 DB 커넥션은 여전히 10개입니다. 바뀌는 것은 **대기하는 주체**입니다. 플랫폼 스레드 200개가 막히던 자리에서, 가상 스레드 수천 개가 커넥션을 기다립니다. 풀 대기열이 무한정 길어지고, 각 요청의 대기 시간이 늘고, 메모리 사용량이 늘어납니다. 장애 양상은 "처리량이 0"에서 "모든 요청이 3초 뒤 타임아웃"으로 바뀔 뿐입니다.

그래서 가상 스레드를 켤 때는 풀 앞에 **명시적인 배압**을 둡니다. 세마포어로 동시 DB 작업 수를 제한하고, 대기 시간에도 타임아웃을 걸어 빨리 실패하게 만드는 것입니다.

```java
private final Semaphore dbPermits = new Semaphore(10);

public List<Order> find(long userId) throws InterruptedException {
    if (!dbPermits.tryAcquire(500, TimeUnit.MILLISECONDS)) {
        throw new DbBusyException("db permits exhausted");
    }
    try {
        return repository.findRecent(userId);
    } finally {
        dbPermits.release();
    }
}
```

가상 스레드 이야기는 [Spring Boot 4 가상 스레드 글](/posts/spring-boot-4-virtual-threads/)에서 더 자세히 다뤘습니다. 결론은 같습니다. **가상 스레드는 스레드 문제를 풀지, 커넥션이라는 실제 자원 문제를 풀지 않습니다.**

## 5. 고갈과 연쇄 장애는 이렇게 번진다

타임아웃이 없을 때와 있을 때의 차이를 그림으로 보면 분명합니다. 먼저 타임아웃이 없을 때입니다.

```mermaid
flowchart TB
  A["느린 쿼리 1건<br/>인덱스 누락 · 10초"] --> B["커넥션을 잡은 워커가 10초 블록<br/>statement_timeout 없음"]
  B --> C["가용 워커 감소<br/>200 → 50 → 10"]
  C --> D["accept-count 100 큐 포화<br/>새 연결은 OS 백로그에서 대기"]
  D --> E["LB 30초 초과<br/>504 Gateway Timeout"]
  E --> F["클라이언트 · 게이트웨이 재시도<br/>들어오는 부하 2~3배"]
  F --> G["커넥션 풀 대기 심화<br/>connectionTimeout 30초까지"]
  G --> B
```

한 줄짜리 느린 쿼리가 전체 서비스를 멈춥니다. 주목할 점은 **아무 계층도 "실패"하지 않는다**는 것입니다. 모두 "기다리는 중"입니다. 그래서 로그에 예외가 없고, 대시보드에는 504만 보입니다.

이제 같은 상황에서 타임아웃이 걸려 있을 때입니다.

```mermaid
flowchart TB
  A["느린 쿼리 1건<br/>statement_timeout 1초 도달"] --> B["PostgreSQL이 쿼리 중단<br/>SQLSTATE 57014 query_canceled"]
  B --> C["pgJDBC가 예외로 반환<br/>커넥션은 풀로 복귀"]
  C --> D["워커 즉시 반납<br/>대기하는 요청 없음"]
  D --> E["호출자는 1초 안에 5xx 또는 폴백"]
  E --> F["실패가 한 요청에 갇힘<br/>나머지 199개는 정상 처리"]
```

같은 장애인데 결과가 다릅니다. 첫 번째는 p99가 12초가 되고, 두 번째는 p99가 1.1초가 되며 에러율이 0.1%에서 멈춥니다. **타임아웃은 장애를 없애지 않고, 장애의 크기를 정합니다.**

여기서 하나 더. `statement_timeout`으로 끊기면 트랜잭션은 aborted 상태가 됩니다. 같은 트랜잭션에서 다음 쿼리를 실행하면 `current transaction is aborted` 오류가 납니다. 예외를 잡아서 삼키고 계속 진행하지 말고, 트랜잭션을 롤백하고 재시도 여부를 결정해야 합니다. 재시도는 멱등한 작업에만 하고, [멱등성 키 설계](/posts/idempotency-key-design/)의 기준을 따르세요.

## 6. 무엇을 봐야 하는지 — 관측 지표

타임아웃을 걸었다면 그 타임아웃이 실제로 도는지 봐야 합니다. Micrometer 기준으로 다음 네 개면 대부분의 상황이 설명됩니다.

| 지표 | 의미 | 이상 신호 |
|---|---|---|
| `hikaricp.connections.pending` | 커넥션을 기다리는 스레드 수 | 0이 아닌 값이 지속되면 풀 부족 |
| `hikaricp.connections.timeout` | `connectionTimeout`으로 실패한 횟수 | 1 이상이면 즉시 조사 |
| `tomcat.threads.busy` | 사용 중인 워커 수 | `config.max`에 붙어 있으면 고갈 |
| `hikaricp.connections.active` | 사용 중인 커넥션 수 | `maximumPoolSize`에 붙어 있으면 포화 |

`hikaricp.connections.pending`이 0에서 움직이기 시작하면, 사용자는 아직 느리다고 느끼지 않지만 이미 풀이 포화된 상태입니다. 이 지표가 조기 경보다.

로그에서는 다음 문자열을 찾으세요.

```text
HikariPool-1 - Connection is not available, request timed out after 2000ms
```

이 로그가 찍혔다는 것은 요청이 **커넥션을 얻지도 못했다**는 뜻입니다. 쿼리가 느린 것이 아니라 풀이 꽉 찼다는 뜻이므로, 조사 방향이 다릅니다.

DB 쪽은 이렇게 봅니다.

```sql
-- 지금 오래 도는 쿼리와 그 세션
SELECT pid, application_name, state,
       now() - query_start AS running,
       wait_event_type, wait_event,
       left(query, 120) AS query
FROM pg_stat_activity
WHERE state <> 'idle'
ORDER BY running DESC
LIMIT 20;

-- 트랜잭션만 열고 놀고 있는 세션 (idle_in_transaction_session_timeout 대상)
SELECT pid, application_name, now() - state_change AS idle_for
FROM pg_stat_activity
WHERE state = 'idle in transaction'
ORDER BY idle_for DESC;

-- 락 대기 사슬
SELECT pid, pg_blocking_pids(pid) AS blockers, left(query, 80)
FROM pg_stat_activity
WHERE cardinality(pg_blocking_pids(pid)) > 0;
```

마지막으로 p99와 타임아웃 값을 나란히 놓고 봅니다. p99가 타임아웃의 50%를 넘으면 여유가 없는 것입니다. 부하가 조금만 늘어도 타임아웃이 터지고, 사용자는 에러를 봅니다.

## 7. 순서대로 적용하는 체크리스트

지금 운영 중인 서비스에 적용한다면 이 순서가 안전합니다.

1. **현재 값을 전부 적는다.** `server.tomcat.*`, `spring.http.clients.*`, Hikari, JDBC URL, `SHOW ALL`로 본 PostgreSQL 설정. 기본값에 맡긴 항목을 먼저 찾습니다.
2. **가장 안쪽부터 건다.** `lock_timeout` → `statement_timeout` → `transaction_timeout` → `socketTimeout`. 순서를 어기면 바깥쪽이 무시됩니다.
3. **pgJDBC `socketTimeout`을 반드시 지정한다.** 0(무제한)인 채로 두지 않습니다. 초 단위입니다.
4. **Hikari `connectionTimeout`을 2~3초로 줄인다.** 요청 예산보다 짧아야 합니다.
5. **Spring HTTP 클라이언트 타임아웃을 설정한다.** 버전에 맞는 키(`spring.http.clients.*`)를 쓰고, 실제 선택된 factory를 로그로 확인합니다.
6. **재시도에 전체 데드라인을 건다.** 시도 횟수 × 개별 타임아웃이 요청 예산을 넘지 않게 계산합니다.
7. **풀 크기를 코어 수로 다시 계산한다.** `인스턴스 수 × maximumPoolSize < max_connections × 0.8`을 확인합니다.
8. **`leakDetectionThreshold`를 켠다.** 처음에는 5초, 배치가 섞여 있으면 데이터소스를 분리합니다.
9. **관측 지표 네 개를 대시보드에 올린다.** `pending`, `timeout`, `busy`, `active`.
10. **부하 테스트로 검증한다.** 느린 쿼리를 일부러 넣고, 에러율과 p99가 어디서 멈추는지 확인합니다. 타임아웃이 동작하면 에러율이 올라가고 p99는 고정됩니다. 그게 정상입니다.

## 마무리

타임아웃은 성능 설정이 아니라 **실패의 모양을 정하는 설계**입니다. 타임아웃이 없는 시스템은 실패하지 않는 대신, 느려지고, 자원을 붙잡고, 결국 전체가 멈춥니다. 반대로 계층마다 예산이 있으면, 느린 쿼리 하나는 그 요청 하나를 실패시키고 끝납니다.

정리하면 세 문장입니다.

- **안쪽 타임아웃은 바깥쪽보다 짧게.** 잊기 쉬운 것은 DB(전부 0)와 JDBC `socketTimeout`(0)입니다.
- **재시도는 데드라인을 공유하게.** 아니라면 재시도가 부하 증폭기가 됩니다.
- **풀은 작게, 대기는 짧게.** 커넥션 수는 코어 수와 DB 한계로 정해지고, 트래픽으로 정해지지 않습니다.

이 세 가지를 갖추면, 다음 장애는 "서비스 전체가 12초 동안 죽는" 사건이 아니라 "일부 요청이 1초 만에 실패하는" 알림으로 끝납니다.
