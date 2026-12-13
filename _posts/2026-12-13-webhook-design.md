---
layout: post
title: "웹훅(Webhook) 실무 설계 — HMAC 서명 검증, Raw Body 함정, 재전송과 SSRF 방어까지"
summary: "웹훅은 받는 쪽과 보내는 쪽 모두 설계가 필요합니다. HMAC 서명 검증과 whsec 함정, 원본 바이트 보존, 재생·중복 방어, 지수 백오프 재전송, SSRF 차단까지 실패 지점을 정리했습니다."
image: /img/og/webhook-design.png
image_alt: "웹훅(Webhook) 실무 설계 — HMAC 서명 검증, Raw Body 함정, 재전송과 SSRF 방어까지"
category: 개발
lang: ko
ref: webhook-design
---

<dl class="facts">
  <div><dt>서명</dt><dd>HMAC-SHA256</dd></div>
  <div><dt>서명 대상</dt><dd>id.timestamp.body</dd></div>
  <div><dt>허용 오차</dt><dd>5<small>분</small></dd></div>
  <div><dt>재전송</dt><dd>3<small>일(Stripe)</small></dd></div>
  <div><dt>본문 상한</dt><dd>1<small>MB</small></dd></div>
</dl>

## "결제는 됐는데 주문이 세 번 생겼다"

웹훅을 붙인 뒤 운영에서 만나는 증상은 대개 이 넷 중 하나입니다.

1. **서명 검증이 로컬에서는 통과하는데 운영에서만 100% 실패합니다.** 같은 코드, 같은 시크릿입니다.
2. **같은 이벤트가 두세 번 처리됩니다.** 포인트가 세 번 적립되고, 메일이 세 번 나갑니다.
3. **우리 수신 엔드포인트가 3초 걸리자 제공자가 계속 재전송합니다.** 재전송이 겹치면서 중복이 더 늘어납니다.
4. **고객이 등록한 콜백 URL로 우리 워커가 요청을 보냅니다.** 그 URL이 `169.254.169.254`를 가리키고 있었습니다.

네 가지 모두 "웹훅을 HTTP 요청 하나"로 생각해서 생기는 문제입니다. 웹훅은 인증되지 않은 외부 입력이고, 적어도 한 번은 반드시 다시 오고, 우리 서버가 남의 서버로 요청을 보내는 유일한 통로인 경우가 많습니다. 이 글은 받는 쪽(consumer)과 보내는 쪽(producer)을 나눠서, 실제로 깨지는 지점과 그 방어를 정리합니다.

## 1. 웹훅은 두 개의 계약이다

| | 받는 쪽 (consumer) | 보내는 쪽 (producer) |
|---|---|---|
| 지켜야 할 것 | 진짜 제공자가 보냈는가, 두 번 처리하지 않는가 | 반드시 도달시키는가, 안전한 곳에만 보내는가 |
| 핵심 수단 | HMAC 서명 검증, 타임스탬프 허용 오차, 멱등성 키 | Outbox, 지수 백오프 재시도, SSRF 차단 |
| 대표 사고 | 위조 이벤트로 잔액 조작, 중복 적립 | 이벤트 유실, 내부망 접근(SSRF) |
| 응답의 의미 | `2xx` = 처리 확정, 그 외 = 다시 보내라 | `2xx`만 성공, `3xx`는 실패로 본다 |

```mermaid
flowchart TB
  A["도메인 이벤트 발생"] --> B["같은 트랜잭션에 outbox 저장"]
  B --> C["워커가 꺼내 서명 후 POST"]
  C --> D["고객 엔드포인트"]
  D --> E["서명·타임스탬프 검증"]
  E --> F["멱등성 확인 후 2xx 응답"]
  F --> G["큐에서 비동기 처리"]
  C -->|"실패"| H["지수 백오프 + 지터"]
  H --> C
```

핵심은 **이벤트를 만든 트랜잭션과 발송을 분리하는 것**, 그리고 **받는 쪽이 `2xx`를 주는 순간을 "처리 완료"가 아니라 "접수 완료"로 정의하는 것**입니다. 이 두 문장이 뒤에 나오는 거의 모든 설계를 결정합니다.

## 2. 받는 쪽 ①: 서명 검증

### 2.1 표준이 생겼다 — Standard Webhooks

웹훅 서명은 제공자마다 제각각이었는데, 지금은 **Standard Webhooks** 스펙이 사실상 표준으로 자리 잡았습니다. OpenAI·Anthropic·xAI·Google을 비롯한 여러 서비스가 이 스펙을 쓰고, Svix 같은 도구도 같은 형식을 씁니다.

