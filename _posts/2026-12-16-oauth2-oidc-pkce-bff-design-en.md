---
layout: post
title: "OAuth 2.0 and OIDC in Production — PKCE, state·nonce·iss, BFF Pattern, and Spring Security 7"
summary: "Social login shipped, and a customer saw someone else's orders. OAuth 2.1 defaults, PKCE, four layered defenses, the BFF pattern, and Spring Security 7."
image: /img/og/oauth2-oidc-pkce-bff-design-en.png
image_alt: "OAuth 2.0 and OIDC in Production — PKCE, state·nonce·iss, BFF Pattern, and Spring Security 7"
category: Dev
lang: en
ref: oauth2-oidc-pkce-bff-design
permalink: /en/posts/oauth2-oidc-pkce-bff-design/
---

<dl class="facts">
  <div><dt>PKCE</dt><dd>S256</dd></div>
  <div><dt>Verifier</dt><dd class="long">43~128</dd></div>
  <div><dt>Defenses</dt><dd>4<small>layers</small></dd></div>
  <div><dt>Cookie</dt><dd class="long">__Host-</dd></div>
</dl>

## "Someone else's orders are showing in my account"

The day after we shipped Google sign-in, a support ticket arrived: "I logged in and I can see another person's orders." The session was valid, the tokens were valid, and the logs showed no errors. The user was simply **logged in as the attacker**.

The cause was the `state` parameter. The callback pulled the `code` out and exchanged it for tokens, and never sent or checked `state`. The attacker started a login in their own browser, took the resulting `code`, and got the victim to load it. The victim's browser exchanged that code and logged in as the attacker. Everything the victim ordered piled up in the attacker's account. This is **login CSRF**, and it is still the most common defect in early OAuth 2.0 implementations.

Three more problems shipped the same week.

1. **An access token from the Implicit Grant was sitting in browser history.** `response_type=token` is a flow the standard has already removed.
2. **Redirect URI validation compared prefixes.** `https://app.example.com/callback.evil.com` passed.
3. **The BFF proxy fetched whatever URL the client handed it.** Pointing it at an internal address returned a response.

All three are not "we shipped OAuth" but "we made it look like OAuth". This post re-establishes the baseline as of 2026.

1. **What OAuth 2.1, RFC 9700, and RFC 10017 changed by default** (1)
2. **Authorization Code + PKCE** (2)
3. **Four attacks, four defenses — PKCE, state, nonce, iss** (3)
4. **Browser app architecture: SPA token storage vs BFF** (4)
5. **BFF cookies and the CSRF traps** (5)
6. **Spring Boot 4.0 + Spring Security 7.0 in practice** (6)
7. **Social login and account linking traps** (7)
8. **Production checklist** (8)

## 1. What OAuth 2.1, RFC 9700, and RFC 10017 changed by default

As of December 2026 the current draft is `draft-ietf-oauth-v2-1-18`. It folds accumulated practice into the spec, turning a good part of what **OAuth 2.0 permitted** into what you **must not do**. Two documents supply the reasoning.

- **RFC 9700 — OAuth 2.0 Security Best Current Practice.** It leaves the OAuth 2.0 spec alone and states the security requirements as a BCP. Removing Implicit and ROPC, exact redirect URI matching, and mandatory PKCE all come from here.
- **RFC 10017 — OAuth 2.0 for Browser-Based Applications** (August 2026, BCP 212). For the first time a standards document covers how browser apps should handle tokens, and it **names the BFF (Backend for Frontend) as the standard architecture**.

