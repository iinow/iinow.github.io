---
layout: post
title: "JPA N+1 문제와 페치 전략 실무 설계 — JOIN FETCH, @BatchSize, @EntityGraph, Hibernate 7까지"
summary: "주문 40건 목록에 쿼리가 81번 나갔습니다. EAGER 기본값에서 시작해 JOIN FETCH, @EntityGraph, @BatchSize, DTO 프로젝션, Hibernate 7.4의 컬렉션 페이징 개선까지 실무 선택 기준을 코드와 SQL로 정리합니다."
image: /img/og/jpa-n-plus-one-and-fetch-strategy.png
image_alt: "JPA N+1 문제와 페치 전략 실무 설계 — JOIN FETCH, @BatchSize, @EntityGraph, Hibernate 7까지"
category: 개발
lang: ko
ref: jpa-n-plus-one-and-fetch-strategy
---

<dl class="facts">
  <div><dt>ToOne 기본</dt><dd>EAGER</dd></div>
  <div><dt>ToMany 기본</dt><dd>LAZY</dd></div>
  <div><dt>배치 크기</dt><dd>100</dd></div>
  <div><dt>Hibernate 7.4</dt><dd>페이징 OK</dd></div>
</dl>

## “주문 40건을 불렀는데 쿼리가 81번 나갔다”

배송 현황 화면을 붙인 날이었습니다. 주문 40건을 한 페이지에 보여 주는 목록이었고, 응답은 2.8초였습니다. SQL 로그를 세어 보니 81줄이었습니다.

```
select o1_0.id, o1_0.member_id, o1_0.status, ... from orders o1_0 where o1_0.status=?
select m1_0.id, m1_0.name, ... from member m1_0 where m1_0.id=?     -- 40번
...
select i1_0.order_id, i1_0.id, i1_0.product_id, ... from order_items i1_0 where i1_0.order_id=?  -- 40번
...
```

1(루트) + 40(회원) + 40(주문 항목) = 81. 코드에는 아무 표시도 없었습니다. `Order.member`는 `@ManyToOne`이라 기본값이 `EAGER`였고, `Order.items`는 목록에서 개수를 세려고 건드린 순간 지연 로딩이 40번 일어났습니다. 화면은 정상이었고, 테스트도 통과했고, 데이터 100만 건이 되기 전까지는 아무도 몰랐을 겁니다.

N+1은 “성능 팁”이 아니라 **조회 계획을 쓰지 않은 결과**입니다. 이 글은 실무에서 실제로 막히는 지점을 다섯 개로 정리합니다.

1. **`@ManyToOne`의 기본값이 `EAGER`라서, JPQL 목록 조회가 행 수만큼 추가 SELECT를 냈습니다.**
2. **`JOIN FETCH`를 붙였더니 컬렉션 두 개에서 `MultipleBagFetchException`이 났습니다.**
3. **`Pageable`과 컬렉션 fetch를 같이 썼더니 `LIMIT` 없이 전체를 퍼올리고 메모리에서 잘랐습니다.**
4. **`@EntityGraph`를 붙였는데 `@Query` 안의 fetch 때문에 조용히 무시됐습니다.**
5. **`@BatchSize`를 켰는데 비관적 락이 걸린 조회에서는 동작하지 않았습니다.**

## 1. 1+N은 “게으름”이 아니라 기본값에서 온다

### 1.1 기본 패치 타입 지도

| 매핑 | JPA 기본값 | 실무에서 보이는 일 |
|---|---|---|
| `@ManyToOne` | **EAGER** | 목록 조회에서 행마다 프록시 초기화(추가 SELECT) |
| `@OneToOne` | **EAGER** | 단건은 조인, 목록은 행마다 추가 SELECT |
| `@OneToMany` | LAZY | 목록에서 접근하는 순간 부모 수만큼 SELECT |
| `@ManyToMany` | LAZY | 위와 같음 + 중간 테이블 조인 |
| `@OneToOne(mappedBy = …)` | EAGER | **`LAZY`라고 써도 즉시 조회된다**(1.3) |

