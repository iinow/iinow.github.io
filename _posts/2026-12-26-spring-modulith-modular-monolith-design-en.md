---
layout: post
title: "Spring Modulith 2.2 in Production — Module Boundaries, Event Publication Registry, Flyway & Outbox"
summary: "Spring Modulith 2.2 completes events inside the listener transaction, adds ABANDONED and AbandonPolicy, and runs per-module Flyway and outbox externalization."
image: /img/og/spring-modulith-modular-monolith-design-en.png
image_alt: "Spring Modulith 2.2 in Production — Module Boundaries, Event Publication Registry, Flyway & Outbox"
category: Dev
lang: en
ref: spring-modulith-modular-monolith-design
permalink: /en/posts/spring-modulith-modular-monolith-design/
---

<dl class="facts">
  <div><dt>Latest release</dt><dd class="long">2.2.0 <small>Nov 19</small></dd></div>
  <div><dt>Completion default</dt><dd class="long">in-listener</dd></div>
  <div><dt>New state</dt><dd class="long">ABANDONED</dd></div>
  <div><dt>Module Flyway</dt><dd class="long">per-module table</dd></div>
</dl>

Microservices usually get split for teams and deployment units, and the price is a transaction stretched across services plus delivery guarantees you now build yourself. A **modular monolith** keeps one deployment and enforces boundaries in code. The catch is that "enforced in code" does not happen by declaration alone: one stray package import turns a boundary into a wiki page nobody reads.

Spring Modulith turns that boundary into a **verifiable structure**. Modules call each other through published APIs or events, internal packages are blocked by ArchUnit rules, and cross-module event delivery is written to an Event Publication Registry (EPR) in the same transaction so it cannot silently vanish. **2.2.0** went GA on 2026-11-19 (alongside 2.1.3 and 2.0.10), built against Spring Boot **4.2.0** and Spring Framework **7.1**. The theme of this release is not a headline feature but **correctness of the defaults**: event completion now happens inside the listener's transaction, closing the window where the listener committed but the completion marker failed, and failures that resubmission can never fix are now separated into `ABANDONED`.

This guide is for backend teams starting on 2.2 or upgrading from 2.1. It walks from boundary design to enforcement, the event registry in operations, per-module migrations, outbox externalization, and a test and operations checklist. The SQL design of the outbox pattern itself is covered in [Transactional Outbox in Practice](/en/posts/transactional-outbox-pattern/); here the focus is **what Spring Modulith gives you for free and what you still have to supply**.

1. What a modular monolith must enforce — the 2.0 → 2.2 map
2. Designing boundaries — package rules, `NamedInterface`, `allowedDependencies`
3. Enforcing boundaries — `verify()`, startup verification, docs, observability
4. Wiring modules with events — the Event Publication Registry and 2.2 completion and `AbandonPolicy`
5. Per-module Flyway migrations and event externalization with an outbox
6. Testing, operations, failure playbook, and a 12-point checklist

## 1. What a modular monolith must enforce — the 2.0 → 2.2 map

### 1.1 Three things to enforce

Spring Modulith enforces three things.

- **Structure** — the module dependency graph has no cycles, no module references another module's internal packages, and a module depends only on the targets it declared.
- **Connection** — modules stay loosely coupled through domain events, and the gap between the business commit and event delivery is bridged by the EPR table.
- **Lifecycle** — schema migrations, initialization order, and test bootstrap follow the module dependency order.

Leave any of the three to manual discipline and it drifts as the codebase grows. Each 2.x release has followed these same three axes.

### 1.2 2.0 → 2.1 → 2.2

| Version (date) | Baseline | Highlights |
|---|---|---|
| **2.0.0** (2025-11-21) | Spring Boot 4.0 / Framework 7 | Overhauled event publication lifecycle (`PUBLISHED`, `PROCESSING`, `FAILED`, `RESUBMITTED`, completion attempts), per-module Flyway migrations, startup structure verification, Jackson 3 event serialization |
| **2.1.0** (2026-06-11) | Spring Boot 4.1 | **Outbox mode** for event externalization (Namastack, JobRunr), `@ModuleSlicing` to combine with Boot slice tests, `PublishedEvents`/`Scenario` see events from all threads, `registry-trigger-annotation`, JDBC schema creation on by default |
| **2.2.0** (2026-11-19) | Spring Boot 4.2 / Framework 7.1 | Completion happens **inside the listener transaction** by default (`in-listener`), `ABANDONED` state and `AbandonPolicy`, `module :: **` dependency declarations, type-level `NamedInterface` registration, `EventResult.notToArrive()`, second and hour granularity in `Moments`, scheduling disabled for tests |

The 2.2 feature list is short, but four items **change behavior silently on upgrade**. Cross-checking the release notes with Arconia's OpenRewrite migration notes gives the following.

- `spring.modulith.events.completion` now defaults to `in-listener`. To keep the old behavior (complete in a separate transaction after the listener commits), set `in-interceptor`.
- **Any staleness timeout left at zero fails startup** in 2.2. Omit the property to leave that state unmonitored.
- SpEL for externalized routing targets and keys is evaluated against the **original event**, not the mapped payload.
- Tests using `Moments` no longer activate scheduling; passage-of-time events fire only when a test shifts the `TimeMachine`.

Also, `IncompleteEventPublications` (deprecated in 2.1) is replaced by `FailedEventPublications`, and `DelegatingEventExternalizer` is removed. The 2.2.1 milestone has two issues closed, but as of 2026-12-26 the latest GA on Maven Central is **2.2.0**.

### 1.3 Build baseline and dependencies

| Component | Version in 2.2.0 |
|---|---|
| Spring Boot | `4.2.0` (2026-11-19; patch `4.2.1` on 2026-12-18) |
| Spring Framework | `7.1` |
| ArchUnit | `1.5.1` |
| Micrometer Tracing | `1.8.0` |
| Namastack Outbox | `1.10.1` |
| JobRunr | `9.0.4` |
| Java | 25 LTS recommended (Boot 4.2 baseline is Java 17) |

