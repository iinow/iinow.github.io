---
layout: post
title: "Kubernetes Gateway API in Production: From Ingress-NGINX Retirement to HTTPRoute, Canary, TLS, and Envoy Gateway"
summary: "Gateway API in practice: three-layer roles, v1.4–v1.7 Standard features, canary, timeouts, retries, TLS, five Ingress-NGINX pitfalls, Envoy Gateway policies."
image: /img/og/kubernetes-gateway-api-design-en.png
image_alt: "Kubernetes Gateway API in Production: From Ingress-NGINX Retirement to HTTPRoute, Canary, TLS, and Envoy Gateway"
category: Dev
lang: en
ref: kubernetes-gateway-api-design
permalink: /en/posts/kubernetes-gateway-api-design/
---

<dl class="facts">
  <div><dt>Ingress-NGINX</dt><dd>2026.03</dd></div>
  <div><dt>Gateway API</dt><dd>v1.7</dd></div>
  <div><dt>Retry</dt><dd>v1.7</dd></div>
  <div><dt>ReferenceGrant</dt><dd>v1</dd></div>
</dl>

## “In March 2026, Ingress-NGINX stops getting security patches”

Open almost any cluster and an `ingress-nginx` pod is running somewhere. It was the de facto standard Ingress controller from Kubernetes' early days, and a long list of managed Kubernetes platforms shipped it as an add-on.

On November 12, 2025, Kubernetes SIG Network and the Security Response Committee announced the retirement of Ingress NGINX.

> Best-effort maintenance will continue until March 2026. Afterward, there will be no further releases, no bugfixes, and no updates to resolve any security vulnerabilities that may be discovered.

The catch is that **Ingress-NGINX already deployed keeps working**. Helm charts and container images stay available. Nothing breaks on retirement day, so it is easy to walk past without noticing. On January 29, 2026, the Steering Committee and the Security Response Committee issued a joint statement, citing Datadog research that about 50% of cloud native environments rely on this tool, and put it plainly: “You have two months left to prepare.”

One command tells you whether your cluster is affected.

```bash
kubectl get pods --all-namespaces \
  --selector app.kubernetes.io/name=ingress-nginx
```

**F5's NGINX Ingress** is a separate project with a similar name. The community is retiring only **Ingress-NGINX**; the two share NGINX as a data plane and are otherwise unrelated. Cloud vendors sometimes stretch support on their side — AKS, for example, said its Application Routing add-on gets critical security patches only through November 2026. That extends the vendor's lifetime for the tool, not the open-source project's security coverage.

This post is the design that comes after that decision: why Gateway API is called the successor to Ingress (three-layer separation of roles), what moved to Standard from v1.4 to v1.7, how to use HTTPRoute for canary, timeouts, retries, and TLS, the five pitfalls you will hit migrating from Ingress-NGINX along with Ingress2Gateway 1.0, and finally an implementation comparison plus Envoy Gateway's extension policies. For the shutdown sequence, see [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/); for pod health checks, see [Kubernetes Probes and Resources](/en/posts/k8s-probes-and-resources-design/).

## 1. Why Gateway API Now — Ingress-NGINX Retirement and Three Layers of Roles

### 1.1 Maintenance ends in March 2026

The announcement is specific. Best-effort maintenance runs until March 2026; after that, no releases, no bug fixes, no security vulnerability updates. The GitHub repositories become read-only and stay for reference, while existing installations, Helm charts, and images remain usable. InGate, the replacement controller the maintainers had hoped to build, never matured enough and is retired with it.

The announcement names two reasons. One is staffing: for years, one or two people maintained the project on evenings and weekends. The other is technical debt created by flexibility itself.

> What were once considered helpful options have sometimes come to be considered serious security flaws, such as the ability to add arbitrary NGINX configuration directives via the “snippets” annotations. Yesterday's flexibility has become today's insurmountable technical debt.

