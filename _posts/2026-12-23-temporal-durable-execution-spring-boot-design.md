---
layout: post
title: "Temporal과 Durable Execution 실무 설계 — 결정론, Saga 보상, Worker Versioning, Spring Boot 4까지"
summary: "Temporal v1.33·Java SDK 1.42 기준으로 결정론과 Replay, Activity 재시도·Saga 보상, Worker Versioning과 패칭, Continue-As-New, Spring Boot 4 연동과 리플레이 테스트까지 정리합니다."
image: /img/og/temporal-durable-execution-spring-boot-design.png
image_alt: "Temporal과 Durable Execution 실무 설계 — 결정론, Saga 보상, Worker Versioning, Spring Boot 4까지"
category: 개발
lang: ko
ref: temporal-durable-execution-spring-boot-design
---

<dl class="facts">
  <div><dt>Server</dt><dd class="long">v1.33.0</dd></div>
  <div><dt>Java SDK</dt><dd class="long">v1.42.0</dd></div>
  <div><dt>버저닝</dt><dd class="long">PINNED</dd></div>
  <div><dt>스타터</dt><dd class="long">Boot 4</dd></div>
</dl>

Temporal은 Workflow 코드를 그냥 Java 메서드처럼 쓰게 두면서, 그 실행 과정을 **Event History**라는 append-only 로그에 남겨 장애 뒤에도 이어서 실행하게 하는 Durable Execution 플랫폼입니다. 핵심은 간단합니다. 외부 API, DB, LLM 같은 비결정적 작업은 **Activity**로 밀어내고, **Workflow**에는 무엇을 어떤 순서로 할지만 적습니다. 워커가 죽으면 다른 워커가 Event History를 처음부터 다시 실행(Replay)해 상태를 복원하고, 기록된 지점 다음부터 실제 작업을 계속합니다. 그래서 Workflow 코드가 같은 입력에 같은 Command를 내야 한다는 **결정론**이 이 구조의 중심에 있습니다.

2026년 12월 기준 최신 안정판은 Temporal Server `v1.33.0`(2026-12-17), Temporal Java SDK `v1.42.0`(2026-12-08)입니다. Worker Versioning은 2026년 3월 30일 GA가 되었고, Upgrade on Continue-As-New는 같은 날 Public Preview로 들어왔습니다. Java SDK 1.42는 Spring AI 통합 모듈을 BOM에서 빼내는 Breaking Change가 있고, `temporal-spring-boot-starter`는 Spring Boot 2.x·3.x·4.x를 모두 지원합니다.

이 글은 운영에 올리기 전에 정해야 할 설계를 여섯 갈래로 다룹니다.

1. Durable Execution 원리와 Temporal Server 1.33 / Java SDK 1.42 변화
2. 결정론 규칙과 Replay 메커니즘, `Workflow.getVersion()` 패칭
3. Activity 타임아웃·재시도와 Saga 보상 패턴
4. Worker Versioning(GA)과 배포 전략, 버저닝 가이드
5. 장기 실행 Workflow — Event History 한도, Continue-As-New, Signal/Update/Query, Upgrade on Continue-As-New
6. Spring Boot 4 연동, `WorkflowReplayer` 테스트, 운영 체크리스트

## 1. Durable Execution 원리와 2026년 12월 릴리스 지형

### 1.1 Event History를 다시 실행해서 상태를 복원한다

Temporal에서 Workflow 실행의 실제 상태는 어디에도 따로 저장되지 않습니다. Workflow 코드의 지역 변수가 상태이고, 그 상태를 만든 명령과 결과가 Event History에 순서대로 쌓입니다. 워커가 Workflow Task를 받으면 SDK는 Event History 전체를 처음부터 재생하며 코드를 다시 실행하고, 기록된 Activity 결과·타이머 만료·시그널을 그대로 주입해 지역 변수를 복원합니다. 기록을 다 따라온 뒤에야 새 이벤트에 해당하는 코드를 실제로 실행하고, 그때 나온 Command를 서버에 돌려줍니다.

Java SDK의 Workflow 코드는 Workflow 실행마다 전역 락 하나로 보호된 단일 스레드에서 돌아갑니다. 그래서 `synchronized`나 `ConcurrentHashMap` 같은 동기화 없이도 순서가 보장됩니다. 대신 `Thread.sleep()`이나 `CompletableFuture` 대신 `Workflow.sleep()`과 `Async.function()`을 쓰고, 현재 시각·난수도 `Workflow`가 제공하는 API를 써야 합니다.

```mermaid
flowchart TD
  C["클라이언트<br/>Workflow 시작"] --> S["Temporal Server<br/>Event History에 명령 기록"]
  S --> T["Task Queue"]
  T --> W["Worker<br/>Event History로 Replay"]
  W -->|"새 Command"| S
  W -->|"Activity Task"| A["Activity Worker<br/>HTTP · DB · LLM 호출"]
  A -->|"결과 · 실패 · 재시도"| S
  W -->|"완료"| R["최종 결과"]
```

### 1.2 Temporal Server v1.33.0 — Visibility 스키마와 레거시 정리

v1.33.0은 2026년 12월 17일에 나왔습니다. 업그레이드 전에 **Visibility 스키마를 먼저 올려야** 합니다. MySQL·PostgreSQL Visibility 스키마는 `v1.15`, Elasticsearch 매핑은 `v15`이고, 이 업데이트가 내장 검색 속성 `TemporalPriorityKey`와 `TemporalFairnessKey`를 추가합니다.

| 구성요소 | 버전 | 날짜 | 이 글에서 중요한 점 |
|---|---|---|---|
| Temporal Server | `v1.33.0` | 2026-12-17 | Visibility 스키마 v1.15·ES 매핑 v15 선행 업그레이드 |
| Temporal Server 패치 | `v1.32.4` | 2026-12-18 | 1.32 라인 내부 Frontend HTTP TLS·Go/x-net 보안 수정 |
| Temporal Java SDK | `v1.42.0` | 2026-12-08 | Spring AI BOM 제거, Spring Boot `ActivityClient`·`NexusClient` 자동 구성 |
| Worker Versioning | GA | 2026-03-30 | Upgrade on Continue-As-New는 Public Preview |
| `temporal-spring-boot-starter` | `1.42.0` | 2026-12-08 | Spring Boot 2.x·3.x·4.x 지원 |

v1.33에서 운영에 영향을 주는 변화는 이렇습니다.

