---
layout: post
title: "Redis缓存设计：Cache-Aside一致性与击穿防护、SpringDataRedis4陷阱"
summary: "缓存并不会消除一致性问题,它只是把它推迟。为什么Cache-Aside选择删除而不是更新、为什么顺序是「先写库、后删缓存」、如何用Single-Flight和XFetch挡住缓存击穿,以及Spring Data Redis 4.0为什么默认异步写入、并让sync=true形同虚设,本文用代码一并整理。"
image: /img/og/redis-cache-design-zh.png
image_alt: "Redis缓存设计：Cache-Aside一致性与击穿防护、SpringDataRedis4陷阱"
category: 开发
lang: zh
ref: redis-cache-design
permalink: /zh/posts/redis-cache-design/
---

<dl class="facts">
  <div><dt>put · evict</dt><dd>异步<small>4.0 默认</small></dd></div>
  <div><dt>immediateWrites</dt><dd>false<small>默认值</small></dd></div>
  <div><dt>锁轮询</dt><dd>50<small>ms</small></dd></div>
  <div><dt>cache-null-values</dt><dd>true<small>Boot 默认</small></dd></div>
</dl>

## “加了缓存,价格错了30秒”

商品详情接口很慢,于是加了一层 TTL 为30秒的缓存。响应时间从200ms降到8ms,数据库 CPU 降了一半。一周后运维来问:“有用户反馈改了价格30秒内不生效,这是正常的吗?”

正常。加缓存的意思是:**在一段时间内放弃数据库作为唯一真相,把“可以旧多久”变成一份契约。** 只定 TTL 而不定这份契约,缓存就没有解决性能问题,而是新造了一个一致性问题。

所以缓存设计的第一个问题不是“能快多少”,而是这两个。

1. 这份数据变旧会坏掉什么?(展示已下架商品,和展示30秒前的价格,是两种不同的事故)
2. 靠什么保证“旧”的上限?(TTL、失效事件,还是两者都要)

本文按这两个问题,整理那些在实战中反复出现的东西:Cache-Aside 的删除与顺序规则、Spring Data Redis 4.0 里悄悄改变的写入行为,以及缓存三大故障(穿透、击穿、雪崩)的防护模式。

与前面的文章相连。分层超时预算见[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/),缓存挂掉时的熔断见[熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/),把失效绑定到事务见[Transactional Outbox 模式](/zh/posts/transactional-outbox-pattern/)。

## 1. 四种策略 —— 缓存在为谁负责

选策略,就是选“谁协调读和写”。

| 策略 | 读路径 | 写路径 | 一致性 | 适用 |
|---|---|---|---|---|
| **Cache-Aside**(懒加载) | 应用查缓存 → 未命中查库 → 回填缓存 | 更新库 → **删除**缓存 | 最终一致,TTL 为上限 | 绝大多数查询接口 |
| **Read-Through** | 缓存层通过 loader 查库 | 缓存接收写入并写入库 | 最终一致 | 缓存客户端支持 loader 时 |
| **Write-Through** | 直接读缓存 | 缓存与库同步更新 | 强,但需处理部分失败 | 读写都频繁、要求最新且数据量小 |
| **Write-Behind**(回写) | 直接读缓存 | 先写缓存,异步落库 | 弱,缓存丢失即数据丢失 | 吞吐优先的指标与日志 |

实战默认选 Cache-Aside 有三个理由。

- **缓存挂了服务不会挂。** 读路径里本来就有“未命中 → 查库”,缓存故障只是变慢(再加熔断与降级就更明确)。
- **只有被读到的才会进缓存。** Write-Through 会把再也不会被读的行也塞进内存;Cache-Aside 里访问频率直接就是命中率。
- **删了缓存,数据还在。** `FLUSHALL`、TTL 配错,库仍是真相。这个性质把事故限制在“性能事故”。

