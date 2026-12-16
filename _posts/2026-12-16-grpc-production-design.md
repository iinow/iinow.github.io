---
layout: post
title: "gRPC 실무 설계 — Protobuf 호환성, HTTP/2 로드밸런싱, Deadline·Keepalive와 Spring gRPC까지"
summary: "파드를 10개로 늘렸는데 CPU는 1번 파드에만 몰렸고, keepalive를 10초로 줄이자 too_many_pings로 연결이 끊겼습니다. Protobuf 호환성부터 HTTP/2 로드밸런싱, Deadline, Keepalive, Retry, Spring gRPC 1.0까지."
image: /img/og/grpc-production-design.png
image_alt: "gRPC 실무 설계 — Protobuf 호환성, HTTP/2 로드밸런싱, Deadline·Keepalive와 Spring gRPC까지"
category: 개발
lang: ko
ref: grpc-production-design
---

<dl class="facts">
  <div><dt>Keepalive</dt><dd>5분</dd></div>
  <div><dt>Jitter</dt><dd>±20%</dd></div>
  <div><dt>Spring gRPC</dt><dd>1.0</dd></div>
  <div><dt>grpc-java</dt><dd>1.77</dd></div>
</dl>

## “파드를 10개로 늘렸는데 1번 파드만 일합니다”

금요일 오전, 주문 서비스의 gRPC 서버 CPU 사용률이 90%를 찍어 HPA가 파드를 1개에서 10개로 늘렸습니다. 10분 뒤 대시보드를 보니 1번 파드만 90%, 나머지 9개는 2~3%였습니다. 트래픽은 그대로였고, 파드도 전부 Ready였습니다.

원인은 **gRPC 채널**이었습니다. gRPC는 HTTP/2를 쓰고, HTTP/2는 하나의 TCP 연결 안에 여러 RPC 스트림을 동시에 흘려보냅니다. 클라이언트는 장수명 연결 하나를 열어 두고 모든 요청을 그 위에 태웁니다. 쿠버네티스 `Service`(ClusterIP)는 L4에서 **연결이 맺어지는 순간에만** 파드를 고릅니다. 그래서 연결 하나가 1번 파드에 붙으면 뒤따르는 모든 스트림이 1번 파드로 갑니다. 파드를 늘려도 새 연결이 맺어질 일이 거의 없으니 스케일 아웃이 무력화됩니다.

그래서 “연결을 주기적으로 끊어 다시 붙게 하자”고 클라이언트 keepalive를 10초로 줄였습니다. 그랬더니 몇 분 뒤부터 이런 오류가 쏟아졌습니다.

```
UNAVAILABLE: HTTP/2 error code: ENHANCE_YOUR_CALM
  debug data: too_many_pings
```

서버는 기본적으로 클라이언트가 **5분에 한 번보다 자주** PING을 보내면 연결을 `GOAWAY`로 끊습니다. 장애를 고치려던 설정이 새 장애를 만든 것입니다.

이 두 사고는 모두 비즈니스 코드가 아니라 **연결 계층**에서 났습니다. gRPC는 HTTP/1.1 REST와 다른 기본값을 갖고 있고, 그 기본값을 모르면 운영에서 조용히 당합니다. 이 글은 아래 순서로 실무 기준을 정리합니다.

1. **Protobuf 스키마 진화와 호환성** (1장)
2. **HTTP/2 멀티플렉싱과 K8s L7 로드밸런싱** (2장)
3. **Deadline 전파와 서버 취소 처리** (3장)
4. **HTTP/2 PING Keepalive와 `too_many_pings`** (4장)
5. **Transparent Retry, Retry Policy, Retry Throttling** (5장)
6. **표준 에러 모델 vs Rich Error Model** (6장)
7. **Spring gRPC 1.0 실무 구성** (7장)
8. **실무 체크리스트 12항목** (8장)

## 1. Protobuf 스키마 진화와 호환성

gRPC API의 계약은 `.proto` 파일입니다. HTTP API에서 필드 이름을 바꾸는 일은 서버와 클라이언트를 함께 배포하면 끝나지만, Protobuf에서는 **필드 번호**가 와이어 포맷의 정체성이라 이야기가 다릅니다. 한 번 내보낸 필드 번호는 사실상 영구입니다.

### 1.1 필드 번호와 `reserved`

필드 번호는 1~536,870,911 범위이고, 그중 19,000~19,999는 Protobuf 구현을 위해 예약되어 있습니다. 번호 하나는 3비트 wire type과 함께 varint 태그로 인코딩됩니다.

| 필드 번호 | 태그 크기 |
|---|---|
| 1~15 | 1바이트 |
| 16~2047 | 2바이트 |

그래서 자주 쓰는 필드는 앞 번호에, 나중에 추가할 필드는 뒤 번호에 두는 것이 관례입니다. 앞 번호 15개를 다 쓰면 새 필드마다 1바이트가 더 붙습니다.

필드를 지울 때는 번호와 이름을 `reserved`에 남깁니다.

```proto
message Order {
  reserved 7, 9 to 11;
  reserved "legacy_note";

  string id = 1;
  int64 amount = 2;
  Status status = 3;
}
```

번호를 예약하지 않으면 미래의 누군가가 그 번호를 새 필드에 재사용할 수 있고, 그러면 옛 직렬화 데이터가 새 의미로 잘못 해석됩니다. 필드 이름을 예약하는 이유는 JSON·TextFormat 인코딩이 필드 이름을 그대로 쓰기 때문입니다. 이름과 번호는 한 `reserved` 문에 섞어 쓸 수 없습니다.

필드 번호를 바꾸는 것은 **필드를 지우고 새 필드를 추가하는 것과 같습니다.** “번호 순서를 예쁘게” 바꾸는 리팩터링이 가장 흔한 사고 원인입니다.

### 1.2 Wire-safe·Wire-compatible·Wire-unsafe

`protobuf.dev`의 proto3 가이드는 스키마 변경을 세 단계로 나눕니다.

