---
layout: post
title: "쿠버네티스 Probe와 리소스 제한 실무 설계 — Liveness·Readiness·Startup, CPU 스로틀링, OOMKilled, Spring Boot 4까지"
summary: "Probe를 비워 두면 프로세스가 뜨자마자 트래픽을 받고, DB가 흔들리면 전 파드가 재시작됩니다. CFS 쿼터 계산, OOMKilled 137과 다른 137 구분법, JVM 힙 예산, K8s 1.37 MemoryQoS까지 정리했습니다."
image: /img/og/k8s-probes-and-resources-design.png
image_alt: "쿠버네티스 Probe와 리소스 제한 실무 설계 — Liveness·Readiness·Startup, CPU 스로틀링, OOMKilled, Spring Boot 4까지"
category: 개발
lang: ko
ref: k8s-probes-and-resources-design
---

<dl class="facts">
  <div><dt>Probe 기본값</dt><dd>10s<small>주기</small></dd></div>
  <div><dt>Liveness 역할</dt><dd>교착 복구</dd></div>
  <div><dt>Readiness 역할</dt><dd>트래픽 차단</dd></div>
  <div><dt>CPU Limit</dt><dd>CFS 쿼터</dd></div>
  <div><dt>OOMKilled</dt><dd>Exit 137</dd></div>
</dl>

## "배포는 성공했는데 90초 동안 502가 떴다"

금요일 오후 배포. 롤아웃은 `successfully rolled out`으로 끝났습니다. 그런데 대시보드에 502가 90초쯤 찍혔고, 월요일 새벽에는 파드 하나가 `RESTARTS 7`을 기록하고 있었습니다. 애플리케이션 코드는 바뀐 게 없습니다.

대부분의 경우 범인은 Deployment YAML입니다. 쿠버네티스의 기본값은 "컨테이너 프로세스가 살아 있다"는 것까지만 알려 줍니다. 그 프로세스가 요청을 받을 준비가 됐는지, 교착에 빠졌는지, 메모리 한도의 어디쯤에서 살고 있는지는 알려 주지 않습니다. 그래서 기본 설정 그대로 두면 다음 네 가지가 한꺼번에 일어납니다.

1. **Probe를 비워 두면** 컨테이너가 `Running`이 되는 즉시 엔드포인트에 등록됩니다. Spring 컨텍스트가 아직 뜨는 중이어도 트래픽이 들어옵니다.
2. **Liveness에 DB 확인을 넣으면** DB가 30초 흔들리는 동안 모든 파드가 동시에 재시작을 시작합니다. 재시작이 끝나도 DB는 여전히 아프고, 파드는 또 재시작합니다.
3. **CPU limit을 1코어로 두면** 커널은 100ms마다 쿼터를 채워 주고, 순간적으로 몰린 스레드는 남은 주기 동안 통째로 멈춥니다. 평균 CPU는 20%인데 p99는 세 배가 됩니다.
4. **OOMKilled를 애플리케이션 누수로 오진하면** 아무리 힙을 늘려도 다시 죽습니다. Exit code 137은 OOM 말고도 나옵니다.

이 글은 그 네 가지를 순서대로 다룹니다. Probe 세 종류의 역할 분담, Spring Boot 4 Actuator의 Availability 상태와의 연결, CFS 쿼터 계산과 스로틀링 관측, cgroup 메모리 한도 안에서 JVM 힙을 잡는 방법, 그리고 K8s 1.37의 MemoryQoS와 In-Place Pod Resize까지 실무에서 바로 쓰는 값과 함정으로 정리합니다.

## 1. 세 개의 프로브는 서로 다른 질문에 답한다

| 프로브 | 던지는 질문 | 실패하면 | 언제 도는가 |
|---|---|---|---|
| Startup | "애플리케이션 초기화가 끝났는가" | 컨테이너를 죽이고 재시작 정책을 적용 | 시작할 때 한 번, 성공할 때까지 |
| Liveness | "재시작해야만 풀리는 상태인가" | 컨테이너 재시작 | Startup 성공 이후 계속 |
| Readiness | "지금 트래픽을 받아도 되는가" | Pod IP를 EndpointSlice에서 제거 | Startup 성공 이후 계속 |

세 프로브의 기본값은 모두 같습니다. `initialDelaySeconds 0`, `periodSeconds 10`, `timeoutSeconds 1`, `successThreshold 1`, `failureThreshold 3`입니다. HTTP 프로브는 200 이상 400 미만을 성공으로 봅니다. 이 숫자들이 어떤 조합이 될 때 사고가 나는지가 나머지 절의 내용입니다.

### 1.1 Startup Probe — 부팅 시간을 예산으로 바꾼다

Startup Probe의 존재 이유는 하나입니다. **느린 부팅을 Liveness의 `initialDelaySeconds`로 감당하지 않게 하는 것**입니다.

예전 방식은 Liveness에 `initialDelaySeconds: 120`을 주는 것이었습니다. 이 방식에는 두 가지 손실이 있습니다.

- 120초를 넘는 부팅은 여전히 실패합니다. 예산을 늘리려면 값을 또 올려야 하고, 그러면 부팅이 빨리 끝난 뒤의 장애 감지도 그만큼 늦어집니다.
- `initialDelaySeconds`는 첫 검사까지의 대기일 뿐이라, 부팅 후반에 교착에 빠져도 남은 시간 동안은 아무도 모릅니다.

Startup Probe는 부팅 구간을 따로 떼어 냅니다. `failureThreshold × periodSeconds`가 최대 부팅 예산이 되고, 그 예산을 넘기면 컨테이너를 죽여 재시작 정책을 적용합니다. 예를 들어 `periodSeconds: 5`, `failureThreshold: 24`면 120초(각 검사에 `timeoutSeconds`가 더해질 수 있음)입니다. 예산이 남아 있는 동안 Liveness와 Readiness는 **아예 실행되지 않습니다** — 공식 문서가 "Startup Probe가 성공할 때까지 Liveness·Readiness를 실행하지 않는다"고 명시합니다.

여기에 실무 팁이 두 개 있습니다.

- **Startup과 Liveness는 같은 엔드포인트를 보게 합니다.** 쿠버네티스 문서도 그렇게 권합니다. 부팅 판정 기준과 생존 판정 기준이 다르면, "Startup은 통과했는데 Liveness는 계속 실패"하는 구간이 생깁니다.
- **부팅 예산은 측정값의 두 배로 잡습니다.** 배포 로그에서 `Started Application in 42.3 seconds`가 나왔다면 90~120초를 줍니다. JVM 워밍업, 스키마 마이그레이션, 캐시 로딩이 끼면 꼬리가 길어집니다. 예산을 정확히 맞추면 배포가 느린 날에만 재시작 루프가 돕니다.

