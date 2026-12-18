---
layout: post
title: "REST API Versioning and Backward Compatibility in Practice: URI vs Header, RFC 9745 Deprecation, and Spring Boot 4"
summary: "Practical REST API versioning: breaking vs safe changes, Expand-Contract, four strategies, Spring Framework 7 support, and RFC 9745/8594 deprecation lifecycle."
image: /img/og/api-versioning-backward-compatibility-design-en.png
image_alt: "REST API Versioning and Backward Compatibility in Practice: URI vs Header, RFC 9745 Deprecation, and Spring Boot 4"
category: Dev
lang: en
ref: api-versioning-backward-compatibility-design
permalink: /en/posts/api-versioning-backward-compatibility-design/
---

<dl class="facts">
  <div><dt>Deprecation RFC</dt><dd>9745</dd></div>
  <div><dt>Sunset RFC</dt><dd>8594</dd></div>
  <div><dt>Spring Framework</dt><dd>7.0</dd></div>
  <div><dt>Unsupported version</dt><dd>400</dd></div>
</dl>

## "We renamed one field in the v1 response and an app died"

It was a Friday evening deploy. In the `GET /api/orders/{id}` response we shortened `totalAmount` to `amount`, changed `status` from `PAID` to lowercase `paid`, and added a required `currency` field to `POST /api/orders`. The web frontend we shipped the same day was fine.

By the weekend, three things were broken.

- **Mobile app 1.4.2** — app store review and user updates take two weeks, so the already-published build was still out there. With no `totalAmount`, the order history screen showed a total of zero.
- **A partner's settlement batch** — every night it filtered on `status == "PAID"` and now got an empty list. The server returned 200; only the client broke, quietly.
- **A client from another internal team** — it didn't send `currency` and order creation started failing with 400.

None of these were server bugs. They were **breaking changes to a contract**, and they all come down to one thing: changing a response schema is easy, but there was no process for checking what the change would do to **code already out in the world**, and no way (versions, deprecation info) to communicate the change.

This article covers that ground: (1) what counts as a breaking change versus a safe one (and what OpenAPI diff cannot catch), (2) the real trade-offs of the four versioning strategies — URI, header, query, media type, (3) native API versioning in Spring Framework 7 / Spring Boot 4, and (4) how to retire a version with RFC 9745 `Deprecation` and RFC 8594 `Sunset` headers. Caching interactions belong with [HTTP Caching and CDN Design](/en/posts/http-caching-cdn-design/), and error shapes with [Spring Boot Exception Handling and RFC 9457 Problem Details](/en/posts/spring-boot-error-handling-problem-details/).

## 1. The Backward Compatibility Line — What Counts as Breaking

### 1.1 Backward compatibility means "additive change"

Backward compatibility has a simple definition: **the new server accepts existing clients' requests as they are, and returns responses those clients expect as they are.** The catch is that "what an existing client expects" lives in **client code**, not in the schema.

The GitHub REST API docs draw this line explicitly between breaking and additive changes. Breaking includes removing an operation; removing or renaming a parameter or response field; adding a new required parameter; making a previously optional parameter required; changing a type; removing enum values; adding a new validation rule to an existing parameter; and changing authentication or authorization requirements. Adding an operation, an optional parameter or request header, a response field or header, or enum values are additive changes that apply to all supported versions.

The client-side attitude that survives this is the **Tolerant Reader**: read only your fields, ignore unknown ones, and don't die on an unknown enum value — fall back to a default branch. Only when the server makes **additive changes** and the client reads **tolerantly** can you get away with fewer versions. It's instructive to compare with gRPC, where field numbers and `reserved` enforce compatibility rules — as covered in [gRPC in Production](/en/posts/grpc-production-design/), Protobuf catches incompatibilities at compile time, while JSON REST APIs have no such enforcement and need people and automation to take its place.

### 1.2 Breaking and safe changes

Here is how changes that come up in day-to-day review break down.