```mermaid
flowchart TD
  A["스키마 변경"] --> B["Wire-safe<br/>필드 추가 · 삭제 + reserved<br/>enum 값 추가 · 새 oneof로 이동"]
  A --> C["Wire-compatible<br/>int32 ↔ int64, string ↔ bytes<br/>값 범위를 관리할 때만 안전"]
  A --> D["Wire-unsafe<br/>필드 번호 변경<br/>기존 oneof로 필드 이동"]
```

**Wire-safe** — 데이터 손실이나 파싱 실패 위험 없이 안전한 변경입니다.

- 새 필드 추가
- 필드 삭제(단, 해당 번호를 다시 쓰지 않도록 `reserved`)
- `enum`에 값 추가(언어에 따라 exhaustive switch가 컴파일에서 깨질 수는 있습니다)
- 단독 explicit presence 필드를 새 `oneof`의 멤버로 이동
- 필드가 하나뿐인 `oneof`를 explicit presence 필드로 변경

**Wire-compatible** — 같은 바이트를 양쪽에서 읽을 수는 있지만 해석이 손실될 수 있어 배포 순서를 관리해야 합니다.

| 변경 | 주의 |
|---|---|
| `int32`, `uint32`, `int64`, `uint64`, `bool` 상호 호환 | 64비트 값을 32비트로 읽으면 상위 비트가 잘립니다 |
| `sint32` ↔ `sint64` | ZigZag 인코딩끼리만 호환됩니다. 다른 정수 타입과는 호환되지 않습니다 |
| `fixed32` ↔ `sfixed32`, `fixed64` ↔ `sfixed64` | 같은 크기의 고정 인코딩끼리 |
| `string` ↔ `bytes` | 유효한 UTF-8일 때만. 메시지 ↔ `bytes`도 가능 |
| singular ↔ `repeated` | 숫자형은 packed 인코딩 때문에 일반적으로 안전하지 않습니다 |
| `enum` ↔ `int32` 등 | 인식하지 못하는 enum 값의 표현은 언어마다 다릅니다 |

**Wire-unsafe** — 옛 데이터를 새 스키마로, 또는 새 데이터를 옛 스키마로 읽으면 깨집니다.

- 기존 필드의 번호 변경
- 기존 `oneof`에 필드를 이동(단독 필드를 **새** `oneof`로 옮기는 것은 안전합니다)

실무 규칙은 간단합니다. **외부에 공개한 `.proto`는 wire-safe 변경만** 합니다. wire-compatible 변경은 “새 값을 쓰기 전에 모든 참여자가 새 스키마를 배포했다”는 것을 보장할 수 있을 때만 합니다.

### 1.3 proto3의 presence와 `edition = "2024"`

proto3의 기본 스칼라 필드는 **암묵적 presence**입니다. 값이 기본값(0, false, 빈 문자열)이면 직렬화되지 않고, 받는 쪽은 “명시적으로 0을 보냈는지, 아예 안 보냈는지” 구분할 수 없습니다. `optional`을 붙이면 **explicit presence**가 되어 `hasXxx()`로 설정 여부를 볼 수 있습니다.

| 구분 | 기본값 전송 | 설정 여부 판별 | 대표 용도 |
|---|---|---|---|
| implicit (proto3 기본) | 안 함 | 불가 | 대부분의 스칼라 |
| `optional` (explicit) | 설정 시 전송 | `hasField()` | PATCH, nullable 값 |
| 메시지 타입 | 미설정과 구분 | `hasField()` | 항상 presence 있음 |
| `oneof`·`repeated`·`map` | — | 존재 여부로 판별 | — |

proto3 문서는 `optional`을 “proto2·Editions와의 호환성을 위해 권장”이라고 적고 있습니다. “0과 미설정을 구분해야 하는 필드”라면 `optional`이 정답입니다.

최신 Protobuf는 `syntax` 대신 **`edition = "2024"`**(Protobuf Editions)를 씁니다. 2026년 12월 기준 최신 릴리스 에디션은 2024이고, 에디션은 파일·메시지·필드 단위로 `features.field_presence = EXPLICIT` 같은 기능 기본값을 정합니다. Editions는 기존 바이너리 와이어 포맷을 바꾸지 않습니다. 신규 `.proto`라면 `proto3`와 `edition = "2024"` 중 팀 표준을 정해 두고, 기존 파일은 `prototiller` 같은 도구로 점진 이전하는 편이 안전합니다.

## 2. HTTP/2 멀티플렉싱과 K8s L7 로드밸런싱

### 2.1 L4 `Service`가 스케일 아웃을 무력화하는 이유

HTTP/1.1에서 클라이언트는 보통 요청 하나가 연결 하나를 쓰고(keep-alive로 재사용은 해도 동시 요청은 연결별), 연결 풀을 만들어 여러 연결을 동시에 씁니다. 풀에 연결이 여러 개면 L4 로드밸런서가 연결마다 다른 파드로 보내 주므로 대략 고르게 분산됩니다.

HTTP/2는 다릅니다. **하나의 TCP 연결 안에 수십~수백 개의 스트림을 동시에 멀티플렉싱**합니다. gRPC 채널은 이 연결 하나를 유지하고, 모든 RPC를 그 위에 태웁니다. 쿠버네티스 `Service`(ClusterIP)는 kube-proxy가 만든 iptables·IPVS·nftables 규칙으로 DNAT를 한 번 수행하는 L4 장치이고, 그 선택은 **TCP 연결이 맺어질 때 한 번** 일어납니다. 연결 추적(conntrack)이 그 연결을 계속 같은 파드로 보냅니다.

```mermaid
sequenceDiagram
  participant C as gRPC 클라이언트
  participant S as Service (L4)
  participant P1 as 파드 1
  participant P2 as 파드 2
  C->>S: TCP 연결 맺기 (HTTP/2)
  S->>P1: 연결 시점에 파드 1로 DNAT
  C->>P1: 스트림 1..N 전부 파드 1로
  Note over P1: CPU 90%
  Note over P2: 유휴
  P1-->>C: GOAWAY (연결 수명 만료)
  C->>S: 새 TCP 연결
  S->>P2: 이번에는 파드 2로
```

