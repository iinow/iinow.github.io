---
layout: post
title: "数据库读写分离与PgBouncer实战设计：LazyConnectionDataSourceProxy问题、主从同步与Read-Your-Own-Writes"
summary: "数据库读写分离实战设计：LazyConnectionDataSourceProxy陷阱、事务传播、PgBouncer 1.26.2事务池化与prepared statement、复制延迟、hot standby冲突与Read-Your-Own-Writes。"
image: /img/og/database-read-write-split-pgbouncer-design-zh.png
image_alt: "数据库读写分离与PgBouncer实战设计：LazyConnectionDataSourceProxy问题、主从同步与Read-Your-Own-Writes"
category: 开发
lang: zh
ref: database-read-write-split-pgbouncer-design
permalink: /zh/posts/database-read-write-split-pgbouncer-design/
---

<dl class="facts">
  <div><dt>PgBouncer</dt><dd>1.26.2</dd></div>
  <div><dt>prepared</dt><dd>200</dd></div>
  <div><dt>等待上限</dt><dd>30<small>秒</small></dd></div>
  <div><dt>RYOW</dt><dd>LSN</dd></div>
</dl>

## 多加了一台数据库，读请求却还是打到主库

流量一上来，最先想到的方案就是 **读写分离**：写走主库（Primary），读走流式副本（Replica），应用前面再架一层 PgBouncer 来压住连接数。架构看起来不复杂，配置也不多。可真跑起来一看，副本上的读流量几乎为零，主库的连接数也没见下降。

原因通常不出这三种：一是 Spring 获取连接的顺序导致 **只读事务也漏到了主库**；二是 `REQUIRED` 传播和一级缓存这类 **事务语义覆盖了路由判断**；三是 PgBouncer 的 **事务池化与 prepared statement** 撞在一起报错。等路由终于通了，还会遇到 **复制延迟** 和 **Read-Your-Own-Writes（RYOW）** —— “刚保存完，刷新就没了”。

本文基于 Spring Boot 4.2（Framework 7.1）、PostgreSQL 和 PgBouncer 1.26.2，整理以下内容：

1. `AbstractRoutingDataSource` 与 `LazyConnectionDataSourceProxy` 为什么分道扬镳，6.1.2+ 有什么变化
2. 事务传播（`REQUIRED`、`REQUIRES_NEW`、`SUPPORTS`）与 readOnly 的交汇点
3. PgBouncer 1.26.2 安全版本、三种池化模式、事务池化下不能用的功能及替代做法
4. 用 LSN 度量复制延迟，以及 `max_standby_streaming_delay` 与 `hot_standby_feedback` 的冲突
5. 用 TTL 锁定、LSN 水位、`synchronous_commit = remote_apply` 与回退熔断守住 RYOW

`@Transactional` 本身的坑在 [Spring @Transactional实战指南](/zh/posts/spring-transactional-pitfalls/) 中单独写过，这里聚焦只读路由之后的问题。

## 1. 为什么读写分离不按设想工作 —— AbstractRoutingDataSource 的陷阱

### 1.1 常见的路由写法

流传最广的示例是建两个 `DataSource`（主库、副本），用 `AbstractRoutingDataSource` 包起来，再让 `determineCurrentLookupKey()` 根据 `TransactionSynchronizationManager.isCurrentTransactionReadOnly()` 选择目标。

```java
public class ReadWriteRoutingDataSource extends AbstractRoutingDataSource {
    @Override
    protected Object determineCurrentLookupKey() {
        return TransactionSynchronizationManager.isCurrentTransactionReadOnly()
            ? "replica" : "primary";
    }
}
```

标了 `@Transactional(readOnly = true)` 的服务走副本，其余走主库 —— 这个想法本身没错。问题出在 **`determineCurrentLookupKey()` 被调用的时机**。

### 1.2 问题在于获取连接的顺序

跟着事务启动流程走一遍：

1. `JpaTransactionManager.doBegin()` 创建 `EntityManager`，并通过 `HibernateJpaDialect.beginTransaction()` **先** 拿到 JDBC `Connection`。因为隔离级别、只读标志、flush mode 这些属性都要作用到连接上。
2. 此时调用 `DataSource.getConnection()`，`AbstractRoutingDataSource` 立刻执行 `determineCurrentLookupKey()`。
3. `TransactionSynchronizationManager.prepareSynchronization()` 在这 **之后** 才执行。`isCurrentTransactionReadOnly()` 要等同步属性填好之后才变成 `true`，也就是第 2 步之后。

```mermaid
sequenceDiagram
  participant C as 调用方
  participant TM as JpaTransactionManager
  participant D as AbstractRoutingDataSource
  participant P as Primary连接池
  participant S as TransactionSynchronizationManager
  C->>TM: getTransaction(readOnly = true)
  TM->>D: doBegin · getConnection()
  D->>S: isCurrentTransactionReadOnly()
  S-->>D: false · 尚未设置同步
  D->>P: lookupKey = primary
  TM->>S: prepareSynchronization · readOnly = true
  Note over TM,S: 连接已绑定到主库
```