Spring Boot 관점에서 한 가지 더. Actuator 문서는 "일반적으로 Startup Probe가 꼭 필요한 것은 아니다"라고 적습니다. 초기화가 끝날 때까지 Readiness가 실패하므로 트래픽은 어차피 들어오지 않기 때문입니다. Startup Probe가 필요한 경우는 **Liveness가 부팅 중에 앱을 죽일 만큼 부팅이 긴 경우**입니다.

### 1.2 Liveness Probe — "재시작으로만 풀리는 상태인가"

Liveness가 답해야 하는 질문은 딱 하나입니다. **"이 컨테이너를 재시작하는 것 말고는 이 상태에서 빠져나올 방법이 없는가?"** 교착, 치명적인 내부 락, 복구 불가능한 스레드 풀 고갈이 여기에 해당합니다.

여기서 가장 흔하고 가장 비싼 실수가 **외부 의존성 검사를 Liveness에 넣는 것**입니다. 다음은 실제로 자주 보는 설정입니다.

```yaml
# 하지 말 것: liveness가 DB를 본다
livenessProbe:
  httpGet:
    path: /actuator/health      # DB·Redis·Kafka까지 모두 포함
    port: 8080
  periodSeconds: 10
  failureThreshold: 3
```

`/actuator/health`는 기본적으로 모든 HealthIndicator를 집계합니다. DB가 30초 죽으면 어떤 일이 벌어질까요.

1. 30초 안에 모든 파드의 Liveness가 3회 연속 실패합니다.
2. kubelet이 모든 파드를 동시에 재시작합니다.
3. 새 파드는 DB 없이 뜨지 못합니다. Spring 컨텍스트 초기화 단계에서 커넥션을 얻으려다 실패하면 그대로 종료됩니다.
4. 재시작이 반복되고, 남은 파드가 없으니 전체 서비스가 내려갑니다.

DB 하나가 30초 흔들렸을 뿐인데 클러스터 전체가 재시작 폭풍에 들어가는 것입니다. 쿠버네티스 문서가 Liveness 옆에 "잘못 구현하면 캐스케이딩 실패를 만든다"는 경고를 붙여 둔 이유입니다. Spring Boot 문서도 같은 말을 합니다 — "Liveness는 외부 시스템 건강 검사에 의존해서는 안 된다."

Liveness에 넣어도 되는 것은 프로세스 안에서만 판정 가능한 상태입니다.

- 프로세스가 살아 있는가 (HTTP 서버가 응답하는가)
- 내부 워커 풀이 완전히 고갈되어 아무 요청도 진행되지 않는가
- 데드락 감지기가 잡은 상태인가

`failureThreshold`를 Readiness보다 크게 두는 패턴도 자주 씁니다. 같은 엔드포인트를 보되, Readiness가 먼저 실패해서 트래픽이 빠지고, 그 뒤에도 회복하지 못할 때만 Liveness가 재시작을 걸게 하는 구성입니다.

### 1.3 Readiness Probe — "지금 트래픽을 받아도 되는가"

Readiness가 실패하면 kubelet은 Pod의 `Ready` 조건을 `false`로 바꾸고, EndpointSlice 컨트롤러가 해당 Pod IP를 매칭되는 모든 Service의 EndpointSlice에서 제거합니다. 복구되면 다시 들어갑니다. 컨테이너는 죽지 않습니다.

여기서 정확히 알아 둘 동작이 세 가지 있습니다.

- **첫 검사 전에는 실패로 간주됩니다.** 공식 문서 표현으로 "Readiness Probe의 결과는 초기 지연 전까지 Failure로 본다"입니다. 즉 `initialDelaySeconds`가 지나기 전의 파드는 준비되지 않은 상태로 취급됩니다.
- **준비되지 않은 동안은 주기보다 자주 검사될 수 있습니다.** 파드를 빨리 Ready로 만들기 위한 동작이라, `periodSeconds`를 10초로 뒀다고 해서 복구가 항상 10초 단위로 반영되지는 않습니다.
- **모든 파드가 Unready면 503이 아니라 연결 거절이 납니다.** ClusterIP·NodePort Service는 엔드포인트가 비면 연결을 받지 않습니다. HTTP 응답 자체가 없으므로 클라이언트는 `Connection refused`를 봅니다. Spring Boot 문서가 이 점을 명시합니다.

그래서 "Readiness에 DB를 넣을 것인가"는 취향이 아니라 트레이드오프입니다.

| 선택 | 공유 DB가 죽었을 때 | 얻는 것 / 잃는 것 |
|---|---|---|
| DB 검사를 Readiness에 포함 | 전 파드 Unready → 엔드포인트 0개 → 연결 거절 | 에러 응답을 내지 않음 / 가용성 전체를 DB에 묶음 |
| 포함하지 않음 | 트래픽은 계속 유입, 5xx 또는 폴백 응답 | 부분 기능 유지 / 에러율 상승, 상위 타임아웃 필요 |
| 선택적 포함 | 핵심 기능만 차단 | 복잡도 증가, 그룹 관리 필요 |

Spring Boot의 기본값은 **Readiness 그룹에 다른 HealthIndicator를 넣지 않는 것**입니다. `readinessState`만 봅니다. 이 기본값은 합리적입니다. 공유 DB 하나가 죽었을 때 전 파드를 트래픽에서 빼면, 사용자는 5xx 대신 아무 응답도 받지 못합니다. DB 없이도 동작하는 기능(정적 콘텐츠, 캐시 히트)까지 함께 잃습니다.

Readiness를 실제로 쓰는 자리는 따로 있습니다.

- **종료 중인 파드 빼기** — 다만 이건 컨트롤 플레인이 더 빠릅니다. graceful shutdown 글에서 따로 다뤘습니다.
- **점검 모드** — 운영자가 특정 파드를 트래픽에서 빼고 싶을 때 상태를 `REFUSING_TRAFFIC`으로 바꿉니다.
- **과부하 시 스스로 빠지기** — 큐 길이나 스레드 포화도를 보고 Unready가 되면, 트래픽이 다른 파드로 분산됩니다. 다만 전 파드가 동시에 포화되면 엔드포인트가 0개가 되므로 상한을 둬야 합니다.

