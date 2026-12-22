---
layout: post
title: "Passkeys & WebAuthn Level 3 in Production — Spring Security 7, Signals API, and Account Recovery"
summary: "WebAuthn Level 3 Signals API, BE/BS and signCount policy, Spring Security 7.2.1 (spring-security-webauthn) pitfalls, Conditional UI, and safe account recovery."
image: /img/og/passkeys-webauthn-spring-security-design-en.png
image_alt: "Passkeys & WebAuthn Level 3 in Production — Spring Security 7, Signals API, and Account Recovery"
category: Dev
lang: en
ref: passkeys-webauthn-spring-security-design
permalink: /en/posts/passkeys-webauthn-spring-security-design/
---

<dl class="facts">
  <div><dt>Standard</dt><dd>Level 3</dd></div>
  <div><dt>Spring Security</dt><dd>7.2.1</dd></div>
  <div><dt>WebAuthn4J</dt><dd>0.31.11</dd></div>
  <div><dt>Clone check</dt><dd>BE/BS</dd></div>
</dl>

A passkey is a **discoverable WebAuthn public-key credential** used instead of a password. The private key never leaves the authenticator (platform, security key, or password manager), and the server (the Relying Party, RP) stores only the public key. A credential is scoped to a domain called the RP ID, and the signature covers a hash of that RP ID, so a passkey cannot be replayed against a fake site. On **25 August 2026** WebAuthn Level 3 became a W3C Recommendation, locking in the Signals API, `getClientCapabilities()`, Client Hints, Related Origin Requests, and the BE/BS backup flags. The server story changed too: Spring Security 7 split WebAuthn into the separate `spring-security-webauthn` artifact, and 7.2.1 (2026-12-18) ships against Spring Boot 4.2.1 and WebAuthn4J 0.31.11.RELEASE.

There is a wide gap between "we added a passkey button" and "we replaced passwords in production". Which passkeys do you allow: synced or device-bound? Do you lock a user out when `signCount` goes backwards? Do you know that Spring Security's default repository is in-memory? How does a user who lost their last passkey get back in? Each of these turns into real outages or account takeovers. This article lays out those decisions as code and policy for Spring Boot 4.2.1, Spring Security 7.2.1, and WebAuthn Level 3.

1. Why passkeys — synced vs device-bound passkeys, threat model, and AAL comparison
2. WebAuthn Level 3 (2026-08-25) — Signals API, `getClientCapabilities()`, Client Hints, Related Origin Requests
3. BE/BS flags and `signCount` — designing a clone-detection policy
4. Spring Security 7 `spring-security-webauthn` in practice, and three traps
5. Conditional UI, credential management, and safe account recovery
6. Rollout and migration, audit logging, and a pre-deployment checklist

## 1. Why passkeys — synced vs device-bound passkeys

### 1.1 What public-key authentication removes, and what it leaves

Passwords, OTPs, and push approvals all rely on a **shared secret**: either sent to the server, or read by the user and typed in. A phishing site can receive that secret and relay it to the real service, and OTPs fall to real-time adversary-in-the-middle relaying. NIST SP 800-63B-4 §3.2.5 states that OTP and out-of-band methods where the user manually enters the authenticator output are **not phishing-resistant**.

With passkeys, the signed input is `authenticatorData` (which contains the RP ID hash) concatenated with the hash of `clientDataJSON` (which carries the origin and challenge). An attacker cannot reuse a signature harvested on another domain. The server verifies the signature with the stored public key, checks that the challenge is one it issued for this session, that the origin is on the exact allowlist, and that the RP ID hash matches. Together these deliver **phishing resistance, replay resistance, and verifier-name binding**.

Passkeys do not solve the whole account, though. The limits OWASP's Passkey Security Cheat Sheet puts first are:

- They do not stop an attacker with a **stolen session** from adding their own passkey.
- A weak **recovery route** can bypass passkey authentication entirely.
- If the server associates a credential record with the wrong account, that is an account takeover.
- Authorization, session management, and application bugs after login are separate problems.

So rotate the session right after login (for short-lived access tokens and rotating refresh tokens, see [JWT Authentication and Refresh Token Rotation in Practice](/en/posts/jwt-refresh-token-design/)), and guard sensitive changes such as adding or removing a passkey with recent reauthentication and a proper authorization model ([Authorization Design: RBAC, ABAC, and ReBAC](/en/posts/authorization-rbac-abac-rebac-design/)).

### 1.2 Synced passkeys (BE=1) vs device-bound passkeys (BE=0)

WebAuthn separates credentials by whether the authenticator allows them to be backed up. If the **BE (Backup Eligibility)** flag in authenticator data is 1, the credential is a **multi-device credential** that can be copied or synced across devices (synced passkeys from iCloud Keychain, Google Password Manager, 1Password, and so on). If BE is 0, the private key never leaves that authenticator: it is a **single-device credential** (a YubiKey and similar security keys, or a Windows Hello / Android device-bound passkey tied to a TPM or secure chip).

Their security profiles differ.

| Aspect | Synced passkey (BE=1) | Device-bound passkey (BE=0) |
|---|---|---|
| Private key location | Credential provider's sync store and devices | Inside the authenticator (secure element, security key) |
| Convenience | Lose a device, log in from another immediately | Lose the authenticator and that credential is gone; keep a spare |
| Main threats | Provider account takeover, device-unlock bypass, sync store compromise | Lost device or key; offline PIN guessing after physical theft |
| `signCount` | May be 0 or non-monotonic | Usually monotonic |
| `backupState` (BS) | Flips 0↔1 with backup settings | Always 0 |
| NIST AAL3 | **Not allowed** (requires a non-exportable key) | Allowed with hardware protection, UV, and phishing resistance |

A public-facing service has little reason to block synced passkeys. Letting a user log in from another device after losing one is the best way to keep the **recovery path from becoming the weak link**. For high-assurance paths (banking, government, internal admin), require device-bound passkeys, hardware attestation, and user verification. OWASP also states plainly that synced passkeys have a limited set of assurance levels they can satisfy.

### 1.3 Assurance levels (AAL) compared, and how to choose

