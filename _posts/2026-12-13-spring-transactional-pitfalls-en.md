---
layout: post
title: "Spring @Transactional Pitfalls — Rollback Rules, Pool Deadlocks & Replica Routing"
summary: "Checked exceptions commit. A swallowed inner exception rolls everything back. REQUIRES_NEW gives one thread two connections. Proxy, routing and OSIV traps."
image: /img/og/spring-transactional-pitfalls-en.png
image_alt: "Spring @Transactional Pitfalls — Rollback Rules, Pool Deadlocks & Replica Routing"
category: Dev
lang: en
ref: spring-transactional-pitfalls
permalink: /en/posts/spring-transactional-pitfalls/
---

<dl class="facts">
  <div><dt>Default proxy</dt><dd>CGLIB</dd></div>
  <div><dt>Checked exc.</dt><dd>commits</dd></div>
  <div><dt>REQUIRES_NEW</dt><dd>2<small>conns</small></dd></div>
  <div><dt>Pool formula</dt><dd>N×(C−1)+1</dd></div>
  <div><dt>OSIV default</dt><dd>on</dd></div>
</dl>

## "The commit succeeded and the orders vanished"

We added an audit log on Tuesday night. Wednesday morning the settlement team asked why twelve orders from the previous night were missing from the ledger. The application log had exactly one useful line.

```
org.springframework.transaction.UnexpectedRollbackException:
  Transaction silently rolled back because it has been marked as rollback-only
```

Above it sat an `OutOfStockException` that our own code had swallowed in a `try-catch`. The order that failed for lack of stock was supposed to fail, and the audit record was supposed to survive. In reality **neither the order nor the audit record was written**, and the controller returned 200.

`@Transactional` is easy to learn, which is exactly why it is the annotation most often misused in production. This post walks through the six places it breaks.

1. **A method called as `this.method()` inside the same class ignored its `@Transactional`.**
2. **An inner exception was swallowed outside, then the commit threw `UnexpectedRollbackException` and nothing was saved.**
3. **After adding a `REQUIRES_NEW` audit write, `Connection is not available, request timed out after 30000ms` appeared as traffic grew.**
4. **`readOnly = true` was set, but every query still went to the primary.**
5. **A record written from an `AFTER_COMMIT` listener disappeared without a trace.**
6. **Nobody configured OSIV, it was on, and it held a connection while we called an external API.**

All six come from the same wrong model — "add the annotation and you have a transaction." A transaction only exists on a **call that passes through the proxy**, the **default rollback target is unchecked exceptions only**, and **crossing a boundary costs one more unit of a finite resource: a connection**. This post checks those three sentences against code and source.

## 1. `@Transactional` lives on the call path, not on the method

### 1.1 Where the proxy cuts in

`@Transactional` is not magic that reads an annotation and does something. Spring wraps the bean in a **proxy**; when a method on that proxy is invoked, `TransactionInterceptor` opens a transaction, calls the target object's method, and commits or rolls back based on the outcome. What gets a transaction is **the call that went through the proxy**.

```mermaid
flowchart TB
  C["OrderController"] --> P["OrderService proxy"]
  P --> I["TransactionInterceptor"]
  I --> T["Begin transaction"]
  T --> M["target.placeOrder()"]
  M --> S["this.saveHistory()<br/>never hits the proxy"]
  S --> X["@Transactional ignored<br/>just joins outer tx"]
  M --> H["historyService.save()<br/>separate bean"]
  H --> P2["HistoryService proxy"]
  P2 --> I2["REQUIRES_NEW applies"]
```

There are two ways to build that proxy, and the Spring Boot default matters in practice.

| | JDK dynamic proxy | CGLIB |
|---|---|---|
| How | implements the interfaces | subclasses the class (bytecode generation) |
| Injection type | must inject by interface | can inject the concrete class |
| Cannot proxy | methods not on the interface | `final` classes, `final`/`private` methods |
| Boot default | only when `spring.aop.proxy-target-class=false` | **default** |

