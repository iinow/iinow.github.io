---
layout: post
title: "API 멱등성 키 실무 설계 — Idempotency-Key 표준 초안, PostgreSQL 잠금, 재시도 정책"
summary: "결제·주문 API에서 타임아웃 한 번이 중복 결제가 되는 문제를 막는 Idempotency-Key를, IETF 표준 초안 draft-ietf-httpapi-idempotency-key-header-09(2026-11-21)의 문법·지문·오류 코드(400·409·422)에 맞춰 설계합니다. PostgreSQL 유니크 제약과 ON CONFLICT로 동시 요청을 한 번에 정리하는 테이블·SQL·Spring Boot 코드, 같은 트랜잭션에 넣을지 따로 커밋할지의 판단 기준, 5xx·4xx를 저장할지, 임대(lease) 만료와 인수, Redis를 앞단에 둘 때의 함정, Stripe·Adyen과 비교한 보관 기간, 클라이언트가 매번 새 UUID를 만드는 실수까지 정리했습니다."
image: /img/og/idempotency-key-design.png
image_alt: "API 멱등성 키 실무 설계 — Idempotency-Key 표준 초안, PostgreSQL 잠금, 재시도 정책"
category: 개발
lang: ko
ref: idempotency-key-design
---

<dl class="facts">
  <div><dt>표준 초안</dt><dd>draft-09<small> 2026.11.21</small></dd></div>
  <div><dt>동시 요청</dt><dd>409<small> Conflict</small></dd></div>
  <div><dt>키 재사용</dt><dd>422<small> Unprocessable</small></dd></div>
  <div><dt>핵심 한 줄</dt><dd>유니크<small> 제약이 락이다</small></dd></div>
</dl>

## 타임아웃 하나가 만드는 두 가지 사실

`POST /orders`로 주문을 만드는 API를 생각해 봅시다. 클라이언트가 요청을 보내고 30초를 기다렸는데 응답이 오지 않았습니다. 이때 클라이언트가 아는 사실은 **"모른다"** 하나뿐입니다.

- 서버가 요청을 받지 못했을 수 있다 → 다시 보내야 한다.
- 서버가 주문을 만들고 커밋까지 했는데 응답만 유실됐을 수 있다 → 다시 보내면 주문이 두 개가 된다.

