---
layout: post
title: "Spring @Transactional实战指南：回滚规则、连接池超时与读写分离路由"
summary: "受检异常会提交，内层异常被外层吞掉后整体仍然静默回滚，REQUIRES_NEW 会让一个线程同时占用两条连接。代理、回滚规则、连接池计算、读写路由、AFTER_COMMIT 与 OSIV，都对照源码确认过。"
image: /img/og/spring-transactional-pitfalls-zh.png
image_alt: "Spring @Transactional实战指南：回滚规则、连接池超时与读写分离路由"
category: 开发
lang: zh
ref: spring-transactional-pitfalls
permalink: /zh/posts/spring-transactional-pitfalls/
---

<dl class="facts">
  <div><dt>默认代理</dt><dd>CGLIB</dd></div>
  <div><dt>受检异常</dt><dd>提交</dd></div>
  <div><dt>REQUIRES_NEW</dt><dd>2<small>连接</small></dd></div>
  <div><dt>连接池公式</dt><dd>N×(C−1)+1</dd></div>
  <div><dt>OSIV 默认</dt><dd>on</dd></div>
</dl>

## “提交成功了，订单却消失了”

周二晚上我们加了审计日志。周三早上，结算同事来问：“昨晚的 12 笔订单不在账上。”应用日志里只有一行有用的信息。

```
org.springframework.transaction.UnexpectedRollbackException:
  Transaction silently rolled back because it has been marked as rollback-only
```

它的上面躺着我们自己的代码用 `try-catch` 悄悄吞掉的 `OutOfStockException`。因库存不足而失败的订单本来就该失败，审计记录本该留下来。实际上**订单和审计记录一条都没留下**，而控制器返回了 200。

`@Transactional` 很好学，所以它是生产环境里最常被误用的注解。本文按六个真实会出问题的地方来梳理。

1. **在同一个类里用 `this.method()` 调用的方法，它的 `@Transactional` 完全没生效。**
2. **内层抛出的异常被外层吞掉，提交时却抛出 `UnexpectedRollbackException`，保存的数据全部消失。**
3. **加上 `REQUIRES_NEW` 的审计日志后，流量一涨就出现 `Connection is not available, request timed out after 30000ms`。**
4. **加了 `readOnly = true`，查询却全走主库，一条都没去只读库。**
5. **在 `AFTER_COMMIT` 监听器里保存的通知记录悄悄消失了。**
6. **什么都没配置，OSIV 却是开着的，在调用外部 API 期间一直占着连接。**

六个问题都来自同一个错误模型：“加上注解就有事务”。事务只存在于**穿过代理的调用**上，**默认的回滚目标只有非受检异常**，而**每跨一次边界就要多占一份有限资源：连接**。本文用代码和源码来核对这三句话。

## 1. `@Transactional` 长在调用路径上，不在方法上

### 1.1 代理插入的位置

`@Transactional` 不是读一下注解就替你做什么的魔法。Spring 把这个 bean 包在**代理**里；当代理上的方法被调用时，`TransactionInterceptor` 开启事务、调用目标（target）对象的方法，然后按结果提交或回滚。所以拿到事务的是**穿过了代理的调用**。

```mermaid
flowchart TB
  C["OrderController"] --> P["OrderService 代理"]
  P --> I["TransactionInterceptor"]
  I --> T["开启事务"]
  T --> M["target.placeOrder()"]
  M --> S["this.saveHistory()<br/>不经过代理"]
  S --> X["@Transactional 被忽略<br/>只是加入外层事务"]
  M --> H["historyService.save()<br/>独立 bean"]
  H --> P2["HistoryService 代理"]
  P2 --> I2["REQUIRES_NEW 生效"]
```

代理有两种造法，Spring Boot 的默认值在实践里很关键。

| | JDK 动态代理 | CGLIB |
|---|---|---|
| 生成方式 | 实现接口 | 继承类（生成字节码） |
| 注入类型 | 必须按接口注入 | 可以按具体类注入 |
| 无法代理 | 接口里没有的方法 | `final` 类、`final`·`private` 方法 |
| Boot 默认 | 仅当 `spring.aop.proxy-target-class=false` | **默认** |

Spring Boot 4.0 的 `TransactionAutoConfiguration` 就是按这个属性分流的。