| Change | Verdict | Why |
|---|---|---|
| Add an optional request field | Safe | Clients that omit it still get a default |
| Add a response field | Conditionally safe | Clients must ignore unknown fields |
| Add a new endpoint | Safe | Existing paths and behavior untouched |
| Add an enum input value | Safe | Existing values keep their meaning |
| Add an enum output value | Conditional | Breaks clients that can't handle unknown values |
| Add a required request field | Breaking | Previously valid requests now get 400 |
| Remove, rename, or retype a field | Breaking | Deserialization fails or meaning shifts |
| Change method, path, or status code | Breaking | Routing and branching drift |
| Tighten validation (range, pattern) | Breaking | Previously valid requests get rejected |
| Change response nesting | Breaking | Paths below it no longer resolve |
| Tighten auth or permissions | Breaking | Calls that used to work get 401/403 |

### 1.3 Why "conditional" is really conditional

Items marked conditional can't be decided from the server side alone. You need to know the client implementation.

**New response fields and Jackson 3.** Spring Boot 4 defaults to Jackson 3, where `FAIL_ON_UNKNOWN_PROPERTIES` is off by default, so unknown response fields are ignored. That makes new fields mostly safe when both sides are Boot 4. Note that Boot 4's `spring.jackson.use-jackson2-defaults=true` re-enabled this feature (spring-boot #49951), which was fixed after 4.0.5. Other stacks have their own defaults — most dynamic-language clients ignore unknown fields, but a client in strict schema mode ("disallow additional properties") starts throwing 400s or exceptions the moment the field appears.

**Adding enum output values.** Adding a value to an input enum is safe, but adding one to an output enum is only safe for clients that know it. A `switch (status) { case PAID -> ...; case ... }` with no default branch is an error the first time that value shows up.

**The number and null traps.** Turning a 32-bit `id` into a 64-bit JSON number makes JavaScript clients silently round values above `2^53 - 1`. Sending `null` or omitting a field that used to always be present crashes clients that never wrote a null check. Changing a field from `"1000"` (string) to `1000` (number) is also breaking.

**Behavior changes outside the schema.** OpenAPI diff tools catch schema changes, but not **sort order, default page size, rounding, time zone (UTC to KST), error code strings, or idempotency semantics**. For those, docs, release notes, and contract tests are the only line of defense. Retry semantics from [Idempotency Key Design](/en/posts/idempotency-key-design/) changing under clients fits here too.

### 1.4 Expand-Contract — change while keeping compatibility

If you can't make a breaking change "all at once," split it across deploys so **two shapes coexist for a while**. It's the same Expand-Contract pattern used for renaming columns in [Zero-Downtime Schema Migration](/en/posts/zero-downtime-schema-migration/).

```mermaid
flowchart TD
  S1["1. Expand — add the new field or endpoint<br/>keep the old response intact"] --> S2["2. Dual Write — read and write<br/>both shapes together"]
  S2 --> S3["3. Migrate — move clients over<br/>confirm old-version traffic is zero"]
  S3 --> S4["4. Contract — remove old fields and endpoints<br/>after the Deprecation grace period"]
```

1. **Expand** — add `amount` and keep returning `totalAmount`. Accept the new request field if present, and work when it's absent.
2. **Dual Write** — new writes record or derive both values so they keep the same meaning. If backfill is needed, handle it with a batch job or a read-time conversion.
3. **Migrate** — move clients to the new field. Since the server serves both shapes, client rollout order doesn't matter. Use per-version traffic metrics to confirm old usage has dropped to near zero.
4. **Contract** — after a sufficient grace period, remove the old field. Only now is the breaking change complete, and nobody breaks because no clients remain.

**Two automated checks.** First, compare two OpenAPI specs in CI to flag breaking changes. The blog's [Online OpenAPI Diff tool](/en/online/openapi-diff/) takes two specs and marks breaking versus safe changes per endpoint, so a PR can mechanically catch "this breaks v1." Second, pin what clients actually expect with consumer-driven contract tests (for example Pact). As in [Spring Boot Testing Strategy](/en/posts/spring-boot-testing-strategy/), keep them light by sharing the test context.

## 2. The Four Versioning Strategies

There is no "best" way to version an API. The Spring team itself notes, when introducing the feature, that Roy Fielding advises against versioning at all. The real question is **where the version rides, and what that costs in caching, routing, logging, and developer experience.**