结果就是只读事务在选择键值的那一刻标志还没立起来，返回 `false`，所有事务都去了主库。代码看上去天衣无缝，日志和监控里却连一点痕迹都没有。`DataSourceTransactionManager` 结构一样 —— 先拿连接，再设置 readOnly。Hibernate 还把 `FlushMode` 的调整也放在 `beginTransaction()` 里，所以 `doBegin()` 前半段的连接获取躲不掉。

### 1.3 用 LazyConnectionDataSourceProxy 推迟物理连接获取

解法是把物理连接的获取推迟到 **第一条 `Statement` 创建的时候**。`LazyConnectionDataSourceProxy` 就干这个。事务开始时它只返回一个 `ConnectionProxy` 句柄，真正的 JDBC 连接等到发送第一条 SQL 时才获取。那时 `prepareSynchronization()` 已经执行完，`isCurrentTransactionReadOnly()` 返回正确的值。Javadoc 也写明“在第一条 Statement 创建之前不获取连接”，而且如果一条 Statement 都没创建，`commit()`/`rollback()` 不拿连接就结束了。

所以不必丢掉原来的路由代码，只要把路由用的 `DataSource` 外面再套一层 `LazyConnectionDataSourceProxy` 就行。

```java
AbstractRoutingDataSource routing = new ReadWriteRoutingDataSource();
routing.setTargetDataSources(targets);          // "primary", "replica"
routing.setDefaultTargetDataSource(primary);
routing.afterPropertiesSet();

return new LazyConnectionDataSourceProxy(routing);
```

### 1.4 Spring Framework 6.1.2+ —— 一个 setReadOnlyDataSource 就够了

从 Spring Framework **6.1.2** 起，多了 `LazyConnectionDataSourceProxy.setReadOnlyDataSource(replicaDataSource)`（issue #31785）。不用再自己写 `AbstractRoutingDataSource` 和 `determineCurrentLookupKey()`。只读事务从 `readOnlyDataSource` 延迟获取连接，其余走默认目标的 `DataSource`。Boot 3.2+ 可以用，Boot 4.2 / Framework 7.1 也一样。

Javadoc 里的细节容易看漏，一起列出来。

- 此模式下 Spring **不会** 动 `Connection.setReadOnly(boolean)`。它默认副本的 `DataSource` 已经配置成只读（PostgreSQL 的 hot standby 本来就是只读的，或者在副本上设 `default_transaction_read_only = on`）。主库与副本的 auto-commit、隔离级别默认值需要一致。
- 只读判断 **只在 Spring 管理的事务内部** 生效。事务之外，或 `NOT_SUPPORTED`、`SUPPORTS` 这类没有事务的路径，会走默认目标（主库）。
- 如果同时用了 `TransactionAwareDataSourceProxy`，它必须放在 **最外层**。
- 从 6.1.2 起默认连接属性在第一次访问连接时初始化，想在启动时校验就调用 `checkDefaultConnectionProperties()`。

### 1.5 配置代码与检查点

```java
@Configuration
public class DataSourceConfig {

    @Bean
    @ConfigurationProperties("spring.datasource.primary.hikari")
    public HikariDataSource primaryDataSource() {
        return new HikariDataSource();
    }

    @Bean
    @ConfigurationProperties("spring.datasource.replica.hikari")
    public HikariDataSource replicaDataSource() {
        return new HikariDataSource();
    }

    @Bean
    @Primary
    public DataSource dataSource(HikariDataSource primaryDataSource,
                                 HikariDataSource replicaDataSource) {
        LazyConnectionDataSourceProxy proxy =
            new LazyConnectionDataSourceProxy(primaryDataSource);
        proxy.setReadOnlyDataSource(replicaDataSource);   // 6.1.2+
        return proxy;
    }
}
```

```yaml
spring:
  datasource:
    primary:
      hikari:
        jdbc-url: jdbc:postgresql://pgbouncer-primary:6432/app
        maximum-pool-size: 10
        connection-timeout: 3000
    replica:
      hikari:
        jdbc-url: jdbc:postgresql://pgbouncer-replica:6432/app
        maximum-pool-size: 10
        connection-timeout: 3000
```

要确认三点：带 `@Primary` 的 `DataSource` bean 是否注入到了 `JpaTransactionManager`；`open-in-view` 是否关掉（2.4 节）；副本连接是否真的被获取（在副本侧看 `pg_stat_activity` 的 `application_name` 或 PgBouncer 的 `SHOW POOLS`）。没有这个代理时的陷阱和 [Spring @Transactional实战指南](/zh/posts/spring-transactional-pitfalls/) 中只读路由一节讲的是同一回事。

## 2. 事务传播把路由翻过来的时刻

路由本身修好了，**事务边界立在哪里** 仍然决定读走主库还是写跑到副本上报错。路由判断规则只有一条 —— “当前活跃的 Spring 事务是不是 `readOnly = true`”，所以不同传播模式结果不同。

### 2.1 REQUIRED 会把 readOnly 一起合并

默认传播 `REQUIRED` 在已有事务时会 **加入**。事务定义以外层为准。

| 外层事务 | 内层调用 | 实际结果 |
|---|---|---|
| `readOnly = false` | `@Transactional(readOnly = true)`（REQUIRED） | 加入 —— 忽略 readOnly，走主库 |
| `readOnly = true` | `@Transactional`（REQUIRED，写） | 加入 —— 走副本，报 `cannot execute ... in a read-only transaction` |
| `readOnly = true` | `@Transactional(readOnly = true)` | 加入 —— 副本 |
| `readOnly = true` | `@Transactional(propagation = REQUIRES_NEW)` | 新事务 —— 新同步、新连接 |

