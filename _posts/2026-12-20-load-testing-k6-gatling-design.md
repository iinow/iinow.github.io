---
layout: post
title: "부하 테스트 실무 설계 — k6·Gatling 비교, Open vs Closed 모델, Coordinated Omission과 병목 진단까지"
summary: "k6 v2.4.0과 Gatling 3.17.0 기준으로 Open·Closed·Hybrid 모델, Coordinated Omission, SLO와 임계값 설계, 병목 진단과 CI 자동화까지 부하 테스트 실무 설계를 정리합니다."
image: /img/og/load-testing-k6-gatling-design.png
image_alt: "부하 테스트 실무 설계 — k6·Gatling 비교, Open vs Closed 모델, Coordinated Omission과 병목 진단까지"
category: 개발
lang: ko
ref: load-testing-k6-gatling-design
---

<dl class="facts">
  <div><dt>k6</dt><dd>v2.4.0</dd></div>
  <div><dt>Gatling</dt><dd>3.17.0</dd></div>
  <div><dt>권장 모델</dt><dd>Open</dd></div>
  <div><dt>SLO 기준</dt><dd>p95·p99</dd></div>
</dl>

## 부하 테스트가 거짓말하는 이유

좋은 부하 테스트 결과는 "초당 몇 건을 처리했다"가 아니라, **어떤 조건에서 어떤 지연이 생겼고 그것이 사용자 SLO 안에 들어오는가**를 말해 줍니다. 그런데 많은 팀이 도구부터 고르고 스크립트를 돌린 뒤 "p99 80ms, 아주 좋다"는 요약을 보고 배포합니다. 트래픽이 몰린 날 실제 사용자 응답은 8초가 되는데도요. 이런 착시의 상당 부분은 도구 버그가 아니라 **측정 모델의 선택**에서 생깁니다.

이 글은 2026년 12월 기준 최신 기준선인 **Grafana k6 v2.4.0**(2026-11-12)과 **Gatling 3.17.0**(2026-12-15)을 축으로, 부하 테스트가 거짓말하는 구조부터 스크립트 작성, 관측, CI/CD 자동화까지 여섯 부분으로 정리합니다.

1. 부하 테스트가 거짓말하는 이유 — Coordinated Omission과 Open·Closed·Hybrid 모델
2. 테스트 유형 6종과 SLO 설계
3. Grafana k6 v2.4.0 실무 스크립트
4. Gatling 3.17·3.16 — Java SDK와 k6 비교
5. 메트릭 관측과 병목 진단
6. CI/CD 자동화와 프로덕션 직전 체크리스트

타임아웃과 커넥션 풀 사이징은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/), 재시도 폭풍과 장애 전파는 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)에서 다룬 원칙을 그대로 적용합니다.

## 1. 부하 테스트가 거짓말하는 이유 — Coordinated Omission과 Open·Closed·Hybrid

### 1.1 Closed 모델은 느린 구간을 통째로 지운다

대부분의 초보 부하 테스트는 **Closed 모델**입니다. 가상 사용자(VU) 10명이 각자 요청 하나를 보내고, **응답이 돌아와야** 다음 요청을 보냅니다. 동시에 요청을 보내는 수가 고정됩니다.

이 모델에서는 서버가 멈추면 부하 발생기도 **멈춥니다**. 100 RPS를 의도한 테스트에서 응답 시간이 100ms라면 10명으로 충분합니다. 그런데 서버가 5초 동안 완전히 멈추면 어떻게 될까요.

- 10명이 각자 요청을 보내고 5초를 기다립니다. 기록되는 샘플은 **5초짜리 10개**뿐입니다.
- 정상 운영이라면 그 5초 동안 도착했어야 할 요청은 500건입니다. 이 500건은 아예 **전송되지 않아** 측정에서 빠집니다.
- 60초 테스트(총 6,000여 요청) 기준으로 5초 정지의 영향은 약 0.16%로, p99는 100ms대에 머물고 p99.9에서야 5초가 드러납니다.

이것이 Gil Tene이 이름 붙인 **Coordinated Omission(조율된 누락)**입니다. 측정 도구가 서버의 지연에 맞춰 도착률을 줄여 버리기 때문에, 느린 구간이 길수록 표본에서 차지하는 비중이 작아집니다. 서버가 10초 멈추면 오히려 p99는 더 좋아 보이는 역설까지 생깁니다.

해결책은 두 가지입니다. 첫째는 **Open 모델**로 부하를 보내 도착 시각을 응답과 분리하는 것(1.2절). 둘째는 이미 수집한 샘플을 보정하는 것으로, HdrHistogram은 실제 소요 시간 `endOfOperation - intendedStart`를 `recordValue()`로 기록하고, 누락된 요청을 메우려면 `recordValueWithExpectedInterval(value, expectedInterval)`로 예상 도착 간격만큼의 표본을 함께 채워 넣습니다. k6나 Gatling은 Open 모델 실행기를 제공하므로 도구 수준에서 누락 자체를 없앨 수 있습니다.

### 1.2 Open 모델은 도착률을 약속한다