파드를 늘려도 기존 클라이언트는 새 파드를 모릅니다. 새 연결이 맺어질 때만 확률적으로 새 파드가 뽑히고, 그마저도 오토스케일러가 파드를 늘리는 원인이 “기존 파드가 바쁘다”는 것이라면 이미 늦은 뒤입니다.

### 2.2 해법 ① L7 프록시에서 스트림 단위로 분산

가장 흔한 해법은 gRPC 앞에 HTTP/2를 이해하는 L7 프록시를 두는 것입니다.

- **Envoy** — HTTP/2 스트림 단위로 상위 클러스터에 분산합니다. Istio 사이드카·게이트웨이, Envoy Gateway 등이 이 경로입니다.
- **Istio** — 사이드카 Envoy가 아웃바운드 gRPC 연결을 받아 엔드포인트별로 스트림을 나눠 보냅니다.
- **Cilium** — eBPF 기반 L7 정책과 Envoy 연동으로 클러스터 안 gRPC 트래픽을 서비스 단위로 다룹니다.

장점은 클라이언트 코드를 바꾸지 않아도 된다는 것입니다. 클라이언트는 여전히 `서비스:포트` 하나만 바라봅니다.

대가는 분명합니다.

- **홉이 하나 늘어납니다.** 왕복 지연이 한 번 더 붙고, 응답 지연의 꼬리가 길어질 수 있습니다.
- **TLS 종료 비용**이 프록시로 옮겨가거나, end-to-end mTLS라면 두 번 종단합니다.
- **프록시가 HTTP/2를 제대로 말해야 합니다.** 프록시가 HTTP/1.1로 내려쓰면 멀티플렉싱 이점이 사라지고, keepalive PING은 프록시까지만 닿습니다.
- 운영할 것이 하나 늘어납니다(업그레이드, 리소스, 장애 격리).

### 2.3 해법 ② Headless Service + 클라이언트 사이드 로드밸런싱

쿠버네티스에는 `clusterIP: None`인 **Headless Service**가 있습니다. 이 서비스의 DNS는 가상 IP 하나가 아니라 **준비된 파드의 IP 목록**을 돌려줍니다.

```yaml
apiVersion: v1
kind: Service
metadata:
  name: order-service
spec:
  clusterIP: None
  selector:
    app: order-service
  ports:
    - name: grpc
      port: 9090
```

gRPC 클라이언트는 이 DNS를 주기적으로 다시 조회해서 주소 목록을 갱신하고, 요청을 연결이 아니라 **RPC 단위로** 파드에 분배합니다. grpc-java라면 채널 대상에 `dns:///order-service.default.svc.cluster.local:9090`을 주고 로드밸런싱 정책을 `round_robin`으로 지정합니다. Spring gRPC는 채널의 `default-load-balancing-policy` 기본값이 `round_robin`입니다.

더 고급 구성은 **xDS**입니다. gRPC 클라이언트가 xDS 제어 평면에서 엔드포인트·가중치·서킷 브레이킹 같은 정책을 받아 직접 로드밸런싱합니다. 서비스 메시 없이 클라이언트만으로 L7 수준의 제어를 하는 “proxyless gRPC”가 이 구조입니다.

두 해법을 정리하면 이렇습니다.

| 관점 | L7 프록시 (Envoy·Istio·Cilium) | Headless + 클라이언트 LB |
|---|---|---|
| 클라이언트 변경 | 없음 | 대상 주소·LB 정책 변경 |
| 추가 홉·지연 | 있음 | 없음 |
| TLS | 프록시에서 종료·재종단 | end-to-end 유지 |
| 세밀한 정책 | 라우팅·재시도·서킷 브레이킹을 프록시에서 | xDS 없으면 클라이언트 설정만 |
| 운영 부담 | 프록시·제어 평면 운영 | DNS TTL·재조회 동작 이해 필요 |
| 적합한 곳 | 여러 언어 클라이언트, 정책 중앙 관리 | 같은 스택·언어, 지연 민감 |

어느 쪽이든 **Service DNS의 TTL과 클라이언트의 재조회 주기**를 확인해야 합니다. JVM의 DNS 캐시(`networkaddress.cache.ttl`)와 gRPC 리졸버의 재조회가 맞물리지 않으면 파드가 죽은 뒤에도 한참 옛 주소로 갑니다. 헬스 체크·Readiness와 함께 보려면 [쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/)를 참고하세요.

### 2.4 서버 측 연결 수명 관리: `MAX_CONNECTION_AGE`

클라이언트 사이드 로드밸런싱을 쓰더라도, L4를 그대로 쓰더라도 서버 쪽에서 연결을 주기적으로 회전시키면 도움이 됩니다. gRPC 서버는 두 옵션으로 연결 수명을 정합니다.

- `MAX_CONNECTION_AGE` — 연결이 살 수 있는 최대 시간(기본 무한)
- `MAX_CONNECTION_AGE_GRACE` — 만료 후 진행 중인 RPC를 기다려 주는 유예 시간(기본 무한)

`MAX_CONNECTION_AGE`에 도달하면 서버는 클라이언트에 `GOAWAY`를 보내 “새 스트림은 보내지 마세요, 진행 중인 것은 유예 시간 안에 끝내겠습니다”라고 알립니다. 클라이언트는 새 연결을 만들고, 그 연결은 L4 `Service`를 거치며 다른 파드에 배정될 수 있습니다. 파드 하나가 비정상적으로 오래 붙들고 있는 연결을 끊는 안전장치로도 쓸 만합니다.

```java
NettyServerBuilder.forPort(9090)
    .maxConnectionAge(30, TimeUnit.MINUTES)
    .maxConnectionAgeGrace(5, TimeUnit.MINUTES);
```