### 2.1 URI path — `/api/v1/orders`

The most common approach. Because the version is part of the URL, the browser bar, logs, CDN cache keys, and API gateway routing rules all split by version for free. Sending `/api/v1/*` to the old service and `/api/v2/*` to the new one is natural gateway routing (path matching in [Kubernetes Gateway API Design](/en/posts/kubernetes-gateway-api-design/) is one example).

- Pros: easy to understand, easy to test and debug, and version separation comes free with caching, routing, and monitoring.
- Cons: goes against the REST principle that a URI is a stable resource identifier; paths duplicate per version; and docs grow with every version. With the version in the path, the same resource has different URIs, so links, bookmarks, and permission rules must be managed per version too.

### 2.2 Request header — `API-Version: 1.0`

Keeps URIs clean and moves the version into a header. The default example in the Spring Framework 7 docs uses the `API-Version` header. Easy for a gateway or service mesh to inject uniformly.

- Pros: the path names only the resource, and version-specific handlers sit side by side on the same endpoint.
- Cons: awkward to try from a browser address bar or a quick curl. **The riskiest option for caching.** One URL now has different responses per version, so you must send `Vary: API-Version` and configure CDNs and proxies to include that header in the cache key. Miss it and v2 clients receive v1 cache entries (see the `Vary` section of [HTTP Caching and CDN Design](/en/posts/http-caching-cdn-design/)). In browsers, a custom request header triggers a CORS preflight, so `Access-Control-Allow-Headers` must include `API-Version`.

### 2.3 Query parameter — `?version=1.0`

Visible right in the address, so it's the easiest to test and share. A good fit for internal tools and admin APIs people call directly.

- Pros: instantly testable from a browser or curl, and the version shows up in logs.
- Cons: cache keys include the query string, so caches split by version and mix with unrelated parameters. As an optional parameter, "what version does omitting it mean?" becomes ambiguous, and routing rules scatter across edge devices and code.

### 2.4 Media type parameter — `Accept: application/json;version=1.0`

The most faithful to REST content negotiation. Vendor media types such as `application/vnd.example.v1+json` are the same family. Spring Framework 7 supports it via `useMediaTypeParameter(MediaType.APPLICATION_JSON, "version")`.

- Pros: negotiates version and representation on the same URL, and the header is already under `Vary: Accept`, which fits cache rules.
- Cons: the most complex to configure and debug, and many browsers, monitoring tools, and gateways don't display or route on media type parameters. Client libraries set different default `Accept` headers and misbehave.

### 2.5 Side by side

| Strategy | Pros | Cons |
|---|---|---|
| Path `/api/v1/orders` | Caching, routing, and logs split naturally | Breaks URI stability; duplicate paths and docs |
| Header `API-Version: 1.0` | Clean URIs; easy to inject at the edge | Awkward in browsers and curl; cache accidents without `Vary`; CORS preflight |
| Query `?version=1.0` | Easiest to test and share; version in logs | Pollutes cache keys; optional-parameter confusion; scattered routing |
| Media type `application/json;version=1.0` | Faithful content negotiation; aligns with `Vary: Accept` | Complex setup and debugging; poor tooling support |

### 2.6 Version formats — SemVer and date-based

As important as the strategy is **what number (or date) goes into the version.**

- **Semantic versioning** — `1.0`, `1.2.3`. Commonly only the major is public, with minor for compatible additions. Spring's default `SemanticApiVersionParser` parses major, minor, and patch as integers and fills missing parts with 0, so `1` and `1.0` compare as the same version. Patch versions usually don't appear in the API contract.
- **Date-based** — The GitHub REST API names versions by release date, such as `X-GitHub-Api-Version: 2026-03-10`, and defaults to `2022-11-28` when the header is absent. When a new version ships, the previous one is supported for at least 24 more months, and requesting an unsupported version returns `410 Gone`. Stripe also uses date-based versions in the `Stripe-Version` header, like `2026-12-16.endive`. For organizations with frequent, small changes, dates make "when did this change?" easy to trace. Date strings can't be ordered by the default parser, so they need a custom parser.

