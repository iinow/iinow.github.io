---
layout: post
title: "Web Security Headers in Practice: CORS, CSP, CSRF, COOP/COEP, and Spring Security 7"
summary: "Spring Security 7.2.1 defaults, CORS allowlists, CSP nonce with strict-dynamic, Fetch Metadata + CSRF tokens, SameSite/CHIPS cookies, COOP/COEP/CORP, Nginx."
image: /img/og/web-security-cors-csp-csrf-headers-design-en.png
image_alt: "Web Security Headers in Practice: CORS, CSP, CSRF, COOP/COEP, and Spring Security 7"
category: Dev
lang: en
ref: web-security-cors-csp-csrf-headers-design
permalink: /en/posts/web-security-cors-csp-csrf-headers-design/
---

<dl class="facts">
  <div><dt>Baseline</dt><dd>7.2.1</dd></div>
  <div><dt>Default headers</dt><dd>7</dd></div>
  <div><dt>CSRF defense</dt><dd class="long">Two layers</dd></div>
  <div><dt>CSP rollout</dt><dd class="long">Staged</dd></div>
</dl>

Security headers are not a list you copy into a config file. One line of `Content-Security-Policy` decides which scripts may run inside the page, one line of `Access-Control-Allow-Origin` decides whether another origin's script can read the response, and one line of `Strict-Transport-Security` promises the user's browser to keep talking to you over HTTPS for months. All three are **contracts the browser enforces on your behalf**. If the header is missing, the protection is no longer guaranteed, no matter how well the server validates requests.

The baseline here is **Spring Security 7.2.1** (2026-12-18) with Spring Boot 4.2.1 and Spring Framework 7.1.1. Version 7.2.0 shipped with Spring Boot 4.2.0 on 2026-11-20, so this patch is mostly fixes to security details and documentation. With `@EnableWebSecurity`, Spring Security writes seven response headers by default. CSP is not one of them, because a reasonable default depends on the application's own scripts. CSRF protection is on by default for unsafe methods. Miss that distinction and the two most important pieces — CSP and cross-origin isolation — stay empty in production.

The article runs in six parts: chapter 1 maps threats to headers and lists the defaults; chapter 2 covers CORS and its traps; chapter 3 CSP Level 3, `strict-dynamic`, and Trusted Types; chapter 4 Fetch Metadata plus CSRF tokens; chapter 5 cookies (`SameSite`, `__Host-`, CHIPS) and COOP/COEP/CORP isolation; chapter 6 Spring Security 7 and Nginx configuration with a checklist. For token storage see [JWT Authentication and Refresh Token Rotation](/en/posts/jwt-refresh-token-design/), for login-flow CSRF see [OAuth 2.0, OIDC, and BFF](/en/posts/oauth2-oidc-pkce-bff-design/), for phishing-resistant login see [Passkeys and WebAuthn](/en/posts/passkeys-webauthn-spring-security-design/), for caching rules see [HTTP Caching and CDN](/en/posts/http-caching-cdn-design/), and for the TLS termination point see [TLS 1.3, mTLS, and cert-manager](/en/posts/tls-mtls-cert-manager-production-design/).

1. The browser security model and the default header set — threat-to-header map, the seven Spring Security defaults, header ownership, duplication and inheritance traps
2. CORS in practice — simple vs preflight requests, exact-match allowlists, `Vary: Origin`, `PreFlightRequestHandler`
3. CSP Level 3 — `default-src` gaps, `nonce` with `strict-dynamic`, Report-Only rollout, Trusted Types
4. CSRF defense — the four Fetch Metadata headers, Origin checks, synchronizer tokens and signed double submit, Spring Security 7 setup
5. Cookies and cross-origin isolation — `SameSite`, `__Host-`, CHIPS `Partitioned`, COOP, COEP, CORP
6. Spring Security 7 and Nginx configuration, and a 12-point checklist

## 1. The browser security model and the default header set

### 1.1 Headers are rules the browser enforces

The server has to validate every request, but validation alone does not stop every attack. Some attacks ride on **the user's browser using the user's own session**: the browser sends a request the attacker chose (CSRF), another origin's script reads a response it should not (CORS), an injected script reads cookies (XSS), or someone frames your page inside theirs (clickjacking). Security headers declare the part of that defense **the browser can enforce for you**.

Each response header restricts something specific:

- **Execution**: `Content-Security-Policy` (scripts, styles, images, connections), `require-trusted-types-for` (DOM injection sinks)
- **Reading**: the `Access-Control-Allow-*` family (CORS), `Cross-Origin-Resource-Policy` (no-cors loads from other origins)
- **Embedding and window references**: `X-Frame-Options` / `frame-ancestors`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Embedder-Policy`
- **Credential delivery**: `Set-Cookie` attributes — `SameSite`, `Secure`, `__Host-`, `Partitioned`
- **Transport**: `Strict-Transport-Security`
- **Interpretation and leakage**: `X-Content-Type-Options: nosniff` (MIME sniffing), `Referrer-Policy`, `Permissions-Policy` (camera, location, payment, and so on)

### 1.2 From threats to headers — the whole map

```mermaid
flowchart TB
  subgraph S1["Script execution"]
    A1["XSS · DOM injection"] --> B1["CSP nonce · strict-dynamic<br/>Trusted Types"]
  end
  subgraph S2["Request forgery"]
    A2["CSRF"] --> B2["SameSite · Fetch Metadata<br/>CSRF token"]
  end
  subgraph S3["Origin boundary"]
    A3["iframe · window refs<br/>cross-origin reads"] --> B3["frame-ancestors · COOP · CORP<br/>CORS allowlist"]
  end
  S1 --> Z["Transport and response: HTTPS · HSTS · nosniff<br/>Referrer-Policy · Permissions-Policy"]
  S2 --> Z
  S3 --> Z