Spring gRPC에서는 같은 값을 `spring.grpc.server.keep-alive.max-age`, `max-age-grace` 프로퍼티(또는 `ServerBuilderCustomizer`)로 설정합니다. Graceful shutdown과 겹치는 부분은 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)에서 이어집니다.

## 3. Deadline 전파와 서버 취소 처리

### 3.1 절대 시각 deadline, 홉을 건널 때는 timeout으로 변환

gRPC의 deadline은 “이 시점을 지나면 클라이언트가 응답을 기다리지 않겠다”는 **절대 시각**입니다. 서버 간 시계가 어긋날 수 있으므로, gRPC는 홉을 건널 때 deadline을 그대로 전달하지 않고 **남은 시간(timeout)**으로 변환해 전파합니다. 예를 들어 클라이언트가 2초 deadline으로 요청했고 첫 서버가 0.5초 쓴 뒤 다음 서버를 부르면, 다음 서버에는 1.5초 timeout으로 전달됩니다. 이미 흐른 시간이 차감되므로 서버 간 clock skew에 영향을 받지 않습니다.

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant A as 주문 서버
  participant B as 결제 서버
  C->>A: RPC (deadline 2초)
  Note over A: 0.5초 경과 후 결제 서버 호출
  A->>B: RPC (timeout 1.5초로 변환해 전파)
  Note over B: 남은 예산 1.5초
  C--xA: DEADLINE_EXCEEDED
  A--xB: CANCELLED 전파
```

이 전파는 Java·Go에서는 기본으로 켜져 있고, C++ 같은 구현에서는 명시적으로 켜야 합니다. 직접 구현한다면 `Context.current().getDeadline()`(grpc-java)에서 남은 시간을 꺼내 다음 호출에 걸면 됩니다.

### 3.2 기본값은 무제한이다

Deadline을 지정하지 않으면 gRPC에는 **기본 deadline이 없습니다.** 클라이언트는 응답이 올 때까지 사실상 영원히 기다릴 수 있고, 서버는 클라이언트가 이미 떠난 요청을 계속 처리합니다. 공식 문서는 네트워크 지연·서버 처리 시간에 대한 추정을 부하 테스트로 검증해 **클라이언트에서 항상 명시적으로 설정**하라고 못 박습니다.

```java
OrderReply reply = stub.withDeadlineAfter(2, TimeUnit.SECONDS)
    .createOrder(request);
```

Spring gRPC 채널 설정에는 `default-deadline`이 있어 채널 단위로 기본 deadline을 걸 수도 있습니다. 다만 “모든 RPC에 같은 deadline”은 대체로 틀립니다. 빠른 조회에 2초, 오래 걸리는 배치성 호출에 30초처럼 **메서드·용도별로 다른 예산**을 두고, 상위 호출의 예산을 넘지 않게 계층별로 나눠야 합니다([타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)).

만료되면 양쪽의 상태가 다릅니다.

- 클라이언트: `DEADLINE_EXCEEDED`
- 서버: 호출이 취소되어 `CANCELLED`로 처리됨

### 3.3 서버는 취소를 “확인”해야 멈춘다

중요한 함정이 있습니다. 서버는 deadline이 지나면 RPC를 자동으로 취소하지만, **애플리케이션이 띄운 작업을 강제로 멈춰 주지는 않습니다.** 핸들러가 이미 돌고 있는 루프·쿼리·외부 호출은 개발자가 취소를 확인하고 빠져나와야 합니다.

```java
public void createOrder(OrderRequest req, StreamObserver<OrderReply> resp) {
    Context ctx = Context.current();
    for (OrderLine line : req.getLinesList()) {
        if (ctx.isCancelled()) {
            return;  // 클라이언트가 이미 떠났다. 더 처리하지 않는다.
        }
        inventory.reserve(line);
    }
    ...
}
```

grpc-java에서는 `Context.current().isCancelled()`를 주기적으로 확인하거나 `Context.current().addListener(...)`로 취소 이벤트를 받습니다. Go에서는 `ctx.Done()`과 `ctx.Err()`를 확인합니다. 긴 스트리밍 RPC라면 deadline이 **스트림 전체**에 걸린다는 점도 기억하세요. 30분짜리 스트림을 deadline 없이 열면 연결이 끊길 때까지 살아 있고, deadline을 걸면 그 시각에 스트림이 통째로 끊깁니다. 스트리밍에는 heartbeat나 재개(resume) 설계를 함께 두는 편이 낫습니다. 긴 연결의 타임아웃은 [SSE vs WebSocket 실무 설계](/posts/sse-vs-websocket-realtime-design/)에서 다룬 프록시 유휴 타임아웃 문제와 같은 결입니다.

## 4. HTTP/2 PING Keepalive와 `too_many_pings` 방어

### 4.1 HTTP/2 PING과 gRPC keepalive 기본값

HTTP/2에는 `PING` 프레임이 있어, 데이터가 오가지 않는 연결도 살아 있는지 확인할 수 있습니다. gRPC의 keepalive는 이 PING을 주기적으로 보내고, 제한 시간 안에 ACK가 오지 않으면 연결을 끊는 방식입니다. 프록시나 NAT가 유휴 연결을 정리하기 전에 먼저 “죽은 연결”을 감지하는 데 씁니다.

공식 문서(`grpc.io/docs/guides/keepalive/`)의 기본값은 이렇습니다.

| 옵션 | 클라이언트 기본값 | 서버 기본값 |
|---|---|---|
| `KEEPALIVE_TIME` | `INT_MAX` (비활성) | 7,200,000ms (2시간) |
| `KEEPALIVE_TIMEOUT` | 20,000ms (20초) | 20,000ms (20초) |
| `KEEPALIVE_WITHOUT_CALLS` | false | — |
| `PERMIT_KEEPALIVE_WITHOUT_CALLS` | — | false |
| `PERMIT_KEEPALIVE_TIME` | — | 300,000ms (5분) |
| `MAX_CONNECTION_IDLE` | — | `INT_MAX` (무한) |
| `MAX_CONNECTION_AGE` | — | `INT_MAX` (무한) |
| `MAX_CONNECTION_AGE_GRACE` | — | `INT_MAX` (무한) |

즉 기본값에서 **클라이언트는 PING을 보내지 않고, 서버는 2시간마다 PING을 보내며, 클라이언트가 5분보다 자주 PING을 보내면 막습니다.**

### 4.2 `too_many_pings`는 서버의 방어선이다

서버는 들어오는 PING을 그냥 받아주지 않습니다. gRPC 서버는 “데이터·헤더 프레임을 보내지 않은 상태에서” 클라이언트가 `PERMIT_KEEPALIVE_TIME`(기본 5분)보다 짧은 간격으로 PING을 보내거나, 활성 스트림이 없는데 PING을 보내면(`PERMIT_KEEPALIVE_WITHOUT_CALLS=false`) 그 연결을 끊습니다. 끊을 때 보내는 프레임이 `GOAWAY`이고, HTTP/2 오류 코드는 `ENHANCE_YOUR_CALM`, 디버그 데이터가 `too_many_pings`입니다.

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant S as 서버
  C->>S: PING (호출 없음, 10초 간격)
  Note over S: PERMIT_KEEPALIVE_TIME 기본 5분
  S--xC: GOAWAY ENHANCE_YOUR_CALM too_many_pings
  Note over C: UNAVAILABLE로 표면화
```