### 1.4 파라미터는 기본값에서 시작해 측정으로 좁힌다

| 필드 | 기본값 | 늘릴 때 | 줄일 때 | 주의 |
|---|---|---|---|---|
| `periodSeconds` | 10 | 검사 비용이 클 때 | 장애 감지를 빠르게 | 너무 짧으면 kubelet·앱 부하 |
| `timeoutSeconds` | 1 | 앱이 느릴 때 | — | 기본 1초는 GC pause에 걸린다 |
| `failureThreshold` | 3 | 일시적 지연을 견딜 때 | 빠른 재시작 | 1로 두면 한 번의 지연이 재시작 |
| `successThreshold` | 1 | Readiness 플래핑 방지 | — | Liveness·Startup은 1 고정 |
| `initialDelaySeconds` | 0 | Startup이 없을 때만 | — | Startup이 있으면 무시됨 |

`timeoutSeconds` 기본값 1초는 JVM 서비스에서 자주 문제가 됩니다. G1 Full GC 한 번, JIT 컴파일 스파이크 한 번이면 1초를 넘길 수 있습니다. 그때 Liveness가 실패하면 앱은 멀쩡한데 재시작이 걸립니다. 2~3초로 올려 두는 편이 안전합니다.

`successThreshold`는 Readiness에서만 의미가 있습니다. 실패 후 성공이 몇 번 연속돼야 Ready로 돌아갈지 정합니다. 2로 두면 네트워크 순간 끊김으로 인한 엔드포인트 등록·해제 반복을 줄일 수 있습니다.

```mermaid
flowchart TB
  subgraph START[1 시작]
    S[컨테이너 생성] --> SP{Startup Probe}
  end
  subgraph READY[2 트래픽 준비]
    RP{Readiness Probe}
    T[EndpointSlice에 IP 등록<br/>트래픽 유입]
    NT[EndpointSlice에서 IP 제거<br/>트래픽 차단]
  end
  subgraph LIVE[3 생존 감시]
    LP{Liveness Probe}
    RS[컨테이너 재시작]
  end
  SP -- 성공 --> RP
  SP -- 예산 초과 --> RS
  RP -- 성공 --> T
  RP -- 실패 --> NT
  NT -- 회복 --> RP
  T --> LP
  LP -- 실패 --> RS
```

## 2. Spring Boot 4 Actuator와 Availability 상태

### 2.1 두 개의 상태 기계

Spring Boot는 애플리케이션 가용성을 두 개의 enum으로 관리합니다.

| 인터페이스 | 상태 | 의미 |
|---|---|---|
| `ApplicationAvailability.LivenessState` | `CORRECT` / `BROKEN` | 애플리케이션 내부 상태가 정상인가 |
| `ApplicationAvailability.ReadinessState` | `ACCEPTING_TRAFFIC` / `REFUSING_TRAFFIC` | 트래픽을 받을 수 있는가 |

이 두 상태는 각각 `LivenessStateHealthIndicator`, `ReadinessStateHealthIndicator`를 통해 HealthIndicator로 노출됩니다. `/actuator/health`에서는 컴포넌트로 보이고, 별도의 Health Group으로도 열립니다.

```
GET /actuator/health/liveness   → {"status":"UP"}
GET /actuator/health/readiness  → {"status":"UP"}  또는 503 {"status":"OUT_OF_SERVICE"}
```

이 그룹들은 **쿠버네티스 환경에서 자동으로 활성화**됩니다. 로컬에서 같은 경로로 확인하려면 `management.endpoint.health.probes.enabled=true`를 명시합니다. `readiness`가 `REFUSING_TRAFFIC`일 때 HTTP 코드는 503입니다. 그래서 Readiness Probe는 200/503으로 판정되고, Liveness는 `BROKEN`일 때만 503이 됩니다.

### 2.2 관리 포트를 나눴다면 /livez·/readyz를 메인 포트에 열어라

`management.server.port`로 액추에이터를 분리하면 보안상 좋습니다. 대신 **프로브가 거짓말을 할 수 있습니다.** 관리 포트는 메인 애플리케이션과 다른 웹 인프라(포트, 커넥션 풀, 프레임워크 컴포넌트)를 쓰기 때문에, 메인 서버가 새 연결을 못 받는 상태에서도 프로브는 200을 돌려줄 수 있습니다. Spring Boot 문서가 이 이유로 추가 경로 공개를 권합니다.

```yaml
management:
  server:
    port: 9090
  endpoint:
    health:
      probes:
        enabled: true
        add-additional-paths: true   # 메인 포트에 /livez, /readyz
```

이러면 kubelet은 메인 포트(8080)의 `/livez`, `/readyz`를 보게 되고, 판정은 실제 트래픽을 받는 서버 기준이 됩니다.

여기에 함정이 하나 있습니다. 그룹별로 경로를 직접 지정하면 안 됩니다.

```yaml
# 위험: 그룹을 새로 만들면서 모든 HealthIndicator를 포함시키게 된다
management:
  endpoint:
    health:
      group:
        readiness:
          additional-path: server:/readyz
```

이렇게 `additional-path`를 그룹에 직접 쓰면, Spring Boot는 그 이름의 그룹을 **새로 만듭니다**. `include`가 비어 있으면 "모든 HealthIndicator 포함"으로 해석되어, Readiness에 DB·Redis·디스크 검사가 전부 딸려 들어갑니다. 그룹 하나가 실패하면 `/readyz`가 실패하고, 파드는 트래픽에서 빠집니다. 1.3절에서 피하려던 바로 그 구성입니다. `additional-path`를 쓸 때는 `include: readinessState`를 반드시 함께 적거나, 위처럼 `probes.add-additional-paths`를 쓰는 편이 안전합니다.

### 2.3 코드로 상태를 바꾸는 지점

`ApplicationAvailability`를 주입하면 애플리케이션이 스스로 상태를 바꿀 수 있습니다.

```java
@Component
class MaintenanceMode {

    private final ApplicationAvailability availability;

    MaintenanceMode(ApplicationAvailability availability) {
        this.availability = availability;
    }

    void enter() {
        AvailabilityChangeEvent.publish(availability, ReadinessState.REFUSING_TRAFFIC);
    }

    void exit() {
        AvailabilityChangeEvent.publish(availability, ReadinessState.ACCEPTING_TRAFFIC);
    }
}
```

