---
layout: post
title: "구조화 로깅과 메트릭 실무 설계 — JSON 로그, PII 마스킹, AsyncAppender, High Cardinality까지"
summary: "Spring Boot 4의 ECS 구조화 로깅과 필드 조정, PII·시크릿 마스킹 3겹, AsyncAppender 큐·드롭 기본값과 MDC 전파, Prometheus 고카디널리티 방어와 히스토그램·Exemplar까지 운영 기준으로 정리합니다."
image: /img/og/structured-logging-and-metrics-design.png
image_alt: "구조화 로깅과 메트릭 실무 설계 — JSON 로그, PII 마스킹, AsyncAppender, High Cardinality까지"
category: 개발
lang: ko
ref: structured-logging-and-metrics-design
---

<dl class="facts">
  <div><dt>출력 형식</dt><dd>ECS</dd></div>
  <div><dt>큐 크기</dt><dd>256</dd></div>
  <div><dt>드롭 임계</dt><dd>20%</dd></div>
  <div><dt>flush 한도</dt><dd>1s</dd></div>
</dl>

## "주문번호로 로그를 찾을 수가 없습니다"

새벽 두 시, 결제 API의 p99가 4초를 넘었다는 알림이 왔습니다. 온콜 담당자가 장애 채널에 남긴 첫마디는 이랬습니다.

> 주문번호 `A8F2-1043`으로 검색했는데 로그가 0건입니다. 로그가 아예 안 남는 건가요?

로그는 남고 있었습니다. 다만 이렇게 남고 있었습니다.

```text
2026-12-17 02:11:07.421  INFO 7712 --- [http-nio-8080-exec-4] c.e.order.PaymentService : payment approved orderId=A8F2-1043 amount=12900
```

사람에게는 충분히 읽히는 한 줄입니다. 그런데 로그 수집기에서 `orderId:A8F2-1043`으로 검색하면 0건입니다. `orderId`는 필드가 아니라 메시지 문자열의 일부이기 때문입니다. 같은 새벽에 두 가지가 더 드러났습니다.

1. **카드번호가 원문으로 남아 있었습니다.** 결제 실패 로그가 PG 응답 본문을 통째로 찍고 있었고, 그 안에 PAN 16자리가 있었습니다. 장애 대응 중 화면을 공유하면서 처음 보였습니다.
2. **며칠 뒤, 메트릭이 Prometheus를 멈추게 했습니다.** “주문별 지연을 보고 싶다”는 요청으로 `orderId`를 Timer 태그에 넣었더니, 시리즈 수가 하루 만에 200만 개를 넘겼고 스크레이프가 타임아웃 나기 시작했습니다. 로그보다 메트릭이 먼저 죽었습니다.

세 사고의 원인은 하나로 모입니다. **로그와 메트릭을 “남기는 일”로만 설계하고, “나중에 찾고 집계하는 일”로는 설계하지 않았습니다.** 이 글은 그 네 지점 — 형식(구조화), 내용(마스킹), 경로(비동기), 집계(카디널리티) — 를 Spring Boot 4와 Micrometer, Logback 기준으로 정리합니다.

추적과의 연결은 [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/), 비동기 경계의 컨텍스트 전파는 [Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/), 종료 시 로그 유실은 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/), 장애 알림의 기준이 되는 Probe는 [쿠버네티스 Probe와 리소스 제한](/posts/k8s-probes-and-resources-design/), 에러 응답에 실리는 추적 ID는 [RFC 9457 Problem Details](/posts/spring-boot-error-handling-problem-details/)와 함께 보면 이어집니다.

## 1. 구조화 로깅 — 프로퍼티 세 줄로 끝나는 부분

### 1.1 Boot 4 네이티브 지원

Spring Boot 4는 구조화 로깅을 프레임워크 기능으로 넣었습니다. 별도 인코더 라이브러리를 넣지 않고 프로퍼티만으로 JSON 출력이 됩니다.

```properties
spring.application.name=order-service
logging.structured.format.console=ecs
logging.structured.format.file=ecs
```

`format`에 넣을 수 있는 내장 형식은 세 가지입니다.

| 형식 | id | 특징 |
|---|---|---|
| Elastic Common Schema | `ecs` | 필드 이름·중첩 구조가 ECS 8.11 스펙을 따름. Elastic·OpenSearch 적재에 유리 |
| Logstash | `logstash` | `@timestamp`·`@version`·`logger_name`·`level_value` 등 평면 키. 오래된 파이프라인과 호환 |
| Graylog GELF | `gelf` | `short_message`·`_process_pid`처럼 밑줄 접두 키. Graylog 적재용 |

`ecs`로 켜면 한 줄이 이렇게 바뀝니다.

```json
{"@timestamp":"2026-12-17T02:11:07.421138Z","log":{"level":"INFO","logger":"com.example.order.PaymentService"},"process":{"pid":7712,"thread":{"name":"http-nio-8080-exec-4"}},"service":{"name":"order-service"},"message":"payment approved","orderId":"A8F2-1043","ecs":{"version":"8.11"}}
```

