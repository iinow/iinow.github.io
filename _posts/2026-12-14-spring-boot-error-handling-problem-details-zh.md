---
layout: post
title: "Spring Boot异常处理与RFC 9457 Problem Details实战：@RestControllerAdvice、Security集成与参数校验"
summary: "错误格式不统一，原因往往不是代码，而是异常走过的路径。Boot自动配置的缝隙、Framework 7的type与instance变更、两类校验异常、Security委托与/error统一，一次讲清。"
image: /img/og/spring-boot-error-handling-problem-details-zh.png
image_alt: "Spring Boot异常处理与RFC 9457 Problem Details实战：@RestControllerAdvice、Security集成与参数校验"
category: 开发
lang: zh
ref: spring-boot-error-handling-problem-details
permalink: /zh/posts/spring-boot-error-handling-problem-details/
---

<dl class="facts">
  <div><dt>标准</dt><dd>RFC 9457</dd></div>
  <div><dt>媒体类型</dt><dd class="long">problem+json</dd></div>
  <div><dt>Boot处理器</dt><dd>order 0</dd></div>
  <div><dt>校验异常</dt><dd>2 种</dd></div>
</dl>

## “400 看着挺漂亮，401 却是空响应体”

排查故障时把同一个接口的错误响应并排放在一起，会看到这样一组结果。

- 字段校验失败：`400` + `{"detail":"Invalid request content.","status":400,"title":"Bad Request"}`
- 令牌过期：`401` + 没有响应体
- 订单不存在：`404` + `{"timestamp":"…","status":404,"error":"Not Found","path":"/api/orders/42"}`
- 重复请求：`500` + 同样的 Boot JSON
- 没有权限：`403` + 一个 HTML 错误页

对客户端来说，这就是五种错误格式。要么写五个解析器，要么只看 `status` 而放弃 `detail`。两种都糟。

原因通常不在代码，而在**异常走过的路径**。Spring MVC 内部抛出的异常、没有 `@ExceptionHandler` 的异常、在过滤器里结束的异常、交给 `sendError()` 的异常，各自落到不同终点。本文以 Spring Boot 4.2（Framework 7.1）为基准，梳理把这些路径收拢成一条的办法，以及路上必然踩到的坑。

1. 打开了 `spring.mvc.problemdetails.enabled=true`，领域异常却还是 Boot JSON。
2. 契约测试里的 `"type": "about:blank"` 断言在升级后失效。
3. `instance` 从响应里消失，客户端日志看起来空空的。
4. 在过滤器里构造的 `ProblemDetail` 被 `"properties": {…}` 多包了一层。
5. 只捕获了 `MethodArgumentNotValidException`，于是 `?page=-1` 请求返回 500。
6. 只有 Security 的 401、403 格式不一样。

## 1. RFC 9457——五个成员与扩展

### 1.1 标准成员的每一项都是可选的

RFC 9457 取代了 RFC 7807（2023 年 7 月）。媒体类型不变：JSON 用 `application/problem+json`，XML 用 `application/problem+xml`。

| 成员 | 形式 | 规则 | 常见错误 |
|---|---|---|---|
| `type` | URI 引用 | 问题类型的主标识符。缺失即视为 `about:blank` | 写死字符串、相对 URI |
| `title` | 字符串 | 该类型的固定摘要，不应随每次发生改变 | 把 `detail` 塞进 title |
| `status` | 整数 | 必须与实际 HTTP 状态一致（MUST） | 响应体 400、实际响应 500 |
| `detail` | 字符串 | 针对本次发生的人类可读说明 | 堆栈、SQL、内部类名 |
| `instance` | URI 引用 | 本次发生的标识，或可解引用的 URI | 直接填请求路径 |

`status` 的原文很硬：`Generators MUST use the same status code in the actual HTTP response, to assure that generic HTTP software that does not understand this format still behaves correctly.` 代理、缓存、客户端库仍然按 HTTP 状态判断。响应体里的 `status` 一旦不一致，就会出现日志写 400、监控记 500 的情况。

