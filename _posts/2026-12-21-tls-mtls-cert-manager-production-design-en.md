---
layout: post
title: "TLS 1.3, mTLS & cert-manager in Production — 45-Day Certs, ARI Renewal, Spring Boot Hot Reload & CoreDNS"
summary: "Cert lifetimes drop to 100 and 47 days: ACME profiles, ARI renewal, cert-manager 1.22 patches, TLS 1.3 and mTLS CA rotation, Spring Boot reload, and CoreDNS."
image: /img/og/tls-mtls-cert-manager-production-design-en.png
image_alt: "TLS 1.3, mTLS & cert-manager in Production — 45-Day Certs, ARI Renewal, Spring Boot Hot Reload & CoreDNS"
category: Dev
lang: en
ref: tls-mtls-cert-manager-production-design
permalink: /en/posts/tls-mtls-cert-manager-production-design/
---

<dl class="facts">
  <div><dt>tlsserver</dt><dd>45d</dd></div>
  <div><dt>shortlived</dt><dd>160h</dd></div>
  <div><dt>cert-manager</dt><dd>v1.22.0</dd></div>
  <div><dt>CoreDNS</dt><dd>ndots:5</dd></div>
</dl>

TLS certificate operations are changing more in a couple of years than in the previous decade. The CA/Browser Forum Baseline Requirements keep lowering the maximum validity of publicly trusted certificates, and Let's Encrypt moves its default profile from 90 days to 64 days (2027-02-10) and then 45 days (2028-02-16). The `tlsserver` profile already issues 45-day certificates and `shortlived` issues 160-hour (about 6.8-day) certificates. A cron job that renews "30 days before expiry" no longer works; with 60-day renewal on a 45-day certificate, the next run happens after expiry.

Shorter lifetimes touch every hop a certificate travels through: when the ACME client renews, which cert-manager version and patches issue and store it in Kubernetes, how TLS 1.3 and mTLS rotate the CA for service-to-service traffic, how the application reloads without a restart, and even the DNS lookups made to reach it.

This article uses **cert-manager v1.22.0** (2026-12-17), the **Let's Encrypt profiles documentation** (updated 2026-12-15), and **Java 25 / Spring Boot 4.2.1** (2026-12-18) as of December 2026, in six parts.

1. Shorter lifetimes — the BR schedule, Let's Encrypt's 45-day and 6-day profiles, operational impact
2. ACME profiles and ARI renewal — RFC 9773, cert-manager renewal timing, IP and short-lived certificate design
3. cert-manager v1.22, v1.21, v1.20 — upgrade checks, security patches, resource chain, and observability
4. TLS 1.3 and mTLS — NGINX and Envoy configuration, key usages and identity, a four-step zero-downtime root CA rotation
5. Spring Boot `SslBundles` — `reload-on-update`, outbound connection pool traps, principal mapping and authorization
6. CoreDNS and ECH — `ndots:5`, negative caching, TTL, Encrypted Client Hello diagnostics, and a checklist

For attaching TLS to Kubernetes Gateway API listeners, see [Kubernetes Gateway API in Practice](/en/posts/kubernetes-gateway-api-design/); for a shutdown sequence that does not drop connections during certificate swaps and rollouts, see [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/). For connecting an mTLS identity to human authentication, see [OAuth 2.0 and OIDC in Practice](/en/posts/oauth2-oidc-pkce-bff-design/).

## 1. Shorter Lifetimes — From 200 Days to 100 and 47

### 1.1 The CA/Browser Forum Schedule and Let's Encrypt's Timeline

The Baseline Requirements already lowered the maximum validity of publicly trusted certificates from 398 days to 200 days (effective 2026-03-15), and will lower it twice more. Per the Let's Encrypt profiles documentation, the maximum is **100 days from 2027-03-15** and **47 days from 2029-03-15**. Domain validation reuse also shrinks from 200 days to 100 days (2027-03-15) and to 10 days (2029-03-15).

Let's Encrypt moves its own default profile a little ahead of that schedule. The 2025-12-02 and 2026-10-07 announcements give this timeline.

| Date | BR maximum validity | Let's Encrypt default (`classic`) | Notes |
|---|---|---|---|
| Now (2026-12) | 200 days | 90 days, 30-day authorization reuse | Opt-in `tlsserver` is 45 days since 2026-05-13 |
| 2027-02-10 | 200 days | **64 days**, 10-day authorization reuse | Last 90-day certificate expires 2027-05-11 |
| 2027-03-15 | **100 days** | 64 days | BR step |
| 2028-02-16 | 100 days | **45 days**, 7-hour authorization reuse | Same lifetime as `tlsserver` |
| 2029-03-15 | **47 days** | 45 days | BR step |

- The `shortlived` profile (160 hours) went GA on 2026-01-15 and is opt-in. Let's Encrypt says it has no plan to make it the default at this time.
- Renewal is not a pricing problem but a rate limit question: the 2026-02-24 announcement states that **renewals of existing certificates are exempt from the New Orders rate limit**. Only issuance of new domain names counts against New Orders per Account (300 per 3 hours). Halving lifetimes does not push normal renewals into the limit.
- Fixed 30-days-before-expiry crons or hardcoded 60, 80, or 83 day intervals are no longer safe. Let's Encrypt recommends renewing at about **two thirds of the lifetime**, or using ARI.

### 1.2 Comparing Let's Encrypt Profiles

Based on the profiles documentation updated 2026-12-15 and the ACME directory (`meta.profiles`). The production directory currently advertises `classic`, `tlsserver`, and `shortlived`.

| Property | `classic` (default) | `tlsserver` | `shortlived` |
|---|---|---|---|
| Validity | 90 days (64 from 2027-02-10, 45 from 2028-02-16) | **45 days** | **160 hours (~6.8 days)** |
| Pending Authorization lifetime | 7 days | 1 hour | 1 hour |
| Authorization reuse | 30 days (10 in 2027, 7 hours in 2028) | 7 hours | 7 hours |
| Order lifetime | 7 days | 8 hours | 8 hours |
| Common Name | Yes | No | No |
| Key Encipherment KU | RSA only | No | No |
| Subject Key ID | Yes | No | No |
| Revocation info | CRL | CRL | CRL (Short-Lived needs none under the BRs; still includes the URL today) |
| Max names | 100 | 25 | 25 |
| Identifiers | DNS | DNS | DNS, **IP** |

Three ways to read this table.

1. **`tlsserver` is the "small and automated" server certificate.** Dropping CN, Key Encipherment, and SKI makes it smaller and follows the industry direction toward 47 days. To avoid CAA rechecks it cuts reuse to 7 hours, so automation that finishes a challenge within an hour is assumed.
2. **`shortlived` only when you fully trust automation.** With 7-hour reuse, an 8-hour order lifetime, and a 160-hour lifetime, renewal runs several times a day and a broken monitor turns into an outage within days. In exchange, it does not depend on revocation lists and is the smallest certificate.
3. The `tlsclient` profile was discontinued on 2026-07-08. If you were getting publicly trusted client certificates from Let's Encrypt, move to another CA or a private CA. Kubernetes internal mTLS is signed by a cert-manager CA Issuer, Vault, or SPIFFE, not a public CA (section 4).

