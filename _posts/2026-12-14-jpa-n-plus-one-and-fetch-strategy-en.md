---
layout: post
title: "JPA N+1 and Fetch Strategies in Practice: JOIN FETCH, @BatchSize, @EntityGraph, and Hibernate 7"
summary: "Forty orders, eighty-one queries. EAGER defaults, JOIN FETCH, @EntityGraph, @BatchSize, DTO projections and Hibernate 7.4's collection paging fix."
image: /img/og/jpa-n-plus-one-and-fetch-strategy-en.png
image_alt: "JPA N+1 and Fetch Strategies in Practice: JOIN FETCH, @BatchSize, @EntityGraph, and Hibernate 7"
category: Dev
lang: en
ref: jpa-n-plus-one-and-fetch-strategy
permalink: /en/posts/jpa-n-plus-one-and-fetch-strategy/
---

<dl class="facts">
  <div><dt>ToOne default</dt><dd>EAGER</dd></div>
  <div><dt>ToMany default</dt><dd>LAZY</dd></div>
  <div><dt>Batch size</dt><dd>100</dd></div>
  <div><dt>Hibernate 7.4</dt><dd>paging OK</dd></div>
</dl>

## "I asked for forty orders and got eighty-one queries"

It was the day we shipped the shipping-status screen. One page, forty orders, a 2.8-second response. The SQL log had eighty-one lines.

```
select o1_0.id, o1_0.member_id, o1_0.status, ... from orders o1_0 where o1_0.status=?
select m1_0.id, m1_0.name, ... from member m1_0 where m1_0.id=?     -- 40 times
...
select i1_0.order_id, i1_0.id, i1_0.product_id, ... from order_items i1_0 where i1_0.order_id=?  -- 40 times
...
```

1 (root) + 40 (members) + 40 (order items) = 81. Nothing in the code hinted at it. `Order.member` is `@ManyToOne`, so its default fetch type was `EAGER`, and `Order.items` was touched once to count items, which lazy loading turned into forty more queries. The screen looked right, the tests passed, and nobody would have noticed until the table reached a million rows.

N+1 is not a performance tip you forgot to apply. It is **what happens when you leave the fetch plan unwritten**. This post covers the five places it actually bites in production.

1. **`@ManyToOne` defaults to `EAGER`, so a JPQL list query fired one extra SELECT per row.**
2. **Adding `JOIN FETCH` threw `MultipleBagFetchException` on two collections.**
3. **Combining `Pageable` with a collection fetch made Hibernate read everything and slice it in memory.**
4. **`@EntityGraph` was silently ignored because the `@Query` already had a fetch.**
5. **`@BatchSize` was on, yet batch fetching did nothing on the query that held a pessimistic lock.**

## 1. The 1+N comes from defaults, not laziness

### 1.1 The default fetch type map

| Mapping | JPA default | What you see in production |
|---|---|---|
| `@ManyToOne` | **EAGER** | one extra SELECT per row on a list query |
| `@OneToOne` | **EAGER** | join on a single fetch, extra SELECT per row in a list |
| `@OneToMany` | LAZY | one SELECT per parent the moment you touch it |
| `@ManyToMany` | LAZY | same, plus the join table |
| `@OneToOne(mappedBy = ...)` | EAGER | **`LAZY` is ignored and it loads anyway** (1.3) |

The JPA specification makes single references (ToOne) `EAGER`, and Hibernate honors that as a provider. The Hibernate docs state the recommendation plainly.

> The Hibernate recommendation is to statically mark all associations lazy and to use dynamic fetching strategies for eagerness. This is unfortunately at odds with the Jakarta Persistence specification ... (Hibernate ORM User Guide, 12.2)

So the baseline rule is: **map everything `LAZY`, and write the fetch plan at each query**. To catch the `@ManyToOne` you forgot, enforce it statically — an ArchUnit rule that every association field carries `fetch = LAZY` lasts longer than code review.

### 1.2 `find()` and JPQL use different plans

The same entity produces different SQL depending on how you read it. Here `Employee.department` is `EAGER`.

```java
Employee employee = entityManager.find(Employee.class, 1L);
```

```sql
select e.id, e.department_id, e.username, d.id
from employee e
left outer join department d on e.department_id = d.id
where e.id = 1
```

A direct fetch by id lets Hibernate **decide the plan**, so it joins the EAGER association. A JPQL query is the plan you wrote.

```java
List<Employee> employees = entityManager.createQuery(
        "select e from Employee e where e.department.id = :id", Employee.class)
    .setParameter("id", 1L)
    .getResultList();
```