### 1.2 type 是文档 URI，detail 给人看

`type` 推荐使用绝对 URI，最好解引用后能返回该问题类型的文档，例如 `https://api.example.com/problems/order-already-shipped`。`about:blank` 的意思是“没有单独定义类型，直接沿用 HTTP 状态码的语义”。

`detail` 里不要放调试信息。原文说它 `ought to focus on helping the client correct the problem, rather than giving debugging information`，并且 `Consumers SHOULD NOT parse the detail member for information`。`detail` 不是机器解析的契约。客户端要分支判断的值，应该放进扩展成员。

### 1.3 扩展成员——errors

校验失败在 RFC 的例子里就有：`errors` 数组，每一项带 `pointer`（JSON Pointer）和 `detail`。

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

它不是标准成员，名字可以自定，但 `errors`、`errorCode`、`traceId` 已成惯例。客户端一旦开始用正则解析 `detail`，契约就没了。请把 `errors[].pointer` 和 `errors[].code` 作为契约。

## 2. Spring 的四个类型与 Boot 自动配置

### 2.1 ProblemDetail、ErrorResponse、ErrorResponseException、ResponseEntityExceptionHandler

- `ProblemDetail`（6.0 起）：RFC 9457 文档的容器，用 `setProperty()` 添加扩展成员。
- `ErrorResponse`：同时暴露状态、响应头与响应体的契约。Spring MVC 的内置异常全部实现了它。
- `ErrorResponseException`：`ErrorResponse` 的默认实现，也是适合作为领域异常基类的 `RuntimeException`。
- `ResponseEntityExceptionHandler`：集中接收 MVC 异常的 `@ControllerAdvice` 基类，每个异常对应一个 protected 方法。

最后一点很关键。`handleException` 捕获的异常是固定清单，共 20 种：`HttpRequestMethodNotSupportedException`、`MethodArgumentNotValidException`、`HandlerMethodValidationException`、`HttpMessageNotReadableException`、`NoResourceFoundException`、`MaxUploadSizeExceededException`、`ErrorResponseException` 等等。不在清单里的异常——也就是**你自己写的领域异常**——不会到这里。

### 2.2 只打开开关留下的缝隙

把 `spring.mvc.problemdetails.enabled=true`（默认 `false`）打开后，Boot 会注册 `ProblemDetailsExceptionHandler`。源码就这么短。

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

这两个注解撑起了本文一半的内容。`@ConditionalOnMissingBean(ResponseEntityExceptionHandler.class)`——只要你自己继承了基类，Boot 就退让。`@Order(0)`——如果你想用另一个 advice 只覆盖某个异常，就必须排在 0 之前。

而这个处理器只处理 `ResponseEntityExceptionHandler` 会处理的东西。结果就分成了这样。

| 异常发生的位置 | 只开开关时 | 格式 |
|---|---|---|
| MVC 内置异常（校验、反序列化、404 等） | `ProblemDetailsExceptionHandler` | `problem+json` |
| `ErrorResponseException`、`ResponseStatusException` | 同一个处理器 | `problem+json` |
| 领域 `RuntimeException` | 没有处理器 → `/error` | Boot 默认 JSON |
| 未被处理的异常 | `/error` | Boot 默认 JSON |
| Servlet 过滤器、Security 异常 | 在 DispatcherServlet 之前结束 → `/error` | Boot 默认 JSON 或空响应体 |
| 过滤器里的 `response.sendError()` | `/error` | Boot 默认 JSON |

也就是说，只开开关就收工，错误格式会变成两种。实务中更稳的做法是自己放一个继承 `ResponseEntityExceptionHandler` 的 `@RestControllerAdvice`。Boot 的自动 Bean 会因 `@ConditionalOnMissingBean` 退让，领域异常处理器也能放在同一个类里。

### 2.3 @Order 与同类中的重复映射

