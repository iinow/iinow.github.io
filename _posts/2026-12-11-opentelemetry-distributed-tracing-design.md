---
layout: post
title: "OpenTelemetry 분산 추적 실무 설계 — Spring Boot 4, 비동기·Kafka 전파, Tail Sampling까지"
summary: "장애 난 날에만 trace가 없다. Spring Boot 기본 샘플링 10%가 남기는 것, @Async를 넘는 순간 사라지는 traceId, Kafka 토픽에서 새로 시작되는 trace, 그리고 헤드 샘플링 대신 Collector에서 꼬리를 자르는 설계를 코드와 설정으로 정리합니다."
image: /img/og/opentelemetry-distributed-tracing-design.png
image_alt: "OpenTelemetry 분산 추적 실무 설계 — Spring Boot 4, 비동기·Kafka 전파, Tail Sampling까지"
category: 개발
lang: ko
ref: opentelemetry-distributed-tracing-design
---

<dl class="facts">
  <div><dt>기본 샘플링</dt><dd>10<small>%</small></dd></div>
  <div><dt>traceparent</dt><dd>55<small>자</small></dd></div>
  <div><dt>Kafka 전파</dt><dd>기본 꺼짐</dd></div>
  <div><dt>tail 결정 대기</dt><dd>30<small>초</small></dd></div>
</dl>

## "trace가 필요한 날에만 없다"

장애 대응 중에 트레이스 백엔드를 엽니다. 최근 30분, 에러가 난 서비스. 결과는 둘 중 하나입니다. 아무것도 안 나오거나, 나오긴 하는데 **성공한 요청만** 나옵니다.

첫 번째는 샘플링 때문입니다. Spring Boot의 `management.tracing.sampling.probability` 기본값은 `0.1`입니다. 요청 10건 중 1건만 저장됩니다. 두 번째는 산수입니다. 에러율 1%인 시스템에서 10% 샘플링을 하면, 1,000건 중 저장되는 100건 안에 에러는 평균 1건입니다. 그리고 그 1건이 하필 우리가 찾는 그 주문이라는 보장은 없습니다. **비율 샘플링은 에러를 성공과 같은 비율로 버립니다.**

여기에 두 가지가 더 얹힙니다. `@Async`로 넘어간 순간 로그에서 traceId가 사라지고, Kafka 토픽을 건너면 컨슈머가 완전히 새 trace를 시작합니다. 셋 다 설정 한 줄로 고칠 수 있는 문제인데, 그 한 줄이 기본값으로 꺼져 있거나(전파), 반대로 켜져 있어서(10% 샘플링) 생깁니다.

이 글은 W3C Trace Context가 실제로 무엇을 나르는지부터, Spring Boot 4.0의 새 OTel 스타터에서 무엇이 자동이고 무엇이 아닌지, 스레드와 토픽 경계에서 컨텍스트를 붙잡는 방법, 그리고 헤드 샘플링 대신 Collector에서 꼬리를 자르는 구조까지 다룹니다. 중간중간 "이건 공식 문서와 다르다" 싶은 부분은 소스와 이슈로 확인해 정리했습니다.

앞선 글과 이어집니다. 이 글의 진단 순서는 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)에서 시작한 장애 추적의 연장이고, span을 잃지 않는 종료 순서는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/), 발행 시점이 요청과 분리되는 구조는 [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/), 재시도·DLT에서 trace가 어떻게 끊기는지는 [Kafka 컨슈머 재시도와 DLQ 실무 설계](/posts/kafka-consumer-retry-dlq-design/)에 있습니다.

## 1. trace는 요청이 아니라 계약이다

분산 추적이 동작하는 이유는 서비스들이 서로를 믿기 때문이 아니라, **헤더 하나에 적힌 규칙을 모두가 같이 지키기** 때문입니다. 그 규칙이 W3C Trace Context이고, 실제로 오가는 문자열은 `traceparent` 한 줄입니다.

```
traceparent: 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01
tracestate:  rojo=1,congo=2
```

`traceparent`는 하이픈으로 나뉜 네 필드이고, version이 `00`일 때 **정확히 55자**입니다. 길이가 고정폭이라는 점이 중요합니다. 32자리 trace-id가 16자리로 줄어드는 순간 다른 시스템은 그 요청을 다른 trace로 봅니다.

| 필드 | 길이 | 위 예시 | 의미 |
|---|---|---|---|
| version | 2 hex | `00` | 현재 `00`. `ff`는 금지된 값 |
| trace-id | 32 hex | `4bf92f35…e4736` | 16바이트. 전 구간에서 **불변**. all-zero 금지 |
| parent-id | 16 hex | `00f067aa0ba902b7` | 8바이트. **호출한 쪽의 span id** |
| trace-flags | 2 hex | `01` | bit0 = sampled. 나머지 6비트는 예약 |

여기서 가장 많이 오해하는 것이 `parent-id`입니다. 이름은 parent지만, 실제로는 "나를 호출한 span의 id"입니다. 그래서 A → B → C로 갈 때 trace-id는 그대로이고, B가 C에게 보내는 `parent-id`는 **B 자신의 span id**입니다. 트리 구조가 헤더 안에 접혀 있는 셈입니다.