| Item | OAuth 2.0 (RFC 6749) | 2026 baseline (2.1 / RFC 9700) |
|---|---|---|
| Implicit Grant (`response_type=token`) | allowed | **removed** (RFC 9700 §2.1.2) |
| ROPC (`grant_type=password`) | allowed | **removed** (RFC 9700 §2.4) |
| PKCE | optional for public clients | **required for all clients**, `S256` only |
| `code_challenge_method=plain` | allowed | **explicitly forbidden** |
| `redirect_uri` matching | "compare" with the registered value | **exact string matching** (RFC 9700 §4.1.3) |
| `redirect_uri` at the token endpoint | required | **removed** (authorization request only) |
| Bearer token in query string (`?access_token=`) | allowed | **forbidden** (`Authorization` header only) |
| Refresh token rotation | optional | **required** for public clients (RFC 9700 §4.14.2) |

### 1.1 Why Implicit is gone: the token cannot be hidden

Implicit puts the access token in the `#` fragment of the redirect response. The fragment never reaches the server, which looks safe, but inside the browser it is fully exposed. It lands in history, any script that reads `window.location` sees it, and it leaks through extensions, screen recordings, and browser sync. If your design requires browser JavaScript to read the access token, change the design (section 4, BFF) rather than the flow.

Today you use **Authorization Code + PKCE**. A code works once, and a code alone is not a token.

### 1.2 `redirect_uri` must match exactly

The trap in string comparison is partial matching. RFC 9700 §4.1.3 requires the requested URI to **exactly match** a registered one. Path-prefix comparison, wildcards, and subdomain allowances all lead to open redirects.

| Registered | Requested | Result |
|---|---|---|
| `https://app.example.com/callback` | `https://app.example.com/callback` | pass |
| `https://app.example.com/callback` | `https://app.example.com/callback/../evil` | **reject** (not an exact match) |
| `https://app.example.com/callback` | `https://app.example.com/callback.evil.com` | **reject** (a prefix check would let it through) |
| `https://app.example.com/callback` | `https://app.example.com/callback?x=1` | reject (query is part of the string) |
| `https://app.example.com` | `https://app.example.com/anything` | reject (spell out the `/`) |

One more trap bites in production: **an app behind a proxy that believes its own address is `http`**. You registered `https://...` with the authorization server, the app builds `http://...`, exact matching rejects it. Section 6 covers the fix.

### 1.3 `redirect_uri` left the token request

OAuth 2.0 required sending `redirect_uri` to the token endpoint as well. 2.1 **removes** it there: it was already validated in the authorization request, and re-sending it made clients break because authorization servers disagreed on whether to demand it. If an old library still sends it, some servers ignore it and some return 400. Check once in integration tests.

## 2. Authorization Code + PKCE

PKCE (Proof Key for Code Exchange, RFC 7636) in one sentence: **send only the hash of a secret with the authorization request, and send the original with the token request, binding the code to the same client.**

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant C as Client or BFF
  participant AS as Authorization server
  Note over C: generate 32-byte random code_verifier<br/>code_challenge = BASE64URL(SHA256(verifier))<br/>store state and nonce in the session
  B->>C: start login
  C-->>B: 302 authorization request<br/>client_id, redirect_uri, state, nonce, code_challenge
  B->>AS: authorization request
  AS-->>B: login and consent screen
  B->>AS: user authenticates
  AS-->>B: 302 callback<br/>code, state, iss
  B->>C: callback handling
  C->>C: compare state with the session value
  C->>C: compare iss with the metadata issuer
  C->>AS: token request<br/>code and code_verifier with client authentication
  AS->>AS: compare stored challenge with SHA256 of verifier
  AS-->>C: access_token, id_token, refresh_token
  C->>C: verify id_token<br/>signature, iss, aud, exp, nonce
  C-->>B: issue only a __Host- session cookie