- **Visibility 쿼리**: Datetime 자리에 상대 시각을 쓸 수 있습니다. `NOW() - '1h30m'`처럼 쓰고, 단위는 대소문자를 가리며 `ns`·`us`(또는 `µs`)·`ms`·`s`·`m`·`h`·`d`를 조합할 수 있습니다. 레거시 Visibility 쿼리 변환기는 제거됐으니 `system.visibilityEnableUnifiedQueryConverter` 오버라이드는 지워야 합니다. `system.visibilityAllowList` 기본값도 `false`가 되어, Elasticsearch에서 목록을 저장할 검색 속성은 `KeywordList`를 써야 합니다.
- **레거시 Worker Versioning 정리**: 예전 Build ID 호환성·버저닝 규칙 API는 v1.33까지 opt-in으로 남아 있지만 v1.34에서 제거될 예정입니다. `deprecated_worker_versioning_poll` 지표로 아직 도는 레거시 폴러를 찾고, 준비가 되면 `frontend.blockOldVersioningPollers`로 거절할 수 있습니다.
- **Poller 오토스케일링 기본값**: `matching.useSignalsV2ForPollerScaling`이 `false` → `true`, `pollerScalingTaskAddToDispatchRatio`가 `1.2` → `1.05`, `pollerScalingWaitTime`이 `1s` → `5s`, `enablePollerScalingDecisionMetrics`가 `false` → `true`로 바뀌었습니다. 자동 등록은 여전히 `frontend.pollerAutoscalingAutoEnroll`로 opt-in입니다.
- **클래식 매처 제거**: `matching.useNewMatcher`·`matching.autoEnableV2`·`matching.syncMatchWaitDuration`·`matching.minTaskThrottlingBurstSize` 오버라이드는 제거해야 하고, 공정성은 `matching.enableFairness`로 설정합니다.
- **Nexus**: Standalone Nexus Operation이 Public Preview로 열렸고(`nexusoperation.enableStandalone` 기본 켜짐), Workflow가 스케줄한 Nexus Operation을 CHASM 백엔드로 돌리면 동시 실행 한도가 30개에서 2,000개로 올라갑니다(`nexusoperation.enableChasmWorkflowOperations`와 Namespace별 rollout 비율로 opt-in).
- **기타**: 내부 Frontend HTTP 포트가 internode TLS 설정을 따릅니다(v1.32.4에도 같은 수정이 백포트). PostgreSQL Unix 소켓에서 `connectAddr: '@'`를 쓴다면 `connectAttributes.host`에 소켓 디렉터리를 적어야 합니다. 다음 1.34부터 `temporalio/admin-tools` 이미지의 CLI는 dev 서버 없이 빌드되어 `temporal server start-dev`가 동작하지 않습니다.

### 1.3 Java SDK v1.42.0 — 업그레이드 전에 확인할 Breaking Change

Java SDK `v1.42.0`은 2026년 12월 8일에 나왔습니다. 이번 릴리스는 Spring AI 모듈 분리와 인터셉터 시그니처 변경이 눈에 띕니다.

- **Spring AI 통합 분리**: `io.temporal:temporal-spring-ai`가 1.41.0·1.41.1의 relocation POM을 거쳐 1.42.0 SDK BOM에서 제거됐습니다. 독립 모듈인 `io.temporal:spring-ai`를 버전을 명시해 선언해야 합니다. 이 독립 버전은 Java 17+, Spring AI 2, Spring Boot 4.2+, Temporal Java SDK 1.40.0+를 요구합니다. Spring AI 1 / Spring Boot 3 애플리케이션은 마이그레이션 전까지 `io.temporal:temporal-spring-ai:1.40.x`를 고정해야 합니다. 이전 모듈로 만든 Spring AI Workflow History는 새 모듈과 replay 호환되지 않으므로, 기존 실행을 끝내거나 별도 Worker Deployment Version으로 분리해야 합니다.
- **`WorkflowOutboundCallsInterceptor` 시그니처 변경**: `getVersion(..., GetVersionOptions)`, `upsertTypedSearchAttributes(..., UpsertSearchAttributesOptions)`, `upsertMemo(Map, UpsertMemoOptions)` 메서드가 추가됐습니다. 직접 구현한 클래스는 새 메서드를 추가해야 하고, `WorkflowOutboundCallsInterceptorBase`를 상속하면 편합니다.
- **실험적 `@TemporalOperation` 핸들러**: 이제 `(TemporalNexusClient, input)`만 받습니다. `TemporalOperationStartContext`와 `TemporalOperationCancelContext`는 제거됐고, 요청 ID나 취소 토큰은 `Nexus.getOperationContext().getInfo()`에서 읽습니다.
- **Prometheus RPC 지표**: `worker_commands` 라벨이 붙어 시리즈 정체성이 바뀝니다. 정확한 라벨 셋을 고정한 쿼리와 알림은 손봐야 합니다.
- **추가된 것**: Spring Boot가 root·non-root Namespace용 `ActivityClient`를 자동 구성하고, root와 설정된 non-root Namespace별 `NexusClient` 싱글턴 빈(Namespace별 DataConverter와 `TemporalOptionsCustomizer<NexusClientOptions.Builder>` 포함)을 제공합니다. root 클라이언트에는 `NexusClientInterceptor` 빈이 자동 등록됩니다. 실험적 Event Groups(`Workflow.newEventGroup`, `EventGroup.run`, `addEventGroups`)도 들어왔습니다.
- **의존성**: gRPC Java가 1.76.0 → 1.86.0으로 올라갔습니다. 번들 BoringSSL은 TLS 1.3에서 하이브리드 포스트양자 키 교환 `X25519MLKEM768`을 선호하지만, 포스트양자 인증서 인증을 추가한 것은 아닙니다. Cloud API 바인딩은 v0.27.0입니다.
- **수정**: 내부 worker-command 워커의 지표는 기본으로 제외되고(`TEMPORAL_ENABLE_WORKER_COMMAND_METRICS=true`로 포함), 클라이언트 요청 지표에 `update_name` 태그가 항상 붙어 Prometheus 태그 충돌이 해결됐으며, Spring Boot의 `TemporalOptionsCustomizer` 빈이 주입 리스트와 같은 순서(`Ordered`·`@Order`)로 적용됩니다.

{: .note}
Spring Boot 4 지원은 1.42에서 새로 생긴 것이 아니라 2026년 3월 26일 PR #2787로 들어왔습니다. Spring 4에서 바뀐 metrics·tracing 자동 구성 클래스 이름을 고친 정도라 코드 변경은 없었습니다. 1.42 기준으로 Boot 2.x·3.x·4.x를 모두 지원합니다.

## 2. 결정론과 Replay — 규칙, 위반 증상, 패칭

### 2.1 Replay가 상태를 되살리는 방식

Workflow Task가 워커에 도착하면 SDK는 Event History 전체를 처음부터 재생합니다. 이때 코드가 내는 Command가 기록된 이벤트와 순서까지 같아야 합니다. 다르면 `NonDeterministicError`가 나고 Workflow Task는 실패한 뒤 재시도됩니다. Workflow 코드가 바뀌지 않았는데도 비결정론 에러가 나는 대표적인 원인은 Workflow 안에서 `System.currentTimeMillis()`나 `new Random()`, `HashMap` 순회 순서에 의존한 경우입니다. 같은 입력이라도 실행할 때마다 Command 순서가 달라질 수 있기 때문입니다.

```mermaid
flowchart TD
  A["Workflow Task 도착<br/>Event History 전체"] --> B["처음부터 코드 재실행<br/>기록된 결과로 상태 복원"]
  B --> C{"생성한 Command와<br/>기록된 Event가<br/>순서대로 일치하는가"}
  C -->|"일치"| D["새 Event까지 재생 후<br/>새 코드 실행"]
  C -->|"불일치"| E["NonDeterministicError<br/>Workflow Task 실패 · 재시도"]
```

