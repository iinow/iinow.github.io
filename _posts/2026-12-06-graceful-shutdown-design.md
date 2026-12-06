---
layout: post
title: "Graceful Shutdown 실무 설계 — 무중단 배포에서 502가 뜨는 이유와 K8s·Spring Boot 종료 순서"
summary: "server.shutdown=graceful만 켜고 배포해도 502는 남습니다. Pod가 Terminating이 되는 순간 kubelet의 SIGTERM과 컨트롤 플레인의 엔드포인트 제거가 각자 다른 속도로 출발하기 때문입니다. preStop으로 그 시차를 흡수하고, terminationGracePeriodSeconds로 종료 예산을 세우고, SmartLifecycle phase 역순과 실행기 종료 기본값까지 실무 순서로 정리했습니다."
image: /img/og/graceful-shutdown-design.png
image_alt: "Graceful Shutdown 실무 설계 — 무중단 배포에서 502가 뜨는 이유와 K8s·Spring Boot 종료 순서"
category: 개발
lang: ko
ref: graceful-shutdown-design
---

<dl class="facts">
  <div><dt>종료 예산</dt><dd>60<small>초</small></dd></div>
  <div><dt>preStop 대기</dt><dd>10<small>초</small></dd></div>
  <div><dt>웹서버 drain phase</dt><dd>MAX<small> − 1024</small></dd></div>
  <div><dt>기본 phase 타임아웃</dt><dd>30<small>초</small></dd></div>
</dl>

## "배포할 때만 502가 뜹니다"

월요일 오전, 배포 알림이 뜨는 3분 동안만 모니터링에 502가 찍힙니다. 평소에는 0건입니다. `server.shutdown=graceful`도 켰고 `preStop`도 넣었는데, 배포를 자동화하고 파드를 자주 갈아 끼울수록 그 502는 남습니다.

원인은 하나가 아닙니다. **Pod를 지우는 일과 트래픽 경로에서 Pod를 빼는 일은 서로 다른 시스템이 서로 다른 속도로 처리합니다.** kubelet은 통지를 받은 즉시 컨테이너 종료를 시작하고, 컨트롤 플레인은 그와 동시에 엔드포인트 목록을 고칩니다. 둘은 서로를 기다리지 않습니다.

먼저 오류의 이름을 정리하고 갑니다. **502**는 게이트웨이(nginx, ALB)가 업스트림에 연결하지 못했거나(connection refused) 응답 도중 연결이 끊겼을 때입니다. **504**는 업스트림이 제때 응답하지 않았을 때입니다. 종료 순서를 잘못 설계하면 502가, 타임아웃을 짧게 잡으면 504가 주로 나타납니다.

이 글은 순서대로 갑니다. K8s가 파드를 지우는 두 갈래 경로, `preStop`이 흡수하는 시차, PID 1과 시그널, `terminationGracePeriodSeconds` 예산 계산, Spring Boot 내부 phase 역순, 웹서버 drain이 덮지 못하는 실행기·워커, 마지막으로 YAML 한 벌과 검증 방법입니다.

| Spring Boot | `server.shutdown` 기본값 |
|---|---|
| 3.3 이하 | `immediate` |
| 3.4 ~ 4.2 | `graceful` |

3.4에서 임베디드 웹서버의 graceful shutdown이 기본이 됐습니다. 그래서 최근 버전에서는 "켜지 않아도 켜져 있는" 상태이고, 502는 그 위에서 여전히 납니다.

## 1. Pod 종료는 두 갈래로 동시에 진행된다

`kubectl delete pod`든 롤링 업데이트든, 파드 하나가 사라지는 동안 두 개의 절차가 병렬로 돕니다.

### 1.1 kubelet 경로 — 통지 즉시 시작된다

API 서버가 Pod에 `deletionTimestamp`와 `terminationGracePeriodSeconds`를 기록하면, 그 노드의 kubelet은 로컬 종료를 곧바로 시작합니다. **grace period 카운트다운도 이때 시작됩니다.**

1. `preStop` 훅이 있으면 컨테이너 안에서 실행하고, **끝날 때까지 기다립니다.**
2. 컨테이너 런타임에 TERM 전송을 요청합니다. 이미지에 `STOPSIGNAL`이 다르게 정의돼 있으면 그 시그널을 보냅니다.
3. grace period가 끝날 때까지 기다린 뒤, 남아 있는 프로세스에 SIGKILL을 보냅니다.