```

### 2.1 The verifier is 43 to 128 characters, built from 32 random bytes

The rules are simple.

- `code_verifier` uses `[A-Za-z0-9-._~]`, 43 to 128 characters
- `code_challenge = BASE64URL(SHA256(ASCII(code_verifier)))`
- `code_challenge_method` is `S256` (2.1 forbids `plain`)

Encoding 32 CSPRNG bytes as base64url gives exactly 43 characters with no padding, which is where the lower bound comes from.

```java
byte[] bytes = new byte[32];
new SecureRandom().nextBytes(bytes);
String verifier = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes); // 43 chars
String challenge = Base64.getUrlEncoder().withoutPadding().encodeToString(
    MessageDigest.getInstance("SHA-256").digest(verifier.getBytes(StandardCharsets.US_ASCII)));
```

With Spring Security you rarely write this by hand. As section 6 shows, **Spring Security 7.0 turns PKCE on by default for every `authorization_code` client.**

### 2.2 What PKCE stops, and what it does not

PKCE stops code theft by making a stolen code useless. An attacker who intercepts `code` without the `code_verifier` cannot exchange it.

But PKCE is not a universal fix.

- **It does not bind anything to the session.** If an attacker injects their own `code` and their own `verifier` into the victim's browser (code injection), PKCE passes. `nonce` catches that.
- **The authorization server has to actually verify it.** Older servers accept `code_challenge` and ignore it. When integrating, test that exchanging a code without a challenge fails.

### 2.3 Three traps in practice

1. **A fresh verifier for every authorization request.** Reuse one leaked verifier and it validates every later flow.
2. **Store it in the session (or a signed cookie).** A verifier in `localStorage` gives up PKCE's advantage in front of XSS. Keep it server-side or in a `__Host-` cookie, and delete it after the callback.
3. **Do not swallow failures.** A verifier mismatch comes back as 400 `invalid_grant`. Logging it as "login failed" hides configuration bugs for months.

## 3. Four attacks, four defenses — PKCE, state, nonce, iss

The four parameters look alike, but **they stop different attacks, and the verifier and the timing differ.** Miss that and you end up reasoning "we have PKCE, so `state` can go."

| Attack | Target | Defense | Verifier · timing |
|---|---|---|---|
| **Authorization Code Interception** | steal `code` in the redirect and exchange it | **PKCE** (`S256`) | authorization server · before issuing tokens |
| **Authorization Code Injection** | inject the attacker's `code` into the victim's session | **PKCE** (blocks at the AS) + **`nonce`** (client-side, after the fact) | AS · client (after ID Token) |
| **Login CSRF** | log the victim into the attacker's account and harvest their input | **`state`** bound to the session transaction | client · at the callback, before exchange |
| **Mix-up Attack** | send a code to the wrong authorization server | **`iss`** (RFC 9207) | client · at the callback |

```mermaid
flowchart TB
  A["What the attacker wants"] --> B{"What is stolen"}
  B -->|"code in the redirect"| C["PKCE<br/>exchange fails without verifier"]
  B -->|"attacker's own code"| D["state bound to the session<br/>plus nonce check afterwards"]
  B -->|"the user's login state"| E["state transaction binding<br/>blocks login CSRF"]
  B -->|"code across multiple AS"| F["RFC 9207 iss<br/>compare with metadata issuer"]
  C --> G["authorization server blocks first"]
  D --> H["client checks nonce in the ID Token"]
  E --> I["400 on state mismatch at callback"]
  F --> J["string compare iss, then exchange"]
