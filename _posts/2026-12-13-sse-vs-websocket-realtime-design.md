---
layout: post
title: "SSE vs WebSocket 실무 설계 — 실시간 알림·LLM 스트리밍부터 Nginx 버퍼링, ALB 타임아웃, Spring SseEmitter까지"
summary: "실시간 알림과 LLM 스트리밍은 대부분 SSE로 충분합니다. 브라우저 6개 연결 한도, Nginx 버퍼링, ALB 60초 유휴 타임아웃, Spring SseEmitter의 IOException 규칙까지 실패 지점을 정리했습니다."
image: /img/og/sse-vs-websocket-realtime-design.png
image_alt: "SSE vs WebSocket 실무 설계 — 실시간 알림·LLM 스트리밍부터 Nginx 버퍼링, ALB 타임아웃, Spring SseEmitter까지"
category: 개발
lang: ko
ref: sse-vs-websocket-realtime-design
---

<dl class="facts">
  <div><dt>기본 선택</dt><dd>SSE</dd></div>
  <div><dt>브라우저 한도</dt><dd>6<small>HTTP/1.1</small></dd></div>
  <div><dt>ALB 유휴</dt><dd>60<small>초</small></dd></div>
  <div><dt>Nginx 버퍼</dt><dd>on<small>기본</small></dd></div>
  <div><dt>하트비트</dt><dd>15~30<small>초</small></dd></div>
</dl>

## "개발에서는 되는데 운영에서만 60초마다 끊긴다"

알림 기능을 붙이고 로컬에서 잘 되는 것을 확인했습니다. 그런데 운영에 올리자 증상이 넷으로 갈라졌습니다.

1. **정확히 60초마다 재연결 로그가 찍힙니다.** 사용자는 "알림이 좀 늦다"고만 말합니다.
2. **LLM 응답이 토큰 단위로 흐르지 않고, 끝난 뒤 한 덩어리로 나타납니다.** 스트리밍을 켜 놓았는데 체감은 그대로입니다.
3. **탭을 몇 개 열면 그 사이트의 일반 API 요청까지 멈춥니다.** 새로고침하면 잠깐 괜찮아집니다.
4. **서버 로그에 `IOException`이 쌓이고, 그 뒤로는 emitter가 정리되지 않습니다.** 재배포할 때 활성 연결 때문에 종료가 늦어집니다.

네 증상의 원인은 서로 다르고, 코드 한 줄로는 잡히지 않습니다. 순서대로 브라우저(2·3번), 프록시와 로드밸런서(1·2번), 서버(4번)에서 각각 다른 계약을 어기고 있기 때문입니다. 이 글은 SSE를 기본으로 잡고, 그 위에서 실제로 깨지는 지점을 계층 순서대로 정리합니다.

## 1. 먼저 프로토콜을 고른다

### 1.1 한 장 비교

| 항목 | SSE | WebSocket |
|---|---|---|
| 전송 | HTTP 응답 스트림(`text/event-stream`) 하나를 계속 씀 | HTTP로 시작해 TCP 연결을 업그레이드(`101`) |
| 방향 | 서버 → 클라이언트 단방향 | 양방향 |
| 재연결 | `EventSource`가 자동. `retry:`·`Last-Event-ID` 지원 | 직접 구현(백오프·재구독·상태 복구) |
| 메시지 형식 | UTF-8 텍스트. 줄 단위(`data:`, `event:`, `id:`) | 텍스트·바이너리 프레임 |
| 프록시 통과 | 일반 HTTP 응답이라 대체로 그대로 통과(버퍼링만 끄면 됨) | 업그레이드 헤더를 막는 프록시·LB에서 실패 |
| 인증 | 쿠키(=`withCredentials`) 또는 URL 파라미터. 헤더는 불가 | 핸드셰이크 요청에 헤더·쿠키 사용 가능 |
| 브라우저 API | `EventSource`, `fetch` 스트림 | `WebSocket` |
| 서버 비용 | 연결당 HTTP 요청 1개(비동기 처리) | 연결당 소켓·세션 상태 |
| 잘 맞는 곳 | 알림, 피드, 진행률, LLM 토큰, 배포 상태 | 채팅, 협업 편집, 게임, 양방향 저지연 |

### 1.2 알림·피드·LLM에는 SSE가 기본값이다

