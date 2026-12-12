---
layout: post
title: "JWT Authentication and Refresh Token Rotation in Practice: Storage, Reuse Detection, Revocation, and Spring Security 7"
summary: "One XSS with a refresh token in localStorage hands over the session. __Host- cookies, RFC 9700 rotation, Redis revocation, and Spring Security 7 traps."
image: /img/og/jwt-refresh-token-design-en.png
image_alt: "JWT Authentication and Refresh Token Rotation in Practice: Storage, Reuse Detection, Revocation, and Spring Security 7"
category: Dev
lang: en
ref: jwt-refresh-token-design
permalink: /en/posts/jwt-refresh-token-design/
---

<dl class="facts">
  <div><dt>Access token</dt><dd>10<small>min</small></dd></div>
  <div><dt>Refresh token</dt><dd>14<small>days</small></dd></div>
  <div><dt>clockSkew default</dt><dd>60<small>s</small></dd></div>
  <div><dt>RFC 9700</dt><dd>Jan 2025</dd></div>
</dl>

## "We logged out, and that token stayed alive for 30 days"

A team shipped a logout button. It worked. Pressing it sent the browser straight back to the login page, and a refresh did not let anyone back in.

What the logout actually cleared was **that browser's screen and storage**. The access token already issued was still valid until its `exp`, and the refresh token still enjoyed its 30-day lifetime. If a token had leaked anywhere along the way, the logout stopped nothing.

In systems that use JWTs, incidents almost never start at signature verification. They start at three questions.

1. **Where did you put the token?** — can a single line of XSS take both the access and refresh token?
2. **Do you watch rotation and reuse?** — is a stolen refresh token being used quietly, over and over?
3. **Can you cut it off?** — at logout, password change, or a lost device, can you kill tokens that are already out there?

This post walks those three in order, then covers zero-downtime key rotation (JWKS and `kid`) and a Spring Security 7 trap where following the official example silently drops validators. For cache invalidation see [Redis cache design in practice](/en/posts/redis-cache-design/), for duplicate requests [Idempotency keys in practice](/en/posts/idempotency-key-design/), and for protecting the refresh endpoint [API rate limiting in practice](/en/posts/api-rate-limiting-design/).

## 1. Where you store the token decides the attack surface

### 1.1 localStorage is a decision to hand over the whole session

The most common implementation looks like this.

```javascript
// common, and wrong
localStorage.setItem('accessToken', accessToken);
localStorage.setItem('refreshToken', refreshToken);
```

`localStorage` and `sessionStorage` are readable by **every piece of JavaScript on the same origin**. One XSS bug anywhere and:

- The attacker reads `localStorage.getItem('refreshToken')` and holds a 14-day key.
- The access token dies in 10 minutes, but with the refresh token the attacker mints 10-minute tokens for 14 days.
- Closing the tab does not help. Restarting the browser does not help.

The usual objection is "we set a CSP". A CSP is a good defence, but it is not a substitute for choosing the right storage. **Remove the structure where one successful XSS hands over the session**, then put CSP on top.

### 1.2 Moving to a cookie creates CSRF

If you put the refresh token in a cookie, JavaScript can no longer read it. But the browser attaches cookies **automatically**, which opens CSRF: another site can make the user's browser send the request.

So moving to a cookie is a trade — "stop XSS exfiltration, start managing CSRF". You manage it with a set of attributes.

```http
Set-Cookie: __Host-rt=8f3c...; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=1209600
```

- `HttpOnly` — `document.cookie` cannot see it. This blocks exfiltration.
- `Secure` — sent over HTTPS only.
- `SameSite=Lax` — not attached to cross-site `POST`. `Lax` rather than `Strict` keeps the session when a user arrives from an external link.
- `__Host-` prefix — the browser accepts the cookie only if it has `Secure`, `Path=/`, no `Domain`, and is set over HTTPS. It is a real defence against **cookie tossing** by a subdomain.
- `Max-Age` — when the browser drops the cookie. This is separate from the refresh token's server-side expiry, so you manage both.