Spring Boot 4.0's `TransactionAutoConfiguration` splits on exactly that property.

```java
@EnableTransactionManagement(proxyTargetClass = false)
@ConditionalOnBooleanProperty(name = "spring.aop.proxy-target-class", havingValue = false)
static class JdkDynamicAutoProxyConfiguration { }

@EnableTransactionManagement(proxyTargetClass = true)
@ConditionalOnBooleanProperty(name = "spring.aop.proxy-target-class", matchIfMissing = true)
static class CglibAutoProxyConfiguration { }
```

`matchIfMissing = true` is the point: **with no configuration at all you get CGLIB**, so even a service that implements an interface is proxied as a subclass. CGLIB subclasses, so it cannot intercept `final` methods. Put `@Transactional` on a `final` method and **nothing happens — no exception, no warning**. In Kotlin, where classes are `final` by default, the same failure happens one level up unless the `kotlin-spring` (all-open) plugin is applied.

### 1.2 Self-invocation: nothing happens, silently

This is the most common shape.

```java
@Service
public class OrderService {

    private final OrderRepository orderRepository;
    private final HistoryRepository historyRepository;

    @Transactional
    public void placeOrder(OrderCommand command) {
        Order order = orderRepository.save(Order.from(command));
        saveHistory(order);          // same as this.saveHistory(order)
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void saveHistory(Order order) {
        historyRepository.save(History.of(order));
    }
}
```

`placeOrder` goes through the proxy, so a transaction opens. But inside `placeOrder`, `this` is **the raw target object, not the proxy**. The `saveHistory` call never reaches the interceptor, `REQUIRES_NEW` never runs, and its write simply joins the outer transaction. When the outer transaction rolls back, the audit record that was supposed to survive goes with it.

If the outer method has no `@Transactional`, it is even quieter: there is no transaction at all, so each write commits on its own and a mid-method failure leaves **the first half persisted**.

### 1.3 Three ways to fix it

**First, split the structure.** In practice this is almost always the right answer.

```java
@Service
@RequiredArgsConstructor
public class OrderService {

    private final OrderRepository orderRepository;
    private final OrderHistoryService historyService;   // separate bean

    @Transactional
    public void placeOrder(OrderCommand command) {
        Order order = orderRepository.save(Order.from(command));
        historyService.save(order);   // passes through the proxy
    }
}
```

**Second, write the boundary in code.** This works well when only one or two call sites need a transaction, or when you want to lift an external API call out of the transaction. Boot auto-configures a `TransactionTemplate` bean.

```java
@Service
@RequiredArgsConstructor
public class OrderService {

    private final TransactionTemplate txTemplate;
    private final OrderRepository orderRepository;

    public void placeOrder(OrderCommand command) {
        txTemplate.executeWithoutResult(status -> {
            orderRepository.save(Order.from(command));
        });
        // from here on we are outside the transaction: external API, notifications
    }
}
```

**Third, inject the proxy into itself.** Using `@Lazy OrderService self` or `AopContext.currentProxy()`. I would not. `AopContext` requires `exposeProxy = true`, depends on thread-bound state, and breaks quietly under async and in tests. The cost of understanding and maintaining that machinery is larger than the cost of splitting the structure.

### 1.4 How to check that it applied

Self-invocation is hard to spot by eye, so assert it in a test.

```java
@Test
void placeOrder_runs_inside_a_real_transaction() {
    orderService.placeOrder(command);
    // drop this line into the service method temporarily to confirm
    // assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isTrue();
}
```

If `TransactionSynchronizationManager.isActualTransactionActive()` is `false`, there is no transaction at that point. Whether `REQUIRES_NEW` really opened a new one shows up in `isCurrentTransactionReadOnly()` or in the pool's active connection count (two for a single request).

## 2. The default rollback target is unchecked exceptions only

