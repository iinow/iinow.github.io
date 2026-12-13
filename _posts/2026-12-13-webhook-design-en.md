---
layout: post
title: "Webhook Design in Practice: HMAC Signatures, Raw Body Pitfalls, Retries, and SSRF Defense"
summary: "Webhooks need design on both ends: HMAC verification, the whsec trap, raw body handling, replay and duplicate defense, retries with jitter, and SSRF blocking."
image: /img/og/webhook-design-en.png
image_alt: "Webhook Design in Practice: HMAC Signatures, Raw Body Pitfalls, Retries, and SSRF Defense"
category: Dev
lang: en
ref: webhook-design
permalink: /en/posts/webhook-design/
---

<dl class="facts">
  <div><dt>Signature</dt><dd>HMAC-SHA256</dd></div>
  <div><dt>Signed content</dt><dd>id.timestamp.body</dd></div>
  <div><dt>Tolerance</dt><dd>5<small>min</small></dd></div>
  <div><dt>Retries</dt><dd>3<small>days (Stripe)</small></dd></div>
  <div><dt>Body cap</dt><dd>1<small>MB</small></dd></div>
</dl>

## "The payment went through, and the order was created three times"

Once webhooks are live, production usually breaks in one of four ways.

1. **Signature verification passes locally and fails 100% of the time in production.** Same code, same secret.
2. **The same event is processed two or three times.** Points credited three times, three emails sent.
3. **Your endpoint took three seconds once, so the provider keeps retrying.** The retries overlap and the duplicates multiply.
4. **Your worker sent a request to a callback URL a customer registered.** That URL pointed at `169.254.169.254`.

All four come from treating a webhook as "just an HTTP request". A webhook is unauthenticated input from outside, it will arrive more than once, and it is often the one path where your server makes outbound requests to someone else's server. This post splits the problem into the receiving side (consumer) and the sending side (producer) and walks through what actually breaks.

## 1. A webhook is two contracts

| | Consumer | Producer |
|---|---|---|
| What you owe | Prove the provider really sent it; never process it twice | Deliver it; only send it somewhere safe |
| Main tools | HMAC verification, timestamp tolerance, idempotency | Outbox, exponential backoff, SSRF blocking |
| Typical incident | Forged event moves a balance; duplicate credit | Lost events; internal network access (SSRF) |
| Meaning of the response | `2xx` = accepted, anything else = retry | Only `2xx` is success; `3xx` counts as failure |

```mermaid
flowchart TB
  A["Domain event happens"] --> B["Outbox row in the same transaction"]
  B --> C["Worker signs and POSTs"]
  C --> D["Customer endpoint"]
  D --> E["Verify signature and timestamp"]
  E --> F["Check idempotency, return 2xx"]
  F --> G["Process asynchronously from a queue"]
  C -->|"failure"| H["Exponential backoff + jitter"]
  H --> C
```

Two decisions shape everything below: **separate the transaction that creates the event from the delivery**, and **define the moment the receiver returns `2xx` as "received", not "done"**.

## 2. Receiving ①: signature verification

### 2.1 There is a standard now — Standard Webhooks

Webhook signatures used to look different at every provider. Today the **Standard Webhooks** spec is the de facto standard, used by OpenAI, Anthropic, xAI, Google and others, and by tooling like Svix.

```text
webhook-id: msg_2KWPBgLlAfxdpx2AI54pPJ85f4W
webhook-timestamp: 1674087231
webhook-signature: v1,K5oZfzN95Z9UVu1EsfQmfVNQhnkZ2pj9o9NDN/H/pI4= v2a,kG9XaxZj...
```

- `webhook-id` — a unique ID per event. **It does not change when the event is retried.**
- `webhook-timestamp` — Unix seconds of this **attempt**. **It is regenerated on every retry.**
- `webhook-signature` — a space-delimited list of signatures, so a provider can send signatures from both the old and the new secret during rotation. Each entry is a prefix like `v1,` plus a value.

The signed content is the metadata and body joined together.