**Open 모델**은 서버 상태와 무관하게 "초당 N건"을 도착시킵니다. 서버가 느려지면 요청이 줄어드는 대신, 진행 중인 요청이 쌓이고 지연과 실패가 그대로 기록됩니다. 실제 사용자 트래픽에 가깝습니다.

도착률과 동시 요청 수의 관계는 리틀의 법칙으로 계산합니다.

```
동시 요청 수 = 도착률(RPS) × 평균 응답 시간(초)
```

예를 들어 300 RPS에서 p95 응답 시간이 800ms라면 정상 상태 동시 요청은 300 × 0.8 = 240개입니다. 서버가 느려져 응답 시간이 3초가 되면 같은 300 RPS를 유지하는 데 동시 요청 900개가 필요합니다. Open 모델은 이 늘어난 동시성을 감당하도록 VU 풀을 미리 넉넉히 잡아야 합니다. 풀이 부족하면 요청을 보내지 못하고 **dropped iterations**가 쌓입니다(3.4절).

### 1.3 Hybrid 모델 — 사용자 여정은 응답 후 다음 단계

실제 사용자는 로그인 → 상품 조회 → 장바구니 → 결제처럼 여러 요청을 순서대로 보냅니다. 도착(새 사용자 로그인)은 Open이어야 하지만, 한 사용자의 다음 단계는 앞 응답이 끝나야 진행됩니다. 이렇게 **도착은 Open, 개별 사용자 스텝은 응답 후 진행**하는 것이 Hybrid 모델입니다.

k6에서는 Open 실행기(`ramping-arrival-rate`)의 한 iteration 안에 여러 HTTP 호출을 순서대로 넣으면 자연스럽게 Hybrid가 됩니다. Gatling에서는 Open 프로필의 시나리오 하나와 Closed 프로필 시나리오를 **별도로** 정의할 수 있고, 두 집단이 데이터를 주고받아야 하면 3.16의 shared queues를 씁니다.

### 1.4 측정 모델 선택

```mermaid
flowchart TD
  A["트래픽의 도착 패턴을 알고 있는가?"] -->|"예, 초당 도착률을 안다"| B["요청 하나의 지연만 측정하는가?"]
  A -->|"아니오, 동시 사용자 수로만 안다"| C["동시 사용자 수가 실제 제한 요소인가? (작업자 풀, 콜센터)"]
  B -->|"예"| D["Open 모델 (constant/ramping-arrival-rate)"]
  B -->|"아니오, 여러 단계의 사용자 여정"| E["Hybrid 모델 (Open 도착 + 응답 후 다음 스텝)"]
  C -->|"예"| F["Closed 모델 (constant/ramping-vus)"]
  C -->|"아니오, 대부분 공개 API"| D
```

| 모델 | 제어하는 것 | 서버 정지 시 기록 | 대표 실행기 | 맞는 경우 |
|---|---|---|---|---|
| Closed | 동시 VU 수 | 누락(지연이 작게 왜곡) | k6 `constant-vus`·`ramping-vus`, Gatling `injectClosed` | 고정된 작업자 풀, 내부 배치 호출 |
| Open | 초당 도착 수 | 그대로 기록 | k6 `constant-arrival-rate`·`ramping-arrival-rate`, Gatling `injectOpen` | 공개 API, 트래픽 예측이 있는 서비스 |
| Hybrid | 도착(Open) + 스텝(순차) | 여정 지연으로 기록 | k6 Open 실행기의 다단계 iteration, Gatling Open 시나리오 + 그룹 | 로그인·주문 같은 멀티스텝 사용자 여정 |

## 2. 테스트 유형 6종과 SLO 설계

### 2.1 테스트 유형 6종

| 유형 | 목적 | 부하 패턴 | 종료·통과 기준 | 도구 매핑 예 |
|---|---|---|---|---|
| Smoke | 스크립트·환경·인증이 동작하는지 확인 | 1~5 VU, 1~2분 | 에러 0, 모든 check 통과 | k6 `constant-vus` 소량, Gatling `atOnceUsers(2)` |
| Load | 목표 트래픽에서 SLO를 만족하는지 | 예상 피크의 100%, 30~60분 | p95·p99, 에러율, 처리량 SLO 통과 | k6 `ramping-arrival-rate` + 유지 구간 |
| Stress | 한계와 열화 양상 확인 | 목표의 150~300%까지 계단식 증가 | 어느 지점에서 SLO가 깨지고 어떻게 회복·붕괴하는지 | 계단식 arrival-rate, Gatling `incrementUsersPerSec` |
| Soak(Endurance) | 장시간 운영 시 누수·자원 고갈 확인 | 목표의 70~80%, 2~24시간 | 지연 추세 평탄, 메모리·커넥션·GC 정상 | 낮은 arrival-rate 장시간 |
| Spike | 순간 급증에 대한 대응 | 수초 내 3~10배 급증 후 복귀 | 급증 중 5xx·타임아웃 한도, 복귀 시간 | k6 `ramping-arrival-rate` 짧은 stage, Gatling `stressPeakUsers` |
| Breakpoint | 시스템의 최대 처리량 파악 | 완만한 지속 증가, 중단 기준까지 | 처리량이 더 늘지 않거나 에러가 급증하는 무릎 지점 | 장시간 ramp, `abortOnFail`로 보호 |