```

The three groups on the left are separate chapters for a reason. XSS is **code running inside the page**, so CSP is the primary tool. CSRF is about **requests that carry the cookie automatically**, so `SameSite`, Fetch Metadata, and tokens lead. The origin boundary is about **how the page relates to other pages, windows, and servers**, so COOP, COEP, CORP, and CORS handle it. The bottom row is a common layer each threat gets on top.

### 1.3 The seven headers Spring Security 7 adds by default

With `@EnableWebSecurity`, `HeadersConfigurer` writes these to every response. Do not memorize the values; change only the ones that need to match your application.

| Header | Spring Security 7 default | Note |
|---|---|---|
| `Cache-Control` | `no-cache, no-store, max-age=0, must-revalidate` | No caching of authenticated responses. Static assets override this |
| `Pragma` | `no-cache` | HTTP/1.0 compatibility |
| `Expires` | `0` | With the above |
| `X-Content-Type-Options` | `nosniff` | Blocks MIME sniffing |
| `Strict-Transport-Security` | `max-age=31536000 ; includeSubDomains` | **Only on secure (HTTPS) requests** |
| `X-Frame-Options` | `DENY` | Blocks clickjacking |
| `X-XSS-Protection` | `0` | Turns the legacy XSS auditor off |

Three things deserve attention. First, `X-XSS-Protection: 0` does not mean "protection off"; the legacy browser XSS auditor **introduced vulnerabilities of its own**, so modern guidance is to disable it. Second, HSTS is written only when the request is considered secure. If TLS terminates at Nginx or an ALB, the application must trust `X-Forwarded-Proto: https` through something like `server.forward-headers-strategy=framework`, or HSTS silently disappears. Third, CSP, Referrer-Policy, Permissions-Policy, COOP, COEP, and CORP have **no default**, so if you want `frame-ancestors` to back up clickjacking protection, you must configure it yourself.

### 1.4 Who owns which header

A common outage is the application and Nginx sending the same header with different values. Give **each header exactly one owner**.

| Header | Owner | Why |
|---|---|---|
| `Content-Security-Policy` | App (Spring) | The per-request nonce must match the HTML rendered for the same request |
| CORS family | App (Spring Security) | Kept with the API's path and method definitions |
| `Set-Cookie` attributes | App | Issued where the session cookie is created |
| `Cache-Control` (authenticated) | App | Only the app knows the response's nature |
| `Strict-Transport-Security` | Edge (Nginx/CDN) | At the TLS termination point, with `always` |
| `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy` | Edge (covers static and errors) | Applied uniformly to every response |
| `X-Frame-Options`, `Cross-Origin-*` | App or edge, pick one | If both send different values, browsers may follow the stricter |

### 1.5 Headers combine — duplication and inheritance traps

- **Two CSP headers intersect.** If Nginx and Spring each send a different policy, the browser must satisfy both; one policy without the nonce blocks every inline script. Send CSP from one place only.
- **Nginx `add_header` is not inherited.** If the current block (`server` or `location`) has any `add_header`, the parent block's `add_header` directives are ignored entirely. Keep all of them in one snippet included at a single level.
- **Use `add_header ... always`** so error responses (4xx, 5xx) keep their headers. Without `always`, HSTS and `nosniff` vanish from a 502.
- **Behind a reverse proxy**, `X-Frame-Options` from the app and a different value from the edge (`DENY` vs `SAMEORIGIN`) can be interpreted differently. Use `proxy_hide_header` to remove one side and keep one owner.

## 2. CORS in practice

### 2.1 What CORS protects and what it does not

CORS (Cross-Origin Resource Sharing) is how a server tells the browser whether another origin's script may read its responses. The first line of the OWASP CORS Security Cheat Sheet is the key: **CORS is not access control.** The browser only restricts what a script may read; on the server side, a cross-origin request **has already been processed** even when no CORS headers are sent.

Two consequences follow.

1. CORS does not prevent CSRF. A `<form method="post">` or a simple `fetch` request is sent without a preflight, and the server processes it. The attacker's script merely cannot read the response.
2. The server must authenticate and authorize every request **as if CORS did not exist**. The `Origin` header is a forbidden header a browser script cannot change, but any non-browser client can send whatever `Origin` it likes.

### 2.2 Simple requests and preflight requests

```mermaid
flowchart TD
  A["Browser request<br/>with Origin header"] --> Q1{"Simple request?<br/>method · headers · Content-Type"}
  Q1 -->|"Yes: GET · form POST"| P1["Sent without preflight<br/>server processes it"]
  Q1 -->|"No"| O1["OPTIONS preflight<br/>actual request held"]
  O1 --> Q2{"Origin exactly matches<br/>the allowlist?"}
  Q2 -->|"No"| X["No Access-Control-Allow-*<br/>browser blocks the read"]
  Q2 -->|"Yes"| E["Echo Origin in Allow-Origin<br/>Vary: Origin · Max-Age"]
  E --> P1
  P1 --> Q3{"Credentials included?"}
  Q3 -->|"Yes"| R1["Allow-Credentials: true<br/>wildcard not allowed"]
  Q3 -->|"No"| R2["Wildcard * OK for<br/>truly public data"]
  R1 --> S["Server still authenticates<br/>and authorizes every request"]
  R2 --> S
```

A simple request uses `GET`, `HEAD`, or `POST`, stays within the CORS-safelisted headers (for example `Accept`, `Content-Language`, or `Content-Type` of `application/x-www-form-urlencoded`, `multipart/form-data`, or `text/plain`), and has no side-effect that reading the response would expose. A preflight asks permission first with `OPTIONS`; if allowed, the actual request follows. The preflight result is cached for `Access-Control-Max-Age`.

### 2.3 Origin checking — exact match is everything

Most CORS vulnerabilities come from one line of `Origin` validation. OWASP's rules, as a checklist:

- Compare against a **fixed allowlist by exact match** (scheme + host + port) and echo the value in `Access-Control-Allow-Origin` only on a match.
- **Never reflect the request `Origin` without validation.** Combined with `Access-Control-Allow-Credentials: true`, any website can read authenticated responses.
- **No prefix, suffix, or loose regex checks.** An "ends with `example.com`" check lets `attackerexample.com` through; a "starts with" check lets `example.com.attacker.net` through. If you must use a regex, escape the dots and anchor both ends.
- **Never allow `null`.** Sandboxed iframes and `data:` or `file:` documents send `Origin: null`, and anyone can create such a document.
- **HTTPS origins only.** Allowing an `http://` origin lets a network attacker who can inject content into that origin read your response.
- **Avoid trusting every subdomain.** XSS on any allowed subdomain becomes read access to your responses. List only the origins that need access.

### 2.4 Credentialed requests — no wildcards, and `Vary: Origin`

`Access-Control-Allow-Credentials: true` lets a cross-origin script **read responses** to requests that carry cookies, TLS client certificates, or HTTP authentication. In that mode browsers reject `Access-Control-Allow-Origin: *`, so the server must name the origin. Reflecting the request `Origin` back to make that easy is the most common high-risk mistake.