```text
Signed content (symmetric): msg_id.timestamp.payload
Signed content (asymmetric): endpoint_id.msg_id.timestamp.payload
Signature: base64(HMAC-SHA256(key, signed content))
```

Stripe is different. The header is `Stripe-Signature`, `t=` and `v1=` are comma-separated, the signed content is `t.payload`, and the value is **hex**.

```text
Stripe-Signature: t=1674087231,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd
Signed content: 1674087231.{"id":"evt_...","type":"payment_intent.succeeded",...}
```

| | Standard Webhooks / Svix | Stripe |
|---|---|---|
| ID header | `webhook-id` (or `svix-id`) | `event.id` in the body |
| Timestamp | `webhook-timestamp` (seconds) | `t=` inside `Stripe-Signature` |
| Signature | `webhook-signature: v1,<base64>` | `Stripe-Signature: t=...,v1=<hex>` |
| Signed content | `id.timestamp.body` | `t.body` |
| Key | bytes from base64-decoding after `whsec_` | the `whsec_...` string as-is |

### 2.2 Pitfall: `whsec_` means different things in different ecosystems

This is where people lose an afternoon. Both ecosystems hand you a secret starting with `whsec_`, but **the key bytes are derived differently.**

- **Standard Webhooks / Svix** — the spec says to use the base64-decoded part after `whsec_` as the key. Svix's Node.js example is `Buffer.from(secret.split('_')[1], "base64")`. Strip the prefix, decode, use those **bytes**.
- **Stripe** — use the secret string as-is, prefix included, with no decoding.

Same prefix, so copying one implementation into the other yields a signature that never matches, and the only error you get is "signature mismatch". When you add a provider, check **how the key is interpreted** before writing code.

### 2.3 Order of checks, and constant-time comparison

Verify in this order. Changing the order changes the meaning.

1. All required headers present (`400`/`401` if not)
2. Timestamp within tolerance (blocks replay)
3. Compute HMAC over the raw body bytes
4. Compare with a **constant-time** function
5. Only then parse JSON

```java
private static final long TOLERANCE_SECONDS = 300;

boolean verify(String id, String timestamp, String signatureHeader,
               byte[] body, byte[] keyBytes) throws GeneralSecurityException {
    long ts = Long.parseLong(timestamp);
    long now = Instant.now().getEpochSecond();
    if (Math.abs(now - ts) > TOLERANCE_SECONDS) {
        return false;                       // too old or in the future → suspect replay
    }

    Mac mac = Mac.getInstance("HmacSHA256");
    mac.init(new SecretKeySpec(keyBytes, "HmacSHA256"));
    mac.update(id.getBytes(StandardCharsets.UTF_8));
    mac.update((byte) '.');
    mac.update(timestamp.getBytes(StandardCharsets.UTF_8));
    mac.update((byte) '.');
    byte[] expected = mac.doFinal(body);

    for (String part : signatureHeader.split(" ")) {
        if (!part.startsWith("v1,")) continue;          // skip unknown versions
        byte[] given = Base64.getDecoder().decode(part.substring(3));
        if (given.length == expected.length && MessageDigest.isEqual(expected, given)) {
            return true;
        }
    }
    return false;
}
```

Three things matter.

- **Compare with `MessageDigest.isEqual`.** The JDK implementation compares length and every byte to the end (the source carries a `time-constant comparison` comment). `Arrays.equals` and `String.equals` return at the first mismatch, which turns response time into a byte-by-byte oracle for the signature. Node.js has `crypto.timingSafeEqual` (it throws when lengths differ, so compare lengths first); Python has `hmac.compare_digest`.
- **Skip signature entries you do not know.** A `v2a` entry may be present, or there may be two entries during rotation. Passing if any one matches is correct.
- **The timestamp is the attempt time.** It changes on every retry, so never compare it to a timestamp stored with the event.

### 2.4 Pitfall: a tolerance of `0` means "off", not "strict"

Stripe documents this as a common mistake. Passing `0` as the tolerance **disables the timestamp check entirely.** stripe-node's check is `tolerance > 0 && timestampAge > tolerance`, so `0` skips it. "I set 0 to be strict" produces exactly the opposite result.