```text
webhook-id: msg_2KWPBgLlAfxdpx2AI54pPJ85f4W
webhook-timestamp: 1674087231
webhook-signature: v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4= v2a,kG9XaxZj...
```

- `webhook-id` — 이벤트 하나에 붙는 고유 ID. **재전송해도 바뀌지 않습니다.**
- `webhook-timestamp` — 이번 **시도**의 유닉스 시각(초). **재전송하면 새로 찍힙니다.**
- `webhook-signature` — 공백으로 구분된 서명 목록. 시크릿을 교체할 때 옛 키와 새 키의 서명을 동시에 보내기 위해서입니다. 각 항목은 `v1,` 같은 접두사 + 값입니다.

서명 대상은 헤더와 본문을 이어 붙인 문자열입니다.

```text
서명 대상 (대칭키): msg_id.timestamp.payload
서명 대상 (비대칭): endpoint_id.msg_id.timestamp.payload
서명 값: base64(HMAC-SHA256(key, 서명 대상))
```

Stripe는 형식이 다릅니다. 헤더 이름이 `Stripe-Signature`이고, `t=`와 `v1=`이 쉼표로 이어지며, 서명 대상은 `t.payload`, 값은 **hex**입니다.

```text
Stripe-Signature: t=1674087231,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd
서명 대상: 1674087231.{"id":"evt_...","type":"payment_intent.succeeded",...}
```

정리하면 이렇습니다.

| | Standard Webhooks / Svix | Stripe |
|---|---|---|
| ID 헤더 | `webhook-id`(또는 `svix-id`) | 본문의 `event.id` |
| 시각 | `webhook-timestamp`(초) | `Stripe-Signature`의 `t=`(초) |
| 서명 | `webhook-signature: v1,<base64>` | `Stripe-Signature: t=...,v1=<hex>` |
| 서명 대상 | `id.timestamp.body` | `t.body` |
| 키 | `whsec_`를 떼고 base64 디코드한 바이트 | `whsec_...` 문자열 그대로 |

### 2.2 함정: `whsec_`의 뜻이 생태계마다 다르다

여기서 한 번 크게 미끄러집니다. 두 진영 모두 시크릿이 `whsec_`로 시작하는데, **키로 쓰는 값이 다릅니다.**

- **Standard Webhooks / Svix** — 스펙이 "`whsec_` 뒤의 base64 부분을 디코드한 값을 키로 쓰라"고 명시합니다. 즉 `whsec_MfKQ9r8G...`에서 접두사를 떼고 base64 디코드한 **바이트**가 HMAC 키입니다. Svix 문서의 Node.js 예제도 `Buffer.from(secret.split('_')[1], "base64")`입니다.
- **Stripe** — 시크릿 문자열(`whsec_...` 포함)을 그대로 키로 씁니다. 디코드하지 않습니다.

접두사가 같아서 복사해 붙이면, 서명이 절대 맞지 않는데 에러 메시지는 "서명 불일치"뿐입니다. 새 제공자를 붙일 때 **키를 어떻게 해석하는지**를 문서에서 먼저 확인해야 합니다.

### 2.3 검증 순서와 상수 시간 비교

검증은 다음 순서로 합니다. 순서를 바꾸면 의미가 달라집니다.

1. 필수 헤더가 있는지 확인 (없으면 `400`/`401`)
2. 타임스탬프가 허용 범위 안인지 확인 (재생 공격 차단)
3. 본문 원본 바이트로 HMAC 계산
4. **상수 시간 비교**로 서명 일치 확인
5. 일치하면 그때 JSON 파싱

```java
private static final long TOLERANCE_SECONDS = 300;

boolean verify(String id, String timestamp, String signatureHeader,
               byte[] body, byte[] keyBytes) throws GeneralSecurityException {
    long ts = Long.parseLong(timestamp);
    long now = Instant.now().getEpochSecond();
    if (Math.abs(now - ts) > TOLERANCE_SECONDS) {
        return false;                       // 너무 오래됐거나 미래 → 재생 의심
    }

    Mac mac = Mac.getInstance("HmacSHA256");
    mac.init(new SecretKeySpec(keyBytes, "HmacSHA256"));
    mac.update(id.getBytes(StandardCharsets.UTF_8));
    mac.update((byte) '.');
    mac.update(timestamp.getBytes(StandardCharsets.UTF_8));
    mac.update((byte) '.');
    byte[] expected = mac.doFinal(body);

    for (String part : signatureHeader.split(" ")) {
        if (!part.startsWith("v1,")) continue;          // 모르는 버전은 건너뛴다
        byte[] given = Base64.getDecoder().decode(part.substring(3));
        if (given.length == expected.length && MessageDigest.isEqual(expected, given)) {
            return true;
        }
    }
    return false;
}
```