`trace-flags`의 bit0이 샘플링 결정입니다. `01`이면 저장, `00`이면 버립니다. 나머지 비트는 예약이라 건드리면 안 되고, 그래서 `00`인지 `01`인지가 아니라 **`flags & 0x01`** 로 판정해야 합니다.

`tracestate`는 공급업체별 불투명 키-값 쌍입니다. `rojo=1,congo=2`처럼 쉼표로 이어 붙이고, 최대 32개, 키는 소문자입니다. 이 필드는 **전파 중간자가 값을 바꿔도 되는 유일한 자리**입니다. 그래서 샘플링 결정이나 확률 임계값 같은 "다음 홉에게 전하고 싶은 판단"이 여기에 실립니다. OpenTelemetry도 확률 샘플링 정보를 `tracestate`에 실어 보내는 방향으로 가고 있고, Collector의 tail sampling에도 `tracestate`를 읽고 다시 쓰는 기능이 있습니다.

```mermaid
sequenceDiagram
    participant C as 클라이언트
    participant G as gateway
    participant O as order-service
    participant S as inventory-service
    C->>G: traceparent 00-4bf9…-00f067aa0ba902b7-01
    Note over G: trace_id 4bf9… 유지, 내 span_id 발급
    G->>O: traceparent 00-4bf9…-7d3e9a1c4b2f8065-01
    O->>O: 비즈니스 로직 span, DB span
    O->>S: traceparent 00-4bf9…-9b1d2f3a4c5e6d70-01
    Note over O,S: trace_id 불변, parent_id 만 바뀐다
    S-->>O: 응답
    Note over C,S: 한 요청 = 한 trace_id, 트리는 parent_id 로 복원된다
```

### 1.1 B3와의 차이, 그리고 마이그레이션

B3는 Zipkin이 만든 형식이고, Spring Cloud Sleuth를 쓰던 서비스는 대부분 B3입니다. W3C와 결정적으로 다른 점이 셋 있습니다.

| | W3C | B3 single | B3 multi |
|---|---|---|---|
| 헤더 | `traceparent` + `tracestate` | `b3` 하나 | `X-B3-TraceId` 등 5개 |
| trace-id 폭 | 32 hex 고정 | 16 또는 32 hex | 좌동 |
| 샘플 결정 | flags bit0 | `b3`의 3번째 필드 | `X-B3-Sampled` |
| 디버그 | 별도 규약 없음 | `d` | `X-B3-Flags: 1` |
| 표준 | W3C Recommendation | 사실상 표준 | 사실상 표준 |

Spring Boot는 이미 하이브리드입니다. 기본값이 `consume=[w3c, b3, b3-multi]`, `produce=[w3c]`입니다. 즉 **B3로 오는 요청은 이미 읽습니다.** 문제는 반대 방향입니다. B3만 읽는 옛 서비스에 W3C만 내보내면 그 지점에서 trace가 끊깁니다. 전환기에는 둘 다 내보냅니다.

```yaml
management:
  tracing:
    propagation:
      produce: w3c,b3      # 기본값은 w3c 하나
      consume: w3c,b3,b3-multi
```

주의할 점이 하나 있습니다. B3의 trace-id는 64비트라 16자리일 수 있고, W3C는 32자리 고정입니다. 변환하면 앞이 0으로 채워집니다. 같은 trace인데 로그에는 `791aa50f3059ad66`, 백엔드에는 `0000000000000000791aa50f3059ad66`로 보입니다. 전환 중에 trace_id 문자열을 조인 키로 쓰면 안 되고, 업무 키(주문 번호, 요청 id)를 함께 남겨야 합니다. 이 함정은 Micrometer 이슈 #417에서도 그대로 확인됩니다.

## 2. Spring Boot 4.0 — 스타터가 해 주는 것과 안 해 주는 것

Spring Boot 4.0(2025-11-20 GA)에서 `spring-boot-starter-opentelemetry`가 생겼습니다. 이 스타터 하나에 `micrometer-tracing-bridge-otel`(Observation → OTel API 어댑터), OTel SDK, OTLP span exporter, `micrometer-registry-otlp`가 함께 들어옵니다. start.spring.io에서 "OpenTelemetry"를 고르면 이게 붙습니다.

정리부터 하면 이렇습니다. **trace는 endpoint를 넣어야 나가고, metric은 안 넣어도 나갑니다. 로그는 endpoint를 넣어도 appender를 달아야 나갑니다.** 이 비대칭이 4.0에서 가장 헷갈리는 부분입니다.

| 속성 | 기본값 | 메모 |
|---|---|---|
| `management.opentelemetry.tracing.export.otlp.endpoint` | 없음 | **전체 URL**. `/v1/traces` 포함. 없으면 trace를 안 보낸다 |
| `…tracing.export.otlp.transport` | `http` | http/protobuf. `grpc` 선택 가능. HTTP/JSON은 SDK 미지원 |
| `…tracing.export.otlp.compression` | `none` | `gzip` 권장 |
| `…tracing.export.otlp.connect-timeout` / `timeout` | 10s / 10s | |
| `…tracing.export.schedule-delay` | 5s | 배치 주기 |
| `…tracing.export.max-batch-size` / `max-queue-size` | 512 / 2048 | **큐가 차면 span을 버린다** |
| `…tracing.export.timeout` | 30s | 배치 하나의 최대 전송 시간 |
| `…tracing.export.include-unsampled` | false | 샘플링 안 된 span도 내보낼지 |
| `management.tracing.sampling.probability` | `0.1` | 헤드 샘플링 비율 |
| `management.opentelemetry.tracing.sampler` | `parent-based-trace-id-ratio` | **4.1부터**. 4.0에는 이 속성이 없다 |
| `management.otlp.metrics.export.url` | null → `localhost:4318/v1/metrics` | 메트릭은 별도 속성 |