서버가 보내기만 하면 되는 트래픽이 대부분입니다. 알림, 타임라인 갱신, 작업 진행률, LLM 토큰 스트리밍은 모두 "클라이언트가 한 번 요청하고, 서버가 여러 번 응답"하는 모양입니다. 이 모양에는 SSE가 맞습니다.

- **인프라가 그대로다.** 새 프로토콜이 아니라 HTTP 응답 하나입니다. 기존 인증·로깅·WAF·관측이 거의 그대로 적용됩니다.
- **재연결이 이미 구현돼 있다.** 연결이 끊기면 브라우저가 알아서 다시 붙고, 마지막으로 받은 `id`를 `Last-Event-ID` 헤더로 보냅니다. WebSocket에서 이걸 직접 만들면 백오프·중복 제거·상태 복구를 모두 떠안게 됩니다.
- **디버깅이 쉽다.** `curl -N`으로 그대로 읽힙니다. WebSocket은 프레임을 까 보는 도구가 따로 필요합니다.

### 1.3 WebSocket이어야 하는 경우

반대로 다음은 SSE로 버티면 비용이 커집니다.

- **초당 여러 번 왕복한다.** 채팅 타이핑 표시, 커서 공유, 게임 입력처럼 지연에 민감한 양방향 트래픽입니다. SSE로 하면 왕복마다 HTTP 요청을 새로 만들어야 합니다.
- **바이너리를 보낸다.** SSE는 UTF-8 텍스트만 됩니다. 오디오·이미지 조각은 Base64로 부풀리지 말고 WebSocket을 씁니다.
- **서버가 먼저 밀어 넣는 양이 많고, 클라이언트도 계속 말해야 한다.** 협업 에디터가 대표적입니다.

### 1.4 절반씩 섞는 패턴

LLM 채팅처럼 "프롬프트는 크고(POST), 응답은 스트림"인 경우가 흔합니다. `EventSource`는 GET만 되므로 두 가지로 나눕니다.

- **POST로 프롬프트를 보내고, 응답 본문을 `fetch` + `ReadableStream`으로 읽는다.** SSE 형식 파서만 직접 들고 오면 됩니다. 헤더도 실을 수 있습니다.
- **세션을 먼저 만들고(POST), 그 세션의 이벤트 스트림을 `EventSource`로 연다(GET).** 재연결을 브라우저에 맡기고 싶을 때 씁니다.

```mermaid
flowchart TB
  S["서버가 보내는 데이터가 중심인가?"] -->|"예"| Q["클라이언트도 자주 보내야 하는가?"]
  S -->|"아니오"| W["WebSocket"]
  Q -->|"아니오"| SSE["SSE"]
  Q -->|"예"| Q2["프레임이 초당 수 회 이상인가?"]
  Q2 -->|"예"| W
  Q2 -->|"아니오"| MIX["POST + SSE 스트림"]
  SSE --> P["프록시 버퍼링·유휴 타임아웃 점검"]
  MIX --> P
  W --> P
```

## 2. 브라우저가 먼저 걸린다 — 6개 연결과 EventSource 함정

### 2.1 도메인당 6개, 그게 전부다

HTTP/1.1에서 브라우저는 **브라우저 전체 기준, 도메인당 6개**의 연결만 유지합니다. 탭마다 따로 세는 게 아니라 브라우저 프로세스 전체에서 셉니다. SSE는 이 연결 하나를 탭이 닫힐 때까지 붙잡습니다.

그래서 탭 6개로 같은 사이트를 열면 SSE가 연결 6개를 다 먹고, 그 순간부터 그 도메인의 일반 `fetch`·이미지 요청이 큐에 쌓입니다. 사용자에게는 "사이트가 멈췄다"로 보입니다. MDN도 이 한도를 경고로 적어 두었고, Chrome과 Firefox는 이슈를 "Won't fix"로 닫았습니다.

### 2.2 HTTP/2에서는 스트림으로 바뀐다

HTTP/2에서는 연결 하나에 여러 스트림을 다중화하므로 6개 한도가 사라집니다. 동시 스트림 수는 `SETTINGS_MAX_CONCURRENT_STREAMS`로 협상되고, 기본값은 보통 100입니다(MDN도 "defaults to 100"으로 적습니다).