Two caveats. First, `__Host-` forces `Path=/`, so you cannot narrow it to `/auth/refresh`. A cookie `Path` is not a security boundary anyway — locking the cookie to the host with `__Host-` buys more than narrowing the path. Second, browsers that default to `Lax` send the cookie on a cross-site `POST` **within two minutes of when it was set** (Lax-allowing-unsafe). That leaves a CSRF window right after a refresh response, so validate `Origin` on the refresh endpoint.

```java
// Check Origin on the refresh endpoint
@Component
class RefreshOriginFilter extends OncePerRequestFilter {

    private final Set<String> allowed = Set.of("https://app.example.com");

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        if ("POST".equals(req.getMethod()) && "/auth/refresh".equals(req.getRequestURI())) {
            String origin = req.getHeader("Origin");
            if (origin != null && !allowed.contains(origin)) {
                res.sendError(HttpServletResponse.SC_FORBIDDEN);
                return;
            }
        }
        chain.doFilter(req, res);
    }
}
```

`Sec-Fetch-Site: cross-site`, which browsers add, serves the same purpose. Keep in mind that `Sec-Fetch-*` is a browser signal and absent for non-browser clients (mobile apps, service-to-service calls). **Split the browser path from the API-client path** and apply cookies plus `Origin` validation only to the browser path.

### 1.3 Three combinations

| | Access: memory<br>Refresh: `localStorage` | Access: memory<br>Refresh: `__Host-` cookie | BFF<br>(tokens stay server-side) |
|---|---|---|---|
| Refresh theft via XSS | possible | not possible (read) | not possible |
| Request forgery via XSS | possible | possible | possible |
| CSRF | none | needs `SameSite` + `Origin` | same as session cookies |
| Login survives reload | refresh call | refresh call (cookie is automatic) | session |
| Concurrent refresh across tabs | one per tab | shared cookie → races | server session |
| Mobile apps, service calls | works | unsuitable | unsuitable |
| Implementation cost | low | medium | high |

The recommendation is the second column. Keep the access token **in memory only**, and silently refresh through the cookie when the page loads. An XSS can still steal the in-memory access token, but **it expires in 10 minutes and the renewal credential is an HttpOnly cookie that JavaScript cannot copy.** Removing XSS itself is the job of CSP, output escaping, and dependency hygiene; token design is the layer that shrinks **how much damage an XSS causes and for how long**.

> `HttpOnly` blocks **reading**, not **use**. A page running XSS can still call `/auth/refresh` and get a fresh access token. To make tokens invisible to the browser entirely you need a BFF, and then CSRF defence returns to the level of session cookies.

## 2. Refresh token rotation and reuse detection

### 2.1 The baseline RFC 9700 set