중요한 점이 둘 있습니다. 첫째, **`preStop`은 grace period와 별도의 시간이 아니라 같은 예산을 나눠 씁니다.** 둘째, `preStop`이 grace period를 넘기면 kubelet이 2초짜리 일회성 연장을 요청하고 곧바로 SIGKILL로 넘어갑니다. 이 2초는 설계에 넣는 값이 아니라 사고를 조금 늦추는 장치입니다.

### 1.2 컨트롤 플레인 경로 — 비동기로 따라온다

거의 같은 시점에 컨트롤 플레인은 이 Pod를 엔드포인트 목록에서 어떻게 다룰지 판단합니다. 종료 중인 Pod는 목록에서 즉시 사라지지 않고 `terminating: true`, `serving: false`로 표시됩니다. 그 표시가 각 노드의 kube-proxy(iptables/IPVS 규칙)로 전파되고, 다시 Ingress 컨트롤러와 로드밸런서 API를 거쳐 데이터 플레인까지 도달해야 실제로 새 요청이 끊깁니다.

각 구간에 폴링 주기와 전파 시간이 있습니다. AWS Load Balancer Controller 쪽에서 공개한 측정값은 ALB의 API 전파가 60초 이내, kube-proxy의 iptables 규칙 갱신이 10~30초였습니다. 클러스터 규모·모드·컨트롤러 버전에 따라 달라지므로 이 숫자를 그대로 쓰지 말고 자기 환경에서 재야 합니다. 여기서 기억할 것은 하나입니다 — **이 경로는 0초가 아닙니다.**

### 1.3 두 경로의 시차가 502를 만든다

```mermaid
sequenceDiagram
  participant API as kube-apiserver
  participant LB as kube-proxy / Ingress / ALB
  participant KL as kubelet
  participant APP as Spring Boot 앱
  API->>API: Pod에 deletionTimestamp 기록
  par kubelet 경로
    KL->>APP: preStop sleep 10초 실행
    Note over KL,APP: 이 10초 동안 앱은 살아 있고<br/>들어오는 요청을 그대로 처리한다
    KL->>APP: SIGTERM 전달
    APP->>APP: 새 연결 거절, 기존 요청 완료
  and 컨트롤 플레인 경로
    API->>LB: EndpointSlice 갱신 serving false terminating true
    LB->>LB: iptables · IPVS 규칙 갱신
    LB->>LB: Ingress · LB 타겟 제거 전파
  end
  Note over LB,APP: 전파가 늦으면 이미 닫힌 소켓으로 요청이 도착한다<br/>502 Bad Gateway 또는 Connection reset
```

정리하면 이렇습니다.

- `server.shutdown=graceful`이 하는 일은 **SIGTERM을 받은 뒤**입니다. 새 연결을 막고 진행 중인 요청을 마저 처리합니다.
- 이미 라우팅 테이블에 남아 있던 요청은 앱이 되살릴 수 없습니다. 그 요청은 소켓이 닫힌 파드로 가서 502가 됩니다.
- 그래서 "graceful을 켰는데 왜 502냐"는 모순이 아닙니다. 앱의 종료는 트래픽 경로 정리보다 **먼저** 시작될 수 있고, 그 순서를 바꾸는 것이 `preStop`입니다.

## 2. preStop은 그 시차를 흡수하는 장치다

`preStop`이 실행되는 동안 애플리케이션은 **아직 SIGTERM을 받지 않았습니다.** 그래서 살아 있고, 들어오는 요청을 정상 처리합니다. 그 사이 컨트롤 플레인 경로는 파드를 트래픽 경로에서 빼냅니다.

`preStop`이 하는 일은 "앱을 멈추는 것"이 아니라 **"앱이 멈추기 전에 라우팅이 먼저 정리될 시간을 버는 것"** 입니다.

```yaml
lifecycle:
  preStop:
    exec:
      command: ["/bin/sh", "-c", "sleep 10"]
```