### 2.1 Checked exceptions commit

Spring's default rollback rule is written plainly in `DefaultTransactionAttribute.rollbackOn`. The rollback targets are **`RuntimeException` and `Error`**. Checked exceptions (`Exception`, `IOException`, your own `BusinessException extends Exception`) **commit**.

| Thrown exception | Default behavior | Common misconception |
|---|---|---|
| `RuntimeException` subclass | rollback | — |
| `Error` subclass | rollback | — |
| checked `Exception` subclass | **commit** | "an exception rolls back" |
| `rollbackFor = Exception.class` | rollback | — |
| `noRollbackFor = DuplicateKeyException.class` | commit | "it always rolls back" |

What makes this dangerous is the **asymmetry**. `DataAccessException` from a `@Repository` is unchecked, so it rolls back. The result is: "when the database fails we roll back, but when one of our own validation exceptions is thrown the work so far commits."

```java
@Transactional
public void approve(Long requestId) throws ApprovalException {
    Approval approval = approvals.findById(requestId).orElseThrow();
    approval.approve();
    pointService.grant(approval);            // persisted in the database
    if (approval.needsReview()) {
        throw new ApprovalException("needs review");   // checked → commit!
    }
}
```

The status change and the granted points commit, and the caller receives an exception saying it failed. On the next retry, the points are granted again.

There are two fixes: make the exception unchecked (`class ApprovalException extends RuntimeException`), or attach the rule to that method.

```java
@Transactional(rollbackFor = ApprovalException.class)
public void approve(Long requestId) throws ApprovalException { ... }
```

### 2.2 A global switch (6.2+)

Since Spring Framework 6.2, `@EnableTransactionManagement` carries a global rollback policy. The `RollbackOn` javadoc says it plainly.

> Indicate the rollback behavior for rule-based transactions without custom rollback rules: default is rollback on unchecked exception, this can be switched to rollback on any exception (including checked).

```java
@Configuration
@EnableTransactionManagement(rollbackOn = RollbackOn.ALL_EXCEPTIONS)
class TransactionConfig { }
```

Boot's auto-configuration backs off when an `AbstractTransactionManagementConfiguration` bean already exists, so your declaration wins. But be clear that it is a **global switch**. Methods carrying `rollbackFor`/`noRollbackFor` keep their rules, while every method without them changes behavior. If any code relied on "commit on failure so we leave a trace," it silently becomes a rollback. This is not a switch to flip on a running service, but one to turn on in a new service or after confirming the difference in tests.

### 2.3 What `UnexpectedRollbackException` actually is

With `PROPAGATION_REQUIRED` (the default), the inner method does **not open a transaction — it joins the existing one**. When an unchecked exception escapes a participating transaction, the interceptor does not roll back; it **marks the current transaction rollback-only**, because the outer method owns the physical transaction.

If the outer method then swallows the exception in a `try-catch` and returns normally, the outer interceptor tries to commit. At that point the transaction manager sees the rollback-only mark, **converts the commit into a rollback**, and throws `UnexpectedRollbackException`.

```mermaid
sequenceDiagram
  participant C as Client
  participant O as OrderFacade
  participant S as StockService
  participant T as TransactionManager
  C->>O: placeOrder()
  O->>T: BEGIN (REQUIRED)
  O->>S: deduct()
  S->>T: join existing transaction
  S-->>S: OutOfStockException
  S->>T: setRollbackOnly()
  S-->>O: exception propagates
  O->>O: catch and swallow
  O->>T: attempt COMMIT
  T-->>O: UnexpectedRollbackException
```

```java
@Transactional
public void placeOrder(OrderCommand command) {
    orderRepository.save(Order.from(command));
    try {
        stockService.deduct(command.sku(), command.qty());   // RuntimeException inside
    } catch (OutOfStockException e) {
        log.warn("out of stock, keeping the order: {}", command.orderId());   // thought this ended here
    }
}
```

