---
layout: post
title: "Spring Bootの例外処理とRFC 9457 Problem Details実務設計：@RestControllerAdvice・Security連携・バリデーションまで"
summary: "エラー形式が揃わない原因はコードではなく例外の通り道です。Boot自動構成の隙間、Framework 7のtype・instance変更、検証例外の2系統、Securityへの委譲、/errorの統合までを整理します。"
image: /img/og/spring-boot-error-handling-problem-details-ja.png
image_alt: "Spring Bootの例外処理とRFC 9457 Problem Details実務設計：@RestControllerAdvice・Security連携・バリデーションまで"
category: 開発
lang: ja
ref: spring-boot-error-handling-problem-details
permalink: /ja/posts/spring-boot-error-handling-problem-details/
---

<dl class="facts">
  <div><dt>標準</dt><dd>RFC 9457</dd></div>
  <div><dt>メディア型</dt><dd class="long">problem+json</dd></div>
  <div><dt>Bootのハンドラ</dt><dd>order 0</dd></div>
  <div><dt>検証例外</dt><dd>2種類</dd></div>
</dl>

## 「400はきれいなのに、401は本文が空だった」

障害対応中に同じAPIのエラー応答を並べると、こうなります。

- フィールド検証の失敗：`400` ＋ `{"detail":"Invalid request content.","status":400,"title":"Bad Request"}`
- トークン期限切れ：`401` ＋ 本文なし
- 存在しない注文：`404` ＋ `{"timestamp":"…","status":404,"error":"Not Found","path":"/api/orders/42"}`
- 重複リクエスト：`500` ＋ 同じBootのJSON
- 権限なし：`403` ＋ HTMLのエラーページ

クライアントから見ればエラー形式が5つです。パーサを5つ書くか、`status`だけ見て`detail`を諦めるか。どちらも悪い選択です。

原因はたいていコードではなく、**例外が通る道**にあります。Spring MVCの中で起きた例外、`@ExceptionHandler`のない例外、フィルタで終わった例外、`sendError()`に渡った例外は、それぞれ別の終着点へ行きます。この記事はSpring Boot 4.2（Framework 7.1）を前提に、その道を1本にまとめる方法と、途中で必ず踏む罠を整理します。

1. `spring.mvc.problemdetails.enabled=true`を有効にしたのに、ドメイン例外はBootのJSONのままです。
2. 契約テストの`"type": "about:blank"`というアサーションが、アップグレード後に落ちます。
3. `instance`が応答から消えて、クライアントのログが空に見えます。
4. フィルタで作った`ProblemDetail`が`"properties": {…}`で二重に包まれて出てきます。
5. 検証エラーを`MethodArgumentNotValidException`だけで捕まえていて、`?page=-1`のリクエストが500になります。
6. Securityの401・403だけ形式が違います。

## 1. RFC 9457 — 5つのメンバーと拡張

### 1.1 標準メンバーはすべて任意

RFC 9457はRFC 7807を置き換えた標準です（2023年7月）。メディア型はそのまま`application/problem+json`、XMLは`application/problem+xml`です。

| メンバー | 形式 | 規則 | 実務でよく間違えること |
|---|---|---|---|
| `type` | URI参照 | 問題種別の主識別子。なければ`about:blank`とみなす | 文字列の直書き、相対URI |
| `title` | 文字列 | 種別に対する固定の要約。発生ごとに変わってはいけない | `detail`をtitleに入れる |
| `status` | 整数 | 実際のHTTPステータスと一致させる（MUST） | 本文400／応答500 |
| `detail` | 文字列 | 今回の発生についての人間向け説明 | スタックトレース・SQL・内部クラス名 |
| `instance` | URI参照 | 今回の発生の識別子、または逆参照できるURI | リクエストパスをそのまま入れる |

`status`について原文はこうです。「Generators MUST use the same status code in the actual HTTP response, to assure that generic HTTP software that does not understand this format still behaves correctly.」プロキシ・キャッシュ・クライアントライブラリは今もHTTPステータスで判断します。本文の`status`がずれると、ログには400、監視には500として残る状況が生まれます。

### 1.2 typeはドキュメントのURI、detailは人間向け

