---
layout: post
title: "GraphQL in Production — DataLoader N+1, Complexity Limits, Persisted Queries, and Spring for GraphQL 2.1"
summary: "From when to adopt GraphQL to DataLoader N+1 fixes, graphql-java 26 complexity limits, APQ and PQL safelisting, and Spring for GraphQL 2.1 security patches."
image: /img/og/graphql-production-design-en.png
image_alt: "GraphQL in Production — DataLoader N+1, Complexity Limits, Persisted Queries, and Spring for GraphQL 2.1"
category: Dev
lang: en
ref: graphql-production-design
permalink: /en/posts/graphql-production-design/
---

<dl class="facts">
  <div><dt>Spring GraphQL</dt><dd>v2.1.1</dd></div>
  <div><dt>GraphQL Java</dt><dd>26.2</dd></div>
  <div><dt>Default depth</dt><dd>100</dd></div>
  <div><dt>Safelist</dt><dd>PQL</dd></div>
</dl>

GraphQL shrinks your API down to a single endpoint, but the price is that **the server hands responsibility for the shape of a query to the client**. In REST, the server sets the cost of `GET /orders`; in GraphQL, the cost of a single request depends on the fields, depth, aliases, and batching the client chooses. So GraphQL breaks in production not at the syntax level but at the operations level — N+1 on every list field, cyclic queries and a hundred aliases starving the database, schema introspection and arbitrary document execution left wide open, and an old Spring for GraphQL release that never got the security patches.

This article uses the December 2026 baselines — **Spring for GraphQL 2.1.1** (2026-12-17, managed by Spring Boot 4.2.1), **GraphQL Java 26.2** (2026-11-13), **java-dataloader 6.0.0**, and **Apollo Router v2.19.2** (2026-12-03, if you put a gateway in front) — and lays out production GraphQL design in six parts.

1. How GraphQL differs from REST, and when to adopt it
2. N+1 and DataLoader — dispatch strategies, request scope, and cache pollution
3. Query complexity limits and DoS defense — from graphql-java 26 defaults to cost-based limits
4. Persisted Queries — APQ vs. registered PQL (trusted documents) and incremental safelisting
5. Spring for GraphQL 2.1 in practice — transports, three security patches, exception handling, and field-level authorization
6. Observability, partial failures, and an operations checklist

The boundary with REST touches [REST API Versioning and Backward Compatibility in Practice](/en/posts/api-versioning-backward-compatibility-design/) and [HTTP Caching and CDN Design](/en/posts/http-caching-cdn-design/); rate limiting touches [API Rate Limiting in Practice](/en/posts/api-rate-limiting-design/). For the N+1 problem in the data layer, read alongside [JPA N+1 and Fetch Strategies in Practice](/en/posts/jpa-n-plus-one-and-fetch-strategy/).

## 1. How GraphQL Differs from REST and When to Adopt It

### 1.1 What a single endpoint changes

