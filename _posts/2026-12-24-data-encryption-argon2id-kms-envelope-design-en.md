---
layout: post
title: "Password Hashing & Data Encryption in Production — Argon2id, Envelope Encryption, KMS Rotation & Blind Index"
summary: "OWASP minimums, RFC 9106, the Spring Security 7 Argon2 default trap, AES-256-GCM envelope encryption, KMS rotation myths, and Blind Index in practice."
image: /img/og/data-encryption-argon2id-kms-envelope-design-en.png
image_alt: "Password Hashing & Data Encryption in Production — Argon2id, Envelope Encryption, KMS Rotation & Blind Index"
category: Dev
lang: en
ref: data-encryption-argon2id-kms-envelope-design
permalink: /en/posts/data-encryption-argon2id-kms-envelope-design/
---

<dl class="facts">
  <div><dt>OWASP min</dt><dd class="long">19 MiB</dd></div>
  <div><dt>Spring default</dt><dd class="long">16 MiB</dd></div>
  <div><dt>KMS rotation</dt><dd class="long">365 d</dd></div>
  <div><dt>AES-GCM</dt><dd class="long">96-bit</dd></div>
</dl>

Protecting passwords and protecting personal data are both called "encryption," but the **algorithms, key management, and failure modes are completely different**. A password never needs to be recovered, so you store a one-way, memory-hard hash such as Argon2id. Personal data that you have to show again — names, phone numbers, addresses — is stored with reversible symmetric encryption that only works with a key. Mixing the two produces the classic mistakes: storing passwords in a decryptable form, or hashing a personal data field that has to support lookups.

As of December 2026 the reference documents are clear. **OWASP's Password Storage Cheat Sheet** and **RFC 9106 (Argon2)** govern password hashing, **NIST SP 800-38D (AES-GCM)** governs symmetric encryption, and the **AWS KMS key rotation documentation** governs key management. The trap is trusting framework defaults to match those numbers. Spring Security 7's `Argon2PasswordEncoder.defaultsForSpringSecurity_v5_8()` uses 16 MiB of memory, which is **below the OWASP minimum of 19 MiB**. AWS KMS automatic rotation only changes key material; it **does not re-encrypt existing data keys or data**.

This article covers six groups of decisions you need to settle before production.

1. Hashing vs encryption, and the threat model
2. Argon2id parameters and a Spring Security 7 `PasswordEncoder` setup
3. AES-256-GCM envelope encryption, AAD binding, and a PostgreSQL schema
4. How AWS KMS rotation really works, plus re-wrapping and full re-encryption
5. Blind Index for exact-match lookups: normalization, truncation, key rotation
6. Operations, incident responses, a checklist, and related posts

## 1. Password Hashing and Data Encryption Are Different Problems

### 1.1 Hashes Are One-Way; Encryption Needs a Key to Reverse

The goal of password storage is to confirm that an entered password matches without ever knowing the original. Verification hashes the input with the same scheme and compares. The original value must not be recoverable; if it is, that is a vulnerability in itself. OWASP is explicit that passwords should not be stored with reversible encryption; the only exception is the rare case where the application must hand the actual password to another system (for example, an external system that only supports OIDC-style programmatic access is preferred, but legacy endpoints may need the plaintext).

Data encryption has the opposite goal: an authorized application must be able to read the value again, while someone holding a database dump or backup must not. Decryption is a normal operation here, so the design question is where the key lives, how it rotates, and how much is exposed if the application itself is compromised.

| Aspect | Password hashing | Data encryption |
|---|---|---|
| Goal | Verify a match without the original | Read the original again |
| Algorithm | Argon2id, scrypt, bcrypt, PBKDF2 | AES-256-GCM (AEAD) |
| Key / salt | Random salt per user; parameters in hash | KMS KEK + per-row or per-subject DEK |
| If leaked | Offline cracking cost buys time | Unreadable without the key |
| Rotation | Re-hash at next login | Rewrap KEK, full re-encrypt if needed |
| Lookup | Impossible by design | Exact match only via Blind Index |

### 1.2 Start From the Threat Model

Encryption design depends on what you are defending against. The same AES-256-GCM protects very different things depending on where the key sits.

- **Database dump or backup leak**: SQL injection, a shared snapshot, a lost backup tape. Hashing and envelope encryption address this directly.
- **Application server compromise**: environment variables, process memory, and config files are readable. With KMS the KEK does not leave the service, but **the running application is allowed to decrypt**, so an attacker in the process can read data at that moment. Narrow the blast radius with per-tenant or per-subject keys and design KMS permissions and CloudTrail auditing together.
- **Insiders (DBAs, operators)**: someone with database access but no KMS permission sees only ciphertext. Conversely, broad `kms:Decrypt` permission lets an insider decrypt too.
- **Physical disk or storage theft**: TDE and disk encryption stop this, but they do not stop an application-layer breach or SQL injection. Do not treat database-level encryption as the end of the job.

### 1.3 A Flow for Choosing the Protection