`type`は絶対URIが推奨され、逆参照するとその問題種別のドキュメントが返るのが理想です。`https://api.example.com/problems/order-already-shipped`のような形です。`about:blank`は「種別を定義しておらず、HTTPステータスコードの意味をそのまま使う」という意味になります。

`detail`にデバッグ情報は入れません。原文は「ought to focus on helping the client correct the problem, rather than giving debugging information」で、「Consumers SHOULD NOT parse the detail member for information」でもあります。`detail`は機械が解析する契約ではありません。クライアントが分岐に使う値は拡張メンバーで返します。

### 1.3 拡張メンバー — errors

検証失敗はRFCの例にも出てきます。`errors`配列に、各エラーの`pointer`（JSON Pointer）と`detail`を入れる形です。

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

標準メンバーではないので名前は自由ですが、`errors`・`errorCode`・`traceId`あたりが慣例です。クライアントが`detail`を正規表現で解析し始めた瞬間に契約は壊れます。`errors[].pointer`と`errors[].code`を契約にしてください。

## 2. Springの4つの型とBoot自動構成

### 2.1 ProblemDetail・ErrorResponse・ErrorResponseException・ResponseEntityExceptionHandler

- `ProblemDetail`（6.0〜）：RFC 9457ドキュメントの入れ物。`setProperty()`で拡張メンバーを足します。
- `ErrorResponse`：ステータス・ヘッダー・本文をまとめて公開する契約。Spring MVCの組み込み例外はすべてこれを実装しています。
- `ErrorResponseException`：`ErrorResponse`の既定実装で、ドメイン例外の基底として使いやすい`RuntimeException`です。
- `ResponseEntityExceptionHandler`：MVCの例外をまとめて受ける`@ControllerAdvice`の基底クラス。例外ごとにprotectedメソッドが1つずつあります。

最後が重要です。`handleException`が捕まえる例外は決まっています。`HttpRequestMethodNotSupportedException`、`MethodArgumentNotValidException`、`HandlerMethodValidationException`、`HttpMessageNotReadableException`、`NoResourceFoundException`、`MaxUploadSizeExceededException`、`ErrorResponseException`など20種類です。一覧にない例外、つまり**自分で作ったドメイン例外**はここに来ません。

### 2.2 フラグだけ有効にしたときの隙間

`spring.mvc.problemdetails.enabled=true`（既定値`false`）を有効にすると、Bootが`ProblemDetailsExceptionHandler`を登録します。ソースはこれだけです。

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

2つのアノテーションがこの記事の半分です。`@ConditionalOnMissingBean(ResponseEntityExceptionHandler.class)` — 自分で継承したadviceがあればBootは退きます。`@Order(0)` — 別のadviceで特定の例外だけ上書きするなら、0より前に入る必要があります。

そしてこのハンドラは`ResponseEntityExceptionHandler`が捕まえるものだけを捕まえます。結果は次のように分かれます。

| 例外が起きた場所 | フラグのみ | 形式 |
|---|---|---|
| MVC組み込み例外（検証・逆シリアライズ・404など） | `ProblemDetailsExceptionHandler` | `problem+json` |
| `ErrorResponseException`・`ResponseStatusException` | 同じハンドラ | `problem+json` |
| ドメインの`RuntimeException` | 捕まえるハンドラなし → `/error` | Boot既定のJSON |
| 処理されない例外 | `/error` | Boot既定のJSON |
| サーブレットフィルタ・Securityの例外 | DispatcherServletの手前で終了 → `/error` | Boot既定のJSONまたは空の本文 |
| フィルタの`response.sendError()` | `/error` | Boot既定のJSON |

つまりフラグを有効にして終わると、エラー形式が2つになります。実務では`ResponseEntityExceptionHandler`を継承した`@RestControllerAdvice`を自分で置くのが定石です。Bootの自動Beanは`@ConditionalOnMissingBean`で退き、ドメイン例外のハンドラを同じクラスに置けます。

### 2.3 @Orderと、同一クラスでの重複マッピング