### 2.1 함정 1 — 메트릭은 설정하지 않아도 나간다

스타터에 `micrometer-registry-otlp`가 들어 있어 `OtlpMeterRegistry`가 자동 구성됩니다. `management.otlp.metrics.export.url`의 기본값은 null인데, null이면 Micrometer의 `OtlpConfig.url` 기본값 `http://localhost:4318/v1/metrics`가 쓰입니다. 결과적으로 **아무 설정을 하지 않아도 5초마다 localhost:4318로 POST를 시도합니다.**

이건 4.0에서 새로 생긴 동작이 아니라 Micrometer의 오래된 기본값입니다. 그런데 3.x에서는 `micrometer-registry-otlp`를 직접 넣어야 했으니 드러나지 않았고, 4.0에서는 스타터가 넣어 주니 드러납니다. Prometheus로 긁기만 하던 애플리케이션을 4.0으로 올리면, 로그에 `Failed to publish metrics to OTLP receiver`가 조용히 쌓이기 시작합니다. 요청 처리는 멀쩡하니 아무도 모릅니다.

```yaml
management:
  otlp:
    metrics:
      export:
        enabled: false     # OTLP 메트릭이 필요 없다면 명시적으로 끈다
```

### 2.2 함정 2 — 로그는 인프라만 있고 appender가 없다

4.0은 OTLP 로그 exporter를 자동 구성합니다. `management.opentelemetry.logging.export.otlp.endpoint`도 생겼습니다. 그런데 **Logback/Log4j2에 appender를 꽂아 주지는 않습니다.** 공식 블로그가 이 점을 명시합니다. 인프라는 있는데 로그를 밀어 넣는 사람이 없는 상태라, endpoint만 넣고 "왜 로그가 안 보이지"가 됩니다.

필요한 것은 셋입니다. appender 의존성, `logback-spring.xml`, 그리고 `OpenTelemetry` 인스턴스를 appender에 넘겨 주는 빈입니다.

```xml
<!-- src/main/resources/logback-spring.xml -->
<configuration>
    <include resource="org/springframework/boot/logging/logback/base.xml"/>

    <appender name="OTEL"
              class="io.opentelemetry.instrumentation.logback.appender.v1_0.OpenTelemetryAppender"/>

    <root level="INFO">
        <appender-ref ref="CONSOLE"/>
        <appender-ref ref="OTEL"/>
    </root>
</configuration>
```

```java
@Component
class InstallOpenTelemetryAppender implements InitializingBean {

    private final OpenTelemetry openTelemetry;

    InstallOpenTelemetryAppender(OpenTelemetry openTelemetry) {
        this.openTelemetry = openTelemetry;
    }

    @Override
    public void afterPropertiesSet() {
        OpenTelemetryAppender.install(this.openTelemetry);
    }
}
```

의존성은 `io.opentelemetry.instrumentation:opentelemetry-logback-appender-1.0`입니다. 2026-12 기준으로 안정 버전이 없어 `-alpha`가 붙습니다. 알파라 불안하지만, OTel 로그를 쓰려면 이게 유일한 공식 경로입니다.

### 2.3 함정 3 — service.name이 `unknown_service:java`가 된다

OTel 리소스에 서비스 이름이 없으면 SDK가 `unknown_service:java`로 채웁니다. 백엔드에서 모든 서비스가 같은 이름으로 보이니, 대시보드도 알림도 통째로 무의미해집니다. `spring.application.name`이 자동으로 `service.name`이 된다고 가정하지 말고 명시하는 편이 안전합니다.

```yaml
management:
  opentelemetry:
    resource-attributes:
      service.name: order-service
      deployment.environment.name: prod
      service.version: ${build.version:local}
```

`OTEL_RESOURCE_ATTRIBUTES`·`OTEL_SERVICE_NAME` 환경변수도 함께 병합되고, 설정 속성이 우선합니다. 배포 파이프라인이 이미 `service.version`을 주입한다면 그 값을 그대로 쓰세요.

### 2.4 속성 이름이 버전마다 움직였다

이 영역은 릴리스마다 이름이 바뀌어서, 3.x 기준 블로그를 따라 하면 조용히 아무 데도 안 갑니다.

| 버전 | 변화 |
|---|---|
| 3.x | 스타터 없음. `management.otlp.tracing.endpoint`에 전체 URL |
| 4.0 (2025-11-20) | 스타터 등장. `management.opentelemetry.tracing.export.otlp.endpoint`로 이동 |
| 4.1 (2026-06) | `management.opentelemetry.tracing.sampler`, `spring.task.execution.propagate-context`, `OTEL_*` 환경변수 매핑 |
| 4.2 (2026-11) | 공통 `management.opentelemetry.otlp.endpoint`(경로 자동 부착), `management.observations.conventions=open-telemetry`, MDC 키 변경 |