이 모호함은 네트워크가 조금만 흔들려도 생깁니다. 재시도를 안 하면 주문이 사라지고, 하면 중복이 생깁니다. 선택지가 둘 다 나쁜 이유는, HTTP의 `POST`가 **본래 멱등하지 않기** 때문입니다. RFC 9110은 `OPTIONS`·`HEAD`·`GET`·`PUT`·`DELETE`를 멱등으로, `POST`·`PATCH`를 그렇지 않은 것으로 규정합니다([RFC 9110](https://www.rfc-editor.org/rfc/rfc9110)).

해법은 서버가 "이 요청, 아까 그 요청이네"를 알아보는 것입니다. 클라이언트가 **사용자 의도 하나당 한 번** 만든 키를 헤더에 실어 보내고, 서버는 그 키로 요청과 결과를 기억합니다. 이 헤더의 이름과 동작을 IETF HTTPAPI 워킹그룹이 문서로 정리하고 있는데, 2026년 11월 21일에 나온 **draft-ietf-httpapi-idempotency-key-header-09**가 최신입니다.

## 표준 초안이 정한 것과, 정하지 않은 것

초안은 14쪽짜리 WG 문서(Standards Track 지향, 2027년 5월 25일 만료)이고 [본문](https://www.ietf.org/archive/id/draft-ietf-httpapi-idempotency-key-header-09.html)에서 실무에 필요한 부분은 다섯 가지입니다.

| 항목 | 초안이 말하는 것 |
|---|---|
| 문법 | `Idempotency-Key`는 Item Structured Header Field([RFC 9651](https://www.rfc-editor.org/rfc/rfc9651))이고 값은 **String** |
| 유일성 | 키는 유일해야 하고, **다른 페이로드에 재사용하면 안 된다**. UUID([RFC 9562](https://www.rfc-editor.org/rfc/rfc9562)) 권장 |
| 지문 | 서버가 요청 페이로드의 지문(fingerprint)을 키와 함께 저장해 **다른 요청에 키가 재사용된 것**을 탐지할 수 있다 |
| 만료 | 서버가 만료 정책을 정해 문서에 공개해야 한다(RECOMMENDED) |
| 오류 | 키 누락 `400`, 같은 키·다른 페이로드 `422`, 원 요청 처리 중 재시도 `409` |

여기서 실무적으로 중요한 두 가지가 있습니다.

**첫째, 값이 String이라 따옴표가 정규형입니다.** 구조화 헤더 문법에서 문자열은 큰따옴표로 감쌉니다.

```http
Idempotency-Key: "8e03978e-40d5-43e8-bc93-6894a57f9324"
```

초안도 예제를 이렇게 씁니다. 다만 Stripe·Adyen 같은 기존 API는 따옴표 없는 값을 그대로 받아 왔으니, **서버는 받을 때 둘 다 허용하고 저장은 따옴표를 벗긴 값으로** 하는 편이 안전합니다. 클라이언트를 새로 만든다면 초안대로 따옴표를 붙이세요.

**둘째, 초안은 "재생됐다"를 알리는 헤더를 정하지 않습니다.** 응답 본문과 상태 코드를 원 요청과 같게 돌려주는 것까지가 초안의 요구이고, 그 뒤는 서버 재량입니다. 저는 재생 응답에 `Idempotent-Replayed: true`를 붙이는 쪽을 씁니다. 디버깅할 때 "지금 내가 처음 응답을 보는 건가, 캐시된 응답을 보는 건가"가 로그에서 바로 갈리기 때문입니다.

전체 흐름은 이렇게 됩니다.

```mermaid
sequenceDiagram
  autonumber
  participant C as "클라이언트"
  participant A as "API 서버"
  participant D as "PostgreSQL"
  participant P as "결제사 API"
  C->>A: "POST /orders + Idempotency-Key"
  A->>D: "키 예약 (INSERT ... ON CONFLICT DO NOTHING)"
  D-->>A: "1행 = 이 요청이 키를 잡음"
  A->>P: "승인 요청"
  P-->>A: "승인 완료"
  A->>D: "state=completed, 응답 본문 저장"
  A-->>C: "201 Created"
  Note over C,A: "응답이 유실됨 (클라이언트 타임아웃)"
  C->>A: "같은 키로 재시도"
  A->>D: "같은 키 조회"
  D-->>A: "completed + 저장된 응답"
  A-->>C: "201 Created (재생, 결제 승인 1회)"
```

초안이 말하는 409는 위 그림의 **3번 줄과 6번 줄 사이**에 클라이언트 재시도가 끼어들 때입니다. 원 요청이 아직 결제사 응답을 기다리는 중이면, 서버는 "같은 키로 지금 하나가 돌고 있다"고 답해야 합니다.

## PostgreSQL 테이블 하나로 끝내는 구현

멱등성 저장소를 만들 때 가장 흔한 실수가 **조회하고 없으면 삽입**입니다.

```sql
-- 이렇게 하면 안 됩니다
SELECT ... FROM idempotency_key WHERE key = ?;  -- 없음
INSERT INTO idempotency_key ...;                -- 두 요청이 동시에 여기 도착
```

두 요청이 같은 순간에 조회하면 둘 다 "없음"을 보고 둘 다 삽입합니다. 이 경쟁은 애플리케이션 코드로는 못 막습니다. **유니크 제약이 유일하게 확실한 중재자**입니다.

```sql
CREATE TABLE idempotency_key (
    scope                  text        NOT NULL,   -- 테넌트 + API 자격증명
    key                    text        NOT NULL,   -- 클라이언트가 보낸 값 (따옴표 제거)
    fingerprint            bytea       NOT NULL,   -- method + path + 정규화한 본문의 SHA-256
    state                  text        NOT NULL DEFAULT 'in_progress'
                           CHECK (state IN ('in_progress', 'completed')),
    locked_at              timestamptz NOT NULL DEFAULT now(),  -- 임대 시작 시각
    response_status        int,
    response_content_type  text,
    response_body          bytea,
    created_at             timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (scope, key)
);

-- 만료 정리 작업이 쓸 인덱스
CREATE INDEX idempotency_key_expires_at ON idempotency_key (created_at);
```

설계에서 짚고 갈 점이 네 가지 있습니다.

- **`PRIMARY KEY`는 `(scope, key)`**: 키만으로 유니크를 걸면 테넌트 A가 테넌트 B의 키를 추측해 다른 사람 응답을 받아 볼 수 있습니다. 초안의 Security Considerations가 권하는 것이 정확히 이 "복합 키"입니다. `scope`에는 테넌트 ID와 API 자격증명을 함께 넣으세요.
- **`fingerprint`는 `bytea`**: 해시를 hex 문자열로 저장하면 2배로 커집니다. SHA-256은 32바이트입니다.
- **`locked_at`은 감시견**: 요청을 잡은 워커가 죽으면 행이 영원히 `in_progress`로 남습니다. 임대 시간을 두고, 넘긴 행은 다른 요청이 인수합니다.
- **응답 본문도 저장**: 상태 코드만 저장하면 재시도한 클라이언트가 `201`만 받고 `id`를 못 받습니다. `Content-Type`도 같이 저장합니다.

키를 잡는 SQL은 한 문장입니다.

```sql
INSERT INTO idempotency_key (scope, key, fingerprint)
VALUES (:scope, :key, :fp)
ON CONFLICT (scope, key) DO NOTHING;
```

**1행이 삽입되면 이 요청이 키의 주인입니다.** 0행이면 이미 누군가 잡았으니 기존 행을 봐야 합니다. 여기서 PostgreSQL의 동작이 중요합니다. 같은 키를 넣는 트랜잭션이 아직 커밋되지 않았으면, 두 번째 `INSERT`는 **기다립니다**. 그래서 "아직 처리 중"과 "이미 끝남"이 섞이지 않습니다. 대신 그 대기 시간이 커넥션을 붙잡으므로, 예약은 짧은 트랜잭션으로 끝내고 본 작업은 밖에서 하세요.

분기는 네 갈래로 정리됩니다.

```mermaid
flowchart TD
  S["POST / PATCH + Idempotency-Key"] --> V{"형식 검증 통과?"}
  V -- "아니오" --> E400["400 + application/problem+json"]
  V -- "예" --> I["INSERT ... ON CONFLICT DO NOTHING"]
  I --> R{"1행 삽입?"}
  R -- "예" --> RUN["본 작업 실행"]
  R -- "아니오" --> SEL["기존 행 잠금 조회 (FOR UPDATE)"]
  SEL --> F{"fingerprint 일치?"}
  F -- "아니오" --> E422["422 키 재사용"]
  F -- "예" --> ST{"state"}
  ST -- "completed" --> REP["저장한 상태·본문 재생"]
  ST -- "in_progress / 임대 유효" --> E409["409 + Retry-After"]
  ST -- "in_progress / 임대 만료" --> RUN
```

이 판단 순서에는 이유가 있습니다. **지문 검사를 상태 검사보다 먼저** 해야 합니다. 순서가 뒤집히면 다른 요청에 키를 잘못 쓴 클라이언트에게 **남의 응답을 돌려주게** 됩니다. 초안도 지문이 맞지 않으면 원 요청의 결과를 주지 말라고 명시합니다.

### Spring Boot 코드

Spring MVC에서 가장 손이 적게 가는 자리는 `OncePerRequestFilter`입니다. `@RequestBody` 역직렬화가 끝난 뒤에는 원문 바이트를 얻기 어렵기 때문에, 필터에서 요청을 감싸 두고 지문을 계산합니다.

```java
@Component
@Order(Ordered.HIGHEST_PRECEDENCE + 10)
public class IdempotencyFilter extends OncePerRequestFilter {

    private static final Set<String> METHODS = Set.of("POST", "PATCH");

    private final IdempotencyStore store;

    public IdempotencyFilter(IdempotencyStore store) {
        this.store = store;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res,
                                    FilterChain chain) throws ServletException, IOException {
        String header = req.getHeader("Idempotency-Key");
        if (header == null || !METHODS.contains(req.getMethod())) {
            chain.doFilter(req, res);
            return;
        }
        String key = IdempotencyKeys.normalize(header);      // 따옴표 제거 + 255자·형식 검증
        if (key == null) {
            writeProblem(res, 400, "Idempotency-Key is malformed");
            return;
        }

        var request = new ContentCachingRequestWrapper(req, 1_048_576);
        byte[] body = request.getInputStream().readAllBytes();   // 캐시에 남아 컨트롤러가 다시 읽는다
        byte[] fp = IdempotencyKeys.fingerprint(req.getMethod(), req.getRequestURI(), body);
        String scope = IdempotencyKeys.scopeOf(req);              // 테넌트 + 자격증명

        switch (store.claim(scope, key, fp)) {
            case IdempotencyStore.Replay r -> {
                res.setStatus(r.status());
                if (r.contentType() != null) res.setContentType(r.contentType());
                res.setHeader("Idempotent-Replayed", "true");
                res.getOutputStream().write(r.body());
            }
            case IdempotencyStore.InProgress ignored ->
                writeProblem(res, 409, "A request is outstanding for this Idempotency-Key");
            case IdempotencyStore.Mismatch ignored ->
                writeProblem(res, 422, "Idempotency-Key is already used");
            case IdempotencyStore.Proceed ignored -> {
                var response = new ContentCachingResponseWrapper(res);
                chain.doFilter(request, response);                // 컨트롤러·서비스가 실행됨

                byte[] out = response.getContentAsByteArray();    // 재생용으로 먼저 복사
                int status = response.getStatus();
                if (status < 500) {
                    store.complete(scope, key, status, response.getContentType(), out);
                } else {
                    store.release(scope, key);                    // 부작용이 확실히 없을 때만
                }
                response.copyBodyToResponse();                    // 클라이언트로 실제 전송
            }
        }
    }
}
```

`ContentCachingRequestWrapper`에 캐시 한도를 넘겨 둔 것에 주의하세요. 한도를 넘으면 캐시가 잘려 **지문이 원문과 달라집니다**. 큰 업로드가 있는 API라면 필터 앞단에서 `Content-Length`를 보고 `413`으로 끊거나, 지문을 본문 대신 필드 단위로 계산해야 합니다.

저장 쪽은 트랜잭션 두 개짜리 짧은 메서드입니다.

```java
@Component
public class IdempotencyStore {

    public sealed interface Claim permits Proceed, Replay, InProgress, Mismatch {}
    public record Proceed() implements Claim {}
    public record Replay(int status, String contentType, byte[] body) implements Claim {}
    public record InProgress() implements Claim {}
    public record Mismatch() implements Claim {}

    private static final Duration LEASE = Duration.ofSeconds(30);
    private final JdbcClient jdbc;
    private final TransactionTemplate tx;

    public Claim claim(String scope, String key, byte[] fp) {
        int inserted = jdbc.sql("""
                INSERT INTO idempotency_key (scope, key, fingerprint)
                VALUES (:scope, :key, :fp)
                ON CONFLICT (scope, key) DO NOTHING
                """)
            .param("scope", scope).param("key", key).param("fp", fp)
            .update();
        if (inserted == 1) return new Proceed();

        return tx.execute(t -> {
            var row = jdbc.sql("""
                    SELECT fingerprint, state, locked_at,
                           response_status, response_content_type, response_body
                      FROM idempotency_key
                     WHERE scope = :scope AND key = :key
                     FOR UPDATE
                    """)
                .param("scope", scope).param("key", key)
                .query(KeyRow.class).optional().orElse(null);

            if (row == null) return new Proceed();              // 정리 작업과 겹친 경우
            if (!MessageDigest.isEqual(row.fingerprint(), fp)) return new Mismatch();
            if ("completed".equals(row.state()))
                return new Replay(row.responseStatus(), row.responseContentType(), row.responseBody());
            if (row.lockedAt().isAfter(Instant.now().minus(LEASE))) return new InProgress();

            jdbc.sql("UPDATE idempotency_key SET locked_at = now() WHERE scope = :scope AND key = :key")
                .param("scope", scope).param("key", key).update();
            return new Proceed();                               // 죽은 요청의 키를 인수
        });
    }
}
```

`row == null`인 경우가 실제로 드물게 생깁니다. 만료 정리 배치가 `INSERT`와 `SELECT` 사이에 그 행을 지워 버린 경우입니다. 이때는 `INSERT`부터 다시 시도하세요(최대 세 번이면 충분합니다). 재시도가 없으면 "키가 없는데 처리도 못 하는" 요청이 됩니다.

## 같은 트랜잭션에 넣을까, 따로 커밋할까

여기가 설계에서 가장 많이 갈리는 지점입니다. 정답은 **부작용이 어디까지 DB 안에 있느냐**에 달려 있습니다.

| 부작용 | 권장 | 이유 |
|---|---|---|
| DB 쓰기만 (주문·게시글·포인트) | **한 트랜잭션**: 키 예약 → 본 작업 → 응답 저장 → 커밋 | 롤백되면 키 행도 사라져 재시도가 곧바로 다시 실행됩니다. "했는지 안 했는지" 불확실한 구간이 없습니다 |
| 외부 API 호출 (결제·택배·알림) | **키 예약 커밋 → 외부 호출 → 응답 저장 커밋** | 외부 호출은 롤백이 안 됩니다. 중간에 죽으면 임대 만료 후 인수해 이어서 마무리해야 합니다 |

첫 번째 방식을 쓰면 `IdempotencyFilter`에서 `claim`을 부르는 대신, **서비스 메서드 안에서** `TransactionTemplate`으로 세 단계를 한 트랜잭션에 묶습니다.

```java
public OrderResponse create(Long tenantId, String key, CreateOrderRequest req) {
    byte[] fp = IdempotencyKeys.fingerprint("POST", "/orders", req);
    return tx.execute(t -> {
        var claim = store.claimInTx(tenantId, key, fp);   // 같은 트랜잭션에서 INSERT
        if (claim instanceof IdempotencyStore.Replay r) return r.asOrderResponse();
        if (claim instanceof IdempotencyStore.InProgress) throw new IdempotencyConflictException();
        if (claim instanceof IdempotencyStore.Mismatch) throw new IdempotencyMismatchException();

        OrderResponse created = orderService.place(tenantId, req);   // 실제 주문 생성
        store.completeInTx(tenantId, key, 201, created);             // 응답도 같이 저장
        return created;
    });
}
```

이 구조의 장점은 **"주문은 만들어졌는데 멱등성 키는 안 남은" 상태가 없다**는 것입니다. 둘이 같은 커밋에 들어가기 때문입니다. 반대로 외부 결제가 끼면 그렇게 할 수 없습니다.

외부 호출이 낄 때는 키를 **작은 워크플로**로 다룹니다. Stripe의 Brandur Leach가 정리한 방식과 같은 계열입니다. 행에 `recovery_point` 컬럼을 두고 `started` → `payment_authorized` → `completed`처럼 진행 지점을 적어 두면, 인수한 요청이 처음부터 다시 할지 승인 이후부터 이어갈지 정할 수 있습니다. 이때 인수는 **조심해야** 합니다.

> 임대가 만료됐다는 것은 워커가 느렸다는 뜻이지, 죽었다는 뜻이 아닙니다. 멈췄던 워커가 뒤늦게 살아나 결제를 승인하고, 새 주인이 또 승인하면 두 번 결제가 됩니다. 그래서 외부 결제사 쪽에 **자체 멱등 키를 반드시 함께** 보내야 합니다(대부분의 PG가 `Idempotency-Key`를 받습니다). 우리 키가 두 번 처리되더라도 결제는 한 번만 되도록 이중으로 잠그는 것입니다.

키의 생애주기는 상태도 하나로 정리됩니다.

```mermaid
stateDiagram-v2
  state "실행 중" as IP
  state "완료" as DONE
  [*] --> IP: 키 최초 사용
  IP --> DONE: 응답 저장
  IP --> IP: 임대 만료 후 다른 요청이 인수
  DONE --> [*]: 보관 기간 경과 후 삭제
```

## 5xx와 4xx를 저장할 것인가

"응답을 저장한다"고 하면 다 저장하고 싶어집니다. 그런데 저장 정책을 잘못 잡으면 클라이언트가 **영원히 실패하는 응답을 재생**받습니다.

| 결과 | 저장 | 재시도 시 |
|---|---|---|
| 2xx | 저장 | 저장한 상태·본문 그대로 재생 |
| 4xx — 요청 검증 실패(400, 422) | 저장 안 함 | 같은 키로 다시 보내면 다시 검증 |
| 4xx — 비즈니스 거절(재고 없음 등) | 취향 | 저장하면 같은 답, 안 하면 다시 시도. **같은 답을 주는 쪽을 권합니다** |
| 429, 503 | 저장 안 함 | 서버가 요청을 처리하지 않았으므로 재시도 허용 |
| 5xx | 저장 안 함(또는 임대 만료 대기) | 부작용 여부를 확인한 뒤에만 다시 실행 |

Stripe API v1은 조금 다릅니다. **엔드포인트 실행이 시작된 뒤에는 500 응답도 저장**하고, 같은 키의 재시도에 그 500을 그대로 돌려줍니다. 반면 검증 실패나 동시 요청 충돌처럼 실행이 시작되지 않은 요청은 저장하지 않습니다. 어느 쪽이든 일관된 원칙은 같습니다. **"실행이 시작됐는가"를 기준으로 저장 여부를 가른다**는 것입니다.

409와 422는 저장하지 않습니다. 상태가 아니라 **그 순간의 사실**이기 때문입니다. 409는 몇 초 뒤면 사라지고, 422는 클라이언트가 키를 잘못 쓴 것이지 요청의 결과가 아닙니다.

## Redis를 앞단에 둘 때

조회가 잦아 DB가 부담스러우면 Redis를 앞에 두고 싶어집니다. 가능하지만, **Redis를 진실의 원천으로 쓰면 안 됩니다**.

```bash
# 흔히 보는 형태
SET idem:{tenant}:{key} "in_progress" NX PX 30000
```

이 한 줄은 원자적이라 동시 요청을 잘 막습니다. 문제는 그다음입니다.

- **TTL이 처리 시간보다 짧으면** 두 번째 요청이 통과해 중복 실행됩니다. 처리 시간이 들쭉날쭉하면 TTL을 아무리 늘려도 언젠가 뚫립니다.
- **Redis가 재시작되거나 장애 조치되면** 키가 사라집니다. AOF/RDB 설정에 따라 수 초에서 수십 초 분량이 유실될 수 있고, 그 사이 재시도가 들어오면 중복입니다.
- **응답 본문을 저장하기엔 애매합니다.** 재생 응답까지 Redis에 넣으면 만료·메모리 정책이 곧 API 계약이 되어 버립니다.

그래서 실무에서는 **2단 구조**를 씁니다. Redis는 빠른 1차 거름망(같은 키의 폭주를 DB까지 보내지 않음)이고, **최종 판정은 PostgreSQL의 유니크 제약**이 합니다. Redis에서 `NX`가 실패하면 409를 바로 돌려주되, DB 행이 `completed`면 재생 응답을 줍니다. Redis가 통째로 날아가도 DB가 마지막 방어선으로 남습니다.

반대로 **단일 인스턴스 안에서만** 중복을 막으면 되는 경우(배치 잡 중복 실행 방지 등)라면 Redis 하나로 충분합니다. 이때도 TTL은 "최대 처리 시간 × 3"처럼 여유를 두고, 처리 시간을 계측해 감시하세요.

## 실제 서비스들은 어떻게 하고 있나

| | Stripe API v1 | Stripe API v2 | Adyen | IETF draft-09 |
|---|---|---|---|---|
| 헤더 | `Idempotency-Key` | `Idempotency-Key` | `idempotency-key` | `Idempotency-Key` (String) |
| 보관 | 24시간 | 30일 | 7~14일 | 서버가 공개 |
| 적용 메서드 | `POST` (+`DELETE`는 무효) | `POST`·`DELETE` | `POST` | `POST`·`PATCH` |
| 같은 키 재시도 | 첫 응답(500 포함) 재생 | 실패한 작업을 이어서 재실행, 갱신된 응답 | 첫 응답 반환 | 의도에 맞는 응답 |
| 진행 중 재시도 | — | — | `409`/`422`, 오류 코드 704 | `409` |
| 키 재사용(다른 본문) | 오류 | — | — | `422` |
| 키 길이 | 255자 | 255자 | 64자 | 제한 없음(서버가 정함) |

읽는 법이 있습니다. **보관 기간은 "재시도 창"과 같습니다.** 24시간은 결제 API에 충분하고, 30일은 클라이언트가 훨씬 느리게 재시도할 수 있는 v2의 성격을 반영합니다. Adyen은 7~14일을 두고, 키를 **회사 계정 단위**로 유일하게 관리합니다. 초안의 `scope` 개념을 실제로 적용한 예입니다.

Adyen 문서에는 실무적인 문장이 하나 있습니다. 같은 키로 동시에 두 요청이 오면 **하나는 처리되고 다른 하나는 transient error**를 받는다는 것, 그리고 그 응답에 `transient-error: true` 헤더가 붙어 **"같은 키로 나중에 다시 보내도 된다"**는 신호를 준다는 것입니다. 409만 던지고 "언제 다시 보내도 되는지"를 말하지 않는 API는 클라이언트를 추측하게 만듭니다. `Retry-After`를 붙이거나 이런 명시적 신호를 두는 편이 낫습니다.

## 클라이언트 쪽에서 대부분 무너진다

서버를 아무리 잘 만들어도, 클라이언트가 **재시도할 때마다 새 UUID를 만들면** 아무 의미가 없습니다. 이건 생각보다 흔합니다. 재시도 루프 안에서 `UUID.randomUUID()`를 부르거나, 모바일 앱이 요청을 보낸 뒤 앱이 죽어서 다시 열렸을 때 새 키를 만드는 경우입니다.

클라이언트가 지켜야 할 것은 세 가지입니다.

1. **키는 사용자 의도 하나당 하나.** "결제하기" 버튼을 누른 시점에 키를 만들고, 성공 응답을 받을 때까지 그 키를 씁니다.
2. **보내기 전에 저장.** 앱이 죽었다 살아나도 같은 키를 다시 써야 합니다. `localStorage`나 SQLite에 `(의도, 키)`를 남기고, 성공 응답을 받으면 지웁니다.
3. **재시도는 지수 백오프 + 지터.** 재시도 폭주는 서버를 더 오래 죽입니다.

`4xx` 중 `409`는 재시도해도 되는 신호이고, `422`는 **재시도하면 안 되는** 신호입니다(키를 새로 만들어야 합니다). `400`은 키를 아예 안 보낸 것이니 클라이언트 버그입니다.

## 남은 함정들

**지문 정규화.** 같은 요청인데 지문이 달라지면 정상 재시도가 422로 거절됩니다. 흔한 원인은 JSON 객체 키 순서, 생략된 기본값(`currency` 생략 vs `"USD"` 명시), 클라이언트가 매번 넣는 타임스탬프입니다. 방법은 두 가지입니다.

- **원문 바이트 해시**: 구현이 쉽고 본문을 그대로 보존합니다. 대신 키 순서만 달라도 다른 요청이 됩니다.
- **정규화 후 해시**: DTO를 고정된 필드 순서로 직렬화하고, 기본값을 채운 뒤 해시합니다. 타임스탬프처럼 매번 바뀌는 필드는 제외 목록에 넣습니다.

작은 서비스라면 원문 해시로 시작하고, 422가 실제로 발생하기 시작하면 정규화로 옮기는 편이 현실적입니다.

**지문에 무엇을 넣을지.** 초안은 "페이로드의 지문"이라고만 합니다. 실무에서는 `method + path + 본문`을 넣습니다. path를 빼면 `/orders`와 `/refunds`에 같은 키를 쓸 수 있게 되고, 그러면 다른 종류의 요청에 남의 응답이 재생됩니다. `scope`에 테넌트를 넣는 것도 같은 이유입니다.

**키에 개인정보를 넣지 마세요.** 이메일·전화번호를 키로 쓰면 로그와 모니터링에 그대로 남습니다. 초안도 UUID를 권합니다.

**GET·DELETE에 보내지 마세요.** 이미 멱등이고, 저장소만 낭비합니다.

**"멱등성 키 = exactly once"가 아닙니다.** 멱등성 키는 **클라이언트 재시도 창 안에서** 중복 실행을 막습니다. 내부의 비동기 소비자(카프카 컨슈머, 배치)가 같은 이벤트를 두 번 처리하는 문제는 별개이고, 그건 이벤트 ID 기반 중복 제거나 아웃박스 패턴으로 풀어야 합니다. 멱등성 키는 "HTTP 요청의 재시도"라는 좁은 문제를 아주 잘 푸는 도구입니다.

**게이트웨이의 재시도도 같은 키를 써야 합니다.** 로드밸런서나 서비스 메시가 5xx에서 자동 재시도할 때 새 키를 만들면, 애플리케이션 앞단에서 중복이 생깁니다. 재시도 정책이 있는 계층은 **원 요청의 헤더를 그대로 보존**하는지 확인하세요.

## 만료와 정리

키는 무한정 쌓입니다. 결제 API에 초당 100건이면 하루 864만 행, 한 달이면 2.6억 행입니다. 정리 전략은 두 가지입니다.

- **배치 삭제**: `DELETE FROM idempotency_key WHERE created_at < now() - interval '24 hours' LIMIT 10000;`을 반복합니다. 인덱스가 `created_at`에 있어야 하고, `LIMIT`으로 나눠 잠금을 짧게 유지합니다.
- **파티셔닝**: `created_at`을 기준으로 일 단위 파티션을 만들고 오래된 파티션을 `DROP`합니다. 대량 삭제의 진공 부담이 없어 운영이 편합니다.

어느 쪽이든 **보관 기간을 API 문서에 적으세요**. 초안이 RECOMMENDED로 요구하는 항목이고, 클라이언트가 "언제까지 같은 키로 재시도할 수 있는지"를 알아야 재시도 로직을 짤 수 있습니다.

## 체크리스트

- [ ] 유니크 제약이 `(scope, key)`인가? `scope`에 테넌트와 자격증명이 들어갔는가?
- [ ] 조회 후 삽입이 아니라 `INSERT ... ON CONFLICT`로 키를 잡는가?
- [ ] 지문 검사를 상태 검사보다 먼저 하는가?
- [ ] `in_progress`에 임대 시간이 있고, 만료된 키를 인수하는 경로가 있는가?
- [ ] 응답 **본문**까지 저장해 재생하는가? `Content-Type`은?
- [ ] 5xx를 저장하지 않는가? 저장 정책이 "실행 시작 여부"로 일관되는가?
- [ ] 409에 `Retry-After`나 재시도 가능 신호를 붙였는가?
- [ ] 외부 결제사 호출에도 멱등 키를 따로 보내는가?
- [ ] 클라이언트가 재시도 사이에 키를 유지하는가? 앱 재시작에도?
- [ ] 만료 정책이 있고, 문서에 공개했는가?

멱등성 키는 화려한 기술이 아닙니다. 테이블 하나, 유니크 제약 하나, 그리고 "실행이 시작됐는가"라는 질문 하나로 대부분이 해결됩니다. 대신 이 셋 중 하나가 빠지면 조용히 중복 결제가 생기고, 그때는 이미 늦습니다.
