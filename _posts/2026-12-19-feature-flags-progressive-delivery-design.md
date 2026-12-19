---
layout: post
title: "피처 플래그와 점진적 배포 실무 설계 — OpenFeature, Argo Rollouts, 카나리·블루그린, 기술 부채 관리까지"
summary: "피처 플래그와 점진적 배포 실무 설계. Fowler의 토글 4유형, OpenFeature 1.23.0 Hook과 OTel 관측성, Argo Rollouts v1.11.0 카나리·블루그린 자동 롤백, Expand-Contract, 플래그 부채 정리까지."
image: /img/og/feature-flags-progressive-delivery-design.png
image_alt: "피처 플래그와 점진적 배포 실무 설계 — OpenFeature, Argo Rollouts, 카나리·블루그린, 기술 부채 관리까지"
category: 개발
lang: ko
ref: feature-flags-progressive-delivery-design
---

<dl class="facts">
  <div><dt>토글 유형</dt><dd>4<small>종</small></dd></div>
  <div><dt>OpenFeature</dt><dd>1.23.0</dd></div>
  <div><dt>Rollouts</dt><dd>v1.11.0</dd></div>
  <div><dt>스키마</dt><dd>Expand</dd></div>
</dl>

## 배포는 했는데, 기능은 아직 꺼져 있다

새 기능을 만들어도 배포와 출시를 같은 날에 묶을 필요는 없습니다. 코드는 이미 운영 환경에 올라가 있지만 플래그가 꺼져 있어 사용자에게는 보이지 않고, 준비가 되면 플래그만 켜면 됩니다. **피처 플래그(Feature Flag)** 는 이렇게 **배포(Deployment)와 릴리스(Release)를 분리**하는 가장 단순한 도구입니다.

문제는 플래그를 켠 다음부터 시작됩니다. 출시가 끝난 플래그가 코드 곳곳에 남아 분기를 두 배로 만들고, 카나리 배포가 새 버전에 트래픽 5%만 태웠는데 오류가 나서 되돌리려 해도 DB 스키마가 이미 바뀌어 구버전이 읽지 못하는 상황이 생깁니다. 반대로 롤아웃 장치는 잘 갖췄지만 무엇을 보고 멈출지 정해 두지 않아 결국 사람이 새벽에 지표를 보며 승인하는 일만 남기도 합니다.

이 글은 OpenFeature Java SDK 1.23.0, Argo Rollouts v1.11.0과 Gateway API 트래픽 플러그인 v0.18.0, Spring Boot 4.2 기준으로 다음을 정리합니다.

1. Hodgson/Fowler의 토글 4유형과 수명·동적성에 따라 저장소와 정리 방식을 나누는 법
2. OpenFeature의 벤더 중립 API·Provider·Hook, Spec 1.4.10 보장과 OpenTelemetry 관측성
3. Argo Rollouts의 카나리·블루그린, Gateway API 플러그인 v0.18.0, AnalysisTemplate 자동 롤백
4. 롤백이 깨지지 않게 하는 DB 스키마 호환성과 Expand-Contract
5. 플래그 기술 부채를 메타데이터와 CI 탐지로 거버넌스하는 방법

무중단 배포의 종료 처리와 헬스 체크는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/), [쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/)에서 먼저 다뤘으니, 여기서는 버전 간 트래픽 분할과 기능 노출에 집중합니다.

## 1. 배포와 릴리스의 분리, 그리고 토글 4유형

### 1.1 배포(Deployment)와 릴리스(Release)는 다르다

**배포**는 새 아티팩트가 실행 환경에 올라가 동작하는 것이고, **릴리스**는 사용자가 새 기능을 쓰기 시작하는 것입니다. 전통적인 배포는 둘을 한 덩어리로 묶어, 기능 코드와 스키마 변경과 설정 변경이 한 번에 운영에 나갔습니다. 그래서 한 줄이 잘못돼도 전체를 되돌려야 했습니다.

피처 플래그는 이 둘을 분리합니다. 미완성 기능도 트렁크에 머지해 배포할 수 있고(잠재 코드), 출시 시점은 제품·운영 판단으로 정할 수 있습니다. 장애가 나면 코드를 다시 배포하지 않고 플래그만 꺼서 몇 초 안에 기능을 차단합니다. 점진적 배포(Progressive Delivery)는 여기에 트래픽 비율을 단계적으로 올리면서 지표를 보고 멈추거나 되돌리는 자동화를 얹은 것입니다.

### 1.2 Pete Hodgson의 네 가지 토글

피처 플래그를 모두 같은 방식으로 다루면 반드시 문제가 생깁니다. Pete Hodgson은 마틴 파울러 사이트의 글 *Feature Toggles (aka Feature Flags)* (2017)에서 토글을 **수명(longevity)** 과 **동적성(dynamism)** 이라는 두 축으로 나눠 네 가지로 분류했습니다.

| 유형 | 수명 | 동적성 | 전형적인 용도 |
|---|---|---|---|
| Release Toggle | 보통 며칠~1~2주, 제품 플래그는 더 길 수 있음 | 정적(온/오프) | 미완성 기능을 트렁크에 머지, 출시 시점 조율 |
| Experiment Toggle | 통계적 유의성을 얻을 때까지(몇 시간~몇 주) | 요청마다 다름(일관된 버킷) | A/B 테스트, UI 문구·구매 흐름 실험 |
| Ops Toggle | 대개 짧지만 일부 킬 스위치는 수년 | 운영자가 즉시 재구성 | 부하 차단, 비싼 기능 비활성화, 장애 완화 |
| Permission Toggle | 수년까지 | 요청마다 다름(사용자·요금제·테넌트) | 유료 기능, 내부 알파·베타, 특정 고객 대상 |

Experiment Toggle은 같은 사용자가 항상 같은 코드 경로로 가도록 **일관된 코호트 배정**이 필요합니다. 보통 `userId` 같은 안정적인 키를 해시해 버킷을 나눕니다(OpenFeature에서는 이 키가 `targetingKey`입니다). 실험이 도는 동안에는 설정을 바꾸지 않는 것이 원칙입니다. 중간에 비율을 바꾸면 표본이 섞여 통계가 무효가 됩니다.