```java
@EnableTransactionManagement(proxyTargetClass = false)
@ConditionalOnBooleanProperty(name = "spring.aop.proxy-target-class", havingValue = false)
static class JdkDynamicAutoProxyConfiguration { }

@EnableTransactionManagement(proxyTargetClass = true)
@ConditionalOnBooleanProperty(name = "spring.aop.proxy-target-class", matchIfMissing = true)
static class CglibAutoProxyConfiguration { }
```

`matchIfMissing = true` 是重点：**什么都不配置就是 CGLIB**，所以实现了接口的 service 也会被包成类代理。CGLIB 靠继承生成代理，因此无法拦截 `final` 方法。把 `@Transactional` 放在 `final` 方法上，**既没有异常也没有警告**，事务就是不生效。Kotlin 里类默认是 `final`，如果没有 `kotlin-spring`（all-open）插件，同样的事情会在类的层面发生。

### 1.2 自调用：静悄悄地什么都不做

这是最常见的形态。

```java
@Service
public class OrderService {

    private final OrderRepository orderRepository;
    private final HistoryRepository historyRepository;

    @Transactional
    public void placeOrder(OrderCommand command) {
        Order order = orderRepository.save(Order.from(command));
        saveHistory(order);          // 等价于 this.saveHistory(order)
    }

    @Transactional(propagation = Propagation.REQUIRES_NEW)
    public void saveHistory(Order order) {
        historyRepository.save(History.of(order));
    }
}
```

`placeOrder` 穿过了代理，所以事务开了。但在 `placeOrder` 内部，`this` 是**原始对象，不是代理**。于是 `saveHistory` 的调用不经过拦截器，`REQUIRES_NEW` 不会执行，里面的保存在外层事务里照常参与。外层回滚时，“即使回滚也要留下的审计日志”跟着一起消失。

如果外层方法没有 `@Transactional`，结果更安静：完全没有事务，每次保存在自己的自动提交里落地，方法中途失败就会留下**前半段已写入**的状态。

### 1.3 三种修法

**第一，拆结构。** 实践中几乎总是这个答案。

```java
@Service
@RequiredArgsConstructor
public class OrderService {

    private final OrderRepository orderRepository;
    private final OrderHistoryService historyService;   // 独立 bean

    @Transactional
    public void placeOrder(OrderCommand command) {
        Order order = orderRepository.save(Order.from(command));
        historyService.save(order);   // 穿过代理
    }
}
```