Spring Boot 4.2 also brings Flyway 12.11 and Hibernate 7.4.15. If you use module-aware Flyway or the JDBC EPR, treat that combination as your baseline.

### 1.4 The whole flow on one diagram

```mermaid
flowchart TB
  S["Order service @Transactional"] --> P["Persist order + publish OrderCompleted"]
  P --> R["EPR: insert event_publication row per listener<br/>PUBLISHED, same transaction"]
  R --> C["Original transaction commits"]
  C --> L["@ApplicationModuleListener runs<br/>PROCESSING"]
  L --> T["Listener transaction<br/>inventory and payment follow-up"]
  T --> D{"completion setting"}
  D -->|"default in-listener"| M["COMPLETED right before commit<br/>same transaction"]
  D -->|"in-interceptor"| I["After listener commits<br/>COMPLETED in a separate transaction"]
  M --> X["Optional: outbox externalization"]
  I --> X
  X --> B["Kafka or AMQP broker"]
  L -.->|"exception"| F["FAILED"]
  F -.->|"AbandonPolicy"| A["ABANDONED"]
```

### 1.5 Five decisions to make first

1. How to draw module boundaries and what to expose as API or `NamedInterface` (chapter 2)
2. When to enforce boundaries — tests only, or also at startup (chapter 3)
3. Use JDBC for the EPR, pick a completion mode (`update`/`delete`/`archive`), and decide on an `ABANDONED` policy (chapter 4)
4. Whether modules own their migration files, and which outbox carries events to external systems (chapter 5)
5. How far `Scenario` integration tests should verify module interaction (chapter 6)

## 2. Designing boundaries — package rules, `NamedInterface`, `allowedDependencies`

### 2.1 Three levels of package rules

Module detection treats each **direct sub-package** of the `@SpringBootApplication` package as one module. Complexity comes in three levels.

- **Simple module** — no sub-packages. Every `public` type in the module package is API, and `package-private` types are invisible to other packages at compile time.
- **Advanced module** — the module package has sub-packages. Only the module's **base package** is API; `internal` and any other sub-package cannot be referenced from other modules.
- **Nested modules** — a sub-package annotated with `@ApplicationModule` becomes a module of its own. A nested module may reach its parent's internals, but sibling modules and outside modules see only the parent's exposed types.

When migrating a legacy codebase gradually, `@ApplicationModule(type = Type.OPEN)` allows internal references. The reference docs warn that in a fully modularized application an open module usually signals a packaging problem rather than a design choice.

### 2.2 A sample layout

```text
src/main/java/com/acme/shop
├─ ShopApplication.java
├─ order
│  ├─ OrderManagement.java          ← API (Spring bean)
│  ├─ OrderCompleted.java           ← public event
│  ├─ OrderRepository.java
│  └─ internal
│     └─ OrderPricing.java          ← off-limits to other modules
├─ inventory
│  ├─ InventoryManagement.java
│  └─ internal
│     └─ StockLedger.java
├─ payment
│  ├─ PaymentManagement.java
│  ├─ spi
│  │  ├─ package-info.java          ← @NamedInterface("spi")
│  │  └─ PaymentGateway.java
│  └─ internal
│     └─ PgPaymentGateway.java
├─ shared
│  └─ Money.java
└─ ShopApplicationTests.java
```

### 2.3 Declaring dependencies in `package-info.java`

```java
// com/acme/shop/order/package-info.java
@org.springframework.modulith.ApplicationModule(
    displayName = "Order",
    allowedDependencies = { "inventory :: **", "payment :: spi", "shared" }
)
package com.acme.shop.order;
```

```java
// com/acme/shop/payment/spi/package-info.java
@org.springframework.modulith.NamedInterface("spi")
package com.acme.shop.payment.spi;
```

As soon as a module declares **any** `allowedDependencies`, verification rejects dependencies on anything not listed. Modules without a declaration keep the default rule (public API only). Declaring dependencies module by module makes every new dependency visible in code review.

### 2.4 Visibility and dependency syntax

| Declaration | Reachable | Notes |
|---|---|---|
| (none) | Another module's base package and its `NamedInterface` packages | Default rule |
| `"order"` | `order` base package only | Internal packages rejected |
| `"order :: spi"` | Only the `spi` named interface of `order` | `OrderManagement` in the base package is rejected |
| `"order :: *"` | All **explicitly declared** named interfaces of `order` | Base package excluded |
| `"order :: **"` | Base package plus all named interfaces | **New in 2.2** (GH-1924); same as `{"order", "order :: *"}` |
| `internal` and other sub-packages | Always rejected | Parent and nested modules are exceptions |
| `@Modulithic(sharedModules = "shared")` | `shared` is included in every module test and verification | A shared module listing itself as an allowed target was fixed in 2.2 (GH-1927) |

The most common mistake is assuming `:: *` includes the base package. It does not. Use 2.2's `:: **`, or spell out `{"order", "order :: *"}`.

### 2.5 Registering `NamedInterface` by type (2.2)

Beyond package-level `@NamedInterface`, 2.2 lets you attach a named interface to a **set of types** programmatically (GH-1839). `NamedInterface.of(name, Classes, Predicate)` and `NamedInterfaces.of(List)` became public API, so an `ApplicationModuleDetectionStrategy` can implement `detectNamedInterfaces(...)`.

```java
public class ShopNamedInterfaces implements ApplicationModuleDetectionStrategy {

  @Override
  public Stream<JavaPackage> getModuleBasePackages(JavaPackage root) {
    return ApplicationModuleDetectionStrategy.directSubPackage().getModuleBasePackages(root);
  }

  @Override
  public NamedInterfaces detectNamedInterfaces(JavaPackage basePackage,
      ApplicationModuleInformation information) {
    var spi = NamedInterface.of("spi", basePackage,
        javaClass -> javaClass.getSimpleName().endsWith("Gateway"));

    return NamedInterfaces.of(List.of(spi));
  }
}
```