### 2.7 Choosing a strategy

```mermaid
flowchart TD
  Q1{"Does the API have<br/>consumers outside the org?"} -->|"Yes · public API"| A["URI path versioning<br/>/api/v1/orders"]
  Q1 -->|"No · internal services"| Q2{"Do CDN and proxy caches<br/>split by version?"}
  Q2 -->|"Yes"| B["URI path, or header<br/>plus Vary: API-Version"]
  Q2 -->|"No"| Q3{"Already using<br/>Accept negotiation?"}
  Q3 -->|"Yes"| C["Media type parameter<br/>application/json;version=1.0"]
  Q3 -->|"No"| D["Request header<br/>API-Version: 1.0"]
```

Whichever you choose, **pick one and use it consistently across every layer.** Adding versioning ad hoc over time leaves one API mixing `/v1`, headers, and query parameters.

## 3. Native API Versioning in Spring Framework 7 / Spring Boot 4

Spring Framework 7.0, generally available on November 13, 2025, and Spring Boot 4.0 on November 20 brought API versioning into the framework. Previously you either hard-coded `/v1` into `@RequestMapping` or wrote your own interceptor; now **resolving, parsing, validating, mapping, and deprecation hints** sit together in one strategy, `ApiVersionStrategy`. The feature spans MVC and WebFlux, `RestClient` / `WebClient` / HTTP Interface clients, and test clients.

### 3.1 Enabling it — properties or a config class, one of the two

With Boot properties:

```properties
spring.mvc.apiversion.use.header=API-Version
spring.mvc.apiversion.supported=1.2,1.3,2.0
```

WebFlux has the same names under `spring.webflux.apiversion.*`. The main properties:

| Property | What it does |
|---|---|
| `spring.mvc.apiversion.use.header` | Resolve the version from a request header |
| `spring.mvc.apiversion.use.path-segment` | Resolve from the Nth path segment |
| `spring.mvc.apiversion.use.query-parameter` | Resolve from a query parameter |
| `spring.mvc.apiversion.use.media-type-parameter` | Resolve from an `Accept`/`Content-Type` parameter |
| `spring.mvc.apiversion.supported` | Supported version list |
| `spring.mvc.apiversion.default` | Default version when none is sent |
| `spring.mvc.apiversion.required` | Reject requests without a version |
| `spring.mvc.apiversion.detect-supported` | Adopt versions declared in mappings (default `true`) |

The Java equivalent overrides `WebMvcConfigurer.configureApiVersioning(ApiVersionConfigurer)`.

```java
@Configuration
public class WebConfig implements WebMvcConfigurer {

    @Override
    public void configureApiVersioning(ApiVersionConfigurer configurer) {
        configurer.useRequestHeader("API-Version")
                  .addSupportedVersions("1.2", "1.3", "2.0");
    }
}
```

One caveat: **don't use properties and `configureApiVersioning` at the same time.** The docs say to pick one.

### 3.2 Mapping — the `version` attribute and baseline versions

Once versioning is on, `@RequestMapping` and its specialized annotations gain a `version` attribute.

```java
@RestController
@RequestMapping("/orders")
public class OrderController {

    @GetMapping(path = "/{id}", version = "1.2+")
    OrderResponse getOrder(@PathVariable Long id) {
        // baseline mapping serving every supported version from 1.2 up
        ...
    }

    @GetMapping(path = "/{id}", version = "2.0")
    OrderResponseV2 getOrderV2(@PathVariable Long id) {
        // only the endpoint whose response shape changed in 2.0
        ...
    }
}
```

The key is the **baseline version** notation `"1.2+"`. With supported versions `1.2`, `1.3`, and `2.0`, a method with `version = "1.2+"` serves both 1.2 and 1.3 for endpoints that haven't changed. You don't copy every controller method for every new version — only endpoints whose behavior actually changes get a `version = "2.0"` method. Endpoints untouched in 2.0 keep living on the single `1.2+` method.

With header, query, and media type strategies the `version` attribute is all you need. **Path segment versioning** needs a slot in the path.