결정론 규칙은 "같은 입력에 같은 Workflow API 호출을 같은 순서로"입니다. 일반 Java API 중 비결정적인 것은 아래처럼 바꿔 씁니다.

| 용도 | 쓰면 안 되는 것 | Workflow API |
|---|---|---|
| 현재 시각 | `System.currentTimeMillis()`, `Instant.now()` | `Workflow.currentTimeMillis()`, `Workflow.now()` |
| 난수 | `new Random()`, `Math.random()` | `Workflow.newRandom()` |
| UUID | `UUID.randomUUID()` | `Workflow.randomUUID()` |
| 대기 | `Thread.sleep()` | `Workflow.sleep(Duration)` |
| 비동기 | `CompletableFuture`, 직접 만든 스레드 | `Async.function()`, `Promise` |
| 외부 호출 | HTTP, DB, LLM 호출 | Activity |
| 로그 | `System.out` | `Workflow.getLogger(...)` |
| 컬렉션 순회 | `HashMap`·`HashSet`의 순서에 의존 | `LinkedHashMap`, `TreeMap`, 리스트 |

`Workflow.randomUUID()`는 replay할 때 같은 값을 재현하지만, Workflow Reset 지점 이후에 새로 호출된 것은 새 값을 받는다는 점이 1.42 Javadoc에 명시되어 있습니다. 로그를 바꾸거나 `Workflow.getInfo()`처럼 Command를 만들지 않는 API를 부르고 빼는 것은 안전합니다. 반대로 아래 API는 Command를 만들기 때문에 순서를 바꾸거나, 새로 넣거나, 빼면 버저닝 없이는 비결정론을 부릅니다.

- Timer 시작과 취소
- Activity 스케줄과 취소 (Local Activity 포함)
- Child Workflow 시작과 취소
- 외부 Workflow로 보내는 시그널과 취소
- Nexus Operation 스케줄과 취소
- Workflow 종료(완료, 실패, 취소, Continue-As-New)
- `Workflow.getVersion()` 같은 패칭 호출
- Search Attribute 업서트, Memo 업서트
- `SideEffect`와 `MutableSideEffect`

| 변경 | 안전 여부 | 비고 |
|---|---|---|
| Activity 인자, 타임아웃, RetryPolicy | 가능 | 이미 완료되거나 예약된 Activity에는 소급되지 않고 새 스케줄에만 적용 |
| Activity Type·ID | 불가 | 새 Activity로 인식되어 Command가 어긋남 |
| Timer 기간 | 가능 | 0으로 바꾸는 것은 SDK마다 안전하지 않을 수 있어 패칭 권장 |
| 외부 Workflow로 보내는 Signal 인자 | 가능 | |
| Command를 만들지 않는 API 추가·삭제 | 가능 | 예: `Workflow.getInfo()` |
| Command 순서 변경·추가·삭제 | 불가 | 패칭 또는 Worker Versioning 필요 |

### 2.2 패칭 — `Workflow.getVersion()` 3단계

배포로 코드를 바꿔야 하는데 아직 끝나지 않은 실행이 있다면, 새 경로와 기존 경로를 `Workflow.getVersion()`으로 갈라 둡니다.

```java
// 1단계: 새 경로와 기존 경로를 함께 둡니다.
int version = Workflow.getVersion("fraud-check-added", Workflow.DEFAULT_VERSION, 1);
if (version >= 1) {
    activities.checkFraud(order);
}
activities.processPayment(order);
```

처음 실행되는 Workflow는 마커가 없으므로 `maxSupported`인 `1`이 선택되고, Event History에 마커가 기록됩니다. 이후 replay에서 마커가 있으면 기록된 값이 반환되고, 마커가 없는 기존 History는 `Workflow.DEFAULT_VERSION`(`-1`)을 받아 예전 경로를 탑니다.

오래된 실행이 모두 끝나고 리텐션이 지나면 예전 분기를 지우고 `minSupported`를 올립니다. 마커를 만나면 실패하도록 최소 버전을 남겨 두는 단계입니다.

```java
// 2단계: 기존 경로를 제거하고 minSupported를 1로 올립니다.
Workflow.getVersion("fraud-check-added", 1, 1);
activities.checkFraud(order);
activities.processPayment(order);
```

마커가 기록된 실행까지 모두 사라지면 `getVersion` 호출 자체를 지웁니다(3단계). 이 순서를 지키면 배포 중인 워크플로가 어느 워커에서 실행되든 History와 코드가 맞습니다. 패칭은 어디까지나 Worker Versioning을 쓸 수 없을 때의 차선책으로 두는 편이 좋습니다.

패치가 남아 있는 실행을 찾으려면 `TemporalChangeVersion` 검색 속성을 씁니다. Java SDK 1.30.0부터 `WorkflowImplementationOptions.setEnableUpsertVersionSearchAttributes(true)`로 `getVersion` 호출마다 `"<Change ID>-<Version>"` 항목이 자동 업서트됩니다. 한 번 켜면 이 옵션을 모르는 SDK 버전으로 되돌릴 수 없고, 자동 업서트를 쓰지 않으면 `Workflow.upsertTypedSearchAttributes(...)`로 직접 기록해야 합니다.

```bash
temporal workflow list --query \
  'TemporalChangeVersion = "fraud-check-added-1" AND ExecutionStatus = "Running"'
```

{: .note}
Java SDK에는 아직 실험적이지만 `WorkerOptions.Builder.setPreferredVersionProvider`도 있습니다. 라이브 실행에서 새 `getVersion` 분기를 아직 켜지 않을지 고를 수 있고, replay는 History를 따릅니다. `null`을 반환하면 `maxSupported`가 선택되며, 범위를 벗어난 값을 반환하면 Workflow Task가 실패하므로 `VersionPreference.of(version).clampToSupportedRange()`를 쓰고, Workflow 스레드에서 도는 코드라 가볍게 유지해야 합니다.

## 3. Activity 타임아웃·재시도와 Saga 보상

### 3.1 Activity 타임아웃 네 가지

Activity에 걸 수 있는 타임아웃은 네 가지이고, 재는 구간과 재시도 동작이 다릅니다.

| 옵션 | 재는 구간 | 재시도 시 | 용도 |
|---|---|---|---|
| `ScheduleToCloseTimeout` | 스케줄부터 최종 완료까지, 모든 시도와 백오프 포함 | 전체 예산 소진 시 `ActivityTaskTimedOut` | 업무 데드라인 |
| `StartToCloseTimeout` | 워커가 한 시도를 시작한 순간부터 완료까지 | 시도마다 적용 | Activity 1회 최대 실행 시간 |
| `ScheduleToStartTimeout` | 스케줄부터 워커가 집어갈 때까지 | 설계상 비재시도 | 큐 적체 감지, 빠른 실패 |
| `HeartbeatTimeout` | 마지막 heartbeat부터 다음 heartbeat 또는 완료까지 | 재시도 | 장시간 작업의 생존 확인, 취소 전달 |