| AAL | NIST SP 800-63B-4 requirement | How to meet it with passkeys |
|---|---|---|
| AAL1 | Single factor | A passkey alone (UP only) qualifies. Better than a password, but not MFA |
| AAL2 | MFA; syncable authenticators allowed | Require UV (biometric or PIN) and register multiple authenticators plus recovery codes |
| AAL3 | Hardware-protected, non-exportable key; phishing resistance; authentication intent | Device-bound BE=0 keys with UV required. Synced passkeys cannot be used at AAL3 |

```mermaid
flowchart TD
  A["Decide assurance level and recovery policy"] --> B{"Need hardware-grade<br/>assurance such as AAL3"}
  B -->|"Yes"| C["Device-bound passkeys only<br/>BE=0, UV required, security key or TPM"]
  B -->|"No"| D["Allow synced passkeys<br/>BE=1, iCloud or Google password manager"]
  C --> E["Enroll two or more spare keys<br/>check attestation and vendor policy"]
  D --> F["Encourage multiple devices and providers<br/>plus recovery codes"]
  E --> G["Treat signCount and BS as signals only<br/>make recovery as strong as login"]
  F --> G
```

Three questions drive the choice. First, how much damage does a takeover do (the AAL need)? Second, what can the user lose (device, provider account)? Third, how can they get back in (recovery)? Answer only the first and you can end up with a strong passkey protected by a weak email recovery link.

### 1.4 Decide RP ID and origins before you launch

The hardest decision to undo is the **RP ID**. It is the domain a credential is bound to: a passkey registered for `example.com` also works on `app.example.com`, but not the reverse. OWASP recommends the **narrowest stable domain that covers the intended application**, so unrelated subdomains never share credentials — compromising any origin inside the RP ID scope puts that whole scope at risk.

- The server must use the **same expected RP ID** at registration and authentication, and verify origins against an **exact string allowlist** including scheme, host, and port. Never build the expected origin from a request header (`Host` or a rewritten `Origin`).
- Native app origins differ by platform. Apple reports `https://<RP ID>`, while Android reports something like `android:apk-key-hash:<hash>`. Both platforms check app-to-domain association through `/.well-known/assetlinks.json` (Android) and the `webcredentials` entries in `/.well-known/apple-app-site-association` (Apple). Treat those files with the same change control as the origin allowlist.
- HTTPS is mandatory (WebAuthn only runs in a secure context). Automate certificate renewal and domain rotation with the patterns in [TLS 1.3, mTLS, and cert-manager in Production](/en/posts/tls-mtls-cert-manager-production-design/).

## 2. WebAuthn Level 3 — what the W3C Recommendation (2026-08-25) adds

### 2.1 From Level 2 to Level 3

WebAuthn Level 3 became a W3C Recommendation on 25 August 2026, with no substantive changes since the 26 May 2026 Candidate Recommendation Snapshot. The previous version was Level 2 (Recommendation, 8 April 2021). The main additions in Level 3 are:

- **JSON serialization methods**: `credential.toJSON()`, `PublicKeyCredential.parseCreationOptionsFromJSON()`, and `parseRequestOptionsFromJSON()`. Options can move from server JSON straight into the WebAuthn API, cutting out most base64url conversion code.
- **Conditional mediation**: surface passkeys in username autofill for both authentication (`get`) and registration (`create`) (section 5).
- **`getClientCapabilities()`**: RPs can ask what the client supports.
- **Signals API**: servers can reconcile the authenticator's local list when credentials are deleted or user details change.
- **`PublicKeyCredentialHint`**: `security-key`, `client-device`, and `hybrid`.
- **Related Origin Requests**: a `/.well-known/webauthn` file to connect several origin domains to one RP ID.
- **BE/BS flags**: backup eligibility and backup state are now specified (section 3).
- **`topOrigin`**, `hybrid` transport, attestation formats, the PRF extension, and more.

Note the Level 3 deprecations. The registration option fields `publicKey.rp.name`, `publicKey.user.name`, and `publicKey.user.displayName` are marked deprecated, and `tokenBinding` is reserved. The spec also recommends against using `-9` (ESP256), `-51` (ESP384), `-52` (ESP512), and `-19` (Ed25519) in `pubKeyCredParams`.

### 2.2 Signals API — reconciling server and authenticator credential state

When a user deletes a passkey in your UI, the credential stays in the authenticator's local list (browser, OS, password manager). On the next login the user picks the deleted passkey, the server rejects it as unknown, and the user is stuck in a loop. Similarly, after an email change, autofill still shows the old name. The Signals API gives the server three methods to push those corrections to the authenticator.

| Method | When to call it | Input | Privacy |
|---|---|---|---|
| `signalUnknownCredential` | After a failed login where the server does not know the credential | `{ rpId, credentialId }` | Callable from an unauthenticated context; does not send the full list or a user handle, so it avoids an account enumeration leak |
| `signalAllAcceptedCredentials` | In an authenticated session, after deleting or changing credentials | `{ rpId, userId, allAcceptedCredentialIds }` | Sends the full list, so **authenticated sessions only**. The spec prefers it over `signalUnknownCredential` when the user is authenticated |
| `signalCurrentUserDetails` | In an authenticated session, after a name or display-name change | `{ rpId, userId, name, displayName }` | Authenticated only. Updates the authenticator's `otherUI` |

All three return `Promise<undefined>`. They do not tell you whether the authenticator actually changed its list; only input errors such as a base64url decoding failure or an RP ID validation failure reject. Treat them as fire-and-forget and never let a failure block the user's flow. Above all, **server-side revocation comes first**. Signals reconcile local authenticator state; they do not replace invalidating the credential on the server.

```js
async function hasCapability(key) {
  if (typeof PublicKeyCredential.getClientCapabilities !== "function") return false;
  const caps = await PublicKeyCredential.getClientCapabilities();
  return caps[key] === true;
}

// Right after a rejected login: tell the client the server does not know this credential
async function signalUnknownCredential(credentialId) {
  if (!(await hasCapability("signalUnknownCredential"))) return;
  await PublicKeyCredential.signalUnknownCredential({
    rpId: "example.com",
    credentialId, // base64url
  });
}

// After deleting a passkey in the authenticated management page: send the remaining list
async function syncAcceptedCredentials(userId, remainingCredentialIds) {
  if (!(await hasCapability("signalAllAcceptedCredentials"))) return;
  await PublicKeyCredential.signalAllAcceptedCredentials({
    rpId: "example.com",
    userId, // base64url user handle
    allAcceptedCredentialIds: remainingCredentialIds,
  });
}

// After a name change
async function syncUserDetails(userId, name, displayName) {
  if (!(await hasCapability("signalCurrentUserDetails"))) return;
  await PublicKeyCredential.signalCurrentUserDetails({
    rpId: "example.com",
    userId,
    name,
    displayName,
  });
}
```