포인트 세 가지입니다.

- **비교는 `MessageDigest.isEqual`로 합니다.** JDK 구현은 길이와 모든 바이트를 끝까지 비교합니다(소스에 `time-constant comparison` 주석이 있습니다). `Arrays.equals`나 `String.equals`는 첫 불일치에서 돌아오므로, 응답 시간으로 서명을 한 바이트씩 알아낼 수 있는 통로가 됩니다. Node.js는 `crypto.timingSafeEqual`(길이가 다르면 예외를 던지므로 먼저 길이를 비교), Python은 `hmac.compare_digest`를 씁니다.
- **모르는 서명 항목은 건너뜁니다.** `v2a`가 섞여 오거나, 키 교체 중이라 항목이 두 개일 수 있습니다. 하나라도 맞으면 통과가 맞습니다.
- **타임스탬프는 시도 시각입니다.** 재전송마다 새로 찍히므로, 저장된 이벤트의 시각과 비교하면 안 됩니다.

### 2.4 함정: 허용 오차 `0`은 "엄격"이 아니라 "꺼짐"이다

Stripe 문서가 "흔한 실수"로 따로 적어 둔 항목입니다. 라이브러리에 허용 오차로 `0`을 넘기면 **타임스탬프 검증이 아예 꺼집니다.** stripe-node 소스도 `tolerance > 0 && timestampAge > tolerance`로 검사해서, `0`이면 검사를 건너뜁니다. "검사를 엄격하게 하려고 0을 넣었다"가 정확히 반대 결과를 냅니다.

또 하나, Stripe 라이브러리의 검사는 **한 방향**입니다. `현재 − t > 허용치`일 때만 거부하므로, 서버 시계가 앞서 있으면(미래 시각) 통과합니다. NTP로 시계를 맞추는 것이 전제이고, 직접 구현한다면 `Math.abs`로 양방향을 보는 편이 안전합니다.

값은 **5분(300초)** 이 기본입니다. 짧을수록 재생 창이 줄지만, 재전송이 몰리거나 시계가 어긋나면 정상 이벤트를 버립니다. 5분이 타협점이고, 더 줄이려면 시계 동기화부터 확인해야 합니다.

## 3. 받는 쪽 ②: Raw Body — 서블릿에서 한 번뿐인 스트림

### 3.1 왜 운영에서만 실패하는가

서명은 **네트워크로 받은 바이트 그대로** 계산해야 합니다. 그런데 프레임워크는 본문을 우리 몰래 바꿉니다.

- 게이트웨이·프록시가 본문을 다시 직렬화하거나 공백을 정리합니다.
- 프레임워크가 `Content-Encoding: gzip`을 풀어서 넘깁니다.
- 컨트롤러가 DTO로 파싱한 뒤 다시 `objectMapper.writeValueAsString()`으로 직렬화해 검증합니다. 키 순서, 공백, 부동소수점 표기(`1.0` vs `1`), 유니코드 이스케이프가 조금만 달라져도 HMAC 값은 완전히 달라집니다.

Standard Webhooks 스펙도 이 실패 모드를 콕 집어 경고합니다. "본문을 JSON으로 파싱했다가 다시 직렬화하는 것이 아주 흔한 실패 원인"이라고요. 개발 환경에서는 같은 프로세스가 만들고 같은 프로세스가 파싱해서 우연히 맞고, 운영에서는 게이트웨이를 하나 거치면서 어긋납니다.

### 3.2 서블릿의 `getInputStream()`은 한 번 읽으면 끝이다

`HttpServletRequest.getInputStream()`은 소비성 스트림입니다. 한 번 다 읽으면 다시 읽을 수 없습니다. 그런데 서명 검증은 **파싱 전에** 해야 하고, 파싱은 스프링이 `@RequestBody`로 합니다. 순서가 충돌합니다.

여기서 많이 쓰는 우회가 `ContentCachingRequestWrapper`인데, 이 클래스는 목적이 다릅니다. Spring 문서가 이렇게 적습니다.

> 이 클래스는 **내용을 읽는 동안에만** 캐시하고, 그 외에는 내용을 읽지 않습니다. 즉 요청 본문이 소비되지 않으면 캐시되지 않고, `getContentAsByteArray()`로 얻을 수 없습니다.

