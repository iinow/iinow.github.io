---
layout: post
title: "Saga Pattern & Distributed Transactions: Choreography, Orchestration, and Temporal"
summary: "Saga in practice: 2PC vs ACD, choreography vs orchestration, compensations, six isolation countermeasures, Temporal Java SDK 1.42.0 and Spring Boot 4.2."
image: /img/og/saga-pattern-distributed-transaction-design-en.png
image_alt: "Saga Pattern & Distributed Transactions: Choreography, Orchestration, and Temporal"
category: Dev
lang: en
ref: saga-pattern-distributed-transaction-design
permalink: /en/posts/saga-pattern-distributed-transaction-design/
---

<dl class="facts">
  <div><dt>Origin</dt><dd>1987</dd></div>
  <div><dt>Isolation</dt><dd>ACD</dd></div>
  <div><dt>Countermeasures</dt><dd>6</dd></div>
  <div><dt>SDK</dt><dd>1.42.0</dd></div>
</dl>

## When one order touches four services

The order service creates an order, the inventory service reserves stock, the payment service authorizes the card, and the shipping service creates a shipment. Suppose the first three commit and the last one fails. The order exists, the stock is gone, the card was charged, and no parcel will ever ship. Inside a single service, one `@Transactional` method settles the matter. The moment a transaction crosses a service boundary, the atomicity and isolation the database used to provide become the application's job. For the pitfalls of `@Transactional` itself, see [Spring @Transactional Pitfalls in Practice](/en/posts/spring-transactional-pitfalls/).

There are two broad ways to handle a distributed transaction: **2PC (XA)**, where every participant holds locks and commits together, and **Saga**, where each step commits locally and, on failure, earlier results are undone semantically by compensating transactions. The 1987 paper that introduced sagas is still being discussed alongside Temporal and Spring Boot 4.2 in 2026 because the ground 2PC cannot cover has grown so much wider.

This post covers why we pick Saga over 2PC (and when not to use Saga at all), what separates choreography from orchestration, compensating transactions and the three transaction types, the anomalies caused by missing isolation (ACD) with six countermeasures, and finally a working order saga built with Temporal Java SDK 1.42.0 and Spring Boot 4.2.

## 1. Why Saga instead of 2PC (XA)?

### 1.1 Three places where 2PC (XA) breaks down

Two-phase commit has a Prepare phase and a Commit phase. A coordinator (the transaction manager) sends Prepare to every participant, and if all answer "yes", it sends Commit. It works well inside a database, but the moment it crosses service boundaries three things get in the way.

- **Coordinator single point of failure and blocking.** If the coordinator stalls after Prepare and before Commit, participants sit in an "in-doubt" state holding the locks they acquired. 2PC is the classic blocking protocol: a prepared transaction is not released until the coordinator recovers. If any one participant stops answering, the whole transaction can neither commit nor roll back.
- **Long-held locks and availability coupling.** Row locks are held from Prepare to Commit. Add an external API call such as payment authorization inside that window and lock time grows accordingly; take one participant down and every in-flight transaction stalls. Chris Richardson calls this 2PC's "tight runtime coupling". You get the simplicity of ACID in exchange for a structure where every participant must be alive at once to commit.
- **Heterogeneous resources do not speak XA.** XA assumes resource managers implementing `XAResource` (JDBC drivers, JMS brokers, and so on). Most NoSQL stores and message brokers — Kafka, Redis, MongoDB — do not offer an XA transaction participant. In a world where one flow spans an order database, an inventory database, a Kafka topic, and S3, 2PC can cover only a narrow slice.

2PC has not disappeared. When the boundary is small and the resources are homogeneous — two resources of the same database product, or a database and a message broker that both support XA — it remains a valid choice. The problem is treating 2PC as the default **at the boundary where services and stores actually split**.

### 1.2 In a modular monolith, do not use Saga

Many articles present Saga as the answer to every distributed flow. The advice from its own author leans the other way. In part 6 of his 2023 series "How modular can your monolith go?" (2023-11-13), Chris Richardson splits transaction management in a modular monolith into three approaches:

1. **One ACID transaction per operation** — the simplest option; the database guarantees atomicity and isolation.
2. **One transaction per domain** — a command spanning several domains becomes a saga. Complexity goes up sharply.
3. **Multiple transactions per operation** — leads back to the same problems as the previous two.