Write-Behind 性质相反,所以诱人:只写缓存就省掉了库往返,吞吐能翻几倍。代价是缓存节点一死,还没落库的写入一起消失。订单、支付、库存这类“丢失即事故”的数据不要用;只在吞吐是瓶颈、丢失可承受的地方用(浏览量、最近浏览、日志聚合)。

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

键里的 `v1` 是有意为之。值的结构或计算方式变了就升到 `v2`,写进新的键空间,旧键靠 TTL 消失。发布流程里就不用再安排“清缓存”这一步。

## 2. Cache-Aside —— 删,而不是改

最常犯的错是“库改了,缓存也改一下”。正确答案是**删除缓存**,而且必须按固定顺序删。

### 2.1 为什么不覆盖值

**第一,并发写会颠倒顺序。** 两个请求更新同一个键:A 把 `v2` 写进库,B 把 `v3` 写进库。如果写缓存的顺序反了,缓存里留下的是 `v2`。库是 `v3`,缓存是 `v2`,一直持续到 TTL。没有任何机制保证写缓存的顺序等于提交顺序,所以按值更新无论什么顺序都不安全。

**第二,缓存值很贵。** 如果商品详情是商品、库存、优惠券、评价数的组合,写路径就得把组合再算一遍;中途别的表变了,缓存里就是一个半新半旧的混合。删除不计算任何东西,下一次读用正常路径重建。

**第三,失败的结果不同。** 更新失败,旧值留到 TTL;更新成功也可能在竞争里输掉,留下错的值。删除失败,结果只是“下一次读多查一次库”。**多读一次,好过留着错值。**

### 2.2 为什么先写库、后删缓存

反过来,窗口会变宽。

- **先删缓存** → 那一刻进来的读未命中 → 从库里读到**还没提交的旧值**并回填缓存 → 写提交 → 缓存里是旧值。竞争窗口是“删除到提交”,也就是**整个事务**。300ms 的事务,就给了这300ms 内所有读把旧值放回去的机会。
- **先提交库再删缓存** → 剩下的竞争是“读在提交前取到旧值,而回填发生在删除之后”。窗口缩小到**一次读的响应时间**(几十毫秒)。

两种都不是100%。先写库留下的窄窗口,就是下一节要覆盖的。

```mermaid
sequenceDiagram
    participant R as 读请求A
    participant C as Redis
    participant D as DB
    participant W as 写请求B
    R->>C: GET product 100
    C-->>R: 未命中
    R->>D: SELECT product 100 (价格1000)
    W->>D: UPDATE product 100 (价格2000)
    D-->>W: 提交
    W->>C: DEL product 100
    R->>C: SET product 100 (价格1000)
    Note over C,D: 旧值又回到缓存,一直留到TTL
```

读请求 A 在提交前读到 `1000`,回填却发生在删除之后。即使先写库,这个窗口依然存在。

### 2.3 覆盖剩余竞争的四招

**① 把删除推迟到提交之后。** 在事务里删除,会让提交前的另一次读把旧值写进缓存。用 `@TransactionalEventListener(phase = AFTER_COMMIT)` 或 `TransactionSynchronization.afterCommit()`,在提交后才删;回滚时本来也不需要删。

**② 提交后再删一次(延迟双删)。** 第一次删除之后紧接着的读可能把旧值放回来,所以在略长于“一次读+一次回填”的延迟(通常几十到几百毫秒)之后再删一次。代价是多一次 `DEL`,用延迟队列或调度器就够。比延迟更慢的读仍会漏过,所以它是配合 TTL 的补充手段,不是替代。

**③ 把失效绑进事务(Outbox/CDC)。** 在同一个事务里写下失效事件,由独立消费者按顺序删除缓存。不会丢,可重试、可审计。对“失效是业务要求”的数据(权限、库存、价格),这是基准方案;服务一多,还能把“谁失效哪个缓存”收拢到一处。

**④ TTL 永远是上限。** 上面每一招都只是把窗口收窄。一旦某个 bug、故障或漏发的发布让失效丢了一次,最后一道防线就是 TTL。“失效很完美,所以 TTL 可以放长”是反的:**只给 TTL 能压短的数据加缓存,失效是为了把 TTL 拉长,而不是取代它。**

