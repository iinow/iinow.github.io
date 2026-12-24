---
layout: post
title: "SLO와 알림 실무 설계 — Error Budget, Multi-Burn-Rate, Prometheus 3.17, Alertmanager까지"
summary: "Google SRE Workbook의 Multi-Window Multi-Burn-Rate를 중심으로 Error Budget 계산, Prometheus 3.17 녹화·알림 규칙, Sloth v0.16.0, Alertmanager 0.35.1 라우팅·억제 설계를 정리합니다."
image: /img/og/slo-alerting-burn-rate-alertmanager-design.png
image_alt: "SLO와 알림 실무 설계 — Error Budget, Multi-Burn-Rate, Prometheus 3.17, Alertmanager까지"
category: 개발
lang: ko
ref: slo-alerting-burn-rate-alertmanager-design
---

<dl class="facts">
  <div><dt>Prometheus</dt><dd>3.17.0</dd></div>
  <div><dt>Alertmanager</dt><dd>0.35.1</dd></div>
  <div><dt>Page 빠름</dt><dd>14.4<small>×</small></dd></div>
  <div><dt>Sloth</dt><dd>v0.16.0</dd></div>
</dl>

알림은 시스템이 바쁘다는 사실이 아니라 사용자가 실제로 겪는 문제를 알려야 합니다. 그런데도 많은 팀이 CPU 80% 같은 원인 지표에 페이지를 걸고, 장애가 났을 때는 관련 없는 알림 수십 개를 뒤지며 원인을 찾습니다. SLO 기반 알림은 사용자 경험을 비율로 측정한 SLI에 목표(SLO)를 두고, 허용된 실패량인 에러 버짓이 평소보다 빠르게 타는 순간에만 사람을 부릅니다. 알림의 기준이 "자원이 얼마나 찼나"에서 "이 속도라면 약속한 가용성을 지킬 수 있나"로 바뀌는 것입니다.

