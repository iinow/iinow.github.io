---
layout: post
title: "分布式锁实战设计 — Redis SET NX、Redisson Watchdog 与 Fencing Token"
summary: "分布式锁不是万能药。能用条件 UPDATE 或唯一约束解决的事就交给数据库，只对真正需要加锁的地方加锁。本文按实战顺序整理了 PostgreSQL 悲观锁、乐观锁与咨询锁，Redis SET NX PX 与带令牌校验的释放(Redis 8.4 的 DELEX IFEQ、Lua)，30 秒租约每 10 秒续期的 Redisson Watchdog 与 @Transactional 顺序陷阱，以及 Redlock 之争与 Fencing Token。"
image: /img/og/distributed-lock-design-zh.png
image_alt: "分布式锁实战设计 — Redis SET NX、Redisson Watchdog 与 Fencing Token"
category: 开发
lang: zh
ref: distributed-lock-design
permalink: /zh/posts/distributed-lock-design/
---

<dl class="facts">
  <div><dt>对比方案</dt><dd>6<small>种</small></dd></div>
  <div><dt>Watchdog</dt><dd>30<small>秒 · 10 秒续期</small></dd></div>
  <div><dt>获取命令</dt><dd>1<small>条 SET NX PX</small></dd></div>
  <div><dt>Fencing</dt><dd>单调<small>递增令牌</small></dd></div>
</dl>

## “只剩一件库存，却付了两笔订单”

凌晨收到告警：只有一件库存的商品收到了两笔支付。代码里确实有锁。有 `synchronized`，也有 `@Transactional`。服务器有两台。

分布式锁的讨论大多从这里开始，但实际事故的原因往往不是锁本身，而是从没定义清楚：锁加在**哪里**，又打算用它保证**什么**。

设计锁之前只需要决定一件事：**这把锁失败时，你失去的是什么。**

- **为了效率的锁** —— 同一件事做两遍，成本就翻一倍。邮件发了两封，报表批处理跑了两遍，外部 API 被调了两次。锁偶尔失败，数据不会坏，损失是成本和用户体验。
- **为了正确性的锁** —— 锁失败，余额就错，库存变成负数，数据消失。这里“几乎总是正确”的锁毫无意义，错一次就完了。

这个区分是本文的骨架。目的是效率，就用最轻的锁并接受偶发失败；目的是正确性，光有锁不够，还需要一个**在锁过期后拒绝迟到请求**的机制。那个机制就是 Fencing Token。

## 1. 先问一句 —— 这件事真的需要锁吗

加分布式锁之前，先看看这段临界区能不能变成**一条数据库语句**。能变成一条语句，就不需要锁。它比锁更简单、更快、也更正确。

```sql
-- 扣减库存: 把条件放进 WHERE，判断和写入就成一个原子操作
UPDATE product
   SET stock = stock - 1
 WHERE id = 42
   AND stock >= 1;
-- 影响行数为 0 就是“没有库存” — 应用完全没有理由持锁
```

```sql
-- 拦截重复请求: 唯一约束本身就是锁
INSERT INTO payment (idempotency_key, order_id, amount)
VALUES ('01J...', 1001, 29000)
ON CONFLICT (idempotency_key) DO NOTHING;
```

读、判断、写这三步放在应用里做，中间就出现空隙。用条件 `UPDATE`、`ON CONFLICT`、唯一约束、序列、`SELECT ... FOR UPDATE` 让数据库替你把这个空隙堵上。

```mermaid
flowchart TB
  A["发现临界区"] --> B{"能用一条<br/>数据库语句表达吗"}
  B -->|"能"| C["条件 UPDATE<br/>ON CONFLICT DO NOTHING<br/>唯一约束"]
  C --> C1["不需要锁 - 最简单也最快"]
  B -->|"不能"| D{"临界区是否在<br/>同一个事务内"}
  D -->|"是"| E["悲观锁 FOR UPDATE<br/>乐观锁 version<br/>PG 咨询锁"]
  D -->|"不是"| F{"外部调用、批处理<br/>或跨多个资源"}
  F -->|"是"| G["分布式锁候选<br/>单实例 Redis 加令牌<br/>Redisson Watchdog"]
  G --> H{"失败时数据<br/>会坏吗"}
  H -->|"只为效率"| I["尽力而为的锁<br/>记录失败并重试"]
  H -->|"为了正确性"| J["锁加 Fencing Token<br/>存储侧校验令牌"]
  E --> K["检查事务边界<br/>与连接池"]
  I --> K
  J --> K
```

