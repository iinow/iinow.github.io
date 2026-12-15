---
layout: post
title: "JVM 메모리와 GC 실무 튜닝 — JDK 25 기준 G1GC vs ZGC, NMT, JFR 진단까지"
summary: "힙 사용률 60%인데 파드가 Exit 137로 죽었습니다. RSS를 만드는 힙 밖 메모리와 4종 OOM 구분, JDK 25 Compact Object Headers, G1GC·ZGC 튜닝, GC 로그·NMT·JFR 진단 순서까지 정리합니다."
image: /img/og/jvm-gc-memory-tuning-design.png
image_alt: "JVM 메모리와 GC 실무 튜닝 — JDK 25 기준 G1GC vs ZGC, NMT, JFR 진단까지"
category: 개발
lang: ko
ref: jvm-gc-memory-tuning-design
---

<dl class="facts">
  <div><dt>JDK 25</dt><dd>LTS</dd></div>
  <div><dt>헤더</dt><dd>64<small>비트</small></dd></div>
  <div><dt>G1</dt><dd>200<small>ms</small></dd></div>
  <div><dt>ZGC</dt><dd>1<small>ms</small></dd></div>
</dl>

## “힙은 60%인데 파드가 죽었습니다”

2GiB 메모리 limit을 준 파드가 하루에 두 번씩 `Exit 137`로 죽었습니다. 이상한 건 힙이었습니다. `jcmd GC.heap_info`로 확인한 힙 사용률은 60%를 넘은 적이 없고, GC 로그에도 `Pause Full` 한 줄이 없었습니다. 힙은 멀쩡한데 컨테이너만 죽고 있었습니다.

원인은 세 가지였습니다.

1. **힙 밖 메모리** — 동적 프록시와 CGLIB 클래스가 늘어 `Metaspace`가 120MB까지 커졌고, 커넥션 풀과 톰캣 스레드 300개가 각각 1MiB 스택을 예약했고, 이미지 처리용 `ByteBuffer.allocateDirect` 캐시가 `MaxDirectMemorySize`(설정하지 않아 최대 힙과 동일)까지 자유롭게 늘었습니다.
2. **잘못 잡은 힙 비율** — `-XX:MaxRAMPercentage=50`으로 힙 하나에 1GiB를 배정해 두고, 나머지 1GiB가 힙 밖과 페이지 캐시까지 감당하리라 기대했습니다.
3. **구분하지 못한 종료 코드** — `Exit 137`을 “힙 OOM”으로 읽었습니다. 커널의 cgroup OOM killer가 보낸 `SIGKILL`이었고, JVM은 `OutOfMemoryError`도, 힙 덤프도 남길 수 없었습니다.

JVM 메모리는 “힙을 얼마나 줄까”의 문제가 아니라 **힙 밖에서 무엇이 자라는지 세는 문제**입니다. 그래서 이 글은 GC 튜닝보다 진단에 먼저 무게를 둡니다.

1. **JDK 25에서 메모리·GC에 무엇이 바뀌었나** (1장)
2. **JVM 메모리 전체 구조 — RSS = 힙 + α** (2장)
3. **G1GC 실무 튜닝 — 기본값과 손대면 안 되는 곳** (3장)
4. **Generational ZGC — 언제 넘어가고 힙을 얼마나 주나** (4장)
5. **OOM 4종과 Exit 137을 구분하는 법** (5장)
6. **진단 3종: Unified GC Logging, NMT, JDK 25 JFR** (6장)
7. **운영 체크리스트** (7장)

## 1. JDK 25에서 메모리·GC에 무엇이 바뀌었나

JDK 25는 2025년 9월 16일에 나온 LTS입니다. 이 버전에서 메모리 운영에 직접 닿는 변화가 세 묶음 있습니다.

### 1.1 ZGC는 이제 모드가 하나뿐이다 (JEP 490)

JDK 24에서 ZGC의 **비세대(non-generational) 모드가 제거**됐습니다. 이제 `-XX:+UseZGC`만 주면 Generational ZGC가 뜹니다.

| 실행 옵션 | 실제 동작 |
|---|---|
| `-XX:+UseZGC` | Generational ZGC |
| `-XX:+UseZGC -XX:+ZGenerational` | Generational ZGC + obsolete 경고 |
| `-XX:+UseZGC -XX:-ZGenerational` | Generational ZGC + obsolete 경고 |

`ZGenerational`은 obsolete 옵션이라 경고만 찍고 무시되며, 예고된 대로 향후 릴리스에서 **인식조차 되지 않아 JVM이 뜨지 않게** 됩니다. 오래된 스크립트·Helm 차트·Dockerfile에 이 플래그가 남아 있다면 지금 지우세요. 경고는 로그에서 조용히 묻히고, 만료되는 날 갑자기 기동이 실패합니다.

### 1.2 Compact Object Headers가 제품 기능이 됐다 (JEP 519)

JDK 24에서 실험 기능이던 **Compact Object Headers**가 JDK 25에서 정식 제품 옵션이 됐습니다. `-XX:+UnlockExperimentalVMOptions` 없이 `-XX:+UseCompactObjectHeaders`만 주면 됩니다. 기본값은 여전히 꺼짐입니다.