### 1.3 Operational Impact

At 45 days, "renewing a certificate" becomes "continuously rotating a certificate". Check these immediately.

- **Remove hardcoded renewal intervals**: grep cron jobs, wrapper scripts, and runbooks for 83, 80, 60 and replace them with ARI or two-thirds-of-lifetime. If the client lacks ARI, compute from the **actual issued lifetime** (`renewBeforePercentage`; section 2.2).
- **Automate reload and restart**: a successful renewal is only half. nginx, Envoy, and Spring Boot must actually pick up the new certificate (sections 4 and 5).
- **Alerting**: alert when less than one third of the lifetime remains until `status.notAfter`, or when `Ready` is not true past the renewal time. Manual checkups cannot keep up with a 6-day certificate.
- **Revisit revocation**: Let's Encrypt removed OCSP URLs from certificates on 2025-05-07 and shut down its OCSP responders on 2025-08-06. Configurations that expect OCSP stapling or request OCSP Must-Staple now fail. What remains is CRL and short lifetimes. nginx loads `ssl_crl` **only when it reads its configuration**, so CRL and trust bundle updates must be part of the reload path.

## 2. ACME Profiles, ARI Renewal, and IP / Short-Lived Certificates

### 2.1 Selecting a Profile and the ARI Renewal Flow

An ACME client reads `meta.profiles` from the directory object, then sends a `profile` in the Order (IETF `draft-aaron-acme-profiles`). At the time of writing the Let's Encrypt directory advertises `classic`, `tlsserver`, and `shortlived`, and also exposes the `renewalInfo` endpoint.

Selection differs by client.

- **cert-manager (v1.18.0+)**: set the profile name in `spec.acme.profile` on the `Issuer`/`ClusterIssuer` (for example `profile: tlsserver`). If the server does not support profiles or does not know the name, cert-manager reports an error on the `CertificateRequest`. Without it, the server's default (`classic`) applies.
- **certbot**: `--preferred-profile tlsserver` or `--preferred-profile shortlived`.
- Without a profile, the server default applies, so today's `classic` setups must follow the 2027-02-10 (64-day) and 2028-02-16 (45-day) changes with ARI or a lifetime-relative renewal calculation.

ARI (ACME Renewal Information) is RFC 9773 (2025-06, Proposed Standard): a CA-provided window (`suggestedWindow`) of when it would like clients to renew. It lets a CA pull renewals earlier to spread load during mass revocation or key rollover, and stops clients from hardcoding lifetimes.

```mermaid
sequenceDiagram
  participant C as ACME client
  participant S as ACME server
  participant D as Deployment
  C->>S: newOrder (profile tlsserver)
  S-->>C: authorization + challenge
  C->>S: challenge response (http-01 or dns-01)
  S-->>C: authorization valid
  C->>S: finalize order (CSR)
  S-->>C: certificate (45 days)
  C->>S: GET renewalInfo/AKI.serial
  S-->>C: suggestedWindow + Retry-After
  Note over C: pick uniform random time in window
  C->>S: newOrder with replaces old cert
  S-->>C: renewed certificate
  C->>D: write PEM files or Secret
  D->>D: hot reload or rolling restart
```

The details of ARI matter for avoiding trouble.

- The `renewalInfo` identifier is **base64url of the certificate's Authority Key Identifier (AKI) + `.` + base64url of the DER Serial Number**, with trailing `=` stripped.
- The recommended algorithm picks a **uniform random time** between `suggestedWindow.start` and `end`. If that time is in the past, renew immediately; otherwise re-check according to `Retry-After`.
- A client should fetch ARI right after issuance and must not fetch it after the certificate has expired or been replaced. A new certificate request includes `replaces` pointing to the certificate being replaced.
- `explanationURL` points to an explanation, for example a revocation reason. Surfacing it in alerts helps.
- If the CA does not support ARI or returns nothing, fall back to the usual `renewBefore` calculation.

### 2.2 How cert-manager Computes Renewal Time and Supports ARI

cert-manager calculates renewal from the **actual lifetime of the issued certificate**. If you ask for `spec.duration: 2160h` (90 days) but Let's Encrypt issues a 45-day certificate, the 45-day lifetime is used.

- By default it renews at **two thirds of the lifetime** (one third remaining); leaving `renewBefore` empty means one third before expiry.
- `spec.renewBefore` is an absolute duration (minimum 5 minutes, must be shorter than `spec.duration`), and `spec.renewBeforePercentage` is a percentage of the actual lifetime (1–99). When CA lifetimes are moving, a relative value such as **`renewBeforePercentage: 33`** is safer. An absolute `renewBefore: 720h` longer than the lifetime puts it into a renewal loop.
- v1.21 added `spec.renewal.policy` (`RenewBefore` or `Disabled`) and `spec.renewal.windows` (five-field cron, `timezone`, `windowDuration`). You can confine renewals to business hours or maintenance windows; if no valid window exists between the computed time and expiry, it reports an error in status and still renews at `desiredRenewalTime`.
- The v1.22 webhook compares `renewBeforePercentage` with the effective `renewBefore` and **rejects an effective `renewBefore` under 5 minutes**, as well as `windowDuration <= 0`.

ARI support is still alpha.

- Since v1.21.0 RFC 9773 support sits behind the `ACMEUseARI` feature gate (alpha, off by default). In the v1.22.0 source it is still `ACMEUseARI: {Default: false, PreRelease: Alpha}`.
- v1.22.0 added the `renewalInformationSource` field to the ACME issuer. It defaults to `ARI`; set `None` to disable it per issuer (nothing is fetched while the gate is off).
- `status.acme.ari` records `suggestedWindow`, `explanationURL`, `lastChecked`, `nextCheck`, `lastError`, and `certID`. `certID` was added in v1.22.0 to stop a renewal loop where a stale ARI window from the previous certificate kept triggering re-issuance until the CA rate limit hit.
- With the gate on, the ARI window takes precedence over `renewBefore`/`renewBeforePercentage`, with `renewal.windows` applied on top. v1.21.4 and v1.22.0 also fix using the old issuer's ARI data after an issuer change, and retry without `replaces` when the ACME server rejects it as `unauthorized` because the replaced certificate belonged to another account.
- Because ARI is alpha, production should stay on `renewBeforePercentage` and validate the gate in staging first.

### 2.3 Designing for IP and 6-Day (160-Hour) Certificates

Since 2026-01-15 Let's Encrypt has generally offered short-lived and **IP address certificates**. The rules differ from ordinary DNS certificates.

- An IP address certificate **must use the `shortlived` profile (160 hours)** and supports both IPv4 and IPv6.
- Validation is **`http-01` or `tls-alpn-01` only**. DNS-01 cannot prove control of an IP address, so ports 80/443 must be reachable at that IP from outside, and redirects, firewalls, and NAT must hold at every renewal.
- Certbot added `--ip-address` (standalone and manual) in 5.3.0 and webroot support in 5.4.0. The nginx and apache installer plugins do not support IP certificates yet, so a **`--deploy-hook` that makes the server reread the files** is required.
- Certbot's default rule for certificates shorter than 10 days is to renew when **half the lifetime remains**. For 160 hours that is around 80 hours, more than 45 renewals a year.
- IP literals have no SNI (RFC 6066). A client connecting by IP sends no SNI, so the server presents its **default certificate**. If you install several IP certificates, confirm which one is the default.
- When the IP changes, the certificate changes. For dynamic IPs or autoscaling environments, a DNS name certificate is better.

