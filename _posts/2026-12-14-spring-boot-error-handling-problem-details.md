---
layout: post
title: "Spring Boot 예외 처리와 RFC 9457 Problem Details 실무 설계 — @RestControllerAdvice부터 Security 위임, 검증 에러까지"
summary: "에러 포맷이 갈라지는 건 코드가 아니라 예외가 지나가는 경로 때문입니다. Boot 자동 구성의 빈틈, Framework 7의 type·instance 변경, 검증 예외 두 갈래, Security 위임, /error 통일까지 정리합니다."
image: /img/og/spring-boot-error-handling-problem-details.png
image_alt: "Spring Boot 예외 처리와 RFC 9457 Problem Details 실무 설계 — @RestControllerAdvice부터 Security 위임, 검증 에러까지"
category: 개발
lang: ko
ref: spring-boot-error-handling-problem-details
---

<dl class="facts">
  <div><dt>표준</dt><dd>RFC 9457</dd></div>
  <div><dt>미디어 타입</dt><dd class="long">problem+json</dd></div>
  <div><dt>Boot 자동 핸들러</dt><dd>order 0</dd></div>
  <div><dt>검증 예외</dt><dd>2종</dd></div>
</dl>

## “400은 예쁜데 401은 빈 본문이었다”

장애 대응 중에 같은 API의 에러 응답을 나란히 놓고 보면 이렇습니다.

- 필드 검증 실패: `400` + `{"detail":"Invalid request content.","status":400,"title":"Bad Request"}`
- 토큰 만료: `401` + 본문 없음
- 없는 주문: `404` + `{"timestamp":"…","status":404,"error":"Not Found","path":"/api/orders/42"}`
- 중복 요청: `500` + 같은 Boot JSON
- 권한 없음: `403` + HTML 에러 페이지

클라이언트 입장에서는 에러 포맷이 다섯 개입니다. 파서를 다섯 개 쓰거나, `status`만 보고 `detail`을 포기하거나. 둘 다 나쁩니다.

원인은 대개 코드가 아니라 **예외가 지나가는 경로**입니다. Spring MVC 안에서 난 예외, `@ExceptionHandler`가 없는 예외, 필터에서 끝난 예외, `sendError()`로 넘어간 예외가 각각 다른 종착지로 갑니다. 이 글은 Spring Boot 4.2(Framework 7.1) 기준으로 그 경로를 하나로 모으는 방법과, 그 과정에서 반드시 밟게 되는 함정을 정리합니다.

1. `spring.mvc.problemdetails.enabled=true`를 켰는데 도메인 예외는 여전히 Boot JSON입니다.
2. 계약 테스트의 `"type": "about:blank"` 단언이 업그레이드 후 깨집니다.
3. `instance`가 응답에서 사라져 클라이언트 로그가 비어 보입니다.
4. 필터에서 만든 `ProblemDetail`이 `"properties": {…}`로 한 겹 감싸져 나옵니다.
5. 검증 에러를 `MethodArgumentNotValidException`만 잡아서 `?page=-1` 요청이 500이 됩니다.
6. Security의 401·403만 포맷이 다릅니다.

## 1. RFC 9457 — 다섯 멤버와 확장 필드

### 1.1 표준 멤버는 모두 선택이다

RFC 9457은 RFC 7807을 대체한 표준입니다(2023년 7월). 미디어 타입은 그대로 `application/problem+json`이고, XML은 `application/problem+xml`입니다.

| 멤버 | 형식 | 규칙 | 실무에서 자주 틀리는 것 |
|---|---|---|---|
| `type` | URI 참조 | 문제 유형의 주 식별자. 없으면 `about:blank`로 간주 | 코드에 박은 문자열, 상대 URI |
| `title` | 문자열 | 유형에 대한 고정 요약. 발생마다 바뀌면 안 됨 | `detail`을 title에 넣기 |
| `status` | 정수 | 실제 HTTP 상태와 같아야 함(MUST) | 바디 400 / 응답 500 |
| `detail` | 문자열 | 이번 발생에 대한 사람용 설명 | 스택 트레이스·SQL·내부 클래스명 |
| `instance` | URI 참조 | 이번 발생의 식별자 또는 역참조 URI | 요청 경로를 그대로 넣기 |

`status`는 원문이 단호합니다. “Generators MUST use the same status code in the actual HTTP response, to assure that generic HTTP software that does not understand this format still behaves correctly.” 프록시·캐시·클라이언트 라이브러리는 여전히 HTTP 상태로 판단합니다. 바디의 `status`가 어긋나면 로그에는 400, 모니터링에는 500으로 남는 상황이 생깁니다.

### 1.2 type은 문서 URI, detail은 사람용