**第二，把边界写在代码里。** 只有一两处调用需要事务，或者想把事务里的外部 API 调用拎出来时很合适。Boot 会自动配置 `TransactionTemplate` bean。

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
        // 从这里开始已在事务之外：调用外部 API、发送通知
    }
}
```

**第三，把代理注入给自己。** 用 `@Lazy OrderService self` 或 `AopContext.currentProxy()`。我不推荐。`AopContext` 需要 `exposeProxy = true`，依赖线程绑定的状态，在异步和测试里会悄悄失效。理解并维护这套机制的成本，比拆结构的成本更高。

### 1.4 怎么确认真的生效了

自调用很难用眼睛找，在测试里断言更快。

```java
@Test
void placeOrder_在真实事务中运行() {
    orderService.placeOrder(command);
    // 临时在 service 方法内部加这一行来确认
    // assertThat(TransactionSynchronizationManager.isActualTransactionActive()).isTrue();
}
```

如果 `TransactionSynchronizationManager.isActualTransactionActive()` 是 `false`，那一刻就没有事务。`REQUIRES_NEW` 是否真的开了新事务，可以看 `isCurrentTransactionReadOnly()`，或者看连接池的活动连接数（一个请求两条）。

## 2. 默认的回滚目标只有非受检异常

### 2.1 受检异常会被提交

Spring 的默认回滚规则就写在 `DefaultTransactionAttribute.rollbackOn` 里。回滚目标是 **`RuntimeException` 和 `Error`**。受检异常（`Exception`、`IOException`、自己写的 `BusinessException extends Exception`）会**提交**。

| 抛出的异常 | 默认行为 | 常见误解 |
|---|---|---|
| `RuntimeException` 子类 | 回滚 | — |
| `Error` 子类 | 回滚 | — |
| 受检 `Exception` 子类 | **提交** | “有异常就回滚” |
| `rollbackFor = Exception.class` | 回滚 | — |
| `noRollbackFor = DuplicateKeyException.class` | 提交 | “总是回滚” |

这条规则真正危险的地方是**不对称**。`@Repository` 抛出的 `DataAccessException` 是非受检异常，所以会回滚。于是就出现：“数据库挂了会回滚，但换成我们自己写的校验异常，前半段就提交了。”

```java
@Transactional
public void approve(Long requestId) throws ApprovalException {
    Approval approval = approvals.findById(requestId).orElseThrow();
    approval.approve();
    pointService.grant(approval);            // 到这里已写入数据库
    if (approval.needsReview()) {
        throw new ApprovalException("需要复核");   // 受检异常 → 提交！
    }
}
```

`approve()` 改成的状态和发放的积分照常提交，而调用方收到一个“失败”的异常。下一次重试，积分又发一遍。

有两种应对：把异常改成非受检（`class ApprovalException extends RuntimeException`），或者只给那个方法加规则。

```java
@Transactional(rollbackFor = ApprovalException.class)
public void approve(Long requestId) throws ApprovalException { ... }
```

### 2.2 全局开关（6.2+）

从 Spring Framework 6.2 起，`@EnableTransactionManagement` 有了全局回滚策略。`RollbackOn` 枚举的 javadoc 写得很直白。

> Indicate the rollback behavior for rule-based transactions without custom rollback rules: default is rollback on unchecked exception, this can be switched to rollback on any exception (including checked).

```java
@Configuration
@EnableTransactionManagement(rollbackOn = RollbackOn.ALL_EXCEPTIONS)
class TransactionConfig { }
```

Boot 的自动配置在已经存在 `AbstractTransactionManagementConfiguration` bean 时会退让，所以自己声明的这个设置会生效。但要清楚它是**全局开关**：带 `rollbackFor`/`noRollbackFor` 的方法仍按自己的规则，其余所有方法的行为都会变。如果某处代码依赖“失败也提交以留下痕迹”，它会悄悄变成回滚。这不是能在运行中的服务上随手打开的开关，而是新服务里、或用测试确认差异之后再打开的开关。

### 2.3 `UnexpectedRollbackException` 到底是什么

在 `PROPAGATION_REQUIRED`（默认值）下，内层方法**不开新事务，而是加入已有事务**。参与事务里抛出了非受检异常时，拦截器不会去回滚，而是**把当前事务标记为 rollback-only**，因为物理事务的主人是外层。

此时外层如果 `try-catch` 吞掉异常并正常返回，外层拦截器会尝试提交。事务管理器在那一刻看到 rollback-only 标记，**把提交转成回滚**，再抛出 `UnexpectedRollbackException`。

```mermaid
sequenceDiagram
  participant C as 客户端
  participant O as OrderFacade
  participant S as StockService
  participant T as TransactionManager
  C->>O: placeOrder()
  O->>T: BEGIN (REQUIRED)
  O->>S: deduct()
  S->>T: 加入已有事务
  S-->>S: OutOfStockException
  S->>T: setRollbackOnly()
  S-->>O: 异常向外传播
  O->>O: try-catch 吞掉
  O->>T: 尝试 COMMIT
  T-->>O: UnexpectedRollbackException