How to choose.

- **With a public DNS name, `tlsserver` (45 days) is the default choice.** It pre-experiences the 2027 64-day and 2028 45-day transitions.
- **`shortlived` only with strong monitoring and retries.** A 6-day certificate turns a silently stopped renewal job into an outage within a week. Have renewal failure alerts, a `notAfter` dashboard, and deploy hook verification in place first.
- **IP certificates only for public endpoints without a DNS name** (resolvers, captive portals, anycast VIPs). For internal IP-to-IP traffic, short-lived certificates from a private CA are far more flexible.

## 3. cert-manager v1.22, v1.21, v1.20 in Production and Security Patches

### 3.1 Release Status

As of 2026-12-17 the latest are `v1.22.0` and `v1.21.4`, and the 1.20 line is at `v1.20.5`. GitHub release dates and highlights:

| Version | Published | Highlights |
|---|---|---|
| `v1.22.0` | 2026-12-17 | ECDSA default curve P-384, no `key encipherment` for ECDSA/Ed25519, ML-DSA alpha, ARI `renewalInformationSource` and `certID`, stricter validation |
| `v1.21.4` | 2026-12-17 | Accepts P-384 keys for rollback from v1.22, ARI fixes, `net/http` CVE-2026-97054 |
| `v1.21.3` | 2026-10-23 | Removes trust in the compromised eMudhra CA |
| `v1.21.0` | 2026-07-08 | ARI alpha (`ACMEUseARI`), renewal policy and windows, Helm RBAC/metric changes |
| `v1.20.5` | 2026-10-28 | eMudhra removal (Debian 13 base), Go 1.26.10, five HTTP/2 findings |
| `v1.20.3` | 2026-06-25 | Fixes `GHSA-8rvj-mm4h-c258` (HIGH) |
| `v1.20.0` | 2026-03-10 | Gateway API `ListenerSet` alpha (`XListenerSets`), Azure Private DNS, NetworkPolicy Helm flags |

### 3.2 What to Check Before Upgrading to v1.22.0

v1.22.0 can break existing setups through **defaults and stricter validation** more than through features. The release notes' "Major Themes" read like a checklist.