```sql
select e.id, e.department_id, e.username from employee e where e.department_id = 1
select d.id from department d where d.id = 1     -- repeated per row
```

The docs put it exactly this way: the fetch policy of an entity query cannot be overridden, so Hibernate needs a secondary select to make sure the EAGER association is fetched before returning. Which means **a JPQL query that does not `JOIN FETCH` an EAGER association runs one extra SELECT per row.** Half of all N+1 starts here.

```mermaid
flowchart TB
  Q["JPQL: select o from Order o"] --> R["Root entity only<br/>select ... from orders"]
  R --> E{"Fetch type of the association"}
  E -->|"EAGER (ToOne)"| S1["Secondary select per row<br/>select ... from member where id=?"]
  E -->|"LAZY (ToMany)"| S2["Waits until the collection is touched"]
  S2 --> S3["On first touch, one select per parent<br/>select ... from order_items where order_id=?"]
  S1 --> N["1 + N queries"]
  S3 --> N
```

### 1.3 `@OneToOne(mappedBy)` ignores `LAZY`

On the non-owning side of a bidirectional one-to-one (the side whose table has no foreign key), Hibernate cannot build a proxy. From the parent row alone it cannot tell "no child" (null) from "a child exists" (a proxy). So even with `fetch = LAZY` you get an immediate SELECT. The docs say Hibernate "cannot honor this request since it cannot know whether the association is null or not."

Four ways out.

- **Query from the owning side.** Build the screen around the entity that holds the foreign key.
- **Unidirectional `@OneToOne` with `@MapsId`**, so the foreign key is the primary key.
- **Bytecode enhancement plus `@LazyToOne(LazyToOneOption.NO_PROXY)`** to make the field itself lazy.
- **`left join fetch`** in that one query.

### 1.4 The rule

- Map everything `LAZY`. Keep `EAGER` only for reference data that is almost always in the second-level cache.
- For every list and detail query, decide which associations the screen uses, and fetch only those.
- Set `spring.jpa.open-in-view: false` so hidden lazy loading in the view surfaces as an exception ([Spring @Transactional pitfalls](/en/posts/spring-transactional-pitfalls/) covers the why).

## 2. `JOIN FETCH`: one round trip, but one collection at most

### 2.1 `join fetch` versus `left join fetch`

```java
// Inner join: parents without children disappear from the result
@Query("select o from Order o join fetch o.items where o.member.id = :memberId")
List<Order> findWithItems(@Param("memberId") Long memberId);

// Outer join: parents stay even with no children
@Query("select o from Order o left join fetch o.items where o.member.id = :memberId")
List<Order> findWithItemsOrEmpty(@Param("memberId") Long memberId);
```

The documentation is precise: "A `join fetch`, or, more explicitly, `inner join fetch`, only returns base entities with an associated entity. A `left join fetch` ... returns all the base entities, including those which have no associated joined entity." Use `join fetch` on a list screen and **orders with zero items vanish without an error** — the row count just shrinks, which is why it is found late.

### 2.2 The SQL, before and after

```sql
-- 81 queries: root + 40 members + 40 item collections
select o from Order o where o.status = 'SHIPPING'
select m from Member m where m.id = ...
...
select i from OrderItem i where i.order_id = ...

-- 1 query: only the associations you need
select o1_0.id, o1_0.status, m1_0.id, m1_0.name, i1_0.order_id, i1_0.id, i1_0.product_id
from orders o1_0
join member m1_0 on m1_0.id = o1_0.member_id
left join order_items i1_0 on i1_0.order_id = o1_0.id
where o1_0.status = 'SHIPPING'
```

A fetch join overrides laziness. It does not remove lazy loading; it makes **this one query** load the association immediately.

### 2.3 `DISTINCT` is no longer needed since Hibernate 6

Up to Hibernate 5, a 1:N `join fetch` duplicated the parent entity **reference** once per child row. We wrote `select distinct`, and to keep `distinct` out of the SQL we added the `hibernate.query.passDistinctThrough=false` hint.

The 6.0 migration guide changed that.

> Starting with Hibernate ORM 6 it is no longer necessary to use distinct in JPQL and HQL to filter out the same parent entity references when join fetching a child collection. The returning duplicates of entities are now always filtered by Hibernate. ... `distinct` is always passed to the SQL query and the flag `QueryHints#HINT_PASS_DISTINCT_THROUGH` has been removed.

Two sentences matter when reading it.

- **Deduplication now happens in Hibernate's memory.** If you keep `select distinct`, that `distinct` **is passed to the SQL**, so the database sorts and de-duplicates for nothing. Drop it.
- Hibernate 5 hints left in code either fail to compile (the constant is gone) or get ignored. Remove them in the same migration.