```mermaid
flowchart TB
  D["Value to store"] --> Q1{"Need to read<br/>it back?"}
  Q1 -->|"No · password"| H["Argon2id<br/>one-way hash"]
  Q1 -->|"Yes · personal data"| E["AES-256-GCM<br/>envelope encryption"]
  E --> Q2{"Exact-match<br/>lookup?"}
  Q2 -->|"Yes"| B["Blind Index<br/>HMAC-SHA-256 · separate key"]
  Q2 -->|"No"| N["Store ciphertext only<br/>decrypt then process"]
  B --> R["Decrypt candidate<br/>normalize and re-verify"]
```

## 2. Password Hashing — Argon2id and Spring Security 7

### 2.1 Argon2id Parameters Against OWASP and RFC 9106

Argon2 won the 2015 Password Hashing Competition, and Argon2id is the variant that balances side-channel and GPU attacks. It has three parameters: memory `m` (KiB), passes `t`, and parallelism `p`. Increasing `p` does not multiply memory or act like an iteration count, so tune against the memory and time your servers can afford. OWASP suggests aiming for under one second per hash.

OWASP's Password Storage Cheat Sheet lists these minimum Argon2id configurations. All five give equivalent defense strength; they trade CPU against RAM.

| Memory m | Passes t | Parallelism p | Notes |
|---|---|---|---|
| 47,104 KiB (46 MiB) | 1 | 1 | Do not use with Argon2i |
| 19,456 KiB (19 MiB) | 2 | 1 | Do not use with Argon2i · default recommendation |
| 12,288 KiB (12 MiB) | 3 | 1 | Slightly more CPU-heavy |
| 9,216 KiB (9 MiB) | 4 | 1 | |
| 7,168 KiB (7 MiB) | 5 | 1 | Smallest memory footprint |

RFC 9106 §4 recommends heavier settings: the first choice is `m=2^21` (2 GiB), `t=1`, `p=4`, a 128-bit salt, and a 256-bit tag; the second is `m=2^16` (64 MiB), `t=3`, `p=4`. Those are general recommendations, and spending 2 GiB per login request on a web server is rarely practical. In production, treat OWASP as the **floor**, and move between 19 and 64 MiB after measuring login latency and server memory.

Comparing with the other algorithms makes the choice clearer.

| Algorithm | OWASP minimum | Strength | Caveat |
|---|---|---|---|
| Argon2id | 19 MiB, t=2, p=1 (or one of the five) | Memory-hard, current recommendation | Needs tuning; large memory |
| scrypt | N=2^17, r=8, p=1 (128 MiB) | Fallback when Argon2id is unavailable | High memory demand |
| bcrypt | cost ≥ 10 | Legacy compatibility | **72-byte input limit**, legacy |
| PBKDF2-HMAC-SHA-256 | 600,000 iterations | Satisfies FIPS-140 requirements | Weaker against GPUs |

- **bcrypt's 72-byte limit** truncates long passphrases and multi-byte text. OWASP keeps bcrypt for legacy systems and calls out the 72-byte limit.
- **PBKDF2** is the FIPS-140 option, and the OWASP figure is 600,000 iterations. Spring Security's `Pbkdf2PasswordEncoder.defaultsForSpringSecurity_v5_8()` defaults to 310,000 iterations with SHA-256, below OWASP.
- **Pepper** is defense in depth: one more HMAC over the hash with an application secret. It only helps when stored separately from the database (KMS or Secrets Manager), and alone it provides no additional secure characteristics. Rotating a pepper requires the user's password, so the practical result is forcing a password reset.

### 2.2 Memory Math for Concurrent Logins and Protecting the Login Endpoint

Argon2id costs not only CPU but **memory bandwidth**. A burst of concurrent verifications can exhaust the server's memory.

- At 19 MiB, 50 concurrent verifications use about **950 MiB**
- At 64 MiB, 50 concurrent verifications use about **3.1 GiB**
- Raising parameters turns the same attack surface into a login DoS

So the login endpoint needs a concurrency cap and rate limiting. In Spring, use `Semaphore` or a Resilience4j Bulkhead to bound concurrent verifications per instance, and reject quickly when the wait grows. Even with virtual threads enabled, do not run Argon2 verification on an unbounded number of requests: the work is memory-heavy. Per-IP and per-account rate limits, failure delays, and account lockout follow the patterns in [API Rate Limiting in Practice](/en/posts/api-rate-limiting-design/).

### 2.3 Spring Security 7 — Traps in the `Argon2PasswordEncoder` Defaults

Two things in the Spring Security 7 `Argon2PasswordEncoder` Javadoc are easy to miss.

First, `defaultsForSpringSecurity_v5_8()` uses **a 16-byte salt, a 32-byte hash, parallelism 1, memory `1 << 14` (16,384 KiB = 16 MiB), and 2 iterations**. That is smaller than the OWASP minimum of 19 MiB (19,456 KiB). Remember also that the fourth argument of the constructor `(saltLength, hashLength, parallelism, memory, iterations)` is in **KiB**.

Second, in the default `PasswordEncoderFactories.createDelegatingPasswordEncoder()` mapping, `argon2` points to the old `defaultsForSpringSecurity_v5_2()` (memory `1 << 12` = 4 MiB, 3 iterations). `argon2@SpringSecurity_v5_8` is the 16 MiB one, and the default encoder for new passwords is still `bcrypt`. Using the factory as-is can mean you think you are running Argon2 while you encode with bcrypt or verify against a 4 MiB Argon2 configuration.