真正需要锁的情况大致有三种。

1. **事务之外的临界区** —— 外部支付 API 只能调一次，邮件不能重复发送，批任务不能在两个节点上同时跑。数据库事务包不住跨网络的 API 调用。
2. **跨多张表、多个资源的串行化** —— 同时处理订单、库存、优惠券三张表，还要锁住“处理这笔订单”这个逻辑单元。
3. **保护数据库以外的东西** —— 文件、对象存储路径、调度任务。

不属于这三种却加了锁，剩下的只有维护锁的成本和锁出错时的故障。

## 2. 在数据库里解决 —— 悲观锁、乐观锁、咨询锁

### 2.1 悲观锁 —— `FOR UPDATE`

读到行的瞬间就锁住。瞄准同一行的其他事务只能等。

```sql
BEGIN;
SELECT id, stock FROM product WHERE id = 42 FOR UPDATE;
UPDATE product SET stock = stock - 1 WHERE id = 42;
COMMIT;
```

等待就是故障的传导。连接池只有 10 条，如果 10 条全卡在等锁上，那一刻服务等于挂了。所以实战中总是搭配三件套。

- **`NOWAIT`** —— 已被锁就立即失败。适合告诉用户“稍后再试”，或者绕到别的路径。
- **`FOR UPDATE SKIP LOCKED`** —— 跳过被锁的行，取下一行。队列、发件箱、批处理 worker 让多个 worker 分摊同一张表时的标准做法。
- **`statement_timeout`** —— 切断无限等待。单独设置 `lock_timeout` 可以只掐断等锁的时间。

```sql
-- 多个 worker 分摊同一个队列
SELECT id FROM outbox
 WHERE published_at IS NULL
 ORDER BY id
   FOR UPDATE SKIP LOCKED
 LIMIT 50;
```

### 2.2 乐观锁 —— `version` 列

不等待，而是检测冲突。写入时的版本必须与读取时一致才生效。

```sql
UPDATE product
   SET stock = stock - 1, version = version + 1
 WHERE id = 42 AND version = 7;
```

影响行数为 0，说明这期间有人先改了。冲突率低、重试便宜的操作(改设置、改资料)用这种方式开销最小。反过来，热点计数器会变成重试风暴。

### 2.3 PostgreSQL 咨询锁

锁的不是行，而是**一个数字键**。不需要建行，也能用于与事务无关的临界区。

```sql
-- 事务结束时自动释放(推荐)
SELECT pg_try_advisory_xact_lock(842001337);

-- 保持到会话结束(小心)
SELECT pg_try_advisory_lock(842001337);
```

生产事故常出在这里。

- **会话级锁泄漏** —— `pg_try_advisory_lock` 会一直持有到 `UNLOCK` 或会话结束。把连接还给连接池(HikariCP)并不会释放它。下一个请求继承了它从未拿过的锁，而一个忘了 `unlock` 的请求就制造出永久锁。**PgBouncer 的 transaction pooling** 下更危险，因为事务比会话短得多。默认请使用事务结束即释放的 `pg_try_advisory_xact_lock`。
- **共享内存池** —— 咨询锁使用由 `max_locks_per_transaction`(默认 64)决定的共享锁表。一次拿很多锁的代码会撞上 `out of shared memory`。答案不是去数锁的数量，而是减少长时间持锁的事务。
- **64 位键冲突** —— `bigint` 的哈希空间很大但不是无限。应用传 `hash(orderId)`，两笔无关的订单可能拿到同一个键而互相阻塞。冲突不会弄坏数据，只会造成**多余的等待**。重要的键请用表 ID 加序列自行拼装，或用接收两个 `int` 的形式(`pg_try_advisory_xact_lock(classid, objid)`)划分命名空间。