`type`은 절대 URI가 권장되고, 역참조하면 그 문제 유형의 문서가 나오는 게 이상적입니다. `https://api.example.com/problems/order-already-shipped` 같은 식입니다. `about:blank`는 “유형을 따로 정의하지 않았고 HTTP 상태 코드의 의미를 그대로 쓴다”는 뜻입니다.

`detail`에는 디버깅 정보를 넣지 않습니다. 원문은 “ought to focus on helping the client correct the problem, rather than giving debugging information”이고, “Consumers SHOULD NOT parse the detail member for information”입니다. `detail`은 기계가 파싱할 계약이 아닙니다. 클라이언트가 분기해야 하는 값은 확장 필드로 내려야 합니다.

### 1.3 확장 필드 — errors

검증 실패는 RFC 예시에도 나옵니다. `errors` 배열에 각 오류의 `pointer`(JSON Pointer)와 `detail`을 넣는 형태입니다.

```json
{
  "type": "https://example.net/validation-error",
  "title": "Your request is not valid.",
  "status": 422,
  "errors": [
    { "pointer": "#/age", "detail": "must be a positive integer" },
    { "pointer": "#/profile/color", "detail": "must be 'green', 'red' or 'blue'" }
  ]
}
```

표준 멤버가 아니므로 이름은 자유지만 `errors`·`errorCode`·`traceId` 정도가 관례입니다. 클라이언트가 `detail` 문자열을 정규식으로 파싱하기 시작하면 그 순간 계약이 깨집니다. `errors[].pointer`와 `errors[].code`를 계약으로 삼으세요.

## 2. Spring의 네 타입과 Boot 자동 구성

### 2.1 ProblemDetail · ErrorResponse · ErrorResponseException · ResponseEntityExceptionHandler

- `ProblemDetail`(6.0~): RFC 9457 문서의 컨테이너. `setProperty()`로 확장 필드를 담습니다.
- `ErrorResponse`: 상태·헤더·바디를 함께 노출하는 계약. Spring MVC의 내장 예외가 전부 구현합니다.
- `ErrorResponseException`: `ErrorResponse`의 기본 구현이자 도메인 예외의 베이스로 쓰기 좋은 `RuntimeException`.
- `ResponseEntityExceptionHandler`: MVC 예외를 한 번에 받는 `@ControllerAdvice` 베이스. 예외별 protected 메서드가 하나씩 있습니다.

마지막이 중요합니다. `handleException`이 잡는 예외는 정해져 있습니다. `HttpRequestMethodNotSupportedException`, `MethodArgumentNotValidException`, `HandlerMethodValidationException`, `HttpMessageNotReadableException`, `NoResourceFoundException`, `MaxUploadSizeExceededException`, `ErrorResponseException` 등 20종입니다. 목록에 없는 예외 — 다시 말해 **내가 만든 도메인 예외** — 는 여기로 오지 않습니다.

### 2.2 플래그만 켜면 생기는 빈틈

`spring.mvc.problemdetails.enabled=true`(기본값 `false`)를 켜면 Boot가 `ProblemDetailsExceptionHandler`를 등록합니다. 소스는 이렇습니다.

```java
@Configuration(proxyBeanMethods = false)
@ConditionalOnBooleanProperty("spring.mvc.problemdetails.enabled")
static class ProblemDetailsErrorHandlingConfiguration {

    @Bean
    @ConditionalOnMissingBean(ResponseEntityExceptionHandler.class)
    @Order(0)
    ProblemDetailsExceptionHandler problemDetailsExceptionHandler() {
        return new ProblemDetailsExceptionHandler();
    }
}
```

두 애노테이션이 이 글의 절반입니다. `@ConditionalOnMissingBean(ResponseEntityExceptionHandler.class)` — 내가 상속한 advice가 있으면 Boot가 물러납니다. `@Order(0)` — 내가 별도 advice로 특정 예외만 덮으려면 0보다 앞서야 합니다.

그리고 이 핸들러는 `ResponseEntityExceptionHandler`가 잡는 것만 잡습니다. 결과는 표처럼 갈립니다.

| 예외가 난 곳 | 플래그만 켰을 때 | 포맷 |
|---|---|---|
| MVC 내장 예외(검증·역직렬화·404 등) | `ProblemDetailsExceptionHandler` | `problem+json` |
| `ErrorResponseException`·`ResponseStatusException` | 같은 핸들러 | `problem+json` |
| 도메인 `RuntimeException` | 잡는 핸들러 없음 → `/error` | Boot 기본 JSON |
| 처리 안 된 예외 | `/error` | Boot 기본 JSON |
| 서블릿 필터·Security 예외 | DispatcherServlet 앞에서 끝남 → `/error` | Boot 기본 JSON 또는 빈 본문 |
| 필터의 `response.sendError()` | `/error` | Boot 기본 JSON |