무엇이 달라지나. 64비트 JVM의 객체 헤더는 원래 **mark word 8바이트 + 클래스 포인터 4바이트 = 96비트(12바이트)** 입니다. 이걸 **64비트(8바이트)** 로 줄입니다. 클래스 포인터가 mark word 안으로 들어가고, 대신 mark word가 클래스 포인터 22비트와 identity hash 31비트를 함께 담습니다. Project Valhalla용으로 4비트를 미리 비워 둡니다.

JEP 519가 인용한 측정값은 이렇습니다.

- SPECjbb2015에서 **힙 22% 절감, CPU 시간 8% 절감**
- 다른 설정의 SPECjbb2015에서 **GC 횟수 15% 감소**(G1·Parallel 모두)
- 병렬 JSON 파서 벤치마크 **실행 시간 10% 감소**

객체가 작아지면 힙이 줄고, 힙이 줄면 GC도 덜 돌고, 캐시 지역성도 좋아집니다. 다만 **모든 객체가 8바이트씩 줄어드는 건 아닙니다.** 객체 크기는 8바이트 정렬이라, 원래 4바이트 패딩이 있던 객체만 실제로 8바이트 줄고 `int` 하나짜리 객체는 그대로입니다. `HashMap.Node`(32→24바이트), `Long`(24→16바이트), `byte[12]`(32→24바이트) 같은 흔한 형태가 이득을 봅니다.

켤 때 세 가지를 같이 확인하세요.

```bash
# 1) 정말 켜졌는지
java -XX:+UseCompactObjectHeaders -XX:+PrintFlagsFinal -version | grep UseCompactObjectHeaders

# 2) CDS 아카이브가 짝을 맞추는지 (JDK 이미지에는 classes_coh.jsa 가 들어 있다)
java -XX:+UseCompactObjectHeaders -Xlog:cds -version | grep -i coh
```

3. **`-XX:-UseCompressedClassPointers`와 같이 쓰지 마세요.** 이 기능은 compressed class pointers를 전제로 합니다. 둘을 함께 주면 JVM은 **경고만 두 줄 남기고 조용히 기능을 끈 채 정상 종료 코드 0으로 뜹니다.** (`UseCompressedClassPointers` 자체도 JDK 25에서 deprecated 경고가 붙습니다.) `-Xmx`를 크게 잡아 compressed oops가 꺼지는 경우는 괜찮지만, 클래스 포인터를 끄는 조합은 아닙니다.

jlink로 만든 커스텀 런타임 이미지를 쓴다면 CDS 아카이브를 직접 만들어야 합니다. JDK 이미지에 들어 있는 `classes_coh.jsa`가 커스텀 이미지에는 없기 때문입니다.

```bash
jlink --add-modules java.base,java.logging --output /opt/jre
/opt/jre/bin/java -XX:+UseCompactObjectHeaders -Xshare:dump   # classes_coh.jsa 생성
```

앞서 다룬 AOT 캐시([Spring Boot Docker 이미지 최적화](/posts/spring-boot-docker-image-optimization/))도 같은 계열의 함정을 갖습니다. AOT 캐시는 만들 때의 플래그 조합(압축 oops·압축 클래스 포인터·compact headers)이 실행할 때와 다르면 거부됩니다. 이미지 안에서 한 번 트레이닝 런을 돌려 캐시를 만들었다면, 그 런과 실제 기동의 플래그를 **한 글자도 다르지 않게** 맞추세요.

그리고 다음 라운드가 예약돼 있습니다. **JEP 534(Compact Object Headers by Default)는 JDK 27에서 이걸 기본값으로** 만듭니다. 그때는 반대로 `-XX:-UseCompactObjectHeaders`로 끄게 됩니다. JVM을 올릴 때마다 `-XX:+PrintFlagsFinal`로 “내가 알던 기본값이 그대로인지” 확인하는 습관이 필요한 이유입니다.

### 1.3 JFR이 세 방향으로 좋아졌다 (JEP 518 · 509 · 520)

JDK 25의 JFR은 GC·메모리 진단에 바로 쓰이는 변화가 셋 있습니다.

- **JEP 518 — Cooperative Sampling.** 기존 JFR 실행 샘플러는 safepoint가 아닌 지점에서 스택을 비동기로 긁었습니다. 빠르지만 휴리스틱이 틀리면 JVM이 죽을 수 있었습니다. 이제 샘플러는 대상 스레드의 PC·SP만 기록해 큐에 넣고, 스레드가 **다음 safepoint에 도달했을 때** 스택을 복원합니다. safepoint bias는 보정하고, 네이티브 코드 실행 중에는 기존 방식을 유지합니다. ZGC처럼 동시 수집이 많은 힙에서 프로파일링이 안전해졌다는 뜻입니다.
- **JEP 509 — CPU-Time Profiling(실험, Linux).** 커널의 CPU 타이머를 써서 **CPU 사이클 기준**으로 샘플링합니다. `jdk.CPUTimeSample` 이벤트가 새로 생겼고, 네이티브 코드에서 쓴 CPU도 호출한 Java 메서드에 귀속됩니다. `@Experimental` 이벤트지만 **다른 실험 기능과 달리 `-XX:+UnlockExperimentalVMOptions`가 필요 없습니다.** 기본 throttle은 `500/s`, JDK의 `profile.jfc`에서는 `10ms`입니다. 샘플을 잃으면 `jdk.CPUTimeSamplesLost`가 그 수를 알려 줍니다.
- **JEP 520 — Method Timing & Tracing.** `jdk.MethodTiming`·`jdk.MethodTrace` 두 이벤트로 **특정 메서드의 호출 수·평균 시간·스택**을 바이트코드 계측으로 잽니다. 소스 수정도, 에이전트 설치도 필요 없습니다. 필터는 `java.util.HashMap::resize`처럼 쓰고, `::<clinit>`(모든 클래스의 정적 초기화), `com.example.OrderService`(클래스 전체), `@jakarta.ws.rs.GET`(애노테이션)도 됩니다.