참고로 `logstash-logback-encoder`를 이미 쓰고 있다면 버전을 봐야 합니다. **9.0 라인은 Jackson 3(`tools.jackson.core`)를 요구**하고, 8.x 이하는 Jackson 2 기준입니다. Spring Boot 4는 Jackson 3를 쓰므로 8.x를 그대로 두면 인코더 초기화에서 클래스 충돌이 납니다. Boot 4의 내장 형식으로 충분한 경우에는 의존성 자체를 빼는 편이 낫습니다.

### 1.2 필드가 되는 것과 되지 않는 것

ECS 출력에서 JSON 필드가 되는 입력은 두 가지뿐입니다.

- **MDC** — `MDC.put("orderId", id)`. 모든 키-값 쌍이 최상위 필드로 들어갑니다.
- **SLF4J Fluent API** — `log.atInfo().addKeyValue("orderId", id).log("payment approved")`.

```java
try (var ignored = MDC.putCloseable("orderId", orderId)) {
    log.atInfo()
       .addKeyValue("amount", amount)
       .addKeyValue("pg", "toss")
       .log("payment approved");
}
```

반대로 **메시지 문자열 안에 넣은 `orderId=...`는 구조화되지 않습니다.** 포맷터는 메시지를 문자열로만 받기 때문에, `log.info("payment approved orderId=" + id)`는 `message` 필드 안에 그대로 남습니다. 1장의 첫 번째 사고가 정확히 이것입니다. 형식을 JSON으로 바꿔도 호출부가 그대로면 검색은 여전히 안 됩니다. **구조화 로깅의 비용은 프로퍼티가 아니라 호출부를 고치는 일에 있습니다.**

그래서 전환은 보통 두 단계로 합니다. 먼저 포맷을 켜서 파이프라인이 JSON을 받아들이게 만들고, 다음으로 “검색해야 하는 값” 목록(주문번호·회원 식별자·요청 ID·테넌트·상태 전이)을 정해 그 값들만 MDC나 Fluent API로 옮깁니다. 모든 로그를 다 고치려 들면 끝나지 않고, 검색 목록을 정하면 대개 30~50개 호출부로 줄어듭니다.

### 1.3 MDC 값은 전부 String이다 — 타입 충돌

두 번째 함정은 타입입니다. MDC는 `Map<String, String>`이라 값이 항상 문자열입니다. ECS에는 숫자여야 하는 필드가 있고, 그 이름을 MDC 키로 쓰면 스펙을 어깁니다.

- `url.port`는 ECS에서 `long`입니다. MDC로 넣으면 `"url.port":"8080"`이 되어 Elastic 쪽 매핑과 충돌합니다.
- 같은 문제가 `http.response.status_code`, `source.port` 같은 숫자 필드에 생깁니다.