Where the versions sit today:

| Spring Boot | Hibernate ORM | What it means here |
|---|---|---|
| 4.0 (2025-11-20) | 7.1 → 7.2 (4.0.1+) | collection fetch + paging = in-memory paging |
| 4.1 (2026-06-10) | 7.4 | collection fetch + paging pushed to the database |

### 2.4 What a fetch join cannot do

- **Two collections at once** is not allowed (3.1).
- **Collection fetch with paging** is sliced in memory before 7.4 (3.2).
- **Not inside a subquery.** The HQL guide states flatly: "Fetch joins are disallowed in subqueries."
- **A `where` clause on the fetched collection can load it partially.** The guide warns it is "usually a bad idea to apply a restriction to a join fetched entity, since the elements of the fetched collection would be incomplete." Filter on the parent, and load the children you need in a separate query.

## 3. The two walls of collection fetching

### 3.1 `MultipleBagFetchException`

In Hibernate a `List` without `@OrderColumn` is a **Bag** (unordered, duplicates allowed). Fetch-join two Bags in one query and Hibernate throws while compiling the query.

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

Switching to `Set` removes the exception. It removes only the exception. The join is now a **parent × child1 × child2** Cartesian product.

| Parents | Items | Tags | Rows joined |
|---|---|---|---|
| 1,000 | 10 avg | 20 avg | **200,000 rows** |

With dozens of columns per row, that is tens of megabytes in one read. A `List` with `@OrderColumn` also dodges the exception as a real List, but the product is the same. **The goal is fewer round trips, not a quieter exception.**

Three practical fixes.

1. **Fetch-join one collection and batch the rest with `@BatchSize`.** Least work, safest.
2. **Split into two queries.** Fetch parents with one collection, then re-query the same parents with `in` to fill the other. The persistence context reuses the same instances, so the collections attach to the entities you already have.
3. **Ask whether the screen needs both collections.** Often a count or a summary is enough, and then a DTO projection (section 6) is the answer.

```java
@Transactional(readOnly = true)
public List<Order> findWithItemsAndTags(List<Long> ids) {
    List<Order> orders = orderRepository.findWithItems(ids);      // fetch join items only
    orderRepository.findWithTags(ids);                            // fetch join tags only, same persistence context
    return orders;
}
```

### 3.2 Collection fetch with paging: `HHH90003004`

Combine `Pageable` with a collection `join fetch` and, before 7.4, Hibernate cannot put `LIMIT` in the SQL. The joined rows are **parent × child**, not parents, so trimming to ten rows can cut one parent's item collection in half. Hibernate reads everything, slices in memory, and logs a warning.

```
HHH90003004: firstResult/maxResults specified with collection fetch; applying in memory
```

On a dev database with forty rows it finishes in 39 ms and leaves one warning line. In production at a million rows the same query reads the whole join. So make it an exception in dev and test profiles.

```yaml
spring:
  jpa:
    properties:
      hibernate:
        query:
          fail_on_pagination_over_collection_fetch: true
```

The setting has existed since Hibernate 5.2.13 and **applies below 7.4**. From 7.4 the behaviour below changes, and on most databases the warning disappears entirely.

**The Hibernate 7.4 (Spring Boot 4.1) fix** — the limit is no longer applied to the joined result. Hibernate first selects the **set of parent ids** for the page, then joins the collection for only those parents.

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

The 7.4 docs say it is "now perfectly safe to combine a HQL `limit` or pagination using `setMaxResults()` with a collection `join fetch`, on any database which supports limits and offsets inside subqueries" (Sybase ASE excepted). To get the old behaviour back, use the `org.hibernate.limitInMemory` query hint — it will almost certainly hurt.

```mermaid
sequenceDiagram
  participant APP as Application
  participant H as Hibernate
  participant DB as PostgreSQL
  APP->>H: Pageable 10 + join fetch items
  H->>DB: select parent columns from orders where exists (items) offset ? rows fetch first ? rows only
  DB-->>H: 10 parents
  H->>DB: select ... from parent subquery join order_items on order_id
  DB-->>H: all items for those 10
  H-->>APP: Page of 10, collections complete
  Note over H,DB: Before 7.4 the full join was read and sliced in memory
```

### 3.3 Before 7.4: paginate parent ids first

```java
public interface OrderRepository extends JpaRepository<Order, Long> {

    @Query("select o.id from Order o where o.status = :status order by o.createdAt desc, o.id desc")
    List<Long> findPageIds(@Param("status") OrderStatus status, Pageable pageable);

    @Query("select o from Order o left join fetch o.items where o.id in :ids order by o.createdAt desc, o.id desc")
    List<Order> findWithItemsByIds(@Param("ids") List<Long> ids);
}
```