Also, as the Javadoc warns, Spring Security's Argon2 implementation uses **Bouncy Castle**, which does not exploit parallelism and SIMD optimizations the way password crackers do. That creates an asymmetry between attacker and defender, so benchmark locally before picking parameters.

```java
@Bean
PasswordEncoder passwordEncoder() {
    // OWASP minimum: 19 MiB, t=2, p=1
    // Constructor order: saltLength, hashLength, parallelism, memory(KiB), iterations
    PasswordEncoder argon2 = new Argon2PasswordEncoder(16, 32, 1, 19_456, 2);

    Map<String, PasswordEncoder> encoders = Map.of(
        "argon2", argon2,
        "bcrypt", new BCryptPasswordEncoder(12),
        "pbkdf2@SpringSecurity_v5_8", new Pbkdf2PasswordEncoder(
            "", 16, 600_000,
            Pbkdf2PasswordEncoder.SecretKeyFactoryAlgorithm.PBKDF2WithHmacSHA256)
    );
    // New hashes use argon2; existing {bcrypt} and {pbkdf2@...} hashes use their encoder
    return new DelegatingPasswordEncoder("argon2", encoders);
}
```

`DelegatingPasswordEncoder` prefixes hashes with an `{id}` such as `{argon2}` or `{bcrypt}` to select the encoder. The parameters (`$argon2id$v=19$m=19456,t=2,p=1$...`) live inside the stored hash, so raising parameters later still lets you verify old hashes. Legacy hashes without an `{id}` cannot be mapped and throw `IllegalArgumentException`; before deploying, either prefix them in SQL or configure `setDefaultPasswordEncoderForMatches()`.

```sql
-- Add {bcrypt} to legacy bcrypt hashes with no prefix so DelegatingPasswordEncoder can read them
UPDATE users
SET password_hash = '{bcrypt}' || password_hash
WHERE left(password_hash, 1) <> '{';
```

After raising parameters, re-hash automatically when a login succeeds. `upgradeEncoding()` returns `true` when the stored hash is weaker than the current encoder configuration.

```java
public boolean login(String rawPassword, User user) {
    if (!passwordEncoder.matches(rawPassword, user.passwordHash())) {
        return false;
    }
    if (passwordEncoder.upgradeEncoding(user.passwordHash())) {
        userRepository.updatePasswordHash(user.id(), passwordEncoder.encode(rawPassword));
    }
    return true;
}
```

```mermaid
sequenceDiagram
  participant C as Client
  participant A as Login API
  participant S as Verification limiter
  participant P as PasswordEncoder
  participant DB as users
  C->>A: email and password
  A->>S: semaphore acquire
  S->>P: matches(raw, stored)
  P-->>S: match result
  S-->>A: release
  A->>P: upgradeEncoding(stored)
  P-->>A: true or false
  alt parameters are lower
    A->>P: encode(raw)
    A->>DB: save new hash
  end
  A-->>C: issue session cookie
```

### 2.4 Pepper and Moving to Passwordless Authentication

If you use a pepper, post-hashing is the simpler form: take the Argon2id hash string, wrap it with one more HMAC-SHA-256 using a KMS HMAC key or a Secrets Manager secret, and store the result. Verification repeats the same step; the application never needs the plaintext password. If the pepper leaks, every password must be reset, and a pepper stored beside the database is pointless. To reload secrets without restarting the app, see [Spring AWS Secrets Manager Reload Without Restart](/en/posts/spring-aws-secrets-manager-reload/).

Long term, removing passwords altogether with [Passkeys and WebAuthn in Practice](/en/posts/passkeys-webauthn-spring-security-design/) is the strongest option. During the transition you still need password hashing, and the rest of your authentication design has to line up with [OAuth 2.0, OIDC, PKCE, and BFF in Practice](/en/posts/oauth2-oidc-pkce-bff-design/) and [JWT and Refresh Token Rotation in Practice](/en/posts/jwt-refresh-token-design/).

## 3. Envelope Encryption — AES-256-GCM and KMS

### 3.1 Two Key Layers: DEK and KEK

Envelope encryption separates the **DEK (Data Encryption Key)** that encrypts data from the **KEK (Key Encryption Key)** that wraps the DEK.

- **KEK**: an AWS KMS customer managed symmetric encryption key. Its material sits in FIPS 140-3 Level 3 HSMs and never leaves KMS unencrypted.
- **DEK**: a 256-bit random key. Generate a new one per row (or per tenant or subject) with a local `SecureRandom`, or get one from KMS `GenerateDataKey`. Encrypt the data with AES-256-GCM under the DEK, wrap the DEK with KMS `Encrypt`, and store the `wrapped DEK` next to the ciphertext.
- **Why two layers**: KMS `Encrypt` accepts at most 4 KB of plaintext, and calling KMS per row costs money and eats request quotas. With a DEK, KMS is only used to wrap and unwrap; the bulk of encryption happens locally. Unless the KMS key is compromised, the database holds only `wrapped DEK` and ciphertext.