JPA 스펙이 단일 참조(ToOne)를 `EAGER`로 정했고, Hibernate는 프로바이더로서 그 기본을 지킵니다. Hibernate 문서도 이 권고를 분명히 적습니다.

> The Hibernate recommendation is to statically mark all associations lazy and to use dynamic fetching strategies for eagerness. This is unfortunately at odds with the Jakarta Persistence specification … (Hibernate ORM User Guide, 12.2)

즉 **매핑은 전부 `LAZY`로 고정하고, 조회마다 페치 계획을 명시**하는 것이 기본 규칙입니다. `@ManyToOne`을 빠뜨린 코드를 잡으려면 ArchUnit 같은 정적 검사로 “엔티티의 모든 연관 필드에 `fetch = LAZY`”를 강제하는 편이 오래 갑니다.

### 1.2 `find()`와 JPQL은 다른 계획을 쓴다

같은 엔티티를 두 방법으로 읽었을 때 SQL이 다릅니다. `Employee.department`가 `EAGER`인 모델입니다.

```java
Employee employee = entityManager.find(Employee.class, 1L);
```

```sql
select e.id, e.department_id, e.username, d.id
from employee e
left outer join department d on e.department_id = d.id
where e.id = 1
```

단건 직접 조회(`find`)는 **패치 계획을 Hibernate가 정할 수 있으므로** EAGER 연관을 조인으로 가져옵니다. 반면 JPQL은 개발자가 쓴 계획이 우선입니다.

```java
List<Employee> employees = entityManager.createQuery(
        "select e from Employee e where e.department.id = :id", Employee.class)
    .setParameter("id", 1L)
    .getResultList();
```

```sql
select e.id, e.department_id, e.username from employee e where e.department_id = 1
select d.id from department d where d.id = 1     -- 행마다 반복
```

Hibernate 문서의 표현 그대로입니다. “엔티티 쿼리의 페치 정책은 덮어쓸 수 없으므로, EAGER 연관을 반환 전에 확실히 가져오려면 secondary select가 필요하다.” 그래서 **EAGER 연관을 `JOIN FETCH`하지 않은 JPQL은 행 수만큼 추가 SELECT를 냅니다.** N+1의 절반은 여기서 나옵니다.

```mermaid
flowchart TB
  Q["JPQL: select o from Order o"] --> R["루트 엔티티만 조회<br/>select ... from orders"]
  R --> E{"연관관계 패치 타입"}
  E -->|"EAGER (ToOne)"| S1["행마다 secondary select<br/>select ... from member where id=?"]
  E -->|"LAZY (ToMany)"| S2["컬렉션 접근 시점까지 대기"]
  S2 --> S3["첫 접근에서 부모 수만큼 select<br/>select ... from order_items where order_id=?"]
  S1 --> N["1 + N 쿼리"]
  S3 --> N
```

### 1.3 `@OneToOne(mappedBy)`는 `LAZY`라고 써도 `LAZY`가 아니다

양방향 일대일에서 연관관계의 주인이 아닌 쪽(자식 테이블에 FK가 없는 쪽)은 프록시를 만들 수 없습니다. 부모 행만 보고는 “자식이 없는 것(null)”과 “자식이 있는 것(프록시)”을 구분할 수 없기 때문입니다. 그래서 `fetch = LAZY`를 적어도 **즉시 SELECT**가 나갑니다. Hibernate 문서도 “Hibernate cannot honor this request since it cannot know whether the association is null or not”이라고 적습니다.

해법은 네 가지입니다.

- **주인 쪽에서 조회한다.** FK를 가진 엔티티를 기준으로 화면을 만든다.
- **단방향 `@OneToOne` + `@MapsId`**로 FK를 PK에 붙인다.
- **바이트코드 향상 + `@LazyToOne(LazyToOneOption.NO_PROXY)`**로 필드 단위 지연 로딩을 켠다.
- 그 조회에서만 **`left join fetch`**로 함께 가져온다.