One more: Stripe's libraries check **one direction** only. They reject when `now - t > tolerance`, so a server clock that runs fast (timestamp in the future) passes. Keep the clock on NTP, and if you implement it yourself, compare with `Math.abs` in both directions.

**Five minutes (300 seconds)** is the default. Shorter shrinks the replay window but drops legitimate events when retries bunch up or clocks drift. Five minutes is the compromise; go lower only after you trust your clock sync.

## 3. Receiving ②: raw body — the one-shot stream

### 3.1 Why it only fails in production

Signatures must be computed over **the bytes that came off the wire**. Frameworks change those bytes without asking.

- A gateway or proxy re-serializes the body or strips whitespace.
- The framework decompresses `Content-Encoding: gzip` before handing it over.
- Your controller parses into a DTO and re-serializes with `objectMapper.writeValueAsString()` to verify. A different key order, a space, `1.0` versus `1`, a unicode escape — any of them changes the HMAC completely.

The Standard Webhooks spec calls this out as a very common failure: parsing the body as JSON and serializing it again. Locally the same process produced and parsed the bytes, so it happens to match. In production there is a gateway in between, and it does not.

### 3.2 On the servlet stack, `getInputStream()` reads once

`HttpServletRequest.getInputStream()` is a consumable stream. Read it to the end and it is gone. But verification has to happen **before** parsing, and parsing is what Spring's `@RequestBody` does. The order conflicts.

The usual workaround people reach for is `ContentCachingRequestWrapper`, but that class has a different job. Spring's own documentation says:

> This class acts as an interceptor that only caches content **as it is being read** but otherwise does not cause content to be read. That means if the request content is not consumed, then the content is not cached, and cannot be retrieved via `getContentAsByteArray()`.

So calling `getContentAsByteArray()` in a filter gives you an **empty array**, because nothing has read the body yet. It is built for logging filters, which run after the controller has read. To verify first in a filter you need a wrapper that buffers the raw bytes itself and exposes a stream that can be read again.

```java
public class CachedBodyRequestWrapper extends HttpServletRequestWrapper {
    private final byte[] body;

    public CachedBodyRequestWrapper(HttpServletRequest request, int maxBytes) throws IOException {
        super(request);
        byte[] raw = request.getInputStream().readNBytes(maxBytes + 1);
        if (raw.length > maxBytes) {
            throw new PayloadTooLargeException();     // over the cap → 413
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

The filter then looks like this. Use `OncePerRequestFilter` and scope it to webhook paths only.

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
            return;                        // do not even parse the body
        }
        chain.doFilter(cached, response);  // @RequestBody reads from the wrapper
    }
}
```

### 3.3 The simpler route: take `byte[]` in the controller

You do not need a filter. Declare the argument as `byte[]` and Spring hands you the **exact bytes** through `ByteArrayHttpMessageConverter`. Verify there, then deserialize yourself.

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
    inbox.saveAndAck(id, event);          // accept now, process later
    return ResponseEntity.ok().build();
}
```

Start here. Reach for the wrapper and filter when you need verification **enforced** across every webhook path. A wrapper keeps another copy of the body in the heap and costs a byte array copy per request.

### 3.4 There is no body size limit on the servlet stack by default

The servlet stack has **no default JSON body limit.** Tomcat's `maxPostSize` (2 MiB by default) applies only to `application/x-www-form-urlencoded` and `multipart/form-data` parameters; a JSON body ignores it. Left alone, a multi-gigabyte body walks into your heap.

- Read at most `maxBytes + 1` in the wrapper and return `413` when it is exceeded (code above).
- Check `Content-Length` first and reject without reading.
- If you cut the response off early, Tomcat swallows the body up to `maxSwallowSize` (2 MiB by default) and closes the connection. Anything larger sees a dropped connection, which clients read as a timeout.

On WebFlux, `spring.codec.max-in-memory-size` (256KB by default) hits first. Leave it at the default and a 300KB webhook fails with `DataBufferLimitException`. Raise it for the webhook route only, and keep the default everywhere else.

## 4. Receiving ③: replay, duplicates, and ordering

### 4.1 One timestamp blocks replay

A valid signature says nothing about **when** the request was sent. An attacker who captures one legitimate request can resend it hours later and the signature still verifies. That is why the timestamp is inside the signed content and compared at receive time.

```mermaid
flowchart TB
  R["POST /webhooks/billing"] --> L{"Content-Length under cap?"}
  L -->|"no"| E1["413, stop"]
  L -->|"yes"| B["Buffer raw bytes"]
  B --> S{"All three signature headers?"}
  S -->|"no"| E2["400, stop"]
  S -->|"yes"| T{"abs(now - timestamp) ≤ 300s?"}
  T -->|"no"| E3["401, stop (suspect replay)"]
  T -->|"yes"| H{"HMAC matches? (constant time)"}
  H -->|"no"| E4["401, stop"]
  H -->|"yes"| D{"webhook-id seen before?"}
  D -->|"yes"| OK1["200, ignore duplicate"]
  D -->|"no"| P["Save to inbox"]
  P --> OK2["Return 200"]
  OK2 --> Q["Process asynchronously"]
