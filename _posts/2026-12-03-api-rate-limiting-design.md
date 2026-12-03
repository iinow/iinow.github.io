---
layout: post
title: "API Rate Limiting 실무 설계 — Token Bucket, Sliding Window, GCRA와 Redis Lua까지"
summary: "초당 10건이라는 한 줄을 실제로 지키게 만드는 다섯 가지 알고리즘(Fixed Window, Sliding Window Log·Counter, Token Bucket, GCRA)을 메모리·경계 버스트·재시도 시각 산출 기준으로 비교하고, Redis Lua로 읽기·판단·쓰기를 원자적으로 묶는 Token Bucket·GCRA 스크립트를 작성합니다. 이어서 draft-ietf-httpapi-ratelimit-headers-12의 RateLimit-Policy·RateLimit·RateLimit-Partition 헤더와 429 응답 설계, Exponential Backoff + Full Jitter 클라이언트, Fail-open/Fail-closed 운영 기준과 키 계층 설계까지 정리했습니다."
image: /img/og/api-rate-limiting-design.png
image_alt: "API Rate Limiting 실무 설계 — Token Bucket, Sliding Window, GCRA와 Redis Lua까지"
category: 개발
lang: ko
ref: api-rate-limiting-design
---

<dl class="facts">
  <div><dt>알고리즘</dt><dd>5<small>종</small></dd></div>
  <div><dt>GCRA 상태</dt><dd>O(1)<small> · TAT 1개</small></dd></div>
  <div><dt>표준 초안</dt><dd>-12<small> 2026-11-20</small></dd></div>
  <div><dt>판단 왕복</dt><dd>1<small>회 EVALSHA</small></dd></div>
</dl>

## "초당 10건"이라고 적는 순간 사라지는 것들

API 문서에 `10 requests/second`라고 적는 것은 쉽습니다. 그 한 줄을 실제로 지키게 만드는 일은 다릅니다. 서버가 세 대면 세 대가 각자 세어서 실제로는 30건이 나가고, 게이트웨이가 두 겹이면 두 번 세어서 정상 사용자가 먼저 막힙니다. 한도를 넘겼을 때 429를 주면 클라이언트는 재시도하고, 그 재시도가 다시 한도를 넘겨 재시도를 부릅니다.

정리하면 실무에서 실제로 터지는 것은 네 가지입니다.

- **어디서 세는가** — 프로세스 로컬 카운터는 인스턴스 수만큼 한도가 늘어납니다. 한도는 공유 저장소(보통 Redis)에서 세야 합니다.
- **무엇을 세는가** — 요청 수만 세면 `GET /items/1`과 3초짜리 리포트 생성이 같은 1건입니다. 엔드포인트별 비용을 다르게 매겨야 합니다.
- **어떻게 세는가** — 읽고, 판단하고, 쓰는 사이에 다른 요청이 끼어들면 한도를 넘겨 통과시킵니다.
- **넘겼을 때 무엇을 알려 주는가** — `429`만 주면 클라이언트는 언제 다시 와야 할지 모릅니다. 그래서 재시도 폭풍이 옵니다.

이 글은 이 네 가지를 순서대로 다룹니다. 먼저 알고리즘 다섯 개를 "무엇을 저장하고 무엇을 보장하는가"로 비교하고, 그중 Token Bucket과 GCRA를 Redis Lua로 구현합니다. 다음으로 표준 초안이 정한 응답 헤더와 429 설계, 마지막으로 장애 상황에서 무엇을 우선할지(Fail-open/Fail-closed)와 키 설계를 정리합니다.

## 1. 알고리즘 다섯 개 — 저장하는 것과 보장하는 것

한도 하나를 구현하는 방법은 여러 가지이고, 차이는 거의 전부 **"무엇을 상태로 들고 있는가"** 에서 나옵니다.

### 1.1 Fixed Window — 카운터 하나

가장 단순합니다. 창마다 키를 만들고 `INCR` 합니다.

```text
rl:{user:42}:202612030930  →  INCR, 첫 요청이면 EXPIRE 60
```

메모리는 O(1)이고, Redis 명령도 한 번이면 됩니다. 문제는 **창 경계**입니다. 100건/60초 정책에서 창이 매 분 0초에 열린다면, 11:59:30에 100건, 12:00:30에 100건을 보낼 수 있습니다. 60초 안에 200건이 통과합니다. 정책이 의도한 최대치의 두 배입니다.

### 1.2 Sliding Window Log — 요청 시각을 전부 저장

요청마다 시각을 `ZSET`에 넣고, 창 밖으로 나간 항목을 지운 뒤 개수를 셉니다.

```text
ZREMRANGEBYSCORE rl:{user:42}:log 0 (now-60000)
ZCARD              rl:{user:42}:log
ZADD               rl:{user:42}:log now now
```

