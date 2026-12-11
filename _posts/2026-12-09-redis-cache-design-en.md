---
layout: post
title: "Redis Cache Design in Practice: Consistency, Stampede Prevention, and Spring Data Redis 4 Traps"
summary: "A cache does not remove the consistency problem, it defers it. Why Cache-Aside deletes instead of updating, why the order is DB first and cache second, how Single-Flight and XFetch stop a stampede, and why Spring Data Redis 4.0 writes asynchronously by default and ignores sync=true."
image: /img/og/redis-cache-design-en.png
image_alt: "Redis Cache Design in Practice: Consistency, Stampede Prevention, and Spring Data Redis 4 Traps"
category: Dev
lang: en
ref: redis-cache-design
permalink: /en/posts/redis-cache-design/
---

<dl class="facts">
  <div><dt>put · evict</dt><dd>async<small>4.0 default</small></dd></div>
  <div><dt>immediateWrites</dt><dd>false<small>default</small></dd></div>
  <div><dt>lock polling</dt><dd>50<small>ms</small></dd></div>
  <div><dt>cache-null-values</dt><dd>true<small>Boot default</small></dd></div>
</dl>

## "We added a cache and the price was wrong for 30 seconds"

A product detail API was slow, so we put a cache in front of it with a 30-second TTL. Response time went from 200ms to 8ms and database CPU dropped by half. A week later the ops team asked: "Customers are complaining that a price change doesn't show up for 30 seconds. Is that expected?"

Yes, it is. Adding a cache means **giving up the database as the single truth for a period of time and turning "how stale may this be" into a contract.** If you set a TTL without setting that contract, the cache does not solve the consistency problem — it creates one.

So the first questions are not about speed:

1. What breaks if this data is stale? (Showing a discontinued product and showing a 30-second-old price break different things.)
2. What enforces the upper bound on staleness? (A TTL, an invalidation event, or both?)

This post follows those two questions through the parts you meet repeatedly in production: the delete-and-ordering rules of Cache-Aside, the quietly changed write behavior in Spring Data Redis 4.0, and the defenses for the three classic cache failures (penetration, stampede, avalanche).

It continues earlier posts. For the per-layer timeout budget, see [Timeouts and Connection Pools in Practice](/en/posts/timeout-and-connection-pool-design/); for what happens when the cache dies, see [Circuit Breaker and Retry Design](/en/posts/circuit-breaker-and-retry-design/); for tying invalidation to a commit, see [The Transactional Outbox Pattern](/en/posts/transactional-outbox-pattern/).

## 1. Four strategies — what the cache is responsible for

Choosing a strategy is choosing who coordinates reads and writes.

| Strategy | Read path | Write path | Consistency | Fits |
|---|---|---|---|---|
| **Cache-Aside** (lazy loading) | App reads cache → miss → DB → cache | Update DB → **delete** cache | Eventual, bounded by TTL | Most read APIs |
| **Read-Through** | Cache layer loads from DB via a loader | Cache accepts the write and applies it to the DB | Eventual | When your cache client supports a loader |
| **Write-Through** | Straight from cache | Cache and DB updated together (synchronously) | Strong, but needs partial-failure handling | Small, hot data that must be current |
| **Write-Behind** (write-back) | Straight from cache | Cache first, DB asynchronously | Weak — losing the cache loses data | Metrics and logs where write throughput rules |

Cache-Aside is the default in practice for three reasons.

- **A dead cache does not kill the service.** The read path already contains "miss → DB", so a cache outage degrades latency rather than availability (and a circuit breaker with a fallback makes that explicit).
- **Only what is read gets cached.** Write-Through fills memory with rows nobody reads again. With Cache-Aside, access frequency becomes hit rate.
- **Deleting the cache keeps the data.** `FLUSHALL` it, set a TTL wrong — the DB is still the truth. That property confines incidents to performance incidents.