## 2. JVM 메모리 구조 — RSS는 힙이 아니다

컨테이너가 보는 값은 `container_memory_working_set_bytes`(또는 `memory.current`)이고, 이건 **프로세스의 RSS**에 가깝습니다. JVM이 실제로 쓰는 메모리는 이렇게 쪼개집니다.

| 구역 | 무엇이 들어가나 | 기본값 / 제어 옵션 |
|---|---|---|
| Heap | 객체 | 최대 물리 메모리의 1/4 (`-XX:MaxRAMPercentage=25`), `-Xmx` |
| Metaspace | 클래스 메타데이터 | **상한 없음**(`-XX:MaxMetaspaceSize` 미설정 시) |
| Compressed class space | 클래스 포인터가 가리키는 공간 | 1GiB 예약 (`-XX:CompressedClassSpaceSize`) |
| Code cache | JIT 컴파일된 코드 | 240MiB (`-XX:ReservedCodeCacheSize`) |
| Direct memory | `ByteBuffer.allocateDirect`, NIO | **최대 힙과 동일**(`-XX:MaxDirectMemorySize` 미설정 시) |
| Thread stack | 스레드마다 스택 | 1MiB (`-Xss`, Linux/x64), **AArch64는 2MiB** |
| GC 자료구조 | remembered set, marking bitmap 등 | 힙 크기에 비례 |
| JVM 내부 | malloc/arena, 심볼, 어태치 리스너 등 | `-XX:NativeMemoryTracking`으로 확인 |

```mermaid
flowchart LR
  A["컨테이너 limit<br/>memory.max"] --> B["프로세스 RSS<br/>working set"]
  B --> C["Heap<br/>-Xmx"]
  B --> D["Metaspace<br/>무제한 기본"]
  B --> E["Code cache<br/>240MiB"]
  B --> F["Direct<br/>= -Xmx 기본"]
  B --> G["Thread stack<br/>1MiB × N"]
  B --> H["GC 구조 +<br/>JVM 내부"]
  C --> I["객체 8바이트 정렬<br/>헤더 12→8"]
  D --> J["클래스 로더 누수<br/>동적 프록시"]
  G --> K["AArch64 2MiB<br/>스레드 300개 = 600MiB"]
```

여기서 실무 감각으로 기억할 것은 세 가지입니다.

첫째, **힙 밖에도 수백 MB가 산다.** 스프링 부트 서비스에서 Metaspace 100~150MB, code cache 50~100MB, 스레드 스택(스레드 200개 × 1MiB = 200MB), direct buffer, GC 자료구조를 합치면 300~500MB는 우습게 나옵니다. 2GiB limit에 `MaxRAMPercentage=50`을 주면 힙 1GiB + 힙 밖 400MB로 이미 1.4GiB이고, 순간 할당과 페이지 캐시가 겹치면 137이 나옵니다.

둘째, **Metaspace는 기본이 무제한**입니다. 클래스 로더를 계속 만드는 코드(매 요청 프록시 생성, 리로딩, 스크립트 엔진)가 있으면 힙은 멀쩡한데 RSS만 우상향합니다. `-XX:MaxMetaspaceSize`를 걸면 문제가 OOM으로 드러나서 원인을 찾기 쉬워집니다.

셋째, **ARM에서는 스레드 스택이 두 배**입니다. Graviton·Ampere 같은 AArch64 노드에서 `-Xss` 기본값은 2MiB입니다. 같은 스레드 수인데 스택만 두 배로 잡힙니다. 가상 스레드를 쓰면 이 항목이 급감합니다([Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/)).

## 3. G1GC 실무 튜닝

G1은 JDK 9부터 기본 수집기입니다. 서버급 머신(프로세서 2개 이상, 물리 메모리 1792MB 이상)이면 별 설정 없이 G1이 뜹니다.

### 3.1 기본값을 먼저 외운다

JDK 25 문서의 G1 튜닝 기본값입니다. 튜닝은 이 값에서 “무엇을 왜 바꾸는지”를 정하는 일입니다.