Permission Toggle은 무작위 코호트가 아니라 특정 사용자 집합에 기능을 여는 방식입니다. Hodgson은 내부 직원에게 먼저 켜 보는 것을 "샴페인 브런치(Champagne Brunch)"라고 부르며, 무작위 카나리 릴리스와 구분했습니다. 유료 요금제 기능처럼 수년간 유지되는 Permission Toggle도 있습니다.

### 1.3 수명과 동적성이 다르면 저장소와 정리 방식도 다르다

두 축이 갈리는 지점이 실무 설계의 핵심입니다.

- **수명이 긴 Ops·Permission Toggle** — DB·설정 관리 시스템·권한 시스템처럼 오래 남는 저장소에 둡니다. 운영자가 배포 없이 즉시 바꿀 수 있어야 하므로(킬 스위치는 "수동으로 관리하는 서킷 브레이커"입니다) 배포 매니페스트에만 박아 두면 안 됩니다. 수명이 길다는 것은 지우는 일정이 없다는 뜻이 아니라, 소유자와 변경 이력·감사가 필요하다는 뜻입니다.
- **수명이 짧은 Release Toggle** — CI/CD와 코드 정리의 대상입니다. 코드에 며칠 머물다 사라지는 것이 정상이며, 100% 롤아웃이 끝나면 플래그 분기와 구 코드 경로를 함께 지웁니다.
- **Experiment Toggle** — 실험 기간 동안 라우팅 설정은 고정하되, 요청마다 동적으로 버킷을 계산합니다. 실험 플랫폼이 소유하고, 결과가 나오면 끝납니다.

```mermaid
flowchart TD
  Q["새 기능을 플래그 뒤에 둔다"] --> L{"며칠~2주 안에<br/>코드째 지울 예정인가?"}
  L -->|"예 · 출시용"| REL["Release Toggle<br/>정적 on/off · CI/CD 정리"]
  L -->|"아니오"| E{"지표로 A/B 결과를<br/>측정할 계획인가?"}
  E -->|"예"| EXP["Experiment Toggle<br/>targetingKey 해싱 · 실험 기간 유지"]
  E -->|"아니오"| P{"사용자·요금제·테넌트별<br/>권한인가?"}
  P -->|"예"| PERM["Permission Toggle<br/>DB·권한 시스템 · 수명 길다"]
  P -->|"아니오"| OPS["Ops Toggle<br/>킬 스위치·부하 차단 · 설정 관리"]
```

분류 없이 한 저장소에 모든 플래그를 넣으면, 오래된 Release 플래그를 못 지우거나 반대로 킬 스위치를 코드 배포로 껐다 켜야 하는 문제가 생깁니다. 플래그를 추가하기 전에 이 결정 트리부터 통과시키는 것이 좋습니다.

## 2. OpenFeature 1.23.0 — 벤더 중립 API와 Spring Boot 통합

### 2.1 왜 벤더 SDK가 아니라 OpenFeature인가

벤더 SDK를 코드에 직접 넣으면 플래그 관리 도구를 바꿀 때 코드 전체가 따라 바뀝니다. CNCF의 **OpenFeature**는 플래그 평가 API와 SDK, Provider 인터페이스를 표준으로 정의해 이 결합을 끊습니다. 애플리케이션은 OpenFeature `Client`만 보고, 실제 평가는 `Provider`가 맡습니다. 플래그 관리 도구를 바꿀 때는 Provider만 교체합니다.

이 글을 쓰는 시점의 Java 기준 의존성은 다음과 같습니다.

```groovy
implementation 'dev.openfeature:sdk:1.23.0'                              // 2026-09-28
implementation 'dev.openfeature.contrib.providers:flagd:0.15.0'        // 2026-10-15
```

OpenFeature SDK는 API(전역 싱글톤)·Client·Provider 세 계층으로 나뉩니다. 평가 컨텍스트는 전역(Global) → 클라이언트(Client) → 호출(Invocation) 순으로 합쳐지고, 뒤에 온 값이 앞의 값을 덮어씁니다.

### 2.2 기본 사용 — API, Provider, Client, EvaluationContext

Spring Boot에서는 `OpenFeatureAPI` 싱글톤과 `Client`를 빈으로 등록해 둡니다. 기동 시 `setProviderAndWait(...)`로 Provider가 준비되거나 오류 상태가 될 때까지 기다립니다. `setProvider(...)`만 쓰면 기동 직후 첫 요청이 아직 초기화되지 않은 Provider를 만날 수 있습니다.

```java
@Configuration
public class FeatureFlagConfig {

    @Bean
    public OpenFeatureAPI openFeatureAPI() {
        OpenFeatureAPI api = OpenFeatureAPI.getInstance();
        api.setProviderAndWait(new FlagdProvider());   // 준비 완료까지 대기
        return api;
    }

    @Bean
    public Client featureClient(OpenFeatureAPI api) {
        Client client = api.getClient("checkout-service");
        // 클라이언트 컨텍스트 — 모든 평가에 기본으로 합쳐진다
        client.setEvaluationContext(new ImmutableContext(
            Map.of("region", new Value("kr"))));
        return client;
    }
}
```

기능 코드에서는 호출 단위 컨텍스트를 붙여 값을 평가합니다.

```java
EvaluationContext ctx = new ImmutableContext(userId, Map.of(
    "plan", new Value(plan),
    "tenant", new Value(tenantId)));

// 값만 필요할 때
boolean enabled = client.getBooleanValue("checkout.new-flow", false, ctx);

// 이유·오류 코드까지 볼 때
FlagEvaluationDetails<Boolean> details =
    client.getBooleanDetails("checkout.new-flow", false, ctx);
// details.getValue(), details.getReason(), details.getErrorCode(), details.getVariant()
```