4.0 설정 변경표에는 `management.otlp.tracing.*`가 `management.opentelemetry.tracing.export.otlp.*`로 **대체**된 것으로 정리돼 있습니다. 업그레이드하면서 옛 키를 남겨 뒀다면, 그 키가 실제로 바인딩되는지 한 번 확인하세요. 안 되면 exporter는 오류 없이 기본값(localhost:4318)으로 계속 보냅니다. 추적이 안 되는 게 아니라 **다른 데로 가고 있는** 상태라 더 늦게 발견됩니다.

## 3. 컨텍스트는 네 군데에서 끊긴다

분산 추적이 "안 된다"는 말은 대개 이 네 지점 중 하나입니다. 그리고 네 지점은 서로 다른 이유로 끊기므로, 증상을 보고 어디를 볼지 정해 두면 진단이 빨라집니다.

1. **HTTP 아웃바운드** — 클라이언트가 컨텍스트를 헤더에 싣지 못함
2. **스레드 경계** — `@Async`, 실행기, 가상 스레드로 넘어가며 ThreadLocal 유실
3. **토픽 경계** — Kafka observation이 꺼져 있어 컨슈머가 새 trace 시작
4. **프로세스 종료** — 마지막 배치가 flush되기 전에 JVM이 내려감

```mermaid
flowchart TB
  A["요청 진입"] --> B{"traceparent 헤더가 있나?"}
  B -->|"없음"| B1["새 trace 뿌리 생성"]
  B -->|"있음"| C{"trace-flags 의 bit0 이 1 인가?"}
  C -->|"아니오 00"| C1["여기서도 드롭<br/>parent-based 샘플러"]
  C -->|"예 01"| D["같은 trace_id 로 이어짐"]
  B1 --> D
  D --> E{"스레드를 넘는가?"}
  E -->|"넘음"| F{"propagate-context 나 TaskDecorator 가 있나?"}
  F -->|"없음"| F1["새 뿌리 span<br/>MDC 에 traceId 없음"]
  F -->|"있음"| G["제출 시점 스냅샷 복원"]
  E -->|"안 넘음"| G
  G --> H{"Kafka 를 건너는가?"}
  H -->|"예"| I{"observationEnabled 인가?"}
  I -->|"false 기본값"| I1["컨슈머에서 새 trace 시작"]
  I -->|"true"| J["레코드 헤더로 이어짐"]
  H -->|"아니오"| J
  J --> K["다음 홉, 같은 trace_id"]
  I1 --> L["업무 키로만 연결 가능"]
```

### 3.1 HTTP 아웃바운드 — `new` 하지 마라

Spring Boot는 `RestTemplateBuilder`·`RestClient.Builder`·`WebClient.Builder`에 관측 인프라를 붙여 줍니다. 그래서 규칙은 하나입니다. **클라이언트를 직접 `new` 하지 말고 빌더를 주입받아 만드세요.**

```java
// 컨텍스트가 실리지 않는다
var client = new RestClient("https://payment.example.com");

// 컨텍스트가 실린다
@Service
class PaymentClient {
    private final RestClient client;

    PaymentClient(RestClient.Builder builder) {
        this.client = builder.baseUrl("https://payment.example.com").build();
    }
}
```

`new`로 만든 클라이언트에는 ObservationRegistry가 없으니 `traceparent`가 나가지 않고, 상대 서비스는 새 trace를 시작합니다. 이때 증상은 미묘합니다. **우리 쪽 trace에는 결제 호출 span이 멀쩡히 보이고, 결제 서비스 쪽 trace만 따로 존재합니다.** 두 trace_id가 다르니 하나로 이어 볼 수 없습니다.

`WebClient`를 `WebClient.builder()`로 직접 만들어도 같은 일이 생깁니다. 빌더를 주입받으면 Boot가 `ObservationRegistry`와 전파 설정을 넣어 줍니다. 서드파티 SDK처럼 빌더가 없는 클라이언트는 Micrometer의 `Observation`으로 감싸고 전파를 직접 붙여야 합니다.

### 3.2 trace_id를 응답에 노출하라

분산 추적의 실무 가치는 대시보드보다 **문의 대응**에서 나옵니다. 사용자가 "결제에서 오류 났어요"라고 할 때, 응답 헤더에 trace_id가 있으면 30초 만에 그 요청의 모든 로그를 모을 수 있습니다.

```java
@Component
class TraceIdFilter extends OncePerRequestFilter {

    private final Tracer tracer;

    TraceIdFilter(Tracer tracer) {
        this.tracer = tracer;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                                    FilterChain chain) throws ServletException, IOException {
        var context = this.tracer.currentTraceContext().context();
        response.setHeader("X-Trace-Id", context != null ? context.traceId() : "-");
        chain.doFilter(request, response);
    }
}
```

프론트엔드가 이 헤더를 에러 화면이나 콘솔에 남기면, CS 문의 한 줄에 trace_id가 붙어 옵니다. 다만 이 헤더를 외부에 그대로 노출할 때는 trace_id가 내부 구조를 추측하게 하는 정보인지 한 번은 판단해야 합니다. 추측 불가능한 랜덤 값이라 위험은 낮지만, 노출 정책은 정해 두는 편이 좋습니다.