| 옵션 | 기본값 | 의미 |
|---|---|---|
| `-XX:MaxGCPauseMillis` | 200 | 목표 최대 정지 시간 |
| `-XX:+G1UseAdaptiveIHOP` | on | IHOP를 관측으로 자동 조정 |
| `-XX:InitiatingHeapOccupancyPercent` | 45 | 관측이 쌓이기 전 초기 mark 시작 임계값 |
| `-XX:G1HeapRegionSize` | ergonomic | 약 2048개 리전, 최대 32MB, 사용자 지정 1~512MB(2의 거듭제곱) |
| `-XX:G1NewSizePercent` / `-XX:G1MaxNewSizePercent` | 5 / 60 | Young 크기 범위(현재 힙 대비) |
| `-XX:G1HeapWastePercent` | 5 | Mixed에서 남겨 둘 수 있는 미회수 공간 |
| `-XX:G1MixedGCCountTarget` | 8 | Space-Reclamation 단계를 몇 번의 GC로 나눌지 |
| `-XX:G1MixedGCLiveThresholdPercent` | 85 | 이보다 live가 많은 Old 리전은 Mixed에서 제외 |
| `-XX:GCTimeRatio` | 12 | GC 시간 목표 1/(1+12) ≈ 8% |

`GCTimeRatio=12`는 “GC에 8%까지 쓰겠다”는 뜻이고, 이 목표를 못 지키면 G1이 힙을 늘립니다. OpenJDK에서는 G1의 힙 리사이즈 정책을 고치면서 이 기본값을 24로 올리는 변경(JDK-8247843)이 통합됐습니다. 상위 JDK로 올릴 때는 `-XX:+PrintFlagsFinal`로 확인하세요. 기본값이 조용히 바뀌는 항목이 하나 늘었습니다.

### 3.2 `MaxGCPauseMillis`는 공짜가 아니다

200ms를 50ms로 낮추면 p99는 좋아지지만, G1은 목표를 맞추려고 Young을 작게 잡고 그만큼 **GC를 자주** 합니다. 처리량이 떨어지고 CPU 사용률이 올라갑니다. 실무 순서는 이렇습니다.

1. 먼저 **p99 지연과 GC 로그의 실제 pause**를 본다. 200ms 목표인데 실제 pause가 15~30ms라면 이미 충분하다.
2. pause가 목표를 넘나든다면 → 목표를 낮추기 전에 **힙이 부족한지**(`Pause Full`, `Evacuation Failure`) 본다.
3. 정말로 tail latency가 문제인 서비스라면 G1 pause를 깎는 대신 **ZGC로 옮기는 것**을 검토한다(4장).

### 3.3 Young 크기를 고정하면 pause 제어가 꺼진다

가장 흔한 실수입니다. JDK 25 문서는 이렇게 못 박습니다.

> `-XX:NewSize`와 `-XX:MaxNewSize` 중 **하나만 지정해도** Young 크기가 그 값으로 고정되며, **이것이 pause time 제어를 비활성화한다.**

`-Xmn`(=`-XX:NewSize`)이나 `-XX:NewRatio`로 Young을 못 박으면 G1은 목표 pause를 맞출 수단을 잃습니다. “Young이 자꾸 커졌다 작아졌다 해서 고정했다”는 이유로 `-Xmn`을 넣는 경우가 많은데, 그 순간 G1은 그냥 고정 크기로 도는 수집기가 됩니다. Young 크기는 `G1NewSizePercent`/`G1MaxNewSizePercent` **범위**로만 다루세요.

### 3.4 리전 크기와 Humongous 객체

G1은 힙을 같은 크기 리전으로 나눕니다. 기본은 힙을 약 2048개로 쪼개는 크기이고 최대 32MB입니다. 여기서 중요한 규칙 하나.

**리전 크기의 절반 이상인 객체는 Humongous로 분류되어 Old에 바로 할당되고, 원칙적으로 이동되지 않습니다.**

힙 8GiB면 리전은 4MiB, **2MiB 이상 배열은 전부 Humongous**입니다. 3MB짜리 `byte[]`를 초당 수백 개 만드는 서비스라면 Old에 Humongous 리전이 계속 쌓이고, G1은 이들을 옮기지 않고 liveness만 확인합니다. 조각화가 심해지고 Full GC 확률이 올라갑니다.

대응은 두 가지입니다.

- **객체를 줄인다** — 대용량 응답을 스트리밍하거나, 청크로 나누거나, `ArrayList` 재할당 대신 크기를 미리 잡습니다.
- **리전을 키운다** — `-XX:G1HeapRegionSize=16m`이면 Humongous 기준선이 8MiB로 올라가 3MB 배열은 일반 객체가 됩니다. 대신 리전 수가 줄어 병렬 수집 단위가 굵어지고, 빈 공간 낭비(리전 내부 조각)가 커질 수 있습니다.

### 3.5 Mixed GC가 안 돌면 Old가 쌓인다

G1은 Young-Only 단계와 Space-Reclamation 단계를 오갑니다. Old 점유가 IHOP를 넘으면 concurrent marking이 시작되고, 그 결과로 Mixed GC가 Old 리전까지 회수합니다. 여기서 회수가 안 되는 리전이 쌓이면 결국 Full GC입니다.