如果想保留 Boot 的自动处理器、只用另一个 advice 覆盖某个 MVC 异常，顺序就是一切。Framework 文档写得很明确：`You'll need to ensure your handler is ordered ahead of the one configured by Spring Boot whose order is 0.` 在 spring-framework#35982 里，维护者也给出同样答复：`If you want to be ahead of it, you need to set the order to anything less than 0.`

```java
@RestControllerAdvice
@Order(-1)   // 排在 Boot 自动处理器（order 0）之前
class UploadProblemAdvice {

    @ExceptionHandler(MaxUploadSizeExceededException.class)
    ProblemDetail tooLarge(MaxUploadSizeExceededException ex) {
        ProblemDetail body = ProblemDetail.forStatusAndDetail(
                HttpStatus.CONTENT_TOO_LARGE, "上传内容超过了允许的大小。");
        body.setProperty("errorCode", "UPLOAD_TOO_LARGE");
        return body;
    }
}
```

反过来，在继承来的类里再加一个 `@ExceptionHandler(MethodArgumentNotValidException.class)`，启动就会失败。基类的 `handleException` 已经映射了这个异常，于是报 `Ambiguous @ExceptionHandler method mapped for …`。继承使用时只做**重写**，`handleMethodArgumentNotValid` 就是那个位置。

## 3. Framework 7 / Boot 4 的变化

### 3.1 type 的默认值变成 null

到 Framework 6.2 为止，`ProblemDetail` 会把 `type` 初始化为 `about:blank`。7.0 起字段默认值是 `null`（spring-framework#35294）。由于 `ProblemDetailJacksonMixin` 带 `@JsonInclude(NON_EMPTY)`，JSON 里连 `type` 键都会消失。

按 RFC，没有 `type` 就视为 `about:blank`，所以不算违反规范。麻烦的是契约测试。

```java
// Boot 3.5 之前能过，Boot 4 上失败
.andExpect(jsonPath("$.type").value("about:blank"));

// 两边都能过的写法
.andExpect(jsonPath("$.type").doesNotExist());
```

客户端代码同理。`problem.getType()` 现在可能是 `null`，比较前要处理空值。放一个把 `null` 归一成 `about:blank` 的小工具会省事。

### 3.2 instance 不再自动填充

7.1 发布说明的原句：`The instance field of ProblemDetail is no longer set automatically (#35969). Previously it was set to the request path, but RFC 9457 defines this as a URI identifier for a specific occurrence of the problem, potentially also returning information about the problem. A plain request path doesn't meet that definition.`

Boot 4.2 基于 Framework 7.1（4.2.0 的发布说明指向 7.1.0），所以从 Boot 4.2 起响应里没有 `instance`。4.1.1 之前还会写入请求路径。需要的话自己设置。

```java
detail.setInstance(URI.create("/problems/" + errorId));
```

也可以用 `ErrorResponse.Interceptor` 统一填充（6.4 节）。无论如何都要记住：直接塞请求路径并不符合 RFC 的本意。

### 3.3 Jackson 3——没有 mixin，properties 会被嵌套

Boot 4 默认使用 Jackson 3。把 `ProblemDetail` 的扩展成员摊平到顶层，是 `ProblemDetailJacksonMixin` 的工作，Boot 会把它注册到自动配置的 `JsonMapper` 上。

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

坑出现在过滤器或 Security 处理器里自己 `new ObjectMapper()` 或 `new JsonMapper()` 再序列化的时候。没有 mixin，结果会是这样。

```json
{
  "title": "Unauthorized",
  "status": 401,
  "properties": { "errorCode": "UNAUTHENTICATED" },
  "type": null
}
```

spring-boot#47298 记录了这个回归。Boot 4 里 mixin 只在“没有提供自定义 `JsonMapper`”时生效，维护者的说明也是如此。出路有两条：注入 Spring 自动配置的 `JsonMapper` Bean，或者干脆不要自己序列化，改为委托给 `HandlerExceptionResolver`。

