---
layout: post
title: "游标分页实战设计：从OFFSET陷阱到Keyset索引与不透明游标"
summary: "OFFSET 只说明要跳过多少行。页码越深，成本就越接近 O(N + K)；而这期间只要插入一条记录，边界就会整体错位，导致重复或漏掉数据。本文按实战顺序整理：带 (created_at, id) tiebreaker 的 Keyset 条件、PostgreSQL 行值比较与 MySQL 8.0/8.4 完全相反的优化器行为、混合排序方向与 NULL 陷阱、用 limit + 1 省掉 COUNT(*)、Spring Data 的 Window<T> 与 KeysetScrollPosition，以及用 HMAC 签名的不透明游标 API。"
image: /img/og/cursor-pagination-design-zh.png
image_alt: "游标分页实战设计：从OFFSET陷阱到Keyset索引与不透明游标"
category: 开发
lang: zh
ref: cursor-pagination-design
permalink: /zh/posts/cursor-pagination-design/
---

<dl class="facts">
  <div><dt>OFFSET 成本</dt><dd>O(N<small> + K</small>)</dd></div>
  <div><dt>200 万行处</dt><dd>300<small>ms → 0.1ms</small></dd></div>
  <div><dt>下一页判定</dt><dd>limit<small> + 1</small></dd></div>
  <div><dt>游标签名</dt><dd>HMAC<small>-SHA256</small></dd></div>
</dl>

## “第 2 页的第一条，和第 1 页的最后一条一模一样”

周一早上来了一条工单：“第 3 页看过的帖子，第 4 页找不到了。”复现起来很容易。你看列表的时候有人发了一条新帖，之后所有帖子都往后挪了一位。看过的又出现一次，还没看的那一条永远漏掉了。

原因在于 `OFFSET` 指向的是**位置**。`OFFSET 20` 不是“从第 21 条开始”，而是“跳过前 20 条”。被跳过的这 20 条是哪些，由请求那一刻的数据决定；而到响应那一刻，这份数据可能已经变了。

游标分页（Keyset Pagination）记的不是位置，而是**值**。不是“这条之后”，而是“`created_at` 等于这个值、`id` 等于这个值的行之后”。值不会变，所以新帖进入也不会让边界晃动。

本文按顺序展开：OFFSET 崩塌的两个维度（成本与一致性）、Keyset 的 SQL 与索引、PostgreSQL 与 MySQL **正好相反**的那个点、排序方向与 `NULL` 陷阱、用 `limit + 1` 去掉 `COUNT(*)`、Spring Data 的 `Window<T>` 与 `KeysetScrollPosition`，以及不把游标值直接暴露出去的 API 设计。

## 1. OFFSET 的两个极限

### 1.1 读了再扔掉——O(N + K)

```sql
SELECT id, title, created_at
  FROM post
 ORDER BY created_at DESC
 LIMIT 20 OFFSET 20000;
```

为了返回 20 行，这个查询读了 **20,020 行**。走索引也一样：索引扫描从最前面走 20,020 个叶子节点，然后丢掉前 20,000 个。如果排序落到内存里，代价更大——`EXPLAIN (ANALYZE)` 里出现 `Sort Method: external merge Disk:` 的那一刻。

成本与页码成正比。第 1 页读 21 行，第 1,000 页读 20,021 行，第 100,000 页读 2,000,021 行。在 200 万行的位置，同样条件的 OFFSET 页面要 300ms 以上，而 Keyset 在同一位置只要 0.1ms 左右。绝对值随硬件和行宽变化，但形状不变——**OFFSET 是线性，Keyset 是常数**。

如果列表还要显示“共 12 万条、6,000 页”，那还有第二件事：每一页都要跑一次 `COUNT(*)`，成本按页数重复。

```sql
-- 每翻一页就把整个条件重新数一遍
SELECT COUNT(*) FROM post WHERE board_id = 7 AND deleted_at IS NULL;
```

### 1.2 数据漂移——重复与漏项

一致性问题更安静，也更麻烦。

