---
layout: post
title: "JPA N+1问题与抓取策略实战：JOIN FETCH、@BatchSize、@EntityGraph与Hibernate 7"
summary: "40笔订单的列表发出了81次查询。从EAGER默认值到JOIN FETCH、@EntityGraph、@BatchSize、DTO投影，以及Hibernate 7.4的集合分页改进，用SQL与代码梳理实战选择标准。"
image: /img/og/jpa-n-plus-one-and-fetch-strategy-zh.png
image_alt: "JPA N+1问题与抓取策略实战：JOIN FETCH、@BatchSize、@EntityGraph与Hibernate 7"
category: 开发
lang: zh
ref: jpa-n-plus-one-and-fetch-strategy
permalink: /zh/posts/jpa-n-plus-one-and-fetch-strategy/
---

<dl class="facts">
  <div><dt>ToOne默认</dt><dd>EAGER</dd></div>
  <div><dt>ToMany默认</dt><dd>LAZY</dd></div>
  <div><dt>批量大小</dt><dd>100</dd></div>
  <div><dt>Hibernate 7.4</dt><dd>可分页</dd></div>
</dl>

## “要40笔订单，却发了81次查询”

那是发货状态页面刚上线的日子。一页40笔订单，响应2.8秒。数一下SQL日志，有81行。

```
select o1_0.id, o1_0.member_id, o1_0.status, ... from orders o1_0 where o1_0.status=?
select m1_0.id, m1_0.name, ... from member m1_0 where m1_0.id=?     -- 40次
...
select i1_0.order_id, i1_0.id, i1_0.product_id, ... from order_items i1_0 where i1_0.order_id=?  -- 40次
...
```

1（根实体）+ 40（会员）+ 40（订单明细）= 81。代码里没有任何提示。`Order.member` 是 `@ManyToOne`，默认值就是 `EAGER`；`Order.items` 只在统计条数时碰了一次，却触发了40次延迟加载。页面看起来正常，测试也通过，在数据涨到一百万行之前没有人会发现。

N+1不是“忘记做的性能优化”，而是**没有写抓取计划、把决定权交给默认值的结果**。本文整理实战中真正会卡住的五个地方。

1. **`@ManyToOne` 默认是 `EAGER`，于是JPQL列表查询按行数发出了额外SELECT。**
2. **加上 `JOIN FETCH` 后，两个集合触发了 `MultipleBagFetchException`。**
3. **`Pageable` 与集合抓取一起使用时，没有 `LIMIT`，把全量读进内存再截断。**
4. **加了 `@EntityGraph`，却因为 `@Query` 里已有fetch而被静默忽略。**
5. **打开了 `@BatchSize`，但在带悲观锁的查询上完全不生效。**

## 1. 1+N来自默认值，不是“懒”

### 1.1 默认抓取类型地图

| 映射 | JPA默认 | 实战中看到的现象 |
|---|---|---|
| `@ManyToOne` | **EAGER** | 列表查询每行一次额外SELECT |
| `@OneToOne` | **EAGER** | 单笔走连接，列表每行一次额外SELECT |
| `@OneToMany` | LAZY | 被访问的那一刻按父对象数发SELECT |
| `@ManyToMany` | LAZY | 同上，还要连中间表 |
| `@OneToOne(mappedBy = …)` | EAGER | **即使写 `LAZY` 也会立即查询**（1.3） |

JPA规范把单一引用（ToOne）定为 `EAGER`，Hibernate作为实现遵守这个默认。Hibernate文档也明确给出了建议。

> The Hibernate recommendation is to statically mark all associations lazy and to use dynamic fetching strategies for eagerness. This is unfortunately at odds with the Jakarta Persistence specification …（Hibernate ORM User Guide, 12.2）

也就是说，基本规则是**把所有关联固定为 `LAZY`，在每次查询时写明抓取计划**。要抓住漏写 `@ManyToOne` 的代码，用ArchUnit之类的静态检查强制“实体所有关联字段都带 `fetch = LAZY`”比代码评审更持久。

### 1.2 `find()` 与JPQL使用不同的计划

同一个实体，读取方式不同，SQL也不同。这里 `Employee.department` 是 `EAGER`。

```java
Employee employee = entityManager.find(Employee.class, 1L);
```