- `G1MixedGCLiveThresholdPercent=85` — live가 85%를 넘는 Old 리전은 아예 후보에서 빠집니다. 캐시처럼 “거의 다 살아 있는” Old가 많으면 이 값을 조금 올려 회수 범위를 넓힐 수 있지만, pause가 길어집니다.
- `G1HeapWastePercent=5` — 회수해 봐야 얻는 게 5% 미만이면 G1은 Space-Reclamation을 일찍 접습니다.
- `G1MixedGCCountTarget=8` — 후보 리전을 8번의 GC로 나눠 처리합니다. 값을 키우면 pause는 짧아지고 단계는 길어집니다.

Adaptive IHOP를 끄고 `InitiatingHeapOccupancyPercent`를 고정하는 선택은 **할당률이 급변하는 워크로드**에서 합니다. 관측이 느리게 따라가서 marking이 늦게 시작되면, 그 사이 Old가 차서 `Evacuation Failure`가 납니다.

### 3.6 로그에 이 줄이 보이면 다른 문제다

```
[9.740s][info][gc] GC(26) Pause Young (Normal) (G1 Evacuation Pause)
  (Evacuation Failure: Allocation/Pinned) 2159M->402M(3000M) 6.108ms
```

`Evacuation Failure`는 **살아 있는 객체를 옮길 목적지가 없었다**는 뜻입니다. 뒤에 붙는 원인이 둘입니다.

- `Allocation` — 목적지 공간 부족. 힙이 작거나, 할당률이 수집 속도를 앞질렀습니다.
- `Pinned` — `GetPrimitiveArrayCritical` 같은 JNI 호출로 객체가 고정되어 못 옮겼습니다(JEP 423 리전 고정). JNI를 쓰는 라이브러리(압축, 이미지, 암호화)가 있으면 이게 뜹니다.

Evacuation Failure가 반복되면 G1은 결국 Full GC(전체 압축)를 예약합니다. 이건 수 초가 걸릴 수 있고, 그 사이 서비스는 멈춥니다. 응급 처방은 힙 확대와 조각화 원인(Humongous·Pinned) 제거입니다.

## 4. Generational ZGC — 언제 넘어가고, 힙을 얼마나 주나

### 4.1 보장하는 것

ZGC는 **애플리케이션 스레드를 1밀리초 넘게 멈추지 않습니다.** 정지 시간이 힙 크기와 무관하고, 수백 MB부터 16TB까지 같은 특성을 유지합니다. JDK 24부터는 세대별 수집만 남아 Young/Old를 나눠 처리하므로, 이전 비세대 ZGC보다 처리량이 좋습니다.

### 4.2 가장 중요한 노브는 `-Xmx` 하나다

ZGC는 **동시 수집**입니다. GC가 도는 동안에도 애플리케이션은 계속 객체를 만듭니다. 그래서 힙에는 두 가지가 동시에 들어가야 합니다.

- **live set** — 회수되지 않고 살아남는 객체
- **할당 헤드룸** — GC가 도는 동안 새로 만들어질 객체

이 여유가 없으면 애플리케이션 스레드가 “메모리가 날 때까지” 기다립니다. 이게 **Allocation Stall**이고, ZGC에서 유일하게 긴 정지처럼 보이는 현상입니다. 공식 문서의 표현도 “줄 수 있는 만큼 주는 게 좋다, 다만 낭비는 싫다”입니다. 경험칙으로는 **live set의 2~3배**를 `-Xmx`로 잡고, stall이 보이면 더 올립니다.

### 4.3 평상시 메모리는 `SoftMaxHeapSize`로 줄인다

힙을 넉넉히 주면 유휴 시간에 메모리를 놀리는 셈입니다. 이때 쓰는 게 soft limit입니다.

```bash
# 평상시엔 4GiB까지만 쓰고, stall 위험이 있으면 5GiB까지 넘어간다
java -XX:+UseZGC -Xmx5g -XX:SoftMaxHeapSize=4g -jar app.jar
```

ZGC는 4GiB를 목표로 힙을 키우지 않으려 하지만, 4GiB로 버티다 애플리케이션이 멈출 것 같으면 5GiB까지 씁니다. 즉 **상한은 안전장치로 남기고 평상시 footprint만 낮추는** 방식입니다.

### 4.4 Uncommit과 지연

ZGC는 기본적으로 **쓰지 않는 메모리를 OS에 돌려줍니다**(`-XX:+ZUncommit`). 돌려주기 전 대기 시간 `-XX:ZUncommitDelay`의 기본값은 **300초**입니다.

주의할 점 두 가지.

- `-Xms`와 `-Xmx`를 같게 주면 uncommit이 **암묵적으로 꺼집니다**(최소 힙 아래로 줄일 수 없으므로).
- commit/uncommit 자체가 지연을 만들 수 있습니다. **극저지연이 목적이라면** `-Xms=-Xmx`에 `-XX:+AlwaysPreTouch`를 붙여 시작 시점에 전부 페이지 인하고, uncommit을 포기하는 쪽이 낫습니다.

C2 컴파일러의 코드 캐시와 마찬가지로, ZGC에서도 “메모리를 돌려주는 기능”은 footprint와 지연 사이의 거래입니다.

### 4.5 G1과 ZGC, 무엇을 고르나