### 3.4 连未处理的异常也返回 problem+json

7.1 新增了 `WebMvcConfigurer.configureProblemDetails(ProblemDetailsConfigurer)`，打开 `renderUnhandledExceptions(true)` 后，没有任何 `@ExceptionHandler` 匹配的异常也会渲染成 ProblemDetail。默认值是 `false`。

```java
@Configuration
class MvcConfig implements WebMvcConfigurer {

    @Override
    public void configureProblemDetails(ProblemDetailsConfigurer configurer) {
        configurer.renderUnhandledExceptions(true);
    }
}
```

即便如此，**在过滤器里结束的异常**仍不在范围内，因为它们到不了 DispatcherServlet。这正是第 5 节需要委托的原因。

## 4. 校验错误分成两支

### 4.1 MethodArgumentNotValidException

这是 `@Valid @RequestBody` 或 `@ModelAttribute` 命令对象的校验失败。`BindingResult` 里带着 `FieldError` 和 `ObjectError`。默认 `detail` 只有一行 `Invalid request content.`。

### 4.2 HandlerMethodValidationException

直接写在控制器参数上的约束（`@RequestParam @Min(0) int page`）从 6.1 起由内置方法校验处理，这时抛的是另一个异常。`HandlerMethodValidationException` 持有 `ParameterValidationResult` 列表，并可用 `Visitor` 按参数类型接收回调（`requestParam`、`pathVariable`、`requestHeader`、`modelAttribute`、`requestBody`、`other` 等）。默认 `detail` 是 `Validation failure`。

再叠加类上的 `@Validated` 会更糟。校验走 AOP 代理，抛出 `ConstraintViolationException`，而 MVC 不把它映射成状态码，于是变成 500。

```mermaid
flowchart TB
  Q["校验对象"] --> B1["@Valid 命令对象<br/>@RequestBody · @ModelAttribute"]
  Q --> B2["参数约束<br/>@RequestParam · @PathVariable"]
  B1 --> X1["MethodArgumentNotValidException<br/>BindingResult"]
  B2 --> X2["HandlerMethodValidationException<br/>ParameterValidationResult"]
  X1 --> H1["重写 handleMethodArgumentNotValid"]
  X2 --> H2["重写 handleHandlerMethodValidationException"]
  H1 --> E["errors 扩展数组"]
  H2 --> E
```

### 4.3 两个处理器都要重写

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
        body.setDetail("请求体中有 " + ex.getErrorCount() + " 处错误。");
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

三个要点：

- 直接使用 `ex.getBody()`。新建一个会让 `title` 和 `status` 偏离默认值。
- 最后交给 `handleExceptionInternal`。响应头、状态和 `MessageSource` 解析都在那里一次处理。
- `errors` 的顺序没有保证。如果顺序是契约，请自行排序。

### 4.4 返回值校验失败是 500

`HandlerMethodValidationException` 在输入校验时是 400，在**返回值**校验时是 500。控制器返回的 DTO 违反自身约束属于服务端缺陷，这个判断是对的。但客户端只看到 `Validation failure`，如果服务端日志不写原因，就无从追查。

## 5. Security 与过滤器异常——@RestControllerAdvice 看不到的原因

### 5.1 过滤器在 DispatcherServlet 之前

`FilterChain` 运行在 `DispatcherServlet` 之前。`ExceptionTranslationFilter` 捕获 `AuthenticationException` 和 `AccessDeniedException`，交给 `AuthenticationEntryPoint`（401）和 `AccessDeniedHandler`（403）。响应在这里就结束了，`@ExceptionHandler` 没有机会被调用。

这不是缺陷而是结构，而“让 Security 默认返回 RFC 9457 响应”的请求仍然开着（spring-security#13598，2023 年提交、2026 年 5 月更新，依然 open）。

