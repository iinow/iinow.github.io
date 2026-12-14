---
layout: post
title: "Spring Boot Error Handling and RFC 9457 Problem Details — From @RestControllerAdvice to Security Delegation and Validation"
summary: "Why one API returns five error shapes, and how to collapse them: Boot auto-config gaps, Framework 7 type and instance changes, validation, Security, /error."
image: /img/og/spring-boot-error-handling-problem-details-en.png
image_alt: "Spring Boot Error Handling and RFC 9457 Problem Details — From @RestControllerAdvice to Security Delegation and Validation"
category: Dev
lang: en
ref: spring-boot-error-handling-problem-details
permalink: /en/posts/spring-boot-error-handling-problem-details/
---

<dl class="facts">
  <div><dt>Standard</dt><dd>RFC 9457</dd></div>
  <div><dt>Media type</dt><dd class="long">problem+json</dd></div>
  <div><dt>Boot advice</dt><dd>order 0</dd></div>
  <div><dt>Validation</dt><dd>2 types</dd></div>
</dl>

## “400 looks fine, 401 had an empty body”

Put the error responses of one API side by side during an incident and you get this.

- Field validation failed: `400` + `{"detail":"Invalid request content.","status":400,"title":"Bad Request"}`
- Token expired: `401` with no body
- Unknown order: `404` + `{"timestamp":"…","status":404,"error":"Not Found","path":"/api/orders/42"}`
- Duplicate request: `500` + the same Boot JSON
- Missing permission: `403` + an HTML error page

That is five error formats for one client. Either you write five parsers, or you give up on `detail` and branch on `status` alone. Both are bad.

The cause is rarely your code. It is **the path the exception takes**. An exception inside Spring MVC, an exception with no `@ExceptionHandler`, an exception that ends in a filter, an exception handed to `sendError()` — each one lands somewhere different. This post walks through collapsing those paths into one on Spring Boot 4.2 (Framework 7.1), and the traps you will hit on the way.

1. You set `spring.mvc.problemdetails.enabled=true` and your domain exceptions still return Boot JSON.
2. The `"type": "about:blank"` assertion in your contract test breaks after the upgrade.
3. `instance` disappears from responses and your client logs look empty.
4. A `ProblemDetail` built in a filter comes out wrapped in `"properties": {…}`.
5. You handle `MethodArgumentNotValidException` only, so `?page=-1` returns 500.
6. Security's 401 and 403 are the only responses left with a different shape.

## 1. RFC 9457 — five members and extensions

### 1.1 Every standard member is optional

RFC 9457 replaced RFC 7807 (July 2023). The media type is unchanged: `application/problem+json` for JSON, `application/problem+xml` for XML.

| Member | Type | Rule | What teams get wrong |
|---|---|---|---|
| `type` | URI reference | Primary identifier of the problem type. Absent means `about:blank` | Hard-coded strings, relative URIs |
| `title` | string | Fixed summary of the type. Must not change per occurrence | Putting `detail` into title |
| `status` | integer | Must equal the actual HTTP status (MUST) | Body 400, response 500 |
| `detail` | string | Human-readable explanation for this occurrence | Stack traces, SQL, internal class names |
| `instance` | URI reference | Identifier of this occurrence, or a dereferenceable URI | Filling it with the request path |

The spec is blunt about `status`: “Generators MUST use the same status code in the actual HTTP response, to assure that generic HTTP software that does not understand this format still behaves correctly.” Proxies, caches, and client libraries still decide on the HTTP status. When the body disagrees, your logs say 400 and your dashboards say 500.

### 1.2 type is a documentation URI, detail is for humans

`type` should be an absolute URI, and ideally dereferencing it returns documentation for that problem type, such as `https://api.example.com/problems/order-already-shipped`. `about:blank` means “no specific type is defined; use the semantics of the HTTP status code.”

Do not put debugging information in `detail`. The spec says it “ought to focus on helping the client correct the problem, rather than giving debugging information”, and “Consumers SHOULD NOT parse the detail member for information.” `detail` is not a machine contract. Anything a client needs to branch on belongs in an extension member.

### 1.3 Extension members — errors

Validation failures appear in the RFC itself: an `errors` array where each entry carries a `pointer` (JSON Pointer) and a `detail`.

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