His conclusion is unambiguous: "a modular monolith, an operation that spans multiple domains should be implemented as a single ACID transaction", and he advises avoiding the complexity and overhead of patterns such as Saga, Transactional Outbox, and Idempotent Receiver. The article ends with "Life's too short. Keep things simple as possible. Solve actual business problems." In the same post he adds that if you do choose eventual consistency, structure the saga so it needs no compensating transactions: the first step, the pivot, carries all the rules that can fail, and the rest are only retried.

The decision criterion, then, is **where the data actually lives**. If several modules share one database, a local ACID transaction is simpler and safer. When services own separate databases, or when you must change state in another system (a payment processor, a carrier, a message broker), that is when you reach for Saga. Even a monolith can go wrong when `@Transactional` propagation and rollback rules are misused; those are covered in [Spring @Transactional Pitfalls in Practice](/en/posts/spring-transactional-pitfalls/).

### 1.3 The origin — 1987, and the letters ACD

Saga was proposed by Hector Garcia-Molina and Kenneth Salem in the 1987 SIGMOD Record paper "Sagas". The problem was the **Long Lived Transaction (LLT)**: a monthly bank statement run or an insurance claim process holds locks long enough to block a queue of short transactions. They broke long transactions into pieces so that **other transactions can interleave between steps**, and attached a **compensating transaction** to each step to undo partial execution.

- A saga is a sequence of local transactions `T1, T2, …, Tn` with a compensation `C1, …, Cn-1` for each step.
- The guarantee is one of two outcomes: all steps succeed (`T1 … Tn`), or execution stops at some `j` and runs `T1 … Tj, Cj … C1`.
- A compensation is a **semantic undo**: cancel a flight booking, void a card authorization, return reserved stock. Other transactions may have run in between, so it does not restore the database byte-for-byte to a past state.
- That is why a saga is **ACD**: atomicity (all or compensated), consistency, and durability remain, while **isolation is gone**. Other transactions can see a saga's intermediate commits.

```mermaid
sequenceDiagram
  participant O as Order Service
  participant I as Inventory Service
  participant P as Payment Service
  O->>I: Reserve stock
  I-->>O: Reservation ID
  O->>P: Authorize payment
  P-->>O: Declined · over limit
  Note over O,P: Pivot failed · compensate
  O->>I: Release reservation
  I-->>O: Released
  Note over O,I: Semantic undo of committed work
```

In the diagram, the inventory service already committed a "reserved" state. Payment was declined, so a compensating transaction releases the reservation. Until that release lands, other users can see the stock as reserved — an intermediate state. Reducing that window and handling it safely is what the rest of the design is about.

## 2. Choreography vs orchestration — who decides the next step?

There are two ways to run a saga: **choreography**, where domain events wake the next service, and **orchestration**, where a central orchestrator sends commands. The difference is *where the knowledge of the flow lives*.

### 2.1 Choreography — a flow wired by events

In choreography, each service completes its local transaction and publishes a **domain event**. The next service subscribes to that event and reacts; on failure it publishes a compensation event. No component directs the order from the center.

For example: `OrderCreated` → the inventory service emits `StockReserved` → the payment service emits `PaymentAuthorized` → the shipping service emits `ShipmentCreated`. If payment emits `PaymentDeclined`, the inventory service listens and releases the reservation.

The strength is coupling: each service knows only the event contract, not the APIs of its neighbors. With two or three participants and a simple flow, the code is short. As participants multiply, though, problems show up.

- **Nobody can see the whole flow.** The answer to "where is this order?" is scattered across subscription lists and handler code in several services. A new developer has to follow every event definition to draw the flow.
- **Cyclic dependencies and timeout management.** Service A's event wakes B, and B ends up waiting for another event from A; cycles appear easily. With no supervisor to notice that "stock is reserved but payment has not answered in 30 minutes" and start a compensation, you end up building a separate timeout scheduler or watchdog.
- **Compensation order is scattered.** Finding out which compensations have already run requires combining state from multiple services. Overlapping partial failures make duplicate or missing compensations likely.
- **You inherit the event infrastructure problems.** You need [Transactional Outbox](/en/posts/transactional-outbox-pattern/) so a DB update and an event publish do not split, idempotent consumers to survive duplicate delivery, and per-service retry and DLQ design ([Kafka Consumer Retry and DLQ in Practice](/en/posts/kafka-consumer-retry-dlq-design/)).

So choreography fits **two or three participants, short and simple flows, and event-first organizations**. Beyond that, something needs to show the flow in one place.

### 2.2 Orchestration — a central orchestrator sending commands