즉 플래그를 켜고 끝내면 에러 포맷이 두 개가 됩니다. 실무에서는 `ResponseEntityExceptionHandler`를 상속한 `@RestControllerAdvice`를 직접 두는 쪽이 정석입니다. Boot의 자동 빈은 `@ConditionalOnMissingBean`으로 물러나고, 도메인 예외 핸들러를 같은 클래스에 둘 수 있습니다.

### 2.3 @Order와 같은 클래스 중복 매핑

Boot 자동 핸들러를 그대로 두고 특정 MVC 예외만 별도 advice로 덮고 싶다면 순서가 전부입니다. Framework 문서가 명시합니다. “You'll need to ensure your handler is ordered ahead of the one configured by Spring Boot whose order is 0.” spring-framework#35982에서도 유지보수자가 같은 답을 합니다. “If you want to be ahead of it, you need to set the order to anything less than 0.”

```java
@RestControllerAdvice
@Order(-1)   // Boot 자동 핸들러(0)보다 앞
class UploadProblemAdvice {

    @ExceptionHandler(MaxUploadSizeExceededException.class)
    ProblemDetail tooLarge(MaxUploadSizeExceededException ex) {
        ProblemDetail body = ProblemDetail.forStatusAndDetail(
                HttpStatus.CONTENT_TOO_LARGE, "업로드 가능한 크기를 넘었습니다.");
        body.setProperty("errorCode", "UPLOAD_TOO_LARGE");
        return body;
    }
}
```

반대로, 상속한 클래스 안에 `@ExceptionHandler(MethodArgumentNotValidException.class)`를 또 붙이면 기동이 실패합니다. 베이스의 `handleException`이 이미 그 예외를 매핑하고 있어 “Ambiguous @ExceptionHandler method mapped for …”가 납니다. 상속해서 쓸 때는 **오버라이드**만 하세요. `handleMethodArgumentNotValid`가 그 자리입니다.

## 3. Framework 7 / Boot 4에서 달라진 것

### 3.1 type의 기본값이 null이 됐다