- Enable credentials **only for the endpoints and origins that need them**, and keep public unauthenticated APIs separate.
- `Access-Control-Allow-Origin: *` without credentials is fine for truly public data, but not for responses that depend on the user's network location.
- Whenever `Access-Control-Allow-Origin` varies with the request `Origin`, add **`Vary: Origin`**. Without it, a shared cache can deliver origin A's CORS headers to origin B.
- Scripts can read only a few response headers by default, so a header such as `X-Total-Count` stays hidden unless listed in `Access-Control-Expose-Headers`.

### 2.5 Never treat a preflight as authorization

A preflight (`OPTIONS`) is **not** an authorization step. Answer it without a session or client certificate, never perform an action on it, and authorize the actual request. Not every browser follows this perfectly: Chromium sends TLS client certificates on preflight requests (Chromium issue 40089326), and Firefox does so when `network.cors_preflight.allow_client_cert` is enabled. If your API uses mTLS, check how preflight is handled.

Browsers also cap the cache. `Access-Control-Max-Age` is clamped at 2 hours (7,200 s) in Chromium and 24 hours (86,400 s) in Firefox, and without the header a preflight is cached for 5 seconds. If a policy change does not show up, the browser's preflight cache is often why. Keep the value short enough that policy changes take effect.

Internal services are not exempt. If a `localhost` or internal service answers `Access-Control-Allow-Origin: *`, any attacker site can make the user's browser call it and read the response. Proposals such as Local Network Access exist, but do not rely on them: require authentication on internal services and do not spread CORS headers around.

### 2.6 Spring Security 7 CORS configuration

Spring Security's auto-configuration applies CORS only when a `UrlBasedCorsConfigurationSource` bean exists in the context. The order `CorsConfigurer` looks for a source is **`CorsFilter` bean → `CorsConfigurationSource` bean → Spring MVC CORS config**. With more than one bean it cannot choose, so nothing is auto-configured; configure each filter chain with `.cors(...)`.

```java
@Configuration
@EnableWebSecurity
public class CorsSecurityConfig {

  @Bean
  SecurityFilterChain apiChain(HttpSecurity http) throws Exception {
    http
      .securityMatcher("/api/**")
      .authorizeHttpRequests(auth -> auth
        .requestMatchers("/api/public/**").permitAll()
        .anyRequest().authenticated())
      .cors(cors -> cors.configurationSource(apiCorsSource()))
      .csrf(csrf -> csrf.disable()); // only for a stateless API that uses Bearer tokens alone
    return http.build();
  }

  UrlBasedCorsConfigurationSource apiCorsSource() {
    CorsConfiguration configuration = new CorsConfiguration();
    configuration.setAllowedOrigins(List.of(
        "https://app.example.com",
        "https://admin.example.com"));
    configuration.setAllowedMethods(List.of("GET", "POST", "PUT", "PATCH", "DELETE"));
    configuration.setAllowedHeaders(List.of("Authorization", "Content-Type", "X-CSRF-TOKEN"));
    configuration.setExposedHeaders(List.of("X-Total-Count"));
    configuration.setAllowCredentials(true);
    configuration.setMaxAge(1800L); // seconds; Chromium caps at 7,200

    UrlBasedCorsConfigurationSource source = new UrlBasedCorsConfigurationSource();
    source.registerCorsConfiguration("/api/**", configuration);
    return source;
  }
}
```

Spring Framework 7 and Spring Security also provide **`PreFlightRequestHandler` / `PreFlightRequestFilter`** for handling preflight `OPTIONS` outside `CorsFilter`. When `CorsConfigurer` selects a `PreFlightRequestHandler`, it registers `PreFlightRequestFilter` before `CorsFilter`. Pass a handler with `.cors(cors -> cors.preFlightRequestHandler(handler))`, or register a `PreFlightRequestHandler` bean when CORS is enabled and no `CorsConfigurationSource` or `CorsFilter` is chosen for that chain. **Setting both `configurationSource` and `preFlightRequestHandler` on the same `CorsConfigurer` fails at startup.**

One more: `allowedOrigins` accepts exact matches only. If you truly need a pattern with credentials on, `allowedOriginPatterns` exists, but patterns widen the gate — keep them as narrow as `allowedOrigins`.

### 2.7 CORS pitfalls

| Pitfall | Result | Fix |
|---|---|---|
| Reflect `Origin` with `Allow-Credentials: true` | Any site reads authenticated responses | Exact-match fixed allowlist |
| Loose suffix/regex matching | `attackerexample.com` passes | Escape dots and anchor both ends |
| Allowing `Origin: null` | Sandboxed iframe abuse | Reject `null` |
| Missing `Vary: Origin` | Cache serves one origin's CORS headers to another | Always add when ACAO is dynamic |
| Requiring session/cert on preflight | Preflight 401/403, browser CORS error | Preflight passes unauthenticated |
| `Max-Age` too long | Policy changes ignored | Short (minutes to 30 minutes) |
| Internal service allows `*` | Internal API data leaks via the browser | Require auth, use an allowlist |
| Treating CORS as CSRF defense | Form POST is still processed | Apply chapter 4 defenses |

## 3. CSP Level 3, strict-dynamic, and Trusted Types

### 3.1 Syntax and defaults — `default-src` does not cover everything

CSP lists allowed sources per directive. `default-src` is the fallback for the fetch directives, but **not for all of them**. `frame-ancestors`, `base-uri`, `form-action`, `sandbox`, and `report-to` do not inherit from `default-src` and must be written out.

```http
Content-Security-Policy: default-src 'self';
  script-src 'self' 'nonce-{nonce}' 'strict-dynamic';
  style-src 'self';
  img-src 'self' data:;
  connect-src 'self' https://api.example.com;
  object-src 'none'; base-uri 'none'; form-action 'self';
  frame-ancestors 'none'; upgrade-insecure-requests;
  report-uri /csp-report; report-to csp-endpoint
```

- `object-src 'none'` closes `<object>` and `<embed>` plugin paths. For an app that cannot use `default-src 'none'`, turning on at least this directive was the original point of CSP.
- `base-uri 'none'` blocks `<base>` injection that would redirect relative script URLs to another host.
- `frame-ancestors 'none'` is the modern replacement for `X-Frame-Options: DENY` and backs it up. Send both for old browsers.
- `upgrade-insecure-requests` rewrites `http://` resources inside the page to HTTPS.