부하 테스트는 대개 **Smoke → Load → Stress → Soak → Spike** 순으로 확장합니다. Breakpoint는 용량 계획(예: [Kubernetes 오토스케일링 실무 설계](/posts/k8s-autoscaling-hpa-keda-karpenter-design/)의 HPA 목표치)을 정할 때 따로 돌립니다.

### 2.2 SLO를 테스트 통과 기준으로 바꾸기

SLO는 문장이 아니라 **숫자와 집계 방식**으로 적어야 합니다.

- **지연**: p95, p99를 주 기준으로 하고, 평균은 참고용으로만 봅니다. 사용자 경험은 꼬리에서 무너지기 때문입니다. p99.9와 최대값은 Open 모델에서 정지·재시작 같은 드문 사건을 잡아 줍니다.
- **에러율**: HTTP 5xx·네트워크 오류 비율. 429(속도 제한)는 의도된 동작이면 별도 지표로 분리합니다([API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/)).
- **처리량**: 목표 RPS를 실제로 달성했는지(`http_reqs` count/rate)와 **버린 요청 수**(`dropped_iterations`)를 함께 봅니다.
- **생존 시간**: Soak에서는 마지막 10분의 p95가 첫 10분보다 유의하게 나빠지지 않았는지 비교합니다.

SLO는 테스트의 **통과/실패를 자동으로 판정하는 임계값**으로 연결해야 합니다. k6는 `thresholds`, Gatling은 3.17부터 `slos(...)`가 그 역할을 합니다. 임계값이 실패하면 CI가 실패해야 부하 테스트가 문서가 아니라 품질 게이트가 됩니다.

### 2.3 테스트 데이터와 환경

- **데이터 준비**: 로그인 계정, 상품·재고, 멱등성 키처럼 테스트가 쓰는 데이터를 미리 시드하고 매번 같은 조건으로 되돌립니다. 캐시 상태도 테스트 조건의 일부입니다([Redis 캐시 실무 설계](/posts/redis-cache-design/)).
- **트래픽 모델**: 프로덕션 지표에서 URL·메서드 비율, think time, 세션 길이 분포를 뽑아 시나리오에 반영합니다.
- **격리**: 가능하면 프로덕션과 같은 사양의 스테이징에서 돌립니다. 불가피하게 공유 환경이면 부하 시간대를 알리고, 쓰기 요청을 격리합니다.
- **Warm-up**: JIT 컴파일, 커넥션 풀, 캐시가 채워지기 전 구간은 측정에서 뺍니다. JVM 기반 서비스라면 [JVM 메모리와 GC 실무 튜닝](/posts/jvm-gc-memory-tuning-design/)의 지표를 함께 봅니다.

### 2.4 부하 테스트 실행 흐름

```mermaid
sequenceDiagram
  participant CI as CI 러너
  participant G as 부하 생성기
  participant S as 대상 서비스
  participant M as 메트릭 저장소
  CI->>G: Smoke 실행, 스크립트와 인증 확인
  G->>S: 소량 요청
  S-->>G: 정상 응답
  CI->>G: Load 실행, 목표 도착률로 증가 후 유지
  loop 측정 구간
    G->>S: 초당 N건 도착
    S-->>G: 응답과 지연 기록
    G->>M: k6 또는 OpenTelemetry 메트릭 전송
  end
  Note over CI,G: 임계값 실패 시 종료 코드로 CI 실패 처리
  CI->>G: Stress와 Spike로 한계 확인
```

## 3. Grafana k6 v2.4.0 실무 스크립트

### 3.1 k6 v2.4.0 기준선

**Grafana k6 v2.4.0**은 2026-11-12에 릴리스되었고, v2.3.0(2026-09-21) 이후 다음을 담았습니다.

- **실행 계층 트레이싱(실험적)**: `--features=native-tracing --traces-output=otel=http://localhost:4318`으로 `k6.run → scenario → vu → iteration` 스팬을 OpenTelemetry로 내보냅니다. 브라우저 스팬도 해당 iteration 아래에 붙습니다.
- **WebCrypto Ed25519·X25519**: 서명·검증과 키 교환을 WebCrypto API로 생성·가져오기·내보내기(JWK 포함)까지 지원합니다.
- **디버그 로그 인증 헤더 마스킹**: `--http-debug-redact`(또는 `K6_HTTP_DEBUG_REDACT`)로 `Authorization`, `Cookie`, `X-API-Key` 같은 헤더와 gRPC 메타데이터를 가립니다. 기본은 꺼져 있고, URL 쿼리·본문은 가리지 않습니다.
- **구조화된 gRPC 에러**: `grpc-status-details-bin`의 상세가 `response.error.details`로 노출되어 필드 검증 오류·재시도 정보를 스크립트에서 검사할 수 있습니다.
- **HTTP QUERY 메서드**: `http.query(url, body, params)` 편의 함수가 추가되었습니다.
- **출력 deprecation**: 내장 `influxdb`와 `experimental-prometheus-rw` 출력이 **k6 v3에서 제거 예정**으로 deprecate되었고, 실행 시 경고를 찍습니다. 공식 권장은 **`opentelemetry` 메트릭 출력**으로 옮기는 것입니다.
- 업그레이드 시 `browser_data_received`가 Chrome DevTools의 인코딩된 전송 크기를 쓰게 되어 압축 응답에서 값이 달라질 수 있으니 임계값을 다시 확인합니다.

