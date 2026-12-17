---
layout: post
title: "多租户实战设计：PostgreSQL RLS、Hibernate 7与缓存分离"
summary: "对比数据库、schema与共享表三种隔离模型，讲清PostgreSQL RLS的FORCE、NULLIF与SET LOCAL陷阱、Hibernate 7 @TenantId的局限，以及缓存、锁与对象键的隔离。"
image: /img/og/multitenancy-architecture-design-zh.png
image_alt: "多租户实战设计：PostgreSQL RLS、Hibernate 7与缓存分离"
category: 开发
lang: zh
ref: multitenancy-architecture-design
permalink: /zh/posts/multitenancy-architecture-design/
---

<dl class="facts">
  <div><dt>隔离模型</dt><dd>3种</dd></div>
  <div><dt>租户设置</dt><dd>SET LOCAL</dd></div>
  <div><dt>查询计划</dt><dd>InitPlan</dd></div>
  <div><dt>防御层</dt><dd>双层</dd></div>
</dl>

## “A 公司的管理后台出现了 B 公司的发票”

做 SaaS 久了，总会收到这样的反馈。所有表都有 `tenant_id`，查询接口也都带了条件。但一次临时用 `JdbcTemplate` 写的结算报表漏掉了 `where tenant_id = ?`。第一页按时间倒序显示的是自己公司的发票，谁也没看出异常，翻到第二页时出现了别家公司的发票号。

顺着原因查下去，泄漏点不止一个。

1. **报表查询** — 不是 JPA 生成的 SQL，而是手写的，所以没有租户条件。
2. **Redis 缓存键** — 键写成了 `invoice:list:page:2`，没带租户，一家公司的结果存了进去，另一家公司的请求正好命中。
3. **异步导出任务** — `@Async` 切过去的线程里 `ThreadLocal` 租户是空的，解析器拿到 null，回退到了第一个租户。

多租户不是“在表里加一列 `tenant_id`”就结束了。**同一个事实（这次请求属于哪个租户）被多个层用不同方式记住，而每一层泄漏的方式都不一样。** 本文先按真实成本比较三种数据隔离模型，再讲如何把 PostgreSQL RLS 作为第二道防线正确建立起来、Hibernate 7 与 Spring Boot 4 中的实现，最后是数据库之外（缓存、锁、限流、文件、日志）的隔离。

索引部分见[PostgreSQL 索引实战设计](/zh/posts/postgresql-index-design/)，表结构变更见[零停机 schema 迁移](/zh/posts/zero-downtime-schema-migration/)，缓存见[Redis 缓存实战设计](/zh/posts/redis-cache-design/)，连接池见[超时与连接池实战设计](/zh/posts/timeout-and-connection-pool-design/)，实体加载方式见[JPA N+1 与抓取策略实战设计](/zh/posts/jpa-n-plus-one-and-fetch-strategy/)。

## 1. 三种数据隔离模型 —— 数据库 / schema / 共享表

### 1.1 三种模型与真实成本

| 模型 | 数据位置 | 隔离强度 | 昂贵之处 | 适用场景 |
|---|---|---|---|---|
| **独立数据库**（database-per-tenant） | 每个租户一个数据库实例 | 物理完全隔离 | 连接池、备份、监控、迁移都随租户数增长 | 法规或合同要求物理隔离；客户少而大 |
| **独立 schema**（schema-per-tenant） | 一个库内每个租户一个 schema | 按 schema 隔离 | 每个 schema 一遍 DDL、系统目录膨胀、`search_path` 切换 | 数百到数千租户，中等隔离要求 |
| **共享表**（共享表 + 区分列） | 一个 schema、一张表加 `tenant_id` | 行级（依赖应用与数据库策略） | 漏掉条件即泄漏，吵闹邻居 | 数万级租户，自助注册 |