## 3. Spring Data Redis 4.0 —— 默认写入是异步的

以下基于 Spring Boot 4.0 / Spring Data Redis 4.0(2025-11-14 GA)。从 3.x 升上来的应用,有两处行为和以前不一样,而且都不显眼。

第一处是 `RedisCacheWriter` 的写入。**当 `RedisConnectionFactory` 实现了 `ReactiveRedisConnectionFactory` 时,默认的 `RedisCacheWriter` 会把 `put`、`evict`、`clear` 以异步(fire-and-forget)方式执行。** 默认驱动 `LettuceConnectionFactory` 实现了它,Redisson 的工厂也实现了;`JedisConnectionFactory` 没有。也就是说,**一行响应式代码都没写过的普通 Spring Boot 应用,升到 Boot 4 之后缓存写入也变成异步的。**

```mermaid
sequenceDiagram
    participant S as 业务线程
    participant W as RedisCacheWriter
    participant N as Lettuce事件循环
    participant C as Redis
    S->>W: cache.put(key, value)
    W->>N: store(...) 返回 CompletableFuture
    W-->>S: 立即返回 (Redis里还没有)
    S->>C: 立刻再读同一个键
    C-->>S: null (未命中,再查库)
    N->>C: SET key value
```

代码上 `put` 是这样分岔的。

```java
// DefaultRedisCacheWriter (4.0) 摘要
if (writeAsynchronously()) {
    asyncCacheWriter.store(name, key, value, ttl).thenRun(() -> statistics.incPuts(name));
} else {
    execute(name, connection -> { doPut(connection, name, key, value, ttl); return "OK"; });
}
```

异步分支**没有错误处理**。它只用 `thenRun` 累加统计,所以 Redis 拒绝或连接断开时,调用方拿不到异常,日志也不会留下。

实战中会咬人的三种场景。