다만 한 가지는 그대로입니다. **탭마다 `EventSource`를 따로 만들면 스트림도 탭 수만큼 늘어납니다.** 사용자가 탭 30개를 열면 스트림 30개이고, 서버는 그만큼 연결과 메모리를 씁니다. HTTP/2는 "6개 벽"을 없애 주지만 "탭 수 × 스트림"을 없애 주지는 않습니다.

### 2.3 연결을 하나로 공유하는 세 가지 방법

- **SharedWorker** — 워커 하나가 `EventSource` 하나를 열고, 모든 탭이 `MessagePort`로 이벤트를 받습니다. 탭을 닫아도 마지막 탭이 닫힐 때까지 연결이 유지됩니다.
- **BroadcastChannel** — 위 구조에서 탭 사이 팬아웃만 담당합니다. 리더 탭 하나만 연결을 열고 나머지는 수신만 합니다.
- **Web Locks** — `navigator.locks.request`로 리더를 뽑아 리더 탭만 연결합니다. 리더가 닫히면 다음 탭이 이어받습니다.

운영에서는 SharedWorker + BroadcastChannel 조합이 가장 단순합니다. 다만 워커 안에서는 `localStorage`를 쓸 수 없으므로 토큰 전달 방식을 쿠키로 두는 편이 깔끔합니다.

### 2.4 EventSource가 못 하는 세 가지

1. **커스텀 요청 헤더를 못 싣는다.** 생성자가 `url`과 `withCredentials`만 받습니다. `Authorization: Bearer ...`를 붙일 방법이 없습니다.
2. **GET만 된다.** 본문을 실을 수 없습니다.
3. **바이너리를 못 보낸다.** UTF-8 텍스트 스트림입니다.

1번의 우회는 세 가지인데, 권장 순서가 있습니다.

- **쿠키 + `withCredentials: true`** — 가장 표준적입니다. `HttpOnly; Secure; SameSite=Lax` 쿠키를 쓰고, CORS에서는 `Access-Control-Allow-Credentials`와 정확한 오리진이 필요합니다.
- **`fetch` + `ReadableStream`으로 직접 읽기** — 헤더·POST·중단(`AbortController`)이 모두 됩니다. 대신 재연결·`Last-Event-ID`·백오프를 직접 만들어야 합니다.
- **`@microsoft/fetch-event-source`** — 위 직접 구현을 감싼 라이브러리입니다. POST·헤더·재시도 정책을 지원합니다.

토큰을 쿼리 문자열에 넣는 방식(`?token=...`)은 액세스 로그·리퍼러·브라우저 히스토리에 남으므로 쓰지 않습니다.

### 2.5 재연결 계약: retry, Last-Event-ID, 204

`EventSource`의 재연결은 다음 규칙으로 돌아갑니다.

- 끊기면 **재연결 시간**만큼 기다렸다가 다시 붙습니다. 이 값은 구현 정의(대략 몇 초)이고, 서버가 `retry: 3000`을 보내면 그 값으로 바뀝니다.
- 다시 붙을 때 마지막으로 받은 `id`를 **`Last-Event-ID` 헤더**로 보냅니다. 서버가 이 헤더를 읽어 놓친 이벤트를 다시 보내는 구조입니다.
- 응답이 **`200`이 아니거나 `Content-Type`이 `text/event-stream`이 아니면** 연결 실패로 처리합니다. 이때 재연결을 그만두게 하는 표준 신호가 **`204 No Content`**입니다. "더 이상 보낼 것이 없다"가 아니라 "다시 붙지 마라"입니다.

```text
HTTP/1.1 200 OK
Content-Type: text/event-stream
Cache-Control: no-cache, no-transform
X-Accel-Buffering: no
Connection: keep-alive

retry: 3000
id: 1041
event: notification
data: {"type":"comment","postId":42}

: ping
```

`id:`는 이벤트마다 단조 증가해야 재전송이 의미를 가집니다. `:`로 시작하는 줄은 주석이고, 브라우저는 이를 무시하지만 연결이 살아 있다는 신호로 씁니다. 이 한 줄이 뒤에서 다룰 유휴 타임아웃의 핵심입니다.