```mermaid
flowchart TB
  C["客户端请求"] --> F["Servlet 过滤器链<br/>含 Security"]
  F -->|"过滤器内异常"| EP["EntryPoint · AccessDeniedHandler"]
  F -->|"通过"| D["DispatcherServlet"]
  D -->|"处理器异常"| R["ExceptionHandlerExceptionResolver"]
  R --> A["@RestControllerAdvice"]
  R --> B["ResponseEntityExceptionHandler 默认处理"]
  A --> P["ProblemDetail"]
  B --> P
  EP -->|"委托"| R
  P --> J["application/problem+json"]
  F -->|"sendError"| ER["/error"]
  ER --> EC["替换 ErrorController"]
  EC --> J
```

### 5.2 委托给 HandlerExceptionResolver

不要在 EntryPoint 里直接写响应，而是交给 MVC 的解析器。这样就能复用同一个 advice、同一个 `MessageSource`、同一种格式。

```mermaid
sequenceDiagram
  participant C as 客户端
  participant F as Security 过滤器
  participant E as AuthenticationEntryPoint
  participant R as HandlerExceptionResolver
  participant A as ApiProblemHandler
  C->>F: 不带令牌的请求
  F->>E: AuthenticationException
  E->>R: resolveException(handler=null)
  R->>A: @ExceptionHandler 匹配
  A-->>R: ProblemDetail 401、WWW-Authenticate
  R-->>E: ModelAndView null，响应已写入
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

`AccessDeniedHandler` 形状相同（`handle` 方法）。把它接到 Security 配置里。

```java
http.exceptionHandling(ex -> ex
        .authenticationEntryPoint(problemAuthenticationEntryPoint)
        .accessDeniedHandler(problemAccessDeniedHandler));
```

advice 这样接收。401 需要 `WWW-Authenticate`，所以返回 `ResponseEntity` 而不是裸的 `ProblemDetail`。RFC 9110 要求 401 响应必须带 challenge 头。

```java
@ExceptionHandler(AuthenticationException.class)
ResponseEntity<ProblemDetail> handleAuthentication(AuthenticationException ex) {
    ProblemDetail body = ProblemDetail.forStatusAndDetail(
            HttpStatus.UNAUTHORIZED, "认证信息缺失或已过期。");
    body.setType(URI.create("https://api.example.com/problems/unauthenticated"));
    body.setProperty("errorCode", "UNAUTHENTICATED");
    return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
            .header(HttpHeaders.WWW_AUTHENTICATE, "Bearer")
            .body(body);
}
```

需要注意：

- advice 必须是全局的。用 `@RestControllerAdvice(assignableTypes = …)` 缩小范围，在 `handler` 为 `null` 的委托调用里就匹配不上。
- `resolveException` 的 `handler` 传 `null`。此时 `ExceptionHandlerExceptionResolver` 只在 ControllerAdvice 缓存里查找。
- 响应已提交后什么都写不了。不要在 EntryPoint 里先碰 `response.getWriter()`。

### 5.3 把 /error 也纳入同一格式

过滤器的 `sendError()`、未处理的异常、静态资源 404 都会被容器转到 `/error`。那里返回的就是 Boot 默认 JSON。实现 `ErrorController` 后，`BasicErrorController` 就会退让（`@ConditionalOnMissingBean(value = ErrorController.class, search = SearchStrategy.CURRENT)`）。

Boot 4 里包路径变了：`org.springframework.boot.webmvc.error.ErrorController`，而 `BasicErrorController` 映射到 `${spring.web.error.path:${error.path:/error}}`。读的是 `spring.web.error.path`，不再是 3.x 的 `server.error.path`。

```java
@RestController
class ProblemErrorController implements ErrorController {