```sql
select e.id, e.department_id, e.username, d.id
from employee e
left outer join department d on e.department_id = d.id
where e.id = 1
```

按ID直接获取时，**Hibernate可以自己决定计划**，于是把EAGER关联用连接一起取出。而JPQL以你写的计划为准。

```java
List<Employee> employees = entityManager.createQuery(
        "select e from Employee e where e.department.id = :id", Employee.class)
    .setParameter("id", 1L)
    .getResultList();
```

```sql
select e.id, e.department_id, e.username from employee e where e.department_id = 1
select d.id from department d where d.id = 1     -- 每行重复
```

文档的原话是：实体查询的抓取策略不能被覆盖，因此要保证在返回前取到EAGER关联，就需要secondary select。所以**没有 `JOIN FETCH` 的JPQL，会按行数发出额外SELECT**。N+1有一半来自这里。

```mermaid
flowchart TB
  Q["JPQL: select o from Order o"] --> R["只查根实体<br/>select ... from orders"]
  R --> E{"关联的抓取类型"}
  E -->|"EAGER (ToOne)"| S1["每行一次secondary select<br/>select ... from member where id=?"]
  E -->|"LAZY (ToMany)"| S2["等到访问集合时"]
  S2 --> S3["首次访问按父对象数发select<br/>select ... from order_items where order_id=?"]
  S1 --> N["1 + N 次查询"]
  S3 --> N
```

### 1.3 `@OneToOne(mappedBy)` 写了 `LAZY` 也不懒

双向一对一里，非拥有方（子表没有外键的一侧）无法创建代理。仅凭父对象的行，分不清“没有子对象（null）”和“有子对象（代理）”。所以即使写了 `fetch = LAZY`，也会**立即发出SELECT**。文档的说法是“Hibernate cannot honor this request since it cannot know whether the association is null or not”。

有四种解法。

- **从拥有方查询。** 以持有外键的实体为基准做页面。
- **单向 `@OneToOne` + `@MapsId`**，把外键放到主键上。
- **字节码增强 + `@LazyToOne(LazyToOneOption.NO_PROXY)`**，让字段本身延迟加载。
- 在那次查询里用 **`left join fetch`** 一起取出。

### 1.4 所以规则是这样

- 所有映射都用 `LAZY`。`EAGER` 只留给几乎总在二级缓存里的参照数据。
- 每个列表、详情查询都先确定“这个页面用哪些关联”，只在那次查询里取这些关联。
- 设置 `spring.jpa.open-in-view: false`，让视图层偷偷发生的延迟加载变成异常暴露出来（详见[@Transactional陷阱](/zh/posts/spring-transactional-pitfalls/)）。

## 2. `JOIN FETCH`：一次取回，但集合最多一个

### 2.1 `join fetch` 与 `left join fetch`

```java
// 内连接：没有子对象的父对象会从结果中消失
@Query("select o from Order o join fetch o.items where o.member.id = :memberId")
List<Order> findWithItems(@Param("memberId") Long memberId);

// 外连接：没有子对象也保留父对象
@Query("select o from Order o left join fetch o.items where o.member.id = :memberId")
List<Order> findWithItemsOrEmpty(@Param("memberId") Long memberId);
```

文档的表述很准确：“`join fetch` 只返回有关联对象的根实体，`left join fetch` 则包含没有关联对象的根实体。”在列表页面用 `join fetch`，**一笔明细都没有的订单会悄无声息地消失**——不是报错，而是行数变少，所以发现得很晚。

### 2.2 SQL对比

```sql
-- 81次查询：根 + 会员40 + 明细40
select o from Order o where o.status = 'SHIPPING'
select m from Member m where m.id = ...
...
select i from OrderItem i where i.order_id = ...

-- 1次查询：只取需要的关联
select o1_0.id, o1_0.status, m1_0.id, m1_0.name, i1_0.order_id, i1_0.id, i1_0.product_id
from orders o1_0
join member m1_0 on m1_0.id = o1_0.member_id
left join order_items i1_0 on i1_0.order_id = o1_0.id
where o1_0.status = 'SHIPPING'
```

fetch join 会覆盖关联的延迟设置。它不是取消延迟加载，而是让**这一次查询**立即取出关联。

### 2.3 从Hibernate 6起不再需要 `DISTINCT`