```mermaid
sequenceDiagram
  participant U as 用户
  participant API as API 服务器
  participant DB as PostgreSQL
  U->>API: 第1页 offset 0 limit 3
  API->>DB: ORDER BY created_at DESC LIMIT 3 OFFSET 0
  DB-->>API: A, B, C
  Note over U,DB: 期间新帖 N 插到最前面
  U->>API: 第2页 offset 3 limit 3
  API->>DB: ORDER BY created_at DESC LIMIT 3 OFFSET 3
  DB-->>API: C, D, E
  Note over U: C 看了两次，N 没看到
```

反过来也一样。看完第 1 页后，前面有一条被删除，第 2 页就整体前移一位，从 E 而不是 D 开始，D 不会出现在任何一页。用户觉得“帖子消失了”，你收到的却是一个无法复现的缺陷报告。

这叫数据漂移（Data Drift）。如果排序依据是 `updated_at` 这类**会变的值**，即使没有插入和删除也一样会发生：编辑一条让它升到最前，下面的都往后挪一位。

## 2. Keyset——把“从这里开始”变成条件

Keyset 把最后看到的那一行的排序值原样放进 `WHERE`。

```sql
-- 第 1 页：只排序，不带条件
SELECT id, title, created_at
  FROM post
 WHERE board_id = 7
 ORDER BY created_at DESC, id DESC
 LIMIT 21;

-- 下一页：把最后一行的 (created_at, id) 作为条件
SELECT id, title, created_at
  FROM post
 WHERE board_id = 7
   AND (created_at, id) < ('2026-12-05 09:00:00+09', 1042)
 ORDER BY created_at DESC, id DESC
 LIMIT 21;
```

`LIMIT 21` 不是笔误。只返回 20 条，多的一条只用来判断“还有没有下一页”（第 6 节）。

### 2.1 没有 tiebreaker，行会消失

最常见的实现错误是只用 `created_at` 做条件。

```sql
-- 同一时刻的行会有一部分永久漏掉
WHERE created_at < '2026-12-05 09:00:00+09'
ORDER BY created_at DESC
LIMIT 20;
```

如果有 5 行 `created_at` 相同，你已经看了其中 3 行，下一页用 `created_at < ...` 就会**跳过剩下的 2 行**。同一时刻进来 5 条很常见：批量写入、把微秒以下截断再存、时钟精度不够，都会造成。

排序键必须构成**全序（total order）**。这就是唯一 `id` 的作用。

```sql
ORDER BY created_at DESC, id DESC          -- 排序
WHERE (created_at, id) < ($1, $2)          -- 游标
```

排序和游标的列顺序、方向必须**完全一致**。写成 `ORDER BY created_at DESC, id DESC` 却用 `(created_at, id) > (...)` 做游标，方向反了，就会一直返回第 1 页。这个错误能通过编译和测试，只在无限滚动的“加载更多”跳回顶部时暴露。

如果主键用 UUID，可排序的 UUIDv7 适合做 tiebreaker。随机 UUIDv4 不适合当排序键——它会加剧索引碎片，让每页边界都重新散开。

### 2.2 索引就是查询

Keyset 的性能全部来自索引。没有与排序同序、同方向的复合索引，数据库还是要大范围扫描才能找到满足条件的行。

```sql
CREATE INDEX idx_post_board_created_id
    ON post (board_id, created_at DESC, id DESC);
```

- **过滤列放最前面。** 如果 `board_id = 7` 总是带着，索引就该是 `(board_id, created_at DESC, id DESC)`。只有 `(created_at, id)` 时，扫描虽然走索引，但板块条件只能事后过滤。
- **把方向写进索引。** PostgreSQL 可以反向扫描，升序的 `(created_at, id)` 也能覆盖 `DESC` 排序；但混合方向（第 4 节）就是另一回事了。
- **排序键必须是 `NOT NULL`。** 这与第 4 节的 `NULL` 问题直接相关。

## 3. PostgreSQL——行值比较能下推到索引

在 PostgreSQL 里，第 2 节的 `(created_at, id) < ($1, $2)` 原样成为索引条件。