정확합니다. 경계 버스트도 없습니다. 대신 메모리가 O(N)입니다. 한도가 1000건/분이면 키 하나에 1000개 멤버가 들어가고, 활성 사용자가 10만이면 1억 개입니다. **한도가 작고 정확도가 중요한 곳**(OTP 발송 5건/10분, 로그인 실패 5건/15분)에만 쓰는 것이 맞습니다.

### 1.3 Sliding Window Counter — 두 카운터의 가중 평균

Fixed Window의 메모리와 Sliding Window Log의 정확도 사이입니다. 카운터를 두 개만 두고, 이전 창의 잔량을 경과 비율로 깎아 더합니다.

```text
estimated = prev_count * (1 - elapsed_ratio) + curr_count
```

현재 창이 15초 진행됐다면 이전 창의 75%만 남은 것으로 봅니다. 이전 창의 요청이 균등하게 분포했다고 가정하는 근사이고, 실제로는 그렇지 않지만 최대 오차가 실무에서 문제가 될 수준은 아닙니다. Fixed Window의 2배 버스트는 거의 사라집니다. 메모리는 O(1)입니다.

Redis Cluster에서는 두 키가 같은 슬롯에 있어야 하므로 해시 태그가 **필수**입니다.

```text
{rl:user:42}:cur , {rl:user:42}:prev
```

### 1.4 Token Bucket — 버스트를 허용하는 방식

버킷에 토큰을 담아 두고, 요청이 올 때마다 꺼냅니다. 토큰은 일정 속도로 다시 채워지고, 버킷 크기까지만 쌓입니다.

- `capacity` — 순간적으로 허용할 최대 폭 (burst)
- `refill` — 초당 보충량 (평균 처리율)

이 방식의 장점은 **"평균은 지키되 순간 몰림은 봐준다"** 는 정책을 그대로 표현한다는 점입니다. 모바일 앱이 화면을 열 때 요청 20건을 한꺼번에 보내는 것은 정상적인 사용 패턴이고, 그걸 막으면 사용자는 앱이 느리다고 느낍니다. Token Bucket은 평균 100/분을 지키면서 최대 100건까지는 즉시 통과시킬 수 있습니다.

상태는 해시 하나에 `tokens`와 `last_refill`. O(1)입니다.

### 1.5 GCRA — 타이머 없는 Leaky Bucket

GCRA(Generic Cell Rate Algorithm)는 ATM 시절에 나온 알고리즘이고, 지금은 API 게이트웨이에서 가장 깔끔한 선택지입니다. Leaky Bucket과 결과가 같으면서도, 백그라운드 틱도 타이머도 없이 **스칼라 값 하나**로 동작합니다.

그 값이 `TAT`(Theoretical Arrival Time)입니다. "이 클라이언트가 다음에 도착해도 좋은 이론상 시각"이라고 읽으면 됩니다.

```text
T    = w / q                 방출 간격      (60초 / 100건 = 600ms)
tau  = (burst - 1) * T       버스트 허용 폭  (99 * 600ms = 59.4초)

tat  = max(tat, now)         유휴 후에는 창이 비어 있다
allow_at = tat - tau

now >= allow_at  →  통과, tat = tat + T * cost
now <  allow_at  →  거절, retry_after = allow_at - now
```

`tat - tau`가 "지금 통과시켜도 되는 가장 이른 시각"입니다. 통과하면 `tat`이 `T`만큼 밀리고, 그래서 연속 요청은 `T` 간격으로만 통과합니다. `tau`만큼의 여유가 있으니 최대 `burst`건까지는 몰아서 통과합니다. 경계 버스트는 없습니다. 창이 고정되어 있지 않고 `tat`이 요청을 따라 흐르기 때문입니다.

GCRA가 실무에서 특히 좋은 이유는 **거절할 때 `retry_after`가 바로 나온다**는 점입니다. `allow_at - now`가 그대로 대기 시간입니다. Token Bucket에서 같은 값을 구하려면 `(cost - tokens) / refill`을 계산해야 하고, Sliding Window Counter에서는 "가중치가 언제 0이 되는가"를 풀어야 합니다.

### 1.6 비교표

| 알고리즘 | 상태 | 메모리 | 경계 버스트 | 순간 버스트 | 재시도 시각 | 어울리는 곳 |
|---|---|---|---|---|---|---|
| Fixed Window | 카운터 1개 | O(1) | 최대 2배 | 창 끝에 몰림 | 다음 창 시작 | 내부 배치, 단순 쿼터 |
| Sliding Window Log | 요청 시각 ZSET | O(N)/키 | 없음(정확) | 없음 | 가장 오래된 항목이 빠질 때 | OTP·로그인, 작은 한도 |
| Sliding Window Counter | 카운터 2개 | O(1) | 거의 없음(근사) | 약간 | 가중치 소진 시점 | 공개 API 일반 |
| Token Bucket | tokens, ts | O(1) | 없음 | capacity까지 | 토큰 보충 시점 | 버스트 허용 API, SDK |
| GCRA | TAT 1개 | O(1) | 없음 | burst까지 | `allow_at - now` | 게이트웨이·엣지 |

