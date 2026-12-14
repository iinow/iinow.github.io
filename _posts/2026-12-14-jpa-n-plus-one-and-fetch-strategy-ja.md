---
layout: post
title: "JPA N+1問題とフェッチ戦略の実務設計：JOIN FETCH、@BatchSize、@EntityGraph、Hibernate 7まで"
summary: "注文40件の一覧でクエリが81回。EAGERの既定値からJOIN FETCH、@EntityGraph、@BatchSize、DTOプロジェクション、Hibernate 7.4のコレクションページング改善まで、選択基準をSQLとコードで整理します。"
image: /img/og/jpa-n-plus-one-and-fetch-strategy-ja.png
image_alt: "JPA N+1問題とフェッチ戦略の実務設計：JOIN FETCH、@BatchSize、@EntityGraph、Hibernate 7まで"
category: 開発
lang: ja
ref: jpa-n-plus-one-and-fetch-strategy
permalink: /ja/posts/jpa-n-plus-one-and-fetch-strategy/
---

<dl class="facts">
  <div><dt>ToOne既定</dt><dd>EAGER</dd></div>
  <div><dt>ToMany既定</dt><dd>LAZY</dd></div>
  <div><dt>バッチサイズ</dt><dd>100</dd></div>
  <div><dt>Hibernate 7.4</dt><dd>ページング可</dd></div>
</dl>

## 「注文40件を呼んだらクエリが81回出た」

出荷状況の画面を出した日のことです。1ページに注文40件、応答は2.8秒。SQLログを数えると81行ありました。

```
select o1_0.id, o1_0.member_id, o1_0.status, ... from orders o1_0 where o1_0.status=?
select m1_0.id, m1_0.name, ... from member m1_0 where m1_0.id=?     -- 40回
...
select i1_0.order_id, i1_0.id, i1_0.product_id, ... from order_items i1_0 where i1_0.order_id=?  -- 40回
...
```

1（ルート）+ 40（会員）+ 40（注文明細）= 81。コードにそれらしい記述はありません。`Order.member` は `@ManyToOne` なので既定値が `EAGER` で、`Order.items` は件数を数えるために一度触っただけで、遅延ロードが40回発生していました。画面は正常、テストも通過、データが100万件になるまで誰も気づかなかったはずです。

N+1は「性能チューニングの話」ではありません。**フェッチ計画を書かずに既定値へ任せた結果**です。この記事では、実務で実際に詰まる5か所を整理します。

1. **`@ManyToOne` の既定値が `EAGER` のため、JPQLの一覧クエリが行数分の追加SELECTを出しました。**
2. **`JOIN FETCH` を付けたら、コレクション2つで `MultipleBagFetchException` になりました。**
3. **`Pageable` とコレクションfetchを併用したら、`LIMIT` なしで全件を読み、メモリ上で切っていました。**
4. **`@EntityGraph` を付けたのに、`@Query` 内のfetchのせいで黙って無視されました。**
5. **`@BatchSize` を有効にしたのに、悲観ロックのかかったクエリでは動きませんでした。**

## 1. 1+Nは「怠慢」ではなく既定値から来る

### 1.1 既定のフェッチ型の地図

| マッピング | JPA既定 | 実務で見えること |
|---|---|---|
| `@ManyToOne` | **EAGER** | 一覧クエリで行ごとに追加SELECT |
| `@OneToOne` | **EAGER** | 単件は結合、一覧は行ごとに追加SELECT |
| `@OneToMany` | LAZY | 触った瞬間に親の数だけSELECT |
| `@ManyToMany` | LAZY | 同上、中間テーブルの結合も |
| `@OneToOne(mappedBy = …)` | EAGER | **`LAZY` と書いても即時取得される**（1.3） |

JPA仕様が単一参照（ToOne）を `EAGER` と定め、Hibernateはプロバイダとしてその既定に従います。Hibernateのドキュメントもこの推奨を明記しています。

> The Hibernate recommendation is to statically mark all associations lazy and to use dynamic fetching strategies for eagerness. This is unfortunately at odds with the Jakarta Persistence specification …（Hibernate ORM User Guide, 12.2）

つまり**マッピングはすべて `LAZY` に固定し、クエリごとにフェッチ計画を書く**のが基本原則です。`@ManyToOne` の書き忘れを拾うには、ArchUnitなどで「エンティティの全関連フィールドに `fetch = LAZY`」を機械的に強制するほうが長持ちします。