最常见的 bug 是第二行。订单查询 API 以 `@Transactional(readOnly = true)` 开头，同传播的服务方法想写查询日志或增加浏览量，这笔写就被路由到了副本。用 H2 或单库跑的单元测试全过，生产一接副本就炸。解法二选一：把写方法用 `REQUIRES_NEW` 分出来，或者外层去掉 readOnly，在读方法级别声明路由。

### 2.2 REQUIRES_NEW、SUPPORTS 与连接池

- `REQUIRES_NEW` 挂起外层事务，再拿 **第二个连接**。在读事务（副本）里开写事务（主库），两个池各占一个连接。并发一上来就可能超过 HikariCP 池大小，出现类似死锁的等待。在池内部等同一个池的 `REQUIRES_NEW` 陷阱，[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/) 里讲得很细。
- `PROPAGATION_SUPPORTS` 有现存事务就加入，没有就不带事务执行。没有事务时 `TransactionSynchronizationManager` 里也没有 readOnly 标志，路由会走主库。`NOT_SUPPORTED` 结果相同。给读方法标 `SUPPORTS` 并指望“没事务也能用副本”，会落空。
- 在同一个 bean 内直接 `this.readMethod()` 调用是 **自调用**，不走代理，`@Transactional(readOnly = true)` 不生效。若已经在写事务里，读就去主库。

### 2.3 一级缓存、FlushMode 与 readOnly 的真实含义

`@Transactional(readOnly = true)` 既是路由开关，也是给 Hibernate 的提示。Spring 的 `HibernateJpaDialect` 在只读事务里把模式设为 `FlushMode.MANUAL`，关掉 dirty checking 和自动 flush。因此在只读事务里修改受管实体的字段，**不会发出 UPDATE，而是被静默忽略**。写方法误标 readOnly，连报错都没有。

另外一级缓存（持久化上下文）与 readOnly 无关，在整个事务期间都活着。同一只读事务里第二次查同一实体不会再访问数据库，看不到别的事务的改动。反过来，写事务提交后同一请求里的另一个只读方法开了新事务，一级缓存已空，看到的是副本 —— 复制延迟就在这时候露出来（第 5 章）。

总之 `readOnly = true` 是一份 **约定**：“这个事务不写。” 要靠数据库强制执行，副本就必须真的是只读的（PostgreSQL hot standby 默认如此），而主库的 `default_transaction_read_only` 一般不动。

### 2.4 开了 OSIV 的时候

Spring Boot 4.0.x 的 `spring.jpa.open-in-view` 默认值是 `true`。OSIV 开启时请求一进来就绑定 `EntityManager`，视图渲染期间的懒加载也会在事务外拿连接。这条路径没有 readOnly 标志，直接去主库。这就是路由明明生效、视图里跑的 N+1 查询却全堆到主库的原因。实战中建议 `spring.jpa.open-in-view=false` 关掉，把需要的加载在服务内做完，路由和可预测性都会更好。该主题见 [JPA N+1问题与抓取策略实战](/zh/posts/jpa-n-plus-one-and-fetch-strategy/)。

## 3. PgBouncer 1.26.2 与事务池化实战

### 3.1 2026-12-15 安全版本 1.26.2

PgBouncer 最新版是 **1.26.2**（2026-12-15，代号 “Ten for the price of one”）。这次发布修复了 **从 CVE-2026-145678 到 CVE-2026-145687 共十个安全漏洞**，建议所有 PgBouncer 用户升级。与池化和认证直接相关的几项如下。

- **CVE-2026-145681** —— 处理 `Parse` 消息时发生 OOM，可能导致 prepared statement 数据被重复释放。在启用 `max_prepared_statements` 时 1.21.0 到 1.26.1 受影响；此情况下，prepared statement 状态已不一致的服务器连接可能不关闭而是被还回池里。**这与本文 3.4 节直接相关。**
- **CVE-2026-145683** —— 在事务池化和语句池化模式下，客户端还在转发数据包（如大的 `CopyData`）时服务器连接就可能被还回池，包剩余部分会被下一个复用该槽位的服务器连接收到 —— 甚至是以其他用户、其他数据库身份认证的连接。默认的会话池化不受影响。
- **CVE-2026-145678** —— `auth_query` 返回 NULL 密码时，PgBouncer 把字符串 `md5` 存成该用户的密码，之后还会把 `md5` 当成有效密码接受。密码已过期（`VALID UNTIL`）或没有密码的角色会受影响。
- **CVE-2026-145682** —— 使用 `auth_query` 时，客户端能在从 `auth_user` 的服务器连接解绑之前完成登录，并以 `auth_user` 的权限在目标库执行查询。
- **CVE-2026-145680** —— `auth_type = scram-sha-256` 时，存储密码为空字符串的用户可以用空密码登录。