```mermaid
flowchart TB
  subgraph FIXED["고정 창 · 100건/분 · 매 분 0초에 리셋"]
    F1["11:59:30 에 100건"] --> F2["12:00:00 창 리셋"]
    F2 --> F3["12:00:30 에 100건"]
    F3 --> F4["60초 안에 200건 통과<br/>문서에 적은 한도의 2배"]
  end
  subgraph SLIDE["슬라이딩 카운터 · 가중 평균"]
    S1["이전 창 100 × 남은 비율 0.5"] --> S2["+ 현재 창 0"]
    S2 --> S3["추정 50건"]
    S3 --> S4["추가로 50건만 통과<br/>경계에서도 100건 유지"]
  end
  subgraph GCRA_D["GCRA · T=600ms · 버스트 100"]
    G1["tat = 마지막 통과 시각 + 600ms"] --> G2["now 가 tat - 59.4초 이상이면 통과"]
    G2 --> G3["몰아 보내도 101번째에서 거절<br/>retry_after 즉시 산출"]
  end
```

## 2. Redis에서 원자적으로 — TOCTOU를 Lua로 닫기

알고리즘을 정했으면 다음 문제는 **동시성**입니다. 애플리케이션에서 이렇게 쓰면 틀립니다.

```java
Long count = redis.opsForValue().get(key);   // 읽기
if (count == null || count < limit) {        // 판단
    redis.opsForValue().increment(key);      // 쓰기
    return true;
}
return false;
```

세 단계 사이에 다른 요청이 끼어듭니다. 한도가 100이고 잔량이 99일 때 요청 50개가 동시에 들어오면, 50개 모두 `99`를 읽고 50개 모두 통과합니다. 이것이 TOCTOU(Time-of-check to time-of-use) 경쟁 조건입니다. 부하가 높을수록, 즉 한도가 가장 필요한 순간에 정확히 더 많이 새어 나갑니다.

Redis는 명령 하나가 원자적이지만 **여러 명령을 묶어 주지는 않습니다**. `WATCH`/`MULTI`로도 되지만 재시도 루프를 직접 써야 하고, 조건이 늘어날수록 코드가 지저분해집니다. Lua 스크립트가 맞습니다. 스크립트 전체가 하나의 명령처럼 실행되고, 그 사이에 다른 클라이언트의 명령이 끼어들지 않습니다.

### 2.1 Token Bucket Lua

```lua
-- KEYS[1] : 버킷 키 (예: {rl:user:42}:tb)
-- ARGV[1] : capacity  버스트 상한 (예: 100)
-- ARGV[2] : refill    초당 보충량 (예: 100/60 = 1.6667)
-- ARGV[3] : cost      이 요청의 비용 (예: 1, 대량 조회 10)
-- return   : { allowed, remaining, retry_after_ms }

local capacity = tonumber(ARGV[1])
local refill   = tonumber(ARGV[2])
local cost     = tonumber(ARGV[3])

-- 앱 서버 시계가 아니라 Redis 시계를 쓴다. 스크립트 실행 동안 같은 값이다.
local t   = redis.call('TIME')
local now = tonumber(t[1]) + tonumber(t[2]) / 1000000

local b = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(b[1])
local ts     = tonumber(b[2])

if tokens == nil or ts == nil or ts > now then
  tokens = capacity          -- 처음 보는 키, 또는 시계가 뒤로 간 경우
  ts = now
end

tokens = math.min(capacity, tokens + (now - ts) * refill)

local allowed = 0
if tokens >= cost then
  tokens  = tokens - cost
  allowed = 1
end

-- 버킷이 가득 차면 더 볼 것이 없다. 그때까지 키를 살려 둔다.
local ttl_ms = math.ceil((capacity - tokens) / refill * 1000) + 1000
redis.call('HSET', KEYS[1], 'tokens', tokens, 'ts', now)
redis.call('PEXPIRE', KEYS[1], ttl_ms)

local retry_after_ms = 0
if allowed == 0 then
  retry_after_ms = math.ceil((cost - tokens) / refill * 1000)
end

return { allowed, math.floor(tokens), retry_after_ms }
```

몇 가지 짚어 둘 점이 있습니다.

- **시계**: `redis.call('TIME')`은 스크립트 실행 내내 같은 값을 돌려줍니다. 결정적인 실행을 보장하기 위해서입니다. 앱 서버의 `System.currentTimeMillis()`를 넘기면 서버 간 시계 오차만큼 토큰이 더 생기거나 덜 생깁니다. 여러 대가 1초씩 어긋나 있으면 그 1초 동안 토큰이 두 배로 보충됩니다.
- **부동소수**: 토큰을 소수로 저장하면 Redis가 `%.17g`로 직렬화합니다. 정밀도가 아쉬우면 밀리토큰 단위 정수로 저장해도 됩니다(`tokens * 1000`).
- **TTL**: 넣지 않으면 키가 영원히 남습니다. 버킷이 가득 차는 시간 + 1초로 잡으면, 그 시점 이후에는 키가 없어도 `capacity`로 시작하므로 결과가 같습니다.
- **시계 역행**: `ts > now`이면 `capacity`로 초기화합니다. NTP 보정으로 시계가 뒤로 갈 때 음수 경과 시간이 들어가는 것을 막습니다.