### 1.4 그래서 규칙

- 매핑은 전부 `LAZY`. `EAGER`는 2차 캐시에서 거의 항상 적중하는 참조 데이터에만.
- 목록·상세 조회마다 “이 화면이 어떤 연관을 쓰는가”를 정하고, 그 연관만 그 조회에서 가져온다.
- `spring.jpa.open-in-view: false`로 두어 뷰에서 일어나는 숨은 지연 로딩을 예외로 드러낸다([@Transactional 함정](/posts/spring-transactional-pitfalls/)에서 자세히 다뤘습니다).

## 2. `JOIN FETCH`: 한 방에 가져오되, 컬렉션은 한 개까지

### 2.1 `join fetch`와 `left join fetch`

```java
// 내부 조인: 자식이 없는 부모는 결과에서 빠진다
@Query("select o from Order o join fetch o.items where o.member.id = :memberId")
List<Order> findWithItems(@Param("memberId") Long memberId);

// 외부 조인: 자식이 없어도 부모를 남긴다
@Query("select o from Order o left join fetch o.items where o.member.id = :memberId")
List<Order> findWithItemsOrEmpty(@Param("memberId") Long memberId);
```

문서의 문장이 정확합니다. “`join fetch`는 연관이 있는 기본 엔티티만 돌려주고, `left join fetch`는 연관이 없는 기본 엔티티도 포함한다.” 목록 화면에서 `join fetch`를 쓰면 **항목이 하나도 없는 주문이 조용히 사라집니다.** 에러가 아니라 행 수가 줄어드는 형태라 발견이 늦습니다.

### 2.2 SQL 비교

```sql
-- 81 쿼리: 루트 + 회원 40 + 항목 40
select o from Order o where o.status = 'SHIPPING'
select m from Member m where m.id = ...
...
select i from OrderItem i where i.order_id = ...

-- 1 쿼리: 필요한 연관만 한 번에
select o1_0.id, o1_0.status, m1_0.id, m1_0.name, i1_0.order_id, i1_0.id, i1_0.product_id
from orders o1_0
join member m1_0 on m1_0.id = o1_0.member_id
left join order_items i1_0 on i1_0.order_id = o1_0.id
where o1_0.status = 'SHIPPING'
```

`join fetch`는 연관의 지연 여부를 덮어씁니다. 그래서 **지연 로딩을 없애는 것이 아니라, 그 조회에서만 즉시 가져오게 만드는 도구**입니다.

### 2.3 Hibernate 6부터 `DISTINCT`는 필요 없다

Hibernate 5까지는 1:N `join fetch`에서 부모 엔티티 **참조**가 자식 행 수만큼 중복됐습니다. 그래서 `select distinct`를 쓰고, SQL에는 `distinct`를 넘기지 않으려고 `hibernate.query.passDistinctThrough=false` 힌트를 붙였습니다.

6.0 마이그레이션 가이드는 이렇게 바뀌었습니다.

> Starting with Hibernate ORM 6 it is no longer necessary to use distinct in JPQL and HQL to filter out the same parent entity references when join fetching a child collection. The returning duplicates of entities are now always filtered by Hibernate. … `distinct` is always passed to the SQL query and the flag `QueryHints#HINT_PASS_DISTINCT_THROUGH` has been removed.

읽을 때 두 가지가 중요합니다.

- **중복 제거는 이제 Hibernate가 메모리에서 한다.** `select distinct`를 붙이면 그 `distinct`가 **SQL로 전달되어** DB가 정렬·중복 제거를 한 번 더 합니다. 이득 없이 비용만 남으므로 **빼야 합니다.**
- Hibernate 5용 힌트를 그대로 두면 컴파일 오류(상수 제거)나 무시로 이어집니다. 마이그레이션할 때 같이 걷어내야 합니다.