```

Widening the tolerance opens the replay window by the same amount. A one-day tolerance permits a replay attack with a one-day shelf life.

### 4.2 `webhook-id` stops duplicates

At-least-once delivery means the same event arrives more than once: provider retries, your own timeouts, load balancer retries. Processing must be **idempotent per event ID**.

- **Short window** — `SET webhook:<id> 1 NX EX 600` in Redis, 5 to 10 minutes. The spec itself suggests keeping IDs in Redis for 5 minutes. This stops duplicates from a burst of immediate retries.
- **Long window** — Stripe retries failed events with exponential backoff for **three days**. A 5-minute cache does not stop a retry three days later. The durable defense is a **unique constraint on the event ID** in the table where you record processed events. This is the same shape as [API idempotency keys](/en/posts/idempotency-key-design/).

```sql
CREATE TABLE webhook_inbox (
    event_id     text        PRIMARY KEY,      -- raw webhook-id
    received_at  timestamptz NOT NULL DEFAULT now(),
    payload      jsonb       NOT NULL,
    processed_at timestamptz
);
-- INSERT ... ON CONFLICT (event_id) DO NOTHING → zero rows means it was already received
```

### 4.3 `2xx` means "received"; processing comes after

A `2xx` stops the retries. Do the heavy work before responding and the response gets slower, which causes more retries. The canonical order is **verify → persist → `2xx` → process asynchronously**.

One caution: once you return `2xx`, a later failure does not bring the provider back. That is why **persisting before responding** is mandatory. Enqueue without persisting, return `200`, and a crash loses the event. Persist to a database (or a durable queue) and handle processing failures with your own retries and DLQ.

### 4.4 What status codes to return

- **`5xx`** — "cannot handle it now, send it again". Right for transient failures.
- **`4xx`** — "this request must be fixed". But most providers, Stripe included, keep retrying on `4xx` too. Returning `400` hides the bug and piles up retries. Return `401` for signature failures, but alert on the rate and find the cause.
- **Duplicates** — return `200`. A `409` looks like a failure and keeps the retries coming.

### 4.5 Order is not guaranteed

Retries and parallel processing mean `payment.succeeded` can arrive before `payment.created`. Pick one of three fixes.

- Put a monotonic sequence or version on the event and **ignore lower versions**.
- Do not trust the event body; **re-fetch current state** over the API (most reliable).
- Model each transition as a conditional UPDATE so an already-applied transition updates zero rows.

## 5. Sending ①: outbox and retries

### 5.1 Do not fire HTTP from the transaction that creates the event

```java
@Transactional
public void pay(Order order) {
    orderRepository.save(order.markPaid());
    outbox.save(WebhookEvent.of("order.paid", order));   // same transaction
                                                 // no HTTP call here
}
```

Calling HTTP inside a transaction breaks two things. You notify the outside world before commit (a rollback leaves a lie behind), and external latency holds a database connection. Store to an outbox and let a separate worker deliver. Polling, `SKIP LOCKED`, and CDC options are covered in [Transactional Outbox in practice](/en/posts/transactional-outbox-pattern/).

### 5.2 Retry policy

- **Success is `2xx` only.** Treat `3xx` as failure (Stripe does). Following redirects automatically is also a shortcut around SSRF defenses.
- **Exponential backoff with jitter.** Use capped Full Jitter: `sleep = random(0, min(cap, base × 2^attempt))`. A fixed interval makes every failing endpoint retry in the same second and fall over together.
- **Pick a horizon.** Stripe retries live events for three days, and sandbox events three times over a few hours. If you are the provider, write "how many attempts over how many days" in your docs and keep it.
- **Keep timeouts short.** Something like 5s connect and 10s read, with a deadline for the whole attempt. See [Timeouts and connection pools](/en/posts/timeout-and-connection-pool-design/).
- **Isolate per endpoint.** A customer whose callback takes 30 seconds must not delay everyone else. Add a per-endpoint concurrency cap (bulkhead) and a circuit breaker ([Circuit breakers and retries](/en/posts/circuit-breaker-and-retry-design/)).
- **After you give up.** Keep exhausted events in a DLQ, disable the endpoint, and tell the customer. Dropping them silently means the customer never learns the events stopped.

### 5.3 Sign at send time

```java
byte[] payload = objectMapper.writeValueAsBytes(event);   // send exactly these bytes
String id = event.webhookId();                            // fixed per event
String ts = String.valueOf(Instant.now().getEpochSecond()); // new per attempt
String msg = id + "." + ts + ".";
byte[] sig = hmacSha256(keyBytes, concat(msg.getBytes(UTF_8), payload));
```

- **The bytes you serialize must be the bytes you send.** Serialize once, right before sending, and reuse that array.
- **`id` stays fixed across retries, `ts` is new for each attempt.** That combination lets the receiver reject a stale replay while accepting a legitimate retry.
- **One secret per endpoint.** A shared secret means one compromised customer can forge events for all of them.
- **Send two signatures during rotation.** That is why the header is a space-delimited list.

## 6. Sending ②: SSRF, the most dangerous hole

The moment a customer enters a callback URL and your worker calls it, your server becomes **a proxy that connects wherever an attacker points it**. That is SSRF.

### 6.1 Addresses to block

| Range | Example | Why |
|---|---|---|
| Loopback | `127.0.0.1/8`, `::1` | Admin ports on the same host |
| Private | `10/8`, `172.16/12`, `192.168/16`, `fc00::/7` | Internal services |
| Link-local | `169.254.0.0/16`, `fe80::/10` | Cloud metadata (`169.254.169.254`) |
| Reserved | `0.0.0.0/8`, `100.64/10`, `ff00::/8` | Meaningless targets, multicast |
| IPv4-mapped IPv6 | `::ffff:127.0.0.1` | Bypasses the list above |

`169.254.169.254` is instance metadata on AWS, GCP, and Azure. If the instance has a role attached, a request there returns temporary credentials. AWS reduced the risk with IMDSv2 token requirements, but on a server with role permissions it is still a real attack. Block hostname routes too, such as GCP's `metadata.google.internal`.

Numeric notations matter as well. `http://2130706433/` (decimal), `http://0x7f000001/` (hex), and `http://0177.0.0.1/` (octal) are interpreted as `127.0.0.1` by some parsers. Judge the **resolved IP**, not the URL text.