The developer believed "only the stock deduction fails and the order stays." In reality **the order does not stay either**, and the exception message is not `OutOfStockException` but `Transaction silently rolled back because it has been marked as rollback-only`. That is why this is so hard to trace: the interceptor logs `Participating transaction failed - marking existing transaction as rollback-only` at DEBUG, so turning on DEBUG for that logger finds the cause quickly.

There are four correct strategies.

1. **Let the exception propagate.** The most common right answer. If you need to handle a partial failure, move the `try-catch` **outside** the transaction (controller, `@RestControllerAdvice`).
2. **Move the failing work into its own transaction.** Give `stockService.deduct` `REQUIRES_NEW` and its failure stays inside its own transaction while the outer one is unaffected. You pay the cost described in section 3.
3. **Mark the rollback explicitly.** Use this when "this transaction must not commit" needs to be visible in code.

   ```java
   TransactionAspectSupport.currentTransactionStatus().setRollbackOnly();
   ```
4. **Use `noRollbackFor` if you really want the commit.** It states "throw, but keep the changes made so far" explicitly.

Remember that a `catch (Exception e) { log.error(...); }` inside a `@Transactional` method rolls back nothing by itself. The rollback happens when **the exception leaves the proxy**.

## 3. `REQUIRES_NEW`: one thread, two connections

### 3.1 What suspend means

`REQUIRES_NEW` means "do not join; start a new transaction." To do that, the transaction manager **suspends** the existing transaction: it unbinds the thread-bound resources (EntityManager, connection holder) and restores them when the new transaction completes.

The important part is that **the connection is not returned to the pool**. Suspending only says "this thread is not using it right now"; the physical connection stays checked out until the outer transaction ends. So inside a `REQUIRES_NEW` block, a single thread holds **two physical connections**.

```java
@Service
@RequiredArgsConstructor
public class AuditService {

    private final AuditRepository auditRepository;

    @Transactional(propagation = Propagation.REQUIRES_NEW, timeout = 3)
    public void recordDenied(String actor, String reason) {
        auditRepository.save(AuditLog.denied(actor, reason));
    }
}
```

### 3.2 Pool exhaustion is arithmetic

The HikariCP wiki states the formula for exactly this situation in its "Pool-locking" section.

> The calculation of pool size in order to avoid deadlock is a fairly simple resource allocation formula: **pool size = Tn x (Cm - 1) + 1**. Where Tn is the maximum number of threads, and Cm is the maximum number of simultaneous connections held by a single thread.