In orchestration, an **orchestrator (process manager)** holds the saga state, sends commands to each service, and handles the replies. "Reserve stock"; on reply "authorize payment"; on failure "release the reservation" — the orchestrator decides each step in order.

- **Flow visibility.** Branches, ordering, timeouts, and compensation rules sit in one place, easy to read and change. "Where is this order and what is it waiting for?" has an answer in one place.
- **Compensation ordering.** Because the orchestrator knows exactly which steps succeeded, it can direct every compensation in reverse order without gaps. That stays manageable with branches and parallel steps.
- **Unified timeout and retry policy.** Each call gets a deadline, and the orchestrator decides from the failure type whether to retry or compensate. For circuit breaker and retry design itself, see [Circuit Breaker and Retry in Practice](/en/posts/circuit-breaker-and-retry-design/).
- **What to watch for.** If the orchestrator absorbs domain rules along with the flow, it turns into a god service that knows everything. The orchestrator should own **flow and state** only; business rules such as pricing or credit limits stay in their services. The orchestrator also has to persist its state so a crash does not lose the saga — and building that with a state table and timer poller by hand means half-reimplementing a workflow engine. That is where durable execution engines such as Temporal come in (Section 5).

### 2.3 Comparison and how to choose

| Aspect | Choreography | Orchestration |
|---|---|---|
| Coupling | Low — shares event contracts only | Coupling between orchestrator and participants |
| Flow visibility | Spread across the subscription graph | Visible in one place |
| Best scale | 2–3 participants, simple flow | 4+ participants, branches, parallel, long flows |
| Timeout and compensation control | Per-service watchdog needed | Centralized in the orchestrator |
| Failure tracing and debugging | Must stitch event logs together | Saga state and history in one place |
| Changing the flow | Edit several services | Mostly edit the orchestrator |
| Typical implementations | Kafka, SNS/SQS, event store | Temporal, AWS Step Functions, state machine |

```mermaid
flowchart TD
  Q["Does the flow change data in<br/>several services' databases?"] -->|"No · one DB"| L["Local ACID transaction"]
  Q -->|"Yes"| A{"2–3 participants and<br/>event subscriptions are enough?"}
  A -->|"Yes"| C["Choreography<br/>domain events · Outbox"]
  A -->|"No · 4 or more"| B{"Long-running · timers ·<br/>compensation ordering needed?"}
  B -->|"Yes"| T["Orchestration + durable execution<br/>Temporal · Step Functions"]
  B -->|"No"| O["Lightweight orchestrator<br/>state machine + Outbox"]
```

## 3. Compensating transactions and the three transaction types

### 3.1 Compensatable → Pivot → Retriable

In *Microservices Patterns*, Chris Richardson classifies saga steps around the **pivot** into three types. That classification is the skeleton of a saga design.

| Type | Meaning | On failure | Example |
|---|---|---|---|
| Compensatable | Steps before the pivot. Must have a compensation that undoes the commit | Later step fails → run compensations | Create order (`PENDING`), reserve stock |
| Pivot | The **last** step that can fail on a business rule. The go/no-go boundary | Compensate the earlier compensatable steps | Authorize payment (reserve credit line) |
| Retriable | Steps after the pivot. Guaranteed to complete; only transient technical failures are retried | No compensation; retry until success (forward recovery) | Approve order, request shipment, send notification |

The pivot is the **boundary that needs no compensation**. Once payment authorization succeeds, a temporary failure in the shipping request is a technical failure, not a business failure: the answer is to retry shipping, not refund payment. If payment authorization fails, every compensatable step before it is compensated in reverse. In design, decide first which step holds the riskiest business check, then arrange steps around it — the compensation scope falls out naturally.

### 3.2 Backward recovery vs forward recovery

The 1987 paper distinguishes two ways of handling partial execution.

- **Backward recovery** — compensate the commits before the failed step `Tj+1` in the order `Cj, Cj-1, …, C1`. This is the familiar “rollback”.
- **Forward recovery** — roll back to a savepoint and run the steps again, or retry the failed step until it succeeds and finish the flow. The retriable steps after the pivot are forward recovery.

In practice this distinction maps to **the nature of the error**. A timeout, a transient 5xx, or a worker crash is a technical failure and belongs to retry; a credit limit breach or an out-of-stock rejection is a business failure where retrying changes nothing, so compensation must start. Temporal makes the distinction visible in code. Activity retries default to **unlimited attempts** (`maximumAttempts = 0`), an initial interval of 1 second, a backoff coefficient of 2.0, and a maximum interval of 100 seconds, so technical failures keep retrying automatically. But if you throw a business rejection as an ordinary exception, the activity retries forever and the saga never reaches its compensation step. Business failures must be marked non-retryable.