Liveness는 신중하게 다룹니다. `LivenessState.BROKEN`을 발행하면 K8s가 컨테이너를 재시작합니다. 내부 상태가 정말 복구 불가능할 때만 씁니다. 예를 들어 워커 스레드 풀이 데드락에 빠져 새 작업을 받을 수 없고, 자체 복구 로직이 없다면 그때는 `BROKEN`이 맞습니다.

부팅 단계에서 Readiness를 활용하는 패턴도 있습니다. 캐시 워밍업이나 대용량 설정 로딩이 끝나기 전까지 `REFUSING_TRAFFIC`을 유지하면, Startup Probe 없이도 트래픽 유입 시점을 통제할 수 있습니다. 이때 Liveness는 `CORRECT`로 두어야 합니다. 워밍업 중이라고 앱을 죽이면 안 되기 때문입니다.

### 2.4 Graceful Shutdown과 만나는 곳

SIGTERM을 받으면 Spring Boot는 새 요청을 막고 진행 중인 요청을 마칩니다. 그 과정에서 Readiness는 `REFUSING_TRAFFIC`이 되고, `/actuator/health/readiness`는 503을 돌려줍니다. `server.shutdown`은 Spring Boot 3.4부터 기본값이 `graceful`입니다.

다만 이 전환은 **이미 늦은 시점**입니다. kubelet이 SIGTERM을 보낸 순간 컨트롤 플레인은 이미 파드를 terminating으로 표시하고 엔드포인트를 뺐고, 서버 소켓도 닫히는 중입니다. Readiness는 트래픽을 빼는 장치로는 컨트롤 플레인보다 느립니다. 그 시차를 `preStop`으로 흡수하는 방법은 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)에서, 종료 예산과 `terminationGracePeriodSeconds` 계산도 그 글에서 다뤘습니다.

## 3. CPU limit은 상한이 아니라 100ms마다 끊기는 쿼터다

### 3.1 cpu.max가 실제로 쓰는 값

cgroup v2에서 CPU 대역폭 제한은 `cpu.max` 파일 하나입니다. 형식은 `$MAX $PERIOD`이고, 단위는 마이크로초입니다. 기본값은 `max 100000`, 즉 "제한 없음, 주기 100ms"입니다.

- `limits.cpu: 1` → `100000 100000`
- `limits.cpu: 1.5` → `150000 100000`
- `limits.cpu: 500m` → `50000 100000`
- `limits.cpu: 250m` → `25000 100000`

여기서 중요한 성질이 있습니다. **`$MAX`는 벽시계 시간이 아니라 그 주기 동안 이 cgroup의 모든 스레드가 모든 CPU에서 쓴 CPU 시간의 합**입니다. 쿼터는 스레드가 실행 가능해질 때 per-CPU 런큐에 조각으로 배분되고, 다 쓰면 그 스레드는 다음 주기가 시작될 때까지 실행되지 못합니다. 이것을 스로틀링이라고 부릅니다.

kubelet 쪽 설정도 확인해 둘 만합니다. `cpuCFSQuota`(기본 `true`)가 이 집행 자체를 켜고, `cpuCFSQuotaPeriod`의 기본값이 `100ms`입니다. 주기를 바꾸려면 `CustomCPUCFSQuotaPeriod` 게이트가 필요하고, 값은 1ms에서 1s 사이여야 합니다.

### 3.2 멀티스레드 앱에서 p99가 터지는 이유

계산해 봅니다. `limits.cpu: 1`(`100000 100000`), Tomcat 스레드 200개, 요청 하나가 CPU를 50ms 쓰는 서비스입니다.

평소에는 초당 10건 정도라 쿼터를 다 쓰지 않습니다. 트래픽이 몰려 8개 스레드가 동시에 요청을 처리하면, 이 스레드들은 CPU 시간을 합쳐서 씁니다. 8개가 동시에 돌면 100ms의 쿼터는 **약 12.5ms 만에 소진**됩니다. 그러면 남은 87.5ms 동안 8개 스레드가 모두 멈춥니다. 각 요청은 CPU 50ms를 쓰는데, 벽시계로는 50ms(자기 몫) + 대기 시간이 붙어 130ms를 넘길 수 있습니다.

이때 관측되는 지표는 이렇습니다.

- 평균 CPU 사용률: 20~30% (쿼터를 다 쓰고도 남는 시간이 많아 보임)
- `container_cpu_cfs_throttled_periods_total` 비율: 60% 이상
- p50: 60ms, **p99: 400ms 이상**

"CPU가 남는데 왜 느리지?"의 답이 여기 있습니다. 평균은 주기 전체에서 남는 시간을 보여 주고, 지연은 **쿼터가 바닥난 순간**에 생깁니다. JVM은 여기에 스레드 수가 많은 편이라 더 취약합니다. GC 스레드, JIT 컴파일러 스레드, 커넥션 풀 정리 스레드가 애플리케이션 스레드와 같은 쿼터를 나눠 씁니다.

Go나 Node.js도 같습니다. 코어 수가 많을수록, 순간 버스트가 큰 워크로드일수록 쿼터 소진이 빨라집니다. 100ms라는 주기가 사람이 느끼는 순간 지연보다 길어서, 주기 경계에서 생기는 정지가 그대로 사용자 지연으로 보입니다.

### 3.3 limit을 두지 않는 전략

그래서 많은 팀이 CPU limit을 아예 두지 않습니다. **request만 두고 limit은 비우는** 방식입니다.

| | request만 (limit 없음) | request = limit (Guaranteed) |
|---|---|---|
| 스케줄링 | request 기준으로 보장 | request 기준으로 보장 |
| 순간 버스트 | 노드에 남는 만큼 사용 가능 | limit에서 잘림 |
| 스로틀링 | 없음 | 주기마다 발생 가능 |
| 이웃 영향 | 버스트가 이웃 지연을 흔들 수 있음 | 격리됨 |
| HPA | request 대비 사용률로 확장 | 동일 |
| 위험 | 노드 과밀 시 다른 파드 굶김 | p99 왜곡, 불필요한 재시작 |

request만 두는 구성의 대가는 "이웃을 흔들 수 있다"입니다. 그래서 다음 조건과 함께 씁니다.

- 노드에 여유가 있고, `kubeReserved`·`systemReserved`로 시스템 몫을 떼어 두었다.
- HPA가 request 대비 사용률로 확장하므로, request를 실제 p95 사용량에 맞춰 둔다.
- 배치·야간 작업처럼 버스트가 큰 워크로드는 별도 노드 풀에 둔다.