`StartToCloseTimeout`과 `ScheduleToCloseTimeout` 중 하나는 반드시 있어야 합니다. 두 타임아웃이 모두 없으면 Activity를 예약할 수 없습니다. `ScheduleToStartTimeout`은 워커가 아직 없거나 바쁠 때 큐에서 기다린 시간을 재는 것이라 실패해도 재시도하지 않습니다. Heartbeat는 `Activity.getExecutionContext().heartbeat(details)`로 보내고, 재시도된 시도는 `getHeartbeatDetails(...)`로 직전 진행 상황을 이어받을 수 있습니다. 취소 신호도 Heartbeat를 타고 Activity에 전달되므로, Heartbeat를 보내지 않는 Activity는 취소에 빨리 반응하지 못합니다.

```java
private final PaymentActivities payments = Workflow.newActivityStub(
    PaymentActivities.class,
    ActivityOptions.newBuilder()
        .setStartToCloseTimeout(Duration.ofSeconds(30))
        .setScheduleToCloseTimeout(Duration.ofMinutes(10))
        .setScheduleToStartTimeout(Duration.ofSeconds(30))
        .setHeartbeatTimeout(Duration.ofSeconds(15))
        .setRetryOptions(RetryOptions.newBuilder()
            .setInitialInterval(Duration.ofSeconds(1))
            .setBackoffCoefficient(2.0)
            .setMaximumInterval(Duration.ofSeconds(30))
            .setMaximumAttempts(5)
            .setDoNotRetry("INVALID_CARD")
            .build())
        .build());
```

### 3.2 재시도 기본값과 데드라인 예산

Activity는 RetryPolicy를 따로 주지 않아도 기본 정책으로 재시도됩니다. 기본값은 지수 백오프(계수 2.0), 초기 간격 1초, 최대 간격 100초, 최대 시도 0(무제한), 비재시도 오류 유형 없음입니다. Workflow 실행 자체는 기본적으로 재시도하지 않습니다. Workflow Task는 Workflow Execution Timeout(기본 무제한)까지 최대 10분 간격의 지수 백오프로 재시도됩니다. 같은 값으로 다시 돌려도 되는 Activity는 재시도가 안전하지만, 외부 결제나 메일 발송처럼 한 번 성공했을 수도 있는 작업은 반드시 멱등하게 만든 뒤 재시도를 붙여야 합니다([API 멱등성 키 실무 설계](/posts/idempotency-key-design/) 참고).

- **비재시도 오류**: `RetryOptions.Builder.setDoNotRetry("ERROR_TYPE")`으로 유형을 지정하거나, Activity 안에서 `ApplicationFailure.newNonRetryableFailure(message, type)`를 던집니다. 카드 거절처럼 다시 시도해도 안 되는 오류는 재시도 예산을 태우지 않게 합니다.
- **다음 재시도 지연 직접 지정**: `ApplicationFailure.newFailureWithCauseAndDelay(message, type, cause, delay)`는 RetryPolicy가 계산한 간격을 덮어씁니다. `Activity.getExecutionContext().getInfo().getAttempt()`로 시도 횟수를 읽어 시도마다 다른 지연을 줄 수 있습니다.
- **예산 계산**: 최악의 지연은 `최대 시도 × StartToCloseTimeout + 백오프 합계`입니다. 5회 × 30초 + (1+2+4+8)초 = 165초이므로 `ScheduleToCloseTimeout`을 10분으로 두면 여유가 있습니다. 반대로 이 합이 `ScheduleToCloseTimeout`이나 상위 데드라인을 넘으면, 재시도 도중 Activity가 최종 타임아웃 나고 Workflow는 실패합니다.
- **큐 적체**: `ScheduleToStartTimeout`은 워커가 부족하거나 폴러가 막혔을 때 일찍 드러납니다. HTTP·DB 타임아웃 예산과 함께 보려면 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)를, 재시도 폭풍을 막는 서킷 브레이커·백오프 설계는 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)를 참고하세요.

### 3.3 Saga 보상 — `io.temporal.workflow.Saga`

여러 단계가 걸친 업무에서 중간에 실패하면 앞서 한 일을 되돌려야 합니다. Temporal의 `Saga`는 이 보상 동작을 등록해 두고, 실패 시 역순으로 실행하는 Workflow 코드 헬퍼입니다. 서버에 `SAGA`라는 기능이 있는 것이 아니라, 보상 호출도 Activity로 Event History에 기록되고 각자의 RetryPolicy로 재시도됩니다. 그래서 보상 Activity도 멱등해야 하고, 보상 대상을 실제로 실행했는지 불확실한 경우(타임아웃 뒤 성공했을 수도 있는 경우)를 견딜 수 있어야 합니다.

```java
public class OrderSagaWorkflowImpl implements OrderSagaWorkflow {
    private final OrderActivities activities = Workflow.newActivityStub(
        OrderActivities.class,
        ActivityOptions.newBuilder()
            .setStartToCloseTimeout(Duration.ofSeconds(30))
            .setRetryOptions(RetryOptions.newBuilder()
                .setInitialInterval(Duration.ofSeconds(1))
                .setMaximumAttempts(3)
                .setDoNotRetry("COMPENSATION_NOT_NEEDED")
                .build())
            .build());

    @Override
    public String placeOrder(Order order) {
        Saga saga = new Saga(new Saga.Options.Builder()
            .setParallelCompensation(true)
            .setContinueWithError(true)
            .build());
        try {
            String reservationId = Workflow.randomUUID().toString();
            saga.addCompensation(activities::releaseStock, reservationId, order);
            activities.reserveStock(reservationId, order);

            String paymentId = Workflow.randomUUID().toString();
            saga.addCompensation(activities::voidPayment, paymentId, order);
            activities.authorizePayment(paymentId, order);

            activities.ship(order);
            return "placed";
        } catch (ActivityFailure e) {
            Workflow.newDetachedCancellationScope(() -> saga.compensate()).run();
            throw e;
        }
    }
}
```

보상 등록은 실제 호출 **직전에** 합니다. 호출이 타임아웃으로 실패했을 때 서버 쪽에서는 이미 성공했을 수도 있는데, 호출 뒤에 등록하면 그 경우를 보상하지 못합니다. 반대로 보상을 미리 등록해 두면 아직 실행하지 않은 단계까지 보상이 불릴 수 있으므로, 보상 Activity는 "지울 대상이 없으면 성공으로 끝난다"처럼 관대하게 짭니다. `catch`에서 `Workflow.newDetachedCancellationScope(...)`로 감싸는 이유는 Workflow 자체가 취소된 경우에도 보상이 끊기지 않게 하려는 것입니다.

| 옵션 | 기본값 | 동작 |
|---|---|---|
| `parallelCompensation` | `false` | 순차 보상은 등록의 역순으로 실행. `true`면 등록한 보상을 모두 동시에 실행하고, 실패는 `CompensationException`에 억제 예외로 모음 |
| `continueWithError` | `false` | 순차 보상에서 하나가 실패해도 다음 보상을 계속할지. `true`일 때 의미가 있고, 병렬 보상은 항상 모두 실행 |