- GraphQL defines a typed contract in a schema and accepts queries, mutations, and subscriptions through one `POST /graphql`. It removes over-fetching (receiving fields you don't need) and under-fetching (calling several endpoints per screen), and lets the client pick exactly the fields it wants.
- That flexibility means **request cost is client input**. In REST, cost, cache key, and authorization were fixed per endpoint. In GraphQL, cost varies by orders of magnitude inside the same URL and the same 200 response.
- Under the GraphQL over HTTP specification, a client that asks for `application/graphql-response+json` can get 4xx for parse and validation failures, while field errors during execution still come back as `200 OK` with `errors[]`. Monitoring that only looks at HTTP status codes misses them.

| Area | REST | GraphQL | What to do in production |
|---|---|---|---|
| Caching | Per URL and method; CDN and ETag work as-is | One POST URL, so plain HTTP caching does not apply | Allow GET and QUERY, hash-only requests with a CDN, Router `response_cache` |
| Rate limiting | Requests per endpoint | Per-request cost varies | Depth, field-count, and complexity limits plus a cost-based budget |
| Observability | Latency and error rate per path | Operation name and field path depend on the client | Put operation name and field path on spans; watch metric cardinality |
| Security | Per-path authorization; IDOR lives in path parameters | Every field passes through the same URL | Field and resolver-level authorization, introspection controls, safelist |
| Evolution | Versioned URI or header, deprecation | Add fields to the schema, `@deprecated` | Measure usage before removing fields; apply compatibility rules |

### 1.2 Where GraphQL pays off and where it doesn't

- **Good fit**: multiple clients (web, mobile, partners) with different data needs per screen; a BFF aggregating several services; organizations generating client code from the schema; several teams sharing one domain graph (Federation).
- **Poor fit**: simple CRUD for a single client, public read APIs where static CDN caching is the point, and APIs dominated by file upload and download. REST stays simpler and keeps cache, observability, and plans unchanged.
- **Compared with gRPC**: gRPC is still faster and gives a tighter contract for service-to-service traffic. GraphQL belongs at the **edge where the client chooses fields** (BFF or gateway). Bolting GraphQL onto internal services just to imitate client-side selection usually adds complexity without payoff.

### 1.3 Decision flow

```mermaid
flowchart TD
  A["Multiple clients with different data needs per screen?"] -->|"Yes, web, app, partners"| B["Consider GraphQL: schema contract and field selection"]
  A -->|"No, simple CRUD for one client"| C["Stay with REST or gRPC"]
  B --> D["Many resolvers centered on joins and aggregates?"]
  D -->|"No, entity lookups"| E["Handle N+1 with DataLoader and design limits from sections 3 and 4"]
  D -->|"Yes"| F["Consider REST or gRPC backends with a thin BFF"]
  E --> G["Build with Spring for GraphQL 2.1 or Apollo Router"]
  F --> G
```

Once you decide to adopt GraphQL, settle three things first: ① how resolvers batch their reads (section 2), ② how large a single request may get (section 3), and ③ which documents you will let execute (section 4). Section 5 shows how to implement those three in Spring.

### 1.4 Production-readiness trade-offs

- **Less over-fetching vs. N+1 and complexity attacks**: freedom to choose fields multiplies data-layer calls and query cost. You buy the flexibility together with batching and limits.
- **Typed schema vs. evolution rules**: removing a field or changing a type is a breaking change. Do not delete fields without `@deprecated(reason: ...)` and usage measurement. Apply the principles in [REST API Versioning and Backward Compatibility in Practice](/en/posts/api-versioning-backward-compatibility-design/) to the schema.
- **Single endpoint vs. fine-grained traffic control**: if WAFs, plans, and caches work per path, GraphQL has one path. Move control to the operation and its cost.

## 2. N+1 and DataLoader in Production

### 2.1 What N+1 looks like in GraphQL

```graphql
query RecentBooks {
  books(first: 20) {
    id
    title
    author { id name }
  }
}
```

- The `books` resolver runs once and `Book.author` runs once per book → **1 + 20 queries**. Go one level deeper with `author.books` and you get 1 + 20 + 20×N. Nested lists multiply.
- GraphQL Java's `DataLoader` collects the `load(key)` calls made in the same tick and passes them to a batch function in one call. `load` returns a `CompletableFuture` (or a Spring `Mono` batch function), and the engine calls the batch function at its dispatch point.
- DataLoader caches results by key within the request. Calling `load` for the same Author ID 20 times in one request invokes the batch function once. When the request ends, the DataLoader and its cache are discarded (Spring registers DataLoaders per request in a `DataLoaderRegistry`).

### 2.2 Wiring Spring for GraphQL — `@BatchMapping` and `BatchLoaderRegistry`

- `@BatchMapping` takes the parent list and returns `Map<parent, child>`, and that's it. It registers the batch function with `BatchLoaderRegistry` and binds the DataFetcher transparently. The `Book` key needs `equals`/`hashCode`; a Java record gives you both.
- Use `BatchLoaderRegistry` directly when you need finer control, such as filtering by an argument or context.

```java
@Controller
public class BookController {

    private final BookRepository books;
    private final AuthorRepository authors;

    @QueryMapping
    public List<Book> books(@Argument int first) {
        return books.findRecent(Math.min(first, 50));
    }

    @BatchMapping
    public Mono<Map<Book, Author>> author(List<Book> list) {
        return Mono.fromCallable(() -> {
            Set<Long> ids = list.stream().map(Book::authorId).collect(Collectors.toSet());
            Map<Long, Author> byId = authors.findAllById(ids).stream()
                    .collect(Collectors.toMap(Author::id, Function.identity()));
            return list.stream().collect(Collectors.toMap(
                    Function.identity(), book -> byId.get(book.authorId())));
        }).subscribeOn(Schedulers.boundedElastic());
    }
}
```

```java
@Configuration
public class BatchConfig {

    public BatchConfig(BatchLoaderRegistry registry, AuthorRepository authors) {
        registry.forTypePair(Long.class, Author.class)
                .withName("authorById")
                .withOptions(options -> options.setMaxBatchSize(500))
                .registerMappedBatchLoader((ids, env) -> Mono.fromSupplier(() -> {
                    Map<Long, Author> byId = new HashMap<>();
                    authors.findAllById(ids).forEach(a -> byId.put(a.id(), a));
                    return byId;
                }));
    }
}
```

- With `forTypePair(Long.class, Author.class)`, the DataLoader name defaults to the full class name of the value type, and `@SchemaMapping` methods find it by the `DataLoader<Long, Author>` generic type alone. If you rename it with `withName("authorById")`, the `@SchemaMapping` DataLoader parameter must be named `authorById` too.
- `withOptions` gives you a `DataLoaderOptions.Builder` for options such as `setMaxBatchSize` and `setCachingEnabled`. A batch-size cap protects the `IN (...)` parameter count and database limits (500, for example).
- `registerMappedBatchLoader` receives `Set<K>` and returns `Mono<Map<K, V>>`; missing keys can simply be absent from the map. `registerBatchLoader` is the variant that returns a `List<V>` in input order.
- Using `BatchLoaderRegistry` guarantees access to `GraphQLContext` and context propagation (including Spring Security). Registering DataLoaders directly in a `DataLoaderRegistry` forfeits those benefits.
- Calling a JPA repository inside the batch function produces one `IN` query. But the fetch strategy from [JPA N+1 and Fetch Strategies in Practice](/en/posts/jpa-n-plus-one-and-fetch-strategy/) has to be recalculated here. If `findAllById` loads entities and you then touch their lazy associations, N+1 just moves down one layer. Loader queries should `JOIN FETCH` the associations they need or cut them off with DTO projections.

### 2.3 DataLoader 5.0 → 6.0: what changed

- GraphQL Java 25.0 (2025-11-10) brought **DataLoader 5.0.0**: the mutable `set` methods on `DataLoaderOptions` are gone and only the builder remains (you see it as a compile error), DataLoaders have names, and counters use `LongAdder`.
- **java-dataloader 6.0.0** (2025-11-05) replaced internal synchronization with CAS. `CacheMap.putIfAbsentAtomically` must now be atomically thread-safe. The default implementation is a `ConcurrentHashMap`, so most users are unaffected; only custom `CacheMap` implementations need updating.
- Spring for GraphQL 2.1.1 → GraphQL Java 26.2 → java-dataloader 6.0.0, and Spring for GraphQL 2.0.8 → GraphQL Java 25.2 → java-dataloader 6.0.0. Both generations use the post-5.0 DataLoader API.

### 2.4 Dispatch strategies — PER_LEVEL, CHAINED, EXHAUSTED

| Strategy | Dispatch point | Strength | Caveat |
|---|---|---|---|
| `PER_LEVEL` (default) | Dispatches a level's DataLoaders once all DataFetchers at that depth finish | Predictable, clear per-level batches; refactored and faster in 25.0 | Deep execution dispatches several times |
| `CHAINED` | Keeps per-level dispatch but automatically dispatches DataLoaders called from inside another batch loader | Nested loaders don't stall | Experimental, off by default. Every DataLoader must be accessed via `DataFetchingEnvironment.getLoader()` |
| `EXHAUSTED` | Dispatches when the engine is idle (no running DataFetcher or batch loader); the JS DataLoader style | Collects the most work at one point | Experimental, off by default. Changes latency and memory behavior |

- Both experimental strategies are switched on per request through `GraphQLContext` flags (`__GJ_enable_data_loader_chaining`, `__GJ_enable_data_loader_exhausted_dispatching`). There is also a convenience API.

```java
GraphQL.unusualConfiguration(executionInput)
        .dataloaderConfig()
        .enableDataLoaderChaining(true);   // or enableDataLoaderExhaustedDispatching(true)
```

- Both are `@ExperimentalApi` and apply per request, not globally. Start with the default PER_LEVEL; try CHAINED when a DataLoader calls another DataLoader (for example book → author → organization). CHAINED automates chained dispatch; it does not make batches unbounded. Decide on EXHAUSTED after measuring the latency distribution.

### 2.5 Request scope, cache pollution, and memory

- A DataLoader is never a singleton. Spring's `BatchLoaderRegistry` registers DataLoaders into a per-request `DataLoaderRegistry` and drops them when the request ends. Keep one in a `static` field and caches leak between requests, exposing another user's data.
- **Put authorization or tenant into the key.** If the same Author ID can yield different results by tenant or permission, key on `(tenantId, authorId)` or filter results and keep the cache request-scoped.
- The cache lives only for the request, but one request reading a huge list still uses memory proportional to it. Cap list page sizes (section 3.3) and limit keys per batch with `setMaxBatchSize`.
- Consider `setCachingEnabled(false)` only when you deliberately want the same key passed to the batch function repeatedly. For most reads, leave caching on to avoid duplicate I/O. Decide by policy whether to cache exceptions too (`setCachingExceptionsEnabled`).

### 2.6 `@defer`, subscriptions, and async dispatch

- GraphQL Java 25.0 made DataLoader work inside `@defer` blocks (#3980); 26.0 fixed dispatch with multiple `@defer` fragments (#4270) and made incremental `@defer` execution start earlier (#4174). 25.0 also added DataLoader dispatching for subscriptions (#3988).
- With `@defer`, the initial response and deferred fragments share the request's DataLoader cache. A deferred fragment that asks for a key already cached triggers no extra query.
- Spring for GraphQL 2.1.1 fixed SSE subscriptions being cancelled quietly when the complete event fails (#1576) and the WebFlux `GraphQlWebSocketHandler` closing the session on an unsolicited PONG control frame (#1575). For real-time subscriptions, see [SSE vs WebSocket in Practice](/en/posts/sse-vs-websocket-realtime-design/).
- Version 2.0.4 also fixed observations not closing when a DataLoader returned null (#1448). If DataLoader metrics look wrong, check the version first (section 6.1).

```mermaid
sequenceDiagram
  participant C as Client
  participant E as GraphQL Java engine
  participant R as BookController
  participant DL as Author DataLoader
  participant DB as PostgreSQL
  C->>E: query books first 20 with author
  E->>R: books(20)
  R->>DB: SELECT id, title, author_id FROM book ORDER BY id DESC LIMIT 20
  DB-->>R: 20 books
  E->>R: author(List Book) BatchMapping
  R->>DL: load 20 authorIds
  DL->>DB: SELECT * FROM author WHERE id IN 20 ids
  DB-->>DL: 20 authors
  DL-->>E: Author mapped per Book
  E-->>C: data with 20 books and authors
  Note over DL: Per-key cache within the request, discarded when the request ends
```

## 3. Query Complexity Limits and DoS Defense

### 3.1 Attack surfaces unique to GraphQL

- **Depth**: queries that walk cyclic relationships, such as `friends { friends { friends ... } }`.
- **Breadth and aliases**: shallow queries that use 100 aliases, `friends1: friends...` through `friends100: ...`, to multiply downstream calls a hundredfold.
- **Batching**: an array of documents `[...]` in one HTTP request. It bypasses request-count rate limits and becomes a brute-force channel for sensitive fields such as passwords, OTPs, and tokens.
- **Huge pages**: arguments like `first: 99999999`. Schema type validation alone does not bound size.
- **Introspection and GraphiQL**: a foothold for mapping the whole schema, deprecated fields, and internal fields. Field suggestions ("Did you mean …") are clues too.
- **Expensive fields**: aggregate, search, and external-call resolvers. Same depth and field count, very different cost.

### 3.2 Built into graphql-java 26.0 — `QueryComplexityLimits`

- Breaking change in 26.0 (2026-04-23): `QueryComplexityLimits` is **enforced by default in standard validation**. Defaults are `maxDepth=100` and `maxFieldsCount=100,000`. Exceeding them produces `ValidationErrorType.MaxQueryDepthExceeded` / `MaxQueryFieldsExceeded` validation errors (internally the validator converts `QueryComplexityLimitsExceeded` into a ValidationError).
- This is a lightweight alternative to complexity calculation over an `ExecutableNormalizedOperation` (ENO). It only looks at depth and field count; it does not estimate resolver weights or list result sizes.
- Fields are counted **at every fragment spread site**. The same field name with different aliases counts separately. All selections count regardless of `@skip` or `@include`. So the field-count limit is the first line of defense against alias attacks.
- Set limits per request by putting the instance into `GraphQLContext` under `QueryComplexityLimits.KEY`.

```java
QueryComplexityLimits limits = QueryComplexityLimits.newLimits()
        .maxDepth(10)
        .maxFieldsCount(2_000)
        .build();

ExecutionInput input = ExecutionInput.newExecutionInput()
        .query(query)
        .graphQLContext(ctx -> ctx.put(QueryComplexityLimits.KEY, limits))
        .build();
```

- To disable limits for one request, put `QueryComplexityLimits.NONE`. Changing the JVM-wide default with `QueryComplexityLimits.setDefaultLimits(...)` is for tests; don't disable limits globally in production.
- In Spring for GraphQL, set them per request in a `WebGraphQlInterceptor`.

```java
@Bean
WebGraphQlInterceptor complexityLimits() {
    QueryComplexityLimits limits = QueryComplexityLimits.newLimits()
            .maxDepth(10)
            .maxFieldsCount(2_000)
            .build();
    return (request, chain) -> {
        request.configureExecutionInput((input, builder) -> builder
                .graphQLContext(ctx -> ctx.put(QueryComplexityLimits.KEY, limits))
                .build());
        return chain.next(request);
    };
}
```

- The default 100/100,000 is a safety net, not a target. If your schema is shallower than 10–15 hops, set `maxDepth` around 10, and set `maxFieldsCount` to the number of fields a reasonable screen can request (hundreds to a few thousand). Too low rejects normal screens; too high is no different from the default. Pin the values with tests when the schema changes.
- `MaxQueryDepthInstrumentation` and `MaxQueryComplexityInstrumentation` (`graphql.analysis`) still exist. The first checks depth; the second computes weighted complexity over types and fields. After 26.0's built-in validation, teams usually guard depth and field count with `QueryComplexityLimits` and add `MaxQueryComplexityInstrumentation` or a custom calculator only when weighted cost is needed.

### 3.3 Defenses beyond the limits — introspection, page size, timeouts

- **Introspection**: `spring.graphql.schema.introspection.enabled=false` calls `Introspection.enabledJvmWide(false)` internally. That is a JVM-wide GraphQL Java setting, so you cannot re-enable it per request or per role. Turn it off for internal APIs; for public APIs, keep operational tooling behind an authenticated path. GraphiQL defaults to off (`spring.graphql.graphiql.enabled=false`), as does the schema printer (`spring.graphql.schema.printer.enabled=false`) — do not enable them in production.
- **Page size**: enforce an upper bound on every list field, whether it is a connection or takes `first`/`limit`. Clamp in the resolver (`Math.min(first, 50)`) and validate arguments with Bean Validation as well. This is the amount limiting OWASP describes.
- **Timeouts and resources**: set application-level timeouts, HTTP timeouts, and a response size cap. OWASP warns that a timeout may only trigger after the query has already consumed resources, so depth and count limits come first.
- **Batching attacks**: if you allow multiple operations per HTTP request, cap operations per request, and block sensitive fields (login, OTP, token issuance) from batch requests or apply object-level rate limits.

### 3.4 Cost-based limits combined with rate limiting

- OWASP and graphql.org describe query cost analysis: attach cost weights to fields and types, estimate request cost, reject requests over a maximum, and deduct the cost of accepted requests from the client's budget. Combine it with the token bucket and GCRA from [API Rate Limiting in Practice](/en/posts/api-rate-limiting-design/) and you get "cost C per minute" instead of "N requests per minute". For GraphQL, cost is the right unit.
- With Apollo Router as the gateway, its `limits` config (`max_depth`, `max_height`, `max_aliases`, `max_root_fields`) plays the same role. But one of the seven security fixes in v2.19.2 (2026-12-03) was that `max_root_fields` did not count root fields selected through fragments, allowing unlimited root fields (GHSA-f2gm-xj4w-cvcv). Limits are only enforced on patched versions.

### 3.5 OWASP GraphQL Cheat Sheet checklist

| Item | What it covers | In this article |
|---|---|---|
| Depth limiting | Cyclic and recursive queries; a separate lower limit for nested lists | 3.2 `QueryComplexityLimits.maxDepth` |
| Amount limiting | Reject `first: 99999999`; pagination | 3.3 Page caps |
| Breadth, alias, batch limiting | 100 aliases, batch attacks, brute-force bypasses | 3.2 Field count, 3.3 Batching |
| Cost analysis | Field weights, maximum cost, budget deduction | 3.4 |
| Rate limiting | Per IP and per user, plus the business logic layer | 3.4 |
| Timeouts | Application and infrastructure levels | 3.3 |
| Input validation | Custom scalars and enums, allowlists | 3.3 |
| Authorization | Field and resolver access control, `node`/`nodes` IDOR | 5.6 |
| Secure defaults | Restrict introspection and GraphiQL; no excessive errors | 3.3, 6.2 |

## 4. Persisted Queries — APQ vs. Registered PQL (Trusted Documents)

### 4.1 Two different problems

- **Bandwidth and latency**: sending a long query document, parsing, and validating it on every request. Sending only a hash cuts that down.
- **Safelisting**: letting production execute only documents you approved, blocking malicious depth and alias queries outright.
- APQ (Automatic Persisted Queries) solves the first; PQL (Persisted Query List) and trusted documents solve the second. Because APQ lets clients register arbitrary documents at runtime, it **cannot be a safelist**.

### 4.2 The APQ protocol and its traps

- Apollo APQ v1: the client attaches `extensions.persistedQuery = {"version": 1, "sha256Hash": "<64 hex>"}`. The first request for a query sends the full document plus the hash; the router verifies the hash and stores it. Subsequent requests send the hash only and the router looks up the document.
- Cache miss: the first hash-only request legitimately gets a `PERSISTED_QUERY_NOT_FOUND` error, and the client retries with the full document and hash. A mismatching hash gives `PERSISTED_QUERY_HASH_MISMATCH`, and APQ being disabled gives `PERSISTED_QUERY_NOT_SUPPORTED`.
- Apollo Router enables client APQ caching by default. The in-memory LRU defaults to 512 entries (`apq.router.cache.in_memory.limit`), and multiple instances can share a distributed Redis cache. APQ toward subgraphs is off by default.
- **The hash-length trap**: until v2.16.1 (2026-07-21), APQ hex-decoded the client-supplied `sha256Hash` with `hex::decode` before checking its length, so a megabyte-long hex string could burn CPU and memory. It now rejects any hash that is not exactly 64 characters before decoding and falls through to the normal `PERSISTED_QUERY_NOT_FOUND` response. The same fix was backported to v2.10.5. Upgrade any old Router immediately.
- APQ is a **document cache**, not a response cache. Response caching is separate (HTTP caching, Router `response_cache`).

### 4.3 Registered PQL — build-time registration, safelisting, cache warmup

- PQL (Persisted Query List): the client build produces a list of operations (documents plus IDs) and registers it with the server (GraphOS); the client sends the ID (usually the hash). graphql.org calls this trusted documents and notes that standardization is underway as part of GraphQL over HTTP.
- Because registration happens at build time, PQL becomes an **allowlist**. Unapproved operations get `PERSISTED_QUERY_NOT_IN_LIST`; sending a freeform document when an ID is required gets `PERSISTED_QUERY_ID_REQUIRED`.
- The router can warm up the query plan cache (`experimental_prewarm_query_plan_cache.on_reload`) to cut first-user latency right after a deploy.
- You cannot safelist a public API for third-party clients. graphql.org is explicit that trusted documents are for first-party clients. Public APIs rely on the limits in section 3 plus authorization.

### 4.4 Four security levels and incremental adoption

| Level | Configuration | Behavior | When to move on |
|---|---|---|---|
| Allow operation IDs | `persisted_queries.enabled: true` | Uses the ID if provided, still accepts freeform documents. Works with APQ | Clients start shipping PQL |
| Audit mode | `+ log_unknown: true` | Logs unregistered operations at WARN | No more unregistered operations in the logs |
| Safelisting | `safelist.enabled: true`, `apq.enabled: false` | Only registered operations, by ID or document string | All clients ready to send IDs |
| Safelisting with IDs only | `+ safelist.require_id: true` | Rejects document strings; IDs only | — |

```yaml
persisted_queries:
  enabled: true
  log_unknown: true
  safelist:
    enabled: true
    require_id: false
apq:
  enabled: false # safelisting and APQ cannot be combined
```

- Turning on safelisting **requires turning APQ off**, because APQ is the path clients use to register documents at runtime. Forget that combination and the safelist does nothing.
- All levels require Router v1.32.0 or later (the option was previously named `preview_persisted_queries`). Keep `log_unknown` on during safelisting to see rejected operations. Individual requests can opt out of enforcement via Rhai scripts or coprocessors (internal debug requests, for example).
- Whatever level you choose, the pipeline that ships clients and operations together comes first. If a client uses a new operation that never made it into the PQL, safelisting rejects that request.

### 4.5 Combining with HTTP GET/QUERY and CDN caching

- APQ normally carries the hash in a POST body. Over HTTP GET, the query string contains only `extensions` (the hash), so the URL is short and always the same — good for CDNs and intermediate caches. Spring for GraphQL 2.1 supports HTTP GET too, but it is off by default and enabled with `spring.graphql.http.methods` (section 5.3). First check whether sensitive variables would then land in access logs, browser history, and `Referer` headers.
- CDN invalidation follows the `Cache-Control`, `ETag`, and `Vary` rules in [HTTP Caching and CDN Design](/en/posts/http-caching-cdn-design/). Apollo Router v2.18.0 (2026-09-30) added `response_cache.cdn_invalidation`, emitting a `Cache-Tag` response header for tag-based CDN purges (off by default, `max_bytes` default 16,384). The same version lets you split deferred `@defer` fetches with the `is_deferred` telemetry selector and adds `RedactedError`, which collapses JWT authentication errors into a generic message so accepted algorithms, issuers, and audiences do not leak.
- Router v2.19.0 (2026-10-22) requires `Cache-Control` semantics and explicit `cache_key_headers` for connector response caching. The docs point out that omitting a header your API varies on can mix one user's cached response with another's.

### 4.6 The Spring for GraphQL side

- Spring for GraphQL has no built-in APQ protocol handler. Reduce parse and validation cost with GraphQL Java's `PreparsedDocumentProvider`; the Spring docs use `ApolloPersistedQuerySupport` as the example (`graphQLBuilder.preparsedDocumentProvider(...)` via `GraphQlSource.Builder#configureGraphQl`).
- If you can run a gateway, the clean split is to hand APQ, PQL, safelisting, and cost limits to Apollo Router and let the Spring services focus on field authorization and data loading. Without a gateway, read `extensions.persistedQuery` in a `WebGraphQlInterceptor`, verify the hash against your document map, and return an error for anything outside the allowlist. Either way, keep a test for the path that **refuses to execute an unregistered document**.

```mermaid
sequenceDiagram
  participant C as Client
  participant R as Apollo Router
  participant S as Subgraph
  C->>R: APQ request with hash only, version 1 sha256Hash
  R-->>C: PERSISTED_QUERY_NOT_FOUND
  C->>R: resend full query with sha256Hash
  R->>R: verify hash and store in cache
  R->>S: execute validated query plan
  S-->>R: result
  R-->>C: data and errors
  C->>R: next request sends hash only
  R->>S: look up document in cache and execute
  S-->>R: result
  R-->>C: response
  Note over R: In safelist mode, requests outside the registered IDs are rejected with PERSISTED_QUERY_NOT_IN_LIST
```

### 4.7 Router v2.19.2 security fixes (2026-12-03)

| GHSA | Issue | Impact and response |
|---|---|---|
| GHSA-f2gm-xj4w-cvcv | `limits.max_root_fields` did not count root fields selected through inline or named fragments | Unlimited root fields via fragments. Fixed in 2.19.2 |
| GHSA-fwm7-w7w6-x4wm | Missing transitive access control check on `@interfaceObject` fields using `@requires` or `@fromContext` | Requires recomposing the supergraph; upgrading the router alone is not enough |
| GHSA-273f-mp67-f4rw | `@requiresScopes` and `@policy` values not shaped as lists of lists of strings were ignored | Bypass where an unmet requirement looked satisfied. 2.19.2 and recomposition |
| GHSA-jgwr-x8v6-6q65 | Authorization filter skipped union members selected through named fragments | Unauthorized fields could be selected. Fixed in 2.19.2 |
| GHSA-h49w-hrj5-v553 | Query planner panic on `@skip`/`@include` inside `@defer` | Certain operations panicked. Fixed in 2.19.2 |
| GHSA-2f9q-v356-mm6g | Query deduplication decided before Rhai and coprocessor hooks ran | Requests changed by hooks were treated as identical. Fixed in 2.19.2 |
| GHSA-j3fq-jx5v-cfv3 | Connector string methods counted bytes instead of characters | Behavior change for non-ASCII strings. Fixed in 2.19.2 |

- The history shows that gateway security is tied to the router version. Safelisting, cost limits, and authorization filters are mostly Router features, so pair the layered defense from [Authorization in Practice](/en/posts/authorization-rbac-abac-rebac-design/) with disciplined Router upgrades and supergraph recomposition.

## 5. Spring for GraphQL 2.1 in Practice

### 5.1 Baselines and the version matrix

- As of mid-December 2026, Spring Boot **4.2.1** (2026-12-18) manages Spring for GraphQL **2.1.1**, GraphQL Java **26.2**, java-dataloader **6.0.0**, Spring Framework **7.1.1**, and Spring Security **7.2.1** (verified in the Maven POM). Boot 4.2.0 (2026-11-19) manages Spring for GraphQL 2.1.0 and GraphQL Java 26.1.
- The Boot 4.0.x–4.1.x line (4.1.4 and 4.0.11, 2026-12-18) manages Spring for GraphQL **2.0.8** (2026-12-17) and GraphQL Java **25.2**. Version 2.0.8 also backports the same two bug fixes (#1587/#1588, #1576/#1575).
- Generations: Spring for GraphQL 2.1.x = Boot 4.2.x / GraphQL Java 26.0+; 2.0.x = Boot 4.0–4.1 / GraphQL Java 25.0+; 1.4.x = Boot 3.5 / GraphQL Java 24.0+.
- Why 2.1.1 matters: SSE subscription cancellation when the complete event fails (#1576), WebFlux WebSocket handling of unsolicited PONG frames (#1575), and GraphQL Java 26.2's upgrade to Guava 33.8.0 (a scanner response to CVE-2026-102554; GraphQL Java's own request processing is not affected).

### 5.2 Three security patches — what 2.0.4 (2026-06-10) fixed

| CVE | Flaw | Vulnerable when | Fixed in |
|---|---|---|---|
| CVE-2026-41699 (HIGH) | Unsafe deserialization while processing paginated (Connection) queries; can lead to remote code execution | A Connection field is exposed and the classpath has exploitable deserialization classes | 2.0.4 / 1.4.6 |
| CVE-2026-41700 (HIGH) | Cross-Site WebSocket Hijacking | WebSocket transport enabled, cookie-based session authentication, and no custom WebSocket-level Origin enforcement | 2.0.4 / 1.4.6 |
| CVE-2026-41856 (HIGH) | Annotation detection on `@Controller` data fetchers missed methods in type hierarchies | Spring Security + `@EnableMethodSecurity` + `@Controller` type hierarchies; authorization annotations could be ignored at runtime | 2.0.4 / 1.4.6 |

- Affected versions are 2.0.0–2.0.3, 1.4.0–1.4.5, and 1.2.0–1.3.8. Version 2.0.4 or later (today: 2.1.1 or 2.0.8) resolves them. If you combine pagination fields with annotation-based authorization, upgrade first. CVE-2026-41856 is exactly the case where the `@PreAuthorize` protection described in [Authorization in Practice](/en/posts/authorization-rbac-abac-rebac-design/) could fail at the GraphQL controller layer.

### 5.3 Transports in 2.1 — HTTP GET/QUERY, per-transport operation types, OPTIONS

- New in 2.1.0-M1 (2026-09-24): HTTP GET (#1450), HTTP QUERY (RFC 10008, #1505), per-transport allowed operation types (#1506/#1507), max subscriptions per WebSocket session (#1502), and rejecting unsupported HTTP methods at configuration time (#1526). Version 2.1.0 (2026-11-19) added GraphiQL 6.0.1 and HTTP OPTIONS support (#1552).
- Boot configuration:

```yaml
spring:
  graphql:
    http:
      path: /graphql
      methods: [POST, QUERY]   # POST by default; add GET to allow it
      sse:
        methods: [POST]
        timeout: 60s
    websocket:
      path: /graphql-ws        # leave unset and the WebSocket endpoint stays off
      connection-init-timeout: 10s
      keep-alive: 30s
```

- HTTP GET rules: `query` and `operationName` are plain query string parameters, while `variables` and `extensions` must each be a JSON string. An empty `variables` or `extensions` is the same as absent. **A mutation over GET is rejected with 405 and an `Allow` header**; a mutation over QUERY gets 422 (Unprocessable Content) without `Allow`.
- Watch out: a GET without a `Content-Type` header can be a CORS simple request, and Spring Security's `CsrfFilter` treats GET as safe, so no CSRF token is required. QUERY is not a safe method and requires a CORS preflight and a CSRF token. An app that disabled CSRF for POST will need tokens after moving to QUERY.
- Per-transport operation restrictions attach the allowed operation types to the `ExecutionGraphQlRequest`, and a custom `Instrumentation` checks them just before execution. Disallowed types fail with the `OperationNotSupported` error type and are reflected in the HTTP status. The rule of thumb: HTTP POST allows queries and mutations; subscriptions only over SSE or WebSocket.
- `spring.graphql.http.methods` (default POST) and `spring.graphql.http.sse.methods` (default POST) were added in Boot 4.2.0.

### 5.4 WebSocket — graphql-ws and a per-session subscription cap

- Boot exposes the WebSocket endpoint only when `spring.graphql.websocket.path` is set (add `spring-boot-starter-websocket` for servlet apps; WebFlux needs no extra dependency). The protocol is graphql-ws, and WebSocket can carry regular queries as well as subscriptions.
- New in 2.1: `maxSubscriptionsPerSession` (default -1, unlimited) limits concurrent subscriptions per session and closes the session when the limit is reached. Boot 4.2 exposes only `path`, `connection-init-timeout` (default 60s), and `keep-alive` under `spring.graphql.websocket.*`, so set this option by registering your own `GraphQlWebSocketHandler` bean (the auto-configuration is `@ConditionalOnMissingBean`).

```java
@Bean
GraphQlWebSocketHandler graphQlWebSocketHandler(WebGraphQlHandler handler,
                                                HttpMessageConverter<Object> jsonConverter) {
    return GraphQlWebSocketHandler.builder(handler, jsonConverter, Duration.ofSeconds(10))
            .maxSubscriptionsPerSession(20)
            .keepAliveDuration(Duration.ofSeconds(30))
            .build();
}
```

- For MVC, the message buffer size is set on the Jakarta WebSocket `ServerContainer` (`setDefaultMaxTextMessageBufferSize`). For WebFlux, it follows the underlying server.
- The WebFlux PONG fix in 2.1.1 (#1575) addressed sessions closing when a keepalive control frame arrived. For real-time subscription design, see [SSE vs WebSocket in Practice](/en/posts/sse-vs-websocket-realtime-design/).

### 5.5 Error handling — masking, `@GraphQlExceptionHandler`, and status code boundaries

- Unresolved exceptions default to `ErrorType.INTERNAL_ERROR`, with an opaque response message that contains only the category name and the `executionId` (intentionally hiding implementation details). Unresolved exceptions are logged at ERROR with the `executionId`; resolved exceptions are logged at DEBUG. That `executionId` is the link between the client response and the server log.
- `@GraphQlExceptionHandler` in a controller applies to that controller's exceptions only; in `@ControllerAdvice` it applies across controllers. It receives a `GraphQlErrorBuilder` and returns `GraphQLError`, `Collection<GraphQLError>`, `void`, `Mono`, and so on, with an `ErrorType` (BAD_REQUEST, UNAUTHORIZED, FORBIDDEN, NOT_FOUND, INTERNAL_ERROR) and message.
- Exceptions from non-controller `DataFetcher`s are resolved by `DataFetcherExceptionResolver` beans (or `DataFetcherExceptionResolverAdapter`). Multiple resolvers are called in order and stop at the first one that resolves the exception.
- **Request-level errors are not caught by `DataFetcherExceptionResolver`.** Parse and validation errors happen before execution, so transform the `ExecutionResult` in a `WebGraphQlInterceptor`. Depth and field limit violations (section 3.2) take this path too.
- GraphQL errors arrive in `errors[]`, not as HTTP status codes. Unlike REST's RFC 9457 Problem Details ([Spring Boot Error Handling and RFC 9457 Problem Details](/en/posts/spring-boot-error-handling-problem-details/)), clients and monitoring must look at `errors[].extensions.classification` and `graphql.outcome`.
- GraphQL Java 26.0 added an instrumentation hook (`onExceptionHandled`, #4206/#4207) that observes the `DataFetcherResult` **after** `DataFetcherExceptionHandler` maps exceptions to errors. Attach exception logging and metrics there to see the post-masking result.

### 5.6 Field-level authorization and context propagation

- HTTP URL security blocks the `/graphql` endpoint as a whole; it cannot tell different operations or fields on that URL apart. Do field-level authorization with **`@PreAuthorize` or `@Secured` on the service methods that fetch data**. Spring for GraphQL's context propagation carries the security context down to the data-fetching level.
- Resolvers should go through a service layer instead of reading the database directly, so authorization, transactions, and caching live in one place. `@BatchMapping` is a DataFetcher underneath, so the same principle applies.
- Before 2.0.4, authorization annotations on `@Controller` types in a hierarchy could be ignored (section 5.2). If you use annotation-based authorization, upgrade and keep a test with `@PreAuthorize` on a controller inheritance hierarchy.
- Authorization model choice (RBAC, ABAC, ReBAC) and PDP calls follow [Authorization in Practice](/en/posts/authorization-rbac-abac-rebac-design/). Because every GraphQL field passes through one endpoint, OWASP's advice to check authorization "on edges and nodes" matters even more.

## 6. Observability, Error Handling, and an Operations Checklist

### 6.1 Micrometer observations — what gets recorded

- Register `GraphQlObservationInstrumentation` (`org.springframework.graphql.observation`) and, when an `ObservationRegistry` is present, three observation names appear: `graphql.request` (all transports), `graphql.datafetcher` (non-trivial data fetching only — plain Java property reads are excluded), and `graphql.dataloader` (`@BatchMapping` and manually registered DataLoaders).
- Common keys: `graphql.operation.type` (query, mutation, subscription, or operation when parsing fails), `graphql.outcome` (SUCCESS / REQUEST_ERROR / INTERNAL_ERROR), `graphql.execution.id` (high cardinality), and `graphql.operation.name` (client-supplied, high cardinality).
- datafetcher: `graphql.error.type`, `graphql.field.name`, `graphql.outcome`, `graphql.field.path` (for example `/bookById`, high cardinality). dataloader: `graphql.error.type`, `graphql.loader.name`, `graphql.outcome`, `graphql.loader.size` (high cardinality).
- **Operation name and field path are chosen by the client.** Using them as metric tags causes a cardinality explosion. Keep them in span attributes and log fields, and keep metrics on low-cardinality keys such as operation type and outcome, or on an allowlist.
- For tracing, the transport (HTTP) instrumentation passes the parent observation into the GraphQL context under the `micrometer.observation` key, and GraphQL observations attach to that parent. OpenTelemetry setup, propagation, and sampling for Spring Boot 4 follow [OpenTelemetry Distributed Tracing in Practice](/en/posts/opentelemetry-distributed-tracing-design/); version 2.1.1 ships Micrometer 1.18.1 and Tracing 1.8.1.
- Version 2.0.4 fixed an observation not closing when a DataLoader returned null (#1448). If DataLoader metrics look off, check the version first.

### 6.2 Partial failures and the Federation boundary

- A GraphQL response can carry `data` and `errors` together. When a non-null field errors, the null bubbles up to the nearest nullable parent. Clients must render screens that expect `data` to be partially empty.
- In a Federation with several subgraphs, a failure in one subgraph appears in `errors[]` alongside `data` from subgraphs that succeeded. Spring for GraphQL 2.0.7 (2026-11-19) improved default exception handling for Federation requests (#1514).
- Error exposure at the gateway is a separate policy. Apollo Router hides details by default according to its subgraph error inclusion settings. The `RedactedError` mode added in v2.18.0 (which turns every JWT authentication failure into "Authentication failed") is a good pattern: it keeps failure reasons, algorithms, issuers, and audiences out of client responses while recording `authentication.jwt.failure_code` internally.
- For cross-service tracing, propagate traceparent as in [OpenTelemetry Distributed Tracing in Practice](/en/posts/opentelemetry-distributed-tracing-design/) so one trace covers the GraphQL request, the DataLoader batch, and database or subgraph calls. DataLoader batch functions support context propagation, but verify that executors you create yourself do not lose it.
- Map domain exceptions to `NOT_FOUND` or `BAD_REQUEST` with `@GraphQlExceptionHandler`, and never put internal exceptions, stack traces, or SQL messages in the response. Log `executionId`, operation name, and trace ID together on the server for correlation.

### 6.3 Metrics and alerts

- Latency per operation (p50, p95, p99) and error rate (`graphql.outcome`) — restrict operation names to an allowlist or top N.
- Rejections: the rate of `MaxQueryDepthExceeded` and `MaxQueryFieldsExceeded`, Router limit rejections such as `MAX_ROOT_FIELDS_LIMIT`, APQ miss rate (`PERSISTED_QUERY_NOT_FOUND`), and safelist rejections (`PERSISTED_QUERY_NOT_IN_LIST`, `PERSISTED_QUERY_ID_REQUIRED`).
- DataLoader: batch size distribution (`graphql.loader.size`), data source queries per batch call, and error rate per loader.
- Resources: database connection pool waits, batch function duration, and response size.

### 6.4 Pre-launch review flow

```mermaid
flowchart TD
  A["Start pre-launch review"] --> B["Are depth and field limits lowered to fit the schema?"]
  B -->|"No"| B1["Set per-request QueryComplexityLimits in WebGraphQlInterceptor"]
  B -->|"Yes"| C["Does every list field have a page size cap?"]
  C -->|"No"| C1["Enforce first and limit caps in resolvers and argument validation"]
  C -->|"Yes"| D["Does every N+1 path have a request-scoped DataLoader?"]
  D -->|"No"| D1["Register with BatchLoaderRegistry and check cache keys and tenants"]
  D -->|"Yes"| E["Are Persisted Queries or safelisting enabled?"]
  E -->|"No"| E1["Start in audit mode with log_unknown"]
  E -->|"Yes"| F["On Spring for GraphQL 2.1.1 and GraphQL Java 26.2 or later?"]
  F -->|"No"| F1["Upgrade to a version with the three 2.0.4 security patches"]
  F -->|"Yes"| G["Deploy and wire up metrics and alerts"]
  F1 --> G
```

### 6.5 Checklist

- [ ] Every list field has a page size cap enforced in the resolver
- [ ] `QueryComplexityLimits` is lowered to fit the schema and applied per request in a `WebGraphQlInterceptor` (not left at the 100/100,000 defaults)
- [ ] Alias and batching (multiple operations per request) limits exist, and sensitive fields are protected
- [ ] Every N+1 path has `@BatchMapping` or `BatchLoaderRegistry`, and DataLoaders are request-scoped
- [ ] DataLoader cache keys include authorization or tenant, or caching stays request-scoped
- [ ] Introspection, GraphiQL, and the schema printer are off in production or behind authentication
- [ ] Spring for GraphQL is 2.1.1 (or 2.0.8) or later and GraphQL Java is 26.2 (or 25.2) or later, including the three 2.0.4 security patches
- [ ] If HTTP GET or QUERY is enabled, mutation blocking (405/422), CSRF, and sensitive variable logging are verified
- [ ] Exceptions are masked with `ErrorType` and `executionId`, and request-level errors are handled in an interceptor
- [ ] Field and resolver-level authorization (`@PreAuthorize`, etc.) exists in the service layer
- [ ] If using a gateway (Apollo Router, etc.), the safelisting stage, Router patch version, and supergraph recomposition are managed
- [ ] Alerts cover `graphql.request`, `graphql.outcome`, and DataLoader metrics, and operation names are not used as metric tags

GraphQL's flexibility is not free. The freedom to choose fields comes with the obligation to **limit the shape of requests (section 3), batch data reads (section 2), narrow the set of executable documents (section 4), and make errors and latency visible (section 6)**. Spring for GraphQL 2.1 and GraphQL Java 26 have pulled depth and field limits, transport constraints, and security patches into the framework. The rest is schema design and operating policy.