You can now expose "the gateway interface family only" without moving packages. If you change the detection strategy, register it via `spring.modulith.detection-strategy` and move the customization into production sources so runtime verification and observability use the same model, as the docs require.

### 2.6 Drawing the dependency direction

```mermaid
flowchart TB
  subgraph ORDER["order module"]
    O["OrderManagement<br/>declares allowedDependencies"]
  end
  subgraph PAYMENT["payment module"]
    PS["payment.spi<br/>@NamedInterface spi"]
    PI["payment.internal<br/>off-limits to others"]
  end
  I["inventory module<br/>base package is API"]
  SH["shared module<br/>@Modulithic sharedModules"]
  O -->|":: ** allows public API and every NamedInterface"| I
  O -->|":: spi allowed"| PS
  O -.->|"reference rejected by verification"| PI
  I --> SH
```

### 2.7 Domain events are part of the boundary

Two rules keep event-driven coupling honest.

- **Events live in the publishing module's public package.** If a listener in another module imports an event type from `order.internal`, that is a boundary violation.
- **Keep the direction one-way.** `order` publishes `OrderCompleted`, `inventory` listens. `inventory` must not call back into `order` beans; whatever it has to do with the event stays inside its own module.

In 2.2, `@DomainEvent` on a parent type is now detected (GH-1118), and the violation message for referencing non-exposed types is no longer ambiguous (GH-1778). If a module canvas is missing an event, check the inheritance chain.

## 3. Enforcing boundaries — `verify()`, startup verification, docs, observability

### 3.1 What `ApplicationModules.verify()` checks

```java
ApplicationModules modules = ApplicationModules.of(ShopApplication.class);
modules.verify();
```

Three checks run:

1. **No cycles** at module level — the dependency graph must be a DAG.
2. **No internal references** — types in another module's internal packages are rejected.
3. **Only declared dependencies** — modules that declared `allowedDependencies` reject everything else.

If jMolecules ArchUnit integration is on the classpath, its DDD and architecture rules run automatically as well. To ignore individual violations, call `detectViolations()` instead and finish with `throwIfPresent()`.

```java
ApplicationModules.of(ShopApplication.class)
    .detectViolations()
    .filter(violation -> !violation.getDescription().contains("legacy"))
    .throwIfPresent();
```

To disable defaults or add rules, pass `VerificationOptions`.

```java
var options = VerificationOptions.defaults()
    .withAdditionalVerifications(JMoleculesArchitectureRules.ensureHexagonal(VerificationDepth.STRICT));

ApplicationModules.of(ShopApplication.class).verify(options);
```

### 3.2 Pin the structure in a test

The first test to add is a one-file structure test. Without it, every other rule is documentation nobody reads.

```java
class ModularityTests {

  static final ApplicationModules modules = ApplicationModules.of(ShopApplication.class);

  @Test
  void verifiesModuleStructure() {
    modules.verify();
  }

  @Test
  void writesDocumentation() {
    new Documenter(modules)
        .writeModulesAsPlantUml()
        .writeIndividualModulesAsPlantUml()
        .writeModuleCanvases();
  }
}
```

Adding `spring-modulith-starter-test` in test scope brings in `spring-modulith-core`, `spring-modulith-test`, and `spring-modulith-docs`.

### 3.3 Verify at startup too (2.0+)

If a package ships after bypassing tests and breaks a boundary, you want to know at startup rather than in production. With `spring-modulith-runtime` on the classpath and `spring.modulith.runtime.verification-enabled=true`, `RuntimeApplicationModuleVerifier` checks the arrangement during startup and aborts the context on violations.

```yaml
spring:
  modulith:
    runtime:
      verification-enabled: true
```

The same runtime module runs `ApplicationModuleInitializer` beans in module dependency order and exposes the `ApplicationModules` bean, so initialization order no longer depends on hand-tuned `@Order` values.

### 3.4 Generated documentation — C4, UML, Module Canvas

`Documenter` produces three artifacts, written to `spring-modulith-docs` inside the build directory by default.

- **Component diagrams** — `writeModulesAsPlantUml()` renders the whole module graph in C4 style (the default), `writeIndividualModulesAsPlantUml()` renders per-module subsets as PlantUML. For classic boxes, use `DiagramOptions.defaults().withStyle(DiagramStyle.UML)`.
- **Application Module Canvas** — `writeModuleCanvases()` writes one Asciidoc table per module: exposed Spring components, aggregate roots, published and listened-to events, configuration properties. Good raw material for design reviews.
- **Aggregating document** — `writeDocumentation()` or `writeAggregatingDocument()` produces `all-docs.adoc` linking every diagram and canvas.

Published events appear on a canvas only when the event type carries jMolecules `@DomainEvent` (or implements `DomainEvent`), and property descriptions come from `spring-boot-configuration-processor` metadata. Module descriptions come from `package-info.java` Javadoc (2.0). In 2.2, unstable relationship ordering in generated PlantUML (GH-1991) and lost initializer ordering in AOT-generated module metadata (GH-1864) were fixed.

### 3.5 Runtime insight — actuator and Micrometer

Adding `spring-modulith-starter-insight` (runtime scope) brings actuator and observability support at once.

- **`/actuator/modulith`** — JSON per module with `basePackage`, `displayName`, `dependencies[].target`, and `dependencies[].types` (`DEFAULT`, `USES_COMPONENT`, `EVENT_LISTENER`). In production you can tell whether a module depends on another through events only or through bean injection.
- **Observation spans** — bean calls on module APIs and event listener executions get Micrometer spans tagged `module.identifier`, `module.name`, `module.method`, and `module.invocation-type` (`bean` or `event listener`).
- **Metrics** — `module.events.published` (all events) and `module.events.published.$moduleIdentifier.$simpleEventTypeName` (per event). Add domain tags per event with a `ModulithEventMetricsCustomizer` bean.