limit을 꼭 둬야 하는 경우(멀티테넌시, 과금, 격리 요구)라면 **request의 4~8배**로 두는 편이 낫습니다. 1코어 request에 1코어 limit을 두면 스로틀링이 상시 발생하고, 1코어 request에 4코어 limit을 두면 순간 버스트는 통과하면서 최악의 폭주만 막습니다.

### 3.4 관측: 스로틀링은 어디서 보나

파드 안에서 직접 읽을 수 있습니다.

```bash
kubectl exec deploy/order-api -- cat /sys/fs/cgroup/cpu.max
# 100000 100000

kubectl exec deploy/order-api -- cat /sys/fs/cgroup/cpu.stat
# nr_periods 148212
# nr_throttled 92041
# throttled_usec 812344512
```

`nr_periods`는 지나간 집행 주기 수, `nr_throttled`는 그중 스로틀링이 걸린 주기 수, `throttled_usec`는 스로틀된 총 시간입니다. cgroup v2에서는 모두 마이크로초 단위입니다. v1의 `throttled_time`은 나노초라 단위가 다릅니다.

`cpu.stat`의 이 다섯 필드는 **자기 cgroup의 한도로 인한 스로틀링만** 셉니다. 부모 cgroup의 한도에 걸려 멈춘 시간은 포함되지 않습니다. 그 시간까지 보려면 `cpu.stat.local`의 `throttled_usec`를 봅니다(커널에 따라 파일이 없을 수 있습니다).

Prometheus에서는 cAdvisor 지표로 비율을 만듭니다.

```promql
sum by (pod) (rate(container_cpu_cfs_throttled_periods_total[5m]))
  / sum by (pod) (rate(container_cpu_cfs_periods_total[5m]))
```

여기에 cAdvisor의 특성이 하나 있습니다. `container_cpu_cfs_*` 계열 지표는 **CPU 쿼터가 0이 아닐 때만 노출**됩니다. limit을 지운 파드는 이 지표가 사라집니다. 대시보드가 비어 있는 것을 "스로틀링 없음"으로 읽으면 안 되고, "한도 자체가 없음"으로 읽어야 합니다. limit을 두지 않는 전략을 쓰는 클러스터라면 노드 단위 지표(`node_cpu_seconds_total`, 노드 load, 이웃 파드의 지연)로 대신 봅니다.

## 4. 메모리는 압축할 수 없다

CPU는 쿼터로 "덜 쓰게" 만들 수 있지만, 메모리는 이미 할당한 것을 회수할 방법이 없습니다. 한도를 넘으면 커널이 프로세스를 죽입니다. 쿠버네티스 문서도 이 차이를 분명히 적습니다 — CPU limit은 스로틀링으로 즉시 집행되고, **메모리 limit은 OOM kill로 반응적으로 집행**됩니다. 한도를 넘겨도 즉시 죽지 않고, 커널이 메모리 압박을 감지할 때 죽습니다.

### 4.1 OOMKilled와 Exit 137

cgroup의 `memory.max`를 넘으면 커널의 OOM Killer가 그 cgroup 안의 프로세스를 죽입니다. kubelet은 종료 이유를 `OOMKilled`로 기록하고, 컨테이너는 재시작 정책에 따라 다시 뜹니다.

```bash
kubectl describe pod order-api-7d9c9f8b6-2xk4p -n prod
```

```
    Last State:     Terminated
      Reason:       OOMKilled
      Exit Code:    137
      Started:      Fri, 12 Dec 2026 03:11:42 +0900
      Finished:     Fri, 12 Dec 2026 03:41:07 +0900
    Restart Count:  7
```

**Exit code 137은 OOM 전용이 아닙니다.** 137 = 128 + 9(SIGKILL)입니다. 같은 137이 다음 경우에도 나옵니다.

| 코드 | 신호 | 흔한 원인 |
|---|---|---|
| 137 | SIGKILL | cgroup OOM, `terminationGracePeriodSeconds` 초과로 kubelet이 강제 종료, `-XX:+ExitOnOutOfMemoryError` |
| 143 | SIGTERM | 정상 종료 신호를 받고 종료 (graceful shutdown 성공) |
| 139 | SIGSEGV | 네이티브 라이브러리 크래시 |
| 1 | — | 애플리케이션이 예외로 종료 |

구분법은 `Reason` 필드입니다. `OOMKilled`면 cgroup 한도 초과, `Error`인데 137이면 다른 원인(종료 유예 초과, 외부 SIGKILL)입니다. `reason: Error`에 137이 찍히는 전형적인 경우가 `preStop`이나 `--shutdown` 대기 중 종료 예산을 넘긴 상황입니다. 이걸 메모리 누수로 오진하면 힙만 키우다가 같은 지점을 반복합니다.

또 하나. 파드 이벤트에 `OOMKilled`가 없는데 재시작이 반복된다면, cgroup이 아니라 **노드 레벨 OOM**이나 런타임 문제를 봐야 합니다. `kubectl get events`와 노드의 `dmesg`를 함께 확인합니다.

### 4.2 JVM 힙 예산

JVM은 컨테이너를 인식합니다(JDK 10+, 8u191 백포트). `UseContainerSupport`가 기본 켜져 있고, `-Xmx`를 주지 않으면 cgroup 한도의 일정 비율을 최대 힙으로 잡습니다.

| 플래그 | 기본값 | 의미 |
|---|---|---|
| `-XX:MaxRAMPercentage` | 25 | 사용 가능 메모리 대비 최대 힙 비율 |
| `-XX:InitialRAMPercentage` | 1.5625 | 시작 힙 비율 |
| `-XX:MinRAMPercentage` | 50 | 아주 작은 메모리(약 256MB 이하)에서 대신 쓰는 비율 |

기본값 25%는 보수적입니다. 1GiB 한도면 힙이 256MiB로 잡히고, 나머지 768MiB는 놀게 됩니다. 반대로 흔히 권하는 70~75%를 그대로 적용하면 다음 항목들이 남은 25~30%에 들어가야 합니다.