Hibernate 5之前，1:N 的 `join fetch` 会让父实体的**引用**按子行数重复。于是我们写 `select distinct`，为了不让 `distinct` 传到SQL，又加上 `hibernate.query.passDistinctThrough=false` 提示。

6.0迁移指南改变了这一点。

> Starting with Hibernate ORM 6 it is no longer necessary to use distinct in JPQL and HQL to filter out the same parent entity references when join fetching a child collection. The returning duplicates of entities are now always filtered by Hibernate. … `distinct` is always passed to the SQL query and the flag `QueryHints#HINT_PASS_DISTINCT_THROUGH` has been removed.

读的时候有两点很重要。

- **去重现在由Hibernate在内存里完成。** 如果保留 `select distinct`，这个 `distinct` 会**传到SQL**，让数据库再做一次排序和去重。没有收益只有成本，应该去掉。
- 残留的Hibernate 5提示，要么因为常量被删除而编译失败，要么被忽略。迁移时要一起清理。

当前的版本关系如下。

| Spring Boot | Hibernate ORM | 在本文中的含义 |
|---|---|---|
| 4.0（2025-11-20） | 7.1 → 7.2（4.0.1起） | 集合抓取 + 分页 = 内存分页 |
| 4.1（2026-06-10） | 7.4 | 集合抓取 + 分页交给数据库 |

### 2.4 `fetch join` 做不到的事

- **不能同时取两个集合**（3.1）。
- **集合抓取 + 分页**在7.4之前会在内存里截断（3.2）。
- **不能用在子查询里。** HQL指南写得很明确：“Fetch joins are disallowed in subqueries”。
- **对被fetch join的关联加 `where` 条件，集合可能只加载一部分。** 指南也警告“这样做通常是坏主意”。条件加在父对象上，需要子对象条件就另开一次查询。

## 3. 集合抓取的两堵墙

### 3.1 `MultipleBagFetchException`

在Hibernate里，没有 `@OrderColumn` 的 `List` 是**Bag**（无序、允许重复的集合）。两个Bag在一条查询里 `join fetch`，编译查询时就会抛异常。

```java
@Entity
public class Order {
    @OneToMany(mappedBy = "order") private List<OrderItem> items = new ArrayList<>();
    @ManyToMany private List<Tag> tags = new ArrayList<>();
}
```

```
org.hibernate.loader.MultipleBagFetchException:
  cannot simultaneously fetch multiple bags: [Order.items, Order.tags]
```

换成 `Set` 异常就消失了。但消失的只是异常。连接结果变成**父 × 子1 × 子2**的笛卡尔积。

| 父对象 | 明细 | 标签 | 连接结果行数 |
|---|---|---|---|
| 1,000笔 | 平均10个 | 平均20个 | **200,000行** |

一行有几十列的话，一次要读几十MB。带 `@OrderColumn` 的 `List` 会被当作List从而避开异常，但乘积一样。**目标不是让异常闭嘴，而是减少往返。**

实战有三种解法。

1. **只对一个集合用 `join fetch`，其余的用 `@BatchSize` 合并。** 改动最少、最安全。
2. **拆成两条查询。** 第一条取父对象和一个集合，第二条用 `in` 重新查同样的父对象来填充另一个集合。持久化上下文复用同一个实例，集合会接上去。
3. **重新确认页面是否真的需要两个集合。** 多数情况只需要数量或摘要，那答案就是DTO投影（第6节）。

```java
@Transactional(readOnly = true)
public List<Order> findWithItemsAndTags(List<Long> ids) {
    List<Order> orders = orderRepository.findWithItems(ids);      // 只fetch join items
    orderRepository.findWithTags(ids);                            // 只fetch join tags，同一持久化上下文
    return orders;
}
```

### 3.2 集合抓取 + 分页：`HHH90003004`

`Pageable` 与集合 `join fetch` 一起用，7.4之前无法在SQL上加 `LIMIT`。连接结果的行是**父 × 子**，不是父对象，截取10行可能把某个父对象的明细集合截断。Hibernate于是读全量、在内存里切，并留下警告。

```
HHH90003004: firstResult/maxResults specified with collection fetch; applying in memory
```

