---
layout: post
title: "Kotlin Coroutines 실무 설계 — 구조적 동시성, 취소·예외 전파, Spring Boot 4와 가상 스레드까지"
summary: "kotlinx.coroutines 1.11.0·Kotlin 2.4.21·Spring Boot 4.2 기준으로 구조적 동시성, 취소·예외 전파 함정, Dispatcher·Flow 백프레셔, 가상 스레드와의 선택 기준, runTest까지 정리합니다."
image: /img/og/kotlin-coroutines-spring-boot-4-design.png
image_alt: "Kotlin Coroutines 실무 설계 — 구조적 동시성, 취소·예외 전파, Spring Boot 4와 가상 스레드까지"
category: 개발
lang: ko
ref: kotlin-coroutines-spring-boot-4-design
---

<dl class="facts">
  <div><dt>최신 GA</dt><dd class="long">1.11.0 <small>05-08</small></dd></div>
  <div><dt>Kotlin 기준</dt><dd class="long">2.4.21 <small>Boot 4.2</small></dd></div>
  <div><dt>다음 릴리스</dt><dd class="long">1.12.0 <small>rc01</small></dd></div>
  <div><dt>가상 스레드 비교</dt><dd class="long">MVC + VT</dd></div>
</dl>

`suspend fun` 하나만 붙이면 블로킹 코드가 비동기로 바뀐다는 기대는 첫 장애에서 깨집니다. 코루틴은 스레드를 없애지 않습니다. 코드가 멈추는 지점에서 **협력적으로 스레드를 양보**하는 모델이고, 양보한 코루틴을 다시 깨우는 것도, 취소된 코루틴을 실제로 멈추는 것도 모두 코드가 협조해야 동작합니다. 그래서 문법보다 먼저 정해야 하는 것은 **누가 이 코루틴의 수명을 책임지는가**, 실패했을 때 **예외가 어디까지 흐르는가**입니다.

기준선은 이렇습니다. Spring Boot 4.2.0이 관리하는 kotlinx.coroutines는 **1.11.0**(2026-05-08 GA)이고 Kotlin은 **2.4.21**, Spring Framework는 **7.1.0**입니다. 2026-12-18에는 **1.12.0-rc01**이 올라와 `nonCancellable` 도입, `await`에서 `consume`으로의 개명, `limitedParallelism`의 기아 버그 수정처럼 오래 묶여 있던 숙제를 풀었습니다. 이 글은 1.11.0을 기준으로 쓰고, 1.12.0-rc01에서 달라지는 부분은 그때그때 표시합니다.

1장에서 구조적 동시성의 뼈대를 잡고, 2장 취소·예외, 3장 Dispatcher, 4장 Flow·백프레셔, 5장 Spring Boot 4.2 통합과 가상 스레드 비교, 6장 테스트·관측성·체크리스트 순서로 이어 갑니다. 스레드 모델 자체를 먼저 비교하고 싶다면 [Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/), 타임아웃 예산은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)에 따로 정리해 두었으니, 여기서는 코루틴 쪽 선택지와 경계에 집중합니다.

1. 실행 모델과 구조적 동시성 — `CoroutineScope`, `Job` vs `SupervisorJob`, `coroutineScope` vs `supervisorScope`
2. 취소와 예외 전파의 함정 — `CancellationException`을 삼키는 코드, `CoroutineExceptionHandler`, `nonCancellable`
3. Dispatcher 선택과 블로킹 격리 — `Default`·`IO`·`limitedParallelism()`, 타임아웃
4. Flow·Channel·백프레셔 — cold vs hot, `buffer`·`conflate`·`collectLatest`, `flatMapMerge`
5. Spring Boot 4.2·Framework 7.1 통합과 가상 스레드 — WebFlux 코루틴, 컨텍스트 전파, MVC + VT 비교
6. 테스트·관측성·실무 체크리스트 — `runTest`, `DebugProbes`, OpenTelemetry

## 1. 실행 모델과 구조적 동시성

### 1.1 코루틴이 바꾸는 것과 바꾸지 않는 것

`suspend fun`은 컴파일러가 **상태 기계(state machine)** 로 바꿔, 중단 지점에서 호출자에게 실제 스레드를 돌려줍니다. 중단 지점(`delay`, `await`, `withContext` 등)에 도달하면 그 스레드는 다른 코루틴을 실행합니다. 그래서 스레드 8개에서 수천 개의 코루틴이 번갈아 돌 수 있습니다.

바뀌지 않는 것도 분명합니다.

- `Thread.sleep`, JDBC, 블로킹 HTTP 클라이언트는 **여전히 스레드를 붙잡습니다.** 코루틴 안에서 호출해도 양보하지 않습니다.
- 코루틴에는 스택이 없거나 작게 있습니다. 컨텍스트가 걸린 라이브러리 API라면 `Default` 풀 스레드에서 블로킹 호출 하나가 CPU 코어 수만큼의 동시성을 통째로 먹을 수 있습니다.
- 코루틴이 주는 진짜 이득은 속도가 아니라 **수명과 실패의 규칙**입니다. 부모-자식 트리, 취소 전파, 예외 전파, 구조적 대기가 코드로 강제됩니다.

### 1.2 Scope·Job·부모-자식

`coroutineScope { }` 안에서 `launch`나 `async`를 부르면 그 새 코루틴은 **자식**이 됩니다. 부모는 자식이 모두 끝날 때까지 돌아오지 않습니다. 자식 하나가 예외로 실패하면 형제 자식들이 취소되고 예외는 부모로 올라갑니다. 호출자가 취소되면 자식 전체가 함께 취소됩니다. 이 세 문장이 구조적 동시성의 전부입니다.

```kotlin
suspend fun loadDashboard(userId: String): Dashboard = coroutineScope {
    val profile = async { profileClient.fetch(userId) }
    val orders = async { orderClient.recent(userId) }
    Dashboard(profile.await(), orders.await())
}
```

`coroutineScope`와 `supervisorScope`의 차이는 **실패를 형제에게 번지게 하느냐**입니다. 대시보드에서 추천 목록 조회가 실패해도 프로필과 주문은 보여 주고 싶다면 격리해야 합니다.

```kotlin
suspend fun <T> Deferred<T>.awaitOrNull(): T? = try {
    await()
} catch (e: CancellationException) {
    throw e
} catch (e: Exception) {
    null
}

suspend fun enrich(userId: String): Enriched = supervisorScope {
    val profile = async { profileClient.fetch(userId) }
    val recommendations = async { recommendClient.fetch(userId) }
    Enriched(profile.await(), recommendations.awaitOrNull())
}
```

주의할 점은 `catch (e: Exception)` 안에서 `CancellationException`을 다시 던지는 것입니다. 이 패턴이 2장의 주제입니다.

| 수단 | 자식 실패가 형제에게 | 호출자에게 | 쓰는 자리 |
|---|---|---|---|
| `coroutineScope { }` | 전파 — 형제 취소 | 예외를 다시 던짐 | 한 요청의 병렬 작업 묶음 |
| `supervisorScope { }` | 격리 — 형제 계속 실행 | 실패한 자식의 `await()`에서 | 일부가 실패해도 나머지를 살릴 때 |
| `SupervisorJob()`을 가진 장수명 `CoroutineScope` | 격리 | 없음(`CoroutineExceptionHandler`) | 서비스·컴포넌트가 들고 있는 스코프 |
| 빌더에 `Job()`을 직접 전달 | 구조 자체가 끊김 | 호출자가 알 수 없음 | 쓰지 않는다 |

### 1.3 구조를 끊는 네 가지 안티패턴

**① `GlobalScope`** — 부모가 없으니 호출자가 취소해도, 요청이 끝나도 계속 돕니다. 취소할 방법도, 실패를 받을 방법도 없습니다. Spring Framework 문서의 컨트롤러 예제에도 `/deferred`가 `GlobalScope.async`를 쓰는데, 예제를 그대로 옮기지 마세요.