즉 필터에서 `getContentAsByteArray()`를 불러 봐야, 아직 아무도 읽지 않았으므로 **빈 배열**입니다. 로깅 필터처럼 "컨트롤러가 읽은 뒤에" 쓰는 용도입니다. 필터에서 먼저 서명을 검증하려면 원본 바이트를 직접 버퍼링해서, 다 읽은 뒤에도 다시 읽을 수 있는 스트림을 내주는 래퍼가 필요합니다.

```java
public class CachedBodyRequestWrapper extends HttpServletRequestWrapper {
    private final byte[] body;

    public CachedBodyRequestWrapper(HttpServletRequest request, int maxBytes) throws IOException {
        super(request);
        byte[] raw = request.getInputStream().readNBytes(maxBytes + 1);
        if (raw.length > maxBytes) {
            throw new PayloadTooLargeException();     // 상한 초과는 413
        }
        this.body = raw;
    }

    public byte[] getBody() {
        return body;
    }

    @Override
    public ServletInputStream getInputStream() {
        ByteArrayInputStream in = new ByteArrayInputStream(body);
        return new ServletInputStream() {
            @Override public int read() { return in.read(); }
            @Override public int read(byte[] b, int off, int len) { return in.read(b, off, len); }
            @Override public boolean isFinished() { return in.available() == 0; }
            @Override public boolean isReady() { return true; }
            @Override public void setReadListener(ReadListener listener) {
                throw new UnsupportedOperationException();
            }
        };
    }

    @Override
    public BufferedReader getReader() {
        return new BufferedReader(new InputStreamReader(getInputStream(), StandardCharsets.UTF_8));
    }
}
```

필터는 이렇게 됩니다. `OncePerRequestFilter`를 쓰고, 웹훅 경로에서만 동작하게 좁힙니다.

```java
@Component
@Order(Ordered.HIGHEST_PRECEDENCE)
public class WebhookSignatureFilter extends OncePerRequestFilter {

    private static final int MAX_BODY_BYTES = 1024 * 1024;   // 1MB

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
                                    FilterChain chain) throws ServletException, IOException {
        if (!request.getRequestURI().startsWith("/webhooks/")) {
            chain.doFilter(request, response);
            return;
        }

        CachedBodyRequestWrapper cached;
        try {
            cached = new CachedBodyRequestWrapper(request, MAX_BODY_BYTES);
        } catch (PayloadTooLargeException e) {
            response.sendError(HttpServletResponse.SC_REQUEST_ENTITY_TOO_LARGE);
            return;
        }

        boolean ok = verifier.verify(
                request.getHeader("webhook-id"),
                request.getHeader("webhook-timestamp"),
                request.getHeader("webhook-signature"),
                cached.getBody(),
                secretProvider.keyFor(request.getRequestURI()));

        if (!ok) {
            response.sendError(HttpServletResponse.SC_UNAUTHORIZED);
            return;                        // 본문을 파싱조차 하지 않는다
        }
        chain.doFilter(cached, response);  // @RequestBody는 래퍼의 스트림에서 읽는다
    }
}
```

### 3.3 더 간단한 길: 컨트롤러에서 `byte[]`로 받기

필터가 꼭 필요한 것은 아닙니다. 컨트롤러 인자를 `byte[]`로 두면 스프링이 `ByteArrayHttpMessageConverter`로 **원본 바이트를 그대로** 넘겨 줍니다. 여기서 검증하고, 검증이 끝난 뒤에 직접 역직렬화하면 됩니다.

```java
@PostMapping(path = "/webhooks/billing", consumes = MediaType.APPLICATION_JSON_VALUE)
public ResponseEntity<Void> receive(@RequestHeader("webhook-id") String id,
                                    @RequestHeader("webhook-timestamp") String ts,
                                    @RequestHeader("webhook-signature") String sig,
                                    @RequestBody byte[] body) {
    if (!verifier.verify(id, ts, sig, body, secretProvider.key())) {
        return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
    }
    BillingEvent event = objectMapper.readValue(body, BillingEvent.class);
    inbox.saveAndAck(id, event);          // 접수만 하고 처리는 비동기로
    return ResponseEntity.ok().build();
}
```

처음 붙일 때는 이쪽이 안전합니다. 래퍼·필터는 "웹훅 경로 전체에 서명 검증을 강제해야 한다"는 요구가 생겼을 때 도입하는 편이 낫습니다. 래퍼를 쓰면 본문이 힙에 한 번 더 남고, 바이트 배열을 복사하는 비용도 생깁니다.