현재 버전 관계는 이렇습니다.

| Spring Boot | Hibernate ORM | 이 글에서 의미 |
|---|---|---|
| 4.0 (2025-11-20) | 7.1 → 7.2(4.0.1+) | 컬렉션 fetch + 페이징 = 메모리 페이징 |
| 4.1 (2026-06-10) | 7.4 | 컬렉션 fetch + 페이징을 DB에서 처리 |

### 2.4 `fetch join`이 못 하는 것

- **컬렉션 두 개를 동시에** 가져올 수 없습니다(3.1).
- **컬렉션 fetch + 페이징**은 7.4 전까지 메모리에서 잘립니다(3.2).
- **서브쿼리 안에서는 쓸 수 없습니다.** HQL 가이드가 “Fetch joins are disallowed in subqueries”라고 못 박습니다.
- **fetch join 대상에 `where` 조건을 걸면 컬렉션이 일부만 로드될 수 있습니다.** 가이드도 “적용하는 것은 보통 나쁜 생각”이라고 경고합니다. 조건은 부모에 걸고, 자식 조건이 필요하면 별도 조회로 분리하세요.

## 3. 컬렉션 fetch의 두 벽

### 3.1 `MultipleBagFetchException`

Hibernate에서 `@OrderColumn`이 없는 `List`는 **Bag**(순서 없는 중복 허용 컬렉션)입니다. Bag 두 개를 한 쿼리에서 `join fetch`하면 조회를 컴파일하는 시점에 예외가 납니다.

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

`Set`으로 바꾸면 예외는 사라집니다. 하지만 사라지는 것은 예외뿐입니다. 조인 결과는 **부모 × 자식1 × 자식2**의 카테시안 곱이 됩니다.

| 부모 | 항목 | 태그 | 조인 결과 행 |
|---|---|---|---|
| 1,000건 | 평균 10개 | 평균 20개 | **200,000행** |

한 행에 컬럼이 수십 개라면 수십 MB를 한 번에 읽습니다. `@OrderColumn`을 붙인 `List`도 List로 취급되어 예외는 피할 수 있지만, 곱은 그대로입니다. **예외를 피하는 것이 목적이 아니라 왕복을 줄이는 것이 목적**입니다.

실무 해법은 세 가지입니다.

1. **컬렉션은 하나만 `join fetch`하고, 나머지는 `@BatchSize`로 묶는다.** 가장 손이 적고 안전합니다.
2. **쿼리를 둘로 나눈다.** 첫 쿼리로 부모와 컬렉션 하나를 가져오고, 두 번째 쿼리에서 같은 부모들을 `in`으로 다시 조회해 다른 컬렉션을 채웁니다. 영속성 컨텍스트가 같은 인스턴스를 재사용하므로 컬렉션이 이어 붙습니다.
3. **화면이 정말 두 컬렉션을 다 필요로 하는지 다시 본다.** 대개는 개수·요약이면 충분하고, 그러면 DTO 프로젝션(6절)이 답입니다.

```java
@Transactional(readOnly = true)
public List<Order> findWithItemsAndTags(List<Long> ids) {
    List<Order> orders = orderRepository.findWithItems(ids);      // items만 fetch join
    orderRepository.findWithTags(ids);                            // tags만 fetch join, 같은 영속성 컨텍스트
    return orders;
}
```

### 3.2 컬렉션 fetch + 페이징: `HHH90003004`

`Pageable`과 컬렉션 `join fetch`를 같이 쓰면, 7.4 전까지는 SQL에 `LIMIT`을 걸 수 없습니다. 조인 결과의 행은 **부모가 아니라 부모×자식**이라, 10건을 자르면 어떤 부모의 항목 컬렉션이 중간에서 잘릴 수 있기 때문입니다. Hibernate는 전체를 읽어 메모리에서 자르고 경고를 남깁니다.

```
HHH90003004: firstResult/maxResults specified with collection fetch; applying in memory
```

