---
layout: post
title: "Distributed Locks in Practice — Redis SET NX, Redisson Watchdog, and Fencing Tokens"
summary: "A distributed lock is not a universal fix. If a conditional UPDATE or a unique constraint can do the job, leave it to the database and lock only what truly needs locking. This walks through PostgreSQL pessimistic and optimistic locking and advisory locks, Redis SET NX PX with token-checked release (Redis 8.4 DELEX IFEQ, or Lua), the Redisson watchdog that renews every 10 seconds of a 30 second lease, the @Transactional ordering trap, and the Redlock debate with fencing tokens."
image: /img/og/distributed-lock-design-en.png
image_alt: "Distributed Locks in Practice — Redis SET NX, Redisson Watchdog, and Fencing Tokens"
category: Dev
lang: en
ref: distributed-lock-design
permalink: /en/posts/distributed-lock-design/
---

<dl class="facts">
  <div><dt>Approaches</dt><dd>6<small>compared</small></dd></div>
  <div><dt>Watchdog</dt><dd>30<small>s · renews 10s</small></dd></div>
  <div><dt>Acquire</dt><dd>1<small>SET NX PX</small></dd></div>
  <div><dt>Fencing</dt><dd>monotonic<small> token</small></dd></div>
</dl>

## "One item left, two orders paid"

You get a page at 2 a.m. A product with a single unit in stock received two payments. The code definitely had a lock. There was a `synchronized` block. There was `@Transactional`. There were two servers.

That is where most distributed lock discussions start, but in practice the lock is often not the cause. What was never defined is *where* the lock was taken and *what* it was supposed to guarantee.

Before designing a lock, decide one thing: **what do you lose when this lock fails?**

- **A lock for efficiency** — doing the same work twice doubles the cost. Two emails go out, a report batch runs twice, an external API is called twice. If the lock occasionally fails, no data is corrupted. You pay in cost and user experience.
- **A lock for correctness** — if the lock fails, a balance is wrong, stock goes negative, data disappears. Here a lock that is "almost always right" means nothing. One miss is the end.

That distinction is the spine of this article. If your goal is efficiency, take the cheapest lock and accept the occasional failure. If your goal is correctness, a lock alone is not enough: you also need something that **rejects a request which arrives late, after the lock has expired**. That something is a fencing token.

## 1. First question — does this need a lock at all

Before adding a distributed lock, check whether the critical section can become **one database statement**. If it can, you do not need a lock. It is simpler than a lock, faster than a lock, and more correct than a lock.

```sql
-- Decrement stock: put the condition in WHERE and judgment plus write become one atomic operation
UPDATE product
   SET stock = stock - 1
 WHERE id = 42
   AND stock >= 1;
-- Zero rows affected means "out of stock" — the application has no reason to hold a lock
```

```sql
-- Block duplicate requests: the unique constraint is the lock
INSERT INTO payment (idempotency_key, order_id, amount)
VALUES ('01J...', 1001, 29000)
ON CONFLICT (idempotency_key) DO NOTHING;
```

When the application performs read, decide, and write as three steps, a gap opens between them. A conditional `UPDATE`, `ON CONFLICT`, a unique constraint, a sequence, or `SELECT ... FOR UPDATE` lets the database close that gap for you.

```mermaid
flowchart TB
  A["Critical section found"] --> B{"Can one database<br/>statement express it"}
  B -->|"Yes"| C["Conditional UPDATE<br/>ON CONFLICT DO NOTHING<br/>unique constraint"]
  C --> C1["No lock - simplest and fastest"]
  B -->|"No"| D{"Is the critical section<br/>inside one transaction"}
  D -->|"Yes"| E["Pessimistic FOR UPDATE<br/>optimistic version column<br/>PG advisory lock"]
  D -->|"No"| F{"External calls, batch jobs,<br/>or several resources"}
  F -->|"Yes"| G["Distributed lock candidate<br/>single Redis plus token<br/>Redisson watchdog"]
  G --> H{"Does a failure<br/>corrupt data"}
  H -->|"Efficiency only"| I["Best-effort lock<br/>log failures and retry"]
  H -->|"Correctness"| J["Lock plus fencing token<br/>storage validates token"]
  E --> K["Check transaction boundary<br/>and connection pool"]
  I --> K
  J --> K
```