**独立数据库真正的成本是连接，不是存储。** 每个租户一个连接池，连接数就与租户数成正比。一千个租户每个池 10 条连接就是一万条，而 PostgreSQL 的 `max_connections` 默认是 100（每条连接一个进程，实际上限在数百），于是 PgBouncer 之类成为前提，还要加“租户 ID → DataSource”的路由，以及把备份、恢复、升级重复 N 遍的运维成本。换来的是故障、备份、恢复的范围切到单个租户，以及允许租户之间使用不同的 schema 版本。

**独立 schema 会在切换处悄悄漏。** 同一条连接被多个租户共用，取连接时要用 `SET search_path` 或 `Connection.setSchema(...)` 切换，**归还时必须切回去**。不切回去，下一个请求就会看到别人的 schema。schema 数超过几千个之后，`pg_class`、`pg_attribute` 这类系统目录会变大，每个 schema 重复一遍同样的 DDL 也让 Flyway/Liquibase 的迁移时间线性增长。`search_path` 一变，该会话里缓存的执行计划也会失效而要重新生成（未限定名称指向了别的表）。另外每个 schema 都有各自的序列，**ID 不是全局唯一** —— 这也是缓存键、日志、队列消息必须带租户 ID 的又一个理由。

**共享表最便宜也最危险。** 一次 schema 变更、一个连接池、新增租户只是一行 `INSERT`。作为代价，漏掉那一行条件就是数据泄漏，一个租户的批量写入会挤占共享缓冲区、锁和连接，也就是吵闹邻居问题。开头的事故正是这个模型的典型失败。

### 1.2 如何选择

```mermaid
flowchart TD
  A["选择隔离模型"] --> B{"法规或合同要求<br/>物理隔离吗?"}
  B -->|"是"| C["独立数据库<br/>每个租户一个库"]
  B -->|"否"| D{"租户数达到<br/>数万级吗?"}
  D -->|"是"| E["共享表<br/>tenant_id + RLS"]
  D -->|"否"| F{"需要按租户区分的<br/>schema 版本或扩展?"}
  F -->|"是"| G["独立 schema<br/>schema-per-tenant"]
  F -->|"否"| E
  C --> H["任何模型都需要<br/>第二道防线"]
  G --> H
  E --> H
```

实际项目里往往不只选一种。常见形态是以共享表为主，把合同要求物理隔离的大客户单独放到独立数据库。这时**两条路径必须走同一套代码**，而“这次请求属于哪种模型”要在路由层决定，不能散落在各个服务方法里。判断一旦分散，那一刻就成了泄漏点。

## 2. PostgreSQL RLS —— 把第二道防线建对

在共享表模型下，挡住应用层条件遗漏的最后一道是**行级安全（RLS）**。但 RLS 不是“打开就行”的功能：有一处写错，查询就会悄悄返回 0 行，或者这张表上的所有查询都开始报错。下面按顺序来看。

### 2.1 只启用还不够 —— ENABLE、FORCE、角色

```sql
ALTER TABLE invoice ENABLE ROW LEVEL SECURITY;
ALTER TABLE invoice FORCE  ROW LEVEL SECURITY;   -- 对表owner同样生效
```

只加 `ENABLE` 时，**表 owner 会绕过策略**。生产环境里应用常常就用 owner 账号连接，于是“我们开了 RLS”经常只是 `ENABLE` 而没有 `FORCE`。加上 `FORCE` 之后 owner 也受策略约束。

更安全的结构是**用一个不拥有表的运行角色连接**。如果该角色是 `SUPERUSER`，或者带有 `BYPASSRLS` 属性，所有策略都会被忽略，所以要确认：

```sql
SELECT rolname, rolsuper, rolbypassrls
FROM pg_roles
WHERE rolname = 'app_rw';    -- 两者都必须是 false
```

启用 RLS 和创建策略只有**表 owner**能做，因此把迁移角色（owner）与运行角色（受策略约束）分开是自然而然的选择。

### 2.2 USING 与 WITH CHECK，以及默认拒绝

启用了 RLS 却没有任何策略时，结果是**默认拒绝**：看不到任何行，也改不了任何行。看上去像故障，其实是最安全的默认值。