### 3.4 본문 크기 상한은 서블릿에 기본으로 없다

서블릿 스택에는 JSON 본문 크기 상한이 **기본으로 없습니다.** 톰캣의 `maxPostSize`(기본 2MiB)는 `application/x-www-form-urlencoded`와 `multipart/form-data` 파라미터에만 적용되고, JSON 본문에는 걸리지 않습니다. 그대로 두면 수 GB짜리 본문이 들어와 힙을 밀어냅니다.

- 래퍼에서 `maxBytes + 1`만 읽고 초과하면 `413`으로 끊습니다(위 코드).
- `Content-Length` 헤더를 먼저 보고 상한을 넘으면 읽지 않고 거절합니다.
- 응답을 일찍 끊으면 톰캣이 본문을 `maxSwallowSize`(기본 2MiB)만큼 삼키고 연결을 닫습니다. 그보다 큰 본문은 접속이 끊겨 클라이언트는 타임아웃으로 봅니다.

WebFlux라면 `spring.codec.max-in-memory-size`(기본 256KB)가 먼저 걸립니다. 이 값을 모르고 두면 300KB짜리 웹훅이 `DataBufferLimitException`으로 실패합니다. 웹훅 경로만 넉넉하게 잡고, 나머지 API는 기본값을 유지하는 편이 좋습니다.

## 4. 받는 쪽 ③: 재생 공격, 중복, 그리고 순서

### 4.1 재생 공격은 타임스탬프 하나로 막는다

서명이 맞아도, 그 요청이 **방금** 온 것인지는 별개입니다. 공격자가 정상 요청 하나를 캡처해 두고 몇 시간 뒤에 그대로 다시 보내면 서명은 여전히 유효합니다. 그래서 서명 대상에 타임스탬프를 넣고, 수신 시점과 비교합니다.

```mermaid
flowchart TB
  R["POST /webhooks/billing"] --> L{"Content-Length 상한 이내?"}
  L -->|"아니오"| E1["413 종료"]
  L -->|"예"| B["원본 바이트 버퍼링"]
  B --> S{"서명 헤더 3종 존재?"}
  S -->|"없음"| E2["400 종료"]
  S -->|"있음"| T{"abs(now - timestamp) ≤ 300초?"}
  T -->|"아니오"| E3["401 종료 · 재생 의심"]
  T -->|"예"| H{"HMAC 일치? (상수 시간)"}
  H -->|"아니오"| E4["401 종료"]
  H -->|"예"| D{"webhook-id 처리 이력?"}
  D -->|"있음"| OK1["200 · 중복 무시"]
  D -->|"없음"| P["inbox 저장"]
  P --> OK2["200 응답"]
  OK2 --> Q["비동기 처리"]
```

허용 오차를 넓히면 재생 창이 그만큼 열립니다. 하루로 잡으면 하루짜리 재생 공격을 허용하는 것과 같습니다.

### 4.2 `webhook-id`로 중복을 막는다

적어도 한 번(at-least-once) 전달에서는 같은 이벤트가 두 번 이상 옵니다. 제공자의 재전송, 우리 쪽 타임아웃, 로드밸런서 재시도가 모두 원인입니다. 처리는 **이벤트 ID 기준 멱등**이어야 합니다.

- **짧은 창** — Redis에 `SET webhook:<id> 1 NX EX 600`으로 5~10분 보관합니다. 스펙도 "Redis에 5분 저장"을 권합니다. 즉시 재전송이 몰릴 때 중복 처리를 막습니다.
- **긴 창** — Stripe는 실패한 이벤트를 **3일**까지 지수 백오프로 재전송합니다. 5분 캐시는 3일 뒤의 재전송을 못 막습니다. 결국 처리 결과를 남기는 테이블에 **이벤트 ID 유니크 제약**을 걸어야 최종 방어선이 됩니다. 이 구조는 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)에서 다룬 방식과 같습니다.

```sql
CREATE TABLE webhook_inbox (
    event_id     text        PRIMARY KEY,      -- webhook-id 원문
    received_at  timestamptz NOT NULL DEFAULT now(),
    payload      jsonb       NOT NULL,
    processed_at timestamptz
);
-- INSERT ... ON CONFLICT (event_id) DO NOTHING → 0행이면 이미 받은 이벤트
```

### 4.3 `2xx`는 "접수"이고, 처리는 그 뒤다

제공자는 `2xx`를 받으면 재전송을 멈춥니다. 그래서 무거운 작업을 응답 전에 하면, 응답이 늦어질수록 재전송이 겹칩니다. 정석은 **검증 → 저장 → `2xx` → 비동기 처리**입니다.