개발 DB에서는 40건이라 39ms에 끝나고 경고 한 줄만 남습니다. 운영에서 100만 건이 되면 같은 쿼리가 전체 조인을 퍼올립니다. 그래서 **개발·테스트 프로파일에서 예외로 바꾸는 방어 설정**을 켭니다.

```yaml
spring:
  jpa:
    properties:
      hibernate:
        query:
          fail_on_pagination_over_collection_fetch: true
```

이 설정은 Hibernate 5.2.13부터 있었고, **7.4 미만에서 유효**합니다. 7.4부터는 아래처럼 동작이 바뀌어 대부분의 DB에서 이 경고 자체가 나오지 않습니다.

**Hibernate 7.4(Spring Boot 4.1)의 개선** — 제한을 조인 결과에 바로 걸지 않고, 먼저 **부모 ID 집합을 잘라 낸 뒤** 그 부모들에 대해서만 컬렉션을 조인합니다.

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

7.4 문서는 “제한과 페이징을 컬렉션 fetch join과 함께 쓰는 것이 이제 안전하다”고 적고, 서브쿼리 안의 limit을 지원하지 않는 DB(Sybase ASE 등)는 예외로 둡니다. 옛 동작이 필요하면 `org.hibernate.limitInMemory` 쿼리 힌트를 씁니다(성능에는 거의 확실히 해롭습니다).

```mermaid
sequenceDiagram
  participant APP as 애플리케이션
  participant H as Hibernate
  participant DB as PostgreSQL
  APP->>H: Pageable 10건 + join fetch items
  H->>DB: select 부모 컬럼 from orders where exists (items) offset ? rows fetch first ? rows only
  DB-->>H: 부모 10건
  H->>DB: select ... from 부모 서브쿼리 join order_items on order_id
  DB-->>H: 10건의 항목 전부
  H-->>APP: Page 10건, 컬렉션 완전
  Note over H,DB: 7.4 이전에는 LIMIT 없이 전체 조인 후 메모리에서 잘랐다
```

### 3.3 7.4 이전이라면: 부모 ID를 먼저 자른다

```java
public interface OrderRepository extends JpaRepository<Order, Long> {

    @Query("select o.id from Order o where o.status = :status order by o.createdAt desc, o.id desc")
    List<Long> findPageIds(@Param("status") OrderStatus status, Pageable pageable);

    @Query("select o from Order o left join fetch o.items where o.id in :ids order by o.createdAt desc, o.id desc")
    List<Order> findWithItemsByIds(@Param("ids") List<Long> ids);
}
```

1페이지는 ID만 10건 가져오고, 그 10개로 컬렉션을 한 번에 가져옵니다. 쿼리 2번, 행 수는 부모 10건의 항목 전부. 정렬 기준과 `id` 타이브레이커를 두 쿼리에 똑같이 넣는 것이 핵심입니다([커서 페이지네이션](/posts/cursor-pagination-design/)에서 정렬·타이브레이커 이야기를 더 다뤘습니다).

## 4. `@EntityGraph`: JPQL 없이 붙이는 페치 계획

Spring Data JPA는 메서드에 그래프를 붙여 페치 계획을 선언할 수 있습니다. 파생 쿼리, `Specification`, `findAll`에도 그대로 적용됩니다.

```java
public interface OrderRepository extends JpaRepository<Order, Long> {

    @EntityGraph(attributePaths = {"items"})
    List<Order> findByStatus(OrderStatus status);

    @EntityGraph(attributePaths = {"items", "items.product"})
    Optional<Order> findWithItemsById(Long id);
}
```

그래프에 지정한 연관은 **`LEFT OUTER JOIN`**으로 가져옵니다. `join fetch`와 달리 JPQL 문자열 없이도 붙고, `Specification`처럼 쿼리를 조립하는 코드에도 쓸 수 있다는 점이 실무에서 큽니다.