## 4. 스레드 경계 — `@Async`와 가상 스레드

ThreadLocal은 스레드에 붙은 저장소입니다. 다른 스레드로 작업을 넘기면 새 스레드는 빈 ThreadLocal로 시작합니다. tracing이 ThreadLocal에 컨텍스트를 두므로, `@Async` 안에서는 traceId가 사라지고 새 span은 부모를 잃습니다. 로그 패턴에 `%X{traceId}`를 넣어 뒀다면 그 줄만 비어 보입니다.

### 4.1 Boot 4.1의 한 줄

Spring Boot 4.1에 `spring.task.execution.propagate-context`가 생겼습니다. 기본값은 `false`이고, 켜면 Boot가 자동 구성한 실행기에 `ContextPropagatingTaskDecorator`를 붙입니다.

```yaml
spring:
  task:
    execution:
      propagate-context: true
```

`ContextPropagatingTaskDecorator`는 Spring Framework 6.1부터 있던 클래스고, Micrometer Context Propagation의 `ContextSnapshot`으로 **작업 제출 시점의 ThreadLocal 상태를 캡처해** 실행 스레드에 복원합니다. traceId·spanId·MDC가 함께 따라갑니다.

이 속성을 켰는데도 안 되는 경우가 세 가지 있습니다. 첫째, `io.micrometer:context-propagation`이 클래스패스에 없으면 속성은 바인딩되지만 데코레이터가 등록되지 않습니다(스타터를 쓰면 들어 있습니다). 둘째, 우리가 등록한 ThreadLocal은 스스로 등록되지 않습니다. `ContextRegistry`에 `ThreadLocalAccessor`를 등록해야 스냅샷에 포함됩니다. 셋째, 실행기를 직접 빈으로 선언해 Boot의 자동 구성을 껐다면 이 속성은 아무 일도 하지 않습니다.

### 4.2 직접 만든 실행기에는 데코레이터를 등록한다

자체 `ThreadPoolTaskExecutor`를 쓰거나 `@Async("customExecutor")`처럼 이름을 지정했다면, `TaskDecorator` 빈을 등록하면 됩니다. Boot가 `TaskDecorator` 빈을 모아 실행기에 넣습니다. 4.1.1부터는 우리가 만든 데코레이터와 전파 데코레이터를 하나로 합쳐 주므로(`CompositeTaskDecorator`) 둘 다 유지됩니다.

```java
@Configuration(proxyBeanMethods = false)
class AsyncConfig {

    @Bean
    TaskDecorator contextPropagatingTaskDecorator() {
        return new ContextPropagatingTaskDecorator();
    }

    @Bean("reportExecutor")
    ThreadPoolTaskExecutor reportExecutor(TaskDecorator decorator) {
        var executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(4);
        executor.setMaxPoolSize(8);
        executor.setQueueCapacity(200);
        executor.setTaskDecorator(decorator);
        executor.setThreadNamePrefix("report-");
        return executor;
    }
}
```

### 4.3 가상 스레드에서도 같은 문제가 그대로 있다

`spring.threads.virtual.enabled=true`를 켜면 Boot는 애플리케이션 실행기를 가상 스레드 기반 `SimpleAsyncTaskExecutor`로 바꿉니다. **가상 스레드는 컨텍스트 전파를 해결해 주지 않습니다.** 새 가상 스레드도 빈 ThreadLocal로 시작합니다. 오히려 ThreadLocal을 값비싸게 쓰던 비용이 사라질 뿐입니다.

다행히 데코레이터는 가상 스레드 실행기에도 builder 단계에서 붙습니다(Boot 4.1 `TaskExecutorConfigurations`의 `SimpleAsyncTaskExecutorBuilder`가 `virtualThreads(true)`와 `taskDecorator(...)`를 함께 받습니다). 그래서 `propagate-context: true`는 가상 스레드에서도 동작합니다.

여기서 기억할 것이 하나 있습니다. 가상 스레드는 수십만 개를 만들 수 있으니, **요청 단위로 스냅샷을 뜨는 비용**도 같이 늘어납니다. 아주 짧은 작업을 대량으로 던지는 구조라면 전파가 오히려 병목이 될 수 있습니다. 스냅샷은 제출 시점의 상태를 복사하는 것이고, 작업이 오래 살아남으면 낡은 traceId를 들고 다닙니다. 이건 버그가 아니라 설계이니, 장수 작업(스케줄러, 배치)에는 전파를 쓰지 말고 별도 trace를 시작하는 편이 맞습니다.

### 4.4 그래도 안 되는 세 가지

- **자기 호출.** 같은 클래스 안에서 `@Async` 메서드를 부르면 프록시를 타지 않아 동기로 실행됩니다. trace가 끊기지 않지만, 비동기도 아닙니다.
- **`CompletableFuture.supplyAsync(fn)`.** 실행기를 넘기지 않으면 `ForkJoinPool.commonPool`을 씁니다. 데코레이터가 없으니 전파되지 않습니다. 항상 두 번째 인자로 실행기를 넘기세요.
- **`new Thread(...)`, `Executors.newFixedThreadPool(...)`, `parallelStream()`.** 모두 Boot의 실행기를 거치지 않습니다.