| 항목 | 크기 감각 | 비고 |
|---|---|---|
| Metaspace | 80~150MiB | 클래스 수에 비례, 기본 상한 없음 |
| 스레드 스택 | 1MiB × 스레드 수 | 200 스레드면 200MiB 예약 |
| Direct ByteBuffer | 최대 힙 크기까지 | `MaxDirectMemorySize` 기본값 = 최대 힙 |
| Code Cache | 50~250MiB | JIT 컴파일 결과 |
| GC 자료구조 | 힙의 수 % | G1 카드 테이블·리멤버드 셋 |
| JVM C++ 힙·malloc | 수십 MiB | Native Memory Tracking으로 확인 |
| Page Cache | 가변 | 파일 읽기, 컨테이너 cgroup에 청구됨 |

1GiB 한도에 `MaxRAMPercentage=70`을 주면 힙이 716MiB, 남는 것은 308MiB입니다. 여기에 스레드 스택 200MiB가 들어가면 나머지 항목은 100MiB 남짓입니다. 부하가 몰려 스택 상주가 늘고 Direct 버퍼가 커지면 한도를 넘고, 컨테이너는 OOMKilled가 됩니다. 힙에 OOM(OutOfMemoryError)이 뜨지 않고 컨테이너만 죽는다면 이 구조를 먼저 의심해야 합니다.

```mermaid
flowchart TB
  L[memory.max<br/>컨테이너 메모리 한도] --> H[Heap<br/>MaxRAMPercentage]
  L --> NH[Non-Heap]
  L --> PC[Page Cache]
  NH --> M[Metaspace]
  NH --> TS[Thread Stacks<br/>1MiB x 스레드 수]
  NH --> D[Direct ByteBuffer]
  NH --> CC[Code Cache · GC 자료구조]
  NH --> N[JVM C++ 힙 · malloc]
  H --> SUM[상주 합계]
  NH --> SUM
  PC --> SUM
  SUM -- 한도 초과 --> K[커널 OOM Killer]
  K --> E[Exit 137 · OOMKilled]
```

그래서 실무에서는 힙 비율을 한도에 따라 다르게 잡습니다.

- 512MiB~1GiB: `MaxRAMPercentage=60~65`, 스레드 수를 줄인다 (Tomcat `threads.max` 50 이하, 또는 가상 스레드)
- 2GiB: `MaxRAMPercentage=70`
- 4GiB 이상: `MaxRAMPercentage=70~75`, Metaspace 상한(`-XX:MaxMetaspaceSize`)도 함께 지정

스레드를 많이 쓰는 서비스라면 가상 스레드가 스택 예산을 크게 줄여 줍니다. Spring Boot 4에서 한 줄로 켜는 방법과 pinning 주의점은 [Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/)에 정리해 두었습니다.

### 4.3 진단 순서

OOMKilled를 만났을 때 순서를 정해 두면 시간이 줄어듭니다.

1. **종료 이유를 먼저 본다.** `kubectl describe`의 `Last State.Reason`이 `OOMKilled`인지 확인합니다. 137이라는 숫자만 보지 않습니다.
2. **무엇이 한도를 넘겼는지 본다.** `memory.current`와 `memory.max`를 비교하고, `memory.stat`에서 `anon`과 `file`을 나눠 봅니다. `anon`이 한도에 가깝고 `file`이 작다면 실제 메모리 사용, `file`이 크다면 페이지 캐시가 원인일 수 있습니다.
3. **워킹셋 기준으로 본다.** cAdvisor의 `container_memory_working_set_bytes`는 `usage - inactive_file`입니다. 한도 비교는 이 값으로 합니다.
4. **JVM 내부를 본다.** `jcmd <pid> GC.heap_info`로 힙 사용량, `jcmd <pid> VM.native_memory summary`(NMT 켜져 있을 때)로 네이티브 몫을 확인합니다. distroless JRE 이미지에는 `jcmd`가 없으니, 진단용 이미지나 임시 컨테이너를 붙여야 합니다.
5. **추세를 본다.** 재시작 직전 몇 시간의 힙·워킹셋 그래프를 봅니다. 톱니형이면 GC가 정상 동작 중이고 한도가 작은 것, 우상향이면 누수입니다.

```promql
container_memory_working_set_bytes{container="app"}
  / on(pod) kube_pod_container_resource_limits{resource="memory"}
```

이 비율이 0.9를 넘나드는 파드가 있으면, 다음 배포 전에 한도를 올리거나 힙 비율을 낮춥니다.

### 4.4 K8s 1.37 MemoryQoS

쿠버네티스 1.37(2026-08-26 릴리스)에서 MemoryQoS가 Beta로 승격되어 **기본 활성화**됐습니다. 다만 업그레이드가 기존 워크로드의 동작을 바꾸지 않도록 설계됐습니다.

- `MemoryQoS` 게이트는 켜져 있지만, `memoryThrottlingFactor` 기본값이 `nil`이라 `memory.high`를 쓰지 않습니다. 문서 표현으로 "게이트를 켜는 것만으로는 노드에 아무 변화가 없다"입니다.
- `memoryReservationPolicy` 기본값은 `None`이라 `memory.min`·`memory.low`도 쓰지 않습니다.

명시적으로 켜면 동작은 이렇습니다.

| 설정 | 대상 | 효과 |
|---|---|---|
| `memoryThrottlingFactor: 0.9` | Burstable·BestEffort | `memory.high`로 한도 전에 할당을 늦춤 |
| `memoryReservationPolicy: TieredReservation` | Guaranteed | `memory.min` = request, 커널이 회수 불가 |
| `memoryReservationPolicy: TieredReservation` | Burstable | `memory.low` = request, 우선 보존 |
| — | BestEffort | 보호 없음 |

`memory.high`는 다음 식으로 계산됩니다.

```
memory.high = requests + memoryThrottlingFactor × (limits - requests)
```

256MiB request, 1GiB limit, factor 0.9면 약 947MiB입니다. 한도까지 가기 전에 커널이 할당을 느리게 만들어 OOM kill을 늦추는 것입니다. Guaranteed 파드는 request와 limit이 같아 `memory.high`가 설정되지 않습니다.

주의할 점이 두 가지 있습니다.

- **`TieredReservation`은 노드 전역 정책입니다.** Guaranteed 파드는 모두 `memory.min`, Burstable 파드는 모두 `memory.low`를 받고, 파드 단위로 켜고 끌 수 없습니다. 그리고 `memory.min`은 페이지 캐시까지 포함해서 계산되므로, 파일을 많이 읽는 파드가 이웃이 회수했을 메모리를 붙잡습니다.
- **Guaranteed에 `TieredReservation`을 쓰면 `memory.min`이 곧 `memory.max`가 됩니다.** 페이지 캐시를 회수하지 못하면 한도에 먼저 도달해 OOM이 납니다. 페이지 캐시 여유분을 한도에 포함해 잡아야 합니다.
- 커널 5.9 이상을 권장합니다. 그 아래 커널에서는 `memory.high` 스로틀링에 livelock 버그가 있어 kubelet이 경고를 남깁니다.