Write-Behind has the opposite property, which is why it is tempting: writing only to the cache removes the DB round trip and multiplies throughput. It also means a cache node dying takes unflushed writes with it. Never use it for orders, payments or stock, where loss is the incident. Use it where throughput is the bottleneck and loss is survivable (view counts, recently viewed, log aggregation).

```java
public Product get(long id) {
    String key = "product:v1:" + id;
    Product cached = redis.opsForValue().get(key);
    if (cached != null) {
        return cached;
    }
    Product product = repository.findById(id).orElseThrow(() -> new NotFoundException(id));
    redis.opsForValue().set(key, product, ttlWithJitter(Duration.ofMinutes(10)));
    return product;
}
```

The `v1` in the key is deliberate. When the value schema or the computation changes, bump to `v2`, write into a fresh key space, and let the old keys expire. You no longer need a cache-flush step in your deploy.

## 2. Cache-Aside — delete, do not update

The most common mistake is "I changed the DB, so I will change the cache too". The answer is to **delete** the cache entry, and to delete it in a specific order.

### 2.1 Why not overwrite the value

**First, concurrent writes reorder.** Two requests update the same key. A writes `v2` to the DB, B writes `v3`. If the cache writes land in the opposite order, the cache keeps `v2`. The DB says `v3`, the cache says `v2`, and it stays that way until the TTL. Nothing guarantees that cache write order matches commit order, so no update ordering is safe.

**Second, the value is expensive to build.** If the cached product detail is a join of product, stock, coupons and review counts, the write path must recompute that join — and if another table changes in between, the cache gets a half-consistent mix. A delete computes nothing. The next read rebuilds it through the normal read path.

**Third, failures differ.** A failed update leaves the old value until the TTL. A successful update can still lose a race and leave a wrong value. A failed delete leaves you with "the next read hits the DB once more". **Reading once more is better than serving a wrong value.**

### 2.2 Why write the DB first and delete the cache second

Reversing the order widens the window.

- **Delete the cache first** → a read arrives, misses, reads the **old, uncommitted** value from the DB, and writes it to the cache → the write commits → the cache holds the old value. The race window is "delete to commit", i.e. **the whole transaction**. A 300ms transaction lets every read in those 300ms put the old value back.
- **Commit the DB, then delete** → the remaining race is "a read fetched the old value before the commit, and writes the cache after the delete". The window shrinks to **one read's latency** (tens of milliseconds).

Neither is 100%. The narrow window that DB-first leaves is what the next section covers.

```mermaid
sequenceDiagram
    participant R as Read request A
    participant C as Redis
    participant D as DB
    participant W as Write request B
    R->>C: GET product 100
    C-->>R: miss
    R->>D: SELECT product 100 (price 1000)
    W->>D: UPDATE product 100 (price 2000)
    D-->>W: commit
    W->>C: DEL product 100
    R->>C: SET product 100 (price 1000)
    Note over C,D: The old value goes back into the cache and stays until the TTL
```

Read A read `1000` before the commit and wrote the cache after the delete. That window survives even with the DB-first order.

### 2.3 Four ways to cover the remaining race

**① Delete after the commit.** Deleting inside the transaction lets another read cache the old value before the commit lands. Use `@TransactionalEventListener(phase = AFTER_COMMIT)` or `TransactionSynchronization.afterCommit()` so the delete happens once the commit is visible. On rollback you did not need to delete at all.

**② Delete once more, a little later (delayed double delete).** A read right after the first delete can put the old value back, so delete again after a delay slightly longer than a read plus a cache write (usually tens to hundreds of milliseconds). The cost is one more `DEL`; a delayed queue or scheduler is enough. Reads slower than the delay still slip through, so treat this as a supplement to the TTL, not a replacement.

**③ Bind invalidation to the transaction (Outbox/CDC).** Write an invalidation event in the same transaction as the change, and let a separate consumer delete the cache in order. Nothing is lost, and you get retries and an audit trail. For data whose invalidation is a business requirement (permissions, stock, price), this is the baseline. It also gives you one place that answers "which service invalidates which cache" as the number of services grows.