이건 알려진 미해결 이슈입니다(spring-boot #49270, “ECS structured logging logs some ECS fields with incorrect types”, 2026-12 기준 open). 실무 대응은 세 가지입니다.

1. **ECS 예약 필드 이름을 MDC 키로 쓰지 않습니다.** `url.port` 대신 `app.server.port`처럼 자기 네임스페이스를 씁니다. 가장 싸고 안전합니다.
2. **`logging.structured.ecs.service.*` 같은 공식 프로퍼티로만 ECS 필드를 채웁니다.** 숫자 필드를 직접 만들 일이 줄어듭니다.
3. 정말 ECS 필드를 그대로 써야 하면 `StructuredLogFormatter`(Logback이면 `ILoggingEvent` 제네릭)나 `JsonWriterStructuredLogFormatter`를 확장해 숫자 타입으로 직렬화합니다.

### 1.4 필드 조정 — exclude / rename / add

적재 대상이 기대하는 이름과 다를 때, XML을 고치지 않고 프로퍼티로 조정합니다.

| 프로퍼티 | 하는 일 | 예 |
|---|---|---|
| `logging.structured.json.include` / `exclude` | 특정 경로를 넣거나 뺌 | `exclude=log.level` |
| `logging.structured.json.rename` | 필드 이름 변경 | `rename.process.id=procid` |
| `logging.structured.json.add` | 고정 필드 추가 | `add.corpname=mycorp` |

```properties
logging.structured.json.exclude=log.level
logging.structured.json.rename.process.id=procid
logging.structured.json.add.corpname=mycorp
logging.structured.ecs.service.name=order-service
logging.structured.ecs.service.version=4.2.0
logging.structured.ecs.service.environment=production
logging.structured.ecs.service.node-name=order-7d9f
```

`ecs.service.name`은 지정하지 않으면 `spring.application.name`을, `version`은 `spring.application.version`을 그대로 씁니다. 더 복잡한 변형이 필요하면 `StructuredLoggingJsonMembersCustomizer` 구현을 만들고 `logging.structured.json.customizer`로 등록합니다.

### 1.5 스택트레이스는 비용이다

예외가 나면 스택트레이스 전체가 JSON 문자열로 들어갑니다. 프레임 100줄짜리 예외가 초당 수십 건 나면 저장 비용과 수집기 파싱 비용이 로그 본문보다 커집니다. Boot 4는 이걸 프로퍼티로 조절합니다.

| 프로퍼티 | 값 | 쓰임 |
|---|---|---|
| `logging.structured.json.stacktrace.root` | `first` / `last` | 원인을 앞에 둘지(Java 기본은 `last`) |
| `logging.structured.json.stacktrace.max-length` | 문자 수 | 한 필드의 최대 길이 |
| `logging.structured.json.stacktrace.max-throwable-depth` | 프레임 수 | 공통·억제 프레임 포함 상한 |
| `logging.structured.json.stacktrace.include-common-frames` | `true` / `false` | `java.base` 같은 공통 프레임 유지 여부 |
| `logging.structured.json.stacktrace.include-hashes` | `true` / `false` | 스택트레이스 해시 필드 추가 |

`include-hashes`가 실무에서 특히 유용합니다. 같은 코드 경로에서 나는 같은 예외는 해시가 같으므로, 해시로 묶어 “이번 배포 후 새로 생긴 예외 그룹”을 셀 수 있습니다. 문자열 전체를 비교하는 것보다 훨씬 싸고, 대시보드에서 그룹별 건수를 뽑을 수 있습니다. 다만 해시만 남기면 원문 추적이 안 되므로, **원문은 샘플링한 경로(파일·저보존 버킷)에 따로 두고 집계는 해시로** 하는 구성이 안전합니다. 프린터 자체를 바꾸려면 `StackTracePrinter` 구현을 만들어 `logging.structured.json.stacktrace.printer`로 지정하고, 기본 출력으로 되돌리려면 `logging-system`을 넣습니다.

### 1.6 커스텀 logback-spring.xml을 쓸 때 조용히 무시되는 것

`logback-spring.xml`로 appender를 직접 정의하면 Boot의 기본 구성을 **대체**합니다. 이때 `<encoder>`를 예전 `PatternLayout` 기반으로 두면 `logging.structured.format.*` 프로퍼티는 아무 효과가 없습니다. 에러도 나지 않습니다. 구조화 출력을 유지하려면 인코더를 바꾸고 시스템 프로퍼티를 넘겨야 합니다.

```xml
<appender name="CONSOLE" class="ch.qos.logback.core.ConsoleAppender">
  <encoder class="org.springframework.boot.logging.logback.StructuredLogEncoder">
    <format>${CONSOLE_LOG_STRUCTURED_FORMAT}</format>
    <charset>${CONSOLE_LOG_CHARSET}</charset>
  </encoder>
</appender>
```

`CONSOLE_LOG_STRUCTURED_FORMAT`·`FILE_LOG_STRUCTURED_FORMAT`은 Boot가 `logging.structured.format.console`·`file`에서 옮겨 주는 시스템 프로퍼티입니다. 커스텀 구성에서 이 값을 안 넘기면 포맷이 비어 JSON이 아니라 빈 줄이 나갈 수도 있습니다. AsyncAppender를 끼울 때도 같은 인코더를 그대로 자식 appender에 물립니다.

### 1.7 무중단 로그 레벨 변경

운영에서 “이 패키지만 DEBUG로 5분만”은 배포 없이 해야 합니다. Actuator의 `loggers` 엔드포인트가 그 일을 합니다.

```bash
curl -X POST http://localhost:8080/actuator/loggers/com.example.order \
  -H 'Content-Type: application/json' \
  -d '{"configuredLevel":"DEBUG"}'
```

여러 로거를 한 번에 올리고 내리려면 `logging.group`을 씁니다. `web`, `sql` 그룹은 Boot가 미리 정의해 두었습니다.

```properties
logging.group.payment=com.example.order.payment,com.example.pg.client
logging.level.payment=debug
```

주의할 점 두 가지. 첫째, 이 엔드포인트는 **로그 레벨을 바꾸는 권한**이므로 외부에 열지 않습니다(내부망·인증 필수). 둘째, DEBUG를 켜면 그 경로의 로그량이 수십 배가 되고 3장의 AsyncAppender 드롭이 시작됩니다. 레벨을 올릴 때는 큐와 드롭 지표를 같이 봐야 합니다.

```mermaid
flowchart TD
  A["로그 호출<br/>MDC · Fluent API"] --> B["StructuredLogFormatter<br/>ecs · logstash · gelf"]
  B --> C["stdout 한 줄 JSON"]
  C --> D["수집기<br/>Fluent Bit · Vector · OTel Collector"]
  D --> E["파싱 · 마스킹 재검증"]
  E --> F["저장 · 검색"]
  A -.->|"메시지 문자열에 넣은 키=값"| G["message 필드에만 남고<br/>검색 필드가 되지 않음"]
```

## 2. PII와 시크릿 — 마스킹은 어디에 두나

### 2.1 정규식 마스킹만 믿으면 안 되는 이유

로그 파이프라인에 정규식 마스킹을 넣는 구성은 흔합니다. 나쁘지 않지만, 그것만 있으면 세 곳에서 샙니다.

1. **포맷 변형.** `1234-5678-9012-3456`, `1234 5678 9012 3456`, `1234567890123456`을 모두 잡으려면 패턴이 늘어나고, 전각 문자나 URL 인코딩으로 들어오면 하나씩 빠집니다.
2. **스택트레이스와 예외 메시지.** 메시지만 마스킹하고 `throwable` 문자열은 그대로 두면, PG 응답 본문이 예외 메시지에 실려 올라간 순간 카드번호가 다시 나옵니다. `%ex`·구조화 출력의 예외 필드도 같은 마스킹 경로를 지나야 합니다.
3. **비용과 ReDoS.** 모든 로그 줄에 복잡한 정규식을 돌리면 수집기 CPU가 먼저 죽고, 백트래킹이 큰 패턴은 입력 하나로 파이프라인을 멈출 수 있습니다.

### 2.2 근본 원칙 — 값이 로그가 되기 전에 가린다

방향은 하나입니다. **마스킹은 파이프라인이 아니라 값을 만드는 곳에서.** Spring Boot 쪽 이슈에서도 같은 답이 나옵니다. “로그 백엔드에서 정규식으로 지우는 것보다, 애초에 `toString()`이 민감 값을 내보내지 않게 하라”는 것입니다.

```java
public record CardNumber(String value) {

    @Override
    public String toString() {
        return "CardNumber(**** **** **** " + value.substring(value.length() - 4) + ")";
    }
}
```

이렇게 하면 누가 실수로 `log.info("card={}", card)`를 써도 원문이 나가지 않습니다. 문자열을 그대로 들고 다니는 구조에서는 호출부 한 곳만 틀려도 샙니다. 값 객체를 만들 수 없는 외부 라이브러리 응답이라면, 로그 직전에 마스킹된 표현으로 바꾸는 어댑터를 두고 **원본을 로그 인자로 넘기지 않는 규칙**을 코드 리뷰에 넣습니다.

### 2.3 두 번째 겹 — 포맷터 단의 마스킹

값 객체를 다 고칠 수 없는 구간(프레임워크 로그, 외부 클라이언트 로그)이 남습니다. 여기에 방어선을 하나 더 둡니다.

| 대상 | 패턴 예 | 처리 |
|---|---|---|
| JWT·Bearer 토큰 | `Bearer\s+[A-Za-z0-9._-]{20,}`, `eyJ[A-Za-z0-9._-]{10,}` | 앞 8자만 남기고 마스킹 |
| Authorization·API Key 헤더 | `(?i)authorization\s*[:=]\s*\S+` / `(?i)x-api-key\s*[:=]\s*\S+` | 값 전체 마스킹 |
| URL 자격 증명 | `://[^:/\s]+:[^@/\s]+@` | 비밀번호 구간만 마스킹 |
| 카드번호(PAN) | 13~19자리 숫자 + 구분자, Luhn 통과 | 가운데 마스킹 |
| 주민등록번호 | `\d{6}-?[1-4]\d{6}` | 뒷자리 마스킹 |
| DB 접속 문자열 | `(?i)password=[^;&\s]+` / `(?i)pwd=[^;&\s]+` | 값 마스킹 |

구현 지점은 두 곳입니다. Logback에서 `MessageConverter`를 상속해 `convert()`에서 마스킹하는 방법(패턴 레이아웃·구조화 인코더 모두에 적용)과, `StructuredLoggingJsonMembersCustomizer`로 JSON 멤버 단계에서 지우는 방법입니다. 전자는 메시지 문자열까지, 후자는 필드 단계까지 덮습니다. **둘 다 넣고 “스택트레이스도 마스킹된다”를 테스트로 확인**하는 게 핵심입니다. 카드번호가 든 예외를 일부러 던지는 테스트를 하나 두면, 이 방어선이 조용히 꺼지는 일을 막을 수 있습니다.

### 2.4 컨테이너에서는 파일을 tail하지 않는다

쿠버네티스에서 로그를 파일로 굴리고 사이드카가 tail하는 구성은 관리 대상이 하나 늘어납니다. 회전·inode 교체·파드 종료 순간의 유실을 각각 다뤄야 하고, 노드 디스크를 앱이 채우는 사고도 생깁니다. 표준은 **stdout 한 줄 JSON**입니다. 수집기(Fluent Bit·Vector·OTel Collector)가 노드에서 읽어 파이프라인으로 보내고, 마스킹 재검증도 그 파이프라인에서 합니다.

이때 순서가 중요합니다. **애플리케이션에서 마스킹한 뒤에 내보내고, 수집기에서 한 번 더 검증**합니다. 수집기 규칙만 믿으면 그 규칙이 바뀌는 날 원문이 저장소에 남고, 앱만 믿으면 프레임워크가 찍는 로그가 빠집니다. 파이프라인 마지막에 “PAN 패턴·JWT 패턴이 0건인지” 세는 카운터를 두면, 마스킹이 뚫린 순간을 알림으로 잡을 수 있습니다.

```mermaid
flowchart TD
  A["값 생성<br/>값 객체 toString 마스킹"] --> B["로깅 호출부<br/>원본을 인자로 넘기지 않음"]
  B --> C["포맷터 · 컨버터<br/>정규식 2차 마스킹"]
  C --> D["스택트레이스 · 예외 필드<br/>같은 마스킹 경로"]
  D --> E["수집기 파이프라인<br/>패턴 재검증"]
  E --> F["저장 · 조회"]
  E -.->|"0건이 아니면"| G["알림"]
```

## 3. AsyncAppender — 비동기로 얻는 것과 조용히 잃는 것

### 3.1 왜 켜는가, 무엇을 잃는가

로그 I/O는 요청 스레드에서 일어납니다. 디스크가 느리거나 수집기로 가는 경로가 막히면 로그를 쓰는 순간 요청이 멈춥니다. `AsyncAppender`는 이벤트를 큐에 넣고 워커 스레드가 꺼내 쓰게 해서 이 지연을 요청 경로에서 떼어냅니다. 대신 **손실**을 전제로 한 appender입니다.

| 속성 | 기본값 | 의미 |
|---|---|---|
| `queueSize` | **256** | `BlockingQueue` 용량(이벤트 수) |
| `discardingThreshold` | 큐의 **20%**(256이면 51) | 잔여가 이 값 아래면 `TRACE`·`DEBUG`·`INFO`를 버리고 `WARN`·`ERROR`만 남김. `0`이면 전량 보존 |
| `neverBlock` | **false** | 큐가 가득 차면 애플리케이션 스레드가 블로킹. `true`면 메시지를 버리고 블로킹하지 않음 |
| `includeCallerData` | **false** | 클래스·메서드·줄번호 추출(스택 워킹)을 하지 않음 |
| `maxFlushTime` | **1000ms** | 종료 시 큐 플러시를 기다리는 한도. `0`이면 전량 플러시까지 대기 |

`neverBlock=false`의 동작을 정확히 이해해야 합니다. 큐가 가득 차면 애플리케이션 스레드가 **큐에 자리가 생길 때까지 멈춥니다.** 즉 부하가 높을 때 비동기 로깅은 “의사 동기(pseudo-synchronous)”로 돌아갑니다. 이건 설계된 동작이고, 로그를 잃지 않는 대신 지연을 감수하는 쪽입니다.

### 3.2 잃는 것이 문제가 되는 로그

문제는 `discardingThreshold`가 **레벨만 보고** 버린다는 점입니다. 결제 상태 전이, 권한 변경, 삭제 요청 같은 감사 로그가 `INFO`라면, 트래픽이 몰리는 순간 정확히 그 로그가 먼저 사라집니다. 장애가 난 시점에 감사 로그가 없는 최악의 조합입니다.

대응은 두 갈래입니다.

- **감사 로그를 별도 appender로 분리합니다.** 같은 이벤트를 `AsyncAppender`에 넣지 않고, 동기 appender(별도 파일 또는 별도 토픽)로 보냅니다. 느려질 수 있으므로 감사 대상만 최소한으로 추립니다.
- **감사 로그는 `WARN` 이상으로 올리거나, 전용 로거에 `discardingThreshold=0`인 appender를 붙입니다.** 레벨을 올리는 건 의미를 왜곡하므로 로거 분리가 낫습니다.

운영에서는 어느 쪽을 택했든 **드롭을 관측**해야 합니다. Logback은 드롭 건수를 기본으로 노출하지 않으므로, `Appender`를 감싸 `discardingThreshold` 이하 진입과 드롭을 카운터로 올리거나, 큐 잔여량을 게이지로 노출하는 래퍼를 둡니다. “로그가 왜 없지”를 사후에 추적하는 것보다, 드롭 카운터가 0이 아닌 순간을 아는 게 훨씬 쌉니다.

### 3.3 큐 크기는 처리량이 아니라 버스트로 정한다

256은 작습니다. 애플리케이션 스레드가 200개인 서비스에서 순간적으로 초당 수천 건이 나면 큐는 밀리초 단위로 찹니다. 큐 크기는 `로그 발생률 × 워커가 막힐 수 있는 시간`으로 잡습니다. 예를 들어 초당 2,000건, 수집기 지연이 200ms면 최소 400칸이 필요합니다. 여유를 두 배로 잡아 1,000~2,000을 쓰는 구성이 흔합니다.

큐를 키우면 힙을 씁니다. 이벤트 하나가 메시지·MDC·예외를 들고 있으므로, 10,000칸짜리 큐는 힙 수십 MB를 잡아둘 수 있습니다. 힙 압박이 OOM으로 이어지는 경로는 [JVM 메모리와 GC 실무 튜닝](/posts/jvm-gc-memory-tuning-design/)에 정리해 두었습니다. **큐 크기와 힙 예산은 같이 정해야** 합니다.

### 3.4 MDC와 TraceId는 스레드를 넘지 못한다

`AsyncAppender` 자체는 MDC를 복사합니다(이벤트 생성 시점에 MDC 스냅숏을 들고 갑니다). 문제는 그 앞단, 즉 **애플리케이션이 스레드를 넘기는 지점**입니다.

- `@Async`로 넘긴 작업은 새 스레드에서 실행되고, 그 스레드의 MDC는 비어 있습니다.
- 가상 스레드는 요청마다 새로 만들어지므로 `ThreadLocal` 기반 MDC가 자동으로 따라가지 않습니다.
- Reactor 체인은 스케줄러 스레드로 옮겨 다니며 컨텍스트를 잃습니다.

Spring Boot 4.1부터는 `spring.task.execution.propagate-context=true`로 `@Async` 실행기 경계의 컨텍스트 전파를 켤 수 있고, 그 이전이거나 더 세밀하게 제어하려면 Micrometer Context Propagation의 `ContextPropagatingTaskDecorator`를 실행기에 답니다.

```java
@Bean
TaskDecorator loggingContextDecorator() {
    return new ContextPropagatingTaskDecorator();
}
```

이게 빠지면 비동기 작업의 로그에 `traceId`·`tenantId`가 없어서, “이 로그가 어느 요청에서 나왔나”를 영원히 알 수 없습니다. 추적 쪽 전파 규칙은 [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)에, 가상 스레드에서의 함정은 [Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/)에 정리했습니다.

### 3.5 종료할 때 마지막 로그가 사라지는 자리

`maxFlushTime`은 종료 시 플러시 대기 한도입니다. 1,000ms를 넘겨 처리되지 못한 이벤트는 버려집니다. 그리고 종료 중에는 **가장 중요한 로그가 나옵니다** — 종료 사유, 처리 중이던 요청, 커넥션 정리 실패. 이 로그가 유실되면 다음 장애 분석이 처음부터 다시 시작됩니다.

종료 예산 안에서 이 순서를 맞춰야 합니다. SIGTERM → 트래픽 차단 → 진행 중 요청 완료 → 로거 컨텍스트 중지(플러시) → 프로세스 종료. Kubernetes는 `terminationGracePeriodSeconds`가 끝나면 SIGKILL을 보내므로, 플러시 시간이 예산 안에 들어와야 합니다. 종료 순서와 예산 계산은 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)를 참고하세요.