- **The default ECDSA curve changed from P-256 to P-384** (#9685). This affects Certificates that set `spec.privateKey.algorithm: ECDSA` without `size`. A stored P-256 key stays `Ready` even with no `size` and is **not reissued**; P-384 applies from the next issuance. To stay on P-256, set `size: 256`. To roll back from v1.22, go to **v1.21.4 or later**, which accepts P-384 keys.
- **ECDSA and Ed25519 certificates no longer request `key encipherment`** (#9599). With `spec.usages` empty they request only `digital signature`. This matches RFC 8813 (key usage for non-RSA keys) and RFC 8410 (Ed25519), but external issuers that check the CSR key usages (issuer-lib based issuers calling `CertificateTemplate()`, cert-manager/issuer-lib#572) reject these requests until updated. Set `spec.usages` explicitly until then. Certificates created by the Ingress or Gateway shim are unaffected because the shim always sets `spec.usages`. Existing certificates pick up the new default on their next renewal.
- **Validation is stricter**: duplicate `dnsNames`/`ipAddresses` are rejected (#9322), an effective `renewBefore` under 5 minutes is rejected (#9129), invalid CIDRs in `nameConstraints` and `windowDuration <= 0` are rejected (#9184, #9109), `acmeDNS` combined with another DNS-01 provider is rejected (#9623), PEM blocks with the wrong label are rejected even when the contents are valid (#9156), and `spec.literalSubject` follows RFC 4514 more strictly after a go-ldap upgrade (#9127). The last one can make **existing certificates fail to renew**, so check Certificates using `literalSubject` before upgrading.
- **ML-DSA (post-quantum) private keys alpha**: behind the `MLDSAPrivateKeys` gate (off by default), for SelfSigned and CA issuers only (#9469).
- **ACME ARI**: `renewalInformationSource` defaults to `ARI` and can be set to `None` per issuer; `status.acme.ari.certID` is new. `ACMEUseARI` is still alpha and off by default.
- **Per-solver DNS-01 `nameservers`**: overrides the global `--dns01-recursive-nameservers`, accepting plain DNS (`<ip>:<port>`) and DoH (`https://...`) (#8766). Useful with split-horizon DNS.
- **Wildcard CNAMEs**: `cnameStrategy: Follow` no longer follows a CNAME synthesized by a wildcard record such as `*.example.com` (#8639). If you delegate with a wildcard, create a separate CNAME at `_acme-challenge.<domain>`.
- **HTTP-01 solver log format**: when the controller uses a non-default format such as JSON it passes `--logging-format` to solver Pods, so pinning `--acme-http01-solver-image` to an image older than v1.22 **crash-loops** (#9428).
- Support for ACME servers that omit `Location` from the finalize response (Pebble v2.9.0 and later) (#9430, #9463); the experimental external Vault issuer Helm option `externalIssuers.vault` (false by default, not production ready); ServerSideApply fixes (#8793, #9268); an EXPIRATION column in `kubectl get certificate -o wide` (#9080); and the `certmanager_build_info` metric (#9552).

### 3.3 v1.21 and v1.20 Features and Helm Changes

**v1.21.0** has three breaking Helm chart changes.

- The default `tokenrequest` Role/RoleBinding is gone: setups using `serviceAccountRef.name` pointing at the controller ServiceAccount must create their own Role or move to a dedicated ServiceAccount.
- The Helm values `prometheus.servicemonitor.targetPort`, `prometheus.servicemonitor.path`, and `prometheus.podmonitor.path` are removed, and the controller metrics port is renamed from `tcp-prometheus-servicemonitor` to `http-metrics`. The values schema uses `additionalProperties: false`, so leftover keys fail the upgrade.
- The `cert-manager-edit` aggregate ClusterRole loses Challenge/Order permissions (section 3.4).

v1.21.0 has known bugs, so use **v1.21.1 or later**: a controller panic with `spec.renewal.policy: Disabled` (#9031), Issuers stuck at `InvalidSolver` when an ACME DNS-01 solver Secret is created after the Issuer (#9036), and log spam on every Secret event without cert-manager labels (#8994) were fixed in v1.21.1.

**v1.20.0** brought these practical features.

- Gateway API **`ListenerSet` alpha** support (`XListenerSets` gate, #8394), a new resource for adding listeners beyond a Gateway's TLS listeners.
- **Azure Private DNS**: `spec.acme.dns01.azureDNS.zoneType: AzurePrivateZone` (default `AzurePublicZone`, experimental, #8494).
- Helm flags to enable **NetworkPolicy** across all containers (#8370), `extraContainers` for arbitrary sidecars (#8355), and `imagePullSecrets` for `startupapicheck` (#8186).
- `parentRefs` no longer required with Gateway API and ACME, `OtherNames` promoted to beta, configurable PEM decode size limits (#7642), an HTTP-01 IPv6 Host header fix (#8424), and a fix for a controller panic (MODERATE) caused by cached DNS responses in an unexpected order (#8469).

### 3.4 Security Patches You Must Apply

| Patch | Affected | Fixed in | Details |
|---|---|---|---|
| [`GHSA-8rvj-mm4h-c258`](https://github.com/cert-manager/cert-manager/security/advisories/GHSA-8rvj-mm4h-c258) (HIGH) | before v1.20.3 and v1.21.0 | **v1.20.3**, v1.19.6, v1.21.0 | The `cert-manager-edit` aggregate ClusterRole allowed creating ACME `Challenge` and creating/patching/updating `Order` objects. A namespace user could create a `Challenge` referencing a `ClusterIssuer` with an attacker-chosen solver, making cert-manager load credentials from the `ClusterIssuer` namespace and bypass the `dnsZones`, `dnsNames`, and `matchLabels` selectors. With the `acme-dns` provider this could leak DNS credentials to an attacker endpoint. Challenge `patch`/`update` remain for finalizer removal, and tooling that creates Challenge/Order directly needs explicit permissions. |
| eMudhra CA compromise (CVE-2026-111943) | before v1.20.5 and v1.21.3 | **v1.20.5**, **v1.21.3** | Trusted **"emSign ECC Root CA - G3"** under a compromised intermediate. v1.20.5 and v1.21.3 move to Debian 13 base images that drop G3 and "AAA Certificate Services", and Go 1.26.10's `crypto/x509` rejects chains through the compromised intermediates. trust-manager **v0.26.0** (new default CA bundle; older charts need `defaultPackageImage.tag` at `20250419-deb13u1.0` or later), approver-policy v0.29.0, istio-csr v0.19.1, csi-driver v0.16.1, csi-driver-spiffe v0.15.1, google-cas-issuer v0.14.0, openshift-routes v0.12.0, and cmctl v2.6.2 also shipped. If a `Bundle` uses `useDefaultCAs: true`, upgrade trust-manager and the default CA package together. |
| HTTP/2 and dependency CVEs | v1.20.4 and earlier | **v1.20.5** | `golang.org/x/net` v0.60.0 (CVE-2026-78669, 78659, 78660, 78663, 97032; five HTTP/2 findings), `x/crypto` v0.57.0 (CVE-2026-56855, 78662), `go-jose` v4.1.6 (CVE-2026-116587), OTel exporters 1.45.0 |
| `net/http` CVE-2026-97054 | v1.21.3 and earlier | **v1.21.4** | Go standard library `net/http` (GO-2026-6859). Projects importing cert-manager v1.21 as a Go module need Go 1.27. |

### 3.5 The cert-manager → Secret → Workload Chain

What cert-manager produces is ultimately one `kubernetes.io/tls` Secret. Who picks it up and how is half of zero-downtime rotation.

```mermaid
flowchart TD
  ISS["Issuer / ClusterIssuer<br/>ACME · CA · Vault"] --> CR["CertificateRequest"]
  CR --> ORD["Order"]
  ORD --> CH["Challenge<br/>HTTP-01 / DNS-01"]
  CH --> SOL["solver Pod or DNS record"]
  CR --> ARI["renewalInfo (RFC 9773)<br/>ACMEUseARI alpha"]
  CR --> SEC["Secret<br/>tls.crt · tls.key · ca.crt"]
  SEC --> SHIM["Ingress / Gateway / ListenerSet shim"]
  SEC --> SB["Spring Boot PEM bundle<br/>reload-on-update"]
  SEC --> ENV["Envoy SDS or watched_directory"]
  SEC --> NGN["NGINX + reloader"]
  CA["trust-manager Bundle"] --> TM["ConfigMap / Secret<br/>ca.crt"]
  TM --> SB
  TM --> ENV
```

- **Ingress, Gateway, and ListenerSet shims** create a Certificate from the resource that references a TLS Secret, and controllers such as ingress-nginx watch Secret changes to reload.
- **Applications mounting files** (Spring Boot, Envoy, NGINX) must reread them when the Secret updates; without a shell or watcher they do not. Section 5 covers this.
- **Trust bundles (CA certificates)** are distributed not through that same Secret but through a trust-manager `Bundle`. A `Bundle` is cluster-scoped; sources are Secrets/ConfigMaps in the trust-manager namespace, `inLine`, or `useDefaultCAs`; targets are ConfigMaps (default) or opt-in Secrets in every namespace.

### 3.6 Observability and Alerts

- `certmanager_certificate_challenge_status`, added in v1.19, exposes the Challenge stage (#7736).
- In v1.19 the `path` label was removed from the ACME client metrics and replaced by **`action`** (#8109), on `certmanager_http_acme_client_request_count` and `certmanager_http_acme_client_request_duration_seconds`. Dashboards and alerts that select on `path` go blank after upgrading; switch them to `action` first. Requests without an action get `unnamed_action`.
- In v1.19 the `CAInjectorMerging` feature reached beta and is on by default (#8017): `ca-injector` merges rather than overwrites an existing `ca.crt`.
- v1.19.0 had an unnecessary re-issuance bug right after upgrade, so use **v1.19.1 or later** (#8158).
- `certmanager_build_info` in v1.22 (#9552) makes controller, webhook, and cainjector versions visible at a glance.

Watch three alerts: ① how long a `Certificate` has been `Ready != True`, ② `status.renewalTime` has passed and `status.notAfter` has not moved, ③ less than one third of the lifetime remains until `status.notAfter`. If you enable ARI, include `status.acme.ari.lastError`.

## 4. TLS 1.3, mTLS, and a Zero-Downtime CA Rotation Runbook

### 4.1 TLS 1.3 in Practice

TLS 1.3 cuts the handshake to 1-RTT and uses only three AEAD cipher suites: `TLS_AES_128_GCM_SHA256`, `TLS_AES_256_GCM_SHA384`, and `TLS_CHACHA20_POLY1305_SHA256`, plus `TLS_AES_128_CCM_SHA256` for constrained environments. Key exchange is X25519, P-256, P-384, and so on; recent browsers and OpenSSL 3.5+ offer a hybrid post-quantum key exchange (X25519MLKEM768), which likewise negotiates only in TLS 1.3.

Note that **`ssl_ciphers` (NGINX) and Envoy's `cipher_suites` do not apply to TLS 1.3**. Both are for TLS 1.2 and below.

- **NGINX**: `ssl_protocols TLSv1.2 TLSv1.3;` (TLSv1.3 is included by default since 1.23.4). To name TLS 1.3 suites, pass an OpenSSL command with `ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256;`. Keep `ssl_ciphers` for TLS 1.2 to ECDHE and AEAD only.
- **Session resumption**: TLS 1.3 resumption rides on session tickets (PSK). `ssl_session_tickets off` disables tickets and therefore resumption (more latency, no ticket key management). If you keep tickets on, rotate keys with `ssl_session_ticket_key` and use `ssl_session_cache shared:SSL:10m`.
- **0-RTT early data**: `ssl_early_data on` is exposed to replay. If you enable it, inspect `$ssl_early_data` and return `425 Too Early` for non-idempotent requests.
- **CRL and short lifetimes instead of OCSP stapling**: as in section 1.3, Let's Encrypt certificates have no OCSP URL, so `ssl_stapling` only matters for other CAs. Client certificate revocation uses `ssl_crl`, and nginx loads that file **only when it reads its configuration**.
- **Envoy**: raise the floor with `tls_params.tls_minimum_protocol_version: TLSv1_3`. Without `alpn_protocols: ["h2", "http/1.1"]`, HTTP/2 is not negotiated. Delivering certificates through SDS (`tls_certificate_sds_secret_configs`) swaps them without breaking handshakes; with files, add `watched_directory` to the `DataSource` so changes are detected.

### 4.2 Adopting mTLS: Key Usages, Identity, and Authorization

mTLS checks the peer's identity with a **client certificate** in addition to the server certificate. Decide three things first.

1. **Who signs**: Kubernetes internal traffic uses a private CA, not a public one. Create an intermediate CA with a cert-manager CA-type `ClusterIssuer` (`spec.ca.secretName` pointing at a root/intermediate Secret with `tls.crt` and `tls.key`), and sign workload `Certificate`s with it. With a service mesh (Istio), the control plane issues and rotates workload certificates automatically (24-hour default TTL, adjustable with `proxyMetadata.SECRET_TTL`, up to 90 days). SPIFFE/SPIRE plays the same role.
2. **Usages (Extended Key Usage and Key Usage)**: server certificates use `server auth`; client certificates use `client auth` and `digital signature`. Since cert-manager v1.22, ECDSA and Ed25519 certificates omit `key encipherment` even with `spec.usages` empty, which matches RFC 8813 and RFC 8410. An RSA client certificate needs `key encipherment` only when a peer still uses TLS 1.2 RSA key exchange.
3. **Where identity comes from**: CN is legacy. Use a **SAN URI** (for example `spiffe://prod.example.com/ns/payments/sa/ledger`) or a SAN DNS name as identity, and have the application verify allowed SAN URIs and EKU in addition to chain validation. NGINX exposes `$ssl_client_s_dn` and `$ssl_client_verify`; Envoy can pin SANs with `match_typed_subject_alt_names`.

**Authentication is not authorization.** mTLS only tells you "this connection is payments/ledger"; what that service may do is a separate policy. Decide resource and method permissions with Spring Security `hasAuthority`, OPA, or RBAC (section 5.4).

Roll out gradually, starting from "request but do not require".

- NGINX: `ssl_verify_client optional;` plus `ssl_client_certificate` requests and verifies client certificates; have the application or a location reject `$ssl_client_verify != SUCCESS`. Then move to `ssl_verify_client on;`.
- Istio: keep `PeerAuthentication` at `PERMISSIVE` (the default) and promote to `STRICT` per workload or namespace (`portLevelMtls` for exceptions). Outbound uses Auto mTLS by default; to be explicit, set `trafficPolicy.tls.mode: ISTIO_MUTUAL` on the `DestinationRule`.
- Going `STRICT` immediately cuts off non-mesh clients or cron jobs without certificates. First drive non-mTLS requests to zero in metrics and logs, then promote.

### 4.3 NGINX and Envoy Configuration Examples

**NGINX** with TLS 1.3, mTLS (in `optional` transition mode), and upstream TLS verification:

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name api.example.com;

    ssl_certificate     /etc/tls/server/tls.crt;
    ssl_certificate_key /etc/tls/server/tls.key;

    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-RSA-CHACHA20-POLY1305;
    ssl_conf_command Ciphersuites TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256;
    ssl_prefer_server_ciphers off;
    ssl_session_tickets off;
    ssl_session_cache shared:SSL:10m;

    # Transition: request a certificate but allow none. Later switch to on.
    ssl_client_certificate /etc/tls/clients/ca-bundle.crt;
    ssl_verify_client optional;
    ssl_verify_depth 3;
    ssl_crl /etc/tls/clients/ca.crl;

    location /internal/ {
        if ($ssl_client_verify != SUCCESS) { return 401; }
        proxy_pass https://ledger:8443;
        proxy_ssl_verify on;
        proxy_ssl_trusted_certificate /etc/tls/upstream/ca.crt;
        proxy_ssl_name ledger.internal;
        proxy_ssl_server_name on;
    }
}
```

nginx **does not reread the `ssl_certificate`, `ssl_crl`, or `ssl_client_certificate` files by itself**. If you mount a cert-manager Secret as a volume, `nginx -s reload` must run after the files change. Controllers such as ingress-nginx reload when they see the Secret change; a self-run nginx needs a reloader (for example a stakater/reloader-style agent or sidecar) or its own watch script.

**Envoy** with TLS 1.3 and a required client certificate downstream, and a workload certificate from SDS upstream:

```yaml
static_resources:
  listeners:
  - name: ingress
    filter_chains:
    - transport_socket:
        name: envoy.transport_sockets.tls
        typed_config:
          "@type": type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.DownstreamTlsContext
          require_client_certificate: true
          common_tls_context:
            tls_params:
              tls_minimum_protocol_version: TLSv1_3
              tls_maximum_protocol_version: TLSv1_3
            alpn_protocols: ["h2", "http/1.1"]
            tls_certificate_sds_secret_configs:
            - name: server-cert
              sds_config:
                resource_api_version: V3
                api_config_source:
                  api_type: GRPC
                  transport_api_version: V3
                  grpc_services:
                  - envoy_grpc:
                      cluster_name: sds_server
            validation_context:
              trusted_ca:
                filename: /etc/tls/clients/ca.crt
                watched_directory:
                  path: /etc/tls/clients
              match_typed_subject_alt_names:
              - san_type: URI
                matcher:
                  exact: "spiffe://prod.example.com/ns/payments/sa/ledger"
  clusters:
  - name: ledger
    transport_socket:
      name: envoy.transport_sockets.tls
      typed_config:
        "@type": type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.UpstreamTlsContext
        common_tls_context:
          tls_params:
            tls_minimum_protocol_version: TLSv1_3
          alpn_protocols: ["h2"]
          tls_certificate_sds_secret_configs:
          - name: client-cert
            sds_config:
              path: /etc/envoy/sds.yaml
          validation_context:
            trusted_ca:
              filename: /etc/tls/upstream/ca.crt
            watched_directory:
              path: /etc/tls/upstream
```

With SDS (Secret Discovery Service), Envoy receives new secrets without breaking handshakes. With files, **without `watched_directory` it keeps using the old certificate until the config is reloaded**. `validation_context` and `validation_context_sds_secret_config` cannot be set together; to combine them use `combined_validation_context` (dynamic singular fields override, repeated fields are concatenated, booleans are ORed).

### 4.4 Four-Step Zero-Downtime Root CA Rotation

Internal PKI usually has three layers: **workload (leaf) certificates** (hours to days; Istio 24 hours, public certificates 45 days), **intermediate CAs** (months to years), and a **root CA** (years to a decade). Rotating leaves and intermediates is mostly transparent if the server sends the intermediate in its chain, because clients only need to trust the root. The **root CA** is the hard part: every client has the root in its trust store, so you can only remove the old root after everyone trusts the new one.

```mermaid
flowchart TD
  S1["1. Deploy dual-trust bundle<br/>old root + new root"] --> G1{"Does every trust store<br/>carry the new root?"}
  G1 -- "No" --> S1
  G1 -- "Yes" --> S2["2. Switch intermediate CA<br/>signed by new root, issue new leaves"]
  S2 --> G2{"Old-root chains<br/>down to zero?"}
  G2 -- "No: wait full leaf lifetime" --> S2
  G2 -- "Yes" --> S3["3. Deploy bundle without old root"]
  S3 --> G3{"Zero handshake errors,<br/>grace period passed?"}
  G3 -- "No" --> S3
  G3 -- "Yes" --> S4["4. Destroy old root key,<br/>delete rollback bundle"]
```

1. **Deploy the dual-trust bundle**: put the new root alongside the old root in every trust store. Add both root Secrets to `sources` of the trust-manager `Bundle` and sync it through `target` to ConfigMaps/Secrets in every namespace. Each consumer has its own path: Spring Boot rereads quietly with `reload-on-update`, Envoy via SDS or `watched_directory`, NGINX via a reloader, external partners via notice and confirmation. Confirm **every consumer holds the new root fingerprint** via `openssl` fingerprint comparison or file hashes before moving on.
2. **Switch the intermediate CA**: create a new intermediate CA signed by the new root, and start issuing leaves from it. Existing leaves remain valid under the old root chain because step 1 made clients trust both roots. No need to revoke old certificates.
3. **Wait and verify**: wait **the maximum leaf lifetime plus margin** so old-root leaves expire naturally — 47 days or more for public certificates, 24 hours or more for Istio workloads. Verify old-root chain usage is zero with handshake failure rates, certificate verification errors, and `openssl s_client` sampling or metrics. If anything remains, look for long-lived connections, manually configured servers, or cron jobs.
4. **Remove and retire the old root**: deploy the bundle without the old root and watch errors through a grace period. Then delete the old root private key and the rollback bundle. Keep the pre-removal bundle somewhere safe in case a rollback is needed before deletion.

- An example `Bundle`:
  ```yaml
  apiVersion: trust.cert-manager.io/v1alpha1
  kind: Bundle
  metadata:
    name: internal-root-ca
  spec:
    sources:
    - secret:
        name: root-ca-old
        key: tls.crt
    - secret:
        name: root-ca-new
        key: tls.crt
    target:
      configMap:
        key: ca.crt
      additionalFormats:
        pkcs12:
          key: ca.p12
  ```
- A bundle with `useDefaultCAs: true` also distributes public roots. When a public root changes, as with eMudhra, the default CA package image must be updated too (section 3.4).
- Intermediate CA rotation keeps the root, so sending the intermediate in the chain is enough; overlap old and new intermediates for signing, then retire the old one. Leaf rotation is entirely about having an automated path such as SDS or `reload-on-update`.

## 5. Spring Boot SslBundles Hot Reload and Outbound Pool Traps

### 5.1 Server mTLS with SslBundles

Spring Boot defines PEM and JKS bundles under `spring.ssl.bundle.*` and attaches them by name to the embedded server (Tomcat, Netty), `RestClient`, Kafka, Redis, and others.

```yaml
server:
  port: 8443
  ssl:
    bundle: web
    client-auth: need   # none | want | need
  http2:
    enabled: true

spring:
  ssl:
    bundle:
      pem:
        web:
          reload-on-update: true
          keystore:
            certificate: "file:/etc/tls/server/tls.crt"
            private-key: "file:/etc/tls/server/tls.key"
          truststore:
            certificate: "file:/etc/tls/clients/ca.crt"
        upstream:
          reload-on-update: true
          truststore:
            certificate: "file:/etc/tls/upstream/ca.crt"
```

- `keystore` is the certificate and key the server presents; `truststore` is the CA used to verify client certificates. `server.ssl.client-auth: need` requires a client certificate; `want` accepts one if present.
- Values can be a file path (starting with `file:`), `classpath:`, `base64:`, or PEM text containing `BEGIN`/`END`. For a mounted Kubernetes Secret use `file:/etc/tls/...`; `classpath:` inside the jar cannot rotate.
- Bundle names given through environment variables are always lowercased.
- `server.ssl.client-auth` defaults to `none`; with `need` and no truststore, validation fails at startup.

### 5.2 reload-on-update and the File Watcher

- Setting `spring.ssl.bundle.pem.<name>.reload-on-update: true` makes a file watcher reread the bundle when its files change. The **quiet period** is `spring.ssl.bundle.watch.file.quiet-period`, default `10s`, so it does not reread a file that cert-manager or kubelet is halfway through writing.
- The documentation lists **Tomcat and Netty embedded web servers** as the reload-compatible components. Already open connections keep the old certificate; **new connections** use the new one.
- The file watcher follows symlinks, so it detects both certbot's `/etc/letsencrypt/live/...` and the `..data` symlink swap of a projected Kubernetes Secret volume. Expect a delay of up to the kubelet sync period before the Secret lands on disk.
- Reload is documented **for the embedded web server only**. Outbound clients, Kafka, and database pools are not automatically rebuilt (section 5.3).

### 5.3 Outbound Connection Traps

`SslBundles.getBundle("upstream")` returns the bundle at that moment, and `createSslContext()` builds an `SSLContext` from the keys and trust store at that moment. Hence these common traps.

- **Caching `SSLContext` in a field**: create it once at startup and outbound calls keep using the old trust store and old client certificate even after the bundle reloads.
- **Long-lived pooled connections**: JDK `HttpClient`, Apache HttpClient, Reactor Netty, HikariCP, Kafka clients, and AWS SDKs keep connections open. A negotiated TLS session lives until the connection closes. For a server certificate rotation existing connections are fine until they expire, but for a **CA (trust store) rotation** you must rebuild the client or drain the pool so new connections use a new `SSLContext`. This is the same pool lifetime and idle cleanup problem covered in [Timeout and Connection Pool Design in Practice](/en/posts/timeout-and-connection-pool-design/).
- **Clients Spring builds for you**: `RestClientSsl.fromBundle("upstream")` or `HttpClientSettings.ofSslBundle(sslBundles.getBundle("upstream"))` builds the `ClientHttpRequestFactory` from the bundle at build time. If the bundle changes later, that factory is not rebuilt, so reflect a trust store rotation through a restart/rollout or by recreating the client. Example:

  ```java
  @Service
  public class LedgerClient {
      private final RestClient restClient;

      public LedgerClient(RestClient.Builder builder, SslBundles sslBundles) {
          HttpClientSettings settings = HttpClientSettings
              .ofSslBundle(sslBundles.getBundle("upstream"))
              .withReadTimeout(Duration.ofSeconds(2));
          ClientHttpRequestFactory factory =
              ClientHttpRequestFactoryBuilder.detect().build(settings);
          this.restClient = builder.baseUrl("https://ledger.internal:8443")
              .requestFactory(factory).build();
      }
  }
  ```

- **Kafka and Redis**: `spring.kafka.ssl.bundle` (Spring Boot 3.2+) and `spring.data.redis.ssl.bundle` apply the bundle when the client is created. Existing producers, consumers, and connections do not rebuild their `SSLContext`, so reflect CA rotation with a rolling restart. Use the shutdown order from [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/) and the stateless rollouts from [Spring Boot Docker Image Optimization](/en/posts/spring-boot-docker-image-optimization/) as safety nets.
- **Verification**: on the server, `openssl s_client -connect host:8443 -showcerts -tls1_3 </dev/null` shows the presented certificate and TLS version; on the client, `curl --cert client.crt --key client.key --cacert ca.crt https://host:8443/` or the JVM's `-Djavax.net.debug=ssl:handshake` shows which bundle is in use.

### 5.4 mTLS Principal Mapping and Authorization

Once Tomcat verifies a client certificate, the chain is available as the `javax.servlet.request.X509Certificate` request attribute (Jakarta), and Spring Security turns it into `X509Authentication` through `http.x509(...)`.

```java
@Bean
SecurityFilterChain security(HttpSecurity http) throws Exception {
    return http
        .authorizeHttpRequests(auth -> auth
            .requestMatchers("/internal/ledger/**").hasAuthority("SCOPE_ledger.write")
            .anyRequest().denyAll())
        .x509(x -> x
            .subjectPrincipalRegex("^$") // not CN; use the extractor below
            .x509PrincipalExtractor(new SanUriPrincipalExtractor()))
        .build();
}
```

- `subjectPrincipalRegex` defaults to reading the CN. CN is legacy and can collide, so supply an `X509PrincipalExtractor` that returns **the SAN URI itself** as the principal name.
- A verified certificate is still not an authorization. Map SAN service names to scopes or roles in a table and check them with `hasAuthority` or OPA. Do not mix this with human user authentication from [OAuth 2.0 and OIDC in Practice](/en/posts/oauth2-oidc-pkce-bff-design/).
- During certificate rotation, old and new client certificates must both be valid. While the trust store is a dual bundle and the server uses `client-auth: want` (steps 1–2 in section 4.4), both pass.

## 6. CoreDNS and ECH Troubleshooting, and a Checklist

### 6.1 ndots:5 — Why an External Lookup Goes Out Eight Times

Kubernetes writes a pod's `/etc/resolv.conf` like this.

```text
nameserver 10.96.0.10
search <namespace>.svc.cluster.local svc.cluster.local cluster.local
options ndots:5
```

`ndots:5` means "if the name has fewer than five dots, try search domains before treating it as an absolute name (FQDN)". The external API `api.stripe.com` has only two dots, so the resolver tries this order:

1. `api.stripe.com.<namespace>.svc.cluster.local`
2. `api.stripe.com.svc.cluster.local`
3. `api.stripe.com.cluster.local`
4. `api.stripe.com.`

Querying A and AAAA for each name sends **up to eight UDP packets**, and the first three are guaranteed NXDOMAIN. With glibc's default `timeout:5 attempts:2`, slow responses turn into second-scale latency. These wasted lookups also consume CoreDNS capacity and node conntrack/UDP ports.

Three fixes.

- **Lower `ndots` with `dnsConfig`**: `options: [{name: ndots, value: "2"}]`. `api.stripe.com` (two dots) goes straight to an FQDN lookup in two packets, while internal names like `payments.svc` (one dot) still try search domains first. Dropping to `ndots: 1` makes `payments.svc` resolve as an FQDN first and can break internal names, so pick 2 or 3 based on how many dots your apps' names have.
- **Trailing dot on endpoints**: a base URL like `https://api.stripe.com./` skips search expansion. However, the dot travels into Host/SNI and some servers or virtual hosts reject it, so test before using.
- **NodeLocal DNSCache**: run a cache agent on each node at `169.254.20.10` (link-local default) so pods hit the node cache directly. It cuts ClusterIP DNAT and conntrack; add-on charts usually inject `ndots: 3`.

### 6.2 Negative Caching and TTL Mismatch

Per RFC 2308, negative responses such as NXDOMAIN and NODATA are cached as well. The CoreDNS `cache` plugin defaults are **3600 seconds maximum for positive responses, 1800 seconds maximum for denial (negative), and 5 seconds minimum**.

```corefile
. {
    cache 300 {
        denial 9984 60 5     # cap negative responses at 60s
        serve_stale 1h
        servfail 5s
    }
    forward . /etc/resolv.conf
}
```

- `cache 300` is a cap, not a minimum. **It does not extend TTL.** A record upstream gives with a 30-second TTL is cached for 30 seconds even with `cache 600`. Conversely `MINTTL` (default 5) raises short TTLs to at least 5 seconds.
- `servfail` is cached for 5 seconds by default (up to 5 minutes; 0 disables), and `serve_stale` serves expired entries for up to 1 hour by default during upstream trouble. Good for outages, but it can keep serving the old address during failover.
- `keepttl` returns the original TTL without aging it; the documentation advises against it when CoreDNS is caching records it is not authoritative for, because downstream caches then hold stale answers longer.

A common misconception: **even if the CoreDNS cache maximum exceeds the authoritative TTL, CoreDNS does not extend the TTL**. A record with a 60-second TTL is cached for 60 seconds. What actually makes old addresses linger after failover or blue-green switches:

1. CoreDNS options such as `keepttl` and `serve_stale`.
2. **Client caches**: JVM `InetAddress` caching defaults to 30 seconds for success and 10 seconds for failure, and some images set `networkaddress.cache.ttl` to `-1`. Long-lived pooled connections keep using the old IP regardless of TTL.
3. Managed DNS, proxies, CDNs, and the TTL set on the record itself.

So set the authoritative TTL to the failover time you want (for example 30–60 seconds) and align `networkaddress.cache.ttl` and pool idle time so clients look up again. If a `startupProbe` or `readinessProbe` message contains `no such host`, suspect DNS first; see [Kubernetes Probes and Resource Limits in Practice](/en/posts/k8s-probes-and-resources-design/).

**New records and cached NXDOMAIN** have the same root. If a new pod starts and its startup probe gets `no such host` before the wildcard `*.apps.example.com` DNS record is created, CoreDNS caches that NXDOMAIN for up to 1800 seconds. After the record exists, new pods work while existing pods or node caches still hold the NXDOMAIN.

- Create the record **first**, then the workload. In GitOps, put the DNS resource in an earlier sync wave than the pods.
- Lower `denial` TTL to 60 seconds or less for changing zones, or turn off negative caching with `disable denial <zone>`.
- For blue-green or canary deploys where names change per revision, use a fresh name so it does not collide with a cached NXDOMAIN (same for pods scaled by [Kubernetes HPA, KEDA, Karpenter](/en/posts/k8s-autoscaling-hpa-keda-karpenter-design/)).
- Give probes enough `failureThreshold` and `periodSeconds` to absorb DNS propagation and alert on DNS failures separately from unhealthy services.

### 6.3 The Encrypted Client Hello (ECH) Trap

TLS 1.3 encrypts most of the handshake, but **SNI is plaintext**. ECH, RFC 9849 (TLS Encrypted Client Hello), encrypts sensitive fields such as SNI and ALPN.

- Structure: the client encrypts a `ClientHelloInner` containing the real host name with HPKE and places it inside a `ClientHelloOuter`. The outer SNI is a public name (`publicName`), and extension type **`0xfe0d`** (`encrypted_client_hello`) is visible in plaintext.
- Configuration delivery: the server advertises the ECHConfigList in the `ech` SvcParameter of an `HTTPS` DNS record (RFC 9460, type 65). The client fetches it via HTTPS records and encrypted DNS such as DoH, DoT, or DoQ. With plaintext DNS an observer sees the host name anyway, so ECH only makes sense alongside encrypted DNS.
- Rejection handling: if the server cannot decrypt ECH it completes the handshake with `ClientHelloOuter` (ECH rejected); the client retries with updated configuration.
- Anonymity set: ECH hides which server is the target among servers sharing the same `publicName`, IP, and TLS configuration. It does not hide the destination IP.

In practice the blocker is less "the feature will not turn on" and more **middleboxes cutting the connection when they see ECH**. TCP/443 DPI middleboxes that see the `0xfe0d` extension in the ClientHello or an outer SNI outside policy have been observed injecting TCP RST or TLS alerts. QUIC/HTTP3 puts the ClientHello inside QUIC Initial packets over UDP/443 and often bypasses such middleboxes (QUIC Initial keys derive from the connection ID so DPI can parse them, but TCP DPI usually does not look at UDP).

Diagnostic order.

1. Check the `HTTPS` record and its `ech=` value. If absent, the server does not advertise ECH.
2. Check that the client uses encrypted DNS (DoH, etc.) and negotiates TLS 1.3. ECH is TLS 1.3 only.
3. Compare TCP/443, where the connection is **reset right after the ClientHello**, against UDP/443 (HTTP/3). If HTTP/3 works, the path's DPI or firewall blocks ECH.
4. Decide policy for blocked networks: give up ECH and expose SNI, prefer HTTP/3, or guide users to change networks. Clients retry without ECH after a rejection, but a raw RST prevents even that retry.
5. On the server, verify the `publicName` certificate is valid, and that the ECHConfig `config_id` and key rotation line up with the HTTPS record TTL. Rotating keys while DNS TTL is long leaves clients failing with stale configuration.

### 6.4 Diagnostic Flow

```mermaid
flowchart TD
  START["Service call failing"] --> Q1{"DNS lookup failing?<br/>no such host"}
  Q1 -- "Yes" --> Q2{"External domain with<br/>search expansion visible?"}
  Q2 -- "Yes" --> R1["dnsConfig ndots:2<br/>or FQDN trailing dot"]
  Q2 -- "No" --> Q3{"New record but<br/>NXDOMAIN was cached?"}
  Q3 -- "Yes" --> R2["Lower denial TTL<br/>create records first, relax probes"]
  Q3 -- "No" --> R3["Check CoreDNS forward and plugins<br/>5s servfail cache"]
  Q1 -- "No" --> Q4{"TCP 443 reset<br/>right after ClientHello?"}
  Q4 -- "Yes" --> Q5{"ClientHello carries<br/>ECH 0xfe0d extension?"}
  Q5 -- "Yes" --> R4["ECH middlebox block<br/>compare HTTP/3 UDP 443"]
  Q5 -- "No" --> R5["Check SNI, certificate,<br/>firewall policy"]
  Q4 -- "No" --> R6["TLS handshake logs<br/>chain, alerts, trust bundle"]
```

### 6.5 Adoption and Operations Checklist

**Certificate lifetimes and ACME**

- [ ] Removed hardcoded 60/80/83-day renewal intervals; renew via ARI or about two thirds of the lifetime (`renewBeforePercentage: 33`).
- [ ] Chose `tlsserver` or `shortlived` in `spec.acme.profile` and checked it against the Let's Encrypt directory `meta.profiles`.
- [ ] Put the 2027-02-10 (64 days), 2027-03-15 (100 days), and 2028-02-16 (45 days) transitions on the monitoring and runbook calendar.
- [ ] Removed reliance on OCSP stapling and OCSP Must-Staple; moved to CRL and short lifetimes.
- [ ] Have alerts on `notAfter` and renewal time, and on renewal failure. For a 6-day certificate, a failed renewal is an outage.

**cert-manager**

- [ ] Running v1.20.5, v1.21.4, or v1.22.0, and not staying on `.0` releases such as 1.21.0 or 1.19.0.
- [ ] Reviewed namespace users with `cert-manager-edit` and any tooling creating Challenge/Order directly (`GHSA-8rvj-mm4h-c258`).
- [ ] trust-manager and `useDefaultCAs` bundles include the eMudhra patch (v0.26.0 or later).
- [ ] Before v1.22, checked ECDSA `size`, `spec.usages`, `literalSubject`, pinned solver images, and removed Helm values.
- [ ] Updated dashboards and alerts for the `path` → `action` metric label change.
- [ ] Watch `Ready`, `renewalTime`, `notAfter`, and `status.acme.ari.lastError`.

**TLS 1.3, mTLS, and CA rotation**

- [ ] Set the TLS 1.3 floor and ALPN (`h2`), and separated `ssl_ciphers` for TLS 1.2.
- [ ] Server certificates use `server auth`; client certificates use `client auth` and `digital signature`; SAN URI is the identity.
- [ ] Drove non-mTLS calls to zero before moving `optional`/`PERMISSIVE` to `on`/`STRICT`.
- [ ] Prepared the four-step root CA runbook (dual bundle → intermediate switch → wait leaf lifetime, confirm old chains zero → remove old root) and a rollback bundle.
- [ ] Verified the path by which NGINX, Envoy, and Spring Boot actually read new certificates and CRLs (reloader, SDS, `watched_directory`, `reload-on-update`).

**Spring Boot, DNS, and ECH**

- [ ] Set `spring.ssl.bundle.pem.<name>.reload-on-update=true` and `quiet-period`, and verified with `openssl s_client` that Tomcat/Netty serves the new certificate.
- [ ] Have a rollout or recreation path so outbound `SSLContext` caches, long-lived pools, and Kafka/Redis clients pick up CA rotation.
- [ ] Applied `dnsConfig ndots` tuning, FQDN endpoints, or NodeLocal DNSCache to pods with many external calls.
- [ ] Checked CoreDNS `denial` TTL, `serve_stale`, `keepttl`, and JVM DNS caching (30s/10s).
- [ ] If using ECH, decided the policy for HTTPS records, encrypted DNS, TLS 1.3, `publicName`, key rotation, and middlebox blocking.

The direction is clear. Certificates get shorter, manual work shrinks, and the time between a broken automation and an outage shrinks with it. Automate **issuance and renewal** with cert-manager and Let's Encrypt profiles, separate **identity and authorization** with TLS 1.3, SAN URIs, and staged mTLS, keep **delivery** unbroken with `reload-on-update`, SDS, and reloaders, and check the DNS path (`ndots:5` and negative caching) and ECH along the way — then the move from 45 to 47 days passes without a major change.