## 3. Redis 单实例 —— `SET NX PX` 解决了什么，又没解决什么

如果临界区在数据库之外，Redis 是最常见的选择。标准做法是一条命令。

```bash
SET lock:order:123 <random-token> NX PX 30000
```

- **`NX`** —— 只在键不存在时写入。已存在则返回 `nil`，那就是“获取失败”。
- **`PX 30000`** —— 30 秒后自动释放。进程挂了，锁也不会永远留着。
- **单条命令** —— 先 `SETNX` 再 `EXPIRE`，中间进程挂掉就会留下没有 TTL 的锁。`SET ... NX PX` 把这两步合成原子操作。

而 **`<random-token>`** 才是重点。为什么需要这个值，在释放那一步就显现出来。

### 3.1 释放的陷阱 —— 为什么 `DEL` 是错的

```bash
DEL lock:order:123        # 不要这样写
```

客户端 A 拿到锁，工作超过 30 秒。TTL 到期锁消失，客户端 B 拿到了同一个键。现在 A 干完活调用 `DEL`，删掉的是 B 的锁。B 还在工作，C 就进来了。

```mermaid
sequenceDiagram
  participant A as 客户端 A
  participant R as Redis
  participant B as 客户端 B
  participant C as 客户端 C
  A->>R: SET lock:order:123 token-A NX PX 30000
  R-->>A: OK
  Note over A: 外部 API 响应慢，超过 30 秒
  R-->>R: TTL 到期 - 键被自动删除
  B->>R: SET lock:order:123 token-B NX PX 30000
  R-->>B: OK
  A->>R: DEL lock:order:123
  Note over R: A 删掉了 B 的锁
  C->>R: SET lock:order:123 token-C NX PX 30000
  R-->>C: OK
  Note over B,C: B 和 C 同时处于临界区
```

解决办法是“只删自己的值”。读和删必须原子，所以用 Lua 包起来。

```lua
-- KEYS[1] = lock key, ARGV[1] = 自己的令牌
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
```

从 Redis 8.4(2025-11-18 GA)起，一条命令就能完成。

```bash
DELEX lock:order:123 IFEQ <random-token>
# 删除返回 1，不存在或值不同返回 0
```

`DELEX` 接受 `IFEQ`/`IFNE`(比较值)和 `IFDEQ`/`IFDNE`(比较 XXH3 摘要)，其中 `IFEQ` 是 O(1)。8.4 之前 Lua 仍是标准做法。无论哪种，本质都是**比较与删除在一步完成**。

### 3.2 剩下的限制 —— 复制延迟与故障切换

Redis 锁真正的弱点不在释放，而在**获取之后的瞬间**。`SET NX PX` 只写主节点，复制是异步的。

1. 主节点接受锁并向客户端 A 返回 OK。
2. A 开始工作。
3. 主节点宕机，从节点还没收到这把锁。
4. 从节点被提升，客户端 B 拿到同一个键。

这一刻 A 和 B 在同时干活。Redis 文档写明了这一点，Kleppmann 指的也是同一处。**单实例 Redis 锁对效率够用，对正确性不够。** 需要正确性时，就要本文最后一节的 Fencing Token。

## 4. Redisson —— 等待队列、Watchdog，以及 `@Transactional` 顺序陷阱

只用 `SET NX`，等待、重试、续期都得自己写。Redisson 用 `RLock` 把这些包起来。最新版本是 4.8.0(Maven Central，2026 年 10 月)。

```java
RLock lock = redisson.getLock("lock:order:" + orderId);
boolean acquired = lock.tryLock(3, TimeUnit.SECONDS);   // 最多等 3 秒，不传 leaseTime
if (!acquired) {
    throw new IllegalStateException("该订单正在处理中，请稍后再试。");
}
try {
    processOrder(orderId);
} finally {
    lock.unlock();      // 必须写在 finally，只有持锁线程能释放
}
```

### 4.1 等待方式 —— Pub/Sub，而不是自旋