```mermaid
flowchart TD
  A["애플리케이션 스레드"] --> B{"큐 잔여가 20% 초과?"}
  B -->|"예"| C["큐에 넣기"]
  B -->|"아니오"| D{"레벨이 WARN 또는 ERROR?"}
  D -->|"예"| C
  D -->|"아니오"| E["TRACE · DEBUG · INFO 드롭"]
  C --> F["워커 스레드가 꺼내 쓰기"]
  F --> G["콘솔 · 파일 appender"]
  C --> H{"큐가 가득 찼나?"}
  H -->|"neverBlock=false"| I["애플리케이션 스레드 블로킹"]
  H -->|"neverBlock=true"| E
```

## 4. 메트릭 — 태그 하나가 시계열 수백만 개가 되는 자리

### 4.1 태그는 차원이 아니라 시계열이다

메트릭 이름 + 태그 조합 하나가 시계열 하나입니다. `http.server.requests`에 `uri=/orders/A8F2-1043`을 넣으면 주문마다 시계열이 하나씩 생깁니다. 하루 10만 주문이면 10만 시리즈, 조회 API까지 합치면 수백만입니다. 그러면 세 가지가 순서대로 무너집니다.

1. **JVM 힙** — Micrometer 레지스트리가 Meter 객체를 들고 있으므로 앱 힙이 먼저 늘어납니다.
2. **스크레이프** — 응답 본문이 커져 스크레이프 타임아웃이 나고, 메트릭이 통째로 비는 구간이 생깁니다.
3. **Prometheus TSDB** — 헤드 블록 메모리와 카디널리티 한도에 걸려, 관계없는 알림까지 흔들립니다.