```sql
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, title, created_at
  FROM post
 WHERE board_id = 7
   AND (created_at, id) < ('2026-12-05 09:00:00+09', 1042)
 ORDER BY created_at DESC, id DESC
 LIMIT 21;
```

```text
Limit  (cost=0.43..86.90 rows=21 width=64) (actual time=0.031..0.148 rows=21 loops=1)
  ->  Index Scan using idx_post_board_created_id on post
        (cost=0.43..41325.10 rows=10000 width=64) (actual time=0.029..0.144 rows=21 loops=1)
        Index Cond: (ROW(created_at, id) < ROW('2026-12-05 09:00:00+09'::timestamptz, 1042))
        Buffers: shared hit=4
Execution Time: 0.181 ms
```

读了 4 个 buffer。页码再深也还是 4 个上下。Keyset 的全部秘密就在这里。

### 3.1 等价的 OR 展开式会掉进 Filter

为了让条件“好读”，很多人会拆开写。

```sql
WHERE created_at < '2026-12-05 09:00:00+09'
   OR (created_at = '2026-12-05 09:00:00+09' AND id < 1042)
```

语义相同，执行计划不同。

```text
Limit  (cost=0.43..4127.00 rows=21 width=64) (actual time=0.041..6.902 rows=21 loops=1)
  ->  Index Scan using idx_post_board_created_id on post
        Filter: ((created_at < '...'::timestamptz) OR ((created_at = '...'::timestamptz) AND (id < 1042)))
        Rows Removed by Filter: 118420
Execution Time: 7.024 ms
```

是 `Filter`，不是 `Index Cond`。扫描走 `board_id = 7` 的区间，然后逐行计算条件。`Rows Removed by Filter: 118420` 的意思是**读了 11 万 8 千个索引项又扔掉**。如果某一页边界恰好很快凑满 21 条，看起来还行；条件稀疏的页面上就和 OFFSET 没什么区别。

所以 PostgreSQL 里，**行值比较是正解，OR 展开式是陷阱**。不同版本的优化器、统计信息、选择率下，OR 形式也可能被解成 `BitmapOr` 等别的形状，所以结论永远用 `EXPLAIN (ANALYZE, BUFFERS)` 确认。判断就看三行：是 `Index Scan` 吗，`Index Cond` 里有 `ROW(...)` 吗，`Rows Removed by Filter` 小吗。

## 4. MySQL 8.0/8.4——正好相反

这是本文最实战的陷阱。**同样的行值比较在 MySQL 里不会被优化成索引范围。**

MySQL 8.0/8.4 手册 10.2.1.22 “Row Constructor Expression Optimization” 在 `PRIMARY KEY(c1, c2, c3)` 的表上给出了这个例子。

```sql
-- (1) 行构造器：只用到索引前缀
SELECT * FROM t1 WHERE c1 = 1 AND (c2, c3) > (1, 1);
-- type: ref, key_len: 4  <- 只用了 c1，c2、c3 逐行比较

-- (2) 展开式：整个索引作为范围使用
SELECT * FROM t1 WHERE c1 = 1 AND (c2 > 1 OR ((c2 = 1) AND (c3 > 1)));
-- type: range, key_len: 12 <- c1、c2、c3 全部用上
```

关键在于 `key_len` 从 4 变成 12。形式 (1) 走 `c1` 区间并**逐行**比较 `(c2, c3)`；形式 (2) 在索引里找到起点，从那里开始读。手册接着说，不要把行构造器和 `AND`/`OR` 表达式混用，二选一。

所以在 MySQL 里要这样写。

```sql
SELECT id, title, created_at
  FROM post
 WHERE board_id = ?
   AND (created_at < ?
        OR (created_at = ? AND id < ?))
 ORDER BY created_at DESC, id DESC
 LIMIT ?;
```

检查 `EXPLAIN` 的三个字段。

```text
type: range
key: idx_post_board_created_id
rows: 21  (预计扫描行数接近页大小)
```

还有几点。