In CSP Level 3 (W3C TR, 2026-12-08) and the MDN reference (updated 2026-12-21), the model is no longer "list the allowed hosts". Once a `nonce`, `hash`, or `strict-dynamic` is present, **host-source lists are ignored** and trust shifts to "execution that started from a script whose value is pinned in the policy".

### 3.2 `nonce` and `strict-dynamic`

A `'nonce-<value>'` is a random number (at least 128 bits) the server generates per request and places in both `<script nonce="...">` and the policy. Because it changes per request, an attacker cannot guess it and plant a script with it.

`'strict-dynamic'` adds a **propagation rule**:

- When `script-src` contains a `nonce` or `hash`, host sources (`https://cdn.example.com`, `'self'`) and `'unsafe-inline'` in that policy are **ignored**. A `'self'` kept for old browsers does nothing in modern ones.
- A script carrying the nonce (or a matching hash) may load **non-parser-inserted scripts** — created with `document.createElement('script')` and attached to the DOM — and trust propagates to whatever those scripts load in turn.
- Conversely, a parser-inserted script such as `document.write('<script src=...>')` is blocked without a nonce. Legacy loaders that inject scripts via `document.write` are the first thing that breaks.
- Inline event handlers (`onclick="..."`) cannot be allowed by a nonce; moving them to `addEventListener` is a prerequisite.

For an SPA whose bootstrap script loads chunks dynamically (Next.js, Webpack), the standard shape is: give the nonce to the bootstrap `<script>` only, and let `strict-dynamic` carry the rest.

### 3.3 Roll out in Report-Only first

Enforcing CSP in one go will break pages. `Content-Security-Policy-Report-Only` reports violations **without blocking**, so you can first learn which directives the current pages would trip.

```mermaid
flowchart TD
  A["Inventory inline scripts · eval ·<br/>event handlers"] --> B["Report-Only + Reporting-Endpoints<br/>collect violations"]
  B --> C{"Every page cleaned up?"}
  C -->|"No: fix · collect again"| B
  C -->|"Yes"| D["Per-request nonce<br/>switch to strict-dynamic"]
  D --> E["Enforce: default-src 'self'<br/>object-src 'none' · base-uri 'none'"]
  E --> F["Turn on Trusted Types<br/>require-trusted-types-for 'script'"]
```

Reports arrive on two paths. Modern browsers use `Reporting-Endpoints: csp-endpoint="/csp-report"` with `report-to csp-endpoint`; the body is an **array** of objects with `type: "csp-violation"`. `report-uri` carries the older format (`{"csp-report": {...}}`) for legacy browsers. Per MDN, when a policy contains both directives, browsers that support `report-to` **ignore** `report-uri`, so include both and have the collector accept both shapes. Cap the report body (for example 64 KB) and mask user-supplied URLs before logging.

During the Report-Only period, aggregate reports by `directive`, `blocked-uri`, and `document-uri`. When violations reach zero, or only acceptable external scripts remain, switch the policy to enforce and keep `report-to` on to catch regressions.

### 3.4 Trusted Types — lock the DOM sinks

CSP governs where scripts come from; half of XSS is **code that is already running putting a string into `innerHTML`**. Trusted Types requires **typed values** at dangerous DOM injection sinks.

```http
Content-Security-Policy: require-trusted-types-for 'script'; trusted-types default dompurify
```

```javascript
// Only allowlisted policy names can be created; strings not sanitized cannot reach the sink.
const policy = trustedTypes.createPolicy('dompurify', {
  createHTML: (input) => DOMPurify.sanitize(input, { RETURN_TRUSTED_TYPE: true }),
});

container.innerHTML = policy.createHTML(userInput); // allowed
container.innerHTML = userInput;                     // TypeError, blocked
```

- Use `trusted-types` to limit which policy names may be created, and list the names libraries create themselves (such as `default`).
- Built-in sanitizers (`Element.setHTML()` and friends) are another path. Either way, the goal is to **funnel string sanitization into one place**.
- If an existing library writes strings into `innerHTML` directly, first run Report-Only (`require-trusted-types-for 'script'` with `Content-Security-Policy-Report-Only`) to see which sinks fire.

### 3.5 Attaching CSP in Spring and Nginx

A static policy is enough in the Spring Security DSL:

```java
http.headers(headers -> headers
    .contentSecurityPolicy(csp -> csp
        .policyDirectives("default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        .reportOnly())); // Report-Only while rolling out
```

A nonce changes per request, so it cannot live in a fixed `policyDirectives` string. The simplest structure is one nonce filter, used as **the only** CSP writer so it does not overlap with Spring Security's CSP header.

```java
public final class CspNonceFilter extends OncePerRequestFilter {

  private static final SecureRandom RANDOM = new SecureRandom();

  @Override
  protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
      FilterChain chain) throws ServletException, IOException {
    byte[] bytes = new byte[16];
    RANDOM.nextBytes(bytes);
    String nonce = Base64.getEncoder().encodeToString(bytes);

    request.setAttribute("cspNonce", nonce); // <script nonce="${cspNonce}"> in the template
    response.setHeader("Content-Security-Policy",
        "default-src 'self'; script-src 'self' 'nonce-" + nonce + "' 'strict-dynamic'; "
        + "style-src 'self'; object-src 'none'; base-uri 'none'; "
        + "frame-ancestors 'none'; report-to csp-endpoint; report-uri /csp-report");
    response.setHeader("Reporting-Endpoints", "csp-endpoint=\"/csp-report\"");
    chain.doFilter(request, response);
  }
}
```

Register the filter before the security headers are written, for example `http.addFilterBefore(new CspNonceFilter(), HeaderWriterFilter.class)`, and turn off `headers.contentSecurityPolicy(...)` (or keep only one writer). Do not add another CSP in Nginx: two policies intersect, and the stricter one without the nonce neutralizes the nonce policy.

### 3.6 CSP pitfalls

| Pitfall | Symptom | Fix |
|---|---|---|
| Leaving only `'self'` | Dynamically loaded chunks blocked | nonce + `strict-dynamic` |
| Inline `onclick` | Violation reports only | Move to `addEventListener` |
| Missing `frame-ancestors` | `default-src` does not cover it | Add the directive explicitly |
| `style-src` has nonce and `'unsafe-inline'` | `'unsafe-inline'` is ignored, inline styles blocked | Clean up inline styles or use hashes |
| `document.write` loader | Parser-inserted script blocked | Switch to DOM-API loader |
| Only `report-uri` | Newer browsers drop reports or formats clash | `report-to` plus `report-uri` |
| CSP in both Nginx and the app | Intersection blocks content | Single owner |
| `eval` / `new Function` | Blocked | Review build and library settings |