기본값이 `nil`·`None`이라는 점이 실무에서는 중요합니다. 1.37로 올렸다고 갑자기 메모리 스로틀링이 걸리지 않고, 반대로 켜 두었다면 `memoryThrottlingFactor`를 명시했는지 확인해야 업그레이드 후에도 유지됩니다.

### 4.5 In-Place Pod Resize

리소스를 바꾸려고 파드를 지웠다 다시 띄우던 시대는 끝났습니다. In-Place Pod Resize는 K8s 1.27 알파, 1.33 베타를 거쳐 **1.35에서 GA**가 됐습니다.

```bash
kubectl patch pod order-api-7d9c9f8b6-2xk4p -n prod \
  --subresource resize \
  --type merge \
  -p '{"spec":{"containers":[{"name":"app","resources":{"requests":{"memory":"1536Mi"},"limits":{"memory":"1536Mi"}}}]}}'
```

- `spec.containers[].resources`가 "원하는 값", `status.containerStatuses[].resources`가 "실제 적용된 값"입니다.
- 컨테이너별 `resizePolicy`의 `restartPolicy`가 `NotRequired`면 재시작 없이 cgroup만 갱신합니다. `RestartContainer`면 재시작합니다.
- 1.35에서 **메모리 limit 감소가 허용**됐습니다. kubelet은 현재 사용량이 새 한도보다 낮을 때만 적용하지만, 이 검사는 best-effort입니다.
- 여유가 없어 미뤄진 resize는 `PodResizePending`(Infeasible·Deferred)으로 상태를 남기고, PriorityClass → QoS 클래스 → 지연 시간 순으로 재시도됩니다.
- **QoS 클래스가 바뀌는 resize는 admission에서 거절**됩니다. request와 limit 관계를 바꾸는 패치는 적용되지 않습니다.

파드 단위 리소스(`spec.resources`)도 1.34 Beta, 파드 단위 in-place resize가 1.36 Beta입니다. 사이드카가 많은 파드에서 컨테이너별 값을 각각 계산하지 않아도 됩니다.

운영 자동화도 따라왔습니다. VPA의 `InPlaceOrRecreate` 모드는 VPA 1.6.0에서 GA가 됐고, in-place가 불가능할 때만 파드 재생성으로 폴백합니다. 다만 메모리 limit 감소는 `PreferNoRestart` 정책에서 지원되지 않아 재생성으로 떨어지고, QoS 클래스가 바뀌는 업데이트는 실패합니다.

## 5. 배포와 장애에서 트래픽이 움직이는 순서

프로브 설정이 맞는지 확인하는 가장 좋은 방법은 **트래픽이 언제 들어오고 언제 빠지는지 그림으로 그려 보는 것**입니다.

```mermaid
sequenceDiagram
  participant D as Deployment
  participant KL as kubelet
  participant APP as Spring Boot Pod
  participant ES as EndpointSlice
  participant ING as Ingress / Service
  D->>KL: 새 파드 스케줄 · 컨테이너 생성
  KL->>APP: 프로세스 시작
  Note over KL,APP: Startup Probe 통과 전까지 Liveness·Readiness 없음
  KL->>APP: Startup Probe GET /livez
  APP-->>KL: 200 OK
  KL->>APP: Readiness Probe GET /readyz
  APP-->>KL: 200 OK · ACCEPTING_TRAFFIC
  KL->>ES: Ready 조건 true
  ES->>ING: 엔드포인트 목록에 IP 추가
  ING->>APP: 트래픽 유입
  Note over APP: DB 지연 · 스레드 포화
  KL->>APP: Readiness Probe
  APP-->>KL: 503 · REFUSING_TRAFFIC
  KL->>ES: Ready 조건 false
  ES->>ING: 엔드포인트에서 IP 제거
  ING->>APP: 신규 트래픽 중단
  KL->>APP: Liveness Probe
  APP-->>KL: 200 OK · 재시작 없음
  Note over ES,APP: DB 복구 후 Readiness 200이면 자동 복귀
```

읽을 점이 네 가지 있습니다.

- Startup이 끝나기 전에는 Liveness도 돌지 않습니다. 그래서 느린 부팅이 재시작으로 이어지지 않습니다.
- Readiness가 실패해도 파드는 살아 있습니다. 트래픽만 빠지고, Liveness는 계속 200을 돌려줍니다. 이 분리가 "DB 장애가 재시작 폭풍이 되는" 일을 막습니다.
- 엔드포인트 제거는 비동기입니다. Readiness가 503을 돌려준 뒤에도 몇 초는 늦게 도착한 요청이 있을 수 있습니다. 이 잔여 트래픽은 앱이 처리하거나, 상위에서 재시도로 흡수합니다. 재시도 설계는 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)에, 계층별 타임아웃 예산은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)에 정리해 두었습니다.
- Liveness가 200을 돌려주는 동안에는 아무 일도 일어나지 않습니다. 이게 정상입니다. 재시작은 최후의 수단이어야 합니다.

## 6. 그대로 쓰는 프로덕션 매니페스트

### 6.1 Deployment

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-api
  namespace: prod
spec:
  replicas: 4
  minReadySeconds: 10
  strategy:
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  selector:
    matchLabels:
      app: order-api
  template:
    metadata:
      labels:
        app: order-api
    spec:
      terminationGracePeriodSeconds: 60
      securityContext:
        runAsNonRoot: true
        runAsUser: 10001
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: app
          image: registry.example.com/order-api:1.9.0
          ports:
            - name: http
              containerPort: 8080
          env:
            - name: JAVA_TOOL_OPTIONS
              value: >-
                -XX:MaxRAMPercentage=70
                -XX:InitialRAMPercentage=70
                -XX:+ExitOnOutOfMemoryError
                -XX:NativeMemoryTracking=summary
                -XX:+HeapDumpOnOutOfMemoryError
                -XX:HeapDumpPath=/tmp
          resources:
            requests:
              cpu: 500m
              memory: 1Gi
            limits:
              memory: 1Gi          # CPU limit은 두지 않는다
          startupProbe:
            httpGet:
              path: /livez
              port: http
            periodSeconds: 5
            failureThreshold: 24   # 최대 부팅 예산 120초
            timeoutSeconds: 2
          livenessProbe:
            httpGet:
              path: /livez
              port: http
            periodSeconds: 10
            timeoutSeconds: 2
            failureThreshold: 3
          readinessProbe:
            httpGet:
              path: /readyz
              port: http
            periodSeconds: 5
            timeoutSeconds: 2
            failureThreshold: 2
          lifecycle:
            preStop:
              exec:
                command: ["/bin/sh", "-c", "sleep 5"]
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            capabilities:
              drop: ["ALL"]