### 1.2 `find()` とJPQLは別の計画を使う

同じエンティティでも、読み方によってSQLが変わります。`Employee.department` が `EAGER` のモデルです。

```java
Employee employee = entityManager.find(Employee.class, 1L);
```

```sql
select e.id, e.department_id, e.username, d.id
from employee e
left outer join department d on e.department_id = d.id
where e.id = 1
```

IDによる直接取得は**Hibernateが計画を決められる**ため、EAGERの関連を結合で取ります。一方JPQLは、書いた計画が優先です。

```java
List<Employee> employees = entityManager.createQuery(
        "select e from Employee e where e.department.id = :id", Employee.class)
    .setParameter("id", 1L)
    .getResultList();
```

```sql
select e.id, e.department_id, e.username from employee e where e.department_id = 1
select d.id from department d where d.id = 1     -- 行ごとに繰り返し
```

ドキュメントの表現どおりです。「エンティティクエリのフェッチ方針は上書きできないため、EAGERの関連を返す前に確実に取得するにはsecondary selectが必要になる」。したがって**EAGERの関連を `JOIN FETCH` していないJPQLは、行数分の追加SELECTを出します。** N+1の半分はここで生まれます。

```mermaid
flowchart TB
  Q["JPQL: select o from Order o"] --> R["ルートエンティティのみ取得<br/>select ... from orders"]
  R --> E{"関連のフェッチ型"}
  E -->|"EAGER (ToOne)"| S1["行ごとにsecondary select<br/>select ... from member where id=?"]
  E -->|"LAZY (ToMany)"| S2["コレクションに触れるまで待機"]
  S2 --> S3["最初のアクセスで親の数だけselect<br/>select ... from order_items where order_id=?"]
  S1 --> N["1 + N クエリ"]
  S3 --> N
```

### 1.3 `@OneToOne(mappedBy)` は `LAZY` と書いても遅延しない

双方向の一対一で、関連の所有者でない側（子テーブルに外部キーがない側）はプロキシを作れません。親の行だけでは「子がない（null）」と「子がある（プロキシ）」を区別できないからです。そのため `fetch = LAZY` と書いても**即時SELECT**が出ます。ドキュメントも「Hibernate cannot honor this request since it cannot know whether the association is null or not」と説明しています。

回避策は4つです。

- **所有者側から取得する。** 外部キーを持つエンティティを基準に画面を作る。
- **単方向 `@OneToOne` + `@MapsId`** で外部キーを主キーに載せる。
- **バイトコード拡張 + `@LazyToOne(LazyToOneOption.NO_PROXY)`** でフィールド単位の遅延ロードを有効にする。
- そのクエリだけ **`left join fetch`** で一緒に取る。

### 1.4 だから原則はこうなる

- マッピングはすべて `LAZY`。`EAGER` は2次キャッシュにほぼ常に載っている参照データだけ。
- 一覧・詳細のクエリごとに「この画面が使う関連」を決め、その関連だけそのクエリで取得する。
- `spring.jpa.open-in-view: false` にして、ビューで起きる隠れた遅延ロードを例外として表面化させる（[@Transactionalの落とし穴](/ja/posts/spring-transactional-pitfalls/)で詳しく扱いました）。

## 2. `JOIN FETCH`：1回で取るが、コレクションは1つまで

### 2.1 `join fetch` と `left join fetch`

```java
// 内部結合：子を持たない親は結果から消える
@Query("select o from Order o join fetch o.items where o.member.id = :memberId")
List<Order> findWithItems(@Param("memberId") Long memberId);

// 外部結合：子がなくても親を残す
@Query("select o from Order o left join fetch o.items where o.member.id = :memberId")
List<Order> findWithItemsOrEmpty(@Param("memberId") Long memberId);
```

ドキュメントの記述は正確です。「`join fetch` は関連を持つベースエンティティだけを返し、`left join fetch` は関連を持たないベースエンティティも含めて返す」。一覧画面で `join fetch` を使うと、**明細が1件もない注文がエラーもなく消えます。** 行数が減るだけなので発見が遅れます。

### 2.2 SQLの比較

```sql
-- 81クエリ：ルート + 会員40 + 明細40
select o from Order o where o.status = 'SHIPPING'
select m from Member m where m.id = ...
...
select i from OrderItem i where i.order_id = ...

-- 1クエリ：必要な関連だけを一度に
select o1_0.id, o1_0.status, m1_0.id, m1_0.name, i1_0.order_id, i1_0.id, i1_0.product_id
from orders o1_0
join member m1_0 on m1_0.id = o1_0.member_id
left join order_items i1_0 on i1_0.order_id = o1_0.id
where o1_0.status = 'SHIPPING'
```