Bootの自動ハンドラを残したまま、特定のMVC例外だけ別のadviceで上書きしたいなら順序がすべてです。Frameworkのドキュメントが明記しています。「You'll need to ensure your handler is ordered ahead of the one configured by Spring Boot whose order is 0.」spring-framework#35982でもメンテナが同じ答えを返しています。「If you want to be ahead of it, you need to set the order to anything less than 0.」

```java
@RestControllerAdvice
@Order(-1)   // Bootの自動ハンドラ（0）より前
class UploadProblemAdvice {

    @ExceptionHandler(MaxUploadSizeExceededException.class)
    ProblemDetail tooLarge(MaxUploadSizeExceededException ex) {
        ProblemDetail body = ProblemDetail.forStatusAndDetail(
                HttpStatus.CONTENT_TOO_LARGE, "アップロードできるサイズを超えています。");
        body.setProperty("errorCode", "UPLOAD_TOO_LARGE");
        return body;
    }
}
```

逆に、継承したクラスの中に`@ExceptionHandler(MethodArgumentNotValidException.class)`を重ねて書くと起動に失敗します。基底の`handleException`がすでにその例外をマッピングしているため、「Ambiguous @ExceptionHandler method mapped for …」になります。継承して使うときは**オーバーライド**だけにしてください。`handleMethodArgumentNotValid`がその場所です。

## 3. Framework 7 / Boot 4で変わったこと

### 3.1 typeの既定値がnullになった

Framework 6.2までは`ProblemDetail`が`type`を`about:blank`で初期化していました。7.0からフィールドの既定値が`null`です（spring-framework#35294）。`ProblemDetailJacksonMixin`が`@JsonInclude(NON_EMPTY)`を持つため、JSONから`type`キー自体が消えます。

RFCでは`type`がなければ`about:blank`なので仕様違反ではありません。問題は契約テストです。

```java
// Boot 3.5までは通り、Boot 4では落ちる
.andExpect(jsonPath("$.type").value("about:blank"));

// どちらでも通る形
.andExpect(jsonPath("$.type").doesNotExist());
```

クライアント側も同じです。`problem.getType()`が`null`になり得るので、比較の前にnull処理が要ります。`null`を`about:blank`に正規化するユーティリティを1つ置くほうが安全です。

### 3.2 instanceを自動で埋めない