## 4. CSRF defense: Fetch Metadata and tokens in two layers

### 4.1 Why CSRF is still alive — what `SameSite` does not stop

CSRF is an attacker site making **the user's browser send a state-changing request to a site the user is logged in to**. The browser attaches cookies automatically, so unless the server can prove the request reflects user intent, it looks legitimate.

`SameSite=Lax` helps, but it is not a full fix.

- Requests from the same site (sibling subdomains) are not blocked by `SameSite`. `auth.example.com` and `app.example.com` are same-site.
- Top-level GET navigations do carry `Lax` cookies. One state-changing GET is enough to reopen the hole.
- Cookies **without** an explicit attribute default to `Lax` in modern browsers, but Chromium-family browsers also send them on top-level cross-site POSTs for **2 minutes** after `Set-Cookie` (the "Lax-allowing-unsafe" window). A CSRF within two minutes of login slips through.

That is why OWASP recommends layers: tokens (and Fetch Metadata) first, with `SameSite`, Origin checks, and custom headers as defense in depth.

### 4.2 The four Fetch Metadata headers and a server policy

Fetch Metadata is a set of **forbidden request headers** the browser attaches to every request (scripts cannot change them).

| Header | Values | Meaning |
|---|---|---|
| `Sec-Fetch-Site` | `same-origin` / `same-site` / `cross-site` / `none` | Relationship between initiator and target. `none` is a directly user-initiated request such as typing a URL |
| `Sec-Fetch-Mode` | `navigate` / `cors` / `no-cors` / `same-origin` | Request kind |
| `Sec-Fetch-Dest` | `document` / `script` / `image` / `empty`, and so on | Resource being fetched |
| `Sec-Fetch-User` | `?1` | Started by user activation (a click, etc.) |

- All major browsers have supported them since March 2023 (MDN Baseline "Widely available"; Can I use shows 96.9% global usage).
- They are sent **only to potentially trustworthy URLs** (HTTPS, WSS, `localhost`). Plain HTTP internal hops and HTTP dev servers never see them.
- Intermediary proxies and gateways can strip them, so always include a **fallback when the header is absent**.

A server policy:

1. **Unsafe method (`POST`, `PUT`, `PATCH`, `DELETE`) with `Sec-Fetch-Site: cross-site` → 403.** An attacker using a non-browser client can forge the header, but that client has no user cookie, so it gains nothing.
2. **`same-site` is handled conservatively** depending on whether sibling subdomains are trusted. If no sibling domain is trusted, reject like cross-site; if some are, require `Origin` to be on that list.
3. **`same-origin` and `none` pass**, and CSRF token validation stays in place (defense in depth). If the state-changing API is stateless and authenticated only by `Authorization: Bearer`, CSRF does not apply and this filter is unnecessary.
4. **Top-level navigations with safe methods, including GET, are allowed**, and state-changing GETs are never created.
5. **Missing header** falls back to `Origin` (or `Referer`) validation plus the CSRF token.

### 4.3 `Origin` and `Referer` verification

This is the fallback when `Sec-Fetch-Site` is missing, and an extra layer. Compare the `Origin` header of an unsafe request against the exact allowlist. If `Origin` is absent, compare the origin part of `Referer`; since `Referer` may be empty by policy, **missing means reject (fail closed)**. Reject `Origin: null` as well. Origin checks do nothing to non-browser clients; they defend browser requests that carry cookies.

### 4.4 Tokens — synchronizer token and signed double submit

- **Synchronizer token pattern**: the server stores a token in the session and receives it back in a hidden form field or an `X-CSRF-TOKEN` header. Issue it per session and rotate it at login. Never put the token in GET URLs, `Referer`, or logs.
- **Signed double-submit cookie**: when server-side state is hard, bind the token to a session-dependent value (session ID, JWT `jti`), sign it with HMAC-SHA-256, send it in both a cookie and a header/parameter, and verify **both** on the server. OWASP now marks the naive (unsigned) double-submit pattern as "discouraged": subdomain or plaintext-cookie injection can forge it.
- Give the cookie `Secure` and the `__Host-` prefix, and **never accept the cookie value alone** — always compare it with the value submitted in the header or form parameter.

Spring Security's defaults:

- Unsafe methods are protected by default (`CsrfFilter`). The default repository is `HttpSessionCsrfTokenRepository`; for a cookie-based SPA, `CookieCsrfTokenRepository.withHttpOnlyFalse()` uses cookie `XSRF-TOKEN`, header `X-XSRF-TOKEN`, and parameter `_csrf`.
- The `CsrfToken` is **deferred by default**: requests that are neither unsafe nor rendering the token do not touch the session.
- Token masking defaults to **`XorCsrfTokenRequestAttributeHandler`**. It mixes a random mask into the token value (which changes on every request) to defend against BREACH, and decodes the value from header `X-CSRF-TOKEN` / `X-XSRF-TOKEN` or parameter `_csrf` to compare with the stored token.
- To opt out of BREACH protection you can use `CsrfTokenRequestAttributeHandler`, but there is little reason to turn the default off.
- One SPA caveat: when using the cookie repository, JavaScript sees only the **plain token** in the cookie, not the masked value. Exporting the token as a response needs the XOR handler, while resolving it from the request needs the plain handler — hence a custom `CsrfTokenRequestHandler`.

### 4.5 Layering Fetch Metadata and tokens

```mermaid
flowchart TD
  A["State-changing request<br/>POST · PUT · PATCH · DELETE"] --> B{"Sec-Fetch-Site<br/>header present?"}
  B -->|"Missing: stripped or old browser"| O{"Origin or Referer<br/>matches an allowed origin?"}
  B -->|"cross-site"| X["403 reject"]
  B -->|"same-site"| S{"Sibling subdomain<br/>on the trust list?"}
  B -->|"same-origin · none"| T{"CSRF token<br/>matches?"}
  S -->|"No"| X
  S -->|"Yes"| T
  O -->|"No · missing"| X
  O -->|"Yes"| T
  T -->|"No"| X
  T -->|"Yes"| OK["Proceed to controller"]
```

### 4.6 Spring Security 7 CSRF and a Fetch Metadata filter