| 상황 | G1GC | Generational ZGC |
|---|---|---|
| p99·p999 테일 레이턴시 | pause 10~200ms 변동 | **1ms 미만, 힙 크기 무관** |
| 처리량(같은 CPU) | **조금 더 높음** | 동시 수집 스레드가 CPU를 나눠 씀 |
| 메모리 효율 | **작은 힙에 유리** | live set + 헤드룸 필요 |
| 힙 크기 | 수십 GB까지 무난 | 수백 MB ~ 16TB |
| 높은 할당률(초당 GB) | Full GC 위험 | 헤드룸만 있으면 견딤 |
| 튜닝 난이도 | 옵션이 많고 서로 얽힘 | **`-Xmx` 하나로 대부분 해결** |
| 대표 선택 | 배치, 중소형 API, 메모리 빡빡한 파드 | 결제·검색·게임 서버, 대용량 힙 |

```mermaid
flowchart LR
  A["서비스 특성"] --> B{"p99 목표가<br/>10ms 미만인가"}
  B -->|"아니오"| C["G1GC 유지<br/>pause 200ms 기본"]
  B -->|"예"| D{"힙이<br/>4GiB 이상인가"}
  D -->|"아니오"| E["G1 먼저 조정<br/>pause 50~100ms 시도"]
  D -->|"예"| F["Generational ZGC<br/>-XX:+UseZGC"]
  F --> G["-Xmx = live set × 2~3<br/>SoftMaxHeapSize 로 평상시 절감"]
  G --> H{"Allocation Stall<br/>로그에 보이나"}
  H -->|"예"| I["-Xmx 확대<br/>ZUncommitDelay 조정"]
  H -->|"아니오"| J["Xms=Xmx +<br/>AlwaysPreTouch 검토"]
```

전환은 한 번에 하지 마세요. 같은 트래픽을 두 GC로 각각 30분씩 돌려 **p99·p999·처리량·RSS·CPU**를 비교하는 게 가장 확실합니다. ZGC는 CPU를 더 쓰므로, CPU limit이 빡빡한 파드에서는 처리량이 떨어질 수 있습니다. 힙을 늘릴 수 있는지, CPU에 여유가 있는지가 실제 결정 요인입니다.

## 5. OOM 4종과 Exit 137을 구분하는 법

`OutOfMemoryError`는 하나가 아닙니다. 메시지가 원인을 알려 주고, 대응이 완전히 다릅니다.

| 메시지 | 어디가 고갈됐나 | 확인 | 대응 |
|---|---|---|---|
| `Java heap space` | 힙 | `GC.heap_info`, 힙 덤프, GC 로그 | 힙 확대·누수 제거·`MaxRAMPercentage` 점검 |
| `Metaspace` | 클래스 메타데이터 | NMT `Class`, 로드된 클래스 수 추이 | 클래스 로더 누수 제거, `MaxMetaspaceSize` 설정 |
| `Compressed class space` | 클래스 포인터 공간(1GiB 예약) | NMT `Class`의 class space | `CompressedClassSpaceSize` 조정, 클래스 폭증 원인 제거 |
| `Direct buffer memory` | NIO direct buffer | `BufferPoolMXBean`(`java.nio:type=BufferPool,name=direct`) | `MaxDirectMemorySize` 명시, 버퍼 재사용 |
| `unable to create native thread` | 스레드/프로세스 한도 | 스레드 덤프, `pids.max`, `ulimit -u` | 스레드 풀 상한, 풀 공유, 스택 축소 |
| (메시지 없음) `Exit 137` | **cgroup 메모리** | `memory.events`, `dmesg`, working set | 힙 밖 포함 예산 재계산, 힙 비율 인하 |

`Exit 137`은 **128 + 9(SIGKILL)** 입니다. 컨테이너 메모리 한도를 넘어 커널이 프로세스를 즉사시킨 경우이고, JVM은 아무것도 남기지 못합니다. 힙 덤프도, `OutOfMemoryError` 스택도 없습니다. 그래서 “힙이 안 찼는데 죽는다”는 관측과 정확히 맞물립니다([쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/)).

JVM이 남기는 종료 코드도 구분에 쓸 수 있습니다.

- `-XX:+ExitOnOutOfMemoryError` → `OutOfMemoryError` 직후 **exit code 3**으로 즉시 종료 (`os::_exit(3)`)
- `-XX:+CrashOnOutOfMemoryError` → abort, `SIGABRT` 계열 코드(134)
- 둘 다 없으면 OOM은 **던지기만 하고** 스레드가 죽습니다. 워커 스레드가 죽어도 프로세스는 살아 있으니 “가끔 요청이 실패한다”는 증상이 됩니다.

`unable to create native thread`의 정확한 메시지는 JDK 11 이후 `unable to create native thread: possibly out of memory or process/resource limits reached`입니다(JDK 8은 `unable to create new native thread`). 원인은 힙이 아니라 **프로세스·스레드 한도**입니다. `pids.max`, `ulimit -u`, `kernel.threads-max`, `vm.max_map_count`, 또는 스택 메모리 부족입니다. `-Xmx`를 늘리면 오히려 이 오류가 더 빨리 납니다.

## 6. 진단 3종: Unified GC Logging, NMT, JDK 25 JFR

### 6.1 Unified GC Logging — 상시 켜 두는 것