보상이 모두 끝난 뒤에는 원래 예외(`ActivityFailure`)를 다시 던져 Workflow를 실패시켜야 호출자가 실패를 압니다. 이 실패를 받아 별도로 기록하거나 알림을 보내는 것은 Workflow 바깥의 몫입니다. Saga 패턴 자체의 설계와 다른 접근(Outbox·보상 대신 재시도)은 [Saga 패턴 실무 설계](/posts/saga-pattern-distributed-transaction-design/)와 [Transactional Outbox 패턴](/posts/transactional-outbox-pattern/)에서 더 다룹니다. 메시지 큐 기반 재시도·DLQ와의 차이는 [Kafka 컨슈머 재시도와 DLQ 실무 설계](/posts/kafka-consumer-retry-dlq-design/)와 비교해 보면 좋습니다.

## 4. Worker Versioning(GA)과 버저닝 가이드

### 4.1 왜 배포 버전을 나누는가

패칭은 코드 안에서 분기를 관리하는 방법입니다. 반면 Worker Versioning은 **배포 자체를 버전 단위로 나눠** 옛 Workflow는 옛 워커에서, 새 Workflow는 새 워커에서 실행하게 합니다. Temporal 문서는 "버전이 있는 워커 배포를 운영할 수 있다면 패칭보다 Worker Versioning을 기본으로 권한다"고 적고 있습니다. Worker Versioning은 2026년 3월 30일 GA가 됐고, 예전 실험적 Build ID 호환성·버저닝 규칙 API는 v1.33까지 opt-in으로 남아 있다가 v1.34에서 제거될 예정입니다.

### 4.2 Deployment·Version·Ramping과 PINNED / AUTO_UPGRADE

| 용어 | 의미 |
|---|---|
| Worker Deployment | 서비스·배포 단위. 이름(`deployment-name`)으로 버전들을 묶음 |
| Worker Deployment Version | Deployment 이름 + Build ID. 같은 빌드의 워커 묶음 |
| Current Version | 새 Workflow와 Auto-Upgrade Workflow가 기본으로 가는 버전 |
| Ramping Version | 새 Workflow의 `0~100%`를 보내는 버전. 나머지는 Current로 감 |
| Target Version | 각 Workflow가 다음에 이동할 버전(Current 또는 Ramping). Workflow ID로 어느 쪽인지 정해짐 |
| `PINNED` | 시작한 Worker Deployment Version에서 완료까지 고정. 패칭 불필요. rainbow 배포와 함께 씀 |
| `AUTO_UPGRADE` | 새 버전이 Current·Ramping이 되면 Workflow Task 경계에서 자동 이동. replay-safe를 패칭으로 직접 유지해야 함 |

버저닝을 켜는 방법은 워커에 버전을 붙이고, 각 Workflow Type에 동작을 선언하는 것입니다.

```java
WorkerOptions options = WorkerOptions.newBuilder()
    .setDeploymentOptions(WorkerDeploymentOptions.newBuilder()
        .setVersion(new WorkerDeploymentVersion("orders-worker", System.getenv("BUILD_ID")))
        .setUseVersioning(true)
        .build())
    .build();

Worker worker = factory.newWorker("orders-tq", options);
worker.registerWorkflowImplementationTypes(OrderEntityWorkflowImpl.class);
```

```java
public class OrderEntityWorkflowImpl implements OrderEntityWorkflow {
    @Override
    @WorkflowVersioningBehavior(VersioningBehavior.PINNED)
    public String run(OrderEntityInput input) { /* ... */ }
}
```

`@WorkflowVersioningBehavior`는 인터페이스가 아니라 **구현 메서드**에 붙입니다. 모든 Workflow에 한꺼번에 적용하려면 `WorkerOptions.Builder.setDefaultVersioningBehavior(...)`를 씁니다. Workflow에 동작을 선언했는데 워커가 버저닝을 켜지 않았으면, 서버는 Workflow Task를 실패시키지 않고 거절한 뒤 재시도합니다. 롤아웃은 CLI로 합니다.

```bash
temporal worker deployment describe --name "orders-worker"

# 새 빌드를 5%만 흘려보냅니다.
temporal worker deployment set-ramping-version \
  --deployment-name "orders-worker" --build-id "$BUILD_ID" --percentage 5

# 정상이면 Current로 승격합니다.
temporal worker deployment set-current-version \
  --deployment-name "orders-worker" --build-id "$BUILD_ID"

# PINNED Workflow 한 건을 수정 빌드로 옮깁니다.
temporal workflow update-options --workflow-id "$WF_ID" \
  --versioning-override-behavior pinned \
  --versioning-override-deployment-name "orders-worker" \
  --versioning-override-build-id "$FIXED_BUILD_ID"
```

`update-options`에는 `--query`도 붙일 수 있어, 예를 들어 `TemporalWorkerDeploymentVersion='orders-worker:1.42.0'`인 실행만 골라 옮길 수 있습니다. 버그가 있는 빌드에서 Reset과 이동을 한 번에 하려면 `temporal workflow reset with-workflow-update-options`가 있습니다. 반대로 PINNED로 오래 붙잡힌 Workflow를 AUTO_UPGRADE로 바꾸려면 `--versioning-override-behavior auto_upgrade`를 주는데, 이때 Workflow는 Target Version으로 이동하므로 코드가 패치돼 있어야 합니다.

```mermaid
flowchart TD
  A["새 빌드 배포<br/>Build ID = 1.43"] --> B["Ramping 5%<br/>새 Workflow만 5%"]
  B --> C{"오류율 · 지연 정상?"}
  C -->|"아니오"| D["Ramping 해제<br/>즉시 이전 빌드로"]
  C -->|"예"| E["Current 승격<br/>AUTO_UPGRADE는<br/>새 빌드로 이동"]
  E --> F["이전 빌드 Worker 유지<br/>PINNED Workflow 완료까지"]
  F --> G["Drain 완료 후<br/>이전 빌드 종료"]
```

### 4.3 어떤 버저닝 동작을 고를까

문서의 결정 가이드는 Workflow 수명과 Continue-As-New 사용 여부로 갈립니다.

| Workflow 수명 | Continue-As-New | 권장 동작 | 패칭 필요 |
|---|---|---|---|
| 짧음(다음 배포 전 완료) | 무관 | `PINNED` | 없음 |
| 중간(여러 배포에 걸침) | 아니오 | `AUTO_UPGRADE` | 필요 |
| 김(주~년) | 예 | `PINNED` + Upgrade on Continue-As-New | 없음 |
| 김(주~년) | 아니오 | `AUTO_UPGRADE` + 패칭 | 필요 |

운영에서 부딪히는 제약을 먼저 알아 두는 것이 좋습니다.