Annotations that inject raw NGINX configuration, such as `configuration-snippet`, were powerful; now they are classified as security flaws. The recommendation is clear: if you must stay on Ingress, move to another controller; otherwise move to **Gateway API, “the modern replacement for Ingress.”**

### 1.2 Annotations piled on one Ingress vs. three separate layers

The Ingress API is simple. Implementations bent that simplicity to push their own features into **annotations, ConfigMaps, and CRDs**. Rewrites, regex, timeouts, body size, CORS all became string keys like `nginx.ingress.kubernetes.io/...`, and a single key could have side effects across the whole host (those are the pitfalls in section 4.1).

Gateway API solves this by **splitting ownership by role**.

- **`GatewayClass`** — belongs to the infrastructure provider. It names the controller (data plane) that handles this class. It corresponds to Ingress's `ingressClassName`, but it is a cluster-scoped resource a cluster admin declares once.
- **`Gateway`** — belongs to the cluster operator (platform team). It defines listeners (port, protocol, hostname), TLS certificates, addresses, and which namespaces' routes may attach (`allowedRoutes`).
- **Route resources** — belong to application developers. `HTTPRoute`, `GRPCRoute`, and `TLSRoute` (v1 since v1.5), plus `TCPRoute` and `UDPRoute` (v1 since v1.6), carry path and header matching, filters, and backend weights.

```mermaid
flowchart TD
  GC["GatewayClass<br/>infra provider · controller"] --> GW["Gateway<br/>platform team · listeners · TLS · addresses"]
  GW --> HR["HTTPRoute<br/>app team · path · header matching"]
  GW --> GR["GRPCRoute<br/>gRPC routing"]
  GW --> TR["TLSRoute<br/>SNI passthrough"]
  HR --> SVC["Service<br/>app namespace"]
  GR --> SVC
  TR --> SVC
  RG["ReferenceGrant<br/>cross-namespace permission"] -.-> HR
  RG -.-> GW
```

Cross-namespace references are allowed explicitly with **`ReferenceGrant`**. If an `HTTPRoute` in `app-ns` points to a Service in `backend-ns`, the ReferenceGrant lives in **the namespace of the referenced resource (`backend-ns`)**. The owner of the resource decides who (which namespace, which kind) may reference it.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: ReferenceGrant
metadata:
  name: allow-app-routes
  namespace: backend-ns        # namespace of the referenced Service
spec:
  from:
  - group: gateway.networking.k8s.io
    kind: HTTPRoute
    namespace: app-ns
  to:
  - group: ""
    kind: Service
    name: orders-api
```

The spec states that “all cross-namespace references in Gateway API (with the exception of cross-namespace Gateway-route attachment) require a ReferenceGrant.” Without a grant, implementations must reject the reference; when a grant is removed, they must revoke access it had allowed. The same applies when a Gateway or HTTPRoute points to a Secret (certificate) or Service in another namespace. ReferenceGrant moved to `v1` in v1.5, so the version is `apiVersion: gateway.networking.k8s.io/v1`.

## 2. Gateway API v1.4 to v1.7 — What Changed in the Standard Channel

Gateway API ships in two channels. **Standard** is the GA channel, where APIs follow the promise of no breaking changes. **Experimental** uses versions like `v1alpha2` that change more often. Over the year since v1.4, what entered Standard reshaped the practical choices.

### 2.1 Release timeline

| Version | Date | Promoted to Standard |
|---|---|---|
| v1.4 | 2025-10-06 | `BackendTLSPolicy`, `supportedFeatures`, Route rule `name` |
| v1.5 | 2026-02-27 | `TLSRoute` v1, `ListenerSet`, CORS filter, `ReferenceGrant` v1 |
| v1.6 | 2026-06-29 | `TCPRoute`·`UDPRoute` v1, experimental API group split |
| v1.7 | 2026-10-29 | HTTPRoute `retry` (`codes`·`attempts`·`backoff`) |

If an older example still shows `apiVersion: gateway.networking.k8s.io/v1beta1`, it is stale; resources that graduated to v1 use `v1`. Also, installing CRDs ahead of your implementation can let the controller silently ignore resources it does not know. Align both versions before upgrading, and use `GatewayClass.status.supportedFeatures` to verify what is actually supported.

### 2.2 v1.4 — TLS from Gateway to backend, BackendTLSPolicy

The headline of v1.4 (2025-10-06) is **`BackendTLSPolicy`** reaching Standard. Before that, Gateway API had no standard API for encrypting the hop from the Gateway to the backend.

- It targets a Service via `targetRefs`, and the policy must live in the **same namespace as the Service** (to avoid sharing trust across namespace boundaries).
- `validation.hostname` is used as the **SNI** when the Gateway connects to the backend and, by default, for certificate verification too.
- When `subjectAltNames` is set, `hostname` is used only for SNI and verification runs against the SAN list. A maximum of **5** SANs is allowed, of type Hostname or URI. If you want the `hostname` value verified as well, include it in the SAN list.
- The CA is given either through `caCertificateRefs` (up to 8 in v1.4, raised to 16 in v1.6) or `wellKnownCACertificates: System`.

The same release promoted **`GatewayClass.status.supportedFeatures`**. The implementation declares what it supports, and the conformance suite runs tests according to that list. Questions like “does this implementation support `HTTPRouteRetryCodes`?” get answered from cluster status instead of documentation.

```bash
kubectl get gatewayclass <name> \
  -o jsonpath='{.status.supportedFeatures}'