[RFC 9700](https://www.rfc-editor.org/rfc/rfc9700.html) (Best Current Practice for OAuth 2.0 Security), published in January 2025, moved the baseline.

- **§2.2.2** — Refresh tokens for public clients MUST be **sender-constrained** or use **refresh token rotation**. Sender constraint means mTLS ([RFC 8705](https://www.rfc-editor.org/rfc/rfc8705.html)) or DPoP ([RFC 9449](https://www.rfc-editor.org/rfc/rfc9449.html)).
- **§4.14.2** — With rotation, issue a new refresh token on every refresh response and invalidate the previous one, but **retain the relationship**. If a stolen token is used by both attacker and legitimate client, one of them presents an invalidated token and the server learns of the breach. The server **cannot tell which party presented it**, so it revokes the active refresh token and the legitimate client has to obtain a new grant.

That sentence — "cannot tell which party" — is where the design starts. Rotation buys safety by **accepting that the legitimate user gets logged out**.

### 2.2 What to keep: the token family

What rotation needs is not "the one valid token" but the **family**. It begins at login, grows a child on every rotation, and if any revoked token shows up again the whole lineage is cut.

```sql
CREATE TABLE refresh_token (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  family_id       uuid        NOT NULL,               -- one login
  user_id         bigint      NOT NULL,
  token_hash      bytea       NOT NULL,               -- SHA-256 of the raw token
  parent_id       bigint      REFERENCES refresh_token (id),
  replaced_by     bigint      REFERENCES refresh_token (id),
  issued_at       timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,               -- absolute lifetime, fixed per family
  idle_expires_at timestamptz NOT NULL,               -- idle timeout
  revoked_at      timestamptz,
  revoked_reason  text
);

CREATE UNIQUE INDEX refresh_token_hash_uk ON refresh_token (token_hash);
CREATE INDEX refresh_token_family_idx ON refresh_token (family_id, issued_at DESC);
CREATE INDEX refresh_token_expiry_idx ON refresh_token (expires_at);
```

A few design decisions worth stating.

- **Never store the raw token.** If the database leaks, stored values become sessions. Generate a 256-bit random token and store only its `SHA-256`. Lookup is a single unique-index probe, so hashing costs nothing.
- **Do not extend `expires_at` on rotation.** Resetting to `now() + 14 days` on every rotation gives a heavy user a session that never ends. Cap it with the family's absolute deadline: `LEAST(now() + interval '14 days', family_expires_at)`.
- **Keep `idle_expires_at` separate.** A session nobody uses should die before the absolute deadline. Refresh it on use, but round to the hour — otherwise every request becomes a write.

### 2.3 The refresh transaction

The point is to **lock the presented token, read its state, and decide rotation or family revocation inside one transaction**. Any gap between read and write lets two concurrent requests each receive a new token from the same old one.

```sql
BEGIN;

-- 1) Lock the row for the presented token. No row means immediate failure (guessing).
SELECT id, family_id, user_id, replaced_by, revoked_at, expires_at, idle_expires_at
  FROM refresh_token
 WHERE token_hash = $1
   FOR UPDATE;

-- 2a) An already-rotated token came back: reuse detected. Cut the whole family.
UPDATE refresh_token
   SET revoked_at = now(), revoked_reason = 'reuse_detected'
 WHERE family_id = $2
   AND revoked_at IS NULL;

-- 2b) Normal rotation: mint a new token and revoke the old one immediately.
INSERT INTO refresh_token (family_id, user_id, token_hash, parent_id, expires_at, idle_expires_at)
VALUES ($2, $3, $4, $1, LEAST(now() + interval '14 days', $6), now() + interval '7 days')
RETURNING id;

UPDATE refresh_token
   SET replaced_by = $5, revoked_at = now(), revoked_reason = 'rotated'
 WHERE id = $1;

COMMIT;
```

The response is not always `200 OK`; distinguish the failure reasons.

| Situation | Response | Client action |
|---|---|---|
| No such token | `400 invalid_grant` | log in again |
| Expired (absolute or idle) | `400 invalid_grant` | log in again |
| Already revoked (rotated) | `400 invalid_grant` | log in again; family is gone |
| Family revoked | `400 invalid_grant` | log in again |
| Normal | `200` + new access/refresh | replace the refresh token |

On reuse detection, **do not kill every session of the user**. Cutting at the family level keeps the laptop session and kills only the lost phone. Killing everything is what a password change does, and that belongs to section 3.

```mermaid
sequenceDiagram
  participant C as Client
  participant S as Auth server
  participant A as Attacker
  C->>S: POST /token grant_type=refresh_token, RT1
  S->>S: revoke RT1, issue RT2, record replaced_by
  S-->>C: RT2
  Note over A: holds a stolen RT1
  A->>S: POST /token grant_type=refresh_token, RT1
  S->>S: revoked token presented, reuse detected
  S->>S: revoke entire family
  S-->>A: invalid_grant
  C->>S: POST /token grant_type=refresh_token, RT2
  S-->>C: invalid_grant, log in again
```

### 2.4 Concurrent requests and lost responses: three race policies

Turn rotation on and the next problem arrives immediately: **a legitimate user presenting a revoked token**.

- Two tabs share the same refresh cookie. Both notice expiry and call refresh at once. One wins; the other presents a token that was just revoked.
- On mobile, a refresh response is lost. The server already committed the rotation, but the client still holds the old token. The next call looks like reuse.

Without a policy this returns as an outage: "users keep getting logged out". Three are used in practice.

| Policy | Revoked token presented | Lost response | Multiple tabs | Security |
|---|---|---|---|---|
| `strict` | revoke the whole family immediately | re-login | re-login | strongest |
| `refuse` | inside grace window: `invalid_grant` only, family intact | re-login (after window) | solved by a client lock | strong |
| `reuse-window` | inside grace window: **issue a new token** | self-healing | self-healing | weaker by the window |

- **`strict`** — simplest to build, strongest. On multi-tab web apps legitimate logouts become common. Fits mobile apps, where concurrent refreshes are rare.
- **`refuse`** — if the token is the immediate predecessor and within N seconds, return `invalid_grant` without touching the family. Serialise refresh on the client and the race disappears; this is the realistic combination for the web. A lost response is not recovered, so accept a re-login.
- **`reuse-window`** — allow reissue from the previous token inside a short window. Best UX, resilient to lost responses, but **an attacker who uses the token right after stealing it goes undetected inside that window.** Five seconds or sixty, that slice passes quietly.

Whichever you pick, **write the decision into the code** and log `rotation_policy`, `family_id`, and `elapsed_ms`. When "users keep getting logged out" arrives, those fields tell you whether to change the policy or fix the client lock.

### 2.5 Reducing races on the client

If the server is `strict` or `refuse`, making the client refresh **once** is close to the right answer.

```javascript
// Collapse refreshes across tabs into one
async function refreshOnce() {
  if (navigator.locks) {
    return navigator.locks.request('token-refresh', async () => {
      const cached = sessionStorage.getItem('refreshedAt');
      if (cached && Date.now() - Number(cached) < 1000) return;   // another tab just refreshed
      const res = await fetch('/auth/refresh', { method: 'POST', credentials: 'include' });
      if (res.ok) sessionStorage.setItem('refreshedAt', String(Date.now()));
    });
  }
  // No Web Locks: in-memory single-flight
  return inFlight ??= doRefresh().finally(() => { inFlight = null; });
}
```

`navigator.locks` (Web Locks API) shares a lock across tabs of the same origin. Where it is missing, per-tab single-flight still removes duplicate calls inside one tab. With a `refuse` server that is enough; with `strict`, the re-login path after a lock failure has to be part of the UX.

### 2.6 What rotation does not stop

Rotation detects **one-time leaks**. It does not stop:

- An attacker who owns the page through XSS and **steals every newly issued token**. They look like the legitimate client, so reuse never happens.
- A leaked **access token** only. Rotation does not apply.
- A user who never logs out before expiry.

So rotation alone is not the finish line. Pair it with an **absolute lifetime** (say 14 days), an **idle timeout** (say 7 days unused), and **forced revocation** from section 3. Rotation says "a stolen key gets caught if reused"; absolute lifetime says "an unnoticed key still expires".

## 3. Immediate revocation: filling the stateless gap

### 3.1 Short lifetimes are not enough

Cutting access tokens to 10 minutes caps the damage at 10 minutes. But the next requirements will not wait 10 minutes.

- Logout — this device, now
- Password change — **every** device, now
- Role downgrade or offboarding — blocked from the next request
- Lost device — that session only, now

Signature verification cannot answer "is it still allowed?". So you put **one small state lookup into the verification path**. There are two shapes, and they solve different problems.

### 3.2 Method A: a `jti` blocklist

Put a `jti` (unique ID) in the access token and mark it in Redis only at revocation. Set the TTL to **the token's remaining lifetime** and the store never grows beyond one token lifetime.

```java
@Component
class JtiRevocationStore {

    private final StringRedisTemplate redis;

    JtiRevocationStore(StringRedisTemplate redis) {
        this.redis = redis;
    }

    /** Kill a single token. The key expires on its own, so no cleanup job is needed. */
    void revoke(String jti, Instant expiresAt) {
        Duration ttl = Duration.between(Instant.now(), expiresAt);
        if (ttl.isNegative() || ttl.isZero()) {
            return;   // already expired; marking it changes nothing
        }
        redis.opsForValue().set("rev:jti:" + jti, "1", ttl);
    }

    boolean isRevoked(String jti) {
        return Boolean.TRUE.equals(redis.hasKey("rev:jti:" + jti));
    }
}
```

Wire it in as a validator.

```java
class RevokedJtiValidator implements OAuth2TokenValidator<Jwt> {

    private final JtiRevocationStore store;

    RevokedJtiValidator(JtiRevocationStore store) {
        this.store = store;
    }

    @Override
    public OAuth2TokenValidatorResult validate(Jwt jwt) {
        if (jwt.getId() == null) {
            return failure("token has no jti claim");   // a token you cannot revoke
        }
        if (store.isRevoked(jwt.getId())) {
            return failure("token has been revoked");
        }
        return OAuth2TokenValidatorResult.success();
    }

    private static OAuth2TokenValidatorResult failure(String reason) {
        return OAuth2TokenValidatorResult.failure(
                new OAuth2Error(OAuth2ErrorCodes.INVALID_TOKEN, reason, null));
    }
}
```

The cost is that **every request does one more Redis call**. This design gives up "fully stateless" in exchange for immediate revocation. Decide two things alongside it.

- What happens when Redis is down. **Fail-open** (allow if you cannot check) chooses availability; **fail-closed** (reject if the check fails) chooses security. Splitting by route — fail-closed for admin and payment paths, fail-open for ordinary reads — is also reasonable.
- Redis latency becomes API latency, so set a short timeout (tens of milliseconds) and put a small local cache in front for hot paths. That cache TTL is exactly "the maximum time revocation takes to appear".

### 3.3 Method B: a per-user `token_version` / `revoked_before`

"Invalidate every token for this user from now on" is far cheaper as **one reference value per user** than as a mark per token.

```sql
ALTER TABLE app_user ADD COLUMN token_version bigint NOT NULL DEFAULT 0;

-- password change, logout everywhere, role downgrade
UPDATE app_user SET token_version = token_version + 1 WHERE id = $1;
```

Stamp the current value into a `ver` claim at issuance and compare against a cached value during validation.

```java
class TokenVersionValidator implements OAuth2TokenValidator<Jwt> {

    private final UserTokenVersionCache versions;   // Caffeine (L1) + Redis (L2)

    @Override
    public OAuth2TokenValidatorResult validate(Jwt jwt) {
        Long issued = jwt.getClaim("ver");
        Long current = versions.currentVersion(jwt.getSubject());
        if (issued == null || current == null || issued < current) {
            return failure("token version is stale");
        }
        return OAuth2TokenValidatorResult.success();
    }
}
```

Caching the version drops lookups to one per user, but **revocation is delayed while the cache lives**. So the writer that bumps the version publishes an invalidation message over Redis Pub/Sub and each instance clears its L1 — the same pattern as [Redis cache design in practice](/en/posts/redis-cache-design/).

With a timestamp (`revoked_before`) you have to look at `iat` precision. JWT `iat` is in **seconds**, so tokens issued in the same second do not satisfy `iat < revoked_before` and survive. Either accept a one-second window, or add the `jti` blocklist on paths where that second matters (an admin rights removal). And a token without `iat` cannot be blocked this way at all, so **require `iat`** on issuance.

**Check the refresh path too.** Blocking only access tokens lets the refresh endpoint mint new ones. Verify the `token_version` in the refresh transaction, or revoke every active family for that user.

```mermaid
flowchart TB
  E["Logout · password change · role downgrade · lost device"] --> Q{"What must be cut"}
  Q -->|"this device only"| A1["Revoke that refresh token<br/>family stays"]
  A1 --> A2["Block remaining access tokens<br/>with the jti blocklist"]
  Q -->|"every session"| B1["Bump token_version<br/>or advance revoked_before"]
  B1 --> B2["Write the new value to Redis"]
  B2 --> B3["Notify instances over Pub/Sub"]
  B3 --> B4["Clear L1 and compare<br/>against the new value from the next request"]
```

### 3.4 Comparing the two

| | `jti` blocklist | `token_version` / `revoked_before` |
|---|---|---|
| Scope | a single token | the whole user |
| Storage | revoked tokens × remaining TTL | one value per user |
| Lookup cost | once per request (cacheable) | once per user (cache-friendly) |
| Propagation delay | immediate | up to the cache TTL |
| Fits | logout, lost device, suspicious session | password change, logout everywhere, downgrade |
| Weakness | Redis dependency, per-request lookup | second-granularity `iat`, cache propagation |

The practical combination is **short access tokens (10 min) + RTR + `token_version`**, adding `jti` only where per-device blocking is required. Put rate limiting on the refresh endpoint too, so a stolen token cannot be used to mint new ones in bulk ([API rate limiting in practice](/en/posts/api-rate-limiting-design/)).

## 4. Signing algorithms and zero-downtime key rotation

### 4.1 HS256 is convenient only while you are alone

| | HS256 | RS256 | ES256 | EdDSA (Ed25519) |
|---|---|---|---|---|
| Key | symmetric (secret) | asymmetric (RSA) | asymmetric (EC P-256) | asymmetric (Ed25519) |
| What verifiers get | **the same secret** | public key | public key | public key |
| Signature size | small | 256 bytes | 64 bytes | 64 bytes |
| Verify speed | fastest | slower | fast | fast |
| Key rotation | every service at once | gradual via `kid` | gradual | gradual |
| Verifier can forge tokens | **yes** | no | no | no |

If exactly one service both issues and verifies, HS256 is reasonable. The problem starts when there are two verifiers. Every service that gets the secret can also **create** tokens, and rotating the key means redeploying all of them together. The moment verifiers multiply, move to `RS256`/`ES256`/`EdDSA` and publish public keys at `/.well-known/jwks.json`.

### 4.2 `kid` and a three-step rotation

The `kid` header says which key signed the token. The verifier picks that key from the JWKS. That is what lets you move keys **without swapping them everywhere at once**.

```mermaid
flowchart TB
  K1["Step 1 · add the new public key to JWKS<br/>still signing with the old key"] --> K2["Wait until verifiers refresh JWKS<br/>cache lifetime plus margin"]
  K2 --> K3["Step 2 · switch signing to the new kid"]
  K3 --> K4["Step 3 · remove the old key<br/>after max access token lifetime plus clockSkew"]
  K4 --> K5["Confirm no tokens<br/>with the old kid still arrive"]
```

Reverse the order and tokens issued in between fail verification. The waiting period in step 3 is **"until every issued token has expired"**, so `max access token lifetime + clockSkew`. Refresh tokens are not signature-verified here (they are looked up, section 2), so they do not affect this timeline.

### 4.3 JWKS refetch in Spring: cache and rate limits

`NimbusJwtDecoder.withJwkSetUri(...)` fetches and caches the JWKS through a Nimbus `JWKSource`. An unknown `kid` triggers a refetch. In the Spring Security 7.0.x source that looks like this.

```java
JWKSourceBuilder.create(new SpringJWKSource<>(this.restOperations, this.cache, jwkSetUri))
        .refreshAheadCache(false)
        .rateLimited(false)          // turns off Nimbus refetch limiting
        .cache(this.cache instanceof NoOpCache)
        .build();
```

Three things bite in production.

1. **Refetch is not rate limited.** Keep sending tokens with random `kid` values and each one hits the JWKS endpoint. Validate the `kid` format yourself, or cap request volume on the auth path at the gateway.
2. **Refetch is serialised by a `ReentrantLock`.** While one thread fetches, the rest wait. The default JWKS fetch timeouts are **30s connect and 30s read**, so a slow issuer blocks verification threads for that long. Apply the layered budget from [Timeouts and connection pools in practice](/en/posts/timeout-and-connection-pool-design/).
3. **Without a shared cache, every instance fetches its own copy.** Pass a Spring `Cache` via `cache(Cache)` to share it.

> Automating rotation: do step 1 (publish the new public key) **first**, wait enough, then step 2 (switch signing). A deploy script that does both in one commit opens a window where verifiers with a cached JWKS reject new tokens on `kid` miss.

## 5. Spring Security 7 traps in practice

### 5.1 The starter was renamed

In Spring Boot 4.0.0 (GA 2025-11-20) the resource server starter changed name. The old `spring-boot-starter-oauth2-resource-server` POM says "deprecated in favor of `spring-boot-starter-security-oauth2-resource-server`".

```xml
<dependency>
  <groupId>org.springframework.boot</groupId>
  <artifactId>spring-boot-starter-security-oauth2-resource-server</artifactId>
</dependency>
```

The old name still resolves, but new projects should start with the new one.

### 5.2 `clockSkew` defaults to 60 seconds — and the documented example is a trap

`JwtTimestampValidator` allows **60 seconds** of skew by default (`DEFAULT_MAX_CLOCK_SKEW = Duration.of(60, ChronoUnit.SECONDS)`). If clocks differ by more, valid tokens fail with `Jwt expired at ...`. Changing it by copying the official example, however, removes something else.

```java
// The example in the reference docs — dangerous as-is
@Bean
JwtDecoder jwtDecoder() {
    NimbusJwtDecoder jwtDecoder = (NimbusJwtDecoder) JwtDecoders.fromIssuerLocation(issuerUri);

    OAuth2TokenValidator<Jwt> withClockSkew = new DelegatingOAuth2TokenValidator<>(
            new JwtTimestampValidator(Duration.ofSeconds(60)),
            new JwtIssuerValidator(issuerUri));

    jwtDecoder.setJwtValidator(withClockSkew);   // overwrites every default validator
    return jwtDecoder;
}
```

`setJwtValidator(...)` **replaces**. Boot's auto-configuration installs `JwtValidators.createDefaultWithIssuer(...)`, which contains `X509CertificateThumbprintValidator`, `JwtTypeValidator`, and `JwtTimestampValidator`. The code above keeps only timestamp and issuer and drops the rest. Worse, building the decoder with `JwtDecoders.fromIssuerLocation(...)` means `spring.security.oauth2.resourceserver.jwt.jwk-set-uri` and `jws-algorithms` are ignored too.

This is reported as [spring-security#18230](https://github.com/spring-projects/spring-security/issues/18230) ("Setting clock-skew according to documentation disables security features", filed 2025-11-27, still open as of December 2026). Boot 4.0 has no `clock-skew` property (the properties class has no such field), so you handle it in code. The safe way is to **keep the defaults and add to the list**.

```java
@Bean
JwtDecoder jwtDecoder(OAuth2ResourceServerProperties props) {
    var jwt = props.getJwt();

    NimbusJwtDecoder decoder = NimbusJwtDecoder
            .withJwkSetUri(jwt.getJwkSetUri())
            .jwsAlgorithms(algs -> algs.add(SignatureAlgorithm.ES256))
            .build();

    List<OAuth2TokenValidator<Jwt>> validators = new ArrayList<>();
    validators.add(new JwtTimestampValidator(Duration.ofSeconds(30)));   // the only value you change
    validators.add(new JwtIssuerValidator(jwt.getIssuerUri()));
    validators.add(new JwtClaimValidator<List<String>>(JwtClaimNames.AUD,
            aud -> aud != null && aud.contains("my-api")));

    decoder.setJwtValidator(JwtValidators.createDefaultWithValidators(validators));
    return decoder;
}
```

`createDefaultWithValidators(...)` (since 6.3) **prepends** any default validator missing from your list (`X509CertificateThumbprintValidator`, `JwtTimestampValidator`, `JwtTypeValidator`). Your timestamp validator is used, and the other defaults stay in place.

### 5.3 Tokens without `exp` pass

Spring Security 7.0 added `allowEmptyExpiryClaim` to `JwtTimestampValidator`, and **the default is `true`**. A token with no `exp` simply passes timestamp validation. Same for `nbf` (`allowEmptyNotBeforeClaim`, default `true`).

```java
var timestamp = new JwtTimestampValidator(Duration.ofSeconds(30));
timestamp.setAllowEmptyExpiryClaim(false);   // reject tokens without exp
timestamp.setAllowEmptyNotBeforeClaim(false);
```

If you run your own issuer you will always set `exp`, but if you accept tokens from an external IdP or another team, you need to know this default. A token with no expiry defeats the entire revocation design.

### 5.4 `typ: at+jwt` tokens are rejected by the default validators

Access tokens that follow RFC 9068 (the JWT profile) carry `typ: at+jwt`. But `JwtTypeValidator.jwt()`, which `createDefaultWithIssuer(...)` and `createDefaultWithValidators(...)` install, accepts only **`JWT` or no header at all**. RFC 9068 tokens therefore fail type validation under defaults.

`JwtValidators.createAtJwtValidator()` looks like the answer, but that builder **requires** `client_id` validation (`client_id must be validated`) — not a resource server's concern. The mismatch is reported as [spring-security#19115](https://github.com/spring-projects/spring-security/issues/19115) (filed 2026-04-20, open), and the docs' `.validateTypes(false)` does not match the real API (`validateType`, singular), which the `withIssuerLocation` path does not even have.

The workable path is to disable type validation on the `withJwkSetUri` builder and state the accepted types yourself.

```java
NimbusJwtDecoder decoder = NimbusJwtDecoder
        .withJwkSetUri(jwkSetUri)
        .validateType(false)                       // turn off the builder's typ check
        .build();

decoder.setJwtValidator(JwtValidators.createDefaultWithValidators(List.of(
        new JwtTypeValidator("at+jwt", "application/at+jwt"),
        new JwtTimestampValidator(Duration.ofSeconds(30)),
        new JwtIssuerValidator(issuerUri))));
```

### 5.5 The default algorithm is `RS256` only

Boot 4's `OAuth2ResourceServerProperties.Jwt#jwsAlgorithms` defaults to `["RS256"]`. To accept `ES256` or `EdDSA` tokens you must say so. And never trust the `alg` header.

- Pin the accepted algorithms as an explicit allowlist (`jws-algorithms` in Boot, `jwsAlgorithms(...)` in code).
- Never allow `alg: none`.
- Do not accept HS256 and RS256 on the same endpoint. That is the path for a **key confusion attack**, where a public key is treated as an HMAC secret.

### 5.6 Without `aud` validation, another service's token works here

If two or more services share an issuer, a token minted for service A is valid at service B. `aud` validation is not optional; it is the trust boundary. Use the `audiences` property in Boot, or `JwtClaimValidator` / `JwtAudienceValidator` in code.

## 6. Checklist and anti-patterns

### 6.1 Anti-patterns

| Anti-pattern | Why it hurts | Fix |
|---|---|---|
| Refresh token in `localStorage` | one XSS, a 14-day key | `__Host-` + `HttpOnly` cookie, access in memory |
| Access token 24h+ | a day of validity with no way to cut it | 5–15 min, `jti`/version check when needed |
| Same refresh token forever | a leak stays quiet forever | RTR + family revocation |
| Rotation without lineage | reuse cannot be detected | keep `family_id`, `replaced_by` |
| Long `reuse-window` | reuse right after theft is missed | seconds, and log it |
| Logout = clearing client storage | server token lives on | revoke the family + `jti`/version |
| Old tokens survive a password change | the thief keeps access | bump `token_version`, check refresh too |
| HS256 secret shared with services | verifiers can forge | asymmetric keys + JWKS |
| Deleting the old key immediately | tokens in flight fail verification | three steps (publish, switch, remove) |
| Trusting the `alg` header | `none`, key confusion | allowlist algorithms |
| Sensitive data in the payload | signing is integrity, not encryption | minimal claims, JWE if needed |
| Volatile roles baked into the token | revocation waits for expiry | minimal claims, look up details |
| No `aud` check | another service's token gets in | declare `audiences` |
| Unlimited refresh endpoint | bulk attempts with a stolen token | rate limiting + failure logging |
| Accepting tokens without `exp` | expiry and revocation mean nothing | `allowEmptyExpiryClaim=false` |

### 6.2 Pre-deploy checklist

- [ ] The refresh token is unreadable from JavaScript (`HttpOnly`) and only travels over HTTPS
- [ ] The cookie name is `__Host-` and has no `Domain`
- [ ] The refresh endpoint has `SameSite` plus `Origin` validation
- [ ] Rotation is on, and a revoked token revokes the family
- [ ] Absolute lifetime and idle timeout are fixed per family
- [ ] Logout and password change alter server state (not just client storage)
- [ ] Raw refresh tokens are not in the database (hashes only)
- [ ] `aud`, `iss`, and `exp` are all validated, and tokens without `exp` are rejected
- [ ] Accepted algorithms are explicit and `alg: none` is impossible
- [ ] The rotation runbook publishes the new key before switching signing
- [ ] JWKS fetch timeouts and failure behaviour are defined
- [ ] Refresh failures and reuse detections are visible in logs and metrics

### 6.3 Closing

The hard part of JWT authentication is not signature verification. It is **"can I cut this token off right now?"**. Decide how you will manage XSS and CSRF when you choose storage, decide which legitimate logouts you accept when you enable rotation, and put one revocation check on the verification path — then most incident scenarios end as **short-lived events**.

Short token lifetimes are not an answer by themselves; they shrink risk into **an observable time window**. Put logs and metrics inside that window so you can see what happened. The service-to-service authentication I will cover next starts from the same question.