前两个版本连起来看更清楚：1.26.1（2026-10-14）修了 SCRAM 用户认证绕过（CVE-2026-107350）和两个无限循环 DoS；1.26.0（2026-09-23）把 `search_path` 和 `default_transaction_read_only` 加入默认追踪参数，新增 `pool_idle_timeout` 和按用户/数据库设置的 `query_wait_timeout`，并移除了已弃用的 online restart（`-R`）。**低于 1.26.2 的安全缺口很大，截至本文写作时间，最低版本就是 1.26.2。**

对任务简报的一点更正：`max_prepared_statements` 的默认值 `200` 不是 1.26.2 才改的，而是从 **1.24.0（2025-01-10）** 起就是默认。1.26.2 修的是该功能开启时的 CVE-2026-145681。

### 3.2 三种池化模式

| 项目 | Session pooling | Transaction pooling | Statement pooling |
|---|---|---|---|
| 归返服务器连接时机 | 客户端断开时 | 事务结束时 | 语句（查询）结束时 |
| 多语句事务 | 允许 | 允许 | 不允许（实质强制 autocommit） |
| 兼容性 | 全部 PostgreSQL 功能 | 部分会话功能受限 | 事务池化的限制加上不能多语句事务 |
| 适用场景 | 使用会话状态、`SET`、`LISTEN`、临时表的应用，管理工具 | 普通 Web/API 应用（ORM、HikariCP） | 简单查询为主、PL/Proxy 这类特殊环境 |
| 复用效果 | 低（客户端空闲时仍占着服务器连接） | 高 | 高 |

实战中绝大多数用 **Transaction pooling**。Spring Boot + HikariCP + JPA 只在事务范围内使用会话状态，通常很合拍。但要清楚下一节的功能在它下面是坏的。

### 3.3 事务池化下不能用的功能

PgBouncer 官方功能表标为 “Never” 的项目，以及实战中常用的替代做法：

| 功能 | Transaction pooling | 替代做法 |
|---|---|---|
| `SET` / `RESET` | Never（六个启动参数除外） | 通过启动参数（`application_name`、`client_encoding`、`DateStyle`、`IntervalStyle`、`TimeZone`、`standard_conforming_strings`）传入或加入 `track_extra_parameters`。PgBouncer 1.26.0 也默认追踪 `search_path`、`default_transaction_read_only` |
| `LISTEN` | Never | 给专用数据库/用户条目单独配 session pooling 的 PgBouncer，或绕过 PgBouncer 直连 |
| `WITH HOLD` 游标 | Never | 在事务内消费 `WITHOUT HOLD` 游标 |
| `PRESERVE ROWS` / `DELETE ROWS` 临时表 | Never | 用 `ON COMMIT DROP` 临时表，且只在单个事务内使用 |
| 会话级 advisory lock | Never | 改用事务级 `pg_advisory_xact_lock()` |
| SQL 级 `PREPARE` / `EXECUTE` / `DEALLOCATE` | Never | 使用驱动的协议级 prepared statement（3.4 节） |
| `LOAD` 语句 | Never | 不支持，必要时直连 |
| `NOTIFY` | 允许 | — |
| `ON COMMIT DROP` 临时表 | 允许 | — |
| 协议级 prepared plan | 允许 | 需要 `max_prepared_statements > 0` |

尤其 `SET` 和临时表，Hibernate 或 Spring 常会在你不注意时用到。比如在 `@Transactional` 之外执行 `SET LOCAL statement_timeout` 或 `SET search_path`，指望同一请求的下一条查询受用 —— 中间服务器连接可能已经转给别的客户端，设置就失效了或者漏给了别人。`SET LOCAL` 只在事务内有效，和事务池化很配；会话级 `SET` 则用启动参数、`track_extra_parameters` 或 `server_reset_query_always` 等手段处理。

### 3.4 协议级 prepared statement 与 PGBOUNCER_{id}

PostgreSQL JDBC 驱动（pgjdbc）默认 `prepareThreshold=5`：同一条查询执行 5 次后升级为服务器端 prepared statement。事务池化下，下一个事务可能拿到另一个服务器连接，如果不处理，驱动就会报 `prepared statement "S_1" does not exist` 之类错误。只要 `max_prepared_statements`（默认值 **200**，自 1.24.0 起）不为 0，PgBouncer 就会在协议层接住它。

- PgBouncer 给每条客户端发来的 prepared statement 唯一查询字符串分配内部名 `PGBOUNCER_{unique_id}`，转发前把客户端说的名字改成这个内部名。若分配到的服务器连接上还没有这条语句，会透明地先 prepare。
- `max_prepared_statements` 的值是每条服务器连接上维护的 LRU 缓存大小。设为 0 就关闭事务/语句池化下的 prepared statement 支持。取值要大于应用常用的语句数；值越大，PostgreSQL 和 PgBouncer 的内存占用越高（官方示例：1,000 个客户端、200 条唯一查询、平均 5kB，约 17MB）。
- SQL 级 `PREPARE`/`EXECUTE`/`DEALLOCATE` 不在追踪和改写范围内，会原样转给 PostgreSQL。例外是 `DEALLOCATE ALL` 和 `DISCARD ALL`，它们会按客户端清掉 PgBouncer 追踪的 prepared statement。

运营中经常撞到的错误是：

```
ERROR: cached plan must not change result type
```