```mermaid
flowchart TB
  C["EventSource 연결"] --> OK{"200 + text/event-stream 인가?"}
  OK -->|"아니오"| STOP["연결 실패 · 재연결 중단 가능"]
  OK -->|"예"| R["이벤트 수신 (id 기억)"]
  R --> D{"연결이 끊겼는가?"}
  D -->|"아니오"| R
  D -->|"예"| W["retry 간격 대기"]
  W --> H["Last-Event-ID 헤더로 재연결"]
  H --> OK
  R --> N["204 응답"]
  N --> STOP
```

## 3. 프록시와 로드밸런서에서 죽는 네 지점

여기서부터는 코드가 아니라 설정의 문제입니다. 그리고 대부분 기본값이 원인입니다.

### 3.1 Nginx — 기본값이 버퍼링 on이다

Nginx의 `proxy_buffering`은 **기본값이 `on`** 입니다. 업스트림 응답을 `proxy_buffer_size`(4k/8k)·`proxy_buffers`(8개) 버퍼에 모았다가 클라이언트로 넘깁니다. 일반 응답에는 이득이지만, 이벤트 스트림에는 정확히 반대로 작동합니다. 토큰 10개가 버퍼에 쌓여 있다가 한꺼번에 도착하고, 마지막에는 응답이 끝날 때까지 아무것도 보이지 않을 수도 있습니다.

끄는 방법은 두 가지입니다.

```nginx
# 방법 A: 위치 단위로 끄기
location /api/notifications {
    proxy_pass http://app;
    proxy_buffering off;
    proxy_cache off;
    gzip off;
    proxy_read_timeout 3600s;
    add_header Cache-Control "no-cache, no-transform" always;
}
```

```java
// 방법 B: 애플리케이션이 응답 헤더로 알린다
response.setHeader("X-Accel-Buffering", "no");
```

Nginx는 `X-Accel-Buffering: yes|no` 응답 헤더를 읽어 버퍼링을 켜고 끕니다(단, `proxy_ignore_headers`로 이 헤더를 무시하게 해 두면 동작하지 않습니다). 애플리케이션 쪽에서 보내는 방법이 프록시 설정을 모르는 서비스에도 통하고, 프록시를 여러 단계 두어도 같은 신호를 쓸 수 있어서 실무에서는 B를 기본으로 두고 A를 안전망으로 둡니다.

참고로 Nginx 이슈 트래커에 2026년 6월 "Buffering breaks event streams"(`nginx/nginx#1505`)가 올라왔고, 메인테이너는 버그가 아니라고 답했습니다. 요지는 이렇습니다. **`Content-Type: text/event-stream`은 데이터 형식이지 전달 방식이 아니므로, Nginx가 그것만 보고 버퍼링을 끄지는 않는다.** `proxy_buffering off`를 쓰거나 `X-Accel-Buffering: no`를 보내라는 것이 공식 답이었습니다.

### 3.2 Nginx — read timeout과 HTTP 버전

- **`proxy_read_timeout` 기본 60초** — 이 타임아웃은 "전체 응답 시간"이 아니라 **두 번의 읽기 사이**에 적용됩니다. 즉 60초 동안 업스트림이 아무 바이트도 보내지 않으면 연결을 닫습니다. 이벤트가 뜸한 알림 채널은 하트비트가 없으면 정확히 여기서 끊깁니다. SSE 위치에서는 1시간 이상으로 늘리거나, 하트비트를 60초보다 짧게 보냅니다.
- **`proxy_http_version`** — 1.29.7(2026-03-24)부터 기본값이 **1.1**로 바뀌었습니다. 그 이전 버전은 기본이 1.0이라 keep-alive도 청크 전송도 없습니다. 오래된 Nginx를 쓰는 환경이라면 `proxy_http_version 1.1;`과 `proxy_set_header Connection "";`을 명시해야 합니다.
- **`gzip`** — 기본은 꺼져 있지만, 켜 두고 `gzip_types`에 `text/event-stream`을 넣었다면 압축 버퍼가 다시 지연을 만듭니다. SSE 위치에서는 `gzip off`가 안전합니다.
- **`Cache-Control: no-cache, no-transform`** — 중간 캐시가 응답을 저장하지 않게 하고, `no-transform`은 프록시가 내용을 변형(압축·재작성)하지 못하게 합니다. CDN을 끼운 구성에서 특히 필요합니다.

### 3.3 ALB — 60초 유휴 타임아웃, 그리고 PING은 소용없다