```

Third, route rules gained a **`name`** field (`HTTPRouteRule` and `HTTPRouteMatch` in v1.4, with uniqueness validation in the Standard channel from v1.7). Status messages, logs, and policy `sectionName` targets can refer to a specific rule, so naming rules on multi-rule routes makes operations easier.

### 2.3 v1.5 — ReferenceGrant v1, TLSRoute v1, ListenerSet, CORS

v1.5 (2026-02-27) promoted a batch of experimental features to GA: `ListenerSet`, `TLSRoute`, the HTTPRoute CORS filter, client certificate validation, certificate selection for Gateway TLS origination, and `ReferenceGrant`.

- **`TLSRoute` v1** — routes by the **SNI** the client sends in the TLS handshake. A TLS listener runs in one of two modes, `Passthrough` or `Terminate`. In Passthrough the encrypted byte stream is proxied as-is, so the Gateway sees neither private keys nor plaintext. That fits mutual TLS where endpoints verify each other directly, or environments that cannot store certificates on the Gateway. TLSRoute's CEL validation requires Kubernetes 1.31 or newer.
- **`ListenerSet`** — a bundle of listeners attached to a Gateway. It lifts the 64-listener-per-Gateway limit and lets a platform team delegate listener ownership to app teams. The parent Gateway must allow it through `allowedListeners`; **the default is no**. ReferenceGrants attached to a Gateway are not inherited by child ListenerSets.
- **HTTPRoute CORS filter** — declares `allowOrigins` (a wildcard `*` or semi-specified origins like `https://*.bar.com`), `allowMethods`, `allowHeaders`, `exposeHeaders`, `allowCredentials`, and `maxAge` as a route rule filter. No more imitating an `enable-cors` annotation with separate tooling.
- **Client certificate validation (GEP-91)** and **certificate selection for Gateway TLS origination (GEP-3155)** also became Standard.

There is an upgrade snag. Installing v1.5 Standard CRDs over v1.4 or earlier Experimental CRDs makes existing Experimental `TLSRoute` (`v1alpha2`) objects unusable. v1.5 also ships a ValidatingAdmissionPolicy named **`safe-upgrades.gateway.networking.k8s.io`** that blocks two things: installing Experimental CRDs on top of Standard CRDs, and downgrading below v1.5 after v1.5 is installed. The release note says to delete that VAP first if you really need to.

### 2.4 v1.6 to v1.7 — retries reach Standard