주의할 점이 있습니다. `2xx`를 먼저 주면 그 뒤 처리가 실패해도 제공자는 다시 보내지 않습니다. 그래서 "응답 전에 저장"이 반드시 필요합니다. 저장 없이 큐에만 넣고 `200`을 주면, 프로세스가 죽는 순간 이벤트가 사라집니다. 저장은 DB(또는 내구성 있는 큐)여야 하고, 처리 실패는 우리 쪽 재시도·DLQ로 다룹니다.

### 4.4 실패 응답을 어떻게 줄 것인가

- **`5xx`** — "지금은 처리 못 한다, 다시 보내라". 일시 장애에 맞습니다.
- **`4xx`** — "이 요청은 고쳐야 한다". 다만 Stripe를 포함한 대부분 제공자는 `4xx`에도 재전송을 계속합니다. `400`을 주면 버그를 숨기고 재전송만 쌓입니다. 서명 실패는 `401`로 남기되, 알림을 걸어 두고 원인을 봐야 합니다.
- **중복** — `200`으로 답합니다. `409`를 주면 제공자는 실패로 보고 계속 재전송합니다.

### 4.5 순서는 보장되지 않는다

재전송과 병렬 처리 때문에 `payment.succeeded`가 `payment.created`보다 먼저 올 수 있습니다. 해결은 세 가지 중 하나입니다.

- 이벤트에 단조 증가 시퀀스나 버전을 넣고, **낮은 버전은 무시**합니다.
- 이벤트 본문을 믿지 않고, **현재 상태를 API로 다시 조회**해서 판단합니다(가장 확실합니다).
- 상태 전이를 조건부 UPDATE로 만들어, 이미 지나간 전이는 0행 업데이트로 흘려보냅니다.

## 5. 보내는 쪽 ①: Outbox와 재시도

### 5.1 이벤트 발생 트랜잭션에서 HTTP를 쏘지 않는다

```java
@Transactional
public void pay(Order order) {
    orderRepository.save(order.markPaid());
    outbox.save(WebhookEvent.of("order.paid", order));   // 같은 트랜잭션
                                                 // 여기서 HTTP 호출 금지
}
```

외부 HTTP를 트랜잭션 안에서 호출하면 두 가지가 깨집니다. 커밋 전에 외부에 알려 주게 되고(롤백되면 거짓 이벤트), 외부 지연이 DB 커넥션을 붙잡습니다. Outbox 패턴으로 저장해 두고 별도 워커가 꺼내 보냅니다. 폴링·`SKIP LOCKED`·CDC 선택은 [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)에 정리했습니다.

### 5.2 재시도 정책

- **성공 판정은 `2xx`만.** `3xx`는 실패로 봅니다(Stripe도 리디렉션을 실패로 처리합니다). 자동 리디렉션 추적은 SSRF 방어를 우회하는 지름길이기도 합니다.
- **지수 백오프 + 지터.** `sleep = random(0, min(cap, base × 2^attempt))`처럼 상한이 있는 Full Jitter를 씁니다. 고정 간격이면 실패한 엔드포인트가 같은 초에 몰려 다시 무너집니다.
- **기간을 정합니다.** Stripe는 라이브에서 3일, 샌드박스에서 몇 시간 동안 세 번 재시도합니다. 우리가 제공자라면 "며칠 동안, 몇 회"를 문서에 적고 그대로 지킵니다.
- **타임아웃을 짧게.** 연결 5초·읽기 10초 정도로 잡고, 전체 시도에 데드라인을 둡니다. 계층별 타임아웃 설계는 [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/)를 참고하세요.
- **엔드포인트 단위 격리.** 고객 A의 콜백이 30초씩 걸린다고 고객 B의 발송이 밀리면 안 됩니다. 엔드포인트별 동시성 상한(벌크헤드)과 서킷 브레이커를 둡니다([서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)).
- **포기한 뒤.** 재시도를 다 쓴 이벤트는 DLQ에 남기고, 엔드포인트를 비활성화한 뒤 고객에게 알립니다. 조용히 버리면 고객은 이벤트가 안 온 줄도 모릅니다.

### 5.3 서명은 보낼 때 계산한다

```java
byte[] payload = objectMapper.writeValueAsBytes(event);   // 이 바이트를 그대로 보낸다
String id = event.webhookId();                            // 이벤트당 고정
String ts = String.valueOf(Instant.now().getEpochSecond()); // 시도마다 새로
String msg = id + "." + ts + ".";
byte[] sig = hmacSha256(keyBytes, concat(msg.getBytes(UTF_8), payload));
```