同一条查询字符串被多个客户端期望了不同的参数或结果类型时，或者 —— 最常见地 —— **DDL 迁移加了列或改了列类型时**，PostgreSQL 判断已有 prepared statement 的结果类型变了而抛出的错误。官方文档建议的解法是在迁移之后到 admin 控制台执行 `RECONNECT`，让服务器连接重新 prepare。若配合零停机迁移，在 [零停机数据库迁移实战](/zh/posts/zero-downtime-schema-migration/) 的 Expand-Contract 流程末尾加上 `RECONNECT`（或排空对应连接池）。

替代方案是在 JDBC URL 上加 `prepareThreshold=0`，完全不用服务器端 prepared statement。这样免去了类型变化错误和 `PGBOUNCER_{id}` 缓存问题，但每次执行都要重新解析、规划，也损失了 PgBouncer prepared statement 的好处（多客户端共享一次解析）。先按默认值（threshold 5、`max_prepared_statements = 200`）运行，只在类型频繁变更或动态 SQL 很多的场景下再考虑 `prepareThreshold=0`，这个顺序更稳妥。

### 3.5 HikariCP + PgBouncer 的连接池分层

两层都有连接池，所以要分好角色：**HikariCP 每个应用实例小一点，PgBouncer 的 `default_pool_size`（默认 20）把 PostgreSQL 前面的连接收拢**。

```ini
; pgbouncer.ini (主库前面)
[databases]
app = host=primary.db.internal port=5432 dbname=app pool_size=80

[pgbouncer]
listen_port = 6432
pool_mode = transaction
default_pool_size = 80
max_client_conn = 2000
max_prepared_statements = 200
```

- 例如 20 个应用实例 × Hikari `maximum-pool-size: 10`，客户端连接最多 200。PgBouncer `pool_size = 80` 则 PostgreSQL 实际打开的服务器连接不超过 80。按 `max_connections`（通常几百）和内存（每条连接的 `work_mem` 等）来定 `default_pool_size`。
- PgBouncer 对 **每个用户/数据库组合** 应用 `default_pool_size`，可用 `[databases]` 中的 `pool_size` 覆盖。主库和副本通常各配一套 PgBouncer（或 `host=` 不同的两个 `[databases]` 条目）。PgBouncer 自己不会区分读写做路由 —— 往哪个节点发由应用决定。
- 用 `pool_idle_timeout`（1.26.0 新增）清理空闲连接，用 `query_wait_timeout` 限制等待。是否吸收瞬时峰值由 `reserve_pool_size`（默认 0）决定。
- 负载突增时，PgBouncer 的排队和 HikariCP 的 `connectionTimeout`（默认 30 秒）不一致就会冒出查不出原因的超时。要一起看 `connection-timeout` 和 `query_wait_timeout`，池大小和超时层级按 [超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/) 的原则定。开虚拟线程后并发上升、池竞争加剧，也顺带看看 [Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/) 的池大小一节。

```mermaid
flowchart TD
  APP["Spring Boot 4.2 应用<br/>HikariCP small pool"] --> PROXY["LazyConnectionDataSourceProxy<br/>setReadOnlyDataSource"]
  PROXY -->|"写事务"| HP["Primary Hikari<br/>maximum-pool-size 10"]
  PROXY -->|"readOnly 事务"| HR["Replica Hikari<br/>maximum-pool-size 10"]
  HP --> PB1["PgBouncer Primary<br/>pool_mode transaction<br/>pool_size 80"]
  HR --> PB2["PgBouncer Replica<br/>pool_mode transaction<br/>pool_size 80"]
  PB1 --> PG1["PostgreSQL Primary"]
  PG1 -->|"流式复制"| PG2["PostgreSQL Replica<br/>hot standby"]
  PB2 --> PG2
```

## 4. 度量复制延迟（Replication Lag）与 hot standby 冲突

### 4.1 用 LSN 量延迟

PostgreSQL 流式复制用 LSN（Log Sequence Number）表示 WAL（Write-Ahead Log）的位置。主库当前位置与副本已回放（replay）位置之差，就是复制延迟。

- 主库：`pg_current_wal_lsn()` —— 当前 WAL 写入位置
- 副本：`pg_last_wal_replay_lsn()` —— 最后回放位置；`pg_last_wal_receive_lsn()` —— 流上最后接收位置
- `pg_wal_lsn_diff(lsn_a, lsn_b)` —— 返回两个 LSN 的字节差

主库的 `pg_stat_replication` 视图能分阶段看到每个副本的进度：

```sql
-- 在主库执行
SELECT application_name,
       client_addr,
       state,
       sent_lsn, write_lsn, flush_lsn, replay_lsn,
       pg_wal_lsn_diff(sent_lsn, replay_lsn) AS replay_bytes_behind,
       replay_lag
FROM pg_stat_replication;
```

| 列 | 含义 |
|---|---|
| `sent_lsn` | 主库发给副本的位置 |
| `write_lsn` | 副本写入操作系统的位置 |
| `flush_lsn` | 副本刷到磁盘（持久化）的位置 |
| `replay_lsn` | 副本实际回放、查询可见的位置 |
| `replay_lag` | 最后一次事务提交与副本应用之间的时间间隔（interval） |

读一致性要看的是 **`replay_lsn`**。到了 `flush_lsn` 还没回放，数据对查询仍然不可见。监控上把 `pg_wal_lsn_diff(sent_lsn, replay_lsn)`（字节）和 `replay_lag`（时间）一起看，超阈值告警。副本侧可用 `SELECT pg_last_wal_replay_lsn(), pg_is_in_recovery();` 自查。