```

이 매니페스트에서 의도적으로 고른 값들입니다.

- **메모리 request = limit.** 메모리만큼은 예측 가능한 경계가 있어야 합니다. OOM 시점이 노드 상황에 따라 흔들리면 진단이 불가능해집니다.
- **CPU limit 없음.** 3.3절의 이유입니다. request 500m이 스케줄링과 HPA의 기준입니다.
- **Startup과 Liveness가 같은 `/livez`.** 판정 기준을 하나로 유지합니다.
- **Readiness `failureThreshold: 2`, `periodSeconds: 5`.** 약 10초 안에 트래픽이 빠집니다. 3회, 10초 주기면 30초가 걸립니다.
- **`minReadySeconds: 10`.** Ready가 된 직후 죽는 파드가 롤아웃을 통과하지 못하게 합니다.
- **`preStop sleep 5`.** 엔드포인트 제거 전파를 흡수합니다. 경로가 ALB면 더 길게 잡아야 합니다.
- **`-XX:+ExitOnOutOfMemoryError`.** 힙이 터졌을 때 반쯤 죽은 상태로 트래픽을 받지 않고 즉시 종료되어, 쿠버네티스가 빠르게 교체합니다.

### 6.2 application.yaml

```yaml
server:
  shutdown: graceful              # Boot 3.4+ 기본값
  tomcat:
    threads:
      max: 50                     # 1GiB 한도에서 스택 예산 확보
spring:
  lifecycle:
    timeout-per-shutdown-phase: 25s
management:
  endpoint:
    health:
      probes:
        enabled: true
        add-additional-paths: true   # 메인 포트에 /livez, /readyz
      group:
        readiness:
          include: readinessState    # DB·Redis를 넣지 않는다
  endpoints:
    web:
      exposure:
        include: health
```

`threads.max: 50`은 취향이 아니라 예산입니다. 200 스레드면 스택만 200MiB를 예약합니다. 1GiB 한도에서 힙 700MiB를 쓰려면 스택을 줄이거나 가상 스레드로 옮겨야 합니다.

### 6.3 QoS 세 클래스 비교

| | Guaranteed | Burstable | BestEffort |
|---|---|---|---|
| 조건 | 모든 컨테이너의 cpu·memory request = limit | Guaranteed가 아니고, 하나 이상의 request나 limit 존재 | cpu·memory request·limit이 모두 없음 |
| 축출 순서 | 마지막 | 두 번째 | 첫 번째 |
| 장점 | 예측 가능, 격리, static CPU 정책 사용 가능 | 유연, 노드 여유 활용 | 설정이 간단 |
| 단점 | 버스트 불가, 스로틀링 상시, 메모리 여유 없음 | 이웃 영향을 줄 수 있음 | 압박 시 가장 먼저 죽음 |
| 추천 워크로드 | DB 프록시, 결제, 지연 민감 서비스 | 일반 웹 API (권장 조합: memory request=limit, CPU limit 없음) | 배치 실험, 프로덕션 비권장 |

실무에서 가장 균형이 좋은 조합은 **Burstable + 메모리 request=limit + CPU limit 없음**입니다. 메모리는 예측 가능하게, CPU는 버스트를 허용하면서, 축출 순서에서는 Guaranteed 다음이 됩니다.

한 가지 더. QoS 클래스는 파드 생성 시점에 정해지고 파드 수명 동안 바뀌지 않습니다. 그래서 request와 limit을 나중에 바꾸는 in-place resize가 QoS 클래스를 바꾸면 admission에서 거절됩니다. 배포 전에 의도한 클래스가 나오는지 확인하려면 다음을 봅니다.

```bash
kubectl get pod -n prod -l app=order-api \
  -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.status.qosClass}{"\n"}{end}'
```

## 7. 배포 전 점검표

- [ ] Startup Probe가 있고, 부팅 예산(`failureThreshold × periodSeconds`)이 측정값의 두 배인가
- [ ] Liveness와 Startup이 같은 엔드포인트를 보는가
- [ ] Liveness에 DB·Redis·외부 API 검사가 들어 있지 않은가 (`/actuator/health` 전체를 쓰지 않았는가)
- [ ] Readiness 그룹에 `readinessState`만 들어 있는가 (`additional-path`를 그룹에 직접 쓰지 않았는가)
- [ ] 관리 포트를 분리했다면 `/livez`·`/readyz`가 메인 포트에 열려 있는가
- [ ] `timeoutSeconds`가 1초 기본값인가, JVM GC pause를 견디는가
- [ ] CPU limit을 뒀다면 request의 4배 이상인가, 스로틀링 비율을 대시보드로 보고 있는가
- [ ] 메모리 request = limit인가, `MaxRAMPercentage`와 스레드 수·Direct 버퍼가 한도 안에 들어가는가
- [ ] OOMKilled와 "137이지만 OOM 아닌" 종료를 구분해서 보고 있는가
- [ ] `terminationGracePeriodSeconds`가 preStop + drain + 워커 종료보다 큰가
- [ ] HPA를 쓴다면 request가 실제 p95 사용량에 맞춰져 있는가

이 점검표의 절반은 프로브, 절반은 리소스입니다. 둘 다 YAML 몇 줄이지만, 잘못된 값은 배포할 때마다 502와 새벽 재시작으로 돌아옵니다. 프로브는 **트래픽을 언제 넣고 뺄지**를 정하는 장치이고, 리소스는 **그 트래픽을 처리할 여유**를 정하는 값입니다. 두 축을 따로 설계하고, 지표로 확인하고, 필요하면 in-place resize로 조정하는 순서가 실무에서 가장 덜 아픕니다.

관련해서 함께 읽으면 좋은 글입니다. 종료 순서와 502는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/), 계층별 타임아웃과 커넥션 풀 사이징은 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/), 장애 전파를 끊는 서킷 브레이커와 재시도는 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)에서 이어집니다.