### 6.2 Pitfall: DNS at validation time is not DNS at connect time (rebinding)

```
1) Validate: customer.com → 203.0.113.10 (public) → pass
2) Attacker: flip the DNS answer to 10.0.0.5 with a 0–1s TTL
3) HTTP client: resolves customer.com again → connects to 10.0.0.5
```

There is a gap between validation and connection, and resolving DNS twice inside it makes validation meaningless (TOCTOU). The defense is to **pin the socket to the address you validated** so the connection never resolves again.

- **OkHttp (Java)** — implement `Dns` and return the addresses you validated. TLS verification and SNI still use the original hostname.
- **Go** — accept the address in `net.Dialer.Control` and return `syscall.EACCES` for private IPs. The address is already resolved, so there is no re-resolution window.
- **Node.js (undici)** — pass a validating `lookup` to `new Agent({ connect: { lookup } })`.
- **curl** — pin with `CURLOPT_RESOLVE` (`--resolve host:443:IP` on the CLI).

The JDK's built-in `HttpClient` has no supported hook for swapping the resolver. In Java, use a client that accepts a resolver (OkHttp, Apache HttpClient 5) or go through the egress proxy below.

### 6.3 The stronger route: an egress proxy

```mermaid
flowchart TB
  W["Delivery worker"] --> P["Egress proxy"]
  P --> V{"Destination IP is public?"}
  V -->|"no"| X["Block and log"]
  V -->|"yes"| C["Connect to public IP"]
  C --> H{"3xx response?"}
  H -->|"yes"| F["Treat as failure, no follow"]
  H -->|"no"| S{"2xx?"}
  S -->|"yes"| OK["Success"]
  S -->|"no"| R["Retry queue"]
```