Keep keys separate, too. KEK, DEK, and the HMAC key for Blind Index must be different keys so that exposing one does not collapse the other protections.

### 3.2 AES-256-GCM: Nonce, Tag, AAD

AES-256-GCM is an AEAD mode providing confidentiality and integrity together. Three rules matter in implementation.

- **96-bit (12-byte) random nonce**: NIST SP 800-38D recommends a 96-bit IV. Reusing a nonce with the same key can break both confidentiality and authenticity. With random 96-bit nonces, §8.3 of NIST SP 800-38D limits total invocations per key to **2^32**. A fresh DEK per row encrypts only a handful of fields, so the margin is huge. A deterministic construction (fixed field plus counter) removes the limit entirely.
- **128-bit authentication tag**: set `GCMParameterSpec(128, nonce)` in Java. If the tag does not verify, the call throws `AEADBadTagException` and you must never return the plaintext.
- **AAD (Associated Data)**: not encrypted, but included in the tag computation. Binding `table + column + row_id + tenant_id` means a ciphertext copied from another row fails to verify.

KMS has a separate binding. The **EncryptionContext** on KMS `Encrypt` and `Decrypt` is a set of key-value pairs KMS checks for integrity; it must match between wrapping and unwrapping. It is not secret and appears in CloudTrail, so put values useful for auditing there, such as the tenant ID and purpose (`purpose=profile-dek`). The AES-GCM AAD binds row and column; the KMS EncryptionContext binds tenant and purpose. Together they are two layers of defense.

### 3.3 PostgreSQL Schema

A minimal schema: ciphertext and nonce per column, one wrapped DEK per row.

```sql
CREATE TABLE customer_profiles (
  id                uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id         uuid NOT NULL,

  -- Blind Index for exact-match lookup (normalized value, HMAC-SHA-256, truncated to 16 bytes)
  email_bidx        bytea NOT NULL,
  phone_bidx        bytea,

  -- Per-column AES-256-GCM ciphertext plus a 96-bit nonce
  name_ct           bytea NOT NULL,
  name_nonce        bytea NOT NULL CHECK (octet_length(name_nonce) = 12),
  phone_ct          bytea,
  phone_nonce       bytea CHECK (phone_nonce IS NULL OR octet_length(phone_nonce) = 12),

  -- Row DEK wrapped by the KEK, plus key identifiers
  wrapped_dek       bytea NOT NULL,
  kek_key_id        text NOT NULL,
  key_version       smallint NOT NULL DEFAULT 1,
  blind_key_version smallint NOT NULL DEFAULT 1,

  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX customer_profiles_email_bidx_idx
  ON customer_profiles (tenant_id, email_bidx);

CREATE INDEX customer_profiles_phone_bidx_idx
  ON customer_profiles (tenant_id, phone_bidx)
  WHERE phone_bidx IS NOT NULL;
```

- `uuidv7()` is built into PostgreSQL 18. On older versions or when the application must generate IDs, use the UUIDv7 approach from [Distributed ID Generation in Practice](/en/posts/distributed-id-uuidv7-tsid-snowflake-design/). **The row ID is part of the AAD, so it must be fixed before encryption.**
- `kek_key_id` and `key_version` let re-wrap and re-encryption batches know what remains to be processed.
- Do not put a unique index on `email_bidx`. A truncated Blind Index can collide, and two colliding users may hold different valid values. Filter with decryption and re-verification after the query.
- For large tables, pair this with retention partitions as described in [PostgreSQL Partitioning and Retention in Practice](/en/posts/postgresql-partitioning-retention-design/), and use the expand-contract procedure from [Zero-Downtime Schema Migration in Practice](/en/posts/zero-downtime-schema-migration/) for column changes.

### 3.4 Java Implementation — AES-GCM Encryption with KMS Wrapping

```java
public final class ProfileCrypto {
    private static final int NONCE_BYTES = 12;
    private static final int TAG_BITS = 128;

    private final SecureRandom random = new SecureRandom();
    private final KmsClient kms;
    private final String kekId;

    public record Sealed(byte[] ciphertext, byte[] nonce, byte[] wrappedDek) {}

    public Sealed seal(String table, String column, UUID rowId, UUID tenantId, byte[] plaintext) {
        byte[] dek = new byte[32];
        random.nextBytes(dek);
        try {
            byte[] nonce = new byte[NONCE_BYTES];
            random.nextBytes(nonce);

            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, new SecretKeySpec(dek, "AES"),
                        new GCMParameterSpec(TAG_BITS, nonce));
            cipher.updateAAD(aad(table, column, rowId, tenantId));
            byte[] ct = cipher.doFinal(plaintext);

            EncryptRequest wrap = EncryptRequest.builder()
                .keyId(kekId)
                .plaintext(SdkBytes.fromByteArray(dek))
                .encryptionContext(Map.of(
                    "purpose", "profile-dek",
                    "tenant", tenantId.toString()))
                .build();
            byte[] wrapped = kms.encrypt(wrap).ciphertextBlob().asByteArray();
            return new Sealed(ct, nonce, wrapped);
        } finally {
            Arrays.fill(dek, (byte) 0);
        }
    }

    public byte[] open(String table, String column, UUID rowId, UUID tenantId,
                       byte[] ciphertext, byte[] nonce, byte[] wrappedDek)
            throws GeneralSecurityException {
        DecryptRequest unwrap = DecryptRequest.builder()
            .ciphertextBlob(SdkBytes.fromByteArray(wrappedDek))
            .encryptionContext(Map.of(
                "purpose", "profile-dek",
                "tenant", tenantId.toString()))
            .build();
        byte[] dek = kms.decrypt(unwrap).plaintext().asByteArray();
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(dek, "AES"),
                        new GCMParameterSpec(TAG_BITS, nonce));
            cipher.updateAAD(aad(table, column, rowId, tenantId));
            return cipher.doFinal(ciphertext);
        } finally {
            Arrays.fill(dek, (byte) 0);
        }
    }

    private static byte[] aad(String table, String column, UUID rowId, UUID tenantId) {
        return ("v1|" + table + "|" + column + "|" + rowId + "|" + tenantId)
                .getBytes(StandardCharsets.UTF_8);
    }
}
```