```java
@RestController
@RequestMapping("/api/{version}/orders")
public class OrderController { /* @GetMapping("/{id}") ... */ }
```

```java
configurer.usePathSegment(1)   // /api/{version}/orders → index 1
          .addSupportedVersions("1.2", "2.0");
```

The path resolver never returns `null` and cannot yield to other resolvers, so enabling path versioning means it doesn't mix with other strategies.

### 3.3 Parser and validation — where 400s come from

The default parser is `SemanticApiVersionParser`. It also accepts `v`-prefixed forms like `v2.0`, and treats `1` and `1.0` as the same version. For date-based versions, swap the `ApiVersionParser`. It's a functional interface, so a lambda is enough.

```java
configurer.setVersionParser(version -> LocalDate.parse(version));
```

Validation surfaces as two exceptions:

- **Unsupported version** — `InvalidApiVersionException` → 400. E.g. requesting `3.0` when supported is `1.0, 2.0`.
- **Missing version** — `MissingApiVersionException` → 400, when a version is required and the header is absent.

Remember one rule and it won't confuse you: **turning versioning on makes the version required by default**, and setting `defaultVersion` automatically makes it optional. Conversely, if you set only `required=false` with no default version, a request without a version uses **the most recent version**. Opening that while old clients omit the header means they jump to the newest behavior one day.

Supported versions are **automatically discovered from controller mappings** by default — deploying a mapping for a new version makes it supported that instant. If you want to stage a future version, turn off `detect-supported` and allow only versions listed in `supported`. To shape 400 bodies as RFC 9457 `ProblemDetail`, convert the two exceptions in a `@RestControllerAdvice` ([RFC 9457 Problem Details](/en/posts/spring-boot-error-handling-problem-details/)).

### 3.4 How a request reaches a handler

```mermaid
sequenceDiagram
  participant C as Client
  participant S as ApiVersionStrategy
  participant M as HandlerMapping
  participant H as Controller
  C->>S: GET /orders/42 + API-Version 1.2
  S->>S: Resolve with Resolver and parse with Parser
  alt Unsupported version
    S-->>C: 400 InvalidApiVersionException
  else Supported version
    S->>M: Select the version 1.2 mapping
    M->>H: Invoke handler
    H-->>S: Response
    S-->>C: Add Deprecation · Sunset · Link headers
  end
```

### 3.5 Sending the version from clients and tests

With the version in a request header, an `ApiVersionInserter` decides once where and how to put it, and each call passes only the value.

```java
RestClient client = RestClient.builder()
        .baseUrl("http://localhost:8080")
        .apiVersionInserter(ApiVersionInserter.useHeader("API-Version"))
        .build();

OrderResponse order = client.get().uri("/orders/{id}", 42L)
        .apiVersion(1.1)
        .retrieve()
        .body(OrderResponse.class);
```

There is a Boot property too: `spring.http.client.restclient.apiversion.insert.header=API-Version`. HTTP Interface clients put it on the annotation: `@GetExchange(url = "/{id}", version = "1.1")`. In tests, pass the same inserter to `RestTestClient` / `WebTestClient`, and an `ApiVersionInserter` plus `ApiVersionStrategy` to MockMvc.

## 4. Deprecation and Sunset — How to End a Version

Harder than creating a version is **ending an old one**. "It goes away next month" in an email isn't enough. The responses themselves should say, in machine-readable headers, "this version is deprecated and here is when it ends." Those standards are RFC 9745 (`Deprecation`, March 2025, Standards Track) and RFC 8594 (`Sunset`, May 2019, Informational).

### 4.1 Syntax and differences of the two headers

| Header | Format | Meaning | Example |
|---|---|---|---|
| `Deprecation` | Structured Field Date (RFC 9651 §3.3.7), `@` plus epoch seconds | Deprecation start (or planned) time | `Deprecation: @1796083200` |
| `Sunset` | HTTP-date (RFC 8594) | When the resource is expected to stop responding | `Sunset: Wed, 30 Jun 2027 00:00:00 GMT` |
| `Link` | `rel="deprecation"` / `rel="sunset"` | Migration or policy doc URL | `rel="deprecation"; type="text/html"` |