1장의 세 번째 사고가 이 순서로 진행됐습니다.

### 4.2 방어는 3단계 — 정규화, 탐지, 상한

| 단계 | 수단 | 하는 일 |
|---|---|---|
| ① 정규화 | 템플릿 URI, 범주화 | `/orders/{id}`, `outcome=CLIENT_ERROR`, `status=4xx`처럼 값 집합을 닫음 |
| ② 탐지 | `HighCardinalityTagsDetector` | 같은 이름의 Meter 수가 임계값을 넘으면 알림 |
| ③ 상한 | `MeterFilter.ignoreTags`, `maximumAllowableTags` | 태그 자체를 버리거나 개수를 제한 |

`HighCardinalityTagsDetector`는 “같은 이름의 Meter 수”를 세는 방식이라, 태그가 무한히 늘어나는 상황을 조기에 잡습니다.

```java
registry.config().withHighCardinalityTagsDetector(r ->
    new HighCardinalityTagsDetector.Builder(r)
        .threshold(1000)
        .delay(Duration.ofMinutes(5))
        .highCardinalityMeterInfoConsumer(info ->
            log.warn("high cardinality meter name={} count={}", info.getName(), info.getCount()))
        .build());
```

상한은 **안전망이지 해결책이 아닙니다.** `maximumAllowableTags`는 넘는 순간 그 Meter를 거부하므로, 대시보드에서 그 지표가 조용히 사라집니다. 근본 해결은 태그를 빼거나 값을 정규화하는 것입니다.