- `sleep` 실행 파일이 없는 distroless 이미지가 흔합니다. `["/bin/sh", "-c", "sleep 10"]` 형태가 무난합니다. 이 명령은 kubelet이 컨테이너 안에서 exec로 실행하므로, 3절의 PID 1 문제와는 무관합니다.
- `preStop`이 실패하면 kubelet은 컨테이너를 죽입니다. `sleep`은 거의 실패하지 않지만, 다른 스크립트를 넣었다면 종료 코드를 확인하세요.
- 모든 컨테이너에 같은 훅이 필요하지는 않습니다. 사이드카가 없는 일반적인 구성에서는 메인 컨테이너 하나에만 넣으면 됩니다.

### 2.1 얼마나 기다려야 하나

정답은 트래픽이 지나는 경로에 따라 다릅니다. 출발점으로 쓸 만한 값은 이렇습니다.

| 경로 | preStop 권장 시작값 | 이유 |
|---|---|---|
| Service만 (ClusterIP · NodePort) | 5~10초 | kube-proxy 규칙 갱신 |
| Ingress 컨트롤러 경유 (nginx 등) | 10~20초 | 컨트롤러가 엔드포인트 변경을 반영 |
| ALB/NLB (AWS Load Balancer Controller) | 30~60초 | 컨트롤러 처리 + ELB API 전파 |

ALB를 쓴다면 타겟 그룹의 드레이닝 대기(`deregistration_delay.timeout_seconds`)를 함께 봐야 합니다. 기본값이 **300초**인데, 이 값을 그대로 두고 preStop을 300초로 잡으면 롤링 배포 한 번에 5분이 넘게 걸립니다. 그래서 보통은 드레이닝 대기를 30~60초로 줄이고 preStop을 그 길이에 맞춥니다.

두 값의 목적은 다릅니다. **드레이닝 대기는 이미 시작된 요청이 끝날 시간**이고, **preStop은 라우팅이 정리될 시간**입니다. 드레이닝 대기를 너무 줄이면 긴 요청이 5xx로 끊깁니다.

## 3. PID 1이 SIGTERM을 받아야 한다

Dockerfile의 `ENTRYPOINT`가 shell form이면 시그널이 JVM에 도착하지 않습니다.

```dockerfile
# shell form: /bin/sh -c "java -jar app.jar" 가 PID 1
ENTRYPOINT java -jar app.jar

# exec form: java 가 PID 1
ENTRYPOINT ["java", "-jar", "app.jar"]
```

shell form에서는 `/bin/sh`가 PID 1이 되고, sh는 자식 프로세스로 SIGTERM을 전달하지 않습니다. JVM은 TERM을 받지 못해 드레인을 시작하지 못하고, grace period가 끝나 SIGKILL을 받습니다. 종료 코드는 **137**(128 + 9)입니다. SIGTERM으로 정상 종료하면 **143**(128 + 15)입니다.

확인은 이렇게 합니다.

```bash
kubectl exec deploy/order-api -- cat /proc/1/cmdline | tr '\0' ' '
# java -jar app.jar  → 정상
# /bin/sh -c java ...  → shell form, 시그널을 못 받는다
```

기동 스크립트를 쓴다면 `exec`를 붙이세요. `exec`는 셸을 JVM으로 갈아 끼워 PID 1을 넘깁니다.

```sh
#!/bin/sh
exec java $JAVA_OPTS -jar /app/app.jar
```

## 4. 종료 시간 예산 — terminationGracePeriodSeconds

### 4.1 공식

`terminationGracePeriodSeconds`는 **preStop + 모든 phase의 드레인 + 여유**를 덮어야 합니다.

```text
terminationGracePeriodSeconds ≥ preStop + Σ(phase 타임아웃) + 여유
```

preStop 10초, 웹서버 drain 20초, 워커 드레인 20초, 여유 10초라면 **60초**입니다. 숫자를 정하는 순서는 반대가 낫습니다. 먼저 "가장 긴 요청이 몇 초인가"로 드레인 타임아웃을 정하고, 그다음 경로에 맞춰 preStop을 정하고, 마지막에 모두 더해 grace period를 잡습니다.

```text
0s        10s            30s              50s       60s
| preStop |─ 웹서버 drain ─|─ 워커 드레인 ──|─ 여유 ──|
          ↑ SIGTERM       ↑ 마지막 요청      ↑ 콜백
```