- **缓存预热批处理。** 一个短命批处理填好缓存就退出,上下文关闭时 Lettuce 事件循环停掉,还在路上的写入被丢掉。随后主应用从全部未命中开始。复现时有时无,很难查(spring-data-redis #3348 讲的正是这个案例)。
- **写完立刻读同一个键。** “失效后马上回填”的代码就是 `put` 之后 `get`,读到的却是还没落地的未命中,于是又多打一次库。本来要减掉的负载反而增加了。
- **删除后立刻读。** 失效还没到,旧值会短暂被返回。窗口很短,但对“绝不能看到旧值”的数据直接出局。

需要更强一致的缓存,就自己构造 writer。

```java
@Bean
RedisCacheManagerBuilderCustomizer immediateCacheWrites(RedisConnectionFactory connectionFactory) {
    return builder -> builder.cacheWriter(
            RedisCacheWriter.create(connectionFactory,
                    configurer -> configurer.immediateWrites()));
}
```

`evictIfPresent` 和 `invalidate` 无论配置如何都是**同步**的。如果只需要失效立即生效,用缓存 API 的这两个方法更直接:`Cache.evictIfPresent(key)` 保证“现在就没了”,`Cache.invalidate()` 同步清空整个缓存。

有一点要注意。官方文档明确说明:**在响应式驱动下,`immediateWrites()` 会带来阻塞。** 如果在响应式管道里用缓存,立即写入可能堵住事件循环,所以响应式路径和阻塞路径最好用不同的缓存管理器。

顺带确认一下 Boot 的默认序列化。自动配置的 `RedisCacheConfiguration` 用 `JdkSerializationRedisSerializer` 序列化值:类必须 `Serializable`,负载大,而且跨 Java 版本、类结构变更都很脆。4.0 新增了基于 Jackson 3 的 `GenericJacksonJsonRedisSerializer`,并把 `GenericJackson2JsonRedisSerializer`、`Jackson2JsonRedisSerializer` 标记为 4.0 弃用(forRemoval)。缓存值用 JSON,对观测和迁移都更友好。

## 4. 为什么 `@Cacheable(sync = true)` 什么都不做

第二个陷阱。`sync = true` 承诺“同一键的并发未命中合并成一次加载”。问题是:**这个承诺要由缓存实现来兑现。**

Spring 在 `sync = true` 时通过 `Cache.get(key, Callable)` 把加载交出去。Redis 侧是 `RedisCacheWriter.get(name, key, valueLoader, ttl, ...)`,而它加锁的条件只有一个:**writer 处于加锁模式。**

Boot 自动配置的缓存管理器由 `RedisCacheManager.builder(connectionFactory)` 构建,而这个 builder 用的是 `RedisCacheWriter.nonLockingRedisCacheWriter(connectionFactory)`。也就是说,**在默认配置下,`sync = true` 对 Redis 毫无意义。** 同一个键并发100次未命中,就打100次库。相信了 `sync = true` 的代码,恰好暴露在它本想防的击穿面前。

打开加锁之后会怎样,更重要。

```java
RedisCacheWriter writer = RedisCacheWriter.create(connectionFactory,
        configurer -> configurer.enableLocking(lock -> lock.sleepTime(Duration.ofMillis(10))));
```

锁键由 `createCacheLockKey(name)` 生成,值是 **`缓存名 + "~lock"`** —— 不是按键,而是**按缓存名**。再加上三点。

- **默认轮询是50ms。** 没抢到锁的线程每50ms查一次(`sleepTime` 不设时,`enable` 会填成50ms)。
- **锁 TTL 默认是 `TtlFunction.persistent()`,也就是不过期。** 持有锁的进程一死,这个缓存的锁就永久留着。
- **锁存在期间,该缓存的所有操作都在等。** `execute()` 每次操作前都会调用 `checkAndPotentiallyWaitUntilUnlocked(name)`,所以一个键在重算时,同一缓存名下**别的键的读写**也在等。

一个商品缓存里有一百万条,其中一个热门商品过期,那么重算结束前,其他商品的查询也在等同一把锁。并发被一个缓存名串行化了。

所以实战里这样切分。

- **按延迟特征和刷新周期拆分缓存名。** `product:detail` 和 `product:stock` 用不同名字。共用一个名字,就共用了锁。
- **要用锁就必须给 TTL。** 用 `lockTimeout` 设一个略长于最慢重算的 TTL(例如 p99 重算3秒 → 锁 TTL 10秒),否则一次进程崩溃就变成这个缓存永久停顿。
- **热门键保护不要交给 `sync = true`。** 按键合并属于应用层 Single-Flight(第6节)或按键的分布式锁。`sync = true` 是按缓存名加锁,为了保护一个热门键,很容易把整个缓存停住。

## 5. 缓存三大故障 —— 穿透、击穿、雪崩

名字相近,经常被混用;原因不同,防护也不同。

| 故障 | 何时 | 症状 | 第一道防线 |
|---|---|---|---|
| **穿透** | 反复查询**不存在**的键 | 每次都打库,缓存形同虚设 | 参数校验、短 TTL 的 null 缓存、量大时用布隆过滤器 |
| **击穿** | **热门键**过期的瞬间并发未命中 | 数据库瞬间尖峰,超时连锁 | Single-Flight、拿到锁后重查、XFetch 提前重算 |
| **雪崩** | **大批键**同时过期,或 Redis 本身故障 | 缓存整体失效,数据库过载 | TTL 抖动、L1+L2 两级缓存、熔断与降级 |

下面是把这些全部放进读路径的样子:越靠上越便宜,越往下越昂贵。

```mermaid
flowchart TB
  R["请求"] --> L1{"L1 Caffeine 命中?"}
  L1 -->|命中| RET["返回结果"]
  L1 -->|未命中| SF{"同一键正在加载?"}
  SF -->|是| WAIT["等待进行中的Future"]
  WAIT --> RET
  SF -->|否| LEAD["putIfAbsent 注册为leader"]
  LEAD --> L2{"L2 Redis 命中?"}
  L2 -->|命中| FILL["回填L1并返回"]
  FILL --> RET
  L2 -->|未命中| XF{"XFetch 提前重算<br/>或拿到分布式锁?"}
  XF -->|拿到| DB["查询数据库"]
  XF -->|没拿到| FB["上一次的值或短暂等待"]
  FB --> RET
  DB --> PUT["带TTL抖动写入L2,再写L1"]
  PUT --> RET
```

### 5.1 穿透 —— 一直在问不存在的值

用不存在的 ID 请求,缓存永远未命中,未命中就一直落到库上。带恶意就是每秒几千次。防护分三层。

- **参数校验。** 先卡格式和范围。本该是 `long` 的 ID 来了字符串,或者0、负数,没有任何理由走到库。
- **null 也短暂缓存。** 把“不存在”缓存30到60秒,一万个相同请求就只打一次库。如果这条数据将来可能出现,TTL 要短。Spring Boot 的 `spring.cache.redis.cache-null-values` 默认是 `true`,null 本来就会被缓存——功能是开着的,要做的是决定 TTL。
- **量大时用布隆过滤器。** 把可能存在的键放在内存里,在库前面挡掉“肯定不存在”的请求。允许误判为不存在,不允许漏判。删除困难,所以要定重建周期,只在键空间上百万时才用。

### 5.2 击穿 —— 一个热门键过期

流量集中的键一过期,那一瞬间的所有请求同时未命中,把同一条查询同时打出去。1000 QPS 的键,重算1秒就是1000条相同查询。库变慢,未命中变长,未命中变长又堆更多查询。

防护就一句话:同一个键允许多少次重算。单 JVM 内是第6节的 Single-Flight;多实例则是第7节的 XFetch 或分布式锁。

### 5.3 雪崩 —— 一起过期

同一时刻填充的键,在同一时刻过期。发布后跑一次预热,几十万个键会在同一秒消失。Redis 节点挂掉的结果一样:缓存整个空了,所有请求涌向库。

把 TTL 打散,并在缓存不在时保护数据库。

```java
Duration ttlWithJitter(Duration base) {
    long baseMillis = base.toMillis();
    long jitter = (long) (baseMillis * 0.1 * ThreadLocalRandom.current().nextDouble());
    return Duration.ofMillis(baseMillis + jitter);   // 在10%范围内打散
}
```

只靠抖动挡不住 Redis 故障,所以配上两级缓存和降级。

- **L1(Caffeine)+ L2(Redis)。** L1 在各实例的堆里,几十微秒返回;Redis 挂了 L1 还在。失效用 Redis Pub/Sub 清掉各实例的 L1。
- **Pub/Sub 会丢消息。** 订阅断开期间发布的消息就没了。所以 L1 自己也要有短 TTL(比如1到5秒),把 Pub/Sub 当作缩短延迟的手段,而不是保证。
- **给降级加并发限制。** Redis 挂掉时全部请求涌向库,就是第二次事故。给缓存调用加熔断,降级路径也要有 bulkhead(并发上限)和短超时。降级最好是“上一次的值”“空值”这种廉价结束的方式。

### 5.4 锁和会话不要放在缓存实例上

在 `maxmemory-policy` 为 `allkeys-lru` 的实例上放锁键或会话,内存一满**锁就消失,互斥被破坏,用户被登出**。缓存只放可丢弃的数据;锁、会话、队列放到 `noeviction` 的实例或独立实例。Redis Cluster 不能选 database 编号,逻辑库分离也不管用——必须拆实例。

## 6. 击穿防护之一 —— 在 JVM 内合并(Single-Flight)

在一个实例内把同一个键的重算合并成一个,最便宜的办法就是 `ConcurrentHashMap`。不需要库,也不需要锁服务。

```java
@Component
public class SingleFlight {

    private final ConcurrentHashMap<String, CompletableFuture<Object>> inFlight = new ConcurrentHashMap<>();

    @SuppressWarnings("unchecked")
    public <T> T get(String key, Supplier<T> loader) {
        CompletableFuture<Object> mine = new CompletableFuture<>();
        CompletableFuture<Object> running = inFlight.putIfAbsent(key, mine);

        if (running != null) {
            return (T) running.join();          // 共享leader算出的值
        }
        try {
            T value = loader.get();
            mine.complete(value);
            return value;
        } catch (RuntimeException e) {
            mine.completeExceptionally(e);       // 把失败也传给等待者
            throw e;
        } finally {
            inFlight.remove(key, mine);          // 只删自己的那一项
        }
    }
}
```

四个要点。

- **用 `putIfAbsent` 的返回值决定 leader。** 只有 leader 调用 loader,其余等 Future。不要用 `computeIfAbsent`:loader 会在 map 的锁里执行,把无关的键也堵住。
- **`remove` 一定用双参数。** `remove(key)` 可能删掉别的线程刚注册的项;`remove(key, mine)` 只在值还是自己时才删。
- **失败也要传播。** 没有 `completeExceptionally`,等待者会永远等下去。`join()` 抛出的 `CompletionException` 要拆出原因再抛。
- **等待要有上限。** 用 `get(timeout)` 而不是 `join()`,超时就直接查库或返回降级值。否则 leader 卡在慢库上,等待者一起被拖住。

多实例部署时,这个结构在每台机器上各跑一份:10个实例仍然可能有10个并发查询。要继续降,就需要实例之间的协调。

```java
String lockKey = "lock:product:" + id;
String token = UUID.randomUUID().toString();

if (redis.opsForValue().setIfAbsent(lockKey, token, Duration.ofSeconds(10))) {  // SET NX PX
    try {
        Product cached = readCache(key);
        if (cached != null) {
            return cached;                       // 拿到锁后再查一次
        }
        Product product = repository.findById(id).orElseThrow(() -> new NotFoundException(id));
        writeCache(key, product);
        return product;
    } finally {
        redis.execute(deleteIfValueMatches, List.of(lockKey), token);  // 值还是自己时才DEL
    }
}
return readCacheOrFallback(key);
```

两个核心点。**拿到锁后要再查一次缓存**,因为等待期间别的实例可能已经填好了。**释放必须是“先比后删”**,否则自己的锁 TTL 过期、别人拿到锁之后,盲目 `DEL` 会破坏互斥。比后删过去要写 Lua,从 Redis 8.4 起一行 `DELEX key IFEQ token` 就行(第8节)。

另外,让所有没抢到锁的请求都干等本身也是负载。把获取锁的超时设短(几十毫秒),失败就返回上一次的值(如果允许旧值)或短暂等待。

## 7. 击穿防护之二 —— 概率式提前过期(XFetch)

分布式锁很精确,但很贵:加锁解锁多两次往返,拿到锁的那个慢了,其他都得等。另一种思路是**在过期之前,按概率提前回填**。

XFetch 是 Vattani 等人在 VLDB 2015 上整理的方法。把值连同“重算耗时(δ)”和“过期时刻”一起存,每次读时判断:

```
now − δ × β × ln(rand()) ≥ expiry
```

`rand()` 是 (0, 1) 上的随机数,所以 `ln(rand())` 为负,`−δ × β × ln(rand())` 永远是正数,表示一段“提前量”。越接近过期,条件为真的概率越高;重算越慢的键,回填得越早。β 默认1,调大就更早重算。

```java
private static final double BETA = 1.0;

record Entry<T>(T value, long computeMillis, long expiresAtMillis) {}

public <T> T get(String key, Duration ttl, Supplier<T> loader) {
    Entry<T> entry = read(key);                       // 一起读值、δ、过期时刻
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

论文的结论有意思:采用指数分布时,以一次重算时间为单位,**参与重算的进程数降到常数级(λ=1 时约2.4)**,而提前过期的幅度只有 `log n`。均匀分布(Perl CHI 的做法)要把击穿降到 √n,就得提前 √n 过期,对一天重算一次的键根本不可用。

实战有三点。

- **要存 δ。** 不知道重算耗时只能写死,写小了几乎不会触发提前重算。把 δ 和值放在一起,波动大就用最近 n 次的均值。
- **提前重算不保证“同时只有一个”。** 它只是概率上减少。一致性要求高的数据要和锁一起用。
- **β 调大会牺牲新鲜度。** 值会比 TTL 更早被替换,流量降下来,但会返回比 TTL 更旧的值。如果 TTL 就是契约,β 留在1附近。

## 8. Redis 8.4 —— 对缓存运维直接有用的变化

Redis 8.4 于 2025-11-18 GA。从运维缓存的角度,有四样东西值得知道。

**`MSETEX` —— 多键与 TTL 一次写完。** `MSETEX numkeys key value [key value ...] [NX | XX] [EX | PX | EXAT | PXAT | KEEPTTL]`。以前要管道发 `MSET` + `EXPIRE`,或者写 Lua;现在一条命令原子完成。给列表页背后的多个缓存设置同样的 TTL 时,不会因为部分成功而让 TTL 参差。加上 `NX`/`XX`,还能让服务端执行“只要有一个存在就全都不写”这类规则。

**`SET` 的 CAS 扩展与 `DELEX`。** `SET key value IFEQ old` 只在值等于 `old` 时写入;还有 `IFNE`,以及按哈希比较的 `IFDEQ`/`IFDNE`。`DELEX key IFEQ token` 只在值匹配时删除。第6节的解锁 Lua 变成一行,乐观并发控制(读 → 改 → 没被改过再写)也不用脚本了。哈希用 `XXH3`,`DIGEST key` 让服务端算摘要,客户端不必拿着大值。

**I/O 多线程吞吐提升。** 按发布说明,缓存型负载(10% `SET`、90% `GET`、4核)吞吐提升30%以上。命令执行仍是单线程,所以大 key 和 `KEYS`、`SMEMBERS` 这类 O(N) 命令的成本不变。想拿到收益,先把单条命令的大小降下来。

整理成运维清单是这样。

- **定下键命名规则。** `{服务}:{实体}:{版本}:{id}`,带版本,发布时能切换缓存代际。
- **不要造大 key。** 值超过100KB,或集合元素上万,序列化、网络、删除延迟都会膨胀。大列表要么拆,要么不缓存。
- **`maxmemory-policy` 按数据性质设。** 缓存用 `allkeys-lru`(或 `allkeys-lfu`),锁、会话、队列放在 `noeviction` 实例。
- **命中率和未命中成本一起看。** 命中率90%,剩下10%如果全是昂贵的查询,库照样会死。按缓存名看命中率(`RedisCacheStatistics`)和库延迟一起看。
- **让失效失败可见。** 第3节的异步写入会吞掉失败,所以要对比删除请求数和实际键数量的减少,或者收集 `evictIfPresent` 的返回值。

## 9. 收尾 —— 按顺序决定

写代码之前,有五件事要先定。

1. **先定“可以旧多久”。** 那个时间就是 TTL,要把 TTL 拉长才去把失效做细(不是反过来)。
2. **写路径**统一成“提交后删缓存”,删除放在提交之后。要更窄就加延迟双删或 Outbox。
3. **读路径**分层加防护:参数校验 → null 缓存 → Single-Flight →(必要时)分布式锁或 XFetch → 数据库。
4. **确认 Spring Data Redis 4.0 的默认值。** 异步写入会出问题的缓存配 `immediateWrites()`;`sync = true` 在默认配置下无效,设计时就按这个前提。
5. **设计缓存挂掉的那一天。** TTL 抖动、L1 缓存、熔断与降级,还有锁与会话的实例隔离。

缓存是性能工具,同时也是**把“系统可以错多久”写进系统的一份文档**。把 TTL 和失效规则写进设计文档而不只是代码里,半年后第一次碰这份数据的人,也知道什么可以信。