自己实现通常是在 `while` 里重试 `SET NX`。100 个等待者就是每秒几百条无用命令打到 Redis。Redisson 的 `RLock` 在锁释放时向频道发通知，等待者收到通知再醒来。与其调重试间隔，不如设定**等待时间上限**。

### 4.2 Watchdog —— 一个参数打开，也一个参数关闭

`RLock` 里最容易搞错的地方。

```java
lock.tryLock(3, TimeUnit.SECONDS);            // 没有 leaseTime → Watchdog 开启
lock.tryLock(3, 10, TimeUnit.SECONDS);        // 指定 leaseTime 10 秒 → Watchdog 关闭
lock.lock(10, TimeUnit.SECONDS);              // 同样是 Watchdog 关闭
```

- **不传 leaseTime**，Watchdog 就活着。默认 `lockWatchdogTimeout` 是 30 秒，每隔其三分之一即 **10 秒**续期一次。工作跑 5 分钟锁也还在。代价是客户端崩溃后锁最多残留 30 秒。
- **显式传 leaseTime**，Watchdog 就停了。10 秒的锁遇上 11 秒的任务就原地过期，别的节点就进来了。“10 秒应该够”几乎总是错的。外部 API 超时、GC、连接池等待一叠加，10 秒转瞬即逝。

所以默认应该是**不传 leaseTime**。如果确实需要短租约(为了缩短崩溃后的恢复时间)，就用代码强制工作上限，并且正确性重要时同时加上 Fencing Token。

Watchdog 也不是万能的。2024 年的 Redisson issue #5698 报告了续期间歇性漏发导致锁被提前释放的情况，后来修复了。**依赖续期的锁，必须按“续期可能失败”来设计。**

### 4.3 锁在 `@Transactional` 内部就释放了

这是 Spring 里最安静也最致命的陷阱。

```java
@DistributedLock(key = "'order:' + #orderId")   // AOP
@Transactional
public void process(Long orderId) { ... }
```

两个 AOP 叠加时，执行顺序由**代理链中谁在外层**决定。如果锁 AOP 在事务内层，就变成这样。

```text
获取锁 → 开始事务 → 业务逻辑 → 释放锁 → 提交
                                    ↑
                          另一个线程在这里进来了
```

释放锁的那一刻还没提交。下一个线程拿到锁，**读到尚未提交的数据**，又看到库存是 1，再次扣减。更新丢失直接穿过了锁。

```mermaid
flowchart TB
  subgraph W["错误顺序 - 锁 AOP 在事务内层"]
    direction LR
    W1["开始事务"] --> W2["获取锁"]
    W2 --> W3["业务逻辑"]
    W3 --> W4["释放锁"]
    W4 --> W5["提交"]
    W4 -.->|"提交前另一线程进入"| W5
  end
  subgraph R["正确顺序 - 锁在事务外层"]
    direction LR
    R1["获取锁"] --> R2["开始事务"]
    R2 --> R3["业务逻辑"]
    R3 --> R4["提交"]
    R4 --> R5["释放锁"]
  end
  W5 --> R1
```

两个解决办法。

**第一，把锁 AOP 的顺序提到事务之外。** Spring 事务通知器默认顺序是 `Ordered.LOWEST_PRECEDENCE`。值**越小越在外层**，所以给锁切面一个更小的 `@Order`，锁就会先加后放。

```java
@Aspect
@Order(Ordered.HIGHEST_PRECEDENCE)   // 在事务通知器之外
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
            throw new IllegalStateException("正在处理中: " + key);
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

**第二，在锁内部自己开事务边界。** 不依赖切面顺序，意图就直接留在代码里。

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
            throw new IllegalStateException("正在处理中: " + orderId);
        }
        try {
            tx.executeWithoutResult(status -> {
                Order order = orders.findForUpdate(orderId);
                order.confirm();
            });                       // 在这里提交
        } finally {
            lock.unlock();            // 提交之后释放
        }
    }
}
```