- The `v1|` prefix is the AAD schema version. When you change which fields are bound, bump it so old and new rows are distinguishable.
- The `finally` block zeros the DEK byte array. It does not erase every JVM copy, but it avoids holding a reference longer than necessary.
- Instead of KMS `Encrypt`, you can call `GenerateDataKey` to get the plaintext DEK and its encrypted copy in one request. Either way, pass the same `EncryptionContext` when wrapping and unwrapping.

```mermaid
flowchart TB
  K["KMS KEK<br/>never leaves the HSM"] --> W["KMS Encrypt<br/>binds EncryptionContext"]
  P["Plaintext<br/>name · phone"] --> G["AES-256-GCM<br/>DEK · 96-bit nonce · AAD"]
  DEK["Generate DEK<br/>256-bit · per row"] --> G
  DEK --> W
  G --> CT["Ciphertext + 128-bit tag"]
  W --> WDEK["wrapped DEK"]
  CT --> DB[("customer_profiles<br/>ciphertext · nonce · wrapped DEK")]
  WDEK --> DB
  DB --> U["KMS Decrypt<br/>same EncryptionContext"]
  K --> U
  U --> D2["Recovered DEK"]
  D2 --> O["AES-GCM decrypt<br/>fails on AAD mismatch"]
  O --> P2["Plaintext"]
```

### 3.5 Ciphertext Swapping and AAD

Without AAD, an attacker with write access to the database (or a buggy batch job) can **copy another row's ciphertext and nonce** into a row they control. Put a victim's `phone_ct` and `phone_nonce` into the attacker's row and the server happily decrypts it and shows the victim's phone number. The encryption was fine; access control collapsed.

Bind `table|column|row_id|tenant_id` into the AAD and the copy fails the authentication tag with `AEADBadTagException`. Copy the `wrapped_dek` too and KMS `Decrypt` still fails because the `tenant` in the EncryptionContext differs. Both layers are needed to stop "real ciphertext placed in the wrong slot".

Also never put plaintext personal data into `encryptionContext` or AAD. EncryptionContext is recorded verbatim in CloudTrail. Do not log decrypted values or DEKs in logs or exception messages.

## 4. KMS Key Rotation — Automatic Rotation Is Not Re-Encryption

### 4.1 What AWS KMS Automatic Rotation Actually Does

The AWS KMS documentation is unambiguous about scope.

- **Default period 365 days**; on customer managed keys you can set `RotationPeriodInDays` between **90 and 2,560 days**. The `kms:RotationPeriodInDays` condition key can constrain allowed values.
- Automatic rotation is supported only on **symmetric encryption customer managed keys whose key material KMS generated (`AWS_KMS` origin)**. Asymmetric keys, HMAC keys, imported key material (`EXTERNAL` origin), and keys in custom key stores are not eligible; rotate them manually by creating a new key. On-demand rotation supports `AWS_KMS` plus `EXTERNAL` origin symmetric keys.
- Rotation leaves the key ID, ARN, policies, and permissions unchanged. KMS retains previous key material and, on decrypt, **automatically selects the material that encrypted the ciphertext**. No application code changes.
- The key sentence in the docs is this: **"Key rotation has no effect on the data that the KMS key protects. It does not rotate the data keys that the KMS key generated or re-encrypt any data protected by the KMS key."** Automatic rotation touches neither the DEKs the key generated nor the data encrypted with them, and **does not mitigate the effect of a compromised data key**.

| Operation | What changes | KMS calls | Cost | When |
|---|---|---|---|---|
| Automatic rotation of the same KMS key | KEK material only (key ID unchanged) | None | Monthly rotation fee (first two rotations) | Routine policy and best practice |
| Rewrap under a new KEK key | `wrapped_dek`, `kek_key_id` | `ReEncrypt` per row | O(rows) | Key replacement, suspected compromise, region/account move |
| Full re-encryption | DEK, nonce, ciphertext, version | Wrap per row | O(rows), batch load | Suspected DEK exposure, policy change, crypto-shredding |