### 2.2 GCRA Lua

```lua
-- KEYS[1] : GCRA 키 (예: {rl:user:42}:gcra)
-- ARGV[1] : emission  방출 간격 T (마이크로초, 예: 600000)
-- ARGV[2] : tau       버스트 허용 폭 (마이크로초, 예: 99 * 600000)
-- ARGV[3] : cost      이 요청의 비용
-- return   : { allowed, remaining, retry_after_ms, window_ms }

local emission = tonumber(ARGV[1])
local tau      = tonumber(ARGV[2])
local cost     = tonumber(ARGV[3])

local t   = redis.call('TIME')
local now = tonumber(t[1]) * 1000000 + tonumber(t[2])

local tat = tonumber(redis.call('GET', KEYS[1]))
if tat == nil or tat < now then
  tat = now                    -- 처음이거나, 유휴로 창이 완전히 비었다
end

local allow_at = tat - tau

if now < allow_at then
  -- 거절. 언제 다시 오면 되는지가 그대로 나온다.
  return { 0, 0, math.ceil((allow_at - now) / 1000), 0 }
end

local new_tat = tat + emission * cost
local ttl_ms  = math.ceil((new_tat - now) / 1000) + math.ceil(tau / 1000) + 1000
redis.call('SET', KEYS[1], string.format('%.0f', new_tat), 'PX', ttl_ms)

-- 지금 남은 한도: allow_at 이 now 를 지나간 만큼 T 간격으로 더 통과한다
local next_allow = new_tat - tau
local remaining  = math.floor((now - next_allow) / emission) + 1
local window_ms  = math.ceil((next_allow + remaining * emission - now) / 1000)

return { 1, remaining, 0, window_ms }
```

`remaining`은 "지금 즉시 통과시킬 수 있는 나머지 건수"입니다. `window_ms`는 "그 건수를 다 쓰고 나면 다음 한 건이 열리는 시각"이라, 응답 헤더의 유효 창(`w`)으로 그대로 쓸 수 있습니다.

명령은 `GET`과 `SET` 두 번뿐입니다. Sliding Window Log가 요청마다 `ZADD`+`ZREMRANGEBYSCORE`+`ZCARD` 세 번에 멤버까지 쌓는 것과 비교하면, GCRA는 키 하나에 숫자 하나입니다. 초당 수만 건이 지나가는 엣지에서 이 차이가 큽니다.

```mermaid
flowchart LR
  A["요청 도착"] --> B["tat = max(tat, now)"]
  B --> C["allow_at = tat - tau"]
  C --> D{"now >= allow_at ?"}
  D -->|"예 · 통과"| E["tat = tat + T × cost"]
  E --> F["remaining = 남은 즉시 통과 가능 건수"]
  D -->|"아니오 · 거절"| G["retry_after = allow_at - now"]
  F --> H["429 + Retry-After + RateLimit 헤더"]
  G --> H
```

### 2.3 EVALSHA와 NOSCRIPT

스크립트를 매 요청마다 통째로 보내면 본문이 트래픽을 잡아먹습니다. `SCRIPT LOAD`로 올리고 `EVALSHA`로 해시만 보냅니다. Redis가 재시작하거나 `SCRIPT FLUSH`가 나면 해시가 사라지고 `NOSCRIPT` 오류가 납니다. 이때 `SCRIPT LOAD` 후 한 번 재시도하는 처리가 필요합니다. Spring Data Redis의 `DefaultRedisScript`는 이 재시도를 기본으로 해 줍니다(`EVALSHA` → `NOSCRIPT` → `EVAL` 대체). 직접 클라이언트를 쓴다면 반드시 넣으세요.

### 2.4 Redis Cluster에서

- 스크립트가 여러 키를 만지면 **모든 키가 같은 슬롯**에 있어야 합니다. `{rl:user:42}:gcra`처럼 중괄호 해시 태그를 붙이면 `rl:user:42`가 슬롯을 결정합니다. 안 붙이면 `CROSSSLOT` 오류가 납니다.
- GCRA는 키가 하나라 문제가 없지만, Sliding Window Counter는 `{rl:user:42}:cur` / `{rl:user:42}:prev`로 맞춰야 합니다.
- 스크립트 안에서 `KEYS[1]..':prev'`처럼 키를 새로 만들면 클러스터가 그 키의 슬롯을 모릅니다. 태그가 같으면 동작하지만, 가능하면 두 키를 `KEYS`로 넘기세요.
- 인기 사용자 한 명이 초당 10만 건을 보내면 그 슬롯이 뜨거워집니다. 사용자 단위 한도와 함께 전체 트래픽 상한(토큰 버킷 하나를 여러 슬롯에 나눠 두는 방식)을 두는 편이 안전합니다.