```java
registry.config()
    .meterFilter(MeterFilter.ignoreTags("userId", "requestId", "traceId"))
    .meterFilter(MeterFilter.maximumAllowableTags(
        "http.server.requests", "uri", 100, MeterFilter.deny()));
```

정규화는 HTTP 계측에서 특히 중요합니다. Spring의 Observation은 기본적으로 **템플릿 경로**(`/orders/{id}`)를 쓰지만, 커스텀 필터나 프록시 경유 경로에서 실제 URI가 들어가는 경우가 있습니다. 태그를 직접 붙이는 코드에서는 `uri`에 원본 경로를 절대 넣지 않습니다. 사용자 입력을 태그 값으로 쓰는 것도 같은 이유로 금지입니다.

높은 카디널리티 값이 꼭 필요하다면 메트릭이 아니라 **Observation의 highCardinalityKeyValue**로 보냅니다. 이 값은 메트릭 태그로는 쓰이지 않고 추적·로그로만 갑니다.

```java
observation.highCardinalityKeyValue("orderId", orderId);
```

### 4.3 클라이언트 백분위수는 합산되지 않는다

p95 지연을 그래프로 보고 싶어 `publishPercentiles(0.95)`를 켜는 구성이 흔합니다. 이건 **각 인스턴스가 자기 p95를 계산해 보내는** 방식입니다. 문제는 집계입니다.