- **从 MySQL 8.0 起 `DESC` 索引才真正生效。** 5.7 会忽略 `DESC` 关键字，索引仍按升序存储。要用与 `ORDER BY created_at DESC, id DESC` 匹配的索引，需要 8.0 及以上。
- **`OR` 条件会合并成两个索引区间。** 一个 `created_at < ?`，一个 `created_at = ? AND id < ?`。用 `EXPLAIN` 确认优化器把两段合并读了：`type` 是 `ALL` 说明没有可用索引，或者条件被函数包住了。
- **`ORDER BY` 加 `LIMIT` 还会带来排序成本。** `Extra` 里出现 `Using filesort`，说明索引没有覆盖排序。

**结论：同一份 SQL 不要在两个数据库之间共用。** PostgreSQL 用 `(a, b) < ($1, $2)`，MySQL 用 `a < ? OR (a = ? AND b < ?)`。迁移时，Keyset 查询必须放进“要重新看 `EXPLAIN`”的清单里。

```mermaid
flowchart TB
  subgraph PG["PostgreSQL"]
    P1["(created_at, id) < ($1, $2)"] --> P2["Index Cond<br/>idx_post_board_created_id"]
    P3["created_at < $1<br/>OR (created_at = $1 AND id < $2)"] --> P4["Filter<br/>Rows Removed by Filter"]
    P2 --> P5["4 个 buffer · 0.18ms"]
    P4 --> P6["读并丢掉 11.8 万索引项 · 7ms"]
  end
  subgraph MY["MySQL 8.0 / 8.4"]
    M1["(created_at, id) < (?, ?)"] --> M2["type: ref<br/>key_len 只到前缀列"]
    M3["created_at < ?<br/>OR (created_at = ? AND id < ?)"] --> M4["type: range<br/>key_len 完整"]
  end
  P5 --> X["用 EXPLAIN 确认<br/>Index Cond · type · rows"]
  P6 --> X
  M2 --> X
  M4 --> X
```

## 5. 排序方向与 NULL

### 5.1 方向混用，行值比较就对不上

有时产品要 `ORDER BY created_at DESC, id ASC`——“最新的在前，同一时刻旧的 ID 在前”。这时 `(created_at, id) < ($1, $2)` 是按列顺序做字典序比较，和这个排序不一致。

- 第 1 页按 `DESC, ASC` 排，游标却按 `DESC, DESC` 切。第 2 页会重复或跳过同一时刻的行。
- 优化器也难以把它当索引条件用。即使建了 `(created_at DESC, id ASC)` 的索引，`ROW(...)` 比较是按列顺序的字典序，第二个键方向相反时只有前缀部分能作为索引条件。

两条出路：**统一方向**（`DESC, DESC` 或 `ASC, ASC`），或者确实要混用时**用 `UNION ALL` 分成两支**。

```sql
-- 需要保留 created_at DESC, id ASC 时：同一时刻区间与更早区间分开查
(SELECT id, created_at FROM post
  WHERE created_at = $1 AND id > $2
  ORDER BY id ASC
  LIMIT 21)
UNION ALL
(SELECT id, created_at FROM post
  WHERE created_at < $1
  ORDER BY created_at DESC, id ASC
  LIMIT 21)
ORDER BY created_at DESC, id ASC
LIMIT 21;
```

```mermaid
flowchart TB
  A["两个排序键"] --> B{"方向相同吗"}
  B -->|"相同 - DESC, DESC"| C["一次行值比较<br/>索引 (a DESC, b DESC)"]
  B -->|"混合 - DESC, ASC"| D{"必须混用吗"}
  D -->|"不"| E["统一成同一方向"]
  D -->|"是"| F["UNION ALL 两支<br/>每支单一方向"]
  C --> G{"排序列有 NULL 吗"}
  E --> G
  F --> G
  G -->|"没有 - NOT NULL"| H["直接进行"]
  G -->|"有"| I["改成 NOT NULL 或<br/>COALESCE + 表达式索引"]
  I --> H
```

### 5.2 NULL 会把比较变成 UNKNOWN

如果 `created_at` 或 `updated_at` 可能为 `NULL`，Keyset 会悄悄失效。