Spring Security has no built-in Fetch Metadata filter, so add a small filter before `CsrfFilter`. **Do not disable the token check (`CsrfFilter`).**

```java
public final class FetchMetadataFilter extends OncePerRequestFilter {

  private static final Set<String> SAFE_METHODS = Set.of("GET", "HEAD", "OPTIONS", "TRACE");

  private final Set<String> trustedOrigins; // allowed origins, sibling subdomains included

  public FetchMetadataFilter(Set<String> trustedOrigins) {
    this.trustedOrigins = trustedOrigins;
  }

  @Override
  protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response,
      FilterChain chain) throws ServletException, IOException {
    if (SAFE_METHODS.contains(request.getMethod()) || isAllowed(request)) {
      chain.doFilter(request, response);
      return;
    }
    response.sendError(HttpStatus.FORBIDDEN.value(), "cross-site request blocked");
  }

  private boolean isAllowed(HttpServletRequest request) {
    String site = request.getHeader("Sec-Fetch-Site");
    if (site == null) {
      return originMatches(request);          // fallback for old browsers or stripped headers
    }
    return switch (site) {
      case "same-origin", "none" -> true;     // CsrfFilter still validates the token next
      case "same-site" -> originMatches(request);
      default -> false;                       // cross-site
    };
  }

  private boolean originMatches(HttpServletRequest request) {
    String origin = request.getHeader("Origin");
    if (origin == null) {
      String referer = request.getHeader("Referer");
      return referer != null && trustedOrigins.stream().anyMatch(referer::startsWith);
    }
    return trustedOrigins.contains(origin);
  }
}
```

`startsWith` on `Referer` would let `https://app.example.com.evil.com` through, so in real code parse the `Referer` to its origin (`scheme://host:port`) and compare exactly. After `same-origin` and `none` pass, `CsrfFilter` checks the token; `same-site` passes only when `Origin` is on the trusted list and then also checks the token.

```java
@Bean
SecurityFilterChain webChain(HttpSecurity http) throws Exception {
  http
    .authorizeHttpRequests(auth -> auth.anyRequest().authenticated())
    .csrf(csrf -> csrf
        .csrfTokenRepository(CookieCsrfTokenRepository.withHttpOnlyFalse())
        .csrfTokenRequestHandler(new SpaCsrfTokenRequestHandler()))
    .addFilterBefore(new FetchMetadataFilter(Set.of(
        "https://app.example.com", "https://auth.example.com")), CsrfFilter.class)
    .headers(headers -> headers.frameOptions(frame -> frame.sameOrigin()));
  return http.build();
}

/** Export with XOR for BREACH protection, resolve plain values sent in headers. */
final class SpaCsrfTokenRequestHandler implements CsrfTokenRequestHandler {

  private final CsrfTokenRequestHandler plain = new CsrfTokenRequestAttributeHandler();
  private final CsrfTokenRequestHandler xor = new XorCsrfTokenRequestAttributeHandler();

  @Override
  public void handle(HttpServletRequest request, HttpServletResponse response,
      Supplier<CsrfToken> csrfToken) {
    this.xor.handle(request, response, csrfToken);
    csrfToken.get(); // force the deferred token to load so the cookie is written
  }

  @Override
  public String resolveCsrfTokenValue(HttpServletRequest request, CsrfToken csrfToken) {
    String headerValue = request.getHeader(csrfToken.getHeaderName());
    return (StringUtils.hasText(headerValue) ? this.plain : this.xor)
        .resolveCsrfTokenValue(request, csrfToken);
  }
}
```

### 4.7 CSRF pitfalls

| Pitfall | Result | Fix |
|---|---|---|
| State-changing GET | Bypasses `SameSite=Lax` and CSRF tokens | State changes on unsafe methods only |
| `csrf().disable()` for the whole SPA | Cookie-session auth exposed to CSRF | Disable only for a stateless Bearer API |
| `SameSite` left unspecified | Chromium's 2-minute Lax-allowing-unsafe window | Always set it explicitly |
| JS copies the `XSRF-TOKEN` cookie into a header with the XOR handler | Token mismatch, 403 | `SpaCsrfTokenRequestHandler` |
| Trusting every sibling subdomain as same-site | Subdomain XSS becomes CSRF | `Origin` allowlist plus token |
| Proxy strips `Sec-Fetch-*` | Header missing, policy inert | `Origin` plus token fallback |
| Login form without CSRF | Login CSRF (session fixation) | Token on login requests too |
| CSRF token in the URL | Leaks via `Referer` and logs | Header or hidden field only |

## 5. Cookies (SameSite, CHIPS), COOP, COEP, CORP

### 5.1 Cookie attributes on one page

| Attribute | Value | Rule |
|---|---|---|
| `Secure` | — | HTTPS only. Required when `SameSite=None` |
| `HttpOnly` | — | Hidden from `document.cookie` in JS. Default for session and CSRF cookies |
| `SameSite` | `Strict` / `Lax` / `None` | `None` requires `Secure`. Always explicit |
| `Path` | `/` | Must be `/` for the `__Host-` prefix |
| `Domain` | omitted | Setting it shares the cookie with all subdomains. **Omit** for session cookies |
| `Max-Age` / `Expires` | seconds / date | Omit for a session cookie |
| `Partitioned` | — | CHIPS. Double-keyed by host + top-level site. Requires `Secure` |
| Prefix | `__Host-` | `Secure` + `Path=/` + no `Domain`. The strongest scope restriction |
| Prefix | `__Secure-` | Requires `Secure` |

Omitting `Domain` makes the cookie host-only, so another subdomain cannot plant a cookie under the same name. The default for a session cookie is therefore `__Host-session=...; Path=/; Secure; HttpOnly; SameSite=Lax` with no `Domain`. In Spring Boot, set `server.servlet.session.cookie.secure=true`, `http-only=true`, and `same-site=lax` (or `strict`) explicitly. Leaving it to the defaults leaves `SameSite` unset, which delegates to browser default behavior — including Chromium's 2-minute exception.

### 5.2 Gaps in `SameSite`