```

```java
@Transactional
public void placeOrder(OrderCommand command) {
    orderRepository.save(Order.from(command));
    try {
        stockService.deduct(command.sku(), command.qty());   // 内层 RuntimeException
    } catch (OutOfStockException e) {
        log.warn("库存不足，订单保留: {}", command.orderId());   // 以为事情到这里结束了
    }
}
```

开发者以为“只有扣库存失败，订单会留下”。实际上**订单也没留下**，异常消息也不是 `OutOfStockException`，而是 `Transaction silently rolled back because it has been marked as rollback-only`。这就是它难以定位的原因：拦截器会以 DEBUG 级别打 `Participating transaction failed - marking existing transaction as rollback-only`，把这个 logger 打开就能很快找到根源。

正确的处理策略有四种。

1. **让异常向上抛。** 这是最常见的正确答案。真要处理部分失败，就把 `try-catch` 移到事务**外面**（控制器、`@RestControllerAdvice`）。
2. **把该失败的操作放进独立事务。** 给 `stockService.deduct` 加 `REQUIRES_NEW`，它的失败在自己的事务里结束，外层不受影响。代价是第 3 节要讲的开销。
3. **显式标记回滚。** 当“这个事务绝不能提交”需要写进代码时使用。

   ```java
   TransactionAspectSupport.currentTransactionStatus().setRollbackOnly();
   ```
4. **真想提交就用 `noRollbackFor`。** 它明确表达“抛出异常，但保留目前为止的改动”。

要记住：在 `@Transactional` 方法里只写 `catch (Exception e) { log.error(...); }` 并不会回滚任何东西。回滚发生在**异常离开代理**的时候。

## 3. `REQUIRES_NEW`：一个线程占两条连接

### 3.1 挂起（suspend）意味着什么

`REQUIRES_NEW` 的意思是“不加入已有事务，重新开一个”。为此事务管理器会**挂起**已有事务：把线程绑定的资源（EntityManager、连接持有者）解绑，等新事务结束后再还原。

关键之处在于**连接不会被归还**。挂起只是表示“这个线程现在不用它”，物理连接会一直被占用到外层事务结束。所以在 `REQUIRES_NEW` 区块里，一个线程同时握着**两条物理连接**。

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

### 3.2 连接池耗尽是一道算术题

HikariCP wiki 的「Pool-locking」一节把这个场景的公式原样写了出来。

> The calculation of pool size in order to avoid deadlock is a fairly simple resource allocation formula: **pool size = Tn x (Cm - 1) + 1**. Where Tn is the maximum number of threads, and Cm is the maximum number of simultaneous connections held by a single thread.

使用 `REQUIRES_NEW` 的请求 `Cm = 2`。请求线程有 200 条（Tomcat 默认 `max-threads`）时，永不发生死锁的池大小是 `200 × (2 − 1) + 1 = 201`。在现实中的池大小（10~20）下，**池一满，所有线程都在等第二条连接而卡住。**

看一个小例子。池 10 条，同时 10 个请求，每个请求调用一次 `REQUIRES_NEW`。

| 时刻 | 活动连接 | 等待线程 | 状态 |
|---|---|---|---|
| 进入 5 个请求 | 10（外层 5 + 内层 5） | 0 | 正常 |
| 进入 10 个请求 | 10（外层 10） | 10 | 等内层连接 |
| `connectionTimeout` 到期 | 10 | 10 | 全部 `SQLTransientConnectionException` |

10 条线程各自握着外层连接等第二条，而没有人能归还。30 秒（Hikari 默认 `connectionTimeout`）后全部失败。

```
java.sql.SQLTransientConnectionException: HikariPool-1 - Connection is not available,
request timed out after 30000ms.
```

这种故障是**流量稍微涨一点就突然出现**的。压测到 20 TPS 一切正常，30 TPS 就崩，于是大家容易去基础设施里找原因，而不是看代码。

### 3.3 碰同一行还会在锁上相遇

这不只是连接的问题。如果 `REQUIRES_NEW` 内层去碰外层事务已经修改过的行，内层就会等**外层持有的行锁**。外层等内层结束，内层等外层结束。同一个线程的两条连接互相等待。

PostgreSQL 的 `lock_timeout` 默认是 `0`（无限等待），`statement_timeout` 默认也是 `0`。所以这个状态不会快速失败，而是握着两条连接**一直**挂着。数据库的死锁检测有时能抓住两个会话的循环，但如果一边只是普通的 `UPDATE` 等待而不是 `SELECT ... FOR UPDATE`，就抓不到，只能熬到 `lock_timeout`。

### 3.4 什么时候 `REQUIRES_NEW` 是合理的

合理的场景很窄也很明确。

- **父事务回滚也必须留下的短写入。** 审计日志、拒绝访问记录、失败历史。
- **不碰父事务锁的独立表。** 这是避开 3.3 的条件。
- **耗时短的操作。** 必须加 `timeout`，把最坏等待时间切掉。

```java
@Transactional(propagation = Propagation.REQUIRES_NEW, timeout = 3)
public void recordDenied(String actor, String reason) { ... }
```

反过来，**在请求路径中间用 `REQUIRES_NEW` 包住外部 API 调用或大批量任务**要避免。那一刻一个请求占两条连接，而取第二条连接的时间正好等于外部 API 的超时时间。

如果目的是“父事务提交后一定要处理”——比如通知、事件发布——**Outbox 模式**比 `REQUIRES_NEW` 更好。在同一个事务里只写一行 outbox，再由独立 worker 读取已提交的行去发布。不多占连接，也不会丢。具体做法见 [Transactional Outbox 模式](/zh/posts/transactional-outbox-pattern/) 和 [超时与连接池设计](/zh/posts/timeout-and-connection-pool-design/)。

## 4. `readOnly = true` 同时推动三个提示

### 4.1 JPA：停止 flush

加上 `@Transactional(readOnly = true)` 后，Spring 的 `HibernateJpaDialect` 会修改会话的 flush 模式。源码里连原因都写着。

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

变成 `FlushMode.MANUAL` 后，提交前的自动 flush 就没有了。如果是事务专用的 EntityManager，还会一起执行 `session.setDefaultReadOnly(true)`，加载出来的实体变成只读、退出脏检查。让纯查询的 service 加 `readOnly = true` 是性能建议，同时也是一道**防止误 flush 的安全网**。

### 4.2 JDBC：驱动把事务以 `READ ONLY` 开启

`@Transactional` 的 readOnly 也会传到 JDBC 的 `Connection.setReadOnly(true)`。PostgreSQL 驱动（pgjdbc）的 `readOnlyMode` 默认值是 `transaction`，所以**当 `autoCommit = false` 且 readOnly 为 true 时会发送 `BEGIN READ ONLY`。** 在这个事务里写入会被服务端拒绝。

```
ERROR: cannot execute INSERT in a read-only transaction
```

重要的是**时机**。驱动是在开始事务（`BEGIN`）的时候读这个标志。因此如果 readOnly 在事务开始之后才生效，驱动已经发出了普通的 `BEGIN`，服务端那个事务并不是只读的。这就是“加了 readOnly，既没走只读库，也不是只读”的常见路径。

### 4.3 路由：什么时候取连接才是全部

只读路由的核心问题只有一个：**“在知道这个事务是不是只读的那一时刻取连接了吗？”**

`AbstractRoutingDataSource` 在 `getConnection()` 被调用时用 `determineCurrentLookupKey()` 选择目标。但 `DataSourceTransactionManager` 的 `doBegin` 是**先取得连接，然后再**把 readOnly 之类的属性施加到连接上。也就是说，算 key 的那一刻 readOnly 标志还没立起来。如果开着 OSIV，EntityManager 在请求开始就绑定，情况更糟。

`LazyConnectionDataSourceProxy` 消除了这个问题。它不在事务开始时取连接，而是在**第一条 Statement 执行时**取。那一刻 readOnly 标志已经确定，路由就正确了。javadoc 也明确写了这个效果。

> This DataSource proxy allows to avoid fetching JDBC Connections from a pool unless actually necessary. … As a bonus, this allows for taking the transaction-synchronized read-only flag and/or isolation level into account in a routing DataSource.

从 6.1.2 起，还可以单独指定只读事务使用的 DataSource（`setReadOnlyDataSource`），也就是不必自己计算路由 key。

```mermaid
flowchart TB
  subgraph oldWay ["只用 AbstractRoutingDataSource"]
    A["事务开始"] --> B["getConnection()"]
    B --> C["计算 lookupKey<br/>此时还没有 readOnly 标志"]
    C --> D["主库连接"]
  end
  subgraph newWay ["前面加 LazyConnectionDataSourceProxy"]
    E["事务开始"] --> F["不取连接"]
    F --> G["第一条 Statement"]
    G -->|readOnly true| H["只读库"]
    G -->|readOnly false| I["主库"]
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
        // 把取连接推迟到第一条 Statement，让 readOnly 标志可见
        return new LazyConnectionDataSourceProxy(routingDataSource);
    }
}
```

也可以完全不碰路由 key，只用 6.1.2 的功能。

```java
@Bean
DataSource dataSource(@Qualifier("primary") DataSource primary,
                      @Qualifier("replica") DataSource replica) {
    LazyConnectionDataSourceProxy proxy = new LazyConnectionDataSourceProxy(primary);
    proxy.setReadOnlyDataSource(replica);   // 只有只读事务走只读库
    return proxy;
}
```

### 4.4 路由生效后仍然存在的坑

- **只读库延迟（lag）。** 写完之后马上读的路径上，刚保存的值还没同步到只读库。“创建订单后打开详情”这类需要读到写入结果的路径必须固定走主库。一个事务表达不了这件事，常见做法是按请求打一个“只走主库”的标记。
- **只读事务里的写入。** 应用代码误调 `save()`，如果事务落在只读库上，就会以 `cannot execute ... in a read-only transaction` 失败。这是安全网在起作用，该改代码，而不是去掉 readOnly。
- **与已有事务设置冲突。** 打开 `validateExistingTransaction` 后，readOnly 或隔离级别与已有事务不一致会抛 `IllegalTransactionStateException`，比悄悄用错连接好得多。

## 5. `@TransactionalEventListener` 的 `AFTER_COMMIT` 已经是提交之后

### 5.1 各阶段能做什么

`@TransactionalEventListener` 按事务同步阶段执行监听器，默认是 `AFTER_COMMIT`。

| 阶段 | 执行时机 | 事务状态 | 其中的数据库写入 |
|---|---|---|---|
| `BEFORE_COMMIT` | 提交之前 | 仍然活着 | 参与并一起提交 |
| `AFTER_COMMIT`（默认） | 提交刚结束 | 资源仍绑定，**已无法提交** | 静默丢弃 |
| `AFTER_ROLLBACK` | 回滚刚结束 | 已结束 | 静默丢弃 |
| `AFTER_COMPLETION` | 两者都有 | 已结束 | 静默丢弃 |

在 `AFTER_COMMIT` 里调 `save()`，代码不抛异常，读也能读，只有数据消失了。Spring 维护者的回答准确描述了这个现象。

> When your `@TransactionalEventListener` method is invoked after the transaction has already been committed, the transaction is still active for the current thread; however, you can no longer commit changes with that transaction.

`TransactionSynchronization.afterCompletion` 的 javadoc 说的是同一件事。

> The transaction will have been committed or rolled back already, but the transactional resources might still be active and accessible. As a consequence, any data access code triggered at this point will still "participate" in the original transaction, allowing to perform some cleanup (with no commit following anymore!), unless it explicitly declares that it needs to run in a separate transaction.

### 5.2 议题 #26974 留下的结论

这个行为被报为 [spring-framework#26974](https://github.com/spring-projects/spring-framework/issues/26974)，标题就是 `AFTER_COMMIT` 监听器里的 `save()` 被“静默丢弃”。结论是**这不是缺陷，而是设计**。维护者以 “works as designed” 关闭，之后又重新打开，以便把同样的内容更醒目地写进 `TransactionPhase` 的 javadoc。也就是说，这不是框架会替我们修的问题，而是我们必须理解的边界。

### 5.3 怎么修

如果监听器确实要写数据库，就必须**显式开一个新事务**。有两种写法。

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

调用一个标了 `@Transactional` 的**独立 bean**，效果相同。

```java
@Component
@RequiredArgsConstructor
public class OrderEventListener {