참고로 k6는 1.x 유지보수 라인(1.8.3, 2026-11-13)과 2.x 최신 라인을 병행 배포합니다. 새 프로젝트 기준선은 2.4.0입니다.

### 3.2 실행기 두 세계 — Open과 Closed

| 구분 | 실행기 | 주요 옵션 | 특징 |
|---|---|---|---|
| Open | `constant-arrival-rate` | `rate`, `timeUnit`, `duration`, `preAllocatedVUs`, `maxVUs` | 일정한 iteration 도착률 |
| Open | `ramping-arrival-rate` | `startRate`, `timeUnit`, `stages[{target,duration}]`, `preAllocatedVUs`, `maxVUs` | 도착률을 단계적으로 변경 |
| Closed | `constant-vus` | `vus`, `duration` | 고정 VU 수 |
| Closed | `ramping-vus` | `stages[{target,duration}]`, `startVUs` | VU 수를 단계적으로 변경 |
| Closed | `shared-iterations`, `per-vu-iterations` | `iterations`, `maxDuration` | 정해진 횟수만 실행 |

- Open 실행기에서 한 iteration은 여러 HTTP 요청을 순서대로 포함할 수 있습니다. 도착은 일정 간격, 스텝은 응답 후 진행이므로 1.3절의 Hybrid를 그대로 구현합니다.
- v2.0에서 `externally-controlled` 실행기는 제거되었으니 외부에서 VU를 조절하던 스크립트는 마이그레이션이 필요합니다.
- `preAllocatedVUs`는 시작 시 미리 붙잡아 두는 VU, `maxVUs`는 필요할 때 늘릴 수 있는 상한입니다. Little's law로 `목표 RPS × p95 응답(초)`를 계산해 여유 1.5~3배를 잡습니다.

### 3.3 실무 스크립트 — 주문 API

```javascript
import http from 'k6/http';
import { check } from 'k6';
import { Trend, Rate } from 'k6/metrics';

const loginDuration = new Trend('login_duration', true);
const orderCreated = new Rate('order_created');

export const options = {
  scenarios: {
    // Open 모델: 초당 도착률을 20 -> 300으로 올린 뒤 10분 유지
    orders: {
      executor: 'ramping-arrival-rate',
      startRate: 20,
      timeUnit: '1s',
      preAllocatedVUs: 120,      // 300 RPS x 0.4초 정도의 여유
      maxVUs: 600,               // 지연이 늘면 최대 2배 응답 시간까지 흡수
      stages: [
        { target: 100, duration: '2m' },
        { target: 300, duration: '3m' },
        { target: 300, duration: '10m' },
        { target: 0, duration: '1m' },
      ],
    },
  },
  thresholds: {
    // 같은 메트릭에 여러 조건은 반드시 배열 하나로 묶는다
    http_req_duration: [
      { threshold: 'p(95)<800', abortOnFail: true, delayAbortEval: '30s' },
      { threshold: 'p(99)<2000' },
    ],
    'http_req_duration{name:POST /orders}': ['p(95)<1200'],
    http_req_failed: ['rate<0.01'],
    checks: ['rate>0.99'],
    dropped_iterations: ['count<30'],
  },
};

export default function () {
  const base = __ENV.BASE_URL;
  const login = http.post(`${base}/auth/login`, JSON.stringify({
    email: __ENV.TEST_EMAIL, password: __ENV.TEST_PASSWORD,
  }), { headers: { 'Content-Type': 'application/json' }, tags: { name: 'POST /auth/login' } });
  loginDuration.add(login.timings.duration);
  check(login, { 'login 200': (r) => r.status === 200 });
  if (login.status !== 200) return;

  const token = login.json('accessToken');
  const res = http.post(`${base}/orders`, JSON.stringify({
    sku: 'SKU-1001', qty: 1, idempotencyKey: `${__VU}-${__ITER}`,
  }), {
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    tags: { name: 'POST /orders' },
  });
  const ok = check(res, { 'order 201': (r) => r.status === 201 });
  orderCreated.add(ok);
}
```