In 2.1 observability was split into `spring-modulith-observability-api` and `spring-modulith-observability-core`; 2.2 fixed missing interception for methods declared on module APIs but implemented in non-exposed types (GH-1712) and generic type handling in `FormattableType` (GH-1748). The tracing pipeline itself comes from Spring Boot 4.2's OpenTelemetry support.

### 3.6 Which tool for which job

| Tool | When it runs | Fails when | Setting or API |
|---|---|---|---|
| `ApplicationModules.verify()` | Unit / structure test | CI | `spring-modulith-starter-test` |
| Startup verification | Right after deploy | Context startup | `spring.modulith.runtime.verification-enabled=true` |
| `Documenter` | Docs build | Test (optional) | `spring-modulith-docs` |
| Actuator | During operation | Never (read) | `/actuator/modulith` |
| Spans and metrics | During operation | Never | `spring-modulith-starter-insight` |

## 4. Wiring modules with events — the Event Publication Registry and 2.2 completion and `AbandonPolicy`

### 4.1 `@ApplicationModuleListener` and the EPR

Cross-module follow-up work starts with `@ApplicationModuleListener`. It is shorthand for `@Async` + `@TransactionalEventListener` + `@Transactional(propagation = REQUIRES_NEW)`.

```java
@Component
@RequiredArgsConstructor
class InventoryManagement {

  private final StockRepository stock;

  @ApplicationModuleListener
  void on(OrderCompleted event) {
    event.lines().forEach(line -> stock.decrease(line.sku(), line.quantity()));
  }
}
```

The publishing side only hands the event to `ApplicationEventPublisher`.

```java
@Service
@RequiredArgsConstructor
class OrderManagement {

  private final OrderRepository orders;
  private final ApplicationEventPublisher events;

  @Transactional
  public void complete(OrderId id) {
    var order = orders.findById(id).orElseThrow();
    order.complete();
    events.publishEvent(new OrderCompleted(order.getId(), order.lines()));
  }
}
```

At publication time the EPR inserts one `event_publication` row **per transactional listener** inside the original business transaction. Three listeners mean three rows. A failing listener leaves its row behind for resubmission; success marks it completed. By default every AFTER_COMMIT `@TransactionalEventListener` (including meta-annotations) is tracked; `spring.modulith.events.registry-trigger-annotation` narrows tracking to listeners carrying one annotation (2.1.2+, GH-1630). Set it to `@ApplicationModuleListener` and plain `@TransactionalEventListener` listeners used for cache refresh or logging drop out of serialization entirely.

### 4.2 Six publication states

The lifecycle arrived in 2.0; 2.2 added `ABANDONED`. Besides status, each publication row tracks **completion attempts** (`completionAttempts`, incremented when moving to `PROCESSING`) and the **last resubmission date** (`lastResubmissionDate`).

```mermaid
stateDiagram-v2
  state "PUBLISHED stored and waiting" as PUBLISHED
  state "PROCESSING listener running" as PROCESSING
  state "COMPLETED done" as COMPLETED
  state "FAILED failed" as FAILED
  state "RESUBMITTED queued again" as RESUBMITTED
  state "ABANDONED given up" as ABANDONED
  [*] --> PUBLISHED: publishing transaction commits
  PUBLISHED --> PROCESSING: listener starts, completion_attempts increments
  PROCESSING --> COMPLETED: right before listener tx commit, in-listener
  PROCESSING --> FAILED: listener throws
  PROCESSING --> FAILED: Staleness Monitor marks it
  PUBLISHED --> FAILED: Staleness Monitor marks it
  FAILED --> RESUBMITTED: FailedEventPublications.resubmit
  RESUBMITTED --> PROCESSING: runs again
  FAILED --> ABANDONED: AbandonPolicy ABANDON
  COMPLETED --> [*]: purge or archive
  ABANDONED --> [*]: purge
```

| State | Meaning | Transition |
|---|---|---|
| `PUBLISHED` | Publishing transaction committed, waiting for a listener | `PROCESSING` when claimed |
| `PROCESSING` | Listener claimed and is running; attempt count incremented | `COMPLETED` on success, `FAILED` on exception |
| `COMPLETED` | Listener succeeded. Completion date set (row deleted in delete mode) | Purged later |
| `FAILED` | Listener threw, or the Staleness Monitor marked a stuck row | `RESUBMITTED` on resubmit, `ABANDONED` by policy |
| `RESUBMITTED` | A failed row was queued again | `PROCESSING` when it runs |
| `ABANDONED` | Policy decided resubmission is pointless; permanently given up (2.2) | Purge only |

### 4.3 2.2 completion timing — `in-listener` vs `in-interceptor`

Previously the completion marker was written in its own transaction **after** the listener transaction committed. If the process died between the two, the listener's work was durable while the publication row stayed incomplete, so resubmission ran the listener twice. 2.2 moves the marker into a `TransactionSynchronization` on the listener's transaction, right before commit (GH-1961).

| Aspect | `in-listener` (2.2 default) | `in-interceptor` (2.1 and earlier) |
|---|---|---|
| Marker written | Right before listener transaction commits | After listener transaction ends, in its own transaction |
| Atomicity | Listener changes and completion commit or roll back together | Listener commit and marker are separate |
| If marker write fails | Listener work rolls back too | Listener work stays, row incomplete, listener reruns |
| Async listener (`CompletableFuture`) | Awaited inside the transaction; synchronization registered only on success, failed future fails the transaction | Not awaited |
| No transaction or read-only | Falls back to interceptor behavior | Interceptor behavior |
| Setting | `spring.modulith.events.completion: in-listener` | `spring.modulith.events.completion: in-interceptor` |