    private final NotificationWriter writer;   // 独立 bean

    @TransactionalEventListener
    public void on(OrderPlacedEvent event) {
        writer.write(event);                   // REQUIRES_NEW 真正生效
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

再补两点会更好。

- **做成幂等。** 提交后监听器如果失败，就没有重试路径。留一个 key，方便以后搬到独立 worker。
- **别在请求线程上做慢活。** 监听器在提交的那个线程上同步执行，在这里调外部 API 会直接拉长响应时间。交给 `@Async` 能减少连接问题，但会出现异常哪里都不上报的失败模式。

如果目的是“把这个已提交的事实可靠地送达”，Outbox 才是答案。在同一个事务里写 outbox 行，独立 worker 只发布已提交的行，监听器的失败模式本身就消失了。可以配合 [Transactional Outbox 模式](/zh/posts/transactional-outbox-pattern/) 和 [幂等键设计](/zh/posts/idempotency-key-design/) 一起看。

## 6. OSIV 在 Boot 4.0 里依然默认开启

### 6.1 默认值的依据

Spring Boot 4.0 的 `JpaBaseConfiguration` 是这样声明的。

```java
@ConditionalOnBooleanProperty(name = "spring.jpa.open-in-view", matchIfMissing = true)
protected static class JpaWebConfiguration { ... }
```

`matchIfMissing = true`——**不配置就是开着的。** 而且值为 `null`（也就是用户没有明确设置）时，启动会打印一条警告。

```
spring.jpa.open-in-view is enabled by default. Therefore, database queries may be
performed during view rendering. Explicitly configure spring.jpa.open-in-view to disable this warning
```

关闭默认值的提议提交为 [spring-boot#47547](https://github.com/spring-projects/spring-boot/issues/47547)，因为离 4.0 太近而被搁置。

> We discussed this today and we'd like to review the default setting of `spring.jpa.open-in-view` at some point, but we aren't ready to make any changes this close to 4.0.0-RC1. All things considered, we're going to leave things as they are for now.

### 6.2 问题在哪

OSIV 在 HTTP 请求开始时打开 EntityManager，在请求结束时关闭。Hibernate 在延迟获取模式下**在第一条 Statement 拿到连接，并且直到 EntityManager 关闭都不归还。** 也就是说，事务结束之后的视图渲染、外部 API 调用、文件处理时间里，**一直占着一条连接**。

症状有两种。

- **连接池耗尽。** 200 个并发请求里有 100 个在返回前调外部 API 各花 3 秒，那 3 秒里就有 100 条连接闲着。池只有 20 条时，大部分请求会以 `Connection is not available` 失败。
- **隐藏的 N+1。** 懒加载在视图里也能工作，所以只翻 service 层无法回答“为什么发了 200 条查询”。关掉 OSIV 后，问题会在原地变成 `LazyInitializationException`，一眼就能看见。

### 6.3 关掉之后要做的事

```yaml
spring:
  jpa:
    open-in-view: false
```

关掉后，事务外的懒加载会立刻失败。消除这个失败的方法不是“再打开”，而是**在事务里把需要的数据全部取出来**。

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
            .map(OrderDetailResponse::from)      // 转成 DTO 带出边界
            .orElseThrow(() -> new OrderNotFoundException(id));
}
```

如果集合形态不适合 fetch join，就用 `@EntityGraph`、`@BatchSize` 或 DTO 投影应对。原则只有一条：**离开事务边界的必须是 DTO，不是实体。**

OSIV 只作用于 Servlet MVC。批处理、调度器、消息消费者本来就没有，所以“Web 上能跑、批处理里抛 `LazyInitializationException`”的代码，本来就是设计错了的代码。

## 7. 部署前检查清单

- [ ] 跨事务边界的调用是否经过**另一个 bean**。同类内部的调用用 `TransactionSynchronizationManager.isActualTransactionActive()` 确认。
- [ ] 有没有把 `@Transactional` 放在 `final` 类或 `final` 方法上（Kotlin 要确认 all-open 插件）。
- [ ] 抛受检异常的事务方法有没有 `rollbackFor`，或者异常是否已改成非受检。
- [ ] `@Transactional` 里有没有吞掉异常。必须吞的话，是否显式调了 `setRollbackOnly()`。
- [ ] 使用 `REQUIRES_NEW` 的路径是否在请求路径上。如果在，是否按池大小和并发算过 `Tn × (Cm − 1) + 1`。
- [ ] `REQUIRES_NEW` 内层是否碰了父事务锁住的行。
- [ ] `readOnly = true` 的事务是否真的走到只读库，连接是否在第一条 Statement 才取。
- [ ] 写完立刻读的路径是否会受只读库延迟影响。
- [ ] `AFTER_COMMIT` 监听器里的数据库写入是否用 `REQUIRES_NEW` 或 Outbox 分离了。
- [ ] `spring.jpa.open-in-view` 是否显式设置。关掉的话，懒加载是否已经用 DTO 和 fetch join 解决。

## 结语

`@Transactional` 的坑大多来自**对边界的误解**。不经过代理的调用没有事务，受检异常会提交，每开一个新事务就多占一条连接，提交结束之后就没有可用的事务了。把这三四句话对着代码和源码核一遍，`UnexpectedRollbackException` 和 30 秒后的 `Connection is not available` 都会快很多定位。

相关的 [超时与连接池设计](/zh/posts/timeout-and-connection-pool-design/)、[Transactional Outbox 模式](/zh/posts/transactional-outbox-pattern/)、[分布式锁设计](/zh/posts/distributed-lock-design/)、[虚拟线程与 Spring Boot 4](/zh/posts/spring-boot-4-virtual-threads/) 一起看，边界设计会更完整。