v1.6 (2026-06-29) widened the scope to L4. `TCPRoute` and `UDPRoute` graduated to `v1`, and new experimental resources now live in the **`gateway.networking.x-k8s.io`** group with an `X` prefix (`XBackend`, `XMesh`) instead of sharing the standard group with only a different version string. The `BackendTLSPolicy` CA reference limit rose from 8 to 16.

In v1.7 (2026-10-29), **HTTPRoute `retry` finally reached Standard**, with three fields: `codes`, `attempts`, and `backoff`.

- `codes` — HTTP status codes that trigger a retry. `500`, `502`, `503`, and `504` are always supported; other codes depend on the implementation.
- `attempts` — the maximum number of retries **beyond the initial request**. It defaults to 1; `2` allows up to three requests total. v1.6 briefly enforced a minimum of 1, and v1.7 lowered it back to 0, where `0` disables retries for that rule.
- `backoff` — the **base interval** between retries (`100ms`, `1s`). The actual curve and jitter are implementation-specific, and implementations that retry immediately may not advertise support for this field. The spec describes exponential backoff with jitter as the typical implementation.

The spec also separates which connection errors should be retried: failures where the connection was never established (connect timeout, connection refused, TLS handshake failure) or where the backend rejected the request **before processing** (HTTP/2 `REFUSED_STREAM`, gRPC `UNAVAILABLE`) are recommended for retry, while failures where the request may already have been processed (a reset after sending the request) should not be retried by default — they are unsafe for non-idempotent requests. These behaviors are split into the conformance features `HTTPRouteRetryCodes` and `HTTPRouteRetryConnectionError`, visible in the implementation's `supportedFeatures`.

## 3. HTTPRoute in Practice — Canary, Timeouts and Retries, TLS

### 3.1 Canary by weight, pre-validation by header

Traffic splitting uses `weight` on `backendRefs`. Weights are **proportional, not percentages**, default to 1, and a single backend receives 100% regardless of weight. Adding a header-matching rule expresses the canary sequence “test traffic to the new version first, then raise the weight.” More specific matches win, so a request with `x-canary: true` hits the header rule before the weighted rule.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: HTTPRoute
metadata:
  name: orders-canary
  namespace: app-ns
spec:
  parentRefs:
  - name: prod-gateway
    sectionName: https
  hostnames:
  - orders.example.com
  rules:
  - name: canary-header
    matches:
    - headers:
      - name: x-canary
        value: "true"
    backendRefs:
    - name: orders-v2
      port: 8080
  - name: weighted-split
    matches:
    - path:
        type: PathPrefix
        value: /v1/orders
    filters:
    - type: RequestMirror
      requestMirror:
        backendRef:
          name: orders-v2-shadow
          port: 8080
    backendRefs:
    - name: orders-v1
      port: 8080
      weight: 90
    - name: orders-v2
      port: 8080
      weight: 10
```

The `RequestMirror` filter clones the request to another backend and ignores the response. Since v1.2, `percent` (an integer) or `fraction` mirrors only part of the traffic, which is handy for comparing error rates and latency on the new version. Mirroring is a side effect and does not delay the client response, but mirrored requests should go only to read-only paths like `GET` so a write is not duplicated on the backend.

### 3.2 timeouts and retry — bound the whole request, keep each attempt short

`timeouts` has been Standard since v1.2. `request` is the total time to answer a client request; `backendRequest` is the time for a **single attempt** from the Gateway to the backend. `backendRequest` cannot exceed `request`, and `0s` disables that timeout.

```yaml
    timeouts:
      request: 2s
      backendRequest: 500ms
    retry:
      codes: [503, 504]
      attempts: 2
      backoff: 100ms