```sql
SELECT (NULL::timestamptz, 5) < ('2026-12-05'::timestamptz, 10);
-- 结果：NULL（UNKNOWN）
```

`WHERE` 把 `UNKNOWN` 当作 `FALSE`，那一行就从结果里消失。只要有一行 `updated_at IS NULL`，它就无法通过任何游标到达。而且 `NULL` 的排序位置取决于各数据库在各自方向上的默认值（PostgreSQL 在 `DESC` 下默认 `NULLS FIRST`），页边界会在第 1 页和第 2 页之间某处错位。

Spring Data 文档出于同样的理由明确要求：**Keyset-Filtering 的排序属性必须非空**，原因是各存储对 `NULL` 比较的处理方式以及索引使用条件。

三种选择。

1. **把列改成 `NOT NULL`。** 最好。默认值（`DEFAULT now()`）加回填就能解决。
2. **用 `COALESCE` 排序并建表达式索引。** `ORDER BY COALESCE(updated_at, 'epoch') DESC, id DESC` 加 `CREATE INDEX ... ON post ((COALESCE(updated_at, 'epoch')) DESC, id DESC)`。索引定义与查询表达式必须**逐字符一致**，优化器才会匹配。
3. **在游标里带上是否为 `NULL`。** 比较三列 `(is_null, created_at, id)`。能用，但游标变大，而且所有查询都得遵守同一套规则。

## 6. hasNext 用 limit + 1，忘掉 COUNT(*)

除非页面必须显示总数，否则没有理由每页都跑 `COUNT(*)`。Keyset 只需要知道“还有没有下一页”。

```java
int size = 20;
List<PostRow> rows = query.fetch(cursor, size + 1);   // 多读一行

boolean hasNext = rows.size() > size;
if (hasNext) {
    rows = rows.subList(0, size);                     // 响应里切掉
}
ScrollCursor next = hasNext ? ScrollCursor.of(rows.get(size - 1)) : null;
```

`COUNT(*)` 贵的理由很明确：它要数满足条件的**整个**索引区间，所以不管页有多深，每页成本都一样。一个 1,200 万条帖子、6,000 页的列表页面，花在数总数上的时间可能比画列表还多。

确实需要总数，就这样拆分。

- **估算值够用**：从统计信息里取。PostgreSQL 用 `pg_class.reltuples`（VACUUM/ANALYZE 后更新）或 `EXPLAIN` 的 `rows` 估算；MySQL 用 `information_schema.TABLES.TABLE_ROWS`（InnoDB 估算值）。
- **需要精确值**：缓存。建一张按板块的计数表，在发帖、删帖事务里增减；或者用 Redis 计数器定期重算。在事务内更新，列表和总数会短暂不一致；在事务外更新，列表先出现。无论哪种，页面写“约 12 万条”更诚实。
- **只有第一页需要精确值**：只在首个请求跑 `COUNT(*)`，把数字放进游标里带下去。

## 7. Spring Data JPA——Window&lt;T&gt; 与 KeysetScrollPosition

Spring Data 3.1 起有了 `Window<T>` 和 `KeysetScrollPosition`，不必自己拼 Keyset 条件。

```java
public interface PostRepository extends Repository<Post, Long> {

    // 排序写在方法名里，游标用 ScrollPosition 传
    Window<Post> findFirst20ByBoardIdOrderByCreatedAtDescIdDesc(Long boardId,
                                                                KeysetScrollPosition position);
}
```

```java
@Service
public class PostFeedService {

    private final PostRepository posts;

    public PostFeedService(PostRepository posts) {
        this.posts = posts;
    }

    public FeedResponse page(Long boardId, ScrollPosition position) {
        // 没有 position 就是第一个窗口。ScrollPosition.keyset() 表示“最前面”
        KeysetScrollPosition start = position instanceof KeysetScrollPosition k
                ? k
                : ScrollPosition.keyset();

        Window<Post> window = posts.findFirst20ByBoardIdOrderByCreatedAtDescIdDesc(boardId, start);

        List<Post> items = window.getContent();                 // 最多 20 条
        boolean hasNext = window.hasNext();                     // 还有下一个窗口吗
        ScrollPosition next = hasNext
                ? window.positionAt(items.size() - 1)           // 最后返回那一行的位置
                : null;

        return new FeedResponse(items, next, hasNext);
    }
}
```