JDK 9에서 GC 로그가 통합 로깅(`-Xlog`)으로 바뀌었습니다. `-Xloggc:`나 `-XX:+PrintGCDetails`는 더 쓰지 않습니다. 운영 표준으로는 이 정도를 권합니다.

```bash
-Xlog:gc*,gc+phases=debug:file=/var/log/app/gc.log:time,uptime,level,tags:filecount=5,filesize=20m
```

- `gc*` — `gc`로 시작하는 모든 태그(기본 정보·힙·pause·metaspace 등)
- `gc+phases=debug` — Evacuation의 `Ext Root Scanning`, `Object Copy` 등 하위 단계까지
- `filecount=5,filesize=20m` — 회전. 이게 없으면 디스크가 먼저 죽습니다.
- 컨테이너에서 stdout으로 모으려면 `-Xlog:gc*:stdout:time,uptime,level,tags`

읽는 순서는 이렇습니다.

1. `Pause Full`이 있는가 → 있으면 힙 부족·조각화·Evacuation Failure를 먼저 본다.
2. `Pause Young`의 `aM->bM(cM)`에서 **b(수집 후 생존)** 가 계속 커지는가 → 누수 의심.
3. pause 시간 분포 — 평균이 아니라 **최댓값**을 본다.
4. ZGC라면 `Allocation Stall` 문자열을 grep한다.

### 6.2 NMT — 힙 밖을 구역별로 세는 유일한 방법

```bash
# 기동 시 (summary 는 5~10% 성능 저하, detail 은 그보다 무겁다)
java -XX:NativeMemoryTracking=summary -jar app.jar

# 워밍업 후 기준점을 잡고
jcmd <pid> VM.native_memory baseline

# 30분 뒤 차이만 본다
jcmd <pid> VM.native_memory summary.diff
jcmd <pid> VM.native_memory detail.diff
```

`summary.diff`는 구역별 증감을 보여 줍니다. 문서의 예시를 축약하면 이렇습니다.

```
Total: reserved=33485260KB +28KB, committed=497784KB +96KB
-      Java Heap (reserved=30916608KB, committed=393216KB)
-          Class (reserved=1048702KB,  committed=254KB)
-         Thread (reserved=35984KB,    committed=1432KB +68KB)
-           Code (reserved=247729KB,   committed=7593KB)
-             GC (reserved=1209971KB,  committed=77267KB)
```

여기서 꼭 알아야 할 구분이 **reserved vs committed**입니다. `-Xms100m -Xmx1000m`이면 JVM은 1000MB를 **예약(reserved)** 하지만 실제로 **커밋(committed)** 하는 건 100MB입니다. 64비트에서 예약은 주소 공간일 뿐이고, 문제는 committed가 늘어날 때 생깁니다. 컨테이너 OOM은 committed 기준으로 납니다.

NMT가 **못 잡는 것**도 알아야 합니다. NMT는 JVM 내부 할당만 추적합니다. JNI 라이브러리나 서드파티 네이티브 코드의 `malloc`, JDK 클래스 라이브러리의 일부는 잡히지 않습니다. 그래서 “NMT 합계는 그대로인데 RSS는 는다”가 가능합니다. 그때는 `pmap`/`smaps_rollup`으로 anon 영역을 보고, 의심되는 JNI 라이브러리를 하나씩 빼 보는 수밖에 없습니다. NMT는 할당마다 머신 워드 2개를 헤더로 붙이므로, NMT 자체 사용량도 NMT에 잡힙니다.

### 6.3 JDK 25 JFR — 상시 켜도 되는 프로파일러

JFR은 기본 오버헤드가 1% 미만을 목표로 설계됐습니다. 운영에서 60~120초만 켜는 방식이 현실적입니다.

```bash
# 실행 중인 JVM에 붙여서 2분 기록
jcmd <pid> JFR.start name=heapcheck settings=profile duration=120s filename=/tmp/app.jfr

# 파일로 떨구기 / 중지
jcmd <pid> JFR.dump name=heapcheck filename=/tmp/app.jfr
jcmd <pid> JFR.stop name=heapcheck

# 힙 상태만 빠르게
jcmd <pid> GC.heap_info
jcmd <pid> GC.class_histogram
```

JDK 25에서 추가된 기능은 원인 추적에 바로 씁니다.

**CPU를 쓰는 곳 찾기(JEP 509).** Linux에서 CPU-시간 기준 프로파일을 켜려면 설정 파일을 만들고,

```bash
jfr configure --input "$JAVA_HOME/lib/jfr/profile.jfc" --output /tmp/cpu_profile.jfc \
  jdk.CPUTimeSample#enabled=true jdk.CPUTimeSample#throttle=20ms
jcmd <pid> JFR.start settings=/tmp/cpu_profile.jfc duration=4m filename=/tmp/cpu.jfr
jfr view cpu-time-hot-methods /tmp/cpu.jfr
```

**특정 메서드 시간 재기(JEP 520).** “이 메서드가 느린 게 맞나”를 샘플링이 아니라 **전수 계측**으로 확인합니다.