```java
throw ApplicationFailure.newNonRetryableFailure(
    "Credit limit exceeded", "INSUFFICIENT_CREDIT");
```

### 3.3 Three rules for compensating transactions

A compensating transaction works in production only if three rules hold. Miss one and you get "compensated, but the data is now wrong in the other direction".

#### 1. Idempotency — safe twice, safe never executed

A compensation can run more than once, and it can be invoked for a forward step that never actually ran. Temporal activities are at-least-once: if a worker dies before reporting a result, the activity runs again. And when compensations are registered *before* the forward call, a compensation is invoked even when that call timed out and its outcome is unknown. A compensation must therefore check the current state and act accordingly.

```sql
-- Compensation: release only if a reservation still exists; otherwise quietly succeed
UPDATE inventory_reservation
   SET status = 'RELEASED', released_at = now()
 WHERE order_id = :orderId
   AND status = 'RESERVED';
-- 0 rows affected: already released or never reserved → no-op
```

The caller passes a unique key (order ID, reservation ID, request ID) with each compensation so duplicate requests are filtered. For the full design of idempotency keys — header standard, storage, locking, expiry — see [Idempotency Key Design in Practice](/en/posts/idempotency-key-design/).

#### 2. Outbox atomicity — never split state and message

Code that "commits the local transaction, then publishes an event" loses the event if the process dies right after commit, or publishes twice if it dies right after publishing. The next step — or the compensation — is carried by that event, so dual writes turn directly into **missing compensations**. The state change and the outbox row go into **the same local transaction**, and a separate relay (polling or Debezium CDC) reads the outbox and publishes. That is [Transactional Outbox](/en/posts/transactional-outbox-pattern/). Orchestrators need the same care: the orchestrator's state transition and the next command dispatch must sit in one atomic unit, so a restart resumes the flow.

#### 3. Plan for the failure of compensations themselves

A compensation is just another remote call. The refund API can be down; the inventory database can be locked. So design compensations with:

- **A retry budget and backoff** — compensation activities get the same kind of RetryOptions (interval, attempts, overall limit) as forward calls.
- **A path for exhausted retries** — send failed compensations to a DLQ, alerting, or a manual review queue, and keep the order in a state such as `COMPENSATION_PENDING` that operators can see. On Kafka, reuse the DLT and replay rules from [Kafka Consumer Retry and DLQ in Practice](/en/posts/kafka-consumer-retry-dlq-design/).
- **Keep going when one compensation fails** — in Temporal's `Saga.Options`, `continueWithError(true)` lets sequential compensation proceed to the next step after a failure. Record the failed compensation and still report the original business failure.
- **The saga history is the truth** — which compensation was registered when and how far it got must be recorded. Temporal's workflow history plays that role; if you build your own, you need a saga log table.

## 4. Anomalies of missing isolation (ACD) and six countermeasures

### 4.1 What goes wrong — dirty read, lost update, non-repeatable read

Because a saga provides no isolation, other sagas and queries can observe intermediate states. The familiar three anomalies show up at saga scope.

- **Dirty read** — Saga A commits stock as "reserved" but will release it after payment fails. In between, Saga B reads the stock, decides it is already reserved, and rejects the order. B read an intermediate result that is about to disappear.
- **Lost update** — Right after the create-order saga inserts a `PENDING` order, a cancel request arrives. The cancel saga cannot cancel a `PENDING` order and moves on; the create saga then flips the order to `APPROVED`. The user believes they cancelled, the order lives, and the credit line stays reserved.
- **Non-repeatable read** — The same saga reads stock twice and gets different values because another saga changed the quantity in between. "One left when I read it, sold out right before approval."

```mermaid
sequenceDiagram
  participant C as Create Order Saga
  participant O as Order DB
  participant X as Cancel Order Saga
  C->>O: INSERT order PENDING
  X->>O: SELECT order status
  O-->>X: PENDING · cannot cancel
  X->>O: Give up on cancel
  C->>O: UPDATE order APPROVED
  Note over C,X: Lost update · cancel request vanished
```

### 4.2 Six countermeasures

*Microservices Patterns* collects application-level design techniques for these anomalies. Some emulate database isolation; others reduce business risk.