```

The rule when combining `retry` with timeouts matters: **if `request` is set, the initial request and every retry must finish within that duration.** Retries still in progress are canceled and the Gateway returns a timeout error. `backendRequest` applies per attempt: an attempt without a response within 500ms is cut off and the next one is scheduled.

Do the arithmetic: 500ms × 3 attempts (1 initial + 2 retries) = 1.5s, plus two 100ms backoffs = 1.7s, which fits inside `request: 2s`. The official guide example (`request: 2s`, `backendRequest: 500ms`, `attempts: 3`) works out to 500ms × 4 = 2.0s, leaving no room for backoff. When adding retries, compute **“attempts × backendRequest + backoffs < request”** yourself and pick the numbers from that.

Be careful with `retry` on non-idempotent requests (a `POST` without an idempotency key). The spec tells implementations not to retry by default where the request may have been processed, but connection-error retries or implementation settings can still cause duplicates. For payment or order paths, do not rely on gateway retries alone; pair them with [idempotency keys](/en/posts/idempotency-key-design/) and the principles in [Circuit Breaker and Retry in Practice](/en/posts/circuit-breaker-and-retry-design/) on the application side. For layered timeout budgets, see [Timeouts and Connection Pools in Practice](/en/posts/timeout-and-connection-pool-design/).

### 3.3 Three TLS models — Terminate, Passthrough, Re-encryption

Gateway API lays out TLS in three models.

```mermaid
flowchart TD
  C["Client TLS connection"] --> Q{"Does the Gateway<br/>decrypt?"}
  Q -->|"Yes · cert on Gateway"| T["Terminate<br/>edge termination"]
  Q -->|"No · SNI only"| P["TLSRoute Passthrough<br/>end-to-end encryption"]
  T --> B{"Encrypt again<br/>to the backend?"}
  B -->|"No"| H["HTTP backend traffic"]
  B -->|"Yes · BackendTLSPolicy"| R["Re-encryption<br/>terminate then re-encrypt"]
```

**Edge Terminate** is the common case. A Gateway listener with `mode: Terminate` holds the certificate, decrypts, and forwards HTTP to the backend.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: Gateway
metadata:
  name: prod-gateway
  namespace: infra
spec:
  gatewayClassName: envoy-gateway
  listeners:
  - name: https
    protocol: HTTPS
    port: 443
    hostname: orders.example.com
    tls:
      mode: Terminate
      certificateRefs:
      - kind: Secret
        name: orders-tls
    allowedRoutes:
      namespaces:
        from: Selector
        selector:
          matchLabels:
            gateway-access: "true"
```

**End-to-End Passthrough** has no certificate on the Gateway: it looks only at SNI and hands off through a `TLSRoute`. The listener uses `mode: Passthrough`, and `TLSRoute` attaches to it.

**Re-encryption** mixes the two. The Gateway terminates (`Terminate`) and then encrypts the backend hop again. The `BackendTLSPolicy` from 2.2 configures that hop.

```yaml
apiVersion: gateway.networking.k8s.io/v1
kind: BackendTLSPolicy
metadata:
  name: orders-upstream-tls
  namespace: app-ns             # same namespace as the Service
spec:
  targetRefs:
  - group: ""
    kind: Service
    name: orders-api
  validation:
    hostname: orders-api.app-ns.svc.cluster.local
    wellKnownCACertificates: System
```

In short: **need path routing → Terminate (optionally with BackendTLSPolicy); need end-to-end encryption or cannot store keys on the Gateway → Passthrough.** When integrating with a service mesh that uses an internal CA or stamped certificates, look at the TLS termination point and load-balancing layer together, as covered in [gRPC in Practice](/en/posts/grpc-production-design/).

## 4. Five Ingress-NGINX Migration Pitfalls and Ingress2Gateway 1.0

### 4.1 Five pitfalls — the translation looks right, the behavior differs

The dangerous part of moving from Ingress to HTTPRoute is not a wrong YAML file; it is **the same YAML behaving differently**. Here are the five behaviors collected in the Kubernetes blog “Before You Migrate: Five Surprising Ingress-NGINX Behaviors You Need to Know” (2026-02-27).

**① Regex matches are prefix-based and case-insensitive**