- `tags: { name: ... }`로 요청 이름을 고정하면 `http_req_duration{name:POST /orders}`처럼 엔드포인트별 임계값을 걸 수 있습니다. 경로 파라미터가 들어가는 URL은 태그 이름을 반드시 고정하세요. 라벨 카디널리티가 폭발합니다.
- `abortOnFail: true`만 켜면 첫 표본 몇 개로 테스트가 바로 중단될 수 있습니다. `delayAbortEval: '30s'`처럼 초반 데이터가 쌓일 시간을 줍니다. Grafana Cloud k6에서는 임계값이 60초마다 평가되므로 중단이 최대 60초 늦어질 수 있습니다.
- `http_req_failed`는 기본적으로 200~399 밖의 응답과 네트워크 오류를 실패로 셉니다. 409처럼 정상 업무 응답을 예외 처리하려면 `responseCallback`으로 직접 판정하거나 별도 Rate 메트릭을 만듭니다.
- 같은 메트릭 키를 객체에 두 번 쓰면 자바스크립트 객체 특성상 **뒤의 것만 남고 앞의 것은 조용히 무시**됩니다. 위처럼 배열로 묶어야 합니다.

### 3.4 dropped_iterations와 abort

`dropped_iterations`는 Open 실행기가 "지금 보내야 할 iteration"을 보낼 여유 VU가 없어 버린 횟수입니다. k6 공식 문서에 따르면 두 가지 원인이 있습니다.

1. **설정 부족**: 테스트 시작부터 발생하면 `preAllocatedVUs`·`maxVUs`가 작습니다.
2. **SUT 열화**: 중반부터 증가하면 응답이 느려져 VU가 붙잡히고 있다는 뜻입니다. 즉 **장애를 알려 주는 지표**입니다.