With `in-listener`, **a failure while writing the completion marker rolls back the listener's work**. That is usually what you want, but it also means the marker write participates in the listener transaction's locks and isolation level. If a listener holds an event row lock for long, review lock duration as in [Transaction Isolation and MVCC in Practice](/en/posts/transaction-isolation-mvcc-design/). Conversely, if a marker failure must never undo listener work, switch back to `in-interceptor`.

### 4.4 `ABANDONED` and `AbandonPolicy` (2.2)

Some failures are never worth resubmitting: a payload that can never be deserialized, or a permanent error from a downstream system. 2.2 marks such publications `ABANDONED` instead of `FAILED`, removing them from resubmission and from the Staleness Monitor.

```java
public interface AbandonPolicy {
  Decision shouldAbandon(EventPublication publication);   // ABANDON, RETAIN, DEFAULT
}
```

- Register as many `AbandonPolicy` beans as you need. They are consulted in `@Order`/`Ordered` order and the first `ABANDON` or `RETAIN` wins.
- If every policy returns `DEFAULT` (or none is registered), the framework default applies: `spring.modulith.events.resubmission.abandon-after-attempts` (default `-1`). At `-1` the default is disabled and behavior matches 2.1.
- A policy is consulted **at the moment a listener throws**. It is not applied retroactively to rows already `FAILED`. Call `FailedEventPublications.applyAbandonPolicy()` explicitly if you need to evaluate old failures.
- `AbandonedEventPublications` — the counterpart of `CompletedEventPublications` — lists and purges abandoned rows. The active completion mode (`update`/`delete`/`archive`) governs `ABANDONED` persistence just as it does for `COMPLETED`.

```java
@Component
class PoisonMessageAbandonPolicy implements AbandonPolicy {

  @Override
  public Decision shouldAbandon(EventPublication publication) {
    var attempts = publication.getCompletionAttempts();
    if (publication.getEventType().startsWith("com.acme.shop.order.") && attempts >= 5) {
      return Decision.ABANDON;
    }
    if (attempts >= 10) {
      return Decision.ABANDON;
    }
    return Decision.DEFAULT;
  }
}
```

The criteria for separating retry from a dead-letter queue carry over almost unchanged from [Kafka Consumer Retry and DLQ in Practice](/en/posts/kafka-consumer-retry-dlq-design/). The difference is that instead of a broker DLT you flip one database row to `ABANDONED` and alert on that status.

### 4.5 The Staleness Monitor

If the app dies or a listener hangs, rows get stuck in `PUBLISHED`, `PROCESSING`, or `RESUBMITTED`. After a configured duration a scheduled task flips them to `FAILED` so resubmission can pick them up.

```yaml
spring:
  modulith:
    events:
      staleness:
        check-interval: 1m      # default 1 minute
        published: 10m
        processing: 5m
        resubmitted: 10m
```

- All three timeouts default to `Duration.ZERO`, and **if all are zero the monitor is not registered at all**.
- Since 2.2, **a timeout left at zero fails startup**. Remove the property for any state you do not want monitored.
- Related fixes in 2.2: zero timeouts treated as immediately expired (GH-1917), retries marked stale prematurely (GH-1836), JDBC and JPA repositories ignoring minimum resubmission age (GH-1908), and completed rows being claimed and marked failed again (GH-1925).
- The misspelled `check-intervall` key from 2.1.0 is corrected to `check-interval` (GH-1757).

### 4.6 Resubmission and cleanup

```java
@Component
@RequiredArgsConstructor
class EventMaintenance {

  private final FailedEventPublications failed;
  private final CompletedEventPublications completed;
  private final AbandonedEventPublications abandoned;

  // Only FAILED rows, at least one minute old, 100 at a time
  @Scheduled(fixedDelayString = "PT1M")
  void resubmitFailed() {
    failed.resubmit(ResubmissionOptions.defaults()
        .withBatchSize(100)
        .withMinAge(Duration.ofMinutes(1)));
  }

  @Scheduled(cron = "0 30 4 * * *")
  void purge() {
    completed.deletePublicationsOlderThan(Duration.ofDays(7));
    abandoned.deletePublicationsOlderThan(Duration.ofDays(30));
  }
}
```

- `FailedEventPublications.resubmit(ResubmissionOptions)` targets `FAILED` only; `IncompleteEventPublications` (deprecated in 2.2) resubmits everything incomplete. Prefer the former when upgrading.
- `ResubmissionOptions` supports batch size, maximum in-flight count, minimum age, and filters by event type or attempt count. Resubmission moves a row to `RESUBMITTED` and updates the resubmission date.
- `spring.modulith.events.republish-outstanding-events-on-restart` (default `false`) replays incomplete rows at startup, but in a multi-instance deployment another instance may still be processing them; the docs advise against it there. Run resubmission from one batch node or guard it with a lock as described in [Distributed Scheduler Design](/en/posts/distributed-scheduler-design/).

### 4.7 Persistence — JDBC vs JPA

| Aspect | `spring-modulith-starter-jdbc` | `spring-modulith-starter-jpa` |
|---|---|---|
| Mechanism | Writes through JDBC, bypassing the JPA provider | Persists through a JPA entity |
| PostgreSQL schema | Matches the documented `TEXT`/`TIMESTAMPTZ` schema | Hibernate-generated DDL can make `serialized_event` `varchar(255)` (GH-1057) |
| Schema creation | `spring.modulith.events.jdbc.schema-initialization.enabled` (on by default since 2.1) | Depends on `spring.jpa.hibernate.ddl-auto` |
| Recommendation | **Recommended even in JPA apps** | When JPA batching for many events per transaction matters |
| Notes | `use-legacy-structure` (default `false`) selects the pre-2.0 columns | Consistency issues with JPA mappings, deprecation under consideration (GH-1543) |

The maintainer has answered repeatedly: use the JDBC implementation even for JPA deployments. JPA adds little for publication management, and letting Hibernate create the schema cannot express vendor-specific `TEXT` types. Keep the EPR on JDBC and let Flyway own the schema; that is the most predictable setup.