fetch joinは関連の遅延設定を上書きします。遅延ロードをなくすのではなく、**そのクエリだけ即時取得にする道具**です。

### 2.3 Hibernate 6以降、`DISTINCT` は不要

Hibernate 5までは、1:Nの `join fetch` で親エンティティの**参照**が子の行数分だけ重複しました。そこで `select distinct` を書き、SQLに `distinct` を渡さないために `hibernate.query.passDistinctThrough=false` ヒントを付けていました。

6.0の移行ガイドで、こう変わりました。

> Starting with Hibernate ORM 6 it is no longer necessary to use distinct in JPQL and HQL to filter out the same parent entity references when join fetching a child collection. The returning duplicates of entities are now always filtered by Hibernate. … `distinct` is always passed to the SQL query and the flag `QueryHints#HINT_PASS_DISTINCT_THROUGH` has been removed.

読むときに大事なのは2点です。

- **重複除去はHibernateがメモリ上で行う。** `select distinct` を残すと、その `distinct` が**SQLに渡り**、DBが並べ替えと重複除去をもう一度します。得るものがなくコストだけ残るので**外すべき**です。
- Hibernate 5向けのヒントを残すと、定数が消えてコンパイルエラーになるか、無視されます。移行時に一緒に片付けます。

現在のバージョン関係は次のとおりです。

| Spring Boot | Hibernate ORM | この記事での意味 |
|---|---|---|
| 4.0（2025-11-20） | 7.1 → 7.2（4.0.1以降） | コレクションfetch + ページング = メモリ上で処理 |
| 4.1（2026-06-10） | 7.4 | コレクションfetch + ページングをDBで処理 |

### 2.4 `fetch join` ができないこと

- **コレクション2つを同時に**取ることはできません（3.1）。
- **コレクションfetch + ページング**は7.4までメモリ上で切られます（3.2）。
- **サブクエリの中では使えません。** HQLガイドが「Fetch joins are disallowed in subqueries」と明記しています。
- **fetch joinした関連に `where` 条件を付けると、コレクションが一部だけロードされることがあります。** ガイドも「適用するのはたいてい悪い考え」と警告しています。条件は親に付け、子の条件が必要なら別クエリに分けます。

## 3. コレクションfetchの2つの壁

### 3.1 `MultipleBagFetchException`

Hibernateでは `@OrderColumn` のない `List` は**Bag**（順序なし・重複可のコレクション）です。Bagを2つ1つのクエリで `join fetch` すると、クエリのコンパイル時点で例外になります。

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

`Set` に変えれば例外は消えます。ただし消えるのは例外だけです。結合結果は**親 × 子1 × 子2**の直積になります。

| 親 | 明細 | タグ | 結合結果の行 |
|---|---|---|---|
| 1,000件 | 平均10個 | 平均20個 | **200,000行** |

1行に数十列あれば、一度に数十MBを読みます。`@OrderColumn` を付けた `List` もListとして扱われ例外は避けられますが、直積は同じです。**目的は例外を黙らせることではなく、往復を減らすこと**です。

実務の対処は3つです。

1. **コレクションは1つだけ `join fetch` し、残りは `@BatchSize` でまとめる。** 手数が最も少なく安全です。
2. **クエリを2つに分ける。** 最初に親と1つのコレクションを取り、2本目で同じ親を `in` で引き直して別のコレクションを埋めます。永続化コンテキストが同じインスタンスを再利用するのでコレクションが繋がります。
3. **画面が本当に両方のコレクションを必要とするか見直す。** 多くの場合は件数や要約で足り、それならDTOプロジェクション（6節）が答えです。

```java
@Transactional(readOnly = true)
public List<Order> findWithItemsAndTags(List<Long> ids) {
    List<Order> orders = orderRepository.findWithItems(ids);      // itemsだけfetch join
    orderRepository.findWithTags(ids);                            // tagsだけfetch join、同じ永続化コンテキスト
    return orders;
}
```

### 3.2 コレクションfetch + ページング：`HHH90003004`

`Pageable` とコレクションの `join fetch` を併用すると、7.4まではSQLに `LIMIT` をかけられません。結合結果の行は**親ではなく親×子**なので、10件で切るとある親の明細コレクションが途中で切れる可能性があるからです。Hibernateは全件を読み、メモリ上で切り、警告を出します。