**② 빌더에 `Job()`을 직접 전달** — `launch(Job()) { ... }`나 `async(Job() + Dispatchers.IO) { ... }`는 부모의 Job을 새 Job으로 갈아 끼웁니다. 부모가 기다리지도, 취소하지도, 실패를 받지도 못합니다. kotlinx.coroutines **1.11.0**은 이 실수를 lint에서 deprecated로 표시하도록 함수를 추가했습니다(#4435). 컴파일 오류가 아니라 lint 경고라 IDE·정적 분석 설정을 켜야 보입니다.

**③ 서비스 안에서 `CoroutineScope(Dispatchers.IO)`를 그때그때 생성** — 스코프를 만드는 순간 누가 취소하는지 아무도 모르는 고아가 됩니다. 컴포넌트에 스코프를 주입하고(Spring이라면 빈으로 등록한 `CoroutineScope`), 수명을 애플리케이션 종료에 묶습니다.

**④ 요청 처리 경로의 `runBlocking`** — 이벤트 루프나 풀 스레드를 붙잡고 기다립니다. 테스트와 `main`에서만 쓰고, `suspend` 함수 안에서는 쓰지 않습니다. `runBlocking`이 만든 코루틴 스코프 안에서 자식이 실패하면, 취소 전파와 대기가 동기 코드처럼 동작하지 않는다는 점도 함정입니다.

### 1.4 전체 구조도

```mermaid
flowchart TB
  S["@RestController suspend 함수<br/>요청 스코프"] --> CS["coroutineScope<br/>모든 자식을 기다림"]
  CS --> A1["async: 프로필 조회<br/>withContext IO"]
  CS --> A2["async: 주문 내역<br/>withContext IO"]
  CS --> A3["async: 추천 목록<br/>Default 디스패처"]
  A1 --> J["부모 Job<br/>자식이 끝나야 완료"]
  A2 --> J
  A3 --> J
  J --> R["응답 조립 후 반환"]
  A2 -.->|"예외"| X["형제 취소<br/>부모로 예외 전파"]
  X --> EH["CoroutineExceptionHandler<br/>루트 스코프에서만 호출"]
```

### 1.5 이 글에서 먼저 정할 다섯 가지

1. 요청·작업의 수명을 누가 책임지는가 — `coroutineScope`, `supervisorScope`, 장수명 스코프 중 무엇인가(1·2장)
2. 취소와 타임아웃을 코드가 협조적으로 받아들이는가 — `CancellationException`을 다시 던지는가(2장)
3. 블로킹 코드를 어느 디스패처로 격리하고, 동시 실행 수를 몇으로 묶는가(3장)
4. 스트림을 cold `Flow`로 둘지, hot `StateFlow`·`SharedFlow`로 공유할지, 백프레셔를 어디에 둘지(4장)
5. Spring MVC + 가상 스레드와 WebFlux + 코루틴 중 어느 런타임을 기준으로 삼는가(5장)

## 2. 취소와 예외 전파의 함정

### 2.1 협조적 취소

`Job.cancel()`은 코루틴을 즉시 죽이지 않습니다. "취소해 달라"고 상태만 바꿉니다. 코루틴은 다음 중단 지점에서야 `CancellationException`을 받습니다. 그 사이에 긴 루프나 블로킹 호출이 있으면 취소는 그동안 무시됩니다.

```kotlin
suspend fun processAll(items: List<Item>) = coroutineScope {
    for (item in items) {
        ensureActive()          // 취소됐으면 CancellationException을 던진다
        process(item)           // 중단 없는 무거운 작업이어도 다음 항목 전에 멈춘다
    }
}
```

- `ensureActive()` — 코루틴이 취소됐으면 즉시 `CancellationException`을 던집니다. `isActive`는 불리언으로 확인만 합니다.
- `yield()` — 현재 스레드를 다른 코루틴에게 양보하고, 취소 여부도 확인합니다.
- 블로킹 호출 중이라면 `runInterruptible`로 감싸 `Thread.interrupt()`가 전달되게 합니다. JDBC는 드라이버에 따라 interrupt를 무시하므로, 소켓 타임아웃과 `withTimeout`을 함께 겁니다.
- 정리 블록(`finally`)도 취소 상태에서 실행됩니다. 그 안의 중단 함수는 바로 취소되므로 2.4절의 `nonCancellable`이 필요합니다.

### 2.2 CancellationException을 삼키는 코드

가장 흔하고, 가장 늦게 발견되는 버그입니다.

```kotlin
// 잘못된 예: 취소가 삼켜진다
suspend fun load(id: String): User? = runCatching {
    api.fetch(id)
}.getOrNull()
```

`runCatching`은 `Throwable` 전체를 잡습니다. 호출자가 타임아웃하거나 요청을 취소해 `CancellationException`이 던져져도 `null`로 바뀌어 정상 반환합니다. 호출자는 작업이 끝난 줄 알고 다음 단계로 가고, 취소된 줄 알았던 코루틴은 계속 돌아 DB 커넥션과 CPU를 붙잡습니다. `catch (e: Exception)`도 `CancellationException`이 `Exception`의 하위 타입이라 똑같이 삼킵니다.

```kotlin
// 올바른 예: 취소는 다시 던지고, 업무 예외만 처리한다
suspend fun load(id: String): User? = try {
    api.fetch(id)
} catch (e: CancellationException) {
    throw e
} catch (e: IOException) {
    null
}
```

- `withTimeout`이 던지는 `TimeoutCancellationException`도 `CancellationException`의 하위 타입입니다. 타임아웃만 잡고 싶다면 `catch (e: TimeoutCancellationException)`으로 따로 잡되, 다른 취소는 그대로 던집니다.
- `finally` 안에서 예외를 던지면 원래 예외를 덮어씁니다. 정리 중 실패는 로그로 남기고 원래 예외를 살립니다.
- `Flow.catch { }` 연산자는 중단을 전파하는 예외가 아니라 업스트림 예외만 처리합니다. `collect` 블록 안의 `try/catch`와 같은 규칙을 기억합니다.
- Spring의 `@Transactional` 프록시도 `RuntimeException`·`Error`에서만 기본 롤백하고, `CancellationException`이 코루틴 밖 경계로 새어 나가면 트랜잭션 처리가 꼬일 수 있습니다. 트랜잭션 경계는 `withContext`·`coroutineScope` 안쪽에 두고, 취소는 그대로 통과시킵니다. 트랜잭션 함정은 [Spring `@Transactional` 함정](/posts/spring-transactional-pitfalls/)에 따로 정리했습니다.

### 2.3 launch와 async, CoroutineExceptionHandler의 범위

| 빌더 | 예외가 형제·부모에게 | 호출자가 받는 방법 | 핸들러 |
|---|---|---|---|
| `launch` | 즉시 전파 — 형제 취소 | 받을 수 없음(`Job`만 반환) | 루트 코루틴의 `CoroutineExceptionHandler` |
| `async` | 부모로 전파 — 형제 취소 | `Deferred.await()`에서 다시 던짐 | `await`하면 핸들러를 타지 않음 |
| `withContext` | 호출자에게 그대로 던짐 | `try/catch` | 없음 |
| `coroutineScope` | 자식 실패 시 형제 취소, 호출자에게 던짐 | `try/catch` | 자식의 핸들러는 무시 |
| `supervisorScope` | 격리 — 형제 계속 실행 | 실패한 자식의 `await()` | 루트 자식이면 핸들러 |

`CoroutineExceptionHandler`는 이름처럼 "모든 예외를 잡는" 장치가 아닙니다.

- **루트 코루틴의 컨텍스트에 있을 때만** 호출됩니다. 부모에게 예외를 넘기는 자식 코루틴의 컨텍스트에 넣어도 무시됩니다. 그래서 `CoroutineScope(SupervisorJob() + handler)`나 최상위 `launch`에 붙입니다.
- `CancellationException`은 잡지 않습니다. 정상적인 취소는 오류가 아닙니다.
- `async`는 예외를 `Deferred`에 담았다가 `await()`에서 호출자에게 던지므로, 호출자가 처리하는 구조에서는 핸들러를 거치지 않습니다. `supervisorScope` 안에서 `async`를 만들고 `await`를 잊으면 예외가 조용히 사라집니다.
- JVM에서는 잡지 못한 예외가 결국 스레드의 `UncaughtExceptionHandler`로 갑니다. 전역 로깅·경보를 붙이려면 이 지점을 보고, 코루틴별 맥락은 `CoroutineName`과 MDC로 남깁니다.

```kotlin
val handler = CoroutineExceptionHandler { _, e ->
    log.error("처리되지 않은 코루틴 예외", e)
}

// 애플리케이션 수명 스코프: 루트 자식의 예외가 핸들러로 간다
@Bean(destroyMethod = "cancel")
fun applicationScope(): CoroutineScope =
    CoroutineScope(SupervisorJob() + Dispatchers.Default + handler)
```

### 2.4 정리 작업 — `withContext(NonCancellable)`에서 `nonCancellable`로

`finally` 안에서 커넥션을 닫거나 임시 파일을 지우는 중단 함수를 부르면, 이미 취소된 코루틴이라 첫 중단 지점에서 바로 `CancellationException`이 납니다. 오랫동안의 정답은 `withContext(NonCancellable)`이었습니다.

```kotlin
// 1.11.0 이하
try {
    stream.writeTo(file)
} finally {
    withContext(NonCancellable) {
        stream.close()
    }
}
```

`NonCancellable`은 `Job`을 구현한 객체라 `withContext`에 쓰는 것 말고 다른 용도로 쓰면 구조적 동시성이 깨집니다. `withContext(NonCancellable + Dispatchers.IO)`처럼 다른 요소를 섞으면, 블록이 끝난 뒤 원래 디스패처로 돌아가는 지점에서 **prompt cancellation** 때문에 `CancellationException`이 나 원래 예외를 덮습니다. 그래서 공식 문서는 `NonCancellable`만 `withContext`에 넘기고, 안쪽에서 `withContext(Dispatchers.IO)`를 한 번 더 쓰라고 안내합니다.

**1.12.0-rc01**은 이 함정을 없앤 **`nonCancellable { }`** 함수를 추가했습니다(#4768).

```kotlin
// 1.12.0-rc01+
try {
    stream.writeTo(file)
} finally {
    nonCancellable {
        withContext(Dispatchers.IO) { stream.close() }
    }
}
```

`nonCancellable`은 `coroutineScope`처럼 블록을 `CoroutineScope`로 받고, 호출자의 취소와 무관하게 블록을 끝까지 실행합니다. 블록 안에서 `launch`한 자식도 함께 기다립니다. 대신 **prompt cancellation 보장이 없습니다.** 블록이 끝난 직후에는 호출자가 이미 취소됐는지 확인해 주지 않으므로, 정리 뒤에 계속 업무를 하려면 `ensureActive()`를 한 번 부릅니다.

- 1.12.0-rc01에서 `NonCancellable` 객체는 deprecated 경고(WARNING)이고, 1.13에서 ERROR, 1.14에서 HIDDEN 예정입니다. `nonCancellable`은 실험적 표시 없이 공개됐습니다.
- 아직 1.11.0을 쓰는 프로젝트라면 `withContext(NonCancellable)`를 그대로 두되, 다른 컨텍스트 요소를 섞지 않는 규칙만 지키면 됩니다.

### 2.5 Kotlin 2.4.20 — `StackTraceRecoverable`

코루틴 스택 트레이스 복구는 한 코루틴에서 난 예외를 다른 코루틴이 다시 던질 때, 원래 발생 위치와 다시 던진 위치를 함께 보여 주려고 예외의 사본을 만드는 기능입니다. 지금까지는 생성자가 메시지·원인(cause)·둘 다·없음을 받는 예외에만 자동으로 동작했습니다. 오류 코드처럼 **필수 인자가 더 있는 예외**는 사본을 만들지 못해 스택에 맥락이 빠졌습니다.

**Kotlin 2.4.20**(2026-09-07)은 표준 라이브러리에 `StackTraceRecoverable` 인터페이스를 넣어, 라이브러리가 `kotlinx.coroutines`에 의존하지 않고도 사본 생성 방법을 정의하게 했습니다(KT-86595).

```kotlin
@OptIn(ExperimentalStdlibCoroutineSupportApi::class)
class PaymentDeclinedException private constructor(
    val code: Int,
    cause: Throwable?,
) : IllegalStateException("결제 거절 코드 $code", cause),
    StackTraceRecoverable {

    constructor(code: Int) : this(code, null)

    override fun copyForStackTraceRecovery(): PaymentDeclinedException =
        PaymentDeclinedException(code, this)
}
```

- `copyForStackTraceRecovery()`에서 새 인스턴스를 돌려주거나, 사본을 만들고 싶지 않으면 `null`을 반환합니다.
- `@OptIn(ExperimentalStdlibCoroutineSupportApi::class)`가 필요하고, 인터페이스는 모든 타깃에 있지만 `kotlinx.coroutines`는 JVM에서만 사용합니다.
- **1.12.0-rc01**은 클래스패스에서 클래스가 사라졌을 때 스택 트레이스 복구가 크래시하던 문제(#4677)를 함께 고쳤습니다.
- 같은 2.4.20 릴리스에서 JVM 21+ 타깃의 `when` `invokedynamic` 컴파일이 Stable·기본 활성(KT-78079)이 됐습니다. 코루틴과 직접 관계는 없지만 Boot 4.2가 관리하는 Kotlin 2.4.21의 바이트코드가 달라지는 부분입니다.

### 2.6 취소·예외가 흐르는 길

```mermaid
flowchart TB
  P["부모 코루틴<br/>coroutineScope"] --> C1["자식 A: launch"]
  P --> C2["자식 B: async"]
  C1 -.->|"RuntimeException"| PX["부모로 예외 전파"]
  C2 -.->|"IOException"| F["Deferred에 예외 보관"]
  F -->|"await 호출"| PX
  PX --> CC["형제 A·B 취소<br/>CancellationException"]
  CC --> CE["finally 정리 블록<br/>nonCancellable로 감싸기"]
  PX --> H{"루트 코루틴인가"}
  H -->|"예"| EH["CoroutineExceptionHandler<br/>또는 스레드 기본 핸들러"]
  H -->|"아니오"| UP["조상 부모 Job으로 전파"]
```

## 3. Dispatcher 선택과 블로킹 격리

### 3.1 Default·IO·Unconfined

| 디스패처 | 스레드 | 기본 크기 | 쓰는 자리 |
|---|---|---|---|
| `Dispatchers.Default` | 공용 풀(`DefaultDispatcher-worker-N`) | `max(2, CPU 코어 수)` | CPU 연산, 중단 함수 API |
| `Dispatchers.IO` | `Default`와 같은 풀 | 병렬 실행 상한 `max(64, 코어 수)`, `kotlinx.coroutines.io.parallelism`으로 변경 | JDBC, 파일, 블로킹 HTTP |
| `Dispatchers.Main` | UI 스레드 | 1 | Android·JavaFX UI 갱신 |
| `Dispatchers.Unconfined` | 중단을 재개한 스레드 그대로 | 없음 | 테스트·특수 목적. 업무 코드 기본값으로 쓰지 않는다 |

알아 둘 구현 세부가 셋 있습니다.

- `Default`와 `IO`는 **같은 스레드 풀**을 공유합니다. `Default`에서 `withContext(Dispatchers.IO)`로 넘어갈 때는 실제 스레드 전환 없이 같은 스레드에서 이어 실행되려고 시도합니다.
- `IO`의 상한은 엄격한 스레드 수가 아니라 **동시에 실행 중인 블로킹 작업 수**의 상한입니다. 시작·종료 중인 스레드는 잠깐 상한을 넘을 수 있습니다.
- `IO.limitedParallelism(n)`으로 만든 뷰는 `IO`의 상한에 묶이지 않습니다(elasticity). 개념적으로 무제한 풀 위의 뷰이고, 평시에는 스레드를 공유합니다. 그래서 `IO` 64개와 별도 뷰 `limitedParallelism(100)`을 함께 두면 피크에는 `64 + 100`개가 동시에 돌 수 있습니다.

### 3.2 limitedParallelism — 이름 붙인 전용 뷰

외부 API나 DB가 동시에 몇 개까지 받는지 정해져 있다면, 그 숫자를 코드에 드러냅니다.

```kotlin
private val dbDispatcher = Dispatchers.IO.limitedParallelism(16, "db")
private val paymentDispatcher = Dispatchers.IO.limitedParallelism(4, "payment-gateway")
```

- 두 번째 인자 `name`은 1.9.0부터 지원합니다(#4023). 스레드 덤프와 DebugProbes에서 어느 뷰인지 이름으로 보입니다.
- `limitedParallelism(1)`은 접근을 순차화합니다. 공유 상태를 보호하는 **락이 아니라 실행 순서 보장**이므로, 그 안에서 다시 같은 뷰로 들어가는 중첩 호출이 있으면 영원히 기다립니다.
- `Default.limitedParallelism(n)`으로 만든 뷰가 꽉 차면 `Default` 전체가 굶던 문제가 있었습니다(#4802). **1.12.0-rc01**이 워커 재디스패치를 공정 요청으로 바꿔 이를 고쳤습니다(#4804). 같이 고친 `IO`·`Default`의 진행 정지 버그(#4743, #4528, #4751)도 같은 릴리스입니다. `Default` 위에 바쁜 limited 뷰를 얹어 쓰고 있다면 1.12 GA를 기다려 옮기는 편이 안전합니다.

### 3.3 withContext 전환 비용

`withContext`는 매번 새 스레드로 넘기는 연산이 아닙니다.

- **같은 디스패처**면 `isDispatchNeeded()`가 false를 돌려주는 빠른 경로를 타고, 디스패치 없이 블록을 실행합니다.
- `Default` ↔ `IO`는 같은 풀이라 같은 스레드에서 이어 실행되는 경우가 많습니다.
- 사용자 지정 디스패처, `limitedParallelism` 뷰로의 전환은 실제 디스패치 비용이 붙습니다.

그래서 규칙은 둘입니다. 작은 함수 하나마다 `withContext(Dispatchers.IO)`를 감싸지 말고, **블로킹 구간 전체를 한 번 감쌉니다.** 그리고 `withContext`는 **prompt cancellation**을 지킵니다. 블록이 성공했더라도 원래 디스패처로 돌아가는 지점에서 취소가 감지되면 `CancellationException`을 던집니다. 블록의 결과가 아니라 취소가 이긴다는 뜻입니다.

### 3.4 JDBC·블로킹 I/O 격리

JPA·JDBC·MyBatis는 선언만 보면 동기입니다. 코루틴 안에서 부르면 호출한 스레드를 붙잡습니다. WebFlux 요청 처리 스레드(이벤트 루프)에서 그대로 부르면 그 스레드가 막혀 다른 요청까지 멈춥니다.

```kotlin
@Repository
class OrderRepository(private val jdbc: JdbcClient) {

    suspend fun find(id: Long): Order? = withContext(dbDispatcher) {
        jdbc.sql("select * from orders where id = ?")
            .param(id)
            .query(OrderRow::class.java)
            .optional()
            .orElse(null)
    }
}
```

- 격리 지점은 **리포지토리나 클라이언트 어댑터의 경계 한 곳**에 둡니다. 컨트롤러와 서비스까지 `withContext`가 퍼지면 디스패처가 업무 코드의 관심사가 됩니다.
- `runInterruptible { ... }`은 블로킹 호출 중 취소가 오면 `Thread.interrupt()`로 깨우려고 시도합니다. 소켓 read처럼 인터럽트에 반응하는 호출에 어울리고, 인터럽트를 무시하는 드라이버에는 효과가 없습니다.
- 커넥션 풀이 허용하는 동시 쿼리 수가 `dbDispatcher`의 병렬 수보다 작으면, 코루틴이 아니라 **HikariCP 대기 줄**이 병목이 됩니다. 풀 크기와 타임아웃을 함께 봅니다(5.7절).
- JDK 21+에서는 가상 스레드 실행기(`Executors.newVirtualThreadPerTaskExecutor().asCoroutineDispatcher()`)를 전용 디스패처로 쓸 수 있습니다. 블로킹 호출을 많이 하는 클라이언트에 유용하지만, 핀(pinning)과 풀 설정 같은 가상 스레드의 제약이 그대로 따라옵니다.

### 3.5 1.11.0 — CoroutineDispatcher 컨텍스트 키 deprecated

1.10 이하에서는 `coroutineContext[CoroutineDispatcher]`로 현재 디스패처를 꺼냈습니다. **1.11.0**은 `CoroutineDispatcher`를 코루틴 컨텍스트의 키로 쓰는 것을 deprecated로 표시하고 `ContinuationInterceptor`를 쓰라고 안내합니다(#4333).

```kotlin
// 1.10 이하
val dispatcher = coroutineContext[CoroutineDispatcher] ?: Dispatchers.Default

// 1.11.0+
val dispatcher =
    coroutineContext[ContinuationInterceptor] as? CoroutineDispatcher ?: Dispatchers.Default
```

디스패처를 직접 키로 쓰던 유틸리티 함수나 인터셉터가 있다면 검색해서 바꿔 둡니다. 코루틴 라이브러리의 다른 작은 추가로는 `CompletableDeferred.asDeferred`(읽기 전용 `Deferred` 뷰, #4408)와 `StateFlow.onSubscription`의 `StateFlow` 반환 오버로드(#4275)가 있습니다.

### 3.6 타임아웃 — `withTimeout`과 `withTimeoutOrNull`

```kotlin
val user = withTimeout(300.milliseconds) { userClient.fetch(id) }
val cached = withTimeoutOrNull(50.milliseconds) { cache.get(id) }   // 없으면 null
```

- `withTimeout`은 시간이 지나면 `TimeoutCancellationException`을 던집니다. 이 예외는 `CancellationException`의 하위 타입이라 2.2절의 규칙이 그대로 적용됩니다. `catch (e: Exception)`으로 잡으면 타임아웃이 정상 흐름처럼 보이고 취소 전파도 끊깁니다.
- `withTimeoutOrNull`은 타임아웃을 `null`로 바꿉니다. "없어도 되는 보조 조회"에만 쓰고, 필수 의존성에는 `withTimeout`으로 실패를 드러냅니다.
- `withTimeout`은 **협조적**입니다. 블로킹 호출은 멈추지 않습니다. 타임아웃 안에 JDBC를 넣었다면 `runInterruptible`이나 소켓 타임아웃을 함께 겁니다.
- 중첩할 때는 바깥 예산이 안쪽보다 커야 합니다. 예를 들어 요청 전체 5초 예산이면 안쪽 호출은 1~2초로 잡고, 남은 시간만큼만 기다리게 합니다. 계층별 예산과 `statement_timeout`은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)에 정리해 두었습니다.
- 코루틴 타임아웃을 재시도와 함께 쓸 때는 시도 횟수와 전체 예산을 따로 둡니다. 재시도 폭풍은 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)를 참고합니다.

### 3.7 Dispatcher 선택

```mermaid
flowchart TD
  Q["이 작업이 스레드를 붙잡고 기다리나"] -->|"아니오: CPU 연산·suspend API"| D["Dispatchers.Default"]
  Q -->|"예: JDBC·파일·블로킹 HTTP"| IO["Dispatchers.IO<br/>상한 max(64, 코어 수)"]
  D --> DQ{"직렬화가 필요하나"}
  DQ -->|"예"| D1["Default.limitedParallelism(1)"]
  DQ -->|"아니오"| D2["공용 Default 풀"]
  IO --> IQ{"외부 한도에 맞춰<br/>동시 수를 묶나"}
  IQ -->|"예"| I1["IO.limitedParallelism(n, 이름)"]
  IQ -->|"아니오"| I2["공용 IO 뷰"]
  I1 --> T["withTimeout·withTimeoutOrNull로 상한"]
  I2 --> T
```

## 4. Flow·Channel·백프레셔

### 4.1 cold Flow와 hot StateFlow·SharedFlow

| 종류 | 생산 시점 | 값 보관 | 대표 쓰임 |
|---|---|---|---|
| `Flow` | 수집할 때마다 새로 실행(cold) | 없음 | 조회 파이프라인, 스트리밍 응답 |
| `StateFlow` | 항상 살아 있음(hot) | 최신 값 1개, 같은 값은 합침 | UI·요청 상태, 캐시 스냅샷 |
| `SharedFlow` | 항상 살아 있음(hot) | `replay`·`extraBufferCapacity` 설정 | 이벤트 브로드캐스트 |
| `Channel` | 만들어질 때부터 버퍼 보유 | `capacity`(기본 rendezvous) | 작업 분배(fan-out), 단일 소비자(actor) |

- `Flow`는 **수집하는 쪽이 생산 속도를 정합니다.** `emit`은 소비자가 처리할 때까지 중단되므로 자연스러운 백프레셔가 생깁니다.
- `StateFlow`는 현재 값이 늘 있고 `.value`로 읽힙니다. 같은 값(`equals`)은 다시 내보내지 않으며, 새 수집자에게 최신 값을 즉시 보냅니다.
- `SharedFlow`의 기본 버퍼는 0입니다. 여러 수집자에게 손실 없이 보내려면 `extraBufferCapacity`를 주거나, 느린 수집자를 버릴지(`onBufferOverflow`)를 정합니다.
- `Channel`은 `send`와 `receive`가 맞을 때까지 멈추는 rendezvous가 기본입니다. 버퍼 크기를 `capacity`로 정하고, 코루틴 사이의 작업 큐로 씁니다.

### 4.2 buffer·conflate·collectLatest

기본 `Flow`는 생산자와 소비자가 한 줄로 순서대로 돕니다. 소비가 느리면 생산도 느려집니다. 이 사이에 완충 장치를 넣는 것이 `buffer`, `conflate`, `collectLatest`입니다.

```kotlin
// 생산자는 16개까지 앞서 나가고, 소비자는 순서대로 처리
priceFeed.flowOn(Dispatchers.IO)
    .buffer(16)
    .collect { price -> update(price) }

// 중간 값은 버리고 최신 값만 처리 — UI·대시보드
priceFeed.conflate().collect { price -> render(price) }

// 새 값이 오면 이전 처리 블록을 취소 — 검색·자동완성
queryChanges.collectLatest { query -> search(query) }
```

| 연산자 | 하는 일 | 주의 |
|---|---|---|
| `buffer(n)` | 생산자와 소비자 사이에 용량 n 채널을 둔다 | 순서는 유지, 메모리 n개 |
| `conflate()` | 버퍼 용량 1·`DROP_OLDEST` — 최신값만 소비 | 중간 값 손실을 허용해야 한다 |
| `collectLatest { }` | 새 값이 오면 이전 블록을 취소 | 블록 안에서 정리(`finally`)를 쓴다 |
| `flowOn(디스패처)` | **상류** 연산자·생산자의 컨텍스트를 바꾼다 | 하류 `collect`는 수집자 디스패처 그대로 |
| `channelFlow { }` | 여러 코루틴에서 `send`로 동시 생산 | 자식 코루틴을 구조적으로 기다림 |
| `buffer(n, BufferOverflow.DROP_OLDEST)` | 버퍼가 차면 가장 오래된 값 버림 | 지연 허용치에 따라 `SUSPEND` 기본값 이동 |

`flowOn`의 위치가 중요합니다. `flowOn`은 **자기 위쪽**에만 적용되고 수집하는 쪽에는 적용되지 않습니다. 그래서 `collect` 안에서 블로킹 호출을 하면 `flowOn(Dispatchers.IO)`가 그 블록을 바꿔 주지 않습니다. 수집 블록의 블로킹은 `collect`를 `withContext`로 감싸거나 `flowOn`을 파이프라인 맨 앞에 둡니다.

### 4.3 flatMapMerge·flatMapLatest

한 이벤트가 여러 개의 비동기 조회로 이어질 때 씁니다.

```kotlin
suspend fun enrichAll(ids: List<Long>): List<Detail> =
    ids.asFlow()
        .flatMapMerge(concurrency = 8) { id ->
            flow { emit(detailClient.fetch(id)) }.flowOn(dbDispatcher)
        }
        .toList()
```

- `flatMapMerge(concurrency)`는 내부 `Flow`를 최대 concurrency개까지 병렬로 돌리고 결과를 도착 순서대로 흘려보냅니다. N+1 조회를 코루틴으로 바꿀 때 기본 선택지입니다.
- `flatMapLatest`는 새 값이 오면 이전 내부 `Flow`를 취소합니다. 검색어가 바뀔 때 앞선 조회를 버리는 패턴입니다.
- `flatMapConcat`은 내부 `Flow`를 하나씩 순서대로 보냅니다. 순서가 곧 의미인 경우에만 씁니다.
- **1.12.0-rc01**은 `flatMapMerge`가 업스트림을 원자적으로 시작하지 않던 문제(#4815)와 `merge`·`flatMapMerge` 뒤에 `buffer`를 붙였을 때 버퍼가 합쳐지지 않던 문제(#4795)를 고쳤습니다.

### 4.4 1.11.0·1.12.0-rc01 변경점

| 버전 | 변경 | 실무 영향 |
|---|---|---|
| 1.11.0 | `SharedFlow.asFlow()` 추가(#4530) | 핫 스트림을 `Flow` 타입으로 넘겨 수집자가 hot 시맨틱을 의식하지 않게 한다. `replay`·버퍼 동작은 그대로 |
| 1.11.0 | `Flow`를 `Map`으로 모으는 터미널 연산자 — `associate`, `associateBy`, `associateWith`, `groupBy`(#1541) | `toList().toMap()` 우회가 없어진다 |
| 1.11.0 | `StateFlow.collectLatest`가 `Nothing`을 반환하는 오버로드(#4454) | `collectLatest` 뒤의 도달 불가 코드를 컴파일러가 찾아 준다 |
| 1.11.0 | `SharedFlow` 수집자와 발행자가 동시에 취소될 때 상태가 깨지던 버그(#4583), `flowOn`의 `ThreadContextElement` 갱신 오류(#4403) | 업그레이드 권장 |
| 1.12.0-rc01 | `flow` 방출 성능이 단순 경로에서 약 20% 향상(#4767) | 핫 패스 파이프라인에 체감 |
| 1.12.0-rc01 | 방출 시 스레드 컨텍스트 요소 복원 누락(#4754), 버퍼 없는 `SharedFlow`의 간헐적 유실(#4759) | 컨텍스트·이벤트 유실 이슈 해결 |
| 1.12.0-rc01 | 소스를 취소하던 `await` 오버로드를 `consume`으로 개명(#4329), `mayInterruptIfRunning` 추가(#4814) | `kotlinx-coroutines-jdk8`(Future)·`kotlinx-coroutines-guava`의 `await()`를 쓰던 코드는 `consume()`으로 바꾼다. `Deferred.await()`는 그대로 |

`consume` 개명은 두 종류의 `await`를 구분하려는 것입니다. `Deferred.await()`는 여러 수집자가 따로 기다려도 소스가 취소되지 않지만, `kotlinx-coroutines-jdk8`·`guava`의 `Future.await()`는 기다리던 코루틴이 취소되면 `Future` 자체를 취소했습니다. 이름이 같아서 `future.await()`와 `future.asDeferred().await()`의 동작이 달랐던 것이 혼란의 원인이었습니다. 이제 소스를 취소하는 쪽은 `consume()`이고, `Future.consume()`은 `mayInterruptIfRunning`으로 취소 시 `cancel(true)`를 부를지 고릅니다.

또 하나, **1.12.0-rc01**의 `kotlinx-coroutines-slf4j`는 `MDCContext`에 `plus` 함수를 추가했습니다(#4600). 컨텍스트에 MDC 맵을 결합하는 코드가 간단해집니다.

### 4.5 상태·이벤트 스트림 실무 패턴

서비스가 hot 스트림을 들고 여러 소비자에게 나눠 줄 때 가장 자주 쓰는 형태는 `stateIn`과 `shareIn`입니다.

```kotlin
class PriceService(
    private val client: PriceClient,
    scope: CoroutineScope,
) {
    private val refresh = MutableSharedFlow<Unit>(extraBufferCapacity = 1)

    val prices: StateFlow<Map<String, Price>> = refresh
        .flatMapLatest { flow { emit(client.fetchAll()) }.flowOn(Dispatchers.IO) }
        .catch { e -> log.warn("시세 갱신 실패", e); emit(emptyMap()) }
        .stateIn(scope, SharingStarted.WhileSubscribed(5_000), emptyMap())

    fun refresh() { refresh.tryEmit(Unit) }
}
```

- `stateIn`의 세 번째 인자는 초기값입니다. 수집자가 없을 때 업스트림을 어떻게 할지는 `SharingStarted`가 정합니다. `WhileSubscribed(5_000)`은 마지막 수집자가 떠난 뒤 5초까지 업스트림을 유지해, 화면 회전이나 짧은 재구독마다 다시 조회하지 않게 합니다.
- `shareIn`은 초기값이 없는 `SharedFlow`를 만듭니다. 이벤트 브로드캐스트에 쓰고, `replay`와 버퍼 정책을 명시합니다.
- `tryEmit`은 버퍼가 없으면 실패합니다. 손실을 허용하지 않는 신호라면 `capacity = 0`으로 두고 `MutableSharedFlow`의 `emit`을 `suspend` 컨텍스트에서 부릅니다.
- `stateIn`에 넘긴 스코프가 사라지면 스트림도 끝납니다. 요청 스코프를 넘기면 요청이 끝날 때 함께 끝나므로, 보통은 애플리케이션 수명 스코프를 주입합니다.
- 실시간 스트림을 HTTP로 내보내는 선택지(SSE·WebSocket)는 [SSE vs WebSocket 실무 설계](/posts/sse-vs-websocket-realtime-design/)에서 비교했습니다.

## 5. Spring Boot 4.2·Framework 7.1 통합과 가상 스레드

### 5.1 기준선

| 항목 | Spring Boot 4.2.0 기준 | 비고 |
|---|---|---|
| Spring Framework | `7.1.0` | 패치 `7.1.1` |
| Kotlin | `2.4.21` | BOM 관리 버전. 최소 기준선은 2.2(`apiVersion`·`languageVersion=2.2`) |
| kotlinx.coroutines | `1.11.0` | BOM 관리. 1.12.0은 아직 rc01 |
| `io.micrometer:context-propagation` | `1.2.1` | 코루틴 자동 컨텍스트 전파에 필요 |
| `org.jspecify:jspecify` | `1.0.1` | Kotlin null-safety로 자동 변환 |
| 패치 릴리스 | `4.2.1`(2026-12-18) | 4.2.0은 2026-11-19 |

Spring Boot 4.0과 Framework 7.0이 Kotlin 2.2를 기준선으로 잡았고, 4.1은 Kotlin 2.3을, **4.2와 Framework 7.1은 Kotlin 2.4를 활용**합니다. 라이브러리를 만든다면 stdlib 기준선은 2.2로 두고(컴파일러 옵션 `apiVersion`·`languageVersion=2.2`), 애플리케이션은 4.2가 관리하는 2.4.21을 그대로 쓰면 됩니다. 4.2.0은 Kotlin 2.4.21과 함께 coroutines도 1.11.0으로 올립니다.

### 5.2 Kotlin 2.4 설정 — 주석 타깃과 JSpecify

**주석 타깃.** Kotlin 2.2부터 기본 use-site 타깃 규칙이 바뀌어 `@Email` 같은 애노테이션이 생성자 파라미터에도 적용되기 시작했고, 2.2~2.3에서는 `-Xannotation-default-target=param-property`를 명시해야 했습니다. **Kotlin 2.4.0**부터 새 규칙이 기본값입니다 — `param`과 `property`에 적용하고, `property`가 해당하지 않을 때만 `field`를 씁니다.

```kotlin
kotlin {
    compilerOptions {
        // Kotlin 2.2·2.3에서 2.4와 같은 동작을 원할 때. 2.4.0+에서는 기본값이므로 불필요
        freeCompilerArgs.add("-Xannotation-default-target=param-property")
    }
}
```

이 변화가 업무 코드에 중요한 이유는 Jakarta Bean Validation입니다. 예전에는 생성자 프로퍼티에 `@field:`를 빠뜨리면 검증이 조용히 꺼졌지만, 이제는 `@param`과 `@field`에 함께 붙어 검증이 켜집니다. “지금까지 통과하던 잘못된 요청이 400으로 바뀌는” 변화가 될 수 있으니, 2.2/2.3에서 올라가는 팀은 경계의 검증 테스트를 먼저 돌려 보세요. 이전 규칙으로 되돌리는 임시 탈출구는 `-Xannotation-default-target=first-only`입니다.

**JSpecify.** Spring Framework 7은 JSpecify 애노테이션으로 API의 null 여부를 선언하고, Kotlin 2.1+는 이를 Kotlin null-safety로 자동 변환합니다. Spring·Reactor·Micrometer API에 플랫폼 타입이 사실상 사라졌고, null 반환 가능한 곳은 `T?`로 보입니다. 예전 코드에서 `!!`로 눌러 두었던 곳은 컴파일러가 경고하거나 에러로 알려 줍니다.

**플러그인.** `kotlin("plugin.spring")`은 `@Configuration`·`@Component` 클래스에 자동으로 `all-open`을 적용합니다. `kotlin("plugin.noarg")`는 JPA 엔티티용 생성자를 만듭니다. 둘 다 유지합니다.

### 5.3 WebFlux 코루틴 컨트롤러

Spring Framework는 WebFlux와 Spring MVC 둘 다에서 `suspend` 함수와 `Flow` 반환값을 지원합니다. 먼저 WebFlux 기준 형태입니다.

```kotlin
@RestController
class OrderController(
    private val orders: OrderService,
    private val shipping: WebClient,
) {
    @GetMapping("/orders/{id}")
    suspend fun order(@PathVariable id: Long): OrderView = orders.find(id)

    @GetMapping("/orders/stream", produces = [MediaType.TEXT_EVENT_STREAM_VALUE])
    fun stream(): Flow<OrderEvent> = orders.watch()

    @GetMapping("/orders/{id}/preview")
    suspend fun preview(@PathVariable id: Long): Preview = coroutineScope {
        val order = async { orders.find(id) }
        val delivery = async {
            shipping.get().uri("/shipping/{id}", id)
                .retrieve().awaitBody<Delivery>()
        }
        Preview(order.await(), delivery.await())
    }
}
```

- `suspend fun`은 `Mono<T>`를, `Flow<T>`는 `Flux<T>`를 대신합니다. 반환이 비어 있을 수 있으면 `T?`로 적습니다.
- `coRouter { }`와 `CoWebFilter`는 WebFlux의 함수형 API입니다.

```kotlin
@Bean
fun orderRoutes(handler: OrderHandler) = coRouter {
    GET("/orders", handler::list)
    GET("/orders/{id}", handler::get)
}
```

- `CoWebFilter`는 필터마다 코루틴 컨텍스트(디스패처 등)를 요청에 맞게 바꿀 수 있습니다. 스프링이 코루틴을 Reactor로 바꿔 다루는 지점(`CoroutinesUtils#invokeSuspendingFunction`)의 기본 디스패처는 `Dispatchers.Unconfined`입니다. 첫 중단 전까지는 요청 스레드에서 돕니다. 블로킹 호출을 이 경로에 그냥 두면 이벤트 루프가 막히므로, 3.4절처럼 `withContext`로 격리합니다.
- `Flow<T>`를 SSE나 JSON 스트림으로 내보내는 선택지와 리버스 프록시 버퍼링은 [SSE vs WebSocket 실무 설계](/posts/sse-vs-websocket-realtime-design/)에 정리해 두었습니다.

### 5.4 컨텍스트 전파 — traceId와 MDC

코루틴은 스레드를 갈아타므로 `ThreadLocal`에 있는 traceId·MDC·보안 컨텍스트가 다음 스레드로 자동으로 따라오지 않습니다. Spring Boot 4.0·Framework 7.0은 코루틴용 자동 컨텍스트 전파를 넣었습니다.

```yaml
spring:
  reactor:
    context-propagation: auto
```

```kotlin
implementation("io.micrometer:context-propagation")
```

이 두 가지가 있으면 `CoroutinesUtils#invokeSuspendingFunction`이 `Hooks.enableAutomaticContextPropagation()`을 켠 상태로 suspend 함수를 호출하고, 디스패처를 갈아타도 Micrometer Observation·traceId·MDC가 이어집니다. 코루틴을 직접 만드는 코드(`launch`, `flow`, `withContext`)에서는 `PropagationContextElement`가 같은 역할을 합니다.

- **MDC를 직접 다룰 때** — `kotlinx-coroutines-slf4j`의 `MDCContext()`는 현재 스레드의 MDC를 코루틴 컨텍스트에 실어 디스패처 전환마다 복원합니다.

```kotlin
withContext(MDCContext(mapOf("orderId" to id.toString()))) {
    log.info("주문 처리 시작")      // 로그 패턴에 %X{orderId}가 있으면 함께 찍힌다
}
```

- **1.12.0-rc01**은 `MDCContext`에 `plus` 연산자를 추가해(#4600) 두 맵을 합치는 코드를 짧게 만들었습니다.
- `@Scheduled`에 붙은 `suspend` 함수도 Framework 7.0부터 `PropagationContextElement`로 관측이 이어집니다.
- 스레드 이름만 보면 어느 코루틴인지 알 수 없습니다. `CoroutineName("order-$id")`을 컨텍스트에 넣고, 로그 NDJSON 필드에 코루틴 이름을 넣어 두면 운영에서 추적이 쉬워집니다. 구조화 로그 설정은 [구조화 로깅과 메트릭 실무 설계](/posts/structured-logging-and-metrics-design/)를 참고하세요.
- 스팬이 코루틴 경계를 넘어 어떻게 이어지는지는 [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)에 정리했습니다.

### 5.5 Spring MVC + 가상 스레드 vs WebFlux + 코루틴

두 도구는 같은 문제(스레드를 적게 쓰면서 읽기 쉬운 코드)를 다른 층에서 풉니다. 기준은 "이미 어느 스택에 있는가"입니다.

| 기준 | Spring MVC + Virtual Threads | WebFlux + Kotlin Coroutines |
|---|---|---|
| 켜는 법 | `spring.threads.virtual.enabled=true`, JDK 21+(24+ 권장) | `kotlinx-coroutines-core`·`kotlinx-coroutines-reactor`, WebFlux 스타터 |
| 코드 스타일 | 기존 동기 코드 그대로, JDBC·MyBatis·JPA 호환 | `suspend`·`Flow`로 비동기 API를 순차 문법으로 |
| 블로킹 호출 | 가상 스레드가 블로킹 동안 캐리어를 놓아줌 | 금지에 가깝다 — 이벤트 루프를 막지 않게 `withContext(IO)` 격리 |
| 동시성 제한 | 풀이 없다 — `@ConcurrencyLimit`, `Semaphore`, HikariCP | 구조화 동시성 + `limitedParallelism`, `@ConcurrencyLimit`도 사용 가능 |
| 취소·타임아웃 | 스레드 인터럽트·클라이언트 타임아웃 | 구조적 취소 + `withTimeout`, `withTimeoutOrNull` |
| 스트리밍·백프레셔 | `SseEmitter`·`Flux` 반환 | `Flow` 반환, `buffer`·`conflate`·`collectLatest` |
| 디버깅 | 익숙한 스레드 스택 | 코루틴 디버거·`DebugProbes`·스택 트레이스 복구 |
| 잘 맞는 곳 | MVC+JDBC 기존 서비스, Kotlin이어도 동기 스택 유지 | 이미 WebFlux/Reactor, 외부 API 다중 호출, 스트리밍 |

- 이미 WebFlux나 Reactor로 돌고 있다면 코루틴이 맞는 선택입니다. 가상 스레드는 WebFlux에서 마이그레이션 경로가 되지 못합니다.
- MVC+JDBC 서비스는 가상 스레드로 충분하고, Kotlin에서도 그대로 쓸 수 있습니다. 둘 다 읽기 쉬운 순차 스타일을 주지만, 코루틴은 스코프·디스패처·취소·구조적 동시성과 `Flow`·`Channel`을 추가로 줍니다.
- MVC에서도 `suspend` 컨트롤러는 동작하지만 기본 디스패처가 `Dispatchers.Unconfined`이고, 서블릿 스레드는 가상 스레드가 아닌 이상 블로킹 호출에 그대로 묶입니다. "MVC + 코루틴"은 가상 스레드를 켜는 것의 대체제가 아닙니다.
- 가상 스레드를 켰더니 병목이 HikariCP 커넥션과 다운스트림으로 옮겨 가는 흐름과 핀(pinning)은 [Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/)에 정리해 두었습니다. 공식 FAQ도 "이미 WebFlux·Reactor면 코루틴, MVC·JDBC면 가상 스레드"라는 기준을 분명히 하고, 대기 중인 요청이 캐리어 스레드를 놓아도 **DB 커넥션은 계속 점유**하므로 커넥션 풀·타임아웃·동시성 제한이 여전히 필요하다고 강조합니다.

### 5.6 요청 처리 경로 비교

```mermaid
flowchart TB
  R["HTTP 요청"] --> M["Spring MVC + Virtual Threads<br/>spring.threads.virtual.enabled=true"]
  R --> W["WebFlux + Coroutines<br/>suspend·Flow 컨트롤러"]
  M --> M1["요청마다 가상 스레드<br/>JDBC·MyBatis 그대로 호출"]
  W --> W1["이벤트 루프 + suspend<br/>WebClient·R2DBC로 비동기"]
  M1 --> M2["병목: HikariCP 풀·다운스트림 한도<br/>@ConcurrencyLimit로 상한"]
  W1 --> W2["병목: 이벤트 루프를 막는가<br/>블로킹은 withContext(IO)로 격리"]
  M2 --> C["공통: 타임아웃 예산·커넥션 풀·재시도·서킷 브레이커"]
  W2 --> C
  C --> O["관측: traceId·MDC 전파"]
```

가상 스레드는 풀에 넣지 않으므로 "가상 스레드가 몇 개까지 동시에 실행되는가"에 대한 기본 상한이 없습니다. Spring Framework 7.0의 `@ConcurrencyLimit`이 이 자리를 채웁니다.

```kotlin
@Configuration
@EnableResilientMethods
class ResilienceConfig

@Component
class ReportService(private val generator: ReportGenerator) {
    @ConcurrencyLimit(limitString = "4", accessTimeout = "200ms")
    fun generate(): Report = generator.generate()
}
```

- 기본 정책은 `BLOCK`(한도에 도달하면 기다림)이고, 기다리는 시간은 Framework 7.1.1의 `accessTimeout`으로 정합니다. 빨리 거절하고 싶으면 `policy = ThrottlePolicy.REJECT`를 씁니다(7.0.3+).
- 한도를 정할 때는 CPU 코어가 아니라 **보호할 자원**(DB 커넥션 풀, 외부 API 초당 한도, 무거운 CPU 연산)을 기준으로 잡습니다.

### 5.7 커넥션 풀·타임아웃 예산

| 계층 | 예시 값 | 정하는 곳 |
|---|---|---|
| 게이트웨이·ALB | 10초 | 인프라 설정 |
| 코루틴 전체 | `withTimeout(5.seconds)` | 컨트롤러·서비스 진입점 |
| 외부 HTTP 응답 | 2초 | `responseTimeout`·`awaitBody` 주변 `withTimeout` |
| 커넥션 대기 | 1초 | `spring.datasource.hikari.connection-timeout` |
| 쿼리 | 2초 | `statement_timeout`·`@Transactional(timeout = ...)` |
| 커넥션 풀 크기 | 10~16 | `maximum-pool-size`, 실측으로 조정 |

가장 바깥 예산이 가장 안쪽보다 항상 커야 합니다. 코루틴 `withTimeout`은 **클라이언트·커넥션 대기에 걸린 타임아웃보다 커야** 의미가 있습니다. 반대로 커넥션 대기(1초)가 전체 예산(5초)을 넘으면 실패 대신 줄을 세우게 됩니다. 계층별 계산과 HikariCP 사이징 공식은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)에 있습니다.

### 5.8 설정 예

```yaml
spring:
  reactor:
    context-propagation: auto
  datasource:
    hikari:
      maximum-pool-size: 12
      connection-timeout: 1000
      leak-detection-threshold: 20000
  threads:
    virtual:
      enabled: false   # WebFlux + Coroutines를 택했다면 켜지 않는다
```

MVC + 가상 스레드를 택했다면 반대로 `spring.threads.virtual.enabled: true`로 두고, 컨트롤러 대신 `@ConcurrencyLimit`·`Semaphore`로 동시성을 제한합니다. 두 설정을 섞어 켜면 가상 스레드 풀 위에 코루틴까지 얹는 혼합 런타임이 되므로, 어느 쪽을 기준으로 삼았는지 팀 안에서 하나로 정합니다.

## 6. 테스트·관측성·실무 체크리스트

### 6.1 `runTest`와 가상 시간

`runTest`는 `delay`를 실제로 기다리지 않습니다. 테스트 스케줄러의 가상 시계를 밀어 시간을 통과시킵니다.

```kotlin
class RetryPolicyTest {

    @Test
    fun `재시도는 가상 시간으로 실행된다`() = runTest {
        var attempts = 0
        val result = retrying(maxAttempts = 3, delayMillis = 1_000) {
            attempts++
            if (attempts < 3) throw IOException("boom")
            "ok"
        }
        assertEquals("ok", result)
        assertEquals(2_000, currentTime)   // delay 두 번, 실제 대기 시간은 0
    }
}
```

- 테스트 본문은 `TestScope`에서 돌고, 기본 디스패처는 `StandardTestDispatcher`입니다. `advanceTimeBy(ms)`로 시계를 밀고, `runCurrent()`로 같은 시각의 작업을 다 돌리고, `advanceUntilIdle()`로 모든 예약을 처리합니다.
- `delay`가 가상 시간과 얼려지려면 **테스트 스케줄러의 디스패처** 안에서 돌아야 합니다. `withContext(Dispatchers.IO)`로 들어간 코드의 실제 대기는 가상 시간으로 줄지 않습니다.
- `kotlinx-coroutines-test`는 **1.11.0**에서 일부 API의 deprecation 단계가 올라갔습니다(#4604). 마이그레이션이 남았다면 이 시점에 함께 정리합니다.
- JUnit·Spring Boot 테스트 전략 전반은 [Spring Boot 테스트 실무 전략](/posts/spring-boot-testing-strategy/)에 정리했습니다.

### 6.2 `backgroundScope`와 StateFlow 수집

테스트 안에서 `StateFlow`나 `SharedFlow`를 계속 수집하는 코루틴은 끝나지 않습니다. `runTest`가 이 코루틴을 기다리면 테스트가 끝나지 않습니다. 이때 `backgroundScope`에 올립니다.

```kotlin
@Test
fun `상태 변경을 순서대로 모은다`() = runTest {
    val state = MutableStateFlow(0)
    val seen = mutableListOf<Int>()

    backgroundScope.launch(UnconfinedTestDispatcher(testScheduler)) {
        state.toList(seen)
    }

    state.value = 1
    state.value = 2
    assertEquals(listOf(0, 1, 2), seen)
    cancel()   // 선택: 확실히 끊고 싶을 때
}
```

- `backgroundScope`의 코루틴은 테스트가 끝날 때 취소됩니다. 테스트 본문이 끝나기를 기다리지 않으므로 무한 수집에 맞습니다.
- **1.12.0-rc01**은 `backgroundScope`를 취소한 뒤 **남은 코루틴이 끝나는 것까지 기다리지 않던 문제**를 고쳤습니다(#4685). 이전에는 늦게 끝난 코루틴의 예외가 다음 테스트의 `UncaughtExceptionsBeforeTest`로 터질 수 있었습니다. 1.11.0에서는 테스트 끝에 `backgroundScope.coroutineContext[Job]!!.cancelAndJoin()`을 직접 부르면 같은 효과를 냅니다.
- `UnconfinedTestDispatcher(testScheduler)`를 쓰면 `StateFlow` 수집이 즉시 시작돼, 첫 값(초기값)이 빠지는 경합을 피할 수 있습니다.

### 6.3 DebugProbes — 살아 있는 코루틴 덤프

테스트가 멈추거나 운영에서 코루틴이 어디서 막혀 있는지 모를 때 `kotlinx-coroutines-debug`의 `DebugProbes`를 씁니다.

```kotlin
@Test
fun `멈춘 코루틴 찾기`() {
    DebugProbes.install()
    try {
        DebugProbes.dumpCoroutines()        // 살아 있는 코루틴의 스택을 표준 출력으로
    } finally {
        DebugProbes.uninstall()
    }
}
```

- `DebugProbes.enableCreationStackTraces`가 기본 true라 각 코루틴이 **어디서 만들어졌는지**까지 덤프에 나옵니다. JVM 옵션 `-Dkotlinx.coroutines.debug=on`으로도 설치할 수 있습니다.
- `DebugProbes`는 오버헤드가 있습니다. 운영 상시가 아니라 장애 추적·테스트에서만 켭니다.
- **1.12.0-rc01**은 DebugProbes를 켜는 것(#4715)과 붙이는 것(#4619)의 성능을 함께 올렸습니다. 1.10.0에서는 byte-buddy 셰이딩을 없애고 `AgentPremain`이 `kotlinx.coroutines.debug.internal.AgentPremain`으로 옮겨졌습니다(#4247).
- 2.5절의 스택 트레이스 복구와 다릅니다. 복구는 **예외가 코루틴 경계를 넘을 때** 스택을 보강하고, DebugProbes는 **멈춰 있는 코루틴 전체**의 스택을 봅니다.

### 6.4 관측성 — OpenTelemetry와 코루틴

- 5.4절의 `spring.reactor.context-propagation=auto`와 `context-propagation` 의존성이 있으면, `suspend` 컨트롤러에서 시작한 스팬이 `withContext`·`async`를 넘어 이어집니다.
- 코루틴을 직접 만드는 백그라운드 작업은 수동으로 `PropagationContextElement`나 `Observation.observe`를 붙여 주거나, 스코프 주입 시 컨텍스트 요소를 함께 넣습니다.
- `CoroutineName`·`MDCContext`로 코루틴 단위 맥락을 붙이고, `traceId`·`spanId`·`orderId`를 로그 필드로 남깁니다. 이 설정은 [구조화 로깅과 메트릭 실무 설계](/posts/structured-logging-and-metrics-design/)와 [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)에 정리되어 있습니다.
- 종료 시점에는 실행 중인 코루틴을 기다려야 합니다. 스코프를 취소하고 자식이 끝나기를 기다리는 순서는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)를 참고합니다.

### 6.5 증상별 대응

| 증상 | 흔한 원인 | 대응 |
|---|---|---|
| 요청 취소·타임아웃 뒤에도 결제·쿼리가 계속 | `runCatching`·`catch (Exception)`이 `CancellationException`을 삼킴 | 취소 예외를 다시 던지기(2.2절) |
| 한 작업 실패로 무관한 작업까지 취소 | `coroutineScope`로 묶었거나 같은 Job 공유 | `supervisorScope`·`SupervisorJob`으로 격리 |
| 예외가 어디서 났는지 모름 | `async`의 `await` 누락, 스택 복구 미구현 | `await`·`supervisorScope`, `StackTraceRecoverable` |
| 로그에 traceId가 없다 | 컨텍스트 전파 미설정, MDCContext 누락 | `spring.reactor.context-propagation=auto` + 의존성 추가 |
| 응답이 전반적으로 느려짐 | `Default` 스레드에서 JDBC·블로킹 호출 | `withContext(Dispatchers.IO)`·전용 limitedParallelism |
| 특정 API 호출만 기아 상태 | `limitedParallelism` 뷰 안에서 같은 뷰로 재진입 | 뷰 분리, 중첩 호출 제거, 1.12 GA 업그레이드 |
| 타임아웃 후에도 작업이 계속 | `withTimeout`은 협조적, 블로킹은 안 멈춤 | `runInterruptible`·클라이언트 타임아웃·`statement_timeout` |
| 테스트가 끝나지 않는다 | `delay` 실제 대기, 무한 수집을 `runTest`가 기다림 | `runTest`·가상 시간, `backgroundScope` |
| 로그의 MDC 값이 다른 요청 것 | 디스패처 전환 시 MDC 미전파 | `MDCContext()`·자동 컨텍스트 전파 |

### 6.6 체크리스트 12항목

1. 코루틴을 만드는 모든 곳에 부모 스코프가 있는가 — `GlobalScope`·`launch(Job())`이 없는가
2. 요청 경로에 `runBlocking`이 없는가
3. 실패를 격리할 곳에 `supervisorScope`·`SupervisorJob`을 썼고, 나머지는 `coroutineScope`인가
4. `CancellationException`을 삼키는 `runCatching`·`catch (Exception)`이 없는가
5. `finally` 정리 작업을 `withContext(NonCancellable)` 또는 `nonCancellable`로 감쌌는가
6. `async`마다 `await`가 있거나 `supervisorScope`로 격리했는가
7. 루트 스코프에 `CoroutineExceptionHandler`와 로깅이 붙어 있는가
8. 블로킹 호출이 `Dispatchers.IO`나 전용 limitedParallelism 뷰로 격리되어 있는가
9. 외부 한도에 맞춘 `limitedParallelism(n, 이름)`을 쓰고 있는가
10. 계층별 `withTimeout` 예산이 바깥에서 안쪽으로 줄어드는가
11. hot 스트림을 `stateIn`·`shareIn`으로 공유하고 `SharingStarted`를 골랐는가
12. `runTest`·`backgroundScope`로 테스트하고, traceId·`CoroutineName`이 로그에 남는가

### 6.7 함께 읽기

- [Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/) — `spring.threads.virtual.enabled`가 바꾸는 것과 병목의 이동
- [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/) — 계층별 타임아웃 예산과 HikariCP 사이징
- [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/) — 재시도 폭풍과 실패 전파
- [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/) — 비동기 경계를 넘는 traceId 전파
- [구조화 로깅과 메트릭 실무 설계](/posts/structured-logging-and-metrics-design/) — MDC·JSON 로그·고카디널리티
- [SSE vs WebSocket 실무 설계](/posts/sse-vs-websocket-realtime-design/) — `Flow` 스트리밍을 HTTP로 내보내기
- [Spring Boot 테스트 실무 전략](/posts/spring-boot-testing-strategy/) — 컨텍스트 캐시·Testcontainers·비동기 검증
- [Spring `@Transactional` 함정](/posts/spring-transactional-pitfalls/) — 트랜잭션 경계와 `REQUIRES_NEW`
- [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/) — 종료 시 실행 중인 작업을 기다리는 순서