임계값으로 상한을 정해야 합니다(`dropped_iterations: ['count<30']`). 다만 Prometheus remote write에서는 drop이 0건일 때 `k6_dropped_iterations_total` 시계열이 아예 전송되지 않는 알려진 이슈(grafana/k6#5455, 2026-08 현재 오픈)가 있으니 대시보드에서 "값 없음"을 0으로 해석하거나, `absence()`·default 0 처리를 해 두세요.

```mermaid
flowchart TD
  A["ramping-arrival-rate 스케줄러"] -->|"stage 목표 도착률 계산"| B["도착 시각에 iteration 시작 요청"]
  B --> C{"사용 가능한 VU가 있는가?"}
  C -->|"예"| D["iteration 실행: 여러 HTTP 요청을 순서대로"]
  D -->|"응답 완료"| E["VU 반환, 지연과 check 기록"]
  E --> B
  C -->|"아니오, maxVUs도 소진"| F["dropped_iterations 증가"]
  F --> G{"초반부터인가?"}
  G -->|"예"| H["preAllocatedVUs 및 maxVUs 증설"]
  G -->|"아니오, 중반부터 증가"| I["SUT 병목 조사: 풀 고갈, GC, CPU 스로틀링"]
```

## 4. Gatling 3.17·3.16 — Java SDK와 k6 비교

### 4.1 3.16.0에서 3.17.0까지

- **Gatling 3.16.0**(2026-09-29)은 가상 사용자 간 통신을 위한 **shared queues**(`sharedQueue("name").put/take/poll/size`, `take`는 `timeout` 지정 가능), JVM용 **GraphQL SDK**(쿼리·뮤테이션, `data`/`errors`/`extensions` 체크, 오류 정책, APQ, WebSocket 구독), 단일 PKCS#12에서 VU별 클라이언트 인증서를 쓰는 **mTLS 개선**, `setInSession`, 순환 카운터, `postCheck`, `randomString`·`randomOneOf` EL 함수를 추가했습니다. 3.16.1 패치는 2026-11-16입니다.
- **Gatling 3.17.0**(2026-12-15)은 **SLO가 assertion을 대체**합니다. `setUp(...).slos(...)`로 지연·에러율·처리량 목표를 선언하고, 미달이면 실행이 실패합니다. 기존 `assertions`는 deprecated 상태로 계속 동작하지만 동등한 SLO로 평가되고 대체 코드를 로그로 알려 줍니다. 이 밖에 VU별 시퀀스 격리인 `perUser` 피더, 브라우저 `fetch`처럼 동작하는 CORS 지원(`enableCors`), RFC 9535를 따르는 JsonPath, `#{foo.default(bar)}` EL 함수가 들어왔습니다.
- **지원 환경**: JVM SDK는 Java·Kotlin·Scala, 64비트 OpenJDK LTS 11~25, Maven 3.6.3+ 또는 Gradle 7.6+. JavaScript/TypeScript SDK는 Node.js 24+ LTS와 npm 11+, 프로토콜은 HTTP만 지원합니다(GraphQL SDK도 JVM 전용).
- **라이선스**: 코어는 Apache 2.0이지만 기본 HTML 리포트 모듈은 비오픈소스 Highcharts 기반(`gatling-highcharts`)입니다. k6는 AGPL-3.0입니다. 사내 배포·임베딩 정책이 있다면 둘 다 확인해야 합니다.

### 4.2 주입 프로필 — Open과 Closed를 코드로 분리

Gatling은 모델 선택을 API 이름에 드러냅니다.

- **Open** `injectOpen(...)`: `nothingFor`, `atOnceUsers`, `rampUsers(...).during(...)`, `constantUsersPerSec(r).during(d)`(`.randomized()`로 간격 무작위), `rampUsersPerSec(r1).to(r2).during(d)`, `incrementUsersPerSec(...)`(계단식), `stressPeakUsers(n).during(d)`.
- **Closed** `injectClosed(...)`: `constantConcurrentUsers(n).during(d)`, `rampConcurrentUsers(n1).to(n2).during(d)`, `incrementConcurrentUsers(...)`.

한 시나리오의 주입 프로필에서 Open 단계와 Closed 단계를 섞을 수 없고, 섞으면 예외가 납니다. 사용자 여정 집단은 `injectOpen` 시나리오로, 고정 작업자 집단은 `injectClosed` 시나리오로 나눠 `setUp`에 함께 등록합니다. 두 집단이 id 같은 값을 주고받아야 하면 3.16의 shared queue가 그 다리 역할을 합니다.

```java
import io.gatling.javaapi.core.*;
import io.gatling.javaapi.http.*;

import static io.gatling.javaapi.core.CoreDsl.*;
import static io.gatling.javaapi.http.HttpDsl.*;

public class OrderSimulation extends Simulation {
  HttpProtocolBuilder httpProtocol = http.baseUrl("https://staging.example.com");

  ScenarioBuilder shoppers = scenario("shoppers")
      .exec(http("Login").post("/auth/login").body(StringBody("...")).asJson()
          .check(jmesPath("accessToken").saveAs("token")))
      .pause(1, 3)
      .exec(http("Create order").post("/orders").asJson()
          .body(StringBody("{\"sku\":\"SKU-1001\",\"qty\":1}"))
          .header("Authorization", session -> "Bearer " + session.getString("token"))
          .check(status().is(201)));

  {
    setUp(
        shoppers.injectOpen(
            rampUsersPerSec(20).to(300).during(180),
            constantUsersPerSec(300).during(600))
            .protocols(httpProtocol)
    ).slos(
        slo.requests().responseTime().percentile(95.0).lt(800.0),
        slo.requests().responseTime().percentile(99.0).lt(2000.0),
        slo.requests().errorRatio().lt(1.0)
    );
  }
}
```

- `slo.requests()`는 전체 요청, `slo.forEachRequest()`는 요청별, `slo.group("Checkout")`은 그룹 단위입니다. 측정값은 `responseTime()`, `errorRatio()`, `throughput()` 등이고 조건은 `lt`/`lte`/`between`으로 닫습니다. 응답 시간 통계는 `percentile(95.0)`, `mean()`, `max()`를 고릅니다.
- 3.17 이전 프로젝트는 `.assertions(global().responseTime().percentile(95.0).lt(800.0), ...)`를 쓰고 있었을 것입니다. 동작은 유지되지만 새로 쓰는 테스트는 SLO로 적고, CI 실패 조건은 동일하게 실행 종료 코드 1입니다.

### 4.3 k6 vs Gatling 선택 비교

| 항목 | Grafana k6 v2.4.0 | Gatling 3.17.0 |
|---|---|---|
| 스크립트 언어 | JavaScript(Go 엔진 내 Sobek) | Java·Kotlin·Scala JVM SDK, JS/TS SDK(Node 24+, HTTP 전용), GraphQL SDK(JVM) |
| Open 실행기 | `constant-arrival-rate`, `ramping-arrival-rate` | `injectOpen` |
| Closed 실행기 | `constant-vus`, `ramping-vus`, iteration 실행기 | `injectClosed` |
| 통과/실패 판정 | `thresholds`(긴 형식으로 `abortOnFail`) | `slos(...)`(3.17, assertion deprecated) |
| 리포트 | 텍스트 요약, `handleSummary()`, Grafana·OTel로 전송 | HTML 리포트(Highcharts 모듈), Graphite·InfluxDB·OTel |
| 확장 | xk6 확장, 브라우저 모듈, 클라우드 | Enterprise(분산 실행), Recorder, 상세 시나리오 DSL |
| 라이선스 | AGPL-3.0 | 코어 Apache 2.0, 기본 HTML 리포트 모듈은 별도 비OSS |
| 팀에 맞을 때 | JS/TS 친화, CI에 가볍게 붙이고 Grafana 스택 사용 | JVM 팀, 복잡한 사용자 여정과 HTML 리포트 선호 |

둘 다 Open·Closed를 명확히 제공하므로 도구 차이보다 **시나리오와 임계값의 품질**이 결과를 좌우합니다. 부하 생성기 자체의 병목은 두 도구 모두 같은 방식으로 나타납니다.

## 5. 메트릭 관측과 병목 진단

### 5.1 Prometheus remote write와 Native Histograms

k6에서 결과를 장기 보관·대시보드로 보내는 전통적인 방법은 `experimental-prometheus-rw` 출력입니다. v2.4.0에서 deprecate되었고 v3에서 사라질 예정이라 신규 구축은 `opentelemetry` 출력을 권장합니다. 기존 파이프라인을 유지한다면 다음 환경 변수를 정확히 알아 두세요.

| 변수 | 의미 | 주의점 |
|---|---|---|
| `K6_PROMETHEUS_RW_SERVER_URL` | remote write 엔드포인트 | Prometheus 2.x는 `--web.enable-remote-write-receiver` 필요 |
| `K6_PROMETHEUS_RW_TREND_STATS` | Trend를 변환할 통계(`p(95),p(99),min,max,avg,med`) | Native Histogram과 함께 쓰면 충돌 |
| `K6_PROMETHEUS_RW_TREND_AS_NATIVE_HISTOGRAM` | Trend를 Native Histogram으로 전송 | `true`면 백분위는 저장소에서 계산 |
| `K6_PROMETHEUS_RW_PUSH_INTERVAL` | 전송 주기, 기본 **5초** | 짧은 테스트는 마지막 표본 손실 여부 확인 |
| `K6_PROMETHEUS_RW_STALE_MARKERS` | 시계열 stale 마커 전송 | 테스트 종료 후 그래프 끊김 정리 |
| `K6_PROMETHEUS_RW_SIGV4_TOKEN` | AWS 세션 자격 증명 서명(v2.4.0 추가) | 리전·액세스 키와 함께 사용 |

Trend를 Native Histogram으로 보내면 평균·백분위를 미리 고정하지 않고 Prometheus에서 `histogram_quantile`로 원하는 p95·p99를 계산할 수 있어 Open 모델의 꼬리 분포를 보기에 좋습니다. 지표 이름은 `k6_http_req_duration_seconds`처럼 `k6_` 접두사와 단위 접미사가 붙습니다.

### 5.2 부하 생성기 병목 체크리스트

부하 테스트가 실패했을 때 가장 먼저 확인할 것은 **"느린 것이 서비스인가, 부하를 만드는 쪽인가"**입니다.

- **ephemeral 포트 고갈**: Linux 기본 `ip_local_port_range`(32768~60999)는 약 2.8만 개입니다. 목적지 하나에 초당 수천 연결을 만들면 `TIME_WAIT`가 쌓여 `cannot assign requested address`가 납니다. keep-alive 재사용을 끄는 `--no-connection-reuse`·`--no-vu-connection-reuse`는 포트를 더 빨리 소진합니다.
- **파일 디스크립터 한도**: `ulimit -n`이 낮으면 소켓을 열지 못합니다. VU 수 × 동시 연결 수보다 크게 잡습니다.
- **CPU·메모리**: k6는 VU마다 JS 런타임을 돌리므로 TLS·JSON 파싱이 많은 스크립트에서 CPU가 먼저 포화됩니다. 서버 지연은 평탄한데 `dropped_iterations`가 늘거나 생성기 CPU가 100%에 가까우면 생성기 쪽입니다.
- **DNS·NAT·대역폭**: 매 요청 도메인 조회, 클라우드 NAT 게이트웨이의 연결 수·대역폭 한도, TLS 핸드셰이크 비용은 서버를 건드리기 전에 테스트를 망칩니다. 생성기를 여러 대로 나누고 목적지 앱과 별도 서브넷·네트워크 인터페이스에서 보내는 것이 안전합니다.
- **확인 방법**: 생성기에서 `ss -s`, `netstat`으로 `TIME_WAIT`·`ESTABLISHED` 수를 보고, 별도 소켓으로 서버에 직접 소량 요청을 보내 정상인지 비교합니다. k6 `vus`·`dropped_iterations`와 생성기 CPU를 같은 시각 그래프에 올립니다.

### 5.3 SUT 병목 체크리스트

- **CPU 스로틀링**: 컨테이너 CPU 상한에 걸리면 CPU 사용률이 높아 보이지 않아도 `cpu.stat`의 `nr_throttled`·`throttled_usec`가 급증합니다.
- **커넥션 풀 고갈**: HikariCP `pending`·`active`가 포화되고 `connectionTimeout`(기본 30초)이 발생하면 애플리케이션 스레드는 서 있어도 처리량이 무너집니다([타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)).
- **DB 락·커넥션 한도**: 같은 행을 갱신하는 시나리오에서 락 대기와 `max_connections` 초과가 생기는지 봅니다. 재시도가 겹치면 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)의 백오프가 줄이는지 확인합니다.
- **GC 정지**: Open 모델에서 p99만 튀고 p95는 괜찮으면 GC pause나 safepoint 정지를 의심합니다. GC 로그와 JFR로 상관관계를 맞춥니다([JVM 메모리와 GC 실무 튜닝](/posts/jvm-gc-memory-tuning-design/)).
- **오토스케일링 지연**: HPA·KEDA·Karpenter가 새 인스턴스를 띄우는 시간(수십 초~수 분) 동안 트래픽을 버틸 여유가 있는지 봅니다([Kubernetes 오토스케일링 실무 설계](/posts/k8s-autoscaling-hpa-keda-karpenter-design/)).
- **배포·종료 경계**: 부하 중 배포하면 드레이닝 중 502가 섞입니다. [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)의 종료 예산 안에서 요청이 사라지지 않는지 시험합니다.
- **추적 연결**: 서비스 간 병목은 [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)의 트레이스로 보고, k6 v2.4.0의 `native-tracing`으로 iteration과 서버 스팬을 잇습니다.