- **`Strict`** sends the cookie on same-site requests only. Top-level navigations from external links also lack the cookie, so the user appears logged out; use it only on sensitive paths such as payments or account settings, or provide a short re-entry link.
- **`Lax`** sends it on same-site requests plus top-level GET navigations. The normal default for web apps.
- **`None`** sends it on cross-site requests too. Requires `Secure`; use only for third-party widgets and embeds. Because of browser tracking restrictions, `SameSite=None` cookies often vanish in third-party iframes, so consider CHIPS `Partitioned` together for embedded sessions.
- **Unspecified** is treated as `Lax` by modern browsers, but Chromium-family browsers send it on top-level cross-site POSTs for **2 minutes** after `Set-Cookie`. "The default is Lax, so we are safe" does not hold.

### 5.3 CHIPS `Partitioned` cookies

CHIPS (Cookies Having Independent Partitioned State) stores a cookie under a **double key of host and top-level site**. A cookie that `https://widget.example` sets inside an iframe on `https://shop-a.example` is stored under `(widget.example, shop-a.example)`; the same widget embedded on `https://shop-b.example` sees a different partition. It blocks cross-site tracking while letting embedded widgets keep state.

```http
Set-Cookie: widget_session=abc123; Secure; HttpOnly; SameSite=None; Path=/; Partitioned
```

- `Partitioned` **requires `Secure`**, and `SameSite=None` is recommended when used from a cross-site iframe.
- MDN marks it Baseline since December 2025. A top-level document can set it too, but the purpose is embedded third-party state.
- Partitions are separate: one user has an independent login on site A and site B. A design like "log in once in the widget and it applies everywhere" does not work.
- From a CSRF standpoint, an embed can still carry the cookie on cross-site requests, so keep the token and Fetch Metadata defenses from chapter 4.

### 5.4 COOP, COEP, CORP, and cross-origin isolation

| Header | Value | Effect |
|---|---|---|
| `Cross-Origin-Opener-Policy` | `unsafe-none` (default) | No window reference separation |
| | `same-origin` | Only same-origin documents share a browsing context group (BCG); `window.opener` references are cut |
| | `same-origin-allow-popups` | Shares within the same origin, but allows cross-origin popups opened with `window.open()` (which are `unsafe-none`) into the same BCG |
| | `noopener-allow-popups` | Cuts references between opener and opened documents even same-origin |
| `Cross-Origin-Embedder-Policy` | `unsafe-none` (default) | No restriction |
| | `require-corp` | Every cross-origin resource the page loads must carry CORP or be CORS-enabled |
| | `credentialless` | Allows cross-origin subresources as credentialless requests (conditional) |
| `Cross-Origin-Resource-Policy` | `same-origin` / `same-site` / `cross-origin` | Whether another origin's document may load this response via `<img>`, `<script>`, and so on |

- **COOP severs window references to block XS-Leaks** (inferring cross-origin state through a window handle). `same-origin` cuts both `window.opener` and the reference to documents opened with `window.open`. If an OAuth or payment popup returns its result via `window.opener.postMessage`, `same-origin` breaks the message — use **`same-origin-allow-popups`** there. This overlaps with the redirect flow in [OAuth 2.0, OIDC, and BFF](/en/posts/oauth2-oidc-pkce-bff-design/).
- **Cross-origin isolation** turns on with `COOP: same-origin` plus `COEP: require-corp` (or `credentialless`), and the `Permissions-Policy: cross-origin-isolated=(self)` allowlist (default `self`) controls exposure. Only then are `SharedArrayBuffer` and high-resolution `Performance.now()` (limit lifted) available. A browser-side UUID v7 or TSID generator from [Distributed IDs](/en/posts/distributed-id-uuidv7-tsid-snowflake-design/) does not need this, but WASM, audio, and video editors that rely on `SharedArrayBuffer` do.
- **`COEP: require-corp` breaks pages easily.** Cross-origin CDN images, fonts, and scripts are blocked unless they send `Cross-Origin-Resource-Policy: cross-origin` or allow CORS. Turn isolation on only for the paths that need it (say `/editor/`) and add CORP to the CDN resources that path uses first.
- **CORP blocks `no-cors` loads themselves.** With `same-origin`, another origin's `<img>` or `<script>` cannot read this response. CORS-enabled fetch requests are unaffected. Set `same-origin` on API responses and `cross-origin` on public CDN assets.

### 5.5 Rollout order and traps

1. `nosniff`, `X-Frame-Options`, `Referrer-Policy`, `HSTS` — nothing breaks; go first.
2. Clean up the CORS allowlist and add `Vary: Origin` — watch browser console errors.
3. CSP Report-Only → aggregate violations → enforce with nonce + `strict-dynamic`.
4. `COOP: same-origin-allow-popups` — verify OAuth and payment popups.
5. `CORP` — `cross-origin` only on responses that must be embeddable cross-origin.
6. `COEP: require-corp` — only on paths that need it, after checking resource CORP.

## 6. Spring Security 7 and Nginx configuration, and a checklist

### 6.1 One-screen example — `SecurityFilterChain`

```java
@Configuration
@EnableWebSecurity
public class SecurityConfig {

  @Bean
  SecurityFilterChain web(HttpSecurity http) throws Exception {
    http
      .authorizeHttpRequests(auth -> auth
        .requestMatchers("/css/**", "/js/**", "/img/**").permitAll()
        .anyRequest().authenticated())
      .cors(cors -> cors.configurationSource(corsConfigurationSource()))
      .csrf(csrf -> csrf
        .csrfTokenRepository(CookieCsrfTokenRepository.withHttpOnlyFalse())
        .csrfTokenRequestHandler(new SpaCsrfTokenRequestHandler()))
      .addFilterBefore(new FetchMetadataFilter(Set.of("https://app.example.com")),
        CsrfFilter.class)
      .headers(headers -> headers
        .contentSecurityPolicy(csp -> csp
          .policyDirectives("default-src 'self'; script-src 'self'; style-src 'self'; "
              + "img-src 'self' data:; connect-src 'self'; object-src 'none'; "
              + "base-uri 'none'; form-action 'self'; frame-ancestors 'none'")
          .reportOnly())                    // Report-Only during the chapter 3 rollout
        .frameOptions(frame -> frame.sameOrigin())
        .httpStrictTransportSecurity(hsts -> hsts
          .includeSubDomains(true)
          .preload(false)
          .maxAgeInSeconds(63072000))       // 2 years. Only preload when every subdomain is HTTPS
        .referrerPolicy(ref -> ref.policy(
          ReferrerPolicyHeaderWriter.ReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN))
        .permissionsPolicy(perms -> perms
          .policy("camera=(), microphone=(), geolocation=(), payment=()"))
        .crossOriginOpenerPolicy(coop -> coop.policy(
          CrossOriginOpenerPolicyHeaderWriter.CrossOriginOpenerPolicy.SAME_ORIGIN_ALLOW_POPUPS))
        .crossOriginResourcePolicy(corp -> corp.policy(
          CrossOriginResourcePolicyHeaderWriter.CrossOriginResourcePolicy.SAME_ORIGIN)));
    return http.build();
  }

  UrlBasedCorsConfigurationSource corsConfigurationSource() {
    CorsConfiguration config = new CorsConfiguration();
    config.setAllowedOrigins(List.of("https://app.example.com"));
    config.setAllowedMethods(List.of("GET", "POST", "PUT", "PATCH", "DELETE"));
    config.setAllowedHeaders(List.of("Content-Type", "X-CSRF-TOKEN"));
    config.setAllowCredentials(true);
    config.setMaxAge(1800L);
    UrlBasedCorsConfigurationSource source = new UrlBasedCorsConfigurationSource();
    source.registerCorsConfiguration("/api/**", config);
    return source;
  }
}
```