- `getBooleanValue(key, defaultValue, ctx)`처럼 타입별 기본값을 반드시 넘깁니다. 기본값은 "값을 못 얻었을 때의 안전한 동작"입니다.
- `ImmutableContext(targetingKey, attributes)`의 첫 인자는 `targetingKey`입니다. 사용자별 일관된 버킷·타깃팅의 기준이 되므로 요청마다 다른 값(세션 ID·추적 ID)이 아니라 안정적인 사용자 ID를 넣습니다.
- 값만 필요하면 `getBooleanValue`를 쓰고, 관측·디버깅에는 `getBooleanDetails`가 돌려주는 `FlagEvaluationDetails`의 `reason`·`errorCode`·`variant`를 씁니다.

### 2.3 Spec Requirement 1.4.10 — 평가는 예외를 던지지 않는다

OpenFeature 명세의 가장 중요한 보장은 **Requirement 1.4.10**입니다.

> 클라이언트의 메서드·함수·연산은 예외를 던지거나 비정상 종료해서는 안 된다(MUST NOT). 플래그 평가 호출은 비정상 실행(네트워크 오류, 처리되지 않은 오류 등) 시 항상 `default value`를 반환해야 한다.

그래서 플래그 평가 코드에는 try/catch가 필요 없습니다. Provider가 아직 준비되지 않았거나 네트워크가 끊겨도 예외가 튀지 않고 기본값이 돌아오며, 무엇이 잘못됐는지는 `FlagEvaluationDetails`의 `errorCode`와 `reason`에 남습니다.

| Error Code | 의미 | 흔한 원인 |
|---|---|---|
| `PROVIDER_NOT_READY` | 초기화 전에 값을 요청 | 기동 직후 평가, Provider 연결 끊김 |
| `FLAG_NOT_FOUND` | 플래그 키가 없음 | 오타, 플래그를 지운 뒤 옛 코드가 참조, 환경 불일치 |
| `TYPE_MISMATCH` | 플래그 타입과 요청 타입이 다름 | 문자열 플래그를 불리언으로 요청 |
| `TARGETING_KEY_MISSING` | Provider가 요구하는 targetingKey 없음 | 호출 컨텍스트에 사용자 ID 누락 |
| `INVALID_CONTEXT` / `PARSE_ERROR` | 컨텍스트·플래그 정의가 규칙에 맞지 않음 | 잘못된 속성 타입, 깨진 설정 파일 |
| `PROVIDER_FATAL` / `GENERAL` | 복구 불가 오류·기타 오류 | 자격 증명 오류, 알 수 없는 실패 |

`reason`은 값이 어떻게 결정됐는지를 나타냅니다.

| Reason | 의미 |
|---|---|
| `STATIC` | 동적 평가 없이 고정된 값 |
| `DEFAULT` | 동적 평가 결과가 없어 기본값으로 떨어짐 |
| `TARGETING_MATCH` | 규칙·사용자 타깃팅에 맞아 선택됨 |
| `SPLIT` | 유사 난수 배정(비율 버킷)의 결과 |
| `CACHED` | 캐시에서 읽음 |
| `DISABLED` | 관리 시스템에서 플래그가 비활성화됨 |
| `STALE` | 최신이 아닐 수 있는 값 |
| `ERROR` | 오류 때문에 기본값이 반환됨 |

여기서 실무 판단이 하나 있습니다. **기본값을 무엇으로 두느냐가 플래그 유형에 따라 달라야 합니다.** Release Toggle의 기본값은 이전 동작(새 기능이면 `false`)이 안전합니다. 반면 Ops 킬 스위치는 플래그 시스템 장애 시 기능이 꺼지는 쪽이 더 큰 장애가 될 수 있으므로 기본값을 정상 동작(예: `true`)으로 두는 fail-open 설계가 맞습니다. Permission Toggle은 기본값 `false`로 권한을 좁게 유지합니다.

명세는 또 클라이언트 평가 메서드에서 로그를 쓰지 말라고 권고합니다(Requirement 1.4.11). 평가는 요청마다 실행되는 핫 패스이고, 플래그가 정의되기 전에 배포된 코드라면 `FLAG_NOT_FOUND` 로그가 초당 수천 줄 쌓입니다. 로깅·지표는 Hook으로 옮깁니다.

### 2.4 Hook 생명주기와 지표 기록

Hook은 평가 단계마다 로직을 끼워 넣는 미들웨어입니다. 네 단계가 있습니다.

- `before` — 평가 직전. `Optional<EvaluationContext>`를 반환해 평가 컨텍스트를 보강할 수 있습니다.
- `after` — 평가가 성공한 직후. `FlagEvaluationDetails`를 받습니다.
- `error` — 평가가 실패했을 때. 예외를 받습니다.
- `finally` — 성공·실패와 무관하게 항상 실행. 평가 결과의 `FlagEvaluationDetails`를 받습니다. Java에서는 `finally`가 예약어라 **`finallyAfter`** 라는 이름을 씁니다(명세 조건 4.3.9.1).

Hook은 전역(`api.addHooks`), 클라이언트(`client.addHooks`), 호출 단위(`FlagEvaluationOptions.builder().hook(...)`)로 등록할 수 있습니다. `before`·`after`에서 예외가 나면 `error` Hook이 실행되고 최종적으로 기본값이 반환됩니다.

```java
public class FlagMetricsHook implements Hook<Object> {

    private final MeterRegistry meterRegistry;

    @Override
    public Optional<EvaluationContext> before(HookContext<Object> ctx, Map<String, Object> hints) {
        return Optional.empty();
    }

    @Override
    public void after(HookContext<Object> ctx, FlagEvaluationDetails<Object> details,
                      Map<String, Object> hints) {
        // 성공 평가용 로직 — 지표는 finallyAfter에서 한 번만 기록한다
    }

    @Override
    public void error(HookContext<Object> ctx, Exception error, Map<String, Object> hints) {
        // 오류 로깅·알림
    }

    @Override
    public void finallyAfter(HookContext<Object> ctx, FlagEvaluationDetails<Object> details,
                             Map<String, Object> hints) {
        meterRegistry.counter("feature_flag.evaluations",
                "flag", ctx.getFlagKey(),
                "variant", String.valueOf(details.getVariant()),
                "reason", String.valueOf(details.getReason()),
                "error", details.getErrorCode() == null ? "none" : details.getErrorCode().name()
        ).increment();
    }
}
```