여유가 필요한 이유는 하나가 아닙니다. 타임아웃은 **위쪽 한도**이고 실제 드레인은 요청이 끝나는 순간 끝나므로, 평소 종료는 이보다 훨씬 빠릅니다. 여유는 그 위에 얹히는 빈 소멸, JVM 종료(스레드 정리, 셧다운 훅), kubelet의 관측 지연을 덮습니다.

### 4.2 넘기면 무슨 일이 일어나는가

- **preStop이 grace period를 넘김** → kubelet이 2초 연장 후 SIGKILL. 컨테이너는 앱 드레인을 시작조차 못 합니다.
- **SIGTERM 후 남은 시간이 drain보다 짧음** → 요청을 처리하는 도중 SIGKILL. 사용자는 502/504를 봅니다.
- 증상은 `kubectl describe pod`의 `Last State: Terminated, Reason: Error, Exit Code: 137`로 나타납니다. 다만 137은 OOMKilled와도 같으니 `Reason`을 꼭 같이 보세요. OOMKilled면 메모리 문제이고 종료 예산과는 무관합니다.

### 4.3 phase 타임아웃은 합산된다

`spring.lifecycle.timeout-per-shutdown-phase`는 전체 종료 시간이 아니라 **phase 하나**의 타임아웃입니다. 기본값은 30초입니다. 빈을 여러 phase에 나눠 두면 최악의 경우 phase 수만큼 곱해집니다. 웹서버와 워커를 20초씩 두 개의 phase로 나눴다면, grace period는 preStop과 여유까지 더해 60초쯤이 됩니다.

```yaml
spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s
```

## 5. Spring Boot 내부 종료 순서

### 5.1 phase는 역순으로 내려간다

`SmartLifecycle`은 시작할 때 낮은 phase에서 높은 phase로, 종료할 때는 반대 순서로 진행됩니다. **phase 값이 클수록 먼저 멈춥니다.** 같은 값이면 순서는 보장되지 않습니다.

```mermaid
flowchart TB
  A["K8s: SIGTERM 도착"] --> B["phase 2147483647<br/>일반 SmartLifecycle 빈이 가장 먼저 멈춘다"]
  B --> C["phase 2147482623<br/>웹서버가 새 요청을 막고 기존 요청을 비운다"]
  C --> D["phase 2147481599<br/>웹서버 커넥터를 실제로 정지"]
  D --> E["phase 1073741823<br/>ThreadPoolTaskExecutor · Scheduler 종료"]
  E --> F["phase 0<br/>일반 Lifecycle 컴포넌트"]
  F --> G["destroy 단계: @PreDestroy, DataSource 종료"]
  G --> H["컨텍스트 종료, 프로세스 종료"]
```

| phase | 무엇이 | 출처 |
|---|---|---|
| `Integer.MAX_VALUE` (2147483647) | 일반 `SmartLifecycle` 기본값 | `SmartLifecycle.DEFAULT_PHASE` |
| `Integer.MAX_VALUE - 1024` (2147482623) | 웹서버 graceful drain | `WebServerApplicationContext.GRACEFUL_SHUTDOWN_PHASE` |
| `Integer.MAX_VALUE - 2048` (2147481599) | 웹서버 커넥터 시작·정지 | `WebServerApplicationContext.START_STOP_LIFECYCLE_PHASE` |
| `Integer.MAX_VALUE / 2` (1073741823) | `ThreadPoolTaskExecutor` · `ThreadPoolTaskScheduler` | `ExecutorConfigurationSupport.DEFAULT_PHASE` (Framework 6.2+) |
| `0` | `SmartLifecycle`이 아닌 일반 `Lifecycle` | — |
| 음수 | 직접 지정한 최후 정리 | — |

이 표에서 실무에 바로 쓸 수 있는 결론은 세 가지입니다.

- **기본값 phase를 쓰는 빈은 웹서버보다 먼저 멈춥니다.** HTTP 요청이 그 빈에 의존한다면, 요청이 끝나기 전에 빈이 사라집니다. `SmartLifecycle`을 구현만 하고 phase를 지정하지 않은 워커가 여기 해당합니다.
- **웹서버의 drain은 `MAX - 1024`에서 일어납니다.** Boot 3.x에서는 `WebServerGracefulShutdownLifecycle.SMART_LIFECYCLE_PHASE`였고, Boot 4.0에서 `WebServerApplicationContext.GRACEFUL_SHUTDOWN_PHASE`로 이름이 옮겨졌습니다. 값은 같습니다.
- **실행기는 웹서버 다음입니다.** Framework 6.2에서 실행기 기본 phase가 `MAX / 2`로 내려왔고, Boot 3.4 이후가 이 버전입니다. 그래서 웹서버가 요청을 비우는 동안 실행기는 아직 살아 있습니다. 이 순서가 의도된 설계입니다.