```
HHH90003004: firstResult/maxResults specified with collection fetch; applying in memory
```

開発DBでは40件なので39msで終わり、警告が1行残るだけです。本番で100万件になれば、同じクエリが結合結果全体を読みます。そこで**開発・テストのプロファイルで例外に変える防御設定**を入れます。

```yaml
spring:
  jpa:
    properties:
      hibernate:
        query:
          fail_on_pagination_over_collection_fetch: true
```

この設定はHibernate 5.2.13からあり、**7.4未満で有効**です。7.4からは動作が変わり、ほとんどのDBでこの警告自体が出なくなります。

**Hibernate 7.4（Spring Boot 4.1）の改善** — 制限を結合結果に直接かけず、まず**親IDの集合**を切り出し、その親に対してだけコレクションを結合します。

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

7.4のドキュメントは「サブクエリ内のlimitとoffsetをサポートするDBであれば、コレクションの `join fetch` と組み合わせても安全」としています（Sybase ASEなどは例外）。以前の動作に戻すには `org.hibernate.limitInMemory` クエリヒントを使います（性能にはほぼ確実に不利です）。

```mermaid
sequenceDiagram
  participant APP as アプリケーション
  participant H as Hibernate
  participant DB as PostgreSQL
  APP->>H: Pageable 10件 + join fetch items
  H->>DB: select 親の列 from orders where exists (items) offset ? rows fetch first ? rows only
  DB-->>H: 親10件
  H->>DB: select ... from 親サブクエリ join order_items on order_id
  DB-->>H: 10件分の明細すべて
  H-->>APP: Page 10件、コレクションは完全
  Note over H,DB: 7.4以前はLIMITなしで全体を結合し、メモリで切っていた
```

### 3.3 7.4未満なら：親IDを先に切る

```java
public interface OrderRepository extends JpaRepository<Order, Long> {

    @Query("select o.id from Order o where o.status = :status order by o.createdAt desc, o.id desc")
    List<Long> findPageIds(@Param("status") OrderStatus status, Pageable pageable);

    @Query("select o from Order o left join fetch o.items where o.id in :ids order by o.createdAt desc, o.id desc")
    List<Order> findWithItemsByIds(@Param("ids") List<Long> ids);
}
```

1ページ分のIDだけを取り、その10件でコレクションを一度に取ります。クエリ2回、行数はその10件の明細すべてです。並び順と `id` のタイブレーカーを両方のクエリに同じように入れるのが要点です（[カーソルページネーション](/ja/posts/cursor-pagination-design/)で並び順の話を詳しく扱いました）。

## 4. `@EntityGraph`：JPQLなしで付けるフェッチ計画

Spring Data JPAでは、メソッドにグラフを付けてフェッチ計画を宣言できます。派生クエリ、`Specification`、`findAll` にもそのまま適用されます。

```java
public interface OrderRepository extends JpaRepository<Order, Long> {

    @EntityGraph(attributePaths = {"items"})
    List<Order> findByStatus(OrderStatus status);

    @EntityGraph(attributePaths = {"items", "items.product"})
    Optional<Order> findWithItemsById(Long id);
}
```

グラフに指定した関連は**`LEFT OUTER JOIN`**で取得されます。`join fetch` と違いJPQL文字列が不要で、`Specification` のようにクエリを組み立てるコードにも使える点が実務では大きいです。

| タイプ | グラフにある関連 | グラフにない関連 |
|---|---|---|
| `EntityGraphType.FETCH`（既定） | EAGERとして扱う | **LAZYとして扱う** |
| `EntityGraphType.LOAD` | EAGERとして扱う | マッピングのフェッチ型に従う |

`FETCH` が既定であることは両方向に効きます。良い面は**マッピングが `EAGER` の関連もそのクエリで切れる**こと、悪い面は**グラフに1つだけ書くと残りのEAGER関連がそのクエリで黙って遅延ロードになる**ことです。画面が使う関連をすべてグラフに書くか、マッピングを `LAZY` にしてグラフでのみ有効にしてください。

### 4.1 落とし穴：`@Query` 内に `fetch` があると無視される

```java
// EntityGraphは無視される。itemsは結合されない。
@EntityGraph(attributePaths = {"items"})
@Query("select o from Order o join fetch o.member where o.id = :id")
Optional<Order> findDetail(@Param("id") Long id);
```