클라이언트 입장에서는 이렇게 보입니다.

```
UNAVAILABLE: HTTP/2 error code: ENHANCE_YOUR_CALM
  debug data: too_many_pings
```

이 악명 높은 오류는 “서버가 이상하다”기보다 **클라이언트 설정이 서버의 허용치를 넘었다**는 뜻입니다. 공식 문서는 DDoS를 피하기 위해 “호출 없는 keepalive를 켜지 말고, 클라이언트 keepalive를 1분보다 훨씬 짧게 잡지 말라”고 경고합니다. [SSE vs WebSocket 실무 설계](/posts/sse-vs-websocket-realtime-design/)에서 본 “프록시 유휴 타임아웃보다 짧게 heartbeat를 보내라”는 조언과 겹치지만, gRPC에서는 **서버가 허락한 간격**을 먼저 봐야 합니다.

### 4.3 현실적인 keepalive 설정

| 상황 | 클라이언트 | 서버 |
|---|---|---|
| 기본값 유지 | keepalive 비활성 | 그대로 |
| 유휴 타임아웃이 60초인 LB·NAT 뒤 | `keepAliveTime` 30~60초, `keepAliveTimeout` 10~20초 | `permitTime`을 그보다 짧게 낮추거나 `permitWithoutCalls`를 명시적으로 허용 |
| 장시간 스트리밍 | 스트림이 있으면 keepalive가 더 잘 동작 | 서버 `time`(2시간)을 줄여 주기적 회전 |
| 불필요한 연결 유지 방지 | `keepAliveWithoutCalls=false` 유지 | `maxIdle`로 유휴 연결 정리 |

```yaml
spring:
  grpc:
    server:
      keep-alive:
        time: 2h          # 서버 PING 간격 (기본 2시간)
        timeout: 20s
        permit-time: 30s  # 이 서버가 허락하는 클라이언트 최소 PING 간격
        permit-without-calls: true
        max-age: 30m
        max-age-grace: 5m
    client:
      channels:
        order-service:
          address: dns:///order-service.default.svc.cluster.local:9090
          enable-keep-alive: true
          keep-alive-time: 30s
          keep-alive-timeout: 10s
          keep-alive-without-calls: true
```

여기서 두 값을 **짝으로** 맞추는 것이 핵심입니다. 클라이언트 `keep-alive-time`을 30초로 줄이면 서버 `permit-time`도 30초 이하로 낮춰야 합니다. 서버가 기본 5분인데 클라이언트만 30초로 바꾸면 4.2절의 `too_many_pings`가 그대로 재현됩니다. 반대로 서버 `permit-time`만 낮추고 문서화하지 않으면 다른 클라이언트 팀이 나중에 같은 함정에 빠집니다.

grpc-java 코드로는 이렇게 됩니다.

```java
ManagedChannelBuilder.forTarget("dns:///order-service:9090")
    .keepAliveTime(30, TimeUnit.SECONDS)
    .keepAliveTimeout(10, TimeUnit.SECONDS)
    .keepAliveWithoutCalls(true)
    .build();

NettyServerBuilder.forPort(9090)
    .permitKeepAliveTime(30, TimeUnit.SECONDS)
    .permitKeepAliveWithoutCalls(true);
```

## 5. Transparent Retry, Retry Policy, Retry Throttling

### 5.1 Transparent Retry는 정책 없이도 켜져 있다

gRPC의 재시도는 기본으로 활성화되어 있지만 **기본 재시도 정책은 없습니다.** 정책이 없어도 저수준 레이스에 대해서는 투명 재시도(Transparent Retry)를 합니다. 공식 문서(`grpc.io/docs/guides/retry/`) 기준으로 두 가지입니다.

- RPC가 클라이언트를 떠나지 않았다면 **무제한** 투명 재시도
- RPC가 서버 gRPC 라이브러리까지 도달했지만 애플리케이션 로직이 보지 못했다면 **한 번** 투명 재시도

두 번째는 네트워크 부하를 더하니 알아 두라고 문서가 명시합니다. 이 투명 재시도는 “서버가 처리하지 않았다는 것을 gRPC가 확신할 수 있을 때만” 일어납니다. 반대로 한 번이라도 서버 애플리케이션이 처리했을 수 있는 실패는 정책을 설정하지 않는 한 재시도하지 않습니다.

### 5.2 Retry Policy — 응답 헤더를 받기 전까지만

재시도 정책은 서비스 설정(service config)에 JSON으로 적습니다. 메서드 단위로 지정할 수 있습니다.