### 4.2 Treat the Two Rotation Jobs Separately

**1) KEK rotation and DEK rewrapping.** Automatic rotation of the same KMS key is handled transparently by KMS, so there is nothing to rewrap. When you move to a new KMS key (manual replacement, account or region move, suspected key compromise) or change the EncryptionContext, you must rewrap every stored `wrapped_dek` under the new KEK. You do not need to decrypt and re-encrypt the data. KMS `ReEncrypt` performs the source-key decrypt and destination-key encrypt inside KMS, so **the plaintext DEK never reaches the application**. It needs `kms:ReEncryptFrom` and `kms:ReEncryptTo`, and you can supply a new destination EncryptionContext.

**2) Full re-encryption.** When the **DEK itself** may have been exposed, when policy requires short DEK lifetimes, or when you change the AAD schema or tenant key structure, you have to re-encrypt the data under new DEKs and new nonces. That is a per-row batch job that must be idempotent and resumable.

Lazy re-encryption on read is tempting but risky. It may run on a read replica and never propagate to others, cold data that is never read stays on old keys forever, and the read path picks up write load and lock contention. Run a separate batch job and track progress with verification queries. As in the crypto-shredding discussion in [Event Sourcing and CQRS in Practice](/en/posts/event-sourcing-cqrs-production-design/), when the goal is handling deletion requests, per-subject DEKs whose wrapped copies you destroy can be simpler than re-encryption.

### 4.3 Rewrap and Re-Encryption Procedure in SQL

Process rewraps in keyset (cursor) pages and update each row with **compare-and-swap**, so a crash or a duplicate run never applies the same row twice.

```sql
-- Read rows not yet moved to the new KEK in keyset order
SELECT id, tenant_id, wrapped_dek, kek_key_id
FROM customer_profiles
WHERE kek_key_id = :old_kek_id
  AND id > :last_id
ORDER BY id
LIMIT 500;

-- Apply the ReEncrypt result conditionally
UPDATE customer_profiles
SET wrapped_dek = :new_wrapped_dek,
    kek_key_id  = :new_kek_id,
    updated_at  = now()
WHERE id = :id
  AND kek_key_id = :old_kek_id;
```

```java
ReEncryptResponse res = kms.reEncrypt(ReEncryptRequest.builder()
    .ciphertextBlob(SdkBytes.fromByteArray(wrappedDek))
    .sourceKeyId(oldKekArn)
    .sourceEncryptionContext(Map.of("purpose", "profile-dek", "tenant", tenantId.toString()))
    .destinationKeyId(newKekArn)
    .destinationEncryptionContext(Map.of("purpose", "profile-dek", "tenant", tenantId.toString()))
    .build());
byte[] newWrappedDek = res.ciphertextBlob().asByteArray();
```

For full re-encryption, read rows where `key_version < :target_version` with the same keyset pattern, decrypt with the old DEK, encrypt with a new DEK and nonce, and update with `WHERE id = :id AND key_version = :old_version`. Store the last processed `id` as a checkpoint and emit metrics for converted rows, failures, and remaining rows. When moving to a new AAD version, move every encrypted column of a row in the same version.

Do not retire the old key hastily. Confirm all old `wrapped_dek` values are gone and that backup, snapshot, and PITR retention have expired before scheduling KMS key deletion. The KMS deletion waiting period is 7 to 30 days (default 30), and once deleted, data wrapped by that key can never be decrypted.

### 4.4 Data Key Caching — the AWS Encryption SDK Caching CMM

Calling KMS per row costs money and hits per-second request limits. The AWS Encryption SDK's **Caching CMM** keeps data keys in a local cache and reuses them, but you must set the thresholds.

- **Maximum age**: required, no default. Keep it short so key rotation and policy changes take effect.
- **Maximum messages encrypted**: 1 to 2^32, default 2^32.
- **Maximum bytes encrypted**: 0 to 2^63−1, default 2^63−1.

The caching CMM checks every threshold on each call and evicts the entry as soon as one is exceeded. The docs recommend using the minimum caching that meets your cost and performance goals. Do not cache for streaming data of unknown size, and note that the Caching CMM in Java SDK 3.x works only with the legacy master key providers interface; with modern keyrings, consider the **AWS KMS Hierarchical keyring** instead.

```mermaid
flowchart TB
  R["Rotation needed"] --> Q{"Which kind?"}
  Q -->|"Same KMS key<br/>automatic rotation"| A1["KMS rotates material only<br/>existing wrapped DEKs stay valid<br/>no extra work"]
  Q -->|"Move to a new KEK key"| A2["Rewrap stored DEKs<br/>with ReEncrypt · O(rows)"]
  A2 --> Q2{"Re-encrypt<br/>the data too?"}
  Q2 -->|"No"| DONE["Done<br/>keep the old key"]
  Q2 -->|"Yes · suspected DEK exposure"| A3["Batch re-encrypt with new DEKs<br/>keyset paging · CAS · resumable"]
  A3 --> DONE2["Verify, then retire the old key<br/>check backup retention"]
```

## 5. Blind Index — Exact-Match Lookups Over Encrypted Data

### 5.1 Why a Plain Hash Is Not a Search Index