### 4.2 now() - pg_last_xact_replay_timestamp() 的坑

老牌的延迟查询是 `SELECT now() - pg_last_xact_replay_timestamp()`。这个函数返回副本最后回放事务的 **提交时间戳**，在主库事务持续推进时能较好反映延迟。可在 **空闲的主库** 上，没有新提交，这个值会持续变大。夜间流量断掉后系统弹出“复制延迟 3 小时”告警，就是典型的误报。

所以延迟判断以 LSN 差值为准，`pg_last_xact_replay_timestamp()` 只在“最近有事务”的前提下当参考。还要一起看副本是否已经不在恢复状态（`pg_is_in_recovery() = false` 或连接断开）。

### 4.3 max_standby_streaming_delay 与 hot_standby_feedback

副本上跑着读查询的同时回放 WAL，就会起冲突。例如查询还攥着某些行，主库的 VACUUM 想清理它们；或者回放到了 `DROP TABLE` 这类 DDL。PostgreSQL 会延迟回放等查询，但有上限。

- **`max_standby_streaming_delay`** —— 流式复制中允许延迟回放的最长时间。默认 **30 秒**，`-1` 表示无限等待。超过后副本为强行回放会取消冲突查询：

  ```
  ERROR: canceling statement due to conflict with recovery
  ```

  （以 SQLSTATE `40001`、`serialization_failure` 抛给应用。）
- **`max_standby_archive_delay`** —— WAL 归档恢复路径的同样上限（默认 30 秒）。
- **`hot_standby_feedback = on`** —— 副本在 WAL 接收端发出的反馈消息里带上自己最老的 `xmin`（以及 catalog xmin）告诉主库。主库 VACUUM 不会清掉比它更老的行，就不会和副本查询冲突。发送间隔是 **`wal_receiver_status_interval`**（默认 **10 秒**）。

代价很明确：开了 `hot_standby_feedback`，副本查询不被取消，但长时间的读查询会挡住主库的 dead tuple 清理，把 **bloat** 养大。VACUUM 清不掉旧行，表和索引膨胀，膨胀又拖慢扫描，形成恶性循环。Bloat 管理和 autovacuum 调优见 [PostgreSQL VACUUM与Autovacuum实战](/zh/posts/postgresql-vacuum-autovacuum-tuning/)，表清理与保留周期见 [PostgreSQL分区与数据保留实战设计](/zh/posts/postgresql-partitioning-retention-design/)。

实战有三种选择：

1. **默认（流式延迟 30 秒，feedback off）** —— 只把短在线查询发到副本，冲突很少见，最简单。
2. **分析、报表类长查询放专用副本** —— 只在那台副本上设 `max_standby_streaming_delay = -1` 和 `hot_standby_feedback = on`，并监控主库 bloat。长查询用 `statement_timeout` 封顶。
3. **冲突时应用重试** —— 收到 `40001` 后短退避重试主库或其他副本。重试策略按 [熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)。

## 5. Read-Your-Own-Writes（RYOW）与安全回退设计

### 5.1 刚写完就读不到的数据

开了读写分离，用户最先抱怨的就是 **写后立即读**。用户改完资料点保存，重定向后的页面从副本读，显示了旧值。支付完成了，订单详情却显示“没有订单”。这发生在写提交到主库之后、WAL 送到副本并回放之前的短窗口里（通常几毫秒到几百毫秒，受负载、GC、网络影响可达数秒）。防止它的性质叫 **Read-Your-Own-Writes（RYOW）**：“我自己写的东西，自己再读时一定看得到。”

解法不是单一机制，而是分层叠加：决定写后 **从哪里读** 的路由控制（TTL 锁定、LSN 水位）、抹掉写读间隙的复制选项（`synchronous_commit = remote_apply`），以及副本异常时安全退回的兜底。

### 5.2 方法一 —— 短 TTL 锁定

最简单的做法是“刚写过的用户暂时从主库读”。写提交后在 Redis、会话或 Cookie 里留一个短 TTL 的标记，路由判断时见到标记就走主库而不是副本。

```java
// 写提交之后
redis.opsForValue().set("rw:pin:" + userId, "1", Duration.ofSeconds(5));

// 读路由
boolean pinned = redis.hasKey("rw:pin:" + userId);
if (pinned) {
    return TransactionDefinition.PROPAGATION_REQUIRES_NEW;  // 走主库的 readOnly=false 事务
}
```

- **TTL 要比复制延迟上限更长**。平时 100ms，5 秒足够；但延迟瞬间飙到 3 秒，TTL 内仍可能读到旧值。所以锁定只是粗略的安全网，精确保证靠 LSN 水位或 `remote_apply`。
- 锁定的粒度要定：用户、会话还是请求。按用户，所有标签页和设备的读都去主库，影响面广；按请求（Cookie）则范围窄。
- 读方法本身已经开了 `@Transactional(readOnly = true)` 时，看到锁定也还是去副本。锁定时需要关掉 readOnly，或从外层强制路由到主库。

### 5.3 方法二 —— LSN 水位路由