```mermaid
sequenceDiagram
  participant C as 클라이언트
  participant G as API 게이트웨이
  participant S as Lua 스크립트
  participant R as Redis

  C->>G: POST /orders (Idempotency-Key 포함)
  G->>S: EVALSHA gcra 1 key 600000 59400000 1
  Note over S: 읽기·판단·쓰기가 한 명령 안에서 끝난다
  S->>R: GET tat
  R-->>S: 1764720000000000
  S->>R: SET tat PX 61000
  S-->>G: 1, 42, 0, 600
  G-->>C: 201 Created + RateLimit api a=42 w=1 c=1
  Note over C,G: 잠시 뒤 한도 소진
  C->>G: POST /orders
  G->>S: EVALSHA gcra 1 ...
  S-->>G: 0, 0, 240, 0
  G-->>C: 429 + Retry-After 1 + RateLimit api a=0 w=1
```

## 3. 한도를 넘겼다는 사실을 어떻게 알려 줄 것인가

429를 주는 것만으로는 부족합니다. 클라이언트는 **언제 다시 와야 하는지**, **얼마나 남았는지**, **다음에도 같은 한도인지**를 알아야 스스로 속도를 줄입니다. 이걸 헤더마다 제각각 정의하면 SDK를 만들 수 없습니다. 그래서 IETF HTTPAPI 워킹그룹이 `RateLimit` 헤더 초안을 만들고 있습니다.

현재 판은 **`draft-ietf-httpapi-ratelimit-headers-12`, 2026-11-20 발행**입니다. 세 개의 응답 헤더 필드를 정의합니다.

### 3.1 RateLimit-Policy — 서버가 정한 정책

```http
RateLimit-Policy: burst;q=100;w=60,"daily";q=1000;w=86400
```

- `q` — 할당량(필수). 단위는 기본이 요청 수입니다.
- `qu` — 할당량 단위. `requests`(기본), `content-bytes`, `concurrent-requests` 중 하나입니다. 동시성 제한은 `qu="concurrent-requests"`로 표현합니다.
- `w` — 창 길이(초). 정수 초만 됩니다. 아초 단위는 지원하지 않습니다.
- `pk` — 파티션 키(바이트 시퀀스). 어떤 단위로 나눠 세는지입니다.
- 정책 식별자는 토큰이나 문자열이고, 대소문자를 구분하지 않습니다. `daily`, `DAILY`, `"daily"`는 같은 정책입니다.

### 3.2 RateLimit — 지금 이 요청 시점의 상태

```http
RateLimit: default;a=50;w=30
```

- `a` — **available**, 남은 할당량(필수). 초안 11/12에서 기존 `r`(remaining)이 `a`로 바뀌었습니다.
- `w` — **effective window**, 그 남은 양을 "이 초 안에서는 넘지 않는다"고 말할 수 있는 시간. 기존 `t`(reset)가 `w`로 바뀌었습니다.
- `pk` — 이 요청이 속한 파티션 키.
- `c` — **cost**, 이 요청이 실제로 쓴 비용. `c`가 있으면 클라이언트는 연속 응답의 `a` 차이를 계산하지 않고도 몇 건 더 보낼 수 있는지 알 수 있습니다. 동시 요청이 많을 때 이 차이는 믿을 수 없습니다.

`w`가 절대 시각이 아니라 **상대 초**인 것은 의도입니다. 절대 시각은 클라이언트와 서버의 시계 동기화를 전제하는데, 그게 깨지는 경우가 흔합니다. 그리고 절대 시각으로 주면 모두가 그 시각에 정확히 몰려옵니다(thundering herd). 상대 초는 그 둘을 모두 피합니다.

두 필드 모두 **trailer 섹션에 넣으면 안 됩니다**(MUST NOT). 수신 측은 trailer로 온 값을 무시해야 합니다(MUST). 서버는 보통 응답 헤더를 만드는 시점에 이미 한도 판단을 마쳤고, trailer는 중간 프록시가 버리기 쉽습니다.

### 3.3 RateLimit-Partition — 이 -12판에서 새로 들어온 필드

```http
RateLimit-Partition: "api";user_id;method
```

어떤 축으로 쿼터를 나누는지 이름으로 알려 줍니다. `user_id`, `client_id`, `method`가 초기 등록된 차원입니다. 이 필드가 있으면 범용 HTTP 클라이언트도 API 문서 없이 "다음 요청이 어느 파티션에 떨어지는지" 계산해 미리 속도를 조절할 수 있습니다. `method=GET`처럼 값을 고정하면 그 정책이 GET에만 적용된다는 뜻입니다.

서버는 `RateLimit`의 `pk`에 실제 파티션 키를 바이트 시퀀스로 넣어 줍니다. 예를 들어 `user_id=alice`, `method=GET`이면 차원을 사전순으로 정렬해 `GET` + `0x1F` + `alice`를 이어 붙이고, 이를 Structured Fields 바이트 시퀀스로 인코딩합니다.

```http
RateLimit: "api";a=99;w=60;pk=:R0VUH2FsaWNl:
```