```sql
-- Current 2.2 schema for PostgreSQL
CREATE TABLE IF NOT EXISTS event_publication
(
  id                     UUID NOT NULL,
  listener_id            TEXT NOT NULL,
  event_type             TEXT NOT NULL,
  serialized_event       TEXT NOT NULL,
  publication_date       TIMESTAMP WITH TIME ZONE NOT NULL,
  completion_date        TIMESTAMP WITH TIME ZONE,
  status                 TEXT,
  completion_attempts    INT,
  last_resubmission_date TIMESTAMP WITH TIME ZONE,
  PRIMARY KEY (id)
);
CREATE INDEX IF NOT EXISTS event_publication_serialized_event_hash_idx
  ON event_publication USING hash(serialized_event);
CREATE INDEX IF NOT EXISTS event_publication_by_completion_date_idx
  ON event_publication (completion_date);
```

Set `spring.modulith.events.jdbc.schema-initialization.enabled=false` and put this DDL in a Flyway migration; manage `event_publication_archive` the same way if you use archive mode. For how to apply `CREATE INDEX` without downtime, see [Zero-Downtime Schema Migration](/en/posts/zero-downtime-schema-migration/).

### 4.8 The three completion modes

| `completion-mode` | What happens on completion | `CompletedEventPublications` | Operations |
|---|---|---|---|
| `update` (default) | Sets `completion_date` and status | Available | Rows accumulate; purging required |
| `delete` | Deletes the row | Unavailable | No cleanup burden, no history |
| `archive` | Copies to `event_publication_archive`, deletes the original | Available | Manage history and table size |

`ABANDONED` follows the same strategy, so `delete` also removes abandoned rows. If audit matters, start with `archive`.

### 4.9 A practical 2.2 configuration

```yaml
spring:
  modulith:
    events:
      completion: in-listener            # 2.2 default
      completion-mode: archive
      registry-trigger-annotation: org.springframework.modulith.events.ApplicationModuleListener
      resubmission:
        abandon-after-attempts: 10
      staleness:
        check-interval: 1m
        processing: 5m
        published: 10m
        resubmitted: 10m
      jdbc:
        schema-initialization:
          enabled: false                 # Flyway owns the schema
    runtime:
      verification-enabled: true
      flyway-enabled: true
```

### 4.10 The EPR is at-least-once

What the EPR guarantees is **at-least-once** delivery. `in-listener` narrows the window, but resubmission, a crash, or the `in-interceptor` fallback can still run the same event again. Listeners must be idempotent.

- Add an inbox key to the business table, such as `UNIQUE (aggregate_id, event_id)`, and ignore duplicates.
- For "increment/decrement" logic without a key, use a conditional UPDATE guarded by the event ID.
- If the listener calls an external API, send an idempotency key with that request too.

The inbox section of [Transactional Outbox in Practice](/en/posts/transactional-outbox-pattern/) and the proxy and rollback notes in [Spring `@Transactional` Pitfalls](/en/posts/spring-transactional-pitfalls/) complete the picture.

## 5. Per-module Flyway migrations and event externalization with an outbox

### 5.1 Each module owns its table migrations (2.0+)

Once modules own their schema, ownership is explicit: the `order` module creates its tables. Setting `spring.modulith.runtime.flyway-enabled=true` makes Spring Modulith adjust Flyway.

| Location | Handling |
|---|---|
| `classpath:db/migration` (default location) | Root folder becomes `db/migration/__root`, using the default history table (`flyway_schema_history`) |
| `classpath:db/migration/$moduleIdentifier` | History table `flyway_schema_history_$moduleIdentifier`, baseline version 0, baseline-on-migrate |
| Locations ending in a wildcard | Left untouched |
| Module dependency order | Migrations of a module run after the modules it depends on |
| Tests | Only the root migrations plus migrations of modules in the test run |

Version numbers are effectively **module-scoped**. `V1__create_orders.sql` in `order` and `V1__create_stock.sql` in `inventory` do not collide. Do not use global sequencing ("release 7").

```text
src/main/resources/db/migration
├─ __root
│  └─ V1__extensions.sql            ← shared by all environments (extensions, common schema)
├─ order
│  ├─ V1__orders.sql
│  └─ V2__orders_add_currency.sql
├─ inventory
│  └─ V1__stock.sql
└─ payment
   └─ V1__payments.sql
```

To narrow execution further, register an `org.springframework.modulith.runtime.flyway.MigrationFilter` bean. 2.1 stopped running Flyway for modules without migration files (GH-1684), and 2.2 fixed `__root` migrations not running in tests (GH-1750).

One caveat: module-aware Flyway aligns **execution order** with the dependency graph, but it does not remove locking risk from live DDL. `ALTER TABLE` still belongs to the expand-contract discipline in [Zero-Downtime Schema Migration](/en/posts/zero-downtime-schema-migration/). Avoid cross-module foreign keys and reference aggregates by ID; decide that at the same time.

### 5.2 The three steps of event externalization

Events headed to **outside systems**, not other modules, are selected with `@Externalized`.

1. **Selection** — by default, event types inside the Spring Boot auto-configuration package annotated with `@Externalized` (Spring Modulith or jMolecules). Programmatic selection by type or package is available through `EventExternalizationConfiguration.externalizing().select(...)`.
2. **Mapping (optional)** — replace the event with an external payload or add headers (Kafka and AMQP support headers).
3. **Routing** — `@Externalized("customer-created::#{#this.getLastname()}")` uses the `$target::$key` pattern; both sides are SpEL. Without a target, the application-relative type name (`sample.SampleEvent`) is used.

```java
@Externalized("shop.orders.order-completed::#{#this.orderId()}")
public record OrderCompleted(OrderId orderId, List<OrderLine> lines, Instant completedAt) {}
```

If several threads send events to the broker at once, later events can overtake earlier ones. When order matters, set `spring.modulith.events.externalization.serialize-externalization=true` (2.0+) to send one at a time.