내 워커를 "웹서버 drain이 끝난 뒤, 실행기가 닫히기 전"에 두고 싶다면 phase를 `Integer.MAX_VALUE - 4096`처럼 잡으면 됩니다. `MAX - 2048`은 웹서버 커넥터가 실제로 멈추는 자리이므로 피하세요.

### 5.2 웹서버가 새 요청을 막는 방법

Tomcat, Jetty, Reactor Netty는 드레인을 시작할 때 **네트워크 레이어에서** 리스닝 소켓을 닫습니다. 그 뒤로 오는 새 연결은 거절됩니다. 이미 처리 중인 요청은 끝까지 처리되고, 유휴 keep-alive 연결은 닫힙니다. 같은 keep-alive 연결로 그 뒤에 들어온 요청은 처리되지 않을 수 있습니다.

즉 드레인 구간에서 앱은 "살아 있지만 새 연결은 받지 않는" 상태입니다. 이 상태를 유지하는 시간이 `timeout-per-shutdown-phase`입니다.

### 5.3 readiness는 왜 502를 막지 못하나

종료가 시작되면 `/actuator/health/readiness`는 `REFUSING_TRAFFIC`이 되어 503을 돌려줍니다. 그런데 그 시점에는 이미 두 가지가 끝나 있습니다. 컨트롤 플레인은 파드를 terminating으로 표시했고, 서버 소켓은 닫혔습니다. 프로브는 연결 거절을 받거나, 이미 의미가 없어진 503을 받습니다.

정리하면 **readiness probe는 새 파드가 트래픽을 받을 준비가 됐는지 판단하는 장치**이고, **종료 중인 파드를 트래픽에서 빼는 장치는 컨트롤 플레인**입니다. 프로브로 그 일을 대신하려 하면 늦습니다.

반대로 liveness는 조심해야 합니다. liveness 그룹에 DB 같은 공유 의존성을 넣으면, 배포 중 DB가 잠깐 흔들릴 때 kubelet이 컨테이너를 재시작합니다. 드레인 중이던 요청은 그대로 끊깁니다.

## 6. 웹서버 drain이 덮지 못하는 것들

`server.shutdown=graceful`은 **HTTP 요청**만 기다립니다. 서버 안에서 도는 다른 일은 대상이 아닙니다.

### 6.1 실행기 기본값은 기다리지 않는다

`ThreadPoolTaskExecutor`는 `waitForTasksToCompleteOnShutdown` 기본값이 `false`, `awaitTerminationSeconds` 기본값이 `0`입니다. 종료 시 **진행 중인 태스크를 인터럽트하고 큐를 비웁니다.** `@Async`, `@Scheduled`, 직접 만든 폴러, 배치가 여기에 걸립니다.

| 설정 | 종료 시 동작 | 맞는 곳 |
|---|---|---|
| 기본 (wait=false, await=0) | 진행 중 태스크 인터럽트, 큐 폐기 | 결과를 잃어도 되는 작업 |
| wait=true, await=0 | 큐에 남은 것까지 전부 실행 | 큐가 짧고 유실이 안 되는 작업 |
| wait=true, await=20s | 전부 실행하되 20초까지만 기다림 | 짧은 큐 + 확실한 완료 |
| wait=false, await=20s | 새 작업 거절, 실행 중인 것만 최대 20초 대기 | 큐가 길고 실행 중 작업만 지키면 될 때 |

JDBC 호출은 인터럽트에 잘 반응하지 않습니다. 그래서 `awaitTerminationSeconds`를 주는 것만으로도 "끝나지 않은 채 죽는" 경우를 꽤 줄일 수 있습니다. 다만 결국 시간 상한이므로, 배치 하나가 20초를 넘지 않게 쪼개 두는 것이 근본 해결입니다.

### 6.2 워커 드레인 패턴