The name is yours to choose, since it is not a standard member, but `errors`, `errorCode`, and `traceId` have become conventional. The moment a client starts parsing `detail` with a regex, your contract is gone. Make `errors[].pointer` and `errors[].code` the contract instead.

## 2. Spring's four types and Boot auto-configuration

### 2.1 ProblemDetail, ErrorResponse, ErrorResponseException, ResponseEntityExceptionHandler

- `ProblemDetail` (6.0+): the container for an RFC 9457 document. `setProperty()` adds extension members.
- `ErrorResponse`: the contract that exposes status, headers, and body together. Every built-in Spring MVC exception implements it.
- `ErrorResponseException`: the default `ErrorResponse` implementation and a convenient `RuntimeException` base for domain exceptions.
- `ResponseEntityExceptionHandler`: the `@ControllerAdvice` base class that catches MVC exceptions, with one protected method per exception.

That last one matters. The exceptions `handleException` catches are a fixed list of twenty: `HttpRequestMethodNotSupportedException`, `MethodArgumentNotValidException`, `HandlerMethodValidationException`, `HttpMessageNotReadableException`, `NoResourceFoundException`, `MaxUploadSizeExceededException`, `ErrorResponseException`, and so on. Anything not on the list — in other words, **your domain exception** — never reaches it.

### 2.2 What the flag alone leaves open

Setting `spring.mvc.problemdetails.enabled=true` (default `false`) makes Boot register a `ProblemDetailsExceptionHandler`. The source is short.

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

Two annotations carry half of this post. `@ConditionalOnMissingBean(ResponseEntityExceptionHandler.class)` backs off as soon as you declare your own subclass. `@Order(0)` means a separate advice that wants to override a specific exception must come before order 0.

And this handler only handles what `ResponseEntityExceptionHandler` handles, so the results split like this.

| Where the exception happened | Flag only | Format |
|---|---|---|
| Built-in MVC exceptions (validation, deserialization, 404) | `ProblemDetailsExceptionHandler` | `problem+json` |
| `ErrorResponseException`, `ResponseStatusException` | Same handler | `problem+json` |
| Domain `RuntimeException` | No handler → `/error` | Boot default JSON |
| Unhandled exception | `/error` | Boot default JSON |
| Servlet filter or Security exception | Ends before DispatcherServlet → `/error` | Boot default JSON or empty body |
| `response.sendError()` from a filter | `/error` | Boot default JSON |

Turn the flag on and stop there, and you have two error formats. In practice the more reliable setup is to declare your own `@RestControllerAdvice` that extends `ResponseEntityExceptionHandler`. Boot's bean backs off through `@ConditionalOnMissingBean`, and you can keep domain handlers in the same class.

### 2.3 @Order, and duplicate mappings in one class

If you want to keep Boot's handler and override one MVC exception with a separate advice, ordering is everything. The Framework reference states it: “You'll need to ensure your handler is ordered ahead of the one configured by Spring Boot whose order is 0.” In spring-framework#35982 the maintainer gives the same answer: “If you want to be ahead of it, you need to set the order to anything less than 0.”

```java
@RestControllerAdvice
@Order(-1)   // ahead of Boot's handler at order 0
class UploadProblemAdvice {

    @ExceptionHandler(MaxUploadSizeExceededException.class)
    ProblemDetail tooLarge(MaxUploadSizeExceededException ex) {
        ProblemDetail body = ProblemDetail.forStatusAndDetail(
                HttpStatus.CONTENT_TOO_LARGE, "The upload exceeds the allowed size.");
        body.setProperty("errorCode", "UPLOAD_TOO_LARGE");
        return body;
    }
}
```

The opposite mistake fails at startup. Add `@ExceptionHandler(MethodArgumentNotValidException.class)` inside a class that already extends the base, and the base's `handleException` already maps that exception, so you get “Ambiguous @ExceptionHandler method mapped for …”. When you extend, **override**; `handleMethodArgumentNotValid` is the hook.

## 3. What changed in Framework 7 and Boot 4

### 3.1 type now defaults to null