不猜“我的写有没有到副本”，而是 **用 WAL 位置精确核对**。写事务提交后立刻把当时主库的 WAL 位置存成水位。读时若副本的回放位置（`pg_last_wal_replay_lsn()`）不小于水位，说明副本已应用这笔写，可以用副本读；否则走主库或稍等。

```java
// 1) 写提交后立刻记录水位
String watermark = jdbcTemplate.queryForObject(
    "SELECT pg_current_wal_lsn()::text", String.class);
redis.opsForValue().set("ryow:lsn:" + userId, watermark, Duration.ofSeconds(30));

// 2) 在副本连接上比较回放位置
Boolean caughtUp = replicaJdbcTemplate.queryForObject(
    "SELECT pg_last_wal_replay_lsn() >= ?::pg_lsn", Boolean.class, watermark);

if (!Boolean.TRUE.equals(caughtUp)) {
    // 回退主库，或稍等后再检查
}
```

设计时记住几个细节：

- **LSN 比较只在同一个 PostgreSQL 集群内才有意义。** 不同集群、不同实例的 LSN 无法比较。反过来同一集群的 LSN 是集群级通用的，副本回放到水位以上，意味着更早的全部 WAL（包括自己的提交）都已应用。
- **`pg_current_wal_lsn()` 是 WAL 写入位置。** 默认 `synchronous_commit = on` 时 `COMMIT` 返回意味着提交 WAL 已刷到主库磁盘。`synchronous_commit = off` 时提交是异步写的，`COMMIT` 返回时的 LSN 与实际提交记录的 LSN 可能对不上 —— 用 `synchronous_commit = off` 很难精确保证 RYOW。
- **比较的回放位置和实际查询必须在同一个副本上执行。** 多副本放在负载均衡或 PgBouncer 池后面时，核对 LSN 的副本和读数据的副本可能不是同一台。要把副本固定下来（一个池对应一个副本），或在应用里按副本分别记录位置再比较。
- 也可以用主库 `pg_stat_replication` 里的 `replay_lsn` 作参照，但由副本自己返回 `pg_last_wal_replay_lsn()` 更新更准。
- 水位若在限定时间内追不上（复制停滞），不要无限等，直接回退主库（5.5 节）。

```mermaid
sequenceDiagram
  participant C as 客户端
  participant A as 应用
  participant P as Primary
  participant R as Replica
  C->>A: 保存资料
  A->>P: UPDATE 提交
  P-->>A: OK
  A->>P: pg_current_wal_lsn()
  P-->>A: 0/1A2B3C0 · 保存水位
  C->>A: 重新读取资料
  A->>R: pg_last_wal_replay_lsn() >= 水位?
  R-->>A: 尚未追上
  A->>P: 从主库读并返回
  Note over A,R: 后续读取等到副本追上就用副本
```

### 5.4 方法三 —— synchronous_commit = remote_apply

也可以直接消除延迟窗口。PostgreSQL 的 `synchronous_commit` 决定事务提交要等到哪一步。

| 设置 | 提交等待的位置 | RYOW 保证 |
|---|---|---|
| `off` | 仅本地 WAL 写入（异步 flush） | 无 |
| `local` | 主库磁盘 flush | 无（滞后副本延迟） |
| `on`（默认） | 同步副本的 **flush**（写入磁盘） | 已 flush，但可能还没回放 |
| `remote_write` | 同步副本的 OS write | 可能还没回放 |
| `remote_apply` | 同步副本的 **replay（回放）** | 该提交之后在这台副本上的读一定看得到 |

设为 `synchronous_commit = remote_apply` 后，提交要等到同步副本 **应用（回放）** 才返回，因此提交之后再读这台副本一定看得到新值。代价如下：

- **延迟** —— 每次提交多一个网络往返加副本回放时间。本地提交 1~2ms，到了 `remote_apply` 可能是数毫秒到数十毫秒，直接拉低写吞吐。
- **可用性** —— `synchronous_standby_names` 指定的同步副本不可用时，提交会一直等。要定好运维策略（改 `synchronous_standby_names` 或重新加载切到异步），别让副本故障变成写停止。
- **范围** —— 通常只有一台同步副本，第二台仍是异步，照样会滞后。

所以与其全局 `synchronous_commit = remote_apply`，更现实的是只对少数不能丢的事务在会话级用 `SET LOCAL synchronous_commit = remote_apply`。比如支付完成这种“提交后必须立刻可见”的写。

### 5.5 副本故障・延迟时的回退

副本挂了或延迟超过阈值还继续把读发过去，要么报错要么旧数据堆积。反过来把所有读一股脑发给主库，主库同时扛写和读，可能 **连写一起变慢形成级联故障**。要用闭环来设计。

```mermaid
flowchart TD
  Q["读请求"] --> RO{"是 Spring readOnly 事务吗?"}
  RO -->|"否"| P1["Primary"]
  RO -->|"是"| PIN{"有写后锁定吗?"}
  PIN -->|"有"| P2["Primary"]
  PIN -->|"没有"| CB{"副本熔断器闭合?<br/>lag 低于阈值?"}
  CB -->|"否 · 故障或延迟"| P3["回退 Primary<br/>+ 记录状态"]
  CB -->|"是"| WM{"副本追上<br/>LSN 水位了吗?"}
  WM -->|"是 · 无水位"| R1["Replica"]
  WM -->|"否"| W{"短等待内<br/>能追上吗?"}
  W -->|"能"| R1
  W -->|"不能"| P4["回退 Primary"]
```