```json
{
  "methodConfig": [{
    "name": [{ "service": "order.OrderService" }],
    "retryPolicy": {
      "maxAttempts": 4,
      "initialBackoff": "0.1s",
      "maxBackoff": "1s",
      "backoffMultiplier": 2,
      "retryableStatusCodes": ["UNAVAILABLE"]
    }
  }]
}
```

- `maxAttempts`는 **첫 시도를 포함한 총 시도 횟수**입니다. 4면 재시도는 3번입니다.
- 백오프에는 ±20% 지터가 자동으로 붙습니다. `initialBackoff` 100ms면 첫 대기는 80~120ms 사이의 임의 값입니다.
- **응답 헤더를 받은 순간 RPC는 커밋**되고 더 이상 재시도하지 않습니다. 서버가 어떤 응답이든 헤더를 보냈다면 “처리했다”로 보는 것입니다.
- `retryableStatusCodes`에는 **멱등하게 재시도해도 안전한 코드만** 넣습니다. `UNAVAILABLE`이 대표적이고, `RESOURCE_EXHAUSTED`는 `RetryInfo`나 백오프 정책이 있을 때만 신중하게 넣습니다. `INVALID_ARGUMENT`·`PERMISSION_DENIED`처럼 재시도해도 결과가 같은 코드는 넣지 않습니다.

재시도는 원래의 deadline 예산 안에서 돕니다. 첫 시도가 1.9초를 쓰고 deadline이 2초라면 두 번째 시도는 0.1초도 못 쓰고 끝납니다. 재시도 정책을 넣을 때는 **전체 지연 예산과 재시도 횟수를 함께** 계산해야 합니다. 서킷 브레이커와의 조합은 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)에서 다룹니다.

### 5.3 Retry Throttling — 재시도 폭풍 방지

재시도는 서버가 과부하일 때 가장 위험합니다. gRPC 클라이언트는 서버별로 토큰을 세어 재시도를 제한할 수 있습니다.

```json
"retryThrottling": {
  "maxTokens": 10,
  "tokenRatio": 0.1
}
```

- `token_count`는 서버별로 시작값 `maxTokens`
- 실패한 RPC는 토큰을 1 감소
- 성공한 RPC는 `tokenRatio`만큼 증가
- `token_count`가 `maxTokens`의 절반 아래로 떨어지면, 회복될 때까지 재시도를 멈춤

`maxTokens: 10`, `tokenRatio: 0.1`이면 실패 10번으로 재시도가 중단되고, 성공 50번이 쌓여야 다시 재개됩니다. 이 숫자는 서버의 오류율과 트래픽 패턴을 보고 정해야 하며, 작은 값일수록 보수적입니다.

## 6. 표준 에러 모델 vs Rich Error Model

### 6.1 표준 17개 상태 코드와 네트워크 실패

gRPC의 표준 에러는 상태 코드 하나와 선택적 메시지입니다. 모든 언어 라이브러리가 지원하고 데이터 포맷(Protobuf 여부)에도 독립적입니다. 상태 코드는 `OK`를 포함해 17개입니다.

| 코드 | 의미 |
|---|---|
| `OK` (0) | 성공 |
| `CANCELLED` | 클라이언트가 취소 |
| `UNKNOWN` | 알 수 없는 오류(서버 예외 등) |
| `INVALID_ARGUMENT` | 잘못된 요청 값 |
| `DEADLINE_EXCEEDED` | deadline 만료 |
| `NOT_FOUND` | 대상 없음 |
| `ALREADY_EXISTS` | 이미 존재 |
| `PERMISSION_DENIED` | 권한 없음 |
| `RESOURCE_EXHAUSTED` | 쿼터·흐름 제어 한도 |
| `FAILED_PRECONDITION` | 현재 상태로는 수행 불가 |
| `ABORTED` | 동시성 충돌·트랜잭션 중단 |
| `OUT_OF_RANGE` | 범위 밖 |
| `UNIMPLEMENTED` | 서버에 구현되지 않음 |
| `INTERNAL` | 서버 내부 오류 |
| `UNAVAILABLE` | 일시적 사용 불가·셧다운 |
| `DATA_LOSS` | 데이터 손실·복구 불가 |
| `UNAUTHENTICATED` | 인증 실패 |

네트워크 실패는 문서에 나온 기준으로 두 갈래로 떨어집니다.

- deadline이 지나기 전에 아무 데이터도 전송되지 않았거나, 일부 데이터는 갔지만 deadline 안에 **다른 실패가 감지되지 않았다면** `DEADLINE_EXCEEDED`
- 요청 메타데이터 같은 **일부 데이터가 전송된 뒤 연결이 끊겼다면** `UNAVAILABLE`

같은 “응답 없음”이라도 어디까지 갔는지에 따라 코드가 달라지므로, 재시도 판단에서는 이 둘을 구분해야 합니다. `DEADLINE_EXCEEDED`는 이미 시간을 다 쓴 상태라 재시도해도 예산이 남지 않은 경우가 대부분입니다.

### 6.2 Rich Error Model — `google.rpc.Status`

상태 코드와 메시지만으로는 “어떤 필드가 왜 틀렸는지”를 전달하기 어렵습니다. Protobuf를 쓴다면 Google의 Rich Error Model을 쓸 수 있습니다. `google.rpc.Status`의 `details`에 `Any`로 메시지들을 담아 **트레일러 메타데이터(`grpc-status-details-bin`)** 로 보냅니다.

| 메시지 | 용도 |
|---|---|
| `BadRequest` | 필드별 위반 사항(`fieldViolations`) |
| `ErrorInfo` | 기계가 읽는 사유(`reason`), `domain`, `metadata` |
| `RetryInfo` | 재시도까지 기다릴 시간(`retryDelay`) |
| `QuotaFailure` | 쿼터 위반 상세 |
| `DebugInfo` | 디버그용 상세·스택 |
| `LocalizedMessage` | 로케일별 메시지 |
| `Help` | 도움말 링크 |