AWS ALB의 연결 유휴 타임아웃(`idle_timeout.timeout_seconds`)은 **기본 60초**이고, 설정 범위는 **1~4,000초**입니다. "데이터가 오가지 않은 채로" 60초가 지나면 ALB가 연결을 닫습니다. 그래서 운영에서만 정확히 60초마다 재연결이 찍히는 것입니다.

여기서 흔한 오해가 하나 있습니다. **ALB는 HTTP/2 PING 프레임을 지원하지 않으며, PING은 유휴 타임아웃을 리셋하지 않습니다.** AWS 문서가 명시한 문장입니다. 브라우저나 클라이언트 라이브러리가 보내는 keepalive PING에 기대면 안 되고, **L7 데이터**를 보내야 합니다. SSE에서는 주석 한 줄이 그 역할을 합니다.

```java
// 15~30초마다 주석 이벤트. 브라우저는 무시하지만 프록시·LB는 데이터로 센다.
@Scheduled(fixedRate = 20_000)
public void heartbeat() {
    for (SseEmitter emitter : emitters.values()) {
        try {
            emitter.send(SseEmitter.event().comment("ping"));
        } catch (IOException e) {
            // 정리는 다음 절의 규칙대로
        }
    }
}
```

간격은 "유휴 타임아웃보다 충분히 짧게"가 규칙입니다. ALB 60초면 20~30초, NAT·방화벽이 중간에 있으면 그쪽 유휴 시간(흔히 300초, 짧게는 60초)도 같이 봅니다. 하트비트를 15초보다 자주 보내면 모바일에서 배터리와 트래픽이 늘어나므로, 20초 전후가 무난합니다.

### 3.4 배포 중에는 드레인이 다르게 작동한다

ALB 타깃 그룹의 `deregistration_delay.timeout_seconds` 기본값은 **300초**입니다. 그런데 이 드레인은 "새 요청을 보내지 않는다"는 뜻이지, **열려 있는 SSE 연결을 닫아 주지 않습니다.** 파드가 종료를 시작해도 ALB는 기존 스트림을 그대로 두고, 클라이언트는 계속 옛 파드에 붙어 있습니다.

그래서 종료 순서를 직접 만들어야 합니다. Spring의 graceful shutdown이 시작되면 활성 emitter를 모두 `complete()`로 닫고, 클라이언트는 `EventSource`가 자동으로 재연결해 새 파드에 붙습니다. 이 순서를 빠뜨리면 종료가 타임아웃까지 늘어지거나, 강제 종료로 스트림이 끊깁니다. 자세한 종료 예산은 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)에서 다뤘고, LB 타임아웃과 애플리케이션 타임아웃의 순서는 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)에 정리해 두었습니다.

정리하면 계층마다 타이머가 있고, 안쪽이 바깥쪽보다 짧아야 합니다.

| 계층 | 기본값 | SSE에서 할 일 |
|---|---|---|
| 브라우저 `EventSource` | 구현 정의(수 초) | `retry:`로 조정, `Last-Event-ID` 처리 |
| Nginx `proxy_read_timeout` | 60초 | 1시간 이상 또는 하트비트 20초 |
| ALB `idle_timeout` | 60초 | 하트비트 20~30초, 필요하면 120초로 상향 |
| Tomcat `asyncTimeout` | 30초 | `SseEmitter` 타임아웃 명시 |
| 애플리케이션 emitter | 미지정 | 세션 길이에 맞춰 명시 |

## 4. Spring SseEmitter 실무 설계

### 4.1 골격

```java
@RestController
public class NotificationStreamController {

    private final EmitterRegistry registry;

    @GetMapping(path = "/api/notifications", produces = MediaType.TEXT_EVENT_STREAM_VALUE)
    public SseEmitter subscribe(@AuthenticationPrincipal User user,
                                @RequestHeader(value = "Last-Event-ID", required = false) String lastEventId) {
        SseEmitter emitter = new SseEmitter(Duration.ofMinutes(30).toMillis());
        registry.add(user.id(), emitter);

        emitter.onCompletion(() -> registry.remove(user.id(), emitter));
        emitter.onTimeout(() -> {
            registry.remove(user.id(), emitter);
            emitter.complete();
        });
        emitter.onError(e -> registry.remove(user.id(), emitter));

        try {
            // 첫 바이트를 바로 보내 헤더를 확정시킨다
            emitter.send(SseEmitter.event().comment("connected"));
            registry.replay(user.id(), lastEventId, emitter);
        } catch (IOException e) {
            registry.remove(user.id(), emitter);
        }
        return emitter;
    }
}
```