A request that uses `REQUIRES_NEW` has `Cm = 2`. With 200 request threads (Tomcat's default `max-threads`), the pool size that can never deadlock is `200 × (2 − 1) + 1 = 201`. At a realistic pool size (10–20), **the moment the pool fills, every thread blocks waiting for a second connection.**

Take a small example. Pool of 10, 10 concurrent requests, each calling `REQUIRES_NEW` once.

| Point | Active connections | Waiting threads | State |
|---|---|---|---|
| 5 requests in | 10 (5 outer + 5 inner) | 0 | fine |
| 10 requests in | 10 (10 outer) | 10 | waiting for inner connections |
| after `connectionTimeout` | 10 | 10 | all fail with `SQLTransientConnectionException` |

Ten threads each hold an outer connection and wait for a second, and nobody is left to release one. After 30 seconds (Hikari's default `connectionTimeout`) they all fail.

```
java.sql.SQLTransientConnectionException: HikariPool-1 - Connection is not available,
request timed out after 30000ms.
```

The failure arrives **suddenly, when traffic goes up a little**. Healthy at 20 TPS in a load test, collapsing at 30 TPS — which is why people look for the cause in infrastructure instead of code.

### 3.3 Touch the same row and you meet again on locks

It is not only a connection problem. If the `REQUIRES_NEW` inner transaction touches a row the outer transaction already modified, the inner one waits on **a row lock held by the outer transaction**. The outer waits for the inner to finish; the inner waits for the outer to finish. Two connections from the same thread, waiting on each other.

In PostgreSQL `lock_timeout` defaults to `0` (wait forever) and `statement_timeout` defaults to `0` as well. So this state does not fail fast — it hangs **forever** while holding two connections. The database deadlock detector may catch two sessions in a cycle, but if one side is a plain `UPDATE` wait rather than `SELECT ... FOR UPDATE`, it will not, and the statement waits until `lock_timeout`.

### 3.4 When `REQUIRES_NEW` is justified

The legitimate space is narrow and specific.

- **A short write that must survive the parent's rollback.** Audit logs, access-denied records, failure histories.
- **A separate table that does not touch the parent's locks.** That is the condition for avoiding 3.3.
- **A fast operation.** Always set `timeout` so the worst-case wait is bounded.

```java
@Transactional(propagation = Propagation.REQUIRES_NEW, timeout = 3)
public void recordDenied(String actor, String reason) { ... }
```

Conversely, avoid **wrapping an external API call or a bulk job in `REQUIRES_NEW` in the middle of a request path**. At that moment one request holds two connections, and the time spent acquiring the second one is exactly the external API's timeout.

If the goal is "process this reliably after the parent commits" — notifications, event publishing — the **Outbox pattern** is better than `REQUIRES_NEW`. Write an outbox row inside the same transaction, and a separate worker publishes only committed rows. No extra connection, no lost events. The details are in [Transactional Outbox pattern](/en/posts/transactional-outbox-pattern/) and [Timeouts and connection pool design](/en/posts/timeout-and-connection-pool-design/).

## 4. `readOnly = true` moves three hints at once

### 4.1 JPA: stop flushing

With `@Transactional(readOnly = true)`, Spring's `HibernateJpaDialect` changes the session's flush mode. The source even explains why.

```java
protected FlushMode prepareFlushMode(Session session, boolean readOnly) {
    FlushMode flushMode = session.getHibernateFlushMode();
    if (readOnly) {
        // We should suppress flushing for a read-only transaction.
        if (!flushMode.equals(FlushMode.MANUAL)) {
            session.setHibernateFlushMode(FlushMode.MANUAL);
            return flushMode;
        }
    }
    ...
}
```

With `FlushMode.MANUAL`, the automatic flush before commit disappears. For a transaction-local EntityManager, `session.setDefaultReadOnly(true)` is applied as well, so loaded entities become read-only and leave the dirty-checking set. Telling people to put `readOnly = true` on query services is a performance tip and also a **safety net that stops an accidental flush**.

### 4.2 JDBC: the driver starts the transaction `READ ONLY`

The readOnly flag also reaches `Connection.setReadOnly(true)`. The PostgreSQL driver (pgjdbc) defaults `readOnlyMode` to `transaction`, so **with `autoCommit = false` and readOnly true it sends `BEGIN READ ONLY`.** Writes in that transaction are rejected by the server.

```
ERROR: cannot execute INSERT in a read-only transaction
```

Timing is what matters. The driver reads the flag **when it starts the transaction** (`BEGIN`). If readOnly is applied after the transaction has started, the driver has already sent a plain `BEGIN` and the server-side transaction is not read-only. That is the common path to "readOnly is set, it is not going to the replica, and it is not read-only either."

### 4.3 Routing: when you acquire the connection is everything

There is one key question in replica routing: **does this configuration know whether the transaction is read-only at the moment it acquires the connection?**

`AbstractRoutingDataSource` picks a target in `determineCurrentLookupKey()` when `getConnection()` is called. But `DataSourceTransactionManager.doBegin` **acquires the connection first and applies properties like readOnly afterwards**. So at the moment the key is computed, the readOnly flag is not set yet. With OSIV enabled it is worse, because the EntityManager is bound at the start of the request.

`LazyConnectionDataSourceProxy` removes the problem. It does not acquire a connection at transaction start; it acquires one **on the first Statement**, by which time the readOnly flag is known. The javadoc states the effect.

> This DataSource proxy allows to avoid fetching JDBC Connections from a pool unless actually necessary. … As a bonus, this allows for taking the transaction-synchronized read-only flag and/or isolation level into account in a routing DataSource.

Since 6.1.2 you can also name a DataSource to be used only for read-only transactions (`setReadOnlyDataSource`), which removes the need to compute a routing key yourself.

```mermaid
flowchart TB
  subgraph oldWay ["AbstractRoutingDataSource alone"]
    A["Transaction starts"] --> B["getConnection()"]
    B --> C["compute lookupKey<br/>readOnly not set yet"]
    C --> D["Primary connection"]
  end
  subgraph newWay ["With LazyConnectionDataSourceProxy in front"]
    E["Transaction starts"] --> F["no connection taken"]
    F --> G["first Statement"]
    G -->|readOnly true| H["Replica"]
    G -->|readOnly false| I["Primary"]
  end
  oldWay --> newWay
```

```java
@Configuration
class DataSourceConfig {

    @Bean
    DataSource routingDataSource(@Qualifier("primary") DataSource primary,
                                 @Qualifier("replica") DataSource replica) {
        AbstractRoutingDataSource routing = new AbstractRoutingDataSource() {
            @Override
            protected Object determineCurrentLookupKey() {
                return TransactionSynchronizationManager.isCurrentTransactionReadOnly()
                        ? "replica" : "primary";
            }
        };
        routing.setDefaultTargetDataSource(primary);
        routing.setTargetDataSources(Map.of("primary", primary, "replica", replica));
        routing.afterPropertiesSet();
        return routing;
    }

    @Bean
    DataSource dataSource(DataSource routingDataSource) {
        // defer acquisition to the first Statement so the readOnly flag is visible
        return new LazyConnectionDataSourceProxy(routingDataSource);
    }
}
```

You can also skip the routing key entirely and use only the 6.1.2 feature.

```java
@Bean
DataSource dataSource(@Qualifier("primary") DataSource primary,
                      @Qualifier("replica") DataSource replica) {
    LazyConnectionDataSourceProxy proxy = new LazyConnectionDataSourceProxy(primary);
    proxy.setReadOnlyDataSource(replica);   // replica only for read-only transactions
    return proxy;
}
```

### 4.4 The traps that remain after routing works

- **Replica lag.** On a write-then-read path, the value you just wrote is not on the replica yet. Paths like "create an order, then open its detail" must stay on the primary. A single transaction cannot express that, so the common solution is a request-scoped "primary only" flag.
- **Writes inside a read-only transaction.** If application code calls `save()` by mistake and the transaction is on a replica, it dies with `cannot execute ... in a read-only transaction`. That is the safety net working: fix the code, not the readOnly flag.
- **Mismatched existing transactions.** Enabling `validateExistingTransaction` makes a readOnly or isolation mismatch with the existing transaction fail with `IllegalTransactionStateException`. Better than silently using the wrong connection.

## 5. `AFTER_COMMIT` on `@TransactionalEventListener` is already after the commit

### 5.1 What is possible in each phase

`@TransactionalEventListener` runs the listener at a transaction synchronization phase, and the default is `AFTER_COMMIT`.

| Phase | When | Transaction state | Database writes inside |
|---|---|---|---|
| `BEFORE_COMMIT` | just before commit | still alive | joins and commits together |
| `AFTER_COMMIT` (default) | right after commit | resources bound, **no commit possible** | silently discarded |
| `AFTER_ROLLBACK` | right after rollback | finished | silently discarded |
| `AFTER_COMPLETION` | both | finished | silently discarded |

Call `save()` in `AFTER_COMMIT` and the code passes without an exception, and reads work. Only the data disappears. A Spring maintainer described the behavior precisely.

> When your `@TransactionalEventListener` method is invoked after the transaction has already been committed, the transaction is still active for the current thread; however, you can no longer commit changes with that transaction.

The `TransactionSynchronization.afterCompletion` javadoc says the same thing.

> The transaction will have been committed or rolled back already, but the transactional resources might still be active and accessible. As a consequence, any data access code triggered at this point will still "participate" in the original transaction, allowing to perform some cleanup (with no commit following anymore!), unless it explicitly declares that it needs to run in a separate transaction.

### 5.2 What issue #26974 concluded

This behavior was reported as [spring-framework#26974](https://github.com/spring-projects/spring-framework/issues/26974): a `save()` in an `AFTER_COMMIT` listener being "silently discarded." The conclusion was that this is **by design, not a bug**. The maintainer closed it as "works as designed," then reopened it to make the same information more visible in the `TransactionPhase` javadoc. It is not something the framework will fix for us; it is a boundary we have to understand.

### 5.3 How to fix it

If the listener really must write to the database, it has to **open a new transaction explicitly**. There are two shapes.

```java
@Component
@RequiredArgsConstructor
public class OrderEventListener {

    private final NotificationRepository notificationRepository;
    private final PlatformTransactionManager txManager;

    @TransactionalEventListener          // AFTER_COMMIT
    public void on(OrderPlacedEvent event) {
        TransactionTemplate template = new TransactionTemplate(txManager);
        template.setPropagationBehavior(TransactionDefinition.PROPAGATION_REQUIRES_NEW);
        template.executeWithoutResult(status ->
                notificationRepository.save(Notification.of(event)));
    }
}
```

Calling a **separate bean** annotated with `@Transactional` has the same effect.

```java
@Component
@RequiredArgsConstructor
public class OrderEventListener {

    private final NotificationWriter writer;   // separate bean

    @TransactionalEventListener
    public void on(OrderPlacedEvent event) {
        writer.write(event);                   // REQUIRES_NEW actually applies
    }
}
```

```java
@Component
@RequiredArgsConstructor
public class NotificationWriter {

    private final NotificationRepository notificationRepository;

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void write(OrderPlacedEvent event) {
        notificationRepository.save(Notification.of(event));
    }
}
```

Two more things are worth adding.

- **Make it idempotent.** If the listener fails after the commit there is no retry path. Keep a key so the work can be moved to a worker later.
- **Do not do slow work on the request thread.** The listener runs synchronously on the thread that committed, so calling an external API there adds directly to response time. Moving it to `@Async` reduces the connection problem but introduces a failure mode where exceptions are reported nowhere.

If the goal is "deliver the fact that this committed, reliably," the Outbox pattern is the answer. Write an outbox row in the same transaction and a separate worker publishes committed rows, and the listener's failure mode disappears. See [Transactional Outbox pattern](/en/posts/transactional-outbox-pattern/) and [Idempotency key design](/en/posts/idempotency-key-design/).

## 6. OSIV is still on by default in Boot 4.0

### 6.1 Where the default comes from

Spring Boot 4.0's `JpaBaseConfiguration` declares this.

```java
@ConditionalOnBooleanProperty(name = "spring.jpa.open-in-view", matchIfMissing = true)
protected static class JpaWebConfiguration { ... }
```

`matchIfMissing = true` — **if you do not configure it, it is on.** And when the value is `null` (that is, the user never set it) it logs a warning at startup.

```
spring.jpa.open-in-view is enabled by default. Therefore, database queries may be
performed during view rendering. Explicitly configure spring.jpa.open-in-view to disable this warning
```

A proposal to change the default was filed as [spring-boot#47547](https://github.com/spring-projects/spring-boot/issues/47547) and was declined as too late for 4.0.

> We discussed this today and we'd like to review the default setting of `spring.jpa.open-in-view` at some point, but we aren't ready to make any changes this close to 4.0.0-RC1. All things considered, we're going to leave things as they are for now.

### 6.2 What goes wrong

OSIV opens an EntityManager when the HTTP request starts and closes it when the request ends. In delayed-acquisition mode Hibernate **takes a connection on the first Statement and does not return it until the EntityManager closes.** So the connection stays checked out during view rendering, external API calls, and file handling that happen after the transaction ended.

Two symptoms follow.

- **Pool exhaustion.** If 100 of 200 concurrent requests call an external API for three seconds just before responding, 100 connections sit idle for those three seconds. With a pool of 20, most requests die with `Connection is not available`.
- **Hidden N+1.** Lazy loading works in the view too, so "why are there 200 queries" cannot be answered by reading the service layer. Turning OSIV off makes it a `LazyInitializationException` at the place it happens, and the problem becomes visible.

### 6.3 What to do after turning it off

```yaml
spring:
  jpa:
    open-in-view: false
```

With it off, lazy loading outside a transaction fails immediately. The answer is not to turn it back on, but to **load everything you need inside the transaction**.

```java
public interface OrderRepository extends JpaRepository<Order, Long> {

    @Query("""
            select o from Order o
            join fetch o.items i
            join fetch i.product
            where o.id = :id
            """)
    Optional<Order> findWithItemsById(Long id);
}
```

```java
@Transactional(readOnly = true)
public OrderDetailResponse get(Long id) {
    return orderRepository.findWithItemsById(id)
            .map(OrderDetailResponse::from)      // convert to a DTO at the boundary
            .orElseThrow(() -> new OrderNotFoundException(id));
}
```

When a fetch join is inappropriate for the collection shape, use `@EntityGraph`, `@BatchSize`, or a DTO projection. The principle is one line: **what leaves the transaction boundary is a DTO, not an entity.**

OSIV applies only to servlet MVC. Batches, schedulers, and message consumers never had it, so code that "works on the web but throws `LazyInitializationException` in a batch" was already wrong by design.

## 7. Pre-deploy checklist

- [ ] Does every call that crosses a transaction boundary go through **another bean**? Check same-class calls with `TransactionSynchronizationManager.isActualTransactionActive()`.
- [ ] Is `@Transactional` free of `final` classes and `final` methods (for Kotlin, is the all-open plugin applied)?
- [ ] Do transactional methods that throw checked exceptions have `rollbackFor`, or is the exception unchecked?
- [ ] Is any exception swallowed inside a `@Transactional` method? If it must be, is `setRollbackOnly()` explicit?
- [ ] Is `REQUIRES_NEW` on a request path? If so, has `Tn × (Cm − 1) + 1` been computed against the pool size and concurrency?
- [ ] Does the `REQUIRES_NEW` inner transaction avoid rows the parent locked?
- [ ] Do you know that `readOnly = true` transactions actually reach the replica, and that the connection is acquired on the first Statement?
- [ ] Does a read-immediately-after-write path avoid replica lag?
- [ ] Are the database writes in `AFTER_COMMIT` listeners separated with `REQUIRES_NEW` or an outbox?
- [ ] Is `spring.jpa.open-in-view` set explicitly? If it is off, are lazy loads handled by DTOs and fetch joins?

## Closing

Most `@Transactional` pitfalls come from **a wrong picture of the boundary**. A call that never passes the proxy has no transaction, checked exceptions commit, opening a new transaction costs one more connection, and once the commit is done there is no transaction left to write with. Verify those four sentences against code and source, and both `UnexpectedRollbackException` and the 30-second `Connection is not available` get much easier to trace.

For related reading: [Timeouts and connection pool design](/en/posts/timeout-and-connection-pool-design/), [Transactional Outbox pattern](/en/posts/transactional-outbox-pattern/), [Distributed lock design](/en/posts/distributed-lock-design/), and [Virtual threads and Spring Boot 4](/en/posts/spring-boot-4-virtual-threads/).