```mermaid
sequenceDiagram
  participant B as Browser
  participant RP as Relying Party server
  participant A as Authenticator
  B->>RP: Try to log in with a passkey
  RP-->>B: Reject as unknown credentialId
  Note over B,RP: signalUnknownCredential works without authentication
  B->>A: signalUnknownCredential rpId credentialId
  A-->>A: Hide that passkey in the local list
  Note over B,A: The result does not say whether it worked
  B->>RP: Delete it on the authenticated management page
  RP-->>B: Full remaining credential list
  B->>A: signalAllAcceptedCredentials rpId userId list
  A-->>A: Remove credentials missing from the list
  B->>A: signalCurrentUserDetails after a rename
```

### 2.3 `getClientCapabilities()` — feature detection and progressive enhancement

`PublicKeyCredential.getClientCapabilities()` takes no arguments and returns a record of capability keys to booleans. Keys are sorted lexicographically, and **a missing key means "unknown"** (not false). Clients SHOULD also add a key for each extension they implement, prefixed with `extension:<extension id>`, with the value `true`.

| Capability key | What true means | How to use it in the UI |
|---|---|---|
| `conditionalGet` | Conditional mediation for authentication | Show passkeys in the `autocomplete="username webauthn"` field |
| `conditionalCreate` | Conditional mediation for registration | Offer a passkey upgrade after password login |
| `hybridTransport` | Hybrid transport via a phone | On desktop, show "sign in with your phone" |
| `passkeyPlatformAuthenticator` | Platform authenticator passkeys (local or hybrid) | Show the primary passkey login button |
| `userVerifyingPlatformAuthenticator` | A platform authenticator capable of UV | Guide users toward biometric or PIN passkeys |
| `relatedOrigins` | Related Origin Requests support | Enable multi-domain flows |
| `signalAllAcceptedCredentials` | Signals API support | Sync after deletion |
| `signalCurrentUserDetails` | Signals API support | Sync after a name change |
| `signalUnknownCredential` | Signals API support | Clean up after a failed login |

```js
const caps = (await PublicKeyCredential.getClientCapabilities?.()) ?? {};
if (caps.conditionalGet) {
  startConditionalPasskeyLogin(); // section 5.1: passkeys in autofill
} else {
  showPasskeyButton();             // fall back to a regular passkey button
}
```

Use capability detection to decide what is nice to have. Verification of the passkey login itself must stay identical on the server, whatever the client reports.

### 2.4 Client Hints — `security-key`, `client-device`, `hybrid`