**④ Keep the TTL as the ceiling.** Every technique above narrows a window. If a bug, an outage or a missed deploy drops one invalidation, the TTL is the last line. "Invalidation is perfect, so the TTL can be long" is backwards: **cache only data whose TTL you can keep short, and use invalidation to raise that TTL, not to replace it.**

## 3. Spring Data Redis 4.0 — writes are asynchronous by default

From here on this is Spring Boot 4.0 / Spring Data Redis 4.0 (GA 2025-11-14). Two things behave differently for an application that upgraded from 3.x, and neither is obvious.

The first is how `RedisCacheWriter` writes. **If the `RedisConnectionFactory` implements `ReactiveRedisConnectionFactory`, the default `RedisCacheWriter` performs `put`, `evict` and `clear` asynchronously (fire-and-forget).** `LettuceConnectionFactory`, the default driver, implements it; so does Redisson's factory. `JedisConnectionFactory` does not. So **an ordinary Spring Boot application with no reactive code anywhere gets asynchronous cache writes when it moves to Boot 4.**

```mermaid
sequenceDiagram
    participant S as Service thread
    participant W as RedisCacheWriter
    participant N as Lettuce event loop
    participant C as Redis
    S->>W: cache.put(key, value)
    W->>N: store(...) returns a CompletableFuture
    W-->>S: returns immediately (not in Redis yet)
    S->>C: reads the same key again
    C-->>S: null (miss, DB lookup again)
    N->>C: SET key value
```

In code, `put` branches like this.

```java
// DefaultRedisCacheWriter (4.0), condensed
if (writeAsynchronously()) {
    asyncCacheWriter.store(name, key, value, ttl).thenRun(() -> statistics.incPuts(name));
} else {
    execute(name, connection -> { doPut(connection, name, key, value, ttl); return "OK"; });
}
```

The asynchronous path has **no error handling**. It only increments a statistic via `thenRun`, so if Redis rejects the write or the connection drops, no exception reaches the caller and no log is written.

Three places where this bites.