- **롤링 배포와 비호환**: Worker Versioning은 한동안 두 개 이상의 버전이 동시에 폴링해야 합니다. 파드를 차례로 교체하는 롤링 배포는 그 조건을 못 맞춥니다. 블루-그린은 두 버전, PINNED를 쓰는 레인보우 배포는 두 개 이상의 버전을 동시에 띄웁니다. 이전 버전 워커는 PINNED Workflow가 모두 끝나 drain될 때까지 내려야 합니다. 워커 종료 때 자원을 정리하는 방법은 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)와 함께 보세요.
- **큐 블로킹**: Ramping 중에 Current나 Ramping 버전 한쪽이 다운되거나 용량이 부족하면, 다른 버전으로 가야 할 새 Workflow·AUTO_UPGRADE Workflow가 Task Queue에서 막힐 수 있습니다. 두 버전 모두 여유 있게 띄워 둡니다.
- **Pinned의 덫**: PINNED Workflow가 수개월씩 살아 있으면 이전 빌드의 drain이 끝나지 않습니다. 길게 사는 Workflow는 Continue-As-New 경계에서 업그레이드하는 패턴(5.4절)을 같이 설계합니다.
- **자식 Workflow**: AUTO_UPGRADE 부모가 만든 Child Workflow는 따로 지정하지 않으면 AUTO_UPGRADE입니다.
- **기본 동작**: 처음 도입하면 모든 Workflow Type에 어노테이션을 붙일 때까지 `DefaultVersioningBehavior`를 AUTO_UPGRADE로 두는 경우가 많습니다. 다 붙인 뒤에는 기본값을 지우고 Workflow Type마다 명시합니다.
- **한도**: Worker Deployment·버전·Task Queue 수에는 서버 한도가 있으니 켜기 전에 문서를 확인합니다.

## 5. 장기 실행 Workflow — Continue-As-New, Signal/Update/Query, Upgrade on Continue-As-New

### 5.1 Event History 한도와 Replay 비용

Workflow 실행 시간 자체에는 한도가 없습니다. 대신 Event History는 계속 커집니다. Temporal은 10,240개 이벤트를 넘으면 경고를 로그로 남기고, 다음 경우에 Workflow 실행을 종료시킵니다.

- 이벤트가 51,200개를 넘을 때
- Update가 2,000개를 넘을 때
- Signal이 10,000개를 넘을 때

한도에 가까워지면 replay해야 하는 양이 늘어 워커가 Workflow Task를 처리하는 시간도 길어집니다. 스티키 캐시에서 밀려나거나 워커가 재시작되면 긴 History를 처음부터 다시 재생해야 하므로, 오래 사는 Workflow는 상태를 정리하며 새 History로 갈아타는 설계가 필요합니다.

### 5.2 Continue-As-New — 체크포인트와 새 Run

Continue-As-New는 현재 Run을 성공으로 닫고, 같은 Workflow ID·새 Run ID·빈 Event History를 가진 새 Run을 시작합니다. 현재 상태는 Workflow 입력으로 넘깁니다. 입력 객체에 `Optional<State>` 필드를 두고, 최초 호출자는 `Optional.empty()`, Continue-As-New가 넘기는 쪽은 `Optional.of(state)`를 넣는 식이 일반적입니다.

```java
public class OrderEntityWorkflowImpl implements OrderEntityWorkflow {
    private final Deque<String> inbox = new ArrayDeque<>();
    private OrderState state = OrderState.initial();
    private boolean testContinueAsNew;

    @Override
    public String run(OrderEntityInput input) {
        input.state().ifPresent(s -> state = s);
        testContinueAsNew = input.testContinueAsNew();
        while (true) {
            Workflow.await(() -> !inbox.isEmpty() || shouldContinueAsNew());
            while (!inbox.isEmpty()) {
                state = apply(state, inbox.removeFirst());
            }
            if (shouldContinueAsNew()) {
                Workflow.continueAsNew(new OrderEntityInput(Optional.of(state), testContinueAsNew));
            }
        }
    }

    private boolean shouldContinueAsNew() {
        if (Workflow.getInfo().isContinueAsNewSuggested()) {
            return true;
        }
        // 테스트에서만 쓰는 단축 훅입니다. 운영에서는 서버가 알려 주는 시점을 신뢰합니다.
        return testContinueAsNew && Workflow.getInfo().getHistoryLength() > 2_000;
    }

    @SignalMethod
    public void submit(String command) {
        inbox.addLast(command);
    }
}
```

`Workflow.getInfo().isContinueAsNewSuggested()`가 서버가 알려 주는 Continue-As-New 시점입니다. 실험적 API인 `getSuggestContinueAsNewReasons()`로 이유(이벤트 수, History 크기 등)를 볼 수 있습니다. Signal·Update 핸들러 **안에서** `continueAsNew`를 부르지 말고, 메인 Workflow 루프로 돌아와 핸들러를 처리할 때 씁니다. 처리되지 않은 Signal이 새 Run으로 넘어가지 않는데다, Update의 완결성(`WorkflowExecutionUpdateCompleted`)이 깨질 수 있기 때문입니다. Update가 Continue-As-New를 가로질러 정확히 한 번 처리되게 하려면 `Workflow.getCurrentUpdateInfo()`의 Update ID로 중복을 거릅니다. 테스트에서는 `testContinueAsNew` 같은 플래그로 History 길이 임계값을 낮춰 빠르게 검증합니다. 주기적으로 도는 장기 실행 Workflow의 설계는 [분산 스케줄러 실무 설계](/posts/distributed-scheduler-design/)와 함께 보면 좋습니다.

### 5.3 Signal · Query · Update

Workflow와 바깥이 대화하는 방법은 셋입니다.

| 방식 | 방향 | 반환값 | Event History | 특징 |
|---|---|---|---|---|
| Signal | 비동기 단방향 | 없음 | `WorkflowExecutionSignaled` | 보내는 쪽은 재전송·순서를 책임. 10,000개 한도 |
| Query | 동기 읽기 | 반환값 | 기록 없음 | 상태 변경 금지. 닫힌 Workflow에도 가능 |
| Update | 동기 요청·응답 | 반환값 또는 예외 | `UpdateAccepted`·`UpdateCompleted` | validator로 기록 전 거부 가능. 2,000개 한도 |

```java
@UpdateMethod
public int addItem(AddItemCommand command) {
    state = state.withItem(command.itemId());
    return state.items().size();
}

@UpdateValidatorMethod(updateName = "addItem")
public void validateAddItem(AddItemCommand command) {
    if (state.items().contains(command.itemId())) {
        throw new IllegalArgumentException("duplicate item: " + command.itemId());
    }
}

@QueryMethod
public OrderStatus status() {
    return state.status();
}
```

Update validator는 같은 인자를 받고 `void`를 반환하며 상태를 바꾸지 못합니다. validator가 예외를 던지면 Update는 History에 `WorkflowExecutionUpdateAccepted`를 남기기 전에 거절됩니다. Update 핸들러에서 `ApplicationFailure`를 던지면 Update가 실패로 끝나고, 그 밖의 예외는 Workflow Task를 실패시켜 재시도됩니다. 핸들러는 블로킹해도 되며 Activity 호출이나 `Workflow.sleep()`도 쓸 수 있습니다. Update는 한 Workflow에서 다른 Workflow로 직접 보낼 수 없고, 다른 Workflow에 보내려면 Activity에서 클라이언트로 보내야 합니다. 클라이언트는 타입드 스텁의 `@UpdateMethod`를 호출해 완료까지 기다리거나, `client.startUpdate(...)`로 수락 여부까지만 기다리고 `WorkflowUpdateHandle`로 결과를 나중에 받습니다.