开发库只有40行，39ms结束，只留一行警告。生产到一百万行时，同一条查询会把整个连接结果读进来。所以要在开发、测试环境里把它变成异常。

```yaml
spring:
  jpa:
    properties:
      hibernate:
        query:
          fail_on_pagination_over_collection_fetch: true
```

这个设置从Hibernate 5.2.13起就有，**在7.4之前有效**。7.4起行为改变，多数数据库上这条警告本身不再出现。

**Hibernate 7.4（Spring Boot 4.1）的改进**——不再把限制直接加在连接结果上，而是先切出**父对象ID集合**，再只对这些父对象连接集合。

```sql
select o1_0.id, i1_0.order_id, i1_0.id, o1_0.status
from (
    select o1_0.id, o1_0.status
    from orders o1_0
    where exists (select 1 from order_items i1_0 where o1_0.id = i1_0.order_id)
    offset ? rows fetch first ? rows only
) o1_0
join order_items i1_0 on o1_0.id = i1_0.order_id
```

7.4文档的说法是：在支持子查询内limit与offset的数据库上，把 `limit` 或 `setMaxResults()` 分页与集合 `join fetch` 组合“已经是完全安全的”（Sybase ASE等除外）。想恢复旧行为，用 `org.hibernate.limitInMemory` 查询提示（几乎肯定对性能有害）。

```mermaid
sequenceDiagram
  participant APP as 应用
  participant H as Hibernate
  participant DB as PostgreSQL
  APP->>H: Pageable 10条 + join fetch items
  H->>DB: select 父列 from orders where exists (items) offset ? rows fetch first ? rows only
  DB-->>H: 父对象10条
  H->>DB: select ... from 父对象子查询 join order_items on order_id
  DB-->>H: 这10条的明细全部
  H-->>APP: Page 10条，集合完整
  Note over H,DB: 7.4之前不加LIMIT读整个连接，再在内存里截断
```

### 3.3 7.4之前：先切父对象ID

```java
public interface OrderRepository extends JpaRepository<Order, Long> {

    @Query("select o.id from Order o where o.status = :status order by o.createdAt desc, o.id desc")
    List<Long> findPageIds(@Param("status") OrderStatus status, Pageable pageable);

    @Query("select o from Order o left join fetch o.items where o.id in :ids order by o.createdAt desc, o.id desc")
    List<Order> findWithItemsByIds(@Param("ids") List<Long> ids);
}
```

先取一页ID，再用这10个ID一次取集合。两次查询，行数正好是这10笔的全部明细。关键是把相同的排序和 `id` 决胜条件写进两条查询（[游标分页](/zh/posts/cursor-pagination-design/)里有更多排序的讨论）。

## 4. `@EntityGraph`：不写JPQL也能声明的抓取计划

Spring Data JPA允许在方法上声明抓取计划，派生查询、`Specification`、`findAll` 都适用。

```java
public interface OrderRepository extends JpaRepository<Order, Long> {

    @EntityGraph(attributePaths = {"items"})
    List<Order> findByStatus(OrderStatus status);

    @EntityGraph(attributePaths = {"items", "items.product"})
    Optional<Order> findWithItemsById(Long id);
}
```

图中指定的关联用 **`LEFT OUTER JOIN`** 取出。与 `join fetch` 不同，它不需要JPQL字符串，因此也能用在 `Specification` 这种拼装查询的代码里——这在实战中很重要。

| 类型 | 图中的关联 | 不在图中的关联 |
|---|---|---|
| `EntityGraphType.FETCH`（默认） | 按EAGER处理 | **按LAZY处理** |
| `EntityGraphType.LOAD` | 按EAGER处理 | 遵循映射上的抓取类型 |

默认是 `FETCH`，这有两面。好的一面是**映射为 `EAGER` 的关联也能在这次查询里关掉**；坏的一面是**图里只写一个关联，其余EAGER关联会在这次查询里悄悄变成延迟加载**。要么把页面用到的关联全写进图里，要么把映射改成 `LAZY`、只用图来开启。

### 4.1 陷阱：`@Query` 里有 `fetch` 时会被忽略

```java
// EntityGraph被忽略，items不会被连接。
@EntityGraph(attributePaths = {"items"})
@Query("select o from Order o join fetch o.member where o.id = :id")
Optional<Order> findDetail(@Param("id") Long id);
```