## 5. Kafka — 토픽을 건너면 trace가 새로 시작된다

가장 흔한 원인이고, 가장 늦게 발견됩니다. Spring Kafka의 observation은 **기본값이 꺼져 있습니다.** `KafkaTemplate`도, 리스너 컨테이너도 마찬가지입니다.

```yaml
spring:
  kafka:
    template:
      observation-enabled: true
    listener:
      observation-enabled: true
```

```java
@Bean
ConcurrentKafkaListenerContainerFactory<String, OrderEvent> orderListenerFactory(
        ConsumerFactory<String, OrderEvent> cf) {
    var factory = new ConcurrentKafkaListenerContainerFactory<String, OrderEvent>();
    factory.setConsumerFactory(cf);
    factory.getContainerProperties().setObservationEnabled(true);
    return factory;
}
```

켜면 이렇게 동작합니다. `KafkaTemplate`이 발행할 때 observation을 열고, Micrometer Tracing이 **레코드 헤더에 `traceparent`를 주입**합니다. 컨슈머는 헤더에서 컨텍스트를 추출해 같은 trace_id의 자식 span을 만듭니다. 프로듀서 쪽 span은 `send` observation이고, 컨슈머 쪽은 listener observation입니다. 이 둘이 이어져야 "HTTP 요청 → 토픽 → 컨슈머 → DB"가 한 줄로 보입니다.

알아 둘 것이 셋 있습니다.

- **프로듀서 span은 ack까지입니다.** 스프링 카프카는 프로듀서 콜백에서 observation을 닫습니다. 그래서 `linger.ms`, `acks=all`, 브로커 응답 시간이 모두 span 길이에 들어갑니다. 프로듀서 span이 갑자기 100ms씩 길어지면 애플리케이션이 아니라 배칭 설정을 먼저 보세요.
- **배치 리스너는 배치 단위로 하나의 span입니다.** 레코드별 span이 필요하면 `recordObservationsInBatch`를 켜야 하고, 그래도 그 관측이 리스너 메서드로 전파되지는 않습니다.
- **부모가 샘플링되지 않았으면 컨슈머도 안 한다.** parent-based 샘플러의 정상 동작입니다. 컨슈머에 `probability=1.0`을 줘도 프로듀서가 `00`으로 보냈다면 저장되지 않습니다.

### 5.1 재시도와 DLT에서는 trace가 끊기는 게 정상이다

여기서 설계 판단이 필요합니다. 레코드가 재시도 토픽이나 DLT로 넘어가면, 그 발행은 **실패한 처리 시점의 별개 동작**입니다. 원본 trace에 span을 붙이려 해도, 이미 끝난 컨슈머 span의 자식으로 만들 수는 없습니다. 프레임워크가 헤더를 복사해 주긴 하지만(`kafka_dlt-original-topic`, `-offset` 등), 그건 "어디서 왔는지"이지 "어느 trace였는지"가 아닙니다.

실무에서 쓰는 방법은 두 가지입니다.

- **링크로 남긴다.** 원본 `traceparent` 값을 별도 헤더(`x-origin-traceparent`)로 보존하고, DLT 처리 시 그 값을 span link로 붙입니다. trace는 이어지지 않지만, 백엔드에서 "이 실패는 저 trace에서 왔다"를 따라갈 수 있습니다.
- **업무 키로 찾는다.** trace_id는 추적의 편의고, 주문 번호는 계약입니다. DLT 레코드에 주문 번호가 있으면 trace가 끊겨도 복구가 됩니다. trace에 의존한 복구 도구는 trace가 유실되는 순간 같이 무용지물이 됩니다.

### 5.2 Outbox를 쓰면 발행 시점이 요청에서 떨어진다

Transactional Outbox를 쓰면 발행자가 별도 프로세스입니다. 그 프로세스는 원 요청의 trace를 모릅니다. 여기서 "trace가 끊겼다"고 고치려 들면 잘못된 방향으로 갑니다. **outbox 행에 trace 컨텍스트를 저장**하고, 발행할 때 그 값을 꺼내 span 링크나 부모로 쓰는 것이 맞습니다.

```sql
ALTER TABLE outbox ADD COLUMN trace_parent text;   -- 발행 시 쓸 컨텍스트
```

이렇게 해 두면 "주문 API → outbox → 발행 → 결제 컨슈머"가 하나의 trace로 이어지고, 발행이 늦어져도 원 요청 시점이 남습니다. 컬럼 하나를 아끼려다 추적을 포기하지 마세요.

## 6. 헤드에서 자르지 말고 꼬리에서 자른다

이제 샘플링입니다. 앞에서 본 10%의 문제를 정면으로 다룹니다.

**헤드 샘플링**은 trace의 첫 span에서 결정합니다. SDK가 `probability`로 정하고, 그 결정이 `trace-flags`에 실려 전 구간에 퍼집니다. 장점은 비용이 예측 가능하고 구현이 단순하다는 것입니다. 단점은 **결정 시점에 아무것도 모른다**는 것입니다. 그 요청이 3초 걸릴지, 500을 낼지, 예외를 던질지 모르는 상태에서 버리거나 남깁니다. 그래서 에러도 성공과 같은 비율로 버려집니다.