### 5.4 Upgrade on Continue-As-New — 경계에서 새 버전으로

PINNED Workflow는 원래 Continue-As-New를 해도 시작한 버전에 붙어 있습니다. Public Preview 기능인 Upgrade on Continue-As-New는 이 경계에서 새 버전으로 갈아타게 해 줍니다. 각 Run은 여전히 한 버전에 고정되어 패칭이 필요 없고, 서버가 Target Version이 바뀐 사실을 알려 주면 Workflow가 Continue-As-New할 때 새 Run의 첫 버전 동작을 AUTO_UPGRADE로 지정합니다.

```java
if (Workflow.getInfo().isContinueAsNewSuggested()
        || Workflow.getInfo().isTargetWorkerDeploymentVersionChanged()) {
    ContinueAsNewOptions options = ContinueAsNewOptions.newBuilder()
        .setInitialVersioningBehavior(InitialVersioningBehavior.AUTO_UPGRADE)
        .build();
    Workflow.newContinueAsNewStub(OrderEntityWorkflow.class, options)
        .run(new OrderEntityInput(Optional.of(state), testContinueAsNew));
    throw new IllegalStateException("unreachable");
}
```

`isTargetWorkerDeploymentVersionChanged()`는 Java SDK 1.34.0(PR #2811)에 들어온 실험적 API이고, `InitialVersioningBehavior.AUTO_UPGRADE`는 `io.temporal.common` 패키지에 있습니다. 새 Run의 첫 Workflow Task만 AUTO_UPGRADE로 시작하고, 그 뒤에는 Workflow Type에 붙은 PINNED 동작을 다시 따릅니다. 즉 경계마다 한 번씩만 새 버전으로 건너뜁니다.

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant S as Temporal Server
  participant W1 as Worker v1 PINNED
  participant W2 as Worker v2
  C->>S: startWorkflow(OrderEntity)
  S->>W1: Workflow Task run 1
  W1-->>S: 명령과 대기 상태
  Note over S: Current Version을 v2로 승격
  S->>W1: 다음 Workflow Task
  W1->>W1: isTargetWorkerDeploymentVersionChanged = true
  W1->>S: ContinueAsNew + AUTO_UPGRADE 상태 전달
  S->>W2: 새 Run의 첫 Workflow Task
  W2-->>S: v2 코드로 계속 실행
```

제약도 분명합니다. Target Version 변경 정보는 Workflow가 다음 Workflow Task를 실행할 때에야 갱신되므로, 잠들어 있는 Workflow는 Signal을 보내 깨워야 확인합니다. 타이머로 바쁘게 폴링하지 말고 Update 수락·Activity 시작·Child Workflow 시작 같은 자연스러운 경계에서 확인합니다. 또 이전 버전이 넘긴 입력을 새 버전 코드가 받을 수 있어야 하므로, 입력 객체의 호환성은 직접 챙겨야 합니다. 호환되지 않으면 새 Run의 첫 Workflow Task에서 실패합니다. AUTO_UPGRADE Workflow에는 의미가 없으니 PINNED에만 씁니다.

## 6. Spring Boot 4 연동, 리플레이 테스트, 운영 체크리스트

### 6.1 의존성과 설정

`temporal-spring-boot-starter`는 Spring Boot 2.x·3.x·4.x를 지원합니다. Spring Boot 4에서는 web 스타터 이름이 `spring-boot-starter-webmvc`로 바뀌었습니다.

```gradle
dependencies {
    implementation 'org.springframework.boot:spring-boot-starter-webmvc'
    implementation 'io.temporal:temporal-spring-boot-starter:1.42.0'
    testImplementation 'io.temporal:temporal-testing:1.42.0'
}
```

Spring AI 에이전트를 Temporal Workflow로 감싸는 경우에는 1.42부터 `io.temporal:spring-ai`를 따로 선언해야 합니다. 이 모듈은 SDK와 버전이 독립적이며 Spring AI 2.1+, Spring Boot 4.2+, Java 17+가 필요합니다. Spring AI 1 / Spring Boot 3라면 `io.temporal:temporal-spring-ai:1.40.x`를 고정합니다. Spring AI 자체의 구성과 도구 호출은 [Spring AI 가이드](/posts/spring-ai-guide/)와 [MCP 2026 무상태 전송과 Spring AI 보안 설계](/posts/mcp-2026-stateless-spring-ai-security-design/)에서 더 다룹니다.

```yaml
spring:
  temporal:
    connection:
      target: localhost:7233
    namespace: default
    start-workers: true
    workers-auto-discovery:
      workflow-packages:
        - com.example.orders.temporal
    workers:
      - task-queue: orders-tq
        name: orders-worker
    workflow-cache:
      max-instances: 1000
      max-threads: 8
```

Workflow·Activity 구현은 빈으로 등록하고 어노테이션을 붙이면 자동 발견됩니다. `@WorkflowImpl(taskQueues = "orders-tq")`와 `@ActivityImpl(taskQueues = "orders-tq")`의 `taskQueues`는 워커 이름이나 Task Queue 이름을 받고, `workers` 속성으로 워커 이름을 지정할 수도 있습니다. 활동 구현 클래스는 `@Component`로 빈이어야 합니다.

```java
@Component
@ActivityImpl(taskQueues = "orders-tq")
public class OrderActivitiesImpl implements OrderActivities {
    @Override
    public void reserveStock(String reservationId, Order order) { /* ... */ }
}

@WorkflowImpl(taskQueues = "orders-tq")
public class OrderEntityWorkflowImpl implements OrderEntityWorkflow {
    @Override
    @WorkflowVersioningBehavior(VersioningBehavior.PINNED)
    public String run(OrderEntityInput input) { /* ... */ }
}
```

Spring Boot에서 Worker Versioning을 켜려면 워커 설정에 `deployment-properties`를 붙입니다.

```yaml
    workers:
      - task-queue: orders-tq
        name: orders-worker
        deployment-properties:
          deployment-name: orders-worker
          build-id: ${BUILD_ID}
          use-versioning: true
          default-versioning-behavior: pinned
```

옵션을 세밀하게 바꿀 때는 `TemporalOptionsCustomizer<WorkflowServiceStubsOptions.Builder>` 같은 커스터마이저 빈을 씁니다. 1.42부터 root·non-root Namespace의 `ActivityClient`와 `NexusClient` 빈이 자동 구성되며, `TemporalOptionsCustomizer<NexusClientOptions.Builder>`로 조정할 수 있습니다. 클라이언트 코드는 주입받은 `WorkflowClient`로 스텁을 만들어 시작합니다.

```java
OrderEntityWorkflow workflow = workflowClient.newWorkflowStub(
    OrderEntityWorkflow.class,
    WorkflowOptions.newBuilder()
        .setWorkflowId("order-" + order.id())
        .setTaskQueue("orders-tq")
        .build());
WorkflowClient.start(workflow::run, new OrderEntityInput(Optional.empty(), false));
```

Workflow ID는 업무 키(`order-<id>`)로 고정해 두면 같은 주문의 중복 시작을 막기 쉽습니다. 기본적으로 같은 Workflow ID가 실행 중이면 시작이 거절되므로, 재시도 클라이언트가 같은 ID로 다시 보내도 안전합니다. 다만 닫힌 Workflow를 같은 ID로 다시 시작하는 정책은 `WorkflowIdReusePolicy`로 정합니다.

### 6.2 `TestWorkflowEnvironment`와 `WorkflowReplayer`

테스트는 두 층으로 나누는 것이 좋습니다. Workflow 로직·타이머·재시도는 인메모리 테스트 서버인 `TestWorkflowEnvironment`로, History 호환성은 `WorkflowReplayer`로 검증합니다.

```java
public class OrderEntityWorkflowTest {
    @RegisterExtension
    static final TestWorkflowExtension testWorkflow = TestWorkflowExtension.newBuilder()
        .setWorkflowTypes(OrderEntityWorkflowImpl.class)
        .setDoNotStart(true)
        .build();

    @Test
    void completesAfterRestock(TestWorkflowEnvironment env, Worker worker, WorkflowClient client) {
        worker.registerActivitiesImplementations(mock(OrderActivities.class,
            withSettings().withoutAnnotations()));
        env.start();
        OrderEntityWorkflow workflow = client.newWorkflowStub(OrderEntityWorkflow.class,
            WorkflowOptions.newBuilder().setTaskQueue(worker.getTaskQueue()).build());
        WorkflowClient.start(workflow::run, new OrderEntityInput(Optional.empty(), false));
        // 타이머를 기다리지 않고 시간을 건너뜁니다.
        env.sleep(Duration.ofHours(2));
        assertEquals("SHIPPED", workflow.status());
    }
}
```

`TestWorkflowEnvironment`는 자동 시간 건너뛰기를 지원해 며칠짜리 타이머도 즉시 지나갑니다. Activity를 Mockito로 대체할 때는 `withSettings().withoutAnnotations()`를 꼭 붙이세요. 목 클래스에 `@ActivityInterface`가 복사되면 Temporal이 목을 실제 Activity 구현으로 등록하려다 깨집니다. JUnit 5는 `TestWorkflowExtension`(`temporal-testing-junit5` capability), JUnit 4는 `TestWorkflowRule`, Activity 단독 테스트는 `TestActivityEnvironment`를 씁니다. Spring 컨텍스트 전체를 띄우는 통합 테스트에서는 `spring.temporal.test-server.enabled: true`로 연결 설정을 인메모리 테스트 서버로 돌립니다. Spring Boot 테스트의 컨텍스트 캐싱·`@MockitoBean` 같은 일반 원칙은 [Spring Boot 테스트 실무 전략](/posts/spring-boot-testing-strategy/)과 같습니다.

```java
class OrderWorkflowReplayTest {
    @Test
    void replaysProductionHistory() {
        WorkflowReplayer.replayWorkflowExecution(
            new File("src/test/resources/histories/order-42.json"),
            OrderEntityWorkflowImpl.class);
    }

    @Test
    void replaysBatchOfHistories() {
        List<WorkflowExecutionHistory> histories = HistoryFixtureLoader.loadAll();
        WorkflowReplayer.replayWorkflowExecutions(
            histories, true, OrderEntityWorkflowImpl.class, OrderSagaWorkflowImpl.class);
    }
}
```

`WorkflowReplayer`는 JSON이나 서버에서 받은 History를 새 코드로 재생해 비결정론을 배포 전에 잡습니다. 운영에서 주기적으로 내보낸 History를 리포지토리에 넣어 두고 CI에서 돌리면, 패칭을 빠뜨린 변경이나 `getVersion` 분기 오타를 배포 전에 발견할 수 있습니다. 서버에서 History를 받아 바로 돌리는 `replayWorkflowExecutions(histories, true, ...)`는 스테이징 Namespace의 실행을 검사할 때 유용합니다.

### 6.3 운영 체크리스트

- [ ] Workflow 코드에서 `System.currentTimeMillis()`·`new Random()`·`UUID.randomUUID()`·`Thread.sleep()`을 쓰지 않고 `Workflow` API만 쓰는가
- [ ] 외부 HTTP·DB·LLM 호출이 모두 Activity 안에 있는가
- [ ] 모든 Activity에 `StartToCloseTimeout` 또는 `ScheduleToCloseTimeout`이 있고, 재시도 합계가 `ScheduleToCloseTimeout`·상위 데드라인 안에 들어오는가
- [ ] Activity와 보상 Activity가 멱등하고, 비재시도 오류 유형을 지정했는가
- [ ] 장시간 Activity에 Heartbeat와 `HeartbeatTimeout`이 있고, 취소에 반응하는가
- [ ] 다단계 작업의 실패 경로에 Saga 보상이 호출 직전 등록되고, 보상 뒤 원래 예외를 다시 던지는가
- [ ] 배포 전략이 롤링이 아닌 블루-그린·레인보우이고, 이전 빌드 워커를 drain될 때까지 유지하는가
- [ ] Workflow Type마다 PINNED·AUTO_UPGRADE를 의도적으로 선정했고, AUTO_UPGRADE 경로에 패칭이 있는가
- [ ] Event History 한도(51,200 이벤트, 2,000 Update, 10,000 Signal)와 `isContinueAsNewSuggested()`를 보고 Continue-As-New하는가
- [ ] Signal·Update 핸들러 안에서 Continue-As-New를 부르지 않고, Update ID로 중복을 거르는가
- [ ] Upgrade on Continue-As-New는 입력 호환성을 확인하고 잠든 Workflow를 Signal로 깨우는 운영 절차가 있는가
- [ ] `WorkflowReplayer` 리플레이 테스트가 CI에 있고, 실제 운영 History 샘플을 포함하는가
- [ ] 서버 업그레이드 시 Visibility 스키마(v1.15·ES v15)를 먼저 올리고, v1.34 전에 레거시 Worker Versioning 폴러를 제거했는가
- [ ] Java SDK 1.42 업그레이드 시 Spring AI 모듈 좌표와 `WorkflowOutboundCallsInterceptor` 구현체를 손봤는가
- [ ] Temporal Cloud·자체 서버의 Namespace 보존 기간(retention)이 재시도·리플레이 테스트 범위보다 긴가

Temporal은 "실패하면 다시 시도한다"를 프레임워크에 맡기는 대신, 오케스트레이션 코드에 결정론이라는 규칙을 요구합니다. 결정론과 Event History 한도를 지키고, 배포 버전을 나누고, Saga와 Continue-As-New를 의식적으로 설계하면, 워커가 언제 죽어도 이어지는 업무 흐름을 만들 수 있습니다.