- 파드 10개가 각각 p95를 보냅니다. Prometheus에서 그 10개를 평균 내면 “평균의 p95”이고, 전체 요청의 p95가 아닙니다.
- 트래픽이 파드마다 다르면 오차가 커집니다. 느린 파드 하나의 p95가 평균에 묻힙니다.
- 알림을 “p95 > 500ms”로 걸면, 파드 하나가 심하게 느려도 평균이 낮아 알림이 안 옵니다.

집계·알림용 지표는 **서버 측에서 계산되는 히스토그램**을 씁니다.

```java
Timer.builder("order.payment.duration")
     .publishPercentileHistogram()
     .serviceLevelObjectives(Duration.ofMillis(100), Duration.ofMillis(300), Duration.ofMillis(1000))
     .minimumExpectedValue(Duration.ofMillis(1))
     .maximumExpectedValue(Duration.ofSeconds(10))
     .register(registry);
```

`publishPercentileHistogram()`은 Micrometer가 정한 버킷 세트를 내보냅니다. 기본 생성기는 **276개 버킷**을 만들지만, Micrometer는 `minimumExpectedValue`~`maximumExpectedValue` 범위 안의 것만 내보냅니다. 타이머 기본 범위(1ms~1분)에서는 **73개**가 나갑니다. 범위를 좁히면 버킷이 줄고 정확도와 메모리가 함께 조정됩니다.

Prometheus에서는 이 버킷으로 `histogram_quantile()`을 씁니다.

```promql
histogram_quantile(0.95,
  sum by (le) (rate(order_payment_duration_seconds_bucket[5m])))
```

파드별로 난 버킷을 `sum by (le)`로 먼저 합친 뒤 백분위수를 계산하는 게 핵심입니다. 이 순서를 지켜야 “전체 p95”가 됩니다. SLO 버킷을 함께 넣으면 “300ms 이내 비율”을 별도 계산 없이 바로 뽑을 수 있습니다.

### 4.4 Exemplar — 카디널리티 없이 트레이스로 건너가기

히스토그램만으로는 “언제 느렸나”는 알아도 “어떤 요청이 느렸나”는 모릅니다. Exemplar는 시계열 **값**에 추적 ID를 붙이는 장치입니다. 태그(라벨)가 아니라 값에 붙으므로 카디널리티를 늘리지 않습니다.

조건은 세 가지입니다.

1. **OpenMetrics 형식으로 스크레이프**해야 합니다. Prometheus 텍스트 형식에는 exemplar가 없습니다.
2. 추적이 켜져 있어야 합니다(현재 span의 `trace_id`·`span_id`를 읽어야 하므로).
3. Boot 4.0+에서는 `PrometheusExemplarsAutoConfiguration`이 자동 구성으로 붙습니다.

```text
order_payment_duration_seconds_bucket{le="0.3"} 41.0 # {span_id="9c1f...",trace_id="4b8e..."} 0.284 1765921
```

스크레이프 설정에서 `Accept: application/openmetrics-text; version=1.0.0`을 보내야 합니다. Boot의 Prometheus 엔드포인트는 이 헤더가 없으면 일반 텍스트로 응답합니다. 포함 범위는 `management.tracing.exemplars.include`로 조절합니다(`none`·`sampled-traces`·`all`). **Prometheus는 `all`을 지원하지 않으므로** `all`을 넣으면 기동 시 설정 예외가 납니다. 샘플링된 트레이스만 붙이는 `sampled-traces`가 기본 운영값입니다.