Cases that genuinely need a lock are usually one of three.

1. **A critical section outside a database transaction** — an external payment API must be called exactly once, an email must not be sent twice, a batch must not run on two nodes at once. A database transaction does not wrap an API call across the network.
2. **Serialization across several tables or resources** — handling order, stock, and coupon tables together while locking the logical unit "processing this order."
3. **Protecting something that is not a database row** — a file, an object storage path, a scheduler job.

If none of these apply, a lock leaves you only with the cost of managing it and the incidents when it is wrong.

## 2. Finishing inside the database — pessimistic, optimistic, advisory

### 2.1 Pessimistic locking — `FOR UPDATE`

The row is locked the moment it is read. Another transaction targeting the same row waits.

```sql
BEGIN;
SELECT id, stock FROM product WHERE id = 42 FOR UPDATE;
UPDATE product SET stock = stock - 1 WHERE id = 42;
COMMIT;
```

Waiting propagates failure. With a pool of 10 connections, if all 10 are parked on a lock, the service is effectively down at that moment. So in practice you use three companions.

- **`NOWAIT`** — fail immediately if the row is locked. Useful when you can tell the user "try again shortly" or fall back to another path.
- **`FOR UPDATE SKIP LOCKED`** — skip locked rows and take the next one. This is the standard for queues, outboxes, and batch workers where multiple workers divide a table.
- **`statement_timeout`** — cut off unbounded waits. A separate `lock_timeout` shortens only the lock wait.

```sql
-- Several workers dividing the same queue
SELECT id FROM outbox
 WHERE published_at IS NULL
 ORDER BY id
   FOR UPDATE SKIP LOCKED
 LIMIT 50;
```

### 2.2 Optimistic locking — a `version` column

Instead of waiting, detect the conflict. The write applies only if the version read matches the version stored.

```sql
UPDATE product
   SET stock = stock - 1, version = version + 1
 WHERE id = 42 AND version = 7;
```

Zero rows affected means someone changed the row first. For work with low contention and cheap retries — editing settings, updating a profile — this is the least expensive option. For hot counters it turns into a retry storm.

### 2.3 PostgreSQL advisory locks

These lock a **numeric key**, not a row. No row has to exist, and they also work for critical sections unrelated to a transaction.

```sql
-- Released automatically when the transaction ends (recommended)
SELECT pg_try_advisory_xact_lock(842001337);

-- Held until the session ends (careful)
SELECT pg_try_advisory_lock(842001337);
```

This is where production incidents come from.

- **Session-level lock leaks** — `pg_try_advisory_lock` is held until `UNLOCK` or the session ends. Returning a connection to the pool (HikariCP) does not release it. The next request inherits a lock it never took, and a single request that forgets to unlock creates a permanent lock. With **PgBouncer transaction pooling** it is worse, because the transaction is shorter than the session. Default to `pg_try_advisory_xact_lock`, which releases at transaction end.
- **The shared memory pool** — advisory locks use the shared lock table sized by `max_locks_per_transaction` (default 64). Code that takes many locks at once hits `out of shared memory`. The answer is not to count locks but to shorten the transactions that hold them.
- **64-bit key collisions** — a `bigint` has a wide hash space, but not infinite. If the application passes `hash(orderId)`, two unrelated orders can share a key and block each other. The result is not incorrect data but **unnecessary waiting**. For important keys, build the number from a table ID and a sequence, or use the two-integer form (`pg_try_advisory_xact_lock(classid, objid)`) to separate namespaces.

## 3. Single-instance Redis — what `SET NX PX` does and does not settle

For a critical section outside the database, Redis is the most common choice. The canonical form is one command.