还有一个注意点。`@Order(HIGHEST_PRECEDENCE)` 会让锁**排到安全与事务之前**。对于应该在加锁前就因认证失败而返回的路径，根本没必要拿锁。这时可以取 `@Order(Ordered.HIGHEST_PRECEDENCE + 100)` 这样位于认证切面与事务通知器之间的值。一旦定了数值，就用测试把顺序钉住 —— 这个顺序在代码评审里是看不见的。

## 5. Redlock 与 Fencing Token —— 锁不保证的事

### 5.1 Redlock 想补的洞

Redlock 是为了补上单实例 Redis 的故障切换漏洞而出现的。

1. 准备**五台**独立的 Redis 主节点。
2. 在每台上用同一个键尝试 `SET NX PX`。
3. **过半数(三台及以上)** 成功，且耗时小于 TTL，才算获取成功。
4. 有效时间按 `TTL - 已耗时 - 时钟漂移` 收窄。

只要不是多台同时宕机，一台挂掉还剩多数派，锁就能维持。问题出在**停顿**。

### 5.2 Kleppmann 的反驳 —— 假设时间的锁

Martin Kleppmann 在 2016 年的文章里指出，Redlock 的安全性假设了**同步系统模型**：网络延迟有上界、进程停顿有上界、时钟误差有上界。这些界一旦被打破，锁就会悄悄坏掉。

最现实的场景是 GC。

1. 客户端 1 拿到锁，得到令牌 33。
2. Stop-the-world GC 停了 40 秒。
3. 期间租约过期，客户端 2 以令牌 34 拿到锁。
4. 客户端 2 写入存储。
5. GC 回来的客户端 1 仍以为自己持锁，写入存储。

最后一次写入覆盖了别人的结果。请求“迟到”在网络上也一样会发生。无论锁服务多精确，都存在**客户端不知道自己已经丢锁的时间**。

antirez 也有反驳：依靠值比较(`SET IFEQ`)与存储的线性一致性，多数场景够用。这场争论的实战结论很简单：**别指望仅靠锁保证正确性，让存储做最终裁判。**

### 5.3 Fencing Token —— 让存储记住顺序

Fencing Token 是锁服务发放的**单调递增数字**，每获取一次就 33、34、35 往上走。每次写入都带上它，存储则**拒绝令牌小于它已见过的最大值的请求**。

```mermaid
sequenceDiagram
  participant C1 as 客户端 1
  participant L as 锁服务
  participant C2 as 客户端 2
  participant S as 存储
  C1->>L: 请求获取锁
  L-->>C1: 允许 - 令牌 33
  Note over C1: Stop-the-world GC 40 秒
  Note over L: 租约过期
  C2->>L: 请求获取锁
  L-->>C2: 允许 - 令牌 34
  C2->>S: 写入 - fencing_token 34
  S-->>C2: 生效 - 最后令牌 34
  C1->>S: 写入 - fencing_token 33
  S-->>C1: 拒绝 - 令牌倒退了
```

存储侧的实现就是一条语句。

```sql
UPDATE account
   SET balance = balance - 1000,
       last_fencing_token = 34
 WHERE id = 7
   AND last_fencing_token < 34;
-- 影响行数为 0，说明这是迟到的旧持有者请求
```

如果存储是 Redis，可以用 `SET` 的 `IFEQ` 或 Lua 比较实现同样的原理。用 ZooKeeper 时 `zxid` 或 znode 版本就是令牌，用 etcd 时 `revision` 就是令牌。**锁服务发不出令牌，这把锁就不能用于正确性。** Kleppmann 批评 Redlock 的核心也在这里 —— 它用的是随机值，而随机值没有顺序。

分工大致如下。

| 机制 | 能防住 | 防不住 |
|---|---|---|
| 单实例 Redis 锁 | 并发执行造成的重复工作 | 复制延迟、故障切换、租约过期后的迟到写入 |
| Redlock | 单台 Redis 故障时的重复执行 | 进程停顿、时钟跳变、网络延迟 |
| Fencing Token | 过期后迟到的写入 | 不校验令牌的存储 |
| DB 条件 UPDATE | 同一行上的竞争本身 | 跨行、跨外部调用的临界区 |

## 6. 实战选择指南