### 3.4 429 응답과 Problem Details

```http
HTTP/1.1 429 Too Many Requests
Content-Type: application/problem+json
Cache-Control: no-store
Retry-After: 1
RateLimit-Policy: "api";q=100;w=60
RateLimit: "api";a=0;w=1;c=1

{
  "type": "https://iana.org/assignments/http-problem-types#quota-exceeded",
  "title": "Too Many Requests",
  "status": 429,
  "violated-policies": ["api"]
}
```

- `Retry-After`는 초(`1`) 또는 HTTP-date 둘 다 됩니다. 초 단위가 시계 오차에 안전합니다.
- 응답에 `RateLimit`과 `Retry-After`가 같이 있으면 **`Retry-After`가 우선**입니다. 초안이 그렇게 정합니다. 우리 서버는 GCRA의 `retry_after`를 그대로 `Retry-After`에 넣습니다.
- `429`에는 `Cache-Control: no-store`를 붙이세요. 캐시된 429가 다른 사용자에게 돌아가면 억울한 차단이 됩니다. 초안도 캐시에서 온 응답의 `RateLimit` 헤더는 무시하라고 합니다(값이 이미 낡았으므로).
- `violated-policies`는 RFC 9457 Problem Details의 확장 멤버로, 어떤 정책이 걸렸는지 알려 줍니다. 다중 창 정책(`burst`와 `daily`)을 쓰면 어느 쪽에 걸렸는지가 중요합니다.

### 3.5 서버 쪽 구현 — Spring Boot 필터

GCRA 스크립트를 감싸는 필터입니다. 정책은 경로별로 정하고, Redis가 죽었을 때의 행동은 정책마다 다르게 둡니다(4장).

```java
@Component
@RequiredArgsConstructor
public class RateLimitFilter extends OncePerRequestFilter {

    private final StringRedisTemplate redis;
    private final RateLimitProperties props;
    private final LocalBucket local;          // Redis 장애 시 인메모리 fallback

    private final DefaultRedisScript<List> gcra =
            DefaultRedisScript.of(new ClassPathResource("ratelimit/gcra.lua"), List.class);

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res,
                                    FilterChain chain) throws ServletException, IOException {

        RateLimitProperties.Policy p = props.policyFor(req);
        String partition = p.partitionKey(req);            // "u:42", "ip:1.2.3.4"
        Decision d = check(partition, p, p.cost(req));

        res.setHeader("RateLimit-Policy", p.policyHeader());        // "api";q=100;w=60
        res.setHeader("RateLimit", p.limitHeader(d, p.cost(req)));  // "api";a=42;w=1;c=1

        if (!d.allowed()) {
            res.setStatus(429);
            res.setHeader("Retry-After", Long.toString(d.retryAfterSeconds()));
            res.setHeader("Cache-Control", "no-store");
            res.setContentType("application/problem+json");
            res.getWriter().write("""
                {"type":"https://iana.org/assignments/http-problem-types#quota-exceeded",
                 "title":"Too Many Requests","status":429,
                 "violated-policies":["%s"]}
                """.formatted(p.name()));
            return;
        }
        chain.doFilter(req, res);
    }

    private Decision check(String partition, RateLimitProperties.Policy p, int cost) {
        String key = "{rl:" + partition + "}:" + p.name();   // 해시 태그로 같은 슬롯
        try {
            List<?> out = redis.execute(gcra, List.of(key),
                    String.valueOf(p.emissionMicros()),
                    String.valueOf(p.tauMicros()),
                    String.valueOf(cost));
            return Decision.of((Long) out.get(0), (Long) out.get(1),
                    (Long) out.get(2), (Long) out.get(3));
        } catch (RedisSystemException | QueryTimeoutException e) {
            return p.failClosed() ? Decision.closed() : local.tryAcquire(partition, p, cost);
        }
    }
}
```

정책 하나는 이렇게 표현됩니다. `q=100, w=60, burst=100`이면 `T=600000µs`, `tau=59400000µs`입니다.

```java
public record Policy(String name, long q, long w, long burst) {
    long emissionMicros() { return w * 1_000_000 / q; }
    long tauMicros()      { return (burst - 1) * emissionMicros(); }
    String policyHeader() { return "\"" + name + "\";q=" + q + ";w=" + w; }
    String limitHeader(Decision d, int cost) {
        String w2 = d.allowed()
                ? Long.toString(Math.max(1, d.windowMs() / 1000))
                : Long.toString(Math.max(1, d.retryAfterMs() / 1000));
        return "\"" + name + "\";a=" + d.remaining() + ";w=" + w2 + ";c=" + cost;
    }
}
```

`w`를 GCRA의 `window_ms`로 채우는 것은 우연이 아닙니다. "남은 `a`건을 지금 다 쓸 수 있고, 그다음 한 건은 `w`초 뒤"라는 정의와 정확히 맞습니다. 초안이 말하는 "그 시간 안에는 `a`를 넘지 않는다"와 같은 뜻입니다.