```bash
SET lock:order:123 <random-token> NX PX 30000
```

- **`NX`** — write only if the key does not exist. Otherwise you get `nil`, which means "failed to acquire."
- **`PX 30000`** — auto-release after 30 seconds. A dead process cannot leave the lock forever.
- **One command** — `SETNX` followed by `EXPIRE` leaves a lock with no TTL if the process dies in between. `SET ... NX PX` makes the two atomic.

And **`<random-token>`** is the important part. Why the value matters shows up in the release step.

### 3.1 The release trap — why `DEL` is wrong

```bash
DEL lock:order:123        # do not do this
```

Client A took the lock and worked for more than 30 seconds. The TTL expired, the lock vanished, and client B took the same key. Now A finishes and calls `DEL`. What it deletes is B's lock. C enters while B is still working.

```mermaid
sequenceDiagram
  participant A as Client A
  participant R as Redis
  participant B as Client B
  participant C as Client C
  A->>R: SET lock:order:123 token-A NX PX 30000
  R-->>A: OK
  Note over A: external API response takes over 30s
  R-->>R: TTL expired - key removed
  B->>R: SET lock:order:123 token-B NX PX 30000
  R-->>B: OK
  A->>R: DEL lock:order:123
  Note over R: A deleted B's lock
  C->>R: SET lock:order:123 token-C NX PX 30000
  R-->>C: OK
  Note over B,C: B and C are in the critical section together
```

The fix is "delete only if the value is mine." Read and delete must be atomic, so wrap them in Lua.

```lua
-- KEYS[1] = lock key, ARGV[1] = my token
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
```

From Redis 8.4 (GA on 2025-11-18) this is a single command.

```bash
DELEX lock:order:123 IFEQ <random-token>
# 1 if deleted, 0 if missing or the value differs
```

`DELEX` accepts `IFEQ`/`IFNE` (value comparison) and `IFDEQ`/`IFDNE` (XXH3 digest comparison); `IFEQ` is O(1). Before 8.4, Lua is still the standard. Either way, the point is that **comparison and deletion happen together**.

### 3.2 The limit that remains — replication lag and failover

The real weakness of a Redis lock is not release but **right after acquisition**. `SET NX PX` writes to the master only, and replication is asynchronous.

1. The master accepts the lock and returns OK to client A.
2. A starts working.
3. The master dies. The replica never received the lock.
4. The replica is promoted, and client B takes the same key.

At that moment A and B work together. The Redis documentation states this plainly, and Kleppmann points at the same spot. **A single Redis lock is enough for efficiency and not enough for correctness.** When correctness matters, you need the fencing token in the last section.

## 4. Redisson — wait queue, watchdog, and the `@Transactional` ordering trap

With `SET NX` alone you have to build waiting, retrying, and renewal yourself. Redisson wraps that in `RLock`. The current version is 4.8.0 (Maven Central, October 2026).

```java
RLock lock = redisson.getLock("lock:order:" + orderId);
boolean acquired = lock.tryLock(3, TimeUnit.SECONDS);   // wait up to 3s, no leaseTime
if (!acquired) {
    throw new IllegalStateException("This order is being processed. Try again shortly.");
}
try {
    processOrder(orderId);
} finally {
    lock.unlock();      // always in finally, only the owning thread can release
}
```

### 4.1 Waiting — Pub/Sub, not a spin loop

A hand-rolled version usually retries `SET NX` in a `while` loop. With 100 waiters that is hundreds of pointless commands per second to Redis. Redisson's `RLock` publishes on a channel when the lock is released and wakes the waiters from that notification. Instead of tuning a retry interval, you set a **bounded wait time**.

### 4.2 The watchdog — one argument turns it on or off

This is the most commonly botched part of `RLock`.

```java
lock.tryLock(3, TimeUnit.SECONDS);            // no leaseTime -> watchdog ON
lock.tryLock(3, 10, TimeUnit.SECONDS);        // leaseTime 10s -> watchdog OFF
lock.lock(10, TimeUnit.SECONDS);              // watchdog OFF as well
```