```java
com.google.rpc.Status status = com.google.rpc.Status.newBuilder()
    .setCode(io.grpc.Status.Code.INVALID_ARGUMENT.value())
    .setMessage("order amount is invalid")
    .addDetails(Any.pack(BadRequest.newBuilder()
        .addFieldViolations(BadRequest.FieldViolation.newBuilder()
            .setField("amount")
            .setDescription("must be greater than zero")
            .build())
        .build()))
    .build();

responseObserver.onError(StatusProto.toStatusRuntimeException(status));
```

클라이언트는 `StatusProto.fromThrowable(t)`로 `com.google.rpc.Status`를 꺼내 `details`를 `is(BadRequest.class)`처럼 언팩합니다.

### 6.3 Rich Error Model의 트레이드오프

공식 문서는 확장 에러 모델을 쓸 때 다음을 경고합니다.

- **언어별 지원 편차** — C++, Go, Java, Python, Ruby는 지원하지만 Node.js·grpc-web 등은 이슈 단계이고, grpc-core(C)는 아예 지원할 계획이 없습니다. “상세는 있지만 읽을 수 없는 클라이언트”가 생깁니다.
- **프록시·로거 가시성 부족** — 기존 HTTP 프록시, 로거, 표준 HTTP 요청 처리기는 트레일러의 상세를 보지 못합니다. “이 오류가 몇 건인지” 모니터링하려면 상태 코드에 의존해야 합니다.
- **HTTP/2 헤더 압축 효율 저하** — 트레일러에 매번 다른 상세가 실리면 HPACK 캐시 미스가 늘고, 헤더 블로킹(head-of-line blocking)에 영향을 줍니다.
- **헤더 크기 한도** — 상세가 커지면 max headers size 한도를 넘어 **원래의 상태 코드마저 잃을 수 있습니다.**

실무 기준은 이렇습니다. **제어 흐름과 재시도 판단은 표준 상태 코드로** 하고, 상세는 **사람이 읽거나 클라이언트가 필드 단위로 폼 오류를 표시할 때만** 작은 크기로 붙입니다. Spring MVC의 [RFC 9457 Problem Details](/posts/spring-boot-error-handling-problem-details/)와 비슷한 역할이지만, gRPC의 상세는 트레일러에 실리는 이진 메타데이터라는 점에서 헤더 한도·가시성이라는 제약이 더합니다.

## 7. Spring gRPC 1.0 실무 구성

### 7.1 버전과 의존성

Spring gRPC `1.0.0`은 2025년 12월 4일 GA 되었습니다. Spring Boot 4 / Spring Framework 7을 지원하고, Java 25(LTS)를 받아들이면서 Java 17 베이스라인은 유지하며, JSpecify 기반 null 안전성을 적용했습니다. 이 BOM이 관리하는 버전은 `io.grpc:grpc-bom` 1.77.0, `protobuf-java` 4.33.1입니다.

```groovy
dependencies {
    implementation platform("org.springframework.grpc:spring-grpc-dependencies:1.0.0")
    implementation "org.springframework.grpc:spring-grpc-spring-boot-starter"
}
```

주의할 점이 하나 있습니다. `org.springframework.grpc:spring-grpc-spring-boot-starter`는 **1.0 릴리스와 동시에 deprecated 표시**가 됐습니다. 자동 구성이 원래 Spring Boot 4.0에 들어갈 예정이었는데 일정이 밀려 Spring gRPC 쪽에 남아 있던 것이고, 1.1.0(Spring Boot 4.1)에서 Spring Boot로 옮겨갈 예정이라고 공지했습니다. 실제로 2026년 12월 기준 최신은 `1.1.2`이고, 1.1 라인에서는 이 스타터 좌표가 더 이상 배포되지 않습니다. 1.0을 쓰는 프로젝트라면 deprecated는 “곧 이동한다는 예고”일 뿐이라 당장 불편은 없지만, 업그레이드 계획에는 반영해야 합니다.

### 7.2 서버

서버는 `BindableService` 빈을 하나 이상 등록하면 됩니다. 생성된 `ImplBase`를 상속한 클래스에 `@Service`를 붙이는 것이 가장 간단합니다.

```java
@Service
class OrderGrpcService extends OrderServiceGrpc.OrderServiceImplBase {
    @Override
    public void createOrder(OrderRequest request, StreamObserver<OrderReply> responseObserver) {
        ...
    }
}
```

기본 포트는 **9090**입니다. `io.grpc:grpc-services`를 클래스패스에 추가하면 gRPC Health 서비스(와 Reflection)가 자동 구성됩니다. `BindableService`가 하나 이상 있으면 서버 쪽 gRPC Health가 기본으로 켜지고, 없으면 `spring.grpc.server.health.enabled=true`로 명시해야 합니다. 헬스 상태 갱신은 `HealthStatusManager` 빈으로 합니다.

서버를 조작할 때는 `ServerBuilderCustomizer`나 Spring gRPC 프로퍼티를 씁니다. `spring.grpc.server.port`, `keep-alive.time`, `permit-time`, `max-age`, `shutdown-grace-period`(기본 30초) 등이 있습니다. 예외는 `GrpcExceptionHandler` 빈으로 일관되게 처리할 수 있습니다.

### 7.3 클라이언트

클라이언트는 `GrpcChannelFactory`로 채널을 만들거나, `@ImportGrpcClients`로 스텁 빈을 자동 생성합니다. Spring Boot 애플리케이션에서는 기본 스캔이 이미 같으므로 바꿀 게 없다면 어노테이션을 달지 않아도 됩니다.

채널은 이름으로 설정합니다.

```yaml
spring:
  grpc:
    client:
      channels:
        order-service:
          address: dns:///order-service.default.svc.cluster.local:9090
          default-load-balancing-policy: round_robin
          default-deadline: 2s
          enable-keep-alive: true
          keep-alive-time: 30s
          keep-alive-timeout: 10s
      default-channel:
        address: localhost:9090
```