Framework 6.2까지 `ProblemDetail`은 `type`을 `about:blank`로 초기화했습니다. 7.0부터 필드 기본값이 `null`입니다(spring-framework#35294). `ProblemDetailJacksonMixin`이 `@JsonInclude(NON_EMPTY)`를 갖고 있어 JSON에서 `type` 키가 통째로 빠집니다.

RFC상 `type`이 없으면 `about:blank`이므로 스펙 위반은 아닙니다. 문제는 계약 테스트입니다.

```java
// Boot 3.5까지 통과, Boot 4에서 실패
.andExpect(jsonPath("$.type").value("about:blank"));

// 어느 쪽이든 통과하는 형태
.andExpect(jsonPath("$.type").doesNotExist());
```

클라이언트 코드도 같습니다. `problem.getType()`이 `null`일 수 있으므로 비교 전에 null 처리가 필요합니다. `null`을 `about:blank`로 정규화하는 유틸 하나를 두는 편이 낫습니다.

### 3.2 instance를 자동으로 채우지 않는다

7.1 릴리스 노트의 문장입니다. “The `instance` field of `ProblemDetail` is no longer set automatically (#35969). Previously it was set to the request path, but RFC 9457 defines this as a URI identifier for a specific occurrence of the problem, potentially also returning information about the problem. A plain request path doesn't meet that definition.”

Boot 4.2가 Framework 7.1 기반이므로(4.2.0 릴리스 노트가 7.1.0을 가리킵니다) Boot 4.2부터는 `instance`가 응답에 없습니다. 4.1.1까지는 요청 경로가 들어갔습니다. 필요하면 직접 넣습니다.

```java
detail.setInstance(URI.create("/problems/" + errorId));
```

또는 `ErrorResponse.Interceptor`에서 한 번에 채웁니다(6.4절). 어느 쪽이든 요청 경로를 그대로 넣는 건 RFC의 의도와 다르다는 점을 기억하세요.

### 3.3 Jackson 3 — 믹스인이 빠지면 properties가 중첩된다

Boot 4의 기본 JSON 라이브러리는 Jackson 3입니다. `ProblemDetail`의 확장 필드를 최상위로 풀어 내는 일은 `ProblemDetailJacksonMixin`이 합니다. Boot는 자동 구성한 `JsonMapper`에 이 믹스인을 등록합니다.

```java
@Configuration(proxyBeanMethods = false)
@ConditionalOnClass(ProblemDetail.class)
static class JsonProblemDetailsConfiguration {

    @Bean
    ProblemDetailJsonMapperBuilderCustomizer problemDetailJsonMapperBuilderCustomizer() {
        return new ProblemDetailJsonMapperBuilderCustomizer();
    }

    static final class ProblemDetailJsonMapperBuilderCustomizer implements JsonMapperBuilderCustomizer {
        @Override
        public void customize(JsonMapper.Builder builder) {
            builder.addMixIn(ProblemDetail.class, ProblemDetailJacksonMixin.class);
        }
    }
}
```

함정은 필터나 Security 핸들러에서 `new ObjectMapper()`나 `new JsonMapper()`를 직접 만들어 직렬화할 때입니다. 믹스인이 없으니 결과가 이렇게 나옵니다.

```json
{
  "title": "Unauthorized",
  "status": 401,
  "properties": { "errorCode": "UNAUTHENTICATED" },
  "type": null
}
```

spring-boot#47298이 이 회귀를 다룹니다. Boot 4에서 믹스인은 “커스텀 `JsonMapper`를 주지 않았을 때” 적용되는 구조이고, 유지보수자의 설명도 그렇습니다. 해법은 두 가지입니다. Spring이 자동 구성한 `JsonMapper` 빈을 주입받거나, 아예 직접 쓰지 말고 `HandlerExceptionResolver`에 위임하거나.

### 3.4 처리 안 된 예외까지 problem+json으로

7.1에는 `WebMvcConfigurer.configureProblemDetails(ProblemDetailsConfigurer)`가 생겼고, `renderUnhandledExceptions(true)`를 켜면 `@ExceptionHandler`가 하나도 매칭되지 않은 예외도 ProblemDetail로 렌더됩니다. 기본값은 `false`입니다.

```java
@Configuration
class MvcConfig implements WebMvcConfigurer {

    @Override
    public void configureProblemDetails(ProblemDetailsConfigurer configurer) {
        configurer.renderUnhandledExceptions(true);
    }
}
```

이걸 켜도 **필터에서 끝난 예외**는 여전히 대상이 아닙니다. DispatcherServlet에 도달하지 않으니까요. 5절의 위임이 필요한 이유입니다.

## 4. 검증 에러 — 예외가 두 갈래다

### 4.1 MethodArgumentNotValidException

`@Valid @RequestBody`나 `@ModelAttribute` 커맨드 객체의 검증 실패입니다. `BindingResult`에 `FieldError`와 `ObjectError`가 담겨 옵니다. 기본 `detail`은 “Invalid request content.” 한 줄입니다.

### 4.2 HandlerMethodValidationException

컨트롤러 파라미터에 직접 붙인 제약(`@RequestParam @Min(0) int page`)은 6.1부터 내장 메서드 검증으로 처리되고, 이때는 다른 예외가 납니다. `HandlerMethodValidationException`은 `ParameterValidationResult` 목록을 갖고, `Visitor`로 파라미터 유형별 콜백을 받습니다(`requestParam`, `pathVariable`, `requestHeader`, `modelAttribute`, `requestBody`, `other` 등). 기본 `detail`은 “Validation failure”입니다.

클래스에 `@Validated`를 붙이는 옛 방식과 섞으면 더 나빠집니다. AOP 프록시를 타고 `ConstraintViolationException`이 나는데, MVC가 이걸 상태 코드로 매핑하지 않아 500이 됩니다.

```mermaid
flowchart TB
  Q["검증 대상"] --> B1["@Valid 커맨드 객체<br/>@RequestBody · @ModelAttribute"]
  Q --> B2["파라미터 제약<br/>@RequestParam · @PathVariable"]
  B1 --> X1["MethodArgumentNotValidException<br/>BindingResult"]
  B2 --> X2["HandlerMethodValidationException<br/>ParameterValidationResult"]
  X1 --> H1["handleMethodArgumentNotValid 오버라이드"]
  X2 --> H2["handleHandlerMethodValidationException 오버라이드"]
  H1 --> E["errors 확장 배열"]
  H2 --> E
```

### 4.3 두 핸들러를 모두 오버라이드한다

```java
@RestControllerAdvice
public class ApiProblemHandler extends ResponseEntityExceptionHandler {

    private static final URI TYPE_VALIDATION =
            URI.create("https://api.example.com/problems/validation");

    @Override
    protected ResponseEntity<Object> handleMethodArgumentNotValid(
            MethodArgumentNotValidException ex, HttpHeaders headers,
            HttpStatusCode status, WebRequest request) {

        ProblemDetail body = ex.getBody();
        body.setType(TYPE_VALIDATION);
        body.setDetail("요청 본문에 " + ex.getErrorCount() + "개의 오류가 있습니다.");
        body.setProperty("errors", ex.getBindingResult().getFieldErrors().stream()
                .map(ApiProblemHandler::toError)
                .toList());
        return handleExceptionInternal(ex, body, headers, status, request);
    }

    @Override
    protected ResponseEntity<Object> handleHandlerMethodValidationException(
            HandlerMethodValidationException ex, HttpHeaders headers,
            HttpStatusCode status, WebRequest request) {

        ProblemDetail body = ex.getBody();
        body.setType(TYPE_VALIDATION);
        body.setProperty("errors", ex.getParameterValidationResults().stream()
                .flatMap(result -> result.getResolvableErrors().stream()
                        .map(error -> Map.of(
                                "pointer", "#/" + result.getMethodParameter().getParameterName(),
                                "code", String.valueOf(error.getCode()),
                                "detail", String.valueOf(error.getDefaultMessage()))))
                .toList());
        return handleExceptionInternal(ex, body, headers, status, request);
    }

    private static Map<String, String> toError(FieldError error) {
        return Map.of(
                "pointer", "#/" + error.getField().replace('.', '/'),
                "code", String.valueOf(error.getCode()),
                "detail", String.valueOf(error.getDefaultMessage()));
    }
}
```

포인트 세 가지:

- `ex.getBody()`를 그대로 씁니다. 새로 만들면 `title`·`status`가 기본값에서 벗어납니다.
- 마지막은 `handleExceptionInternal`로 넘깁니다. 헤더·상태·`MessageSource` 해석이 여기서 한 번에 처리됩니다.
- `errors`의 순서는 보장되지 않습니다. 순서가 계약이면 정렬하세요.

### 4.4 반환값 검증 실패는 500이다

`HandlerMethodValidationException`은 입력 검증이면 400, **반환값** 검증이면 500입니다. 컨트롤러가 돌려준 DTO가 제약을 어기면 그건 서버 버그이므로 맞는 판단입니다. 다만 클라이언트에는 `detail`이 “Validation failure”로만 나가므로, 서버 로그에 원인을 남기지 않으면 추적이 안 됩니다.

## 5. Security·필터 예외 — @RestControllerAdvice가 못 보는 이유

### 5.1 필터는 DispatcherServlet 앞에 있다

`FilterChain`은 `DispatcherServlet` 앞단입니다. `ExceptionTranslationFilter`가 `AuthenticationException`과 `AccessDeniedException`을 잡아 `AuthenticationEntryPoint`(401)와 `AccessDeniedHandler`(403)로 넘깁니다. 이 지점에서 응답이 끝나므로 `@ExceptionHandler`는 호출될 기회가 없습니다.

이건 버그가 아니라 구조이고, RFC 9457 응답을 Security에 기본 제공하자는 요청은 아직 열려 있습니다(spring-security#13598, 2023년 등록·2026년 5월 갱신, 여전히 open).

```mermaid
flowchart TB
  C["클라이언트 요청"] --> F["서블릿 필터 체인<br/>Security 포함"]
  F -->|"필터에서 예외"| EP["EntryPoint · AccessDeniedHandler"]
  F -->|"통과"| D["DispatcherServlet"]
  D -->|"핸들러 예외"| R["ExceptionHandlerExceptionResolver"]
  R --> A["@RestControllerAdvice"]
  R --> B["ResponseEntityExceptionHandler 기본 처리"]
  A --> P["ProblemDetail"]
  B --> P
  EP -->|"위임"| R
  P --> J["application/problem+json"]
  F -->|"sendError"| ER["/error"]
  ER --> EC["ErrorController 교체"]
  EC --> J
```

### 5.2 HandlerExceptionResolver로 위임한다

EntryPoint에서 응답을 직접 쓰지 말고 MVC의 리졸버에 넘깁니다. 그러면 같은 advice·같은 `MessageSource`·같은 포맷을 씁니다.

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant F as Security 필터
  participant E as AuthenticationEntryPoint
  participant R as HandlerExceptionResolver
  participant A as ApiProblemHandler
  C->>F: 토큰 없이 요청
  F->>E: AuthenticationException
  E->>R: resolveException(handler=null)
  R->>A: @ExceptionHandler 매칭
  A-->>R: ProblemDetail 401, WWW-Authenticate
  R-->>E: ModelAndView null, 응답 기록 완료
  E-->>C: application/problem+json
```

```java
@Component
public class ProblemAuthenticationEntryPoint implements AuthenticationEntryPoint {

    private final HandlerExceptionResolver resolver;

    public ProblemAuthenticationEntryPoint(
            @Qualifier("handlerExceptionResolver") HandlerExceptionResolver resolver) {
        this.resolver = resolver;
    }

    @Override
    public void commence(HttpServletRequest request, HttpServletResponse response,
                         AuthenticationException authException) {
        resolver.resolveException(request, response, null, authException);
    }
}
```

`AccessDeniedHandler`도 같은 모양입니다(`handle` 메서드). Security 설정에 연결합니다.

```java
http.exceptionHandling(ex -> ex
        .authenticationEntryPoint(problemAuthenticationEntryPoint)
        .accessDeniedHandler(problemAccessDeniedHandler));
```

advice 쪽은 이렇게 받습니다. 401에는 `WWW-Authenticate`가 필요하므로 `ProblemDetail`이 아니라 `ResponseEntity`로 반환합니다. RFC 9110은 401 응답에 challenge 헤더를 MUST로 요구합니다.

```java
@ExceptionHandler(AuthenticationException.class)
ResponseEntity<ProblemDetail> handleAuthentication(AuthenticationException ex) {
    ProblemDetail body = ProblemDetail.forStatusAndDetail(
            HttpStatus.UNAUTHORIZED, "인증 정보가 없거나 만료되었습니다.");
    body.setType(URI.create("https://api.example.com/problems/unauthenticated"));
    body.setProperty("errorCode", "UNAUTHENTICATED");
    return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
            .header(HttpHeaders.WWW_AUTHENTICATE, "Bearer")
            .body(body);
}
```

주의할 점:

- advice는 전역이어야 합니다. `@RestControllerAdvice(assignableTypes = …)`처럼 범위를 좁히면 handler가 `null`인 위임 호출에서 매칭되지 않습니다.
- `resolveException`은 `handler`에 `null`을 넘깁니다. `ExceptionHandlerExceptionResolver`는 이 경우 ControllerAdvice 캐시에서만 찾습니다.
- 응답이 이미 커밋된 뒤에는 아무것도 쓸 수 없습니다. EntryPoint에서 `response.getWriter()`를 먼저 건드리지 마세요.

### 5.3 /error까지 같은 포맷으로

필터의 `sendError()`, 처리 안 된 예외, 정적 자원 404는 컨테이너가 `/error`로 보냅니다. 여기서 나오는 게 Boot 기본 JSON입니다. `ErrorController`를 구현하면 `BasicErrorController`가 물러납니다(`@ConditionalOnMissingBean(value = ErrorController.class, search = SearchStrategy.CURRENT)`).

Boot 4에서 패키지가 바뀌었습니다. `org.springframework.boot.webmvc.error.ErrorController`이고, `BasicErrorController`는 `${spring.web.error.path:${error.path:/error}}`에 매핑됩니다. 3.x의 `server.error.path`가 아니라 `spring.web.error.path`가 먼저 읽힙니다.

```java
@RestController
class ProblemErrorController implements ErrorController {

    @RequestMapping("${spring.web.error.path:${error.path:/error}}")
    ResponseEntity<ProblemDetail> error(HttpServletRequest request) {
        Object code = request.getAttribute(RequestDispatcher.ERROR_STATUS_CODE);
        int status = (code instanceof Integer value) ? value : 500;

        ProblemDetail body = ProblemDetail.forStatusAndDetail(
                HttpStatusCode.valueOf(status), status >= 500
                        ? "요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요."
                        : "요청을 처리할 수 없습니다.");
        body.setType(URI.create("https://api.example.com/problems/http-" + status));
        body.setProperty("errorCode", "HTTP_" + status);

        Object path = request.getAttribute(RequestDispatcher.ERROR_REQUEST_URI);
        if (path != null) {
            body.setProperty("path", path);
        }
        return ResponseEntity.status(status).body(body);
    }
}
```

여기서 5xx의 `detail`에 예외 메시지를 넣지 않는 게 중요합니다. 컨테이너까지 올라온 예외 메시지에는 SQL·파일 경로·내부 호스트명이 섞이기 쉽습니다.

## 6. 상태 코드·에러 코드·로깅

### 6.1 400과 422와 409

| 상황 | 코드 | 주의 |
|---|---|---|
| JSON 문법 오류, 타입 불일치, 필드 제약 위반 | `400` | 가장 흔한 기본값 |
| 문법은 맞지만 비즈니스 규칙·상태 전이 위반 | `422` | RFC 9110의 이름은 Unprocessable Content |
| 중복 리소스, 낙관적 락 버전 충돌, 멱등성 키 지문 불일치 | `409` | 재시도 가능 여부를 `detail`에 적는다 |
| 인증 없음·만료 | `401` | `WWW-Authenticate` 필수 |
| 권한 없음 / 존재를 숨길 때 | `403` / `404` | IDOR 방어는 404 쪽이 안전 |
| 요청 한도 초과 | `429` | `Retry-After`를 함께 |

Framework 7에서 `HttpStatus`가 RFC 9110에 맞춰 정리됐습니다. 422는 `UNPROCESSABLE_CONTENT`이고 `UNPROCESSABLE_ENTITY`는 deprecated입니다. 413도 `PAYLOAD_TOO_LARGE` 대신 `CONTENT_TOO_LARGE`를 씁니다. 코드에 옛 상수가 남아 있으면 컴파일 경고로 드러납니다.

422를 쓸지 400을 쓸지는 팀 규칙입니다. 다만 한 API 안에서 섞이면 클라이언트가 분기할 수 없습니다. “필드 검증은 400, 상태 전이는 422”처럼 한 줄로 정해 두세요.

### 6.2 에러 코드는 type과 확장 필드로

`type` URI를 에러 코드의 정본으로 쓰면 문서·모니터링·클라이언트가 같은 식별자를 공유합니다.

```text
https://api.example.com/problems/order-already-shipped
https://api.example.com/problems/idempotency-key-conflict
https://api.example.com/problems/validation
```

`type`은 유형, `errorCode`는 코드, `detail`은 이번 발생이라는 3층이 가장 다루기 쉽습니다. `errorCode`를 `type`의 마지막 조각과 같게 두면 로그 집계가 쉬워집니다.

### 6.3 로깅은 4xx와 5xx를 나눈다

- **4xx**: `WARN`(또는 `INFO`)으로 남기고 스택 트레이스를 생략합니다. 남길 것은 `type`, `errorCode`, HTTP 상태, 경로, 사용자·테넌트 식별자, 검증 실패 필드 목록입니다.
- **5xx**: `ERROR` + 스택 트레이스 + 상관 ID. 상관 ID(`errorId`)를 응답의 확장 필드로 내려 고객 문의와 로그를 잇습니다.

```java
@ExceptionHandler(Exception.class)
ResponseEntity<ProblemDetail> handleUnexpected(Exception ex, HttpServletRequest request) {
    String errorId = UUID.randomUUID().toString();
    log.error("Unhandled error errorId={} path={}", errorId, request.getRequestURI(), ex);

    ProblemDetail body = ProblemDetail.forStatusAndDetail(
            HttpStatus.INTERNAL_SERVER_ERROR,
            "요청을 처리하지 못했습니다. 문의 시 아래 ID를 알려 주세요.");
    body.setType(URI.create("https://api.example.com/problems/internal-error"));
    body.setProperty("errorId", errorId);
    return ResponseEntity.internalServerError().body(body);
}
```

주의: 이 catch-all 핸들러는 반드시 **advice 안에서 가장 약한 우선순위**에 두세요. `@Order(Ordered.HIGHEST_PRECEDENCE)`가 붙은 별도 advice에 `@ExceptionHandler(Exception.class)`를 두면, `NoResourceFoundException` 같은 4xx까지 전부 500으로 바뀝니다. `ExceptionHandlerExceptionResolver`는 advice를 순서대로 보면서 “매칭되는 핸들러가 하나라도 있는 첫 advice”를 쓰기 때문입니다.

### 6.4 i18n과 공통 필드는 한 곳에서

`ResponseEntityExceptionHandler`는 `MessageSource`를 씁니다. 코드 규칙은 `ErrorResponse`에 정해져 있습니다.

| 대상 | 코드 |
|---|---|
| type | `problemDetail.type.<예외 FQCN>` |
| title | `problemDetail.title.<예외 FQCN>` |
| detail | `problemDetail.<예외 FQCN>[접미사]` |

```properties
problemDetail.type.com.example.order.OrderNotFoundException=https://api.example.com/problems/order-not-found
problemDetail.title.com.example.order.OrderNotFoundException=주문을 찾을 수 없습니다
problemDetail.com.example.order.OrderNotFoundException=주문 {0}을 찾을 수 없습니다.
```

`type`으로 해석되는 값은 `URI.create()`에 그대로 들어가므로 인코딩된 URI 문자열이어야 합니다.

공통 확장 필드는 `ErrorResponse.Interceptor`로 중앙 주입합니다. 6.2부터 있고, 7.1부터는 요청까지 받는 오버로드가 기본 호출 경로입니다.

```java
@Configuration
class ProblemDetailsConfig implements WebMvcConfigurer {

    @Override
    public void addErrorResponseInterceptors(List<ErrorResponse.Interceptor> interceptors) {
        interceptors.add(new ErrorResponse.Interceptor() {
            @Override
            public void handleError(ProblemDetail detail, ErrorResponse errorResponse, HttpRequest request) {
                detail.setProperty("timestamp", Instant.now().toString());
                detail.setProperty("traceId", MDC.get("traceId"));
            }
        });
    }
}
```

`ErrorResponse.Interceptor`의 추상 메서드는 요청 없는 2인자 쪽이라 3인자 람다는 컴파일되지 않습니다. 요청이 필요하면 위처럼 익명 클래스로 3인자 메서드를 오버라이드하세요.

## 7. 테스트 — 포맷을 계약으로 고정한다

### 7.1 MockMvc로 미디어 타입과 확장 필드를 본다

Boot 4에서 `@WebMvcTest`의 패키지가 바뀌었습니다(`org.springframework.boot.webmvc.test.autoconfigure`). `@ControllerAdvice`는 슬라이스에 함께 스캔됩니다.

```java
@WebMvcTest(OrderController.class)
class OrderProblemContractTest {

    @Autowired MockMvc mockMvc;

    @MockitoBean OrderService orderService;

    @Test
    void validationErrorUsesProblemJson() throws Exception {
        mockMvc.perform(post("/api/orders")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"itemId":"A-100","quantity":0}
                                """))
                .andExpect(status().isBadRequest())
                .andExpect(content().contentTypeCompatibleWith(MediaType.APPLICATION_PROBLEM_JSON))
                .andExpect(jsonPath("$.type").value("https://api.example.com/problems/validation"))
                .andExpect(jsonPath("$.status").value(400))
                .andExpect(jsonPath("$.errors[0].pointer").value("#/quantity"))
                .andExpect(jsonPath("$.properties").doesNotExist())
                .andExpect(jsonPath("$.instance").doesNotExist());
    }
}
```

`contentTypeCompatibleWith`를 쓰는 이유는 `application/problem+json`에 `charset` 같은 파라미터가 붙어도 통과시키기 위해서입니다. `jsonPath("$.properties").doesNotExist()`는 직렬화 믹스인이 살아 있는지 보는 가장 싼 테스트입니다.

### 7.2 버전 차이를 단언에 반영한다

업그레이드 때 깨지는 단언은 대개 두 줄입니다. `"type": "about:blank"`와 `$.instance`. 둘 다 “없음”을 단언하면 6.2~7.1 어디서든 통과합니다. 반대로 7.1의 동작을 못 박고 싶다면 `$.instance`가 없는 것을 계약으로 삼으세요.

### 7.3 Security 401도 같은 포맷인지 본다

```java
@SpringBootTest
@AutoConfigureMockMvc
class SecurityProblemTest {

    @Autowired MockMvc mockMvc;

    @Test
    void unauthenticatedRequestReturnsProblemJson() throws Exception {
        mockMvc.perform(get("/api/orders/42"))
                .andExpect(status().isUnauthorized())
                .andExpect(header().string(HttpHeaders.WWW_AUTHENTICATE, "Bearer"))
                .andExpect(content().contentTypeCompatibleWith(MediaType.APPLICATION_PROBLEM_JSON))
                .andExpect(jsonPath("$.errorCode").value("UNAUTHENTICATED"));
    }
}
```

Boot 4에서는 `@SpringBootTest`만으로 MockMvc가 주입되지 않습니다. `@AutoConfigureMockMvc`를 꼭 붙이세요. 이 주제는 [Spring Boot 테스트 실무 전략](/posts/spring-boot-testing-strategy/)에서 더 자세히 다뤘습니다.

## 마무리

에러 응답 통일은 `@RestControllerAdvice` 하나로 끝나지 않습니다. 예외가 지나가는 경로가 네 개(핸들러, 필터, 컨테이너 `/error`, 비동기)이기 때문입니다. 정리하면 이렇습니다.

- `ResponseEntityExceptionHandler`를 상속한 전역 advice 하나를 둔다. 플래그는 켜지 않는다.
- 검증 예외 두 갈래를 모두 오버라이드하고 `errors` 확장을 만든다.
- Security의 EntryPoint·AccessDeniedHandler는 `HandlerExceptionResolver`로 위임한다.
- `/error`는 `ErrorController`로 교체해 마지막 구멍을 막는다.
- `type`은 문서 URI, `errorCode`는 확장 필드, `detail`은 사람용. 스택 트레이스는 로그로만.
- `type`·`instance`의 버전 차이를 계약 테스트에 반영한다.

체크리스트로 남깁니다.

- [ ] `spring.mvc.problemdetails.enabled`를 켰다면, 도메인 예외도 `problem+json`인가?
- [ ] Boot 자동 핸들러(order 0)와 내 advice의 순서가 의도대로인가?
- [ ] 상속한 클래스에 같은 예외의 `@ExceptionHandler`를 중복 선언하지 않았는가?
- [ ] `MethodArgumentNotValidException`과 `HandlerMethodValidationException`을 모두 잡는가?
- [ ] 필터·Security 예외가 `/error` 기본 JSON으로 새지 않는가?
- [ ] 5xx 응답에 스택 트레이스·SQL·내부 클래스명이 없는가?
- [ ] `errors` 배열의 필드 이름이 클라이언트 계약과 같은가?
- [ ] 계약 테스트가 `type`·`instance`의 버전 차이를 흡수하는가?

관련해서 [Spring @Transactional 실무 함정](/posts/spring-transactional-pitfalls/), [API 멱등성 키 실무 설계](/posts/idempotency-key-design/), [Spring Boot 테스트 실무 전략](/posts/spring-boot-testing-strategy/), [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/), [API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/), [Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/)를 같이 보면 좋습니다.