### 3.6 클라이언트 쪽 — Full Jitter

```java
HttpResponse<String> callWithRetry(HttpRequest request, HttpClient client) throws Exception {
    for (int attempt = 0; attempt <= 5; attempt++) {
        HttpResponse<String> res = client.send(request, HttpResponse.BodyHandlers.ofString());

        boolean retryable = res.statusCode() == 429 || res.statusCode() == 503;
        if (!retryable) return res;
        if (attempt == 5) throw new RetryExhausted(res);

        long waitMs = retryAfter(res).orElseGet(() -> {
            long cap = Math.min(20_000, 200L << attempt);          // 200ms → 20s
            return ThreadLocalRandom.current().nextLong(cap + 1);   // full jitter
        });
        Thread.sleep(waitMs);
    }
    throw new IllegalStateException();
}
```

- **지수 백오프만 쓰면 안 됩니다.** 모두 같은 간격으로 기다렸다가 같은 순간에 다시 몰립니다. `full jitter`(`random(0, cap)`)는 대기 시간을 흩어 버립니다. 고정된 간격이 필요하면 `decorrelated jitter`도 좋습니다.
- **`Retry-After`가 있으면 그 값을 우선**합니다. 서버가 "1초 뒤"라고 했으면 1.4초쯤 기다리는 게 안전합니다. 서버 시계와의 오차를 고려해 약간의 여유를 두세요.
- **재시도는 멱등해야 합니다.** 429를 받고 재시도하는 요청은 "한 번도 처리되지 않았다"는 보장이 없습니다. 게이트웨이가 한도를 넘긴 요청은 보통 처리 전에 막지만, 응답이 유실된 경우까지 생각하면 `Idempotency-Key`가 필요합니다. 앞선 글 [API 멱등성 키 실무 설계](/posts/idempotency-key-design/)에서 다룬 그대로, 같은 키로 재시도하면 서버가 첫 응답을 돌려줍니다. 두 설계는 같이 써야 완성됩니다.
- **`a`가 0이어도 요청이 실패한다는 보장은 없습니다.** 초안이 명시합니다. `a`는 힌트이고 SLA가 아닙니다. 반대로 `a`가 양수여도 다음 요청이 성공한다는 보장도 없습니다.

## 4. 운영 — 무엇을 우선할 것인가

### 4.1 Redis가 죽었을 때

한도 판단이 Redis에 의존하면 Redis 장애가 곧 API 장애가 됩니다. 선택지는 둘뿐입니다.

- **Fail-open** — 한도를 못 세면 통과시킵니다. 가용성은 지키고 한도는 포기합니다. 대신 프로세스 로컬 버킷(예: Caffeine에 사용자별 Token Bucket)으로 임시로 버팁니다. 인스턴스 수만큼 한도가 늘지만, 아무것도 안 세는 것보다는 낫습니다.
- **Fail-closed** — 못 세면 막습니다. `503`과 `Retry-After`를 줍니다. 보안이 걸린 경로는 이쪽이어야 합니다.

정답은 경로마다 다릅니다. **결제·OTP·로그인·비밀번호 재설정은 Fail-closed**, 일반 조회·검색·피드는 Fail-open이 실무 기준입니다. 인증 실패 엔드포인트를 Fail-open으로 두면 Redis가 죽는 순간 무제한 대입 공격이 가능해집니다.

### 4.2 키 계층

한도는 하나가 아닙니다. 같은 요청이 여러 정책을 동시에 통과해야 합니다.

| 계층 | 키 | 목적 | 예시 |
|---|---|---|---|
| 엣지 | IP, IP/24, IPv6 /64 | 익명 폭주·스캔 차단 | 300/분 |
| 인증 | API 키, OAuth client | 파트너 쿼터 | 1,000/분 |
| 사용자 | user id | 공정 분배 | 100/분 |
| 엔드포인트 | user id + path | 비용 반영 | 리포트 10/분 |
| 테넌트 | tenant id | 전체 상한 | 50,000/분 |

- **IP는 사람이 아닙니다.** 회사 NAT 하나에 수백 명이 있을 수 있고, IPv6는 /64 단위로 할당됩니다. IP 한도는 "익명 트래픽 보호"용으로만 쓰고, 인증된 사용자는 사용자 ID로 세세요. `X-Forwarded-For`는 마지막 홉 값을 쓰거나 신뢰 프록시 목록을 고정해야 합니다. 첫 번째 값을 그대로 믿으면 헤더 한 줄로 우회됩니다.
- **비용을 다르게 매기세요.** `c` 파라미터를 쓰면 같은 엔드포인트도 요청마다 비용을 다르게 줄 수 있습니다. 목록 조회 `c=1`, 대량 export `c=50`. 이게 없으면 무거운 요청 하나가 가벼운 요청 100건과 같은 대우를 받습니다.
- **여러 창을 겹치세요.** `burst;q=20;w=1`과 `daily;q=10000;w=86400`을 함께. 짧은 창만 있으면 하루 종일 조금씩 보내는 스크래퍼를 못 막고, 긴 창만 있으면 순간 폭주에 서버가 죽습니다.