One page of ids, then one query for their collections. Two queries, and the rows are exactly the items of those ten parents. The trick is to put the same ordering and `id` tiebreaker in both queries ([cursor pagination](/en/posts/cursor-pagination-design/) goes deeper on ordering).

## 4. `@EntityGraph`: a fetch plan without JPQL

Spring Data JPA lets you declare the plan on the method. It applies to derived queries, `Specification`, and `findAll` as well.

```java
public interface OrderRepository extends JpaRepository<Order, Long> {

    @EntityGraph(attributePaths = {"items"})
    List<Order> findByStatus(OrderStatus status);

    @EntityGraph(attributePaths = {"items", "items.product"})
    Optional<Order> findWithItemsById(Long id);
}
```

Attributes in the graph are loaded with a **`LEFT OUTER JOIN`**. Unlike `join fetch`, it needs no JPQL string, which is why it fits query-building code such as `Specification`.

| Type | Attributes in the graph | Attributes not in the graph |
|---|---|---|
| `EntityGraphType.FETCH` (default) | treated as EAGER | **treated as LAZY** |
| `EntityGraphType.LOAD` | treated as EAGER | follow the fetch type in the mapping |

That default cuts both ways. The good side: **an association mapped `EAGER` can be turned off for this query.** The bad side: **listing one attribute turns the other EAGER associations into lazy loads for that query.** Put every association the screen uses in the graph, or map `LAZY` and turn things on only through graphs.

### 4.1 The trap: a `fetch` inside `@Query` wins

```java
// The EntityGraph is ignored. items is not joined.
@EntityGraph(attributePaths = {"items"})
@Query("select o from Order o join fetch o.member where o.id = :id")
Optional<Order> findDetail(@Param("id") Long id);
```