| 场景 | 推荐做法 | 原因 |
|---|---|---|
| 扣一件库存、点赞计数 | DB 条件 `UPDATE` 加影响行数检查 | 判断与写入一条语句，锁维护成本为零 |
| 拦截重复请求 | 唯一约束 / `ON CONFLICT DO NOTHING` | 约束本身就是锁，且永久有效 |
| 修改设置、个人资料 | 乐观锁(`version`)加短暂重试 | 冲突少，重试便宜 |
| 队列、发件箱 worker | `FOR UPDATE SKIP LOCKED` | 多个 worker 无需等待即可分摊 |
| 同一事务内多表串行化 | `pg_try_advisory_xact_lock` | 事务结束自动释放，连接池安全 |
| 外部 API 只调一次、批任务只跑一次 | 单实例 Redis `SET NX PX` 加令牌校验释放 | 临界区短，失败也不会弄坏数据 |
| 同一任务跑得久且重复成本高 | Redisson `RLock` 加 Watchdog(不传 leaseTime) | 等待队列、自动续期、可重入 |
| 支付、结算、余额等绝不能错的事 | ZooKeeper/etcd 锁，或 DB 锁加 **Fencing Token** | 由存储判定最终顺序 |
| 跨地域协调 | 共识系统，或把写入固定到单一地域 | Redis 锁扛不住跨地域延迟 |

## 7. 常见的坑

- **`SETNX` 与 `EXPIRE` 分开** —— 中间进程挂掉就留下没有 TTL 的锁，永远不清。用 `SET ... NX PX`。
- **用 `DEL` 释放** —— TTL 过期后会删掉别人的锁。用令牌比较(Lua 或 `DELEX ... IFEQ`)。
- **习惯性传 leaseTime** —— Watchdog 关闭，任务一长锁就先过期了。
- **在锁内开事务，却在提交前释放锁** —— 用 `@Order` 或 `TransactionTemplate` 明确边界。
- **锁键太宽** —— 一个 `lock:order` 锁住所有订单，吞吐就变成 1。按资源切分：`lock:order:{id}`。
- **漏了集群哈希标签** —— Lua 操作多个键会报 `CROSSSLOT`。用大括号把它们放进同一槽位，如 `lock:{order:123}:saga`。
- **没有 `finally` 的 `unlock`** —— 一次异常就让锁留到租约到期。顺便加上 `isHeldByCurrentThread()` 判断。
- **无限等待** —— 给 `tryLock` 设上限，失败立刻告诉用户。无限等待会耗尽线程池。
- **持锁调用外部 API** —— 外部超时比租约长，锁就先过期了。把外部调用挪到锁外，或让结果幂等。
- **没有 Fencing 的重试** —— “租约过期了重跑一次就行”在追求正确性时是错的，必须由存储用令牌拒绝。
- **把获取锁失败返回 500** —— 锁竞争不是故障。返回 `409` 或 `423`，或 `429` 并告知重试时机。

## 结语

- 加锁之前先看**能不能用一条数据库语句替代**。条件 `UPDATE` 和唯一约束比任何锁都简单、都正确。
- 需要锁时**先定目的**。为效率，单实例 Redis `SET NX PX` 足够；为正确性，存储必须做最终判定。
- Redis 的释放要**比较与删除一步完成**。Redis 8.4 及以上用 `DELEX key IFEQ token`，否则用 Lua。
- Redisson 替你做了等待队列和续期，但要先记住两件事：**传了 leaseTime，Watchdog 就关闭**；**锁可能在 `@Transactional` 内层就被释放**。
- 锁保证“不同时做”，但不保证**“不迟到”**。需要正确性的地方放上 Fencing Token，让存储用 `WHERE last_token < :token` 判定。

锁不是消灭并发的装置，而是**把并发收拢到一个你能推理的点上的装置**。决定收拢到哪里是设计，守住那个点是实现。

---

相关阅读：[API 幂等键实战设计](/zh/posts/idempotency-key-design/)、[Transactional Outbox 模式实战设计](/zh/posts/transactional-outbox-pattern/)、[API Rate Limiting 实战设计](/zh/posts/api-rate-limiting-design/)。