- **Cache warm-up batches.** A short-lived batch fills the cache and exits. Closing the context shuts down the Lettuce event loop and in-flight writes are dropped. The main application then starts with a cold cache. It reproduces intermittently, which makes it hard to diagnose (spring-data-redis #3348 covers exactly this case).
- **Reading the same key right after writing.** Code that invalidates and immediately refills does `put` then `get`, misses on an entry that has not landed yet, and hits the DB once more. The load you added a cache to remove goes up.
- **Reading right after a delete.** The invalidation has not arrived, so the old value is briefly served. The window is short, but it disqualifies caches for data where a stale read is never acceptable.

For caches that need stronger consistency, build the writer yourself.

```java
@Bean
RedisCacheManagerBuilderCustomizer immediateCacheWrites(RedisConnectionFactory connectionFactory) {
    return builder -> builder.cacheWriter(
            RedisCacheWriter.create(connectionFactory,
                    configurer -> configurer.immediateWrites()));
}
```

`evictIfPresent` and `invalidate` are **synchronous** regardless of configuration. If only invalidation must be immediate, use those two methods from the `Cache` API: `cache.evictIfPresent(key)` guarantees "it is gone now", and `cache.invalidate()` clears the whole cache synchronously.

One caveat. The reference documentation states that **immediate writes lead to blocking when using a reactive Redis driver**. If you use the cache inside a reactive pipeline, immediate writes can block the event loop; keep separate cache managers for the reactive and blocking paths.

It is also worth checking Boot's default serialization once. The auto-configured `RedisCacheConfiguration` serializes values with `JdkSerializationRedisSerializer`: classes must be `Serializable`, payloads are large, and they break across Java versions and class changes. 4.0 adds the Jackson 3 based `GenericJacksonJsonRedisSerializer`, and deprecates `GenericJackson2JsonRedisSerializer` and `Jackson2JsonRedisSerializer` for removal. JSON in cache values is better for both inspecting and migrating.

## 4. Why `@Cacheable(sync = true)` does nothing

The second trap. `sync = true` promises that concurrent misses on the same key collapse into one load. The catch is that **the cache implementation has to keep that promise**.

With `sync = true`, Spring passes the load as `Cache.get(key, Callable)`. On the Redis side that is `RedisCacheWriter.get(name, key, valueLoader, ttl, ...)`, and that method takes a lock under exactly one condition: **when the writer is in locking mode.**

The auto-configured cache manager comes from `RedisCacheManager.builder(connectionFactory)`, and that builder uses `RedisCacheWriter.nonLockingRedisCacheWriter(connectionFactory)`. So **with the default configuration, `sync = true` means nothing to Redis.** A hundred concurrent misses on the same key produce a hundred DB queries. Code that trusted `sync = true` is exposed to exactly the stampede it was meant to prevent.

What happens when you turn locking on matters more.

```java
RedisCacheWriter writer = RedisCacheWriter.create(connectionFactory,
        configurer -> configurer.enableLocking(lock -> lock.sleepTime(Duration.ofMillis(10))));
```

The lock key comes from `createCacheLockKey(name)` and its value is **`cacheName + "~lock"`** — a lock per **cache name**, not per key. Three things compound.

- **The default poll interval is 50ms.** A thread that failed to take the lock checks for it every 50ms (`enable` fills in 50ms if you did not set `sleepTime`).
- **The lock TTL defaults to `TtlFunction.persistent()`,** which never expires. If the process holding the lock dies, the lock on that cache stays forever.
- **Every operation on that cache waits while the lock is held.** `execute()` calls `checkAndPotentiallyWaitUntilUnlocked(name)` before each operation, so while one key is being recomputed, **reads and writes of other keys in the same cache name** wait too.

If a product cache holds a million entries and one popular product expires, every other product lookup waits on the same lock until the recomputation finishes. Concurrency is serialized by cache name.

So in practice:

- **Split cache names by latency profile and refresh pattern.** `product:detail` and `product:stock` are different caches with different names. Sharing a name shares the lock.
- **If you enable locking, always set a TTL.** Use `lockTimeout` with a TTL slightly longer than the slowest recomputation (p99 recompute of 3s → 10s lock TTL). Otherwise a process crash turns into that cache freezing permanently.
- **Do not delegate hot-key protection to `sync = true`.** Collapsing per key belongs to an application-level single flight (section 6) or a per-key distributed lock. Because `sync = true` locks per cache name, protecting one hot key can stall the entire cache.

## 5. The three cache failures — penetration, stampede, avalanche

The names are similar enough that they get mixed up. The causes differ, and so do the defenses.

| Failure | When | Symptom | First line of defense |
|---|---|---|---|
| **Penetration** | Repeated lookups of **missing** keys | Every request hits the DB; the cache may as well not exist | Input validation, short-TTL null caching, a Bloom filter at volume |
| **Stampede** (breakdown) | Concurrent misses right as a **hot key** expires | A burst on the DB, then cascading timeouts | Single flight, re-check after taking a lock, XFetch early recompute |
| **Avalanche** | **Many keys** expire together, or Redis itself fails | The cache goes empty; the DB is overloaded | TTL jitter, L1+L2 cache, circuit breaker with fallback |

Here is a read path with all of them, cheapest defense on top and most expensive at the bottom.

```mermaid
flowchart TB
  R["Request"] --> L1{"L1 Caffeine hit?"}
  L1 -->|hit| RET["return value"]
  L1 -->|miss| SF{"load already running?"}
  SF -->|yes| WAIT["wait on the running future"]
  WAIT --> RET
  SF -->|no| LEAD["register leader via putIfAbsent"]
  LEAD --> L2{"L2 Redis hit?"}
  L2 -->|hit| FILL["fill L1 and return"]
  FILL --> RET
  L2 -->|miss| XF{"XFetch early recompute<br/>or distributed lock?"}
  XF -->|acquired| DB["DB lookup"]
  XF -->|not acquired| FB["last value or brief wait"]
  FB --> RET
  DB --> PUT["store in L2 with jittered TTL, then L1"]
  PUT --> RET
```

### 5.1 Penetration — asking for things that do not exist

A request for a non-existent ID always misses, and the miss always reaches the DB. When it is deliberate, that is thousands per second. Three steps.

- **Validate input.** Check format and range first. An ID that must be a `long` but arrives as a string, or as zero or negative, has no reason to reach the DB.
- **Cache null, briefly.** Caching "absent" for 30 to 60 seconds turns ten thousand identical requests into one DB hit. Keep the TTL short when the row might come into existence. Spring Boot's `spring.cache.redis.cache-null-values` defaults to `true`, so nulls are already cached — the feature is on, and choosing the TTL is the work.
- **A Bloom filter at volume.** Keep the set of possible keys in memory and reject "definitely absent" requests in front of the DB. False positives are acceptable, false negatives are not. Deletes are hard, so decide a rebuild cadence and only use it when the key space is in the millions.

### 5.2 Stampede — one hot key expires

When a key under heavy traffic expires, every request at that instant misses and fires the same query at the same time. At 1000 QPS with a one-second recompute, that is 1000 identical queries. The DB slows down, misses last longer, and longer misses stack more queries.

The defense boils down to "how few recomputations can I allow for the same key". Inside one JVM that is the single flight in section 6; across instances it is XFetch in section 7 or a distributed lock.

### 5.3 Avalanche — everything expiring at once

Keys filled at the same moment expire at the same moment. Warm the cache after a deploy and hundreds of thousands of keys disappear in the same second. A Redis node dying has the same effect: the cache is empty and all traffic goes to the DB.

Spread the TTLs, and protect the DB for the moment the cache is gone.

```java
Duration ttlWithJitter(Duration base) {
    long baseMillis = base.toMillis();
    long jitter = (long) (baseMillis * 0.1 * ThreadLocalRandom.current().nextDouble());
    return Duration.ofMillis(baseMillis + jitter);   // spread within 10%
}
```

Jitter alone does not survive a Redis outage, so add a two-level cache and a fallback.

- **L1 (Caffeine) + L2 (Redis).** L1 lives on each instance's heap and answers in microseconds. It keeps answering when Redis is down. Invalidate it over Redis Pub/Sub.
- **Pub/Sub can lose messages.** Anything published while a subscriber is disconnected is gone. Give L1 a short TTL of its own (say 1 to 5 seconds) and treat Pub/Sub as latency reduction, not a guarantee.
- **Limit concurrency on the fallback.** If every request goes to the DB when Redis dies, you have a second incident. Put a circuit breaker on the cache call, and give the fallback path a bulkhead and a short timeout. Fallbacks that end cheaply — a last known value, an empty value — are the right ones.

### 5.4 Keep locks and sessions out of the cache instance

On an instance with `maxmemory-policy allkeys-lru`, lock keys and sessions are evicted under memory pressure: **mutual exclusion breaks and users get logged out.** Keep only discardable data in a cache, and put locks, sessions and queues on a `noeviction` instance or a separate one. Redis Cluster does not let you choose a database number, so logical DB separation will not save you either — you need separate instances.

## 6. Stampede defense 1 — collapse inside the JVM (single flight)

The cheapest way to collapse recomputations of the same key inside one instance is a `ConcurrentHashMap`. No library, no lock server.

```java
@Component
public class SingleFlight {

    private final ConcurrentHashMap<String, CompletableFuture<Object>> inFlight = new ConcurrentHashMap<>();

    @SuppressWarnings("unchecked")
    public <T> T get(String key, Supplier<T> loader) {
        CompletableFuture<Object> mine = new CompletableFuture<>();
        CompletableFuture<Object> running = inFlight.putIfAbsent(key, mine);

        if (running != null) {
            return (T) running.join();          // share the leader's value
        }
        try {
            T value = loader.get();
            mine.complete(value);
            return value;
        } catch (RuntimeException e) {
            mine.completeExceptionally(e);       // hand the failure to the waiters
            throw e;
        } finally {
            inFlight.remove(key, mine);          // remove only my own entry
        }
    }
}
```

Four things to get right.

- **Use `putIfAbsent`'s return value to pick the leader.** Only the leader calls the loader; everyone else waits on the future. Do not use `computeIfAbsent`: the loader would run inside the map's lock and block unrelated keys.
- **Always remove with the two-argument form.** `remove(key)` can delete an entry another thread just registered. `remove(key, mine)` removes only if the value is still mine.
- **Propagate failure.** Without `completeExceptionally`, waiters block forever. Unwrap the `CompletionException` from `join()` and throw the cause.
- **Bound the wait.** Use `get(timeout)` instead of `join()`, and on timeout go to the DB directly or return a fallback. A leader stuck on a slow DB otherwise drags every waiter with it.

With several instances this collapses per instance: ten instances still produce up to ten concurrent queries. Going lower needs coordination between instances.

```java
String lockKey = "lock:product:" + id;
String token = UUID.randomUUID().toString();

if (redis.opsForValue().setIfAbsent(lockKey, token, Duration.ofSeconds(10))) {  // SET NX PX
    try {
        Product cached = readCache(key);
        if (cached != null) {
            return cached;                       // re-check after taking the lock
        }
        Product product = repository.findById(id).orElseThrow(() -> new NotFoundException(id));
        writeCache(key, product);
        return product;
    } finally {
        redis.execute(deleteIfValueMatches, List.of(lockKey), token);  // DEL only if still mine
    }
}
return readCacheOrFallback(key);
```

Two details are essential. **Re-check the cache after taking the lock** — another instance may have filled it while you waited. And **release by comparing the value first**: if your lock expired and someone else took it, a blind `DEL` breaks mutual exclusion. That compare-and-delete used to need a Lua script; from Redis 8.4 it is `DELEX key IFEQ token` (section 8).

Also, letting every loser wait is its own load. Keep the acquisition timeout short (tens of milliseconds) and on failure return the last known value (if staleness is acceptable) or a brief wait.

## 7. Stampede defense 2 — probabilistic early expiration (XFetch)

A distributed lock is exact but expensive: two extra round trips to take and release it, and one slow holder blocks the rest. The other approach is to **refill early, probabilistically**.

XFetch is the method from Vattani et al., VLDB 2015. Store the value together with the recomputation time (δ) and the expiry, and on every read evaluate:

```
now − δ × β × ln(rand()) ≥ expiry
```

`rand()` is uniform on (0, 1), so `ln(rand())` is negative and `−δ × β × ln(rand())` is always a positive lead time. The closer the expiry, the more likely the condition holds; the slower the recomputation, the earlier the refill. β defaults to 1, and raising it recomputes earlier still.

```java
private static final double BETA = 1.0;

record Entry<T>(T value, long computeMillis, long expiresAtMillis) {}

public <T> T get(String key, Duration ttl, Supplier<T> loader) {
    Entry<T> entry = read(key);                       // value, delta, expiry together
    if (entry != null) {
        double lead = -entry.computeMillis() * BETA * Math.log(ThreadLocalRandom.current().nextDouble());
        if (System.currentTimeMillis() + lead < entry.expiresAtMillis()) {
            return entry.value();
        }
    }
    long start = System.nanoTime();
    T fresh = loader.get();
    long took = (System.nanoTime() - start) / 1_000_000;
    write(key, new Entry<>(fresh, took, System.currentTimeMillis() + ttl.toMillis()), ttl);
    return fresh;
}
```

The paper's result is the interesting part. With an exponential gap distribution, measured in units of one recomputation, it proves that the **number of processes joining a recompute falls to a constant (about 2.4 at λ=1)** while early expirations stay within `log n`. A uniform distribution (the Perl CHI approach) needs to expire √n early to cut the stampede to √n, which is unusable for a key recomputed once a day.

Three practical notes.

- **Store δ.** Without it you use a fixed value, and if it is smaller than reality early recomputation almost never triggers. Put δ next to the value, and use a mean of the last n recomputes when it varies.
- **Early recompute does not guarantee "only one".** It only reduces the number probabilistically. For data where consistency matters, combine it with a lock.
- **Raising β costs freshness.** You replace values earlier than the TTL, so traffic drops but you serve values older than the TTL would allow. If the TTL is your contract, keep β near 1.

## 8. Redis 8.4 — what changes for cache operations

Redis 8.4 went GA on 2025-11-18. Four additions are worth knowing when you operate caches.

**`MSETEX` — many keys and TTLs in one command.** `MSETEX numkeys key value [key value ...] [NX | XX] [EX | PX | EXAT | PXAT | KEEPTTL]`. Previously you pipelined `MSET` + `EXPIRE` or wrote Lua. Now one command does it atomically. Warming the several entries behind a list screen with the same TTL no longer risks a partial success leaving inconsistent TTLs. With `NX`/`XX` the server can also enforce "write none if any exists".

**`SET` CAS extensions and `DELEX`.** `SET key value IFEQ old` writes only if the stored value is `old`; `IFNE`, plus `IFDEQ`/`IFDNE` which compare a hash instead of the value, are also available. `DELEX key IFEQ token` deletes only if the value matches. The lock-release Lua script from section 6 becomes one line, and optimistic concurrency (read → modify → write if unchanged) needs no script. Hashing uses `XXH3`, and `DIGEST key` returns the server-side digest so the client never has to hold a large value.

**I/O threading throughput.** Per the release notes, cache workloads (10% `SET`, 90% `GET`, 4 cores) gain more than 30% throughput. Command execution is still single-threaded, so big keys and O(N) commands such as `KEYS` or `SMEMBERS` cost exactly what they did. To benefit, shrink individual command sizes first.

And an operational checklist.

- **Fix a key naming rule.** `{service}:{entity}:{version}:{id}`, with the version so a deploy can move to a new cache generation.
- **Do not build big keys.** A value over 100KB, or a collection with tens of thousands of members, inflates serialization, network and delete latency. Split large lists or do not cache them.
- **Match `maxmemory-policy` to the data.** `allkeys-lru` (or `allkeys-lfu`) for caches; `noeviction` instances for locks, sessions and queues.
- **Watch hit rate and miss cost together.** A 90% hit rate still kills the DB if the other 10% are all expensive queries. Track per-cache hit rate (`RedisCacheStatistics`) alongside DB latency.
- **Make invalidation failures visible.** The asynchronous writes from section 3 swallow failures, so compare delete requests against actual key counts, or collect the return values of `evictIfPresent`.

## 9. Deciding, in order

Five decisions come before the code.

1. **How stale may this be?** That is the TTL, and raising it is what invalidation is for (not the other way around).
2. **The write path** is "commit, then delete", with the delete after the commit. Narrow further with a delayed second delete or an Outbox.
3. **Layer the read path.** Validation → null cache → single flight → (if needed) distributed lock or XFetch → DB.
4. **Check Spring Data Redis 4.0's defaults.** Build `immediateWrites()` into caches where asynchronous writes hurt, and assume `sync = true` does nothing on a default configuration.
5. **Design for the day the cache dies.** TTL jitter, an L1 cache, a circuit breaker with a fallback, and separate instances for locks and sessions.

A cache is a performance tool that also **writes down what the system is allowed to get wrong, and for how long**. Put the TTL and invalidation rules in the design document rather than only in the code, and the person who touches that data six months from now will know what they can trust.