| Countermeasure | What it does | Main anomalies addressed | Implementation |
|---|---|---|---|
| Semantic lock | Leaves an "in progress" marker on data being changed | Dirty read, lost update, non-repeatable read | `status = 'PENDING'` / `APPROVAL_PENDING` |
| Commutative updates | Designs operations so order does not matter | Lost update | `reserved = reserved + :delta` |
| Pessimistic view | Reorders steps to reduce exposure to risk | Business impact of dirty reads | Move risky steps later or earlier |
| Reread value | Rereads before overwriting to see if data changed | Lost update, dirty read | Optimistic lock `WHERE version = :v` |
| Version file | Records a version/sequence per request and reorders later | Errors from out-of-order requests | Store request log, process in order |
| By value | Picks the mechanism by business risk | Cost/risk balance | Strong isolation for high-value, saga for low-value |

#### Semantic lock — an invisible lock made of state flags

The most common countermeasure. While a saga is changing a row, it marks it with a state such as `PENDING`, `APPROVAL_PENDING`, or `RESERVED`. Other sagas and queries see that state, know the result is not final, and wait or reject. When compensation finishes, the row becomes `REJECTED` or `CANCELLED`; on success it becomes `APPROVED`.

The key difference is that this lock is **application state, not a database lock**. A DB lock vanishes at transaction end, but the `PENDING` flag remains visible to the next transaction. If a saga stalls halfway, though, the flag could stay `PENDING` forever, so you also need expiry and cleanup rules (recheck after timeout, operator override). General lease-based distributed lock design with DB locks and conditional UPDATEs is covered in [Distributed Lock Design in Practice](/en/posts/distributed-lock-design/).

#### Commutative updates — operations that do not care about order

Instead of "set the balance to 10,000", design "debit 2,000" and "credit 2,000" as **delta operations**; the result is the same whatever the order. Stock reservations work the same way: `reserved = reserved + 1` and `reserved = reserved - 1` cancel out, so a compensation does not overwrite another reservation. "Read the current value and write a new value", in contrast, can erase another saga's commit and is prone to lost updates.

#### Pessimistic view — reorder risky steps

This countermeasure reduces business risk. If the outcome of a step that increases a credit limit can be used immediately to approve another order, move that step later in the saga so the increase becomes visible only after earlier steps can no longer compensate. Richardson's example: a credit restoration committed too early lets another saga approve an order based on it, then the original cancellation fails and debits the credit again. Reordering steps cuts the business damage of such a dirty read.

#### Reread value — check again right before overwriting

Reread the row immediately before updating and check that it has not changed. Implement it with optimistic locking (`@Version`, `WHERE version = :expected`) or a conditional UPDATE (`WHERE status = 'PENDING'`). In the cancellation example, the UPDATE that moves the order to `APPROVED` carries `status = 'PENDING'`; if cancellation changed it first, the zero row count signals that compensation should start.

#### Version file — record order, apply later

When requests arrive out of order and an earlier request has not shown up, should you drop the later one? A version file attaches a version (sequence number) to each request, stores it, and runs requests in order once the missing predecessor arrives. It handles order-sensitive, non-commutative operations (such as "cancel" arriving before "create") at the cost of extra latency and complexity, so use it only where necessary.

#### By value — choose by risk

Rather than applying the same countermeasure to every saga, pick the mechanism by amount and risk: high-value orders get 2PC or strong isolation, small orders run as sagas. Richardson's second edition (MEAP) actually presents this option as one he advises against for modern microservices, because it doubles operational complexity. It is in the table for completeness, but the sane default is "semantic lock + idempotent compensation + conditional UPDATE", consulting by-value only when the cost difference is truly large.

## 5. Temporal Java SDK 1.42.0 + Spring Boot 4.2 orchestration in practice

### 5.1 Hand-rolled orchestrator vs Temporal vs Step Functions

Building an orchestrator yourself means writing a state table, retries, timers ("if payment has not answered in five minutes, compensate"), duplicate command protection, and crash recovery by hand. Do that properly and you have built a workflow engine. Temporal tackles the problem with **workflow code and an event history**. You write the workflow in Java; the Temporal server records its execution in history, and if a worker dies, the history is replayed to resume at exactly the same point. Communication with the outside world is isolated in activities, which become the unit of retry, timeout, and idempotency.