```sql
CREATE POLICY tenant_isolation ON invoice
  FOR ALL
  USING      (tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid))
  WITH CHECK (tenant_id = (SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid));
```

- **`USING`** 过滤哪些已有行可以被读取、更新、删除。
- **`WITH CHECK`** 校验 `INSERT`、`UPDATE` 产生的**新行**。省略时默认与 `USING` 相同，正是这一条挡住了“把别的租户的行改写成自己租户”的 UPDATE。
- 多个策略默认按 **OR（permissive）**合并，`AS RESTRICTIVE` 按 **AND** 合并。
- **`TRUNCATE` 和 `REFERENCES`（外键）不受行级安全约束。** 运行角色若有 `TRUNCATE` 权限，就能无视租户清空整张表。要把这个权限去掉。
- 策略表达式在用户查询条件**之前**求值。例外是标记为 `leakproof` 的函数，优化器可以把这类函数提前求值。

### 2.3 current_setting 与空字符串陷阱

把租户 ID 作为会话变量（自定义 GUC）传递是标准做法。`current_setting('app.tenant_id', true)` 的第二个参数 `missing_ok = true` 表示“设置不存在时返回 `NULL` 而不是报错”。去掉它，未设置时会得到 `unrecognized configuration parameter`。

而这里有一个最容易踩的坑。

> **只要会话中对该名字执行过一次 `SET`，此后即使经过提交、回滚、`RESET`、`DISCARD ALL`，`current_setting('app.tenant_id', true)` 返回的都不是 `NULL`，而是空字符串 `''`。**

因为 GUC 不把 NULL 当作值。于是两处会悄悄出错。

- `''::uuid` 转换会报 `invalid input syntax for type uuid: ""`。策略里直接转型时，这条连接只要运过一次租户，**这张表上的所有查询都会失败**，而且报错里既没有表名也没有策略名。
- 用 `current_setting(...) IS NULL` 判断“没有租户”，或用 `COALESCE(current_setting(...), 'fallback')` 给默认值，都会**放过空字符串**，回退分支永远不会生效。

解决办法只有一个：**每次读取都套上 `NULLIF(..., '')`**，把“未设置”的两种写法合成一种。连接池按定义交出的都是“见过这个名字”的会话，所以开发环境的新会话永远复现不了，只在生产出现。

还有一点，`current_setting` 返回 `text`。与 `uuid` 列比较需要转型，漏了的话创建策略时就会被拒绝：`operator does not exist: uuid = text`。

### 2.4 SET LOCAL 与 PgBouncer —— 不要留在会话上

把租户放到会话上有两种写法，其中一种在连接池环境下就是泄漏。

```sql
SET app.tenant_id = '...';                        -- 会话级：危险
SET LOCAL app.tenant_id = '...';                  -- 事务级：安全
SELECT set_config('app.tenant_id', $1, true);      -- 事务级 + 参数绑定：推荐
```

- `SET`/`RESET` 是**会话级**。连接回到池里、另一个租户的请求借到它时，前一个租户的上下文还在。
- PgBouncer 的**事务池模式**下服务端连接按事务重新分配，官方功能表把 `SET`/`RESET` 标为**“Never”**。不是值留了下来，而是下一个客户端继承了别人的值。
- 务必**在显式事务内**使用 `SET LOCAL` 或 `set_config(..., true)`。第三个参数为 `true` 表示事务局部，而且值以参数绑定传入，不需要拼字符串。
- 自动提交状态下的 `SET LOCAL` 只活在那一条语句的隐式事务里，**没有任何效果**。“明明设置了却是 0 行”常常就是这个原因。

```mermaid
sequenceDiagram
    participant W as Web请求
    participant S as 服务层
    participant J as Hibernate
    participant P as PgBouncer
    participant D as PostgreSQL
    W->>S: 从访问令牌确定 tenantId
    S->>J: 开启事务
    J->>P: 请求连接
    P->>D: 分配一条服务端连接
    J->>D: SELECT set_config('app.tenant_id', $1, true)
    Note over D: 事务局部值，提交或回滚即消失
    J->>D: select ... from invoice where ...
    D-->>J: 只返回该租户的行
    J->>P: COMMIT
    P->>D: 回收连接，会话值回到默认
    Note over P,D: 同一条连接给下一个租户使用时没有上下文
```