- **Without a leaseTime** the watchdog is alive. The default `lockWatchdogTimeout` is 30 seconds, and it extends the expiry every **10 seconds**, one third of that. Work that takes five minutes keeps the lock. The cost: if the client dies, the lock lingers up to 30 seconds.
- **With a leaseTime** the watchdog is off. A 10-second lock expires while your 11-second task is still running, and another node walks in. "It will finish in 10 seconds" is almost always wrong. An external API timeout, a GC pause, and a pool wait stack up quickly.

So the default should be **no leaseTime**. If you truly need a short lease — to shorten recovery after a crash — enforce the work bound in code, and add a fencing token when correctness matters.

The watchdog is not infallible either. Redisson issue #5698 (2024) reported intermittent missed renewals that released locks early, later fixed. **A lock that depends on renewal must be designed on the assumption that renewal can fail.**

### 4.3 The lock releases inside `@Transactional`

This is the quietest and most damaging trap in Spring.

```java
@DistributedLock(key = "'order:' + #orderId")   // AOP
@Transactional
public void process(Long orderId) { ... }
```

When two AOPs overlap, the order is decided by **who is further outside in the proxy chain**. If the lock AOP is inside the transaction, you get this.

```text
acquire lock -> begin transaction -> business logic -> release lock -> commit
                                                            ^
                                              another thread enters here
```

The lock is gone while the data is still uncommitted. The next thread takes the lock and **reads the uncommitted state**. It sees stock as 1 again and decrements it again. A lost update slips straight through the lock.

```mermaid
flowchart TB
  subgraph W["Wrong order - lock AOP inside the transaction"]
    direction LR
    W1["Begin transaction"] --> W2["Acquire lock"]
    W2 --> W3["Business logic"]
    W3 --> W4["Release lock"]
    W4 --> W5["Commit"]
    W4 -.->|"another thread enters before commit"| W5
  end
  subgraph R["Right order - lock outside the transaction"]
    direction LR
    R1["Acquire lock"] --> R2["Begin transaction"]
    R2 --> R3["Business logic"]
    R3 --> R4["Commit"]
    R4 --> R5["Release lock"]
  end
  W5 --> R1
```

There are two fixes.

**First, move the lock AOP outside the transaction.** Spring's transaction advisor uses `Ordered.LOWEST_PRECEDENCE` by default. A **smaller** order value sits further outside, so giving the lock aspect a smaller `@Order` acquires first and releases last.

```java
@Aspect
@Order(Ordered.HIGHEST_PRECEDENCE)   // outside the transaction advisor
@Component
public class DistributedLockAspect {

    private final RedissonClient redisson;

    public DistributedLockAspect(RedissonClient redisson) {
        this.redisson = redisson;
    }

    @Around("@annotation(distributedLock)")
    public Object lock(ProceedingJoinPoint pjp, DistributedLock distributedLock) throws Throwable {
        String key = SpelKey.evaluate(pjp, distributedLock.key());
        RLock lock = redisson.getLock(key);
        if (!lock.tryLock(distributedLock.waitSeconds(), distributedLock.unit())) {
            throw new IllegalStateException("Already in progress: " + key);
        }
        try {
            return pjp.proceed();
        } finally {
            if (lock.isHeldByCurrentThread()) {
                lock.unlock();
            }
        }
    }
}
```

**Second, open the transaction boundary yourself inside the lock.** This does not depend on aspect ordering, so the intent stays visible in the code.