| Aspect | Kafka + Outbox built by hand | Temporal | AWS Step Functions |
|---|---|---|---|
| Operational load | You run state tables, timers, retries | Self-hosted server or Temporal Cloud | Managed service |
| Flow definition | State machine + consumer code | Java workflow code | JSON state machine (ASL) |
| Testing | Mostly integration tests | In-memory test server for workflow unit tests | State machine runs and mocked integrations |
| Long-running flows and timers | Build your own poller | `Workflow.sleep`, timers, signals | Wait states and callback patterns |
| Business logic | Spread across services and orchestrator | Same language as your Java services | Lambda and SDK integrations |
| Ecosystem tie-in | Kafka ecosystem | Temporal server and SDKs | AWS ecosystem |

### 5.2 Dependencies and Spring Boot 4.2 configuration

The latest Temporal Java SDK is **1.42.0** (released 2026-12-08, on Maven Central 2026-12-10), and the Spring Boot integration starter `io.temporal:temporal-spring-boot-starter` ships the same 1.42.0. Temporal's documentation states the Spring Boot integration supports Spring Boot 2.x, 3.x, and 4.x, so Spring Boot 4.2 works as-is. Notable changes in the 1.42.0 release notes:

- `io.temporal:temporal-spring-ai` was removed from the SDK BOM (`io.temporal:temporal-bom:1.42.0`), after relocation POMs in 1.41.0 and 1.41.1. Declare `io.temporal:spring-ai` with an explicit version for the standalone integration; Spring AI 1 / Spring Boot 3 applications stay on `io.temporal:temporal-spring-ai:1.40.x`.
- gRPC Java was upgraded from 1.76.0 to 1.86.0.
- Spring Boot auto-configuration now provides `ActivityClient` and `NexusClient` beans for the root and non-root namespaces.

```groovy
dependencies {
    implementation(platform("io.temporal:temporal-bom:1.42.0"))
    implementation("io.temporal:temporal-spring-boot-starter")
}
```

In `application.yml`, point at the service, choose a namespace, and configure workers and the package scanned for auto-discovery. Classes annotated with `@WorkflowImpl(taskQueues = "order-saga")` and beans annotated with `@ActivityImpl(workers = "order-saga")` are discovered and registered with the worker.

```yaml
spring:
  temporal:
    connection:
      target: ${TEMPORAL_ADDRESS:127.0.0.1:7233}
      namespace: ${TEMPORAL_NAMESPACE:default}
    workers:
      - task-queue: order-saga
        capacity:
          max-concurrent-activity-task-pollers: 8
    workers-auto-discovery:
      packages:
        - com.example.ordersaga
```

For tests, swap in the in-memory Java test server. With this setting enabled, a `TestWorkflowEnvironment` bean replaces the connection configuration.

```yaml
# src/test/resources/application.yml
spring:
  temporal:
    test-server:
      enabled: true
```

### 5.3 The order saga workflow — registration and detached scope

Here is the create-order saga written with the Temporal Java SDK. The order is reserve stock → authorize payment → create shipment, registering a compensation right before each forward step.

```java
public interface OrderSagaWorkflow {
    String placeOrder(OrderRequest request);
}
```

```java
@WorkflowImpl(taskQueues = "order-saga")
public class OrderSagaWorkflowImpl implements OrderSagaWorkflow {

    private static final Logger log = Workflow.getLogger(OrderSagaWorkflowImpl.class);

    private final InventoryActivities inventory = Workflow.newActivityStub(
        InventoryActivities.class,
        ActivityOptions.newBuilder()
            .setStartToCloseTimeout(Duration.ofSeconds(10))
            .setRetryOptions(RetryOptions.newBuilder()
                .setInitialInterval(Duration.ofSeconds(1))
                .setBackoffCoefficient(2.0)
                .setMaximumInterval(Duration.ofSeconds(30))
                .setMaximumAttempts(5)
                .build())
            .build());

    private final PaymentActivities payment = Workflow.newActivityStub(
        PaymentActivities.class, paymentOptions());
    private final ShippingActivities shipping = Workflow.newActivityStub(
        ShippingActivities.class, paymentOptions());

    @Override
    public String placeOrder(OrderRequest req) {
        Saga saga = new Saga(new Saga.Options.Builder()
            .setParallelCompensation(false)
            .setContinueWithError(true)
            .build());

        String orderId = req.orderId();
        try {
            // 1) Register compensation first, then call forward — survives a timeout
            String reservationId = Workflow.randomUUID().toString();
            saga.addCompensation(
                inventory::releaseReservation, orderId, reservationId);
            inventory.reserve(orderId, req.items(), reservationId);

            // 2) Pivot: payment authorization. Business failures are non-retryable
            String paymentKey = Workflow.randomUUID().toString();
            saga.addCompensation(payment::refund, orderId, paymentKey);
            payment.authorize(orderId, req.amount(), paymentKey);

            // 3) After the pivot: retriable. Transient failures rely on activity retries
            String shipmentId = Workflow.randomUUID().toString();
            saga.addCompensation(shipping::cancelShipment, orderId, shipmentId);
            shipping.createShipment(orderId, shipmentId);

            return "APPROVED";
        } catch (TemporalFailure e) {
            // A detached scope lets compensation activities be scheduled after cancellation
            Workflow.newDetachedCancellationScope(() -> {
                try {
                    saga.compensate();
                } catch (Saga.CompensationException ce) {
                    log.error("Compensation failed for " + orderId, ce);
                }
            }).run();
            throw e;   // keep the original failure as the workflow result
        }
    }

    private static ActivityOptions paymentOptions() {
        return ActivityOptions.newBuilder()
            .setStartToCloseTimeout(Duration.ofSeconds(20))
            .setRetryOptions(RetryOptions.newBuilder()
                .setMaximumAttempts(5)
                .build())
            .build();
    }
}
```