This was reported as [spring-data-jpa#3140](https://github.com/spring-projects/spring-data-jpa/issues/3140); the maintainer replied that Spring Data does apply the graph but Hibernate prefers the fetch already in the query, then closed it as an external-project issue. **No warning is logged.** If you mix `@EntityGraph` with `@Query`, read the SQL log and confirm the join. Better: do not mix. Write `join fetch` when you write `@Query`, and keep graphs for derived queries and `Specification`.

### 4.2 A collection graph plus paging hits the same wall

`@EntityGraph(attributePaths = {"items"})` with a `Pageable` produces the same `HHH90003004`, because it is a **collection fetch** with different syntax. On 7.4 and later the same subquery pagination applies.

## 5. `@BatchSize`: turn N+1 into `N/size + 1`

When the screen does not need every child at once but still needs paging, batch fetching is the practical choice. When a lazy proxy or collection is initialized, Hibernate collects the pending proxies of the same role in the session and loads them with a single `IN` clause.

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
where i1_0.order_id in (?, ?, ?, ... )     -- all forty in one go
```

A list of forty becomes **1 + 1 = 2 queries**. Two hundred becomes `1 + ceil(200/100) = 3`. The global setting applies to entities and collections, not only to ones annotated `@BatchSize`, so keep in mind that one number covers everything.

### 5.1 Careful: `LockModeType` disables batch fetching

The docs are explicit.

> When `LockModeType` is different from `NONE` Hibernate will not execute a batch fetching so uninitialized entity proxies will not be initialized.

Touch an association on a query that holds a pessimistic (`PESSIMISTIC_WRITE`) or optimistic lock and **batching quietly turns off**, and N+1 comes back. If the path needs a lock, use `join fetch` for that query and do not rely on batching.

### 5.2 Padding `IN` parameters

Batch fetching produces queries whose `IN` list length changes every time. A database statement cache keys on the SQL string, so a length that is always different means a new plan every time. Padding fixes that.

```yaml
spring:
  jpa:
    properties:
      hibernate:
        query:
          in_clause_parameter_padding: true
```

- The default is **`false`**. Turned on, three or four arguments become four, five to eight become eight, up to 32 and 64.
- The leftover slots are bound to **`null`** in current docs (older docs describe repeating the last value). Results are unaffected.
- It pays off on databases with an execution plan cache (Oracle, SQL Server, prepared statements on PostgreSQL). Without such a cache it only adds parameters.
- Very large lists grow: 129 elements become 256. With a batch size between 100 and 1,000 the padding stays in that range, so it is not a problem.

### 5.3 Choosing a size

- **100 is a reasonable default.** A first screen of 20 to 50 rows finishes in one round trip.
- Do not go past 1,000. Oracle limits an `IN` list to 1,000 expressions (ORA-01795), and drivers and databases have parameter limits.
- Batch size trades **round trips against rows per read**. At 10, forty parents take four trips; at 100, one.

The big advantage of `@BatchSize` is that it **does not conflict with paging**. It is not a collection fetch but a grouped initialization later, so it is a safe default for a `Pageable` list.

## 6. If you only read, keep entities out of the persistence context

For a list or a dashboard, a query that **never needs dirty checking**, loading entities is itself the cost. Hibernate takes a snapshot, tracks it for changes, and keeps it in the first-level cache. Selecting only the columns you need into a DTO removes that cost.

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

Interface projections do the same job. A closed projection (only the getters you need) adds no joins.

```java
public interface OrderSummary {
    Long getId();
    String getMemberName();
    long getItemCount();
}
```

Three things to keep in mind.

- **Nested projections can query again.** A getter that returns another projection (such as `OrderSummary.getMember()`) needs the SQL log checked.
- **`group by` plus a join counts without loading the collection.** When the list only needs "3 items", this is the fastest form.
- **Very large results**: stream with `Stream<T>` and `@Transactional(readOnly = true)`, and on PostgreSQL set `hibernate.jdbc.fetch_size` so the driver does not read every row up front (pgJDBC defaults to 0, which reads the whole result). Beyond that, JdbcTemplate or jOOQ is the better tool.

## 7. Choosing per situation, and a pre-deploy checklist

```mermaid
flowchart TB
  A["Read screen"] --> B{"Single detail?"}
  B -->|"yes"| C["find + join fetch<br/>several ToOnes are fine"]
  B -->|"no"| D{"Does it show a collection?"}
  D -->|"no"| E["DTO projection<br/>no entity loaded"]
  D -->|"yes"| F{"Does it need paging?"}
  F -->|"no"| G["one join fetch<br/>rest with BatchSize"]
  F -->|"yes"| H{"Hibernate 7.4 or later?"}
  H -->|"yes"| I["join fetch + Pageable<br/>subquery paging"]
  H -->|"no"| J["parent ids in two queries<br/>or BatchSize"]
```

| Situation | Recommended | Why |
|---|---|---|
| Single detail, several ToOnes | `find()` + `join fetch` or `@EntityGraph` | ToOnes fit in one query together |
| 1:N, no paging | `left join fetch` one + `@BatchSize` for the rest | fewest round trips without a product |
| 1:N, paging needed | Hibernate 7.4+ collection fetch paging, or parent-id two queries | the limit runs in the database |
| Two or more collections | one fetch join, `@BatchSize` or a second query for the rest | `MultipleBagFetchException` and the product |
| Read-only list or aggregate | DTO projection (record, interface) | no entity, snapshot or dirty checking |
| Query that holds a lock | `join fetch` (batch fetching is off) | `LockModeType != NONE` |

Before you deploy:

- [ ] Is every association `LAZY`, with a written reason for any `EAGER` left behind?
- [ ] Did you count the SQL of the list endpoint? Do query count and row count stop growing together?
- [ ] Are you putting a `where` on a fetch-joined collection and loading it partially?
- [ ] Are you fetch-joining two collections in one query (including the `Set` version that builds a product)?
- [ ] Is a `Pageable` plus collection fetch left anywhere? Below 7.4, is `fail_on_pagination_over_collection_fetch` on?
- [ ] Did you mix `@EntityGraph` with a `fetch` in `@Query`? If so, did you confirm the join in SQL?
- [ ] Did you choose `default_batch_fetch_size`, and is it below 1,000?
- [ ] Does any locked path depend on batch fetching?
- [ ] Does the list endpoint serialize entities directly instead of crossing the boundary as a DTO?
- [ ] Did you run the list endpoint against production-sized data once?

## Closing

N+1 is not a story about JPA being slow. It is **what happens when no fetch plan is written for a query and the defaults decide instead**. Pin the mapping to `LAZY`, and name the plan for each screen as `join fetch`, `@EntityGraph`, or `@BatchSize`; then the query count stays flat as data grows. And when a screen seems to need two collections at once, it usually means the screen wants **one DTO row**, not an entity graph.

Related reading: [Spring @Transactional pitfalls](/en/posts/spring-transactional-pitfalls/), [cursor-based pagination](/en/posts/cursor-pagination-design/), [timeouts and connection pools](/en/posts/timeout-and-connection-pool-design/), and [PostgreSQL index design](/en/posts/postgresql-index-design/).