```mermaid
flowchart TB
  R["요청"] --> E["엣지 · IP 기준 300/분"]
  E -->|"통과"| A["인증 · API 키 기준 1,000/분"]
  E -->|"초과"| X1["429 + Retry-After"]
  A -->|"통과"| U["사용자 · 엔드포인트 비용 c"]
  A -->|"초과"| X2["429 + Retry-After"]
  U -->|"통과"| P["업무 로직"]
  U -. "Redis 오류" .-> Q{"정책 종류"}
  Q -->|"조회·검색·피드"| O["fail-open<br/>로컬 인메모리 버킷"]
  Q -->|"결제·OTP·로그인"| C["fail-closed<br/>503 + Retry-After"]
```

### 4.3 지켜야 할 지표

한도는 조용히 틀리기 쉽습니다. 아래 네 개는 대시보드에 있어야 합니다.

- **정책별 429 비율** — 특정 정책만 429가 튀면 한도가 타이트하거나 버그입니다.
- **Redis 명령 지연 p99** — 한도 판단이 요청 경로에 있으므로 이 지연이 그대로 사용자 지연이 됩니다.
- **fallback 발동 횟수** — Fail-open으로 넘어간 시간. 이게 올라가면 그동안 한도가 없다는 뜻입니다.
- **거절된 요청의 사용자 분포** — 한 명이 429의 90%를 받고 있으면 한도가 아니라 그 클라이언트의 버그입니다.

## 5. 자주 밟는 함정

- **`INCR`과 `EXPIRE`를 따로** — 그 사이에 프로세스가 죽으면 TTL 없는 키가 영원히 남습니다. Lua로 묶거나 `SET NX EX` + `INCR` 패턴을 쓰세요.
- **성공 응답만 세기** — 401·400을 세지 않으면 인증 대입 공격이 한도를 통과합니다. 반대로 에러를 세면 클라이언트가 401을 받고 재시도할 때마다 한도가 줄어듭니다. 초안도 이 부분은 구현 재량으로 둡니다. 보안 경로는 실패도 세세요.
- **TTL 없는 카운터** — 사용자별 키가 무한히 늘어납니다. `maxmemory`에 걸려 rate limit 키가 축출되면 한도가 리셋됩니다. rate limit용 Redis는 캐시와 분리하거나 `volatile-*` 정책을 쓰세요.
- **`Retry-After` 없이 429** — 클라이언트는 즉시 재시도합니다. 최소한 1초, GCRA의 `retry_after`가 있으면 그 값을 주세요.
- **재시도 폭풍** — 백오프에 jitter가 없으면 429가 429를 부릅니다.
- **동시성 제한을 요청 수로 대신하기** — 3초짜리 요청 100건은 1ms짜리 요청 100건과 다릅니다. 동시 실행 수를 제한하려면 `qu="concurrent-requests"`나 세마포어를 따로 두세요.
- **클러스터 해시 태그 누락** — `CROSSSLOT` 오류. 슬라이딩 윈도우·다중 창 정책에서 자주 납니다.
- **한도 변경을 배포로만** — 장애 중에 한도를 낮추려면 재배포가 필요합니다. 정책을 설정 저장소나 Redis 해시에 두고 핫 리로드하세요. 다만 `RateLimit-Policy` 값은 응답마다 안정적이어야 하므로(초안의 SHOULD), 급격히 바뀌는 값은 `RateLimit` 쪽으로 내보내세요.

## 정리

- 한도는 **공유 저장소에서**, **경계 버스트 없이**, **원자적으로** 세야 합니다. 이 세 가지를 만족하는 가장 가벼운 조합이 Redis + Lua + GCRA입니다.
- GCRA는 상태가 `TAT` 하나이고, 명령이 `GET`/`SET` 두 번이며, 거절 시 `retry_after`가 바로 나옵니다. 버스트 제어가 필요하면 Token Bucket이 계산은 더 직관적이지만 상태가 두 개입니다.
- 응답에는 `RateLimit-Policy`와 `RateLimit`을 넣고, `w`는 절대 시각이 아니라 상대 초로 주세요. `Retry-After`가 있으면 그것이 우선입니다.
- 클라이언트는 `Retry-After`를 따르고, 없으면 **Full Jitter**로 물러나고, 재시도는 **멱등성 키**로 안전하게 만드세요. 둘은 한 쌍입니다.
- Redis가 죽었을 때 무엇을 우선할지는 경로마다 정해 두세요. 결제·인증은 닫고, 조회는 열되 로컬 버킷으로 버팁니다.

한도는 "막는 기능"이 아니라 **서비스가 무너지지 않게 속도를 맞추는 장치**입니다. 429를 받은 클라이언트가 언제 다시 오면 되는지 알고, 다시 왔을 때 중복 처리되지 않는다면, 그 한도는 제 역할을 하고 있는 것입니다.