`window.getContent()` 少于 20 条，就说明这是最后一个窗口；`window.isLast()` 也能给出同样的判断。把拿到的 `ScrollPosition` 原样传给下一个请求即可——位置是排他的，会从“那一行之后”开始。

### 7.1 文档写明的限制

- **排序属性必须非空。** 就是第 5.2 节的 `NULL` 问题。文档警告说，在可空属性上做 Keyset 会得到“意料之外的结果”。
- **排序用到的属性必须出现在查询结果里。** 直接用实体没问题，但用接口或 DTO 投影时很容易漏掉 `created_at` 和 `id`，一旦漏掉，提取游标时就会失败。
- **主键会自动加进排序。** 文档说 Keyset 机制会在排序顺序里补上主键（复合键则补上剩余部分），让每行结果唯一。也就是说，第 2.1 节的 tiebreaker 由框架代劳。但**索引仍然要自己建**——自动加的是排序条件，不是索引。
- **动态传 `Sort` 要小心。** 每次请求改排序，索引就得覆盖那个组合；排序键集合一变，之前的游标就失去意义。把排序规则的哈希放进游标（第 8 节）更安全。

### 7.2 哪些情况更适合手写 SQL

`Window` 与派生查询配合得很好。下列情况更适合用第 8 节的游标自己实现。

- 混了连接、`GROUP BY`、窗口函数，排序键不方便出现在投影里
- 搜索条件动态拼装（QueryDSL、Criteria）
- 需要同时支持多个数据库（第 3、4 节的语法差异要自己处理）
- 游标要暴露给外部（不透明游标、签名、过期）

## 8. 不透明游标——藏住值，用签名固定

把 `"2026-12-05T09:00:00Z|1042"` 直接放进 `nextCursor` 很省事。代价是丢掉三样东西。

1. **可被篡改**——客户端可以塞任意值，从任意位置开始取。如果鉴权依赖游标里的值，那就直接是个洞。
2. **察觉不到过滤条件变化**——用 `board_id=7` 拿到的游标，在 `board_id=8` 的请求里再用，就会从另一个板块的中间开始取。用户看到的是“换了板块，帖子只出来一半”。
3. **暴露内部结构**——列名、类型、排序方式变成 API 契约。改排序键的那一刻，后向兼容就断了。

解法是 **Base64URL 编码 + HMAC-SHA256 签名**。

```json
{
  "items": [
    { "id": 1042, "title": "游标分页实战设计", "createdAt": "2026-12-05T09:00:00Z" }
  ],
  "nextCursor": "djF8MjAyNi0xMi0wNVQwOTowMDowMFp8MTA0MnxzaGEyNTY6OWYzYzFkfDdmYTNmYzJh",
  "hasNext": true
}
```

游标内部在套上 URL-safe Base64 之前长这样。

```text
v1|2026-12-05T09:00:00Z|1042|sha256:9f3c1d...|1764973200|9c1f4a...
   ↑ 版本   ↑ 排序键值    ↑ id ↑ 过滤哈希     ↑ 过期(epoch) ↑ HMAC
```