### 5.3 Default externalization vs outbox mode

The built-in externalization is **one async `@ApplicationModuleListener`** pushing to the broker. The reference docs themselves note that it "lacks critical features developers might expect from actual outbox pattern implementations." Since 2.1 you can set `spring.modulith.events.externalization.mode=outbox` to delegate to Namastack Outbox or JobRunr.

| Aspect | `module-listener` (default) | Namastack Outbox | JobRunr Outbox |
|---|---|---|---|
| How to enable | Default | `spring-modulith-starter-namastack` + `mode=outbox` | `spring-modulith-starter-jobrunr` + `mode=outbox` |
| Storage | EPR table (`event_publication`) | Its own outbox store (relational DB) | JobRunr storage (SQL by default) |
| Ordering | Only via `serialize-externalization=true` | Per-key ordering | Job scheduler queues |
| Retries | EPR resubmission API | Outbox poller retries | JobRunr retries |
| Transaction participation | EPR row written in the same transaction | Outbox row written with business data | DataSource proxy joins the Spring transaction (GH-1655) |
| Bundled version | Built in | Namastack Outbox `1.10.1` | JobRunr `9.0.4` |
| Limits | No fine-grained ordering or backoff policy | Relational databases only | You operate JobRunr storage |

Even in `outbox` mode, the EPR still handles selection (`@Externalized`) and payload mapping; only delivery moves to the outbox. After externalization an `EventExternalized` event is published (2.1, GH-1642) for metrics or logging. With RabbitMQ, outbox mode requires publisher confirms (2.1, GH-1727), and delivery blocks (GH-1687).

### 5.4 Choosing the externalization path

```mermaid
flowchart TB
  E["@Externalized domain event published"] --> M{"externalization.mode"}
  M -->|"module-listener default"| ML["@ApplicationModuleListener sends<br/>to the broker after commit"]
  M -->|"outbox, 2.1+"| OX["Namastack Outbox<br/>or JobRunr 9"]
  OX --> OT["Outbox row stored in the same transaction<br/>committed with the business change"]
  OT --> OD["Poller delivers asynchronously<br/>per-key ordering and retries"]
  ML --> B["Kafka or AMQP broker"]
  OD --> B
  ML -.->|"on failure, EPR resubmission"| RS["FailedEventPublications"]
  OD -.->|"retries exhausted"| DL["Failure record and alert"]
```

### 5.5 Externalization bugs fixed in 2.2

If you run externalization in production, several fixes land just by upgrading.

- Routing SpEL is evaluated against the **original event**, not the mapped payload (GH-1896). Write expressions against the original event as in 5.2.
- Namastack Outbox stores the original domain event rather than the mapped value (GH-1895); routing key resolution fixed (GH-1861).
- `ClassCastException` with listeners built via `ApplicationListener.forPayload(...)` (GH-1783).
- Rabbit configuration conflict when Jackson 2 is on the classpath (GH-1776).
- Non-serializable events crashing even though the listener was excluded via `registry-trigger-annotation` (GH-1903).
- MongoDB archive completion mode (GH-1412) and MongoDB Staleness Monitor marking `FAILED` (GH-1855).

## 6. Testing, operations, failure playbook, and a 12-point checklist

### 6.1 Bootstrapping modules with `@ApplicationModuleTest`

`@ApplicationModuleTest` boots all layers like `@SpringBootTest` but limits the bootstrap to **the module under test and its dependencies**.

- `STANDALONE` (default) — only the current module
- `DIRECT_DEPENDENCIES` — plus direct dependencies
- `ALL_DEPENDENCIES` — the whole dependency tree

Efferent bean dependencies (beans in other modules) fail the bootstrap; mock them with `@MockitoBean` rather than widening the module set. Many injected cross-module dependencies are a signal to replace them with events.

Since 2.1, `@ModuleSlicing` combines vertical module slicing with Boot's horizontal slices.

```java
@ModuleSlicing
@DataJpaTest
class OrderRepositoryTests {
  @Autowired OrderRepository orders;
  // …
}
```

Note that Boot 4 moved test annotations to new packages (`org.springframework.boot.data.jpa.test.autoconfigure.DataJpaTest`). Boot 4.2 also had `@ApplicationModuleTest` resolution issues on `@Nested` classes, fixed in 2.2 RC (GH-1890).

### 6.2 The `Scenario` API and `notToArrive()`

`Scenario` expresses "stimulus → expected outcome" as one chain. Start with `publish()` or `stimulate()`, then `andWaitForEventOfType(...)`, `matching(...)`, and finish with `toArriveAndVerify(...)`. Stimuli run inside a new transaction callback, so they are not rolled back by `@Transactional` tests; clean up state yourself with `andCleanup(...)`.

```java
@ApplicationModuleTest
class InventoryIntegrationTests {

  @Test
  void completedOrderDecreasesStock(Scenario scenario) {
    scenario.publish(new OrderCompleted(orderId, List.of(new OrderLine("SKU-1", 2))))
        .andWaitForEventOfType(StockDecreased.class)
        .matching(event -> event.sku().equals("SKU-1"))
        .toArriveAndVerify(event -> assertThat(event.remaining()).isEqualTo(8));
  }

  @Test
  void cancelledOrderDoesNotDecreaseStock(Scenario scenario) {
    scenario.publish(new OrderCancelled(orderId))
        .andWaitAtMost(Duration.ofSeconds(1))
        .forEventOfType(StockDecreased.class)
        .notToArrive();
  }
}
```

`notToArrive()` is new in 2.2 (GH-1357). Absence of an event can only be shown by waiting, so it **runs the full wait time before passing**. Keep `andWaitAtMost` short; the default wait would make the test slow. `notToArriveAndVerify(result -> ...)` also hands over the stimulus result.