- **직렬화한 바이트와 보낸 바이트가 같아야 합니다.** 발송 직전에 한 번 직렬화하고, 그 배열을 그대로 씁니다.
- **`id`는 재시도해도 고정, `ts`는 시도마다 새로.** 받는 쪽이 "오래된 재전송"을 거부하지 않으면서 "오래된 재생"은 거부할 수 있게 하는 조합입니다.
- **시크릿은 엔드포인트마다 따로.** 하나를 여러 고객이 공유하면 한 곳이 털렸을 때 전부 위조할 수 있습니다.
- **교체 기간에는 서명을 두 개 보냅니다.** 헤더가 공백 구분 목록인 이유입니다.

## 6. 보내는 쪽 ②: SSRF — 가장 치명적인 구멍

고객이 콜백 URL을 입력하고 우리 워커가 그 URL로 요청을 보내는 순간, 우리 서버는 **공격자가 지정한 주소로 접속하는 대리인**이 됩니다. 이게 SSRF입니다.

### 6.1 막아야 할 주소

| 대역 | 예 | 이유 |
|---|---|---|
| 루프백 | `127.0.0.1/8`, `::1` | 같은 호스트의 관리 포트 |
| 사설망 | `10/8`, `172.16/12`, `192.168/16`, `fc00::/7` | 내부 서비스 |
| 링크 로컬 | `169.254.0.0/16`, `fe80::/10` | 클라우드 메타데이터(`169.254.169.254`) |
| 예약·기타 | `0.0.0.0/8`, `100.64/10`, `ff00::/8` | 의미 없는 대상·멀티캐스트 |
| IPv4 매핑 IPv6 | `::ffff:127.0.0.1` | 위 목록 우회 |

`169.254.169.254`는 AWS·GCP·Azure의 인스턴스 메타데이터입니다. 접근 권한이 있는 인스턴스 역할이 붙어 있으면 임시 자격 증명이 그대로 나옵니다. AWS는 IMDSv2로 토큰을 요구해 위험을 줄였지만, 역할 권한이 있는 서버에서는 여전히 유효한 공격입니다. GCP의 `metadata.google.internal`처럼 **호스트 이름**으로 접근하는 경로도 같이 막아야 합니다.

숫자 표기도 함께 봅니다. `http://2130706433/`(10진수), `http://0x7f000001/`(16진수), `http://0177.0.0.1/`(8진수)는 파서에 따라 `127.0.0.1`로 해석됩니다. URL 파서의 결과가 아니라 **최종 해석된 IP**를 기준으로 판단해야 합니다.

### 6.2 함정: 검증 시점과 연결 시점의 DNS가 다르다 (DNS Rebinding)

```
1) 검증: customer.com → 203.0.113.10 (공개 IP) → 통과
2) 공격자: TTL 0~1초로 DNS 응답을 10.0.0.5로 바꿈
3) HTTP 클라이언트: customer.com을 다시 해석 → 10.0.0.5로 접속
```

검증과 실제 연결 사이에 시간이 있고, 그 사이에 DNS를 두 번 해석하면 검증이 무의미해집니다(TOCTOU). 방어는 **해석한 IP로 소켓을 고정**하는 것입니다. 연결할 때 DNS를 다시 묻지 않게 만듭니다.

- **OkHttp(Java)** — `Dns` 인터페이스를 구현해 검증한 주소를 그대로 돌려줍니다. TLS 검증과 SNI는 원래 호스트명으로 이뤄집니다.
- **Go** — `net.Dialer.Control`에서 연결 직전의 주소를 받아 사설 IP면 `syscall.EACCES`로 끊습니다. 이미 해석된 IP가 넘어오므로 재해석 창이 없습니다.
- **Node.js(undici)** — `new Agent({ connect: { lookup } })`에 검증하는 `lookup`을 넣습니다.
- **curl** — `CURLOPT_RESOLVE`(CLI는 `--resolve`)로 `호스트:443:IP`를 고정합니다.

JVM 기본 `HttpClient`는 DNS 해석을 갈아끼우는 공식 훅이 없습니다. 그래서 자바에서는 OkHttp·Apache HttpClient 5처럼 해석기를 주입할 수 있는 클라이언트를 쓰거나, 아래의 이그레스 프록시로 우회하는 편이 현실적입니다.

### 6.3 더 확실한 길: 이그레스 프록시