포인트는 세 가지입니다. **콜백을 반환 전에 등록**하고, **첫 이벤트(또는 주석)를 즉시 보내** 응답 헤더를 확정하며, **레지스트리에서 빠지는 경로를 세 콜백 모두에** 둡니다. 하나라도 빠지면 emitter가 맵에 남아 메모리가 늘어납니다.

### 4.2 타임아웃은 반드시 명시한다

`SseEmitter()`는 타임아웃을 지정하지 않습니다. 이때는 MVC에 설정된 비동기 타임아웃을 쓰고, 그것도 없으면 **서블릿 컨테이너 기본값**을 씁니다. Tomcat의 `asyncTimeout` 기본값은 **30초**입니다. 즉 아무 생각 없이 `new SseEmitter()`를 쓰면 30초 만에 스트림이 끝납니다. 개발에서는 금방 테스트해서 못 느끼고, 운영에서 "가끔 끊긴다"로 나타납니다.

- 요청 단위로 `new SseEmitter(ms)`에 값을 줍니다.
- 전체 기본값을 바꾸려면 `spring.mvc.async.request-timeout`을 설정합니다.
- 세션 수명(예: 액세스 토큰 만료 30분)과 맞추고, 만료 시에는 `event: token-expired` 같은 이벤트를 보낸 뒤 `complete()`로 정상 종료합니다. 그냥 끊으면 클라이언트는 오류로 보고 재연결을 반복합니다.

### 4.3 IOException은 로그만 남기고 끝낸다

클라이언트가 탭을 닫거나 네트워크가 끊기면 `emitter.send()`가 `IOException`을 던집니다. 이때 **`emitter.complete()`나 `emitter.completeWithError()`를 직접 호출하면 안 됩니다.** Spring MVC 문서가 명시합니다. 서블릿 컨테이너가 `AsyncListener` 오류 알림을 만들고, Spring MVC가 그 안에서 `completeWithError`를 호출해 마지막 `ASYNC` 디스패치를 수행합니다. 애플리케이션이 먼저 완료시키면 이 흐름과 겹쳐 `IllegalStateException`이나 이중 완료 로그가 생깁니다.

```java
try {
    emitter.send(SseEmitter.event().id(id).name("notification").data(payload));
} catch (IOException e) {
    log.debug("client gone: {}", userId);   // 정리는 컨테이너에 맡긴다
    registry.remove(userId, emitter);
}
```

레지스트리에서 빼는 것까지는 직접 해야 합니다. 컨테이너는 연결을 정리하지만, 우리 맵은 우리가 지워야 합니다.

### 4.4 가상 스레드와 pinning

`SseEmitter`의 쓰기는 한때 `synchronized` 블록으로 보호됐습니다. JDK 21의 가상 스레드에서는 `synchronized` 안에서 블로킹 I/O를 하면 캐리어 스레드에 고정(pinning)되어, 커넥션 수만큼 가상 스레드를 만들어도 효과가 사라집니다. Spring Framework는 이 부분을 `ReentrantLock`으로 바꿨습니다(이슈 `#30996`, 2023년). 이후 `ResponseBodyEmitter`에 남아 있던 `synchronized`도 정리됐습니다(`#35422` → PR `#35423`, 2025년 9월 병합).

지금 기준으로 정리하면 이렇습니다.

- 최신 Spring Framework(6.2.x·7.x)에서는 `SseEmitter`·`ResponseBodyEmitter` 쓰기가 `ReentrantLock`이라 가상 스레드에서 고정되지 않습니다.
- JDK 24부터는 `synchronized` 고정 자체가 크게 줄었지만(JEP 491), 프레임워크 버전을 올리는 편이 확실합니다.
- 가상 스레드를 켜는 방법과 함정은 [Spring Boot 4 가상 스레드](/posts/spring-boot-4-virtual-threads/)에 따로 정리했습니다.

### 4.5 다중 인스턴스 팬아웃과 재전송