Fields with a small value space — phone numbers, email addresses, national ID numbers — are **recoverable in minutes from an unkeyed hash (SHA-256 and friends)** by enumeration. A Korean mobile number has about eight free digits after 010, and knowing popular email domains shrinks the space further. Adding a salt makes equal values hash differently, so it cannot serve as a lookup index.

The answer is a **deterministic HMAC-SHA-256 under a separate key**. Without the key an attacker cannot evaluate candidates, and the same input always yields the same output, so equality searches (`=`, `IN`) work.

- **Keep the key separate.** Create a dedicated KMS HMAC key (`GenerateMac` and `VerifyMac` only) for Blind Index, or use an application secret in Secrets Manager. KMS HMAC keys never leave KMS, accept messages up to 4,096 bytes, and **do not support automatic rotation** (nor on-demand rotation). An application-held key avoids the KMS call but has a wider exposure surface.
- **Do not reuse the DEK or KEK** as the HMAC key. One leaked key should not break both ciphertext and index.
- **Per-tenant keys** stop an attacker from correlating equal values across tenants.

### 5.2 Normalize First

Compute the Blind Index over a **normalized value**. If "Jane Doe " and "Jane Doe", "010-1234-5678" and "+82 10 1234 5678", or "User@Example.com" and "user@example.com" produce different indexes, lookups fail. Writes and lookups must run the same normalization function; changing the rules means rebuilding every index, so store a `norm_version` alongside.

```java
public static String normalizeEmail(String raw) {
    return Normalizer.normalize(raw.trim(), Normalizer.Form.NFKC)
                     .toLowerCase(Locale.ROOT);
}

public byte[] blindIndex(String hmacKeyId, String normalized) {
    GenerateMacRequest req = GenerateMacRequest.builder()
        .keyId(hmacKeyId)
        .macAlgorithm(MacAlgorithmSpec.HMAC_SHA_256)
        .message(SdkBytes.fromByteArray(normalized.getBytes(StandardCharsets.UTF_8)))
        .build();
    byte[] full = kms.generateMac(req).mac().asByteArray(); // 32 bytes
    return Arrays.copyOf(full, 16);                         // truncate to 128 bits
}
```

- Normalize phone numbers to **E.164** with a library such as libphonenumber before HMAC. A home-grown digits-only regex gets country codes and leading zeros wrong.
- Free-form names have too many variants; do not index them. Look them up via a different key such as email or member ID.

A lookup finds candidates through the index, then **decrypts, normalizes the plaintext, and compares again**.

```sql
SELECT id, email_ct, email_nonce, wrapped_dek, kek_key_id, tenant_id
FROM customer_profiles
WHERE tenant_id = :tenant_id
  AND email_bidx = :bidx;
```

### 5.3 Truncation and Frequency Analysis — Truncation Is Not a Silver Bullet

Truncating the Blind Index to 16 bytes (128 bits) saves space and index size, and introduces occasional collisions that blur the frequency distribution a little. But **truncation is not a real defense against frequency analysis**. An attacker with the whole database still sees which index values are most common and can guess "the most frequent one is 010-0000-0000". Forcing more collisions adds noise but costs precision and adds decryption lookups for re-verification.

Practical ways to reduce frequency analysis:

- **Per-tenant HMAC keys**: distributions cannot be pooled across tenants.
- **Minimize indexed fields**: only fields genuinely searched by exact match get a Blind Index.
- **Separate access to index and ciphertext**: keep index and ciphertext in different tables with different permissions so leaking one does not immediately join to the other.
- **High-density fields**: for something like a phone number, consider not storing the value at all or tokenizing it.

| Blind Index can do | It cannot do |
|---|---|
| Exact match with `=`, `IN` | Range (`BETWEEN`), ordering, comparison |
| Combine with tenant and other predicates | `LIKE '010%'` prefix or substring search |
| Narrow candidates on truncation, then decrypt and verify | Hide per-group counts or statistics |

### 5.4 Blind Index Key Rotation and Rebuild

Rotating the Blind Index key requires recomputing the whole index. You cannot derive the new index from the old one; you have to **decrypt, normalize, and HMAC again**. The HMAC key never leaves KMS either. Plan this together with re-encryption.

1. Create a new HMAC KMS key and increment `blind_key_version`.
2. Add a column (`email_bidx_v2`) and dual-write both columns on the write path.
3. Read existing rows in keyset batches: decrypt, normalize, compute the new HMAC, update.
4. Switch reads to the new column, verify, then remove the old column and old key.

Because KMS HMAC keys have no automatic rotation, document this procedure and run it on a schedule. It needs decryption, so grant decrypt permission only to the job role and never log plaintext.

## 6. Operations, Incident Response, and Checklist

### 6.1 Permissions and Observability