폴러·컨슈머처럼 직접 루프를 도는 워커는 `SmartLifecycle`로 드레인합니다. 핵심은 세 가지입니다. 새 작업 시작을 막고, 진행 중인 작업이 끝나면 `callback.run()`을 부르고, 그 콜백을 phase 타임아웃 안에 부릅니다.

```java
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.context.SmartLifecycle;
import org.springframework.stereotype.Component;

@Component
public class OutboxPoller implements SmartLifecycle {

    /** 웹서버 정지(MAX - 2048)보다 낮고, 실행기(MAX / 2)보다 높은 phase */
    static final int PHASE = SmartLifecycle.DEFAULT_PHASE - 4096;

    private static final Logger log = LoggerFactory.getLogger(OutboxPoller.class);

    private final AtomicBoolean running = new AtomicBoolean();
    private final AtomicBoolean draining = new AtomicBoolean();
    private final ScheduledExecutorService poller =
            Executors.newSingleThreadScheduledExecutor(r -> new Thread(r, "outbox-poller"));

    @Override
    public int getPhase() {
        return PHASE;
    }

    @Override
    public boolean isAutoStartup() {
        return true;
    }

    @Override
    public boolean isRunning() {
        return running.get();
    }

    @Override
    public void start() {
        running.set(true);
        poller.scheduleWithFixedDelay(this::pollOnce, 0, 500, TimeUnit.MILLISECONDS);
    }

    private void pollOnce() {
        if (draining.get()) {
            return; // 새 배치는 시작하지 않는다
        }
        try {
            drainBatch(); // 한 번에 최대 100건, 길어야 몇 초
        } catch (Exception e) {
            log.warn("outbox poll failed", e);
        }
    }

    @Override
    public void stop(Runnable callback) {
        draining.set(true);
        poller.shutdown(); // 진행 중인 태스크는 끝까지 실행된다
        new Thread(() -> {
            try {
                if (!poller.awaitTermination(20, TimeUnit.SECONDS)) {
                    log.warn("outbox poller did not finish within 20s");
                    poller.shutdownNow();
                }
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            } finally {
                running.set(false);
                callback.run(); // 이 콜백을 불러야 다음 phase로 넘어간다
            }
        }, "outbox-poller-stop").start();
    }

    @Override
    public void stop() {
        stop(() -> { });
    }
}
```

`callback.run()`을 부르지 않으면 Spring은 phase 타임아웃까지 기다린 뒤 경고를 남기고 다음 phase로 넘어갑니다. 종료가 매번 타임아웃만큼 길어지고, 그 사이 다른 빈의 종료도 밀립니다.

### 6.3 DataSource와 종료 순서

`stop()`은 `destroyBeans()`보다 먼저 실행됩니다. 그래서 **드레인 중에는 커넥션 풀이 아직 살아 있습니다.** 워커의 `stop()`에서 풀을 직접 닫지 마세요. `HikariDataSource`는 그 뒤 destroy 단계에서 닫힙니다.

`@PreDestroy`는 모든 lifecycle stop이 끝난 뒤 destroy 단계에서 실행됩니다. 간단한 정리에는 충분하지만, 웹서버 drain과의 순서를 맞춰야 한다면 `SmartLifecycle`을 쓰는 편이 낫습니다.

## 7. 한 벌로 붙여 보기

### 7.1 Deployment

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: order-api
spec:
  replicas: 4
  strategy:
    type: RollingUpdate
    rollingUpdate:
      maxSurge: 1
      maxUnavailable: 0
  minReadySeconds: 5
  template:
    metadata:
      labels:
        app: order-api
    spec:
      terminationGracePeriodSeconds: 60   # preStop 10 + drain 20 + 워커 20 + 여유 10
      containers:
        - name: app
          image: registry.example.com/order-api:1.8.3
          ports:
            - containerPort: 8080
          lifecycle:
            preStop:
              exec:
                command: ["/bin/sh", "-c", "sleep 10"]
          readinessProbe:
            httpGet:
              path: /actuator/health/readiness
              port: 8080
            periodSeconds: 5
            failureThreshold: 2
          livenessProbe:
            httpGet:
              path: /actuator/health/liveness
              port: 8080
            periodSeconds: 10
            failureThreshold: 3