Up to Framework 6.2, `ProblemDetail` initialised `type` to `about:blank`. Since 7.0 the field defaults to `null` (spring-framework#35294). `ProblemDetailJacksonMixin` carries `@JsonInclude(NON_EMPTY)`, so the `type` key disappears from the JSON entirely.

That is not a spec violation: an absent `type` means `about:blank`. The problem is contract tests.

```java
// Passes up to Boot 3.5, fails on Boot 4
.andExpect(jsonPath("$.type").value("about:blank"));

// Passes either way
.andExpect(jsonPath("$.type").doesNotExist());
```

Client code has the same issue. `problem.getType()` can now be `null`, so check for null before comparing. A small helper that normalises `null` to `about:blank` is worth having.

### 3.2 instance is no longer filled in

From the 7.1 release notes: “The `instance` field of `ProblemDetail` is no longer set automatically (#35969). Previously it was set to the request path, but RFC 9457 defines this as a URI identifier for a specific occurrence of the problem, potentially also returning information about the problem. A plain request path doesn't meet that definition.”

Boot 4.2 is built on Framework 7.1 (the 4.2.0 release notes point at 7.1.0), so from 4.2 the `instance` member is gone. Up to 4.1.1 the request path was still written in. If you want it, set it yourself.

```java
detail.setInstance(URI.create("/problems/" + errorId));
```

Or fill it centrally with an `ErrorResponse.Interceptor` (section 6.4). Either way, remember that copying the request path in is not what the RFC intends.

### 3.3 Jackson 3 — without the mixin, properties get nested

Boot 4 uses Jackson 3 by default. Flattening `ProblemDetail`'s extension members into top-level JSON fields is the job of `ProblemDetailJacksonMixin`, and Boot registers that mixin on the `JsonMapper` it auto-configures.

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

The trap appears when a filter or a Security handler creates `new ObjectMapper()` or `new JsonMapper()` and serializes with it. Without the mixin you get this.

```json
{
  "title": "Unauthorized",
  "status": 401,
  "properties": { "errorCode": "UNAUTHENTICATED" },
  "type": null
}
```

spring-boot#47298 covers this regression. In Boot 4 the mixin is applied when no custom `JsonMapper` is supplied, as the maintainer explains. There are two ways out: inject the auto-configured `JsonMapper` bean, or do not serialize directly at all and delegate to the `HandlerExceptionResolver` instead.

### 3.4 Even unhandled exceptions, as problem+json

7.1 added `WebMvcConfigurer.configureProblemDetails(ProblemDetailsConfigurer)`. Calling `renderUnhandledExceptions(true)` renders exceptions that match no `@ExceptionHandler` at all as ProblemDetail. The default is `false`.

```java
@Configuration
class MvcConfig implements WebMvcConfigurer {

    @Override
    public void configureProblemDetails(ProblemDetailsConfigurer configurer) {
        configurer.renderUnhandledExceptions(true);
    }
}
```

Turning it on still does not cover **exceptions that end in a filter**, because they never reach the DispatcherServlet. That is why section 5 exists.

## 4. Validation errors come in two shapes

### 4.1 MethodArgumentNotValidException

This is a failed validation of an `@Valid @RequestBody` or `@ModelAttribute` command object. The `BindingResult` carries `FieldError` and `ObjectError` entries. The default `detail` is the single line “Invalid request content.”

### 4.2 HandlerMethodValidationException

Constraints placed directly on controller parameters (`@RequestParam @Min(0) int page`) have been handled by built-in method validation since 6.1, and they raise a different exception. `HandlerMethodValidationException` carries a list of `ParameterValidationResult` and offers a `Visitor` with callbacks per parameter type (`requestParam`, `pathVariable`, `requestHeader`, `modelAttribute`, `requestBody`, `other`). Its default `detail` is “Validation failure”.

Mixing in the older class-level `@Validated` makes things worse. Validation then runs through an AOP proxy and raises `ConstraintViolationException`, which MVC does not map to a status, so you get a 500.

```mermaid
flowchart TB
  Q["What is being validated"] --> B1["@Valid command object<br/>@RequestBody · @ModelAttribute"]
  Q --> B2["Parameter constraints<br/>@RequestParam · @PathVariable"]
  B1 --> X1["MethodArgumentNotValidException<br/>BindingResult"]
  B2 --> X2["HandlerMethodValidationException<br/>ParameterValidationResult"]
  X1 --> H1["Override handleMethodArgumentNotValid"]
  X2 --> H2["Override handleHandlerMethodValidationException"]
  H1 --> E["errors extension array"]
  H2 --> E
```

### 4.3 Override both handlers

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
        body.setDetail("The request body has " + ex.getErrorCount() + " invalid field(s).");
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

Three things to note:

- Use `ex.getBody()` as is. Building a fresh `ProblemDetail` loses the `title` and `status` the framework derived.
- Finish with `handleExceptionInternal`. Headers, status, and `MessageSource` resolution are applied there in one place.
- The order of `errors` is not guaranteed. Sort it if order is part of your contract.

### 4.4 Return value validation is a 500

`HandlerMethodValidationException` is a 400 for input validation and a 500 for **return value** validation. A DTO your controller produced that violates its own constraints is a server bug, so the status is right. But the client only ever sees “Validation failure”, so if you do not log the cause on the server, the trace ends there.

## 5. Security and filter exceptions — what @RestControllerAdvice cannot see

### 5.1 Filters sit in front of DispatcherServlet

`FilterChain` runs before `DispatcherServlet`. `ExceptionTranslationFilter` catches `AuthenticationException` and `AccessDeniedException` and hands them to an `AuthenticationEntryPoint` (401) and an `AccessDeniedHandler` (403). The response is finished at that point, so `@ExceptionHandler` never gets a chance.

That is structure, not a bug, and the request for RFC 9457 responses out of the box is still open (spring-security#13598, filed in 2023, updated May 2026, still open).

```mermaid
flowchart TB
  C["Client request"] --> F["Servlet filter chain<br/>including Security"]
  F -->|"exception in a filter"| EP["EntryPoint · AccessDeniedHandler"]
  F -->|"passes"| D["DispatcherServlet"]
  D -->|"handler exception"| R["ExceptionHandlerExceptionResolver"]
  R --> A["@RestControllerAdvice"]
  R --> B["ResponseEntityExceptionHandler defaults"]
  A --> P["ProblemDetail"]
  B --> P
  EP -->|"delegates"| R
  P --> J["application/problem+json"]
  F -->|"sendError"| ER["/error"]
  ER --> EC["Replaced ErrorController"]
  EC --> J
```

### 5.2 Delegate to the HandlerExceptionResolver

Do not write the response by hand in the entry point. Hand the exception to MVC's resolver, and you get the same advice, the same `MessageSource`, and the same format.

```mermaid
sequenceDiagram
  participant C as Client
  participant F as Security filter
  participant E as AuthenticationEntryPoint
  participant R as HandlerExceptionResolver
  participant A as ApiProblemHandler
  C->>F: request without a token
  F->>E: AuthenticationException
  E->>R: resolveException(handler=null)
  R->>A: matching @ExceptionHandler
  A-->>R: ProblemDetail 401, WWW-Authenticate
  R-->>E: ModelAndView null, response written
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

The `AccessDeniedHandler` looks the same, with a `handle` method. Wire both into the Security configuration.

```java
http.exceptionHandling(ex -> ex
        .authenticationEntryPoint(problemAuthenticationEntryPoint)
        .accessDeniedHandler(problemAccessDeniedHandler));
```

On the advice side, return a `ResponseEntity` rather than a bare `ProblemDetail`, because a 401 needs `WWW-Authenticate`. RFC 9110 makes the challenge header a MUST for 401.

```java
@ExceptionHandler(AuthenticationException.class)
ResponseEntity<ProblemDetail> handleAuthentication(AuthenticationException ex) {
    ProblemDetail body = ProblemDetail.forStatusAndDetail(
            HttpStatus.UNAUTHORIZED, "Credentials are missing or expired.");
    body.setType(URI.create("https://api.example.com/problems/unauthenticated"));
    body.setProperty("errorCode", "UNAUTHENTICATED");
    return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
            .header(HttpHeaders.WWW_AUTHENTICATE, "Bearer")
            .body(body);
}
```

Details that matter:

- The advice must be global. Narrow it with `@RestControllerAdvice(assignableTypes = …)` and the delegated call, where `handler` is `null`, will not match.
- `resolveException` passes `null` as the handler. `ExceptionHandlerExceptionResolver` then looks only in its ControllerAdvice cache.
- Nothing can be written after the response is committed. Do not touch `response.getWriter()` in the entry point first.

### 5.3 Bring /error into the same format

`sendError()` from a filter, unhandled exceptions, and a 404 on a static resource all end up dispatched to `/error` by the container. That is where Boot's default JSON comes from. Implement `ErrorController` and `BasicErrorController` backs off (`@ConditionalOnMissingBean(value = ErrorController.class, search = SearchStrategy.CURRENT)`).

The package changed in Boot 4: it is `org.springframework.boot.webmvc.error.ErrorController`, and `BasicErrorController` maps `${spring.web.error.path:${error.path:/error}}`. Boot 4 reads `spring.web.error.path`, not 3.x's `server.error.path`.

```java
@RestController
class ProblemErrorController implements ErrorController {

    @RequestMapping("${spring.web.error.path:${error.path:/error}}")
    ResponseEntity<ProblemDetail> error(HttpServletRequest request) {
        Object code = request.getAttribute(RequestDispatcher.ERROR_STATUS_CODE);
        int status = (code instanceof Integer value) ? value : 500;

        ProblemDetail body = ProblemDetail.forStatusAndDetail(
                HttpStatusCode.valueOf(status), status >= 500
                        ? "The request could not be completed. Please try again shortly."
                        : "The request could not be processed.");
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

Do not put the exception message into `detail` for 5xx. Messages that reach the container tend to carry SQL, file paths, and internal host names.

## 6. Status codes, error codes, logging

### 6.1 400, 422, 409

| Situation | Code | Note |
|---|---|---|
| JSON syntax error, type mismatch, field constraint violation | `400` | The usual default |
| Well-formed but violates a business rule or state transition | `422` | RFC 9110 calls it Unprocessable Content |
| Duplicate resource, optimistic lock version clash, idempotency fingerprint mismatch | `409` | Say whether a retry can succeed |
| Missing or expired credentials | `401` | `WWW-Authenticate` required |
| Not allowed / hide existence | `403` / `404` | 404 is the safer IDOR default |
| Over the request quota | `429` | Include `Retry-After` |

Framework 7 tidied `HttpStatus` against RFC 9110. 422 is `UNPROCESSABLE_CONTENT`, and `UNPROCESSABLE_ENTITY` is deprecated. 413 uses `CONTENT_TOO_LARGE` instead of `PAYLOAD_TOO_LARGE`. If old constants are left in your code, deprecation warnings will tell you.

Whether you use 422 or 400 is a team decision, but mixing them within one API leaves clients unable to branch. Write it down as one line: field validation is 400, state transitions are 422.

### 6.2 Error codes live in type and an extension

Making the `type` URI the canonical error identifier lets documentation, monitoring, and clients share one string.

```text
https://api.example.com/problems/order-already-shipped
https://api.example.com/problems/idempotency-key-conflict
https://api.example.com/problems/validation
```

Three layers work best: `type` for the kind, `errorCode` for the code, `detail` for this occurrence. Keeping `errorCode` equal to the last segment of `type` makes log aggregation trivial.

### 6.3 Log 4xx and 5xx differently

- **4xx**: `WARN` (or `INFO`) without a stack trace. Log `type`, `errorCode`, HTTP status, path, user or tenant identifier, and the list of failed fields.
- **5xx**: `ERROR` with the stack trace and a correlation ID. Return that ID (`errorId`) as an extension member so a support ticket and a log line can be joined.

```java
@ExceptionHandler(Exception.class)
ResponseEntity<ProblemDetail> handleUnexpected(Exception ex, HttpServletRequest request) {
    String errorId = UUID.randomUUID().toString();
    log.error("Unhandled error errorId={} path={}", errorId, request.getRequestURI(), ex);

    ProblemDetail body = ProblemDetail.forStatusAndDetail(
            HttpStatus.INTERNAL_SERVER_ERROR,
            "The request could not be completed. Please quote the ID below in support requests.");
    body.setType(URI.create("https://api.example.com/problems/internal-error"));
    body.setProperty("errorId", errorId);
    return ResponseEntity.internalServerError().body(body);
}
```

Keep this catch-all at the **weakest precedence** within the advice. Put `@ExceptionHandler(Exception.class)` in a separate advice annotated `@Order(Ordered.HIGHEST_PRECEDENCE)` and every 4xx, including `NoResourceFoundException`, turns into a 500. `ExceptionHandlerExceptionResolver` walks advices in order and uses the first advice that has any matching handler.

### 6.4 i18n and shared members in one place

`ResponseEntityExceptionHandler` uses a `MessageSource`, and `ErrorResponse` defines the code pattern.

| Target | Code |
|---|---|
| type | `problemDetail.type.<exception FQCN>` |
| title | `problemDetail.title.<exception FQCN>` |
| detail | `problemDetail.<exception FQCN>[suffix]` |

```properties
problemDetail.type.com.example.order.OrderNotFoundException=https://api.example.com/problems/order-not-found
problemDetail.title.com.example.order.OrderNotFoundException=Order not found
problemDetail.com.example.order.OrderNotFoundException=Order {0} was not found.
```

The value resolved for `type` is passed straight into `URI.create()`, so it must be an encoded URI string.

Add shared extension members centrally with an `ErrorResponse.Interceptor`. It exists since 6.2, and since 7.1 the request-aware overload is the method the framework calls.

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

The abstract method of `ErrorResponse.Interceptor` is the two-argument one, so a three-argument lambda will not compile. If you need the request, override the three-argument method in an anonymous class as above.

## 7. Tests — freeze the format as a contract

### 7.1 Check the media type and extension members with MockMvc

The `@WebMvcTest` package moved in Boot 4 (`org.springframework.boot.webmvc.test.autoconfigure`). `@ControllerAdvice` beans are included in the slice.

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

`contentTypeCompatibleWith` is there so a `charset` parameter on `application/problem+json` does not break the test. `jsonPath("$.properties").doesNotExist()` is the cheapest possible check that the serialization mixin is still in play.

### 7.2 Encode the version differences in assertions

Upgrades usually break two assertions: `"type": "about:blank"` and `$.instance`. Asserting absence of both passes anywhere from 6.2 to 7.1. If you want to pin 7.1 behaviour, make the absence of `$.instance` part of your contract.

### 7.3 Check that Security 401 uses the same format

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

On Boot 4, `@SpringBootTest` alone does not inject MockMvc. Add `@AutoConfigureMockMvc`. This topic is covered in more depth in [Spring Boot testing strategy](/en/posts/spring-boot-testing-strategy/).

## Closing

Unifying error responses does not end with one `@RestControllerAdvice`, because exceptions take four different paths: the handler, the filter chain, the container's `/error`, and async dispatch. The short version:

- Keep one global advice that extends `ResponseEntityExceptionHandler`, and leave the flag off.
- Override both validation hooks and build the `errors` extension.
- Delegate Security's EntryPoint and AccessDeniedHandler to the `HandlerExceptionResolver`.
- Replace `/error` with an `ErrorController` to close the last hole.
- `type` is a documentation URI, `errorCode` an extension member, `detail` for humans. Stack traces stay in logs.
- Reflect the `type` and `instance` version changes in contract tests.

A checklist to keep:

- [ ] If `spring.mvc.problemdetails.enabled` is on, do domain exceptions also return `problem+json`?
- [ ] Is the order between Boot's handler (order 0) and your advice what you intended?
- [ ] Did you avoid declaring `@ExceptionHandler` for an exception the base class already maps?
- [ ] Do you handle both `MethodArgumentNotValidException` and `HandlerMethodValidationException`?
- [ ] Do filter and Security exceptions stay out of the `/error` default JSON?
- [ ] Are stack traces, SQL, and internal class names absent from 5xx bodies?
- [ ] Do the `errors` field names match the client contract?
- [ ] Does the contract test absorb the `type` and `instance` version differences?

For related reading: [Spring @Transactional pitfalls](/en/posts/spring-transactional-pitfalls/), [Idempotency keys in practice](/en/posts/idempotency-key-design/), [Spring Boot testing strategy](/en/posts/spring-boot-testing-strategy/), [OpenTelemetry distributed tracing](/en/posts/opentelemetry-distributed-tracing-design/), [API rate limiting design](/en/posts/api-rate-limiting-design/), and [Spring Boot 4 virtual threads](/en/posts/spring-boot-4-virtual-threads/).