2026년 12월 넷째 주 기준 버전은 이렇습니다. Prometheus는 `3.17.0`(2026-12-10)이 최신 안정판이고, 1년 지원 LTS 라인 3.13은 `3.13.7`(2026-12-09)입니다. Alertmanager는 `0.35.1`(2026-11-24), SLO 규칙 생성기 Sloth는 `v0.16.0`(2026-04-04)이 최신입니다. Prometheus 3.17.0은 알림 라벨과 `ALERTS` 계열에서 예약 스키마 라벨 `__type__`·`__unit__`을 걷어내고(#20407), 녹화 규칙에 `metadata` 블록(#20243)을 더했습니다. Alertmanager 0.35.1은 HTTP 서버 idle timeout을 90초에서 6분으로 올려 Prometheus의 5분 클라이언트 idle timeout보다 길게 유지하고(#5744), 0.35.0은 `--auto-gomemlimit`을 독립 플래그로 승격했습니다(#5464).

이 글은 **Prometheus 3.17.0 / LTS 3.13.7, Alertmanager 0.35.1, Sloth v0.16.0**을 기준으로, 운영에 올리기 전에 정해야 할 설계를 여섯 갈래로 정리합니다.

1. 왜 증상 기반 알림과 SLO가 필요한가 — 원인 지표와 알림 피로, SLI·SLO·에러 버짓의 정의
2. Multi-Window Multi-Burn-Rate — 번레이트 수식, 4개 창, 99.9%·99.95%·99.99% 예산 계산, 저트래픽 함정
3. Prometheus 3.17 녹화·알림 규칙 — `level:metric:operations`, 라벨 불일치·분모 0, 3.17의 라벨 정리
4. Sloth v0.16.0과 OpenSLO — SLO 스펙 기반 규칙 생성, 생성되는 규칙 구조, K8s transformer plugin
5. Alertmanager 0.35.1 — 라우팅 트리, 그룹핑 시간, 억제와 `equal` 함정, 무음 구간, 0.35.x 변경
6. 온콜 운영과 체크리스트 — Watchdog, 런북·대시보드 주석, 알림 피로 감사, 12항목 체크리스트

## 1. 왜 증상 기반(symptom-based) 알림과 SLO가 필요한가

### 1.1 원인 기반 알림의 함정

"노드 CPU 사용률이 80%를 넘으면 페이지" 같은 규칙은 만들기 쉽고 시각적으로 그럴듯하지만, 두 방향으로 모두 틀립니다. CPU가 80%여도 사용자 요청은 지연 없이 처리될 수 있고(그냥 트래픽이 많은 상태일 뿐), 반대로 응답 지연이 평소의 열 배가 났는데 CPU는 40%일 수도 있습니다(DB 잠금, 외부 의존성 지연, 스레드 풀 고갈). 원인 지표는 "시스템이 바쁘다"를 말할 뿐 "사용자가 아프다"를 직접 말하지 않습니다.

더 큰 비용은 알림 피로입니다. 조치할 것이 없는 페이지가 반복되면 온콜 담당자는 페이지를 무시하거나 소리만 끄게 되고, 새벽에 진짜 장애가 났을 때 반응이 늦어집니다. 페이지는 긴급하고, 조치할 수 있고, 실제 사용자 영향이 있을 때만 울려야 합니다. 원인 지표는 없애라는 것이 아니라 역할을 나눠야 합니다. **증상은 알림으로, 원인은 대시보드·로그·트레이스로** 보는 것입니다. 지표 구조와 로그 설계는 [구조화 로깅과 메트릭 실무 설계](/posts/structured-logging-and-metrics-design/), 요청 단위 원인 추적은 [OpenTelemetry 분산 트레이싱 설계](/posts/opentelemetry-distributed-tracing-design/)에서 이어서 볼 수 있습니다.

### 1.2 SLI, SLO, 에러 버짓, SLA

| 용어 | 뜻 | 예 |
|---|---|---|
| SLI | 사용자가 느끼는 품질을 비율로 측정한 값 | 최근 5분 HTTP 요청 중 5xx가 아닌 응답의 비율 |
| SLO | SLI에 대한 목표와 측정 기간 | 30일 롤링 99.9% |
| 에러 버짓 | 1 − SLO. 이 기간 동안 실패해도 된다고 허용한 양 | 0.1% = 30일 중 43분 12초 |
| SLA | 대외 계약과 보상 조건 | 월 가용성 99.5% 미달 시 크레딧 |

SLA는 고객과의 약속이고, SLO는 내부 운영 목표입니다. 일반적으로 SLO를 SLA보다 엄격하게 둡니다. SLA가 99.5%인데 SLO도 99.5%라면 버짓을 다 쓴 시점이 곧 계약 위반 시점이라 대응할 여유가 없습니다. SLO를 99.9%로 두면 99.5%에 닿기 전에 이미 버짓이 바닥을 보여 경고를 받을 수 있습니다.

에러 버짓은 "실패해도 되는 양"이라기보다 **변경과 실험에 쓸 수 있는 예산**입니다. 버짓이 남아 있으면 배포와 기능 개발을 계속하고, 버짓이 바닥나면 신뢰성 작업에 집중합니다. 이 운영 규칙(에러 버짓 정책)이 없으면 SLO는 대시보드 숫자에 그칩니다.

### 1.3 좋은 SLI와 나쁜 SLI

SLI는 항상 **비율**로 씁니다. 분자는 사용자에게 좋았던 이벤트(또는 나빴던 이벤트), 분모는 그 시간 동안의 유효 이벤트 수입니다.

| SLI 유형 | 좋은 이벤트 | 유효 이벤트 |
|---|---|---|
| 가용성 | `status`가 5xx가 아닌 HTTP 응답 | 정책에 따라 제외하지 않은 모든 HTTP 응답 |
| 지연 | 300ms 이내에 끝난 HTTP 응답 | 모든 HTTP 응답 |
| 신선도 | 마지막 동기화가 5분 이내인 샘플 | 1분마다 수집한 스냅샷 샘플 |

지연을 "평균 응답 시간 250ms"처럼 평균으로 잡으면 안 됩니다. 평균은 꼬리의 느린 요청을 가리므로, "300ms 이내에 끝난 요청의 비율"처럼 사용자가 좋다고 느끼는 임계값을 기준으로 비율을 만듭니다. 4xx를 오류로 셀지, 429(레이트 리밋)를 오류로 셀지도 정책으로 정합니다. 예를 들어 Sloth 문서의 예시 SLI는 5xx와 429를 함께 오류로 셉니다. 클라이언트가 잘못 보낸 요청 제외 같은 규칙을 정할 때는 분자와 분모에 같은 기준을 적용해야 비율이 왜곡되지 않습니다.

측정 지점도 정합니다. 로드밸런서·API 게이트웨이에서 재면 고객이 실제로 겪는 경험이고, 애플리케이션 내부에서 재면 디버깅에 유리합니다. 둘의 숫자가 다르면 고객 관점(SLO)과 내부 원인(SLI)을 둘 다 대시보드에 두되, **알림은 고객 관점**에 겁니다. SLI는 처음부터 많이 만들 필요가 없습니다. 가용성과 지연 두 개로 시작해 서비스 특성에 맞게 하나씩 더하는 편이 알림을 해석하기 쉽습니다.

### 1.4 증상 기반 알림의 구조

SLO 알림은 보통 세 계층으로 나눕니다.

- **Page**: 에러 버짓이 몇 시간 안에 바닥날 속도로 타고 있어 지금 사람이 깨어나 대응해야 하는 알림입니다.
- **Ticket**: 버짓이 며칠에 걸쳐 꾸준히 줄어드는 알림입니다. 다음 영업일에 처리할 수 있어 페이지를 울리지 않습니다.
- **Watchdog**: 알림 파이프라인 자체가 살아 있다는 신호입니다. 이 신호가 멈추면 Prometheus나 Alertmanager가 고장 났다고 판단합니다.

```mermaid
flowchart TB
  A["사용자 요청<br/>5xx · 지연"] --> B["SLI 원천 지표<br/>http_requests_total"]
  B --> C["Recording Rule<br/>slo:sli_error:ratio_rate5m"]
  C --> D["Burn-Rate 알림 규칙<br/>Prometheus 3.17"]
  D -->|"ALERTS 시계열"| E["Alertmanager 0.35.1<br/>라우팅 · 그룹핑 · 억제 · 무음"]
  E -->|"page"| F["온콜 페이지<br/>PagerDuty · 전화"]
  E -->|"ticket"| G["Slack · 이슈 트래커<br/>다음 영업일"]
  E -->|"Watchdog"| H["외부 Dead Man's Switch"]
  I["원인 지표<br/>CPU · 메모리 · 큐 깊이"] -.-> J["대시보드 · 트레이스<br/>원인 진단용"]
  B -.-> J
```

이 구조에서 Prometheus는 SLI 비율을 기록하고 번레이트가 기준을 넘었는지만 판단합니다. "누구에게, 묶어서, 언제, 어떤 알림을 억제하고" 보낼지는 Alertmanager가 맡습니다. 두 역할을 분리해 두면 SLO 기준을 바꿀 때 Alertmanager 라우팅을 건드릴 필요가 없습니다.

## 2. Multi-Window Multi-Burn-Rate(MWMBR)

### 2.1 단일 창과 `for`의 함정

Google SRE Workbook의 "Alerting on SLOs"는 알림 규칙을 여러 번 고쳐 가며 단일 창의 한계를 보여 줍니다.

1. **짧은 창의 오류율 임계치**(10분 창에서 SLO 기준 0.1% 초과): 탐지는 0.6초(100% 장애 기준)로 빠르지만, 10분 동안 0.1% 오류가 나도 알림이 울립니다. 소모한 에러 버짓은 월 예산의 0.02%에 불과합니다. 이런 알림이 하루 144번 울려도 SLO는 지킬 수 있으니 정밀도가 낮습니다.
2. **창을 늘리기**(30일 버짓의 5%를 36시간 창으로): 정밀도는 좋아지지만 해제(reset) 시간이 36시간입니다. 100% 장애가 나면 2분 뒤 울리고, 문제가 끝나도 36시간 동안 계속 울립니다. 긴 창은 메모리·I/O 비용도 큽니다.
3. **`for`로 지속 시간 걸기**(1분 창 + `for: 1h`): 100% 장애도 1시간 뒤에야 울려서 0.2% 장애와 탐지 시간이 같아지고, 그 1시간 동안 30일 버짓의 140%를 탑니다. 지표가 잠깐이라도 SLO 안으로 돌아오면 타이머가 리셋되어, 10분마다 5분씩 100% 오류가 나는 서비스(버짓의 35% 소모)는 한 번도 울리지 않습니다. 워크북은 SLO 알림 조건에 `for`(duration)를 쓰지 말라고 권합니다.
4. **번레이트(burn rate)**: 오류가 SLO 대비 얼마나 빠르게 버짓을 태우는지로 바꾸면, 창을 짧게 유지하면서도 "얼마나 큰 예산을 소모했는지"를 기준으로 삼을 수 있습니다.

### 2.2 번레이트 수식

번레이트는 관측된 오류율을 허용 오류율로 나눈 값입니다.

- `번레이트 = 관측 오류율 ÷ (1 − SLO)`
- 99.9% SLO(허용 오류율 0.1%)에서 오류율이 계속 0.1%면 번레이트는 1이고, 30일 창이 끝날 때 버짓을 정확히 다 씁니다.
- 번레이트가 N이면 버짓은 `30일 ÷ N` 만에 바닥납니다.
- 알림이 울릴 때쯤 소모한 예산 비율은 `번레이트 × 창 길이 ÷ SLO 기간`입니다. 그러므로 창 길이를 정하면, "예산의 몇 %를 허용할지"에서 번레이트 임계치가 바로 나옵니다.

| 번레이트 | 99.9% SLO에서 오류율 | 버짓 소진까지 | 쓰임 |
|---|---|---|---|
| 1× | 0.1% | 30일 | 30일 창을 꽉 채우는 속도 |
| 3× | 0.3% | 10일 | Ticket 빠름 기준 |
| 6× | 0.6% | 5일 | Page 느림 기준 |
| 14.4× | 1.44% | 약 50시간 | Page 빠름 기준 |
| 100× | 10% | 7.2시간 | |
| 1000× | 100% | 약 43분 | 완전 장애 |

예를 들어 14.4×가 1시간 지속되면 30일 기간의 2%(14.4시간 ÷ 720시간)를 씁니다. 6×가 6시간 지속되면 5%, 1×가 3일 지속되면 10%입니다. 이 세 가지가 "짧은 창에서 빠르게 vs 긴 창에서 느리게" 알림을 나누는 근거입니다.

### 2.3 99.9%, 99.95%, 99.99%의 에러 버짓

30일(43,200분) 기준으로 계산하면 이렇습니다.

| SLO | 허용 오류율 | 30일 에러 버짓 | 요청 100만 건당 실패 허용 | 1× 번레이트의 오류율 |
|---|---|---|---|---|
| 99.9% | 0.1% | 43분 12초 | 1,000건 | 0.1% |
| 99.95% | 0.05% | 21분 36초 | 500건 | 0.05% |
| 99.99% | 0.01% | 4분 19초 | 100건 | 0.01% |

9가 하나 늘 때마다 버짓은 10분의 1이 됩니다. 99.99%(four nines)는 한 달에 4분 남짓이라, 배포 한 번의 재시작만으로도 버짓을 크게 깎습니다. 번레이트 임계치도 허용 오류율에 비례하므로, 같은 14.4×라도 99.9%에서는 1.44% 오류율, 99.99%에서는 0.144% 오류율에서 울립니다. 규칙을 쓸 때 `14.4 * 0.001`의 `0.001`은 반드시 그 SLO의 `1 − SLO` 값으로 바꿔야 합니다.

### 2.4 4개 창 — 장기 창과 단기 창

SRE Workbook Table 5-8이 권장하는 시작값은 세 줄(Page 빠름 1h/5m/14.4×/2%, Page 느림 6h/30m/6×/5%, Ticket 느림 3d/6h/1×/10%)이고, 같은 절의 예시 식과 Sloth의 기본 30일 창에는 Ticket 빠름(1d/2h/3×/10%)이 함께 들어 있습니다. 실무에서는 다음 네 창을 기본값으로 두고 서비스 특성에 맞게 조정합니다.

| 등급 | 긴 창 | 짧은 창 | 번레이트 | 발화 시 소모 예산 | 99.9%에서 임계 오류율 |
|---|---|---|---|---|---|
| Page — 빠름 | 1h | 5m | 14.4× | 2% | 1.44% |
| Page — 느림 | 6h | 30m | 6× | 5% | 0.6% |
| Ticket — 빠름 | 1d | 2h | 3× | 10% | 0.3% |
| Ticket — 느림 | 3d | 6h | 1× | 10% | 0.1% |

단기 창은 장기 창의 1/12로 잡는 것이 워크북의 지침입니다(5m/1h, 30m/6h, 2h/1d, 6h/3d). 조건은 **장기 창에서도 기준을 넘고, 단기 창에서도 지금 기준을 넘고 있을 것**입니다. 장기 창은 "얼마나 큰 버짓이 위험한가"를 보고, 단기 창은 "지금도 계속 타고 있는가"를 봅니다. 그래서 오류가 멈추면 단기 창이 먼저 기준 아래로 내려가 알림이 빨리 해제됩니다. 워크북의 예시(15% 오류가 10분간 지속, 99.9% SLO)에서 다중 창 알림은 5분에 발화하고 오류가 멈춘 5분 뒤(15분 시점)에 해제되지만, 1시간 단일 창 알림은 같은 5분에 발화한 뒤 60분 뒤(70분 시점)에야 해제됩니다.

```mermaid
flowchart TB
  subgraph S1["단일 창 · 1h 오류율이 14.4× 기준"]
    direction TB
    A0["0분 · 오류 15% 시작"] --> A1["5분 · 1h 평균 초과 → 발화"]
    A1 --> A2["10분 · 오류 종료"]
    A2 --> A3["70분 · 1h 평균이 내려감 → 해제"]
  end
  subgraph S2["다중 창 · 1h 장기 + 5m 단기"]
    direction TB
    B0["0분 · 오류 15% 시작"] --> B1["5분 · 1h와 5m 모두 초과 → 발화"]
    B1 --> B2["10분 · 오류 종료"]
    B2 --> B3["15분 · 5m 평균이 내려감 → 해제"]
  end
```

또 하나 기억할 점은, 예산 10% 소모는 5%와 2% 조건도 함께 만족한다는 것입니다. 워크북은 이때 알림이 여러 개 울릴 수 있다고 경고하므로, 같은 등급의 빠름·느림 조건은 한 규칙의 `or`로 합치고(3.3절 예시), 등급 간 중복은 Alertmanager 그룹핑이나 억제로 다룹니다.

### 2.5 저트래픽 서비스의 함정

비율 SLI는 분모가 작으면 한 건의 실패가 거대해집니다. 워크북의 예시처럼 시간당 요청이 10건인 서비스에서 한 건이 실패하면 시간당 오류율이 10%가 됩니다. 99.9% SLO에서 이 한 건은 30일 예산의 13.9%를 먹고, 곧바로 페이지 조건을 넘깁니다. 이 서비스는 한 달에 실패 7건까지만 허용됩니다. 일시적이고 해결할 가치가 낮은 실패 한 건 때문에 새벽에 깨어나야 하는 것입니다.

저트래픽 서비스에는 다음을 조합합니다.

- **최소 트래픽 가드**: 알림 식에 `and sum(rate(http_requests_total{service="..."}[5m])) > 1` 같은 분모 하한을 두어, 트래픽이 거의 없을 때는 페이지하지 않습니다. 대신 하한 아래에서 장애가 나면 Watchdog나 합성 모니터링이 잡아야 합니다.
- **합산과 창 조정**: 엔드포인트·인스턴스를 합산해 분모를 키우거나, 창을 더 길게 잡습니다. 대신 해제 시간은 길어집니다.
- **등급 낮추기**: 한 건의 실패가 예산을 크게 먹는다면 Page 대신 Ticket·이메일로 보내고, 합성 프로브(주기적 외부 호출)로 별도 가용성 SLI를 둡니다.
- **무데이터 처리**: 요청이 0이면 `rate()`가 빈 결과를 내고 `0/0`은 NaN이라 알림이 울리지 않습니다. "알림이 없다"가 "정상"을 뜻하지 않으므로, 무데이터는 Watchdog와 `absent_over_time()` 같은 별도 규칙으로 다룹니다.

저트래픽에서도 기준을 잘 고르려면 부하 시험으로 SLI 임계값과 지연 분포를 먼저 확인해 두는 편이 좋습니다. [k6·Gatling 부하 테스트 설계](/posts/load-testing-k6-gatling-design/)처럼 SLO를 시험 기준으로 삼는 방법은 그 글에서 이어집니다.

## 3. Prometheus 3.17 녹화 규칙과 알림 규칙

### 3.1 recording rule 이름과 비율 집계

Prometheus 공식 모범 사례는 녹화 규칙 이름을 `level:metric:operations`로 짓습니다. `level`은 집계 수준(결과에 남는 라벨), `metric`은 원래 지표 이름(`rate()`·`irate()`에 카운터를 쓸 때는 `_total`을 뗌), `operations`는 최신 연산부터 적습니다. 비율은 `_per_`로 분자·분모를 잇고 연산 이름을 `ratio`로 합니다. 예를 들어 `job:request_failures_per_requests:ratio_rate5m`처럼 씁니다.

핵심 규칙은 세 가지입니다.

- **분자와 분모를 각각 집계한 뒤 나눕니다.** 비율의 평균을 구하거나 평균의 평균을 내지 않습니다.
- **분자와 분모에 같은 `by (...)` 라벨을 씁니다.** 아니면 나눗셈이 매칭되지 않습니다.
- **`without (...)`으로 집계에서 뺀 라벨을 명시합니다.** `job` 같은 유용한 라벨을 남기고, 불필요한 `instance`·`path`를 걷어냅니다.

아래는 `payments-api`의 가용성 SLI를 8개 창으로 기록하는 예입니다. 같은 지표 이름을 창마다 다른 `window` 라벨로 구분합니다. (실제 스펙에서는 5m, 30m, 1h, 2h, 6h, 1d, 3d, 30d를 모두 만들고, 아래는 그중 두 개만 적었습니다.)

```yaml
groups:
  - name: slo-payments-api
    interval: 30s
    rules:
      - record: slo:sli_error:ratio_rate5m
        expr: |
          sum by (service) (rate(http_requests_total{service="payments-api", status=~"5.."}[5m]))
          /
          sum by (service) (rate(http_requests_total{service="payments-api"}[5m]))
        labels:
          window: 5m
      - record: slo:sli_error:ratio_rate1h
        expr: |
          sum by (service) (rate(http_requests_total{service="payments-api", status=~"5.."}[1h]))
          /
          sum by (service) (rate(http_requests_total{service="payments-api"}[1h]))
        labels:
          window: 1h
```

### 3.2 자주 만나는 함정

- **`sum by` 라벨 불일치**: 분자에 `sum by (service, status)`를 쓰고 분모에 `sum without (instance)`를 쓰면 라벨 집합이 달라 나눗셈 결과가 빈 벡터가 됩니다. 알림이 조용히 울리지 않으므로 가장 위험한 실수입니다. 양쪽에 같은 `by (service)`를 쓰거나 `ignoring`/`on`으로 맞출 라벨을 명시하고, `promtool test rules`로 결과 벡터가 비어 있지 않은지 확인합니다.
- **분모 0**: `0/0`은 NaN이라 `> 0.0144` 비교가 거짓이 되어 알림이 울리지 않습니다. 반대로 분자만 있고 분모가 0이면 `+Inf`가 되어 울립니다. 트래픽이 없는 시간대와 스크레이프 직후 `rate()` 표본이 2개 미만일 때 생기는 빈 구간을 구분해 다룹니다.
- **창과 스크레이프 간격**: 15초 스크레이프에 `[5m]`이면 표본 20개, 60초 스크레이프면 5개입니다. 최소 2개가 필요하고, 스크레이프 간격이 창보다 길면 `rate()`가 아예 비어 버립니다. 창은 스크레이프 간격의 최소 4배 이상으로 잡는 것이 안전합니다.
- **창 라벨과 `and` 매칭**: 창마다 `window` 라벨을 붙였다면, 단기 창과 장기 창을 `and`로 결합할 때 서로 다른 `window` 값 때문에 매칭이 실패합니다. 알림 식에서 `max(...) without (window)`처럼 그 라벨을 걷어내야 합니다. Sloth는 이 목적으로 `sloth_window` 라벨을 씁니다.
- **규칙 평가 건너뛰기**: 규칙 그룹 평가가 다음 평가 시각까지 끝나지 않으면 그다음 평가를 건너뛰고 `rule_group_iterations_missed_total`이 증가합니다. 긴 창 규칙을 한 그룹에 몰아넣지 말고, 그룹마다 간격과 규칙 수를 분리합니다.

### 3.3 알림 규칙 YAML

2.4절의 네 창을 그대로 식으로 옮기면 아래와 같습니다. Page 규칙은 빠름(1h/5m, 14.4×)과 느림(6h/30m, 6×)을 한 규칙에 `or`로 묶어 서비스당 하나의 Page 알림만 나오게 했고, `0.001`은 99.9% SLO의 허용 오류율입니다.

```yaml
groups:
  - name: slo-payments-api-alerts
    rules:
      - alert: PaymentsApiErrorBudgetBurnPage
        expr: |
          (
            max(slo:sli_error:ratio_rate1h{service="payments-api"} > (14.4 * 0.001)) without (window)
            and
            max(slo:sli_error:ratio_rate5m{service="payments-api"} > (14.4 * 0.001)) without (window)
          )
          or
          (
            max(slo:sli_error:ratio_rate6h{service="payments-api"} > (6 * 0.001)) without (window)
            and
            max(slo:sli_error:ratio_rate30m{service="payments-api"} > (6 * 0.001)) without (window)
          )
        labels:
          severity: page
          service: payments-api
          slo: payments-api-availability
        annotations:
          summary: "payments-api availability is burning its error budget fast"
          runbook_url: "https://runbooks.example.com/slo/payments-api"
          dashboard_url: "https://grafana.example.com/d/slo/payments-api"
      - alert: PaymentsApiErrorBudgetBurnTicket
        expr: |
          (
            max(slo:sli_error:ratio_rate3d{service="payments-api"} > (1 * 0.001)) without (window)
            and
            max(slo:sli_error:ratio_rate6h{service="payments-api"} > (1 * 0.001)) without (window)
          )
          or
          (
            max(slo:sli_error:ratio_rate1d{service="payments-api"} > (3 * 0.001)) without (window)
            and
            max(slo:sli_error:ratio_rate2h{service="payments-api"} > (3 * 0.001)) without (window)
          )
        labels:
          severity: ticket
          service: payments-api
          slo: payments-api-availability
        annotations:
          summary: "payments-api availability is slowly burning its error budget"
          runbook_url: "https://runbooks.example.com/slo/payments-api"
          dashboard_url: "https://grafana.example.com/d/slo/payments-api"
```

규칙 파일은 `promtool check rules rules.yml`로 문법을 검사하고, `promtool test rules test.yml`로 입력 시계열 대비 알림 발화·미발화를 테스트합니다. "오류가 잠깐 번쩍였다가 사라지는 시계열에서는 울리지 않는다" 같은 회귀 테스트를 CI에 넣어 두면 창이나 임계치를 바꿀 때 안전합니다.

### 3.4 `for`, `keep_firing_for`, 그룹 `limit`, `query_offset`

- **`for`**: 번레이트 알림은 이미 장기·단기 창과 `and` 조건으로 지속성을 표현하므로 보통 `for`를 두지 않습니다. 2.1절에서 본 대로 `for`는 장애 심각도와 무관하게 탐지를 늦춥니다.
- **`keep_firing_for`**: 조건이 사라진 뒤에도 지정한 시간 동안 계속 발화 상태를 유지합니다. 플래핑이나 데이터 누락으로 인한 가짜 해제를 막을 때 유용하지만, 해제 시간을 늦추므로 번레이트 알림에서는 단기 창이 이미 해제를 빠르게 해 주니 꼭 필요할 때만 씁니다.
- **그룹 `limit`**: 규칙 그룹이 만들 수 있는 알림·시리즈 수의 상한입니다(0이면 무제한). 초과하면 그 규칙이 만든 시리즈와 알림이 모두 버려지고 평가 오류로 기록됩니다. 라벨 카디널리티가 큰 식에 걸어 두면 알림이 통째로 사라질 수 있으니 신중히 씁니다.
- **`query_offset`**: 규칙 평가 시각을 지정한 만큼 과거로 미룹니다. 원격 쓰기를 받는 Prometheus처럼 지표 수집이 평가 시각보다 늦게 도착하는 환경에서 빈 결과를 줄입니다.

### 3.5 Prometheus 3.17.0과 LTS 3.13.7에서 달라진 것

| 변경 | PR | 운영에 미치는 영향 |
|---|---|---|
| `__type__`·`__unit__` 예약 라벨을 `Alert.Labels`, `ALERTS`, `ALERTS_FOR_STATE`에서 제거 | #20407 | 알림 규칙이나 그룹 `labels`에 명시해도 걷어냅니다. 이 라벨로 라우팅·템플릿을 만들었다면 다른 라벨로 바꿔야 합니다 |
| 녹화 규칙 `metadata` 블록(`help`·`type`·`unit`) 추가 | #20243 | 녹화 시리즈에 메타데이터를 붙입니다. `--enable-feature=auto-recording-metadata`(#20274)와 함께 쓰면 타입·단위를 자동 추론하고, `metadata-wal-records` 또는 `type-and-unit-labels`가 필요합니다 |
| `metadata-default-time-range` 플래그 | #20308 | series·label·search API에서 시작·종료 시각을 생략하면 기본 범위를 적용하고 경고를 돌려줍니다 |
| OTLP `otlp-deltatocumulative` 플래그 deprecate → `otlp-native-delta-ingestion` | #19950 | OTLP 델타 수집 설정을 쓰고 있다면 플래그 이름을 바꿉니다 |
| `__meta_kubernetes_service_loadbalancer_ip` deprecate → `__meta_kubernetes_service_loadbalancer_ips` | #20411 | 3.17.0에서 `spec.loadBalancerIP` 기준으로 재조정됐고, 4.0에서 제거 예정입니다 |
| `metadata-relabeling` 플래그로 `__type__`·`__unit__`·`__help__` 리라벨 허용 | #20101 | `metric_relabel_configs`에서 이 라벨을 임시 라벨로 이미 쓰고 있으면 동작이 달라질 수 있습니다. `__type__`의 정적 `replacement` 값은 알려진 OpenMetrics 타입만 허용합니다 |
| 보안: Go 1.26.10(CVE-2026-111943), `golang.org/x/net` v0.62.0, `/graph` 리다이렉트 오픈 리다이렉트 수정 | #20156 #20211 #20055 | 3.17.0으로 올리거나 LTS 3.13.7에서 패치를 받습니다 |

LTS 정책은 이렇습니다. Prometheus 3.13은 2026-07-01에 나온 LTS로 2027-07-31까지 지원되며, CVSS 7.0 이상의 고위험 수정과 툴체인 업데이트 같은 선별된 패치만 받습니다. 3.13.7(2026-12-09)은 컨테이너 이미지의 아키텍처별 빌드 `--platform` 수정(#19437)이 들어간 릴리스입니다. 최신 기능(3.17의 `metadata` 블록, 라벨 정리)이 필요하면 3.17.0을, 변경을 최소화하고 싶으면 3.13.7을 고르되 새 기능은 3.17 계열에서만 들어온다는 점을 기억합니다. 파드 재시작 중 지표 공백과 알림 해제가 겹치는 문제는 [Kubernetes Probe와 리소스 설계](/posts/k8s-probes-and-resources-design/), [Graceful Shutdown 설계](/posts/graceful-shutdown-design/)에서 이어서 볼 수 있습니다.

## 4. Sloth v0.16.0과 OpenSLO — SLO를 코드로

### 4.1 손으로 쓴 규칙의 유지보수 비용

SLO 하나에 8개 창의 기록 규칙, 7개 메타 기록 규칙, Page·Ticket 알림 규칙 2개가 필요합니다. 서비스가 열 개면 규칙이 170개쯤 됩니다. 창 하나를 빠뜨리거나, 한 서비스의 `0.001`만 `0.0001`로 남겨 두거나, `sloth_window`를 빼먹는 실수가 사람 손에서 나옵니다. Sloth는 SLO를 YAML 스펙으로 적으면 이 규칙 묶음을 결정적으로 다시 만들어 주는 생성기입니다. Google SRE 방식의 Multi-Window Multi-Burn-Rate를 기본으로 따르고, SLI 플러그인·SLO 플러그인으로 계산식을 재사용합니다.

### 4.2 Sloth 스펙과 생성 결과

`prometheus/v1` 스펙의 최소 예는 아래와 같습니다. 실제 스펙에서는 `error_query`와 `total_query`의 창 길이 자리에 Sloth가 창마다 치환하는 템플릿 변수를 둡니다. 그러면 5m·30m·1h·2h·6h·1d·3d·30d 여덟 창의 기록 규칙이 한 번에 만들어집니다. 아래 예에서는 읽기 쉽게 `[5m]`으로 적었습니다.

```yaml
version: "prometheus/v1"
service: "payments-api"
labels:
  team: "payments"
slos:
  - name: "availability"
    objective: 99.9
    description: "Successful HTTP responses for payments-api."
    sli:
      events:
        error_query: sum(rate(http_requests_total{service="payments-api", status=~"5.."}[5m]))
        total_query: sum(rate(http_requests_total{service="payments-api"}[5m]))
    alerting:
      name: PaymentsApiAvailabilityBurn
      page_alert:
        labels:
          severity: page
      ticket_alert:
        labels:
          severity: ticket
```

```bash
sloth generate -i payments-slo.yml -o payments-slo-rules.yml
sloth validate --input ./slos
```

생성 결과는 `sloth-slo-sli-recordings-<service>-<slo>`, `sloth-slo-meta-recordings-...`, `sloth-slo-alerts-...` 규칙 그룹입니다.

- **SLI 기록 규칙**: `slo:sli_error:ratio_rate5m`부터 `slo:sli_error:ratio_rate30d`(28일이면 `4w`)까지. 라벨은 `sloth_id`, `sloth_service`, `sloth_slo`, `sloth_window`입니다.
- **메타 기록 규칙**: `slo:objective:ratio`, `slo:error_budget:ratio`, `slo:current_burn_rate:ratio`, `slo:period_burn_rate:ratio`, `slo:period_error_budget_remaining:ratio`, `sloth_slo_info` 등 7개.
- **알림 규칙**: `alerting.name`으로 지정한 이름으로 Page와 Ticket 두 규칙이 만들어집니다. 두 규칙은 같은 `alertname`을 쓰고 `sloth_severity`(`page` 또는 `ticket`)로 구분됩니다. Page 규칙은 안에 빠름(단기+장기)과 느림(단기+장기) 두 쌍을 `or`로 묶고, 각 쌍은 `max(...) without (sloth_window)`로 양쪽 창을 `and` 매칭합니다.

기본 창은 30일 SLO 기준 Page 빠름 2%·5m·1h, Page 느림 5%·30m·6h, Ticket 빠름 10%·2h·1d, Ticket 느림 10%·6h·3d이고, 28일 SLO용 창도 내장돼 있습니다. 같은 예산 비율이라도 기간이 짧아지면 번레이트 계수가 바뀝니다. 예를 들어 28일에서는 `0.02 × 28일 ÷ 1h = 13.44`, `0.10 × 28일 ÷ 1d = 2.8`처럼 30일의 14.4·6·3·1이 13.44·5.6·2.8·0.93으로 내려갑니다. SLO 기간을 바꿀 때 창과 계수를 손으로 고치지 않아도 되는 것이 생성기의 장점입니다.

### 4.3 Kubernetes 모드와 K8s transformer plugin

Kubernetes에서는 `apiVersion: sloth.slok.dev/v1`, `kind: PrometheusServiceLevel` 커스텀 리소스로 같은 스펙을 적고, Sloth 컨트롤러가 이를 Prometheus Operator의 `PrometheusRule`로 바꿉니다. v0.16.0은 여기에 **K8s transformer plugin**을 더했습니다. 기본 플러그인 `sloth.dev/k8stransform/prom-operator-prometheus-rule/v1`이 PrometheusRule을 만들고, `--k8s-transform-plugin-id`와 `--plugins-path`로 다른 출력을 고르면 ConfigMap, VictoriaMetrics `VMRule`, Google Managed Prometheus 규칙, 또는 여러 개의 커스텀 리소스도 만들 수 있습니다.

다만 컨트롤러의 reconcile은 **덧셈식(additive)** 입니다. 매번 만들고 갱신하지만, 이전에 만든 객체를 지우지 않습니다. 플러그인 출력의 이름이나 개수가 바뀌면 고아 객체가 남을 수 있습니다. Argo CD·Flux 같은 GitOps 도구가 pruning까지 관리해야 하는 환경이라면 Sloth를 CLI 생성 모드로 쓰고 생성된 YAML을 GitOps가 소유하게 하는 편이 깔끔합니다.

### 4.4 OpenSLO v1alpha, 검증, UI

Sloth는 OpenSLO `v1alpha` 스펙도 읽습니다. 제한이 분명합니다. SLO 기간은 30일만, 목표는 ratio 메트릭만, 질의는 Prometheus/PromQL만 지원하며, Sloth 고유 기능(커스텀 라벨, 알림 세부 설정, SLI 플러그인, Kubernetes 모드)은 OpenSLO 스펙에서 쓸 수 없습니다. OpenSLO로 통일할 계획이 아니라면 기본 `prometheus/v1`이나 Kubernetes 스펙이 기능이 완전합니다.

`sloth validate`는 입력 디렉터리를 재귀적으로 찾아 생성과 같은 과정을 거치고 결과는 버립니다. v0.16.0부터는 중복 SLO도 검사하며(`--ignore-slo-duplicates`로 끔), CI의 빠른 피드백에 씁니다. v0.16.0에는 `sloth server` 명령으로 여는 웹 UI도 추가됐습니다. 서비스·SLO 검색, SLO별 알림 상태·SLI 차트·기간 버짓 소모 차트를 보여 줍니다. 다만 Sloth는 규칙만 생성할 뿐, **Alertmanager 라우팅·억제·런북·온콜 로테이션은 만들지 않습니다.** 그 부분은 5장에서 직접 설계해야 합니다.

## 5. Alertmanager 0.35.1 라우팅·그룹핑·억제·무음

### 5.1 역할과 고가용성

Alertmanager는 Prometheus가 보낸 알림의 중복 제거, 그룹핑, 라우팅, 무음(silence), 억제(inhibition)를 맡고 설정한 수신자(PagerDuty, Slack, 이메일, 웹훅 등)로 보냅니다. 고가용성 구성에서는 모든 인스턴스가 알림을 독립적으로 받고, gossip으로 **silence와 알림(notification) 상태만 복제**합니다. 활성 알림 자체는 복제되지 않으므로 Prometheus의 `alerting.alertmanagers`에 Alertmanager 인스턴스 전부를 나열해 각 인스턴스가 같은 알림을 받게 합니다. 그러면 같은 알림이 중복돼도 클러스터가 하나의 알림만 보내도록 조정합니다.

### 5.2 라우팅 트리와 상속 규칙

라우팅은 트리입니다. 최상위 `root` 라우트는 matcher가 없어야 하고(모든 알림을 받음), 자식 라우트를 순서대로 검사해 처음 맞는 곳에서 멈춥니다. `continue: true`면 맞은 뒤에도 형제 라우트를 계속 검사합니다. matcher는 예전 `match`/`match_re` 대신 `matchers` 목록(`=`, `!=`, `=~`, `!~`)을 씁니다.

| 설정 | 자식 라우트로의 상속 |
|---|---|
| `receiver`, `group_by`, `group_wait`, `group_interval`, `repeat_interval` | 상속(자식이 설정하면 덮어씀) |
| `labels` | 부모에서 자식으로 **병합**(키 단위 덮어쓰기) |
| `mute_time_intervals`, `active_time_intervals` | **상속되지 않음**. 자식에 적지 않으면 시간 제한이 없는 것으로 동작 |
| `matchers` | 노드마다 검사. root는 비워야 함 |

`mute_time_intervals`가 상속되지 않는다는 점은 실무에서 자주 걸립니다. 부모 라우트에 야간 무음을 걸어 두고 자식 라우트가 조용할 거라 기대하면, 자식은 야간에도 그대로 울립니다. 무음 구간은 알림을 보내지 않을 **말단 라우트**에 각각 적고, root에는 `mute_time_intervals`나 `active_time_intervals`를 둘 수 없다는 제약도 기억합니다.

```yaml
route:
  receiver: slack-triage
  group_by: [alertname, service, cluster]
  group_wait: 30s
  group_interval: 5m
  repeat_interval: 4h
  routes:
    - matchers:
        - severity="page"
      receiver: pagerduty-pages
      group_wait: 10s
      group_interval: 2m
      repeat_interval: 1h
    - matchers:
        - severity="ticket"
      receiver: slack-tickets
      group_by: [service, slo]
      group_interval: 30m
      repeat_interval: 12h
      routes:
        - matchers:
            - service="payments-api"
          receiver: jira-payments
          mute_time_intervals: [off-hours]
    - matchers:
        - alertname="Watchdog"
      receiver: deadmans-switch
      group_wait: 10s
      group_interval: 1m
      repeat_interval: 5m

time_intervals:
  - name: off-hours
    time_intervals:
      - times:
          - start_time: "20:00"
            end_time: "08:00"
        weekdays: ["monday:sunday"]
        location: Asia/Seoul
```

`group_by`에 `'...'`를 하나만 두면 그룹핑을 아예 끄고 알림을 하나씩 보냅니다. 알림 양이 아주 적거나 상위 시스템이 직접 그룹핑할 때만 씁니다. `time_intervals`는 `location`을 생략하면 **UTC**로 해석하므로, 한국 시간 야간 무음을 원하면 `location: Asia/Seoul`을 반드시 적습니다. 시간 범위는 시작 포함·종료 미포함이고, 요일 범위는 양끝 포함입니다. 0.35.0부터는 `friday:monday`처럼 일주일을 넘어 감기는 요일 범위도 됩니다.

```mermaid
flowchart TD
  R["root route<br/>group_by: alertname, service, cluster<br/>group_wait 30s · group_interval 5m · repeat_interval 4h"]
  R -->|"severity=page"| P["pagerduty-pages 수신자<br/>group_wait 10s<br/>repeat_interval 1h"]
  R -->|"severity=ticket"| T["slack-tickets 수신자<br/>group_by: service, slo<br/>repeat_interval 12h"]
  T -->|"service=payments-api"| TJ["jira-payments 수신자<br/>mute_time_intervals<br/>off-hours"]
  R -->|"alertname=Watchdog"| W["deadmans-switch 수신자<br/>group_interval 1m · repeat_interval 5m"]
  R -->|"그 외"| D["slack-triage 기본 수신자"]
```

### 5.3 그룹핑 시간: `group_wait`, `group_interval`, `repeat_interval`

기본값은 `group_wait: 30s`, `group_interval: 5m`, `repeat_interval: 4h`입니다.

- **`group_wait` (30s)**: 새 그룹의 첫 알림을 보내기 전에 다른 규칙·다른 Prometheus·억제할 source 알림이 도착할 시간을 줍니다. 기다리는 동안 알림이 해소되면 그 알림은 보내지 않습니다. 짧게 두면 첫 알림이 빨라지지만 억제되지 않아야 할 알림이 먼저 나갈 수 있습니다. Page 알림은 10초 안팎으로 줄이는 경우가 많습니다.
- **`group_interval` (5m)**: `group_wait`가 끝난 뒤 시작하는 반복 타이머입니다. 각 주기마다 새로 발화했거나 해소된 알림이 있으면 알림을 보내고, 없으면 `repeat_interval`이 지났는지 봅니다. 이 값은 **알림 전송 파이프라인의 context timeout**도 겸합니다. 전송이 `group_interval`보다 오래 걸리면 알림이 취소됩니다. 너무 짧게 두면 느린 수신자(예: 응답이 늦는 웹훅)로 가는 알림이 실패합니다.
- **`repeat_interval` (4h)**: 같은 내용을 다시 보내는 간격입니다. `group_interval`마다 확인하므로 `group_interval`의 배수로 잡습니다. 배수가 아니면 다음 배수로 올림됩니다. `--data.retention`보다 길면 데이터 보존 기간이 끝날 때 다시 보냅니다.

Page 라우트는 `repeat_interval`을 1시간 안팎으로 짧게, Ticket 라우트는 12~24시간으로 길게 두는 식으로 분리합니다. `group_by`는 알림 폭발을 막는 핵심입니다. 예를 들어 클러스터 장애 때 인스턴스별로 울리는 알림을 `[alertname, service, cluster]`로 묶어 한 통의 알림에 영향 인스턴스 목록을 담아 보냅니다.

### 5.4 억제(Inhibition)와 `equal` 라벨 함정

억제는 어떤 알림(source)이 이미 발화 중일 때, 그와 연관된 다른 알림(target)의 알림을 보내지 않는 규칙입니다. 예를 들어 `ClusterDown`이 울리면 같은 클러스터의 다른 page·ticket 알림은 보내지 않습니다.

```yaml
inhibit_rules:
  - name: cluster-down
    source_matchers:
      - alertname="ClusterDown"
    target_matchers:
      - severity=~"page|ticket"
    equal: [cluster]
  - name: node-down
    source_matchers:
      - alertname="NodeDown"
    target_matchers:
      - alertname=~"Pod.*"
    equal: [cluster, node]
```

```mermaid
flowchart TB
  S1["source · ClusterDown<br/>cluster=prod-a"] -->|"equal: cluster"| T1["target · 같은 클러스터의<br/>page · ticket 알림"]
  S2["source · NodeDown<br/>cluster=prod-a<br/>node=ip-10-0-1-7"] -->|"equal: cluster, node"| T2["target · 그 노드 위<br/>Pod 관련 알림"]
```

`equal`의 정확한 의미를 알아야 원치 않는 억제를 막을 수 있습니다.

- **없는 라벨과 빈 문자열은 같습니다.** `equal`에 적은 `node` 라벨이 source와 target 양쪽에 아예 없으면, "둘 다 없다"는 이유로 규칙이 적용됩니다. `equal`에 적은 라벨이 모두 양쪽에 없으면 사실상 모든 target이 억제됩니다. `equal`에는 양쪽 모두에 실제로 붙는 라벨만 적습니다. 반대로 한쪽에만 값이 있으면 같지 않으므로 억제되지 않습니다.
- **양쪽에 모두 맞는 알림은 자기 자신을 억제하지 않습니다.** source와 target matcher를 둘 다 만족하는 알림은 같은 조건의 다른 알림(자신 포함)에게 억제당하지 않습니다. 그래도 source와 target이 겹치지 않게 설계하는 편이 추론하기 쉽습니다.
- **규칙 이름을 붙이면 지표가 나옵니다.** 중복 이름도 허용되지만 이름별 억제 지표가 섞이므로 규칙마다 고유한 `name`을 붙입니다.
- **억제는 알림을 없애지 않고 전송만 막습니다.** 소스가 해소되면 다음 그룹 주기에 맞춰 억제됐던 알림이 나갑니다.

### 5.5 Silence와 mute/active time interval

Silence는 UI·API·`amtool silence add`로 만드는 일회성 무음이고 반드시 만료 시각이 있습니다. mute_time_intervals는 설정에 적는 반복 무음입니다. 둘 다 알림 전송을 막지만, mute된 라우트도 라우팅 검사 자체는 정상적으로 수행한다는 점을 기억합니다. 즉 mute된 라우트가 `continue: false`로 매칭을 끝내면 뒤의 다른 라우트로 알림이 흐르지 않습니다. 무음은 말단 라우트에 두거나 `continue`를 설계에 반영합니다.

점검·배포처럼 예정된 작업은 코멘트와 만료 시각을 붙인 silence를 쓰고 작업이 끝나면 지웁니다. "매주 일요일 새벽"처럼 반복되는 무음은 `mute_time_intervals`와 `time_intervals`로 설정에 남기는 편이 추적하기 좋습니다.

### 5.6 Alertmanager 0.35.x와 0.34.2에서 달라진 것

| 버전 | 날짜 | 변경 | 운영에 미치는 영향 |
|---|---|---|---|
| 0.35.1 | 2026-11-24 | HTTP 서버 idle timeout 90초 → 6분 (#5744) | Prometheus가 쓰는 5분 클라이언트 idle timeout보다 서버가 먼저 keep-alive 연결을 닫아 알림 POST가 실패하던 문제를 막습니다 |
| 0.35.0 | 2026-11-09 | `auto-gomemlimit` 기능 플래그를 `--auto-gomemlimit` 플래그로 승격 (#5464) | `--enable-feature=auto-gomemlimit`이 제거된 breaking change입니다. 기본은 꺼져 있으며, 컨테이너 메모리 limit 환경에서 `--auto-gomemlimit`을 켜면 GOMEMLIMIT을 자동으로 맞춥니다. `--auto-gomemlimit.ratio`, `--auto-gomemlimit.refresh-interval`(0이면 시작 시 한 번만 감지, VPA처럼 limit이 바뀌는 환경에서 유용)도 있습니다 |
| 0.35.0 | 2026-11-09 | 그 밖의 기능 | distroless 이미지, 실험적 ConnectRPC API(`/api/`), `/ui/`의 새 Mantine UI, 템플릿 `addDuration` 함수, Telegram `timeout`, Slack 스레드 답글(`post_updates_to_thread`), 감기는 요일 범위(`friday:monday`) |
| 0.34.2 | 2026-10-29 | 기본 CORS 헤더 제거 (#5664) | `api/v2`에 대한 교차 출처 요청이 거부됩니다. 브라우저에서 Alertmanager API를 호출하는 내부 도구가 있다면 `--web.cors.origin`에 전체 origin과 맞는 정규식을 지정해야 합니다 |

설정을 바꾼 뒤에는 `amtool check-config alertmanager.yml`으로 문법을 확인하고, `amtool config routes test --config.file=alertmanager.yml --tree service=payments-api severity=page`로 어느 라우트로 가는지 미리 봅니다. 라우팅·억제는 눈으로 읽기 어려운 설정이라 이 두 명령을 CI나 변경 절차에 넣는 것이 좋습니다.

## 6. 온콜 운영과 실무 체크리스트

### 6.1 Watchdog — 알림 파이프라인의 Dead Man's Switch

아무리 SLO 규칙을 잘 짜도 Prometheus가 죽거나 규칙 평가가 멈추거나 Alertmanager 라우팅이 잘못되면 알림은 조용해집니다. "알림이 없다"와 "정상이다"를 구분하려면 항상 발화하는 Watchdog 알림을 둡니다.

```yaml
groups:
  - name: deadman
    rules:
      - alert: Watchdog
        expr: vector(1)
        labels:
          severity: none
        annotations:
          summary: "Alert pipeline heartbeat"
```

Watchdog은 `severity: none`으로 두고 Alertmanager에서 외부 dead man's switch(하트비트를 받지 못하면 사람을 부르는 서비스, 예: PagerDuty 하트비트, Healthchecks 같은 감시 서비스)로 보냅니다. `group_wait: 10s`, `group_interval: 1m`, `repeat_interval: 5m`처럼 짧게 반복해, 정해진 시간 안에 하트비트가 오지 않으면 외부 서비스가 페이지합니다. 억제 규칙의 `target_matchers`가 `severity=~"page|ticket"`처럼 Watchdog을 제외하는지 확인하고, Watchdog 라우트에는 `mute_time_intervals`를 걸지 않습니다.

함께 두면 좋은 보조 규칙은 두 가지입니다.

- **규칙 평가 실패**: `rate(prometheus_rule_group_iterations_missed_total[10m]) > 0` 같은 규칙으로 평가 건너뛰기를 감시합니다.
- **무데이터 감시**: 핵심 지표가 사라졌을 때는 `absent_over_time(up{job="payments-api"}[10m])` 같은 규칙이나 외부 합성 프로브로 잡습니다.

### 6.2 알림 문구, 런북, 대시보드

좋은 알림은 받은 사람이 첫 30초 안에 무엇을 할지 알 수 있어야 합니다. 그 정보는 label과 annotations에 담습니다.

- **label**: 라우팅에 쓰는 `severity`, `team`, `service`, `slo`, `cluster`처럼 값 집합이 작고 안정적인 라벨만 둡니다. 요청 ID나 사용자 ID처럼 카디널리티가 큰 값은 넣지 않습니다.
- **annotations**: `summary`(한 줄 요약), `description`(영향·대상), `runbook_url`, `dashboard_url`을 넣습니다. Prometheus 알림 템플릿에서는 `$labels`와 `$value`, 설정의 외부 라벨을 담은 `$externalLabels`를 참조할 수 있어 같은 문구를 서비스별로 채울 수 있습니다.
- **런북**: "무엇을 확인하는가 → 무엇을 되돌리는가 → 누구에게 알리는가" 순으로 씁니다. 예를 들어 최근 배포 롤백, 레이트 리밋 완화, 의존성 상태 확인 순입니다. 지연 SLI가 울릴 때는 타임아웃·커넥션 풀 설정도 같이 봅니다([타임아웃과 커넥션 풀 설계](/posts/timeout-and-connection-pool-design/)). 의존성 장애가 번질 때는 회로 차단기 동작이 알림 해소에 영향을 주므로 [Circuit Breaker와 Retry 설계](/posts/circuit-breaker-and-retry-design/)의 설정을 런북에 연결해 둡니다.
- **대시보드**: SLO 달성률, 남은 에러 버짓, 현재·기간 번레이트, 창별 오류율을 한 화면에 둡니다. Sloth 메타 지표(`slo:current_burn_rate:ratio`, `slo:period_error_budget_remaining:ratio`)를 그대로 패널에 쓰면 됩니다.

### 6.3 온콜 운영과 알림 피로 감사

알림 체계는 한 번 만들고 끝나는 것이 아니라 계속 줄여야 합니다. 월 1회(또는 스프린트마다) 다음을 봅니다.

- **근무 중 페이지 수**와 **조치 가능한 비율**. 페이지를 받고 아무것도 하지 않았거나, 같은 내용을 반복 확인만 했다면 그 알림은 Page가 아니거나 삭제 대상입니다.
- **알림을 가장 많이 보낸 규칙 상위 10개**. 특히 `for` 없이 원인 지표로 울리는 규칙을 찾아 증상 지표로 바꿉니다.
- **한 번도 울리지 않은 규칙**. 임계치가 너무 느슨하거나 식이 잘못돼 빈 벡터만 내는 경우가 많습니다. `ALERTS` 이력과 규칙 평가 오류를 함께 봅니다.
- **억제·그룹핑 품질**. 큰 장애 때 알림이 몇 통으로 묶였는지, 억제가 불필요한 알림을 가리고 있지 않은지 확인합니다.

에러 버짓 정책도 공유합니다. 예산을 다 쓴 서비스는 신규 기능 배포를 멈추고 신뢰성 작업(안정성 수정, 테스트 보강, 런북 개선)에 집중합니다. 포스트모템의 후속 작업은 알림·런북·SLO 개정으로 이어지게 하고, 누가 언제 무엇을 바꿨는지 남깁니다.

### 6.4 도입 전 체크리스트

- [ ] SLI를 "좋은 이벤트 ÷ 유효 이벤트" 비율로 정의하고, 지연은 평균이 아니라 임계값 이내 비율로 잡았다.
- [ ] SLO 목표·기간(28일 또는 30일 롤링)·에러 버짓을 계산해 문서화했고, SLO가 SLA보다 엄격하다.
- [ ] Page 빠름·느림, Ticket 빠름·느림의 네 창을 팀의 페이지 부담에 맞게 정했고, 단기 창은 장기 창의 1/12로 두었다.
- [ ] 8개 창의 기록 규칙을 `level:metric:operations` 이름과 같은 `by (...)` 집계로 만들고, 분모 0·저트래픽(최소 트래픽 가드)을 처리했다.
- [ ] 알림 식에서 `window` 라벨을 `without (window)`로 걷어 `and` 매칭이 되게 했고, `14.4 * 0.001`의 허용 오류율은 SLO마다 맞는 값을 썼다.
- [ ] `promtool check rules`·`promtool test rules`를 CI에 넣어 발화·미발화·빈 벡터를 테스트했다.
- [ ] Prometheus는 3.17.0 또는 LTS 3.13.7이며, `__type__`·`__unit__` 예약 라벨을 쓰던 규칙·템플릿을 점검했다.
- [ ] Sloth v0.16.0 스펙으로 SLO를 코드화하고 `sloth validate`를 CI에 넣었으며, K8s 컨트롤러 모드라면 고아 객체 정리(GitOps)를 정했다.
- [ ] Alertmanager 라우트를 Page·Ticket·Watchdog·기본 수신자로 나누고, Page는 `group_wait`을 짧게, Ticket은 `repeat_interval`을 길게 두었다.
- [ ] `mute_time_intervals`가 상속되지 않음을 확인해 말단 라우트에 각각 적었고, `time_intervals`에 `location: Asia/Seoul`을 명시했다.
- [ ] 억제 규칙의 `equal` 라벨이 source·target 양쪽에 모두 존재하고, 양쪽 matcher가 겹치지 않으며, Watchdog은 억제·무음 대상에서 빠져 있다.
- [ ] Watchdog을 외부 dead man's switch로 보내고, `amtool check-config`·`amtool config routes test`·알림 피로 월간 감사를 운영 절차에 넣었다.

---

SLO 알림의 핵심은 "언제 울릴지"를 감이 아니라 예산 소모 속도로 정하는 것입니다. Google SRE Workbook의 네 창을 기본값으로 두고, Prometheus 3.17의 기록·알림 규칙으로 번레이트를 계산하며, Sloth v0.16.0으로 SLO 스펙을 코드로 유지하고, Alertmanager 0.35.1의 라우팅·그룹핑·억제로 사람에게 꼭 필요한 알림만 보내면 됩니다. 그리고 Watchdog 하나로 알림 파이프라인이 조용히 죽는 경우까지 감시해야 비로소 "알림이 없다"를 정상으로 믿을 수 있습니다.