```java
public final class CursorCodec {

    private static final String VERSION = "v1";
    private static final char SEP = '|';

    private final Mac mac;          // HmacSHA256，密钥来自 KMS 或环境变量
    private final Clock clock;

    public String encode(Instant createdAt, long id, String filterHash) {
        long exp = clock.instant().plus(Duration.ofHours(24)).getEpochSecond();
        String payload = String.join(String.valueOf(SEP),
                VERSION, createdAt.toString(), Long.toString(id), filterHash, Long.toString(exp));

        byte[] sig = mac.doFinal(payload.getBytes(StandardCharsets.UTF_8));
        String signed = payload + SEP + HexFormat.of().formatHex(sig);

        return Base64.getUrlEncoder().withoutPadding()
                .encodeToString(signed.getBytes(StandardCharsets.UTF_8));
    }

    public Cursor decode(String raw, String expectedFilterHash) {
        String signed = new String(
                Base64.getUrlDecoder().decode(raw), StandardCharsets.UTF_8);

        int cut = signed.lastIndexOf(SEP);
        if (cut < 0) throw CursorException.invalid();

        String payload = signed.substring(0, cut);
        byte[] given = HexFormat.of().parseHex(signed.substring(cut + 1));
        byte[] expected = mac.doFinal(payload.getBytes(StandardCharsets.UTF_8));

        // 长度也不能通过耗时泄露，用常数时间比较
        if (!MessageDigest.isEqual(given, expected)) throw CursorException.invalid();

        String[] parts = payload.split("\\" + SEP, -1);
        if (parts.length != 5) throw CursorException.invalid();
        if (!VERSION.equals(parts[0])) throw CursorException.stale();
        if (clock.instant().getEpochSecond() > Long.parseLong(parts[4])) throw CursorException.expired();
        if (!parts[3].equals(expectedFilterHash)) throw CursorException.filterMismatch();

        return new Cursor(Instant.parse(parts[1]), Long.parseLong(parts[2]));
    }
}
```

设计时要定的事。

- **把过滤哈希放进签名范围。** 把 `board_id`、`q`、`tag` 这类条件规范化（排序、转小写）后做 SHA-256，放进游标，并在每个请求里重新算一遍比较。变了就返回 `400 invalid_cursor`，让客户端从第一页重读。
- **放版本号。** 没有 `v1`，以后改排序键时无法区分旧游标。
- **放过期时间。** 游标只读、不占服务端状态，活得久危险性不大，但比数据保留策略（比如 90 天）更长的游标没有意义。过期返回 `410 gone`，让客户端从头读。
- **轮换签名密钥。** 游标里没有密钥 ID 的话，换密钥的瞬间所有游标都失效。如果那就等于一次发布，也可以接受；通常会把 `kid` 一起签名，写成 `v1|kid|...`。
- **不要用 `500`。** 无效游标是客户端错误。用 `400` 加 `{"code":"invalid_cursor","message":"请从第一页重新加载列表"}`，告诉客户端怎么恢复。

```mermaid
flowchart TB
  A["GET /posts?boardId=7&cursor=..."] --> B["Base64URL 解码"]
  B --> C{"HMAC-SHA256<br/>签名一致"}
  C -->|"不一致"| E["400 invalid_cursor<br/>从第一页重读"]
  C -->|"一致"| D{"过滤哈希一致<br/>board_id、q、tag"}
  D -->|"不一致"| E
  D -->|"一致"| V{"已过期"}
  V -->|"是"| G["410 gone<br/>从头重读"]
  V -->|"否"| F["拼 Keyset 条件<br/>created_at, id"]
  F --> H["LIMIT size + 1"]
  H --> I{"行数 > size"}
  I -->|"否"| J["hasNext false<br/>nextCursor null"]
  I -->|"是"| K["切掉最后一行<br/>签发 nextCursor"]
  J --> L["响应 items · nextCursor · hasNext"]
  K --> L
```

### 8.1 游标会坏掉的时刻

- **改了排序键。** 用 `created_at` 的游标去取 `like_count` 排序，签名是对的，含义却不同。把排序规则也纳入签名。
- **缓存了游标。** CDN 或代理按 `cursor` 缓存响应，同一个游标会返回不同的列表。发 `Cache-Control: private, no-store`，或者把游标移到请求体里。
- **把游标写进了日志。** 正确的设计是游标本身不算机密（签名负责防篡改）。但过滤哈希会暴露用户的查询条件，搜索词敏感时请放请求体。
- **排序值会变。** 用 `updated_at` 排序，第 1.2 节的漂移在 Keyset 下同样复现：游标指的值一变，那行就挪到别的位置。用不可变的列（`created_at`、`id`）排序，或者产品接受顺序会变。

## 9. 实战清单