### 2.5 索引与优化器 —— 策略变慢的地方

开了 RLS 之后“突然变慢”，原因通常是策略表达式的写法。

- **用标量子查询包起来。** 直接把函数写在条件里（`tenant_id = current_setting(...)::uuid`）会出现逐行按 `SubPlan` 重新求值的计划。包成 `(SELECT NULLIF(current_setting(...), '')::uuid)` 后，可以提升为整个查询只求值一次的 `InitPlan`。计划形态随版本和统计信息变化，请用 `EXPLAIN (ANALYZE, BUFFERS)` 确认。
- **`tenant_id` 必须在索引最前面。** 只有 `(created_at)` 时，租户条件进不了索引条件，只能在堆上过滤，小租户的查询会连带扫描大租户的行 —— 又是吵闹邻居。`(tenant_id, created_at DESC)` 是基准，唯一约束也应写成 `UNIQUE (tenant_id, invoice_no)`。
- **不要藏在视图后面。** PostgreSQL 视图默认 `security_invoker = false`，即按**视图 owner 的权限和 owner 的 RLS**执行。PG 15 及以上要写 `WITH (security_invoker = true)`，让调用方的策略生效。用于限制可见行的视图还应考虑 `security_barrier`。
- 把大租户用 `PARTITION BY LIST (tenant_id)` 单独切出去，也是同一个问题的另一种解法。分区裁剪与策略表达式相交的地方一定要用 `EXPLAIN` 确认。

## 3. Hibernate 7 与 Spring Boot 4

### 3.1 两个 SPI

Hibernate 7（`7.4.x` 系列）提供两套多租户契约，租户标识符类型都是泛型。

| 契约 | 包 | 作用 | 适用模型 |
|---|---|---|---|
| `CurrentTenantIdentifierResolver<T>` | `org.hibernate.context.spi` | 决定当前线程的租户 ID | 全部 |
| `MultiTenantConnectionProvider<T>` | `org.hibernate.engine.jdbc.connections.spi` | 按租户提供连接 | 独立数据库、独立 schema |

解析器里有两个可调项。

- `validateExistingCurrentSessions()` —— 返回 `true` 时，如果已打开会话的租户与本次解析值不同，就抛 `TenantIdentifierMismatchException`。能把“一次请求中途换了租户”的事故在开发阶段抓住。
- `isRoot(T)` —— 默认 `false`，用于表示可访问所有分区的根租户。

7.x 的 `MultiTenantConnectionProvider` 增加了读副本用的 `getReadOnlyConnection(T)` 与 `releaseReadOnlyConnection(T, Connection)`（7.2），以及告诉 Hibernate “本 provider 自己处理 schema / 只读模式”的 `handlesConnectionSchema()`、`handlesConnectionReadOnly()`。如果 provider 自己动连接，就要如实返回这两个值，避免 Hibernate 重复做同样的工作。

### 3.2 在 Spring Boot 4 中注册

Spring Boot 4 里这个回调换了包：**`org.springframework.boot.hibernate.autoconfigure.HibernatePropertiesCustomizer`**（不在 3.x 的 `org.springframework.boot.autoconfigure.orm.jpa` 下）。

```java
@Configuration
class MultiTenancyConfig implements HibernatePropertiesCustomizer {

    private final TenantIdentifierResolver resolver;               // CurrentTenantIdentifierResolver<String>
    private final MultiTenantConnectionProvider<String> provider;  // 仅独立数据库、独立 schema

    MultiTenancyConfig(TenantIdentifierResolver resolver,
                       MultiTenantConnectionProvider<String> provider) {
        this.resolver = resolver;
        this.provider = provider;
    }

    @Override
    public void customize(Map<String, Object> hibernateProperties) {
        hibernateProperties.put(
                MultiTenancySettings.MULTI_TENANT_IDENTIFIER_RESOLVER, resolver);
        hibernateProperties.put(
                MultiTenancySettings.MULTI_TENANT_CONNECTION_PROVIDER, provider);
    }
}
```