```

### 3.1 `state` — the only defense against login CSRF

`state` **binds the authorization request to the same transaction as the callback**. Three rules.

- Generate a fresh random value (128 bits or more) per request and store it in the user's session (or a signed cookie).
- Compare it **before exchanging the code**. Comparing after is too late.
- Compare in constant time; on mismatch return 400. Any "ignore and continue" path is the same as having no `state`.

Do **not** put plaintext sensitive data in `state`. A return path (`returnTo=/orders/42`) is fine, but validate it against a server-side allowlist or it becomes an open redirect. Same for `scope`: the authorization server must reject scope tampering, but the client should also check the `scope` it actually received.

### 3.2 `nonce` — OIDC only, verified after the fact

`nonce` is an OIDC parameter. Put it in the authorization request and the authorization server **copies it into the ID Token's `nonce` claim**. The client verifies the ID Token's signature and then checks that `nonce` matches its session value.

The contrast with PKCE matters. **PKCE blocks at the authorization server before a token is issued; `nonce` blocks at the client after a token arrives.** Code injection, where a legitimately issued token lands in the wrong session, needs that after-the-fact check. Use `nonce` once, then discard it.

`nonce` only means something with the `openid` scope. Pure OAuth 2.0 (no `openid`) has no ID Token, so no `nonce`; defense against code injection then rests on PKCE and session binding.

### 3.3 `iss` — mix-up with multiple authorization servers

Mix-up requires **two or more authorization servers**. Suppose an app supports both a corporate IdP and a public one. The attacker shuffles the victim's flow toward their own IdP so the code is delivered to the wrong server.

RFC 9207 defines an **`iss` parameter** in the authorization response. The client compares it with the metadata `issuer` using a **plain string comparison**. Whether an authorization server supports it is advertised as `authorization_response_iss_parameter_supported: true` in its metadata.

```json
{
  "issuer": "https://idp.example.com",
  "authorization_endpoint": "https://idp.example.com/oauth2/authorize",
  "token_endpoint": "https://idp.example.com/oauth2/token",
  "authorization_response_iss_parameter_supported": true
}
```

If you only talk to servers that do not support it, you can skip the check, but **record that in configuration**. The dangerous moment arrives when someone adds a second IdP.

## 4. Browser app architecture — SPA token storage vs BFF

From here the question is no longer which parameter to validate but **where the token lives**. RFC 10017 settled the discussion.

### 4.1 The three responsibilities RFC 10017 gives a BFF

A BFF is a server-side component of the frontend. The standard lists three responsibilities (§6.1).

1. **Talk to the authorization server as a confidential client.** The server holds the client credentials; the browser only starts the flow.
2. **Keep access and refresh tokens in a cookie-based session, never exposing them to the browser.**
3. **Proxy requests to the resource server, removing the session cookie and attaching the access token.**

The point is that XSS yields no token. An attacker can still send requests from the user's browser to the BFF, but cannot read the `HttpOnly` cookie, so client hijacking does not escalate to session hijacking.

```mermaid
flowchart TB
  A["Browser SPA<br/>no tokens"] -->|"fetch /api/orders<br/>with __Host- session cookie"| B["BFF<br/>confidential client"]
  B --> C{"session valid"}
  C -->|"no"| D["401 and start login"]
  C -->|"yes"| E["drop session cookie<br/>add Authorization Bearer"]
  E --> F{"outbound allowlist<br/>host, path, method"}
  F -->|"mismatch"| G["403 rejected"]
  F -->|"match"| H["resource server"]
  H -->|"200"| B
  B -->|"response body only"| A
  C -->|"token expired"| I["refresh with refresh_token<br/>discard session on failure"]
  I --> E