Ingress-NGINX regex matching is a **prefix match that ignores case**. With `use-regex: "true"` and a pattern like `/[A-Z]{3}`, any path starting with three letters — `/uuid`, `/uuid/other` — matches. Envoy-based implementations such as Istio, Envoy Gateway, and Kgateway do a **full, case-sensitive** `RegularExpression` match. Copying the pattern as-is means `/uuid` gets a 404. To keep the old behavior, write it explicitly: `(?i)/[a-z]{3}.*`.

**② `use-regex: "true"` propagates to every path on the host**

One Ingress with `use-regex: "true"` makes **every path in every Ingress on that host** a regex. An `Exact` path `/Header` (a typo for `/headers`) becomes a case-insensitive prefix regex, and `/headers` matches it. Gateway API does not silently interpret `Exact` or `Prefix` as regex, so a straight translation returns 404 for `/headers`. To keep the behavior deliberately, switch to `RegularExpression` with `(?i)/Header`; otherwise fix the typo and keep `Exact` `/headers`.

**③ `rewrite-target` implicitly turns on regex**

If any Ingress on a host has `nginx.ingress.kubernetes.io/rewrite-target`, **the whole host is treated as regex** even without `use-regex`. Gateway API's `URLRewrite` filter does no such implicit conversion, so typo paths that happened to match in Ingress-NGINX return 404 from the HTTPRoute.

**④ Requests without a trailing slash get a 301 redirect**

For an Ingress with `Exact` `/my-path/`, a request to `/my-path` receives a 301 to `/my-path/` instead of a 404. A conformant Gateway API implementation **does not silently create any redirects**. If clients depend on that 301, declare it on the HTTPRoute with a `RequestRedirect` filter.

```yaml
  rules:
  - matches:
    - path:
        type: Exact
        value: /my-path
    filters:
    - type: RequestRedirect
      requestRedirect:
        statusCode: 301
        path:
          type: ReplaceFullPath
          replaceFullPath: /my-path/
  - matches:
    - path:
        type: Exact
        value: /my-path/
    backendRefs:
    - name: my-service
      port: 8000
```

**⑤ URL normalization varies by implementation**

Ingress-NGINX **normalizes URLs** before matching: removes `.` segments, applies `..` to drop the previous segment, and collapses consecutive slashes (`//`) — per RFC 3986 §6.2. Gateway API does not standardize URL normalization. Istio, Envoy Gateway, and Kgateway normalize `.` and `..` by default, but details differ between implementations. For items like `//` collapsing where defaults vary, check the implementation documentation and test with real requests containing `..`, `//`, and `.`.

All five share the same property: **they fail silently and differently.** Before migrating, send the same list of `curl` requests to both Ingress-NGINX and the new Gateway and compare status codes and `Location` headers.

### 4.2 Ingress2Gateway 1.0 — the tool translates, you decide

**Ingress2Gateway** is the SIG Network tool that keeps you from facing those pitfalls by hand. Its 1.0 release, announced March 20, 2026, expanded Ingress-NGINX support considerably. Before 1.0 it translated only three annotations; 1.0 handles **more than 30 common annotations** including CORS, backend TLS, regex matching, and path rewrite. It also includes controller-level integration tests that bring up a real Ingress-NGINX controller and multiple Gateway API controllers, then compare runtime behavior — routing, redirects, rewrites — for each supported annotation and representative combinations.

```bash
ingress2gateway print --providers=ingress-nginx --all-namespaces > gwapi.yaml
# include implementation extensions as well
ingress2gateway print --providers=ingress-nginx --namespace my-api \
  --emitter envoy-gateway > gwapi.yaml
```

The real value is in the **warning log**, not just the generated manifest. It emits a WARN that `configuration-snippet` is unsupported and that `proxy-body-size` has no standard Gateway API equivalent. `proxy-read-timeout` and `proxy-send-timeout` get a warning that a best-effort translation went into `timeouts.request`. Regex paths come out as patterns like `(?i)/users/(\d+).*` that preserve Ingress-NGINX's case-insensitive prefix semantics, with an INFO message saying you may want to change it. The official blog advises that most organizations should remove the leading `(?i)` and trailing `.*` to get exact, case-sensitive matching. It also warns that URL normalization is not standardized by Gateway API.