효과는 장애 대응에서 큽니다. Grafana에서 p95 스파이크를 보고 그 점의 exemplar를 클릭하면, 같은 시각의 트레이스로 바로 이동합니다. 태그를 늘리지 않고 “어떤 요청”까지 도달하는 유일한 방법입니다.

```mermaid
flowchart TD
  R["요청 처리"] --> T["Timer record"]
  T --> P["publishPercentiles<br/>파드별 p95 · 합산 불가"]
  T --> H["publishPercentileHistogram<br/>버킷 73개"]
  H --> Q["histogram_quantile<br/>전체 p95"]
  H --> E["Exemplar<br/>trace_id · span_id"]
  E --> X["스파이크에서 트레이스로 이동"]
  P -.->|"평균의 p95"| Y["알림이 늦음"]
```

## 5. 무엇을 어디에 남길지 정하는 표

도구를 다 켜도 “무엇을 남길지”가 없으면 로그는 잡음이 되고 메트릭은 빈칸이 됩니다. 판단 기준은 질문의 모양입니다.

| 질문 | 남길 곳 | 이유 |
|---|---|---|
| “이 주문이 어떻게 처리됐나” | 로그(구조화 필드) | 개별 건의 이력이 필요. 건별 조회는 메트릭으로 불가 |
| “지금 에러율이 얼마인가” | 메트릭 | 집계·알림은 태그 집합이 닫혀야 함 |
| “이 요청이 어디서 느렸나” | 트레이스 | 구간 분해는 span이 담당 |
| “감사 대상 변경이 있었나” | 로그(분리 appender) | 보존 기간과 무결성이 다름 |
| “이 배포 후 새 예외가 늘었나” | 로그(스택 해시) | 그룹핑은 해시가 싸다 |

같은 사실을 세 곳에 다 남기지 않습니다. **로그는 사실, 메트릭은 집계, 트레이스는 경로**입니다. 이 역할을 섞으면 1장의 세 사고가 다시 옵니다. 로그에 집계를 시키면 카디널리티가 터지고, 메트릭에 개별 건을 묻으면 태그가 터지고, 트레이스에 전수 보존을 요구하면 비용이 터집니다.

`application.yml` 하나로 정리하면 이렇게 됩니다.

```yaml
spring:
  application:
    name: order-service
  task:
    execution:
      propagate-context: true      # Boot 4.1+

logging:
  structured:
    format:
      console: ecs
      file: ecs
    ecs:
      service:
        environment: production
    json:
      stacktrace:
        root: first
        max-throwable-depth: 30
        include-common-frames: false
        include-hashes: true
  level:
    root: info
    com.example.order: info

management:
  tracing:
    sampling:
      probability: 0.1
    exemplars:
      include: sampled-traces
  endpoints:
    web:
      exposure:
        include: health,info,prometheus,loggers
```

`sampling.probability`가 낮으면 트레이스는 줄지만 exemplar도 그만큼 드물어집니다. 장애 시점의 표본을 남기려면 head sampling만으로는 부족하고, 꼬리 샘플링이 필요합니다. 그 구성은 [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)에 정리했습니다.

## 6. 마무리 — 네 층 체크리스트

- **형식** — `logging.structured.format.console=ecs`로 켜고, 검색할 값만 MDC·Fluent API로 옮긴다. 메시지 문자열의 `key=value`는 필드가 되지 않는다. 커스텀 `logback-spring.xml`을 쓰면 `StructuredLogEncoder`와 `${CONSOLE_LOG_STRUCTURED_FORMAT}`를 명시한다.
- **내용** — 값 객체 `toString()`에서 먼저 가리고, 포맷터·컨버터로 한 번 더 마스킹하며, 스택트레이스도 같은 경로를 지나게 한다. 컨테이너는 stdout + 수집기 재검증. 마스킹이 뚫렸는지 세는 카운터를 둔다.
- **경로** — `AsyncAppender` 기본값은 손실을 전제한다(`queueSize` 256, 잔여 20%에서 INFO 이하 드롭, `neverBlock` false면 블로킹). 감사 로그는 분리하고, 큐 크기는 버스트와 힙 예산으로 정하며, 종료 시 플러시가 예산 안에 들어오게 한다.
- **집계** — 태그는 닫힌 집합만. 템플릿 URI·범주화로 정규화하고, `HighCardinalityTagsDetector`로 탐지하며, `MeterFilter` 상한은 안전망으로만. 알림·집계용 백분위수는 히스토그램으로 내보내고 `sum by (le)` 뒤 `histogram_quantile()`을 쓴다. 개별 요청은 Exemplar로 트레이스에 연결한다.

이 네 층은 순서대로 고치는 게 좋습니다. 형식이 없으면 나머지는 검색이 안 되고, 마스킹이 없으면 형식을 켜는 순간 민감 정보가 더 잘 검색되는 상태가 됩니다. 그리고 구조화 로그를 켠 첫날, **로그에 무엇이 찍히는지 한 번은 눈으로 훑어야** 합니다. 카드번호가 거기 있을 확률은 생각보다 높습니다.