这个行为报告在 [spring-data-jpa#3140](https://github.com/spring-projects/spring-data-jpa/issues/3140)。维护者回复的大意是“Spring Data确实会应用图，但Hibernate优先使用查询里已有的fetch”，随后作为外部项目问题关闭。**不会打印任何警告。** 所以把 `@EntityGraph` 和 `@Query` 混用时，必须在SQL日志里确认连接。更好的做法是不混：写 `@Query` 就直接写 `join fetch`，图只用于派生查询和 `Specification`。

### 4.2 集合图 + 分页是同一堵墙

`@EntityGraph(attributePaths = {"items"})` 配上 `Pageable`，同样会出现3.2的 `HHH90003004`。语法不同，本质仍是**集合抓取**。7.4及以后会应用与JPQL相同的子查询分页。

## 5. `@BatchSize`：把N+1变成 `N/size + 1`

如果页面不需要一次取全部子对象，但又要保留分页，批量抓取最实用。初始化延迟加载的代理或集合时，Hibernate把会话中同一角色的待初始化代理收拢起来，用一条 `IN` 取出。

```yaml
spring:
  jpa:
    properties:
      hibernate:
        default_batch_fetch_size: 100
```

```java
@OneToMany(mappedBy = "order")
@BatchSize(size = 100)
private List<OrderItem> items = new ArrayList<>();
```

```sql
select i1_0.order_id, i1_0.id, i1_0.product_id, ...
from order_items i1_0
where i1_0.order_id in (?, ?, ?, ... )     -- 40条一次取完
```

40条的列表变成 **1 + 1 = 2 次查询**。200条是 `1 + ceil(200/100) = 3` 次。全局设置作用于所有实体与集合，记住一个数值就覆盖全部。

### 5.1 注意：带 `LockModeType` 时批量抓取不生效

文档写得很直接。

> When `LockModeType` is different from `NONE` Hibernate will not execute a batch fetching so uninitialized entity proxies will not be initialized.

在带悲观锁（`PESSIMISTIC_WRITE`）或乐观锁的查询上访问关联，**批量抓取会悄悄失效**，N+1又回来了。需要锁的路径，就在那一条查询上用 `join fetch`，不要依赖批量。

### 5.2 `IN` 参数填充

批量抓取产生的查询，`IN` 列表长度每次都不同。数据库的执行计划缓存（statement cache）以SQL字符串为键，长度一变就是新计划。把长度对齐到2的幂可以缓解。

```yaml
spring:
  jpa:
    properties:
      hibernate:
        query:
          in_clause_parameter_padding: true
```

- 默认是 **`false`**。开启后3~4个变4个、5~8个变8个，直到32、64个。
- 多出来的位置在最新文档中**绑定 `null`**（旧文档描述为重复最后一个值）。结果不受影响。
- 收益主要出现在**有执行计划缓存的数据库**（Oracle、SQL Server、PostgreSQL的prepared statement）。没有缓存的数据库只是多了参数，反而吃亏。
- 元素很多时会膨胀：129个变成256个。批量大小定在100~1,000之间就不会超出这个范围。

### 5.3 怎么选大小

- **100是比较稳妥的默认值。** 首屏20~50条时，100就够一次往返。
- 不要超过1,000。Oracle对 `IN` 列表有1,000个表达式的限制（ORA-01795），数据库和驱动也有参数上限。
- 批量大小是**往返次数与单次读取行数之间的交换**。10的话40条要4次，100的话1次。

`@BatchSize` 最大的优点是**不与分页冲突**。它不是集合抓取，而是“稍后初始化时合并”，所以作为 `Pageable` 列表的默认策略很安全。

## 6. 只读的场景，不要把实体放进持久化上下文

列表、看板这类**不需要脏检查的查询**，把实体加载进来本身就是成本：要建快照、要参与变更检测、要进一级缓存。只选需要的列装进DTO，这些成本就消失了。

```java
public record OrderRow(Long id, String memberName, long itemCount) {}

public interface OrderRowRepository extends JpaRepository<Order, Long> {

    @Query("""
            select new com.example.order.OrderRow(o.id, m.name, count(i.id))
            from Order o
            join o.member m
            left join o.items i
            where o.status = :status
            group by o.id, m.name
            order by o.id desc
            """)
    List<OrderRow> findRows(@Param("status") OrderStatus status);
}
```

接口投影做同样的事。闭合投影（只定义需要的getter）不会额外增加连接。

```java
public interface OrderSummary {
    Long getId();
    String getMemberName();
    long getItemCount();
}
```

记住三点。

- **嵌套投影可能再次触发查询。** `OrderSummary.getMember()` 这样返回另一个投影时，要用日志确认SQL发了几次。
- **用 `group by` 加连接计数，就不必把集合装进内存。** 列表只需要“明细3条”时，这是最快的写法。
- **结果很大**时用 `Stream<T>` 配合 `@Transactional(readOnly = true)`；PostgreSQL还可以设置 `hibernate.jdbc.fetch_size`，避免一次读全部行（pgJDBC默认值0就是读全量）。再大的场景JdbcTemplate或jOOQ更合适。

## 7. 按场景选择与上线前检查清单

```mermaid
flowchart TB
  A["查询页面"] --> B{"是单笔详情吗"}
  B -->|"是"| C["find + join fetch<br/>ToOne可以多个"]
  B -->|"否"| D{"要一起显示集合吗"}
  D -->|"否"| E["DTO投影<br/>不加载实体"]
  D -->|"是"| F{"需要分页吗"}
  F -->|"否"| G["join fetch 一个<br/>其余用BatchSize"]
  F -->|"是"| H{"Hibernate 7.4以上吗"}
  H -->|"是"| I["join fetch + Pageable<br/>子查询分页"]
  H -->|"否"| J["父ID两次查询<br/>或BatchSize"]
```

| 场景 | 推荐 | 理由 |
|---|---|---|
| 单笔详情、多个ToOne | `find()` + `join fetch` 或 `@EntityGraph` | ToOne可以放进一条查询 |
| 1:N、无分页 | `left join fetch` 一个 + 其余 `@BatchSize` | 无笛卡尔积，往返最少 |
| 1:N、需要分页 | Hibernate 7.4以上的集合抓取分页，或父ID两次查询 | `LIMIT` 在数据库执行 |
| 两个以上集合 | 只fetch一个，其余 `@BatchSize` 或拆分查询 | `MultipleBagFetchException` 与乘积 |
| 只读列表、聚合 | DTO投影（record、interface） | 去掉实体、快照、脏检查成本 |
| 带锁的查询 | `join fetch`（批量抓取不生效） | `LockModeType ≠ NONE` |

上线前确认：

- [ ] 实体的所有关联都是 `LAZY` 吗？留下的 `EAGER` 写了理由吗？
- [ ] 数过列表API的SQL日志吗？行数和查询数没有成正比吗？
- [ ] 有没有在 `join fetch` 上加 `where`，导致集合只取了一部分？
- [ ] 有没有在一条查询里fetch两个集合（包括改成 `Set` 造成乘积的情况）？
- [ ] 还有 `Pageable` + 集合fetch的组合吗？7.4之前是否打开了 `fail_on_pagination_over_collection_fetch`？
- [ ] 有没有混用 `@EntityGraph` 与 `@Query` 的fetch？混用了是否在SQL里确认了连接？
- [ ] 定过 `default_batch_fetch_size` 吗？没有超过1,000吗？
- [ ] 需要锁的路径有没有依赖批量抓取？
- [ ] 列表响应是否直接序列化实体？是否转成DTO再跨过边界？
- [ ] 用和生产同规模的数据量过列表API吗？

## 结语

N+1不是“JPA慢”的故事，而是**没有为每次查询写抓取计划、让默认值替你做决定的结果**。把映射固定为 `LAZY`，每次查询只把页面用到的关联用 `join fetch`、`@EntityGraph`、`@BatchSize` 之一写明，数据增长时查询数就不会变。当页面看起来需要两个以上的集合时，往往意味着它真正想要的是**一行DTO**，而不是实体图。

相关阅读：[Spring @Transactional陷阱](/zh/posts/spring-transactional-pitfalls/)、[游标分页实战](/zh/posts/cursor-pagination-design/)、[超时与连接池实战](/zh/posts/timeout-and-connection-pool-design/)、[PostgreSQL索引实战](/zh/posts/postgresql-index-design/)。