`ConcurrentHashMap<Long, Set<SseEmitter>>`는 인스턴스 하나에서만 맞습니다. 인스턴스가 3대면 사용자의 emitter는 A에 있는데 이벤트를 만드는 쪽은 B일 수 있습니다. 이때 필요한 것이 브로드캐스트입니다.

- **Redis Pub/Sub** — 이벤트를 채널에 발행하면 모든 인스턴스가 받아 자기 로컬 emitter에만 밀어 넣습니다. 구현이 가볍습니다. 단, Pub/Sub은 과거를 저장하지 않으므로 **끊긴 동안의 이벤트는 재전송할 수 없습니다.**
- **Redis Stream**(`XADD`) — 최근 이벤트를 ID와 함께 남깁니다. 재연결 시 `Last-Event-ID` 이후를 `XRANGE`로 읽어 보충합니다. 보관은 `MAXLEN ~`으로 잘라 냅니다.
- **Kafka** — 인스턴스마다 컨슈머 그룹이 아니라 전체 파티션을 읽어야 팬아웃이 됩니다(그룹을 나누면 한 인스턴스만 받습니다). 처리량이 큰 조직에 맞고, 작은 서비스에는 과합니다.

순서 경합도 조심해야 합니다. 재연결한 클라이언트에 과거를 보내는 동안 새 이벤트가 들어오면 중복·역전이 생깁니다. 실무 순서는 **먼저 실시간 구독을 붙이고, 그 다음 놓친 구간을 보내되 ID로 중복을 제거**하는 것입니다.

```mermaid
flowchart TB
  E["이벤트 발생 (다른 인스턴스)"] --> X["Redis Stream XADD"]
  X --> P["Pub/Sub 채널 발행"]
  P --> LA["인스턴스 A 로컬 emitter"]
  P --> LB["인스턴스 B 로컬 emitter"]
  LA --> C["브라우저 탭 수신"]
  LB --> C
  C --> R["끊겼다가 재연결"]
  R --> H["Last-Event-ID 전송"]
  H --> Q{"Stream에 남아 있는가?"}
  Q -->|"예"| RP["XRANGE로 놓친 이벤트 보충"]
  Q -->|"아니오"| SN["스냅샷 API로 현재 상태 재조회"]
  RP --> C
  SN --> C
```

### 4.6 종료와 메모리

- **종료**: `@PreDestroy`나 `SmartLifecycle.stop()`에서 활성 emitter를 순회하며 `complete()`합니다. 그러면 클라이언트가 즉시 재연결해 다른 인스턴스로 붙습니다. graceful shutdown 설정은 Spring Boot 3.4부터 기본 `server.shutdown=graceful`입니다.
- **상한**: 인스턴스당 emitter 수와 사용자당 연결 수에 상한을 둡니다. 한 사용자가 탭을 50개 열면 스트림도 50개입니다. 사용자당 5~10개에서 오래된 것을 닫는 정책이 필요합니다.
- **관측**: 활성 emitter 수, 하트비트 실패 수, 평균 연결 수명을 지표로 냅니다. 재연결이 급증하면 ALB 타임아웃이나 프록시 설정이 바뀐 신호입니다. 지표·추적 연결은 [OpenTelemetry 분산 추적 실무 설계](/posts/opentelemetry-distributed-tracing-design/)를 참고하세요.

## 5. WebSocket(STOMP)을 고른 뒤의 운영 포인트

### 5.1 스티키 세션 또는 외부 브로커

WebSocket 세션은 인스턴스 메모리에 있습니다. 인스턴스를 늘리면 같은 사용자의 요청이 다른 인스턴스로 가면서 세션을 못 찾습니다. 두 가지 길이 있습니다.

- **스티키 세션** — ALB 타깃 그룹의 stickiness를 켜서 같은 클라이언트를 같은 타깃으로 보냅니다. 가장 빠르지만, 재배포·오토스케일링 때 세션이 재분배되고, 인스턴스 하나가 죽으면 그 위의 세션이 한꺼번에 끊깁니다.
- **외부 브로커** — Spring의 `enableStompBrokerRelay`로 RabbitMQ·ActiveMQ 같은 릴레이를 붙입니다. 인스턴스는 상태를 갖지 않고, 구독 정보는 브로커가 관리합니다. 운영 비용이 늘지만 확장이 깔끔합니다.