지표 태그에 `targetingKey`(사용자 ID)를 넣으면 카디널리티가 폭발합니다. 태그는 플래그 키·변형·이유·오류 코드처럼 값의 가짓수가 적은 것만 씁니다. 고카디널리티 관리 기준은 [구조화 로깅과 메트릭 실무 설계](/posts/structured-logging-and-metrics-design/)에서 다뤘습니다. Hook은 평가 핫 패스에서 실행되므로 동기 I/O나 느린 작업을 넣지 않습니다.

### 2.5 OpenTelemetry 관측성 — 속성명이 SDK마다 다르다

OpenFeature 명세 부록 D는 평가 결과를 OpenTelemetry의 `feature_flag.evaluation` 이벤트로 매핑합니다. 시맨틱 컨벤션의 주요 속성은 다음과 같습니다.

| 속성 | 요구 수준 | 값 |
|---|---|---|
| `feature_flag.key` | Required | 플래그 키 |
| `feature_flag.result.variant` | Conditionally Required | 변형 이름(예: `on`, `treatment`) |
| `feature_flag.result.value` | Conditionally Required | 평가 값 — 변형이 없을 때만 필수 |
| `feature_flag.result.reason` | Recommended | `targeting_match` 같은 소문자 snake_case 이유 |
| `feature_flag.provider.name` | Recommended | Provider 이름 |
| `feature_flag.context.id` | Recommended | 평가 컨텍스트 ID(보통 targetingKey) |
| `error.type` | Conditionally Required | `provider_not_ready` 같은 오류 코드 |
| `error.message` | Conditionally Required | 오류 설명 |

`feature_flag.result.variant`가 있으면 `value`보다 우선합니다. 값 자체가 크거나 민감한 정보일 수 있기 때문입니다.

주의할 점이 있습니다. OpenFeature 명세 이슈 **#373**(2026-04)은 SDK·Hook마다 방출하는 속성명이 어긋난다고 지적합니다. 예를 들어 Java Hook은 부록 D의 `feature_flag.result.variant`·`feature_flag.provider.name` 대신 예전 이름인 `feature_flag.variant`·`feature_flag.provider_name`을 내보내고 일부 속성을 빠뜨릴 수 있습니다. 대시보드를 속성명에 바로 묶기 전에 실제로 어떤 속성이 나가는지 확인하고, 필요하면 2.4절의 커스텀 Hook `finallyAfter`에서 표준 이름으로 OpenTelemetry span 이벤트나 Micrometer 지표를 직접 기록하는 편이 안전합니다.

```mermaid
sequenceDiagram
  participant A as 애플리케이션
  participant C as OpenFeature Client
  participant H as Hook
  participant P as Provider flagd
  participant O as OTel 기록
  A->>C: getBooleanDetails(key, defaultValue, ctx)
  C->>H: before
  H-->>C: Optional EvaluationContext
  C->>P: resolve(key, mergedCtx)
  alt 정상 평가
    P-->>C: value, variant, reason
    C->>H: after
  else 오류
    P-->>C: errorCode, errorMessage
    C->>H: error
  end
  C->>H: finallyAfter
  H->>O: feature_flag.evaluation 이벤트 기록
  C-->>A: FlagEvaluationDetails · 오류면 defaultValue
```

평가와 추적을 이어 붙이는 방법은 [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)의 컨텍스트 전파 절과 함께 보면 좋습니다.

## 3. Argo Rollouts v1.11.0 — 카나리·블루그린과 자동 롤백

### 3.1 카나리와 블루그린, 무엇을 고를까

Argo Rollouts는 쿠버네티스 `Deployment`를 대체하는 `Rollout` 리소스로 카나리와 블루그린 두 전략을 제공합니다. 둘 다 새 ReplicaSet을 만들고 구 버전과 공존시키지만, 트래픽을 나누는 방식과 롤백 특성이 다릅니다.

| 항목 | Canary | Blue-Green |
|---|---|---|
| 트래픽 분배 | `setWeight`로 비율을 단계적으로 올림 | `activeService` 셀렉터를 새 버전으로 한 번에 전환 |
| 버전 공존 | 구·신 버전이 동시에 요청 처리 | 신 버전은 `previewService`로 대기, 승격 전에는 운영 트래픽 없음 |
| 리소스 | 기본 카나리는 비율만큼, 트래픽 라우터 사용 시 stable 100% 유지로 최대 2배 | active와 preview가 함께 떠 약 2배 |
| 롤백 | Abort 시 트래픽을 즉시 100% stable로 되돌림 | `activeService`를 구 ReplicaSet으로 되돌림 |
| 기본값 | `maxSurge` 25% · `maxUnavailable` 25% | `autoPromotionEnabled` true · `scaleDownDelaySeconds` 30초 |
| 적합한 경우 | 호환 가능한 API, 점진 노출과 관찰 | 스키마 선행 변경 후 일괄 전환, preview에서 사전 검증 |

Blue-Green은 두 버전이 운영 트래픽을 동시에 받는 시간을 줄여 주지만, 전환은 한 번에 일어나므로 호환성 문제가 있으면 전체 요청이 영향을 받습니다. 공식 문서는 ALB Ingress와 함께 쓰는 Blue-Green은 다운타임 가능성이 있어 지원하지 않는다고 명시합니다. 또 서비스 셀렉터를 바꾸면 각 노드의 iptables가 갱신되기까지 전파 지연이 있으므로, 구 파드를 바로 내리지 않고 `scaleDownDelaySeconds`(기본 30초)만큼 기다립니다.

### 3.2 trafficRouting 유무에 따라 파드 수 계산이 달라진다

카나리에서 가장 많이 하는 오해가 `setWeight`가 실제 트래픽 비율이라고 생각하는 것입니다.