`MultiTenancySettings` 的值可以是实例、`Class` 或类名字符串。另外 Hibernate 启动时要读取 `DatabaseMetaData`，此刻还没有租户，这就是 `MultiTenantConnectionProvider.getAnyConnection()` 的用途，而该阶段用哪个租户由 `TENANT_IDENTIFIER_TO_USE_FOR_ANY_KEY` 指定。**`getAnyConnection()` 必须返回与租户无关的默认连接**，不要在那里切换到某个租户的 schema。

解析器这样写，要点是**不设回退**：

```java
@Component
class TenantIdentifierResolver implements CurrentTenantIdentifierResolver<String> {

    @Override
    public String resolveCurrentTenantIdentifier() {
        String tenantId = TenantContext.current();
        if (tenantId == null) {
            // 绝不回退到 "public" 或第一个租户。fail-closed。
            throw new IllegalStateException("tenant context is missing");
        }
        return tenantId;
    }

    @Override
    public boolean validateExistingCurrentSessions() {
        return true;   // 会话中途更换租户时抛 TenantIdentifierMismatchException
    }
}
```

### 3.3 @TenantId —— 方便，但覆盖不了三种路径

在共享表模型下，`@TenantId`（`org.hibernate.annotations.TenantId`）非常有力。

```java
@Entity
class Invoice {
    @Id @GeneratedValue Long id;

    @TenantId
    String tenantId;        // 应用不能直接 set

    String invoiceNo;
    Instant createdAt;
}
```

- 插入时按当前租户**自动填充**。
- JPQL/HQL 与 `findById` 会**自动加上** `tenant_id = ?`。用别的租户的 ID 调 `findById`，返回的是 `Optional.empty()` 而不是那行数据。

但它覆盖不到的路径还在。

1. **原生 SQL 与 `JdbcTemplate`。** Hibernate 7 指南写明：“Native SQL queries are not automatically filtered by tenant id; you'll have to do that part yourself.” `@Query(nativeQuery = true)`、报表、迁移脚本都属于这类。
2. **`@Async` 与线程池边界。** 租户上下文放在 `ThreadLocal` 上，任务切到别的线程就没了 —— 开头第三个泄漏正是如此。用 `TaskDecorator` 复制上下文，无法复制的路径要**抛异常（fail-closed）**。
3. **批处理、报表、读副本。** 不经过 Hibernate 或使用另一个 DataSource 的路径。

所以结论是“Hibernate 自动过滤 + 数据库策略”的双层配置。

```java
@Bean
TaskDecorator tenantAwareTaskDecorator() {
    return task -> {
        String tenantId = TenantContext.current();     // 提交线程的值
        return () -> {
            TenantContext.set(tenantId);
            try {
                task.run();
            } finally {
                TenantContext.clear();
            }
        };
    };
}
```

```mermaid
flowchart TD
  R["请求"] --> A["认证过滤器<br/>从令牌确定 tenantId"]
  A --> T["TenantContext<br/>ThreadLocal"]
  T --> H["第一层 · Hibernate @TenantId<br/>生成的 SQL 带 tenant_id"]
  H --> P["第二层 · PostgreSQL RLS<br/>策略最终强制"]
  P --> K["第三层 · 缓存、锁、文件键<br/>tenant 前缀"]
  T --> N["原生 SQL 与 JdbcTemplate"]
  N --> P
  T --> X["@Async 与批处理"]
  X --> D["TaskDecorator 传递上下文"]
  D --> P
```

### 3.4 schema-per-tenant 的实现

从 Hibernate 7.1 起，注册 `TenantSchemaMapper` 后 Hibernate 会对新取得的连接调用 `Connection.setSchema(...)`。自己实现 provider 时，取得与归还要成对处理。