```mermaid
flowchart TB
  W["발송 워커"] --> P["이그레스 프록시"]
  P --> V{"대상 IP가 공개망인가?"}
  V -->|"아니오"| X["차단·기록"]
  V -->|"예"| C["공개 IP로 연결"]
  C --> H{"3xx 응답?"}
  H -->|"예"| F["실패 처리 · 추적 안 함"]
  H -->|"아니오"| S{"2xx?"}
  S -->|"예"| OK["성공"]
  S -->|"아니오"| R["재시도 큐"]
```

Stripe가 공개한 [Smokescreen](https://github.com/stripe/smokescreen)이 이런 프록시입니다. 애플리케이션은 프록시로만 나가고, 프록시가 목적지 IP를 검사해 사설망이면 거부합니다. 애플리케이션마다 클라이언트별 핀 고정 코드를 넣는 것보다, 네트워크 경계에서 한 번 막는 쪽이 새 언어·새 라이브러리가 들어와도 새지 않습니다. 쿠버네티스라면 아웃바운드 전용 서브넷과 네트워크 정책으로 "인터넷은 프록시를 통해서만"을 강제할 수 있습니다.

### 6.4 그 밖의 규칙

- **`https`만 허용하고, 인증서를 검증합니다.** 사설 CA·자체 서명을 허용하면 중간자에게 본문을 넘깁니다.
- **리디렉션을 따라가지 않습니다.** 1홉만 허용하거나, 따라갈 때마다 같은 IP 검증을 다시 합니다.
- **응답 크기를 제한합니다.** 무한 스트림을 읽으면 워커가 멈춥니다.
- **응답 본문을 사용자에게 돌려주지 않습니다.** 블라인드 SSRF라도 내부 포트 스캔과 타이밍 정보는 새어 나갑니다.
- **URL 검증은 저장 시점과 발송 시점 모두.** 저장할 때만 검사하면, DNS가 바뀌거나 설정이 바뀐 뒤에 뚫립니다.

## 7. 체크리스트

**받는 쪽**

- [ ] 서명을 **원본 바이트**로 검증하는가 (DTO 재직렬화 금지)
- [ ] 상수 시간 비교(`MessageDigest.isEqual`·`timingSafeEqual`·`compare_digest`)인가
- [ ] 타임스탬프 허용 오차가 300초이고, `0`으로 꺼 두지 않았는가
- [ ] `whsec_` 키를 생태계에 맞게 해석하는가(base64 디코드 vs 문자열 그대로)
- [ ] `webhook-id`로 중복을 막고, DB 유니크 제약까지 있는가
- [ ] 검증 전에 본문 크기를 제한하는가 (1MB)
- [ ] 검증 실패율을 지표·알림으로 보는가

**보내는 쪽**

- [ ] 이벤트를 Outbox에 저장하고 워커가 보내는가
- [ ] 성공은 `2xx`만, `3xx`는 실패인가
- [ ] 지수 백오프 + 지터, 기간·횟수 상한이 있는가
- [ ] 엔드포인트별 동시성·서킷 브레이커로 격리했는가
- [ ] 서명 대상은 `id.timestamp.body`이고, `id`는 고정·`ts`는 시도마다 갱신인가
- [ ] 사설·루프백·링크 로컬 IP를 차단하고, 해석된 IP로 소켓을 고정했는가
- [ ] 리디렉션을 따라가지 않는가
- [ ] 재시도를 포기한 이벤트를 DLQ에 남기고 고객에게 알리는가

## 마무리

웹훅은 "HTTP 요청 하나 보내고 받는 일"이 아니라, 인증되지 않은 입력을 받아들이고(at-least-once) 우리가 남의 주소로 나가는 통로를 관리하는 일입니다. 받는 쪽에서 실제로 깨지는 것은 대개 서명 알고리즘이 아니라 **본문을 다시 직렬화한 코드**와 **타임스탬프 검사를 꺼 둔 설정**이고, 보내는 쪽에서 크게 다치는 것은 대개 재시도 부족이 아니라 **콜백 URL을 그대로 믿은 코드**입니다.

이 두 경계를 먼저 세워 두면, 그 위에 붙이는 결제·배송·알림 연동은 예상대로 동작합니다. 이벤트를 안전하게 쌓아 두는 방법은 [Transactional Outbox 패턴 실무 설계](/posts/transactional-outbox-pattern/)와 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)에, 재시도 폭주를 막는 설정은 [서킷 브레이커와 재시도 실무 설계](/posts/circuit-breaker-and-retry-design/)에 이어서 정리해 두었습니다.