- **트래픽 라우터가 없을 때(기본 카나리)** — 컨트롤러는 파드 개수 비율로 가중치를 근사합니다. 공식 문서 예시처럼 replicas 10, `setWeight: 10`이면 신 버전 1개·구 버전 9개가 됩니다. `setWeight: 41`이면 41%에 더 가까운 4:6으로 계산합니다. 1%·5% 같은 세밀한 비율을 파드 수로 맞추려면 파드가 수십 개는 필요하고, 그래서 트래픽 라우터를 결합합니다.
- `maxSurge`와 `maxUnavailable`(기본 각각 25%)은 이 **기본 카나리**의 파드 수 계산에만 쓰입니다. `trafficRouting`이 설정되면 stable ReplicaSet은 업데이트 동안 100% 스케일을 유지하고, 그 대신 `setCanaryScale`로 카나리 파드 수를 따로 제어합니다. `setCanaryScale`은 트래픽 라우터가 있을 때만 쓸 수 있고 `replicas`, `weight`, `matchTrafficWeight` 세 가지 형태가 있습니다.
- `setCanaryScale`과 `setWeight`를 잘못 섞으면 트래픽이 파드 용량을 초과합니다. 예를 들어 replicas 10에서 `setCanaryScale.weight: 10`(파드 1개) 뒤에 `setWeight: 90`을 두면 트래픽 90%가 파드 1개로 몰립니다. `matchTrafficWeight: true`로 되돌려야 원래 동작으로 복귀합니다.
- `dynamicStableScale: true`(v1.1+)를 켜면 트래픽이 카나리로 옮겨가는 만큼 stable을 줄여 리소스를 아낍니다. 대신 Abort 시 stable을 다시 키워야 하므로 롤백 복귀 시간이 길어집니다.

### 3.3 Gateway API 플러그인 v0.18.0 — 1% 단위 가중치와 헤더 라우팅

쿠버네티스 Gateway API는 `HTTPRoute` 같은 표준 리소스로 트래픽 분배를 표현합니다([쿠버네티스 Gateway API 실무 설계](/posts/kubernetes-gateway-api-design/)에서 다뤘습니다). Argo Rollouts의 Gateway API 트래픽 라우터 플러그인은 `HTTPRoute`의 `backendRefs` 가중치를 직접 수정해 `setWeight`를 그대로 반영합니다. 설치된 플러그인 이름은 `argoproj-labs/gatewayAPI`이고, `trafficRouting.plugins` 아래에 `httpRoute`와 선택적 `namespace`를 지정합니다.

**v0.17.0**(2026-09-01)과 **v0.18.0**(2026-11-18)에서 실무에 영향을 주는 변화가 있었습니다.

- **v0.17.0 — 모든 Route 타입의 pingPong** — `HTTPRoute`, `GRPCRoute`, `TCPRoute`, `TLSRoute` 모두에서 `pingPong` 전략을 지원합니다. 오래 유지되는 연결(WebSocket·gRPC 스트림)을 새 버전으로 옮길 때 구·신 파드를 번갈아 라우팅해 무중단 업데이트를 하는 방식입니다(Argo Rollouts v1.10.0+ 필요).
- **v0.17.0 — `maxTrafficWeight` > 100** — 세밀한 카나리를 위해 100을 넘는 가중치를 쓸 수 있게 됐습니다. 대신 이미 `maxTrafficWeight`를 설정한 Rollout은 해석이 달라집니다. `maxTrafficWeight: 1000`에서 `setWeight: 10`은 10%가 아니라 **1%** 입니다. 업그레이드 전에 `setWeight` 값을 점검해야 합니다.
- **v0.18.0 — `setHeaderRoute` prefix 이스케이프·앵커** — Gateway API에는 헤더의 prefix 매칭 타입이 없어 플러그인이 `RegularExpression`으로 바꿉니다. 이전에는 `<prefix>.*`를 그대로 만들었는데, 이제 `^<prefix>.*`로 앵커를 걸고 prefix 안의 정규식 문자를 이스케이프합니다. Traefik처럼 비앵커 검색을 하는 구현에서 `canary`가 `not-canary`에도 매칭되던 문제와, `prefix: v1.0`이 `v1x0`에도 매칭되던 문제가 해결됐습니다.
- **v0.18.0 — 헤더 라우트가 원본 라우트 설정 상속** — 헤더 기반 라우트가 원본 `HTTPRoute`의 타임아웃·재시도·필터를 물려받습니다. 여러 포트를 가진 stable Service에서 실험(Experiment) 백엔드 포트도 라우트의 포트에 맞춰집니다.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: Rollout
metadata:
  name: checkout
spec:
  replicas: 10
  selector:
    matchLabels:
      app: checkout
  template:
    metadata:
      labels:
        app: checkout
    spec:
      containers:
        - name: checkout
          image: registry.example.com/checkout:2.4.0
          ports:
            - containerPort: 8080
  strategy:
    canary:
      stableService: checkout-stable
      canaryService: checkout-canary
      trafficRouting:
        plugins:
          argoproj-labs/gatewayAPI:
            httpRoute: checkout-route
            # namespace: checkout        # 생략 시 Rollout과 같은 네임스페이스
      analysis:
        templates:
          - templateName: checkout-canary
        args:
          - name: service
            value: checkout-stable
      steps:
        - setWeight: 5
        - pause: { duration: 2m }
        - setWeight: 25
        - pause: { duration: 5m }
        - setWeight: 50
        - pause: { duration: 5m }
        - setWeight: 100
```

```mermaid
flowchart TD
  U["Rollout 새 revision 감지"] --> S["canary ReplicaSet 생성<br/>stableService · canaryService 연결"]
  S --> W1["setWeight 5<br/>pause 2m"]
  W1 --> A1{"AnalysisRun<br/>에러율·p99 정상?"}
  A1 -->|"실패 · failureLimit 초과"| AB["Abort<br/>트래픽 100% stable · canary 축소"]
  A1 -->|"통과"| W2["setWeight 25 → 50<br/>pause 5m"]
  W2 --> A2{"AnalysisRun<br/>정상?"}
  A2 -->|"실패"| AB
  A2 -->|"통과"| W3["setWeight 100<br/>stable 축소"]