Level 3 added a `hints` array through which an RP can tell the user agent how the request is most likely to be completed: `security-key` (a physical security key), `client-device` (this device's platform authenticator), or `hybrid` (a phone via hybrid transport).

- Hints are **not requirements** and do not bind the user agent. Send them in order of decreasing preference; when two contradict, **the first one wins**. Put more specific hints before less specific ones.
- Hints may contradict `transports` or `authenticatorAttachment`; when they do, **hints take precedence**. For discoverable credentials `transports` may be empty, leaving hints as the only way to express some intent.
- Old browsers that do not know the field ignore it. To carry the same intent on older browsers, pair hints with `authenticatorSelection.authenticatorAttachment` (`platform` or `cross-platform`).

```js
const publicKey = {
  ...optionsFromServer,
  hints: ["client-device", "hybrid"], // built-in authenticator, then phone
};
await navigator.credentials.get({ publicKey });
```

The baseline Spring Security 7.2.1 options builders have no `hints` field. To use hints, add `hints` to the server-provided options object in the frontend, or host your own options endpoint.

### 2.5 Related Origin Requests — one passkey across several domains

By default WebAuthn uses the calling origin's effective domain as the RP ID. To share one passkey across `www.example.com` and `login.example.com`, you previously had to set the parent domain (`example.com`) as the RP ID and let every subdomain share it. Level 3's **Related Origin Requests** instead lets you serve a small JSON file on the RP ID domain that lists the other origins explicitly.

`https://example.com/.well-known/webauthn`:

```json
{
  "origins": [
    "https://app.example.com",
    "https://login.example.com"
  ]
}
```

- The client must fetch `https://<rpId>/.well-known/webauthn` **over HTTPS, without credentials or a referrer**, and after redirects the response must be 200, `Content-Type: application/json`, and a JSON object with an `origins` array of strings. Otherwise it throws a `SecurityError`.
- Client policy may cap the number of registrable domain labels (`maxLabels`). If a client does not support Related Origin Requests, a request whose RP ID differs from the calling origin fails with `SecurityError`.
- The server still has to verify `origin` against an **exact allowlist**. In Spring Security, list those origins in `webAuthn((webAuthn) -> webAuthn.allowedOrigins("https://app.example.com", "https://login.example.com"))`. Treat `/.well-known/webauthn` as a change-controlled file and keep it no wider than necessary.

## 3. BE/BS flags and `signCount` — designing a clone-detection policy

### 3.1 Authenticator data and its flag bits

The `authenticatorData` in an assertion response is a binary structure of at least 37 bytes.

| Field | Length | Content |
|---|---|---|
| `rpIdHash` | 32 bytes | SHA-256 of the RP ID the credential is scoped to |
| `flags` | 1 byte | Bit table below |
| `signCount` | 4 bytes | Signature counter, 32-bit unsigned big-endian |
| `attestedCredentialData` | variable | Only at registration, when `AT` (bit 6) is 1 |
| `extensions` | variable | Only when `ED` (bit 7) is 1 |

`flags` bits (bit 0 is the least significant bit):

| Bit | Name | Meaning |
|---|---|---|
| 0 | UP | User Present (touch, biometric confirmation, etc.). Required for authentication |
| 1 | RFU1 | Reserved |
| 2 | UV | User Verified locally by the authenticator (biometric or PIN) |
| 3 | BE | **Backup Eligibility** — whether this credential may be backed up or synced |
| 4 | BS | **Backup State** — whether it is currently backed up |
| 5 | RFU2 | Reserved |
| 6 | AT | Attested credential data included (registration) |
| 7 | ED | Extension data included |

UP and UV are different. UP means a person touched the authenticator; UV means the authenticator verified the user with a PIN or biometric. As OWASP stresses, if you neither request UV nor check the UV bit, the passkey is only a single possession factor (UP). WebAuthn Level 3 keeps the authenticator data layout while assigning BE and BS as standard flag bits.

### 3.2 BE/BS combinations and transitions — an immutable flag and a mutable state

The spec allows three of the four possible combinations.

| BE | BS | Meaning | What the RP should do |
|---|---|---|---|
| 0 | 0 | Single-device credential (device-bound) | Losing the device loses the credential. Prompt users to add another authenticator and prepare recovery |
| 0 | 1 | **Not allowed** | Tampering or bug signal. Fail the authentication |
| 1 | 0 | Multi-device (backup eligible) but not currently backed up | Informational |
| 1 | 1 | Multi-device and currently backed up | Better for availability and recovery. May offer to drop the password |

The key rule: **BE is fixed when the credential is created and MUST NOT change**. BS changes normally as the user toggles backup or the backup service has trouble.

- **BE 0→1 transition**: an immutable value changed, so this is a strong tampering or clone signal. Treat the credential as untrusted and investigate or force re-enrollment.
- **BS 0→1**: the credential is now resilient to device loss. The spec says the RP may prompt to upgrade account security (for example, remove the password).
- **BS 1→0**: backup was turned off or the backup service is failing. The spec says the RP SHOULD guide the user to validate their other factors and, if there are none, to add another authenticator.

WebAuthn4J throws `BadBackupEligibleFlagException` when the BE value presented at authentication differs from the stored value, and rejects the `BE=0, BS=1` combination at registration and authentication with `IllegalBackupStateException`. These checks are on by default.

### 3.3 `signCount` — never reject unconditionally on synced passkeys

`signCount` exists as a secondary clone-detection signal. The spec's rules are:

- Authenticators that do not implement a counter always send `signCount` 0.
- The RP stores the last verified value; **if either value is non-zero and the new value is less than or equal to the stored one**, it is a signal of a clone, a malfunction, or out-of-order processing.
- The spec calls clone detection "a signal, not proof". Whether the RP updates the counter, fails the ceremony, or does something else is **RP-specific policy**.
- Synced credentials are used from multiple authenticator instances, so their counters may not be strictly monotonic. OWASP recommends not automatically locking out every user on a counter anomaly, and evaluating it together with other account-risk signals.

So split the policy by BE.

| Stored counter | New counter | BE | Interpretation | Policy |
|---|---|---|---|---|
| 0 | 0 | any | Counter-less authenticator, or a synced passkey's 0/0 | Normal. Skip the counter check |
| S | > S | any | Normal increase | Normal. Update the stored value |
| S (>0) | ≤ S or 0 | 1 | Sync, restore, or multi-device use can be non-monotonic | **Do not reject.** Log as an informational event and feed risk scoring only |
| S (>0) | ≤ S (non-zero) | 0 | Possible clone, malfunction, or out-of-order responses | Record a risk event. Policy may require reauthentication, notify, or temporarily restrict |
| 0 | 0 | 0 | A security key without a counter | Normal |
| — | BE 0→1 transition | — | Immutable flag tampering | Strong clone signal. Stop trusting the credential and investigate |

```java
enum CounterDecision { OK, UPDATE, ANOMALY }

CounterDecision checkCounter(long stored, long presented, boolean backupEligible) {
    if (presented == 0 && stored == 0) {
        return CounterDecision.OK; // counter-less authenticator or synced passkey 0/0
    }
    if (presented > stored) {
        return CounterDecision.UPDATE;
    }
    if (backupEligible) {
        // BE=1: non-monotonic values can be normal with sync, restore, or multiple devices
        return CounterDecision.OK; // do not reject; log it as a signal only
    }
    // BE=0 with a stored counter, yet the new value fell or stayed equal
    return CounterDecision.ANOMALY;
}
```

Out-of-order processing is a common cause. Two assertions for the same credential arrive almost together and the later one is processed first, so the counter looks lower. Serialize processing per credential, or if an anomaly appears, evaluate it with recent authentication history instead of locking the account.

### 3.4 How Spring Security 7.2.1 and WebAuthn4J behave by default, and where to hook

Knowing the baseline exactly tells you where to change the policy.

- Spring Security's `Webauthn4JRelyingPartyOperations` uses `WebAuthnManager.createNonStrictWebAuthnManager()` by default. Here "non-strict" means **lenient attestation verification**; counter checking is strict.
- WebAuthn4J's `AuthenticationDataVerifier` checks `presentedSignCount > 0 || storedSignCount > 0`, and when the new value is less than or equal to the stored one the default handler (`DefaultCoreMaliciousCounterValueHandler`) throws `MaliciousCounterValueException` and **fails authentication**. So the default rejects even the "BE=1, non-monotonic" row above. Synced passkeys that always send 0 hit the 0/0 case and pass.
- For a softer policy, replace the verifier on the `WebAuthnManager`: install a non-throwing handler with `manager.getAuthenticationDataVerifier().setMaliciousCounterValueHandler(...)`, then pass that manager to `Webauthn4JRelyingPartyOperations#setWebAuthnManager(...)`.
- Also note: in 7.2.1, `authenticate()` persists only **`lastUsed` and `signatureCount`** after a successful authentication. WebAuthn4J updates BS and UV initialization internally, but Spring Security does not write those values back. If you use BS transitions (1→0, 0→1) in policy, wrap `WebAuthnRelyingPartyOperations` in a decorator that reads the `flags` byte (byte index 32) from `request.getResponse().getAuthenticatorData()`, extracts BE and BS, and stores/compares them yourself.

```java
WebAuthnManager manager = WebAuthnManager.createNonStrictWebAuthnManager();
manager.getAuthenticationDataVerifier().setMaliciousCounterValueHandler((authenticationObject) -> {
    long stored = authenticationObject.getAuthenticator().getCounter();
    long presented = authenticationObject.getAuthenticatorData().getSignCount();
    // Apply policy together with BE/BS. Here we only log and let it pass.
    log.warn("non-increasing signCount stored={} presented={}", stored, presented);
});

Webauthn4JRelyingPartyOperations operations = new Webauthn4JRelyingPartyOperations(
        userEntities, userCredentials, rpEntity, allowedOrigins);
operations.setWebAuthnManager(manager);
```

## 4. Spring Security 7 `spring-security-webauthn` in practice, and three traps

### 4.1 Baseline versions and dependencies

Versions verified on 22 December 2026:

| Component | Version | Date | Notes |
|---|---|---|---|
| WebAuthn | Level 3 (W3C Recommendation) | 2026-08-25 | No substantive changes since the 2026-05-26 CR |
| Spring Boot | `4.2.1` | 2026-12-18 | Manages Spring Security 7.2.1 and Framework 7.1.1 |
| Spring Security | `7.2.1` | 2026-12-18 | Ships the `spring-security-webauthn` artifact |
| WebAuthn4J | `0.31.11.RELEASE` | 2026-10-02 | Managed by Spring Security 7.2.1 |
| WebAuthn4J latest | `0.32.1.RELEASE` | 2026-11-30 | Override explicitly and test if you need it |

Since Spring Security 7.0, WebAuthn classes moved from `spring-security-web` into the separate `spring-security-webauthn` module (the package stays `org.springframework.security.web.webauthn.*`). Add the dependency:

```xml
<dependency>
  <groupId>org.springframework.security</groupId>
  <artifactId>spring-security-webauthn</artifactId>
</dependency>
```

Spring Boot has **no** auto-configuration properties for WebAuthn (`spring.security.webauthn.*`). The 4.2.1 auto-configuration metadata contains zero webauthn keys. Configuration is Java DSL and beans only, and a `UserDetailsService` bean is required (startup fails with `Missing UserDetailsService Bean` without one).

### 4.2 Minimal configuration — Java DSL and six default endpoints

```java
@Bean
SecurityFilterChain filterChain(HttpSecurity http) {
    http
        .authorizeHttpRequests((authorize) -> authorize
            .requestMatchers("/login", "/webauthn/authenticate/options", "/login/webauthn").permitAll()
            .requestMatchers("/webauthn/register/**").authenticated()
            .anyRequest().authenticated())
        .formLogin(withDefaults())
        .webAuthn((webAuthn) -> webAuthn
            .rpId("example.com")
            .rpName("Example")
            .allowedOrigins("https://example.com", "https://app.example.com"));
    return http.build();
}

@Bean
UserDetailsService userDetailsService(UserRepository users) {
    return (username) -> users.findByEmail(username)
        .map((user) -> User.withUsername(user.getEmail())
            .password(user.getPasswordHash())
            .roles("USER")
            .build())
        .orElseThrow(() -> new UsernameNotFoundException(username));
}
```

The `webAuthn(...)` DSL registers six default endpoints.

| Method and path | Filter | What it does |
|---|---|---|
| `POST /webauthn/register/options` | `PublicKeyCredentialCreationOptionsFilter` | Creates registration options for the signed-in user. The challenge is stored in `HttpSession` by default |
| `POST /webauthn/register` | `WebAuthnRegistrationFilter` | Verifies attestation and saves the credential |
| `DELETE /webauthn/register/{id}` | `WebAuthnRegistrationFilter` | Checks ownership (`CredentialRecordOwnerAuthorizationManager`) and deletes |
| `POST /webauthn/authenticate/options` | `PublicKeyCredentialRequestOptionsFilter` | Creates authentication options (challenge, `allowCredentials`) |
| `POST /login/webauthn` | `WebAuthnAuthenticationFilter` | Verifies the assertion. Success returns `{"authenticated": true, "redirectUrl": "/"}` |
| `GET /webauthn/register` | `DefaultWebAuthnRegistrationPageGeneratingFilter` | Default registration management page. Disable with `disableDefaultRegistrationPage(true)` |

Default creation options are `userVerification: preferred`, `residentKey: required` (discoverable credentials), `attestation: none`, `pubKeyCredParams` of EdDSA (`-8`), ES256 (`-7`), and RS256 (`-257`), a 5-minute `timeout`, and `extensions.credProps: true`. Registration and authentication flow like this.

```mermaid
sequenceDiagram
  participant B as Browser
  participant S as Spring Security filters
  participant W as WebAuthn4J
  participant DB as JDBC repositories
  B->>S: POST /webauthn/register/options
  S->>W: Create registration options
  W-->>B: challenge rpId pubKeyCredParams
  B->>S: POST /webauthn/register attestationObject
  S->>W: Verify challenge origin rpIdHash UP UV
  W->>DB: Save user_entities user_credentials
  B->>S: POST /webauthn/authenticate/options
  S-->>B: challenge allowCredentials
  B->>S: POST /login/webauthn assertion
  S->>W: Verify signature signCount BE BS
  W->>DB: Update signature_count last_used
  S-->>B: 200 authenticated true plus FACTOR_WEBAUTHN
```

On success, `WebAuthnAuthenticationProvider` adds `FactorGrantedAuthority.WEBAUTHN_AUTHORITY` (`FACTOR_WEBAUTHN`) to the user's authorities. Use it to protect passkey-only paths or require step-up.

```java
.authorizeHttpRequests((authorize) -> authorize
    .requestMatchers("/admin/security/**")
        .hasAuthority(FactorGrantedAuthority.WEBAUTHN_AUTHORITY)
    .anyRequest().authenticated())
```

`WebAuthnConfigurer` wires a default entry point that sends authenticated-but-not-passkey requests to `/login` instead of returning 403, guiding password users through passkey authentication.

### 4.3 Trap 1: the default repositories are in-memory — credentials vanish on restart

With only `webAuthn(...)` configured, Spring Security creates `MapPublicKeyCredentialUserEntityRepository` and `MapUserCredentialRepository`. Startup is clean and there is no warning log, but **every restart wipes all registered credentials**. A single deploy forces users to re-enroll, and the trap rarely shows in tests — it hits on the first production deployment.

Register the two JDBC repository beans.

```java
@Bean
PublicKeyCredentialUserEntityRepository userEntities(JdbcOperations jdbc) {
    return new JdbcPublicKeyCredentialUserEntityRepository(jdbc);
}

@Bean
UserCredentialRepository userCredentials(JdbcOperations jdbc) {
    return new JdbcUserCredentialRepository(jdbc);
}
```

The schema DDL ships inside the `spring-security-web` artifact: `org/springframework/security/user-credentials-schema-postgres.sql` for PostgreSQL, `user-credentials-schema.sql` for the generic version, and `user-entities-schema.sql` for user entities. There are two tables, `user_entities` and `user_credentials`. The PostgreSQL DDL is below.

```sql
create table user_entities (
    id           varchar(1000) not null,
    name         varchar(100)  not null,
    display_name varchar(200),
    primary key (id)
);

create table user_credentials (
    credential_id                varchar(1000) not null,
    user_entity_user_id          varchar(1000) not null,
    public_key                   bytea         not null,
    signature_count              bigint,
    uv_initialized               boolean,
    backup_eligible              boolean       not null,
    backup_state                 boolean       not null,
    authenticator_transports     varchar(1000),
    public_key_credential_type   varchar(100),
    attestation_object           bytea,
    attestation_client_data_json bytea,
    created                      timestamp,
    last_used                    timestamp,
    label                        varchar(1000) not null,
    primary key (credential_id)
);

-- findByUserId queries by user_entity_user_id, and the stock DDL has no index
create index idx_user_credentials_user on user_credentials (user_entity_user_id);
```

A few practical notes. `JdbcUserCredentialRepository.save()` tries an `UPDATE` first and inserts when it updates zero rows (not an atomic upsert, so a rare concurrent registration can fail on the primary key). The stock DDL has no index on `user_entity_user_id`, so per-account credential lookups become full scans — add the index above. Since `credential_id` is a `varchar(1000)` primary key, some databases may hit index key length limits; check the constraint on your database before shipping the stock DDL as-is, or implement `UserCredentialRepository` yourself with a hashed key or a `BYTEA` primary key.

### 4.4 Trap 2: defining a `WebAuthnRelyingPartyOperations` bean silently ignores the DSL's rpId, rpName, and allowedOrigins

`WebAuthnConfigurer` first looks for a bean of type `WebAuthnRelyingPartyOperations`; if one exists it **uses that bean as-is** and does not build a new instance from the `rpId`, `rpName`, and `allowedOrigins` in the DSL. If you define the bean to customize behavior (for example UV required or a counter policy), pass those settings into the bean yourself.

```java
@Bean
WebAuthnRelyingPartyOperations relyingPartyOperations(
        PublicKeyCredentialUserEntityRepository userEntities,
        UserCredentialRepository userCredentials) {
    // Caution: when this bean exists, webAuthn((w) -> w.rpId(...).allowedOrigins(...)) is ignored
    PublicKeyCredentialRpEntity rp = PublicKeyCredentialRpEntity.builder()
            .id("example.com")
            .name("Example")
            .build();
    return new Webauthn4JRelyingPartyOperations(
            userEntities, userCredentials, rp,
            Set.of("https://example.com", "https://app.example.com"));
}
```

Use the DSL alone and the defaults above apply; define the bean and those three values quietly disappear. Keep a test that checks the actual response's `rp.id` and origin verification before deploying.

### 4.5 Trap 3: the defaults create a security gap — UV preferred, residentKey required, attestation none

The defaults are tuned so a demo works out of the box. Where they differ from production policy:

- **`userVerification: preferred`**: the RP prefers UV but does not fail without it. The server does **not check the UV bit**, so the passkey is a single possession factor. To claim MFA or AAL2, set `required` and verify the UV bit.
- **`residentKey: required`**: requires discoverable credentials, which makes usernameless login and Conditional UI work. You can change it to `discouraged` or `preferred`, but then you need a flow that populates `allowCredentials`.
- **`attestation: none`**: right for most public services (OWASP also advises minimizing attestation unless a documented regulatory or enterprise requirement applies). If an enterprise or admin path must restrict authenticator models, handle that as separate policy.
- **`pubKeyCredParams`**: defaults to EdDSA, ES256, RS256. OWASP's Passkey Security Cheat Sheet (December 2026) recommends recording the signing algorithm per credential, keeping `pubKeyCredParams` configurable and ordered by preference, offering ML-DSA (COSE `-48`, `-49`, `-50`) first where the client, authenticator, and verifier support it, preferring ES384 (`-35`) for classical credentials, and putting EdDSA (`-8`) on a retirement schedule. Algorithm policy applies only to new registrations, so record the stored algorithm per credential to decide replacements.

The DSL has no method to change `userVerification`. The recommended path is the option customizers on `Webauthn4JRelyingPartyOperations`.

```java
Webauthn4JRelyingPartyOperations operations = new Webauthn4JRelyingPartyOperations(
        userEntities, userCredentials, rp, allowedOrigins);

operations.setCustomizeCreationOptions((options) -> options
        .authenticatorSelection(AuthenticatorSelectionCriteria.builder()
                .residentKey(ResidentKeyRequirement.REQUIRED)
                .userVerification(UserVerificationRequirement.REQUIRED)
                .build())
        .attestation(AttestationConveyancePreference.NONE));

operations.setCustomizeRequestOptions((options) -> options
        .userVerification(UserVerificationRequirement.REQUIRED));
```

Register this instance as the `WebAuthnRelyingPartyOperations` bean and trap 4.4 applies too: pass rp and origins directly into the constructor, and do not rely on the DSL's `rpId` or `allowedOrigins`.

One more: promoting a passkey right after password login via Conditional Create is allowed by the spec to set **both** `requireUserPresence` and `requireUserVerification` to false when `mediation: "conditional"`. But Spring Security 7.2.1's `Webauthn4JRelyingPartyOperations` hardcodes `userPresenceRequired = true` for registration verification. Implementing conditional create requires a custom `WebAuthnRelyingPartyOperations` that controls that `RegistrationParameters` flag itself.

### 4.6 The Jackson 3 and Safari security-key trap, fixed in 7.0.4

Spring Boot 4 defaults to Jackson 3. In Spring Security 7.0.0 through 7.0.3, passkey authentication with a FIDO2 security key failed in Safari (#18643, reported 2026-02-05, closed 2026-03-16). When authenticating with a security key, Safari includes an unsolicited `appid` extension result in `getClientExtensionResults()`. With Jackson 3's `DeserializationFeature.FAIL_ON_TRAILING_TOKENS` enabled, the `AuthenticationExtensionsClientOutputsDeserializer` of the time skipped the unknown extension but could not handle the trailing tokens, so deserialization failed.

7.0.4 added `parser.skipChildren()` to that deserializer (not present in 7.0.3), and 7.2.1 includes the fix. The same 7.0.4 also brought a Jackson mixin for `WebAuthnAuthentication` (#18878), needed to serialize the passkey authentication object when using Spring Authorization Server with `JdbcOAuth2AuthorizationService`. If you ship passkeys, run 7.0.4 or later (baseline 7.2.1) and keep a real Safari + YubiKey-style authentication test.

## 5. Conditional UI, credential management, and safe account recovery

### 5.1 Conditional UI — sign in from autofill

Conditional UI surfaces passkeys in the browser's autofill list when the username field gains focus. Users don't have to press a "sign in with a passkey" button, and the password field keeps working alongside it. The server verification policy is the same authentication ceremony.

```html
<form method="post" action="/login">
  <label for="username">Email</label>
  <input id="username" name="username" type="text"
         autocomplete="username webauthn" autofocus>
  <button type="submit">Sign in</button>
</form>
```

```js
async function startConditionalPasskeyLogin() {
  const caps = (await PublicKeyCredential.getClientCapabilities?.()) ?? {};
  if (!caps.conditionalGet) return; // unsupported: show the regular passkey button only

  const options = await fetch("/webauthn/authenticate/options", {
    method: "POST",
    headers: { "X-CSRF-TOKEN": csrfToken },
  }).then((res) => res.json());

  const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options);
  const controller = new AbortController();

  try {
    const credential = await navigator.credentials.get({
      publicKey,
      mediation: "conditional",
      signal: controller.signal,
    });
    await fetch("/login/webauthn", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-TOKEN": csrfToken },
      body: JSON.stringify(credential.toJSON()),
    });
  } catch (err) {
    if (err.name !== "AbortError") console.error(err);
  }
}
```

- `parseRequestOptionsFromJSON`, `parseCreationOptionsFromJSON`, and `toJSON` are Level 3 JSON methods. On browsers without them, base64url-decode `challenge`, `allowCredentials[].id`, and `user.id` manually and base64url-encode the response.
- When the user leaves the login page or moves to another flow, abort the conditional request with `AbortController#abort()`.
- Usernameless login requires discoverable credentials (`residentKey: required`, empty `allowCredentials`). In an account-first flow, send only that account's credential IDs in `allowCredentials`, and use generic responses and consistent timing so account existence does not leak.
- Conditional UI is, exactly as spelled out, "another way to start the same authentication ceremony". Do not attach a separate verification policy to it.

### 5.2 Credential management — add, remove, rename

Enrolling a passkey is a sensitive account change. OWASP says to design credential management with the same care as authentication.

| Action | Control |
|---|---|
| List | Show the user-chosen label, creation date, last-used date, transports (internal, hybrid, usb, nfc), BE/BS, and algorithm. **Never expose the raw credential ID or user handle in the UI, URLs, or logs** |
| Add | Require recent reauthentication (a fresh login or a passkey assertion just now) — a long-lived session cookie is not enough. Verify the CSRF token, and bind the new credential only to the account in the server-side session (never trust a client-supplied account identifier) |
| Remove | Require ownership and recent reauthentication, and revoke immediately on the server. If this is the **last** credential, warn and guide the user to issue recovery codes or add another authenticator first |
| Rename | Ownership check and an audit record |
| Notify | Notify the user of additions, removals, renames, and recovery over an existing trusted channel (in-app, email, push). For external webhook notifications, follow the signature, SSRF, and retry rules in [Webhook Design in Practice](/en/posts/webhook-design/) |
| Signals | Call `signalAllAcceptedCredentials` after deletion, `signalUnknownCredential` after a failed login, `signalCurrentUserDetails` after a rename |

Putting existing credential IDs into `excludeCredentials` discourages duplicate enrollment on the same authenticator, but the server must still enforce credential-ID uniqueness separately. If the same credential ID ever appears on another account, treat it as an error to investigate.

### 5.3 Safe account recovery — your weakest path sets your security

Even with passkeys everywhere, if a forgotten-password email link still brings an account back, an attacker walks through that door. OWASP and NIST SP 800-63B-4 say to design recovery like this:

- Recover with **another registered passkey** if one exists (the strongest path).
- Issue **single-use recovery codes** stored separately and securely. Store hashes, use each once, and let users regenerate.
- With nothing left, use a high-assurance **human-reviewed identity process** appropriate to the risk, with delays, extra checks, and notifications over a trusted channel.
- **Do not silently fall back to SMS/OTP on a failed passkey.** NIST SP 800-63B-4 §3.2.5 considers manually entered OTP and out-of-band codes not phishing-resistant. If a fallback is truly required, make it a deliberate, logged, documented path rather than default error handling, and block it for high-risk accounts (MFA downgrade attacks).
- After recovery, rotate the session, review or revoke existing credentials if there is suspicion, and notify the user. Consider a delay or extra verification for high-impact actions right after recovery.
- Apply rate limits, risk scoring, and extra review to recovery attempts ([API Rate Limiting in Practice](/en/posts/api-rate-limiting-design/) has the tiered key and bucket design you need).

```mermaid
flowchart TD
  A["Passkey login fails"] --> B{"Another registered<br/>passkey exists"}
  B -->|"Yes"| C["Retry with the other passkey<br/>rotate session and notify"]
  B -->|"No"| D{"Single-use recovery<br/>code available"}
  D -->|"Yes"| E["Verify and consume one code<br/>review remaining credentials"]
  D -->|"No"| F["Human-reviewed identity check<br/>delay and trusted-channel notice"]
  F --> G["Require a new passkey after login<br/>rotate sessions and credentials"]
  C --> H["No automatic SMS or OTP fallback<br/>any fallback is explicit and logged"]
  E --> H
  G --> H
```

Generate recovery codes from at least 80 bits of randomness, store them with a slow hash, and verify and consume in one transaction.

```java
String issueRecoveryCode(Long accountId) {
    byte[] raw = new byte[10];                 // 80 bits
    secureRandom.nextBytes(raw);
    String code = Base64.getUrlEncoder().withoutPadding().encodeToString(raw);
    String hash = passwordEncoder.encode(code); // slow hash such as Argon2id
    recoveryCodeRepository.save(new RecoveryCode(accountId, hash, Instant.now(), null));
    return code; // show once in the response; never store plaintext in DB or logs
}

boolean consumeRecoveryCode(Long accountId, String code) {
    // Lock with SELECT ... FOR UPDATE and verify/update only where used_at IS NULL
    List<RecoveryCode> codes = recoveryCodeRepository.findUnusedForUpdate(accountId);
    for (RecoveryCode candidate : codes) {
        if (passwordEncoder.matches(code, candidate.hash())) {
            recoveryCodeRepository.markUsed(candidate.id(), Instant.now());
            return true; // invalidate all remaining codes when regenerating
        }
    }
    return false;
}
```

## 6. Rollout and migration, audit logging, and a pre-deployment checklist

### 6.1 Phased rollout

Rather than removing passwords in one shot, split the rollout so users and operations can adapt.

1. **Phase 0 — design**: pick the RP ID (narrowest stable domain), the exact origin allowlist, HTTPS and HSTS, native app association files (`assetlinks.json`, `apple-app-site-association`), and `/.well-known/webauthn` if needed, and put them under change control.
2. **Phase 1 — password plus passkey enrollment**: signed-in users add a passkey from credential management (UV required, recent reauthentication). Prompt a second passkey right after the first, and when `BS` flips 0→1, offer the password-removal upgrade.
3. **Phase 2 — passkey login**: expose Conditional UI and a passkey button. Protect sensitive paths (admin, payments) with the `FACTOR_WEBAUTHN` authority to require passkey step-up. Keep password login running.
4. **Phase 3 — password removal (optional)**: start with users who already have recovery codes and multiple passkeys. Leaving email or SMS fallbacks in place would defeat phase 3, so retire them together.

### 6.2 Audit logging — what to keep and what never to log

Log enough to investigate failed logins and recovery attempts, but no secrets.

| Event to log | Example fields |
|---|---|
| Enrollment, removal, rename | Time, account ID, credential label, transports, BE/BS, algorithm, request source (IP/UA per policy) |
| Authentication success/failure | Result, generic reason code, account ID when verified, credential label |
| Counter or BE anomaly | Stored and presented `signCount`, BE/BS, action taken |
| Signals calls | Method called and outcome (client log) |
| Recovery | Attempt, success or failure, route used, whether notification was sent |

**Never log**: the challenge value, raw `attestationObject`, `clientDataJSON`, `signature`, or `authenticatorData`, session IDs, raw credential IDs or user handles beyond need, or recovery codes and passwords in plaintext.

### 6.3 Pre-deployment checklist

- [ ] One RP ID, used identically at registration and authentication. Origins verified against an exact allowlist, never derived from request headers.
- [ ] HTTPS and HSTS enabled; native app association files under the same change control as the origin allowlist.
- [ ] Challenges from a CSPRNG, at least 16 bytes, single-use, expiring, bound to ceremony type, session/account, RP ID, and UV policy.
- [ ] Server verifies `webauthn.create`/`webauthn.get` type, challenge, origin, RP ID hash, UP, UV when required, user handle match, signature, and allowed algorithm.
- [ ] Credentials stored only after every check passes and bound to the account from the server-side session. Credential-ID uniqueness enforced.
- [ ] Both JDBC repository beans registered (escaping the in-memory defaults), with DDL and the `user_entity_user_id` index in migrations.
- [ ] If a `WebAuthnRelyingPartyOperations` bean is defined, rpId, rpName, and allowedOrigins are passed into it directly (DSL values are ignored).
- [ ] AAL2+ paths set `userVerification: required` and verify the UV bit. Sensitive paths protected by `FACTOR_WEBAUTHN`.
- [ ] `signCount` policy: non-monotonic values on BE=1 are not rejected; BE=0 with stored > 0 and a decrease is logged and handled by policy; BE 0→1 is treated as tampering.
- [ ] Spring Security at 7.0.4 or later (baseline 7.2.1). Safari + FIDO2 security key authentication in tests.
- [ ] Multiple passkeys encouraged; removing the last credential blocked or preceded by recovery-code issuance.
- [ ] No automatic SMS/OTP fallback when a passkey fails. Recovery order: another passkey → single-use recovery code → reviewed identity check.
- [ ] Recent reauthentication, trusted-channel notification, and structured audit logs on credential add, remove, and recovery.
- [ ] Raw credential IDs hidden in the list; challenges, signatures, and session IDs never logged.
- [ ] Failure responses generic so account and credential existence do not leak, with rate limits applied ([RFC 9457 Problem Details design](/en/posts/spring-boot-error-handling-problem-details/) helps shape the error format).
- [ ] Test registration, authentication, removal, and recovery across the browser and platform matrix (Safari with iCloud Keychain, Chrome/Android with Google Password Manager, Windows Hello, YubiKey, hybrid phone) using the Testcontainers and MockMvc patterns from [Spring Boot testing strategy](/en/posts/spring-boot-testing-strategy/).
- [ ] Signals API called after feature detection, with server-side credential revocation happening first.

---

Passkeys are a stronger authenticator than passwords, but what makes them safe in production are decisions outside the protocol: which paths allow synced versus device-bound passkeys, whether `signCount` and BE/BS are signals or policy, whether you avoided Spring Security's in-memory defaults and silently ignored DSL settings, and whether recovery is as strong as login. WebAuthn Level 3's Signals API and `getClientCapabilities()` give you tools to keep authenticators and servers in sync, and Spring Security 7.2.1 ships JDBC repositories and `FACTOR_WEBAUTHN` out of the box. What remains is replacing defaults with your policy and building a safe way back in when a user loses a passkey. For what happens after login, see [OAuth 2.0 and OIDC in Practice](/en/posts/oauth2-oidc-pkce-bff-design/), [JWT Authentication and Refresh Token Rotation in Practice](/en/posts/jwt-refresh-token-design/), and [Authorization Design: RBAC, ABAC, and ReBAC](/en/posts/authorization-rbac-abac-rebac-design/).