`spring.grpc.client.channels.<name>.address`가 주소이고, 이름을 주지 않을 때 쓰는 기본 채널은 `spring.grpc.client.default-channel.*`입니다. 재시도·서비스 설정처럼 프로퍼티로 표현하기 어려운 것은 `GrpcChannelBuilderCustomizer`에서 설정합니다.

```java
@Bean
@Order(100)
<T extends ManagedChannelBuilder<T>> GrpcChannelBuilderCustomizer<T> retryAndKeepalive() {
    return (name, builder) -> builder
        .enableRetry()
        .keepAliveTime(30, TimeUnit.SECONDS)
        .keepAliveTimeout(10, TimeUnit.SECONDS)
        .keepAliveWithoutCalls(true);
}
```

**함정이 하나 있습니다.** 공식 문서는 커스터마이저 안에서 `builder.build()`를 호출하지 말라고 경고합니다. 채널 생성과 `build()`는 채널 팩토리가 맡으므로, 직접 부르면 고아 채널이 생깁니다. 같은 이유로 `builder.intercept(...)`도 커스터마이저보다 인터셉터 빈(`@GlobalClientInterceptor`)이나 `ChannelBuilderOptions`를 쓰라는 안내가 있습니다.

### 7.4 테스트 — `spring-grpc-test`와 in-process 서버

gRPC 서버 테스트는 네트워크 포트를 열지 않고 애플리케이션 안에서 서버와 클라이언트를 주고받을 수 있습니다. `spring-grpc-test`를 추가하면 `@SpringBootTest`에서 gRPC 서버가 in-process로 뜨고, `GrpcChannelFactory`로 만든 클라이언트가 그 서버에 붙습니다.

```java
@SpringBootTest
@AutoConfigureInProcessTransport
class OrderGrpcTest {
    @Autowired
    OrderServiceGrpc.OrderServiceBlockingStub stub;
    ...
}
```

채널 대상이 `in-process:<name>`이면 `InProcessGrpcServerFactory`(와 in-process 채널 팩토리)를 사용합니다. `io.grpc:grpc-inprocess` 의존성이 필요하고, Spring gRPC는 일반 Netty 서버 팩토리와 함께 in-process 팩토리를 자동 구성합니다. 테스트 외에 “같은 JVM 모듈 간 통신”에도 쓸 수 있습니다.

## 8. 실무 체크리스트

- [ ] `.proto`에서 필드를 지울 때 번호와 이름을 `reserved`에 남겼는가. 번호를 재사용한 적이 없는가.
- [ ] 외부에 공개한 `.proto`는 wire-safe 변경만 하고 있는가. `int32`→`int64` 같은 호환 변경은 배포 순서를 관리하는가.
- [ ] “0과 미설정을 구분해야 하는 필드”에 `optional`을 붙였는가. JSON으로 노출되는 필드 이름을 함부로 바꾸지 않았는가.
- [ ] K8s에서 gRPC `Service`가 L4 ClusterIP로만 되어 있지 않은가. L7 프록시나 Headless Service + 클라이언트 LB를 쓰고 있는가.
- [ ] 서버 `keep-alive.max-age`·`max-age-grace`로 연결을 주기 회전시키고 있는가.
- [ ] 클라이언트 모든 RPC에 deadline이 있는가. 상위 deadline을 넘지 않게 전파되는가.
- [ ] 서버 핸들러가 `Context.current().isCancelled()`(또는 `ctx.Done()`)를 확인해 취소 시 작업을 멈추는가.
- [ ] 클라이언트 keepalive 간격이 서버 `permitTime`(기본 5분) 이상이거나, 서버 `permitTime`을 낮춰 짝으로 맞췄는가.
- [ ] `keepAliveWithoutCalls`를 켰다면 서버의 `permitWithoutCalls`도 함께 허용했는가.
- [ ] 재시도 정책에 멱등 안전한 상태 코드만 넣었는가. `retryThrottling`으로 폭주를 막았는가.
- [ ] 에러 상세는 작게 유지하고, 재시도·모니터링 판단은 표준 상태 코드로 하고 있는가.
- [ ] Spring gRPC 스타터 버전을 확인했고, `GrpcChannelBuilderCustomizer` 안에서 `.build()`를 부르지 않았는가.

## 마무리

처음의 장애는 두 개의 기본값에서 시작했습니다. **HTTP/2는 연결 하나에 모든 RPC를 싣고, K8s L4 Service는 연결을 한 번만 고릅니다.** 그리고 서버는 **5분보다 자주 오는 PING을 연결을 끊어서** 막습니다. 둘 다 비즈니스 로직과는 무관하지만, 모르면 장애 대응이 오히려 장애를 키웁니다.

gRPC 실무 설계를 한 줄로 줄이면 이렇습니다.

1. **스키마는 계약이다.** 필드 번호는 다시 쓰지 않고, 삭제는 `reserved`로 묶어 둡니다.
2. **연결이 아니라 스트림을 분산하라.** L7 프록시 또는 Headless + 클라이언트 LB, 그리고 `MAX_CONNECTION_AGE`.
3. **Deadline은 클라이언트마다, 홉마다 남은 시간으로.** 서버는 취소를 확인해야 멈춥니다.
4. **Keepalive는 서버와 짝으로.** `too_many_pings`는 클라이언트 설정 오류의 이름입니다.
5. **재시도는 정책·지터·스로틀링과 함께.** 그리고 Spring gRPC 1.0에서는 이 모든 것을 프로퍼티와 채널 커스터마이저로 겹쳐 설정합니다.

같이 보면 좋은 글: [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/), [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/), [쿠버네티스 Probe와 리소스 제한 실무 설계](/posts/k8s-probes-and-resources-design/), [SSE vs WebSocket 실무 설계](/posts/sse-vs-websocket-realtime-design/), [Spring Boot 예외 처리와 RFC 9457 Problem Details](/posts/spring-boot-error-handling-problem-details/).