```

`maxUnavailable: 0`과 `maxSurge: 1`은 새 파드가 준비된 뒤에 옛 파드를 지우게 합니다. `minReadySeconds`는 새 파드가 트래픽을 받기 시작한 뒤 실제로 안정적인지 조금 더 보는 값입니다. 이 둘은 502와 직접 관계는 없지만, 새 파드가 준비되지 않은 상태에서 옛 파드를 지우는 사고를 막습니다.

### 7.2 application.yaml

```yaml
server:
  shutdown: graceful        # Boot 3.4+ 기본값. 3.3 이하라면 반드시 명시한다

spring:
  lifecycle:
    timeout-per-shutdown-phase: 20s

management:
  endpoints:
    web:
      exposure:
        include: health
  endpoint:
    health:
      probes:
        enabled: true
      group:
        readiness:
          include: readinessState
```

`probes.enabled`는 쿠버네티스 환경에서 자동으로 켜지지만, 로컬에서도 같은 경로로 확인하려면 명시해 두는 편이 좋습니다. readiness 그룹에 DB 확인을 넣지 않는 것이 기본값이고, 그 기본값을 유지하는 편이 안전합니다.

### 7.3 실행기

```java
@Configuration
public class AsyncConfig {

    @Bean
    ThreadPoolTaskExecutor settlementExecutor() {
        ThreadPoolTaskExecutor executor = new ThreadPoolTaskExecutor();
        executor.setCorePoolSize(8);
        executor.setMaxPoolSize(8);
        executor.setQueueCapacity(50);
        executor.setThreadNamePrefix("settlement-");
        executor.setWaitForTasksToCompleteOnShutdown(false); // 새 작업은 거절
        executor.setAwaitTerminationSeconds(15);             // 실행 중인 것만 기다린다
        return executor;
    }
}
```

큐를 50으로 짧게 두고 "실행 중인 것만 기다리는" 조합입니다. 큐를 크게 두고 `wait=true`를 주면, 종료할 때 큐에 남은 작업을 전부 처리하느라 grace period를 넘기기 쉽습니다.

## 8. 검증 — 정말 0건인지 확인하는 방법

설정은 눈으로 읽어서는 맞는지 알 수 없습니다. 배포 중에 부하를 걸고 세어 봐야 합니다.

```bash
# 1) 부하를 걸어 둔 채로
hey -z 5m -c 100 https://api.example.com/actuator/health/liveness > /tmp/hey.txt &

# 2) 롤링 업데이트
kubectl rollout restart deploy/order-api
kubectl rollout status deploy/order-api

# 3) 상태 코드 분포 확인
grep -A6 'Status code distribution' /tmp/hey.txt
```

봐야 할 것은 네 가지입니다.

- **상태 코드 분포에 502/504가 0인가.** 간헐적이므로 100 동시 접속으로 5분은 돌려야 보입니다.
- **종료 로그에 드레인 구간이 찍히는가.** `Commencing graceful shutdown`과 `Graceful shutdown complete` 사이의 시간 차이가 실제 드레인 시간입니다.
- **종료 코드가 143인가, 137인가.** 137이면 예산이나 PID 1을 다시 보세요.
- **진행 중이던 느린 요청이 200으로 끝나는가.** 가장 확실한 검증입니다.

```bash
# 종료 중인 파드의 로그
kubectl logs -l app=order-api --timestamps --since=10m \
  | grep -E 'Commencing graceful shutdown|Graceful shutdown complete'

# 종료 코드
kubectl get pod <terminated-pod> -o jsonpath='{.status.containerStatuses[0].lastState.terminated.exitCode}{"\n"}'
```

느린 요청 검증은 이렇게 합니다. 응답에 3초가 걸리는 엔드포인트를 하나 두고, 요청을 보낸 직후 파드를 지웁니다. 그 요청이 200으로 끝나면 드레인이 동작하는 것입니다.

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://api.example.com/slow &
sleep 1
kubectl delete pod -l app=order-api --wait=false
wait
```

## 9. 증상별 트러블슈팅