```java
class SchemaPerTenantProvider extends AbstractMultiTenantConnectionProvider<String> {

    private final DataSource dataSource;

    SchemaPerTenantProvider(DataSource dataSource) {
        this.dataSource = dataSource;
    }

    @Override
    protected Connection getConnection(String tenantId) throws SQLException {
        Connection connection = dataSource.getConnection();
        try {
            connection.setSchema(schemaOf(tenantId));      // 切换 search_path
            return connection;
        } catch (SQLException e) {
            connection.close();
            throw e;
        }
    }

    @Override
    protected void releaseConnection(String tenantId, Connection connection) throws SQLException {
        try {
            connection.setSchema("public");                // 归还前复原
        } finally {
            connection.close();
        }
    }

    @Override public Connection getAnyConnection() throws SQLException {
        return dataSource.getConnection();                 // 无租户
    }

    @Override public void releaseAnyConnection(Connection connection) throws SQLException {
        connection.close();
    }

    @Override public boolean supportsAggressiveRelease() {
        return false;
    }

    @Override protected DataSource getDataSource() {
        return dataSource;
    }
}
```

`releaseConnection` 里的复原几乎就是这个实现的全部。漏掉它，从池里借到这条连接的下一个租户就会看到前一个租户的 schema。这个模型还要求整个应用接受**ID 不是全局唯一**这一事实。这里原生 SQL 靠 schema 自然隔离，但缓存键、日志、队列消息、外部 API 仍需带租户 ID。若需要全局唯一 ID，就用 TSID 或 UUIDv7 这类与租户无关的生成器。

### 3.5 RLS 上下文要在事务的第一条语句设置

共享表模型要用 RLS，`set_config` 必须在“取得连接之后、事务还活着的时候”执行。很容易想挂在连接获取的钩子上，但那时还没有事务，`SET LOCAL` 会失效。在事务内用 `JdbcTemplate` 执行，就会作用在那条连接上。

```java
@Component
class TenantTransaction {

    private final TransactionTemplate tx;
    private final JdbcTemplate jdbc;

    TenantTransaction(PlatformTransactionManager txManager, JdbcTemplate jdbc) {
        this.tx = new TransactionTemplate(txManager);
        this.jdbc = jdbc;
    }

    <T> T execute(Supplier<T> work) {
        String tenantId = TenantContext.require();
        return tx.execute(status -> {
            jdbc.queryForObject(
                    "select set_config('app.tenant_id', ?, true)", String.class, tenantId);
            return work.get();
        });
    }
}
```

同时使用 JPA 时，这第一条语句会先取得连接，之后的 EntityManager 在同一事务里复用同一条连接。与 `@Transactional` 的顺序难以对齐时，更安全的做法是放一个在事务开始后立即执行的拦截器，让**所有业务事务都经过这条路**。不需要租户的事务（schema 迁移、创建租户）单独走一条路径，用不受 RLS 约束的角色执行。

## 4. 数据库之外的隔离 —— 缓存、锁、限流、文件、日志

数据库隔离得再完整，**只要有一个缓存键漏了租户**，开头的第二个泄漏就会重现。把需要隔离的位置列成清单，并把构造键的代码集中到一处。

### 4.1 缓存键

```text
错误的键：  invoice:list:page:2
正确的键：  tenant:{tenantId}:invoice:list:page:2
```

用 Redis Cluster 时，为了让按租户的操作（多键、Lua）落在同一个槽，使用哈希标签 —— `{tenant:T1}:invoice:…`。失效也必须能按租户进行（删除租户、数据迁移时）。如果同时用 L1 缓存（Caffeine 之类），它的键也要带同样的前缀。策略细节见[Redis 缓存实战设计](/zh/posts/redis-cache-design/)。

### 4.2 分布式锁与限流

- **分布式锁的键**要带租户。`lock:invoice:1042` 在不同租户下是不同资源，只写 ID 会让租户之间无谓竞争；`lock:{tenantId}:invoice:1042` 才对。锁本身的实现见[分布式锁实战设计](/zh/posts/distributed-lock-design/)。
- **限流分两级**：租户桶（合同额度）与用户桶（个人滥用）。没有租户桶，一个租户的批处理就会吃掉全部额度，其他租户收到 429 —— 等于在应用层重现共享表模型的吵闹邻居。算法与 Lua 实现见[API Rate Limiting 实战设计](/zh/posts/api-rate-limiting-design/)。