Five things to note in the code.

1. **Register with `addCompensation` right before the forward call.** If you register after the call succeeds, a call that actually ran but timed out on the response leaves no compensation behind. Temporal's own saga documentation annotates this "Register compensation for Step 2 BEFORE execution" for the same reason. In exchange, compensations must be **no-op safe**, assuming the step may never have run (Section 3.3, rule 1).
2. **Understand the `Saga.Options` defaults.** `parallelCompensation` defaults to `false`, so compensations run one at a time in **reverse** registration order. `continueWithError` defaults to `false` and only applies to sequential compensation; set it to `true` to continue with the remaining compensations after one fails. With `parallelCompensation(true)`, all compensations start at once, `continueWithError` does not apply, and failures are collected into a `CompensationException`.
3. **Detach the cancellation scope.** If the workflow is canceled, the root cancellation scope is marked canceled and any new activity scheduling fails with `CanceledFailure`. Wrapping the call in `Workflow.newDetachedCancellationScope(() -> saga.compensate()).run()` lets compensation activities be scheduled even after workflow cancellation. Catching `TemporalFailure` handles both `ActivityFailure` and `CanceledFailure`.
4. **Generate identifiers with `Workflow.randomUUID()`.** Workflow code must be deterministic so replay yields the same values. Using `UUID.randomUUID()` or `System.currentTimeMillis()` changes values between replays and breaks the history. Use workflow-safe APIs (`Workflow.randomUUID()`, `Workflow.currentTimeMillis()`, `Workflow.sleep()`) or move external calls and randomness into activities.
5. **Log and rethrow.** Record compensation failures with `log.error` and rethrow the original failure so the workflow preserves its root cause. In the Temporal UI, the workflow history shows exactly which step succeeded and which compensation failed.

```mermaid
flowchart TD
  S["placeOrder(orderId)"] --> A["Reserve stock<br/>register compensation first"]
  A --> B["Authorize payment<br/>register compensation first"]
  B --> C["Create shipment<br/>register compensation first"]
  C --> OK["APPROVED"]
  A -->|"Out of stock · NonRetryable"| X["catch TemporalFailure"]
  B -->|"Over limit · NonRetryable"| X
  C -->|"Failed after retries"| X
  X --> D["newDetached<br/>CancellationScope<br/>saga.compensate()"]
  D --> E["Reverse compensation<br/>cancel shipment → refund → release stock"]
  E --> F["rethrow original exception"]
```

### 5.4 Preventing duplicate starts with WorkflowId

In Temporal, there can be **only one running workflow per `WorkflowId`** within a namespace. Using the order ID as the `WorkflowId` therefore stops a duplicate request for the same order from starting a second saga. But you need to know the default policies.

- **Starting with an ID that is already running** — the default `WorkflowIdConflictPolicy` is `FAIL`, which throws `WorkflowExecutionAlreadyStarted`. To hand a duplicate request the existing workflow instead, set `UseExisting`.
- **Starting again with a closed ID** — the default `WorkflowIdReusePolicy` is `AllowDuplicate`. That means once the first saga has finished, the same order ID can start a second run. To stop a retried HTTP request from re-running a finished order, set `REJECT_DUPLICATE` explicitly. The policy is evaluated against closed executions retained in the namespace (the default retention is 30 days).