```java
@Service
public class OrderService {

    private final RedissonClient redisson;
    private final TransactionTemplate tx;
    private final OrderRepository orders;

    public OrderService(RedissonClient redisson,
                        PlatformTransactionManager txManager,
                        OrderRepository orders) {
        this.redisson = redisson;
        this.tx = new TransactionTemplate(txManager);
        this.orders = orders;
    }

    public void process(Long orderId) {
        RLock lock = redisson.getLock("lock:order:" + orderId);
        if (!lock.tryLock(3, TimeUnit.SECONDS)) {
            throw new IllegalStateException("Already in progress: " + orderId);
        }
        try {
            tx.executeWithoutResult(status -> {
                Order order = orders.findForUpdate(orderId);
                order.confirm();
            });                       // commit happens here
        } finally {
            lock.unlock();            // release after the commit
        }
    }
}
```

One caveat. `@Order(HIGHEST_PRECEDENCE)` puts the lock **ahead of security and the transaction**. On paths where authentication should fail before any lock is taken, you do not want to take a lock at all. In that case pick a value between the auth aspect and the transaction advisor, such as `@Order(Ordered.HIGHEST_PRECEDENCE + 100)`. And pin the order with a test — this ordering is invisible in code review.

## 5. Redlock and fencing tokens — what a lock does not guarantee

### 5.1 What Redlock tried to fix

Redlock exists to close the single-Redis failover hole.

1. Prepare **five** independent Redis masters.
2. Attempt `SET NX PX` with the same key on each node.
3. Acquire if a **majority (three or more)** succeed and elapsed time is less than the TTL.
4. Shrink the validity window to `TTL - elapsed - clock drift`.

As long as the nodes do not all die at once, one failure leaves a majority and the lock survives. The problem is a **pause**.

### 5.2 Kleppmann's objection — a lock that assumes time

In his 2016 post, Martin Kleppmann argued that Redlock's safety assumes a **synchronous system model**: bounded network delay, bounded process pauses, bounded clock error. When those bounds are violated, the lock fails silently.

The most realistic scenario is GC.

1. Client 1 takes the lock and receives token 33.
2. A stop-the-world GC pauses it for 40 seconds.
3. The lease expires, and client 2 takes the lock with token 34.
4. Client 2 writes to storage.
5. Client 1 wakes up, believes it still holds the lock, and writes to storage.

The last write overwrites someone else's result. A request that arrives late over the network has the same effect. However exact the lock service is, there is a period during which **the client does not know it lost the lock**.

antirez argued back: value comparison (`SET IFEQ`) plus a linearizable store is enough in most cases. The practical conclusion of the debate is simple. **Do not try to guarantee correctness with the lock alone; let the storage be the final judge.**

### 5.3 Fencing tokens — the storage remembers the order

A fencing token is a **monotonically increasing number** issued by the lock service, going 33, 34, 35 with each acquisition. Every write carries it, and the storage **rejects any request whose token is lower than the highest it has seen**.

```mermaid
sequenceDiagram
  participant C1 as Client 1
  participant L as Lock service
  participant C2 as Client 2
  participant S as Storage
  C1->>L: acquire
  L-->>C1: granted - token 33
  Note over C1: stop-the-world GC for 40s
  Note over L: lease expired
  C2->>L: acquire
  L-->>C2: granted - token 34
  C2->>S: write with fencing_token 34
  S-->>C2: applied - last token 34
  C1->>S: write with fencing_token 33
  S-->>C1: rejected - token went backwards
```

The storage side is one statement.

```sql
UPDATE account
   SET balance = balance - 1000,
       last_fencing_token = 34
 WHERE id = 7
   AND last_fencing_token < 34;
-- Zero rows affected means the request came from a stale owner
```

If the store is Redis, the same idea works with `SET`'s `IFEQ` or a Lua comparison. With ZooKeeper the `zxid` or znode version is the token; with etcd it is `revision`. **If the lock service cannot issue tokens, the lock cannot be used for correctness.** That is the core of Kleppmann's criticism of Redlock — it uses a random value, and a random value has no order.

The division of labour looks like this.

| Mechanism | Prevents | Does not prevent |
|---|---|---|
| Single Redis lock | duplicate work from concurrent execution | replication lag or failover, a write arriving after lease expiry |
| Redlock | duplicate execution when one Redis node fails | process pauses, clock jumps, network delay |
| Fencing token | writes that arrive late after expiry | a storage layer that never checks the token |
| Conditional DB UPDATE | contention on the same row itself | critical sections across rows or external calls |