**테일 샘플링**은 trace가 끝난 뒤에 결정합니다. Collector가 trace_id별로 span을 모아 두었다가, `decision_wait`가 지나면 정책을 평가합니다. 에러가 있으면 100%, 2초 넘으면 100%, 나머지는 5%. 이러면 **에러는 하나도 안 버리면서 평시 비용은 5%로 줄일 수 있습니다.**

| | Head Sampling (SDK) | Tail Sampling (Collector) |
|---|---|---|
| 결정 시점 | 루트 span 시작 | trace 종료 후 |
| 판단 근거 | 확률 하나 | 에러 여부, 지연, 속성, 정책 조합 |
| 에러 보존 | 샘플 비율만큼만 | 정책으로 100% 가능 |
| 비용 | 앱에서 즉시 절감 | 앱→Collector 구간은 그대로 전송 |
| 메모리 | 없음 | trace별 버퍼 필요 |
| 라우팅 제약 | 없음 | 같은 trace는 같은 인스턴스로 |
| 구현 난이도 | 속성 한 줄 | Collector 토폴로지 설계 |

현실적인 조합은 **양쪽을 같이 쓰는 것**입니다. 앱의 SDK는 넉넉하게(1.0 또는 0.3) 두고, 실제 절단은 Collector에서 합니다. 앱에서 10%로 자르면 Collector는 이미 버려진 90%를 되살릴 수 없습니다. 반대로 앱에서 100%로 두고 Collector도 100%면 저장 비용이 폭발합니다. 자르는 지점은 하나여야 하고, 그 지점은 **정보가 가장 많은 곳**, 즉 Collector입니다.

### 6.1 샘플러 선택 (4.1부터)

4.0에는 샘플러 속성이 없고 내부적으로 `parentBased(traceIdRatioBased)`가 고정입니다. 4.1에서 `management.opentelemetry.tracing.sampler`가 생겼습니다.

| 값 | 동작 |
|---|---|
| `always-on` | 전부 저장 |
| `always-off` | 전부 버림 (일시 차단용) |
| `trace-id-ratio` | `probability` 비율로 저장. 부모 무시 |
| `parent-based-always-on` | 부모 결정을 따르고, 부모 없으면 저장 |
| `parent-based-always-off` | 부모 결정을 따르고, 부모 없으면 버림 |
| `parent-based-trace-id-ratio` (기본) | 부모 결정을 따르고, 부모 없으면 `probability` |

운영에서 `parent-based-trace-id-ratio`를 유지하는 이유는 일관성입니다. 게이트웨이가 1%로 결정했는데 다운스트림이 100%로 저장하면 **trace가 조각나고**, 반대면 아무것도 안 남습니다. 그래서 Collector에서 꼬리 샘플링을 할 때는 앱의 `probability`를 1.0으로 올려 "모두 수집"으로 맞춥니다. 그러면 부모 결정이 전부 `01`이 되어 다운스트림도 일관되게 수집합니다.

### 6.2 Collector 구성 — 두 단으로 나눈다

테일 샘플링의 유일한 필수 조건은 **한 trace의 모든 span이 같은 Collector 인스턴스에 도착하는 것**입니다. span이 여러 인스턴스로 흩어지면 각 인스턴스는 trace의 일부만 보고 결정합니다. 결과는 "에러가 있는데도 잘린 trace" 또는 "꼬리 span이 없는 trace"입니다. 조용히 이상한 데이터가 쌓이고, 원인을 찾기는 매우 어렵습니다.

해법은 앞단에서 trace_id로 라우팅하는 것입니다. OTel Collector Contrib의 `loadbalancingexporter`가 기본으로 `traceID` 라우팅 키를 씁니다(해시 링, DNS 기반). 그래서 1단은 받아서 trace_id 기준으로 넘기고, 2단에서 실제로 샘플링합니다.

```mermaid
flowchart TB
  A1["order-service"] --> R["Collector 1단<br/>otlp receiver"]
  A2["payment-service"] --> R
  R --> LB["loadbalancingexporter<br/>routing_key: traceID"]
  LB --> S1["Collector 2단 A<br/>tail_sampling"]
  LB --> S2["Collector 2단 B<br/>tail_sampling"]
  S1 --> BK["trace backend"]
  S2 --> BK
  S1 --> DR["드롭된 trace"]
```

```yaml
# 1단: 받아서 trace_id 로 라우팅만 한다
receivers:
  otlp:
    protocols:
      http:
      grpc:

exporters:
  loadbalancing:
    routing_key: traceID
    protocol:
      otlp:
        tls:
          insecure: true
    resolver:
      dns:
        hostname: tail-collector-headless.observability.svc.cluster.local
        port: 4317

service:
  pipelines:
    traces:
      receivers: [otlp]
      exporters: [loadbalancing]
```

```yaml
# 2단: trace 단위로 정책을 평가한다
processors:
  tail_sampling:
    decision_wait: 10s
    num_traces: 100000
    expected_new_traces_per_sec: 2000
    policies:
      - name: errors
        type: status_code
        status_code:
          status_codes: [ERROR]
      - name: slow
        type: latency
        latency:
          threshold_ms: 2000
      - name: baseline
        type: probabilistic
        probabilistic:
          sampling_percentage: 5

exporters:
  otlphttp:
    endpoint: http://tempo.observability.svc.cluster.local:4318

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [tail_sampling]
      exporters: [otlphttp]
```