```java
OrderSagaWorkflow workflow = workflowClient.newWorkflowStub(
    OrderSagaWorkflow.class,
    WorkflowOptions.newBuilder()
        .setTaskQueue("order-saga")
        .setWorkflowId("order-" + command.orderId())
        .setWorkflowIdReusePolicy(
            WorkflowIdReusePolicy.WORKFLOW_ID_REUSE_POLICY_REJECT_DUPLICATE)
        .setWorkflowIdConflictPolicy(
            WorkflowIdConflictPolicy.WORKFLOW_ID_CONFLICT_POLICY_USE_EXISTING)
        .build());

try {
    WorkflowClient.start(workflow::placeOrder, command);
} catch (WorkflowExecutionAlreadyStarted e) {
    // Order already started — respond 409 or look up the existing run's result
}
```

This is a different job from the HTTP `Idempotency-Key` header. The header filters retries of the same request at the API boundary ([Idempotency Key Design in Practice](/en/posts/idempotency-key-design/)); `WorkflowId` keeps one saga instance per order. Using both makes you safe against client retries and internal republication alike.

### 5.5 Operating notes

- **Separate task queues** — Split workflow tasks and activity tasks onto different worker pools so a slow external API does not block workflow progress (timers, compensation decisions). Tune concurrent pollers with `capacity` under `spring.temporal.workers`.
- **Workflow code changes and versioning** — The history of a running workflow is replayed with the new code. Inserting a step in the middle changes the commands issued during replay. Manage compatibility with `Workflow.getVersion` (patching) or versioned task queues.
- **Business failures must be non-retryable** — Forget this and the default unlimited retries will keep an activity retrying on "out of stock" forever while compensation never starts.
- **Monitor compensation failures** — Track `CompensationException` and the count of `COMPENSATION_PENDING` workflows as metrics with alerts. Temporal picks up Micrometer `MeterRegistry` beans and OpenTelemetry automatically.
- **Testing** — With `spring.temporal.test-server.enabled: true`, the in-memory test server lets you unit-test that compensations run in reverse order and exactly once on a business failure.

## 6. Wrap-up — checklist before you start

- **Look at the boundary first.** If the work stays inside one database or a modular monolith, keep a local ACID transaction. Reach for Saga only when services and stores truly split.
- **2PC is not the default.** Coordinator failure, lock hold time, missing XA support in heterogeneous resources, and availability coupling make 2PC a poor fit once Kafka or NoSQL is in the flow.
- **Choose by participant count.** Two or three participants with a simple event flow: choreography + Outbox + idempotent consumers + DLQ. Four or more, long flows, timers, and ordered compensations: orchestration. Before building an orchestrator by hand, consider a durable execution engine such as Temporal.
- **Arrange steps around the pivot.** Compensatable → pivot → retriable. Put the riskiest business rule at the pivot, and separate business failures (non-retryable) from technical failures (retryable).
- **Three compensation rules.** Idempotent and safe if never executed; state and message published atomically through an Outbox; failures of compensation itself handled with retries, DLQ, and alerts.
- **Write the missing isolation down.** List dirty read, lost update, and non-repeatable read scenarios, then answer them with semantic locks (state flags), commutative updates, reread value (conditional UPDATE), and step reordering.
- **Temporal in four habits.** `addCompensation` before the forward call, `saga.compensate()` inside `newDetachedCancellationScope`, identifiers from `Workflow.randomUUID()`, and `REJECT_DUPLICATE`/`USE_EXISTING` on `WorkflowId`.

A saga is not a pattern that gives distributed transactions away for free; it is a trade that **gives up isolation in exchange for availability and looser coupling**. Once you know what you are giving up — visible intermediate states, compensation code, idempotency, observability — the choice gets much simpler. If a local transaction is enough, keep it. If you truly must cross service boundaries, pick the pivot, make compensations idempotent, and let Temporal handle the orchestration.

Related reading: [Spring @Transactional Pitfalls in Practice](/en/posts/spring-transactional-pitfalls/), [Transactional Outbox in Practice](/en/posts/transactional-outbox-pattern/), [Idempotency Key Design in Practice](/en/posts/idempotency-key-design/), [Distributed Lock Design in Practice](/en/posts/distributed-lock-design/), [Kafka Consumer Retry and DLQ in Practice](/en/posts/kafka-consumer-retry-dlq-design/), [Circuit Breaker and Retry in Practice](/en/posts/circuit-breaker-and-retry-design/).