    @RequestMapping("${spring.web.error.path:${error.path:/error}}")
    ResponseEntity<ProblemDetail> error(HttpServletRequest request) {
        Object code = request.getAttribute(RequestDispatcher.ERROR_STATUS_CODE);
        int status = (code instanceof Integer value) ? value : 500;

        ProblemDetail body = ProblemDetail.forStatusAndDetail(
                HttpStatusCode.valueOf(status), status >= 500
                        ? "请求未能完成，请稍后重试。"
                        : "请求无法处理。");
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

5xx 的 `detail` 千万不要放异常消息。一路传到容器的消息里，很容易混进 SQL、文件路径和内部主机名。

## 6. 状态码、错误码与日志

### 6.1 400、422、409

| 情况 | 代码 | 注意 |
|---|---|---|
| JSON 语法错误、类型不匹配、字段约束违规 | `400` | 最常见的默认值 |
| 语法正确但违反业务规则或状态迁移 | `422` | RFC 9110 的名称是 Unprocessable Content |
| 资源重复、乐观锁版本冲突、幂等键指纹不一致 | `409` | 在 `detail` 里说明能否重试 |
| 未认证或已过期 | `401` | 必须带 `WWW-Authenticate` |
| 无权限 / 隐藏存在性 | `403` / `404` | 防 IDOR 用 404 更安全 |
| 超过请求配额 | `429` | 同时给 `Retry-After` |

Framework 7 按 RFC 9110 整理了 `HttpStatus`。422 是 `UNPROCESSABLE_CONTENT`，`UNPROCESSABLE_ENTITY` 已废弃。413 也用 `CONTENT_TOO_LARGE` 取代 `PAYLOAD_TOO_LARGE`。代码里若还留着旧常量，编译告警会提醒你。

用 422 还是 400 是团队约定，但同一个 API 里混用，客户端就无法分支。请写成一行规则：字段校验用 400，状态迁移用 422。

### 6.2 错误码放在 type 与扩展成员里

把 `type` URI 当作错误码的正本，文档、监控和客户端就共享同一个标识。

```text
https://api.example.com/problems/order-already-shipped
https://api.example.com/problems/idempotency-key-conflict
https://api.example.com/problems/validation
```

三层最好用：`type` 表示种类，`errorCode` 表示代码，`detail` 表示本次发生。让 `errorCode` 与 `type` 的最后一段一致，日志聚合会轻松很多。

### 6.3 日志要区分 4xx 与 5xx

- **4xx**：用 `WARN`（或 `INFO`），省略堆栈。记录 `type`、`errorCode`、HTTP 状态、路径、用户或租户标识，以及校验失败的字段列表。
- **5xx**：`ERROR` + 堆栈 + 关联 ID。把关联 ID（`errorId`）作为扩展成员返回，工单和日志就能对上。

```java
@ExceptionHandler(Exception.class)
ResponseEntity<ProblemDetail> handleUnexpected(Exception ex, HttpServletRequest request) {
    String errorId = UUID.randomUUID().toString();
    log.error("Unhandled error errorId={} path={}", errorId, request.getRequestURI(), ex);

    ProblemDetail body = ProblemDetail.forStatusAndDetail(
            HttpStatus.INTERNAL_SERVER_ERROR,
            "请求未能完成。联系支持时请提供下面的 ID。");
    body.setType(URI.create("https://api.example.com/problems/internal-error"));
    body.setProperty("errorId", errorId);
    return ResponseEntity.internalServerError().body(body);
}
```

注意：这个兜底处理器必须放在 advice 中**优先级最弱**的位置。若在另一个标了 `@Order(Ordered.HIGHEST_PRECEDENCE)` 的 advice 里放 `@ExceptionHandler(Exception.class)`，连 `NoResourceFoundException` 这类 4xx 也会全部变成 500。因为 `ExceptionHandlerExceptionResolver` 按顺序检查 advice，并采用“第一个存在匹配处理器的 advice”。

### 6.4 i18n 与公共成员集中处理

`ResponseEntityExceptionHandler` 使用 `MessageSource`，代码规则由 `ErrorResponse` 定义。

| 目标 | 代码 |
|---|---|
| type | `problemDetail.type.<异常 FQCN>` |
| title | `problemDetail.title.<异常 FQCN>` |
| detail | `problemDetail.<异常 FQCN>[后缀]` |

```properties
problemDetail.type.com.example.order.OrderNotFoundException=https://api.example.com/problems/order-not-found
problemDetail.title.com.example.order.OrderNotFoundException=订单不存在
problemDetail.com.example.order.OrderNotFoundException=找不到订单 {0}。
```

解析出的 `type` 值会直接传给 `URI.create()`，所以必须是编码后的 URI 字符串。

公共扩展成员用 `ErrorResponse.Interceptor` 统一注入。它从 6.2 起存在，7.1 起带请求参数的版本成为框架的调用路径。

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

`ErrorResponse.Interceptor` 的抽象方法是两参数版本，所以三参数 lambda 编译不过。需要请求信息时，像上面那样用匿名类重写三参数方法。

## 7. 测试——把格式固定成契约

### 7.1 用 MockMvc 检查媒体类型与扩展成员

Boot 4 里 `@WebMvcTest` 的包变了（`org.springframework.boot.webmvc.test.autoconfigure`）。`@ControllerAdvice` 会被一起扫描进切片。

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

用 `contentTypeCompatibleWith` 是为了让 `application/problem+json` 带上 `charset` 之类参数时也能通过。`jsonPath("$.properties").doesNotExist()` 是检查序列化 mixin 是否生效的最便宜手段。

### 7.2 把版本差异写进断言

升级时失效的断言通常就两行：`"type": "about:blank"` 和 `$.instance`。把两者都断言为“不存在”，在 6.2 到 7.1 都能通过。反过来若想钉住 7.1 的行为，就把 `$.instance` 不存在写进契约。

### 7.3 也检查 Security 的 401 是否同一格式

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

在 Boot 4 上，只写 `@SpringBootTest` 不会注入 MockMvc，一定要加 `@AutoConfigureMockMvc`。这个话题在[Spring Boot 测试实战策略](/zh/posts/spring-boot-testing-strategy/)里讲得更细。

## 结束语

统一错误响应不会靠一个 `@RestControllerAdvice` 结束，因为异常有四条路径：处理器、过滤器、容器的 `/error`、异步分发。归纳如下。

- 放一个继承 `ResponseEntityExceptionHandler` 的全局 advice，不要打开那个开关。
- 两类校验异常都要重写，并构造 `errors` 扩展。
- Security 的 EntryPoint 与 AccessDeniedHandler 委托给 `HandlerExceptionResolver`。
- 用 `ErrorController` 替换 `/error`，堵住最后一个缺口。
- `type` 是文档 URI，`errorCode` 是扩展成员，`detail` 给人看。堆栈只留在日志里。
- 把 `type`、`instance` 的版本差异写进契约测试。

留一份清单。

- [ ] 若打开了 `spring.mvc.problemdetails.enabled`，领域异常也是 `problem+json` 吗？
- [ ] Boot 自动处理器（order 0）与自己的 advice 顺序符合预期吗？
- [ ] 继承的类里有没有重复声明同一异常的 `@ExceptionHandler`？
- [ ] 是否同时处理 `MethodArgumentNotValidException` 与 `HandlerMethodValidationException`？
- [ ] 过滤器、Security 的异常有没有漏到 `/error` 默认 JSON？
- [ ] 5xx 响应里有没有堆栈、SQL、内部类名？
- [ ] `errors` 数组的字段名与客户端契约一致吗？
- [ ] 契约测试能否吸收 `type`、`instance` 的版本差异？

相关阅读：[Spring @Transactional 实战陷阱](/zh/posts/spring-transactional-pitfalls/)、[API 幂等键实战设计](/zh/posts/idempotency-key-design/)、[Spring Boot 测试实战策略](/zh/posts/spring-boot-testing-strategy/)、[OpenTelemetry 分布式追踪实战设计](/zh/posts/opentelemetry-distributed-tracing-design/)、[API 限流实战设计](/zh/posts/api-rate-limiting-design/)、[Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/)。