7.1リリースノートの文です。「The `instance` field of `ProblemDetail` is no longer set automatically (#35969). Previously it was set to the request path, but RFC 9457 defines this as a URI identifier for a specific occurrence of the problem, potentially also returning information about the problem. A plain request path doesn't meet that definition.」

Boot 4.2はFramework 7.1ベースなので（4.2.0のリリースノートが7.1.0を指しています）、Boot 4.2から`instance`は応答に入りません。4.1.1まではリクエストパスが入っていました。必要なら自分で設定します。

```java
detail.setInstance(URI.create("/problems/" + errorId));
```

または`ErrorResponse.Interceptor`で一括して埋めます（6.4節）。いずれにせよ、リクエストパスをそのまま入れるのはRFCの意図と違う、という点は覚えておいてください。

### 3.3 Jackson 3 — ミックスインがないとpropertiesが入れ子になる

Boot 4の既定JSONライブラリはJackson 3です。`ProblemDetail`の拡張メンバーを最上位に展開するのは`ProblemDetailJacksonMixin`の役目で、Bootは自動構成した`JsonMapper`にこのミックスインを登録します。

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

罠は、フィルタやSecurityハンドラで`new ObjectMapper()`や`new JsonMapper()`を自分で作ってシリアライズするときです。ミックスインがないので結果はこうなります。

```json
{
  "title": "Unauthorized",
  "status": 401,
  "properties": { "errorCode": "UNAUTHENTICATED" },
  "type": null
}
```

spring-boot#47298がこの回帰を扱っています。Boot 4ではミックスインは「カスタム`JsonMapper`を渡していないとき」に適用される構造で、メンテナの説明も同じです。解決策は2つです。Springが自動構成した`JsonMapper`Beanを注入するか、自分で書かずに`HandlerExceptionResolver`へ委譲するか。

### 3.4 処理されない例外までproblem+jsonに

7.1には`WebMvcConfigurer.configureProblemDetails(ProblemDetailsConfigurer)`が加わり、`renderUnhandledExceptions(true)`を有効にすると、`@ExceptionHandler`が1つもマッチしない例外もProblemDetailとして描画されます。既定値は`false`です。

```java
@Configuration
class MvcConfig implements WebMvcConfigurer {

    @Override
    public void configureProblemDetails(ProblemDetailsConfigurer configurer) {
        configurer.renderUnhandledExceptions(true);
    }
}
```

これを有効にしても、**フィルタで終わった例外**は対象外です。DispatcherServletに届かないからです。5節の委譲が必要になる理由がここにあります。

## 4. 検証エラーは2系統に分かれる

### 4.1 MethodArgumentNotValidException

`@Valid @RequestBody`や`@ModelAttribute`のコマンドオブジェクトの検証失敗です。`BindingResult`に`FieldError`と`ObjectError`が入ってきます。既定の`detail`は「Invalid request content.」の1行です。

### 4.2 HandlerMethodValidationException

コントローラのパラメータに直接付けた制約（`@RequestParam @Min(0) int page`）は6.1から組み込みのメソッド検証で処理され、このときは別の例外になります。`HandlerMethodValidationException`は`ParameterValidationResult`のリストを持ち、`Visitor`でパラメータ種別ごとのコールバックを受け取れます（`requestParam`・`pathVariable`・`requestHeader`・`modelAttribute`・`requestBody`・`other`など）。既定の`detail`は「Validation failure」です。

クラスに`@Validated`を付ける古い方式と混ぜると悪化します。AOPプロキシを経由して`ConstraintViolationException`が出ますが、MVCはこれをステータスにマッピングしないため500になります。

```mermaid
flowchart TB
  Q["検証の対象"] --> B1["@Validのコマンドオブジェクト<br/>@RequestBody・@ModelAttribute"]
  Q --> B2["パラメータの制約<br/>@RequestParam・@PathVariable"]
  B1 --> X1["MethodArgumentNotValidException<br/>BindingResult"]
  B2 --> X2["HandlerMethodValidationException<br/>ParameterValidationResult"]
  X1 --> H1["handleMethodArgumentNotValidを上書き"]
  X2 --> H2["handleHandlerMethodValidationExceptionを上書き"]
  H1 --> E["errors拡張配列"]
  H2 --> E
```

### 4.3 両方のハンドラを上書きする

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
        body.setDetail("リクエスト本文に" + ex.getErrorCount() + "件の誤りがあります。");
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

ポイントは3つです。

- `ex.getBody()`をそのまま使います。新しく作ると`title`と`status`が既定値から外れます。
- 最後は`handleExceptionInternal`に渡します。ヘッダー・ステータス・`MessageSource`の解決がここで一度に処理されます。
- `errors`の順序は保証されません。順序が契約ならソートしてください。

### 4.4 戻り値の検証失敗は500

`HandlerMethodValidationException`は入力検証なら400、**戻り値**の検証なら500です。コントローラが返したDTOが自身の制約に違反するのはサーバーのバグなので、判断としては正しいです。ただしクライアントには`detail`が「Validation failure」としか出ないため、サーバーのログに原因を残さないと追跡できません。

## 5. Security・フィルタの例外 — @RestControllerAdviceが見えない理由

### 5.1 フィルタはDispatcherServletの前にある

`FilterChain`は`DispatcherServlet`の手前で動きます。`ExceptionTranslationFilter`が`AuthenticationException`と`AccessDeniedException`を捕まえ、`AuthenticationEntryPoint`（401）と`AccessDeniedHandler`（403）に渡します。この時点で応答が終わるので、`@ExceptionHandler`は呼ばれる機会がありません。

これはバグではなく構造で、RFC 9457応答をSecurityに標準で持たせてほしいという要望はまだ開いています（spring-security#13598、2023年登録・2026年5月更新、現在もopen）。

```mermaid
flowchart TB
  C["クライアントの要求"] --> F["サーブレットフィルタチェーン<br/>Securityを含む"]
  F -->|"フィルタで例外"| EP["EntryPoint・AccessDeniedHandler"]
  F -->|"通過"| D["DispatcherServlet"]
  D -->|"ハンドラの例外"| R["ExceptionHandlerExceptionResolver"]
  R --> A["@RestControllerAdvice"]
  R --> B["ResponseEntityExceptionHandlerの既定処理"]
  A --> P["ProblemDetail"]
  B --> P
  EP -->|"委譲"| R
  P --> J["application/problem+json"]
  F -->|"sendError"| ER["/error"]
  ER --> EC["ErrorControllerの差し替え"]
  EC --> J
```

### 5.2 HandlerExceptionResolverへ委譲する

EntryPointで応答を直接書かず、MVCのリゾルバに渡します。そうすれば同じadvice・同じ`MessageSource`・同じ形式になります。

```mermaid
sequenceDiagram
  participant C as クライアント
  participant F as Securityフィルタ
  participant E as AuthenticationEntryPoint
  participant R as HandlerExceptionResolver
  participant A as ApiProblemHandler
  C->>F: トークンなしで要求
  F->>E: AuthenticationException
  E->>R: resolveException(handler=null)
  R->>A: @ExceptionHandlerのマッチ
  A-->>R: ProblemDetail 401、WWW-Authenticate
  R-->>E: ModelAndView null、応答は書き込み済み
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

`AccessDeniedHandler`も同じ形です（`handle`メソッド）。Securityの設定につなぎます。

```java
http.exceptionHandling(ex -> ex
        .authenticationEntryPoint(problemAuthenticationEntryPoint)
        .accessDeniedHandler(problemAccessDeniedHandler));
```

advice側はこう受けます。401には`WWW-Authenticate`が必要なので、`ProblemDetail`ではなく`ResponseEntity`で返します。RFC 9110は401応答にchallengeヘッダーをMUSTで要求しています。

```java
@ExceptionHandler(AuthenticationException.class)
ResponseEntity<ProblemDetail> handleAuthentication(AuthenticationException ex) {
    ProblemDetail body = ProblemDetail.forStatusAndDetail(
            HttpStatus.UNAUTHORIZED, "認証情報がないか、有効期限が切れています。");
    body.setType(URI.create("https://api.example.com/problems/unauthenticated"));
    body.setProperty("errorCode", "UNAUTHENTICATED");
    return ResponseEntity.status(HttpStatus.UNAUTHORIZED)
            .header(HttpHeaders.WWW_AUTHENTICATE, "Bearer")
            .body(body);
}
```

注意点です。

- adviceはグローバルである必要があります。`@RestControllerAdvice(assignableTypes = …)`のように範囲を狭めると、handlerが`null`の委譲呼び出しではマッチしません。
- `resolveException`は`handler`に`null`を渡します。`ExceptionHandlerExceptionResolver`はこの場合、ControllerAdviceのキャッシュだけを探します。
- 応答がコミットされた後は何も書けません。EntryPointで先に`response.getWriter()`を触らないでください。

### 5.3 /errorまで同じ形式に

フィルタの`sendError()`、処理されない例外、静的リソースの404は、コンテナが`/error`へ送ります。ここで出るのがBoot既定のJSONです。`ErrorController`を実装すると`BasicErrorController`が退きます（`@ConditionalOnMissingBean(value = ErrorController.class, search = SearchStrategy.CURRENT)`）。

Boot 4でパッケージが変わりました。`org.springframework.boot.webmvc.error.ErrorController`で、`BasicErrorController`は`${spring.web.error.path:${error.path:/error}}`にマッピングされます。3.xの`server.error.path`ではなく`spring.web.error.path`が先に読まれます。

```java
@RestController
class ProblemErrorController implements ErrorController {

    @RequestMapping("${spring.web.error.path:${error.path:/error}}")
    ResponseEntity<ProblemDetail> error(HttpServletRequest request) {
        Object code = request.getAttribute(RequestDispatcher.ERROR_STATUS_CODE);
        int status = (code instanceof Integer value) ? value : 500;

        ProblemDetail body = ProblemDetail.forStatusAndDetail(
                HttpStatusCode.valueOf(status), status >= 500
                        ? "リクエストを処理できませんでした。しばらくしてから再試行してください。"
                        : "リクエストを処理できません。");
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

ここで5xxの`detail`に例外メッセージを入れないことが重要です。コンテナまで上がってきたメッセージには、SQL・ファイルパス・内部ホスト名が混ざりがちです。

## 6. ステータスコード・エラーコード・ログ

### 6.1 400と422と409

| 状況 | コード | 注意 |
|---|---|---|
| JSONの構文エラー、型不一致、フィールド制約違反 | `400` | 最も多い既定値 |
| 構文は正しいが業務ルール・状態遷移に違反 | `422` | RFC 9110での名前はUnprocessable Content |
| リソースの重複、楽観ロックのバージョン衝突、冪等キーの指紋不一致 | `409` | 再試行できるかを`detail`に書く |
| 認証なし・期限切れ | `401` | `WWW-Authenticate`が必須 |
| 権限なし／存在を隠す | `403`／`404` | IDOR対策は404が安全 |
| リクエスト上限超過 | `429` | `Retry-After`を添える |

Framework 7で`HttpStatus`がRFC 9110に合わせて整理されました。422は`UNPROCESSABLE_CONTENT`で、`UNPROCESSABLE_ENTITY`は非推奨です。413も`PAYLOAD_TOO_LARGE`ではなく`CONTENT_TOO_LARGE`を使います。コードに古い定数が残っていれば、コンパイル警告として現れます。

422を使うか400を使うかはチームの規約です。ただし1つのAPIの中で混ざると、クライアントは分岐できません。「フィールド検証は400、状態遷移は422」のように1行で決めておいてください。

### 6.2 エラーコードはtypeと拡張メンバーに

`type`URIをエラーコードの正本にすると、ドキュメント・監視・クライアントが同じ識別子を共有できます。

```text
https://api.example.com/problems/order-already-shipped
https://api.example.com/problems/idempotency-key-conflict
https://api.example.com/problems/validation
```

`type`は種別、`errorCode`はコード、`detail`は今回の発生、という3層が最も扱いやすい形です。`errorCode`を`type`の最後のセグメントと同じにしておくと、ログ集計が楽になります。

### 6.3 ログは4xxと5xxで分ける

- **4xx**：`WARN`（または`INFO`）で、スタックトレースは省きます。残すのは`type`、`errorCode`、HTTPステータス、パス、ユーザー・テナント識別子、検証で落ちたフィールドの一覧です。
- **5xx**：`ERROR`＋スタックトレース＋相関ID。相関ID（`errorId`）を応答の拡張メンバーとして返し、問い合わせとログをつなぎます。

```java
@ExceptionHandler(Exception.class)
ResponseEntity<ProblemDetail> handleUnexpected(Exception ex, HttpServletRequest request) {
    String errorId = UUID.randomUUID().toString();
    log.error("Unhandled error errorId={} path={}", errorId, request.getRequestURI(), ex);

    ProblemDetail body = ProblemDetail.forStatusAndDetail(
            HttpStatus.INTERNAL_SERVER_ERROR,
            "リクエストを処理できませんでした。お問い合わせの際は下記のIDをお知らせください。");
    body.setType(URI.create("https://api.example.com/problems/internal-error"));
    body.setProperty("errorId", errorId);
    return ResponseEntity.internalServerError().body(body);
}
```

注意：このcatch-allハンドラは、必ず**adviceの中で最も弱い優先順位**に置いてください。`@Order(Ordered.HIGHEST_PRECEDENCE)`を付けた別のadviceに`@ExceptionHandler(Exception.class)`を置くと、`NoResourceFoundException`のような4xxまで全部500になります。`ExceptionHandlerExceptionResolver`はadviceを順に見て、「マッチするハンドラが1つでもある最初のadvice」を使うからです。

### 6.4 i18nと共通メンバーは1か所で

`ResponseEntityExceptionHandler`は`MessageSource`を使います。コードの規則は`ErrorResponse`に決まっています。

| 対象 | コード |
|---|---|
| type | `problemDetail.type.<例外のFQCN>` |
| title | `problemDetail.title.<例外のFQCN>` |
| detail | `problemDetail.<例外のFQCN>[接尾辞]` |

```properties
problemDetail.type.com.example.order.OrderNotFoundException=https://api.example.com/problems/order-not-found
problemDetail.title.com.example.order.OrderNotFoundException=注文が見つかりません
problemDetail.com.example.order.OrderNotFoundException=注文{0}が見つかりません。
```

`type`として解決される値は`URI.create()`にそのまま渡るので、エンコード済みのURI文字列である必要があります。

共通の拡張メンバーは`ErrorResponse.Interceptor`で一括注入します。6.2から存在し、7.1からはリクエストも受け取るオーバーロードがフレームワークの呼び出し経路です。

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

`ErrorResponse.Interceptor`の抽象メソッドはリクエストなしの2引数のほうなので、3引数のラムダはコンパイルできません。リクエストが必要なら、上のように匿名クラスで3引数メソッドをオーバーライドしてください。

## 7. テスト — 形式を契約として固定する

### 7.1 MockMvcでメディア型と拡張メンバーを見る

Boot 4で`@WebMvcTest`のパッケージが変わりました（`org.springframework.boot.webmvc.test.autoconfigure`）。`@ControllerAdvice`はスライスに一緒にスキャンされます。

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

`contentTypeCompatibleWith`を使うのは、`application/problem+json`に`charset`のようなパラメータが付いても通すためです。`jsonPath("$.properties").doesNotExist()`は、シリアライズのミックスインが生きているかを見る最も安いテストです。

### 7.2 バージョン差をアサーションに反映する

アップグレードで落ちるアサーションは、たいてい2行です。`"type": "about:blank"`と`$.instance`。どちらも「存在しない」ことをアサートすれば6.2〜7.1のどこでも通ります。逆に7.1の挙動を固定したいなら、`$.instance`がないことを契約にしてください。

### 7.3 Securityの401も同じ形式か見る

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

Boot 4では`@SpringBootTest`だけではMockMvcが注入されません。`@AutoConfigureMockMvc`を必ず付けてください。この話題は[Spring Bootテスト実務戦略](/ja/posts/spring-boot-testing-strategy/)で詳しく扱っています。

## おわりに

エラー応答の統一は`@RestControllerAdvice`1つでは終わりません。例外が通る道が4つ（ハンドラ、フィルタ、コンテナの`/error`、非同期）あるからです。まとめるとこうです。

- `ResponseEntityExceptionHandler`を継承したグローバルadviceを1つ置く。フラグは有効にしない。
- 検証例外の2系統を両方オーバーライドし、`errors`拡張を作る。
- SecurityのEntryPoint・AccessDeniedHandlerは`HandlerExceptionResolver`へ委譲する。
- `/error`は`ErrorController`で差し替え、最後の穴を塞ぐ。
- `type`はドキュメントURI、`errorCode`は拡張メンバー、`detail`は人間向け。スタックトレースはログだけに。
- `type`・`instance`のバージョン差を契約テストに反映する。

チェックリストとして残します。

- [ ] `spring.mvc.problemdetails.enabled`を有効にしたなら、ドメイン例外も`problem+json`か？
- [ ] Bootの自動ハンドラ（order 0）と自分のadviceの順序は意図どおりか？
- [ ] 継承したクラスに同じ例外の`@ExceptionHandler`を重複宣言していないか？
- [ ] `MethodArgumentNotValidException`と`HandlerMethodValidationException`の両方を捕まえているか？
- [ ] フィルタ・Securityの例外が`/error`の既定JSONに漏れていないか？
- [ ] 5xxの応答にスタックトレース・SQL・内部クラス名が入っていないか？
- [ ] `errors`配列のフィールド名がクライアントの契約と同じか？
- [ ] 契約テストが`type`・`instance`のバージョン差を吸収しているか？

あわせて[Spring @Transactional実務の落とし穴](/ja/posts/spring-transactional-pitfalls/)、[API冪等キーの実務設計](/ja/posts/idempotency-key-design/)、[Spring Bootテスト実務戦略](/ja/posts/spring-boot-testing-strategy/)、[OpenTelemetry分散トレーシング実務設計](/ja/posts/opentelemetry-distributed-tracing-design/)、[APIレート制限の実務設計](/ja/posts/api-rate-limiting-design/)、[Spring Boot 4の仮想スレッド](/ja/posts/spring-boot-4-virtual-threads/)も参考になります。