```

### 4.2 Comparing three storage options

| | `localStorage` | Memory + cookie | BFF |
|---|---|---|---|
| Token under XSS | stolen immediately | exposed while the tab lives | **no token to steal** |
| Survives reload | easy | hard (re-login or silent renewal) | easy |
| CSRF exposure | none (no cookies) | yes | **yes — must design for it** |
| Multiple tabs and devices | easy | hard | easy |
| Backend cost | none | none | one more proxy tier |
| Resource server CORS | required | required | **not required** (same origin) |

That last row is often why teams pick a BFF: the browser calls only `/api/*` on its own origin, and the resource server never opens CORS. The price is that **the proxy becomes attack surface** (section 5) and CSRF defense is yours to design.

### 4.3 When you do not need a BFF

Not every service needs one.

- **Classic server-rendered apps** (session cookie plus server rendering) already are one.
- **Short-lived, narrow-scope public API calls** can go straight from the browser. PKCE and exact redirect URIs are still mandatory.
- **Mobile apps** use OS secure storage and fall under RFC 8252, outside this post's scope.

The test is one question. **If this token leaks, what can be done with it?** If payments, personal data, or admin functions are involved, default to a BFF. Static content reads can go direct.

## 5. BFF cookies and the CSRF traps

A BFF removes tokens from the browser and puts a **session cookie** there instead. That cookie is the authentication, so cookie security is authentication security.

### 5.1 Cookie attributes (§6.1.3.2)

| Attribute | Value | Why |
|---|---|---|
| `Secure` | **MUST** | block plaintext transmission |
| `HttpOnly` | **MUST** | unreadable from JavaScript |
| `SameSite` | `Strict` (SHOULD) | not sent on cross-site requests |
| `Path` | `/` (SHOULD) | avoids per-path gaps |
| `Domain` | **not set** (SHOULD NOT) | not shared with subdomains |
| Name prefix | `__Host-` recommended | subdomains cannot overwrite it |
| Client-side session | **encrypt** recommended | tokens never sit in the cookie in plaintext |

With `Domain` unset and the `__Host-` prefix, the cookie belongs to that host alone. A compromised subdomain (`foo.example.com` XSS) can neither overwrite nor read the session cookie. If you use **client-side sessions** that carry tokens rather than server-side sessions, encrypting the cookie is the default, not an option.

### 5.2 When `SameSite=Strict` fails

`SameSite` judges "site" by **eTLD+1** (the registrable domain). `example.com` and `app.example.com` are the same site, so **any other app under the same eTLD+1** can get the `Strict` cookie attached to its requests.

- An XSS on `marketing.example.com` lets an attacker POST to the BFF on `app.example.com` with the cookie attached.
- A SaaS that hands out per-customer subdomains lives with this permanently.
- Hosting an internal wiki or blog on the same domain creates the same exposure.

That is why RFC 10017 §6.1.3.3 requires **a real CSRF defense, not just `Strict`**.

### 5.3 Trusting CORS only lets bodyless POST through

Using CORS as CSRF defense sounds reasonable: cross-origin requests go through a preflight, and the browser blocks anything the server does not approve. The problem is **requests that skip the preflight**.

- method is `GET`, `HEAD`, or `POST`
- headers are CORS-safelisted (including some `Content-Type` values)
- `Content-Type` is `application/x-www-form-urlencoded`, `multipart/form-data`, or `text/plain`

Under those conditions the browser **sends the request anyway** and only withholds the response from the script. On the server the action has already happened. If `POST /api/logout` or `POST /api/orders/42/cancel` works with no body, a single `<form>` triggers it.

Use two defenses together.

1. **Require a custom request header.** Demanding `X-Requested-With: XMLHttpRequest` on every request means a cross-origin request carrying it **always triggers a preflight**. The BFF must reject requests without the header (the name is up to you; the check is not optional).
2. **Add a CSRF token.** Issue and verify one, as Spring Security's `CookieCsrfTokenRepository` does. If form-based flows coexist, this is the reliable option.

```java
http
  .csrf(csrf -> csrf
      .csrfTokenRepository(CookieCsrfTokenRepository.withHttpOnlyFalse())
      .ignoringRequestMatchers("/actuator/**"))
  .authorizeHttpRequests(a -> a
      .requestMatchers("/api/**").authenticated()
      .anyRequest().permitAll());
```

`withHttpOnlyFalse()` exists because the SPA must read the token cookie and echo it in a header. That cookie must hold **the CSRF token only**, never the session.

### 5.4 A dynamic proxy is SSRF by construction

The BFF's third responsibility is proxying to the resource server. Perform it against **a URL the client supplies** and the BFF becomes an SSRF tool.

- `GET /api/proxy?url=http://169.254.169.254/latest/meta-data/` — cloud metadata
- `GET /api/proxy?url=http://localhost:8080/actuator/env` — internal admin endpoint
- `GET /api/proxy?url=http://10.0.0.5:5432` — internal network scanning

RFC 10017 also requires strict outbound control and validating the destination host before forwarding. The rules:

1. **The client supplies a path only.** The base URL comes from server configuration (`/api/orders/**` → `https://orders.internal`).
2. **Allowlist per route**, validating host, path prefix, and method together.
3. **Do not follow redirects.** Return 3xx as 502; following them voids the allowlist.
4. **Strip cookies and forward only allowed headers.** Leaking the client's `Cookie` to the resource server enables session fixation.
5. **Inspect response headers too.** Passing `Set-Cookie` through plants the resource server's cookie on the BFF origin.

```java
record Route(String baseUrl, List<String> pathPrefixes, Set<HttpMethod> methods) {}

String resolve(Route route, String path, HttpMethod method) {
    if (!route.methods().contains(method)) throw new ForbiddenException();
    if (route.pathPrefixes().stream().noneMatch(path::startsWith)) throw new ForbiddenException();
    if (path.contains("..") || path.contains("//")) throw new ForbiddenException();
    return route.baseUrl() + path;   // the host never comes from client input
}
```

## 6. Spring Boot 4.0 + Spring Security 7.0 in practice

### 6.1 The starter was renamed

Spring Boot 4.0 renamed the OAuth2 client starter.

| Boot 3.x | Boot 4.0 |
|---|---|
| `spring-boot-starter-oauth2-client` | **`spring-boot-starter-security-oauth2-client`** |
| `spring-boot-starter-oauth2-resource-server` | `spring-boot-starter-security-oauth2-resource-server` |

The new starter includes `spring-boot-starter-security` and `spring-boot-security-oauth2-client`. Keep the old dependency and bump Boot, and you do not get "class not found" — **the app starts with autoconfiguration quietly missing.** Put it on the upgrade checklist.

### 6.2 `requireProofKey` now defaults to `true`

This is the most practical change in Spring Security 7.0 for this post (issue `#17507`). **Every `authorization_code` client now defaults `ClientRegistration.ClientSettings.requireProofKey` to `true`**, confidential clients included.

What that means:

- With no configuration at all, **PKCE (`S256`) is applied.**
- Point it at an older authorization server that does not support PKCE and **login breaks immediately**: the server ignores `code_challenge`, or rejects `code_verifier` at the token endpoint.
- Then turn it off **in code**, as below. There is no plain `application.yaml` property for it.

```java
ClientRegistration legacy = ClientRegistration.withRegistrationId("legacy-idp")
    .clientId(props.clientId())
    .clientSecret(props.clientSecret())
    .authorizationGrantType(AuthorizationGrantType.AUTHORIZATION_CODE)
    .redirectUri("{baseUrl}/login/oauth2/code/{registrationId}")
    .authorizationUri("https://legacy.example.com/oauth/authorize")
    .tokenUri("https://legacy.example.com/oauth/token")
    .clientSettings(ClientRegistration.ClientSettings.builder()
        .requireProofKey(false)      // escape hatch for a legacy server
        .build())
    .build();
```

Treat `requireProofKey(false)` as **temporary**. File the ticket to replace or upgrade that server and ask for `S256` support. Under OAuth 2.1, an `authorization_code` flow without PKCE is no longer a safe flow.

### 6.3 `nonce` is automatic once `openid` is in scope

`DefaultOAuth2AuthorizationRequestResolver` **generates a `nonce` when the requested scope includes `openid`**, puts it in the authorization request, and stores its hash in the session. At the callback it compares the ID Token's `nonce` claim with that value.

So check two things.

- **Is `openid` in `scope`?** With only `profile email` you are running OAuth 2.0, not OIDC, and neither `nonce` nor ID Token validation happens.
- **Did you distinguish `OidcUserService` from `DefaultOAuth2UserService`?** With `openid`, `OidcUserService` validates the ID Token; without it, `DefaultOAuth2UserService` calls the `userinfo` endpoint. The attribute names differ (`sub` vs `id`).

```yaml
spring:
  security:
    oauth2:
      client:
        registration:
          google:
            client-id: ${GOOGLE_CLIENT_ID}
            client-secret: ${GOOGLE_CLIENT_SECRET}
            scope: openid, profile, email
            redirect-uri: "{baseUrl}/login/oauth2/code/{registrationId}"
        provider:
          google:
            issuer-uri: https://accounts.google.com
server:
  forward-headers-strategy: framework
```

### 6.4 `redirect_uri` mismatch behind a proxy

Behind a load balancer or ingress, an app that sees `http://internal-host:8080` as its own address fills `{baseUrl}` with that value, and the `redirect_uri` no longer matches the registration. Under exact matching that is an instant `redirect_uri_mismatch`.

```mermaid
flowchart TB
  A["GET /oauth2/authorization/google"] --> B["OAuth2AuthorizationRequestRedirectFilter"]
  B --> C["DefaultOAuth2AuthorizationRequestResolver<br/>generates and stores nonce if openid in scope"]
  C --> D["code_challenge generated<br/>requireProofKey defaults to true"]
  D --> E["302 to authorization server<br/>redirect_uri built from baseUrl"]
  E --> F["GET /login/oauth2/code/google<br/>code and state arrive"]
  F --> G{"state matches the session value"}
  G -->|"mismatch"| H["OAuth2AuthorizationRequestNotFound<br/>400"]
  G -->|"match"| I["token exchange<br/>with code_verifier"]
  I --> J{"is openid in scope"}
  J -->|"yes"| K["OidcUserService<br/>verify signature, iss, aud, exp, nonce"]
  J -->|"no"| L["DefaultOAuth2UserService<br/>calls userinfo"]
  K --> M["SecurityContext and session"]
  L --> M
```

The fix is two lines: trust proxy headers with `server.forward-headers-strategy=framework`, and make the proxy actually send `X-Forwarded-Proto` and `X-Forwarded-Host`. Change the setting without the headers and nothing improves. With multiple proxy hops, also check `server.tomcat.remoteip.internal-proxies`; a segment where anyone can forge those headers turns the fix into an open redirect.

## 7. Social login and account linking traps

Even with safe tokens, **merging accounts incorrectly** is a security incident.

### 7.1 Do not auto-merge on email

"Google gave us an email that matches an existing account, so merge them" is convenient and dangerous.

- The authorization server **may not have verified the email.** Some IdPs put unverified addresses in the `email` claim.
- Some IdPs let users change their email address. Merging without verification hands over the account.
- In corporate tenants, reassigning a domain email lands a former employee's account on a new employee.

To auto-merge, verify at least two things.

1. **`email_verified: true`** (or the provider's equivalent) is present.
2. **The existing account's email is also verified.** One verified side is not enough.

With an unverified email, do not merge; tell the user **"this email is already registered — sign in to that account and link from there."**

### 7.2 Design around a `(provider, provider_user_id)` unique key

Link accounts on the **immutable identifier the authorization server issues** (`sub` or a provider-specific user id), not on email.

```sql
CREATE TABLE user_identities (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id          bigint NOT NULL REFERENCES users (id),
  provider         text    NOT NULL,           -- google, kakao, github ...
  provider_user_id text    NOT NULL,           -- sub / id
  email            text,
  email_verified   boolean NOT NULL DEFAULT false,
  linked_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_user_identities_provider_user UNIQUE (provider, provider_user_id)
);

CREATE INDEX ix_user_identities_user ON user_identities (user_id);
```

The benefits are threefold.

- One user can hold several providers (1:N).
- The same person cannot sign up twice under one provider (the unique constraint).
- Email becomes a **display and search field**, never the merge decision.

### 7.3 Situations that keep coming up

- **Different emails per provider.** The same person uses a work address on Google and a personal one on GitHub. A unique constraint on `users.email` makes the second sign-up fail.
- **A provider changes `sub`.** In principle immutable, but some IdPs change it when an app is deleted and recreated. That is a "login stopped working" ticket, so document a re-link procedure.
- **Sign-up after deletion.** Deleting `user_identities` rows lets the same `sub` register again. If policy forbids re-registration for 30 days, keep the row and track state instead.
- **Unlinking.** Remove the last login method and the user is locked out. Check that at least one method remains before unlinking.

## 8. Production checklist

- [ ] The authorization request carries **`state`**, and the callback compares it **before exchanging the code**. Failure returns 400.
- [ ] **PKCE (`S256`)** is used on every client, with no `plain` left behind.
- [ ] The `code_verifier` is fresh per request and bound to the session (or a `__Host-` cookie).
- [ ] The **`openid` scope** makes `nonce` validation actually run, and the ID Token's `nonce` is checked.
- [ ] With multiple authorization servers, **RFC 9207 `iss`** is validated, or the absence of support is recorded in configuration.
- [ ] `redirect_uri` uses **exact string matching**, with no prefix or wildcard comparison.
- [ ] Behind a proxy, `{baseUrl}` resolves to `https` (`forward-headers-strategy`).
- [ ] Tokens are not in browser storage, or the reason and expiry are explicit if they are.
- [ ] BFF cookies are `Secure`, `HttpOnly`, `SameSite=Strict`, `Path=/`, no `Domain`, `__Host-` prefixed.
- [ ] CSRF is defended by **a token or a custom header**, not by `SameSite` alone.
- [ ] The dynamic proxy has a **host, path, and method allowlist** and does not follow redirects.
- [ ] On Boot 4, the **starter name** and the **`requireProofKey` default** were checked.
- [ ] Refresh tokens **rotate**, and reuse detection revokes the whole family.
- [ ] Account merging checks **`email_verified`**, and `(provider, provider_user_id)` is unique.
- [ ] Logout ends the **authorization server session** too (RP-initiated logout), or it is documented that only the BFF session is cleared.

## Closing

Most OAuth incidents are not about weak cryptography; they come from **one skipped check**. Ours did: we omitted `state`, compared `redirect_uri` by prefix, and let the proxy fetch a client-supplied URL. Each one is one line of code.

The 2026 baseline, in five lines.

1. **A code is just a code.** Without PKCE, a code is a token.
2. **PKCE blocks at the authorization server; `nonce` blocks at the client.** They are not substitutes.
3. **`state` only counts when bound to the session.** An unchecked `state` is no `state`.
4. **Keeping tokens out of the browser is the strongest XSS defense.** That is why RFC 10017 made BFF the standard.
5. **A BFF is not free.** Cookie security, CSRF, and a proxy allowlist come with it.

Get that far and login is not just working, it is working safely. The next layer is refresh token rotation and revocation, which continues in [JWT authentication and Refresh Token Rotation](/en/posts/jwt-refresh-token-design/). For consistent auth error responses, see [RFC 9457 Problem Details](/en/posts/spring-boot-error-handling-problem-details/). If your BFF makes outbound requests, the SSRF section of [webhook design](/en/posts/webhook-design/) applies too.

Related reading: [JWT authentication and Refresh Token Rotation](/en/posts/jwt-refresh-token-design/), [Spring Boot error handling with RFC 9457 Problem Details](/en/posts/spring-boot-error-handling-problem-details/), [Webhook design in practice](/en/posts/webhook-design/), [Timeouts and connection pools](/en/posts/timeout-and-connection-pool-design/), [OpenTelemetry distributed tracing](/en/posts/opentelemetry-distributed-tracing-design/), [Kubernetes probes and resource limits](/en/posts/k8s-probes-and-resources-design/).