## 6. Choosing in practice

| Scenario | Recommended | Why |
|---|---|---|
| Decrementing one unit of stock, like counters | conditional `UPDATE` plus rows-affected check | judgment and write in one statement, zero lock management |
| Blocking duplicate requests | unique constraint / `ON CONFLICT DO NOTHING` | the constraint is the lock and it persists forever |
| Editing settings or a profile | optimistic locking (`version`) with a short retry | collisions are rare and retries are cheap |
| Queue and outbox workers | `FOR UPDATE SKIP LOCKED` | workers divide the table without waiting |
| Serializing several tables in one transaction | `pg_try_advisory_xact_lock` | released at transaction end, pool-safe |
| Calling an external API once, running a batch once | single Redis `SET NX PX` with token-checked release | short critical section, no data corruption on failure |
| Long-running work where duplicate cost is high | Redisson `RLock` with the watchdog (no leaseTime) | wait queue, automatic renewal, reentrancy |
| Payments, settlement, balances — cannot be wrong | ZooKeeper or etcd lock, or a DB lock with **fencing tokens** | the storage decides the final order |
| Coordination across regions | a consensus system, or pin writes to one region | Redis locks do not survive inter-region latency |

## 7. Common traps

- **`SETNX` and `EXPIRE` separately** — if the process dies in between, a lock with no TTL stays forever. Use `SET ... NX PX`.
- **Releasing with `DEL`** — it deletes someone else's lock after your TTL expired. Compare the token (Lua or `DELEX ... IFEQ`).
- **Specifying leaseTime out of habit** — the watchdog turns off, and long work expires the lock early.
- **Opening a transaction inside the lock and releasing before commit** — pin the boundary with `@Order` or `TransactionTemplate`.
- **A lock key that is too wide** — one `lock:order` lock serializes every order and throughput becomes 1. Cut it per resource: `lock:order:{id}`.
- **Forgetting a cluster hash tag** — a Lua script touching several keys hits `CROSSSLOT`. Group them with braces, like `lock:{order:123}:saga`.
- **`unlock` without `finally`** — one exception leaves the lock until the lease expires. Check `isHeldByCurrentThread()` too.
- **Unbounded waiting** — cap `tryLock` and tell the user immediately on failure. Unbounded waits drain the thread pool.
- **Calling an external API while holding the lock** — if the external timeout exceeds the lease, the lock expires first. Move the call outside the lock or make its result idempotent.
- **Retrying without fencing** — "the lock expired, so just retry" is wrong when correctness matters. The storage has to reject by token.
- **Returning 500 on lock contention** — contention is not an outage. Answer `409` or `423`, or `429` with a retry hint.

## In closing

- Before adding a lock, check whether **one database statement** can replace it. A conditional `UPDATE` and a unique constraint are simpler and more correct than any lock.
- When a lock is needed, **decide the purpose first**. For efficiency, a single Redis `SET NX PX` is enough. For correctness, the storage must make the final call.
- Release on Redis must **compare and delete in one step**. On Redis 8.4 or later, `DELEX key IFEQ token`; otherwise Lua.
- Redisson gives you the wait queue and renewal, but remember two facts: **passing leaseTime turns the watchdog off**, and **the lock can be released inside `@Transactional`**.
- A lock guarantees "not at the same time." It does not guarantee "not late." Where correctness matters, add a fencing token and let the storage decide with `WHERE last_token < :token`.

A lock is not a device that removes concurrency. It is a device that **funnels concurrency into a point you can reason about**. Choosing that point is the design; holding it is the implementation.

---

Related reading: [API idempotency keys in practice](/en/posts/idempotency-key-design/), [The transactional outbox pattern in practice](/en/posts/transactional-outbox-pattern/), [API rate limiting in practice](/en/posts/api-rate-limiting-design/).