| 증상 | 흔한 원인 | 확인 방법 | 해결 |
|---|---|---|---|
| 배포 중 간헐적 502 | preStop 없음 또는 너무 짧음 | 배포 중 동시 접속 부하 테스트 | preStop 10~60초, grace period 확보 |
| 특정 비율로 502가 계속 | ENTRYPOINT가 shell form | `/proc/1/cmdline` 확인 | exec form 또는 스크립트에 `exec` |
| 종료가 항상 137 | grace period < preStop + drain | `describe`의 `Last State` | 예산 재계산 |
| 종료가 매번 최대 시간을 꽉 채움 | callback 미호출 · 비데몬 스레드 잔존 | `Graceful shutdown complete` 유무 | phase 타임아웃·스레드 정리 |
| 배치가 중간에 끊김 | 실행기 기본값이 인터럽트 | 종료 로그의 인터럽트 흔적 | wait·await·phase 조정 |
| 종료 중 커넥션 풀 오류 | 워커가 풀을 먼저 닫음 | 종료 순서 로그 | 워커 `stop()`에서 풀을 닫지 않기 |
| readiness가 503인데 트래픽 계속 | 엔드포인트 제거는 컨트롤 플레인 몫 | EndpointSlice 상태 | preStop으로 시간 확보 |
| keep-alive 클라이언트가 끊김 | LB idle timeout > 서버 keep-alive | nginx·ALB 로그 | 두 값을 정렬 |
| 롤링이 지나치게 느림 | 드레이닝 대기 300초 + 긴 preStop | 배포 소요 시간 | 드레이닝 대기 30~60초로 |

## 10. 체크리스트

- [ ] `server.shutdown=graceful`이 켜져 있는가 (3.3 이하라면 명시했는가)
- [ ] `spring.lifecycle.timeout-per-shutdown-phase`가 가장 긴 요청보다 긴가
- [ ] `terminationGracePeriodSeconds` ≥ preStop + phase 타임아웃 + 여유인가
- [ ] `lifecycle.preStop`이 있는가, 경로에 맞는 길이인가
- [ ] ENTRYPOINT가 exec form인가 (`/proc/1/cmdline`으로 확인)
- [ ] readiness와 liveness 그룹이 분리돼 있고, liveness에 공유 의존성이 없는가
- [ ] 실행기 `waitForTasksToCompleteOnShutdown`·`awaitTerminationSeconds`가 의도대로인가
- [ ] 폴러·컨슈머가 `SmartLifecycle`로 드레인되고, phase가 웹서버보다 낮은가
- [ ] 워커가 DataSource를 직접 닫지 않는가
- [ ] 배포 중 부하 테스트로 502 0건을 확인했는가
- [ ] 종료 코드가 143인가 (137이면 예산·PID 1 재점검)
- [ ] 느린 요청이 종료 중에도 200으로 끝나는가

## 정리

- **Pod 종료는 두 갈래입니다.** kubelet은 즉시 SIGTERM을 준비하고, 컨트롤 플레인은 비동기로 엔드포인트를 뺍니다. `server.shutdown=graceful`은 후자를 기다려 주지 않습니다.
- **preStop이 그 시차를 흡수합니다.** 앱을 멈추는 장치가 아니라, 라우팅이 먼저 정리될 시간을 버는 장치입니다.
- **PID 1이 SIGTERM을 받아야 합니다.** shell form ENTRYPOINT는 137로 끝나고, 드레인은 시작조차 못 합니다.
- **예산은 preStop + drain + 여유입니다.** grace period는 둘을 합친 값보다 커야 하고, phase 타임아웃은 phase마다 붙습니다.
- **Spring의 종료는 phase 역순입니다.** 기본 phase 빈은 웹서버보다 먼저 죽고, 실행기는 웹서버 다음에 죽습니다. 워커는 그 사이에 두세요.
- **실행기와 폴러는 기본값이 기다리지 않습니다.** `waitForTasksToCompleteOnShutdown`·`awaitTerminationSeconds`·`SmartLifecycle`로 직접 드레인해야 합니다.

무중단 배포는 "설정 하나"로 끝나지 않습니다. 두 시스템의 시계를 맞추고, 그 사이에 들어갈 시간을 명시적으로 예약하는 일입니다. 한 번 60초짜리 예산을 정해 두면, 그 뒤로는 배포할 때마다 502를 세지 않아도 됩니다.

---

이 글과 함께 보면 좋은 글: [API 멱등성 키 실무 설계](/posts/idempotency-key-design/), [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/), [분산 락 실무 설계](/posts/distributed-lock-design/), [API Rate Limiting 실무 설계](/posts/api-rate-limiting-design/).