```bash
# 시작할 때부터 계측
java -XX:StartFlightRecording:method-timing=com.example.OrderService::<init>,filename=/tmp/init.jfr -jar app.jar

# 이미 도는 JVM에서
jcmd <pid> JFR.start method-timing=com.example.OrderService::placeOrder duration=60s filename=/tmp/m.jfr
jfr view method-timing /tmp/m.jfr
```

필터 문법은 단순합니다. `클래스`(그 클래스의 모든 메서드), `클래스::메서드`, `::메서드`(모든 클래스), `@애노테이션`(`@jakarta.ws.rs.GET`). 여러 개는 세미콜론으로 잇습니다. `java.io.FileDescriptor::<init>;java.io.FileDescriptor::close`처럼 쓰면 **파일 디스크립터 누수**를 생성·해제 짝으로 찾을 수 있습니다. 이건 이 글의 첫 장면(힙은 멀쩡한데 RSS만 느는 서비스)에서 가장 먼저 돌려 볼 도구입니다.

주의할 점 하나. Method Timing/Tracing은 바이트코드 계측이라 JFR의 “1% 미만” 약속 밖입니다. **소수 메서드에만**, 짧게 쓰세요. “많은 메서드를 한꺼번에” 재고 싶다면 그건 샘플링 프로파일러의 일입니다.

### 6.4 그래서 어떤 순서로 보나

```mermaid
flowchart LR
  A["파드가 죽거나<br/>RSS가 높다"] --> B{"종료 코드<br/>137 인가"}
  B -->|"예"| C["cgroup OOM<br/>힙 밖 포함 예산 계산"]
  B -->|"아니오"| D{"OOM 메시지가<br/>있는가"}
  D -->|"네"| E["5장 표로 구역 특정<br/>힙·Metaspace·Direct·Thread"]
  D -->|"없음"| F["GC 로그"]
  F --> G{"Pause Full<br/>Evacuation Failure"}
  G -->|"있음"| H["힙 부족·조각화<br/>Humongous/Pinned 확인"]
  G -->|"없음"| I["NMT baseline 후 diff<br/>구역별 증가 확인"]
  I --> J["JFR 로 CPU·메서드<br/>·할당 추적"]
```

## 7. 운영 체크리스트

- [ ] 컨테이너 limit 대비 힙 비율(`MaxRAMPercentage`)을 정했고, **힙 밖 300~500MB**를 예산에 넣었는가.
- [ ] `Metaspace`에 상한을 걸었는가(`MaxMetaspaceSize`). 무제한이면 원인 파악이 늦어진다.
- [ ] `-Xmn`·`-XX:NewRatio`로 Young을 고정하지 않았는가(G1 pause 제어가 꺼진다).
- [ ] GC 로그가 켜져 있고 **회전(filecount/filesize)** 되는가.
- [ ] `Exit 137`과 `OutOfMemoryError`를 구분해 모니터링하는가.
- [ ] `-XX:+HeapDumpOnOutOfMemoryError`와 `-XX:HeapDumpPath`가 **쓰기 가능한 볼륨**을 가리키는가(컨테이너 임시 디렉터리는 재시작과 함께 사라진다).
- [ ] `ExitOnOutOfMemoryError`/`CrashOnOutOfMemoryError` 중 무엇을 쓸지 정했는가(exit 3 vs abort).
- [ ] ZGC로 갈 때 live set의 2~3배를 `-Xmx`로 잡았는가, `Allocation Stall`을 로그에서 감시하는가.
- [ ] `-XX:-ZGenerational` 같은 obsolete 플래그가 남아 있지 않은가.
- [ ] Compact Object Headers를 켰다면 CDS 아카이브(`-Xlog:cds`)와 AOT 캐시 플래그 일치를 확인했는가.
- [ ] NMT `detail`을 상시 켜 두지 않았는가(5~10% 비용).
- [ ] JFR 상시 수집을 쓴다면 `settings`를 낮추고 파일 회전을 걸었는가.

## 마무리

JVM 메모리 튜닝은 “GC 옵션을 몇 개 넣는 일”이 아니라 **어디에 얼마가 있는지 세는 일**입니다. 힙 사용률 60%가 안심의 근거가 되지 못하는 이유는, 컨테이너가 죽이는 기준이 힙이 아니라 RSS이기 때문입니다. 반대로 ZGC로 옮겨 pause를 1ms 아래로 눌러도, 힙 밖에서 Metaspace가 자라면 똑같이 137로 죽습니다.

순서를 정리하면 이렇습니다. **로그를 켜고(GC 로그) → 구역을 세고(NMT) → 원인을 좁힌다(JFR).** 그 다음에야 G1의 pause 목표를 만지거나, ZGC로 갈지 정합니다. JDK 25는 이 순서에 도구를 세 개 더 얹어 줬습니다 — 헤더 8바이트 절감, 안전해진 JFR 샘플링, 코드 수정 없는 메서드 계측. 도구가 좋아질수록 “무엇을 재는지”를 먼저 정하는 사람이 이깁니다.

같이 보면 좋은 글: [쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/), [Spring Boot Docker 이미지 최적화](/posts/spring-boot-docker-image-optimization/), [Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/), [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/), [무중단 스키마 마이그레이션](/posts/zero-downtime-schema-migration/).