- **Least privilege**: give the application role only `kms:Encrypt` and `kms:Decrypt` on the KEK and `kms:GenerateMac` on the Blind Index key. Grant `kms:ReEncryptFrom` and `kms:ReEncryptTo` only to the rotation job role, and keep `kms:ScheduleKeyDeletion` and policy changes with operators. KMS condition keys such as `kms:EncryptionContext:tenant` can scope access per tenant.
- **Audit**: CloudTrail KMS events (`Decrypt`, `Encrypt`, `GenerateMac`, `ReEncrypt`) show who accessed which key and when. EncryptionContext is logged; plaintext data and DEKs are not.
- **Availability**: when KMS is unavailable, **never fall back to plaintext**. Return the decryption failure, and if you cache DEKs, bound their lifetime. Absorb KMS throttling with retry jitter and batching.
- **Deletion and crypto-shredding**: KMS key deletion is permanent after 7 to 30 days. For deletion requests you can destroy the wrapped DEK so the data becomes unreadable, but you must also handle **`wrapped_dek` copies in backups, snapshots, and PITR, plus KMS key history**. Align retention with [PostgreSQL Backup, PITR, and Disaster Recovery in Practice](/en/posts/postgresql-backup-pitr-dr-design/).

### 6.2 Incident Response Table

| Symptom | Check first | Response |
|---|---|---|
| Login latency or CPU spike | Concurrent Argon2 verifications, memory bandwidth, rate limits | Tighten semaphore and rate limits; re-benchmark parameters |
| `AEADBadTagException` | Changed AAD (row moved, schema change), nonce, key version | Verify AAD construction and migrations; check recovery steps |
| KMS `ThrottlingException` | Per-row wrap calls, cache or batching | Use Caching CMM or batching, raise quota, retry with jitter |
| KMS `DisabledException` or `KMSInvalidStateException` | Key disabled or scheduled for deletion | Re-enable or cancel deletion; verify restore path |
| Blind Index lookups miss | Normalization version, key version, truncation collision | Check `norm_version` and `blind_key_version`; rebuild |
| Legacy accounts fail to log in | Missing `{id}` prefix or mapping | Migrate prefixes; set `setDefaultPasswordEncoderForMatches()` |
| Re-encryption batch stalls | Checkpoint, CAS conflict, KMS quota | Resume from last `id`; monitor remaining rows |

### 6.3 Checklist (12 Items)

- [ ] Passwords are stored only with Argon2id (or scrypt, bcrypt, PBKDF2); never with reversible encryption.
- [ ] Argon2id parameters are set explicitly to at least the OWASP minimum (19 MiB, t=2, p=1), not left to the Spring Security default of 16 MiB.
- [ ] The login endpoint has a concurrency cap (semaphore or rate limit), failure delay, and lockout policy.
- [ ] The `DelegatingPasswordEncoder` encoding default is intentional, and there is a migration plan for legacy hashes without an `{id}` prefix.
- [ ] `upgradeEncoding()` re-hashes on successful login after parameter changes.
- [ ] Personal data is stored with AES-256-GCM envelope encryption; nonces are random 96-bit values never reused with a key.
- [ ] AAD binds table, column, row_id, and tenant_id against ciphertext swapping; KMS EncryptionContext binds purpose and tenant.
- [ ] KEK, DEK, and the Blind Index HMAC key are three separate keys.
- [ ] The team knows KMS automatic rotation does not re-encrypt DEKs or data, and separate procedures exist for KEK rewrapping and full re-encryption.
- [ ] Rotation jobs are idempotent, resumable keyset batches with CAS updates, progress tracking, and verification queries.
- [ ] Blind Index values are normalized HMAC-SHA-256 results; lookup results are decrypted and re-verified; the index is not used for range, sort, or LIKE.
- [ ] KMS disable, deletion, permission reduction, backup retention, and crypto-shredding are documented, and decryption failures never fall back to plaintext.

### 6.4 Related Posts

- Moving to passwordless authentication: [Passkeys and WebAuthn in Practice](/en/posts/passkeys-webauthn-spring-security-design/)
- End-to-end login and token design: [OAuth 2.0, OIDC, PKCE, and BFF in Practice](/en/posts/oauth2-oidc-pkce-bff-design/) · [JWT and Refresh Token Rotation in Practice](/en/posts/jwt-refresh-token-design/)
- Deletion requests and crypto-shredding: [Event Sourcing and CQRS in Practice](/en/posts/event-sourcing-cqrs-production-design/)
- Peppers and secret reloading: [Spring AWS Secrets Manager Reload Without Restart](/en/posts/spring-aws-secrets-manager-reload/)
- Identifiers and UUIDv7 primary keys: [Distributed ID Generation in Practice](/en/posts/distributed-id-uuidv7-tsid-snowflake-design/)
- Schema changes and backups: [Zero-Downtime Schema Migration in Practice](/en/posts/zero-downtime-schema-migration/) · [PostgreSQL Backup, PITR, and Disaster Recovery in Practice](/en/posts/postgresql-backup-pitr-dr-design/)
- Login rate limiting: [API Rate Limiting in Practice](/en/posts/api-rate-limiting-design/)

Password hashing and data encryption succeed or fail on **operational rules**, not just algorithms. Choose where to stand between OWASP minimums and RFC 9106, check that framework defaults fall below your own bar, bind ciphertext to its place with AAD, treat KMS automatic rotation and data re-encryption as separate jobs, and use Blind Index only for exact matches — and the design will hold even if the database leaks.