Do not cut over in one step. The Gateway API user guide recommends keeping Ingress-NGINX in place, **running the Gateway alongside it with a different external IP**, and shifting hosts with weighted DNS once each is verified.

```mermaid
flowchart TD
  A["Ingress inventory<br/>audit every annotation"] --> B["ingress2gateway print<br/>--providers=ingress-nginx"]
  B --> C["Review warnings<br/>unsupported annotations"]
  C --> D["Fix HTTPRoutes<br/>regex · rewrite · redirect"]
  D --> E["Run in parallel<br/>Ingress · Gateway on separate LB IPs"]
  E --> F["Weighted DNS<br/>gradual traffic shift"]
  F --> G["Verify, then<br/>remove Ingress"]
```

## 5. Implementation Comparison and Envoy Gateway Extension Policies

### 5.1 Four implementations at a glance

Gateway API is only an API; the data plane is up to the implementation. Four commonly compared choices:

- **Envoy Gateway** — built on Envoy Proxy. Its own CRDs, `BackendTrafficPolicy` and `SecurityPolicy`, handle rate limiting, circuit breaking, retries, and JWT/OIDC **declaratively**. It is considered the implementation with the most complete policy API.
- **Cilium Gateway** — an eBPF-based implementation inside the Cilium CNI. It processes L3/L4/L7 in the kernel, giving high performance and tight coupling with network policy. It requires **`kubeProxyReplacement=true`** (and `l7Proxy=true`), and HTTP rate limiting is not supported (issue #33500), so you need another mechanism for that.
- **NGINX Gateway Fabric** — the official Gateway API implementation from NGINX (F5). Familiar to teams with NGINX operations experience, though annotations from Ingress-NGINX do not carry over because it is a different project.
- **Istio Gateway** — Envoy-based, coupled with the Istio control plane so you get automatic mTLS, traffic management, and a service mesh together. It can also be used as just a Gateway without a mesh.

### 5.2 Envoy Gateway policies — targetRefs, targetSelectors, and mergeType

When policies matter, Envoy Gateway is usually the first stop. Its policy CRDs follow the Gateway API attached-policy pattern closely.

- **`BackendTrafficPolicy`** — attaches `rateLimit` (`local`/`global` rules), `circuitBreaker` (`maxConnections`, `maxPendingRequests`, `maxParallelRequests`, `maxParallelRetries` default to 1024; `retryBudget`), retries, and more to routes, gateways, or backends.
- **`SecurityPolicy`** — handles JWT/OIDC authentication, external authorization (ext-authz), client IP allow/deny, and CORS. TCPRoute and UDPRoute have no HTTP requests, so only IP-based authorization applies there.
- **Targeting** — supports `targetRefs` (direct reference) and `targetSelectors` (label selection); **the policy applies to anything matching either**. Targets include `Gateway`, `ListenerSet`, `HTTPRoute`, `GRPCRoute`, `TCPRoute`, `UDPRoute`, and `TLSRoute`. Policy and target must be in the **same namespace**.
- **Policy merging (`mergeType`)** — `StrategicMerge` or `JSONMerge` (RFC 7396). A platform team can set baseline policies at the Gateway level while app teams add their own on routes. `mergeType` can only be set on child targets such as routes, not on `Gateway` or `ListenerSet`. When unset, no merging happens and only the most specific policy applies. When the same feature is configured on both sides, the child wins. Gateway listeners and ListenerSet listeners are sibling scopes, so a route policy attached through a ListenerSet does not merge with a Gateway listener policy.

```yaml
apiVersion: gateway.envoyproxy.io/v1alpha1
kind: BackendTrafficPolicy
metadata:
  name: orders-route-policy
  namespace: app-ns
spec:
  targetRefs:
  - group: gateway.networking.k8s.io
    kind: HTTPRoute
    name: orders-canary
  mergeType: StrategicMerge
  rateLimit:
    local:
      rules:
      - limit:
          requests: 100
          unit: Second
  circuitBreaker:
    maxConnections: 1024
    maxPendingRequests: 1024
    maxParallelRequests: 1024
```

The `rateLimit` design mirrors the principles in [API Rate Limiting in Practice](/en/posts/api-rate-limiting-design/), and `circuitBreaker` and retries mirror [Circuit Breaker and Retry in Practice](/en/posts/circuit-breaker-and-retry-design/) — moved into declarative form. But these policies are implementation extensions, not Gateway API standard: changing the implementation means rewriting the policy CRDs. A portable layout keeps the common parts (routing, weights, timeouts, retries) in standard resources and only the differing parts in extension CRDs.

### 5.3 How to choose

```mermaid
flowchart TD
  Q["Pick a Gateway API implementation"] --> A{"Already using<br/>a service mesh?"}
  A -->|"Yes · Istio"| I["Istio Gateway<br/>auto mTLS · mesh integration"]
  A -->|"No"| B{"Need policy CRDs for<br/>rate limit · JWT?"}
  B -->|"Yes"| E["Envoy Gateway<br/>BackendTrafficPolicy · SecurityPolicy"]
  B -->|"No"| C{"Using Cilium CNI's<br/>eBPF layer?"}
  C -->|"Yes"| CI["Cilium Gateway<br/>kubeProxyReplacement required"]
  C -->|"No"| N["NGINX Gateway Fabric<br/>reuse NGINX operations experience"]
```

## 6. Wrapping Up — A Pre-adoption Checklist

- **Inventory** — confirm usage with `kubectl get pods -A -l app.kubernetes.io/name=ingress-nginx`, then audit annotations per host and path (`use-regex`, `rewrite-target`, `configuration-snippet`, `proxy-*`).
- **Roles** — split resources into `GatewayClass` (infra) / `Gateway` (platform) / `HTTPRoute`, `GRPCRoute`, `TLSRoute` (apps), and allow cross-namespace references with `ReferenceGrant` (v1).
- **Versions** — on v1.5+, you get `ReferenceGrant` and `TLSRoute` at `v1` plus `ListenerSet`; `retry` is Standard from v1.7. Before raising CRDs, check the implementation's release notes and `GatewayClass.status.supportedFeatures`.
- **Pitfall tests** — compare regex (prefix, case), `use-regex` propagation, `rewrite-target`'s implicit regex, trailing-slash 301, and URL normalization across both controllers with the same `curl` list.
- **Tooling** — migrate with `ingress2gateway print`, but read every warning. Run both in parallel (separate LB IPs), then shift hosts gradually with weighted DNS.
- **TLS** — Terminate when path routing is needed, TLSRoute Passthrough for end-to-end encryption or when keys cannot live on the Gateway, and a same-namespace `BackendTLSPolicy` for internal re-encryption.
- **Timeouts and retries** — keep `backendRequest ≤ request`, make all retries fit inside `request`, and design non-idempotent requests together with idempotency keys.
- **Implementation** — Envoy Gateway for policy CRDs, Cilium Gateway for eBPF performance and CNI integration, Istio for mesh integration, NGINX Gateway Fabric for NGINX experience.

The retirement of Ingress-NGINX is not “swap one controller.” It is **a shift to splitting ownership of network configuration by role**. Redirects, regex, timeouts, and TLS that used to ride on annotations of a single resource become first-class fields with their own place in Gateway API. Get those places right once, and the next time you change implementations, only the standard resources move with you. Related reading: [Graceful Shutdown in Practice](/en/posts/graceful-shutdown-design/), [Kubernetes Probes and Resources in Practice](/en/posts/k8s-probes-and-resources-design/), [Circuit Breaker and Retry in Practice](/en/posts/circuit-breaker-and-retry-design/), [API Rate Limiting in Practice](/en/posts/api-rate-limiting-design/), [gRPC in Practice](/en/posts/grpc-production-design/).