### 4.3 文件与对象存储

- 对象键里带租户 —— `tenants/{tenantId}/invoices/2026/1042.pdf`。
- 签发 Presigned URL 之前，先校验**该用户是否可以访问该租户的这个对象**。URL 本身就是唯一凭据，谁拿到都能打开，签发时刻是唯一的控制点。
- 前面放 CDN 时，签名 URL 与缓存键都不得越过租户边界。上传校验与分片配置见[大文件上传与下载实战设计](/zh/posts/presigned-url-file-upload-design/)。

### 4.4 日志、链路、队列

| 位置 | 加什么 | 漏掉的后果 |
|---|---|---|
| 日志 | MDC `tenantId` | 无法追溯是哪个客户 |
| 链路 | span 属性 `tenant.id` | 慢请求找不到归属 |
| 队列消息 | 头 `tenantId` | 消费者在没有上下文的情况下执行 |
| Outbox | `tenant_id` 列 | 重新投递时丢失租户 |
| 批处理 | 租户循环 + 每轮新事务 | 一个租户失败全部回滚 |

消费者侧要从消息头恢复上下文，没有头就不处理（fail-closed）更安全。客服与内部运维工具的跨租户查询用**独立角色与审计日志**分开。“管理员看全部”直接给应用角色，RLS 就形同虚设。

## 5. 开通、迁移、删除

- **新增租户** —— 共享表是一行，独立 schema 是一次建 schema 加 DDL，独立数据库是开库。后两种的开通会变成“发布操作”，不自动化的话新合同就排在研发队列里。
- **表结构变更** —— 共享表一次，独立 schema 按 schema 数，独立数据库按库数。独立 schema 上千个时迁移时间按比例变长，还需要找出中途失败的 schema 的流程。零停机的规则（锁队列、`lock_timeout`、Expand-Contract）与[零停机 schema 迁移实战](/zh/posts/zero-downtime-schema-migration/)相同。
- **删除租户** —— 一个事务做不完。数据库行、缓存、搜索索引、对象、备份、日志各有不同的生命周期。删除请求要留下“什么时间删了什么”的审计记录，并按合同约定与备份保留期的关系。
- **模型迁移** —— 把大客户从共享表迁到独立数据库时，ID 原样保留可能与其他租户冲突。迁移计划里要一起安排 ID 重映射以及缓存、队列旧键的清理。

## 6. 小结 —— 按层检查

- **模型** —— 法规要求物理隔离就用独立数据库，租户量大就用共享表，中间用独立 schema。混合形态把路由集中在一层。
- **RLS** —— `ENABLE` + `FORCE`，用非 owner 的运行角色，禁 `SUPERUSER`、`BYPASSRLS`，去掉 `TRUNCATE` 权限，显式写 `WITH CHECK`。
- **租户注入** —— 不用 `SET`。事务内用 `set_config(..., true)` 或 `SET LOCAL`。读取一律 `NULLIF(current_setting(...), '')`。
- **性能** —— 策略表达式用 `(SELECT …)` 包成 `InitPlan`，索引以 `(tenant_id, …)` 开头，唯一约束也用 `(tenant_id, …)`，视图加 `security_invoker = true`。
- **Hibernate** —— 解析器不回退、fail-closed，开启 `validateExistingCurrentSessions()`，把原生 SQL 与 `@Async` 当作不受自动过滤覆盖，用 RLS 兜底。
- **数据库之外** —— 缓存、锁、限流、对象键带租户前缀；日志、链路、队列带租户字段；运维工具用独立角色并留审计。

租户隔离不会靠一行代码完成。但只要知道**哪一层会漏什么**，每加一个功能时就能问一句“这条路径由哪道防线兜住”。这个提问成为习惯之后，开头那种事故大多会在发布之前被发现。