| 타입 | 그래프에 적은 연관 | 그래프에 없는 연관 |
|---|---|---|
| `EntityGraphType.FETCH` (기본값) | EAGER로 취급 | **LAZY로 취급** |
| `EntityGraphType.LOAD` | EAGER로 취급 | 매핑에 적힌 패치 타입을 따름 |

`FETCH`가 기본이라는 점이 두 방향으로 작동합니다. 좋은 쪽은 **매핑이 `EAGER`인 연관도 그 조회에서 끌 수 있다**는 것이고, 나쁜 쪽은 **그래프에 하나만 적으면 나머지 EAGER 연관이 조용히 지연 로딩으로 바뀐다**는 것입니다. 화면이 쓰는 연관을 그래프에 전부 적거나, 매핑 자체를 `LAZY`로 두고 그래프로만 켜세요.

### 4.1 함정: `@Query` 안에 `fetch`가 있으면 무시된다

```java
// EntityGraph는 무시된다. items는 조인되지 않는다.
@EntityGraph(attributePaths = {"items"})
@Query("select o from Order o join fetch o.member where o.id = :id")
Optional<Order> findDetail(@Param("id") Long id);
```

이 동작은 [spring-data-jpa#3140](https://github.com/spring-projects/spring-data-jpa/issues/3140)으로 보고됐고, 담당자는 “Spring Data는 그래프를 적용하지만, Hibernate가 쿼리에 이미 있는 fetch를 우선한다”는 취지로 답한 뒤 외부 프로젝트 이슈로 닫았습니다. **경고는 나오지 않습니다.** 그래서 `@EntityGraph`와 `@Query`를 섞었다면 SQL 로그에서 조인을 눈으로 확인해야 합니다. 섞지 않는 편이 낫습니다 — `@Query`를 쓸 거면 `join fetch`를 직접 쓰고, 그래프는 파생 쿼리·`Specification`에만 쓰세요.

### 4.2 컬렉션 그래프 + 페이징은 같은 벽이다

`@EntityGraph(attributePaths = {"items"})`에 `Pageable`을 붙이면 3.2의 `HHH90003004`가 그대로 납니다. 문법만 다를 뿐 **컬렉션 fetch**이기 때문입니다. 7.4 이상에서는 JPQL과 같은 서브쿼리 페이징이 적용됩니다.

## 5. `@BatchSize`: N+1을 `N/size + 1`로

컬렉션을 한 번에 다 가져올 필요가 없고, 페이징도 유지해야 한다면 배치 페칭이 실용적입니다. 지연 로딩된 프록시·컬렉션을 초기화할 때, 세션에 대기 중인 같은 역할의 프록시들을 모아 `IN` 절 하나로 가져옵니다.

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
where i1_0.order_id in (?, ?, ?, ... )     -- 40건이면 한 번에
```

40건 목록이면 **1 + 1 = 2 쿼리**로 끝납니다. 200건이면 `1 + ceil(200/100) = 3` 쿼리입니다. 전역 설정을 켜면 `@BatchSize`를 붙이지 않은 엔티티·컬렉션에도 같은 크기가 기본값으로 적용되고, 개별 조정이 필요할 때만 `@BatchSize`로 덮어쓰면 됩니다.

### 5.1 주의: `LockModeType`이 걸리면 배치 페칭이 동작하지 않는다

Hibernate 문서의 문장은 이렇습니다.

> When `LockModeType` is different from `NONE` Hibernate will not execute a batch fetching so uninitialized entity proxies will not be initialized.

비관적 락(`PESSIMISTIC_WRITE`)이나 낙관적 락을 건 조회에서 연관을 건드리면 **배치가 조용히 꺼지고** N+1이 돌아옵니다. 락이 필요한 경로라면 그 조회에서만 `join fetch`를 쓰고, 배치에 기대지 마세요.

### 5.2 `IN` 절 파라미터 패딩

배치 페칭은 `IN` 목록 길이가 매번 달라지는 쿼리를 만듭니다. DB의 실행 계획 캐시(statement cache)는 SQL 문자열이 달라지면 다른 계획으로 보므로, 길이를 2의 거듭제곱으로 맞춰 주는 설정이 있습니다.

```yaml
spring:
  jpa:
    properties:
      hibernate:
        query:
          in_clause_parameter_padding: true
```

- 기본값은 **`false`**입니다. 켜면 3~4개는 4개, 5~8개는 8개, … 32·64개로 늘려 씁니다.
- 남는 자리는 최신 문서 기준 **`null`이 바인딩**됩니다(예전 버전 문서는 마지막 값 반복으로 설명합니다). 결과에는 영향이 없습니다.
- 효과는 **실행 계획 캐시가 있는 DB**(Oracle, SQL Server, PostgreSQL의 prepared statement)에서 큽니다. 캐시가 없는 DB에서는 파라미터만 늘어 손해입니다.
- 원소가 아주 많으면 129개가 256개로 늘어납니다. 배치 크기를 100~1,000 사이에서 정했다면 그 범위에서만 패딩되므로 문제가 되지 않습니다.

### 5.3 크기 고르기

- **100이 무난한 기본값**입니다. 첫 화면 20~50건이면 100이면 한 번에 끝납니다.
- 1,000을 넘기지 마세요. Oracle은 `IN` 목록 1,000개 제한(ORA-01795)이 있고, DB·드라이버의 파라미터 한도도 있습니다.
- 배치 크기는 **왕복 횟수와 한 번에 읽는 행 수의 교환**입니다. 10으로 두면 40건에 4번, 100으로 두면 1번입니다.

`@BatchSize`의 가장 큰 장점은 **페이징과 충돌하지 않는다**는 것입니다. 컬렉션 fetch가 아니라 “나중에 초기화할 때 묶어서”이므로, `Pageable` 목록의 기본 전략으로 안전합니다.

## 6. 읽기만 한다면 엔티티를 영속성 컨텍스트에 올리지 않는다

목록·대시보드처럼 **변경 감지가 필요 없는 조회**라면 엔티티를 올리는 것 자체가 비용입니다. 스냅샷을 만들고, 더티 체킹 대상으로 두고, 1차 캐시에 쌓습니다. 필요한 컬럼만 골라 DTO로 받으면 이 비용이 사라집니다.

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

인터페이스 프로젝션도 같은 일을 합니다. 닫힌 프로젝션(원하는 컬럼만 정의)이면 추가 조인이 생기지 않습니다.

```java
public interface OrderSummary {
    Long getId();
    String getMemberName();
    long getItemCount();
}
```

세 가지를 기억하세요.

- **중첩 프로젝션은 다시 조회를 일으킬 수 있습니다.** `OrderSummary.getMember()`처럼 다른 프로젝션을 반환하면 SQL이 몇 번 나가는지 로그로 확인해야 합니다.
- **`group by` + 조인으로 개수를 세면 컬렉션을 메모리에 올리지 않습니다.** 목록에 “항목 3개”만 필요하다면 이게 가장 빠릅니다.
- **아주 큰 결과**는 `Stream<T>` + `@Transactional(readOnly = true)`로 받고, PostgreSQL이라면 `hibernate.jdbc.fetch_size`를 줘서 한 번에 다 읽지 않게 합니다(pgJDBC 기본값 0은 전체 행을 읽습니다). 그 이상이면 JdbcTemplate·jOOQ가 낫습니다.

## 7. 상황별 선택과 배포 전 체크리스트

```mermaid
flowchart TB
  A["조회 화면"] --> B{"단건 상세인가"}
  B -->|"예"| C["find + join fetch<br/>ToOne은 여러 개 가능"]
  B -->|"아니오"| D{"컬렉션을 함께 보여주는가"}
  D -->|"아니오"| E["DTO 프로젝션<br/>엔티티를 올리지 않음"]
  D -->|"예"| F{"페이징이 필요한가"}
  F -->|"아니오"| G["join fetch 1개<br/>나머지는 BatchSize"]
  F -->|"예"| H{"Hibernate 7.4 이상인가"}
  H -->|"예"| I["join fetch + Pageable<br/>서브쿼리 페이징"]
  H -->|"아니오"| J["부모 ID 2쿼리<br/>또는 BatchSize"]
```

| 상황 | 권장 | 이유 |
|---|---|---|
| 단건 상세, ToOne 여러 개 | `find()` + `join fetch` 또는 `@EntityGraph` | ToOne은 여러 개를 한 쿼리에 담을 수 있다 |
| 1:N, 페이징 없음 | `left join fetch` 1개 + 나머지 `@BatchSize` | 카테시안 곱 없이 왕복 최소 |
| 1:N, 페이징 필요 | Hibernate 7.4+ 컬렉션 fetch 페이징, 또는 부모 ID 2쿼리 | `LIMIT`을 DB에서 처리 |
| 컬렉션 2개 이상 | 하나만 fetch, 나머지 `@BatchSize`·쿼리 분리 | `MultipleBagFetchException`과 곱 |
| 읽기 전용 목록·집계 | DTO 프로젝션(record·interface) | 엔티티·스냅샷·더티 체킹 비용 제거 |
| 락이 걸린 조회 | `join fetch` (배치 페칭은 동작하지 않음) | `LockModeType ≠ NONE` |

배포 전에 확인할 것.

- [ ] 엔티티의 모든 연관이 `LAZY`인가. `EAGER`가 남아 있다면 이유가 적혀 있는가.
- [ ] 목록 API의 SQL 로그를 세어 봤는가. 행 수와 쿼리 수가 비례하지 않는가.
- [ ] `join fetch`에 `where` 조건을 걸어 컬렉션을 일부만 가져오고 있지 않은가.
- [ ] 컬렉션 두 개를 한 쿼리에서 fetch하고 있지 않은가(`Set`으로 바꿔 카테시안 곱을 만든 경우 포함).
- [ ] `Pageable` + 컬렉션 fetch 조합이 남아 있는가. 7.4 미만이라면 `fail_on_pagination_over_collection_fetch`가 켜져 있는가.
- [ ] `@EntityGraph`와 `@Query`의 fetch를 섞지 않았는가. 섞었다면 SQL에서 조인을 확인했는가.
- [ ] `default_batch_fetch_size`를 정했는가. 1,000을 넘기지 않는가.
- [ ] 락이 걸린 경로가 배치 페칭에 기대고 있지 않은가.
- [ ] 목록 응답이 엔티티를 그대로 직렬화하지 않는가. DTO로 변환해 경계를 넘는가.
- [ ] 운영과 같은 규모의 데이터로 목록 API를 한 번 재 봤는가.

## 마무리

N+1은 “JPA가 느리다”는 이야기가 아닙니다. **조회마다 페치 계획을 쓰지 않았고, 기본값이 대신 결정하게 둔 결과**입니다. 매핑은 `LAZY`로 고정하고, 화면이 쓰는 연관만 그 조회에서 `join fetch`·`@EntityGraph`·`@BatchSize` 중 하나로 명시하면, 쿼리 수는 데이터가 늘어도 그대로입니다. 컬렉션을 두 개 이상 다뤄야 한다면 대개 화면이 원하는 것이 엔티티 그래프가 아니라 **DTO 한 줄**이라는 뜻이기도 합니다.

관련해서 [Spring @Transactional 실무 함정](/posts/spring-transactional-pitfalls/), [커서 기반 페이지네이션 실무 설계](/posts/cursor-pagination-design/), [타임아웃과 커넥션 풀 실무 설계](/posts/timeout-and-connection-pool-design/), [PostgreSQL 인덱스 실무 설계](/posts/postgresql-index-design/)를 같이 보면 조회 경로가 한 층 더 정리됩니다.