この挙動は [spring-data-jpa#3140](https://github.com/spring-projects/spring-data-jpa/issues/3140) で報告され、担当者は「Spring Dataはグラフを適用するが、Hibernateがクエリ内の既存のfetchを優先する」という趣旨で答え、外部プロジェクトの課題として閉じました。**警告は出ません。** そのため `@EntityGraph` と `@Query` を混ぜたら、SQLログで結合を目視確認する必要があります。混ぜないほうが安全です — `@Query` を書くなら `join fetch` を直接書き、グラフは派生クエリと `Specification` にだけ使います。

### 4.2 コレクションのグラフ + ページングは同じ壁

`@EntityGraph(attributePaths = {"items"})` に `Pageable` を付けると、3.2の `HHH90003004` がそのまま出ます。文法が違うだけで**コレクションfetch**だからです。7.4以降ではJPQLと同じサブクエリページングが適用されます。

## 5. `@BatchSize`：N+1を `N/size + 1` に

コレクションを一度に全部取る必要はないが、ページングは維持したい。そんなときはバッチフェッチが実用的です。遅延ロードされたプロキシやコレクションを初期化するとき、セッションに溜まった同じロールのプロキシをまとめ、`IN` 句1つで取得します。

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
where i1_0.order_id in (?, ?, ?, ... )     -- 40件なら一度に
```

40件の一覧なら**1 + 1 = 2クエリ**で終わります。200件なら `1 + ceil(200/100) = 3` クエリです。グローバル設定はエンティティとコレクション全体に効くので、1つの数値がすべてを覆う点だけ覚えておきます。

### 5.1 注意：`LockModeType` が付くとバッチフェッチは動かない

ドキュメントの記述は明快です。

> When `LockModeType` is different from `NONE` Hibernate will not execute a batch fetching so uninitialized entity proxies will not be initialized.

悲観ロック（`PESSIMISTIC_WRITE`）や楽観ロックのかかったクエリで関連に触ると、**バッチは黙って無効になり**N+1が戻ってきます。ロックが必要な経路では、そのクエリだけ `join fetch` を使い、バッチに頼らないでください。

### 5.2 `IN` 句のパラメータパディング

バッチフェッチは `IN` リストの長さが毎回変わるクエリを作ります。DBの実行計画キャッシュ（statement cache）はSQL文字列が変われば別の計画と見なすため、長さを2の累乗に揃える設定があります。

```yaml
spring:
  jpa:
    properties:
      hibernate:
        query:
          in_clause_parameter_padding: true
```

- 既定値は **`false`** です。有効にすると3〜4個は4個、5〜8個は8個、…32・64個に増やして使います。
- 余った枠には最新ドキュメントでは **`null` がバインド**されます（古いドキュメントは最後の値の繰り返しと説明しています）。結果には影響しません。
- 効果が大きいのは**実行計画キャッシュがあるDB**（Oracle、SQL Server、PostgreSQLのprepared statement）です。キャッシュがないDBではパラメータが増えるだけで不利になります。
- 要素が非常に多いと129個が256個に増えます。バッチサイズを100〜1,000の間に決めていればその範囲に収まるので問題になりません。

### 5.3 サイズの選び方

- **100が無難な既定値**です。最初の画面が20〜50件なら100で1往復です。
- 1,000を超えないでください。Oracleは `IN` リスト1,000個の制限（ORA-01795）があり、DBやドライバにもパラメータ上限があります。
- バッチサイズは**往復回数と1回に読む行数の交換**です。10なら40件で4往復、100なら1往復です。

`@BatchSize` の最大の利点は**ページングと衝突しない**ことです。コレクションfetchではなく「後で初期化するときにまとめる」仕組みなので、`Pageable` 一覧の既定戦略として安全です。

## 6. 読むだけならエンティティを永続化コンテキストに載せない

一覧やダッシュボードのように**変更検知が不要なクエリ**では、エンティティを載せること自体がコストです。スナップショットを取り、変更検知の対象にし、1次キャッシュに積みます。必要な列だけをDTOで受け取れば、このコストは消えます。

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

インターフェースプロジェクションも同じ役割を果たします。閉じたプロジェクション（必要なgetterだけ定義）なら余計な結合は増えません。

```java
public interface OrderSummary {
    Long getId();
    String getMemberName();
    long getItemCount();
}
```

3点を覚えておきます。

- **ネストしたプロジェクションは再びクエリを起こすことがあります。** `OrderSummary.getMember()` のように別のプロジェクションを返すと、SQLが何回出るかログで確認が必要です。
- **`group by` と結合で件数を数えれば、コレクションをメモリに載せません。** 一覧に「明細3件」だけが必要なら、これが最速です。
- **非常に大きな結果**は `Stream<T>` と `@Transactional(readOnly = true)` で受け、PostgreSQLなら `hibernate.jdbc.fetch_size` を設定して全行を一度に読まないようにします（pgJDBCの既定値0は全行読みです）。それ以上はJdbcTemplateやjOOQが向いています。

## 7. 状況別の選択とデプロイ前チェックリスト

```mermaid
flowchart TB
  A["照会画面"] --> B{"単件詳細か"}
  B -->|"はい"| C["find + join fetch<br/>ToOneは複数可"]
  B -->|"いいえ"| D{"コレクションも表示するか"}
  D -->|"いいえ"| E["DTOプロジェクション<br/>エンティティを載せない"]
  D -->|"はい"| F{"ページングが必要か"}
  F -->|"いいえ"| G["join fetch 1つ<br/>残りはBatchSize"]
  F -->|"はい"| H{"Hibernate 7.4以降か"}
  H -->|"はい"| I["join fetch + Pageable<br/>サブクエリページング"]
  H -->|"いいえ"| J["親IDの2クエリ<br/>またはBatchSize"]
```

| 状況 | 推奨 | 理由 |
|---|---|---|
| 単件詳細、ToOneが複数 | `find()` + `join fetch` または `@EntityGraph` | ToOneは複数を1クエリに載せられる |
| 1:N、ページングなし | `left join fetch` 1つ + 残りは `@BatchSize` | 直積なしで往復最小 |
| 1:N、ページング必要 | Hibernate 7.4以降のコレクションfetchページング、または親IDの2クエリ | `LIMIT` をDBで処理 |
| コレクション2つ以上 | 1つだけfetch、残りは `@BatchSize`・クエリ分割 | `MultipleBagFetchException` と直積 |
| 読み取り専用の一覧・集計 | DTOプロジェクション（record・interface） | エンティティ・スナップショット・変更検知のコスト削減 |
| ロックのかかるクエリ | `join fetch`（バッチフェッチは動かない） | `LockModeType ≠ NONE` |

デプロイ前に確認すること。

- [ ] エンティティの全関連が `LAZY` か。`EAGER` が残っているなら理由が書かれているか。
- [ ] 一覧APIのSQLログを数えたか。行数とクエリ数が比例していないか。
- [ ] `join fetch` に `where` 条件を付けてコレクションを一部だけ取っていないか。
- [ ] コレクション2つを1クエリでfetchしていないか（`Set` に変えて直積を作った場合も含む）。
- [ ] `Pageable` + コレクションfetchの組み合わせが残っていないか。7.4未満なら `fail_on_pagination_over_collection_fetch` が有効か。
- [ ] `@EntityGraph` と `@Query` のfetchを混ぜていないか。混ぜたならSQLで結合を確認したか。
- [ ] `default_batch_fetch_size` を決めたか。1,000を超えていないか。
- [ ] ロックのかかる経路がバッチフェッチに依存していないか。
- [ ] 一覧の応答がエンティティをそのまま直列化していないか。DTOに変換して境界を越えているか。
- [ ] 本番と同じ規模のデータで一覧APIを一度計測したか。

## おわりに

N+1は「JPAが遅い」という話ではありません。**クエリごとにフェッチ計画を書かず、既定値に決めさせた結果**です。マッピングを `LAZY` に固定し、画面が使う関連だけをそのクエリで `join fetch`・`@EntityGraph`・`@BatchSize` のいずれかで明示すれば、データが増えてもクエリ数は変わりません。コレクションを2つ以上扱う必要が出たときは、たいてい画面が欲しいのはエンティティグラフではなく**DTO1行**だという合図でもあります。

関連して[Spring @Transactionalの落とし穴](/ja/posts/spring-transactional-pitfalls/)、[カーソルページネーションの実務設計](/ja/posts/cursor-pagination-design/)、[タイムアウトとコネクションプールの実務設計](/ja/posts/timeout-and-connection-pool-design/)、[PostgreSQLインデックスの実務設計](/ja/posts/postgresql-index-design/)を合わせて読むと、照会経路の設計がもう一段整理されます。