```

### 3.4 AnalysisTemplate — 무엇을 보고 멈출지 정한다

`AnalysisTemplate`은 Prometheus 같은 지표를 주기적으로 질의해 성공·실패를 판정하는 템플릿이고, Rollout이 업데이트할 때 이를 인스턴스화한 것이 `AnalysisRun`입니다. 평가 결과는 `Successful`, `Failed`, `Inconclusive`로 끝나며, Rollout을 계속 진행하거나 Abort하거나 일시정지합니다. 분석 방식은 두 가지입니다.

- **백그라운드 분석** — `strategy.canary.analysis`에 붙여 카나리 단계가 진행되는 동안 병렬로 돕니다. `startingStep`으로 특정 단계부터 시작할 수 있습니다.
- **인라인 분석** — `steps` 안에 `analysis` 스텝으로 넣어 해당 단계에서 멈추고 결과가 나올 때까지 기다립니다.
- Blue-Green에서는 `prePromotionAnalysis`와 `postPromotionAnalysis`로 승격 전후를 검사합니다.

에러율과 p99 레이턴시를 1분 간격으로 보고, 연속 실패가 `failureLimit`을 넘으면 Abort하는 예시입니다.

```yaml
apiVersion: argoproj.io/v1alpha1
kind: AnalysisTemplate
metadata:
  name: checkout-canary
spec:
  args:
    - name: service
  metrics:
    - name: error-rate
      interval: 1m
      successCondition: result[0] < 0.005
      failureLimit: 2
      provider:
        prometheus:
          address: http://prometheus.monitoring:9090
          query: |
            sum(rate(http_server_requests_seconds_count{service="{{args.service}}",status=~"5.."}[2m]))
            /
            clamp_min(sum(rate(http_server_requests_seconds_count{service="{{args.service}}"}[2m])), 0.000001)
    - name: p99-latency
      interval: 1m
      successCondition: result[0] < 0.3
      failureLimit: 2
      provider:
        prometheus:
          address: http://prometheus.monitoring:9090
          query: |
            histogram_quantile(0.99,
              sum by (le) (rate(http_server_requests_seconds_bucket{service="{{args.service}}"}[2m])))
```

설계할 때 기억할 점이 있습니다.

- **표본이 적으면 5% 카나리의 에러율은 거짓 양성·거짓 음성이 됩니다.** 요청 20건 중 1건만 500이어도 5%입니다. 최소 요청량 조건을 함께 두거나(예: `and sum(rate(...)) > 1`), 에러 건수 절대값·임계치 완화를 선택합니다. 위 쿼리의 `clamp_min`은 트래픽이 없을 때 0으로 나누는 `NaN`을 막기 위한 것입니다.
- `failureLimit`은 "몇 번 실패하면 멈출지"입니다. 일시적 노이즈를 견디려면 2~3으로 두되, 치명적 오류는 `error` 메트릭처럼 별도 조건으로 빠르게 잡습니다.
- Abort되면 Rollout은 트래픽을 stable로 되돌리고 카나리를 축소합니다.

**Argo Rollouts v1.11.0**(2026-12-09)의 변경점 중 운영에 영향이 있는 것을 정리합니다.

- **BREAKING — Web metric provider의 빈 본문·비JSON 처리 변경** — 이전에는 응답이 비어 있거나 JSON이 아니면 조건을 무시하고 항상 `Successful`로 처리했습니다. v1.11.0부터는 이런 응답에도 `successCondition`·`failureCondition`을 평가합니다. 이 동작에 의존하던 `AnalysisTemplate`은 업데이트가 필요합니다.
- **BREAKING — 대시보드 127.0.0.1 바인딩** — `kubectl argo rollouts dashboard`와 번들된 대시보드 Deployment가 기본으로 `127.0.0.1`에만 바인딩합니다. Service로 노출하려면 `--address 0.0.0.0`을 명시해야 합니다.
- **지표 Provider 확장** — Prometheus의 기본 인증(basic auth)과 Google Managed Prometheus 인증, New Relic 메트릭별 accountId 재정의가 추가됐습니다.
- **가중치·Abort 관련 수정** — `maxTrafficWeight` 1 미만 거부(#4924), 큰 `maxTrafficWeight`의 int32 오버플로 방지(#4923), Abort 시 canary를 줄이기 전에 트래픽을 stable로 먼저 옮기는 수정(#4900), Blue-Green으로 전환할 때 canary 가중치를 정리하는 수정(#4223)이 들어갔습니다.

(`AnalysisTemplate` 안에서 다른 `AnalysisTemplate`을 참조하는 합성은 2024년 v1.7 시점에 들어온 기능이라 v1.11.0 변경점이 아닙니다.)

## 4. 롤백이 깨지는 진짜 이유 — DB 스키마 호환성과 Expand-Contract

### 4.1 카나리 5%가 전체 장애가 되는 순간

카나리든 블루그린이든 업데이트 창에는 **N 버전과 N+1 버전이 같은 DB를 동시에 바라봅니다.** 플래그를 꺼서 신기능을 숨겼다 해도 구버전과 신버전은 같은 테이블·컬럼·캐시 직렬화 형식을 공유합니다. 여기서 새 버전이 구 버전과 호환되지 않는 변경을 했다면 Abort해도 구 버전이 읽거나 쓰지 못합니다.

대표적인 경우가 다음과 같습니다.

- 컬럼을 즉시 삭제하거나 이름을 바꿈 — 구 코드의 SELECT·INSERT가 실패합니다.
- `NOT NULL` 제약을 기본값 없이 바로 추가 — 구 코드가 그 컬럼을 빼고 INSERT하다 실패합니다.
- 타입·길이 변경, enum 값 변경 — 구 코드의 파서가 깨집니다.
- Redis·JSON 직렬화 스키마 변경 — 구 파드와 신 파드가 서로의 캐시를 읽지 못합니다.
- 이벤트 스키마의 필수 필드 추가 — 구 컨슈머가 역직렬화에 실패합니다.

그래서 점진적 배포는 애플리케이션 배포 전략이기 전에 **스키마 호환성 전략**입니다. [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/)에서 다룬 락 안전한 DDL과 Expand-Contract 4단계를 배포 순서에 붙여야 합니다.

### 4.2 Expand-Contract 4단계

| 단계 | 하는 일 | 그 시점의 호환성 |
|---|---|---|
| 1. Expand | 새 컬럼(nullable) 또는 새 테이블을 추가 | 구 코드는 새 컬럼을 무시하고 정상 동작 |
| 2. Dual Write + Backfill | 신 코드가 구·신 구조에 함께 쓰고, 기존 데이터를 채움 | 구 코드는 옛 컬럼만 읽어도 정상 |
| 3. Switch Read | 읽기를 새 컬럼으로 전환 — 플래그 뒤에서 | 신 코드가 구 코드보다 먼저 배포·검증 |
| 4. Contract | 구 코드가 모두 떠난 뒤 옛 컬럼·제약 제거 | 구 버전이 없으므로 안전 |

```mermaid
flowchart TD
  E1["1. Expand<br/>새 컬럼 nullable 추가 · 이중 쓰기 준비"] --> E2["2. Dual Write + Backfill<br/>구·신 코드가 모두 읽을 수 있는 상태"]
  E2 --> E3["3. Switch Read<br/>새 컬럼 읽기로 전환 · 플래그 뒤에서"]
  E3 --> E4["4. Contract<br/>구 코드 제거 후 옛 컬럼 DROP"]
  E4 --> C["플래그 정리 · 만료일 도래"]
  E2 -.->|"롤백"| E1
  E3 -.->|"롤백 · 플래그 off"| E2