You can also inject `PublishedEvents` or `AssertablePublishedEvents` and assert with `ofType(...).matching(...)`. Since 2.1 both APIs see **events from every thread** by default (`spring.modulith.test.thread-bound-published-events=false`). Events from async listeners are now captured, so tests that asserted exact counts deserve a review.

### 6.3 Change-aware test execution

With `spring-modulith-junit` in test scope, a JUnit extension runs **only tests in changed modules and modules that depend on them**.

- Detection: `spring.modulith.test.file-modification-detector` to `uncommitted-changes`, `reference-commit`, `default` (uncommitted plus unpushed changes), or a `FileModificationDetector` class.
- In CI, set `spring.modulith.test.reference-commit` to the last successful build commit.
- With no changes at all, `spring.modulith.test.on-no-changes` decides (`execute-all` by default, `skip-all` to skip).
- IDE runs, build file changes, classpath resource changes, and empty change sets disable the optimization.
- 2.2 fixed the detector in git submodule work trees (GH-1849) and a `ConcurrentModificationException` under parallel class execution (GH-1789).

For the broader strategy on slow tests — context caching and container lifetime — see [Spring Boot Testing Strategy](/en/posts/spring-boot-testing-strategy/).

### 6.4 `Moments` and time events

With `spring-modulith-moments` you can listen for `SecondHasPassed` through `YearHasPassed`.

- `spring.modulith.moments.granularity` — `seconds`, `minutes`, `hours` (default), `days`. Finer values also publish coarser events (seconds and hours added in 2.2, GH-1688).
- `enable-time-machine=true` turns the `Moments` bean into a `TimeMachine` so tests can shift time and publish all intermediate events.
- `locale` (week boundaries), `zone-id` (UTC by default), `quarter-start-month` adjust boundaries.
- **Since 2.2, scheduling is automatically disabled in tests** (GH-1995), so tests are deterministic regardless of the production cadence. Tests relying on the scheduler should move to `TimeMachine`.
- 2.2 also fixed `WeekHasPassed` ignoring the locale's first day of week (GH-2017) and time shift ordering (GH-1976).

### 6.5 Operations — the state column is your dashboard

Once the EPR is on, `event_publication` is the operations dashboard.

```sql
-- Backlog by state
SELECT status, count(*) AS rows, min(publication_date) AS oldest
FROM event_publication
GROUP BY status
ORDER BY rows DESC;

-- Failed rows awaiting or undergoing resubmission
SELECT id, event_type, listener_id, completion_attempts,
       publication_date, last_resubmission_date
FROM event_publication
WHERE status IN ('FAILED', 'RESUBMITTED')
ORDER BY publication_date
LIMIT 50;
```

Alert thresholds vary, but three signals come first.

- `status = 'FAILED'` rows not shrinking for N minutes → check whether resubmission runs and whether the listener keeps failing
- `status = 'PROCESSING'` rows older than `staleness.processing` → check whether the Staleness Monitor is enabled and whether listeners are slow
- Total row count growing linearly → purge is not running; consider `archive` or `delete`

The `/actuator/modulith` endpoint exposes the module graph as JSON for comparison with docs and alerts, and `module.events.published` shows per-module event volume.

### 6.6 Failure playbook

| Symptom | Likely cause | Action |
|---|---|---|
| Startup fails on staleness config | 2.2 rejects zero timeouts | Remove zeroed properties; set only the states you need |
| Resubmission keeps failing | Unserializable payload or permanent error | Use `AbandonPolicy` to mark `ABANDONED` and wire logs and alerts |
| The same event runs twice | At-least-once, `in-interceptor` fallback, crash | Make the listener idempotent (inbox key, conditional UPDATE) |
| `serialized_event` too long | `varchar(255)` schema created by JPA | JDBC starter plus Flyway-owned schema (GH-1057) |
| Completed rows grow without bound | `update` mode with no purge | Purge batch or `archive`/`delete` |
| Event committed but listener never runs | Misconfigured `registry-trigger-annotation` or publishing outside a transaction | Check tracked annotation; publish inside the transaction |
| Only the external broker fails | Limits of default externalization | `mode=outbox` with Namastack or JobRunr, monitor failures |
| Boundary violation found in production | Tests only, no startup verification | Enable `verification-enabled=true` |

### 6.7 A 12-point checklist

1. Modules are top-level packages with API and `internal` separated
2. `allowedDependencies` declared per module (and you know `:: *` vs `:: **`)
3. `ApplicationModules.verify()` runs in CI
4. Production profile enables `spring.modulith.runtime.verification-enabled=true`
5. `Documenter` output (diagrams, canvases) is linked from design docs
6. EPR uses the JDBC starter and Flyway owns the schema
7. `completion` (2.2 default `in-listener`) and `completion-mode` are deliberate choices
8. Staleness timeouts are positive and alerting is attached
9. Permanent failures are separated via `AbandonPolicy` or `abandon-after-attempts`
10. The resubmission batch runs on one instance or behind a distributed lock
11. Every listener is idempotent
12. For external events, you decided whether `module-listener` suffices or outbox mode is required

### 6.8 Further reading

- [Transactional Outbox in Practice](/en/posts/transactional-outbox-pattern/) — SKIP LOCKED polling, outbox tables, CDC, and how EPR differs
- [Spring Boot Testing Strategy](/en/posts/spring-boot-testing-strategy/) — context cache, Testcontainers, `@MockitoBean`
- [Spring `@Transactional` Pitfalls](/en/posts/spring-transactional-pitfalls/) — proxies, rollback, and `REQUIRES_NEW` boundaries
- [Distributed Scheduler Design](/en/posts/distributed-scheduler-design/) — keeping resubmission and purge on a single instance
- [Zero-Downtime Schema Migration](/en/posts/zero-downtime-schema-migration/) — expand-contract on top of per-module Flyway
- [Kafka Consumer Retry and DLQ](/en/posts/kafka-consumer-retry-dlq-design/) — how `ABANDONED` compares with a DLT