- **健康检查与阈值** —— 定期检查每台副本的 `pg_is_in_recovery()`、连接状态、`replay_lag` 或 `pg_wal_lsn_diff` 字节数。超阈值（例如 `replay_lag > 2 秒` 或连续 N 次错误）就打开熔断。
- **熔断器** —— 把副本调用包在 [熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/) 的状态机里（half-open 间歇探测）。打开期间回退主库。
- **别让回退压垮主库** —— 回退不能同时涌向所有读。根据主库余量设回退比例上限，回退时用缓存或静态响应减负，不拿重试放大失败的读。熔断重新闭合时要逐步把流量放回副本（hysteresis）。
- **读的优先级** —— 库存核对这类对准确性敏感的读一开始就发主库，只有列表、搜索这类容忍延迟的读发副本，回退逻辑会简单得多。多租户系统还要把路由和租户隔离模型一起设计（[多租户实战设计](/zh/posts/multitenancy-architecture-design/)）。
- **可观测性** —— 记录路由结果（Primary/Replica 比例）、回退次数、因未达水位而等待或回退的时间、冲突取消（`40001`）次数。索引或查询计划不好会让副本查询变长，hot standby 冲突和 bloat 一起恶化，先用 [PostgreSQL索引实战设计](/zh/posts/postgresql-index-design/) 的标准把查询打磨好。

## 6. 结语 —— 上线前检查清单

- **路由真的生效了吗** —— 只放 `AbstractRoutingDataSource` 的话，`doBegin` 先拿连接，全部走主库。要套 `LazyConnectionDataSourceProxy`，或 6.1.2+ 用 `setReadOnlyDataSource(replica)`，并用副本的 `pg_stat_activity` 核对。
- **检查事务边界** —— 外层 `readOnly` 事务里的 `REQUIRED` 写会走副本然后失败。`REQUIRES_NEW` 占两份连接，要和池大小一起看。还要检查自调用、`SUPPORTS`、OSIV（`open-in-view=false`）。
- **readOnly 是一份约定** —— FlushMode 会变成 `MANUAL`，UPDATE 被静默忽略。副本要真正只读（hot standby）。
- **PgBouncer 1.26.2 及以上** —— 2026-12-15 版本修了十个 CVE（包括 prepared statement 重复释放 CVE-2026-145681、事务池化数据包串流 CVE-2026-145683）。`max_prepared_statements` 默认值 200 从 1.24.0 起。
- **避开事务池化的 Never 功能** —— 会话 `SET`、`LISTEN`、`WITH HOLD` 游标、`PRESERVE ROWS` 临时表、会话级 advisory lock、SQL 级 `PREPARE`。分别改成启动参数、`SET LOCAL`、`pg_advisory_xact_lock()`、`ON COMMIT DROP`。DDL 后出现 `cached plan must not change result type` 时考虑 `RECONNECT`。
- **连接池分两层** —— HikariCP 每实例小一点（如 10），PgBouncer `default_pool_size` 把 PostgreSQL 前面收拢。主库、副本各配一套 PgBouncer。
- **延迟用 LSN 量** —— `pg_wal_lsn_diff(sent_lsn, replay_lsn)` 与 `replay_lag`。`now() - pg_last_xact_replay_timestamp()` 在空闲主库上会虚假变大。
- **为 hot standby 冲突做设计** —— `max_standby_streaming_delay` 默认 30 秒，超过则以 `40001` 取消查询。`hot_standby_feedback = on` 减少取消，却会养大主库 bloat（`wal_receiver_status_interval` 默认 10 秒）。
- **用分层守住 RYOW** —— 短 TTL 锁定 → LSN 水位比较 → 必要时 `synchronous_commit = remote_apply`（延迟与可用性取舍）→ 副本故障时熔断回退主库（含防过载）。

读写分离不是“多加一台数据库”，而是用代码和配置去处理 **事务边界、会话限制、复制的时差**。只确认路由能跑就往前走，第 5 章的 RYOW 问题会在生产爆发；PgBouncer 全用默认值，会在 prepared statement 和会话功能上绊倒。把四个点 —— 获取连接的时机、传播、PgBouncer 池化、复制延迟 —— 依次过一遍，分离架构就会安静得多。

相关阅读：[Spring @Transactional实战指南](/zh/posts/spring-transactional-pitfalls/)、[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)、[Spring Boot 4 虚拟线程](/zh/posts/spring-boot-4-virtual-threads/)、[多租户实战设计](/zh/posts/multitenancy-architecture-design/)、[PostgreSQL索引实战设计](/zh/posts/postgresql-index-design/)、[PostgreSQL VACUUM与Autovacuum实战](/zh/posts/postgresql-vacuum-autovacuum-tuning/)、[PostgreSQL分区与数据保留实战设计](/zh/posts/postgresql-partitioning-retention-design/)、[分布式锁实战设计](/zh/posts/distributed-lock-design/)、[零停机数据库迁移实战](/zh/posts/zero-downtime-schema-migration/)、[熔断器与重试实战设计](/zh/posts/circuit-breaker-and-retry-design/)。