### 5.4 병목 진단 흐름

```mermaid
flowchart TD
  A["부하 테스트에서 지연 또는 실패 급증"] --> B{"생성기 CPU, dropped_iterations, TIME_WAIT는?"}
  B -->|"높음"| C["부하 생성기 병목: VU 증설 또는 생성기 분산, 포트·한도 확인"]
  B -->|"정상"| D{"p50도 올랐는가?"}
  D -->|"예, 전체가 느려짐"| E["CPU 스로틀링, DB 락, 커넥션 풀 대기, 외부 의존 확인"]
  D -->|"아니오, p99만 튐"| F["GC pause, 느린 쿼리, 저수준 재시도, 특정 인스턴스 확인"]
  E --> G["지표와 트레이스로 상관 시각 맞추기"]
  F --> G
  G --> H["수정 후 같은 프로필로 재실행해 회귀 비교"]
```

## 6. CI/CD 자동화와 프로덕션 직전 체크리스트

### 6.1 파이프라인 배치

- **PR/머지 전**: Smoke와 짧은 Load(2~5분)만 돌려 임계값 위반과 스크립트 오류를 잡습니다. 실행 비용이 적어 자주 돌릴 수 있습니다.
- **야간·릴리스 후보**: Load 전체, Stress, 주 1회 Soak, 릴리스 전 Spike를 스테이징에서 돌립니다.
- **실패 전파**: k6는 임계값이 실패하면 종료 코드 **99**로 끝나므로 셸이 실패를 감지합니다. Gatling은 SLO(또는 assertion) 미달 시 실행이 실패하고 종료 코드 **1**로 끝납니다. `|| true`로 삼키지 마세요.
- **결과 보관**: k6는 `handleSummary()`나 `--summary-export`로 JSON·HTML 요약을 파일로 남겨 CI 아티팩트로 올리고, 시계열은 Prometheus/OTel로 보냅니다. Gatling은 HTML 리포트를 아티팩트로 올립니다.
- **추세 비교**: 절대 수치보다 **직전 기준선 대비 회귀**를 봅니다. 같은 프로필·같은 데이터·같은 환경에서 비교해야 합니다.