| 项目 | 检查方法 |
|---|---|
| 条件是否下推到索引 | PostgreSQL `EXPLAIN (ANALYZE, BUFFERS)` 的 `Index Cond`；MySQL `EXPLAIN` 的 `type: range` |
| 排序键是否唯一 | `ORDER BY` 里包含主键或唯一列 |
| 排序键是否 `NOT NULL` | `information_schema.columns.is_nullable`；迁移里 `SET NOT NULL` |
| 方向是否统一 | `ORDER BY a DESC, b DESC`，或 `UNION ALL` 分支 |
| 是否每页都数总数 | 在查询日志里确认没有 `COUNT(*)` |
| 页大小是否有上限 | `size` 最大 100，超出返回 `400` 或截断 |
| 游标是否签名 | 篡改未签名的 Base64 游标，应得到 `400` |
| 是否察觉过滤变化 | 用不同的 `board_id` 发同一个游标，应得到 `400` |
| 是否防深页滥用 | 不支持游标的客户端限制 `OFFSET` 上限，见 [限流设计](/zh/posts/api-rate-limiting-design/) |

深页本身就是攻击面。反复调用 `OFFSET 1000000`，服务器每次都读一百万行。没有缓存的 OFFSET 列表应该放在 [API 限流实战设计](/zh/posts/api-rate-limiting-design/) 的防护之下。

## 10. 常见陷阱

- **只用 `created_at` 做游标**——同一时刻的行会永久漏掉。用 `id` 做 tiebreaker。
- **排序和游标方向不一致**——第一页无限重复，或者第 2 页又把第 1 页的行带出来。
- **索引列顺序与过滤相反**——只有 `(created_at, id)` 而过滤条件是 `board_id`，索引走了，条件却留得很宽。
- **在 PostgreSQL 上用 OR 展开式**——掉成 `Filter`，`Rows Removed by Filter` 暴涨。
- **在 MySQL 上用行值比较**——`type: ref`，索引只用得到前缀列。
- **用可空列排序**——游标变成 `UNKNOWN`，行直接消失。
- **每页都跑 `COUNT(*)`**——最慢的查询跟着每一次列表请求。
- **没有 `limit + 1` 就猜 `hasNext`**——最后一页又出现一次“加载更多”，返回空列表。
- **直接暴露游标**——篡改、过滤不一致、结构耦合一起来。
- **游标没有版本和过期**——每次改排序发布，旧游标都悄悄返回错误结果。
- **`size` 没有上限**——一次 `size=100000` 就能把数据库压死。
- **用会变的列排序**——`updated_at` 的 Keyset 会复现和 OFFSET 一样的漂移。

## 小结

- `OFFSET` 指向位置，游标指向值。位置会动，值不会。页码越深，OFFSET 是 `O(N + K)`，Keyset 是常数。
- 游标必须是**包含唯一键的全序**。把 `ORDER BY created_at DESC, id DESC` 和 `(created_at, id) < ($1, $2)` 成对使用。
- **PostgreSQL 用行值比较，MySQL 用 OR 展开式。** 两者正好相反，不要共用同一份 SQL，迁移时重新看 `EXPLAIN`。
- **统一方向，消除 `NULL`。** 必须混用就 `UNION ALL`；有 `NULL` 就强制 `NOT NULL`，或用 `COALESCE` 加表达式索引。
- **`hasNext` 用 `limit + 1`，总数用缓存或估算。** 列表页面里最贵的查询常常就是 `COUNT(*)`。
- **游标签名后再发出去。** 把版本、过滤哈希、过期时间纳入签名，就能一次挡住篡改、条件变化和发布冲突。

分页是列表 API 最先成为瓶颈的地方，也是最后才被修好的地方。做的时候花三十分钟把索引和游标的形状定下来，等于提前买下了三年后因页码深度而发生的故障。

---

相关阅读：[PostgreSQL 19 — 从 REPACK 到 pg_plan_advice](/zh/posts/postgresql-19/)、[API 幂等键实战设计](/zh/posts/idempotency-key-design/)、[API 限流实战设计](/zh/posts/api-rate-limiting-design/)。