[Smokescreen](https://github.com/stripe/smokescreen), open-sourced by Stripe, is this kind of proxy. The application only talks to the proxy, and the proxy checks the destination IP and refuses private ranges. One checkpoint at the network boundary does not leak when a new language or HTTP library appears, which per-client pinning code does. On Kubernetes, an outbound-only subnet plus network policy can enforce "internet only via the proxy".

### 6.4 Other rules

- **Allow `https` only, and verify certificates.** Accepting private CAs or self-signed certificates hands your payload to a man in the middle.
- **Do not follow redirects.** Allow one hop, or re-run the same IP validation on every hop.
- **Cap the response size.** Reading an endless stream stalls the worker.
- **Never return the response body to the user.** Even blind SSRF leaks port scanning and timing.
- **Validate at save time and at send time.** Validating only on save leaves you exposed after a DNS or config change.

## 7. Checklist

**Consumer**

- [ ] Signature verified over **raw bytes** (no DTO re-serialization)
- [ ] Constant-time comparison (`MessageDigest.isEqual`, `timingSafeEqual`, `compare_digest`)
- [ ] Timestamp tolerance is 300s, and not disabled with `0`
- [ ] `whsec_` key interpreted the way that ecosystem expects (base64-decoded vs as-is)
- [ ] Duplicates blocked by `webhook-id`, with a database unique constraint as the final line
- [ ] Body size capped before verification (1MB)
- [ ] Signature failure rate has a metric and an alert

**Producer**

- [ ] Events go through an outbox and a worker
- [ ] Success is `2xx` only; `3xx` is failure
- [ ] Exponential backoff with jitter, with an attempt and duration cap
- [ ] Per-endpoint concurrency limits and a circuit breaker
- [ ] Signed content is `id.timestamp.body`, `id` fixed, `ts` refreshed per attempt
- [ ] Private, loopback, and link-local IPs blocked, socket pinned to the resolved IP
- [ ] Redirects are not followed
- [ ] Exhausted events land in a DLQ and the customer is told

## Wrapping up

A webhook is not "send and receive an HTTP request". It is accepting unauthenticated input (at-least-once) and managing the one path where we make outbound requests to addresses other people choose. What actually breaks on the consumer side is rarely the signature algorithm; it is **code that re-serialized the body** and **a setting that turned the timestamp check off**. What hurts on the producer side is rarely a missing retry; it is **code that trusted the callback URL**.

Build those two boundaries first and the payments, shipping, and notification integrations you add on top behave as expected. For storing events safely, see [Transactional Outbox in practice](/en/posts/transactional-outbox-pattern/) and [API idempotency keys](/en/posts/idempotency-key-design/); for keeping retries from stampeding, see [Circuit breakers and retries](/en/posts/circuit-breaker-and-retry-design/).