{% raw %}
```yaml
name: load-test
on:
  workflow_dispatch:
  schedule:
    - cron: '0 18 * * *'

jobs:
  k6-load:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - name: Run k6 load test
        run: |
          K6_PROMETHEUS_RW_SERVER_URL="${{ secrets.PROM_RW_URL }}" \
          K6_PROMETHEUS_RW_TREND_STATS="p(95),p(99),min,max,avg,med" \
          k6 run -o experimental-prometheus-rw --summary-export=summary.json tests/load.js
        env:
          BASE_URL: ${{ vars.STAGING_BASE_URL }}
          TEST_EMAIL: ${{ secrets.TEST_EMAIL }}
          TEST_PASSWORD: ${{ secrets.TEST_PASSWORD }}
      - uses: actions/upload-artifact@v4
        if: always()
        with:
          name: k6-summary
          path: summary.json
```
{% endraw %}

> 위 워크플로의 GitHub Actions 식은 Jekyll Liquid가 먼저 해석하지 않도록 마크다운 원문에서 raw 블록으로 감쌌습니다. 화면에는 원래 식이 그대로 보입니다.

### 6.2 프로덕션 직전 체크리스트

- [ ] 시나리오의 요청 비율·think time·세션이 프로덕션 지표에서 뽑은 트래픽 모델과 맞는다
- [ ] 측정 모델이 Open·Closed·Hybrid 중 무엇인지, 그리고 왜 그런지 설명할 수 있다
- [ ] SLO가 p95·p99·에러율·처리량·dropped_iterations 상한까지 숫자로 적혀 있다
- [ ] 임계값·SLO 실패가 CI 종료 코드로 전파되고, 기준선 대비 회귀를 비교한다
- [ ] 부하 생성기의 CPU·포트·파일 디스크립터·네트워크 한도를 미리 계산해 두었다
- [ ] 스테이징이 프로덕션과 같은 사양·설정이고, 테스트 데이터를 매번 같은 상태로 되돌린다
- [ ] 부하 중 서비스 지표(CPU 스로틀링, 커넥션 풀, GC, DB 락, 오토스케일링, 트레이스)를 같은 시각으로 볼 수 있다
- [ ] 테스트 종료 후 임시 데이터·오토스케일링으로 늘어난 인스턴스·알림을 정리하는 절차가 있다
- [ ] 프로덕션에서 직접 부하를 걸지 않는다. 필요하면 미러링·섀도 트래픽·기능 플래그로 격리한다

부하 테스트의 목적은 "통과 도장"이 아니라 **특정 부하에서 시스템이 어떻게 무너지는지 미리 아는 것**입니다. 측정 모델을 Open으로 두고, SLO를 임계값으로 옮기고, 생성기와 서비스 중 어디가 먼저 한계에 닿는지 구분할 수 있으면 테스트 결과는 처음으로 믿을 수 있는 숫자가 됩니다.