정책은 OR입니다. 하나라도 "남긴다"고 하면 남습니다. 그래서 위 구성은 "에러 100%, 2초 이상 100%, 나머지 5%"가 됩니다. `probabilistic`은 trace_id를 해시해 결정하므로, 같은 trace는 어느 인스턴스에서든 같은 답을 받습니다.

### 6.3 테일 샘플링의 대가

공짜가 아닙니다. 세 가지를 미리 계산해야 합니다.

- **메모리.** `decision_wait` 동안 trace를 들고 있어야 합니다. `num_traces`(기본 50,000)가 상한이고, 넘치면 기본 설정에서는 가장 오래된 trace를 버립니다. 초당 2,000 trace, 평균 20 span, span당 1KB면 10초 대기 동안 약 400MB입니다. 파드 메모리 limit을 이 값에 맞춰 잡으세요.
- **결정 지연과 잘린 꼬리.** `decision_wait`가 10초인데 12초짜리 요청이 있으면, 마지막 span은 결정 후에 도착해 버려집니다. 긴 요청이 많은 시스템은 `decision_wait`를 늘리거나, 루트 span이 도착한 뒤 더 빨리 결정하는 `decision_wait_after_root_received`를 함께 봅니다. 최신 버전에는 `sampling_strategy`(`trace-complete` / `span-ingest`)도 있어서, 결정 시점과 메모리 사용의 균형을 조정할 수 있습니다.
- **속성 이름 의존.** 정책은 span 속성을 읽습니다. 4.2에서 `management.observations.conventions=open-telemetry`로 바꾸면 `http.status_code` 같은 이름이 OTel 안정 규약으로 바뀝니다. 정책에 `ottl_condition`으로 속성 이름을 직접 쓴 경우, 규약을 바꾸는 순간 정책이 조용히 아무것도 못 잡습니다. 상태 코드는 가능하면 `status_code` 정책처럼 **span 상태**를 보는 쪽이 안전합니다.

## 7. 진단 순서 — 이 순서로 보면 대개 끝난다

1. **trace_id가 있나.** 응답 헤더와 로그를 본다. 없으면 진입 지점(필터/컨트롤러)에서 span이 시작되는지, `probability`가 0이 아닌지 확인한다.
2. **끊긴 지점이 어디인가.** 두 trace가 있다면 그 사이의 홉이 원인이다. HTTP 아웃바운드면 `new` 한 클라이언트, 스레드면 데코레이터, 토픽이면 observation이다.
3. **부모가 샘플링됐나.** `trace-flags`를 본다. 다운스트림이 100%인데 안 남으면 부모가 `00`이다.
4. **Collector까지 도착했나.** Collector에 debug exporter를 잠깐 붙여 본다. 앱 로그에 exporter 실패가 있는지도 본다. 큐가 차면 span은 조용히 버려진다(`max-queue-size` 2048).
5. **저장됐나.** 테일 샘플링 정책에 걸렸는지, 결정 대기 중 유실됐는지 본다. "백엔드에 없다"와 "수집되지 않았다"는 다른 문제다.

## 8. 정리 — 결정해야 하는 것들

1. **전파 형식을 정한다.** 신규는 W3C. B3가 남아 있으면 전환기 동안 `produce: w3c,b3`로 둘 다 내보내고, trace_id 문자열 조인은 포기한다.
2. **클라이언트는 빌더로만 만든다.** `new`는 전파를 끊는 가장 흔한 코드 한 줄이다.
3. **앱은 넉넉히, 자르는 건 Collector에서.** 앱의 `probability`는 1.0(또는 0.3 이상)으로 두고, 에러·지연은 테일에서 100%로 남긴다.
4. **스레드 경계에 한 줄.** 4.1이면 `spring.task.execution.propagate-context: true`, 자체 실행기면 `ContextPropagatingTaskDecorator` 빈. 가상 스레드는 이 문제를 대신 해결해 주지 않는다.
5. **Kafka는 observation을 켠다.** 그리고 재시도·DLT·outbox에서 trace가 끊기는 것은 결함이 아니라 구조다. 링크와 업무 키로 이어라.
6. **Collector는 앱 가까이, trace 단위로 라우팅.** 테일 샘플링은 메모리와 결정 지연을 대가로 에러 보존을 산다. 그 대가를 계산해 두지 않으면, 도입 후에 "왜 trace가 잘리지"로 돌아온다.

마지막으로 한 가지. 분산 추적의 목적은 trace를 많이 저장하는 것이 아니라, **장애 난 그 요청 하나를 끝까지 따라가는 것**입니다. 그 하나를 남기려면 에러와 지연을 기준으로 남겨야 하고, 그러려면 결정을 뒤로 미뤄야 합니다. 샘플링은 비용을 줄이는 손잡이가 아니라, 무엇을 잃을지 고르는 결정입니다. 에러를 잃지 않겠다고 먼저 정하면 나머지 숫자는 따라옵니다.