```

핵심은 **Contract를 Switch Read와 같은 릴리스에 하지 않는 것**입니다. Switch Read는 플래그 하나로 되돌릴 수 있지만, 이미 DROP한 컬럼은 되돌릴 수 없습니다. 옛 컬럼 삭제는 구 버전 파드가 모두 종료되고 롤백 창이 지난 뒤 별도 릴리스로 합니다. Expand와 Contract 사이의 기간은 롤백 창보다 길어야 합니다.

### 4.3 플래그 off는 데이터를 되돌리지 않는다

플래그를 꺼서 새 코드 경로를 막아도 **이미 실행된 부작용**은 사라지지 않습니다. 신 코드가 새 컬럼에 쓴 값, 이미 발행한 이벤트, 바꿔 둔 캐시와 검색 색인, 외부 결제·알림은 그대로 남습니다. 그래서 플래그마다 롤백 절차를 사전에 정해 둡니다.

- 롤백 시 신 코드가 쓰던 데이터를 구 코드가 무시할 수 있는지(위 Expand 상태) 확인합니다.
- 외부로 나간 요청은 멱등성 키로 재시도·중복을 막고([API 멱등성 키 실무 설계](/posts/idempotency-key-design/)), 이벤트는 Outbox·보상 경로로 정리합니다([Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)).
- 캐시·직렬화 스키마가 바뀌었다면 롤백 시 TTL 만료나 명시적 무효화가 필요합니다([Redis 캐시 실무 설계](/posts/redis-cache-design/)).
- "플래그를 끄면 원래대로"라는 문장은 코드 경로에만 참입니다. 데이터에는 별도의 되돌리기 설계가 필요합니다.

## 5. 플래그 기술 부채 거버넌스

### 5.1 플래그는 공짜가 아니다 — 브랜치가 아니라 부채다

플래그 하나는 `if/else` 하나가 아닙니다. 평가 지점마다 분기가 생기고, 구 경로와 신 경로를 함께 테스트해야 하며, 중첩 플래그가 N개면 조합은 2^N으로 늘어납니다. 출시가 끝난 플래그를 남겨 두면 새 코드가 옛 경로를 계속 유지해야 하고, 테스트는 실제로 쓰지 않는 조합까지 다루게 됩니다.

오래된 코드와 플래그를 방치한 대가는 실제 사고로 남아 있습니다. 2012년 8월 1일 **Knight Capital**은 주문 라우터 SMARS에 새 코드를 배포하면서 8대 서버 중 1대에 복사하지 못했습니다. 새 코드는 예전에 "Power Peg" 기능을 켜던 플래그를 재활용했는데, 복사되지 않은 그 서버에는 2003년부터 쓰지 않던 Power Peg 코드가 그대로 남아 있었습니다. 그 결과 45분 동안 212건의 주문이 400만 건이 넘는 체결로 번져 3억 9,700만 주를 거래했고, SEC는 손실을 4억 6,000만 달러 이상으로 집계했습니다(사고 직후 보도는 4억 4,000만 달러). 쓰지 않는 코드와 재활용한 플래그, 불완전한 배포 확인이 겹친 사고입니다. 플래그를 정리하는 일은 미관 문제가 아니라 위험 관리입니다.

### 5.2 메타데이터를 강제한다 — 소유자·만료일·티켓

플래그를 만들 때 다음 메타데이터를 반드시 남깁니다. OpenFeature Provider(flagd 등)의 플래그 정의 metadata나 코드 옆 상수·주석, 플래그 관리 도구의 속성으로 둘 수 있습니다.

| 항목 | 예 | 왜 필요한가 |
|---|---|---|
| 소유자 | `checkout-team` | 방치됐을 때 누구에게 물을지 정해진다 |
| 유형 | `release` / `experiment` / `ops` / `permission` | 저장소·정리 방식을 결정한다 |
| 만료일 | `2027-01-15` | 100% 롤아웃 후 정리 기한을 미리 약속한다 |
| 추적 이슈 | `CHECKOUT-1234` | 정리 PR과 이슈를 연결한다 |
| 기본값 | `false` | 플래그 시스템 장애 시 동작을 문서화한다 |
| 정리 계획 | `2월 릴리스에서 구 경로 삭제` | 만료일 전에 작업을 예약한다 |

CI 린트로 새 플래그에 메타데이터가 없으면 빌드를 실패시키고, Release Toggle은 `expires_at`이 30일 이내인지 검사합니다. Permission·Ops Toggle은 만료일 대신 연 1회 검토 일정과 런북을 요구합니다.

### 5.3 100% 롤아웃 후 N일 — 탐지와 자동 정리 PR

정리할 플래그를 사람이 기억으로 찾게 두면 아무도 찾지 않습니다. 평가 텔레메트리와 플래그 설정 파일을 CI가 읽게 합니다.

- **텔레메트리 기반 탐지** — `reason`·`variant` 지표에서 일정 기간 동안 모든 평가가 동일한 variant(예: 100% `true`)로 나오는 Release 플래그를 찾습니다. "100% 롤아웃 후 N일 경과" 목록을 만들고, 소유자에게 알림을 보냅니다.
- **설정 파일 스캔** — flagd처럼 플래그 정의가 파일·Git에 있다면 CI가 설정을 읽어 만료일이 지났거나 `defaultVariant`만 남은 플래그를 찾습니다.
- **자동 정리 PR** — 조건을 만족한 Release·Experiment 플래그에 대해 분기·구 경로·플래그 정의를 함께 제거하는 PR을 CI가 자동으로 열게 합니다. 사람은 리뷰와 머지만 합니다.
- **만료 플래그 참조 차단** — 만료일이 지난 플래그 키를 새 코드가 참조하면 빌드를 실패시켜 부채를 늘리지 못하게 합니다.
- **노령 플래그 대시보드** — 전체 플래그 수, 가장 오래된 플래그의 나이, 유형별 분포를 지표로 보고 임계치를 넘으면 알림을 띄웁니다. Ops 킬 스위치는 자동 삭제 대상에서 빼되 소유자·런북·검토 주기를 문서화합니다.

### 5.4 테스트 매트릭스 — 2^N을 줄이는 규칙

- **중첩 플래그를 금지합니다.** 플래그 A 안에서 플래그 B를 보지 않게 합니다. 기능을 조합해야 하면 하나의 플래그에 여러 variant를 두거나, 두 단계 릴리스로 나눕니다.
- **핵심 경로는 양쪽 상태를 테스트합니다.** 새 코드 경로의 통합 테스트는 플래그를 켠 상태로, 기존 경로는 끈 상태로 최소 한 번 실행합니다. 플래그 평가 자체는 Provider를 테스트용으로 교체하거나 평가 결과를 주입해 단위 테스트로 분리합니다.
- **정리 전까지 구 경로도 계약 테스트 대상입니다.** 100% 롤아웃 전에는 구 코드가 기본 동작이므로, 신 경로만 테스트하고 구 경로를 깨뜨리는 변경은 카나리 이전 단계에서 걸러야 합니다. 테스트 전략 전반은 [Spring Boot 테스트 실무 전략](/posts/spring-boot-testing-strategy/)을 참고합니다.

## 6. 마무리 — 도입 전 체크리스트

- **유형을 먼저 정한다** — Release·Experiment·Ops·Permission 중 무엇인지 정하고, 수명과 동적성에 맞춰 저장소(CI/CD vs 설정 관리·DB)와 정리 방식을 나눕니다.
- **OpenFeature SDK는 1.23.0, flagd Provider는 0.15.0 기준** — 기동 시 `setProviderAndWait(...)`로 Provider 준비를 확인하고, 기본값이 장애 시 올바른 동작인지(Release는 이전 동작, 킬 스위치는 fail-open) 점검합니다.
- **평가는 예외를 던지지 않는다(Spec 1.4.10)** — `getBooleanDetails`의 `reason`·`errorCode`를 남기고, 클라이언트 평가 경로에서는 로그를 쓰지 않습니다(1.4.11).
- **Hook `finallyAfter`에서 지표를 기록한다** — 플래그 키·variant·reason·errorCode만 태그로 쓰고 targetingKey는 넣지 않습니다. OTel 속성명은 SDK마다 다르므로(#373) 실제 방출 속성을 확인하거나 커스텀 Hook으로 표준 이름을 기록합니다.
- **Argo Rollouts v1.11.0** — 기본 카나리는 파드 비율 근사(`maxSurge`·`maxUnavailable` 25%), 1% 단위는 Gateway API 플러그인 v0.18.0과 `maxTrafficWeight`를 씁니다. v0.17.0 이후 `maxTrafficWeight` 100 초과 시 `setWeight` 해석이 달라집니다.
- **AnalysisTemplate은 최소 표본을 포함해 판정한다** — 에러율·p99 레이턴시와 `failureLimit`, 최소 요청량 조건을 함께 둡니다. v1.11.0에서 Web metric provider의 빈 본문·비JSON 처리와 대시보드 127.0.0.1 바인딩이 바뀌었으니 템플릿과 배포 설정을 확인합니다.
- **스키마는 Expand-Contract로 N/N+1 호환** — Switch Read와 Contract를 같은 릴리스에 하지 않습니다. 플래그 off는 코드 경로만 되돌리므로 데이터·이벤트·캐시의 되돌리기 절차를 따로 둡니다.
- **플래그에 소유자·만료일·이슈·기본값을 남기고** — 100% 롤아웃 후 N일 지난 Release 플래그는 CI가 정리 PR을 열게 합니다. 중첩 플래그는 금지하고, 핵심 경로는 플래그 양쪽 상태를 테스트합니다.

피처 플래그와 점진적 배포는 "빠르게 배포하는 기술"이라기보다 **배포와 릴리스를 분리하고, 되돌리기를 설계하는 기술**입니다. 플래그의 수명을 정하고, 평가 실패 시의 기본값을 정하고, 스키마를 N/N+1 호환으로 유지하고, 출시가 끝난 플래그를 지우는 일 — 이 네 가지가 갖춰질 때 카나리 5%와 Abort 버튼은 비로소 안전한 장치가 됩니다.

함께 보면 좋은 글: [쿠버네티스 Gateway API 실무 설계](/posts/kubernetes-gateway-api-design/), [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/), [쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/), [무중단 스키마 마이그레이션 실무](/posts/zero-downtime-schema-migration/), [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/), [구조화 로깅과 메트릭 실무 설계](/posts/structured-logging-and-metrics-design/), [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/), [Spring Boot 테스트 실무 전략](/posts/spring-boot-testing-strategy/), [API 멱등성 키 실무 설계](/posts/idempotency-key-design/), [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/).