`crossOriginEmbedderPolicy` is deliberately omitted. `require-corp` breaks pages whose cross-origin resources lack CORP, so enable it in a separate configuration for the paths that need `SharedArrayBuffer`.

### 6.2 `application.yml` — HSTS behind a proxy and session cookie

```yaml
server:
  forward-headers-strategy: framework   # trust X-Forwarded-Proto so request.isSecure() is true
  servlet:
    session:
      cookie:
        name: __Host-SESSION
        secure: true
        http-only: true
        same-site: lax                  # do not leave it to browser defaults
        path: /
        # leave domain empty (the __Host- prefix requires no Domain attribute)
```

Miss `forward-headers-strategy` and, after TLS terminates at the proxy, the app sees `request.isSecure()` as false: Spring Security stops writing HSTS, `Secure` cookie settings and redirect URL generation drift. Check this alongside the proxy setup in [TLS 1.3, mTLS, and cert-manager](/en/posts/tls-mtls-cert-manager-production-design/).

### 6.3 Nginx headers

```nginx
# /etc/nginx/snippets/security-headers.conf
# Note: add_header is not inherited if the current block defines any add_header.
add_header Strict-Transport-Security "max-age=63072000; includeSubDomains" always;
add_header X-Content-Type-Options "nosniff" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
add_header Permissions-Policy "camera=(), microphone=(), geolocation=()" always;

server {
    listen 443 ssl;
    http2 on;
    server_name api.example.com;
    server_tokens off;

    # Hide the same headers from the app to avoid duplicates (edge-owned headers only)
    proxy_hide_header X-Content-Type-Options;
    proxy_hide_header X-Frame-Options;

    location / {
        include /etc/nginx/snippets/security-headers.conf;
        proxy_pass http://app:8080;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}

server {
    listen 80;
    server_name api.example.com;
    return 301 https://$host$request_uri;
}
```

- HSTS belongs only in the HTTPS server block; browsers ignore it on plain HTTP.
- Without `always`, the headers disappear from 4xx and 5xx responses.
- The app builds CSP with its nonce, so Nginx adds no `Content-Security-Policy`.
- Only for a static site with no app should Nginx write CSP itself. A static policy of `default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'` is enough there.
- Behind a CDN, check that the CDN does not overwrite headers; a gateway layer such as an [HTTPRoute filter](/en/posts/kubernetes-gateway-api-design/) can add yet another place where headers are touched.

### 6.4 Rollout order and verification commands

```bash
# Response headers at a glance (follow redirects)
curl -sSIL https://api.example.com/ | grep -iE '^(HTTP/|content-security|strict-transport|x-frame|x-content-type|referrer-policy|permissions-policy|cross-origin)'

# Does preflight pass without authentication?
curl -sS -i -X OPTIONS https://api.example.com/api/orders \
  -H 'Origin: https://app.example.com' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type,x-csrf-token'

# Is a cross-site state-changing request blocked? (reproduce in a browser)
# DevTools console: fetch('https://api.example.com/api/orders', {method:'POST', credentials:'include', mode:'no-cors'})
```

- Confirm `Vary: Origin` is present and that the preflight returns `Access-Control-Allow-Origin` and `Access-Control-Allow-Credentials` with the exact origin value.
- Watch CSP violations in both the browser console and the `/csp-report` collector.
- After deploy, compare response headers line by line with your policy table rather than chasing a security-header score.

### 6.5 A 12-point checklist

1. Threat model and **header owners** (app vs edge) are settled, with no duplicate headers.
2. Spring Security's seven default headers are kept; only static assets override `Cache-Control`.
3. Behind a TLS proxy, `server.forward-headers-strategy=framework` keeps HSTS from disappearing.
4. HSTS has `max-age` of a year or more plus `includeSubDomains`; `preload` only when every subdomain is HTTPS.
5. CORS uses an exact-match fixed allowlist plus `Vary: Origin`; no reflection, `null`, or loose patterns.
6. Credentialed requests never use `*`; if `allowedOriginPatterns` is used, it is as narrow as `allowedOrigins`.
7. CSP collected violations in Report-Only before enforcing with `nonce` and `strict-dynamic`.
8. CSP explicitly sets `object-src 'none'`, `base-uri 'none'`, and `frame-ancestors 'none'`.
9. State-changing requests combine Fetch Metadata blocking, an `Origin` fallback, and CSRF tokens; cookie-session apps never disable `csrf`.
10. Cookies set `Secure; HttpOnly; SameSite` explicitly, sessions use the `__Host-` prefix, and cross-site embeds use `Partitioned`.
11. COOP matches the popup flow (`same-origin-allow-popups`), COEP only on paths that need it, CORP per response.
12. Header regression checks (curl or a script) and CSP report alerts run in CI and monitoring.

### 6.6 Closing

Security headers are not a one-time setting; they are a contract to revisit as the application grows. Add a CDN and CSP's `connect-src` and CORP must follow; add an OAuth popup and the COOP value changes; move to an SPA and the CSRF token handler becomes necessary. The order is always the same — **threat model → header owner → observe in Report-Only → enforce → regression checks**. Topics that interlock with these headers, such as [webhook signature verification](/en/posts/webhook-design/), [HTTP caching](/en/posts/http-caching-cdn-design/), and [Problem Details error responses](/en/posts/spring-boot-error-handling-problem-details/), are covered in their own articles.