- `@1796083200` is 00:00 UTC on December 1, 2026. RFC 9745 defines `Deprecation` as an **Item Structured Field** whose value must be a RFC 9651 Date (an `@` followed by integer epoch seconds). That differs from the older draft's `Deprecation: true`. In practice, GitHub's REST docs still send an RFC 7231 HTTP-date in `Deprecation` (e.g. `Wed, 27 Nov 2019 14:34:29 GMT`), so clients are safest accepting `true`, `@seconds`, and HTTP-date.
- **`Sunset` must not be earlier than `Deprecation`.** RFC 9745 §4 states the Sunset timestamp MUST NOT be earlier than the Deprecation timestamp. If that happens from misconfiguration, client developers should ask the server team.
- **Deprecation does not change behavior.** RFC 9745 §5: a resource with a `Deprecation` header behaves as before. Deprecation info is a hint, and clients should work without it.
- `Link` headers use RFC 8288 syntax: `rel="deprecation"` for the migration doc, `rel="sunset"` for retirement info. RFC 9745 also describes sending a `Link` alone, without `Deprecation`, to publish a deprecation policy up front.

A real response looks like this.

```http
HTTP/1.1 200 OK
Content-Type: application/json
Deprecation: @1796083200
Sunset: Wed, 30 Jun 2027 00:00:00 GMT
Link: <https://api.example.com/docs/migrate-orders-v2>; rel="deprecation"; type="text/html"
Link: <https://api.example.com/docs/orders-v1-retirement>; rel="sunset"; type="text/html"
```

### 4.2 Adding the headers automatically in Spring Framework 7

Spring Framework 7 ships `StandardApiVersionDeprecationHandler`, implementing those two RFCs. Call `configureVersion("1.0")` for a deprecated version, then attach dates and links on the returned `VersionSpec`.

```java
@Configuration
public class WebConfig implements WebMvcConfigurer {

    @Override
    public void configureApiVersioning(ApiVersionConfigurer configurer) {
        StandardApiVersionDeprecationHandler deprecation =
                new StandardApiVersionDeprecationHandler();
        deprecation.configureVersion("1.0")
                   .setDeprecationDate(ZonedDateTime.parse("2026-12-01T00:00:00Z"))
                   .setSunsetDate(ZonedDateTime.parse("2027-06-30T00:00:00Z"))
                   .setDeprecationLink(URI.create(
                           "https://api.example.com/docs/migrate-orders-v2"))
                   .setSunsetLink(URI.create(
                           "https://api.example.com/docs/orders-v1-retirement"));

        configurer.useRequestHeader("API-Version")
                  .addSupportedVersions("1.0", "1.1", "2.0")
                  .setDeprecationHandler(deprecation);
    }
}
```

`VersionSpec` also has `setRequestPredicate(...)`, to narrow deprecation headers to specific requests (say, `GET` only). Since properties alone can't attach a deprecation handler, applications that deprecate versions are cleaner managing `configureApiVersioning` in one Java config class.

### 4.3 Version lifecycle and metrics

```mermaid
flowchart TD
  A["Active — all clients use it"] -->|"announcement, changelog, Deprecation header"| B["Deprecated — behavior unchanged<br/>track traffic, share migration guide"]
  B -->|"Sunset arrives"| C["Sunset — 410 Gone<br/>or blocked at the gateway"]
  C --> D["Removed — dropped from supported"]
```

The operating order:

1. **Turn on the announcement and the headers together.** Changelog, developer docs, direct contact for key partners, plus `Deprecation`, `Sunset`, and `Link` on every response. Adding them to one endpoint only misses clients that don't use that endpoint. A deprecation policy can be linked from the API home document with `rel="deprecation"`.
2. **Measure traffic per version.** In a filter or interceptor, read the request version and tag a Micrometer counter with `version`; distinguish clients by API key, OAuth `client_id`, or `User-Agent` where possible. "Which clients still call v1?" is what decides the end date. Keep cardinality low by tagging only small axes like version and sending client identifiers to logs ([Structured Logging and Metrics Design](/en/posts/structured-logging-and-metrics-design/)).
3. **Set a grace period.** GitHub guarantees at least 24 months after a new version. Even for internal APIs, if a client can't be force-updated (a mobile app), make the grace longer than the app's support window.
4. **Distinguish gone from invalid with 410.** Dropping a version from `supported` yields `InvalidApiVersionException` → 400, the same as any unknown version. To say "this used to be valid and is gone," return `410 Gone` for that version or block it at the gateway. GitHub returns `410 Gone` for unsupported versions. Separating 400 (bad request) from 410 (removed resource) makes client debugging much easier.
5. **Purge caches.** Responses cached at the CDN or a proxy before you enabled deprecation headers won't have them. Purge those paths or keep TTLs short when you turn deprecation on, so clients see the headers right away.

### 4.4 Common traps

- **A `default` version silently makes the version optional.** Setting `spring.mvc.apiversion.default` means requests without a version aren't rejected and go to that version. On a public API, new clients then stay on the old version too. Keep the version required and have client libraries or gateways send the header.
- **`required=false` hands out the latest version.** With version optional and no default, unversioned requests are served by the most recent version. Ship a breaking change in that state and clients that never sent the header jump all at once.
- **Deploying a mapping opens the version.** `detect-supported` defaults to `true`, so a handler you pre-deploy for the next version is reachable immediately. To open it gradually, use `detect-supported=false` and an explicit `supported` list.
- **Mixing path segments with other strategies.** The path resolver can't return null and won't fall through, so path versioning doesn't coexist with header or query resolution.
- **Putting breaking changes in a minor version.** Removing a field in `1.1 → 1.2` breaks the contract even though the number went up. In semantic versioning, breaking means a new major. A baseline (`1.2+`) is a promise that "this method handles everything from 1.2 on," so breaking changes go in a new major.
- **Handing date versions to the default parser.** `SemanticApiVersionParser` can't read dates. Switch with `setVersionParser(version -> LocalDate.parse(version))` and write mappings in the same form, `version = "2026-12-01"`.

## 5. Wrapping Up — A Checklist Before You Start

- **Classify the contract first** — required-field additions, field removals/renames/retypes, tighter validation, and status/path changes are breaking. Ship additive changes without a new version.
- **Make clients tolerant** — ignore unknown fields, default on unknown enums, and survive nulls and omissions. Whether new fields and enum values are safe is decided by that attitude, not by the server.
- **Use Expand-Contract when you do change** — add, dual write and backfill, migrate, remove. Same order as zero-downtime schema migration.
- **Put contract checks in CI** — flag breaking changes with an OpenAPI diff ([Online OpenAPI Diff tool](/en/online/openapi-diff/)), and pin real expectations with consumer-driven contract tests.
- **Pick one strategy and follow it through caching and CORS** — header versioning needs `Vary: API-Version` and preflight; path versioning needs a plan for duplicated docs and routes.
- **Limit the number of versions** — keep one or two active majors, and fold unchanged endpoints into one baseline (`1.2+`).
- **End versions with headers and metrics** — RFC 9745 `Deprecation`, RFC 8594 `Sunset`, `Link` → per-version traffic → 410 or gateway block after the grace period.

Version management isn't "a rule for putting `/v2` in a URI" — it's **managing a contract so the API can keep changing without breaking clients already in the wild**. Define what breaks first, decide where the version rides next, and plan how it ends last; the choices get much simpler. Spring Framework 7 pulled version resolution, validation, and deprecation headers into the framework, so the decisions left are about your API's consumers, not historical accident.

Further reading: [HTTP Caching and CDN Design](/en/posts/http-caching-cdn-design/), [Spring Boot Exception Handling and RFC 9457 Problem Details](/en/posts/spring-boot-error-handling-problem-details/), [Zero-Downtime Schema Migration](/en/posts/zero-downtime-schema-migration/), [gRPC in Production](/en/posts/grpc-production-design/), [Idempotency Key Design](/en/posts/idempotency-key-design/), [Structured Logging and Metrics Design](/en/posts/structured-logging-and-metrics-design/).