### 5.2 하트비트

STOMP는 `heart-beat` 헤더로 양방향 하트비트를 협상합니다. WebSocket 자체에는 ping 프레임이 있지만, ALB가 유휴 타임아웃을 PING으로 리셋하지 않는다는 점은 SSE와 같습니다. 따라서 **STOMP 하트비트를 ALB 유휴 타임아웃보다 짧게** 잡아야 합니다. `0,0`은 하트비트를 끄는 설정이므로, 기본값 그대로 두고 "왜 60초마다 끊기지"를 찾는 일이 없도록 명시하는 편이 좋습니다.

### 5.3 느린 클라이언트와 버퍼 한도

WebSocket은 한 세션에 한 스레드만 쓰도록 전제합니다. 클라이언트가 느리면 이후 메시지가 버퍼에 쌓이고, 한도를 넘으면 세션을 닫습니다. Spring의 기본값은 다음과 같습니다.

| 설정 | 기본값 | 의미 |
|---|---|---|
| `sendTimeLimit` | 10초 | 한 번의 전송에 허용되는 시간 |
| `sendBufferSizeLimit` | 512KB | 밀린 메시지를 담아 두는 최대량 |
| `messageSizeLimit` | 64KB | 인바운드 STOMP 프레임 최대 크기 |
| `timeToFirstMessage` | 60초 | 연결 후 첫 STOMP 프레임까지 기다리는 시간 |

느린 모바일 클라이언트를 상대한다면 `sendBufferSizeLimit`을 올리기 전에 **메시지 자체를 줄이거나 합치는** 쪽을 먼저 봅니다. 버퍼를 키우면 서버 메모리가 조용히 늘어납니다.

```java
@Override
public void configureWebSocketTransport(WebSocketTransportRegistration registration) {
    registration.setSendTimeLimit(15_000)
                .setSendBufferSizeLimit(1024 * 1024)
                .setMessageSizeLimit(128 * 1024);
}
```

## 6. 체크리스트

**서버**

- [ ] `SseEmitter` 타임아웃을 명시했는가 (Tomcat 기본 30초)
- [ ] `onCompletion`·`onTimeout`·`onError` 모두에서 레지스트리를 지우는가
- [ ] `IOException`에서 `complete()`를 직접 부르지 않는가
- [ ] 하트비트를 20초 전후로 보내는가
- [ ] 다중 인스턴스에서 Pub/Sub 또는 Stream으로 팬아웃하는가
- [ ] 재연결 시 `Last-Event-ID`로 놓친 구간을 보충하는가

**프록시·LB**

- [ ] `proxy_buffering off` 또는 `X-Accel-Buffering: no`
- [ ] `proxy_read_timeout`을 1시간 이상으로
- [ ] `gzip off`, `Cache-Control: no-cache, no-transform`
- [ ] ALB `idle_timeout` 60초 → 하트비트 간격 확인
- [ ] 배포 시 활성 emitter를 먼저 닫는가

**클라이언트**

- [ ] HTTP/2인가, 아니면 탭당 6개 한도를 피했는가
- [ ] 탭이 많다면 SharedWorker로 연결을 공유하는가
- [ ] 인증을 쿠키로 처리했는가(헤더가 필요하면 fetch 스트림)
- [ ] `204`를 "재연결 중단"으로 처리하는가

## 마무리

SSE와 WebSocket의 선택은 취향 문제가 아니라 트래픽 모양의 문제입니다. 서버가 보내기만 하면 SSE가 거의 항상 더 싸고, 양방향 저지연이 필요하면 WebSocket이 맞습니다. 어느 쪽을 골라도 실제 장애는 프로토콜이 아니라 계층 사이의 기본값에서 납니다. 버퍼링 on, 60초 유휴 타임아웃, 30초 비동기 타임아웃, 그리고 닫히는 연결을 정리하지 않는 코드입니다.

이 네 가지를 먼저 맞춰 두면, 그다음에 붙이는 기능은 예상대로 동작합니다. 캐시 무효화 알림을 SSE로 흘려보내는 구조는 [Redis 캐시 실무 설계](/posts/redis-cache-design/)의 Pub/Sub 절과, 배포 중 연결 정리는 [Graceful Shutdown 실무 설계](/posts/graceful-shutdown-design/)와 함께 읽으면 이어집니다.
